import type { SemanticOperation } from '../../src/platform/semantic/batch'
import type { Rng } from './random-spec'
import { all, does, FALSE, flag, n, not, SYSTEM, TRUE } from './state-claim'
import { cmp, field, int, type Json, lit, noun, yes } from './state-model'

/**
 * 有樣式、有長度的文字的隨機小規格，另外附一支窮舉，和引擎的程式沒有共用（17 §1.1、§5.1〔D564 (4)(5)〕）。
 *
 * 值有限的每一個字都走。值用不完的，走「每一種值有限的字、寫出來的字，和另外幾個只放得進用不完的」：沒有寫出來、放得進的型別又一樣的字可以互換，狀態裡最多同時有四個，所以這樣就夠。
 * 樣式的符合用 JavaScript 的正規表達式，不用引擎的那一份。存進去不合型別的那一步當成沒有做：引擎碰到時不說成立，只會多說沒有查完。寫法不同的兩個文字照字面比，引擎一律是沒有查完。
 */
type Format = Readonly<{ pattern?: string; maxLength?: number; endless?: true }>
const FORMATS: readonly Format[] = [
	{ pattern: '[a-c]' }, { pattern: '[ab]{1,2}' }, { pattern: 'a|bb|cd|dd' }, { pattern: '[a-e]{1,2}' }, { pattern: '[a-e]+', maxLength: 2 }, { pattern: '[c-g]{1,2}' }, { pattern: '[b-d]+', maxLength: 3 },
	{ endless: true }, { maxLength: 40, endless: true }, { maxLength: 41, endless: true }, { pattern: '[a-g]+', endless: true }, { pattern: '[b-h]+', endless: true }, { pattern: '[a-h]{1,60}', endless: true },
]
const OTHERS = ['bbbbb', 'ccccc', 'ddddd', 'eeeee', 'aaaaaa', 'aaaaaaa', 'aaaaaaaa', 'aaaaaaaaa', 'hhhhhh', 'hhhhhhh', 'hhhhhhhh', 'hhhhhhhhh']
const LETTERS = [...'abcdefgh']
const WORDS = [...LETTERS, ...LETTERS.flatMap(left => LETTERS.map(right => left + right)), ...['b', 'c', 'd'].flatMap(left => ['b', 'c', 'd'].flatMap(middle => ['b', 'c', 'd'].map(right => left + middle + right)))]
const fits = ({ pattern, maxLength }: Format, text: string): boolean => (pattern === undefined || new RegExp(`^(?:${pattern})$`, 'u').test(text)) && (maxLength === undefined || text.length <= maxLength)

type Slot = 'x' | 'y' | 'ls'
type Given = 'p' | 'r' | 'z'
type Where = Slot | Given | 'q'
type Value = Readonly<{ at: 'x' | 'y' | Given }> | Readonly<{ text: string }>
type State = Readonly<{ x: string; y: string; ls: string; lit: boolean; gone: string }>
type Now = Readonly<{ state: State; given: Readonly<Record<string, string>> }>
type Test = Readonly<{ json: Json; holds: (now: Now) => boolean; asks?: boolean }>
type Op = Readonly<{ key: string; params: readonly ('p' | 'r')[]; fresh: boolean; stores: readonly (readonly [Slot, Value])[]; clears: boolean; lit: boolean | undefined; when: Test | undefined }>
export type TextSpec = Readonly<{ operations: readonly SemanticOperation[]; claims: readonly Json[]; truth: (claim: number) => 'holds' | 'fails'; shown: string }>

