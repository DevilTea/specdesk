// 限定大小（D496 (2)、D306 的第五層）：主張證不出來時，只看每份 list 最多 n 筆的輸入，從 0 筆往上一個大小一個大小證明，記下做完的最大筆數。限定的是輸入，不是名詞的 `maxItems`：
// 數值照舊是整個範圍，操作或第二組輸入多一筆也算在裡面。
//
// 「n 筆以內全部成立」可能只是還碰不到要緊的地方，例如名額至少 60 個時，50 筆以內怎樣都不會超收。所以成立之後再問一次：在這個大小裡，前提會不會成立、和 list 有關的每個門檻
// 碰不碰得到（{@link Threshold}）。有一個碰不到（或沒有確認碰得到），就不能算查到。
//
// 已知的限制：門檻一個一個問，合起來才要緊的（每人最多一個權限、合起來要湊滿 60 個）看不出來；捨入只看結果離不離得開 0，兩邊相等之後還要再很多筆才跨過去的（`ceil(n/60) <= 1` 要 61 筆），或同時加了別的數，就看不出來。反過來，被前提擋住的門檻、
// 兩邊永遠差一截的比較會算成碰不到，那個主張就停在抽樣通過：說得少，不會說錯。
import type { IntegerBudget, UsedBudget } from '../core/linear-integer'
import type { DeepReadonly, SourcePath } from '../core/types'
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { ClaimTarget, ExpressionClaim, ExpressionProofLimits, ExpressionProofMethod, Goal } from './proof'
import type { NumericExpressionType } from './time'
import type { ExpressionDefinition, ExpressionInputs, ExpressionListType, ExpressionLiteral, ExpressionNode, ExpressionPredicate, ExpressionScalarType, ExpressionWithinItem } from './types'
import { compileExpression, getCompiled, handleOf } from './definition'
import { boundLiteral } from './derive'
import { evaluateExpression } from './evaluation'
import { followUpGoals } from './follow-up'
import { fieldScalar, itemLimit } from './lists'
import { originalInputs } from './own-reads'
import { askedOwn, asksFollowUp, checkClaim, claimNouns, completed, goalOf, goalsOf, proveGoal, readClaim, readProofLimits, solveGoal } from './proof'
import { auditSizes } from './proof-audit'
import { rangesOf } from './ranges'
import { onlyIfOf } from './records'
import { formatDuration } from './time'

/** 最多查到幾筆：有些主張每個大小都很快證得出來，要有一個停的地方。 */
export const MAX_BOUNDED_SIZE = 50
/** 一個主張最多問幾個門檻；更多時當成沒有確認碰得到。 */
const MAX_THRESHOLDS = 64
const HIDDEN = '#reach'

/**
 * 一個門檻：`near` 是剛好在門檻上（兩邊相等，或嚴格的比較差一格）；`sides` 是門檻的兩邊，兩邊各有輸入就是跨過去了（一箱 6 瓶、上限 100 瓶時，96 之後是 102，永遠不會剛好相等）。
 */
interface Threshold {
	readonly near: ExpressionPredicate
	readonly sides?: readonly [ExpressionPredicate, ExpressionPredicate]
}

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

	get used(): IntegerBudget {
		const { limits, left } = this
		return { nodes: limits.maxNodes - left.maxNodes, cases: limits.maxCases - left.maxCases, work: limits.maxWork - left.maxWork }
	}

	/** 有沒有哪一次搜尋碰到上限（{@link UsedBudget}），或用得比剩下的多（核對有自己的上限，不看主張剩多少）：這時記下的用量比真的用掉的少，不能接著做。 */
	capped = false

	readonly spend = (used: UsedBudget): void => {
		this.capped ||= used.capped || used.nodes > this.left.maxNodes || used.cases > this.left.maxCases || used.work > this.left.maxWork
		this.left.maxNodes = Math.max(0, this.left.maxNodes - used.nodes)
		this.left.maxCases = Math.max(0, this.left.maxCases - used.cases)
		this.left.maxWork = Math.max(0, this.left.maxWork - used.work)
	}
}

