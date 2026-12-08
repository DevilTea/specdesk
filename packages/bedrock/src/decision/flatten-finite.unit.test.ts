import type { DecisionDefinition, DecisionDiagnosticCode, DecisionLiteral } from './types'
import { describe, expect, it, vi } from 'vitest'
import { getStructure } from './definition'
import * as evaluation from './evaluation'
import { EvaluationBudget } from './finite-inputs'
import { flattenFinite } from './flatten-finite'
import { analyzeDecision, compareDecisions, defineDecision, evaluateDecision } from './index'
import * as transformation from './transformation-common'

const b = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
const n = (value: string): DecisionLiteral => ({ type: 'number', value })
const bool = { type: 'boolean' } as const
const child: DecisionDefinition = {
	inputs: { flag: bool },
	output: { type: 'number' },
	entry: 'start',
	nodes: {
		start: { kind: 'branch', cases: [{ condition: { op: 'eq', args: [{ input: 'flag' }, b(true)] }, then: 'yes' }], fallback: 'no' },
		yes: { kind: 'result', value: n('1.00') },
		no: { kind: 'result', value: { type: 'integer', value: '1' } },
	},
}
function graph(): DecisionDefinition {
	return {
		inputs: { flag: bool, allowed: bool },
		constraints: [{ op: 'eq', args: [{ input: 'allowed' }, b(true)] }],
		output: child.output,
		defs: { child },
		bindings: { pure: { input: 'flag' }, unused: { op: 'call', decision: 'child', args: { flag: { input: 'flag' } } } },
		entry: 'end',
		nodes: { end: { kind: 'result', value: { binding: 'unused' } } },
		assertions: { positive: { kind: 'forall', when: { op: 'eq', args: [{ binding: 'pure' }, b(true)] }, assert: { op: 'gt', args: [{ result: true }, n('0')] } } },
	}
}
function valid(d: DecisionDefinition) {
	const checked = defineDecision(d)
	if (!checked.valid)
		throw new Error(JSON.stringify(checked))
	return checked.data
}
describe('finite flattening candidate', () => {
	it('preserves legal inputs, exact numeric tags and spellings, root assertion and observed source origins', () => {
		const original = valid(graph())
		const result = flattenFinite(getStructure(original)!, original)
		expect(result.status)
			.toBe('complete')
		if (result.status !== 'complete')
			throw new Error(JSON.stringify(result))
		expect(result.data.definition.defs)
			.toBeUndefined()
		expect(result.data.definition.bindings)
			.toEqual({ pure: { input: 'flag' } })
		expect(result.data.definition.assertions)
			.toEqual(original.definition.assertions)
		expect(result.data.definition.nodes)
			.toHaveProperty('entry')
		expect(compareDecisions(original, result.data).status)
			.toBe('equivalent')
		for (const flag of [false, true]) {
			for (const allowed of [false, true]) {
				const inputs = { flag: b(flag), allowed: b(allowed) }
				const before = evaluateDecision(original, inputs)
				const after = evaluateDecision(result.data, inputs)
				expect(before.success)
					.toBe(after.success)
				if (before.success && after.success) {
					expect(before.output)
						.toEqual(after.output)
				}
			}
		}
		expect(result.provenance.sources)
			.toContainEqual({ path: ['defs', 'child', 'nodes', 'yes'], invocationPath: [['bindings', 'unused']] })
		const query = { kind: 'assertion', targets: [{ path: ['assertions', 'positive'], invocationPath: [] }] } as const
		expect(analyzeDecision(original, query).results[0])
			.toMatchObject({ verdict: 'satisfied', vacuous: false })
		expect(analyzeDecision(result.data, query).results[0])
			.toMatchObject({ verdict: 'satisfied', vacuous: false })
	})
	it('reports unsupported nested or call-dependent assertions rather than removing them', () => {
		const d = graph()
		const assertion = { kind: 'forall', assert: { op: 'eq', args: [n('1'), { result: true }] } } as const
		const nested = valid({ ...d, defs: { child: { ...child, assertions: { test: assertion } } } })
		expect(flattenFinite(getStructure(nested)!, nested))
			.toMatchObject({ status: 'unsupported' })
		const call = valid({ ...d, assertions: { test: { kind: 'forall', assert: { op: 'eq', args: [{ binding: 'unused' }, n('1')] } } } })
		expect(flattenFinite(getStructure(call)!, call))
			.toMatchObject({ status: 'unsupported' })
	})
	it('bounds expansion and rejects numeric root enumeration', () => {
		const original = valid(graph())
		const s = getStructure(original)!
		expect(flattenFinite(s, original, new EvaluationBudget(0)))
			.toMatchObject({ status: 'incomplete' })
		expect(flattenFinite(s, original, undefined, 1))
			.toMatchObject({ status: 'incomplete' })
		expect(flattenFinite(s, original, undefined, undefined, 1))
			.toMatchObject({ status: 'incomplete' })
		expect(flattenFinite(s, original, undefined, undefined, undefined, 1))
			.toMatchObject({ status: 'unsupported' })
		const numeric = valid({ ...graph(), inputs: { flag: bool, allowed: bool, x: { type: 'number' } } })
		expect(flattenFinite(getStructure(numeric)!, numeric))
			.toMatchObject({ status: 'unsupported' })
	})
	it('handles an empty root product and a constant exact output', () => {
		const original = valid({ inputs: {}, output: bool, entry: 'end', nodes: { end: { kind: 'result', value: b(true) } } })
		const result = flattenFinite(getStructure(original)!, original)
		expect(result.status)
			.toBe('complete')
		if (result.status === 'complete') {
			expect(result.data.definition.nodes)
				.toEqual({ out0: { kind: 'result', value: b(true) } })
			expect(result.data.definition.constraints)
				.toBeUndefined()
		}
	})
})

