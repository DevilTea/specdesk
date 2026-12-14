import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { blocksMerge } from '../src/platform/derived-index/validate'
import { anchorAssumeReferences, validateAnchorsField } from '../src/platform/semantic/anchors'
import type { LegacyLifecycleInput } from '../src/platform/semantic/lifecycle-import'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { brief, expressionWorkspace, ORDER_NOUNS, ORDER_RULES, refusal, revisionOf, stored, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據（W-03g2，docs/plan/phase-1.md 的 W-03g2 列第 7 點；11 §6「invariant 錨點連到 Predicate 時」、§7.3，D368）：
// - `assume` 是 Predicate 運算式，引用存 ID；非 invariant 或沒有 `predicate` 的錨點寫了 `assume` 時寫入拒絕。
// - MCP 的 key 檢視：引用寫名稱、enum 字面值寫傳輸值（也可以寫 ID），名稱看整批套用之後的狀態；讀取時寫回會解析回同一個 ID 才寫名稱
//   （11 §2〔推得：D323、D324〕、D341）。
// - `assume` 引用的目標不存在是 validate 的 error（擋 merge），已刪除只警告（D110）。
// 抽樣和證據層級的部分在後面的測試檔。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

const L = '01890000-0000-7000-8000-00000000000a'
const S = '01890000-0000-7000-8000-00000000000b'
const P = '01890000-0000-7000-8000-00000000000c'
const N = '01890000-0000-7000-8000-00000000000d'
const money = (value: string) => ({ literal: { type: 'money', currency: 'TWD', value } })
const positive = (noun: string) => ({ op: 'gte', args: [{ noun }, money('0')] })
const check = (anchor: JsonObject) => validateAnchorsField({ anchors: [anchor] }).map(item => [item.code, item.path])

describe('the assume of an invariant anchor: format (W-03g2 acceptance 7; 11 §6, D368)', () => {
	it('accepts a Predicate expression with ID references on an invariant anchor that links a Predicate', () => {
		expect(check({ lifecycleId: L, state: S, kind: 'invariant', predicate: P, assume: positive(N) })).toEqual([])
		expect(check({ lifecycleId: L, event: S, kind: 'invariant', predicate: P, assume: { op: 'all', args: [positive(N), { predicate: P }] } })).toEqual([])
	})

	it('refuses assume on an anchor that is not invariant or links no Predicate', () => {
		expect(check({ lifecycleId: L, event: S, kind: 'data', assume: positive(N) })).toEqual([['semantic.anchor_assume_misplaced', '/anchors/0/assume']])
		expect(check({ lifecycleId: L, event: S, kind: 'condition', assume: positive(N) })).toEqual([['semantic.anchor_assume_misplaced', '/anchors/0/assume']])
		expect(check({ lifecycleId: L, state: S, kind: 'invariant', assume: positive(N) })).toEqual([['semantic.anchor_assume_misplaced', '/anchors/0/assume']])
	})

	it('refuses an assume that is not a Predicate expression, names instead of IDs, run, and nesting that is too deep', () => {
		const anchor = (assume: unknown) => check({ lifecycleId: L, state: S, kind: 'invariant', predicate: P, assume } as JsonObject)
		expect(anchor('coupon >= 0')).toEqual([['semantic.anchor_assume_invalid', '/anchors/0/assume']])
		expect(anchor({ op: 'add', args: [{ noun: N }, money('1')] })).toEqual([['semantic.anchor_assume_invalid', '/anchors/0/assume']])
		expect(anchor(positive('coupon'))).toEqual([['semantic.anchor_assume_invalid', '/anchors/0/assume/args/0/noun']])
		expect(anchor({ op: 'gte', args: [{ noun: N, run: 'followUp' }, money('0')] })).toEqual([['semantic.anchor_assume_invalid', '/anchors/0/assume/args/0/run']])
		let deep: unknown = positive(N)
		for (let level = 0; level < 70; level += 1) deep = { op: 'not', args: [deep] }
		expect(anchor(deep)).toEqual([['semantic.anchor_assume_invalid', '/anchors/0/assume']])
	})

	it('lists the references of assume under the anchor, owned by the linked Predicate', () => {
		const anchors = [{ lifecycleId: L, event: S, kind: 'data' }, { lifecycleId: L, state: S, kind: 'invariant', predicate: P, assume: { op: 'all', args: [positive(N), { predicate: P }] } }]
		expect(anchorAssumeReferences(anchors).map(item => [item.kind, item.target, item.path, item.definition])).toEqual([
			['noun', N, '/anchors/1/assume/args/0/args/0/noun', P],
			['predicate', P, '/anchors/1/assume/args/1/predicate', P],
		])
		expect(anchorAssumeReferences(undefined)).toEqual([])
	})
})

/** 付款：draft → awaitingPayment → paid／rejected。 */
const PAYMENT: LegacyLifecycleInput = {
	subject: { title: '付款', summary: '訂單的付款狀態。' },
	model: { kind: 'fsm', id: 'payment', initial: 'draft', states: { draft: { on: { submit: 'awaitingPayment' } }, awaitingPayment: { on: { paymentAccepted: 'paid', paymentRejected: 'rejected' } }, paid: {}, rejected: {} } },
	events: { paymentAccepted: { condition: true }, paymentRejected: { condition: true } },
}

describe('the assume of an invariant anchor: stored on a Rule and resolved by validate (W-03g2 acceptance 7; D110, D368)', () => {
	it('keeps assume through a write, and reports a missing target as an error and a deleted one as a warning', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases: ids } = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES, { op: 'create', kind: 'lifecycle', alias: 'tmp:payment', data: keyViewOf(PAYMENT) }, { op: 'create', kind: 'rule', alias: 'tmp:invariant', data: {
			parent: 'tmp:order',
			statement: '等待付款時，折價券不超過小計。',
			expression: { predicates: { couponWithinSubtotal: { title: '折價券不超過小計', predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'subtotal' }] } } } },
			anchors: [{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'couponWithinSubtotal' }],
		} }])
		const rule = ids['tmp:invariant']!
		const coupon = ids['tmp:coupon']!
		const file = `semantic/rules/${rule}.json`
		const withAssume = async (assume: unknown, extra: JsonObject = {}) => {
			const data = (await readSemanticNodeById(engine, rule)).view!.node.data
			const anchors = (data.anchors as JsonObject[]).map(anchor => ({ ...anchor, ...extra, assume }))
			return write(engine, [{ op: 'update', id: rule, data: { ...data, anchors } as JsonObject }], { [rule]: await revisionOf(engine, 'rule', rule) })
		}
		await withAssume(positive(coupon))
		expect(((await stored(engine, 'rule', rule)).anchors as JsonObject[])[0]!.assume).toEqual(positive(coupon))
		expect(blocksMerge(await validate(engine))).toEqual([])
		// 寫入時拒絕：位置是請求裡的位置。
		expect(await refusal(withAssume('coupon >= 0'))).toEqual([['semantic.anchor_assume_invalid', '/operations/0/data/anchors/0/assume']])
		// 引用不存在：擋 merge。
		await withAssume(positive(N))
		expect(brief(await validate(engine), ['validation.target'])).toEqual([['error', 'validation.target_missing', file, '/anchors/0/assume/args/0/noun']])
		// 引用已刪除：只警告。
		await withAssume(positive(coupon))
		await write(engine, [{ op: 'delete', id: coupon }], { [coupon]: await revisionOf(engine, 'noun', coupon) })
		expect(brief(await validate(engine), ['validation.target']).filter(item => item[3].startsWith('/anchors'))).toEqual([['warning', 'validation.target_deleted', file, '/anchors/0/assume/args/0/noun']])
	})
})

