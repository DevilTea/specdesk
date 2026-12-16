import { PostgresAdapter, sql, type Kysely, type Transaction } from 'kysely'

import { generateUuidV7 } from '../../domain/uuid-v7'
import { diagnostics } from '../../logging/diagnostics'
import type { PlatformPolicy } from '../config'
import type { PlatformSchema } from '../database/schema'
import { recordMembershipActivity } from '../projects/operation-log'
import { revokeTokens } from '../projects/token-revocation'
import type { SessionSigner } from '../secret-key'
import { listAudit, queryAudit, recordAudit, type AuditActor, type AuditEvent, type AuditPage, type AuditQuery } from './audit'
import { Argon2BusyError, hashPassword, PASSWORD_MAX_LENGTH, passwordLength, verifyAgainstDummy, verifyPassword } from './password'
import type { CredentialsProvider, ProviderOutcome, SignInProvider } from './providers'
import { FailureRateLimiter, rateLimitAddressKey } from './rate-limit'
import { generateSetupToken, hashSecret, issueSessionCookie, parseSessionCookie, secretMatchesHash, SETUP_TOKEN_PATTERN } from './secrets'

/**
 * 平台帳號和登入（29 §2、§3，D117、D118、D186、D187、D192）。伺服器和 CLI 共用這一份規則：伺服器透過
 * `src/server/platform-accounts.ts` 取得共用的實例，CLI（D193）直接對平台資料庫建立一個。
 *
 * - 帳號：內部 ID（UUIDv7）、登入名稱、顯示名稱、email（可以沒有）、平台管理員旗標、停用旗標。
 * - 第一版只有本機密碼。管理員建立帳號或重新產生連結時得到一次性的設定連結，使用者自己設定密碼。
 * - 重新產生連結（管理員的「重設密碼」）讓舊連結、目前的密碼和既有的 session 一起作廢，並記進 audit log：
 *   平台管理員可以藉此接管帳號，所以要留下紀錄（D187）。
 * - session 由平台自己發（D118）：資料庫裡有 session 的狀態，所以停用帳號、重新產生連結、登出都能立刻讓
 *   它失效；cookie 用 `SPECDESK_SECRET_KEY` 導出的 session 子金鑰簽章（`secrets.ts`）。
 * - 停用只是旗標，可以恢復；停用時 session 和還沒用的設定連結一起作廢，恢復後不會回來（D117、D187）。
 *   「停用讓某個專案沒有專案管理時標成沒有人管理」屬於 P0-06 的專案：那邊從資料判斷（專案裡還有沒有啟用中
 *   的專案管理），不依賴這裡的事件，所以 CLI 在別的程序停用帳號時也一樣成立。
 * - 平台還沒有任何帳號時，伺服器用 {@link AccountService.issueFirstAdminLink} 產生建立第一位平台管理員的一次性連結
 *   （29 §2，D433）。連結只存在這個程序的記憶體裡（權杖的雜湊和到期時間），不進資料庫；CLI 的實例不產生。
 */

export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/u
export const DISPLAY_NAME_MAX_LENGTH = 100
export const EMAIL_MAX_LENGTH = 254

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
/** 設定連結的有效時間：預設 24 小時，可以指定 1 到 720 小時（沿用 uiux 邀請連結的範圍）。 */
export const DEFAULT_SETUP_LINK_HOURS = 24
export const MAX_SETUP_LINK_HOURS = 720
/** session 閒置 14 天或登入滿 30 天失效（沿用 uiux 的 session 期限）。 */
export const SESSION_IDLE_MS = 14 * DAY_MS
export const SESSION_ABSOLUTE_MS = 30 * DAY_MS
export const SESSION_MAX_AGE_SECONDS = Math.floor(SESSION_ABSOLUTE_MS / 1000)
/** `last_seen_at` 最多每分鐘寫一次。 */
const SESSION_TOUCH_MS = 60_000
/** 記在記憶體裡的 session 活動最多幾筆（{@link AccountService} 的 `#touched`）。 */
export const TOUCHED_MAX = 10_000
/** 兩個表格 join 時的 session ID 欄位。 */
const SESSION_ID_COLUMN = 'account_sessions.id' as const

export type AccountErrorCode
	= | 'account.invalid_username'
		| 'account.username_taken'
		| 'account.invalid_email'
		| 'account.email_taken'
		| 'account.invalid_display_name'
		| 'account.not_found'
		| 'account.deactivated'
		| 'account.invalid_expiry'
		| 'account.setup_link_invalid'
		| 'account.setup_link_expired'
		| 'account.setup_link_used'
		| 'account.password_too_short'
		| 'account.password_too_long'
		| 'account.platform_initialized'
		| 'auth.invalid_credentials'
		| 'auth.provider_unavailable'
		| 'auth.rate_limited'
		| 'auth.busy'

/** 排隊的 argon2id 運算滿了（`password.ts`）時對外的錯誤：`503 auth.busy`，一秒後再試。其他錯誤原樣回傳。 */
function busyOr(error: unknown): unknown {
	if (!(error instanceof Argon2BusyError)) return error
	return new AccountError('auth.busy', 'The server is checking too many passwords right now. Try again in a moment.', { retryAfterSeconds: 1 })
}

/** 錯誤代碼對應的 HTTP 狀態碼（沒有列出的是 400）。 */
export const ACCOUNT_ERROR_HTTP_STATUS: Readonly<Partial<Record<AccountErrorCode, number>>> = {
	'account.username_taken': 409,
	'account.email_taken': 409,
	'account.not_found': 404,
	'account.deactivated': 409,
	'account.setup_link_invalid': 404,
	'account.setup_link_expired': 410,
	'account.setup_link_used': 410,
	'account.platform_initialized': 410,
	'auth.invalid_credentials': 401,
	'auth.rate_limited': 429,
	'auth.busy': 503,
}

/** 帳號相關的錯誤。訊息不包含密碼、權杖或雜湊。 */
export class AccountError extends Error {
	readonly code: AccountErrorCode
	readonly retryAfterSeconds: number | undefined

	constructor(code: AccountErrorCode, message: string, options: Readonly<{ retryAfterSeconds?: number }> = {}) {
		super(message)
		this.name = 'AccountError'
		this.code = code
		this.retryAfterSeconds = options.retryAfterSeconds
	}
}

/** 帳號對外的樣子：沒有任何雜湊或權杖。 */
export type AccountView = Readonly<{
	id: string
	username: string
	displayName: string
	email: string | null
	admin: boolean
	active: boolean
	deactivatedAt: string | null
	createdAt: string
	/** 已經設定過本機密碼。 */
	passwordSet: boolean
	/** 還沒用、還沒過期的設定連結的到期時間；沒有時為 null。 */
	setupLinkExpiresAt: string | null
}>

/** 已經產生的設定連結：權杖只在這裡出現一次。 */
export type IssuedSetupLink = Readonly<{ token: string; expiresAt: string }>

