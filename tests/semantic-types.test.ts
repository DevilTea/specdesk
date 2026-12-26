import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { computeImpact } from '../src/platform/impact/impact'
import { blocksMerge } from '../src/platform/derived-index/validate'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { normalizeExamples, type StoredExamples } from '../src/platform/semantic/examples'
import { normalizeExpressionLiterals } from '../src/platform/semantic/expression-format'
import { evaluateInIndex, listNames } from '../src/platform/semantic/expression-reads'
import { exportGherkin } from '../src/platform/semantic/gherkin'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { NOUN_TYPE_INVALID, richValueProblem, validateNounType } from '../src/platform/semantic/noun-type'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusal, revisionOf, stored, validate, write } from './support/expressions'

// 驗收依據（建模擴充第 1 步「型別」，docs/plan/phase-1.md；11 §2「`type` 的寫法」〔共識：D465、D466、D467〕，21 §4 的分級〔共識：D472〕）：
// (1) 名詞的型別多了 `duration`（`scale`、`min`、`max`）、`instant`（`min`、`max`）、`text`（`maxLength`）、`set`（`of` 指向 enum 名詞）；形狀寫錯是 A 級
//     （寫入拒絕），型別自己矛盾（`min` 大於 `max`、端點不在格點上）是 B 級（寫得進去、validate 擋 merge）（D465、D466、D467、D472）。
// (2) 集合的 `of` 要指向 enum 名詞：MCP 寫 key、`tmp:` 代號或 ID，存 ID；指錯是 B 級（D466、D472）；指到已刪除的名詞只警告（D110）。
// (3) 公式和 Predicate：時間的加減和比較、集合的運算（`union`、`intersect`、`difference`、`count`、`contains`、`subset`、`isEmpty`）、text 只比相等
//     （D465、D466、D467）；集合字面值和 enum 字面值一樣寫傳輸值、存 ID。
// (4) 試算、範例資料和由名詞產生的 JSON Schema：時間寫 ISO 8601，集合寫傳輸值的陣列（11 §2、19 §4，D333）。
// (5) 例子表：輸入欄和預期欄可以是新的型別；值合不合型別是 validate 的事；時間依秒數比對、集合不看順序；text 的值照寫的存（D369 只正規化數值）。
// (6) 決策表的欄和輸出只收 boolean、integer、decimal、money、enum：集合先用 Predicate 變成 boolean（D466）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

const newId = createUuidV7Generator()
const noun = (key: string, type?: unknown) => ({ key, title: `${key} 的名稱`, definition: `${key} 的定義。`, ...(type === undefined ? {} : { type }) })

/** 會員等級、持有和要求的等級（集合）、下單和出貨時間、出貨期限、折扣碼；一條 Rule 帶時間、集合和文字的公式和 Predicate。 */
const NOUNS: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'noun', alias: 'tmp:tier', data: noun('memberTier', { type: 'enum', values: ['gold', 'silver', 'bronze'] }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:held', data: noun('heldTiers', { type: 'set', of: 'memberTier' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:required', data: noun('requiredTiers', { type: 'set', of: 'tmp:tier' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:orderedAt', data: noun('orderedAt', { type: 'instant', min: '2020-01-01T00:00:00Z' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:shippedAt', data: noun('shippedAt', { type: 'instant' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:limit', data: noun('shippingLimit', { type: 'duration', min: 'PT0S', max: 'P30D' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:code', data: noun('couponCode', { type: 'text', maxLength: 8 }) },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '出貨', summary: '出貨和會員。' } },
]

const RULE: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '出貨的期限和會員的等級。', expression: {
	formulas: {
		leadTime: { title: '出貨時間', type: { type: 'duration' }, expression: { op: 'sub', args: [{ noun: 'shippedAt' }, { noun: 'orderedAt' }] } },
		deadline: { title: '出貨期限', type: { type: 'instant' }, expression: { op: 'add', args: [{ noun: 'orderedAt' }, { noun: 'shippingLimit' }] } },
		missingTiers: { title: '缺少的等級', type: { noun: 'requiredTiers' }, expression: { op: 'difference', args: [{ noun: 'requiredTiers' }, { noun: 'heldTiers' }] } },
		tierCount: { title: '等級數', type: { type: 'integer' }, expression: { op: 'count', arg: { op: 'union', args: [{ noun: 'heldTiers' }, { literal: { type: 'set', values: ['bronze'] } }] } } },
	},
	predicates: {
		late: { title: '逾期', predicate: { op: 'gt', args: [{ formula: 'leadTime' }, { noun: 'shippingLimit' }] } },
		hasGold: { title: '有金卡', predicate: { op: 'contains', args: [{ noun: 'heldTiers' }, { literal: { type: 'enum', value: 'gold' } }] } },
		vip: { title: '貴賓', predicate: { op: 'subset', args: [{ literal: { type: 'set', values: ['gold', 'silver'] } }, { noun: 'heldTiers' }] } },
		noTier: { title: '沒有等級', predicate: { op: 'isEmpty', args: [{ noun: 'heldTiers' }] } },
		promo: { title: '促銷碼', predicate: { op: 'eq', args: [{ noun: 'couponCode' }, { literal: { type: 'text', value: '1.50' } }] } },
	},
} } }

async function workspace(extra: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...NOUNS, RULE, ...extra])
	return { engine, ids: result.aliases }
}

