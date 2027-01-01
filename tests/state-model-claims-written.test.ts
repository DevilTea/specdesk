import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, claimSpace, does, FALSE, flag, n, not, NUMBER, number, plus, SYSTEM, TRUE } from './support/state-claim'
import { cmp, field, int, type Json, lit, noun, rule, TEXT, yes } from './support/state-model'

// 同一題換一種寫法，答案要一樣：直接寫、放進公式、`definedBy`、Predicate、決策表的格子或輸出（17 §1.1、§5.1）。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

type Written = readonly [json: Json, more: readonly SemanticOperation[]]
const formula = (type: Json, expression: unknown, key = 'made') => rule(`tmp:${key}`, { expression: { formulas: { [key]: { type, expression } } } })
const predicate = (holds: Json, key = 'small') => rule(`tmp:${key}`, { expression: { predicates: { [key]: { predicate: holds } } } })
const table = (input: string, on: Json, off: Json = {}, type = 'boolean', then: readonly unknown[] = [true, false]) => rule('tmp:sorted', { decisionTable: { key: 'sorted', inputs: [input], outputs: [{ key: 'o', type: { type } }], hitPolicy: 'first', rules: [{ key: 'on', when: on, then: { o: then[0] } }, { key: 'off', when: off, then: { o: then[1] } }] } })

/** 「`value` 和 `limit` 比」的每一種寫法。`given` 是讀到這次給的值，不能放進名詞的 `definedBy`。 */
const numberWays = (value: Json, op: string, limit: number, given = false): Readonly<Record<string, Written>> => {
	const holds = (left: Json) => cmp(op, left, int(limit))
	const made = formula(NUMBER, value)
	return {
		直接寫: [holds(value), []],
		加零: [holds(cmp('add', value, int(0))), []],
		'包在 if 裡': [cmp('eq', { op: 'if', condition: holds(value), then: int(1), else: int(0) }, int(1)), []],
		公式: [holds({ formula: 'made' }), [made]],
		'公式讀公式再加零': [holds({ formula: 'twice' }), [made, formula(NUMBER, cmp('add', { formula: 'made' }, int(0)), 'twice')]],
		Predicate: [{ predicate: 'small' }, [predicate(holds(value))]],
		'Predicate 讀公式': [{ predicate: 'small' }, [made, predicate(holds({ formula: 'made' }))]],
		'決策表的格子讀公式': [yes({ output: 'sorted.o' }), [made, table('made', { made: { [op]: String(limit) } })]],
		'決策表的格子讀 Predicate': [yes({ output: 'sorted.o' }), [predicate(holds(value)), table('small', { small: true })]],
		'比決策表輸出的數字': [cmp('gt', { output: 'sorted.o' }, int(4)), [made, table('made', { made: { [op]: String(limit) } }, {}, 'integer', ['7', '2'])]],
		...(given ? {} : {
			'definedBy 公式': [holds(n('total')), [made, noun('total', NUMBER, { definedBy: { formula: 'made' } })]],
			'definedBy Predicate': [yes(n('fine')), [predicate(holds(value)), noun('fine', { type: 'boolean' }, { definedBy: { predicate: 'small' } })]],
			'definedBy 決策表的輸出': [yes(n('fine')), [made, table('made', { made: { [op]: String(limit) } }), noun('fine', { type: 'boolean' }, { definedBy: { output: 'sorted.o' } })]],
			'決策表的格子讀 definedBy': [yes({ output: 'sorted.o' }), [made, noun('total', NUMBER, { definedBy: { formula: 'made' } }), table('total', { total: { [op]: String(limit) } })]],
		} as Readonly<Record<string, Written>>),
	}
}

const LOG = noun('log', { type: 'list', fields: [field('x', NUMBER)] }, { initial: [], ...SYSTEM })
const add = (when?: Json) => does('add', { log: { edit: { add: [{ record: { x: int(2) } }] } } }, when ? { when } : {})
const COUNT: Json = { op: 'count', list: 'log', as: 'r' }
const SUM: Json = { op: 'sum', list: 'log', as: 'r', of: { field: 'x', of: 'r' } }
const times = (step: string, count: number) => Array.from({ length: count }, () => step).join(' ')

