import type { DecisionAnalysisTarget } from './evaluation-types'
import type { Formula, Term } from './solver-types'
import type { ResolvedStructure } from './structure'
import type { DecisionExpression, DecisionOutputDomain, DecisionPredicate, DecisionScalarDomain, SourcePath } from './types'
import { belongs } from './runtime-values'
import { Budget } from './solver-types'

type Scope = ResolvedStructure['root']
type Value = Term | { fields: ReadonlyMap<string, Term> }
interface Symbolic { value: Value, defined: Formula }
interface Truth { yes: Formula, no: Formula }
interface Invocation { contract: Truth, body: Symbolic }
interface Activation {
	incoming: { from: Activation, guard: Formula }[]
	outgoing: Activation[]
	events: { key: string, guard: Formula }[]
}
export const targetKey = (target: DecisionAnalysisTarget): string => JSON.stringify([target.invocationPath, target.path])
interface LoweringOptions {
	observe?: boolean
	shadow?: DecisionAnalysisTarget
	assertion?: DecisionAnalysisTarget
}
export interface LoweredAssertion {
	applicable: Formula
	satisfied: Formula
	violated: Formula
	invalid: Formula
}

export function not(arg: Formula): Formula {
	return typeof arg === 'boolean' ? !arg : arg.op === 'not' ? arg.arg : { op: 'not', arg }
}
function junction(op: 'and' | 'or', args: readonly Formula[]): Formula {
	const identity = op === 'and'
	const unique = [...new Set(args.filter(arg => arg !== identity))]
	if (unique.includes(!identity))
		return !identity
	if (unique.some(arg => typeof arg !== 'boolean' && arg.op === 'not' && unique.includes(arg.arg)))
		return !identity
	return unique.length === 0 ? identity : unique.length === 1 ? unique[0]! : { op, args: unique }
}
export const and = (...args: Formula[]): Formula => junction('and', args)
export const or = (...args: Formula[]): Formula => junction('or', args)
const eq = (left: Term, right: Term): Formula => left === right ? true : { op: 'eq', left, right }
function scalar(value: Value): Term {
	if ('fields' in value)
		throw new Error('Lowering invariant: expected scalar')
	return value
}
function fields(value: Value): ReadonlyMap<string, Term> {
	if (!('fields' in value))
		throw new Error('Lowering invariant: expected record')
	return value.fields
}
function pair(defined: Formula, atom: Formula): Truth {
	return { yes: and(defined, atom), no: and(defined, not(atom)) }
}
function sequence(items: Iterable<Truth>, all: boolean): Truth {
	let remaining: Formula = true
	let selected: Formula = false
	for (const item of items) {
		selected = or(selected, and(remaining, all ? item.no : item.yes))
		remaining = and(remaining, all ? item.yes : item.no)
		if (remaining === false)
			break
	}
	return all ? { yes: remaining, no: selected } : { yes: selected, no: remaining }
}
function member(value: Value, domain: DecisionOutputDomain): Formula {
	if (domain.type === 'record') {
		return and(...Object.entries(domain.fields)
			.map(([name, type]) => member(fields(value)
				.get(name)!, type)))
	}
	const term = scalar(value)
	if (!('variable' in term))
		return belongs(term, domain)
	if (domain.type === 'integer')
		return { op: 'integral', term }
	if (domain.type === 'decimal' || domain.type === 'money')
		return { op: 'integral', term, scale: domain.scale }
	if (domain.type === 'enum')
		return { op: 'member', term, values: domain.values }
	return true
}
function equalValue(left: Value, right: Value): Formula {
	return 'fields' in left
		? and(...[...left.fields].map(([name, term]) => eq(term, fields(right)
				.get(name)!)))
		: eq(left, scalar(right))
}
export interface LoweredDefinition {
	variables: readonly DecisionScalarDomain[]
	inputNames: readonly string[]
	auxiliary: Formula
	outputRelation: Formula
	contract: Truth
	body: Symbolic
	reach: ReadonlyMap<string, Formula>
	shadow: Formula
	assertion?: LoweredAssertion
}

