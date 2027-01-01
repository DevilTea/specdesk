import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, any, claimSpace, does, flag, happens, n, not, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, failure, field, int, type Json, lamp, lit, noun, operation, outcome, rule, TEXT, yes } from './support/state-model'

// 有樣式、有長度的文字（17 §1.1、§5.1〔共識：D564 (4)(5)、D579〕；計畫 §3.3）。答案照 17 章手推。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const at = (operations: readonly SemanticOperation[], claims: Json) => claimSpace(cleanup, operations, claims)

const like = (pattern: string, extra: Json = {}): Json => ({ type: 'text', pattern, ...extra })
const short = (maxLength: number): Json => ({ type: 'text', maxLength })
const UUID = like('[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}')
/** 算不出有幾個值（`state-model-fresh.test.ts` 用的同一個）。 */
const COMPLEX = like('[0-9]*1[0-9]{30}|1', { maxLength: 10_000 })
const FOUR = like('[0-9]{4}')
const text = (value: string) => lit('text', value)
const same = (left: string, right: string) => cmp('eq', n(left), n(right))
const is = (key: string, value: string) => cmp('eq', n(key), text(value))
const always = (assert: Json, extra: Json = {}): Json => ({ kind: 'invariant', assert, ...extra })
const reach = (assert: Json, extra: Json = {}): Json => ({ kind: 'reachability', assert, ...extra })
const fresh = (...keys: readonly string[]): Json => ({ choices: keys.map(key => ({ noun: key, fresh: true })) })
const count = (list: string): Json => ({ op: 'count', list, as: 'r' })
const kept = (key: string, type: Json, initial: unknown = null) => noun(key, initial === null ? { ...type, optional: true } : type, { ...SYSTEM, initial })
const listed = (key: string, type: Json, extra: Json = {}) => noun(key, { type: 'list', identity: 'id', fields: [field('id', type)] }, { ...SYSTEM, initial: [], ...extra })
const add = (list: string, value: string): Json => ({ [list]: { edit: { add: [{ record: { id: n(value) } }] } } })
const inside = (list: string, value: Json): Json => ({ op: 'exists', list, as: 'r', holds: cmp('eq', { field: 'id', of: 'r' }, value) })

describe('有幾個值（17 §1.1）', () => {
	const book = (type: Json, most: number) => [noun('code', type), listed('used', { noun: 'tmp:code' }), ...does('book', add('used', 'code'), { when: cmp('lt', count('used'), int(most)), extra: fresh('code') })]

	it.each<readonly [string, Json, number]>([
		['樣式只有 3 個值', like('[A-C]'), 3],
		['樣式一直加長，被 `maxLength` 截斷', like('a+', { maxLength: 3 }), 3],
		['同一個字有好幾種比對法', like('a|b|[ab]|c'), 3],
	])('%s：挑完就挑不到', async (_, type, size) => {
		const claims = { c: always(cmp('lte', count('used'), int(size))) }
		const enough = await at(book(type, size), claims)
		expect([enough.ask(), enough.limits()]).toEqual(['holds', []])
		expect((await at(book(type, size + 1), claims)).ask()).toBe('undecided choice_impossible(book done code)')
	})

	it('9 個值：說得出第 10 次挑不到；沒有全部用過時說不出走得到', async () => {
		const space = await at(book(like('[A-C][1-3]'), 10), { c: reach(cmp('eq', count('used'), int(10))) })
		expect(space.ask()).toMatch(/^undecided /u)
	})

	it.each<readonly [string, Json, readonly string[]]>([
		['UUID 的樣式', UUID, ['treated_as_endless code']],
		['只寫 `maxLength: 36`', short(36), ['treated_as_endless code']],
		['樣式可以一直加長', like('[a-z]+'), []],
	])('%s：用不完', async (_, type, limits) => {
		const space = await at(book(type, 2), { c: always(cmp('lte', count('used'), int(2))), two: reach(cmp('eq', count('used'), int(2))), three: reach(cmp('eq', count('used'), int(3))), one: always(cmp('lte', count('used'), int(1))) })
		expect([space.ask('c'), space.limits('c')]).toEqual(['holds', limits])
		expect(space.ask('two')).toMatch(/^holds /u)
		// 當成用不完只會讓路更多，走不到照樣是確定的。
		expect(space.ask('three')).toBe('fails')
		expect(space.ask('one')).toMatch(/^fails /u)
	})

	it('UUID 指出主體時也列', async () => {
		const space = await at([noun('acc', UUID), lamp('car', { per: { nounId: 'tmp:acc' } }), noun('hits', { type: 'integer' }, { per: { nounId: 'tmp:acc' }, initial: '0' }), ...does('hit', { hits: int(1) }, { params: ['acc'] })], { c: always(cmp('lte', n('hits'), int(1))) })
		expect([space.ask(), space.limits()]).toEqual(['holds', expect.arrayContaining(['treated_as_endless acc'])])
	})
})

