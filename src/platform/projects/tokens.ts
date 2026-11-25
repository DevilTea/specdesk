import type { Kysely } from 'kysely'

import { generateUuidV7 } from '../../domain/uuid-v7'
import { diagnostics } from '../../logging/diagnostics'
import { recordAudit } from '../accounts/audit'
import { generateProjectToken, hashSecret, maskProjectToken, parseProjectToken, secretMatchesHash } from '../accounts/secrets'
import { credentialSurvives } from '../accounts/service'
import type { PlatformPolicy } from '../config'
import type { PlatformSchema } from '../database/schema'
import { AGENT_TOKEN_UNGRANTABLE_KEYS, inPermissionOrder, isProjectPermissionKey, unionOfPermissions, type ProjectPermissionKey } from './permissions'
import { ProjectError, type ProjectActor, type ProjectService } from './service'
import { assertProjectAllows } from './state'

/**
 * 專案的 token（22 §1.2；D85、D123、D166、D179、D186、D197）。伺服器和 CLI（只有列出和撤銷，見下面）共用這一份規則。
 *
 * - **歸屬**：一個 token 只屬於一個專案和一個帳號（D123）。名冊上只有人，token 是那個人的憑證。
 * - **兩種類型**，建立時決定、之後不能改：
 *   - Agent token（`agent`）一律扣掉不能授予 Agent token 的權限（{@link AGENT_TOKEN_UNGRANTABLE_KEYS}）；
 *   - 個人 token（`personal`）可以帶那些權限，除非平台設定或 Workspace 設定禁止（D85，{@link TokenPolicy}）。
 * - **限定職責**（D179，只有 Agent token）：選它代表擁有者的哪些職責，權限上限是這些職責的聯集，再扣掉不能授予
 *   Agent token 的權限。職責以 ID 記下；之後擁有者失去某個職責，或職責被刪掉，那個職責就不再算進上限。
 * - **縮小**：建立時可以只帶上限裡的一部分權限。沒有縮小的 token，範圍就是上限本身，跟著上限變動。
 * - **每次請求重新計算**（{@link tokenPermissions}）：從擁有者目前的成員資格、職責和職責的權限算出上限，再和 token
 *   自己的範圍取交集。被移出專案、帳號停用、失去職責都立刻生效。
 *   - 帳號停用過：停用之前發的 token 一律失效，恢復後也不會回來（29 §2，`accounts.credentials_revoked_at`）。
 *   - 被移出專案後又被加回來：加回來之前發的 token 一律失效（22 §1.2「一併失效」；成員關係的 `created_at` 比 token
 *     新）。
 * - **到期**（D186）：建立時一定要給到期時間，不能超過平台的最長效期；最長效期在每次請求時檢查，平台調低之後，
 *   建立時間加上新的最長效期已經過去的 token 立即失效。
 * - **管理**：成員自己建立、列出、撤銷自己在這個專案的 token，不必經過專案管理（22 §1.2）。建立只限 Workbench 的
 *   登入 session（「在專案的設定頁建立」）；CLI 只能列出和撤銷（主機上的操作者縮減存取，比照 29 §5 的〔推得：D193〕），
 *   不能替別人發 token：那個 token 寫的內容會算成那個人寫的（D23）。
 * - **封存**（D197）：不能發 token，可以撤銷。
 * - **紀錄**：建立和撤銷記進專案層級的操作紀錄（`project.token_created`、`project.token_revoked`）。token 字串只在
 *   建立的回應裡出現一次，之後只顯示遮罩（{@link maskProjectToken}）。
 */

export const TOKEN_TYPES = Object.freeze(['agent', 'personal'] as const)
export type TokenType = typeof TOKEN_TYPES[number]

export const TOKEN_NAME_MAX_LENGTH = 80
export const DAY_MS = 24 * 60 * 60 * 1000
/** `last_used_at` 最多每這麼久寫一次。 */
const LAST_USED_WRITE_INTERVAL_MS = 60_000

export type TokenErrorCode
	= | 'token.invalid_name'
		| 'token.invalid_type'
		| 'token.invalid_expiry'
		| 'token.expiry_too_long'
		| 'token.invalid_roles'
		| 'token.role_not_held'
		| 'token.unknown_permission'
		| 'token.permission_exceeds_cap'
		| 'token.agent_ungrantable'
		| 'token.policy_forbids'
		| 'token.not_found'
		| 'token.session_required'

