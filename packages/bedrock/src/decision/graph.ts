import type { ValidatedDecisionDefinition } from './definition'
import type { DecisionGraphEdge, DecisionGraphProjection, DecisionGraphVertex } from './inspection-types'
import type { DecisionDiagnostic, DecisionDiagnosticCode, DecisionExpression, SourcePath } from './types'
import { getStructure } from './definition'

export interface DecisionGraph { vertices: readonly DecisionGraphVertex[], edges: readonly DecisionGraphEdge[] }
export type DecisionGraphResult = { success: true, graph: DecisionGraph } | { success: false, diagnostics: readonly DecisionDiagnostic[] }
export type EffectiveCondition
	= | { kind: 'always' }
		| { kind: 'predicate', path: SourcePath }
		| { kind: 'not', operand: number }
		| { kind: 'all', operands: readonly number[] }
export interface StructuralPath {
	nodes: readonly SourcePath[]
	edges: readonly SourcePath[]
	condition: number
	terminal: SourcePath
	result: DecisionExpression
}
export interface DecisionPathsReport {
	status: 'complete' | 'incomplete' | 'invalid'
	scope: SourcePath
	/** 條件使用這個陣列的索引，範圍是宣告的位置。 */
	conditions: readonly EffectiveCondition[]
	paths: readonly StructuralPath[]
	diagnostics: readonly DecisionDiagnostic[]
}
export interface DecisionPathsOptions {
	scope?: SourcePath
	maxPaths?: number
}
export const pathKey = (path: SourcePath): string => JSON.stringify(path)
export function queryDiagnostic(code: DecisionDiagnosticCode, message: string, path: SourcePath = []): DecisionDiagnostic {
	return { code, message, severity: 'error', path }
}
export function validPath(path: unknown): path is SourcePath {
	if (!Array.isArray(path))
		return false
	for (let index = 0; index < path.length; index++) {
		if (!Object.hasOwn(path, index))
			return false
		const part = path[index]
		if (typeof part !== 'string' && !(Number.isSafeInteger(part) && part >= 0))
			return false
	}
	return true
}
export function getDecisionGraph(definition: ValidatedDecisionDefinition, projection: DecisionGraphProjection): DecisionGraphResult {
	const structure = getStructure(definition)
	if (!structure)
		return { success: false, diagnostics: [queryDiagnostic('DEFINITION_NOT_VALIDATED', 'Graph inspection requires a validated definition')] }
	const graph = projection === 'control-flow' ? structure.graphs.controlFlow : projection === 'decision-dependency' ? structure.graphs.decisionDependency : projection === 'data-dependency' ? structure.graphs.dataDependency : undefined
	if (!graph)
		return { success: false, diagnostics: [queryDiagnostic('QUERY_INVALID', 'Unknown graph projection')] }
	return { success: true, graph: structuredClone(graph) }
}

export function getDecisionPaths(definition: ValidatedDecisionDefinition, options: DecisionPathsOptions = {}): DecisionPathsReport {
	const structure = getStructure(definition)
	const conditions: EffectiveCondition[] = []
	const paths: StructuralPath[] = []
	const invalid = (code: DecisionDiagnosticCode, message: string): DecisionPathsReport => ({ status: 'invalid', scope: [], conditions, paths, diagnostics: [queryDiagnostic(code, message)] })
	if (!structure)
		return invalid('DEFINITION_NOT_VALIDATED', 'Path inspection requires a validated definition')
	if (typeof options !== 'object' || options === null || Array.isArray(options))
		return invalid('QUERY_INVALID', 'Invalid path options')
	const scopePath = options.scope === undefined ? [] : options.scope
	const maxPaths = options.maxPaths === undefined ? 1000 : options.maxPaths
	if (!validPath(scopePath) || !Number.isSafeInteger(maxPaths) || maxPaths < 0)
		return invalid('QUERY_INVALID', 'Invalid scope or path limit')
	const scope = structure.scopes.find(scope => pathKey(scope.path) === pathKey(scopePath))
	if (!scope)
		return invalid('QUERY_INVALID', 'Unknown declaration scope')
	const { definition: source, path } = scope
	const nodePath = (name: string): SourcePath => [...path, 'nodes', name]
	const add = (condition: EffectiveCondition): number => conditions.push(condition) - 1
	const always = add({ kind: 'always' })
	const all = (a: number, b: number): number => a === always ? b : b === always ? a : add({ kind: 'all', operands: [a, b] })
	interface Edge { to: string, path: SourcePath, condition: number }
	const edges = new Map<string, Edge[]>()
	for (const [name, node] of Object.entries(source.nodes)) {
		if (node.kind !== 'branch')
			continue
		const list: Edge[] = []
		let remaining = always
		for (const [index, branch] of node.cases.entries()) {
			const predicate = add({ kind: 'predicate', path: [...nodePath(name), 'cases', index, 'condition'] })
			list.push({ to: branch.then, path: [...nodePath(name), 'cases', index, 'then'], condition: all(remaining, predicate) })
			remaining = all(remaining, add({ kind: 'not', operand: predicate }))
		}
		list.push({ to: node.fallback, path: [...nodePath(name), 'fallback'], condition: remaining })
		edges.set(name, list)
	}
	const stack = [{ name: source.entry, index: 0, condition: always, edge: [...path, 'entry'] as SourcePath }]
	let work = 0
	let incomplete = false
	while (stack.length) {
		if (++work > 100_000) {
			incomplete = true
			break
		}
		const frame = stack.at(-1)!
		const node = source.nodes[frame.name]!
		if (node.kind === 'result') {
			if (paths.length >= maxPaths) {
				incomplete = true
				break
			}
			work += stack.length
			paths.push({ nodes: stack.map(item => nodePath(item.name)), edges: stack.map(item => item.edge), condition: frame.condition, terminal: nodePath(frame.name), result: node.value })
			stack.pop()
			continue
		}
		const next = edges.get(frame.name)![frame.index++]
		if (!next)
			stack.pop()
		else
			stack.push({ name: next.to, index: 0, condition: all(frame.condition, next.condition), edge: next.path })
	}
	return { status: incomplete ? 'incomplete' : 'complete', scope: [...path], conditions, paths, diagnostics: incomplete ? [queryDiagnostic('PATH_LIMIT', 'Structural path enumeration exceeded its resource limit', path)] : [] }
}
