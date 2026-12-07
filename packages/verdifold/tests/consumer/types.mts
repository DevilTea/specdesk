import type { AnalysisReport, ComparisonReport, Definition, FlattenReport, OptimizationReport, ValidatedDefinition } from '@deviltea/verdifold'
import { analyze, compareDefinitions, createDefinition, evaluate, flattenDefinition, getGraph, getPaths, inspectDefinition, optimizeDefinition, trace } from '@deviltea/verdifold'

const definition = {
	inputs: {},
	output: { type: 'integer' },
	entry: 'end',
	nodes: { end: { kind: 'result', value: { type: 'integer', value: '1' } } },
} satisfies Definition
const checked = createDefinition(definition)
if (checked.valid) {
	const handle: ValidatedDefinition = checked.data
	// @ts-expect-error A verified snapshot cannot be mutated.
	handle.definition.entry = 'other'
	// @ts-expect-error Nested snapshot nodes are readonly.
	handle.definition.nodes.end!.kind = 'branch'
	evaluate(handle, {})
	trace(handle, {})
	getGraph(handle, 'control-flow')
	getPaths(handle, { maxPaths: 1 })
	const report: AnalysisReport = analyze(handle, { kind: 'reachability', targets: [{ path: ['nodes', 'end'], invocationPath: [] }] })
	void report
	const comparison: ComparisonReport = compareDefinitions(handle, handle)
	void comparison
	const flat: FlattenReport = flattenDefinition(handle)
	if (flat.status === 'complete')
		evaluate(flat.data, {})
	const optimized: OptimizationReport = optimizeDefinition(handle)
	if (optimized.status === 'complete')
		evaluate(optimized.data, {})
}
// @ts-expect-error Raw definitions must not execute.
evaluate(definition, {})
// @ts-expect-error Structural inspection does not grant execution.
trace(inspectDefinition(definition), {})
// @ts-expect-error Creating a structurally identical handle is forbidden.
const forged: ValidatedDefinition = { definition }
void forged
// @ts-expect-error Only documented projections are accepted.
getGraph(checked.valid ? checked.data : forged, 'other')
// @ts-expect-error Only documented query kinds are accepted.
analyze(forged, { kind: 'other', targets: [] })
// @ts-expect-error Raw definitions must not be compared as trusted definitions.
compareDefinitions(definition, forged)
// @ts-expect-error Raw definitions cannot be flattened.
flattenDefinition(definition)
// @ts-expect-error Raw definitions cannot be optimized.
optimizeDefinition(definition)
