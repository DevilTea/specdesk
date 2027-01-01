import { contentDiagnostics } from '../derived-index/validate'
import type { DerivedIndex } from '../derived-index/index'
import { activeClaimLimit } from './check-limits'
import { specErrors } from './claim-errors'
import { claimResultView, type ClaimResultView } from './claim-evidence'
import type { RuleClaim } from './claim-format'
import { withoutResult, type ClaimGate } from './claim-plan'
import { runClaim } from './claim-runner'
import { indexWorld } from './index-contributors'
import { readStateClaim, stateClaimsOf } from './state-claim'
import { stateSubject } from './state-claim-findings'

/**
 * 一條主張檢查到哪裡，讀取、覆蓋和交接共用（17 §9.3、§9.4〔共識：D563〕）：
 *
 * - `checked: true` 一定帶 {@link ClaimResultView}。
 * - `checked: false` 是沒有檢查過。`state` 是還沒有結果：`running`、`queued` 在背景算，`unavailable` 是算過、檢查的程式中途停掉。超過主張數量上限的帶 `result`，結論是沒有查完，原因是
 *   `over_claim_limit`（D593）。兩個都沒有是這個版本還沒有開放檢查主張（17 §9.1）。
 */
export type ClaimCheckView =
	| Readonly<{ checked: true; result: ClaimResultView }>
	| Readonly<{ checked: false; state?: 'running' | 'queued' | 'unavailable'; result?: ClaimResultView }>

export const NOT_CHECKED: ClaimCheckView = Object.freeze({ checked: false })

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
			const status = gate.open.findLast(item => item.subject === subject)?.status.state
			return { checked: false, ...(status === 'running' || status === 'queued' || status === 'unavailable' ? { state: status } : { state: 'queued' }) }
		}
		return { checked: true, result: claimResultView(world, claim, readStateClaim(await runClaim(world, subject)), errors.of(ruleId, claim.id)) }
	}
}
