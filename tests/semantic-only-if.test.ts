import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { nounTypeLayout } from '../app/utils/spec-structured'
import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { sameDefinedType } from '../src/platform/semantic/defined-by'
import { evaluateInIndex } from '../src/platform/semantic/expression-reads'
import { exportGherkin } from '../src/platform/semantic/gherkin'
import { clearNameCache } from '../src/platform/semantic/names'
import { nounTypeFromKeyView, nounTypeKeyView, validateNounType } from '../src/platform/semantic/noun-type'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { ruleSpecMutation } from '../src/platform/semantic/spec-mutation'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusalOf, stored, validate, write } from './support/expressions'
import { softDelete } from './support/semantic'

// 驗收依據（補格式組 1c-3 的 `onlyIf`，docs/plan/phase-1.md；設計 docs/rfc/research/logic-extension.md §2.2–§2.4；D509、D498、D472、D485、D358、D374）：
// (1) list、record 的欄位可以寫 `onlyIf: { <同一筆的 enum 欄位>: [<值>] }`：是這幾個值時必填，其他時候（包括那個欄位沒有值）不能給。寫錯的形狀是 A 級；看的欄位不是 enum、
//     或沿用的名詞沒有那個值是 B 級。
// (2) 寫欄位的 `key` 和傳輸值，存 ID；讀回來原樣寫回，存檔不變；改名不影響。
// (3) 前提保證條件成立時，讀那個欄位一定有值，不報；沒有保證時照 D498 報。
// (4) 公式算出的一筆：條件成立沒有值是求不出值；不成立卻有值是超出宣告的型別。
// (5) 例子列、範例資料、Gherkin、JSON Schema、覆蓋、規格 mutation、交接、Impact 都收得到。
// (6) `effect` 改了看的欄位時照改完的那一筆看；結果和逐一試過每一種輸入的獨立求值器相同。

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
const expression = (alias: string, content: object) => rule(alias, { expression: content })
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const code = (value: string) => ({ literal: { type: 'enum', value } })
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const given = (node: unknown) => op('isPresent', node)
const when = (condition: unknown, then: unknown, otherwise: unknown) => ({ op: 'if', condition, then, else: otherwise })
const ABSENT = { absent: true }
const at = (...follow: string[]) => ({ noun: 'discount', follow })
const isKind = (value: string, node: unknown = at('kind')) => op('eq', node, code(value))

const PERCENT = { type: 'integer', min: '0', max: '100', onlyIf: { kind: ['PERCENT'] } }
const AMOUNT = { type: 'integer', min: '1', max: '50', onlyIf: { kind: ['FIXED'] } }
const KIND = { type: 'enum', values: ['PERCENT', 'FIXED', 'NONE'] }
/** 折扣：種類是百分比時才有 `percent`，是定額時才有 `amount`（設計 §2.3 的例子）；`coupons` 的種類沿用 enum 名詞，而且可以不給。 */
const NOUNS: readonly SemanticOperation[] = [
	noun('tmp:kinds', 'discountKind', KIND),
	noun('tmp:discount', 'discount', { type: 'record', fields: [{ key: 'kind', title: '種類', type: KIND }, { key: 'percent', type: PERCENT }, { key: 'amount', type: AMOUNT }] }),
	noun('tmp:coupons', 'coupons', { type: 'list', identity: 'id', maxItems: 3, fields: [{ key: 'id', type: { type: 'text' } }, { key: 'kind', type: { noun: 'discountKind', optional: true } }, { key: 'percent', type: PERCENT }, { key: 'amount', type: AMOUNT }] }),
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '折扣', summary: '折扣的規則。' } },
]
const RULE = expression('tmp:r', { formulas: {
	rate: { type: { type: 'integer' }, expression: when(isKind('PERCENT'), at('percent'), int(0)) },
	total: { type: { type: 'integer' }, expression: { op: 'sum', list: 'coupons', of: { field: 'amount' }, where: op('all', given({ field: 'kind' }), isKind('FIXED', { field: 'kind' })) } },
} })

async function workspace(extra: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...NOUNS, ...extra])
	return { engine, ids: result.aliases }
}
type Workspace = Awaited<ReturnType<typeof workspace>>
const found = async ({ engine, ids }: Workspace, alias: string) => (await validate(engine)).filter(item => item.node === ids[alias])
const codes = async (space: Workspace, alias: string) => (await found(space, alias)).map(item => [item.level, item.code])
const view = async ({ engine, ids }: Workspace, alias: string) => (await readSemanticNodeById(engine, ids[alias]!)).view!
const update = async (space: Workspace, alias: string, change: (data: JsonObject) => unknown) => {
	const read = await view(space, alias)
	await write(space.engine, [{ op: 'update', id: space.ids[alias]!, data: change(read.node.data as JsonObject) as JsonObject }], { [space.ids[alias]!]: read.resource.revision })
}

