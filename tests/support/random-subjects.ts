import type { SemanticOperation } from '../../src/platform/semantic/batch'
import type { Rng } from './random-spec'
import type { Verdict } from './random-claims'
import { all, any, happens, n, not, SYSTEM } from './state-claim'
import { cmp, effect, failure, int, type Json, lamp, lit, noun, operation, outcome, predicated, rule, TEXT, yes } from './state-model'

/**
 * 好幾個主體互相影響的隨機小規格，另外附一支直接照 17 章寫的窮舉：每一種主體真的放 {@link MOST} 個，每一步對每一個、每一對都試，走到放不下為止。和引擎的程式沒有共用。
 *
 * 形狀：一個主體的操作改整個系統的數，別的主體的條件讀它；好幾個主體都做過才會錯；一個操作同時改兩種主體；建立時順便改別的。`style` 給同一份規格換一種寫法（公式、Predicate、`definedBy`、決策表、拆成兩個操作），
 * 意思不變，答案也要一樣。
 *
 * `linked` 換成主張說的那一種只**間接**影響別人的形狀：建立別種主體要它同意，或環境事件的條件讀它；編號也可能是整數，操作另外有沒有人讀的別種型別的參數。
 */
type Kind = Readonly<{
	/** 指出它的名詞；沒有的是沒有寫 `per` 的 Lifecycle。 */
	noun: string | undefined
	lifecycle: string
	per: Json
	made: boolean
	/** 只有這幾個。 */
	only: readonly string[] | undefined
	/** 編號由系統挑新的，不是傳進來的。 */
	fresh: boolean
	/** 編號是整數；規格裡寫出來的那一個是 7。 */
	integer: boolean
	flag: string
	count: string
	/** 每一個各自一份、由外面決定的值；沒有寫起始值。 */
	level: string | undefined
	outside: 'fixed' | 'free'
}>
type One = Readonly<{ name: string; flag: boolean; count: number; on: boolean; level: boolean }>
type World = Readonly<{ sys: Readonly<Record<string, number | boolean | string>>; ones: readonly (readonly One[])[] }>
/** 每一種主體這次是哪一個。 */
type Who = readonly (string | undefined)[]
type Scope = Readonly<{ world: World; who: Who; q: number }>
type Term<T> = Readonly<{ json: Json; value: (scope: Scope) => T; kinds: readonly number[]; given?: boolean }>
type Holds = Term<boolean>
type Amount = Term<number>
type Change = Readonly<{ name: string; kind: number | undefined; to: Term<number | boolean | string> }>
type Op = Readonly<{ key: string; named: readonly number[]; q: boolean; when: readonly Holds[]; done: readonly Change[]; creates: number | undefined; touches: readonly number[]; pick?: boolean }>
type Step = Readonly<{ op: string; outcome: string; who: Who; q: number | undefined }>
type Condition = Readonly<{ kinds: readonly number[]; asks: string | undefined; json: Json; holds: (world: World, who: Who, step: Step | undefined, about: readonly number[]) => boolean }>
export type SubjectClaim = Readonly<{ kind: string; json: Json; main: Condition; when: Condition | undefined; until: Condition | undefined; about: readonly number[] }>
export type SubjectSpec = Readonly<{ operations: readonly SemanticOperation[]; claims: readonly SubjectClaim[]; verdicts: () => readonly Verdict[] }>

const COMPARE: Readonly<Record<string, (left: number, right: number) => boolean>> = { eq: (a, b) => a === b, neq: (a, b) => a !== b, lt: (a, b) => a < b, lte: (a, b) => a <= b, gt: (a, b) => a > b, gte: (a, b) => a >= b }
/** 一份 Lifecycle 的 `turnOn` 要符合的條件，讀某一種主體；`life` 是哪一種主體的，沒有的是整個系統的 `job`。 */
type Guard = Readonly<{ life: number | undefined; holds: Holds }>

/** 主張說的那一個叫 `M`，其他的可以互換；`A` 是規格裡寫出來的。 */
const MINE = 'M'
const OTHERS = ['x', 'y', 'z']
const MOST = 4
const FAR = 9
const FAR_OWN = 4
const COUNT_MAX = 2