/** 請求的 origin（見 `src/server/loopback-guard.ts` 的 `MatchedOrigin`）。 */
export type SessionOrigin = Readonly<{ origin: string; loopbackHost: boolean }>

export type SessionView = Readonly<{ id: string; provider: string; origin: string; createdAt: string; expiresAt: string }>

export type SignInResult = Readonly<{ account: AccountView; session: SessionView; cookieValue: string; maxAgeSeconds: number }>

export type SessionAuthentication
	= | Readonly<{ ok: true; account: AccountView; session: SessionView }>
		| Readonly<{ ok: false; reason: 'malformed' | 'expired' | 'revoked' | 'deactivated' | 'other_origin' }>

/** 改變了誰的 session 或帳號狀態（給伺服器重新檢查開著的事件串流）。 */
export type AccountChange = Readonly<{ accountId: string; kind: 'sessions_revoked' | 'deactivated' | 'restored' | 'admin_changed' | 'updated' }>

/** 雜湊和驗證密碼的實作；測試可以替換（例如數一數跑了幾次）。 */
export type PasswordHasher = Readonly<{
	hash: (password: string) => Promise<string>
	verify: (password: string, phc: string) => Promise<Readonly<{ ok: boolean; needsRehash: boolean }>>
	verifyDummy: (password: string) => Promise<void>
}>

export const DEFAULT_PASSWORD_HASHER: PasswordHasher = Object.freeze({ hash: (password: string) => hashPassword(password), verify: verifyPassword, verifyDummy: verifyAgainstDummy })

export type AccountServiceOptions = Readonly<{
	db: Kysely<PlatformSchema>
	signer: SessionSigner
	/** 目前的政策（密碼最短長度、登入頻率限制）；平台設定（D192）。 */
	policy: Pick<PlatformPolicy, 'passwordMinLength' | 'signInRateLimit'>
	/** 啟用的登入提供者（`SPECDESK_AUTH_PROVIDERS`）；預設只有 `local`。 */
	providers?: readonly string[]
	now?: () => number
	passwords?: PasswordHasher
	/** 記在記憶體裡的 session 活動最多幾筆；預設 {@link TOUCHED_MAX}（測試用小的值）。 */
	touchedMax?: number
}>

type AccountRow = Readonly<{
	id: string
	username: string
	display_name: string
	email: string | null
	is_admin: number
	deactivated_at: number | null
	created_at: number
	updated_at: number
}>

const iso = (ms: number | null) => ms === null ? null : new Date(Number(ms)).toISOString()

/** 唯一值衝突（PostgreSQL 的 23505、SQLite 的 UNIQUE constraint）；專案的 slug 也用它判斷。 */
export function isUniqueViolation(error: unknown): boolean {
	const record = error as { code?: unknown; errcode?: unknown; message?: unknown } | undefined
	if (record?.code === '23505') return true
	if (typeof record?.errcode === 'number' && [1555, 2067].includes(record.errcode)) return true
	return typeof record?.message === 'string' && /UNIQUE constraint failed/u.test(record.message)
}

export function normalizeUsername(raw: string): string {
	const username = raw.trim().toLowerCase()
	if (!USERNAME_PATTERN.test(username))
		throw new AccountError('account.invalid_username', `Username ${JSON.stringify(raw)} must match ^[a-z0-9][a-z0-9._-]{0,31}$ (lowercase letters, digits, ".", "_" and "-", up to 32 characters).`)
	return username
}

export function normalizeEmail(raw: string | null | undefined): string | null {
	if (raw === undefined || raw === null || raw.trim() === '') return null
	const email = raw.trim().toLowerCase()
	if (email.length > EMAIL_MAX_LENGTH || !/^[^\s@]+@[^\s@]+$/u.test(email))
		throw new AccountError('account.invalid_email', `${JSON.stringify(raw)} is not an email address.`)
	return email
}

export function normalizeDisplayName(raw: string | undefined, fallback: string): string {
	const name = (raw ?? '').trim() || fallback
	if ([...name].length > DISPLAY_NAME_MAX_LENGTH || /\p{Cc}/u.test(name))
		throw new AccountError('account.invalid_display_name', `A display name is one line of at most ${DISPLAY_NAME_MAX_LENGTH} characters.`)
	return name
}

function setupLinkHours(raw: number | undefined): number {
	const hours = raw ?? DEFAULT_SETUP_LINK_HOURS
	if (!Number.isInteger(hours) || hours < 1 || hours > MAX_SETUP_LINK_HOURS)
		throw new AccountError('account.invalid_expiry', `A setup link expires after a whole number of hours from 1 to ${MAX_SETUP_LINK_HOURS}.`)
	return hours
}

/** 一個 session 是否服務某個 origin：loopback 的 origin 彼此通用，其他 origin 只服務建立它的那一個。 */
export function sessionServesOrigin(sessionOrigin: string, request: SessionOrigin): boolean {
	if (sessionOrigin === request.origin) return true
	if (!request.loopbackHost) return false
	try {
		return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(sessionOrigin).hostname)
	}
	catch {
		return false
	}
}

export class AccountService {
	readonly #db: Kysely<PlatformSchema>
	readonly #signer: SessionSigner
	readonly #policy: AccountServiceOptions['policy']
	readonly #now: () => number
	readonly #passwords: PasswordHasher
	readonly #providers: ReadonlyMap<string, SignInProvider>
	readonly #limiter: FailureRateLimiter
	/**
	 * 這個程序最近看到的 session 活動：ID → 帳號、最後一次請求的時間（`at`）和最後一次寫進資料庫的時間（`written`）。資料庫的
	 * `last_seen_at` 距離上一次「寫入」滿 {@link SESSION_TOUCH_MS} 就再寫一次（不是距離上一次請求），所以持續有請求的 session，
	 * 資料庫的時間最多落後一個間隔。閒置的判斷用記憶體和資料庫兩者較新的那個。照最近使用的順序保留最多 {@link TOUCHED_MAX} 筆
	 * （`touchedMax`），失效或登出的 session 立刻拿掉；被擠掉的 session（或重新啟動之後）照資料庫的時間判斷，最多早一個間隔失效。
	 */
	readonly #touched = new Map<string, { accountId: string; at: number; written: number }>()
	readonly #touchedMax: number
	readonly #listeners = new Set<(change: AccountChange) => void>()
	/** 建立第一位平台管理員的連結（D433）：權杖的雜湊和到期時間，只在記憶體；重新啟動就沒有了。 */
	#firstAdmin: { tokenHash: string; expiresAt: number } | undefined
	/** 這個程序看到平台已經有帳號（或自己建立了第一位管理員）之後就不再產生連結。 */
	#firstAdminClosed = false

