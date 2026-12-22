import { Worker } from 'node:worker_threads'

import { diagnostics } from '../../logging/diagnostics'
import { ClaimRunError, type ClaimExecutor } from '../../platform/semantic/claim-runner'
import type { ClaimJob } from '../../platform/semantic/claim-slice'

/**
 * 主張的證明和抽樣在 worker thread 算（D499；11 §6、21 §4）。
 *
 * **為什麼是 worker thread**：bedrock 的一次證明是同步的，中途讓不出執行緒，用完預算要好幾秒（D488 量到 5–8.5 秒），在處理請求的執行緒上算，這段時間整個服務都不回應。
 * 把工作切成小段在主執行緒上輪流做要改 bedrock 的求解器；另開一個程序要多一份啟動和生命週期的管理，訊息一樣要序列化。worker thread 由作業系統排程，結果和直接呼叫相同。
 *
 * **一個 worker、一次一個主張**，照要求的順序：檢查不和處理請求的執行緒搶滿全部的核心，結果本來就和順序無關（`claim-slice.ts`）。第一次用到時才開。
 *
 * **死掉時**（例如記憶體用完）：正在算的主張在新的 worker 上重試一次，再死就丟出 {@link ClaimRunError}，排在後面的照樣算。主張裡丟出的例外不重試，同樣的內容會再丟一次。
 */
export type ClaimRequest = Readonly<{ id: number; job: ClaimJob }>
export type ClaimReply = Readonly<{ id: number; value?: unknown; error?: string }>

export type ClaimPool = Readonly<{ execute: ClaimExecutor; close(): Promise<void> }>

type Entry = Readonly<{ id: number; job: ClaimJob; resolve: (value: unknown) => void; reject: (error: Error) => void }> & { attempts: number }

/** 一個主張最多在幾個 worker 上試。 */
const ATTEMPTS = 2

/** `code` 是打包好的 worker（CommonJS，`bundle-claim-worker.mjs`）。 */
export function createClaimPool(code: string): ClaimPool {
	const queue: Entry[] = []
	let worker: Worker | undefined
	let current: Entry | undefined
	let closed = false
	let next = 0

	function open(): Worker {
		// 不繼承環境變數和啟動參數（worker 不需要，也不該拿到機密）。
		const opened = new Worker(code, { eval: true, env: {}, execArgv: [], argv: [], name: 'specdesk-claims' })
		let failure: string | undefined
		opened.on('message', (reply: ClaimReply) => {
			if (worker !== opened || current?.id !== reply.id) return
			const entry = current
			current = undefined
			if (reply.error === undefined) entry.resolve(reply.value)
			else entry.reject(new Error(reply.error))
			advance()
		})
		opened.on('error', (error) => { failure = error instanceof Error ? error.message : String(error) })
		opened.on('exit', (status) => {
			if (worker !== opened) return
			worker = undefined
			const entry = current
			current = undefined
			if (entry) {
				diagnostics.warn(`specdesk: the check worker stopped while it checked a claim (${failure ?? `exit code ${status}`}; attempt ${entry.attempts} of ${ATTEMPTS}).`)
				if (entry.attempts < ATTEMPTS) queue.unshift(entry)
				else entry.reject(new ClaimRunError('The check worker stopped twice while it checked a claim, so there is no result; it is checked again the next time it is needed.'))
			}
			advance()
		})
		return opened
	}

	function advance(): void {
		if (closed || current) return
		const entry = queue.shift()
		// 沒有工作時不擋程序結束。
		if (!entry) return void worker?.unref()
		current = entry
		entry.attempts++
		try {
			worker ??= open()
			worker.ref()
			worker.postMessage({ id: entry.id, job: entry.job } satisfies ClaimRequest)
		}
		catch (error) {
			current = undefined
			entry.reject(new ClaimRunError(`The check worker could not start (${error instanceof Error ? error.message : String(error)}).`))
			queueMicrotask(advance)
		}
	}

	return Object.freeze({
		execute: (job: ClaimJob) => new Promise<unknown>((resolve, reject) => {
			if (closed) return reject(new ClaimRunError('The server is shutting down, so the claim was not checked.'))
			queue.push({ id: next++, job, resolve, reject, attempts: 0 })
			advance()
		}),
		async close(): Promise<void> {
			closed = true
			const stopping = worker
			worker = undefined
			for (const entry of [...current ? [current] : [], ...queue.splice(0)]) entry.reject(new ClaimRunError('The server is shutting down, so the claim was not checked.'))
			current = undefined
			await stopping?.terminate()
		},
	})
}
