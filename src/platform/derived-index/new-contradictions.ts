import { runClaim } from '../semantic/claim-runner'
import type { ClaimGate } from '../semantic/claim-plan'
import type { ReplayOutcome } from '../semantic/operation-conclusions'
import { claimContentDigest } from '../semantic/claim-format'
import { specErrors } from '../semantic/claim-errors'
import { indexWorld } from '../semantic/index-contributors'
import { replaySubject } from '../semantic/replay'
import { readStateClaim, stateClaimsOf } from '../semantic/state-claim'
import { CLAIM_COUNTEREXAMPLE, CLAIM_OUT_OF_RANGE, stateSubject } from '../semantic/state-claim-findings'
import type { DerivedIndex, ValidationDiagnostic } from './index'
import { contentDiagnostics, diagnosticMatchKeyIn, markPreExisting } from './validate'

/**
 * 一邊的已知矛盾在另一邊（目標分支、變更集的 base）是不是本來就有（D472、D499、D505）。先比位置（{@link markPreExisting}）；位置上沒有的，把反例拿到那一邊重放
 * （`semantic/replay.ts`）：同一組輸入在那裡也不成立，就是本來就有的，只是那一邊沒查到。重放和其他主張一樣在背景算，`gate` 決定等不等。
 *
 * merge 擋的「新造成的已知矛盾」、`validate_change_set` 和交接的 `preExisting` 都用這裡，三個地方說的才會相同。分不出新舊的（`unknown`，而那一邊沒有查完）merge 不擋，也不標 `preExisting`：
 * 沒有標只表示不知道是本來就有的。
 *
 * 狀態模型的主張（17 §5.4）不重放，看那一邊同一條主張算出來的：那一邊也會在背景算它，就是那張表的「再算一次」。那裡也不成立時位置上就有同一筆；成立、或沒有這條主張，是新的；沒有查完是 `unsettled`，
 * 列出來但不算新造成的。
 */
export type ContradictionOrigin = 'before' | 'new' | 'unknown' | 'unsettled' | 'pending' | 'unavailable'

const ORIGINS = { broken: 'before', holds: 'new', undecidable: 'new', unknown: 'unknown' } as const

/**
 * 每一筆反例在 `base` 上重放的結果：`before` 是那裡也不成立；`pending` 是還沒算完、`unavailable` 是算過沒有結果（都記在 `gate.open`）；`unknown` 是重放不出來，要看那裡自己查的
 * 結果；其他是 `new`：那裡成立、沒有這個主張，或那裡算完了、只是分不出這個反例走不走得到，所以不算已知矛盾（D527）。
 */
export async function replayedOn(base: DerivedIndex, result: DerivedIndex, items: readonly ValidationDiagnostic[], gate: ClaimGate): Promise<readonly ContradictionOrigin[]> {
	const found: ContradictionOrigin[] = []
	const world = indexWorld(base)
	for (const item of items) {
		const again = item.kind === 'knownContradiction' ? await stateClaimOrigin(base, result, item, gate) : undefined
		if (again) {
			found.push(again)
			continue
		}
		const subject = item.kind === 'knownContradiction' ? replaySubject(item, indexWorld(result), world) : undefined
		if (!subject) {
			found.push('new')
			continue
		}
		const look = gate.look(world, subject, { node: item.node!, path: item.path, ...(item.target === undefined ? {} : { target: item.target }) })
		if (look !== 'ready') found.push(look === 'unavailable' ? 'unavailable' : 'pending')
		else found.push(ORIGINS[await runClaim<ReplayOutcome>(world, subject)])
	}
	return found
}

/**
 * 一筆狀態模型的反例（主張不成立，或確定走得到的不合型別）在 `base` 上是不是新的；不是這種反例時是 undefined。位置上已經有的不會來問。不合型別的看替它走狀態的每一條主張〔共識：D594〕：有一條確定是新的
 * 就是新的；沒有這種、有一條還沒有結果時等它；再來才看有沒有查完。那裡沒有這條主張，或同一個 ID 的內容不同，都是新的。
 * 算過沒有結果的當成那裡沒有這個矛盾，和其他主張相同。
 */
async function stateClaimOrigin(base: DerivedIndex, result: DerivedIndex, item: ValidationDiagnostic, gate: ClaimGate): Promise<'new' | 'unsettled' | 'pending' | undefined> {
	const claims = item.code === CLAIM_COUNTEREXAMPLE ? [{ rule: item.node!, claim: item.path.split('/').at(-1)! }] : item.code === CLAIM_OUT_OF_RANGE ? item.claims ?? [] : undefined
	if (!claims) return undefined
	const world = indexWorld(base)
	const asked = (index: DerivedIndex, rule: string, claim: string) => {
		const resource = indexWorld(index).rule(rule)
		const own = resource && stateClaimsOf(indexWorld(index), resource).find(other => other.id === claim)
		return own && claimContentDigest(own.claim)
	}
	const there = claims.filter(({ rule, claim }) => {
		const content = asked(base, rule, claim)
		return content !== undefined && content === asked(result, rule, claim)
	})
	if (there.length < claims.length || claims.length === 0) return 'new'
	const errors = specErrors(base, await contentDiagnostics(base))
	const states = new Set<'new' | 'unsettled' | 'pending'>()
	for (const { rule, claim } of there) {
		const subject = stateSubject(errors, rule, claim)
		const look = gate.look(world, subject, { node: item.node!, path: item.path, ...(item.target === undefined ? {} : { target: item.target }) })
		if (look === 'pending' || look === 'outside') states.add('pending')
		else if (look === 'skipped') states.add('unsettled')
		else states.add(look === 'ready' && readStateClaim(await runClaim(world, subject)).status !== 'holds' ? 'unsettled' : 'new')
	}
	return states.has('new') ? 'new' : states.has('pending') ? 'pending' : 'unsettled'
}

/** 每一筆診斷在 `base` 上是不是就有（`preExisting`，D459）：比位置，已知矛盾另外重放。還沒重放完的先不標，記在 `gate.open`。 */
export async function preExistingIn(base: Readonly<{ index: DerivedIndex; diagnostics: readonly ValidationDiagnostic[] }>, result: Readonly<{ index: DerivedIndex; diagnostics: readonly ValidationDiagnostic[] }>, gate: ClaimGate): Promise<readonly boolean[]> {
	const same = markPreExisting(result.diagnostics, base.diagnostics, diagnosticMatchKeyIn(result.index), diagnosticMatchKeyIn(base.index))
	const rest = result.diagnostics.filter((_, position) => !same[position])
	const origins = await replayedOn(base.index, result.index, rest, gate)
	const before = new Set(rest.filter((_, position) => origins[position] === 'before'))
	return result.diagnostics.map((item, position) => same[position]! || before.has(item))
}
