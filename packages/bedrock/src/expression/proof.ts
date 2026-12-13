// 證明層（D345 第 1–3 點）：對一份驗證過的定義判斷「對所有合法輸入都成立」的主張。先用區間分析，證不出再翻成整數線性
// 公式，問「否定有沒有解」：沒有解就是證明，有解就是反例。處理不了（非線性、list 沒有上限、預算用完）時回報沒有完成和原因，
// 不放寬。
//
// 主張只算求值成功的輸入：求值失敗（除以 0、引用的公式超出宣告的範圍、超過求值的上限）的輸入不算反例。公式自己的值超出
// 宣告的範圍是 `range` 要回答的事，除以 0 和引用的公式超出範圍是 `defined` 要回答的事；超過求值的上限（位數、work、list 的
// 筆數）是工具的限制，不在任何主張的範圍裡，`proved` 不保證那些輸入求得出值。反例一律先用求值器跑過一次，結果和主張的否定
// 一致才回報。
import type { LinearFormula } from '../core/linear-integer'
import type { SourcePath } from '../core/types'
import type { Exact } from './arithmetic'
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { RangeAnalysis, ValueRange } from './ranges'
import type { ExpressionDiagnostic, ExpressionInputs } from './types'
import { canonicalDecimal } from '../core/lattice'
import { allOf, conjunction, formulaSize, negate, solveIntegerFormula, TRUE } from '../core/linear-integer'
import { format } from './arithmetic'
import { diagnostic, getCompiled } from './definition'
import { evaluateExpression } from './evaluation'
import { encodeExpression, Unsupported } from './linear'
import { analyzeRanges } from './ranges'

/**
 * 要證明的主張；`assume` 是前提（一個 Predicate 的名稱），只看前提求值成功而且成立的輸入。
 * - `always`、`never`：這個 Predicate 求得出值時一定成立、一定不成立。只給名稱（字串）時是 `always`。
 * - `range`：這個公式的運算式求得出值時，值一定在公式宣告的範圍裡。
 * - `defined`：這個公式或 Predicate 的求值不會因為除以 0 或超出宣告的範圍而失敗。
 */
export type ExpressionClaim
	= | string
		| { readonly kind: 'always' | 'never', readonly predicate: string, readonly assume?: string }
		| { readonly kind: 'range', readonly formula: string, readonly assume?: string }
		| { readonly kind: 'defined', readonly formula: string, readonly assume?: string }
		| { readonly kind: 'defined', readonly predicate: string, readonly assume?: string }

/** 每個主張的預算；用完時回報沒有完成（`budget`）。 */
export interface ExpressionProofLimits {
	/** 分支定界的節點數（解放鬆問題的次數）。 */
	maxNodes: number
	/** 拆情況的總數（比較、捨入、`if`、`min`、`max` 各拆成幾種情況）。 */
	maxCases: number
	/** simplex 的運算量（每動一個係數算 1），和花的時間成正比。 */
	maxWork: number
	/** 整數變數的個數：名詞、list 展開的每一筆和輔助變數。 */
	maxVariables: number
	/** 公式展開之後的節點數。 */
	maxSize: number
}

export const DEFAULT_EXPRESSION_PROOF_LIMITS: Readonly<ExpressionProofLimits> = Object.freeze({
	maxNodes: 10_000,
	maxCases: 1_024,
	maxWork: 2_000_000,
	maxVariables: 2_000,
	maxSize: 100_000,
})

/** 用哪一種方法得到結果：`interval` 是區間分析，`linear` 是線性整數算術。 */
export type ExpressionProofMethod = 'interval' | 'linear'

/**
 * 沒有完成的原因：`invalid` 是 handle 或主張不合法；`nonlinear` 是有變數相乘或除以變數；`unbounded-list` 是用到的 list
 * 沒有 `maxItems`；`budget` 是預算用完；`unconfirmed` 是找到的反例用求值器跑不出一致的結果（例如超過求值的上限）。
 */
export type ExpressionProofIncompleteReason = 'invalid' | 'nonlinear' | 'unbounded-list' | 'budget' | 'unconfirmed'

export type ExpressionProofResult
	= | { status: 'proved', method: ExpressionProofMethod }
		/** `inputs` 是主張用到的名詞的一組合法輸入，數值是正規的十進位字串。 */
		| { status: 'counterexample', method: ExpressionProofMethod, inputs: ExpressionInputs }
		| { status: 'incomplete', reason: ExpressionProofIncompleteReason, method?: ExpressionProofMethod, diagnostics: readonly ExpressionDiagnostic[] }

/** 值域：數值是閉區間（正規的十進位字串，沒有寫的一端是無界），boolean 是可能的真假，enum 是可能的值。 */
export type ExpressionValueRange
	= | { type: 'number', min?: string, max?: string }
		| { type: 'boolean', mayBeTrue: boolean, mayBeFalse: boolean }
		| { type: 'enum', values: readonly string[] }

