import { BUILT_IN_ACCESS_PRESETS, grantedKeys, writeKeyForKind, type PermissionKey } from '../../application/access/keys'
import { memberLabel, type LabelPreset } from '../../application/access/labels'
import type { Lease, LeaseManager } from '../../application/access/leases'
import {
	type MemberPrincipal,
	type SessionAccount,
	type SystemPrincipal,
	type SystemPrincipalId,
} from '../../application/access/principal'
import { transitionalKeysOf } from '../../application/access/transitional-keys'
import type { TokenAuthResult, TokenFailureReason, TokenIdentity } from '../../platform/projects/tokens'
import type { TokenVerification } from '../platform-tokens'
import { generateCredential, sessionCookieName } from './credentials'
import {
	AccessError,
	addMember,
	removeMember,
	setMember,
	summarizeMembers,
	type AccessFile,
	type MemberSummary,
	type Mutation,
	type StoredMember,
} from './roster'
import type { AccessStore } from './store'
import { diagnostics } from '../../logging/diagnostics'

/**
 * 過渡期專案的存取（accepted identity decisions 1-4、10、12 留下的部分）：bearer 憑證的驗證、程序內的系統憑證、
 * 「MCP client 沒有帶 token」的提示、編輯租約持有者的檢查，以及名冊的管理。
 *
 * P0-05：人在 Workbench 登入改用平台帳號（`src/platform/accounts/`）。
 *
 * P0-07：
 * - bearer token 一律是平台資料庫裡的專案 token（`src/platform/projects/tokens.ts`，22 §1.2），由 `tokens` 驗證；
 *   名冊不再發 token，也不再接受名冊的 token（包括 Agent 成員的 token，P0-06 的過渡期例外跟著移除）。
 * - 名冊只剩**最少的過渡期部分**（P0-18 依 RFC 重建路由和 Workbench 之後移除；P0-17 起 MCP 不經過這裡）：名冊的人類成員連結到平台帳號
 *   時，cookie session 在過渡期路由上多拿那些名冊 key（`project-members.ts`）；名冊的成員管理（Workbench 的成員頁、
 *   `specdesk member`、`specdesk access copy`）。名冊的 Agent 成員沒有任何憑證，不再能驗證成任何身分。
 * - token 的名冊 key 從它這次請求有效的專案權限推出來（`transitional-keys.ts`）；開著的事件串流和編輯租約用記住的
 *   key（{@link AccessService.refreshTokens} 定期重新計算），寫入閘門在寫入前另外從資料庫重新檢查。
 */
export type AuthSurface = 'api' | 'mcp'

/** The origin a request's `Host` matched (see `MatchedOrigin` in `src/server/loopback-guard.ts`). */
export type RequestOrigin = Readonly<{ origin: string; loopbackHost: boolean }>

export type AuthenticateInput = Readonly<{
	surface: AuthSurface
	authorization?: string
	cookieHeader?: string
	/** 頻率限制用的連線來源（`requestClientAddress`，`SPECDESK_TRUST_PROXY`）。 */
	clientAddress?: string
	userAgent?: string
	/** The matched origin; a session cookie is accepted only on the origin it was created on, and never without one. */
	origin?: RequestOrigin
}>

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

export type AuthResult = Readonly<{ ok: true; principal: MemberPrincipal | SystemPrincipal }> | AuthFailure

/** What an access change touched: `roster` when members, their kinds or their keys changed. */
export type AccessChange = Readonly<{ roster: boolean }>

/** A rejected `/mcp` attempt, with the origin its `Host` matched (Rule 01a11485-ed7e-7866-bec2-6deca0ec6cb1). */
export type McpAttempt = Readonly<{ at: string; userAgent: string; origin: string; code: AuthFailureCode }>

/**
 * 這個專案的 token 驗證（P0-07），已經綁定專案 ID：`verify` 是 `platform-tokens.ts` 的 `verifyProjectToken`（先驗證，只有
 * 猜測才算進頻率限制，有效的 token 永遠不會被擋），`recheck` 是 `TokenService.recheck`。
 */
