import type { TransitionGraph } from './graph'
import type { TransitionClaim, TransitionReasons, TransitionResult, TransitionStep, TransitionTruth } from './types'
import { describe, expect, it } from 'vitest'
import { checkTransitions } from './check'
import { createTransitionGraph } from './graph'

// 隨機的小圖，兩種獨立的比法：
//
// 1. 照 17 章 §2、§5.3 的定義直接算：從每一個可能開始看的時刻各走一次、每一個時刻各問一次有沒有路，不用乘積、不倒著走。
// 2. 把每一件不確定的事任意補成確定的，結論不能變（D523）。這裡完全不看引擎怎麼處理「不知道」。

type Truth = boolean | undefined
interface Edge { readonly to: number | 'lost', readonly certain: boolean }
interface World {
	readonly size: number
	readonly starts: readonly { readonly state: number, readonly certain: boolean }[]
	readonly edges: readonly (readonly Edge[])[]
	readonly omitted: readonly boolean[]
	readonly applies: readonly boolean[]
	readonly truths: Record<'assert' | 'when' | 'after' | 'until' | 'never' | 'neverAtStart', readonly Truth[]>
}
type Kind = TransitionClaim<number>['kind']
const KINDS: readonly Kind[] = ['invariant', 'reachability', 'recoverability', 'absence']

function random(seed: number) {
	let state = seed
	const next = () => {
		state = (state + 0x6D2B79F5) | 0
		let mixed = Math.imul(state ^ (state >>> 15), state | 1)
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
	}
	return { chance: (of: number) => next() < of, below: (limit: number) => Math.floor(next() * limit) }
}
type Random = ReturnType<typeof random>
const range = (size: number) => Array.from({ length: size }, (_, index) => index)

function world(dice: Random): World {
	const size = 1 + dice.below(6)
	// 一半的題目幾乎都是確定的，不然多半是沒有查完，比不到什麼。
	const doubtful = dice.chance(0.5) ? 0.3 : 0.05
	const edges = range(size)
		.map(() => range(dice.below(4))
			.map((): Edge => dice.chance(doubtful / 4) ? { to: 'lost', certain: false } : { to: dice.below(size), certain: !dice.chance(doubtful) }))
	const applies = range(size)
		.map(() => dice.chance(0.7))
	// 一旦要判斷，之後都要。
	for (const _ of applies) {
		edges.forEach((list, from) => list.forEach(({ to }) => {
			if (to !== 'lost' && applies[from])
				applies[to] = true
		}))
	}
	const truth = (likely: number) => range(size)
		.map((): Truth => dice.chance(doubtful / 2) ? undefined : dice.chance(likely))
	const likely = dice.chance(0.5) ? 0.8 : 0.3
	const never = truth(0.2)
	return {
		size,
		starts: range(1 + dice.below(2))
			.map(() => ({ state: dice.below(size), certain: !dice.chance(doubtful) })),
		edges,
		omitted: range(size)
			.map(() => dice.chance(doubtful / 5)),
		applies,
		truths: { assert: truth(likely), when: truth(0.6), after: truth(0.4), until: truth(0.3), never, neverAtStart: dice.chance(0.5) ? never : truth(0.2) },
	}
}

function graphOf(given: World): TransitionGraph<number, number> {
	return createTransitionGraph<number, number>({
		starts: given.starts.map(({ state, certain }) => ({ state, ...(certain ? {} : { doubts: [`start ${state}`] as const }) })),
		next: state => ({
			steps: given.edges[state]!.map(({ to, certain }, label): TransitionStep<number, number> => {
				const doubts: TransitionReasons = [`edge ${state}.${label}`]
				return to === 'lost' ? { label, lost: true, doubts } : { label, to, ...(certain ? {} : { doubts }) }
			}),
			...(given.omitted[state] ? { omitted: [`omitted ${state}`] as const } : {}),
		}),
		key: String,
	})
}

function run(given: World, kind: Kind, graph = graphOf(given)): TransitionResult<number, number> {
	const ask = (name: keyof World['truths']) => (state: number): TransitionTruth => given.truths[name][state] ?? { unknown: [`${name} ${state}`] }
	const applies = (state: number) => given.applies[state]!
	return checkTransitions(graph, kind === 'absence'
		? { kind, applies, after: ask('after'), until: ask('until'), never: ask('never'), neverAtStart: ask('neverAtStart') }
		: kind === 'recoverability' ? { kind, applies, when: ask('when'), assert: ask('assert') } : { kind, applies, assert: ask('assert') })
}

/** 從這些狀態出發，照 `through` 的邊走得到的（包括自己）；`stop` 的狀態不走進去。 */
function closure(given: World, from: readonly number[], through: (edge: Edge) => boolean, stop: (state: number) => boolean = () => false): Set<number | 'lost'> {
	const reached = new Set<number | 'lost'>(from)
	for (const state of reached) {
		if (state === 'lost')
			continue
		for (const edge of given.edges[state]!) {
			if (through(edge) && (edge.to === 'lost' || !stop(edge.to)))
				reached.add(edge.to)
		}
	}
	return reached
}

