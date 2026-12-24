import { getQuery, getRouterParam, readBody, setResponseHeader, setResponseStatus, type H3Event } from 'h3'
import { z } from 'zod'

import { AuditQueryError } from '../platform/accounts/audit'
import { describeProvider } from '../platform/accounts/providers'
import { clientAddress, type TrustProxy } from '../platform/accounts/rate-limit'
import { SESSION_COOKIE_NAME, setupLinkUrl } from '../platform/accounts/secrets'
import { AccountError, ACCOUNT_ERROR_HTTP_STATUS, MAX_SETUP_LINK_HOURS, type AccountService, type AccountView, type IssuedSetupLink } from '../platform/accounts/service'
import { describePlatformConfig, getPlatformConfig } from '../platform/config'
import { auditQueryErrorBody, parseAuditQuery } from './audit-http'
import { parseHttpPayload } from './authoring-http'
import { clearedCookie, requestPrincipal, secureCookieFor, sessionCookie } from './access/http'
import { requestOrigin, servesAccountAdministration } from './loopback-guard'
import { getAccountService } from './platform-accounts'
import { getProjectService, getRejectionCountStore } from './platform-projects'
import type { ProjectService } from '../platform/projects/service'
import type { RejectionCountStore } from '../platform/rejections/counts'

/**
 * 平台帳號和登入的 HTTP 介面（P0-05、29 §3、D118、D186、D187）。
 *
 * 不需要登入的（`classifyRequest` 列為 public）：
 * - `GET /api/auth/providers`：啟用的登入提供者和密碼最短長度，登入頁照這個畫。
 * - `POST /api/auth/sign-in`：`{ identifier, password, provider? }`，成功時設定 session cookie。
 * - `POST /api/auth/setup-link`：`{ token }`，設定密碼的頁面先查連結是誰的、什麼時候到期。
 * - `POST /api/auth/set-password`：`{ token, password }`，用一次性的設定連結設定密碼。
 *
 * Workbench 的 session（cookie session）：
 * - `GET /api/session`：登入的帳號（{@link readSessionForHttp}）；`DELETE /api/session`：登出（{@link signOutForHttp}）。
 *
 * 平台管理員（啟用中的帳號、cookie session，只在 loopback 或 https 的 origin 提供，因為回應帶
 * 一次性的設定連結）：
 * - `GET /api/platform/accounts`、`POST /api/platform/accounts`、`PATCH /api/platform/accounts/:id`
 *   （`displayName`、`email`、`admin`、`active`）、`POST /api/platform/accounts/:id/setup-link`；
 * - `GET /api/platform/audit`：平台 audit log，`{ events, nextCursor }`（篩選和分頁見 `audit-http.ts`）。
 * - `GET /api/platform/rejection-counts`：寫入、merge 和分支合併被拒的計數表（D283、D462、D480），見 {@link rejectionCountsForHttp}。
 *
 * 權杖只放在設定連結網址的 fragment 和請求的 body 裡，不放在路徑或查詢參數，不會進 log。
 */

function respond(event: H3Event, status: number, body: unknown) {
	setResponseStatus(event, status)
	setResponseHeader(event, 'Cache-Control', 'no-store')
	return body
}

function refusal(event: H3Event, status: number, code: string, message: string, path = '/') {
	return respond(event, status, { status: status === 403 ? 'blocked' : 'rejected', code, message, diagnostics: [{ code, path, message }] })
}

function accountErrorResponse(event: H3Event, error: unknown) {
	if (!(error instanceof AccountError)) throw error
	if (error.retryAfterSeconds) setResponseHeader(event, 'Retry-After', error.retryAfterSeconds)
	const status = ACCOUNT_ERROR_HTTP_STATUS[error.code] ?? 400
	return respond(event, status, { status: status === 503 ? 'unavailable' : status === 429 || status === 401 ? 'rejected' : 'invalid', code: error.code, message: error.message, diagnostics: [{ code: error.code, path: '/', message: error.message }] })
}

function matchedOrigin(event: H3Event): string {
	const origin = requestOrigin(event)
	if (!origin) throw new Error('No matched origin is attached to this request; the request gate must run first.')
	return origin.origin
}

