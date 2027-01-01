import { contentDiagnostics } from '../derived-index/validate'
import type { DerivedIndex } from '../derived-index/index'
import { activeClaimLimit } from './check-limits'
import { specErrors } from './claim-errors'
import { claimResultView, type ClaimResultView } from './claim-evidence'
import type { RuleClaim } from './claim-format'
import { onlyClaims, withoutResult, type ClaimGate } from './claim-plan'
import { claimStatus, runClaim } from './claim-runner'
import { indexWorld } from './index-contributors'
import { readStateClaim, stateClaimsOf } from './state-claim'
import { relevantTo } from './state-model/relevant'
import { stateSubject } from './state-claim-findings'

/**
 * 一條主張檢查到哪裡，讀取、覆蓋和交接共用（17 §9.3、§9.4〔共識：D563〕）：
 *
 * - `checked: true` 一定帶 {@link ClaimResultView}。
 * - `checked: false` 是沒有檢查過。`state` 是還沒有結果：`running`、`queued` 在背景算，`unavailable` 是算過、檢查的程式中途停掉。超過主張數量上限的帶 `result`，結論是沒有查完，原因是
 *   `over_claim_limit`（D593）。兩個都沒有是這個版本還沒有開放檢查主張（17 §9.1），或沒有人在算（交接範圍外的主張，D595 (4)）。
 */
export type ClaimCheckView =
	| Readonly<{ checked: true; result: ClaimResultView }>
	| Readonly<{ checked: false; state?: 'running' | 'queued' | 'unavailable'; result?: ClaimResultView }>

export const NOT_CHECKED: ClaimCheckView = Object.freeze({ checked: false })

/** 一條主張和它檢查到哪裡，不含走法和全文。`given` 是 `reachability` 走不到的那一組。 */
export type ClaimSummary = Readonly<{ id: string; key: string; title?: string; checked: boolean; state?: 'running' | 'queued' | 'unavailable' }> & Partial<Pick<ClaimResultView, 'conclusion' | 'level' | 'vacuous' | 'limits' | 'reasons' | 'given'>>
/** 覆蓋的一個目標（17 §9.3〔推得：D492 (1)、D563〕）：只有成立、而且前提碰得到的算有覆蓋。 */
export type ClaimTarget = Omit<ClaimSummary, 'limits' | 'reasons' | 'given'> & Readonly<{ covered: boolean }>
/** 一份交接會影響到的主張（17 §9.4）：參照，附結論、每一項限定和沒有查完的原因。`operations` 是經由範圍裡的哪幾個操作。 */
export type AffectedClaim = ClaimSummary & Readonly<{ rule: string; operations: readonly string[] }>

function conclusionOf({ id, key, title }: RuleClaim, view: ClaimCheckView): Omit<ClaimSummary, 'limits' | 'reasons' | 'given'> {
	const { conclusion, level, vacuous } = view.result ?? {}
	return {
		id,
		key,
		...(title ? { title } : {}),
		checked: view.checked,
		...(!view.checked && view.state ? { state: view.state } : {}),
		...(conclusion ? { conclusion } : {}),
		...(level ? { level } : {}),
		...(vacuous ? { vacuous } : {}),
	}
}
function summaryOf(claim: RuleClaim, view: ClaimCheckView): ClaimSummary {
	const { limits, reasons, given } = view.result ?? {}
	return { ...conclusionOf(claim, view), ...(limits ? { limits } : {}), ...(reasons ? { reasons } : {}), ...(given ? { given } : {}) }
}

/** 一條 Rule 的每一條主張各是一個覆蓋的目標；沒有開放時是空的。 */
export async function claimTargets(index: DerivedIndex, ruleId: string, gate: ClaimGate): Promise<readonly ClaimTarget[]> {
	const results = await ruleClaimResults(index, ruleId, gate)
	if (results.size === 0) return []
	const world = indexWorld(index)
	return stateClaimsOf(world, world.rule(ruleId)!).map((claim) => {
		const target = conclusionOf(claim, results.get(claim.id)!)
		return { ...target, covered: target.checked && target.conclusion === 'holds' && target.vacuous === undefined }
	})
}

/** 會被這幾個操作影響的主張（17 §6「哪些算相關」），不論寫在哪一條 Rule；沒有開放時是空的。`inScope` 以外的 Rule 的不等（D499：範圍外的主張有沒有結果都不擋交接），現在沒有結果的照實寫：真的在算的才有 `state`（D595 (4)）。 */
export async function claimsAffectedBy(index: DerivedIndex, operations: ReadonlySet<string>, gate: ClaimGate, inScope: ReadonlySet<string>): Promise<readonly AffectedClaim[]> {
	const world = indexWorld(index)
	const found: AffectedClaim[] = []
	for (const rule of operations.size === 0 ? [] : world.rules()) {
		if (world.ruleDeleted(rule.id)) continue
		const related = stateClaimsOf(world, rule).flatMap((claim) => {
			const through = [...operationsOf(claim)].filter(id => operations.has(id)).sort()
			return through.length > 0 ? [{ claim, through }] : []
		})
		if (related.length === 0) continue
		const wanted = new Set(related.map(item => item.claim.id))
		const results = await ruleClaimResults(index, rule.id, onlyClaims(gate, subject => inScope.has(rule.id) && subject.kind === 'stateClaim' && wanted.has(subject.claim), subject => subject.kind === 'stateClaim' && wanted.has(subject.claim)))
		for (const { claim, through } of related) found.push({ rule: rule.id, ...summaryOf(claim, results.get(claim.id)!), operations: through })
	}
	return found

	function operationsOf(claim: RuleClaim): Iterable<string> {
		try {
			return relevantTo(world, claim).operations.keys()
		}
		catch {
			// 繞過服務的內容可能錯到走不了；那一條主張自己會報。
			return []
		}
	}
}

/** 一條 Rule 的每一條主張現在的結果，依主張的 ID；`gate` 決定等不等，沒有結果的記在裡面。沒有開放時是空的。 */
export async function ruleClaimResults(index: DerivedIndex, ruleId: string, gate: ClaimGate): Promise<ReadonlyMap<string, ClaimCheckView>> {
	const world = indexWorld(index)
	const rule = world.rule(ruleId)
	const claims = rule ? stateClaimsOf(world, rule) : []
	if (claims.length === 0) return new Map()
	const errors = specErrors(index, await contentDiagnostics(index))
	const found = new Map<string, ClaimCheckView>()
	for (const claim of claims) found.set(claim.id, await resultOf(claim))
	return found

	async function resultOf(claim: RuleClaim): Promise<ClaimCheckView> {
		const subject = stateSubject(errors, ruleId, claim.id)
		const look = gate.look(world, subject, { node: ruleId, path: claim.path })
		if (look === 'skipped') return { checked: false, result: { conclusion: 'undecided', reasons: [{ code: 'over_claim_limit', limit: activeClaimLimit() }] } }
		if (withoutResult(look)) {
			const status = claimStatus(world, subject)?.status.state
			if (status === 'running' || status === 'queued' || status === 'unavailable') return { checked: false, state: status }
			// 閘門記下來的會有人去算；範圍外的沒有人算，不能寫成在排隊。
			return look === 'outside' ? NOT_CHECKED : { checked: false, state: 'queued' }
		}
		return { checked: true, result: claimResultView(world, claim, readStateClaim(await runClaim(world, subject)), errors.of(ruleId, claim.id)) }
	}
}
