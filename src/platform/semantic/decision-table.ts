import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic } from '../../domain/validation'
import { memberPathProblem } from './lifecycle'

/**
 * 決策表的格式和寫入時的檢查（P1-20；11 §2、§8，D235、D250）。決策表是 Rule 選填的內文（`decisionTable`），
 * statement 照樣必填、寫一句話的摘要（11 §8）。檔案是內部格式（D54），欄位名稱是實作的細節：
 *
 * | 欄位 | 內容 | 依據 |
 * | --- | --- | --- |
 * | `conditions[]` | `{ name, domain }`；引用 Lifecycle 時是 `{ name, lifecycleId, member? }`，`member` 是 member 路徑（從根往下的 member ID 陣列，根是 FSM 時省略），不寫 `domain` | 11 §8〔推得：D323、D324〕 |
 * | `outputs[]` | `{ name, domain }` | 11 §8 |
 * | `hitPolicy` | `unique`、`first`、`deny-overrides` | D235 |
 * | `deny` | 只有 deny-overrides 有、而且必填：`{ output, values }`，哪個輸出的哪些值算 deny | 11 §8 |
 * | `infeasible[]` | `{ when, why }`：宣告不可能的組合和理由 | 11 §8 |
 * | `rules[]` | `{ id, when, then }`；`when` 每個條件是單一值、值的陣列，或省略（任何值）；`then` 給每個輸出一個值 | 11 §8 |
 * | `guards[]` | condition Rule 用：`{ event, output, values }`，`event` 是事件元素的 ID，輸出是這些值時產生那個條件事件 | 11 §8、D232、D323 |
 *
 * - 值一律是不空的字串；引用 Lifecycle 的條件的值是狀態元素的 ID（D323：引用存 ID，MCP 寫 `key`，`batch.ts` 換成 ID）。domain 裡不能重複。名稱在
 *   `conditions`、`outputs` 各自不重複。
 * - **寫入時拒絕**（11 §2、§8，D250：表格本身看得出來的不一致）：`when` 用了不在 domain 裡的值、引用不存在的條件或輸出、
 *   domain 是空的、規則 ID 重複、deny-overrides 沒有指定 deny 值、`guards[]` 引用不存在的輸出或不在輸出 domain 裡的值、
 *   條件 domain 的笛卡兒積或條件、輸出、規則、不可能的組合、guard 的數量超過上限（{@link DECISION_TABLE_MAX_COMBINATIONS}）。`infeasible[].when` 和 `rules[].when` 同樣檢查；`then`
 *   的值不在輸出 domain 裡、少了某個輸出，也是表格本身的不一致（11 §2 的原則：資源本身看得出來的錯誤）。
 * - **引用 Lifecycle 的條件**：domain 是那個 member 目前的全部狀態，屬於另一個資源，寫入時只檢查 `when` 的值是元素 ID（不是 ID 的值在任何
 *   Lifecycle 裡都不存在，看這份資源就知道〔推得：11 §2、D323〕），不檢查是不是那台 FSM 的狀態，也不算進笛卡兒積；
 *   Lifecycle、member、狀態不存在照 D110 只產生診斷（11 §2 的例外，21 §2 的兩層解析），由檢查器（`decision-table-check.ts`）處理。
 *   Lifecycle 的 domain 讓組合數超過上限時，寫入已經成功，檢查器回報「檢查沒有完成」（照 11 §7.2 檢查預算的做法，D241）。
 * - `guards[].event` 是 Lifecycle 的條件事件元素的 ID，這裡只檢查格式。它要是同一條 Rule 的 condition 錨點的事件（寫入時拒絕，
 *   `anchors.ts` 的 `validateGuardAnchors`）；屬於哪個 Lifecycle、事件存不存在由那個錨點解析（P1-18）。事件 ID 在 Lifecycle 裡不重複，
 *   所以 D274 的同名歧義不再存在（D323）。
 */

