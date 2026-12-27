// 對外的求值、值域、證明和抽樣（D498 (3)）：用到 `record` 的定義在展開之後的上面算（lowering.ts），輸入、結果、反例和診斷換回作者寫的（record-map.ts）。沒有用到
// `record` 的定義直接交給原本的模組，結果完全相同。
import type { DeepReadonly } from '../core/types'
import type { ExpressionBounded } from './bounded-proof'
import type { OnFallback } from './compiled'
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { ExpressionMonotonicityResult } from './monotonicity'
import type { ExpressionClaim, ExpressionProofLimits, ExpressionProofResult, ExpressionRangesResult, ExpressionValueRange } from './proof'
import type { Lowered } from './record-map'
import type { RecordType } from './records'
import type { ExpressionCheckResult, ExpressionSampleCounts, ExpressionSampleResult, ExpressionSamplingOptions } from './sampling'
import type { ExpressionDiagnostic, ExpressionEvaluationRequest, ExpressionEvaluationResult, ExpressionFollowUpClaim, ExpressionFollowUpEvaluation, ExpressionInputs, ExpressionOptional, ExpressionOutputValue, ExpressionPropertyEvaluation, ExpressionPropertyEvaluationRequest, ExpressionReadTarget } from './types'
import type { ExpressionUncertainEvaluation, ExpressionUncertainFollowUp, ExpressionUncertainItem, ExpressionUncertainNext, ExpressionUncertainPropertyEvaluation } from './unknown'
import { compileEvaluation, compileProperty, compileUncertainEvaluation, compileUncertainFollowUp, compileUncertainProperty } from './compiled'
import { diagnostic, getCompiled } from './definition'
import * as evaluation from './evaluation'
import { headOf } from './lists'
import { LIST, MARK, nameOf } from './lowering'
import * as monotonicity from './monotonicity'
import { ITEM } from './open-sets'
import * as proof from './proof'
import { followUpIssue, inputIssues, liftDiagnostic, liftFormula, liftInputs, listOutputs, loweredHandle, lowerInputs, originOf, partsOf, splitName, wholeOf } from './record-map'
import { isListType, isOpenSet, isRecordType, mayLack } from './records'
import * as sampling from './sampling'
import { UNKNOWN_VALUE } from './unknown'

/** 照 key 去掉重複的，留第一個。 */
function distinct<T>(items: readonly T[], key: (item: T) => string): T[] {
	const found = new Map<string, T>()
	for (const item of items) {
		if (!found.has(key(item)))
			found.set(key(item), item)
	}
	return [...found.values()]
}

/**
 * 對一組名詞的值求公式和 Predicate。精確十進位，不經過 JS number。輸入錯誤時整體失敗；個別公式求不出值（除以 0、讀到沒有的值、超出
 * 宣告的範圍、超過 work 上限）時，那一項是 `failed`，其他照算。沒有指定 `request` 時算全部。
 */
export function evaluateExpression(handle: ValidatedExpressionDefinition, inputs: unknown, request: ExpressionEvaluationRequest = {}): ExpressionEvaluationResult {
	const compiled = getCompiled(handle)
	const lowered = compiled?.lowered
	const unknown = compiled ? (request.sourceOnly ?? []).filter(name => typeof name !== 'string' || !Object.hasOwn(compiled.definition.nouns, name)) : []
	if (unknown.length > 0)
		return { success: false, diagnostics: unknown.map(name => diagnostic('QUERY_INVALID', ['sourceOnly', String(name)], `Unknown noun ${JSON.stringify(name)}`)) }
	if (!compiled || !lowered)
		return evaluation.evaluateExpression(handle, inputs, request)
	const { definition } = compiled
	const formulas = request.formulas ?? Object.keys(definition.formulas ?? {})
	const predicates = request.predicates ?? Object.keys(definition.predicates ?? {})
	// 名稱照作者寫的檢查：展開之後的名稱（`f.a`）不是對外的名稱。
	if (formulas.some(name => typeof name !== 'string' || !Object.hasOwn(definition.formulas ?? {}, name)) || predicates.some(name => typeof name !== 'string' || !Object.hasOwn(definition.predicates ?? {}, name)))
		return evaluation.evaluateExpression(handle, {}, request)
	const needed = [...formulas.flatMap(name => compiled.dependencies.formulas[name]!.transitiveNouns), ...predicates.flatMap(name => compiled.dependencies.predicates[name]!.transitiveNouns)]
	const asked = { ...request, formulas: formulas.flatMap(name => partsOf(lowered, name)), predicates }
	return liftEvaluation(compiled, lowered, { formulas, predicates, needed }, inputs, given => evaluation.evaluateExpression(loweredHandle(lowered), given, asked))
}

