import type { DeepReadonly } from '../core/types'
import type { DecisionEvaluationResult, DecisionTraceResult } from './evaluation-types'
import type { ResolvedStructure } from './structure'
import type { DecisionDefinition, DecisionDiagnostic, DecisionDiagnosticCode } from './types'
import { evaluateInternal, traceInternal } from './evaluation'
import { EvaluationBudget, EvaluationLimit, finiteInputs } from './finite-inputs'
import { and, lowerDefinition, not, or } from './lowering'
import { InspectionLimit } from './shape'
import { solve } from './solver'
import { SolverLimit } from './solver-types'
import { resolveStructure } from './structure'

declare const validatedBrand: unique symbol
export interface ValidatedDecisionDefinition {
	readonly [validatedBrand]: true
	readonly definition: DeepReadonly<DecisionDefinition>
}
export type DefineDecisionResult
	= | { valid: true, status: 'valid', data: ValidatedDecisionDefinition, diagnostics: readonly DecisionDiagnostic[] }
		| { valid: false, status: 'invalid' | 'unverified', diagnostics: readonly DecisionDiagnostic[] }

const handles = new WeakMap<ValidatedDecisionDefinition, ResolvedStructure>()
/** 內部存取：套件的進入點絕對不 export。 */
export function getStructure(definition: ValidatedDecisionDefinition): ResolvedStructure | undefined {
	return handles.get(definition)
}
function diagnostic(code: DecisionDiagnosticCode, message: string, details?: Record<string, unknown>, path: DecisionDiagnostic['path'] = []): DecisionDiagnostic {
	return { code, severity: 'error', path, message, ...(details ? { details } : {}) }
}
function admit(structure: ResolvedStructure): DefineDecisionResult {
	const data = Object.freeze({ definition: structure.definition }) as ValidatedDecisionDefinition
	handles.set(data, structure)
	return { valid: true, status: 'valid', data, diagnostics: [] }
}
function incomplete(): DefineDecisionResult {
	return { valid: false, status: 'unverified', diagnostics: [diagnostic('VERIFICATION_LIMIT', 'Mandatory verification exceeded its resource limit')] }
}

/** 給決定性測試用的內部預算控制；沒有公開的 solver 注入。 */
export function verify(structure: ResolvedStructure, maxSolverWork?: number, maxLowerWork?: number): DefineDecisionResult {
	try {
		const lowered = lowerDefinition(structure, maxLowerWork)
		const { auxiliary, contract, body, variables, inputNames } = lowered
		const obligations = [
			{ kind: 'defined', formula: not(or(contract.yes, contract.no)) },
			{ kind: 'nonempty', formula: contract.yes },
			{ kind: 'total', formula: and(contract.yes, not(body.defined)) },
		] as const
		const violations: DecisionDiagnostic[] = []
		let unknown = false
		let mismatch = false
		for (const obligation of obligations) {
			const result = solve({ variables, formula: and(auxiliary, obligation.formula) }, maxSolverWork)
			if (result.status === 'unknown') {
				unknown = true
				continue
			}
			if (result.status === 'unsat') {
				if (obligation.kind === 'nonempty')
					violations.push(diagnostic('INPUT_DOMAIN_EMPTY', 'No raw input satisfies the input contract', undefined, ['constraints']))
				continue
			}
			const inputs = Object.fromEntries(inputNames.map((name, index) => [name, result.witness[index]!]))
			const replay = evaluateInternal(structure, inputs)
			const failure = replay.success ? undefined : replay.diagnostics[0]
			const invocation = failure?.details?.invocationPath
			const rootRejection = failure?.code === 'INPUT_CONSTRAINT' && Array.isArray(invocation) && invocation.length === 0
			if (obligation.kind === 'nonempty') {
				if (!replay.success && failure?.details?.rootPhase !== 'body')
					mismatch = true
				continue
			}
			const expectedPhase = obligation.kind === 'defined' ? 'input' : 'body'
			if (!failure || rootRejection || failure.details?.rootPhase !== expectedPhase || failure.code === 'INPUT_INSPECTION_LIMIT' || failure.code === 'INPUT_INVALID' || (failure.code === 'INPUT_DOMAIN' && Array.isArray(invocation) && invocation.length === 0)) {
				mismatch = true
				continue
			}
			violations.push(diagnostic(
				obligation.kind === 'defined' ? 'INPUT_CONTRACT_UNDEFINED' : 'DECISION_NOT_TOTAL',
				obligation.kind === 'defined' ? 'Input contract evaluation fails for a raw input' : 'Execution fails for a legal input',
				{ witness: { inputs }, runtimeDiagnostic: failure },
				failure.path,
			))
		}
		if (violations.length)
			return { valid: false, status: 'invalid', diagnostics: violations }
		if (mismatch)
			return { valid: false, status: 'unverified', diagnostics: [diagnostic('VERIFICATION_MISMATCH', 'Solver witness could not be independently replayed')] }
		if (unknown)
			return incomplete()
		return admit(structure)
	}
	catch (error) {
		if (error instanceof SolverLimit || error instanceof RangeError)
			return incomplete()
		throw error
	}
}

