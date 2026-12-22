import { claimJob, type ClaimJob, type ClaimSubject } from './claim-slice'
import type { ExpressionWorld } from './expression-world'

/**
 * 主張的結果從哪裡來（D499）：伺服器啟動時裝一個執行的地方（{@link setClaimExecutor}，`src/server/checks/claim-pool.ts` 的 worker thread），之後每個主張照
 * 「讀得到的內容 + 設定 + 版本」（`claim-slice.ts`）快取，跨 commit、變更集和專案重用；同一個鍵同時要好幾次只算一次。
 *
 * - **沒有裝時**（CLI、只用語意層的程式）在呼叫的執行緒上直接算，結果相同。
 * - **兩種要法**：{@link runClaim} 等到有結果；{@link claimStatus} 只看現在有沒有，{@link requestClaims} 交給背景算，不等。
 * - **算不出來**（執行的地方死掉、關閉中，或檢查丟出例外）時 {@link runClaim} 丟出 {@link ClaimRunError}（例外照原樣），不快取：呼叫端拿不到結果，不能當成通過。背景算的記下原因
 *   （狀態是 `unavailable`），不自己一直重試，有人再要一次（{@link requestClaims} 的 `retry`）才重算。它和「檢查沒有完成」不同，後者是同樣的內容一定得到的結果。
 * - **誰還要**：背景的主張記著是誰要的（`owner`，例如一個變更集）。同一個 `owner` 換了內容、或 {@link releaseClaims} 之後，沒有人要、也沒有人在等的就停掉，不佔著 worker。
 * - 只放在記憶體：重開之後重新算，結果一定相同。
 */
export type ClaimExecutor = (job: ClaimJob, control?: ClaimControl) => Promise<unknown>
/** `signal` 中止時不再需要這個結果（還沒開始的拿掉，正在算的停掉）；`started` 在開始算時呼叫。 */
export type ClaimControl = Readonly<{ signal: AbortSignal; started: () => void }>

export class ClaimRunError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'ClaimRunError'
	}
}

/** 一個主張現在怎麼樣：有結果、正在算、排隊中、還沒有人要算，或算過但沒有結果。 */
export type ClaimStatus = Readonly<{ state: 'done' | 'running' | 'queued' | 'idle' }> | Readonly<{ state: 'unavailable'; reason: string }>

/**
 * 最多留幾個主張的結果；超過時丟掉最久沒用的。一定要放得下一個變更集和它的 base 全部的主張（`CLAIM_LIMIT_CEILING` 的兩倍），不然先算好的會被後算的擠掉，永遠湊不齊。
 */
export const RESULT_LIMIT = 50_000

type Running = { readonly promise: Promise<unknown>; readonly abort: AbortController; readonly progress: Readonly<{ started: boolean }>; waiters: number }
type Active = Readonly<{
	execute: ClaimExecutor
	results: Map<string, Readonly<{ value: unknown }>>
	running: Map<string, Running>
	/** 算過、沒有結果的原因。 */
	failures: Map<string, string>
	/** 誰要哪些主張。 */
	owners: Map<string, ReadonlySet<string>>
}>
let active: Active | undefined

/** 裝上執行主張的地方；傳 undefined 拿掉。換掉時快取一起清空。 */
export function setClaimExecutor(execute: ClaimExecutor | undefined): void {
	active = execute ? { execute, results: new Map(), running: new Map(), failures: new Map(), owners: new Map() } : undefined
}

