import { canonicalExpressionDecimal } from 'bedrock/expression'

import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { isDecimalString } from './decision-table'
import { checksConsistency, checksMissingValues, type CheckScope } from './grades'
import { memberPathProblem } from './lifecycle'
import { MAX_RECORD_DEPTH } from './noun-type'
import { whenRefs } from './operation-under-test'

/**
 * Scenario 的例子表（W-03f；11 §2「例子表」〔共識：D312、D318、D321、D333、D354、D356〕〔推得：D250、D318、D343、D354、D356、D358、D359〕）。
 * 檔案是內部格式（D54），欄位名稱是實作的細節：
 *
 * ```text
 * examples: {
 *   inputs:  [{ id, source: { noun } | { lifecycleId, member? } }],
 *   expects: [{ id, source: { formula } | { predicate } | { output } | { noun } | { outcome: true } | { after: <名詞 ID> } }],
 *   rows:    [{ id, title?, source: requirement | derived, values: { <輸入欄 ID>: <值> }, expect: { <預期欄 ID>: <值> } }]
 * }
 * ```
 *
 * - **受測的操作的結果和 after**（建模擴充第 5 步；11 §2「受測的操作和結果」〔共識：D464、D490〕，`operation-under-test.ts`）：預期欄 `{ outcome: true }` 是受測的
 *   操作預期回的結果（存結果 ID），`{ after: <名詞 ID> }` 是預期操作後那個名詞的值（照名詞的型別寫，list 是 record 的陣列）。受測的操作是 `when` 步驟的 `ref`
 *   片段指到的操作；寫了這兩種欄、`when` 卻沒有任何 ref 片段是寫入時拒絕（A 級：同一個資源看得出來沒有受測的操作）。ref 指到的不是操作、或指到兩個以上的操作，
 *   要看 Workspace，是 validate 的 B 級（片段的種類寫入時不檢查，D110、D490 (1)）。after 欄和輸入欄可以是同一個名詞（操作前和操作後），不算欄重複。
 *
 * - **欄**：輸入欄指向名詞，或 Lifecycle 的 member（狀態欄，根是 FSM 時省略 `member`，D354）；預期欄指向公式、Predicate、決策表的輸出，或由定義算出的
 *   名詞（`definedBy`，D468：實際值照它的定義算，和預期值比對；沒有 `definedBy` 的名詞當預期欄、有 `definedBy` 的名詞當輸入欄是 validate 的 B 級）。欄是帶
 *   ID 的元素，列以欄 ID 為 key（實作細節）。欄 ID 的唯一範圍是這個 Scenario（11 §2〔推得：D57、D352、D356〕）。
 * - **列**：`{ id, title?, source, values, expect }`。`source` 必填、沒有預設值（D356）。`values` 每個輸入欄都要有值，`expect` 可以只寫一部分
 *   預期欄。列 ID 的唯一範圍是整個 Workspace（20 §7，D356），跨檔案的重複由 validate 報。
 * - **值的寫法**（照 `bedrock/expression` 的輸入，存 ID）：boolean 是 `true`、`false`；數值是十進位字串，單位和幣別照欄的型別（D359），寫入時
 *   轉成正規形式（D369）；enum 存 enum 值的 ID（D358）；list 是 record 的陣列，以欄位 ID 為 key；狀態欄存狀態 ID（D354）；也可以寫
 *   `{ fixture: <範例資料 ID> }`（D333）。預期欄的值照公式的型別寫：純量、集合、`record`（D498 (3)）或清單公式的 list；Predicate、決策表的輸出是純量。
 * - **時間、文字和集合**（D465–D467；照上面的規則推，RFC 沒有逐項寫）：duration、instant 寫 ISO 8601 的字串，text 寫字串，照寫的存；集合存 enum
 *   值 ID 的陣列（輸入欄和預期欄都可以）。寫入時不知道欄的型別，所以任何字串都收，型別由 validate 檢查（B 級，D472）；十進位字串的正規化只套用在
 *   型別是數值或不知道型別的欄（{@link normalizeExamples} 的 `types`），text 欄的 `"1.50"` 照寫的存。
 * - **沒給**（D498 (1)）：可以不給的名詞或公式（`optional`）沒有值時，那一格寫 `null`（輸入欄和預期欄都是）；省略照舊是漏寫（B 級）。list 的一筆裡 `optional` 的欄位沒有值時
 *   不寫那個欄位，寫 `null` 是寫錯。欄的型別不能不給時由 validate 報（B 級）。
 * - **值的佔位**（11 §2〔推得：D250、D328〕）：步驟片段 `{ value: <欄 ID> }`，匯出時換成那一列的值（`gherkin.ts`）。
 *
 * **寫入時拒絕**（11 §2〔推得：D250、D318、D354、D356〕，{@link validateExamplesField}、{@link validateStepValues}）：欄重複（同一個來源）；欄的來源
 * 種類不對（輸入欄寫了公式、預期欄寫了名詞）；`rows` 是空的；列缺少某個輸入欄的值；`values` 或 `expect` 有不是欄的 key；`source` 缺少或不是兩種之一；
 * 元素 ID 重複或格式不對；有 `title` 的列重複；同一個 Scenario 既有某份 Lifecycle 的 `eventPath`，又有那份 Lifecycle 的狀態欄；欄最多 64 個、
 * 列最多 200 列（實作的上限）。值的佔位：Scenario 沒有例子表、欄 ID 不是這個例子表的欄、指向預期欄但有列沒寫那個預期。
 *
 * 牽涉其他資源的錯誤（欄的來源不存在或種類不對、值的型別和範圍、範例資料、Lifecycle 的元素）是 validate 的 error（`examples-check.ts`，D110、
 * D314、D318、D333）。
 */

