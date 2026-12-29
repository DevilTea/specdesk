import { createHash } from 'node:crypto'

import type { Kysely } from 'kysely'

import { recordAudit, type AuditActor } from '../accounts/audit'
import { isUniqueViolation } from '../accounts/service'
import type { PlatformSchema, ProjectGitCredentialsTable, ProjectRepositoriesTable } from '../database/schema'
import type { GitCredentialMaterial } from '../git/isolated-git'
import { parseRemoteUrl, type ParsedRemote } from '../git/remote-url'
import { lockLiveProject } from '../projects/operation-log'
import { CredentialDecryptionError, type CredentialCipher } from '../secret-key'

/**
 * 專案 G0 的資料（23 §2、§7，29 §7；P0-09）：綁定的 repo 和加密的 Git 認證，存在平台資料庫（D120）。這裡只管
 * 資料庫；權限、狀態和 git 操作在伺服器的 `src/server/projects/setup.ts`。
 *
 * - **綁定**（D136）：讀寫驗證通過時（`markVerified`）才寫入 `bound_key`（正規化遠端 URL 的 SHA-256，唯一索引），
 *   所以同一個 repo 不能同時被兩個未刪除的專案綁定；只填 URL 不佔住 repo（23 §2〔推得：D136〕），兩個設定中的專案
 *   同時驗證時，後到的被唯一索引擋下。封存中的專案那一列還在，仍然算綁定；專案刪除時刪掉那一列
 *   （`deleteProjectRepositoryRows`），之後可以重新綁定。用雜湊建索引，正規化的值再長，兩種資料庫的行為都一樣。
 * - **換遠端**：設定中的專案改了遠端 URL，已存的認證一併刪掉，綁定也解除（23 §2〔推得：D171〕）。
 * - **認證**：私鑰和 token 用 `SPECDESK_SECRET_KEY` 導出的子金鑰加密（`secret-key.ts`），context 是
 *   `project-git-credential:<專案 ID>:<種類>`。解密時發現是舊金鑰加密的（輪替後，D187），改用目前的金鑰重新加密存回；
 *   解不開（金鑰遺失，29 §4）時回報 `repository.credential_unreadable`，請專案管理者重新設定。
 * - 機密只在 {@link ProjectRepositoryStore.credentialMaterial} 解開，交給隔離的 git（`isolated-git.ts`）；檢視
 *   （{@link RepositoryView}）只有公鑰、指紋和到期日。
 */

export const CREDENTIAL_KINDS = Object.freeze(['ssh_generated', 'ssh_imported', 'https_token', 'none'] as const)
export type CredentialKind = typeof CREDENTIAL_KINDS[number]

export const BACKUP_REF_KINDS = Object.freeze(['ref', 'branch'] as const)
export type BackupRefKind = typeof BACKUP_REF_KINDS[number]

export type RepositoryErrorCode
	= | 'repository.not_configured'
		| 'repository.bound'
		| 'repository.invalid_remote'
		| 'repository.invalid_workspace_path'
		| 'repository.invalid_known_hosts'
		| 'repository.invalid_branch'
		| 'repository.invalid_credential'
		| 'repository.credential_mismatch'
		| 'repository.no_credential'
		| 'repository.credential_unreadable'
		| 'repository.locked'
		| 'repository.not_verified'
		| 'repository.read_failed'
		| 'repository.write_failed'
		| 'repository.empty'
		| 'repository.default_branch_unknown'
		| 'repository.workspace_unsupported'
		| 'repository.clone_failed'
		| 'repository.not_ssh'
		| 'repository.host_key_unavailable'
		| 'repository.host_key_mismatch'
		| 'repository.invalid_fetch_interval'
		| 'repository.invalid_change_set_backups'
		| 'repository.invalid_bot_identity'

export const REPOSITORY_ERROR_HTTP_STATUS: Readonly<Partial<Record<RepositoryErrorCode, number>>> = {
	'repository.not_configured': 409,
	'repository.bound': 409,
	'repository.no_credential': 409,
	'repository.credential_unreadable': 409,
	'repository.locked': 409,
	'repository.not_verified': 409,
	'repository.read_failed': 422,
	'repository.write_failed': 422,
	'repository.empty': 422,
	'repository.default_branch_unknown': 422,
	'repository.workspace_unsupported': 422,
	'repository.clone_failed': 502,
	'repository.host_key_unavailable': 502,
	'repository.host_key_mismatch': 422,
}

export class RepositoryError extends Error {
	readonly code: RepositoryErrorCode
	/** 連線失敗時的分類（`auth`、`host_key`、`not_found`、`network`、`rejected`、`push_denied`、`local`、`other`；`GitFailureClass`）。 */
	readonly failure: string | undefined
	/** 已經遮掉機密的 git 輸出（最後幾行）。 */
	readonly detail: string | undefined

	constructor(code: RepositoryErrorCode, message: string, options: Readonly<{ failure?: string; detail?: string }> = {}) {
		super(message)
		this.name = 'RepositoryError'
		this.code = code
		this.failure = options.failure
		this.detail = options.detail
	}
}

export const DEFAULT_WORKSPACE_PATH = '.specdesk'
const WORKSPACE_PATH_MAX_LENGTH = 200
const KNOWN_HOSTS_MAX_LENGTH = 64 * 1024
const BRANCH_MAX_LENGTH = 255
export const TOKEN_MAX_LENGTH = 4096
const USERNAME_MAX_LENGTH = 100