/** 同一個主張用比較少的預算查過的部分：再用更多預算查時接著做，不從 0 筆重來。 */
export interface BoundedProgress {
	/** 證完而且核對過、一路上沒有哪一次搜尋碰到上限的最大筆數；還沒有時是 -1。碰到過上限的，預算更多時走的路可能不同，不接著做。 */
	done: number
	/** 證到 `done` 用掉的預算；重來一次也是用掉這麼多。 */
	used: IntegerBudget
	/** 前提和每個門檻都碰得到的大小；更大的也碰得到。 */
	reached: number
}

export function noProgress(): BoundedProgress {
	return { done: -1, used: { nodes: 0, cases: 0, work: 0 }, reached: Number.POSITIVE_INFINITY }
}

/**
 * 從 0 筆往上證明主張，直到用完預算；所有的大小共用一份 `limits`，門檻碰不碰得到另外一份。給 `proveExpression` 證不出來的主張用。同樣的定義、主張和預算一定得到同樣的結果。
 *
 * `progress` 是同一份定義和主張用比較少的預算查過的部分，這一次接著做並更新它；查到幾筆和從頭做相同。
 */
export function proveWithinSize(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: { limits?: Partial<ExpressionProofLimits> } = {}, progress: BoundedProgress = noProgress()): ExpressionBoundedResult {
	const limits = readProofLimits(options.limits)
	const own = askedOwn(handle, claim)
	if (own) {
		const result = proveWithinSize(own.handle, own.claim, options, progress)
		return result.status === 'counterexample' ? { ...result, inputs: originalInputs(result.inputs) } : result
	}
	const compiled = getCompiled(handle)
	const claimed = compiled && readClaim(compiled, claim)
	if (!compiled || !claimed || 'code' in claimed)
		return { status: 'none' }
	const largest = Math.max(-1, ...claimNouns(compiled, claimed)
		.flatMap((name) => {
			const { type } = compiled.definition.nouns[name]!
			return type.type === 'list' ? [itemLimit(type) ?? Number.POSITIVE_INFINITY] : []
		}))
	if (largest < 0)
		return { status: 'none' }
	const goals = goalsOf(compiled, claimed)
	const fitting = new Set(goals.flatMap(goal => [...auditSizes(goal)]))
	return climb(handle, compiled, claimed, goals, limits, largest, progress, fitting) ?? climb(handle, compiled, claimed, goals, limits, largest, progress)!
}

/**
 * 從 `progress` 的下一個大小往上證明，直到用完預算。
 *
 * 每個大小都核對時，核對比證明貴好幾倍。更大的大小涵蓋小的，所以只核對兩種：`fitting` 裡的大小（有一組輸入剛好取滿），和最後的結論用的大小。最後的核對沒過時回傳 undefined，由呼叫端
 * 不給 `fitting` 從同一個地方再來一次：每個大小都核對，停在沒過的前一個。
 */
function climb(handle: ValidatedExpressionDefinition, compiled: CompiledExpression, claimed: ClaimTarget, goals: readonly Goal[], limits: ExpressionProofLimits, largest: number, progress: BoundedProgress, fitting?: ReadonlySet<number>): ExpressionBoundedResult | undefined {
	const budget = new Shared(limits)
	budget.spend({ ...progress.used, capped: false })
	let { done, used } = progress
	/** 接得下去的最大筆數（{@link BoundedProgress} 的 `done`）。 */
	let exact = done
	/** 目前最大的大小還沒做的核對。 */
	let waiting: readonly (() => boolean)[] = []
	for (let size = done + 1; size <= Math.min(largest, MAX_BOUNDED_SIZE); size++) {
		const audits: (() => boolean)[] = []
		const later = fitting === undefined || fitting.has(size) ? undefined : (audit: () => boolean) => void audits.push(audit)
		const open = goals.map(goal => () => proveGoal(handle, compiled, claimed, goal, budget.now, size, budget.spend, later))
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
		done = size
		waiting = audits
		if (!budget.capped)
			[exact, used] = [size, budget.used]
	}
	if (!waiting.every(audit => audit()))
		return undefined
	Object.assign(progress, { done: exact, used })
	if (done === largest)
		return { status: 'proved', method: 'linear' }
	if (done < 1)
		return { status: 'none' }
	const unreached = done >= progress.reached ? undefined : missed(compiled, claimed, goals, done, limits)
	if (!unreached)
		progress.reached = Math.min(progress.reached, done)
	return { status: 'bounded', bounded: { size: done, ...(unreached ? { unreached } : {}) } }
}

