import { getQuery, getRouterParam, readBody, setResponseHeader, setResponseStatus, type H3Event } from 'h3'
import { z } from 'zod'

import { AccountError, type AccountService } from '../platform/accounts/service'
import { PROJECT_PERMISSION_KEYS, ROLE_TEMPLATES } from '../platform/projects/permissions'
import { PROJECT_ERROR_HTTP_STATUS, ProjectError, type ProjectActor, type ProjectService } from '../platform/projects/service'
import { PROJECT_STATE_HTTP_STATUS, ProjectStateError } from '../platform/projects/state'
import { DAY_MS, TOKEN_ERROR_HTTP_STATUS, TokenError, type TokenService } from '../platform/projects/tokens'
import { getTokenService } from './platform-tokens'
import { requestPrincipal } from './access/http'
import { parseHttpPayload } from './authoring-http'
import { getAccountService } from './platform-accounts'
import { getProjectService } from './platform-projects'
import type { ProjectLifecycle } from './projects/lifecycle'
import { getServerRuntime } from './runtime'

/**
 * 專案、成員和職責的 HTTP 介面（P0-06；29 §2、§6–§8，22 §1.1）。只接受平台帳號的 cookie session（存取守衛把這些
 * 路由分成 `platform` 類別）；誰能做什麼由 `ProjectService` 判斷，和 CLI 共用同一份規則。帳號用帳號名稱指定。
 *
 * 專案（`:slug`）：
 * - `GET /api/projects`：我是成員的專案。`POST /api/projects`：建立專案（`policy.projectCreators`，D192）。
 * - `GET /api/projects/:slug`：專案和我的成員資格（成員或平台管理員）。
 * - `GET|POST /api/projects/:slug/members`、`PATCH|DELETE /api/projects/:slug/members/:accountId`：成員
 *   （改變的動作要 `project.admin`）。
 * - `GET|POST /api/projects/:slug/roles`、`PATCH|DELETE /api/projects/:slug/roles/:roleId`：職責；`GET` 同時回傳
 *   權限 key 的目錄和平台範本。
 * - `GET /api/projects/:slug/audit`：專案層級的紀錄。
 * - `POST /api/projects/:slug/archive`、`/unarchive`：專案管理或平台管理員（29 §7）。
 *
 * token（P0-07，22 §1.2；`src/platform/projects/tokens.ts`）：成員自己管理自己的 token，不必經過專案管理。
 * - `GET /api/projects/:slug/tokens`：我在這個專案的 token（遮罩，沒有 token 字串）。
 * - `POST /api/projects/:slug/tokens`：`{ name, type: "agent" | "personal", expiresAt (ISO 8601) | expiresInDays, roleIds?,
 *   permissions? }`，回傳 `{ token, secret }`；`secret` 只在這個回應出現一次。封存中拒絕（D197）。
 * - `DELETE /api/projects/:slug/tokens/:tokenId`：撤銷自己的 token；封存中也可以（D197）。
 * - `GET /api/projects/:slug/members/:accountId/tokens`：那位成員目前有效的 token，移除成員之前列出受影響的 token
 *   （專案管理）。
 *
 * 平台管理員：
 * - `GET /api/platform/projects`：全部的專案（狀態、沒有人管理、現在的專案管理），不含任何規格內容（29 §2）。
 * - `POST /api/platform/projects/:slug/admins`：把自己或別人加成專案管理，記進平台 audit log（29 §2）。
 * - `POST /api/platform/projects/:slug/delete`：`{ confirmName }`，只能刪已封存的專案（29 §7）。
 */

export type HttpProjectServices = Readonly<{
	projects: () => Promise<ProjectService>
	accounts: () => Promise<AccountService>
	lifecycle: () => ProjectLifecycle
	tokens?: () => Promise<TokenService>
}>

const defaults: HttpProjectServices = { projects: getProjectService, accounts: getAccountService, lifecycle: () => getServerRuntime().lifecycle, tokens: getTokenService }

const usernameSchema = z.string().min(1).max(64)
const roleIdsSchema = z.array(z.string().max(64)).max(64)
const createProjectSchema = z.object({
	name: z.string().max(400),
	slug: z.string().max(80),
	assignments: z.array(z.object({ account: usernameSchema, templates: z.array(z.string().max(64)).max(16) }).strict()).max(64).optional(),
}).strict()
const addMemberSchema = z.object({ account: usernameSchema, roleIds: roleIdsSchema.optional() }).strict()
const setMemberSchema = z.object({ roleIds: roleIdsSchema }).strict()
const permissionsSchema = z.array(z.string().max(64)).max(PROJECT_PERMISSION_KEYS.length * 2)
const createRoleSchema = z.object({ name: z.string().max(200), permissions: permissionsSchema.optional(), guidance: z.string().max(20_000).optional(), template: z.string().max(64).optional() }).strict()
const updateRoleSchema = z.object({ name: z.string().max(200).optional(), permissions: permissionsSchema.optional(), guidance: z.string().max(20_000).optional() }).strict()
const assignAdminSchema = z.object({ account: usernameSchema, roleId: z.string().max(64).optional() }).strict()
const deleteSchema = z.object({ confirmName: z.string().max(400) }).strict()
const createTokenSchema = z.object({
	name: z.string().max(400),
	type: z.string().max(32),
	expiresAt: z.string().max(64).optional(),
	expiresInDays: z.number().int().min(1).max(36_500).optional(),
	roleIds: roleIdsSchema.optional(),
	permissions: permissionsSchema.optional(),
}).strict()

