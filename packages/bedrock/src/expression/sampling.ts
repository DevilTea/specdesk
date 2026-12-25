// 抽樣（W-03b3、D347 第 1 點、D328）：依名詞的型別和範圍產生合法輸入，拿去檢查一個主張；找到反例時縮到局部最小。
// 同一份定義、主張、種子和預算，產生的樣本、找到的反例和縮小的結果一定相同：亂數只用這裡的產生器，不讀時間和環境。
// 樣本怎麼產生見 samples.ts。
import type { ExpressionBounded } from './bounded-proof'
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { StepBudget } from './pattern'
import type { ClaimTarget, ExpressionClaim, ExpressionProofIncompleteReason, ExpressionProofLimits, ExpressionProofMethod } from './proof'
import type { Cell, Row, Sample, Slot, Space } from './samples'
import type { ExpressionDiagnostic, ExpressionInputs } from './types'
import { proveWithinSize } from './bounded-proof'
import { diagnostic, getCompiled } from './definition'
import { originalDiagnostic, originalInputs } from './own-reads'
import { spend } from './pattern'
import { askedOwn, asksFailure, asksFollowUp, checkClaim, claimNouns, proveExpression, reachOf, readClaim, readProofLimits } from './proof'
import { anchor, emptied, generator, inputsOf, keeping, nested, repaired, repairedSamples, sampleOf, samplesOf, spaceOf, stable } from './samples'
import { NUMBER } from './shape'

/** 抽樣的設定。 */
export interface ExpressionSamplingOptions {
	/** 亂數的種子。沒給時用定義的內容算，所以同一份定義每次的結果相同。 */
	seed?: string
	/** 最多檢查幾個樣本。 */
	samples?: number
	/** 縮小反例時最多試幾個候選。 */
	shrinkSteps?: number
	/** 另外的門檻（十進位字串），例如呼叫端的表格用到的區間端點；產生器會取它們在格點上的本身和兩側。 */
	thresholds?: readonly string[]
}

export const DEFAULT_EXPRESSION_SAMPLING: Readonly<{ samples: number, shrinkSteps: number }> = Object.freeze({ samples: 200, shrinkSteps: 500 })

/**
 * 樣本的去向：`checked` 是檢查到主張的（包括反例那一個）；`unmet` 是前提不成立；`discarded` 是性質的第二組輸入超出範圍；
 * `failed` 是求值失敗（主張不把它當反例時）；`limited` 是超過求值的上限。
 */
export interface ExpressionSampleCounts {
	samples: number
	checked: number
	unmet: number
	discarded: number
	failed: number
	limited: number
}

/**
 * 抽樣的結果：
 * - `passed`：檢查到的樣本都沒有反例。這只是抽樣通過，不是證明。
 * - `counterexample`：`inputs` 是縮小之後的反例，寫法和求值的輸入相同；主張是性質時 `followUp` 是它的第二組輸入；主張是 `fits`、`linked` 時 `diagnostic` 指出不合法的地方；主張是 `given` 時 `diagnostic` 是那次求值的
 *   診斷，寫出在哪裡讀到沒有的值和是哪一個（`absent`）。
 *   `minimal` 是有沒有縮到局部最小：拿掉 list 的任何一筆、任何一個數值往 0（或範圍最靠近 0 的一端）走一格、enum 換成
 *   排在前面的值、boolean 從 true 換成 false，都不再是反例。縮小的預算先用完時是 false。
 * - `incomplete`：`invalid` 是 handle 或主張不合法；`no-samples` 是沒有任何樣本檢查到主張（全部是前提不成立、捨棄或
 *   求值失敗）；`limit` 是主張是 `defined`、而且有樣本超過求值的上限（`diagnostics` 是那個上限）；`budget` 是比對樣式的步數用完，沒有
 *   檢查完全部的樣本，也還沒找到反例（`counts` 是用完之前檢查的）。
 */
