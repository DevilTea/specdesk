import type { ValidatedDefinition } from './definition'
import type { AnalysisTarget } from './evaluation-types'
import type { TransformationCandidateResult } from './transformation-common'
import type { Definition, Node, Predicate } from './types'
import { getStructure } from './definition'
import { EvaluationBudget, EvaluationLimit } from './finite-inputs'
import { evaluatePredicate } from './predicate'
import { verifyTransformationCandidate } from './transformation-common'

export type OptimizationReport
	= | (Extract<TransformationCandidateResult, { status: 'complete' }> & { stats: { beforeNodes: number, afterNodes: number } })
		| Exclude<TransformationCandidateResult, { status: 'complete' }>
		| { status: 'invalid', reason: string }

/** Fold only total, call-free literal predicates. Undefined means not known. */
function constantPredicate(predicate: Predicate, budget: EvaluationBudget): boolean | undefined {
	budget.tick()
	switch (predicate.op) {
		case 'all':
		case 'any': {
			const identity = predicate.op === 'all'
			let unknown = false
			for (const arg of predicate.args) {
				const value = constantPredicate(arg, budget)
				if (value === !identity)
					return value
				if (value === undefined)
					unknown = true
			}
			return unknown ? undefined : identity
		}
		case 'not': {
			const value = constantPredicate(predicate.args[0], budget)
			return value === undefined ? undefined : !value
		}
		case 'in': {
			const [subject, choices] = predicate.args
			if (!('type' in subject) || choices.some(choice => !('type' in choice)))
				return undefined
			return evaluatePredicate(predicate, (e) => {
				if (!('type' in e))
					throw new Error('Literal folding invariant')
				budget.tick(typeof e.value === 'string' ? e.value.length + 1 : 1)
				return e
			})
		}
		default:
			if (predicate.args.some(e => !('type' in e)))
				return undefined
			return evaluatePredicate(predicate, (e) => {
				if (!('type' in e))
					throw new Error('Literal folding invariant')
				budget.tick(typeof e.value === 'string' ? e.value.length + 1 : 1)
				return e
			})
	}
}

function reachable(nodes: Definition['nodes'], entry: string, budget: EvaluationBudget): Set<string> {
	const result = new Set<string>()
	const stack = [entry]
	while (stack.length) {
		budget.tick()
		const name = stack.pop()!
		if (result.has(name))
			continue
		result.add(name)
		const node = nodes[name]!
		if (node.kind === 'branch') {
			for (const branch of node.cases)
				stack.push(branch.then)
			stack.push(node.fallback)
		}
	}
	return result
}

/** Conservative, representation-preserving rewrites of a call-free graph. */
export function optimizeDefinition(definition: ValidatedDefinition): OptimizationReport {
	const structure = getStructure(definition)
	if (!structure)
		return { status: 'invalid', reason: 'Optimization requires a validated definition' }
	const root = structure.definition
	if (structure.scopes.length !== 1)
		return { status: 'unsupported', reason: 'Optimize a call-free definition; flatten composition first' }
	try {
		const budget = new EvaluationBudget(2_000_000)
		// Iterative postorder, without duplicating shared subgraphs.
		const order: string[] = []
		const visited = new Set<string>()
		const stack: { name: string, expanded: boolean }[] = [{ name: root.entry, expanded: false }]
		while (stack.length) {
			budget.tick()
			const item = stack.pop()!
			if (item.expanded) {
				order.push(item.name)
				continue
			}
			if (visited.has(item.name))
				continue
			visited.add(item.name)
			stack.push({ name: item.name, expanded: true })
			const node = root.nodes[item.name]!
			if (node.kind === 'branch') {
				stack.push({ name: node.fallback, expanded: false })
				for (const c of node.cases)
					stack.push({ name: c.then, expanded: false })
			}
		}
		const canonical = new Map<string, string>()
		const identical = new Map<string, string>()
		const rewritten: Record<string, Node> = Object.create(null)
		const origins = new Map<string, string[]>()
		for (const name of order) {
			budget.tick()
			const node = root.nodes[name]!
			let candidate: Node = node
			let alias: string | undefined
			if (node.kind === 'branch') {
				let fallback = canonical.get(node.fallback)!
				const cases: { condition: Predicate, then: string }[] = []
				for (const c of node.cases) {
					const known = constantPredicate(c.condition, budget)
					if (known === false)
						continue
					const then = canonical.get(c.then)!
					if (known === true) {
						fallback = then
						break
					}
					cases.push({ condition: c.condition, then })
				}
				// Earlier matching cases may shadow later, distinct targets.
				while (cases.at(-1)?.then === fallback)
					cases.pop()
				if (!cases.length)
					alias = fallback
				else
					candidate = { kind: 'branch', cases, fallback }
			}
			if (alias === undefined) {
				const key = JSON.stringify(candidate)
				budget.tick(key.length)
				alias = identical.get(key)
				if (alias === undefined) {
					alias = name
					rewritten[name] = candidate
					identical.set(key, name)
				}
			}
			canonical.set(name, alias)
			const source = origins.get(alias) ?? []
			source.push(name)
			origins.set(alias, source)
		}
		const entry = canonical.get(root.entry)!
		const retained = reachable(rewritten, entry, budget)
		const nodes = Object.fromEntries([...retained].map(name => [name, rewritten[name]!]))
		const sources: AnalysisTarget[] = []
		const provenance: Record<string, readonly number[]> = Object.create(null)
		for (const name of retained) {
			provenance[name] = origins.get(name)!.map(origin => sources.push({ path: ['nodes', origin], invocationPath: [] }) - 1)
		}
		const candidate: Definition = { ...root, entry, nodes }
		const result = verifyTransformationCandidate(definition, candidate, sources, provenance)
		if (result.status !== 'complete')
			return result
		return { ...result, stats: { beforeNodes: Object.keys(root.nodes).length, afterNodes: Object.keys(nodes).length } }
	}
	catch (error) {
		if (!(error instanceof EvaluationLimit || error instanceof RangeError))
			throw error
		return { status: 'incomplete', reason: error.message }
	}
}
