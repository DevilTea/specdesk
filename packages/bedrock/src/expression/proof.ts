// 證明層（D345 第 1–3 點）：對一份驗證過的定義判斷「對所有合法輸入都成立」的主張。先用區間分析，證不出再翻成整數線性
// 公式，問「否定有沒有解」：沒有解就是證明，有解就是反例。處理不了（非線性、list 沒有上限、預算用完）時回報沒有完成和原因，
// 不放寬。
//
// 主張只算求值成功的輸入：求值失敗（除以 0、引用的公式超出宣告的範圍、超過求值的上限）的輸入不算反例。公式自己的值超出
// 宣告的範圍是 `range` 要回答的事，除以 0 和引用的公式超出範圍是 `defined` 要回答的事；超過求值的上限（位數、work、list 的
// 筆數）是工具的限制，不在任何主張的範圍裡，`proved` 不保證那些輸入求得出值。反例一律先用求值器跑過一次，結果和主張的否定
// 一致才回報。
import type { UsedBudget } from '../core/linear-integer'
import type { DeepReadonly, SourcePath } from '../core/types'
import type { Exact } from './arithmetic'
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { DerivedProperty } from './derive'
import type { Encoding } from './linear'
import type { OwnReads } from './own-reads'
import type { RangeAnalysis, ValueRange } from './ranges'
import type { NumericExpressionType } from './time'
import type { ExpressionDiagnostic, ExpressionFollowUpClaim, ExpressionInputs, ExpressionInputValue, ExpressionItemResult, ExpressionListType, ExpressionPredicate, ExpressionScalarType, ExpressionValueType } from './types'
import { canonicalDecimal } from '../core/lattice'
import { allOf, conjunction, formulaSize, negate, solveIntegerFormula } from '../core/linear-integer'
import { proofProbe } from '../core/proof-probe'
import { compare, exact, format } from './arithmetic'
import { diagnostic, getCompiled } from './definition'
import { deriveProperty } from './derive'
import { evaluateExpression, evaluateExpressionFollowUp, evaluateExpressionProperty, evaluatePropertyDefined } from './evaluation'
import { followUpGoals } from './follow-up'
import { encodeExpression, Unsupported } from './linear'
import { cellType, linkedNouns } from './lists'
import { originalDiagnostic, originalInputs, ownReads } from './own-reads'
import { shortestText } from './pattern'
import { AUDIT_FAILED, AUDIT_UNFINISHED, auditProof } from './proof-audit'
import { rangesOf } from './ranges'
import { onlyIfOf } from './records'
import { numericBound, shownNumber, timeOf } from './time'

/**
 * 要證明的主張；`assume` 是前提（一個 Predicate 的名稱），只看前提求值成功而且成立的輸入。
 * - `always`、`never`：這個 Predicate 求得出值時一定成立、一定不成立。只給名稱（字串）時是 `always`。
 * - `range`：這個公式的運算式求得出值時，值一定在公式宣告的範圍裡。
 * - `defined`：這個公式或 Predicate 的求值不會因為除以 0、讀到沒有的值、超出宣告的範圍或 `collect` 並列而失敗。問性質時，是前提成立、第二組輸入合法的時候，`followUp` 和 `holds` 都求得出值：
 *   `property` 證明的是「求得出時成立」，要知道是不是每一組都求得出就另外問這個。前提求不出值的輸入不算（和 `given` 不同）。
 * - `given`：這個公式、Predicate 或性質（前提、`followUp` 和 `holds`）的求值不會讀到沒有的值（D498 (1)）。證明證的是更強的「求值不會失敗」；因為別的
 *   原因失敗時證不出來，由抽樣找。`own` 是只問它自己直接讀到的：它引用的公式和 Predicate 讀到沒有的值時當成有值（own-reads.ts）；不寫時停在求值先
 *   遇到的那一個，可能在引用的定義裡。內部用：`own` 是公式的名稱時，那幾個公式也算它自己的。
 * - `settled`：這個公式、Predicate 或性質的求值不會因為 `collect` 並列第一的幾筆結果不同（`ORDER_TIED`）而失敗。證明的做法、`own` 的意思都和 `given` 相同：`own` 時引用的定義裡的
 *   並列當成選了其中一筆。
 * - `divided`：這個 Predicate 自己寫的除法不會除以 0（D540）。先遇到別的失敗也不影響：它引用的公式和 Predicate 求不出值時當成有值，自己讀到沒有的值時也當成有值，
 *   並列當成選了其中一筆，所以寫的順序不影響結果（own-reads.ts）。前提求不出值的輸入不算。引用的定義裡的除法不算它的。
 * - `property`：定義裡的這個性質成立（D361）：前提成立、第二組輸入在名詞的範圍裡、`holds` 求得出值時，`holds` 一定成立。
 *   前提寫在性質裡，不另外給 `assume`。
 * - `vacuous`：這個性質沒有任何輸入走得到 `holds`（前提不成立、第二組輸入超出範圍或求值失敗）。「反例」是一組走得到的
 *   輸入。
 * - `fits`、`linked`：這個性質的 `followUp` 算出來的第二組輸入合法（{@link ExpressionFollowUpClaim}）。反例附上不合法的地方。
 */
export type ExpressionClaim
	= | string
		| { readonly kind: 'always' | 'never', readonly predicate: string, readonly assume?: string }
		| { readonly kind: 'range', readonly formula: string, readonly assume?: string }
		| { readonly kind: 'defined', readonly formula: string, readonly assume?: string }
		| { readonly kind: 'defined', readonly predicate: string, readonly assume?: string }
		| { readonly kind: 'defined', readonly property: string }
		| { readonly kind: 'given' | 'settled', readonly formula: string, readonly assume?: string, readonly own?: boolean | readonly string[] }
		| { readonly kind: 'given' | 'settled', readonly predicate: string, readonly assume?: string, readonly own?: boolean }
		| { readonly kind: 'given' | 'settled', readonly property: string, readonly own?: boolean }
		| { readonly kind: 'divided', readonly predicate: string, readonly assume?: string }
		| { readonly kind: 'property' | 'vacuous', readonly property: string }
		| ExpressionFollowUpClaim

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
	/** 公式展開之後的節點數；巢狀的逐筆運算邊展開邊數，超過就停。 */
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
 * 沒有 `maxItems`；`budget` 是預算用完；`unconfirmed` 是找到的反例用求值器跑不出一致的結果（例如超過求值的上限）；
 * `unsupported` 是性質的第二次求值沿 ref 讀、而經過的 ref 或讀到的 list 被 `followUp` 改了（D467 (3)）。
 */