export const EXAMPLES_FIELD = 'examples'

/** 寫入時拒絕的診斷碼（設計第三版 §3.9）。 */
export const EXAMPLES_INVALID = 'semantic.examples_invalid'
export const EXAMPLES_TOO_LARGE = 'semantic.examples_too_large'
export const STEP_VALUE_INVALID = 'semantic.step_value_invalid'

/** 上限（11 §2：欄最多 64 個、列最多 200 列，實作的上限）。 */
export const EXAMPLES_MAX_COLUMNS = 64
export const EXAMPLES_MAX_ROWS = 200
/** list 的值最多幾筆（實作的上限，和名詞 list 的 `maxItems` 無關：讓一份 Scenario 的大小有界）。 */
export const EXAMPLES_MAX_LIST_ITEMS = 1_000

/** 列的來源（D356）。 */
export const EXAMPLE_ROW_SOURCES = Object.freeze(['requirement', 'derived'] as const)
export type ExampleRowSource = typeof EXAMPLE_ROW_SOURCES[number]

export type StoredInputSource = Readonly<{ noun: string }> | Readonly<{ lifecycleId: string; member?: readonly string[] }>
export type StoredExpectSource = Readonly<{ formula: string }> | Readonly<{ predicate: string }> | Readonly<{ output: string }> | Readonly<{ noun: string }> | Readonly<{ outcome: true }> | Readonly<{ after: string }>
export type StoredExampleColumn<Source = StoredInputSource | StoredExpectSource> = Readonly<{ id: string; source: Source }>
export type StoredAtom = boolean | string
/** 集合的值（D466）：enum 值 ID 的陣列。 */
export type StoredSetValue = readonly string[]
export type StoredListItem = Readonly<Record<string, StoredAtom | StoredSetValue>>
/** null 是沒給（D498 (1)）。 */
export type StoredInputValue = null | StoredAtom | StoredSetValue | readonly StoredListItem[] | Readonly<{ fixture: string }>
/** 預期欄的值：純量、集合、`record`，或 after 欄和清單公式的 list（record 的陣列，D464、11 §2）。 */
export type StoredExpectValue = null | StoredAtom | StoredSetValue | readonly StoredListItem[]
export type StoredExampleRow = Readonly<{ id: string; title?: string; source: ExampleRowSource; values: Readonly<Record<string, StoredInputValue>>; expect: Readonly<Record<string, StoredExpectValue>> }>
export type StoredExamples = Readonly<{ inputs: readonly StoredExampleColumn<StoredInputSource>[]; expects: readonly StoredExampleColumn<StoredExpectSource>[]; rows: readonly StoredExampleRow[] }>

export type ExampleColumnKind = 'noun' | 'lifecycle' | 'formula' | 'predicate' | 'output' | 'outcome' | 'after'

export function exampleColumnKind(source: StoredInputSource | StoredExpectSource): ExampleColumnKind {
	if (Object.hasOwn(source, 'lifecycleId')) return 'lifecycle'
	for (const kind of ['noun', 'formula', 'predicate', 'output', 'outcome', 'after'] as const) if (Object.hasOwn(source, kind)) return kind
	return 'noun'
}

/** 欄的來源指向的 ID（Lifecycle 欄是 `lifecycleId`，after 欄是名詞；結果欄沒有目標，是空字串：它讀的是受測的操作）。 */
export function exampleColumnTarget(source: StoredInputSource | StoredExpectSource): string {
	const record = source as Readonly<Record<string, unknown>>
	if (Object.hasOwn(record, 'outcome')) return ''
	return String(record.lifecycleId ?? record.noun ?? record.formula ?? record.predicate ?? record.output ?? record.after)
}

/** 判斷「欄重複」用的字串（同一個來源）。 */
export function exampleColumnIdentity(source: StoredInputSource | StoredExpectSource): string {
	const kind = exampleColumnKind(source)
	if (kind !== 'lifecycle') return `${kind}:${exampleColumnTarget(source)}`
	const member = (source as Readonly<{ member?: readonly string[] }>).member
	return `lifecycle:${exampleColumnTarget(source)}:${member?.join('.') ?? ''}`
}

const EXAMPLES_FIELDS = ['inputs', 'expects', 'rows']
const ROW_FIELDS = ['id', 'title', 'source', 'values', 'expect']
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/u

type Add = (path: string, message: string, code?: string) => void

/**
 * 檢查 Scenario 的 `examples`（選填；沒有這個欄位時通過）。只看這個 Scenario（`eventPath` 和例子表在同一個資源裡），不讀其他資源（11 §2）。
 * `scope` 是 `'storage'` 時只檢查 A 級：欄的來源種類不對、列缺少輸入欄的值是 B 級，不列（11 §2 例子表的寫入拒絕清單，2026-12-18 D472 修訂；
 * `grades.ts`）。
 */
