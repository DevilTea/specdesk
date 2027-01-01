import { UNKNOWN_VALUE } from 'bedrock/expression'

import { isRecord, type JsonObject } from '../../domain/validation'
import { happensWith, mapHappens, ruleClaims, type RuleClaim, type StoredClaim } from './claim-format'
import type { ExpressionWorld, WorldResource } from './expression-world'
import { checkClaim, type ClaimAnswer, type ClaimCheckOptions } from './state-model/check-claim'

/**
 * 狀態模型的主張（17 §2、§5，計畫 4a (3)）怎麼交給背景算（D499）：問的是什麼（{@link StateClaimQuestion}）、算出來的是什麼（{@link ClaimAnswer}）。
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
export function answerStateClaim(world: ExpressionWorld, question: StateClaimQuestion, options: ClaimCheckOptions = {}): ClaimAnswer {
	const invalid = new Set(question.invalid)
	try { return checkClaim(world, askedClaim(question), question.rule, { ...options, invalid }) }
	catch (error) {
		// 繞過服務的內容可能錯到走不了。規格有錯時本來就不往下查；沒有錯卻丟例外是程式的錯，照樣丟出去。
		if (invalid.size === 0) throw error
		return { rows: new Map(), states: 0, status: 'undecided', reasons: [{ code: 'spec_invalid', rule: question.rule }] }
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
export function readStateClaim(result: unknown): ClaimAnswer {
	return restored(result) as ClaimAnswer
}

function restored(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(restored)
	if (value instanceof Map) return new Map([...value].map(([key, item]) => [restored(key), restored(item)]))
	if (!isRecord(value)) return value
	const entries = Object.entries(value)
	return entries.length === 1 && entries[0]![0] === 'unknown' && entries[0]![1] === true ? UNKNOWN_VALUE : Object.fromEntries(entries.map(([key, item]) => [key, restored(item)]))
}