export type ProjectTokenAuthenticator = Readonly<{
	verify: (presented: string, clientAddress: string) => Promise<TokenVerification>
	recheck: (tokenId: string) => Promise<TokenAuthResult>
	/** 驗證成功的 token 變成過渡期路由的 principal（`platform-tokens.ts` 的 `tokenPrincipal`）。 */
	principal: (identity: TokenIdentity, presets: readonly LabelPreset[]) => MemberPrincipal
}>

export type AccessServiceOptions = Readonly<{
	store: AccessStore
	leases: LeaseManager
	now?: () => number
	/** Shown in 401 messages; defaults to the Workspace root. */
	workspaceLabel?: string
	/**
	 * The Workspace's Access presets at this moment, which label members and which the bootstrap
	 * hint names (`readWorkspaceAccessPresets`); the built-in presets when omitted.
	 */
	presets?: () => Promise<readonly LabelPreset[]>
	/** 專案 token 的驗證（P0-07）。沒有給時（沒有平台資料庫的測試）一律拒絕 bearer token。 */
	tokens?: ProjectTokenAuthenticator
}>

const MAX_MCP_ATTEMPTS = 50
/** 記住的 token 超過這個數量時，整批重新檢查一次（清掉過期和失效的）。 */
export const MAX_TRACKED_TOKENS = 1000

/** 建立 token 的說明（MCP 和 API 的 401 訊息）。 */
export const CREATE_TOKEN_HINT = 'Create a token for this project in the Workbench (or POST /api/projects/<slug>/tokens while signed in) and send it as `Authorization: Bearer <token>`.'

export class AccessService {
	readonly store: AccessStore
	private readonly leases: LeaseManager
	private readonly now: () => number
	private readonly tokenAuth: ProjectTokenAuthenticator | undefined
	private readonly system = new Map<string, SystemPrincipal>()
	/** 驗證過的 token 現在的名冊 key（開著的事件串流和編輯租約用）；token 失效時刪掉。 */
	private readonly tokenKeys = new Map<string, readonly PermissionKey[]>()
	private pruning = false
	private readonly attempts: McpAttempt[] = []
	private attemptCount = 0
	readonly captureCredential: string
	private readonly readPresets: () => Promise<readonly LabelPreset[]>
	private readonly changeListeners = new Set<(change: AccessChange) => void>()
	private rosterSignature: string

	constructor(options: AccessServiceOptions) {
		this.store = options.store
		this.leases = options.leases
		this.now = options.now ?? (() => Date.now())
		this.tokenAuth = options.tokens
		this.readPresets = options.presets ?? (async () => BUILT_IN_ACCESS_PRESETS)
		this.captureCredential = generateCredential('session', this.store.data.hint).value
		this.system.set(this.captureCredential, systemPrincipal('system:capture'))
		// A lease whose holder lost the kind's write key ends when next looked at, even before a reconcile.
		this.leases.setHolderCheck(lease => this.holderMayKeep(lease))
		this.rosterSignature = rosterSignatureOf(this.store.data)
	}

	/**
	 * Runs `listener` after the roster or its credentials may have changed: an administration
	 * write of this server, or a change on disk (the CLI) found by `refresh`. `roster` is true when
	 * the members, their kinds or their keys changed (Rule 01a114ec-e706-7c39-84a6-2e4a536daed2).
	 */
	onChange(listener: (change: AccessChange) => void): () => void {
		this.changeListeners.add(listener)
		return () => { this.changeListeners.delete(listener) }
	}

	private noticeChange(roster?: boolean): void {
		const signature = rosterSignatureOf(this.store.data)
		const change: AccessChange = { roster: roster ?? signature !== this.rosterSignature }
		this.rosterSignature = signature
		for (const listener of [...this.changeListeners]) {
			try { listener(change) }
			catch (error) { diagnostics.error(`specdesk: an access change listener failed: ${error instanceof Error ? error.message : String(error)}`) }
		}
	}

