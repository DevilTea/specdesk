/**
 * 平台資料庫的表格型別（29 §5、D120），給 Kysely 的 query builder 檢查欄位名稱和型別。
 *
 * 之後的工作項目（P0-06 專案、P0-07 token、P0-16 操作紀錄）新增 migration 時，在這裡加上對應的表格。
 * 命名和型別的慣例（兩種資料庫都得到相同的結果）見 `connection.ts` 開頭的說明。
 *
 * P0-05 的帳號表格時間一律存成 Unix 毫秒的 `bigint`（`*_at`）；`schema_migrations.applied_at` 例外，是 ISO 8601 字串。
 */
export interface PlatformSchema {
	schema_migrations: SchemaMigrationsTable
	instance_lease: InstanceLeaseTable
	accounts: AccountsTable
	account_passwords: AccountPasswordsTable
	account_identities: AccountIdentitiesTable
	account_setup_links: AccountSetupLinksTable
	account_sessions: AccountSessionsTable
	audit_log: AuditLogTable
}

/**
 * 實例守衛的資料庫租約（D194），整個平台只有一列（`id` 固定是 `platform`）。伺服器在 migration 之前就讀寫
 * 這個表格，所以建立之後不能修改（`src/platform/instance-guard/database-lease.ts`）。
 */
export interface InstanceLeaseTable {
	id: string
	instance_id: string
	/** 持有者的說明（pid、主機、資料目錄、啟動時間），JSON。 */
	holder: string
	/** 毫秒時間戳記，資料庫的時鐘。 */
	acquired_at: number
	heartbeat_at: number
	expires_at: number
}

/** 已經套用的 migration，一個版本一列（`migrator.ts`）。 */
export interface SchemaMigrationsTable {
	version: number
	name: string
	/** 套用時間，ISO 8601 UTC 字串。 */
	applied_at: string
}

/**
 * 平台帳號（29 §2、§3，D117、D118）。帳號有內部 ID；登入方式另外連結（`account_passwords`、
 * `account_identities`），換登入方式時帳號不動。帳號不刪除，只停用（D187）。
 */
export interface AccountsTable {
	/** UUIDv7。 */
	id: string
	/** 登入名稱：小寫，`^[a-z0-9][a-z0-9._-]{0,31}$`，不重複。 */
	username: string
	display_name: string
	/** 小寫；沒有時為 null。不重複。 */
	email: string | null
	/** 平台管理員：1 或 0。 */
	is_admin: number
	/** 停用的時間；啟用中為 null。 */
	deactivated_at: number | null
	/**
	 * 最近一次停用的時間，恢復後也保留：這個時間以前發出的憑證一律失效，恢復後也不會回來（29 §2）。
	 * session 另外直接作廢；過渡期的名冊 token（P0-07 之前）靠這個欄位判斷。從來沒停用過時為 null。
	 */
	credentials_revoked_at: number | null
	created_at: number
	updated_at: number
}

/** 本機帳號密碼提供者的密碼：argon2id 的 PHC 字串，參數和 salt 一起存。一個帳號最多一列。 */
export interface AccountPasswordsTable {
	account_id: string
	password_hash: string
	set_at: number
}

/**
 * 外部身分（D118）：提供者加 subject 連結到帳號，一個帳號可以連結多個。第一版只有本機密碼，這個表格
 * 還沒有資料；之後的 OIDC、LDAP 提供者寫進這裡，不必改 schema。
 */
export interface AccountIdentitiesTable {
	id: string
	account_id: string
	/** 提供者的 ID，例如 `oidc`、`ldap`。 */
	provider: string
	/** 提供者那邊的穩定識別，例如 OIDC 的 `sub`。`(provider, subject)` 不重複。 */
	subject: string
	created_at: number
}

/** 一次性的密碼設定連結（29 §3、D187）。只存權杖的 SHA-256。 */
export interface AccountSetupLinksTable {
	id: string
	account_id: string
	/** `sha256:<hex>`，不重複。 */
	token_hash: string
	created_at: number
	expires_at: number
	/** 使用的時間；用過就不能再用。 */
	used_at: number | null
	/** 重新產生連結時，舊連結的作廢時間。 */
	revoked_at: number | null
}

/** 平台自己發的登入 session（D118、D186）。cookie 帶 session ID 和一段隨機值；這裡只存隨機值的 SHA-256。 */
export interface AccountSessionsTable {
	id: string
	account_id: string
	/** `sha256:<hex>`。 */
	secret_hash: string
	/** 登入時用的提供者，例如 `local`。 */
	provider: string
	/** 登入時的 origin；session 只在這個 origin 有效（loopback 的 origin 彼此通用）。 */
	origin: string
	user_agent: string
	created_at: number
	last_seen_at: number
	expires_at: number
	/** 登出、停用帳號、重新產生設定連結或設定新密碼時的作廢時間。 */
	revoked_at: number | null
}

/**
 * 平台層級的 audit log（29 §2、§3、§7，D128、D187）。P0-16 加上專案的操作紀錄時可以沿用這個表格：
 * `scope` 區分平台和專案，`project_id` 指向專案。
 */
export interface AuditLogTable {
	/** UUIDv7，依配發順序遞增。 */
	id: string
	occurred_at: number
	/** `platform`；P0-16 可以加上 `project`。 */
	scope: string
	project_id: string | null
	/** `account`（登入的帳號）、`cli`（主機上的 CLI）、`anonymous`（例如拿著設定連結的人）、`system`。 */
	actor_kind: string
	actor_account_id: string | null
	/** CLI 時是作業系統的使用者名稱；其他情況為 null。 */
	actor_label: string | null
	/** 事件，例如 `account.created`。 */
	action: string
	target_kind: string | null
	target_id: string | null
	/** 事件的細節，JSON 物件的文字；不放機密。 */
	details: string | null
}