function start(target: Active, job: ClaimJob, keep: boolean): Running {
	const abort = new AbortController()
	// 執行的地方可能在 `execute` 回傳之前就開始算。
	const progress = { started: false }
	const promise = target.execute(job, { signal: abort.signal, started: () => { progress.started = true } }).then((value) => {
		const frozen = freeze(value)
		target.failures.delete(job.key)
		if (keep) target.results.set(job.key, { value: frozen })
		if (target.results.size > RESULT_LIMIT) target.results.delete(target.results.keys().next().value!)
		return frozen
	}, (error: unknown) => {
		// 沒有人要而停掉的不是失敗。
		if (!abort.signal.aborted) {
			target.failures.set(job.key, error instanceof Error ? error.message : String(error))
			if (target.failures.size > RESULT_LIMIT) target.failures.delete(target.failures.keys().next().value!)
		}
		throw error
	}).finally(() => {
		if (target.running.get(job.key) === running) target.running.delete(job.key)
	})
	const running: Running = { promise, abort, progress, waiters: 0 }
	target.running.set(job.key, running)
	// 背景算的沒有人接這個錯誤；原因已經記下。
	promise.catch(() => {})
	return running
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
	const running = target.running.get(job.key) ?? start(target, job, options.keep !== false)
	running.waiters++
	try { return await running.promise as T }
	finally { running.waiters-- }
}

/** 一個主張現在怎麼樣，不開始算；沒有裝執行的地方時是 undefined（呼叫的執行緒上直接算，不會等）。 */
export function claimStatus(world: ExpressionWorld, subject: ClaimSubject): Readonly<{ key: string; status: ClaimStatus }> | undefined {
	const target = active
	if (!target) return undefined
	const { key } = claimJob(world, subject)
	const running = target.running.get(key)
	const failure = target.failures.get(key)
	const status: ClaimStatus = target.results.has(key)
		? { state: 'done' }
		: running ? { state: running.progress.started ? 'running' : 'queued' } : failure !== undefined ? { state: 'unavailable', reason: failure } : { state: 'idle' }
	return { key, status }
}

export type ClaimRequestItem = Readonly<{ world: ExpressionWorld; subject: ClaimSubject }>

/**
 * `owner` 現在要這些主張（照給的順序排隊），在背景算，不等；它之前要的、這次沒有列的不再算在它身上，沒有別人要也沒有人在等的停掉。算過沒有結果的只在 `retry` 時再算。
 * 回傳這些主張的鍵。
 */
export function requestClaims(owner: string, items: readonly ClaimRequestItem[], options: Readonly<{ retry?: boolean }> = {}): readonly string[] {
	const target = active
	if (!target) return []
	const jobs = items.map(item => claimJob(item.world, item.subject))
	target.owners.set(owner, new Set(jobs.map(job => job.key)))
	sweep(target)
	for (const job of jobs) {
		if (target.results.has(job.key) || target.running.has(job.key) || (target.failures.has(job.key) && options.retry !== true)) continue
		target.failures.delete(job.key)
		start(target, job, true)
	}
	return jobs.map(job => job.key)
}

/** `owner` 不再要任何主張（變更集關閉、刪除）。 */
export function releaseClaims(owner: string): void {
	if (active?.owners.delete(owner)) sweep(active)
}

function sweep(target: Active): void {
	const wanted = new Set([...target.owners.values()].flatMap(keys => [...keys]))
	for (const [key, running] of target.running) {
		if (running.waiters > 0 || wanted.has(key)) continue
		// 先拿掉再中止：馬上又有人要同一個主張時重新算，不接到正在停的那一個。
		target.running.delete(key)
		running.abort.abort()
	}
}

/** 這些主張都不在算了（有結果、沒有結果或停掉），或 `timeout` 完成。 */
export async function claimsSettled(keys: readonly string[], timeout: Promise<unknown>): Promise<void> {
	const target = active
	if (!target) return
	const waiting = keys.flatMap(key => target.running.has(key) ? [target.running.get(key)!.promise.catch(() => {})] : [])
	if (waiting.length > 0) await Promise.race([Promise.all(waiting), timeout])
}

/** 結果由好幾個呼叫端共用，不能改。 */
function freeze(value: unknown): unknown {
	if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
		Object.freeze(value)
		for (const item of Object.values(value)) freeze(item)
	}
	return value
}