export type ExpressionSampleResult
	= | { status: 'passed', counts: ExpressionSampleCounts }
		| { status: 'counterexample', inputs: ExpressionInputs, followUp?: ExpressionInputs, diagnostic?: ExpressionDiagnostic, minimal: boolean, counts: ExpressionSampleCounts }
		| { status: 'incomplete', reason: 'invalid' | 'no-samples' | 'limit' | 'budget', counts?: ExpressionSampleCounts, diagnostics: readonly ExpressionDiagnostic[] }

/**
 * 先證明、證不出再抽樣的結果（D347 第 4 點）：
 * - `proved`：證明。
 * - `counterexample`：反例，縮小過；`found` 是證明層找到的還是抽樣找到的。
 * - `sampled`：證不出（`proof` 是原因），抽樣沒有反例。`bounded` 是限定大小查到幾筆（bounded-proof.ts）：證不出的原因是預算用完或 list 沒有 `maxItems`，而且至少查完一筆時才有。
 * - `incomplete`：主張不合法，或證不出、抽樣也沒有完成（`proof` 是證不出的原因）。問第二組輸入合不合法、而且證得出沒有反例時，找不到一組檢查得到的輸入也是（這時沒有 `proof`）。`vacuous` 是主張是性質（或 `fits`、`linked`）、而且證明了沒有
 *   任何輸入檢查得到它（前提不會成立、第二組輸入一定超出範圍，或求值一定失敗）；`method` 是這個證明的方法。
 */
export type ExpressionCheckResult
	= | { status: 'proved', method: ExpressionProofMethod }
		| { status: 'incomplete', reason: 'vacuous', method: ExpressionProofMethod }
		| { status: 'counterexample', found: 'proof' | 'sample', inputs: ExpressionInputs, followUp?: ExpressionInputs, diagnostic?: ExpressionDiagnostic, minimal: boolean, counts?: ExpressionSampleCounts }
		| { status: 'sampled', proof: { reason: ExpressionProofIncompleteReason, diagnostics: readonly ExpressionDiagnostic[] }, counts: ExpressionSampleCounts, bounded?: ExpressionBounded }
		| { status: 'incomplete', reason: 'invalid' | 'no-samples' | 'limit' | 'budget', proof?: { reason: ExpressionProofIncompleteReason, diagnostics: readonly ExpressionDiagnostic[] }, counts?: ExpressionSampleCounts, diagnostics: readonly ExpressionDiagnostic[] }

/** 抽樣檢查一個主張（或 mutant、分支、切換點）時最多比對幾步樣式；縮小反例另外有一份一樣多的。 */
export const MAX_SAMPLE_STEPS = 10_000_000

/**
 * 把反例縮到局部最小：list 先清空、再一筆一筆拿掉；數值往最靠近 0 的值走（先直接換成目標，不行再用二分找還是反例的
 * 最近一格）；enum 換成排在前面的值；boolean 換成 false；可以沒有值的先換成沒有值。整輪都沒有變化時停下來，那時每一種單步的縮小都不再是反例。
 */
