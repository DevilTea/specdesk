import type { DecisionDefinition, DecisionLiteral, DecisionPredicate } from './types'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { getStructure } from './definition'
import { EvaluationBudget } from './finite-inputs'
import { flattenSymbolic } from './flatten-symbolic'
import { analyzeDecision, defineDecision, evaluateDecision } from './index'
import * as transformation from './transformation-common'

const b = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
const n = (value: string): DecisionLiteral => ({ type: 'number', value })
const i = (value: string): DecisionLiteral => ({ type: 'integer', value })
function valid(d: DecisionDefinition) {
	const checked = defineDecision(d)
	if (!checked.valid)
		throw new Error(JSON.stringify(checked))
	return checked.data
}
const child: DecisionDefinition = {
	inputs: { x: { type: 'integer' } },
	output: { type: 'number' },
	entry: 'choose',
	nodes: {
		choose: { kind: 'branch', cases: [{ condition: { op: 'gte', args: [{ input: 'x' }, i('1')] }, then: 'orig' }], fallback: 'constant' },
		orig: { kind: 'result', value: { input: 'x' } },
		constant: { kind: 'result', value: n('0.00') },
	},
}
const graph: DecisionDefinition = {
	inputs: { x: { type: 'integer' }, ok: { type: 'boolean' } },
	output: { type: 'record', fields: { x: { type: 'number' }, ok: { type: 'boolean' } } },
	defs: { child },
	bindings: { a: { op: 'call', decision: 'child', args: { x: { input: 'x' } } } },
	entry: 'test',
	nodes: {
		test: { kind: 'branch', cases: [{ condition: { op: 'all', args: [{ op: 'eq', args: [{ input: 'ok' }, b(true)] }, { op: 'gte', args: [{ binding: 'a' }, i('1')] }] }, then: 'yes' }], fallback: 'no' },
		yes: { kind: 'result', value: { record: { x: { binding: 'a' }, ok: b(true) } } },
		no: { kind: 'result', value: { record: { x: n('0.00'), ok: b(false) } } },
	},
	assertions: { nonnegative: { kind: 'forall', assert: { op: 'gte', args: [{ field: 'x', of: { result: true } }, i('0')] } } },
}
describe('symbolic flattening candidate', () => {
	it('preserves exact numeric representations, lazy bindings, short circuit and assertions', () => {
		const original = valid(graph)
		const flat = flattenSymbolic(getStructure(original)!, original)
		if (flat.status !== 'complete')
			throw new Error(JSON.stringify(flat))
		expect(flat.data.definition.defs)
			.toBeUndefined()
		expect(flat.data.definition.bindings)
			.toBeUndefined()
		expect(flat.data.definition.assertions)
			.toEqual(graph.assertions)
		expect(flat.provenance.sources)
			.toContainEqual({ path: ['defs', 'child', 'nodes', 'orig'], invocationPath: [['bindings', 'a']] })
		for (const x of [i('-1'), n('-0.0'), i('0'), i('1'), n('1.00'), n('2.000'), i('999999999999999999999999')]) {
			for (const ok of [b(false), b(true)]) {
				const inputs = { x, ok }
				const before = evaluateDecision(original, inputs)
				const after = evaluateDecision(flat.data, inputs)
				expect(before.success && after.success)
					.toBe(true)
				if (before.success && after.success) {
					expect(after.output)
						.toEqual(before.output)
				}
			}
		}
		const query = { kind: 'assertion', targets: [{ path: ['assertions', 'nonnegative'], invocationPath: [] }] } as const
		expect(analyzeDecision(flat.data, query).results[0])
			.toMatchObject({ verdict: 'satisfied' })
	})
	it('rejects resource exhaustion and nested assertions', () => {
		const original = valid(graph)
		const structure = getStructure(original)!
		expect(flattenSymbolic(structure, original, new EvaluationBudget(0)).status)
			.toBe('incomplete')
		expect(flattenSymbolic(structure, original, undefined, 1).status)
			.toBe('incomplete')
		expect(flattenSymbolic(structure, original, undefined, undefined, 1).status)
			.toBe('incomplete')
		const nested = valid({ ...graph, defs: { child: { ...child, assertions: { a: { kind: 'forall', assert: { op: 'all', args: [] } } } } } })
		expect(flattenSymbolic(getStructure(nested)!, nested).status)
			.toBe('unsupported')
	})
})

