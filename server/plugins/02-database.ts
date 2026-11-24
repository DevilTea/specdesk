import { getPlatformConfig } from '../../src/platform/config'
import { DatabaseError } from '../../src/platform/database/connection'
import { closePlatformDatabase, startPlatformDatabase } from '../../src/platform/database/runtime'
import { diagnostics } from '../../src/logging/diagnostics'

/**
 * 平台資料庫（P0-04、D120）：平台設定（`01-platform-config.ts`）之後開啟資料庫，執行 migration。
 * 失敗時（連不上、資料庫的版本比程式新、migration 失敗）印出原因，以狀態碼 2 結束。
 *
 * - Nitro 不等 plugin 的非同步工作，所以伺服器可能先開始 listen；之後用到資料庫的程式透過
 *   `getPlatformDatabase()` 等 migration 完成，不會讀到還沒升級的資料庫。
 * - 訊息只帶遮蔽過的位置（SQLite 的檔案路徑或遮蔽密碼後的網址）；log 遮蔽另外會擋掉設定裡的機密。
 * - 伺服器關閉時關掉連線。建置時的 prerender 不開資料庫。
 */
export default defineNitroPlugin((nitroApp) => {
	if (import.meta.prerender) return
	const config = getPlatformConfig()
	startPlatformDatabase(config.database)
		.then(({ database, migration }) => {
			const upgraded = migration.applied.length > 0 ? `, upgraded from schema version ${migration.from}` : ''
			diagnostics.info(`specdesk: platform database ${database.kind} ${database.display} at schema version ${migration.to}${upgraded}.`)
		})
		.catch((error: unknown) => {
			diagnostics.error(`specdesk: ${error instanceof DatabaseError ? error.message : `could not open the platform database: ${error instanceof Error ? error.message : String(error)}`}`)
			process.exit(2)
		})
	nitroApp.hooks.hook('close', () => closePlatformDatabase())
})
