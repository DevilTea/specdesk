import type { DecisionAnalysisTarget, DecisionEvaluationResult, DecisionInputs, DecisionTraceEvent, DecisionTraceResult, DecisionValue } from './evaluation-types'
import type { EvaluationBudget } from './finite-inputs'
import type { ResolvedStructure } from './structure'
import type { DecisionDiagnostic, DecisionDiagnosticCode, DecisionExpression, DecisionLiteral, DecisionPredicate, SourcePath } from './types'
import { predicateSteps } from './predicate'
import { checkInputs, checkOutput, conformOutput } from './runtime-values'
import { InspectionLimit, InvalidJson, snapshotJson } from './shape'

type Scope = ResolvedStructure['root']
interface Frame {
	scope: Scope
	invocationPath: readonly SourcePath[]
	inputs: DecisionInputs
	bindings: Map<string, DecisionValue>
	phase: 'input' | 'body'
	assertionResult?: DecisionValue
}
type Payload = DecisionTraceEvent extends infer E ? E extends DecisionTraceEvent ? Omit<E, keyof DecisionAnalysisTarget> : never : never
// 所有暫停的工作都在明確的堆疊上執行。工作可以要求另一個工作，
// 而不必在 JavaScript 的 call stack 上巢狀呼叫 generator.next()。
type Task<T> = Generator<Task<unknown>, T, unknown>
function* request<T>(task: Task<T>): Task<T> {
	return (yield task) as T
}
function run<T>(root: Task<T>, budget?: EvaluationBudget): T {
	const stack: Task<unknown>[] = [root]
	let value: unknown
	let failed = false
	while (stack.length) {
		budget?.tick()
		const current = stack.at(-1)!
		try {
			const step = failed ? current.throw(value) : current.next(value)
			failed = false
			if (step.done) {
				stack.pop()
				value = step.value
			}
			else {
				stack.push(step.value)
				value = undefined
			}
		}
		catch (error) {
			stack.pop()
			if (!stack.length)
				throw error
			failed = true
			value = error
		}
	}
	return value as T
}
class ContractFault extends Error {
	constructor(readonly diagnostic: DecisionDiagnostic) {
		super(diagnostic.message)
	}
}
function invariant(message: string): never {
	throw new Error(`Verdifold evaluation invariant: ${message}`)
}
function own<T>(record: Readonly<Record<string, T>> | undefined, name: string): T {
	if (!record || !Object.hasOwn(record, name))
		return invariant('unresolved reference')
	return record[name]!
}
function scalar(value: DecisionValue): DecisionLiteral {
	return value.type === 'record' ? invariant('expected scalar') : value
}
function record(fields: Record<string, DecisionLiteral>): DecisionValue {
	return Object.freeze({ type: 'record', fields: Object.freeze(fields) })
}
interface InvocationResult {
	output: DecisionValue
	terminal: DecisionAnalysisTarget
}
export type AssertionReplay = { status: 'not-applicable' | 'satisfied' | 'violated' } | { status: 'invalid', diagnostic: DecisionDiagnostic, applicable?: boolean }
interface EngineOptions {
	budget?: EvaluationBudget
	traceLimit?: number
	assertion?: { target: DecisionAnalysisTarget, report: (result: AssertionReplay) => void }
	counterfactual?: { target: DecisionAnalysisTarget, report: (value: boolean) => void }
}
function execute(structure: ResolvedStructure, raw: unknown, options: EngineOptions): DecisionTraceResult {
	if (structure.diagnostics.length)
		return invariant('unchecked structurally invalid definition')
	const events: DecisionTraceEvent[] = []
	const active: Frame[] = []
	const limit = options.traceLimit
	const budget = options.budget
	if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))
		throw new TypeError('traceLimit must be a nonnegative safe integer')
	let truncated = false
	function emit(frame: Frame, path: SourcePath, payload: Payload): void {
		if (limit === undefined)
			return
		if (events.length >= limit) {
			truncated = true
			return
		}
		events.push({ ...payload, path, invocationPath: frame.invocationPath } as DecisionTraceEvent)
	}
	function fault(frame: Frame, code: DecisionDiagnosticCode, path: SourcePath, message: string, details: Record<string, unknown> = {}): never {
		throw new ContractFault({
			code,
			severity: 'error',
			path,
			message,
			details: { invocationPath: frame.invocationPath, phase: frame.phase, rootPhase: active[0]?.phase, ...details },
		})
	}
	function* expression(frame: Frame, expr: DecisionExpression, path: SourcePath): Task<DecisionValue> {
		if ('type' in expr) {
			budget?.tick(typeof expr.value === 'string' ? expr.value.length + 1 : 1)
			return expr
		}
		if ('input' in expr)
			return own(frame.inputs, expr.input)
		if ('binding' in expr) {
			const binding = [...frame.scope.path, 'bindings', expr.binding]
			const cached = frame.bindings.get(expr.binding)
			if (cached !== undefined) {
				emit(frame, path, { kind: 'binding-reused', binding, value: cached })
				return cached
			}
			const value = yield* request(expression(frame, own(frame.scope.definition.bindings, expr.binding), binding))
			frame.bindings.set(expr.binding, value)
			emit(frame, path, { kind: 'binding-evaluated', binding, value })
			return value
		}
		if ('op' in expr) {
			const target = structure.callTargets.get(expr) ?? invariant('unresolved call')
			const args: Record<string, DecisionLiteral> = Object.create(null)
			for (const [name, arg] of Object.entries(expr.args))
				args[name] = scalar(yield* request(expression(frame, arg, [...path, 'args', name])))
			const result = yield* request(invoke(target, Object.freeze(args), [...frame.invocationPath, path], path))
			return result.output
		}
		if ('record' in expr) {
			const fields: Record<string, DecisionLiteral> = Object.create(null)
			for (const [name, field] of Object.entries(expr.record))
				fields[name] = scalar(yield* request(expression(frame, field, [...path, 'record', name])))
			return record(fields)
		}
		if ('field' in expr) {
			const base = yield* request(expression(frame, expr.of, [...path, 'of']))
			return base.type === 'record' ? own(base.fields, expr.field) : invariant('projection on scalar')
		}
		return frame.assertionResult ?? invariant('result reference outside analysis')
	}
	function* predicate(frame: Frame, pred: DecisionPredicate, path: SourcePath): Task<boolean> {
		const observe = limit === undefined && !budget
			? undefined
			: (p: DecisionPredicate, source: SourcePath, value: boolean): void => {
					budget?.tick()
					emit(frame, source, { kind: 'predicate-evaluated', operator: p.op, value })
				}
		const steps = predicateSteps(pred, path, observe)
		let step = steps.next()
		while (!step.done) {
			const demand = step.value
			const value = scalar(yield* request(expression(frame, demand.expression, demand.path)))
			budget?.tick(typeof value.value === 'string' ? value.value.length + 1 : 1)
			step = steps.next(value)
		}
		return step.value
	}
	function* invoke(scope: Scope, rawInputs: unknown, invocationPath: readonly SourcePath[], callPath?: SourcePath): Task<InvocationResult> {
		const frame: Frame = { scope, invocationPath, inputs: Object.freeze({}), bindings: new Map(), phase: 'input' }
		active.push(frame)
		emit(frame, scope.path, { kind: 'invocation-start' })
		let snapshot: unknown
		try {
			snapshot = callPath === undefined ? snapshotJson(rawInputs) : rawInputs
		}
		catch (error) {
			if (!(error instanceof InvalidJson) && !(error instanceof InspectionLimit))
				throw error
			emit(frame, [...scope.path, 'inputs'], { kind: 'input-checked', success: false })
			fault(frame, error instanceof InspectionLimit ? 'INPUT_INSPECTION_LIMIT' : 'INPUT_INVALID', [...scope.path, 'inputs'], error.message, { inputPath: error instanceof InvalidJson ? error.path : [] })
		}
		if (budget) {
			for (const domain of Object.values(scope.definition.inputs))
				budget.tick(domain.type === 'enum' ? domain.values.length + 1 : 1)
		}
		const checked = checkInputs(snapshot, scope.definition.inputs)
		if ('violation' in checked) {
			emit(frame, [...scope.path, 'inputs'], { kind: 'input-checked', success: false })
			fault(frame, 'INPUT_DOMAIN', [...scope.path, 'inputs', ...checked.violation.path], checked.violation.message, { inputPath: checked.violation.path, ...(callPath ? { callPath } : {}) })
		}
		frame.inputs = checked.inputs
		for (const [index, constraint] of (scope.definition.constraints ?? []).entries()) {
			const path = [...scope.path, 'constraints', index]
			if (!(yield* request(predicate(frame, constraint, path)))) {
				emit(frame, [...scope.path, 'inputs'], { kind: 'input-checked', success: false })
				fault(frame, 'INPUT_CONSTRAINT', path, 'Input constraint is not satisfied', callPath ? { callPath } : {})
			}
		}
		emit(frame, [...scope.path, 'inputs'], { kind: 'input-checked', success: true })
		frame.phase = 'body'
		let nodeName = scope.definition.entry
		while (true) {
			const node = own(scope.definition.nodes, nodeName)
			const path = [...scope.path, 'nodes', nodeName]
			emit(frame, path, { kind: 'node-entered' })
			if (node.kind === 'result') {
				const raw = yield* request(expression(frame, node.value, [...path, 'value']))
				if (budget) {
					const output = scope.definition.output
					for (const domain of output.type === 'record' ? Object.values(output.fields) : [output])
						budget.tick(domain.type === 'enum' ? domain.values.length + 1 : 1)
				}
				const violation = checkOutput(raw, scope.definition.output)
				if (violation)
					fault(frame, 'OUTPUT_DOMAIN', [...path, 'value'], violation.message, { outputPath: violation.path })
				const value = conformOutput(raw, scope.definition.output)
				emit(frame, path, { kind: 'result-produced', value })
				const requested = options.assertion
				if (requested && JSON.stringify(requested.target.invocationPath) === JSON.stringify(frame.invocationPath) && JSON.stringify(requested.target.path.slice(0, -2)) === JSON.stringify(scope.path)) {
					const assertion = own(scope.definition.assertions, requested.target.path.at(-1) as string)
					const activeLength = active.length
					frame.assertionResult = value
					let applicable: boolean | undefined
					try {
						applicable = !assertion.when || (yield* request(predicate(frame, assertion.when, [...requested.target.path, 'when'])))
						const verdict = !applicable ? 'not-applicable' : (yield* request(predicate(frame, assertion.assert, [...requested.target.path, 'assert']))) ? 'satisfied' : 'violated'
						requested.report({ status: verdict })
					}
					catch (error) {
						if (!(error instanceof ContractFault))
							throw error
						active.length = activeLength
						requested.report({ status: 'invalid', diagnostic: error.diagnostic, ...(applicable === undefined ? {} : { applicable }) })
					}
				}
				emit(frame, scope.path, { kind: 'invocation-end', success: true })
				active.pop()
				return { output: value, terminal: { path, invocationPath } }
			}
			const counterfactual = options.counterfactual
			if (counterfactual && JSON.stringify(counterfactual.target.invocationPath) === JSON.stringify(frame.invocationPath) && JSON.stringify(counterfactual.target.path.slice(0, -3)) === JSON.stringify(path)) {
				const index = counterfactual.target.path.at(-2) as number
				const originalBindings = frame.bindings
				const activeLength = active.length
				frame.bindings = new Map(originalBindings)
				try {
					counterfactual.report(yield* request(predicate(frame, node.cases[index]!.condition, [...path, 'cases', index, 'condition'])))
				}
				catch (error) {
					if (!(error instanceof ContractFault))
						throw error
					active.length = activeLength
				}
				finally {
					frame.bindings = originalBindings
				}
			}
			let chosen = node.fallback
			let selected: SourcePath = [...path, 'fallback']
			for (const [index, branch] of node.cases.entries()) {
				if (yield* request(predicate(frame, branch.condition, [...path, 'cases', index, 'condition']))) {
					chosen = branch.then
					selected = [...path, 'cases', index, 'then']
					break
				}
			}
			emit(frame, selected, { kind: 'branch-selected', target: [...scope.path, 'nodes', chosen] })
			nodeName = chosen
		}
	}
	let result: DecisionEvaluationResult
	try {
		result = { success: true, ...run(invoke(structure.root, raw, []), budget) }
	}
	catch (error) {
		if (!(error instanceof ContractFault))
			throw error
		for (const frame of active.reverse())
			emit(frame, frame.scope.path, { kind: 'invocation-end', success: false })
		result = { success: false, diagnostics: [error.diagnostic] }
	}
	return { result, events, status: truncated ? 'incomplete' : 'complete' }
}

