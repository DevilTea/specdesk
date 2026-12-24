import { defineEventHandler, setResponseHeader, setResponseStatus, type EventHandler, type H3Event } from 'h3'

import type { AccountService, AccountView } from '../../platform/accounts/service'
import { clientAddress, type TrustProxy } from '../../platform/accounts/rate-limit'
import { getPlatformConfig } from '../../platform/config'
import { getProjectService } from '../platform-projects'
import { tokenPrincipal, verifyProjectToken } from '../platform-tokens'
import type { TokenIdentity } from '../../platform/projects/tokens'
import { SESSION_COOKIE_NAME } from '../../platform/accounts/secrets'
import { getAccountService } from '../platform-accounts'
import { isRemovedMcpPath, projectMcpSegment } from '../mcp-path'
import type { AccountPrincipal, Principal, SessionAccount } from './principal'

/**
 * Authentication on every surface (accepted identity decision 4). It runs after the
 * baseline gates (Host, Origin, Sec-Fetch-Site, Content-Type, framing) and attaches the request's
 * principal to `event.context`; authorization happens in the project and account services.
 *
 * 各介面接受的憑證（29 §3、D186）：
 * - `/projects/:slug/mcp` 只接受那個專案的 Bearer token（P0-17，{@link projectMcpPrincipal}）；cookie 一律不看。過渡期的
 *   `/mcp` 已經移除，回 404 指向依專案的端點。
 * - `/api/*` 接受平台帳號的 session cookie（P0-05），`/api/projects/:slug/*` 另外接受那個專案的 Bearer token（P0-07，
 *   {@link projectTokenPrincipal}）。用 cookie 的改變狀態請求（POST、PUT、PATCH、DELETE）一定要帶 `Origin`，而且等於請求的
 *   `Host` 對到的 origin：前面的請求閘門已經拒絕不相符的 `Origin`，這裡再拒絕沒有帶的。
 * - Workbench 用 session cookie（`HttpOnly`、`SameSite=Lax`）。
 *
 * 不需要憑證的只有 `/api/health`、登入相關的 `/api/auth/*`（{@link PUBLIC_AUTH_ROUTES}）、Nuxt Icon 的靜態圖示和 SPA 的
 * 文件與資源；帶 `.`、`..` 段落的 `/api` 路徑不算。其他 `/api/*`（包括不存在的路徑和方法，`src/server/api-not-found.ts`）
 * 一律先要憑證，所以沒登入的人分辨不出哪些路徑存在。誰能做什麼由
 * 專案服務（`ProjectService`、`TokenService` 等）和帳號服務判斷，和 CLI、MCP 共用同一份規則。
 */
export type RequestClass = 'public' | 'well-known' | 'mcp' | 'mcp-removed' | 'api'

/** 不需要登入的平台帳號路由：登入、提供者清單和設定密碼（P0-05），以及建立第一位平台管理員（D433）。 */
const PUBLIC_AUTH_ROUTES: ReadonlySet<string> = new Set([
	'GET /api/auth/providers',
	'POST /api/auth/sign-in',
	'POST /api/auth/setup-link',
	'POST /api/auth/set-password',
	'POST /api/auth/first-admin-link',
	'POST /api/auth/first-admin',
])

/** `/projects/:slug/mcp` 驗證過的 token（P0-17，{@link projectMcpPrincipal}）。 */
export type ProjectMcpToken = Readonly<{ projectId: string; slug: string; identity: TokenIdentity }>

declare module 'h3' {
	interface H3EventContext {
		specdeskPrincipal?: Principal
		specdeskMcpToken?: ProjectMcpToken
	}
}