export type ExpressionProofIncompleteReason = 'invalid' | 'nonlinear' | 'unbounded-list' | 'budget' | 'unconfirmed' | 'unsupported'

export type ExpressionProofResult
	= | { status: 'proved', method: ExpressionProofMethod }
		/** `inputs` 是主張用到的名詞的一組合法輸入，數值是正規的十進位字串。 */
		| { status: 'counterexample', method: ExpressionProofMethod, inputs: ExpressionInputs }
		| { status: 'incomplete', reason: ExpressionProofIncompleteReason, method?: ExpressionProofMethod, diagnostics: readonly ExpressionDiagnostic[] }

/**
 * 值域：數值是閉區間（正規的十進位字串，沒有寫的一端是無界），duration、instant 的兩端寫 ISO 8601，boolean 是可能的真假，
 * enum 是可能的值，text 是可能的值（知道時才有），集合是可以放進去的值。
 */
export type ExpressionValueRange = (
	| { type: 'number', min?: string, max?: string }
	| { type: 'duration' | 'instant', min?: string, max?: string }
	| { type: 'boolean', mayBeTrue: boolean, mayBeFalse: boolean }
	| { type: 'enum', values: readonly string[] }
	| { type: 'text', values?: readonly string[] }
	| { type: 'set', values: readonly string[] }
	/** 文字、整數、識別值的集合：每一個值的值域。 */
	| { type: 'set', of: ExpressionValueRange }
	/** 裡面的清單，或清單公式的結果：不分析有哪幾筆。 */
	| { type: 'list' }
	/** 每個欄位各自的值域。 */
	| { type: 'record', fields: Readonly<Record<string, ExpressionValueRange>> }
) & {
	/** 有值時的值域；`optional` 的公式可能沒有值時是 true（D498 (1)）。 */
	mayBeAbsent?: true
}

export type ExpressionRangesResult
	= | { success: true, formulas: Readonly<Record<string, ExpressionValueRange>>, predicates: Readonly<Record<string, { mayBeTrue: boolean, mayBeFalse: boolean }>> }
		| { success: false, diagnostics: readonly ExpressionDiagnostic[] }

/** 讀進來的主張。 */
export interface ClaimTarget {
	readonly kind: 'always' | 'never' | 'range' | 'defined' | 'given' | 'settled' | 'divided' | 'property' | 'vacuous' | 'fits' | 'linked'
	readonly formula?: string
	readonly predicate?: string
	readonly assume?: string
	readonly property?: string
	/** `linked` 問的名詞。 */
	readonly noun?: string
}

/**
 * 要解的問題：在 `compiled`（原本的定義，或性質改寫出來的定義）上，`assume` 都成立、`require` 都求值成功時，
 * `formula` 或 `predicate` 的主張成立。
 */
export interface Goal {
	readonly compiled: CompiledExpression
	readonly kind: 'always' | 'never' | 'range' | 'defined'
	readonly formula?: string
	readonly predicate?: string
	readonly assume: readonly string[]
	readonly require: readonly string[]
	/** 主張在作者寫的定義裡的位置。 */
	readonly subject: SourcePath
	readonly locate: (path: SourcePath) => SourcePath
	/** 改寫不出來的地方（{@link DerivedProperty} 的 `unsupported`）：有的時候不證明。 */
	readonly unsupported?: { readonly path: SourcePath, readonly message: string }
	/** 找到的輸入不是主張的反例時，再加上這些前提問一次。 */
	readonly stricter?: readonly string[]
	/** 比較好證的寫法：每一個都證得出來時，這個問題就成立；證不出來不代表什麼。 */
	readonly simpler?: readonly Goal[]
	/** 限定大小的證明另外要碰得到的地方：不是數值的比較，看不出門檻。 */
	readonly touch?: readonly ExpressionPredicate[]
}

/**
 * 一組輸入對一個主張的結果：`counterexample` 是主張不成立；`holds` 是成立；`unmet` 是前提不成立；`discarded` 是性質的
 * 第二組輸入超出範圍；`failed` 是求值失敗（主張不把它當反例時）；`limited` 是超過求值的上限。
 */
export type ClaimOutcome = 'counterexample' | 'holds' | 'unmet' | 'discarded' | 'failed' | 'limited'
export interface ClaimCheck {
	readonly outcome: ClaimOutcome
	readonly diagnostic?: ExpressionDiagnostic
	/** 性質的第二組輸入。 */
	readonly followUp?: ExpressionInputs
}

function decimal(value: Exact): string {
	return canonicalDecimal(format(value, value.scale))
}

function shown(range: ValueRange, type: ExpressionScalarType): ExpressionValueRange {
	if (range.kind === 'number') {
		const time = timeOf(type)
		// instant 的公式求得出值時一定在能寫的範圍裡（refined 的值域和宣告的範圍取交集）。
		const end = (value: Exact): string => shownNumber(time, decimal(value))!
		return { type: time ?? 'number', ...(range.lower ? { min: end(range.lower) } : {}), ...(range.upper ? { max: end(range.upper) } : {}) }
	}
	if (range.kind === 'boolean')
		return { type: 'boolean', mayBeTrue: range.mayBeTrue, mayBeFalse: range.mayBeFalse }
	if (range.kind === 'text')
		return { type: 'text', ...(range.values ? { values: range.values } : {}) }
	// 公式一定沒有值時值域是宣告的範圍（ranges.ts），所以這裡不會是 `none`。
	const { kind, values } = range as Exclude<ValueRange, { kind: 'number' | 'boolean' | 'text' | 'none' }>
	return kind === 'enum' ? { type: 'enum', values } : { type: 'set', values }
}

/** 清單公式每一筆的一個欄位的值域。 */
export function itemRange(compiled: CompiledExpression, formula: string, field: string): ExpressionValueRange {
	return shown(rangesOf(compiled, 'refined').lists.get(formula)!.cells[field]!.value, cellType(compiled.definition, compiled.definition.formulas![formula]!.type as ExpressionListType, field))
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
		formulas[name] = analysis.lists.has(name) ? { type: 'list' } : { ...shown(formula.value, compiled.definition.formulas![name]!.type as ExpressionScalarType), ...(formula.mayBeAbsent ? { mayBeAbsent: true } : {}) }
	const predicates: Record<string, { mayBeTrue: boolean, mayBeFalse: boolean }> = Object.create(null)
	for (const [name, { range }] of analysis.predicates)
		predicates[name] = { mayBeTrue: range.mayBeTrue, mayBeFalse: range.mayBeFalse }
	return { success: true, formulas, predicates }
}