function shrink(space: Space, start: Sample, fails: (sample: Sample) => boolean, maxSteps: number, steps: StepBudget = { left: MAX_SAMPLE_STEPS }): { shrunk: Sample, minimal: boolean } {
	let current = start
	const budget = { left: maxSteps, exhausted: false }
	const attempt = (candidate: Sample): boolean => {
		if (budget.left === 0) {
			budget.exhausted = true
			return false
		}
		budget.left--
		// 比對樣式的步數用完時，這一個和後面的都沒有檢查。
		const failed = spend(steps, () => fails(candidate))
		if (failed === undefined)
			[budget.left, budget.exhausted] = [0, true]
		if (!failed)
			return false
		current = candidate
		return true
	}
	const shrinkCell = (slot: Slot, cell: Cell, change: (value: Cell) => Sample): boolean => {
		// 外層的 `record` 換成沒有給時，裡面的也跟著沒有值；`onlyIf` 看的欄位換了值時，受它決定的跟著有值或沒有值。
		const put = (value: Cell): Sample => emptied(space, nested(space, change(value)))
		if (cell === null)
			return false
		if (slot.optional && attempt(put(null)))
			return true
		if (slot.kind === 'boolean')
			return cell === true && attempt(put(false))
		if (slot.kind === 'enum') {
			return slot.values.slice(0, slot.values.indexOf(cell as string))
				.some(value => attempt(put(value)))
		}
		if (slot.kind === 'text') {
			return slot.pool.slice(0, slot.pool.indexOf(cell as string))
				.some(value => attempt(put(value)))
		}
		if (slot.kind === 'set') {
			// 一次拿掉一個值。
			const values = cell as readonly string[]
			return values.some(value => attempt(put(values.filter(item => item !== value))))
		}
		const value = cell as bigint
		const target = anchor(slot)
		if (value === target)
			return false
		if (attempt(put(target)))
			return true
		const step = value > target ? 1n : -1n
		if (value - step === target || !attempt(put(value - step)))
			return false
		// `low` 不是反例、`high` 是反例，兩者之間二分，停在相鄰的兩格。
		let low = target
		let high = value - step
		while (high - low !== step && !budget.exhausted) {
			const middle = low + (high - low) / 2n
			if (attempt(put(middle)))
				high = middle
			else
				low = middle
		}
		return true
	}
	let changed = true
	while (changed && !budget.exhausted) {
		changed = false
		for (const [name, slot] of space) {
			if (slot.kind !== 'list') {
				changed = shrinkCell(slot, current.get(name) as Cell, value => new Map(current)
					.set(name, value)) || changed
				continue
			}
			const rows = (): readonly Row[] => current.get(name) as readonly Row[]
			if (rows().length > 0 && attempt(keeping(space, current, name, () => false))) {
				changed = true
			}
			for (let index = 0; index < rows().length;) {
				if (attempt(keeping(space, current, name, (_, position) => position !== index))) {
					changed = true
				}
				else {
					index++
				}
			}
			for (let index = 0; index < rows().length; index++) {
				for (const [field, fieldSlot] of slot.fields) {
					const put = (value: Cell): Sample => new Map(current)
						.set(name, rows()
							.map((row, position) => position === index ? { ...row, [field]: value } : row))
					changed = shrinkCell(fieldSlot, rows()[index]![field]!, put) || changed
				}
			}
		}
	}
	return { shrunk: current, minimal: !budget.exhausted }
}

interface Settings { readonly seed: string | undefined, readonly samples: number, readonly shrinkSteps: number, readonly thresholds: readonly string[] }

function readSettings(options: ExpressionSamplingOptions): Settings {
	const settings = { ...DEFAULT_EXPRESSION_SAMPLING, ...options }
	for (const key of ['samples', 'shrinkSteps'] as const) {
		if (!Number.isSafeInteger(settings[key]) || settings[key] < 0)
			throw new RangeError(`Invalid expression sampling option: ${key}.`)
	}
	if (settings.seed !== undefined && typeof settings.seed !== 'string')
		throw new RangeError('Invalid expression sampling option: seed.')
	const thresholds = settings.thresholds ?? []
	if (!Array.isArray(thresholds) || thresholds.some(item => typeof item !== 'string' || !NUMBER.test(item)))
		throw new RangeError('Invalid expression sampling option: thresholds.')
	return { seed: settings.seed, samples: settings.samples, shrinkSteps: settings.shrinkSteps, thresholds }
}

/** 縮小一個已知的反例，回傳縮小後的輸入和它的第二組輸入。比對樣式的步數用完時停在目前最小的，`minimal` 是 false。 */
function minimized(handle: ValidatedExpressionDefinition, target: ClaimTarget, space: Space, start: Sample, settings: Settings): { inputs: ExpressionInputs, followUp?: ExpressionInputs, diagnostic?: ExpressionDiagnostic, minimal: boolean } {
	const { shrunk, minimal } = shrink(space, start, candidate => checkClaim(handle, target, inputsOf(space, candidate)).outcome === 'counterexample', settings.shrinkSteps)
	const inputs = inputsOf(space, shrunk)
	const { followUp, diagnostic: found } = checkClaim(handle, target, inputs)
	return { inputs, ...(followUp ? { followUp } : {}), ...((asksFailure(target.kind) || asksFollowUp(target.kind)) && found ? { diagnostic: found } : {}), minimal }
}

