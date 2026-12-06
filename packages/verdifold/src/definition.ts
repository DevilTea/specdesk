import type { EvaluationResult, TraceResult } from './evaluation-types'
import type { ResolvedStructure } from './structure'
import type { Definition, Diagnostic } from './types'
import { evaluateInternal, traceInternal } from './evaluation'
import { and, lowerDefinition, not, or } from './lowering'
import { InspectionLimit } from './shape'
import { solve } from './solver'
import { SolverLimit } from './solver-types'
import { resolveStructure } from './structure'

type Snapshot<T> = T extends object ? { readonly [K in keyof T]: Snapshot<T[K]> } : T
declare const validatedBrand: unique symbol
export interface ValidatedDefinition {
	readonly [validatedBrand]: true
	readonly definition: Snapshot<Definition>
}
export type CreateDefinitionResult
	= | { valid: true, status: 'valid', data: ValidatedDefinition, diagnostics: readonly Diagnostic[] }
		| { valid: false, status: 'invalid' | 'unverified', diagnostics: readonly Diagnostic[] }

const handles = new WeakMap<ValidatedDefinition, ResolvedStructure>()
/** Internal access: never exported by the package entry point. */
export function getStructure(definition: ValidatedDefinition): ResolvedStructure | undefined {
	return handles.get(definition)
}
function diagnostic(code: string, message: string, details?: Record<string, unknown>, path: Diagnostic['path'] = []): Diagnostic {
	return { code, severity: 'error', path, message, ...(details ? { details } : {}) }
}
function incomplete(): CreateDefinitionResult {
	return { valid: false, status: 'unverified', diagnostics: [diagnostic('VERIFICATION_LIMIT', 'Mandatory verification exceeded its resource limit')] }
}

/** Internal budget controls for deterministic tests; no public solver injection. */
export function verify(structure: ResolvedStructure, maxSolverWork?: number, maxLowerWork?: number): CreateDefinitionResult {
	try {
		const lowered = lowerDefinition(structure, maxLowerWork)
		const { auxiliary, contract, body, variables, inputNames } = lowered
		const obligations = [
			{ kind: 'defined', formula: not(or(contract.yes, contract.no)) },
			{ kind: 'nonempty', formula: contract.yes },
			{ kind: 'total', formula: and(contract.yes, not(body.defined)) },
		] as const
		const violations: Diagnostic[] = []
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
		const data = Object.freeze({ definition: structure.definition }) as ValidatedDefinition
		handles.set(data, structure)
		return { valid: true, status: 'valid', data, diagnostics: [] }
	}
	catch (error) {
		if (error instanceof SolverLimit || error instanceof RangeError)
			return incomplete()
		throw error
	}
}

export function createDefinition(input: unknown): CreateDefinitionResult {
	try {
		const resolved = resolveStructure(input)
		if ('diagnostic' in resolved)
			return { valid: false, status: 'invalid', diagnostics: [resolved.diagnostic] }
		if (resolved.structure.diagnostics.length)
			return { valid: false, status: 'invalid', diagnostics: resolved.structure.diagnostics }
		return verify(resolved.structure)
	}
	catch (error) {
		if (error instanceof InspectionLimit || error instanceof RangeError)
			return incomplete()
		throw error
	}
}
function unvalidated(): EvaluationResult {
	return { success: false, diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', 'Execution requires a trusted validated definition')] }
}
export function evaluate(definition: ValidatedDefinition, inputs: unknown): EvaluationResult {
	const structure = handles.get(definition)
	return structure ? evaluateInternal(structure, inputs) : unvalidated()
}
export function trace(definition: ValidatedDefinition, inputs: unknown, traceLimit = 10_000): TraceResult {
	const structure = handles.get(definition)
	return structure ? traceInternal(structure, inputs, traceLimit) : { result: unvalidated(), events: [], status: 'complete' }
}
