import type { SemanticOperation } from '../../src/platform/semantic/batch'
import type { Rng } from './random-spec'
import { all, does, FALSE, flag, n, not, SYSTEM, TRUE } from './state-claim'
import { cmp, field, int, type Json, noun, yes } from './state-model'

/**
 * 值用得完的 `fresh` 的隨機小規格，另外附一支窮舉，和引擎的程式沒有共用（17 §1.1〔D556〕）。
 *
 * 值只有 1 到 2 或 1 到 3，每一個狀態都走得完，所以答案是確定的：引擎說成立或不成立時都要一樣，沒有查完不算錯。
 * `fresh` 避開**同一組**的：現在存著的、以前挑過的（刪掉也算）、這次的參數和同一個結果挑的。起始值不在資料裡之後就能再挑到。
 */
type Place = 'x' | 'y' | 'as' | 'bs'
type Name = 'za' | 'zb' | 'p'
type Value = Name | number | 'x' | 'y'
type State = Readonly<{ x: number; y: number; as: readonly number[]; bs: readonly number[]; lit: boolean; gone: Readonly<Record<string, readonly number[]>> }>
type Test = Readonly<{ json: Json; holds: (state: State, p: number | undefined) => boolean }>
type Op = Readonly<{ key: string; fresh: readonly ('za' | 'zb')[]; takes: boolean; stores: readonly (readonly [Place, Value])[]; wipes: 'as' | 'bs' | undefined; lit: boolean | undefined; when: Test | undefined }>
export type SpentSpec = Readonly<{ operations: readonly SemanticOperation[]; claims: readonly Json[]; /** 確定的答案。 */ truth: (claim: number) => 'holds' | 'fails' }>