function plan(compiled: CompiledExpression, target: ClaimTarget, settings: Settings, nouns = claimNouns(compiled, target)): { space: Space, samples: Generator<Sample> } {
	const space = spaceOf(compiled, nouns, settings.thresholds)
	// 主張也算進種子：同一份定義的不同主張用不同的樣本。
	const random = generator(`${settings.seed ?? stable(compiled.definition)}\n${stable(target)}`)
	return { space, samples: repairedSamples(space, samplesOf(space, random, settings.samples)) }
}

/**
 * 內部用：一個主張用到的名詞的樣本，一次拿一組，順序和抽樣檢查的相同。分支的分析也用它（主張寫成那個公式或 Predicate 的
 * `defined`）。`nouns` 是要產生的名詞，沒給是主張用到的。
 */
export function inputStream(compiled: CompiledExpression, target: ClaimTarget, options: ExpressionSamplingOptions, nouns?: readonly string[]): { readonly samples: number, readonly next: () => ExpressionInputs } {
	const settings = readSettings(options)
	const { space, samples } = plan(compiled, target, settings, nouns)
	return { samples: settings.samples, next: () => inputsOf(space, samples.next().value as Sample) }
}

/**
 * 內部用：把一組合法的輸入縮到局部最小，`fails` 是「還是要找的那種輸入」。mutant 的見證用它（主張寫成那個公式或 Predicate
 * 的 `defined`，只是用來決定有哪些名詞）。`steps` 是還可以比對幾步樣式，`nouns` 是 `inputs` 裡要留下的名詞，沒給是主張用到的。
 */
export function shrinkInputs(compiled: CompiledExpression, target: ClaimTarget, inputs: ExpressionInputs, fails: (inputs: ExpressionInputs) => boolean, options: ExpressionSamplingOptions, steps: StepBudget, nouns = claimNouns(compiled, target)): { inputs: ExpressionInputs, minimal: boolean } {
	const settings = readSettings(options)
	const space = spaceOf(compiled, nouns, settings.thresholds)
	const { shrunk, minimal } = shrink(space, sampleOf(space, inputs), candidate => fails(inputsOf(space, candidate)), settings.shrinkSteps, steps)
	return { inputs: inputsOf(space, shrunk), minimal }
}

/** 抽樣會檢查的輸入，依序列出。不從套件的入口匯出：測試用它看產生器的順序和偏向。 */
export function sampleInputs(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: ExpressionSamplingOptions = {}): ExpressionInputs[] {
	const compiled = getCompiled(handle)!
	const stream = inputStream(compiled, readClaim(compiled, claim) as ClaimTarget, options)
	return Array.from({ length: stream.samples }, () => stream.next())
}

/** 一組輸入修成符合參照完整性之後的樣子（D467 (2)）。不從套件的入口匯出：測試用它看修的規則。 */
export function repairInputs(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, inputs: ExpressionInputs): ExpressionInputs {
	const compiled = getCompiled(handle)!
	const space = spaceOf(compiled, claimNouns(compiled, readClaim(compiled, claim) as ClaimTarget), readSettings({}).thresholds)
	return inputsOf(space, repaired(space, sampleOf(space, inputs)))
}

