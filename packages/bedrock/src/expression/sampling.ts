// 抽樣（W-03b3、D347 第 1 點、D328）：依名詞的型別和範圍產生合法輸入，拿去檢查一個主張；找到反例時縮到局部最小。
// 同一份定義、主張、種子和預算，產生的樣本、找到的反例和縮小的結果一定相同：亂數只用這裡的產生器，不讀時間和環境。
// 樣本怎麼產生見 samples.ts。
import type { BoundedProgress, ExpressionBounded, OtherInput } from './bounded-proof'
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { OwnReads } from './own-reads'
import type { StepBudget } from './pattern'
import type { ClaimTarget, ExpressionClaim, ExpressionProofIncompleteReason, ExpressionProofLimits, ExpressionProofMethod } from './proof'
import type { Cell, Row, Sample, Slot, Space } from './samples'
import type { ExpressionDiagnostic, ExpressionInputs } from './types'
import { noProgress, otherInput, premiseWitnesses, proveWithinSize } from './bounded-proof'
import { diagnostic, getCompiled } from './definition'
import { originalDiagnostic, originalInputs } from './own-reads'
import { spend } from './pattern'
import { askedOwn, asksFailure, asksFollowUp, checkClaim, claimNouns, defaultInput, proveExpression, reachOf, readClaim, readProofLimits } from './proof'
import { anchor, emptied, everySample, generator, inputsOf, keeping, nearby, nested, repaired, repairedSamples, sampleOf, samplesOf, spaceOf, stable } from './samples'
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

/**
 * 檢查到主張的樣本至少要有幾個，才能說抽樣通過（D526）；總共抽的比它少時，要每一個都檢查到。前提擋掉一部分樣本時，重複的只算一個。少於這個數是檢查沒有完成（`few-samples`）：200 個裡只有 1 個符合前提時，沒有反例
 * 說明不了什麼。證得出前提成立的輸入本來就只有這幾種時不算少（{@link ExpressionSampleResult} 的 `exhausted`）。
 */
export const MIN_CHECKED_SAMPLES = 10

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
 * - `passed`：檢查到的樣本都沒有反例。這只是抽樣通過，不是證明。`exhausted` 是檢查到的不到 {@link MIN_CHECKED_SAMPLES} 種，但證得出前提成立的輸入只有這幾種，全部檢查過了；或合法的輸入本來就不多，每一種都檢查過了。`distinct` 是檢查到主張的有幾種不同的輸入，前提擋掉一部分、而且有重複時才有。
 * - `counterexample`：`inputs` 是縮小之後的反例，寫法和求值的輸入相同；主張是性質時 `followUp` 是它的第二組輸入；主張是 `fits`、`linked` 時 `diagnostic` 指出不合法的地方；主張是 `given`、問性質的 `defined` 時 `diagnostic` 是那次求值的
 *   診斷，寫出在哪裡讀到沒有的值和是哪一個（`absent`）。
 *   `minimal` 是有沒有縮到局部最小：拿掉 list 的任何一筆、任何一個數值往 0（或範圍最靠近 0 的一端）走一格、enum 換成
 *   排在前面的值、boolean 從 true 換成 false，都不再是反例。縮小的預算先用完時是 false。
 * - `incomplete`：`invalid` 是 handle 或主張不合法；`no-samples` 是沒有任何樣本檢查到主張（全部是前提不成立、捨棄或
 *   求值失敗），合法的輸入本來就不多、每一種都看過而且前提都不成立時另外有 `exhausted`；`few-samples` 是檢查到主張的輸入少於 {@link MIN_CHECKED_SAMPLES} 種（`distinct`），都沒有反例，也不知道還有沒有別種；`limit` 是主張是 `defined`、而且有樣本超過求值的上限（`diagnostics` 是那個上限）；`budget` 是比對樣式的步數用完，沒有
 *   檢查完全部的樣本，也還沒找到反例（`counts` 是用完之前檢查的）。
 */
