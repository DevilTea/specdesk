import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const tsc = join(root, 'node_modules/typescript/bin/tsc')
const modulePath = resolve(process.argv[2] || join(root, 'bedrock/dist/lifecycle/index.mjs'))
const legacy = process.argv.includes('--legacy')
const work = mkdtempSync(join(tmpdir(), 'fsm-types-benchmark-'))

function fixture(depth) {
	const config = {
		kind: 'fsm',
		id: 'cycle',
		initial: 's0',
		states: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`s${i}`, { on: { next: `s${(i + 1) % 5}` } }])),
	}
	let model = config
	if (depth > 0) {
		const defs = { cycle: config }
		for (let i = 0; i < depth; i++) {
			defs[`d${i}`] = {
				kind: 'composition',
				id: `depth${i}`,
				members: { child: i === 0 ? 'cycle' : `d${i - 1}` },
				events: { next: [{ member: 'child', event: 'next' }] },
			}
		}
		model = {
			kind: 'composition',
			id: 'root',
			defs,
			members: Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`m${i}`, `d${depth - 1}`])),
			events: { next: Array.from({ length: 16 }, (_, i) => ({ member: `m${i}`, event: 'next' })) },
		}
	}
	if (legacy) {
		const { kind: _kind, ...old } = config
		return [
			`import { defineMachine as define, createMachine as createRuntime, assertValidDefinition } from ${JSON.stringify(modulePath)}`,
			`const definition = define(${JSON.stringify(old)} as const)`,
			'assertValidDefinition(definition)',
			'const runtime = createRuntime(definition)',
			'const state: "s0" | "s1" | "s2" | "s3" | "s4" = runtime.currentState',
			'runtime.onTransition({ event: "next" }, p => { const event: "next" = p.transition.event; void event })',
			'runtime.send("next")',
			'void state',
		].join('\n')
	}
	const path = depth > 0 ? `.m0${'.child'.repeat(Math.min(depth, 10))}` : '.cycle'
	const stateType = depth > 10 ? 'unknown' : '"s0" | "s1" | "s2" | "s3" | "s4"'
	return [
		`import { defineLifecycle as define, createLifecycleRuntime as createRuntime, assertValidLifecycle as assertValidDefinition, getInitialState, type StateOf } from ${JSON.stringify(modulePath)}`,
		`const definition = define(${JSON.stringify(model)} as const)`,
		'assertValidDefinition(definition)',
		'const runtime = createRuntime(definition)',
		'const initial: StateOf<typeof definition> = getInitialState(definition)',
		`const state: ${stateType} = runtime.currentState${path}`,
		'runtime.onTransition({ event: "next" }, p => { const event: "next" = p.transition.event; void event })',
		'runtime.send("next")',
		'void [initial, state]',
	].join('\n')
}

function compile(file) {
	const output = execFileSync(process.execPath, [
		tsc,
		'--ignoreConfig',
		'--strict',
		'--exactOptionalPropertyTypes',
		'--noUncheckedIndexedAccess',
		'--noEmit',
		'--module',
		'nodenext',
		'--target',
		'es2022',
		'--extendedDiagnostics',
		file,
	], { encoding: 'utf8', cwd: work, timeout: 60_000 })
	const metrics = {}
	for (const key of ['Types', 'Instantiations', 'Memory used', 'Check time', 'Total time']) {
		const value = output.match(new RegExp(`^${key}:\\s+([\\d.]+)`, 'm'))?.[1]
		assert(value !== undefined, `Missing metric ${key}`)
		metrics[key] = Number(value)
	}
	return metrics
}

try {
	console.log(JSON.stringify({ typescript: execFileSync(process.execPath, [tsc, '--version'], { encoding: 'utf8' })
		.trim(), modulePath, legacy }))
	for (const depth of legacy ? [0] : [0, 4, 10, 16]) {
		const file = join(work, 'probe.mts')
		writeFileSync(file, fixture(depth))
		compile(file)
		const runs = Array.from({ length: 5 }, () => compile(file))
		const result = Object.fromEntries(Object.keys(runs[0])
			.map(key => [key, runs.map(run => run[key])
				.sort((a, b) => a - b)[2]]))
		console.log(JSON.stringify({ depth, members: depth === 0 ? 1 : 16, ...result }))
	}
}
finally {
	rmSync(work, { recursive: true, force: true })
}