export function randomSpent({ pick, chance, n: roll }: Rng, count = 4): SpentSpec {
	const most = pick([2, 3, 3])
	const every = Array.from({ length: most }, (_, at) => at + 1)
	const ID = { type: 'integer', min: '1', max: String(most) }
	const start = { x: pick(every), y: pick(every), as: chance(0.4) ? [pick(every)] : [], bs: chance(0.3) ? [pick(every)] : [] }
	const of = (value: Value): Json => typeof value === 'number' ? int(value) : n(value)
	const read = (state: State, p: number | undefined, value: number | 'x' | 'y' | 'p'): number => value === 'x' || value === 'y' ? state[value] : value === 'p' ? p! : value
	const size = (list: 'as' | 'bs') => ({ op: 'count', list, as: 'k' })

	const same = (left: 'x' | 'y' | 'p', right: number | 'x' | 'y'): Test => ({ json: cmp('eq', of(left), of(right)), holds: (state, p) => read(state, p, left) === read(state, p, right) })
	const inside = (list: 'as' | 'bs', value: number | 'x' | 'y' | 'p'): Test => ({ json: { op: 'exists', list, as: 'r', holds: cmp('eq', { field: 'id', of: 'r' }, of(value)) }, holds: (state, p) => state[list].includes(read(state, p, value)) })
	const few = (list: 'as' | 'bs', limit: number): Test => ({ json: cmp('lt', size(list), int(limit)), holds: state => state[list].length < limit })
	const is: Test = { json: yes(n('lit')), holds: state => state.lit }
	const no = (test: Test): Test => ({ json: not(test.json), holds: (...at) => !test.holds(...at) })
	const both = (left: Test, right: Test): Test => ({ json: all(left.json, right.json), holds: (...at) => left.holds(...at) && right.holds(...at) })
	const list = () => pick(['as', 'bs'] as const)
	const atom = (): Test => pick<() => Test>([() => is, () => same('x', pick(every)), () => same('x', 'y'), () => same('y', pick(every)), () => inside(list(), pick(every)), () => inside(list(), pick(['x', 'y'] as const)), () => few(list(), 1 + roll(most))])()

	const ops = Array.from({ length: 2 + roll(2) }, (_, at): Op => {
		const fresh = at === 0 ? ['za'] as const : pick<readonly ('za' | 'zb')[]>([[], ['za'], ['zb'], ['za', 'zb']])
		const takes = chance(0.35)
		const from: readonly Value[] = [...fresh, ...fresh, ...fresh, ...(takes ? ['p' as const] : []), pick(every), pick(['x', 'y'] as const)]
		const wipes = fresh.length === 0 && chance(0.6) ? list() : undefined
		const stores = (['x', 'y', 'as', 'bs'] as const).filter(to => to !== wipes && chance(0.45)).map(to => [to, pick(from)] as const).filter(([to, value]) => to !== value)
		const guards = stores.flatMap(([to, value]) => (to === 'as' || to === 'bs') && value !== 'za' && value !== 'zb' ? [no(inside(to, value))] : [])
		const tests = [...guards, ...(chance(0.6) ? [chance(0.5) ? atom() : no(atom())] : []), ...(takes && chance(0.3) ? [same('p', pick(every))] : [])]
		return { key: `op${at}`, fresh, takes, stores, wipes, lit: stores.length === 0 && !wipes ? true : chance(0.3) ? chance(0.7) : undefined, when: tests.length > 0 ? tests.reduce(both) : undefined }
	})
	const claims = Array.from({ length: count }, () => ({ kind: chance(0.6) ? 'invariant' : 'reachability', test: chance(0.4) ? both(atom(), atom()) : chance(0.5) ? atom() : no(atom()) }))

	const listed = (key: 'as' | 'bs') => noun(key, { type: 'list', identity: 'id', fields: [field('id', ID)] }, { ...SYSTEM, initial: start[key].map(id => ({ id: String(id) })) })
	const operations: readonly SemanticOperation[] = [
		...['za', 'zb', 'p'].map(key => noun(key, ID)), noun('x', ID, { ...SYSTEM, initial: String(start.x) }), noun('y', ID, { ...SYSTEM, initial: String(start.y) }), listed('as'), listed('bs'), flag('lit'),
		...ops.flatMap(({ key, fresh, takes, stores, wipes, lit, when }) => does(key, {
			...Object.fromEntries(stores.map(([to, value]) => [to, to === 'x' || to === 'y' ? of(value) : { edit: { add: [{ record: { id: of(value) } }] } }])),
			...(wipes ? { [wipes]: { edit: { remove: { where: cmp('gte', { field: 'id' }, int(1)) } } } } : {}),
			...(lit === undefined ? {} : { lit: lit ? TRUE : FALSE }),
		}, { params: takes ? ['p'] : [], ...(when ? { when: when.json } : {}), extra: fresh.length > 0 ? { choices: fresh.map(item => ({ noun: item, fresh: true })) } : {} })),
	]

	// ---- 窮舉：存進去的關係連成組 ----
	const kinds = new Map<string, string>(['za', 'zb', 'p', 'x', 'y', 'as', 'bs'].map(key => [key, key]))
	const kindOf = (key: string): string => kinds.get(key) === key ? key : kindOf(kinds.get(key)!)
	for (const { stores } of ops) for (const [to, from] of stores) if (typeof from !== 'number') kinds.set(kindOf(to), kindOf(from))
	const states: State[] = []
	const explore = (): readonly State[] => {
		if (states.length > 0) return states
		const known = new Set<string>()
		const put = (state: State): void => {
			const key = JSON.stringify(state)
			if (known.has(key)) return
			known.add(key)
			states.push(state)
		}
		put({ ...start, lit: false, gone: {} })
		for (const state of states) for (const op of ops) for (const p of op.takes ? every : [undefined]) {
			if (op.when && !op.when.holds(state, p)) continue
			const used = (kind: string) => [...state.gone[kind] ?? [], ...(['x', 'y'] as const).filter(key => kindOf(key) === kind).map(key => state[key]), ...(['as', 'bs'] as const).filter(key => kindOf(key) === kind).flatMap(key => state[key]), ...(p !== undefined && kindOf('p') === kind ? [p] : [])]
			const picks = op.fresh.reduce<readonly Readonly<Record<string, number>>[]>((found, name) => found.flatMap(own => every.filter(value => !used(kindOf(name)).includes(value) && !Object.entries(own).some(([other, item]) => kindOf(other) === kindOf(name) && item === value)).map(value => ({ ...own, [name]: value }))), [{}])
			for (const own of picks) {
				const given = (value: Value): number => value === 'za' || value === 'zb' ? own[value]! : read(state, p, value)
				const gone: Record<string, readonly number[]> = { ...state.gone }
				for (const name of op.fresh) gone[kindOf(name)] = [...new Set([...gone[kindOf(name)] ?? [], own[name]!])].sort()
				const next = { ...state, ...(op.lit === undefined ? {} : { lit: op.lit }), gone: Object.fromEntries(Object.entries(gone).sort(([left], [right]) => left < right ? -1 : 1)) }
				if (op.wipes) Object.assign(next, { [op.wipes]: [] })
				for (const [to, value] of op.stores) Object.assign(next, { [to]: to === 'x' || to === 'y' ? given(value) : [...state[to], given(value)].sort() })
				put(next)
			}
		}
		return states
	}
	return {
		operations,
		claims: claims.map(({ kind, test }) => ({ kind, assert: test.json })),
		truth: (at) => {
			const { kind, test } = claims[at]!
			const seen = (wanted: boolean) => explore().some(state => test.holds(state, undefined) === wanted)
			return (kind === 'invariant' ? !seen(false) : seen(true)) ? 'holds' : 'fails'
		},
	}
}
