import { describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import { expressionReferences, MAX_RULE_PROPERTIES, normalizeRuleExpression, ruleDefinitions, ruleProperties, validateRuleExpression, type StoredRuleExpression } from '../src/platform/semantic/expression-format'

// W-03g2 驗收 (3)「撰寫的性質存在 `expression.properties`（D361）」的存放格式（11 §6「撰寫格式」〔共識：D361〕、設計第三版 §2.8）：
// 以元素 ID 為 key，`{ key, title?, assume?, followUp?, holds }`；引用存 ID；`run: "followUp"` 只能寫在有 `followUp` 的性質的 `holds` 裡；
// 性質不進名稱空間，`key` 只在這條 Rule 的性質之間不重複。MCP 的 key 檢視、編譯和抽樣另外測。

const newId = createUuidV7Generator()
const int = (value: string) => ({ literal: { type: 'integer', value } })
const codes = (expression: unknown) => validateRuleExpression(expression).map(issue => [issue.code, issue.path])

function fixture() {
	const [coupon, lines, price, total, positive, property] = [newId(), newId(), newId(), newId(), newId(), newId()]
	const expression = {
		formulas: { [total]: { key: 'total', type: { type: 'integer' }, expression: { op: 'sub', args: [{ op: 'sum', list: lines, of: { field: price } }, { noun: coupon }] } } },
		predicates: { [positive]: { key: 'positive', predicate: { op: 'gte', args: [{ formula: total }, int('0')] } } },
		properties: {
			[property]: {
				key: 'moreCouponNeverRaisesTotal',
				title: '折價券多 1 元，總額不會變多',
				assume: { predicate: positive },
				followUp: { [coupon]: { op: 'add', args: [{ noun: coupon }, int('1')] }, [lines]: { op: 'map', set: { [price]: { op: 'add', args: [{ field: price }, int('0')] } } } },
				holds: { op: 'all', args: [{ op: 'lte', args: [{ formula: total, run: 'followUp' }, { formula: total }] }, { predicate: positive, run: 'followUp' }] },
			},
		},
	}
	return { coupon, lines, price, total, positive, property, expression }
}

describe('the stored format of authored properties (W-03g2 acceptance 3; 11 §6, D361)', () => {
	it('accepts a property with assume, followUp (a value and a list map) and holds that reads the follow-up run', () => {
		const { expression, property } = fixture()
		expect(codes(expression)).toEqual([])
		expect(ruleProperties(expression).map(item => [item.id, item.key, item.title, item.path])).toEqual([[property, 'moreCouponNeverRaisesTotal', '折價券多 1 元，總額不會變多', `/expression/properties/${property}`]])
		// 性質不是定義：不出現在公式和 Predicate 的清單（名稱空間用的是這份清單）。
		expect(ruleDefinitions(expression).map(item => item.kind)).toEqual(['formula', 'predicate'])
	})

	it('accepts an expression that only has properties, and refuses one with nothing in it', () => {
		const { total, property } = fixture()
		expect(codes({ properties: { [property]: { key: 'p', holds: { op: 'gte', args: [{ formula: total }, int('0')] } } } })).toEqual([])
		expect(codes({ properties: {} })).toEqual([['semantic.expression_invalid', '/expression']])
		expect(codes({ properties: [] })).toEqual([['semantic.property_invalid', '/expression/properties']])
	})

	it('lists the references of a property after those of formulas and predicates, with the property as the place', () => {
		const { expression, property, coupon, lines, price, total, positive } = fixture()
		const base = `/expression/properties/${property}`
		expect(expressionReferences(expression).filter(reference => reference.definition === property).map(reference => [reference.kind, reference.target, reference.path, reference.list])).toEqual([
			['predicate', positive, `${base}/assume/predicate`, undefined],
			['noun', coupon, `${base}/followUp/${coupon}`, undefined],
			['noun', coupon, `${base}/followUp/${coupon}/args/0/noun`, undefined],
			['list', lines, `${base}/followUp/${lines}`, undefined],
			['field', price, `${base}/followUp/${lines}/set/${price}`, lines],
			['field', price, `${base}/followUp/${lines}/set/${price}/args/0/field`, lines],
			['formula', total, `${base}/holds/args/0/args/0/formula`, undefined],
			['formula', total, `${base}/holds/args/0/args/1/formula`, undefined],
			['predicate', positive, `${base}/holds/args/1/predicate`, undefined],
		])
		const all = expressionReferences(expression)
		expect(all.findIndex(reference => reference.definition === property)).toBe(all.filter(reference => reference.definition !== property).length)
	})

	it('refuses malformed properties at the place of the problem', () => {
		const { total, coupon, lines, price, property } = fixture()
		const holds = { op: 'gte', args: [{ formula: total }, int('0')] }
		const at = `/expression/properties/${property}`
		const only = (value: unknown) => codes({ properties: { [property]: value } })
		expect(codes({ properties: { notAnId: { key: 'p', holds } } })).toEqual([['semantic.property_invalid', '/expression/properties/notAnId']])
		expect(only('text')).toEqual([['semantic.property_invalid', at]])
		expect(only({ key: 'p', holds, note: 'x' })).toEqual([['semantic.property_invalid', `${at}/note`]])
		expect(only({ key: 'Bad key', holds })).toEqual([['semantic.property_invalid', `${at}/key`]])
		expect(only({ holds })).toEqual([['semantic.property_invalid', `${at}/key`]])
		expect(only({ key: 'p', title: ' ', holds })).toEqual([['semantic.property_invalid', `${at}/title`]])
		expect(only({ key: 'p', title: 'a\nb', holds })).toEqual([['semantic.property_invalid', `${at}/title`]])
		expect(only({ key: 'p' })).toEqual([['semantic.property_invalid', `${at}/holds`]])
		expect(only({ key: 'p', holds: { op: 'gte', args: [{ formula: total }] } })).toEqual([['semantic.property_invalid', `${at}/holds`]])
		expect(only({ key: 'p', assume: { op: 'nope', args: [] }, holds })).toEqual([['semantic.property_invalid', `${at}/assume`]])
		// 引用存 ID：名稱只能經過 write_semantic_nodes 寫。
		expect(only({ key: 'p', holds: { op: 'gte', args: [{ formula: 'total' }, int('0')] } })).toEqual([['semantic.property_invalid', `${at}/holds/args/0/formula`]])
		expect(only({ key: 'p', followUp: { coupon: int('1') }, holds }).map(item => item[1])).toContain(`${at}/followUp/coupon`)
		expect(only({ key: 'p', followUp: { [lines]: { op: 'map', set: { price: int('1') } } }, holds }).map(item => item[1])).toContain(`${at}/followUp/${lines}/set/price`)
		expect(only({ key: 'p', followUp: { [lines]: { op: 'map', set: { [price]: { op: 'nope' } } } }, holds })).toEqual([['semantic.property_invalid', `${at}/followUp/${lines}/set/${price}`]])
		expect(only({ key: 'p', followUp: 'x', holds })).toEqual([['semantic.property_invalid', at]])
		// `run` 只能寫在有 `followUp` 的性質的 `holds` 裡，值只有 `followUp`；欄位引用不能帶 `run`。
		expect(only({ key: 'p', holds: { op: 'gte', args: [{ formula: total, run: 'followUp' }, int('0')] } })).toEqual([['semantic.property_invalid', `${at}/holds/args/0/run`]])
		expect(only({ key: 'p', followUp: { [coupon]: int('1') }, holds: { op: 'gte', args: [{ formula: total, run: 'source' }, int('0')] } })).toEqual([['semantic.property_invalid', `${at}/holds/args/0/run`]])
		expect(only({ key: 'p', followUp: { [coupon]: int('1') }, assume: { op: 'gte', args: [{ formula: total, run: 'followUp' }, int('0')] }, holds })).toEqual([['semantic.property_invalid', `${at}/assume/args/0/run`]])
		expect(only({ key: 'p', followUp: { [coupon]: { noun: coupon, run: 'followUp' } }, holds })).toEqual([['semantic.property_invalid', `${at}/followUp/${coupon}/run`]])
	})

	it('keeps property keys unique among the properties of the Rule only, and element IDs unique across the whole expression', () => {
		const { total } = fixture()
		const [first, second, formula] = [newId(), newId(), newId()].sort()
		const holds = { op: 'gte', args: [{ formula: total }, int('0')] }
		const formulas = { [formula!]: { key: 'fee', type: { type: 'integer' }, expression: int('1') } }
		// 和公式同名可以（性質不進名稱空間）；兩個性質只差大小寫不行。
		expect(codes({ formulas, properties: { [first!]: { key: 'fee', holds } } })).toEqual([])
		expect(codes({ properties: { [first!]: { key: 'neverNegative', holds }, [second!]: { key: 'neverNEGATIVE', holds } } })).toEqual([['semantic.property_invalid', `/expression/properties/${second}/key`]])
		// 同一個元素 ID 不能同時是公式和性質。
		expect(codes({ formulas, properties: { [formula!]: { key: 'p', holds } } })).toEqual([['semantic.expression_invalid', `/expression/properties/${formula}`]])
	})

	it('refuses more properties than the limit and a property that nests too deep', () => {
		const { total } = fixture()
		const holds = { op: 'gte', args: [{ formula: total }, int('0')] }
		const many = Object.fromEntries(Array.from({ length: MAX_RULE_PROPERTIES + 1 }, (_, index) => [newId(), { key: `p${index}`, holds }]))
		expect(codes({ properties: many })).toEqual([['semantic.property_invalid', '/expression/properties']])
		let deep: unknown = { op: 'gte', args: [{ formula: total }, int('0')] }
		for (let level = 0; level < 60; level++) deep = { op: 'not', args: [deep] }
		const id = newId()
		expect(codes({ properties: { [id]: { key: 'p', holds: deep } } })).toEqual([['semantic.property_invalid', `/expression/properties/${id}`]])
	})

	it('normalizes the numeric literals of a property on write (D369)', () => {
		const { total, coupon, property } = fixture()
		const expression = { properties: { [property]: { key: 'p', followUp: { [coupon]: int('007') }, holds: { op: 'gte', args: [{ formula: total }, { literal: { type: 'decimal', scale: 2, value: '1.50' } }] } } } }
		const normalized = normalizeRuleExpression(expression as unknown as StoredRuleExpression) as { properties: Record<string, { key: string; followUp: Record<string, { literal: { value: string } }>; holds: { args: [unknown, { literal: { value: string } }] } }> }
		expect(normalized.properties[property]!.key).toBe('p')
		expect(normalized.properties[property]!.holds.args[1].literal.value).toBe('1.5')
	})
})
