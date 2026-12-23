import { anchorsOf } from './anchors'
import { breather } from './breather'
import { activeClaimLimit, CLAIM_LIMIT_VARIABLE } from './check-limits'
import { claimStatus, type ClaimStatus } from './claim-runner'
import type { ClaimSubject } from './claim-slice'
import type { ExpressionWorld } from './expression-world'
import { effectConflictSubjects, effectValueSubjects, invariantSubject } from './operation-conclusions'

/**
 * 一份內容要檢查哪些主張、現在有哪些結果（D499）。
 *
 * - **要檢查的主張**（{@link claimsIn}）：沒有刪除的 Rule 的公式、Predicate、性質、寫了 `assume` 的錨點、錨在操作上的 invariant、`effect` 會不會讀到沒給的值，和操作的 `effect` 比對。邊界的建議列和規格
 *   mutation 不算，它們不產生要擋的診斷。
 * - **數量的上限**（{@link activeClaimLimit}）：超過時照持有它的資源的 ID 取前面的，其他的是檢查沒有完成。只看內容，不看誰先算、哪些改到，所以同樣的內容在變更集、長期分支和
 *   重開之後都檢查同樣的主張。ID 是 UUIDv7，後建立的排在後面：真的碰到上限時，沒有檢查的是比較新的 Rule。
 * - **閘門**（{@link ClaimGate}）：驗證每看一個主張就問一次。`wait` 的閘門只管上限，結果照舊等；`now` 的閘門只用已經有的結果，還沒有的記下來，由呼叫端決定怎麼辦，不能當成通過。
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
	const plan: Plan = { claims, limit, allowed: claims.length > limit ? new Set(claims.slice(0, limit).map(item => JSON.stringify(item.subject))) : undefined }
	plans.set(world, plan)
	return plan
}

function enumerate(world: ExpressionWorld): readonly PlannedClaim[] {
	const found: PlannedClaim[] = []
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
	}
	for (const operation of world.operations()) {
		for (const { outcome, noun } of effectConflictSubjects(world, operation.id)) found.push({ subject: { kind: 'effect', operation: operation.id, outcome, noun }, holder: operation.id })
	}
	// 同一個資源裡照上面的順序（內容決定的），資源之間照 ID。
	return found.sort((a, b) => compare(a.holder, b.holder))
}

/** 這份內容要檢查的主張，依 ID 的順序，不含超過上限的。 */
export function claimsIn(world: ExpressionWorld): readonly PlannedClaim[] {
	const { claims, limit } = planOf(world)
	return claims.length > limit ? claims.slice(0, limit) : claims
}

/** 這份內容要檢查的主張的鍵（`claim-slice.ts`）：鍵相同的主張結果一定相同，用來看另一份內容改到了哪些。沒有裝執行的地方時是空的。 */
export async function claimKeys(world: ExpressionWorld): Promise<ReadonlySet<string>> {
	const keys = new Set<string>()
	const breathe = breather()
	for (const { subject } of claimsIn(world)) {
		const key = claimStatus(world, subject)?.key
		if (key !== undefined) keys.add(key)
		await breathe()
	}
	return keys
}

/** 超過上限、不檢查的主張。 */
export function claimSkipped(world: ExpressionWorld, subject: ClaimSubject): boolean {
	const { allowed } = planOf(world)
	return allowed !== undefined && !allowed.has(JSON.stringify(subject))
}

/** 超過上限的主張的診斷裡寫的原因。 */
export function claimLimitText(): string {
	return `This content has more than ${activeClaimLimit()} claims to check (${CLAIM_LIMIT_VARIABLE}), counted in the order of the internal IDs`
}

/** 一個主張在內容裡的位置：持有它的資源和 JSON pointer；`target` 和它的診斷相同。 */
export type ClaimPlace = Readonly<{ node: string; path: string; target?: string }>
/** 驗證時看到、現在沒有結果的主張。 */
export type OpenClaim = ClaimPlace & Readonly<{ subject: ClaimSubject; world: ExpressionWorld; key: string; status: Exclude<ClaimStatus, { state: 'done' }> }>

export type ClaimGate = Readonly<{
	/** `ready`：可以拿結果；`skipped`：超過上限；`open`：現在沒有結果，已經記在 {@link open}。 */
	look: (world: ExpressionWorld, subject: ClaimSubject, place: ClaimPlace) => 'ready' | 'skipped' | 'open'
	open: readonly OpenClaim[]
	counts: Readonly<{ done: number; skipped: number }>
}>

export function claimGate(mode: 'wait' | 'now'): ClaimGate {
	const open: OpenClaim[] = []
	const counts = { done: 0, skipped: 0 }
	return {
		open,
		counts,
		look: (world, subject, place) => {
			if (claimSkipped(world, subject)) {
				counts.skipped++
				return 'skipped'
			}
			const found = mode === 'now' ? claimStatus(world, subject) : undefined
			if (!found || found.status.state === 'done') {
				counts.done++
				return 'ready'
			}
			open.push({ ...place, subject, world, key: found.key, status: found.status })
			return 'open'
		},
	}
}