export function validateExamplesField(holder: Readonly<Record<string, unknown>>, scope: CheckScope = 'all'): readonly Diagnostic[] {
	if (!Object.hasOwn(holder, EXAMPLES_FIELD)) return []
	const issues: Diagnostic[] = []
	const add: Add = (path, message, code = EXAMPLES_INVALID) => issues.push({ code, path, message })
	const missingValue: Add = checksMissingValues(scope) ? add : () => {}
	const at = `/${EXAMPLES_FIELD}`
	const value = holder[EXAMPLES_FIELD]
	if (!isRecord(value)) {
		add(at, 'examples is an object { inputs, expects, rows } (11 §2).')
		return issues
	}
	for (const field of Object.keys(value)) if (!EXAMPLES_FIELDS.includes(field)) add(jsonPointer(at, field), `${field} is not a field of an examples table; it has inputs, expects and rows (11 §2).`)
	const ids = new Map<string, string>()
	const claim = (id: unknown, path: string) => {
		if (!isUuidV7(id)) {
			add(path, `${JSON.stringify(id)} is not an element ID: the tool assigns a lowercase UUIDv7 (D57); write_semantic_nodes assigns it when id is left out.`)
			return
		}
		const first = ids.get(id)
		if (first !== undefined) add(path, `${id} is also the ID of the element at ${first}; element IDs are unique (11 §2).`)
		else ids.set(id, path)
	}
	const sources = new Map<string, string>()
	const inputColumns = new Map<string, 'noun' | 'lifecycle'>()
	const expectColumns = new Set<string>()
	/** after 欄（D464）：值照名詞的型別寫，list 名詞是 record 的陣列。 */
	const afterColumns = new Set<string>()
	/** 讀受測的操作的欄（結果欄、after 欄）的位置：`when` 沒有任何 ref 片段時寫入拒絕（D464、D490）。 */
	const operationColumns: string[] = []
	const stateLifecycles = new Set<string>()
	const columns = (field: 'inputs' | 'expects') => {
		const list = value[field]
		const listAt = jsonPointer(at, field)
		if (list === undefined) {
			add(listAt, `${field} is required: a list of columns, each { id, source } (11 §2).`)
			return
		}
		if (!Array.isArray(list)) {
			add(listAt, `${field} is a list of columns, each { id, source } (11 §2).`)
			return
		}
		for (const [index, column] of list.entries()) {
			const path = jsonPointer(listAt, index)
			if (!isRecord(column)) {
				add(path, 'A column is { id, source } (11 §2).')
				continue
			}
			for (const key of Object.keys(column)) if (key !== 'id' && key !== 'source') add(jsonPointer(path, key), `${key} is not a field of a column; it has id and source (11 §2).`)
			claim(column.id, jsonPointer(path, 'id'))
			const source = field === 'inputs' ? inputSource(column.source, jsonPointer(path, 'source'), add, scope) : expectSource(column.source, jsonPointer(path, 'source'), add, scope)
			if (!source) continue
			const identity = exampleColumnIdentity(source)
			const first = sources.get(identity)
			if (first !== undefined) add(jsonPointer(path, 'source'), `The column at ${first} already reads the same source; an examples table reads each source in one column (11 §2).`)
			else sources.set(identity, path)
			if (!isUuidV7(column.id)) continue
			const kind = exampleColumnKind(source)
			if (kind === 'outcome' || kind === 'after') operationColumns.push(jsonPointer(path, 'source'))
			if (field === 'inputs') inputColumns.set(column.id, kind === 'lifecycle' ? 'lifecycle' : 'noun')
			else expectColumns.add(column.id)
			if (kind === 'after') afterColumns.add(column.id)
			if (kind === 'lifecycle') stateLifecycles.add(exampleColumnTarget(source))
		}
	}
	columns('inputs')
	columns('expects')
	const columnCount = (Array.isArray(value.inputs) ? value.inputs.length : 0) + (Array.isArray(value.expects) ? value.expects.length : 0)
	if (columnCount > EXAMPLES_MAX_COLUMNS) add(at, `The examples table has ${columnCount} columns; an examples table has at most ${EXAMPLES_MAX_COLUMNS} (11 §2). Split the Scenario.`, EXAMPLES_TOO_LARGE)

	// 結果欄、after 欄讀受測的操作（D464、D490 (1)）：`when` 一個 ref 片段都沒有時，同一個資源就看得出沒有受測的操作。
	if (operationColumns.length > 0 && whenRefs(holder).length === 0)
		for (const path of operationColumns) add(path, 'This column reads the operation under test, and the Scenario\'s when names none: write the operation in a when step as {{ref:<operation key>}} (11 §2, D464, D490).')

	// 同一份 Lifecycle 在一個 Scenario 裡只能用 `eventPath` 或狀態欄其中一種（D354）。
	const eventPath = holder.eventPath
	if (isRecord(eventPath) && typeof eventPath.lifecycleId === 'string' && stateLifecycles.has(eventPath.lifecycleId))
		add(jsonPointer(at, 'inputs'), `The Scenario has an eventPath on the Lifecycle ${eventPath.lifecycleId} and also a state column of that Lifecycle; a Scenario uses one or the other for a Lifecycle: rows with different positions go in different Scenarios (D354).`)

	const rowsAt = jsonPointer(at, 'rows')
	const rows = value.rows
	if (rows === undefined) add(rowsAt, 'rows is required: at least one row (11 §2).')
	else if (!Array.isArray(rows)) add(rowsAt, 'rows is a list of rows, each { id, title?, source, values, expect } (11 §2).')
	else {
		if (rows.length === 0) add(rowsAt, 'An examples table has at least one row; leave examples out instead (11 §2).')
		if (rows.length > EXAMPLES_MAX_ROWS) add(rowsAt, `The examples table has ${rows.length} rows; an examples table has at most ${EXAMPLES_MAX_ROWS} (11 §2). Split the Scenario.`, EXAMPLES_TOO_LARGE)
		const titles = new Map<string, string>()
		for (const [index, row] of rows.entries()) {
			const path = jsonPointer(rowsAt, index)
			if (!isRecord(row)) {
				add(path, 'A row is { id, title?, source, values, expect } (11 §2).')
				continue
			}
			for (const key of Object.keys(row)) if (!ROW_FIELDS.includes(key)) add(jsonPointer(path, key), `${key} is not a field of a row; it has id, title, source, values and expect (11 §2).`)
			claim(row.id, jsonPointer(path, 'id'))
			if (Object.hasOwn(row, 'title')) {
				if (typeof row.title !== 'string' || row.title.trim() === '' || LINE_BREAK.test(row.title)) add(jsonPointer(path, 'title'), 'title is one line of text that is not empty; leave it out when there is none (11 §2).')
				else {
					const first = titles.get(row.title)
					if (first !== undefined) add(jsonPointer(path, 'title'), `The row at ${first} has the same title; rows with a title are unique by title in a Scenario, because a rewrite without ids keeps a row's ID by its title (D356).`)
					else titles.set(row.title, path)
				}
			}
			if (row.source === undefined) add(jsonPointer(path, 'source'), 'source is required and has no default: requirement (the expected values are written from the requirements) or derived (they were computed, or derived from other specs) (D356).')
			else if (!(EXAMPLE_ROW_SOURCES as readonly unknown[]).includes(row.source)) add(jsonPointer(path, 'source'), `source is requirement or derived (D356); ${JSON.stringify(row.source)} is neither.`)
			const valuesAt = jsonPointer(path, 'values')
			if (!isRecord(row.values)) add(valuesAt, 'values maps every input column ID to its value (11 §2).')
			else {
				for (const [column, entry] of Object.entries(row.values)) {
					const entryAt = jsonPointer(valuesAt, column)
					const kind = inputColumns.get(column)
					if (kind === undefined) add(entryAt, `${column} is not an input column of this examples table (11 §2).`)
					else inputValueShape(entry, entryAt, kind, add)
				}
				// 列缺少輸入欄的值：B 級，不擋寫入、擋 merge（11 §2，D453 (3)、D472）。
				for (const column of inputColumns.keys()) if (!Object.hasOwn(row.values, column)) missingValue(jsonPointer(valuesAt, column), `The row has no value for the input column ${column}; every row gives a value for every input column (11 §2).`)
			}
			const expectAt = jsonPointer(path, 'expect')
			if (!isRecord(row.expect)) add(expectAt, 'expect maps expected column IDs to values; it may name only some of them, and is {} when it names none (11 §2).')
			else {
				for (const [column, entry] of Object.entries(row.expect)) {
					const entryAt = jsonPointer(expectAt, column)
					if (!expectColumns.has(column)) add(entryAt, `${column} is not an expected column of this examples table (11 §2).`)
					else if (afterColumns.has(column)) {
						// after 欄的值照名詞的型別寫（D464）：純量、集合、`record` 或 list；範例資料是輸入，不是預期值。
						if (isRecord(entry) && Object.hasOwn(entry, 'fixture')) add(entryAt, 'An after value is the noun\'s value after the operation: write true or false, a string, a set as a list of its values (enum value IDs, text, integers or identities), a record or a list of items; example data ({ fixture }) is for input values (11 §2, D464).')
						else inputValueShape(entry, entryAt, 'noun', add)
					}
					else if (isRecord(entry)) fieldsShape(entry, entryAt, 'A record', add)
					// 清單公式的值（11 §2「清單公式」）：每一筆是以欄位 ID 為 key 的物件。
					else if (Array.isArray(entry) && entry.some(isRecord)) inputValueShape(entry, entryAt, 'noun', add)
					else if (entry !== null && !atomShape(entry) && !setShape(entry)) add(entryAt, `${JSON.stringify(entry)} is not an expected value: write true or false, a string (a decimal string, an enum value ID, an ISO 8601 duration or instant, or text), a set as a list of its values (enum value IDs, text, integers or identities), a record keyed by field ID, a list of items keyed by field ID, or null when an optional formula has no value (11 §2).`)
				}
			}
		}
	}
	return issues
}

