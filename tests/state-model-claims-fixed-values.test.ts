import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, claimSpace, does, FALSE, flag, happens, n, not, SYSTEM, TRUE } from './support/state-claim'
import { cmp, field, int, type Json, lamp, lit, noun, predicated, rule, TEXT, yes } from './support/state-model'

// 規格裡寫死的一個值，寫在哪裡都要試到（17 §5.1）：直接寫、公式、公式再讀公式、`definedBy`、Predicate、決策表的輸出。沒有試到就會說錯，不會是沒有查完，所以每一題兩個方向都問。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const at = (operations: readonly SemanticOperation[], claims: Json) => claimSpace(cleanup, operations, claims)

const ID = { type: 'integer', min: '1' }
const G = yes(n('g'))
const mark = (when: Json, params: readonly string[] = ['p']) => [flag('g'), ...does('m', { g: TRUE }, { params, when })]
const formulas = (type: Json, ...items: readonly (readonly [key: string, expression: Json])[]) => rule('tmp:formulas', { expression: { formulas: Object.fromEntries(items.map(([key, expression]) => [key, { type, expression }])) } })
const list = (type: Json) => noun('ls', { type: 'list', identity: 'id', fields: [field('id', type)] }, { ...SYSTEM, initial: [] })
const row = (value: Json) => ({ ls: { edit: { add: [{ record: { id: value } }] } } })
const exists = (holds: Json): Json => ({ op: 'exists', list: 'ls', as: 'x', holds })

/** `g` 只有值剛好是寫死的那一個時才會成立：走得到，「一直不成立」不成立。 */
async function reached(operations: readonly SemanticOperation[]): Promise<void> {
	const space = await at(operations, { never: { kind: 'invariant', assert: not(G) }, some: { kind: 'reachability', assert: G } })
	expect(space.ask('never')).toMatch(/^fails /u)
	expect(space.ask('some')).toMatch(/^holds /u)
}

const types: Readonly<Record<string, readonly [type: Json, literal: Json]>> = {
	文字: [TEXT, lit('text', 'yy')],
	整數: [{ type: 'integer' }, int(5000)],
	小數: [{ type: 'decimal', scale: 2 }, lit('decimal', '5000.25')],
	時間點: [{ type: 'instant' }, lit('instant', '2031-05-06T07:08:09Z')],
}
/** 同一個固定的值的各種寫法：另外要放的定義，和讀它的式子。 */
const ways = (type: Json, literal: Json): Readonly<Record<string, readonly [extra: readonly SemanticOperation[], value: Json]>> => ({
	直接寫: [[], literal],
	公式: [[formulas(type, ['d', literal])], { formula: 'd' }],
	公式再讀公式: [[formulas(type, ['d', { formula: 'e' }], ['e', literal])], { formula: 'd' }],
	definedBy: [[formulas(type, ['d', literal]), noun('dn', type, { definedBy: { formula: 'd' } })], n('dn')],
	definedBy再讀公式的其中一支: [[flag('h'), ...does('turn', { h: TRUE }), noun('stay', type, { ...SYSTEM, outside: 'fixed' }), formulas(type, ['d', { op: 'if', condition: yes(n('h')), then: { formula: 'e' }, else: n('stay') }], ['e', literal]), noun('dn', type, { definedBy: { formula: 'd' } })], n('dn')],
})

