import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { blocksMerge } from '../src/platform/derived-index/validate'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { definitionText } from '../src/platform/semantic/expression-compile'
import { evaluateInIndex, rulePropertyViews } from '../src/platform/semantic/expression-reads'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { expressionWorkspace, indexOf, refusalOf, validate, write } from './support/expressions'

// 驗收依據（補格式組 2c-3 的 `concat`，docs/plan/phase-1.md；設計 docs/rfc/research/logic-extension.md §3.2、§17.1 自家規格「寫入之後的定義」；D498 (2)、D472）：
// (1) 清單公式的整個運算式可以是 `concat`，依序接起幾個沒有 `first` 的 `collect`。MCP 寫 `key`，存 ID，讀回來和寫的一樣，顯示成文字。
// (2) 同樣的一筆接兩次就是兩筆；有識別欄位時重複是超出宣告的範圍（C 級）。
// (3) 每一份的規則和單獨一個 `collect` 相同：放不進型別、並列、排名的提醒都指得出來。
// (4) 放在別處、沒有任何一份，或一份不是 `collect` 是 A 級；放不進型別是 B 級。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const of = (item: string, field: string) => ({ field, of: item })
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const one = (value: string) => ({ literal: { type: 'enum', value } })
const integer = { type: 'integer' }
const noun = (key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type } as JsonObject })
const rule = (expression: object, rest: object = {}): SemanticOperation => ({ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '寫入之後的定義。', expression, ...rest } as unknown as JsonObject })
const id = { key: 'id', type: { type: 'integer', min: '1', max: '9' } }
const name = { key: 'name', type: { noun: 'label' } }
const NOUNS: readonly SemanticOperation[] = [
	noun('label', { type: 'enum', values: ['a', 'b', 'c'] }),
	noun('definitions', { type: 'list', identity: 'id', maxItems: 2, fields: [id, name] }),
	// 沒有寫名稱的是刪除。
	noun('writes', { type: 'list', identity: 'id', maxItems: 2, fields: [id, { ...name, type: { ...name.type, optional: true } }] }),
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '定義', summary: '一批寫入。' } },
]
const untouched = { op: 'collect', list: 'definitions', as: 'd', where: op('not', { op: 'exists', list: 'writes', as: 'w', holds: op('eq', of('w', 'id'), of('d', 'id')) }) }
const written = { op: 'collect', list: 'writes', as: 'w', where: op('isPresent', of('w', 'name')), of: { record: { id: of('w', 'id'), name: of('w', 'name') } } }
const after = (...args: unknown[]) => ({ type: { noun: 'definitions' }, expression: { op: 'concat', args } })
const SOURCED = { type: 'list', identity: 'id', fields: [id, { key: 'from', type: { type: 'enum', values: ['kept', 'written'] } }] }
const LOOSE = { type: 'list', fields: SOURCED.fields }
const sourced = (list: string, from: string, rest: object = {}) => ({ op: 'collect', list, as: 'x', of: { record: { id: of('x', 'id'), from: one(from) } }, ...rest })

async function workspace(...operations: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...NOUNS, ...operations])
	return { engine, ids: result.aliases }
}
const found = async (operation: SemanticOperation) => {
	const { engine, ids } = await workspace(operation)
	return (await validate(engine)).filter(item => item.node === ids['tmp:r'])
}

