import { Worker } from 'node:worker_threads'

import { diagnostics } from '../../logging/diagnostics'
import { ClaimRunError, type ClaimControl, type ClaimExecutor, type ClaimUrgency } from '../../platform/semantic/claim-runner'
import type { ClaimJob } from '../../platform/semantic/claim-slice'
import { stoppedStateClaim } from '../../platform/semantic/state-claim'

/**
 * 主張的證明和抽樣在 worker thread 算（D499；11 §6、21 §4）。
 *
 * **為什麼是 worker thread**：bedrock 的一次證明是同步的，中途讓不出執行緒，用完預算要好幾秒（D488 量到 5–8.5 秒），在處理請求的執行緒上算，這段時間整個服務都不回應。
 * 把工作切成小段在主執行緒上輪流做要改 bedrock 的求解器；另開一個程序要多一份啟動和生命週期的管理，訊息一樣要序列化。worker thread 由作業系統排程，結果和直接呼叫相同。
 *
 * **慢的主張不擋別人的小主張**：平常只有一個 worker，照要求的順序一次一個。一個主張算超過 {@link SLOW_MS}、又有別的在等時，才開第二個 worker。一個 worker 留給還不知道快慢的
 * 主張：知道是慢的（算過這麼久、停掉過的）要等別的慢主張算完才開始。兩個 worker 都被慢的主張佔住、又有還不知道快慢的在等時，把後開始的那一個停掉，之後從頭算，每個主張最多停
 * 一次。一次驗證一次只交一個主張，所以小主張前面最多等別的呼叫端各一個 {@link SLOW_MS}，不等慢的主張算完。
 * 時間只決定先算誰，不決定算到哪裡：停掉的一律從頭算完，結果和順序、機器速度無關（`claim-slice.ts`）；例外是狀態模型的主張用完 CPU 時間（`claim-runner.ts`）。
 *
 * **死掉時**（例如記憶體用完）：正在算的主張在新的 worker 上重試一次，再死就丟出 {@link ClaimRunError}，別的照樣算。主張裡丟出的例外不重試，同樣的內容會再丟一次。
 *
 * **有人在等的先算**（{@link ClaimUrgency}）：排隊的分三級，讀取在等的（一次只要一個）、`wait` 在等的（可能是一整份內容）、背景的；同一級照要求的順序。等著的主張有人開始等時往前提
 * （`control.raised`）。高的一級一直有主張時，低的每被越過 {@link PASS_LIMIT} 次就輪到一個，所以背景的一定算得到。背景的只用一個 worker：第二個留給有人在等的，不必等它空出來。已經在算的不為了讓位停掉；知道是慢的主張同時只算一個，也照這個順序挑。
 *
 * **不再需要的**（`control.cancelled`，例如變更集又寫入、關閉了）：還沒開始的拿掉，正在算的停掉那個 worker，不佔著別人要的時間。一次停很多個時全部拿掉之後才看下一個算誰，不會為了
 * 馬上也要停的主張開 worker。
 *
 * **狀態模型的主張另外有上限**（`stateClaim`，17 §5.6 的 `budget`、計畫 §3.3）：走狀態的程式自己每 10 秒 CPU 停下來，但是只在步驟之間看，也不看記憶體，所以這裡從外面再擋一次，結果是沒有查完，照樣快取，
 * 同樣的內容不會再卡一次。
 * - **記憶體**：在 heap 有上限（{@link STATE_MEMORY_MB}）的 worker 上算，用完時只有那個 worker 死掉。那個 worker 之前算過別的時，留著的東西可能也佔了記憶體，換一個新的再算一次；新的也用完才算數，所以結果和先算了
 *   什麼無關。
 * - **CPU**：這一條用超過 {@link STATE_CPU_MS} 就停掉 worker。看的是 CPU 時間，機器忙的時候不會提早停。卡在連用了多少都問不到的地方時，連續 {@link UNANSWERED} 次沒有回答也停掉。
 * 其他的主張照舊在沒有上限的 worker 上算：閒著的 worker 是另一種時，換掉它。同一級裡先算別種的，狀態主張排在一起（{@link Waiting}），不會每一個都換一次 worker。
 */