describe('types with onlyIf (1; D509, D472)', () => {
	const id = (n: number) => `01a2b3c4-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`
	const kind = { id: id(1), key: 'kind', type: { type: 'enum', values: [{ id: id(11), value: 'P' }, { id: id(12), value: 'F' }] } }
	const other = { id: id(2), key: 'other', type: { type: 'text' } }
	const field = (type: object) => ({ type: 'record', fields: [kind, other, { id: id(3), key: 'a', type }] })
	const storage = (type: unknown) => validateNounType(type, '/type', 'storage').map(issue => issue.path)
	const only = { [id(1)]: [id(11)] }

	it('goes on every kind of field, and refuses a wrong shape (A)', () => {
		for (const type of [{ type: 'boolean' }, { type: 'text' }, { type: 'set', of: id(9) }, { type: 'enum', values: [{ id: id(13), value: 'P' }] }, { type: 'record', fields: [{ ...other, id: id(4) }] }, { type: 'list', fields: [{ ...other, id: id(4) }] }, { noun: id(9) }]) expect(storage(field({ ...type, onlyIf: only })), JSON.stringify(type)).toEqual([])
		expect(storage({ ...field({ type: 'ref', list: id(8), onlyIf: only }), type: 'list' })).toEqual([])
		const at = '/type/fields/2/type/onlyIf'
		for (const [onlyIf, path] of [[{}, at], [['x'], at], [{ [id(1)]: [id(11)], [id(2)]: [id(11)] }, at], [{ [id(1)]: [] }, at], [{ [id(1)]: id(11) }, at], [{ [id(7)]: [id(11)] }, `${at}/${id(7)}`], [{ kind: [id(11)] }, `${at}/kind`], [{ [id(1)]: [id(11), id(11)] }, `${at}/${id(1)}`], [{ [id(1)]: [id(11), id(14)] }, `${at}/${id(1)}/1`], [{ [id(1)]: ['P'] }, `${at}/${id(1)}/0`]] as const) expect(storage(field({ type: 'text', onlyIf })), JSON.stringify(onlyIf)).toEqual([path])
		expect(storage(field({ type: 'text', optional: true, onlyIf: only }))).toEqual([at])
		// 名詞自己、識別欄位不行。
		expect(storage({ type: 'text', onlyIf: only })).toEqual(['/type/onlyIf'])
		expect(storage({ ...field({ type: 'text' }), onlyIf: only })).toEqual(['/type/onlyIf'])
		expect(storage({ ...field({ type: 'text', onlyIf: only }), type: 'list', identity: id(3) })).toEqual(['/type/identity'])
	})

	it('refuses fields that decide each other (A), and takes a chain', () => {
		const values = (n: number) => ({ type: 'enum', values: [{ id: id(20 + n), value: 'x' }] })
		const chain = (first: object) => ({ type: 'record', fields: [{ id: id(1), key: 'a', type: { ...values(1), ...first } }, { id: id(2), key: 'b', type: { ...values(2), onlyIf: { [id(1)]: [id(21)] } } }, { id: id(3), key: 'c', type: { ...values(3), onlyIf: { [id(2)]: [id(22)] } } }] })
		expect(validateNounType(chain({}))).toEqual([])
		expect(storage(chain({ onlyIf: { [id(3)]: [id(23)] } }))).toEqual([0, 1, 2].map(index => `/type/fields/${index}/type/onlyIf`))
		expect(storage(chain({ onlyIf: { [id(1)]: [id(21)] } }))).toEqual(['/type/fields/0/type/onlyIf'])
	})

	it('compares the condition when a noun is computed by a definition, whatever the order of the values (D485)', () => {
		const type = (onlyIf?: object) => field({ type: 'text', ...(onlyIf ? { onlyIf } : {}) }) as never
		const both = type({ [id(1)]: [id(11), id(12)] })
		expect(sameDefinedType(both, type({ [id(1)]: [id(12), id(11)] }))).toBe(true)
		expect([type(), type(only)].map(item => sameDefinedType(both, item))).toEqual([false, false])
	})

	it('writes the key and the value in the key view, and keeps the condition when either is renamed by ID', () => {
		let next = 30
		const convert = (input: unknown, existing?: unknown) => nounTypeFromKeyView(input, existing, () => id(next++)).type as { fields: { id: string; key: string; type: { values: { id: string; value: string }[]; onlyIf: object } }[] }
		const written = convert({ type: 'record', fields: [{ key: 'percent', type: { type: 'integer', onlyIf: { KIND: ['P'] } } }, { key: 'kind', type: { type: 'enum', values: ['P', 'F'] } }] })
		const [percent, governor] = written.fields
		expect(percent!.type.onlyIf).toEqual({ [governor!.id]: [governor!.type.values[0]!.id] })
		const shown = nounTypeKeyView(written) as unknown as typeof written
		expect(shown.fields[0]!.type.onlyIf).toEqual({ kind: ['P'] })
		expect(convert(shown, written)).toEqual(written)
		const renamed = convert(JSON.parse(JSON.stringify(shown).replaceAll('"kind"', '"type2"').replaceAll('"P"', '"PERCENT"')), written)
		expect(renamed.fields[0]!.type.onlyIf).toEqual(percent!.type.onlyIf)
	})
})