/** 照定義的答案。 */
function defined(given: World, kind: Kind): string {
	const { truths, applies } = given
	const certainly = [...closure(given, given.starts.filter(start => start.certain)
		.map(start => start.state), edge => edge.certain)] as number[]
	const all = closure(given, given.starts.map(start => start.state), () => true)
	const lost = all.has('lost')
	const possibly = [...all].filter((state): state is number => state !== 'lost')
	const omitted = possibly.some(state => given.omitted[state])
	const sure = certainly.filter(state => applies[state])
	const maybe = possibly.filter(state => applies[state])
	const vacuous = maybe.length === 0 ? ' subject' : ''
	// 主體沒有存在過，又有沒列出來的走法：分不出是做不到還是試得不夠（D570 (8)）。
	const untold = maybe.length === 0 && omitted
	if (kind === 'invariant') {
		if (sure.some(state => truths.assert[state] === false))
			return 'fails'
		return !lost && !untold && maybe.every(state => truths.assert[state] === true) ? `holds${vacuous}` : 'undecided'
	}
	if (kind === 'reachability') {
		if (sure.some(state => truths.assert[state] === true))
			return 'holds'
		return !lost && !omitted && maybe.every(state => truths.assert[state] === false) ? `fails${vacuous}` : 'undecided'
	}
	if (kind === 'recoverability') {
		const way = (state: number) => [...closure(given, [state], edge => edge.certain)].some(to => truths.assert[to as number] === true)
		const maybeWay = (state: number) => [...closure(given, [state], () => true)].some(to => to === 'lost' || truths.assert[to] !== false)
		if (!omitted && sure.some(state => truths.when[state] === true && !maybeWay(state)))
			return 'fails'
		const asked = maybe.filter(state => truths.when[state] !== false)
		if (lost || untold || !asked.every(way))
			return 'undecided'
		return `holds${vacuous || (asked.length === 0 ? ' premise' : sure.some(state => truths.when[state] === true) ? '' : ' unsure')}`
	}
	// 從開始看的那一刻往後，`until` 成立的時刻不算；`later` 不含開始的那一刻自己（繞回來才算）。
	const later = (begin: number, through: (edge: Edge) => boolean, stop: (state: number) => boolean) => {
		const first = given.edges[begin]!.filter(edge => through(edge) && edge.to !== 'lost' && !stop(edge.to))
			.map(edge => edge.to as number)
		return [...closure(given, first, through, stop)].filter((state): state is number => state !== 'lost')
	}
	for (const begin of sure.filter(state => truths.after[state] === true)) {
		if (truths.neverAtStart[begin] === true || later(begin, edge => edge.certain, state => truths.until[state] !== false)
			.some(state => truths.never[state] === true)) {
			return 'fails'
		}
	}
	const begins = maybe.filter(state => truths.after[state] !== false)
	const settled = begins.every((begin) => {
		const watched = later(begin, () => true, state => truths.until[state] === true)
		// 走到的下一刻 `until` 不知道的，也在 `watched` 裡：它只擋掉確定停了的。
		return truths.after[begin] === true && truths.neverAtStart[begin] === false && watched.every(state => truths.until[state] === false && truths.never[state] === false)
	})
	return lost || untold || !settled ? 'undecided' : `holds${vacuous || (begins.length === 0 ? ' premise' : sure.some(state => truths.after[state] === true) ? '' : ' unsure')}`
}

/** 走法和開始看的時刻都真的是反例（或走得到的例子），而且在 `fails`、`holds` 時整條都確定。 */
function verify(given: World, kind: Kind, result: TransitionResult<number, number>): void {
	const certain = result.status !== 'undecided'
	const trace = certain ? result.trace : result.possible?.trace
	if (!trace)
		return
	const start = given.starts.filter(({ state }) => state === trace.start.state)
	expect(start.some(entry => entry.certain === (trace.start.doubts === undefined)))
		.toBe(true)
	const moments = [trace.start.state]
	for (const step of trace.steps) {
		const edge = given.edges[moments.at(-1)!]![step.label]!
		expect([edge.to, edge.certain])
			.toEqual([step.lost ? 'lost' : step.state, step.doubts === undefined])
		if (!step.lost)
			moments.push(step.state)
	}
	if (certain) {
		expect([trace.start, ...trace.steps].every(step => step.doubts === undefined))
			.toBe(true)
	}
	const last = moments.at(-1)!
	const { truths } = given
	const ends = certain ? 'found' : result.possible!.ends
	if (ends !== 'found')
		return
	expect(given.applies[last])
		.toBe(true)
	if (kind === 'invariant' || kind === 'reachability') {
		expect(truths.assert[last])
			.toBe(kind === 'reachability')
	}
	if (kind === 'absence') {
		const from = trace.watchedFrom!
		const begins = truths.after[moments[from]!]
		const during = moments.slice(from + 1)
			.map(state => truths.until[state])
		expect(given.applies[moments[from]!])
			.toBe(true)
		expect(certain ? begins : begins !== false)
			.toBe(true)
		expect(during.every(stops => certain ? stops === false : stops !== true))
			.toBe(true)
		expect(truths[from === moments.length - 1 ? 'neverAtStart' : 'never'][last])
			.toBe(true)
	}
}