export const DECISION_TABLE_HIT_POLICIES = Object.freeze(['unique', 'first', 'deny-overrides'] as const)
export type DecisionTableHitPolicy = typeof DECISION_TABLE_HIT_POLICIES[number]

/**
 * 寫入時的大小上限（11 §8「上限在實作時決定」），超過時拒絕（`semantic.decision_table_too_large`）。試作的兩張表最大是
 * 204 個組合、4 個條件、85 條規則，這些上限留了很大的空間；它們一起決定檢查器的成本上限（`decision-table-check.ts` 的
 * `analyzeDecisionTable`）：組合數 × 條件數 ×（規則數 + 不可能的組合數）/ 32 次位元運算，加上每個組合列出命中的規則
 * 和每個 guard 的位元計數，全滿時大約 10⁸ 次簡單運算（測試裡最大的表約一秒）。
 *
 * - 組合數：條件 domain 的笛卡兒積，只算表格自己寫的 domain（引用 Lifecycle 的條件在讀取時才算，見檢查器）。
 * - 條件、輸出、guard 各最多 64 個；規則、不可能的組合各最多 1,000 筆。
 */
export const DECISION_TABLE_MAX_COMBINATIONS = 10_000
export const DECISION_TABLE_MAX_CONDITIONS = 64
export const DECISION_TABLE_MAX_OUTPUTS = 64
export const DECISION_TABLE_MAX_RULES = 1_000
export const DECISION_TABLE_MAX_INFEASIBLE = 1_000
export const DECISION_TABLE_MAX_GUARDS = 64

/** 這些 domain 大小的笛卡兒積是否超過 {@link DECISION_TABLE_MAX_COMBINATIONS}；一超過就停，不會算出 Infinity。 */
export function exceedsCombinationCap(sizes: readonly number[]): boolean {
	if (sizes.includes(0)) return false
	let product = 1
	for (const size of sizes) {
		product *= size
		if (product > DECISION_TABLE_MAX_COMBINATIONS) return true
	}
	return false
}

export type DecisionTableValueCondition = Readonly<{ name: string; domain: readonly string[] }>
export type DecisionTableLifecycleCondition = Readonly<{ name: string; lifecycleId: string; member?: readonly string[] }>
export type DecisionTableCondition = DecisionTableValueCondition | DecisionTableLifecycleCondition
export type DecisionTableOutput = Readonly<{ name: string; domain: readonly string[] }>
/** 條件名稱 → 單一值或值的陣列；沒有列出的條件是任何值。 */
export type DecisionTableWhen = Readonly<Record<string, string | readonly string[]>>
export type DecisionTableRule = Readonly<{ id: string; when?: DecisionTableWhen; then: Readonly<Record<string, string>> }>
export type DecisionTableInfeasible = Readonly<{ when: DecisionTableWhen; why: string }>
export type DecisionTableGuard = Readonly<{ event: string; output: string; values: readonly string[] }>

export type DecisionTable = Readonly<{
	conditions: readonly DecisionTableCondition[]
	outputs: readonly DecisionTableOutput[]
	hitPolicy: DecisionTableHitPolicy
	deny?: Readonly<{ output: string; values: readonly string[] }>
	infeasible?: readonly DecisionTableInfeasible[]
	rules: readonly DecisionTableRule[]
	guards?: readonly DecisionTableGuard[]
}>

export function isLifecycleCondition(condition: DecisionTableCondition): condition is DecisionTableLifecycleCondition {
	return Object.hasOwn(condition, 'lifecycleId')
}

const TABLE_FIELDS = ['conditions', 'outputs', 'hitPolicy', 'deny', 'infeasible', 'rules', 'guards']

/**
 * 檢查 `holder.decisionTable`（Rule 上的選填欄位）本身；沒有這個欄位時通過。`path` 是 Rule 的 JSON pointer，
 * 回傳的診斷位置都在它底下。只讀這份內容，不讀其他資源（11 §2）。
 */