export type ClaimRequest = Readonly<{ id: number; job: Omit<ClaimJob, 'resources'> & Readonly<{ resources?: ClaimJob['resources'] }> }>
/** `missing`：worker 沒有留著這份內容，要連內容再傳一次。 */
export type ClaimReply = Readonly<{ id: number; value?: unknown; error?: string; missing?: true }>

export type ClaimPool = Readonly<{ execute: ClaimExecutor; close(): Promise<void> }>

type Entry = Readonly<{ id: number; job: ClaimJob; control?: ClaimControl; resolve: (value: unknown) => void; reject: (error: Error) => void }> & { attempts: number; slow: boolean; /** 要在沒算過別的主張的 worker 上算。 */ alone?: boolean }
type Line = Readonly<Record<ClaimUrgency, Waiting>>
const LEVELS: readonly ClaimUrgency[] = ['read', 'wait', 'background']
/** 一個 worker 和它正在算的主張。`sent` 是最近傳過去的內容。 */
type Slot = { readonly worker: Worker; readonly sent: Set<string>; /** heap 有上限的。 */ readonly capped: boolean; /** 開始算過幾個主張。 */ served: number; running?: Readonly<{ entry: Entry; started: number }>; watch?: NodeJS.Timeout }

/** 同一級裡，狀態主張最多讓別種的先算幾個。 */
export const STATE_PASS_LIMIT = 32

/**
 * 排隊的主張，拿掉任何一個都不用找。照要求的順序，但是狀態模型的主張排在別種的後面：兩種用的 worker 不同，交錯著算時每一個都要換 worker。別種的一直來時，每 {@link STATE_PASS_LIMIT} 個輪到一個狀態主張，所以它一定算得到。
 */
class Waiting {
	private readonly others = new Set<Entry>()
	private readonly states = new Set<Entry>()
	private passed = 0

	get size(): number { return this.others.size + this.states.size }

	has(entry: Entry): boolean { return this.others.has(entry) || this.states.has(entry) }

	add(entry: Entry): void { (isState(entry) ? this.states : this.others).add(entry) }

	delete(entry: Entry): boolean { return this.others.delete(entry) || this.states.delete(entry) }

	/** 下一個算誰；不拿掉。 */
	next(): Entry | undefined {
		const [other, state] = [this.others, this.states].map(set => set.values().next().value)
		return state && (!other || this.passed >= STATE_PASS_LIMIT) ? state : other
	}

	/** `entry` 開始算了。 */
	take(entry: Entry): void {
		this.delete(entry)
		this.passed = isState(entry) || this.states.size === 0 ? 0 : this.passed + 1
	}

	[Symbol.iterator](): Iterator<Entry> { return [...this.others, ...this.states].values() }
}

/** 一個主張最多在幾個 worker 上試。 */
const ATTEMPTS = 2
const WORKERS = 2
/** 算超過這麼久的主張算慢的。 */
export const SLOW_MS = 250
/** 低的一級被越過幾次之後輪到它。 */
export const PASS_LIMIT = 4
/** 記幾份傳過的內容；worker 留的份數相同（`claim-job.ts` 的 `CLAIM_WORLD_LIMIT`），對不上時它回 `missing`。 */
const SENT_LIMIT = 8

/**
 * 一條狀態主張的 heap 最多幾 MB。31 條真實的主張 64 MB 以內都算得完；故意做到用完 10 秒 CPU 的（161,854 個很小的狀態）要 256 到 512 MB。取 1,024 是讓 CPU 和狀態數先用完，記憶體只擋意外的
 * （量法和數字在 tests/state-claim-pool.test.ts 的檔頭）。
 */
export const STATE_MEMORY_MB = 1024
/** 一條狀態主張最多用幾毫秒的 CPU：走狀態的程式自己的上限（10 秒）的兩倍，平常輪不到這裡。 */
export const STATE_CPU_MS = 20_000
/** 多久看一次用了多少 CPU。 */
const WATCH_MS = 1000
/** 連續幾次問不到就當成卡住。 */
const UNANSWERED = 10
export type StateLimits = Readonly<{ memoryMb: number; cpuMs: number; watchMs: number }>
const STATE_LIMITS: StateLimits = Object.freeze({ memoryMb: STATE_MEMORY_MB, cpuMs: STATE_CPU_MS, watchMs: WATCH_MS })
/** 測試給的假主張沒有 `subject`。 */
const isState = ({ job }: Entry): boolean => (job.subject as ClaimJob['subject'] | undefined)?.kind === 'stateClaim'

