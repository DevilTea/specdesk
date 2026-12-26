import { canonicalExpressionDecimal } from 'bedrock/expression'

import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { ruleDefinitions } from './expression-format'
import { checksConsistency, type CheckScope } from './grades'
import { validateFragments } from './fragments'
import { memberPathProblem } from './lifecycle'
import { isDecisionScalar, MAX_ENUM_VALUES, NOUN_TYPE_INVALID, validateNounType, type DecisionScalarType, type StoredScalarType } from './noun-type'

/**
 * Rule 的 `decisionTable`：SpecDesk 的決策表格式（W-03e；11 §8「SpecDesk 的決策表格式」〔推得：D306、D313、D324、D326、D343、D344、
 * D358、D359〕，D343、D344、D365）。檔案是內部格式（D54），分析時由 `decision-table-compile.ts` 編譯成 `bedrock/decision` 的決策表。
 *
 * ```text
 * decisionTable: {
 *   id, key, title?,
 *   inputs:  [{ id, source: { noun } | { formula } | { predicate } | { output } | { lifecycleId, member? } | { operation: true } }],
 *   outputs: [{ id, key, title?, type: <純量型別> | { noun } | { outcome: true } }],
 *   hitPolicy: unique | first | deny-overrides, deny?: { output: <輸出 ID>, values },
 *   rules:   [{ id, key, title?, when?: { <欄 ID>: <儲存格> }, then: { <輸出 ID>: <值> }, why?: <片段陣列> }],
 *   infeasible?: [{ id, when, why: <片段陣列> }],
 *   guards?: [{ event: <事件 ID>, output: <輸出 ID>, values }]
 * }
 * ```
 *
 * - **欄**一律指向定義：名詞、公式、Predicate 存定義的內部 ID，Lifecycle 存 `lifecycleId` 和 member 路徑（member ID 陣列，根是 FSM 時省略，
 *   11 §7.2）。沒有表格自己寫的 domain；一張表不能有兩個欄指向同一個來源。欄沒有自己的 `key`，顯示用來源的名稱（實作細節，
 *   `decision-table-key-view.ts`）。
 * - **輸出**的 `type` 直接寫純量型別（直接寫的 enum 照名詞 enum 的寫法，值是帶 ID 的元素，D358），或 `{ noun }` 沿用純量名詞的型別。
 * - **操作欄和結果的輸出**（D463、D489 (2)）：`{ operation: true }` 欄的儲存格存操作 ID，`{ outcome: true }` 輸出的值存結果 ID；值只能是這條 Rule 的
 *   condition、permission 錨點錨定的操作和它們的結果，和錨點的對照（寫入拒絕）在 `operation-table.ts`，結果是不是那一列的操作的要讀操作才知道（validate 的 error）。
 * - **儲存格**：boolean 寫 `true`、`false`；enum 和 Lifecycle 欄存 enum 值或狀態的 ID；數值寫十進位字串，或區間
 *   `{ gt | gte, lt | lte }`（一邊或兩邊）；都可以寫成陣列表示聯集。數值是欄的來源型別的值，單位就是來源的單位，不另外寫（D359）。
 *   `then`、`deny.values`、`guards[].values` 的值寫法和單一的儲存格相同。
 * - **沒有值**（D498 (1)）：來源可以不給（`optional`）的欄可以寫 `{ absent: true }`（沒有值）和 `{ absent: false }`（有值，不管多少）。沒有寫的欄是任何值，包括
 *   沒有值；單一的值和區間只有在有值時成立。所以一張表沒有說沒給時怎麼辦，就是一個缺口。輸出一定有值，不能 `optional`。
 * - **元素 ID**：表、欄、輸出、規則、不可能的組合和直接寫的 enum 值都是工具配發的 UUIDv7，在這張表裡不重複；表和輸出的唯一範圍是整個
 *   Workspace，其他的是這張表（11 §2〔推得：D57、D352、D356〕），跨檔案的重複由 validate 報（20 §7）。
 * - **理由**：規則的 `why`（選填）和不可能的組合的 `why`（必填）是片段陣列（`fragments.ts`），留在 SpecDesk 的格式，不進 bedrock（D344 第 4 點）。
 * - **數值**寫入時轉成正規形式（D369，{@link normalizeDecisionTable}）。
 *
 * **寫入時拒絕**（11 §8「寫入時拒絕」〔推得：D250、D326〕，{@link validateDecisionTable}）：不認得的欄位；缺 `id`、`key`、`inputs`、`outputs`、
 * `hitPolicy`、`rules`；`inputs` 或 `outputs` 是空的；元素 ID 格式不對或重複；`key` 寫法不對，輸出或規則的 `key` 重複（ASCII 小寫比對，
 * 和名稱空間相同，D341）；`source` 不是四種之一、兩個欄同一個來源；`when` 的 key 不是這張表的欄，`then` 的 key 不是輸出或少了某個輸出，
 * `infeasible[].why` 是空的；區間寫錯（同一邊寫了兩個、兩邊都沒寫、下界大於上界、空陣列）；hit policy 不是三種之一，deny-overrides 沒有
 * `deny` 或其他 policy 寫了 `deny`，`deny.output` 不是輸出；guard 的事件 ID 格式不對（不是 condition 錨點的事件在 `anchors.ts`）、`output`
 * 不是輸出；型別在這條 Rule 裡看得出來時（輸出直接寫型別；欄的來源是同一條 Rule 的 Predicate 或直接寫型別的公式），值不合型別；欄、輸出、
 * guard 各超過 64 個，規則、不可能的組合各超過 1,000 筆。兩個欄的顯示名稱相同要看別的資源，在批次寫入的 key 檢視拒絕
 * （`decision-table-key-view.ts`）。組合數的上限拿掉：方塊代數不列舉組合（D326）。
 *
 * 牽涉其他資源的錯誤（來源不存在、種類不對、儲存格不在來源的 enum 或狀態裡、數值欄寫了非數值……）是 validate 的 error
 * （`decision-table-check.ts`，D110）。
 */

export const DECISION_TABLE_HIT_POLICIES = Object.freeze(['unique', 'first', 'deny-overrides'] as const)
export type DecisionTableHitPolicy = typeof DECISION_TABLE_HIT_POLICIES[number]

/** 寫入時拒絕的診斷碼（設計第三版 §3.9）。 */
export const DECISION_TABLE_INVALID = 'semantic.decision_table_invalid'
/** 超過大小上限（{@link DECISION_TABLE_MAX_INPUTS} 等）。 */
export const DECISION_TABLE_TOO_LARGE = 'semantic.decision_table_too_large'

/** 大小上限（11 §8，沿用 P1-20）：欄、輸出、guard 各 64 個；規則、不可能的組合各 1,000 筆。 */
export const DECISION_TABLE_MAX_INPUTS = 64
export const DECISION_TABLE_MAX_OUTPUTS = 64
export const DECISION_TABLE_MAX_GUARDS = 64
export const DECISION_TABLE_MAX_RULES = 1_000
export const DECISION_TABLE_MAX_INFEASIBLE = 1_000
/** 一格的聯集最多幾個條件（實作的上限，不是規格：讓一張表的大小有界）。 */
export const DECISION_TABLE_MAX_UNION = 1_000

