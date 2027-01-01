import * as api from 'bedrock/expression'

function assert(condition, message) {
	if (!condition)
		throw new Error(message)
}
const expected = ['DEFAULT_EXPRESSION_LIMITS', 'DEFAULT_EXPRESSION_MUTANT_LIMIT', 'DEFAULT_EXPRESSION_PROOF_LIMITS', 'DEFAULT_EXPRESSION_SAMPLING', 'EXPRESSION_FORMAT_VERSION', 'EXPRESSION_UNICODE_VERSION', 'MIN_CHECKED_SAMPLES', 'UNKNOWN_VALUE', 'analyzeExpressionBranches', 'analyzeExpressionMonotonicity', 'analyzeExpressionRanges', 'assessExpressionMutants', 'canonicalExpressionDecimal', 'checkExpression', 'checkExpressionShape', 'compareExpressionValue', 'compileExpressionEvaluation', 'compileExpressionProperty', 'compileUncertainExpressionEvaluation', 'compileUncertainExpressionFollowUp', 'compileUncertainExpressionProperty', 'countExpressionPatternTexts', 'defineExpression', 'describeExpressionPattern', 'evaluateExpression', 'evaluateExpressionFollowUp', 'evaluateExpressionProperty', 'expressionValueSchema', 'findExpressionBoundaryInputs', 'formatExpressionUnit', 'generateExpressionMutants', 'getExpressionComparisons', 'getExpressionDependencies', 'matchesExpressionPattern', 'normalizeExpressionUnit', 'parseExpressionDuration', 'parseExpressionInstant', 'proveExpression', 'sampleExpression', 'shareExpressionTexts']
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
const compiled = api.compileExpressionEvaluation(checked.data)
assert(JSON.stringify(compiled({ items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' })) === JSON.stringify(result), 'Compiled evaluation failed')
assert(api.compileUncertainExpressionEvaluation(checked.data)({ items: [{ unitPrice: '999', quantity: '1' }], coupon: api.UNKNOWN_VALUE }).predicates.couponWithinSubtotal.status === 'unknown', 'Three-valued evaluation failed')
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
assert(api.EXPRESSION_FORMAT_VERSION === 18, 'Format version failed')
const int = value => ({ literal: { type: 'integer', value } })
const rich = api.defineExpression({
	nouns: { price: { type: { type: 'integer', min: '0', max: '9' } }, fee: { type: { type: 'integer', min: '1', max: '2' } } },
	formulas: {
		charged: { type: { type: 'integer' }, expression: { op: 'add', args: [{ noun: 'price' }, { noun: 'fee' }] } },
		shipping: { type: { type: 'integer' }, expression: { op: 'if', condition: { op: 'gte', args: [{ formula: 'charged' }, int('20')] }, then: int('0'), else: int('80') } },
	},
	predicates: { cheap: { predicate: { op: 'lt', args: [{ noun: 'price' }, int('9')] } } },
	properties: { dearer: { followUp: { price: { op: 'add', args: [{ noun: 'price' }, int('1')] } }, holds: { op: 'gt', args: [{ formula: 'charged', run: 'followUp' }, { formula: 'charged' }] } } },
})
assert(rich.valid, 'Definition with a property failed')
assert(same(api.evaluateExpressionProperty(rich.data, 'dearer', { price: '3', fee: '1' }), { success: true, outcome: 'holds', followUp: { price: '4', fee: '1' } }), 'Property evaluation failed')
assert(api.evaluateExpressionProperty(rich.data, 'dearer', { price: '9', fee: '1' }).outcome === 'discarded', 'Out-of-range follow-up must be discarded')
assert(api.evaluateExpressionFollowUp(rich.data, { kind: 'fits', property: 'dearer' }, { price: '9', fee: '1' }).outcome === 'violated', 'Out-of-range follow-up must violate fits')
assert(api.checkExpression(rich.data, { kind: 'fits', property: 'dearer' }).status === 'counterexample', 'Follow-up claim failed')
const sampled = api.sampleExpression(rich.data, { kind: 'property', property: 'dearer' })
assert(sampled.status === 'passed' && sampled.counts.samples === api.DEFAULT_EXPRESSION_SAMPLING.samples && sampled.counts.discarded > 0, 'Sampling failed')
assert(same(api.sampleExpression(rich.data, { kind: 'always', predicate: 'cheap' }, { seed: 'a' }), api.sampleExpression(rich.data, { kind: 'always', predicate: 'cheap' }, { seed: 'a' })), 'Sampling must be deterministic')
assert(same(api.sampleExpression(rich.data, { kind: 'always', predicate: 'cheap' }).inputs, { price: '9' }), 'Sampled counterexample failed')
assert(same(api.checkExpression(rich.data, { kind: 'property', property: 'dearer' }), { status: 'proved', method: 'linear' }), 'Check failed')
const branches = api.analyzeExpressionBranches(rich.data)
assert(branches.success && same(branches.branches.map(item => [item.branch, item.status]), [['then', 'unreachable'], ['else', 'reached']]), 'Branch analysis failed')
assert(same(api.analyzeExpressionMonotonicity(rich.data).monotonic, [{ formula: 'charged', noun: 'fee', direction: 'nondecreasing' }, { formula: 'charged', noun: 'price', direction: 'nondecreasing' }]), 'Monotonicity failed')
const mutants = api.generateExpressionMutants(rich.data)
assert(mutants.success && mutants.mutants.length === 8 && !mutants.truncated && api.defineExpression(mutants.mutants[0].definition).valid && api.DEFAULT_EXPRESSION_MUTANT_LIMIT === 200, 'Mutant generation failed')
const assessed = api.assessExpressionMutants(rich.data, [{ inputs: { price: '8' }, predicates: { cheap: true } }])
assert(assessed.success && assessed.status === 'complete' && same(assessed.results.map(item => item.verdict), ['equivalent', 'equivalent', 'equivalent', 'equivalent', 'survived', 'survived', 'killed', 'survived']), 'Mutant assessment failed')
assert(same(assessed.results[7].witness, { inputs: { price: '9' }, predicate: 'cheap', before: false, after: { status: 'value', value: true } }), 'Mutant witness failed')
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
const boundary = api.findExpressionBoundaryInputs(checked.data, api.getExpressionComparisons(checked.data)
	.map(site => ({ path: site.path, step: 0 })))
assert(boundary.success && boundary.points.length === 2 && boundary.points.every(point => point.status === 'found' && Array.isArray(point.inputs.items)), 'Boundary inputs failed')
if (typeof document === 'undefined')
	// eslint-disable-next-line no-console -- stdout sentinel for the packed Node consumer.
	console.log('BEDROCK_EXPRESSION_CONSUMER_PASS')
else
	document.body.textContent = 'BEDROCK_EXPRESSION_CONSUMER_PASS'