describe.each(Object.entries(types))('%s', (_, [type, literal]) => {
	const cases = Object.entries(ways(type, literal))
	const p = noun('p', type)

	it.each(cases)('操作的條件：%s', async (_way, [extra, value]) => reached([p, ...extra, ...mark(cmp('eq', n('p'), value))]))

	it.each(cases)('條件引用的 Predicate：%s', async (_way, [extra, value]) => reached([p, ...extra, rule('tmp:same', { expression: { predicates: { same: { predicate: cmp('eq', n('p'), value) } } } }), ...mark({ predicate: 'same' })]))

	it.each(cases)('公式讀到操作的參數：%s', async (_way, [extra, value]) => reached([p, ...extra, rule('tmp:own', { expression: { formulas: { own: { type: { type: 'boolean' }, expression: { op: 'if', condition: cmp('eq', n('p'), value), then: TRUE, else: FALSE } } } } }), ...mark(yes({ formula: 'own' }))]))

	// 文字沒有 `in`（D484）；文字的集合字面值在下面另外看。
	if (type !== TEXT) it.each(cases)('`in` 的一項：%s', async (_way, [extra, value]) => reached([p, ...extra, ...mark({ op: 'in', args: [n('p'), [value]] })]))

	it.each(cases)('先存進清單再比：%s', async (_way, [extra, value]) => reached([p, list(type), ...extra, ...does('add', row(n('p')), { params: ['p'], when: cmp('eq', { op: 'count', list: 'ls', as: 'x' }, int(0)) }), ...mark(exists(cmp('eq', { field: 'id', of: 'x' }, value)), [])]))

	it.each(cases)('挑的值的限制：%s', async (_way, [extra, value]) => reached([noun('z', type), ...extra, flag('g'), ...does('m', { g: TRUE }, { extra: { choices: [{ noun: 'z' }] } }), predicated('choice', 'tmp:only', 'm', 'done', cmp('eq', n('z'), value))]))

	it.each(cases)('環境事件的條件：%s', async (_way, [extra, value]) => {
		const gate = rule('tmp:gate', { anchors: [{ lifecycleId: 'tmp:job', kind: 'condition', event: 'turnOn' }], decisionTable: { key: 'gate', inputs: ['same'], hitPolicy: 'unique', outputs: [{ key: 'pass', type: { type: 'boolean' } }], rules: [{ key: 'yes', when: { same: true }, then: { pass: true } }, { key: 'no', when: { same: false }, then: { pass: false } }], guards: [{ event: 'turnOn', output: 'pass', values: [true] }] } })
		const on = { state: { lifecycleId: 'tmp:job' }, in: ['on'] }
		const space = await at([lamp('job', SYSTEM), noun('a', type, { ...SYSTEM, outside: 'fixed' }), ...extra, rule('tmp:same', { expression: { predicates: { same: { predicate: cmp('eq', n('a'), value) } } } }), gate], { never: { kind: 'invariant', assert: not(on) }, some: { kind: 'reachability', assert: on } })
		expect(space.ask('never')).toMatch(/^fails /u)
		expect(space.ask('some')).toMatch(/^holds /u)
	})

	it.each(cases)('主張問的，和 `happens` 的 `with`：%s', async (_way, [extra, value]) => {
		const space = await at([p, noun('kept', { ...type, optional: true }, { ...SYSTEM, initial: null }), ...extra, ...does('put', { kept: n('p') }, { params: ['p'] })], {
			never: { kind: 'invariant', assert: not(happens('put', 'done', { p: value })) }, some: { kind: 'reachability', assert: happens('put', 'done', { p: value }) },
			stored: { kind: 'reachability', assert: cmp('eq', n('kept'), value) },
		})
		expect(space.ask('never')).toMatch(/^fails /u)
		expect(space.ask('some')).toMatch(/^holds /u)
		expect(space.ask('stored')).toMatch(/^holds /u)
	})
})

const table = (type: Json, on: Json | string, off: Json | string) => rule('tmp:sorted', { decisionTable: { key: 'sorted', inputs: ['h'], outputs: [{ key: 'o', type }], hitPolicy: 'unique', rules: [{ key: 'on', when: { h: true }, then: { o: on } }, { key: 'off', when: { h: false }, then: { o: off } }] } })
const OUT: Json = { output: 'sorted.o' }
const single = { params: ['p'], when: cmp('eq', { op: 'count', list: 'ls', as: 'x' }, int(0)) }

describe('決策表輸出的值', () => {
	const outputs: Readonly<Record<string, (type: Json) => readonly [extra: readonly SemanticOperation[], value: Json]>> = {
		直接讀: () => [[], OUT],
		經過公式: type => [[formulas(type, ['d', OUT])], { formula: 'd' }],
		經過definedBy: type => [[noun('dn', type, { definedBy: { output: 'sorted.o' } })], n('dn')],
		經過公式再經過definedBy: type => [[formulas(type, ['d', { formula: 'e' }], ['e', OUT]), noun('dn', type, { definedBy: { formula: 'd' } })], n('dn')],
	}

	it.each(Object.entries(outputs))('整數的識別值和它比，不只試到旁邊的名字：%s', async (_, way) => {
		const [extra, value] = way(ID)
		await reached([noun('p', ID), flag('h'), ...does('turn', { h: TRUE }), list(ID), table(ID, '5', '6'), ...extra, ...does('add', row(n('p')), single), ...mark(exists(cmp('eq', { field: 'id', of: 'x' }, value)), [])])
	})

	it.each(Object.entries(outputs))('一般的數字和它比：%s', async (_, way) => {
		const NUMBER = { type: 'integer' }
		const [extra, value] = way(NUMBER)
		await reached([noun('p', NUMBER), flag('h'), ...does('turn', { h: TRUE }), table(NUMBER, '5000', '6000'), ...extra, ...mark(all(cmp('eq', n('p'), value), yes(n('h'))))])
	})
})

