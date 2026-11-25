import { createHash } from 'node:crypto'

import { BUILT_IN_ACCESS_PRESETS, grantedKeys, keysOfPreset, writeKeyForKind, type PermissionKey } from '../../application/access/keys'
import { memberLabel, type LabelPreset } from '../../application/access/labels'
import type { Lease, LeaseManager } from '../../application/access/leases'
import {
	type MemberPrincipal,
	type SessionAccount,
	type SystemPrincipal,
	type SystemPrincipalId,
} from '../../application/access/principal'
import { credentialSurvives, type AccountCredentialState } from '../../platform/accounts/service'
import { generateCredential, parseCredential, sessionCookieName } from './credentials'
import {
	AccessError,
	addMember,
	applyUsage,
	createToken,
	isTokenActive,
	removeMember,
	revokeToken,
	setMember,
	summarizeMembers,
	verifyCredential,
	type AccessFile,
	type MemberSummary,
	type Mutation,
	type StoredMember,
	type StoredToken,
} from './roster'
import type { AccessStore } from './store'
import { diagnostics } from '../../logging/diagnostics'

/**
 * The live server's view of its Workspace roster: bearer token authentication, the in-memory
 * system principals, rate limiting of token guesses, the "MCP clients without a token" notice and
 * Owner administration (accepted identity decisions 1-4, 10 and 12).
 *
 * P0-05：人在 Workbench 登入改用平台帳號（`src/platform/accounts/`），名冊的邀請連結和名冊 session 不再
 * 能登入。名冊留下的部分（成員的權限 key、Agent 和人的 token）在 P0-07 取代它之前照常運作。
 *
 * P0-06：誰是專案成員改由平台資料庫決定（`project-members.ts`）。名冊人類成員的 `accountId` 連結只剩兩個用途：
 * 過渡期路由上多給那個人名冊的 key（{@link AccessService.memberForAccount}），以及那個人的名冊 token 在帳號停用、
 * 或帳號不是專案成員時一併失效（`projectMember`，22 §1.2）。
 */
export type AuthSurface = 'api' | 'mcp'

/** The origin a request's `Host` matched (see `MatchedOrigin` in `src/server/loopback-guard.ts`). */
export type RequestOrigin = Readonly<{ origin: string; loopbackHost: boolean }>

export type AuthenticateInput = Readonly<{
	surface: AuthSurface
	authorization?: string
	cookieHeader?: string
	remoteAddress?: string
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
	/**
	 * 平台帳號的憑證狀態（P0-05 的過渡檢查，`AccountService.credentialStates`）：連結到帳號的人類成員，它的名冊
	 * token 在帳號停用時一起失效，恢復後也不會回來（29 §2）。沒有給時不檢查。
	 */
	accountCredentials?: (accountIds: readonly string[]) => Promise<ReadonlyMap<string, AccountCredentialState>>
	/**
	 * 帳號現在是不是這個專案的成員（P0-06，平台資料庫）：連結到帳號的人類成員的名冊 token，在帳號被移出專案時
	 * 失效（22 §1.2）。只在請求時拒絕，不寫回名冊；重新加回專案後 token 又能用，P0-07 的資料庫 token 會跟著成員
	 * 關係一起刪除。給了的時候，沒有連結帳號的人類成員的 token 一律拒絕。沒有給時不檢查（沒有平台資料庫的測試）。
	 */
	projectMember?: (accountId: string) => Promise<boolean>
}>

const RATE_WINDOW_MS = 60_000
const RATE_LIMIT = 10
const USAGE_FLUSH_MS = 60_000
const MAX_MCP_ATTEMPTS = 50

export class AccessService {
	readonly store: AccessStore
	private readonly leases: LeaseManager
	private readonly now: () => number
	private readonly accountCredentials: AccessServiceOptions['accountCredentials']
	private readonly projectMember: AccessServiceOptions['projectMember']
	private readonly system = new Map<string, SystemPrincipal>()
	private readonly failures = new Map<string, Map<string, number>>()
	private readonly tokenUsage = new Map<string, number>()
	private readonly flushedAt = new Map<string, number>()
	private flushing: Promise<void> | undefined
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
		this.accountCredentials = options.accountCredentials
		this.projectMember = options.projectMember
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

	private noticeChange(): void {
		const signature = rosterSignatureOf(this.store.data)
		const change: AccessChange = { roster: signature !== this.rosterSignature }
		this.rosterSignature = signature
		for (const listener of [...this.changeListeners]) {
			try { listener(change) }
			catch (error) { diagnostics.error(`specdesk: an access change listener failed: ${error instanceof Error ? error.message : String(error)}`) }
		}
	}