	/**
	 * The keys a member principal's credential grants now, or `undefined` once the credential or its member has ended.
	 * An open event stream is checked with it, so ending a credential closes it (Rule 01a11485-f3f6-72df-b43a-91905eb4970c).
	 *
	 * - 專案 token（P0-07）：最近一次重新計算的 key（{@link refreshTokens}）；token 失效後是 undefined。
	 * - 平台 session（P0-05）：這裡只檢查名冊那一半，也就是成員還在、仍然連結到同一個帳號；session 本身是否有效由
	 *   平台帳號那邊檢查（`src/server/projects/context.ts`）。
	 */
	credentialKeys(principal: MemberPrincipal): readonly PermissionKey[] | undefined {
		if (principal.token) return this.tokenKeys.get(principal.token.id)
		if (principal.credential === 'token') return undefined
		const member = this.store.data.members.find(item => item.id === principal.memberId)
		if (!member || !principal.account || member.accountId !== principal.account.id) return undefined
		return memberKeys(member)
	}

	/**
	 * 重新計算記住的 token（P0-07）：擁有者被移出專案、帳號停用、失去職責、token 被撤銷或過期時，開著的事件串流關閉、
	 * 那個 token 的編輯租約結束。事件串流的 heartbeat 和專案、帳號的變更時呼叫。
	 */
	async refreshTokens(): Promise<void> {
		if (!this.tokenAuth || this.tokenKeys.size === 0) return
		let changed = false
		for (const tokenId of [...this.tokenKeys.keys()]) {
			const result = await this.tokenAuth.recheck(tokenId)
			const before = this.tokenKeys.get(tokenId)
			if (result.ok) {
				const keys = transitionalKeysOf(result.identity.permissions)
				if (before === undefined || before.join(',') !== keys.join(',')) changed = true
				this.tokenKeys.set(tokenId, keys)
			}
			else {
				changed = true
				this.tokenKeys.delete(tokenId)
			}
		}
		if (changed) {
			this.reconcileLeases()
			this.noticeChange(false)
		}
	}

	/** 目前記住的 token（測試和診斷用）。 */
	get trackedTokenIds(): readonly string[] {
		return [...this.tokenKeys.keys()]
	}

	/**
	 * 連結到這個平台帳號的名冊成員；沒有時回傳 undefined。名冊的重新讀取最多每秒一次，找不到時再強制讀一次
	 * （名冊沒變時只是一次 stat），所以 CLI 剛連結的帳號下一個請求就生效。
	 */
	async memberForAccount(accountId: string): Promise<StoredMember | undefined> {
		const find = () => this.store.data.members.find(member => member.kind === 'human' && member.accountId === accountId)
		await this.refresh()
		const member = find()
		if (member) return member
		await this.refresh(true)
		return find()
	}

	get hint(): string {
		return this.store.data.hint
	}

	/** The Workspace's Access presets now (Rule 01a11c09-c724-7a1b-9505-3146b5b2b241); labels are computed from them. */
	presets(): Promise<readonly LabelPreset[]> {
		return this.readPresets()
	}

	get cookieName(): string {
		return sessionCookieName(this.store.data.hint)
	}

	get workspaceRoot(): string {
		return this.store.data.workspaceRoot
	}

	/** Re-reads the roster when it changed on disk, then drops leases of removed members and lost write keys. */
	async refresh(force = false): Promise<void> {
		const changed = await this.store.refresh({ force })
		if (changed) {
			this.reconcileLeases()
			this.noticeChange()
		}
	}

	/**
	 * Rule 01a11485-f074-7d3c-80f4-f4ced35ef8f2: a lease ends when its holder is removed or loses the
	 * write key of the leased resource's kind (Clause 01a11c09-a42a-7d6b-bb5e-01d7cf1ce2de).
	 */
	private reconcileLeases(): void {
		for (const lease of this.leases.list()) if (!this.holderMayKeep(lease)) this.leases.forceRelease(lease)
	}