describe('symbolic specialization boundaries', () => {
	it('keeps ordered child branches and exact representations even when outputs are mathematically equal', () => {
		const domain = { type: 'number' } as const
		const select: DecisionDefinition = {
			inputs: { x: domain },
			output: domain,
			entry: 'choose',
			nodes: {
				choose: {
					kind: 'branch',
					cases: [
						{ condition: { op: 'eq', args: [{ input: 'x' }, i('0')] }, then: 'zero' },
						{ condition: { op: 'gte', args: [{ input: 'x' }, i('0')] }, then: 'positive' },
					],
					fallback: 'identity',
				},
				zero: { kind: 'result', value: i('1') },
				positive: { kind: 'result', value: n('1.00') },
				identity: { kind: 'result', value: { input: 'x' } },
			},
		}
		const source: DecisionDefinition = {
			inputs: select.inputs,
			output: domain,
			defs: { select },
			bindings: {
				x: { input: 'x' },
				y: { binding: 'x' },
				chosen: { op: 'call', decision: 'select', args: { x: { input: 'x' } } },
				unused: n('42'),
			},
			constraints: [{ op: 'gte', args: [{ input: 'x' }, i('-4')] }],
			entry: 'end',
			nodes: { end: { kind: 'result', value: { binding: 'chosen' } } },
			assertions: { a: { kind: 'forall', when: { op: 'eq', args: [{ binding: 'y' }, i('0')] }, assert: { op: 'eq', args: [{ result: true }, i('1')] } } },
		}
		const original = valid(source)
		const flat = flattenSymbolic(getStructure(original)!, original)
		if (flat.status !== 'complete')
			throw new Error(JSON.stringify(flat))
		expect(flat.data.definition.bindings)
			.toEqual({ x: { input: 'x' }, y: { binding: 'x' } })
		expect(flat.data.definition.assertions)
			.toEqual(source.assertions)
		const expected = [
			[n('-4.01'), undefined],
			[n('-4.0'), n('-4.0')],
			[n('-2.001'), n('-2.001')],
			[n('-2.00'), n('-2.00')],
			[n('-0.001'), n('-0.001')],
			[n('-0.00'), i('1')],
			[i('0'), i('1')],
			[n('0.0001'), n('1.00')],
			[i('99999999999999999999999999999999'), n('1.00')],
		] as const
		for (const [x, output] of expected) {
			for (const data of [original, flat.data]) {
				const evaluation = evaluateDecision(data, { x })
				if (output) {
					expect(evaluation)
						.toMatchObject({ success: true, output })
				}
				else {
					expect(evaluation)
						.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_CONSTRAINT' }] })
				}
			}
		}
		for (const name of ['choose', 'zero', 'positive', 'identity']) {
			expect(flat.provenance.sources)
				.toContainEqual({ path: ['defs', 'select', 'nodes', name], invocationPath: [['bindings', 'chosen']] })
		}
		expect(new Set(flat.provenance.sources.map(s => JSON.stringify(s))).size)
			.toBe(flat.provenance.sources.length)
		expect(analyzeDecision(flat.data, { kind: 'assertion', targets: [{ path: ['assertions', 'a'], invocationPath: [] }] }).results[0])
			.toMatchObject({ verdict: 'satisfied', vacuous: false })
	})
})