export type StoredColumnSource =
	| Readonly<{ noun: string }>
	| Readonly<{ formula: string }>
	| Readonly<{ predicate: string }>
	/** 另一張決策表的輸出（D468）：值域是那個輸出的型別，循環是 B 級。 */
	| Readonly<{ output: string }>
	| Readonly<{ lifecycleId: string; member?: readonly string[] }>
	/** 操作欄（D463、D489 (2)）：值是這條 Rule 的 condition、permission 錨點錨定的操作（存操作 ID）。 */
	| Readonly<{ operation: true }>
export type StoredColumn = Readonly<{ id: string; source: StoredColumnSource }>
/** `{ outcome: true }`：值是操作的結果（存結果 ID，D489 (2)）。 */
export type StoredOutputType = StoredScalarType | Readonly<{ noun: string }> | Readonly<{ outcome: true }>
export type StoredOutput = Readonly<{ id: string; key: string; title?: string; type: StoredOutputType }>
export type StoredInterval = Readonly<{ gt?: string; gte?: string; lt?: string; lte?: string }>
/** `optional` 的欄有沒有值（D498 (1)）：true 是沒有值，false 是有值。 */
export type StoredAbsence = Readonly<{ absent: boolean }>
export type StoredCondition = boolean | string | StoredInterval | StoredAbsence
export type StoredCell = StoredCondition | readonly StoredCondition[]
export type StoredWhen = Readonly<Record<string, StoredCell>>
export type StoredValue = boolean | string
/** 一個欄的輸入值（見證、例子列、試算）：沒有值時是 {@link NO_VALUE}（D498 (1)），本身也是一格合法的條件。 */
export type StoredInput = StoredValue | Readonly<{ absent: true }>
export const NO_VALUE: Readonly<{ absent: true }> = Object.freeze({ absent: true })
export type StoredRule = Readonly<{ id: string; key: string; title?: string; when?: StoredWhen; then: Readonly<Record<string, StoredValue>>; why?: readonly unknown[] }>
export type StoredInfeasible = Readonly<{ id: string; when: StoredWhen; why: readonly unknown[] }>
export type StoredGuard = Readonly<{ event: string; output: string; values: readonly StoredValue[] }>
export type StoredDecisionTable = Readonly<{
	id: string
	key: string
	title?: string
	inputs: readonly StoredColumn[]
	outputs: readonly StoredOutput[]
	hitPolicy: DecisionTableHitPolicy
	deny?: Readonly<{ output: string; values: readonly StoredValue[] }>
	rules: readonly StoredRule[]
	infeasible?: readonly StoredInfeasible[]
	guards?: readonly StoredGuard[]
}>

/** 欄的來源種類。 */
export type ColumnSourceKind = 'noun' | 'formula' | 'predicate' | 'output' | 'lifecycle' | 'operation'

export function columnSourceKind(source: StoredColumnSource): ColumnSourceKind {
	if (Object.hasOwn(source, 'operation')) return 'operation'
	if (Object.hasOwn(source, 'lifecycleId')) return 'lifecycle'
	if (Object.hasOwn(source, 'noun')) return 'noun'
	if (Object.hasOwn(source, 'formula')) return 'formula'
	if (Object.hasOwn(source, 'output')) return 'output'
	return 'predicate'
}

/** 欄的來源指向的 ID（名詞、公式、Predicate、決策表輸出的 ID；Lifecycle 是 `lifecycleId`；操作欄沒有目標，是空字串）。 */
export function columnSourceTarget(source: StoredColumnSource): string {
	const record = source as Readonly<Record<string, unknown>>
	if (Object.hasOwn(record, 'operation')) return ''
	return String(record.lifecycleId ?? record.noun ?? record.formula ?? record.predicate ?? record.output)
}

/** 操作欄的來源 `{ operation: true }`（D489 (2)）。 */
export function isOperationSource(source: unknown): boolean {
	return isRecord(source) && Object.keys(source).length === 1 && source.operation === true
}

/** 結果的輸出型別 `{ outcome: true }`（D489 (2)）。 */
export function isOutcomeType(type: unknown): boolean {
	return isRecord(type) && Object.keys(type).length === 1 && type.outcome === true
}

/** 判斷「兩個欄同一個來源」用的字串。 */
export function columnSourceIdentity(source: StoredColumnSource): string {
	const kind = columnSourceKind(source)
	if (kind !== 'lifecycle') return `${kind}:${columnSourceTarget(source)}`
	const member = (source as Readonly<{ member?: readonly string[] }>).member
	return `lifecycle:${columnSourceTarget(source)}:${member?.join('.') ?? ''}`
}

const TABLE_FIELDS = ['id', 'key', 'title', 'inputs', 'outputs', 'hitPolicy', 'deny', 'rules', 'infeasible', 'guards']
const KEY_PATTERN = /^[a-z][A-Za-z0-9]*$/u
const MAX_KEY_LENGTH = 64
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/u
/** 十進位字串（D369：格點上的值可以有任意個結尾的零，寫入時轉成正規形式）。 */
export const DECIMAL_PATTERN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u
const INTERVAL_FIELDS = ['gt', 'gte', 'lt', 'lte']

/** 比對用的 `key`（ASCII 小寫，D341）。 */
function asciiLower(key: string): string {
	return key.replace(/[A-Z]/gu, letter => letter.toLowerCase())
}

export function isDecimalString(value: unknown): value is string {
	return typeof value === 'string' && DECIMAL_PATTERN.test(value)
}

/** 兩個十進位字串依數學上的值比較（負、零、正）。 */
export function compareDecimals(left: string, right: string): number {
	const parse = (value: string): Readonly<{ digits: bigint; scale: number }> => {
		const negative = value.startsWith('-')
		const [whole, fraction = ''] = (negative ? value.slice(1) : value).split('.')
		const digits = BigInt(`${whole}${fraction}`)
		return { digits: negative ? -digits : digits, scale: fraction.length }
	}
	const a = parse(left)
	const b = parse(right)
	const scale = Math.max(a.scale, b.scale)
	const x = a.digits * 10n ** BigInt(scale - a.scale)
	const y = b.digits * 10n ** BigInt(scale - b.scale)
	return x < y ? -1 : x > y ? 1 : 0
}

/** 十進位字串是否在 `10^-scale` 的格點上（依數學上的值：結尾的零不算位數，D369）。 */
export function onLattice(value: string, scale: number): boolean {
	const fraction = value.split('.')[1] ?? ''
	return fraction.replace(/0+$/u, '').length <= scale
}

/** 數值型別的格點位數：integer 是 0，decimal、money 是 `scale`。 */
export function latticeScale(type: Readonly<{ type: string; scale?: number }>): number {
	return type.type === 'integer' ? 0 : type.scale ?? 0
}

/** 條件是不是在說有沒有值（D498 (1)）。 */
export function isAbsence(condition: unknown): condition is StoredAbsence {
	return isRecord(condition) && Object.hasOwn(condition, 'absent')
}

/** 欄或輸出看得到的型別：純量型別，或 Lifecycle 欄的狀態 ID（`states`）。 */
export type ValueType = DecisionScalarType | Readonly<{ type: 'states'; states: readonly string[] }>

