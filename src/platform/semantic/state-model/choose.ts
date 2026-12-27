import { isOutcomeType, type StoredDecisionTable } from '../decision-table'
import type { ExpressionWorld } from '../expression-world'
import type { StoredOutcome } from '../operation'
import type { Evaluator } from './evaluate'
import { unknownReads, type View } from './moment'
import type { ConditionPart, OperationParts } from './parts'
import { distinctReasons, type Reason } from './reasons'

/**
 * 條件和決策表選到哪些結果（17 §1.4 第 1 點、§1.5〔共識：D555、D570 (3)〕），還沒有看事件。`doubts` 是空的時候是確定選到。
 *
 * 不知道的條件，和沒有答案的決策表，每一種可能各自和其他的合起來，取 `outcomes` 順序最前面的失敗。
 */
export type Chosen = Readonly<{ outcome: StoredOutcome; doubts: readonly Reason[] }>

/** 成功排在每一個失敗後面。 */
const NEVER = Number.POSITIVE_INFINITY

/** 看不出來的一處：可能給的失敗的順序（{@link NEVER} 是沒有給失敗），和原因。 */
type Open = Readonly<{ possible: readonly number[]; gap: boolean; reasons: readonly Reason[] }>

export function chooseOutcomes(world: ExpressionWorld, evaluator: Evaluator, { operation, conditions }: OperationParts, view: View): readonly Chosen[] {
	const { outcomes } = operation
	const order = (id: unknown): number => outcomes.findIndex(outcome => outcome.id === id)
	const failures = outcomes.flatMap(({ kind }, at) => kind === 'failure' ? [at] : [])
	const successes = outcomes.flatMap(({ kind }, at) => kind === 'success' ? [at] : [])
	/** 確定的失敗、表決定的成功。 */
	const failed: number[] = []
	const decided = new Set<number>()
	/** 沒有答案的表可能給的成功。 */
	const maybe = new Set<number>()
	const open: Open[] = []
	/** 一個條件不通過時給的失敗；沒有寫、或指不到的（B 級）是任何一個。 */
	const refuses = ({ outcome }: ConditionPart): readonly number[] => failures.includes(order(outcome)) ? [order(outcome)] : failures

	for (const part of conditions) {
		const at = { operation: operation.id, rule: part.rule }
		if (part.by === 'table') {
			const table = world.decisionTable(part.table)
			const output = (table?.table as StoredDecisionTable | undefined)?.outputs.find(item => isOutcomeType(item.type))?.id
			if (!table || output === undefined) continue
			const answer = evaluator.table(table, view, operation.id)
			const undecided = { code: 'outcome_undecided', ...at, table: table.id } as const
			if (answer.status === 'decided') {
				const found = order(answer.then[output])
				if (found < 0) open.push({ possible: [...failures, NEVER], gap: true, reasons: [undecided] })
				else if (outcomes[found]!.kind === 'failure') failed.push(found)
				else decided.add(found)
				continue
			}
			const listed = answer.rows.map(row => order(row.then[output]))
			// 沒有適用的列，或寫的不是這個操作的結果：看不出它可能給什麼。
			const possible = listed.length === 0 || listed.includes(-1) ? outcomes.map((_, index) => index) : listed
			for (const index of possible) if (outcomes[index]!.kind === 'success') maybe.add(index)
			open.push({ possible: possible.map(index => outcomes[index]!.kind === 'failure' ? index : NEVER), gap: answer.mayGap, reasons: answer.status === 'unknown' ? unknownReads(world, view, part.reads, { ...at, table: table.id }) : [undecided] })
			continue
		}
		const holds = part.by === 'text' ? 'unknown' : evaluator.predicate(part.predicate, view)
		if (holds === true) continue
		const possible = refuses(part)
		if (holds === false && possible.length === 1) failed.push(possible[0]!)
		else open.push({ possible: holds === false ? possible : [...possible, NEVER], gap: false, reasons: part.by === 'text' ? [{ code: 'outcome_undecided', ...at }] : unknownReads(world, view, part.reads, { ...at, predicate: part.predicate }) })
	}

	const first = Math.min(NEVER, ...failed)
	/** 每一處都有一種可能不會更早給失敗。 */
	const reachable = (at: number): boolean => open.every(({ possible }) => possible.some(item => item >= at))
	/** 排在它前面（或就是它）的不確定的地方，和落在缺口裡的表。 */
	const doubts = (at: number): readonly Reason[] => distinctReasons(open.filter(({ possible, gap }) => gap || possible.some(item => item <= at && item !== NEVER)).flatMap(({ reasons }) => reasons))
	const found: Chosen[] = failures
		.filter(at => at <= first && (at === first || open.some(({ possible }) => possible.includes(at))) && reachable(at))
		.map(at => ({ outcome: outcomes[at]!, doubts: doubts(at) }))
	if (first !== NEVER || !reachable(NEVER)) return found
	// 沒有失敗：決策表給出的成功結果；沒有這種表時是唯一的那一個（17 §1.4 第 1 點）。
	const given = new Set([...decided, ...maybe])
	const passed = given.size > 0 ? [...given].sort((left, right) => left - right) : successes
	// 只因為讀到不知道的值才選不出來的，原因是那個值（17 §5.6）。
	const several: readonly Reason[] = decided.size > 1 || (given.size === 0 && passed.length > 1) ? tablesOf(conditions).map(table => ({ code: 'outcome_undecided', operation: operation.id, ...table })) : []
	const reasons = distinctReasons([...open.flatMap(item => item.reasons), ...several])
	return [...found, ...passed.map(at => ({ outcome: outcomes[at]!, doubts: reasons }))]
}

/** 看不出是哪一個成功時的位置：有決策表就是那幾張，沒有就是操作。 */
function tablesOf(conditions: readonly ConditionPart[]): readonly Pick<Reason, 'rule' | 'table'>[] {
	const tables = conditions.flatMap(part => part.by === 'table' ? [{ rule: part.rule, table: part.table }] : [])
	return tables.length > 0 ? tables : [{}]
}