/** 作者寫的輸入展開之後交給 `evaluate`，結果換回作者寫的。 */
function liftEvaluation(compiled: CompiledExpression, lowered: Lowered, { formulas, predicates, needed }: { readonly formulas: readonly string[], readonly predicates: readonly string[], readonly needed: readonly string[] }, inputs: unknown, evaluate: (inputs: unknown) => ExpressionEvaluationResult, lift = (name: string, formula: (name: string) => ReturnType<typeof liftFormula>) => formula(name)): ExpressionEvaluationResult {
	const given = lowerInputs(compiled, inputs, needed)
	const result = evaluate(given.inputs)
	if (!result.success || given.issues.length > 0)
		return { success: false, diagnostics: inputIssues(lowered, given, result.success ? [] : result.diagnostics) }
	const lists = listOutputs(compiled, inputs)
	/** 三值的求值：有一個不知道，整個公式就不知道（{@link liftUncertain} 接住）。 */
	const known = (target: string): ReturnType<typeof liftFormula> => {
		const item = result.formulas[target] as ExpressionUncertainItem<ExpressionOutputValue>
		if (item.status === 'unknown')
			throw UNKNOWN_VALUE
		return item
	}
	const formula = (name: string): ReturnType<typeof liftFormula> => liftFormula(compiled, lowered, name, known, lists)
	const owner = <T extends ExpressionReadTarget>({ kind, name }: T) => ({ kind, name: writtenName({ kind, name }) }) as T
	return {
		success: true,
		formulas: Object.assign(Object.create(null), Object.fromEntries(formulas.map(name => [name, lift(name, formula)]))),
		predicates: Object.assign(Object.create(null), Object.fromEntries(predicates.map((name) => {
			const item = result.predicates[name]!
			return [name, item.status === 'failed' ? { status: 'failed', diagnostic: liftDiagnostic(lowered, item.diagnostic) } : item]
		}))),
		// 同一個 `if`、同一個比較展開之後可能有好幾份，每一份的結果都一樣；為了展開另外加的不列。裡面的清單，外面不同筆的同一個位置兩邊的值不同時各列一次。
		...(result.comparisons ? { comparisons: distinct(lifted(lowered, result.comparisons), record => JSON.stringify(record)) } : {}),
		...(result.branches ? { branches: distinct(lifted(lowered, result.branches), record => JSON.stringify([record.path, record.branch])) } : {}),
		...(result.reads
			? { reads: distinct(result.reads.map(({ from, to }) => ({ from: owner(from), to: owner(to) }))
					.filter(({ from, to }) => from.kind !== to.kind || from.name !== to.name), read => JSON.stringify([read.from.kind, read.from.name, read.to.kind, read.to.name])) }
			: {}),
	}
}

function lifted<T extends { path: readonly (string | number)[] }>(lowered: Lowered, records: readonly T[]): T[] {
	return records.flatMap((record) => {
		const origin = originOf(lowered, record.path)
		return origin.exact ? [{ ...record, path: origin.path }] : []
	})
}

/**
 * 對一組來源輸入求一個性質（D361）：先求前提，再照 `followUp` 算出第二組輸入（沒列的名詞照抄），最後求 `holds`；
 * `run: "followUp"` 的引用在第二組輸入上另外求值。第二組輸入超出名詞的範圍時是 `discarded`。輸入要寫性質用到的名詞。
 */
export function evaluateExpressionProperty(handle: ValidatedExpressionDefinition, property: string, inputs: unknown, request: ExpressionPropertyEvaluationRequest = {}): ExpressionPropertyEvaluation {
	const compiled = getCompiled(handle)
	const lowered = compiled?.lowered
	const needed = compiled && typeof property === 'string' ? compiled.properties.get(property) : undefined
	if (!compiled || !lowered || !needed)
		return evaluation.evaluateExpressionProperty(handle, property, inputs, request)
	return liftProperty(compiled, lowered, needed, inputs, given => evaluation.evaluateExpressionProperty(loweredHandle(lowered), property, given, request))
}

