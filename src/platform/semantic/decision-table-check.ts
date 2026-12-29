import { analyzeDecisionTable, defineDecisionTable, type DecisionTable, type DecisionTableAnalysis, type ValidatedDecisionTable } from 'bedrock/decision'

import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import {
	cellConditions,
	cellProblems,
	columnSourceKind,
	columnSourceTarget,
	isAbsence,
	isOutcomeType,
	localDefinitionTypes,
	validateDecisionTable,
	valueProblem,
	type StoredCell,
	type StoredColumn,
	type StoredDecisionTable,
	type StoredInput,
	type StoredOutput,
	type StoredValue,
	type StoredWhen,
	type ValueType,
} from './decision-table'
import { crossModelCheck, type CrossModelView } from './cross-model-check'
import { compileDecisionTable, compiledName, compileWhen, idOf, sameValue, storedInputs, storedRegion, storedValue, type StoredRegion } from './decision-table-compile'
import { formulaValueType } from './expression-compile'
import { ExpressionWorld, worldFromSource, worldOutputs } from './expression-world'
import { lifecycleDomainResolver } from './lifecycle-check'
import type { LifecycleModel } from './lifecycle-model'
import { readSemanticNode, type SemanticSource } from './nodes'
import { compiledNamesToIds, decisionScalar, isDecisionScalar, requiredType, type StoredNounType, type StoredScalarType } from './noun-type'
import { decidingOperations, OPERATION_COLUMN_DISPLAY, operationColumnOf, rowOperations } from './operation-table'

/**
 * 決策表的檢查（W-03e；11 §8，D235、D241、D250、D263、D326、D343）：引用解析之後編譯成 `bedrock/decision` 的決策表（`decision-table-compile.ts`），
 * 用 bedrock 的方塊代數分析（`analyzeDecisionTable`），結果換回欄、規則的 ID 和顯示名稱。P1-20 的笛卡兒積檢查和組合數上限拿掉（D326）。
 *
 * **解析**（validate 的 error，11 §8「validate 的 error」〔推得：D110、D257〕；21 §2 的兩層解析）：
 *
 * | 診斷 | 等級 | 什麼時候 |
 * | --- | --- | --- |
 * | `decision_table.source_missing` | error | 欄的來源或輸出的 `{ noun }` 不存在 |
 * | `decision_table.source_kind` | error | 種類不對（不是名詞、公式、Predicate，或名詞沒有型別、是 list） |
 * | `decision_table.source_deleted` | warning | 來源已軟刪除（公式和 Predicate 是所在的 Rule 實際上已刪除）；照樣分析 |
 * | `decision_table.lifecycle_missing`、`member_missing` | error | 欄引用的 Lifecycle、member 不存在 |
 * | `decision_table.lifecycle_deleted` | warning | Lifecycle 已軟刪除；照樣分析 |
 * | `decision_table.state_missing` | error（Lifecycle 已軟刪除時 warning） | 儲存格的狀態不是那台 FSM 的狀態 |
 * | `decision_table.cell_type` | error | 儲存格不合欄的型別：不在來源的 enum 裡、數值欄寫了非數值、非數值欄寫了區間、端點或單一值不在格點上（範圍外的值不算）、一定有值的欄寫了 `absent`（D498 (1)） |
 * | `decision_table.value_type` | error | 輸出寫 `{ noun }` 時，`then`、`deny.values`、`guards[].values` 的值不合那個型別（包括範圍） |
 * | `decision_table.outcome_missing` | error | 結果的輸出（`{ outcome: true }`，D489 (2)）的值不是那一列的操作的結果（`deny.values`、`guards[].values`：不是錨定的操作的結果） |
 *
 * 操作欄（`{ operation: true }`）的值域是這條 Rule 的 `condition`、`permission` 錨點錨定的操作，結果的輸出的值域是那些操作的結果（enum，顯示寫 `key`）。錨定的操作不存在、
 * 種類不對時由錨點報（`anchor.operation_*`），這張表不另外報、也不編譯。
 *
 * 有 error 時不編譯（不分析）；只有 warning 時照樣分析，但儲存格寫了 Lifecycle 已經沒有的狀態時（Lifecycle 已軟刪除，只是 warning）也不編譯：那個值不在
 * bedrock 的值域裡。通過這些檢查的表編譯之後一定 define 得過（11 §8〔推得：D250、D343〕），
 * define 沒過是實作的錯誤（`decision_table.compile_failed`）。
 *
 * **分析**（D241 的建議性診斷，`level: 'advisory'`，不擋寫入和 merge）：
 * - 缺口（`decision_table.gap`，每個方塊一筆）、重疊（`overlap`，unique 下輸出相同，依那組規則分組）、矛盾（`contradiction`，依 hit policy，
 *   依那組規則分組）、到不了的規則（`unreachable_rule`）、在這個 hit policy 下不會生效的規則（`ineffective_rule`），意思照 11 §8
 *   「重疊和矛盾照 hit policy 的意思判斷」〔推得：D235〕，由 bedrock 的原生語意算（D326）。每一種最多列 {@link DECISION_TABLE_FINDING_LIST_LIMIT} 筆。
 * - **guard**（11 §8〔推得：D250、D263、D365〕，D232、D235）：每一筆 guard 看 bedrock 回傳的那個輸出的值區域（依值的集合分組）：集合 ⊆ `values`
 *   的區域產生條件事件，集合和 `values` 沒有交集的區域不產生，其他區域兩邊都不算。至少一個區域產生、一個區域不產生；沒有產生的區域是
 *   `guard_never_occurs`，沒有不產生的區域是 `guard_always_occurs`。
 * - **預算**（11 §8〔推得：D312、D326〕，§7.4）：方塊代數超過預算時（`fallback`）bedrock 改用 solver 判斷有沒有缺口和矛盾並附一個見證，
 *   有的時候照樣列 `gap`、`contradiction`（附見證）；solver 也超過預算時（`incomplete`）不知道的那一項是檢查沒有完成。兩種情形下
 *   bedrock 沒有算完的區域（重疊、不會生效的規則、輸出的值區域）都沒有結果，guard 也就沒有檢查，所以另外列一筆
 *   `decision_table.check_incomplete`，寫明哪些沒有檢查；已經算完的到不了的規則照列。
 * - **跨模型的檢查**（P1-33，`cross-model-check.ts`；11 §7.4、§8〔共識：D263、D282、D579〕）：條件引用 Lifecycle 的表，缺口只回報可達的組合，已軟刪除的 Lifecycle 看宣告的全部狀態
 *   （分析結果的 `gap`、`gaps` 換成只算可達組合的，照宣告的狀態算的留在 `reachable.declared`）；guard 在可達、而且條件事件可以發生的快照上
 *   永遠不成立或永遠成立時各列一筆（`guard_never_occurs_reachable`、`guard_always_occurs_reachable`；表本身就已經永遠（不）產生的不重複列）。
 *   矛盾、重疊、到不了和不會生效的規則、輸出的值區域照舊用宣告的狀態算（D263 只講缺口和 guard）。可達快照列不完或排除之後的分析超過預算時
 *   列一筆 `decision_table.reachable_check_incomplete`，照宣告的狀態算的結果照舊（11 §7.2）。解析器沒有給 Lifecycle 的模型時不做。
 * - **種類**（`kind`，11 §7.4，D265；歸屬照 D276，P1-16 的 `readiness` 依它分 `blocking`、`advisory`）：缺口、到不了的規則、不會生效的
 *   規則是未完成（`unfinished`）；矛盾是已知矛盾（`knownContradiction`）；輸出一致的重疊只是資訊（`information`）；`check_incomplete`
 *   是檢查沒有完成（`checkIncomplete`）；`more_findings` 和它省略的那一種相同。guard 的兩個診斷：表沒有缺口也沒有矛盾時是已知矛盾，
 *   還有缺口或矛盾時是未完成（那些輸入兩邊都不算，補完之後結果會變；D388）。可達快照上的兩個 guard 診斷是已知矛盾（D276），同一個讀法：
 *   那一段值域裡還有缺口或矛盾時是未完成〔推得：D276、D388〕；`reachable_check_incomplete` 是檢查沒有完成。
 *
 * **改 `key` 不改變結果**（D337、D343）：編譯名稱是 ID 衍生的名稱，分析結果（{@link DecisionTableAnalysisView}）是 ID 的寫法；只有診斷的
 * 訊息顯示欄、值的名稱。
 */

