import * as api from '@deviltea/verdifold'

function assert(condition, message) {
	if (!condition)
		throw new Error(message)
}
function literal(value) {
	return { type: 'boolean', value }
}
const expected = ['analyze', 'createDefinition', 'definitionSchema', 'evaluate', 'getGraph', 'getPaths', 'inspectDefinition', 'trace']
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
assert(api.inspectDefinition(definition).status === 'structurally-valid', 'Inspect failed')
const checked = api.createDefinition(definition)
assert(checked.valid && checked.status === 'valid', 'Validate failed')
const handle = checked.data
assert(Object.isFrozen(handle.definition.nodes), 'Snapshot must be immutable')
for (const allowed of [true, false]) {
	const inputs = { allowed: literal(allowed) }
	const result = api.evaluate(handle, inputs)
	assert(result.success && result.output.value === allowed, 'Unexpected result')
	assert(JSON.stringify(result) === JSON.stringify(api.trace(handle, inputs).result), 'Trace differs')
}
assert(!api.evaluate({ ...handle }, { allowed: literal(true) }).success, 'Forged handle accepted')
assert(!api.evaluate(handle, {}).success, 'Invalid input accepted')
assert(api.getGraph(handle, 'control-flow').success, 'Graph failed')
assert(api.getPaths(handle).paths.length === 2, 'Paths failed')
const analysis = api.analyze(handle, { kind: 'assertion', targets: [{ path: ['assertions', 'returnsInput'], invocationPath: [] }] })
assert(analysis.status === 'complete' && analysis.results[0].verdict === 'satisfied', 'Assertion failed')
if (typeof document !== 'undefined')
	document.body.textContent = 'VERDIFOLD_CONSUMER_PASS'
else
	// eslint-disable-next-line no-console -- stdout sentinel for the packed Node consumer.
	console.log('VERDIFOLD_CONSUMER_PASS')
