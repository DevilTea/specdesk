import { claimJob, type ClaimJob, type ClaimSubject } from './claim-slice'
import type { ExpressionWorld } from './expression-world'

/**
 * 主張的結果從哪裡來（D499）：伺服器啟動時裝一個執行的地方（{@link setClaimExecutor}，`src/server/checks/claim-pool.ts` 的 worker thread），之後每個主張照
 * 「讀得到的內容 + 設定 + 版本」（`claim-slice.ts`）快取，跨 commit、變更集和專案重用；同一個鍵同時要好幾次只算一次。
 *
 * - **沒有裝時**（CLI、只用語意層的程式）在呼叫的執行緒上直接算，結果相同。
 * - **算不出來**（執行的地方死掉、關閉中）時丟出 {@link ClaimRunError}，不快取：呼叫端拿不到結果，不能當成通過，下一次重新算。它和「檢查沒有完成」不同，後者是同樣的內容
 *   一定得到的結果。
 * - 只放在記憶體：重開之後重新算，結果一定相同。
 */
export type ClaimExecutor = (job: ClaimJob) => Promise<unknown>

export class ClaimRunError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'ClaimRunError'
	}
}

/** 最多留幾個主張的結果；超過時丟掉最久沒用的。 */
const RESULT_LIMIT = 10_000

type Active = Readonly<{ execute: ClaimExecutor; results: Map<string, Readonly<{ value: unknown }>>; running: Map<string, Promise<unknown>> }>
let active: Active | undefined

/** 裝上執行主張的地方；傳 undefined 拿掉。換掉時快取一起清空。 */
export function setClaimExecutor(execute: ClaimExecutor | undefined): void {
	active = execute ? { execute, results: new Map(), running: new Map() } : undefined
}

/**
 * 一個主張的結果。`compute` 是在呼叫的執行緒上算的做法，只在沒有裝執行的地方時用。`keep: false` 是結果很大、呼叫端自己有快取的（規格 mutation）：不留在這裡，正在算的照樣共用。
 */
export async function runClaim<T>(world: ExpressionWorld, subject: ClaimSubject, compute: () => T | Promise<T>, options: Readonly<{ keep?: boolean }> = {}): Promise<T> {
	const target = active
	if (!target) return compute()
	const job = claimJob(world, subject)
	const known = target.results.get(job.key)
	if (known) {
		target.results.delete(job.key)
		target.results.set(job.key, known)
		return known.value as T
	}
	const running = target.running.get(job.key)
	if (running) return running as Promise<T>
	const started = target.execute(job).then((value) => {
		const frozen = freeze(value)
		if (options.keep !== false) target.results.set(job.key, { value: frozen })
		if (target.results.size > RESULT_LIMIT) target.results.delete(target.results.keys().next().value!)
		return frozen
	}).finally(() => target.running.delete(job.key))
	target.running.set(job.key, started)
	return started as Promise<T>
}

/** 結果由好幾個呼叫端共用，不能改。 */
function freeze(value: unknown): unknown {
	if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
		Object.freeze(value)
		for (const item of Object.values(value)) freeze(item)
	}
	return value
}