/** 只問求值會不會因為某一種原因失敗的主張，和那個原因。 */
const FAILURE_CLAIMS = { given: 'VALUE_ABSENT', settled: 'ORDER_TIED', divided: 'DIVISION_BY_ZERO' } as const
type FailureClaim = keyof typeof FAILURE_CLAIMS
export function asksFailure(kind: unknown): kind is FailureClaim {
	return kind === 'given' || kind === 'settled' || kind === 'divided'
}

/** 問第二組輸入合不合法的主張（{@link ExpressionFollowUpClaim}）。 */
export function asksFollowUp(kind: unknown): kind is ExpressionFollowUpClaim['kind'] {
	return kind === 'fits' || kind === 'linked'
}

/** `fits`、`linked` 寫得對不對：性質要有 `followUp`，`linked` 的名詞要有 ref，而且不是只屬於來源輸入的。 */
function followUpClaimIssue({ definition }: CompiledExpression, property: string, noun: unknown, kind: 'fits' | 'linked'): ExpressionDiagnostic | undefined {
	const { followUp, sourceOnly } = definition.properties![property]!
	if (!followUp)
		return diagnostic('QUERY_INVALID', ['properties', property], `The property ${JSON.stringify(property)} has no followUp, so there is no second set of inputs to check`)
	if (kind === 'fits')
		return undefined
	if (typeof noun !== 'string' || linkedNouns(definition, noun).length === 0)
		return diagnostic('QUERY_INVALID', ['nouns', String(noun)], `${JSON.stringify(noun)} is not a noun that holds refs`)
	return sourceOnly?.includes(noun)
		? diagnostic('QUERY_INVALID', ['nouns', noun], `${JSON.stringify(noun)} belongs only to the source inputs (sourceOnly), so its refs are not checked after the followUp`)
		: undefined
}

export function readClaim(compiled: CompiledExpression, claim: unknown): ClaimTarget | ExpressionDiagnostic {
	const known = (kind: 'formulas' | 'predicates' | 'properties', name: unknown): ExpressionDiagnostic | undefined =>
		typeof name === 'string' && Object.hasOwn(compiled.definition[kind] ?? {}, name)
			? undefined
			: diagnostic('QUERY_INVALID', [kind, String(name)], `Unknown ${kind === 'formulas' ? 'formula' : kind === 'predicates' ? 'predicate' : 'property'} ${JSON.stringify(name)}`)
	// 不是物件的主張當成 Predicate 的名稱。
	if (typeof claim !== 'object' || claim === null)
		return known('predicates', claim) ?? { kind: 'always', predicate: claim as string }
	const { kind, formula, predicate, assume, property, noun } = claim as Record<string, unknown>
	if (asksFollowUp(kind))
		return known('properties', property) ?? followUpClaimIssue(compiled, property as string, noun, kind) ?? { kind, property: property as string, ...(kind === 'linked' ? { noun: noun as string } : {}) }
	if (kind === 'property' || kind === 'vacuous' || ((kind === 'defined' || kind === 'given' || kind === 'settled') && property !== undefined))
		return known('properties', property) ?? { kind, property: property as string }
	const onFormula = kind === 'range' || ((kind === 'defined' || kind === 'given' || kind === 'settled') && formula !== undefined)
	if (kind !== 'always' && kind !== 'never' && kind !== 'range' && kind !== 'defined' && !asksFailure(kind))
		return diagnostic('QUERY_INVALID', [], `Unknown claim kind ${JSON.stringify(kind)}`)
	if (kind === 'divided' && predicate === undefined)
		return diagnostic('QUERY_INVALID', [], 'The claim divided is about a predicate')
	const issue = (onFormula ? known('formulas', formula) : known('predicates', predicate)) ?? (assume === undefined ? undefined : known('predicates', assume))
	if (issue)
		return issue
	return {
		kind,
		...(onFormula ? { formula: formula as string } : { predicate: predicate as string }),
		...(assume === undefined ? {} : { assume: assume as string }),
	}
}

/** 帶 `own` 的 `given`、`settled`，和 `divided`：在改寫出來的定義上問（{@link ownReads}）。別的主張、不合法的主張是 undefined，照原本的路走。 */
export function askedOwn(handle: ValidatedExpressionDefinition, claim: ExpressionClaim): OwnReads | undefined {
	const compiled = getCompiled(handle)
	if (!compiled || typeof claim !== 'object' || claim === null || !asksFailure(claim.kind) || compiled.copies)
		return undefined
	const own = 'own' in claim ? claim.own : claim.kind === 'divided'
	const target = own ? readClaim(compiled, claim) : undefined
	return !target || 'code' in target ? undefined : ownReads(compiled, Array.isArray(own) ? own as readonly string[] : [], { ...target, kind: claim.kind })
}

export function readProofLimits(options: Partial<ExpressionProofLimits> | undefined): ExpressionProofLimits {
	const limits = { ...DEFAULT_EXPRESSION_PROOF_LIMITS, ...options }
	for (const key of Object.keys(DEFAULT_EXPRESSION_PROOF_LIMITS) as (keyof ExpressionProofLimits)[]) {
		if (!Number.isSafeInteger(limits[key]) || limits[key] < 0)
			throw new RangeError(`Invalid expression proof limit: ${key}.`)
	}
	return limits
}

/**
 * 主張換成要解的問題，每一個都證得出來才是證明：性質和「走不走得到」在改寫出來的定義上問，其他的直接在原本的定義上問。性質的 `given`、`settled` 照求值的
 * 順序分成三個：前提、`followUp`、`holds`；`defined` 不問前提。
 */