const codes = (list: readonly ValidationDiagnostic[], prefix: string) => list.filter(item => item.code.startsWith(prefix)).map(item => [item.level, item.code, item.path] as const)

describe('noun types duration, instant, text and set (acceptance 1; 11 §2, D465, D466, D467, D472)', () => {
	it('accepts the new shapes and tells a malformed shape (A) from a type that contradicts itself (B)', () => {
		const enumNoun = newId()
		for (const type of [{ type: 'duration', scale: 3, min: 'PT0S', max: 'P30DT0.5S' }, { type: 'instant', min: '2026-01-01T00:00:00Z', max: '9999-12-31T23:59:59Z' }, { type: 'text' }, { type: 'text', maxLength: 40 }, { type: 'set', of: enumNoun }])
			expect(validateNounType(type), JSON.stringify(type)).toEqual([])
		// A 級：欄位、字面值的形狀（寫入拒絕，`storage` 也報）。
		const shape = (type: unknown) => validateNounType(type, '/type', 'storage').map(issue => [issue.code, issue.path])
		expect(shape({ type: 'duration', min: 5 })).toEqual([[NOUN_TYPE_INVALID, '/type/min']])
		expect(shape({ type: 'duration', max: 'P1Y' })).toEqual([[NOUN_TYPE_INVALID, '/type/max']])
		expect(shape({ type: 'instant', scale: 0 })).toEqual([[NOUN_TYPE_INVALID, '/type/scale']])
		expect(shape({ type: 'instant', min: '2026-02-30T00:00:00Z' })).toEqual([[NOUN_TYPE_INVALID, '/type/min']])
		expect(shape({ type: 'text', maxLength: 0 })).toEqual([[NOUN_TYPE_INVALID, '/type']])
		expect(shape({ type: 'text', min: '1' })).toEqual([[NOUN_TYPE_INVALID, '/type/min']])
		expect(shape({ type: 'set', of: 'memberTier' })).toEqual([[NOUN_TYPE_INVALID, '/type/of']])
		expect(shape({ type: 'set', of: enumNoun, values: ['a'] })).toEqual([[NOUN_TYPE_INVALID, '/type/values']])
		expect(shape({ type: 'list', fields: [{ id: newId(), key: 'at', type: { type: 'instant', min: 1 } }] })).toEqual([[NOUN_TYPE_INVALID, '/type/fields/0/type/min']])
		// B 級：型別自己矛盾（`storage` 不報、完整檢查報）。
		expect(shape({ type: 'duration', min: 'P2D', max: 'P1D' })).toEqual([])
		expect(validateNounType({ type: 'duration', min: 'P2D', max: 'P1D' }).map(issue => issue.path)).toEqual(['/type'])
		expect(shape({ type: 'duration', min: 'PT0.5S' })).toEqual([])
		expect(validateNounType({ type: 'duration', min: 'PT0.5S' }).map(issue => issue.path)).toEqual(['/type/min'])
	})

	it('writes set.of by key, alias or ID and stores the ID; reads it back; refuses a key that names no live noun (D466, D324)', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'noun', alias: 'tmp:byId', data: noun('byId', { type: 'set', of: 'tmp:tier' }) }])
		for (const alias of ['tmp:held', 'tmp:required', 'tmp:byId']) expect((await stored(engine, 'noun', ids[alias]!)).type).toEqual({ type: 'set', of: ids['tmp:tier'] })
		expect((await stored(engine, 'noun', ids['tmp:limit']!)).type).toEqual({ type: 'duration', min: 'PT0S', max: 'P30D' })
		// ISO 8601 照寫的存（RFC 沒有定正規形式）。
		const read = (await readSemanticNodeById(engine, ids['tmp:held']!)).view!
		expect(read.node.data.type).toEqual({ type: 'set', of: ids['tmp:tier'] })
		await write(engine, [{ op: 'update', id: ids['tmp:held']!, data: { ...noun('heldTiers', { type: 'set', of: ids['tmp:tier'] }) } }], { [ids['tmp:held']!]: read.resource.revision })
		expect(await refusal(write(engine, [{ op: 'create', kind: 'noun', data: noun('ghost', { type: 'set', of: 'noSuchNoun' }) }]))).toEqual([['semantic.ref_key_unresolved', '/operations/0/data/type/of']])
		expect(await refusal(write(engine, [{ op: 'create', kind: 'noun', data: noun('ghost', { type: 'list', fields: [{ key: 'tiers', type: { type: 'set', of: 'tmp:nope' } }] }) }]))).toEqual([['semantic.alias_undefined', '/operations/0/data/type/fields/0/type/of']])
		// 名稱摘要（查名稱）。
		expect(listNames(await indexOf(engine), { kinds: ['noun'] }).names.filter(item => ['heldTiers', 'shippingLimit', 'orderedAt', 'couponCode'].includes(item.name)).map(item => [item.name, item.type])).toEqual([['couponCode', 'text(8)'], ['heldTiers', 'set'], ['orderedAt', 'instant'], ['shippingLimit', 'duration(0)']])
	})

	it('writes a type that contradicts itself, and validate reports it as an error that blocks the merge (B, D472)', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'noun', alias: 'tmp:bad', data: noun('badWindow', { type: 'duration', min: 'P2D', max: 'P1D' }) }])
		expect((await stored(engine, 'noun', ids['tmp:bad']!)).type).toEqual({ type: 'duration', min: 'P2D', max: 'P1D' })
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:bad'])
		expect(found.map(item => [item.level, item.code, item.path])).toEqual([['error', NOUN_TYPE_INVALID, '/type']])
		expect(blocksMerge(found).length).toBe(1)
		expect(await refusal(write(engine, [{ op: 'create', kind: 'noun', data: noun('malformed', { type: 'instant', min: 'yesterday' }) }]))).toEqual([[NOUN_TYPE_INVALID, '/operations/0/data/type/min']])
	})

	it('reports set.of naming nothing or something other than an enum noun (B), and warns when the enum noun is deleted (D466, D472, D110)', async () => {
		const { engine, ids } = await workspace()
		const missing = newId()
		const second = await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:toMissing', data: noun('toMissing', { type: 'set', of: missing }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:toText', data: noun('toText', { type: 'set', of: ids['tmp:code']! }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:toRule', data: noun('toRule', { type: 'set', of: ids['tmp:r']! }) },
		])
		const found = await validate(engine)
		const of = (alias: string) => codes(found.filter(item => item.node === second.aliases[alias]), 'noun.set_of')
		expect(of('tmp:toMissing')).toEqual([['error', 'noun.set_of_missing', '/type/of']])
		expect(of('tmp:toText')).toEqual([['error', 'noun.set_of_kind', '/type/of']])
		expect(of('tmp:toRule')).toEqual([['error', 'noun.set_of_kind', '/type/of']])
		expect(codes(found, 'noun.set_of').length).toBe(3)
		expect(blocksMerge(found.filter(item => item.code.startsWith('noun.set_of'))).length).toBe(3)
		// 這樣的名詞在公式裡當成沒有型別；指對的集合照常有型別。
		const world = indexWorld(await indexOf(engine))
		expect(world.noun(second.aliases['tmp:toText']!)?.type).toBeUndefined()
		expect(world.noun(ids['tmp:held']!)?.type).toEqual({ type: 'set', of: ids['tmp:tier'] })
		// enum 名詞刪除：讀它的集合只警告。
		await write(engine, [{ op: 'delete', id: ids['tmp:tier']! }], { [ids['tmp:tier']!]: await revisionOf(engine, 'noun', ids['tmp:tier']!) })
		const after = await validate(engine)
		expect(codes(after.filter(item => item.node === ids['tmp:held']), 'noun.set_of')).toEqual([['warning', 'noun.set_of_deleted', '/type/of']])
	})
})

