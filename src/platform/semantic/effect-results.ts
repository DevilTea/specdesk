import type { ExpressionInputs } from 'bedrock/expression'

import { isRecord } from '../../domain/validation'

import { definedByOf } from './defined-by'
import { callOnly, pairHolds } from './effect-values'
import { underPicks } from './choice-checks'
import { claimGate, claimLimitText, withoutResult, type ClaimGate } from './claim-plan'
import type { ReplayedClaim } from './claim-slice'
import { proveClaim } from './expression-check'
import { closureOf, compileDefinitions, show } from './expression-compile'
import { isListChange, isListMap, type ExpressionReference } from './expression-format'
import { ownSampling, settledIf, type SampledInputs } from './expression-sampling'
import type { ExpressionWorld, WorldOperation } from './expression-world'
import { lifecycleCompiledName } from './lifecycle-elements'
import { entryFits, listChange, listClash } from './list-map'
import { refReferences, type StoredListType, type StoredNounType } from './noun-type'
import { typeOnlyNouns } from './noun-uses'
import { outcomeRepaired, outcomeReturns, type StoredOutcome } from './operation'
import { checkClaim, checkEffectConflict, checkEffectValues, effectConflictSubjects, effectValueSubjects, foundBy, inPlace, mergedEffects, outcomeEffects, outcomePremise, proveProperty, type OutcomePremise, readsReturned, referencesOf, replayOutcome, type ClaimPlace, type ConclusionCheck, type ConclusionClaim, type ConclusionFinding, type EffectRef, type InvalidPlace, type ReplayOutcome, type StoredConclusionProperty } from './operation-conclusions'
import type { LifecycleDomainResolver } from './decision-table-check'
import { returnedOnlyAfter } from './examples-check'
import { readByOperation } from './operation-returns'
import { callParams } from './operation-under-test'
import { allOf, anyOf, isPresent, notOf, TRUE } from './stored-conditions'

/**
 * 操作後的值合不合型別（11 §7.4〔共識：D519〕，補充 D464 (2)、D472）：選到一個結果時，它的 `effect` 算出的值是不是都是名詞收的值。例子列碰到時由例子列報（`example.effect_out_of_range`），
 * 這裡不靠例子，在模型上找。每個（結果、名詞）一個主張，問兩件事：
 *
 * - **值放得進型別**（`fits`，反例是 `effect.result_out_of_range`）：這個結果改或回傳的名詞，全部 `effect` 合起來之後的值超出範圍、長度或樣式不合、`onlyIf` 的條件不成立卻有值、
 *   識別值重複、超過 `maxItems`。
 * - **ref 指得到**（`linked`，反例是 `effect.ref_target_missing`，名詞是持有 ref 的那一個）：它的 ref 操作後都指得到一筆。它自己和它指到的清單一起看，所以同一個結果兩份都改時不會誤報。持有
 *   ref 的名詞這個結果沒有改時也問：移除一個使用者，「權限」清單裡還有一筆指到他。只問可能變成指不到的（{@link endangered}）。
 *
 * 合不合法只由 `bedrock/expression` 的求值器決定（主張 `fits`、`linked`），和例子列的求值是同一套規則。求不出值的輸入兩個都不算，由 `effect.value_absent` 等報；值放不進型別的輸入 `linked` 不算，
 * 由 `fits` 報。
 *
 * **不問的**：
 * - 只屬於這一次呼叫的參數的 ref（{@link callOnly}，D518 (3)）。只列在別的操作的參數或 `returns`、沒有任何操作存下來的名詞也不問〔推得：D515、D518 (3)、D519〕：這個操作發生時沒有它的值。
 *   這個操作自己讀得到它時（{@link readByOperation}）有它的值，照樣問。
 * - 結果列在 `changes`、`returns`、沒有 `effect` 的名詞（「已表達、模型不可驗」，D455 (3)、D464 (1)；`operation.change_not_computed`、`operation.return_not_computed` 已經報了，D530），和由定義算出的名詞。ref 指到的清單是這種時，操作後指不指得到也不知道。
 * - 改法本身寫得不對、合不起來，或讀到這個操作回傳的名詞：validate 已經報了 A 級或 B 級。
 *
 * **前提**：選到這個結果（`outcomePremise`，和另外兩種比對相同）。先不加前提證一次：任何輸入都合法時，只要再找到一組選到這個結果、檢查得到的輸入；證不出來才加前提。前提有一部分求不出是不是這個結果時，連那一部分也證得出來就沒有問題，
 * 證不出來是檢查沒有完成。兩個 `effect` 不一致的輸入由 `effect.conflict` 報：找到反例時，加上「兩兩一致」再找一次，那些輸入上的不算。
 *
 * **結果**：反例是已知矛盾（C 級）；查不完是 `effect.result_check_incomplete`（D 級，兩件事合成一筆）；證明成立、抽樣沒有反例、前提永遠不成立（選不到的結果由 `outcome-selection.ts` 報，D531）都不報。
 * 每一組走得到的輸入都求不出值時沒有東西可以查，不能說沒有問題：已經另外報了原因時（{@link alreadyReported}）不重複報，否則是檢查沒有完成。
 */