/** Internal only: M4 must establish a trusted validated handle before public execution. */
export function evaluateInternal(structure: ResolvedStructure, inputs: unknown, budget?: EvaluationBudget): DecisionEvaluationResult {
	return execute(structure, inputs, { budget }).result
}
export function traceInternal(structure: ResolvedStructure, inputs: unknown, traceLimit = 10_000, budget?: EvaluationBudget): DecisionTraceResult {
	return execute(structure, inputs, { traceLimit, budget })
}

/** Independently replay assertion evaluation in the selected actual invocation. */
export function replayAssertion(structure: ResolvedStructure, inputs: DecisionInputs, target: DecisionAnalysisTarget, budget?: EvaluationBudget): { result: DecisionEvaluationResult, assertion?: AssertionReplay } {
	let assertion: AssertionReplay | undefined
	const report = (value: AssertionReplay): void => {
		assertion = value
	}
	const { result } = execute(structure, inputs, { budget, assertion: { target, report } })
	return { result, ...(assertion ? { assertion } : {}) }
}

export function replayCounterfactual(structure: ResolvedStructure, inputs: DecisionInputs, target: DecisionAnalysisTarget, budget?: EvaluationBudget): { result: DecisionEvaluationResult, matches?: boolean } {
	let matches: boolean | undefined
	const { result } = execute(structure, inputs, { budget, counterfactual: { target, report: (value) => {
		matches = value
	} } })
	return { result, ...(matches === undefined ? {} : { matches }) }
}