describe('formulas and predicates over time, sets and text (acceptance 3, 4; D465, D466, D467)', () => {
	it('stores set literal values as enum value IDs, reads them back by value, and keeps a text literal as written', async () => {
		const { engine, ids } = await workspace()
		const tier = (await stored(engine, 'noun', ids['tmp:tier']!)).type as { values: { id: string; value: string }[] }
		const idOf = (value: string) => tier.values.find(item => item.value === value)!.id
		const expression = (await stored(engine, 'rule', ids['tmp:r']!)).expression as JsonObject
		const predicates = Object.values(expression.predicates as JsonObject) as JsonObject[]
		const vip = predicates.find(item => item.key === 'vip')!.predicate as JsonObject
		expect((vip.args as JsonObject[])[0]).toEqual({ literal: { type: 'set', values: [idOf('gold'), idOf('silver')] } })
		const hasGold = predicates.find(item => item.key === 'hasGold')!.predicate as JsonObject
		expect((hasGold.args as JsonObject[])[1]).toEqual({ literal: { type: 'enum', value: idOf('gold') } })
		const promo = predicates.find(item => item.key === 'promo')!.predicate as JsonObject
		expect((promo.args as JsonObject[])[1]).toEqual({ literal: { type: 'text', value: '1.50' } })
		// 讀取的 key 檢視寫傳輸值；原樣寫回，存檔不變。
		const read = (await readSemanticNodeById(engine, ids['tmp:r']!)).view!
		const view = read.node.data.expression as { predicates: Record<string, { predicate: { args: unknown[] } }>; formulas: Record<string, { expression: { arg: { args: unknown[] } } }> }
		expect(view.predicates.vip!.predicate.args[0]).toEqual({ literal: { type: 'set', values: ['gold', 'silver'] } })
		expect(view.formulas.tierCount!.expression.arg.args[1]).toEqual({ literal: { type: 'set', values: ['bronze'] } })
		const before = (await stored(engine, 'rule', ids['tmp:r']!)).expression
		const { parent, statement } = read.node.data
		await write(engine, [{ op: 'update', id: ids['tmp:r']!, data: { parent, statement, expression: read.node.data.expression } as JsonObject }], { [ids['tmp:r']!]: read.resource.revision })
		expect((await stored(engine, 'rule', ids['tmp:r']!)).expression).toEqual(before)
		// 寫錯的集合值：不是那個 enum 的值。
		expect(await refusal(write(engine, [{ op: 'update', id: ids['tmp:r']!, data: { parent: ids['tmp:f']!, statement: '錯的值。', expression: { predicates: { wrong: { predicate: { op: 'subset', args: [{ literal: { type: 'set', values: ['platinum'] } }, { noun: 'heldTiers' }] } } } } } }], { [ids['tmp:r']!]: await revisionOf(engine, 'rule', ids['tmp:r']!) }))).toEqual([['semantic.expression_ref_unresolved', '/operations/0/data/expression/predicates/wrong/predicate/args/0/literal/values/0']])
		// 數值字面值照舊正規化，text、時間照寫的存（D369）。
		expect(normalizeExpressionLiterals({ args: [{ literal: { type: 'decimal', value: '1.50' } }, { literal: { type: 'text', value: '1.50' } }, { literal: { type: 'duration', value: 'PT60S' } }] })).toEqual({ args: [{ literal: { type: 'decimal', value: '1.5' } }, { literal: { type: 'text', value: '1.50' } }, { literal: { type: 'duration', value: 'PT60S' } }] })
	})

	it('evaluates time arithmetic, set operations and text equality on values written like the JSON Schema of the nouns', async () => {
		const { engine } = await workspace()
		const index = await indexOf(engine)
		const evaluated = await evaluateInIndex(index, {
			definitions: ['leadTime', 'deadline', 'missingTiers', 'tierCount', 'late', 'hasGold', 'vip', 'noTier', 'promo'],
			inputs: { orderedAt: '2026-01-01T00:00:00Z', shippedAt: '2026-01-31T12:00:00Z', shippingLimit: 'P30D', heldTiers: ['silver', 'gold'], requiredTiers: ['gold', 'bronze'], couponCode: '1.50' },
			comparisons: true,
		})
		expect(evaluated.diagnostics ?? []).toEqual([])
		expect(evaluated.results.map(item => [item.name, item.status, 'value' in item ? item.value : undefined, 'type' in item ? item.type : undefined])).toEqual([
			['leadTime', 'value', 'P30DT12H', 'duration'],
			['deadline', 'value', '2026-01-31T00:00:00Z', 'instant'],
			['missingTiers', 'value', ['bronze'], 'set'],
			['tierCount', 'value', '3', 'integer'],
			['late', 'value', true, 'boolean'],
			['hasGold', 'value', true, 'boolean'],
			['vip', 'value', true, 'boolean'],
			['noTier', 'value', false, 'boolean'],
			['promo', 'value', true, 'boolean'],
		])
		// text 不正規化：「1.5」不等於「1.50」。
		const other = await evaluateInIndex(index, { definitions: ['promo', 'noTier'], inputs: { couponCode: '1.5', heldTiers: [] } })
		expect(other.results.map(item => 'value' in item ? item.value : undefined)).toEqual([false, true])
		// 值不合型別：集合寫了不是那個 enum 的值、text 太長、時間不是 ISO 8601。
		for (const inputs of [{ heldTiers: ['platinum'] }, { couponCode: '123456789' }, { orderedAt: '2026-01-01' }]) {
			const invalid = await evaluateInIndex(index, { definitions: Object.hasOwn(inputs, 'heldTiers') ? ['noTier'] : Object.hasOwn(inputs, 'couponCode') ? ['promo'] : ['deadline'], inputs: { shippingLimit: 'P1D', ...inputs } })
			expect(invalid.results, JSON.stringify(inputs)).toEqual([])
			expect(invalid.diagnostics?.length, JSON.stringify(inputs)).toBeGreaterThan(0)
		}
	})

	it('combines two set literals written directly in a union when they share no value, but only values of one enum (D537)', async () => {
		const union = (left: readonly string[], right: readonly string[]) => ({ op: 'union', args: [{ literal: { type: 'set', values: left } }, { literal: { type: 'set', values: right } }] })
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:colour', data: noun('colour', { type: 'enum', values: ['red', 'blue'] }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:one', data: { parent: 'tmp:f', statement: '兩個字面值合起來。', expression: {
				formulas: { paidTiers: { title: '付費等級', type: { type: 'set', of: 'memberTier' }, expression: union(['gold'], ['silver']) } },
				predicates: { paid: { title: '是付費等級', predicate: { op: 'contains', args: [union(['gold'], ['silver']), { noun: 'memberTier' }] } } },
			} } },
			{ op: 'create', kind: 'rule', alias: 'tmp:two', data: { parent: 'tmp:f', statement: '兩個 enum 混在一起。', expression: {
				predicates: { mixed: { title: '混在一起', predicate: { op: 'all', args: [
					{ op: 'eq', args: [{ noun: 'memberTier' }, { literal: { type: 'enum', value: 'gold' } }] },
					{ op: 'eq', args: [{ noun: 'colour' }, { literal: { type: 'enum', value: 'red' } }] },
					{ op: 'gt', args: [{ op: 'count', arg: union(['gold'], ['red']) }, { literal: { type: 'integer', value: '1' } }] },
				] } } },
			} } },
		])
		const found = await validate(engine)
		expect(found.filter(item => item.node === ids['tmp:one'] && item.level === 'error')).toEqual([])
		const index = await indexOf(engine)
		for (const [memberTier, paid] of [['gold', true], ['silver', true], ['bronze', false]] as const) {
			const result = await evaluateInIndex(index, { definitions: ['paidTiers', 'paid'], inputs: { memberTier } })
			expect(result.results.map(item => 'value' in item ? item.value : undefined), memberTier).toEqual([['gold', 'silver'], paid])
		}
		// 不同的 enum 照舊拒絕，位置是那個 `union`。
		const mixed = found.filter(item => item.node === ids['tmp:two'] && item.level === 'error')
		expect(mixed.map(item => [item.code, item.path.endsWith('/predicate/args/2/args/0/arg')])).toEqual([['expression.composition_invalid', true]])
		expect(mixed[0]!.message).toContain('values of different enums')
		expect((await evaluateInIndex(index, { definitions: ['mixed'], inputs: { memberTier: 'gold', colour: 'red' } })).results).toEqual([])
	})

	it('makes the noun JSON Schema and checks example data in ISO 8601 and enum values (19 §4, D333)', async () => {
		const { engine, ids } = await workspace()
		const schemaOf = async (alias: string) => (await readSemanticNodeById(engine, ids[alias]!)).view!.noun as unknown as { jsonSchema?: JsonObject }
		expect((await schemaOf('tmp:held')).jsonSchema).toMatchObject({ type: 'array', uniqueItems: true, items: { type: 'string', enum: ['gold', 'silver', 'bronze'] } })
		expect((await schemaOf('tmp:orderedAt')).jsonSchema).toMatchObject({ type: 'string', format: 'date-time', 'x-bedrock-min': '2020-01-01T00:00:00Z' })
		expect((await schemaOf('tmp:code')).jsonSchema).toMatchObject({ type: 'string', maxLength: 8 })
		const good = await engine.collection('fixture').create({ name: '兩個等級', noun: ids['tmp:held']!, value: ['gold', 'silver'] })
		const badSet = await engine.collection('fixture').create({ name: '錯的等級', noun: ids['tmp:held']!, value: ['platinum'] })
		const badTime = await engine.collection('fixture').create({ name: '錯的時間', noun: ids['tmp:orderedAt']!, value: '2019-12-31T23:59:59Z' })
		const goodTime = await engine.collection('fixture').create({ name: '期限', noun: ids['tmp:limit']!, value: 'PT720H' })
		const found = (await validate(engine)).filter(item => item.file?.startsWith('fixtures/'))
		const of = (id: string) => found.filter(item => item.file === `fixtures/${id}.json`).map(item => [item.level, item.code, item.path])
		expect(of(good.id)).toEqual([])
		expect(of(goodTime.id)).toEqual([])
		expect(of(badSet.id)).toEqual([['error', 'fixture.value_mismatch', '/value']])
		expect(of(badTime.id)).toEqual([['error', 'fixture.value_mismatch', '/value']])
	})
})

