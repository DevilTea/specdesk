import type { TransitionGraph } from './graph'
import type { TransitionLoss, TransitionTrace, TransitionTraceStep } from './types'
import { CERTAIN, LOST } from './graph'
import { Integers } from './integers'

/** `visit` 回傳它就停下來。 */
export const STOP = -1

/** `from` 裡的特別值；大於等於 {@link FIRST} 的是前一個節點加 {@link FIRST}。沒走過的是 0。 */
const ROOT = 1
const FIRST = 2

/**
 * 走過整張圖。節點是「狀態 × 模式」（`absence` 的模式是「正在看著了沒有」，其他的主張只有一種模式），號碼是 `狀態 * modes + 模式`。
 *
 * 分兩段，每個節點只走一次：
 *
 * 1. 只從確定的起點走確定的邊，照步數由少到多，所以第一個確定的反例是最短的。
 * 2. 再走可能的起點和可能的邊，還有從那裡出發的每一條。
 *
 * 所以在第一段走到的節點，一定有一條確定做得到的走法；第二段才走到的，沒有。
 */
export class Walk<State, Label> {
	/** 照走到的先後。 */
	readonly order = new Integers()
	/** 前 `certain` 個是第一段走到的。 */
	certain = 0
	exhausted: string | undefined
	/** `order` 的前幾個看過它的邊。 */
	private looked = 0
	private readonly from = new Integers()
	private readonly via = new Integers()
	private readonly lost = new Map<number, { readonly node: number, readonly certain: boolean }>()
	private readonly collected = new Set<number>()

	constructor(readonly graph: TransitionGraph<State, Label>, private readonly modes = 1) {}

	/**
	 * `visit` 看一個時刻：`arrived` 是走到時的模式，回傳離開時的模式，或 {@link STOP}。走到的當下就看，用完預算之前看到的都算數。
	 *
	 * 看一個時刻之前、展開之前各問一次要不要停：圖先前就展開過時，算條件一樣要時間；一次走到很多狀態之後，展開它們也是。
	 */
	run(visit: (state: number, arrived: number, certain: boolean, node: number) => number): void {
		const leaving = new Integers()
		const later: [node: number, from: number, doubt: number][] = []
		let stopped = false
		const spent = () => {
			this.exhausted = this.graph.stopped()
			stopped = this.exhausted !== undefined
			return stopped
		}
		const arrive = (node: number, from: number, doubt: number, certain: boolean) => {
			if (stopped || this.from.get(node) !== 0 || spent())
				return
			this.from.set(node, from)
			this.via.set(node, doubt)
			this.order.push(node)
			if (certain)
				this.certain = this.order.length
			const mode = visit(this.stateOf(node), node % this.modes, certain, node)
			if (mode === STOP)
				stopped = true
			else
				leaving.set(node, mode)
		}
		const drain = (certain: boolean) => {
			while (!stopped && this.looked < this.order.length && !spent()) {
				const node = this.order.get(this.looked++)
				const state = this.stateOf(node)
				const whole = this.graph.open(state)
				const end = this.graph.end(state)
				for (let edge = this.graph.begin(state); edge < end; edge++) {
					const target = this.graph.target(edge)
					const doubt = this.graph.doubt(edge)
					if (target === LOST) {
						if (!this.lost.has(doubt))
							this.lost.set(doubt, { node, certain })
						continue
					}
					const next = target * this.modes + leaving.get(node)
					if (this.from.get(next) !== 0)
						continue
					if (certain && doubt !== CERTAIN)
						later.push([next, node + FIRST, doubt])
					else
						arrive(next, node + FIRST, doubt, certain)
				}
				if (!whole && !stopped) {
					stopped = true
					this.exhausted = 'states'
				}
			}
		}
		for (const { state, doubt } of this.graph.starts) {
			if (doubt === CERTAIN)
				arrive(state * this.modes, ROOT, doubt, true)
			else
				later.push([state * this.modes, ROOT, doubt])
		}
		drain(true)
		for (const [node, from, doubt] of later)
			arrive(node, from, doubt, false)
		drain(false)
	}

	stateOf(node: number): number {
		return Math.floor(node / this.modes)
	}

	/** 這一次走過幾個不同的狀態、看過它們的幾條邊，和範圍沒有列出來的走法的原因。別的主張先展開過、這次沒有看的不算。 */
	totals(): { states: number, edges: number, omitted: string[] } {
		const seen = new Set<number>()
		const omitted = new Set<string>()
		let edges = 0
		for (let index = 0; index < this.order.length; index++) {
			const state = this.stateOf(this.order.get(index))
			if (seen.has(state))
				continue
			seen.add(state)
			// 看過邊的都排在前面，所以同一個狀態第一次出現時，就知道有沒有看過。
			if (index >= this.looked)
				continue
			edges += this.graph.end(state) - this.graph.begin(state)
			this.graph.doubts(this.graph.omission(state))
				?.forEach(reason => omitted.add(reason))
		}
		return { states: seen.size, edges, omitted: [...omitted].sort() }
	}

	/** 走到這個節點的那條走法不確定的原因。每個節點只收集一次。 */
	collect(node: number, into: Set<string>): void {
		for (let current: number | undefined = node; current !== undefined && !this.collected.has(current); current = this.before(current)) {
			this.collected.add(current)
			this.graph.doubts(this.via.get(current))
				?.forEach(reason => into.add(reason))
		}
	}

	private before(node: number): number | undefined {
		const from = this.from.get(node)
		return from >= FIRST ? from - FIRST : undefined
	}

	/** 從起點到這個節點，每一刻的節點。 */
	path(node: number): number[] {
		const path: number[] = []
		for (let current: number | undefined = node; current !== undefined; current = this.before(current))
			path.push(current)
		return path.reverse()
	}

	trace(node: number): TransitionTrace<State, Label> {
		const [root, ...rest] = this.path(node) as [number, ...number[]]
		let before = this.stateOf(root)
		const steps = rest.map((current): TransitionTraceStep<State, Label> => {
			const state = this.stateOf(current)
			const step = this.graph.step(before, state, this.via.get(current))
			before = state
			return { label: step.label, state: this.graph.state(state), ...(step.doubts ? { doubts: step.doubts } : {}) }
		})
		return { start: this.graph.start(this.stateOf(root), this.via.get(root)), steps }
	}

	/** 碰到的每一種「不知道會變成什麼」；第一個是最先碰到的。 */
	losses(): readonly TransitionLoss<State, Label>[] {
		return Array.from(this.lost, ([doubt, { node, certain }]) => {
			const { start, steps } = this.trace(node)
			const { label } = this.graph.step(this.stateOf(node), LOST, doubt)
			const doubts = this.graph.doubts(doubt)!
			return { doubts, reached: certain ? 'certainly' as const : 'possibly' as const, trace: { start, steps: [...steps, { label, lost: true as const, doubts }] } }
		})
	}

	/** 走到「不知道會變成什麼」的原因：那一步的，和走到那裡之前的。 */
	collectLosses(into: Set<string>): void {
		for (const [doubt, { node }] of this.lost) {
			this.graph.doubts(doubt)!.forEach(reason => into.add(reason))
			this.collect(node, into)
		}
	}
}
