import type { ValidatedDecisionDefinition } from './definition'
import type { DecisionAnalysisTarget, DecisionInputs, DecisionValue } from './evaluation-types'
import type { LoweredDefinition } from './lowering'
import type { Formula } from './solver-types'
import type { ResolvedStructure } from './structure'
import type { DecisionAssertion, DecisionDiagnostic, DecisionExpression, SourcePath } from './types'
import { getStructure } from './definition'
import { replayAssertion, replayCounterfactual, traceInternal } from './evaluation'
import { EvaluationBudget, EvaluationLimit, finiteInputs } from './finite-inputs'
import { pathKey, queryDiagnostic, validPath } from './graph'
import { and, lowerDefinition, targetKey } from './lowering'
import { solve } from './solver'
import { SolverLimit } from './solver-types'

export interface DecisionAnalysisQuery { kind: 'reachability' | 'shadowing' | 'assertion', targets: readonly DecisionAnalysisTarget[] }
export interface DecisionEvidence {
	inputs: DecisionInputs
	output: DecisionValue
	terminal: DecisionAnalysisTarget
}
interface Inconclusive { verdict: 'unknown' | 'query-error', diagnostic: DecisionDiagnostic }
export type DecisionAnalysisItem = { target: DecisionAnalysisTarget } & (
	| ({ kind: 'reachability' } & (
		| { verdict: 'reachable', witness: DecisionEvidence }
		| { verdict: 'unreachable' }
		| Inconclusive
	))
	| ({ kind: 'shadowing' } & (
		| { verdict: 'shadowed', witness: DecisionEvidence }
		| { verdict: 'not-shadowed' }
		| Inconclusive
	))
	| ({ kind: 'assertion' } & (
		| { verdict: 'satisfied' | 'violated', vacuous: boolean | 'unknown', witness?: DecisionEvidence, counterexample?: DecisionEvidence }
		| { verdict: 'invalid', vacuous: boolean | 'unknown', witness: DecisionEvidence, diagnostic: DecisionDiagnostic }
		| (Inconclusive & { vacuous: boolean | 'unknown' })
	))
)
export interface DecisionAnalysisReport {
	status: 'complete' | 'incomplete' | 'invalid'
	results: readonly DecisionAnalysisItem[]
	diagnostics: readonly DecisionDiagnostic[]
}
const ANALYSIS_LIMIT_MESSAGE = 'Analysis exceeded its resource limit'
type Scope = ResolvedStructure['root']
function read(root: unknown, path: SourcePath): unknown {
	let current = root
	for (const part of path) {
		if (typeof current !== 'object' || current === null || (Array.isArray(current) ? typeof part !== 'number' : typeof part !== 'string') || !Object.hasOwn(current, part))
			return undefined
		current = (current as Record<string | number, unknown>)[part]
	}
	return current
}
function relative(scope: Scope, path: SourcePath): SourcePath | undefined {
	return pathKey(path.slice(0, scope.path.length)) === pathKey(scope.path) ? path.slice(scope.path.length) : undefined
}
function occurrence(structure: ResolvedStructure, target: DecisionAnalysisTarget): Scope | undefined {
	if (!target || !validPath(target.path) || !Array.isArray(target.invocationPath))
		return undefined
	let scope = structure.root
	for (let index = 0; index < target.invocationPath.length; index++) {
		const call = target.invocationPath[index]
		if (!Object.hasOwn(target.invocationPath, index) || !validPath(call))
			return undefined
		const local = relative(scope, call)
		if (!local || !['nodes', 'bindings', 'constraints'].includes(local[0] as string))
			return undefined
		const expr = read(scope.definition, local) as DecisionExpression
		const next = structure.callTargets.get(expr)
		if (!next)
			return undefined
		scope = next
	}
	return scope
}
function selector(structure: ResolvedStructure, kind: DecisionAnalysisQuery['kind'], target: DecisionAnalysisTarget): Scope | undefined {
	const scope = occurrence(structure, target)
	if (!scope)
		return undefined
	const local = relative(scope, target.path)
	if (!local)
		return undefined
	const [head, name, cases, index, tail] = local
	const value = read(scope.definition, local)
	if (value === undefined)
		return undefined
	const branch = head === 'nodes' && cases === 'cases' && typeof index === 'number' && tail === 'then' && local.length === 5
	if (kind === 'shadowing')
		return branch ? scope : undefined
	if (kind === 'assertion')
		return head === 'assertions' && typeof name === 'string' && local.length === 2 ? scope : undefined
	if (!local.length || branch || (head === 'nodes' && (local.length === 2 || (local.length === 3 && cases === 'fallback'))) || (head === 'bindings' && local.length === 2))
		return scope
	// 只包含宣告裡一般執行部分的 predicate 物件。
	if ((head === 'constraints' || head === 'nodes') && typeof value === 'object' && value && 'op' in value && ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'all', 'any', 'not'].includes(String(value.op)))
		return scope
	return undefined
}

