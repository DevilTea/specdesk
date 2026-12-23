import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject, JsonValue } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { evaluateInIndex } from '../src/platform/semantic/expression-reads'
import { exportGherkin } from '../src/platform/semantic/gherkin'
import { clearNameCache } from '../src/platform/semantic/names'
import { validateNounType } from '../src/platform/semantic/noun-type'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { ruleSpecMutation } from '../src/platform/semantic/spec-mutation'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusal, refusalOf, stored, validate, write } from './support/expressions'
import { softDelete } from './support/semantic'

// 驗收依據（補格式組 1c-2 的清單裡的清單，docs/plan/phase-1.md；設計 docs/rfc/research/logic-extension.md §2.2；D498 (3)、D504、D508）：
// (1) `record` 和 list 的欄位可以是清單，直接寫或沿用 list 名詞的型別。寫錯的形狀是 A 級。
// (2) `sum`、`count`、`forall` 等的 `list` 可以寫 `{ noun, follow }`；寫 `key`、存 ID，讀回來原樣寫回存檔不變。
// (3) 清單的每一筆裡面的清單只有宣告：值照樣檢查，公式去讀就拒絕，並說明要等巢狀的量詞（D508 (1)）。
// (4) 裡面有清單的 `record` 不能整筆比（D508 (2)）：例子列只有順序不同時是檢查沒有完成。
// (5) 兩份清單各自寫的欄位不是同一種型別，要共用就引用同一個 list 名詞（D508 (3)）。
// (6) 例子列、範例資料、覆蓋、規格 mutation、Gherkin、交接、Impact、`effect` 都收得到。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const noun = (alias: string, key: string, type: unknown, rest: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'noun', alias, data: { key, title: key, definition: `${key}。`, type, ...rest } as JsonObject })
const rule = (alias: string, data: JsonObject): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } as JsonObject })
const expression = (alias: string, content: unknown) => rule(alias, { expression: content } as unknown as JsonObject)
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const given = (node: unknown) => ({ op: 'isPresent', args: [node] })
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const when = (condition: unknown, then: unknown, otherwise: unknown) => ({ op: 'if', condition, then, else: otherwise })
const ABSENT = { absent: true }
const at = (...follow: string[]) => ({ noun: 'order', follow })
const LINES = at('lines')
const GIFTS = at('gifts')
const quantity = { type: 'integer', min: '0', max: '9' }

/** 訂單有明細（自己寫的）和贈品（沿用購物車，可以沒有）；`batches` 的每一筆裡面又有明細，明細的產品是 ref。 */
const NOUNS: readonly SemanticOperation[] = [
	noun('tmp:products', 'products', { type: 'list', identity: 'id', maxItems: 3, fields: [{ key: 'id', type: { type: 'text' } }] }),
	noun('tmp:cart', 'cart', { type: 'list', identity: 'sku', maxItems: 3, fields: [{ key: 'sku', type: { type: 'text' } }, { key: 'qty', type: quantity }] }),
	noun('tmp:order', 'order', { type: 'record', fields: [
		{ key: 'total', type: { type: 'integer', min: '0', max: '99' } },
		{ key: 'lines', type: { type: 'list', identity: 'sku', maxItems: 3, fields: [{ key: 'sku', type: { type: 'text' } }, { key: 'qty', type: quantity }, { key: 'spare', type: { ...quantity, optional: true } }, { key: 'product', type: { type: 'ref', list: 'products', optional: true } }] } },
		{ key: 'gifts', type: { noun: 'cart', optional: true } },
	] }),
	noun('tmp:batches', 'batches', { type: 'list', maxItems: 3, fields: [{ key: 'n', type: quantity }, { key: 'lines', type: { type: 'list', identity: 'sku', maxItems: 2, optional: true, fields: [{ key: 'sku', type: { type: 'text' } }, { key: 'product', type: { type: 'ref', list: 'products' } }] } }] }),
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '訂單', summary: '訂單和明細。' } },
]
const RULE = expression('tmp:r', {
	formulas: {
		sum: { type: { type: 'integer' }, expression: { op: 'sum', list: LINES, of: { field: 'qty' } } },
		big: { type: { type: 'integer' }, expression: { op: 'count', list: LINES, where: op('gt', { field: 'qty' }, int(5)) } },
		gifted: { type: { noun: 'order' }, expression: { record: { total: { formula: 'sum' }, lines: LINES, gifts: { noun: 'cart' } } } },
	},
	predicates: {
		filled: { predicate: { op: 'forall', list: LINES, holds: op('gt', { field: 'qty' }, int(0)) } },
		many: { predicate: op('all', given(GIFTS), op('gt', { op: 'count', list: GIFTS }, int(1))) },
	},
})

async function workspace(extra: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...NOUNS, RULE, ...extra])
	return { engine, ids: result.aliases }
}
type Workspace = Awaited<ReturnType<typeof workspace>>
type Found = Awaited<ReturnType<typeof validate>>
const errors = (list: Found) => list.filter(item => item.level === 'error').map(item => [item.code, item.path, item.message])
const found = async ({ engine, ids }: Workspace, alias: string) => (await validate(engine)).filter(item => item.node === ids[alias])
const update = async ({ engine, ids }: Workspace, alias: string, change: (data: JsonObject) => JsonObject) => {
	const view = (await readSemanticNodeById(engine, ids[alias]!)).view!
	await write(engine, [{ op: 'update', id: ids[alias]!, data: change(view.node.data as JsonObject) }], { [ids[alias]!]: view.resource.revision })
}
const line = (sku: string, qty: number, rest: JsonObject = {}) => ({ sku, qty: String(qty), ...rest })