/** 和 {@link liftEvaluation} 相同，給性質用。 */
function liftProperty(compiled: CompiledExpression, lowered: Lowered, needed: readonly string[], inputs: unknown, evaluate: (inputs: unknown) => ExpressionPropertyEvaluation): ExpressionPropertyEvaluation {
	const given = lowerInputs(compiled, inputs, needed)
	const result = evaluate(given.inputs)
	if (!result.success || given.issues.length > 0)
		return { success: false, diagnostics: inputIssues(lowered, given, result.success ? [] : result.diagnostics) }
	return {
		...result,
		...(result.followUp ? { followUp: liftInputs(compiled, result.followUp) } : {}),
		...('diagnostic' in result ? { diagnostic: followUpIssue(lowered, given, result.diagnostic) } : {}),
		...(result.comparisons ? { comparisons: distinct(lifted(lowered, result.comparisons), record => JSON.stringify(record)) } : {}),
		...(result.reads ? { reads: liftedReads(compiled, result.reads) } : {}),
		...(result.holdsReads ? { holdsReads: distinct(liftedRefs(compiled, result.holdsReads), ({ kind, name }) => JSON.stringify([kind, name])) } : {}),
	} as ExpressionPropertyEvaluation
}

export interface ExpressionCompileOptions {
	/**
	 * 記住讀過的輸入值（每個地方最多 1,024 個）給之後的求值用，走狀態這種值一再重複的時候比較快。記住的值跟著回傳的函式一起留著，所以預設不記；只在用完就丟的函式上打開。
	 */
	readonly remember?: boolean
}
/** {@link compileExpressionEvaluation} 收的要求：不記錄求值的過程。 */
export type ExpressionCompiledRequest = Omit<ExpressionEvaluationRequest, 'comparisons' | 'branches' | 'reads'> & ExpressionCompileOptions

/**
 * 編譯一次、對很多組輸入重複求值：回傳的函式和 `evaluateExpression(handle, inputs, request)` 的結果完全相同（包括求不出值的原因），快很多。要記錄過程（`comparisons`、`branches`、`reads`）
 * 時用 {@link evaluateExpression}，這裡會丟 TypeError。求不出值的診斷是凍結的，好幾次的結果可能共用同一份。
 */
export function compileExpressionEvaluation(handle: ValidatedExpressionDefinition, request: ExpressionCompiledRequest = {}): (inputs: unknown) => ExpressionEvaluationResult {
	return compileEvaluationWith(handle, request)
}

/** 內部用：{@link compileExpressionEvaluation}；`onFallback` 在改用原本的求值器時呼叫。 */
export function compileEvaluationWith(handle: ValidatedExpressionDefinition, request: ExpressionCompiledRequest, onFallback?: OnFallback, unknowns = false): (inputs: unknown) => ExpressionEvaluationResult {
	const recording = (['comparisons', 'branches', 'reads'] as const).filter(key => (request as ExpressionEvaluationRequest)[key])
	if (recording.length > 0)
		throw new TypeError(`A compiled evaluation does not record ${recording.join(', ')}; use evaluateExpression`)
	const compiled = getCompiled(handle)
	const has = (names: Readonly<Record<string, unknown>> | undefined) => (name: unknown) => typeof name === 'string' && Object.hasOwn(names ?? {}, name)
	const definition = compiled?.definition
	const formulas = [...request.formulas ?? Object.keys(definition?.formulas ?? {})]
	const predicates = [...request.predicates ?? Object.keys(definition?.predicates ?? {})]
	const own: ExpressionCompiledRequest = { formulas, predicates, ...(request.sourceOnly ? { sourceOnly: [...request.sourceOnly] } : {}), ...(request.remember ? { remember: true } : {}) }
	// 名稱不對時每一次都是同樣的診斷。
	if (!compiled || !definition || !formulas.every(has(definition.formulas)) || !predicates.every(has(definition.predicates)) || !(own.sourceOnly ?? []).every(has(definition.nouns)))
		return inputs => evaluateExpression(handle, inputs, own)
	// 三值的結果多一種 `unknown`，換回作者寫的方法相同。
	const compile = unknowns ? compileUncertainEvaluation as typeof compileEvaluation : compileEvaluation
	const { lowered } = compiled
	if (!lowered)
		return compile(compiled, own, onFallback)
	const needed = [...formulas.flatMap(name => compiled.dependencies.formulas[name]!.transitiveNouns), ...predicates.flatMap(name => compiled.dependencies.predicates[name]!.transitiveNouns)]
	const evaluate = compile(lowered.compiled, { ...own, formulas: formulas.flatMap(name => partsOf(lowered, name)) }, onFallback)
	return inputs => liftEvaluation(compiled, lowered, { formulas, predicates, needed }, inputs, evaluate, unknowns ? liftUncertain : undefined)
}