export const TOKEN_ERROR_HTTP_STATUS: Readonly<Partial<Record<TokenErrorCode, number>>> = {
	'token.not_found': 404,
	'token.policy_forbids': 403,
	'token.session_required': 403,
}

export class TokenError extends Error {
	readonly code: TokenErrorCode
	constructor(code: TokenErrorCode, message: string) {
		super(message)
		this.name = 'TokenError'
		this.code = code
	}
}

/**
 * token 用到的平台政策（29 §4、D192）：最長效期，以及個人 token 能不能帶不能授予 Agent token 的權限（D85）。用函式
 * 讀，每次請求都看當下的值。
 */
export type TokenPolicy = Pick<PlatformPolicy, 'tokenMaxLifetimeDays' | 'personalTokenElevatedPermissions'>

/**
 * Workspace 設定裡的個人 token 政策（D85、D166）。P0-15 實作 Workspace 設定時接上：要讀專案**預設分支**上的版本
 * （遠端 HEAD；資料庫有覆寫時以覆寫為準），不是變更集的目標分支。回傳 `deny` 時，個人 token 不能帶不能授予 Agent
 * token 的權限；和平台設定任何一邊禁止就生效。讀不到（還沒初始化、讀取失敗）時這裡不替它決定，由實作回傳 `allow`
 * 或 `deny`；丟出錯誤時視為 `deny`（fail closed）。
 */
export type WorkspacePersonalTokenPolicy = (projectId: string) => Promise<'allow' | 'deny'>

export type TokenServiceOptions = Readonly<{
	db: Kysely<PlatformSchema>
	projects: ProjectService
	policy: () => TokenPolicy
	/** 沒有給時視為 Workspace 那一邊允許（P0-15 之前）。 */
	workspacePersonalTokenPolicy?: WorkspacePersonalTokenPolicy
	now?: () => number
}>

export type TokenStatus = 'active' | 'expired' | 'revoked' | 'inactive'

/** 列出 token 時看到的樣子：沒有 token 字串、沒有雜湊。 */
export type TokenView = Readonly<{
	id: string
	name: string
	type: TokenType
	/** 遮罩後的 token（`specdesk_tk_<查詢 ID>_********`）。 */
	display: string
	accountId: string
	/** 限定的職責（D179）；沒有限定時是 null。 */
	roleIds: readonly string[] | null
	/** 縮小後的範圍；沒有縮小時是 null（範圍就是上限）。 */
	scope: readonly ProjectPermissionKey[] | null
	/** 現在實際有效的權限（每次重新計算）；失效的 token 是空的。 */
	permissions: readonly ProjectPermissionKey[]
	status: TokenStatus
	createdAt: string
	expiresAt: string
	lastUsedAt: string | null
	revokedAt: string | null
}>

/**
 * 驗證成功的 token：P0-12 依 D23、D178 判斷作者（token 寫的內容算擁有者寫的）和 trailer 的 `via agent-token:ID`、
 * `via personal-token:ID`（D129）要的資料。
 */
export type TokenIdentity = Readonly<{
	tokenId: string
	type: TokenType
	name: string
	projectId: string
	account: Readonly<{ id: string; username: string; displayName: string }>
	/** 限定職責的 Agent token：擁有者目前仍然擁有的那些限定職責；沒有限定時是 null。 */
	roleIds: readonly string[] | null
	/** 擁有者目前在這個專案的職責。 */
	memberRoleIds: readonly string[]
	/** 這次請求有效的權限（{@link tokenPermissions}）。 */
	permissions: readonly ProjectPermissionKey[]
	expiresAt: number
}>

/**
 * 驗證失敗的原因：`malformed`、`unknown`（查不到或秘密不符）算猜測，計入頻率限制；其他的是拿著真的 token、但它已經
 * 不能用，不算猜測。
 */
export type TokenFailureReason = 'malformed' | 'unknown' | 'revoked' | 'expired' | 'other_project' | 'inactive'