describe('a list as a field (1, 5; D498 (3), D508)', () => {
	const id = (n: number) => `01a2b3c4-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`
	const storage = (type: unknown) => validateNounType(type, '/type', 'storage').map(issue => issue.path)
	const field = (n: number, key: string, type: unknown) => ({ id: id(n), key, type })
	const text = { type: 'text' }

	it('takes the shape of a list noun plus optional, in a record or an item, and refuses anything else (A)', () => {
		const inner = (rest: object = {}) => ({ type: 'record', fields: [field(1, 'a', { type: 'list', fields: [field(2, 'b', text)], ...rest })] })
		expect(storage(inner({ optional: true, maxItems: 3, identity: id(2) }))).toEqual([])
		expect(storage({ type: 'list', fields: [field(3, 'c', inner())] })).toEqual([])
		expect(storage(inner({ fields: [] }))).toEqual(['/type/fields/0/type/fields'])
		expect(storage(inner({ optional: false }))).toEqual(['/type/fields/0/type/optional'])
		expect(storage(inner({ maxItems: 'x' }))).toEqual(['/type/fields/0/type'])
		expect(storage(inner({ scale: 2 }))).toEqual(['/type/fields/0/type/scale'])
		expect(storage(inner({ identity: id(9) }))).toEqual(['/type/fields/0/type/identity'])
		// ref 要在一筆裡面：裡面的清單的一筆也算。
		expect(storage(inner({ fields: [field(2, 'b', { type: 'ref', list: id(8) })] }))).toEqual([])
		let deep: unknown = text
		for (let level = 1; level <= 17; level++) deep = { type: 'list', fields: [field(level, 'a', deep)] }
		// list 名詞自己不算一層。
		expect(storage(deep)).toEqual([])
		expect(storage({ type: 'list', fields: [field(20, 'a', deep)] })).toHaveLength(1)
	})

	it('writes and reads fields and identity by key, and keeps the IDs', async () => {
		const space = await workspace()
		expect(errors(await validate(space.engine))).toEqual([])
		const before = await stored(space.engine, 'noun', space.ids['tmp:order']!)
		await update(space, 'tmp:order', data => data)
		expect(await stored(space.engine, 'noun', space.ids['tmp:order']!)).toEqual(before)
		const lines = (before.type as unknown as { fields: { id: string; type: { identity?: string; fields?: { id: string }[] } }[] }).fields[1]!.type
		expect(lines.identity).toBe(lines.fields![0]!.id)
	})

	it('two lists that each write the same fields are different types, and the error says to share one list noun (D508 (3))', async () => {
		const put = async (field: string, list: unknown) => (await found(await workspace([expression('tmp:n', { formulas: { x: { type: { noun: 'order' }, expression: { record: { total: int(1), lines: LINES, [field]: list } } } } })]), 'tmp:n')).filter(item => item.level === 'error')
		expect(await put('gifts', { noun: 'cart' })).toEqual([])
		const [wrong] = await put('lines', { noun: 'cart' })
		expect(wrong).toMatchObject({ code: 'expression.composition_invalid' })
		expect(wrong!.message).toContain('write the list as one list noun and use { noun } for the field in both places (D508)')
	})
})

describe('expressions over a list inside a record (2, 3, 4; D508)', () => {
	it('stores the list by ID, reads it back by key, and writes what it read back unchanged', async () => {
		const space = await workspace()
		const before = await stored(space.engine, 'rule', space.ids['tmp:r']!)
		const text = JSON.stringify(before.expression)
		for (const key of ['lines', 'qty', 'gifts', 'order"', 'cart']) expect(text, key).not.toContain(`"${key}`)
		const view = (await readSemanticNodeById(space.engine, space.ids['tmp:r']!)).view!
		expect(view.node.data.expression).toMatchObject({ formulas: { sum: { expression: { list: LINES, of: { field: 'qty' } } }, gifted: { expression: { record: { lines: LINES, gifts: { noun: 'cart' } } } } } })
		await update(space, 'tmp:r', data => data)
		expect((await stored(space.engine, 'rule', space.ids['tmp:r']!)).expression).toEqual(before.expression)
	})

	it('evaluates over the items, and gives a whole list inside a record', async () => {
		const { engine } = await workspace()
		const run = async (order: JsonObject) => {
			const definitions = ['sum', 'big', 'filled', 'many', 'gifted']
			const { results } = await evaluateInIndex(await indexOf(engine), { definitions, inputs: { order, cart: [line('g', 1)] } })
			return Object.fromEntries(results.map((item, index) => [definitions[index], 'value' in item ? item.value : item]))
		}
		expect(await run({ total: '9', lines: [line('a', 2), line('b', 7, { spare: '1' })] })).toEqual({ sum: '9', big: '1', filled: true, many: false, gifted: { total: '9', lines: [line('a', 2), line('b', 7, { spare: '1' })], gifts: [line('g', 1)] } })
		expect(await run({ total: '0', lines: [], gifts: [line('a', 0), line('b', 0)] })).toMatchObject({ sum: '0', big: '0', filled: true, many: true })
	})

	it('refuses to read a list inside an item, a computed list, and to compare what holds a list', async () => {
		const problem = async (predicate: unknown) => (await found(await workspace([expression('tmp:n', { predicates: { x: { predicate } } })]), 'tmp:n')).filter(item => item.level === 'error').map(item => item.message)
		const items = (holds: unknown) => ({ op: 'forall', list: 'batches', holds })
		expect((await problem(items(op('eq', { field: 'lines' }, { field: 'lines' })))).join('\n')).toMatch(/lines is a list inside each item of .*declared only/u)
		expect(await problem(items(given({ field: 'lines' })))).toEqual([])
		expect((await problem(op('eq', { noun: 'order' }, { noun: 'order' }))).join('\n')).toContain('D508')
		expect((await problem(op('eq', LINES, LINES))).join('\n')).toContain('D508')
		const refused = async (predicate: unknown) => (await refusalOf(workspace([expression('tmp:n', { predicates: { x: { predicate } } })]))).map(item => item.path)
		expect(await refused(items({ op: 'exists', list: { field: 'lines' }, holds: given({ field: 'sku' }) }))).not.toEqual([])
		expect(await refused({ op: 'exists', list: { formula: 'gifted', follow: ['lines'] }, holds: given({ field: 'sku' }) })).not.toEqual([])
		expect(await refused({ op: 'exists', list: at('nothing'), holds: given({ field: 'sku' }) })).toContain('/operations/6/data/expression/predicates/x/predicate/list/follow/0')
		expect(await refused({ op: 'exists', list: LINES, holds: given({ field: 'nothing' }) })).toEqual(['/operations/6/data/expression/predicates/x/predicate/holds/args/0/field'])
	}, 30_000)

	it('names the whole path of a list or a field of an item that is not given (D)', async () => {
		const missing = async (predicate: unknown) => (await found(await workspace([expression('tmp:n', { predicates: { x: { predicate } } })]), 'tmp:n')).map(item => [item.code, item.missing])
		expect(await missing(op('gt', { op: 'count', list: GIFTS }, int(1)))).toEqual([['formula.value_absent', 'order.gifts']])
		expect(await missing({ op: 'forall', list: LINES, holds: op('gt', { field: 'spare' }, int(1)) })).toEqual([['formula.value_absent', 'order.lines.spare']])
		expect(await missing({ op: 'forall', list: LINES, holds: op('all', given({ field: 'spare' }), op('gt', { field: 'spare' }, int(1))) })).toEqual([])
		expect(await missing(op('all', given(GIFTS), op('gt', { op: 'count', list: GIFTS }, int(1))))).toEqual([])
	}, 30_000)
})