export function validateDecisionTableField(holder: Record<string, unknown>, path: string): readonly Diagnostic[] {
	if (!Object.hasOwn(holder, 'decisionTable')) return []
	return validateDecisionTable(holder.decisionTable, jsonPointer(path, 'decisionTable'))
}

/** 檢查一張決策表本身；`at` 是表格的 JSON pointer。回傳的診斷是空的就通過，之後可以當成 {@link DecisionTable} 使用。 */
export function validateDecisionTable(value: unknown, at: string): readonly Diagnostic[] {
	const issues: Diagnostic[] = []
	const add = (code: string, path: string, message: string) => issues.push({ code, path, message })
	if (!isRecord(value)) {
		add('semantic.invalid_value', at, 'decisionTable is an object with conditions, outputs, hitPolicy and rules (11 §8).')
		return issues
	}
	for (const key of Object.keys(value)) {
		if (!TABLE_FIELDS.includes(key)) add('semantic.unknown_field', jsonPointer(at, key), `${key} is not a field of a decision table.`)
	}

	// 條件：名稱不重複；一般條件的 domain 不空、值不重複；引用 Lifecycle 的條件不寫 domain（11 §8）。
	// 名稱 → domain；`lifecycle` 是引用 Lifecycle 的條件（值是狀態元素 ID），`null` 是 domain 本身已經回報錯誤的條件。
	const conditions = new Map<string, ReadonlySet<string> | null | 'lifecycle'>()
	const localSizes: number[] = []
	for (const [index, item] of list(value, 'conditions', at, add, DECISION_TABLE_MAX_CONDITIONS).entries()) {
		const path = jsonPointer(jsonPointer(at, 'conditions'), index)
		if (!isRecord(item)) {
			add('semantic.invalid_value', path, 'A condition is an object.')
			continue
		}
		const name = uniqueName(item, path, conditions, 'condition', add)
		if (Object.hasOwn(item, 'lifecycleId')) {
			fields(item, path, ['name', 'lifecycleId', 'member', 'domain'], add)
			if (Object.hasOwn(item, 'domain')) add('semantic.unknown_field', jsonPointer(path, 'domain'), 'A condition that names a Lifecycle has no domain of its own; its domain is the member\'s states (11 §8).')
			if (!isUuidV7(item.lifecycleId)) add('semantic.invalid_id', jsonPointer(path, 'lifecycleId'), 'lifecycleId is the Lifecycle\'s lowercase UUIDv7 internal ID (D57).')
			const memberProblem = Object.hasOwn(item, 'member') ? memberPathProblem(item.member) : undefined
			if (memberProblem !== undefined) add('semantic.invalid_value', jsonPointer(path, 'member'), `${memberProblem} Leave member out for a Lifecycle whose root is an FSM (11 §8).`)
			if (name !== undefined) conditions.set(name, 'lifecycle')
		}
		else {
			fields(item, path, ['name', 'domain'], add)
			const domain = domainOf(item, path, add)
			if (name !== undefined) conditions.set(name, domain ?? null)
			if (domain) localSizes.push(domain.size)
		}
	}

	const outputs = new Map<string, ReadonlySet<string> | null>()
	for (const [index, item] of list(value, 'outputs', at, add, DECISION_TABLE_MAX_OUTPUTS).entries()) {
		const path = jsonPointer(jsonPointer(at, 'outputs'), index)
		if (!isRecord(item)) {
			add('semantic.invalid_value', path, 'An output is an object.')
			continue
		}
		fields(item, path, ['name', 'domain'], add)
		const name = uniqueName(item, path, outputs, 'output', add)
		const domain = domainOf(item, path, add)
		if (name !== undefined) outputs.set(name, domain ?? null)
	}
	if (Array.isArray(value.outputs) && value.outputs.length === 0) add('semantic.required', jsonPointer(at, 'outputs'), 'A decision table has at least one output.')

	if (exceedsCombinationCap(localSizes))
		add('semantic.decision_table_too_large', jsonPointer(at, 'conditions'), `The conditions' domains make more than ${DECISION_TABLE_MAX_COMBINATIONS} combinations, the most a decision table may have (11 §8). Split the table or merge values.`)

	// hit policy 和 deny（11 §8：deny-overrides 另外指定哪個輸出的哪些值算 deny）。
	const hitPolicy = value.hitPolicy
	if (hitPolicy === undefined) add('semantic.required', jsonPointer(at, 'hitPolicy'), 'hitPolicy is required.')
	else if (!(DECISION_TABLE_HIT_POLICIES as readonly unknown[]).includes(hitPolicy))
		add('semantic.invalid_value', jsonPointer(at, 'hitPolicy'), `hitPolicy is one of ${DECISION_TABLE_HIT_POLICIES.join(', ')} (D235).`)
	if (hitPolicy === 'deny-overrides' && !Object.hasOwn(value, 'deny'))
		add('semantic.decision_table_missing_deny', jsonPointer(at, 'deny'), 'A deny-overrides table names which output values count as deny: deny: { output, values } (11 §8).')
	if (Object.hasOwn(value, 'deny')) {
		const path = jsonPointer(at, 'deny')
		if (hitPolicy !== 'deny-overrides') add('semantic.invalid_value', path, 'deny belongs only to a deny-overrides table.')
		else outputValues(value.deny, path, ['output', 'values'], outputs, 'semantic.decision_table_unknown_output', 'semantic.decision_table_value_outside_domain', add)
	}

	// 不可能的組合和規則：`when` 只能引用存在的條件，一般條件的值要在 domain 裡。
	if (Object.hasOwn(value, 'infeasible')) {
		for (const [index, item] of list(value, 'infeasible', at, add, DECISION_TABLE_MAX_INFEASIBLE).entries()) {
			const path = jsonPointer(jsonPointer(at, 'infeasible'), index)
			if (!isRecord(item)) {
				add('semantic.invalid_value', path, 'An infeasible entry is an object with when and why.')
				continue
			}
			fields(item, path, ['when', 'why'], add)
			if (item.when === undefined) add('semantic.required', jsonPointer(path, 'when'), 'when is required: the combination that cannot happen.')
			else when(item.when, jsonPointer(path, 'when'), conditions, add)
			if (!nonEmptyString(item.why)) add('semantic.required', jsonPointer(path, 'why'), 'why is required: the reason the combination cannot happen (11 §8).')
		}
	}
	const ruleIds = new Set<string>()
	for (const [index, item] of list(value, 'rules', at, add, DECISION_TABLE_MAX_RULES).entries()) {
		const path = jsonPointer(jsonPointer(at, 'rules'), index)
		if (!isRecord(item)) {
			add('semantic.invalid_value', path, 'A rule is an object with id, when and then.')
			continue
		}
		fields(item, path, ['id', 'when', 'then'], add)
		if (!nonEmptyString(item.id)) add('semantic.required', jsonPointer(path, 'id'), 'A rule has an id.')
		else if (ruleIds.has(item.id)) add('semantic.decision_table_duplicate_rule_id', jsonPointer(path, 'id'), `The rule id ${item.id} is used more than once in this table (11 §8).`)
		else ruleIds.add(item.id)
		if (item.when !== undefined) when(item.when, jsonPointer(path, 'when'), conditions, add)
		then(item.then, jsonPointer(path, 'then'), outputs, add)
	}

	if (Object.hasOwn(value, 'guards')) {
		for (const [index, item] of list(value, 'guards', at, add, DECISION_TABLE_MAX_GUARDS).entries()) {
			const path = jsonPointer(jsonPointer(at, 'guards'), index)
			outputValues(item, path, ['event', 'output', 'values'], outputs, 'semantic.decision_table_guard_unknown_output', 'semantic.decision_table_guard_value_outside_domain', add)
			if (isRecord(item) && !nonEmptyString(item.event)) add('semantic.required', jsonPointer(path, 'event'), 'event is the conditional event this guard produces (11 §8).')
			else if (isRecord(item) && !isUuidV7(item.event)) add('semantic.invalid_id', jsonPointer(path, 'event'), `${JSON.stringify(item.event)} is not an element ID: a guard names the event element by its ID (D323); write_semantic_nodes also takes the event key and stores the ID.`)
		}
	}
	return issues
}