describe('writing and reading (1, 2; D358, D374)', () => {
	it('stores IDs, also for a value of the enum noun a field takes its type from, and writes what it read back unchanged', async () => {
		const space = await workspace()
		expect(await validate(space.engine)).toEqual([])
		for (const alias of ['tmp:discount', 'tmp:coupons']) {
			const before = await stored(space.engine, 'noun', space.ids[alias]!)
			expect(JSON.stringify(before)).not.toMatch(/onlyIf[^}]*(PERCENT|FIXED)/u)
			const type = (await view(space, alias)).node.data.type as unknown as { fields: { key: string; type: JsonObject }[] }
			expect(type.fields.filter(field => field.type.onlyIf).map(field => [field.key, field.type.onlyIf])).toEqual([['percent', { kind: ['PERCENT'] }], ['amount', { kind: ['FIXED'] }]])
			await update(space, alias, data => data)
			expect(await stored(space.engine, 'noun', space.ids[alias]!)).toEqual(before)
		}
		// 值改名後讀出新的名稱，條件不變。
		await update(space, 'tmp:kinds', data => JSON.parse(JSON.stringify(data).replace('"PERCENT"', '"PERCENTAGE"')))
		expect(JSON.stringify((await view(space, 'tmp:coupons')).node.data.type)).toContain('"onlyIf":{"kind":["PERCENTAGE"]}')
		expect(await validate(space.engine)).toEqual([])
	})

	it('refuses a value the enum does not have, and says which it has, at the place it was written', async () => {
		const fields = (kind: object) => ({ type: 'record', fields: [{ key: 'kind', type: kind }, { key: 'a', type: { type: 'text', onlyIf: { kind: ['HALF'] } } }] })
		for (const kind of [KIND, { noun: 'discountKind' }]) {
			const refused = await refusalOf(workspace([noun('tmp:x', 'thing', fields(kind))]))
			expect(refused.map(item => [item.code, item.path]), JSON.stringify(kind)).toEqual([['semantic.noun_type_invalid', '/operations/4/data/type/fields/1/type/onlyIf/kind/0']])
			expect(refused[0]!.message).toMatch(/"HALF" is not a value of .*field kind/u)
		}
	})

	it('treats the field as optional while the other one is not an enum with those values (B)', async () => {
		const read = expression('tmp:x', { formulas: { n: { type: { type: 'integer' }, expression: op('coalesce', { noun: 'thing', follow: ['a'] }, int(0)) } } })
		const thing = (kind: object) => noun('tmp:x2', 'thing', { type: 'record', fields: [{ key: 'kind', type: kind }, { key: 'a', type: { type: 'integer', onlyIf: { kind: ['PERCENT'] } } }] })
		const inline = await workspace([thing(KIND), read])
		await update(inline, 'tmp:x2', data => ({ ...data, type: { ...(data.type as JsonObject), fields: ((data.type as JsonObject).fields as JsonObject[]).map(field => field.key === 'kind' ? { ...field, type: { type: 'text' } } : { ...field, type: { type: 'integer', onlyIf: { kind: ['01a2b3c4-0000-7000-8000-000000000001'] } } }) } }))
		expect(await codes(inline, 'tmp:x2')).toEqual([['error', 'noun.only_if']])
		// 公式直接寫的型別也一樣，裡面沒有 `{ noun }` 時也要換掉壞的條件。
		const written = await workspace([expression('tmp:w', { formulas: { w: { type: { type: 'record', fields: [{ key: 'kind', type: { type: 'text' } }, { key: 'a', type: { type: 'integer', onlyIf: { kind: ['01a2b3c4-0000-7000-8000-000000000001'] } } }] }, expression: { record: { kind: { literal: { type: 'text', value: 'x' } } } } } } })])
		expect(await codes(written, 'tmp:w')).toEqual([['error', 'noun.only_if']])
		const borrowed = await workspace([thing({ noun: 'discountKind' }), read])
		await update(borrowed, 'tmp:kinds', data => ({ ...data, type: { type: 'enum', values: ['FIXED'] } }))
		expect(await codes(borrowed, 'tmp:x2')).toEqual([['error', 'noun.only_if']])
		expect(await codes(borrowed, 'tmp:coupons')).toEqual([['error', 'noun.only_if']])
		// 公式照樣編譯得過，兩種寫法都收。
		for (const space of [inline, borrowed]) {
			expect(await codes(space, 'tmp:x')).toEqual([])
			const { results } = await evaluateInIndex(await indexOf(space.engine), { definitions: ['n'], inputs: { thing: { kind: 'FIXED', a: '3' } } })
			expect(results[0]).toMatchObject({ status: 'value', value: '3' })
		}
	})

	it('reports the same on a type a formula writes in place', async () => {
		const made = (kind: string) => expression('tmp:x', { formulas: { made: { type: { type: 'record', fields: [{ key: 'kind', type: { noun: kind } }, { key: 'a', type: { type: 'integer', onlyIf: { kind: ['PERCENT'] } } }] }, expression: { record: { kind: code('PERCENT'), a: int(1) } } } } })
		const space = await workspace([made('discountKind')])
		expect(await codes(space, 'tmp:x')).toEqual([])
		const before = await stored(space.engine, 'rule', space.ids['tmp:x']!)
		expect(JSON.stringify((await view(space, 'tmp:x')).node.data)).toContain('"onlyIf":{"kind":["PERCENT"]}')
		await update(space, 'tmp:x', data => data)
		expect(await stored(space.engine, 'rule', space.ids['tmp:x']!)).toEqual(before)
		await update(space, 'tmp:kinds', data => ({ ...data, type: { type: 'enum', values: ['FIXED'] } }))
		expect((await codes(space, 'tmp:x')).map(item => item[1])).toContain('noun.only_if')
	})
})

