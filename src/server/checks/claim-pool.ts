import { Worker } from 'node:worker_threads'

import { diagnostics } from '../../logging/diagnostics'
import { ClaimRunError, type ClaimControl, type ClaimExecutor, type ClaimUrgency } from '../../platform/semantic/claim-runner'
import type { ClaimJob } from '../../platform/semantic/claim-slice'

/**
 * 主張的證明和抽樣在 worker thread 算（D499；11 §6、21 §4）。
 *
 * **為什麼是 worker thread**：bedrock 的一次證明是同步的，中途讓不出執行緒，用完預算要好幾秒（D488 量到 5–8.5 秒），在處理請求的執行緒上算，這段時間整個服務都不回應。
 * 把工作切成小段在主執行緒上輪流做要改 bedrock 的求解器；另開一個程序要多一份啟動和生命週期的管理，訊息一樣要序列化。worker thread 由作業系統排程，結果和直接呼叫相同。
 *
 * **慢的主張不擋別人的小主張**：平常只有一個 worker，照要求的順序一次一個。一個主張算超過 {@link SLOW_MS}、又有別的在等時，才開第二個 worker。一個 worker 留給還不知道快慢的
 * 主張：知道是慢的（算過這麼久、停掉過的）要等別的慢主張算完才開始。兩個 worker 都被慢的主張佔住、又有還不知道快慢的在等時，把後開始的那一個停掉，之後從頭算，每個主張最多停
 * 一次。一次驗證一次只交一個主張，所以小主張前面最多等別的呼叫端各一個 {@link SLOW_MS}，不等慢的主張算完。
 * 時間只決定先算誰，不決定算到哪裡：停掉的一律從頭算完，結果和順序、機器速度無關（`claim-slice.ts`）。
 *
 * **死掉時**（例如記憶體用完）：正在算的主張在新的 worker 上重試一次，再死就丟出 {@link ClaimRunError}，別的照樣算。主張裡丟出的例外不重試，同樣的內容會再丟一次。
 *
 * **有人在等的先算**（{@link ClaimUrgency}）：排隊的分三級，讀取在等的（一次只要一個）、`wait` 在等的（可能是一整份內容）、背景的；同一級照要求的順序。等著的主張有人開始等時往前提
 * （`control.raised`）。高的一級一直有主張時，低的每被越過 {@link PASS_LIMIT} 次就輪到一個，所以背景的一定算得到。背景的只用一個 worker：第二個留給有人在等的，不必等它空出來。已經在算的不為了讓位停掉；知道是慢的主張同時只算一個，也照這個順序挑。
 *
 * **不再需要的**（`control.cancelled`，例如變更集又寫入、關閉了）：還沒開始的拿掉，正在算的停掉那個 worker，不佔著別人要的時間。一次停很多個時全部拿掉之後才看下一個算誰，不會為了
 * 馬上也要停的主張開 worker。
 */
export type ClaimRequest = Readonly<{ id: number; job: Omit<ClaimJob, 'resources'> & Readonly<{ resources?: ClaimJob['resources'] }> }>
/** `missing`：worker 沒有留著這份內容，要連內容再傳一次。 */
export type ClaimReply = Readonly<{ id: number; value?: unknown; error?: string; missing?: true }>

export type ClaimPool = Readonly<{ execute: ClaimExecutor; close(): Promise<void> }>

type Entry = Readonly<{ id: number; job: ClaimJob; control?: ClaimControl; resolve: (value: unknown) => void; reject: (error: Error) => void }> & { attempts: number; slow: boolean }
/** 排隊的主張：照要求的順序，拿掉任何一個都不用找。 */
type Line = Readonly<Record<ClaimUrgency, Set<Entry>>>
const LEVELS: readonly ClaimUrgency[] = ['read', 'wait', 'background']
/** 一個 worker 和它正在算的主張。`sent` 是最近傳過去的內容。 */
type Slot = { readonly worker: Worker; readonly sent: Set<string>; running?: Readonly<{ entry: Entry; started: number }> }

/** 一個主張最多在幾個 worker 上試。 */
const ATTEMPTS = 2
const WORKERS = 2
/** 算超過這麼久的主張算慢的。 */
export const SLOW_MS = 250
/** 低的一級被越過幾次之後輪到它。 */
export const PASS_LIMIT = 4
/** 記幾份傳過的內容；worker 留的份數相同（`claim-job.ts` 的 `CLAIM_WORLD_LIMIT`），對不上時它回 `missing`。 */
const SENT_LIMIT = 8