/** 失敗時：拿著真的 token（不是猜測）的話，`tokenId` 是那個 token，呼叫端可以清掉記住的狀態。 */
export type TokenAuthResult = Readonly<{ ok: true; identity: TokenIdentity }> | Readonly<{ ok: false; reason: TokenFailureReason; tokenId?: string }>

export function isTokenGuess(reason: TokenFailureReason): boolean {
	return reason === 'malformed' || reason === 'unknown'
}

/**
 * token 這次請求的權限（22 §1.2、D85、D179）。上限：限定職責時是那些職責（擁有者仍然擁有的）的權限聯集，否則是擁有者
 * 目前的全部權限；Agent token、或政策禁止時的個人 token，扣掉不能授予 Agent token 的權限；有縮小時再和範圍取交集。
 */
export function tokenPermissions(input: Readonly<{
	type: TokenType
	/** 擁有者目前的權限（職責的聯集）。 */
	memberPermissions: readonly string[]
	/** 限定職責時，那些職責中擁有者仍然擁有的權限聯集；沒有限定時是 undefined。 */
	scopedRolePermissions?: readonly string[]
	/** 縮小後的範圍；沒有縮小時是 undefined。 */
	scope?: readonly string[]
	/** 個人 token 能不能帶不能授予 Agent token 的權限（平台和 Workspace 都允許）。 */
	elevatedAllowed: boolean
}>): ProjectPermissionKey[] {
	let cap = inPermissionOrder(input.scopedRolePermissions ?? input.memberPermissions)
	if (input.type === 'agent' || !input.elevatedAllowed) cap = cap.filter(key => !AGENT_TOKEN_UNGRANTABLE_KEYS.includes(key))
	if (input.scope === undefined) return cap
	const scope = new Set(input.scope)
	return cap.filter(key => scope.has(key))
}

type TokenRow = PlatformSchema['project_tokens']

type MemberState = Readonly<{
	active: boolean
	credentialsRevokedAt: number | null
	joinedAt: number
	username: string
	displayName: string
	roleIds: readonly string[]
	roles: ReadonlyMap<string, readonly string[]>
}>

const iso = (ms: number | null) => ms === null ? null : new Date(Number(ms)).toISOString()

/** join 查詢裡的欄位（`service.ts` 的同一種寫法，免得 i18n 的檢查把欄位名稱當成診斷碼）。 */
const MEMBER_PROJECT = 'm.project_id' as const
const MEMBER_ACCOUNT = 'm.account_id' as const
const ROLE_PROJECT = 'r.project_id' as const
const PERMISSION_ROLE = 'p.role_id' as const

function normalizeName(raw: unknown): string {
	const value = typeof raw === 'string' ? raw.trim().normalize('NFC') : ''
	if (value === '' || [...value].length > TOKEN_NAME_MAX_LENGTH || /\p{Cc}/u.test(value))
		throw new TokenError('token.invalid_name', `A token name is one line of 1 to ${TOKEN_NAME_MAX_LENGTH} characters, such as "Claude Code on my laptop" or "CI".`)
	return value
}

export class TokenService {
	readonly #db: Kysely<PlatformSchema>
	readonly #projects: ProjectService
	readonly #policy: () => TokenPolicy
	readonly #workspacePolicy: WorkspacePersonalTokenPolicy | undefined
	readonly #now: () => number
	readonly #lastUsedWritten = new Map<string, number>()

	constructor(options: TokenServiceOptions) {
		this.#db = options.db
		this.#projects = options.projects
		this.#policy = options.policy
		this.#workspacePolicy = options.workspacePersonalTokenPolicy
		this.#now = options.now ?? Date.now
	}

	// ---- 共用的計算 ----