describe('算不出有幾個值：和主張有關的地方用到，整條沒有查完（D564 (4)）', () => {
	const START = [flag('hit'), ...does('go', { hit: TRUE })]
	const hit = yes(n('hit'))
	const cases: Readonly<Record<string, readonly [readonly SemanticOperation[], where: string, claim?: Json]>> = {
		'`fresh` 挑它': [[noun('p', COMPLEX), flag('hit'), ...does('go', { hit: TRUE }, { extra: fresh('p') })], 'p'],
		'不是 `fresh` 的挑值': [[noun('p', COMPLEX), flag('hit'), ...does('go', { hit: TRUE }, { extra: { choices: [{ noun: 'p' }] } })], 'p'],
		'指出主體': [[noun('p', COMPLEX), flag('hit', false, { per: { nounId: 'tmp:p' } }), ...does('go', { hit: TRUE }, { params: ['p'] })], 'p'],
		'一般的參數': [[noun('p', COMPLEX), flag('hit'), ...does('go', { hit: TRUE }, { params: ['p'], when: not(is('p', '1')) })], 'p'],
		'存下來的名詞': [[kept('last', COMPLEX, '1'), flag('hit'), ...does('go', { hit: TRUE }, { when: is('last', '1') })], 'last'],
		'清單的欄位': [[listed('ls', COMPLEX), flag('hit'), ...does('go', { hit: TRUE }, { when: cmp('eq', count('ls'), int(0)) })], 'ls.id'],
		'`for`': [[noun('q', COMPLEX), ...START], 'q', { for: ['q'] }],
	}
	it.each(Object.entries(cases))('%s', async (_, [spec, where, extra = {}]) => {
		const q = extra.for ? not(is('q', '1')) : hit
		const space = await at(spec, { never: always(not(all(hit, q)), extra), some: reach(all(hit, q), extra) })
		for (const key of ['never', 'some']) expect(space.ask(key)).toBe(`undecided fresh_not_exhausted(${where} uncounted)`)
	})

	it('沒有地方讀的參數不算', async () => {
		const space = await at([noun('p', COMPLEX), flag('hit'), ...does('go', { hit: TRUE }, { params: ['p'] })], { never: always(not(hit)), some: reach(hit) })
		expect(space.ask('never')).toMatch(/^fails /u)
		expect(space.ask('some')).toMatch(/^holds /u)
	})
})

describe('不合型別（17 §5.4）', () => {
	it.each<readonly [string, Json, Json]>([['不合樣式', TEXT, like('[a-z]+')], ['超過長度', short(5), short(4)], ['只有幾個放得進去', like('[A-D]'), like('[A-C]')]])('%s：存進去不合', async (_, from, to) => {
		const space = await at([noun('p', from), kept('last', to), ...does('put', { last: n('p') }, { params: ['p'] })], { d: always({ op: 'isPresent', args: [n('last')] }) })
		expect(space.ask('d')).toMatch(/^fails/u)
		const used = await at([noun('p', from), kept('last', to), ...does('put', { last: n('p') }, { params: ['p'] })], { c: always(any(not({ op: 'isPresent', args: [n('last')] }), cmp('eq', n('last'), n('last')))) })
		expect(used.ask()).toBe('undecided value_out_of_type(put done last)')
		expect(used.answer().outOfRange?.length).toBe(1)
	})

	it('放得進去的那幾個照樣存得進去，只有其中一種放得進的也試得到', async () => {
		const space = await at([noun('p', like('[a-m]+')), kept('last', like('[g-z]+')), ...does('put', { last: n('p') }, { params: ['p'] })], { c: reach({ op: 'isPresent', args: [n('last')] }) })
		expect(space.ask()).toMatch(/^holds /u)
		expect(space.answer().outOfRange?.length).toBe(1)
	})
})

