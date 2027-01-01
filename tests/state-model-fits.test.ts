import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { alwaysFits } from '../src/platform/semantic/state-model/fits'
import { flowsOf } from '../src/platform/semantic/state-model/flows'
import { operationParts } from '../src/platform/semantic/state-model/parts'
import type { Place } from '../src/platform/semantic/state-model/terms'
import { cmp, effect, field, int, type Json, lit, noun, operation, outcome, rule, TEXT } from './support/state-model'
import { relevanceSpace } from './support/state-relevance'

// 看不看得出做完一定合型別（17 §6 第 5 點、§1.5；D570 (1)），和值會不會從一個流到另一個（§1.1「怎麼算同一組」；D556）。答案照 17 章手推。

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const NUMBER = { type: 'integer' }
const SMALL = { type: 'integer', min: '0', max: '3' }
const SHORT = { type: 'text', maxLength: 5 }
const COLOR = { type: 'enum', values: ['red', 'blue'] }
const SYSTEM = { per: 'system' }
const ANY: Json = { c: { kind: 'invariant', assert: cmp('eq', int(1), int(1)) } }
const n = (key: string): Json => ({ noun: key })
const when = (condition: Json, then: unknown, otherwise: unknown): Json => ({ op: 'if', condition, then, else: otherwise })
const add = (...records: readonly Json[]): Json => ({ edit: { add: records.map(record => ({ record })) } })
const change = (set: Json, where?: Json): Json => where ? { edit: { change: { where, set } } } : { op: 'map', set }

type Case = readonly [name: string, noun: string, value: unknown, fits: boolean]

/** 每一題一個操作，只有一個結果、一個 `effect`；參數是全部給得出來的那幾個。 */
async function judge(nouns: readonly SemanticOperation[], params: readonly unknown[], cases: readonly Case[], choices: readonly Json[] = []) {
	const operations = cases.flatMap(([, target, value], index) => [operation(`op${index}`, [outcome('done', { changes: [target], ...(choices.length > 0 ? { choices } : {}) })], params), effect(`tmp:e${index}`, `op${index}`, 'done', { [target]: value })])
	const { world, id } = await relevanceSpace(cleanup, [...nouns, ...operations], ANY)
	return cases.map(([name, target], index) => [name, alwaysFits(world, operationParts(world, id(`op${index}`))!.outcomes[0]!, id(target))])
}
const expected = (cases: readonly Case[]) => cases.map(([name, , , fits]) => [name, fits])