export type EffectResultSubject = Readonly<{ operation: string; outcome: string; position: number; noun: string; fits: boolean; linked: boolean }>
type ResultClaim = 'fits' | 'linked'
type ResultCheck = ConclusionCheck & InvalidPlace
/** `verdict` 是 `fits` 的（不問時是證明成立）；`linked` 要問時才有。 */
export type EffectResultCheck = ResultCheck & Readonly<{ linked?: ResultCheck }>

const NOTHING_ASKED: ResultCheck = { verdict: { status: 'proved' }, cost: 0 }

/** 這個結果改、回傳的名詞，全部 `effect` 合起來的改法（由定義算出的不在裡面）。 */
const resultOf = (world: ExpressionWorld, operationId: string, outcome: StoredOutcome, pick = 0) => mergedEffects(world, outcomeEffects(world, operationId, outcome.id), [...outcome.changes, ...outcome.returns ?? []], pick)

/** 好幾個 `effect` 對同一個名詞的改法合不起來時（另外報），哪一個在前面是照 ID 的順序：每一個都看，要問什麼才不隨 ID 改變。 */
const resultsOf = (world: ExpressionWorld, operationId: string, outcome: StoredOutcome) => Array.from({ length: Math.max(1, outcomeEffects(world, operationId, outcome.id).length) }, (_, pick) => resultOf(world, operationId, outcome, pick))

/** 操作後的值不知道的名詞：結果列了它、卻沒有 `effect` 算它；由定義算出的操作後會重算，這裡不算。 */
const unknownAfter = (world: ExpressionWorld, outcome: StoredOutcome, set: Readonly<Record<string, unknown>>, noun: string): boolean =>
	definedByOf(world.noun(noun)?.data) !== undefined || (!Object.hasOwn(set, noun) && (outcome.changes.includes(noun) || outcomeReturns(outcome, noun)))

/** 這個改法改得到這個欄位的值，或多了幾筆。 */
function writes(entry: unknown, field: string): boolean {
	const change = listChange(entry)
	return change === undefined || change.add.length > 0 || (change.change !== undefined && Object.hasOwn(change.change.set, field))
}

/** 原本有的識別值，改完之後可能不見：移除、整份換掉，或改了識別欄位。 */
function losesItems(type: StoredListType, entry: unknown): boolean {
	const change = listChange(entry)
	return change === undefined || change.remove !== undefined || (type.identity !== undefined && change.change !== undefined && Object.hasOwn(change.change.set, type.identity))
}

/** `noun` 的 ref 指到的清單裡，操作後可能指不到的：ref 是這個結果寫的，或那份清單原本有的筆可能不見。 */
function endangered(world: ExpressionWorld, noun: string, set: Readonly<Record<string, unknown>>): readonly string[] {
	const type = world.noun(noun)?.type
	if (!type) return []
	const parts = type.type === 'list' ? type.fields.map(field => ({ field: field.id as string | undefined, targets: refReferences(field.type) })) : [{ field: undefined, targets: refReferences(type) }]
	return [...new Set(parts.flatMap(({ field, targets }) => targets.map(reference => reference.target).filter((target) => {
		const list = world.noun(target)?.type
		return (Object.hasOwn(set, noun) && (field === undefined || writes(set[noun], field))) || (Object.hasOwn(set, target) && list?.type === 'list' && losesItems(list, set[target]))
	})))].sort()
}