describe('寫法不同的兩個文字比相等（D564 (5)）', () => {
	const DIGITS = like('\\d{4}')
	const spec = (left: Json, right: Json, equal: Json = same('last', 'p')) => [noun('p', left), noun('last', right, { ...SYSTEM, outside: 'fixed' }), flag('hit'), ...does('go', { hit: TRUE }, { params: ['p'], when: equal })]
	const claims = { never: always(not(yes(n('hit')))), some: reach(yes(n('hit'))) }

	it.each<readonly [string, Json, Json]>([['有沒有樣式', like('[A-Z]{3}'), TEXT], ['`\\d` 和 `[0-9]`', DIGITS, FOUR], ['長度', short(40), short(50)]])('%s不同：不知道', async (_, left, right) => {
		const space = await at(spec(left, right), claims)
		for (const key of ['never', 'some']) expect(space.ask(key)).toMatch(/^undecided value_unknown\(go p last text_types_differ\)/u)
	})

	it.each<readonly [string, Json]>([['樣式', DIGITS], ['長度', short(40)], ['UUID', UUID], ['一直加長', like('[a-z]+')]])('%s完全相同：照一般的名字', async (_, type) => {
		const space = await at(spec(type, type), claims)
		expect(space.ask('never')).toMatch(/^fails /u)
		expect(space.ask('some')).toMatch(/^holds /u)
	})

	it('拿參數去清單裡找一筆', async () => {
		const find = (type: Json) => at([noun('p', type), noun('q', DIGITS), listed('orders', DIGITS), flag('hit'), ...does('open', add('orders', 'q'), { params: ['q'], when: cmp('eq', count('orders'), int(0)) }), ...does('go', { hit: TRUE }, { params: ['p'], when: inside('orders', n('p')) })], claims)
		for (const key of ['never', 'some']) expect((await find(FOUR)).ask(key)).toBe('undecided value_unknown(go p orders.id text_types_differ)')
		expect((await find(DIGITS)).ask('never')).toMatch(/^fails /u)
	})

	it('`if` 的兩支寫法不同，再和別的文字比：不看走到哪一支', async () => {
		const pick = { op: 'if', condition: TRUE_IF, then: n('last'), else: n('memo') }
		const space = (memo: Json) => at([noun('memo', memo, { ...SYSTEM, outside: 'fixed' }), flag('h'), ...spec(FOUR, FOUR, cmp('eq', pick, n('p')))], claims)
		expect((await space(TEXT)).ask('never')).toMatch(/^undecided value_unknown\(go memo p text_types_differ\)/u)
		expect((await space(FOUR)).ask('never')).toMatch(/^fails /u)
	})

	it('集合裡的一項', async () => {
		const tags = noun('tags', { type: 'set', of: DIGITS }, { ...SYSTEM, initial: [] })
		const space = await at([noun('p', FOUR), tags, flag('hit'), ...does('go', { hit: TRUE }, { params: ['p'], when: not(cmp('contains', n('tags'), n('p'))) })], claims)
		expect(space.ask('never')).toMatch(/^undecided .*text_types_differ/u)
	})

	it('`happens` 的 `with`', async () => {
		const space = await at([noun('p', FOUR), noun('q', DIGITS), flag('hit'), ...does('go', { hit: TRUE }, { params: ['p'] })], { c: always(not(happens('go', 'done', { p: n('q') })), { for: ['q'] }) })
		expect(space.ask()).toBe('undecided value_unknown(p q text_types_differ assert)')
	})
})
const TRUE_IF = yes(n('h'))

