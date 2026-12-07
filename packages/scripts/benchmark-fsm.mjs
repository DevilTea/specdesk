import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpus, totalmem } from 'node:os'
import { resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const defaultModule = fileURLToPath(new URL('../bedrock/dist/lifecycle/index.mjs', import.meta.url))
const samples = 5
const cycle = {
	kind: 'fsm',
	id: 'cycle',
	initial: 's0',
	states: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`s${i}`, { on: { next: `s${(i + 1) % 5}` } }])),
}

function independent(n, synchronized = false) {
	const keys = Array.from({ length: n }, (_, i) => `m${i}`)
	return {
		kind: 'composition',
		id: 'independent',
		defs: { cycle },
		members: Object.fromEntries(keys.map(key => [key, 'cycle'])),
		events: synchronized
			? { next: keys.map(member => ({ member, event: 'next' })) }
			: Object.fromEntries(keys.map(member => [member, [{ member, event: 'next' }]])),
	}
}

function nested(n) {
	const defs = { cycle }
	for (let i = 0; i < n; i++) {
		defs[`d${i}`] = {
			kind: 'composition',
			id: `depth${i}`,
			members: { child: i === 0 ? 'cycle' : `d${i - 1}` },
			events: { next: [{ member: 'child', event: 'next' }] },
		}
	}
	return { kind: 'composition', id: 'root', defs, members: { child: `d${n - 1}` }, events: { next: [{ member: 'child', event: 'next' }] } }
}

function fanout(n, repeated = false) {
	const task = {
		kind: 'fsm',
		id: 'task',
		initial: 'idle',
		states: { idle: { on: { run: 'done' } }, done: { type: 'final' } },
		emits: { completed: { target: 'done' } },
	}
	const keys = Array.from({ length: n }, (_, i) => `sink${i}`)
	return {
		kind: 'composition',
		id: 'fanout',
		defs: { task },
		members: { source: 'task', ...Object.fromEntries(keys.map(key => [key, 'task'])) },
		events: { run: [{ member: 'source', event: 'run' }] },
		routes: [{ from: { member: 'source', signal: 'completed' }, to: keys.map(member => ({ member, event: 'run' })) }, ...(repeated ? [{ from: { member: 'sink0', signal: 'completed' }, to: keys.map(member => ({ member, event: 'run', optional: true })) }] : [])],
		finalMembers: ['source', ...keys],
		emits: { finished: { final: true } },
	}
}

function multiplicity(n) {
	const source = {
		kind: 'fsm',
		id: 'source',
		initial: 's0',
		states: Object.fromEntries(Array.from({ length: n + 1 }, (_, i) => [`s${i}`, i === n ? { type: 'final' } : { on: { next: `s${i + 1}` } }])),
		emits: { pulse: { event: 'next' } },
	}
	return {
		kind: 'composition',
		id: 'outer',
		defs: {
			source,
			chain: {
				kind: 'composition',
				id: 'chain',
				members: { source: 'source' },
				events: { run: [{ member: 'source', event: 'next' }] },
				routes: [{ from: { member: 'source', signal: 'pulse' }, to: [{ member: 'source', event: 'next', optional: true }] }],
				emits: { pulse: { member: 'source', signal: 'pulse' } },
				finalMembers: ['source'],
			},
		},
		members: { chain: 'chain' },
		events: { run: [{ member: 'chain', event: 'run' }] },
		emits: { pulse: { member: 'chain', signal: 'pulse' } },
		finalMembers: ['chain'],
	}
}

function fixture(name) {
	if (name === 'fsm')
		return { config: cycle, snapshots: 5, edges: 5, event: 'next' }
	if (name.startsWith('independent-')) {
		const n = Number(name.split('-')[1])
		return { config: independent(n), snapshots: 5 ** n, edges: n * 5 ** n, event: 'm0', incomplete: n === 7 }
	}
	if (name === 'synchronized-16')
		return { config: independent(16, true), snapshots: 5, edges: 5, event: 'next' }
	if (name === 'nested-20')
		return { config: nested(20), snapshots: 5, edges: 5, event: 'next' }
	if (name === 'fanout-64')
		return { config: fanout(64, true), snapshots: 2, edges: 1, event: 'run' }
	if (name === 'multiplicity-64')
		return { config: multiplicity(64), snapshots: 2, edges: 1, event: 'run', signals: 64 }
	if (name === 'invalid-early')
		return { config: { ...cycle, initial: 'absent' }, invalid: true }
	throw new Error(`Unknown fixture: ${name}`)
}

function median(values) {
	return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
}

function measure(fn, iterations) {
	const start = performance.now()
	for (let i = 0; i < iterations; i++)
		fn()
	return (performance.now() - start) / iterations
}

