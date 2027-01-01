import type { SemanticOperation } from '../../src/platform/semantic/batch'
import type { Rng } from './random-spec'
import { all, does, FALSE, flag, n, not, number, SYSTEM, TRUE } from './state-claim'
import { cmp, field, int, type Json, noun, yes } from './state-model'

/**
 * 兩種各自遞增的整數編號的隨機小規格，另外附一支窮舉，和引擎的程式沒有共用（17 §5.3〔D559〕）。
 *
 * 引擎當成不同的編號之間不會重複。這裡反過來**讓它們可以相同**：`fresh` 只避開同一種（值會從一個流到另一個，§1.1）用過的值。這樣找得到反例、引擎卻說成立時，一定要列「不同的編號之間當成不會重複」，不然就是把不能證明的說成證明。
 * 只往前走幾步，找不到不代表沒有，所以只用來抓漏列的，不管多列的。
 */
type Place = 'x' | 'y' | 'as' | 'bs'
type From = 'za' | 'zb' | 'p'
type Value = From | number | 'x' | 'y'
type State = Readonly<{ x: number; y: number; as: readonly number[]; bs: readonly number[]; lit: boolean; open: boolean; gone: Readonly<Record<string, readonly number[]>> }>
type Test = Readonly<{ json: Json; holds: (state: State, asked: Readonly<{ p?: number | undefined; q: number }>) => boolean }>
type Op = Readonly<{ key: string; fresh: readonly ('za' | 'zb')[]; takes: boolean; stores: readonly (readonly [to: Place, from: Value])[]; sets: readonly (readonly ['lit' | 'open', boolean])[]; when: Test | undefined }>
export type ApartSpec = Readonly<{ operations: readonly SemanticOperation[]; claims: readonly Json[]; clashes: (claim: number) => boolean }>

const ID = { type: 'integer', min: '1' }
const WRITTEN = [1, 5, 7] as const
const VALUES = [...WRITTEN, 11, 12, 13]
const DEEP = 5
const MOST = 6_000