describe('symbolic occurrence and expression specialization', () => {
	it('preserves nested field and membership call occurrences per generated node', () => {
		const domain = { type: 'enum', values: ['a', 'b', 'c', 'none'] } as const
		const e = (value: string): DecisionLiteral => ({ type: 'enum', value })
		const record = { type: 'record', fields: { value: domain } } as const
		const leaf: DecisionDefinition = {
			inputs: { x: domain },
			output: record,
			entry: 'out',
			nodes: { out: { kind: 'result', value: { record: { value: { input: 'x' } } } } },
		}
		const wrap: DecisionDefinition = {
			inputs: { x: domain },
			output: domain,
			defs: { leaf },
			entry: 'out',
			nodes: { out: { kind: 'result', value: { field: 'value', of: { op: 'call', decision: 'leaf', args: { x: { input: 'x' } } } } } },
		}
		const call = { op: 'call', decision: 'wrap', args: { x: { input: 'x' } } } as const
		const source: DecisionDefinition = {
			inputs: { x: domain },
			output: domain,
			defs: { wrap },
			entry: 'test',
			nodes: {
				test: { kind: 'branch', cases: [{ condition: { op: 'not', args: [{ op: 'not', args: [{ op: 'in', args: [call, [e('a'), e('b')]] }] }] }, then: 'yes' }], fallback: 'no' },
				yes: { kind: 'result', value: call },
				no: { kind: 'result', value: e('none') },
			},
		}
		const original = valid(source)
		const flat = flattenSymbolic(getStructure(original)!, original)
		if (flat.status !== 'complete')
			throw new Error(JSON.stringify(flat))
		const root = flat.data.definition.nodes[flat.data.definition.entry]!
		if (root.kind !== 'branch')
			throw new Error('Expected branch')
		const origins = (name: string) => flat.provenance.nodes[name]!.map(id => flat.provenance.sources[id])
		const occurrence = (name: string, callPath: readonly (string | number)[]) => [
			{ path: ['nodes', name], invocationPath: [] },
			{ path: ['defs', 'wrap', 'nodes', 'out'], invocationPath: [callPath] },
			{ path: ['defs', 'wrap', 'defs', 'leaf', 'nodes', 'out'], invocationPath: [callPath, ['defs', 'wrap', 'nodes', 'out', 'value', 'of']] },
		]
		expect(origins(flat.data.definition.entry))
			.toEqual(occurrence('test', ['nodes', 'test', 'cases', 0, 'condition', 'args', 0, 'args', 0, 'args', 0]))
		expect(origins(root.cases[0]!.then))
			.toEqual(occurrence('yes', ['nodes', 'yes', 'value']))
		expect(origins(root.fallback))
			.toEqual([{ path: ['nodes', 'no'], invocationPath: [] }])
		expect(flat.provenance.sources)
			.toHaveLength(7)
		for (const [x, output] of [[e('none'), e('none')], [e('a'), e('a')], [e('b'), e('b')], [e('c'), e('none')]] as const) {
			for (const data of [original, flat.data]) {
				expect(evaluateDecision(data, { x }))
					.toMatchObject({ success: true, output })
			}
		}
	})
	it('eliminates constant false and contradictory child alternatives without changing exact results', () => {
		const domain = { type: 'integer' } as const
		const eq = { op: 'eq', args: [{ input: 'x' }, i('1')] } as const
		const childGraph: DecisionDefinition = {
			inputs: { x: domain },
			output: domain,
			entry: 'choose',
			nodes: {
				choose: { kind: 'branch', cases: [
					{ condition: { op: 'all', args: [eq, { op: 'not', args: [eq] }] }, then: 'dead' },
					{ condition: { op: 'eq', args: [i('1'), i('2')] }, then: 'dead' },
					{ condition: { op: 'any', args: [{ op: 'all', args: [] }, eq] }, then: 'yes' },
				], fallback: 'dead' },
				dead: { kind: 'result', value: i('99') },
				yes: { kind: 'result', value: { input: 'x' } },
			},
		}
		const original = valid({
			inputs: childGraph.inputs,
			output: domain,
			defs: { childGraph },
			entry: 'out',
			nodes: { out: { kind: 'result', value: { op: 'call', decision: 'childGraph', args: { x: { input: 'x' } } } } },
		})
		const flat = flattenSymbolic(getStructure(original)!, original)
		if (flat.status !== 'complete')
			throw new Error(JSON.stringify(flat))
		expect(Object.values(flat.data.definition.nodes))
			.toEqual([{ kind: 'result', value: { input: 'x' } }])
		expect(flat.provenance.sources)
			.toEqual([
				{ path: ['nodes', 'out'], invocationPath: [] },
				{ path: ['defs', 'childGraph', 'nodes', 'choose'], invocationPath: [['nodes', 'out', 'value']] },
				{ path: ['defs', 'childGraph', 'nodes', 'yes'], invocationPath: [['nodes', 'out', 'value']] },
			])
		for (const x of [i('-1'), i('1'), n('2.00')]) {
			expect(evaluateDecision(flat.data, { x }))
				.toMatchObject({ success: true, output: x })
		}
	})
})

