import { getRouterParam, readBody, setResponseHeader, setResponseStatus, type H3Event } from 'h3'
import { z } from 'zod'

import { memberLabel, type LabelPreset } from '../../application/access/labels'
import { effectiveKeys } from '../../application/access/policy'
import { MEMBER_KINDS } from '../../application/access/principal'
import { AccountError, type AccountService } from '../../platform/accounts/service'
import { transitionalProject } from '../runtime'
import { requestOrigin, servesRosterAdministration } from '../loopback-guard'
import { requestSession } from '../request-session'
import { getAccountService } from '../platform-accounts'
import { signOutForHttp } from '../accounts-http'
import { getProjectService } from '../platform-projects'
import { ProjectRuntimeError } from '../projects/registry'
import { accessErrorResponse, denyUnlessAllowed, denyUnlessProjectAllows, requestPrincipal, requestProjectState } from './http'
import { PROJECT_ADMIN_KEY } from '../../platform/projects/permissions'
import { projectRefusal, PROJECT_STATE_HTTP_STATUS, type ProjectOperation } from '../../platform/projects/state'
import { requestWriteGuard } from '../request-session'
import { parseHttpPayload } from '../authoring-http'
import { AccessError, type StoredMember } from './roster'

/**
 * HTTP surface for sessions, edit leases and Owner administration (accepted identity decisions
 * 5, 11 and 12, *Session model*). Administration is a human Owner's cookie session on a loopback
 * origin or an `https` configured origin (Rule 01a12500-b105-7773-822f-359d4dcbd1da).
 *
 * P0-05：登入改用平台帳號（`src/server/accounts-http.ts`），名冊的邀請連結、名冊 session 的清單和撤銷都拿掉了。
 * 名冊管理多了一件事：把人類成員連結到平台帳號（`account`，帳號名稱；`null` 解除連結）。
 */
/**
 * Permission key names (Rule 01a11c09-b85c-7d0b-a390-ca3dcd2e4a10). The roster checks each name and
 * refuses a new key outside the catalog (Clause 01a128be-9a51-726b-b5d9-f73bace107c5).
 */
const keysSchema = z.array(z.string())

/** 平台帳號的帳號名稱；`null` 解除連結（只有修改時）。 */
const accountSchema = z.string().max(64)

const addMemberSchema = z.object({
	nickname: z.string(),
	keys: keysSchema,
	kind: z.enum(MEMBER_KINDS).optional(),
	account: accountSchema.optional(),
}).strict()

/**
 * An edit sends the keys to grant and the keys to revoke, never the whole set: the server applies
 * them to the member's keys under the store lock, as `specdesk member set` does, so a change made
 * meanwhile through the CLI or by another manager is not reverted (owner ruling 1 of 2026-10-11 on
 * PR #191, https://github.com/DevilTea/uiux/discussions/140#discussioncomment-18864075). `kind` is
 * accepted so that a change of it is refused with `access.kind_immutable` (Clause
 * 01a12928-6237-7c28-8652-0b129079329b).
 */
const MAX_KEY_CHANGES = 256

const setMemberSchema = z.object({
	grant: keysSchema.max(MAX_KEY_CHANGES).optional(),
	revoke: keysSchema.max(MAX_KEY_CHANGES).optional(),
	nickname: z.string().optional(),
	kind: z.enum(MEMBER_KINDS).optional(),
	account: z.union([accountSchema, z.null()]).optional(),
}).strict()

const createTokenSchema = z.object({
	memberId: z.string(),
	label: z.string().max(120).optional(),
	expiresInDays: z.union([z.number().int().min(1).max(3650), z.null()]).optional(),
}).strict()

function noStore(event: H3Event) {
	setResponseHeader(event, 'Cache-Control', 'no-store')
}

function respond(event: H3Event, status: number, body: unknown) {
	setResponseStatus(event, status)
	noStore(event)
	return body
}

const access = () => transitionalProject().then(project => project.access())

/** 成員在管理介面上看到的平台帳號（P0-05）。 */
type MemberAccount = Readonly<{ id: string; username: string; displayName: string; active: boolean }> | null

/**
 * A stored member on the administration wire: its stored keys, unknown ones included, and its
 * label (Clause 01a11c09-a49b-78c7-9304-7b8239f8a8cf, computed now and never stored) among the
 * Workspace's Access presets (`AccessService.presets`, the presets file), and its linked platform account.
 */
