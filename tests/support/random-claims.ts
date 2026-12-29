import type { SemanticOperation } from '../../src/platform/semantic/batch'
import type { Rng } from './random-spec'
import { cmp, effect, failure, field, int, type Json, lamp, lit, noun, operation, outcome, predicated, rule, TEXT, yes } from './state-model'
import { all, any, happens, n, not, SYSTEM } from './state-claim'

/**
 * 隨機的小規格和四種主張，另外附一支直接照 17 章寫的窮舉：每一種主體真的放好幾個，值和名字都用真的，走到放不下為止。
 * 和引擎的程式沒有共用；只拿來確認引擎沒有說錯（說成立時窮舉找不到反例，說不成立時真的不成立）。
 */
type Row = Readonly<{ id: string; qty: number }>
/** `sys` 也放文字名詞的值，和 `job` 的狀態（`off`、`on`）。 */
type World = Readonly<{ sys: Readonly<Record<string, number | boolean | string>>; rows: readonly Row[]; subjects: Readonly<Record<string, Readonly<Record<string, number | boolean>>>>; picked: readonly string[] }>
type Given = Readonly<Record<string, number | string>>
type Scope = Readonly<{ world: World; mine: string | undefined; given: Given; row?: Row }>
/** 規格的寫法和它的意思。 */
type Term<T> = Readonly<{ json: Json; value: (scope: Scope) => T; mine: boolean }>
type Holds = Term<boolean>
type Amount = Term<number>
type Name = Term<string>

type Change = Readonly<{ name: string; to: Amount | Holds | Name }> | Readonly<{ rows: (scope: Scope) => readonly Row[]; json: Json; mine: boolean }>
type Op = Readonly<{ key: string; params: readonly string[]; when: Holds | undefined; done: readonly Change[]; refused: readonly Change[]; creates: boolean; touches: boolean; fresh: boolean }>
type Step = Readonly<{ op: string; outcome: string; given: Given; mine: string | undefined }>
type Condition = Readonly<{ mine: boolean; json: Json; holds: (world: World, mine: string | undefined, step: Step | undefined, asked: string | undefined) => boolean }>
export type RandomClaim = Readonly<{ direct?: true; kind: string; json: Json; when: Condition | undefined; until: Condition | undefined; main: Condition; asks: boolean }>
export type RandomSpec = Readonly<{ operations: readonly SemanticOperation[]; claims: readonly RandomClaim[]; verdicts: () => readonly Verdict[] }>
/** `counter` 是有反例；`open` 是有放不下、沒有看完的走法；`lost` 是哪些操作走得到不合型別的一步。 */
export type Verdict = Readonly<{ counter: boolean; open: boolean; lost: ReadonlySet<string> }>

const COMPARE: Readonly<Record<string, (left: number, right: number) => boolean>> = { eq: (a, b) => a === b, neq: (a, b) => a !== b, lt: (a, b) => a < b, lte: (a, b) => a <= b, gt: (a, b) => a > b, gte: (a, b) => a >= b }
const NAMES = ['x', 'y', 'z']
const MOST_ROWS = 4
const MOST_SUBJECTS = 3
const FAR = 12

