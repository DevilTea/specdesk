// 限定大小（D496 (2)、D306 的第五層）：主張證不出來時，只看每份 list 最多 n 筆的輸入，從 0 筆往上一個大小一個大小證明，記下做完的最大筆數。限定的是輸入，不是名詞的 `maxItems`：
// 數值照舊是整個範圍，操作或第二組輸入多一筆也算在裡面。
//
// 「n 筆以內全部成立」可能只是還碰不到要緊的地方，例如名額至少 20 個時，8 筆以內怎樣都不會超收。所以成立之後再問一次：在這個大小裡，前提會不會成立、和 list 有關的每個比較兩邊能不能
// 剛好相等或差一格。有一個碰不到（或沒有確認碰得到），就不能算查到。
import type { IntegerBudget } from '../core/linear-integer'
import type { DeepReadonly, SourcePath } from '../core/types'
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { ClaimTarget, ExpressionClaim, ExpressionProofLimits, ExpressionProofMethod, Goal } from './proof'
import type { NumericExpressionType } from './time'
import type { ExpressionDefinition, ExpressionInputs, ExpressionLiteral, ExpressionNode, ExpressionPredicate, ExpressionScalarType } from './types'
import { compileExpression, getCompiled, handleOf } from './definition'
import { boundLiteral } from './derive'
import { evaluateExpression } from './evaluation'
import { originalInputs } from './own-reads'
import { askedOwn, claimNouns, completed, goalOf, goalsOf, proveGoal, readClaim, readProofLimits, solveGoal } from './proof'
import { rangesOf } from './ranges'
import { formatDuration } from './time'

/** 最多查到幾筆：有些主張每個大小都很快證得出來，要有一個停的地方。 */
export const MAX_BOUNDED_SIZE = 50
/** 一個主張最多問幾個門檻；更多時當成沒有確認碰得到。 */
const MAX_THRESHOLDS = 64
const HIDDEN = '#reach'

/**
 * 每份 list 最多 `size` 筆的合法輸入裡，主張全部成立；更多筆沒有查完。`unreached` 是這個大小碰不到（或沒有確認碰得到）的地方：前提（`premise`）或比較的門檻（`threshold`）；有的時候
 * 這個結果不能當成查到了。
 */
export interface ExpressionBounded {
	readonly size: number
	readonly unreached?: 'premise' | 'threshold'
}

/**
 * `bounded` 見 {@link ExpressionBounded}；`counterexample` 的反例是筆數最少的；`proved` 是查到的大小已經涵蓋每一份 list 的 `maxItems`；`none` 是連一筆都沒有查完，或主張沒有用到 list。
 */
export type ExpressionBoundedResult
	= | { status: 'proved', method: ExpressionProofMethod }
		| { status: 'bounded', bounded: ExpressionBounded }
		| { status: 'counterexample', method: ExpressionProofMethod, inputs: ExpressionInputs }
		| { status: 'none' }

/** 好幾個問題共用的一份預算。 */
class Shared {
	private readonly left: Pick<ExpressionProofLimits, 'maxNodes' | 'maxCases' | 'maxWork'>
	constructor(private readonly limits: ExpressionProofLimits) {
		this.left = { maxNodes: limits.maxNodes, maxCases: limits.maxCases, maxWork: limits.maxWork }
	}

	get now(): ExpressionProofLimits {
		return { ...this.limits, ...this.left }
	}

	readonly spend = (used: IntegerBudget): void => {
		this.left.maxNodes = Math.max(0, this.left.maxNodes - used.nodes)
		this.left.maxCases = Math.max(0, this.left.maxCases - used.cases)
		this.left.maxWork = Math.max(0, this.left.maxWork - used.work)
	}
}

/**
 * 從 0 筆往上證明主張，直到用完預算；所有的大小共用一份 `limits`，門檻碰不碰得到另外一份。給 `proveExpression` 證不出來的主張用。同樣的定義、主張和預算一定得到同樣的結果。
 */