/** 一個（結果、名詞）要問什麼；都不用問時是 undefined。只看這個操作和這兩邊的名詞，所以切出來的內容（`claim-slice.ts`）裡問的和整個 Workspace 裡相同。 */
export function effectResultSubject(world: ExpressionWorld, operationId: string, outcomeId: string, noun: string): EffectResultSubject | undefined {
	const operation = world.operation(operationId)
	const position = operation?.outcomes.findIndex(item => item.id === outcomeId) ?? -1
	if (!operation || operation.deleted || position < 0 || operation.outcomes.some(outcomeRepaired)) return undefined
	return subjectOf(world, operation, position, noun, resultsOf(world, operationId, operation.outcomes[position]!))
}

function subjectOf(world: ExpressionWorld, operation: WorldOperation, position: number, noun: string, sets: readonly Readonly<Record<string, unknown>>[]): EffectResultSubject | undefined {
	const set = sets[0]!
	const outcome = operation.outcomes[position]!
	const type = world.noun(noun)?.type
	if (!type || definedByOf(world.noun(noun)?.data) !== undefined) return undefined
	const targets = [...new Set(sets.flatMap(one => endangered(world, noun, one)))]
	const known = targets.filter(target => !unknownAfter(world, outcome, set, target))
	const linked = known.length > 0 && !unknownAfter(world, outcome, set, noun) && !callOnly(world, operation.id, outcomeEffects(world, operation.id, outcome.id)).includes(noun)
		&& (Object.hasOwn(set, noun) || !returnedOnlyAfter(world, operation.id).has(noun))
	const fits = Object.hasOwn(set, noun) && sets.some(one => mayMisfit(type, one[noun]))
	const list = Array.isArray(operation.data.outcomes) ? operation.data.outcomes as readonly unknown[] : []
	const at = list.findIndex(item => (item as { id?: unknown } | null)?.id === outcome.id)
	return fits || linked ? { operation: operation.id, outcome: outcome.id, position: Math.max(0, at), noun, fits, linked } : undefined
}

/** 操作後的值可能放不進型別：boolean、enum 的值寫入時就檢查過，只移除筆的清單留下的都是原本的。 */
function mayMisfit(type: StoredNounType, entry: unknown): boolean {
	if (type.type === 'boolean' || type.type === 'enum') return false
	const change = type.type === 'list' ? listChange(entry) : undefined
	return change === undefined || change.change !== undefined || change.add.length > 0
}

const heldElsewhere = new WeakMap<ExpressionWorld, ReadonlySet<string>>()

/** 只屬於某一次呼叫的名詞：列在操作的 `params` 或 `returns`，沒有任何操作的結果把它列在 `changes`。 */
function perCall(world: ExpressionWorld): ReadonlySet<string> {
	let found = heldElsewhere.get(world)
	if (!found) {
		const operations = world.operations().filter(operation => !operation.deleted)
		const stored = new Set(operations.flatMap(operation => operation.outcomes.flatMap(outcome => outcome.changes)))
		heldElsewhere.set(world, found = new Set(operations.flatMap(operation => [...callParams(operation), ...returnedOnlyAfter(world, operation.id)]).filter(noun => !stored.has(noun))))
	}
	return found
}

const holders = new WeakMap<ExpressionWorld, ReadonlyMap<string, readonly string[]>>()

/** 清單 → 有 ref 指到它的名詞（沒有刪除的）。 */
function refHolders(world: ExpressionWorld): ReadonlyMap<string, readonly string[]> {
	let found = holders.get(world)
	if (!found) {
		const map = new Map<string, string[]>()
		for (const noun of world.nouns()) {
			if (noun.deleted) continue
			for (const target of new Set(refReferences(noun.type).map(reference => reference.target))) map.set(target, [...map.get(target) ?? [], noun.id])
		}
		holders.set(world, found = map)
	}
	return found
}

/** 一個操作要問的全部（結果、名詞）：這個結果改、回傳的，和有 ref 指到它改的清單的（只當型別用的不問，D520）。 */
export function effectResultSubjects(world: ExpressionWorld, operationId: string): readonly EffectResultSubject[] {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted || operation.outcomes.some(outcomeRepaired)) return []
	const params = new Set(Array.isArray(operation.data.params) ? operation.data.params as readonly unknown[] : [])
	return operation.outcomes.flatMap((outcome, position) => {
		const sets = resultsOf(world, operationId, outcome)
		// 每一份改的名詞都相同，只差改法。
		const set = sets[0]!
		const holding = [...new Set(Object.keys(set).flatMap(noun => refHolders(world).get(noun) ?? []))]
		const held = holding.length === 0 ? holding : holding.filter(noun => !typeOnlyNouns(world).has(noun))
		const elsewhere = new Set(held.filter(noun => !params.has(noun) && perCall(world).has(noun)))
		const read = readByOperation(world, operationId, elsewhere)
		const nouns = new Set([...Object.keys(set), ...held.filter(noun => !elsewhere.has(noun) || read.has(noun))])
		return [...nouns].sort().flatMap(noun => subjectOf(world, operation, position, noun, sets) ?? [])
	})
}

