import type { TransitionGraph } from './graph'
import type { TransitionCheckOptions, TransitionClaim, TransitionCondition, TransitionResult, TransitionTrace } from './types'
import { CERTAIN, LOST } from './graph'
import { Integers } from './integers'
import { STOP, Walk } from './walk'

const YES = 1
const NO = 2
/** 不知道：這個數字加原因號碼。 */
const UNKNOWN = 3

/** `absence` 的模式：沒有在看、可能在看、確定在看。 */
const IDLE = 0
const MAYBE = 1
const WATCHING = 2

type Judge = (state: number) => number
type Possible<State, Label> = Extract<TransitionResult<State, Label>, { status: 'undecided' }>['possible']

/** 一個條件，每個狀態只問一次。答案看不懂、或改到了狀態，就丟錯：猜的會說錯結論。 */
function judge<State, Label>(graph: TransitionGraph<State, Label>, name: string, condition: TransitionCondition<State>): Judge {
	if (typeof condition !== 'function')
		throw new TypeError(`The claim needs \`${name}\``)
	const known = new Integers()
	return (state) => {
		let truth = known.get(state)
		if (truth === 0) {
			const given = condition(graph.state(state))
			graph.verify(state, name)
			if (typeof given !== 'boolean' && !(Array.isArray(given?.unknown) && given.unknown.length > 0))
				throw new TypeError(`\`${name}\` must answer true, false or { unknown: [reason, …] }`)
			truth = given === true ? YES : given === false ? NO : UNKNOWN + graph.doubtOf(given.unknown)
			known.set(state, truth)
		}
		return truth
	}
}

/** 這個時刻要不要判斷。 */
function asks<State, Label>(graph: TransitionGraph<State, Label>, claim: TransitionClaim<State>): (state: number) => boolean {
	const given = claim.applies
	if (given === undefined)
		return () => true
	const applies = judge(graph, 'applies', (state) => {
		const answer = given(state)
		if (typeof answer !== 'boolean')
			throw new TypeError('`applies` must answer true or false')
		return answer
	})
	return state => applies(state) === YES
}

/** 說「走不到」「沒有路」之前，這些都要沒有：範圍沒有列出來的，和模型本身沒有放進去的走法。 */
const boundsOf = (omitted: readonly string[], options: TransitionCheckOptions): readonly string[] => [...new Set([...omitted, ...options.limits ?? []])].sort()

/**
 * 回答一條主張（17 章 §2、§5.3）。寧可說沒有查完：確定的答案只靠確定的起點、確定的步驟和不是「不知道」的條件；說成立、走不到之前，可能的也都走過。
 *
 * 不知道的事只有三種：條件是不知道、步驟或起點不確定、走到「不知道會變成什麼」。最後一種之後的每一個條件都是不知道，所以碰到就不說成立。
 */
export function checkTransitions<State, Label>(graph: TransitionGraph<State, Label>, claim: TransitionClaim<State>, options: TransitionCheckOptions = {}): TransitionResult<State, Label> {
	switch (claim.kind) {
		case 'recoverability': return checkRecoverability(graph, claim, options)
		case 'invariant':
		case 'reachability':
		case 'absence': return checkMoments(graph, claim, options)
		default: throw new TypeError(`Unknown claim kind: ${String((claim as { readonly kind: unknown }).kind)}`)
	}
}

/** 前提：從來沒有成立、不確定碰不碰得到（不知道，或只在可能走得到的時刻成立），或確定碰得到（D570 (4)）。 */
type Premise = 'premise' | 'unsure' | undefined
const premised = (before: Premise, truth: number, certain: boolean): Premise => truth === NO ? before : truth === YES && certain ? undefined : before && 'unsure'

/** 看一個時刻：找到了沒有，看到哪些不知道，和離開時的模式。 */
interface Moment { found: 'certainly' | 'possibly' | undefined, readonly unknown: number[], mode: number }