describe('存進去的固定的值', () => {
	const YY = lit('text', 'yy')

	it.each(Object.entries(ways(TEXT, YY)))('存進去的，別的地方也試得到：%s', async (_, [extra, value]) => {
		await reached([noun('p', TEXT), noun('kept', TEXT, { ...SYSTEM, initial: 'zz' }), noun('turned', TEXT, { ...SYSTEM, initial: 'zz' }), ...extra, ...does('keep', { kept: value }), ...does('put', { turned: n('p') }, { params: ['p'], when: cmp('neq', n('kept'), lit('text', 'yy')) }), ...mark(all(cmp('eq', n('turned'), n('kept')), cmp('neq', n('kept'), lit('text', 'zz'))), [])])
	})

	it('整筆換掉的 `record`，欄位裡的也算', async () => {
		const type = { type: 'record', fields: [field('a', TEXT), field('b', TEXT)] }
		const written = { record: { a: YY, b: lit('text', 'xx') } }
		const spec = [noun('p', TEXT), noun('r', type, { ...SYSTEM, initial: { a: 'zz', b: 'zz' } }), noun('turned', TEXT, { ...SYSTEM, initial: 'zz' }), flag('h'), ...does('turn', { h: TRUE }), ...does('keep', { r: { op: 'if', condition: yes(n('h')), then: written, else: n('r') } }), ...does('put', { turned: n('p') }, { params: ['p'], when: cmp('eq', { noun: 'r', follow: ['a'] }, lit('text', 'zz')) }), ...mark(all(cmp('eq', n('turned'), { noun: 'r', follow: ['a'] }), yes(n('h')), cmp('neq', n('turned'), lit('text', 'zz'))), [])]
		await reached(spec)
	})
})

describe('集合裡的一項', () => {
	it.each([['文字', TEXT, 'text', ['yy', 'xx']], ['整數的識別值', ID, 'integer', ['5', '6']]] as const)('%s', async (_, type, of, values) => {
		const literal = { literal: { type: 'set', of, values } }
		const added = [noun('p', type), list(type), ...does('add', row(n('p')), single)]
		const inside = (set: Json) => mark(exists(cmp('contains', set, { field: 'id', of: 'x' })), [])
		await reached([...added, ...inside(literal)])
		await reached([...added, formulas({ type: 'set', of: type }, ['d', literal]), ...inside({ formula: 'd' })])
	})
})

describe('時間加減期間', () => {
	const START = '2030-01-01T00:00:00Z'
	const DAY = lit('instant', START)
	const HOURS = lit('duration', 'PT77H')

	it.each(Object.entries(ways({ type: 'duration' }, HOURS)).filter(([way]) => !way.includes('其中一支')))('期間寫在哪裡都一樣：%s', async (_, [extra, value]) => {
		await reached([noun('p', { type: 'instant' }), noun('made', { type: 'instant' }, { ...SYSTEM, initial: START }), ...extra, ...mark(cmp('eq', n('p'), cmp('add', n('made'), value)))])
	})

	it.each(Object.entries(ways({ type: 'instant' }, DAY)).filter(([way]) => !way.includes('其中一支')))('時間點寫在哪裡都一樣：%s', async (_, [extra, value]) => {
		await reached([noun('p', { type: 'instant' }), ...extra, ...mark(cmp('eq', n('p'), cmp('add', value, HOURS)))])
	})
})

describe('`fresh` 要避開的', () => {
	// `oth` 和 `last` 放的是同一組名字：存進 `oth` 的 `yy`，`fresh` 挑不到（§1.1）。
	it.each(Object.entries(ways(TEXT, lit('text', 'yy'))))('寫死的文字不管寫在哪裡都避開：%s', async (_, [extra, value]) => {
		const waiting = cmp('eq', n('last'), lit('text', 'zz'))
		const spec = [noun('q', TEXT), noun('z', TEXT), noun('last', TEXT, { ...SYSTEM, initial: 'zz' }), noun('oth', TEXT, { ...SYSTEM, initial: 'zz' }), ...does('pick', { last: n('z') }, { when: waiting, extra: { choices: [{ noun: 'z', fresh: true }] } }), ...does('copy', { oth: n('last') }), ...extra, ...does('keep', { oth: value })]
		const asked = (assert: Json) => ({ reached: { kind: 'reachability', for: ['q'], assert }, back: { kind: 'recoverability', for: ['q'], when: waiting, assert } })
		const space = await at(spec, asked(cmp('eq', n('last'), n('q'))))
		for (const key of ['reached', 'back']) expect(space.ask(key)).toBe('fails')
	})
})

