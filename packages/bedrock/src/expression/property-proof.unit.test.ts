// 性質的證明（W-03b3 驗收 5、D347 第 4 點）：`proveExpression` 收 `property` 和 `vacuous` 兩種主張，證得出的是證明，
// 找到的反例用求值器重算過。和「把每一組輸入都求值」的比對在 proof-properties.unit.test.ts。
import type { ExpressionDefinition, ExpressionNode, ExpressionPredicate, ExpressionProperty } from './types'
import { describe, expect, it } from 'vitest'
import { defineExpression } from './definition'
import { evaluateExpressionProperty } from './evaluation'
import { proveExpression } from './proof'

const int = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
const money = (value: string): ExpressionNode => ({ literal: { type: 'money', currency: 'TWD', value } })
const noun = (name: string): ExpressionNode => ({ noun: name })
const ref = (name: string): ExpressionNode => ({ formula: name })
const after = (name: string): ExpressionNode => ({ formula: name, run: 'followUp' })
const field = (name: string): ExpressionNode => ({ field: name })
const is = (op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const twd = (range: { min?: string, max?: string } = {}) => ({ type: 'money' as const, currency: 'TWD', scale: 0, ...range })
const same: ExpressionPredicate = is('eq', noun('coupon'), noun('coupon'))
const perCoupon: ExpressionNode = { op: 'div', args: [money('1000'), noun('coupon')], scale: 0, rounding: 'down' }

/** 折扣後滿 1000 免運的訂單；明細的金額已經算好，所以整份定義在線性片段裡。 */
function shop(properties: Record<string, ExpressionProperty>): ExpressionDefinition {
	return {
		nouns: {
			items: { type: { type: 'list', maxItems: 3, fields: { amount: twd({ min: '0', max: '5000' }), gift: { type: 'boolean' } } } },
			coupon: { type: twd({ min: '0', max: '500' }) },
		},
		formulas: {
			subtotal: { type: twd({ min: '0' }), expression: { op: 'sum', list: 'items', of: field('amount') } },
			discounted: { type: twd({ min: '0' }), expression: { op: 'max', args: [{ op: 'sub', args: [ref('subtotal'), noun('coupon')] }, money('0')] } },
			shipping: { type: twd({ min: '0', max: '80' }), expression: { op: 'if', condition: is('gte', ref('discounted'), money('1000')), then: money('0'), else: money('80') } },
			total: { type: twd({ min: '0' }), expression: { op: 'add', args: [ref('discounted'), ref('shipping')] } },
			share: { type: { type: 'integer', min: '0' }, expression: perCoupon },
			smallCoupon: { type: twd({ min: '0', max: '400' }), expression: noun('coupon') },
			ratios: { type: { type: 'integer', min: '0' }, expression: { op: 'sum', list: 'items', of: { op: 'div', args: [money('1000'), field('amount')], scale: 0, rounding: 'down' } } },
			average: { type: twd({ min: '0' }), expression: { op: 'div', args: [ref('subtotal'), { op: 'sum', list: 'items', of: int('1') }], scale: 0, rounding: 'down' } },
		},
		predicates: {
			freeShipping: { predicate: is('eq', ref('shipping'), money('0')) },
		},
		properties,
	}
}

function valid(definition: unknown) {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

const moreCoupon: ExpressionProperty = { followUp: { coupon: { op: 'add', args: [noun('coupon'), money('1')] } }, holds: is('lte', after('total'), ref('total')) }
function handle() {
	return valid(shop({
		moreCoupon,
		moreCouponLessDiscounted: { followUp: { coupon: { op: 'add', args: [noun('coupon'), money('1')] } }, holds: is('lte', after('discounted'), ref('discounted')) },
		zeroCoupon: { assume: is('eq', noun('coupon'), money('0')), holds: is('eq', ref('discounted'), ref('subtotal')) },
		moreAmount: { followUp: { items: { op: 'map', set: { amount: { op: 'add', args: [field('amount'), money('1')] } } } }, holds: is('gte', after('subtotal'), ref('subtotal')) },
		moreAmountStrict: { followUp: { items: { op: 'map', set: { amount: { op: 'add', args: [field('amount'), money('1')] } } } }, holds: is('gt', after('subtotal'), ref('subtotal')) },
		keepsShipping: { followUp: { coupon: money('0') }, holds: { op: 'any', args: [{ op: 'not', args: [{ predicate: 'freeShipping' }] }, { predicate: 'freeShipping', run: 'followUp' }] } },
		impossible: { assume: is('gt', noun('coupon'), money('500')), holds: same },
		clash: { assume: { op: 'all', args: [is('gte', ref('discounted'), money('1000')), is('eq', ref('shipping'), money('80'))] }, holds: same },
		tooFar: { followUp: { coupon: { op: 'add', args: [noun('coupon'), money('501')] } }, holds: same },
		alwaysFails: { assume: is('eq', noun('coupon'), money('500')), holds: is('gte', ref('smallCoupon'), money('0')) },
	}))
}

/** 每一筆有只有下界、只有上界、沒有界的欄位各一個；第二組輸入用 `map` 逐筆改。 */
function ledger(properties: Record<string, ExpressionProperty>): ExpressionDefinition {
	const whole = { type: 'integer' as const }
	const total = (name: string): ExpressionNode => ({ op: 'sum', list: 'rows', of: field(name) })
	return {
		nouns: {
			rows: { type: { type: 'list', maxItems: 2, fields: { low: { ...whole, min: '0' }, high: { ...whole, max: '9' }, free: whole } } },
		},
		formulas: {
			lows: { type: whole, expression: total('low') },
			highs: { type: whole, expression: total('high') },
			frees: { type: whole, expression: total('free') },
		},
		properties,
	}
}
const each = (name: string, by: string): ExpressionProperty['followUp'] => ({ rows: { op: 'map', set: { [name]: { op: 'add', args: [field(name), int(by)] } } } })

describe('follow-up inputs that change every row of a list', () => {
	it('keeps the follow-up rows inside the one bound a field has', () => {
		const handle = valid(ledger({
			// 只有下界的欄位減 1：減到負的那一筆超出範圍，這種配對不算，所以第二次的加總不會是負的。
			lower: { followUp: each('low', '-1'), holds: is('gte', after('lows'), int('0')) },
			// 只有上界的欄位加 1：最多兩筆、每筆最多 9。
			raise: { followUp: each('high', '1'), holds: is('lte', after('highs'), int('18')) },
			raiseTooFar: { followUp: each('high', '1'), holds: is('lte', after('highs'), int('17')) },
		}))
		expect(proveExpression(handle, { kind: 'property', property: 'lower' }))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(handle, { kind: 'property', property: 'raise' }))
			.toEqual({ status: 'proved', method: 'linear' })
		const result = proveExpression(handle, { kind: 'property', property: 'raiseTooFar' })
		expect(result)
			.toMatchObject({ status: 'counterexample', method: 'linear' })
		expect(evaluateExpressionProperty(handle, 'raiseTooFar', (result as { inputs: Record<string, unknown> }).inputs))
			.toMatchObject({ outcome: 'violated' })
	})

	it('has nothing to keep in range when the field has no bound', () => {
		const handle = valid(ledger({
			shift: { followUp: each('free', '1'), holds: is('gte', after('frees'), ref('frees')) },
			shiftStrict: { followUp: each('free', '1'), holds: is('gt', after('frees'), ref('frees')) },
		}))
		expect(proveExpression(handle, { kind: 'property', property: 'shift' }))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(handle, { kind: 'property', property: 'shiftStrict' }))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { rows: [] } })
		// 沒有界的欄位怎麼改都在範圍內：這個性質一定檢查得到東西。
		expect(proveExpression(handle, { kind: 'vacuous', property: 'shift' }))
			.toMatchObject({ status: 'counterexample' })
	})

	it('reads a list written directly in `holds` from the first evaluation', () => {
		// `holds` 裡直接寫的加總讀原本的輸入，只有標了 followUp 的引用讀改過的那一組：有明細時兩邊差了筆數。
		const handle = valid(ledger({
			sameSum: { followUp: each('free', '1'), holds: is('eq', after('frees'), { op: 'sum', list: 'rows', of: field('free') }) },
			movedSum: { followUp: each('free', '1'), holds: is('gte', after('frees'), { op: 'sum', list: 'rows', of: field('free') }) },
		}))
		const result = proveExpression(handle, { kind: 'property', property: 'sameSum' })
		expect(result)
			.toMatchObject({ status: 'counterexample', method: 'linear' })
		expect(evaluateExpressionProperty(handle, 'sameSum', (result as { inputs: Record<string, unknown> }).inputs))
			.toMatchObject({ outcome: 'violated' })
		expect(proveExpression(handle, { kind: 'property', property: 'movedSum' }))
			.toEqual({ status: 'proved', method: 'linear' })
	})
})