describe('做完一定合型別', () => {
	it('ref 指的清單屬於某一種主體時，從別處來的看不出來（D575 (1)）', async () => {
		const [ofCar, ofHall] = ['plate', 'hall'].map(key => ({ per: { nounId: key } }))
		const refs = (list: string) => ({ type: 'set', of: { type: 'ref', list } })
		const list = (key: string, extra: Json) => noun(key, { type: 'list', identity: 'id', fields: [field('id', TEXT)] }, { initial: [], ...extra })
		const cases: readonly Case[] = [
			['同一輛車存的', 'lead', n('spare'), true],
			['整個系統存的', 'lead', n('pins'), false],
			['別種主體存的', 'lead', n('bay'), false],
			['參數', 'lead', n('sent'), false],
			['清單是整個系統一份的，從哪裡來都一樣', 'crew', n('team'), true],
		]
		const nouns = [noun('plate', TEXT), noun('hall', TEXT), list('seats', { ...ofCar }), list('people', SYSTEM), noun('sent', refs('seats')), noun('team', refs('people'))]
		const stored = [noun('lead', refs('seats'), { initial: [], ...ofCar }), noun('spare', refs('seats'), { initial: [], ...ofCar }), noun('pins', refs('seats'), { initial: [], ...SYSTEM }), noun('bay', refs('seats'), { initial: [], ...ofHall }), noun('crew', refs('people'), { initial: [], ...ofCar })]
		const reset = operation('reset', [outcome('empty', { changes: ['seats', 'people', 'lead', 'spare', 'pins', 'bay', 'crew'] })], ['plate', 'hall'])
		expect(await judge([...nouns, ...stored, reset], ['plate', 'hall', 'sent', 'team'], cases)).toEqual(expected(cases))
	})
	it('整數照範圍算，讀到的每一個值都當成型別裡的任何一個', async () => {
		const cases: readonly Case[] = [
			['沒有上下限的加一', 'free', cmp('add', n('free'), int(1)), true],
			['寫死的值在範圍裡', 'small', int(3), true],
			['寫死的值超出', 'small', int(4), false],
			['有上限的加一', 'small', cmp('add', n('small'), int(1)), false],
			['有下限的減一', 'small', cmp('sub', n('small'), int(1)), false],
			['範圍小的存進大的', 'big', cmp('add', n('small'), n('small')), true],
			['大的存進小的', 'small', n('big'), false],
			['沒有範圍的存進有範圍的', 'small', n('q'), false],
			['用 min 封頂', 'small', cmp('min', cmp('add', n('small'), int(1)), int(3)), true],
			['用 max 封底', 'small', cmp('max', cmp('sub', n('small'), int(1)), int(0)), true],
			['min 擋不住下限', 'small', cmp('min', cmp('sub', n('small'), int(1)), int(3)), false],
			['乘的看不出來', 'big', cmp('mul', int(1), int(1)), false],
			['乘的存進沒有上下限的', 'free', cmp('mul', n('q'), int(2)), true],
			['公式一樣算', 'small', { formula: 'capped' }, true],
			['由公式定義的名詞一樣算', 'small', n('shown'), true],
		]
		const nouns = [noun('free', NUMBER, { initial: '0', ...SYSTEM }), noun('small', SMALL, { initial: '0', ...SYSTEM }), noun('big', { type: 'integer', min: '0', max: '6' }, { initial: '0', ...SYSTEM }), noun('q', NUMBER), rule('tmp:formulas', { expression: { formulas: { capped: { type: SMALL, expression: cmp('min', cmp('add', n('small'), int(1)), int(3)) } } } }), noun('shown', SMALL, { definedBy: { formula: 'capped' } })]
		expect(await judge(nouns, ['q'], cases)).toEqual(expected(cases))
	})

	it('if 的條件縮小兩支各自讀到的', async () => {
		const up = cmp('add', n('small'), int(1))
		const same = n('small')
		const cases: readonly Case[] = [
			['小於 3 才加', 'small', when(cmp('lt', same, int(3)), up, same), true],
			['不超過 3 就加', 'small', when(cmp('lte', same, int(3)), up, same), false],
			['反過來寫', 'small', when(cmp('gte', same, int(3)), same, up), true],
			['左右對調', 'small', when(cmp('gt', int(3), same), up, same), true],
			['not', 'small', when({ op: 'not', args: [cmp('gte', same, int(3))] }, up, same), true],
			['all 成立時每一個都成立', 'small', when({ op: 'all', args: [cmp('gt', n('q'), int(0)), cmp('lt', same, int(3))] }, up, same), true],
			['any 成立時不知道是哪一個', 'small', when({ op: 'any', args: [cmp('gt', n('q'), int(0)), cmp('lt', same, int(3))] }, up, same), false],
			['any 不成立時每一個都不成立', 'small', when({ op: 'any', args: [cmp('gt', n('q'), int(0)), cmp('gte', same, int(3))] }, same, up), true],
			['等於', 'small', when(cmp('eq', same, int(2)), up, same), true],
			['不等於看不出來', 'small', when(cmp('neq', same, int(3)), up, same), false],
			['比的是別的名詞', 'small', when(cmp('lt', n('q'), int(3)), up, same), false],
			['參數先擋在範圍裡', 'small', when({ op: 'all', args: [cmp('gte', n('q'), int(0)), cmp('lte', n('q'), int(3))] }, n('q'), same), true],
			['引用的 Predicate', 'small', when({ predicate: 'room' }, up, same), true],
		]
		const nouns = [noun('small', SMALL, { initial: '0', ...SYSTEM }), noun('q', NUMBER), rule('tmp:p', { expression: { predicates: { room: { predicate: cmp('lt', same, int(3)) } } } })]
		expect(await judge(nouns, ['q'], cases)).toEqual(expected(cases))
	})

	it('可能沒有值的，和其他有限制的型別', async () => {
		const cases: readonly Case[] = [
			['必填的存可能沒有的', 'must', n('maybe'), false],
			['可以沒有的存可能沒有的', 'maybe', n('maybe'), true],
			['可以沒有的清空', 'maybe', { absent: true }, true],
			['coalesce 補上', 'must', { op: 'coalesce', args: [n('maybe'), int(0)] }, true],
			['先問有沒有', 'must', when({ op: 'isPresent', args: [n('maybe')] }, n('maybe'), int(0)), true],
			['文字原封不動，限制一樣', 'short', n('shortToo'), true],
			['文字原封不動，沒有限制', 'short', n('long'), false],
			['有限制的存進沒有限制的', 'plain', n('short'), true],
			['寫死的文字看不出來', 'short', lit('text', 'ab'), false],
			['enum 自己的值', 'color', lit('enum', 'red'), true],
			['enum 原封不動', 'color', n('color'), true],
		]
		const nouns = [noun('must', NUMBER, { initial: '0', ...SYSTEM }), noun('maybe', { ...NUMBER, optional: true }, { initial: '0', ...SYSTEM }), noun('short', SHORT, { initial: 'a', ...SYSTEM }), noun('shortToo', SHORT), noun('long', TEXT), noun('plain', TEXT, { initial: 'a', ...SYSTEM }), noun('color', COLOR, { initial: 'red', ...SYSTEM })]
		expect(await judge(nouns, ['shortToo', 'long'], cases)).toEqual(expected(cases))
	})
})

