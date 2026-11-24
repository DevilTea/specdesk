import { sql, type Kysely } from 'kysely'

import { DatabaseError, describeError, type PlatformDatabase, type SqlValue } from './connection'
import type { PlatformSchema } from './schema'

/**
 * 平台資料庫自己的 schema migration（29 §5、D120）。和 Workspace 的 schema 升級（D62）無關。
 *
 * - 每個 migration 有從 1 開始連續的整數版本和名稱，依版本順序套用；只往前，沒有 down。要回到舊版本
 *   就還原備份。
 * - 每個 migration 各自在一個交易裡執行，和它在 `schema_migrations` 的紀錄一起 commit；失敗時整個
 *   交易 rollback，資料庫停在前一個版本。SQLite 和 PostgreSQL 的 DDL 都可以在交易裡 rollback。
 * - 版本 1 建立 `schema_migrations` 本身，所以沒有這個表格的資料庫就是版本 0。
 * - 資料庫裡有程式不認得的較新版本時拒絕（{@link DatabaseError} `database.schema_newer`），什麼都不改；
 *   已套用的版本和程式裡的名稱不同，或版本不連續時也拒絕（`database.schema_mismatch`）。
 * - 並行：同一個資料目錄只有一個實例（D191），伺服器啟動時也只跑一次（`runtime.ts`）。萬一兩個程序同時
 *   套用同一個版本，`schema_migrations` 的主鍵保證只有一邊 commit；另一邊的交易失敗、rollback，
 *   重新讀取版本後發現已經套用就繼續。這裡不用資料庫專屬的鎖（D120）。
 * - 等鎖有上限：PostgreSQL 每一步設定 `lock_timeout`（{@link MIGRATION_LOCK_TIMEOUT_MS}），SQLite 由 busy
 *   timeout 負責，所以啟動不會無限期卡在 migration。這裡不設 `statement_timeout`：之後可能有需要較久的資料
 *   搬移，而一般查詢的時間上限要依各自的用途決定，交給用到的工作項目。
 */

/**
 * migration 看到的資料庫。migration 寫的是它那個時間點的 schema，不能用之後會改變的 `PlatformSchema`，
 * 所以表格和欄位名稱不限定；欄位的值限定成兩種資料庫都能原樣存取的 {@link SqlValue}，寫入 Date 或
 * boolean 這類值在型別檢查時就會被擋下。
 */
export type MigrationDatabase = Kysely<Record<string, Record<string, SqlValue>>>

export type DatabaseMigration = Readonly<{
	version: number
	/** 給人看的名稱，例如 `accounts`；套用後記在資料庫裡，之後不能改。 */
	name: string
	/** 只用兩種資料庫共通的 SQL（見 `connection.ts` 開頭的慣例）。`db` 是這個 migration 的交易。 */
	up: (db: MigrationDatabase) => Promise<void>
}>

export type AppliedMigration = Readonly<{ version: number; name: string; appliedAt: string }>

export type SchemaState = Readonly<{
	/** 目前的版本；沒有 `schema_migrations` 表格時是 0。 */
	version: number
	applied: readonly AppliedMigration[]
}>

export type MigrationResult = Readonly<{
	from: number
	to: number
	/** 這次套用的版本。 */
	applied: readonly number[]
}>

export const MIGRATIONS_TABLE = 'schema_migrations'

/** 程式裡的 migration 清單必須是從 1 開始連續的版本、名稱不重複；不符合是程式的錯誤。 */
export function validateMigrations(migrations: readonly DatabaseMigration[]): void {
	const names = new Set<string>()
	migrations.forEach((migration, index) => {
		if (migration.version !== index + 1) throw new Error(`Database migration #${index + 1} has version ${migration.version}; versions must be consecutive from 1.`)
		if (!/^[a-z0-9][a-z0-9-]*$/u.test(migration.name)) throw new Error(`Database migration ${migration.version} has an invalid name ${JSON.stringify(migration.name)}.`)
		if (names.has(migration.name)) throw new Error(`Database migration name ${migration.name} is used twice.`)
		names.add(migration.name)
	})
}

/**
 * 目前資料庫的版本和已套用的 migration。不建立任何東西。`executor` 預設是資料庫本身，也可以是一個交易。
 */
export async function readSchemaState(database: PlatformDatabase, executor: Kysely<PlatformSchema> = database.db): Promise<SchemaState> {
	if (!await migrationsTableExists(database, executor)) return Object.freeze({ version: 0, applied: Object.freeze([]) })
	const rows = await executor.selectFrom(MIGRATIONS_TABLE).select(['version', 'name', 'applied_at']).orderBy('version').execute()
	const applied = rows.map(row => Object.freeze({ version: Number(row.version), name: row.name, appliedAt: row.applied_at }))
	return Object.freeze({ version: applied.at(-1)?.version ?? 0, applied: Object.freeze(applied) })
}

/**
 * 是否已經有 `schema_migrations`。這和 {@link inMigrationTransaction} 的 `lock_timeout` 是 migration 裡僅有的
 * 方言專屬 SQL：兩種資料庫查詢表格目錄的方式不同。PostgreSQL 查目前 search_path 的第一個 schema，
 * 也就是建立表格的地方。
 */
async function migrationsTableExists(database: PlatformDatabase, executor: Kysely<PlatformSchema>): Promise<boolean> {
	const query = database.kind === 'sqlite'
		? sql<{ present: number }>`select count(*) as present from sqlite_master where type = 'table' and name = ${MIGRATIONS_TABLE}`
		: sql<{ present: number }>`select count(*) as present from information_schema.tables where table_schema = current_schema() and table_name = ${MIGRATIONS_TABLE}`
	const { rows } = await query.execute(executor)
	return Number(rows[0]?.present ?? 0) > 0
}