it('specializes independent calls in a record and in another call argument', () => {
	const domain = { type: 'boolean' } as const
	const picker: DecisionDefinition = {
		inputs: { flag: domain },
		output: { type: 'number' },
		entry: 'choose',
		nodes: {
			choose: { kind: 'branch', cases: [{ condition: { op: 'eq', args: [{ input: 'flag' }, b(true)] }, then: 'yes' }], fallback: 'no' },
			yes: { kind: 'result', value: n('1.00') },
			no: { kind: 'result', value: i('1') },
		},
	}
	const echo: DecisionDefinition = {
		inputs: { value: { type: 'number' } },
		output: { type: 'number' },
		entry: 'ret',
		nodes: { ret: { kind: 'result', value: { input: 'value' } } },
	}
	const left = { op: 'call', decision: 'picker', args: { flag: { input: 'left' } } } as const
	const right = { op: 'call', decision: 'picker', args: { flag: { input: 'right' } } } as const
	const source: DecisionDefinition = {
		inputs: { left: domain, right: domain },
		output: { type: 'record', fields: { first: { type: 'number' }, second: { type: 'number' } } },
		defs: { picker, echo },
		entry: 'out',
		nodes: { out: { kind: 'result', value: { record: { first: left, second: { op: 'call', decision: 'echo', args: { value: right } } } } } },
	}
	const original = valid(source)
	const flat = flattenSymbolic(getStructure(original)!, original)
	if (flat.status !== 'complete')
		throw new Error(JSON.stringify(flat))
	for (const l of [false, true]) {
		for (const r of [false, true]) {
			const inputs = { left: b(l), right: b(r) }
			const output = { type: 'record', fields: { first: l ? n('1.00') : i('1'), second: r ? n('1.00') : i('1') } }
			for (const data of [original, flat.data]) {
				expect(evaluateDecision(data, inputs))
					.toMatchObject({ success: true, output })
			}
		}
	}
	const paths = flat.provenance.sources.map(s => s.invocationPath)
	expect(paths)
		.toContainEqual([['nodes', 'out', 'value', 'record', 'first']])
	expect(paths)
		.toContainEqual([['nodes', 'out', 'value', 'record', 'second', 'args', 'value']])
	expect(paths)
		.toContainEqual([['nodes', 'out', 'value', 'record', 'second']])
})

describe('symbolic resource and error boundaries', () => {
	it('accounts for provenance even when the specialized graph is tiny', () => {
		const names = Array.from({ length: 20 }, (_, index) => `node${index}_${'a'.repeat(100)}`)
		const nodes: DecisionDefinition['nodes'] = Object.fromEntries(names.map((name, index) => [
			name,
			index === names.length - 1
				? { kind: 'result', value: b(true) }
				: { kind: 'branch', cases: [{ condition: { op: 'all', args: [] }, then: names[index + 1]! }], fallback: names.at(-1)! },
		]))
		const child: DecisionDefinition = { inputs: {}, output: { type: 'boolean' }, entry: names[0]!, nodes }
		const original = valid({
			inputs: {},
			output: child.output,
			defs: { child },
			entry: 'out',
			nodes: { out: { kind: 'result', value: { op: 'call', decision: 'child', args: {} } } },
		})
		const structure = getStructure(original)!
		const flat = flattenSymbolic(structure, original)
		if (flat.status !== 'complete')
			throw new Error(JSON.stringify(flat))
		expect(Object.keys(flat.data.definition.nodes))
			.toHaveLength(1)
		expect(flat.provenance.sources)
			.toHaveLength(21)
		const cap = JSON.stringify(flat.data.definition).length + JSON.stringify(flat.provenance).length - 1
		expect(flattenSymbolic(structure, original, undefined, cap))
			.toMatchObject({ status: 'incomplete' })
		expect(flattenSymbolic(structure, original, new EvaluationBudget(100)))
			.toMatchObject({ status: 'incomplete' })
	})
	it('returns incomplete on exhausted proof resources but does not swallow invariant faults', () => {
		const original = valid(graph)
		const structure = getStructure(original)!
		const proof = vi.spyOn(transformation, 'verifyTransformationCandidate')
		try {
			proof.mockImplementation(() => {
				throw new RangeError('stack limit')
			})
			expect(flattenSymbolic(structure, original))
				.toEqual({ status: 'incomplete', reason: 'stack limit' })
			const fault = new Error('unexpected proof fault')
			proof.mockImplementation(() => {
				throw fault
			})
			expect(() => flattenSymbolic(structure, original))
				.toThrow(fault)
		}
		finally {
			proof.mockRestore()
		}
	})
})

