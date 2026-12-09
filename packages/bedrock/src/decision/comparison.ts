import type { ValidatedDecisionDefinition } from './definition'
import type { DecisionEvaluationResult, DecisionInputs, DecisionValue } from './evaluation-types'
import type { LoweredDefinition } from './lowering'
import type { Formula, Term } from './solver-types'
import type { ResolvedStructure } from './structure'
import type { DecisionDiagnostic, DecisionDiagnosticCode, DecisionOutputDomain, DecisionScalarDomain } from './types'
import { equalValues } from '../core/decimal'
import { getStructure } from './definition'
import { evaluateInternal } from './evaluation'
import { EvaluationBudget, EvaluationLimit, finiteInputs } from './finite-inputs'
import { and, lowerDefinition, not } from './lowering'
import { solve } from './solver'
import { Budget, SolverLimit } from './solver-types'

export type DecisionComparisonKind = 'input-removed' | 'input-added' | 'output-changed'
export interface DecisionComparisonWitness {
	inputs: DecisionInputs
	before: DecisionEvaluationResult
	after: DecisionEvaluationResult
}
export type DecisionComparisonCheck = { kind: DecisionComparisonKind } & (
	| { verdict: 'present', witness: DecisionComparisonWitness }
	| { verdict: 'absent' }
	| { verdict: 'unknown', diagnostic: DecisionDiagnostic }
)
export interface DecisionComparisonReport {
	status: 'equivalent' | 'different' | 'unknown' | 'incompatible' | 'invalid'
	/** 只有每個行為問題都判定了才是 true。 */
	complete: boolean
	results: readonly DecisionComparisonCheck[]
	diagnostics: readonly DecisionDiagnostic[]
}

const kinds: readonly DecisionComparisonKind[] = ['input-removed', 'input-added', 'output-changed']
const LIMIT = 'COMPARISON_LIMIT'
const MISMATCH = 'COMPARISON_MISMATCH'
function unknown(kind: DecisionComparisonKind, code: DecisionDiagnosticCode = LIMIT): DecisionComparisonCheck {
	return { kind, verdict: 'unknown', diagnostic: { code, severity: 'error', path: [], message: code === LIMIT ? 'Behavioral comparison exceeded its resource limit' : 'Comparison witness could not be independently replayed', details: { kind } } }
}
function summarize(results: readonly DecisionComparisonCheck[]): DecisionComparisonReport {
	const complete = results.every(item => item.verdict !== 'unknown')
	return {
		status: results.some(item => item.verdict === 'present') ? 'different' : complete ? 'equivalent' : 'unknown',
		complete,
		results,
		diagnostics: results.flatMap(item => 'diagnostic' in item ? [item.diagnostic] : []),
	}
}
function sameScalar(a: DecisionScalarDomain, b: DecisionScalarDomain): boolean {
	if (a.type !== b.type)
		return false
	if (a.type === 'money' && b.type === 'money')
		return a.scale === b.scale && a.currency === b.currency
	if (a.type === 'decimal' && b.type === 'decimal')
		return a.scale === b.scale
	if (a.type !== 'enum' || b.type !== 'enum')
		return true
	const values = new Set(b.values)
	return a.values.length === values.size && a.values.every(value => values.has(value))
}
function sameFields(a: Readonly<Record<string, DecisionScalarDomain>>, b: Readonly<Record<string, DecisionScalarDomain>>): boolean {
	return Object.keys(a).length === Object.keys(b).length && Object.entries(a)
		.every(([name, domain]) => Object.hasOwn(b, name) && sameScalar(domain, b[name]!))
}
function sameOutput(a: DecisionOutputDomain, b: DecisionOutputDomain): boolean {
	if (a.type === 'record' || b.type === 'record')
		return a.type === 'record' && b.type === 'record' && sameFields(a.fields, b.fields)
	return sameScalar(a, b)
}
function incompatible(before: ResolvedStructure, after: ResolvedStructure): DecisionDiagnostic[] {
	const diagnostics: DecisionDiagnostic[] = []
	if (!sameFields(before.definition.inputs, after.definition.inputs))
		diagnostics.push({ code: 'COMPARISON_INPUT_DOMAIN', severity: 'error', path: ['inputs'], message: 'Declared input names and domains must match' })
	if (!sameOutput(before.definition.output, after.definition.output))
		diagnostics.push({ code: 'COMPARISON_OUTPUT_DOMAIN', severity: 'error', path: ['output'], message: 'Declared output fields and domains must match' })
	return diagnostics
}

