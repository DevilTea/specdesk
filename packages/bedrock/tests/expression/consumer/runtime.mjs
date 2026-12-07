import * as api from 'bedrock/expression'

function assert(condition, message) {
	if (!condition)
		throw new Error(message)
}
const expected = ['DEFAULT_EXPRESSION_LIMITS', 'defineExpression', 'evaluateExpression', 'getExpressionDependencies', 'proveExpression']
assert(JSON.stringify(Object.keys(api)
	.sort()) === JSON.stringify(expected), `Unexpected public exports: ${Object.keys(api)}`)
const money = value => ({ literal: { type: 'money', currency: 'TWD', value } })
const checked = api.defineExpression({
	nouns: {
		items: { type: { type: 'list', item: { unitPrice: { type: 'money', currency: 'TWD', scale: 0 }, quantity: { type: 'integer', min: '1' } } } },
		coupon: { type: { type: 'money', currency: 'TWD', scale: 0 } },
	},
	formulas: {
		subtotal: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'sum', list: 'items', of: { op: 'mul', args: [{ field: 'unitPrice' }, { field: 'quantity' }] } } },
		discounted: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'max', args: [money('0'), { op: 'sub', args: [{ formula: 'subtotal' }, { noun: 'coupon' }] }] } },
		total: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'add', args: [{ formula: 'discounted' }, { op: 'if', condition: { op: 'gte', args: [{ formula: 'discounted' }, money('1000')] }, then: money('0'), else: money('80') }] } },
	},
	predicates: { couponWithinSubtotal: { predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'subtotal' }] } } },
})
assert(checked.valid, 'Definition failed')
const result = api.evaluateExpression(checked.data, { items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' })
assert(result.success && result.formulas.total.status === 'value' && result.formulas.total.value.value === '1079', 'Total failed')
assert(result.predicates.couponWithinSubtotal.value === true, 'Predicate failed')
assert(api.getExpressionDependencies(checked.data).dependents.coupon.includes('formula:total'), 'Dependencies failed')
assert(api.proveExpression(checked.data, 'couponWithinSubtotal').status === 'incomplete', 'Proof must be incomplete')
assert(!api.defineExpression({ nouns: { a: { type: { type: 'money', currency: 'TWD', scale: 0 } } }, formulas: { f: { type: { type: 'integer' }, expression: { noun: 'a' } } } }).valid, 'Currency check failed')
if (typeof document === 'undefined')
	// eslint-disable-next-line no-console -- stdout sentinel for the packed Node consumer.
	console.log('BEDROCK_EXPRESSION_CONSUMER_PASS')
else
	document.body.textContent = 'BEDROCK_EXPRESSION_CONSUMER_PASS'