function run(handle: ValidatedExpressionDefinition, compiled: CompiledExpression, target: ClaimTarget, settings: Settings): ExpressionSampleResult {
	const { space, samples } = plan(compiled, target, settings)
	const counts: ExpressionSampleCounts = { samples: 0, checked: 0, unmet: 0, discarded: 0, failed: 0, limited: 0 }
	const subject = target.property !== undefined ? ['properties', target.property] : target.formula !== undefined ? ['formulas', target.formula] : ['predicates', target.predicate!]
	const steps: StepBudget = { left: MAX_SAMPLE_STEPS }
	let limit: ExpressionDiagnostic | undefined
	while (counts.samples < settings.samples) {
		const candidate = samples.next().value as Sample
		const check = spend(steps, () => checkClaim(handle, target, inputsOf(space, candidate)))
		if (!check)
			return { status: 'incomplete', reason: 'budget', counts, diagnostics: [diagnostic('SAMPLE_LIMIT', subject, `Matching the patterns took more than ${MAX_SAMPLE_STEPS} steps, so only ${counts.samples} of ${settings.samples} samples were checked`, 'incomplete')] }
		counts.samples++
		if (check.outcome === 'counterexample') {
			counts.checked++
			return { status: 'counterexample', ...minimized(handle, target, space, candidate, settings), counts }
		}
		if (check.outcome === 'holds') {
			counts.checked++
			continue
		}
		counts[check.outcome]++
		if (check.outcome === 'limited')
			limit ??= check.diagnostic
	}
	// 「求值不會失敗」的主張碰到求值的上限時不能算通過：上限不在主張的範圍裡，這個樣本沒有檢查到（D395）。
	if ((target.kind === 'defined' || asksFailure(target.kind)) && limit)
		return { status: 'incomplete', reason: 'limit', counts, diagnostics: [limit] }
	if (counts.checked === 0) {
		const message = `No sample reached the claim: ${counts.unmet} unmet, ${counts.discarded} discarded, ${counts.failed} failed, ${counts.limited} over the evaluation limits`
		return { status: 'incomplete', reason: 'no-samples', counts, diagnostics: [diagnostic('SAMPLE_LIMIT', subject, message, 'incomplete')] }
	}
	return { status: 'passed', counts }
}

/** 改寫出來的定義（own-reads.ts）上的結果換回作者寫的：拿掉多出來的名詞，診斷指到原本的定義。 */
function withoutCopies<T extends ExpressionSampleResult | ExpressionCheckResult>(result: T): T {
	if (result.status === 'counterexample') {
		const { followUp, diagnostic: found } = result
		return {
			...result,
			inputs: originalInputs(result.inputs),
			...(followUp ? { followUp: originalInputs(followUp) } : {}),
			...(found ? { diagnostic: originalDiagnostic(found) } : {}),
		}
	}
	return {
		...result,
		...('diagnostics' in result ? { diagnostics: result.diagnostics.map(originalDiagnostic) } : {}),
		...('proof' in result && result.proof ? { proof: { ...result.proof, diagnostics: result.proof.diagnostics.map(originalDiagnostic) } } : {}),
	}
}

/**
 * 抽樣檢查一個主張（寫法和 `proveExpression` 的主張相同）。樣本是主張用到的名詞的合法輸入，偏向範圍的兩端和定義裡的
 * 門檻兩側；找到反例時縮到局部最小。同一份定義、主張和設定，結果一定相同。
 */