// ---- 內部 ----

type Add = (code: string, path: string, message: string) => void

function nonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.trim() !== ''
}

function fields(value: Record<string, unknown>, path: string, allowed: readonly string[], add: Add): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) add('semantic.unknown_field', jsonPointer(path, key), `${key} is not a field here.`)
	}
}

/** 必填的陣列欄位；不是陣列時回報並當成空的；超過 `max` 筆時拒絕（大小上限，見 {@link DECISION_TABLE_MAX_COMBINATIONS}）。 */
function list(value: Record<string, unknown>, field: string, at: string, add: Add, max: number): readonly unknown[] {
	const item = value[field]
	if (item === undefined) {
		add('semantic.required', jsonPointer(at, field), `${field} is required.`)
		return []
	}
	if (!Array.isArray(item)) {
		add('semantic.invalid_value', jsonPointer(at, field), `${field} is a list.`)
		return []
	}
	if (item.length > max) add('semantic.decision_table_too_large', jsonPointer(at, field), `${field} has ${item.length} entries; a decision table has at most ${max} (11 §8). Split the table.`)
	return item
}

function uniqueName(item: Record<string, unknown>, path: string, seen: ReadonlyMap<string, unknown>, label: string, add: Add): string | undefined {
	if (!nonEmptyString(item.name)) {
		add('semantic.required', jsonPointer(path, 'name'), `A ${label} has a name.`)
		return undefined
	}
	if (seen.has(item.name)) {
		add('semantic.decision_table_duplicate_name', jsonPointer(path, 'name'), `The ${label} name ${item.name} is used more than once in this table.`)
		return undefined
	}
	return item.name
}