	constructor(options: AccountServiceOptions) {
		this.#db = options.db
		this.#signer = options.signer
		this.#policy = options.policy
		this.#now = options.now ?? Date.now
		this.#passwords = options.passwords ?? DEFAULT_PASSWORD_HASHER
		this.#touchedMax = options.touchedMax ?? TOUCHED_MAX
		this.#limiter = new FailureRateLimiter(() => this.#policy.signInRateLimit, this.#now)
		const local = this.#localProvider()
		const available = new Map<string, SignInProvider>([[local.id, local]])
		this.#providers = new Map((options.providers ?? ['local']).flatMap(id => available.has(id) ? [[id, available.get(id)!] as const] : []))
	}

	/** 啟用的登入提供者。 */
	providers(): readonly SignInProvider[] {
		return [...this.#providers.values()]
	}

	get passwordMinLength(): number {
		return this.#policy.passwordMinLength
	}

	/** 帳號或 session 的狀態被這個程序改變時呼叫 `listener`。 */
	onChange(listener: (change: AccountChange) => void): () => void {
		this.#listeners.add(listener)
		return () => { this.#listeners.delete(listener) }
	}

	#emit(change: AccountChange): void {
		for (const listener of [...this.#listeners]) {
			try { listener(change) }
			catch (error) { diagnostics.error(`specdesk: an account change listener failed: ${error instanceof Error ? error.message : String(error)}`) }
		}
	}

	// ---- 帳號 ----

	async #view(executor: Kysely<PlatformSchema>, row: AccountRow): Promise<AccountView> {
		const now = this.#now()
		const password = await executor.selectFrom('account_passwords').select('account_id').where('account_id', '=', row.id).executeTakeFirst()
		const link = await executor.selectFrom('account_setup_links').select('expires_at')
			.where('account_id', '=', row.id).where('used_at', 'is', null).where('revoked_at', 'is', null).where('expires_at', '>', now)
			.orderBy('expires_at', 'desc').executeTakeFirst()
		return Object.freeze({
			id: row.id,
			username: row.username,
			displayName: row.display_name,
			email: row.email,
			admin: Number(row.is_admin) === 1,
			active: row.deactivated_at === null,
			deactivatedAt: iso(row.deactivated_at),
			createdAt: iso(row.created_at)!,
			passwordSet: password !== undefined,
			setupLinkExpiresAt: link ? iso(link.expires_at) : null,
		})
	}

	async #row(executor: Kysely<PlatformSchema>, accountId: string): Promise<AccountRow> {
		const row = await executor.selectFrom('accounts').selectAll().where('id', '=', accountId).executeTakeFirst()
		if (!row) throw new AccountError('account.not_found', `No platform account with id ${JSON.stringify(accountId)}.`)
		return row
	}