/** 檢查結果的等級：表格本身不合法（只會出現在繞過服務的檔案）、validate 的 error 和 warning、D241 的建議性診斷。 */
export type DecisionTableFindingLevel = 'invalid' | 'error' | 'warning' | 'advisory'
/** `kind` 是 readiness 診斷的種類（D265、D276，見檔頭「種類」），只有建議性診斷才有。 */
export type DecisionTableFinding = Diagnostic & Readonly<{ level: DecisionTableFindingLevel; target?: string; kind?: DiagnosticKind }>

/** 欄引用的 Lifecycle：`member` 是 member 路徑（member ID 陣列，根是 FSM 時沒有，11 §7.2）。 */
export type LifecycleConditionRef = Readonly<{ lifecycleId: string; member?: readonly string[] }>
/**
 * Lifecycle 欄的解析：找到時是那個 member 目前的全部狀態（狀態元素 ID；`label` 給訊息顯示狀態的 `key`，`display` 是欄的顯示名稱：member
 * 的 `key` 路徑，根是 FSM 時是根機器的 `key`）；Lifecycle 不存在或 member 不存在（21 §2 的兩層解析）。`model` 是那份 Lifecycle 的模型，有給時
 * 才做跨模型的檢查（P1-33：缺口和 guard 只看可達的組合）。
 */
export type LifecycleDomainResolution =
	| Readonly<{ status: 'found'; deleted: boolean; states: readonly string[]; label?: (state: string) => string; display?: string; model?: LifecycleModel }>
	| Readonly<{ status: 'lifecycle_missing' }>
	/** `deleted`：Lifecycle 已軟刪除；這時 member、狀態不存在也只算「已軟刪除」（11 §7.4〔推得：D110〕）。 */
	| Readonly<{ status: 'member_missing'; deleted?: boolean; member?: string }>
export type LifecycleDomainResolver = (ref: LifecycleConditionRef) => LifecycleDomainResolution | Promise<LifecycleDomainResolution>

/** 一律不存在的解析（沒有 Lifecycle 可以讀時）。 */
export const NO_LIFECYCLES: LifecycleDomainResolver = () => ({ status: 'lifecycle_missing' })

/**
 * 檢查看到的 Workspace：名詞、公式、Predicate（{@link ExpressionWorld}）和 Lifecycle 欄的解析。`rule` 是持有這張表的 Rule：讀同一條 Rule 的公式、
 * Predicate 時，Rule 自己已刪除不另外算「來源已軟刪除」（Rule 本身的降級照 D257、D376）。
 */
export type DecisionTableContext = Readonly<{ world: ExpressionWorld; lifecycles: LifecycleDomainResolver; rule?: string }>

/** 沒有其他資源的 Workspace（只有這條 Rule）。 */
export function soloContext(ruleId: string, ruleData: JsonObject, lifecycles: LifecycleDomainResolver = NO_LIFECYCLES): DecisionTableContext {
	return { world: new ExpressionWorld([{ kind: 'rule', id: ruleId, deleted: false, data: ruleData }]), lifecycles, rule: ruleId }
}

/** 一個解析好的欄：型別、顯示名稱、值的顯示和來源是否已軟刪除。`model` 是 Lifecycle 欄的模型（解析器有給時）。 */
export type ResolvedColumn = Readonly<{ id: string; kind: ReturnType<typeof columnSourceKind>; target: string; display: string; type: ValueType; deleted: boolean; label: (value: StoredInput) => string; model?: LifecycleModel }>
export type ResolvedOutput = Readonly<{ id: string; key: string; type: ValueType; label: (value: StoredValue) => string }>

/** 一種診斷最多列出幾筆，其餘合成一筆 `decision_table.more_findings`。 */
export const DECISION_TABLE_FINDING_LIST_LIMIT = 100

/** guard 的結果：產生和不產生條件事件的區域（欄 ID 的寫法）。 */
export type DecisionTableGuardResult = Readonly<{ index: number; event: string; output: string; occurs: StoredRegion; absent: StoredRegion }>

