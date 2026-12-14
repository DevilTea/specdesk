import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { clearEventPathReplayCache } from '../src/platform/semantic/event-path'
import { anchorAssumeDependencies, propertyDependencies } from '../src/platform/semantic/expression-impact'
import { indexInvariantAnchors, indexWorld } from '../src/platform/semantic/index-contributors'
import type { LegacyLifecycleInput } from '../src/platform/semantic/lifecycle-import'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, revisionOf, stored, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據（W-03g2；21 §2 的關係表「作者撰寫的性質的引用 → 名詞、公式、Predicate」、§5「依賴圖」〔推得：D330、D359〕：邊包括 invariant 錨點的 Predicate 和
// 作者撰寫的性質的引用；11 §6「抽樣和 `assume`」〔共識：D368〕：錨點的 `assume` 寫法和性質的 `assume` 相同）：
// - 性質引用的名詞、公式、Predicate 值的語意改變，或沿依賴被波及時，持有性質的 Rule 受影響，位置是那個性質；
// - 只改說明文字（`key`、`title`）不遞移，只有直接引用的一方受影響（D147）；
// - 沒有 base（改之前先查）時，給的資源裡的定義都當成改了，性質照樣算到；
// - 錨點的 `assume` 引用的名詞、定義被波及時，持有錨點的 Rule 受影響；`assume` 只決定抽樣的樣本，範圍內的例子列不因此受影響。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
	clearDerivedPathsCache()
	clearEventPathReplayCache()
})

const money = (value: string) => ({ literal: { type: 'money', currency: 'TWD', value } })

/** 兩個性質：`shippingNonNegative` 讀運費（沿 freeShipping、discounted 依賴小計和折價券）；`couponNonNegative` 只讀折價券。 */
const CLAIMS: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:claims', data: {
	parent: 'tmp:order',
	statement: '運費和折價券都不是負的。',
	expression: { properties: {
		shippingNonNegative: { holds: { op: 'gte', args: [{ formula: 'shipping' }, money('0')] } },
		couponNonNegative: { holds: { op: 'gte', args: [{ noun: 'coupon' }, money('0')] } },
	} },
} }

type Ids = Readonly<Record<string, string>>
type Via = Readonly<{ changed: string; relation: string; path: string }>

async function workspace(extra: readonly SemanticOperation[]): Promise<Readonly<{ engine: FileNativePersistence; ids: Ids }>> {
	const { engine } = await expressionWorkspace(cleanup)
	return { engine, ids: (await write(engine, [...ORDER_NOUNS, ...ORDER_RULES, ...extra])).aliases }
}

/** 一條 Rule 的性質：`key` → 元素 ID。 */
async function propertyIds(engine: FileNativePersistence, rule: string): Promise<Readonly<Record<string, string>>> {
	const properties = ((await stored(engine, 'rule', rule)).expression as { properties: Record<string, { key: string }> }).properties
	return Object.fromEntries(Object.entries(properties).map(([id, property]) => [property.key, id]))
}

/** 改一個資源之後的 Impact：受影響的節點 ID → 造成影響的引用。`change` 拿到的是 key 檢視的內容（公式、Predicate 依 `key`），和寫入的格式一致。 */
async function impactAfter(engine: FileNativePersistence, kind: 'rule' | 'noun', id: string, change: (data: JsonObject) => JsonObject): Promise<ReadonlyMap<string, readonly Via[]>> {
	const before = await indexOf(engine)
	const data = (await readSemanticNodeById(engine, id)).view!.node.data
	await write(engine, [{ op: 'update', id, data: change(structuredClone(data)) }], { [id]: await revisionOf(engine, kind, id) })
	return new Map(computeImpact(await indexOf(engine), [id], PRODUCT_IMPACT_POLICY, new Set(), before).map(node => [node.id, node.via.map(via => ({ changed: via.changed, relation: via.relation, path: via.path }))]))
}

type ViewFormulas = { formulas: Record<string, { title?: string; expression: unknown }> }
const formulaOf = (data: JsonObject, key: string) => (data.expression as ViewFormulas).formulas[key]!

