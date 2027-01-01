import { canonicalJsonBytes } from '../../domain/canonical-json'
import { anchorsOf } from './anchors'
import { breather } from './breather'
import { choiceSubjects } from './choice-checks'
import { activeClaimLimit, CLAIM_LIMIT_VARIABLE } from './check-limits'
import { claimStatus, type ClaimStatus } from './claim-runner'
import type { ClaimSubject } from './claim-slice'
import { effectResultSubjects } from './effect-results'
import type { ExpressionWorld } from './expression-world'
import { effectConflictSubjects, effectValueSubjects, invariantSubject } from './operation-conclusions'
import { outcomeSelectionSubject } from './outcome-selection'
import { stateClaimsOf, type StateClaimSubject } from './state-claim'

/**
 * 一份內容要檢查哪些主張、現在有哪些結果（D499）。
 *
 * - **要檢查的主張**（{@link claimsIn}）：沒有刪除的 Rule 的公式、Predicate、性質、寫了 `assume` 的錨點、錨在操作上的 invariant、`effect` 會不會讀到沒給的值，操作的 `effect` 比對、系統挑不挑得到值（D524），操作後的值合不合型別（D519），和有沒有輸入選得到每個結果（D531）。邊界的建議列和規格
 *   mutation 不算，它們不產生要擋的診斷。
 * - **數量的上限**（{@link activeClaimLimit}）：超過時照持有它的資源的 ID 取前面的，其他的是檢查沒有完成。只看內容，不看誰先算、哪些改到，所以同樣的內容在變更集、長期分支和
 *   重開之後都檢查同樣的主張。ID 是 UUIDv7，後建立的排在後面：真的碰到上限時，沒有檢查的是比較新的 Rule。
 *   操作後的值合不合型別排在全部的最後面：一個結果可能有好幾個，超過上限時先不查它們，不會讓原本查得到的主張變成沒有檢查。有沒有輸入選得到結果（D531，一個操作一個）又排在它們後面。
 *   狀態模型的主張（17 §2）排在最後面；還沒有開放，平常沒有（`state-claim.ts`）。
 * - **閘門**（{@link ClaimGate}）：驗證、覆蓋和讀取每看一個主張就問一次。`wait` 的閘門只管上限，結果照舊等；`now` 的閘門只用已經有的結果，還沒有的記下來，由呼叫端決定怎麼辦，
 *   不能當成通過，用它算出來的東西在 `open` 不是空的時候也不能快取。{@link onlyClaims} 只看一部分的主張（一個節點、一份交接的範圍）：其他的一律當成不看，有沒有結果都一樣，所以算出來的
 *   東西不隨別的主張算到哪裡改變。例外是呼叫端指明「有結果才看」的（{@link ClaimGate.peek}，交接的建議，D579 (3)）：不等也不要它，所以那一部分會隨它算完了沒有改變。
 */
export type PlannedClaim = Readonly<{ subject: ClaimSubject; holder: string }>

type Plan = Readonly<{ claims: readonly PlannedClaim[]; limit: number; allowed: ReadonlySet<string> | undefined }>
const plans = new WeakMap<ExpressionWorld, Plan>()

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

function planOf(world: ExpressionWorld): Plan {
	const limit = activeClaimLimit()
	const known = plans.get(world)
	if (known?.limit === limit) return known
	const claims = known?.claims ?? enumerate(world)
	const plan: Plan = { claims, limit, allowed: claims.length > limit ? new Set(claims.slice(0, limit).map(item => planKey(item.subject))) : undefined }
	plans.set(world, plan)
	return plan
}

/** 算不算進上限只看是哪一條主張，不看規格現在哪裡有錯。 */
const planKey = (subject: ClaimSubject): string => JSON.stringify(subject.kind === 'stateClaim' ? { ...subject, invalid: undefined } : subject)