describe('using the fields (3, 4; D498, D509)', () => {
	const missing = async (content: object) => (await found(await workspace([expression('tmp:x', content)]), 'tmp:x')).map(item => [item.level, item.code, item.missing])
	const formula = (value: unknown, type: object = { type: 'integer' }) => ({ formulas: { x: { type, expression: value } } })

	it('knows a value is there once the condition is asked, and reports it otherwise', async () => {
		expect(await codes(await workspace([RULE]), 'tmp:r')).toEqual([])
		expect(await missing(formula(at('percent')))).toEqual([['advisory', 'formula.value_absent', 'discount.percent']])
		expect(await missing(formula(when(isKind('FIXED'), at('percent'), int(0))))).toContainEqual(['advisory', 'formula.value_absent', 'discount.percent'])
		expect(await missing(formula(when(isKind('NONE'), int(0), when(isKind('FIXED'), at('amount'), at('percent')))))).toEqual([])
	})

	it('a record that a formula builds lacks what the condition asks for, or has what it rules out', async () => {
		const type = { noun: 'discount' }
		expect(await missing(formula({ record: { kind: code('PERCENT'), percent: int(5) } }, type))).toEqual([])
		expect(await missing(formula({ noun: 'discount' }, type))).toEqual([])
		expect(await missing(formula({ record: { kind: at('kind'), percent: at('percent'), amount: at('amount') } }, type))).toEqual([])
		expect((await missing(formula({ record: { kind: at('kind') } }, type))).map(item => item[1])).toEqual(['formula.value_absent'])
		const extra = await missing(formula({ record: { kind: code('NONE'), percent: int(5) } }, type))
		expect(extra.map(item => item[1])).toEqual(['formula.result_out_of_range'])
	})

	it('evaluates and says which value decides', async () => {
		const source = await indexOf((await workspace([RULE])).engine)
		const run = async (inputs: JsonObject, name = 'rate') => evaluateInIndex(source, { definitions: [name], inputs })
		expect((await run({ discount: { kind: 'PERCENT', percent: '20' } })).results[0]).toMatchObject({ value: '20' })
		expect((await run({ coupons: [{ id: 'a', kind: 'FIXED', amount: '7' }, { id: 'b' }] }, 'total')).results[0]).toMatchObject({ value: '7' })
		const refused = await run({ discount: { kind: 'FIXED', percent: '20' } })
		expect(refused.diagnostics.map(item => item.message).join('\n')).toMatch(/percent.*kind.*PERCENT/u)
		expect((await run({ coupons: [{ id: 'b', amount: '7' }] }, 'total')).diagnostics).toHaveLength(1)
	})
})

describe('examples and reports (5)', () => {
	const scenario = (rows: readonly JsonObject[]): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '折扣', given: ['折扣是 {{value:discount}}'], when: ['結帳'], then: ['算出折扣'], demonstrates: ['tmp:r'], examples: { inputs: ['discount', 'coupons'], expects: ['rate', 'total'], rows } } as unknown as JsonObject })
	const row = (discount: object, coupons: readonly object[] = [], expected: object = {}) => ({ source: 'requirement', values: { discount, coupons }, expect: expected }) as unknown as JsonObject

	it('checks each row against the condition, and computes the ones that fit', async () => {
		const good = await workspace([RULE, scenario([row({ kind: 'PERCENT', percent: '20' }, [{ id: 'a' }, { id: 'b', kind: 'FIXED', amount: '3' }], { rate: '20', total: '3' }), row({ kind: 'NONE' }, [], { rate: '0', total: '0' })])])
		expect((await found(good, 'tmp:s')).filter(item => item.path.startsWith('/examples'))).toEqual([])
		const bad = await workspace([RULE, scenario([row({ kind: 'PERCENT' }), row({ kind: 'NONE', percent: '20' }), row({ kind: 'NONE' }, [{ id: 'a', amount: '3' }])])])
		const wrong = (await found(bad, 'tmp:s')).filter(item => item.code === 'example.value_invalid')
		expect(wrong.map(item => [item.level, item.path.replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, '*')])).toEqual([['error', '/examples/rows/0/values/*'], ['error', '/examples/rows/1/values/*/*'], ['error', '/examples/rows/2/values/*/0/*']])
		expect(wrong.map(item => item.message)).toEqual([expect.stringContaining('no value for the field percent, which is given when kind is PERCENT'), expect.stringContaining('percent is given only when kind is PERCENT'), expect.stringContaining('this item has no kind')])
	})

	it('publishes a JSON Schema with the condition, and shows it next to the field', async () => {
		const space = await workspace()
		const schema = (await view(space, 'tmp:discount')).noun!.jsonSchema as object
		// 收和不收的值由套件的 only-if.unit.test.ts 用 Ajv 驗過；這裡看發布的是換成名稱之後的條件。
		const branch = (value: string, field: string) => ({ if: { properties: { kind: { enum: [value] } }, required: ['kind'] }, then: { required: [field] }, else: { properties: { [field]: false } } })
		expect(schema).toMatchObject({ required: ['kind'], additionalProperties: false, allOf: [branch('PERCENT', 'percent'), branch('FIXED', 'amount')] })
		expect(nounTypeLayout((await view(space, 'tmp:discount')).node.data.type, schema)!.fields.map(field => [field.key, field.optional, field.onlyIf])).toEqual([['kind', undefined, undefined], ['percent', undefined, { field: '種類', values: ['PERCENT'] }], ['amount', undefined, { field: '種類', values: ['FIXED'] }]])
		expect(nounTypeLayout((await view(space, 'tmp:coupons')).node.data.type, (await view(space, 'tmp:coupons')).noun!.jsonSchema)!.fields.map(field => [field.key, field.optional, field.onlyIf?.values])).toEqual([['id', undefined, undefined], ['kind', true, undefined], ['percent', undefined, ['PERCENT']], ['amount', undefined, ['FIXED']]])
	})

	it('is in the coverage, the mutants, the export, the handoff and Impact', async () => {
		const space = await workspace([RULE, scenario([row({ kind: 'PERCENT', percent: '20' }, [], { rate: '20', total: '0' })])])
		const index = await indexOf(space.engine)
		const coverage = JSON.stringify(await computeCoverage(index))
		expect(coverage).toContain('/onlyIf')
		await expect(ruleSpecMutation(index, space.ids['tmp:r']!)).resolves.toBeDefined()
		expect(JSON.stringify(await exportGherkin(space.engine, { id: space.ids['tmp:f']! }))).toContain('PERCENT')
		expect(computeImpact(index, [space.ids['tmp:kinds']!], PRODUCT_IMPACT_POLICY).map(item => item.id)).toContain(space.ids['tmp:r'])
		const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { kind: 'branch', name: 'main' }, scope: space.ids['tmp:r']!, gitCommit: 'commit-1', revisionOf: () => undefined, threads: async () => [] } as unknown as Parameters<typeof buildHandoffContext>[0])
		expect(context.nouns.map(item => item.key).sort()).toEqual(['coupons', 'discount', 'discountKind'])
		expect(JSON.stringify(context.nouns.find(item => item.key === 'discount')!.jsonSchema)).toMatch(/"then".*percent/u)
	}, 60_000)

	it('a focused validation says the same as the full one', async () => {
		const space = await workspace([expression('tmp:x', { formulas: { n: { type: { type: 'integer' }, expression: { op: 'sum', list: 'coupons', of: { field: 'amount' } } } } })])
		const file = `semantic/rules/${space.ids['tmp:x']}.json`
		clearFocusedCache()
		const focused = await space.engine.withReadLock(() => validateResources(engineSnapshot(space.engine), PRODUCT_WORKSPACE_INDEX, [file]))
		expect(focused.map(item => item.code)).toEqual(['formula.value_absent'])
		expect(focused).toEqual(await found(space, 'tmp:x'))
		await softDelete(space.engine, 'noun', space.ids['tmp:kinds']!)
		expect(await codes(space, 'tmp:coupons')).toEqual([['warning', 'noun.field_noun_deleted']])
	})
})

