import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { DANGLING_LINK_CODES } from '../src/platform/handoff/readiness'
import { computeImpact } from '../src/platform/impact/impact'
import { validateAnchorsField } from '../src/platform/semantic/anchors'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { featurePage } from '../src/platform/semantic/feature-page'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { ruleReadingExample } from '../src/platform/semantic/rule-reading'
import { indexSemanticSource, indexWorld } from '../src/platform/semantic/index-contributors'
import { traceabilityView } from '../src/platform/semantic/traceability-view'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusalOf, stored, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'
import { softDelete } from './support/semantic'

// 驗收依據（補格式組 1c-3b 的錨點 `shape`，docs/plan/phase-1.md；設計 docs/rfc/research/logic-extension.md §2.4；D264、D472、D508 (1)）：
// (1) Rule 可以錨在名詞的欄位上：`{ nounId, kind: "shape", fields }`；寫錯的形狀是 A 級，MCP 寫 `key` 的路徑、存 ID，讀回來原樣寫回，存檔不變；改名不影響。
// (2) 指到不存在的欄位：寫入時解析不到就拒絕，之後才被拿掉的是 B 級；名詞已刪除是警告。
// (3) 依據「形狀」：欄位都存在是結構正確；每個欄位都有合形狀的範例資料或例子列用到是例子求值一致；不合形狀的範例不算。清單每一筆裡面的清單（「只有宣告」）也檢查。
// (4) 覆蓋、追溯矩陣、Feature 頁、交接、Impact 都算得到這條 Rule，依據只有形狀的另外數。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const noun = (alias: string, key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias, data: { key, title: key, definition: `${key}。`, type } as JsonObject })
const rule = (alias: string, data: object): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } as unknown as JsonObject })
const shape = (fields: readonly unknown[], nounId = 'tableFile') => ({ nounId, kind: 'shape', fields })
const text = { type: 'text' }

/** 決策表的檔案：每一筆不可能的組合有理由，例子裡有一串步驟（清單裡的清單，只有宣告）。 */
const NOUNS: readonly SemanticOperation[] = [
	noun('tmp:meta', 'fileMeta', { type: 'record', fields: [{ key: 'author', type: { ...text, optional: true } }, { key: 'version', type: { type: 'integer', min: '0', max: '99' } }] }),
	noun('tmp:file', 'tableFile', { type: 'record', fields: [
		{ key: 'title', type: text },
		{ key: 'meta', type: { noun: 'fileMeta' } },
		{ key: 'infeasible', type: { type: 'list', identity: 'id', maxItems: 3, fields: [{ key: 'id', type: text }, { key: 'why', type: text }, { key: 'note', type: { ...text, optional: true } }, { key: 'steps', type: { type: 'list', identity: 'id', maxItems: 3, fields: [{ key: 'id', type: text }, { key: 'code', type: { type: 'integer' } }] } }] } },
	] }),
	noun('tmp:plain', 'plain', { type: 'integer' }),
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '檔案', summary: '檔案的形狀。' } },
]
const FILE = { title: 'a', meta: { version: '1' }, infeasible: [{ id: 'x', why: '不可能', steps: [] }] }

async function workspace(extra: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...NOUNS, ...extra])
	return { engine, ids: result.aliases }
}
type Workspace = Awaited<ReturnType<typeof workspace>>
const view = async ({ engine, ids }: Workspace, alias: string) => (await readSemanticNodeById(engine, ids[alias]!)).view!
const update = async (space: Workspace, alias: string, change: (data: JsonObject) => unknown) => {
	const read = await view(space, alias)
	await write(space.engine, [{ op: 'update', id: space.ids[alias]!, data: change(read.node.data as JsonObject) as JsonObject }], { [space.ids[alias]!]: read.resource.revision })
}
const fixture = ({ engine, ids }: Workspace, value: unknown, alias = 'tmp:file') => engine.collection('fixture').create({ name: '範例', noun: ids[alias]!, value } as JsonObject)
const codes = async ({ engine, ids }: Workspace, alias = 'tmp:r') => (await validate(engine)).filter(item => item.node === ids[alias]).map(item => [item.level, item.code, item.path])
const coverage = async (space: Workspace) => computeCoverage(await indexOf(space.engine))
const evidence = async (space: Workspace, alias = 'tmp:r') => (await coverage(space)).rows.find(row => row.nodeId === space.ids[alias])!.evidence.filter(item => item.kind === 'shape')
const scenario = (inputs: readonly unknown[], rows: readonly object[], expects: readonly unknown[] = []): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '檔案', given: ['有檔案'], when: ['讀'], then: ['讀得到'], demonstrates: ['tmp:other'], examples: { inputs, expects, rows: rows.map(row => ({ source: 'requirement', ...Object.fromEntries(['values', 'expect'].map(side => [side, Object.fromEntries(Object.entries(row).filter(([name]) => (name === 'copy' || name.startsWith('after.')) === (side === 'expect')))])) })) } } as unknown as JsonObject })

