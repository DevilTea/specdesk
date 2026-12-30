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