describe('examples tables with time, text and set columns (acceptance 5; 11 §2 例子表, D358, D369, D465–D467)', () => {
	const scenario = (rows: readonly JsonObject[], rule = 'tmp:r'): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: {
		title: '出貨', given: ['持有 {{value:heldTiers}}'], when: ['出貨'], then: ['看到結果'], demonstrates: [rule],
		examples: { inputs: ['orderedAt', 'shippedAt', 'shippingLimit', 'heldTiers', 'requiredTiers', 'couponCode'], expects: ['leadTime', 'missingTiers', 'late', 'promo'], rows: rows as JsonObject[] },
	} })
	const values = { orderedAt: '2026-01-01T00:00:00Z', shippedAt: '2026-01-01T00:01:00Z', shippingLimit: 'P1D', heldTiers: ['silver', 'gold'], requiredTiers: ['bronze', 'gold', 'silver'], couponCode: '1.50' }

	it('stores ISO 8601 and text as written and sets as enum value IDs, compares times by seconds and sets in any order, and reads back by value', async () => {
		const { engine, ids } = await workspace([scenario([
			{ title: '對', source: 'requirement', values, expect: { leadTime: 'PT60S', missingTiers: ['bronze'], late: false, promo: true } },
			{ title: '錯', source: 'requirement', values: { ...values, heldTiers: ['gold'] }, expect: { leadTime: 'PT2M', missingTiers: ['bronze'] } },
		])])
		const tier = (await stored(engine, 'noun', ids['tmp:tier']!)).type as { values: { id: string; value: string }[] }
		const idOf = (value: string) => tier.values.find(item => item.value === value)!.id
		const data = await stored(engine, 'scenario', ids['tmp:s']!)
		const examples = data.examples as { inputs: { id: string }[]; expects: { id: string }[]; rows: { values: JsonObject; expect: JsonObject }[] }
		const [, , , held, , code] = examples.inputs.map(column => column.id)
		expect(examples.rows[0]!.values[held!]).toEqual([idOf('silver'), idOf('gold')])
		expect(examples.rows[0]!.values[code!]).toBe('1.50')
		expect(Object.values(examples.rows[0]!.expect)).toEqual(['PT60S', [idOf('bronze')], false, true])
		const read = (await readSemanticNodeById(engine, ids['tmp:s']!)).view!
		const rows = read.examples!.rows!
		expect(rows.map(row => row.expects.map(item => [item.display, item.expected, item.actual, item.status]))).toEqual([
			[['leadTime', 'PT60S', 'PT1M', 'consistent'], ['missingTiers', [idOf('bronze')], ['bronze'], 'consistent'], ['late', false, false, 'consistent'], ['promo', true, true, 'consistent']],
			[['leadTime', 'PT2M', 'PT1M', 'mismatch'], ['missingTiers', [idOf('bronze')], ['silver', 'bronze'], 'mismatch']],
		])
		const view = read.node.data.examples as { rows: { values: JsonObject; expect: JsonObject }[] }
		expect(view.rows[0]!.values).toMatchObject({ heldTiers: ['silver', 'gold'], couponCode: '1.50', orderedAt: '2026-01-01T00:00:00Z' })
		expect(view.rows[0]!.expect).toMatchObject({ missingTiers: ['bronze'] })
		const contradictions = (await validate(engine)).filter(item => item.code === 'example.mismatch')
		expect(contradictions.length).toBe(2)
		// Gherkin 匯出：集合寫成傳輸值的 JSON。
		const content = (await exportGherkin(engine, { id: ids['tmp:f']! })).files[0]!.content
		expect(content).toContain('["silver","gold"]')
	})

	it('checks values against the column types at validate time (B), not at write time', async () => {
		const { engine, ids } = await workspace([scenario([
			{ title: '錯', source: 'requirement', values: { ...values, orderedAt: 'yesterday', couponCode: '123456789', shippingLimit: 'P31D' }, expect: { leadTime: 'soon' } },
		])])
		const found = (await validate(engine)).filter(item => item.code.startsWith('example.')).map(item => [item.level, item.code, item.path.split('/')[4]])
		expect(found).toEqual(expect.arrayContaining([['error', 'example.value_invalid', 'values'], ['error', 'example.input_out_of_range', 'values'], ['error', 'example.value_invalid', 'expect']]))
		expect(found.filter(item => item[1] === 'example.value_invalid').length).toBe(2)
		expect(found.filter(item => item[1] === 'example.input_out_of_range').length).toBe(2)
		// 集合的值寫了不是那個 enum 的傳輸值：key 檢視寫入時拒絕（和 enum 一樣，D358）。
		expect(await refusal(write(engine, [{ ...scenario([{ source: 'requirement', values: { ...values, heldTiers: ['platinum'] }, expect: {} }], ids['tmp:r']!), alias: 'tmp:s2' } as SemanticOperation]))).toEqual([['semantic.examples_ref_unresolved', '/operations/0/data/examples/rows/0/values/heldTiers']])
	})

	it('normalizes decimal strings only in numeric columns (D369)', () => {
		const examples = { inputs: [{ id: 'a', source: { noun: 'x' } }, { id: 'b', source: { noun: 'y' } }], expects: [], rows: [{ id: 'r', source: 'requirement', values: { a: '1.50', b: '1.50' }, expect: {} }] } as unknown as StoredExamples
		const rows = (normalized: JsonObject) => (normalized.rows as { values: JsonObject }[])[0]!.values
		expect(rows(normalizeExamples(examples, column => column === 'a'))).toEqual({ a: '1.5', b: '1.50' })
		expect(rows(normalizeExamples(examples))).toEqual({ a: '1.5', b: '1.5' })
	})
})