/** 每個靜態需求 lowering 一次呼叫，同一次呼叫內共用 lazy binding。 */
export function lowerDefinition(structure: ResolvedStructure, maxWork = 100_000, options: LoweringOptions = {}): LoweredDefinition {
	const budget = new Budget(maxWork)
	const variables: DecisionScalarDomain[] = []
	const auxiliary: Formula[] = []
	const activations: Activation[] = []
	const reach = new Map<string, Formula>()
	let shadow: { activation: Activation, guard: Formula } | undefined
	let assertion: { activation: Activation, result: LoweredAssertion } | undefined
	function activation(): Activation {
		const node: Activation = { incoming: [], outgoing: [], events: [] }
		if (options.observe || options.shadow || options.assertion) {
			budget.tick()
			activations.push(node)
		}
		return node
	}
	function link(from: Activation, to: Activation, guard: Formula): void {
		if (!(options.observe || options.shadow || options.assertion) || guard === false)
			return
		budget.tick()
		from.outgoing.push(to)
		to.incoming.push({ from, guard })
	}
	function mark(node: Activation, target: DecisionAnalysisTarget, guard: Formula): void {
		if (!options.observe || guard === false)
			return
		budget.tick()
		node.events.push({ key: targetKey(target), guard })
	}
	const enumValues = new Set<string>()
	function collect(domain: DecisionOutputDomain): void {
		if (domain.type === 'enum') {
			domain.values.forEach(value => enumValues.add(value))
		}
		else if (domain.type === 'record') {
			Object.values(domain.fields)
				.forEach(collect)
		}
	}
	for (const scope of structure.scopes) {
		Object.values(scope.definition.inputs)
			.forEach(collect)
		collect(scope.definition.output)
	}
	structure.expressionTypes.forEach(collect)
	const universe = [...enumValues]
	function fresh(domain: DecisionScalarDomain): Term {
		budget.tick()
		const variable = variables.length
		variables.push(domain)
		return { variable }
	}
	function freshOutput(domain: DecisionOutputDomain): Value {
		if (domain.type === 'record') {
			return { fields: new Map(Object.entries(domain.fields)
				.map(([name, field]) => [name, scalar(freshOutput(field))])) }
		}
		// 輸出的格點（integer、decimal、money）由 member 檢查，不放進變數的值域，否則違反格點的輸出不會被找到。
		return fresh(domain.type === 'enum' ? { type: 'enum', values: universe } : domain.type === 'integer' || domain.type === 'decimal' || domain.type === 'money' ? { type: 'number' } : domain)
	}
	function invoke(scope: Scope, inputs: ReadonlyMap<string, Term>, invocationPath: readonly SourcePath[], active: Activation, relations = auxiliary): Invocation {
		budget.tick()
		const bindings = new Map<string, { value: Symbolic, active: Activation }>()
		const { definition } = scope
		const target = (path: SourcePath): DecisionAnalysisTarget => ({ path, invocationPath })
		const observe = (active: Activation, path: SourcePath, guard: Formula): void => mark(active, target(path), guard)
		observe(active, scope.path, true)
		let assertionResult: Value | undefined
		function expression(expr: DecisionExpression, path: SourcePath, parent: Activation, guard: Formula): Symbolic {
			budget.tick()
			if ('type' in expr)
				return { value: expr, defined: true }
			if ('input' in expr)
				return { value: inputs.get(expr.input)!, defined: true }
			if ('binding' in expr) {
				const cached = bindings.get(expr.binding)
				if (cached) {
					link(parent, cached.active, guard)
					return cached.value
				}
				const bindingPath = [...scope.path, 'bindings', expr.binding]
				const bindingActive = activation()
				link(parent, bindingActive, guard)
				const value = expression(definition.bindings![expr.binding]!, bindingPath, bindingActive, true)
				observe(bindingActive, bindingPath, value.defined)
				bindings.set(expr.binding, { value, active: bindingActive })
				return value
			}
			if ('record' in expr) {
				let remaining = guard
				const entries = Object.entries(expr.record)
					.map(([name, field]) => {
						const value = expression(field, [...path, 'record', name], parent, remaining)
						remaining = and(remaining, value.defined)
						return [name, value] as const
					})
				return { value: { fields: new Map(entries.map(([name, field]) => [name, scalar(field.value)])) }, defined: and(...entries.map(([, field]) => field.defined)) }
			}
			if ('field' in expr) {
				const base = expression(expr.of, [...path, 'of'], parent, guard)
				return { value: fields(base.value)
					.get(expr.field)!, defined: base.defined }
			}
			if ('op' in expr) {
				const target = structure.callTargets.get(expr)!
				let remaining = guard
				const args = Object.entries(expr.args)
					.map(([name, arg]) => {
						const value = expression(arg, [...path, 'args', name], parent, remaining)
						remaining = and(remaining, value.defined)
						return [name, value] as const
					})
				const acceptable = and(...args.map(([name, arg]) => and(arg.defined, member(arg.value, target.definition.inputs[name]!))))
				const calleeActive = activation()
				link(parent, calleeActive, and(guard, acceptable))
				const callee = invoke(target, new Map(args.map(([name, arg]) => [name, scalar(arg.value)])), [...invocationPath, path], calleeActive)
				return { value: callee.body.value, defined: and(acceptable, callee.contract.yes, callee.body.defined) }
			}
			if (assertionResult !== undefined)
				return { value: assertionResult, defined: true }
			throw new Error('Lowering invariant: result reference outside assertion')
		}
		function predicates(items: readonly DecisionPredicate[], path: SourcePath, all: boolean, parent: Activation, guard: Formula): Truth {
			function* values(): Iterable<Truth> {
				let remaining = guard
				for (const [index, pred] of items.entries()) {
					const value = predicate(pred, [...path, index], parent, remaining)
					yield value
					remaining = and(remaining, all ? value.yes : value.no)
				}
			}
			return sequence(values(), all)
		}
		function predicate(pred: DecisionPredicate, path: SourcePath, parent: Activation, guard: Formula): Truth {
			budget.tick()
			const truth = compute()
			observe(parent, path, and(guard, or(truth.yes, truth.no)))
			return truth
			function compute(): Truth {
				switch (pred.op) {
					case 'all':
					case 'any': return predicates(pred.args, [...path, 'args'], pred.op === 'all', parent, guard)
					case 'not': {
						const value = predicate(pred.args[0], [...path, 'args', 0], parent, guard)
						return { yes: value.no, no: value.yes }
					}
					case 'in': {
						const subject = expression(pred.args[0], [...path, 'args', 0], parent, guard)
						const alternatives = pred.args[1]
						function* candidates(): Iterable<Truth> {
							let remaining = and(guard, subject.defined)
							for (const [index, candidate] of alternatives.entries()) {
								const value = expression(candidate, [...path, 'args', 1, index], parent, remaining)
								const truth = pair(value.defined, eq(scalar(subject.value), scalar(value.value)))
								yield truth
								remaining = and(remaining, truth.no)
							}
						}
						const result = sequence(candidates(), false)
						return { yes: and(subject.defined, result.yes), no: and(subject.defined, result.no) }
					}
					default: {
						const left = expression(pred.args[0], [...path, 'args', 0], parent, guard)
						const right = expression(pred.args[1], [...path, 'args', 1], parent, and(guard, left.defined))
						const a = scalar(left.value)
						const b = scalar(right.value)
						const atom: Formula = pred.op === 'eq'
							? eq(a, b)
							: pred.op === 'neq'
								? not(eq(a, b))
								: pred.op === 'gt'
									? { op: 'lt', left: b, right: a }
									: pred.op === 'gte'
										? { op: 'lte', left: b, right: a }
										: { op: pred.op, left: a, right: b }
						return pair(and(left.defined, right.defined), atom)
					}
				}
			}
		}
		const contract = predicates(definition.constraints ?? [], [...scope.path, 'constraints'], true, active, true)
		const indegree = new Map(Object.keys(definition.nodes)
			.map(name => [name, 0]))
		function targets(name: string): string[] {
			const node = definition.nodes[name]!
			return node.kind === 'branch' ? [...node.cases.map(branch => branch.then), node.fallback] : []
		}
		for (const name of indegree.keys()) {
			budget.tick()
			for (const target of targets(name))
				indegree.set(target, indegree.get(target)! + 1)
		}
		const queue = [...indegree].filter(([, count]) => count === 0)
			.map(([name]) => name)
		const nodeReach = new Map<string, Formula>([[definition.entry, true]])
		const value = freshOutput(definition.output)
		const faults: Formula[] = []
		function route(target: string, guard: Formula): void {
			nodeReach.set(target, or(nodeReach.get(target) ?? false, guard))
		}
		for (let index = 0; index < queue.length; index++) {
			budget.tick()
			const name = queue[index]!
			for (const target of targets(name)) {
				const count = indegree.get(target)! - 1
				indegree.set(target, count)
				if (count === 0)
					queue.push(target)
			}
			let guard = nodeReach.get(name) ?? false
			if (guard === false)
				continue
			const node = definition.nodes[name]!
			const nodePath = [...scope.path, 'nodes', name]
			const nodeGuard = guard
			const actual = (guard: Formula): Formula => and(contract.yes, guard)
			observe(active, nodePath, actual(guard))
			if (node.kind === 'result') {
				const result = expression(node.value, [...nodePath, 'value'], active, actual(guard))
				const defined = and(result.defined, member(result.value, definition.output))
				const good = and(guard, defined)
				faults.push(and(guard, not(defined)))
				relations.push(or(not(good), equalValue(value, result.value)))
			}
			else {
				for (const [index, branch] of node.cases.entries()) {
					const branchPath = [...nodePath, 'cases', index]
					const selected = [...branchPath, 'then']
					const inspectShadow = options.shadow && targetKey(options.shadow) === targetKey(target(selected))
					if (guard === false && !inspectShadow)
						continue
					const truth = predicate(branch.condition, [...branchPath, 'condition'], active, actual(guard))
					if (inspectShadow)
						shadow = { activation: active, guard: actual(and(nodeGuard, truth.yes)) }
					const chosen = and(guard, truth.yes)
					faults.push(and(guard, not(or(truth.yes, truth.no))))
					observe(active, selected, actual(chosen))
					route(branch.then, chosen)
					guard = and(guard, truth.no)
				}
				observe(active, [...nodePath, 'fallback'], actual(guard))
				route(node.fallback, guard)
			}
		}
		const body = { value, defined: not(or(...faults)) }
		if (options.assertion && targetKey({ path: scope.path, invocationPath }) === targetKey({ path: options.assertion.path.slice(0, -2), invocationPath: options.assertion.invocationPath })) {
			const name = options.assertion.path.at(-1) as string
			const source = definition.assertions![name]!
			const path = [...scope.path, 'assertions', name]
			assertionResult = value
			const assertionActive = activation()
			const legal = and(contract.yes, body.defined)
			link(active, assertionActive, legal)
			const when = source.when ? predicate(source.when, [...path, 'when'], assertionActive, true) : { yes: true, no: false }
			const property = when.yes === false ? { yes: false, no: false } : predicate(source.assert, [...path, 'assert'], assertionActive, when.yes)
			assertion = { activation: assertionActive, result: {
				applicable: when.yes,
				satisfied: and(when.yes, property.yes),
				violated: and(when.yes, property.no),
				invalid: or(not(or(when.yes, when.no)), and(when.yes, not(or(property.yes, property.no)))),
			} }
		}
		return { contract, body }
	}
	const inputNames = Object.keys(structure.definition.inputs)
	const rootRelations: Formula[] = []
	const rootActive = activation()
	const root = invoke(structure.root, new Map(inputNames.map(name => [name, fresh(structure.definition.inputs[name]!)])), [], rootActive, rootRelations)
	const guards = new Map<Activation, Formula>()
	const pending = new Map(activations.map(node => [node, node.incoming.length]))
	const queue = activations.filter(node => !node.incoming.length)
	for (let i = 0; i < queue.length; i++) {
		budget.tick()
		const node = queue[i]!
		const guard = node === rootActive ? true : or(...node.incoming.map(edge => and(guards.get(edge.from)!, edge.guard)))
		guards.set(node, guard)
		for (const event of node.events)
			reach.set(event.key, or(reach.get(event.key) ?? false, and(guard, event.guard)))
		for (const next of node.outgoing) {
			const count = pending.get(next)! - 1
			pending.set(next, count)
			if (count === 0)
				queue.push(next)
		}
	}
	if (guards.size !== activations.length)
		throw new Error('Lowering invariant: cyclic demand graph')
	const assertionGuard = assertion ? guards.get(assertion.activation)! : false
	const loweredAssertion = assertion
		? {
				applicable: and(assertionGuard, assertion.result.applicable),
				satisfied: and(assertionGuard, assertion.result.satisfied),
				violated: and(assertionGuard, assertion.result.violated),
				invalid: and(assertionGuard, assertion.result.invalid),
			}
		: undefined
	return {
		variables,
		inputNames,
		auxiliary: and(...auxiliary),
		outputRelation: and(...rootRelations),
		...root,
		reach,
		shadow: shadow ? and(guards.get(shadow.activation)!, shadow.guard) : false,
		...(loweredAssertion ? { assertion: loweredAssertion } : {}),
	}
}
