import { sql } from 'kysely'

import type { DatabaseMigration } from './migrator'

/**
 * 平台資料庫的 migration 清單，依版本排列（`migrator.ts`）。
 *
 * - 新的 migration 加在最後，版本是上一個加 1。merge 到 main 就算已經發布（D432）：之後不能修改、刪除、改版本號或
 *   調整順序，要改就再加一個；還沒 merge 的 PR 裡照常可以改。
 * - 只用兩種資料庫共通的 SQL 和型別（`connection.ts` 開頭的慣例）；CI 在 SQLite 和 PostgreSQL 兩邊
 *   都跑同一份清單（D120）。
 * - 專案、token、操作紀錄的表格由各自的工作項目（P0-06、P0-07、P0-16）加入。
 */
export const PLATFORM_MIGRATIONS: readonly DatabaseMigration[] = Object.freeze([
	{
		version: 1,
		name: 'schema-migrations',
		// 記錄已套用的 migration；這個表格存在與否就是「版本 0 或以上」的分界。
		up: async (db) => {
			await db.schema.createTable('schema_migrations')
				.addColumn('version', 'integer', column => column.primaryKey())
				.addColumn('name', 'text', column => column.notNull())
				.addColumn('applied_at', 'text', column => column.notNull())
				.execute()
		},
	},
	{
		version: 2,
		name: 'instance-lease',
		// 實例守衛的資料庫租約（D194，P0-08）。伺服器在 migration 之前就讀寫這個表格，所以之後的 migration
		// 不能修改它（`src/platform/instance-guard/database-lease.ts`）。和其他表格沒有關聯，可以獨立調整版本號。
		up: async (db) => {
			await db.schema.createTable('instance_lease')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('instance_id', 'text', column => column.notNull())
				.addColumn('holder', 'text', column => column.notNull())
				.addColumn('acquired_at', 'bigint', column => column.notNull())
				.addColumn('heartbeat_at', 'bigint', column => column.notNull())
				.addColumn('expires_at', 'bigint', column => column.notNull())
				.execute()
		},
	},
	{
		version: 3,
		name: 'accounts',
		// 平台帳號和登入（P0-05、D117、D118、D186、D187）：帳號、本機密碼、外部身分連結、一次性設定連結、
		// session 和平台 audit log。欄位的意思見 `schema.ts`。
		up: async (db) => {
			await db.schema.createTable('accounts')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('username', 'text', column => column.notNull().unique())
				.addColumn('display_name', 'text', column => column.notNull())
				.addColumn('email', 'text', column => column.unique())
				.addColumn('is_admin', 'integer', column => column.notNull().defaultTo(0))
				.addColumn('deactivated_at', 'bigint')
				.addColumn('credentials_revoked_at', 'bigint')
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addColumn('updated_at', 'bigint', column => column.notNull())
				.execute()
			await db.schema.createTable('account_passwords')
				.addColumn('account_id', 'text', column => column.primaryKey().references('accounts.id'))
				.addColumn('password_hash', 'text', column => column.notNull())
				.addColumn('set_at', 'bigint', column => column.notNull())
				.execute()
			await db.schema.createTable('account_identities')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('account_id', 'text', column => column.notNull().references('accounts.id'))
				.addColumn('provider', 'text', column => column.notNull())
				.addColumn('subject', 'text', column => column.notNull())
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addUniqueConstraint('account_identities_provider_subject', ['provider', 'subject'])
				.execute()
			await db.schema.createIndex('account_identities_account').on('account_identities').column('account_id').execute()
			await db.schema.createTable('account_setup_links')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('account_id', 'text', column => column.notNull().references('accounts.id'))
				.addColumn('token_hash', 'text', column => column.notNull().unique())
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addColumn('expires_at', 'bigint', column => column.notNull())
				.addColumn('used_at', 'bigint')
				.addColumn('revoked_at', 'bigint')
				.execute()
			await db.schema.createIndex('account_setup_links_account').on('account_setup_links').column('account_id').execute()
			await db.schema.createTable('account_sessions')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('account_id', 'text', column => column.notNull().references('accounts.id'))
				.addColumn('secret_hash', 'text', column => column.notNull())
				.addColumn('provider', 'text', column => column.notNull())
				.addColumn('origin', 'text', column => column.notNull())
				.addColumn('user_agent', 'text', column => column.notNull())
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addColumn('last_seen_at', 'bigint', column => column.notNull())
				.addColumn('expires_at', 'bigint', column => column.notNull())
				.addColumn('revoked_at', 'bigint')
				.execute()
			await db.schema.createIndex('account_sessions_account').on('account_sessions').column('account_id').execute()
			// audit log 不設外鍵：紀錄要比它提到的帳號、專案活得久（P0-16 的專案刪除也一樣）。
			await db.schema.createTable('audit_log')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('occurred_at', 'bigint', column => column.notNull())
				.addColumn('scope', 'text', column => column.notNull())
				.addColumn('project_id', 'text')
				.addColumn('actor_kind', 'text', column => column.notNull())
				.addColumn('actor_account_id', 'text')
				.addColumn('actor_label', 'text')
				.addColumn('action', 'text', column => column.notNull())
				.addColumn('target_kind', 'text')
				.addColumn('target_id', 'text')
				.addColumn('details', 'text')
				.execute()
			await db.schema.createIndex('audit_log_scope_occurred').on('audit_log').columns(['scope', 'occurred_at']).execute()
			await db.schema.createIndex('audit_log_target').on('audit_log').columns(['target_kind', 'target_id']).execute()
		},
	},
	{
		version: 4,
		name: 'projects',
		// 專案、職責和成員（P0-06、D117、D122、D130、D131、D136、D181）。欄位的意思見 `schema.ts`。外鍵都不設
		// ON DELETE：刪除專案時由程式依序刪掉（`src/platform/projects/service.ts`），兩種資料庫的行為一樣。
		up: async (db) => {
			await db.schema.createTable('projects')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('slug', 'text', column => column.notNull().unique())
				.addColumn('name', 'text', column => column.notNull())
				.addColumn('phase', 'text', column => column.notNull())
				.addColumn('archived_at', 'bigint')
				.addColumn('credentials_failed_at', 'bigint')
				.addColumn('deleting_at', 'bigint')
				.addColumn('created_by', 'text')
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addColumn('updated_at', 'bigint', column => column.notNull())
				.execute()
			await db.schema.createTable('project_roles')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('project_id', 'text', column => column.notNull().references('projects.id'))
				.addColumn('name', 'text', column => column.notNull())
				.addColumn('guidance', 'text', column => column.notNull())
				.addColumn('template', 'text')
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addColumn('updated_at', 'bigint', column => column.notNull())
				.addUniqueConstraint('project_roles_project_name', ['project_id', 'name'])
				// 給成員職責的複合外鍵引用：職責一定屬於同一個專案。
				.addUniqueConstraint('project_roles_project_id', ['project_id', 'id'])
				.execute()
			await db.schema.createTable('project_role_permissions')
				.addColumn('role_id', 'text', column => column.notNull().references('project_roles.id'))
				.addColumn('permission', 'text', column => column.notNull())
				.addPrimaryKeyConstraint('project_role_permissions_pk', ['role_id', 'permission'])
				.execute()
			await db.schema.createTable('project_members')
				.addColumn('project_id', 'text', column => column.notNull().references('projects.id'))
				.addColumn('account_id', 'text', column => column.notNull().references('accounts.id'))
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addPrimaryKeyConstraint('project_members_pk', ['project_id', 'account_id'])
				.execute()
			await db.schema.createIndex('project_members_account').on('project_members').column('account_id').execute()
			await db.schema.createTable('project_member_roles')
				.addColumn('project_id', 'text', column => column.notNull())
				.addColumn('account_id', 'text', column => column.notNull())
				.addColumn('role_id', 'text', column => column.notNull())
				.addPrimaryKeyConstraint('project_member_roles_pk', ['project_id', 'account_id', 'role_id'])
				.addForeignKeyConstraint('project_member_roles_member', ['project_id', 'account_id'], 'project_members', ['project_id', 'account_id'])
				.addForeignKeyConstraint('project_member_roles_role', ['project_id', 'role_id'], 'project_roles', ['project_id', 'id'])
				.execute()
			await db.schema.createIndex('project_member_roles_role').on('project_member_roles').column('role_id').execute()
			await db.schema.createIndex('audit_log_project').on('audit_log').columns(['project_id', 'scope']).execute()
		},
	},
	{
		version: 5,
		name: 'project-tokens',
		// 專案的 token（P0-07、22 §1.2；D85、D123、D179、D186）：Agent token 和個人 token。只存秘密的 SHA-256；
		// 限定的職責和選定的權限（D198）各一個表格。欄位的意思見 `schema.ts`。外鍵不設 ON DELETE：刪除專案時由
		// `hooks.deleteTables` 依序刪掉（`src/platform/projects/tokens.ts`）。限定的職責不設外鍵：職責被刪掉時那一列
		// 只是對不到任何職責，token 不會因此拿到更多權限。
		up: async (db) => {
			await db.schema.createTable('project_tokens')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('public_id', 'text', column => column.notNull().unique())
				.addColumn('project_id', 'text', column => column.notNull().references('projects.id'))
				.addColumn('account_id', 'text', column => column.notNull().references('accounts.id'))
				.addColumn('type', 'text', column => column.notNull())
				.addColumn('name', 'text', column => column.notNull())
				.addColumn('secret_hash', 'text', column => column.notNull())
				.addColumn('role_scoped', 'integer', column => column.notNull())
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addColumn('expires_at', 'bigint', column => column.notNull())
				.addColumn('last_used_at', 'bigint')
				.addColumn('revoked_at', 'bigint')
				.addColumn('revoked_by', 'text')
				.addColumn('revoked_reason', 'text')
				.execute()
			await db.schema.createIndex('project_tokens_project_account').on('project_tokens').columns(['project_id', 'account_id']).execute()
			await db.schema.createTable('project_token_roles')
				.addColumn('token_id', 'text', column => column.notNull().references('project_tokens.id'))
				.addColumn('role_id', 'text', column => column.notNull())
				.addPrimaryKeyConstraint('project_token_roles_pk', ['token_id', 'role_id'])
				.execute()
			await db.schema.createTable('project_token_permissions')
				.addColumn('token_id', 'text', column => column.notNull().references('project_tokens.id'))
				.addColumn('permission', 'text', column => column.notNull())
				.addPrimaryKeyConstraint('project_token_permissions_pk', ['token_id', 'permission'])
				.execute()
		},
	},
	{
		version: 6,
		name: 'project-repositories',
		// 專案的 G0（P0-09、D25、D27、D119、D120、D136、D171）：遠端、Workspace 路徑和加密的 Git 認證。欄位的意思見
		// `schema.ts`。`bound_key`（正規化遠端 URL 的雜湊）不重複：讀寫驗證通過時才寫入，同一個 repo 不能同時被兩個
		// 未刪除的專案綁定（封存中的也算），專案刪除時這一列跟著刪掉，之後可以重新綁定（29 §7、23 §2〔推得：D136〕）。
		// 外鍵不設 ON DELETE，刪除專案時由程式先刪（`lifecycle.ts` 的 `deleteTables`）。
		up: async (db) => {
			await db.schema.createTable('project_repositories')
				.addColumn('project_id', 'text', column => column.primaryKey().references('projects.id'))
				.addColumn('remote_url', 'text', column => column.notNull())
				.addColumn('normalized_url', 'text', column => column.notNull())
				.addColumn('bound_key', 'text', column => column.unique())
				.addColumn('workspace_path', 'text', column => column.notNull())
				.addColumn('known_hosts', 'text')
				.addColumn('default_branch', 'text')
				.addColumn('default_branch_override', 'text')
				.addColumn('backup_ref_kind', 'text')
				.addColumn('verified_at', 'bigint')
				.addColumn('connection_version', 'integer', column => column.notNull().defaultTo(0))
				.addColumn('fetch_interval_seconds', 'integer')
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addColumn('updated_at', 'bigint', column => column.notNull())
				.execute()
			await db.schema.createTable('project_git_credentials')
				.addColumn('project_id', 'text', column => column.primaryKey().references('projects.id'))
				.addColumn('kind', 'text', column => column.notNull())
				.addColumn('sealed_secret', 'text')
				.addColumn('public_key', 'text')
				.addColumn('fingerprint', 'text')
				.addColumn('username', 'text')
				.addColumn('expires_at', 'bigint')
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addColumn('updated_at', 'bigint', column => column.notNull())
				.execute()
			// P0-08 到 P0-09 之間的過渡期專案（`specdesk dev --workspace` 登記的 `local-` 加雜湊）沒有 G0 的 repo，
			// P0-09 起沒有辦法再開啟，連同它的 token（P0-07）、成員、職責和專案層級的紀錄一起刪掉（平台層級的 audit log 保留）。
			const transitional = (await db.selectFrom('projects').select('id').where('id', 'like', 'local-%').execute()).map(row => row.id)
			if (transitional.length > 0) {
				const tokens = (await db.selectFrom('project_tokens').select('id').where('project_id', 'in', transitional).execute()).map(row => row.id)
				if (tokens.length > 0) {
					await db.deleteFrom('project_token_roles').where('token_id', 'in', tokens).execute()
					await db.deleteFrom('project_token_permissions').where('token_id', 'in', tokens).execute()
					await db.deleteFrom('project_tokens').where('id', 'in', tokens).execute()
				}
				await db.deleteFrom('project_member_roles').where('project_id', 'in', transitional).execute()
				await db.deleteFrom('project_members').where('project_id', 'in', transitional).execute()
				const roles = (await db.selectFrom('project_roles').select('id').where('project_id', 'in', transitional).execute()).map(row => row.id)
				if (roles.length > 0) await db.deleteFrom('project_role_permissions').where('role_id', 'in', roles).execute()
				await db.deleteFrom('project_roles').where('project_id', 'in', transitional).execute()
				await db.deleteFrom('audit_log').where('scope', '=', 'project').where('project_id', 'in', transitional).execute()
				await db.deleteFrom('projects').where('id', 'in', transitional).execute()
			}
		},
	},
	{
		version: 7,
		name: 'operation-log',
		// 專案的操作紀錄和平台 audit log 的查詢（P0-16、22 §4、29 §2、§7、§8；D72、D128）：
		// - 透過 token 操作時記下 token 的 ID 和類型（D129 的 `via agent-token:ID`、`via personal-token:ID`）。類型建立後
		//   不能改，所以寫入當時記下來；專案刪除、token 那一列跟著刪掉之後，平台層級的紀錄照樣分得出是哪一種 token。
		// - 專案層級的紀錄另外記下 token 當時的名稱（22 §4〔推得：§1.2〕：之後改名也查得到當時叫什麼）。
		// - 既有的紀錄（`actor_label` 是 `token:<id>`）照 token 那一列補上類型；token 已經不在時類型留空。當時的名稱已經
		//   查不到，留空。
		// - 依專案、依操作的人查詢、依時間倒序分頁用的索引。
		up: async (db) => {
			await db.schema.alterTable('audit_log').addColumn('actor_token_id', 'text').execute()
			await db.schema.alterTable('audit_log').addColumn('actor_token_type', 'text').execute()
			await db.schema.alterTable('audit_log').addColumn('actor_token_name', 'text').execute()
			const viaToken = await db.selectFrom('audit_log').select(['id', 'actor_label']).where('actor_label', 'like', 'token:%').execute()
			for (const row of viaToken) {
				const tokenId = String(row.actor_label).slice('token:'.length)
				const token = await db.selectFrom('project_tokens').select('type').where('id', '=', tokenId).executeTakeFirst()
				await db.updateTable('audit_log').set({ actor_token_id: tokenId, actor_token_type: token ? String(token.type) : null }).where('id', '=', row.id as string).execute()
			}
			await db.schema.createIndex('audit_log_project_occurred').on('audit_log').columns(['project_id', 'scope', 'occurred_at']).execute()
			await db.schema.createIndex('audit_log_actor_account').on('audit_log').columns(['actor_account_id', 'occurred_at']).execute()
			await db.schema.createIndex('audit_log_actor_token').on('audit_log').column('actor_token_id').execute()
		},
	},
	{
		version: 8,
		name: 'change-sets',
		// 變更集（P0-11、23 §3–§4；D21、D87、D132、D133、D145、D176、D182、D184）：中繼資料、寫入過的人和以資源為單位的
		// 衝突。內容在 Git（變更集的 ref 和 worktree，D72），資料庫只放營運用和進行中的狀態。欄位的意思見 `schema.ts`。
		// 建立者和寫入者不設外鍵：從遠端備份還原的變更集（D184），寫入者可能對應不到這個平台的帳號。外鍵不設 ON DELETE，
		// 刪除專案時由 `lifecycle.ts` 的 `deleteTables` 依序刪掉。另外在 `project_repositories` 加上變更集備份的開關
		// （D87、D117：專案在平台上的營運設定，預設開啟；null 是預設）。
		up: async (db) => {
			await db.schema.createTable('change_sets')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('project_id', 'text', column => column.notNull().references('projects.id'))
				.addColumn('title', 'text', column => column.notNull())
				.addColumn('target_branch', 'text', column => column.notNull())
				.addColumn('base_commit', 'text', column => column.notNull())
				.addColumn('head_commit', 'text', column => column.notNull())
				.addColumn('state', 'text', column => column.notNull())
				.addColumn('draft', 'integer', column => column.notNull())
				.addColumn('write_sequence', 'integer', column => column.notNull())
				.addColumn('target_generation', 'integer', column => column.notNull())
				.addColumn('sync_count', 'integer', column => column.notNull())
				.addColumn('created_by', 'text')
				.addColumn('created_by_name', 'text', column => column.notNull())
				.addColumn('created_via', 'text', column => column.notNull())
				.addColumn('backup_digest', 'text')
				.addColumn('backed_up_at', 'bigint')
				.addColumn('backup_commit', 'text')
				.addColumn('backup_pending_commit', 'text')
				.addColumn('backup_sequence', 'integer')
				.addColumn('backup_pending_sequence', 'integer')
				.addColumn('backup_diverged_at', 'bigint')
				.addColumn('backup_diverged_commit', 'text')
				.addColumn('pending_writer', 'text')
				.addColumn('ready_at', 'bigint')
				.addColumn('restored_at', 'bigint')
				.addColumn('content_lost_at', 'bigint')
				.addColumn('salvaged_path', 'text')
				.addColumn('closed_at', 'bigint')
				.addColumn('closed_by', 'text')
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addColumn('updated_at', 'bigint', column => column.notNull())
				.execute()
			await db.schema.createIndex('change_sets_project_state').on('change_sets').columns(['project_id', 'state']).execute()
			await db.schema.createTable('change_set_authors')
				.addColumn('change_set_id', 'text', column => column.notNull().references('change_sets.id'))
				.addColumn('account_id', 'text', column => column.notNull())
				.addColumn('via', 'text', column => column.notNull())
				.addColumn('category', 'text', column => column.notNull())
				.addColumn('display_name', 'text', column => column.notNull())
				.addColumn('first_written_at', 'bigint', column => column.notNull())
				.addPrimaryKeyConstraint('change_set_authors_pk', ['change_set_id', 'account_id', 'via', 'category'])
				.execute()
			await db.schema.createTable('change_set_conflicts')
				.addColumn('change_set_id', 'text', column => column.notNull().references('change_sets.id'))
				.addColumn('path', 'text', column => column.notNull())
				.addColumn('resource_kind', 'text', column => column.notNull())
				.addColumn('resource_key', 'text', column => column.notNull())
				.addColumn('ours_ref', 'text', column => column.notNull())
				.addColumn('ours_commit', 'text', column => column.notNull())
				.addColumn('theirs_commit', 'text', column => column.notNull())
				.addColumn('detected_at', 'bigint', column => column.notNull())
				.addPrimaryKeyConstraint('change_set_conflicts_pk', ['change_set_id', 'path'])
				.execute()
			await db.schema.alterTable('project_repositories').addColumn('change_set_backups', 'integer').execute()
		},
	},
	{
		version: 9,
		name: 'change-set-approvals',
		// 進行中的核准（P0-12、22 §2.1；D124、D177、D182）：一位成員在一個變更集最多一份，帶審查人看到的寫入序號和目標世代；
		// 勾選的職責和當時的名稱另外一個表格。欄位的意思見 `schema.ts`。帳號和職責不設外鍵（職責被刪掉時核准只是不再算進去，
		// D173、D177）。外鍵不設 ON DELETE，刪除專案時由 `deleteProjectChangeSetRows` 先刪。
		up: async (db) => {
			await db.schema.createTable('change_set_approvals')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('change_set_id', 'text', column => column.notNull().references('change_sets.id'))
				.addColumn('project_id', 'text', column => column.notNull().references('projects.id'))
				.addColumn('account_id', 'text', column => column.notNull())
				.addColumn('via', 'text', column => column.notNull())
				.addColumn('display_name', 'text', column => column.notNull())
				.addColumn('write_sequence', 'integer', column => column.notNull())
				.addColumn('target_generation', 'integer', column => column.notNull())
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addUniqueConstraint('change_set_approvals_change_set_account', ['change_set_id', 'account_id'])
				.execute()
			await db.schema.createTable('change_set_approval_roles')
				.addColumn('approval_id', 'text', column => column.notNull().references('change_set_approvals.id'))
				.addColumn('role_id', 'text', column => column.notNull())
				.addColumn('role_name', 'text', column => column.notNull())
				.addPrimaryKeyConstraint('change_set_approval_roles_pk', ['approval_id', 'role_id'])
				.execute()
		},
	},
	{
		version: 10,
		name: 'change-set-merges',
		// merge（P0-13、23 §5；D22、D86、D128、D183）：正要推的 squash commit（崩潰或 push 結果不明時以遠端 Git 為準）、merge
		// 進去的 commit、目標分支上自稱是這個變更集、卻不是服務推的 commit。另外在 `project_repositories` 加上 bot 的 commit
		// 身分（23 §2 第 4 點；null 時用服務內部的身分）。欄位的意思見 `schema.ts`。
		up: async (db) => {
			await db.schema.alterTable('change_sets').addColumn('merge_pending_commit', 'text').execute()
			await db.schema.alterTable('change_sets').addColumn('merge_pending_target', 'text').execute()
			await db.schema.alterTable('change_sets').addColumn('merge_pending_base', 'text').execute()
			await db.schema.alterTable('change_sets').addColumn('merge_pending_sequence', 'integer').execute()
			await db.schema.alterTable('change_sets').addColumn('merge_pending_at', 'bigint').execute()
			await db.schema.alterTable('change_sets').addColumn('merged_commit', 'text').execute()
			await db.schema.alterTable('change_sets').addColumn('merge_claim_commit', 'text').execute()
			await db.schema.alterTable('change_sets').addColumn('merge_claims_dismissed', 'text').execute()
			await db.schema.alterTable('project_repositories').addColumn('bot_name', 'text').execute()
			await db.schema.alterTable('project_repositories').addColumn('bot_email', 'text').execute()
		},
	},
	{
		version: 11,
		name: 'branch-merges',
		// 分支模型（P0-14、23 §5.1；D83、D180、D183、D220–D222）：合併變更集是一種變更集（`kind`），記下來源分支和固定的來源
		// commit（23 §5.1〔推得：D182〕）、內容整個回到目的分支版本的時間（D208，合併變更集不能 merge，23 §5.1〔推得：D208〕）；分支合併時找到的外部 commit（D180）和它們改到的 Workspace 路徑；分支合併正要推的 merge
		// commit（崩潰或結果不明時以遠端 Git 為準，23 §5.1〔推得：D183〕）。同一組來源和目的同時只能有一個開啟中的合併變更集
		// （23 §5.1〔推得：D83、D182〕），用 partial unique index 擋住並行的建立。欄位的意思見 `schema.ts`。外鍵不設 ON DELETE，
		// 刪除專案時由 `deleteProjectChangeSetRows`、`deleteProjectBranchMergeRows` 先刪。
		up: async (db) => {
			await db.schema.alterTable('change_sets').addColumn('kind', 'text', column => column.notNull().defaultTo('change-set')).execute()
			await db.schema.alterTable('change_sets').addColumn('source_branch', 'text').execute()
			await db.schema.alterTable('change_sets').addColumn('source_commit', 'text').execute()
			await db.schema.alterTable('change_sets').addColumn('content_reset_at', 'bigint').execute()
			await db.schema.createIndex('change_sets_open_merge_pair').on('change_sets').columns(['project_id', 'source_branch', 'target_branch']).unique().where(sql.ref('state'), '=', 'open').where(sql.ref('kind'), '=', 'merge-change-set').execute()
			await db.schema.createTable('change_set_external_commits')
				.addColumn('change_set_id', 'text', column => column.notNull().references('change_sets.id'))
				.addColumn('position', 'integer', column => column.notNull())
				.addColumn('commit_id', 'text', column => column.notNull())
				.addColumn('paths', 'text', column => column.notNull())
				.addPrimaryKeyConstraint('change_set_external_commits_pk', ['change_set_id', 'position'])
				.execute()
			await db.schema.createTable('branch_merges')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('project_id', 'text', column => column.notNull().references('projects.id'))
				.addColumn('source_branch', 'text', column => column.notNull())
				.addColumn('target_branch', 'text', column => column.notNull())
				.addColumn('source_commit', 'text', column => column.notNull())
				.addColumn('base_commit', 'text', column => column.notNull())
				.addColumn('merge_commit', 'text', column => column.notNull())
				.addColumn('state', 'text', column => column.notNull())
				.addColumn('merged_by', 'text', column => column.notNull())
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addColumn('settled_at', 'bigint')
				.execute()
			await db.schema.createIndex('branch_merges_project_state').on('branch_merges').columns(['project_id', 'state']).execute()
		},
	},
	{
		version: 12,
		name: 'workspace-last-valid-settings',
		// 每個分支最後一份有效的 Workspace 設定（D225、23 §2）：分支上的設定讀不到或不合法時，核准規則、合併前的限制、長期分支和
		// merge 方向改用這一份。一個專案的一個分支一列：設定的 JSON、讀到它的 commit、第一次讀到這個 commit 的時間。欄位的意思見
		// `schema.ts`。外鍵不設 ON DELETE，刪除專案時由 `deleteProjectLastValidSettingsRows` 先刪。
		up: async (db) => {
			await db.schema.createTable('workspace_last_valid_settings')
				.addColumn('project_id', 'text', column => column.notNull().references('projects.id'))
				.addColumn('branch', 'text', column => column.notNull())
				.addColumn('commit_id', 'text', column => column.notNull())
				.addColumn('settings', 'text', column => column.notNull())
				.addColumn('recorded_at', 'bigint', column => column.notNull())
				.addPrimaryKeyConstraint('workspace_last_valid_settings_pk', ['project_id', 'branch'])
				.execute()
		},
	},
	{
		version: 13,
		name: 'review-threads',
		// 進行中的 Review 留言串（P1-10、27 §2–§4；D73、D77、D125、D126、D153、D155、D167、D247）：留言串和它的訊息。欄位的意思見
		// `schema.ts`。留言串不綁分支（27 §1），所以不設變更集的外鍵：`change_set_id` 是它屬於的變更集（D126），變更集關閉之後留言串
		// 照樣留著。帳號不設外鍵（訊息要比成員關係活得久，比照核准）。外鍵不設 ON DELETE，刪除專案時由 `deleteProjectReviewRows` 先刪。
		// 歸檔（P1-11）、mention（P1-12）、影響確認串（P1-14，用 `kind` 區分）之後各自加欄位或表格。
		up: async (db) => {
			await db.schema.createTable('review_threads')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('project_id', 'text', column => column.notNull().references('projects.id'))
				.addColumn('kind', 'text', column => column.notNull())
				.addColumn('anchor_kind', 'text', column => column.notNull())
				.addColumn('anchor_id', 'text', column => column.notNull())
				.addColumn('anchor_node_kind', 'text', column => column.notNull())
				.addColumn('state', 'text', column => column.notNull())
				.addColumn('blocking', 'integer', column => column.notNull())
				.addColumn('change_set_id', 'text')
				.addColumn('opened_branch', 'text')
				.addColumn('opened_by', 'text', column => column.notNull())
				.addColumn('opened_via', 'text', column => column.notNull())
				.addColumn('opened_by_agent', 'integer', column => column.notNull())
				.addColumn('message_count', 'integer', column => column.notNull())
				.addColumn('closed_at', 'bigint')
				.addColumn('closed_by', 'text')
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addColumn('updated_at', 'bigint', column => column.notNull())
				.execute()
			await db.schema.createIndex('review_threads_project_state').on('review_threads').columns(['project_id', 'state']).execute()
			await db.schema.createIndex('review_threads_change_set').on('review_threads').columns(['project_id', 'change_set_id']).execute()
			await db.schema.createIndex('review_threads_anchor').on('review_threads').columns(['project_id', 'anchor_kind', 'anchor_id']).execute()
			await db.schema.createTable('review_messages')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('thread_id', 'text', column => column.notNull().references('review_threads.id'))
				.addColumn('project_id', 'text', column => column.notNull().references('projects.id'))
				.addColumn('position', 'integer', column => column.notNull())
				.addColumn('kind', 'text', column => column.notNull())
				.addColumn('body', 'text', column => column.notNull())
				.addColumn('state', 'text')
				.addColumn('blocking', 'integer')
				.addColumn('author_account_id', 'text', column => column.notNull())
				.addColumn('author_via', 'text', column => column.notNull())
				.addColumn('author_name', 'text', column => column.notNull())
				.addColumn('author_token_name', 'text')
				.addColumn('author_agent', 'integer', column => column.notNull())
				.addColumn('seen_change_set_id', 'text')
				.addColumn('seen_branch', 'text')
				.addColumn('seen_commit', 'text')
				.addColumn('seen_write_sequence', 'integer')
				.addColumn('seen_anchor', 'text')
				.addColumn('seen_digest', 'text')
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addUniqueConstraint('review_messages_thread_position', ['thread_id', 'position'])
				.execute()
		},
	},
	{
		version: 14,
		name: 'change-set-closed-categories',
		// 變更集關閉（merge、放棄）時記下它改到的分類（P1-10，D167）：關閉之後 base 到 head 的 commit 可能不在（例如重新 clone），錨定在
		// `{changeSetId}` 上的留言串照這份紀錄判斷誰能定案。欄位的意思見 `schema.ts`。既有的關閉紀錄是 null（看 `changeset.merge`）。
		up: async (db) => {
			await db.schema.alterTable('change_sets').addColumn('closed_categories', 'text').execute()
		},
	},
	{
		version: 15,
		name: 'review-archive',
		// 歸檔和 Decision（P1-11、27 §4；D73–D76、D99、D265）：resolve 時記錄的 Decision（一個留言串最多一筆）；訊息在等待時間內的修改和
		// 撤回（D75）；歸檔進行中的標記和沒有自動歸檔的原因；歸檔之後的刪除標記（D75，還沒寫進 Git 的那些）。歸檔落地之後，留言串、訊息、
		// Decision 和刪除標記從資料庫刪掉（D72），之後從歸檔分支讀。欄位的意思見 `schema.ts`。刪除標記不設留言串的外鍵：它指向的留言串已經
		// 歸檔、不在資料庫裡。外鍵不設 ON DELETE，刪除專案時由 `deleteProjectReviewRows` 先刪。
		up: async (db) => {
			await db.schema.alterTable('review_threads').addColumn('archive_claim', 'text').execute()
			await db.schema.alterTable('review_threads').addColumn('archive_held', 'text').execute()
			await db.schema.alterTable('review_threads').addColumn('archive_landed', 'bigint').execute()
			await db.schema.alterTable('review_messages').addColumn('edited_at', 'bigint').execute()
			await db.schema.alterTable('review_messages').addColumn('withdrawn_at', 'bigint').execute()
			await db.schema.alterTable('review_messages').addColumn('redacted_at', 'bigint').execute()
			await db.schema.createTable('review_decisions')
				.addColumn('thread_id', 'text', column => column.primaryKey().references('review_threads.id'))
				.addColumn('project_id', 'text', column => column.notNull().references('projects.id'))
				.addColumn('body', 'text', column => column.notNull())
				.addColumn('author_account_id', 'text', column => column.notNull())
				.addColumn('author_via', 'text', column => column.notNull())
				.addColumn('author_name', 'text', column => column.notNull())
				.addColumn('author_token_name', 'text')
				.addColumn('author_agent', 'integer', column => column.notNull())
				.addColumn('seen_change_set_id', 'text')
				.addColumn('seen_branch', 'text')
				.addColumn('seen_commit', 'text')
				.addColumn('seen_write_sequence', 'integer')
				.addColumn('seen_anchor', 'text')
				.addColumn('seen_digest', 'text')
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addColumn('edited_at', 'bigint')
				.addColumn('redacted_at', 'bigint')
				.execute()
			await db.schema.createTable('review_tombstones')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('project_id', 'text', column => column.notNull().references('projects.id'))
				.addColumn('thread_id', 'text', column => column.notNull())
				.addColumn('target_position', 'integer', column => column.notNull())
				.addColumn('author_account_id', 'text', column => column.notNull())
				.addColumn('author_via', 'text', column => column.notNull())
				.addColumn('author_name', 'text', column => column.notNull())
				.addColumn('author_token_name', 'text')
				.addColumn('author_agent', 'integer', column => column.notNull())
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addColumn('archive_claim', 'text')
				.addColumn('archive_held', 'text')
				.addColumn('redact_pending', 'integer', column => column.notNull().defaultTo(0))
				.addUniqueConstraint('review_tombstones_target', ['project_id', 'thread_id', 'target_position'])
				.execute()
			await db.schema.createTable('review_archive_objects')
				.addColumn('project_id', 'text', column => column.notNull().references('projects.id'))
				.addColumn('oid', 'text', column => column.notNull())
				.addColumn('thread_id', 'text', column => column.notNull())
				.addColumn('path', 'text', column => column.notNull())
				.addColumn('doomed', 'integer', column => column.notNull().defaultTo(0))
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addPrimaryKeyConstraint('review_archive_objects_pk', ['project_id', 'oid'])
				.execute()
			await db.schema.createTable('review_archive_slots')
				.addColumn('project_id', 'text', column => column.primaryKey().references('projects.id'))
				.addColumn('last_slot', 'bigint', column => column.notNull())
				.execute()
		},
	},
	{
		version: 16,
		name: 'review-mentions-inbox',
		// mention 和收件匣（P1-12、27 §5、D150）：訊息 mention 的對象，和每個收到通知的帳號在收件匣裡的一列（mention 職責時在送出的當下
		// 展開成擁有它的成員）。欄位的意思見 `schema.ts`。兩個表格都用「留言串 ID + 訊息位置」指向訊息，不設留言串和訊息的外鍵：留言串
		// 歸檔之後從資料庫刪掉（P1-11、D72），通知要留著。收件匣的帳號設外鍵（帳號不會被刪掉）；mention 的對象（帳號或職責）不設，紀錄要比
		// 成員關係和職責活得久（職責可以刪）。刪除專案時由 `deleteProjectInboxRows` 刪掉。
		up: async (db) => {
			await db.schema.createTable('review_mentions')
				.addColumn('project_id', 'text', column => column.notNull().references('projects.id'))
				.addColumn('thread_id', 'text', column => column.notNull())
				.addColumn('message_position', 'integer', column => column.notNull())
				.addColumn('position', 'integer', column => column.notNull())
				.addColumn('target_kind', 'text', column => column.notNull())
				.addColumn('target_id', 'text', column => column.notNull())
				.addColumn('target_name', 'text', column => column.notNull())
				.addPrimaryKeyConstraint('review_mentions_pk', ['thread_id', 'message_position', 'position'])
				.execute()
			await db.schema.createIndex('review_mentions_project').on('review_mentions').columns(['project_id']).execute()
			await db.schema.createTable('inbox_items')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('project_id', 'text', column => column.notNull().references('projects.id'))
				.addColumn('account_id', 'text', column => column.notNull().references('accounts.id'))
				.addColumn('thread_id', 'text', column => column.notNull())
				.addColumn('message_position', 'integer', column => column.notNull())
				.addColumn('direct', 'integer', column => column.notNull())
				.addColumn('via_roles', 'text', column => column.notNull())
				.addColumn('read_at', 'bigint')
				.addColumn('created_at', 'bigint', column => column.notNull())
				.addUniqueConstraint('inbox_items_account_message', ['account_id', 'thread_id', 'message_position'])
				.execute()
			await db.schema.createIndex('inbox_items_recipient').on('inbox_items').columns(['project_id', 'account_id', 'id']).execute()
			await db.schema.createIndex('inbox_items_message').on('inbox_items').columns(['project_id', 'thread_id', 'message_position']).execute()
		},
	},
	{
		version: 17,
		name: 'change-set-lifecycle-renames',
		// Lifecycle 原子改名的紀錄（P1-23，D287）：變更集裡每一次改名依序一列，記 Lifecycle ID、`renames`（JSON）、改名前後的
		// 模型 digest，以及那次寫入之後的寫入序號；P1-24 依序對舊模型套用同樣的改名再比較（11 §7.6、21 §5）。紀錄跟著變更集的紀錄
		// 保留（merge、放棄之後也留著，D73）。欄位的意思見 `schema.ts`。外鍵不設 ON DELETE，刪除專案時由 `deleteProjectChangeSetRows`
		// 先刪。這個 migration 只建自己的表格，和其他 migration 沒有依賴，版本號可以直接改。
		up: async (db) => {
			await db.schema.createTable('change_set_lifecycle_renames')
				.addColumn('change_set_id', 'text', column => column.notNull().references('change_sets.id'))
				.addColumn('position', 'integer', column => column.notNull())
				.addColumn('write_sequence', 'integer', column => column.notNull())
				.addColumn('lifecycle_id', 'text', column => column.notNull())
				.addColumn('renames', 'text', column => column.notNull())
				.addColumn('digest_before', 'text', column => column.notNull())
				.addColumn('digest_after', 'text', column => column.notNull())
				.addColumn('recorded_at', 'bigint', column => column.notNull())
				.addPrimaryKeyConstraint('change_set_lifecycle_renames_pk', ['change_set_id', 'position'])
				.execute()
		},
	},
	{
		version: 18,
		name: 'review-impact-threads',
		// 影響確認串（P1-14、27 §3.1；D148、D149、D151、D152）：`review_threads` 加一欄 `impact`，放影響確認串的資料（JSON，欄位的意思見
		// `schema.ts`）。影響確認串本身就是 `kind = 'impact'` 的留言串，狀態、訊息、mention 和歸檔都沿用留言串的表格；一般的留言串是 null。
		// 只加一個可以是 null 的欄位，既有的資料不用轉換。
		up: async (db) => {
			await db.schema.alterTable('review_threads').addColumn('impact', 'text').execute()
		},
	},
	{
		version: 19,
		name: 'drop-change-set-lifecycle-renames',
		// 拿掉 Lifecycle 改名的紀錄（F-04b；D323 取代 D286、D287、D299）：Lifecycle 的元素帶內部 ID，引用方存 ID，改名只改元素的
		// `key`，不需要改名紀錄。版本 17 的 migration 已經發布，照這份清單的規則不改不刪，另外加這一個刪表；表格沒有其他表格引用它。
		up: async (db) => {
			await db.schema.dropTable('change_set_lifecycle_renames').execute()
		},
	},
	{
		version: 20,
		name: 'review-row-anchors',
		// 例子表的列當錨點（W-03f；27 §3〔共識：D357〕〔推得：D155、D329、D357〕：`{ node: <Scenario ID>, row: <列 ID> }`）：`review_threads` 加一欄
		// `anchor_row`，錨定在列上的留言串放列 ID，`anchor_id` 照舊是 Scenario 的 ID；其他留言串是 null。只加一個可以是 null 的欄位，既有的資料不用轉換。
		up: async (db) => {
			await db.schema.alterTable('review_threads').addColumn('anchor_row', 'text').execute()
		},
	},
	{
		version: 21,
		name: 'review-decision-bindings',
		// Decision 的種類和綁定（W-03h2；11 §7.4〔共識：D278、D329〕，27 §4）：`review_decisions` 加一欄 `binding`，放 `waive`、
		// `accept_as_evidence` 的種類、綁定的節點和 digest、豁免的那一個矛盾（JSON，欄位的意思見 `schema.ts`）。沒有種類的一般 Decision
		// 是 null。只加一個可以是 null 的欄位，既有的資料不用轉換。
		up: async (db) => {
			await db.schema.alterTable('review_decisions').addColumn('binding', 'text').execute()
		},
	},
	{
		version: 22,
		name: 'rejection-counts',
		// D270 的 dogfood 統計：寫入和 merge 被拒的計數表（26 §3〔共識：D283、D462〕）。只記原因代碼 × 日期 × 專案的次數，不記內容；
		// 另外記從轉移紀錄回填過哪一份（D456 (3)），同一份只回填一次。欄位的意思見 `schema.ts`。不設專案的外鍵：統計是平台層級的紀錄，
		// 比照 audit log，專案刪除之後照樣留著；dogfood 結束後整張表可以清掉（D283）。這個 migration 只建自己的表格，和其他 migration
		// 沒有依賴。
		up: async (db) => {
			await db.schema.createTable('rejection_counts')
				.addColumn('project_id', 'text', column => column.notNull())
				.addColumn('day', 'text', column => column.notNull())
				.addColumn('code', 'text', column => column.notNull())
				.addColumn('detail', 'text', column => column.notNull())
				.addColumn('count', 'bigint', column => column.notNull())
				.addPrimaryKeyConstraint('rejection_counts_pkey', ['project_id', 'day', 'code', 'detail'])
				.execute()
			await db.schema.createTable('rejection_count_backfills')
				.addColumn('id', 'text', column => column.primaryKey())
				.addColumn('project_id', 'text', column => column.notNull())
				.addColumn('applied_at', 'bigint', column => column.notNull())
				.execute()
		},
	},
	{
		version: 23,
		name: 'change-set-merge-wait',
		// 「算完後 merge」（D506；23 §5）：`change_sets` 加一欄 `merge_wait`，記誰按的、按的時候的版本，和停下來的原因（JSON，欄位的意思見
		// `schema.ts`）。沒有人按過時是 null。只加一個可以是 null 的欄位，既有的資料不用轉換。
		up: async (db) => {
			await db.schema.alterTable('change_sets').addColumn('merge_wait', 'text').execute()
		},
	},
])