describe('整筆拿來比', () => {
	const YY = lit('text', 'yy')
	const XX = lit('text', 'xx')
	const PAIR = { type: 'record', fields: [field('a', TEXT), field('b', TEXT)] }
	const start = { a: 'zz', b: 'zz' }
	const want: Json = { record: { a: YY, b: XX } }
	const pair = (key: string) => noun(key, PAIR, { ...SYSTEM, initial: start })
	const record = (expression: Json, type: Json = { noun: 'r' }) => rule('tmp:whole', { expression: { formulas: { d: { type, expression } } } })
	/** 兩個名詞各自寫的 `record` 是不同的型別（D504），比不了；同一個形狀放在各自的 `inner` 裡。 */
	const WRAP = { type: 'record', fields: [field('inner', { noun: 'shape' })] }
	const wrapped = (key: string, extra: Json = { ...SYSTEM, initial: { inner: start } }) => noun(key, WRAP, extra)
	const inner = (key: string) => ({ noun: key, follow: ['inner'] })
	const putInner = [noun('p', TEXT), noun('shape', PAIR), wrapped('r'), ...does('put', { r: { record: { inner: { record: { a: n('p'), b: XX } } } } }, { params: ['p'] })]
	/** `p` 存進 `r.a`。 */
	const put = [noun('p', TEXT), pair('r'), ...does('put', { r: { record: { a: n('p'), b: XX } } }, { params: ['p'] })]
	const same = (left: Json, right: Json) => cmp('eq', left, right)

	const cases: Readonly<Record<string, () => readonly SemanticOperation[]>> = {
		'寫死的 `record`': () => [...put, ...mark(same(n('r'), want), [])],
		寫在左邊: () => [...put, ...mark(same(want, n('r')), [])],
		'不是不等於': () => [...put, ...mark(not(cmp('neq', n('r'), want)), [])],
		公式: () => [...put, record(want), ...mark(same(n('r'), { formula: 'd' }), [])],
		definedBy: () => [...putInner, record({ record: { inner: want } }, { noun: 'dn' }), wrapped('dn', { definedBy: { formula: 'd' } }), ...mark(same(inner('r'), inner('dn')), [])],
		'公式的其中一支': () => [...put, flag('h'), ...does('turn', { h: TRUE }), record({ op: 'if', condition: yes(n('h')), then: want, else: n('r') }), ...mark(all(yes(n('h')), same(n('r'), { formula: 'd' })), [])],
		兩邊都是公式: () => [...put, rule('tmp:whole', { expression: { formulas: { d: { type: { noun: 'r' }, expression: want }, e: { type: { noun: 'r' }, expression: n('r') } } } }), ...mark(same({ formula: 'e' }, { formula: 'd' }), [])],
		'兩邊都是 `if`': () => [...put, flag('h'), ...does('turn', { h: TRUE }), record(want), ...mark(all(yes(n('h')), same({ op: 'if', condition: yes(n('h')), then: n('r'), else: { formula: 'd' } }, { op: 'if', condition: yes(n('h')), then: { formula: 'd' }, else: n('r') })), [])],
		由存下來的名詞組成: () => [...put, noun('k', TEXT, { ...SYSTEM, initial: 'zz' }), ...does('keep', { k: YY }), ...mark(all(same(n('r'), { record: { a: n('k'), b: XX } }), same(n('k'), YY)), [])],
		和另一筆存下來的比: () => [...putInner, wrapped('s'), ...does('fill', { s: { record: { inner: want } } }), ...mark(all(same(inner('r'), inner('s')), cmp('neq', { noun: 's', follow: ['inner', 'a'] }, lit('text', 'zz'))), [])],
	}
	it.each(Object.entries(cases))('%s', async (_, spec) => reached(spec()))

	it('主張裡整筆比', async () => {
		const space = await at(put, { never: { kind: 'invariant', assert: not(same(n('r'), want)) }, some: { kind: 'reachability', assert: same(n('r'), want) } })
		expect(space.ask('never')).toBe('fails put(p=yy):done')
		expect(space.ask('some')).toMatch(/^holds /u)
	})

	it('`record` 裡的 `record`，整筆比或只比裡面那一筆', async () => {
		const DEEP = { type: 'record', fields: [field('inner', PAIR), field('c', TEXT)] }
		const deep = [noun('p', TEXT), noun('r', DEEP, { ...SYSTEM, initial: { inner: start, c: 'zz' } }), ...does('put', { r: { record: { inner: { record: { a: n('p'), b: XX } }, c: XX } } }, { params: ['p'] })]
		await reached([...deep, ...mark(same(n('r'), { record: { inner: want, c: XX } }), [])])
		await reached([...deep, ...mark(same({ noun: 'r', follow: ['inner'] }, want), [])])
	})

	it('選填的欄位：有值、沒有值都試', async () => {
		const LOOSE = { type: 'record', fields: [field('a', TEXT), field('b', { ...TEXT, optional: true })] }
		const loose = [noun('p', { ...TEXT, optional: true }), noun('r', LOOSE, { ...SYSTEM, initial: { a: 'zz', b: 'zz' } }), ...does('put', { r: { record: { a: YY, b: n('p') } } }, { params: ['p'] })]
		await reached([...loose, ...mark(same(n('r'), { record: { a: YY, b: XX } }), [])])
		await reached([...loose, ...mark(same(n('r'), { record: { a: YY } }), [])])
	})

	it('清單每一筆裡的 `record`', async () => {
		const rows = noun('ls', { type: 'list', identity: 'id', fields: [field('id', ID), field('v', PAIR)] }, { ...SYSTEM, initial: [] })
		await reached([noun('p', TEXT), rows, ...does('add', { ls: { edit: { add: [{ record: { id: int(1), v: { record: { a: n('p'), b: XX } } } }] } } }, single), ...mark(exists(same({ field: 'v', of: 'x' }, want)), [])])
	})

	it('整份清單', async () => {
		const LIST = { type: 'list', identity: 'id', fields: [field('id', TEXT)] }
		const rows = (key: string) => noun(key, LIST, { ...SYSTEM, initial: [] })
		const copied = rule('tmp:whole', { expression: { formulas: { d: { type: { noun: 'ls' }, expression: { op: 'collect', list: 'kept', as: 'k', of: { record: { id: { field: 'id', of: 'k' } } } } } } } })
		const fixed = rule('tmp:fixed', { expression: { formulas: { e: { type: { noun: 'ls' }, expression: { op: 'collect', list: 'kept', as: 'k', of: { record: { id: YY } } } } } } })
		const other = [rows('kept'), noun('o', TEXT), ...does('other', { kept: { edit: { add: [{ record: { id: n('o') } }] } } }, { params: ['o'], when: cmp('eq', { op: 'count', list: 'kept', as: 'x' }, int(0)) })]
		await reached([noun('p', TEXT), rows('ls'), ...other, fixed, ...does('add', row(n('p')), single), ...mark(all(same(n('ls'), { formula: 'e' }), cmp('gt', { op: 'count', list: 'kept', as: 'x' }, int(0))), [])])
		await reached([noun('p', TEXT), rows('ls'), copied, rows('kept'), ...does('add', row(n('p')), single), ...does('keep', { kept: { edit: { add: [{ record: { id: YY } }] } } }, { when: cmp('eq', { op: 'count', list: 'kept', as: 'x' }, int(0)) }), ...mark(all(same(n('ls'), { formula: 'd' }), cmp('gt', { op: 'count', list: 'kept', as: 'x' }, int(0))), [])])
	})

	it('整數的識別值放在欄位裡', async () => {
		const NUMBERED = { type: 'record', fields: [field('no', ID), field('b', TEXT)] }
		await reached([noun('p', ID), list(ID), ...does('add', row(n('p')), single), noun('r', NUMBERED, { ...SYSTEM, initial: { no: '1', b: 'zz' } }), ...does('put', { r: { record: { no: n('p'), b: XX } } }, { params: ['p'], when: exists(cmp('eq', { field: 'id', of: 'x' }, n('p'))) }), ...mark(same(n('r'), { record: { no: int(5), b: XX } }), [])])
	})

	it('欄位是用存下來的數算的：不說成立', async () => {
		const NUMBERED = { type: 'record', fields: [field('no', ID), field('b', TEXT)] }
		const space = await at([noun('p', ID), list(ID), ...does('add', row(n('p')), single), noun('k', ID, { ...SYSTEM, initial: '1' }), ...does('keep', { k: int(5000) }), noun('r', NUMBERED, { ...SYSTEM, initial: { no: '1', b: 'zz' } }), ...does('put', { r: { record: { no: n('p'), b: XX } } }, { params: ['p'], when: exists(cmp('eq', { field: 'id', of: 'x' }, n('p'))) }), ...mark(all(cmp('eq', n('k'), int(5000)), same(n('r'), { record: { no: cmp('add', n('k'), int(1)), b: XX } })), [])], { never: { kind: 'invariant', assert: not(G) }, some: { kind: 'reachability', assert: G } })
		expect(space.ask('never')).toMatch(/^(fails|undecided) /u)
		expect(space.ask('some')).toMatch(/^(holds|undecided) /u)
	})

	it('當成參數的 `record` 不知道是什麼：沒有查完', async () => {
		const space = await at([noun('p', PAIR), ...mark(same(n('p'), want))], { never: { kind: 'invariant', assert: not(G) }, some: { kind: 'reachability', assert: G } })
		for (const key of ['never', 'some']) expect(space.ask(key)).toMatch(/^undecided /u)
	})

	it('`fresh` 只避開同一個欄位的', async () => {
		const spec = [noun('z', TEXT), noun('q', TEXT), pair('r'), flag('h'), ...does('turn', { h: TRUE }), ...does('pick', { r: { op: 'if', condition: yes(n('h')), then: { record: { a: n('z'), b: XX } }, else: n('r') } }, { extra: { choices: [{ noun: 'z', fresh: true }] } }), ...mark(same(n('r'), want), [])]
		const but = (...values: readonly string[]) => ({ kind: 'reachability', for: ['q'], assert: { op: 'any', args: [cmp('eq', { noun: 'r', follow: ['a'] }, n('q')), ...values.map(value => cmp('eq', n('q'), lit('text', value)))] } })
		const space = await at(spec, { never: { kind: 'invariant', assert: not(G) }, all: but(), but: but('yy') })
		expect(space.ask('never')).toBe('holds')
		// `yy` 挑不到；`xx` 寫在別的欄位，挑得到。
		expect(space.ask('all')).toBe('fails')
		expect(space.ask('but')).toMatch(/^holds/u)
	})
})