/** 一個值（`then`、`deny.values`、`guards[].values`）不合型別的原因；`range` 時也檢查 `min`、`max`。合型別時是 undefined。 */
export function valueProblem(value: unknown, type: ValueType, range: boolean): string | undefined {
	switch (type.type) {
		case 'boolean':
			return typeof value === 'boolean' ? undefined : 'the type is boolean: write true or false'
		case 'enum':
			return typeof value === 'string' && type.values.some(item => item.id === value) ? undefined : `${JSON.stringify(value)} is not a value of the enum (${type.values.map(item => item.value).join(', ')})`
		case 'states':
			return typeof value === 'string' && type.states.includes(value) ? undefined : `${JSON.stringify(value)} is not a state of the FSM`
		default: {
			if (!isDecimalString(value)) return `the type is ${type.type}: write a decimal string such as "20000"`
			if (!onLattice(value, latticeScale(type))) return `${value} is not on the type's lattice (${type.type === 'integer' ? 'whole numbers' : `scale ${latticeScale(type)}`})`
			if (range && type.min !== undefined && compareDecimals(value, type.min) < 0) return `${value} is below the type's min ${type.min}`
			if (range && type.max !== undefined && compareDecimals(value, type.max) > 0) return `${value} is above the type's max ${type.max}`
			return undefined
		}
	}
}

/**
 * 一格不合欄的型別的地方（每一個條件一筆；`at` 是條件的位置）。範圍外的值不是錯誤：那個條件只是永遠不成立（11 §8〔推得：D241、D250〕）。
 * 區間本身的寫法由 {@link validateDecisionTable} 檢查，這裡只看種類和格點。
 */
export function cellProblems(cell: unknown, type: ValueType, at: string): readonly Readonly<{ path: string; message: string }>[] {
	const problems: { path: string; message: string }[] = []
	const items = Array.isArray(cell) ? cell : [cell]
	for (const [index, item] of items.entries()) {
		const path = Array.isArray(cell) ? jsonPointer(at, index) : at
		if (isAbsence(item)) {
			if (!('optional' in type) || !type.optional) problems.push({ path, message: 'absent asks whether the column has a value, and this column always has one: make its source optional, or leave absent out (D498)' })
			continue
		}
		if (isRecord(item)) {
			if (type.type === 'boolean' || type.type === 'enum' || type.type === 'states') {
				problems.push({ path, message: `An interval fits only a numeric column; this column is ${type.type === 'states' ? 'a Lifecycle member' : type.type}` })
				continue
			}
			for (const bound of INTERVAL_FIELDS) {
				const value = item[bound]
				if (isDecimalString(value) && !onLattice(value, latticeScale(type))) problems.push({ path: jsonPointer(path, bound), message: `${value} is not on the column type's lattice (${type.type === 'integer' ? 'whole numbers' : `scale ${latticeScale(type)}`})` })
			}
			continue
		}
		const problem = valueProblem(item, type, false)
		if (problem) problems.push({ path, message: problem })
	}
	return problems
}

/** 同一條 Rule 裡看得出型別的定義（11 §8 的寫入時拒絕「型別在這條 Rule 裡看得出來時」）：Predicate 是 boolean，直接寫型別的公式是那個型別。 */
export function localDefinitionTypes(expression: unknown): ReadonlyMap<string, DecisionScalarType> {
	const types = new Map<string, DecisionScalarType>()
	for (const definition of ruleDefinitions(expression)) {
		if (definition.kind === 'predicate') types.set(definition.id, { type: 'boolean' })
		const type: unknown = definition.formula?.type
		// 決策表收不進的型別（duration、instant、text、set）不列：欄讀到它時由 validate 報（`decision-table-check.ts`）。
		if (isRecord(type) && !Object.hasOwn(type, 'noun') && type.type !== 'list' && type.type !== 'record' && validateNounType(type).length === 0 && isDecisionScalar(type as unknown as StoredScalarType)) types.set(definition.id, type as unknown as DecisionScalarType)
	}
	return types
}

/**
 * 檢查 `holder.decisionTable`（Rule 上的選填欄位）本身；沒有這個欄位時通過。`path` 是 Rule 的 JSON pointer。只讀這條 Rule 的內容
 * （同一條 Rule 的公式和 Predicate 給看得出來的型別），不讀其他資源（11 §2）。
 */
export function validateDecisionTableField(holder: Record<string, unknown>, path: string, scope: CheckScope = 'all'): readonly Diagnostic[] {
	if (!Object.hasOwn(holder, 'decisionTable')) return []
	const at = jsonPointer(path, 'decisionTable')
	const issues = [...validateDecisionTable(holder.decisionTable, at, localDefinitionTypes(holder.expression), scope)]
	// 表的 `key` 和這條 Rule 的公式、Predicate 都在名稱空間裡（D324），同一條 Rule 裡也不能重複（ASCII 小寫，D341）。
	const table = holder.decisionTable
	if (isRecord(table) && typeof table.key === 'string') {
		const same = ruleDefinitions(holder.expression).find(definition => asciiLower(definition.key) === asciiLower(table.key as string))
		if (same) issues.push({ code: DECISION_TABLE_INVALID, path: jsonPointer(at, 'key'), message: `The key ${table.key} is also the key of the ${same.kind} ${same.id} of this Rule; names in the Workspace are unique ignoring case (D324, D341).` })
		// 元素 ID 在這條 Rule 裡不重複：表的元素不能用公式、Predicate 的 ID。
		const definitionIds = new Set(ruleDefinitions(holder.expression).map(definition => definition.id))
		for (const element of decisionTableElements(table)) {
			if (definitionIds.has(element.id)) issues.push({ code: DECISION_TABLE_INVALID, path: `${at}${element.path}`, message: `${element.id} is also the ID of a formula or predicate of this Rule; element IDs are unique (11 §2).` })
		}
	}
	return issues
}

/** 表裡帶 ID 的元素（格式正確的），位置相對於 `decisionTable`。 */
export type DecisionTableElement = Readonly<{ id: string; kind: 'decisionTable' | 'decisionTableInput' | 'decisionTableOutput' | 'decisionTableRule' | 'decisionTableInfeasible' | 'enumValue'; path: string }>

export function decisionTableElements(table: unknown): readonly DecisionTableElement[] {
	if (!isRecord(table)) return []
	const found: DecisionTableElement[] = []
	if (isUuidV7(table.id)) found.push({ id: table.id, kind: 'decisionTable', path: '/id' })
	const list = (field: string, kind: DecisionTableElement['kind']) => {
		const items = table[field]
		if (!Array.isArray(items)) return
		for (const [index, item] of items.entries()) {
			if (isRecord(item) && isUuidV7(item.id)) found.push({ id: item.id, kind, path: `/${field}/${index}/id` })
			if (field === 'outputs' && isRecord(item) && isRecord(item.type) && item.type.type === 'enum' && Array.isArray(item.type.values)) {
				for (const [at, value] of item.type.values.entries()) if (isRecord(value) && isUuidV7(value.id)) found.push({ id: value.id, kind: 'enumValue', path: `/outputs/${index}/type/values/${at}/id` })
			}
		}
	}
	list('inputs', 'decisionTableInput')
	list('outputs', 'decisionTableOutput')
	list('rules', 'decisionTableRule')
	list('infeasible', 'decisionTableInfeasible')
	return found
}