/**
 * 輸入欄的來源：`{ noun: <名詞 ID> }` 或 `{ lifecycleId, member? }`。寫了預期欄的來源（公式、Predicate、輸出）是種類不對，B 級（D472）：`'storage'`
 * 時照預期欄來源的形狀檢查、照樣存。
 */
function inputSource(value: unknown, path: string, add: Add, scope: CheckScope): StoredInputSource | StoredExpectSource | undefined {
	if (!isRecord(value)) {
		add(path, 'An input column\'s source is { noun } or { lifecycleId, member? } (11 §2).')
		return undefined
	}
	if (Object.hasOwn(value, 'lifecycleId')) {
		let ok = true
		for (const key of Object.keys(value)) {
			if (key !== 'lifecycleId' && key !== 'member') {
				add(jsonPointer(path, key), `${key} is not a field of a Lifecycle column's source; it has lifecycleId and member (D354).`)
				ok = false
			}
		}
		if (!isUuidV7(value.lifecycleId)) {
			add(jsonPointer(path, 'lifecycleId'), 'lifecycleId is the Lifecycle\'s lowercase UUIDv7 internal ID (D57).')
			ok = false
		}
		const problem = Object.hasOwn(value, 'member') ? memberPathProblem(value.member) : undefined
		if (problem !== undefined) {
			add(jsonPointer(path, 'member'), `${problem} Leave member out for a Lifecycle whose root is an FSM (D354).`)
			ok = false
		}
		return ok ? value as StoredInputSource : undefined
	}
	if (['formula', 'predicate', 'output', 'outcome', 'after'].some(kind => Object.hasOwn(value, kind))) {
		if (checksConsistency(scope) || Object.hasOwn(value, 'noun')) {
			add(path, 'An input column reads a noun or a Lifecycle member\'s state; formulas, predicates, decision table outputs, the outcome and after values are expected columns (expects) (11 §2, D464).')
			return undefined
		}
		return expectSource(value, path, add, 'all')
	}
	if (!Object.hasOwn(value, 'noun') || Object.keys(value).length !== 1) {
		add(path, 'An input column\'s source is exactly { noun } or { lifecycleId, member? } (11 §2).')
		return undefined
	}
	if (!isUuidV7(value.noun)) {
		add(jsonPointer(path, 'noun'), 'noun is stored as the noun\'s internal ID (a lowercase UUIDv7) (D324); write names only through write_semantic_nodes, which turns them into IDs.')
		return undefined
	}
	return value as StoredInputSource
}