describe('整數的識別值和算得出來的固定的數', () => {
	const spec = (value: Json, extra: readonly SemanticOperation[] = []) => [noun('p', ID), list(ID), ...extra, ...does('add', row(n('p')), single), ...mark(exists(cmp('eq', { field: 'id', of: 'x' }, value)), [])]
	const DECIMAL = { type: 'decimal', scale: 1 }
	const turn = [flag('h'), ...does('turn', { h: TRUE })]
	const sum = cmp('add', int(2000), int(3000))
	const cases: Readonly<Record<string, readonly SemanticOperation[]>> = {
		小數: spec(lit('decimal', '5.0')),
		決策表的小數輸出: spec(OUT, [...turn, table(DECIMAL, '5.0', '6.5')]),
		相加: spec(sum),
		相減再相乘: spec(cmp('mul', cmp('sub', int(90), int(20)), int(30))),
		寫在公式裡: spec({ formula: 'd' }, [formulas(ID, ['d', cmp('add', { formula: 'e' }, int(3000))], ['e', int(2000)])]),
		其中一支: spec({ op: 'if', condition: yes(n('h')), then: sum, else: int(1) }, turn),
		'輸出再加': spec(cmp('add', OUT, int(4000)), [...turn, table(ID, '5', '6')]),
		除: spec({ op: 'div', args: [int(9001), int(2)], scale: 0, rounding: 'half-up' }),
		進位: spec({ op: 'round', arg: lit('decimal', '4999.5'), scale: 0, rounding: 'ceiling' }),
		'在 `in` 裡': [noun('p', ID), list(ID), ...does('add', row(n('p')), single), ...mark(exists({ op: 'in', args: [{ field: 'id', of: 'x' }, [sum]] }), [])],
	}
	it.each(Object.entries(cases))('%s', async (_, operations) => reached(operations))

	it('可能的數太多、沒有全部列出來：不說成立', async () => {
		// 每一支各兩種，加起來有 2,048 種；`h` 成立時是 5,000。
		const total = Array.from({ length: 11 }, (_, index) => index).reduce<Json>((sum, index) => cmp('add', sum, { op: 'if', condition: yes(n('h')), then: int(2 ** index), else: int(0) }), int(5000 - 2047))
		const space = await at([noun('p', ID), list(ID), ...turn, ...does('add', row(n('p')), single), ...mark(all(yes(n('h')), exists(cmp('eq', { field: 'id', of: 'x' }, total))), [])], { never: { kind: 'invariant', assert: not(G) }, some: { kind: 'reachability', assert: G } })
		expect(space.ask('never')).toMatch(/^(fails|undecided) /u)
		expect(space.ask('some')).toMatch(/^(holds|undecided) /u)
	})

	it('換不成整數的不會相等', async () => {
		const space = await at(spec(lit('decimal', '5.5')), { never: { kind: 'invariant', assert: not(G) } })
		expect(space.ask('never')).toBe('holds')
		// 識別值是參數給的，沒有用 `fresh` 挑，不用靠「編號之間不會重複」。
		expect(space.limits('never')).toEqual([])
	})
})