/** 分析結果，以 ID 寫（改 `key` 不改變）。`fallback`、`incomplete` 時只有 bedrock 已經算完的部分。 */
export type DecisionTableAnalysisView = Readonly<{
	status: 'complete' | 'fallback' | 'incomplete'
	boxes: number
	gap: Existence
	contradiction: Existence
	possible?: StoredRegion
	unreachable?: readonly string[]
	gaps?: StoredRegion
	overlaps?: readonly Readonly<{ rules: readonly string[]; region: StoredRegion }>[]
	contradictions?: readonly Readonly<{ rules: readonly string[]; region: StoredRegion }>[]
	ineffective?: readonly string[]
	rules?: readonly Readonly<{ id: string; matches: StoredRegion; decides?: StoredRegion }>[]
	outputs?: Readonly<Record<string, readonly Readonly<{ values: readonly StoredValue[]; region: StoredRegion }>[]>>
	guards?: readonly DecisionTableGuardResult[]
	/** 跨模型的檢查（P1-33，`cross-model-check.ts`）：表有 Lifecycle 欄、解析器有給模型時才有。`complete` 時 `gap`、`gaps` 只算可達的組合。 */
	reachable?: CrossModelView
}>
export type Existence = Readonly<{ exists: true; witness: Readonly<Record<string, StoredInput>> }> | Readonly<{ exists: false }> | Readonly<{ exists: 'unknown' }>

/** 編譯好的表（給檢查、試算和行為差異用）。 */
export type CompiledDecisionTable = Readonly<{ table: StoredDecisionTable; columns: readonly ResolvedColumn[]; outputs: readonly ResolvedOutput[]; bedrock: DecisionTable; handle: ValidatedDecisionTable }>

export type DecisionTableCheck = Readonly<{
	findings: readonly DecisionTableFinding[]
	/** 引用都解析得到、編譯成功時才有。 */
	compiled?: CompiledDecisionTable
	analysis?: DecisionTableAnalysisView
}>

/**
 * 解析和編譯一張（已經通過寫入時檢查的）表，不分析。`ruleId` 是持有它的 Rule（同一條 Rule 的公式和 Predicate 在 `context.world` 裡）。
 * `at` 是表格的 JSON pointer（診斷的位置在它底下）。
 */
export async function compileForCheck(table: StoredDecisionTable, context: DecisionTableContext, at = ''): Promise<DecisionTableCheck> {
	const findings: DecisionTableFinding[] = []
	const add = (level: DecisionTableFindingLevel, code: string, path: string, message: string, target?: string) => findings.push({ level, code, path, message, ...(target ? { target } : {}) })
	const world = context.world
	const columns: ResolvedColumn[] = []
	let resolved = true
	const enumLabel = (value: StoredValue) => typeof value === 'string' ? world.enumValue(value)?.value ?? value : String(value)
	for (const [index, column] of table.inputs.entries()) {
		const path = jsonPointer(jsonPointer(jsonPointer(at, 'inputs'), index), 'source')
		const result = await resolveColumn(column, context, path, add)
		if (result) columns.push(result)
		else resolved = false
	}
	const outputs: ResolvedOutput[] = []
	// 結果的輸出（D489 (2)）：值域是錨定的操作的結果。
	const deciding = decidingOperations(context.rule === undefined ? undefined : world.rule(context.rule)?.data.anchors)
	const outcomeOutputs = new Set(table.outputs.filter(output => isOutcomeType(output.type)).map(output => output.id))
	for (const [index, output] of table.outputs.entries()) {
		const path = jsonPointer(jsonPointer(jsonPointer(at, 'outputs'), index), 'type')
		if (outcomeOutputs.has(output.id)) {
			if (deciding.length === 0 || deciding.some(id => !world.operation(id))) {
				resolved = false
				continue
			}
			const outcomes = deciding.flatMap(id => world.operation(id)!.outcomes)
			outputs.push({ id: output.id, key: output.key, type: { type: 'enum', values: outcomes.map(outcome => ({ id: outcome.id, value: outcome.key })) }, label: value => typeof value === 'string' ? world.outcome(value)?.outcome.key ?? value : String(value) })
			continue
		}
		const type = resolveOutputType(output, world, path, add)
		if (type) outputs.push({ id: output.id, key: output.key, type, label: enumLabel })
		else resolved = false
	}
	if (!resolved) return { findings }

	// 儲存格和輸出的值（牽涉其他資源的型別，11 §8「validate 的 error」）。
	const byColumn = new Map(columns.map(column => [column.id, column]))
	const cells = (when: StoredWhen | undefined, path: string) => {
		for (const [columnId, cell] of Object.entries(when ?? {})) {
			const column = byColumn.get(columnId)!
			const cellAt = jsonPointer(path, columnId)
			if (column.type.type === 'states') {
				const states = column.type.states
				for (const [position, state] of cellConditions(cell as StoredCell).entries()) {
					if (typeof state === 'string' && !states.includes(state))
						add(column.deleted ? 'warning' : 'error', 'decision_table.state_missing', Array.isArray(cell) ? jsonPointer(cellAt, position) : cellAt, `${column.label(state)} is not a state of the FSM that the column ${column.display} reads (D110).`, state)
				}
				continue
			}
			for (const problem of cellProblems(cell, column.type, cellAt)) add('error', 'decision_table.cell_type', problem.path, `${problem.message}; the column ${column.display} reads ${describeSource(column)} (11 §8, D110).`)
		}
	}
	for (const [index, item] of (table.infeasible ?? []).entries()) cells(item.when, jsonPointer(jsonPointer(jsonPointer(at, 'infeasible'), index), 'when'))
	for (const [index, rule] of table.rules.entries()) cells(rule.when, jsonPointer(jsonPointer(jsonPointer(at, 'rules'), index), 'when'))
	const outputById = new Map(outputs.map(output => [output.id, output]))
	const nounOutputs = new Set(table.outputs.filter(output => Object.hasOwn(output.type, 'noun')).map(output => output.id))
	const values = (output: string, list: readonly StoredValue[], path: (position: number) => string) => {
		if (!nounOutputs.has(output)) return
		for (const [position, value] of list.entries()) {
			const problem = valueProblem(value, outputById.get(output)!.type, true)
			if (problem) add('error', 'decision_table.value_type', path(position), `${problem}; the output ${outputById.get(output)!.key} takes the type of its noun (11 §8, D110).`)
		}
	}
	for (const [index, rule] of table.rules.entries()) {
		for (const [output, value] of Object.entries(rule.then)) values(output, [value], () => jsonPointer(jsonPointer(jsonPointer(jsonPointer(at, 'rules'), index), 'then'), output))
	}
	if (table.deny) values(table.deny.output, table.deny.values, position => jsonPointer(jsonPointer(jsonPointer(at, 'deny'), 'values'), position))
	for (const [index, guard] of (table.guards ?? []).entries()) values(guard.output, guard.values, position => jsonPointer(jsonPointer(jsonPointer(jsonPointer(at, 'guards'), index), 'values'), position))
	// 結果的輸出的值（D489 (2)）：是那一列的操作的結果（錨在好幾個操作上時每一列只對到一個操作，寫入時檢查）；`deny`、guard 是錨定的操作的結果。
	if (outcomeOutputs.size > 0) {
		const opColumn = operationColumnOf(table)
		const operationKey = (id: string) => { const value = world.operation(id)?.data.key; return typeof value === 'string' ? value : id }
		const outcomeOf = (operations: readonly string[], value: StoredValue) => operations.some(id => world.operation(id)?.outcomes.some(outcome => outcome.id === value))
		const shown = (value: StoredValue) => typeof value === 'string' ? world.outcome(value) ? `${world.outcome(value)!.outcome.key} (an outcome of ${operationKey(world.outcome(value)!.operation)})` : value : String(value)
		for (const [index, rule] of table.rules.entries()) {
			const operations = rowOperations(rule.when, opColumn, deciding)
			for (const [output, value] of Object.entries(rule.then)) {
				if (!outcomeOutputs.has(output) || outcomeOf(operations, value)) continue
				add('error', 'decision_table.outcome_missing', jsonPointer(jsonPointer(jsonPointer(jsonPointer(at, 'rules'), index), 'then'), output), `${shown(value)} is not an outcome of ${operations.map(operationKey).join(', ')}, the operation this rule decides; write one of its outcomes (11 §7.3, D489).`, typeof value === 'string' ? value : undefined)
			}
		}
		const listed = (output: string, list: readonly StoredValue[], path: (position: number) => string) => {
			if (!outcomeOutputs.has(output)) return
			for (const [position, value] of list.entries()) if (!outcomeOf(deciding, value)) add('error', 'decision_table.outcome_missing', path(position), `${shown(value)} is not an outcome of the operations this Rule anchors as condition or permission (${deciding.map(operationKey).join(', ')}) (11 §7.3, D489).`, typeof value === 'string' ? value : undefined)
		}
		if (table.deny) listed(table.deny.output, table.deny.values, position => jsonPointer(jsonPointer(jsonPointer(at, 'deny'), 'values'), position))
		for (const [index, guard] of (table.guards ?? []).entries()) listed(guard.output, guard.values, position => jsonPointer(jsonPointer(jsonPointer(jsonPointer(at, 'guards'), index), 'values'), position))
	}
	// 有 error，或儲存格寫了 Lifecycle 已經沒有的狀態（Lifecycle 已軟刪除時只是 warning）時不編譯：bedrock 的值域裡沒有那個狀態。
	if (findings.some(finding => finding.level === 'error' || finding.code === 'decision_table.state_missing')) return { findings }

	const bedrock = compileDecisionTable(table, columns, outputs)
	const defined = defineDecisionTable(bedrock)
	// 工作量用完（型別比寫入時的最壞情形還大，例如狀態非常多的 Lifecycle 欄）：檢查沒有完成，不是編譯器的錯誤（11 §7.4）。
	if (!defined.valid && defined.status === 'unverified') {
		add('advisory', 'decision_table.check_incomplete', at, `The compiled decision table is too large for the checker (${defined.diagnostics.map(item => compiledNamesToIds(item.message)).join('; ')}), so it was not checked (11 §7.4, §8).`)
		return { findings }
	}
	if (!defined.valid) {
		for (const diagnostic of defined.diagnostics) add('error', 'decision_table.compile_failed', at, `The compiled decision table was refused (${diagnostic.code}: ${compiledNamesToIds(diagnostic.message)}); this is a bug in the compiler, the table passed the checks that should make it valid (11 §8).`)
		return { findings }
	}
	return { findings, compiled: { table, columns, outputs, bedrock, handle: defined.data } }
}