	/**
	 * 在交易裡先鎖住帳號那一列，再讀它。改帳號狀態的交易（重新產生連結、設定密碼、停用、恢復、改旗標）和
	 * 建立 session 的交易都從這裡開始，所以同一個帳號上的這些動作依序進行：PostgreSQL 用列鎖（一個不改值的
	 * UPDATE），SQLite 的 `BEGIN IMMEDIATE` 本來就讓寫入交易依序執行。
	 */
	async #lockedRow(trx: Kysely<PlatformSchema>, accountId: string): Promise<AccountRow> {
		await trx.updateTable('accounts').set(eb => ({ updated_at: eb.ref('updated_at') })).where('id', '=', accountId).execute()
		return this.#row(trx, accountId)
	}

	async listAccounts(): Promise<readonly AccountView[]> {
		const rows = await this.#db.selectFrom('accounts').selectAll().orderBy('created_at').orderBy('id').execute()
		return Promise.all(rows.map(row => this.#view(this.#db, row)))
	}

	async getAccount(accountId: string): Promise<AccountView> {
		return this.#view(this.#db, await this.#row(this.#db, accountId))
	}

	/** 依登入名稱找帳號（CLI 和專案成員的 HTTP 介面用）；找不到時丟出 `account.not_found`。 */
	async findByUsername(raw: string): Promise<AccountView> {
		const username = raw.trim().toLowerCase()
		const row = await this.#db.selectFrom('accounts').selectAll().where('username', '=', username).executeTakeFirst()
		if (!row) throw new AccountError('account.not_found', `No platform account named ${JSON.stringify(raw)}. List them with specdesk account list.`)
		return this.#view(this.#db, row)
	}

	/** 依 ID 找多個帳號；不存在的 ID 不會出現在結果裡。 */
	async accountsById(ids: readonly string[]): Promise<ReadonlyMap<string, AccountView>> {
		if (ids.length === 0) return new Map()
		const rows = await this.#db.selectFrom('accounts').selectAll().where('id', 'in', [...new Set(ids)]).execute()
		return new Map(await Promise.all(rows.map(async row => [row.id, await this.#view(this.#db, row)] as const)))
	}

	async #transaction<T>(run: (trx: Transaction<PlatformSchema>) => Promise<T>): Promise<T> {
		return this.#db.transaction().execute(run)
	}

	async #insertSetupLink(trx: Kysely<PlatformSchema>, accountId: string, hours: number, now: number): Promise<IssuedSetupLink> {
		const token = generateSetupToken()
		const expiresAt = now + hours * HOUR_MS
		await trx.insertInto('account_setup_links').values({ id: generateUuidV7(), account_id: accountId, token_hash: hashSecret(token), created_at: now, expires_at: expiresAt, used_at: null, revoked_at: null }).execute()
		return { token, expiresAt: iso(expiresAt)! }
	}

	async #revokeSessions(trx: Kysely<PlatformSchema>, accountId: string, now: number): Promise<number> {
		const result = await trx.updateTable('account_sessions').set({ revoked_at: now }).where('account_id', '=', accountId).where('revoked_at', 'is', null).executeTakeFirst()
		return Number(result.numUpdatedRows)
	}

	async #revokeOpenLinks(trx: Kysely<PlatformSchema>, accountId: string, now: number): Promise<number> {
		const result = await trx.updateTable('account_setup_links').set({ revoked_at: now }).where('account_id', '=', accountId).where('used_at', 'is', null).where('revoked_at', 'is', null).executeTakeFirst()
		return Number(result.numUpdatedRows)
	}

	#forgetSessions(accountId: string): void {
		for (const [id, touched] of [...this.#touched]) if (touched.accountId === accountId) this.#touched.delete(id)
	}

	/**
	 * 建立帳號，同時產生第一個設定連結。`admin` 時是平台管理員（第一位平台管理員由 CLI 建立，D117）。
	 */
	async createAccount(input: Readonly<{ username: string; displayName?: string; email?: string | null; admin?: boolean; setupLinkHours?: number }>, actor: AuditActor): Promise<Readonly<{ account: AccountView; setupLink: IssuedSetupLink }>> {
		const username = normalizeUsername(input.username)
		const email = normalizeEmail(input.email)
		const displayName = normalizeDisplayName(input.displayName, username)
		const hours = setupLinkHours(input.setupLinkHours)
		const admin = input.admin === true
		try {
			return await this.#transaction(async (trx) => {
				await this.#assertUnique(trx, { username, email })
				const now = this.#now()
				const id = generateUuidV7()
				await trx.insertInto('accounts').values({ id, username, display_name: displayName, email, is_admin: admin ? 1 : 0, deactivated_at: null, credentials_revoked_at: null, created_at: now, updated_at: now }).execute()
				const setupLink = await this.#insertSetupLink(trx, id, hours, now)
				await recordAudit(trx, { actor, action: 'account.created', target: { kind: 'account', id }, details: { username, admin, setupLinkExpiresAt: setupLink.expiresAt } }, now)
				return { account: await this.#view(trx, await this.#row(trx, id)), setupLink }
			})
		}
		catch (error) {
			if (isUniqueViolation(error)) await this.#assertUnique(this.#db, { username, email })
			throw error
		}
	}

	async #assertUnique(executor: Kysely<PlatformSchema>, values: Readonly<{ username?: string; email?: string | null }>, exceptId?: string): Promise<void> {
		if (values.username !== undefined) {
			const taken = await executor.selectFrom('accounts').select('id').where('username', '=', values.username).executeTakeFirst()
			if (taken && taken.id !== exceptId) throw new AccountError('account.username_taken', `The username ${JSON.stringify(values.username)} is already used by another account.`)
		}
		if (values.email) {
			const taken = await executor.selectFrom('accounts').select('id').where('email', '=', values.email).executeTakeFirst()
			if (taken && taken.id !== exceptId) throw new AccountError('account.email_taken', `The email ${JSON.stringify(values.email)} is already used by another account.`)
		}
	}

	/**
	 * 重新產生設定連結（管理員的「重設密碼」，29 §3、D187）：舊連結、目前的密碼和既有的 session 一起作廢，
	 * 記進 audit log。停用中的帳號要先恢復。
	 */
	async regenerateSetupLink(accountId: string, actor: AuditActor, options: Readonly<{ setupLinkHours?: number }> = {}): Promise<Readonly<{ account: AccountView; setupLink: IssuedSetupLink; revokedSessions: number }>> {
		const hours = setupLinkHours(options.setupLinkHours)
		const outcome = await this.#transaction(async (trx) => {
			const row = await this.#lockedRow(trx, accountId)
			if (row.deactivated_at !== null) throw new AccountError('account.deactivated', `The account ${row.username} is deactivated; restore it before giving it a new setup link.`)
			const now = this.#now()
			const revokedLinks = await this.#revokeOpenLinks(trx, accountId, now)
			const password = await trx.deleteFrom('account_passwords').where('account_id', '=', accountId).executeTakeFirst()
			const revokedSessions = await this.#revokeSessions(trx, accountId, now)
			const setupLink = await this.#insertSetupLink(trx, accountId, hours, now)
			await recordAudit(trx, {
				actor,
				action: 'account.setup_link_regenerated',
				target: { kind: 'account', id: accountId },
				details: { username: row.username, revokedSessions, revokedSetupLinks: revokedLinks, passwordCleared: Number(password.numDeletedRows) > 0, setupLinkExpiresAt: setupLink.expiresAt },
			}, now)
			return { account: await this.#view(trx, row), setupLink, revokedSessions }
		})
		this.#forgetSessions(accountId)
		this.#emit({ accountId, kind: 'sessions_revoked' })
		return outcome
	}

	async #findLink(executor: Kysely<PlatformSchema>, token: string) {
		if (typeof token !== 'string' || !SETUP_TOKEN_PATTERN.test(token)) return undefined
		return executor.selectFrom('account_setup_links').selectAll().where('token_hash', '=', hashSecret(token)).executeTakeFirst()
	}

	#linkFailure(link: { used_at: number | null; revoked_at: number | null; expires_at: number } | undefined, now: number): AccountError | undefined {
		if (!link || link.revoked_at !== null) return new AccountError('account.setup_link_invalid', 'This setup link is not valid: it was mistyped or replaced by a newer one. Ask a platform administrator for a new link.')
		if (link.used_at !== null) return new AccountError('account.setup_link_used', 'This setup link was already used. Sign in with your password, or ask a platform administrator for a new link.')
		if (Number(link.expires_at) <= now) return new AccountError('account.setup_link_expired', 'This setup link has expired. Ask a platform administrator for a new link.')
		return undefined
	}

	#setupLimitKeys(clientAddress: string): string[] {
		return [`setup-ip:${rateLimitAddressKey(clientAddress)}`]
	}

	/**
	 * 設定連結的頻率限制，和登入一樣先記再驗：開始時（第一次 `await` 之前）就先記成一次失敗，結果不是
	 * 「連結無效」（打錯或已被取代）時撤回。所以同時送出很多猜測也不會超過上限。
	 */
	async #withSetupLimit<T>(clientAddress: string, run: () => Promise<T>): Promise<T> {
		const attempt = this.#limiter.attempt(this.#setupLimitKeys(clientAddress))
		if (attempt.blocked !== undefined) throw new AccountError('auth.rate_limited', `Too many invalid setup links from this address. Try again in ${attempt.blocked} seconds.`, { retryAfterSeconds: attempt.blocked })
		let invalid = false
		try {
			return await run()
		}
		catch (error) {
			invalid = error instanceof AccountError && error.code === 'account.setup_link_invalid'
			throw error
		}
		finally {
			attempt.settle(invalid)
		}
	}

	/** 設定密碼的頁面先看一下連結：帳號名稱、顯示名稱、到期時間和密碼最短長度。 */
	async inspectSetupLink(token: string, meta: Readonly<{ clientAddress: string }>): Promise<Readonly<{ username: string; displayName: string; expiresAt: string; passwordMinLength: number }>> {
		return this.#withSetupLimit(meta.clientAddress, async () => {
			const now = this.#now()
			const link = await this.#findLink(this.#db, token)
			const failure = this.#linkFailure(link, now)
			if (failure) throw failure
			const row = await this.#row(this.#db, link!.account_id)
			if (row.deactivated_at !== null) throw new AccountError('account.deactivated', 'This account is deactivated. Ask a platform administrator.')
			return { username: row.username, displayName: row.display_name, expiresAt: iso(link!.expires_at)!, passwordMinLength: this.#policy.passwordMinLength }
		})
	}

	#checkPassword(password: unknown): string {
		if (typeof password !== 'string') throw new AccountError('account.password_too_short', `A password needs at least ${this.#policy.passwordMinLength} characters.`)
		const length = passwordLength(password)
		if (length < this.#policy.passwordMinLength) throw new AccountError('account.password_too_short', `A password needs at least ${this.#policy.passwordMinLength} characters.`)
		if (length > PASSWORD_MAX_LENGTH) throw new AccountError('account.password_too_long', `A password has at most ${PASSWORD_MAX_LENGTH} characters.`)
		return password
	}

	/**
	 * 用設定連結設定密碼。連結只能用一次；同時作廢這個帳號既有的 session。密碼太短時連結不會被用掉。
	 */
	async setPasswordWithLink(token: string, password: unknown, meta: Readonly<{ clientAddress: string }>): Promise<AccountView> {
		return this.#withSetupLimit(meta.clientAddress, () => this.#setPasswordWithLink(token, password))
	}

	async #setPasswordWithLink(token: string, password: unknown): Promise<AccountView> {
		const checked = this.#checkPassword(password)
		const preview = this.#linkFailure(await this.#findLink(this.#db, token), this.#now())
		if (preview) throw preview
		const passwordHash = await this.#passwords.hash(checked).catch((error: unknown) => { throw busyOr(error) })
		const outcome = await this.#transaction(async (trx) => {
			const now = this.#now()
			const link = await this.#findLink(trx, token)
			const failure = this.#linkFailure(link, now)
			if (failure) throw failure
			const row = await this.#lockedRow(trx, link!.account_id)
			if (row.deactivated_at !== null) throw new AccountError('account.deactivated', 'This account is deactivated. Ask a platform administrator.')
			// 同時有兩個請求用同一個連結時，只有一個能把它標成已使用。
			const used = await trx.updateTable('account_setup_links').set({ used_at: now })
				.where('id', '=', link!.id).where('used_at', 'is', null).where('revoked_at', 'is', null).executeTakeFirst()
			if (Number(used.numUpdatedRows) !== 1) throw new AccountError('account.setup_link_used', 'This setup link was already used. Sign in with your password, or ask a platform administrator for a new link.')
			await trx.deleteFrom('account_passwords').where('account_id', '=', row.id).execute()
			await trx.insertInto('account_passwords').values({ account_id: row.id, password_hash: passwordHash, set_at: now }).execute()
			const revokedSessions = await this.#revokeSessions(trx, row.id, now)
			await recordAudit(trx, { actor: { kind: 'anonymous' }, action: 'account.password_set', target: { kind: 'account', id: row.id }, details: { username: row.username, via: 'setup_link', revokedSessions } }, now)
			return { view: await this.#view(trx, row), accountId: row.id }
		})
		this.#forgetSessions(outcome.accountId)
		this.#emit({ accountId: outcome.accountId, kind: 'sessions_revoked' })
		return outcome.view
	}

	// ---- 第一位平台管理員（D433）----

	async #hasAccounts(executor: Kysely<PlatformSchema>): Promise<boolean> {
		return (await executor.selectFrom('accounts').select('id').limit(1).executeTakeFirst()) !== undefined
	}

	#platformInitialized(): AccountError {
		this.#firstAdmin = undefined
		this.#firstAdminClosed = true
		return new AccountError('account.platform_initialized', 'This platform already has accounts, so the link for the first platform administrator no longer works. Sign in, or ask a platform administrator.')
	}

	#firstAdminFailure(token: unknown, now: number): AccountError | undefined {
		const link = this.#firstAdmin
		if (!link || typeof token !== 'string' || !SETUP_TOKEN_PATTERN.test(token) || !secretMatchesHash(token, link.tokenHash))
			return new AccountError('account.setup_link_invalid', 'This link is not valid: it was mistyped, or the server restarted or printed a newer link in its log. Open the newest link from the server log.')
		if (link.expiresAt <= now) return new AccountError('account.setup_link_expired', 'This link has expired. The server prints a new one in its log while the platform has no accounts.')
		return undefined
	}

	/**
	 * 平台還沒有任何帳號時，產生建立第一位平台管理員的一次性連結（29 §2，D433），取代這個程序先前產生的連結；已經有帳號時
	 * 回傳 undefined。「沒有任何帳號」包括停用的帳號和一般帳號：帳號不會被刪除，所以建立過一次之後就不會再產生；停用或拿掉
	 * 最後一位平台管理員之後照 D195 由 CLI 補救。
	 */
	async issueFirstAdminLink(options: Readonly<{ hours?: number }> = {}): Promise<IssuedSetupLink | undefined> {
		const hours = setupLinkHours(options.hours)
		if (this.#firstAdminClosed) return undefined
		const hasAccounts = await this.#hasAccounts(this.#db)
		// 檢查帳號的期間，這個程序可能剛用連結建立好管理員。
		if (hasAccounts || this.#firstAdminClosed) {
			this.#firstAdmin = undefined
			this.#firstAdminClosed = true
			return undefined
		}
		const token = generateSetupToken()
		const expiresAt = this.#now() + hours * HOUR_MS
		this.#firstAdmin = { tokenHash: hashSecret(token), expiresAt }
		return { token, expiresAt: iso(expiresAt)! }
	}

	/** 建立第一位平台管理員的頁面先看一下連結：到期時間和密碼最短長度。 */
	async inspectFirstAdminLink(token: string, meta: Readonly<{ clientAddress: string }>): Promise<Readonly<{ expiresAt: string; passwordMinLength: number }>> {
		return this.#withSetupLimit(meta.clientAddress, async () => {
			if (await this.#hasAccounts(this.#db)) throw this.#platformInitialized()
			const failure = this.#firstAdminFailure(token, this.#now())
			if (failure) throw failure
			return { expiresAt: iso(this.#firstAdmin!.expiresAt)!, passwordMinLength: this.#policy.passwordMinLength }
		})
	}

	/**
	 * 用建立第一位平台管理員的連結建立帳號：平台管理員，密碼由拿著連結的人設定（D433）。平台在同一個交易裡確認還沒有任何帳號，
	 * 所以同時送出的兩個請求、或 CLI 同時建立的帳號，只有一個成立：SQLite 的 `BEGIN IMMEDIATE` 讓寫入交易依序執行，PostgreSQL
	 * 鎖住 `accounts` 表（和插入帳號的交易互斥）。成功後連結作廢。欄位不合法或密碼太短時連結不會被用掉。
	 */
	async createFirstAdmin(token: string, input: Readonly<{ username: string; displayName?: string; email?: string | null; password: unknown }>, meta: Readonly<{ clientAddress: string }>): Promise<AccountView> {
		return this.#withSetupLimit(meta.clientAddress, () => this.#createFirstAdmin(token, input))
	}

	async #createFirstAdmin(token: string, input: Readonly<{ username: string; displayName?: string; email?: string | null; password: unknown }>): Promise<AccountView> {
		if (await this.#hasAccounts(this.#db)) throw this.#platformInitialized()
		const preview = this.#firstAdminFailure(token, this.#now())
		if (preview) throw preview
		const username = normalizeUsername(input.username)
		const email = normalizeEmail(input.email)
		const displayName = normalizeDisplayName(input.displayName, username)
		const checked = this.#checkPassword(input.password)
		const passwordHash = await this.#passwords.hash(checked).catch((error: unknown) => { throw busyOr(error) })
		const view = await this.#transaction(async (trx) => {
			if (trx.getExecutor().adapter instanceof PostgresAdapter) await sql`lock table accounts in share row exclusive mode`.execute(trx)
			if (await this.#hasAccounts(trx)) throw this.#platformInitialized()
			const now = this.#now()
			const failure = this.#firstAdminFailure(token, now)
			if (failure) throw failure
			const id = generateUuidV7()
			await trx.insertInto('accounts').values({ id, username, display_name: displayName, email, is_admin: 1, deactivated_at: null, credentials_revoked_at: null, created_at: now, updated_at: now }).execute()
			await trx.insertInto('account_passwords').values({ account_id: id, password_hash: passwordHash, set_at: now }).execute()
			await recordAudit(trx, { actor: { kind: 'anonymous' }, action: 'account.created', target: { kind: 'account', id }, details: { username, admin: true, via: 'first_admin_link' } }, now)
			return this.#view(trx, await this.#row(trx, id))
		})
		this.#firstAdmin = undefined
		this.#firstAdminClosed = true
		return view
	}

	/** 停用帳號（只是旗標）：session 和還沒用的設定連結一起作廢。已經停用時什麼都不做。 */
	async deactivate(accountId: string, actor: AuditActor): Promise<Readonly<{ account: AccountView; changed: boolean; revokedSessions: number }>> {
		const outcome = await this.#transaction(async (trx) => {
			const row = await this.#lockedRow(trx, accountId)
			if (row.deactivated_at !== null) return { account: await this.#view(trx, row), changed: false, revokedSessions: 0 }
			const now = this.#now()
			await trx.updateTable('accounts').set({ deactivated_at: now, credentials_revoked_at: now, updated_at: now }).where('id', '=', accountId).execute()
			const revokedSessions = await this.#revokeSessions(trx, accountId, now)
			const revokedLinks = await this.#revokeOpenLinks(trx, accountId, now)
			// 成員關係在每個專案失效（29 §2），記進各專案的操作紀錄；先鎖專案、再撤銷 token（`operation-log.ts`）。
			await recordMembershipActivity(trx, { accountId, username: row.username, active: false, actor, now })
			// 這個人在所有專案的 token 一併撤銷，恢復後也不會回來（29 §2、P0-07）；每個 token 記在它的專案。
			const revokedTokens = await revokeTokens(trx, { accountId }, { actor, reason: 'account_deactivated', now })
			await recordAudit(trx, { actor, action: 'account.deactivated', target: { kind: 'account', id: accountId }, details: { username: row.username, revokedSessions, revokedSetupLinks: revokedLinks, revokedTokens: revokedTokens.length } }, now)
			return { account: await this.#view(trx, await this.#row(trx, accountId)), changed: true, revokedSessions }
		})
		if (outcome.changed) {
			this.#forgetSessions(accountId)
			this.#emit({ accountId, kind: 'deactivated' })
		}
		return outcome
	}

	/** 恢復帳號。session 和設定連結不會回來；需要的話另外產生新的連結。 */
	async restore(accountId: string, actor: AuditActor): Promise<Readonly<{ account: AccountView; changed: boolean }>> {
		const outcome = await this.#transaction(async (trx) => {
			const row = await this.#lockedRow(trx, accountId)
			if (row.deactivated_at === null) return { account: await this.#view(trx, row), changed: false }
			const now = this.#now()
			await trx.updateTable('accounts').set({ deactivated_at: null, updated_at: now }).where('id', '=', accountId).execute()
			// 成員關係回來（29 §2），記進各專案的操作紀錄。
			await recordMembershipActivity(trx, { accountId, username: row.username, active: true, actor, now })
			await recordAudit(trx, { actor, action: 'account.restored', target: { kind: 'account', id: accountId }, details: { username: row.username } }, now)
			return { account: await this.#view(trx, await this.#row(trx, accountId)), changed: true }
		})
		if (outcome.changed) this.#emit({ accountId, kind: 'restored' })
		return outcome
	}

	/** 給予或拿掉平台管理員。沒有改變時不記 audit log。 */
	async setAdmin(accountId: string, admin: boolean, actor: AuditActor): Promise<Readonly<{ account: AccountView; changed: boolean }>> {
		const outcome = await this.#transaction(async (trx) => {
			const row = await this.#lockedRow(trx, accountId)
			if ((Number(row.is_admin) === 1) === admin) return { account: await this.#view(trx, row), changed: false }
			const now = this.#now()
			await trx.updateTable('accounts').set({ is_admin: admin ? 1 : 0, updated_at: now }).where('id', '=', accountId).execute()
			await recordAudit(trx, { actor, action: admin ? 'account.admin_granted' : 'account.admin_revoked', target: { kind: 'account', id: accountId }, details: { username: row.username } }, now)
			return { account: await this.#view(trx, await this.#row(trx, accountId)), changed: true }
		})
		if (outcome.changed) this.#emit({ accountId, kind: 'admin_changed' })
		return outcome
	}

	/** 改顯示名稱或 email（`null` 清掉 email）。 */
	async updateProfile(accountId: string, changes: Readonly<{ displayName?: string; email?: string | null }>, actor: AuditActor): Promise<Readonly<{ account: AccountView; changed: boolean }>> {
		const email = changes.email === undefined ? undefined : normalizeEmail(changes.email)
		try {
			const outcome = await this.#transaction(async (trx) => {
				const row = await this.#lockedRow(trx, accountId)
				const displayName = changes.displayName === undefined ? row.display_name : normalizeDisplayName(changes.displayName, row.username)
				const fields: string[] = []
				if (displayName !== row.display_name) fields.push('displayName')
				if (email !== undefined && email !== row.email) fields.push('email')
				if (fields.length === 0) return { account: await this.#view(trx, row), changed: false }
				if (email !== undefined) await this.#assertUnique(trx, { email }, accountId)
				const now = this.#now()
				await trx.updateTable('accounts').set({ display_name: displayName, ...(email !== undefined ? { email } : {}), updated_at: now }).where('id', '=', accountId).execute()
				await recordAudit(trx, { actor, action: 'account.updated', target: { kind: 'account', id: accountId }, details: { username: row.username, fields } }, now)
				return { account: await this.#view(trx, await this.#row(trx, accountId)), changed: true }
			})
			if (outcome.changed) this.#emit({ accountId, kind: 'updated' })
			return outcome
		}
		catch (error) {
			if (isUniqueViolation(error) && email) await this.#assertUnique(this.#db, { email }, accountId)
			throw error
		}
	}

	/** 平台的 audit log，新的在前（{@link auditLog} 的第一頁）。 */
	audit(options: Readonly<{ limit?: number; targetId?: string }> = {}): Promise<readonly AuditEvent[]> {
		return listAudit(this.#db, options)
	}

	/**
	 * 平台層級的 audit log（29 §2、§3、§7；事件見 `audit.ts`），新的在前，可以篩選和分頁。只列平台層級的紀錄，不列任何
	 * 專案的操作紀錄（平台管理員不會自動看到專案內容，29 §2），也不給 token 的名稱。誰能讀由呼叫端判斷（HTTP 只給啟用中
	 * 的平台管理員，CLI 給主機上的操作者）。
	 */
	auditLog(query: Omit<AuditQuery, 'scope' | 'includeTokenNames'> = {}): Promise<AuditPage> {
		return queryAudit(this.#db, { ...query, scope: 'platform' })
	}

	// ---- 登入 ----

	/** 本機帳號密碼提供者：帳號名稱或 email 加密碼。 */
	#localProvider(): CredentialsProvider {
		return {
			id: 'local',
			kind: 'credentials',
			authenticate: async ({ identifier, password }): Promise<ProviderOutcome> => {
				const key = identifier.trim().toLowerCase()
				const row = key === '' ? undefined : await this.#db.selectFrom('accounts')
					.leftJoin('account_passwords', 'account_passwords.account_id', 'accounts.id')
					.select(['accounts.id', 'accounts.deactivated_at', 'account_passwords.password_hash'])
					.where(key.includes('@') ? 'accounts.email' : 'accounts.username', '=', key)
					.executeTakeFirst()
				// 帳號不存在、停用或沒有密碼：一樣跑一次同樣成本的驗證，不讓回應時間透露是哪一種情況。
				if (!row || row.deactivated_at !== null || !row.password_hash) {
					await this.#passwords.verifyDummy(password)
					return { ok: false }
				}
				const verification = await this.#passwords.verify(password, row.password_hash)
				if (!verification.ok) return { ok: false }
				let credential = row.password_hash
				if (verification.needsRehash) {
					// 參數換過了：用目前的參數重新雜湊。失敗不影響這次登入。
					await this.#passwords.hash(password)
						.then(async (hash) => {
							const updated = await this.#db.updateTable('account_passwords').set({ password_hash: hash }).where('account_id', '=', row.id).where('password_hash', '=', credential).executeTakeFirst()
							if (Number(updated.numUpdatedRows) === 1) credential = hash
						})
						.catch((error: unknown) => diagnostics.warn(`specdesk: could not rehash a password with the current parameters: ${error instanceof Error ? error.message : String(error)}`))
				}
				return { ok: true, identity: { type: 'account', accountId: row.id, credential } }
			},
		}
	}

	/** 外部身分對應到的帳號（之後的 OIDC、LDAP 提供者用）。 */
	async #accountForIdentity(provider: string, subject: string): Promise<string | undefined> {
		const row = await this.#db.selectFrom('account_identities').select('account_id').where('provider', '=', provider).where('subject', '=', subject).executeTakeFirst()
		return row?.account_id
	}

	/** 輸入的帳號名稱或 email 對到的帳號 ID（頻率限制的帳號 key 用）；對不到時回傳 undefined。 */
	async #accountIdForIdentifier(identifier: string): Promise<string | undefined> {
		if (identifier === '') return undefined
		const row = await this.#db.selectFrom('accounts').select('id').where(identifier.includes('@') ? 'email' : 'username', '=', identifier).executeTakeFirst()
		return row?.id
	}

	/**
	 * 用輸入帳號密碼的提供者登入，成功時建立 session。失敗一律是 `auth.invalid_credentials`，不區分帳號不存在、
	 * 停用、沒有密碼或密碼錯誤。
	 *
	 * 頻率限制見 `rate-limit.ts`：連線來源（IPv6 以 /64 為單位）和帳號各算一份。帳號那一份在輸入對得到帳號時用
	 * 帳號 ID，所以用帳號名稱和 email 輪流猜也算同一份；對不到時用正規化後的輸入。每次嘗試在驗證密碼之前就先記成
	 * 失敗，驗證成功才撤回，同時送出的請求也不會超過上限。
	 */
	async signIn(input: Readonly<{ provider?: string; identifier: string; password: string }>, meta: Readonly<{ clientAddress: string; origin: string; userAgent?: string }>): Promise<SignInResult> {
		const providerId = input.provider ?? 'local'
		const provider = this.#providers.get(providerId)
		if (!provider || provider.kind !== 'credentials') throw new AccountError('auth.provider_unavailable', `The sign-in provider ${JSON.stringify(providerId)} is not enabled for username and password sign-in.`)
		const identifier = input.identifier.trim().toLowerCase()
		const resolved = await this.#accountIdForIdentifier(identifier)
		const accountKey = resolved === undefined ? `id:${providerId}:${identifier}` : `account:${resolved}`
		// 從這裡到 attempt() 之間沒有 await：檢查和先記失敗是同一步。
		const attempt = this.#limiter.attempt([`ip:${rateLimitAddressKey(meta.clientAddress)}`, accountKey])
		if (attempt.blocked !== undefined) throw new AccountError('auth.rate_limited', `Too many failed sign-in attempts. Try again in ${attempt.blocked} seconds.`, { retryAfterSeconds: attempt.blocked })
		let failed = true
		try {
			const outcome = await provider.authenticate({ identifier: input.identifier, password: input.password }).catch((error: unknown) => {
				// 排隊的密碼驗證滿了：這次沒有驗證，不算失敗。
				if (error instanceof Argon2BusyError) failed = false
				throw busyOr(error)
			})
			const accountId = outcome.ok
				? outcome.identity.type === 'account' ? outcome.identity.accountId : await this.#accountForIdentity(outcome.identity.provider, outcome.identity.subject)
				: undefined
			const credential = outcome.ok && outcome.identity.type === 'account' ? outcome.identity.credential : undefined
			const session = accountId === undefined ? undefined : await this.#createSession(accountId, credential, providerId, meta)
			if (!session) throw new AccountError('auth.invalid_credentials', 'The username or password is incorrect.')
			failed = false
			this.#limiter.clear(accountKey)
			return session
		}
		finally {
			attempt.settle(failed)
		}
	}

	/**
	 * 在一個交易裡建立 session：先鎖住帳號那一列（和重新產生連結、設定密碼、停用互斥），確認帳號仍然啟用，而且
	 * 提供者驗證時用的憑證（本機密碼的雜湊）沒有在驗證期間被換掉或清掉。任何一項不符時回傳 undefined。
	 */
	async #createSession(accountId: string, credential: string | undefined, providerId: string, meta: Readonly<{ origin: string; userAgent?: string }>): Promise<SignInResult | undefined> {
		const now = this.#now()
		const sessionId = generateUuidV7()
		const expiresAt = now + SESSION_ABSOLUTE_MS
		const cookie = issueSessionCookie(this.#signer, sessionId, expiresAt)
		const origin = meta.origin
		const row = await this.#transaction(async (trx) => {
			const current = await this.#lockedRow(trx, accountId).catch((error: unknown) => {
				if (error instanceof AccountError && error.code === 'account.not_found') return undefined
				throw error
			})
			if (!current || current.deactivated_at !== null) return undefined
			if (credential !== undefined) {
				const stored = await trx.selectFrom('account_passwords').select('password_hash').where('account_id', '=', accountId).executeTakeFirst()
				if (stored?.password_hash !== credential) return undefined
			}
			await trx.insertInto('account_sessions').values({
				id: sessionId,
				account_id: accountId,
				secret_hash: cookie.secretHash,
				provider: providerId,
				origin,
				user_agent: (meta.userAgent ?? '').slice(0, 200),
				created_at: now,
				last_seen_at: now,
				expires_at: expiresAt,
				revoked_at: null,
			}).execute()
			return current
		})
		if (!row) return undefined
		return {
			account: await this.#view(this.#db, row),
			session: { id: sessionId, provider: providerId, origin, createdAt: iso(now)!, expiresAt: iso(expiresAt)! },
			cookieValue: cookie.value,
			maxAgeSeconds: SESSION_MAX_AGE_SECONDS,
		}
	}

	/**
	 * 驗證 session cookie：簽章（只認目前的金鑰）、cookie 裡的到期時間、資料庫裡的狀態（作廢、到期、閒置）、
	 * 帳號是否停用，以及 origin。
	 */
	async authenticateSession(cookieValue: string | undefined, request: SessionOrigin | undefined): Promise<SessionAuthentication> {
		const parsed = parseSessionCookie(this.#signer, cookieValue)
		if (!parsed) return { ok: false, reason: 'malformed' }
		const now = this.#now()
		if (parsed.expiresAtMs <= now) return { ok: false, reason: 'expired' }
		const row = await this.#db.selectFrom('account_sessions')
			.innerJoin('accounts', 'accounts.id', 'account_sessions.account_id')
			.select(['account_sessions.id as session_id', 'account_sessions.secret_hash', 'account_sessions.provider', 'account_sessions.origin', 'account_sessions.created_at as session_created_at', 'account_sessions.last_seen_at', 'account_sessions.expires_at', 'account_sessions.revoked_at', 'accounts.id', 'accounts.username', 'accounts.display_name', 'accounts.email', 'accounts.is_admin', 'accounts.deactivated_at', 'accounts.created_at', 'accounts.updated_at'])
			.where(SESSION_ID_COLUMN, '=', parsed.sessionId)
			.executeTakeFirst()
		if (!row || !secretMatchesHash(parsed.secret, row.secret_hash)) return { ok: false, reason: 'malformed' }
		const lastSeen = Math.max(Number(row.last_seen_at), this.#touched.get(row.session_id)?.at ?? 0)
		const failure = row.revoked_at !== null ? 'revoked'
			: Number(row.expires_at) <= now || lastSeen + SESSION_IDLE_MS <= now ? 'expired'
				: row.deactivated_at !== null ? 'deactivated'
					: undefined
		if (failure) {
			this.#touched.delete(row.session_id)
			return { ok: false, reason: failure }
		}
		// 不是這個 origin 的 session：不算猜測，也不清掉 cookie（它在自己的 origin 還有效）。
		if (!request || !sessionServesOrigin(row.origin, request)) return { ok: false, reason: 'other_origin' }
		this.#touch(row.session_id, row.id, now, Number(row.last_seen_at))
		return {
			ok: true,
			account: await this.#view(this.#db, row),
			session: { id: row.session_id, provider: row.provider, origin: row.origin, createdAt: iso(row.session_created_at)!, expiresAt: iso(row.expires_at)! },
		}
	}

	#touch(sessionId: string, accountId: string, now: number, stored: number): void {
		// 和上一次「寫入」比，不是和上一次請求比：每 50 秒一次請求的 session，資料庫的時間也要每分鐘前進（PR #44 的 review）。
		const written = Math.max(stored, this.#touched.get(sessionId)?.written ?? 0)
		const write = now - written >= SESSION_TOUCH_MS
		// 先拿掉再放回去，Map 的順序就是最近使用的順序；超過上限時擠掉最久沒用的。
		this.#touched.delete(sessionId)
		this.#touched.set(sessionId, { accountId, at: now, written: write ? now : written })
		while (this.#touched.size > this.#touchedMax) this.#touched.delete(this.#touched.keys().next().value!)
		if (!write) return
		void this.#db.updateTable('account_sessions').set({ last_seen_at: now }).where('id', '=', sessionId).where('last_seen_at', '<', now).execute()
			.catch((error: unknown) => diagnostics.warn(`specdesk: could not record session activity: ${error instanceof Error ? error.message : String(error)}`))
	}

	/** 登出：作廢這個 session。 */
	async signOut(sessionId: string): Promise<void> {
		const row = await this.#db.selectFrom('account_sessions').select('account_id').where('id', '=', sessionId).executeTakeFirst()
		await this.#db.updateTable('account_sessions').set({ revoked_at: this.#now() }).where('id', '=', sessionId).where('revoked_at', 'is', null).execute()
		this.#touched.delete(sessionId)
		if (row) this.#emit({ accountId: row.account_id, kind: 'sessions_revoked' })
	}

	/** 這個帳號是不是啟用中的平台管理員（每次都讀資料庫，不用快取）。 */
	async isActiveAdmin(accountId: string): Promise<boolean> {
		const row = await this.#db.selectFrom('accounts').select(['is_admin', 'deactivated_at']).where('id', '=', accountId).executeTakeFirst()
		return row !== undefined && Number(row.is_admin) === 1 && row.deactivated_at === null
	}

	/** 這個帳號目前是否啟用。不存在的帳號回傳 false。 */
	async isActive(accountId: string): Promise<boolean> {
		const row = await this.#db.selectFrom('accounts').select('deactivated_at').where('id', '=', accountId).executeTakeFirst()
		return row !== undefined && row.deactivated_at === null
	}

	/**
	 * 帳號的憑證狀態（P0-05 的名冊 token 用過；P0-07 的專案 token 直接在查詢裡讀同樣的欄位，見 `credentialSurvives`）：是否啟用，以及最近一次停用的時間（這個時間以前發出的
	 * 憑證一律失效，恢復後也不會回來）。不存在的帳號不會出現在結果裡。
	 */
	async credentialStates(accountIds: readonly string[]): Promise<ReadonlyMap<string, AccountCredentialState>> {
		if (accountIds.length === 0) return new Map()
		const rows = await this.#db.selectFrom('accounts').select(['id', 'deactivated_at', 'credentials_revoked_at']).where('id', 'in', [...new Set(accountIds)]).execute()
		return new Map(rows.map(row => [row.id, { active: row.deactivated_at === null, credentialsRevokedAt: row.credentials_revoked_at === null ? null : Number(row.credentials_revoked_at) }]))
	}
}

/** {@link AccountService.credentialStates} 的一項。 */
export type AccountCredentialState = Readonly<{ active: boolean; credentialsRevokedAt: number | null }>

/** 帳號的憑證狀態下，`issuedAt`（毫秒）發出的憑證是否還有效：帳號要啟用，而且憑證是最近一次停用之後才發的。 */
export function credentialSurvives(state: AccountCredentialState | undefined, issuedAt: number): boolean {
	return state !== undefined && state.active && (state.credentialsRevokedAt === null || issuedAt > state.credentialsRevokedAt)
}