export function proveWithinSize(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: { limits?: Partial<ExpressionProofLimits> } = {}): ExpressionBoundedResult {
	const limits = readProofLimits(options.limits)
	const own = askedOwn(handle, claim)
	if (own) {
		const result = proveWithinSize(own.handle, own.claim, options)
		return result.status === 'counterexample' ? { ...result, inputs: originalInputs(result.inputs) } : result
	}
	const compiled = getCompiled(handle)
	const claimed = compiled && readClaim(compiled, claim)
	if (!compiled || !claimed || 'code' in claimed)
		return { status: 'none' }
	const largest = Math.max(-1, ...claimNouns(compiled, claimed)
		.flatMap((name) => {
			const { type } = compiled.definition.nouns[name]!
			return type.type === 'list' ? [type.maxItems ?? Number.POSITIVE_INFINITY] : []
		}))
	if (largest < 0)
		return { status: 'none' }
	const goals = goalsOf(compiled, claimed)
	const budget = new Shared(limits)
	let done = 0
	for (let size = 0; size <= Math.min(largest, MAX_BOUNDED_SIZE); size++) {
		const open = goals.map(goal => () => proveGoal(handle, compiled, claimed, goal, budget.now, size, budget.spend))
			.reduce<ReturnType<typeof proveGoal> | undefined>((found, ask) => {
				if (found)
					return found
				const result = ask()
				return result.status === 'proved' ? undefined : result
			}, undefined)
		if (open?.status === 'counterexample')
			return open
		if (open)
			break
		if (size === largest)
			return { status: 'proved', method: 'linear' }
		done = size
	}
	if (done === 0)
		return { status: 'none' }
	const unreached = missed(compiled, claimed, goals, done, limits)
	return { status: 'bounded', bounded: { size: done, ...(unreached ? { unreached } : {}) } }
}

/** 這個大小碰不到的地方；都碰得到時是 undefined。 */
function missed(compiled: CompiledExpression, claimed: ClaimTarget, goals: readonly Goal[], size: number, limits: ExpressionProofLimits): ExpressionBounded['unreached'] {
	const budget = new Shared(limits)
	// 前提：性質問走不走得到 `holds`，其他的問 `assume` 會不會成立。
	const premise = claimed.property === undefined
		? claimed.assume === undefined ? undefined : goalOf(compiled, { kind: 'never', predicate: claimed.assume })
		: goalOf(compiled, { kind: 'vacuous', property: claimed.property })
	if (premise && !reached(premise, size, budget))
		return 'premise'
	for (const goal of goals) {
		const asked = thresholdsOf(goal)
		if (asked.length > MAX_THRESHOLDS)
			return 'threshold'
		for (const threshold of asked) {
			const question = withThreshold(goal, threshold)
			// 區間分析說怎樣都碰不到的，不是這個大小的問題。
			if (question && !rangesOf(question.compiled, 'refined').predicates.get(HIDDEN)!.range.mayBeTrue)
				continue
			if (!question || !reached(question, size, budget))
				return 'threshold'
		}
	}
	return undefined
}

/** 有沒有這個大小的輸入讓 `goal` 的 Predicate 成立（`goal` 說它不會成立）；找到的輸入用求值器確認。 */
function reached(goal: Goal, size: number, budget: Shared): boolean {
	const solved = solveGoal(goal, budget.now, size, budget.spend)
	if (solved.status !== 'candidate')
		return false
	const predicates = [goal.predicate!, ...goal.assume]
	const nouns = [...new Set([
		...predicates.flatMap(name => goal.compiled.dependencies.predicates[name]!.transitiveNouns),
		...goal.require.flatMap(name => goal.compiled.dependencies.formulas[name]!.transitiveNouns),
	])].sort()
	const result = evaluateExpression(handleOf(goal.compiled), completed(goal.compiled, nouns, solved.inputs), { formulas: goal.require, predicates })
	return result.success
		&& predicates.every((name) => {
			const item = result.predicates[name]!
			return item.status === 'value' && item.value
		})
		&& goal.require.every(name => result.formulas[name]!.status === 'value')
}

/** 同一個問題，改問門檻碰不碰得到；寫不成合法的 Predicate 時是 undefined（當成沒有確認）。 */
function withThreshold(goal: Goal, threshold: ExpressionPredicate): Goal | undefined {
	const { nouns, formulas, predicates } = goal.compiled.definition as ExpressionDefinition
	const compiled = compileExpression({ nouns, ...(formulas ? { formulas } : {}), predicates: { ...predicates, [HIDDEN]: { predicate: threshold } } }, goal.compiled.limits, true)
	if (!('order' in compiled))
		return undefined
	const { formula: _, ...rest } = goal
	return { ...rest, compiled, kind: 'never', predicate: HIDDEN }
}