export function randomApart({ pick, chance, n: roll }: Rng, count = 4): ApartSpec {
	const start = { x: pick(WRITTEN), y: pick(WRITTEN), as: chance(0.35) ? [pick(WRITTEN)] : [], bs: chance(0.35) ? [pick(WRITTEN)] : [] }
	const of = (value: number | 'x' | 'y' | 'p' | 'q'): Json => typeof value === 'number' ? int(value) : n(value)
	const read = (state: State, asked: Readonly<{ p?: number | undefined; q: number }>, value: number | 'x' | 'y' | 'p' | 'q'): number => value === 'x' || value === 'y' ? state[value] : value === 'p' ? asked.p! : value === 'q' ? asked.q : value
	const same = (left: 'x' | 'y' | 'p', right: number | 'x' | 'y' | 'q'): Test => ({ json: cmp('eq', of(left), of(right)), holds: (state, asked) => read(state, asked, left) === read(state, asked, right) })
	const inside = (list: 'as' | 'bs', value: number | 'x' | 'y' | 'p' | 'q'): Test => ({ json: { op: 'exists', list, as: 'r', holds: cmp('eq', { field: 'id', of: 'r' }, of(value)) }, holds: (state, asked) => state[list].includes(read(state, asked, value)) })
	const shared: Test = { json: { op: 'exists', list: 'as', as: 'a', holds: { op: 'exists', list: 'bs', as: 'b', holds: cmp('eq', { field: 'id', of: 'a' }, { field: 'id', of: 'b' }) } }, holds: state => state.as.some(value => state.bs.includes(value)) }
	/** 和筆數比：算出來的數也可能剛好是別種編號占住的那一個。 */
	const sized = (left: 'x' | 'y', list: 'as' | 'bs'): Test => ({ json: cmp('eq', of(left), { op: 'count', list, as: 'k' }), holds: state => state[left] === state[list].length })
	const is = (key: 'lit' | 'open'): Test => ({ json: yes(n(key)), holds: state => state[key] })
	const no = (inner: Test): Test => ({ json: not(inner.json), holds: (...at) => !inner.holds(...at) })
	const both = (left: Test, right: Test): Test => ({ json: all(left.json, right.json), holds: (...at) => left.holds(...at) && right.holds(...at) })

	const condition = (takes: boolean): Test => pick<() => Test>([
		() => is('open'), () => is('open'), () => no(is('open')), () => no(is('lit')), () => same('x', pick(WRITTEN)), () => inside(pick(['as', 'bs'] as const), pick(['x', 'y', ...WRITTEN] as const)), () => shared,
		...(takes ? [() => same('p', pick(WRITTEN)), () => same('p', pick(['x', 'y'] as const)), () => inside(pick(['as', 'bs'] as const), 'p')] : []),
	])()
	const ops: Op[] = Array.from({ length: 3 + roll(2) }, (_, at): Op => {
		const fresh = at === 0 ? ['za'] as const : at === 1 ? ['zb'] as const : pick<readonly ('za' | 'zb')[]>([[], [], ['za'], ['zb'], ['za', 'zb']])
		const takes = chance(at < 2 ? 0.3 : 0.6)
		const from: readonly Value[] = [...fresh, ...fresh, ...(takes ? ['p' as const] : []), ...(at < 2 ? [] : [pick(WRITTEN), pick(['x', 'y'] as const)])]
		const stores = (['x', 'y', 'as', 'bs'] as const).filter(() => chance(0.4)).map((to) => {
			const value = pick(from)
			return [to, value] as const
		}).filter(([to, value]) => value !== to)
		// 參數、寫死的和抄來的放進清單時，可能已經有了：先擋掉。
		const guards = stores.flatMap(([to, value]) => (to === 'as' || to === 'bs') && value !== 'za' && value !== 'zb' ? [no(inside(to, value))] : [])
		const own = chance(0.55) ? [condition(takes)] : []
		const tests = [...guards, ...own]
		const sets = (['lit', 'open'] as const).filter(() => chance(0.3)).map(key => [key, key === 'lit' || chance(0.8)] as const)
		return { key: `op${at}`, fresh, takes, stores, sets: stores.length + sets.length > 0 ? sets : [['open', true]], when: tests.length > 0 ? tests.reduce(both) : undefined }
	})
	const atom = (): Test => pick<() => Test>([
		() => same('x', 'y'), () => same('x', pick(WRITTEN)), () => same('y', pick(WRITTEN)), () => same(pick(['x', 'y'] as const), 'q'), () => shared, () => shared,
		() => inside(pick(['as', 'bs'] as const), pick(['x', 'y', 'q'] as const)), () => inside(pick(['as', 'bs'] as const), pick(WRITTEN)), () => sized(pick(['x', 'y'] as const), pick(['as', 'bs'] as const)),
	])()
	const claims = Array.from({ length: count }, () => no(chance(0.35) ? both(atom(), pick([atom(), is('lit'), is('open')])) : atom()))

	// ---- 寫成規格 ----
	const listed = (key: 'as' | 'bs') => noun(key, { type: 'list', identity: 'id', fields: [field('id', ID)] }, { ...SYSTEM, initial: start[key].map(id => ({ id: String(id) })) })
	const valueOf = (value: Value): Json => typeof value === 'number' ? int(value) : n(value)
	const operations: readonly SemanticOperation[] = [
		...['za', 'zb', 'p', 'q'].map(key => noun(key, ID)), number('x', start.x, { ...SYSTEM }), number('y', start.y, { ...SYSTEM }), listed('as'), listed('bs'), flag('lit'), flag('open'),
		...ops.flatMap(({ key, fresh, takes, stores, sets, when }) => does(key, {
			...Object.fromEntries(stores.map(([to, value]) => [to, to === 'x' || to === 'y' ? valueOf(value) : { edit: { add: [{ record: { id: valueOf(value) } }] } }])),
			...Object.fromEntries(sets.map(([name, on]) => [name, on ? TRUE : FALSE])),
		}, { params: takes ? ['p'] : [], ...(when ? { when: when.json } : {}), extra: fresh.length > 0 ? { choices: fresh.map(item => ({ noun: item, fresh: true })) } : {} })),
	]

	// ---- 窮舉：同一種編號只看存進去的關係 ----
	const kinds = new Map<string, string>(['za', 'zb', 'p', 'x', 'y', 'as', 'bs'].map(key => [key, key]))
	const kindOf = (key: string): string => kinds.get(key) === key ? key : kindOf(kinds.get(key)!)
	for (const { stores } of ops) for (const [to, from] of stores) if (typeof from !== 'number') kinds.set(kindOf(to), kindOf(from))
	const states: State[] = []
	const explore = (): readonly State[] => {
		if (states.length > 0) return states
		const gone: Record<string, readonly number[]> = {}
		for (const key of ['as', 'bs'] as const) gone[kindOf(key)] = [...gone[kindOf(key)] ?? [], ...start[key]]
		const known = new Set<string>()
		const put = (state: State): void => {
			const key = JSON.stringify(state)
			if (known.has(key) || states.length >= MOST) return
			known.add(key)
			states.push(state)
		}
		put({ ...start, lit: false, open: false, gone })
		for (let from = 0, deep = 0; deep < DEEP; deep++) {
			const until = states.length
			for (; from < until; from++) for (const op of ops) for (const p of op.takes ? VALUES : [undefined]) {
				const state = states[from]!
				if (op.when && !op.when.holds(state, { p, q: 0 })) continue
				const used = (kind: string) => new Set([...state.gone[kind] ?? [], ...(['x', 'y'] as const).filter(key => kindOf(key) === kind).map(key => state[key]), ...(['as', 'bs'] as const).filter(key => kindOf(key) === kind).flatMap(key => state[key]), ...(p !== undefined && kindOf('p') === kind ? [p] : [])])
				const picks = op.fresh.reduce<readonly Readonly<Record<string, number>>[]>((found, name) => found.flatMap(own => VALUES.filter(value => !used(kindOf(name)).has(value) && !Object.entries(own).some(([other, item]) => kindOf(other) === kindOf(name) && item === value)).map(value => ({ ...own, [name]: value }))), [{}])
				for (const own of picks) {
					const read = (value: Value): number => typeof value === 'number' ? value : value === 'p' ? p! : value === 'x' || value === 'y' ? state[value] : own[value]!
					const next = { ...state, ...Object.fromEntries(op.sets), gone: op.fresh.reduce((all, name) => ({ ...all, [kindOf(name)]: [...new Set([...all[kindOf(name)] ?? [], own[name]!])].sort() }), state.gone as Record<string, readonly number[]>) }
					for (const [to, value] of op.stores) Object.assign(next, { [to]: to === 'x' || to === 'y' ? read(value) : [...state[to], read(value)].sort() })
					if (new Set(next.as).size === next.as.length && new Set(next.bs).size === next.bs.length) put(next)
				}
			}
		}
		return states
	}
	return {
		operations,
		claims: claims.map(({ json }) => ({ kind: 'invariant', assert: json, ...(JSON.stringify(json).includes('"noun":"q"') ? { for: ['q'] } : {}) })),
		clashes: at => explore().some(state => VALUES.some(q => !claims[at]!.holds(state, { q }))),
	}
}