describe('decision tables take boolean, integer, decimal, money and enum only (acceptance 6; 11 §8, D466)', () => {
	it('refuses an inline output of a new type at write time (A) and reports columns and outputs of a new type (B)', async () => {
		const { engine, ids } = await workspace()
		for (const type of [{ type: 'set', of: ids['tmp:tier']! }, { type: 'text' }, { type: 'duration' }]) {
			expect(await refusal(write(engine, [{ op: 'create', kind: 'rule', data: { parent: ids['tmp:f']!, statement: '表。', decisionTable: { key: 't', inputs: ['memberTier'], outputs: [{ key: 'o', type }], hitPolicy: 'first', rules: [] } } }]))).toEqual([['semantic.decision_table_invalid', '/operations/0/data/decisionTable/outputs/0/type/type']])
		}
		const result = await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:pick', data: noun('pick', { type: 'enum', values: ['a'] }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:t', data: { parent: ids['tmp:f']!, statement: '表。', decisionTable: { key: 'tiers', inputs: ['heldTiers', 'leadTime', 'pick'], outputs: [{ key: 'tier', type: { noun: 'heldTiers' } }], hitPolicy: 'first', rules: [] } } },
		])
		const found = codes((await validate(engine)).filter(item => item.node === result.aliases['tmp:t']), 'decision_table.source_kind')
		expect(found).toEqual([['error', 'decision_table.source_kind', '/decisionTable/inputs/0/source/noun'], ['error', 'decision_table.source_kind', '/decisionTable/inputs/1/source/formula'], ['error', 'decision_table.source_kind', '/decisionTable/outputs/0/type/noun']])
	})
})

