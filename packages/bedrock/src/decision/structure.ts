import type { DecisionGraphEdge, DecisionGraphVertex, DecisionInspectionGraphs, DecisionInspectionResult, NarrowingObligation } from './inspection-types'
import type { DecisionDefinition, DecisionDiagnostic, DecisionDiagnosticCode, DecisionExpression, DecisionLiteral, DecisionOutputDomain, DecisionPredicate, DecisionScalarDomain, SourcePath } from './types'
import { parseNumeric } from '../core/decimal'
import { InspectionLimit, readDefinition } from './shape'

interface Graph { vertices: DecisionGraphVertex[], edges: DecisionGraphEdge[] }
interface Scope {
	path: SourcePath
	definition: DecisionDefinition
	parent?: Scope
	children: Map<string, Scope>
	bindingTypes: Map<string, DecisionOutputDomain>
}
interface Context {
	scope: Scope
	source: SourcePath
	assertion: boolean
}
export interface ResolvedStructure {
	definition: DecisionDefinition
	root: Scope
	scopes: readonly Scope[]
	callTargets: ReadonlyMap<DecisionExpression, Scope>
	expressionTypes: ReadonlyMap<DecisionExpression, DecisionOutputDomain>
	graphs: DecisionInspectionGraphs
	obligations: readonly NarrowingObligation[]
	diagnostics: readonly DecisionDiagnostic[]
}
type StructureResult = { structure: ResolvedStructure } | { diagnostic: DecisionDiagnostic }
const keyOf = (path: SourcePath): string => JSON.stringify(path)
const graph = (): Graph => ({ vertices: [], edges: [] })
function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
	return record && Object.hasOwn(record, key) ? record[key] : undefined
}
const numeric = (type: DecisionOutputDomain): boolean => type.type === 'integer' || type.type === 'number' || type.type === 'decimal' || type.type === 'money'
/** 數值的幣別：money 是它的幣別，其他數值沒有幣別。不同幣別（包括 money 和不帶幣別的數值）不能比較或互相流動。 */
const currency = (type: DecisionOutputDomain): string | undefined => type.type === 'money' ? type.currency : undefined
/**
 * 已知值一定在上面的格點：integer 是 0，decimal、money 是 scale，`number` 沒有已知的格點。值流進格點更粗的值域時，
 * 要證明它落在那個格點上（narrowing obligation）。
 */
function lattice(type: DecisionScalarDomain): number | undefined {
	return type.type === 'integer' ? 0 : type.type === 'decimal' || type.type === 'money' ? type.scale : undefined
}
/** 字面值的值域：decimal、money 字面值的格點是它去掉結尾零之後的小數位數。 */
function literalDomain(literal: DecisionLiteral): DecisionScalarDomain {
	switch (literal.type) {
		case 'enum': return { type: 'enum', values: [literal.value] }
		case 'decimal': return { type: 'decimal', scale: parseNumeric(literal).scale }
		case 'money': return { type: 'money', currency: literal.currency, scale: parseNumeric(literal).scale }
		default: return { type: literal.type }
	}
}

/** 迭代式的 DFS 回報 back edge，並算出相依優先的順序。 */
function dependencyOrder(vertices: readonly DecisionGraphVertex[], edges: readonly DecisionGraphEdge[], onCycle: (edge: DecisionGraphEdge, cycle: SourcePath[]) => void): string[] {
	const outgoing = new Map<string, DecisionGraphEdge[]>()
	for (const edge of edges) {
		const from = keyOf(edge.from)
		const list = outgoing.get(from) ?? []
		list.push(edge)
		outgoing.set(from, list)
	}
	const state = new Map<string, 'active' | 'done'>()
	const order: string[] = []
	for (const vertex of vertices) {
		const start = keyOf(vertex.path)
		if (state.has(start))
			continue
		const stack = [{ id: start, path: vertex.path, index: 0 }]
		state.set(start, 'active')
		while (stack.length) {
			const current = stack.at(-1)!
			const edge = outgoing.get(current.id)?.[current.index++]
			if (!edge) {
				state.set(current.id, 'done')
				order.push(current.id)
				stack.pop()
				continue
			}
			const target = keyOf(edge.to)
			if (state.get(target) === 'active') {
				const index = stack.findIndex(frame => frame.id === target)
				onCycle(edge, [...stack.slice(index)
					.map(frame => frame.path), edge.to])
			}
			else if (!state.has(target)) {
				state.set(target, 'active')
				stack.push({ id: target, path: edge.to, index: 0 })
			}
		}
	}
	return order
}

