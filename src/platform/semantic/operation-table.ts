import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic } from '../../domain/validation'
import { DECISION_TABLE_INVALID, isOperationSource, isOutcomeType } from './decision-table'

/**
 * 決策表的操作欄和結果的輸出（建模擴充第 4 步第二部分；11 §7.3「錨在操作上」〔共識：D463、D489〕）：
 *
 * - **操作欄** `{ source: { operation: true } }`：儲存格存操作 ID，值只能是這條 Rule 的 `condition`、`permission` 錨點錨定的操作（D489 (2)）。一張表最多一個
 *   （兩個欄同一個來源，`decision-table.ts`）。
 * - **結果的輸出** `{ type: { outcome: true } }`：值存結果 ID。表錨在好幾個操作上時，每一列的操作欄要只對到一個操作，結果依那個操作解析（D489 (2)）。
 *   一張表最多一個（合成時一條 Rule 對一組輸入給一個結果，設計 §1.4 第 1 點〔推得：D463、D489〕）。
 * - **錨點**：Rule 有結果的輸出時，它的 `condition`、`permission` 錨點不寫 `predicate` 和 `outcome`，由這張表決定結果；沒有時 `outcome` 照舊必填（D489 (1)，
 *   `anchors.ts`）。
 *
 * 這些都只看同一條 Rule 的欄位組合，寫入時拒絕（A 級，D472）。結果是不是那一列的操作的、操作存不存在，要讀操作才知道，是 validate 的 error
 * （`decision-table-check.ts` 的 `decision_table.outcome_missing`，錨點的 `anchor.operation_*`）。
 */

/** 操作欄的顯示名稱（11 §8「欄沒有自己的 `key`，顯示用來源的名稱」：操作欄沒有來源的名稱，用固定的 `operation`；實作細節）。 */
export const OPERATION_COLUMN_DISPLAY = 'operation'

/** 這條 Rule 的 `condition`、`permission` 錨點錨定的操作（格式正確的 ID，依錨點的順序、不重複）：操作欄的值域、結果的輸出解析的範圍。 */
export function decidingOperations(anchors: unknown): readonly string[] {
	const found: string[] = []
	for (const anchor of Array.isArray(anchors) ? anchors : []) {
		if (!isRecord(anchor) || (anchor.kind !== 'condition' && anchor.kind !== 'permission') || !isUuidV7(anchor.operationId)) continue
		if (!found.includes(anchor.operationId)) found.push(anchor.operationId)
	}
	return found
}

/** 表的操作欄的 ID（沒有時是 undefined）。 */
export function operationColumnOf(table: unknown): string | undefined {
	if (!isRecord(table) || !Array.isArray(table.inputs)) return undefined
	const column = table.inputs.find(item => isRecord(item) && isOperationSource(item.source))
	return isRecord(column) && typeof column.id === 'string' ? column.id : undefined
}

/** 表的結果的輸出的 ID（照輸出的順序）。 */
export function outcomeOutputsOf(table: unknown): readonly string[] {
	if (!isRecord(table) || !Array.isArray(table.outputs)) return []
	return table.outputs.flatMap(output => isRecord(output) && isOutcomeType(output.type) && typeof output.id === 'string' ? [output.id] : [])
}

/**
 * Rule 的決策表有結果的輸出（D489 (1)：這時 `condition`、`permission` 錨點不寫 `predicate` 和 `outcome`）。只看輸出的型別，不看 `id`：寫入時表還是
 * key 的寫法（輸出寫 `key`，換成 ID 之前）也要判斷得出來。
 */
export function tableDecidesOutcome(holder: Readonly<Record<string, unknown>>): boolean {
	const table = holder.decisionTable
	return isRecord(table) && Array.isArray(table.outputs) && table.outputs.some(output => isRecord(output) && isOutcomeType(output.type))
}

/**
 * 一列（規則或不可能的組合）適用的操作：操作欄寫了的值（不在 `deciding` 裡的也列，讓呼叫端判斷），沒寫時是 `deciding` 全部。
 */
export function rowOperations(when: unknown, column: string | undefined, deciding: readonly string[]): readonly string[] {
	if (column === undefined || !isRecord(when) || !Object.hasOwn(when, column)) return deciding
	const cell = when[column]
	return [...new Set((Array.isArray(cell) ? cell : [cell]).filter((value): value is string => typeof value === 'string'))]
}

/**
 * 適用 `operation` 的列（規則和不可能的組合）看的欄：只有操作欄寫明是別的操作的列才不算，沒寫、寫法看不懂的都算適用。沒有操作欄、或列的寫法看不懂時分不出來，是 undefined
 * （每一欄都當成有看）。
 */