/** 結果裡的清單有不知道的值時，整個公式不知道。 */
function liftUncertain<T>(name: string, formula: (name: string) => T): T {
	try {
		return formula(name)
	}
	catch (error) {
		if (error !== UNKNOWN_VALUE)
			throw error
		return { status: 'unknown' } as T
	}
}

/** 編譯一次、對很多組來源輸入重複求一個性質：回傳的函式和 `evaluateExpressionProperty(handle, property, inputs)` 的結果完全相同。診斷和 {@link compileExpressionEvaluation} 一樣是凍結的。 */
export function compileExpressionProperty(handle: ValidatedExpressionDefinition, property: string, options: ExpressionCompileOptions = {}): (inputs: unknown) => ExpressionPropertyEvaluation {
	return compilePropertyWith(handle, property, options)
}

/** 內部用：{@link compileExpressionProperty}；`onFallback` 在改用原本的求值器時呼叫。 */
export function compilePropertyWith(handle: ValidatedExpressionDefinition, property: string, { remember }: ExpressionCompileOptions, onFallback?: OnFallback, unknowns = false): (inputs: unknown) => ExpressionPropertyEvaluation {
	const compiled = getCompiled(handle)
	const needed = compiled && typeof property === 'string' ? compiled.properties.get(property) : undefined
	if (!compiled || !needed)
		return inputs => evaluateExpressionProperty(handle, property, inputs)
	const compile = unknowns ? compileUncertainProperty as typeof compileProperty : compileProperty
	const { lowered } = compiled
	if (!lowered)
		return compile(compiled, property, { remember }, onFallback)
	const evaluate = compile(lowered.compiled, property, { remember }, onFallback)
	return inputs => liftProperty(compiled, lowered, needed, inputs, evaluate)
}

/**
 * 三值的求值：輸入裡不知道的值寫 {@link UNKNOWN_VALUE}，結果多一種 `unknown`。由左往右求，已經決定的不看後面（`all`、`any`、`if`、`in`、`coalesce`）；先遇到不知道的值就是不知道，就算代哪一個值進去結果都相同；
 * 逐筆的運算任何一筆不知道，整個就不知道。沒有不知道的輸入時，結果和 {@link compileExpressionEvaluation} 相同。
 */
export function compileUncertainExpressionEvaluation(handle: ValidatedExpressionDefinition, request: ExpressionCompiledRequest = {}): (inputs: unknown) => ExpressionUncertainEvaluation {
	return compileEvaluationWith(handle, request, undefined, true)
}

/** {@link compileExpressionProperty} 的三值版本（{@link compileUncertainExpressionEvaluation}）；第二組輸入裡不知道的值是 {@link UNKNOWN_VALUE}。 */
export function compileUncertainExpressionProperty(handle: ValidatedExpressionDefinition, property: string, options: ExpressionCompileOptions = {}): (inputs: unknown) => ExpressionUncertainPropertyEvaluation {
	return compilePropertyWith(handle, property, options, undefined, true)
}

/**
 * 只算 `followUp`，每個名詞各自回答（{@link ExpressionUncertainNext}）：一個名詞求不出值或不合型別時，其他的照樣有答案。不求 `assume` 和 `holds`，也不看做完之後 ref 指不指得到，要自己看。輸入的寫法和
 * {@link compileUncertainExpressionProperty} 相同，照樣要合法。沒有這個性質時每一次都是 `QUERY_INVALID`。
 */