describe('一串公式各讀前一個兩次', () => {
	const between = (min: number, max: number): Json => ({ type: 'integer', min: String(min), max: String(max) })
	const formulas = (items: readonly Json[]) => rule('tmp:chain', { expression: { formulas: Object.fromEntries(items.map((expression, index) => [`f${index}`, { type: NUMBER, expression }])) } })
	const inputs = (count: number, type: Json) => Array.from({ length: count }, (_, index) => noun(`x${index}`, type, { initial: '0', ...SYSTEM }))

	it('條件看的各不相同：30 個也算得出範圍，差一就看得出來', async () => {
		const chain = Array.from({ length: 30 }, (_, index) => {
			const before = index === 0 ? int(0) : { formula: `f${index - 1}` }
			return when(cmp('gt', n(`x${index}`), int(index)), cmp('add', before, int(1)), before)
		})
		const nouns = [...inputs(30, NUMBER), formulas(chain), noun('enough', between(0, 30), { initial: '0', ...SYSTEM }), noun('short', between(0, 29), { initial: '0', ...SYSTEM })]
		const cases: readonly Case[] = [['放得下', 'enough', { formula: 'f29' }, true], ['少一格', 'short', { formula: 'f29' }, false]]
		expect(await judge(nouns, [], cases)).toEqual(expected(cases))
	})

	it('兩支都原封不動讀前一個：可能的值不會一直變多', async () => {
		const chain = Array.from({ length: 30 }, (_, index) => {
			const before = index === 0 ? n('q') : { formula: `f${index - 1}` }
			return when(cmp('gt', n(`x${index}`), int(index)), before, before)
		})
		const nouns = [...inputs(30, NUMBER), noun('q', between(0, 3)), formulas(chain), noun('enough', between(0, 3), { initial: '0', ...SYSTEM }), noun('short', between(0, 2), { initial: '0', ...SYSTEM })]
		const cases: readonly Case[] = [['放得下', 'enough', { formula: 'f29' }, true], ['少一格', 'short', { formula: 'f29' }, false]]
		expect(await judge(nouns, ['q'], cases)).toEqual(expected(cases))
	})

	it('重複的可能併在一起，不影響每一種各自的判斷', async () => {
		const pick = (then: unknown, otherwise: unknown) => when(cmp('gt', n('q'), int(0)), then, otherwise)
		const RECORD = { type: 'record', fields: [field('a', SMALL), field('b', COLOR), field('c', { ...SMALL, optional: true })] }
		const row = (a: number, b: string, c: Json = {}) => ({ record: { a: int(a), b: lit('enum', b), ...c } })
		const cases: readonly Case[] = [
			['兩個都合', 'small', pick(int(0), int(3)), true],
			['其中一個不合', 'small', pick(pick(int(0), int(4)), int(3)), false],
			['enum 兩個都有', 'color', pick(lit('enum', 'red'), lit('enum', 'blue')), true],
			['record 每一筆都合', 'row', pick(row(0, 'red'), row(3, 'blue', { c: int(1) })), true],
			['record 後面那一筆的一格不合', 'row', pick(row(0, 'red'), row(4, 'blue')), false],
			['record 選填的那一格不合', 'row', pick(row(0, 'red'), row(3, 'blue', { c: int(4) })), false],
		]
		const nouns = [noun('q', NUMBER), noun('small', SMALL, { initial: '0', ...SYSTEM }), noun('color', COLOR, { initial: 'red', ...SYSTEM }), noun('row', RECORD, SYSTEM)]
		expect(await judge(nouns, ['q'], cases)).toEqual(expected(cases))
	})

	it('要分開算的情況太多：停在步數的上限，當成看不出來', async () => {
		// 最裡面的公式讀到每一個條件縮小過的名詞，所以每多一層，要分開算的情況多一倍。
		const sum = (from: number, to: number): unknown => to - from === 1 ? n(`x${from}`) : cmp('add', sum(from, (from + to) / 2), sum((from + to) / 2, to))
		const chain: readonly Json[] = [sum(0, 16) as Json, ...Array.from({ length: 30 }, (_, index) => when(cmp('gt', n(`x${index % 16}`), int(index)), { formula: `f${index}` }, cmp('add', { formula: `f${index}` }, int(0))))]
		const nouns = [...inputs(16, between(0, 100)), formulas(chain), noun('total', between(0, 1600), { initial: '0', ...SYSTEM })]
		const cases: readonly Case[] = [['少少幾層', 'total', { formula: 'f4' }, true], ['30 層', 'total', { formula: 'f30' }, false], ['之後再問一次，答案一樣', 'total', { formula: 'f4' }, true]]
		expect(await judge(nouns, [], cases)).toEqual(expected(cases))
	})
})