// ---- 檢查 ----

const cache = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<EffectResultCheck>>>>()

/** 一個（結果、名詞）的檢查（見檔頭；依世界、Lifecycle 解析器快取）。 */
export function checkEffectResult(world: ExpressionWorld, subject: EffectResultSubject, lifecycles: LifecycleDomainResolver, where: ClaimPlace = 'executor'): Promise<EffectResultCheck> {
	let byResolver = cache.get(world)
	if (!byResolver) cache.set(world, byResolver = new WeakMap())
	let bySubject = byResolver.get(lifecycles)
	if (!bySubject) byResolver.set(lifecycles, bySubject = new Map())
	const { operation, outcome, noun } = subject
	const key = `${operation}\u0000${outcome}\u0000${noun}`
	let found = bySubject.get(key)
	if (!found) {
		bySubject.set(key, found = inPlace(where, world, { kind: 'effectResult', operation, outcome, noun }, async (): Promise<EffectResultCheck> => {
			const fits = subject.fits ? await ask(world, subject, 'fits', lifecycles) : NOTHING_ASKED
			if (!subject.linked) return fits
			const linked = await ask(world, subject, 'linked', lifecycles)
			return { ...fits, cost: fits.cost + linked.cost, linked }
		}, () => bySubject.delete(key)))
	}
	return found
}

/** 另一份內容上的反例，在這裡是不是也讓操作後的值不合法（`replay.ts`）。 */
export async function replayEffectResult(world: ExpressionWorld, { operation, outcome, noun, asked }: Extract<ReplayedClaim, { kind: 'effectResult' }>, lifecycles: LifecycleDomainResolver, inputs: ExpressionInputs): Promise<ReplayOutcome> {
	const subject = effectResultSubject(world, operation, outcome, noun)
	return subject?.[asked] ? replayOutcome(await ask(world, subject, asked, lifecycles, inputs)) : 'unknown'
}

const UNWRITTEN = 'an effect does not compile, which is reported on its own'
const skipped = (detail: string): ResultCheck => ({ verdict: { status: 'skipped', reason: 'unverifiable', detail }, cost: 0 })

async function ask(world: ExpressionWorld, subject: EffectResultSubject, asked: ResultClaim, lifecycles: LifecycleDomainResolver, replay?: ExpressionInputs): Promise<ResultCheck> {
	const outcome = world.operation(subject.operation)!.outcomes.find(item => item.id === subject.outcome)!
	const set = resultOf(world, subject.operation, outcome)
	const targets = asked === 'linked' ? endangered(world, subject.noun, set) : []
	const unknown = targets.filter(target => unknownAfter(world, outcome, set, target))
	if (unknown.length > 0) return { verdict: { status: 'incomplete', reason: `the outcome also changes ${named(world, unknown)}, and no effect computes it, so whether every ref still points to an item is not known` }, cost: 0 }
	// 名詞的 ref 指到的清單都放進來：沒有改的也要有，才看得到指到哪一筆。
	const nouns = asked === 'linked' ? [...new Set([subject.noun, ...refReferences(world.noun(subject.noun)?.type).map(reference => reference.target)])] : [subject.noun]
	const all = outcomeEffects(world, subject.operation, subject.outcome)
	const effects = all.filter(({ effect }) => nouns.some(noun => Object.hasOwn(effect.set, noun)))
	const refused = refusedElsewhere(world, subject.operation, effects, nouns)
	if (refused !== undefined) return skipped(refused)
	for (const conflict of effectConflictSubjects(world, subject.operation).filter(item => item.outcome === subject.outcome && nouns.includes(item.noun))) {
		const { verdict } = await checkEffectConflict(world, conflict, lifecycles)
		if (verdict.status === 'incomplete' && !verdict.certain && !verdict.settled) return skipped(`comparing the effects on ${named(world, [conflict.noun])} did not finish, which is reported on its own`)
	}
	const followUp = Object.fromEntries(Object.entries(set).filter(([noun]) => nouns.includes(noun)))
	const claim: Extract<ConclusionClaim, { kind: 'fits' | 'linked' }> = asked === 'fits' ? { kind: 'fits' } : { kind: 'linked', noun: subject.noun }
	const property: StoredConclusionProperty = { followUp, sourceOnly: callOnly(world, subject.operation, all), holds: TRUE, ...(asked === 'linked' ? { given: nouns } : {}) }
	// 好幾個 `effect` 改同一個名詞時只取合起來的那一份，其他的讀到什麼另外給。
	const reads = effects.flatMap(({ effect }) => nouns.flatMap(noun => Object.hasOwn(effect.set, noun) ? referencesOf({ followUp: { [noun]: effect.set[noun] }, holds: TRUE }) : []))
	const selected = await outcomePremise(world, subject.operation, subject.outcome, lifecycles)
	return selected.status === 'complete' ? underPicks(world, subject, selected, [...referencesOf(property), ...reads], lifecycles, replay, premise => askUnder(world, subject, asked, lifecycles, { effects, nouns, claim, property, reads, premise }, replay)) : askUnder(world, subject, asked, lifecycles, { effects, nouns, claim, property, reads, premise: selected }, replay)
}