export function compileUncertainExpressionFollowUp(handle: ValidatedExpressionDefinition, property: string, { remember }: ExpressionCompileOptions = {}): (inputs: unknown) => ExpressionUncertainFollowUp {
	const compiled = getCompiled(handle)
	const needed = compiled && typeof property === 'string' ? compiled.properties.get(property) : undefined
	if (!compiled || !needed) {
		return (inputs) => {
			const result = evaluateExpressionProperty(handle, property, inputs)
			return result.success ? { success: false, diagnostics: [] } : result
		}
	}
	const { lowered } = compiled
	if (!lowered)
		return compileUncertainFollowUp(compiled, property, { remember })
	const evaluate = compileUncertainFollowUp(lowered.compiled, property, { remember })
	const written = Object.keys(compiled.definition.properties![property]!.followUp ?? {})
	return (inputs) => {
		const given = lowerInputs(compiled, inputs, needed)
		const result = evaluate(given.inputs)
		if (!result.success || given.issues.length > 0)
			return { success: false, diagnostics: inputIssues(lowered, given, result.success ? [] : result.diagnostics) }
		// 沒有改到的照抄，`record` 和每一筆裡面的清單才拼得回來。
		const parts = Object.entries(result.nouns)
		const values = liftInputs(compiled, { ...given.inputs as ExpressionInputs, ...Object.fromEntries(parts.map(([name, next]) => [name, next.status === 'value' ? next.value : UNKNOWN_VALUE])) } as ExpressionInputs)
		return { success: true, nouns: Object.assign(Object.create(null), Object.fromEntries(written.map((noun): [string, ExpressionUncertainNext] => {
			const own = parts.flatMap(([name, next]) => headOf(name) === noun ? [next] : [])
			const outside = own.find(next => next.status === 'outside')
			const failed = own.find(next => next.diagnostic)?.diagnostic
			return [noun, outside
				? { status: 'outside', diagnostic: followUpIssue(lowered, given, outside.diagnostic!) }
				: { status: 'value', value: values[noun]!, ...(failed ? { diagnostic: followUpIssue(lowered, given, failed) } : {}) }]
		}))) }
	}
}

/** 展開之後的名稱換回作者寫的：`record` 的公式和名詞拆成一格一個，Predicate 不拆。 */
function writtenName({ kind, name }: ExpressionReadTarget): string {
	return kind === 'predicate' ? name : splitName(name)[0]
}

/** 展開之後的定義和名詞換回作者寫的；為了展開另外加的不列。 */
function liftedRefs({ definition }: CompiledExpression, refs: readonly ExpressionReadTarget[]): readonly ExpressionReadTarget[] {
	const written = { formula: definition.formulas, predicate: definition.predicates, noun: definition.nouns }
	return refs
		.map((ref): ExpressionReadTarget => ({ kind: ref.kind, name: writtenName(ref) }))
		.filter(({ kind, name }) => Object.hasOwn(written[kind] ?? {}, name))
}

/** `followUp` 的名詞和它們讀到的定義換回作者寫的（{@link liftedRefs}）。 */
function liftedReads(compiled: CompiledExpression, reads: Readonly<Record<string, readonly ExpressionReadTarget[]>>): Readonly<Record<string, readonly ExpressionReadTarget[]>> {
	const found = new Map<string, ExpressionReadTarget[]>()
	for (const [noun, refs] of Object.entries(reads)) {
		const [name] = splitName(noun)
		found.set(name, [...found.get(name) ?? [], ...liftedRefs(compiled, refs)])
	}
	return Object.assign(Object.create(null), Object.fromEntries([...found].map(([noun, refs]) => [noun, distinct(refs, ({ kind, name }) => JSON.stringify([kind, name]))])))
}

/**
 * 只問 `followUp` 算出來的第二組輸入合不合法（{@link ExpressionFollowUpClaim}），不求 `holds`。先算完每個運算式：有一個求不出值就是 `failed`。輸入要寫性質用到的名詞；問 `linked` 時還要有
 * 那個名詞和它的 ref 指到的 list。
 */
