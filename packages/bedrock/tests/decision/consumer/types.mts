/* eslint-disable import/no-duplicates -- a separate negative import verifies a removed name */
import type { DecisionAnalysisReport, DecisionComparisonReport, DecisionDefinition, FlattenReport, OptimizationReport, ValidatedDecisionDefinition } from 'bedrock/decision'
import { analyzeDecision, compareDecisions, defineDecision, evaluateDecision, flattenDecision, getDecisionGraph, getDecisionPaths, inspectDecision, optimizeDecision, traceDecision } from 'bedrock/decision'
// @ts-expect-error D311 renamed createDefinition to defineDecision; the old name is not exported
import { createDefinition } from 'bedrock/decision'

const definition = {
	inputs: {},
	output: { type: 'integer' },
	entry: 'end',
	nodes: { end: { kind: 'result', value: { type: 'integer', value: '1' } } },
} satisfies DecisionDefinition
const checked = defineDecision(definition)
if (checked.valid) {
	const handle: ValidatedDecisionDefinition = checked.data
	// @ts-expect-error A verified snapshot cannot be mutated.
	handle.definition.entry = 'other'
	// @ts-expect-error Nested snapshot nodes are readonly.
	handle.definition.nodes.end!.kind = 'branch'
	evaluateDecision(handle, {})
	traceDecision(handle, {})
	getDecisionGraph(handle, 'control-flow')
	getDecisionPaths(handle, { maxPaths: 1 })
	const report: DecisionAnalysisReport = analyzeDecision(handle, { kind: 'reachability', targets: [{ path: ['nodes', 'end'], invocationPath: [] }] })
	void report
	const comparison: DecisionComparisonReport = compareDecisions(handle, handle)
	void comparison
	const flat: FlattenReport = flattenDecision(handle)
	if (flat.status === 'complete')
		evaluateDecision(flat.data, {})
	const optimized: OptimizationReport = optimizeDecision(handle)
	if (optimized.status === 'complete')
		evaluateDecision(optimized.data, {})
}
// @ts-expect-error Raw definitions must not execute.
evaluateDecision(definition, {})
// @ts-expect-error Structural inspection does not grant execution.
traceDecision(inspectDecision(definition), {})
// @ts-expect-error Creating a structurally identical handle is forbidden.
const forged: ValidatedDecisionDefinition = { definition }
void forged
void createDefinition
// @ts-expect-error Only documented projections are accepted.
getDecisionGraph(checked.valid ? checked.data : forged, 'other')
// @ts-expect-error Only documented query kinds are accepted.
analyzeDecision(forged, { kind: 'other', targets: [] })
// @ts-expect-error Raw definitions must not be compared as trusted definitions.
compareDecisions(definition, forged)
// @ts-expect-error Raw definitions cannot be flattened.
flattenDecision(definition)
// @ts-expect-error Raw definitions cannot be optimized.
optimizeDecision(definition)