it('preserves results of short-circuited partial calls and accounts for generated branches', () => {
	const flag = { type: 'boolean' } as const
	const guarded: DecisionDefinition = {
		inputs: { ok: flag },
		constraints: [{ op: 'eq', args: [{ input: 'ok' }, b(true)] }],
		output: { type: 'number' },
		entry: 'end',
		nodes: { end: { kind: 'result', value: n('1.00') } },
	}
	const select: DecisionDefinition = {
		inputs: { ok: flag },
		output: guarded.output,
		defs: { guarded },
		entry: 'choose',
		nodes: {
			choose: { kind: 'branch', cases: [{ condition: { op: 'eq', args: [{ input: 'ok' }, b(false)] }, then: 'no' }], fallback: 'yes' },
			no: { kind: 'result', value: i('1') },
			yes: { kind: 'result', value: { op: 'call', decision: 'guarded', args: { ok: { input: 'ok' } } } },
		},
	}
	const original = valid({
		inputs: select.inputs,
		output: select.output,
		defs: { select },
		entry: 'out',
		nodes: { out: { kind: 'result', value: { op: 'call', decision: 'select', args: { ok: { input: 'ok' } } } } },
	})
	const structure = getStructure(original)!
	const flat = flattenSymbolic(structure, original, undefined, undefined, 3)
	if (flat.status !== 'complete')
		throw new Error(JSON.stringify(flat))
	expect(Object.keys(flat.data.definition.nodes))
		.toHaveLength(3)
	expect(flattenSymbolic(structure, original, undefined, undefined, 2))
		.toEqual({ status: 'incomplete', reason: 'Symbolic candidate size or node limit exceeded' })
	for (const ok of [false, true]) {
		const inputs = { ok: b(ok) }
		for (const data of [original, flat.data]) {
			expect(evaluateDecision(data, inputs))
				.toMatchObject({ success: true, output: ok ? n('1.00') : i('1') })
		}
	}
})

it('matches an independent priority-table oracle for generated composed exact-output graphs', () => {
	const domain = { type: 'boolean' } as const
	const numeric = { type: 'number' } as const
	const inputs = { x: domain, y: domain }
	const conditionNames = ['x', 'y', 'not-x', 'x-and-y', 'x-or-y', 'true', 'false'] as const
	const values = [i('1'), n('1.0'), n('1.00'), n('-0.0'), i('0'), n('2.5')]
	const equalTrue = (input: string): DecisionPredicate => ({ op: 'eq', args: [{ input }, b(true)] })
	const conditions: Record<typeof conditionNames[number], DecisionPredicate> = {
		'x': equalTrue('x'),
		'y': { op: 'in', args: [{ input: 'y' }, [b(true)]] },
		'not-x': { op: 'not', args: [equalTrue('x')] },
		'x-and-y': { op: 'all', args: [equalTrue('x'), equalTrue('y')] },
		'x-or-y': { op: 'any', args: [equalTrue('x'), equalTrue('y')] },
		'true': { op: 'all', args: [] },
		'false': { op: 'any', args: [] },
	}
	const evaluateCondition = (condition: typeof conditionNames[number], x: boolean, y: boolean): boolean => {
		switch (condition) {
			case 'x': return x
			case 'y': return y
			case 'not-x': return !x
			case 'x-and-y': return x && y
			case 'x-or-y': return x || y
			case 'true': return true
			case 'false': return false
		}
	}
	const rules = fc.array(fc.record({
		condition: fc.constantFrom(...conditionNames),
		output: fc.integer({ min: 0, max: values.length - 1 }),
	}), { minLength: 1, maxLength: 2 })
	fc.assert(fc.property(rules, fc.integer({ min: 0, max: values.length - 1 }), (rules, fallback) => {
		const child: DecisionDefinition = {
			inputs,
			output: numeric,
			entry: 'choose',
			nodes: {
				choose: { kind: 'branch', cases: rules.map(rule => ({ condition: conditions[rule.condition], then: `out${rule.output}` })), fallback: `out${fallback}` },
				...Object.fromEntries(values.map((value, index) => [`out${index}`, { kind: 'result', value }])),
			},
		}
		const source: DecisionDefinition = {
			inputs,
			output: { type: 'record', fields: { first: numeric, second: numeric } },
			defs: { child },
			entry: 'out',
			nodes: { out: { kind: 'result', value: { record: {
				first: { op: 'call', decision: 'child', args: { x: { input: 'x' }, y: { input: 'y' } } },
				second: { op: 'call', decision: 'child', args: { x: { input: 'y' }, y: { input: 'x' } } },
			} } } },
		}
		const original = valid(source)
		const flat = flattenSymbolic(getStructure(original)!, original)
		if (flat.status !== 'complete')
			throw new Error(JSON.stringify(flat))
		const expected = (x: boolean, y: boolean) => values[rules.find(rule => evaluateCondition(rule.condition, x, y))?.output ?? fallback]
		for (const x of [false, true]) {
			for (const y of [false, true]) {
				const output = { type: 'record', fields: { first: expected(x, y), second: expected(y, x) } }
				for (const data of [original, flat.data]) {
					expect(evaluateDecision(data, { x: b(x), y: b(y) }))
						.toMatchObject({ success: true, output })
				}
			}
		}
	}), { numRuns: 16, seed: 20261207 })
}, 30000)