/** 停掉的都用同一個錯誤：一次可能停幾千個，不替每個記一份呼叫堆疊。 */
const ABANDONED = new ClaimRunError('Nothing needs this claim any more, so it was not checked.')

/** `code` 是打包好的 worker（CommonJS，`bundle-claim-worker.mjs`）；`limits` 是狀態主張的上限，只有測試換。 */
export function createClaimPool(code: string, limits: StateLimits = STATE_LIMITS): ClaimPool {
	const line = (): Line => ({ read: new Waiting(), wait: new Waiting(), background: new Waiting() })
	/** 還不知道快慢的，和知道是慢的。 */
	const lines = { quick: line(), slow: line() }
	/** 死掉之後要重試的，最先算。 */
	const retries = new Set<Entry>()
	/** 每一級在等的時候被更高的越過幾次。 */
	const passed: Record<ClaimUrgency, number> = { read: 0, wait: 0, background: 0 }
	let scheduled = false
	const slots: Slot[] = []
	let closed = false
	let next = 0
	let timer: NodeJS.Timeout | undefined

	function open(capped: boolean): Slot {
		// 不繼承環境變數和啟動參數（worker 不需要，也不該拿到機密）。
		const slot: Slot = { worker: new Worker(code, { eval: true, env: {}, execArgv: [], argv: [], name: 'specdesk-claims', ...(capped ? { resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb } } : {}) }), sent: new Set(), capped, served: 0 }
		let failure: string | undefined
		let full = false
		slot.worker.on('message', (reply: ClaimReply) => {
			const entry = slot.running?.entry
			if (!slots.includes(slot) || entry?.id !== reply.id) return
			if (reply.missing) {
				slot.sent.delete(entry.job.content)
				return send(slot, entry)
			}
			finish(slot)
			if (reply.error === undefined) entry.resolve(reply.value)
			else entry.reject(new Error(reply.error))
			advance()
		})
		slot.worker.on('error', (error) => {
			failure = error instanceof Error ? error.message : String(error)
			full = (error as { code?: unknown } | undefined)?.code === 'ERR_WORKER_OUT_OF_MEMORY'
		})
		slot.worker.on('exit', (status) => {
			if (!drop(slot)) return
			const entry = slot.running?.entry
			if (entry) {
				diagnostics.warn(`specdesk: the check worker stopped while it checked a claim (${failure ?? `exit code ${status}`}; attempt ${entry.attempts} of ${ATTEMPTS}).`)
				// 只在這個 worker 上算過這一條，記憶體就是它用完的。
				if (full && isState(entry) && slot.served === 1) entry.resolve(stoppedStateClaim('memory'))
				else if (entry.attempts < ATTEMPTS) {
					entry.alone = full && isState(entry)
					retries.add(entry)
				}
				else entry.reject(new ClaimRunError('The check worker stopped twice while it checked a claim, so there is no result; it is checked again the next time it is needed.'))
			}
			advance()
		})
		slots.push(slot)
		return slot
	}

	/** 不再用這個 worker；已經拿掉的回傳 false。 */
	function drop(slot: Slot): boolean {
		const at = slots.indexOf(slot)
		if (at < 0) return false
		slots.splice(at, 1)
		clearInterval(slot.watch)
		return true
	}

	/** 停掉一個 worker；它正在算的由呼叫端處理。 */
	function stop(slot: Slot): void {
		drop(slot)
		void slot.worker.terminate()
	}

	/** 這個 worker 算完了。 */
	function finish(slot: Slot): void {
		delete slot.running
		clearInterval(slot.watch)
	}

	/** 看著一條狀態主張用了多少 CPU，超過就停掉 worker。 */
	function watch(slot: Slot, entry: Entry): void {
		/** 開始算的時候這個 worker 已經用掉的；還沒開好的問不到，當成 0。 */
		let before: number | undefined
		let unanswered = 0
		const ask = () => {
			unanswered++
			slot.worker.cpuUsage().then(({ user, system }) => {
				unanswered = 0
				const used = (user + system) / 1000
				before ??= slot.served === 1 ? 0 : used
				if (used - before > limits.cpuMs) end()
				// 還沒開好，或已經停了：不是卡住。
			}, () => { unanswered = 0 })
		}
		const end = () => {
			if (slot.running?.entry !== entry || !slots.includes(slot)) return
			diagnostics.warn('specdesk: a claim about states used more CPU time than it may and was stopped; its result is that the check is not complete.')
			stop(slot)
			entry.resolve(stoppedStateClaim('cpu'))
			advance()
		}
		slot.watch = setInterval(() => unanswered >= UNANSWERED ? end() : ask(), limits.watchMs)
		slot.watch.unref()
		ask()
	}

	/** 不再需要的主張：從佇列拿掉，或停掉正在算它的 worker。 */
	function abandon(entry: Entry): void {
		const slot = slots.find(item => item.running?.entry === entry)
		if (!unqueue(entry) && !slot) return
		if (slot) stop(slot)
		entry.reject(ABANDONED)
		// 同一次可能停很多個：都拿掉之後再看下一個算誰。
		if (scheduled) return
		scheduled = true
		queueMicrotask(() => {
			scheduled = false
			advance()
		})
	}

	function enqueue(entry: Entry): void {
		lines[entry.slow ? 'slow' : 'quick'][entry.control?.urgency() ?? 'read'].add(entry)
	}

	function unqueue(entry: Entry): boolean {
		return [retries, ...Object.values(lines).flatMap(of => LEVELS.map(level => of[level]))].some(set => set.delete(entry))
	}

	/** 有人開始等：排隊中的換到現在的那一級。 */
	function raise(entry: Entry): void {
		if (retries.has(entry) || !unqueue(entry)) return
		enqueue(entry)
		advance()
	}

	/** 這一種下一個算誰：最高的一級，或被越過太多次的。 */
	function nextOf(kind: 'quick' | 'slow'): Entry | undefined {
		const retry = [...retries].find(entry => entry.slow === (kind === 'slow'))
		if (retry) return retry
		const waiting = LEVELS.filter(level => lines[kind][level].size > 0)
		const level = waiting.findLast(item => passed[item] >= PASS_LIMIT) ?? waiting[0]
		return level && lines[kind][level].next()
	}

	/** `entry` 開始算了：從佇列拿掉，記下它越過了哪幾級。 */
	function take(entry: Entry): void {
		const at = LEVELS.findIndex(level => lines.quick[level].has(entry) || lines.slow[level].has(entry))
		if (at < 0) {
			unqueue(entry)
			return
		}
		for (const of of [lines.quick, lines.slow]) if (of[LEVELS[at]!].has(entry)) of[LEVELS[at]!].take(entry)
		passed[LEVELS[at]!] = 0
		for (const level of LEVELS.slice(at + 1)) passed[level] = lines.quick[level].size + lines.slow[level].size > 0 ? passed[level] + 1 : 0
	}

	function send(slot: Slot, entry: Entry): void {
		const { resources, ...rest } = entry.job
		const known = slot.sent.delete(entry.job.content)
		slot.sent.add(entry.job.content)
		if (slot.sent.size > SENT_LIMIT) slot.sent.delete(slot.sent.values().next().value!)
		slot.worker.postMessage({ id: entry.id, job: known ? rest : { ...rest, resources } } satisfies ClaimRequest)
	}

	const isSlow = (slot: Slot, now: number) => slot.running !== undefined && (slot.running.entry.slow || now - slot.running.started >= SLOW_MS)

	const fresh = (entry: Entry): Slot => open(isState(entry))

	/** 閒著的 worker；只有不合用的（heap 有沒有上限不同，或要新的）閒著時換掉它。 */
	function idleFor(entry: Entry): Slot | undefined {
		const idle = slots.filter(slot => !slot.running)
		const found = idle.find(slot => slot.capped === isState(entry) && !(entry.alone && slot.served > 0))
		if (found || idle.length === 0) return found
		stop(idle[0]!)
		return fresh(entry)
	}

	/** 給還不知道快慢的主張用的 worker：閒著的、還沒開的，或停掉一個慢主張空出來的；前面的可能馬上算完時沒有。 */
	function slotForQuick(now: number, entry: Entry): Slot | undefined {
		const idle = idleFor(entry)
		if (idle) return idle
		if (slots.length === 0) return fresh(entry)
		if (!slots.every(slot => isSlow(slot, now))) return undefined
		if (slots.length < WORKERS) return fresh(entry)
		// 停過一次的不再停，所以每個主張最後都算得完。
		const latest = slots.filter(slot => !slot.running!.entry.slow).sort((a, b) => b.running!.started - a.running!.started)[0]
		if (!latest) return undefined
		const { entry: stopped } = latest.running!
		stop(latest)
		stopped.slow = true
		stopped.attempts--
		enqueue(stopped)
		return fresh(entry)
	}

	/** 慢的主張只在沒有別的慢主張在算、有 worker 閒著時開始。 */
	function slotForSlow(now: number, entry: Entry): Slot | undefined {
		if (slots.some(slot => isSlow(slot, now))) return undefined
		return idleFor(entry) ?? (slots.length === 0 ? fresh(entry) : undefined)
	}

	/** 下一個能開始的主張和給它的 worker，照順序。慢的先看：它最多佔一個 worker，另一個隨時可以給別的主張，所以源源不絕的小主張也不會讓它一直等。 */
	function pick(now: number): Readonly<{ slot: Slot; entry: Entry }> | undefined {
		for (const kind of ['slow', 'quick'] as const) {
			const entry = nextOf(kind)
			if (!entry || (lines[kind].background.has(entry) && passed.background < PASS_LIMIT && slots.some(slot => slot.running))) continue
			let slot: Slot | undefined
			try { slot = kind === 'slow' ? slotForSlow(now, entry) : slotForQuick(now, entry) }
			catch (error) {
				unqueue(entry)
				entry.reject(notStarted(error))
				return pick(now)
			}
			if (!slot) continue
			take(entry)
			return { slot, entry }
		}
		return undefined
	}

	const notStarted = (error: unknown) => new ClaimRunError(`The check worker could not start (${error instanceof Error ? error.message : String(error)}).`)

	function advance(): void {
		clearTimeout(timer)
		if (closed) return
		// 「還沒有誰算慢」和「還要等多久」要用同一個時間判斷：各讀一次時鐘，中間剛好跨過 `SLOW_MS` 時會兩邊都不成立，等著的就再也沒有人叫醒。
		let now = performance.now()
		for (let found = pick(now); found; found = pick(now = performance.now())) {
			const { slot, entry } = found
			entry.attempts++
			slot.running = { entry, started: performance.now() }
			slot.served++
			entry.control?.started()
			slot.worker.ref()
			if (isState(entry)) watch(slot, entry)
			try { send(slot, entry) }
			catch (error) {
				finish(slot)
				entry.reject(notStarted(error))
			}
		}
		// 沒有工作的 worker 不擋程序結束。
		for (const slot of slots) if (!slot.running) slot.worker.unref()
		// 有還不知道快慢的在等：等正在算的都變成慢的，再看一次。
		if (nextOf('quick')) {
			const left = slots.flatMap(slot => slot.running && !isSlow(slot, now) ? [SLOW_MS - (now - slot.running.started)] : [])
			if (left.length > 0) timer = setTimeout(advance, Math.max(1, Math.ceil(Math.max(...left))))
		}
	}

	return Object.freeze({
		execute: (job: ClaimJob, control?: ClaimControl) => new Promise<unknown>((resolve, reject) => {
			if (closed) return reject(new ClaimRunError('The server is shutting down, so the claim was not checked.'))
			const entry: Entry = { id: next++, job, ...(control ? { control } : {}), resolve, reject, attempts: 0, slow: false }
			enqueue(entry)
			control?.cancelled(() => abandon(entry))
			control?.raised(() => raise(entry))
			advance()
		}),
		async close(): Promise<void> {
			closed = true
			clearTimeout(timer)
			const stopping = slots.splice(0)
			for (const slot of stopping) clearInterval(slot.watch)
			const queued = [...retries, ...Object.values(lines).flatMap(of => LEVELS.flatMap(level => [...of[level]]))]
			for (const entry of queued) unqueue(entry)
			for (const entry of [...stopping.flatMap(slot => slot.running ? [slot.running.entry] : []), ...queued]) entry.reject(new ClaimRunError('The server is shutting down, so the claim was not checked.'))
			await Promise.all(stopping.map(slot => slot.worker.terminate()))
		},
	})
}