describe('examples, example data and reports (6; D312, D487, D508)', () => {
	const COLUMNS = { inputs: ['order', 'cart'], expects: ['sum', 'gifted', 'filled'] }
	const ORDER = { total: '3', lines: [line('a', 1), line('b', 2)] }
	const CART = [line('g', 1), line('h', 1)]
	const ROW = { title: '兩筆', source: 'requirement', values: { order: ORDER, cart: CART }, expect: { sum: '3', gifted: { ...ORDER, gifts: CART }, filled: true } }
	const scenario = (rows: readonly unknown[], columns: JsonObject = COLUMNS, demonstrates = 'tmp:r', given = '訂單是 {{value:order}}'): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '訂單', given: [given], when: ['計算'], then: ['看到結果'], demonstrates: [demonstrates], examples: { ...columns, rows } } as unknown as JsonObject })
	const rowFindings = async (rows: readonly unknown[], columns?: JsonObject) => (await found(await workspace([scenario(rows, columns)]), 'tmp:s')).filter(item => item.code.startsWith('example.') && item.path?.startsWith('/examples/rows'))

	it('computes rows and keeps what was written; items in another order are neither a match nor a mismatch (D508 (2))', async () => {
		expect(await rowFindings([ROW])).toEqual([])
		const space = await workspace([scenario([ROW])])
		const before = await stored(space.engine, 'scenario', space.ids['tmp:s']!)
		await update(space, 'tmp:s', data => data)
		expect(await stored(space.engine, 'scenario', space.ids['tmp:s']!)).toEqual(before)
		const expecting = async (gifted: unknown) => (await rowFindings([{ ...ROW, expect: { ...ROW.expect, gifted } }])).map(item => [item.level, item.code, (item as { kind?: string }).kind])
		expect(await expecting({ ...ORDER, gifts: [...CART].reverse() })).toEqual([['advisory', 'example.evaluation_incomplete', 'checkIncomplete']])
		expect(await expecting({ ...ORDER, gifts: [CART[0]] })).toEqual([['advisory', 'example.mismatch', 'knownContradiction']])
		expect(await expecting({ ...ORDER, gifts: [CART[0], { sku: 'h', qty: '1.0' }] })).toEqual([])
		expect(await expecting(ORDER)).toEqual([['advisory', 'example.mismatch', 'knownContradiction']])
	}, 30_000)

	it('reports a wrong value at its place in the list, and checks identities and refs there', async () => {
		const columns = { inputs: ['order', 'products'], expects: [] }
		const at = async (order: unknown, products: unknown = [{ id: 'p' }]) => (await rowFindings([{ source: 'requirement', values: { order, products }, expect: {} }], columns)).map(item => [item.code, item.path!.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, '<id>'), item.message] as const)
		const base = '/examples/rows/0/values/<id>'
		expect(await at({ total: '1', lines: [line('a', 1, { product: 'p' })] })).toEqual([])
		expect((await at({ total: '1', lines: [line('a', 1), line('b', 99)] })).map(item => item.slice(0, 2))).toEqual([['example.input_out_of_range', `${base}/<id>/1/<id>`]])
		expect((await at({ total: '1', lines: [{ sku: 'a' }] })).map(item => item.slice(0, 2))).toEqual([['example.value_invalid', `${base}/<id>/0`]])
		expect((await at({ total: '1', lines: 'x' })).map(item => item.slice(0, 2))).toEqual([['example.value_invalid', `${base}/<id>`]])
		expect((await at({ total: '1' })).map(item => item.slice(0, 2))).toEqual([['example.value_invalid', base]])
		expect((await at({ total: '1', lines: ['a', 'b', 'c', 'd'].map(sku => line(sku, 1)) })).map(item => item.slice(0, 2))).toEqual([['example.input_out_of_range', `${base}/<id>`]])
		const [twice] = await at({ total: '1', lines: [line('a', 1), line('a', 2)] })
		expect(twice!.slice(0, 2)).toEqual(['example.value_invalid', `${base}/<id>/1/<id>`])
		expect(twice![2]).toContain('of order.lines')
		const [dangling] = await at({ total: '1', lines: [line('a', 1), line('b', 1, { product: 'q' })] })
		expect(dangling!.slice(0, 2)).toEqual(['example.value_invalid', `${base}/<id>/1/<id>`])
		expect(dangling![2]).toContain('The ref product of item 1 of order.lines is "q"')
	}, 60_000)

	it('checks the lists inside the items of a list, which formulas cannot read (D508 (1))', async () => {
		const { engine, ids } = await workspace()
		const fixture = async (name: string, alias: string, value: unknown) => (await engine.collection('fixture').create({ name, noun: ids[alias]!, value: value as JsonObject })).id
		const batch = (...lines: unknown[]) => ({ n: '1', lines })
		const good = await fixture('好的', 'tmp:batches', [batch({ sku: 'a', product: 'p' }), batch({ sku: 'a', product: 'p' }), { n: '2' }])
		const bad = await fixture('少了產品', 'tmp:batches', [batch({ sku: 'a' })])
		const twice = await fixture('重複', 'tmp:batches', [batch({ sku: 'a', product: 'p' }, { sku: 'a', product: 'p' })])
		const order = await fixture('訂單', 'tmp:order', { total: '1', lines: [line('a', 1), line('a', 1)] })
		const all = (await validate(engine)).filter(item => item.file?.startsWith('fixtures/'))
		const of = (id: string) => all.filter(item => item.file === `fixtures/${id}.json`).map(item => [item.level, item.code, item.path])
		expect(of(good)).toEqual([])
		expect(of(bad)).toEqual([['error', 'fixture.value_mismatch', '/value/0/lines/0/product']])
		expect(of(twice)).toEqual([['error', 'fixture.value_mismatch', '/value/0/lines/1/sku']])
		expect(of(order)).toEqual([['error', 'fixture.value_mismatch', '/value/lines/1/sku']])
		// 例子列引用範例資料時，才看它指向別的 list 的 ref。
		const used = await write(engine, [expression('tmp:c', { formulas: { size: { type: { type: 'integer' }, expression: { op: 'count', list: 'batches' } } } }), scenario([{ source: 'requirement', values: { batches: { fixture: good }, products: [] }, expect: { size: '3' } }], { inputs: ['batches', 'products'], expects: ['size'] }, 'tmp:c', '有批次')].map(item => JSON.parse(JSON.stringify(item).replaceAll('"tmp:f"', JSON.stringify(ids['tmp:f']))) as SemanticOperation))
		const rows = (await validate(engine)).filter(item => item.node === used.aliases['tmp:s'] && item.path?.startsWith('/examples/rows'))
		expect(rows.map(item => item.message).join('\n')).toContain('The ref product of item 0 of batches[0].lines is "p"')
	}, 30_000)

	it('exports lists in Gherkin and gives their JSON Schema', async () => {
		const { engine, ids } = await workspace([scenario([ROW])])
		expect((await exportGherkin(engine, { id: ids['tmp:f']! })).files.map(item => item.content).join('\n')).toContain('訂單是 {"total":"3","lines":[{"sku":"a","qty":"1"},{"sku":"b","qty":"2"}]}')
		const view = (await readSemanticNodeById(engine, ids['tmp:order']!)).view!
		expect(view.noun!.jsonSchema).toMatchObject({ type: 'object', required: ['total', 'lines'], properties: { lines: { type: 'array', maxItems: 3, items: { required: ['sku', 'qty'] } }, gifts: { type: 'array', items: { required: ['sku', 'qty'] } } } })
		// 只有宣告的是清單的每一筆裡面的清單（D508 (1)），`record` 名詞裡的讀得到。
		expect(view.noun).not.toHaveProperty('declaredOnly')
		expect((await readSemanticNodeById(engine, ids['tmp:batches']!)).view!.noun!.declaredOnly).toEqual(['lines'])
	})

	it('lists an optional list as an end, suggests a row, and finds what no row would notice', async () => {
		const { engine, ids } = await workspace([scenario([{ ...ROW, values: { ...ROW.values, order: { ...ORDER, gifts: CART } } }])])
		const uncovered = (await computeCoverage(await indexOf(engine))).findings.filter(item => item.code === 'example.boundary_uncovered' && item.nodeId === ids['tmp:r'])
		const gifts = uncovered.find(item => item.message.includes('order.gifts without a value'))!
		const suggested = gifts.suggestions!.map(item => item.values[ids['tmp:order']!] as JsonObject)
		expect(suggested).toHaveLength(1)
		expect(suggested[0]).toHaveProperty('lines')
		expect(suggested[0]).not.toHaveProperty('gifts')
		const run = async (rows: readonly unknown[], columns?: JsonObject) => {
			const space = await workspace([scenario(rows, columns)])
			return ruleSpecMutation(await indexOf(space.engine), space.ids['tmp:r']!)
		}
		const full = await run([ROW])
		expect(full.counts.killed).toBeGreaterThan(0)
		expect((await run([{ ...ROW, expect: { sum: '3' } }], { ...COLUMNS, expects: ['sum'] })).counts.killed).toBeLessThan(full.counts.killed)
	}, 60_000)

	it('hands off the list noun a field takes its type from, and reaches it in Impact', async () => {
		const { engine, ids } = await workspace([scenario([ROW])])
		const index = await indexOf(engine)
		const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { kind: 'branch', name: 'main' }, scope: ids['tmp:r']!, gitCommit: 'commit-1', revisionOf: () => undefined, threads: async () => [] } as unknown as Parameters<typeof buildHandoffContext>[0])
		expect(context.nouns.map(item => item.key).sort()).toEqual(['cart', 'order', 'products'])
		expect(context.definitions.find(item => item.key === 'sum')!.text).toContain('order.lines')
		const affected = computeImpact(index, [ids['tmp:cart']!], PRODUCT_IMPACT_POLICY).map(item => item.id)
		for (const alias of ['tmp:order', 'tmp:r']) expect(affected, alias).toContain(ids[alias])
	})
})

