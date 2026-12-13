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
