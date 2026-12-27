import { getPlatformConfig } from '../../src/platform/config'
import { INSTANCE_LEASE_HEARTBEAT_MS, INSTANCE_LEASE_TTL_MS, InstanceGuardError, releaseDataDirectoryGuard, startInstanceGuard, startInstanceGuardRetrying, type InstanceGuardStartOptions } from '../../src/platform/instance-guard'
import { runServerShutdown, onServerShutdown, stopOnSignals } from '../../src/server/shutdown'
import { diagnostics } from '../../src/logging/diagnostics'

/**
 * `nuxt dev` 等前一個持有者釋放守衛最多多久（毫秒）：租約效期加一次心跳（70 秒）。
 *
 * - 重新載入時，Nitro 送 shutdown 給舊的 worker，舊的 worker 在 `close` hook 釋放，通常不到一秒。
 * - 在終端機按 Ctrl+C 停掉 `nuxt dev` 時，worker 直接結束、不執行 `close` hook（實測），資料目錄的鎖由作業系統
 *   放掉，租約卻要等到期（D194 的崩潰代價）。等滿一個效期，馬上重新啟動 `nuxt dev` 也只是等待，不會失敗。
 */
const DEV_RELOAD_RETRY_MS = INSTANCE_LEASE_TTL_MS + INSTANCE_LEASE_HEARTBEAT_MS

/**
 * 實例守衛（P0-08、D191、D194）：平台設定（`01-platform-config.ts`）之後、資料庫（`03-database.ts`）之前，
 * 取得資料目錄 `SPECDESK_HOME` 的獨占權。同一個資料目錄已經有實例在執行時，印出持有者後以狀態碼 2 結束，
 * 不 listen、不開資料庫、不碰任何專案。資料庫租約在 `03-database.ts` 的 migration 之前取得。
 *
 * - 這裡註冊唯一的 `close` hook，依後進先出的順序執行各 plugin 登記的關閉工作（`src/server/shutdown.ts`）：
 *   專案 runtime → 資料庫租約 → 資料庫 → 資料目錄。收到停止訊號的當下先停掉正在算和正在等的工作（`stopOnSignals`）。
 * - 執行中失去資料庫租約（被其他實例接手，或太久沒續約成功）時立刻以狀態碼 2 結束，不執行關閉工作：
 *   其他實例可能已經在寫入，這個實例不能再寫任何東西。資料目錄的鎖由作業系統在程序結束時釋放。
 * - `nuxt dev`（`import.meta.dev`）一樣取得兩部分。Nitro 的開發伺服器重新載入時，新的 worker 在舊的 worker
 *   結束之前就啟動；所以開發模式下持有者還在時，最多重試 {@link DEV_RELOAD_RETRY_MS}（先印出在等誰），等舊的
 *   worker 在 `close` hook 釋放或租約到期，時間到仍被持有就照常拒絕（例如另一個 `specdesk dev` 用同一個
 *   `SPECDESK_HOME`）。
 * - 建置時的 prerender 不取得守衛。
 */
export default defineNitroPlugin((nitroApp) => {
	if (import.meta.prerender) return
	nitroApp.hooks.hook('close', () => runServerShutdown())
	// `nuxt dev` 的 worker 由 Nitro 的開發伺服器關閉，不走停止訊號。
	if (!import.meta.dev) stopOnSignals()
	const config = getPlatformConfig()
	const options: InstanceGuardStartOptions = {
		dataDirectory: config.home,
		database: config.database,
		onLeaseLost: (error) => {
			diagnostics.error(`specdesk: ${error.message}`)
			process.exit(2)
		},
	}
	const refuse = (error: unknown): never => {
		diagnostics.error(`specdesk: ${error instanceof InstanceGuardError ? error.message : `could not take ownership of the data directory: ${error instanceof Error ? error.message : String(error)}`}`)
		process.exit(2)
	}
	if (import.meta.dev) {
		void startInstanceGuardRetrying({
			...options,
			retryForMs: DEV_RELOAD_RETRY_MS,
			onWaiting: error => diagnostics.warn(`specdesk: waiting up to ${DEV_RELOAD_RETRY_MS / 1000} s for the previous holder to release the instance guard: ${error.message}`),
		}).catch(refuse)
	}
	else {
		try {
			startInstanceGuard(options)
		}
		catch (error) {
			refuse(error)
		}
	}
	onServerShutdown('the data directory guard', () => releaseDataDirectoryGuard())
	// 啟動途中以 `process.exit` 結束時（例如網路設定不合法），也刪掉 `instance.json` 並關掉鎖檔；鎖本身在程序
	// 結束時由作業系統釋放。
	process.once('exit', () => releaseDataDirectoryGuard())
})