type Asked = Readonly<{ effects: readonly EffectRef[]; nouns: readonly string[]; claim: Extract<ConclusionClaim, { kind: 'fits' | 'linked' }>; property: StoredConclusionProperty; reads: readonly ExpressionReference[]; premise: OutcomePremise }>

/** 在選到這個結果的前提下問一件事；系統挑的值（D524）的限制已經在前提裡。 */
async function askUnder(world: ExpressionWorld, subject: EffectResultSubject, asked: ResultClaim, lifecycles: LifecycleDomainResolver, { effects, nouns, claim, property, reads, premise }: Asked, replay?: ExpressionInputs): Promise<ResultCheck> {
	let cost = 0
	/** 在這個前提下只證明（不抽樣），或只找一組檢查得到的輸入。 */
	const under = async (given: unknown, only: 'proof' | 'witness' = 'proof'): Promise<ResultCheck> => {
		const checked = await checkClaim(world, given, property, lifecycles, reads, { ...claim, only })
		cost += checked.cost
		return checked
	}
	// 前提本來就一定成立時，下面問的就是這個。
	const unconditional = premise.status === 'complete' && premise.open.length === 0 && premise.certain === TRUE
	let always = false
	if (!replay && !unconditional) {
		const free = await under(TRUE)
		// 還沒有加前提，寫不成定義的是 `effect` 自己。
		if (free.unwritten) return skipped(UNWRITTEN)
		always = free.verdict.status === 'proved'
	}
	if (premise.status !== 'complete') return { verdict: always ? { status: 'proved' } : { status: 'incomplete', reason: premise.reason }, cost }
	/** 選到這個結果的輸入，加上求不出是不是的。 */
	const selected = anyOf([premise.possible, ...premise.open.map(part => part.predicate)])
	// 只證明的那一種不管有沒有輸入檢查得到，選到這個結果的輸入要另外找一組，才能說證明了。抽樣就找得到時不用加前提再證一次。
	const reached = () => under(selected, 'witness')
	if (always) {
		const found = await reached()
		if (found.verdict.status === 'proved') return { verdict: { status: 'proved' }, cost }
		// 每一組輸入都合法，只是前提本身有錯，不知道哪些輸入選到這個結果。
		if (found.unwritten) return skipped('the premise does not compile, which is reported on its own')
	}
	const agreed = pairsAgree(world, effects, nouns)
	const prove = async (assume: unknown): Promise<ResultCheck> => {
		const checked = await proveProperty(world, premise, assume === TRUE ? property : { ...property, assume }, lifecycles, reads, replay, claim)
		cost += checked.cost
		return checked
	}
	let checked = await prove(TRUE)
	if (unconditional && checked.unwritten) return skipped(UNWRITTEN)
	if (checked.verdict.status === 'counterexample' && agreed !== TRUE) checked = await prove(agreed)
	if (replay) return { ...checked, cost }
	const { verdict } = checked
	// 求不出是不是這個結果的輸入也都合法時，沒有東西沒查。
	if (verdict.status === 'incomplete' && verdict.certain && !always && (await under(selected)).verdict.status === 'proved' && (await reached()).verdict.status === 'proved') return { verdict: { status: 'proved' }, cost }
	if (verdict.status === 'incomplete' && checked.unreached) {
		const reported = await alreadyReported(world, subject, asked, { effects, nouns, property, selected: premise.certain }, lifecycles)
		if (reported !== undefined) return { ...skipped(`${reported}, which is reported on its own`), cost }
	}
	return { ...checked, cost }
}