describe('operations over lists (6; D463, D464, D495, D508)', () => {
	const outcome = (key: string, kind: string, rest: JsonObject = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...rest })
	const OPERATION: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'submit', title: '送出', outcomes: [outcome('sent', 'success', { changes: ['order'] }), outcome('refused', 'failure')] } as unknown as JsonObject }
	const guard = rule('tmp:g', { anchors: [{ operationId: 'submit', kind: 'condition', outcome: 'refused', predicate: 'hasGifts' }], expression: { predicates: { hasGifts: { predicate: given(GIFTS) } } } } as unknown as JsonObject)
	const effect = (alias: string, value: unknown): SemanticOperation => rule(alias, { anchors: [{ operationId: 'submit', kind: 'effect', outcome: 'sent' }], expression: { effects: [{ outcome: 'sent', set: { order: value } }] } } as unknown as JsonObject)
	const kept = (rest: JsonObject = {}) => ({ record: { total: at('total'), lines: LINES, ...rest } }) as unknown as JsonObject
	const codes = async (space: Workspace) => (await validate(space.engine)).filter(item => item.code.startsWith('effect.')).map(item => item.code)

	it('compares two effects around the lists they keep', async () => {
		const conflicts = async (first: unknown, second: unknown) => codes(await workspace([OPERATION, guard, effect('tmp:a', first), effect('tmp:b', second)]))
		const whole = { noun: 'order' }
		expect(await conflicts(whole, whole)).toEqual([])
		expect(await conflicts(whole, kept({ gifts: GIFTS as unknown as JsonValue }))).toEqual([])
		expect(await conflicts(kept({ gifts: GIFTS as unknown as JsonValue }), kept())).toEqual(['effect.conflict'])
		expect(await conflicts(kept(), kept({ gifts: ABSENT }))).toEqual([])
		expect(await conflicts(whole, { record: { total: int(1), lines: LINES, gifts: GIFTS } })).toEqual(['effect.conflict'])
	}, 60_000)

	it('refuses an effect that changes a list, and does not compare it', async () => {
		const space = await workspace([OPERATION, guard, effect('tmp:a', kept({ gifts: { noun: 'cart' } })), effect('tmp:b', kept())])
		const all = await validate(space.engine)
		const [error] = all.filter(item => item.node === space.ids['tmp:a'] && item.level === 'error')
		expect(error).toMatchObject({ code: 'expression.composition_invalid' })
		expect(error!.message).toContain('followUp keeps the lists inside a record as they are; write {"noun":"order","follow":["gifts"]} for this list')
		expect(all.filter(item => item.code.startsWith('effect.conflict')).map(item => item.code)).toEqual(['effect.conflict_check_incomplete'])
	}, 30_000)

	it('reports an effect that reads a list nothing guarantees, with the whole path', async () => {
		const missing = async (value: unknown, premise: readonly SemanticOperation[] = []) => (await found(await workspace([OPERATION, ...premise, effect('tmp:a', value)]), 'tmp:a')).map(item => [item.code, item.missing])
		const counted = { record: { total: { op: 'count', list: GIFTS }, lines: LINES } }
		expect(await missing(counted)).toEqual([['effect.value_absent', 'order.gifts']])
		expect(await missing(counted, [guard])).toEqual([])
		expect(await missing(kept({ gifts: GIFTS as unknown as JsonValue }))).toEqual([])
		expect(await missing({ noun: 'order' })).toEqual([])
		expect(await missing(when(given(GIFTS), { noun: 'order' }, kept()))).toEqual([])
		// 必填的整筆、必填的清單有一支沒有值：整筆不能和自己比，照樣看得出來。
		const half = when(given(GIFTS), { noun: 'order' }, ABSENT)
		expect((await missing(half)).map(([code]) => code)).toEqual(['effect.value_absent'])
		expect(await missing(half, [guard])).toEqual([])
		expect((await missing({ record: { total: int(1), lines: when(given(GIFTS), LINES, ABSENT) } })).map(([code]) => code)).toEqual(['effect.value_absent'])
	}, 60_000)

	it('computes the record after the operation, and proves what the effect keeps', async () => {
		const invariant = rule('tmp:i', { anchors: [{ operationId: 'submit', kind: 'invariant', outcome: 'sent', predicate: 'enough' }], expression: { predicates: { enough: { predicate: { op: 'forall', list: LINES, holds: op('lte', { field: 'qty' }, at('total')) } } } } } as unknown as JsonObject)
		const proof = async (total: unknown) => (await found(await workspace([OPERATION, guard, effect('tmp:a', { record: { total, lines: LINES } }), invariant]), 'tmp:i')).map(item => item.code)
		expect(await proof(at('total'))).toEqual([])
		expect(await proof(int(1))).toEqual(['anchor.effect_breaks_invariant'])
		const row = async (after: unknown) => {
			const space = await workspace([OPERATION, guard, effect('tmp:a', { record: { total: int(1), lines: LINES } }), { op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '送出', given: ['有訂單'], when: ['做 {{ref:submit}}'], then: ['送出'], demonstrates: ['tmp:g'], examples: { inputs: ['order'], expects: [{ outcome: true }, { after: 'order' }], rows: [{ source: 'requirement', values: { order: { total: '9', lines: [line('a', 1), line('b', 1)], gifts: [] } }, expect: { outcome: 'sent', 'after.order': after } }] } } as unknown as JsonObject }])
			return (await found(space, 'tmp:s')).filter(item => item.path?.startsWith('/examples/rows')).map(item => item.code)
		}
		expect(await row({ total: '1', lines: [line('a', 1), line('b', 1)] })).toEqual([])
		expect(await row({ total: '1', lines: [line('b', 1), line('a', 1)] })).toEqual(['example.evaluation_incomplete'])
		expect(await row({ total: '1', lines: [line('a', 1)] })).toEqual(['example.mismatch'])
	}, 60_000)
})

