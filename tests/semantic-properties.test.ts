import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { canonicalJsonStringify } from '../src/domain/canonical-json'
import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { brief, expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, refusal, revisionOf, stored, validate, write } from './support/expressions'

// 驗收依據（W-03g2，docs/plan/phase-1.md 的 W-03g2 列第 3 點「撰寫的性質存在 `expression.properties`（D361）」；11 §6「作者撰寫的性質」、
// 11 §2 的 key 檢視和引用規則、設計第三版 §2.8）：
// (1) MCP 的 key 檢視：性質以 `key` 為 key，`assume`、`followUp`、`holds` 的引用寫名稱（`followUp` 的名詞、`map` 的欄位也是），存放時換成 ID；
//     讀到的內容原樣寫回，存檔逐字相同；同 `key` 沿用 ID。
// (2) 名稱解析不到、種類不對、`followUp` 同一個名詞寫兩次、`id` 不是 UUIDv7、`run` 寫在沒有 `followUp` 的性質裡：整批拒絕，位置是 key 檢視的位置。
// (3) 性質的型別錯誤：閉包都在同一條 Rule 裡時寫入拒絕（`semantic.property_invalid`）；用到別的資源時由 validate 報（擋 merge）。
// (4) validate：性質的引用不存在擋 merge、已刪除只警告（D110）；`map` 的名詞不是 list、純量的名詞是 list 是種類錯誤。
// (5) 性質是帶 ID 的元素，進衍生索引；性質不被引用，也不佔名稱空間（`key` 可以和公式同名）。
// 存放格式本身的檢查在 semantic-properties-format.test.ts。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

const money = (value: string) => ({ literal: { type: 'money', currency: 'TWD', value } })
type Properties = Record<string, JsonObject>
type RuleData = JsonObject & { expression: { formulas: Record<string, JsonObject>; properties?: Properties } }

/** 折價券多 1 元，折扣後金額不會變多（設計第三版 §2.8 的單調性寫法）；明細照抄數量。 */
const MONOTONE = {
	title: '折價券越多，折扣後金額不會變多',
	assume: { op: 'gte', args: [{ noun: 'coupon' }, money('0')] },
	followUp: { coupon: { op: 'add', args: [{ noun: 'coupon' }, money('1')] }, items: { op: 'map', set: { quantity: { field: 'quantity' } } } },
	holds: { op: 'lte', args: [{ formula: 'discounted', run: 'followUp' }, { formula: 'discounted' }] },
}

async function orderWorkspace() {
	const { engine, root } = await expressionWorkspace(cleanup)
	const { aliases: ids } = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES])
	const rule = ids['tmp:subtotal']!
	const view = async () => (await readSemanticNodeById(engine, rule)).view!.node.data as RuleData
	const update = async (properties: unknown, target = rule) => {
		const data = (await readSemanticNodeById(engine, target)).view!.node.data as RuleData
		return write(engine, [{ op: 'update', id: target, data: { ...data, expression: { ...data.expression, properties } } as JsonObject }], { [target]: await revisionOf(engine, 'rule', target) })
	}
	return { engine, root, ids, rule, view, update }
}