describe('several effects that map one list (4; D495, D509)', () => {
	const PARTS = { type: 'list', identity: 'id', maxItems: 3, fields: [{ key: 'id', type: { type: 'text' } }, { key: 'kind', type: KIND }, { key: 'percent', type: PERCENT }, { key: 'amount', type: AMOUNT }] }
	const effect = (alias: string, set: object) => rule(alias, { anchors: [{ operationId: 'run', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { parts: { op: 'map', set } } }] } })
	const model = async (sets: readonly object[], rows: readonly JsonObject[] = [], extra: readonly SemanticOperation[] = [], parts: readonly SemanticOperation[] = [noun('tmp:parts', 'parts', PARTS)]) => workspace([
		...parts,
		...extra,
		{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'run', title: '執行', outcomes: [{ key: 'done', code: 'DONE', title: '完成', kind: 'success', changes: ['parts'] }] } as unknown as JsonObject },
		...sets.map((set, index) => effect(`tmp:e${index}`, set)),
		...(rows.length > 0 ? [{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '改', given: ['有 {{value:parts}}'], when: ['執行 {{ref:run}}'], then: ['改完'], demonstrates: ['tmp:e0'], examples: { inputs: ['parts'], expects: [{ after: 'parts' }], rows } } } as unknown as SemanticOperation] : []),
	])
	const row = (before: object, after: object) => ({ source: 'requirement', values: { parts: [{ id: 'a', ...before }] }, expect: { 'after.parts': [{ id: 'a', ...after }] } }) as unknown as JsonObject
	const problems = async (space: Workspace) => (await validate(space.engine)).filter(item => /^(?:effect|example)\..*(?:absent|range|conflict|mismatch|failed|incomplete|unverifiable|invalid)/u.test(item.code)).map(item => [item.code, Object.keys(space.ids).find(alias => space.ids[alias] === item.node)])

	it('are judged on the item they make together', async () => {
		const percent = { kind: 'PERCENT', percent: '20' }
		const cleared = [{ kind: code('NONE') }, { percent: ABSENT, amount: ABSENT }]
		const filled = [{ percent: int(5), amount: ABSENT }, { kind: code('PERCENT') }]
		expect(await problems(await model(cleared, [row(percent, { kind: 'NONE' })]))).toEqual([])
		expect(await problems(await model(filled, [row({ kind: 'NONE' }, { kind: 'PERCENT', percent: '5' })]))).toEqual([])
		expect(await problems(await model([{ kind: code('NONE') }, { percent: ABSENT }, { amount: ABSENT }], [row(percent, { kind: 'NONE' })]))).toEqual([])
	})

	it('report what is missing at the one that leaves it out', async () => {
		// 兩個都沒有改的欄位由改 kind 的那一個報；有人改的欄位由改它的那一個報。
		expect(await problems(await model([{ kind: code('PERCENT') }, { amount: ABSENT }]))).toEqual([['effect.value_absent', 'tmp:e0']])
		expect(await problems(await model([{ kind: code('PERCENT') }, { percent: ABSENT, amount: ABSENT }]))).toEqual([['effect.value_absent', 'tmp:e1']])
	})

	it('do not blame one for a value that another one cannot compute', async () => {
		const extra = [noun('tmp:nn', 'nn', { type: 'integer', min: '0', max: '3', optional: true }), expression('tmp:pick', { formulas: { pick: { type: { noun: 'discountKind' }, expression: when(op('eq', { noun: 'nn' }, int(1)), code('PERCENT'), code('NONE')) } } })]
		const inPlace = when(op('eq', { noun: 'nn' }, int(1)), code('PERCENT'), code('NONE'))
		// 兩個欄位都有值時，`kind` 是哪一個都放不進型別：另外報（D519）。
		for (const own of [{ percent: int(5), amount: int(3) }, { percent: ABSENT, amount: ABSENT }]) {
			expect(await problems(await model([own, { kind: inPlace }], [], extra)), JSON.stringify(own)).toEqual(Object.hasOwn(own.percent, 'absent') ? [['effect.value_absent', 'tmp:e0'], ['effect.value_absent', 'tmp:e1']] : [['effect.result_out_of_range', 'tmp:op'], ['effect.value_absent', 'tmp:e1']])
		}
		// 求不出值的原因和那一筆無關（引用的公式）時也一樣。
		const kinds = [noun('tmp:parts', 'parts', { ...PARTS, fields: PARTS.fields.map(field => field.key === 'kind' ? { key: 'kind', type: { noun: 'discountKind' } } : field) })]
		expect(await problems(await model([{ percent: int(5), amount: int(3) }, { kind: { formula: 'pick' } }], [], extra, kinds))).not.toContainEqual(['effect.value_absent', 'tmp:e0'])
		// 公式求不出值的輸入不會蓋掉這一個自己缺的。
		expect(await problems(await model([{ percent: ABSENT, amount: ABSENT }, { kind: { formula: 'pick' } }], [], extra, kinds))).toContainEqual(['effect.value_absent', 'tmp:e0'])
	})

	it('an examples row names the one that is wrong', async () => {
		const says = async (before: object, sets: readonly object[]) => {
			const space = await model(sets, [row(before, before)])
			return (await found(space, 'tmp:s')).filter(item => /range|evaluable/u.test(item.code)).map(item => [item.code, ...['tmp:e0', 'tmp:e1'].filter(alias => item.message.includes(space.ids[alias]!))])
		}
		const before = { kind: 'PERCENT', percent: '5' }
		expect(await says(before, [{ kind: code('PERCENT') }, { percent: int(999) }])).toEqual([['example.effect_out_of_range', 'tmp:e1']])
		expect(await says(before, [{ kind: code('PERCENT') }, { percent: op('min', { field: 'amount' }, int(3)) }])).toEqual([['example.not_evaluable', 'tmp:e1']])
		// 一個單獨算不出來、合起來又是別的問題時，兩個都寫。
		expect(await says({ kind: 'NONE' }, [{ kind: code('PERCENT') }, { percent: int(999) }])).toEqual([['example.effect_out_of_range', 'tmp:e0', 'tmp:e1']])
	})

	it('a value that the condition rules out is found without an examples row (D519), and by a row that reaches it', async () => {
		const kept = [{ kind: code('NONE') }]
		expect(await problems(await model(kept))).toEqual([['effect.result_out_of_range', 'tmp:op']])
		expect(await problems(await model(kept, [row({ kind: 'PERCENT', percent: '20' }, { kind: 'NONE' })]))).toEqual(expect.arrayContaining([['effect.result_out_of_range', 'tmp:op'], ['example.effect_out_of_range', 'tmp:s']]))
	})
})