function matchesEvent(target: DecisionAnalysisTarget, event: import('./evaluation-types').DecisionTraceEvent): boolean {
	const path = event.kind === 'binding-evaluated' || event.kind === 'binding-reused' ? event.binding : event.path
	return targetKey({ path, invocationPath: event.invocationPath }) === targetKey(target)
}
type Finding = { status: 'sat', inputs: DecisionInputs } | { status: 'unsat' } | { status: 'unknown' }
function find(lowered: LoweredDefinition, formula: Formula, maxWork?: number, output = false): Finding {
	if (formula === false)
		return { status: 'unsat' }
	const result = solve({
		variables: lowered.variables,
		formula: and(formula, lowered.contract.yes, lowered.auxiliary, output ? lowered.outputRelation : true),
	}, maxWork)
	return result.status === 'sat'
		? { status: 'sat', inputs: Object.fromEntries(lowered.inputNames.map((name, index) => [name, result.witness[index]!])) }
		: result
}
function evidence(inputs: DecisionInputs, result: import('./evaluation-types').DecisionEvaluationResult): DecisionEvidence | undefined {
	return result.success ? { inputs, output: result.output, terminal: result.terminal } : undefined
}
/** work 預算是內部的；公開的呼叫端會收到明確的 incomplete 結果。 */
export function analyzeInternal(definition: ValidatedDecisionDefinition, query: DecisionAnalysisQuery, maxSolverWork?: number, maxLowerWork?: number): DecisionAnalysisReport {
	const structure = getStructure(definition)
	if (!structure)
		return { status: 'invalid', results: [], diagnostics: [queryDiagnostic('DEFINITION_NOT_VALIDATED', 'Analysis requires a validated definition')] }
	if (!query || !['reachability', 'shadowing', 'assertion'].includes(query.kind) || !Array.isArray(query.targets))
		return { status: 'invalid', results: [], diagnostics: [queryDiagnostic('QUERY_INVALID', 'Invalid analysis query')] }
	const results: DecisionAnalysisItem[] = []
	let common: LoweredDefinition | undefined
	for (const target of query.targets) {
		const kind = query.kind
		const pending = (verdict: 'unknown' | 'query-error', diagnostic: DecisionDiagnostic, vacuous: boolean | 'unknown' = 'unknown'): DecisionAnalysisItem => kind === 'assertion'
			? { target, kind, verdict, diagnostic, vacuous }
			: { target, kind, verdict, diagnostic }
		const scope = selector(structure, kind, target)
		if (!scope) {
			results.push(pending('query-error', queryDiagnostic('QUERY_INVALID', 'Invalid analysis target')))
			continue
		}
		const unknown = (message = ANALYSIS_LIMIT_MESSAGE, vacuous: boolean | 'unknown' = 'unknown'): DecisionAnalysisItem => pending('unknown', queryDiagnostic('ANALYSIS_INCOMPLETE', message, target.path), vacuous)
		try {
			if (kind === 'reachability' || kind === 'shadowing') {
				const lowered = kind === 'reachability'
					? (common ??= lowerDefinition(structure, maxLowerWork, { observe: true }))
					: lowerDefinition(structure, maxLowerWork, { observe: true, shadow: target })
				const selected = find(lowered, lowered.reach.get(targetKey(target)) ?? false, maxSolverWork)
				if (selected.status === 'unknown') {
					results.push(unknown())
					continue
				}
				if (selected.status === 'sat') {
					const replay = traceInternal(structure, selected.inputs, 100_000)
					const witness = evidence(selected.inputs, replay.result)
					if (!witness || !replay.events.some(event => matchesEvent(target, event))) {
						results.push(unknown('Reachability witness could not be replayed'))
						continue
					}
					results.push(kind === 'reachability' ? { target, kind, verdict: 'reachable', witness } : { target, kind, verdict: 'not-shadowed' })
					continue
				}
				if (kind === 'reachability') {
					results.push({ target, kind, verdict: 'unreachable' })
					continue
				}
				const possible = find(lowered, lowered.shadow, maxSolverWork)
				if (possible.status === 'unknown') {
					results.push(unknown())
					continue
				}
				if (possible.status === 'unsat') {
					results.push({ target, kind, verdict: 'not-shadowed' })
					continue
				}
				const replay = replayCounterfactual(structure, possible.inputs, target)
				const witness = evidence(possible.inputs, replay.result)
				results.push(witness && replay.matches === true ? { target, kind, verdict: 'shadowed', witness } : unknown('Shadowing witness could not be replayed'))
				continue
			}
			const lowered = lowerDefinition(structure, maxLowerWork, { assertion: target })
			const assertion = lowered.assertion ?? { applicable: false, satisfied: false, violated: false, invalid: false }
			const source = scope.definition.assertions![target.path.at(-1) as string] as DecisionAssertion
			const applicable = find(lowered, assertion.applicable, maxSolverWork, true)
			const invalid = find(lowered, assertion.invalid, maxSolverWork, true)
			let vacuous: boolean | 'unknown' = applicable.status === 'unsat' && invalid.status === 'unsat' ? true : 'unknown'
			if (applicable.status === 'sat') {
				const replay = replayAssertion(structure, applicable.inputs, target)
				if (replay.result.success && replay.assertion && (replay.assertion.status === 'satisfied' || replay.assertion.status === 'violated' || (replay.assertion.status === 'invalid' && replay.assertion.applicable === true)))
					vacuous = false
			}
			if (invalid.status === 'sat') {
				const replay = replayAssertion(structure, invalid.inputs, target)
				const witness = evidence(invalid.inputs, replay.result)
				results.push(witness && replay.assertion?.status === 'invalid'
					? { target, kind, verdict: 'invalid', vacuous, witness, diagnostic: replay.assertion.diagnostic }
					: unknown('Assertion fault witness could not be replayed', vacuous))
				continue
			}
			if (invalid.status === 'unknown') {
				results.push(unknown(undefined, vacuous))
				continue
			}
			const universal = source.kind === 'forall'
			const finding = find(lowered, universal ? assertion.violated : assertion.satisfied, maxSolverWork, true)
			if (finding.status === 'unknown') {
				results.push(unknown(undefined, vacuous))
				continue
			}
			if (finding.status === 'unsat') {
				results.push({ target, kind, verdict: universal ? 'satisfied' : 'violated', vacuous })
				continue
			}
			const replay = replayAssertion(structure, finding.inputs, target)
			const witness = evidence(finding.inputs, replay.result)
			const verdict = universal ? 'violated' : 'satisfied'
			results.push(witness && replay.assertion?.status === verdict
				? { target, kind, verdict, vacuous: false, ...(universal ? { counterexample: witness } : { witness }) }
				: unknown('Assertion witness could not be replayed', vacuous))
		}
		catch (error) {
			if (!(error instanceof SolverLimit || error instanceof RangeError))
				throw error
			results.push(unknown())
		}
	}
	return summarize(results)
}
function summarize(results: readonly DecisionAnalysisItem[]): DecisionAnalysisReport {
	const diagnostics = results.flatMap(item => 'diagnostic' in item ? [item.diagnostic] : [])
	return { status: results.some(item => item.verdict === 'query-error') ? 'invalid' : results.some(item => item.verdict === 'unknown' || ('vacuous' in item && item.vacuous === 'unknown' && item.verdict !== 'invalid')) ? 'incomplete' : 'complete', results, diagnostics }
}