describe('和寫死的值比', () => {
	it.each<readonly [string, Json, string, string]>([['列得完', like('[A-C]'), 'B', 'D'], ['列不完', FOUR, '7777', '77777'], ['UUID', UUID, '01234567-89ab-7cde-8f01-23456789abcd', 'zz'], ['長度', short(40), 'hello', 'x'.repeat(41)], ['一直加長', like('[a-z]+'), 'hello', 'Hello']])('%s：合的照一般比，不合的一定不相等', async (_, type, fits, wrong) => {
		const space = await at([noun('p', type), flag('hit'), flag('bad'), ...does('go', { hit: TRUE }, { params: ['p'], when: is('p', fits) }), ...does('no', { bad: TRUE }, { params: ['p'], when: is('p', wrong) })], { never: always(not(yes(n('hit')))), bad: always(not(yes(n('bad')))), none: reach(yes(n('bad'))) })
		expect(space.ask('never')).toMatch(/^fails /u)
		expect(space.ask('bad')).toBe('holds')
	})
})

describe('值有限、列不完：規格裡任何地方寫得出來、放得進去的都要試', () => {
	const START = '0000'
	const put = (key: string, type: Json) => [noun('p', type), noun(key, type, { ...SYSTEM, initial: START }), ...does('put', { [key]: n('p') }, { params: ['p'] })]

	it('沒有全部試的參數：帶「只試了幾個值」', async () => {
		const space = await at(put('last', FOUR), { c: always(not(is('last', 'zz'))), d: reach(is('last', 'zz')) })
		expect([space.ask('c'), space.limits('c')]).toEqual(['holds', ['values put.p']])
		expect(space.ask('d')).toMatch(/^undecided /u)
	})

	it('寫出來的剛好是最先試的那幾個：再往後找沒有寫出來的', async () => {
		const first = Array.from({ length: 12 }, (_, index) => String(index).padStart(4, '0'))
		const space = await at(put('last', FOUR), { c: always(any(...first.map(value => is('last', value)))) })
		expect(space.ask()).toMatch(/^fails /u)
	})

	it('好幾個互不相同的值', async () => {
		const keys = ['a', 'b', 'c']
		const space = await at([noun('p', FOUR), ...keys.flatMap(key => [noun(key, FOUR, { ...SYSTEM, initial: START }), ...does(`put${key}`, { [key]: n('p') }, { params: ['p'] })])], { c: always(any(same('a', 'b'), same('b', 'c'), same('a', 'c'), ...keys.map(key => is(key, START)))) })
		expect(space.ask()).toMatch(/^fails /u)
	})

	const literal = text('4321')
	const ways: Readonly<Record<string, readonly [readonly SemanticOperation[], Json]>> = {
		直接寫: [[], literal],
		公式: [[rule('tmp:own', { expression: { formulas: { d: { type: FOUR, expression: literal } } } })], { formula: 'd' }],
		definedBy: [[rule('tmp:own', { expression: { formulas: { d: { type: FOUR, expression: literal } } } }), noun('dn', FOUR, { definedBy: { formula: 'd' } })], n('dn')],
		起始值: [[noun('own', FOUR, { ...SYSTEM, initial: '4321' })], n('own')],
	}
	it.each(Object.entries(ways))('%s', async (_, [extra, value]) => {
		const space = await at([...put('last', FOUR), ...extra], { c: always(not(cmp('eq', n('last'), value))) })
		expect(space.ask()).toMatch(/^fails /u)
	})

	it('起始清單裡的', async () => {
		const space = await at([...put('last', FOUR), listed('ls', FOUR, { initial: [{ id: '4321' }, { id: '8765' }] })], { c: always(not(all(inside('ls', n('last')), not(is('last', '8765'))))) })
		expect(space.ask()).toMatch(/^fails /u)
	})

	it('決策表的一整列：放進格子裡比的', async () => {
		const sorted = rule('tmp:sorted', { decisionTable: { key: 'sorted', inputs: ['last', 'h'], outputs: [{ key: 'o', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'on', when: { last: '4321', h: true }, then: { o: true } }, { key: 'off', then: { o: false } }] } })
		const space = await at([...put('last', FOUR), flag('h'), ...does('turn', { h: TRUE }), sorted], { c: always(not(yes({ output: 'sorted.o' }))) })
		expect(space.ask()).toMatch(/^fails /u)
	})

	it('別的寫法的小樣式的每一個值：存進同一個地方再比', async () => {
		const TWO = like('(43|87)21')
		const space = await at([...put('last', FOUR), noun('s', TWO), noun('other', FOUR, { ...SYSTEM, initial: START }), ...does('copy', { other: n('s') }, { params: ['s'] })], { c: always(any(not(same('last', 'other')), is('other', START))), d: reach(all(is('other', '8721'), is('last', '4321'))) })
		expect(space.ask('c')).toMatch(/^fails /u)
		expect(space.ask('d')).toMatch(/^holds /u)
	})

	it('幾種寫法都放得下的，和只有其中一種放得下的：存進沒有樣式的地方再比', async () => {
		const [LOW, HIGH] = [like('[0-5]{4}'), like('[3-9]{4}')]
		const keep = (key: string, by: string) => [noun(key, TEXT, { ...SYSTEM, initial: START }), ...does(`keep${key}`, { [key]: n(by) }, { params: [by] })]
		const spec = [noun('low', LOW), noun('high', HIGH), ...keep('a', 'low'), ...keep('b', 'high')]
		const space = await at(spec, { both: always(any(not(same('a', 'b')), is('a', START))), apart: always(any(same('a', 'b'), is('a', START), is('b', START))), many: always(not(all(same('a', 'b'), not(is('a', START))))) })
		for (const key of ['both', 'apart', 'many']) expect(space.ask(key), key).toMatch(/^fails /u)
	})

	it('一種用不完、一種列不完：重疊的那一塊也試，列成限定', async () => {
		const space = await at([noun('p', TEXT), noun('last', FOUR, { ...SYSTEM, initial: START }), ...does('put', { last: n('p') }, { params: ['p'] })], { c: reach(not(is('last', START))), d: reach(is('last', '12345')) })
		expect(space.ask('c')).toMatch(/^holds /u)
		expect(space.limits('c')).toEqual(['values put.p'])
		expect(space.ask('d')).toMatch(/^undecided /u)
	})
})