/**
 * 預期欄的來源：`{ formula }`、`{ predicate }`、`{ output }`（決策表的輸出 ID）或 `{ noun }`（由定義算出的名詞，D468；名詞有沒有 `definedBy` 由 validate 看）。
 * 寫了 Lifecycle 的來源是種類不對，B 級（D472）：`'storage'` 時照輸入欄來源的形狀檢查、照樣存。
 */
function expectSource(value: unknown, path: string, add: Add, scope: CheckScope): StoredExpectSource | StoredInputSource | undefined {
	if (!isRecord(value)) {
		add(path, 'An expected column\'s source is { formula }, { predicate }, { output }, { noun }, { outcome: true } or { after } (11 §2, D464, D468).')
		return undefined
	}
	// 受測的操作的結果和操作後的值（D464、D490）。
	if (Object.hasOwn(value, 'outcome') || Object.hasOwn(value, 'after')) {
		if (Object.keys(value).length !== 1) {
			add(path, 'An expected column\'s source is exactly one of { formula }, { predicate }, { output }, { noun }, { outcome: true } or { after } (11 §2, D464, D468).')
			return undefined
		}
		if (Object.hasOwn(value, 'outcome')) {
			if (value.outcome !== true) {
				add(jsonPointer(path, 'outcome'), 'outcome is true: the column is the outcome of the operation under test, named in a when step (D464, D490).')
				return undefined
			}
			return value as StoredExpectSource
		}
		if (!isUuidV7(value.after)) {
			add(jsonPointer(path, 'after'), 'after is stored as the noun\'s internal ID (a lowercase UUIDv7) (D324); write names only through write_semantic_nodes, which turns them into IDs.')
			return undefined
		}
		return value as StoredExpectSource
	}
	if (Object.hasOwn(value, 'lifecycleId')) {
		if (checksConsistency(scope) || ['formula', 'predicate', 'output', 'noun', 'outcome', 'after'].some(kind => Object.hasOwn(value, kind))) {
			add(path, 'An expected column reads a formula, a predicate, a decision table output or a noun computed by its definedBy; Lifecycle members are input columns (inputs) (11 §2, D468).')
			return undefined
		}
		return inputSource(value, path, add, 'all')
	}
	const kinds = ['formula', 'predicate', 'output', 'noun'].filter(kind => Object.hasOwn(value, kind))
	if (kinds.length !== 1 || Object.keys(value).length !== 1) {
		add(path, 'An expected column\'s source is exactly one of { formula }, { predicate }, { output } or { noun } (11 §2, D468).')
		return undefined
	}
	if (!isUuidV7(value[kinds[0]!])) {
		add(jsonPointer(path, kinds[0]!), `${kinds[0]} is stored as the internal ID (a lowercase UUIDv7) of its target (D324); write names only through write_semantic_nodes, which turns them into IDs.`)
		return undefined
	}
	return value as StoredExpectSource
}

/**
 * 一個單一的值的寫法：boolean 或字串（十進位字串、元素 ID、ISO 8601 的時間、text）。字串合不合欄的型別要看名詞，是 validate 的事（D472 B 級）。
 */
function atomShape(value: unknown): boolean {
	return typeof value === 'boolean' || typeof value === 'string'
}

/** 集合的值的寫法：字串的陣列（可以是空的）。每一項是 enum 值的 ID（D466）、文字、整數或識別值（補格式組 2d），合不合欄的型別和純量的字串一樣由 validate 檢查。 */
function setShape(value: unknown): boolean {
	return Array.isArray(value) && value.every(item => typeof item === 'string')
}