describe('a list formula that joins lists (1)', () => {
	it('stores IDs, reads back what was written, shows it as text and computes it', async () => {
		const formulas = {
			definitionsAfter: after(untouched, written),
			sources: { type: { ...LOOSE, ordered: true }, expression: { op: 'concat', args: [sourced('definitions', 'kept', { orderBy: [{ by: of('x', 'id') }] }), sourced('writes', 'written', { orderBy: [{ by: of('x', 'id'), direction: 'desc' }], limit: int(1) })] } },
		}
		const { engine, ids } = await workspace(rule({ formulas }))
		expect((await validate(engine)).filter(item => item.level === 'error')).toEqual([])
		const view = (await readSemanticNodeById(engine, ids['tmp:r']!)).view!
		expect(view.node.data.expression).toMatchObject({ formulas: Object.fromEntries(Object.entries(formulas).map(([key, item]) => [key, { expression: item.expression }])) })
		const index = await indexOf(engine)
		const world = indexWorld(index)
		const definitions = world.definitionsOf(ids['tmp:r']!)
		for (const { id } of definitions) expect(JSON.stringify(world.definition(id)!.element.formula!.expression)).not.toMatch(/"(?:id|name|kept|written)"/u)
		expect(definitions.map(({ id }) => definitionText(world, id))).toEqual([
			'definitionsAfter = each d in definitions where not some item w in writes has w.id = d.id, followed by { id: w.id, name: w.name } of each w in writes where w.name has a value',
			'sources = { id: x.id, from: kept } of each x in definitions ordered by x.id ascending, followed by { id: x.id, from: written } of the first 1 of x in writes ordered by x.id descending',
		])
		const inputs = { definitions: [{ id: '2', name: 'b' }, { id: '1', name: 'a' }], writes: [{ id: '1' }, { id: '3', name: 'c' }] }
		const { results } = await evaluateInIndex(index, { definitions: ['definitionsAfter', 'sources'], inputs })
		expect(Object.fromEntries(results.map(item => [item.name, item.status === 'value' ? item.value : item]))).toEqual({
			definitionsAfter: [{ id: '2', name: 'b' }, { id: '3', name: 'c' }],
			sources: [{ id: '1', from: 'kept' }, { id: '2', from: 'kept' }, { id: '3', from: 'written' }],
		})
	})

	it('proves that the joined list has no repeated identity, and finds two with the same name', async () => {
		const unique = (field: string) => ({ holds: { op: 'forall', list: { formula: 'definitionsAfter' }, as: 'a', holds: op('eq', { op: 'count', list: { formula: 'definitionsAfter' }, as: 'b', where: op('eq', of('b', field), of('a', field)) }, int(1)) } })
		const { engine, ids } = await workspace(rule({ formulas: { definitionsAfter: { ...after({ ...untouched, of: { record: { id: of('d', 'id'), name: of('d', 'name') } } }, written), type: { type: 'list', identity: 'id', fields: [id, name] } } }, properties: { ids: unique('id'), names: unique('name') } }))
		expect((await validate(engine)).filter(item => item.node === ids['tmp:r']).map(item => item.code)).toEqual(['property.counterexample'])
		const views = (await rulePropertyViews(indexWorld(await indexOf(engine)), ids['tmp:r']!)).map(view => JSON.stringify(view))
		expect(views.filter(view => view.includes('"proved"'))).toHaveLength(1)
	}, 60_000)
})

describe('what does not fit (2) (3)', () => {
	const codes = (items: Awaited<ReturnType<typeof found>>) => items.map(item => item.code)

	it('reports an identity that both parts give', async () => {
		const both = { type: SOURCED, expression: { op: 'concat', args: [sourced('definitions', 'kept'), sourced('writes', 'written')] } }
		const items = await found(rule({ formulas: { both } }))
		expect(codes(items)).toEqual(['formula.result_out_of_range'])
		expect(items[0]!.message).toContain('id')
		expect(await found(rule({ formulas: { both: { ...both, type: LOOSE } } }))).toEqual([])
	}, 60_000)

	it('reports the tie of one part, and a rank written as a count in it', async () => {
		const limited = (rest: object) => ({ type: LOOSE, expression: { op: 'concat', args: [sourced('definitions', 'kept'), sourced('writes', 'written', rest)] } })
		const byName = { by: { op: 'count', list: 'definitions', as: 'y', where: op('lt', of('y', 'id'), of('x', 'id')) } }
		expect(codes(await found(rule({ formulas: { some: limited({ orderBy: [byName], limit: int(1) }) } })))).toEqual(['formula.order_tied'])
		expect(codes(await found(rule({ formulas: { some: limited({ orderBy: [byName, { by: of('x', 'id') }], limit: int(1) }) } })))).toEqual([])
		const total = (item: string) => op('add', of(item, 'id'), int(1))
		expect(codes(await found(rule({ formulas: { some: limited({ where: op('lt', { op: 'count', list: 'writes', as: 'y', where: op('gt', total('y'), total('x')) }, int(1)) }) } })))).toEqual(['formula.rank_tied'])
	}, 60_000)
})

describe('what is written wrong (4; D472)', () => {
	it.each([
		['no lists', { type: { noun: 'definitions' }, expression: { op: 'concat', args: [] } }, '/expression', 'with at least one of them'],
		['a list noun as a part', after('definitions'), '/expression/args/0', 'Each of the args of concat is one collect without first'],
		['one item as a part', after(untouched, { ...written, first: true }), '/expression/args/1', 'Each of the args of concat is one collect without first'],
		['inside another expression', { type: integer, expression: op('add', int(1), { op: 'concat', args: [untouched] }) }, '/expression/args/1', 'concat gives a list'],
	])('refuses to write %s', async (_, formula, path, message) => {
		const refused = await refusalOf(workspace(rule({ formulas: { f: formula } })))
		expect(refused).toHaveLength(1)
		expect(refused[0]!.path.endsWith(path)).toBe(true)
		expect(refused[0]!.message).toContain(message)
	})

	it('blocks the merge for a part that does not fit the type', async () => {
		const items = await found(rule({ formulas: { f: after(untouched, { op: 'collect', list: 'writes', as: 'w', of: { record: { id: of('w', 'id') } } }) } }))
		expect(items.map(item => [item.code, item.path.endsWith('/expression/args/1'), blocksMerge([item]).length > 0])).toEqual([['expression.composition_invalid', true, true]])
	})
})
