import { isRecord } from '../../src/domain/validation'
import type { ClaimCheckOptions } from '../../src/platform/semantic/state-model/check-claim'
import { type ClaimSpace, not } from './state-claim'
import type { Json } from './state-model'

// 同一件事換兩種問法（17 §2）：「永遠不會 X」（`invariant`）和「走得到 X」（`reachability`），答案剛好相反。不用另外窮舉，任何一份規格都能問。

/** 主張裡能當成 X 的條件，每一個各問兩次：名稱後面加 `Never`、`Can`。提到操作發生的不能這樣問。 */
export function opposed(claims: Readonly<Record<string, Json>>): Record<string, Json> {
	const found: Record<string, Json> = {}
	for (const [key, claim] of Object.entries(claims)) for (const [at, part] of [['assert', 'Main'], ['never', 'Main'], ['when', 'When']] as const) {
		const text = JSON.stringify(claim[at])
		if (!isRecord(claim[at]) || text.includes('"happens"')) continue
		const given = (Array.isArray(claim.for) ? claim.for : []).filter(noun => text.includes(`"noun":${JSON.stringify(noun)}`))
		const rest = given.length > 0 ? { for: given } : {}
		found[`${key}${part}Never`] = { kind: 'invariant', assert: not(claim[at]), ...rest }
		found[`${key}${part}Can`] = { kind: 'reachability', assert: claim[at], ...rest }
	}
	return found
}

/**
 * 兩邊都有確定的結論、卻互相矛盾的。沒有查完，或成立但列了限定的不算。
 *
 * 有 `for` 或說的是哪一個主體時，「走得到」要每一個都走得到，「永遠不會」也要每一個都不會：兩邊可以都不成立，不能都成立。
 */
export function contradictions(space: ClaimSpace, claims: Readonly<Record<string, Json>>, options: ClaimCheckOptions): readonly string[] {
	return Object.keys(claims).filter(key => key.endsWith('Never')).flatMap((never) => {
		const can = never.replace(/Never$/u, 'Can')
		const first = space.answer(never, options)
		if (first.status === 'undecided' || (first.status === 'holds' && first.limits.length > 0)) return []
		const each = claims[can]!.for !== undefined || space.relevant(can).claim.subjects.size > 0
		if (first.status === 'fails' && each) return []
		const second = space.answer(can, options)
		const same = first.status === second.status && !(second.status === 'holds' && second.limits.length > 0)
		return same ? [`${never} ${JSON.stringify(claims[can])}: ${space.ask(never, options)} <> ${space.ask(can, options)}`] : []
	})
}
