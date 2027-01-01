import { breather } from './breather'
import { claimInSlice } from './claim-job'
import { claimJob, type ClaimJob, type ClaimSubject } from './claim-slice'
import type { ExpressionWorld } from './expression-world'
import { ranOutOfCpu } from './state-claim'

/**
 * 主張的結果從哪裡來（D499）：伺服器啟動時裝一個執行的地方（{@link setClaimExecutor}，`src/server/checks/claim-pool.ts` 的 worker thread），之後每個主張照
 * 「讀得到的內容 + 設定 + 版本」（`claim-slice.ts`）快取，跨 commit、變更集和專案重用；同一個鍵同時要好幾次只算一次。
 *
 * - **沒有裝時**（CLI、只用語意層的程式）在呼叫的執行緒上算，一樣只拿切出來的內容，所以結果相同。
 * - 快取的結果用由內容決定的 ID（`claim-labels.ts`），給呼叫端之前才換回它那份內容的 ID：內容相同、ID 不同的兩份共用同一個結果。
 * - **兩種要法**：{@link runClaim} 等到有結果；{@link claimStatus} 只看現在有沒有，{@link requestClaims} 交給背景算，不等。
 * - **算不出來**（執行的地方死掉、關閉中，或檢查丟出例外）時 {@link runClaim} 丟出 {@link ClaimRunError}（例外照原樣），不快取：呼叫端拿不到結果，不能當成通過。背景算的記下原因
 *   （狀態是 `unavailable`），不自己一直重試，有人再要一次（{@link requestClaims} 的 `retry`）才重算。它和「檢查沒有完成」不同，後者是同樣的內容一定得到的結果。
 * - **誰還要**：背景的主張記著是誰要的（`owner`，例如一個變更集）。同一個 `owner` 換了內容、或 {@link releaseClaims} 之後，沒有人要、也沒有人在等的就停掉，不佔著 worker。
 *   一個 `owner` 要的都算完時就不再記著它。
 * - **先算誰**（{@link ClaimUrgency}）：有人在等的比背景的先；在背景排隊的有人開始等時往前提。
 * - **可能和上次不同的結果**：同樣的內容算出來的結果都相同，例外是狀態模型的主張用完 CPU 時間而沒有查完（17 §5.6 的 `budget`）：機器忙的時候同樣的時間走得比較少。它照樣快取，要不要再算由呼叫端決定
 *   （{@link claimMayDiffer}、{@link ClaimRequestItem} 的 `again`）；再算的時候舊的結果照樣給人看，新的出來才換掉。
 * - 只放在記憶體：重開之後重新算，除了上面那一種，結果一定相同。
 */
export type ClaimExecutor = (job: ClaimJob, control?: ClaimControl) => Promise<unknown>
/** 有多急：`read` 是有人在等這一個（一次驗證、一次讀取一次只等一個），`wait` 是有人在等一批（validate 帶 `wait`、merge 在鎖外面等），`background` 是沒有人在等。 */
export type ClaimUrgency = 'read' | 'wait' | 'background'
/**
 * `started` 在開始算時呼叫；`cancelled` 給的函式在不再需要這個結果時呼叫（還沒開始的拿掉，正在算的停掉）；`urgency` 是現在有多急，變急時呼叫 `raised` 給的函式。一份內容有幾千個主張，
 * 所以用函式，不替每個主張開一個 `AbortController`（建立和中止都貴得多）。
 */
export type ClaimControl = Readonly<{ started: () => void; cancelled: (stop: () => void) => void; urgency: () => ClaimUrgency; raised: (changed: () => void) => void }>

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

/** `waiters` 等這個結果，不能停；`watchers` 等一批算完，內容換了、停掉時就醒來重看。 */
type Running = { promise: Promise<unknown>; started: boolean; stopped: boolean; waiters: number; watchers: number; changed?: () => void; stop?: () => void }
type Active = Readonly<{
	execute: ClaimExecutor
	/** `runs`：再算一次可能不同的（檔頭）已經算過幾次；其他的沒有。 */
	results: Map<string, Readonly<{ value: unknown; runs?: number }>>
	running: Map<string, Running>
	/** 算過、沒有結果的原因。 */
	failures: Map<string, string>
	/** 誰要哪些還沒算完的主張。 */
	owners: Map<string, Set<string>>
	/** 每個 `owner` 正在排的那一次；換了或不見了，就是後來又要了別的，或被放掉。 */
	turns: Map<string, symbol>
}>
let active: Active | undefined