/** 寫死的文字集合（#420 審查）：裡面的每一個字都要試。 */
describe('寫死的集合裡的字', () => {
	const set = (...values: readonly string[]): Json => ({ literal: { type: 'set', of: 'text', values } })
	const among = (key: string, values: readonly string[] = ['0000', '4321']) => cmp('contains', set(...values), n(key))
	const put = [noun('p', FOUR), noun('last', FOUR, { ...SYSTEM, initial: '0000' }), ...does('put', { last: n('p') }, { params: ['p'] })]
	const start = is('last', '0000')
	const rows: Readonly<Record<string, readonly [operations: readonly SemanticOperation[], claim: Json, answer: RegExp]>> = {
		操作的條件: [[noun('code', FOUR), noun('last', FOUR, { ...SYSTEM, initial: '1000' }), ...does('use', { last: n('code') }, { params: ['code'], when: among('code', ['1000', '2000', '9000']) })], always(is('last', '1000')), /^fails use\(code=(?:2000|9000)\):done$/u],
		主張: [put, always(any(start, not(among('last')))), /^fails put\(p=4321\):done$/u],
		走得到: [put, reach(all(among('last'), not(start))), /^holds put\(p=4321\):done$/u],
		'`absence`': [put, { kind: 'absence', after: not(start), never: all(among('last'), not(start)) }, /^fails put\(p=4321\):done$/u],
		'`for` 的值': [[noun('q', FOUR), flag('x')], always(any(is('q', '0000'), not(among('q'))), { for: ['q'] }), /^fails$/u],
		公式: [[...put, rule('tmp:own', { expression: { formulas: { d: { type: { type: 'set', of: FOUR }, expression: set('0000', '4321') } } } })], always(any(start, not(cmp('contains', { formula: 'd' }, n('last'))))), /^fails put\(p=4321\):done$/u],
		'`effect` 存進去的': [[...put, noun('tags', { type: 'set', of: FOUR }, { ...SYSTEM, initial: ['0000'] }), ...does('mark', { tags: set('0000', '4321') })], always(any(start, not(cmp('contains', n('tags'), n('last'))))), /^fails /u],
	}
	it.each(Object.entries(rows))('%s', async (_, [operations, claim, answer]) => {
		expect((await at(operations, { c: claim })).ask()).toMatch(answer)
	})
})