function memberBody(member: StoredMember, presets: readonly LabelPreset[], account: MemberAccount) {
	const { accountId: _accountId, ...stored } = member
	void _accountId
	return { ...stored, label: memberLabel(member, presets), account }
}

async function memberAccounts(accounts: AccountService, members: readonly StoredMember[]): Promise<(member: StoredMember) => MemberAccount> {
	const byId = await accounts.accountsById(members.flatMap(member => member.accountId === undefined ? [] : [member.accountId]))
	return (member) => {
		const account = member.accountId === undefined ? undefined : byId.get(member.accountId)
		return account ? { id: account.id, username: account.username, displayName: account.displayName, active: account.active } : null
	}
}

/** 帳號名稱對應的平台帳號 ID；找不到時是名冊的 `access.account_not_found`。 */
async function resolveAccountId(username: string): Promise<string> {
	try {
		return (await (await getAccountService()).findByUsername(username)).id
	}
	catch (error) {
		if (error instanceof AccountError && error.code === 'account.not_found') throw new AccessError('access.account_not_found', error.message)
		throw error
	}
}

/**
 * `GET /api/session`: who is signed in (Clause 01a11485-faa9-74fe-8e0a-068cd770ff1c). `account` is
 * the platform account of the cookie session (P0-05); `member` is the account as a member of the
 * transitional project, with the roster keys that take effect on this session (`effectiveKeys`), or
 * `null` while the account is not a member of the project.
 *
 * P0-06：`project` 是過渡期的專案和這個人在專案裡的職責、專案權限（22 §1.1 的 key），不是成員時是 `null`。
 * 專案不存在或已刪除時 `workspaceRoot`、`hint` 是 `null`。
 */
export async function readSessionForHttp(event: H3Event) {
	const denied = denyUnlessAllowed(event, 'readSession')
	if (denied) return denied
	const principal = requestPrincipal(event)
	if (principal.type === 'system') return respond(event, 403, { status: 'blocked', code: 'auth.scope_denied', message: 'Not a member session.' })
	const service = await access().catch((error: unknown) => {
		if (error instanceof ProjectRuntimeError && error.code === 'project.not_found') return undefined
		throw error
	})
	return respond(event, 200, {
		account: principal.type === 'account' ? principal.account : principal.account ?? null,
		member: principal.type === 'member'
			? { id: principal.memberId, nickname: principal.nickname, kind: principal.kind, keys: effectiveKeys(principal), label: principal.label }
			: null,
		project: principal.type === 'member' ? await sessionProject(principal.project) : null,
		credential: principal.credential,
		workspaceRoot: service?.workspaceRoot ?? null,
		hint: service?.hint ?? null,
	})
}

/** 專案成員在 `GET /api/session` 上看到的專案（P0-06）。 */
async function sessionProject(membership: Readonly<{ id: string; roleIds: readonly string[]; permissions: readonly string[] }> | undefined) {
	if (!membership) return null
	const project = await (await getProjectService()).findProject(membership.id)
	if (!project) return null
	return { id: project.id, slug: project.slug, name: project.name, states: project.states, unmanaged: project.unmanaged, roleIds: membership.roleIds, permissions: membership.permissions }
}

export function endSessionForHttp(event: H3Event) {
	const denied = denyUnlessAllowed(event, 'endSession')
	if (denied) return denied
	return signOutForHttp(event)
}

export async function listLocksForHttp(event: H3Event) {
	const denied = denyUnlessAllowed(event, 'listLeases')
	if (denied) return denied
	return respond(event, 200, { locks: (await requestSession(event)).listLeases() })
}

export async function forceReleaseLockForHttp(event: H3Event) {
	// 專案的狀態（P0-06）：例如封存中的專案不能動租約。
	const stateRefused = denyUnlessProjectAllows(event, 'forceReleaseLease')
	if (stateRefused) return stateRefused
	const kind = getRouterParam(event, 'kind', { decode: true }) ?? ''
	const key = getRouterParam(event, 'key', { decode: true }) ?? ''
	const outcome = (await requestSession(event)).forceReleaseLease({ kind, key })
	const status = outcome.status === 'released' ? 200
		: outcome.status === 'not_found' ? 404
			: outcome.status === 'invalid' ? 400
				: 403
	return respond(event, status, outcome)
}