describe('operations that map a list noun whose items hold lists (6; D495, D508)', () => {
	// 每一筆有可以沒有的贈品，和裡面有必填明細的盒子。
	const BOXES = noun('tmp:boxes', 'boxes', { type: 'list', maxItems: 2, fields: [
		{ key: 'n', type: quantity },
		{ key: 'gifts', type: { noun: 'cart', optional: true } },
		{ key: 'extra', type: { noun: 'cart', optional: true } },
		{ key: 'box', type: { type: 'record', fields: [{ key: 'k', type: quantity }, { key: 'deep', type: { type: 'list', maxItems: 2, fields: [{ key: 'q', type: quantity }] } }] } },
	] })
	const OPERATION: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'pack', title: '裝箱', outcomes: [{ key: 'done', code: 'DONE', title: '好了', kind: 'success', changes: ['boxes'] }] } as unknown as JsonObject }
	const map = (set: object) => ({ op: 'map', set })
	const effect = (alias: string, set: object): SemanticOperation => rule(alias, { anchors: [{ operationId: 'pack', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { boxes: map(set) } }] } } as unknown as JsonObject)
	const property = (set: object, holds: unknown): SemanticOperation => expression('tmp:p', { predicates: { ones: { predicate: { op: 'forall', list: 'boxes', holds } } }, properties: { kept: { followUp: { boxes: map(set) }, holds: { predicate: 'ones', run: 'followUp' } } } })
	const DEEP = { field: 'box', follow: ['deep'] }
	const box = (k: unknown) => ({ box: { record: { k, deep: DEEP } } })
	const findings = async (...operations: SemanticOperation[]) => {
		const space = await workspace([BOXES, OPERATION, ...operations])
		return (await validate(space.engine)).filter(item => ['tmp:a', 'tmp:b', 'tmp:p', 'tmp:op'].some(alias => item.node === space.ids[alias])).map(item => [item.code, item.message] as const)
	}
	const codes = async (...operations: SemanticOperation[]) => (await findings(...operations)).map(([code]) => code)

	it('takes away the optional list of each item, in an effect, in two effects and in a followUp', async () => {
		const without = { gifts: ABSENT }
		expect(await codes(effect('tmp:a', without))).toEqual([])
		expect(await codes(effect('tmp:a', without), effect('tmp:b', without))).toEqual([])
		expect(await codes(effect('tmp:a', without), effect('tmp:b', { gifts: { field: 'gifts' } }))).toEqual(['effect.conflict'])
		expect(await codes(property(without, op('not', given({ field: 'gifts' }))))).toEqual([])
		expect(await codes(property({ n: int(1) }, op('not', given({ field: 'gifts' }))))).toEqual(['property.counterexample'])
	}, 60_000)

	it('changes a record field of an item around the list it keeps, and names the fields by key when it does not keep it', async () => {
		expect(await codes(effect('tmp:a', box(int(1))))).toEqual([])
		expect(await codes(effect('tmp:a', box(int(1))), effect('tmp:b', box(int(1))))).toEqual([])
		expect(await codes(effect('tmp:a', box(int(1))), effect('tmp:b', box(int(2))))).toEqual(['effect.conflict'])
		expect(await codes(effect('tmp:a', box(int(1))), effect('tmp:b', { box: { field: 'box' } }))).toEqual(['effect.conflict'])
		expect(await codes(property(box(int(1)), op('eq', { field: 'box', follow: ['k'] }, int(1))))).toEqual([])
		const said = async (set: object) => (await findings(effect('tmp:a', set))).find(([code]) => code === 'expression.composition_invalid')![1]
		expect(await said({ gifts: { field: 'extra' } })).toContain('followUp keeps the lists inside each item as they are; write {"field":"gifts"} for this list')
		expect(await said({ n: when(op('eq', { field: 'box' }, { field: 'box' }), int(1), int(2)) })).toContain('box holds a list inside each item of')
	}, 60_000)

	// 被拿掉的清單裡的 ref 不再算數：同一個結果把它指到的那一筆換了識別值也沒關係。
	it('computes the row after an effect that takes a list away and renames what its refs name', async () => {
		const uses = { type: 'list', maxItems: 2, optional: true, fields: [{ key: 'part', type: { type: 'ref', list: 'parts' } }] }
		const nouns = [
			noun('tmp:parts', 'parts', { type: 'list', identity: 'id', maxItems: 2, fields: [{ key: 'id', type: { type: 'integer', min: '0', max: '30' } }] }),
			noun('tmp:bags', 'bags', { type: 'list', maxItems: 2, fields: [{ key: 'n', type: quantity }, { key: 'uses', type: uses }] }),
			noun('tmp:bill', 'bill', { type: 'record', fields: [{ key: 'n', type: quantity }, { key: 'uses', type: uses }] }),
		]
		const move: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:move', data: { key: 'move', title: '換號', outcomes: [{ key: 'done', code: 'DONE', title: '好了', kind: 'success', changes: ['parts', 'bags', 'bill'] }] } as unknown as JsonObject }
		const row = async (set: object, after: object) => {
			const given = { parts: [{ id: '1' }], bags: [{ n: '1', uses: [{ part: '1' }] }], bill: { n: '1', uses: [{ part: '1' }] } }
			const space = await workspace([...nouns, move, rule('tmp:e', { anchors: [{ operationId: 'move', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { parts: map({ id: op('add', { field: 'id' }, int(10)) }), ...set } }] } } as unknown as JsonObject),
				{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '換號', given: ['有東西'], when: ['做 {{ref:move}}'], then: ['換好'], demonstrates: ['tmp:e'], examples: { inputs: Object.keys(given), expects: [{ outcome: true }, ...Object.keys(after).map(key => ({ after: key }))], rows: [{ source: 'requirement', values: given, expect: { outcome: 'done', ...Object.fromEntries(Object.entries(after).map(([key, value]) => [`after.${key}`, value])) } }] } } as unknown as JsonObject }])
			return (await found(space, 'tmp:s')).filter(item => item.path?.startsWith('/examples/rows')).map(item => item.code)
		}
		const bill = { record: { n: { noun: 'bill', follow: ['n'] }, uses: ABSENT } }
		expect(await row({ bags: map({ uses: ABSENT }), bill }, { bags: [{ n: '1' }], bill: { n: '1' } })).toEqual([])
		// 留著的清單照樣檢查。
		expect(await row({ bags: map({ n: int(1) }) }, { bags: [{ n: '1', uses: [{ part: '1' }] }] })).toEqual(['example.effect_out_of_range'])
	}, 60_000)

	it('says the comparison stopped at an effect that is not valid, whatever is wrong with it', async () => {
		const wrong = await findings(effect('tmp:a', { ...box({ literal: { type: 'text', value: 'x' } }) }), effect('tmp:b', box(int(1))))
		expect(wrong.map(([code]) => code).sort()).toEqual(['effect.conflict_check_incomplete', 'expression.composition_invalid'])
		expect(wrong.find(([code]) => code === 'effect.conflict_check_incomplete')![1]).toContain('is not valid for this noun, which is reported on its own')
	}, 30_000)
})

