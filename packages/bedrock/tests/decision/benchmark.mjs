import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { analyzeDecision as analyze, compareDecisions as compareDefinitions, defineDecision as createDefinition, evaluateDecision as evaluate, flattenDecision as flattenDefinition, getDecisionPaths as getPaths, optimizeDecision as optimizeDefinition, traceDecision as trace } from 'bedrock/decision'

const bool = value => ({ type: 'boolean', value })
const eq = (left, right) => ({ op: 'eq', args: [left, right] })
const branch = (condition, then, fallback) => ({ kind: 'branch', cases: [{ condition, then }], fallback })
const result = value => ({ kind: 'result', value })
const base = (nodes, entry, extras = {}) => ({ inputs: { x: { type: 'boolean' } }, output: { type: 'boolean' }, entry, nodes, ...extras })
function chain(size) {
	const nodes = {}
	for (let index = 0; index < size; index++)
		nodes[`n${index}`] = branch(eq({ input: 'x' }, bool(true)), `n${index + 1}`, `n${index + 1}`)
	nodes[`n${size}`] = result({ input: 'x' })
	return base(nodes, 'n0')
}
function composed(size) {
	const defs = {}
	for (let index = 0; index < size; index++) {
		const value = index === size - 1 ? { input: 'x' } : { op: 'call', decision: `d${index + 1}`, args: { x: { input: 'x' } } }
		defs[`d${index}`] = base({ end: result(value) }, 'end')
	}
	return base({ end: result({ op: 'call', decision: 'd0', args: { x: { input: 'x' } } }) }, 'end', { defs })
}
function dense(scale) {
	const boundary = { type: 'number', value: `0.${'0'.repeat(scale - 1)}1` }
	return {
		inputs: { x: { type: 'number' } },
		constraints: [{ op: 'gt', args: [{ input: 'x' }, { type: 'integer', value: '0' }] }, { op: 'lt', args: [{ input: 'x' }, boundary] }],
		output: { type: 'number' },
		entry: 'end',
		nodes: { end: result({ input: 'x' }) },
		assertions: { positive: { kind: 'forall', assert: { op: 'gt', args: [{ result: true }, { type: 'integer', value: '0' }] } } },
	}
}
function measure(label, fn, count = 5) {
	fn()
	const ms = []
	let outcome
	for (let index = 0; index < count; index++) {
		const start = performance.now()
		outcome = fn()
		ms.push(performance.now() - start)
	}
	ms.sort((a, b) => a - b)
	process.stdout.write(`${JSON.stringify({ label, samples: count, medianMs: Number(ms[Math.floor(ms.length / 2)].toFixed(3)), minMs: Number(ms[0].toFixed(3)), maxMs: Number(ms.at(-1)
		.toFixed(3)), outcome })}\n`)
}
for (const size of [10, 100, 1000]) {
	const definition = chain(size)
	measure(`create chain ${size}`, () => createDefinition(definition).status)
	const validated = createDefinition(definition)
	assert(validated.valid)
	const handle = validated.data
	measure(`evaluate chain ${size}`, () => evaluate(handle, { x: bool(true) }).success)
	measure(`trace chain ${size}`, () => {
		const report = trace(handle, { x: bool(true) })
		return { status: report.status, events: report.events.length }
	})
	measure(`paths chain ${size} (limit 100)`, () => {
		const report = getPaths(handle, { maxPaths: 100 })
		assert.equal(report.status, 'incomplete')
		return { status: report.status, count: report.paths.length }
	})
	measure(`analysis chain ${size}`, () => analyze(handle, { kind: 'reachability', targets: [{ path: ['nodes', `n${size}`], invocationPath: [] }] }).results[0].verdict)
}
for (const size of [10, 100, 500]) {
	const definition = composed(size)
	measure(`create composition ${size}`, () => createDefinition(definition).status)
	const validated = createDefinition(definition)
	if (validated.valid)
		measure(`evaluate composition ${size}`, () => evaluate(validated.data, { x: bool(true) }).success)
}
for (const scale of [10, 1000, 10000]) {
	const definition = dense(scale)
	measure(`create decimal scale ${scale}`, () => createDefinition(definition).status)
	const validated = createDefinition(definition)
	if (validated.valid)
		measure(`assert decimal scale ${scale}`, () => analyze(validated.data, { kind: 'assertion', targets: [{ path: ['assertions', 'positive'], invocationPath: [] }] }).results[0].verdict)
}

measure('create decimal scale 500000 (resource bound)', () => {
	const checked = createDefinition(dense(500000))
	assert.equal(checked.status, 'unverified')
	return checked.status
}, 3)

for (const size of [10, 100]) {
	const source = createDefinition(composed(size))
	assert(source.valid)
	measure(`flatten composition ${size}`, () => {
		const report = flattenDefinition(source.data)
		assert.equal(report.status, 'complete')
		return { status: report.status, method: report.method, nodes: Object.keys(report.data.definition.nodes).length }
	})
	const flat = flattenDefinition(source.data)
	assert.equal(flat.status, 'complete')
	measure(`compare composition ${size}`, () => {
		const report = compareDefinitions(source.data, flat.data)
		assert.equal(report.status, 'equivalent')
		return report.status
	})
	measure(`optimize chain ${size}`, () => {
		const source = createDefinition(chain(size))
		assert(source.valid)
		const report = optimizeDefinition(source.data)
		assert.equal(report.status, 'complete')
		return report.stats
	})
}