function resolveDecision(scope: Scope, name: string): Scope | undefined {
	for (let current: Scope | undefined = scope; current; current = current.parent) {
		const target = current.children.get(name)
		if (target)
			return target
	}
	return undefined
}

export function resolveStructure(input: unknown): StructureResult {
	const parsed = readDefinition(input)
	if ('diagnostic' in parsed)
		return parsed
	const diagnostics: DecisionDiagnostic[] = []
	const obligations: NarrowingObligation[] = []
	const scopes: Scope[] = []
	const callTargets = new Map<DecisionExpression, Scope>()
	const expressionTypes = new Map<DecisionExpression, DecisionOutputDomain>()
	const controlFlow = graph()
	const decisionDependency = graph()
	const dataDependency = graph()
	const bindingEdges: DecisionGraphEdge[] = []
	const bindingVertices: DecisionGraphVertex[] = []
	const bindingDefinitions = new Map<string, { scope: Scope, name: string, expression: DecisionExpression }>()
	const addDiagnostic = (code: DecisionDiagnosticCode, path: SourcePath, message: string, related?: SourcePath[]): void => {
		diagnostics.push({ code, path, message, severity: 'error', ...(related ? { related } : {}) })
	}
	const addVertex = (target: Graph, path: SourcePath, kind: DecisionGraphVertex['kind']): void => {
		target.vertices.push({ path, kind })
	}
	const addEdge = (target: Graph, from: SourcePath, to: SourcePath, path: SourcePath, kind: DecisionGraphEdge['kind']): void => {
		target.edges.push({ from, to, path, kind })
	}
	function collect(definition: DecisionDefinition, path: SourcePath, parent?: Scope): Scope {
		const scope: Scope = { path, definition, ...(parent ? { parent } : {}), children: new Map(), bindingTypes: new Map() }
		scopes.push(scope)
		addVertex(controlFlow, path, 'definition')
		addVertex(decisionDependency, path, 'definition')
		addVertex(dataDependency, [...path, 'output'], 'output')
		for (const name of Object.keys(definition.inputs))
			addVertex(dataDependency, [...path, 'inputs', name], 'input')
		for (const [name, expression] of Object.entries(definition.bindings ?? {})) {
			const bindingPath = [...path, 'bindings', name]
			addVertex(dataDependency, bindingPath, 'binding')
			bindingVertices.push({ path: bindingPath, kind: 'binding' })
			bindingDefinitions.set(keyOf(bindingPath), { scope, name, expression })
		}
		for (const name of Object.keys(definition.nodes)) {
			addVertex(controlFlow, [...path, 'nodes', name], 'node')
			addVertex(dataDependency, [...path, 'nodes', name], 'node')
		}
		for (const [index] of (definition.constraints ?? []).entries())
			addVertex(dataDependency, [...path, 'constraints', index], 'constraint')
		for (const name of Object.keys(definition.assertions ?? {}))
			addVertex(dataDependency, [...path, 'assertions', name], 'assertion')
		for (const [name, child] of Object.entries(definition.defs ?? {}))
			scope.children.set(name, collect(child, [...path, 'defs', name], scope))
		return scope
	}
	const root = collect(parsed.definition, [])
	function walkExpression(expression: DecisionExpression, path: SourcePath, ctx: Context): void {
		const { scope, source } = ctx
		if ('input' in expression) {
			const target = [...scope.path, 'inputs', expression.input]
			if (!own(scope.definition.inputs, expression.input))
				addDiagnostic('INPUT_NOT_FOUND', path, 'Input is not declared in this definition')
			else
				addEdge(dataDependency, source, target, path, 'input')
		}
		else if ('binding' in expression) {
			const target = [...scope.path, 'bindings', expression.binding]
			if (!own(scope.definition.bindings, expression.binding)) {
				addDiagnostic('BINDING_NOT_FOUND', path, 'Binding is not declared in this definition')
			}
			else {
				addEdge(dataDependency, source, target, path, 'binding')
				if (bindingDefinitions.has(keyOf(source)))
					bindingEdges.push({ from: source, to: target, path, kind: 'binding' })
			}
		}
		else if ('op' in expression) {
			const target = resolveDecision(scope, expression.decision)
			if (!target) {
				addDiagnostic('DECISION_NOT_FOUND', path, 'Decision is not visible in lexical scope')
			}
			else {
				callTargets.set(expression, target)
				addEdge(decisionDependency, scope.path, target.path, path, 'call')
				addEdge(dataDependency, source, [...target.path, 'output'], path, 'call')
				for (const name of Object.keys(target.definition.inputs)) {
					if (!own(expression.args, name))
						addDiagnostic('ARGUMENT_MISSING', [...path, 'args', name], 'Missing required call argument', [[...target.path, 'inputs', name]])
				}
				for (const name of Object.keys(expression.args)) {
					if (!own(target.definition.inputs, name))
						addDiagnostic('ARGUMENT_UNEXPECTED', [...path, 'args', name], 'Unexpected call argument')
				}
			}
			for (const [name, arg] of Object.entries(expression.args))
				walkExpression(arg, [...path, 'args', name], ctx)
		}
		else if ('record' in expression) {
			for (const [name, field] of Object.entries(expression.record))
				walkExpression(field, [...path, 'record', name], ctx)
		}
		else if ('field' in expression) {
			walkExpression(expression.of, [...path, 'of'], ctx)
		}
		else if ('result' in expression) {
			if (!ctx.assertion)
				addDiagnostic('RESULT_OUTSIDE_ASSERTION', path, 'Result reference is only available in assertion scope')
			else
				addEdge(dataDependency, source, [...scope.path, 'output'], path, 'result')
		}
	}
	function walkPredicate(predicate: DecisionPredicate, path: SourcePath, ctx: Context): void {
		switch (predicate.op) {
			case 'all':
			case 'any':
			case 'not':
				predicate.args.forEach((arg, index) => walkPredicate(arg, [...path, 'args', index], ctx))
				break
			case 'in':
				walkExpression(predicate.args[0], [...path, 'args', 0], ctx)
				predicate.args[1].forEach((arg, index) => walkExpression(arg, [...path, 'args', 1, index], ctx))
				break
			default:
				predicate.args.forEach((arg, index) => walkExpression(arg, [...path, 'args', index], ctx))
		}
	}
	function connectNode(scope: Scope, from: SourcePath, target: string, path: SourcePath, kind: 'entry' | 'branch' | 'fallback'): void {
		if (!own(scope.definition.nodes, target))
			addDiagnostic('NODE_NOT_FOUND', path, 'Node reference is not declared in this definition')
		else
			addEdge(controlFlow, from, [...scope.path, 'nodes', target], path, kind)
	}
	for (const scope of scopes) {
		const { definition, path } = scope
		connectNode(scope, path, definition.entry, [...path, 'entry'], 'entry')
		for (const [name, expression] of Object.entries(definition.bindings ?? {})) {
			const source = [...path, 'bindings', name]
			walkExpression(expression, source, { scope, source, assertion: false })
		}
		for (const [index, predicate] of (definition.constraints ?? []).entries()) {
			const source = [...path, 'constraints', index]
			walkPredicate(predicate, source, { scope, source, assertion: false })
		}
		for (const [name, node] of Object.entries(definition.nodes)) {
			const source = [...path, 'nodes', name]
			const ctx = { scope, source, assertion: false }
			if (node.kind === 'result') {
				walkExpression(node.value, [...source, 'value'], ctx)
				addEdge(dataDependency, [...path, 'output'], source, [...source, 'value'], 'result')
			}
			else {
				node.cases.forEach((branch, index) => {
					walkPredicate(branch.condition, [...source, 'cases', index, 'condition'], ctx)
					connectNode(scope, source, branch.then, [...source, 'cases', index, 'then'], 'branch')
				})
				connectNode(scope, source, node.fallback, [...source, 'fallback'], 'fallback')
			}
		}
		for (const [name, assertion] of Object.entries(definition.assertions ?? {})) {
			const source = [...path, 'assertions', name]
			const ctx = { scope, source, assertion: true }
			if (assertion.when)
				walkPredicate(assertion.when, [...source, 'when'], ctx)
			walkPredicate(assertion.assert, [...source, 'assert'], ctx)
		}
	}
	dependencyOrder(controlFlow.vertices, controlFlow.edges, (edge, cycle) => addDiagnostic('CONTROL_FLOW_CYCLE', edge.path, 'Control-flow graph contains a cycle', cycle))
	dependencyOrder(decisionDependency.vertices, decisionDependency.edges, (edge, cycle) => addDiagnostic('DECISION_CYCLE', edge.path, 'Decision dependency contains a cycle', cycle))
	const bindingOrder = dependencyOrder(bindingVertices, bindingEdges, (edge, cycle) => addDiagnostic('BINDING_CYCLE', edge.path, 'Binding dependency contains a cycle', cycle))

	function compatibleScalar(actual: DecisionScalarDomain, expected: DecisionScalarDomain, path: SourcePath, field?: string): void {
		const context = { path, ...(field === undefined ? {} : { field }), actual, expected }
		if (actual.type === 'number' && expected.type === 'integer') {
			obligations.push({ ...context, kind: 'integrality' })
		}
		else if (actual.type === 'enum' && expected.type === 'enum') {
			if (actual.values.some(value => !expected.values.includes(value)))
				obligations.push({ ...context, kind: 'enum-membership' })
		}
		else if (numeric(actual) && numeric(expected) && (actual.type === 'decimal' || actual.type === 'money' || expected.type === 'decimal' || expected.type === 'money')) {
			const actualLattice = lattice(actual)
			const expectedLattice = lattice(expected)
			if (currency(actual) !== currency(expected))
				addDiagnostic('CURRENCY_MISMATCH', path, 'Values of different currencies are incompatible')
			else if (expectedLattice !== undefined && (actualLattice === undefined || actualLattice > expectedLattice))
				obligations.push({ ...context, kind: expected.type === 'integer' ? 'integrality' : 'lattice' })
		}
		else if (actual.type !== expected.type && !(actual.type === 'integer' && expected.type === 'number')) {
			addDiagnostic('TYPE_INCOMPATIBLE', path, 'Value domain is incompatible with the required domain')
		}
	}
	function compatible(actual: DecisionOutputDomain | undefined, expected: DecisionOutputDomain, path: SourcePath): void {
		if (!actual)
			return
		if (actual.type === 'record' && expected.type === 'record') {
			for (const [name, domain] of Object.entries(expected.fields)) {
				const field = own(actual.fields, name)
				if (!field)
					addDiagnostic('RECORD_FIELD_MISSING', path, `Missing required record field: ${name}`)
				else
					compatibleScalar(field, domain, path, name)
			}
			for (const name of Object.keys(actual.fields)) {
				if (!own(expected.fields, name))
					addDiagnostic('RECORD_FIELD_UNEXPECTED', path, `Unexpected record field: ${name}`)
			}
		}
		else if (actual.type === 'record' || expected.type === 'record') {
			addDiagnostic('TYPE_INCOMPATIBLE', path, 'Scalar and record domains are incompatible')
		}
		else {
			compatibleScalar(actual, expected, path)
		}
	}
	function infer(expression: DecisionExpression, path: SourcePath, ctx: Context): DecisionOutputDomain | undefined {
		let domain: DecisionOutputDomain | undefined
		if ('type' in expression) {
			domain = literalDomain(expression)
		}
		else if ('input' in expression) {
			domain = own(ctx.scope.definition.inputs, expression.input)
		}
		else if ('binding' in expression) {
			domain = ctx.scope.bindingTypes.get(expression.binding)
		}
		else if ('op' in expression) {
			const target = callTargets.get(expression)
			for (const [name, arg] of Object.entries(expression.args)) {
				const argPath = [...path, 'args', name]
				const actual = infer(arg, argPath, ctx)
				const expected = own(target?.definition.inputs, name)
				if (expected)
					compatible(actual, expected, argPath)
			}
			domain = target?.definition.output
		}
		else if ('record' in expression) {
			const fields: Record<string, DecisionScalarDomain> = Object.create(null)
			let complete = true
			for (const [name, field] of Object.entries(expression.record)) {
				const fieldPath = [...path, 'record', name]
				const type = infer(field, fieldPath, ctx)
				if (type?.type === 'record')
					addDiagnostic('RECORD_NESTED', fieldPath, 'Record fields must be scalar')
				if (!type || type.type === 'record')
					complete = false
				else
					fields[name] = type
			}
			if (complete)
				domain = { type: 'record', fields }
		}
		else if ('field' in expression) {
			const base = infer(expression.of, [...path, 'of'], ctx)
			if (base?.type === 'record') {
				domain = own(base.fields, expression.field)
				if (!domain)
					addDiagnostic('FIELD_NOT_FOUND', path, 'Record field does not exist')
			}
			else if (base) {
				addDiagnostic('FIELD_OF_SCALAR', path, 'Field projection requires a record')
			}
		}
		else if (ctx.assertion) {
			domain = ctx.scope.definition.output
		}
		if (domain)
			expressionTypes.set(expression, domain)
		return domain
	}
	function compare(left: DecisionOutputDomain | undefined, right: DecisionOutputDomain | undefined, ordered: boolean, path: SourcePath): void {
		if (!left || !right)
			return
		if (ordered ? !numeric(left) || !numeric(right) : left.type === 'record' || right.type === 'record' || (left.type !== right.type && !(numeric(left) && numeric(right))))
			addDiagnostic('PREDICATE_TYPE_INCOMPATIBLE', path, 'Predicate operand domains are incompatible')
		else if (currency(left) !== currency(right))
			addDiagnostic('CURRENCY_MISMATCH', path, 'Values of different currencies cannot be compared')
	}
	function typePredicate(predicate: DecisionPredicate, path: SourcePath, ctx: Context): void {
		switch (predicate.op) {
			case 'all':
			case 'any':
			case 'not':
				predicate.args.forEach((arg, index) => typePredicate(arg, [...path, 'args', index], ctx))
				break
			case 'in': {
				const left = infer(predicate.args[0], [...path, 'args', 0], ctx)
				if (left?.type === 'record')
					addDiagnostic('PREDICATE_TYPE_INCOMPATIBLE', path, 'Membership requires a scalar subject')
				predicate.args[1].forEach((arg, index) => {
					const argPath = [...path, 'args', 1, index]
					compare(left, infer(arg, argPath, ctx), false, argPath)
				})
				break
			}
			default:
				compare(infer(predicate.args[0], [...path, 'args', 0], ctx), infer(predicate.args[1], [...path, 'args', 1], ctx), predicate.op !== 'eq' && predicate.op !== 'neq', path)
		}
	}
	for (const key of bindingOrder) {
		const binding = bindingDefinitions.get(key)!
		const source = [...binding.scope.path, 'bindings', binding.name]
		const domain = infer(binding.expression, source, { scope: binding.scope, source, assertion: false })
		if (domain)
			binding.scope.bindingTypes.set(binding.name, domain)
	}
	for (const scope of scopes) {
		const { definition, path } = scope
		for (const [index, predicate] of (definition.constraints ?? []).entries()) {
			const source = [...path, 'constraints', index]
			typePredicate(predicate, source, { scope, source, assertion: false })
		}
		for (const [name, node] of Object.entries(definition.nodes)) {
			const source = [...path, 'nodes', name]
			const ctx = { scope, source, assertion: false }
			if (node.kind === 'result')
				compatible(infer(node.value, [...source, 'value'], ctx), definition.output, [...source, 'value'])
			else
				node.cases.forEach((branch, index) => typePredicate(branch.condition, [...source, 'cases', index, 'condition'], ctx))
		}
		for (const [name, assertion] of Object.entries(definition.assertions ?? {})) {
			const source = [...path, 'assertions', name]
			const ctx = { scope, source, assertion: true }
			if (assertion.when)
				typePredicate(assertion.when, [...source, 'when'], ctx)
			typePredicate(assertion.assert, [...source, 'assert'], ctx)
		}
	}
	return { structure: { definition: parsed.definition, root, scopes, callTargets, expressionTypes, graphs: { controlFlow, decisionDependency, dataDependency }, obligations, diagnostics } }
}

export function inspectDecision(input: unknown): DecisionInspectionResult {
	try {
		const result = resolveStructure(input)
		if ('diagnostic' in result)
			return { status: 'invalid', diagnostics: [result.diagnostic] }
		const { diagnostics, graphs, obligations } = result.structure
		return { status: diagnostics.length ? 'invalid' : 'structurally-valid', diagnostics, graphs, obligations }
	}
	catch (error) {
		if (error instanceof InspectionLimit || error instanceof RangeError)
			return { status: 'incomplete', diagnostics: [{ code: 'INSPECTION_LIMIT', severity: 'error', path: [], message: 'Structural inspection exceeded its resource limit' }] }
		throw error
	}
}
