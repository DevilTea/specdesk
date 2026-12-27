import type { Kysely, Transaction } from 'kysely'

import { generateUuidV7 } from '../../domain/uuid-v7'
import { diagnostics } from '../../logging/diagnostics'
import { recordAudit, type AuditActor } from '../accounts/audit'
import { generateProjectToken, hashSecret, maskProjectToken, parseProjectToken, secretMatchesHash } from '../accounts/secrets'
import { credentialSurvives } from '../accounts/service'
import type { PlatformPolicy } from '../config'
import type { PlatformSchema } from '../database/schema'
import { AGENT_TOKEN_UNGRANTABLE_KEYS, inPermissionOrder, isProjectPermissionKey, PROJECT_ADMIN_KEY, unionOfPermissions, type ProjectPermissionKey } from './permissions'
import { ProjectError, type ProjectActor, type ProjectService } from './service'
import { assertProjectAllows, isProjectPhase, type ProjectOperation, type ProjectStateFlags } from './state'
import { revokeTokens, type RevokedToken, type TokenRevocationReason } from './token-revocation'

/**
 * 專案的 token（22 §1.2；D85、D123、D166、D179、D186、D197–D200）。伺服器和 CLI（只有列出和撤銷，見下面）共用這一份規則。
 *
 * - **歸屬**：一個 token 只屬於一個專案和一個帳號（D123）。名冊上只有人，token 是那個人的憑證。
 * - **兩種類型**，建立時決定、之後不能改：
 *   - Agent token（`agent`）一律扣掉不能授予 Agent token 的權限（{@link AGENT_TOKEN_UNGRANTABLE_KEYS}）；
 *   - 個人 token（`personal`）可以帶那些權限，但只有明確選了才有，而且平台設定或 Workspace 設定都沒有禁止（D85）。
 * - **選定的權限**（D198）：每個 token 存一組明確選定的權限。建立時沒有給就選「當下上限裡能授予 Agent token 的部分」，
 *   不能授予 Agent token 的權限一律要明確選。本人之後拿到新職責，token 不會跟著變大；在職責加上新權限也一樣。
 * - **限定職責**（D179，只有 Agent token）：上限是選定的職責中、擁有者目前仍然擁有的那些的權限聯集。
 * - **每次請求重新計算**（{@link tokenPermissions}）：選定的權限和目前的上限取交集，Agent token 和政策禁止時的個人
 *   token 再扣掉不能授予 Agent token 的權限。被移出專案、帳號停用、失去職責都立刻生效。
 * - **調整**（D198）：擁有者可以調整自己 token 的名稱、權限和限定的職責，新加的部分要在目前的上限裡；類型不能改。封存中
 *   只能改名和縮小（D197）。
 * - **撤銷**：擁有者、專案管理者（D200，也可以用帶專案管理的 token）、主機上的 CLI；移出專案和停用帳號時在同一個交易裡撤銷那個人的 token
 *   （`token-revocation.ts`）；平台調低最長效期時，有效期間超過新上限的 token 撤銷（D199，只在伺服器的啟動和驗證時做，列出時只顯示）。撤銷
 *   之後不會回來。時間的檢查（帳號停用過、重新加入專案）另外保留，當作第二道防線。
 * - **建立和調整只限 Workbench 的登入 session**（22 §1.2：不能用 token 建立或調整 token，CLI 也不發 token）。
 * - **紀錄**：建立、調整和撤銷記進專案層級的操作紀錄。token 字串只在建立的回應裡出現一次，之後只顯示遮罩。
 * - **並行**：建立、調整和撤銷都在同一個交易裡先鎖住專案那一列，再讀專案狀態和成員資格、寫入；封存也鎖同一列，所以
 *   封存 commit 之後不會再有 token 建立（D197）。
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
		| 'token.type_immutable'
		| 'token.invalid_expiry'
		| 'token.expiry_too_long'
		| 'token.invalid_roles'
		| 'token.role_not_held'
		| 'token.unknown_permission'
		| 'token.permission_exceeds_cap'
		| 'token.agent_ungrantable'
		| 'token.policy_forbids'
		| 'token.not_found'
		| 'token.not_active'
		| 'token.session_required'

export const TOKEN_ERROR_HTTP_STATUS: Readonly<Partial<Record<TokenErrorCode, number>>> = {
	'token.not_found': 404,
	'token.not_active': 409,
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
 * token 的權限；和平台設定任何一邊禁止就生效。丟出錯誤時視為 `deny`（fail closed）。沒有接上時 Workspace 那一邊視為允許。
 *
 * 每次驗證 token 都會問，呼叫端可能已經持有專案的 git 鎖，所以預設只看已經讀好的結果、不讀 Git（還沒讀到時回答 `deny`）。
 * `wait: true` 只在建立和調整 token 時使用：那是 Workbench 的請求，不持有任何鎖，可以等設定讀完。
 */
export type WorkspacePersonalTokenPolicy = (projectId: string, options?: Readonly<{ wait?: boolean }>) => Promise<'allow' | 'deny'>

/** Workspace 的個人 token 政策和它的來源：照設定（`readable`），或讀不到設定而照禁止處理（23 §2）。 */
export type PersonalTokenPolicyDetail = Readonly<{ policy: 'allow' | 'deny'; readable: boolean }>

/** 同 {@link WorkspacePersonalTokenPolicy}，另外說明來源；只給 Workbench 顯示生效的政策（{@link TokenService.effectivePolicy}）。 */
export type WorkspacePersonalTokenPolicyDetail = (projectId: string, options?: Readonly<{ wait?: boolean }>) => Promise<PersonalTokenPolicyDetail>

/**
 * 一個專案現在生效的 token 政策（{@link TokenService.effectivePolicy}）。`deniedBy` 是個人 token 被禁止帶那些權限的原因：平台設定
 * （`platform`）、Workspace 設定（`workspace`），或 Workspace 設定讀不到、照禁止處理（`workspace_unreadable`，23 §2 要 Workbench
 * 標出來）；允許時是 null。
 */
