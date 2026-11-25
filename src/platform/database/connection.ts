import { closeSync, constants, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'

import { CompiledQuery, Kysely, PostgresDialect, sql, SqliteDialect, SqliteDriver, type DatabaseConnection, type Driver, type SqliteDatabase, type SqliteDialectConfig, type SqliteStatement } from 'kysely'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'

import { diagnostics } from '../../logging/diagnostics'
import { redactCredentials } from '../../server/access/credentials'
import type { DatabaseConfig } from '../config'
import type { PlatformSchema } from './schema'

/**
 * 平台資料庫的連線（29 §5、D120）：SQLite 和 PostgreSQL 都透過 Kysely 存取，只用兩者共通的 SQL。
 * 選哪一種由平台設定的 `SPECDESK_DATABASE_URL` 決定（`config.ts`）；沒有設定時是資料目錄裡的
 * `specdesk.sqlite`。
 *
 * 函式庫：
 * - SQLite 用 Node.js 內建的 `node:sqlite`，不需要原生模組的編譯，套件、Nitro 輸出和容器映像都不必
 *   另外處理；Kysely 內建的 SqliteDialect 原本是給 better-sqlite3 的，這裡用一層很薄的轉接
 *   （{@link adaptNodeSqlite}）。
 * - PostgreSQL 用 `pg`（純 JavaScript）。只在設定成 PostgreSQL 時才載入。
 *
 * 兩種資料庫要得到相同結果的慣例（之後的 migration 和查詢都要遵守）：
 * - 表格和欄位名稱用 snake_case。
 * - 型別只用 `text`、`integer`、`bigint`、`double precision`、`bytea` 這幾種，兩邊都接受同樣的型別名稱
 *   （SQLite 依名稱決定 affinity，`bytea` 的值照樣存成 blob）。
 *   `bigint`（例如毫秒時間戳記、`count(*)`）在 PostgreSQL 也讀成 number（{@link parseInt8}），超過
 *   `Number.MAX_SAFE_INTEGER` 時查詢失敗；SQLite 那邊 `node:sqlite` 同樣會拒絕。
 * - 不用 `boolean`：SQLite 讀回 0/1、PostgreSQL 讀回 true/false。用 `integer` 存 0 或 1。
 * - 不用 `timestamp`、`numeric`、`json`：PostgreSQL 分別讀回 Date、字串、物件，SQLite 讀回字串或數字。
 *   時間存 ISO 8601 UTC 字串或毫秒的 `bigint`，JSON 存 `text`。
 * - 主鍵用應用程式配發的 ID（`text`），不用自動遞增：兩邊的自動遞增語法不同。
 * - `like` 在 SQLite 不分英文大小寫、在 PostgreSQL 分；文字欄位的排序依 PostgreSQL 資料庫的 collation
 *   而定，可能和 SQLite 的位元組順序不同。需要穩定的順序時用整數或 ID 排序。
 * - `bytea` 在 SQLite 讀回 Uint8Array，PostgreSQL 讀回 Buffer（Uint8Array 的子類別）。
 * - 參數只能是 {@link SqlValue}：null、number、bigint、string、Uint8Array 這類 binary。Date、boolean、物件要
 *   先自己轉換；SQLite 遇到其他型別時查詢失敗（{@link checkSqliteParameters}）。
 * - `sum()`、`avg()` 在 PostgreSQL 回傳 numeric（pg 讀成字串，例如 `sum(bigint)`、整數的 `avg`），SQLite
 *   回傳數字。一律在 SQL 裡明確轉型：`sum` 轉成 `bigint`、`avg` 轉成 `double precision`（Kysely 寫成
 *   `eb.cast(eb.fn.sum(...), 'bigint')`），兩邊都讀回 number。
 *
 * 並行控制：
 * - 鎖由應用層管理（D120），並行控制不依賴 SQLite 的檔案鎖。同一個資料目錄只有一個實例（D191，實例守衛是
 *   P0-08）；程序內 SQLite 只有一條連線，Kysely 依序執行每個查詢和交易。
 * - SQLite 的交易用 `BEGIN IMMEDIATE`，開始時就取得寫入鎖（{@link ImmediateSqliteDialect}）。預設的 deferred
 *   交易先讀後寫時，只要中間有其他連線 commit，寫入就立刻以 SQLITE_BUSY_SNAPSHOT 失敗，不會等 busy timeout。
 * - busy timeout 只在同一個資料庫檔案有其他程序的連線時才有作用：最多等 {@link SQLITE_BUSY_TIMEOUT_MS}，
 *   超過就失敗。`node:sqlite` 是同步 API，等待期間整個伺服器的事件迴圈也會停住。
 * - 伺服器執行時，CLI 等其他程序能不能寫入同一個資料庫，由 P0-05、P0-08 決定，這裡不預設答案。
 */

export type DatabaseKind = DatabaseConfig['kind']

/** 開啟後的平台資料庫。整個伺服器程序共用一個（`runtime.ts`）。 */
export type PlatformDatabase = Readonly<{
	kind: DatabaseKind
	/** 可以顯示、寫進 log 的位置：SQLite 是檔案路徑，PostgreSQL 是遮蔽密碼和查詢參數後的網址。 */
	display: string
	db: Kysely<PlatformSchema>
	/** 關閉連線（SQLite 關檔，PostgreSQL 結束連線池）。重複呼叫沒有作用。 */
	close: () => Promise<void>
}>

export type DatabaseErrorCode
	= | 'database.unavailable'
		| 'database.unsuitable_sqlite'
		| 'database.schema_newer'
		| 'database.schema_older'
		| 'database.schema_mismatch'
		| 'database.migration_failed'

/**
 * 資料庫層的錯誤。訊息只會帶 {@link PlatformDatabase.display} 這類遮蔽過的位置，不帶資料庫網址或密碼；
 * 連線相關的錯誤不保留原始的 `cause`，避免印出整個錯誤物件時帶出設定。
 */
export class DatabaseError extends Error {
	readonly code: DatabaseErrorCode

	constructor(code: DatabaseErrorCode, message: string, options?: ErrorOptions) {
		super(message, options)
		this.name = 'DatabaseError'
		this.code = code
	}
}

/** SQLite 的 busy timeout（毫秒）。 */
export const SQLITE_BUSY_TIMEOUT_MS = 5_000

/** PostgreSQL 連線池的設定。SSL 和其他連線參數由網址決定（例如 `?sslmode=verify-full`）。 */
export const POSTGRES_POOL_OPTIONS = Object.freeze({
	/** 同時最多幾條連線。單一實例（D120）的負載不大，10 條足夠。 */
	max: 10,
	/** 閒置多久之後關掉連線（毫秒）。 */
	idleTimeoutMillis: 30_000,
	/** 取得連線最多等多久（毫秒）；資料庫連不上時啟動不會一直卡住。 */
	connectionTimeoutMillis: 10_000,
})

const POSTGRES_INT8_OID = 20

/** PostgreSQL 的 `bigint`（int8）讀成 number；超過安全整數範圍時讓查詢失敗，不默默失去精確度。 */
export function parseInt8(value: string): number {
	const parsed = Number(value)
	if (!Number.isSafeInteger(parsed)) throw new RangeError(`A bigint value is outside the safe integer range: ${value}`)
	return parsed
}

/** 兩種資料庫都能原樣存取的參數值（見開頭的慣例）。 */
export type SqlValue = string | number | bigint | Uint8Array | null

function describeParameterType(value: unknown): string {
	if (value === null || typeof value !== 'object') return typeof value
	return (value as object).constructor?.name ?? 'object'
}

/**
 * `node:sqlite` 只接受 null、number、bigint、string 和 binary（ArrayBufferView）。其他值不能直接交給它：
 * 第一個參數是物件（例如 Date）時，會被當成具名參數的對照表，後面的值整個往前移一格，寫進錯的欄位卻不報錯。
 * 所以交給 `node:sqlite` 之前逐一檢查，不合法就丟出錯誤。
 */
export function checkSqliteParameters(parameters: ReadonlyArray<unknown>): SQLInputValue[] {
	parameters.forEach((value, index) => {
		if (value === null || typeof value === 'number' || typeof value === 'bigint' || typeof value === 'string' || ArrayBuffer.isView(value)) return
		throw new TypeError(`SQL parameter ${index + 1} is a ${describeParameterType(value)}, which the platform database does not store as is; pass null, a number, a bigint, a string or a Uint8Array (store a Date as an ISO 8601 string or epoch milliseconds, a boolean as 0 or 1, JSON as text).`)
	})
	return parameters as SQLInputValue[]
}

/** SQLite 的交易用 `BEGIN IMMEDIATE`（見開頭的「並行控制」）。 */
class ImmediateSqliteDriver extends SqliteDriver {
	override async beginTransaction(connection: DatabaseConnection): Promise<void> {
		await connection.executeQuery(CompiledQuery.raw('begin immediate'))
	}
}

export class ImmediateSqliteDialect extends SqliteDialect {
	readonly #config: SqliteDialectConfig

	constructor(config: SqliteDialectConfig) {
		super(config)
		this.#config = config
	}

	override createDriver(): Driver {
		return new ImmediateSqliteDriver(this.#config)
	}
}

/**
 * PostgreSQL 連線池的額外設定，給需要和一般查詢分開的連線（實例守衛的租約，`instance-guard/runtime.ts`）：
 * 連線數上限、查詢逾時（pg 在 client 端計時，資料庫沒有回應時也會結束）、TCP keepAlive。SQLite 不使用。
 */
export type PostgresConnectionOptions = Readonly<{ max?: number; queryTimeoutMs?: number; keepAlive?: boolean }>

/** 依設定開啟平台資料庫，並確認連得上、設定正確。還不會執行 migration（`migrator.ts`）。 */
export async function openDatabase(config: DatabaseConfig, postgres: PostgresConnectionOptions = {}): Promise<PlatformDatabase> {
	return config.kind === 'sqlite' ? await openSqlite(config.path) : await openPostgres(config, postgres)
}

/**
 * Kysely 的 SqliteDialect 需要 better-sqlite3 形狀的物件；`node:sqlite` 的差別在參數用展開的方式傳（先經過
 * {@link checkSqliteParameters}），以及沒有 `reader` 屬性（改用 `columns()` 判斷這個敘述會不會回傳資料列，
 * `RETURNING` 也算）。
 */
export function adaptNodeSqlite(database: DatabaseSync): SqliteDatabase {
	return {
		close: () => {
			if (database.isOpen) database.close()
		},
		prepare: (text: string): SqliteStatement => {
			const statement = database.prepare(text)
			return {
				get reader() {
					return statement.columns().length > 0
				},
				all: parameters => statement.all(...checkSqliteParameters(parameters)),
				run: parameters => statement.run(...checkSqliteParameters(parameters)),
				iterate: parameters => statement.iterate(...checkSqliteParameters(parameters)),
			}
		},
	}
}

/**
 * SQLite 的設定（每次開啟都設定並檢查）：
 * - `journal_mode = WAL`：寫入不會擋住讀取，崩潰後由 SQLite 自己復原；資料目錄要在本機磁碟上
 *   （WAL 不支援網路檔案系統），這和 clone、worktree 的要求相同（29 §5）。
 * - `synchronous = FULL`：每次 commit 都同步到磁碟，斷電也不會失去已經 commit 的交易。寫入量小，
 *   這點成本換到的是操作紀錄和 session 的耐久性。
 * - `foreign_keys = ON`：SQLite 預設不檢查外鍵；打開後和 PostgreSQL 的行為一致。
 * - `busy_timeout`：{@link SQLITE_BUSY_TIMEOUT_MS}。
 * - 雙引號只代表識別名稱（`node:sqlite` 的預設），和 PostgreSQL 一致。
 *
 * 新建的資料庫檔案權限是 0600，放它的目錄不存在時以 0700 建立（資料庫裡有 session 和加密的憑證）。
 * SQLite 建立的 `-wal`、`-shm` 檔案沿用資料庫檔案的權限。
 */
async function openSqlite(path: string): Promise<PlatformDatabase> {
	const { DatabaseSync } = await import('node:sqlite')
	let database: DatabaseSync
	try {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
		createPrivateFile(path)
		database = new DatabaseSync(path, {
			enableForeignKeyConstraints: true,
			enableDoubleQuotedStringLiterals: false,
			timeout: SQLITE_BUSY_TIMEOUT_MS,
		})
	}
	catch (error) {
		throw new DatabaseError('database.unavailable', `Could not open the SQLite database ${path}: ${describeError(error)}`)
	}
	try {
		await configureSqlite(database, path)
	}
	catch (error) {
		database.close()
		if (error instanceof DatabaseError) throw error
		throw new DatabaseError('database.unavailable', `Could not open the SQLite database ${path}: ${describeError(error)}`)
	}
	const db = new Kysely<PlatformSchema>({ dialect: new ImmediateSqliteDialect({ database: adaptNodeSqlite(database) }) })
	return Object.freeze({ kind: 'sqlite', display: path, db, close: once(() => db.destroy()) })
}

function createPrivateFile(path: string): void {
	try {
		closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600))
	}
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
	}
}