	/**
	 * Whether a lease's holder still holds the write key of the leased kind (Clause 01a11c09-a42a-7d6b-bb5e-01d7cf1ce2de):
	 * 專案 token 看最近一次重新計算的 key（P0-07），名冊成員看這個伺服器最後讀到的名冊。
	 */
	private holderMayKeep(lease: Lease): boolean {
		const writeKey = writeKeyForKind(lease.kind)
		if (writeKey === undefined) return false
		if (lease.holder.memberId.startsWith('token:')) return this.tokenKeys.get(lease.holder.memberId.slice('token:'.length))?.includes(writeKey) === true
		const member = this.store.data.members.find(item => item.id === lease.holder.memberId)
		return member !== undefined && memberKeys(member).includes(writeKey)
	}

	private async mutate<T>(mutation: (file: AccessFile) => Mutation<T>): Promise<T> {
		const result = await this.store.update(mutation)
		this.reconcileLeases()
		this.noticeChange()
		return result
	}

	private invalid(surface: AuthSurface, message?: string): AuthFailure {
		return {
			ok: false,
			status: 401,
			code: 'auth.invalid_credential',
			message: message ?? (surface === 'mcp'
				? `The bearer token is malformed, unknown, expired or revoked. ${CREATE_TOKEN_HINT}`
				: 'The credential is malformed, unknown, expired or revoked. Sign in again, or create a new token.'),
		}
	}

	private required(surface: AuthSurface): AuthFailure {
		return {
			ok: false,
			status: 401,
			code: 'auth.required',
			message: surface === 'mcp'
				? `/mcp requires a bearer token. ${CREATE_TOKEN_HINT}`
				: 'Sign in to the specdesk Workbench, or send Authorization: Bearer <token>.',
		}
	}

	private recordMcpAttempt(code: AuthFailureCode, userAgent: string | undefined, origin: RequestOrigin | undefined): void {
		this.attemptCount += 1
		this.attempts.push({ at: new Date(this.now()).toISOString(), userAgent: (userAgent ?? '').slice(0, 200), origin: origin?.origin ?? '', code })
		if (this.attempts.length > MAX_MCP_ATTEMPTS) this.attempts.splice(0, this.attempts.length - MAX_MCP_ATTEMPTS)
	}

	mcpAttempts(): Readonly<{ total: number; recent: readonly McpAttempt[] }> {
		return { total: this.attemptCount, recent: [...this.attempts].reverse() }
	}

	async authenticate(input: AuthenticateInput): Promise<AuthResult> {
		const result = await this.authenticateInner(input)
		if (!result.ok && input.surface === 'mcp') this.recordMcpAttempt(result.code, input.userAgent, input.origin)
		return result
	}

	private rateLimited(seconds: number): AuthFailure {
		return { ok: false, status: 429, code: 'auth.rate_limited', message: 'Too many failed token attempts from this address. Wait and try again.', retryAfterSeconds: seconds }
	}