export type EffectiveTokenPolicy = Readonly<{
	maxLifetimeDays: number
	personalTokenElevatedPermissions: 'allow' | 'deny'
	deniedBy: 'platform' | 'workspace' | 'workspace_unreadable' | null
}>

/** token 有變動（建立、調整、撤銷，或專案的成員有變動）：伺服器重新檢查開著的事件串流和編輯租約。 */
export type TokenChange = Readonly<{ projectId: string; tokenIds?: readonly string[] }>

export type TokenServiceOptions = Readonly<{
	db: Kysely<PlatformSchema>
	projects: ProjectService
	policy: () => TokenPolicy
	/** 沒有給時視為 Workspace 那一邊允許（P0-15 之前）。 */
	workspacePersonalTokenPolicy?: WorkspacePersonalTokenPolicy
	/** 政策的來源（{@link EffectiveTokenPolicy.deniedBy}）；沒有給時用 `workspacePersonalTokenPolicy`，禁止都算 Workspace 設定。 */
	workspacePersonalTokenPolicyDetail?: WorkspacePersonalTokenPolicyDetail
	now?: () => number
	/** 只給測試：建立或調整 token 時，在交易裡讀完專案狀態、寫入之前呼叫（重現和封存並行的情況）。 */
	beforeWrite?: () => Promise<void>
}>

/**
 * token 的狀態。`over_lifetime` 是有效期間超過這個程序讀到的最長效期（D199）：伺服器在啟動和驗證時撤銷它；列出時只顯示，
 * 不寫入（CLI 讀到的最長效期可能和伺服器不同）。
 */
export type TokenStatus = 'active' | 'expired' | 'revoked' | 'inactive' | 'over_lifetime'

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
	/** 選定的權限（D198）。 */
	selected: readonly ProjectPermissionKey[]
	/** 現在實際有效的權限（每次重新計算）；失效的 token 是空的。 */
	permissions: readonly ProjectPermissionKey[]
	status: TokenStatus
	createdAt: string
	expiresAt: string
	lastUsedAt: string | null
	revokedAt: string | null
	revokedReason: string | null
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
 * token 這次請求的權限（22 §1.2；D85、D179、D198）：選定的權限和上限的交集。上限是限定的職責中擁有者仍然擁有的那些
 * （限定職責時），否則是擁有者目前的全部權限；Agent token、或政策禁止時的個人 token，再扣掉不能授予 Agent token 的權限。
 */
export function tokenPermissions(input: Readonly<{
	type: TokenType
	/** 擁有者目前的權限（職責的聯集）。 */
	memberPermissions: readonly string[]
	/** 限定職責時，那些職責中擁有者仍然擁有的權限聯集；沒有限定時是 undefined。 */
	scopedRolePermissions?: readonly string[]
	/** token 選定的權限（D198）；省略時算的是上限本身（建立和調整時檢查用）。 */
	selected?: readonly string[]
	/** 個人 token 能不能帶不能授予 Agent token 的權限（平台和 Workspace 都允許）。 */
	elevatedAllowed: boolean
}>): ProjectPermissionKey[] {
	let cap = inPermissionOrder(input.scopedRolePermissions ?? input.memberPermissions)
	if (input.type === 'agent' || !input.elevatedAllowed) cap = cap.filter(key => !AGENT_TOKEN_UNGRANTABLE_KEYS.includes(key))
	if (input.selected === undefined) return cap
	const selected = new Set(input.selected)
	return cap.filter(key => selected.has(key))
}

type TokenRow = PlatformSchema['project_tokens']
type Executor = Kysely<PlatformSchema>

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

const NOT_FOUND = 'No such project, or you are not a member of it.'

function normalizeName(raw: unknown): string {
	const value = typeof raw === 'string' ? raw.trim().normalize('NFC') : ''
	if (value === '' || [...value].length > TOKEN_NAME_MAX_LENGTH || /\p{Cc}/u.test(value))
		throw new TokenError('token.invalid_name', `A token name is one line of 1 to ${TOKEN_NAME_MAX_LENGTH} characters, such as "Claude Code on my laptop" or "CI".`)
	return value
}

function normalizePermissions(raw: unknown): ProjectPermissionKey[] {
	if (!Array.isArray(raw)) throw new TokenError('token.unknown_permission', 'Permissions are given as a list of permission keys.')
	const unknown = raw.filter(key => !isProjectPermissionKey(key))
	if (unknown.length > 0) throw new TokenError('token.unknown_permission', `Unknown permission key${unknown.length > 1 ? 's' : ''}: ${unknown.map(key => JSON.stringify(key)).join(', ')}.`)
	return inPermissionOrder(raw as string[])
}

function normalizeRoleIds(raw: unknown): string[] {
	if (!Array.isArray(raw) || raw.length === 0 || raw.some(id => typeof id !== 'string'))
		throw new TokenError('token.invalid_roles', 'Roles are given as a non-empty list of role IDs.')
	return [...new Set(raw as string[])].sort()
}

/** 只有 Workbench 的登入 session 能建立、調整、列出自己的 token（22 §1.2）；token 和 CLI 不行。 */
function sessionAccount(actor: ProjectActor, what: string): string {
	if (actor.kind !== 'account' || actor.via) throw new TokenError('token.session_required', `${what} needs its owner signed in to the Workbench: a token cannot create, change or list tokens, and the CLI issues none (a token's writes count as its owner's, D85).`)
	return actor.accountId
}