/** 每一種寫法各問一次；只留和 `answer` 不同的。 */
const differing = async (ways: Readonly<Record<string, Written>>, spec: (holds: Json) => readonly [operations: readonly SemanticOperation[], claim: Json], answer: string) => {
	const found: Record<string, string> = {}
	for (const [way, [json, more]] of Object.entries(ways)) {
		const [operations, claim] = spec(json)
		const own = (await claimSpace(cleanup, [...more, ...operations], { c: claim })).ask()
		if (own !== answer) found[way] = own
	}
	return found
}
const always = (assert: Json): Json => ({ kind: 'invariant', assert })

describe('同一題的每一種寫法', () => {
	it('主張拿筆數、加總去比：要第 6 筆才錯', async () => {
		expect(await differing(numberWays(COUNT, 'lte', 5), holds => [[LOG, ...add()], always(holds)], `fails ${times('add:done', 6)}`)).toEqual({})
		expect(await differing(numberWays(SUM, 'lte', 7), holds => [[LOG, ...add()], always(holds)], `fails ${times('add:done', 4)}`)).toEqual({})
	})

	it('主張拿筆數去比：真的成立', async () => {
		expect(await differing(numberWays(COUNT, 'lte', 3), holds => [[LOG, ...add(cmp('lt', COUNT, int(3)))], always(holds)], 'holds')).toEqual({})
	})

	it('主張拿會變的整數去比', async () => {
		expect(await differing(numberWays(n('a'), 'lte', 5), holds => [[number('a', 0), ...does('inc', { a: plus('a', 1) })], always(holds)], `fails ${times('inc:done', 6)}`)).toEqual({})
		expect(await differing(numberWays(n('a'), 'lte', 5), holds => [[number('a', 0), ...does('inc', { a: plus('a', 1) }, { when: cmp('lt', n('a'), int(5)) })], always(holds)], 'holds')).toEqual({})
	})

	it('條件拿參數去比：要試到剛好超過的那一個', async () => {
		expect(await differing(numberWays(n('q'), 'gt', 70, true), when => [[flag('on'), noun('q', NUMBER), ...does('go', { on: TRUE }, { params: ['q'], when })], always(not(yes(n('on'))))], 'fails go(q=71):done')).toEqual({})
	})

	it('條件拿存下來的、只試了幾個值的去比', async () => {
		expect(await differing(numberWays(n('k'), 'gt', 70), when => [[flag('on'), noun('k', NUMBER, { outside: 'fixed', ...SYSTEM }), ...does('go', { on: TRUE }, { when })], always(not(yes(n('on'))))], 'fails go:done')).toEqual({})
	})

	it('每個比較各自看過、合起來沒有試到的，一樣不說成立', async () => {
		const far = all(cmp('gt', n('a'), int(50)), cmp('gt', n('b'), plus(cmp('mul', n('a'), n('a')), 10)), cmp('lt', n('b'), plus(cmp('mul', n('a'), n('a')), 12)), cmp('gt', n('b'), int(90)))
		const ways: Readonly<Record<string, Written>> = {
			直接寫: [far, []],
			Predicate: [{ predicate: 'small' }, [predicate(far)]],
			'definedBy Predicate': [yes(n('fine')), [predicate(far), noun('fine', { type: 'boolean' }, { definedBy: { predicate: 'small' } })]],
		}
		expect(await differing(ways, when => [[flag('on'), ...['a', 'b'].map(key => noun(key, NUMBER, { outside: 'fixed', ...SYSTEM })), ...does('go', { on: TRUE }, { when })], always(not(yes(n('on'))))], 'undecided threshold_not_reached(go done)')).toEqual({})
	})

	it('每次加多少寫在別的地方：看得出加多少，才看得出放得下', async () => {
		const one = formula(NUMBER, int(1))
		const ways: Readonly<Record<string, Written>> = {
			直接寫: [int(1), []],
			公式: [{ formula: 'made' }, [one]],
			'definedBy 公式': [n('by'), [one, noun('by', NUMBER, { definedBy: { formula: 'made' } })]],
			決策表的輸出: [{ output: 'sorted.o' }, [flag('g'), table('g', { g: true }, { g: false }, 'integer', ['1', '1'])]],
		}
		// `m` 一直減、會被擋；`a` 剛好是 3 的時候放得下，看得到相等。
		const moving = cmp('neq', n('m'), plus('z', 1))
		expect(await differing(ways, step => [[number('a', 2), number('m', 0), number('z', 0), ...does('zed', { z: plus('z', 1) }), ...does('inc', { a: cmp('add', n('a'), step), m: plus('m', -1) }, { when: all(cmp('lt', n('a'), int(3)), moving) }), ...does('down', { m: plus('m', -1) }, { when: moving })], always(cmp('lte', n('a'), int(3)))], 'holds')).toEqual({})
	})

	it('兩個文字名詞比一不一樣', async () => {
		const same = cmp('eq', n('s'), n('v'))
		const ways: Readonly<Record<string, Written>> = {
			直接寫: [same, []],
			公式: [cmp('eq', { formula: 'made' }, n('v')), [formula(TEXT, n('s'))]],
			'definedBy 公式': [cmp('eq', n('v'), n('copy')), [formula(TEXT, n('s')), noun('copy', TEXT, { definedBy: { formula: 'made' } })]],
			Predicate: [{ predicate: 'small' }, [predicate(same)]],
			'definedBy Predicate': [yes(n('fine')), [predicate(same), noun('fine', { type: 'boolean' }, { definedBy: { predicate: 'small' } })]],
			決策表: [yes({ output: 'sorted.o' }), [predicate(same), table('small', { small: true })]],
		}
		// `note` 傳進來的名字還沒有當過識別值；`pick` 再用一般的挑法挑同一個。只能先 `note`，而且不能傳寫出來的 B。
		const spec = [noun('t', TEXT), noun('rid', TEXT), flag('noted'), ...['s', 'v'].map((key, at) => noun(key, TEXT, { ...SYSTEM, initial: 'AB'[at]! })), ...does('note', { s: n('t'), noted: TRUE }, { params: ['t'], when: cmp('neq', n('t'), lit('text', 'B')) }), ...does('pick', { v: n('rid') }, { when: yes(n('noted')), extra: { choices: [{ noun: 'rid' }] } })]
		for (const [json, more] of Object.values(ways)) expect((await claimSpace(cleanup, [...spec, ...more], { c: always(not(json)) })).ask()).toMatch(/^fails note\(t=(\S+)\):done pick\(rid=\1\):done$/u)
	})
})