/** 這些 `effect` 的改法 validate 已經報了 A 級或 B 級，操作後的值不知道：原因。 */
function refusedElsewhere(world: ExpressionWorld, operation: string, effects: readonly EffectRef[], nouns: readonly string[]): string | undefined {
	for (const noun of nouns) {
		const type = world.noun(noun)?.type
		const entries = effects.flatMap(({ effect }) => Object.hasOwn(effect.set, noun) ? [effect.set[noun]] : [])
		if (type?.type !== 'list' || entries.length === 0) continue
		if (entries.some(entry => !entryFits(type, entry))) return 'the edit of a list is not written correctly, which is reported on its own'
		if (listClash(type, entries) !== undefined) return 'the effects of the outcome on a list cannot be put together, which is reported on its own'
	}
	return readsReturned(world, operation, effects)
}

/** 好幾個 `effect` 改同一個名詞時，每一對都一致的條件（`effect.conflict` 報的輸入不算）；沒有要比的是 `TRUE`。 */
function pairsAgree(world: ExpressionWorld, effects: readonly EffectRef[], nouns: readonly string[]): unknown {
	return allOf(nouns.flatMap((noun) => {
		const type = world.noun(noun)?.type
		const entries = effects.flatMap(({ effect }) => Object.hasOwn(effect.set, noun) ? [effect.set[noun]] : [])
		return !type ? [] : entries.flatMap((left, index) => entries.slice(index + 1).flatMap((right) => {
			const pair = pairHolds(world, type, noun, left, right, entries)
			return pair && 'holds' in pair ? [pair.holds] : []
		}))
	}))
}

type Unreached = Readonly<{ effects: readonly EffectRef[]; nouns: readonly string[]; property: StoredConclusionProperty; selected: unknown }>

/** 沒有輸入檢查得到，而且選到這個結果的輸入上為什麼檢查不到已經另外報了：原因。只認確定有診斷的；不確定時是 undefined，照檢查沒有完成報。 */
async function alreadyReported(world: ExpressionWorld, subject: EffectResultSubject, asked: ResultClaim, { effects, nouns, property, selected }: Unreached, lifecycles: LifecycleDomainResolver): Promise<string | undefined> {
	if (await absentReported(world, subject, effects, lifecycles)) return 'the effects have no value for any input that selects the outcome'
	const formulas = formulasReported(world, property, selected)
	if (formulas.length > 0) return `no input gives the effects a value, because the values of ${named(world, formulas)} are outside their own types`
	if (asked === 'fits') return undefined
	// 問 ref 時，名詞自己或它指到的清單的值放不進型別的輸入不算（由那個名詞的 `fits` 報）。`fits` 不會再問別的名詞，所以不會繞回來。
	for (const noun of nouns) {
		const other = effectResultSubject(world, subject.operation, subject.outcome, noun)
		if (other?.fits && (await ask(world, other, 'fits', lifecycles)).verdict.status === 'counterexample') return `the effects give ${named(world, [noun])} a value that its type does not allow`
	}
	return undefined
}

/** 公式的型別裡，會讓算出的值放不進去的設定。 */
const RANGE_LIMITS: ReadonlySet<string> = new Set(['min', 'max', 'pattern', 'maxLength', 'maxItems'])
const VALUES_NAME = 'effectValues'
const SELECTED_NAME = 'effectSelected'

/**
 * 選到這個結果的每一組輸入，`effect` 求不出值都只是因為讀到的公式超出自己宣告的範圍，而且那些公式自己都報了（`formula.result_out_of_range`）：那些公式的 ID。分兩步證明：照原本的宣告，沒有一組
 * 求得出值；把那些公式的範圍拿掉之後，每一組都求得出。只要有一組是別的原因（例如除以 0），或證不出來，就照報。
 */