function sameValue(a: DecisionValue, b: DecisionValue): boolean {
	if (a.type === 'record' || b.type === 'record') {
		return a.type === 'record' && b.type === 'record' && Object.keys(a.fields).length === Object.keys(b.fields).length
			&& Object.entries(a.fields)
				.every(([name, value]) => Object.hasOwn(b.fields, name) && equalValues(value, b.fields[name]!))
	}
	return equalValues(a, b)
}
function rejection(result: DecisionEvaluationResult): boolean {
	if (result.success)
		return false
	const failure = result.diagnostics[0]
	const path = failure?.details?.invocationPath
	return failure?.code === 'INPUT_CONSTRAINT' && Array.isArray(path) && path.length === 0
}
/** undefined 表示成功比較而且相等的觀察，null 表示不受信任的觀察。 */
function difference(before: DecisionEvaluationResult, after: DecisionEvaluationResult): DecisionComparisonKind | undefined | null {
	if ((!before.success && !rejection(before)) || (!after.success && !rejection(after)))
		return null
	if (before.success && !after.success)
		return 'input-removed'
	if (!before.success && after.success)
		return 'input-added'
	if (before.success && after.success && !sameValue(before.output, after.output))
		return 'output-changed'
	return undefined
}

function remapRight(left: LoweredDefinition, right: LoweredDefinition, maxWork?: number) {
	const budget = new Budget(maxWork ?? 100_000)
	const rootIndices = new Map(left.inputNames.map((name, i) => [name, i]))
	const ids = right.inputNames.map(name => rootIndices.get(name)!)
	function term(value: Term): Term {
		if (!('variable' in value))
			return value
		return { variable: value.variable < ids.length ? ids[value.variable]! : left.variables.length + value.variable - ids.length }
	}
	const mapped = new Map<Exclude<Formula, boolean>, Formula>()
	function formula(value: Formula): Formula {
		if (typeof value === 'boolean')
			return value
		const cached = mapped.get(value)
		if (cached !== undefined)
			return cached
		budget.tick()
		let result: Formula
		switch (value.op) {
			case 'and':
			case 'or':
				budget.tick(value.args.length)
				result = { op: value.op, args: value.args.map(formula) }
				break
			case 'not':
				result = { op: 'not', arg: formula(value.arg) }
				break
			case 'integral':
			case 'member':
				result = { ...value, term: term(value.term) }
				break
			default:
				result = { ...value, left: term(value.left), right: term(value.right) }
		}
		mapped.set(value, result)
		return result
	}
	const a = left.body.value
	const b = right.body.value
	const equal: Formula = 'fields' in a && 'fields' in b
		? and(...[...a.fields].map(([key, value]): Formula => ({ op: 'eq', left: value, right: term(b.fields.get(key)!) })))
		: { op: 'eq', left: a as Term, right: term(b as Term) }
	return {
		variables: [...left.variables, ...right.variables.slice(ids.length)],
		formulas: [
			and(left.auxiliary, formula(right.auxiliary), left.contract.yes, formula(right.contract.no)),
			and(left.auxiliary, formula(right.auxiliary), left.contract.no, formula(right.contract.yes)),
			and(left.auxiliary, formula(right.auxiliary), left.contract.yes, formula(right.contract.yes), left.body.defined, formula(right.body.defined), left.outputRelation, formula(right.outputRelation), not(equal)),
		],
	}
}