/** 定期 fetch 的預設間隔：5 分鐘（D204）。 */
export const DEFAULT_FETCH_INTERVAL_SECONDS = 300
/** 專案可以設定的 fetch 間隔：1 分鐘到 24 小時。 */
export const FETCH_INTERVAL_MIN_SECONDS = 60
export const FETCH_INTERVAL_MAX_SECONDS = 86_400

/** 專案的 fetch 間隔（秒，整數，1 分鐘到 24 小時）；null 表示用預設的 5 分鐘（D204）。 */
export function normalizeFetchInterval(raw: unknown): number | null {
	if (raw === null) return null
	if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < FETCH_INTERVAL_MIN_SECONDS || raw > FETCH_INTERVAL_MAX_SECONDS)
		throw new RepositoryError('repository.invalid_fetch_interval', `The fetch interval is a whole number of seconds from ${FETCH_INTERVAL_MIN_SECONDS} (1 minute) to ${FETCH_INTERVAL_MAX_SECONDS} (24 hours), or null for the default of ${DEFAULT_FETCH_INTERVAL_SECONDS} seconds.`)
	return raw
}

/** bot 的名稱最長幾個字元。 */
export const BOT_NAME_MAX_LENGTH = 100
/** bot 的 email 最長幾個字元。 */
export const BOT_EMAIL_MAX_LENGTH = 254

/**
 * bot 的 commit 身分（23 §2 第 4 點、D27、D128）：`{ name, email }`，null 改回服務內部的身分。名稱是一行、1–100 個字元，
 * 不能有 `<`、`>`；email 是 `本地部分@網域`，不能有空白、`<`、`>`，最多 254 個字元（Git 的 author 欄位放得下，也不會被讀成
 * 另一個欄位）。
 */
export function normalizeBotIdentity(raw: unknown): BotIdentity | null {
	if (raw === null) return null
	const invalid = () => new RepositoryError('repository.invalid_bot_identity', `The bot's commit identity is { name, email }: a one-line name of 1–${BOT_NAME_MAX_LENGTH} characters and an email address such as specdesk-bot@example.com, both without < or >; null uses the service's own identity.`)
	if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid()
	const { name, email, ...rest } = raw as Record<string, unknown>
	if (Object.keys(rest).length > 0 || typeof name !== 'string' || typeof email !== 'string') throw invalid()
	const trimmedName = name.trim()
	const trimmedEmail = email.trim()
	if (trimmedName === '' || trimmedName.length > BOT_NAME_MAX_LENGTH || /[\p{Cc}\p{Zl}\p{Zp}<>]/u.test(trimmedName)) throw invalid()
	if (trimmedEmail.length > BOT_EMAIL_MAX_LENGTH || !/^[^\s<>@\p{Cc}]+@[^\s<>@\p{Cc}]+$/u.test(trimmedEmail)) throw invalid()
	// git 寫 author 時會去掉頭尾的「雜訊」字元（空白、控制字元和 `.,:;<>"\'`），剩下空的就拒絕整個 commit（`empty ident name`）：
	// 設定時就擋下，不要等到每一次 merge 都失敗（D217）。
	if (stripGitIdentCrud(trimmedName) === '' || stripGitIdentCrud(trimmedEmail) === '') throw invalid()
	return Object.freeze({ name: trimmedName, email: trimmedEmail })
}

/** git 的 `strbuf_addstr_without_crud`：去掉頭尾 ASCII 32 以下的字元和 `.,:;<>"\'`。 */
function stripGitIdentCrud(value: string): string {
	const crud = (char: string | undefined) => char !== undefined && (char.charCodeAt(0) <= 32 || '.,:;<>"\\\''.includes(char))
	let start = 0
	let end = value.length
	while (start < end && crud(value[start])) start += 1
	while (end > start && crud(value[end - 1])) end -= 1
	return value.slice(start, end)
}

/**
 * Workspace 資料夾的路徑（D70、D89）：repo 裡的相對路徑，`/` 分隔；每一層不能是空的、`.`、`..` 或 `.git`，
 * 不能有 `\`、控制字元。Workspace 是 repo 裡的「一個資料夾」（D70），所以不能是 repo 的根目錄。
 */
export function normalizeWorkspacePath(raw: unknown): string {
	if (raw === undefined || raw === null) return DEFAULT_WORKSPACE_PATH
	const text = typeof raw === 'string' ? raw.trim().replace(/\/+$/u, '') : ''
	const invalid = () => new RepositoryError('repository.invalid_workspace_path', 'The Workspace path is a folder inside the repository, such as .specdesk or docs/spec: relative, "/"-separated, without ".", "..", ".git" or backslashes.')
	if (text === '' || text.length > WORKSPACE_PATH_MAX_LENGTH || text.startsWith('/') || /[\\\p{Cc}]/u.test(text)) throw invalid()
	const segments = text.split('/')
	if (segments.some(segment => segment === '' || segment === '.' || segment === '..' || segment.toLowerCase() === '.git')) throw invalid()
	return segments.join('/')
}

