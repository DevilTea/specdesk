import type { ValidatedDefinition } from './definition'
import type { AnalysisTarget } from './evaluation-types'
import type { ResolvedStructure } from './structure'
import type { TransformationCandidateResult } from './transformation-common'
import type { ComparisonOperator, Definition, Expression, Node, Predicate, SourcePath } from './types'
import { EvaluationBudget, EvaluationLimit } from './finite-inputs'
import { evaluatePredicate } from './predicate'
import { assertionBindings, verifyTransformationCandidate } from './transformation-common'

type Scope = ResolvedStructure['root']
interface Environment {
	scope: Scope
	args: Readonly<Record<string, Expression>>
	invocationPath: readonly SourcePath[]
}
interface Alternative<T> { guard: Predicate, value: T }
const truth = (value: boolean): Predicate => ({ op: value ? 'all' : 'any', args: [] })
function constant(p: Predicate): boolean | undefined {
	return (p.op === 'all' || p.op === 'any') && !p.args.length ? p.op === 'all' : undefined
}

/** Bounded call-free specialization. Only validated snapshots may reach this compiler. */
export function flattenSymbolic(structure: ResolvedStructure, original: ValidatedDefinition, budget = new EvaluationBudget(2_000_000), maxSize = 2_000_000, maxNodes = 10_000): TransformationCandidateResult {
	try {
		const root = structure.definition
		const bindings = assertionBindings(structure, budget)
		if (!bindings)
			return { status: 'unsupported', reason: 'Assertions require composition' }
		// Charge expanded tree size without serializing shared subtrees prematurely.
		const sizes = new WeakMap<object, number>()
		function measure(value: unknown): number {
			budget.tick()
			if (typeof value !== 'object' || value === null)
				return JSON.stringify(value).length
			const cached = sizes.get(value)
			if (cached !== undefined)
				return cached
			let size = 2
			for (const [key, child] of Object.entries(value)) {
				size += JSON.stringify(key).length + 2 + measure(child)
				if (size > maxSize)
					throw new EvaluationLimit('Symbolic expansion size exceeded')
			}
			sizes.set(value, size)
			return size
		}
		function key(value: object): string {
			budget.tick(measure(value))
			return JSON.stringify(value)
		}
		function junction(op: 'all' | 'any', predicates: readonly Predicate[]): Predicate {
			const identity = op === 'all'
			const unique = new Map<string, Predicate>()
			for (const p of predicates) {
				for (const part of p.op === op ? p.args : [p]) {
					budget.tick()
					const v = constant(part)
					if (v === !identity)
						return truth(v)
					if (v !== identity)
						unique.set(key(part), part)
				}
			}
			const args = [...unique.values()]
			if (args.some(p => p.op === 'not' && unique.has(key(p.args[0]))))
				return truth(!identity)
			return args.length === 1 ? args[0]! : { op, args }
		}
		const all = (...ps: Predicate[]) => junction('all', ps)
		function not(p: Predicate): Predicate {
			const v = constant(p)
			return v !== undefined ? truth(!v) : p.op === 'not' ? p.args[0] : { op: 'not', args: [p] }
		}
		function atom(op: ComparisonOperator, left: Expression, right: Expression): Predicate {
			const p: Predicate = { op, args: [left, right] }
			if ('type' in left && 'type' in right) {
				budget.tick(measure(left) + measure(right))
				return truth(evaluatePredicate(p, e => e as typeof left | typeof right))
			}
			return p
		}
		const sources: AnalysisTarget[] = []
		const sourceIds = new Map<string, number>()
		let contributions = new Set<number>()
		let track = true
		function mark(env: Environment, name: string): void {
			if (!track)
				return
			const target: AnalysisTarget = { path: [...env.scope.path, 'nodes', name], invocationPath: env.invocationPath }
			const k = key(target)
			let id = sourceIds.get(k)
			if (id === undefined) {
				id = sources.push(target) - 1
				sourceIds.set(k, id)
			}
			contributions.add(id)
		}
		const one = <T>(value: T): Alternative<T>[] => [{ value, guard: truth(true) }]
		function product(entries: [string, Expression][], env: Environment, path: SourcePath): Alternative<Record<string, Expression>>[] {
			let result = one<Record<string, Expression>>({})
			for (const [name, expr] of entries) {
				const next: typeof result = []
				const values = expressions(expr, env, [...path, name])
				for (const a of result) {
					for (const b of values) {
						budget.tick()
						const guard = all(a.guard, b.guard)
						if (constant(guard) !== false) {
							const value = { ...a.value, [name]: b.value }
							budget.tick(measure(value))
							next.push({ guard, value })
						}
					}
				}
				result = next
			}
			return result
		}
		function expressions(expr: Expression, env: Environment, path: SourcePath): Alternative<Expression>[] {
			budget.tick()
			if ('type' in expr || 'result' in expr)
				return one(expr)
			if ('input' in expr)
				return one(env.args[expr.input]!)
			if ('binding' in expr)
				return expressions(env.scope.definition.bindings![expr.binding]!, env, [...env.scope.path, 'bindings', expr.binding])
			if ('record' in expr) {
				return product(Object.entries(expr.record), env, [...path, 'record'])
					.map(a => ({ guard: a.guard, value: { record: a.value } }))
			}
			if ('field' in expr) {
				return expressions(expr.of, env, [...path, 'of'])
					.map(a => ({ guard: a.guard, value: 'record' in a.value ? a.value.record[expr.field]! : { field: expr.field, of: a.value } }))
			}
			const target = structure.callTargets.get(expr)!
			const result: Alternative<Expression>[] = []
			for (const args of product(Object.entries(expr.args), env, [...path, 'args'])) {
				const child = { scope: target, args: args.value, invocationPath: [...env.invocationPath, path] }
				for (const a of paths(target.definition.entry, child, args.guard)) {
					budget.tick()
					result.push(a)
				}
			}
			return result
		}
		function compare(op: ComparisonOperator, left: Expression, right: Expression, env: Environment, leftPath: SourcePath, rightPath: SourcePath): Predicate {
			const out: Predicate[] = []
			const rhs = expressions(right, env, rightPath)
			for (const a of expressions(left, env, leftPath)) {
				for (const b of rhs) {
					budget.tick()
					out.push(all(a.guard, b.guard, atom(op, a.value, b.value)))
				}
			}
			return junction('any', out)
		}
		function predicate(p: Predicate, env: Environment, path: SourcePath): Predicate {
			budget.tick()
			switch (p.op) {
				case 'all':
				case 'any':
					return junction(p.op, p.args.map((arg, index) => predicate(arg, env, [...path, 'args', index])))
				case 'not':
					return not(predicate(p.args[0], env, [...path, 'args', 0]))
				case 'in':
					return junction('any', p.args[1].map((arg, index) => compare('eq', p.args[0], arg, env, [...path, 'args', 0], [...path, 'args', 1, index])))
				default:
					return compare(p.op, p.args[0], p.args[1], env, [...path, 'args', 0], [...path, 'args', 1])
			}
		}
		function* paths(name: string, env: Environment, guard: Predicate): Generator<Alternative<Expression>> {
			budget.tick()
			if (constant(guard) === false)
				return
			mark(env, name)
			const node = env.scope.definition.nodes[name]!
			const path = [...env.scope.path, 'nodes', name]
			if (node.kind === 'result') {
				for (const a of expressions(node.value, env, [...path, 'value'])) {
					const combined = all(guard, a.guard)
					if (constant(combined) !== false)
						yield { guard: combined, value: a.value }
				}
				return
			}
			let remaining = guard
			for (const [index, branch] of node.cases.entries()) {
				const p = predicate(branch.condition, env, [...path, 'cases', index, 'condition'])
				yield* paths(branch.then, env, all(remaining, p))
				remaining = all(remaining, not(p))
			}
			yield* paths(node.fallback, env, remaining)
		}
		const env: Environment = { scope: structure.root, args: Object.fromEntries(Object.keys(root.inputs)
			.map(name => [name, { input: name }])), invocationPath: [] }
		const nodes: Record<string, Node> = Object.create(null)
		const provenance: Record<string, readonly number[]> = Object.create(null)
		let size = measure(root.inputs) + measure(root.output) + measure(root.assertions ?? {}) + measure(bindings)
		let count = 0
		const names = new Map(Object.keys(root.nodes)
			.map((name, index) => [name, `root${index}`]))
		function add(name: string, node: Node): void {
			size += measure(node)
			budget.tick(size > maxSize ? maxSize : measure(node))
			if (++count > maxNodes || size > maxSize)
				throw new EvaluationLimit('Symbolic candidate size or node limit exceeded')
			nodes[name] = node
			provenance[name] = [...contributions]
		}
		for (const [name, node] of Object.entries(root.nodes)) {
			contributions = new Set()
			mark(env, name)
			const path = ['nodes', name]
			const id = names.get(name)!
			if (node.kind === 'branch') {
				add(id, { kind: 'branch', cases: node.cases.map((c, index) => ({ condition: predicate(c.condition, env, [...path, 'cases', index, 'condition']), then: names.get(c.then)! })), fallback: names.get(node.fallback)! })
			}
			else {
				const alternatives = expressions(node.value, env, [...path, 'value'])
				if (alternatives.length === 1) {
					add(id, { kind: 'result', value: alternatives[0]!.value })
				}
				else if (alternatives.length > 1) {
					const targets = alternatives.map((a, index) => {
						const target = `${id}out${index}`
						add(target, { kind: 'result', value: a.value })
						return target
					})
					add(id, { kind: 'branch', cases: alternatives.slice(0, -1)
						.map((a, index) => ({ condition: a.guard, then: targets[index]! })), fallback: targets.at(-1)! })
				}
				else {
					return { status: 'incomplete', reason: 'No specialization for a structural result node' }
				}
			}
		}
		track = false
		const constraints = root.constraints?.map((p, index) => predicate(p, env, ['constraints', index]))
		const candidate: Definition = { inputs: root.inputs, output: root.output, entry: names.get(root.entry)!, nodes, ...(constraints ? { constraints } : {}), ...(Object.keys(bindings).length ? { bindings } : {}), ...(root.assertions ? { assertions: root.assertions } : {}) }
		if (measure(candidate) + measure({ sources, nodes: provenance }) > maxSize)
			return { status: 'incomplete', reason: 'Symbolic candidate size exceeded' }
		return verifyTransformationCandidate(original, candidate, sources, provenance)
	}
	catch (error) {
		if (!(error instanceof EvaluationLimit || error instanceof RangeError))
			throw error
		return { status: 'incomplete', reason: error.message }
	}
}