describe('an authored property in the MCP key view (W-03g2 acceptance 3; 11 §6, D361)', () => {
	it('writes names, stores IDs, reads names back and rewrites to the same bytes', async () => {
		const { engine, ids, rule, view, update } = await orderWorkspace()
		await update({ moreCouponNeverRaisesTotal: MONOTONE })
		const saved = await stored(engine, 'rule', rule)
		const expression = saved.expression as { formulas: Record<string, { key: string }>; properties: Record<string, JsonObject> }
		const discounted = Object.entries(expression.formulas).find(([, formula]) => formula.key === 'discounted')![0]
		const fields = ((await stored(engine, 'noun', ids['tmp:items']!)).type as { fields: { id: string; key: string }[] }).fields
		const quantity = fields.find(field => field.key === 'quantity')!.id
		const [propertyId, property] = Object.entries(expression.properties)[0]!
		expect(property).toEqual({
			key: 'moreCouponNeverRaisesTotal',
			title: MONOTONE.title,
			assume: { op: 'gte', args: [{ noun: ids['tmp:coupon'] }, money('0')] },
			followUp: { [ids['tmp:coupon']!]: { op: 'add', args: [{ noun: ids['tmp:coupon'] }, money('1')] }, [ids['tmp:items']!]: { op: 'map', set: { [quantity]: { field: quantity } } } },
			holds: { op: 'lte', args: [{ formula: discounted, run: 'followUp' }, { formula: discounted }] },
		})
		// 讀取：以 key 為 key、id 放在元素裡、引用寫名稱。
		const read = await view()
		expect(read.expression.properties).toEqual({ moreCouponNeverRaisesTotal: { id: propertyId, ...MONOTONE } })
		// 原樣寫回，以及不帶 id 寫回（同 key 沿用 ID，只改大小寫不算改名稱）：存檔逐字相同或只差 key 的大小寫。
		await write(engine, [{ op: 'update', id: rule, data: read }], { [rule]: await revisionOf(engine, 'rule', rule) })
		expect(canonicalJsonStringify(await stored(engine, 'rule', rule))).toBe(canonicalJsonStringify(saved))
		await update({ moreCouponNeverRaisesTotal: MONOTONE })
		expect(canonicalJsonStringify(await stored(engine, 'rule', rule))).toBe(canonicalJsonStringify(saved))
		await update({ moreCOUPONNeverRaisesTotal: MONOTONE })
		expect(Object.keys(((await stored(engine, 'rule', rule)).expression as { properties: object }).properties)).toEqual([propertyId])
		// 換一個 key、不帶 id：新的元素。帶 id：改名。
		await update({ renamed: { id: propertyId, ...MONOTONE }, another: MONOTONE })
		const after = ((await stored(engine, 'rule', rule)).expression as { properties: Record<string, { key: string }> }).properties
		expect(after[propertyId]!.key).toBe('renamed')
		expect(Object.keys(after)).toHaveLength(2)
		expect(brief(await validate(engine), ['semantic.', 'expression.', 'validation.', 'property.'])).toEqual([])
	})

	it('is an element with an ID in the derived index and takes no name: its key may equal a formula key', async () => {
		const { engine, rule, update } = await orderWorkspace()
		await update({ discounted: MONOTONE })
		const propertyId = Object.keys(((await stored(engine, 'rule', rule)).expression as { properties: object }).properties)[0]!
		const index = await indexOf(engine)
		expect(index.elements.get(propertyId)).toMatchObject([{ kind: 'property', path: `/expression/properties/${propertyId}` }])
		expect(brief(await validate(engine), ['semantic.', 'expression.', 'validation.'])).toEqual([])
		// 名稱還是公式的：`{ formula: 'discounted' }` 解析到公式。
		expect(((await stored(engine, 'rule', rule)).expression as { properties: Record<string, { holds: { args: { formula: string }[] } }> }).properties[propertyId]!.holds.args[1]!.formula).not.toBe(propertyId)
	})

	it('refuses the batch when a name does not resolve, a kind is wrong, a followUp noun repeats, an id is malformed or run has no followUp', async () => {
		const { ids, update } = await orderWorkspace()
		const base = '/operations/0/data/expression/properties/p'
		const cases: readonly (readonly [unknown, readonly (readonly [string, string])[]])[] = [
			[{ ...MONOTONE, followUp: { nothing: money('1') } }, [['semantic.expression_ref_unresolved', `${base}/followUp/nothing`]]],
			[{ ...MONOTONE, followUp: { subtotal: money('1') } }, [['semantic.expression_ref_unresolved', `${base}/followUp/subtotal`]]],
			[{ ...MONOTONE, followUp: { items: { op: 'map', set: { weight: { field: 'quantity' } } } } }, [['semantic.expression_ref_unresolved', `${base}/followUp/items/set/weight`]]],
			[{ ...MONOTONE, followUp: { items: { op: 'map', set: { quantity: { field: 'weight' } } } } }, [['semantic.expression_ref_unresolved', `${base}/followUp/items/set/quantity/field`]]],
			[{ ...MONOTONE, followUp: { coupon: money('1'), [ids['tmp:coupon']!]: money('2') } }, [['semantic.property_invalid', `${base}/followUp/${ids['tmp:coupon']}`]]],
			[{ ...MONOTONE, holds: { predicate: 'subtotal' } }, [['semantic.expression_ref_unresolved', `${base}/holds/predicate`]]],
			[{ ...MONOTONE, id: 'not-an-id' }, [['semantic.property_invalid', `${base}/id`]]],
			[{ holds: MONOTONE.holds }, [['semantic.property_invalid', `${base}/holds/args/0/run`]]],
			[{ ...MONOTONE, assume: { op: 'gte', args: [{ noun: 'coupon', run: 'followUp' }, money('0')] } }, [['semantic.property_invalid', `${base}/assume/args/0/run`]]],
			[{ assume: MONOTONE.assume }, [['semantic.property_invalid', `${base}/holds`]]],
		]
		for (const [property, expected] of cases) expect(await refusal(update({ p: property })), JSON.stringify(property)).toEqual(expected)
	})
})