function formulasReported(world: ExpressionWorld, { followUp = {} }: StoredConclusionProperty, selected: unknown): readonly string[] {
	const values = Object.entries(followUp).map(([noun, entry]) => valuesGiven(world.noun(noun)?.type, noun, entry))
	if (values.includes(undefined)) return []
	const given = allOf(values)
	const extra = { predicates: { [VALUES_NAME]: given, [SELECTED_NAME]: selected } }
	const closure = closureOf(world, [], referencesOf({ assume: selected, holds: given }))
	const ranged = (status: string) => [...closure.definitions].filter(id => ownSampling(world, id)?.claims.range?.status === status)
	const reported = ranged('counterexample').filter(id => !world.ruleDeleted(world.definition(id)!.rule))
	if (reported.length === 0) return []
	const written = compileDefinitions(world, closure, undefined, extra)
	// 證明了不會超出範圍的公式也一起拿掉：讀到的公式超出範圍時它沒有值，那個範圍拿掉之後它才可能超出，不是另外的原因。
	const loosened = Object.fromEntries([...reported, ...ranged('proved')].map(lifecycleCompiledName).map((name) => {
		const formula = written.definition.formulas![name]!
		return [name, { ...formula, type: JSON.parse(JSON.stringify(formula.type, (key, value: unknown) => RANGE_LIMITS.has(key) ? undefined : value)) as typeof formula.type }]
	}))
	const claimed = { predicate: VALUES_NAME, assume: SELECTED_NAME }
	if (!written.result.valid || proveClaim(written.result.data, { kind: 'never', ...claimed }).status !== 'proved') return []
	const { result } = compileDefinitions(world, closure, undefined, { ...extra, replace: { formulas: loosened } })
	return result.valid && proveClaim(result.data, { kind: 'defined', ...claimed }).status === 'proved' && proveClaim(result.data, { kind: 'always', ...claimed }).status === 'proved' ? reported : []
}

/** 一個名詞的改法裡每一個值都求得出而且有值（可以不給的只要求得出）的條件：求得出時一定成立。清單裡面的清單沒有寫法，是 undefined。 */
function valuesGiven(type: StoredNounType | undefined, noun: string, entry: unknown): unknown {
	const given = (value: unknown, optional?: boolean): unknown => !optional ? isPresent(value) : isRecord(value) && value.absent === true ? TRUE : anyOf([isPresent(value), notOf(isPresent(value))])
	if (!type) return undefined
	const fieldsOf = type.type === 'list' || type.type === 'record' ? type.fields : []
	const fieldsGiven = (set: unknown): unknown => {
		const values = Object.entries(isRecord(set) ? set : {}).map(([id, value]) => {
			// 有 `onlyIf` 的欄位該不該有值由 `fits` 檢查，沒有值不是求不出。
			const type = fieldsOf.find(field => field.id === id)?.type
			return isListChange(value) ? undefined : given(value, type?.optional || (type !== undefined && 'onlyIf' in type && type.onlyIf !== undefined))
		})
		return values.includes(undefined) ? undefined : allOf(values)
	}
	if (type.type !== 'list' || !isListChange(entry)) return isRecord(entry) && isRecord(entry.record) ? fieldsGiven(entry.record) : type.type === 'list' ? { op: 'forall', list: entry, holds: TRUE } : given(entry, type.optional)
	const each = (part: unknown, holds: unknown) => isRecord(part) && holds !== undefined ? { op: 'forall', list: noun, ...(part.as === undefined ? {} : { as: part.as }), holds } : undefined
	if (isListMap(entry)) return each(entry, fieldsGiven(entry.set))
	const { remove, change, add } = entry.edit
	const parts = [
		...(isRecord(remove) ? [each(remove, anyOf([remove.where, notOf(remove.where)]))] : []),
		...(isRecord(change) ? [each(change, fieldsGiven(change.set) && (change.where === undefined ? fieldsGiven(change.set) : anyOf([notOf(change.where), fieldsGiven(change.set)])))] : []),
		...(Array.isArray(add) ? add.map(item => isRecord(item) ? fieldsGiven(item.record) : undefined) : []),
	]
	return parts.includes(undefined) ? undefined : allOf(parts)
}