/** domain：不空的字串陣列、至少一個值、不重複（11 §2「domain 是空的」拒絕）。 */
function domainOf(item: Record<string, unknown>, path: string, add: Add): ReadonlySet<string> | undefined {
	const at = jsonPointer(path, 'domain')
	if (item.domain === undefined) {
		add('semantic.required', at, 'domain is required: the finite list of values (11 §8).')
		return undefined
	}
	if (!Array.isArray(item.domain)) {
		add('semantic.invalid_value', at, 'domain is a list of values.')
		return undefined
	}
	if (item.domain.length === 0) {
		add('semantic.decision_table_empty_domain', at, 'A domain has at least one value (11 §2).')
		return undefined
	}
	const values = new Set<string>()
	let ok = true
	for (const [index, entry] of item.domain.entries()) {
		if (!nonEmptyString(entry)) {
			add('semantic.invalid_value', jsonPointer(at, index), 'A domain value is non-empty text.')
			ok = false
		}
		else if (values.has(entry)) {
			add('semantic.decision_table_duplicate_value', jsonPointer(at, index), `${entry} is listed more than once in this domain.`)
			ok = false
		}
		else values.add(entry)
	}
	return ok ? values : undefined
}

/**
 * 一個 `when`：鍵是存在的條件；值是單一值或不空的值陣列；一般條件的值在 domain 裡；引用 Lifecycle 的條件的值是元素 ID（是不是那台 FSM
 * 的狀態照 D110，寫入時不查）。
 */