function checkMoments<State, Label>(graph: TransitionGraph<State, Label>, claim: Exclude<TransitionClaim<State>, { kind: 'recoverability' }>, options: TransitionCheckOptions): TransitionResult<State, Label> {
	const applies = asks(graph, claim)
	let premise: Premise = claim.kind === 'absence' ? 'premise' : undefined
	let look: (state: number, arrived: number, certain: boolean) => Moment
	let watchedFrom: ((path: readonly number[]) => number) | undefined
	if (claim.kind === 'absence') {
		const after = judge(graph, 'after', claim.after)
		const until = judge(graph, 'until', claim.until ?? (() => false))
		const never = judge(graph, 'never', claim.never)
		const neverAtStart = judge(graph, 'neverAtStart', claim.neverAtStart)
		// 順序照 D570 (5)：先 `until`，還在看才看 `never`，最後看 `after`。
		look = (state, arrived, certainly) => {
			const moment: Moment = { found: undefined, unknown: [], mode: arrived }
			const see = (truth: number, certain: boolean) => {
				if (truth === YES)
					moment.found = certain ? 'certainly' : moment.found ?? 'possibly'
				else if (truth >= UNKNOWN)
					moment.unknown.push(truth - UNKNOWN)
			}
			if (moment.mode !== IDLE) {
				const stops = until(state)
				if (stops === YES) {
					moment.mode = IDLE
				}
				else if (stops >= UNKNOWN) {
					moment.unknown.push(stops - UNKNOWN)
					moment.mode = MAYBE
				}
			}
			if (moment.mode !== IDLE)
				see(never(state), moment.mode === WATCHING)
			const begins = after(state)
			premise = premised(premise, begins, certainly)
			if (begins !== NO) {
				if (begins === YES) {
					moment.mode = WATCHING
				}
				else {
					moment.unknown.push(begins - UNKNOWN)
					moment.mode = Math.max(moment.mode, MAYBE)
				}
				see(neverAtStart(state), begins === YES)
			}
			return moment
		}
		// 最後一刻是反例時，從哪一刻開始看的：最近一次確定開始的，沒有就是最近一次可能開始的；停了之後重新算。
		watchedFrom = (path) => {
			let certain: number | undefined
			let maybe: number | undefined
			let from = path.length - 1
			for (const [index, node] of path.entries()) {
				const state = Math.floor(node / 3)
				if (!applies(state))
					continue
				if (node % 3 !== IDLE && until(state) === YES)
					certain = maybe = undefined
				const begins = after(state)
				// 最後一刻自己也可能是開始的那一刻：確定開始而且當下就成立的最確定，再來是之前就在看的。
				if (index === path.length - 1) {
					const earlier = certain ?? maybe
					const now = begins === YES && neverAtStart(state) === YES
					if (!now && earlier !== undefined && never(state) === YES)
						from = earlier
				}
				if (begins === YES)
					certain = index
				else if (begins !== NO)
					maybe = index
			}
			return from
		}
	}
	else {
		const assert = judge(graph, 'assert', claim.assert)
		const wanted = claim.kind === 'reachability' ? YES : NO
		look = (state) => {
			const truth = assert(state)
			return { found: truth === wanted ? 'certainly' : undefined, unknown: truth >= UNKNOWN ? [truth - UNKNOWN] : [], mode: IDLE }
		}
	}

	const walk = new Walk(graph, claim.kind === 'absence' ? 3 : 1)
	const reasons = new Set<string>()
	let applied = false
	let answer: number | undefined
	let possible: number | undefined
	let unknown: number | undefined
	walk.run((state, arrived, certain, node) => {
		if (!applies(state))
			return arrived
		applied = true
		const moment = look(state, arrived, certain)
		if (certain && moment.found === 'certainly') {
			answer = node
			return STOP
		}
		if (moment.found) {
			possible ??= node
			walk.collect(node, reasons)
		}
		if (moment.unknown.length > 0) {
			unknown ??= node
			walk.collect(node, reasons)
			for (const doubt of moment.unknown)
				graph.doubts(doubt)!.forEach(reason => reasons.add(reason))
		}
		return moment.mode
	})

	const traced = (node: number): TransitionTrace<State, Label> => ({ ...walk.trace(node), ...(watchedFrom ? { watchedFrom: watchedFrom(walk.path(node)) } : {}) })
	const losses = walk.losses()
	const checked = { ...walk.totals(), losses }
	if (answer !== undefined)
		return { ...checked, status: claim.kind === 'reachability' ? 'holds' : 'fails', trace: traced(answer) }
	walk.collectLosses(reasons)
	// 主體從來沒有存在過，又有沒列出來的走法時，分不出是做不到還是試得不夠（D570 (8)）。
	for (const reason of claim.kind === 'reachability' ? boundsOf(checked.omitted, options) : applied ? [] : checked.omitted)
		reasons.add(reason)
	const undecided = walk.exhausted !== undefined || possible !== undefined || unknown !== undefined || losses.length > 0 || reasons.size > 0
	if (!undecided) {
		if (claim.kind === 'reachability')
			return { ...checked, status: 'fails', ...(applied ? {} : { vacuous: 'subject' as const }) }
		const vacuous = applied ? premise : 'subject'
		return { ...checked, status: 'holds', ...(vacuous ? { vacuous } : {}) }
	}
	const shown: Possible<State, Label> = possible !== undefined
		? { ends: 'found', trace: traced(possible) }
		: unknown !== undefined
			? { ends: 'unknown', trace: walk.trace(unknown) }
			: losses[0] && { ends: 'lost', trace: losses[0].trace }
	return { ...checked, status: 'undecided', reasons: [...reasons].sort(), ...(walk.exhausted === undefined ? {} : { exhausted: walk.exhausted }), ...(shown ? { possible: shown } : {}) }
}