/** SQLite 的 SQLITE_BUSY、SQLITE_LOCKED（含延伸代碼）。 */
function isSqliteBusy(error: unknown): boolean {
	const code = (error as { errcode?: unknown } | undefined)?.errcode
	return typeof code === 'number' && [5, 6].includes(code & 0xff)
}

async function configureSqlite(database: DatabaseSync, path: string): Promise<void> {
	const pragma = (statement: string): unknown => {
		const row = database.prepare(`PRAGMA ${statement}`).get() as Record<string, unknown> | undefined
		return row === undefined ? undefined : Object.values(row)[0]
	}
	// 切換成 WAL 需要獨占資料庫檔案，而且 SQLite 不會為這個動作呼叫 busy handler：兩個程序同時開啟一個全新的
	// 資料庫時，後到的會立刻得到「database is locked」。所以在 busy timeout 的時間內自己重試。
	const deadline = Date.now() + SQLITE_BUSY_TIMEOUT_MS
	let journalMode: unknown
	for (;;) {
		try {
			journalMode = pragma('journal_mode = WAL')
			break
		}
		catch (error) {
			if (!isSqliteBusy(error) || Date.now() >= deadline) throw error
			await new Promise(resolve => setTimeout(resolve, 25))
		}
	}
	pragma('synchronous = FULL')
	pragma('foreign_keys = ON')
	pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`)
	const problems: string[] = []
	if (String(journalMode).toLowerCase() !== 'wal') problems.push(`journal_mode is ${String(journalMode)}, not wal (keep the data directory on a local disk)`)
	if (pragma('synchronous') !== 2) problems.push('synchronous is not FULL')
	if (pragma('foreign_keys') !== 1) problems.push('foreign keys are not enforced')
	if (pragma('busy_timeout') !== SQLITE_BUSY_TIMEOUT_MS) problems.push('busy_timeout was not applied')
	if (problems.length > 0) throw new DatabaseError('database.unsuitable_sqlite', `The SQLite database ${path} cannot be used: ${problems.join('; ')}.`)
}

async function openPostgres(config: Extract<DatabaseConfig, { kind: 'postgres' }>, extra: PostgresConnectionOptions): Promise<PlatformDatabase> {
	const { default: pg } = await import('pg')
	const scrub = (text: string) => scrubDatabaseSecrets(text, config.url.reveal())
	const pool = new pg.Pool({
		connectionString: config.url.reveal(),
		application_name: 'specdesk',
		...POSTGRES_POOL_OPTIONS,
		...(extra.max === undefined ? {} : { max: extra.max }),
		...(extra.queryTimeoutMs === undefined ? {} : { query_timeout: extra.queryTimeoutMs }),
		...(extra.keepAlive ? { keepAlive: true } : {}),
		types: {
			getTypeParser: ((oid: number, format?: 'text' | 'binary') => oid === POSTGRES_INT8_OID && format !== 'binary' ? parseInt8 : pg.types.getTypeParser(oid, format)) as typeof pg.types.getTypeParser,
		},
	})
	// 連線斷掉（資料庫重新啟動、連線被終止）時，pg 在 client 上發出 error 事件；沒有人接的話整個程序會結束。
	// pg-pool 只替閒置的 client 接這個事件，借出去的沒有，所以每條新連線都自己接：記一筆 log，進行中的查詢照樣
	// 以錯誤結束，壞掉的連線歸還時由 pg-pool 丟掉。閒置的 client 出錯時，pg-pool 另外在連線池上發出同一個錯誤；
	// 那邊已經記過 log，只要接住，不讓程序結束。
	pool.on('connect', (client) => {
		client.on('error', error => diagnostics.warn(`specdesk: a PostgreSQL connection to ${config.display} failed: ${scrub(describeError(error))}`))
	})
	pool.on('error', () => {})
	const db = new Kysely<PlatformSchema>({ dialect: new PostgresDialect({ pool }) })
	try {
		await sql`select 1`.execute(db)
	}
	catch (error) {
		await db.destroy().catch(() => {})
		throw new DatabaseError('database.unavailable', `Could not connect to the PostgreSQL database ${config.display}: ${scrub(describeError(error))}`)
	}
	return Object.freeze({ kind: 'postgres', display: config.display, db, close: once(() => db.destroy()) })
}

/**
 * 錯誤的文字說明：訊息和錯誤代碼。連線錯誤常是 AggregateError（IPv4、IPv6 各試一次），訊息本身是空的，
 * 所以一併列出裡面的錯誤。
 */
export function describeError(error: unknown): string {
	if (error instanceof AggregateError && error.errors.length > 0)
		return [...new Set(error.errors.map(describeError))].join('; ')
	if (error instanceof Error) {
		const code = (error as { code?: unknown }).code
		const message = error.message || error.name
		return typeof code === 'string' && !message.includes(code) ? `${message} (${code})` : message
	}
	return String(error)
}

/**
 * 從要顯示的文字裡移除資料庫網址和 `user:password@`，再套用一般的憑證遮蔽。pg 的錯誤訊息本身不帶密碼，
 * 這是多一層保險。不單獨遮蔽密碼本身，理由見 `config.ts` 的 `readDatabase`。
 */
export function scrubDatabaseSecrets(text: string, url: string): string {
	let scrubbed = text.split(url).join('<redacted>')
	const userinfo = /^[^:]+:\/\/([^@/?#]*:[^@/?#]*)@/u.exec(url)?.[1]
	if (userinfo) scrubbed = scrubbed.split(`${userinfo}@`).join('<redacted>@')
	return redactCredentials(scrubbed)
}

function once(run: () => Promise<void>): () => Promise<void> {
	let pending: Promise<void> | undefined
	return () => (pending ??= run())
}
