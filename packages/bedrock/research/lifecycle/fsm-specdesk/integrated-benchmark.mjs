import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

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
	if (name === 'mixed') {
		const config = independent(6)
		config.defs = { cycle: { ...cycle, emits: { pulse: { event: 'next' } } } }
		config.events.pair = [{ member: 'm0', event: 'next' }, { member: 'm1', event: 'next' }]
		config.routes = [{ from: { member: 'm2', signal: 'pulse' }, to: [{ member: 'm3', event: 'next' }] }]
		return { config, snapshots: 15625, edges: 109375, event: 'm0' }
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

async function main() {
	const mode = process.argv[3]
	const name = process.argv[4]
	const api = await import(pathToFileURL(resolve(process.argv[2])).href)
	assert(['baseline', 'candidate'].includes(mode))
	const define = mode === 'candidate' ? api.defineLifecycle : api.defineExplicit
	const f = fixture(name)
	const iterations = name === 'fsm' ? 1000 : name === 'synchronized-16' ? 100 : 1

	function median(values) {
		return [...values].sort((a, b) => a - b)[2]
	}

	function measure(fn, n) {
		const start = performance.now()
		for (let i = 0; i < n; i++)
			fn()
		return (performance.now() - start) / n
	}

	assert(globalThis.gc, 'Use --expose-gc')
	measure(() => define(f.config), iterations)
	const times = []
	const heaps = []
	let last
	for (let i = 0; i < 5; i++) {
		last = undefined
		globalThis.gc()
		const before = process.memoryUsage().heapUsed
		times.push(measure(() => {
			last = define(f.config)
		}, iterations))
		globalThis.gc()
		heaps.push((process.memoryUsage().heapUsed - before) / 2 ** 20)
	}
	const expectedValid = !f.invalid && !(mode === 'baseline' && f.incomplete)
	assert.equal(last.valid, expectedValid, JSON.stringify(last.diagnostics))
	const report = {
		fixture: name,
		mode,
		valid: last.valid,
		defineMs: median(times),
		heapMiB: median(heaps),
		peakRssMiB: process.resourceUsage().maxRSS / 1024,
		statistics: last.statistics,
	}
	if (last.valid) {
		report.logicalRootSnapshots = api.getReachableStateCount(last)
			.toString()
		assert.equal(report.logicalRootSnapshots, BigInt(f.snapshots)
			.toString())
		const initial = api.getInitialState(last)
		function prefix() {
			let n = 0
			for (const s of api.getReachableStates(last)) {
				assert(s)
				if (++n >= 32)
					break
			}
			assert.equal(n, Math.min(f.snapshots, 32))
		}
		prefix()
		report.prefix32Ms = median(Array.from({ length: 5 }, () => measure(prefix, 10)))
		const query = () => api.getEnabledEvents(last, initial)
		const pure = () => api.transition(last, initial, f.event)
		query()
		const first = pure()
		assert(first)
		if (f.signals)
			assert.equal(first.signals.length, f.signals)
		report.lookupUs = median(Array.from({ length: 5 }, () => measure(query, 1000) * 1000))
		report.pureUs = median(Array.from({ length: 5 }, () => measure(pure, 1000) * 1000))
		const runtime = api.createLifecycleRuntime(last)
		if (f.edges > 1) {
			// These benchmark events cycle. Synchronized/nested/independent all
			// remain enabled on every successful dispatch.
			const send = () => runtime.send(f.event)
			measure(send, 100)
			report.sendUs = median(Array.from({ length: 5 }, () => measure(send, 1000) * 1000))
		}
		runtime.destroy()
		if (f.snapshots <= 15625) {
			const enumerate = () => {
				let n = 0
				for (const s of api.getReachableStates(last)) {
					assert(s)
					n++
				}
				assert.equal(n, f.snapshots)
			}
			enumerate()
			report.enumerateStatesMs = median(Array.from({ length: 5 }, () => measure(enumerate, 1)))
		}
		if (f.snapshots <= 3125) {
			const enumerateEdges = () => {
				let n = 0
				for (const r of api.getReachableTransitions(last)) {
					assert(r.transition)
					n++
				}
				assert.equal(n, f.edges)
			}
			enumerateEdges()
			report.enumerateEdgesMs = median(Array.from({ length: 5 }, () => measure(enumerateEdges, 1)))
		}
	}
	else {
		report.diagnostic = last.diagnostics.at(-1)?.code
	}
	process.stdout.write(`${JSON.stringify(report)}\n`)
}

main()
	.catch((error) => {
		console.error(error)
		process.exitCode = 1
	})
