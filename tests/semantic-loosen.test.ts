import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { nounTypeLayout } from '../app/utils/spec-structured'
import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { ruleBoundaries } from '../src/platform/semantic/boundary-coverage'
import { valueDigest } from '../src/platform/semantic/expression-impact'
import { indexSemanticSource, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { validateNounType } from '../src/platform/semantic/noun-type'
import { nounHints } from '../src/platform/semantic/reading-text'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { expressionWorkspace, indexOf, refusalOf, stored, validate, write } from './support/expressions'
import { softDelete } from './support/semantic'

// 驗收依據（補格式組 1d 的 `loosen`，docs/plan/phase-1.md；設計 docs/rfc/research/logic-extension.md §2.2；D313、D472、D504 (1)）：
// (1) 名詞的型別可以寫 `{ noun, loosen: ["infeasible.why"] }`：和那個名詞相同，只有列出的欄位可以不給，也不檢查樣式和範圍；欄位的型別也可以。存 ID，讀回來是 `key` 的路徑，原樣寫回存檔不變。
// (2) 寫錯的形狀、寫入時解析不到的欄位是 A 級；欄位之後被拿掉、放寬識別欄位是 B 級。
// (3) 嚴格的名詞改了，寬鬆的跟著改；Impact 走得到。
// (4) 「少了 why 就拒絕」寫得出例子：寬鬆的名詞收得下少了 why 的值，公式用 `isPresent` 分得出來；嚴格的照舊不收。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const noun = (alias: string, key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias, data: { key, title: key, definition: `${key}。`, type } as JsonObject })
const text = { type: 'text' }

/** 決策表的檔案：每一筆不可能的組合一定有理由；分數有範圍，代碼有樣式。 */
const STRICT = noun('tmp:file', 'tableFile', { type: 'record', fields: [
	{ key: 'title', type: { type: 'text', maxLength: 5, pattern: '[a-z]+' } },
	{ key: 'score', type: { type: 'decimal', scale: 1, min: '0', max: '9' } },
	{ key: 'infeasible', type: { type: 'list', identity: 'id', maxItems: 3, fields: [{ key: 'id', type: text }, { key: 'why', type: text }] } },
] })
const loose = (loosen: readonly unknown[] | undefined, source = 'tableFile') => noun('tmp:written', 'writtenTable', { noun: source, ...(loosen ? { loosen } : {}) })
const FILE = { title: 'abc', score: '1', infeasible: [{ id: 'x', why: '不可能' }] }

async function workspace(extra: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...extra])
	return { engine, ids: result.aliases }
}
type Workspace = Awaited<ReturnType<typeof workspace>>
const view = async ({ engine, ids }: Workspace, alias: string) => (await readSemanticNodeById(engine, ids[alias]!)).view!
const update = async (space: Workspace, alias: string, change: (data: JsonObject) => unknown) => {
	const read = await view(space, alias)
	await write(space.engine, [{ op: 'update', id: space.ids[alias]!, data: change(read.node.data as JsonObject) as JsonObject }], { [space.ids[alias]!]: read.resource.revision })
}
const fixture = ({ engine, ids }: Workspace, value: unknown, alias = 'tmp:written') => engine.collection('fixture').create({ name: '範例', noun: ids[alias]!, value } as JsonObject)
const problems = async ({ engine }: Workspace) => (await validate(engine)).filter(item => item.level === 'error').map(item => [item.code, item.path])
/** 一個值合不合一個名詞（範例資料的檢查）。 */
const fits = async (space: Workspace, value: unknown, alias = 'tmp:written') => {
	const created = await fixture(space, value, alias)
	return !(await validate(space.engine)).some(item => item.node === created.id && item.level === 'error')
}