type Add = (path: string, message: string, code?: string) => void

/**
 * 檢查一張決策表本身；`at` 是表格的 JSON pointer，`local` 是同一條 Rule 裡看得出型別的定義（{@link localDefinitionTypes}）。回傳的診斷是
 * 空的就通過，之後可以當成 {@link StoredDecisionTable} 使用。`scope` 是 `'storage'` 時只檢查 A 級：值不合型別、輸出型別自己矛盾不列
 * （11 §8 的寫入拒絕清單，2026-12-18 D472 修訂；`grades.ts`）。
 */
export function validateDecisionTable(value: unknown, at: string, local: ReadonlyMap<string, DecisionScalarType> = new Map(), scope: CheckScope = 'all'): readonly Diagnostic[] {
	const issues: Diagnostic[] = []
	// 值不合型別（儲存格、`then`、`deny.values`、`guards[].values` 對同一條 Rule 的公式、Predicate 和輸出的型別）是 B 級：`'storage'` 不檢查（D472）。
	const typed = checksConsistency(scope)
	const add: Add = (path, message, code = DECISION_TABLE_INVALID) => issues.push({ code, path, message })
	if (!isRecord(value)) {
		add(at, 'decisionTable is an object { id, key, title?, inputs, outputs, hitPolicy, deny?, rules, infeasible?, guards? } (11 §8).')
		return issues
	}
	for (const field of Object.keys(value)) {
		if (!TABLE_FIELDS.includes(field)) add(jsonPointer(at, field), `${field} is not a field of a decision table; it has ${TABLE_FIELDS.join(', ')} (11 §8).`)
	}
	const ids = new Map<string, string>()
	const claim = (id: unknown, path: string) => {
		if (!isUuidV7(id)) {
			add(path, `${JSON.stringify(id)} is not an element ID: the tool assigns a lowercase UUIDv7 (D57); write_semantic_nodes assigns it when id is left out.`)
			return
		}
		const first = ids.get(id)
		if (first !== undefined) add(path, `${id} is also the ID of the element at ${first}; element IDs are unique in a decision table (11 §2).`)
		else ids.set(id, path)
	}
	if (value.id === undefined) add(jsonPointer(at, 'id'), 'id is required: the decision table\'s element ID, which the tool assigns (11 §8).')
	else claim(value.id, jsonPointer(at, 'id'))
	keyField(value, at, 'decision table', add)
	titleField(value, at, add)

	// 欄：來源是四種之一、不重複。
	const columns = new Map<string, ValueType | undefined>()
	/** 儲存格只能寫元素 ID 的欄：Lifecycle 欄（狀態 ID）和操作欄（操作 ID）。 */
	const lifecycleColumns = new Map<string, 'lifecycle' | 'operation'>()
	const sources = new Map<string, string>()
	for (const [index, item] of list(value, 'inputs', at, add, DECISION_TABLE_MAX_INPUTS).entries()) {
		const path = jsonPointer(jsonPointer(at, 'inputs'), index)
		if (!isRecord(item)) {
			add(path, 'An input column is { id, source } (11 §8).')
			continue
		}
		fields(item, path, ['id', 'source'], add)
		claim(item.id, jsonPointer(path, 'id'))
		const source = sourceOf(item.source, jsonPointer(path, 'source'), add)
		if (source === undefined) continue
		const identity = columnSourceIdentity(source)
		const first = sources.get(identity)
		if (first !== undefined) add(jsonPointer(path, 'source'), `The column at ${first} already reads the same source; a decision table reads each source in one column (11 §8).`)
		else sources.set(identity, path)
		if (isUuidV7(item.id)) {
			const kind = columnSourceKind(source)
			columns.set(item.id, typed && (kind === 'formula' || kind === 'predicate') ? local.get(columnSourceTarget(source)) : undefined)
			if (kind === 'lifecycle' || kind === 'operation') lifecycleColumns.set(item.id, kind)
		}
	}
	if (Array.isArray(value.inputs) && value.inputs.length === 0) add(jsonPointer(at, 'inputs'), 'A decision table has at least one input column (11 §8).')

	// 輸出：`key` 不重複；型別直接寫純量型別、`{ noun }` 或 `{ outcome: true }`。
	const outputs = new Map<string, ValueType | undefined>()
	/** 結果的輸出（D489 (2)）：值只能寫結果 ID。 */
	const outcomeOutputs = new Set<string>()
	const outputKeys = new Map<string, string>()
	for (const [index, item] of list(value, 'outputs', at, add, DECISION_TABLE_MAX_OUTPUTS).entries()) {
		const path = jsonPointer(jsonPointer(at, 'outputs'), index)
		if (!isRecord(item)) {
			add(path, 'An output is { id, key, title?, type } (11 §8).')
			continue
		}
		fields(item, path, ['id', 'key', 'title', 'type'], add)
		claim(item.id, jsonPointer(path, 'id'))
		const key = keyField(item, path, 'output', add)
		if (key !== undefined) {
			const first = outputKeys.get(asciiLower(key))
			if (first !== undefined) add(jsonPointer(path, 'key'), `The key ${key} is also the key of the output at ${first}; output keys are unique in a table ignoring case (11 §8).`)
			else outputKeys.set(asciiLower(key), path)
		}
		titleField(item, path, add)
		const type = outputType(item.type, jsonPointer(path, 'type'), add, claim, scope)
		if (isUuidV7(item.id)) outputs.set(item.id, typed ? type : undefined)
		if (isUuidV7(item.id) && isOutcomeType(item.type)) outcomeOutputs.add(item.id)
	}
	if (Array.isArray(value.outputs) && value.outputs.length === 0) add(jsonPointer(at, 'outputs'), 'A decision table has at least one output (11 §8).')

	// hit policy 和 deny。
	const hitPolicy = value.hitPolicy
	if (hitPolicy === undefined) add(jsonPointer(at, 'hitPolicy'), 'hitPolicy is required: unique, first or deny-overrides (D235).')
	else if (!(DECISION_TABLE_HIT_POLICIES as readonly unknown[]).includes(hitPolicy)) add(jsonPointer(at, 'hitPolicy'), `hitPolicy is one of ${DECISION_TABLE_HIT_POLICIES.join(', ')} (D235).`)
	if (hitPolicy === 'deny-overrides' && !Object.hasOwn(value, 'deny')) add(jsonPointer(at, 'deny'), 'A deny-overrides table names which output values count as deny: deny: { output, values } (11 §8).')
	if (Object.hasOwn(value, 'deny')) {
		const path = jsonPointer(at, 'deny')
		if (hitPolicy !== 'deny-overrides') add(path, 'deny belongs only to a deny-overrides table (11 §8).')
		else outputValues(value.deny, path, ['output', 'values'], outputs, add, true, outcomeOutputs)
	}

	// 不可能的組合和規則。
	const ruleKeys = new Map<string, string>()
	if (Object.hasOwn(value, 'infeasible')) {
		for (const [index, item] of list(value, 'infeasible', at, add, DECISION_TABLE_MAX_INFEASIBLE).entries()) {
			const path = jsonPointer(jsonPointer(at, 'infeasible'), index)
			if (!isRecord(item)) {
				add(path, 'An infeasible combination is { id, when, why } (11 §8).')
				continue
			}
			fields(item, path, ['id', 'when', 'why'], add)
			claim(item.id, jsonPointer(path, 'id'))
			if (item.when === undefined) add(jsonPointer(path, 'when'), 'when is required: the combination that cannot happen (11 §8).')
			else when(item.when, jsonPointer(path, 'when'), columns, lifecycleColumns, add)
			// `why` 必填、不能是空的（11 §8；片段陣列，D344 第 4 點）。
			issues.push(...validateFragments(item.why, jsonPointer(path, 'why'), 'why'))
		}
	}
	for (const [index, item] of list(value, 'rules', at, add, DECISION_TABLE_MAX_RULES).entries()) {
		const path = jsonPointer(jsonPointer(at, 'rules'), index)
		if (!isRecord(item)) {
			add(path, 'A rule is { id, key, title?, when?, then, why? } (11 §8).')
			continue
		}
		fields(item, path, ['id', 'key', 'title', 'when', 'then', 'why'], add)
		claim(item.id, jsonPointer(path, 'id'))
		const key = keyField(item, path, 'rule', add)
		if (key !== undefined) {
			const first = ruleKeys.get(asciiLower(key))
			if (first !== undefined) add(jsonPointer(path, 'key'), `The key ${key} is also the key of the rule at ${first}; rule keys are unique in a table ignoring case (11 §8).`)
			else ruleKeys.set(asciiLower(key), path)
		}
		titleField(item, path, add)
		if (item.when !== undefined) when(item.when, jsonPointer(path, 'when'), columns, lifecycleColumns, add)
		then(item.then, jsonPointer(path, 'then'), outputs, add, outcomeOutputs)
		if (Object.hasOwn(item, 'why')) issues.push(...validateFragments(item.why, jsonPointer(path, 'why'), 'why'))
	}

	if (Object.hasOwn(value, 'guards')) {
		for (const [index, item] of list(value, 'guards', at, add, DECISION_TABLE_MAX_GUARDS).entries()) {
			const path = jsonPointer(jsonPointer(at, 'guards'), index)
			if (!isRecord(item)) {
				add(path, 'A guard is { event, output, values } (11 §8).')
				continue
			}
			outputValues(item, path, ['event', 'output', 'values'], outputs, add, false, outcomeOutputs)
			if (!isUuidV7(item.event)) add(jsonPointer(path, 'event'), `${JSON.stringify(item.event)} is not an element ID: a guard names the conditional event by its element ID (D323); write_semantic_nodes also takes the event key and stores the ID.`)
		}
	}
	// 整張表的大小（11 §8〔推得：D250、D343〕「通過 SpecDesk 檢查的表編譯之後一定 define 得過」）：見 {@link decisionTableSize}。
	if (issues.length === 0) {
		const size = decisionTableSize(value)
		if (size.work > DECISION_TABLE_MAX_WORK || size.nodes > DECISION_TABLE_MAX_NODES)
			add(at, `The decision table is too large to check: its rules, infeasible combinations and cells come to ${size.work} units of work and ${size.nodes} JSON values once compiled, and a table has at most ${DECISION_TABLE_MAX_WORK} and ${DECISION_TABLE_MAX_NODES} (11 §8). Split the table, or write fewer or shorter conditions.`, DECISION_TABLE_TOO_LARGE)
	}
	return issues
}