export type ExpressionRangesResult
	= | { success: true, formulas: Readonly<Record<string, ExpressionValueRange>>, predicates: Readonly<Record<string, { mayBeTrue: boolean, mayBeFalse: boolean }>> }
		| { success: false, diagnostics: readonly ExpressionDiagnostic[] }

interface Target {
	readonly kind: 'always' | 'never' | 'range' | 'defined'
	readonly formula?: string
	readonly predicate?: string
	readonly assume?: string
}

const analyses = new WeakMap<CompiledExpression, { raw?: RangeAnalysis, refined?: RangeAnalysis }>()
function rangesOf(compiled: CompiledExpression, mode: 'raw' | 'refined'): RangeAnalysis {
	const cached = analyses.get(compiled) ?? {}
	analyses.set(compiled, cached)
	return cached[mode] ??= analyzeRanges(compiled, mode)
}

function decimal(value: Exact): string {
	return canonicalDecimal(format(value, value.scale))
}

function shown(range: ValueRange): ExpressionValueRange {
	if (range.kind === 'number')
		return { type: 'number', ...(range.lower ? { min: decimal(range.lower) } : {}), ...(range.upper ? { max: decimal(range.upper) } : {}) }
	if (range.kind === 'boolean')
		return { type: 'boolean', mayBeTrue: range.mayBeTrue, mayBeFalse: range.mayBeFalse }
	return { type: 'enum', values: range.values }
}

/**
 * 區間分析：每個公式和 Predicate 的值域。求值成功時，公式的值一定在這裡回報的值域裡，Predicate 的結果一定是回報成可能的
 * 那一種；值域可能比實際的大。
 */