export function goalsOf(compiled: CompiledExpression, target: ClaimTarget): readonly [Goal, ...Goal[]] {
	if (asksFollowUp(target.kind))
		return followUpGoals(compiled, target).goals
	if (target.property === undefined || !(target.kind === 'defined' || asksFailure(target.kind)))
		return [goalOf(compiled, asksFailure(target.kind) ? { ...target, kind: 'defined' } : target)]
	const derived = deriveProperty(compiled, target.property, true)
	const shared = { compiled: derived.compiled, kind: 'defined' as const, subject: ['properties', target.property], locate: derived.locate }
	const first = derived.assume.filter(name => name.endsWith('#assume'))
	const holds: Goal = { ...shared, predicate: derived.holds, assume: derived.assume, require: derived.require, ...(derived.unsupported ? { unsupported: derived.unsupported } : {}) }
	const steps: readonly Goal[] = derived.steps === undefined ? [] : [{ ...shared, predicate: derived.steps, assume: first, require: [] }]
	if (target.kind !== 'defined')
		return [holds, ...first.map((name): Goal => ({ ...shared, predicate: name, assume: [], require: [] })), ...steps]
	// 前提讀清單或把變數相乘時解不出來，但求不求得出值多半和前提無關，先不看前提試一次：第二組輸入也是合法的輸入，`holds` 是第二次求值的一個 Predicate 時，它在任何合法的輸入上都求得出就夠了。
	// 例外是只屬於來源輸入的 ref：改過之後可以指不到，沿它讀求不出值。
	const { holds: written, sourceOnly = [] } = compiled.definition.properties![target.property]!
	const dangling = derived.unsupported !== undefined || sourceOnly.some(noun => linkedNouns(compiled.definition, noun).length > 0)
	const anywhere: readonly Goal[] | undefined = !dangling && 'predicate' in written ? [{ compiled, kind: 'defined', predicate: written.predicate, assume: [], require: [], subject: shared.subject, locate: path => path }] : undefined
	return [
		{ ...holds, ...(anywhere ? { simpler: anywhere } : {}) },
		...steps.map((goal): Goal => first.length === 0 ? goal : { ...goal, simpler: [{ ...goal, assume: [] }] }),
	]
}

export function goalOf(compiled: CompiledExpression, target: ClaimTarget): Goal {
	if (target.kind === 'property' || target.kind === 'vacuous') {
		const derived = deriveProperty(compiled, target.property!)
		return {
			compiled: derived.compiled,
			kind: target.kind === 'property' ? 'always' : 'never',
			predicate: target.kind === 'property' ? derived.holds : derived.reached,
			assume: derived.assume,
			require: derived.require,
			subject: ['properties', target.property!],
			locate: derived.locate,
			...(derived.unsupported ? { unsupported: derived.unsupported } : {}),
		}
	}
	return {
		compiled,
		kind: target.kind as Goal['kind'],
		...(target.formula === undefined ? { predicate: target.predicate! } : { formula: target.formula }),
		assume: target.assume === undefined ? [] : [target.assume],
		require: [],
		subject: target.formula === undefined ? ['predicates', target.predicate!] : ['formulas', target.formula],
		locate: path => path,
	}
}

/** 區間分析證得出來嗎。前提不看：沒有前提都成立，有前提當然也成立。 */
function provedByRanges(analysis: RangeAnalysis, target: Goal): boolean {
	switch (target.kind) {
		case 'always':
			return !analysis.predicates.get(target.predicate!)!.range.mayBeFalse
		case 'never':
			return !analysis.predicates.get(target.predicate!)!.range.mayBeTrue
		case 'range': {
			const { within, allowed } = analysis.formulas.get(target.formula!)!
			return within && allowed
		}
		case 'defined':
			return !(target.formula === undefined ? analysis.predicates.get(target.predicate!)! : analysis.formulas.get(target.formula)!).mayFail
	}
}

/** 一個條件一定要成立的幾個部分：`all` 攤開，直接引用另一個 Predicate 時看它的內容。 */
function partsOf(compiled: CompiledExpression, root: DeepReadonly<ExpressionPredicate>): readonly DeepReadonly<ExpressionPredicate>[] {
	const parts: DeepReadonly<ExpressionPredicate>[] = []
	const stack = [root]
	/** 引用過的 Predicate：同一個看一次就好，層層引用也不會變成 2 的次方。 */
	const seen = new Set<string>()
	while (stack.length > 0) {
		const part = stack.pop()!
		if ('predicate' in part) {
			if (!seen.has(part.predicate))
				stack.push(compiled.definition.predicates![part.predicate]!.predicate)
			seen.add(part.predicate)
		}
		else if (part.op === 'all') {
			stack.push(...part.args)
		}
		else {
			parts.push(part)
		}
	}
	return parts
}

/**
 * 條件的寫法，拿來比兩個條件是不是同一個：物件的 key 排好，逐筆運算的代號（`as` 和讀它的 `of`、`position`、`at`）換成第幾個出現的。代號只是名字，照同一個規則一對一換掉不會改變意思。
 */
