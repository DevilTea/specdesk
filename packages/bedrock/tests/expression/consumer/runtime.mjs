import * as api from 'bedrock/expression'

function assert(condition, message) {
	if (!condition)
		throw new Error(message)
}
const expected = ['DEFAULT_EXPRESSION_LIMITS', 'DEFAULT_EXPRESSION_PROOF_LIMITS', 'EXPRESSION_FORMAT_VERSION', 'analyzeExpressionRanges', 'canonicalExpressionDecimal', 'checkExpressionShape', 'defineExpression', 'evaluateExpression', 'expressionValueSchema', 'formatExpressionUnit', 'getExpressionComparisons', 'getExpressionDependencies', 'normalizeExpressionUnit', 'proveExpression']
assert(JSON.stringify(Object.keys(api)
	.sort()) === JSON.stringify(expected), `Unexpected public exports: ${Object.keys(api)}`)
const money = value => ({ literal: { type: 'money', currency: 'TWD', value } })
const checked = api.defineExpression({
	nouns: {
		items: { type: { type: 'list', fields: { unitPrice: { type: 'money', currency: 'TWD', scale: 0 }, quantity: { type: 'integer', min: '1' } } } },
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
const unproven = api.proveExpression(checked.data, 'couponWithinSubtotal')
assert(unproven.status === 'incomplete' && unproven.reason === 'unbounded-list' && unproven.diagnostics[0].code === 'PROOF_UNSUPPORTED', 'Proof over an unbounded list must be incomplete')
const bounded = api.defineExpression({
	nouns: { price: { type: { type: 'integer', min: '0', max: '9' } }, fee: { type: { type: 'integer', min: '1', max: '2' } } },
	formulas: { charged: { type: { type: 'integer' }, expression: { op: 'add', args: [{ noun: 'price' }, { noun: 'fee' }] } } },
	predicates: {
		feeCharged: { predicate: { op: 'lt', args: [{ noun: 'price' }, { formula: 'charged' }] } },
		cheap: { predicate: { op: 'lt', args: [{ noun: 'price' }, { literal: { type: 'integer', value: '9' } }] } },
		affordable: { predicate: { op: 'lte', args: [{ formula: 'charged' }, { literal: { type: 'integer', value: '11' } }] } },
	},
})
assert(bounded.valid, 'Bounded definition failed')
const same = (value, expectedValue) => JSON.stringify(value) === JSON.stringify(expectedValue)
assert(same(api.proveExpression(bounded.data, 'affordable'), { status: 'proved', method: 'interval' }), 'Interval proof failed')
assert(same(api.proveExpression(bounded.data, 'feeCharged'), { status: 'proved', method: 'linear' }), 'Linear proof failed')
assert(same(api.proveExpression(bounded.data, { kind: 'always', predicate: 'cheap' }), { status: 'counterexample', method: 'linear', inputs: { price: '9' } }), 'Counterexample failed')
assert(api.proveExpression(bounded.data, 'feeCharged', { limits: { maxVariables: 1 } }).reason === 'budget', 'Proof limit failed')
assert(same(api.analyzeExpressionRanges(bounded.data).formulas.charged, { type: 'number', min: '1', max: '11' }), 'Range analysis failed')
assert(api.DEFAULT_EXPRESSION_PROOF_LIMITS.maxNodes === 10000, 'Proof limits failed')
assert(!api.defineExpression({ nouns: { a: { type: { type: 'money', currency: 'TWD', scale: 0 } } }, formulas: { f: { type: { type: 'integer' }, expression: { noun: 'a' } } } }).valid, 'Currency check failed')
assert(api.EXPRESSION_FORMAT_VERSION === 1, 'Format version failed')
const units = api.defineExpression({ nouns: { weight: { type: { type: 'decimal', scale: 3, unit: { kg: 1 } } }, extra: { type: { type: 'decimal', scale: 0, unit: { g: 1 } } } }, predicates: { mixed: { predicate: { op: 'gt', args: [{ noun: 'weight' }, { noun: 'extra' }] } } } })
assert(!units.valid && units.diagnostics[0].code === 'UNIT_MISMATCH', 'Unit check failed')
assert(api.formatExpressionUnit(api.normalizeExpressionUnit('m*kg/s^2').unit) === 'kg*m/s^2', 'Unit format failed')
assert(api.checkExpressionShape({ op: 'add', args: [{ noun: 'missing' }, { formula: 'elsewhere' }] }, 'expression').valid, 'Shape check failed')
const schema = api.expressionValueSchema({ type: 'money', currency: 'TWD', scale: 0, min: '0', unit: { kg: -1 } })
assert(schema.valid && schema.schema['x-bedrock-unit'] === '1/kg' && new RegExp(schema.schema.pattern, 'u')
	.test('80') && !new RegExp(schema.schema.pattern, 'u')
	.test('-1'), 'Schema failed')
const compared = api.evaluateExpression(checked.data, { items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' }, { comparisons: true })
assert(api.getExpressionComparisons(checked.data).length === 2 && compared.comparisons.length === 2, 'Comparisons failed')
if (typeof document === 'undefined')
	// eslint-disable-next-line no-console -- stdout sentinel for the packed Node consumer.
	console.log('BEDROCK_EXPRESSION_CONSUMER_PASS')
else
	document.body.textContent = 'BEDROCK_EXPRESSION_CONSUMER_PASS'
