import { isRecord } from '../../src/domain/validation'
import type { SemanticOperation } from '../../src/platform/semantic/batch'
import type { Verdict } from './random-claims'
import type { Rng } from './random-spec'
import { all, any, does, FALSE, flag, happens, n, not, SYSTEM, TRUE } from './state-claim'
import { cmp, field, int, type Json, lit, noun, rule, TEXT, yes } from './state-model'

/**
 * 用 `fresh` 挑的編號存下來、主張問得到是哪一個的隨機小規格（17 §1.1、D585 (4)(5)），另外附一支直接照 17 章寫的窮舉，和引擎的程式沒有共用。
 *
 * 形狀：每個帳號各有一個編號 `name`，整個系統有 `last`、`other`；有的操作用 `fresh` 挑一個值存進其中幾個，有的把傳進來的值存進去。主張多半是 `recoverability`，問的是 `for` 列的 `q`、寫死的值，或一直不變的 `fixed`。
 * 別的操作、別的帳號先挑走那一個值，就再也挑不到。有的規格另外有一份和主張無關的清單，一開始就有一個編號（D585 (7)）；有的有一個和主張無關的 `burn`，用 `fresh` 挑值有限的文字，引擎看不到，只能列成限定（D585 (6)）。
 * `gated` 是另一種形狀：`lay` 先把一個值存進 `other`，`op0` 才用 `fresh` 挑一個存進 `last`；多半有一個和主張無關的 `tie` 比過兩個，所以 `other` 存著的值挑不到（D587 (13)）。主張多半是 `invariant` 和 `absence`。
 * 固定的值有的直接寫，有的寫在公式、`definedBy` 或決策表的輸出裡，意思都一樣（17 §5.1）。
 */
type State = Readonly<{ names: Readonly<Record<string, string>>; used: Readonly<Record<string, boolean>>; last: string; other: string; open: boolean; gone: readonly string[] }>
type Asked = Readonly<{ q: string; fixed: string; me: string }>
/** 一個條件：寫法，和在某個狀態、對某個帳號成不成立。 */
type Test = Readonly<{ json: Json; own: boolean; holds: (state: State, who: string, asked: Asked) => boolean }>
type Op = Readonly<{ key: string; own: boolean; takes: 'fresh' | 'given' | undefined; into: readonly ('name' | 'last' | 'other')[]; from: string | undefined; used: boolean; open: boolean | undefined; when: Test | undefined }>
export type PickClaim = Readonly<{ kind: 'recoverability' | 'reachability' | 'invariant' | 'absence'; json: Json; main: Test; when: Test | undefined; own: boolean }>
/** `unseen` 是多放 `burn` 才有的反例。 */
export type PickVerdict = Verdict & Readonly<{ unseen: boolean }>
export type PickSpec = Readonly<{ operations: readonly SemanticOperation[]; claims: readonly PickClaim[]; verdicts: () => readonly PickVerdict[] }>

/** 規格裡寫出來的：起始值，和主張問的那一個。`Q`、`F` 是 `q`、`fixed` 的別的值。 */
const START = 'start'
const WRITTEN = 'written'
/** 和主張無關的清單一開始就有的編號。 */
const OLD = 'old'
const MOST_STATES = 20_000