describe('Impact of authored properties (W-03g2; 21 §5 dependency graph)', () => {
	it('affects the Rule holding a property when a formula the property reads through its dependencies changes', async () => {
		const { engine, ids } = await workspace([CLAIMS])
		const claims = ids['tmp:claims']!
		const subtotal = ids['tmp:subtotal']!
		const properties = await propertyIds(engine, claims)
		const impact = await impactAfter(engine, 'rule', subtotal, (data) => {
			const formula = formulaOf(data, 'discounted')
			formula.expression = { op: 'sub', args: [formula.expression, money('1')] }
			return data
		})
		// 只有讀運費的性質被波及；只讀折價券的性質不依賴 discounted。
		expect(impact.get(claims)).toEqual([{ changed: subtotal, relation: 'expression.dependency', path: `/expression/properties/${properties.shippingNonNegative}` }])
	})

	it('lists only the direct reference when the Rule already references the changed noun itself', async () => {
		const { engine, ids } = await workspace([CLAIMS])
		const claims = ids['tmp:claims']!
		const coupon = ids['tmp:coupon']!
		const properties = await propertyIds(engine, claims)
		const impact = await impactAfter(engine, 'noun', coupon, data => ({ ...data, type: { type: 'money', currency: 'TWD', scale: 0, min: '0', max: '5000' } }))
		// 直接引用折價券的性質照 D147 已經在 Impact 裡（位置是引用本身）。讀運費的性質也沿依賴被波及，但同一條 Rule 已經因為同一個被改的資源直接受影響，
		// 不再另外列遞移的理由（`impact.ts`，和公式、Predicate 相同）。
		expect(impact.get(claims)).toEqual([{ changed: coupon, relation: 'expression.noun', path: `/expression/properties/${properties.couponNonNegative}/holds/args/0/noun` }])
	})

	it('does not follow dependencies for a wording change: only the direct referrer is affected (D147)', async () => {
		const { engine, ids } = await workspace([CLAIMS])
		const claims = ids['tmp:claims']!
		// discounted 改 title：性質沒有直接引用它，不受影響。
		const far = await impactAfter(engine, 'rule', ids['tmp:subtotal']!, (data) => {
			formulaOf(data, 'discounted').title = '折扣後的金額'
			return data
		})
		expect(far.has(claims)).toBe(false)
		// shipping 改 title：性質直接引用它，照 D147 受影響，但不是沿依賴。
		const near = await impactAfter(engine, 'rule', ids['tmp:shipping']!, (data) => {
			formulaOf(data, 'shipping').title = '運費金額'
			return data
		})
		expect(near.get(claims)!.map(item => item.relation)).toEqual(['expression.formula'])
	})

	it('lists the Rule when asking before a change, without a base', async () => {
		const { engine, ids } = await workspace([CLAIMS])
		const claims = ids['tmp:claims']!
		const properties = await propertyIds(engine, claims)
		const impact = computeImpact(await indexOf(engine), [ids['tmp:subtotal']!], PRODUCT_IMPACT_POLICY)
		expect(impact.find(node => node.id === claims)!.via.map(via => [via.relation, via.path])).toEqual([['expression.dependency', `/expression/properties/${properties.shippingNonNegative}`]])
		// 性質是終點：查持有性質的 Rule 時，沒有東西因為性質受影響。
		expect(computeImpact(await indexOf(engine), [claims], PRODUCT_IMPACT_POLICY)).toEqual([])
	})

	it('reads the references of assume, followUp and holds as dependencies', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'rule', alias: 'tmp:claims', data: {
			parent: 'tmp:order',
			statement: '數量加倍時，貨到付款的運費不會變少。',
			expression: { properties: { moreIsNotCheaper: {
				assume: { op: 'eq', args: [{ noun: 'paymentMethod' }, { literal: { type: 'enum', value: 'cashOnDelivery' } }] },
				followUp: { items: { op: 'map', set: { quantity: { op: 'mul', args: [{ field: 'quantity' }, { literal: { type: 'integer', value: '2' } }] } } }, coupon: { noun: 'coupon' } },
				holds: { op: 'lte', args: [{ formula: 'shipping' }, { formula: 'shipping' }] },
			} } },
		} }])
		const world = indexWorld(await indexOf(engine))
		const [property] = world.propertiesOf(ids['tmp:claims']!)
		const shipping = world.definitionsOf(ids['tmp:shipping']!).find(definition => definition.element.key === 'shipping')!
		expect(propertyDependencies(world, property!)).toEqual([ids['tmp:coupon'], ids['tmp:items'], ids['tmp:paymentMethod'], shipping.id].sort())
	})
})

/** 付款：draft → awaitingPayment → paid／rejected。 */
const PAYMENT: LegacyLifecycleInput = {
	subject: { title: '付款', summary: '訂單的付款狀態。' },
	model: { kind: 'fsm', id: 'payment', initial: 'draft', states: { draft: { on: { submit: 'awaitingPayment' } }, awaitingPayment: { on: { paymentAccepted: 'paid', paymentRejected: 'rejected' } }, paid: {}, rejected: {} } },
	events: { paymentAccepted: { condition: true }, paymentRejected: { condition: true } },
}

