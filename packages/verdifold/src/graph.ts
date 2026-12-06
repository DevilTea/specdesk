import type { ValidatedDefinition } from './definition'
import type { GraphEdge, GraphProjection, GraphVertex } from './inspection-types'
import type { Diagnostic, Expression, SourcePath } from './types'
import { getStructure } from './definition'

export interface Graph { vertices: readonly GraphVertex[], edges: readonly GraphEdge[] }
export type GraphResult = { success: true, graph: Graph } | { success: false, diagnostics: readonly Diagnostic[] }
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
	result: Expression
}
export interface PathsReport {
	status: 'complete' | 'incomplete' | 'invalid'
	scope: SourcePath
	/** Conditions use indices into this array, with declaration-site scope. */
	conditions: readonly EffectiveCondition[]
	paths: readonly StructuralPath[]
	diagnostics: readonly Diagnostic[]
}
export interface PathsOptions {
	scope?: SourcePath
	maxPaths?: number
}
export const pathKey = (path: SourcePath): string => JSON.stringify(path)
export function queryDiagnostic(code: string, message: string, path: SourcePath = []): Diagnostic {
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
export function getGraph(definition: ValidatedDefinition, projection: GraphProjection): GraphResult {
	const structure = getStructure(definition)
	if (!structure)
		return { success: false, diagnostics: [queryDiagnostic('DEFINITION_NOT_VALIDATED', 'Graph inspection requires a validated definition')] }
	const graph = projection === 'control-flow' ? structure.graphs.controlFlow : projection === 'decision-dependency' ? structure.graphs.decisionDependency : projection === 'data-dependency' ? structure.graphs.dataDependency : undefined
	if (!graph)
		return { success: false, diagnostics: [queryDiagnostic('QUERY_INVALID', 'Unknown graph projection')] }
	return { success: true, graph: structuredClone(graph) }
}

export function getPaths(definition: ValidatedDefinition, options: PathsOptions = {}): PathsReport {
	const structure = getStructure(definition)
	const conditions: EffectiveCondition[] = []
	const paths: StructuralPath[] = []
	const invalid = (code: string, message: string): PathsReport => ({ status: 'invalid', scope: [], conditions, paths, diagnostics: [queryDiagnostic(code, message)] })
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