describe('the format (1; D472)', () => {
	const id = (n: number) => `01a2b3c4-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`
	const issues = (...anchors: unknown[]) => validateAnchorsField({ anchors }).map(issue => [issue.code, issue.path])
	const good = { nounId: id(1), kind: 'shape', fields: [[id(2)], [id(3), id(4)]] }

	it('takes field paths of a noun, and refuses a wrong shape (A)', () => {
		expect(issues(good)).toEqual([])
		for (const [change, field] of [[{ nounId: 'tableFile' }, 'nounId'], [{ kind: 'data' }, 'kind'], [{ kind: undefined }, 'kind'], [{ fields: undefined }, 'fields'], [{ fields: [] }, 'fields'], [{ fields: 'why' }, 'fields'], [{ fields: ['why'] }, 'fields'], [{ fields: [[]] }, 'fields'], [{ fields: [[id(2)], [id(2)]] }, 'fields'], [{ lifecycleId: id(5) }, 'lifecycleId'], [{ operationId: id(5) }, 'operationId'], [{ predicate: id(5) }, 'predicate'], [{ outcome: id(5) }, 'outcome']] as const)
			expect(issues({ ...good, ...change }).map(item => item[1]), JSON.stringify(change)).toEqual([`/anchors/0/${field}`])
		expect(issues({ kind: 'shape', fields: [[id(2)]] })).toEqual([['semantic.required', '/anchors/0/nounId']])
		// 同一條 Rule 對一個名詞只寫一筆；別的錨點不收 `fields`。
		expect(issues(good, { ...good, fields: [[id(9)]] })).toEqual([['semantic.duplicate_anchor', '/anchors/1']])
		expect(issues(good, { ...good, nounId: id(8) })).toEqual([])
		expect(issues({ lifecycleId: id(5), event: id(6), kind: 'data', fields: [[id(2)]] })).toEqual([['semantic.unknown_field', '/anchors/0/fields']])
	})
})