export function randomTexts({ pick, chance, n: roll }: Rng, count = 4): TextSpec {
	const few = Array.from({ length: 1 + roll(3) }, () => pick(FORMATS))
	const small = FORMATS.slice(0, 3)
	const freshUsed = chance(0.35)
	const wheres = ['x', 'y', 'ls', 'p', 'r', 'q'] as const
	const formats = { ...Object.fromEntries(wheres.map(key => [key, pick(few)])), z: pick(small) } as Record<Where, Format>
	const written = new Set<string>()
	const wordFor = (format: Format): string => {
		const found = pick([...WORDS.slice(0, 20), ...WORDS, ...OTHERS].filter(word => fits(format, word)))
		written.add(found)
		return found
	}
	const start = { x: wordFor(formats.x), y: wordFor(formats.y), ls: chance(0.4) ? wordFor(formats.ls) : '' }

	const readAt = ({ state, given }: Now, at: Where): string => at === 'x' || at === 'y' ? state[at] : given[at]!
	const literal = (at: Where): Test => {
		const text = chance(0.85) ? wordFor(formats[at]) : pick(WORDS)
		written.add(text)
		return { json: cmp('eq', n(at), lit('text', text)), holds: now => readAt(now, at) === text, asks: at === 'q' }
	}
	/** 寫死的集合裡的其中一個。 */
	const among = (at: Where): Test => {
		const texts = [...new Set(Array.from({ length: 1 + roll(3) }, () => wordFor(formats[at])))]
		return { json: cmp('contains', { literal: { type: 'set', of: 'text', values: texts } }, n(at)), holds: now => texts.includes(readAt(now, at)), asks: at === 'q' }
	}
	/** 多半挑寫法一樣的來比。 */
	const partner = (at: Where, from: readonly Where[]): Where | undefined => {
		const alike = from.filter(other => other !== at && formats[other] === formats[at])
		return alike.length > 0 ? pick(alike) : chance(0.05) ? pick(from.filter(other => other !== at)) : undefined
	}
	const same = (left: Where, right: Where): Test => ({ json: cmp('eq', n(left), n(right)), holds: now => readAt(now, left) === readAt(now, right), asks: left === 'q' || right === 'q' })
	const inside = (at: Where): Test => formats[at] === formats.ls ? { json: { op: 'exists', list: 'ls', as: 'k', holds: cmp('eq', { field: 'id', of: 'k' }, n(at)) }, holds: now => now.state.ls === readAt(now, at), asks: at === 'q' } : literal(at)
	const empty: Test = { json: cmp('eq', { op: 'count', list: 'ls', as: 'k' }, int(0)), holds: ({ state }) => state.ls === '' }
	const is: Test = { json: yes(n('lit')), holds: ({ state }) => state.lit }
	const no = (test: Test): Test => ({ ...test, json: not(test.json), holds: now => !test.holds(now) })
	const both = (left: Test, right: Test): Test => ({ json: all(left.json, right.json), holds: now => left.holds(now) && right.holds(now), asks: left.asks === true || right.asks === true })
	const atom = (from: readonly Where[]): Test => {
		const at = pick(from)
		const other = partner(at, from)
		return pick<() => Test>([() => is, () => empty, () => literal(at), () => among(at), () => inside(at), () => other ? same(at, other) : literal(at), () => other ? same(at, other) : literal(at)])()
	}
	const maybe = (test: Test) => chance(0.5) ? test : no(test)

	const ops = Array.from({ length: 2 + roll(2) }, (_, index): Op => {
		const params = pick<readonly ('p' | 'r')[]>([['p'], ['p'], ['p', 'r'], ['r'], []])
		const fresh = freshUsed && chance(0.6)
		const given: readonly Given[] = [...params, ...(fresh ? ['z' as const] : [])]
		const stores = (['x', 'y', 'ls'] as const).filter(() => chance(0.5)).map((to): readonly [Slot, Value] => [to, chance(0.15) ? { text: wordFor(formats[to]) } : { at: pick<'x' | 'y' | Given>([...given, ...given, ...given, 'x', 'y']) }])
		const clears = !stores.some(([to]) => to === 'ls') && chance(0.3)
		const from: readonly Where[] = ['x', 'y', ...params, ...params]
		const tests = [...(stores.some(([to]) => to === 'ls') ? [empty] : []), ...(chance(0.6) ? [maybe(atom(from))] : []), ...(chance(0.25) ? [maybe(atom(from))] : [])]
		return { key: `op${index}`, params, fresh, stores, clears, lit: (stores.length === 0 && !clears) || chance(0.3) ? chance(0.8) : undefined, when: tests.length > 0 ? tests.reduce(both) : undefined }
	})
	const claims = Array.from({ length: count }, () => {
		const from: readonly Where[] = ['x', 'y', 'x', 'y', 'q']
		const test = chance(0.5) ? both(maybe(atom(from)), maybe(atom(from))) : maybe(atom(from))
		return { kind: chance(0.6) ? 'invariant' : 'reachability', test }
	})

	const typeOf = ({ pattern, maxLength }: Format): Json => ({ type: 'text', ...(pattern === undefined ? {} : { pattern }), ...(maxLength === undefined ? {} : { maxLength }) })
	const shownValue = (value: Value): Json => 'at' in value ? n(value.at) : lit('text', value.text)
	const operations: readonly SemanticOperation[] = [
		...(['p', 'r', 'q', 'z'] as const).map(key => noun(key, typeOf(formats[key]))), ...(['x', 'y'] as const).map(key => noun(key, typeOf(formats[key]), { ...SYSTEM, initial: start[key] })),
		noun('ls', { type: 'list', identity: 'id', fields: [field('id', typeOf(formats.ls))] }, { ...SYSTEM, initial: start.ls === '' ? [] : [{ id: start.ls }] }), flag('lit'),
		...ops.flatMap(({ key, params, fresh, stores, clears, lit: turns, when }) => does(key, {
			...Object.fromEntries(stores.map(([to, value]) => [to, to === 'ls' ? { edit: { add: [{ record: { id: shownValue(value) } }] } } : shownValue(value)])),
			...(clears ? { ls: { edit: { remove: { where: yes(TRUE) } } } } : {}),
			...(turns === undefined ? {} : { lit: turns ? TRUE : FALSE }),
		}, { params, ...(when ? { when: when.json } : {}), extra: fresh ? { choices: [{ noun: 'z', fresh: true }] } : {} })),
	]

	// ---- 窮舉 ----
	const used = Object.values(formats)
	const universe = [...new Set([...WORDS.filter(word => used.some(format => !format.endless && fits(format, word))), ...written, ...OTHERS])]
	const wordsOf = (at: Where) => universe.filter(word => fits(formats[at], word))
	/** 和 `z` 同一組的：原封不動存進去的關係連起來。 */
	const linked = new Set<string>(['z'])
	for (let grown = true; grown;) {
		grown = false
		for (const { stores } of ops) for (const [to, value] of stores) if ('at' in value && linked.has(to) !== linked.has(value.at)) {
			linked.add(to).add(value.at)
			grown = true
		}
	}
	let states: readonly State[] | undefined
	const explore = (): readonly State[] => {
		if (states) return states
		const found: State[] = []
		const known = new Set<string>()
		const put = (state: State): void => {
			const key = [state.x, state.y, state.ls, state.lit, state.gone].join()
			if (known.has(key)) return
			known.add(key)
			found.push(state)
		}
		put({ ...start, lit: false, gone: '' })
		const words = { p: wordsOf('p'), r: wordsOf('r'), z: wordsOf('z') }
		for (const state of found) for (const op of ops) for (const p of op.params.includes('p') ? words.p : ['']) for (const r of op.params.includes('r') ? words.r : ['']) {
			if (op.when && !op.when.holds({ state, given: { p, r } })) continue
			const gone = state.gone === '' ? [] : state.gone.split('/')
			const taken = [...gone, ...(['x', 'y', 'ls'] as const).filter(key => linked.has(key)).map(key => state[key]), ...(op.params.includes('p') && linked.has('p') ? [p] : []), ...(op.params.includes('r') && linked.has('r') ? [r] : [])]
			for (const z of op.fresh ? words.z.filter(word => !taken.includes(word)) : ['']) {
				const given: Readonly<Record<string, string>> = { p, r, z }
				const next: Record<string, unknown> = { ...state, ...(op.clears ? { ls: '' } : {}), ...(op.lit === undefined ? {} : { lit: op.lit }), ...(op.fresh ? { gone: [...gone, z].sort().join('/') } : {}) }
				let inType = true
				for (const [to, value] of op.stores) {
					const text = 'text' in value ? value.text : value.at === 'x' || value.at === 'y' ? state[value.at] : given[value.at]!
					inType &&= fits(formats[to], text)
					next[to] = text
				}
				if (inType) put(next as State)
			}
			if (found.length > 400_000) throw new Error('Too many states to walk')
		}
		return states = found
	}
	return {
		operations,
		claims: claims.map(({ kind, test }) => ({ kind, ...(test.asks ? { for: ['q'] } : {}), assert: test.json })),
		truth: (at) => {
			const { kind, test } = claims[at]!
			const asked = (test.asks ? wordsOf('q') : ['']).map(q => explore().some(state => test.holds({ state, given: { q } }) === (kind === 'reachability')))
			return (kind === 'invariant' ? !asked.includes(true) : !asked.includes(false)) ? 'holds' : 'fails'
		},
		shown: JSON.stringify({ formats, start, ops: ops.map(({ when, ...op }) => ({ ...op, when: when?.json })), claims: claims.map(({ kind, test }) => [kind, test.json]) }),
	}
}