describe('a property\'s types and references (W-03g2 acceptance 3; 11 §2, §6, D110)', () => {
	it('writes a type error whether the closure stays in the Rule or reaches other resources, and validate reports both (B, D472)', async () => {
		const { engine, ids, rule, update } = await orderWorkspace()
		// 閉包都在這條 Rule 裡：公式只有字面值。
		const local = (await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:local', data: { parent: ids['tmp:order']!, statement: '固定手續費是 {{number:30 元}}。', expression: {
			formulas: { fee: { title: '手續費', type: { type: 'money', currency: 'TWD', scale: 0 }, expression: money('30') } },
			properties: { feeIsThirty: { holds: { op: 'eq', args: [{ formula: 'fee' }, money('30')] } } },
		} } }])).aliases['tmp:local']!
		expect(brief(await validate(engine), ['semantic.', 'expression.', 'validation.'])).toEqual([])
		// 閉包在這條 Rule 裡：D472 之前寫入拒絕，現在寫入不擋，validate 報 error，位置在性質上（存放的元素 ID）。
		await update({ feeIsThirty: { holds: { op: 'eq', args: [{ formula: 'fee' }, { literal: { type: 'integer', value: '30' } }] } } }, local)
		const localProperty = Object.keys(((await stored(engine, 'rule', local)).expression as { properties: object }).properties)[0]!
		expect(brief(await validate(engine), ['semantic.'])).toEqual([['error', 'semantic.property_invalid', `semantic/rules/${local}.json`, `/expression/properties/${localProperty}/holds`]])
		// 用到名詞：validate 報組合的錯誤，位置在性質上。
		await update({ wrong: { holds: { op: 'eq', args: [{ formula: 'discounted' }, { literal: { type: 'integer', value: '30' } }] } } })
		const propertyId = Object.keys(((await stored(engine, 'rule', rule)).expression as { properties: object }).properties)[0]!
		expect(brief(await validate(engine), ['expression.'])).toEqual([['error', 'expression.composition_invalid', `semantic/rules/${rule}.json`, `/expression/properties/${propertyId}/holds`]])
	})

	it('reports a missing reference as an error, a deleted one as a warning and a list or scalar mix-up as a kind error', async () => {
		const { engine, ids, rule, update } = await orderWorkspace()
		// `map` 寫在純量名詞上、純量的新值寫在 list 名詞上：種類錯誤（依位置排序；明細的 ID 比折價券早配發）。
		const quantity = ((await stored(engine, 'noun', ids['tmp:items']!)).type as { fields: { id: string; key: string }[] }).fields.find(field => field.key === 'quantity')!.id
		await update({ kinds: { ...MONOTONE, followUp: { [ids['tmp:coupon']!]: { op: 'map', set: { [quantity]: { field: quantity } } }, [ids['tmp:items']!]: money('1') } } })
		const propertyId = Object.keys(((await stored(engine, 'rule', rule)).expression as { properties: object }).properties)[0]!
		const at = `/expression/properties/${propertyId}`
		expect(brief(await validate(engine), ['expression.reference'])).toEqual([
			['error', 'expression.reference_kind', `semantic/rules/${rule}.json`, `${at}/followUp/${ids['tmp:items']}`],
			['error', 'expression.reference_kind', `semantic/rules/${rule}.json`, `${at}/followUp/${ids['tmp:coupon']}`],
		])
		// 引用不存在的 ID：擋 merge。已刪除的名詞：警告（D110）。
		const missing = '01890000-0000-7000-8000-000000000001'
		await update({ kinds: { id: propertyId, ...MONOTONE, followUp: { [missing]: money('1') } } })
		expect(brief(await validate(engine), ['expression.', 'validation.target'])).toEqual([['error', 'validation.target_missing', `semantic/rules/${rule}.json`, `${at}/followUp/${missing}`]])
		await update({ kinds: { id: propertyId, ...MONOTONE } })
		expect(brief(await validate(engine), ['expression.', 'validation.target'])).toEqual([])
		// 折價券刪掉：性質的三個引用都只警告。
		await write(engine, [{ op: 'delete', id: ids['tmp:coupon']! }], { [ids['tmp:coupon']!]: await revisionOf(engine, 'noun', ids['tmp:coupon']!) })
		expect(brief(await validate(engine), ['expression.', 'validation.target']).filter(item => item[3].startsWith(at))).toEqual([
			['warning', 'validation.target_deleted', `semantic/rules/${rule}.json`, `${at}/assume/args/0/noun`],
			['warning', 'validation.target_deleted', `semantic/rules/${rule}.json`, `${at}/followUp/${ids['tmp:coupon']}`],
			['warning', 'validation.target_deleted', `semantic/rules/${rule}.json`, `${at}/followUp/${ids['tmp:coupon']}/args/0/noun`],
		])
	})
})