/** 內部的符號後端；內部預算是測試用的控制，不是公開選項。 */
export function compareSymbolic(before: ResolvedStructure, after: ResolvedStructure, maxSolverWork?: number, maxLowerWork?: number): readonly DecisionComparisonCheck[] {
	try {
		const left = lowerDefinition(before, maxLowerWork)
		const right = lowerDefinition(after, maxLowerWork)
		const { variables, formulas } = remapRight(left, right, maxLowerWork)
		return kinds.map((kind, index): DecisionComparisonCheck => {
			try {
				const result = solve({ variables, formula: formulas[index]! }, maxSolverWork)
				if (result.status === 'unknown')
					return unknown(kind)
				if (result.status === 'unsat')
					return { kind, verdict: 'absent' }
				const inputs = Object.fromEntries(left.inputNames.map((name, i) => [name, result.witness[i]!]))
				const budget = new EvaluationBudget()
				const witness = { inputs, before: evaluateInternal(before, inputs, budget), after: evaluateInternal(after, inputs, budget) }
				return difference(witness.before, witness.after) === kind
					? { kind, verdict: 'present', witness }
					: unknown(kind, MISMATCH)
			}
			catch (error) {
				if (!(error instanceof SolverLimit || error instanceof EvaluationLimit || error instanceof RangeError))
					throw error
				return unknown(kind)
			}
		})
	}
	catch (error) {
		if (!(error instanceof SolverLimit || error instanceof RangeError))
			throw error
		return kinds.map(kind => unknown(kind))
	}
}

/** 精確的有限備援。確認的差異在預算用完時仍然保留。 */
export function compareFinite(before: ResolvedStructure, after: ResolvedStructure, requested: readonly DecisionComparisonKind[] = kinds, budget = new EvaluationBudget(), maxCombinations?: number): readonly DecisionComparisonCheck[] {
	const assignments = finiteInputs(before.definition.inputs, maxCombinations)
	if (!assignments)
		return requested.map(kind => unknown(kind))
	const found = new Map<DecisionComparisonKind, DecisionComparisonWitness>()
	let incomplete: DecisionDiagnosticCode | undefined
	try {
		for (const inputs of assignments) {
			budget.tick()
			const witness = { inputs, before: evaluateInternal(before, inputs, budget), after: evaluateInternal(after, inputs, budget) }
			const kind = difference(witness.before, witness.after)
			if (kind === null) {
				incomplete = MISMATCH
				break
			}
			if (kind && requested.includes(kind) && !found.has(kind))
				found.set(kind, witness)
			if (found.size === requested.length)
				break
		}
	}
	catch (error) {
		if (!(error instanceof EvaluationLimit || error instanceof RangeError))
			throw error
		incomplete = LIMIT
	}
	return requested.map((kind): DecisionComparisonCheck => {
		const witness = found.get(kind)
		return witness ? { kind, verdict: 'present', witness } : incomplete ? unknown(kind, incomplete) : { kind, verdict: 'absent' }
	})
}

/** 比較兩個受信任、不可變的 definition 在語意上的接受集合和輸出。 */
export function compareDecisions(before: ValidatedDecisionDefinition, after: ValidatedDecisionDefinition): DecisionComparisonReport {
	const a = getStructure(before)
	const b = getStructure(after)
	if (!a || !b)
		return { status: 'invalid', complete: false, results: [], diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED', severity: 'error', path: [], message: 'Comparison requires two validated definitions' }] }
	const diagnostics = incompatible(a, b)
	if (diagnostics.length)
		return { status: 'incompatible', complete: false, results: [], diagnostics }
	if (before === after)
		return summarize(kinds.map(kind => ({ kind, verdict: 'absent' })))
	const symbolic = compareSymbolic(a, b)
	const requested = symbolic.filter(item => item.verdict === 'unknown' && item.diagnostic.code === LIMIT)
		.map(item => item.kind)
	if (!requested.length)
		return summarize(symbolic)
	const fallback = new Map(compareFinite(a, b, requested)
		.map(item => [item.kind, item]))
	return summarize(symbolic.map(item => fallback.get(item.kind) ?? item))
}