/**
 * 每一個可能走得到、`when` 不是確定不成立的時刻，都要有一條確定的路走到 `assert` 確定成立（包括當下）。
 *
 * 確定不成立：確定走得到、`when` 確定成立，而且連可能的路都沒有（`assert` 不知道、「不知道會變成什麼」都算可能的路），也沒有沒列出來的走法。
 */
function checkRecoverability<State, Label>(graph: TransitionGraph<State, Label>, claim: Extract<TransitionClaim<State>, { kind: 'recoverability' }>, options: TransitionCheckOptions): TransitionResult<State, Label> {
	const applies = asks(graph, claim)
	const when = judge(graph, 'when', claim.when ?? (() => true))
	const assert = judge(graph, 'assert', claim.assert)
	const walk = new Walk(graph)
	// 條件在走的時候就算，和走法一起算在預算裡；下面再問只是查答案。
	walk.run((state) => {
		if (applies(state)) {
			when(state)
			assert(state)
		}
		return IDLE
	})
	const losses = walk.losses()
	const checked = { ...walk.totals(), losses }
	const bounds = boundsOf(checked.omitted, options)
	const reasons = new Set<string>()
	if (walk.exhausted !== undefined) {
		bounds.forEach(reason => reasons.add(reason))
		walk.collectLosses(reasons)
		return { ...checked, status: 'undecided', reasons: [...reasons].sort(), exhausted: walk.exhausted, ...(losses[0] ? { possible: { ends: 'lost', trace: losses[0].trace } } : {}) }
	}

	const { certainly, possibly } = routes(walk, state => applies(state) ? assert(state) : NO)
	let applied = false
	let premise: Premise = 'premise'
	let blocked: number | undefined
	let unsure: number | undefined
	const stuck: number[] = []
	for (let index = 0; index < walk.order.length; index++) {
		const state = walk.order.get(index)
		if (!applies(state))
			continue
		applied = true
		const asked = when(state)
		premise = premised(premise, asked, index < walk.certain)
		if (asked === NO)
			continue
		if (certainly.get(state) === YES)
			continue
		if (possibly.get(state) !== YES) {
			if (index < walk.certain && asked === YES && bounds.length === 0)
				return { ...checked, status: 'fails', trace: walk.trace(state) }
			blocked ??= state
		}
		else {
			unsure ??= state
		}
		if (asked >= UNKNOWN)
			graph.doubts(asked - UNKNOWN)!.forEach(reason => reasons.add(reason))
		walk.collect(state, reasons)
		stuck.push(state)
	}
	if (stuck.length === 0 && losses.length === 0) {
		if (!applied && checked.omitted.length > 0)
			return { ...checked, status: 'undecided', reasons: checked.omitted }
		const vacuous = applied ? premise : 'subject'
		return { ...checked, status: 'holds', ...(vacuous ? { vacuous } : {}) }
	}
	bounds.forEach(reason => reasons.add(reason))
	collectDetours(graph, stuck, certainly, possibly, assert, reasons)
	walk.collectLosses(reasons)
	const possible: Possible<State, Label> = blocked !== undefined
		? { ends: 'found', trace: walk.trace(blocked) }
		: unsure !== undefined
			? { ends: 'unknown', trace: walk.trace(unsure) }
			: { ends: 'lost', trace: losses[0]!.trace }
	return { ...checked, status: 'undecided', reasons: [...reasons].sort(), possible }
}