describe('writing and reading (1, 2)', () => {
	it('stores IDs, whatever way the names are written, and writes back what it read unchanged', async () => {
		const space = await workspace([rule('tmp:r', { anchors: [shape(['title', 'Infeasible.WHY', 'meta.version', 'infeasible.steps.code'], 'TABLEfile')] }), rule('tmp:alias', { anchors: [shape(['title'], 'tmp:file')] })])
		expect((await validate(space.engine)).filter(item => item.level === 'error')).toEqual([])
		const before = await stored(space.engine, 'rule', space.ids['tmp:r']!)
		const anchor = (before.anchors as unknown as { nounId: string; fields: string[][] }[])[0]!
		expect([anchor.nounId, anchor.fields.map(path => path.length)]).toEqual([space.ids['tmp:file'], [1, 2, 2, 3]])
		expect(JSON.stringify(anchor.fields)).not.toMatch(/title|why|version/iu)
		expect((await view(space, 'tmp:r')).node.data.anchors).toEqual([{ nounId: space.ids['tmp:file'], kind: 'shape', fields: ['title', 'infeasible.why', 'meta.version', 'infeasible.steps.code'] }])
		await update(space, 'tmp:r', data => ({ ...data, statement: '改了文字。' }))
		expect((await stored(space.engine, 'rule', space.ids['tmp:r']!)).anchors).toEqual(before.anchors)
		await update(space, 'tmp:file', data => JSON.parse(JSON.stringify(data).replace('"key":"why"', '"key":"reason"')))
		expect(JSON.stringify((await view(space, 'tmp:r')).node.data.anchors)).toContain('infeasible.reason')
		expect(await codes(space)).toEqual([])
	})

	it('refuses a name that does not resolve, and says which fields there are', async () => {
		for (const [anchor, path, message] of [
			[shape(['title', 'infeasible.because']), 'fields/1', /infeasible\.because.*title, meta, meta\.author, meta\.version, infeasible, infeasible\.id, infeasible\.why/u],
			[shape(['title.x']), 'fields/0', /title\.x/u],
			[shape(['x'], 'plain'), 'fields/0', /its type has no fields/u],
			[shape(['title', 'TITLE']), 'fields/1', /twice/u],
			[shape(['title'], 'nothing'), 'nounId', /a shape anchor names the noun/u],
		] as const) {
			const refused = await refusalOf(workspace([rule('tmp:r', { anchors: [anchor] })]))
			expect(refused.map(item => item.path)).toEqual([`/operations/${NOUNS.length}/data/anchors/0/${path}`])
			expect(refused[0]!.message).toMatch(message)
		}
	})

	it('refuses the same field written once by name and once by ID', async () => {
		const space = await workspace([rule('tmp:r', { anchors: [shape(['title'])] })])
		const id = ((await stored(space.engine, 'rule', space.ids['tmp:r']!)).anchors as unknown as { fields: string[][] }[])[0]!.fields[0]!
		expect((await refusalOf(write(space.engine, [{ op: 'create', kind: 'rule', alias: 'tmp:two', data: { parent: space.ids['tmp:f']!, statement: '兩次。', anchors: [shape(['title', id])] } } as unknown as SemanticOperation]))).map(item => item.path)).toEqual(['/operations/0/data/anchors/0/fields/1'])
	})

	it('reports a field that was removed afterwards (B), and a deleted noun as a warning; neither is evidence', async () => {
		const space = await workspace([rule('tmp:r', { anchors: [shape(['title', 'infeasible.note'])] })])
		await update(space, 'tmp:file', (data) => {
			const type = data.type as unknown as { fields: { key: string; type: { fields: { key: string }[] } }[] }
			const list = type.fields.find(field => field.key === 'infeasible')!
			list.type.fields = list.type.fields.filter(field => field.key !== 'note')
			return data
		})
		expect(await codes(space)).toEqual([['error', 'anchor.field_missing', '/anchors/0/fields/1']])
		expect((await coverage(space)).rows[0]).toMatchObject({ status: 'gap', evidence: [] })
		// 解析不到的那一項讀出來是 ID，原樣寫回存檔不變。
		const before = await stored(space.engine, 'rule', space.ids['tmp:r']!)
		await update(space, 'tmp:r', data => ({ ...data, statement: '改了文字。' }))
		expect((await stored(space.engine, 'rule', space.ids['tmp:r']!)).anchors).toEqual(before.anchors)
		const file = `semantic/rules/${space.ids['tmp:r']}.json`
		clearFocusedCache()
		const focused = await space.engine.withReadLock(() => validateResources(engineSnapshot(space.engine), PRODUCT_WORKSPACE_INDEX, [file]))
		expect(focused.map(item => item.code)).toEqual(['anchor.field_missing'])
		// 名詞也刪除之後都只是警告（D257）。
		await softDelete(space.engine, 'noun', space.ids['tmp:file']!)
		expect((await codes(space)).filter(item => item[0] === 'error')).toEqual([])
		expect((await codes(space)).map(item => item[1])).toContain('anchor.field_missing')

		const other = await workspace([rule('tmp:r', { anchors: [shape(['title'])] })])
		await softDelete(other.engine, 'noun', other.ids['tmp:file']!)
		expect((await codes(other)).map(item => item[0])).toEqual(['warning'])
		expect((await coverage(other)).rows[0]).toMatchObject({ status: 'gap', evidence: [] })
	})
})