export function randomSubjects({ pick, n: roll, chance }: Rng, style?: Rng, count = 5, linked = false): SubjectSpec {
	const kindOf = (index: number, named: boolean): Kind => {
		const only = named && chance(0.35) ? ['A', 'B'] : undefined
		const lifecycle = `life${index}`
		const id = named ? `who${index}` : undefined
		const made = linked && index === 1 ? true : chance(0.6)
		const integer = linked && named && !only && chance(0.6)
		return { noun: id, lifecycle, per: { per: id === undefined ? { lifecycleId: `tmp:${lifecycle}` } : { nounId: `tmp:${id}` } }, made, only, fresh: made && named && !only && chance(0.4), integer, level: chance(0.25) ? `k${index}` : undefined, outside: pick(['fixed', 'free'] as const), flag: `m${index}`, count: `t${index}` }
	}
	const pairs = linked ? chance(0.7) : chance(0.35)
	const kinds = pairs ? [kindOf(0, true), kindOf(1, true)] : [kindOf(0, linked || chance(0.55))]
	/** 存下來的名字：最後一個做事的是誰。 */
	const last = kinds[0]!.noun !== undefined && kinds[0]!.only === undefined && chance(0.35)
	/** 自己的次數有沒有寫上限；沒有的照檢查的上限看。 */
	const capped = chance(0.5)
	const nonnegative = capped && chance(0.5)
	const sys: Record<string, number | boolean | string> = { a: 0, g: false, ...(chance(0.4) ? { b: roll(2) } : {}), ...(last ? { last: 'A' } : {}), ...(linked ? { job: false } : {}) }
	const written: SemanticOperation[] = []

	const own = (name: string): number | undefined => {
		const at = kinds.findIndex(kind => kind.flag === name || kind.count === name || kind.level === name)
		return at < 0 ? undefined : at
	}
	const oneOf = ({ world, who }: Scope, kind: number): One => world.ones[kind]!.find(item => item.name === who[kind])!
	const read = (name: string): Amount => {
		const kind = own(name)
		return kind === undefined
			? { json: n(name), value: ({ world }) => world.sys[name] as number, kinds: [] }
			: { json: n(name), value: (scope) => { const one = oneOf(scope, kind); return (kinds[kind]!.flag === name ? one.flag : kinds[kind]!.level === name ? one.level : one.count) as number }, kinds: [kind] }
	}
	const literal = (value: number): Amount => ({ json: int(value), value: () => value, kinds: [] })
	const merged = (...terms: readonly Term<unknown>[]) => ({ kinds: [...new Set(terms.flatMap(term => term.kinds))].sort(), given: terms.some(term => term.given === true) })
	/** 同一個數或條件換一種寫法；意思不變。 */
	const wrapped = (amount: Amount): Amount => {
		if (!style || style.chance(0.5)) return amount
		const name = `form${written.length}`
		written.push(rule(`tmp:${name}`, { expression: { formulas: { [name]: { type: { type: 'integer' }, expression: style.chance(0.3) ? cmp('add', amount.json, int(0)) : amount.json } } } }))
		if (amount.given || amount.kinds.length > 0 || style.chance(0.5)) return { ...amount, json: { formula: name } }
		written.push(noun(`${name}n`, { type: 'integer' }, { definedBy: { formula: name } }))
		return { ...amount, json: n(`${name}n`) }
	}
	const hidden = (holds: Holds): Holds => {
		if (!style || style.chance(0.5)) return holds
		const name = `pred${written.length}`
		written.push(rule(`tmp:${name}`, { expression: { predicates: { [name]: { predicate: holds.json } } } }))
		const way = style.n(holds.given || holds.kinds.length > 0 ? 2 : 3)
		if (way === 0) return { ...holds, json: { predicate: name } }
		if (way === 2) {
			written.push(noun(`${name}n`, { type: 'boolean' }, { definedBy: { predicate: name } }))
			return { ...holds, json: yes(n(`${name}n`)) }
		}
		written.push(rule(`tmp:${name}t`, { decisionTable: { key: `${name}t`, inputs: [name], outputs: [{ key: 'o', type: { type: 'integer' } }], hitPolicy: 'unique', rules: [{ key: 'on', when: { [name]: true }, then: { o: '7' } }, { key: 'off', when: { [name]: false }, then: { o: '2' } }] } }))
		return { ...holds, json: cmp('gt', { output: `${name}t.o` }, int(4)) }
	}
	const truth = (name: string): Holds => ({ ...read(name), json: yes(n(name)), value: read(name).value as unknown as (scope: Scope) => boolean })
	const compared = (op: string, left: Amount, right: Amount): Holds => {
		const [one, two] = [wrapped(left), wrapped(right)]
		return hidden({ json: cmp(op, one.json, two.json), value: scope => COMPARE[op]!(left.value(scope), right.value(scope)), ...merged(left, right) })
	}
	const no = (inner: Holds): Holds => ({ ...inner, json: not(inner.json), value: scope => !inner.value(scope) })
	const both = (...parts: readonly Holds[]): Holds => ({ json: all(...parts.map(item => item.json)), value: scope => parts.every(item => item.value(scope)), ...merged(...parts) })
	const either = (...parts: readonly Holds[]): Holds => ({ json: any(...parts.map(item => item.json)), value: scope => parts.some(item => item.value(scope)), ...merged(...parts) })
	const numbers = (seen: readonly number[]) => ['a', ...(sys.b === undefined ? [] : ['b']), ...seen.map(kind => kinds[kind]!.count)]
	const flags = (seen: readonly number[]) => ['g', ...seen.flatMap(kind => [kinds[kind]!.flag, kinds[kind]!.flag])]
	const atom = (seen: readonly number[], q: boolean): Holds => {
		const levels = seen.flatMap(kind => kinds[kind]!.level ?? [])
		if (levels.length > 0 && chance(0.35)) return hidden(chance(0.4) ? no(truth(pick(levels))) : truth(pick(levels)))
		const choice = roll(10)
		if (choice < 4) return hidden(chance(0.4) ? no(truth(pick(flags(seen)))) : truth(pick(flags(seen))))
		if (choice === 4 && seen.length > 0) {
			const kind = pick(seen)
			const on = chance(0.5)
			return { json: { state: { lifecycleId: `tmp:${kinds[kind]!.lifecycle}` }, in: [on ? 'on' : 'off'] }, value: scope => oneOf(scope, kind).on === on, kinds: [kind] }
		}
		if (choice === 5 && last && seen.includes(0)) {
			const flipped = chance(0.4)
			return { json: cmp(flipped ? 'neq' : 'eq', n('last'), n(kinds[0]!.noun!)), value: ({ world, who }) => flipped !== (world.sys.last === who[0]), kinds: [], given: true }
		}
		if (q && chance(0.3)) return compared(pick(['lt', 'lte', 'eq']), { json: n('q'), value: scope => scope.q, kinds: [], given: true }, read(pick(numbers(seen))))
		return compared(pick(Object.keys(COMPARE)), read(pick(numbers(seen))), chance(0.75) ? literal(roll(4)) : read(pick(numbers(seen))))
	}
	const condition = (seen: readonly number[], q = false, depth = 1): Holds => {
		if (depth === 0 || chance(0.5)) return atom(seen, q)
		return (chance(0.6) ? both : either)(condition(seen, q, depth - 1), condition(seen, q, depth - 1))
	}
	const set = (name: string, to: Term<number | boolean | string>): Change => ({ name, kind: own(name), to })
	const flip = (name: string, value: boolean): Change => set(name, { json: lit('boolean', value), value: () => value, kinds: [] })
	const inc = (name: string, by: number): Change => {
		const from = read(name)
		return set(name, { json: wrapped({ ...from, json: cmp('add', from.json, int(by)), value: scope => from.value(scope) + by }).json, value: scope => from.value(scope) + by, kinds: from.kinds })
	}
	const changes = (seen: readonly number[]): readonly Change[] => {
		const found = [...new Set([...numbers(seen), ...flags(seen)])].filter(() => chance(0.45)).map((name): Change => {
			if (name === 'g' || kinds.some(kind => kind.flag === name)) return flip(name, chance(0.6))
			return chance(0.75) ? inc(name, pick([1, 1, 1, -1])) : set(name, chance(0.6) ? literal(roll(3)) : read(pick(numbers(seen))))
		})
		return last && seen.includes(0) && chance(0.6) ? [...found, set('last', { json: n(kinds[0]!.noun!), value: ({ who }) => who[0]!, kinds: [], given: true })] : found
	}
	const op = (key: string, seen: readonly number[], when: readonly Holds[], done: readonly Change[], creates?: number, q = false): Op => {
		const touches = [...new Set([...when.flatMap(item => item.kinds), ...done.flatMap(item => [...item.to.kinds, ...item.kind === undefined ? [] : [item.kind]]), ...creates === undefined ? [] : [creates]])].sort()
		return { key, named: [...new Set([...touches, ...seen])].filter(kind => kinds[kind]!.noun !== undefined).sort(), q, when, done, creates, touches }
	}

	const ops: Op[] = []
	const every = kinds.map((_, at) => at)
	const [first] = kinds
	const [on, off] = [truth(first!.flag), no(truth(first!.flag))]
	const shape = linked ? 7 : roll(7)
	const guards: Guard[] = []
	/** 這種形狀要問的：別人留下來的事，和主張說的那一個有沒有做過。 */
	const wanted: Holds[] = []
	const job: Holds = { json: { state: { lifecycleId: 'tmp:job' }, in: ['on'] }, value: ({ world }) => world.sys.job === true, kinds: [] }
	if (linked) {
		ops.push(op('allow', [0], chance(0.3) ? [condition([0])] : [], [flip(first!.flag, true), ...(chance(0.3) ? [inc(first!.count, 1)] : [])]))
		if (pairs && chance(0.6)) {
			// 建立第二種要第一種同意，只有第二種做的事看得到。
			ops.push(op('make1', [0, 1], [on], chance(0.3) ? changes([1]).filter(item => item.kind === undefined) : [], 1), op('drive', [1], chance(0.3) ? [no(truth(kinds[1]!.flag))] : [], [flip('g', true), ...(chance(0.5) ? [flip(kinds[1]!.flag, true)] : [])]))
			wanted.push(either(no(truth('g')), on))
		}
		else {
			const life = pairs && chance(0.5) ? 1 : undefined
			const guard = chance(0.7) ? on : condition([0])
			guards.push({ life, holds: guard })
			const lit: Holds = life === undefined ? job : { json: { state: { lifecycleId: `tmp:${kinds[1]!.lifecycle}` }, in: ['on'] }, value: scope => oneOf(scope, 1).on, kinds: [1] }
			if (chance(0.5)) {
				ops.push(op('drive', life === undefined ? [] : [1], [lit], [flip('g', true)]))
				wanted.push(either(no(truth('g')), on))
			}
			else wanted.push(either(no(lit), on))
		}
	}
	else if (shape === 0) {
		// 「開著的有幾個」：關掉的時候要知道那一個開著。
		ops.push(op('open', [0], [off], [flip(first!.flag, true), inc('a', 1)]), op('close', [0], chance(0.8) ? [on] : [], [flip(first!.flag, false), inc('a', -1)]))
	}
	else if (shape === 1) {
		// 好幾個都做過才會錯：第三個主體做不做得到，看前兩個。
		ops.push(op('join', [0], [off], [flip(first!.flag, true), inc('a', 1)]), op('spoil', [0], [both(chance(0.5) ? off : compared('gte', read('a'), literal(1)), compared('gte', read('a'), literal(1 + roll(2))))], [flip('g', true)]))
	}
	else if (shape === 2) {
		// 鎖：一個主體拿著，別的拿不到。
		ops.push(op('take', [0], [no(truth('g'))], [flip(first!.flag, true), flip('g', true)]), op('give', [0], chance(0.7) ? [on] : [], [flip(first!.flag, false), flip('g', false)]))
	}
	else if (shape === 3 && pairs) {
		// 一個操作同時改兩種主體：第二種被用過幾次，看別的第一種做了什麼。
		ops.push(op('ship', [0, 1], [both(off, compared('lt', read(kinds[1]!.count), literal(1 + roll(2))))], [flip(first!.flag, true), inc(kinds[1]!.count, 1)]), op('back', [0, 1], [on], [flip(first!.flag, false), chance(0.5) ? inc(kinds[1]!.count, -1) : flip(kinds[1]!.flag, true)]))
	}
	while (ops.length < (linked ? 1 : 2) + roll(2)) {
		const seen = every.filter(() => chance(0.7))
		const q = chance(0.15)
		const when = chance(0.8) ? [condition(seen, q), ...(chance(0.25) ? [condition(seen, q)] : [])] : []
		const next = op(`op${ops.length}`, seen, when, changes(seen), undefined, q)
		// 有些不是傳進來的，是這個結果挑已經有的那一個。
		ops.push({ ...next, pick: next.named.length === 1 && next.touches.length === 1 && kinds[next.touches[0]!]!.only !== undefined && chance(0.4) })
	}
	for (const [at, kind] of kinds.entries()) if (kind.made && !ops.some(item => item.creates === at)) {
		const others = pairs && chance(0.4) ? [1 - at] : []
		// 建立時讀到的是新的那一個，條件只讀別的。
		ops.push(op(`make${at}`, [at, ...others], chance(0.4) ? [condition(others)] : [], changes(others), at))
	}
	// 沒有操作會改的名詞不能寫 `per`（17 §1.1），引擎當成不屬於誰：每一個自己的都要有操作改到。
	for (const [at, { flag, count }] of kinds.entries()) for (const name of [flag, count]) if (!ops.some(item => item.done.some(change => change.name === name))) ops.push(op(`set${name}`, [at], [], [name === flag ? flip(name, true) : set(name, literal(1))]))

	// ---- 主張 ----
	const quiet = chance(0.5)
	const asked = (seen: readonly number[]): Condition => {
		if (!quiet && chance(0.35)) {
			const { key, touches } = pick(ops)
			const flipped = chance(0.3)
			const json = happens(key, 'done')
			return { kinds: [], asks: key, json: flipped ? not(json) : json, holds: (_, who, step, about) => flipped !== (step !== undefined && step.op === key && step.outcome === 'done' && about.every(kind => !touches.includes(kind) || step.who[kind] === who[kind])) }
		}
		const term = condition(seen)
		return { kinds: term.kinds, asks: undefined, json: term.json, holds: (world, who) => term.value({ world, who, q: 0 }) }
	}
	const claims = Array.from({ length: count }, (_, at): SubjectClaim => {
		// `for` 沒有列的名字，主張裡讀不到。
		const seen = every.filter(() => chance(0.45))
		const plain = (): Condition => {
			for (;;) {
				const found = asked(seen)
				if (!JSON.stringify(found.json).includes('"who')) return found
			}
		}
		const claimed = at < wanted.length ? 'invariant' : pick(['invariant', 'invariant', 'invariant', 'reachability', 'recoverability', 'absence'])
		/** 一開始就看得出答案的主張沒有意思：換一個。 */
		const start: World = { sys, ones: kinds.map(({ only }) => (only ?? [MINE]).map(name => ({ name, flag: false, count: 0, on: false, level: false }))) }
		const obvious = ({ asks, holds }: Condition) => asks === undefined && holds(start, kinds.map(({ only }) => only?.[0] ?? MINE), undefined, []) === (claimed !== 'invariant')
		const direct = wanted[at]
		let main: Condition = direct ? { kinds: direct.kinds, asks: undefined, json: direct.json, holds: (world, who) => direct.value({ world, who, q: 0 }) } : plain()
		for (let tries = 0; !direct && tries < 8 && obvious(main); tries++) main = plain()
		const when = claimed === 'absence' || (claimed === 'recoverability' && chance(0.6)) ? plain() : undefined
		const until = claimed === 'absence' && chance(0.4) ? plain() : undefined
		const parts = [main, when, until].flatMap(item => item ?? [])
		const reads = [...new Set(parts.flatMap(item => item.kinds))].sort()
		const about = reads.length > 0 ? reads : [...new Set(parts.flatMap(item => ops.find(own => own.key === item.asks)?.touches ?? []))].sort()
		return { kind: claimed, main, when, until, about, json: claimed === 'absence' ? { kind: claimed, after: when!.json, never: main.json, ...(until ? { until: until.json } : {}) } : { kind: claimed, assert: main.json, ...(when ? { when: when.json } : {}) } }
	})

	// ---- 寫成規格 ----
	/** 沒有主張問剛做的事時，「甲或乙」的操作也可以拆成兩個。 */
	const split = (item: Op): readonly Op[] => style && quiet && item.creates === undefined && item.when.length === 2 && style.chance(0.7) ? item.when.map((when, at) => ({ ...item, key: `${item.key}${'xy'[at]}`, when: [when] })) : [item]
	const setOf = (items: readonly Change[]): Json => Object.fromEntries(items.map(item => [item.name, item.to.json]))
	/** 沒有人讀的參數，型別和編號不一樣。 */
	const extra: Json = linked ? pick([{ type: 'enum', values: [{ value: 'P' }, { value: 'Q' }] }, TEXT, { type: 'instant' }, { type: 'decimal', scale: 1 }]) : {}
	const asking = new Set(linked ? ops.filter(() => chance(0.4)).map(item => item.key) : [])
	const typeOf = ({ only, integer }: Kind): Json => only ? { type: 'enum', values: only.map(value => ({ value })) } : integer ? { type: 'integer', min: '1' } : TEXT
	const operations: SemanticOperation[] = [
		noun('q', { type: 'integer', min: '0', max: '2' }),
		...(linked ? [noun('extra', extra), lamp('job', SYSTEM), ...guards.flatMap(({ life, holds }, at) => {
			const [name, lifecycleId] = [`guard${at}`, `tmp:${life === undefined ? 'job' : kinds[life]!.lifecycle}`]
			return [
				rule(`tmp:${name}`, { expression: { predicates: { [name]: { predicate: holds.json } } } }),
				rule(`tmp:${name}t`, { anchors: [{ lifecycleId, kind: 'condition', event: 'turnOn' }], decisionTable: { key: `${name}t`, inputs: [name], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'on', when: { [name]: true }, then: { ok: true } }, { key: 'off', when: { [name]: false }, then: { ok: false } }], guards: [{ event: 'turnOn', output: 'ok', values: [true] }] } }),
			]
		})] : []),
		...kinds.flatMap((kind) => {
			const { noun: id, lifecycle, per, flag, count, level, outside } = kind
			return [
			...(id === undefined ? [lamp(lifecycle)] : [noun(id, typeOf(kind)), lamp(lifecycle, per)]),
			noun(flag, { type: 'boolean' }, { ...per, initial: false }), noun(count, { type: 'integer', ...(capped ? { min: '0', max: String(COUNT_MAX) } : {}) }, { ...per, initial: '0' }),
			...(level === undefined ? [] : [noun(level, { type: 'boolean' }, { ...per, outside })]),
			]
		}),
		...Object.entries(sys).filter(([name]) => name !== 'job').map(([name, value]) => noun(name, typeof value === 'number' ? { type: 'integer', ...(nonnegative ? { min: '0' } : {}) } : typeof value === 'string' ? typeOf(first!) : { type: 'boolean' }, { ...SYSTEM, initial: typeof value === 'number' ? String(value) : typeof value === 'string' && first!.integer ? '7' : value })),
		...ops.flatMap(split).flatMap(({ key, named, q, when, done, creates, pick: picks }) => {
			const chosen = named.filter(at => (picks && creates === undefined) || (creates === at && kinds[at]!.fresh))
			const kind = creates === undefined ? undefined : kinds[creates]!
			const condition = when.length === 0 ? undefined : when.length === 1 ? when[0]!.json : any(...when.map(item => item.json))
			return [
				operation(key, [...(kind?.noun === undefined || kind.fresh ? [] : [failure('taken')]), ...(condition ? [failure('refused')] : []), outcome('done', { changes: done.map(item => item.name), ...(chosen.length > 0 ? { choices: chosen.map(at => creates === undefined ? kinds[at]!.noun! : { noun: kinds[at]!.noun!, fresh: true }) } : {}), ...(kind ? { creates: `tmp:${kind.lifecycle}`, ...(kind.noun === undefined || kind.fresh ? {} : { whenExists: 'taken' }) } : {}) })], [...named.filter(at => !chosen.includes(at)).map(at => kinds[at]!.noun!), ...(q ? ['q'] : []), ...(asking.has(key.replace(/[xy]$/u, '')) ? ['extra'] : [])]),
				...(done.length > 0 ? [effect(`tmp:${key}Done`, key, 'done', setOf(done))] : []),
				...(condition ? [predicated('condition', `tmp:${key}When`, key, 'refused', condition)] : []),
			]
		}),
	]

	// ---- 窮舉 ----
	/** 兩種主體的編號都是文字時，名字可能剛好一樣：那時 `fresh` 要避開另一種叫這個名字的（17 §1.1「用不完的看全部」）。 */
	const worded = (kind: number) => kinds[kind]!.noun !== undefined && !kinds[kind]!.integer && kinds[kind]!.only === undefined
	/** `twin` 是主張說的兩種主體剛好同名的那一對；不會同時存在的那一對不問（§2，D592）。 */
	const walk = (twin: boolean): readonly (Verdict & { asked: boolean })[] => {
		type Node = { world: World; step: Step | undefined; next: number[] }
		const nodes: Node[] = []
		const known = new Map<string, number>()
		const lost = new Set<string>()
		let open = false
		const fixed = ['A', 'B']
		const names = kinds.map(({ only }, at) => only ?? [MINE, ...(at === 0 && last ? ['A'] : []), ...OTHERS].slice(0, MOST + (at === 0 && last ? 1 : 0)))
		const born = (name: string, level: boolean): One => ({ name, flag: false, count: 0, on: false, level })
		const levelsOf = (kind: number) => kinds[kind]!.level === undefined ? [false] : [false, true]
		const text = (one: One) => `${Number(one.flag)}${one.count}${Number(one.on)}${Number(one.level)}`
		/** 可以互換的名字照內容排好再編號；存下來、還沒有這個主體的名字排在後面。 */
		const canonical = (world: World, step: Step | undefined): readonly [World, Step | undefined] => {
			let [sys, who] = [world.sys, step?.who]
			const ones = world.ones.map((all, kind) => {
				const kept = all.filter(one => one.name === MINE || fixed.includes(one.name)).sort((left, right) => left.name < right.name ? -1 : 1)
				const free = all.filter(one => !kept.includes(one)).map(one => ({ one, key: `${text(one)}${Number(kind === 0 && world.sys.last === one.name)}${Number(step?.who[kind] === one.name)}` })).sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
				if (kind === 0 && OTHERS.includes(String(world.sys.last)) && !all.some(one => one.name === world.sys.last)) sys = { ...world.sys, last: OTHERS[free.length]! }
				return [...kept, ...free.map(({ one }, at) => {
					const name = OTHERS[at]!
					if (kind === 0 && world.sys.last === one.name) sys = { ...world.sys, last: name }
					if (step?.who[kind] === one.name) who = who!.map((item, index) => index === kind ? name : item)
					return { ...one, name }
				})]
			})
			return [{ sys, ones }, step && { ...step, who: who! }]
		}
		const relevantSteps = new Set(claims.flatMap(claim => [claim.main, claim.when, claim.until].flatMap(item => item?.asks ?? [])))
		const put = (raw: World, by: Step | undefined): number => {
			const [world, step] = canonical(raw, by && relevantSteps.has(by.op) && by.outcome === 'done' ? { ...by, who: by.who.map((name, kind) => ops.find(item => item.key === by.op)!.touches.includes(kind) ? name : undefined) } : undefined)
			const key = JSON.stringify([world, step])
			let at = known.get(key)
			if (at === undefined) {
				known.set(key, at = nodes.length)
				nodes.push({ world, step, next: [] })
			}
			return at
		}
		let begins: readonly (readonly (readonly One[])[])[] = [[]]
		for (const [at, { made }] of kinds.entries()) {
			let all: readonly (readonly One[])[] = [[]]
			if (!made) for (const name of names[at]!) all = all.flatMap(ones => levelsOf(at).map(level => [...ones, born(name, level)]))
			begins = begins.flatMap(known => all.map(ones => [...known, ones]))
		}
		const starts = [...new Set(begins.map(ones => put({ sys, ones }, undefined)))]
		if (kinds.some(({ only }) => only === undefined)) open = true
		const apply = (world: World, items: readonly Change[], who: Who, q: number): World | undefined => {
			const next = { sys: { ...world.sys }, ones: world.ones.map(all => all.map(one => ({ ...one }))) }
			for (const { name, kind, to } of items) {
				const value = to.value({ world, who, q })
				if (kind === undefined) {
					if (nonnegative && typeof value === 'number' && value < 0) return undefined
					next.sys[name] = value
					continue
				}
				const one = next.ones[kind]!.find(item => item.name === who[kind])!
				if (typeof value === 'boolean') one.flag = value
				else if (capped && ((value as number) < 0 || (value as number) > COUNT_MAX)) return undefined
				else one.count = value as number
			}
			return next
		}
		for (let at = 0; at < nodes.length; at++) {
			if (nodes.length > 15_000) {
				open = true
				break
			}
			const { world, step } = nodes[at]!
			const add = (next: World | undefined, by: Step | undefined) => {
				if (!next) lost.add(by!.op)
				else if (Object.values(next.sys).some(value => typeof value === 'number' && Math.abs(value) > FAR) || next.ones.some(all => all.some(one => Math.abs(one.count) > FAR_OWN))) open = true
				else nodes[at]!.next.push(put(next, by))
			}
			if (step) nodes[at]!.next.push(put(world, undefined))
			if (JSON.stringify(operations).includes('"state"') || claims.some(claim => JSON.stringify(claim.json).includes('"state"'))) {
				/** 開得了：條件讀到的那一種，有哪一個符合都可以；讀到的就是自己那一種時，看的是自己。 */
				const opens = (life: number | undefined, self: string | undefined) => guards.filter(item => item.life === life).every(({ holds }) => holds.kinds.length === 0
					? holds.value({ world, who: [], q: 0 })
					: world.ones[0]!.some(one => (life !== 0 || one.name === self) && holds.value({ world, who: [one.name], q: 0 })))
				for (const [kind, all] of world.ones.entries()) for (const one of all) if (one.on || opens(kind, one.name)) add({ ...world, ones: world.ones.map((own, index) => index === kind ? own.map(item => item === one ? { ...one, on: !one.on } : item) : own) }, undefined)
				if (linked && (world.sys.job === true || opens(undefined, undefined))) add({ ...world, sys: { ...world.sys, job: world.sys.job !== true } }, undefined)
			}
			for (const [kind, all] of world.ones.entries()) if (kinds[kind]!.level !== undefined && kinds[kind]!.outside === 'free') for (const one of all) add({ ...world, ones: world.ones.map((own, index) => index === kind ? own.map(item => item === one ? { ...one, level: !one.level } : item) : own) }, undefined)
			for (const item of ops) for (const q of item.q ? [0, 1, 2] : [0]) {
				/** 每一種碰到的主體是哪一個；指得出名字、還沒有的，只有要建立它的操作可以給。 */
				let calls: readonly Who[] = [kinds.map(() => undefined)]
				for (const kind of new Set([...item.touches, ...item.named])) {
					const here = world.ones[kind]!.map(one => one.name)
					const free = names[kind]!.filter(name => !here.includes(name))
					// 還沒有的可以互換的名字，給第一個就夠。
					const fresh = free.filter(name => last || !OTHERS.includes(name) || name === free.find(other => OTHERS.includes(other)))
					if (item.creates === kind && free.length === 0 && kinds[kind]!.only === undefined) open = true
					// 新編號不會是規格裡寫出來的。
					const options = item.creates === kind ? kinds[kind]!.noun === undefined ? fresh : kinds[kind]!.fresh ? fresh.filter(name => name !== 'A' || kinds[kind]!.integer) : [...here, ...fresh] : item.touches.includes(kind) ? here : names[kind]!
					calls = calls.flatMap(who => options.map(name => who.map((old, index) => index === kind ? name : old)))
				}
				for (const who of calls) {
					const made = item.creates
					if (twin && made !== undefined && kinds[made]!.fresh && worded(made) && who[made] === MINE && (world.sys.last === MINE || kinds.some((other, kind) => kind !== made && worded(kind) && (who[kind] === MINE || (other.made && world.ones[kind]!.some(one => one.name === MINE)))))) continue
					if (item.when.length > 0 && !item.when.some(holds => holds.value({ world, who, q }))) {
						add(world, { op: item.key, outcome: 'refused', who, q })
						continue
					}
					if (made === undefined) add(apply(world, item.done, who, q), { op: item.key, outcome: 'done', who, q })
					else if (world.ones[made]!.some(one => one.name === who[made])) add(world, { op: item.key, outcome: 'taken', who, q })
					else for (const level of levelsOf(made)) add(apply({ ...world, ones: world.ones.map((all, index) => index === made ? [...all, born(who[made]!, level)] : all) }, item.done, who, q), { op: item.key, outcome: 'done', who, q })
				}
			}
		}
		return claims.map(({ kind, main, when, until, about }) => {
			const pairs = about.filter(worded)
			let mine: readonly Who[] = [kinds.map(() => undefined)]
			for (const at of about) mine = mine.flatMap(who => (kinds[at]!.only ?? [MINE, ...(at === 0 && last ? ['A'] : [])]).map(name => who.map((old, index) => index === at ? name : old)))
			if (twin) mine = pairs.length < 2 ? [] : mine.filter(who => pairs.every(at => who[at] === MINE)).filter(who => nodes.some(({ world }) => about.every(at => world.ones[at]!.some(one => one.name === who[at]))))
			const counter = mine.some((who) => {
				const here = ({ world }: Node) => about.every(at => world.ones[at]!.some(one => one.name === who[at]))
				const holds = (item: Condition | undefined, { world, step }: Node, still = false) => item === undefined || item.holds(world, who, still ? undefined : step, about)
				if (kind === 'invariant') return nodes.some(node => here(node) && !holds(main, node))
				if (kind === 'reachability') return !nodes.some(node => here(node) && holds(main, node))
				if (kind === 'recoverability') {
					const back: number[][] = nodes.map(() => [])
					for (const [at, node] of nodes.entries()) for (const next of node.next) back[next]!.push(at)
					const good = new Set(nodes.flatMap((node, at) => here(node) && holds(main, node) ? [at] : []))
					const queue = [...good]
					for (let at = queue.pop(); at !== undefined; at = queue.pop()) for (const before of back[at]!) if (!good.has(before)) {
						good.add(before)
						queue.push(before)
					}
					return nodes.some((node, at) => here(node) && holds(when, node) && !good.has(at))
				}
				const seen = new Set<string>()
				const queue: [at: number, watching: boolean][] = starts.map(at => [at, false])
				for (let item = queue.pop(); item; item = queue.pop()) {
					const [at, before] = item
					if (seen.has(`${at}/${before}`)) continue
					seen.add(`${at}/${before}`)
					const node = nodes[at]!
					let watching = before
					if (here(node)) {
						if (watching && until && holds(until, node)) watching = false
						if (watching && holds(main, node)) return true
						if (holds(when, node)) {
							if (holds(main, node, true)) return true
							watching = true
						}
					}
					for (const next of node.next) queue.push([next, watching])
				}
				return false
			})
			return { counter, open, lost, asked: mine.length > 0 }
		})
	}
	const verdicts = (): readonly Verdict[] => {
		const apart = walk(false)
		const twins = claims.some(({ about }) => about.filter(worded).length > 1) && kinds.some((kind, at) => kind.fresh && worded(at)) ? walk(true) : []
		return apart.map(({ counter, open, lost }, at) => {
			const same = twins[at]
			return same?.asked ? { counter: counter || same.counter, open: open || same.open, lost: new Set([...lost, ...same.lost]) } : { counter, open, lost }
		})
	}
	return { operations: [...operations, ...written], claims, verdicts }
}