function when(value: unknown, path: string, conditions: ReadonlyMap<string, ReadonlySet<string> | null | 'lifecycle'>, add: Add): void {
	if (!isRecord(value)) {
		add('semantic.invalid_value', path, 'when maps condition names to a value or a list of values.')
		return
	}
	for (const [name, entry] of Object.entries(value)) {
		const at = jsonPointer(path, name)
		const domain = conditions.get(name)
		if (domain === undefined) {
			add('semantic.decision_table_unknown_condition', at, `${name} is not a condition of this table (11 §2).`)
			continue
		}
		const values = Array.isArray(entry) ? entry : [entry]
		if (Array.isArray(entry) && entry.length === 0) add('semantic.invalid_value', at, 'List at least one value, or leave the condition out to mean any value.')
		for (const [index, item] of values.entries()) {
			const itemPath = Array.isArray(entry) ? jsonPointer(at, index) : at
			if (!nonEmptyString(item)) add('semantic.invalid_value', itemPath, 'A condition value is non-empty text.')
			else if (domain === 'lifecycle') {
				if (!isUuidV7(item)) add('semantic.invalid_id', itemPath, `${JSON.stringify(item)} is not an element ID: a condition on a Lifecycle names states by their element IDs (D323); write_semantic_nodes also takes the state key and stores the ID.`)
			}
			else if (domain !== null && !domain.has(item)) add('semantic.decision_table_value_outside_domain', itemPath, `${item} is not in the domain of ${name} (11 §2).`)
		}
	}
}

/** 一個 `then`：每個輸出都有一個值，值在輸出的 domain 裡，不引用不存在的輸出。 */
function then(value: unknown, path: string, outputs: ReadonlyMap<string, ReadonlySet<string> | null>, add: Add): void {
	if (value === undefined) {
		add('semantic.required', path, 'then is required: a value for every output.')
		return
	}
	if (!isRecord(value)) {
		add('semantic.invalid_value', path, 'then maps every output name to one value.')
		return
	}
	for (const [name, entry] of Object.entries(value)) {
		const at = jsonPointer(path, name)
		const domain = outputs.get(name)
		if (domain === undefined) add('semantic.decision_table_unknown_output', at, `${name} is not an output of this table (11 §2).`)
		else if (!nonEmptyString(entry)) add('semantic.invalid_value', at, 'An output value is non-empty text.')
		else if (domain !== null && !domain.has(entry)) add('semantic.decision_table_value_outside_domain', at, `${entry} is not in the domain of ${name}.`)
	}
	for (const name of outputs.keys()) {
		if (!Object.hasOwn(value, name)) add('semantic.decision_table_missing_output', jsonPointer(path, name), `then gives no value for the output ${name}; every rule decides every output.`)
	}
}

/** `{ output, values }`（deny）或 `{ event, output, values }`（guard）：輸出存在，值不空、在輸出的 domain 裡。 */
function outputValues(value: unknown, path: string, allowed: readonly string[], outputs: ReadonlyMap<string, ReadonlySet<string> | null>, unknownCode: string, outsideCode: string, add: Add): void {
	if (!isRecord(value)) {
		add('semantic.invalid_value', path, `This is an object with ${allowed.join(', ')}.`)
		return
	}
	fields(value, path, allowed, add)
	const domain = nonEmptyString(value.output) ? outputs.get(value.output) : undefined
	if (!nonEmptyString(value.output)) add('semantic.required', jsonPointer(path, 'output'), 'output names an output of this table.')
	else if (domain === undefined) add(unknownCode, jsonPointer(path, 'output'), `${value.output} is not an output of this table (11 §2).`)
	const at = jsonPointer(path, 'values')
	if (!Array.isArray(value.values) || value.values.length === 0) {
		add('semantic.required', at, 'values lists at least one output value.')
		return
	}
	for (const [index, item] of value.values.entries()) {
		if (!nonEmptyString(item)) add('semantic.invalid_value', jsonPointer(at, index), 'An output value is non-empty text.')
		else if (domain !== undefined && domain !== null && !domain.has(item)) add(outsideCode, jsonPointer(at, index), `${item} is not in the domain of ${String(value.output)} (11 §2).`)
	}
}
