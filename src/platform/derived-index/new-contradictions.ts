import { runClaim } from '../semantic/claim-runner'
import type { ClaimGate } from '../semantic/claim-plan'
import { indexLifecycleResolver, indexWorld } from '../semantic/index-contributors'
import { replayClaim, replaySubject } from '../semantic/replay'
import type { DerivedIndex, ValidationDiagnostic } from './index'
import { diagnosticMatchKeyIn, markPreExisting } from './validate'

/**
 * 一邊的已知矛盾在另一邊（目標分支、變更集的 base）是不是本來就有（D472、D499、D505）。先比位置（{@link markPreExisting}）；位置上沒有的，把反例拿到那一邊重放
 * （`semantic/replay.ts`）：同一組輸入在那裡也不成立，就是本來就有的，只是那一邊沒查到。重放和其他主張一樣在背景算，`gate` 決定等不等。
 *
 * merge 擋的「新造成的已知矛盾」、`validate_change_set` 和交接的 `preExisting` 都用這裡，三個地方說的才會相同。分不出新舊的（`unknown`，而那一邊沒有查完）merge 不擋，也不標 `preExisting`：
 * 沒有標只表示不知道是本來就有的。
 */
export type ContradictionOrigin = 'before' | 'new' | 'unknown' | 'pending' | 'unavailable'

const ORIGINS = { broken: 'before', holds: 'new', undecidable: 'new', unknown: 'unknown' } as const

/**
 * 每一筆反例在 `base` 上重放的結果：`before` 是那裡也不成立；`pending` 是還沒算完、`unavailable` 是算過沒有結果（都記在 `gate.open`）；`unknown` 是重放不出來，要看那裡自己查的
 * 結果；其他是 `new`：那裡成立、沒有這個主張，或那裡算完了、只是分不出這個反例走不走得到，所以不算已知矛盾（D527）。
 */
export async function replayedOn(base: DerivedIndex, result: DerivedIndex, items: readonly ValidationDiagnostic[], gate: ClaimGate): Promise<readonly ContradictionOrigin[]> {
	const found: ContradictionOrigin[] = []
	const world = indexWorld(base)
	for (const item of items) {
		const subject = item.kind === 'knownContradiction' ? replaySubject(item, indexWorld(result), world) : undefined
		if (!subject) {
			found.push('new')
			continue
		}
		const look = gate.look(world, subject, { node: item.node!, path: item.path, ...(item.target === undefined ? {} : { target: item.target }) })
		if (look !== 'ready') found.push(look === 'unavailable' ? 'unavailable' : 'pending')
		else found.push(ORIGINS[await runClaim(world, subject, () => replayClaim(world, subject, () => indexLifecycleResolver(base)))])
	}
	return found
}

/** 每一筆診斷在 `base` 上是不是就有（`preExisting`，D459）：比位置，已知矛盾另外重放。還沒重放完的先不標，記在 `gate.open`。 */
export async function preExistingIn(base: Readonly<{ index: DerivedIndex; diagnostics: readonly ValidationDiagnostic[] }>, result: Readonly<{ index: DerivedIndex; diagnostics: readonly ValidationDiagnostic[] }>, gate: ClaimGate): Promise<readonly boolean[]> {
	const same = markPreExisting(result.diagnostics, base.diagnostics, diagnosticMatchKeyIn(result.index), diagnosticMatchKeyIn(base.index))
	const rest = result.diagnostics.filter((_, position) => !same[position])
	const origins = await replayedOn(base.index, result.index, rest, gate)
	const before = new Set(rest.filter((_, position) => origins[position] === 'before'))
	return result.diagnostics.map((item, position) => same[position]! || before.has(item))
}
