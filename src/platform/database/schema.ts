/**
 * 平台資料庫的表格型別（29 §5、D120），給 Kysely 的 query builder 檢查欄位名稱和型別。
 *
 * 之後的工作項目（P0-07 token、P0-09 G0 的連線設定、P0-16 操作紀錄）新增 migration 時，在這裡加上對應的表格。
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
	projects: ProjectsTable
	project_roles: ProjectRolesTable
	project_role_permissions: ProjectRolePermissionsTable
	project_members: ProjectMembersTable
	project_member_roles: ProjectMemberRolesTable
	project_tokens: ProjectTokensTable
	project_token_roles: ProjectTokenRolesTable
	project_token_permissions: ProjectTokenPermissionsTable
}

/**
 * 專案的 token（P0-07、22 §1.2；D85、D123、D179、D186、D198–D200）。一個 token 只屬於一個專案和一個帳號；選定的權限
 * 在 `project_token_permissions`，每次請求和擁有者目前的上限取交集重新計算（`src/platform/projects/tokens.ts`）。
 */
export interface ProjectTokensTable {
	/** UUIDv7：內部 ID，audit log 和 D23、D178 的作者紀錄用它。 */
	id: string
	/** token 字串裡公開的查詢 ID（10 個 base32 字元），不重複；遮罩後的顯示也用它。 */
	public_id: string
	project_id: string
	/** 擁有者（22 §1.2：名冊上只有人）。 */
	account_id: string
	/** `agent` 或 `personal`，建立時決定，之後不能改。 */
	type: string
	/** 擁有者取的名稱，例如「筆電上的 Claude Code」。一行，最多 80 個字元。 */
	name: string
	/** 整個 token 字串的 `sha256:<hex>`。 */
	secret_hash: string
	/** 1：Agent token 限定了職責（D179），權限上限是 `project_token_roles` 裡、擁有者目前仍然擁有的職責的聯集。 */
	role_scoped: number
	created_at: number
	/** 建立時指定的到期時間；平台的最長效期另外在每次請求時檢查（D186）。 */
	expires_at: number
	/** 最近一次驗證成功的時間（最多每分鐘寫一次）。 */
	last_used_at: number | null
	revoked_at: number | null
	/** 撤銷的人：帳號 ID、`cli:<作業系統使用者>` 或 `system`（最長效期調低，D199）。 */
	revoked_by: string | null
	/** 撤銷的原因（`TokenRevocationReason`）：`owner`、`project_admin`（D200）、`cli`、`max_lifetime`（D199）、`member_removed`、`account_deactivated`。 */
	revoked_reason: string | null
}

/** 限定職責的 Agent token 代表的職責（D179）。 */
export interface ProjectTokenRolesTable {
	token_id: string
	role_id: string
}

/** token 選定的權限（D198）：建立時明確選定、之後由擁有者調整；實際權限是它和擁有者目前上限的交集。一個 key 一列。 */
export interface ProjectTokenPermissionsTable {
	token_id: string
	permission: string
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
	 * session 另外直接作廢；專案的 token（P0-07）靠這個欄位判斷。從來沒停用過時為 null。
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
 *
 * P0-06 起：專案的封存、解除封存、刪除、建立和平台管理員指派專案管理記成 `platform`（帶 `project_id`）；成員和
 * 職責的變更、狀態轉換記成 `project`（22 §1.1、§4，29 §8），刪除專案時跟著刪掉。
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

/**
 * 專案（29 §1、§6–§8，D117、D136、D181）。一個專案對應一個規格 repo 和一個 Workspace（D70）；G0 的連線設定
 * （遠端 URL、認證、Workspace 路徑）由 P0-09 另外加表格或欄位。
 *
 * 狀態由 `phase`、`credentials_failed_at`、`archived_at` 組成（`src/platform/projects/state.ts`）；
 * `deleting_at` 不是 null 時刪除正在進行，端點已經消失，完成後整列和專案的資料一起刪掉（29 §7）。
 */
export interface ProjectsTable {
	/** UUIDv7。過渡期的單一 Workspace 專案（P0-09 移除）例外，是 `local-` 加雜湊。 */
	id: string
	/** 端點用的識別（`/projects/<slug>/mcp`，29 §1）：`^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$`，不重複，建立後不能改。 */
	slug: string
	/** 專案名稱：一行，最多 100 個字元。刪除時要輸入它確認（29 §7）。 */
	name: string
	/** `setup`、`uninitialized` 或 `ready`。 */
	phase: string
	archived_at: number | null
	credentials_failed_at: number | null
	deleting_at: number | null
	/** 建立專案的帳號；CLI 或系統建立時為 null。 */
	created_by: string | null
	created_at: number
	updated_at: number
}

/**
 * 專案的職責（22 §1.1、D122）：一組權限 key 加上給 Agent 的撰寫指引，每個專案自訂。核准規則用 `id` 引用職責
 * （D124、D173），所以 `id` 是持久的內部 ID，改名不影響。
 */
export interface ProjectRolesTable {
	/** UUIDv7。 */
	id: string
	project_id: string
	/** 一行，最多 50 個字元；同一個專案裡不重複。 */
	name: string
	/** 透過 MCP 交給這個人的 Agent 的撰寫指引（軟約束），沒有時是空字串。 */
	guidance: string
	/** 從哪個平台範本建立（`ROLE_TEMPLATE_IDS`）；自訂的職責為 null。只是紀錄，權限以 `project_role_permissions` 為準。 */
	template: string | null
	created_at: number
	updated_at: number
}

/** 職責點亮的權限 key（`PROJECT_PERMISSION_KEYS`），一個 key 一列。 */
export interface ProjectRolePermissionsTable {
	role_id: string
	permission: string
}

/**
 * 專案成員（22 §1.1、29 §2）：帳號屬於平台，成員關係屬於專案。帳號停用時成員關係失效，恢復後回來：這裡不刪也
 * 不改，查詢時排除停用中的帳號（`accounts.deactivated_at`）。
 */
export interface ProjectMembersTable {
	project_id: string
	account_id: string
	created_at: number
}

/** 成員擁有的職責；一個成員可以有多個，實際權限是聯集。 */
export interface ProjectMemberRolesTable {
	project_id: string
	account_id: string
	role_id: string
}
