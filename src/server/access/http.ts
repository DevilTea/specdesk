import { defineEventHandler, setResponseHeader, setResponseStatus, type EventHandler, type H3Event } from 'h3'

import type { Principal, SessionAccount } from '../../application/access/principal'
import { authorizeOperation, type AccessOperation } from '../../application/access/policy'
import { createScopedWorkspaceSession, type ScopedWorkspaceSession } from '../../application/access/scoped-session'
import type { AccountService, AccountView } from '../../platform/accounts/service'
import { SESSION_COOKIE_NAME } from '../../platform/accounts/secrets'
import { getAccountService } from '../platform-accounts'
import { memberPrincipal, readCookie, type AccessService, type AuthFailure } from './service'
import { AccessError, ACCESS_ERROR_HTTP_STATUS } from './roster'

/**
 * Authentication on every surface (accepted identity decision 4). It runs after the
 * baseline gates (Host, Origin, Sec-Fetch-Site, Content-Type, framing) and attaches the request's
 * principal to `event.context`; authorization happens in the shared application layer.
 *
 * 各介面接受的憑證（29 §3、D186）：
 * - `/mcp` 只接受 Bearer token。
 * - `/api/*` 接受 Bearer token（名冊 token，P0-07 之前），或平台帳號的 session cookie（P0-05）。用 cookie 的
 *   改變狀態請求（POST、PUT、PATCH、DELETE）一定要帶 `Origin`，而且等於請求的 `Host` 對到的 origin：
 *   前面的請求閘門已經拒絕不相符的 `Origin`，這裡再拒絕沒有帶的。
 */
export type RequestClass = 'public' | 'well-known' | 'mcp' | 'api'

/** 不需要登入的平台帳號路由：登入、提供者清單和設定密碼（P0-05）。 */
const PUBLIC_AUTH_ROUTES: ReadonlySet<string> = new Set([
	'GET /api/auth/providers',
	'POST /api/auth/sign-in',
	'POST /api/auth/setup-link',
	'POST /api/auth/set-password',
])

declare module 'h3' {
	interface H3EventContext {
		specdeskPrincipal?: Principal
	}
}

export function classifyRequest(method: string, path: string): RequestClass {
	const pathname = (path.split('?', 1)[0] ?? '/').replace(/\/{2,}/gu, '/')
	if (pathname === '/.well-known' || pathname.startsWith('/.well-known/')) return 'well-known'
	if (pathname === '/mcp' || pathname.startsWith('/mcp/')) return 'mcp'
	if (pathname === '/api' || pathname.startsWith('/api/')) {
		const upper = method.toUpperCase()
		if (pathname === '/api/health' && (upper === 'GET' || upper === 'HEAD')) return 'public'
		if (PUBLIC_AUTH_ROUTES.has(`${upper === 'HEAD' ? 'GET' : upper} ${pathname}`)) return 'public'
		// Nuxt Icon's collection endpoint serves static icon data, never Workspace data.
		if (pathname.startsWith('/api/_nuxt_icon/')) return 'public'
		return 'api'
	}
	// SPA documents, `/_nuxt/*` assets and `/login`: static code with no Workspace data.
	return 'public'
}

export const WWW_AUTHENTICATE = 'Bearer realm="specdesk"'

function json(event: H3Event, status: number, body: unknown) {
	setResponseStatus(event, status)
	setResponseHeader(event, 'Cache-Control', 'no-store')
	setResponseHeader(event, 'Content-Type', 'application/json')
	return body
}

export function authFailureBody(failure: AuthFailure) {
	return {
		status: 'rejected',
		code: failure.code,
		message: failure.message,
		diagnostics: [{ code: failure.code, path: '/headers/authorization', message: failure.message }],
	}
}

export function sendAuthFailure(event: H3Event, failure: AuthFailure, options: Readonly<{ mcp: boolean; cookieName?: string }>) {
	if (options.mcp || failure.status === 401) setResponseHeader(event, 'WWW-Authenticate', WWW_AUTHENTICATE)
	if (failure.retryAfterSeconds) setResponseHeader(event, 'Retry-After', failure.retryAfterSeconds)
	if (failure.clearCookie && options.cookieName) setResponseHeader(event, 'Set-Cookie', clearedCookie(options.cookieName, secureCookieFor(event)))
	return json(event, failure.status, authFailureBody(failure))
}

/**
 * 平台 session 的 cookie（29 §3、D186）：`HttpOnly`、`SameSite=Lax`、`Path=/`，https 的 origin 加上 `Secure`
 * （{@link secureCookieFor}）。`Max-Age` 是 session 的最長期限；閒置期限和作廢由伺服器的 session 狀態判斷。
 */