export function randomClaims({ pick, n: roll, chance }: Rng, count = 6): RandomSpec {
	const kind = pick(['none', 'none', 'made', 'named'] as const)
	const per = kind === 'none' ? SYSTEM : kind === 'made' ? { per: { lifecycleId: 'tmp:car' } } : { per: { nounId: 'tmp:acc' } }
	/** 有上下限的整數值全部放得下；沒有的照門檻。有些只有下限，有些的上限在檢查的上限外面。 */
	const bounded = chance(0.5)
	const ranges: Record<string, Readonly<{ min?: number; max?: number }>> = {}
	const rangeOf = (name: string) => ranges[name] ??= bounded ? { min: 0, max: 3 } : pick([{}, {}, {}, { min: 0 }, { min: 0, max: 6 }])
	const integer = ({ min, max }: Readonly<{ min?: number; max?: number }>) => ({ type: 'integer', ...(min === undefined ? {} : { min: String(min) }), ...(max === undefined ? {} : { max: String(max) }) })
	const fits = (name: string, value: number) => value >= (rangeOf(name).min ?? -Infinity) && value <= (rangeOf(name).max ?? Infinity)
	const listed = chance(0.4)
	const maxItems = listed && chance(0.2) ? 2 + roll(2) : undefined
	/** 文字名詞：起始值是寫出來的 `A`；`w` 是外面給的，沒有寫。 */
	const texts = chance(0.4) ? ['s', 'v'].slice(0, 1 + roll(2)) : []
	const worded = texts.length > 0 && chance(0.4)
	const names = texts.length > 0 ? [...NAMES, 'A'] : NAMES
	const identity = chance(0.5)
	const sys: Record<string, number | boolean> = { a: roll(2), g: chance(0.3) }
	if (chance(0.5)) sys.b = roll(2)
	const outside = chance(0.25) ? pick(['fixed', 'free'] as const) : undefined
	if (outside) sys.k = 0
	/** 「`g`，或 `a` 不超過起始值」：`calm` 在 `g` 那一支翻面，`jump` 在另一支翻面，而且把 `b` 直接設成別的數的倍數，常常超出檢查的範圍（D584 (1)）。
	 * 有時兩支寫在同一個 `jump` 裡；有時 `b` 放大之後那一支才做得到，做完又超出 `b`。 */
	const jumps = kind === 'none' && chance(0.3)
	if (jumps) {
		Object.assign(sys, { g: false, b: 0, c: 0 })
		Object.assign(ranges, { a: {}, b: pick([{}, { min: 0 }]), c: pick([{}, { min: 0 }]) })
	}
	const far = jumps ? 30 : FAR
	const own: Record<string, number | boolean> = kind === 'none' ? {} : { m: chance(0.3), t: roll(2) }
	const system = Object.keys(sys)
	const job = chance(0.3)
	const start: World['sys'] = { ...sys, ...Object.fromEntries(texts.map(name => [name, 'A'])), ...(job ? { job: 'off' } : {}) }

	const literal = (value: number): Amount => ({ json: int(value), value: () => value, mine: false })
	const read = (name: string): Amount => ({ json: n(name), value: ({ world, mine }) => (Object.hasOwn(own, name) ? world.subjects[mine!]![name] : world.sys[name]) as number, mine: Object.hasOwn(own, name) })
	const truth = (name: string): Holds => ({ json: yes(n(name)), value: read(name).value as unknown as (scope: Scope) => boolean, mine: Object.hasOwn(own, name) })
	const numbers = (mine: boolean) => [...system.filter(name => typeof sys[name] === 'number'), ...(mine ? ['t'] : [])]
	/** 別的數的三倍：直接存進去時，離檢查的上限比加減一次遠（D584 (1)）。 */
	const tripled = (from: Amount): Amount => ({ json: cmp('add', cmp('add', from.json, from.json), from.json), value: scope => 3 * from.value(scope), mine: from.mine })
	const flags = (mine: boolean) => ['g', ...(mine ? ['m'] : [])]
	const amount = (mine: boolean, params: readonly string[]): Amount => {
		const choice = roll(params.includes('q') ? 4 : 3)
		if (choice === 0) return literal(roll(4))
		if (choice === 3) return { json: n('q'), value: ({ given }) => given.q as number, mine: false }
		return read(pick(numbers(mine)))
	}
	const counted = (): Amount => {
		const only = chance(0.5) ? roll(2) : undefined
		return { json: { op: 'count', list: 'rows', as: 'r', ...(only === undefined ? {} : { where: cmp('eq', { field: 'qty', of: 'r' }, int(only)) }) }, value: ({ world }) => world.rows.filter(row => only === undefined || row.qty === only).length, mine: false }
	}
	const written: SemanticOperation[] = []
	/** 讀到這次給的值的定義：不能放進 `definedBy`。 */
	const given = new Set<string>()
	const readsGiven = (json: unknown): boolean => /"noun":"[pq]"/u.test(JSON.stringify(json)) || [...given].some(name => JSON.stringify(json).includes(`"${name}"`))
	/** 同一個數換一種寫法：放進公式、`definedBy`，或另外加零。 */
	const wrapped = (amount: Amount): Amount => {
		if (chance(0.6)) return amount
		const name = `form${written.length}`
		if (readsGiven(amount.json)) given.add(name)
		written.push(rule(`tmp:${name}`, { expression: { formulas: { [name]: { type: { type: 'integer' }, expression: chance(0.3) ? cmp('add', amount.json, int(0)) : amount.json } } } }))
		if (given.has(name) || amount.mine || chance(0.5)) return { ...amount, json: { formula: name } }
		written.push(noun(`${name}n`, { type: 'integer' }, { definedBy: { formula: name } }))
		return { ...amount, json: n(`${name}n`) }
	}
	/** 同一個條件換一種寫法：放進 Predicate、`definedBy`、決策表的一格，或由表算出的名詞。 */
	const hidden = (holds: Holds): Holds => {
		if (chance(0.7)) return holds
		const name = `pred${written.length}`
		if (readsGiven(holds.json)) given.add(name)
		written.push(rule(`tmp:${name}`, { expression: { predicates: { [name]: { predicate: holds.json } } } }))
		const direct = given.has(name) || holds.mine
		const way = roll(direct ? 2 : 4)
		if (way === 0) return { ...holds, json: { predicate: name } }
		if (way === 2) {
			written.push(noun(`${name}n`, { type: 'boolean' }, { definedBy: { predicate: name } }))
			return { ...holds, json: yes(n(`${name}n`)) }
		}
		if (given.has(name)) given.add(`${name}t.o`)
		written.push(rule(`tmp:${name}t`, { decisionTable: { key: `${name}t`, inputs: [name], outputs: [{ key: 'o', type: { type: 'integer' } }], hitPolicy: 'unique', rules: [{ key: 'on', when: { [name]: true }, then: { o: '7' } }, { key: 'off', when: { [name]: false }, then: { o: '2' } }] } }))
		if (way === 1) return { ...holds, json: cmp('gt', { output: `${name}t.o` }, int(4)) }
		written.push(noun(`${name}m`, { type: 'integer' }, { definedBy: { output: `${name}t.o` } }))
		return { ...holds, json: cmp('gt', n(`${name}m`), int(4)) }
	}
	const named = (params: readonly string[]): Name => {
		if (params.includes('p') && chance(0.5)) return { json: n('p'), value: scope => scope.given.p as string, mine: false }
		if (chance(0.2)) return { json: lit('text', 'A'), value: () => 'A', mine: false }
		const name = pick([...texts, ...(worded ? ['w'] : [])])
		return { json: n(name), value: ({ world }) => world.sys[name] as string, mine: false }
	}
	/** 「一個數和寫死的數比」寫成決策表的一格；一半先經過公式。 */
	const tabled = (mine: boolean, params: readonly string[]): Holds => {
		const [left, right] = [params.includes('q') && chance(0.6) ? 'q' : pick(numbers(mine)), pick(numbers(mine))]
		const [first, second] = [left === 'q' ? { json: n('q'), value: ({ given }: Scope) => given.q as number, mine: false } : read(left), read(right)]
		const [name, far, computed] = [`table${written.length}`, roll(4), left !== 'q' && chance(0.5)]
		const op = pick(['eq', 'gt', 'gte', 'lt', 'lte'])
		if (computed) written.push(rule(`tmp:${name}f`, { expression: { formulas: { [`${name}f`]: { type: { type: 'integer' }, expression: cmp('sub', first.json, second.json) } } } }))
		const column = computed ? `${name}f` : left
		written.push(rule(`tmp:${name}`, { decisionTable: { key: name, inputs: [computed ? { formula: column } : left], outputs: [{ key: 'o', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'on', when: { [column]: op === 'eq' ? String(far) : { [op]: String(far) } }, then: { o: true } }, { key: 'off', then: { o: false } }] } }))
		if (left === 'q') given.add(`${name}.o`)
		return { json: yes({ output: `${name}.o` }), value: scope => COMPARE[op]!(first.value(scope) - (computed ? second.value(scope) : 0), far), mine: first.mine || (computed && second.mine) }
	}
	const condition = (mine: boolean, params: readonly string[] = [], depth = 2): Holds => hidden(plain(mine, params, depth))
	const plain = (mine: boolean, params: readonly string[], depth: number): Holds => {
		const choice = roll(depth === 0 ? 3 : 6)
		if (choice === 3 || choice === 4) {
			const parts = [condition(mine, params, depth - 1), condition(mine, params, depth - 1)] as const
			return { json: (choice === 3 ? all : any)(...parts.map(item => item.json)), value: scope => choice === 3 ? parts.every(item => item.value(scope)) : parts.some(item => item.value(scope)), mine: parts.some(item => item.mine) }
		}
		if (choice === 5) {
			const inner = condition(mine, params, depth - 1)
			return { json: not(inner.json), value: scope => !inner.value(scope), mine: inner.mine }
		}
		if (choice === 0) return truth(pick(flags(mine)))
		if (chance(0.2)) return tabled(mine, params)
		if (job && chance(0.2)) return { json: { state: { lifecycleId: 'tmp:job' }, in: ['on'] }, value: ({ world }) => world.sys.job === 'on', mine: false }
		if (texts.length > 0 && chance(0.4)) {
			const [one, two, flipped] = [named(params), named(params), chance(0.3)]
			return { json: cmp(flipped ? 'neq' : 'eq', one.json, two.json), value: scope => flipped !== (one.value(scope) === two.value(scope)), mine: false }
		}
		if (listed && params.includes('p') && chance(0.5)) return { json: { op: 'exists', list: 'rows', as: 'r', holds: cmp('eq', { field: 'id', of: 'r' }, n('p')) }, value: ({ world, given }) => world.rows.some(row => row.id === given.p), mine: false }
		const left = wrapped(listed && chance(0.4) ? counted() : read(pick(numbers(mine))))
		const right = chance(0.6) ? literal(roll(6)) : wrapped(amount(mine, params))
		const op = pick(Object.keys(COMPARE))
		return { json: cmp(op, left.json, right.json), value: scope => COMPARE[op]!(left.value(scope), right.value(scope)), mine: left.mine || right.mine }
	}
	const changes = (mine: boolean, params: readonly string[]): readonly Change[] => {
		const found: Change[] = []
		const names = [...numbers(mine), ...flags(mine)].filter(name => name !== 'k' && chance(0.4))
		for (const name of names) {
			if (typeof (sys[name] ?? own[name]) === 'boolean') {
				const value = chance(0.5)
				found.push({ name, to: { json: lit('boolean', value), value: () => value, mine: false } })
				continue
			}
			const by = pick([1, 1, 1, -1, 2])
			const from = read(name)
			found.push({ name, to: chance(0.65) ? { json: cmp('add', from.json, int(by)), value: scope => from.value(scope) + by, mine: from.mine } : chance(0.4) ? tripled(read(pick(numbers(mine)))) : amount(mine, params) })
		}
		for (const name of texts) if (chance(0.4)) found.push({ name, to: named(params) })
		if (listed && chance(0.5)) {
			if (params.includes('p') && chance(0.7)) {
				const qty = params.includes('q') && chance(0.5) ? { json: n('q'), value: ({ given }: Scope) => given.q as number } : literal(roll(2))
				found.push({ rows: scope => [...scope.world.rows, { id: scope.given.p as string, qty: qty.value(scope) }], json: { edit: { add: [{ record: { id: n('p'), qty: qty.json } }] } }, mine: false })
			}
			else {
				const only = roll(2)
				found.push({ rows: ({ world }) => world.rows.filter(row => row.qty !== only), json: { edit: { remove: { as: 'r', where: cmp('eq', { field: 'qty', of: 'r' }, int(only)) } } }, mine: false })
			}
		}
		return found
	}
	const ops: Op[] = []
	const amountOf = 2 + roll(2)
	for (let index = 0; index < amountOf; index++) {
		const mine = kind !== 'none' && chance(0.6)
		const params = [...(chance(0.3) ? ['q'] : []), ...((listed || texts.length > 0) && chance(0.6) ? ['p'] : [])]
		// 有些 `p` 不是傳進來的，是這個結果挑的新編號；條件讀不到它。
		const fresh = params.includes('p') && chance(0.5)
		const passed = fresh ? params.filter(item => item !== 'p') : params
		const when = chance(0.75) ? condition(mine, passed) : undefined
		const done = changes(mine, params)
		const refused = when && chance(0.2) ? changes(mine, passed) : []
		const touches = [...(when ? [when] : [])].some(item => item.mine) || [...done, ...refused].some(item => 'rows' in item ? item.mine : Object.hasOwn(own, item.name) || item.to.mine)
		ops.push({ key: `op${index}`, params: touches && kind === 'named' ? [...passed, 'acc'] : passed, when, done, refused, creates: false, touches, fresh })
	}
	const calm: Holds = { json: cmp('lte', n('a'), int(sys.a as number)), value: ({ world }) => (world.sys.a as number) <= (sys.a as number), mine: false }
	if (jumps) {
		const [flagged, free] = [truth('g'), { mine: false }]
		const inc = (name: string, by: number): Change => ({ name, to: { json: cmp('add', n(name), int(by)), value: ({ world }) => (world.sys[name] as number) + by, ...free } })
		const op = (key: string, done: readonly Change[], when?: Holds, params: readonly string[] = []): Op => ({ key, params, when, done, refused: [], creates: false, touches: false, fresh: false })
		const [compare, least] = [pick(['gt', 'gte']), 3 + roll(2)]
		const q: Amount = { json: n('q'), value: ({ given }) => given.q as number, mine: false }
		const both = (left: Holds, right: Holds): Holds => ({ json: all(left.json, right.json), value: scope => left.value(scope) && right.value(scope), ...free })
		const either = (left: Holds, right: Holds): Holds => ({ json: any(left.json, right.json), value: scope => left.value(scope) || right.value(scope), ...free })
		const compared = (how: string, left: Amount, right: Amount): Holds => ({ json: cmp(how, left.json, right.json), value: scope => COMPARE[how]!(left.value(scope), right.value(scope)), ...free })
		const enter = op('enter', [{ name: 'g', to: { json: lit('boolean', true), value: () => true, ...free } }])
		const [safe, unsafe]: readonly [Holds, Holds] = [both(flagged, calm), { json: not(flagged.json), value: scope => !flagged.value(scope), ...free }]
		const shape = roll(3)
		if (shape === 2) {
			const other = both(both(unsafe, compared('eq', read('c'), literal(1))), compared(pick(['eq', 'gte']), read('b'), tripled(read('c'))))
			ops.splice(roll(2), ops.length, enter, op('up', [inc('b', 1)]), op('put', [inc('c', 1)], compared('lt', read('c'), literal(1))), op('jump', [inc('a', 1), inc('b', 1)], either(safe, other)))
		}
		else {
			const other = both(both(unsafe, compared(compare, read('c'), literal(least))), compared('gte', read('b'), literal(0)))
			ops.splice(roll(2), ops.length, enter,
				...shape === 0 ? [op('calm', [inc('a', 1)], safe)] : [],
				op('up', [inc('b', 1 + roll(2))]),
				chance(0.6) ? op('put', [{ name: 'c', to: tripled(q) }], undefined, ['q']) : op('put', [inc('c', 2 + roll(3))]),
				op('jump', [inc('a', 1), { name: 'b', to: tripled(read('c')) }], shape === 0 ? other : either(safe, other)))
		}
	}
	if (kind !== 'none') {
		const when = chance(0.5) ? condition(false) : undefined
		ops.push({ key: 'make', params: kind === 'named' ? ['acc'] : [], when, done: changes(false, []), refused: [], creates: true, touches: true, fresh: false })
	}

	/** 環境事件，和它的條件。 */
	const gate = job && chance(0.7) ? condition(false) : undefined

	// ---- 寫成規格 ----
	const value = (item: number | boolean) => typeof item === 'number' ? String(item) : item
	const typeOf = (name: string, item: number | boolean) => typeof item === 'number' ? integer(rangeOf(name)) : { type: 'boolean' }
	const setOf = (items: readonly Change[]): Json => Object.fromEntries(items.map(item => 'rows' in item ? ['rows', item.json] : [item.name, item.to.json]))
	const operations: SemanticOperation[] = [
		noun('q', { type: 'integer', min: '0', max: '3' }), noun('p', TEXT),
		...texts.map(name => noun(name, TEXT, { ...SYSTEM, initial: 'A' })), ...(worded ? [noun('w', TEXT, { ...SYSTEM, outside: 'fixed' })] : []),
		...(job ? [lamp('job', SYSTEM)] : []),
		...(gate ? [
			rule('tmp:gate', { expression: { predicates: { gate: { predicate: gate.json } } } }),
			rule('tmp:gated', { anchors: [{ lifecycleId: 'tmp:job', kind: 'condition', event: 'turnOn' }], decisionTable: { key: 'gated', inputs: ['gate'], outputs: [{ key: 'pass', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'on', when: { gate: true }, then: { pass: true } }, { key: 'off', when: { gate: false }, then: { pass: false } }], guards: [{ event: 'turnOn', output: 'pass', values: [true] }] } }),
		] : []),
		...(kind === 'made' ? [lamp('car')] : kind === 'named' ? [noun('acc', TEXT), lamp('car', per)] : []),
		...Object.entries(sys).map(([name, start]) => noun(name, name === 'k' ? { type: 'integer', min: '0', max: '3' } : typeOf(name, start), { ...SYSTEM, ...(name === 'k' ? { outside, ...(outside === 'free' ? { initial: '0' } : {}) } : { initial: value(start) }) })),
		...Object.entries(own).map(([name, start]) => noun(name, typeOf(name, start), { ...per, initial: value(start) })),
		...(listed ? [noun('rows', { type: 'list', fields: [field('id', TEXT), field('qty', { type: 'integer' })], ...(identity ? { identity: 'id' } : {}), ...(maxItems === undefined ? {} : { maxItems }) }, { ...SYSTEM, initial: [] })] : []),
		...ops.flatMap(({ key, params, when, done, refused, creates, fresh }) => [
			operation(key, [...(creates && kind === 'named' ? [failure('taken')] : []), ...(when ? [failure('refused', { changes: Object.keys(setOf(refused)) })] : []), outcome('done', { changes: Object.keys(setOf(done)), ...(fresh ? { choices: [{ noun: 'p', fresh: true }] } : {}), ...(creates ? { creates: 'tmp:car', ...(kind === 'named' ? { whenExists: 'taken' } : {}) } : {}) })], params),
			...(done.length > 0 ? [effect(`tmp:${key}Done`, key, 'done', setOf(done))] : []),
			...(refused.length > 0 ? [effect(`tmp:${key}Refused`, key, 'refused', setOf(refused))] : []),
			...(when ? [predicated('condition', `tmp:${key}When`, key, 'refused', when.json)] : []),
		]),
	]

	// ---- 主張 ----
	const asked = (mine: boolean, asks: boolean): Condition => {
		if (chance(0.35)) {
			const op = pick(ops)
			// 建立主體的操作失敗那一次說不出是對誰做的，另外有固定的題目。
			const result = op.creates || chance(0.6) ? 'done' : op.when ? pick(['done', 'refused']) : 'done'
			const flipped = chance(0.3)
			const by = op.params.includes('q') && chance(0.4) ? roll(4) : undefined
			const json = happens(op.key, result, by === undefined ? undefined : { q: int(by) })
			const touched = op.touches
			return { mine: touched, json: flipped ? not(json) : json, holds: (_, who, step) => flipped !== (step !== undefined && step.op === op.key && step.outcome === result && (by === undefined || step.given.q === by) && (!touched || who === undefined || step.mine === who)) }
		}
		const term = condition(mine, asks ? ['p'] : [])
		return { mine: term.mine, json: term.json, holds: (world, who, _, p) => term.value({ world, mine: who, given: p === undefined ? {} : { p } }) }
	}
	const claims = Array.from({ length: count }, (_, index): RandomClaim => {
		if (jumps && index === 0) return { kind: 'invariant', direct: true, asks: false, when: undefined, until: undefined, json: { kind: 'invariant', assert: any(yes(n('g')), calm.json) }, main: { mine: false, json: any(yes(n('g')), calm.json), holds: world => world.sys.g === true || calm.value({ world, mine: undefined, given: {} }) } }
		const mine = kind !== 'none' && chance(0.7)
		const claimed = pick(['invariant', 'invariant', 'reachability', 'recoverability', 'absence'])
		const asks = (listed || texts.length > 0) && chance(0.5)
		const main = asked(mine, asks)
		const when = claimed === 'absence' || (claimed === 'recoverability' && chance(0.6)) ? asked(mine, asks) : undefined
		const until = claimed === 'absence' && chance(0.4) ? asked(mine, asks) : undefined
		const about = asks ? { for: ['p'] } : {}
		return { kind: claimed, main, when, until, asks, json: claimed === 'absence' ? { kind: claimed, ...about, after: when!.json, never: main.json, ...(until ? { until: until.json } : {}) } : { kind: claimed, ...about, assert: main.json, ...(when ? { when: when.json } : {}) } }
	})

	// ---- 窮舉 ----
	const verdicts = (): readonly Verdict[] => {
		type Node = { world: World; step: Step | undefined; next: number[] }
		const nodes: Node[] = []
		const known = new Map<string, number>()
		let open = false
		const lost = new Set<string>()
		const put = (world: World, step: Step | undefined): number => {
			const key = JSON.stringify([world, step])
			let at = known.get(key)
			if (at === undefined) {
				known.set(key, at = nodes.length)
				nodes.push({ world, step, next: [] })
			}
			return at
		}
		const starts = (outside ? [0, 1, 2, 3].filter(item => outside === 'fixed' || item === 0) : [undefined]).flatMap(k => (worded ? names : [undefined]).map(w => put({ sys: { ...start, ...(k === undefined ? {} : { k }), ...(w === undefined ? {} : { w }) }, rows: [], subjects: {}, picked: [] }, undefined)))
		const apply = (world: World, items: readonly Change[], mine: string | undefined, given: Given): World | undefined => {
			const scope: Scope = { world, mine, given }
			const next = { sys: { ...world.sys }, rows: world.rows, subjects: mine === undefined ? world.subjects : { ...world.subjects, [mine]: { ...world.subjects[mine]! } }, picked: world.picked }
			for (const item of items) {
				if ('rows' in item) {
					next.rows = [...item.rows(scope)].sort((left, right) => JSON.stringify(left) < JSON.stringify(right) ? -1 : 1)
					if ((identity && new Set(next.rows.map(row => row.id)).size < next.rows.length) || next.rows.length > (maxItems ?? Infinity)) return undefined
					continue
				}
				const to = item.to.value(scope)
				if (typeof to === 'number' && !fits(item.name, to)) return undefined
				;(Object.hasOwn(own, item.name) ? next.subjects[mine!] as Record<string, unknown> : next.sys as Record<string, unknown>)[item.name] = to
			}
			return next
		}
		const beyond = ({ sys: values, rows, subjects }: World) => rows.length > MOST_ROWS || [values, ...Object.values(subjects)].some(item => Object.values(item).some(number => typeof number === 'number' && Math.abs(number) > far))
		for (let at = 0; at < nodes.length; at++) {
			if (nodes.length > 6_000) {
				open = true
				break
			}
			const { world, step } = nodes[at]!
			const add = (next: World | undefined, by: Step | undefined) => {
				if (!next) lost.add(by!.op)
				else if (beyond(next)) open = true
				else nodes[at]!.next.push(put(next, by))
			}
			if (step) nodes[at]!.next.push(put(world, undefined))
			if (job) {
				if (world.sys.job === 'on') add({ ...world, sys: { ...world.sys, job: 'off' } }, undefined)
				else if (!gate || gate.value({ world, mine: undefined, given: {} })) add({ ...world, sys: { ...world.sys, job: 'on' } }, undefined)
			}
			if (outside === 'free') for (const k of [0, 1, 2, 3]) if (k !== world.sys.k) add({ ...world, sys: { ...world.sys, k } }, undefined)
			for (const op of ops) {
				let calls: readonly Given[] = [{}]
				for (const param of op.params) calls = calls.flatMap(given => (param === 'q' ? [0, 1, 2, 3] : param === 'acc' ? NAMES : names).map(item => ({ ...given, [param]: item })))
				for (const given of calls) {
					if (op.creates) {
						const name = kind === 'named' ? given.acc as string : ['c1', 'c2', 'c3'].find(item => !Object.hasOwn(world.subjects, item))
						const passes = !op.when || op.when.value({ world, mine: undefined, given })
						if (!passes) {
							add(world, { op: op.key, outcome: 'refused', given, mine: name !== undefined && Object.hasOwn(world.subjects, name) ? name : '?' })
							continue
						}
						if (name === undefined) {
							open = true
							continue
						}
						if (Object.hasOwn(world.subjects, name)) add(world, { op: op.key, outcome: 'taken', given, mine: name })
						else add(apply({ ...world, subjects: { ...world.subjects, [name]: own } }, op.done, name, given), { op: op.key, outcome: 'done', given, mine: name })
						continue
					}
					for (const mine of op.touches && kind !== 'none' ? kind === 'named' ? [given.acc as string].filter(item => Object.hasOwn(world.subjects, item)) : Object.keys(world.subjects) : [undefined]) {
						const passes = !op.when || op.when.value({ world, mine, given })
						if (op.fresh && passes) {
							// 新的編號：和現在的識別值、以前挑過的、這次傳進來的都不同；名字只有幾個，用完就是沒有看完。
							const free = NAMES.filter(item => !world.picked.includes(item) && !(identity && world.rows.some(row => row.id === item)) && !(kind === 'named' && Object.hasOwn(world.subjects, item)) && given.acc !== item)
							if (free.length === 0) open = true
							for (const p of free) add(apply({ ...world, picked: [...world.picked, p].sort() }, op.done, mine, { ...given, p }), { op: op.key, outcome: 'done', given: { ...given, p }, mine })
							continue
						}
						add(apply(world, passes ? op.done : op.refused, mine, given), { op: op.key, outcome: passes ? 'done' : 'refused', given, mine })
					}
				}
			}
		}
		// 主體只放得下幾個、名字只有幾個：沒有看完。
		if (kind !== 'none' || listed || texts.length > 0) open = true
		return claims.map((claim, index) => {
			const about = subjectsAsked[index]! ? kind === 'named' ? NAMES : ['c1', 'c2', 'c3'].slice(0, MOST_SUBJECTS) : [undefined]
			const here = (node: Node, who: string | undefined) => who === undefined || Object.hasOwn(node.world.subjects, who)
			const counter = (claim.asks ? names : [undefined]).some(p => about.some((who) => {
				const holds = (item: Condition | undefined, node: Node, who: string | undefined, still = false) => item === undefined || item.holds(node.world, who, still ? undefined : node.step, p)
				if (claim.kind === 'invariant') return nodes.some(node => here(node, who) && !holds(claim.main, node, who))
				if (claim.kind === 'reachability') return !nodes.some(node => here(node, who) && holds(claim.main, node, who))
				if (claim.kind === 'recoverability') {
					const back: number[][] = nodes.map(() => [])
					for (const [at, node] of nodes.entries()) for (const next of node.next) back[next]!.push(at)
					const good = new Set(nodes.flatMap((node, at) => here(node, who) && holds(claim.main, node, who) ? [at] : []))
					const queue = [...good]
					for (let at = queue.pop(); at !== undefined; at = queue.pop()) for (const before of back[at]!) if (!good.has(before)) {
						good.add(before)
						queue.push(before)
					}
					return nodes.some((node, at) => here(node, who) && holds(claim.when, node, who) && !good.has(at))
				}
				const seen = new Set<string>()
				const queue: [at: number, watching: boolean][] = starts.map(at => [at, false])
				for (let item = queue.pop(); item; item = queue.pop()) {
					const [at, before] = item
					if (seen.has(`${at}/${before}`)) continue
					seen.add(`${at}/${before}`)
					const node = nodes[at]!
					let watching = before
					if (here(node, who)) {
						if (watching && claim.until && holds(claim.until, node, who)) watching = false
						if (watching && holds(claim.main, node, who)) return true
						if (holds(claim.when, node, who)) {
							if (holds(claim.main, node, who, true)) return true
							watching = true
						}
					}
					for (const next of node.next) queue.push([next, watching])
				}
				return false
			}))
			return { counter, open, lost }
		})
	}
	/** 主張有沒有說到主體：讀到它的資料，或 `happens` 的操作碰到它。 */
	const subjectsAsked = claims.map(({ main, when, until }) => kind !== 'none' && [main, when, until].some(item => item?.mine === true))
	return { operations: [...operations, ...written], claims, verdicts }
}