	/**
	 * The keys a member principal's credential grants now, by the roster this server last read, or
	 * `undefined` once the Token or its member has ended. An open event stream is checked with it, so
	 * ending a credential closes it (Rule 01a11485-f3f6-72df-b43a-91905eb4970c).
	 *
	 * 平台 session（P0-05）：這裡只檢查名冊那一半，也就是成員還在、仍然連結到同一個帳號；session 本身是否
	 * 有效由平台帳號那邊檢查（`src/server/projects/context.ts`）。
	 */
	credentialKeys(principal: MemberPrincipal): readonly PermissionKey[] | undefined {
		const file = this.store.data
		const now = this.now()
		const member = file.members.find(item => item.id === principal.memberId)
		if (!member) return undefined
		if (principal.credential === 'token') {
			const token = file.tokens.find(item => item.id === principal.credentialId)
			if (!token || token.memberId !== principal.memberId || !isTokenActive(token, now)) return undefined
		}
		else if (!principal.account || member.accountId !== principal.account.id) {
			return undefined
		}
		return memberKeys(member)
	}

	/**
	 * 連結到這個平台帳號的名冊成員；沒有時回傳 undefined。名冊的重新讀取最多每秒一次，找不到時再強制讀一次
	 * （名冊沒變時只是一次 stat），所以 CLI 剛連結的帳號下一個請求就生效，和剛建立的 token 一樣。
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
	 * Whether a lease's holder is still a member holding the write key of the leased kind
	 * (Clause 01a11c09-a42a-7d6b-bb5e-01d7cf1ce2de), by the roster this server last read.
	 */
	private holderMayKeep(lease: Lease): boolean {
		const member = this.store.data.members.find(item => item.id === lease.holder.memberId)
		const writeKey = writeKeyForKind(lease.kind)
		return member !== undefined && writeKey !== undefined && memberKeys(member).includes(writeKey)
	}

	private async mutate<T>(mutation: (file: AccessFile) => Mutation<T>): Promise<T> {
		const result = await this.store.update(mutation)
		this.reconcileLeases()
		this.noticeChange()
		return result
	}

	private rateLimited(address: string): boolean {
		const entries = this.failures.get(address)
		if (!entries) return false
		const cutoff = this.now() - RATE_WINDOW_MS
		for (const [key, at] of entries) if (at <= cutoff) entries.delete(key)
		if (entries.size === 0) this.failures.delete(address)
		return entries.size >= RATE_LIMIT
	}

	/** Counts distinct failed credentials per address, so a stale credential retried does not lock anyone out. */
	private recordFailure(address: string, presented: string): void {
		const entries = this.failures.get(address) ?? new Map<string, number>()
		entries.set(createHash('sha256').update(presented).digest('hex'), this.now())
		this.failures.set(address, entries)
	}

	private rateLimitFailure(): AuthFailure {
		return { ok: false, status: 429, code: 'auth.rate_limited', message: 'Too many failed sign-in attempts from this address. Wait a minute and try again.', retryAfterSeconds: 60 }
	}

	private invalid(presented: string, surface: AuthSurface, clearCookie = false): AuthFailure {
		const parsed = parseCredential(presented)
		const foreign = parsed && parsed.hint !== this.hint && !this.isKnownId(parsed.id)
		const message = foreign
			? `This credential belongs to roster ${parsed.hint}; this server serves roster ${this.hint}. Create a ${surface === 'mcp' ? 'token' : 'credential'} for this Workspace, or run specdesk access copy.`
			: surface === 'mcp'
				? `The bearer token is malformed, unknown, expired or revoked. Create a token with \`specdesk token create --workspace ${this.workspaceRoot} --member <agent>\` and send it as \`Authorization: Bearer <token>\`.`
				: 'The credential is malformed, unknown, expired or revoked. Sign in again.'
		return { ok: false, status: 401, code: 'auth.invalid_credential', message, ...(clearCookie ? { clearCookie } : {}) }
	}

	private isKnownId(id: string): boolean {
		const file = this.store.data
		return file.tokens.some(item => item.id === id) || file.sessions.some(item => item.id === id) || file.invites.some(item => item.id === id)
	}