describe('finite flatten replay admission', () => {
	const terminal = { path: ['nodes', 'end'], invocationPath: [] }
	const constant = valid({ inputs: {}, output: { type: 'number' }, entry: 'end', nodes: { end: { kind: 'result', value: n('1.00') } } })
	const structure = getStructure(constant)!
	it('does not admit incomplete traces or unexpected runtime failures', () => {
		const trace = vi.spyOn(evaluation, 'traceInternal')
		try {
			trace.mockReturnValue({ status: 'incomplete', events: [], result: { success: true, output: n('1.00'), terminal } })
			expect(flattenFinite(structure, constant))
				.toEqual({ status: 'incomplete', reason: 'Provenance trace exceeded its limit' })
			for (const diagnostic of [
				{ code: 'INPUT_CONSTRAINT', details: { invocationPath: [['nested']] } },
				{ code: 'INPUT_CONSTRAINT', details: { invocationPath: 'invalid' } },
				{ code: 'INPUT_DOMAIN', details: { invocationPath: [] } },
				{ code: 'INPUT_CONSTRAINT' },
			]) {
				trace.mockReturnValue({ status: 'complete', events: [], result: { success: false, diagnostics: [{ ...diagnostic, code: diagnostic.code as DecisionDiagnosticCode, severity: 'error', path: [], message: 'fixture' }] } })
				expect(flattenFinite(structure, constant))
					.toEqual({ status: 'proof-failed', reason: 'Validated snapshot evaluation could not be replayed' })
			}
			trace.mockReturnValue({ status: 'complete', events: [], result: { success: false, diagnostics: [{ code: 'INPUT_CONSTRAINT', severity: 'error', path: [], message: 'fixture', details: { invocationPath: [] } }] } })
			expect(flattenFinite(structure, constant))
				.toEqual({ status: 'proof-failed', reason: 'Validated snapshot has no successful assignment' })
		}
		finally {
			trace.mockRestore()
		}
	})
	it('rejects a representation-only change and a root acceptance mismatch during independent replay', () => {
		const admitted = flattenFinite(structure, constant)
		if (admitted.status !== 'complete')
			throw new Error(JSON.stringify(admitted))
		const proof = vi.spyOn(transformation, 'verifyTransformationCandidate')
			.mockReturnValue(admitted)
		const replay = vi.spyOn(evaluation, 'evaluateInternal')
		const success = { success: true, output: n('1.00'), terminal } as const
		try {
			replay.mockImplementation(s => s === structure ? success : { ...success, output: n('1.0') })
			expect(flattenFinite(structure, constant))
				.toEqual({ status: 'proof-failed', reason: 'Exact output representation differs' })
			replay.mockImplementation(s => s === structure ? success : { success: false, diagnostics: [{ code: 'INPUT_CONSTRAINT', severity: 'error', message: 'fixture', path: [], details: { invocationPath: [] } }] })
			expect(flattenFinite(structure, constant))
				.toEqual({ status: 'proof-failed', reason: 'Root acceptance differs during exact replay' })
		}
		finally {
			replay.mockRestore()
			proof.mockRestore()
		}
	})
	it('only associates real contributing nodes with the exact output group', () => {
		const original = valid(graph())
		const result = flattenFinite(getStructure(original)!, original)
		if (result.status !== 'complete')
			throw new Error(JSON.stringify(result))
		const { nodes, sources } = result.provenance
		const source = (name: string) => ({ path: ['defs', 'child', 'nodes', name], invocationPath: [['bindings', 'unused']] })
		expect(new Set(sources.map(s => JSON.stringify(s))).size)
			.toBe(sources.length)
		expect(sources)
			.toEqual([
				{ path: ['nodes', 'end'], invocationPath: [] },
				source('start'),
				source('no'),
				source('yes'),
			])
		expect(nodes)
			.toEqual({ out0: [0, 1, 2], out1: [0, 1, 3], entry: [0, 1, 2, 3] })
	})
})