describe('the format (1, 2)', () => {
	const id = (n: number) => `01a2b3c4-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`

	it('takes a noun and field paths, and refuses a wrong shape (A)', () => {
		const issues = (type: unknown) => validateNounType(type, '/type', 'storage').map(issue => issue.path)
		expect(issues({ noun: id(1), loosen: [[id(2)], [id(3), id(4)]] })).toEqual([])
		for (const [type, path] of [
			[{ noun: id(1) }, '/type'],
			[{ noun: 'tableFile', loosen: [[id(2)]] }, '/type/noun'],
			[{ noun: id(1), loosen: [] }, '/type/loosen'],
			[{ noun: id(1), loosen: 'why' }, '/type/loosen'],
			[{ noun: id(1), loosen: ['why'] }, '/type/loosen/0'],
			[{ noun: id(1), loosen: [[]] }, '/type/loosen/0'],
			[{ noun: id(1), loosen: [[id(2)], [id(2)]] }, '/type/loosen/1'],
			[{ noun: id(1), loosen: [[id(2)]], optional: true }, '/type/optional'],
			[{ noun: id(1), loosen: [[id(2)]], type: 'record' }, '/type/type'],
		] as const) expect(issues(type), JSON.stringify(type)).toEqual([path])
	})

	it('stores IDs, whatever way the names are written, and writes back what it read unchanged', async () => {
		const space = await workspace([
			noun('tmp:written', 'writtenTable', { noun: 'tmp:file', loosen: ['Infeasible.WHY', 'score'] }),
			STRICT,
			noun('tmp:box', 'box', { type: 'record', fields: [{ key: 'file', type: { noun: 'TABLEfile', loosen: ['title'], optional: true } }] }),
		])
		expect(await problems(space)).toEqual([])
		const before = await stored(space.engine, 'noun', space.ids['tmp:written']!)
		expect(before.type).toEqual({ noun: space.ids['tmp:file'], loosen: [[expect.any(String), expect.any(String)], [expect.any(String)]] })
		expect((await view(space, 'tmp:written')).node.data.type).toEqual({ noun: space.ids['tmp:file'], loosen: ['infeasible.why', 'score'] })
		expect((await view(space, 'tmp:box')).node.data.type).toMatchObject({ fields: [{ key: 'file', type: { noun: space.ids['tmp:file'], loosen: ['title'], optional: true } }] })
		for (const alias of ['tmp:written', 'tmp:box']) {
			const type = (await stored(space.engine, 'noun', space.ids[alias]!)).type
			await update(space, alias, data => ({ ...data, definition: '改了文字。' }))
			expect((await stored(space.engine, 'noun', space.ids[alias]!)).type).toEqual(type)
		}
		expect(nounTypeLayout((await view(space, 'tmp:written')).node.data.type)).toMatchObject({ loosened: { noun: space.ids['tmp:file'], fields: ['infeasible.why', 'score'] } })
		expect(nounTypeLayout((await view(space, 'tmp:box')).node.data.type)!.fields[0]).toMatchObject({ loosen: ['title'], optional: true })
		await update(space, 'tmp:file', data => JSON.parse(JSON.stringify(data).replace('"key":"why"', '"key":"reason"')))
		expect((await view(space, 'tmp:written')).node.data.type).toMatchObject({ loosen: ['infeasible.reason', 'score'] })
	})

	it('refuses a name that does not resolve, and a field written twice', async () => {
		for (const [operation, path, message] of [
			[loose(['title', 'infeasible.because']), 'type/loosen/1', /infeasible\.because.*title, score, infeasible, infeasible\.id, infeasible\.why/u],
			[loose(['title', 'TITLE']), 'type/loosen/1', /twice/u],
			[loose(['title'], 'nothing'), 'type/noun', /nothing/u],
			[loose(undefined), 'type', /use that noun itself/u],
			[noun('tmp:written', 'box', { type: 'record', fields: [{ key: 'file', type: { noun: 'tableFile', loosen: ['x'] } }] }), 'type/fields/0/type/loosen/0', /"x"/u],
		] as const) {
			const refused = await refusalOf(workspace([STRICT, operation]))
			expect(refused.map(item => item.path)).toEqual([`/operations/1/data/${path}`])
			expect(refused[0]!.message).toMatch(message)
		}
		// 同一個欄位一次寫名稱、一次寫 ID：位置是請求裡的。
		const space = await workspace([STRICT, loose(['title'])])
		const [title] = (((await stored(space.engine, 'noun', space.ids['tmp:written']!)).type as unknown as { loosen: string[][] }).loosen)
		expect((await refusalOf(write(space.engine, [noun('tmp:again', 'again', { noun: 'tableFile', loosen: ['title', title] })]))).map(item => item.path)).toEqual(['/operations/0/data/type/loosen/1'])
		const formula = { op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '公式。', expression: { formulas: { f: { type: { type: 'record', fields: [{ key: 'file', type: { noun: 'tableFile', loosen: ['title'] } }] }, expression: { record: {} } } } } } } as unknown as SemanticOperation
		expect((await refusalOf(workspace([STRICT, { op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } }, formula]))).map(item => item.message).join()).toMatch(/loosen goes on the type of a noun/u)
	})

	it('reports a field that was removed afterwards and a loosened identity (B)', async () => {
		const space = await workspace([STRICT, loose(['score', 'infeasible.id'])])
		expect(await problems(space)).toEqual([['noun.loosen', '/type/loosen/1']])
		expect(await fits(space, { ...FILE, infeasible: [{ why: 'y' }] })).toBe(false)
		await update(space, 'tmp:written', data => ({ ...data, type: { ...(data.type as JsonObject), loosen: ['score'] } }))
		await update(space, 'tmp:file', data => ({ ...data, type: { ...(data.type as JsonObject), fields: (data.type as unknown as { fields: { key: string }[] }).fields.filter(field => field.key !== 'score') } }))
		expect((await problems(space)).filter(item => item[0] === 'noun.loosen')).toEqual([['noun.loosen', '/type/loosen/0']])
		await softDelete(space.engine, 'noun', space.ids['tmp:written']!)
		expect((await problems(space)).filter(item => item[0] === 'noun.loosen')).toEqual([])
	})

	it('takes a noun two of whose fields have the type of the same noun', async () => {
		const address = noun('tmp:address', 'address', { type: 'record', fields: [{ key: 'city', type: text }] })
		const both = [{ key: 'from', type: { noun: 'address' } }, { key: 'to', type: { noun: 'address' } }]
		const space = await workspace([
			address,
			noun('tmp:people', 'people', { type: 'list', identity: 'id', fields: [{ key: 'id', type: text }, ...both] }),
			noun('tmp:known', 'known', { noun: 'people', loosen: ['from'] }),
			noun('tmp:orders', 'orders', { type: 'list', fields: [{ key: 'owner', type: { type: 'ref', list: 'tmp:known' } }] }),
			noun('tmp:order', 'order', { type: 'record', fields: [...both, { key: 'note', type: text }] }),
			noun('tmp:loose', 'looseOrder', { noun: 'order', loosen: ['note'] }),
			noun('tmp:looser', 'looserOrder', { noun: 'looseOrder', loosen: ['to.city'] }),
			noun('tmp:box', 'box', { type: 'record', fields: [{ key: 'inside', type: { noun: 'looseOrder' } }] }),
		])
		expect(await problems(space)).toEqual([])
		expect(await fits(space, { from: { city: 'a' }, to: {} }, 'tmp:looser')).toBe(true)
		expect(await fits(space, { from: {}, to: { city: 'a' } }, 'tmp:looser')).toBe(false)
		// ref 指到放寬自 `record` 的名詞：不是清單。
		await update(space, 'tmp:orders', data => JSON.parse(JSON.stringify(data).replace(space.ids['tmp:known']!, space.ids['tmp:loose']!)))
		expect((await problems(space)).filter(([code]) => code!.startsWith('noun.'))).toEqual([['noun.ref_kind', '/type/fields/0/type/list']])
	})

	it('reports nouns that are loosened from each other, and points a ref at a loosened list', async () => {
		const space = await workspace([
			noun('tmp:a', 'first', { type: 'record', fields: [{ key: 'inside', type: { noun: 'tmp:b' } }] }),
			noun('tmp:b', 'second', { type: 'record', fields: [{ key: 'other', type: text }] }),
			noun('tmp:people', 'people', { type: 'list', identity: 'id', fields: [{ key: 'id', type: text }, { key: 'name', type: text }] }),
			noun('tmp:known', 'known', { noun: 'tmp:people', loosen: ['name'] }),
			noun('tmp:orders', 'orders', { type: 'list', fields: [{ key: 'owner', type: { type: 'ref', list: 'tmp:known' } }] }),
		])
		expect(await problems(space)).toEqual([])
		await update(space, 'tmp:b', data => ({ ...data, type: { noun: 'first', loosen: ['inside'] } }))
		expect((await problems(space)).map(item => item[0])).toEqual(['noun.field_noun_cycle', 'noun.field_noun_cycle'])
		expect(indexWorld(await indexOf(space.engine)).noun(space.ids['tmp:b']!)!.type).toBeUndefined()
		// 換不成實際的型別時，讀出來的照樣原樣寫得回去。
		const before = (await stored(space.engine, 'noun', space.ids['tmp:b']!)).type
		expect((await view(space, 'tmp:b')).node.data.type).toEqual({ noun: space.ids['tmp:a'], loosen: ['inside'] })
		await update(space, 'tmp:b', data => ({ ...data, definition: '改了文字。' }))
		expect((await stored(space.engine, 'noun', space.ids['tmp:b']!)).type).toEqual(before)
	})
})