/** list 的一筆或 `record`（D498 (3)）的寫法：以欄位 ID 為 key；值是單一的值、集合、裡面的一筆 `record`，或裡面的清單（D508）。 */
function fieldsShape(item: Readonly<Record<string, unknown>>, itemAt: string, owner: 'A list item' | 'A record', add: Add, depth = 1): void {
	if (depth > MAX_RECORD_DEPTH + 1) return add(itemAt, `Records and the lists inside them are nested more than ${MAX_RECORD_DEPTH} deep.`)
	for (const [field, entry] of Object.entries(item)) {
		if (!isUuidV7(field)) add(jsonPointer(itemAt, field), `${field} is not a field ID: ${owner === 'A record' ? 'records are' : 'list items are'} keyed by the noun's field IDs (D358); write_semantic_nodes also takes field keys.`)
		else if (entry === null) add(jsonPointer(itemAt, field), `null is not a field value: leave the field out of the ${owner === 'A record' ? 'record' : 'item'} when an optional field has no value (11 §2, D498).`)
		else if (isRecord(entry)) fieldsShape(entry, jsonPointer(itemAt, field), 'A record', add, depth + 1)
		else if (Array.isArray(entry) && entry.some(isRecord)) {
			const listAt = jsonPointer(itemAt, field)
			if (entry.length > EXAMPLES_MAX_LIST_ITEMS) add(listAt, `A list value has at most ${EXAMPLES_MAX_LIST_ITEMS} items.`, EXAMPLES_TOO_LARGE)
			for (const [index, inner] of entry.entries()) {
				if (isRecord(inner)) fieldsShape(inner, jsonPointer(listAt, index), 'A list item', add, depth + 1)
				else add(jsonPointer(listAt, index), 'A list item is an object keyed by field ID (D358).')
			}
		}
		else if (!atomShape(entry) && !setShape(entry)) add(jsonPointer(itemAt, field), `${JSON.stringify(entry)} is not a field value: write true or false, a string (a decimal string, an enum value ID, an ISO 8601 duration or instant, or text), a set as a list of its values (enum value IDs, text, integers or identities), a record keyed by field ID, or a list of items keyed by field ID.`)
	}
}

/** 輸入值的寫法（不看型別，型別要看名詞，是 validate 的事）：狀態欄只能寫狀態 ID。 */
function inputValueShape(value: unknown, at: string, kind: 'noun' | 'lifecycle', add: Add): void {
	if (kind === 'lifecycle') {
		if (!isUuidV7(value)) add(at, `${JSON.stringify(value)} is not a state ID: a state column names the state by its element ID (D354); write_semantic_nodes also takes the state key and stores the ID.`)
		return
	}
	// 沒給（D498 (1)）：欄的型別能不能不給由 validate 檢查。
	if (value === null || atomShape(value)) return
	if (isRecord(value)) {
		if (!Object.hasOwn(value, 'fixture')) fieldsShape(value, at, 'A record', add)
		else if (Object.keys(value).length !== 1) add(at, 'A value written as an object is { fixture: <example data ID> } (D333), or a record keyed by field ID (D358, D498).')
		else if (!isUuidV7(value.fixture)) add(jsonPointer(at, 'fixture'), 'fixture is the example data\'s lowercase UUIDv7 internal ID (D57, D333).')
		return
	}
	if (Array.isArray(value)) {
		if (value.length > EXAMPLES_MAX_LIST_ITEMS) add(at, `A list value has at most ${EXAMPLES_MAX_LIST_ITEMS} items.`, EXAMPLES_TOO_LARGE)
		// 集合：字串的陣列；list：record 的陣列。
		if (setShape(value)) return
		for (const [index, item] of value.entries()) {
			const itemAt = jsonPointer(at, index)
			if (!isRecord(item)) {
				add(itemAt, 'A list item is an object keyed by field ID (D358).')
				continue
			}
			fieldsShape(item, itemAt, 'A list item', add)
		}
		return
	}
	add(at, `${JSON.stringify(value)} is not a value: write true or false, a string (a decimal string, an enum value ID, an ISO 8601 duration or instant, or text), a set as a list of its values (enum value IDs, text, integers or identities), a record or a list of items keyed by field ID, { fixture: <example data ID> }, or null when an optional noun is not given (11 §2).`)
}

/**
 * 步驟的值佔位（11 §2「值的佔位」〔推得：D250、D328〕）：`{ value: <欄 ID> }` 只能指向這個 Scenario 例子表的欄；指向預期欄時每一列都要寫那個預期
 * （匯出會缺值）。片段本身的形狀（一個欄位、值是 UUIDv7）在 `fragments.ts`。有列沒寫預期欄的值是 B 級（2026-12-18 D472 修訂）：`'storage'` 不列。
 */