describe('決策表的輸出是數字', () => {
	const LEVEL = rule('tmp:level', { decisionTable: { key: 'level', inputs: ['g'], outputs: [{ key: 'most', type: NUMBER }], hitPolicy: 'unique', rules: [{ key: 'on', when: { g: true }, then: { most: '3' } }, { key: 'off', when: { g: false }, then: { most: '40' } }] } })
	const inline = { op: 'if', condition: yes(n('g')), then: int(3), else: int(40) }
	const ways: Readonly<Record<string, Written>> = {
		'寫成 if': [inline, []],
		輸出: [{ output: 'level.most' }, [LEVEL]],
		'definedBy 輸出': [n('most'), [LEVEL, noun('most', NUMBER, { definedBy: { output: 'level.most' } })]],
	}

	it('和參數比：要試到輸出寫的那個數', async () => {
		for (const [, [json, more]] of Object.entries(ways)) expect((await claimSpace(cleanup, [flag('g'), flag('on'), noun('q', NUMBER), ...more, ...does('go', { on: TRUE }, { params: ['q'], when: cmp('gt', n('q'), json) })], { c: always(not(yes(n('on')))) })).ask()).toBe('fails go(q=41):done')
	})

	it('和會變的整數比：被擋的那一步順便改了表的輸入，會翻面', async () => {
		// `jump` 做完 `a` 是 4、上限變成 3；`a` 自己不會超過 40。
		for (const [, [json, more]] of Object.entries(ways)) expect((await claimSpace(cleanup, [flag('g'), number('a', 0), LOG, ...more, ...does('inc', { a: plus('a', 1) }, { when: cmp('lt', n('a'), int(4)) }), ...does('jump', { g: TRUE, log: { edit: { add: [1, 2, 3].map(x => ({ record: { x: int(x) } })) } } }, { when: cmp('gte', COUNT, int(1)) }), ...does('note', { log: { edit: { add: [{ record: { x: int(1) } }] } } })], { c: always(cmp('lte', n('a'), json)) })).ask()).toMatch(/^fails /u)
	})

	it('條件照輸出擋掉的，要說成立', async () => {
		for (const [, [json, more]] of Object.entries(ways)) expect((await claimSpace(cleanup, [flag('g'), noun('q', NUMBER), number('a', 0), ...more, ...does('go', { a: n('q') }, { params: ['q'], when: cmp('lte', n('q'), json) })], { c: always(cmp('lte', n('a'), int(40))) })).ask()).toBe('holds')
	})

	it('存進會變的整數', async () => {
		for (const [, [json, more]] of Object.entries(ways)) expect((await claimSpace(cleanup, [flag('g'), flag('on'), number('a', 0), ...more, ...does('raise', { a: cmp('add', n('a'), json) }), ...does('go', { on: TRUE }, { when: cmp('gte', n('a'), int(80)) })], { c: always(not(yes(n('on')))) })).ask()).toBe('fails raise:done raise:done go:done')
	})
})

