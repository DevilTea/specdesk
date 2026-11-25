/**
 * 平台資料庫的表格型別（29 §5、D120），給 Kysely 的 query builder 檢查欄位名稱和型別。
 *
 * 之後的工作項目（P0-05 帳號、P0-06 專案、P0-07 token、P0-16 操作紀錄）新增 migration 時，在這裡
 * 加上對應的表格。命名和型別的慣例（兩種資料庫都得到相同的結果）見 `connection.ts` 開頭的說明。
 */
export interface PlatformSchema {
	schema_migrations: SchemaMigrationsTable
	instance_lease: InstanceLeaseTable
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
