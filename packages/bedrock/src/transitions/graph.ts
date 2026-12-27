import type { TransitionBudget, TransitionReasons, TransitionStart, TransitionStep, TransitionSystem } from './types'
import { Integers } from './integers'

/** 「不知道會變成什麼」在邊裡的號碼；狀態從 0 開始。 */
export const LOST = -1
/** 確定做得到的邊的原因號碼。 */
export const CERTAIN = 0

export class Exhausted extends Error {
	constructor(readonly what: string) {
		super(`The budget is used up: ${what}`)
	}
}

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
	private exhausted: Exhausted | undefined

	constructor(private readonly system: TransitionSystem<State, Label>, private readonly budget: TransitionBudget = {}) {
		const starts = Array.from(system.starts, ({ state, doubts }) => ({ state, doubt: this.doubtOf(doubts) }))
		if (starts.length === 0)
			throw new RangeError('A transition system needs at least one start')
		this.starts = starts.map(({ state, doubt }) => ({ state: this.indexOf(state), doubt }))
	}

	state(index: number): State {
		return this.known[index]!
	}

	/** 原因號碼是哪幾個原因；{@link CERTAIN} 沒有。 */
	doubts(doubt: number): TransitionReasons | undefined {
		return this.reasons[doubt]
	}

	/** 展開一個狀態，展開過的什麼都不做。用完預算時丟出 {@link Exhausted}，之後再要沒展開過的也一樣。 */
	open(index: number): void {
		if (this.last.get(index) === 0)
			this.expand(index)
	}

	/** 展開過的狀態的邊是 `begin` 到 `end`（不含）。 */
	begin(index: number): number {
		return this.first.get(index)
	}

	end(index: number): number {
		return this.last.get(index) - 1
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
		this.exhausted ??= this.spent()
		if (this.exhausted)
			throw this.exhausted
		const { steps, omitted } = this.system.next(this.state(index))
		const start = this.targets.length
		const seen = new Set<string>()
		for (const step of steps) {
			const target = step.lost ? LOST : this.indexOf(step.to)
			const doubt = this.doubtOf(step.doubts)
			if (target === LOST && doubt === CERTAIN)
				throw new TypeError('A step that loses the state needs doubts')
			const edge = `${target} ${doubt}`
			if (seen.has(edge))
				continue
			seen.add(edge)
			this.targets.push(target)
			this.why.push(doubt)
		}
		this.omissions.set(index, this.doubtOf(omitted))
		this.first.set(index, start)
		this.last.set(index, this.targets.length + 1)
	}

	private spent(): Exhausted | undefined {
		if (this.known.length > (this.budget.maxStates ?? Number.POSITIVE_INFINITY))
			return new Exhausted('states')
		const stopped = this.budget.stop?.()
		return stopped === undefined ? undefined : new Exhausted(stopped)
	}

	private indexOf(state: State): number {
		const key = this.system.key(state)
		let index = this.indexes.get(key)
		if (index === undefined) {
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
