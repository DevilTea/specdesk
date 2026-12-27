import type { TransitionBudget, TransitionReasons, TransitionStart, TransitionStep, TransitionSystem } from './types'
import { Integers } from './integers'

/** 「不知道會變成什麼」在邊裡的號碼；狀態從 0 開始。 */
export const LOST = -1
/** 確定做得到的邊的原因號碼。 */
export const CERTAIN = 0

/**
 * 用到才展開的狀態圖，每個狀態只問一次 `next`。同一份可以問好幾條主張。
 *
 * 邊只存「到哪一個狀態」和「為什麼不確定」兩個整數，不存 `label`：要印走法時再問一次 `next`（{@link TransitionGraph.step}）。
 */
export class TransitionGraph<State, Label> {
	readonly starts: readonly { readonly state: number, readonly doubt: number }[]
	private readonly known: State[] = []
	private readonly indexes = new Map<string, number>()
	private readonly targets = new Integers()
	private readonly why = new Integers()
	/** 每個狀態的邊從哪裡到哪裡；`last` 是 0 表示還沒展開（存的時候多加 1）。 */
	private readonly first = new Integers()
	private readonly last = new Integers()
	private readonly reasons: (TransitionReasons | undefined)[] = [undefined]
	private readonly reasonIndexes = new Map<string, number>()
	private readonly omissions = new Integers()
	/** 狀態數用完時，只展開到一半的狀態。看到的邊留著，但是不能當成全部。 */
	private readonly cut = new Set<number>()
	private readonly maxStates: number

	constructor(private readonly system: TransitionSystem<State, Label>, private readonly budget: TransitionBudget = {}) {
		if (budget.maxStates !== undefined && (!Number.isSafeInteger(budget.maxStates) || budget.maxStates < 1))
			throw new RangeError('Invalid transition budget: maxStates.')
		this.maxStates = budget.maxStates ?? Number.POSITIVE_INFINITY
		const starts = Array.from(system.starts, ({ state, doubts }) => ({ state, doubt: this.doubtOf(doubts) }))
		if (starts.length === 0)
			throw new RangeError('A transition system needs at least one start')
		this.starts = starts.map(({ state, doubt }) => ({ state: this.indexOf(state, Number.POSITIVE_INFINITY)!, doubt }))
	}

	state(index: number): State {
		return this.known[index]!
	}

	/** 原因號碼是哪幾個原因；{@link CERTAIN} 沒有。 */
	doubts(doubt: number): TransitionReasons | undefined {
		return this.reasons[doubt]
	}

	/** 展開一個狀態，展開過的什麼都不做。狀態數不夠、沒有展開完時是 false：看到的邊照樣拿得到。 */
	open(index: number): boolean {
		if (this.last.get(index) === 0)
			this.expand(index)
		return !this.cut.has(index)
	}

	/** 呼叫端要不要停下來，和為什麼。 */
	stopped(): string | undefined {
		return this.budget.stop?.()
	}

	/** {@link open} 過的狀態的邊是 `begin` 到 `end`（不含）。 */
	begin(index: number): number {
		return this.first.get(index)
	}

	end(index: number): number {
		return this.last.get(index) - 1
	}

	/** 狀態被改過時 `key` 會不同；那時後面的結論都不能信，所以丟錯。 */
	verify(index: number, by: string): void {
		if (this.indexes.get(this.system.key(this.state(index))) !== index)
			throw new TypeError(`${by} changed a state it was given`)
	}

	target(edge: number): number {
		return this.targets.get(edge)
	}

	doubt(edge: number): number {
		return this.why.get(edge)
	}

	/** 展開過的狀態，範圍沒有列出來的走法的原因號碼；沒有是 {@link CERTAIN}。 */
	omission(index: number): number {
		return this.omissions.get(index)
	}

	private expand(index: number): void {
		const { steps, omitted } = this.system.next(this.state(index))
		const start = this.targets.length
		const seen = new Set<string>()
		for (const step of steps) {
			const doubt = this.doubtOf(step.doubts)
			const target = step.lost ? LOST : this.indexOf(step.to, this.maxStates)
			if (target === undefined) {
				this.cut.add(index)
				break
			}
			if (target === LOST && doubt === CERTAIN)
				throw new TypeError('A step that loses the state needs doubts')
			const edge = `${target} ${doubt}`
			if (seen.has(edge))
				continue
			seen.add(edge)
			this.targets.push(target)
			this.why.push(doubt)
		}
		this.verify(index, 'next')
		this.omissions.set(index, this.doubtOf(omitted))
		this.first.set(index, start)
		this.last.set(index, this.targets.length + 1)
	}

	/** 沒看過的狀態給新的號碼；已經有 `limit` 個時不給，是 undefined。 */
	private indexOf(state: State, limit: number): number | undefined {
		const key = this.system.key(state)
		let index = this.indexes.get(key)
		if (index === undefined && this.known.length < limit) {
			index = this.known.length
			this.indexes.set(key, index)
			this.known.push(state)
		}
		return index
	}

	/** 一組原因的號碼；順序和重複不算不同。 */
	doubtOf(doubts: TransitionReasons | undefined): number {
		if (doubts === undefined)
			return CERTAIN
		// 空的看不出是確定還是忘了寫，不能猜。
		if (doubts.length === 0)
			throw new TypeError('Doubts need at least one reason; leave them out when it is certain')
		const sorted = [...new Set(doubts)].sort() as unknown as TransitionReasons
		const key = JSON.stringify(sorted)
		let index = this.reasonIndexes.get(key)
		if (index === undefined) {
			index = this.reasons.length
			this.reasonIndexes.set(key, index)
			this.reasons.push(sorted)
		}
		return index
	}

	start(index: number, doubt: number): TransitionStart<State> {
		const doubts = this.doubts(doubt)
		return { state: this.state(index), ...(doubts ? { doubts } : {}) }
	}

	/** 一條邊原本的那一步（好幾步去同一個狀態、原因也相同時是第一個）。 */
	step(from: number, target: number, doubt: number): TransitionStep<State, Label> {
		for (const step of this.system.next(this.state(from)).steps) {
			if (this.doubtOf(step.doubts) === doubt && (step.lost ? target === LOST : target !== LOST && this.indexes.get(this.system.key(step.to)) === target))
				return step
		}
		throw new Error('next did not give the same steps when it was asked again')
	}
}

/** 建立一份狀態圖；`budget` 是全部的主張共用的。 */
export function createTransitionGraph<State, Label>(system: TransitionSystem<State, Label>, budget?: TransitionBudget): TransitionGraph<State, Label> {
	return new TransitionGraph(system, budget)
}