export function evaluateExpressionFollowUp(handle: ValidatedExpressionDefinition, claim: ExpressionFollowUpClaim, inputs: unknown): ExpressionFollowUpEvaluation {
	const compiled = getCompiled(handle)
	const target = compiled && proof.readClaim(compiled, claim)
	if (target && ('code' in target || !proof.asksFollowUp(target.kind)))
		return { success: false, diagnostics: ['code' in target ? target : diagnostic('QUERY_INVALID', [], `Unknown claim kind ${JSON.stringify(target.kind)}`)] }
	const lowered = compiled?.lowered
	if (!compiled || !target || !lowered)
		return evaluation.evaluateExpressionFollowUp(handle, claim, inputs)
	const given = lowerInputs(compiled, inputs, proof.claimNouns(compiled, target))
	const result = evaluation.evaluateExpressionFollowUp(loweredHandle(lowered), claim, given.inputs)
	if (!result.success || given.issues.length > 0)
		return { success: false, diagnostics: inputIssues(lowered, given, result.success ? [] : result.diagnostics) }
	return {
		...result,
		...(result.followUp ? { followUp: liftInputs(compiled, result.followUp) } : {}),
		...('diagnostic' in result ? { diagnostic: followUpIssue(lowered, given, result.diagnostic) } : {}),
	} as ExpressionFollowUpEvaluation
}

/**
 * 區間分析：每個公式和 Predicate 的值域。求值成功時，公式的值一定在這裡回報的值域裡，Predicate 的結果一定是回報成可能的
 * 那一種；值域可能比實際的大。
 */
export function analyzeExpressionRanges(handle: ValidatedExpressionDefinition): ExpressionRangesResult {
	const compiled = getCompiled(handle)
	const lowered = compiled?.lowered
	if (!compiled || !lowered)
		return proof.analyzeExpressionRanges(handle)
	const result = proof.analyzeExpressionRanges(loweredHandle(lowered))
	if (!result.success)
		return result
	const absent = (type: DeepReadonly<ExpressionOptional>, name: string): { mayBeAbsent?: true } => mayLack(type) && result.formulas[name]!.mayBeAbsent ? { mayBeAbsent: true } : {}
	/** 集合的內容是同名的清單公式（open-sets.ts）。 */
	const set = (formula: string): ExpressionValueRange => ({ type: 'set', of: proof.itemRange(lowered.compiled, formula, ITEM) })
	const record = (type: RecordType, formula: string, keys: readonly string[]): ExpressionValueRange => ({
		type: 'record',
		fields: Object.fromEntries(Object.entries(type.fields)
			.map(([key, field]): [string, ExpressionValueRange] => {
				const name = nameOf(formula, [...keys, key])
				if (isRecordType(field))
					return [key, { ...record(field, formula, [...keys, key]), ...absent(field, `${name}${MARK}`) }]
				if (isOpenSet(field))
					return [key, { ...set(name), ...absent(field, `${name}${LIST}`) }]
				if (isListType(field))
					return [key, { type: 'list', ...absent(field, `${name}${LIST}`) }]
				const { mayBeAbsent: _, ...range } = result.formulas[name]!
				return [key, { ...range, ...absent(field, name) }]
			})),
	})
	return {
		...result,
		formulas: Object.assign(Object.create(null), Object.fromEntries(Object.entries(compiled.definition.formulas ?? {})
			.map(([name, { type }]) => [name, isOpenSet(type) ? { ...set(name), ...absent(type, wholeOf(lowered, name)) } : isRecordType(type) ? { ...record(type, name, []), ...absent(type, wholeOf(lowered, name)) } : result.formulas[name]!]))),
	}
}

/**
 * 每個數值公式從結構推得出來的單調性，照公式在定義裡的順序、名詞的名稱、欄位的名稱排（list 的「多一筆」排在欄位前面）。
 * 沒有列的組合是推不出來，或公式和那個輸入無關。`record` 的公式和 `record` 裡的欄位不列。
 */
export function analyzeExpressionMonotonicity(handle: ValidatedExpressionDefinition): ExpressionMonotonicityResult {
	const compiled = getCompiled(handle)
	if (!compiled?.lowered)
		return monotonicity.analyzeExpressionMonotonicity(handle)
	const result = monotonicity.analyzeExpressionMonotonicity(loweredHandle(compiled.lowered))
	const { nouns, formulas } = compiled.definition
	const own = (names: object | undefined, name: string): boolean => Object.hasOwn(names ?? {}, name)
	return !result.success
		? result
		: { ...result, monotonic: result.monotonic.filter(({ formula, noun, field }) => {
				const type = own(nouns, noun) ? nouns[noun]!.type : undefined
				return own(formulas, formula) && type !== undefined && (field === undefined || (type.type === 'list' && own(type.fields, field)))
			}) }
}