describe('lists in the type a formula writes in place (6; D466, D467, D508)', () => {
	const inPlace = (list: object) => expression('tmp:x', { formulas: { made: { type: { type: 'record', fields: [{ key: 'n', type: quantity }, { key: 'rows', type: { type: 'list', optional: true, ...list } }] }, expression: { record: { n: int(1) } } } } })

	it('reaches the list noun its ref names: Impact, the handoff, and the validation of that Rule alone', async () => {
		const space = await workspace([
			noun('tmp:uniq', 'uniq', { type: 'list', identity: 'k', fields: [{ key: 'k', type: { type: 'text' } }] }),
			noun('tmp:color', 'color', { type: 'enum', values: ['red', 'blue'] }),
			inPlace({ fields: [{ key: 'up', type: { type: 'ref', list: 'uniq' } }, { key: 'colors', type: { type: 'set', of: 'color' } }] }),
			// 只看用到這條公式的 Rule 時，公式的型別指到的名詞也要一起讀。
			expression('tmp:y', { predicates: { one: { predicate: op('gt', { formula: 'made', follow: ['n'] }, int(0)) } } }),
		])
		const { engine, ids } = space
		const focused = async (alias = 'tmp:x') => {
			const file = `semantic/rules/${ids[alias]}.json`
			clearFocusedCache()
			return engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
		}
		expect(await found(space, 'tmp:x')).toEqual([])
		expect(await focused()).toEqual([])
		expect(await focused('tmp:y')).toEqual(await found(space, 'tmp:y'))
		const index = await indexOf(engine)
		for (const alias of ['tmp:uniq', 'tmp:color']) expect(computeImpact(index, [ids[alias]!], PRODUCT_IMPACT_POLICY).map(item => item.id), alias).toContain(ids['tmp:x'])
		const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { kind: 'branch', name: 'main' }, scope: ids['tmp:x']!, gitCommit: 'commit-1', revisionOf: () => undefined, threads: async () => [] } as unknown as Parameters<typeof buildHandoffContext>[0])
		expect(context.nouns.map(item => item.key).sort()).toEqual(['color', 'uniq'])
		await softDelete(engine, 'noun', ids['tmp:uniq']!)
		const whole = await found(space, 'tmp:x')
		expect(whole.map(item => [item.level, item.code])).toEqual([['warning', 'expression.reference_deleted']])
		expect(await focused()).toEqual(whole)
	}, 30_000)

	it('reports an identity that takes a type that cannot be one, like a noun does (B)', async () => {
		const flag = noun('tmp:flag', 'flag', { type: 'boolean' })
		const list = (type: object) => ({ identity: 'up', fields: [{ key: 'up', type }] })
		expect((await found(await workspace([flag, inPlace(list({ noun: 'flag' }))]), 'tmp:x')).map(item => [item.level, item.code, item.path!.replace(/formulas\/[^/]+/u, 'formulas/*')])).toEqual([['error', 'noun.identity_type', '/expression/formulas/*/type/fields/1/type/identity']])
		expect(await found(await workspace([noun('tmp:code', 'code', { type: 'text' }), inPlace(list({ noun: 'code' }))]), 'tmp:x')).toEqual([])
	}, 30_000)
})

describe('other places that read types (6)', () => {
	it('keeps a deleted list noun as the type of the field and says so', async () => {
		const space = await workspace()
		await softDelete(space.engine, 'noun', space.ids['tmp:cart']!)
		expect((await found(space, 'tmp:order')).map(item => [item.level, item.code])).toEqual([['warning', 'noun.field_noun_deleted']])
	})

	it('a noun computed by a formula reads its list only through the formula, so the list cannot be iterated', async () => {
		const space = await workspace([
			noun('tmp:made', 'made', { noun: 'order' } as unknown as JsonObject),
		]).catch(() => undefined)
		expect(space).toBeUndefined()
	})

	it('refuses an unknown key as the identity of a list inside a record', async () => {
		expect(await refusal(workspace([noun('tmp:x', 'thing', { type: 'record', fields: [{ key: 'all', type: { type: 'list', identity: 'nope', fields: [{ key: 'a', type: { type: 'text' } }] } }] })]))).toEqual([['semantic.noun_type_invalid', '/operations/6/data/type/fields/0/type/identity']])
	})
})