/** 這些 `effect` 裡有的已經報了讀到沒給的值、並列，或自己寫的除法除以 0（D540；引用的公式求不出值的照 {@link formulasReported} 證明）。 */
async function absentReported(world: ExpressionWorld, subject: EffectResultSubject, effects: readonly EffectRef[], lifecycles: LifecycleDomainResolver): Promise<boolean> {
	for (const { rule, effect } of effects) {
		const asked = effectValueSubjects(world, rule).find(item => item.effect.index === effect.index && item.outcome === subject.outcome)
		if (!asked) continue
		const { verdict, tied, failed } = await checkEffectValues(world, asked, lifecycles)
		if (verdict.status === 'counterexample' || tied?.verdict.status === 'counterexample' || (failed?.verdict.status === 'counterexample' && !failed.elsewhere)) return true
	}
	return false
}

// ---- 診斷 ----

const named = (world: ExpressionWorld, nouns: readonly string[]): string => nouns.map(noun => world.keyOf(noun) ?? noun).join(', ')

const FOUND = Object.freeze({ fits: { code: 'effect.result_out_of_range' }, linked: { code: 'effect.ref_target_missing' } } as const)

/** 這個診斷碼是哪一種反例（重放和交接用）。 */
export const effectResultClaim = (code: string): ResultClaim | undefined => code === FOUND.fits.code ? 'fits' : code === FOUND.linked.code ? 'linked' : undefined
export const EFFECT_RESULT_CODES: readonly string[] = Object.freeze(Object.values(FOUND).map(item => item.code))

/** 一個操作的結果的值合不合型別的診斷（位置是 `/outcomes/<i>`，`target` 是名詞）；超過主張數量的上限的列成檢查沒有完成。 */
export async function effectResultFindings(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver, gate: ClaimGate = claimGate('wait')): Promise<readonly ConclusionFinding[]> {
	const findings: ConclusionFinding[] = []
	for (const subject of effectResultSubjects(world, operationId)) {
		const { operation, outcome, noun } = subject
		const path = `/outcomes/${subject.position}`
		const [outcomeKey, shown] = [world.outcome(outcome)?.outcome.key ?? outcome, named(world, [noun])]
		const base = { level: 'advisory' as const, path, target: noun }
		const look = gate.look(world, { kind: 'effectResult', operation, outcome, noun }, { node: operationId, path, target: noun })
		if (withoutResult(look)) continue
		if (look === 'skipped') {
			findings.push({ ...base, kind: 'checkIncomplete', code: 'effect.result_check_incomplete', message: `${claimLimitText()}, so whether ${shown} is valid after the outcome ${outcomeKey} was not checked (11 §7.4, D519).`, sampling: { claim: 'effect', budgetExhausted: true } })
			continue
		}
		const { linked, ...fits } = await checkEffectResult(world, subject, lifecycles)
		const reasons: string[] = []
		let settled = true
		for (const [asked, checked] of [['fits', fits], ['linked', linked]] as const) {
			const verdict = checked?.verdict
			if (verdict?.status === 'incomplete') settled &&= verdict.settled === true
			if (verdict?.status === 'incomplete') reasons.push(asked === 'fits' ? `whether its values fit its type was not settled (${verdict.reason})` : `whether its refs still point to items was not settled (${verdict.reason})`)
			if (verdict?.status !== 'counterexample') continue
			findings.push({
				...base,
				kind: 'knownContradiction',
				code: FOUND[asked].code,
				message: `For inputs that select the outcome ${outcomeKey}, ${asked === 'fits' ? `the effects give ${shown} a value that its type does not allow` : `a ref of ${shown} points to no item after the effects`}: ${checked!.invalid === undefined ? '' : `${checked!.invalid}, for `}${show(world, verdict.inputs)}${verdict.followUp ? `, which become ${show(world, verdict.followUp)}` : ''} (found by ${foundBy(verdict.found)}). ${asked === 'fits' ? 'Check the effect and the conditions of the operation first: correct the effect, or add a condition that rules these inputs out. Change the type only if the requirement allows this value' : 'Change the refs in the same outcome, or add a condition that rules these inputs out'} (11 §7.4, D519).`,
				sampling: { claim: 'effect', inputs: verdict.inputs, ...(verdict.followUp ? { followUp: verdict.followUp as SampledInputs } : {}), minimal: verdict.minimal, found: verdict.found },
			})
		}
		if (reasons.length > 0) findings.push({ ...base, kind: 'checkIncomplete', code: 'effect.result_check_incomplete', message: `The value of ${shown} after the outcome ${outcomeKey} was not fully checked: ${reasons.join('; ')} (11 §7.4, D519).`, sampling: { claim: 'effect', ...settledIf(settled) } })
	}
	return findings
}