function respond(event: H3Event, status: number, body: unknown) {
	setResponseStatus(event, status)
	setResponseHeader(event, 'Cache-Control', 'no-store')
	return body
}

function errorResponse(event: H3Event, error: unknown) {
	if (error instanceof ProjectStateError) {
		const status = PROJECT_STATE_HTTP_STATUS[error.code]
		return respond(event, status, { status: 'blocked', code: error.code, message: error.message, diagnostics: [{ code: error.code, path: '/', message: error.message }] })
	}
	if (error instanceof AccountError && error.code === 'account.not_found')
		return respond(event, 404, { status: 'invalid', code: 'project.account_not_found', message: error.message, diagnostics: [{ code: 'project.account_not_found', path: '/account', message: error.message }] })
	if (error instanceof TokenError) {
		const status = TOKEN_ERROR_HTTP_STATUS[error.code] ?? 400
		return respond(event, status, { status: status === 403 ? 'blocked' : status === 404 ? 'not_found' : 'invalid', code: error.code, message: error.message, diagnostics: [{ code: error.code, path: '/', message: error.message }] })
	}
	if (!(error instanceof ProjectError)) throw error
	const status = PROJECT_ERROR_HTTP_STATUS[error.code] ?? 400
	return respond(event, status, {
		status: status === 403 || status === 409 ? 'blocked' : status === 404 ? 'not_found' : 'invalid',
		code: error.code,
		...(error.code === 'auth.scope_denied' ? { requiredKeys: error.requiredKeys } : {}),
		message: error.message,
		diagnostics: [{ code: error.code, path: '/', message: error.message }],
	})
}

/** 請求的身分：存取守衛在 `platform` 類別的路由上一定放帳號的 principal。 */
function actorOf(event: H3Event): ProjectActor {
	const principal = requestPrincipal(event)
	if (principal.type === 'system') throw new Error('Project routes never see a system principal.')
	const accountId = principal.type === 'account' ? principal.account.id : principal.account?.id
	if (accountId === undefined) throw new Error('Project routes need a platform account session.')
	return { kind: 'account', accountId }
}

async function run(event: H3Event, work: (actor: ProjectActor) => Promise<unknown>, status = 200) {
	try {
		return respond(event, status, await work(actorOf(event)))
	}
	catch (error) {
		return errorResponse(event, error)
	}
}

async function payload<T>(event: H3Event, schema: z.ZodType<T>): Promise<Readonly<{ ok: true; data: T }> | Readonly<{ ok: false; response: unknown }>> {
	const parsed = parseHttpPayload(schema, (await readBody(event)) ?? {})
	return parsed.ok ? { ok: true, data: parsed.data } : { ok: false, response: respond(event, parsed.result.status, parsed.result.body) }
}

const param = (event: H3Event, name: string) => getRouterParam(event, name, { decode: true }) ?? ''

/**
 * 帳號名稱對應的帳號 ID；找不到時是空字串。服務先檢查權限、再檢查帳號，所以沒有權限的人一律得到權限的拒絕，
 * 不能拿這些路由探測帳號名稱是否存在。
 */
async function accountIdOf(services: HttpProjectServices, username: string): Promise<string> {
	try {
		return (await (await services.accounts()).findByUsername(username)).id
	}
	catch (error) {
		if (error instanceof AccountError && error.code === 'account.not_found') return ''
		throw error
	}
}

export function listMyProjectsForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	return run(event, async actor => ({ projects: actor.kind === 'account' ? await (await services.projects()).listProjectsForAccount(actor.accountId) : [] }))
}

export async function createProjectForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	const body = await payload(event, createProjectSchema)
	if (!body.ok) return body.response
	return run(event, async (actor) => {
		const assignments = body.data.assignments === undefined
			? undefined
			: await Promise.all(body.data.assignments.map(async assignment => ({ accountId: await accountIdOf(services, assignment.account), templates: assignment.templates })))
		return (await services.projects()).createProject({ name: body.data.name, slug: body.data.slug, ...(assignments ? { assignments } : {}) }, actor)
	}, 201)
}

export function getProjectForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	return run(event, async actor => (await services.projects()).getProject(param(event, 'slug'), actor))
}

export function listMembersForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	return run(event, async actor => ({ members: await (await services.projects()).listMembers(param(event, 'slug'), actor) }))
}