	private async authenticateInner(input: AuthenticateInput): Promise<AuthResult> {
		await this.refresh()
		const bearer = parseBearer(input.authorization)
		const clientAddress = input.clientAddress ?? 'unknown'
		if (bearer.malformed) {
			// 形狀不對的 Authorization 也算一次猜測。
			const verified = this.tokenAuth ? await this.tokenAuth.verify('', clientAddress) : undefined
			if (verified && !verified.ok && verified.reason === 'rate_limited') return this.rateLimited(verified.retryAfterSeconds)
			return this.invalid(input.surface)
		}
		if (bearer.value === undefined) {
			// 名冊的 cookie 只剩程序內的系統憑證會用；舊的名冊 session（P0-05 之前）不再能登入，回應時清掉它。
			const cookie = input.surface === 'api' ? readCookie(input.cookieHeader, this.cookieName) : undefined
			if (cookie === undefined) return this.required(input.surface)
			const system = this.system.get(cookie)
			if (system) return { ok: true, principal: system }
			return { ok: false, status: 401, code: 'auth.invalid_credential', message: 'Workspace roster sessions were replaced by platform accounts. Sign in again.', clearCookie: true }
		}
		const presented = bearer.value

		// System credentials: in-memory, read routes only, never on /mcp. They are exact in-process
		// secrets, so the per-address limiter (shared by every loopback client) never blocks them.
		const system = this.system.get(presented)
		if (system) {
			if (input.surface === 'mcp') return this.invalid(input.surface)
			return { ok: true, principal: system }
		}
		if (!this.tokenAuth) return this.invalid(input.surface)
		const result = await this.tokenAuth.verify(presented, clientAddress)
		if (!result.ok) {
			if (result.reason === 'rate_limited') return this.rateLimited(result.retryAfterSeconds)
			// 拿著已經失效的 token：馬上清掉記住的 key，它的編輯租約和開著的串流跟著結束。
			if (result.tokenId !== undefined && this.tokenKeys.delete(result.tokenId)) {
				this.reconcileLeases()
				this.noticeChange(false)
			}
			return this.invalid(input.surface, tokenFailureMessage(result.reason))
		}
		const principal = this.tokenAuth.principal(result.identity, await this.presets())
		this.tokenKeys.set(result.identity.tokenId, principal.keys)
		// 撤銷、移出成員、停用帳號的事件會清掉失效的 token（{@link refreshTokens}）；過期這種沒有事件的情況，記住的 token 太多時
		// 也整批重新檢查一次，失效的會被清掉，記憶體不會一直長大。
		if (this.tokenKeys.size > MAX_TRACKED_TOKENS && !this.pruning) {
			this.pruning = true
			void this.refreshTokens()
				.catch((error: unknown) => diagnostics.warn(`specdesk: could not re-check the remembered tokens: ${error instanceof Error ? error.message : String(error)}`))
				.finally(() => { this.pruning = false })
		}
		return { ok: true, principal }
	}

	/**
	 * 啟動時的提示（P0-05 取代 uiux 的第一次啟動）：名冊裡沒有任何「持有 `members.manage`、而且連結到平台
	 * 帳號」的人類成員時，沒有人能在 Workbench 管理這個 Workspace 的名冊，回傳說明怎麼建立平台帳號、怎麼連結的幾行字；
	 * 否則回傳 undefined。P0-07：Agent 改用專案的 token，提示裡說明怎麼建立。
	 */
	async startupNotice(): Promise<readonly string[] | undefined> {
		await this.refresh(true)
		const file = this.store.data
		if (file.members.some(member => member.kind === 'human' && member.accountId !== undefined && member.keys.includes('members.manage'))) return undefined
		const root = this.workspaceRoot
		const unlinked = file.members.filter(member => member.kind === 'human' && member.accountId === undefined && member.keys.includes('members.manage'))
		return [
			`specdesk access: no member of roster ${this.hint} for ${root} who holds members.manage is linked to a platform account, so nobody can manage it in the Workbench.`,
			'  1. Create a platform account (the first one as a platform administrator); it prints a one-time setup link:',
			'       specdesk account create <username> --admin',
			unlinked.length > 0
				? `  2. Link it to the existing manager: specdesk member set ${unlinked[0]!.nickname} --account <username> --workspace ${root}`
				: `  2. Give it every key in this Workspace: specdesk member add <nick> --account <username> --all-keys --workspace ${root}`,
			'/mcp requires a token of this project. For an agent: sign in to the Workbench as a project member and create an Agent token',
			'  (POST /api/projects/<slug>/tokens with { "name": "...", "type": "agent", "expiresAt": "..." }).',
			'Moved, renamed, or a git worktree? Reuse the old roster instead:',
			`  specdesk access copy --from <old-dir> --workspace ${root} --replace`,
		]
	}

	// ---- 名冊管理（過渡期；loopback 或 https、cookie session）----

	roster(): Readonly<{ workspaceRoot: string; hint: string; members: readonly MemberSummary[] }> {
		return { workspaceRoot: this.workspaceRoot, hint: this.hint, members: summarizeMembers(this.store.data) }
	}

	/** `accountId` 連結平台帳號（P0-05）；帳號是否存在由呼叫端先查。 */
	addMember(input: Readonly<{ nickname: string; keys?: unknown; kind?: unknown; accountId?: string }>) {
		return this.mutate<StoredMember>(file => addMember(file, input, new Date(this.now())))
	}

