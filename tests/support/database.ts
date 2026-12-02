import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadPlatformConfig, type DatabaseConfig } from '../../src/platform/config'
import { openDatabase, type DatabaseKind, type PlatformDatabase } from '../../src/platform/database/connection'

/**
 * 平台資料庫的測試輔助（P0-04）：每個測試一個獨立的資料庫，SQLite 和 PostgreSQL 都一樣。
 *
 * - SQLite 一律測：暫時的 `SPECDESK_HOME` 裡的預設檔案，設定經過 `loadPlatformConfig`。
 * - PostgreSQL 在設定 `SPECDESK_TEST_DATABASE_URL` 時才測（CI 的 `pnpm test:postgres`）。每個測試在那個
 *   資料庫裡建立自己的 schema，連線用 `options=-c search_path=<schema>` 指向它，結束時整個 schema 刪掉；
 *   所以測試資料庫可以重複使用，也不需要建立資料庫的權限。
 * - `pnpm test:postgres` 沒有設定 `SPECDESK_TEST_DATABASE_URL` 時直接失敗，不會默默只測 SQLite。
 * - `SPECDESK_TEST_DATABASE_KINDS`（逗號分隔的 `sqlite`、`postgres`）指定這次執行要測哪幾種。沒設定時，有
 *   `SPECDESK_TEST_DATABASE_URL` 就兩種都測，否則只測 SQLite。CI 的 PostgreSQL job 設成 `postgres`：SQLite 的變體
 *   和只測 SQLite 或與資料庫種類無關的測試已經在 check job 跑過，那些測試用 `RUNS_SQLITE` 跳過。只測 PostgreSQL 的
 *   測試看 `TEST_DATABASE_KINDS.includes('postgres')`，不看網址有沒有設定，所以設成 `sqlite` 時也不跑。
 */

export const TEST_DATABASE_URL = process.env.SPECDESK_TEST_DATABASE_URL?.trim() || undefined

if (!TEST_DATABASE_URL && process.env.npm_lifecycle_event === 'test:postgres')
	throw new Error('pnpm test:postgres needs SPECDESK_TEST_DATABASE_URL, a postgres:// URL of a database the tests may create schemas in.')

/** 解析 `SPECDESK_TEST_DATABASE_KINDS`；拼錯或要測 PostgreSQL 卻沒有網址時直接失敗，不默默少測。 */
export function parseTestDatabaseKinds(value: string | undefined, url: string | undefined): readonly DatabaseKind[] {
	const requested = value?.split(',').map(kind => kind.trim()).filter(kind => kind !== '') ?? []
	if (requested.length === 0) return url ? ['sqlite', 'postgres'] : ['sqlite']
	const unknown = requested.filter(kind => kind !== 'sqlite' && kind !== 'postgres')
	if (unknown.length > 0) throw new Error(`SPECDESK_TEST_DATABASE_KINDS lists unknown database kinds: ${unknown.join(', ')} (use sqlite, postgres or both, comma-separated).`)
	if (requested.includes('postgres') && !url) throw new Error('SPECDESK_TEST_DATABASE_KINDS includes postgres, but SPECDESK_TEST_DATABASE_URL is not set.')
	return (['sqlite', 'postgres'] as const).filter(kind => requested.includes(kind))
}

/** 這次執行要測的資料庫種類。 */
export const TEST_DATABASE_KINDS: readonly DatabaseKind[] = parseTestDatabaseKinds(process.env.SPECDESK_TEST_DATABASE_KINDS, TEST_DATABASE_URL)

/**
 * 這次執行是否測 SQLite。只測 SQLite 的測試，以及 `test:postgres` 篩選到的檔案裡和資料庫種類無關的測試，用它決定要不要跑：
 * 只測 PostgreSQL 的執行（CI 的 PostgreSQL job）跳過它們，因為測 SQLite 的執行（CI 的 check job）已經跑過。
 */
export const RUNS_SQLITE = TEST_DATABASE_KINDS.includes('sqlite')

export type TestDatabaseTarget = Readonly<{
	kind: DatabaseKind
	/** 給 `openDatabase` 的設定；同一個目標可以開好幾條連線（例如測並行）。 */
	config: DatabaseConfig
	/**
	 * 這個資料庫的 `SPECDESK_DATABASE_URL` 寫法，給測試啟動的子程序（打包後的伺服器、CLI）用：SQLite 是
	 * `sqlite://<檔案>`，PostgreSQL 是帶 `search_path` 指向這個測試自己的 schema 的網址（含密碼，不要印出來）。
	 */
	url: string
	/** SQLite 時是暫時的 `SPECDESK_HOME`。 */
	home: string
	/** 開一條新的連線，`dispose` 時一起關掉。 */
	open: () => Promise<PlatformDatabase>
	/** 關掉開過的連線，刪掉暫時的資料目錄或 PostgreSQL schema。 */
	dispose: () => Promise<void>
}>

/** 建立一個空的、只給這個測試用的資料庫。 */
export async function createTestDatabase(kind: DatabaseKind): Promise<TestDatabaseTarget> {
	const home = mkdtempSync(join(tmpdir(), 'specdesk-db-test-'))
	const opened: PlatformDatabase[] = []
	let dropSchema: () => Promise<void> = async () => {}
	let config: DatabaseConfig
	if (kind === 'sqlite') {
		config = loadPlatformConfig({ SPECDESK_HOME: join(home, 'data'), SPECDESK_SECRET_KEY: process.env.SPECDESK_SECRET_KEY }).database
	}
	else {
		if (!TEST_DATABASE_URL) throw new Error('SPECDESK_TEST_DATABASE_URL is not set.')
		const schema = `specdesk_test_${randomBytes(6).toString('hex')}`
		const admin = await openDatabase(loadPlatformConfig({ SPECDESK_HOME: home, SPECDESK_SECRET_KEY: process.env.SPECDESK_SECRET_KEY, SPECDESK_DATABASE_URL: TEST_DATABASE_URL }).database)
		try {
			await admin.db.schema.createSchema(schema).execute()
		}
		finally {
			await admin.close()
		}
		const url = new URL(TEST_DATABASE_URL)
		url.searchParams.set('options', `-c search_path=${schema}`)
		config = loadPlatformConfig({ SPECDESK_HOME: home, SPECDESK_SECRET_KEY: process.env.SPECDESK_SECRET_KEY, SPECDESK_DATABASE_URL: url.href }).database
		dropSchema = async () => {
			const cleanup = await openDatabase(loadPlatformConfig({ SPECDESK_HOME: home, SPECDESK_SECRET_KEY: process.env.SPECDESK_SECRET_KEY, SPECDESK_DATABASE_URL: TEST_DATABASE_URL }).database)
			try {
				await cleanup.db.schema.dropSchema(schema).ifExists().cascade().execute()
			}
			finally {
				await cleanup.close()
			}
		}
	}
	return {
		kind,
		config,
		url: config.kind === 'sqlite' ? `sqlite://${config.path}` : config.url.reveal(),
		home,
		open: async () => {
			const database = await openDatabase(config)
			opened.push(database)
			return database
		},
		dispose: async () => {
			await Promise.all(opened.map(database => database.close()))
			await dropSchema()
			rmSync(home, { recursive: true, force: true })
		},
	}
}