export type ExpressionSampleResult
	= | { status: 'passed', counts: ExpressionSampleCounts, distinct?: number, exhausted?: true }
		| { status: 'counterexample', inputs: ExpressionInputs, followUp?: ExpressionInputs, diagnostic?: ExpressionDiagnostic, minimal: boolean, counts: ExpressionSampleCounts }
		| { status: 'incomplete', reason: 'invalid' | 'no-samples' | 'few-samples' | 'limit' | 'budget', counts?: ExpressionSampleCounts, distinct?: number, exhausted?: true, diagnostics: readonly ExpressionDiagnostic[] }

/**
 * 先證明、證不出再抽樣的結果（D347 第 4 點）：
 * - `proved`：證明。
 * - `counterexample`：反例，縮小過；`found` 是證明層找到的還是抽樣找到的。
 * - `sampled`：證不出（`proof` 是原因），抽樣沒有反例；`distinct`、`exhausted` 同 {@link ExpressionSampleResult}。`bounded` 是限定大小查到幾筆（bounded-proof.ts）：證不出的原因是預算用完或 list 沒有 `maxItems`，而且至少查完一筆時才有。限定大小全部成立、
 *   而且碰得到要緊的地方時，檢查到的樣本再少也是這個結果：那是證明，不靠抽樣，`counts` 照實寫。
 * - `incomplete`：主張不合法，或證不出、抽樣也沒有完成（`proof` 是證不出的原因，`bounded` 同上，`exhausted` 同 {@link ExpressionSampleResult} 的 `no-samples`）。問第二組輸入合不合法、而且證得出沒有反例時，找不到一組檢查得到的輸入也是（這時沒有 `proof`）。`vacuous` 是主張是性質（或 `fits`、`linked`）、而且證明了沒有
 *   任何輸入檢查得到它（前提不會成立、第二組輸入一定超出範圍，或求值一定失敗）；`method` 是這個證明的方法。
 */
export type ExpressionCheckResult
	= | { status: 'proved', method: ExpressionProofMethod }
		| { status: 'incomplete', reason: 'vacuous', method: ExpressionProofMethod }
		| { status: 'counterexample', found: 'proof' | 'sample', inputs: ExpressionInputs, followUp?: ExpressionInputs, diagnostic?: ExpressionDiagnostic, minimal: boolean, counts?: ExpressionSampleCounts }
		| { status: 'sampled', proof: { reason: ExpressionProofIncompleteReason, diagnostics: readonly ExpressionDiagnostic[] }, counts: ExpressionSampleCounts, distinct?: number, exhausted?: true, bounded?: ExpressionBounded }
		| { status: 'incomplete', reason: 'invalid' | 'no-samples' | 'few-samples' | 'limit' | 'budget', proof?: { reason: ExpressionProofIncompleteReason, diagnostics: readonly ExpressionDiagnostic[] }, counts?: ExpressionSampleCounts, distinct?: number, exhausted?: true, bounded?: ExpressionBounded, diagnostics: readonly ExpressionDiagnostic[] }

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
	return { inputs, ...(followUp ? { followUp } : {}), ...((asksFailure(target.kind) || asksFollowUp(target.kind) || (target.kind === 'defined' && target.property !== undefined)) && found ? { diagnostic: found } : {}), minimal }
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

/** 檢查到主張的樣本不到全部的 `share` 分之一時，另外從前提成立的輸入出發再抽，抽到那麼多為止；最多再抽全部的 `times` 倍。 */
const NEARBY = { share: 2, times: 4 } as const
/** 檢查到主張的樣本太少時，合法的輸入在樣本數的這個倍數以內就全部檢查。 */
const EVERY = 10

/** 證明層幫抽樣的兩件事：檢查到主張的樣本太少時當起點的輸入，和前提成立的輸入還有沒有別種。 */
interface Help { readonly witnesses: () => readonly ExpressionInputs[], readonly other: (checked: readonly ExpressionInputs[]) => OtherInput }
function helpFor(handle: ValidatedExpressionDefinition, compiled: CompiledExpression, target: ClaimTarget, limits: ExpressionProofLimits): Help {
	let known: readonly ExpressionInputs[] | undefined
	return { witnesses: () => known ??= premiseWitnesses(handle, compiled, target, limits), other: otherInput(compiled, target, limits) }
}