/**
 * The origin refusal of roster administration (Clause 01a12500-a619-7fa5-b7f6-797adaf52f34). It
 * does not depend on who asks, so it comes before the permission check and before the body is read.
 */
function refuseAdminOrigin(event: H3Event) {
	if (servesRosterAdministration(requestOrigin(event))) return undefined
	const code = 'access.admin_origin_rejected'
	const message = 'Roster administration (members and Tokens) is not served on a plain-HTTP network origin. Use the loopback URL on the server host, an https origin, or the specdesk member and token commands.'
	return respond(event, 403, { status: 'blocked', code, message, diagnostics: [{ code, path: '/', message }] })
}

/**
 * 名冊管理的改變是增加還是縮減存取（D197）：封存中的專案只能縮減（移除名冊成員、拿掉名冊 key、撤銷 token、解除
 * 帳號連結），不能新增成員、給 key、發 token。
 */
type RosterChange = 'read' | 'grow' | 'reduce'

function blocked(event: H3Event, status: number, code: string, message: string, requiredKeys?: readonly string[]) {
	return respond(event, status, { status: 'blocked', code, ...(requiredKeys ? { requiredKeys } : {}), message, diagnostics: [{ code, path: '/', message }] })
}

/**
 * 名冊管理的共同流程（P0-06）：
 * - origin、`administerAccess`（名冊的 `members.manage`，只在人的 cookie session 生效）；
 * - 呼叫的人在平台資料庫有過渡期專案的 `project.admin`：名冊管理能發出帶任何名冊 key 的 Agent token，所以不能只看
 *   名冊（P0-07 改成資料庫的 token 之前的過渡期）；
 * - 依改變的種類檢查專案狀態（D197）；
 * - 改變在專案的寫入閘門裡執行，執行之前重新讀專案狀態、成員資格和 `project.admin`（`projects/write-gate.ts`），
 *   所以封存（在閘門的獨占區段 commit）之後不會落地。移出專案或拿掉職責不是獨占的：已經在執行的改變仍然可能落地，
 *   之後開始的改變才會被拒絕。
 */
async function admin<T>(event: H3Event, run: (service: Awaited<ReturnType<typeof access>>) => Promise<T> | T, status = 200, change: RosterChange = 'read') {
	const refused = refuseAdminOrigin(event)
	if (refused) return refused
	const denied = denyUnlessAllowed(event, 'administerAccess')
	if (denied) return denied
	const state = requestProjectState(event)
	const operation: ProjectOperation | null = change === 'grow' ? 'project.admin' : change === 'reduce' ? 'project.access_reduce' : null
	if (state !== undefined) {
		const refusal = state === null ? { code: 'project.not_found' as const, message: 'This project does not exist or was deleted.' } : operation ? projectRefusal(state, operation) : undefined
		if (refusal) return blocked(event, PROJECT_STATE_HTTP_STATUS[refusal.code], refusal.code, refusal.message)
		const principal = requestPrincipal(event)
		if (principal.type !== 'member' || !principal.project?.permissions.includes(PROJECT_ADMIN_KEY))
			return blocked(event, 403, 'auth.scope_denied', 'Roster administration (members and tokens) requires the permission key `project.admin` in this project, besides the roster key `members.manage`.', [PROJECT_ADMIN_KEY])
	}
	try {
		const service = await access()
		await service.refresh(true)
		if (state === undefined || change === 'read') return respond(event, status, await run(service))
		const guarded = await requestWriteGuard(event, await transitionalProject())(operation, async () => run(service), { requireAdmin: true })
		if (!guarded.ok) {
			const code = guarded.refusal.code
			return blocked(event, code === 'auth.scope_denied' ? 403 : PROJECT_STATE_HTTP_STATUS[code], code, guarded.refusal.message, code === 'auth.scope_denied' ? [PROJECT_ADMIN_KEY] : undefined)
		}
		return respond(event, status, guarded.value)
	}
	catch (error) {
		noStore(event)
		return accessErrorResponse(event, error)
	}
}