/**
 * 沒有編譯結果時的原因（試算、行為差異用）：表太大、檢查沒有完成時是 `decision_table.check_incomplete`（表編譯得出來，只是 bedrock 的檢查用完
 * 工作量）；有 error 時是那個 error；其他是編譯不出來。
 */
export function uncompiledReason(findings: readonly DecisionTableFinding[]): Readonly<{ code: string; message: string }> {
	const incomplete = findings.find(finding => finding.code === 'decision_table.check_incomplete')
	if (incomplete) return { code: incomplete.code, message: incomplete.message }
	const problem = findings.find(finding => finding.level === 'error' || finding.level === 'invalid')
	return problem ? { code: problem.code, message: problem.message } : { code: 'decision_table.not_compiled', message: 'The decision table does not compile; validate reports why.' }
}

async function resolveColumn(column: StoredColumn, context: DecisionTableContext, path: string, add: (level: DecisionTableFindingLevel, code: string, path: string, message: string, target?: string) => void): Promise<ResolvedColumn | undefined> {
	const world = context.world
	const kind = columnSourceKind(column.source)
	const target = columnSourceTarget(column.source)
	const enumLabel = (value: StoredInput) => typeof value === 'string' ? world.enumValue(value)?.value ?? value : typeof value === 'object' ? NO_VALUE_TEXT : String(value)
	if (kind === 'operation') {
		// 操作欄（D489 (2)）：值域是錨定的操作；錨定的操作不存在或種類不對時由錨點報，這裡不編譯。
		const operations = decidingOperations(context.rule === undefined ? undefined : world.rule(context.rule)?.data.anchors)
		if (operations.length === 0 || operations.some(id => !world.operation(id))) return undefined
		const key = (id: string) => { const value = world.operation(id)?.data.key; return typeof value === 'string' ? value : id }
		return { id: column.id, kind, target, display: OPERATION_COLUMN_DISPLAY, type: { type: 'enum', values: operations.map(id => ({ id, value: key(id) })) }, deleted: false, label: value => typeof value === 'string' ? key(value) : String(value) }
	}
	if (kind === 'lifecycle') {
		const source = column.source as Readonly<{ lifecycleId: string; member?: readonly string[] }>
		const ref: LifecycleConditionRef = source.member === undefined ? { lifecycleId: target } : { lifecycleId: target, member: source.member }
		const result = await context.lifecycles(ref)
		const at = jsonPointer(path, 'lifecycleId')
		if (result.status === 'lifecycle_missing') {
			add('error', 'decision_table.lifecycle_missing', at, `The column reads the Lifecycle ${target}, which does not exist (D110).`, target)
			return undefined
		}
		if (result.status === 'member_missing') {
			if (result.deleted === true) add('warning', 'decision_table.lifecycle_deleted', at, `The column reads the Lifecycle ${target}, which is deleted${source.member === undefined ? '' : ` (and has no member ${result.member ?? source.member.join('.')})`} (D110).`, target)
			else add('error', 'decision_table.member_missing', jsonPointer(path, 'member'), source.member === undefined ? `The column reads the Lifecycle ${target} without a member path, but that Lifecycle's root is a composition; name the member path down to an FSM (11 §8, D110).` : `The column reads the member path ${result.member ?? source.member.join('.')}, which does not lead to an FSM of the Lifecycle ${target} (D110).`, target)
			return undefined
		}
		if (result.deleted) add('warning', 'decision_table.lifecycle_deleted', at, `The column reads the Lifecycle ${target}, which is deleted (D110).`, target)
		const label = result.label
		return { id: column.id, kind, target, display: result.display ?? column.id, type: { type: 'states', states: result.states }, deleted: result.deleted, label: value => typeof value === 'string' && label ? label(value) : String(value), ...(result.model ? { model: result.model } : {}) }
	}
	const at = jsonPointer(path, kind)
	if (kind === 'output') {
		// 另一張決策表的輸出（D468）：值域是那個輸出的型別（每張表各自檢查，交接的假設說明照舊）。循環由依賴圖報（`definition-graph.ts`）。
		const output = worldOutputs(world).get(target)
		if (!output) {
			const other = world.noun(target) ? 'noun' : world.definition(target)?.kind
			if (other) add('error', 'decision_table.source_kind', at, `${target} is a ${other}, not a decision table output; write { ${other}: … } to read it (11 §8).`, target)
			else add('error', 'decision_table.source_missing', at, `The column reads the decision table output ${target}, which does not exist in this change set (D110, D468).`, target)
			return undefined
		}
		const type = decisionScalar(output.type)
		if (!type) {
			add('error', 'decision_table.source_kind', at, `The decision table output ${target} has no type that resolves, so the column has no type (11 §8, D468).`, target)
			return undefined
		}
		if (output.table.deleted && output.table.rule !== context.rule) add('warning', 'decision_table.source_deleted', at, `The column reads the decision table output ${target}, whose Rule is deleted (D58, D110).`, target)
		return { id: column.id, kind, target, display: `${output.table.key}.${output.key}`, type, deleted: output.table.deleted, label: enumLabel }
	}
	if (kind === 'noun') {
		const noun = world.noun(target)
		if (!noun) {
			const other = world.definition(target)
			if (other) add('error', 'decision_table.source_kind', at, `${target} is a ${other.kind}, not a noun; write { ${other.kind}: … } to read it (11 §8).`, target)
			else add('error', 'decision_table.source_missing', at, `The column reads the noun ${target}, which does not exist in this change set (D110).`, target)
			return undefined
		}
		if (!noun.type) {
			add('error', 'decision_table.source_kind', at, `The column reads the noun ${target}, which has no type; a decision table column reads a noun with a scalar type (11 §8).`, target)
			return undefined
		}
		if (noun.type.type === 'list') {
			add('error', 'decision_table.source_kind', at, `The column reads the list noun ${target}; a decision table column reads a scalar (11 §8, 21 §2).`, target)
			return undefined
		}
		if (!isDecisionScalar(noun.type)) {
			add('error', 'decision_table.source_kind', at, notDecisionScalar(`The column reads the noun ${target}`, noun.type), target)
			return undefined
		}
		if (noun.deleted) add('warning', 'decision_table.source_deleted', at, `The column reads the noun ${target}, which is deleted (D58, D110).`, target)
		return { id: column.id, kind, target, display: world.keyOf(target) ?? target, type: noun.type, deleted: noun.deleted, label: enumLabel }
	}
	const definition = world.definition(target)
	if (!definition || definition.kind !== kind) {
		if (definition || world.noun(target)) add('error', 'decision_table.source_kind', at, `${target} is a ${definition?.kind ?? 'noun'}, not a ${kind}; write { ${definition?.kind ?? 'noun'}: … } to read it (11 §8).`, target)
		else add('error', 'decision_table.source_missing', at, `The column reads the ${kind} ${target}, which does not exist in this change set (D110).`, target)
		return undefined
	}
	const type: StoredNounType | undefined = kind === 'predicate' ? { type: 'boolean' } : formulaValueType(world, definition.element.formula!)
	if (!type) {
		add('error', 'decision_table.source_kind', at, `The formula ${target} has no scalar type that resolves (its type noun is missing or has no type), so the column has no type (11 §8).`, target)
		return undefined
	}
	if (!isDecisionScalar(type)) {
		add('error', 'decision_table.source_kind', at, notDecisionScalar(`The column reads the formula ${target}`, type), target)
		return undefined
	}
	if (definition.deleted && definition.rule !== context.rule) add('warning', 'decision_table.source_deleted', at, `The column reads the ${kind} ${target}, whose Rule is deleted (D58, D110).`, target)
	return { id: column.id, kind, target, display: definition.element.key, type, deleted: definition.deleted, label: enumLabel }
}