describe('照字面和 `fresh` 挑的一樣（D587 (1)）', () => {
	// `z` 挑不到這次的參數：`q` 剛好是那一個時走不到。
	const types: Readonly<Record<string, readonly [acc: Json, literal: string]>> = {
		'enum 的值': [{ type: 'enum', values: ['ab', 'cd'] }, 'ab'],
		小樣式: [like('ab|cd'), 'ab'],
		列不完的樣式: [like('[a-z]{2}'), 'ab'],
	}
	it.each(Object.entries(types))('%s指出主體', async (name, [acc]) => {
		const spec = (z: Json) => [noun('acc', acc), noun('z', z), noun('q', z), noun('name', z, { per: { nounId: 'tmp:acc' }, initial: 'zz' }), ...does('pick', { name: n('z') }, { params: ['acc'], extra: fresh('z') })]
		for (const z of [TEXT, like('[a-z]+'), short(40)]) expect((await at(spec(z), { c: reach(same('name', 'q'), { for: ['q'] }) })).ask()).toMatch(name === '列不完的樣式' ? /^undecided /u : /^fails$/u)
	})

	it('一開始就用掉的，放得進的型別不同的各試一個', async () => {
		const spent = [noun('codes', { type: 'list', identity: 'id', fields: [field('id', TEXT)] }, { ...SYSTEM, initial: [{ id: 'AAA' }, { id: 'zzz' }] })]
		const spec = [...spent, noun('z', TEXT), noun('q', like('[a-z]+')), noun('last', TEXT, { ...SYSTEM, initial: 'start' }), noun('copy', like('[a-z]+'), { ...SYSTEM, initial: 'start' }), ...does('pick', { last: n('z') }, { extra: fresh('z') }), ...does('move', { copy: n('last') })]
		expect((await at(spec, { c: reach(same('copy', 'q'), { for: ['q'] }) })).ask()).not.toMatch(/^holds/u)
	})

	// 值只有 `ab` 的參數或主體一定是 `ab`，`z` 就挑不到它：`q` 是 `ab` 時走不到。規格裡沒有寫出 `ab`，要從型別看出來。
	const only = { c: reach(all({ op: 'isPresent', args: [n('last')] }, same('last', 'q')), { for: ['q'] }) }
	it.each([['樣式', 'ab', /^fails$/u], ['樣式', 'ab|cd', /^holds /u], ['enum', 'ab', /^fails$/u]])('參數的值只有幾個（%s %s）', async (name, values, answer) => {
		const p: Json = name === 'enum' ? { type: 'enum', values: [values] } : like(values)
		for (const z of [TEXT, like('[a-z]+')]) {
			const spec = [noun('p', p), noun('z', z), noun('q', z), kept('last', z), ...does('pick', { last: n('z') }, { params: ['p'], extra: fresh('z') })]
			expect((await at(spec, only)).ask()).toMatch(answer)
		}
	})

	it('用掉名字的主體沒有放進來看，也記得用過', async () => {
		for (const z of [TEXT, like('[a-z]+')]) for (const [values, answer] of [['ab', /^fails$/u], ['ab|cd', /^holds /u]] as const) {
			const spec = [noun('car', like(values)), lamp('carLife', { per: { nounId: 'tmp:car' } }), flag('made'), noun('z', z), noun('q', z), kept('last', z),
				operation('add', [failure('there'), outcome('done', { creates: 'tmp:carLife', whenExists: 'there', changes: ['made'] })], ['car']), effect('tmp:addMade', 'add', 'done', { made: TRUE }),
				...does('pick', { last: n('z') }, { when: yes(n('made')), extra: fresh('z') })]
			expect((await at(spec, only)).ask()).toMatch(answer)
		}
	})

	it.each(Object.entries(types))('%s當參數', async (_, [p]) => {
		for (const z of [TEXT, like('[a-z]+'), UUID]) {
			const spec = [noun('p', p), noun('z', z), flag('hit'), kept('last', z), ...does('pick', { last: n('z'), hit: TRUE }, { params: ['p'], extra: fresh('z') })]
			const space = await at(spec, { c: always(any(not(yes(n('hit'))), { op: 'isPresent', args: [n('last')] })) })
			expect(space.ask()).toBe('holds')
		}
	})
})