/** 停掉的都用同一個錯誤：一次可能停幾千個，不替每個記一份呼叫堆疊。 */
const ABANDONED = new ClaimRunError('Nothing needs this claim any more, so it was not checked.')

/** `code` 是打包好的 worker（CommonJS，`bundle-claim-worker.mjs`）。 */
export function createClaimPool(code: string): ClaimPool {
	const line = (): Line => ({ read: new Set(), wait: new Set(), background: new Set() })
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

	function open(): Slot {
		// 不繼承環境變數和啟動參數（worker 不需要，也不該拿到機密）。
		const slot: Slot = { worker: new Worker(code, { eval: true, env: {}, execArgv: [], argv: [], name: 'specdesk-claims' }), sent: new Set() }
		let failure: string | undefined
		slot.worker.on('message', (reply: ClaimReply) => {
			const entry = slot.running?.entry
			if (!slots.includes(slot) || entry?.id !== reply.id) return
			if (reply.missing) {
				slot.sent.delete(entry.job.content)
				return send(slot, entry)
			}
			delete slot.running
			if (reply.error === undefined) entry.resolve(reply.value)
			else entry.reject(new Error(reply.error))
			advance()
		})
		slot.worker.on('error', (error) => { failure = error instanceof Error ? error.message : String(error) })
		slot.worker.on('exit', (status) => {
			if (!drop(slot)) return
			const entry = slot.running?.entry
			if (entry) {
				diagnostics.warn(`specdesk: the check worker stopped while it checked a claim (${failure ?? `exit code ${status}`}; attempt ${entry.attempts} of ${ATTEMPTS}).`)
				if (entry.attempts < ATTEMPTS) retries.add(entry)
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
		return true
	}

	/** 停掉一個 worker；它正在算的由呼叫端處理。 */
	function stop(slot: Slot): void {
		drop(slot)
		void slot.worker.terminate()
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
		return level && lines[kind][level].values().next().value
	}

	/** `entry` 開始算了：從佇列拿掉，記下它越過了哪幾級。 */
	function take(entry: Entry): void {
		const at = LEVELS.findIndex(level => lines.quick[level].has(entry) || lines.slow[level].has(entry))
		unqueue(entry)
		if (at < 0) return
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

	/** 給還不知道快慢的主張用的 worker：閒著的、還沒開的，或停掉一個慢主張空出來的；前面的可能馬上算完時沒有。 */
	function slotForQuick(now: number): Slot | undefined {
		const idle = slots.find(slot => !slot.running)
		if (idle) return idle
		if (slots.length === 0) return open()
		if (!slots.every(slot => isSlow(slot, now))) return undefined
		if (slots.length < WORKERS) return open()
		// 停過一次的不再停，所以每個主張最後都算得完。
		const latest = slots.filter(slot => !slot.running!.entry.slow).sort((a, b) => b.running!.started - a.running!.started)[0]
		if (!latest) return undefined
		const { entry } = latest.running!
		stop(latest)
		entry.slow = true
		entry.attempts--
		enqueue(entry)
		return open()
	}

	/** 慢的主張只在沒有別的慢主張在算、有 worker 閒著時開始。 */
	function slotForSlow(now: number): Slot | undefined {
		if (slots.some(slot => isSlow(slot, now))) return undefined
		return slots.find(slot => !slot.running) ?? (slots.length === 0 ? open() : undefined)
	}

	/** 下一個能開始的主張和給它的 worker，照順序。慢的先看：它最多佔一個 worker，另一個隨時可以給別的主張，所以源源不絕的小主張也不會讓它一直等。 */
	function pick(now: number): Readonly<{ slot: Slot; entry: Entry }> | undefined {
		for (const kind of ['slow', 'quick'] as const) {
			const entry = nextOf(kind)
			if (!entry || (lines[kind].background.has(entry) && passed.background < PASS_LIMIT && slots.some(slot => slot.running))) continue
			let slot: Slot | undefined
			try { slot = kind === 'slow' ? slotForSlow(now) : slotForQuick(now) }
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
			entry.control?.started()
			slot.worker.ref()
			try { send(slot, entry) }
			catch (error) {
				delete slot.running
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
			const queued = [...retries, ...Object.values(lines).flatMap(of => LEVELS.flatMap(level => [...of[level]]))]
			for (const entry of queued) unqueue(entry)
			for (const entry of [...stopping.flatMap(slot => slot.running ? [slot.running.entry] : []), ...queued]) entry.reject(new ClaimRunError('The server is shutting down, so the claim was not checked.'))
			await Promise.all(stopping.map(slot => slot.worker.terminate()))
		},
	})
}