/** 獨立、有界的窮舉分析。undefined 表示證明沒辦法完成。 */
export function analyzeFiniteTarget(structure: ResolvedStructure, kind: DecisionAnalysisQuery['kind'], target: DecisionAnalysisTarget, budget = new EvaluationBudget(), maxCombinations?: number): DecisionAnalysisItem | undefined {
	const scope = selector(structure, kind, target)
	const assignments = finiteInputs(structure.definition.inputs, maxCombinations)
	if (!scope || !assignments)
		return undefined
	let matched: DecisionEvidence | undefined
	let invalid: { witness: DecisionEvidence, diagnostic: DecisionDiagnostic } | undefined
	let applicable = false
	const universal = kind === 'assertion' && scope.definition.assertions![target.path.at(-1) as string]!.kind === 'forall'
	try {
		for (const inputs of assignments) {
			budget.tick()
			const replay = kind === 'assertion' ? replayAssertion(structure, inputs, target, budget) : undefined
			const traced = kind === 'assertion' ? undefined : traceInternal(structure, inputs, 100_000, budget)
			const result = replay?.result ?? traced!.result
			if (!result.success) {
				const failure = result.diagnostics[0]
				const invocation = failure?.details?.invocationPath
				if (failure?.code === 'INPUT_CONSTRAINT' && Array.isArray(invocation) && invocation.length === 0)
					continue
				return undefined
			}
			const witness = evidence(inputs, result)!
			if (kind === 'assertion') {
				const assertion = replay?.assertion
				if (!assertion || assertion.status === 'not-applicable')
					continue
				if (assertion.status === 'invalid') {
					invalid ??= { witness, diagnostic: assertion.diagnostic }
					applicable ||= assertion.applicable === true
				}
				else {
					applicable = true
					if (assertion.status === (universal ? 'violated' : 'satisfied'))
						matched ??= witness
				}
				// 錯誤優先於證明和反例。
				if (invalid && applicable)
					return { target, kind, verdict: 'invalid', vacuous: false, ...invalid }
			}
			else {
				if (traced!.events.some(event => matchesEvent(target, event))) {
					return kind === 'reachability'
						? { target, kind, verdict: 'reachable', witness }
						: { target, kind, verdict: 'not-shadowed' }
				}
				if (traced!.status !== 'complete')
					return undefined
				if (kind === 'shadowing' && !matched) {
					const possible = replayCounterfactual(structure, inputs, target, budget)
					if (!possible.result.success)
						return undefined
					if (possible.matches === true)
						matched = witness
				}
			}
		}
	}
	catch (error) {
		if (!(error instanceof EvaluationLimit || error instanceof RangeError))
			throw error
		return undefined
	}
	if (kind === 'reachability')
		return { target, kind, verdict: 'unreachable' }
	if (kind === 'shadowing')
		return matched ? { target, kind, verdict: 'shadowed', witness: matched } : { target, kind, verdict: 'not-shadowed' }
	if (invalid)
		return { target, kind, verdict: 'invalid', vacuous: applicable ? false : 'unknown', ...invalid }
	if (matched) {
		return universal
			? { target, kind, verdict: 'violated', vacuous: false, counterexample: matched }
			: { target, kind, verdict: 'satisfied', vacuous: false, witness: matched }
	}
	return { target, kind, verdict: universal ? 'satisfied' : 'violated', vacuous: !applicable }
}

export function analyzeDecision(definition: ValidatedDecisionDefinition, query: DecisionAnalysisQuery): DecisionAnalysisReport {
	const report = analyzeInternal(definition, query)
	const structure = getStructure(definition)
	if (!structure || !report.results.some(item => item.verdict === 'unknown' && item.diagnostic.message === ANALYSIS_LIMIT_MESSAGE))
		return report
	const budget = new EvaluationBudget()
	const results = report.results.map(item =>
		item.verdict === 'unknown' && item.diagnostic.message === ANALYSIS_LIMIT_MESSAGE
			? analyzeFiniteTarget(structure, item.kind, item.target, budget) ?? item
			: item,
	)
	return summarize(results)
}