	/**
	 * `grant` and `revoke` apply to the member's keys as read under the store's lock, so a concurrent
	 * writer's change is kept. `keys` replaces them; no surface sends it (in-process only).
	 * `accountId` 連結（字串）或解除連結（`null`）平台帳號。
	 */
	setMember(memberId: string, changes: Readonly<{ keys?: unknown; grant?: unknown; revoke?: unknown; nickname?: string; kind?: unknown; accountId?: string | null }>) {
		return this.mutate<StoredMember>(file => setMember(file, nicknameOf(file, memberId), changes))
	}

	removeMember(memberId: string) {
		return this.mutate<StoredMember>(file => removeMember(file, nicknameOf(file, memberId)))
	}

	member(memberId: string): StoredMember | undefined {
		return this.store.data.members.find(member => member.id === memberId)
	}
}

/** token 驗證失敗時的訊息：拿著真的 token、但它已經不能用時說明原因（不算猜測）。 */
function tokenFailureMessage(reason: TokenFailureReason): string | undefined {
	switch (reason) {
		case 'revoked': return `This token was revoked. ${CREATE_TOKEN_HINT}`
		case 'expired': return `This token has expired, or is older than the platform's maximum token lifetime (SPECDESK_TOKEN_MAX_LIFETIME_DAYS). ${CREATE_TOKEN_HINT}`
		case 'other_project': return 'This token belongs to another project: a token works only on the MCP and API of its own project.'
		case 'inactive': return 'This token\'s owner is no longer an active member of this project (removed, or the account was deactivated), so the token no longer works.'
		default: return undefined
	}
}

/**
 * The members as the change events see them: identity, nickname, kind, keys and the linked platform
 * account (who acts with those keys), never credentials.
 */
function rosterSignatureOf(file: AccessFile): string {
	return JSON.stringify(file.members.map(member => [member.id, member.nickname, member.kind, [...member.keys].sort(), member.accountId ?? null]).sort((left, right) => String(left[0]) < String(right[0]) ? -1 : 1))
}

function nicknameOf(file: AccessFile, memberId: string): string {
	const member = file.members.find(item => item.id === memberId)
	if (!member) throw new AccessError('access.member_not_found', `No member with id ${JSON.stringify(memberId)} in this Workspace's roster.`)
	return member.nickname
}

export function systemPrincipal(id: SystemPrincipalId): SystemPrincipal {
	return { type: 'system', id, credential: 'system' }
}

/**
 * The permission keys a member's stored keys grant (`grantedKeys`): a key unknown to this
 * version grants nothing (Rule 01a11c09-b7ec-786f-9723-eda32404d421), and an Agent never gets a
 * `humanOnly` key, even from a roster that lists one (Rule 01a11485-eac6-730b-b66b-309cc9efb169).
 */
export function memberKeys(member: Pick<StoredMember, 'kind' | 'keys'>) {
	return grantedKeys(member.kind, member.keys)
}

/**
 * The principal of a request authenticated as `member`, its keys resolved now (Rule
 * 01a11485-ebdd-70fc-b853-0621caf056b8) and its label computed from its stored keys (Rule
 * 01a11c09-c9be-736b-95a4-0b39d6f64cf0) among the Workspace's presets, so a stored key unknown to
 * this version makes it Custom.
 */
export function memberPrincipal(member: StoredMember, credential: 'session' | 'token', credentialId: string, presets: readonly LabelPreset[] = BUILT_IN_ACCESS_PRESETS, account?: SessionAccount): MemberPrincipal {
	return {
		type: 'member',
		memberId: member.id,
		nickname: member.nickname,
		kind: member.kind,
		keys: memberKeys(member),
		label: memberLabel(member, presets),
		credential,
		credentialId,
		...(account ? { account } : {}),
	}
}

function parseBearer(header: string | undefined): { value?: string; malformed: boolean } {
	if (header === undefined || header.trim() === '') return { malformed: false }
	const match = /^Bearer\s+(\S+)\s*$/iu.exec(header.trim())
	if (!match) return { malformed: true }
	return { value: match[1], malformed: false }
}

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