export function classifyRequest(method: string, path: string): RequestClass {
	const pathname = (path.split('?', 1)[0] ?? '/').replace(/\/{2,}/gu, '/')
	if (pathname === '/.well-known' || pathname.startsWith('/.well-known/')) return 'well-known'
	if (projectMcpSegment(pathname) !== undefined) return 'mcp'
	if (isRemovedMcpPath(pathname)) return 'mcp-removed'
	if (pathname === '/api' || pathname.startsWith('/api/')) {
		// 有 `.`、`..` 段落（含 `%2e`）的路徑一律要憑證：`/api/_nuxt_icon/../session` 這類路徑原本看起來是公開的前綴，路由
		// 卻可能比對到別的地方。正常的用戶端不會送出這種路徑。
		if (hasDotSegment(pathname)) return 'api'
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

/** 路徑裡有沒有 `.` 或 `..` 段落（包括編碼過的 `%2e`）。 */
function hasDotSegment(pathname: string): boolean {
	return pathname.split('/').some(segment => /^(?:\.|%2e){1,2}$/iu.test(segment))
}

export const WWW_AUTHENTICATE = 'Bearer realm="specdesk"'

export type AuthFailureCode = 'auth.required' | 'auth.invalid_credential' | 'auth.rate_limited'

export type AuthFailure = Readonly<{
	ok: false
	status: 401 | 429
	code: AuthFailureCode
	message: string
	/** The presented session cookie is no longer valid; the response should clear it. */
	clearCookie?: boolean
	retryAfterSeconds?: number
}>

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

/** `Cookie` header 裡名稱是 `name` 的值；沒有或是空字串時是 undefined。 */
export function readCookie(header: string | undefined, name: string): string | undefined {
	if (!header) return undefined
	for (const part of header.split(';')) {
		const index = part.indexOf('=')
		if (index < 0) continue
		if (part.slice(0, index).trim() === name) {
			const value = part.slice(index + 1).trim()
			return value === '' ? undefined : value
		}
	}
	return undefined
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

/** 頻率限制用的連線來源（`SPECDESK_TRUST_PROXY`，見 `rate-limit.ts` 的 `clientAddress`）；平台設定還沒載入時不信任 proxy。 */
export function requestClientAddressOf(event: H3Event): string {
	let trustProxy: TrustProxy = false
	try { trustProxy = getPlatformConfig().network.trustProxy }
	catch { /* 沒有平台設定的測試 */ }
	return clientAddress({ remoteAddress: event.node.req.socket?.remoteAddress, forwardedFor: headerValue(event, 'x-forwarded-for'), trustProxy })
}

/**
 * h3 handler resolving the principal for every `/api/*` and `/projects/:slug/mcp` request. Public routes pass
 * through; `/.well-known/*` answers a JSON 404 so MCP clients probing for OAuth metadata get a
 * clean "not found" instead of the SPA fallback.
 */
export function createAccessGuardHandler(resolveAccounts: () => Promise<AccountService> = getAccountService): EventHandler {
	return defineEventHandler(async (event) => {
		const kind = classifyRequest(event.method, event.path)
		if (kind === 'public') return undefined
		if (kind === 'well-known') {
			return json(event, 404, { status: 'not_found', code: 'request.not_found', message: 'specdesk advertises no OAuth or other well-known metadata. /projects/<slug>/mcp takes a static bearer token of that project, created in the Workbench.' })
		}
		if (kind === 'mcp-removed') {
			return json(event, 404, { status: 'not_found', code: 'request.not_found', message: REMOVED_MCP_MESSAGE, diagnostics: [{ code: 'request.not_found', path: '/', message: REMOVED_MCP_MESSAGE }] })
		}
		const authorization = headerValue(event, 'authorization')
		// 專案的 MCP 端點只接受那個專案的 Bearer token（29 §3、D186），cookie 一律不看。
		if (kind === 'mcp') return projectMcpPrincipal(event, authorization)
		if (authorization !== undefined && authorization.trim() !== '') return projectTokenPrincipal(event, authorization)
		const cookie = readCookie(headerValue(event, 'cookie'), SESSION_COOKIE_NAME)
		if (cookie === undefined)
			return sendAuthFailure(event, { ok: false, status: 401, code: 'auth.required', message: 'Sign in to the specdesk Workbench, or send Authorization: Bearer <token> to the API of one project.' }, { mcp: false })
		const session = await authenticatePlatformSession(event, cookie, resolveAccounts)
		if (!session.ok) return session.response
		event.context.specdeskPrincipal = session.principal
		return undefined
	})
}

/**
 * `/api/projects/:slug/*` 上的 Bearer token（22 §1.2 的〔推得：D123〕）：只接受那個專案的 token，權限照 token 這次請求
 * 有效的權限判斷（`ProjectService` 用 `actor.via`）。下面這些只接受 Workbench 的 session cookie，帶 token 一律 403：
 * - `/api/session`、`/api/projects`（我的專案、建立專案）和 `/api/platform/*`：平台層級，token 只屬於一個專案；
 * - `/api/projects/:slug/tokens*`：不能用 token 建立、調整或列出 token（22 §1.2）。撤銷（`DELETE …/tokens/:id`）例外：
 *   專案管理者撤銷成員的 token（D200）和其他專案 API 一樣，接受帶 `project.admin` 的 token，由 `TokenService` 判斷；擁有者
 *   撤銷自己的 token 仍然只給 session。
 * 移除成員之前列出受影響的 token（`/api/projects/:slug/members/:accountId/tokens`）是成員管理，接受帶專案管理的 token。
 */
async function projectTokenPrincipal(event: H3Event, authorization: string): Promise<unknown> {
	const pathname = (event.path.split('?', 1)[0] ?? '/').replace(/\/{2,}/gu, '/')
	const match = /^\/api\/projects\/([^/]+)(\/.*)?$/u.exec(pathname)
	const refuse = (message: string) => json(event, 403, { status: 'blocked', code: 'auth.scope_denied', requiredKeys: [], message, diagnostics: [{ code: 'auth.scope_denied', path: '/headers/authorization', message }] })
	if (!match) return refuse('The Workbench session, platform management and the list of your projects need a person signed in to the Workbench; a project token belongs to one project and works only on /api/projects/<slug>/*.')
	const rest = match[2] ?? ''
	// 撤銷可以用帶專案管理的 token（D200，和其他專案 API 一樣由服務判斷權限）；建立、調整和列出自己的 token 只給 session。
	const revoking = event.method.toUpperCase() === 'DELETE' && /^\/tokens\/[^/]+$/u.test(rest)
	if ((rest === '/tokens' || rest.startsWith('/tokens/')) && !revoking) return refuse('Tokens are created, changed and listed by a person signed in to the Workbench; a token cannot manage tokens (22 §1.2). A token carrying project.admin can only revoke tokens.')
	const bearer = /^Bearer\s+(\S+)\s*$/iu.exec(authorization.trim())?.[1] ?? ''
	let slug: string
	try { slug = decodeURIComponent(match[1]!) }
	catch { slug = '' }
	const projects = await getProjectService()
	const projectId = slug === '' ? undefined : await projects.resolveProjectId(slug)
	const verified = await verifyProjectToken(bearer, projectId, requestClientAddressOf(event))
	if (!verified.ok) {
		if (verified.reason === 'rate_limited')
			return sendAuthFailure(event, { ok: false, status: 429, code: 'auth.rate_limited', message: 'Too many failed token attempts from this address. Wait and try again.', retryAfterSeconds: verified.retryAfterSeconds }, { mcp: false })
		// 別的專案的 token 和不存在的 slug 得到同樣的回應，不能拿來探測專案。
		return sendAuthFailure(event, { ok: false, status: 401, code: 'auth.invalid_credential', message: 'The bearer token is malformed, unknown, expired, revoked, or belongs to another project.' }, { mcp: false })
	}
	event.context.specdeskPrincipal = tokenPrincipal(verified.identity)
	return undefined
}

const REMOVED_MCP_MESSAGE = '/mcp was replaced by one MCP endpoint per project: /projects/<slug>/mcp, with a bearer token of that project (29 §1).'

/**
 * `/projects/:slug/mcp` 的 Bearer token（P0-17；29 §1、§3，D123、D186）：只接受那個專案的 token，cookie 一律不看。驗證和
 * `/api/projects/:slug/*` 用同一個函式（{@link verifyProjectToken}，先驗證、只有猜測才計入頻率限制）。不存在的 slug、別的專案的
 * token、已刪除的專案得到同樣的 401，不能拿來探測專案；token 有效之後才看專案狀態（`mcp-http.ts`），沒有有效 token 的人分辨
 * 不出專案是不是還在設定中。
 */
async function projectMcpPrincipal(event: H3Event, authorization: string | undefined): Promise<unknown> {
	if (authorization === undefined || authorization.trim() === '') {
		return sendAuthFailure(event, { ok: false, status: 401, code: 'auth.required', message: 'MCP requires a bearer token of this project: create one in the Workbench (project settings → tokens) and send it as Authorization: Bearer <token>. Cookies are not accepted here.' }, { mcp: true })
	}
	const bearer = /^Bearer\s+(\S+)\s*$/iu.exec(authorization.trim())?.[1] ?? ''
	let slug: string
	try { slug = decodeURIComponent(projectMcpSegment(event.path) ?? '') }
	catch { slug = '' }
	const projects = await getProjectService()
	// 只接受 slug（29 §1、§3、D196）：專案 ID 不算，和不存在的專案一樣。
	const project = slug === '' ? undefined : await projects.findProject(slug)
	const projectId = project?.slug === slug ? project.id : undefined
	const verified = await verifyProjectToken(bearer, projectId, requestClientAddressOf(event))
	if (!verified.ok) {
		if (verified.reason === 'rate_limited')
			return sendAuthFailure(event, { ok: false, status: 429, code: 'auth.rate_limited', message: 'Too many failed token attempts from this address. Wait and try again.', retryAfterSeconds: verified.retryAfterSeconds }, { mcp: true })
		return sendAuthFailure(event, { ok: false, status: 401, code: 'auth.invalid_credential', message: 'The bearer token is malformed, unknown, expired, revoked, or belongs to another project.' }, { mcp: true })
	}
	event.context.specdeskPrincipal = tokenPrincipal(verified.identity)
	event.context.specdeskMcpToken = { projectId: verified.identity.projectId, slug: project!.slug, identity: verified.identity }
	return undefined
}

/**
 * 平台帳號的 session cookie（P0-05）：有效時回傳帳號本身的 principal（還沒有任何專案權限），否則回傳要送出的
 * 401 或 403。
 */
async function authenticatePlatformSession(event: H3Event, cookie: string, resolveAccounts: () => Promise<AccountService>): Promise<Readonly<{ ok: true; principal: AccountPrincipal }> | Readonly<{ ok: false; response: unknown }>> {
	const accounts = await resolveAccounts()
	const result = await accounts.authenticateSession(cookie, event.context.specdeskOrigin)
	if (!result.ok) {
		// 別的 origin 的 session：不清掉 cookie，它在自己的 origin 還有效。
		const failure: AuthFailure = result.reason === 'other_origin'
			? { ok: false, status: 401, code: 'auth.invalid_credential', message: 'This session was created on another origin of this server. Sign in again here.' }
			: { ok: false, status: 401, code: 'auth.invalid_credential', message: 'Your session has ended or is not valid. Sign in again.', clearCookie: true }
		return { ok: false, response: sendAuthFailure(event, failure, { mcp: false, cookieName: SESSION_COOKIE_NAME }) }
	}
	if (STATE_CHANGING_METHODS.has(event.method.toUpperCase()) && !headerValue(event, 'origin')?.trim()) {
		const message = 'A state-changing request authenticated with the session cookie must send the Origin header. Browsers send it; scripts authenticate with Authorization: Bearer <token>.'
		return { ok: false, response: json(event, 403, { status: 'rejected', code: 'request.origin_required', message, diagnostics: [{ code: 'request.origin_required', path: '/headers/origin', message }] }) }
	}
	return { ok: true, principal: { type: 'account', account: sessionAccountOf(result.account), credential: 'session', credentialId: result.session.id } }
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