	/** 帳號在專案裡的成員狀態（停用中的帳號也回傳，`active: false`）；不是成員時回傳 undefined。 */
	async #member(projectId: string, accountId: string): Promise<MemberState | undefined> {
		const row = await this.#db.selectFrom('project_members as m')
			.innerJoin('accounts as a', 'a.id', 'm.account_id')
			.select(['m.created_at', 'a.username', 'a.display_name', 'a.deactivated_at', 'a.credentials_revoked_at'])
			.where(MEMBER_PROJECT, '=', projectId)
			.where(MEMBER_ACCOUNT, '=', accountId)
			.executeTakeFirst()
		if (!row) return undefined
		const roleIds = (await this.#db.selectFrom('project_member_roles').select('role_id').where('project_id', '=', projectId).where('account_id', '=', accountId).execute()).map(item => item.role_id)
		const permissions = roleIds.length === 0 ? [] : await this.#db.selectFrom('project_role_permissions as p').innerJoin('project_roles as r', 'r.id', 'p.role_id').select(['p.role_id', 'p.permission']).where(ROLE_PROJECT, '=', projectId).where(PERMISSION_ROLE, 'in', roleIds).execute()
		const roles = new Map<string, string[]>(roleIds.map(id => [id, []]))
		for (const item of permissions) roles.get(item.role_id)?.push(item.permission)
		return {
			active: row.deactivated_at === null,
			credentialsRevokedAt: row.credentials_revoked_at === null ? null : Number(row.credentials_revoked_at),
			joinedAt: Number(row.created_at),
			username: row.username,
			displayName: row.display_name,
			roleIds,
			roles,
		}
	}

	/** 個人 token 能不能帶不能授予 Agent token 的權限：平台和 Workspace 都允許才行（D85）。 */
	async #elevatedAllowed(projectId: string): Promise<boolean> {
		if (this.#policy().personalTokenElevatedPermissions === 'deny') return false
		if (!this.#workspacePolicy) return true
		try {
			return (await this.#workspacePolicy(projectId)) === 'allow'
		}
		catch (error) {
			diagnostics.warn(`specdesk: could not read the Workspace personal token policy of project ${projectId}; treating it as deny: ${error instanceof Error ? error.message : String(error)}`)
			return false
		}
	}

	async #scopeOf(tokenId: string, narrowed: boolean): Promise<string[] | undefined> {
		if (!narrowed) return undefined
		return (await this.#db.selectFrom('project_token_permissions').select('permission').where('token_id', '=', tokenId).execute()).map(row => row.permission)
	}

	async #rolesOf(tokenId: string, scoped: boolean): Promise<string[] | undefined> {
		if (!scoped) return undefined
		return (await this.#db.selectFrom('project_token_roles').select('role_id').where('token_id', '=', tokenId).orderBy('role_id').execute()).map(row => row.role_id)
	}

	/** 這個 token 現在的狀態；`inactive` 是擁有者不再是啟用中的成員、停用過或重新加入之後。 */
	#status(row: TokenRow, member: MemberState | undefined, now: number): TokenStatus {
		if (row.revoked_at !== null) return 'revoked'
		const createdAt = Number(row.created_at)
		if (now >= Number(row.expires_at) || now >= createdAt + this.#policy().tokenMaxLifetimeDays * DAY_MS) return 'expired'
		if (!member || !member.active || member.joinedAt > createdAt) return 'inactive'
		if (!credentialSurvives({ active: member.active, credentialsRevokedAt: member.credentialsRevokedAt }, createdAt)) return 'inactive'
		return 'active'
	}

	/** token 現在有效的權限，以及限定職責中擁有者仍然擁有的那些。 */
	async #compute(row: TokenRow, member: MemberState): Promise<Readonly<{ permissions: ProjectPermissionKey[]; roleIds: string[] | null }>> {
		const type = row.type as TokenType
		const selected = await this.#rolesOf(row.id, Number(row.role_scoped) === 1)
		const held = selected?.filter(id => member.roles.has(id))
		const scope = await this.#scopeOf(row.id, Number(row.narrowed) === 1)
		const permissions = tokenPermissions({
			type,
			memberPermissions: unionOfPermissions([...member.roles.values()].map(permissions => ({ permissions }))),
			...(held ? { scopedRolePermissions: unionOfPermissions(held.map(id => ({ permissions: member.roles.get(id)! }))) } : {}),
			...(scope ? { scope } : {}),
			elevatedAllowed: type === 'personal' && await this.#elevatedAllowed(row.project_id),
		})
		return { permissions, roleIds: held ?? null }
	}

	async #view(row: TokenRow, now: number): Promise<TokenView> {
		const member = await this.#member(row.project_id, row.account_id)
		const status = this.#status(row, member, now)
		const computed = status === 'active' && member ? await this.#compute(row, member) : undefined
		const scope = await this.#scopeOf(row.id, Number(row.narrowed) === 1)
		return Object.freeze({
			id: row.id,
			name: row.name,
			type: row.type as TokenType,
			display: maskProjectToken(row.public_id),
			accountId: row.account_id,
			roleIds: (await this.#rolesOf(row.id, Number(row.role_scoped) === 1)) ?? null,
			scope: scope ? inPermissionOrder(scope) : null,
			permissions: computed?.permissions ?? [],
			status,
			createdAt: iso(row.created_at)!,
			expiresAt: iso(row.expires_at)!,
			lastUsedAt: iso(row.last_used_at),
			revokedAt: iso(row.revoked_at),
		})
	}

	/** 專案（ID 或 slug）；不存在或刪除中時是 `project.not_found`。 */
	async #project(idOrSlug: string): Promise<Readonly<{ id: string; flags: NonNullable<Awaited<ReturnType<ProjectService['projectState']>>> }>> {
		const id = await this.#projects.resolveProjectId(idOrSlug)
		const flags = id === undefined ? undefined : await this.#projects.projectState(id)
		if (id === undefined || !flags || flags.deleted) throw new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
		return { id, flags }
	}