function resolveOutputType(output: StoredOutput, world: ExpressionWorld, path: string, add: (level: DecisionTableFindingLevel, code: string, path: string, message: string, target?: string) => void): ValueType | undefined {
	// 每一列都給每個輸出一個值：沿用可以不給的名詞的型別時也一定有值（D498 (1)）。
	if (!Object.hasOwn(output.type, 'noun')) return decisionScalar(output.type as StoredScalarType)
	const target = (output.type as Readonly<{ noun: string }>).noun
	const at = jsonPointer(path, 'noun')
	const noun = world.noun(target)
	if (!noun) {
		add('error', world.definition(target) ? 'decision_table.source_kind' : 'decision_table.source_missing', at, world.definition(target) ? `${target} is a ${world.definition(target)!.kind}, not a noun; an output type takes a scalar noun (11 §8).` : `The output type names the noun ${target}, which does not exist in this change set (D110).`, target)
		return undefined
	}
	if (!noun.type || noun.type.type === 'list') {
		add('error', 'decision_table.source_kind', at, `The output type names the noun ${target}, which ${noun.type ? 'is a list' : 'has no type'}; an output type takes a scalar noun (11 §8).`, target)
		return undefined
	}
	if (!isDecisionScalar(noun.type)) {
		add('error', 'decision_table.source_kind', at, notDecisionScalar(`The output type names the noun ${target}`, noun.type), target)
		return undefined
	}
	if (noun.deleted) add('warning', 'decision_table.source_deleted', at, `The output type names the noun ${target}, which is deleted (D58, D110).`, target)
	return requiredType(noun.type)
}

