import { UNKNOWN_VALUE } from 'bedrock/expression'

import { isRecord, type JsonObject } from '../../domain/validation'
import { happensWith, mapHappens, ruleClaims, type RuleClaim, type StoredClaim } from './claim-format'
import type { ExpressionWorld, WorldResource } from './expression-world'
import { initialUnknown } from './noun-start'
import { checkClaim, type ClaimAnswer, type ClaimCheckOptions, type Trace } from './state-model/check-claim'
import { relevantTo } from './state-model/relevant'
import { operationTouches } from './state-model/subjects'

/**
 * 狀態模型的主張（17 §2、§5，計畫 4a (3)）怎麼交給背景算（D499）：問的是什麼（{@link StateClaimQuestion}）、算出來的是什麼（{@link StateClaimAnswer}）。
 *
 * - **問的**：主張的內容直接寫在問題裡，不留在切出來的規格裡（`claim-slice.ts`），所以改別條主張不用重算。名稱和標題不帶：不影響結論。
 * - **結果**經過 structured clone：裡面「不知道」的值（`UNKNOWN_VALUE`）比的是物件本身，複製過就認不得。讀結果的一律先過 {@link readStateClaim}。
 * - **還沒有開放**（17 §9.1）：只有用開放主張的設定擷取的 Rule（{@link openClaims}）才會問；檔案裡寫了 `claims`、但是沒有開放時是 A 級的錯，這裡不算。
 */
export type StateClaimSubject = Readonly<{
	kind: 'stateClaim'
	rule: string
	/** 主張的元素 ID。 */
	claim: string
	/** 有 A、B 級的錯的資源和元素（17 §5.4，`claim-errors.ts`）；牽連到的話，主張不往下查。 */
	invalid?: readonly string[]
}>

/** 交給算的那一邊的問題。`happens` 的 `with` 寫成一組一組的：換 ID 時物件的 key 會重排，而原因裡的「第幾個比較」照寫的順序數。 */
export type StateClaimQuestion = Readonly<{ kind: 'stateClaim'; rule: string; content: unknown; invalid: readonly string[] }>

/**
 * 一條主張牽連到的規格裡，還沒寫完、或這種寫法還不檢查的地方（17 §9.2，只有主張牽連到才提醒）。看的是牽連到哪些（§6「哪些算相關」），不是走到哪裡：主張因為別的原因不往下查、或成立，
 * 照樣列得出來，作者不用改好一個才看到下一個。
 */
export type ClaimGaps = Readonly<{
	/** 該寫 `per` 而沒有寫的名詞。 */
	ownerMissing: readonly string[]
	/** 不知道一開始的值的名詞（{@link initialUnknown}）。 */
	initialMissing: readonly string[]
	/** 建立一種主體、又在別的結果改到同一種的操作。 */
	createsAndChanges: readonly Readonly<{ operation: string; subject: string }>[]
	/** 看不出碰到的是哪一對主體、或有沒有碰到別種的操作；只因為名詞沒寫 `per` 的不算，那是 {@link ownerMissing}（§5.6）。 */
	subjectUnclear: readonly string[]
}>

/**
 * 背景算出來的。`gaps` 在規格錯到看不出牽連到什麼、或被停掉時沒有。`outOfRange` 是確定走得到的不合型別（§5.4）：哪個操作的哪個結果讓哪個名詞超出，和怎麼走到（最後一步之後沒有狀態）；任何結論都可能帶。走狀態的那一邊還不會給，
 * 沒有就是不知道，不是沒有發生。
 */
export type StateClaimAnswer = ClaimAnswer & Readonly<{ gaps?: ClaimGaps; outOfRange?: readonly OutOfRange[] }>
export type OutOfRange = Readonly<{ operation: string; outcome: string; noun: string; trace?: Trace }>

const open = new WeakSet<object>()
/** 這個資源是用開放主張的設定擷取的。 */
export function openClaims(resource: Readonly<{ data: JsonObject }>): void {
	open.add(resource)
}
export const claimsAreOpen = (resource: object): boolean => open.has(resource)

/** 一條 Rule 要問的主張；沒有開放時沒有。 */
export function stateClaimsOf(world: ExpressionWorld, rule: WorldResource): readonly RuleClaim[] {
	return claimsAreOpen(rule) && !world.ruleDeleted(rule.id) ? ruleClaims(rule.data.expression) : []
}