/**
 * 主張換成展開之後的，每一個都要成立。整筆 `record` 求不求得出值問 `f#record`；它的 `range` 是每個欄位各自的。不合法的主張和沒有用到 `record` 的定義是 undefined，照原本的路走。
 */
function lowerClaim(compiled: CompiledExpression, claim: ExpressionClaim): readonly ExpressionClaim[] | undefined {
	const { lowered } = compiled
	if (!lowered || 'code' in proof.readClaim(compiled, claim))
		return undefined
	if (typeof claim === 'string' || !('formula' in claim) || claim.formula === undefined)
		return [claim]
	const parts = lowered.parts.get(claim.formula)
	if (!parts)
		return [claim]
	if (claim.kind === 'range') {
		return partsOf(lowered, claim.formula)
			.filter(name => !name.endsWith(MARK))
			.map(formula => ({ ...claim, formula }))
	}
	const formula = wholeOf(lowered, claim.formula)
	return [(claim.kind === 'given' || claim.kind === 'settled') && claim.own ? { ...claim, formula, own: parts } : { ...claim, formula }]
}

type Outcome = ExpressionProofResult | ExpressionSampleResult | ExpressionCheckResult
/** 結果裡的輸入和診斷換回作者寫的。 */
function liftOutcome<T extends Outcome>(compiled: CompiledExpression, lowered: Lowered, result: T): T {
	const entries = result as { inputs?: ExpressionInputs, followUp?: ExpressionInputs, diagnostic?: ExpressionDiagnostic, diagnostics?: readonly ExpressionDiagnostic[], proof?: { diagnostics: readonly ExpressionDiagnostic[] } }
	const inputs = (value: ExpressionInputs): ExpressionInputs => liftInputs(compiled, value)
	const all = (items: readonly ExpressionDiagnostic[]): readonly ExpressionDiagnostic[] => items.map(item => liftDiagnostic(lowered, item))
	return {
		...result,
		...(entries.inputs ? { inputs: inputs(entries.inputs) } : {}),
		...(entries.followUp ? { followUp: inputs(entries.followUp) } : {}),
		...(entries.diagnostic ? { diagnostic: liftDiagnostic(lowered, entries.diagnostic) } : {}),
		...(entries.diagnostics ? { diagnostics: all(entries.diagnostics) } : {}),
		...(entries.proof ? { proof: { ...entries.proof, diagnostics: all(entries.proof.diagnostics) } } : {}),
	}
}

/** 合起來查到的大小是每一個裡最小的（證明了的不限制大小）；有一個沒有查到，整個主張就沒有。 */
function withBounded<T extends Outcome>(combined: T, results: readonly Outcome[]): T {
	const { bounded: _, ...rest } = combined as T & { bounded?: ExpressionBounded }
	const all = results.flatMap(result => result.status === 'sampled' ? ['bounded' in result ? result.bounded : undefined] : [])
	const known = all.filter(item => item !== undefined)
	if (known.length < all.length || known.length === 0)
		return rest as unknown as T
	const unreached = known.find(item => item.unreached)?.unreached
	return { ...rest, bounded: { size: Math.min(...known.map(item => item.size)), ...(unreached ? { unreached } : {}) } } as unknown as T
}