describe('整數的編號和算出來的數比', () => {
	const BOOLEAN = { type: 'boolean' }
	const rows = (key: string, initial: readonly string[]) => noun(key, { type: 'list', identity: 'id', fields: [field('id', ID)] }, { ...SYSTEM, initial: initial.map(id => ({ id })) })
	// `us` 一直只有一筆。
	const count: Json = { op: 'count', list: 'us', as: 'u' }
	const last = n('last')
	const SAME = cmp('eq', last, count)
	const cases: Readonly<Record<string, readonly [more: readonly SemanticOperation[], clash: unknown]>> = {
		直接比: [[], SAME],
		加減: [[], cmp('eq', last, cmp('sub', int(2), count))],
		公式: [[formulas(ID, ['size', count])], cmp('eq', last, { formula: 'size' })],
		'`if` 的一支': [[], cmp('eq', last, { op: 'if', condition: yes(n('did')), then: count, else: int(5) })],
		Predicate: [[rule('tmp:sizes', { expression: { predicates: { clash: { predicate: SAME } } } })], { predicate: 'clash' }],
		挑了之後才把筆數存起來: [[noun('size', ID, { ...SYSTEM, initial: '7' }), flag('measured'), ...does('measure', { size: count, measured: TRUE }, { when: yes(n('did')) })], all(yes(n('measured')), cmp('eq', last, n('size')))],
		決策表: [[formulas(BOOLEAN, ['gap', { op: 'if', condition: SAME, then: TRUE, else: FALSE }]), noun('clashing', BOOLEAN, { definedBy: { formula: 'gap' } }), rule('tmp:sorted', { decisionTable: { key: 'sorted', inputs: ['clashing'], outputs: [{ key: 'bad', type: BOOLEAN }], hitPolicy: 'first', rules: [{ key: 'on', when: { clashing: true }, then: { bad: true } }, { key: 'off', when: {}, then: { bad: false } }] } })], yes({ output: 'sorted.bad' })],
	}

	it.each(Object.entries(cases))('%s：編號剛好是 1 時相等，不能說一直不同', async (_, [more, clash]) => {
		const base = [noun('id', ID), noun('last', ID, { ...SYSTEM, initial: '9' }), rows('us', ['50']), flag('did'), ...more]
		const claims = { never: { kind: 'invariant', assert: not(clash) }, reach: { kind: 'reachability', assert: clash } }
		// 編號是參數給的，放進清單當識別值：找得到那一步。
		const given = await claimSpace(cleanup, [...base, rows('keys', []), ...does('order', { last: n('id'), did: TRUE, keys: { edit: { add: [{ record: { id: n('id') } }] } } }, { params: ['id'], when: not(yes(n('did'))) })], claims)
		expect(given.ask('never')).toMatch(/^fails .*order\(id=1\):done(?: |$)/u)
		expect(given.ask('reach')).toMatch(/^holds/u)
		// 用 `fresh` 挑的：照數字處理，還沒有查完；就是不能說成立。
		const picked = await claimSpace(cleanup, [...base, ...does('order', { last: n('id'), did: TRUE }, { when: not(yes(n('did'))), extra: { choices: [{ noun: 'id', fresh: true }] } })], claims)
		expect(picked.ask('never')).toMatch(/^(?:fails|undecided) /u)
		expect(picked.ask('reach')).toMatch(/^(?:holds|undecided)/u)
	})
})