async function worker(modulePath, name) {
	const api = await import(pathToFileURL(resolve(modulePath)).href)
	const f = fixture(name)
	// bedrock/lifecycle 的名稱是 defineLifecycle、createLifecycleRuntime（D311）；比較舊版時照舊讀 define 或 defineMachine。
	const current = api.defineLifecycle ?? api.define
	const legacy = !current
	assert(!legacy || name === 'fsm', 'Legacy comparison only supports standalone FSM')
	const config = legacy ? { id: cycle.id, initial: cycle.initial, states: cycle.states } : f.config
	const define = legacy ? api.defineMachine : current
	const create = legacy ? api.createMachine : api.createLifecycleRuntime ?? api.createRuntime
	const iterations = name === 'fsm' ? 1000 : 1
	const warmup = name === 'fsm' ? 1000 : 1
	let last
	measure(() => {
		last = define(config)
	}, warmup)
	const defineMs = []
	const heapMiB = []
	for (let i = 0; i < samples; i++) {
		last = undefined
		globalThis.gc()
		const before = process.memoryUsage().heapUsed
		defineMs.push(measure(() => {
			last = define(config)
		}, iterations))
		globalThis.gc()
		heapMiB.push((process.memoryUsage().heapUsed - before) / 2 ** 20)
	}
	const expectsIncomplete = f.incomplete && !api.getReachableStateCount
	assert.equal(last.valid, !(expectsIncomplete || f.invalid))
	const report = {
		fixture: name,
		valid: last.valid,
		defineMs: median(defineMs),
		heapMiB: median(heapMiB),
		definePeakRssMiB: process.resourceUsage().maxRSS / 1024,
		statistics: last.statistics,
	}
	if (!last.valid) {
		assert.equal(last.diagnostics.at(-1).severity, expectsIncomplete ? 'incomplete' : 'error')
		report.diagnostic = last.diagnostics.at(-1).code
		console.log(JSON.stringify(report))
		return
	}
	if (api.getReachableStateCount) {
		report.logicalRootSnapshots = api.getReachableStateCount(last)
			.toString()
		assert.equal(report.logicalRootSnapshots, BigInt(f.snapshots)
			.toString())
	}
	const limit = f.snapshots > 15625 ? 32 : f.snapshots
	let visited = 0
	for (const snapshot of api.getReachableStates(last)) {
		assert(snapshot)
		if (++visited === limit)
			break
	}
	assert.equal(visited, limit)
	if (!legacy && f.snapshots <= 15625) {
		let edges = 0
		for (const result of api.getReachableTransitions(last)) {
			assert(result.transition)
			edges++
		}
		assert.equal(edges, f.edges)
	}
	const runtime = create(last)
	const initial = runtime.currentState
	const event = f.event
	const first = api.transition(last, initial, event)
	assert(first !== undefined)
	if (f.signals)
		assert.equal(first.signals.length, f.signals)
	const count = name === 'fsm' ? 100_000 : (f.edges === 1 ? 100 : 1000)
	const pure = () => api.transition(last, initial, event)
	const dispatch = f.edges === 1
		? () => {
				const instance = create(last)
				instance.send(event)
				assert.equal(instance.isFinal, true)
				instance.destroy()
			}
		: () => runtime.send(event)
	measure(pure, Math.min(1000, count))
	measure(dispatch, Math.min(1000, count))
	report.pureUs = median(Array.from({ length: samples }, () => measure(pure, count) * 1000))
	report.dispatchUs = median(Array.from({ length: samples }, () => measure(dispatch, count) * 1000))
	report.dispatchMode = f.edges === 1 ? 'create/send/destroy' : 'send'
	report.peakRssMiB = process.resourceUsage().maxRSS / 1024
	runtime.destroy()
	console.log(JSON.stringify(report))
}

const [first, second, third] = process.argv.slice(2)
if (first === '--worker') {
	await worker(second, third)
}
else {
	const modulePath = first || defaultModule
	const names = process.argv.slice(3)
	console.log(JSON.stringify({ node: process.version, cpu: cpus()[0]?.model, logicalCpus: cpus().length, ramMiB: totalmem() / 2 ** 20, samples, modulePath }))
	for (const name of names.length ? names : ['fsm', 'independent-4', 'independent-5', 'independent-6', 'independent-7', 'synchronized-16', 'nested-20', 'fanout-64', 'multiplicity-64', 'invalid-early']) {
		const output = execFileSync(process.execPath, ['--expose-gc', process.argv[1], '--worker', modulePath, name], { encoding: 'utf8', timeout: 180_000 })
		console.log(output.trim())
	}
}