function header(event: H3Event, name: string): string | undefined {
	const value = event.node.req.headers[name]
	return Array.isArray(value) ? value.join(', ') : value
}

/** 頻率限制用的連線來源（`SPECDESK_TRUST_PROXY`，見 `rate-limit.ts` 的 `clientAddress`）。 */
export function requestClientAddress(event: H3Event, trustProxy: TrustProxy = getPlatformConfig().network.trustProxy): string {
	return clientAddress({ remoteAddress: event.node.req.socket?.remoteAddress, forwardedFor: header(event, 'x-forwarded-for'), trustProxy })
}

const MAX_SECRET_FIELD = 2048
const signInSchema = z.object({ identifier: z.string().max(320), password: z.string().max(MAX_SECRET_FIELD * 4), provider: z.string().max(64).optional() }).strict()
const tokenSchema = z.object({ token: z.string().max(MAX_SECRET_FIELD) }).strict()
const setPasswordSchema = z.object({ token: z.string().max(MAX_SECRET_FIELD), password: z.string().max(MAX_SECRET_FIELD * 4) }).strict()
const firstAdminSchema = z.object({
	token: z.string().max(MAX_SECRET_FIELD),
	username: z.string().max(64),
	displayName: z.string().max(400).optional(),
	email: z.union([z.string().max(320), z.null()]).optional(),
	password: z.string().max(MAX_SECRET_FIELD * 4),
}).strict()
const hoursSchema = z.number().int().min(1).max(MAX_SETUP_LINK_HOURS)
const createAccountSchema = z.object({
	username: z.string().max(64),
	displayName: z.string().max(400).optional(),
	email: z.union([z.string().max(320), z.null()]).optional(),
	admin: z.boolean().optional(),
	setupLinkHours: hoursSchema.optional(),
}).strict()
const updateAccountSchema = z.object({
	displayName: z.string().max(400).optional(),
	email: z.union([z.string().max(320), z.null()]).optional(),
	admin: z.boolean().optional(),
	active: z.boolean().optional(),
}).strict()
const regenerateSchema = z.object({ setupLinkHours: hoursSchema.optional() }).strict()

export type HttpAccountServices = Readonly<{ accounts: () => Promise<AccountService>; trustProxy?: () => TrustProxy; projects?: () => Promise<ProjectService>; rejections?: () => Promise<RejectionCountStore> }>

const defaults: HttpAccountServices = { accounts: getAccountService }

async function body(event: H3Event): Promise<unknown> {
	return (await readBody(event)) ?? {}
}

export async function providersForHttp(event: H3Event, services: HttpAccountServices = defaults) {
	const accounts = await services.accounts()
	return respond(event, 200, { providers: accounts.providers().map(describeProvider), passwordMinLength: accounts.passwordMinLength })
}

export async function signInForHttp(event: H3Event, services: HttpAccountServices = defaults) {
	const parsed = parseHttpPayload(signInSchema, await body(event))
	if (!parsed.ok) return respond(event, parsed.result.status, parsed.result.body)
	const accounts = await services.accounts()
	try {
		const result = await accounts.signIn(parsed.data, {
			clientAddress: requestClientAddress(event, services.trustProxy?.()),
			origin: matchedOrigin(event),
			userAgent: header(event, 'user-agent'),
		})
		setResponseHeader(event, 'Set-Cookie', sessionCookie(SESSION_COOKIE_NAME, result.cookieValue, result.maxAgeSeconds, secureCookieFor(event)))
		return respond(event, 200, { account: publicAccount(result.account), session: { id: result.session.id, expiresAt: result.session.expiresAt } })
	}
	catch (error) {
		return accountErrorResponse(event, error)
	}
}

export async function inspectSetupLinkForHttp(event: H3Event, services: HttpAccountServices = defaults) {
	const parsed = parseHttpPayload(tokenSchema, await body(event))
	if (!parsed.ok) return respond(event, parsed.result.status, parsed.result.body)
	const accounts = await services.accounts()
	try {
		return respond(event, 200, await accounts.inspectSetupLink(parsed.data.token, { clientAddress: requestClientAddress(event, services.trustProxy?.()) }))
	}
	catch (error) {
		return accountErrorResponse(event, error)
	}
}

