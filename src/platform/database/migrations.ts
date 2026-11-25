import type { DatabaseMigration } from './migrator'

/**
 * 平台資料庫的 migration 清單，依版本排列（`migrator.ts`）。
 *
 * - 新的 migration 加在最後，版本是上一個加 1；已經發布的 migration 不能修改或刪除，要改就再加一個。
 * - 只用兩種資料庫共通的 SQL 和型別（`connection.ts` 開頭的慣例）；CI 在 SQLite 和 PostgreSQL 兩邊
 *   都跑同一份清單（D120）。
 * - 帳號、專案、token、操作紀錄的表格由各自的工作項目（P0-05、P0-06、P0-07、P0-16）加入。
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
])