/**
 * migration 每一步等鎖最多多久（毫秒）。PostgreSQL 上其他連線（例如正在執行的 pg_dump、沒結束的 psql 交易）
 * 拿著表格的鎖時，migration 會一直等；超過這個時間就失敗，伺服器以狀態碼 2 結束，不會無限期卡在啟動中。
 * SQLite 由 busy timeout 負責（`connection.ts`）。
 */
export const MIGRATION_LOCK_TIMEOUT_MS = 30_000

/** 在交易裡執行 migration 的一步；PostgreSQL 上先設定這個交易的 `lock_timeout`。 */
async function inMigrationTransaction<T>(database: PlatformDatabase, lockTimeoutMs: number, run: (transaction: Kysely<PlatformSchema>) => Promise<T>): Promise<T> {
	return await database.db.transaction().execute(async (transaction) => {
		if (database.kind === 'postgres') await sql.raw(`set local lock_timeout = ${Math.trunc(lockTimeoutMs)}`).execute(transaction)
		return await run(transaction)
	})
}

/**
 * 資料庫的狀態和程式的 migration 清單是否相容：資料庫的版本不能比程式新，已套用的版本要連續而且名稱
 * 相同。不相容時丟出 {@link DatabaseError}。
 */
export function checkSchemaState(state: SchemaState, migrations: readonly DatabaseMigration[], display: string): void {
	const known = migrations.length
	if (state.version > known)
		throw new DatabaseError('database.schema_newer', `The database ${display} is at schema version ${state.version}, newer than this specdesk knows (version ${known}). A newer specdesk has used it; run that version, or restore a backup taken before the upgrade.`)
	state.applied.forEach((applied, index) => {
		const expected = migrations[index]!
		if (applied.version !== index + 1)
			throw new DatabaseError('database.schema_mismatch', `The database ${display} records schema version ${applied.version} where version ${index + 1} was expected; its migration history is not one this specdesk produced.`)
		if (applied.name !== expected.name)
			throw new DatabaseError('database.schema_mismatch', `The database ${display} records schema version ${applied.version} as ${JSON.stringify(applied.name)}, but this specdesk names it ${JSON.stringify(expected.name)}; its migration history is not one this specdesk produced.`)
	})
}

export type MigrateOptions = Readonly<{
	/** 套用時間；測試可以替換。 */
	now?: () => Date
	/** 每一步等鎖最多多久（毫秒），預設 {@link MIGRATION_LOCK_TIMEOUT_MS}；只對 PostgreSQL 有作用。 */
	lockTimeoutMs?: number
}>

/**
 * 把資料庫升到程式知道的最新版本。已經是最新時什麼都不做。資料庫比程式新，或歷史不符時，在改任何東西之前
 * 拒絕。某個 migration 失敗時，那個 migration 整個 rollback，之前已經套用的保留，丟出
 * `database.migration_failed`；rollback 本身也失敗時，錯誤仍然以 migration 的錯誤為主（`cause`），
 * 訊息另外附上 rollback 的錯誤。
 */
export async function migrateToLatest(database: PlatformDatabase, migrations: readonly DatabaseMigration[], options: MigrateOptions = {}): Promise<MigrationResult> {
	validateMigrations(migrations)
	const now = options.now ?? (() => new Date())
	const lockTimeoutMs = options.lockTimeoutMs ?? MIGRATION_LOCK_TIMEOUT_MS
	const readState = () => inMigrationTransaction(database, lockTimeoutMs, transaction => readSchemaState(database, transaction))
	let initial: SchemaState
	try {
		initial = await readState()
	}
	catch (error) {
		throw new DatabaseError('database.unavailable', `Could not read the schema version of the database ${database.display}: ${describeError(error)}`, { cause: error })
	}
	checkSchemaState(initial, migrations, database.display)
	const applied: number[] = []
	for (const migration of migrations.slice(initial.version)) {
		// Kysely 在 rollback 失敗時丟出的是 rollback 的錯誤，所以先記下 migration 自己的錯誤。
		let failure: { error: unknown } | undefined
		try {
			await inMigrationTransaction(database, lockTimeoutMs, async (transaction) => {
				try {
					await migration.up(transaction as unknown as MigrationDatabase)
					await transaction.insertInto(MIGRATIONS_TABLE).values({ version: migration.version, name: migration.name, applied_at: now().toISOString() }).execute()
				}
				catch (error) {
					failure = { error }
					throw error
				}
			})
			applied.push(migration.version)
		}
		catch (error) {
			// 另一個程序可能剛好套用了同一個版本（主鍵或 DDL 衝突）；那樣的話繼續下一個版本。
			const current = await readState().catch(() => undefined)
			if (current && current.version >= migration.version && current.applied[migration.version - 1]?.name === migration.name) continue
			const original = failure ? failure.error : error
			const rollbackError = failure && error !== failure.error ? error : undefined
			const outcome = rollbackError === undefined
				? 'failed and was rolled back'
				: `failed, and rolling it back also failed (${describeError(rollbackError)}); the database discards a transaction that was never committed`
			throw new DatabaseError('database.migration_failed', `Database migration ${migration.version} (${migration.name}) ${outcome}; the database ${database.display} stays at schema version ${current?.version ?? migration.version - 1}: ${describeError(original)}`, { cause: original })
		}
	}
	const final = await readState()
	checkSchemaState(final, migrations, database.display)
	return Object.freeze({ from: initial.version, to: final.version, applied: Object.freeze(applied) })
}