describe('what a loosened field takes (1, 3)', () => {
	it('may be left out, and has no pattern, length, range or item limit; everything else stays', async () => {
		const space = await workspace([STRICT, loose(['title', 'score', 'infeasible.why'])])
		for (const [value, ok, strict] of [
			[FILE, true, true],
			[{ ...FILE, infeasible: [{ id: 'x' }] }, true, false],
			[{ infeasible: [] }, true, false],
			[{ ...FILE, title: 'ABCDEFG 1' }, true, false],
			[{ ...FILE, score: '100' }, true, false],
			// 型別的種類和 `scale` 照舊；沒有列出的欄位照舊必填，清單的筆數和識別值照舊。
			[{ ...FILE, score: '1.25' }, false, false],
			[{ ...FILE, score: 'x' }, false, false],
			[{ title: 'abc', score: '1' }, false, false],
			[{ ...FILE, infeasible: ['a', 'b', 'c', 'd'].map(id => ({ id })) }, false, false],
			[{ ...FILE, infeasible: [{ id: 'x' }, { id: 'x' }] }, false, false],
			[{ ...FILE, other: '1' }, false, false],
		] as const) {
			expect(await fits(space, value), JSON.stringify(value)).toBe(ok)
			expect(await fits(space, value, 'tmp:file'), JSON.stringify(value)).toBe(strict)
		}
		const schema = (await view(space, 'tmp:written')).noun!.jsonSchema as unknown as { required: string[] }
		expect(schema.required).toEqual(['infeasible'])
	}, 60_000)

	it('loosens a list with its item limit, a field with onlyIf, and a noun that is itself loosened', async () => {
		const KIND = { type: 'enum', values: ['PERCENT', 'NONE'] }
		const space = await workspace([
			STRICT,
			loose(['infeasible', 'infeasible.why']),
			noun('tmp:more', 'moreLoose', { noun: 'writtenTable', loosen: ['score'] }),
			noun('tmp:discount', 'discount', { type: 'record', fields: [{ key: 'kind', type: KIND }, { key: 'percent', type: { type: 'integer', min: '0', max: '100', onlyIf: { kind: ['PERCENT'] } } }] }),
			noun('tmp:any', 'anyDiscount', { noun: 'discount', loosen: ['percent'] }),
		])
		expect(await problems(space)).toEqual([])
		expect(await fits(space, { ...FILE, infeasible: ['a', 'b', 'c', 'd'].map(id => ({ id })) })).toBe(true)
		expect(await fits(space, { title: 'abc', score: '1' })).toBe(true)
		expect(await fits(space, { title: 'abc' })).toBe(false)
		expect(await fits(space, { title: 'abc' }, 'tmp:more')).toBe(true)
		for (const value of [{ kind: 'PERCENT' }, { kind: 'NONE', percent: '500' }]) {
			expect(await fits(space, value, 'tmp:any')).toBe(true)
			expect(await fits(space, value, 'tmp:discount')).toBe(false)
		}
	}, 60_000)

	it('follows the strict noun when that changes, and is affected by it', async () => {
		const space = await workspace([STRICT, loose(['infeasible.why'])])
		await update(space, 'tmp:file', data => ({ ...data, type: { ...(data.type as JsonObject), fields: [...(data.type as unknown as { fields: JsonObject[] }).fields, { key: 'extra', type: text }] } }))
		expect(await fits(space, FILE)).toBe(false)
		expect(await fits(space, { ...FILE, extra: 'e' })).toBe(true)
		expect(computeImpact(await indexOf(space.engine), [space.ids['tmp:file']!], PRODUCT_IMPACT_POLICY).map(item => item.id)).toContain(space.ids['tmp:written'])
	})
})