/**
 * The roster's members, each with its stored keys, its label (Scenario 01a11c09-d61f) and its
 * linked platform account, and the presets the Members page starts a key set from (Rule
 * 01a11c09-ba80-7bef-96fe-4a4bae3ab528), each with its keys as they are now.
 */
export const listMembersForHttp = (event: H3Event) => admin(event, async (service) => {
	const roster = service.roster()
	const presets = await service.presets()
	const stored = roster.members.map(summary => service.member(summary.id)).filter((member): member is StoredMember => member !== undefined)
	const accountOf = await memberAccounts(await getAccountService(), stored)
	return {
		workspaceRoot: roster.workspaceRoot,
		hint: roster.hint,
		members: roster.members.map((summary) => {
			const member = service.member(summary.id)
			const { accountId: _accountId, ...rest } = summary
			void _accountId
			return member ? { ...rest, keys: member.keys, label: memberLabel(member, presets), account: accountOf(member) } : { ...rest, account: null }
		}),
		presets: presets.map(preset => ({ id: preset.id, name: preset.name, keys: preset.keys })),
	}
})

export async function addMemberForHttp(event: H3Event) {
	const refused = refuseAdminOrigin(event)
	if (refused) return refused
	const body = await readBody(event)
	const parsed = parseHttpPayload(addMemberSchema, body)
	if (!parsed.ok) return respond(event, parsed.result.status, parsed.result.body)
	return admin(event, async (service) => {
		const { account, ...input } = parsed.data
		const accountId = account === undefined ? undefined : await resolveAccountId(account)
		const member = await service.addMember({ ...input, ...(accountId !== undefined ? { accountId } : {}) })
		return { member: memberBody(member, await service.presets(), (await memberAccounts(await getAccountService(), [member]))(member)) }
	}, 201, 'grow')
}

export async function setMemberForHttp(event: H3Event) {
	const refused = refuseAdminOrigin(event)
	if (refused) return refused
	const id = getRouterParam(event, 'id', { decode: true }) ?? ''
	const parsed = parseHttpPayload(setMemberSchema, await readBody(event))
	if (!parsed.ok) return respond(event, parsed.result.status, parsed.result.body)
	// 只拿掉 key 或解除帳號連結是縮減存取（D197）；其他（給 key、改暱稱、連結帳號）是增加或調整。
	const { grant, nickname, kind, account: link } = parsed.data
	const reduces = (grant === undefined || grant.length === 0) && nickname === undefined && kind === undefined && (link === undefined || link === null)
	return admin(event, async (service) => {
		const { account, ...changes } = parsed.data
		const accountId = account === undefined ? undefined : account === null ? null : await resolveAccountId(account)
		const member = await service.setMember(id, { ...changes, ...(accountId !== undefined ? { accountId } : {}) })
		return { member: memberBody(member, await service.presets(), (await memberAccounts(await getAccountService(), [member]))(member)) }
	}, 200, reduces ? 'reduce' : 'grow')
}

export function removeMemberForHttp(event: H3Event) {
	const id = getRouterParam(event, 'id', { decode: true }) ?? ''
	return admin(event, async (service) => {
		const member = await service.removeMember(id)
		return { member: memberBody(member, await service.presets(), null) }
	}, 200, 'reduce')
}

export const listTokensForHttp = (event: H3Event) => admin(event, service => ({ tokens: service.tokens() }))

export async function createTokenForHttp(event: H3Event) {
	const refused = refuseAdminOrigin(event)
	if (refused) return refused
	const parsed = parseHttpPayload(createTokenSchema, await readBody(event))
	if (!parsed.ok) return respond(event, parsed.result.status, parsed.result.body)
	return admin(event, async (service) => {
		const issued = await service.createToken(parsed.data)
		const { hash: _hash, ...token } = issued.entry
		void _hash
		// The plaintext is shown once, here; only its hash is stored.
		return { token, credential: issued.credential }
	}, 201, 'grow')
}

export function revokeTokenForHttp(event: H3Event) {
	const id = getRouterParam(event, 'id', { decode: true }) ?? ''
	return admin(event, async (service) => {
		const { hash: _hash, ...token } = await service.revokeToken(id)
		void _hash
		return { token }
	}, 200, 'reduce')
}

export const mcpAttemptsForHttp = (event: H3Event) => admin(event, service => service.mcpAttempts())