/** 決策表收不進的型別（11 §8；集合照 D466 先用 `contains`、`subset` 變成 boolean）。 */
function notDecisionScalar(subject: string, type: StoredNounType): string {
	const hint = type.type === 'list' ? ' Turn the list into one value first (count, sum, forall, exists or collect with first: true) in a formula or predicate and read that (11 §2).' : type.type === 'record' ? ' Read one of its fields in a formula or predicate ({ noun, follow } or { formula, follow }) and read that formula or predicate (11 §2, D498).' : type.type === 'set' ? ' Turn the set into a boolean first with a predicate (contains, subset, isEmpty) and read that predicate (11 §2, D466).' : ' Compare it in a predicate and read that predicate.'
	return `${subject}, whose type is ${type.type}; a decision table column or output is boolean, integer, decimal, money or enum (11 §8).${hint}`
}

function describeSource(column: ResolvedColumn): string {
	if (column.kind === 'operation') return 'the operations this Rule anchors as condition or permission'
	return column.kind === 'lifecycle' ? `the Lifecycle ${column.target}` : `the ${column.kind} ${column.target}`
}

/**
 * 檢查一張（已經通過寫入時檢查的）表：解析、編譯、分析、轉成診斷（見檔頭）。
 */
export async function checkDecisionTable(table: StoredDecisionTable, context: DecisionTableContext, at = ''): Promise<DecisionTableCheck> {
	const compiled = await compileForCheck(table, context, at)
	if (!compiled.compiled) return compiled
	const result = analyzeDecisionTable(compiled.compiled.handle)
	if (!result.success) {
		// 不帶選項的分析不會失敗；萬一失敗是實作的錯誤。
		return { findings: [...compiled.findings, { level: 'error', code: 'decision_table.compile_failed', path: at, message: `The decision table analysis failed: ${result.diagnostics.map(item => `${item.code}: ${compiledNamesToIds(item.message)}`).join('; ')}.` }], compiled: compiled.compiled }
	}
	const analysis = withReachable(compiled.compiled, analysisView(result, table), context)
	return { findings: [...compiled.findings, ...analysisFindings(compiled.compiled, analysis, at)], compiled: compiled.compiled, analysis }
}

/** 加上跨模型的檢查（P1-33）：`complete` 時缺口換成只算可達組合的。 */
function withReachable(compiled: CompiledDecisionTable, analysis: DecisionTableAnalysisView, context: DecisionTableContext): DecisionTableAnalysisView {
	const models = new Map<string, LifecycleModel>()
	for (const column of compiled.columns) if (column.kind === 'lifecycle' && column.model) models.set(column.target, column.model)
	if (models.size === 0) return analysis
	const table = compiled.table
	// guard 是哪一份 Lifecycle 的條件事件：持有這張表的 Rule 的 condition 錨點（和 guard 抽象同一個來源）。
	const holder = context.rule === undefined ? undefined : context.world.rule(context.rule)
	const anchors = holder && Array.isArray(holder.data.anchors) ? holder.data.anchors.filter((anchor): anchor is Record<string, unknown> & JsonObject => isRecord(anchor) && anchor.kind === 'condition') : []
	const cross = crossModelCheck({
		table,
		columns: compiled.columns,
		models,
		guardLifecycles: index => [...new Set(anchors.filter(anchor => anchor.event === table.guards?.[index]?.event && typeof anchor.lifecycleId === 'string').map(anchor => anchor.lifecycleId as string))],
		analysis,
		analyze: (exclude) => {
			const result = analyzeDecisionTable(compiled.handle, { exclude: exclude.map(compileWhen) })
			return result.success ? analysisView(result, table) : undefined
		},
	})
	if (!cross) return analysis
	return { ...analysis, ...(cross.restricted ?? {}), reachable: cross.view }
}

function existence(value: Extract<DecisionTableAnalysis, { success: true }>['gap']): Existence {
	return value.exists === true ? { exists: true, witness: storedInputs(value.witness) } : value.exists === false ? { exists: false } : { exists: 'unknown' }
}

/** bedrock 的分析結果換成 ID 的寫法，加上 guard 的結果。 */
export function analysisView(result: Extract<DecisionTableAnalysis, { success: true }>, table: StoredDecisionTable): DecisionTableAnalysisView {
	const base = { status: result.status, boxes: result.boxes, gap: existence(result.gap), contradiction: existence(result.contradiction) }
	if (result.status !== 'complete') {
		return {
			...base,
			...(result.possible ? { possible: storedRegion(result.possible) } : {}),
			...(result.unreachable ? { unreachable: result.unreachable.map(idOf) } : {}),
			...(result.rules ? { rules: result.rules.map(rule => ({ id: idOf(rule.id), matches: storedRegion(rule.matches) })) } : {}),
		}
	}
	const outputs: Record<string, { values: StoredValue[]; region: StoredRegion }[]> = {}
	for (const [name, groups] of Object.entries(result.outputs)) outputs[idOf(name)] = groups.map(group => ({ values: group.values.map(storedValue), region: storedRegion(group.region) }))
	const guards = (table.guards ?? []).map((guard, index): DecisionTableGuardResult => {
		const groups = result.outputs[compiledName(guard.output)] ?? []
		const occurs: StoredRegion[number][] = []
		const absent: StoredRegion[number][] = []
		for (const group of groups) {
			const inside = group.values.map(literal => guard.values.some(value => sameValue(value, literal)))
			if (inside.every(Boolean)) occurs.push(...storedRegion(group.region))
			else if (!inside.some(Boolean)) absent.push(...storedRegion(group.region))
		}
		return { index, event: guard.event, output: guard.output, occurs, absent }
	})
	return {
		...base,
		possible: storedRegion(result.possible),
		unreachable: result.unreachable.map(idOf),
		gaps: storedRegion(result.gaps),
		overlaps: result.overlaps.map(group => ({ rules: group.rules.map(idOf), region: storedRegion(group.region) })),
		contradictions: result.contradictions.map(group => ({ rules: group.rules.map(idOf), region: storedRegion(group.region) })),
		ineffective: result.ineffective.map(idOf),
		rules: result.rules.map(rule => ({ id: idOf(rule.id), matches: storedRegion(rule.matches), decides: storedRegion(rule.decides) })),
		outputs,
		guards,
	}
}