/** 裝上執行主張的地方；傳 undefined 拿掉。換掉時快取一起清空。 */
export function setClaimExecutor(execute: ClaimExecutor | undefined): void {
	active = execute ? { execute, results: new Map(), running: new Map(), failures: new Map(), owners: new Map(), turns: new Map() } : undefined
}

function urgencyOf(running: Running | undefined): ClaimUrgency {
	return !running ? 'background' : running.waiters > 0 ? 'read' : running.watchers > 0 ? 'wait' : 'background'
}

/** 一個人開始等（`kind`），回傳不等了的函式。 */
function attend(running: Running, kind: 'waiters' | 'watchers'): () => void {
	const before = urgencyOf(running)
	running[kind]++
	if (urgencyOf(running) !== before) running.changed?.()
	return () => { running[kind]-- }
}

function start(target: Active, job: ClaimJob, keep: boolean, waiters = 0): Running {
	// 執行的地方可能在 `execute` 回傳之前就開始算。
	const running: Running = { promise: Promise.resolve(), started: false, stopped: false, waiters, watchers: 0 }
	const control: ClaimControl = { started: () => { running.started = true }, cancelled: (stop) => { running.stop = stop }, urgency: () => urgencyOf(running), raised: (changed) => { running.changed = changed } }
	const promise = target.execute(job, control).then((value) => {
		const frozen = freeze(value)
		target.failures.delete(job.key)
		if (keep) target.results.set(job.key, { value: frozen, ...(job.subject?.kind === 'stateClaim' && ranOutOfCpu(frozen) ? { runs: (target.results.get(job.key)?.runs ?? 0) + 1 } : {}) })
		if (target.results.size > RESULT_LIMIT) target.results.delete(target.results.keys().next().value!)
		return frozen
	}, (error: unknown) => {
		const before = target.results.get(job.key)
		// 沒有人要而停掉的不是失敗；再算一次時算不出來，照舊用之前的結果。
		if (!running.stopped && before) target.results.set(job.key, { ...before, runs: (before.runs ?? 0) + 1 })
		else if (!running.stopped) {
			target.failures.set(job.key, error instanceof Error ? error.message : String(error))
			if (target.failures.size > RESULT_LIMIT) target.failures.delete(target.failures.keys().next().value!)
		}
		throw error
	}).finally(() => {
		if (target.running.get(job.key) !== running) return
		target.running.delete(job.key)
		// 都算完的不必再記著是誰要的。
		for (const [owner, keys] of target.owners) if (keys.delete(job.key) && keys.size === 0) target.owners.delete(owner)
	})
	running.promise = promise
	target.running.set(job.key, running)
	// 背景算的沒有人接這個錯誤；原因已經記下。
	promise.catch(() => {})
	return running
}

/**
 * 一個主張的結果。`keep: false` 是結果很大、呼叫端自己有快取的（規格 mutation）：不留在這裡，正在算的照樣共用。
 */
export async function runClaim<T>(world: ExpressionWorld, subject: ClaimSubject, options: Readonly<{ keep?: boolean }> = {}): Promise<T> {
	const { job, labels } = claimJob(world, subject)
	const target = active
	if (!target) return freeze(labels.revert(await claimInSlice(job) as T))
	const known = target.results.get(job.key)
	if (known) {
		target.results.delete(job.key)
		target.results.set(job.key, known)
		return freeze(labels.revert(known.value as T))
	}
	const current = target.running.get(job.key)
	// 新開始的一開始就有人在等，不先排到背景。
	const running = current ?? start(target, job, options.keep !== false, 1)
	const leave = current ? attend(current, 'waiters') : () => { running.waiters-- }
	try { return freeze(labels.revert(await running.promise as T)) }
	finally { leave() }
}

/** 一個主張現在怎麼樣，不開始算；沒有裝執行的地方時是 undefined（呼叫的執行緒上直接算，不會等）。 */
export function claimStatus(world: ExpressionWorld, subject: ClaimSubject): Readonly<{ key: string; status: ClaimStatus }> | undefined {
	const target = active
	if (!target) return undefined
	const { key } = claimJob(world, subject).job
	const running = target.running.get(key)
	const failure = target.failures.get(key)
	const status: ClaimStatus = target.results.has(key)
		? { state: 'done' }
		: running ? { state: running.started ? 'running' : 'queued' } : failure !== undefined ? { state: 'unavailable', reason: failure } : { state: 'idle' }
	return { key, status }
}

/** 這個鍵有結果，但是再算一次可能不同（檔頭）：已經算過幾次，和是不是正在再算。 */
export function claimMayDiffer(key: string): Readonly<{ runs: number; running: boolean }> | undefined {
	const runs = active?.results.get(key)?.runs
	return runs === undefined ? undefined : { runs, running: active!.running.has(key) }
}