export class TokenService {
	readonly #db: Kysely<PlatformSchema>
	readonly #projects: ProjectService
	readonly #policy: () => TokenPolicy
	readonly #workspacePolicy: WorkspacePersonalTokenPolicy | undefined
	readonly #workspacePolicyDetail: WorkspacePersonalTokenPolicyDetail | undefined
	readonly #now: () => number
	readonly #beforeWrite: (() => Promise<void>) | undefined
	readonly #lastUsedWritten = new Map<string, number>()
	readonly #listeners = new Set<(change: TokenChange) => void>()

	constructor(options: TokenServiceOptions) {
		this.#db = options.db
		this.#projects = options.projects
		this.#policy = options.policy
		this.#workspacePolicy = options.workspacePersonalTokenPolicy
		this.#workspacePolicyDetail = options.workspacePersonalTokenPolicyDetail
		this.#now = options.now ?? Date.now
		this.#beforeWrite = options.beforeWrite
		// 移出成員時，專案服務在同一個交易裡撤銷那個人的 token；這裡轉發成 token 的變動。
		options.projects.onChange((change) => {
			if (change.kind === 'members' || change.kind === 'roles' || change.kind === 'deleted') this.#emit({ projectId: change.projectId })
		})
	}

	/**
	 * Workspace 設定的個人 token 政策實際改變了（P0-15，`workspace-settings.ts`）：通知 listener 重新計算這個專案的 token，
	 * 開著的事件串流和編輯租約馬上照新的政策檢查，不必等 heartbeat。
	 */
	notifyPolicyChange(projectId: string): void {
		this.#emit({ projectId })
	}

	/** token 被這個程序改變時呼叫 `listener`（撤銷、調整，或專案的成員、職責有變動）。 */
	onChange(listener: (change: TokenChange) => void): () => void {
		this.#listeners.add(listener)
		return () => { this.#listeners.delete(listener) }
	}

	#emit(change: TokenChange): void {
		for (const listener of [...this.#listeners]) {
			try { listener(change) }
			catch (error) { diagnostics.error(`specdesk: a token change listener failed: ${error instanceof Error ? error.message : String(error)}`) }
		}
	}

	#emitRevoked(revoked: readonly RevokedToken[]): void {
		const byProject = new Map<string, string[]>()
		for (const token of revoked) byProject.set(token.projectId, [...(byProject.get(token.projectId) ?? []), token.id])
		for (const [projectId, tokenIds] of byProject) this.#emit({ projectId, tokenIds })
	}

	// ---- 共用的計算 ----

	/** 帳號在專案裡的成員狀態（停用中的帳號也回傳，`active: false`）；不是成員時回傳 undefined。 */
	async #member(executor: Executor, projectId: string, accountId: string): Promise<MemberState | undefined> {
		const row = await executor.selectFrom('project_members as m')
			.innerJoin('accounts as a', 'a.id', 'm.account_id')
			.select(['m.created_at', 'a.username', 'a.display_name', 'a.deactivated_at', 'a.credentials_revoked_at'])
			.where(MEMBER_PROJECT, '=', projectId)
			.where(MEMBER_ACCOUNT, '=', accountId)
			.executeTakeFirst()
		if (!row) return undefined
		const roleIds = (await executor.selectFrom('project_member_roles').select('role_id').where('project_id', '=', projectId).where('account_id', '=', accountId).execute()).map(item => item.role_id)
		const permissions = roleIds.length === 0 ? [] : await executor.selectFrom('project_role_permissions as p').innerJoin('project_roles as r', 'r.id', 'p.role_id').select(['p.role_id', 'p.permission']).where(ROLE_PROJECT, '=', projectId).where(PERMISSION_ROLE, 'in', roleIds).execute()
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

	/**
	 * 個人 token 能不能帶不能授予 Agent token 的權限：平台和 Workspace 都允許才行（D85）。`workspaceAllows` 是在交易外面
	 * 先讀好的 Workspace 政策（{@link #workspaceAllows}）：Workspace 政策會查資料庫和 Git，在交易裡呼叫的話，SQLite 只有一條
	 * 連線，會等到自己。
	 */
	async #elevatedAllowed(projectId: string, workspaceAllows?: boolean): Promise<boolean> {
		if (this.#policy().personalTokenElevatedPermissions === 'deny') return false
		if (workspaceAllows !== undefined) return workspaceAllows
		return this.#workspaceAllows(projectId, false)
	}

	/** Workspace 設定的個人 token 政策（P0-15）；沒有接上時允許，讀不到時禁止（fail closed）。不能在交易裡呼叫。 */
	async #workspaceAllows(projectId: string, wait: boolean): Promise<boolean> {
		if (!this.#workspacePolicy) return true
		try {
			return (await this.#workspacePolicy(projectId, { wait })) === 'allow'
		}
		catch (error) {
			diagnostics.warn(`specdesk: could not read the Workspace personal token policy of project ${projectId}; treating it as deny: ${error instanceof Error ? error.message : String(error)}`)
			return false
		}
	}

	async #selectedOf(executor: Executor, tokenId: string): Promise<ProjectPermissionKey[]> {
		return inPermissionOrder((await executor.selectFrom('project_token_permissions').select('permission').where('token_id', '=', tokenId).execute()).map(row => row.permission))
	}

