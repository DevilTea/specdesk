import type { TransitionClaim } from 'bedrock/transitions'

import type { Blocked, State } from './system'

/**
 * 每一組的前提（`when`、`after`）有沒有確定成立過（17 §5.1〔共識：D586 (3)、D587 (9)〕）：沒有、而範圍擋下過操作時，確定成立的時刻可能就在範圍外面，不能說成立。
 *
 * 一組是整個執行中不變的值：`fixed` 的和沒寫的起始值。主體自己的在建立的時候才決定，所以看每一個狀態裡是哪些值，不看起點。每一組 `for` 各走一次，本來就分開。
 */
export type Premises = Readonly<{
	watch: (state: State, key: string, moves: Readonly<{ sure: readonly string[]; blocked: readonly Blocked[] }>) => void
	/** 走完之後才問；`starts` 是確定的起點。`unsure` 是只有不知道、或只在可能走得到的時刻成立。 */
	missed: (starts: readonly string[]) => readonly Readonly<{ by: readonly string[]; unsure: boolean }>[]
}>

/** `group` 是一個狀態裡不變的那幾個值；主體還沒有建立的是 undefined。 */
export function premisesOf(claim: TransitionClaim<State>, group: (state: State) => readonly (string | undefined)[]): Premises {
	if (claim.kind !== 'recoverability' && claim.kind !== 'absence') return { watch: () => {}, missed: () => [] }
	const { applies = () => true } = claim
	const premise = claim.kind === 'absence' ? claim.after : claim.when ?? (() => true)
	const states = new Map<string, Readonly<{ state: State; sure: readonly string[] }>>()
	const stopped: Readonly<{ group: readonly (string | undefined)[]; by: ReadonlySet<string> }>[] = []
	return {
		watch: (state, key, { sure, blocked }) => {
			states.set(key, { state, sure })
			if (blocked.length > 0) stopped.push({ group: group(state), by: new Set(blocked.flatMap(item => item.by)) })
		},
		missed: (starts) => {
			if (stopped.length === 0) return []
			const certain = new Set(starts)
			for (const key of certain) for (const next of states.get(key)?.sure ?? []) certain.add(next)
			const groups = new Map<string, { group: readonly (string | undefined)[]; met: boolean; unsure: boolean }>()
			for (const [key, { state }] of states) {
				if (!applies(state)) continue
				const own = group(state)
				const text = JSON.stringify(own.map(item => item ?? null))
				const known = groups.get(text) ?? { group: own, met: false, unsure: false }
				groups.set(text, known)
				if (known.met) continue
				const truth = premise(state)
				known.met = truth === true && certain.has(key)
				known.unsure ||= truth !== false
			}
			return [...groups.values()].filter(({ met }) => !met).flatMap(({ group: own, unsure }) => {
				// 還沒有建立時擋下來的，每一組都算。
				const by = new Set(stopped.filter(item => item.group.every((value, at) => value === undefined || own[at] === undefined || value === own[at])).flatMap(item => [...item.by]))
				return by.size > 0 ? [{ by: [...by].sort(), unsure }] : []
			})
		},
	}
}