export function stateClaimQuestion(world: ExpressionWorld, { rule, claim, invalid = [] }: StateClaimSubject): StateClaimQuestion {
	const found = ruleClaims(world.rule(rule)?.data.expression).find(item => item.id === claim)
	if (!found) throw new Error(`The Rule ${rule} has no claim ${claim}.`)
	const content = Object.fromEntries(Object.entries(found.claim).filter(([field]) => field !== 'key' && field !== 'title'))
	return {
		kind: 'stateClaim',
		rule,
		content: mapHappens(content, '', node => isRecord(node.happens.with) ? { ...node, happens: { ...node.happens, with: happensWith(node) } } : node),
		invalid: [...new Set(invalid)].sort(),
	}
}

/** 算的那一邊不知道主張原本的 ID；答案裡也沒有。 */
const ASKED = '00000000-0000-7000-8000-000000000000'

/** 問題裡的主張，寫回原本的格式。 */
export function askedClaim({ content }: StateClaimQuestion): RuleClaim {
	const claim = mapHappens(content, '', node => Array.isArray(node.happens.with) ? { ...node, happens: { ...node.happens, with: Object.fromEntries(node.happens.with as readonly (readonly [string, unknown])[]) } } : node)
	return { id: ASKED, key: 'claim', path: `/expression/claims/${ASKED}`, claim: { key: 'claim', ...claim as Omit<StoredClaim, 'key'> } }
}

/** 只用給的規格回答；`options` 只有測試給。 */
export function answerStateClaim(world: ExpressionWorld, question: StateClaimQuestion, options: ClaimCheckOptions = {}): StateClaimAnswer {
	const invalid = new Set(question.invalid)
	try {
		const claim = askedClaim(question)
		return { ...checkClaim(world, claim, question.rule, { ...options, invalid }), gaps: gapsOf(world, claim) }
	}
	catch (error) {
		// 繞過服務的內容可能錯到走不了。規格有錯時本來就不往下查；沒有錯卻丟例外是程式的錯，照樣丟出去。
		if (invalid.size === 0) throw error
		return { rows: new Map(), states: 0, status: 'undecided', reasons: [{ code: 'spec_invalid', rule: question.rule }] }
	}
}

function gapsOf(world: ExpressionWorld, claim: RuleClaim): ClaimGaps {
	const { nouns, operations, ownerMissing } = relevantTo(world, claim)
	const touched = [...operations.keys()].map(operation => ({ operation, ...operationTouches(world, operation) }))
	return {
		ownerMissing: [...ownerMissing],
		initialMissing: [...nouns.keys()].filter(noun => initialUnknown(world, noun)),
		createsAndChanges: touched.flatMap(({ operation, createdAndChanged }) => [...createdAndChanged].map(subject => ({ operation, subject }))),
		subjectUnclear: touched.filter(({ createdAndChanged, unclear }) => createdAndChanged.size === 0 && [...unclear.values()].flat().some(({ why }) => why !== 'unwritten')).map(({ operation }) => operation),
	}
}

/** 一條主張被停掉時的結果（17 §5.6 的 `budget`）：用完的是 CPU 時間還是記憶體。算到哪裡、放了幾筆不知道，所以是空的。 */
export function stoppedStateClaim(detail: 'cpu' | 'memory'): ClaimAnswer {
	return { rows: new Map(), states: 0, status: 'undecided', reasons: [{ code: 'budget', detail }] }
}

/** 沒有查完是因為用完 CPU 時間：再算一次可能不同（`claim-runner.ts`）。記憶體和狀態數用完的，再算一次也一樣。結果還沒有過 {@link readStateClaim} 也看得出來。 */
export function ranOutOfCpu(result: unknown): boolean {
	return isRecord(result) && result.status === 'undecided' && Array.isArray(result.reasons) && result.reasons.some(reason => isRecord(reason) && reason.code === 'budget' && reason.detail === 'cpu')
}

/** 複製過的結果裡「不知道」的值換回 `UNKNOWN_VALUE`。`record` 的欄位是 ID 衍生的名稱，不會和它的欄位 `unknown` 撞到。 */
export function readStateClaim(result: unknown): StateClaimAnswer {
	return restored(result) as StateClaimAnswer
}

function restored(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(restored)
	if (value instanceof Map) return new Map([...value].map(([key, item]) => [restored(key), restored(item)]))
	if (!isRecord(value)) return value
	const entries = Object.entries(value)
	return entries.length === 1 && entries[0]![0] === 'unknown' && entries[0]![1] === true ? UNKNOWN_VALUE : Object.fromEntries(entries.map(([key, item]) => [key, restored(item)]))
}
