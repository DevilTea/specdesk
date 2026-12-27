import { diagnostics } from '../logging/diagnostics'

/**
 * 伺服器關閉的順序。Nitro 的 `close` hook 依 plugin 註冊的先後執行，但關閉要反過來：先停專案 runtime，
 * 再釋放資料庫租約、關資料庫，最後放掉資料目錄（D191、D194）。所以各 plugin 用 {@link onServerShutdown}
 * 登記自己的關閉工作，`02-instance-guard.ts` 註冊唯一的 `close` hook，以後進先出的順序執行。
 *
 * **分兩段**：Nitro 收到停止訊號之後先等連線都結束，才呼叫 `close` hook；連線可能正在等一個要算很久的證明、建索引或 merge，
 * 等到上限才放棄。所以收到訊號的當下先執行 {@link onServerStopping} 登記的步驟（同步的）：不再接新的工作，中斷正在算的、叫醒正在等的，
 * 連線才結束得了；之後 `close` hook 再依序收尾。
 *
 * **時間**：部署給 30 秒（`deploy/compose.yaml` 的 `stop_grace_period`），超過就被強制結束，資料庫的租約要等到期（最多 60 秒）下一個
 * 實例才能啟動。Nitro 等連線和等 `close` hook 各用一次 `NITRO_SHUTDOWN_TIMEOUT`，所以預設改成 {@link SHUTDOWN_PHASE_MS}，兩段加起來在
 * 30 秒內；`close` hook 裡最久的兩步是專案 runtime（{@link RUNTIME_CLOSE_LIMIT_MS}）和被拒的計數（5 秒，D480），加起來也比它短。
 */

/** Nitro 等連線結束、等 `close` hook 各最多多久（毫秒）；設定了 `NITRO_SHUTDOWN_TIMEOUT` 時照設定。 */
export const SHUTDOWN_PHASE_MS = 12_000

/** 關閉時等專案 runtime 裡進行中的工作最多多久；超過就砍掉它們的 git（再等最多 1.5 秒），繼續釋放租約。 */
export const RUNTIME_CLOSE_LIMIT_MS = 4000

type ShutdownTask = Readonly<{ name: string; run: () => void | Promise<void> }>

const tasks: ShutdownTask[] = []
const stopping: Readonly<{ name: string; run: () => void }>[] = []
let running: Promise<void> | undefined

/** 登記一個關閉工作；後登記的先執行。 */
export function onServerShutdown(name: string, run: () => void | Promise<void>): void {
	tasks.push({ name, run })
}

/** 登記收到停止訊號的當下就要做的步驟（同步）；後登記的先執行。 */
export function onServerStopping(name: string, run: () => void): void {
	stopping.push({ name, run })
}

/** 開始關閉：依後進先出的順序執行 {@link onServerStopping} 登記的步驟，每一步只做一次；某一步失敗時記一筆 log，繼續下一步。 */
export function beginServerShutdown(): void {
	for (let step = stopping.pop(); step; step = stopping.pop()) {
		try {
			step.run()
		}
		catch (error) {
			diagnostics.warn(`specdesk: stopping ${step.name} failed: ${error instanceof Error ? error.message : String(error)}`)
		}
	}
}

/**
 * 收到停止訊號的當下就開始關閉（{@link beginServerShutdown}），不等 Nitro 等完連線；另外給 Nitro 等待的上限一個預設值。要在 Nitro 設定自己的
 * 處理（plugin 都執行完之後）之前呼叫。Nitro 的處理關掉時（`NITRO_SHUTDOWN_DISABLED`）什麼都不做：只有我們聽訊號的話，程序不會結束。
 */
export function stopOnSignals(environment: NodeJS.ProcessEnv = process.env, target: Pick<NodeJS.Process, 'once'> = process): void {
	if (environment.NITRO_SHUTDOWN_DISABLED) return
	environment.NITRO_SHUTDOWN_TIMEOUT ||= String(SHUTDOWN_PHASE_MS)
	for (const signal of (environment.NITRO_SHUTDOWN_SIGNALS || 'SIGTERM SIGINT').split(' ').map(item => item.trim()).filter(item => item !== ''))
		target.once(signal, () => beginServerShutdown())
}

/** 先 {@link beginServerShutdown}，再依後進先出的順序執行所有關閉工作；某一步失敗時記一筆 log，繼續下一步。重複呼叫等同一次執行。 */
export function runServerShutdown(): Promise<void> {
	running ??= (async () => {
		beginServerShutdown()
		for (let task = tasks.pop(); task; task = tasks.pop()) {
			try {
				await task.run()
			}
			catch (error) {
				diagnostics.warn(`specdesk: shutting down ${task.name} failed: ${error instanceof Error ? error.message : String(error)}`)
			}
		}
	})().finally(() => { running = undefined })
	return running
}

/**
 * 啟動失敗：印出訊息，執行關閉工作（例如釋放已經取得的資料庫租約，免得重新啟動要等租約到期），然後以
 * 狀態碼 2 結束。關閉工作最多等 `timeoutMs`。
 */
export function exitOnStartupFailure(message: string, timeoutMs = 5000): void {
	diagnostics.error(message)
	const timeout = new Promise<void>(resolve => setTimeout(resolve, timeoutMs).unref())
	void Promise.race([runServerShutdown(), timeout]).finally(() => process.exit(2))
}