describe('sets in the focused validation and the messages around the new types (PR #289 review; D466, D484)', () => {
	it('validates only the written files the same way as the whole Workspace when nouns, Rules and Scenarios use sets', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		// 分批寫：只看幾個資源的驗證（寫入回應的 `validation` 用它）要自己讀到 `of` 指的 enum 名詞（前一批寫的）。
		const first = await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:tier', data: noun('memberTier', { type: 'enum', values: ['gold', 'silver'] }) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S。' } },
		])
		const tier = first.aliases['tmp:tier']!
		const second = await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:held', data: noun('heldTiers', { type: 'set', of: tier }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:members', data: noun('members', { type: 'list', maxItems: 2, fields: [{ key: 'tiers', type: { type: 'set', of: tier } }] }) },
		])
		// 只用 `isEmpty` 的 Rule（自己不引用 enum 名詞）；公式直接寫集合型別的另一條 Rule。
		const third = await write(engine, [
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: first.aliases['tmp:f']!, statement: 'R。', expression: { predicates: { noTier: { predicate: { op: 'isEmpty', args: [{ noun: 'heldTiers' }] } } } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r2', data: { parent: first.aliases['tmp:f']!, statement: 'R2。', expression: { formulas: { kept: { type: { type: 'set', of: tier }, expression: { noun: 'heldTiers' } } } } } },
		])
		const fourth = await write(engine, [{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 'S', given: ['g'], when: ['w'], then: ['t'], demonstrates: [third.aliases['tmp:r']!], examples: { inputs: ['heldTiers'], expects: ['noTier'], rows: [{ title: 'a', source: 'requirement', values: { heldTiers: [] }, expect: { noTier: true } }] } } }])
		const files = [`semantic/nouns/${second.aliases['tmp:held']}.json`, `semantic/nouns/${second.aliases['tmp:members']}.json`, `semantic/rules/${third.aliases['tmp:r']}.json`, `semantic/rules/${third.aliases['tmp:r2']}.json`, `semantic/scenarios/${fourth.aliases['tmp:s']}.json`]
		const full = await validate(engine)
		expect(full.filter(item => files.includes(item.file ?? '') && item.level === 'error')).toEqual([])
		for (const file of files) {
			clearFocusedCache()
			const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
			expect(focused, file).toEqual(full.filter(item => item.file === file))
		}
		// `of` 是結構性引用（`type.setOf`、`expression.setOf`）：enum 名詞改了，Impact 列出用它當值域的集合名詞和公式所在的 Rule。
		const affected = computeImpact(await indexOf(engine), [tier], PRODUCT_IMPACT_POLICY).map(item => item.id)
		expect(affected).toEqual(expect.arrayContaining([second.aliases['tmp:held'], second.aliases['tmp:members'], third.aliases['tmp:r2']]))
	})

	it('explains a formula set type whose of names something other than a live enum noun, like noun.set_of_*, instead of SHAPE_INVALID', async () => {
		const { engine, ids } = await workspace()
		const missing = newId()
		const bad = await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:bad', data: { parent: ids['tmp:f']!, statement: '錯的集合型別。', expression: { formulas: {
			toText: { type: { type: 'set', of: ids['tmp:code']! }, expression: { noun: 'heldTiers' } },
			toMissing: { type: { type: 'set', of: missing }, expression: { noun: 'heldTiers' } },
			toRule: { type: { type: 'set', of: ids['tmp:r']! }, expression: { noun: 'heldTiers' } },
		} } } }])
		const found = (await validate(engine)).filter(item => item.node === bad.aliases['tmp:bad'])
		const formulas = (await stored(engine, 'rule', bad.aliases['tmp:bad']!)).expression as { formulas: Record<string, { key: string }> }
		const at = (key: string) => `/expression/formulas/${Object.entries(formulas.formulas).find(([, item]) => item.key === key)![0]}/type/of`
		expect(found.map(item => [item.level, item.code, item.path, item.message.split(';')[0]]).sort()).toEqual([
			['error', 'expression.reference_kind', at('toRule'), `of names the rule ${ids['tmp:r']}`],
			['error', 'expression.reference_kind', at('toText'), `of names the noun ${ids['tmp:code']}, which is not an enum`],
			['error', 'expression.reference_missing', at('toMissing'), `of names ${missing}, which does not exist`],
		].sort())
		// enum 名詞刪除之後：只警告，公式照常編譯。
		const good = await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:good', data: { parent: ids['tmp:f']!, statement: '對的集合型別。', expression: { formulas: { kept: { type: { type: 'set', of: ids['tmp:tier']! }, expression: { noun: 'heldTiers' } } } } } }])
		await write(engine, [{ op: 'delete', id: ids['tmp:tier']! }], { [ids['tmp:tier']!]: await revisionOf(engine, 'noun', ids['tmp:tier']!) })
		expect((await validate(engine)).filter(item => item.node === good.aliases['tmp:good']).map(item => [item.level, item.code])).toEqual([['warning', 'expression.reference_deleted']])
	})

	it('lists the enum values, not their IDs, when a stored set value is not of the column type', () => {
		const ids = [newId(), newId(), newId()]
		const universe = () => [{ id: ids[0]!, value: 'gold' }, { id: ids[1]!, value: 'silver' }]
		const type = { type: 'set', of: newId() } as const
		const problem = richValueProblem([ids[2]!], type, universe)
		expect(problem).toEqual({ message: `"${ids[2]}" is not the ID of a value of the enum noun ${type.of}; the values are gold, silver (D358, D466)`, range: false })
		expect(problem!.message).not.toContain(ids[0]!)
		// 存放的集合寫成傳輸值時不能因此通過。
		expect(richValueProblem(['gold'], type, universe)?.message).toContain('is not an enum value ID')
		expect(richValueProblem([ids[1]!], type, universe)).toBeUndefined()
	})

	it('refuses a stored set value ID that is not in the enum even when it equals a transport value (PR #289 review)', () => {
		const ids = [newId(), newId()]
		// 傳輸值剛好是 UUIDv7 格式：不在 enum 裡的 ID 不能退回原字串而和它相同。
		const shaped = newId()
		const universe = () => [{ id: ids[0]!, value: 'gold' }, { id: ids[1]!, value: shaped }]
		const type = { type: 'set', of: newId() } as const
		expect(richValueProblem([shaped], type, universe)).toEqual({ message: `"${shaped}" is not the ID of a value of the enum noun ${type.of}; the values are gold, ${shaped} (D358, D466)`, range: false })
		expect(richValueProblem([ids[1]!, ids[0]!], type, universe)).toBeUndefined()
	})

	it('reports a set of naming a formula, a Feature, an enum value, a Rule, a text noun or a deleted enum the same way in the noun type, the formula type, the focused and the full validation', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const first = await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:tier', data: noun('memberTier', { type: 'enum', values: ['gold', 'silver'] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:old', data: noun('oldTier', { type: 'enum', values: ['x', 'y'] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:code', data: noun('code', { type: 'text' }) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S。' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: 'R。', expression: { formulas: { two: { type: { type: 'integer' }, expression: { literal: { type: 'integer', value: '2' } } } } } } },
		])
		const ids = first.aliases
		const formula = Object.keys(((await stored(engine, 'rule', ids['tmp:r']!)).expression as { formulas: JsonObject }).formulas)[0]!
		const value = ((await stored(engine, 'noun', ids['tmp:tier']!)).type as { values: { id: string }[] }).values[0]!.id
		await write(engine, [{ op: 'delete', id: ids['tmp:old']! }], { [ids['tmp:old']!]: await revisionOf(engine, 'noun', ids['tmp:old']!) })
		const targets = { formula, feature: ids['tmp:f']!, value, rule: ids['tmp:r']!, text: ids['tmp:code']!, deleted: ids['tmp:old']! }
		const found: Record<string, readonly (readonly [string, string, string])[]> = {}
		for (const [label, target] of Object.entries(targets)) {
			const written = await write(engine, [
				{ op: 'create', kind: 'noun', alias: 'tmp:n', data: noun(`${label}Set`, { type: 'set', of: target }) },
				{ op: 'create', kind: 'rule', alias: 'tmp:x', data: { parent: ids['tmp:f']!, statement: `${label}。`, expression: { formulas: { [`${label}Kept`]: { type: { type: 'set', of: target }, expression: { literal: { type: 'set', values: [] } } } } } } },
			])
			const full = await validate(engine)
			for (const [kind, file] of [['noun', `semantic/nouns/${written.aliases['tmp:n']}.json`], ['rule', `semantic/rules/${written.aliases['tmp:x']}.json`]] as const) {
				clearFocusedCache()
				const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
				expect(focused, `${label} ${kind}`).toEqual(full.filter(item => item.file === file))
				found[`${label} ${kind}`] = focused.filter(item => item.path.endsWith('/type/of')).map(item => [item.level, item.code, item.message.split(';')[0]!] as const)
			}
		}
		const missing = (target: string) => `of names ${target}, which does not exist`
		expect(found).toEqual({
			'formula noun': [['error', 'noun.set_of_missing', missing(formula)]],
			'formula rule': [['error', 'expression.reference_missing', missing(formula)]],
			'feature noun': [['error', 'noun.set_of_kind', `of names the feature ${targets.feature}`]],
			'feature rule': [['error', 'expression.reference_kind', `of names the feature ${targets.feature}`]],
			'value noun': [['error', 'noun.set_of_missing', missing(value)]],
			'value rule': [['error', 'expression.reference_missing', missing(value)]],
			'rule noun': [['error', 'noun.set_of_kind', `of names the rule ${targets.rule}`]],
			'rule rule': [['error', 'expression.reference_kind', `of names the rule ${targets.rule}`]],
			'text noun': [['error', 'noun.set_of_kind', `of names the noun ${targets.text}, which is not an enum`]],
			'text rule': [['error', 'expression.reference_kind', `of names the noun ${targets.text}, which is not an enum`]],
			'deleted noun': [['warning', 'noun.set_of_deleted', expect.any(String)]],
			'deleted rule': [['warning', 'expression.reference_deleted', `of names the enum noun ${targets.deleted}, which is deleted`]],
		})
	})

	it('does not compile a formula whose set of is wrong after its Rule is deleted (no extra SHAPE_INVALID)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const first = await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:code', data: noun('code', { type: 'text' }) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S。' } },
		])
		const rule = (await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: first.aliases['tmp:f']!, statement: 'R。', expression: { formulas: { bad: { type: { type: 'set', of: first.aliases['tmp:code']! }, expression: { literal: { type: 'set', values: [] } } } } } } }])).aliases['tmp:r']!
		const ofRule = async () => (await validate(engine)).filter(item => item.node === rule && item.code.startsWith('expression.')).map(item => [item.level, item.code])
		expect(await ofRule()).toEqual([['error', 'expression.reference_kind']])
		await write(engine, [{ op: 'delete', id: rule }], { [rule]: await revisionOf(engine, 'rule', rule) })
		expect(await ofRule()).toEqual([['warning', 'expression.reference_kind']])
	})

	it('blames the examples row, not the example data, for a text value with a line break in a Gherkin step', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: {
			title: '出貨', given: ['折扣碼 {{value:couponCode}}'], when: ['出貨'], then: ['看到結果'], demonstrates: ['tmp:r'],
			examples: { inputs: ['couponCode'], expects: ['promo'], rows: [{ title: '換行', source: 'requirement', values: { couponCode: 'a b' }, expect: { promo: false } }] },
		} }])
		const error = await exportGherkin(engine, { id: ids['tmp:f']! }).then(() => undefined, (caught: unknown) => caught as { code: string; diagnostics: readonly { message: string }[] })
		expect(error?.code).toBe('gherkin.invalid_source')
		expect(error?.diagnostics[0]!.message).toContain('fix the value in that examples row')
	})
})