/**
 * 整張表的大小上限（實作的上限，數值是實作細節）：讓 11 §8〔推得：D250、D343〕「通過 SpecDesk 檢查的表編譯之後一定 define 得過」成立。
 * `bedrock/decision` 的 define 有兩個上限：JSON 快照最多 1,000,000 個值，檢查的工作量最多 10,000,000 單位（每個節點和字串的每個字元算一單位，
 * `MAX_CHECK_WORK`）。表的大小由兩部分組成：
 * - **規則、不可能的組合、`deny`**（{@link decisionTableSize}，照 bedrock 的計法算編譯後的工作量和值的個數：ID 衍生的名稱是 33 個字元、
 *   數值字串照長度）：上限是工作量 {@link DECISION_TABLE_MAX_WORK}、值 {@link DECISION_TABLE_MAX_NODES}。
 * - **欄和輸出的型別**：來自別的資源，寫入時看不到；最壞是 64 欄加 64 個輸出、每個都是 {@link MAX_ENUM_VALUES} 個值的 enum，工作量
 *   128 ×（4 + 2 + 1,000 × 34）約 4,352,768、值約 128,640（多的一個欄位是 `optional`）。
 * 兩部分加起來在 bedrock 的上限以內（測試 `tests/decision-tables.test.ts` 用上限邊界上的表和最壞的型別確認）。型別超過最壞情形時（例如狀態
 * 非常多的 Lifecycle 欄），define 回報檢查沒有完成（`decision-table-check.ts` 的 `decision_table.check_incomplete`）。
 */
export const DECISION_TABLE_MAX_WORK = 5_000_000
export const DECISION_TABLE_MAX_NODES = 500_000
/** ID 衍生的名稱（`x` 加上 32 個十六進位字元）在 bedrock 的計法裡的工作量：長度加一。 */
const COMPILED_NAME_COST = 34
/** 欄和輸出的型別最壞的工作量和值的個數（64 欄加 64 個輸出，每個都是 {@link MAX_ENUM_VALUES} 個值的 enum；見上）。 */
export const DECISION_TABLE_WORST_TYPES = Object.freeze({ work: (DECISION_TABLE_MAX_INPUTS + DECISION_TABLE_MAX_OUTPUTS) * (4 + 2 + MAX_ENUM_VALUES * COMPILED_NAME_COST), nodes: (DECISION_TABLE_MAX_INPUTS + DECISION_TABLE_MAX_OUTPUTS) * (5 + MAX_ENUM_VALUES) })

/** 一個單一的值在編譯後的工作量：元素 ID 換成 ID 衍生的名稱，其他字串照長度加一，boolean 是一。 */
function atomCost(value: unknown): number {
	if (isUuidV7(value)) return COMPILED_NAME_COST
	return typeof value === 'string' ? value.length + 1 : 1
}

/** 一個 `when` 的工作量和值的個數（照 bedrock 的 `when`、`condition`、`interval`）。 */
function whenSize(when: unknown): Readonly<{ work: number; nodes: number }> {
	let work = 0
	let nodes = 1
	if (!isRecord(when)) return { work, nodes }
	for (const cell of Object.values(when)) {
		if (Array.isArray(cell)) nodes += 1
		for (const condition of Array.isArray(cell) ? cell : [cell]) {
			if (isRecord(condition)) {
				const bounds = Object.values(condition)
				work += 1 + (bounds.length + 1) + 1 + bounds.reduce<number>((total, bound) => total + atomCost(bound), 0)
				nodes += 1 + bounds.length
			}
			else {
				work += atomCost(condition)
				nodes += 1
			}
		}
	}
	return { work, nodes }
}