/** 「前提不會成立」：性質問走不走得到 `holds`，問第二組輸入合不合法的問檢查得到嗎，其他的問 `assume` 會不會成立；沒有前提時是 undefined。 */
function premiseOf(compiled: CompiledExpression, claimed: ClaimTarget): Goal | undefined {
	return asksFollowUp(claimed.kind)
		? followUpGoals(compiled, claimed).unreached
		: claimed.property === undefined
			? claimed.assume === undefined ? undefined : goalOf(compiled, { kind: 'never', predicate: claimed.assume })
			: goalOf(compiled, { kind: 'vacuous', property: claimed.property })
}

/** 找前提成立的輸入時試的大小：小的便宜，幾個不同的大小找到的也不同。 */
const WITNESS_SIZES = [1, 2, 4] as const

/**
 * 內部用：由證明層找幾組前提成立的輸入，給抽樣當起點（sampling.ts）；每一組都用求值器確認過，檢查得到主張。沒有前提、找不到、或這種前提證明層處理不了時是空的。
 */
export function premiseWitnesses(handle: ValidatedExpressionDefinition, compiled: CompiledExpression, claimed: ClaimTarget, limits: ExpressionProofLimits): readonly ExpressionInputs[] {
	const premise = premiseOf(compiled, claimed)
	if (!premise)
		return []
	const nouns = claimNouns(compiled, claimed)
	// 第二組輸入翻不成線性公式、或太貴時，只問來源輸入的前提：找到的一樣要用求值器確認。
	const [source] = premise.assume.filter(name => name.endsWith('#assume'))
	const questions = [premise, ...(source === undefined ? [] : [{ ...premise, predicate: source, assume: [], require: [], unsupported: undefined }])]
	const budget = new Shared(limits)
	return WITNESS_SIZES.flatMap((size) => {
		for (const { unsupported, ...question } of questions) {
			const solved = solveGoal({ ...question, ...(unsupported ? { unsupported } : {}) }, budget.now, size, budget.spend)
			const inputs = solved.status === 'candidate' ? completed(compiled, nouns, solved.inputs) : undefined
			if (inputs && ['holds', 'counterexample'].includes(checkClaim(handle, claimed, inputs).outcome))
				return [inputs]
		}
		return []
	})
}

/** {@link otherInput} 的答案：`none` 是證明了沒有別的，`unknown` 是問不出來。 */
export type OtherInput = { status: 'none' | 'unknown' } | { status: 'found', inputs: ExpressionInputs }

/**
 * 內部用：除了 `checked` 這幾組，還有沒有前提成立的輸入。抽樣用它分出「只有這幾種，而且都檢查過」和「只找到這幾種」（sampling.ts）。讀的名詞都是純量時才問得出來；回傳的函式每次問都用同一份 `limits`。
 */
export function otherInput(compiled: CompiledExpression, claimed: ClaimTarget, limits: ExpressionProofLimits): (checked: readonly ExpressionInputs[]) => OtherInput {
	const { nouns, formulas, predicates, properties } = compiled.definition as ExpressionDefinition
	const names = claimNouns(compiled, claimed)
	const budget = new Shared(limits)
	const premise = claimed.property === undefined ? claimed.assume === undefined ? undefined : { predicate: claimed.assume } : properties![claimed.property]!.assume
	const equalTo = (inputs: ExpressionInputs): ExpressionPredicate => ({ op: 'all', args: names.map((noun): ExpressionPredicate => {
		const given: ExpressionPredicate = { op: 'isPresent', args: [{ noun }] }
		const type = nouns[noun]!.type as ExpressionScalarType
		const value = inputs[noun]
		if (value === null)
			return { op: 'not', args: [given] }
		const literal: ExpressionNode = type.type === 'boolean' || type.type === 'enum' || type.type === 'text'
			? { literal: { type: type.type, value } as ExpressionLiteral }
			: boundLiteral(type as NumericExpressionType, value as string)
		const equal: ExpressionPredicate = { op: 'eq', args: [{ noun }, literal] }
		return mayBeAbsent(type) ? { op: 'all', args: [given, equal] } : equal
	}) })
	return (checked) => {
		if (names.length === 0)
			return { status: 'none' }
		if (names.some(name => nouns[name]!.type.type === 'list' || nouns[name]!.type.type === 'set'))
			return { status: 'unknown' }
		const other: ExpressionPredicate = { op: 'all', args: [...(premise ? [premise] : []), ...checked.map((inputs): ExpressionPredicate => ({ op: 'not', args: [equalTo(inputs)] }))] }
		const asked = compileExpression({ nouns, ...(formulas ? { formulas } : {}), predicates: { ...predicates, [HIDDEN]: { predicate: other } } }, compiled.limits, true)
		if (!('order' in asked))
			return { status: 'unknown' }
		const solved = solveGoal(goalOf(asked, { kind: 'never', predicate: HIDDEN }), budget.now, undefined, budget.spend)
		if (solved.status === 'candidate')
			return { status: 'found', inputs: completed(compiled, names, solved.inputs) }
		return { status: solved.status === 'proved' ? 'none' : 'unknown' }
	}
}