/** 對展開之後的每個主張各問一次；有反例就停。結果合成一個，`worst` 是愈前面愈要回報的。 */
function asked<T extends Outcome>(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, ask: (handle: ValidatedExpressionDefinition, claim: ExpressionClaim) => T, worst: (result: T) => number): T {
	const compiled = getCompiled(handle)
	const claims = compiled && lowerClaim(compiled, claim)
	if (!compiled || !claims)
		return ask(handle, claim)
	const lowered = compiled.lowered!
	const results: T[] = []
	for (const item of claims) {
		const result = ask(loweredHandle(lowered), item)
		results.push(result)
		if (result.status === 'counterexample')
			break
	}
	const [first] = [...results].sort((a, b) => worst(a) - worst(b)) as [T]
	const counts = results.flatMap(result => 'counts' in result && result.counts ? [result.counts] : [])
	const total = (key: keyof ExpressionSampleCounts): number => counts.reduce((sum, item) => sum + item[key], 0)
	// 樣本太少的（D526）只寫自己的樣本，和 `distinct` 才對得上；通過的，`distinct` 用最少的那一個，全部都沒有別種輸入才寫 `exhausted`。
	const combined = counts.length > 1 && 'counts' in first && !(first.status === 'incomplete' && first.reason === 'few-samples')
		? { ...first, ...fewest(first, results), counts: { samples: total('samples'), checked: total('checked'), unmet: total('unmet'), discarded: total('discarded'), failed: total('failed'), limited: total('limited') } }
		: first
	const outcome = liftOutcome(compiled, lowered, combined.status === 'sampled' ? withBounded(combined, results) : combined)
	if (outcome.status !== 'counterexample' || typeof claim !== 'object' || !proof.asksFollowUp(claim.kind) || !('diagnostic' in outcome))
		return outcome
	// 裡面的清單接成一份，位置要照作者寫的輸入才換得回來：用換回來的反例再求一次。
	const again = evaluateExpressionFollowUp(handle, claim as ExpressionFollowUpClaim, outcome.inputs)
	return again.success && again.outcome === 'violated' ? { ...outcome, diagnostic: again.diagnostic } : outcome
}

/** 分開檢查的幾個合成一個時的 `distinct` 和 `exhausted`。 */
function fewest(first: Outcome, results: readonly Outcome[]): { distinct?: number, exhausted?: true } {
	if (first.status !== 'passed' && first.status !== 'sampled')
		return {}
	const sampled = results.filter(result => result.status === 'passed' || result.status === 'sampled')
	const repeated = sampled.some(result => result.distinct !== undefined)
	return { distinct: repeated ? Math.min(...sampled.map(result => result.distinct ?? result.counts.checked)) : undefined, exhausted: sampled.every(result => result.exhausted) ? true : undefined } as { distinct?: number, exhausted?: true }
}

/** 反例、沒有完成、用線性算術證的、用區間分析證的。 */
function proofOrder(result: ExpressionProofResult | ExpressionCheckResult): number {
	return result.status === 'counterexample' ? 0 : result.status === 'incomplete' ? 1 : result.status === 'sampled' ? 2 : result.method === 'linear' ? 3 : 4
}

/**
 * 證明一個主張。結果是證明（`proved`）、反例（`counterexample`，附一組合法輸入）或沒有完成（`incomplete`，附原因）；
 * `method` 是得到結果的方法。同樣的定義、主張和預算一定得到同樣的結果。
 */
export function proveExpression(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: { limits?: Partial<ExpressionProofLimits> } = {}): ExpressionProofResult {
	return asked(handle, claim, (target, item) => proof.proveExpression(target, item, options), proofOrder)
}

/**
 * 抽樣檢查一個主張（寫法和 `proveExpression` 的主張相同）。樣本是主張用到的名詞的合法輸入，偏向範圍的兩端和定義裡的
 * 門檻兩側；找到反例時縮到局部最小。同一份定義、主張和設定，結果一定相同。`limits` 是找抽樣起點的證明用的預算。
 */
export function sampleExpression(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: ExpressionSamplingOptions & { limits?: Partial<ExpressionProofLimits> } = {}): ExpressionSampleResult {
	// 有欄位檢查到主張時，別的欄位沒有樣本檢查到不算沒有完成。
	return asked(handle, claim, (target, item) => sampling.sampleExpression(target, item, options), result =>
		result.status === 'counterexample' ? 0 : result.status === 'passed' ? 2 : result.reason === 'no-samples' ? 3 : 1)
}

/**
 * 檢查一個主張：先證明；證明層找到反例就縮小後回報；證不出時抽樣（D347 第 4 點：證得出的是證明，否則是抽樣通過）。
 * `limits` 是證明的預算，其餘是抽樣的設定。
 */
export function checkExpression(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: ExpressionSamplingOptions & { limits?: Partial<ExpressionProofLimits> } = {}): ExpressionCheckResult {
	return asked(handle, claim, (target, item) => sampling.checkExpression(target, item, options), proofOrder)
}