function enumerate(world: ExpressionWorld): readonly PlannedClaim[] {
	const found: PlannedClaim[] = []
	const results: PlannedClaim[] = []
	const selections: PlannedClaim[] = []
	const states: PlannedClaim[] = []
	for (const rule of world.rules()) {
		if (world.ruleDeleted(rule.id)) continue
		const add = (subject: ClaimSubject) => found.push({ subject, holder: rule.id })
		for (const item of [...world.definitionsOf(rule.id), ...world.propertiesOf(rule.id)]) add({ kind: 'definition', id: item.id })
		for (const [index, anchor] of anchorsOf(rule.data).entries()) {
			if (anchor.kind !== 'invariant') continue
			if (anchor.assume !== undefined && anchor.predicate !== undefined) add({ kind: 'anchor', rule: rule.id, index })
			if (invariantSubject(world, rule.id, index)) add({ kind: 'invariant', rule: rule.id, index })
		}
		for (const { effect } of effectValueSubjects(world, rule.id)) add({ kind: 'effectValues', rule: rule.id, index: effect.index })
		for (const { id } of stateClaimsOf(world, rule)) states.push({ subject: { kind: 'stateClaim', rule: rule.id, claim: id }, holder: rule.id })
	}
	for (const operation of world.operations()) {
		for (const { outcome, noun } of effectConflictSubjects(world, operation.id)) found.push({ subject: { kind: 'effect', operation: operation.id, outcome, noun }, holder: operation.id })
		for (const { outcome } of choiceSubjects(world, operation.id)) found.push({ subject: { kind: 'choice', operation: operation.id, outcome }, holder: operation.id })
		for (const { outcome, noun } of effectResultSubjects(world, operation.id)) results.push({ subject: { kind: 'effectResult', operation: operation.id, outcome, noun }, holder: operation.id })
		if (outcomeSelectionSubject(world, operation.id)) selections.push({ subject: { kind: 'outcomeSelection', operation: operation.id }, holder: operation.id })
	}
	// 同一個資源裡照上面的順序（內容決定的），資源之間照 ID。
	return [found, results, selections, states].flatMap(claims => claims.sort((a, b) => compare(a.holder, b.holder)))
}

/** 這份內容要檢查的主張，依 ID 的順序，不含超過上限的。 */
export function claimsIn(world: ExpressionWorld): readonly PlannedClaim[] {
	const { claims, limit } = planOf(world)
	return claims.length > limit ? claims.slice(0, limit) : claims
}

/**
 * 兩份內容之間認同一個主張：哪一個主張（公式、Predicate、性質照 ID；錨點照內容，和 `stablePathIn` 相同；其他照操作、結果和名詞），加上它的鍵。鍵（`claim-slice.ts`）只說讀到的內容相同、
 * 結果一定相同（D526），不說是同一個：複製一條 Rule，兩個主張的鍵相同。所以「有沒有改到」比這個，只有「要不要再算」才比鍵。
 */
export function claimMark({ world, subject, key }: Readonly<{ world: ExpressionWorld; subject: ClaimSubject; key: string }>): string {
	const anchor = subject.kind === 'anchor' || subject.kind === 'invariant' ? anchorsOf(world.rule(subject.rule)?.data ?? {})[subject.index] : undefined
	// 狀態模型的主張牽連到哪些錯算在鍵裡，不算是哪一個主張。
	const which = anchor && 'rule' in subject ? [subject.kind, subject.rule, Buffer.from(canonicalJsonBytes(anchor)).toString()] : subject.kind === 'stateClaim' ? { ...subject, invalid: undefined } : subject
	return JSON.stringify([which, key])
}

/**
 * 這份內容要檢查的主張（{@link claimMark}），用來看另一份內容改到了哪些。沒有裝執行的地方時是空的。
 *
 * `invalidFor` 給一條狀態模型的主張牽連到的錯，一定要和驗證時問的相同（`derived-index/validate.ts` 的 `indexClaimMarks`），不然鍵不同，每一條都認成改過。
 */
export async function claimMarks(world: ExpressionWorld, invalidFor: (subject: StateClaimSubject) => Promise<readonly string[]>): Promise<ReadonlySet<string>> {
	const marks = new Set<string>()
	const breathe = breather()
	for (const { subject: planned } of claimsIn(world)) {
		const subject = planned.kind === 'stateClaim' ? { ...planned, invalid: await invalidFor(planned) } : planned
		const key = claimStatus(world, subject)?.key
		if (key !== undefined) marks.add(claimMark({ world, subject, key }))
		await breathe()
	}
	return marks
}

/** 超過上限、不檢查的主張。 */
export function claimSkipped(world: ExpressionWorld, subject: ClaimSubject): boolean {
	const { allowed } = planOf(world)
	return allowed !== undefined && !allowed.has(planKey(subject))
}

/** 超過上限的主張的診斷裡寫的原因。 */
export function claimLimitText(): string {
	return `This content has more than ${activeClaimLimit()} claims to check (${CLAIM_LIMIT_VARIABLE}), counted in the order of the internal IDs`
}

/** 一個主張在內容裡的位置：持有它的資源和 JSON pointer；`target` 和它的診斷相同。 */
export type ClaimPlace = Readonly<{ node: string; path: string; target?: string }>
/** 驗證時看到、現在沒有結果的主張。 */
export type OpenClaim = ClaimPlace & Readonly<{ subject: ClaimSubject; world: ExpressionWorld; key: string; status: Exclude<ClaimStatus, { state: 'done' }> }>

