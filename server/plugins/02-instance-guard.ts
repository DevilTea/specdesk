import { getPlatformConfig } from '../../src/platform/config'
import { InstanceGuardError, releaseDataDirectoryGuard, skipInstanceGuard, startInstanceGuard } from '../../src/platform/instance-guard'
import { runServerShutdown, onServerShutdown } from '../../src/server/shutdown'
import { diagnostics } from '../../src/logging/diagnostics'

/**
 * 實例守衛（P0-08、D191、D194）：平台設定（`01-platform-config.ts`）之後、資料庫（`03-database.ts`）之前，
 * 同步取得資料目錄 `SPECDESK_HOME` 的獨占權。同一個資料目錄已經有實例在執行時，印出持有者後以狀態碼 2 結束，
 * 不 listen、不開資料庫、不碰任何專案。資料庫租約在 `03-database.ts` 的 migration 之前取得。
 *
 * - 這裡註冊唯一的 `close` hook，依後進先出的順序執行各 plugin 登記的關閉工作（`src/server/shutdown.ts`）：
 *   專案 runtime → 資料庫租約 → 資料庫 → 資料目錄。
 * - 執行中失去資料庫租約（被其他實例接手，或太久沒續約成功）時立刻以狀態碼 2 結束，不執行關閉工作：
 *   其他實例可能已經在寫入，這個實例不能再寫任何東西。資料目錄的鎖由作業系統在程序結束時釋放。
 * - `nuxt dev`（`import.meta.dev`）不使用守衛：Nitro 的開發伺服器重新載入時，新的 worker 在舊的 worker 結束
 *   之前就啟動，而且測試和 CI 裡不等舊的 worker 結束就直接終止它，守衛會讓重新載入失敗。`specdesk dev` 和
 *   部署用的伺服器都不是這個模式。
 * - 建置時的 prerender 不取得守衛。
 */
export default defineNitroPlugin((nitroApp) => {
	if (import.meta.prerender) return
	nitroApp.hooks.hook('close', () => runServerShutdown())
	if (import.meta.dev) {
		diagnostics.warn('specdesk: the instance guard is off under nuxt dev; do not run another specdesk server on the same SPECDESK_HOME or platform database.')
		skipInstanceGuard()
		return
	}
	const config = getPlatformConfig()
	try {
		startInstanceGuard({
			dataDirectory: config.home,
			onLeaseLost: (error) => {
				diagnostics.error(`specdesk: ${error.message}`)
				process.exit(2)
			},
		})
	}
	catch (error) {
		diagnostics.error(`specdesk: ${error instanceof InstanceGuardError ? error.message : `could not take ownership of the data directory: ${error instanceof Error ? error.message : String(error)}`}`)
		process.exit(2)
	}
	onServerShutdown('the data directory guard', () => releaseDataDirectoryGuard())
	// 啟動途中以 `process.exit` 結束時（例如網路設定或 Workspace 不合法），也刪掉 `instance.json` 並關掉鎖檔；
	// 鎖本身在程序結束時由作業系統釋放。
	process.once('exit', () => releaseDataDirectoryGuard())
})