/** 這個名詞可能沒有值（自己可以不給、外層的 `record` 沒有給，或 `onlyIf`）。 */
function mayBeAbsent(type: ExpressionScalarType): boolean {
	const { optional, within } = type as { optional?: boolean, within?: string }
	return optional === true || within !== undefined || onlyIfOf(type) !== undefined
}

/** 這個大小碰不到的地方；都碰得到時是 undefined。 */
function missed(compiled: CompiledExpression, claimed: ClaimTarget, goals: readonly Goal[], size: number, limits: ExpressionProofLimits): ExpressionBounded['unreached'] {
	const budget = new Shared(limits)
	const premise = premiseOf(compiled, claimed)
	if (premise && !reached(premise, size, budget))
		return 'premise'
	for (const goal of goals) {
		const asked = thresholdsOf(goal)
		if (asked.length > MAX_THRESHOLDS)
			return 'threshold'
		for (const threshold of asked) {
			const near = withPredicate(goal, threshold.near)
			const sides = threshold.sides?.map(side => withPredicate(goal, side)) ?? []
			// 區間分析說怎樣都碰不到、也只會在一邊的，不是這個大小的問題。
			if (near && excluded(near) && (sides.length === 0 || sides.some(side => side && excluded(side))))
				continue
			const touched = (near && reached(near, size, budget)) || (sides.length > 0 && sides.every(side => side && reached(side, size, budget)))
			if (!touched)
				return 'threshold'
		}
	}
	return undefined
}

/** 區間分析（不管幾筆）說這個 Predicate 不會成立。 */
function excluded(goal: Goal): boolean {
	return !rangesOf(goal.compiled, 'refined').predicates.get(HIDDEN)!.range.mayBeTrue
}

/** 從 1 筆往上，問到第一個碰得到的大小：小的碰得到，大的就碰得到，而且小的便宜得多。 */
function reached(goal: Goal, size: number, budget: Shared): boolean {
	for (let some = 1; some < size; some *= 2) {
		if (reachedWithin(goal, some, budget))
			return true
	}
	return reachedWithin(goal, size, budget)
}