export function validateStepValues(holder: Readonly<Record<string, unknown>>, sections: readonly string[], scope: CheckScope = 'all'): readonly Diagnostic[] {
	const issues: Diagnostic[] = []
	const examples = isRecord(holder[EXAMPLES_FIELD]) ? holder[EXAMPLES_FIELD] : undefined
	const columnIds = (field: string) => new Set(Array.isArray(examples?.[field]) ? (examples[field] as unknown[]).flatMap(column => isRecord(column) && typeof column.id === 'string' ? [column.id] : []) : [])
	const inputs = columnIds('inputs')
	const expects = columnIds('expects')
	const rows = Array.isArray(examples?.rows) ? (examples.rows as unknown[]).filter(isRecord) : []
	for (const section of sections) {
		const steps = holder[section]
		if (!Array.isArray(steps)) continue
		for (const [index, step] of steps.entries()) {
			if (!isRecord(step) || !Array.isArray(step.text)) continue
			for (const [at, fragment] of step.text.entries()) {
				if (!isRecord(fragment) || Object.keys(fragment).length !== 1 || !isUuidV7(fragment.value)) continue
				const path = `/${section}/${index}/text/${at}/value`
				const column = fragment.value
				if (!examples) issues.push({ code: STEP_VALUE_INVALID, path, message: 'A value placeholder is filled from a row of the Scenario\'s examples table, and this Scenario has none; write the value itself, or add an examples table (11 §2).' })
				else if (expects.has(column)) {
					if (!checksMissingValues(scope)) continue
					const missing = rows.filter(row => !isRecord(row.expect) || !Object.hasOwn(row.expect, column)).map(row => String(row.id))
					if (missing.length > 0) issues.push({ code: STEP_VALUE_INVALID, path, message: `This placeholder shows the expected column ${column}, but ${missing.length} row(s) do not give that expected value (${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''}), so the export would miss it; give it in every row, or write the step without the placeholder (11 §2).` })
				}
				else if (!inputs.has(column)) issues.push({ code: STEP_VALUE_INVALID, path, message: `${column} is not a column of this Scenario's examples table; a value placeholder names one of its columns, never a formula that is not in the table: an exported value becomes an expectation of product tests, and expectations come from the requirements (11 §2, D328).` })
			}
		}
	}
	return issues
}

// ---- 讀取已經通過檢查的例子表 ----

/** 已經通過 {@link validateExamplesField} 的例子表；沒有寫或不合法時是 `undefined`。 */
export function examplesOf(holder: Readonly<Record<string, unknown>>): StoredExamples | undefined {
	if (!Object.hasOwn(holder, EXAMPLES_FIELD) || validateExamplesField(holder).length > 0) return undefined
	return holder[EXAMPLES_FIELD] as unknown as StoredExamples
}

/** 例子表裡帶 ID 的元素（格式正確的）：欄和列，位置相對於 Scenario。 */
export type ExamplesElement = Readonly<{ id: string; kind: 'exampleColumn' | 'exampleRow'; path: string }>

export function examplesElements(value: unknown): readonly ExamplesElement[] {
	if (!isRecord(value)) return []
	const found: ExamplesElement[] = []
	for (const field of ['inputs', 'expects', 'rows'] as const) {
		const list = value[field]
		if (!Array.isArray(list)) continue
		for (const [index, item] of list.entries()) if (isRecord(item) && isUuidV7(item.id)) found.push({ id: item.id, kind: field === 'rows' ? 'exampleRow' : 'exampleColumn', path: `/${EXAMPLES_FIELD}/${field}/${index}` })
	}
	return found
}

/**
 * 例子表指向其他資源的引用（衍生索引用），位置相對於 Scenario。列的值裡的 enum 值和 list 的欄位也是（21 §2「例子列的值 → enum 值、名詞的欄位」，兩層，參照方是
 * 那一列）：只改 enum 值或欄位時受影響的是用到它的列（D357）。狀態欄的狀態由 Lifecycle 的引用涵蓋。
 */
export type ExamplesReference = Readonly<{ path: string; kind: Exclude<ExampleColumnKind, 'outcome'> | 'fixture' | 'enumValue' | 'field' | 'outcomeValue'; target: string }>

export function examplesReferences(value: unknown): readonly ExamplesReference[] {
	if (!isRecord(value)) return []
	const found: ExamplesReference[] = []
	for (const field of ['inputs', 'expects'] as const) {
		const list = value[field]
		if (!Array.isArray(list)) continue
		for (const [index, column] of list.entries()) {
			const source = isRecord(column) && isRecord(column.source) ? column.source : undefined
			if (!source) continue
			for (const kind of ['noun', 'formula', 'predicate', 'output', 'lifecycleId', 'after'] as const) {
				if (isUuidV7(source[kind])) found.push({ path: `/${EXAMPLES_FIELD}/${field}/${index}/source/${kind}`, kind: kind === 'lifecycleId' ? 'lifecycle' : kind, target: source[kind] })
			}
		}
	}
	const stateColumns = new Set(Array.isArray(value.inputs) ? value.inputs.flatMap(column => isRecord(column) && isRecord(column.source) && Object.hasOwn(column.source, 'lifecycleId') && typeof column.id === 'string' ? [column.id] : []) : [])
	// 結果欄的值是受測的操作的結果（D464）：列 → 結果（內嵌元素），不是 enum 值。
	const outcomeColumns = new Set(Array.isArray(value.expects) ? value.expects.flatMap(column => isRecord(column) && isRecord(column.source) && Object.hasOwn(column.source, 'outcome') && typeof column.id === 'string' ? [column.id] : []) : [])
	if (Array.isArray(value.rows)) {
		for (const [index, row] of value.rows.entries()) {
			if (!isRecord(row)) continue
			// list 的欄位和項目裡的 enum 值：每列每個目標一筆（21 §2 只需要「列 → 欄位」「列 → enum 值」，位置是第一次出現的地方）。
			const seen = new Set<string>()
			const once = (kind: 'field' | 'enumValue', target: string, path: string) => {
				if (seen.has(`${kind}\u0000${target}`)) return
				seen.add(`${kind}\u0000${target}`)
				found.push({ path, kind, target })
			}
			const inside = (item: unknown, itemAt: string): void => {
				if (!isRecord(item)) return
				for (const [key, atom] of Object.entries(item)) {
					const fieldAt = jsonPointer(itemAt, key)
					if (isUuidV7(key)) once('field', key, fieldAt)
					if (isUuidV7(atom)) once('enumValue', atom, fieldAt)
					else inside(atom, fieldAt)
				}
			}
			for (const field of ['values', 'expect'] as const) {
				const cells = row[field]
				if (!isRecord(cells)) continue
				for (const [column, entry] of Object.entries(cells)) {
					const at = `/${EXAMPLES_FIELD}/rows/${index}/${field}/${jsonPointer('', column).slice(1)}`
					if (stateColumns.has(column)) continue
					if (outcomeColumns.has(column)) {
						if (field === 'expect' && isUuidV7(entry)) found.push({ path: at, kind: 'outcomeValue', target: entry })
						continue
					}
					if (isRecord(entry) && isUuidV7(entry.fixture)) found.push({ path: `${at}/fixture`, kind: 'fixture', target: entry.fixture })
					else if (isUuidV7(entry)) found.push({ path: at, kind: 'enumValue', target: entry })
					else if (Array.isArray(entry)) for (const [position, item] of entry.entries()) inside(item, `${at}/${position}`)
					else inside(entry, at)
				}
			}
		}
	}
	return found
}