/** 從哪些狀態出發，有確定的路走到確定成立的，和有可能的路走到不是確定不成立的。從終點倒著走。 */
function routes<State, Label>(walk: Walk<State, Label>, assert: Judge): { certainly: Integers, possibly: Integers } {
	const { graph, order } = walk
	// 倒過來的邊：`heads` 是每個狀態最後一條進來的邊，`links` 接到前一條。號碼都多加 1，0 是沒有。
	const heads = new Integers()
	const links = new Integers()
	const sources = new Integers()
	const reachesLost: number[] = []
	for (let index = 0; index < order.length; index++) {
		const state = order.get(index)
		const end = graph.end(state)
		for (let edge = graph.begin(state); edge < end; edge++) {
			const target = graph.target(edge)
			sources.set(edge, state)
			if (target === LOST) {
				reachesLost.push(state)
				continue
			}
			links.set(edge, heads.get(target))
			heads.set(target, edge + 1)
		}
	}
	const back = (goals: readonly number[], through: (edge: number) => boolean): Integers => {
		const reached = new Integers()
		const queue = new Integers()
		const add = (state: number) => {
			if (reached.get(state) !== YES) {
				reached.set(state, YES)
				queue.push(state)
			}
		}
		goals.forEach(add)
		for (let at = 0; at < queue.length; at++) {
			for (let edge = heads.get(queue.get(at)); edge !== 0; edge = links.get(edge - 1)) {
				if (through(edge - 1))
					add(sources.get(edge - 1))
			}
		}
		return reached
	}
	const certain: number[] = []
	const open: number[] = [...reachesLost]
	for (let index = 0; index < order.length; index++) {
		const state = order.get(index)
		const truth = assert(state)
		if (truth === YES)
			certain.push(state)
		if (truth !== NO)
			open.push(state)
	}
	return { certainly: back(certain, edge => graph.doubt(edge) === CERTAIN), possibly: back(open, () => true) }
}

/** 沒有確定的路的那些狀態，是哪些不確定的步驟和不知道的條件擋住的：只看還可能到得了的方向。 */
function collectDetours<State, Label>(graph: TransitionGraph<State, Label>, stuck: readonly number[], certainly: Integers, possibly: Integers, assert: Judge, into: Set<string>): void {
	const seen = new Set(stuck)
	for (const state of seen) {
		if (possibly.get(state) !== YES)
			continue
		const truth = assert(state)
		if (truth >= UNKNOWN)
			graph.doubts(truth - UNKNOWN)!.forEach(reason => into.add(reason))
		const end = graph.end(state)
		for (let edge = graph.begin(state); edge < end; edge++) {
			const target = graph.target(edge)
			if (target !== LOST && possibly.get(target) !== YES)
				continue
			graph.doubts(graph.doubt(edge))
				?.forEach(reason => into.add(reason))
			if (target !== LOST && certainly.get(target) !== YES)
				seen.add(target)
		}
	}
}