	private required(surface: AuthSurface): AuthFailure {
		return {
			ok: false,
			status: 401,
			code: 'auth.required',
			message: surface === 'mcp'
				? `/mcp requires a bearer token. Create a token with \`specdesk token create --workspace ${this.workspaceRoot} --member <agent>\` and send it as \`Authorization: Bearer <token>\`.`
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

	private async authenticateInner(input: AuthenticateInput): Promise<AuthResult> {
		await this.refresh()
		const address = input.remoteAddress ?? 'unknown'
		const bearer = parseBearer(input.authorization)
		if (bearer.malformed) {
			if (this.rateLimited(address)) return this.rateLimitFailure()
			this.recordFailure(address, input.authorization ?? '')
			return this.invalid('', input.surface)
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
			if (input.surface === 'mcp') return this.invalid(presented, input.surface)
			return { ok: true, principal: system }
		}
		if (this.rateLimited(address)) return this.rateLimitFailure()

		const now = this.now()
		let verification = verifyCredential(this.store.data, presented, now)
		// A credential of this roster that is not known yet was usually just created by the CLI
		// (reloads are throttled to once a second): re-read the store once before refusing it.
		if (!verification.ok && verification.reason === 'unknown' && parseCredential(presented)?.hint === this.hint) {
			await this.refresh(true)
			verification = verifyCredential(this.store.data, presented, now)
		}
		if (!verification.ok || verification.kind !== 'token') {
			this.recordFailure(address, presented)
			return this.invalid(presented, input.surface)
		}
		// 連結到平台帳號的成員：帳號停用時它的 token 一起失效，恢復後也不會回來（29 §2）。不算猜測，不計入頻率
		// 限制；順便把名冊裡的這些 token 標成撤銷。
		const accountId = verification.member.accountId
		if (accountId !== undefined && this.accountCredentials) {
			const states = await this.accountCredentials([accountId])
			if (!credentialSurvives(states.get(accountId), Date.parse(verification.token!.createdAt))) {
				await this.reconcileAccountTokens(states)
				return { ok: false, status: 401, code: 'auth.invalid_credential', message: 'The platform account this token\'s member is linked to was deactivated, so the tokens issued before that no longer work.' }
			}
		}
		// P0-06：人類成員的 token 只在成員連結到平台帳號、而且帳號是這個專案的成員時有效（22 §1.2）；沒有連結的
		// 人類成員不算專案成員，它的 token 一律拒絕。Agent 成員的 token 是 P0-07 之前的過渡期例外。不算猜測。
		if (this.projectMember && verification.member.kind === 'human' && accountId === undefined)
			return { ok: false, status: 401, code: 'auth.invalid_credential', message: 'This token belongs to a human roster member who is not linked to a platform account, so it does not work: people are project members through their platform accounts. Link the member (specdesk member set <nick> --account <username>) to an account that is a member of this project.' }
		if (accountId !== undefined && this.projectMember && !await this.projectMember(accountId))
			return { ok: false, status: 401, code: 'auth.invalid_credential', message: 'The platform account this token\'s member is linked to is not a member of this project, so the token does not work here.' }
		this.recordUsage(this.tokenUsage, verification.token!.id, now)
		return { ok: true, principal: memberPrincipal(verification.member, 'token', verification.token!.id, await this.presets()) }
	}

	/**
	 * 撤銷連結到平台帳號的成員在帳號停用前拿到的名冊 token（P0-05 的過渡做法，P0-07 改成資料庫裡的 token）：
	 * 帳號停用時 token 一起失效，恢復後也不會回來（29 §2）。這個伺服器停用帳號時馬上執行；CLI 在別的程序停用時，
	 * 由事件串流的 heartbeat 和下一次用到那個 token 的請求執行，撤銷後開著的串流跟著關閉。
	 */
	async reconcileAccountTokens(known?: ReadonlyMap<string, AccountCredentialState>): Promise<number> {
		if (!this.accountCredentials) return 0
		const now = this.now()
		const linked = (file: AccessFile) => file.tokens.filter((token) => {
			const member = file.members.find(item => item.id === token.memberId)
			return member?.accountId !== undefined && isTokenActive(token, now)
		})
		const candidates = linked(this.store.data)
		if (candidates.length === 0) return 0
		const accountOf = (file: AccessFile, memberId: string) => file.members.find(item => item.id === memberId)?.accountId
		const states = known ?? await this.accountCredentials([...new Set(candidates.map(token => accountOf(this.store.data, token.memberId)!))])
		// 只撤銷真的查到、而且停用過（token 早於最近一次停用）的帳號的 token。查不到的帳號（資料庫設定錯、從舊的
		// 備份還原、名冊連結到不存在的帳號、查詢期間名冊剛被改過）一律不撤銷：請求時照樣拒絕，但不永久寫進名冊。
		const doomed = (file: AccessFile) => linked(file).filter((token) => {
			const accountId = accountOf(file, token.memberId)!
			return states.has(accountId) ? !credentialSurvives(states.get(accountId), Date.parse(token.createdAt)) : false
		})
		if (doomed(this.store.data).length === 0) return 0
		return this.mutate<number>((file) => {
			const ids = new Set(doomed(file).map(token => token.id))
			const stamp = new Date(now).toISOString()
			return { file: { ...file, tokens: file.tokens.map(token => ids.has(token.id) ? { ...token, revokedAt: stamp } : token) }, result: ids.size }
		})
	}

	private recordUsage(map: Map<string, number>, id: string, now: number): void {
		map.set(id, now)
		if (now - (this.flushedAt.get(id) ?? 0) < USAGE_FLUSH_MS) return
		this.flushedAt.set(id, now)
		void this.flushUsage()
	}

	/** Writes buffered `lastUsedAt` (at most once a minute per Token). */
	async flushUsage(): Promise<void> {
		if (!this.store.persistent) return
		if (this.flushing) return this.flushing
		const tokens = new Map(this.tokenUsage)
		this.flushing = this.store.update(file => ({ file: applyUsage(file, { tokens, sessions: new Map() }), result: undefined }))
			.catch((error: unknown) => { diagnostics.warn(`specdesk: could not record credential usage: ${error instanceof Error ? error.message : String(error)}`) })
			.finally(() => { this.flushing = undefined })
		return this.flushing
	}

	/**
	 * 啟動時的提示（P0-05 取代 uiux 的第一次啟動）：名冊裡沒有任何「持有 `members.manage`、而且連結到平台
	 * 帳號」的人類成員時，沒有人能在 Workbench 管理這個 Workspace，回傳說明怎麼建立平台帳號、怎麼連結的幾行字；
	 * 否則回傳 undefined。不再自動建立成員或登入連結：平台帳號由 CLI 建立（D117），成員由名冊管理者連結。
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
			'/mcp requires a token. For an agent:',
			`  specdesk member add claude --workspace ${root} --kind agent ${agentAccessOption(await this.presets())}`,
			`  specdesk token create --workspace ${root} --member claude`,
			'Moved, renamed, or a git worktree? Reuse the old roster instead:',
			`  specdesk access copy --from <old-dir> --workspace ${root} --replace`,
		]
	}

	// ---- Owner administration (loopback, human Owner, cookie session) ----

	roster(): Readonly<{ workspaceRoot: string; hint: string; members: readonly MemberSummary[] }> {
		return { workspaceRoot: this.workspaceRoot, hint: this.hint, members: summarizeMembers(this.store.data, this.now()) }
	}

	tokens(): readonly (Omit<StoredToken, 'hash'> & Readonly<{ member: string; active: boolean }>)[] {
		const file = this.store.data
		const now = this.now()
		return file.tokens.map(({ hash: _hash, ...token }) => {
			void _hash
			const lastUsed = this.tokenUsage.get(token.id)
			return {
				...token,
				lastUsedAt: lastUsed && (!token.lastUsedAt || Date.parse(token.lastUsedAt) < lastUsed) ? new Date(lastUsed).toISOString() : token.lastUsedAt,
				member: file.members.find(member => member.id === token.memberId)?.nickname ?? '(removed)',
				active: isTokenActive({ ...token, hash: '' }, now),
			}
		})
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

	createToken(input: Readonly<{ memberId: string; label?: string; expiresInDays?: number | null }>) {
		return this.mutate<Readonly<{ entry: StoredToken; credential: string }>>(file => createToken(file, { ...input, nickname: nicknameOf(file, input.memberId) }, new Date(this.now())))
	}

	revokeToken(tokenId: string) {
		return this.mutate<StoredToken>(file => revokeToken(file, tokenId, new Date(this.now())))
	}

	member(memberId: string): StoredMember | undefined {
		return this.store.data.members.find(member => member.id === memberId)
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

/**
 * The access option of the bootstrap banner's command for adding an Agent (Rule
 * 01a11c09-b9a6-70a6-a9f6-481c8c3f7386): an existing preset, the one with `id` `editor` when there
 * is one, or `--keys` with the built-in Editor keys an Agent can hold when the Workspace has no
 * preset. The presets are the Workspace's (`readWorkspaceAccessPresets`).
 */
export function agentAccessOption(presets: readonly Readonly<{ id: string; name: string }>[]): string {
	const preset = presets.find(item => item.id === 'editor') ?? presets[0]
	if (preset) return `--preset ${/^[\w.-]+$/u.test(preset.name) ? preset.name : `'${preset.name.replaceAll('\'', '\'\\\'\'')}'`}`
	return `--keys ${keysOfPreset('agent', BUILT_IN_ACCESS_PRESETS.find(item => item.id === 'editor')!.keys).join(',')}`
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