/** Scenario 內容裡第 `index` 列的 ID（格式不對時是 undefined）。 */
export function exampleRowIdAt(data: Readonly<Record<string, unknown>>, index: number): string | undefined {
	const examples = data[EXAMPLES_FIELD]
	const row = isRecord(examples) && Array.isArray(examples.rows) ? examples.rows[index] : undefined
	return isRecord(row) && isUuidV7(row.id) ? row.id : undefined
}

/** JSON pointer 落在第幾列（`/examples/rows/<n>/…`）；不在列裡時是 undefined。 */
export function exampleRowIndexOf(path: string): number | undefined {
	const match = /^\/examples\/rows\/(\d+)(?:\/|$)/u.exec(path)
	return match ? Number(match[1]) : undefined
}

/** Scenario 內容裡的列（格式不對的略過），給 Impact 的列粒度用（D357）。 */
export function exampleRowsIn(data: Readonly<Record<string, unknown>>): readonly Readonly<{ id: string; index: number; content: JsonObject }>[] {
	const examples = data[EXAMPLES_FIELD]
	if (!isRecord(examples) || !Array.isArray(examples.rows)) return []
	return examples.rows.flatMap((row, index) => isRecord(row) && isUuidV7(row.id) ? [{ id: row.id, index, content: row as JsonObject }] : [])
}

/** Scenario 內容去掉 `examples.rows`（Scenario 本身的 digest 不含列、含欄的清單，D357）。 */
export function withoutExampleRows(content: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
	const examples = content[EXAMPLES_FIELD]
	if (!isRecord(examples) || !Object.hasOwn(examples, 'rows')) return content
	const { rows: _rows, ...rest } = examples
	void _rows
	return { ...content, [EXAMPLES_FIELD]: rest }
}

/**
 * 欄（或 list、`record` 裡面的欄位）的值是不是數值：`true` 是數值，`false` 不是（text、時間、集合等），`undefined` 是不知道。{@link normalizeExamples} 用。
 * `field` 是 list 或 `record` 名詞的欄位 ID（在第幾層都可以）。
 */
export type ExampleNumericLookup = (column: string, field?: string) => boolean | undefined

/**
 * 寫入時的正規化（D369）：值和預期裡的數值轉成正規形式。給已經通過檢查的例子表用。`numeric` 說明欄的型別（批次寫入由名詞查，見
 * `batch.ts`）；確定不是數值的欄（例如 text，D467）照寫的存，不知道型別時照舊正規化十進位字串。
 */
export function normalizeExamples(examples: StoredExamples, numeric: ExampleNumericLookup = () => undefined): JsonObject {
	// 陣列是集合：裝整數的才換，不知道型別的照寫的存。
	const atom = (value: unknown, isNumeric: boolean | undefined): unknown => Array.isArray(value) ? isNumeric ? value.map(item => atom(item, true)) : value : isNumeric !== false && isDecimalString(value) ? canonicalExpressionDecimal(value) : value
	const inside = (column: string, item: Readonly<Record<string, unknown>>): unknown => Object.fromEntries(Object.entries(item).map(([field, entry]) => [field, isRecord(entry) ? inside(column, entry)
		// 裡面的清單（D508）。
		: Array.isArray(entry) && entry.some(isRecord) ? entry.map(each => isRecord(each) ? inside(column, each) : each) : atom(entry, numeric(column, field))]))
	const input = (column: string, value: unknown): unknown => Array.isArray(value)
		? value.some(isRecord) ? value.map(item => isRecord(item) ? inside(column, item) : item) : atom(value, numeric(column))
		: isRecord(value) ? inside(column, value) : atom(value, numeric(column))
	return {
		...examples,
		rows: examples.rows.map(row => ({
			...row,
			values: Object.fromEntries(Object.entries(row.values).map(([column, value]) => [column, input(column, value)])),
			expect: Object.fromEntries(Object.entries(row.expect).map(([column, value]) => [column, input(column, value)])),
		})),
	} as unknown as JsonObject
}