export function analyzeExpressionRanges(handle: ValidatedExpressionDefinition): ExpressionRangesResult {
	const compiled = getCompiled(handle)
	if (!compiled)
		return { success: false, diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', [], 'Range analysis requires a validated definition')] }
	const analysis = rangesOf(compiled, 'refined')
	const formulas: Record<string, ExpressionValueRange> = Object.create(null)
	for (const [name, formula] of analysis.formulas)
		formulas[name] = shown(formula.value)
	const predicates: Record<string, { mayBeTrue: boolean, mayBeFalse: boolean }> = Object.create(null)
	for (const [name, { range }] of analysis.predicates)
		predicates[name] = { mayBeTrue: range.mayBeTrue, mayBeFalse: range.mayBeFalse }
	return { success: true, formulas, predicates }
}

function readClaim(compiled: CompiledExpression, claim: unknown): Target | ExpressionDiagnostic {
	const known = (kind: 'formulas' | 'predicates', name: unknown): ExpressionDiagnostic | undefined =>
		typeof name === 'string' && Object.hasOwn(compiled.definition[kind] ?? {}, name)
			? undefined
			: diagnostic('QUERY_INVALID', [kind, String(name)], `Unknown ${kind === 'formulas' ? 'formula' : 'predicate'} ${JSON.stringify(name)}`)
	// 不是物件的主張當成 Predicate 的名稱。
	if (typeof claim !== 'object' || claim === null)
		return known('predicates', claim) ?? { kind: 'always', predicate: claim as string }
	const { kind, formula, predicate, assume } = claim as Record<string, unknown>
	const onFormula = kind === 'range' || (kind === 'defined' && formula !== undefined)
	if (kind !== 'always' && kind !== 'never' && kind !== 'range' && kind !== 'defined')
		return diagnostic('QUERY_INVALID', [], `Unknown claim kind ${JSON.stringify(kind)}`)
	const issue = (onFormula ? known('formulas', formula) : known('predicates', predicate)) ?? (assume === undefined ? undefined : known('predicates', assume))
	if (issue)
		return issue
	return {
		kind,
		...(onFormula ? { formula: formula as string } : { predicate: predicate as string }),
		...(assume === undefined ? {} : { assume: assume as string }),
	}
}

function readProofLimits(options: Partial<ExpressionProofLimits> | undefined): ExpressionProofLimits {
	const limits = { ...DEFAULT_EXPRESSION_PROOF_LIMITS, ...options }
	for (const key of Object.keys(DEFAULT_EXPRESSION_PROOF_LIMITS) as (keyof ExpressionProofLimits)[]) {
		if (!Number.isSafeInteger(limits[key]) || limits[key] < 0)
			throw new RangeError(`Invalid expression proof limit: ${key}.`)
	}
	return limits
}

/** 區間分析證得出來嗎。前提不看：沒有前提都成立，有前提當然也成立。 */
function provedByRanges(analysis: RangeAnalysis, target: Target): boolean {
	switch (target.kind) {
		case 'always':
			return !analysis.predicates.get(target.predicate!)!.range.mayBeFalse
		case 'never':
			return !analysis.predicates.get(target.predicate!)!.range.mayBeTrue
		case 'range':
			return analysis.formulas.get(target.formula!)!.within
		case 'defined':
			return !(target.formula === undefined ? analysis.predicates.get(target.predicate!)! : analysis.formulas.get(target.formula)!).mayFail
	}
}

/** 反例要用求值器確認：前提成立，而且結果是主張的否定。 */
function confirmed(handle: ValidatedExpressionDefinition, target: Target, inputs: ExpressionInputs): boolean {
	const result = evaluateExpression(handle, inputs, {
		formulas: target.formula === undefined ? [] : [target.formula],
		predicates: [...(target.predicate === undefined ? [] : [target.predicate]), ...(target.assume === undefined ? [] : [target.assume])],
	})
	if (!result.success)
		return false
	const truth = (name: string): boolean | undefined => {
		const item = result.predicates[name]!
		return item.status === 'value' ? item.value : undefined
	}
	if (target.assume !== undefined && truth(target.assume) !== true)
		return false
	if (target.kind === 'always')
		return truth(target.predicate!) === false
	if (target.kind === 'never')
		return truth(target.predicate!) === true
	const item = target.formula === undefined ? result.predicates[target.predicate!]! : result.formulas[target.formula]!
	if (item.status !== 'failed')
		return false
	const { code, path } = item.diagnostic
	if (target.kind === 'range')
		return code === 'RESULT_OUT_OF_RANGE' && path.length === 2 && path[1] === target.formula
	return code === 'RESULT_OUT_OF_RANGE' || code === 'DIVISION_BY_ZERO'
}

/**
 * 證明一個主張。結果是證明（`proved`）、反例（`counterexample`，附一組合法輸入）或沒有完成（`incomplete`，附原因）；
 * `method` 是得到結果的方法。同樣的定義、主張和預算一定得到同樣的結果。
 */
export function proveExpression(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: { limits?: Partial<ExpressionProofLimits> } = {}): ExpressionProofResult {
	const limits = readProofLimits(options.limits)
	const compiled = getCompiled(handle)
	if (!compiled)
		return { status: 'incomplete', reason: 'invalid', diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', [], 'Proof requires a validated definition')] }
	const target = readClaim(compiled, claim)
	if ('code' in target)
		return { status: 'incomplete', reason: 'invalid', diagnostics: [target] }
	if (provedByRanges(rangesOf(compiled, 'refined'), target))
		return { status: 'proved', method: 'interval' }
	const subject: SourcePath = target.formula === undefined ? ['predicates', target.predicate!] : ['formulas', target.formula]
	const incomplete = (reason: ExpressionProofIncompleteReason, code: 'PROOF_UNSUPPORTED' | 'PROOF_LIMIT', path: SourcePath, message: string): ExpressionProofResult =>
		({ status: 'incomplete', reason, method: 'linear', diagnostics: [diagnostic(code, path, message, 'incomplete')] })
	let query: LinearFormula
	let encoding
	try {
		encoding = encodeExpression(compiled, rangesOf(compiled, 'raw'), {
			formulas: target.formula === undefined ? [] : [target.formula],
			predicates: [...(target.predicate === undefined ? [] : [target.predicate]), ...(target.assume === undefined ? [] : [target.assume])],
		}, limits.maxVariables)
	}
	catch (error) {
		if (!(error instanceof Unsupported))
			throw error
		return incomplete(error.reason, error.reason === 'budget' ? 'PROOF_LIMIT' : 'PROOF_UNSUPPORTED', error.path, error.message)
	}
	const assumed = target.assume === undefined ? TRUE : allOf(encoding.predicates.get(target.assume)!.truth, encoding.predicates.get(target.assume)!.ok)
	// 要找的是主張的否定：求值成功而且結果相反，或（`defined`）求值失敗。
	if (target.formula === undefined) {
		const predicate = encoding.predicates.get(target.predicate!)!
		query = target.kind === 'defined' ? negate(predicate.ok) : allOf(predicate.ok, target.kind === 'always' ? negate(predicate.truth) : predicate.truth)
	}
	else {
		const formula = encoding.formulas.get(target.formula)!
		query = target.kind === 'defined' ? negate(formula.ok) : allOf(formula.bodyOk, negate(formula.inRange))
	}
	query = conjunction([...encoding.constraints, assumed, query])
	if (formulaSize(query, limits.maxSize) > limits.maxSize)
		return incomplete('budget', 'PROOF_LIMIT', subject, `The proof needs a formula with more than ${limits.maxSize} nodes`)
	const result = solveIntegerFormula(encoding.variables, query, { nodes: limits.maxNodes, cases: limits.maxCases, work: limits.maxWork })
	if (result.status === 'unsat')
		return { status: 'proved', method: 'linear' }
	if (result.status === 'unknown')
		return incomplete('budget', 'PROOF_LIMIT', subject, 'The proof search ran out of budget')
	const inputs = encoding.inputs(result.model)
	if (!confirmed(handle, target, inputs))
		return incomplete('unconfirmed', 'PROOF_LIMIT', subject, 'A candidate counterexample could not be confirmed by evaluation')
	return { status: 'counterexample', method: 'linear', inputs }
}