describe('帶 `unit` 的數（`unit` 不影響值）', () => {
	const KG = { type: 'integer', unit: { kg: 1 } }
	const GRAM = { type: 'decimal', scale: 3, unit: { kg: 1 } }
	const kg = (value: string, type = 'integer', unit: Json = { kg: 1 }): Json => ({ literal: { type, value, unit } })

	it('比大小、加減、剛好相等', async () => {
		const space = await at([noun('p', KG), noun('load', KG, { ...SYSTEM, initial: '0' }), ...does('put', { load: cmp('add', n('load'), n('p')) }, { params: ['p'], when: all(cmp('gt', n('p'), kg('0')), cmp('lte', cmp('add', n('load'), n('p')), kg('10'))) })], { most: always(cmp('lte', n('load'), kg('10'))), less: always(cmp('lt', n('load'), kg('10'))) })
		expect(space.ask('most')).toBe('holds')
		expect(space.ask('less')).toMatch(/^fails /u)
	})

	it('換算有進位：照進位之後的值比', async () => {
		const grams = (value: string) => kg(value, 'integer', { g: 1 })
		const weight = { op: 'div', args: [n('g'), kg('1000', 'decimal', { g: 1, kg: -1 })], scale: 0, rounding: 'half-up' }
		const one = cmp('eq', weight, kg('1', 'decimal'))
		const when = (given: Json, then: Json) => always(any(not(given), then))
		const space = await at([noun('g', { type: 'integer', unit: { g: 1 } }, { ...SYSTEM, initial: '0' }), noun('p', { type: 'integer', unit: { g: 1 } }), ...does('put', { g: n('p') }, { params: ['p'] })], {
			// 1,499 克進位成 1 公斤，1,500 克是 2 公斤。
			below: when(cmp('eq', n('g'), grams('1499')), one),
			above: when(cmp('eq', n('g'), grams('1500')), one),
			most: when(one, cmp('lte', n('g'), grams('1499'))),
			less: when(one, cmp('lte', n('g'), grams('1498'))),
			exact: when(one, cmp('eq', n('g'), grams('1000'))),
		})
		for (const key of ['below', 'most']) expect(space.ask(key), key).toMatch(/^holds|^undecided /u)
		for (const key of ['above', 'less', 'exact']) expect(space.ask(key), key).toMatch(/^fails /u)
	})

	it('小數：差一格就不相等', async () => {
		const space = await at([noun('w', GRAM, { ...SYSTEM, initial: '0.000' }), noun('p', GRAM), ...does('put', { w: n('p') }, { params: ['p'] })], { c: always(not(cmp('eq', n('w'), kg('1.499', 'decimal')))), d: always(any(cmp('lte', n('w'), kg('1.499', 'decimal')), cmp('gte', n('w'), kg('1.500', 'decimal')))) })
		expect(space.ask('c')).toMatch(/^fails /u)
		expect(space.ask('d')).toMatch(/^holds/u)
	})
})