/**
 * 表的規則、不可能的組合和 `deny` 編譯成 bedrock 的決策表之後，define 花的工作量和 JSON 值的個數（照 `bedrock/decision` 的計法，型別另外算，
 * 見 {@link DECISION_TABLE_MAX_WORK}）。給已經通過形狀檢查的表用。
 */
export function decisionTableSize(table: Readonly<Record<string, unknown>>): Readonly<{ work: number; nodes: number }> {
	let work = 0
	let nodes = 0
	for (const rule of Array.isArray(table.rules) ? table.rules : []) {
		if (!isRecord(rule)) continue
		// 規則物件（欄位的個數加一）、ID、`then` 的每個值。
		work += 4 + COMPILED_NAME_COST
		nodes += 3
		if (Object.hasOwn(rule, 'when')) {
			const size = whenSize(rule.when)
			work += size.work
			nodes += size.nodes
		}
		for (const value of isRecord(rule.then) ? Object.values(rule.then) : []) {
			work += atomCost(value)
			nodes += 1
		}
	}
	for (const item of Array.isArray(table.infeasible) ? table.infeasible : []) {
		if (!isRecord(item)) continue
		const size = whenSize(item.when)
		work += 3 + COMPILED_NAME_COST + size.work
		nodes += 2 + size.nodes
	}
	if (isRecord(table.deny) && Array.isArray(table.deny.values)) {
		work += 3 + COMPILED_NAME_COST + table.deny.values.reduce<number>((total, value) => total + atomCost(value), 0)
		nodes += 3 + table.deny.values.length
	}
	return { work, nodes }
}

/** 一個 `when`：key 是這張表的欄；每一格的條件寫法正確（Lifecycle 欄只能寫狀態 ID）；欄的型別看得出來時合型別。 */
function when(raw: unknown, path: string, known: ReadonlyMap<string, ValueType | undefined>, lifecycle: ReadonlyMap<string, 'lifecycle' | 'operation'>, add: Add): void {
	if (!isRecord(raw)) {
		add(path, 'when maps input column IDs to a cell (11 §8).')
		return
	}
	for (const [column, cell] of Object.entries(raw)) {
		const cellAt = jsonPointer(path, column)
		if (!known.has(column)) {
			add(cellAt, `${column} is not an input column of this table (11 §8).`)
			continue
		}
		if (!cellShape(cell, cellAt, add, lifecycle.get(column))) continue
		const type = known.get(column)
		if (type) for (const problem of cellProblems(cell, type, cellAt)) add(problem.path, `${problem.message} (11 §8).`)
	}
}

function fields(value: Record<string, unknown>, path: string, allowed: readonly string[], add: Add): void {
	for (const key of Object.keys(value)) if (!allowed.includes(key)) add(jsonPointer(path, key), `${key} is not a field here; this has ${allowed.join(', ')} (11 §8).`)
}

/** 必填的陣列欄位；不是陣列時回報並當成空的；超過 `max` 筆時拒絕。 */
function list(value: Record<string, unknown>, field: string, at: string, add: Add, max: number): readonly unknown[] {
	const item = value[field]
	if (item === undefined) {
		if (field === 'infeasible' || field === 'guards') return []
		add(jsonPointer(at, field), `${field} is required (11 §8).`)
		return []
	}
	if (!Array.isArray(item)) {
		add(jsonPointer(at, field), `${field} is a list (11 §8).`)
		return []
	}
	if (item.length > max) add(jsonPointer(at, field), `${field} has ${item.length} entries; a decision table has at most ${max} (11 §8). Split the table.`, DECISION_TABLE_TOO_LARGE)
	return item
}

function keyField(value: Record<string, unknown>, path: string, label: string, add: Add): string | undefined {
	const key = value.key
	if (typeof key === 'string' && key.length <= MAX_KEY_LENGTH && KEY_PATTERN.test(key)) return key
	add(jsonPointer(path, 'key'), `A ${label} has a key: camelCase starting with a lowercase letter, ASCII letters and digits only, at most ${MAX_KEY_LENGTH} characters (11 §8${label === 'decision table' ? ', D324' : ''}).`)
	return undefined
}

function titleField(value: Record<string, unknown>, path: string, add: Add): void {
	if (Object.hasOwn(value, 'title') && (typeof value.title !== 'string' || value.title.trim() === '' || LINE_BREAK.test(value.title)))
		add(jsonPointer(path, 'title'), 'title is one line of text that is not empty; leave it out when there is none.')
}

/** 欄的來源：`{ noun }`、`{ formula }`、`{ predicate }`、`{ output }`（定義、決策表輸出的內部 ID，D468），或 `{ lifecycleId, member? }`。 */
function sourceOf(value: unknown, path: string, add: Add): StoredColumnSource | undefined {
	if (!isRecord(value)) {
		add(path, 'source is { noun }, { formula }, { predicate }, { output }, { lifecycleId, member? } or { operation: true } (11 §8, D468, D489).')
		return undefined
	}
	// 操作欄（D463、D489 (2)）：值是這條 Rule 錨定的操作，存操作 ID；和錨點的對照在 `operation-table.ts`。
	if (Object.hasOwn(value, 'operation')) {
		if (isOperationSource(value)) return value as StoredColumnSource
		add(path, 'An operation column is { operation: true } alone: its values are the operations this Rule anchors as condition or permission (11 §7.3, D489).')
		return undefined
	}
	if (Object.hasOwn(value, 'lifecycleId')) {
		fields(value, path, ['lifecycleId', 'member'], add)
		let ok = true
		if (!isUuidV7(value.lifecycleId)) {
			add(jsonPointer(path, 'lifecycleId'), 'lifecycleId is the Lifecycle\'s lowercase UUIDv7 internal ID (D57).')
			ok = false
		}
		const problem = Object.hasOwn(value, 'member') ? memberPathProblem(value.member) : undefined
		if (problem !== undefined) {
			add(jsonPointer(path, 'member'), `${problem} Leave member out for a Lifecycle whose root is an FSM (11 §8).`)
			ok = false
		}
		return ok ? value as StoredColumnSource : undefined
	}
	const kinds = ['noun', 'formula', 'predicate', 'output'].filter(kind => Object.hasOwn(value, kind))
	if (kinds.length !== 1 || Object.keys(value).length !== 1) {
		add(path, 'source is exactly one of { noun }, { formula }, { predicate }, { output }, { lifecycleId, member? } or { operation: true } (11 §8, D468, D489).')
		return undefined
	}
	const target = value[kinds[0]!]
	if (!isUuidV7(target)) {
		add(jsonPointer(path, kinds[0]!), `${kinds[0]} is stored as the internal ID (a lowercase UUIDv7) of its target (D324); write names only through write_semantic_nodes, which turns them into IDs.`)
		return undefined
	}
	return value as StoredColumnSource
}