describe('清單做完一定合型別', () => {
	const rows = (extra: Json = {}, more: readonly Json[] = []) => noun('rows', { type: 'list', identity: 'id', fields: [field('id', TEXT), field('level', SMALL), ...more], ...extra }, { initial: [], ...SYSTEM })
	const FRESH = [{ noun: 'newId', fresh: true }, { noun: 'otherId', fresh: true }, { noun: 'picked' }]
	const nouns = (list: SemanticOperation) => [list, noun('newId', TEXT), noun('otherId', TEXT), noun('picked', TEXT), noun('given', TEXT), noun('q', NUMBER)]
	const row = (id: string, level: unknown = int(0)) => ({ id: n(id), level })
	const up = cmp('add', { field: 'level' }, int(1))

	it('新增的識別值要是 fresh 挑的，而且只用一次', async () => {
		const cases: readonly Case[] = [
			['fresh 挑的', 'rows', add(row('newId')), true],
			['兩筆各用一個 fresh', 'rows', add(row('newId'), row('otherId')), true],
			['同一個 fresh 用兩次', 'rows', add(row('newId'), row('newId')), false],
			['參數給的可能重複', 'rows', add(row('given')), false],
			['挑的但不是 fresh', 'rows', add(row('picked')), false],
			['別的欄位不合', 'rows', add(row('newId', n('q'))), false],
			['只有移除', 'rows', { edit: { remove: { where: cmp('eq', { field: 'id' }, n('given')) } } }, true],
		]
		expect(await judge(nouns(rows()), ['given', 'q'], cases, FRESH)).toEqual(expected(cases))
	})

	it('改欄位照那個欄位的型別看，條件會縮小；改識別欄位看不出來', async () => {
		const cases: readonly Case[] = [
			['合型別的值', 'rows', change({ level: int(2) }), true],
			['加一', 'rows', change({ level: up }), false],
			['where 先擋住的加一', 'rows', change({ level: up }, cmp('lt', { field: 'level' }, int(3))), true],
			['if 擋住的加一', 'rows', change({ level: when(cmp('lt', { field: 'level' }, int(3)), up, { field: 'level' }) }), true],
			['改識別欄位', 'rows', change({ id: n('newId') }), false],
		]
		expect(await judge(nouns(rows()), ['given', 'q'], cases, FRESH)).toEqual(expected(cases))
	})

	it('有筆數上限的新增看不出來，改欄位的照看', async () => {
		const cases: readonly Case[] = [['新增', 'rows', add(row('newId')), false], ['改欄位', 'rows', change({ level: int(2) }), true]]
		expect(await judge(nouns(rows({ maxItems: 3 })), ['given', 'q'], cases, FRESH)).toEqual(expected(cases))
	})
})

