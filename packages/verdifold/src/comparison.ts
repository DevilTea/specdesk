import type { ValidatedDefinition } from './definition'
import type { EvaluationResult, RuntimeInputs, RuntimeValue } from './evaluation-types'
import type { LoweredDefinition } from './lowering'
import type { Formula, Term } from './solver-types'
import type { ResolvedStructure } from './structure'
import type { Diagnostic, OutputDomain, ScalarDomain } from './types'
import { getStructure } from './definition'
import { evaluateInternal } from './evaluation'
import { EvaluationBudget, EvaluationLimit, finiteInputs } from './finite-inputs'
import { and, lowerDefinition, not } from './lowering'
import { solve } from './solver'
import { Budget, SolverLimit } from './solver-types'
import { equalValues } from './values'

export type ComparisonKind = 'input-removed' | 'input-added' | 'output-changed'
export interface ComparisonWitness {
	inputs: RuntimeInputs
	before: EvaluationResult
	after: EvaluationResult
}
export type ComparisonCheck = { kind: ComparisonKind } & (
	| { verdict: 'present', witness: ComparisonWitness }
	| { verdict: 'absent' }
	| { verdict: 'unknown', diagnostic: Diagnostic }
)
export interface ComparisonReport {
	status: 'equivalent' | 'different' | 'unknown' | 'incompatible' | 'invalid'
	/** True only when every behavioral question was decided. */
	complete: boolean
	results: readonly ComparisonCheck[]
	diagnostics: readonly Diagnostic[]
}

const kinds: readonly ComparisonKind[] = ['input-removed', 'input-added', 'output-changed']
const LIMIT = 'COMPARISON_LIMIT'
const MISMATCH = 'COMPARISON_MISMATCH'
function unknown(kind: ComparisonKind, code = LIMIT): ComparisonCheck {
	return { kind, verdict: 'unknown', diagnostic: { code, severity: 'error', path: [], message: code === LIMIT ? 'Behavioral comparison exceeded its resource limit' : 'Comparison witness could not be independently replayed', details: { kind } } }
}
function summarize(results: readonly ComparisonCheck[]): ComparisonReport {
	const complete = results.every(item => item.verdict !== 'unknown')
	return {
		status: results.some(item => item.verdict === 'present') ? 'different' : complete ? 'equivalent' : 'unknown',
		complete,
		results,
		diagnostics: results.flatMap(item => 'diagnostic' in item ? [item.diagnostic] : []),
	}
}
function sameScalar(a: ScalarDomain, b: ScalarDomain): boolean {
	if (a.type !== b.type)
		return false
	if (a.type !== 'enum' || b.type !== 'enum')
		return true
	const values = new Set(b.values)
	return a.values.length === values.size && a.values.every(value => values.has(value))
}
function sameFields(a: Readonly<Record<string, ScalarDomain>>, b: Readonly<Record<string, ScalarDomain>>): boolean {
	return Object.keys(a).length === Object.keys(b).length && Object.entries(a)
		.every(([name, domain]) => Object.hasOwn(b, name) && sameScalar(domain, b[name]!))
}
function sameOutput(a: OutputDomain, b: OutputDomain): boolean {
	if (a.type === 'record' || b.type === 'record')
		return a.type === 'record' && b.type === 'record' && sameFields(a.fields, b.fields)
	return sameScalar(a, b)
}
function incompatible(before: ResolvedStructure, after: ResolvedStructure): Diagnostic[] {
	const diagnostics: Diagnostic[] = []
	if (!sameFields(before.definition.inputs, after.definition.inputs))
		diagnostics.push({ code: 'COMPARISON_INPUT_DOMAIN', severity: 'error', path: ['inputs'], message: 'Declared input names and domains must match' })
	if (!sameOutput(before.definition.output, after.definition.output))
		diagnostics.push({ code: 'COMPARISON_OUTPUT_DOMAIN', severity: 'error', path: ['output'], message: 'Declared output fields and domains must match' })
	return diagnostics
}

function sameValue(a: RuntimeValue, b: RuntimeValue): boolean {
	if (a.type === 'record' || b.type === 'record') {
		return a.type === 'record' && b.type === 'record' && Object.keys(a.fields).length === Object.keys(b.fields).length
			&& Object.entries(a.fields)
				.every(([name, value]) => Object.hasOwn(b.fields, name) && equalValues(value, b.fields[name]!))
	}
	return equalValues(a, b)
}
function rejection(result: EvaluationResult): boolean {
	if (result.success)
		return false
	const failure = result.diagnostics[0]
	const path = failure?.details?.invocationPath
	return failure?.code === 'INPUT_CONSTRAINT' && Array.isArray(path) && path.length === 0
}
/** undefined denotes a successfully compared equal observation, null an untrusted observation. */
function difference(before: EvaluationResult, after: EvaluationResult): ComparisonKind | undefined | null {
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

/** Internal symbolic backend; internal budgets are test controls, not public options. */
export function compareSymbolic(before: ResolvedStructure, after: ResolvedStructure, maxSolverWork?: number, maxLowerWork?: number): readonly ComparisonCheck[] {
	try {
		const left = lowerDefinition(before, maxLowerWork)
		const right = lowerDefinition(after, maxLowerWork)
		const { variables, formulas } = remapRight(left, right, maxLowerWork)
		return kinds.map((kind, index): ComparisonCheck => {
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

/** Exact finite fallback. A confirmed difference survives budget exhaustion. */
export function compareFinite(before: ResolvedStructure, after: ResolvedStructure, requested: readonly ComparisonKind[] = kinds, budget = new EvaluationBudget(), maxCombinations?: number): readonly ComparisonCheck[] {
	const assignments = finiteInputs(before.definition.inputs, maxCombinations)
	if (!assignments)
		return requested.map(kind => unknown(kind))
	const found = new Map<ComparisonKind, ComparisonWitness>()
	let incomplete: string | undefined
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
	return requested.map((kind): ComparisonCheck => {
		const witness = found.get(kind)
		return witness ? { kind, verdict: 'present', witness } : incomplete ? unknown(kind, incomplete) : { kind, verdict: 'absent' }
	})
}

/** Compare semantic acceptance and outputs of two trusted immutable definitions. */
export function compareDefinitions(before: ValidatedDefinition, after: ValidatedDefinition): ComparisonReport {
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
