import type { DatabaseConfig } from '../config'
import { openDatabase, type PlatformDatabase } from './connection'
import { PLATFORM_MIGRATIONS } from './migrations'
import { migrateToLatest, type DatabaseMigration, type MigrateOptions, type MigrationResult } from './migrator'

/**
 * 伺服器程序共用的平台資料庫：啟動時開啟一次並執行 migration（`server/plugins/02-database.ts`），
 * 關閉伺服器時關掉。之後的工作項目用 {@link getPlatformDatabase} 取得同一個連線。
 */

export type StartedPlatformDatabase = Readonly<{ database: PlatformDatabase; migration: MigrationResult }>

/** {@link platformDatabaseReadiness} 的結果：還沒啟動、開啟或 migration 中、可以使用、啟動失敗。 */
export type PlatformDatabaseReadiness = 'not_started' | 'starting' | 'ready' | 'failed'

let started: Promise<StartedPlatformDatabase> | undefined
let readiness: PlatformDatabaseReadiness = 'not_started'

/**
 * `StartOptions.guard` 的結果：租約表格還不存在，或已經取得租約。取得時附上釋放的方法，啟動在之後失敗時
 * （migration 失敗、資料庫比程式新）先用它釋放租約，再關資料庫，免得重新啟動要等租約到期。
 */
export type DatabaseGuardResult
	= | Readonly<{ status: 'table_missing' }>
		| Readonly<{ status: 'acquired'; release: () => Promise<void> }>

export type StartOptions = Readonly<{
	/** 測試可以換成自己的 migration 清單；預設是 {@link PLATFORM_MIGRATIONS}。 */
	migrations?: readonly DatabaseMigration[]
	/** 交給 {@link migrateToLatest} 的選項。 */
	migrate?: MigrateOptions
	/**
	 * 實例守衛的資料庫租約（D194，`src/platform/instance-guard/`）。開啟連線之後、migration 之前呼叫：
	 * migration 會寫入資料庫，必須先確認沒有其他實例在用。回傳 `table_missing` 表示租約表格還不存在
	 * （全新的資料庫，或比租約更早的版本），這時先 migration 再呼叫一次，第二次必須取得租約。
	 * 拒絕時丟出錯誤，連線關閉，什麼都不改。取得之後啟動失敗時，先呼叫 `release` 再關連線。
	 */
	guard?: (database: PlatformDatabase) => Promise<DatabaseGuardResult>
}>

/**
 * 開啟平台資料庫並升到最新版本。一個程序只能啟動一次（關閉之後可以再啟動）。失敗時連線已經關閉，
 * 回傳的 promise 以 `DatabaseError`（或 `guard` 丟出的錯誤）reject。
 */
export function startPlatformDatabase(config: DatabaseConfig, options: StartOptions = {}): Promise<StartedPlatformDatabase> {
	if (started) throw new Error('The platform database has already been started.')
	readiness = 'starting'
	const starting = (async () => {
		const database = await openDatabase(config)
		let release: (() => Promise<void>) | undefined
		const guard = async (): Promise<DatabaseGuardResult | undefined> => {
			const result = await options.guard?.(database)
			if (result?.status === 'acquired') release = result.release
			return result
		}
		try {
			const guarded = await guard()
			const migration = await migrateToLatest(database, options.migrations ?? PLATFORM_MIGRATIONS, options.migrate)
			if (guarded?.status === 'table_missing' && (await guard())?.status !== 'acquired')
				throw new Error('The instance lease table is still missing after the database migration.')
			return Object.freeze({ database, migration })
		}
		catch (error) {
			// 已經取得的租約先釋放（要用這條連線），再關連線。
			await release?.().catch(() => {})
			await database.close().catch(() => {})
			throw error
		}
	})()
	started = starting
	starting.then(
		() => {
			if (started === starting) readiness = 'ready'
		},
		() => {
			if (started === starting) readiness = 'failed'
		},
	)
	return starting
}

/** 平台資料庫目前的狀態，不必等待；`/api/health` 用它回報伺服器是否已經可以使用。 */
export function platformDatabaseReadiness(): PlatformDatabaseReadiness {
	return readiness
}

/**
 * 伺服器的平台資料庫。啟動和 migration 完成之前呼叫的話，會等到完成才回傳，所以請求永遠不會看到還沒升級
 * 的資料庫；啟動失敗時以同一個錯誤 reject。還沒啟動時丟出錯誤。
 */
export async function getPlatformDatabase(): Promise<PlatformDatabase> {
	if (!started) throw new Error('The platform database has not been started.')
	return (await started).database
}

/** 關閉伺服器的平台資料庫；沒有啟動或啟動失敗時什麼都不做。 */
export async function closePlatformDatabase(): Promise<void> {
	const current = started
	started = undefined
	readiness = 'not_started'
	if (!current) return
	const result = await current.catch(() => undefined)
	await result?.database.close()
}