export async function addMemberForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	const body = await payload(event, addMemberSchema)
	if (!body.ok) return body.response
	return run(event, async actor => ({ member: await (await services.projects()).addMember(param(event, 'slug'), { accountId: await accountIdOf(services, body.data.account), roleIds: body.data.roleIds ?? [] }, actor) }), 201)
}

export async function setMemberForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	const body = await payload(event, setMemberSchema)
	if (!body.ok) return body.response
	return run(event, async actor => ({ member: await (await services.projects()).setMemberRoles(param(event, 'slug'), param(event, 'accountId'), body.data.roleIds, actor) }))
}

export function removeMemberForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	return run(event, async actor => ({ member: await (await services.projects()).removeMember(param(event, 'slug'), param(event, 'accountId'), actor) }))
}

export function listRolesForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	return run(event, async actor => ({
		roles: await (await services.projects()).listRoles(param(event, 'slug'), actor),
		permissionKeys: PROJECT_PERMISSION_KEYS,
		templates: ROLE_TEMPLATES,
	}))
}

export async function createRoleForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	const body = await payload(event, createRoleSchema)
	if (!body.ok) return body.response
	return run(event, async actor => ({ role: await (await services.projects()).createRole(param(event, 'slug'), body.data, actor) }), 201)
}

export async function updateRoleForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	const body = await payload(event, updateRoleSchema)
	if (!body.ok) return body.response
	return run(event, async actor => ({ role: await (await services.projects()).updateRole(param(event, 'slug'), param(event, 'roleId'), body.data, actor) }))
}

export function deleteRoleForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	return run(event, async actor => ({ role: await (await services.projects()).deleteRole(param(event, 'slug'), param(event, 'roleId'), actor) }))
}

export function projectAuditForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	const query = getQuery(event)
	const limit = typeof query.limit === 'string' && /^\d{1,4}$/u.test(query.limit) ? Number(query.limit) : 100
	return run(event, async actor => ({ events: await (await services.projects()).projectAudit(param(event, 'slug'), actor, { limit }) }))
}

export function archiveProjectForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	return run(event, actor => services.lifecycle().archive(param(event, 'slug'), actor))
}

export function unarchiveProjectForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	return run(event, async actor => ({ project: await services.lifecycle().unarchive(param(event, 'slug'), actor) }))
}

export function listPlatformProjectsForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	return run(event, async actor => ({ projects: await (await services.projects()).listAllProjects(actor) }))
}

export async function assignProjectAdminForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	const body = await payload(event, assignAdminSchema)
	if (!body.ok) return body.response
	return run(event, async actor => ({
		member: await (await services.projects()).assignProjectAdmin(param(event, 'slug'), { accountId: await accountIdOf(services, body.data.account), ...(body.data.roleId !== undefined ? { roleId: body.data.roleId } : {}) }, actor),
	}))
}

export async function deleteProjectForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	const body = await payload(event, deleteSchema)
	if (!body.ok) return body.response
	return run(event, actor => services.lifecycle().delete(param(event, 'slug'), body.data, actor))
}

const tokenService = (services: HttpProjectServices) => (services.tokens ?? getTokenService)()

/** 到期時間（毫秒）：`expiresAt`（ISO 8601）或 `expiresInDays`，只能給一個；都沒給時是 NaN（服務拒絕：到期日必填，D186）。 */
function expiryOf(body: Readonly<{ expiresAt?: string; expiresInDays?: number }>, now = Date.now()): number {
	if (body.expiresAt !== undefined && body.expiresInDays !== undefined) return Number.NaN
	if (body.expiresInDays !== undefined) return now + body.expiresInDays * DAY_MS
	if (body.expiresAt !== undefined && /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))?$/u.test(body.expiresAt)) return Date.parse(body.expiresAt)
	return Number.NaN
}

export function listTokensForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	return run(event, async actor => ({ tokens: await (await tokenService(services)).list(param(event, 'slug'), actor) }))
}

export async function createTokenForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	const body = await payload(event, createTokenSchema)
	if (!body.ok) return body.response
	const { expiresAt: _expiresAt, expiresInDays: _expiresInDays, ...rest } = body.data
	void _expiresAt
	void _expiresInDays
	// token 字串只在這個回應出現一次（22 §1.2）；之後只顯示遮罩。回應帶 `Cache-Control: no-store`。
	return run(event, async (actor) => {
		const created = await (await tokenService(services)).create(param(event, 'slug'), { ...rest, expiresAt: expiryOf(body.data) }, actor)
		return { token: created.token, secret: created.secret }
	}, 201)
}

export function revokeTokenForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	return run(event, async actor => ({ token: await (await tokenService(services)).revoke(param(event, 'slug'), param(event, 'tokenId'), actor) }))
}

export function listMemberTokensForHttp(event: H3Event, services: HttpProjectServices = defaults) {
	return run(event, async actor => ({ tokens: await (await tokenService(services)).listForMember(param(event, 'slug'), param(event, 'accountId'), actor) }))
}