export function columnsLookedAt(table: unknown, anchors: unknown, operation: string): ReadonlySet<string> | undefined {
	const column = operationColumnOf(table)
	if (column === undefined || !isRecord(table)) return undefined
	const deciding = decidingOperations(anchors)
	const found = new Set<string>([column])
	for (const rows of [table.rules, table.infeasible ?? []]) {
		if (!Array.isArray(rows)) return undefined
		for (const row of rows) {
			if (!isRecord(row) || !isRecord(row.when)) return undefined
			const cell = row.when[column]
			const named = Array.isArray(cell) ? cell : [cell]
			if (named.length > 0 && named.every(value => typeof value === 'string' && deciding.includes(value) && value !== operation)) continue
			for (const key of Object.keys(row.when)) found.add(key)
		}
	}
	return found
}

/**
 * Rule 上決策表的操作欄、結果的輸出和錨點的對照（寫入拒絕，A 級；見檔頭）。`holder` 是 Rule 的內容，`path` 是它的位置。表本身的格式在
 * `decision-table.ts` 檢查，這裡只看格式上像欄、輸出和列的筆。
 */
export function validateOperationTable(holder: Readonly<Record<string, unknown>>, path = ''): readonly Diagnostic[] {
	const table = holder.decisionTable
	if (!isRecord(table)) return []
	const issues: Diagnostic[] = []
	const at = jsonPointer(path, 'decisionTable')
	const add = (where: string, message: string) => issues.push({ code: DECISION_TABLE_INVALID, path: where, message })
	const deciding = decidingOperations(holder.anchors)
	const column = operationColumnOf(table)
	const outcomes = outcomeOutputsOf(table)
	const inputs = Array.isArray(table.inputs) ? table.inputs : []
	const outputs = Array.isArray(table.outputs) ? table.outputs : []
	if (column !== undefined && deciding.length === 0) {
		const index = inputs.findIndex(item => isRecord(item) && item.id === column)
		add(jsonPointer(jsonPointer(jsonPointer(at, 'inputs'), index), 'source'), 'An operation column takes the operations this Rule anchors as condition or permission, and this Rule has no such anchor; add { operationId, kind: "condition" | "permission" } anchors, or remove the column (11 §7.3, D489).')
	}
	if (outcomes.length > 0 && deciding.length === 0) {
		const index = outputs.findIndex(item => isRecord(item) && item.id === outcomes[0])
		add(jsonPointer(jsonPointer(jsonPointer(at, 'outputs'), index), 'type'), 'An output of operation outcomes decides the outcome of the operations this Rule anchors as condition or permission, and this Rule has no such anchor; add { operationId, kind: "condition" | "permission" } anchors (11 §7.3, D489).')
	}
	for (const extra of outcomes.slice(1)) {
		const index = outputs.findIndex(item => isRecord(item) && item.id === extra)
		add(jsonPointer(jsonPointer(jsonPointer(at, 'outputs'), index), 'type'), 'A decision table has at most one output of operation outcomes: a Rule gives one outcome for each input (11 §7.3, §7.4, D463, D489).')
	}
	if (deciding.length === 0) return issues
	// 操作欄的值只能是錨定的操作（D489 (2)）；有結果的輸出、錨在好幾個操作上時，每一列只對到一個操作。
	const rows = (field: 'rules' | 'infeasible') => (Array.isArray(table[field]) ? table[field] : []).entries()
	for (const field of ['rules', 'infeasible'] as const) {
		for (const [index, row] of rows(field)) {
			if (!isRecord(row)) continue
			const rowAt = jsonPointer(jsonPointer(at, field), index)
			const when = row.when
			if (column !== undefined && isRecord(when) && Object.hasOwn(when, column)) {
				const cell = when[column]
				for (const [position, value] of (Array.isArray(cell) ? cell : [cell]).entries()) {
					if (typeof value !== 'string' || !isUuidV7(value) || deciding.includes(value)) continue
					add(Array.isArray(cell) ? jsonPointer(jsonPointer(jsonPointer(rowAt, 'when'), column), position) : jsonPointer(jsonPointer(rowAt, 'when'), column), `${value} is not an operation this Rule anchors as condition or permission (${deciding.join(', ')}); an operation column takes only those (11 §7.3, D489).`)
				}
			}
			if (field !== 'rules' || outcomes.length === 0 || deciding.length < 2) continue
			const applies = rowOperations(when, column, deciding)
			if (applies.length !== 1) add(column !== undefined && isRecord(when) && Object.hasOwn(when, column) ? jsonPointer(jsonPointer(rowAt, 'when'), column) : jsonPointer(rowAt, 'when'), `This Rule anchors ${deciding.length} operations, so each rule of a table with an output of operation outcomes names exactly one of them in the operation column ({ operation: true }); the outcome is one of that operation's (11 §7.3, D489).${column === undefined ? ' Add the operation column.' : ''}`)
		}
	}
	return issues
}