/** 主張和它的前提用到的公式、Predicate 裡，和 list 有關的門檻。逐筆比的（讀欄位的）和筆數無關，不列。 */
function thresholdsOf(goal: Goal): readonly ExpressionPredicate[] {
	const { compiled } = goal
	const { definition, dependencies } = compiled
	const used = { formulas: new Set<string>(), predicates: new Set<string>() }
	const use = (kind: 'formulas' | 'predicates', name: string): void => {
		used[kind].add(name)
		dependencies[kind][name]!.transitiveFormulas.forEach(item => used.formulas.add(item))
		dependencies[kind][name]!.transitivePredicates.forEach(item => used.predicates.add(item))
	}
	if (goal.formula !== undefined)
		use('formulas', goal.formula)
	for (const name of [...(goal.predicate === undefined ? [] : [goal.predicate]), ...goal.assume])
		use('predicates', name)
	goal.require.forEach(name => use('formulas', name))
	const isList = (name: string): boolean => definition.nouns[name]!.type.type === 'list'
	const readsList = (value: unknown): boolean => {
		if (typeof value !== 'object' || value === null)
			return false
		const { list, formula, predicate } = value as Record<string, unknown>
		return typeof list === 'string'
			|| (typeof formula === 'string' && dependencies.formulas[formula]!.transitiveNouns.some(isList))
			|| (typeof predicate === 'string' && dependencies.predicates[predicate]!.transitiveNouns.some(isList))
			|| Object.values(value)
				.some(readsList)
	}
	const found = new Map<string, ExpressionPredicate>()
	const add = (threshold: ExpressionPredicate): void => {
		if (readsList(threshold))
			found.set(JSON.stringify(threshold), threshold)
	}
	const sites = new Map(compiled.comparisons.map(site => [JSON.stringify(site.path), site]))
	const zero = (args: readonly [ExpressionNode, ExpressionNode], path: SourcePath): ExpressionPredicate | undefined => {
		const key = JSON.stringify(path)
		const site = sites.get(key)
		if (!site || site.operand !== 'number' || site.perItem)
			return undefined
		const equal: ExpressionPredicate = { op: 'eq', args }
		// 嚴格的比較和「不等於」成立的時候兩邊本來就不會相等，差一格就是碰到門檻。
		if (site.operator === 'eq' || site.operator === 'lte' || site.operator === 'gte')
			return equal
		const step = site.scale! === 0 ? '1' : `0.${'0'.repeat(site.scale! - 1)}1`
		const { currency, unit } = compiled.dimensions.get(key)!
		const apart = (value: string): ExpressionPredicate => ({ op: 'eq', args: [{ op: 'sub', args }, { literal: site.time
			? { type: 'duration', value: formatDuration(value) }
			: { ...(currency === undefined ? { type: value.includes('.') ? 'decimal' : 'integer' } : { type: 'money', currency }), value, ...(unit === undefined ? {} : { unit }) } as ExpressionLiteral }] })
		return { op: 'any', args: [equal, apart(step), apart(`-${step}`)] }
	}
	const walk = (value: unknown, path: SourcePath, perItem: boolean): void => {
		if (typeof value !== 'object' || value === null)
			return
		const { op, args, list } = value as { op?: unknown, args?: readonly ExpressionNode[], list?: unknown }
		if (!perItem) {
			const compared = args?.length === 2 ? zero(args as readonly [ExpressionNode, ExpressionNode], path) : undefined
			if (compared)
				add(compared)
			// `min`、`max` 換成另一個運算元的地方也是門檻，例如 `min(報名人數, 名額)`。
			if (op === 'min' || op === 'max') {
				args!.forEach((left, index) => args!.slice(index + 1)
					.forEach(right => add({ op: 'eq', args: [left, right] })))
			}
		}
		for (const [key, item] of Object.entries(value))
			walk(item, [...path, Array.isArray(value) ? Number(key) : key], perItem || typeof list === 'string')
	}
	for (const name of [...used.formulas].sort()) {
		const { type, expression } = definition.formulas![name]!
		walk(expression, ['formulas', name, 'expression'], false)
		// 公式宣告的範圍：「在範圍裡」問的是它自己的，「求值不失敗」還有它用到的每一個。
		if (goal.kind === 'defined' || (goal.kind === 'range' && name === goal.formula)) {
			boundsOf(type as DeepReadonly<ExpressionScalarType>)
				.forEach(bound => add({ op: 'eq', args: [{ formula: name }, bound] }))
		}
	}
	for (const name of [...used.predicates].sort())
		walk(definition.predicates![name]!.predicate, ['predicates', name, 'predicate'], false)
	return [...found.values()]
}

/** 型別寫了的上下界。 */
function boundsOf(type: DeepReadonly<ExpressionScalarType>): readonly ExpressionNode[] {
	const { min, max } = type as { min?: string, max?: string }
	return [min, max].flatMap(bound => bound === undefined ? [] : [boundLiteral(type as NumericExpressionType, bound)])
}
