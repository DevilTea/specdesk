import { diagnostics } from '../logging/diagnostics'

/**
 * 伺服器關閉的順序。Nitro 的 `close` hook 依 plugin 註冊的先後執行，但關閉要反過來：先停專案 runtime，
 * 再釋放資料庫租約、關資料庫，最後放掉資料目錄（D191、D194）。所以各 plugin 用 {@link onServerShutdown}
 * 登記自己的關閉工作，`02-instance-guard.ts` 註冊唯一的 `close` hook，以後進先出的順序執行。
 */

type ShutdownTask = Readonly<{ name: string; run: () => void | Promise<void> }>

const tasks: ShutdownTask[] = []
let running: Promise<void> | undefined

/** 登記一個關閉工作；後登記的先執行。 */
export function onServerShutdown(name: string, run: () => void | Promise<void>): void {
	tasks.push({ name, run })
}

/** 依後進先出的順序執行所有關閉工作；某一步失敗時記一筆 log，繼續下一步。重複呼叫等同一次執行。 */
export function runServerShutdown(): Promise<void> {
	running ??= (async () => {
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
