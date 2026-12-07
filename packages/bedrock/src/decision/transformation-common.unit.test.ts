import type { Definition } from './index'
import { describe, expect, it, vi } from 'vitest'
import * as comparison from './comparison'
import * as definition from './definition'
import * as finite from './flatten-finite'
import * as symbolic from './flatten-symbolic'
import { createDefinition, flattenDefinition, optimizeDefinition } from './index'
import { verifyTransformationCandidate } from './transformation-common'

const source: Definition = {
	inputs: {},
	output: { type: 'boolean' },
	entry: 'end',
	nodes: { end: { kind: 'result', value: { type: 'boolean', value: true } } },
}
const opposite: Definition = { ...source, nodes: { end: { kind: 'result', value: { type: 'boolean', value: false } } } }
function valid(d: Definition) {
	const result = createDefinition(d)
	if (!result.valid)
		throw new Error(JSON.stringify(result))
	return result.data
}
describe('transformation admission gate', () => {
	it('rejects invalid and behavior-changing candidates without exposing a handle', () => {
		const original = valid(source)
		expect(verifyTransformationCandidate(original, { ...source, entry: 'missing' }, [], {}))
			.toEqual({ status: 'proof-failed', reason: 'Candidate validation did not succeed' })
		expect(verifyTransformationCandidate(original, opposite, [], {}))
			.toEqual({ status: 'proof-failed', reason: 'Candidate equivalence could not be established' })
		const provenance = { end: [0] }
		const sources = [{ path: ['nodes', 'end'], invocationPath: [] }]
		expect(verifyTransformationCandidate(original, source, sources, provenance))
			.toMatchObject({ status: 'complete', provenance: { sources, nodes: provenance } })
	})
	it('fails closed on unverified candidates and inconclusive comparison', () => {
		const original = valid(source)
		const create = vi.spyOn(definition, 'createDefinition')
		const compare = vi.spyOn(comparison, 'compareDefinitions')
		try {
			create.mockReturnValue({ status: 'unverified', valid: false, diagnostics: [] })
			expect(verifyTransformationCandidate(original, source, [], {}))
				.toEqual({ status: 'incomplete', reason: 'Candidate validation did not succeed' })
			expect(compare).not.toHaveBeenCalled()
			create.mockRestore()
			compare.mockReturnValue({ status: 'unknown', complete: false, diagnostics: [], results: [] })
			expect(verifyTransformationCandidate(original, source, [], {}))
				.toEqual({ status: 'incomplete', reason: 'Candidate equivalence could not be established' })
			expect(optimizeDefinition(original))
				.toEqual({ status: 'incomplete', reason: 'Candidate equivalence could not be established' })
		}
		finally {
			create.mockRestore()
			compare.mockRestore()
		}
	})
	it('falls back only for finite exhaustion and never masks a failed proof', () => {
		const original = valid(source)
		const finiteMock = vi.spyOn(finite, 'flattenFinite')
		const symbolicMock = vi.spyOn(symbolic, 'flattenSymbolic')
		try {
			for (const status of ['unsupported', 'proof-failed'] as const) {
				const failure = { status, reason: 'fixture' }
				finiteMock.mockReturnValue(failure)
				expect(flattenDefinition(original))
					.toEqual(failure)
				expect(symbolicMock).not.toHaveBeenCalled()
			}
			finiteMock.mockReturnValue({ status: 'incomplete', reason: 'fixture' })
			expect(flattenDefinition(original))
				.toMatchObject({ status: 'complete', method: 'symbolic' })
			expect(symbolicMock)
				.toHaveBeenCalledTimes(1)
			symbolicMock.mockReturnValue({ status: 'incomplete', reason: 'symbolic fixture' })
			expect(flattenDefinition(original))
				.toEqual({ status: 'incomplete', reason: 'symbolic fixture' })
		}
		finally {
			finiteMock.mockRestore()
			symbolicMock.mockRestore()
		}
	})
})