export function randomPicks({ pick, chance, n: roll }: Rng, count = 5, gated = false): PickSpec {
	const text = chance(0.5)
	const only = chance(0.6) ? ['A', 'B'] : undefined
	const old = chance(0.4)
	const burn = text && chance(0.4)
	const type: Json = text ? TEXT : { type: 'integer', min: '1' }
	const literal: Readonly<Record<string, Json>> = text ? { [START]: lit('text', 'zz'), [WRITTEN]: lit('text', 'yy') } : { [START]: int(77), [WRITTEN]: int(5) }
	const valueAt = (state: State, who: string, name: 'name' | 'last' | 'other'): string => name === 'name' ? state.names[who] ?? START : state[name]
	const is = (name: 'name' | 'last' | 'other', to: string): Test => ({
		json: cmp('eq', n(name), literal[to] ?? n(to)), own: name === 'name' || to === 'name',
		holds: (state, who, asked) => valueAt(state, who, name) === (to === 'q' ? asked.q : to === 'fixed' ? asked.fixed : to === 'last' ? state.last : to),
	})
	const used: Test = { json: yes(n('used')), own: true, holds: (state, who) => state.used[who] === true }
	const open: Test = { json: yes(n('open')), own: false, holds: state => state.open }
	const no = (inner: Test): Test => ({ ...inner, json: not(inner.json), holds: (...at) => !inner.holds(...at) })
	const both = (left: Test, right: Test): Test => ({ json: all(left.json, right.json), own: left.own || right.own, holds: (...at) => left.holds(...at) && right.holds(...at) })
	const either = (left: Test, right: Test): Test => ({ json: any(left.json, right.json), own: left.own || right.own, holds: (...at) => left.holds(...at) || right.holds(...at) })

	// ---- 操作 ----
	/** 帳號只改自己的：別的帳號只有挑走的值看得到。 */
	const alone = chance(0.4) && !gated
	const waiting = (): Test => alone ? pick([is('name', START), is('name', START), no(used), both(is('name', START), no(used))]) : pick([is('name', START), is('last', START), no(used), open, no(open), both(is('name', START), no(used))])
	const makeOp = (at: number): Op => {
		const takes = at === 0 || chance(0.55) ? 'fresh' as const : chance(0.5) ? 'given' as const : undefined
		const when = chance(at === 0 ? 0.85 : 0.5) ? waiting() : undefined
		const places = (['name', 'last', 'other'] as const).filter(() => !alone && chance(0.4))
		const into: Op['into'] = alone ? takes !== undefined || chance(0.3) ? ['name'] : [] : takes === undefined ? chance(0.4) ? [pick(['name', 'last'] as const)] : [] : places.length > 0 ? places : [pick(['name', 'last', 'other'] as const)]
		const mark = chance(0.35) || (alone && into.length === 0)
		return { key: `op${at}`, own: into.includes('name') || mark || when?.own === true, takes, into, from: takes === undefined ? START : undefined, used: mark, open: alone ? undefined : takes === undefined && into.length === 0 ? chance(0.7) : chance(0.2) ? chance(0.6) : undefined, when }
	}
	/** 看得到的只有一個操作用 `fresh` 挑：會先挑走的只剩看不到的 `burn`。 */
	const lone = burn && !gated && chance(0.5)
	const one = (key: string, change: Partial<Op>): Op => ({ key, own: false, takes: undefined, into: [], from: undefined, used: false, open: undefined, when: undefined, ...change })
	const tie = gated && chance(0.8)
	const gate = (): Op[] => [
		one('op0', { takes: 'fresh', into: ['last'], when: chance(0.85) ? open : undefined }),
		one('lay', { ...(chance(0.5) ? { takes: 'given' } : { from: WRITTEN }), into: ['other'], open: true, when: chance(0.8) ? no(open) : undefined }),
		...(chance(0.4) ? [one('move', { ...pick([{ takes: 'fresh' }, { takes: 'given' }, { from: START }] as const), into: ['other'], when: pick([open, no(open), is('last', START)]) })] : []),
		...(chance(0.2) ? [one('close', { open: false })] : []),
	]
	const ops: Op[] = gated ? gate() : lone ? [{ key: 'op0', own: false, takes: 'fresh', into: ['last'], from: undefined, used: false, open: undefined, when: is('last', START) }] : Array.from({ length: 2 + roll(2) }, (_, at) => makeOp(at))
	// 寫了 `per` 的名詞都要有操作改到（17 §1.1）。
	if (!ops.some(op => op.into.includes('name'))) ops.push(one('naming', { own: true, takes: lone ? 'given' : 'fresh', into: ['name'], when: is('name', START) }))
	if (!ops.some(op => op.used)) ops.push(one('using', { own: true, used: true }))
	if (!ops.some(op => op.open !== undefined)) ops.push(one('opening', { open: true }))
	for (const name of ['last', 'other'] as const) if (!ops.some(op => op.into.includes(name))) ops.push(one(`to${name}`, { takes: alone || lone || name === 'last' ? 'given' : 'fresh', into: [name] }))

	// ---- 主張 ----
	const goal = (): Test => is(lone ? 'last' : alone ? 'name' : pick(['name', 'last'] as const), pick(['q', 'q', 'q', 'fixed', WRITTEN]))
	const claims = Array.from({ length: count }, (): PickClaim => {
		if (gated) {
			const kind = pick(['invariant', 'invariant', 'absence', 'absence', 'reachability', 'recoverability'] as const)
			const notStart: Test = { json: not(cmp('eq', n('q'), literal[START])), own: false, holds: (_state, _who, { q }) => q !== START }
			// `absence` 問的是傳進 `lay` 的那一個，之後不會變成 `last`。
			const after = kind === 'absence' && ops.some(op => op.key === 'lay' && op.takes === 'given')
			const aim = after ? both(is('last', 'q'), notStart) : is('last', pick([WRITTEN, WRITTEN, 'q', 'fixed']))
			const main = chance(0.25) ? (chance(0.5) ? both : either)(aim, pick([open, no(open), is('other', START)])) : aim
			const shape = kind !== 'absence' ? undefined : { kind, after: after ? happens('lay', 'done', { p: n('q') }) : happens('lay', 'done'), never: main.json }
			const when = kind === 'recoverability' && chance(0.8) ? pick([is('last', START), open]) : undefined
			const asserted = kind === 'invariant' || kind === 'absence' ? no(main) : main
			const json: Json = shape ?? { kind, assert: asserted.json, ...(when ? { when: when.json } : {}) }
			return { kind, main: asserted, when, own: false, json: { ...json, ...(JSON.stringify(json).includes('"noun":"q"') ? { for: ['q'] } : {}) } }
		}
		// 一開始就用掉的和帳號自己的名字，`recoverability` 多半另外有別人先挑走的反例，只有 `reachability` 看得出來。
		const kind = chance(old || (text && !only) ? 0.55 : 0.8) ? 'recoverability' : pick(['reachability', 'reachability', 'invariant'] as const)
		const main = chance(0.75) ? goal() : either(goal(), pick([used, open, no(open)]))
		const asserted = kind === 'invariant' ? no(main) : main
		const when = kind === 'recoverability' && chance(0.8) ? lone ? is('last', START) : chance(0.7) ? alone ? is('name', START) : pick([is('name', START), is('last', START), no(used)]) : waiting() : undefined
		const json = { kind, assert: asserted.json, ...(when ? { when: when.json } : {}) }
		return { kind, main: asserted, when, own: asserted.own || when?.own === true, json: { ...json, ...(JSON.stringify(json).includes('"noun":"q"') ? { for: ['q'] } : {}) } }
	})

	// ---- 固定的值寫在哪裡（17 §5.1）：直接寫、公式、`definedBy`、決策表的輸出；意思都一樣，窮舉不用改 ----
	const hide = chance(0.6) ? pick(text ? ['formula', 'defined'] as const : ['formula', 'defined', 'output', 'output'] as const) : undefined
	// 存在 `fresh` 也存進去的地方，才是同一組、一定要避開。
	if (!gated) for (const [at, op] of ops.entries()) if (op.from !== undefined && op.into.length > 0 && op.into.every(name => ops.some(other => other.takes === 'fresh' && other.into.includes(name))) && chance(0.5)) ops[at] = { ...op, from: WRITTEN }
	const stored = ops.some(op => op.from === WRITTEN)
	const place = (value: string): Json => hide === 'output' ? { output: `table.${value}` } : hide === 'defined' ? n(`${value}Kept`) : { formula: `${value}Text` }
	const hidden = (json: unknown): unknown => {
		if (hide === undefined) return json
		if (Array.isArray(json)) return json.map(hidden)
		if (!isRecord(json)) return json
		for (const value of [START, WRITTEN]) if (JSON.stringify(json) === JSON.stringify(literal[value])) return place(value)
		return Object.fromEntries(Object.entries(json).map(([key, value]) => [key, hidden(value)]))
	}
	const fixedAt: readonly SemanticOperation[] = hide === undefined ? [] : hide === 'output'
		? [rule('tmp:table', { decisionTable: { key: 'table', inputs: ['open'], hitPolicy: 'unique', outputs: Object.keys(literal).map(key => ({ key, type })), rules: [true, false].map(on => ({ key: on ? 'yes' : 'no', when: { open: on }, then: { [START]: '77', [WRITTEN]: '5' } })) } })]
		: [
				rule('tmp:texts', { expression: { formulas: Object.fromEntries(Object.entries(literal).flatMap(([key, value]) => [[`${key}Text`, { type, expression: { formula: `${key}Inner` } }], [`${key}Inner`, { type, expression: value }]])) } }),
				...(hide === 'defined' ? Object.keys(literal).map(key => noun(`${key}Kept`, type, { definedBy: { formula: `${key}Text` } })) : []),
			]

	// ---- 寫成規格 ----
	const account = { per: { nounId: 'tmp:acc' } }
	const initial = text ? 'zz' : '77'
	const SHORT = { type: 'text', maxLength: 2 }
	const operations: readonly SemanticOperation[] = [
		...(old ? [noun('kept', { type: 'list', identity: 'id', fields: [field('id', type)] }, { ...SYSTEM, initial: [{ id: text ? 'ab' : '9' }] })] : []),
		...(burn ? [noun('s', SHORT), noun('spare', SHORT, { ...SYSTEM, initial: 'aa' }), ...does('burn', { spare: n('s') }, { extra: { choices: [{ noun: 's', fresh: true }] } })] : []),
		noun('acc', only ? { type: 'enum', values: only.map(value => ({ value })) } : TEXT), ...['q', 'p', 'z'].map(key => noun(key, type)), noun('fixed', type, { ...SYSTEM, outside: 'fixed' }),
		noun('name', type, { ...account, initial }), flag('used', false, account), noun('last', type, { ...SYSTEM, initial }), noun('other', type, { ...SYSTEM, initial }), flag('open'), ...fixedAt, ...(tie ? [flag('tied'), ...does('tie', { tied: TRUE }, { when: cmp('eq', n('last'), n('other')) })] : []),
		...ops.flatMap(({ key, own, takes, into, from, used: mark, open: opens, when }) => does(key, {
			...Object.fromEntries(into.map(name => [name, takes === 'fresh' ? n('z') : takes === 'given' ? n('p') : hidden(literal[from!]!)])), ...(mark ? { used: TRUE } : {}), ...(opens === undefined ? {} : { open: opens ? TRUE : FALSE }),
		}, { params: [...(own ? ['acc'] : []), ...(takes === 'given' ? ['p'] : [])], ...(when ? { when: hidden(when.json) as Json } : {}), extra: takes === 'fresh' ? { choices: [{ noun: 'z', fresh: true }] } : {} })),
	]

	// ---- 窮舉 ----
	/** 編號是文字時，`q` 可能剛好是主張說的那個帳號的名字：`fresh` 要和這次的參數不同。照字面比，帳號是 enum 時也一樣（D587 (1)）。 */
	const mine = text ? only ?? ['M'] : []
	const SPECIAL = [START, WRITTEN, 'Q', 'F', ...(old ? [OLD] : []), ...mine]
	/** 和 `z` 有關、存下來的名詞（17 §1.1）：存進去、拿來比，連成一組的。主張的比較只算這一條。它們現在存著的值挑不到（D587 (13)）；`written` 是和它有關、寫出來的文字。 */
	const heldBy = (claim: Json): Readonly<{ held: ReadonlySet<string>; written: ReadonlySet<string> }> => {
		const groups: Set<string>[] = []
		const join = (names: readonly string[]) => {
			const touched = groups.filter(group => names.some(name => group.has(name)))
			for (const group of touched) groups.splice(groups.indexOf(group), 1)
			groups.push(new Set([...names, ...touched.flatMap(group => [...group])]))
		}
		for (const op of ops) if (op.takes !== undefined) join([op.takes === 'fresh' ? 'z' : 'p', ...op.into])
		if (tie) join(['last', 'other'])
		const texts: (readonly [noun: string, value: string])[] = ops.flatMap(op => op.from === undefined ? [] : op.into.map(name => [name, op.from!] as const))
		const walk = (json: unknown): void => {
			if (Array.isArray(json)) return json.forEach(walk)
			if (!isRecord(json)) return
			const nouns = json.op === 'eq' && Array.isArray(json.args) ? json.args.flatMap((arg: unknown) => isRecord(arg) && typeof arg.noun === 'string' ? [arg.noun] : []) : []
			for (const noun of nouns) for (const value of [START, WRITTEN]) if (JSON.stringify(json).includes(JSON.stringify(literal[value]))) texts.push([noun, value])
			if (nouns.length > 1) join(nouns)
			else Object.values(json).forEach(walk)
		}
		walk(claim)
		const own = groups.find(group => group.has('z'))
		// 起始值都是 `START`；原本的形狀三個名詞多半都有關，照舊兩個都避開。
		return { held: new Set(['name', 'last', 'other', 'fixed'].filter(name => own?.has(name))), written: gated ? new Set([START, ...texts.flatMap(([noun, value]) => own?.has(noun) ? [value] : [])]) : new Set([START, WRITTEN]) }
	}
	/** 走一次：帳號不是只有兩個時，除了主張說的 `M`，最多動到兩個別的；還要再動一個的那一步沒有看，記在 `edge`。 */
	const explore = (asked: Asked, burns: boolean, { held, written: texts }: ReturnType<typeof heldBy>): Readonly<{ states: readonly State[]; next: readonly (readonly number[])[]; laid: readonly (readonly [to: number, value: string])[]; edge: ReadonlySet<number>; whole: boolean }> => {
		const accounts = only ?? ['M', 'x', 'y']
		/** 沒有人看得出是哪一個的值，照出現的先後編號；沒有存著的不用記。 */
		const written = (state: State, order: readonly string[]): State => {
			const names = new Map<string, string>()
			const change = (value: string): string => {
				if (SPECIAL.includes(value)) return value
				if (!names.has(value)) names.set(value, `v${names.size}`)
				return names.get(value)!
			}
			const own = Object.fromEntries(order.map((who, at) => [accounts[at]!, change(state.names[who]!)]))
			const [last, other] = [change(state.last), change(state.other)]
			return { names: own, used: Object.fromEntries(order.map((who, at) => [accounts[at]!, state.used[who]!])), last, other, open: state.open, gone: state.gone.flatMap(value => SPECIAL.includes(value) ? [value] : names.get(value) ?? []).sort() }
		}
		const normal = (state: State): readonly [string, State] => {
			const ways = only ? [written(state, accounts)] : [written(state, ['M', 'x', 'y']), written(state, ['M', 'y', 'x'])]
			return ways.map(way => [JSON.stringify(way), way] as const).sort(([left], [right]) => left < right ? -1 : 1)[0]!
		}
		const states: State[] = []
		const next: number[][] = []
		const edge = new Set<number>()
		const laid: (readonly [to: number, value: string])[] = []
		const known = new Map<string, number>()
		const put = (raw: State): number => {
			const [key, state] = normal(raw)
			let at = known.get(key)
			if (at === undefined) {
				known.set(key, at = states.length)
				states.push(state)
				next.push([])
			}
			return at
		}
		put({ names: Object.fromEntries(accounts.map(who => [who, START])), used: Object.fromEntries(accounts.map(who => [who, false])), last: START, other: START, open: false, gone: [] })
		for (let at = 0; at < states.length; at++) {
			if (states.length > MOST_STATES) return { states, next, laid, edge, whole: false }
			const state = states[at]!
			if (!only && ['x', 'y'].every(who => state.names[who] !== START || state.used[who])) edge.add(at)
			const stored = [...new Set([...Object.values(state.names), state.last, state.other])]
			if (burns) for (const value of SPECIAL) if (!state.gone.includes(value)) next[at]!.push(put({ ...state, gone: [...state.gone, value] }))
			// `lone` 的主張只問 `last`、`used`、`open`：只改另外兩個的不用走。
			for (const op of lone ? ops.filter(({ into }) => into.every(name => name === 'last')) : ops) for (const who of op.own ? accounts : [accounts[0]!]) {
				if (op.when && !op.when.holds(state, who, asked)) continue
				const values = [...new Set([...SPECIAL, ...stored, 'new'])]
				// 有關的現在存著的：別的帳號不只兩個時，一定還有沒動過、存著起始值的。
				const holding = new Set([...held.has('name') ? [...Object.values(state.names), ...only ? [] : [START]] : [], ...held.has('last') ? [state.last] : [], ...held.has('other') ? [state.other] : [], ...held.has('fixed') ? [asked.fixed] : []])
				// 文字要避開規格裡寫出來、跟它有關的，整數不用。
				const taken = op.takes === undefined ? [op.from ?? START] : op.takes === 'given' ? values : values.filter(value => !state.gone.includes(value) && !holding.has(value) && value !== OLD && !(op.own && value === who) && !(text && texts.has(value)))
				for (const value of taken) {
					const into = (name: 'last' | 'other') => op.into.includes(name) ? value : state[name]
					const to = put({
						names: op.into.includes('name') ? { ...state.names, [who]: value } : state.names, used: op.used ? { ...state.used, [who]: true } : state.used, last: into('last'), other: into('other'),
						open: op.open ?? state.open, gone: op.takes === 'fresh' ? [...state.gone, value] : state.gone,
					})
					next[at]!.push(to)
					if (op.key === 'lay') laid.push([to, value])
				}
			}
		}
		return { states, next, laid, edge, whole: true }
	}
	const verdicts = (): readonly PickVerdict[] => {
		const seen = judge(false)
		const all = burn ? judge(true) : seen
		return seen.map((verdict, at) => ({ ...verdict, unseen: !verdict.counter && all[at]!.counter }))
	}
	const judge = (burns: boolean): readonly Verdict[] => {
		const others = [...(old ? [OLD] : []), ...mine]
		const fixes = ['F', 'Q', START, WRITTEN, ...others]
		const walks = new Map<string, ReturnType<typeof explore>>()
		return claims.map(({ kind, main, when, own, json }) => {
			let counter = false
			let open = false
			const about = heldBy(json)
			const { held } = about
			// 條件都沒有讀 `q`、`fixed`；`fixed` 和 `z` 有關時，存著的那個值挑不到，走法才不同。
			const walk = (fixed: string) => {
				const at = held.has('fixed') ? fixed : 'F'
				const key = JSON.stringify([at, [...held], [...about.written]])
				const found = walks.get(key) ?? explore({ q: 'Q', fixed: at, me: '' }, burns, about)
				walks.set(key, found)
				open ||= !found.whole || found.edge.size > 0
				return found
			}
			// 這條主張沒有寫到的值，和別的值沒有不同。
			const seen = (value: string) => value !== WRITTEN || stored || JSON.stringify(json).includes(JSON.stringify(literal[WRITTEN]))
			for (const q of ['Q', START, WRITTEN, ...others].filter(seen)) for (const fixed of fixes.filter(seen)) for (const me of own ? only ?? ['M'] : ['M']) {
				const asked = { q, fixed, me }
				const { states, next, laid, edge, whole } = walk(fixed)
				const holds = (test: Test | undefined, state: State) => test === undefined || test.holds(state, me, asked)
				if (kind === 'invariant') counter ||= states.some(state => !holds(main, state))
				// 做完 `lay` 的那一刻就算在內。
				else if (kind === 'absence') {
					const after = new Set(laid.flatMap(([to, value]) => !JSON.stringify(json.after).includes('"noun":"q"') || value === q ? [to] : []))
					for (const at of after) for (const to of next[at]!) after.add(to)
					counter ||= [...after].some(at => !holds(main, states[at]!))
				}
				// 走得到只要有一種起點，`fixed` 是哪一個都可以。
				else if (kind === 'reachability') counter ||= fixes.filter(seen).every(other => walk(other).whole && walk(other).edge.size === 0) && !fixes.filter(seen).some(other => walk(other).states.some(state => main.holds(state, me, { ...asked, fixed: other })))
				else if (whole) {
					const back: number[][] = states.map(() => [])
					for (const [at, to] of next.entries()) for (const item of to) back[item]!.push(at)
					// 還有沒看的步驟時，當成也許回得去。
					const good = new Set(states.flatMap((state, at) => holds(main, state) || edge.has(at) ? [at] : []))
					const queue = [...good]
					for (let at = queue.pop(); at !== undefined; at = queue.pop()) for (const before of back[at]!) if (!good.has(before)) {
						good.add(before)
						queue.push(before)
					}
					counter ||= states.some((state, at) => holds(when, state) && !good.has(at))
				}
			}
			return { counter, open, lost: new Set() }
		})
	}
	return { operations, claims: claims.map(claim => ({ ...claim, json: hidden(claim.json) as Json })), verdicts }
}