	async #rolesOf(executor: Executor, row: Pick<TokenRow, 'id' | 'role_scoped'>): Promise<string[] | undefined> {
		if (Number(row.role_scoped) !== 1) return undefined
		return (await executor.selectFrom('project_token_roles').select('role_id').where('token_id', '=', row.id).orderBy('role_id').execute()).map(item => item.role_id)
	}

	#maxLifetimeMs(): number {
		return this.#policy().tokenMaxLifetimeDays * DAY_MS
	}

	/** 有效期間超過平台目前的最長效期（D199）。 */
	#overLifetime(row: Pick<TokenRow, 'created_at' | 'expires_at'>): boolean {
		return Number(row.expires_at) - Number(row.created_at) > this.#maxLifetimeMs()
	}

	/** 這個 token 現在的狀態；`inactive` 是擁有者不再是啟用中的成員、停用過或重新加入之後（第二道防線）。 */
	#status(row: TokenRow, member: MemberState | undefined, now: number): TokenStatus {
		if (row.revoked_at !== null) return 'revoked'
		const createdAt = Number(row.created_at)
		if (now >= Number(row.expires_at)) return 'expired'
		if (this.#overLifetime(row)) return 'over_lifetime'
		if (!member || !member.active || member.joinedAt > createdAt) return 'inactive'
		if (!credentialSurvives({ active: member.active, credentialsRevokedAt: member.credentialsRevokedAt }, createdAt)) return 'inactive'
		return 'active'
	}

	/** 上限（不含選定的權限）：限定職責時是那些職責中擁有者仍然擁有的，否則是擁有者的全部權限。 */
	async #ceiling(projectId: string, type: TokenType, member: MemberState, roleIds: readonly string[] | undefined, workspaceAllows?: boolean): Promise<Readonly<{ ceiling: ProjectPermissionKey[]; held: string[] | undefined; elevatedAllowed: boolean }>> {
		const held = roleIds?.filter(id => member.roles.has(id))
		const elevatedAllowed = type === 'personal' && await this.#elevatedAllowed(projectId, workspaceAllows)
		const ceiling = tokenPermissions({
			type,
			memberPermissions: unionOfPermissions([...member.roles.values()].map(permissions => ({ permissions }))),
			...(held ? { scopedRolePermissions: unionOfPermissions(held.map(id => ({ permissions: member.roles.get(id)! }))) } : {}),
			elevatedAllowed,
		})
		return { ceiling, held, elevatedAllowed }
	}

	/** token 現在有效的權限，以及限定職責中擁有者仍然擁有的那些。 */
	async #compute(executor: Executor, row: TokenRow, member: MemberState): Promise<Readonly<{ permissions: ProjectPermissionKey[]; roleIds: string[] | null }>> {
		const selected = await this.#selectedOf(executor, row.id)
		const { ceiling, held } = await this.#ceiling(row.project_id, row.type as TokenType, member, await this.#rolesOf(executor, row))
		return { permissions: ceiling.filter(key => selected.includes(key)), roleIds: held ?? null }
	}

	async #view(executor: Executor, row: TokenRow, now: number): Promise<TokenView> {
		const member = await this.#member(executor, row.project_id, row.account_id)
		const status = this.#status(row, member, now)
		const computed = status === 'active' && member ? await this.#compute(executor, row, member) : undefined
		return Object.freeze({
			id: row.id,
			name: row.name,
			type: row.type as TokenType,
			display: maskProjectToken(row.public_id),
			accountId: row.account_id,
			roleIds: (await this.#rolesOf(executor, row)) ?? null,
			selected: await this.#selectedOf(executor, row.id),
			permissions: computed?.permissions ?? [],
			status,
			createdAt: iso(row.created_at)!,
			expiresAt: iso(row.expires_at)!,
			lastUsedAt: iso(row.last_used_at),
			revokedAt: iso(row.revoked_at),
			revokedReason: row.revoked_reason,
		})
	}

	/** 專案（ID 或 slug）；不存在或刪除中時是 `project.not_found`。 */
	async #projectId(idOrSlug: string): Promise<string> {
		const id = await this.#projects.resolveProjectId(idOrSlug)
		const flags = id === undefined ? undefined : await this.#projects.projectState(id)
		if (id === undefined || !flags || flags.deleted) throw new ProjectError('project.not_found', NOT_FOUND)
		return id
	}

	/**
	 * 專案 ID，而且帳號是那個專案啟用中的成員。專案不存在和不是成員都是同一個 `project.not_found`：先做這個檢查，再檢查輸入
	 * 和專案狀態，不是成員的人才不能從錯誤分辨專案存不存在、有沒有封存。
	 */
	async #memberProjectId(idOrSlug: string, accountId: string): Promise<string> {
		const id = typeof idOrSlug === 'string' && idOrSlug !== '' ? await this.#projects.resolveProjectId(idOrSlug) : undefined
		if (id === undefined || !(await this.#projects.membership(id, accountId))) throw new ProjectError('project.not_found', NOT_FOUND)
		return id
	}

	/**
	 * 在交易裡先鎖住專案那一列（`ProjectService` 的 `#lockedRow` 同一種做法），讀它目前的狀態，檢查 `operation` 開不開放。
	 * 封存和刪除也鎖同一列，所以兩邊依序執行。
	 */
	async #lockedProject(trx: Transaction<PlatformSchema>, projectId: string, operation: ProjectOperation): Promise<ProjectStateFlags> {
		await trx.updateTable('projects').set(eb => ({ updated_at: eb.ref('updated_at') })).where('id', '=', projectId).execute()
		const row = await trx.selectFrom('projects').select(['phase', 'archived_at', 'credentials_failed_at', 'deleting_at']).where('id', '=', projectId).executeTakeFirst()
		if (!row || row.deleting_at !== null || !isProjectPhase(row.phase)) throw new ProjectError('project.not_found', NOT_FOUND)
		const flags: ProjectStateFlags = { phase: row.phase, archived: row.archived_at !== null, credentialsFailed: row.credentials_failed_at !== null, deleted: false }
		assertProjectAllows(flags, operation)
		return flags
	}

	/** 登入的帳號要是專案裡啟用中的成員；不是時和專案不存在一樣（不能探測）。 */
	async #requireMember(executor: Executor, projectId: string, accountId: string): Promise<MemberState> {
		const member = await this.#member(executor, projectId, accountId)
		if (!member?.active) throw new ProjectError('project.not_found', NOT_FOUND)
		return member
	}

	/** 新加進 token 的權限的檢查：Agent token 不能有、政策禁止時個人 token 不能有，而且要在目前的上限裡。 */
	#assertGrantable(type: TokenType, added: readonly ProjectPermissionKey[], ceiling: readonly ProjectPermissionKey[], elevatedAllowed: boolean, scoped: boolean): void {
		const ungrantable = added.filter(key => AGENT_TOKEN_UNGRANTABLE_KEYS.includes(key))
		if (type === 'agent' && ungrantable.length > 0)
			throw new TokenError('token.agent_ungrantable', `An Agent token can never hold ${ungrantable.join(', ')}: approving, finalizing, merging, branch and release operations and project administration are for people (22 §1.2). Create a personal token if you need them yourself.`)
		if (type === 'personal' && !elevatedAllowed && ungrantable.length > 0)
			throw new TokenError('token.policy_forbids', `This project or platform does not allow personal tokens to hold ${ungrantable.join(', ')} (SPECDESK_PERSONAL_TOKEN_ELEVATED_PERMISSIONS or the Workspace setting).`)
		const beyond = added.filter(key => !ceiling.includes(key))
		if (beyond.length > 0) throw new TokenError('token.permission_exceeds_cap', `A token carries at most your current permissions${scoped ? ' in the chosen roles' : ''}; you do not hold ${beyond.join(', ')}.`)
	}

	#rolesNotHeld(roleIds: readonly string[], member: MemberState): void {
		const missing = roleIds.filter(id => !member.roles.has(id))
		if (missing.length > 0) throw new TokenError('token.role_not_held', `An Agent token represents only roles you hold in this project; you do not hold ${missing.map(id => JSON.stringify(id)).join(', ')}.`)
	}

	async #readRow(executor: Executor, tokenId: string): Promise<TokenRow> {
		return (await executor.selectFrom('project_tokens').selectAll().where('id', '=', tokenId).executeTakeFirst())!
	}

	// ---- 建立、調整、列出、撤銷 ----

	/**
	 * 建立 token（22 §1.2、D198）：只限 Workbench 登入的成員替自己建立。`expiresAt`（毫秒）必填，不能超過平台的最長效期。
	 * `permissions` 是選定的權限，沒有給時選當下上限裡能授予 Agent token 的部分；Agent token 可以限定職責（`roleIds`）。
	 * 回傳 token 字串，只有這一次。
	 */
	async create(
		idOrSlug: string,
		input: Readonly<{ name: unknown; type: unknown; expiresAt: unknown; roleIds?: unknown; permissions?: unknown }>,
		actor: ProjectActor,
	): Promise<Readonly<{ token: TokenView; secret: string }>> {
		const accountId = sessionAccount(actor, 'Creating a token')
		// 先確認是成員，再檢查輸入和專案狀態（{@link #memberProjectId}）。
		const projectId = await this.#memberProjectId(idOrSlug, accountId)
		const name = normalizeName(input.name)
		if (typeof input.type !== 'string' || !(TOKEN_TYPES as readonly string[]).includes(input.type))
			throw new TokenError('token.invalid_type', 'A token is an Agent token (type "agent", for your MCP client) or a personal token (type "personal", for your own scripts and CI). The type cannot change later.')
		const type = input.type as TokenType
		let roleIds: string[] | undefined
		if (input.roleIds !== undefined && input.roleIds !== null) {
			if (type !== 'agent') throw new TokenError('token.invalid_roles', 'Only an Agent token represents chosen roles (D179); a personal token acts as you.')
			roleIds = normalizeRoleIds(input.roleIds)
		}
		const requested = input.permissions === undefined || input.permissions === null ? undefined : normalizePermissions(input.permissions)
		const id = generateUuidV7()
		const generated = generateProjectToken()
		const workspaceAllows = type === 'personal' ? await this.#workspaceAllows(projectId, true) : false
		await this.#db.transaction().execute(async (trx) => {
			// 先鎖住擁有者的帳號那一列：停用帳號鎖同一列、在同一個交易裡撤銷他的 token（29 §2），所以兩邊依序執行。不鎖的話，
			// PostgreSQL（read committed）上停用的交易還沒 commit 時建立的 token 會漏掉撤銷，恢復帳號之後又能用。
			// 上鎖的順序全平台一致：帳號 → 專案 → token（停用帳號也是先鎖帳號、再鎖他所屬的專案，`operation-log.ts`），
			// 反過來鎖的話兩邊會互相等待（PostgreSQL 的 deadlock）。
			await trx.updateTable('accounts').set(eb => ({ updated_at: eb.ref('updated_at') })).where('id', '=', accountId).execute()
			// 封存時不能發 token（D197）：狀態在鎖住專案之後、同一個交易裡讀。
			await this.#lockedProject(trx, projectId, 'project.admin')
			const member = await this.#requireMember(trx, projectId, accountId)
			const now = this.#now()
			const maxDays = this.#policy().tokenMaxLifetimeDays
			const expiresAt = typeof input.expiresAt === 'number' && Number.isSafeInteger(input.expiresAt) ? input.expiresAt : Number.NaN
			if (!Number.isFinite(expiresAt) || expiresAt <= now)
				throw new TokenError('token.invalid_expiry', 'A token needs an expiry date in the future.')
			if (expiresAt > now + maxDays * DAY_MS)
				throw new TokenError('token.expiry_too_long', `A token lives at most ${maxDays} days on this platform (SPECDESK_TOKEN_MAX_LIFETIME_DAYS).`)
			if (roleIds) this.#rolesNotHeld(roleIds, member)
			const { ceiling, elevatedAllowed } = await this.#ceiling(projectId, type, member, roleIds, workspaceAllows)
			// 沒有明確選的話：上限裡能授予 Agent token 的部分。不能授予 Agent token 的權限一律要明確選（D198）。
			const selected = requested ?? ceiling.filter(key => !AGENT_TOKEN_UNGRANTABLE_KEYS.includes(key))
			this.#assertGrantable(type, selected, ceiling, elevatedAllowed, roleIds !== undefined)
			await this.#beforeWrite?.()
			await trx.insertInto('project_tokens').values({
				id,
				public_id: generated.publicId,
				project_id: projectId,
				account_id: accountId,
				type,
				name,
				secret_hash: hashSecret(generated.value),
				role_scoped: roleIds ? 1 : 0,
				created_at: now,
				expires_at: expiresAt,
				last_used_at: null,
				revoked_at: null,
				revoked_by: null,
				revoked_reason: null,
			}).execute()
			for (const roleId of roleIds ?? []) await trx.insertInto('project_token_roles').values({ token_id: id, role_id: roleId }).execute()
			for (const permission of selected) await trx.insertInto('project_token_permissions').values({ token_id: id, permission }).execute()
			await recordAudit(trx, {
				actor,
				action: 'project.token_created',
				scope: 'project',
				projectId,
				target: { kind: 'token', id },
				details: { type, name, owner: accountId, roleIds: roleIds ?? null, permissions: selected, expiresAt: iso(expiresAt) },
			}, now)
		})
		this.#emit({ projectId, tokenIds: [id] })
		return { token: await this.#view(this.#db, await this.#readRow(this.#db, id), this.#now()), secret: generated.value }
	}

	/**
	 * 調整自己的 token（D198）：名稱、選定的權限、限定的職責（`roleIds`，`null` 拿掉限定）。新加的權限和職責要在目前的
	 * 上限裡；類型不能改。封存中只能改名和縮小（D197）。
	 */
	async update(
		idOrSlug: string,
		tokenId: string,
		changes: Readonly<{ name?: unknown; permissions?: unknown; roleIds?: unknown; type?: unknown }>,
		actor: ProjectActor,
	): Promise<TokenView> {
		const accountId = sessionAccount(actor, 'Changing a token')
		const projectId = await this.#memberProjectId(idOrSlug, accountId)
		const name = changes.name === undefined ? undefined : normalizeName(changes.name)
		const requested = changes.permissions === undefined ? undefined : normalizePermissions(changes.permissions)
		const workspaceAllows = await this.#workspaceAllows(projectId, true)
		const changed = await this.#db.transaction().execute(async (trx) => {
			const flags = await this.#lockedProject(trx, projectId, 'project.access_reduce')
			const member = await this.#requireMember(trx, projectId, accountId)
			const row = await trx.selectFrom('project_tokens').selectAll().where('id', '=', tokenId).where('project_id', '=', projectId).executeTakeFirst()
			if (!row || row.account_id !== accountId) throw new TokenError('token.not_found', `No token ${JSON.stringify(tokenId)} of yours in this project.`)
			const type = row.type as TokenType
			if (changes.type !== undefined && changes.type !== type) throw new TokenError('token.type_immutable', 'A token\'s type is fixed when it is created; create another token of the other type instead.')
			const now = this.#now()
			if (this.#status(row, member, now) !== 'active') throw new TokenError('token.not_active', 'This token is revoked, expired or no longer usable, so it cannot be changed. Create a new one.')
			const previousRoles = await this.#rolesOf(trx, row)
			let roles = previousRoles
			if (changes.roleIds === null) roles = undefined
			else if (changes.roleIds !== undefined) {
				if (type !== 'agent') throw new TokenError('token.invalid_roles', 'Only an Agent token represents chosen roles (D179); a personal token acts as you.')
				roles = normalizeRoleIds(changes.roleIds)
			}
			const addedRoles = roles?.filter(id => !(previousRoles ?? []).includes(id)) ?? []
			if (roles) this.#rolesNotHeld(addedRoles, member)
			const previous = await this.#selectedOf(trx, row.id)
			const selected = requested ?? previous
			const added = selected.filter(key => !previous.includes(key))
			const { ceiling, elevatedAllowed } = await this.#ceiling(projectId, type, member, roles, workspaceAllows)
			this.#assertGrantable(type, added, ceiling, elevatedAllowed, roles !== undefined)
			// 只有可能讓實際權限變大的變動是增加存取，封存中拒絕（D197）：加權限、在已經限定的職責上加職責、拿掉限定。改名、
			// 縮小權限、拿掉職責，以及把沒有限定的 token 改成限定職責（上限只會變小）都可以。
			const grows = added.length > 0 || (previousRoles !== undefined && (roles === undefined || addedRoles.length > 0))
			if (grows) assertProjectAllows(flags, 'project.admin')
			await this.#beforeWrite?.()
			const fields: string[] = []
			if (name !== undefined && name !== row.name) fields.push('name')
			if (selected.join(',') !== previous.join(',')) fields.push('permissions')
			if ((roles ?? []).join(',') !== (previousRoles ?? []).join(',') || (roles === undefined) !== (previousRoles === undefined)) fields.push('roles')
			if (fields.length === 0) return false
			if (name !== undefined) await trx.updateTable('project_tokens').set({ name, role_scoped: roles ? 1 : 0 }).where('id', '=', row.id).execute()
			else await trx.updateTable('project_tokens').set({ role_scoped: roles ? 1 : 0 }).where('id', '=', row.id).execute()
			await trx.deleteFrom('project_token_roles').where('token_id', '=', row.id).execute()
			for (const roleId of roles ?? []) await trx.insertInto('project_token_roles').values({ token_id: row.id, role_id: roleId }).execute()
			await trx.deleteFrom('project_token_permissions').where('token_id', '=', row.id).execute()
			for (const permission of selected) await trx.insertInto('project_token_permissions').values({ token_id: row.id, permission }).execute()
			await recordAudit(trx, {
				actor,
				action: 'project.token_updated',
				scope: 'project',
				projectId,
				target: { kind: 'token', id: row.id },
				details: { type, name: name ?? row.name, ...(name !== undefined && name !== row.name ? { previousName: row.name } : {}), owner: accountId, fields, permissions: selected, previousPermissions: previous, roleIds: roles ?? null, previousRoleIds: previousRoles ?? null },
			}, now)
			return true
		})
		if (changed) this.#emit({ projectId, tokenIds: [tokenId] })
		return this.#view(this.#db, await this.#readRow(this.#db, tokenId), this.#now())
	}

	/**
	 * 自己在這個專案的 token（新的在前）；CLI 給 `accountId` 時列那個帳號的，沒給時列全部。只讀：不撤銷任何 token，最長效期
	 * 的撤銷只在伺服器的啟動和驗證時做（{@link revokeOverLifetime}）。
	 */
	async list(idOrSlug: string, actor: ProjectActor, options: Readonly<{ accountId?: string }> = {}): Promise<readonly TokenView[]> {
		let projectId: string
		let accountId: string | undefined
		if (actor.kind === 'cli') {
			projectId = await this.#projectId(idOrSlug)
			accountId = options.accountId
		}
		else {
			accountId = sessionAccount(actor, 'Listing your tokens')
			projectId = await this.#memberProjectId(idOrSlug, accountId)
		}
		return this.#listRows(projectId, accountId)
	}

	/**
	 * 這個專案現在生效的 token 政策（P0-18：Workbench 的 token 表單在送出之前就照它限制到期日和權限，不必等伺服器拒絕）：
	 * 最長效期（D186、D192），以及個人 token 能不能帶不能授予 Agent token 的權限（D85：平台和 Workspace 任何一邊禁止就是
	 * 禁止）。和 {@link list} 一樣只給成員（或 CLI）。Workspace 政策照建立 token 時的讀法（`wait`），在交易外面讀。
	 */
	async effectivePolicy(idOrSlug: string, actor: ProjectActor): Promise<EffectiveTokenPolicy> {
		const projectId = actor.kind === 'cli'
			? await this.#projectId(idOrSlug)
			: await this.#memberProjectId(idOrSlug, sessionAccount(actor, 'Reading the token policy'))
		const maxLifetimeDays = this.#policy().tokenMaxLifetimeDays
		if (this.#policy().personalTokenElevatedPermissions === 'deny') return { maxLifetimeDays, personalTokenElevatedPermissions: 'deny', deniedBy: 'platform' }
		const workspace = await this.#workspaceDetail(projectId)
		if (workspace.policy === 'allow') return { maxLifetimeDays, personalTokenElevatedPermissions: 'allow', deniedBy: null }
		return { maxLifetimeDays, personalTokenElevatedPermissions: 'deny', deniedBy: workspace.readable ? 'workspace' : 'workspace_unreadable' }
	}

	/** Workspace 這一邊的政策和來源（{@link effectivePolicy}）；丟出錯誤時是讀不到設定（fail closed）。 */
	async #workspaceDetail(projectId: string): Promise<PersonalTokenPolicyDetail> {
		if (this.#workspacePolicyDetail) {
			try { return await this.#workspacePolicyDetail(projectId, { wait: true }) }
			catch { return { policy: 'deny', readable: false } }
		}
		if (!this.#workspacePolicy) return { policy: 'allow', readable: true }
		try { return { policy: await this.#workspacePolicy(projectId, { wait: true }), readable: true } }
		catch { return { policy: 'deny', readable: false } }
	}

	async #listRows(projectId: string, accountId: string | undefined): Promise<readonly TokenView[]> {
		let query = this.#db.selectFrom('project_tokens').selectAll().where('project_id', '=', projectId)
		if (accountId !== undefined) query = query.where('account_id', '=', accountId)
		const rows = await query.orderBy('created_at', 'desc').orderBy('id', 'desc').execute()
		const now = this.#now()
		return Promise.all(rows.map(row => this.#view(this.#db, row, now)))
	}

	/** 帳號（或透過 token，用 token 的權限）在這個專案有沒有 `project.admin`。 */
	async #isProjectAdmin(projectId: string, actor: Extract<ProjectActor, { kind: 'account' }>): Promise<boolean> {
		if (actor.via) return actor.via.projectId === projectId && actor.via.permissions.includes(PROJECT_ADMIN_KEY)
		return (await this.#projects.membership(projectId, actor.accountId))?.permissions.includes(PROJECT_ADMIN_KEY) === true
	}

	/**
	 * 某位成員目前有效的 token（22 §1.2：移除成員之前 Workbench 列出受影響的 token）：專案管理（`project.admin`；Workbench 的
	 * session，或這個專案帶專案管理的 token，比照專案的 API）或 CLI。只有中繼資料，沒有 token 字串。只讀，不撤銷任何 token。
	 */
	async listForMember(idOrSlug: string, accountId: string, actor: ProjectActor): Promise<readonly TokenView[]> {
		let projectId: string
		if (actor.kind === 'account') {
			projectId = await this.#memberProjectId(idOrSlug, actor.accountId)
			if (!await this.#isProjectAdmin(projectId, actor))
				throw new ProjectError('auth.scope_denied', 'Listing another member\'s tokens requires the permission key `project.admin` in that project.', { requiredKeys: [PROJECT_ADMIN_KEY] })
		}
		else if (actor.kind === 'cli') {
			projectId = await this.#projectId(idOrSlug)
		}
		else {
			throw new TokenError('token.session_required', 'Listing a member\'s tokens needs a project administrator or the host CLI.')
		}
		return (await this.#listRows(projectId, accountId)).filter(token => token.status === 'active')
	}

	/**
	 * 撤銷 token。封存中也可以（D197）。已經撤銷或到期的 token 是終點：回 `token.not_active`，不改也不記（D545 (7)）；只是現在不能用的
	 * （超過平台目前的最長效期、擁有者停用過）還可能恢復，照樣撤銷。
	 * - 擁有者撤銷自己的 token（22 §1.2）：只限 Workbench 的 session，不能用 token 管理自己的 token；
	 * - 專案管理者撤銷成員的 token（D200）：Workbench 的 session，或這個專案帶 `project.admin` 的 token（和專案的 API 一樣，
	 *   22 §1.2 的〔推得：D123〕）；
	 * - 主機上的 CLI。
	 * 登入的成員看不到別人的 token（除非是專案管理者）。
	 */
	async revoke(idOrSlug: string, tokenId: string, actor: ProjectActor): Promise<TokenView> {
		let projectId: string
		let reason: TokenRevocationReason = 'cli'
		if (actor.kind === 'account') {
			projectId = await this.#memberProjectId(idOrSlug, actor.accountId)
			if (actor.via && !await this.#isProjectAdmin(projectId, actor))
				throw new ProjectError('auth.scope_denied', 'Revoking a token with a token needs the permission key `project.admin` in this project (D200); revoke your own tokens signed in to the Workbench.', { requiredKeys: [PROJECT_ADMIN_KEY] })
		}
		else if (actor.kind === 'cli') {
			projectId = await this.#projectId(idOrSlug)
		}
		else {
			throw new TokenError('token.session_required', 'Revoking a token needs its owner, a project administrator or the host CLI.')
		}
		const notFound = () => new TokenError('token.not_found', `No token ${JSON.stringify(tokenId)} of yours in this project.`)
		if (typeof tokenId !== 'string' || tokenId === '') throw notFound()
		const isAdmin = actor.kind === 'account' && await this.#isProjectAdmin(projectId, actor)
		const revoked = await this.#db.transaction().execute(async (trx) => {
			await this.#lockedProject(trx, projectId, 'project.access_reduce')
			const current = await trx.selectFrom('project_tokens').selectAll().where('id', '=', tokenId).where('project_id', '=', projectId).executeTakeFirst()
			if (!current) throw notFound()
			if (actor.kind === 'account') {
				if (current.account_id === actor.accountId && !actor.via) reason = 'owner'
				else if (isAdmin) reason = 'project_admin'
				else throw notFound()
			}
			const now = this.#now()
			const finished = () => new TokenError('token.not_active', 'This token can no longer be used: it is already revoked or expired. Nothing changed.')
			if (current.revoked_at !== null || now >= Number(current.expires_at)) throw finished()
			const done = await revokeTokens(trx, { tokenIds: [current.id] }, { actor, reason, now })
			// 專案那一列已經鎖住，不會有別的撤銷插進來；真的沒有寫到時也不能回成功。
			if (done.length === 0) throw finished()
			return done
		})
		this.#emitRevoked(revoked)
		return this.#view(this.#db, await this.#readRow(this.#db, tokenId), this.#now())
	}

	/**
	 * 撤銷有效期間超過平台目前最長效期的 token（D199）：只在伺服器裡做，啟動時檢查全部、驗證時檢查用到的那個。CLI 和列出 token
	 * 的路徑都不呼叫它：CLI 讀到的 `SPECDESK_TOKEN_MAX_LIFETIME_DAYS` 可能和伺服器不同，列出時只顯示 `over_lifetime`。撤銷之後
	 * 把最長效期調回去也不會恢復。回傳撤銷的 token。
	 */
	async revokeOverLifetime(projectId?: string, tokenIds?: readonly string[]): Promise<readonly RevokedToken[]> {
		const actor: AuditActor = { kind: 'system' }
		const revoked = await this.#db.transaction().execute(trx => revokeTokens(trx, {
			...(projectId !== undefined ? { projectId } : {}),
			...(tokenIds !== undefined ? { tokenIds } : {}),
			lifetimeOverMs: this.#maxLifetimeMs(),
		}, { actor, reason: 'max_lifetime', now: this.#now() }))
		if (revoked.length > 0) {
			diagnostics.info(`specdesk: revoked ${revoked.length} token(s) whose lifetime exceeds SPECDESK_TOKEN_MAX_LIFETIME_DAYS=${this.#policy().tokenMaxLifetimeDays} (D199).`)
			this.#emitRevoked(revoked)
		}
		return revoked
	}

	// ---- 驗證 ----

	/**
	 * 驗證 `presented` 能不能用在 `projectId` 這個專案（D123：token 只能用在它的專案）。成功時回傳這次請求的身分和權限
	 * （{@link tokenPermissions}，每次重新計算）。
	 */
	async authenticate(presented: string, projectId: string | undefined): Promise<TokenAuthResult> {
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

	async #identityOf(row: TokenRow, projectId: string | undefined): Promise<Readonly<{ ok: true; identity: TokenIdentity; now: number }> | Readonly<{ ok: false; reason: TokenFailureReason; tokenId: string }>> {
		if (projectId === undefined || row.project_id !== projectId) return { ok: false, reason: 'other_project', tokenId: row.id }
		const flags = await this.#projects.projectState(projectId)
		if (!flags || flags.deleted) return { ok: false, reason: 'other_project', tokenId: row.id }
		const now = this.#now()
		// 最長效期調低之後，用到的時候才撤銷（D199）；伺服器啟動時另外檢查全部。
		if (row.revoked_at === null && now < Number(row.expires_at) && this.#overLifetime(row)) {
			await this.revokeOverLifetime(projectId, [row.id])
			return { ok: false, reason: 'revoked', tokenId: row.id }
		}
		const member = await this.#member(this.#db, projectId, row.account_id)
		const status = this.#status(row, member, now)
		if (status !== 'active' || !member) return { ok: false, reason: status === 'revoked' ? 'revoked' : status === 'expired' ? 'expired' : 'inactive', tokenId: row.id }
		const computed = await this.#compute(this.#db, row, member)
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
	 * 這個 token 的 Agent 該拿到的撰寫指引（22 §1.1、D179，MCP 的 `get_identity`，P0-17）：限定職責的 Agent token 只有那些職責的指引，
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