	/** 登入的帳號要是專案裡啟用中的成員；不是時和專案不存在一樣（不能探測）。 */
	async #requireMember(projectId: string, accountId: string): Promise<MemberState> {
		const member = await this.#member(projectId, accountId)
		if (!member?.active) throw new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
		return member
	}

	// ---- 建立、列出、撤銷 ----

	/**
	 * 建立 token（22 §1.2）：只限 Workbench 登入的成員替自己建立。`expiresAt`（毫秒）必填，不能超過平台的最長效期。
	 * Agent token 可以限定職責（`roleIds`，擁有者目前擁有的職責）；兩種 token 都可以縮小（`permissions`，上限裡的 key）。
	 * 回傳 token 字串，只有這一次。
	 */
	async create(
		idOrSlug: string,
		input: Readonly<{ name: unknown; type: unknown; expiresAt: unknown; roleIds?: unknown; permissions?: unknown }>,
		actor: ProjectActor,
	): Promise<Readonly<{ token: TokenView; secret: string }>> {
		if (actor.kind !== 'account') throw new TokenError('token.session_required', 'A token is created by its owner, signed in to the Workbench: a token written with it counts as written by its owner (D23), so nobody issues one for someone else.')
		const project = await this.#project(idOrSlug)
		const member = await this.#requireMember(project.id, actor.accountId)
		// 封存時不能發 token（D197）。
		assertProjectAllows(project.flags, 'project.admin')
		const name = normalizeName(input.name)
		if (typeof input.type !== 'string' || !(TOKEN_TYPES as readonly string[]).includes(input.type))
			throw new TokenError('token.invalid_type', 'A token is an Agent token (type "agent", for your MCP client) or a personal token (type "personal", for your own scripts and CI). The type cannot change later.')
		const type = input.type as TokenType
		const now = this.#now()
		const maxDays = this.#policy().tokenMaxLifetimeDays
		const expiresAt = typeof input.expiresAt === 'number' && Number.isSafeInteger(input.expiresAt) ? input.expiresAt : Number.NaN
		if (!Number.isFinite(expiresAt) || expiresAt <= now)
			throw new TokenError('token.invalid_expiry', 'A token needs an expiry date in the future.')
		if (expiresAt > now + maxDays * DAY_MS)
			throw new TokenError('token.expiry_too_long', `A token lives at most ${maxDays} days on this platform (SPECDESK_TOKEN_MAX_LIFETIME_DAYS).`)

		let roleIds: string[] | undefined
		if (input.roleIds !== undefined && input.roleIds !== null) {
			if (type !== 'agent') throw new TokenError('token.invalid_roles', 'Only an Agent token represents chosen roles (D179); a personal token acts as you.')
			if (!Array.isArray(input.roleIds) || input.roleIds.length === 0 || input.roleIds.some(id => typeof id !== 'string'))
				throw new TokenError('token.invalid_roles', 'Roles are given as a non-empty list of role IDs.')
			roleIds = [...new Set(input.roleIds as string[])]
			const missing = roleIds.filter(id => !member.roles.has(id))
			if (missing.length > 0) throw new TokenError('token.role_not_held', `An Agent token represents only roles you hold in this project; you do not hold ${missing.map(id => JSON.stringify(id)).join(', ')}.`)
		}
		const elevatedAllowed = type === 'personal' && await this.#elevatedAllowed(project.id)
		const memberPermissions = unionOfPermissions([...member.roles.values()].map(permissions => ({ permissions })))
		const cap = tokenPermissions({
			type,
			memberPermissions,
			...(roleIds ? { scopedRolePermissions: unionOfPermissions(roleIds.map(id => ({ permissions: member.roles.get(id)! }))) } : {}),
			elevatedAllowed,
		})
		let scope: ProjectPermissionKey[] | undefined
		if (input.permissions !== undefined && input.permissions !== null) {
			if (!Array.isArray(input.permissions)) throw new TokenError('token.unknown_permission', 'Permissions are given as a list of permission keys.')
			const unknown = input.permissions.filter(key => !isProjectPermissionKey(key))
			if (unknown.length > 0) throw new TokenError('token.unknown_permission', `Unknown permission key${unknown.length > 1 ? 's' : ''}: ${unknown.map(key => JSON.stringify(key)).join(', ')}.`)
			scope = inPermissionOrder(input.permissions as string[])
			const ungrantable = scope.filter(key => AGENT_TOKEN_UNGRANTABLE_KEYS.includes(key))
			if (type === 'agent' && ungrantable.length > 0)
				throw new TokenError('token.agent_ungrantable', `An Agent token can never hold ${ungrantable.join(', ')}: approving, finalizing, merging, branch and release operations and project administration are for people (22 §1.2). Create a personal token if you need them yourself.`)
			if (type === 'personal' && !elevatedAllowed && ungrantable.length > 0)
				throw new TokenError('token.policy_forbids', `This project or platform does not allow personal tokens to hold ${ungrantable.join(', ')} (SPECDESK_PERSONAL_TOKEN_ELEVATED_PERMISSIONS or the Workspace setting).`)
			const beyond = scope.filter(key => !cap.includes(key))
			if (beyond.length > 0) throw new TokenError('token.permission_exceeds_cap', `A token carries at most your current permissions${roleIds ? ' in the chosen roles' : ''}; you do not hold ${beyond.join(', ')}.`)
		}

		const id = generateUuidV7()
		const generated = generateProjectToken()
		await this.#db.transaction().execute(async (trx) => {
			await trx.insertInto('project_tokens').values({
				id,
				public_id: generated.publicId,
				project_id: project.id,
				account_id: actor.accountId,
				type,
				name,
				secret_hash: hashSecret(generated.value),
				role_scoped: roleIds ? 1 : 0,
				narrowed: scope ? 1 : 0,
				created_at: now,
				expires_at: expiresAt,
				last_used_at: null,
				revoked_at: null,
				revoked_by: null,
			}).execute()
			for (const roleId of roleIds ?? []) await trx.insertInto('project_token_roles').values({ token_id: id, role_id: roleId }).execute()
			for (const permission of scope ?? []) await trx.insertInto('project_token_permissions').values({ token_id: id, permission }).execute()
			await recordAudit(trx, {
				actor,
				action: 'project.token_created',
				scope: 'project',
				projectId: project.id,
				target: { kind: 'token', id },
				details: { type, owner: actor.accountId, roleIds: roleIds ?? null, scope: scope ?? null, expiresAt: iso(expiresAt) },
			}, now)
		})
		const row = (await this.#db.selectFrom('project_tokens').selectAll().where('id', '=', id).executeTakeFirst())!
		return { token: await this.#view(row, this.#now()), secret: generated.value }
	}

	/** 自己在這個專案的 token（新的在前）；CLI 給 `accountId` 時列那個帳號的，沒給時列全部。 */
	async list(idOrSlug: string, actor: ProjectActor, options: Readonly<{ accountId?: string }> = {}): Promise<readonly TokenView[]> {
		const project = await this.#project(idOrSlug)
		let accountId: string | undefined
		if (actor.kind === 'account') {
			await this.#requireMember(project.id, actor.accountId)
			accountId = actor.accountId
		}
		else if (actor.kind === 'cli') {
			accountId = options.accountId
		}
		else {
			throw new TokenError('token.session_required', 'Listing tokens needs a signed-in member or the host CLI.')
		}
		return this.#listRows(project.id, accountId)
	}

	async #listRows(projectId: string, accountId: string | undefined): Promise<readonly TokenView[]> {
		let query = this.#db.selectFrom('project_tokens').selectAll().where('project_id', '=', projectId)
		if (accountId !== undefined) query = query.where('account_id', '=', accountId)
		const rows = await query.orderBy('created_at', 'desc').orderBy('id', 'desc').execute()
		const now = this.#now()
		return Promise.all(rows.map(row => this.#view(row, now)))
	}

	/**
	 * 某位成員目前有效的 token（22 §1.2：移除成員之前 Workbench 列出受影響的 token）：專案管理（`project.admin`）或
	 * CLI。只有中繼資料，沒有 token 字串。
	 */
	async listForMember(idOrSlug: string, accountId: string, actor: ProjectActor): Promise<readonly TokenView[]> {
		const project = await this.#project(idOrSlug)
		if (actor.kind === 'account') {
			const membership = await this.#projects.membership(project.id, actor.accountId)
			if (!membership) throw new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
			if (!membership.permissions.includes('project.admin'))
				throw new ProjectError('auth.scope_denied', 'Listing another member\'s tokens requires the permission key `project.admin` in that project.', { requiredKeys: ['project.admin'] })
		}
		else if (actor.kind !== 'cli') {
			throw new TokenError('token.session_required', 'Listing a member\'s tokens needs a project administrator or the host CLI.')
		}
		return (await this.#listRows(project.id, accountId)).filter(token => token.status === 'active')
	}

	/**
	 * 撤銷 token：擁有者自己（不必經過專案管理，22 §1.2），或主機上的 CLI。封存中也可以（D197）。已經撤銷的 token 不再
	 * 記一次。別人的 token 對登入的成員來說和不存在一樣。
	 */
	async revoke(idOrSlug: string, tokenId: string, actor: ProjectActor): Promise<TokenView> {
		const project = await this.#project(idOrSlug)
		if (actor.kind === 'account') await this.#requireMember(project.id, actor.accountId)
		else if (actor.kind !== 'cli') throw new TokenError('token.session_required', 'Revoking a token needs its owner or the host CLI.')
		assertProjectAllows(project.flags, 'project.access_reduce')
		const notFound = () => new TokenError('token.not_found', `No token ${JSON.stringify(tokenId)} of yours in this project.`)
		if (typeof tokenId !== 'string' || tokenId === '') throw notFound()
		const now = this.#now()
		const revokedBy = actor.kind === 'account' ? actor.accountId : `cli:${actor.label}`
		const row = await this.#db.transaction().execute(async (trx) => {
			const current = await trx.selectFrom('project_tokens').selectAll().where('id', '=', tokenId).where('project_id', '=', project.id).executeTakeFirst()
			if (!current || (actor.kind === 'account' && current.account_id !== actor.accountId)) throw notFound()
			if (current.revoked_at !== null) return current
			await trx.updateTable('project_tokens').set({ revoked_at: now, revoked_by: revokedBy }).where('id', '=', current.id).where('revoked_at', 'is', null).execute()
			await recordAudit(trx, {
				actor,
				action: 'project.token_revoked',
				scope: 'project',
				projectId: project.id,
				target: { kind: 'token', id: current.id },
				details: { type: current.type, owner: current.account_id },
			}, now)
			return (await trx.selectFrom('project_tokens').selectAll().where('id', '=', current.id).executeTakeFirst())!
		})
		return this.#view(row, now)
	}

	// ---- 驗證 ----

	/**
	 * 驗證 `presented` 能不能用在 `projectId` 這個專案（D123：token 只能用在它的專案）。成功時回傳這次請求的身分和權限
	 * （{@link tokenPermissions}，每次重新計算）。
	 */
	async authenticate(presented: string, projectId: string): Promise<TokenAuthResult> {
		const publicId = parseProjectToken(presented)
		if (publicId === undefined) return { ok: false, reason: 'malformed' }
		const row = await this.#db.selectFrom('project_tokens').selectAll().where('public_id', '=', publicId).executeTakeFirst()
		if (!row || !secretMatchesHash(presented, row.secret_hash)) return { ok: false, reason: 'unknown' }
		const result = await this.#identityOf(row, projectId)
		if (result.ok) this.#touch(row.id, result.now)
		return result.ok ? { ok: true, identity: result.identity } : result
	}

	/** 已經驗證過的 token 現在的身分（開著的事件串流、編輯租約、寫入閘門重新檢查用）；不能用時是失敗的原因。 */
	async recheck(tokenId: string, projectId: string): Promise<TokenAuthResult> {
		const row = await this.#db.selectFrom('project_tokens').selectAll().where('id', '=', tokenId).executeTakeFirst()
		if (!row) return { ok: false, reason: 'revoked', tokenId }
		const result = await this.#identityOf(row, projectId)
		return result.ok ? { ok: true, identity: result.identity } : result
	}

	async #identityOf(row: TokenRow, projectId: string): Promise<Readonly<{ ok: true; identity: TokenIdentity; now: number }> | Readonly<{ ok: false; reason: TokenFailureReason; tokenId: string }>> {
		if (row.project_id !== projectId) return { ok: false, reason: 'other_project', tokenId: row.id }
		const flags = await this.#projects.projectState(projectId)
		if (!flags || flags.deleted) return { ok: false, reason: 'other_project', tokenId: row.id }
		const now = this.#now()
		const member = await this.#member(projectId, row.account_id)
		const status = this.#status(row, member, now)
		if (status !== 'active' || !member) return { ok: false, reason: status === 'revoked' ? 'revoked' : status === 'expired' ? 'expired' : 'inactive', tokenId: row.id }
		const computed = await this.#compute(row, member)
		return {
			ok: true,
			now,
			identity: Object.freeze({
				tokenId: row.id,
				type: row.type as TokenType,
				name: row.name,
				projectId,
				account: Object.freeze({ id: row.account_id, username: member.username, displayName: member.displayName }),
				roleIds: computed.roleIds,
				memberRoleIds: member.roleIds,
				permissions: computed.permissions,
				expiresAt: Number(row.expires_at),
			}),
		}
	}

	/**
	 * 這個 token 的 Agent 該拿到的撰寫指引（22 §1.1、D179，給 P0-17 的 MCP）：限定職責的 Agent token 只有那些職責的指引，
	 * 否則是擁有者目前全部職責的指引。指引只是軟約束，硬限制是權限本身。
	 */
	async authoringGuidance(identity: TokenIdentity): Promise<readonly Readonly<{ roleId: string; name: string; guidance: string }>[]> {
		const roleIds = identity.roleIds ?? identity.memberRoleIds
		if (roleIds.length === 0) return []
		const rows = await this.#db.selectFrom('project_roles').select(['id', 'name', 'guidance']).where('project_id', '=', identity.projectId).where('id', 'in', [...roleIds]).orderBy('created_at').orderBy('id').execute()
		return rows.map(row => Object.freeze({ roleId: row.id, name: row.name, guidance: row.guidance }))
	}

	#touch(tokenId: string, now: number): void {
		if (now - (this.#lastUsedWritten.get(tokenId) ?? 0) < LAST_USED_WRITE_INTERVAL_MS) return
		this.#lastUsedWritten.set(tokenId, now)
		if (this.#lastUsedWritten.size > 10_000) this.#lastUsedWritten.clear()
		void this.#db.updateTable('project_tokens').set({ last_used_at: now }).where('id', '=', tokenId).execute()
			.catch((error: unknown) => diagnostics.warn(`specdesk: could not record when a token was last used: ${error instanceof Error ? error.message : String(error)}`))
	}
}

/** 刪除專案時刪掉它的 token（`hooks.deleteTables`，29 §7）。 */
export async function deleteProjectTokens(trx: Kysely<PlatformSchema>, projectId: string): Promise<void> {
	const ids = (await trx.selectFrom('project_tokens').select('id').where('project_id', '=', projectId).execute()).map(row => row.id)
	if (ids.length === 0) return
	await trx.deleteFrom('project_token_roles').where('token_id', 'in', ids).execute()
	await trx.deleteFrom('project_token_permissions').where('token_id', 'in', ids).execute()
	await trx.deleteFrom('project_tokens').where('project_id', '=', projectId).execute()
}
