import { loadPlatformConfig } from '../../src/platform/config'
import { openDatabase } from '../../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../../src/platform/database/migrations'
import { migrateToLatest, type DatabaseMigration } from '../../src/platform/database/migrator'

/**
 * `tests/platform-database-migrations.test.ts` 的並行測試在另一個程序裡執行的 migration：讀平台設定的
 * 環境變數開啟資料庫，套用 PLATFORM_MIGRATIONS 加上一個會停住一段時間的 migration，讓兩個程序的交易
 * 重疊。結果以一行 JSON 寫到 stdout。
 */
const holdMs = Number(process.env.SPECDESK_TEST_MIGRATION_HOLD_MS ?? '300')
const slow: DatabaseMigration = {
	version: PLATFORM_MIGRATIONS.length + 1,
	name: 'test-slow',
	up: async (db) => {
		await db.schema.createTable('test_slow').addColumn('id', 'text', column => column.primaryKey()).execute()
		await new Promise(resolve => setTimeout(resolve, holdMs))
	},
}

// 子程序打包成 CommonJS（打包進去的 pg 需要 require），所以不用 top-level await。
async function main(): Promise<void> {
	const database = await openDatabase(loadPlatformConfig(process.env).database)
	try {
		const result = await migrateToLatest(database, [...PLATFORM_MIGRATIONS, slow])
		process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`)
	}
	catch (error) {
		process.stdout.write(`${JSON.stringify({ ok: false, message: error instanceof Error ? error.message : String(error) })}\n`)
		process.exitCode = 1
	}
	finally {
		await database.close()
	}
}

void main()