/**
 * 編號由參數給、放進清單當識別值，所以剛好是 1（`us` 一直只有一筆）的那一步一定做得到。比的、存的是整筆 `record` 時，要走進欄位才看得到是哪兩個值在比。
 */
describe('整數的編號在整筆 `record` 裡和算出來的數、小數比', () => {
	const record = (...keys: readonly string[]) => ({ type: 'record', fields: keys.map(key => field(key, { type: 'integer' })) })
	const A = record('a')
	const count: Json = { op: 'count', list: 'us', as: 'u' }
	const FIRST = cmp('eq', { op: 'count', list: 'keys', as: 'k' }, int(0))
	const keep = { keys: { edit: { add: [{ record: { id: n('id') } }] } } }
	const base = [noun('id', ID), noun('us', { type: 'list', identity: 'id', fields: [field('id', TEXT)] }, { ...SYSTEM, initial: [{ id: 'a' }] }), noun('keys', { type: 'list', identity: 'id', fields: [field('id', ID)] }, { ...SYSTEM, initial: [] }), flag('h'), ...does('turn', { h: TRUE })]
	const order = (set: Json, when: Json = FIRST) => does('order', { ...set, ...keep }, { params: ['id'], when })
	const holder = (type: Json, initial: Json, set: Json) => [...base, noun('rec', type, { ...SYSTEM, initial }), ...order({ rec: set })]
	const inA = holder(A, { a: '-9' }, { record: { a: n('id') } })
	const last = [...base, noun('last', { type: 'integer' }, { ...SYSTEM, initial: '-9' }), ...order({ last: n('id') })]
	const same = (left: unknown, right: unknown) => cmp('eq', left, right)
	const at5 = noun('weight', { type: 'decimal', scale: 1 }, { ...SYSTEM, initial: '4.0' })
	const formula = (expression: Json) => formulas(A, ['f', { record: { a: expression } }])
	const inner = { formula: 'f', follow: ['a'] }
	const chosen = [...base, noun('last', { type: 'integer' }, { ...SYSTEM, initial: '-9' }), flag('did'), flag('measured'), noun('size', A, { ...SYSTEM, initial: { a: '-1' } }), ...order({ last: n('id'), did: TRUE }, all(FIRST, not(yes(n('did'))))), ...does('measure', { size: { op: 'if', condition: yes(n('h')), then: { record: { a: count } }, else: { record: { a: int(-2) } } }, measured: TRUE }, { when: all(yes(n('did')), yes(n('h'))) })]
	const rows = { type: 'list', identity: 'id', fields: [field('id', TEXT), field('r', A)] }

	const cases: Readonly<Record<string, readonly [operations: readonly SemanticOperation[], clash: unknown, id: number]>> = {
		和筆數比: [inA, same(n('rec'), { record: { a: count } }), 1],
		'寫在右邊': [inA, same({ record: { a: count } }, n('rec')), 1],
		和讀小數的比: [[...inA, at5, ...does('weigh', { weight: lit('decimal', '6.0') })], same(n('rec'), { record: { a: n('weight') } }), 4],
		條件裡比: [[...inA, flag('lit'), ...does('light', { lit: TRUE }, { when: same(n('rec'), { record: { a: count } }) })], yes(n('lit')), 1],
		'由 `if` 選出來的整筆存進去，之後讀欄位': [chosen, all(yes(n('measured')), same(n('last'), { noun: 'size', follow: ['a'] })), 1],
		巢狀: [holder({ type: 'record', fields: [field('o', A)] }, { o: { a: '-9' } }, { record: { o: { record: { a: n('id') } } } }), same(n('rec'), { record: { o: { record: { a: count } } } }), 1],
		兩個欄位: [holder(record('a', 'b'), { a: '-9', b: '5' }, { record: { a: n('id'), b: int(5) } }), same(n('rec'), { record: { a: count, b: int(5) } }), 1],
		清單的一欄: [[...base, noun('ls', rows, { ...SYSTEM, initial: [{ id: 'a', r: { a: '-9' } }] }), ...order({ ls: { edit: { change: { set: { r: { record: { a: n('id') } } } } } } })], { op: 'exists', list: 'ls', as: 'x', holds: same({ field: 'r', of: 'x' }, { record: { a: count } }) }, 1],
		從公式算出來的整筆讀一個欄位: [[...last, formula(count)], same(n('last'), inner), 1],
		'從公式算出來的整筆讀一個欄位，是算出來的固定的數': [[...last, formula(cmp('add', int(2000), int(3000)))], same(n('last'), inner), 5000],
	}
	it.each(Object.entries(cases))('%s：不能說一直不同', async (_, [operations, clash, id]) => {
		const space = await at(operations, { never: { kind: 'invariant', assert: not(clash) }, reach: { kind: 'reachability', assert: clash } })
		expect(space.ask('never')).toMatch(new RegExp(`^fails .*order\\(id=${id}\\):done(?: |$)`, 'u'))
		expect(space.ask('reach')).toMatch(/^holds/u)
	})

	it('只試了幾個的參數算過之後、由 `if` 選出來的整筆存進去：和直接存一樣，不能說成立', async () => {
		const tripled = cmp('mul', n('p'), int(3))
		const choose = (then: Json, other: Json) => ({ op: 'if', condition: yes(n('h')), then, else: other })
		const turn = [noun('p', { type: 'integer' }), flag('h'), ...does('turn', { h: TRUE })]
		const inside = await at([...turn, noun('rec', A, { ...SYSTEM, initial: { a: '0' } }), ...does('put', { rec: choose({ record: { a: tripled } }, { record: { a: int(0) } }) }, { params: ['p'] })], { c: { kind: 'invariant', assert: not(same({ noun: 'rec', follow: ['a'] }, int(3000))) } })
		expect(inside.ask('c')).toMatch(/^(?:fails|undecided) /u)
		const straight = await at([...turn, noun('v', { type: 'integer' }, { ...SYSTEM, initial: '0' }), ...does('put', { v: choose(tripled, int(0)) }, { params: ['p'] })], { c: { kind: 'invariant', assert: not(same(n('v'), int(3000))) } })
		expect(straight.ask('c')).toMatch(/^(?:fails|undecided) /u)
	})
})