/** 把每一件不確定的事補成確定的：走法有或沒有，條件成立或不成立，「不知道會變成什麼」變成任何狀態。 */
function complete(given: World, dice: Random, more: boolean): World {
	const extra = 1 + dice.below(2)
	const size = given.size + extra
	const fresh = () => given.size + dice.below(extra)
	const edges = given.edges.map((list, from) => [
		...list.filter(edge => edge.certain || dice.chance(0.6))
			.map((edge): Edge => ({ to: edge.to === 'lost' ? fresh() : edge.to, certain: true })),
		...(more && given.omitted[from] && dice.chance(0.7) ? [{ to: fresh(), certain: true }] : []),
	])
	const known = given.starts.filter(start => start.certain || dice.chance(0.6))
	const fill = (truth: readonly Truth[]) => [...truth, ...range(extra)
		.map(() => undefined)].map(value => value ?? dice.chance(0.5))
	const never = fill(given.truths.never)
	return {
		size,
		// 至少要有一個真的起點；猜的都不對時，是別的什麼，這裡用猜的第一個。
		starts: (known.length > 0 ? known : given.starts.slice(0, 1)).map(({ state }) => ({ state, certain: true })),
		// 新的狀態可以再走回任何一個要判斷的狀態。
		edges: [...edges, ...range(extra)
			.map(() => range(dice.below(3))
				.map(() => dice.below(size))
				.filter(to => given.applies[to] ?? true)
				.map((to): Edge => ({ to, certain: true })))],
		omitted: range(size)
			.map(() => false),
		applies: [...given.applies, ...range(extra)
			.map(() => true)],
		truths: { ...given.truths, assert: fill(given.truths.assert), when: fill(given.truths.when), after: fill(given.truths.after), until: fill(given.truths.until), never, neverAtStart: fill(given.truths.neverAtStart) },
	}
}

const ROUNDS = 4000
// 平常每一題約 1 秒；整套一起跑、機器很忙時會慢好幾倍。
const TIMEOUT = 120_000

describe('random small systems', () => {
	it.each(KINDS)('answers %s as the definition does, with a genuine trace', (kind) => {
		const counts: Record<string, number> = {}
		for (let seed = 0; seed < ROUNDS; seed++) {
			const given = world(random(seed))
			const result = run(given, kind)
			const answer = `${result.status}${result.status !== 'undecided' && result.vacuous ? ` ${result.vacuous}` : ''}`
			expect(answer, `seed ${seed}`)
				.toBe(defined(given, kind))
			// 沒有查完一定說得出原因。
			if (result.status === 'undecided') {
				expect(result.reasons.length, `seed ${seed}`)
					.toBeGreaterThan(0)
			}
			verify(given, kind, result)
			counts[result.status] = (counts[result.status] ?? 0) + 1
		}
		// 三種結論都要真的比到。
		for (const status of ['holds', 'fails', 'undecided']) {
			expect(counts[status], status)
				.toBeGreaterThan(ROUNDS / 20)
		}
	}, TIMEOUT)

	it('gives the same result whatever else was asked of the graph', () => {
		for (let seed = 0; seed < ROUNDS / 4; seed++) {
			const given = world(random(seed))
			const graph = graphOf(given)
			for (const kind of [...KINDS, ...KINDS]) {
				expect(run(given, kind, graph), `seed ${seed}`)
					.toEqual(run(given, kind))
			}
		}
	}, TIMEOUT)

	it.each(KINDS)('never changes a decided %s when the unknowns are filled in', (kind) => {
		for (let seed = 0; seed < ROUNDS; seed++) {
			const given = world(random(seed))
			const { status } = run(given, kind)
			if (status === 'undecided')
				continue
			const dice = random(seed + ROUNDS)
			for (let round = 0; round < 5; round++) {
				// 沒列出來的走法只影響「走不到」「沒有路」；其他的成立只在這個範圍裡算數。
				const more = kind === 'reachability' || (kind === 'recoverability' && status === 'fails')
				expect(defined(complete(given, dice, more), kind)
					.split(' ')[0], `seed ${seed}`)
					.toBe(status)
			}
		}
	}, TIMEOUT)
})