describe('finite materialization and fault boundaries', () => {
	it('enforces inclusive candidate and provenance size and node limits', () => {
		const original = valid(graph())
		const structure = getStructure(original)!
		const flat = flattenFinite(structure, original)
		if (flat.status !== 'complete')
			throw new Error(JSON.stringify(flat))
		const size = JSON.stringify(flat.data.definition).length + JSON.stringify(flat.provenance).length
		expect(flattenFinite(structure, original, undefined, size, 3))
			.toMatchObject({ status: 'complete' })
		expect(flattenFinite(structure, original, undefined, size - 1, 3))
			.toEqual({ status: 'incomplete', reason: 'Flattened candidate size exceeded' })
		expect(flattenFinite(structure, original, undefined, size, 2))
			.toEqual({ status: 'incomplete', reason: 'Flattened candidate node limit exceeded' })
		const constant = valid({ inputs: {}, output: bool, entry: 'end', nodes: { end: { kind: 'result', value: b(true) } } })
		expect(flattenFinite(getStructure(constant)!, constant, undefined, undefined, 1))
			.toMatchObject({ status: 'complete' })
		expect(flattenFinite(getStructure(constant)!, constant, undefined, undefined, 0))
			.toEqual({ status: 'incomplete', reason: 'Flattened candidate node limit exceeded' })
	})
	it('does not admit an inconclusive proof or mask unexpected invariant faults', () => {
		const original = valid(graph())
		const structure = getStructure(original)!
		const proof = vi.spyOn(transformation, 'verifyTransformationCandidate')
		try {
			for (const result of [
				{ status: 'incomplete', reason: 'unknown equivalence' },
				{ status: 'proof-failed', reason: 'different semantics' },
			] as const) {
				proof.mockReturnValue(result)
				expect(flattenFinite(structure, original))
					.toEqual(result)
			}
			proof.mockImplementation(() => {
				throw new RangeError('stack exhaustion')
			})
			expect(flattenFinite(structure, original))
				.toEqual({ status: 'incomplete', reason: 'stack exhaustion' })
			const fault = new Error('unexpected proof fault')
			proof.mockImplementation(() => {
				throw fault
			})
			expect(() => flattenFinite(structure, original))
				.toThrow(fault)
		}
		finally {
			proof.mockRestore()
		}
	})
})

describe('finite flattening reasons', () => {
	it('explains unsupported and exhausted candidates', () => {
		const d = graph()
		const nested = valid({ ...d, defs: { child: { ...child, assertions: { test: { kind: 'forall', assert: { op: 'all', args: [] } } } } } })
		expect(flattenFinite(getStructure(nested)!, nested))
			.toEqual({ status: 'unsupported', reason: 'Assertions require composition' })
		const numeric = valid({ ...d, inputs: { flag: bool, allowed: bool, x: { type: 'number' } } })
		expect(flattenFinite(getStructure(numeric)!, numeric))
			.toEqual({ status: 'unsupported', reason: 'Finite root domain is not exhaustible' })
		// 上限小到第一次計費就超過：在累積的過程中停下來，而不是等到最後的總量檢查。
		const original = valid(d)
		expect(flattenFinite(getStructure(original)!, original, undefined, 1))
			.toEqual({ status: 'incomplete', reason: 'Flattened candidate size exceeded' })
	})
})
