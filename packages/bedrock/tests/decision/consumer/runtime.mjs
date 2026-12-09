import * as api from 'bedrock/decision'

function assert(condition, message) {
	if (!condition)
		throw new Error(message)
}
function literal(value) {
	return { type: 'boolean', value }
}
const expected = ['DECISION_FORMAT_VERSION', 'analyzeDecision', 'analyzeDecisionTable', 'assessDecisionTableMutants', 'compareDecisionTables', 'compareDecisions', 'decisionSchema', 'defineDecision', 'defineDecisionTable', 'evaluateDecision', 'flattenDecision', 'generateDecisionTableMutants', 'getDecisionGraph', 'getDecisionPaths', 'inspectDecision', 'matchDecisionTable', 'optimizeDecision', 'traceDecision']
assert(JSON.stringify(Object.keys(api)
	.sort()) === JSON.stringify(expected), 'Unexpected public exports')
const definition = {
	inputs: { allowed: { type: 'boolean' } },
	output: { type: 'boolean' },
	entry: 'select',
	nodes: {
		select: {
			kind: 'branch',
			cases: [{ condition: { op: 'eq', args: [{ input: 'allowed' }, literal(true)] }, then: 'yes' }],
			fallback: 'no',
		},
		yes: { kind: 'result', value: literal(true) },
		no: { kind: 'result', value: literal(false) },
	},
	assertions: {
		returnsInput: { kind: 'forall', assert: { op: 'eq', args: [{ result: true }, { input: 'allowed' }] } },
	},
}
assert(api.inspectDecision(definition).status === 'structurally-valid', 'Inspect failed')
const price = { inputs: { x: { type: 'money', currency: 'TWD', scale: 0 } }, output: { type: 'boolean' }, entry: 'end', nodes: { end: { kind: 'result', value: literal(true) } }, constraints: [{ op: 'gt', args: [{ input: 'x' }, { type: 'money', currency: 'TWD', value: '999' }] }, { op: 'lt', args: [{ input: 'x' }, { type: 'money', currency: 'TWD', value: '1000' }] }] }
assert(api.defineDecision(price).diagnostics[0]?.code === 'INPUT_DOMAIN_EMPTY', 'Lattice reasoning failed')
assert(api.defineDecision({ ...price, constraints: [{ op: 'gt', args: [{ input: 'x' }, { type: 'money', currency: 'USD', value: '1' }] }] }).diagnostics[0]?.code === 'CURRENCY_MISMATCH', 'Currency check failed')
const checked = api.defineDecision(definition)
assert(checked.valid && checked.status === 'valid', 'Validate failed')
const handle = checked.data
assert(Object.isFrozen(handle.definition.nodes), 'Snapshot must be immutable')
for (const allowed of [true, false]) {
	const inputs = { allowed: literal(allowed) }
	const result = api.evaluateDecision(handle, inputs)
	assert(result.success && result.output.value === allowed, 'Unexpected result')
	assert(JSON.stringify(result) === JSON.stringify(api.traceDecision(handle, inputs).result), 'Trace differs')
}
assert(!api.evaluateDecision({ ...handle }, { allowed: literal(true) }).success, 'Forged handle accepted')
assert(!api.evaluateDecision(handle, {}).success, 'Invalid input accepted')
assert(api.getDecisionGraph(handle, 'control-flow').success, 'Graph failed')
assert(api.getDecisionPaths(handle).paths.length === 2, 'Paths failed')
const analysis = api.analyzeDecision(handle, { kind: 'assertion', targets: [{ path: ['assertions', 'returnsInput'], invocationPath: [] }] })
assert(analysis.status === 'complete' && analysis.results[0].verdict === 'satisfied', 'Assertion failed')
const copy = api.defineDecision(structuredClone(definition))
assert(copy.valid, 'Copied definition failed')
const comparison = api.compareDecisions(handle, copy.data)
const flat = api.flattenDecision(handle)
assert(flat.status === 'complete' && api.compareDecisions(handle, flat.data).status === 'equivalent', 'Flattening failed')
const optimized = api.optimizeDecision(handle)
assert(optimized.status === 'complete' && api.compareDecisions(handle, optimized.data).status === 'equivalent', 'Optimization failed')
assert(comparison.status === 'equivalent' && comparison.complete, 'Comparison failed')
const table = api.defineDecisionTable({
	inputs: { total: { type: 'money', currency: 'TWD', scale: 0, min: '0' } },
	outputs: { band: { type: 'enum', values: ['low', 'high'] } },
	hitPolicy: 'unique',
	rules: [{ id: 'low', when: { total: { lt: '1000' } }, then: { band: 'low' } }, { id: 'high', when: { total: { gte: '900' } }, then: { band: 'high' } }],
})
assert(table.valid && api.DECISION_FORMAT_VERSION === 1, 'Decision table define failed')
assert(api.matchDecisionTable(table.data, { total: { type: 'money', currency: 'TWD', value: '999' } }).status === 'contradiction', 'Decision table match failed')
assert(api.matchDecisionTable(table.data, { total: { type: 'money', currency: 'TWD', value: '1000' } }).outputs?.band.value === 'high', 'Decision table output failed')
assert(!api.matchDecisionTable({ ...table.data }, {}).success, 'Forged table handle accepted')
const tableAnalysis = api.analyzeDecisionTable(table.data)
assert(tableAnalysis.status === 'complete' && JSON.stringify(tableAnalysis.contradictions) === JSON.stringify([{ rules: ['low', 'high'], region: [{ total: { gte: '900', lte: '999' } }] }]), 'Decision table analysis failed')
assert(api.compareDecisionTables(table.data, table.data).differences.length === 0, 'Decision table comparison failed')
assert(api.assessDecisionTableMutants(table.data, []).results.length === api.generateDecisionTableMutants(table.data).mutants.length, 'Decision table mutants failed')
if (typeof document !== 'undefined')
	document.body.textContent = 'VERDIFOLD_CONSUMER_PASS'
else
	// eslint-disable-next-line no-console -- stdout sentinel for the packed Node consumer.
	console.log('VERDIFOLD_CONSUMER_PASS')
