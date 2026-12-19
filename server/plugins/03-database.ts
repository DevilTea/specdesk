import { getPlatformConfig } from '../../src/platform/config'
import { DatabaseError } from '../../src/platform/database/connection'
import { closePlatformDatabase, getPlatformDatabase, startPlatformDatabase } from '../../src/platform/database/runtime'
import { abortInstanceGuard, acquireInstanceLease, InstanceGuardError, releaseInstanceLease } from '../../src/platform/instance-guard'
import { settleRefusalCountsForShutdown } from '../../src/server/rejection-counts'
import { exitOnStartupFailure, onServerShutdown } from '../../src/server/shutdown'
import { diagnostics } from '../../src/logging/diagnostics'

/**
 * 平台資料庫（P0-04、D120）：實例守衛取得資料目錄（`02-instance-guard.ts`）之後開啟資料庫，先取得實例守衛的
 * 資料庫租約（D194，P0-08），再執行 migration。失敗時（連不上、另一個實例持有租約、資料庫的版本比程式新、
 * migration 失敗）印出原因，以狀態碼 2 結束。
 *
 * - 租約表格還不存在時（全新的資料庫），先 migration 建立表格，再取得租約（`runtime.ts` 的 `guard`）。
 * - Nitro 不等 plugin 的非同步工作，所以伺服器可能先開始 listen；之後用到資料庫的程式透過
 *   `getPlatformDatabase()` 等 migration 完成，不會讀到還沒升級的資料庫。專案的 runtime 等實例守衛完成
 *   （`instanceGuardReady()`）才開始復原和讀寫。
 * - 訊息只帶遮蔽過的位置（SQLite 的檔案路徑或遮蔽密碼後的網址）；log 遮蔽另外會擋掉設定裡的機密。
 * - 啟動途中失敗時（migration 失敗、資料庫比程式新），`startPlatformDatabase` 先釋放已經取得的租約再關連線。
 * - 關閉時（`src/server/shutdown.ts`）先等寫入被拒的計數寫完（最多 5 秒，D480），再釋放租約、關掉連線。建置時的 prerender 不開資料庫。
 */
export default defineNitroPlugin(() => {
	if (import.meta.prerender) return
	const config = getPlatformConfig()
	onServerShutdown('the platform database', () => closePlatformDatabase())
	onServerShutdown('the platform database lease', async () => {
		// 啟動還在進行時（例如啟動途中就失敗、要結束），等它結束再釋放，免得剛取得的租約留下來。
		await getPlatformDatabase().catch(() => undefined)
		await releaseInstanceLease()
	})
	// 後登記的先執行：專案 runtime 停下之後、釋放租約和關資料庫之前，等還在佇列裡的被拒計數寫完（`rejection-counts.ts`）。
	onServerShutdown('the rejection counts', () => settleRefusalCountsForShutdown())
	startPlatformDatabase(config.database, { guard: acquireInstanceLease })
		.then(({ database, migration }) => {
			const upgraded = migration.applied.length > 0 ? `, upgraded from schema version ${migration.from}` : ''
			diagnostics.info(`specdesk: platform database ${database.kind} ${database.display} at schema version ${migration.to}${upgraded}.`)
		})
		.catch((error: unknown) => {
			// 等實例守衛的專案 runtime 立刻停下（例如選定了 Workspace、資料庫卻連不上），關閉不必等逾時。
			abortInstanceGuard(error)
			const message = error instanceof DatabaseError || error instanceof InstanceGuardError ? error.message : `could not open the platform database: ${error instanceof Error ? error.message : String(error)}`
			exitOnStartupFailure(`specdesk: ${message}`)
		})
})