function writtenAs(root: DeepReadonly<ExpressionPredicate>): string {
	const names = new Map<string, number>()
	return JSON.stringify(root, (key, value: unknown) => {
		if (typeof value === 'string' && ['as', 'of', 'position', 'at'].includes(key)) {
			names.set(value, names.get(value) ?? names.size)
			return names.get(value)
		}
		return typeof value === 'object' && value !== null && !Array.isArray(value)
			? Object.fromEntries(Object.entries(value)
					.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
			: value
	})
}

/**
 * 主張的每個部分都原樣寫在前提裡：前提成立時它就成立，不用解。操作沒有改到不變量讀的名詞時就是這樣。在改寫出來的定義上比，第二次求值讀到改過的名詞的已經換成複本，不會和第一次的當成同一個。
 * 寫法不同只是認不出來，照常去解。
 */
function restates({ compiled, kind, predicate, assume }: Goal): boolean {
	if (kind !== 'always' || assume.length === 0)
		return false
	const given = new Set(assume.flatMap(name => partsOf(compiled, { predicate: name }))
		.map(writtenAs))
	return partsOf(compiled, { predicate: predicate! })
		.every(part => given.has(writtenAs(part)))
}

/** 一個名詞合法的預設值：數值是範圍裡最靠近 0 的，boolean 是 false，enum 是第一個值，list 是空的。 */
export function defaultInput(type: DeepReadonly<ExpressionValueType>): ExpressionInputValue {
	switch (type.type) {
		case 'boolean':
			return false
		case 'enum':
			return type.values[0]!
		case 'list':
		case 'set':
			return []
		case 'text':
			return type.pattern === undefined ? '' : shortestText(type.pattern)
		default: {
			const min = numericBound(type as NumericExpressionType, 'min')
			const max = numericBound(type as NumericExpressionType, 'max')
			return shownNumber(timeOf(type), min !== undefined && compare(exact(min), exact('0')) > 0 ? min : max !== undefined && compare(exact(max), exact('0')) < 0 ? max : '0')!
		}
	}
}

/**
 * 證明層找到的輸入只有編碼用到的名詞，其餘的 `nouns` 補上合法的預設值；外層的 `record` 沒有給、或 `onlyIf` 的條件不成立時沒有值（types.ts 的 {@link ExpressionWithin}）。
 */
export function completed(compiled: CompiledExpression, nouns: readonly string[], found: ExpressionInputs): ExpressionInputs {
	const inputs: Record<string, ExpressionInputValue> = {}
	const fill = (noun: string): ExpressionInputValue => {
		if (Object.hasOwn(inputs, noun))
			return inputs[noun]!
		const { type } = compiled.definition.nouns[noun]!
		const { within } = type as ExpressionScalarType
		const condition = type.type === 'list' ? undefined : onlyIfOf(type)
		const lacking = (): boolean => (within !== undefined && fill(within) === null) || (condition !== undefined && !condition.values.includes(fill(condition.key) as string))
		return inputs[noun] = Object.hasOwn(found, noun) ? found[noun]! : lacking() ? null : defaultInput(type)
	}
	nouns.forEach(fill)
	return inputs
}

/** 主張求值時要給的名詞。 */
export function claimNouns(compiled: CompiledExpression, target: ClaimTarget): readonly string[] {
	if (target.noun !== undefined)
		return [...new Set([...compiled.properties.get(target.property!)!, ...linkedNouns(compiled.definition, target.noun)])].sort()
	if (target.property !== undefined)
		return compiled.properties.get(target.property)!
	const { formulas, predicates } = compiled.dependencies
	return [...new Set([
		...(target.formula === undefined ? predicates[target.predicate!]! : formulas[target.formula]!).transitiveNouns,
		...(target.assume === undefined ? [] : predicates[target.assume]!.transitiveNouns),
	])].sort()
}

/** 求不出值的原因；求值的上限不算。 */
const UNDEFINED: ReadonlySet<string> = new Set(['RESULT_OUT_OF_RANGE', 'DIVISION_BY_ZERO', 'VALUE_ABSENT', 'ORDER_TIED'])

/**
 * 用求值器看一組輸入對主張的結果，這是主張的定義：證明層找到的反例和抽樣的每個樣本都由它判定。`inputs` 要有
 * `claimNouns` 列的名詞。
 */
export function checkClaim(handle: ValidatedExpressionDefinition, target: ClaimTarget, inputs: ExpressionInputs): ClaimCheck {
	const failure = (item: ExpressionDiagnostic): ClaimCheck => ({ outcome: item.code === 'EVALUATION_LIMIT' ? 'limited' : 'failed', diagnostic: item })
	if (asksFollowUp(target.kind)) {
		const result = evaluateExpressionFollowUp(handle, { kind: target.kind, property: target.property!, ...(target.noun === undefined ? {} : { noun: target.noun }) } as ExpressionFollowUpClaim, inputs)
		if (!result.success)
			return { outcome: 'limited', diagnostic: result.diagnostics[0]! }
		const { outcome, followUp } = result
		return {
			outcome: outcome === 'violated' ? 'counterexample' : outcome === 'failed' ? failure(result.diagnostic).outcome : outcome,
			...('diagnostic' in result ? { diagnostic: result.diagnostic } : {}),
			...(followUp ? { followUp } : {}),
		}
	}
	if (target.property !== undefined) {
		const result = target.kind === 'defined' ? evaluatePropertyDefined(handle, target.property, inputs) : evaluateExpressionProperty(handle, target.property, inputs)
		if (!result.success)
			return { outcome: 'limited', diagnostic: result.diagnostics[0]! }
		const followUp = result.followUp ? { followUp: result.followUp } : {}
		if (result.outcome === 'failed' || result.outcome === 'discarded') {
			if (target.kind === 'defined' || asksFailure(target.kind))
				return { outcome: result.outcome === 'discarded' ? 'discarded' : failureOutcome(target.kind, result.diagnostic), diagnostic: result.diagnostic, ...followUp }
			const outcome = result.outcome === 'failed' ? failure(result.diagnostic).outcome : 'discarded'
			// 「走不走得到」只問有沒有走到 `holds`：前提不成立、捨棄和求值失敗都是沒走到。
			return { outcome: target.kind === 'vacuous' && outcome !== 'limited' ? 'holds' : outcome, diagnostic: result.diagnostic, ...followUp }
		}
		if (target.kind === 'defined' || asksFailure(target.kind))
			return { outcome: result.outcome === 'unmet' ? 'unmet' : 'holds', ...followUp }
		if (target.kind === 'vacuous')
			return { outcome: result.outcome === 'unmet' ? 'holds' : 'counterexample', ...followUp }
		return { outcome: result.outcome === 'violated' ? 'counterexample' : result.outcome, ...followUp }
	}
	const result = evaluateExpression(handle, inputs, {
		formulas: target.formula === undefined ? [] : [target.formula],
		predicates: [...(target.predicate === undefined ? [] : [target.predicate]), ...(target.assume === undefined ? [] : [target.assume])],
	})
	if (!result.success)
		return { outcome: 'limited', diagnostic: result.diagnostics[0]! }
	if (target.assume !== undefined) {
		// 前提求值失敗的輸入不在主張的範圍裡，和前提不成立一樣。
		const assumed = result.predicates[target.assume]!
		if (assumed.status === 'failed')
			return { outcome: assumed.diagnostic.code === 'EVALUATION_LIMIT' ? 'limited' : 'unmet', diagnostic: assumed.diagnostic }
		if (!assumed.value)
			return { outcome: 'unmet' }
	}
	const item: ExpressionItemResult<unknown> = target.formula === undefined ? result.predicates[target.predicate!]! : result.formulas[target.formula]!
	if (item.status === 'value') {
		const refuted = (target.kind === 'always' && item.value === false) || (target.kind === 'never' && item.value === true)
		return { outcome: refuted ? 'counterexample' : 'holds' }
	}
	const { code, path } = item.diagnostic
	// `divided` 只算自己寫的除法，引用的定義裡的（改寫時換不掉的）是別的原因。
	if (target.kind === 'divided' && code === FAILURE_CLAIMS.divided && !(path[0] === 'predicates' && path[1] === target.predicate))
		return { outcome: 'failed', diagnostic: item.diagnostic }
	if (asksFailure(target.kind))
		return { outcome: failureOutcome(target.kind, item.diagnostic), diagnostic: item.diagnostic }
	const refuted = target.kind === 'range'
		? code === 'RESULT_OUT_OF_RANGE' && path.length === 2 && path[1] === target.formula
		: target.kind === 'defined' && UNDEFINED.has(code)
	return refuted ? { outcome: 'counterexample', diagnostic: item.diagnostic } : failure(item.diagnostic)
}

/** 只問一種原因的主張：求值因為那個原因失敗是反例，別的原因失敗不是。`defined`（性質）每一種都算，包括沿只屬於來源輸入的 ref 讀到已經移除的筆（`INPUT_INVALID`）；求值的上限不算。 */
function failureOutcome(kind: FailureClaim | 'defined', { code }: ExpressionDiagnostic): ClaimOutcome {
	return code === 'EVALUATION_LIMIT' ? 'limited' : kind === 'defined' || code === FAILURE_CLAIMS[kind] ? 'counterexample' : 'failed'
}

/**
 * 收下還沒做的核對：給了它，證出來時不核對，把核對交出去（回傳過了沒有），由呼叫端決定什麼時候做、要不要做。這時核對用的工作量不算進主張的預算，`costly` 的（{@link Encoding}）照舊有自己的上限。
 */
export type AuditLater = (audit: () => boolean) => void

/** 一次搜尋找到什麼：`unsat` 是沒有解，`sat` 附找到的輸入，`unknown` 是預算用完，`large` 是公式太大，`unsupported` 是翻不成線性公式。 */
type Found
	= | { readonly kind: 'unsat' } | { readonly kind: 'unknown' } | { readonly kind: 'large' }
		| { readonly kind: 'sat', readonly inputs: ExpressionInputs }
		| { readonly kind: 'unsupported', readonly why: Pick<Unsupported, 'reason' | 'path' | 'message'> }

/** 找過的一次搜尋；`used` 是用掉的預算（沒有解到時沒有），`costly` 見 {@link Encoding}。 */
interface Searched {
	readonly limits: ExpressionProofLimits
	readonly found: Found
	readonly used?: UsedBudget
	readonly costly: boolean
}

/** 核對過的結果，和核對用掉的預算（照回報的順序）。 */
interface Audited {
	readonly answer: ReturnType<typeof auditProof>
	readonly used: readonly UsedBudget[]
}

/**
 * 在同一份定義上找過和核對過的。同一個問題會問好幾次：「求值不失敗」、「會不會讀到沒有的值」和「會不會並列」問的都是求值會不會失敗，前提碰不碰得到也會重問；限定大小的證明最後的核對沒過時，同樣的大小
 * 也要再走一次。搜尋和核對的結果只看定義、問題、大小和預算，所以記著的和重算的一定相同；用掉的預算照樣回報，共用一份預算的呼叫端看不出差別。只留結果，不留編碼（一份可以有好幾 MB）。
 */
interface Known {
	/** 同一個問題用不同的預算找過的都留著：先用小的再用大的，下一個主張也是這個順序。 */
	readonly searches: Map<string, Searched[]>
	readonly audits: Map<string, Audited>
}
const knowns = new WeakMap<CompiledExpression, Known>()
function knownOf(compiled: CompiledExpression): Known {
	const known = knowns.get(compiled) ?? { searches: new Map(), audits: new Map() }
	knowns.set(compiled, known)
	return known
}

/** 輸入的複本；這裡不依賴執行環境，沒有 `structuredClone`。 */
function copied<T>(value: T): T {
	if (Array.isArray(value))
		return value.map(copied) as T
	return typeof value === 'object' && value !== null
		? Object.fromEntries(Object.entries(value)
			.map(([name, item]) => [name, copied(item)])) as T
		: value
}

/** 記著的結果在這份預算下照樣成立：預算相同，或那一次沒有碰到上限、這份預算又放得下它用掉的（搜尋只在超過時才看預算，走的路就一樣）。 */
function sameWithin({ limits: before, used }: Searched, now: ExpressionProofLimits): boolean {
	if (before.maxVariables !== now.maxVariables || before.maxSize !== now.maxSize)
		return false
	return (before.maxNodes === now.maxNodes && before.maxCases === now.maxCases && before.maxWork === now.maxWork)
		|| used === undefined
		|| (!used.capped && used.nodes <= now.maxNodes && used.cases <= now.maxCases && used.work <= now.maxWork)
}

/**
 * 解一個問題：證明（`proved`）、沒有完成（`incomplete`），或一組可能的反例（`candidate`：滿足否定的輸入，只有編碼用到的
 * 名詞；還沒用求值器確認，確認由呼叫端做）。
 */
export function solveGoal(target: Goal, limits: ExpressionProofLimits, size?: number, used?: (budget: UsedBudget) => void, later?: AuditLater): Exclude<ExpressionProofResult, { status: 'counterexample' }> | { status: 'candidate', inputs: ExpressionInputs } {
	if (target.unsupported)
		return { status: 'incomplete', reason: 'unsupported', diagnostics: [diagnostic('PROOF_UNSUPPORTED', target.unsupported.path, target.unsupported.message, 'incomplete')] }
	const { subject } = target
	const start = proofProbe.current?.start
	const incomplete = (reason: ExpressionProofIncompleteReason, code: 'PROOF_UNSUPPORTED' | 'PROOF_LIMIT', path: SourcePath, message: string, method: ExpressionProofMethod = 'linear'): { status: 'incomplete', reason: ExpressionProofIncompleteReason, method: ExpressionProofMethod, diagnostics: readonly ExpressionDiagnostic[] } =>
		({ status: 'incomplete', reason, method, diagnostics: [diagnostic(code, path, message, 'incomplete')] })
	const known = knownOf(target.compiled)
	/** 問的是哪一個問題；位置只用在訊息裡，不算。 */
	const question = [target.kind, target.formula ?? null, target.predicate ?? null, target.assume, target.require, size ?? null]
	/** 核對一次；`encoded` 是證它用的編碼，用區間分析證出來的沒有。`costly` 的看主張剩下多少工作量，其他的不看。 */
	const audit = (key: string, encoded?: { readonly encoding: () => Encoding, readonly costly: boolean }, left?: number): ReturnType<typeof auditProof> => {
		const id = encoded?.costly ? `${key} ${left ?? ''}` : key
		let audited = known.audits.get(id)
		if (!audited) {
			const spent: UsedBudget[] = []
			const answer = auditProof(target, encoded?.encoding(), size, left === undefined ? undefined : { work: left, used: budget => void spent.push(budget) })
			audited = { answer, used: spent }
			known.audits.set(id, audited)
		}
		if (left !== undefined)
			audited.used.forEach(budget => used?.(budget))
		return audited.answer
	}
	/** 證出來之後先核對（proof-audit.ts）；對不上時不能當成證明。 */
	const proved = (method: ExpressionProofMethod, key: string, encoded?: Parameters<typeof audit>[1], spent = 0): ReturnType<typeof solveGoal> => {
		if (later) {
			later(() => audit(key, encoded) === true)
			return { status: 'proved', method }
		}
		const done = start?.('audit')
		const audited = audit(key, encoded, limits.maxWork - spent)
		done?.()
		if (audited === 'unfinished')
			return incomplete('budget', 'PROOF_LIMIT', subject, AUDIT_UNFINISHED, method)
		return audited ? { status: 'proved', method } : incomplete('unconfirmed', 'PROOF_LIMIT', subject, AUDIT_FAILED, method)
	}
	const ranged = start?.('ranges')
	const byRanges = provedByRanges(rangesOf(target.compiled, 'refined'), target)
	ranged?.()
	if (byRanges)
		return proved('interval', JSON.stringify(question))
	if (restates(target))
		return proved('linear', JSON.stringify(question))
	/** 用一種寫法找一次；`bounded` 見 {@link encodeExpression}。`only` 是只看前提（不可能成立時，主張一定成立），或只看主張（沒有前提就成立時，有前提也成立）。 */
	const search = (bounded?: ReadonlySet<string>, only?: 'premises' | 'claim'): ReturnType<typeof solveGoal> => {
		// 不看的那一邊也不翻，它的輔助變數和限制才不會佔預算。
		const [claimed, assume, require] = [only !== 'premises', only === 'claim' ? [] : target.assume, only === 'claim' ? [] : target.require]
		const encode = (): Encoding => {
			const encoded = start?.('encode')
			try {
				return encodeExpression(target.compiled, rangesOf(target.compiled, 'raw'), {
					formulas: [...(claimed && target.formula !== undefined ? [target.formula] : []), ...require],
					predicates: [...(claimed && target.predicate !== undefined ? [target.predicate] : []), ...assume],
				}, limits, bounded, size)
			}
			finally {
				encoded?.()
			}
		}
		/** 剛翻好的編碼；記著的結果沒有，要核對時才再翻一次。 */
		let fresh: Encoding | undefined
		const look = (): Searched => {
			try {
				fresh = encode()
			}
			catch (error) {
				if (!(error instanceof Unsupported))
					throw error
				const { reason, path, message } = error
				return { limits, found: { kind: 'unsupported', why: { reason, path, message } }, costly: false }
			}
			const encoding = fresh
			const { costly } = encoding
			const parts = [
				...encoding.constraints,
				...assume.map(name => allOf(encoding.predicates.get(name)!.truth, encoding.predicates.get(name)!.ok)),
				...require.map(name => encoding.formulas.get(name)!.ok),
			]
			// 要找的是主張的否定：求值成功而且結果相反，或（`defined`）求值失敗。
			if (claimed && target.formula === undefined) {
				const predicate = encoding.predicates.get(target.predicate!)!
				parts.push(target.kind === 'defined' ? negate(predicate.ok) : allOf(predicate.ok, target.kind === 'always' ? negate(predicate.truth) : predicate.truth))
			}
			else if (claimed) {
				const formula = encoding.formulas.get(target.formula!)!
				parts.push(target.kind === 'defined' ? negate(formula.ok) : allOf(formula.bodyOk, negate(formula.inRange)))
			}
			const query = conjunction(parts)
			if (formulaSize(query, limits.maxSize) > limits.maxSize)
				return { limits, found: { kind: 'large' }, costly }
			let spent: UsedBudget | undefined
			const solved = start?.('solve')
			const result = solveIntegerFormula(encoding.variables, query, { nodes: limits.maxNodes, cases: limits.maxCases, work: limits.maxWork }, (budget) => {
				spent = budget
			}, encoding.nested)
			solved?.()
			return { limits, found: result.status === 'sat' ? { kind: 'sat', inputs: encoding.inputs(result.model) } : { kind: result.status }, used: spent!, costly }
		}
		const key = JSON.stringify([...question, bounded ? [...bounded].sort() : null, only ?? null])
		const before = known.searches.get(key) ?? []
		known.searches.set(key, before)
		let searched = before.find(item => sameWithin(item, limits))
		if (!searched) {
			searched = look()
			before.push(searched)
		}
		const { found, used: budget, costly } = searched
		if (found.kind === 'unsupported') {
			const { reason, path, message } = found.why
			return incomplete(reason, reason === 'budget' ? 'PROOF_LIMIT' : 'PROOF_UNSUPPORTED', target.locate([...path]), message)
		}
		if (found.kind === 'large')
			return incomplete('budget', 'PROOF_LIMIT', subject, `The proof needs a formula with more than ${limits.maxSize} nodes`)
		used?.(budget!)
		if (found.kind === 'unsat')
			return proved('linear', key, { encoding: () => fresh ?? encode(), costly }, budget!.work)
		if (found.kind === 'unknown')
			return incomplete('budget', 'PROOF_LIMIT', subject, 'The proof search ran out of budget')
		// 交出去的是複本：呼叫端改了也不會改到記著的。
		return { status: 'candidate', inputs: copied(found.inputs) }
	}
	const result = search()
	// 限定大小時每一份預算都要算進去，用完就停在前一個大小，不換寫法再找。
	if (result.status !== 'incomplete' || result.reason !== 'budget' || size !== undefined)
		return result
	// 用完預算時，用比較寬、比較好解的寫法再找：看的輸入只會更多，所以證得出來照樣成立。只有 text 公式可能放不進宣告的型別時才需要。
	const raw = rangesOf(target.compiled, 'raw')
	const doubtful = Object.entries(target.compiled.definition.formulas ?? {})
		.flatMap(([name, { type }]) => (type.type === 'text' && !raw.formulas.get(name)!.within)
			|| Object.entries(raw.lists.get(name)?.cells ?? {})
				.some(([field, cell]) => !cell.within && cellType(target.compiled.definition, type as ExpressionListType, field).type === 'text')
			? [name]
			: [])
	if (doubtful.length === 0)
		return result
	const bounded = negated(target)
	// 主張只問「求值成功」的公式不寫長度和樣式的限制。找到的輸入可能其實求值失敗，由呼叫端用求值器確認。
	const looser = doubtful.some(name => !bounded.has(name)) ? search(bounded) : result
	if (looser.status === 'proved')
		return looser
	if (target.assume.length + target.require.length > 0) {
		for (const only of ['claim', 'premises'] as const) {
			const again = search(only === 'claim' ? undefined : new Set(), only)
			if (again.status === 'proved')
				return again
		}
	}
	return looser.status === 'candidate' ? looser : result
}

/** 主張的否定會問「求值失敗」的公式：`range` 是那個公式自己，`defined` 是它和它依賴的全部，`always`、`never` 沒有。 */
function negated(target: Goal): ReadonlySet<string> {
	const own = target.formula === undefined ? [] : [target.formula]
	if (target.kind === 'range')
		return new Set(own)
	if (target.kind !== 'defined')
		return new Set()
	const { formulas, predicates } = target.compiled.dependencies
	return new Set([...own, ...(target.formula === undefined ? predicates[target.predicate!]! : formulas[target.formula]!).transitiveFormulas])
}

/**
 * 證明一個主張。結果是證明（`proved`）、反例（`counterexample`，附一組合法輸入）或沒有完成（`incomplete`，附原因）；
 * `method` 是得到結果的方法。同樣的定義、主張和預算一定得到同樣的結果。
 */
export function proveExpression(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: { limits?: Partial<ExpressionProofLimits> } = {}): ExpressionProofResult {
	const limits = readProofLimits(options.limits)
	const own = askedOwn(handle, claim)
	if (own) {
		const result = proveExpression(own.handle, own.claim, options)
		return result.status === 'counterexample'
			? { ...result, inputs: originalInputs(result.inputs) }
			: result.status === 'incomplete' ? { ...result, diagnostics: result.diagnostics.map(originalDiagnostic) } : result
	}
	const compiled = getCompiled(handle)
	if (!compiled)
		return { status: 'incomplete', reason: 'invalid', diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', [], 'Proof requires a validated definition')] }
	const claimed = readClaim(compiled, claim)
	if ('code' in claimed)
		return { status: 'incomplete', reason: 'invalid', diagnostics: [claimed] }
	const goals = goalsOf(compiled, claimed)
	const [target] = goals
	// 「走不走得到」另外看前提：區間分析說前提不可能成立時，就沒有輸入走得到。
	if (claimed.kind === 'vacuous' && target.assume.some(name => !rangesOf(target.compiled, 'refined').predicates.get(name)!.range.mayBeTrue) && auditProof(target))
		return { status: 'proved', method: 'interval' }
	let method: ExpressionProofMethod = 'interval'
	let unproved: Extract<ExpressionProofResult, { status: 'incomplete' }> | undefined
	for (const goal of goals) {
		const result = proveGoal(handle, compiled, claimed, goal, limits)
		if (result.status === 'counterexample')
			return result
		if (result.status === 'incomplete')
			unproved ??= result
		else if (result.method === 'linear')
			method = 'linear'
	}
	return unproved ?? { status: 'proved', method }
}

/**
 * 有沒有輸入檢查得到這個主張：`none` 是證明了一個都沒有（主張這時怎麼問都沒有反例，不能回報成證明），`some` 是找到一組，`unknown` 是都沒有查出來。
 */
export type ExpressionReach = { readonly status: 'none', readonly method: ExpressionProofMethod } | { readonly status: 'some' | 'unknown' }
export function reachOf(handle: ValidatedExpressionDefinition, target: ClaimTarget, limits: Partial<ExpressionProofLimits> | undefined): ExpressionReach {
	if (target.kind === 'property') {
		const nothing = proveExpression(handle, { kind: 'vacuous', property: target.property! }, limits === undefined ? {} : { limits })
		return nothing.status === 'proved' ? { status: 'none', method: nothing.method } : { status: nothing.status === 'counterexample' ? 'some' : 'unknown' }
	}
	const compiled = getCompiled(handle)!
	const solved = solveGoal(followUpGoals(compiled, target).unreached, readProofLimits(limits))
	if (solved.status === 'proved')
		return { status: 'none', method: solved.method }
	const found = solved.status === 'candidate' && ['holds', 'counterexample'].includes(checkClaim(handle, target, completed(compiled, claimNouns(compiled, target), solved.inputs)).outcome)
	return { status: found ? 'some' : 'unknown' }
}

const simple = new WeakMap<Goal, ExpressionProofMethod>()
/**
 * 用比較好證的寫法（{@link Goal} 的 `simpler`）證得出來時的方法；證出來的記著，不用再證。這一個問題照樣拿幾組輸入核對。
 *
 * `bounded` 是限定大小的證明：這種寫法和大小無關，每個大小再試一次只會得到同樣的結果，花的工作量也不在各個大小共用的預算裡，所以只看已經證出來的。
 */
function provedSimply(target: Goal, limits: ExpressionProofLimits, bounded: boolean): ExpressionProofMethod | undefined {
	const known = simple.get(target)
	if (known || bounded || !target.simpler)
		return known
	const results = target.simpler.map(goal => () => solveGoal(goal, limits))
	let method: ExpressionProofMethod = 'interval'
	for (const ask of results) {
		const result = ask()
		if (result.status !== 'proved')
			return undefined
		if (result.method === 'linear')
			method = 'linear'
	}
	if (auditProof(target) !== true)
		return undefined
	simple.set(target, method)
	return method
}

/** 證明主張的一個問題；找到的輸入用求值器確認是主張的反例。 */
export function proveGoal(handle: ValidatedExpressionDefinition, compiled: CompiledExpression, claimed: ClaimTarget, target: Goal, limits: ExpressionProofLimits, size?: number, used?: (budget: UsedBudget) => void, later?: AuditLater): ExpressionProofResult {
	const simply = provedSimply(target, limits, size !== undefined)
	if (simply)
		return { status: 'proved', method: simply }
	const solved = solveGoal(target, limits, size, used, later)
	if (solved.status !== 'candidate')
		return solved
	// 改寫出來的定義可能用不到性質的某個名詞（例如第二組輸入把它換成常數），求值時仍然要給：補上預設值。
	const found = solved.inputs
	const inputs = claimed.property === undefined
		? found
		: completed(compiled, claimNouns(compiled, claimed), found)
	if (checkClaim(handle, claimed, inputs).outcome !== 'counterexample' && target.stricter) {
		const { stricter, ...rest } = target
		return proveGoal(handle, compiled, claimed, { ...rest, assume: [...target.assume, ...stricter] }, limits, size, used, later)
	}
	if (checkClaim(handle, claimed, inputs).outcome !== 'counterexample')
		return { status: 'incomplete', reason: 'unconfirmed', method: 'linear', diagnostics: [diagnostic('PROOF_LIMIT', target.subject, 'A candidate counterexample could not be confirmed by evaluation', 'incomplete')] }
	return { status: 'counterexample', method: 'linear', inputs }
}