/** 有沒有這個大小的輸入讓 `goal` 的 Predicate 成立（`goal` 說它不會成立）；找到的輸入用求值器確認。 */
function reachedWithin(goal: Goal, size: number, budget: Shared): boolean {
	// 只用找到的輸入，證明了碰不到和問不出來一樣，不用核對。
	const solved = solveGoal(goal, budget.now, size, budget.spend, () => {})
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

/** 同一個問題，改問這個 Predicate 會不會成立；寫不成合法的 Predicate 時是 undefined（當成沒有確認）。 */
function withPredicate(goal: Goal, asked: ExpressionPredicate): Goal | undefined {
	const { nouns, formulas, predicates } = goal.compiled.definition as ExpressionDefinition
	const compiled = compileExpression({ nouns, ...(formulas ? { formulas } : {}), predicates: { ...predicates, [HIDDEN]: { predicate: asked } } }, goal.compiled.limits, true)
	if (!('order' in compiled))
		return undefined
	const { formula: _, ...rest } = goal
	return { ...rest, compiled, kind: 'never', predicate: HIDDEN }
}

/**
 * 主張和它的前提用到的公式、Predicate 裡，和 list 有關的門檻。逐筆比的只有讀到清單的值時才算（例如 `forall` 裡比每間教室的容量和報名人數），這時問的是有沒有一筆碰得到；
 * 只讀欄位和純量的和筆數無關，不列。
 */
function thresholdsOf(goal: Goal): readonly Threshold[] {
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
	// 依賴裡的名詞都是輸入；讀清單公式的 `list` 只寫名稱，下面的 `list` 已經算到。
	const isList = (name: string): boolean => definition.nouns[name]!.type.type === 'list'
	const readsList = (value: unknown): boolean => {
		if (typeof value !== 'object' || value === null)
			return false
		const { list, position, formula, predicate } = value as Record<string, unknown>
		// 筆數不夠多時沒有那麼後面的一筆，位置也看得出筆數。
		return typeof list === 'string'
			|| typeof position === 'string'
			|| (typeof formula === 'string' && dependencies.formulas[formula]!.transitiveNouns.some(isList))
			|| (typeof predicate === 'string' && dependencies.predicates[predicate]!.transitiveNouns.some(isList))
			|| Object.values(value)
				.some(readsList)
	}
	const found = new Map<string, Threshold>((goal.touch ?? []).map(near => [JSON.stringify({ near }), { near }]))
	const sites = new Map(compiled.comparisons.map(site => [JSON.stringify(site.path), site]))
	/** 兩邊相等、一邊大、另一邊大。 */
	const between = (left: ExpressionNode, right: ExpressionNode, near: ExpressionPredicate = { op: 'eq', args: [left, right] }): Threshold =>
		({ near, sides: [{ op: 'lt', args: [left, right] }, { op: 'gt', args: [left, right] }] })
	/** 位置在 `path` 的比較的門檻；不是數值的比較時是空的。 */
	const compared = (value: unknown, path: SourcePath): readonly Threshold[] => {
		const { op, args } = value as { op?: unknown, args: readonly [ExpressionNode, ExpressionNode | readonly ExpressionNode[]] }
		const key = JSON.stringify(path)
		if (op === 'in')
			return compiled.sides.has(key) ? (args[1] as readonly ExpressionNode[]).map(item => between(args[0], item)) : []
		const site = sites.get(key)
		if (!site || site.operand !== 'number')
			return []
		const [left, right] = args as readonly [ExpressionNode, ExpressionNode]
		// 嚴格的比較和「不等於」成立的時候兩邊本來就不會相等，差一格就是碰到門檻。
		if (site.operator === 'eq' || site.operator === 'lte' || site.operator === 'gte')
			return [between(left, right)]
		const step = site.scale! === 0 ? '1' : `0.${'0'.repeat(site.scale! - 1)}1`
		const { currency, unit } = compiled.dimensions.get(key)!
		const apart = (difference: string): ExpressionPredicate => ({ op: 'eq', args: [{ op: 'sub', args: [left, right] }, { literal: site.time
			? { type: 'duration', value: formatDuration(difference) }
			: { ...(currency === undefined ? { type: difference.includes('.') ? 'decimal' : 'integer' } : { type: 'money', currency }), value: difference, ...(unit === undefined ? {} : { unit }) } as ExpressionLiteral }] })
		return [between(left, right, { op: 'any', args: [{ op: 'eq', args: [left, right] }, apart(step), apart(`-${step}`)] })]
	}
	/** `around` 是外到內每一層逐筆求值的 list 和代號。 */
	const walk = (value: unknown, path: SourcePath, around: readonly { readonly list: string, readonly as?: string, readonly within?: ExpressionWithinItem, readonly at?: string }[]): void => {
		if (typeof value !== 'object' || value === null)
			return
		const node = value as { op?: unknown, args?: readonly ExpressionNode[], list?: unknown, as?: string, within?: ExpressionWithinItem, at?: string, where?: ExpressionPredicate, limit?: ExpressionNode, rounding?: unknown }
		const here = [...compared(value, path)]
		// `min`、`max` 換成另一個運算元的地方也是門檻，例如 `min(報名人數, 名額)`。
		if (node.op === 'min' || node.op === 'max') {
			node.args!.forEach((left, index) => node.args!.slice(index + 1)
				.forEach(right => here.push(between(left, right))))
		}
		// 捨入（和除法、乘法帶的捨入）：結果一直是 0 時，還沒看到它跳一格。
		if (node.rounding !== undefined)
			here.push({ near: { op: 'neq', args: [value as ExpressionNode, { op: 'sub', args: [value as ExpressionNode, value as ExpressionNode] }] } })
		// `collect` 要有兩筆符合，排序和並列才看得出來。
		if (node.op === 'collect') {
			const matching = { op: 'count', list: node.list as string, ...(node.as === undefined ? {} : { as: node.as }), ...(node.within ? { within: node.within } : {}), ...(node.at === undefined ? {} : { at: node.at }), ...(node.where ? { where: node.where } : {}) } as const
			here.push({ near: { op: 'eq', args: [matching, { literal: { type: 'integer', value: '2' } }] } })
			// `limit` 要真的截掉過，才看得出截在哪裡。
			if (node.limit)
				here.push({ near: { op: 'gt', args: [matching, node.limit] } })
		}
		for (const threshold of here) {
			if (!readsList(threshold.near))
				continue
			// 每一層都有一筆碰得到；由裡往外包，才讀得到外面那幾筆。
			const some = (holds: ExpressionPredicate): ExpressionPredicate => around.reduceRight<ExpressionPredicate>((inside, item) => ({ op: 'exists', ...item, holds: inside }), holds)
			const asked: Threshold = { near: some(threshold.near), ...(threshold.sides ? { sides: [some(threshold.sides[0]), some(threshold.sides[1])] } : {}) }
			found.set(JSON.stringify(asked), asked)
		}
		const inside = typeof node.list === 'string' ? [...around, { list: node.list, ...(node.as === undefined ? {} : { as: node.as }), ...(node.within ? { within: node.within } : {}), ...(node.at === undefined ? {} : { at: node.at }) }] : around
		// `limit` 在清單外面求。
		for (const [key, item] of Object.entries(value))
			walk(item, [...path, Array.isArray(value) ? Number(key) : key], key === 'limit' && node.op === 'collect' ? around : inside)
	}
	const add = (threshold: Threshold): void => {
		if (readsList(threshold.near))
			found.set(JSON.stringify(threshold), threshold)
	}
	for (const name of [...used.formulas].sort()) {
		const { type, expression } = definition.formulas![name]!
		walk(expression, ['formulas', name, 'expression'], [])
		// 公式宣告的範圍：「在範圍裡」問的是它自己的，「求值不失敗」還有它用到的每一個。
		if (goal.kind === 'defined' || (goal.kind === 'range' && name === goal.formula)) {
			if (type.type === 'list') {
				const { maxItems, fields } = type as DeepReadonly<ExpressionListType>
				if (maxItems !== undefined)
					add({ near: { op: 'eq', args: [{ op: 'count', list: name }, { literal: { type: 'integer', value: String(maxItems) } }] } })
				for (const field of Object.keys(fields)) {
					const read: ExpressionNode = { field }
					boundsOf(fieldScalar(definition, fields[field]!))
						.forEach(bound => add({ near: { op: 'exists', list: name, holds: { op: 'all', args: [{ op: 'isPresent', args: [read] }, { op: 'eq', args: [read, bound] }] } } }))
				}
				continue
			}
			boundsOf(type as DeepReadonly<ExpressionScalarType>)
				.forEach(bound => add({ near: { op: 'eq', args: [{ formula: name }, bound] } }))
		}
	}
	for (const name of [...used.predicates].sort())
		walk(definition.predicates![name]!.predicate, ['predicates', name, 'predicate'], [])
	return [...found.values()]
}

/** 型別寫了的上下界。 */
function boundsOf(type: DeepReadonly<ExpressionScalarType>): readonly ExpressionNode[] {
	const { min, max } = type as { min?: string, max?: string }
	return [min, max].flatMap(bound => bound === undefined ? [] : [boundLiteral(type as NumericExpressionType, bound)])
}
