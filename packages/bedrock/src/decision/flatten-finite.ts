import type { ValidatedDecisionDefinition } from './definition'
import type { DecisionAnalysisTarget, DecisionValue } from './evaluation-types'
import type { ResolvedStructure } from './structure'
import type { TransformationCandidateResult } from './transformation-common'
import type { DecisionDefinition, DecisionExpression, DecisionNode, DecisionPredicate } from './types'
import { getStructure } from './definition'
import { evaluateInternal, traceInternal } from './evaluation'
import { EvaluationBudget, EvaluationLimit, finiteInputs } from './finite-inputs'
import { assertionBindings, verifyTransformationCandidate } from './transformation-common'

interface Group {
	value: DecisionExpression
	guards: DecisionPredicate[]
	origins: Set<number>
}
const MAX_SIZE = 2_000_000
const MAX_NODES = 10_000
const TRACE_LIMIT = 100_000
function literalExpression(value: DecisionValue): DecisionExpression {
	return value.type === 'record' ? { record: value.fields } : value
}
function rejectedAtRoot(result: ReturnType<typeof traceInternal>['result']): boolean {
	if (result.success)
		return false
	const first = result.diagnostics[0]
	const path = first?.details?.invocationPath
	return first?.code === 'INPUT_CONSTRAINT' && Array.isArray(path) && path.length === 0
}

/** 有界的有限編譯。刻意還不是公開 API。 */
export function flattenFinite(structure: ResolvedStructure, original: ValidatedDecisionDefinition, budget = new EvaluationBudget(), maxSize = MAX_SIZE, maxNodes = MAX_NODES, maxCombinations?: number): TransformationCandidateResult {
	try {
		const root = structure.definition
		const bindings = assertionBindings(structure, budget)
		if (!bindings)
			return { status: 'unsupported', reason: 'Assertions require composition' }
		const assignments = finiteInputs(root.inputs, maxCombinations)
		if (!assignments)
			return { status: 'unsupported', reason: 'Finite root domain is not exhaustible' }
		const groups = new Map<string, Group>()
		const accepted: DecisionPredicate[] = []
		const origins = new Map<string, number>()
		const sources: DecisionAnalysisTarget[] = []
		let rejected = false
		let size = JSON.stringify(root.inputs).length + JSON.stringify(root.output).length + JSON.stringify(root.assertions ?? {}).length + JSON.stringify(bindings).length
		function charge(value: string): void {
			size += value.length
			budget.tick(value.length + 1)
			if (size > maxSize)
				throw new EvaluationLimit('Flattened candidate size exceeded')
		}
		for (const inputs of assignments) {
			budget.tick()
			const trace = traceInternal(structure, inputs, TRACE_LIMIT, budget)
			if (!trace.result.success) {
				if (!rejectedAtRoot(trace.result))
					return { status: 'proof-failed', reason: 'Validated snapshot evaluation could not be replayed' }
				rejected = true
				continue
			}
			if (trace.status !== 'complete')
				return { status: 'incomplete', reason: 'Provenance trace exceeded its limit' }
			const guard: DecisionPredicate = { op: 'all', args: Object.entries(inputs)
				.map(([name, value]) => ({ op: 'eq', args: [{ input: name }, value] })) }
			charge(JSON.stringify(guard))
			accepted.push(guard)
			const exact = JSON.stringify(trace.result.output)
			budget.tick(exact.length + 1)
			let group = groups.get(exact)
			if (!group) {
				charge(exact)
				group = { value: literalExpression(trace.result.output), guards: [], origins: new Set() }
				groups.set(exact, group)
				if (groups.size + (groups.size > 1 ? 1 : 0) > maxNodes)
					throw new EvaluationLimit('Flattened candidate node limit exceeded')
			}
			group.guards.push(guard)
			for (const event of trace.events) {
				if (event.kind !== 'result-produced' && event.kind !== 'node-entered')
					continue
				const target: DecisionAnalysisTarget = { path: event.path, invocationPath: event.invocationPath }
				const key = JSON.stringify(target)
				budget.tick(key.length + 1)
				let id = origins.get(key)
				if (id === undefined) {
					charge(key)
					id = sources.push(target) - 1
					origins.set(key, id)
				}
				if (!group.origins.has(id)) {
					charge(String(id))
					group.origins.add(id)
				}
			}
		}
		if (!groups.size)
			return { status: 'proof-failed', reason: 'Validated snapshot has no successful assignment' }
		const nodes: Record<string, DecisionNode> = Object.create(null)
		const provenance: Record<string, readonly number[]> = Object.create(null)
		const list = [...groups.values()]
		for (const [index, group] of list.entries()) {
			const name = `out${index}`
			nodes[name] = { kind: 'result', value: group.value }
			provenance[name] = [...group.origins.values()]
		}
		const cases = list.slice(0, -1)
			.map((group, index) => ({ condition: { op: 'any', args: group.guards } as const, then: `out${index}` }))
		if (cases.length) {
			nodes.entry = { kind: 'branch', cases, fallback: `out${cases.length}` }
			provenance.entry = sources.map((_, index) => index)
		}
		const candidate: DecisionDefinition = {
			inputs: root.inputs,
			output: root.output,
			entry: cases.length ? 'entry' : 'out0',
			nodes,
			...(rejected ? { constraints: [{ op: 'any', args: accepted }] } : {}),
			...(Object.keys(bindings).length ? { bindings } : {}),
			...(root.assertions ? { assertions: root.assertions } : {}),
		}
		// The guard list may be serialized twice when acceptance is restricted.
		// Its total initial charge bounds this final materialization by a constant factor.
		if (JSON.stringify(candidate).length + JSON.stringify({ sources, nodes: provenance }).length > maxSize)
			return { status: 'incomplete', reason: 'Flattened candidate size exceeded' }
		const result = verifyTransformationCandidate(original, candidate, sources, provenance)
		if (result.status !== 'complete')
			return result
		// Semantic comparison deliberately ignores numeric representations.
		// Recheck every raw assignment against the compiled snapshot exactly.
		const compiled = getStructure(result.data)!
		for (const inputs of assignments) {
			budget.tick()
			const before = evaluateInternal(structure, inputs, budget)
			const after = evaluateInternal(compiled, inputs, budget)
			if (before.success && after.success) {
				const a = JSON.stringify(before.output)
				const b = JSON.stringify(after.output)
				budget.tick(a.length + b.length)
				if (a !== b)
					return { status: 'proof-failed', reason: 'Exact output representation differs' }
			}
			else if (!rejectedAtRoot(before) || !rejectedAtRoot(after)) {
				return { status: 'proof-failed', reason: 'Root acceptance differs during exact replay' }
			}
		}
		return result
	}
	catch (error) {
		if (!(error instanceof EvaluationLimit || error instanceof RangeError))
			throw error
		return { status: 'incomplete', reason: error.message }
	}
}