function run(handle: ValidatedExpressionDefinition, compiled: CompiledExpression, target: ClaimTarget, settings: Settings, { witnesses, other }: Help): ExpressionSampleResult {
	const { space, samples } = plan(compiled, target, settings)
	const counts: ExpressionSampleCounts = { samples: 0, checked: 0, unmet: 0, discarded: 0, failed: 0, limited: 0 }
	const subject = target.property !== undefined ? ['properties', target.property] : target.formula !== undefined ? ['formulas', target.formula] : ['predicates', target.predicate!]
	const steps: StepBudget = { left: MAX_SAMPLE_STEPS }
	let limit: ExpressionDiagnostic | undefined
	const keyOf = (candidate: Sample): string => stable(inputsOf(space, candidate))
	/** 檢查到主張的樣本；重複的只留一個。 */
	const reached: Sample[] = []
	const seen = new Set<string>()
	const fresh = (candidate: Sample): boolean => seen.size !== seen.add(keyOf(candidate)).size
	/** 檢查一個樣本；有結論（反例、步數用完）時回傳它。 */
	const look = (candidate: Sample): ExpressionSampleResult | undefined => {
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
			if (fresh(candidate))
				reached.push(candidate)
			return undefined
		}
		counts[check.outcome]++
		if (check.outcome === 'limited')
			limit ??= check.diagnostic
		return undefined
	}
	while (counts.samples < settings.samples) {
		const found = look(samples.next().value as Sample)
		if (found)
			return found
	}
	const wanted = Math.floor(settings.samples / NEARBY.share)
	const least = Math.min(MIN_CHECKED_SAMPLES, settings.samples)
	/** 前提擋掉一部分時算幾種不同的輸入：同一種抽到好幾次還是一種。沒有擋掉的，重複只是因為可以給的值本來就不多。 */
	const few = (): boolean => (counts.unmet + counts.discarded > 0 ? reached.length : counts.checked) < least
	const repeated = () => counts.unmet + counts.discarded > 0 && reached.length < counts.checked ? { distinct: reached.length } : {}
	const enough = (): boolean => !few() && (counts.checked >= wanted || counts.unmet + counts.discarded === 0)
	/** 看過的，包括前提不成立的。 */
	const tried = new Set<string>()
	const untried = (candidate: Sample): boolean => tried.size !== tried.add(keyOf(candidate)).size
	if (!enough() && space.length > 0) {
		const random = generator(`${settings.seed ?? stable(compiled.definition)}\n${stable(target)}\nnearby`)
		seen.forEach(key => tried.add(key))
		for (const start of witnesses()
			.map(inputs => sampleOf(space, inputs))
			.filter(untried)) {
			const found = look(start)
			if (found?.status === 'counterexample')
				return found
		}
		if (reached.length > 0) {
			// 檢查得到的也當起點（`reached` 邊抽邊加），越走越遠；抽到重複的不算，也不再檢查。
			const around = repairedSamples(space, nearby(space, random, reached))
			for (let left = settings.samples * NEARBY.times; left > 0 && !enough(); left--) {
				const candidate = around.next().value as Sample
				const found = untried(candidate) ? look(candidate) : undefined
				// 步數用完時停在這裡：照範圍抽的都檢查完了，夠不夠看下面。
				if (found?.status === 'incomplete')
					break
				if (found)
					return found
			}
		}
	}
	/** 合法的輸入本來就不多時每一種都看一次：前提在每一種上都不成立嗎。只看，不算進樣本數。 */
	const everyUnmet = (): boolean => {
		if (counts.unmet !== counts.samples)
			return false
		const every = everySample(space, settings.samples * EVERY)
		return every !== undefined && every.length > 0 && [...repairedSamples(space, every)].every(candidate => spend(steps, () => checkClaim(handle, target, inputsOf(space, candidate)))?.outcome === 'unmet')
	}
	// 「求值不會失敗」的主張碰到求值的上限時不能算通過：上限不在主張的範圍裡，這個樣本沒有檢查到（D395）。
	if ((target.kind === 'defined' || asksFailure(target.kind)) && limit)
		return { status: 'incomplete', reason: 'limit', counts, diagnostics: [limit] }
	if (counts.checked === 0) {
		const message = `No sample reached the claim: ${counts.unmet} unmet, ${counts.discarded} discarded, ${counts.failed} failed, ${counts.limited} over the evaluation limits`
		return { status: 'incomplete', reason: 'no-samples', counts, ...(everyUnmet() ? { exhausted: true } : {}), diagnostics: [diagnostic('SAMPLE_LIMIT', subject, message, 'incomplete')] }
	}
	// 太少，而合法的輸入本來就不多時：全部檢查一次。從頭到現在每一組都得出結果（沒有求不出值的）時，檢查得到的就只有這些。
	const every = few() ? everySample(space, settings.samples * EVERY) : undefined
	if (every) {
		let finished = true
		for (const candidate of repairedSamples(space, every)) {
			const found = untried(candidate) ? look(candidate) : undefined
			if (found?.status === 'counterexample')
				return found
			if (found) {
				finished = false
				break
			}
		}
		if (finished && counts.failed + counts.limited === 0)
			return { status: 'passed', counts, ...repeated(), exhausted: true }
	}
	// 還是太少：一組一組問還有沒有別種，找到的也檢查，直到夠了、證明沒有別種，或問不出來。
	while (few()) {
		const next = other(reached.map(sample => inputsOf(space, sample)))
		if (next.status === 'none')
			return { status: 'passed', counts, ...repeated(), exhausted: true }
		const before = reached.length
		const candidate = next.status === 'found' ? sampleOf(space, next.inputs) : undefined
		const found = candidate && untried(candidate) ? look(candidate) : undefined
		if (found?.status === 'counterexample')
			return found
		if (reached.length === before)
			break
	}
	if (few()) {
		const message = `Only ${reached.length} different input(s) among ${counts.samples} samples reached the claim, and at least ${least} have to, unless it is proved that there are no others (which is asked only when the claim reads no list or set): ${counts.unmet} unmet, ${counts.discarded} discarded, ${counts.failed} failed, ${counts.limited} over the evaluation limits`
		return { status: 'incomplete', reason: 'few-samples', counts, distinct: reached.length, diagnostics: [diagnostic('SAMPLE_LIMIT', subject, message, 'incomplete')] }
	}
	return { status: 'passed', counts, ...repeated() }
}