/** 分析結果轉成 D241 的建議性診斷（見檔頭）。 */
export function analysisFindings(compiled: CompiledDecisionTable, analysis: DecisionTableAnalysisView, at = ''): readonly DecisionTableFinding[] {
	const findings: DecisionTableFinding[] = []
	const table = compiled.table
	const describe = (box: StoredWhen) => describeBox(box, compiled.columns)
	const region = (boxes: StoredRegion) => boxes.length > 3 ? `${boxes.slice(0, 3).map(describe).join('; ')}; and ${boxes.length - 3} more` : boxes.map(describe).join('; ')
	const ruleIndex = new Map(table.rules.map((rule, index) => [rule.id, index]))
	const ruleKey = new Map(table.rules.map(rule => [rule.id, rule.key]))
	const rulePath = (id: string) => jsonPointer(jsonPointer(at, 'rules'), ruleIndex.get(id) ?? 0)
	const rulesOf = (ids: readonly string[]) => ids.map(id => ruleKey.get(id) ?? id).join(', ')
	const advisory = (kind: DiagnosticKind, code: string, path: string, message: string) => findings.push({ level: 'advisory', kind, code, path, message })
	const limited = <Item>(kind: DiagnosticKind, code: string, items: readonly Item[], make: (item: Item) => Readonly<{ path: string; message: string }>) => {
		for (const item of items.slice(0, DECISION_TABLE_FINDING_LIST_LIMIT)) {
			const made = make(item)
			advisory(kind, code, made.path, made.message)
		}
		// 沒有列出來的那幾筆和列出來的同一種。
		if (items.length > DECISION_TABLE_FINDING_LIST_LIMIT) advisory(kind, 'decision_table.more_findings', jsonPointer(at, 'rules'), `${items.length - DECISION_TABLE_FINDING_LIST_LIMIT} more ${code} findings are not listed.`)
	}
	/** 缺口用到已軟刪除的 Lifecycle 的狀態（D579 (2)）：說明為什麼走不到的狀態也算。 */
	const deletedStates = (columns: readonly string[]) => {
		const deleted = [...new Set(compiled.columns.filter(column => column.kind === 'lifecycle' && column.deleted && columns.includes(column.id)).map(column => column.target))]
		return deleted.map(id => ` The Lifecycle ${id} is deleted, so every state it declares counts, also the ones it never reaches (D579).`).join('')
	}
	const witness = (inputs: Readonly<Record<string, StoredInput>>) => describe(Object.fromEntries(Object.entries(inputs).map(([column, value]) => [column, value])))
	if (analysis.status === 'complete') {
		limited('unfinished', 'decision_table.gap', analysis.gaps!, box => ({ path: jsonPointer(at, 'rules'), message: `No rule answers ${describe(box)} (11 §8).${deletedStates(Object.keys(box))}` }))
		limited('information', 'decision_table.overlap', analysis.overlaps!, group => ({ path: rulePath(group.rules[0]!), message: `The rules ${rulesOf(group.rules)} all answer ${region(group.region)} with the same outputs; a unique table answers each input with one rule.` }))
		limited('knownContradiction', 'decision_table.contradiction', analysis.contradictions!, group => ({ path: rulePath(group.rules[0]!), message: `The rules ${rulesOf(group.rules)} give different outputs for ${region(group.region)} under the ${table.hitPolicy} hit policy.` }))
	}
	else {
		if (analysis.gap.exists === true) advisory('unfinished', 'decision_table.gap', jsonPointer(at, 'rules'), `No rule answers ${witness(analysis.gap.witness)}; the table is too large to list every gap, this is one witness (11 §8).${deletedStates(Object.keys(analysis.gap.witness))}`)
		if (analysis.contradiction.exists === true) advisory('knownContradiction', 'decision_table.contradiction', jsonPointer(at, 'rules'), `The deciding rules give different outputs for ${witness(analysis.contradiction.witness)} under the ${table.hitPolicy} hit policy; the table is too large to list every contradiction, this is one witness (11 §8).`)
	}
	limited('unfinished', 'decision_table.unreachable_rule', analysis.unreachable ?? [], id => ({ path: rulePath(id), message: `The rule ${ruleKey.get(id) ?? id} matches no possible input (11 §8).` }))
	if (analysis.status === 'complete') {
		// D276：first 下不會生效的規則屬於未完成的「到不了的規則」；其他 hit policy 下只是提示。
		limited(table.hitPolicy === 'first' ? 'unfinished' : 'information', 'decision_table.ineffective_rule', analysis.ineffective!, id => ({ path: rulePath(id), message: `The rule ${ruleKey.get(id) ?? id} matches inputs but never decides the result under the ${table.hitPolicy} hit policy (11 §8).` }))
		// 表還有缺口或矛盾時，那些輸入兩邊都不算，guard 的結果還會變：算未完成；表已經完整、沒有矛盾，條件事件還是永遠（不）發生，才是已知矛盾。
		const guardKind: DiagnosticKind = analysis.gaps!.length === 0 && analysis.contradictions!.length === 0 ? 'knownContradiction' : 'unfinished'
		for (const guard of analysis.guards!) {
			const path = jsonPointer(jsonPointer(at, 'guards'), guard.index)
			if (guard.occurs.length === 0) advisory(guardKind, 'decision_table.guard_never_occurs', path, `No input surely produces the conditional event ${guard.event}: no region of the output gives only guard values (inputs where the deciding rules disagree, and inputs in a gap where no rule decides, count on neither side); the table must have inputs where it happens and where it does not (11 §8, D235).`)
			if (guard.absent.length === 0) advisory(guardKind, 'decision_table.guard_always_occurs', path, `No input surely leaves out the conditional event ${guard.event}: no region of the output gives only values outside the guard values (inputs where the deciding rules disagree, and inputs in a gap where no rule decides, count on neither side); the table must have inputs where it happens and where it does not (11 §8, D235).`)
		}
	}
	else {
		const unknown = [analysis.gap.exists === 'unknown' ? 'whether it has a gap' : undefined, analysis.contradiction.exists === 'unknown' ? 'whether it has a contradiction' : undefined].filter(Boolean)
		const skipped = ['overlapping rules', 'ineffective rules', ...(table.guards && table.guards.length > 0 ? ['the guards'] : [])]
		advisory('checkIncomplete', 'decision_table.check_incomplete', at, `The decision table is too large for the box algebra budget (${analysis.boxes} boxes), so ${analysis.status === 'fallback' ? 'the solver decided whether it has gaps and contradictions' : `the solver ran out of its budget too and it is unknown ${unknown.join(' and ')}`}; ${skipped.join(', ')} were not checked (11 §7.4, §8).`)
	}
	// 跨模型的檢查（P1-33，見檔頭）。
	const reachable = analysis.reachable
	if (reachable?.status === 'incomplete') {
		advisory('checkIncomplete', 'decision_table.reachable_check_incomplete', at, `The check of this decision table on the reachable Lifecycle states did not finish: ${reachable.reason ?? 'the check went over its budget'}; gaps and guards are reported over every declared state instead (11 §7.2, §7.4, D263).`)
	}
	const otherLifecycles = (reachable?.lifecycles.length ?? 0) > 1
	for (const guard of reachable?.status === 'complete' ? reachable.guards ?? [] : []) {
		const declared = analysis.guards?.[guard.index]
		const stored = table.guards?.[guard.index]
		if (!declared || !stored) continue
		const path = jsonPointer(jsonPointer(at, 'guards'), guard.index)
		const kind: DiagnosticKind = guard.settled ? 'knownContradiction' : 'unfinished'
		const where = guard.lifecycle === undefined
			? 'On the reachable state combinations of the Lifecycles this table reads'
			: `On the reachable snapshots of the Lifecycle ${guard.lifecycle} where the conditional event ${stored.event} can occur${otherLifecycles ? ' (with the reachable states of the other Lifecycles the table reads, taken independently, D282)' : ''}`
		// 表本身就永遠（不）產生的已經列過（D388），不重複。
		if (guard.occurs.length === 0 && declared.occurs.length > 0) advisory(kind, 'decision_table.guard_never_occurs_reachable', path, `${where}, no input surely produces the conditional event ${stored.event}: the inputs that produce it (${region(declared.occurs)}) only use state combinations the Lifecycle never reaches there (11 §7.4, §8, D263).`)
		if (guard.absent.length === 0 && declared.absent.length > 0) advisory(kind, 'decision_table.guard_always_occurs_reachable', path, `${where}, no input surely leaves out the conditional event ${stored.event}: the inputs that leave it out (${region(declared.absent)}) only use state combinations the Lifecycle never reaches there (11 §7.4, §8, D263).`)
	}
	return findings
}