/** `again`：有結果也再算一次，值是看的時候算過幾次（{@link claimMayDiffer}）；排到它時已經又算過的，就用新的。 */
export type ClaimRequestItem = Readonly<{ world: ExpressionWorld; subject: ClaimSubject; again?: number }>

/**
 * `owner` 現在要這些主張（照給的順序排隊），在背景算；全部排進去時完成，不等算完。它之前要的、這次沒有列的不再算在它身上，沒有別人要也沒有人在等的停掉。算過沒有結果的只在 `retry` 時再算。
 * 回傳這些主張的鍵。
 *
 * 一次可能有幾千個，所以分段做；中途同一個 `owner` 又要了別的（內容又換了）或被放掉時，剩下的不排。
 */
export async function requestClaims(owner: string, items: readonly ClaimRequestItem[], options: Readonly<{ retry?: boolean }> = {}): Promise<readonly string[]> {
	const target = active
	if (!target) return []
	const turn = Symbol(owner)
	target.turns.set(owner, turn)
	const breathe = breather()
	const jobs: ClaimJob[] = []
	for (const item of items) {
		jobs.push(claimJob(item.world, item.subject).job)
		await breathe()
	}
	const keys = jobs.map(job => job.key)
	if (target.turns.get(owner) !== turn) return keys
	const again = new Map(jobs.flatMap((job, position) => items[position]!.again === undefined ? [] : [[job.key, items[position]!.again] as const]))
	/** 有結果，不用再算。 */
	const settled = (key: string) => target.results.has(key) && (!again.has(key) || again.get(key) !== target.results.get(key)!.runs)
	const open = jobs.filter(job => !settled(job.key) && (options.retry === true || !target.failures.has(job.key)))
	const wanted = new Set(open.map(job => job.key))
	if (wanted.size > 0) target.owners.set(owner, wanted)
	else target.owners.delete(owner)
	sweep(target)
	for (const job of open) {
		if (target.turns.get(owner) !== turn) return keys
		// 別人剛好算完了，不用再記著。
		if (settled(job.key)) wanted.delete(job.key)
		else if (!target.running.has(job.key)) {
			target.failures.delete(job.key)
			start(target, job, true)
		}
		await breathe()
	}
	if (target.turns.get(owner) !== turn) return keys
	target.turns.delete(owner)
	if (wanted.size === 0 && target.owners.get(owner) === wanted) target.owners.delete(owner)
	return keys
}

/** `owner` 不再要任何主張（變更集關閉、刪除）；給函式時是符合的每一個。 */
export function releaseClaims(owner: string | ((owner: string) => boolean)): void {
	const target = active
	if (!target) return
	const released = typeof owner === 'string' ? [owner] : [...new Set([...target.owners.keys(), ...target.turns.keys()])].filter(owner)
	// 還在排的（{@link requestClaims} 分段做）看到自己那一次不見了就停下來。
	for (const item of released) target.turns.delete(item)
	if (released.filter(item => target.owners.delete(item)).length > 0) sweep(target)
}

/** 還有主張沒算完的 `owner`（檢查有沒有放掉用）。 */
export function claimOwners(): readonly string[] {
	return [...active?.owners.keys() ?? []]
}

function sweep(target: Active): void {
	const wanted = new Set([...target.owners.values()].flatMap(keys => [...keys]))
	for (const [key, running] of target.running) {
		if (running.waiters > 0 || wanted.has(key)) continue
		// 先拿掉再中止：馬上又有人要同一個主張時重新算，不接到正在停的那一個。
		target.running.delete(key)
		running.stopped = true
		running.stop?.()
	}
}

/** 等到這些主張都不在算了（有結果、沒有結果或停掉），或 `timeout` 完成；等的時候它們比背景的先算。 */
export async function claimsSettled(keys: readonly string[], timeout: Promise<unknown>): Promise<void> {
	const target = active
	if (!target) return
	const waiting = keys.flatMap(key => target.running.get(key) ?? [])
	if (waiting.length === 0) return
	const leave = waiting.map(running => attend(running, 'watchers'))
	try { await Promise.race([Promise.all(waiting.map(running => running.promise.catch(() => {}))), timeout]) }
	finally { for (const each of leave) each() }
}

/** 結果由好幾個呼叫端共用，不能改。 */
function freeze<T>(value: T): T {
	if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
		Object.freeze(value)
		for (const item of Object.values(value)) freeze(item)
	}
	return value
}