/** 有界有限輸入的精確替代證明。沒有不經檢查的公開執行。 */
export function verifyFinite(structure: ResolvedStructure, budget = new EvaluationBudget(), maxCombinations?: number): DefineDecisionResult {
	const assignments = finiteInputs(structure.definition.inputs, maxCombinations)
	if (!assignments)
		return incomplete()
	let undefinedContract: DecisionDiagnostic | undefined
	let bodyFailure: DecisionDiagnostic | undefined
	let nonempty = false
	let complete = true
	try {
		for (const inputs of assignments) {
			budget.tick()
			const result = evaluateInternal(structure, inputs, budget)
			if (result.success) {
				nonempty = true
				continue
			}
			const failure = result.diagnostics[0]!
			const invocation = failure.details?.invocationPath
			const root = Array.isArray(invocation) && invocation.length === 0
			if (root && failure.code === 'INPUT_CONSTRAINT')
				continue
			if (failure.code === 'INPUT_INSPECTION_LIMIT' || failure.code === 'INPUT_INVALID' || (root && failure.code === 'INPUT_DOMAIN'))
				return incomplete()
			const details = { witness: { inputs }, runtimeDiagnostic: failure }
			if (failure.details?.rootPhase === 'input') {
				undefinedContract ??= diagnostic('INPUT_CONTRACT_UNDEFINED', 'Input contract evaluation fails for a raw input', details, failure.path)
			}
			else if (failure.details?.rootPhase === 'body') {
				nonempty = true
				bodyFailure ??= diagnostic('DECISION_NOT_TOTAL', 'Execution fails for a legal input', details, failure.path)
			}
			else {
				return incomplete()
			}
			if (undefinedContract && bodyFailure)
				break
		}
	}
	catch (error) {
		if (!(error instanceof EvaluationLimit || error instanceof RangeError))
			throw error
		complete = false
	}
	const violations = [
		undefinedContract,
		complete && !nonempty ? diagnostic('INPUT_DOMAIN_EMPTY', 'No raw input satisfies the input contract', undefined, ['constraints']) : undefined,
		bodyFailure,
	].filter((item): item is DecisionDiagnostic => item !== undefined)
	if (violations.length)
		return { valid: false, status: 'invalid', diagnostics: violations }
	return complete ? admit(structure) : incomplete()
}

export function defineDecision(input: unknown): DefineDecisionResult {
	try {
		const resolved = resolveStructure(input)
		if ('diagnostic' in resolved)
			return { valid: false, status: 'invalid', diagnostics: [resolved.diagnostic] }
		if (resolved.structure.diagnostics.length)
			return { valid: false, status: 'invalid', diagnostics: resolved.structure.diagnostics }
		const result = verify(resolved.structure)
		return !result.valid && result.status === 'unverified' && result.diagnostics[0]?.code === 'VERIFICATION_LIMIT'
			? verifyFinite(resolved.structure)
			: result
	}
	catch (error) {
		if (error instanceof InspectionLimit || error instanceof RangeError)
			return incomplete()
		throw error
	}
}
function unvalidated(): DecisionEvaluationResult {
	return { success: false, diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', 'Execution requires a trusted validated definition')] }
}
export function evaluateDecision(definition: ValidatedDecisionDefinition, inputs: unknown): DecisionEvaluationResult {
	const structure = handles.get(definition)
	return structure ? evaluateInternal(structure, inputs) : unvalidated()
}
export function traceDecision(definition: ValidatedDecisionDefinition, inputs: unknown, traceLimit = 10_000): DecisionTraceResult {
	const structure = handles.get(definition)
	return structure ? traceInternal(structure, inputs, traceLimit) : { result: unvalidated(), events: [], status: 'complete' }
}