/** 一個方塊的顯示：欄的顯示名稱和值（enum 寫傳輸值、Lifecycle 寫狀態的 `key`，區間寫成不等式）。 */
export function describeBox(box: StoredWhen, columns: readonly ResolvedColumn[]): string {
	const parts: string[] = []
	for (const column of columns) {
		if (!Object.hasOwn(box, column.id)) continue
		const conditions = cellConditions(box[column.id] as StoredCell)
		if (conditions.length === 1 && isAbsence(conditions[0])) {
			parts.push(`${column.display} has ${absenceText(conditions[0])}`)
			continue
		}
		const shown = conditions.map(condition => isAbsence(condition) ? absenceText(condition) : typeof condition === 'object' ? intervalText(condition) : column.label(condition))
		const single = conditions.length === 1 && typeof conditions[0] !== 'object'
		parts.push(single ? `${column.display}=${shown[0]}` : conditions.length === 1 ? `${column.display} in ${shown[0]}` : `${column.display} in {${shown.join(', ')}}`)
	}
	return parts.length > 0 ? parts.join(', ') : 'every input'
}

const NO_VALUE_TEXT = 'no value'

/** 有沒有值（D498 (1)）。 */
function absenceText({ absent }: Readonly<{ absent: boolean }>): string {
	return absent ? NO_VALUE_TEXT : 'a value'
}

/** 區間寫成數學的寫法：`[5, 9]`、`(0, ∞)`、`(−∞, 100)`。 */
function intervalText(interval: Readonly<{ gt?: string; gte?: string; lt?: string; lte?: string }>): string {
	const lower = interval.gt !== undefined ? `(${interval.gt}` : interval.gte !== undefined ? `[${interval.gte}` : '(−∞'
	const upper = interval.lt !== undefined ? `${interval.lt})` : interval.lte !== undefined ? `${interval.lte}]` : '∞)'
	return `${lower}, ${upper}`
}

// ---- 節點的讀取路徑 ----

export type NodeDecisionTableReport = Readonly<{
	nodeId: string
	nodeKind: 'rule'
	/** 位置相對於 Rule（`/decisionTable/...`）。 */
	findings: readonly DecisionTableFinding[]
	analysis?: DecisionTableAnalysisView
}>

/**
 * 讀一條 Rule，檢查它的決策表。Rule 不存在時是 `undefined`，沒有決策表時是 `null`；已軟刪除的 Rule 照樣檢查。檔案被繞過服務改壞時回報
 * `invalid`，不做分析。整個 Workspace 的檢查結果（包括已刪除的 Rule 的降級）在 `validate`（`index-contributors.ts`）。
 */
export async function readDecisionTableReport(source: SemanticSource, id: string, options: Readonly<{ lifecycles?: LifecycleDomainResolver }> = {}): Promise<NodeDecisionTableReport | null | undefined> {
	const node = await readSemanticNode(source, 'rule', id)
	if (!node) return undefined
	if (!Object.hasOwn(node.data, 'decisionTable')) return null
	const report = await ruleDecisionTableReport(node.data, { world: await worldFromSource(source), lifecycles: options.lifecycles ?? lifecycleDomainResolver(source), rule: id })
	return { nodeId: id, nodeKind: 'rule', ...report }
}

/**
 * 一條有決策表的 Rule 的檢查結果（{@link readDecisionTableReport} 的判斷本身，給已經讀好 Rule 和 world 的呼叫端）：檔案被繞過服務改壞時
 * 回報 `invalid`、不做分析。位置相對於 Rule（`/decisionTable/...`）。
 */
export async function ruleDecisionTableReport(ruleData: JsonObject, context: DecisionTableContext): Promise<Pick<NodeDecisionTableReport, 'findings' | 'analysis'>> {
	const data = ruleData as Record<string, unknown>
	const invalid = validateDecisionTable(data.decisionTable, '/decisionTable', localDefinitionTypes(data.expression))
	if (invalid.length > 0) return { findings: invalid.map(diagnostic => ({ ...diagnostic, level: 'invalid' as const })) }
	const check = await checkDecisionTable(data.decisionTable as unknown as StoredDecisionTable, context, '/decisionTable')
	return { findings: check.findings, ...(check.analysis ? { analysis: check.analysis } : {}) }
}