/** 抽樣之前先用幾分之一的預算證明；找抽樣的起點也是。 */
const FIRST_TRY = 8
function smaller(limits: Partial<ExpressionProofLimits> | undefined): Partial<ExpressionProofLimits> {
	const { maxWork, maxCases, maxNodes } = readProofLimits(limits)
	const part = (limit: number) => Math.max(1, Math.floor(limit / FIRST_TRY))
	return { ...limits, maxWork: part(maxWork), maxCases: part(maxCases), maxNodes: part(maxNodes) }
}

/**
 * `divided` 的反例裡沒有給的名詞，給了也一樣除以 0 時改成有給：沒有給的值在這個主張裡當成有值，縮小時會縮成沒有給，拿去求值就先停在沒有的值，看不到除以 0。
 */
function withGiven<T extends ExpressionSampleResult | ExpressionCheckResult>({ handle, claim }: OwnReads, result: T): T {
	if (result.status !== 'counterexample' || typeof claim !== 'object' || claim.kind !== 'divided')
		return result
	const compiled = getCompiled(handle)!
	const target = readClaim(compiled, claim) as ClaimTarget
	let { inputs, diagnostic: found } = result
	for (const [name, value] of Object.entries(inputs)) {
		if (value !== null)
			continue
		const given = { ...inputs, [name]: defaultInput(compiled.definition.nouns[name]!.type) }
		const checked = checkClaim(handle, target, given)
		if (checked.outcome === 'counterexample')
			[inputs, found] = [given, checked.diagnostic]
	}
	return { ...result, inputs, ...(found ? { diagnostic: found } : {}) }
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
 *
 * 只抽樣，不證明主張；前提很少成立時，起點由證明層找（用 `limits` 的 {@link FIRST_TRY} 分之一）。
 */
export function sampleExpression(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: ExpressionSamplingOptions & { limits?: Partial<ExpressionProofLimits> } = {}): ExpressionSampleResult {
	const { limits: _, ...sampling } = options
	const settings = readSettings(sampling)
	const own = askedOwn(handle, claim)
	if (own)
		return withoutCopies(withGiven(own, sampleExpression(own.handle, own.claim, options)))
	const compiled = getCompiled(handle)
	if (!compiled)
		return { status: 'incomplete', reason: 'invalid', diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', [], 'Sampling requires a validated definition')] }
	const target = readClaim(compiled, claim)
	if ('code' in target)
		return { status: 'incomplete', reason: 'invalid', diagnostics: [target] }
	return run(handle, compiled, target, settings, helpFor(handle, compiled, target, readProofLimits(smaller(options.limits))))
}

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
		return withoutCopies(withGiven(own, checkExpression(own.handle, own.claim, options)))
	const budget = limits === undefined ? {} : { limits }
	const small = smaller(limits)
	const progress = noProgress()
	const first = proveBothWays(handle, claim, { limits: small }, progress)
	if (first.proof.status === 'incomplete' && first.proof.reason === 'invalid')
		return { status: 'incomplete', reason: 'invalid', diagnostics: first.proof.diagnostics }
	const compiled = getCompiled(handle)!
	const target = readClaim(compiled, claim) as ClaimTarget
	// 主張是性質（或問它的第二組輸入）、而且證明了它檢查不到任何輸入時的結果（D360 第 2 點、D361）；別的主張或證不出來時沒有。
	const help = helpFor(handle, compiled, target, readProofLimits(small))
	const vacuous = (): ExpressionCheckResult | undefined => {
		if (target.kind !== 'property' && !asksFollowUp(target.kind))
			return undefined
		const reach = reachOf(handle, target, limits)
		if (reach.status === 'none')
			return { status: 'incomplete', reason: 'vacuous', method: reach.method }
		// 問第二組輸入合不合法時，證明之外還要真的有一組檢查得到：證明層找不到就抽樣找。
		const sampled = reach.status === 'unknown' && asksFollowUp(target.kind) && help.witnesses().length === 0 ? run(handle, compiled, target, settings, help) : undefined
		// 有一個檢查得到就夠了：主張已經證明。
		return sampled?.status === 'incomplete' && sampled.reason !== 'few-samples' ? sampled : undefined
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
	const result = run(handle, compiled, target, settings, help)
	if (result.status === 'counterexample')
		return { ...result, found: 'sample' }
	// 不看第一輪的原因來省這一次：清單沒有上限、或分成好幾個問題時，回報的原因不是預算，也可能是預算不夠。
	const full = proveBothWays(handle, claim, budget, progress)
	const late = settled(full)
	if (late)
		return late
	const { reason, diagnostics } = full.proof as Extract<typeof full.proof, { status: 'incomplete' }>
	const unproved = { reason: reason as Exclude<typeof reason, 'invalid'>, diagnostics }
	const bounded = full.within.status === 'bounded' ? { bounded: full.within.bounded } : {}
	// 限定大小的證明不靠抽樣：查到了就是查到了，和樣本碰不碰得到前提無關。
	const held = bounded.bounded && !bounded.bounded.unreached && result.status === 'incomplete' && (result.reason === 'no-samples' || result.reason === 'few-samples')
	if (result.status === 'passed' || held)
		return { status: 'sampled', proof: unproved, counts: result.counts!, ...(result.distinct === undefined ? {} : { distinct: result.distinct }), ...(result.status === 'passed' && result.exhausted ? { exhausted: true } : {}), ...bounded }
	// 沒有樣本檢查到性質：證得出它本來就檢查不到任何輸入時，回報那個證明，不是「樣本不夠」。
	const nothing = result.reason === 'no-samples' ? vacuous() : undefined
	return nothing && 'method' in nothing ? nothing : { ...result, proof: unproved, ...bounded }
}

/** 先證整個範圍；查不完、又讀 list 的，再從 0 筆往上查到做得完的大小；`progress` 是前一次查過的大小。 */
function proveBothWays(handle: ValidatedExpressionDefinition, claim: ExpressionClaim, options: { limits?: Partial<ExpressionProofLimits> }, progress: BoundedProgress) {
	const proof = proveExpression(handle, claim, options)
	const within = proof.status === 'incomplete' && (proof.reason === 'budget' || proof.reason === 'unbounded-list') ? proveWithinSize(handle, claim, options, progress) : { status: 'none' as const }
	return { proof, within }
}
