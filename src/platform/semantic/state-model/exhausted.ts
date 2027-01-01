import type { ExpressionWorld } from '../expression-world'
import type { Facts } from './facts'
import type { Relevant } from './relevant'
import { creatorsOf, mayRunOut, operationTouches } from './subjects'
import type { Blocked, Crowd, State } from './system'
import { affecting, type Missed } from './thresholds'
import type { Values } from './values'

/**
 * `fresh` 的值要用得完才算數（17 §5.1〔共識：D555、D556〕）：把那一組的值用掉的操作因為檢查的限定做得不夠多時，要有一個走過的時刻，型別的每一個值都用過，才能說成立。
 *
 * - **清單的筆數、數字的上限**：那些操作被擋下來過才要看。
 * - **主體**：沒有操作建立、沒有全部放進來的一定要看；由操作建立的，因為放滿被擋下來過才要看。要在少放一個主體時就用完過：主張說的那一個不算。
 *
 * 比規則寫的多看一件事：讓那些操作做得到的操作（一路往上算）被擋下來也算，只會多說沒有查完。
 */
export type Exhaustion = Readonly<{
	watch: (state: State, key: string, moves: Readonly<{ to: readonly string[]; blocked: readonly Blocked[] }>) => void
	/** 從每一組起點各自看。`hopeless` 是值太多、沒有全部試，多放幾筆也看不到用完。 */
	missed: (starts: readonly Readonly<{ key: string; group: string }>[]) => readonly (Missed & Readonly<{ hopeless: boolean }>)[]
}>

type Pick = Readonly<{ operation: string; outcome: string; noun: string; operations: ReadonlySet<string>; /** 碰到的、沒有全部放進來的主體（沒有操作建立的）。 */ endless: readonly string[] }>

export function exhaustionOf(world: ExpressionWorld, facts: Facts, relevant: Relevant, values: Values, rows: ReadonlyMap<string, number>, crowd: Crowd, endless: readonly string[], exhausted: (state: State, noun: string) => boolean): Exhaustion {
	/** 每一個要看的 `fresh`。 */
	const picks = facts.parts.flatMap(({ operation, outcomes }) => outcomes.flatMap(({ outcome }) => (outcome.choices ?? []).flatMap(({ noun, fresh }): readonly Pick[] => {
		const pool = values.pool(noun)
		if (!fresh || !pool || !mayRunOut(world, noun)) return []
		const stored = new Set(pool.stored.map(place => place.noun))
		const spending = new Set(facts.parts.filter(parts => parts.outcomes.some(part => (part.outcome.choices ?? []).some(choice => choice.fresh && pool.has(choice.noun)) || [...part.changes.keys()].some(item => stored.has(item))) || pool.subjects.some(subject => creatorsOf(world, subject).includes(parts.operation.id))).map(parts => parts.operation.id))
		const touched = new Set([...spending].flatMap(id => [...operationTouches(world, id).subjects]))
		return [{ operation: operation.id, outcome: outcome.id, noun, operations: affecting(world, facts, relevant, stored, spending), endless: endless.filter(kind => touched.has(kind)) }]
	})))
	const states = new Map<string, Readonly<{ to: readonly string[]; used: readonly boolean[]; sizes: ReadonlyMap<string, number>; by: readonly (readonly string[])[] }>>()
	const kinds = crowd.placed ? [...crowd.kinds] : []
	return {
		watch: (state, key, { to, blocked }) => {
			if (picks.length === 0) return
			states.set(key, {
				to,
				used: picks.map(({ noun }) => exhausted(state, noun)),
				sizes: new Map(kinds.map(kind => [kind, (state.others.get(kind)?.length ?? 0) + (relevant.claim.subjects.has(kind) ? 1 : 0)])),
				by: picks.map(({ operations }) => [...new Set(blocked.flatMap(({ what, by }) => 'operation' in what && operations.has(what.operation) ? by : []))]),
			})
		},
		missed: (starts) => {
			const found = new Map<number, Set<string>>()
			const groups = new Map<string, string[]>()
			if (picks.length > 0) for (const { key, group } of starts) groups.set(group, [...groups.get(group) ?? [], key])
			for (const keys of groups.values()) {
				const reached = new Set(keys)
				for (const key of reached) for (const next of states.get(key)?.to ?? []) reached.add(next)
				const seen = [...reached].flatMap(key => states.get(key) ?? [])
				for (const [at, pick] of picks.entries()) {
					const by = new Set([...pick.endless, ...seen.flatMap(state => state.by[at]!)])
					if (by.size === 0) continue
					/** 少放一個時就要用完過的。 */
					const fewer = kinds.filter(kind => by.has(kind))
					if (!seen.some(state => state.used[at] && fewer.every(kind => state.sizes.get(kind)! < (rows.get(kind) ?? Number.POSITIVE_INFINITY)))) found.set(at, new Set([...found.get(at) ?? [], ...by]))
				}
			}
			return [...found].map(([at, by]) => {
				const { operation, outcome, noun } = picks[at]!
				const nouns = [...by].sort()
				return { reason: { code: 'fresh_not_exhausted' as const, operation, outcome, noun, nouns }, by: nouns, again: false, steps: [], hopeless: values.everyKey(noun) === undefined }
			})
		},
	}
}
