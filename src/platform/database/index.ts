/**
 * 平台資料庫（29 §5、D120）的公開介面。伺服器程式用 {@link getPlatformDatabase} 取得共用的連線，
 * 透過 `database.db`（Kysely）查詢；表格型別在 `schema.ts`，migration 清單在 `migrations.ts`。
 */
export { DatabaseError, openDatabase, type DatabaseErrorCode, type DatabaseKind, type PlatformDatabase, type SqlValue } from './connection'
export { PLATFORM_MIGRATIONS } from './migrations'
export { checkSchemaState, migrateToLatest, readSchemaState, type DatabaseMigration, type MigrationDatabase, type MigrationResult, type SchemaState } from './migrator'
export { closePlatformDatabase, getPlatformDatabase, platformDatabaseReadiness, startPlatformDatabase, type DatabaseGuardResult, type PlatformDatabaseReadiness } from './runtime'
export type { PlatformSchema } from './schema'