export async function setPasswordForHttp(event: H3Event, services: HttpAccountServices = defaults) {
	const parsed = parseHttpPayload(setPasswordSchema, await body(event))
	if (!parsed.ok) return respond(event, parsed.result.status, parsed.result.body)
	const accounts = await services.accounts()
	try {
		const account = await accounts.setPasswordWithLink(parsed.data.token, parsed.data.password, { clientAddress: requestClientAddress(event, services.trustProxy?.()) })
		return respond(event, 200, { status: 'password_set', username: account.username })
	}
	catch (error) {
		return accountErrorResponse(event, error)
	}
}

/** 建立第一位平台管理員的頁面先看一下連結（29 §2，D433）。 */
export async function inspectFirstAdminLinkForHttp(event: H3Event, services: HttpAccountServices = defaults) {
	const parsed = parseHttpPayload(tokenSchema, await body(event))
	if (!parsed.ok) return respond(event, parsed.result.status, parsed.result.body)
	const accounts = await services.accounts()
	try {
		return respond(event, 200, await accounts.inspectFirstAdminLink(parsed.data.token, { clientAddress: requestClientAddress(event, services.trustProxy?.()) }))
	}
	catch (error) {
		return accountErrorResponse(event, error)
	}
}

/** 用伺服器印出的一次性連結建立第一位平台管理員（29 §2，D433）。 */
export async function createFirstAdminForHttp(event: H3Event, services: HttpAccountServices = defaults) {
	const parsed = parseHttpPayload(firstAdminSchema, await body(event))
	if (!parsed.ok) return respond(event, parsed.result.status, parsed.result.body)
	const accounts = await services.accounts()
	const { token, ...input } = parsed.data
	try {
		const account = await accounts.createFirstAdmin(token, input, { clientAddress: requestClientAddress(event, services.trustProxy?.()) })
		return respond(event, 201, { status: 'created', username: account.username })
	}
	catch (error) {
		return accountErrorResponse(event, error)
	}
}

/** 登入的人看得到的帳號欄位。 */
function publicAccount(account: AccountView) {
	return { id: account.id, username: account.username, displayName: account.displayName, email: account.email, admin: account.admin }
}

/**
 * `GET /api/session`：誰登入了這個 Workbench（P0-05）。只接受平台帳號的 session cookie（存取守衛拒絕帶到這裡的 token）。
 * `account` 是 session 的平台帳號；`capabilities.createProjects` 照平台設定的 `policy.projectCreators`（29 §2、D192）預先告訴
 * Workbench 要不要顯示「建立專案」，建立時伺服器照樣重新檢查（`ProjectService.createProject`）。帳號在各專案的職責和權限由
 * `GET /api/projects/:slug` 回傳，不在這裡。
 */
export function readSessionForHttp(event: H3Event) {
	const principal = requestPrincipal(event)
	if (principal.type !== 'account')
		return refusal(event, 403, 'auth.scope_denied', 'The Workbench session belongs to a person signed in to the Workbench; a project token has none.')
	let createProjects = principal.account.admin
	try { createProjects ||= getPlatformConfig().policy.projectCreators === 'everyone' }
	catch { /* 沒有平台設定的測試：只有平台管理員 */ }
	return respond(event, 200, { account: principal.account, credential: principal.credential, capabilities: { createProjects } })
}

/** 登出（`DELETE /api/session`）：作廢這個 session，清掉 cookie。 */
export async function signOutForHttp(event: H3Event, services: HttpAccountServices = defaults) {
	const principal = requestPrincipal(event)
	if (principal.type !== 'account')
		return refusal(event, 403, 'auth.scope_denied', 'Signing out ends a Workbench session; a project token has none. Revoke the token instead.')
	await (await services.accounts()).signOut(principal.credentialId)
	setResponseHeader(event, 'Set-Cookie', clearedCookie(SESSION_COOKIE_NAME, secureCookieFor(event)))
	return respond(event, 200, { status: 'signed_out' })
}

// ---- 平台管理員 ----

/** origin 的拒絕和是誰無關，所以在讀 body、查權限之前。 */
function refuseAdminOrigin(event: H3Event): unknown | undefined {
	if (servesAccountAdministration(requestOrigin(event))) return undefined
	return refusal(event, 403, 'platform.admin_origin_rejected', 'Platform administration is not served on a plain-HTTP network origin, because its answers carry one-time setup links. Use the loopback URL on the server host, an https origin, or the specdesk account commands.')
}