describe('proveExpression on authored properties', () => {
	it('proves a property that holds for every pair of inputs', () => {
		expect(proveExpression(handle(), { kind: 'property', property: 'moreCouponLessDiscounted' }))
			.toEqual({ status: 'proved', method: 'linear' })
		// 前提是折價券為 0：折扣後的金額等於小計。
		expect(proveExpression(handle(), { kind: 'property', property: 'zeroCoupon' }))
			.toEqual({ status: 'proved', method: 'linear' })
		// 第二組的免運判定讀的是改過折價券之後的那一次求值。
		expect(proveExpression(handle(), { kind: 'property', property: 'keepsShipping' }))
			.toEqual({ status: 'proved', method: 'linear' })
	})

	it('finds the pair of inputs that breaks a property and confirms it by evaluation', () => {
		// 小計 1000、折價券 0 → 1：折扣後 1000 → 999，運費 0 → 80，總額 1000 → 1079。
		const result = proveExpression(handle(), { kind: 'property', property: 'moreCoupon' })
		expect(result)
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { coupon: '0', items: [{ amount: '1000', gift: false }] } })
		expect(evaluateExpressionProperty(handle(), 'moreCoupon', { coupon: '0', items: [{ amount: '1000', gift: false }] }))
			.toMatchObject({ outcome: 'violated', followUp: { coupon: '1' } })
	})

	it('leaves the pairs whose follow-up inputs leave their range outside the claim', () => {
		// 金額到上限的那一筆加 1 之後超出範圍，這種樣本是捨棄，不是反例。
		expect(proveExpression(handle(), { kind: 'property', property: 'moreAmount' }))
			.toEqual({ status: 'proved', method: 'linear' })
		// 空的明細加總前後都是 0，嚴格大於不成立。
		expect(proveExpression(handle(), { kind: 'property', property: 'moreAmountStrict' }))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { items: [] } })
	})

	it('treats a failed evaluation as outside the claim, the same as the evaluator does', () => {
		// 前提成立時 `holds` 用到的公式一定超出它宣告的範圍：求值失敗不算違反，也沒有走到 `holds`。
		expect(evaluateExpressionProperty(handle(), 'alwaysFails', { coupon: '500' }))
			.toMatchObject({ outcome: 'failed' })
		expect(proveExpression(handle(), { kind: 'property', property: 'alwaysFails' }))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(handle(), { kind: 'vacuous', property: 'alwaysFails' }))
			.toEqual({ status: 'proved', method: 'linear' })
	})

	it('proves that a property never gets to check anything', () => {
		// 前提超出名詞的範圍：區間分析就知道它不會成立。
		expect(proveExpression(handle(), { kind: 'vacuous', property: 'impossible' }))
			.toEqual({ status: 'proved', method: 'interval' })
		// 前提的兩半各自都可能成立，合起來不可能：要線性整數算術。
		expect(proveExpression(handle(), { kind: 'vacuous', property: 'clash' }))
			.toEqual({ status: 'proved', method: 'linear' })
		// 第二組輸入一定超出範圍：每個樣本都會被捨棄。
		expect(proveExpression(handle(), { kind: 'vacuous', property: 'tooFar' }))
			.toEqual({ status: 'proved', method: 'linear' })
		// 什麼都檢查不到的性質本身是「成立」的。
		for (const property of ['impossible', 'clash', 'tooFar']) {
			expect(proveExpression(handle(), { kind: 'property', property }))
				.toEqual({ status: 'proved', method: 'linear' })
		}
	})

	it('returns inputs that reach holds as the counterexample of a vacuous claim', () => {
		for (const property of ['moreCoupon', 'zeroCoupon', 'moreAmount', 'keepsShipping']) {
			const result = proveExpression(handle(), { kind: 'vacuous', property })
			expect(result)
				.toMatchObject({ status: 'counterexample', method: 'linear' })
			if (result.status !== 'counterexample')
				throw new Error('unreachable')
			expect(['holds', 'violated'])
				.toContain((evaluateExpressionProperty(handle(), property, result.inputs) as { outcome: string }).outcome)
		}
		expect(proveExpression(handle(), { kind: 'vacuous', property: 'zeroCoupon' }))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { coupon: '0', items: [] } })
	})

	it('rejects a property the definition does not have', () => {
		const invalid = { status: 'incomplete', reason: 'invalid', diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path: ['properties', 'missing'], message: 'Unknown property "missing"' }] }
		expect(proveExpression(handle(), { kind: 'property', property: 'missing' }))
			.toEqual(invalid)
		expect(proveExpression(handle(), { kind: 'vacuous', property: 'missing' }))
			.toEqual(invalid)
		expect(proveExpression(handle(), { kind: 'property' } as never))
			.toMatchObject({ status: 'incomplete', reason: 'invalid', diagnostics: [{ code: 'QUERY_INVALID' }] })
	})

	it('points a part outside the fragment back to where the author wrote it', () => {
		const outside = valid(shop({
			inAssume: { assume: is('gt', perCoupon, int('0')), holds: same },
			inHolds: { holds: { op: 'any', args: [same, is('gt', perCoupon, int('0'))] } },
			inFollowUp: { followUp: { coupon: { op: 'div', args: [noun('coupon'), { op: 'sum', list: 'items', of: int('1') }], scale: 0, rounding: 'down' } }, holds: same },
			inSecondRun: { followUp: { coupon: { op: 'add', args: [noun('coupon'), money('1')] } }, holds: is('gte', after('share'), int('3')) },
			inMappedRun: { followUp: { items: { op: 'map', set: { amount: { op: 'add', args: [field('amount'), money('1')] } } } }, holds: is('gte', after('average'), money('1')) },
			inMappedSum: { followUp: { items: { op: 'map', set: { amount: { op: 'add', args: [field('amount'), money('1')] } } } }, holds: is('gte', after('ratios'), int('1')) },
		}))
		const unsupported = (property: string) => {
			const result = proveExpression(outside, { kind: 'property', property })
			expect(result)
				.toMatchObject({ status: 'incomplete', reason: 'nonlinear', method: 'linear', diagnostics: [{ code: 'PROOF_UNSUPPORTED', severity: 'incomplete' }] })
			return result.status === 'incomplete' ? result.diagnostics[0]!.path : []
		}
		expect(unsupported('inAssume'))
			.toEqual(['properties', 'inAssume', 'assume', 'args', 0])
		expect(unsupported('inHolds'))
			.toEqual(['properties', 'inHolds', 'holds', 'args', 1, 'args', 0])
		expect(unsupported('inFollowUp'))
			.toEqual(['properties', 'inFollowUp', 'followUp', 'coupon'])
		// 第二組輸入用到的公式是改寫出來的副本，位置指回原本的公式。
		expect(unsupported('inSecondRun'))
			.toEqual(['formulas', 'share', 'expression'])
		expect(unsupported('inMappedRun'))
			.toEqual(['formulas', 'average', 'expression'])
		// 副本的加總裡，欄位換成了 `map` 的式子，節點對不回去，只指到公式。
		expect(unsupported('inMappedSum'))
			.toEqual(['formulas', 'ratios'])
	})
})