export function sampleExpression(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: ExpressionSamplingOptions = {}): ExpressionSampleResult {
	const settings = readSettings(options)
	const own = askedOwn(handle, claim)
	if (own)
		return withoutCopies(sampleExpression(own.handle, own.claim, options))
	const compiled = getCompiled(handle)
	if (!compiled)
		return { status: 'incomplete', reason: 'invalid', diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', [], 'Sampling requires a validated definition')] }
	const target = readClaim(compiled, claim)
	if ('code' in target)
		return { status: 'incomplete', reason: 'invalid', diagnostics: [target] }
	return run(handle, compiled, target, settings)
}

/** 抽樣之前先用幾分之一的預算證明。 */
const FIRST_TRY = 8

/**
 * 檢查一個主張：先證明；證明層找到反例就縮小後回報；證不出時抽樣（D347 第 4 點：證得出的是證明，否則是抽樣通過）。
 * `limits` 是證明的預算，其餘是抽樣的設定。
 *
 * 證明（含限定大小的）先用 {@link FIRST_TRY} 分之一的預算試一次；做不完就先抽樣，抽樣找到反例就不用再證：難證的錯主張常常一抽就中，用完預算卻要好幾秒。
 * 抽樣沒有反例時再用完整的預算證，所以證得出什麼不受影響。
 */
export function checkExpression(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: ExpressionSamplingOptions & { limits?: Partial<ExpressionProofLimits> } = {}): ExpressionCheckResult {
	const { limits, ...sampling } = options
	const settings = readSettings(sampling)
	const own = askedOwn(handle, claim)
	if (own)
		return withoutCopies(checkExpression(own.handle, own.claim, options))
	const budget = limits === undefined ? {} : { limits }
	const { maxWork, maxCases, maxNodes } = readProofLimits(limits)
	const part = (limit: number) => Math.max(1, Math.floor(limit / FIRST_TRY))
	const first = proveBothWays(handle, claim, { limits: { ...limits, maxWork: part(maxWork), maxCases: part(maxCases), maxNodes: part(maxNodes) } })
	if (first.proof.status === 'incomplete' && first.proof.reason === 'invalid')
		return { status: 'incomplete', reason: 'invalid', diagnostics: first.proof.diagnostics }
	const compiled = getCompiled(handle)!
	const target = readClaim(compiled, claim) as ClaimTarget
	// 主張是性質（或問它的第二組輸入）、而且證明了它檢查不到任何輸入時的結果（D360 第 2 點、D361）；別的主張或證不出來時沒有。
	const vacuous = (): ExpressionCheckResult | undefined => {
		if (target.kind !== 'property' && !asksFollowUp(target.kind))
			return undefined
		const reach = reachOf(handle, target, limits)
		if (reach.status === 'none')
			return { status: 'incomplete', reason: 'vacuous', method: reach.method }
		// 問第二組輸入合不合法時，證明之外還要真的有一組檢查得到：證明層找不到就抽樣找。
		const sampled = reach.status === 'unknown' && asksFollowUp(target.kind) ? run(handle, compiled, target, settings) : undefined
		return sampled?.status === 'incomplete' ? sampled : undefined
	}
	const settled = ({ proof, within }: ReturnType<typeof proveBothWays>): ExpressionCheckResult | undefined => {
		// 什麼都檢查不到的性質也證得出來（沒有輸入可以反駁），這時不能回報成證明。
		const proved = [proof, within].find(result => result.status === 'proved')
		if (proved)
			return vacuous() ?? proved as ExpressionCheckResult
		const refuted = [proof, within].find(result => result.status === 'counterexample')
		if (!refuted)
			return undefined
		const space = spaceOf(compiled, claimNouns(compiled, target), settings.thresholds)
		return { status: 'counterexample', found: 'proof', ...minimized(handle, target, space, sampleOf(space, (refuted as { inputs: ExpressionInputs }).inputs), settings) }
	}
	const early = settled(first)
	if (early)
		return early
	const result = run(handle, compiled, target, settings)
	if (result.status === 'counterexample')
		return { ...result, found: 'sample' }
	// 不看第一輪的原因來省這一次：清單沒有上限、或分成好幾個問題時，回報的原因不是預算，也可能是預算不夠。
	const full = proveBothWays(handle, claim, budget)
	const late = settled(full)
	if (late)
		return late
	const { reason, diagnostics } = full.proof as Extract<typeof full.proof, { status: 'incomplete' }>
	const unproved = { reason: reason as Exclude<typeof reason, 'invalid'>, diagnostics }
	if (result.status === 'passed')
		return { status: 'sampled', proof: unproved, counts: result.counts, ...(full.within.status === 'bounded' ? { bounded: full.within.bounded } : {}) }
	// 沒有樣本檢查到性質：證得出它本來就檢查不到任何輸入時，回報那個證明，不是「樣本不夠」。
	const nothing = result.reason === 'no-samples' ? vacuous() : undefined
	return nothing && 'method' in nothing ? nothing : { ...result, proof: unproved }
}

/** 先證整個範圍；查不完、又讀 list 的，再從 0 筆往上查到做得完的大小。 */
function proveBothWays(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: { limits?: Partial<ExpressionProofLimits> }) {
	const proof = proveExpression(handle, claim, options)
	const within = proof.status === 'incomplete' && (proof.reason === 'budget' || proof.reason === 'unbounded-list') ? proveWithinSize(handle, claim, options) : { status: 'none' as const }
	return { proof, within }
}