/**
 * 平台管理員的前置檢查：origin（loopback 或 https）、cookie session 的帳號，以及那個帳號
 * 現在是不是啟用中的平台管理員（每次讀資料庫）。通過時回傳管理員的帳號 ID。
 */
async function requireAdmin(event: H3Event, accounts: AccountService): Promise<Readonly<{ ok: true; accountId: string }> | Readonly<{ ok: false; response: unknown }>> {
	const refused = refuseAdminOrigin(event)
	if (refused) return { ok: false, response: refused }
	const principal = requestPrincipal(event)
	const accountId = principal.type === 'account' ? principal.account.id : undefined
	if (accountId === undefined)
		return { ok: false, response: refusal(event, 403, 'platform.admin_required', 'Platform administration needs a platform administrator signed in to the Workbench; bearer tokens cannot perform it.') }
	if (!await accounts.isActiveAdmin(accountId))
		return { ok: false, response: refusal(event, 403, 'platform.admin_required', 'Only a platform administrator can manage accounts.') }
	return { ok: true, accountId }
}

async function admin(event: H3Event, services: HttpAccountServices, run: (accounts: AccountService, adminId: string) => Promise<unknown>, status = 200) {
	const accounts = await services.accounts()
	const allowed = await requireAdmin(event, accounts)
	if (!allowed.ok) return allowed.response
	try {
		return respond(event, status, await run(accounts, allowed.accountId))
	}
	catch (error) {
		return accountErrorResponse(event, error)
	}
}

/** 設定連結在回應裡的樣子：網址用請求的 origin（Workbench 開在哪個 origin，連結就指向哪裡）。 */
function linkBody(event: H3Event, link: IssuedSetupLink) {
	return { url: setupLinkUrl(matchedOrigin(event), link.token), expiresAt: link.expiresAt }
}

export function listAccountsForHttp(event: H3Event, services: HttpAccountServices = defaults) {
	return admin(event, services, async accounts => ({ accounts: await accounts.listAccounts() }))
}

export async function createAccountForHttp(event: H3Event, services: HttpAccountServices = defaults) {
	const refused = refuseAdminOrigin(event)
	if (refused) return refused
	const parsed = parseHttpPayload(createAccountSchema, await body(event))
	if (!parsed.ok) return respond(event, parsed.result.status, parsed.result.body)
	return admin(event, services, async (accounts, adminId) => {
		const created = await accounts.createAccount(parsed.data, { kind: 'account', accountId: adminId })
		return { account: created.account, setupLink: linkBody(event, created.setupLink) }
	}, 201)
}

export async function updateAccountForHttp(event: H3Event, services: HttpAccountServices = defaults) {
	const id = getRouterParam(event, 'id', { decode: true }) ?? ''
	const refused = refuseAdminOrigin(event)
	if (refused) return refused
	const parsed = parseHttpPayload(updateAccountSchema, await body(event))
	if (!parsed.ok) return respond(event, parsed.result.status, parsed.result.body)
	return admin(event, services, async (accounts, adminId) => {
		const actor = { kind: 'account', accountId: adminId } as const
		const { displayName, email, admin: makeAdmin, active } = parsed.data
		let account = await accounts.getAccount(id)
		if (displayName !== undefined || email !== undefined) account = (await accounts.updateProfile(id, { ...(displayName !== undefined ? { displayName } : {}), ...(email !== undefined ? { email } : {}) }, actor)).account
		if (makeAdmin !== undefined) account = (await accounts.setAdmin(id, makeAdmin, actor)).account
		if (active === false) account = (await accounts.deactivate(id, actor)).account
		if (active === true) account = (await accounts.restore(id, actor)).account
		return { account }
	})
}