describe('Impact of an invariant anchor\'s assume (W-03g2; 11 §6, D368; 21 §5, D383)', () => {
	/** 等待付款時折價券不超過小計；`assume` 是「大量」（bulk Rule 的 Predicate，依賴件數）。Predicate 本身不依賴件數，持有錨點的 Rule 也沒有直接引用件數。 */
	const count: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:count', data: { key: 'count', title: '件數', definition: '件數。', type: { type: 'integer', min: '0', max: '100' } } }
	const bulk: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:bulk', data: { parent: 'tmp:order', statement: '十件以上算大量。', expression: { predicates: { bulk: { predicate: { op: 'gte', args: [{ noun: 'count' }, { literal: { type: 'integer', value: '10' } }] } } } } } }
	const invariant = (assume?: JsonObject): SemanticOperation => ({ op: 'create', kind: 'rule', alias: 'tmp:invariant', data: {
		parent: 'tmp:order',
		statement: '等待付款時，折價券不超過小計。',
		expression: { predicates: { couponWithinSubtotal: { predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'subtotal' }] } } } },
		anchors: [{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'couponWithinSubtotal', ...(assume ? { assume } : {}) }],
	} })
	const lifecycle: SemanticOperation = { op: 'create', kind: 'lifecycle', alias: 'tmp:payment', data: keyViewOf(PAYMENT) }
	const rows: SemanticOperation = { op: 'create', kind: 'scenario', alias: 'tmp:rows', data: { title: '等待付款', when: ['顧客結帳'], then: ['看到結果'], demonstrates: ['tmp:shipping'],
		examples: { inputs: ['items', 'coupon', { lifecycleId: 'tmp:payment' }], expects: [], rows: [{ source: 'requirement', values: { items: [{ unitPrice: '500', quantity: '1' }], coupon: '0', payment: 'awaitingPayment' }, expect: {} }] } } }
	const widerCount = (data: JsonObject) => ({ ...data, type: { type: 'integer', min: '0', max: '500' } })

	it('affects the Rule holding the anchor when something assume depends on changes, but not the rows in its scope', async () => {
		const { engine, ids } = await workspace([count, bulk, lifecycle, invariant({ predicate: 'bulk' }), rows])
		const changed = ids['tmp:count']!
		const impact = await impactAfter(engine, 'noun', changed, widerCount)
		expect(impact.get(ids['tmp:invariant']!)).toEqual([{ changed, relation: 'anchors.dependency', path: '/anchors/0' }])
		// `assume` 只決定抽樣的樣本；列的檢查讀的是 Predicate，它不依賴件數。
		const examples = (await stored(engine, 'scenario', ids['tmp:rows']!)).examples as { rows: { id: string }[] }
		expect(impact.has(examples.rows[0]!.id)).toBe(false)
	})

	it('does not affect it without assume: the Predicate does not read the changed noun', async () => {
		const { engine, ids } = await workspace([count, bulk, lifecycle, invariant(), rows])
		const impact = await impactAfter(engine, 'noun', ids['tmp:count']!, widerCount)
		expect(impact.has(ids['tmp:invariant']!)).toBe(false)
		// 直接引用件數的 bulk Rule 照 D147 受影響，確認這次修改確實算得出 Impact。
		expect(impact.get(ids['tmp:bulk']!)!.map(item => item.relation)).toEqual(['expression.noun'])
	})

	it('reads the references of assume as dependencies of the anchor', async () => {
		const { engine, ids } = await workspace([count, bulk, lifecycle, invariant({ op: 'all', args: [{ predicate: 'bulk' }, { op: 'eq', args: [{ noun: 'paymentMethod' }, { literal: { type: 'enum', value: 'card' } }] }] }), rows])
		const index = await indexOf(engine)
		const world = indexWorld(index)
		const [anchor] = indexInvariantAnchors(index).ofRule(ids['tmp:invariant']!)
		const [predicate] = world.definitionsOf(ids['tmp:bulk']!)
		expect(anchorAssumeDependencies(world, anchor!)).toEqual([ids['tmp:paymentMethod'], predicate!.id].sort())
		// 沒有寫 `assume` 的錨點沒有這種依賴。
		const plain = await workspace([lifecycle, invariant(), rows])
		const plainIndex = await indexOf(plain.engine)
		expect(anchorAssumeDependencies(indexWorld(plainIndex), indexInvariantAnchors(plainIndex).ofRule(plain.ids['tmp:invariant']!)[0]!)).toEqual([])
	})
})