/** 輸出的型別：純量型別（直接寫的 enum 的值是帶 ID 的元素），或 `{ noun: <名詞 ID> }`。看得出型別時回傳。 */
function outputType(value: unknown, path: string, add: Add, claim: (id: unknown, at: string) => void, scope: CheckScope): ValueType | undefined {
	// 結果的輸出（D489 (2)）：值存結果 ID，型別要讀操作才知道（`decision-table-check.ts`）。
	if (isRecord(value) && Object.hasOwn(value, 'outcome')) {
		if (!isOutcomeType(value)) add(path, 'An output of operation outcomes is { outcome: true } alone (11 §7.3, D489).')
		return undefined
	}
	if (isRecord(value) && Object.hasOwn(value, 'noun')) {
		if (Object.keys(value).length !== 1) add(path, 'A type taken from a noun is { noun: <noun ID> } alone (11 §8).')
		else if (!isUuidV7(value.noun)) add(jsonPointer(path, 'noun'), 'noun is the internal ID (a lowercase UUIDv7) of a scalar noun (D324).')
		return undefined
	}
	// list、record 和決策表收不進的純量（duration、instant、text、set）一樣是欄位組合不允許（A 級，D472）。
	if (isRecord(value) && (value.type === 'list' || ['record', 'duration', 'instant', 'text', 'set'].includes(String(value.type)))) {
		add(jsonPointer(path, 'type'), 'An output has a scalar type: boolean, integer, decimal, money or enum (11 §8).')
		return undefined
	}
	// 每一列都給每個輸出一個值（D498 (1)）。
	if (isRecord(value) && Object.hasOwn(value, 'optional')) {
		add(jsonPointer(path, 'optional'), 'An output always has a value, because every rule gives one; leave optional out, and give the case without a value its own output value (11 §8, D498).')
		return undefined
	}
	const problems = validateNounType(value, path, scope)
	for (const issue of problems) add(issue.path, issue.message, issue.code === NOUN_TYPE_INVALID ? DECISION_TABLE_INVALID : issue.code)
	if (isRecord(value) && value.type === 'enum' && Array.isArray(value.values)) {
		for (const [index, item] of value.values.entries()) if (isRecord(item) && isUuidV7(item.id)) claim(item.id, `${path}/values/${index}/id`)
	}
	return problems.length === 0 ? value as unknown as DecisionScalarType : undefined
}

/** 一格的寫法（不看型別）：單一的值或區間，或不空、不巢狀的陣列。Lifecycle 欄只能寫狀態 ID，操作欄只能寫操作 ID。回傳寫法是否正確。 */
function cellShape(cell: unknown, at: string, add: Add, lifecycle: 'lifecycle' | 'operation' | undefined): boolean {
	let ok = true
	if (Array.isArray(cell)) {
		if (cell.length === 0) {
			add(at, 'A cell that is a list is a union: list at least one condition, or leave the column out to mean any value (11 §8).')
			return false
		}
		if (cell.length > DECISION_TABLE_MAX_UNION) {
			add(at, `A cell lists at most ${DECISION_TABLE_MAX_UNION} conditions.`, DECISION_TABLE_TOO_LARGE)
			return false
		}
	}
	const items = Array.isArray(cell) ? cell : [cell]
	for (const [index, item] of items.entries()) {
		const path = Array.isArray(cell) ? jsonPointer(at, index) : at
		if (Array.isArray(item)) {
			add(path, 'A union is one list; it does not nest (11 §8).')
			ok = false
		}
		else if (lifecycle) {
			if (!isUuidV7(item)) {
				add(path, lifecycle === 'lifecycle'
					? `${JSON.stringify(item)} is not an element ID: a Lifecycle column names states by their element IDs (D323); write_semantic_nodes also takes the state key and stores the ID.`
					: `${JSON.stringify(item)} is not an internal ID: an operation column names operations by their IDs (D489); write_semantic_nodes also takes the operation key and stores the ID.`)
				ok = false
			}
		}
		else if (isAbsence(item)) {
			if (Object.keys(item).length !== 1 || typeof item.absent !== 'boolean') {
				add(path, 'absent stands alone: { absent: true } is a column without a value, { absent: false } is any value (11 §8, D498).')
				ok = false
			}
		}
		else if (isRecord(item)) ok = intervalShape(item, path, add) && ok
		else if (!atomShape(item)) {
			add(path, `${JSON.stringify(item)} is not a cell: write true or false, an enum value ID, a decimal string, an interval { gt | gte, lt | lte }, or { absent: true } for a column without a value (11 §8).`)
			ok = false
		}
	}
	return ok
}

/** 單一的值的寫法：boolean、元素 ID（enum 值、狀態）或十進位字串。 */
function atomShape(value: unknown): boolean {
	return typeof value === 'boolean' || isUuidV7(value) || isDecimalString(value)
}

/** 區間：下界寫 `gt` 或 `gte` 其中一個、上界寫 `lt` 或 `lte` 其中一個，至少一邊；端點是十進位字串；下界不能大於上界（11 §8）。 */
function intervalShape(value: Record<string, unknown>, at: string, add: Add): boolean {
	let ok = true
	for (const key of Object.keys(value)) {
		if (!INTERVAL_FIELDS.includes(key)) {
			add(jsonPointer(at, key), `${key} is not a bound; an interval has gt or gte, and lt or lte (11 §8).`)
			ok = false
		}
		else if (!isDecimalString(value[key])) {
			add(jsonPointer(at, key), `${key} is a decimal string such as "20000" (11 §8).`)
			ok = false
		}
	}
	if (Object.hasOwn(value, 'gt') && Object.hasOwn(value, 'gte')) {
		add(at, 'An interval has one lower bound: gt or gte, not both (11 §8).')
		ok = false
	}
	if (Object.hasOwn(value, 'lt') && Object.hasOwn(value, 'lte')) {
		add(at, 'An interval has one upper bound: lt or lte, not both (11 §8).')
		ok = false
	}
	if (!INTERVAL_FIELDS.some(key => Object.hasOwn(value, key))) {
		add(at, 'An interval has at least one bound: gt or gte, lt or lte (11 §8).')
		ok = false
	}
	const lower = value.gt ?? value.gte
	const upper = value.lt ?? value.lte
	if (ok && isDecimalString(lower) && isDecimalString(upper) && compareDecimals(lower, upper) > 0) {
		add(at, `The lower bound ${lower} is above the upper bound ${upper} (11 §8).`)
		ok = false
	}
	return ok
}

function outcomeValueMessage(value: unknown): string {
	return `${JSON.stringify(value)} is not an element ID: an output of operation outcomes stores the outcome's ID (D489); write_semantic_nodes also takes the outcome key and stores the ID.`
}

/** 一個值（不看型別）的寫法。 */
function valueShape(value: unknown, at: string, add: Add): boolean {
	if (atomShape(value)) return true
	add(at, `${JSON.stringify(value)} is not a value: write true or false, an enum value ID, or a decimal string (11 §8).`)
	return false
}