describe('求不出來的指到那個運算（17 §5.6）', () => {
	it('拿沒有的值去比', async () => {
		const spec = [noun('last', { type: 'text', optional: true }, { ...SYSTEM, initial: null }), flag('g'), ...does('go', { g: FALSE })]
		const space = await claimSpace(cleanup, spec, { c: always(cmp('neq', n('last'), lit('text', 'A'))), second: always({ op: 'all', args: [not(yes(n('g'))), cmp('neq', n('last'), lit('text', 'A'))] }) })
		expect(space.ask('c')).toBe('undecided value_unknown(assert#0)')
		expect(space.ask('second')).toBe('undecided value_unknown(assert#1)')
	})
})

describe('一串公式或 Predicate 各讀前一個兩次（展開後每一層多一倍）', () => {
	const last = (count: number) => ({ formula: `f${count - 1}` })
	const chain = (count: number, make: (before: unknown, index: number) => Json) => [
		...Array.from({ length: count }, (_, index) => number(`x${index}`, 0)),
		rule('tmp:chain', { expression: { formulas: Object.fromEntries(Array.from({ length: count }, (_, index) => [`f${index}`, { type: NUMBER, expression: index === 0 ? n('x0') : make({ formula: `f${index - 1}` }, index) }])) } }),
	]
	/** 每一個的條件看的名詞都不同。 */
	const own = (before: unknown, index: number): Json => ({ op: 'if', condition: cmp('gt', n(`x${index}`), int(index)), then: plus(before, 1), else: before })
	const most = (before: unknown): Json => cmp('max', before, plus(before, 1))
	const inc = does('inc', { x0: plus('x0', 1) })
	const ask = async (operations: readonly SemanticOperation[], assert: Json) => {
		const space = await claimSpace(cleanup, operations, { c: always(assert) })
		// 用完時間是沒有查完，原因是 `budget`。
		return space.ask('c', { maxTime: 10_000 })
	}

	it('30 個公式：答案和 4 個時相同，沒有用完時間', async () => {
		for (const count of [4, 30]) {
			expect(await ask([...chain(count, own), number('total', 0), ...does('go', { total: last(count) })], cmp('gte', n('total'), int(0)))).toBe('holds')
			expect(await ask([...chain(count, own), ...inc, flag('lamp'), noun('q', NUMBER), ...does('go', { lamp: TRUE }, { params: ['q'], when: cmp('gt', n('q'), last(count)) })], not(yes(n('lamp'))))).toContain('fails go(q=1):done')
			expect(await ask([...chain(count, most), ...inc], cmp('lte', last(count), int(count)))).toBe('fails inc:done inc:done')
		}
	})

	it('30 個 Predicate：答案和 4 個時相同，沒有用完時間', async () => {
		for (const count of [4, 30]) {
			const predicates = rule('tmp:chain', { expression: { predicates: Object.fromEntries(Array.from({ length: count }, (_, index) => [`p${index}`, { predicate: index === 0 ? cmp('gt', n('q'), int(2)) : all({ predicate: `p${index - 1}` }, { op: 'any', args: [{ predicate: `p${index - 1}` }, cmp('gt', n(`x${index}`), int(0))] }) }])) } })
			const xs = Array.from({ length: count }, (_, index) => number(`x${index}`, 0))
			expect(await ask([...xs, noun('q', NUMBER), predicates, flag('lamp'), ...does('go', { lamp: TRUE }, { params: ['q'], when: { predicate: `p${count - 1}` } })], not(yes(n('lamp'))))).toBe('fails go(q=3):done')
			expect(await ask([...xs, noun('q', NUMBER), flag('kept'), predicates, ...does('go', { kept: { op: 'if', condition: { predicate: `p${count - 1}` }, then: TRUE, else: n('kept') } }, { params: ['q'] })], not(yes(n('kept'))))).toBe('fails go(q=3):done')
		}
	})
})
