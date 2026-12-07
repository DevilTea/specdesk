import type { ValidatedDefinition } from './definition'
import type { AnalysisTarget } from './evaluation-types'
import type { EvaluationBudget } from './finite-inputs'
import type { ResolvedStructure } from './structure'
import type { Definition, Expression } from './types'
import { compareDefinitions } from './comparison'
import { createDefinition } from './definition'

/** Contributing original node occurrences, not a reconstructed execution trace. */
export interface TransformationProvenance {
	sources: readonly AnalysisTarget[]
	nodes: Readonly<Record<string, readonly number[]>>
}

/** Internal candidate contract shared by transformations. */
export type TransformationCandidateResult
	= | { status: 'complete', data: ValidatedDefinition, provenance: TransformationProvenance }
		| { status: 'unsupported' | 'incomplete' | 'proof-failed', reason: string }

/** Retain original root assertion expressions and only their transitive pure bindings. */
export function assertionBindings(structure: ResolvedStructure, budget: EvaluationBudget): Readonly<Record<string, Expression>> | undefined {
	if (structure.scopes.some(scope => scope !== structure.root && Object.keys(scope.definition.assertions ?? {}).length !== 0))
		return undefined
	const bindings: Record<string, Expression> = Object.create(null)
	const stack: unknown[] = Object.values(structure.definition.assertions ?? {})
	const visited = new Set<object>()
	while (stack.length) {
		budget.tick()
		const value = stack.pop()
		if (typeof value !== 'object' || value === null || visited.has(value))
			continue
		visited.add(value)
		if ('op' in value && value.op === 'call')
			return undefined
		if ('binding' in value && typeof value.binding === 'string') {
			const binding = structure.definition.bindings![value.binding]!
			if (!Object.hasOwn(bindings, value.binding)) {
				bindings[value.binding] = binding
				stack.push(binding)
			}
		}
		for (const child of Object.values(value))
			stack.push(child)
	}
	return bindings
}

export function verifyTransformationCandidate(original: ValidatedDefinition, candidate: Definition, sources: readonly AnalysisTarget[], provenance: Readonly<Record<string, readonly number[]>>): TransformationCandidateResult {
	const checked = createDefinition(candidate)
	if (!checked.valid)
		return { status: checked.status === 'unverified' ? 'incomplete' : 'proof-failed', reason: 'Candidate validation did not succeed' }
	const comparison = compareDefinitions(original, checked.data)
	if (comparison.status !== 'equivalent')
		return { status: comparison.status === 'unknown' ? 'incomplete' : 'proof-failed', reason: 'Candidate equivalence could not be established' }
	return { status: 'complete', data: checked.data, provenance: { sources, nodes: provenance } }
}