describe('the evidence (3; D264, D508)', () => {
	it('is structure without a sample, examples once every field is used, and does not count a sample that does not fit', async () => {
		const space = await workspace([rule('tmp:r', { anchors: [shape(['infeasible.why', 'meta.author'])] })])
		const levels = async () => (await evidence(space)).map(item => item.level)
		expect(await evidence(space)).toEqual([expect.objectContaining({ level: 'structure', nounId: space.ids['tmp:file'], fields: ['infeasible.why', 'meta.author'], claim: expect.stringContaining('infeasible.why, meta.author, so only the declaration was checked') })])
		// 少了必填的 `why`；沒給的 `author`；空的清單。
		await fixture(space, { ...FILE, meta: { version: '1', author: 'me' }, infeasible: [{ id: 'x', steps: [] }] })
		await fixture(space, { ...FILE, infeasible: [] })
		expect(await levels()).toEqual(['structure'])
		await fixture(space, FILE)
		expect((await evidence(space))[0]).toMatchObject({ level: 'structure', claim: expect.stringContaining('gives meta.author, so') })
		// 每個欄位各由一份範例用到也算。
		await fixture(space, { ...FILE, infeasible: [], meta: { version: '1', author: 'me' } })
		expect(await levels()).toEqual(['examples'])
	})

	it('counts example rows: a value, example data by reference and a formula of the noun\'s type, but not a cell with an error', async () => {
		const other = rule('tmp:other', { expression: { formulas: { copy: { type: { noun: 'fileMeta' }, expression: { noun: 'fileMeta' } } } } })
		const rules = [other, rule('tmp:r', { anchors: [shape(['infeasible.why'])] }), rule('tmp:m', { anchors: [shape(['author'], 'fileMeta')] })]
		const meta = { version: '1' }
		const untitled = { meta: FILE.meta, infeasible: FILE.infeasible }
		const wrong = await workspace([...rules, scenario(['tableFile', 'fileMeta'], [{ tableFile: untitled, fileMeta: meta }])])
		expect((await codes(wrong, 'tmp:s')).filter(item => item[1] === 'example.value_invalid')).toHaveLength(1)
		expect((await evidence(wrong)).map(item => item.level)).toEqual(['structure'])
		const right = await workspace([...rules, scenario(['tableFile', 'fileMeta'], [{ tableFile: FILE, fileMeta: { ...meta, author: 'me' } }])])
		expect([...await evidence(right), ...await evidence(right, 'tmp:m')].map(item => item.level)).toEqual(['examples', 'examples'])
		// 公式的預期值也是那個形狀（輸入沒有給 `author`，只有預期值給了）。
		const expected = await workspace([...rules, scenario(['fileMeta'], [{ fileMeta: meta, copy: { ...meta, author: 'me' } }], ['copy'])])
		expect((await evidence(expected, 'tmp:m')).map(item => item.level)).toEqual(['examples'])
		const report = await coverage(right)
		const target = report.rows.find(row => row.nodeId === right.ids['tmp:r'])!.exampleTargets
		expect(target).toMatchObject({ targets: [{ kind: 'shape', path: '/anchors/0', key: 'tableFile', fields: ['infeasible.why'], result: 'passed', scenarios: [{ scenarioId: right.ids['tmp:s'], counts: { passed: 1 } }] }], counts: { passed: 1 } })
		expect(target.textOnly).toBeUndefined()

		const byFixture = await workspace(rules)
		const data = await fixture(byFixture, FILE)
		expect((await evidence(byFixture))[0]).toMatchObject({ level: 'examples', claim: expect.stringContaining('1 example data, 0 row(s)') })
		await write(byFixture.engine, [{ ...scenario(['tableFile'], [{ tableFile: { fixture: data.id } }]), data: { ...(scenario(['tableFile'], [{ tableFile: { fixture: data.id } }]) as { data: JsonObject }).data, demonstrates: [byFixture.ids['tmp:other']!] } } as SemanticOperation])
		expect((await evidence(byFixture))[0]).toMatchObject({ claim: expect.stringContaining('1 example data, 1 row(s)') })
	})

	it('checks the value of every cell itself: a column that cannot be used, a value out of range, a repeated identity', async () => {
		const meta = rule('tmp:m', { anchors: [shape(['author', 'version'], 'fileMeta')] })
		const level = async (inputs: readonly unknown[], row: object, expects: readonly unknown[]) => {
			const space = await workspace([rule('tmp:r', { anchors: [shape(['infeasible.why'])] }), meta, rule('tmp:other', { expression: { formulas: { copy: { type: { noun: 'fileMeta' }, expression: { noun: 'fileMeta' } } } } }), scenario(inputs, [row], expects)])
			return [...await evidence(space), ...await evidence(space, 'tmp:m')].map(item => item.level)
		}
		// `when` 指到兩個操作：`after` 欄不能用，例子表不檢查那一欄的值。
		const operation = (key: string): SemanticOperation => ({ op: 'create', kind: 'operation', alias: `tmp:${key}`, data: { key, title: key, outcomes: [{ key: 'done', code: 'DONE', title: '完成', kind: 'success', changes: ['fileMeta'] }] } } as unknown as SemanticOperation)
		const sample = scenario(['fileMeta'], [{ 'fileMeta': { version: '1' }, 'after.fileMeta': { version: 'abc', author: 'a' } }], [{ after: 'fileMeta' }])
		const both = { ...sample, data: { ...(sample as { data: JsonObject }).data, demonstrates: ['tmp:m'], when: ['先 {{ref:rename}} 再 {{ref:archive}}'] } } as unknown as SemanticOperation
		const unusable = await workspace([meta, operation('rename'), operation('archive'), both])
		const found = await codes(unusable, 'tmp:s')
		expect(found).toContainEqual(['error', 'example.operation_multiple', '/when'])
		expect(found.filter(item => item[2]!.startsWith('/examples/rows/'))).toEqual([])
		expect((await evidence(unusable, 'tmp:m')).map(item => item.level)).toEqual(['structure'])
		// 預期值超出宣告的範圍：例子表不報，仍然不是合型別的範例。
		expect(await level(['fileMeta'], { fileMeta: { version: '1' }, copy: { version: '100', author: 'a' } }, ['copy'])).toEqual(['structure', 'structure'])
		expect(await level(['fileMeta'], { fileMeta: { version: '1' }, copy: { version: '99', author: 'a' } }, ['copy'])).toEqual(['structure', 'examples'])
		// 同一個識別值兩筆。
		const twice = { ...FILE, infeasible: [FILE.infeasible[0], FILE.infeasible[0]] }
		const space = await workspace([rule('tmp:r', { anchors: [shape(['infeasible.why'])] })])
		await fixture(space, twice)
		expect((await evidence(space)).map(item => item.level)).toEqual(['structure'])
		expect(await level(['tableFile'], { tableFile: twice }, [])).toEqual(['structure', 'structure'])
	})

	it('does not count a cell whose ref names nothing in the row', async () => {
		const people = noun('tmp:people', 'people', { type: 'list', identity: 'id', maxItems: 3, fields: [{ key: 'id', type: text }] })
		const order = noun('tmp:order', 'order', { type: 'list', maxItems: 3, fields: [{ key: 'owner', type: { type: 'ref', list: 'tmp:people' } }] })
		const levels = async (owner: string) => {
			const space = await workspace([people, order, rule('tmp:other', {}), rule('tmp:r', { anchors: [shape(['owner'], 'order')] }), scenario(['people', 'order'], [{ people: [{ id: 'a' }], order: [{ owner }] }])])
			return (await evidence(space)).map(item => item.level)
		}
		expect(await levels('a')).toEqual(['examples'])
		expect(await levels('b')).toEqual(['structure'])
	})

	it('does not count a field given while its onlyIf does not hold', async () => {
		const discount = noun('tmp:discount', 'discount', { type: 'record', fields: [
			{ key: 'kind', type: { type: 'enum', values: [{ value: 'PERCENT' }, { value: 'AMOUNT' }] } },
			{ key: 'percent', type: { type: 'integer', onlyIf: { kind: ['PERCENT'] } } },
		] })
		const space = await workspace([discount, rule('tmp:r', { anchors: [shape(['percent'], 'discount')] })])
		await fixture(space, { kind: 'AMOUNT', percent: '5' }, 'tmp:discount')
		expect((await evidence(space)).map(item => item.level)).toEqual(['structure'])
		await fixture(space, { kind: 'PERCENT', percent: '5' }, 'tmp:discount')
		expect((await evidence(space)).map(item => item.level)).toEqual(['examples'])
	})

	it('checks a list inside an item of a list, which formulas cannot read yet', async () => {
		const space = await workspace([rule('tmp:r', { anchors: [shape(['infeasible.steps.code'])] })])
		expect((await view(space, 'tmp:file')).noun!.declaredOnly).toEqual(['infeasible.steps'])
		await fixture(space, FILE)
		expect((await evidence(space))[0]!.level).toBe('structure')
		await fixture(space, { ...FILE, infeasible: [{ id: 'x', why: 'y', steps: [{ id: 's' }] }] })
		expect((await evidence(space))[0]!.level).toBe('structure')
		await fixture(space, { ...FILE, infeasible: [{ id: 'x', why: 'y', steps: [{ id: 's', code: '1' }] }] })
		expect((await evidence(space))[0]!.level).toBe('examples')
	})
})