describe('the assume of an invariant anchor in the MCP key view: names on write, names on read (W-03g2; 11 §2, D324, D341, D368)', () => {
	/** 等待付款時折價券不超過小計；錨點的 `assume` 在建立的同一批裡用名稱寫。 */
	async function workspace(assume: unknown) {
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases: ids } = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES, { op: 'create', kind: 'lifecycle', alias: 'tmp:payment', data: keyViewOf(PAYMENT) }, { op: 'create', kind: 'rule', alias: 'tmp:invariant', data: {
			parent: 'tmp:order',
			statement: '等待付款時，折價券不超過小計。',
			expression: { predicates: { couponWithinSubtotal: { title: '折價券不超過小計', predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'subtotal' }] } } } },
			anchors: [{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'couponWithinSubtotal', assume }],
		} }])
		const rule = ids['tmp:invariant']!
		const assumeOf = async () => ((await stored(engine, 'rule', rule)).anchors as JsonObject[])[0]!.assume
		const viewOf = async () => (await readSemanticNodeById(engine, rule)).view!.node.data
		const update = async (change: unknown) => {
			const data = await viewOf()
			return write(engine, [{ op: 'update', id: rule, data: { ...data, anchors: (data.anchors as JsonObject[]).map(anchor => ({ ...anchor, assume: change })) } as JsonObject }], { [rule]: await revisionOf(engine, 'rule', rule) })
		}
		return { engine, ids, rule, assumeOf, viewOf, update }
	}

	it('resolves names and enum wire values after the whole batch, stores IDs, and reads names back so that writing the read content back changes nothing', async () => {
		// 名詞、別條 Rule 的公式、這條 Rule 自己的 Predicate 和 enum 的傳輸值，都在同一批裡建立。
		const written = { op: 'all', args: [
			{ op: 'gte', args: [{ noun: 'Coupon' }, money('1.50')] },
			{ op: 'gte', args: [{ formula: 'subtotal' }, money('0')] },
			{ op: 'eq', args: [{ noun: 'paymentMethod' }, { literal: { type: 'enum', value: 'card' } }] },
			{ predicate: 'couponWithinSubtotal' },
		] }
		const { engine, ids, rule, assumeOf, viewOf } = await workspace(written)
		const method = (await stored(engine, 'noun', ids['tmp:paymentMethod']!)).type as { values: { id: string; value: string }[] }
		const card = method.values.find(value => value.value === 'card')!.id
		const expression = (await stored(engine, 'rule', rule)).expression as { predicates: Record<string, JsonObject> }
		const own = Object.keys(expression.predicates)[0]!
		const subtotal = Object.entries(((await stored(engine, 'rule', ids['tmp:subtotal']!)).expression as { formulas: Record<string, { key: string }> }).formulas).find(([, formula]) => formula.key === 'subtotal')![0]
		// 存 ID；數值字面值轉成正規形式（D369）。
		expect(await assumeOf()).toEqual({ op: 'all', args: [
			{ op: 'gte', args: [{ noun: ids['tmp:coupon'] }, money('1.5')] },
			{ op: 'gte', args: [{ formula: subtotal }, money('0')] },
			{ op: 'eq', args: [{ noun: ids['tmp:paymentMethod'] }, { literal: { type: 'enum', value: card } }] },
			{ predicate: own },
		] })
		// 讀到的是名稱（名稱照定義的 `key`，不是寫入時的大小寫）。
		const view = await viewOf()
		expect((view.anchors as JsonObject[])[0]).toMatchObject({ predicate: 'couponWithinSubtotal', assume: { op: 'all', args: [
			{ op: 'gte', args: [{ noun: 'coupon' }, money('1.5')] },
			{ op: 'gte', args: [{ formula: 'subtotal' }, money('0')] },
			{ op: 'eq', args: [{ noun: 'paymentMethod' }, { literal: { type: 'enum', value: 'card' } }] },
			{ predicate: 'couponWithinSubtotal' },
		] } })
		// 讀到的內容原樣寫回：存檔的內容不變。
		const before = await stored(engine, 'rule', rule)
		await write(engine, [{ op: 'update', id: rule, data: view as JsonObject }], { [rule]: await revisionOf(engine, 'rule', rule) })
		expect(await stored(engine, 'rule', rule)).toEqual(before)
	})

	it('reads the ID instead of a name that would not resolve back: the target is deleted', async () => {
		const { engine, ids, viewOf } = await workspace(positive('coupon'))
		const coupon = ids['tmp:coupon']!
		await write(engine, [{ op: 'delete', id: coupon }], { [coupon]: await revisionOf(engine, 'noun', coupon) })
		expect(((await viewOf()).anchors as JsonObject[])[0]!.assume).toEqual(positive(coupon))
	})

	it('refuses a name that does not resolve, a name of the wrong kind, an unknown enum value, and still refuses an expression that is not a Predicate', async () => {
		const { update, assumeOf } = await workspace(positive('coupon'))
		const before = await assumeOf()
		expect(await refusal(update(positive('voucher')))).toEqual([['semantic.expression_ref_unresolved', '/operations/0/data/anchors/0/assume/args/0/noun']])
		// subtotal 是公式，不是名詞。
		expect(await refusal(update(positive('subtotal')))).toEqual([['semantic.expression_ref_unresolved', '/operations/0/data/anchors/0/assume/args/0/noun']])
		expect(await refusal(update({ op: 'eq', args: [{ noun: 'paymentMethod' }, { literal: { type: 'enum', value: 'cheque' } }] }))).toEqual([['semantic.expression_ref_unresolved', '/operations/0/data/anchors/0/assume/args/1/literal/value']])
		// 形狀照舊檢查：位置是請求裡的位置。
		expect(await refusal(update({ op: 'add', args: [{ noun: 'coupon' }, money('1')] }))).toEqual([['semantic.anchor_assume_invalid', '/operations/0/data/anchors/0/assume']])
		expect(await refusal(update({ op: 'gte', args: [{ noun: 'coupon', run: 'followUp' }, money('0')] }))).toEqual([['semantic.anchor_assume_invalid', '/operations/0/data/anchors/0/assume/args/0/run']])
		let deep: unknown = positive('coupon')
		for (let level = 0; level < 70; level += 1) deep = { op: 'not', args: [deep] }
		expect(await refusal(update(deep))).toEqual([['semantic.anchor_assume_invalid', '/operations/0/data/anchors/0/assume']])
		expect(await assumeOf()).toEqual(before)
	})

	it('still refuses assume on an anchor that cannot have it when the assume is written with names', async () => {
		const { engine, rule, viewOf } = await workspace(positive('coupon'))
		const data = await viewOf()
		// 拿掉 `predicate`：沒有連到 Predicate 的錨點不能寫 `assume`。
		const anchors = (data.anchors as JsonObject[]).map(anchor => Object.fromEntries(Object.entries(anchor).filter(([field]) => field !== 'predicate')))
		expect(await refusal(write(engine, [{ op: 'update', id: rule, data: { ...data, anchors } as JsonObject }], { [rule]: await revisionOf(engine, 'rule', rule) }))).toEqual([['semantic.anchor_assume_misplaced', '/operations/0/data/anchors/0/assume']])
	})
})