describe('lists inside a record against an independent evaluator (2, 6)', () => {
	/** `r` = { a: 0–2, all: 清單, more?: 清單 }，兩份清單沿用同一個 list 名詞，最多兩筆，每一筆是 { q: 0–1, s?: 0–1 }。值直接用 JS 的物件，沒有值是省略。 */
	type Row = Readonly<{ q: number; s?: number }>
	type Rec = Readonly<{ a: number; all: readonly Row[]; more?: readonly Row[] }>
	type Tree = Readonly<{ op?: string; noun?: string; formula?: Tree; follow?: readonly ('a' | 'all' | 'more')[]; field?: 'q' | 's'; absent?: boolean; literal?: Readonly<{ value: string }>; record?: Readonly<Record<string, Tree>>; args?: readonly Tree[]; condition?: Tree; then?: Tree; else?: Tree; list?: Tree; where?: Tree; of?: Tree; holds?: Tree }>
	class Absent extends Error {}
	/** 不用平台和 bedrock 的程式。直接用到沒有的值時丟 {@link Absent}；逐筆的運算每一筆都求。 */
	const evaluate = (tree: Tree, r: Rec, row?: Row): unknown => {
		const value = (item: Tree, inside = row) => { const result = evaluate(item, r, inside); if (result === undefined) throw new Absent(); return result }
		const [first, second] = tree.args ?? []
		if (tree.absent) return undefined
		if (tree.literal) return Number(tree.literal.value)
		if (tree.record) return Object.fromEntries(Object.entries(tree.record).map(([key, item]) => [key, evaluate(item, r, row)] as const).filter(([, item]) => item !== undefined))
		if (tree.field) return row![tree.field]
		if (tree.noun) return tree.follow ? r[tree.follow[0]!] : r
		// 引用的公式：整筆算出來，必填的欄位沒有值就求不出值。
		if (tree.formula) {
			const made = complete(evaluate(tree.formula, r))
			if (made instanceof Absent) throw made
			return tree.follow ? (made as Rec)[tree.follow[0]!] : made
		}
		switch (tree.op) {
			case 'if': return evaluate(tree.condition!, r, row) ? evaluate(tree.then!, r, row) : evaluate(tree.else!, r, row)
			case 'coalesce': return evaluate(first!, r, row) ?? evaluate(second!, r, row)
			case 'isPresent': return evaluate(first!, r, row) !== undefined
			case 'not': return !evaluate(first!, r, row)
			case 'all': return evaluate(first!, r, row) && evaluate(second!, r, row)
			case 'any': return evaluate(first!, r, row) || evaluate(second!, r, row)
			case 'eq': return value(first!) === value(second!)
			case 'lt': return (value(first!) as number) < (value(second!) as number)
			case 'forall': return (value(tree.list!) as readonly Row[]).map(item => evaluate(tree.holds!, r, item)).every(Boolean)
			case 'exists': return (value(tree.list!) as readonly Row[]).map(item => evaluate(tree.holds!, r, item)).some(Boolean)
			default: {
				const found = (value(tree.list!) as readonly Row[]).map(item => tree.where && !evaluate(tree.where, r, item) ? 0 : tree.of ? value(tree.of, item) as number : 1)
				return found.reduce((sum, item) => sum + item, 0)
			}
		}
	}
	const rows: readonly Row[] = [0, 1].flatMap(q => [undefined, 0, 1].map(s => ({ q, ...(s === undefined ? {} : { s }) })))
	const lists: readonly (readonly Row[])[] = [[], ...rows.map(row => [row]), ...rows.flatMap(first => rows.map(second => [first, second]))]
	const ALL: readonly Rec[] = [0, 1, 2].flatMap(a => lists.flatMap(all => [undefined, ...lists].map(more => ({ a, all, ...(more ? { more } : {}) }))))
	const written = (value: unknown): unknown => Array.isArray(value) ? value.map(written) : typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, written(item)])) : typeof value === 'number' ? String(value) : value
	const outcomeOf = (compute: () => unknown): unknown => { try { return compute() } catch (error) { if (error instanceof Absent) return error; throw error } }
	/** 必填的欄位沒有值：整筆求不出值。 */
	const complete = (value: unknown): unknown => value === undefined || value instanceof Absent || (value as Partial<Rec>).a === undefined || (value as Partial<Rec>).all === undefined ? new Absent() : value

	const seeds = Number(process.env.LIST_CASES ?? 12)
	it(`gives the same values, missing values and conflicts as trying every input (${seeds} random models)`, async () => {
		let state = Number(process.env.LIST_SEED ?? 5)
		const random = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n }
		const read = (field: 'a' | 'all' | 'more'): Tree => ({ noun: 'r', follow: [field] })
		const some = (): Tree => read(random(3) ? 'all' : 'more')
		const cell = (): Tree => [{ field: 'q' }, { field: 'q' }, { field: 's' }, op('coalesce', { field: 's' }, int(0)), int(random(2)), read('a')][random(6)] as Tree
		const each = (depth: number): Tree => {
			const kind = random(depth === 0 ? 3 : 5)
			if (kind === 0) return given({ field: 's' }) as Tree
			if (kind < 3) return op(kind === 1 ? 'lt' : 'eq', cell(), cell()) as Tree
			return op(kind === 3 ? 'all' : 'any', each(0), each(0)) as Tree
		}
		const scalar = (depth: number): Tree => {
			const kind = random(depth === 0 ? 4 : 5)
			if (kind === 0) return read('a')
			if (kind === 1) return int(random(3)) as Tree
			if (kind === 2) return { op: 'count', list: some(), ...(random(2) ? { where: each(1) } : {}) }
			if (kind === 3) return { op: 'sum', list: some(), of: [{ field: 'q' }, { field: 's' }, op('coalesce', { field: 's' }, int(1))][random(3)] as Tree, ...(random(2) ? { where: each(1) } : {}) }
			return { op: 'if', condition: truth(depth - 1), then: scalar(depth - 1), else: scalar(depth - 1) }
		}
		const truth = (depth: number): Tree => {
			const kind = random(depth <= 0 ? 4 : 7)
			if (kind === 0) return given(read('more')) as Tree
			if (kind === 1) return op('lt', scalar(0), scalar(0)) as Tree
			if (kind < 4) return { op: kind === 2 ? 'forall' : 'exists', list: some(), holds: each(1) }
			if (kind === 4) return op('not', truth(depth - 1)) as Tree
			return op(kind === 5 ? 'all' : 'any', truth(depth - 1), truth(depth - 1)) as Tree
		}
		/** `free`：公式可以把一份清單放進另一個欄位；`effect` 只能照抄自己原本的那一份，或拿掉。 */
		const whole = (depth: number, free: boolean): Tree => {
			const kind = random(depth === 0 ? 3 : 4)
			if (kind === 0) return random(3) ? { noun: 'r' } : { op: 'if', condition: truth(0), then: { noun: 'r' }, else: ABSENT }
			if (kind === 3) return { op: 'if', condition: truth(depth - 1), then: whole(depth - 1, free), else: whole(depth - 1, free) }
			const more = [undefined, ABSENT, read('more'), { op: 'if', condition: truth(0), then: read('more'), else: ABSENT }, read('more')][random(5)] as Tree | undefined
			const list = free ? [read('all'), op('coalesce', read('more'), read('all')), read('more'), { op: 'if', condition: truth(0), then: read('all'), else: read('more') }][random(4)] as Tree
				: random(4) === 0 ? { op: 'if', condition: truth(0), then: read('all'), else: ABSENT } : read('all')
			return { record: { a: scalar(1), all: list, ...(more ? { more: free && random(3) === 0 ? read('all') : more } : {}) } }
		}
		const digit = (max: number) => ({ type: 'integer', min: '0', max: String(max) })
		const seen = { models: 0, conflicts: 0, absences: 0, clean: 0, values: 0, unanswered: 0, unsettled: 0 }
		for (let index = 0; index < seeds; index++) {
			const [made, first, second, test, condition] = [whole(2, true), whole(1, false), whole(1, false), truth(2), truth(1)]
			// 每三份有一份的 condition 讀公式算出的一筆：公式求不出值時 condition 也求不出值。
			const through = index % 3 === 0
			const gate: Tree = through ? op(random(2) ? 'all' : 'any', op('eq', { formula: made, follow: ['a'] }, int(random(3))), condition) as Tree : condition
			const { engine } = await expressionWorkspace(cleanup)
			const effect = (alias: string, value: unknown): SemanticOperation => rule(alias, { anchors: [{ operationId: 'run', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { r: value } }] } } as unknown as JsonObject)
			const { aliases } = await write(engine, [
				noun('tmp:items', 'items', { type: 'list', maxItems: 2, fields: [{ key: 'q', type: digit(1) }, { key: 's', type: { ...digit(1), optional: true } }] }),
				noun('tmp:r', 'r', { type: 'record', fields: [{ key: 'a', type: digit(2) }, { key: 'all', type: { noun: 'items' } }, { key: 'more', type: { noun: 'items', optional: true } }] }),
				{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '隨機', summary: '隨機的規則。' } },
				{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'run', title: '執行', outcomes: [{ key: 'done', code: 'DONE', title: '完成', kind: 'success', changes: ['r'] }, { key: 'refused', code: 'REFUSED', title: '拒絕', kind: 'failure' }] } as unknown as JsonObject },
				rule('tmp:g', { anchors: [{ operationId: 'run', kind: 'condition', outcome: 'refused', predicate: 'gate' }], expression: { predicates: { gate: { predicate: through ? op(gate.op!, op('eq', { formula: 'built', follow: ['a'] }, gate.args![0]!.args![1]), condition) : condition } } } } as unknown as JsonObject),
				expression('tmp:x', { formulas: { built: { type: { noun: 'r' }, expression: made } }, predicates: { test: { predicate: test } } }),
				effect('tmp:a', first),
				effect('tmp:b', second),
			])
			const model = JSON.stringify({ made, first, second, test, gate })
			const diagnostics = await validate(engine)
			expect(diagnostics.filter(item => item.level === 'error' && item.code !== 'effect.conflict'), model).toEqual([])
			expect(diagnostics.filter(item => item.message.includes('does not compile')), model).toEqual([])
			const missing = (alias: string, code: string, part = '') => diagnostics.some(item => item.code === code && item.node === aliases[alias] && item.path.includes(part))
			const gates = ALL.map(input => outcomeOf(() => evaluate(gate, input)))
			const inside = ALL.filter((_, position) => gates[position] === true)
			const [left, right] = [first, second].map(tree => inside.map(input => complete(outcomeOf(() => evaluate(tree, input)))))
			const built = ALL.map(input => complete(outcomeOf(() => evaluate(made, input))))
			const tests = ALL.map(input => outcomeOf(() => evaluate(test, input)))
			// 有這種輸入卻沒有找到時只能是證不出、抽樣沒有碰到；報了就一定有。
			const settle = (reported: boolean, real: boolean, where: string) => {
				if (real && !reported) seen.unsettled++
				else expect(reported, `${where} ${model}`).toBe(real)
			}
			settle(missing('tmp:x', 'formula.value_absent', '/formulas'), built.some(value => value instanceof Absent), 'built')
			settle(missing('tmp:x', 'formula.value_absent', '/predicates'), tests.some(value => value instanceof Absent), 'test')
			settle(missing('tmp:a', 'effect.value_absent'), left!.some(value => value instanceof Absent), 'a')
			settle(missing('tmp:b', 'effect.value_absent'), right!.some(value => value instanceof Absent), 'b')
			const differs = left!.some((value, position) => !(value instanceof Absent) && !(right![position] instanceof Absent) && JSON.stringify(sorted(value)) !== JSON.stringify(sorted(right![position])))
			settle(diagnostics.some(item => item.code === 'effect.conflict'), differs, 'conflict')
			// condition 有輸入求不出值時，那些輸入選到哪個結果不知道（D495 (1)）：沒有找到不一致就要說沒有比完。
			const incomplete = diagnostics.some(item => item.code === 'effect.conflict_check_incomplete')
			const unanswered = gates.some(value => value instanceof Absent)
			if (unanswered && !diagnostics.some(item => item.code === 'effect.conflict')) expect(incomplete, `unanswered ${model}`).toBe(true)
			if (incomplete) expect(unanswered || left!.every((value, position) => value instanceof Absent || right![position] instanceof Absent), `incomplete ${model}`).toBe(true)
			if (unanswered) seen.unanswered++
			const source = await indexOf(engine)
			const used = JSON.stringify([made, test]).includes('"noun":"r"')
			for (let sample = 0; sample < 6; sample++) {
				const position = random(ALL.length)
				const { results, diagnostics: refused } = await evaluateInIndex(source, { definitions: ['built', 'test'], inputs: used ? { r: written(ALL[position]) as JsonObject } : {} })
				expect(refused, model).toEqual([])
				for (const [result, expected] of [[results[0], built[position]], [results[1], tests[position]]] as const) {
					if (expected instanceof Absent) expect(result, model).toMatchObject({ status: 'failed', code: 'VALUE_ABSENT' })
					else {
						expect(result, model).toMatchObject({ status: 'value' })
						expect((result as { value: unknown }).value, model).toEqual(written(expected))
					}
					seen.values++
				}
			}
			seen.models++
			if (differs) seen.conflicts++
			if ([...left!, ...right!, ...built].some(value => value instanceof Absent)) seen.absences++
			else seen.clean++
		}
		if (process.env.LIST_CASES) process.stderr.write(`${JSON.stringify(seen)}\n`)
		expect(seen.unsettled, JSON.stringify(seen)).toBeLessThan(seen.models / 2)
		for (const count of [seen.conflicts, seen.absences, seen.clean]) expect(count, JSON.stringify(seen)).toBeGreaterThan(0)
	}, 120_000)
	const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted) : typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([key, item]) => [key, sorted(item)])) : value
})