describe('operations against an independent evaluator (4, 6)', () => {
	/** 一筆 { k?: P|F|N, p（k 是 P 才有）: 0–2, q（k 是 F 或 N 才有）: 0–1 }，值直接用 JS 的物件，沒有值是省略。 */
	type Rec = Readonly<{ k?: string; p?: number; q?: number }>
	type Tree = Readonly<{ op?: string; noun?: string; field?: 'k' | 'p' | 'q'; follow?: readonly ('k' | 'p' | 'q')[]; absent?: boolean; literal?: Readonly<{ type: string; value: string }>; record?: Readonly<Record<string, Tree>>; args?: readonly Tree[]; condition?: Tree; then?: Tree; else?: Tree }>
	class Absent extends Error {}
	const evaluate = (tree: Tree, r: Rec): unknown => {
		const value = (item: Tree) => { const result = evaluate(item, r); if (result === undefined) throw new Absent(); return result }
		const [first, second] = tree.args ?? []
		if (tree.absent) return undefined
		if (tree.literal) return tree.literal.type === 'enum' ? tree.literal.value : Number(tree.literal.value)
		if (tree.record) return Object.fromEntries(Object.entries(tree.record).map(([key, item]) => [key, evaluate(item, r)] as const).filter(([, item]) => item !== undefined))
		if (tree.field) return r[tree.field]
		if (tree.noun) return tree.follow ? r[tree.follow[0]!] : r
		switch (tree.op) {
			case 'if': return evaluate(tree.condition!, r) ? evaluate(tree.then!, r) : evaluate(tree.else!, r)
			case 'coalesce': return evaluate(first!, r) ?? evaluate(second!, r)
			case 'isPresent': return evaluate(first!, r) !== undefined
			case 'not': return !evaluate(first!, r)
			case 'all': return evaluate(first!, r) && evaluate(second!, r)
			default: return value(first!) === value(second!)
		}
	}
	const wants = (value: Rec) => ({ p: value.k === 'P', q: value.k === 'F' || value.k === 'N' })
	/** 必填的沒有值時求不出值（`absent`）；不該有卻有值是 `outside`。同一筆可以兩個都是，兩件事都要報，求值說的是前者。 */
	const checked = (compute: () => unknown, required: boolean): Readonly<{ value?: Rec; outside?: boolean; absent?: true }> => {
		try {
			const value = compute() as Rec
			const wanted = wants(value)
			const outside = (!wanted.p && value.p !== undefined) || (!wanted.q && value.q !== undefined)
			if ((required && value.k === undefined) || (wanted.p && value.p === undefined) || (wanted.q && value.q === undefined)) return { absent: true, outside }
			return { value, outside }
		}
		catch (error) {
			if (error instanceof Absent) return { absent: true }
			throw error
		}
	}

	const seeds = Number(process.env.ONLY_IF_CASES ?? 12)
	it(`gives the same missing values, values outside the type and conflicts as trying every input (${seeds} random models)`, async () => {
		let state = Number(process.env.ONLY_IF_SEED ?? 3)
		const random = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n }
		const seen = { absent: 0, outside: 0, conflicts: 0, clean: 0, unsettled: 0 }
		for (let index = 0; index < seeds; index++) {
			// 奇數份是 list 的 `map`（讀 `{ field }`），偶數份是 `record` 名詞；每三份有一份的 `k` 可以不給。
			const [list, required] = [index % 2 === 1, index % 3 !== 0]
			const read = (key: 'k' | 'p' | 'q'): Tree => list ? { field: key } : { noun: 'r', follow: [key] }
			const isIn = (value: string) => op('eq', read('k'), code(value)) as Tree
			const test = (depth: number): Tree => {
				const kind = random(depth === 0 ? 3 : 5)
				if (kind === 0) return given(read(random(2) ? 'p' : 'q')) as Tree
				if (kind < 3) return (required || random(3) ? op('all', given(read('k')), isIn('PFN'[random(3)]!)) : isIn('PFN'[random(3)]!)) as Tree
				return (kind === 3 ? op('not', test(0)) : op('all', test(0), test(0))) as Tree
			}
			const either = (make: () => Tree): Tree => random(3) ? make() : { op: 'if', condition: test(1), then: make(), else: make() }
			const governor = () => either(() => random(3) ? code('PFN'[random(3)]!) as Tree : required || random(2) ? read('k') : ABSENT)
			const part = (key: 'p' | 'q') => either(() => [ABSENT, read(key), read(key), int(random(2)), op('coalesce', read(key), int(1))][random(5)] as Tree)
			const whole = (): Tree => ({ record: { k: governor(), p: part('p'), q: part('q') } })
			const change = (): Tree => {
				if (!list) return random(4) ? whole() : { op: 'if', condition: test(1), then: { noun: 'r' }, else: whole() }
				const set = { ...(random(4) ? { k: governor() } : {}), ...(random(3) ? { p: part('p') } : {}), ...(random(3) ? { q: part('q') } : {}) }
				return { record: Object.keys(set).length > 0 ? set : { p: part('p') } }
			}
			const [first, second, made] = [change(), change(), list ? undefined : whole()]
			const wanted = 'PFN'[random(3)]!
			const gateOf = (k: unknown) => op('all', given(k), op('eq', k, code(wanted)))
			const digit = (max: number, values: readonly string[]) => ({ type: 'integer', min: '0', max: String(max), onlyIf: { k: values } })
			const fields = [{ key: 'k', type: { type: 'enum', values: ['P', 'F', 'N'], ...(required ? {} : { optional: true }) } }, { key: 'p', type: digit(2, ['P']) }, { key: 'q', type: digit(1, ['F', 'N']) }]
			const { engine } = await expressionWorkspace(cleanup)
			const effect = (alias: string, tree: Tree): SemanticOperation => rule(alias, { anchors: [{ operationId: 'run', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { r: list ? { op: 'map', set: tree.record } : tree } }] } })
			const { aliases } = await write(engine, [
				noun('tmp:r', 'r', list ? { type: 'list', maxItems: 2, fields } : { type: 'record', fields }),
				{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '隨機', summary: '隨機的規則。' } },
				{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'run', title: '執行', outcomes: [{ key: 'done', code: 'DONE', title: '完成', kind: 'success', changes: ['r'] }, ...(made ? [{ key: 'refused', code: 'REFUSED', title: '拒絕', kind: 'failure' }] : [])] } as unknown as JsonObject },
				// condition 讀公式算出的一筆：公式求不出值，或算出的不合宣告時，condition 也求不出值。
				...(made ? [rule('tmp:g', { anchors: [{ operationId: 'run', kind: 'condition', outcome: 'refused', predicate: 'gate' }], expression: { predicates: { gate: { predicate: gateOf({ formula: 'built', follow: ['k'] }) } } } })] : []),
				effect('tmp:a', first), effect('tmp:b', second),
				...(made ? [expression('tmp:x', { formulas: { built: { type: { noun: 'r' }, expression: made } } })] : []),
			])
			const model = JSON.stringify({ required, first, second, made })
			const diagnostics = await validate(engine)
			expect(diagnostics.filter(item => item.level === 'error' && item.code !== 'effect.conflict' && item.kind !== 'knownContradiction'), model).toEqual([])
			const inputs: readonly Rec[] = [...[0, 1, 2].map(p => ({ k: 'P', p })), ...['F', 'N'].flatMap(k => [0, 1].map(q => ({ k, q }))), ...(required ? [] : [{}])]
			const reported = (alias: string, name: string) => diagnostics.some(item => item.code === name && item.node === aliases[alias])
			// 有這種輸入卻沒有找到時只能是證不出、抽樣沒有碰到；報了就一定有。
			const settle = (told: boolean, real: boolean, where: string) => {
				if (real && !told) seen.unsettled++
				else expect(told, `${where} ${model}`).toBe(real)
			}
			const run = (tree: Tree) => inputs.map(input => checked(() => evaluate(tree, input), required))
			// list 的兩個 `effect` 照合起來的那一筆看（D495 (2)），缺的欄位算在改它的那一個；兩個都沒改的算在改 k 的那一個。
			const mapped = (tree: Tree, other: Tree) => inputs.map((input): ReturnType<typeof checked> => {
				const [own, joint] = [tree.record!, { ...other.record!, ...tree.record! }]
				const value = (key: 'k' | 'p' | 'q') => Object.hasOwn(joint, key) ? evaluate(joint[key]!, input) as string | number | undefined : input[key]
				// 別的 `effect` 給的 k 求不出值時由那一個報，不算在這一個。
				const governor = () => {
					try { return value('k') as string | undefined }
					catch (error) {
						if (!(error instanceof Absent) || Object.hasOwn(own, 'k')) throw error
						return undefined
					}
				}
				try {
					const wanted = wants({ k: governor() })
					const lacks = (key: 'p' | 'q') => wanted[key] && value(key) === undefined && (Object.hasOwn(own, key) || (!Object.hasOwn(joint, key) && Object.hasOwn(own, 'k')))
					if ((required && Object.hasOwn(own, 'k') && value('k') === undefined) || lacks('p') || lacks('q')) return { absent: true }
					return { value: Object.fromEntries(Object.keys(own).map(key => [key, value(key as 'k' | 'p' | 'q')])) as Rec }
				}
				catch (error) {
					if (error instanceof Absent) return { absent: true }
					throw error
				}
			})
			const built = made && run(made)
			// 條件成立才走到 `done`；求不出值的輸入選到哪個結果不知道（D495 (1)）。
			const inside = (_: unknown, position: number) => !built || built[position]!.value?.k === wanted && !built[position]!.outside
			const unanswered = built?.some(item => item.absent || item.outside) ?? false
			const [left, right] = [(list ? mapped(first, second) : run(first)).filter(inside), (list ? mapped(second, first) : run(second)).filter(inside)]
			settle(reported('tmp:a', 'effect.value_absent'), left.some(item => item.absent), 'a')
			settle(reported('tmp:b', 'effect.value_absent'), right.some(item => item.absent), 'b')
			if (made && built) {
				settle(reported('tmp:x', 'formula.value_absent'), built.some(item => item.absent), 'built')
				settle(reported('tmp:x', 'formula.result_out_of_range'), built.some(item => item.outside), 'outside')
				if (built.some(item => item.outside)) seen.outside++
				const source = await indexOf(engine)
				for (const [position, input] of inputs.entries()) {
					const written = (value: Rec) => Object.fromEntries(Object.entries(value).map(([key, item]) => [key, String(item)]))
					const { results } = await evaluateInIndex(source, { definitions: ['built'], inputs: JSON.stringify(made).includes('"noun"') ? { r: written(input) } : {} })
					const expected = built[position]!
					expect(results[0], `${JSON.stringify(input)} ${model}`).toMatchObject(expected.absent ? { status: 'failed', code: 'VALUE_ABSENT' } : expected.outside ? { status: 'failed', code: 'RESULT_OUT_OF_RANGE' } : { status: 'value', value: written(expected.value!) })
				}
			}
			// `map` 只比兩邊都改的欄位（D495 (2)），`record` 比整筆。
			const shared = list ? (['k', 'p', 'q'] as const).filter(key => Object.hasOwn(first.record!, key) && Object.hasOwn(second.record!, key)) : ['k', 'p', 'q'] as const
			const differs = left.some((item, position) => item.value && right[position]!.value && shared.some(key => item.value![key] !== right[position]!.value![key]))
			if (!list) settle(diagnostics.some(item => item.code === 'effect.conflict'), differs, 'conflict')
			else if (differs) settle(diagnostics.some(item => item.code === 'effect.conflict'), true, 'conflict')
			if (unanswered && !differs) expect(diagnostics.some(item => item.code === 'effect.conflict_check_incomplete'), `unanswered ${model}`).toBe(true)
			if (!unanswered && [...left, ...right].every(item => item.value)) expect(diagnostics.some(item => item.code === 'effect.conflict_check_incomplete'), `incomplete ${model}`).toBe(false)
			if ([...left, ...right].some(item => item.absent)) seen.absent++
			else seen.clean++
			if (differs) seen.conflicts++
		}
		if (process.env.ONLY_IF_CASES) console.warn(JSON.stringify(seen))
		// 輸入很少，證明一定比得完：有就一定找得到。
		expect(seen.unsettled).toBe(0)
		expect(Math.min(seen.absent, seen.clean, seen.conflicts, seen.outside)).toBeGreaterThan(0)
	}, 120_000)
})
