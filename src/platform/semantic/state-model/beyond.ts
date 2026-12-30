import type { TransitionClaim } from 'bedrock/transitions'

import type { Blocked, State } from './system'

/**
 * 被限定擋住的一步，做完主張就確定不成立（17 §5.1〔共識：D584 (1)〕）：那一步真的做得到，只是超出檢查的範圍，所以不能說成立。只是可能做得到的（條件不知道、挑不挑得到不知道）也算，照 §5.3 是沒有查完，原因列出是哪裡不知道。
 *
 * - `invariant`：做完之後 `assert` 不成立。
 * - `absence`：做之前已經在看（`after` 成立過，之後 `until` 還沒成立），做完之後 `never` 成立；或做完那一刻開始看，`never` 當下就成立。
 * - `reachability` 不用另外看：有任何一步被擋下來，本來就不說走不到，是 `not_found_in_range`（17 §5.2）。
 * - `recoverability` 不適用：反例是「從這裡怎麼走都回不去」，要看之後的每一條路。做完那一刻 `assert` 不成立不算錯，再走幾步可能就回去了；被擋的那一步之後沒有看過，說不出回不回得去。放大一次重走的話，真實的主張 F3 會從 2 秒內說成立變成走不完，所以留在 strictness 第 55 列。
 *
 * 做完之後算不出主張的值時不算，照其他的規則。
 */
export type Beyond = Readonly<{
	watch: (state: State, key: string, moves: Readonly<{ to: readonly string[]; blocked: readonly Blocked[] }>) => void
	/** 走完之後才問：從這幾個起點走得到的狀態，有哪些被擋的一步是這樣。 */
	found: (starts: readonly string[]) => readonly Blocked[]
}>

export function beyondOf(claim: TransitionClaim<State>): Beyond {
	if (claim.kind === 'absence') return beyondAbsence(claim)
	if (claim.kind !== 'invariant') return { watch: () => {}, found: () => [] }
	const { applies = () => true, assert } = claim
	const found: Blocked[] = []
	return {
		watch: (_, __, { blocked }) => void found.push(...blocked.filter(({ after }) => applies(after) && assert(after) === false)),
		found: () => found,
	}
}

function beyondAbsence({ applies = () => true, after, never, neverAtStart, until = () => false }: Extract<TransitionClaim<State>, { kind: 'absence' }>): Beyond {
	const states = new Map<string, Readonly<{ state: State; to: readonly string[]; blocked: readonly Blocked[] }>>()
	/** 過了這個時刻還在不在看；不知道的當成在看，和走的時候一樣不說成立。 */
	const watching = (state: State, before: boolean): boolean => applies(state) ? (before && until(state) !== true) || after(state) !== false : before
	const wrong = (state: State, before: boolean): boolean => applies(state) && ((before && until(state) !== true && never(state) === true) || (after(state) !== false && neverAtStart(state) === true))
	return {
		watch: (state, key, { to, blocked }) => void states.set(key, { state, to, blocked }),
		found: (starts) => {
			if (![...states.values()].some(({ blocked }) => blocked.length > 0)) return []
			const found = new Set<Blocked>()
			const seen = new Set<string>()
			const queue = starts.map(key => ({ key, before: false }))
			for (let at = queue.pop(); at; at = queue.pop()) {
				const own = states.get(at.key)
				if (!own) continue
				const now = watching(own.state, at.before)
				const id = `${now ? 'on' : 'off'} ${at.key}`
				if (seen.has(id)) continue
				seen.add(id)
				for (const item of own.blocked) if (wrong(item.after, now)) found.add(item)
				queue.push(...own.to.map(key => ({ key, before: now })))
			}
			return [...found]
		},
	}
}