export async function regenerateSetupLinkForHttp(event: H3Event, services: HttpAccountServices = defaults) {
	const id = getRouterParam(event, 'id', { decode: true }) ?? ''
	const refused = refuseAdminOrigin(event)
	if (refused) return refused
	const parsed = parseHttpPayload(regenerateSchema, await body(event))
	if (!parsed.ok) return respond(event, parsed.result.status, parsed.result.body)
	return admin(event, services, async (accounts, adminId) => {
		const issued = await accounts.regenerateSetupLink(id, { kind: 'account', accountId: adminId }, parsed.data)
		return { account: issued.account, setupLink: linkBody(event, issued.setupLink), revokedSessions: issued.revokedSessions }
	}, 201)
}

/**
 * 平台 audit log（P0-16）：只給啟用中的平台管理員（cookie session、loopback 或 https 的 origin，和其他平台管理一樣）。
 * `{ events, nextCursor }`，篩選和分頁的參數見 `audit-http.ts`；只有平台層級的紀錄，不含任何專案的操作紀錄（29 §2）。
 * 權限先檢查，參數之後才看：不是平台管理員的人一律得到 403。
 */
export async function listAuditForHttp(event: H3Event, services: HttpAccountServices = defaults) {
	const accounts = await services.accounts()
	const allowed = await requireAdmin(event, accounts)
	if (!allowed.ok) return allowed.response
	try {
		const page = await accounts.auditLog(parseAuditQuery(getQuery(event), { allowProject: true }))
		return respond(event, 200, { events: page.events, nextCursor: page.nextCursor })
	}
	catch (error) {
		if (error instanceof AuditQueryError) return respond(event, 400, auditQueryErrorBody(error))
		throw error
	}
}

/**
 * `GET /api/platform/accounts/:id/deactivation-impact`：停用這個帳號之前要列出的影響（22 §1.2〔推得：D85、D123〕）：他在各專案
 * 還有效的 token（名稱、類型、到期日和專案，沒有 token 字串；停用時一併撤銷，恢復後也不會回來），以及會變成「沒有人管理」的專案
 * （D187）。條件和其他平台管理一樣；帳號不存在時 404。
 */
export function accountDeactivationImpactForHttp(event: H3Event, services: HttpAccountServices = defaults) {
	const id = getRouterParam(event, 'id', { decode: true }) ?? ''
	return admin(event, services, async (accounts, adminId) => {
		const account = await accounts.getAccount(id)
		return { account: { id: account.id, username: account.username, active: account.active }, ...await (await (services.projects ?? getProjectService)()).deactivationImpact(account.id, { kind: 'account', accountId: adminId }) }
	})
}

/**
 * `GET /api/platform/settings`：目前生效的平台設定，Workbench 的唯讀設定頁用（P0-18；29 §4「Workbench 的管理頁面以唯讀方式
 * 顯示目前生效的設定」）。只給啟用中的平台管理員，條件和其他平台管理一樣（cookie session、loopback 或 https 的 origin）。
 * 內容是 {@link describePlatformConfig}：機密只說有沒有設定，資料庫網址遮掉密碼和查詢參數。
 */
export function platformSettingsForHttp(event: H3Event, services: HttpAccountServices = defaults) {
	return admin(event, services, async () => ({ settings: describePlatformConfig(getPlatformConfig()) }))
}

/**
 * `GET /api/platform/rejection-counts`：寫入、merge 和分支合併被拒的計數表（D270 的 dogfood 統計；26 §3〔共識：D283、D462、D480〕），
 * 只給平台管理員（D283；D480 先只有這個 HTTP 出口），條件和其他平台管理一樣（cookie session、loopback 或 https 的 origin）。回應是
 * `{ writes, merges, branchMerges }`：寫入、`merge.*`、`branch_merge.*` 分開列、不合併計數（D462 (1)、D480）；每一列是
 * `{ date, project: { id, slug, name }, code, count, details: [{ code, count }] }`，日期是 UTC，`details` 是這個代碼底下各個診斷碼出現的
 * 次數。專案刪除時它的計數一起刪掉（D480），所以 `slug`、`name` 只在刪除和讀取同時發生時才可能是 null。沒有查詢參數。
 */
export function rejectionCountsForHttp(event: H3Event, services: HttpAccountServices = defaults) {
	return admin(event, services, async () => {
		const report = await (await (services.rejections ?? getRejectionCountStore)()).report()
		return { writes: report.writes, merges: report.merges, branchMerges: report.branchMerges }
	})
}