describe('examples of input that is refused (4)', () => {
	const at = (...follow: string[]) => ({ noun: 'writtenTable', follow })
	const accepted = { op: 'all', args: [
		{ op: 'isPresent', args: [at('title')] },
		{ op: 'forall', list: { noun: 'writtenTable', follow: ['infeasible'] }, holds: { op: 'isPresent', args: [{ field: 'why' }] } },
	] }
	const FEATURE: SemanticOperation = { op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '檔案', summary: '收檔案。' } }
	const RULE = { op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '少了理由就拒絕。', expression: { predicates: { accepted: { predicate: accepted } } } } } as unknown as SemanticOperation
	const scenario = (rows: readonly object[]) => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '收檔案', when: ['送出檔案'], then: ['看結果'], demonstrates: ['tmp:r'], examples: { inputs: ['writtenTable'], expects: ['accepted'], rows } } }) as unknown as SemanticOperation

	it('gives a value without the field in an example row, and tells it apart in a predicate', async () => {
		const row = (value: object, expected: boolean) => ({ source: 'requirement', values: { writtenTable: value }, expect: { accepted: expected } })
		const space = await workspace([STRICT, loose(['title', 'infeasible.why']), FEATURE, RULE, scenario([row(FILE, true), row({ ...FILE, infeasible: [{ id: 'x' }] }, false), row({ score: '1', infeasible: [] }, false)])])
		expect(await problems(space)).toEqual([])
		const rule = (await computeCoverage(await indexOf(space.engine))).rows.find(item => item.nodeId === space.ids['tmp:r'])!
		expect(rule).toMatchObject({ status: 'covered' })
		expect(rule.exampleTargets.counts.mismatch).toBe(0)
	})

	it('may stand for the strict noun, asking whether the value is there, but not when a list is loosened', async () => {
		const copy = (key: string, source: string) => ({ op: 'create', kind: 'rule', alias: `tmp:${key}`, data: { parent: 'tmp:f', statement: '照抄。', expression: { formulas: { [key]: { type: { noun: 'tableFile' }, expression: { noun: source } } } } } }) as unknown as SemanticOperation
		const space = await workspace([STRICT, noun('tmp:one', 'untitled', { noun: 'tableFile', loosen: ['title'] }), loose(['infeasible.why']), FEATURE, copy('first', 'untitled'), copy('second', 'writtenTable')])
		const found = await validate(space.engine)
		const of = (alias: string) => found.filter(item => item.node === space.ids[alias])
		expect(of('tmp:first').map(item => item.code)).toContain('formula.value_absent')
		expect(of('tmp:first').filter(item => item.code === 'expression.composition_invalid')).toEqual([])
		expect(of('tmp:second').map(item => [item.level, item.code])).toEqual([['error', 'expression.composition_invalid']])
		expect(of('tmp:second')[0]!.message).toContain('a list that is loosened')
	})

	it('is read as the noun it is loosened from, and does not change with the order of loosen', async () => {
		const space = await workspace([STRICT, loose(['title', 'score'])])
		const digest = async () => valueDigest(indexWorld(await indexOf(space.engine)), space.ids['tmp:written']!)
		const before = await digest()
		expect((await nounHints(indexSemanticSource(await indexOf(space.engine)), [space.ids['tmp:written']!]))[space.ids['tmp:written']!]).toMatchObject({ source: 'tableFile' })
		await update(space, 'tmp:written', data => ({ ...data, type: { ...(data.type as JsonObject), loosen: ['score', 'title'] } }))
		expect(await digest()).toBe(before)
		await update(space, 'tmp:written', data => ({ ...data, type: { ...(data.type as JsonObject), loosen: ['score'] } }))
		expect(await digest()).not.toBe(before)
	})

	it('places the domain ends where the stored type has them', async () => {
		const order = noun('tmp:order', 'order', { type: 'record', fields: [{ key: 'score', type: { type: 'integer', min: '0', max: '9' } }, { key: 'note', type: { type: 'integer', min: '1', optional: true } }] })
		const read = (key: string) => ({ op: 'create', kind: 'rule', alias: `tmp:read-${key}`, data: { parent: 'tmp:f', statement: '讀分數。', expression: { formulas: { [`${key}Score`]: { type: { type: 'integer' }, expression: { op: 'coalesce', args: [{ noun: key, follow: ['score'] }, { op: 'coalesce', args: [{ noun: key, follow: ['note'] }, { literal: { type: 'integer', value: '0' } }] }] } } } } } }) as unknown as SemanticOperation
		const space = await workspace([order, noun('tmp:loose', 'looseOrder', { noun: 'order', loosen: ['score'] }), FEATURE, read('order'), read('looseOrder')])
		const world = indexWorld(await indexOf(space.engine))
		const paths = (alias: string) => ruleBoundaries(world, space.ids[alias]!).ends.filter(end => end.kind === 'noun').map(end => [end.bound, end.path])
		expect(paths('tmp:read-order')).toEqual([['min', '/type/fields/0/type/min'], ['max', '/type/fields/0/type/max'], ['min', '/type/fields/1/type/min'], ['absent', '/type/fields/1/type/optional']])
		expect(paths('tmp:read-looseOrder')).toEqual([['absent', '/type'], ['min', '/type'], ['absent', '/type']])
	})

	it('is the same type as the strict noun, field by field', async () => {
		const same = { op: 'create', kind: 'rule', alias: 'tmp:same', data: { parent: 'tmp:f', statement: '分數相同。', expression: { predicates: { same: { predicate: { op: 'eq', args: [at('score'), { noun: 'tableFile', follow: ['score'] }] } } } } } } as unknown as SemanticOperation
		const space = await workspace([STRICT, loose(['infeasible.why']), FEATURE, same])
		expect(await problems(space)).toEqual([])
	})
})
