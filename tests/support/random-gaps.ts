import type { SemanticOperation } from '../../src/platform/semantic/batch'
import type { Rng } from './random-spec'
import { all, does, happens, n, number, plus, TRUE } from './state-claim'
import { cmp, int, type Json, noun, yes } from './state-model'

/**
 * 隨機的小規格：這次給的值之間差一個數（或乘在一起），其中一個存下來再和門檻比（17 §5.1〔共識：D566〕）；另外附一支窮舉，型別的每一個值都真的代進去。
 * 和引擎的程式沒有共用。值有上下限，但是多到引擎不會全部試。
 */
type Values = Readonly<Record<string, number>>
type Test = Readonly<{ json: Json; holds: (given: Values) => boolean }>
export type GapClaim = Readonly<{ kind: 'invariant' | 'absence' | 'reachability'; json: Json; counter: boolean }>
export type GapSpec = Readonly<{ operations: readonly SemanticOperation[]; claims: readonly GapClaim[]; product: boolean }>

const COMPARE: Readonly<Record<string, (left: number, right: number) => boolean>> = { eq: (a, b) => a === b, neq: (a, b) => a !== b, lt: (a, b) => a < b, lte: (a, b) => a <= b, gt: (a, b) => a > b, gte: (a, b) => a >= b }
const MOST = 48
const RANGE = Array.from({ length: MOST + 1 }, (_, at) => at)

export function randomGaps({ pick, n: roll, chance }: Rng): GapSpec {
	const product = chance(0.2)
	const three = product || chance(0.3)
	const params = three ? ['a', 'b', 'c'] : ['a', 'b']
	/** 有一邊先存下來：`put(b)` 做 `base := b + e`，`go` 讀 `base`。 */
	const stored = !three && chance(0.35)
	const extra = roll(5)
	const read = (key: string): Json => n(stored && key === 'b' ? 'base' : key)
	const scaled = (key: string, by: number): Json => by === 1 ? read(key) : cmp('mul', read(key), int(by))
	/** 左邊和「另一個乘上 `by` 再加 `gap`」比，一半移項寫。 */
	const linked = (left: string, right: string): Test => {
		const [op, by, gap] = [pick(['eq', 'eq', 'eq', 'gte', 'lte', 'gt']), pick([1, 1, 1, 2]), 5 + roll(20)]
		const holds = (given: Values) => COMPARE[op]!(given[left]!, by * given[right]! + gap)
		return { json: chance(0.5) ? cmp(op, read(left), plus(scaled(right, by), gap)) : cmp(op, cmp('sub', read(left), scaled(right, by)), int(gap)), holds }
	}
	const fixed = (key: string): Test => {
		const [op, most] = [pick(['lte', 'gte', 'lt']), 10 + roll(35)]
		return { json: cmp(op, read(key), int(most)), holds: given => COMPARE[op]!(given[key]!, most) }
	}
	const summed = (): Test => {
		const total = 20 + roll(50)
		return { json: cmp('eq', plus(read('a'), read('b')), int(total)), holds: given => given.a! + given.b! === total }
	}
	const multiplied = (): Test => {
		const gap = roll(12)
		return { json: cmp('eq', read('b'), plus(cmp('mul', read('a'), read('c')), gap)), holds: given => given.b === given.a! * given.c! + gap }
	}
	const tests: Test[] = product ? [multiplied(), { json: cmp('gte', n('c'), int(2)), holds: given => given.c! >= 2 }] : [chance(0.2) ? summed() : chance(0.5) ? linked('b', 'a') : linked('a', 'b'), ...three ? [linked('c', 'b')] : []]
	if (chance(0.5)) tests.push(fixed(pick(params)))
	const [kept, shift] = [pick(['a', 'a', 'b']), chance(0.3) ? roll(9) : 0]
	const limit = stored && chance(0.5) ? fixed('b') : undefined
	// `put` 讀的是參數，不是存下來的那一個。
	const limitJson = limit && JSON.parse(JSON.stringify(limit.json).replaceAll('"base"', '"b"')) as Json
	const operations = [
		...params.map(key => noun(key, { type: 'integer', min: '0', max: String(MOST) })), number('x', 0), ...stored ? [number('base', 0), ...does('put', { base: extra === 0 ? n('b') : plus('b', extra) }, { params: ['b'], ...limitJson ? { when: limitJson } : {} })] : [],
		...does('go', { x: shift === 0 ? read(kept) : plus(read(kept), shift) }, { params: params.filter(key => !(stored && key === 'b')), when: all(...tests.map(item => item.json)) }),
	]

	// ---- 窮舉 ----
	const bases = stored ? [0, ...RANGE.filter(b => limit?.holds({ b }) ?? true).map(b => b + extra)] : RANGE
	const done = new Set<string>()
	const reached = new Set([0])
	for (const a of RANGE) for (const b of bases) for (const c of three ? RANGE : [0]) {
		const given = { a, b, c }
		if (!tests.every(item => item.holds(given))) continue
		reached.add(given[kept as 'a' | 'b'] + shift)
		done.add(`a${a}`)
	}
	const values = [...reached]
	const claims = Array.from({ length: 4 }, (): GapClaim => {
		const at = chance(0.6) ? pick(values) + pick([-1, 0, 0, 1]) : roll(MOST + 10)
		if (chance(0.25)) return { kind: 'absence', json: { kind: 'absence', after: yes(TRUE), never: happens('go', 'done', { a: int(Math.min(MOST, Math.max(0, at))) }) }, counter: done.has(`a${Math.min(MOST, Math.max(0, at))}`) }
		const op = pick(['lt', 'lte', 'neq', 'gte', 'eq'])
		const counter = values.some(value => !COMPARE[op]!(value, at))
		if (chance(0.3)) return { kind: 'reachability', json: { kind: 'reachability', assert: cmp(op, n('x'), int(at)) }, counter: !values.some(value => COMPARE[op]!(value, at)) }
		return { kind: 'invariant', json: { kind: 'invariant', assert: cmp(op, n('x'), int(at)) }, counter }
	})
	return { operations, claims, product }
}