/** 分支名稱（預設分支的覆寫）：照 `git check-ref-format --branch` 的主要規則檢查，不呼叫 git。 */
export function normalizeBranchName(raw: unknown): string | null {
	if (raw === undefined || raw === null || raw === '') return null
	const text = typeof raw === 'string' ? raw.trim().replace(/^refs\/heads\//u, '') : ''
	const bad = text === ''
		|| text.length > BRANCH_MAX_LENGTH
		|| text.startsWith('-')
		|| text.startsWith('/')
		|| text.endsWith('/')
		|| text.endsWith('.')
		|| text.endsWith('.lock')
		|| text.includes('..')
		|| text.includes('//')
		|| text.includes('@{')
		|| text === '@'
		|| /[\s\p{Cc}~^:?*[\\]/u.test(text)
		|| text.split('/').some(segment => segment.startsWith('.'))
	if (bad) throw new RepositoryError('repository.invalid_branch', `${JSON.stringify(raw)} is not a valid branch name.`)
	return text
}

/**
 * known_hosts 的內容：每一行是 `<主機> <金鑰種類> <base64>`（可以有 `@cert-authority`、`@revoked` 標記和註解）。
 * 只檢查形狀，金鑰本身由 ssh 驗證。
 */
export function normalizeKnownHosts(raw: unknown): string | null {
	if (raw === undefined || raw === null) return null
	if (typeof raw !== 'string' || raw.length > KNOWN_HOSTS_MAX_LENGTH) throw new RepositoryError('repository.invalid_known_hosts', 'known_hosts is text of at most 64 KiB.')
	const lines = raw.replace(/\r\n?/gu, '\n').split('\n').map(line => line.trim()).filter(line => line !== '' && !line.startsWith('#'))
	if (lines.length === 0) return null
	for (const line of lines) {
		const fields = line.split(/\s+/u)
		const offset = fields[0]?.startsWith('@') ? 1 : 0
		const type = fields[offset + 1]
		const key = fields[offset + 2]
		if (!fields[offset] || !type || !/^(?:ssh-|ecdsa-|sk-)[\w@.-]+$/u.test(type) || !key || !/^[A-Za-z0-9+/]+={0,2}$/u.test(key) || /\p{Cc}/u.test(line))
			throw new RepositoryError('repository.invalid_known_hosts', 'Each known_hosts line is "<host> <key type> <base64 key>", as printed by ssh-keyscan or published by the Git host.')
	}
	return `${lines.join('\n')}\n`
}

/** 認證的公開資訊（不含機密）。 */
export type CredentialView = Readonly<{
	kind: CredentialKind
	/** SSH 的公鑰（給人註冊成 deploy key）。 */
	publicKey: string | null
	fingerprint: string | null
	username: string | null
	expiresAt: string | null
	updatedAt: string
}>

export type RepositoryView = Readonly<{
	remoteUrl: string
	transport: string
	workspacePath: string
	knownHosts: string | null
	defaultBranch: string | null
	defaultBranchOverride: string | null
	/** 覆寫優先，否則是偵測到的預設分支（D166）。 */
	effectiveDefaultBranch: string | null
	backupRefKind: BackupRefKind | null
	verifiedAt: string | null
	/** 實際的定期 fetch 間隔（秒，D204）。 */
	fetchIntervalSeconds: number
	/** 專案設定的 fetch 間隔；null 時用預設的 5 分鐘。 */
	fetchIntervalOverride: number | null
	/** 變更集的遠端備份是否開啟（D87、D117，預設開啟）。 */
	changeSetBackups: boolean
	/** bot 的 commit 身分（23 §2 第 4 點）；null 時用服務內部的身分。 */
	botIdentity: BotIdentity | null
	credential: CredentialView | null
}>

/** 給成員看的連線設定：認證的種類、公鑰、指紋和到期日只給專案管理，其他人看到的沒有 `credential` 這個欄位（和還沒設定的 null 分開）。 */
export type ReadableRepositoryView = Omit<RepositoryView, 'credential'> & Readonly<{ credential?: CredentialView | null }>

export type RepositoryRecord = Readonly<{
	projectId: string
	remoteUrl: string
	normalizedUrl: string
	workspacePath: string
	knownHosts: string | null
	defaultBranch: string | null
	defaultBranchOverride: string | null
	backupRefKind: BackupRefKind | null
	verifiedAt: number | null
	/** 讀寫驗證通過、佔住這個 repo（`bound_key`）。 */
	bound: boolean
	/** 連線設定的版本（`connection_version`）：驗證開始時記下，寫入結果時比對。 */
	connectionVersion: number
	/** 實際的定期 fetch 間隔（秒）：專案設定的值，沒有設定時是 {@link DEFAULT_FETCH_INTERVAL_SECONDS}（D204）。 */
	fetchIntervalSeconds: number
	/** 專案設定的 fetch 間隔；null 時用預設值。 */
	fetchIntervalOverride: number | null
	/** 變更集的遠端備份是否開啟（D87、D117：專案在平台上的營運設定，預設開啟）。 */
	changeSetBackups: boolean
	/** bot 的 commit 身分（23 §2 第 4 點、D27、D128）：merge 產生的 commit 的 author 和 committer；null 時用服務內部的身分。 */
	botIdentity: BotIdentity | null
}>

/** bot 的 commit 身分（Git 的 author 和 committer）。 */
export type BotIdentity = Readonly<{ name: string; email: string }>

/** 要存的認證（明文只在這裡經過，存進去之前加密）。 */
export type CredentialInput =
	| Readonly<{ kind: 'ssh_generated' | 'ssh_imported'; privateKey: string; publicKey: string; fingerprint: string }>
	| Readonly<{ kind: 'https_token'; token: string; username: string; expiresAt: number | null }>
	| Readonly<{ kind: 'none' }>

/**
 * join 查詢裡的欄位（`p` 是專案）。寫成常數，免得 `tests/workbench-i18n-guard.test.ts` 把當作第一個參數的欄位
 * 名稱當成診斷碼（`service.ts` 的同一種做法）。
 */
const PROJECT_PHASE = 'p.phase' as const
const PROJECT_ARCHIVED = 'p.archived_at' as const
const PROJECT_CREDENTIALS_FAILED = 'p.credentials_failed_at' as const
const PROJECT_DELETING = 'p.deleting_at' as const

function boundError(): RepositoryError {
	return new RepositoryError('repository.bound', 'This repository is already bound to another project on this platform (archived projects still hold their repository). A repository can be bound again after that project is deleted.')
}

const iso = (ms: number | null) => ms === null ? null : new Date(Number(ms)).toISOString()

function credentialContext(projectId: string, kind: CredentialKind): string {
	return `project-git-credential:${projectId}:${kind}`
}

function isCredentialKind(value: string): value is CredentialKind {
	return (CREDENTIAL_KINDS as readonly string[]).includes(value)
}

/** 綁定用的 key：正規化遠端 URL 的 SHA-256（hex），固定 64 個字元，唯一索引不受 URL 長度影響。 */
export function bindingKey(normalizedUrl: string): string {
	return createHash('sha256').update(normalizedUrl, 'utf8').digest('hex')
}

export function normalizeToken(raw: unknown): string {
	const token = typeof raw === 'string' ? raw.trim() : ''
	if (token === '' || token.length > TOKEN_MAX_LENGTH || /[\s\p{Cc}]/u.test(token))
		throw new RepositoryError('repository.invalid_credential', 'The HTTPS token is one line without spaces, at most 4096 characters.')
	return token
}

export function normalizeTokenUsername(raw: unknown): string | undefined {
	if (raw === undefined || raw === null || raw === '') return undefined
	const text = typeof raw === 'string' ? raw.trim() : ''
	if (text === '' || text.length > USERNAME_MAX_LENGTH || !/^[\w.@+-]+$/u.test(text))
		throw new RepositoryError('repository.invalid_credential', 'The user name for the HTTPS token is letters, digits and . _ @ + -, at most 100 characters.')
	return text
}

function recordOf(row: ProjectRepositoriesTable): RepositoryRecord {
	return Object.freeze({
		projectId: row.project_id,
		remoteUrl: row.remote_url,
		normalizedUrl: row.normalized_url,
		bound: row.bound_key !== null && row.bound_key === bindingKey(row.normalized_url),
		workspacePath: row.workspace_path,
		knownHosts: row.known_hosts,
		defaultBranch: row.default_branch,
		defaultBranchOverride: row.default_branch_override,
		backupRefKind: row.backup_ref_kind === 'ref' || row.backup_ref_kind === 'branch' ? row.backup_ref_kind : null,
		verifiedAt: row.verified_at === null ? null : Number(row.verified_at),
		connectionVersion: Number(row.connection_version),
		fetchIntervalSeconds: row.fetch_interval_seconds === null ? DEFAULT_FETCH_INTERVAL_SECONDS : Number(row.fetch_interval_seconds),
		fetchIntervalOverride: row.fetch_interval_seconds === null ? null : Number(row.fetch_interval_seconds),
		changeSetBackups: row.change_set_backups === null || Number(row.change_set_backups) !== 0,
		botIdentity: row.bot_name !== null && row.bot_email !== null ? Object.freeze({ name: row.bot_name, email: row.bot_email }) : null,
	})
}

function credentialViewOf(row: ProjectGitCredentialsTable): CredentialView {
	return Object.freeze({
		kind: isCredentialKind(row.kind) ? row.kind : 'none',
		publicKey: row.public_key,
		fingerprint: row.fingerprint,
		username: row.username,
		expiresAt: iso(row.expires_at === null ? null : Number(row.expires_at)),
		updatedAt: iso(Number(row.updated_at))!,
	})
}

export type RepositoryChanges = Readonly<{
	remote?: ParsedRemote
	workspacePath?: string
	knownHosts?: string | null
	defaultBranchOverride?: string | null
	/** 定期 fetch 的間隔（秒）；null 改回預設值。不影響驗證結果。 */
	fetchIntervalSeconds?: number | null
	/** 變更集的遠端備份開關（D87、D117）。不影響驗證結果。 */
	changeSetBackups?: boolean
	/** bot 的 commit 身分；null 改回服務內部的身分。不影響驗證結果。 */
	botIdentity?: BotIdentity | null
}>

/** 讀寫驗證的結果（`markVerified`）。 */
export type VerifiedResult = Readonly<{
	defaultBranch: string | null
	backupRefKind: BackupRefKind
	normalizedUrl: string
	/** 驗證開始時讀到的連線設定版本（`RepositoryRecord.connectionVersion`）。 */
	connectionVersion: number
	/** 已經 clone：備份 ref 的種類不變（23 §2〔推得：D87〕）。 */
	keepBackupRefKind?: boolean
}>

export type ProjectRepositoryStoreOptions = Readonly<{
	db: Kysely<PlatformSchema>
	/** `SPECDESK_SECRET_KEY` 的 Git 認證子金鑰；只讀檢視的 CLI 可以不給。 */
	cipher?: CredentialCipher
	now?: () => number
}>

export class ProjectRepositoryStore {
	readonly #db: Kysely<PlatformSchema>
	readonly #cipher: CredentialCipher | undefined
	readonly #now: () => number

	constructor(options: ProjectRepositoryStoreOptions) {
		this.#db = options.db
		this.#cipher = options.cipher
		this.#now = options.now ?? Date.now
	}

	#requireCipher(): CredentialCipher {
		if (!this.#cipher) throw new Error('This repository store has no credential cipher.')
		return this.#cipher
	}

	async repository(projectId: string): Promise<RepositoryRecord | undefined> {
		const row = await this.#db.selectFrom('project_repositories').selectAll().where('project_id', '=', projectId).executeTakeFirst()
		return row ? recordOf(row) : undefined
	}

	async #credentialRow(projectId: string): Promise<ProjectGitCredentialsTable | undefined> {
		return this.#db.selectFrom('project_git_credentials').selectAll().where('project_id', '=', projectId).executeTakeFirst()
	}

	async credentialView(projectId: string): Promise<CredentialView | undefined> {
		const row = await this.#credentialRow(projectId)
		return row ? credentialViewOf(row) : undefined
	}

	/** G0 的檢視：沒有機密。還沒設定遠端時回傳 undefined。 */
	async view(projectId: string): Promise<RepositoryView | undefined> {
		const record = await this.repository(projectId)
		if (!record) return undefined
		const credential = await this.credentialView(projectId)
		let transport = 'unknown'
		try { transport = parseRemoteUrl(record.remoteUrl, { allowInsecureHttp: true, allowLocal: true }).transport }
		catch { /* 存進去時驗證過；之後規則變嚴時顯示 unknown */ }
		return Object.freeze({
			remoteUrl: record.remoteUrl,
			transport,
			workspacePath: record.workspacePath,
			knownHosts: record.knownHosts,
			defaultBranch: record.defaultBranch,
			defaultBranchOverride: record.defaultBranchOverride,
			effectiveDefaultBranch: record.defaultBranchOverride ?? record.defaultBranch,
			backupRefKind: record.backupRefKind,
			verifiedAt: iso(record.verifiedAt),
			fetchIntervalSeconds: record.fetchIntervalSeconds,
			fetchIntervalOverride: record.fetchIntervalOverride,
			changeSetBackups: record.changeSetBackups,
			botIdentity: record.botIdentity,
			credential: credential ?? null,
		})
	}

	/** 綁定這個遠端的其他專案（未刪除的，包括封存中的）。 */
	async boundBy(normalizedUrl: string, exceptProjectId: string): Promise<string | undefined> {
		const row = await this.#db.selectFrom('project_repositories').select('project_id').where('bound_key', '=', bindingKey(normalizedUrl)).where('project_id', '!=', exceptProjectId).executeTakeFirst()
		return row?.project_id
	}

	/**
	 * 建立或修改專案的 repo 設定。遠端、主機金鑰或預設分支的覆寫改變時清掉驗證結果（要重新驗證）；遠端改變時另外
	 * 刪掉認證、解除綁定。遠端已經被其他未刪除的專案綁定時丟出 `repository.bound`（這裡只檢查，不佔住）。
	 */
	async saveRepository(projectId: string, changes: RepositoryChanges, actor: AuditActor): Promise<RepositoryRecord> {
		const now = this.#now()
		const bound = boundError
		try {
			return await this.#db.transaction().execute(async (trx) => {
				const existing = await trx.selectFrom('project_repositories').selectAll().where('project_id', '=', projectId).executeTakeFirst()
				if (changes.remote) {
					const other = await trx.selectFrom('project_repositories').select('project_id').where('bound_key', '=', bindingKey(changes.remote.normalized)).where('project_id', '!=', projectId).executeTakeFirst()
					if (other) throw bound()
				}
				if (!existing) {
					if (!changes.remote) throw new RepositoryError('repository.not_configured', 'Set the repository\'s remote URL first.')
					await trx.insertInto('project_repositories').values({
						project_id: projectId,
						remote_url: changes.remote.url,
						normalized_url: changes.remote.normalized,
						bound_key: null,
						workspace_path: changes.workspacePath ?? DEFAULT_WORKSPACE_PATH,
						known_hosts: changes.knownHosts ?? null,
						default_branch: null,
						default_branch_override: changes.defaultBranchOverride ?? null,
						backup_ref_kind: null,
						verified_at: null,
						connection_version: 1,
						fetch_interval_seconds: changes.fetchIntervalSeconds ?? null,
						change_set_backups: changes.changeSetBackups === undefined ? null : changes.changeSetBackups ? 1 : 0,
						bot_name: changes.botIdentity?.name ?? null,
						bot_email: changes.botIdentity?.email ?? null,
						created_at: now,
						updated_at: now,
					}).execute()
				}
				else {
					const remoteChanged = changes.remote !== undefined && changes.remote.url !== existing.remote_url
					const hostsChanged = changes.knownHosts !== undefined && changes.knownHosts !== existing.known_hosts
					const overrideChanged = changes.defaultBranchOverride !== undefined && changes.defaultBranchOverride !== existing.default_branch_override
					const workspaceChanged = changes.workspacePath !== undefined && changes.workspacePath !== existing.workspace_path
					await trx.updateTable('project_repositories').set({
						...(changes.remote ? { remote_url: changes.remote.url, normalized_url: changes.remote.normalized } : {}),
						...(changes.workspacePath !== undefined ? { workspace_path: changes.workspacePath } : {}),
						...(changes.knownHosts !== undefined ? { known_hosts: changes.knownHosts } : {}),
						...(changes.defaultBranchOverride !== undefined ? { default_branch_override: changes.defaultBranchOverride } : {}),
						...(changes.fetchIntervalSeconds !== undefined ? { fetch_interval_seconds: changes.fetchIntervalSeconds } : {}),
						...(changes.changeSetBackups !== undefined ? { change_set_backups: changes.changeSetBackups ? 1 : 0 } : {}),
						...(changes.botIdentity !== undefined ? { bot_name: changes.botIdentity?.name ?? null, bot_email: changes.botIdentity?.email ?? null } : {}),
						...(remoteChanged ? { default_branch: null, backup_ref_kind: null, bound_key: null } : {}),
						updated_at: now,
					}).where('project_id', '=', projectId).execute()
					// 連線設定改了：驗證結果作廢，進行中的驗證也不算數（`markVerified` 比對版本）。版本在 SQL 裡加一，不先讀再寫，
					// 同時改設定的兩個請求各加一次。
					if (remoteChanged || hostsChanged || overrideChanged || workspaceChanged)
						await trx.updateTable('project_repositories').set(eb => ({ verified_at: null, connection_version: eb('connection_version', '+', 1) })).where('project_id', '=', projectId).execute()
					// 換了遠端：舊的認證不送到新的主機（23 §2〔推得：D171〕）。
					if (remoteChanged) await trx.deleteFrom('project_git_credentials').where('project_id', '=', projectId).execute()
				}
				const saved = recordOf((await trx.selectFrom('project_repositories').selectAll().where('project_id', '=', projectId).executeTakeFirst())!)
				await recordAudit(trx, {
					actor,
					action: 'project.repository_configured',
					scope: 'project',
					projectId,
					target: { kind: 'project', id: projectId },
					details: { remoteUrl: saved.remoteUrl, workspacePath: saved.workspacePath, knownHosts: saved.knownHosts !== null, defaultBranchOverride: saved.defaultBranchOverride, fetchIntervalSeconds: saved.fetchIntervalOverride, changeSetBackups: saved.changeSetBackups, botName: saved.botIdentity?.name ?? null, botEmail: saved.botIdentity?.email ?? null },
				}, now)
				return saved
			})
		}
		catch (error) {
			if (isUniqueViolation(error)) throw bound()
			throw error
		}
	}

	/** 換掉專案的認證（加密後存），清掉驗證結果。 */
	async saveCredential(projectId: string, input: CredentialInput, actor: AuditActor): Promise<CredentialView> {
		const now = this.#now()
		const secret = input.kind === 'none' ? null : input.kind === 'https_token' ? input.token : input.privateKey
		const sealed = secret === null ? null : this.#requireCipher().encrypt(secret, credentialContext(projectId, input.kind))
		const values = {
			kind: input.kind,
			sealed_secret: sealed,
			public_key: input.kind === 'ssh_generated' || input.kind === 'ssh_imported' ? input.publicKey : null,
			fingerprint: input.kind === 'ssh_generated' || input.kind === 'ssh_imported' ? input.fingerprint : input.kind === 'https_token' ? this.#requireCipher().fingerprint(input.token, credentialContext(projectId, input.kind)) : null,
			username: input.kind === 'https_token' ? input.username : null,
			expires_at: input.kind === 'https_token' ? input.expiresAt : null,
			updated_at: now,
		}
		await this.#db.transaction().execute(async (trx) => {
			const existing = await trx.selectFrom('project_git_credentials').select('project_id').where('project_id', '=', projectId).executeTakeFirst()
			if (existing) await trx.updateTable('project_git_credentials').set(values).where('project_id', '=', projectId).execute()
			else await trx.insertInto('project_git_credentials').values({ project_id: projectId, ...values, created_at: now }).execute()
			// 換了認證：驗證結果作廢，進行中的驗證也不算數（`markVerified` 比對版本）。
			await trx.updateTable('project_repositories').set(eb => ({ verified_at: null, connection_version: eb('connection_version', '+', 1), updated_at: now })).where('project_id', '=', projectId).execute()
			// 只記種類和指紋，不記機密。
			await recordAudit(trx, { actor, action: 'project.credential_set', scope: 'project', projectId, target: { kind: 'project', id: projectId }, details: { kind: input.kind, fingerprint: values.fingerprint } }, now)
		})
		return credentialViewOf((await this.#credentialRow(projectId))!)
	}

	/**
	 * 解開專案的認證，交給隔離的 git。舊金鑰加密的改用目前的金鑰重新加密存回（D187）。沒有認證時丟出
	 * `repository.no_credential`，解不開時丟出 `repository.credential_unreadable`。
	 */
	async credentialMaterial(projectId: string, record: RepositoryRecord): Promise<GitCredentialMaterial> {
		const row = await this.#credentialRow(projectId)
		if (!row) throw new RepositoryError('repository.no_credential', 'Set the project\'s Git credential first: generate an SSH key, import one, or enter an HTTPS token.')
		if (!isCredentialKind(row.kind)) throw new RepositoryError('repository.credential_unreadable', `The stored credential has an unknown kind ${JSON.stringify(row.kind)}; set the credential again.`)
		if (row.kind === 'none') return { kind: 'none' }
		if (row.sealed_secret === null) throw new RepositoryError('repository.credential_unreadable', 'The stored credential is empty; set the credential again.')
		const cipher = this.#requireCipher()
		const context = credentialContext(projectId, row.kind)
		let plaintext: Buffer
		try {
			const opened = cipher.decrypt(row.sealed_secret, context)
			plaintext = opened.plaintext
			if (opened.stale) {
				const { sealed } = cipher.reencrypt(row.sealed_secret, context)
				await this.#db.updateTable('project_git_credentials').set({ sealed_secret: sealed }).where('project_id', '=', projectId).where('sealed_secret', '=', row.sealed_secret).execute()
			}
		}
		catch (error) {
			if (error instanceof CredentialDecryptionError) {
				const hint = error.code === 'unknown_key'
					? 'it was encrypted with a SPECDESK_SECRET_KEY this server no longer has (add the old key to SPECDESK_SECRET_KEY_PREVIOUS, or set the credential again)'
					: 'it cannot be decrypted'
				throw new RepositoryError('repository.credential_unreadable', `The project's Git credential cannot be used: ${hint}. A project administrator sets the credential again.`)
			}
			throw error
		}
		const secret = plaintext.toString('utf8')
		plaintext.fill(0)
		if (row.kind === 'https_token') {
			let origin: string | undefined
			try { origin = parseRemoteUrl(record.remoteUrl, { allowInsecureHttp: true, allowLocal: true }).origin }
			catch { origin = undefined }
			if (!origin) throw new RepositoryError('repository.credential_mismatch', 'The credential does not match the remote: an HTTPS remote needs a token.')
			return { kind: 'https', username: row.username ?? 'oauth2', token: secret, origin }
		}
		return { kind: 'ssh', privateKey: secret, knownHosts: record.knownHosts ?? '' }
	}

	/**
	 * 讀寫驗證通過：記下偵測到的預設分支和備份方式，並佔住這個 repo（`bound_key`，D136）。另一個專案已經佔住時丟出
	 * `repository.bound`（兩個設定中的專案同時驗證時，唯一索引擋下後到的）。
	 *
	 * - `connectionVersion` 是驗證開始時讀到的連線設定版本：驗證進行中遠端、主機金鑰、預設分支的覆寫或認證被改過
	 *   （版本不同）時不寫入，丟出 `repository.not_verified`。不靠程序裡的鎖，別的程序改的也算。
	 * - `keepBackupRefKind`：已經 clone 的專案重新驗證時，備份 ref 的種類不變（23 §2〔推得：D87〕）。
	 *
	 * 回傳存下來的備份 ref 種類。
	 */
	async markVerified(projectId: string, result: VerifiedResult, actor: AuditActor): Promise<BackupRefKind> {
		const now = this.#now()
		const key = bindingKey(result.normalizedUrl)
		try {
			return await this.#markVerified(projectId, result, key, now, actor)
		}
		catch (error) {
			if (isUniqueViolation(error)) throw boundError()
			throw error
		}
	}

	async #markVerified(projectId: string, result: VerifiedResult, key: string, now: number, actor: AuditActor): Promise<BackupRefKind> {
		return this.#db.transaction().execute(async (trx) => {
			const other = await trx.selectFrom('project_repositories').select('project_id').where('bound_key', '=', key).where('project_id', '!=', projectId).executeTakeFirst()
			if (other) throw boundError()
			const existing = await trx.selectFrom('project_repositories').select('backup_ref_kind').where('project_id', '=', projectId).executeTakeFirst()
			const kept = result.keepBackupRefKind === true && (existing?.backup_ref_kind === 'ref' || existing?.backup_ref_kind === 'branch') ? existing.backup_ref_kind : undefined
			const backupRefKind: BackupRefKind = kept ?? result.backupRefKind
			// 正規化的值以這次驗證時重新解析的為準（本機 repo 用解析出來的 Git 目錄，可能和設定時不同）；設定有沒有被改過
			// 由版本判斷。
			const updated = await trx.updateTable('project_repositories')
				.set({ default_branch: result.defaultBranch, backup_ref_kind: backupRefKind, verified_at: now, normalized_url: result.normalizedUrl, bound_key: key, updated_at: now })
				.where('project_id', '=', projectId)
				.where('connection_version', '=', result.connectionVersion)
				.executeTakeFirst()
			if (Number(updated.numUpdatedRows) === 0) throw new RepositoryError('repository.not_verified', 'The repository settings or the credential changed during the verification; verify again.')
			await recordAudit(trx, { actor, action: 'project.repository_verified', scope: 'project', projectId, target: { kind: 'project', id: projectId }, details: { defaultBranch: result.defaultBranch, backupRefKind } }, now)
			return backupRefKind
		})
	}

	/**
	 * 這個專案連線設定的版本：repo 的連線設定或認證有任何改變、或重新驗證通過時就不同。定期 fetch 在開始時記下它，
	 * 失敗時比對：專案管理者在 fetch 進行中已經換了認證或重新驗證，舊設定的失敗不會再把專案標成認證失效。
	 */
	async connectionStamp(projectId: string): Promise<ConnectionStamp | undefined> {
		const repository = await this.#db.selectFrom('project_repositories').select(['connection_version', 'verified_at']).where('project_id', '=', projectId).executeTakeFirst()
		return repository ? { connectionVersion: Number(repository.connection_version), verifiedAt: repository.verified_at === null ? null : Number(repository.verified_at) } : undefined
	}

	/**
	 * 定期 fetch 讀到遠端 HEAD 改指另一個分支時，更新偵測到的預設分支（D166），記進專案的操作紀錄
	 * （`project.default_branch_changed`：專案共用的設定以預設分支上的版本為準，改了要查得到）。回傳有沒有改變。
	 */
	async updateDetectedDefaultBranch(projectId: string, branch: string): Promise<boolean> {
		// 每次 fetch 都會呼叫：先讀，沒有改變時不開寫入的交易、不鎖專案。
		const current = await this.#db.selectFrom('project_repositories').select('default_branch').where('project_id', '=', projectId).executeTakeFirst()
		if (!current || current.default_branch === branch) return false
		return this.#db.transaction().execute(async (trx) => {
			if (!await lockLiveProject(trx, projectId)) return false
			const previous = await trx.selectFrom('project_repositories').select('default_branch').where('project_id', '=', projectId).executeTakeFirst()
			if (!previous || previous.default_branch === branch) return false
			await trx.updateTable('project_repositories').set({ default_branch: branch }).where('project_id', '=', projectId).execute()
			const now = this.#now()
			await recordAudit(trx, { actor: { kind: 'system' }, action: 'project.default_branch_changed', scope: 'project', projectId, target: { kind: 'project', id: projectId }, details: { from: previous.default_branch, to: branch } }, now)
			return true
		})
	}

	/**
	 * 定期 fetch 開始失敗或恢復（22 §4〔推得：D202〕）：開始失敗記 `project.fetch_failing`（`details.failure` 是分類，D205），
	 * 恢復記 `project.fetch_recovered`。以這個專案最後一筆 fetch 的紀錄為準，已經是同一個狀態時不記，所以重試和重新啟動
	 * 都不會重複記。先讀，有轉換才開交易、鎖專案、再確認一次。回傳有沒有記。
	 */
	async recordFetchHealth(projectId: string, health: Readonly<{ ok: true }> | Readonly<{ ok: false; failure: string }>): Promise<boolean> {
		const failingNow = async (executor: Kysely<PlatformSchema>) => {
			const last = await executor.selectFrom('audit_log').select('action')
				.where('project_id', '=', projectId).where('scope', '=', 'project').where('action', 'in', ['project.fetch_failing', 'project.fetch_recovered'])
				.orderBy('occurred_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst()
			return last?.action === 'project.fetch_failing'
		}
		if (await failingNow(this.#db) === !health.ok) return false
		return this.#db.transaction().execute(async (trx) => {
			if (!await lockLiveProject(trx, projectId)) return false
			if (await failingNow(trx) === !health.ok) return false
			await recordAudit(trx, {
				actor: { kind: 'system' },
				action: health.ok ? 'project.fetch_recovered' : 'project.fetch_failing',
				scope: 'project',
				projectId,
				target: { kind: 'project', id: projectId },
				...(health.ok ? {} : { details: { failure: health.failure } }),
			}, this.#now())
			return true
		})
	}

	/** 資料目錄裡的 clone 遺失或壞了、重新 clone 之後（23 §6），記進專案的操作紀錄（`project.recloned`）。 */
	async recordRecloned(projectId: string): Promise<void> {
		await this.#db.transaction().execute(async (trx) => {
			if (!await lockLiveProject(trx, projectId)) return
			await recordAudit(trx, { actor: { kind: 'system' }, action: 'project.recloned', scope: 'project', projectId, target: { kind: 'project', id: projectId } }, this.#now())
		})
	}

	/** 定期 fetch 的對象：已經 clone（不在設定中）、沒有封存、沒有認證失效、沒有在刪除的專案。 */
	async fetchableProjectIds(): Promise<readonly string[]> {
		return (await this.fetchSchedule()).map(item => item.projectId)
	}

	/** 定期 fetch 的對象（同 {@link fetchableProjectIds}）和各自的間隔（秒，D204）。 */
	async fetchSchedule(): Promise<readonly Readonly<{ projectId: string; intervalSeconds: number }>[]> {
		const rows = await this.#db.selectFrom('project_repositories as r')
			.innerJoin('projects as p', 'p.id', 'r.project_id')
			.select(['r.project_id', 'r.fetch_interval_seconds'])
			.where(PROJECT_PHASE, '!=', 'setup')
			.where(PROJECT_ARCHIVED, 'is', null)
			.where(PROJECT_CREDENTIALS_FAILED, 'is', null)
			.where(PROJECT_DELETING, 'is', null)
			.orderBy('r.project_id')
			.execute()
		return rows.map(row => ({ projectId: row.project_id, intervalSeconds: row.fetch_interval_seconds === null ? DEFAULT_FETCH_INTERVAL_SECONDS : Number(row.fetch_interval_seconds) }))
	}
}