/** 一個 `then`：每個輸出都有一個值，不引用不存在的輸出；輸出的型別看得出來時合型別（包括範圍，11 §8〔推得：D241、D250〕）。 */
function then(value: unknown, path: string, outputs: ReadonlyMap<string, ValueType | undefined>, add: Add, outcomes: ReadonlySet<string>): void {
	if (value === undefined) {
		add(path, 'then is required: a value for every output (11 §8).')
		return
	}
	if (!isRecord(value)) {
		add(path, 'then maps every output ID to one value (11 §8).')
		return
	}
	for (const [output, entry] of Object.entries(value)) {
		const at = jsonPointer(path, output)
		if (!outputs.has(output)) {
			add(at, `${output} is not an output of this table (11 §8).`)
			continue
		}
		if (!valueShape(entry, at, add)) continue
		if (outcomes.has(output) && !isUuidV7(entry)) {
			add(at, outcomeValueMessage(entry))
			continue
		}
		const type = outputs.get(output)
		const problem = type ? valueProblem(entry, type, true) : undefined
		if (problem) add(at, `${problem} (11 §8).`)
	}
	for (const output of outputs.keys()) {
		if (!Object.hasOwn(value, output)) add(jsonPointer(path, output), `then gives no value for the output ${output}; every rule decides every output (11 §8).`)
	}
}

/** `{ output, values }`（deny）或 `{ event, output, values }`（guard）：輸出存在；值合輸出的型別（看得出來時）。 */
function outputValues(value: unknown, path: string, allowed: readonly string[], outputs: ReadonlyMap<string, ValueType | undefined>, add: Add, emptyAllowed: boolean, outcomes: ReadonlySet<string>): void {
	if (!isRecord(value)) {
		add(path, `This is an object with ${allowed.join(', ')} (11 §8).`)
		return
	}
	fields(value, path, allowed, add)
	const known = typeof value.output === 'string' && outputs.has(value.output)
	if (!known) add(jsonPointer(path, 'output'), `${JSON.stringify(value.output)} is not an output of this table (11 §8).`)
	const at = jsonPointer(path, 'values')
	if (!Array.isArray(value.values) || (!emptyAllowed && value.values.length === 0)) {
		add(at, emptyAllowed ? 'values is a list of output values (11 §8).' : 'values lists at least one output value (11 §8).')
		return
	}
	const type = known ? outputs.get(value.output as string) : undefined
	for (const [index, item] of value.values.entries()) {
		if (!valueShape(item, jsonPointer(at, index), add)) continue
		if (known && outcomes.has(value.output as string) && !isUuidV7(item)) {
			add(jsonPointer(at, index), outcomeValueMessage(item))
			continue
		}
		const problem = type ? valueProblem(item, type, true) : undefined
		if (problem) add(jsonPointer(at, index), `${problem} (11 §8).`)
	}
}

// ---- 讀取已經通過檢查的表 ----

/** 一格裡每個條件（陣列攤平）。 */
export function cellConditions(cell: StoredCell): readonly StoredCondition[] {
	return Array.isArray(cell) ? cell : [cell as StoredCondition]
}

/** 寫入時的正規化（D369）：儲存格、`then`、`deny.values`、`guards[].values` 的數值和輸出型別的範圍轉成正規形式。給已經通過檢查的表用。 */
export function normalizeDecisionTable(table: StoredDecisionTable): JsonObject {
	const number = (value: unknown): unknown => isDecimalString(value) ? canonicalExpressionDecimal(value) : value
	const condition = (value: StoredCondition): unknown => isRecord(value) ? Object.fromEntries(Object.entries(value).map(([bound, end]) => [bound, number(end)])) : number(value)
	const cell = (value: StoredCell): unknown => Array.isArray(value) ? value.map(item => condition(item as StoredCondition)) : condition(value as StoredCondition)
	const when = (value: StoredWhen | undefined) => value && Object.fromEntries(Object.entries(value).map(([column, entry]) => [column, cell(entry)]))
	const type = (value: StoredOutputType): unknown => {
		if (Object.hasOwn(value, 'noun') || Object.hasOwn(value, 'outcome')) return value
		const copy: Record<string, unknown> = { ...value }
		for (const key of ['min', 'max']) if (isDecimalString(copy[key])) copy[key] = canonicalExpressionDecimal(copy[key] as string)
		return copy
	}
	return {
		...table,
		outputs: table.outputs.map(output => ({ ...output, type: type(output.type) })),
		...(table.deny ? { deny: { ...table.deny, values: table.deny.values.map(number) } } : {}),
		rules: table.rules.map(rule => ({ ...rule, ...(rule.when ? { when: when(rule.when) } : {}), then: Object.fromEntries(Object.entries(rule.then).map(([output, value]) => [output, number(value)])) })),
		...(table.infeasible ? { infeasible: table.infeasible.map(item => ({ ...item, when: when(item.when) })) } : {}),
		...(table.guards ? { guards: table.guards.map(guard => ({ ...guard, values: guard.values.map(number) })) } : {}),
	} as unknown as JsonObject
}

/** 表裡指向其他資源的引用（衍生索引用），位置相對於 Rule。 */
export type DecisionTableReference = Readonly<{ path: string; kind: 'noun' | 'formula' | 'predicate' | 'output' | 'lifecycle' | 'typeNoun'; target: string }>

export function decisionTableReferences(table: unknown): readonly DecisionTableReference[] {
	if (!isRecord(table)) return []
	const found: DecisionTableReference[] = []
	if (Array.isArray(table.inputs)) {
		for (const [index, column] of table.inputs.entries()) {
			const source = isRecord(column) && isRecord(column.source) ? column.source : undefined
			if (!source) continue
			for (const kind of ['lifecycleId', 'noun', 'formula', 'predicate', 'output'] as const) {
				if (isUuidV7(source[kind])) found.push({ path: `/decisionTable/inputs/${index}/source/${kind}`, kind: kind === 'lifecycleId' ? 'lifecycle' : kind, target: source[kind] })
			}
		}
	}
	if (Array.isArray(table.outputs)) {
		for (const [index, output] of table.outputs.entries()) {
			if (isRecord(output) && isRecord(output.type) && isUuidV7(output.type.noun)) found.push({ path: `/decisionTable/outputs/${index}/type/noun`, kind: 'typeNoun', target: output.type.noun })
		}
	}
	return found
}

/** 表裡的理由（片段陣列）的位置，相對於 Rule（片段陣列的通用處理：`schema.ts` 的 `fragmentSlots`）。 */
export function decisionTableWhySlots(table: unknown): readonly Readonly<{ path: string; value: unknown }>[] {
	if (!isRecord(table)) return []
	const slots: { path: string; value: unknown }[] = []
	for (const field of ['rules', 'infeasible'] as const) {
		const items = table[field]
		if (!Array.isArray(items)) continue
		for (const [index, item] of items.entries()) if (isRecord(item) && Object.hasOwn(item, 'why')) slots.push({ path: `/decisionTable/${field}/${index}/why`, value: item.why })
	}
	return slots
}

/** 換掉表裡每一段理由（{@link decisionTableWhySlots} 的位置），回傳新的表（不改原本的物件）。 */
export function mapDecisionTableWhy(table: unknown, map: (value: unknown, path: string) => unknown): unknown {
	if (!isRecord(table)) return table
	const copy: Record<string, unknown> = { ...table }
	for (const field of ['rules', 'infeasible'] as const) {
		const items = copy[field]
		if (!Array.isArray(items)) continue
		copy[field] = items.map((item, index) => isRecord(item) && Object.hasOwn(item, 'why') ? { ...item, why: map(item.why, `/decisionTable/${field}/${index}/why`) } : item)
	}
	return copy
}