describe('the reports (4)', () => {
	it('counts the Rules whose evidence is only a shape apart, in the coverage, the matrix and the Feature page', async () => {
		const space = await workspace([rule('tmp:r', { anchors: [shape(['title', 'meta.version'])] }), rule('tmp:other', {}), rule('tmp:both', { anchors: [shape(['title'])] }), { op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '讀', given: ['有'], when: ['讀'], then: ['好'], demonstrates: ['tmp:both'] } }])
		const index = await indexOf(space.engine)
		const report = await computeCoverage(index)
		expect(report.summary).toMatchObject({ counted: 3, covered: 2, gaps: 1, shapeOnly: 1, byLevel: { structure: 2 }, exampleTargets: { textOnly: 1 } })
		const matrix = await traceabilityView(index, report)
		expect(matrix.rows.find(row => row.rule.id === space.ids['tmp:r'])).toMatchObject({ status: 'covered', lifecycle: [], exampleTargets: { targets: [{ kind: 'shape', result: 'not_hit', display: 'title, meta.version' }] } })
		const page = await featurePage(index, indexSemanticSource(index), space.ids['tmp:f']!, report.rows)
		expect(JSON.stringify(page)).toContain(space.ids['tmp:file'])
		expect(page.rules.find(item => item.id === space.ids['tmp:r'])).toMatchObject({ covered: true })
	})

	it('reads as the noun and its fields, and a removed field is a dangling link of the handoff', async () => {
		const space = await workspace([rule('tmp:r', { anchors: [shape(['title', 'infeasible.why'])] })])
		const index = await indexOf(space.engine)
		const data = await stored(space.engine, 'rule', space.ids['tmp:r']!)
		const read = (rule = data) => ruleReadingExample(index, indexWorld(index), indexSemanticSource(index), space.ids['tmp:r']!, rule, rule)
		expect(await read()).toEqual({ kind: 'anchor', fragments: [{ at: 'fields', nounId: space.ids['tmp:file'], nounTitle: 'tableFile', anchorKind: 'shape', fields: ['title', 'infeasible › why'] }] })
		// 手改壞的欄位沒有名稱可以寫，不當掉。
		expect(await read({ ...data, anchors: [{ nounId: space.ids['tmp:file']!, kind: 'shape', fields: [null, 'why', [], ...(data.anchors as unknown as { fields: string[][] }[])[0]!.fields.slice(0, 1)] }] })).toMatchObject({ fragments: [{ at: 'fields', fields: ['title'], missing: 3 }] })
		expect(DANGLING_LINK_CODES.has('anchor.field_missing')).toBe(true)
	})

	it('shows the names of a Lifecycle anchor that comes after a shape anchor', async () => {
		const lamp = keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never)
		const space = await workspace([{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: lamp } as unknown as SemanticOperation, rule('tmp:x', { anchors: [shape(['title']), { lifecycleId: 'tmp:lamp', event: 'turnOn', kind: 'data' }] })])
		const index = await indexOf(space.engine)
		const row = (await traceabilityView(index, await computeCoverage(index))).rows.find(item => item.rule.id === space.ids['tmp:x'])!
		expect(row.lifecycle).toEqual([expect.objectContaining({ title: '燈', display: 'turnOn' })])
	})

	it('brings the noun into the handoff, and is affected when the noun or one it takes a field from changes', async () => {
		const space = await workspace([rule('tmp:r', { anchors: [shape(['meta.version'])] })])
		const index = await indexOf(space.engine)
		const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { kind: 'branch', name: 'main' }, scope: space.ids['tmp:r']!, gitCommit: 'commit-1', revisionOf: () => undefined, threads: async () => [] } as unknown as Parameters<typeof buildHandoffContext>[0])
		expect(context.nouns.map(item => item.key).sort()).toEqual(['fileMeta', 'tableFile'])
		expect(context.items.find(item => item.ref === space.ids['tmp:r'])).toMatchObject({ evidence: [{ kind: 'shape' }] })
		for (const alias of ['tmp:file', 'tmp:meta']) expect(computeImpact(index, [space.ids[alias]!], PRODUCT_IMPACT_POLICY).map(item => item.id), alias).toContain(space.ids['tmp:r'])
		expect(computeImpact(index, [space.ids['tmp:plain']!], PRODUCT_IMPACT_POLICY).map(item => item.id)).not.toContain(space.ids['tmp:r'])
	}, 60_000)
})