/** 連線設定的版本和最近一次驗證的時間（{@link ProjectRepositoryStore.connectionStamp}）。 */
export type ConnectionStamp = Readonly<{ connectionVersion: number; verifiedAt: number | null }>

/**
 * 條件寫入：專案的連線設定還是 `stamp` 那一份時回傳 true。用一個不改值的 UPDATE 比對版本，鎖住那一列、讀最新的
 * 值，所以和同時改設定的交易不會交錯（不是先讀再寫）。給 `ProjectService.markCredentialsFailedIf` 在同一個交易裡用。
 */
export async function holdsConnectionStamp(trx: Kysely<PlatformSchema>, projectId: string, stamp: ConnectionStamp): Promise<boolean> {
	const updated = await trx.updateTable('project_repositories')
		.set(eb => ({ connection_version: eb.ref('connection_version') }))
		.where('project_id', '=', projectId)
		.where('connection_version', '=', stamp.connectionVersion)
		.where(eb => stamp.verifiedAt === null ? eb('verified_at', 'is', null) : eb('verified_at', '=', stamp.verifiedAt))
		.executeTakeFirst()
	return Number(updated.numUpdatedRows) > 0
}

/** 刪除專案時刪掉它的 repo 設定和 Git 認證（29 §7，`lifecycle.ts` 的 `deleteTables`）。 */
export async function deleteProjectRepositoryRows(trx: Kysely<PlatformSchema>, projectId: string): Promise<void> {
	await trx.deleteFrom('project_git_credentials').where('project_id', '=', projectId).execute()
	await trx.deleteFrom('project_repositories').where('project_id', '=', projectId).execute()
}