export function sessionCookie(name: string, value: string, maxAgeSeconds: number, secure: boolean): string {
	return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`
}

export function clearedCookie(name: string, secure = false): string {
	return `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`
}

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** 平台帳號在 principal 上的樣子。 */
export function sessionAccountOf(account: AccountView): SessionAccount {
	return { id: account.id, username: account.username, displayName: account.displayName, admin: account.admin }
}

/**
 * `Secure` follows the configured scheme of the origin the request's `Host` matched (Clause
 * 01a11485-f916-7e0c-b6c3-19c0c0b199d2), never the socket or a forwarding header: specdesk serves
 * plain HTTP, and an `https` origin is served by a TLS-terminating front end.
 */
export function secureCookieFor(event: H3Event): boolean {
	return event.context.specdeskOrigin?.scheme === 'https'
}

function headerValue(event: H3Event, name: string): string | undefined {
	const value = event.node.req.headers[name]
	return Array.isArray(value) ? value.join(', ') : value
}

/**
 * h3 handler resolving the principal for every `/api/*` and `/mcp` request. Public routes pass
 * through; `/.well-known/*` answers a JSON 404 so MCP clients probing for OAuth metadata get a
 * clean "not found" instead of the SPA fallback.
 */
export function createAccessGuardHandler(resolveAccess: () => Promise<AccessService>, resolveAccounts: () => Promise<AccountService> = getAccountService): EventHandler {
	return defineEventHandler(async (event) => {
		const kind = classifyRequest(event.method, event.path)
		if (kind === 'public') return undefined
		if (kind === 'well-known') {
			return json(event, 404, { status: 'not_found', code: 'request.not_found', message: 'specdesk advertises no OAuth or other well-known metadata. /mcp takes a static bearer token created with specdesk token create.' })
		}
		const authorization = headerValue(event, 'authorization')
		const platformCookie = kind === 'api' && (authorization === undefined || authorization.trim() === '')
			? readCookie(headerValue(event, 'cookie'), SESSION_COOKIE_NAME)
			: undefined
		if (platformCookie !== undefined) return authenticatePlatformSession(event, platformCookie, resolveAccess, resolveAccounts)
		const access = await resolveAccess()
		const result = await access.authenticate({
			surface: kind === 'mcp' ? 'mcp' : 'api',
			authorization: headerValue(event, 'authorization'),
			cookieHeader: kind === 'mcp' ? undefined : headerValue(event, 'cookie'),
			remoteAddress: event.node.req.socket?.remoteAddress,
			userAgent: headerValue(event, 'user-agent'),
			...(event.context.specdeskOrigin ? { origin: event.context.specdeskOrigin } : {}),
		})
		if (!result.ok) return sendAuthFailure(event, result, { mcp: kind === 'mcp', cookieName: access.cookieName })
		event.context.specdeskPrincipal = result.principal
		return undefined
	})
}

/**
 * 平台帳號的 session cookie（P0-05）。cookie 有效時，principal 是連結到這個帳號的名冊成員（權限是成員的 key）；
 * 還沒有連結時是沒有任何 key 的帳號 principal。
 */
async function authenticatePlatformSession(event: H3Event, cookie: string, resolveAccess: () => Promise<AccessService>, resolveAccounts: () => Promise<AccountService>) {
	const accounts = await resolveAccounts()
	const result = await accounts.authenticateSession(cookie, event.context.specdeskOrigin)
	if (!result.ok) {
		// 別的 origin 的 session：不清掉 cookie，它在自己的 origin 還有效。
		const failure: AuthFailure = result.reason === 'other_origin'
			? { ok: false, status: 401, code: 'auth.invalid_credential', message: 'This session was created on another origin of this server. Sign in again here.' }
			: { ok: false, status: 401, code: 'auth.invalid_credential', message: 'Your session has ended or is not valid. Sign in again.', clearCookie: true }
		return sendAuthFailure(event, failure, { mcp: false, cookieName: SESSION_COOKIE_NAME })
	}
	if (STATE_CHANGING_METHODS.has(event.method.toUpperCase()) && !headerValue(event, 'origin')?.trim()) {
		const message = 'A state-changing request authenticated with the session cookie must send the Origin header. Browsers send it; scripts authenticate with Authorization: Bearer <token>.'
		return json(event, 403, { status: 'rejected', code: 'request.origin_required', message, diagnostics: [{ code: 'request.origin_required', path: '/headers/origin', message }] })
	}
	const access = await resolveAccess()
	const account = sessionAccountOf(result.account)
	const member = await access.memberForAccount(account.id)
	event.context.specdeskPrincipal = member
		? memberPrincipal(member, 'session', result.session.id, await access.presets(), account)
		: { type: 'account', account, credential: 'session', credentialId: result.session.id }
	return undefined
}

export class MissingPrincipalError extends Error {
	constructor() {
		super('No authenticated principal is attached to this request; the access guard must run first.')
		this.name = 'MissingPrincipalError'
	}
}

export function requestPrincipal(event: H3Event): Principal {
	const principal = event.context.specdeskPrincipal
	if (!principal) throw new MissingPrincipalError()
	return principal
}

/** Returns a JSON `403 auth.scope_denied` body naming the missing keys when the principal may not perform the operation. */
export function denyUnlessAllowed(event: H3Event, operation: AccessOperation): unknown | undefined {
	const denied = authorizeOperation(requestPrincipal(event), operation)
	if (!denied) return undefined
	return json(event, 403, { status: 'blocked', code: denied.code, requiredKeys: denied.requiredKeys, message: denied.message, diagnostics: [{ code: denied.code, path: '/', message: denied.message }] })
}

export function accessErrorResponse(event: H3Event, error: unknown) {
	if (!(error instanceof AccessError)) throw error
	return json(event, ACCESS_ERROR_HTTP_STATUS[error.code] ?? 400, { status: 'invalid', code: error.code, message: error.message, diagnostics: [{ code: error.code, path: '/', message: error.message }] })
}

export function createRequestSession(
	event: H3Event,
	runtime: Readonly<{ app: Parameters<typeof createScopedWorkspaceSession>[0]; leases: Parameters<typeof createScopedWorkspaceSession>[2]['leases'] }>,
): ScopedWorkspaceSession {
	return createScopedWorkspaceSession(runtime.app, requestPrincipal(event), { transport: 'http', leases: runtime.leases })
}