describe('哪些名詞算同一組', () => {
	const show = (names: (ids: Iterable<string>) => readonly string[], groups: readonly Place[]) => [...new Set(groups.flatMap(place => names([place.noun])))].sort().join(' ')
	async function groups(operations: readonly SemanticOperation[], from: string, claims: Json = ANY): Promise<string> {
		const { world, id, names } = await relevanceSpace(cleanup, operations, claims)
		return show(names, flowsOf(world).groupOf(id(from)))
	}
	const stored = (key: string) => noun(key, TEXT, { initial: 'a', ...SYSTEM })
	const people = noun('people', { type: 'list', identity: 'id', fields: [field('id', TEXT), field('nick', TEXT)] }, { initial: [], ...SYSTEM })
	const go = (set: Json, params: readonly unknown[] = ['given']) => [operation('go', [outcome('done', { changes: Object.keys(set) })], params), effect('tmp:e', 'go', 'done', set)]
	const BASE = [noun('given', TEXT), stored('last'), stored('other'), people]

	it('原封不動存進去的連，沒有存的不連', async () => {
		expect(await groups([...BASE, ...go({ last: n('given') })], 'given')).toBe('given last')
		expect(await groups([...BASE, ...go({ last: n('other') })], 'given')).toBe('given')
	})

	it('經過 if、coalesce、公式存進去的連', async () => {
		expect(await groups([...BASE, ...go({ last: when(cmp('eq', n('other'), lit('text', 'b')), n('given'), n('other')) })], 'given')).toBe('given last other')
		expect(await groups([...BASE, rule('tmp:r', { expression: { formulas: { same: { type: TEXT, expression: n('given') } } } }), ...go({ last: { formula: 'same' } })], 'given')).toBe('given last')
	})

	it('min、max、coalesce、排序取第一筆和 if 一樣連（D572 (1)）', async () => {
		const numbers = [noun('amount', NUMBER), noun('floor', NUMBER, { initial: '0', ...SYSTEM }), noun('top', { ...NUMBER, optional: true }, SYSTEM)]
		for (const op of ['min', 'max', 'coalesce']) expect(await groups([...numbers, ...go({ top: cmp(op, op === 'coalesce' ? n('top') : n('amount'), op === 'coalesce' ? n('amount') : n('floor')) }, ['amount'])], 'amount'), op).toBe(op === 'coalesce' ? 'amount top' : 'amount floor top')
		const first = { op: 'collect', list: 'people', orderBy: [{ by: { field: 'nick' } }], first: true, of: { field: 'nick' } }
		expect(await groups([...BASE, noun('best', { ...TEXT, optional: true }, SYSTEM), ...go({ best: first })], 'best')).toBe('best people')
	})

	it('加減過的不連', async () => {
		const numbers = [noun('amount', NUMBER), noun('total', NUMBER, { initial: '0', ...SYSTEM }), noun('copy', NUMBER, { initial: '0', ...SYSTEM })]
		expect(await groups([...numbers, ...go({ total: cmp('add', n('total'), n('amount')), copy: n('amount') }, ['amount'])], 'amount')).toBe('amount copy')
	})

	it('只有比較、條件或主張裡讀到的不連', async () => {
		expect(await groups([...BASE, ...go({ last: when(cmp('eq', n('given'), n('other')), lit('text', 'x'), lit('text', 'y')) })], 'given')).toBe('given')
		expect(await groups([...BASE, ...go({ other: lit('text', 'x') })], 'given', { c: { kind: 'invariant', assert: { op: 'not', args: [{ happens: { operationId: 'go', with: { given: n('last') } } }] } } })).toBe('given')
	})

	it('清單照欄位連，不同欄位不連', async () => {
		const nick = [noun('nickname', TEXT), ...BASE]
		const operations = [...nick, ...go({ people: add({ id: n('given'), nick: n('nickname') }) }, ['given', 'nickname'])]
		const { world, id } = await relevanceSpace(cleanup, operations, ANY)
		const fields = (from: string) => flowsOf(world).groupOf(id(from)).map(place => place.fields.map(item => world.fieldOf(item)?.key).join('.')).filter(Boolean)
		expect([fields('given'), fields('nickname')]).toEqual([['id'], ['nick']])
	})

	it('ref 和它指的清單的識別欄位連', async () => {
		const seats = noun('seats', { type: 'list', identity: 'no', fields: [field('no', TEXT), field('who', { type: 'ref', list: 'people' })] }, { initial: [], ...SYSTEM })
		expect(await groups([...BASE, seats, ...go({ people: add({ id: n('given'), nick: lit('text', 'x') }) })], 'given')).toBe('given people seats')
	})

	it('`set` 裡的 `ref` 也連（D556）', async () => {
		const team = noun('team', { type: 'set', of: { type: 'ref', list: 'people' } }, { initial: [], ...SYSTEM })
		expect(await groups([...BASE, team, ...go({ people: add({ id: n('given'), nick: lit('text', 'x') }) })], 'given')).toBe('given people team')
	})
})