describe('a map that sets an enum or set field (D361, D375)', () => {
	// `map` 把欄位設成一個字面值時，Predicate 讀到的是那個值；值和 Predicate 裡的字面值沒有交集是性質要回答的問題，不是寫錯的比較。
	const value = (name: string): ExpressionNode => ({ literal: { type: 'enum', value: name } })
	const tags = (...values: string[]): ExpressionNode => ({ literal: { type: 'set', values } })
	const every = (holds: ExpressionPredicate): ExpressionPredicate => ({ op: 'forall', list: 'tickets', holds })
	const set = (fields: Record<string, ExpressionNode>): ExpressionProperty['followUp'] => ({ tickets: { op: 'map', set: fields } })
	const define = (predicates: Record<string, ExpressionPredicate>, properties: Record<string, ExpressionProperty>): ExpressionDefinition => ({
		nouns: {
			tickets: { type: { type: 'list', maxItems: 2, fields: { status: { type: 'enum', values: ['open', 'closed', 'void'] }, tags: { type: 'set', values: ['a', 'b', 'c'] }, qty: { type: 'integer', min: '0', max: '9' } } } },
		},
		predicates: Object.fromEntries(Object.entries(predicates)
			.map(([name, predicate]) => [name, { predicate }])),
		properties,
	})
	const prove = (predicate: ExpressionPredicate, fields: Record<string, ExpressionNode>) =>
		proveExpression(valid(define({ p: predicate }, { p1: { assume: { predicate: 'p' }, followUp: set(fields), holds: { predicate: 'p', run: 'followUp' } } })), { kind: 'property', property: 'p1' })

	it('answers a comparison with a value the map never sets', () => {
		expect(prove(every(is('neq', field('status'), value('open'))), { status: value('closed') }).status)
			.toBe('proved')
		expect(prove(every(is('eq', field('status'), value('open'))), { status: value('closed') }))
			.toMatchObject({ status: 'counterexample' })
		// 只有一支沒有交集：`if` 逐支比也一樣。
		const mostly: ExpressionNode = { op: 'if', condition: is('eq', field('qty'), int('0')), then: value('closed'), else: field('status') }
		expect(prove(every(is('neq', field('status'), value('void'))), { status: mostly }).status)
			.toBe('proved')
		expect(prove(every({ op: 'in', args: [field('status'), [value('open'), value('void')]] }), { status: value('closed') }))
			.toMatchObject({ status: 'counterexample' })
		expect(prove(is('lte', { op: 'count', list: 'tickets', where: is('eq', field('status'), value('void')) }, int('0')), { status: value('closed') }).status)
			.toBe('proved')
	})

	it('answers set operations on a field the map sets to other values', () => {
		expect(prove(every({ op: 'contains', args: [field('tags'), value('a')] }), { tags: tags('b') }))
			.toMatchObject({ status: 'counterexample' })
		expect(prove(every({ op: 'subset', args: [field('tags'), tags('b', 'c')] }), { tags: tags('b') }).status)
			.toBe('proved')
		expect(prove(every({ op: 'subset', args: [tags('a'), field('tags')] }), { tags: tags('b') }))
			.toMatchObject({ status: 'counterexample' })
		expect(prove(every({ op: 'isEmpty', args: [{ op: 'intersect', args: [field('tags'), tags('a')] }] }), { tags: tags('b') }).status)
			.toBe('proved')
	})

	it('keeps every value of the field in the intersection over an empty list (D466)', () => {
		// 空的 list 的交集是欄位的全部值（3 個），不是 `map` 設成的那一個。
		const few = is('lte', { op: 'count', arg: { op: 'intersectOver', list: 'tickets', of: field('tags') } }, int('1'))
		const handle = valid(define({ few }, { p1: { followUp: set({ tags: tags('b') }), holds: { predicate: 'few', run: 'followUp' } } }))
		expect(evaluateExpressionProperty(handle, 'p1', { tickets: [] }))
			.toMatchObject({ outcome: 'violated' })
		expect(proveExpression(handle, { kind: 'property', property: 'p1' }))
			.toMatchObject({ status: 'counterexample', inputs: { tickets: [] } })
		const some = is('gte', { op: 'count', arg: { op: 'intersectOver', list: 'tickets', of: field('tags') } }, int('1'))
		expect(prove(some, { tags: tags('b') }).status)
			.toBe('proved')
	})

	it('still rejects the comparison when the author writes it (D375)', () => {
		const written = (properties: Record<string, ExpressionProperty>, predicates: Record<string, ExpressionPredicate> = {}) =>
			defineExpression(define(predicates, properties))
		expect(written({}, { p: is('eq', value('open'), value('closed')) }))
			.toMatchObject({ valid: false, diagnostics: [{ code: 'TYPE_MISMATCH' }] })
		expect(written({ p1: { holds: every({ op: 'subset', args: [tags('a'), tags('b')] }) } }))
			.toMatchObject({ valid: false, diagnostics: [{ code: 'TYPE_MISMATCH' }] })
	})
})