/**
 * `ready`：可以拿結果；`skipped`：超過上限；`pending`（還在算、排隊中或還沒有人要算）和 `unavailable`（算過沒有結果）：現在沒有結果，已經記在 {@link ClaimGate.open}；
 * `outside`：這次不看的。後三種用 {@link withoutResult} 一起判斷。
 */
export type ClaimLook = 'ready' | 'skipped' | 'pending' | 'unavailable' | 'outside'

/** 現在沒有結果可以用（{@link ClaimLook}）；沒有閘門時是 false。 */
export function withoutResult(look: ClaimLook | undefined): look is 'pending' | 'unavailable' | 'outside' {
	return look === 'pending' || look === 'unavailable' || look === 'outside'
}

/** 一個看過、不在 {@link ClaimGate.open} 的主張。 */
export type SeenClaim = Readonly<{ node: string; world: ExpressionWorld; subject: ClaimSubject; key?: string; skipped?: true }>

export type ClaimGate = Readonly<{
	look: (world: ExpressionWorld, subject: ClaimSubject, place: ClaimPlace) => ClaimLook
	/** 有結果才看：和 `look` 相同，但是現在沒有結果的當成 `outside`，不記在 `open`，所以沒有人會等它或去算它。`wait` 時沒有這個差別：和 `look` 一樣當場算。 */
	peek: (world: ExpressionWorld, subject: ClaimSubject, place: ClaimPlace) => ClaimLook
	open: readonly OpenClaim[]
	/** 看過的其他主張：有結果的帶鍵，超過上限的標 `skipped`。沒有裝執行的地方時（結果直接算好了）兩個都沒有：不知道鍵。`wait` 時不記。 */
	seen: readonly SeenClaim[]
	counts: Readonly<{ done: number; skipped: number }>
}>

/** 只算進驗證的主張有數量的上限；沒涵蓋的邊界的建議列、規格 mutation 和重放（只求值一次）不算（檔頭）。每一種都要列出來：漏了的話，超過上限時不會標沒有檢查。 */
const LIMITED: Readonly<Record<ClaimSubject['kind'], boolean>> = {
	definition: true,
	anchor: true,
	effect: true,
	effectValues: true,
	effectResult: true,
	choice: true,
	outcomeSelection: true,
	invariant: true,
	stateClaim: true,
	boundary: false,
	condition: false,
	expressionMutants: false,
	tableMutants: false,
	replay: false,
}

export function claimGate(mode: 'wait' | 'now'): ClaimGate {
	const open: OpenClaim[] = []
	const counts = { done: 0, skipped: 0 }
	const seen: SeenClaim[] = []
	const look = (world: ExpressionWorld, subject: ClaimSubject, place: ClaimPlace, wanted: boolean): ClaimLook => {
		if (LIMITED[subject.kind] && claimSkipped(world, subject)) {
			counts.skipped++
			if (mode === 'now') seen.push({ node: place.node, world, subject, skipped: true })
			return 'skipped'
		}
		const found = mode === 'now' ? claimStatus(world, subject) : undefined
		if (!found || found.status.state === 'done') {
			counts.done++
			if (mode === 'now') seen.push({ node: place.node, world, subject, ...(found ? { key: found.key } : {}) })
			return 'ready'
		}
		if (!wanted) return 'outside'
		open.push({ ...place, subject, world, key: found.key, status: found.status })
		return found.status.state === 'unavailable' ? 'unavailable' : 'pending'
	}
	return {
		open,
		seen,
		counts,
		look: (world, subject, place) => look(world, subject, place, true),
		peek: (world, subject, place) => look(world, subject, place, false),
	}
}

/** 同一個閘門，只看符合的主張（檔頭）：其他的是 `outside`，不記在 `open`，也不算進數量。`peeked` 的有結果才看（{@link ClaimGate.peek}）。 */
export function onlyClaims(gate: ClaimGate, only: (subject: ClaimSubject, place: ClaimPlace) => boolean, peeked: (subject: ClaimSubject) => boolean = () => false): ClaimGate {
	const peek: ClaimGate['peek'] = (world, subject, place) => only(subject, place) || peeked(subject) ? gate.peek(world, subject, place) : 'outside'
	return { ...gate, peek, look: (world, subject, place) => only(subject, place) ? gate.look(world, subject, place) : peek(world, subject, place) }
}

/**
 * 診斷可能報在一個節點上的主張（{@link onlyClaims} 用）：位置在它上面的；狀態模型的主張的診斷也會報在操作和名詞上（17 §9.2），在走完之前不知道是哪幾個，所以節點不是 Rule 時全部都看。
 */
export const claimsAbout = (world: ExpressionWorld, node: string) => (subject: ClaimSubject, place: ClaimPlace): boolean => place.node === node || (subject.kind === 'stateClaim' && world.rule(node) === undefined)
