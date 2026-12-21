import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject, type JsonValue } from '../../domain/validation'
import { columnSourceIdentity, columnSourceKind, columnSourceTarget, isOperationSource, isOutcomeType, type StoredColumnSource, type ValueType } from './decision-table'
import { formulaScalarType } from './expression-compile'
import type { TakenIds } from './expression-key-view'
import { worldOutputs, type ExpressionWorld } from './expression-world'
import { lifecycleColumnDisplay } from './lifecycle-check'
import type { LifecycleModel } from './lifecycle-model'
import { isKey, resolveMemberPath, resolveStateIn, written } from './lifecycle-refs'
import { outputKeyName, resolveOutputName } from './defined-by-key-view'
import { nameMatch } from './names'
import { decisionScalar, nounTypeFromKeyView, nounTypeKeyView, type DecisionScalarType, type StoredScalarType } from './noun-type'
import { outcomeKeyMatch } from './operation'
import { decidingOperations, OPERATION_COLUMN_DISPLAY, rowOperations } from './operation-table'

/**
 * Rule 的 `decisionTable` 的 MCP key 檢視（W-03e；11 §2「MCP 的 key 檢視以名稱為 key、引用寫名稱，`id` 放在元素裡」〔推得：D323、D324〕、
 * 「讀取的 key 檢視只在名稱原樣寫回會解析回同一個 ID 時寫名稱」〔推得：D324、D341〕，11 §8，D342、D358、D365）。
 *
 * ```text
 * decisionTable: {
 *   id?, key, title?,
 *   inputs:  [<來源> | { id?, source: <來源> }]，<來源> 是名詞、公式、Predicate 的名稱或 ID、{ noun | formula | predicate: <名稱或 ID> }，
 *            另一張決策表的輸出 "<表的 key>.<輸出的 key>" 或 { output: <同左或輸出 ID> }（D468），或 { lifecycleId, member?: [<member 的 key 或 ID>…] }
 *            或操作欄 { operation: true }（D489 (2)）
 *   outputs: [{ id?, key, title?, type: <型別的 key 檢視> | { noun: <名稱或 ID> } | { outcome: true } }],
 *   hitPolicy, deny?: { output: <輸出的 key>, values },
 *   rules:   [{ id?, key, title?, when?: { <欄的顯示名稱>: <儲存格> }, then: { <輸出的 key>: <值> }, why? }],
 *   infeasible?: [{ id?, when, why }],
 *   guards?: [{ event: <事件的 key 或 ID>, output: <輸出的 key>, values }]
 * }
 * ```
 *
 * - **欄的顯示名稱**（11 §8「欄沒有自己的 `key`，顯示用來源的名稱」，設計第三版 §10）：名詞、公式、Predicate 是定義的 `key`；決策表的輸出是
 *   `<表的 key>.<輸出的 key>`（D468）；Lifecycle 欄是 member 的
 *   `key` 路徑，根是 FSM 時是根機器的 `key`。兩個欄的顯示名稱相同（ASCII 小寫比對）時寫入拒絕（11 §8 的寫入時拒絕）。`when` 的 key 寫顯示名稱
 *   （比對不分大小寫）或欄的 ID。
 * - **值**：enum 欄和輸出寫 enum 的傳輸值 `value`（分大小寫，D374），Lifecycle 欄寫狀態的 `key`；也可以直接寫 ID（Lifecycle 的引用也接受
 *   `{ id, key }`，`id` 優先）。boolean、數值照存放的寫法。操作欄寫操作的 `key`（在這條 Rule 的 `condition`、`permission` 錨點錨定的操作裡找，ASCII 小寫比對），
 *   結果的輸出寫結果的 `key`（在那一列的操作的結果裡找；`deny`、guard 在錨定的操作的全部結果裡找，對到兩個以上時拒絕），D489 (2)。顯示名稱是 `operation`。
 * - **名稱解析**和公式、Predicate 相同（`expression-key-view.ts`）：先找這條 Rule 自己的定義，再找整批套用之後的名稱空間，只看沒有刪除的定義
 *   （D341）；找不到、同名的超過一個或種類不對時整批拒絕。guard 的事件 `key` 在這條 Rule 的 condition 錨點的事件裡找（11 §8）。
 * - **元素的 ID**（D342、D352 的規則，11 §2〔推得：D57、D352、D356〕）：有 `id` 就是那個元素；沒有時表沿用目前的表的 ID，輸出、規則沿用同
 *   `key`（ASCII 小寫比對）的元素，欄沿用同一個來源的欄，不可能的組合沿用 `when` 相同的那一筆，直接寫的 enum 值照名詞 enum 的規則；找不到時
 *   工具配發。表和輸出的唯一範圍是整個 Workspace：明寫的 `id` 不是這張表原本的元素時，不能是別的資源或元素正在用的 ID。
 * - **讀取的 key 檢視**（{@link decisionTableKeyView}）：名稱、顯示名稱、傳輸值和 `key` 只在原樣寫回會解析回同一個 ID 時寫，否則寫 ID，
 *   所以讀到的內容原樣寫回，存檔逐字相同。理由（`why`）照存放的片段陣列。
 */

/** 同步讀 Lifecycle 的模型（批次寫入和讀取先載入）。 */
export type LifecycleModelLookup = (id: string) => LifecycleModel | undefined

/**
 * 這一批要換的一條 Rule 的 `decisionTable`（key 檢視）。`anchors` 是這條 Rule 整批套用之後的錨點（存放的形式）。`existing` 是沿用 ID 的來源；`owned` 是寫入前的
 * 表，判斷明寫的表和輸出的 ID 是不是這張表自己的（沒給時同 `existing`，見 {@link PendingExpression} 的同名欄位）。
 */
export type PendingDecisionTable = Readonly<{ rule: string; input: unknown; existing: unknown; owned?: unknown; path: string; anchors: unknown }>

export type DecisionTableConversion = Readonly<{ rule: string; table?: unknown; issues: readonly Diagnostic[]; keyPath: (pointer: string) => string }>

const UNRESOLVED = 'semantic.decision_table_ref_unresolved'
const AMBIGUOUS = 'semantic.decision_table_ref_ambiguous'
const INVALID = 'semantic.decision_table_invalid'

type SourceKind = 'noun' | 'formula' | 'predicate'

/** 一個欄解析好的樣子：存放的來源、看得到的型別（解析不到時沒有）和顯示名稱。 */
type ColumnInfo = Readonly<{ source: StoredColumnSource; type?: ValueType; display: string; model?: LifecycleModel; machine?: string; operation?: true }>

function asciiLower(value: string): string {
	return value.replace(/[A-Z]/gu, letter => letter.toLowerCase())
}

/** 欄的型別和顯示名稱（讀取和寫入用同一個函式，讀到的顯示名稱寫回時對到同一個欄）。`operations` 是操作欄的值域（錨定的操作，D489 (2)）。 */
function columnInfo(source: StoredColumnSource, world: ExpressionWorld, lifecycles: LifecycleModelLookup, operations: readonly string[] = []): ColumnInfo {
	const kind = columnSourceKind(source)
	const target = columnSourceTarget(source)
	if (kind === 'operation') return { source, display: OPERATION_COLUMN_DISPLAY, operation: true, type: { type: 'enum', values: operations.map(id => ({ id, value: operationKey(world, id) })) } }
	if (kind === 'lifecycle') {
		const member = (source as Readonly<{ member?: readonly string[] }>).member
		const model = lifecycles(target)
		const machine = model?.memberMachine(member)
		if (!model || !machine?.ok) return { source, display: target }
		return { source, type: { type: 'states', states: model.statesOf(machine.machine) }, display: lifecycleColumnDisplay(model, member), model, machine: machine.machine }
	}
	if (kind === 'noun') {
		const noun = world.noun(target)
		const type = noun?.type && noun.type.type !== 'list' ? decisionScalar(noun.type) : undefined
		return { source, ...(type ? { type } : {}), display: world.keyOf(target) ?? target }
	}
	if (kind === 'output') {
		// 另一張決策表的輸出（D468）：值域是那個輸出的型別。
		const output = worldOutputs(world).get(target)
		if (!output) return { source, display: target }
		const type = output.type ? decisionScalar(output.type) : undefined
		return { source, ...(type ? { type } : {}), display: `${output.table.key}.${output.key}` }
	}
	const definition = world.definition(target)
	if (!definition || definition.kind !== kind) return { source, display: target }
	const type = kind === 'predicate' ? { type: 'boolean' as const } : decisionScalar(formulaScalarType(world, definition.element.formula!))
	return { source, ...(type ? { type } : {}), display: definition.element.key }
}

/** 操作的 `key`（不存在時是 ID）。 */
function operationKey(world: ExpressionWorld, id: string): string {
	const key = world.operation(id)?.data.key
	return typeof key === 'string' ? key : id
}

/** 操作欄的一個值：操作的 `key`（ASCII 小寫比對）在錨定的操作裡找；ID 原樣（D489 (2)）。 */
function operationId(raw: unknown, world: ExpressionWorld, operations: readonly string[]): Readonly<{ value: unknown; problem?: string }> {
	const value = written(raw)
	if (typeof value !== 'string' || isUuidV7(value)) return { value }
	const found = operations.filter(id => nameMatch(operationKey(world, id)) === nameMatch(value))
	if (found.length === 1) return { value: found[0] }
	return { value, problem: `${JSON.stringify(value)} is not the key of an operation this Rule anchors as condition or permission (${operations.map(id => operationKey(world, id)).join(', ') || 'none'}); an operation column takes only those (11 §7.3, D489).` }
}

/** 結果的一個值：結果的 `key`（ASCII 小寫比對）在這些操作的結果裡找；ID 原樣。對到兩個以上（不同操作的同名結果）時是問題（D489 (2)）。 */
function outcomeId(raw: unknown, world: ExpressionWorld, operations: readonly string[], where: string): Readonly<{ value: unknown; problem?: string; ambiguous?: true }> {
	const value = written(raw)
	if (typeof value !== 'string' || isUuidV7(value)) return { value }
	const found = operations.flatMap(id => world.operation(id)?.outcomes.filter(outcome => outcomeKeyMatch(outcome.key) === outcomeKeyMatch(value)) ?? [])
	if (found.length === 1) return { value: found[0]!.id }
	if (found.length > 1) return { value, ambiguous: true, problem: `${JSON.stringify(value)} is the key of outcomes of more than one operation (${found.map(outcome => outcome.id).join(', ')}); write the outcome's ID (11 §7.3, D489).` }
	return { value, problem: `${JSON.stringify(value)} is not the key of an outcome of ${where} (${operations.flatMap(id => world.operation(id)?.outcomes.map(outcome => outcome.key) ?? []).join(', ') || 'none'}); write one of those keys, or the outcome's ID (11 §7.3, D489).` }
}

/** 輸出的型別：直接寫的純量型別，或 `{ noun }` 的名詞型別。 */
function outputValueType(type: unknown, world: ExpressionWorld): DecisionScalarType | undefined {
	if (!isRecord(type)) return undefined
	if (Object.hasOwn(type, 'noun')) {
		const noun = typeof type.noun === 'string' ? world.noun(type.noun) : undefined
		return noun?.type && noun.type.type !== 'list' ? decisionScalar(noun.type) : undefined
	}
	return type.type === 'list' ? undefined : decisionScalar(type as unknown as StoredScalarType)
}

/** 一個傳輸值或狀態 `key` 換成 ID（找不到時是 undefined）；ID、boolean、數值原樣。 */
function valueId(raw: unknown, type: ValueType | undefined, info?: ColumnInfo): Readonly<{ value: unknown; problem?: string }> {
	const value = written(raw)
	if (typeof value !== 'string' || isUuidV7(value) || !type) return { value }
	if (type.type === 'enum') {
		const found = type.values.find(item => item.value === value)
		return found ? { value: found.id } : { value, problem: `${JSON.stringify(value)} is not a value of the enum (${type.values.map(item => item.value).join(', ')}); write one of those values, or the enum value's ID (D358).` }
	}
	if (type.type === 'states') {
		if (!isKey(value) || !info?.model) return { value }
		const resolved = resolveStateIn(info.model, info.machine, value)
		return resolved.problem ? { value, problem: `${JSON.stringify(value)} does not resolve: ${resolved.problem} Write the state's element ID instead, or fix the key (11 §8, D323).` } : { value: resolved.id }
	}
	return { value }
}

/**
 * 把這一批的 key 檢視換成存放的形式。`world` 是整批套用之後的 Workspace（這些 Rule 的公式和 Predicate 已經換好，`decisionTable` 已經拿掉）；
 * `lifecycles` 讀整批套用之後的 Lifecycle；`newId` 配發元素 ID；`taken` 回答明寫的 `id` 是不是別的資源或元素正在用。
 */
export function convertDecisionTables(pending: readonly PendingDecisionTable[], world: ExpressionWorld, lifecycles: LifecycleModelLookup, newId: () => string, taken: TakenIds = () => undefined): readonly DecisionTableConversion[] {
	const claimedInBatch = new Map<string, string>()
	return pending.map((item): DecisionTableConversion => {
		const issues: Diagnostic[] = []
		const writtenKeys = new Map<string, string>()
		const keyPath = (pointer: string): string => {
			const prefix = `${item.path}/`
			if (!pointer.startsWith(prefix)) return pointer
			const segments = pointer.slice(prefix.length).split('/')
			if (segments.length >= 4 && (segments[2] === 'when' || segments[2] === 'then')) {
				const original = writtenKeys.get(`${segments[0]}/${segments[1]}/${segments[2]}/${segments[3]}`)
				if (original !== undefined) segments[3] = jsonPointer('', original).slice(1)
			}
			return `${prefix}${segments.join('/')}`
		}
		const input = item.input
		if (!isRecord(input)) return { rule: item.rule, issues, keyPath, ...(input === undefined ? {} : { table: input }) }
		const existing = isRecord(item.existing) ? item.existing : undefined
		const at = item.path
		const unresolved = (path: string, message: string) => issues.push({ code: UNRESOLVED, path, message })
		const table: Record<string, unknown> = {}
		for (const [field, value] of Object.entries(input)) if (!['id', 'inputs', 'outputs', 'deny', 'rules', 'infeasible', 'guards'].includes(field)) table[field] = value

		// ---- 表的 ID：Workspace 的唯一範圍。----
		const before = Object.hasOwn(item, 'owned') ? (isRecord(item.owned) ? item.owned : undefined) : existing
		const ownIds = new Set<string>([before?.id, ...(Array.isArray(before?.outputs) ? before.outputs.map(output => isRecord(output) ? output.id : undefined) : [])].filter((id): id is string => typeof id === 'string'))
		const workspaceId = (written: unknown, fallback: string | undefined, path: string): string => {
			if (written === undefined) return fallback ?? newId()
			if (typeof written !== 'string' || !isUuidV7(written)) {
				issues.push({ code: INVALID, path, message: `${JSON.stringify(written)} is not an element ID: element IDs are lowercase UUIDv7 (D57); leave id out to have the tool assign one (D134).` })
				return newId()
			}
			const occupant = ownIds.has(written) ? undefined : taken(written) ?? claimedInBatch.get(written)
			if (occupant !== undefined) {
				issues.push({ code: INVALID, path, message: `${written} is already the ID of ${occupant}; a decision table's ID and its outputs' IDs are unique in the Workspace, so a written id must not belong to another resource or element (11 §2, D352, D356).` })
				return newId()
			}
			claimedInBatch.set(written, `${path} of the Rule ${item.rule}`)
			return written
		}
		table.id = workspaceId(input.id, typeof existing?.id === 'string' ? existing.id : undefined, jsonPointer(at, 'id'))

		// ---- 欄 ----
		const ownDefinitions = world.definitionsOf(item.rule)
		/** 操作欄的值域和結果的輸出解析的範圍：這條 Rule 的 `condition`、`permission` 錨點錨定的操作（D489 (2)）。 */
		const deciding = decidingOperations(item.anchors)
		const resolveName = (name: string, kinds: readonly SourceKind[], path: string, what: string): Readonly<{ kind: SourceKind; id: string }> | undefined => {
			if (isUuidV7(name)) {
				if (world.noun(name)) return { kind: 'noun', id: name }
				const definition = world.definition(name)
				if (definition) return { kind: definition.kind, id: name }
				unresolved(path, `${name} is not a noun, formula or predicate in this change set after this batch; to keep a reference to a missing definition, write { noun: "${name}" } (or formula, predicate) (11 §8).`)
				return undefined
			}
			const own = ownDefinitions.filter(definition => nameMatch(definition.element.key) === nameMatch(name))
			if (own.length === 1) return kinds.includes(own[0]!.kind) ? { kind: own[0]!.kind, id: own[0]!.id } : (unresolved(path, `${what} ${JSON.stringify(name)} names the ${own[0]!.kind} ${own[0]!.id} of this Rule, not ${kinds.join(' or ')} (11 §8).`), undefined)
			const entries = world.nameTable().get(nameMatch(name))
			const live = entries.filter(entry => !entry.deleted)
			if (live.length === 0) {
				const deleted = entries.filter(entry => entry.deleted)
				unresolved(path, `${what} ${JSON.stringify(name)} is not the name of a live definition in this change set after this batch.${deleted.length > 0 ? ` A deleted definition holds no name (D341): ${deleted.map(entry => `${entry.kind} ${entry.id}`).join(', ')}; restore it, or write its ID.` : ' Create it (in this batch or before), or check the spelling (names are camelCase, compared ignoring case).'}`)
				return undefined
			}
			if (live.length > 1) {
				issues.push({ code: AMBIGUOUS, path, message: `${what} ${JSON.stringify(name)} names more than one live definition (${live.map(entry => `${entry.kind} ${entry.id}`).join(', ')}); names are unique ignoring case and validate reports this as an error (D324, D341). Write the ID, or rename all but one first.` })
				return undefined
			}
			const kind = live[0]!.kind
			if (!(kinds as readonly string[]).includes(kind)) {
				unresolved(path, `${what} ${JSON.stringify(name)} names the ${kind} ${live[0]!.id}, not ${kinds.join(' or ')} (11 §8).`)
				return undefined
			}
			return { kind: kind as SourceKind, id: live[0]!.id }
		}
		const sourceOf = (raw: unknown, path: string): StoredColumnSource | undefined => {
			// 另一張決策表的輸出（D468）：`<表的 key>.<輸出的 key>`（名稱是 camelCase，不會有 `.`）或 `{ output }`。
			const output = (name: string, at: string): StoredColumnSource | undefined => {
				const resolved = resolveOutputName(world, name)
				if ('id' in resolved) return { output: resolved.id }
				issues.push({ code: resolved.ambiguous ? AMBIGUOUS : UNRESOLVED, path: at, message: `The column source: ${resolved.problem}` })
				return undefined
			}
			if (typeof raw === 'string' && raw.includes('.')) return output(raw, path) ?? raw as unknown as StoredColumnSource
			if (isRecord(raw) && Object.keys(raw).length === 1 && typeof raw.output === 'string') return isUuidV7(raw.output) ? raw as StoredColumnSource : output(raw.output, jsonPointer(path, 'output')) ?? raw as StoredColumnSource
			if (typeof raw === 'string') {
				const found = resolveName(raw, ['noun', 'formula', 'predicate'], path, 'The column source')
				return found ? { [found.kind]: found.id } as StoredColumnSource : undefined
			}
			if (!isRecord(raw)) return raw as StoredColumnSource
			if (Object.hasOwn(raw, 'lifecycleId')) {
				const member = Array.isArray(raw.member) ? raw.member : undefined
				if (!member) return raw as StoredColumnSource
				const model = typeof raw.lifecycleId === 'string' && isUuidV7(raw.lifecycleId) ? lifecycles(raw.lifecycleId) : undefined
				const needs = member.some(entry => isKey(written(entry)))
				if (!needs) return { ...raw, member: member.map(written) } as unknown as StoredColumnSource
				if (!model) {
					unresolved(jsonPointer(path, 'member'), `The member path cannot be resolved: the Lifecycle ${String(raw.lifecycleId)} does not exist in this change set after this batch, or its content cannot be read. Write member IDs instead (11 §8, D323).`)
					return raw as StoredColumnSource
				}
				const resolved = resolveMemberPath(model, member)
				if (resolved.problem) {
					unresolved(jsonPointer(jsonPointer(path, 'member'), resolved.problem.index), `${String(written(member[resolved.problem.index]))} does not resolve: ${resolved.problem.message} Write the member's element ID instead, or fix the key (11 §8, D323).`)
					return raw as StoredColumnSource
				}
				return { ...raw, member: resolved.ids } as unknown as StoredColumnSource
			}
			const kinds = (['noun', 'formula', 'predicate'] as const).filter(kind => Object.hasOwn(raw, kind))
			if (kinds.length !== 1 || Object.keys(raw).length !== 1 || typeof raw[kinds[0]!] !== 'string') return raw as StoredColumnSource
			const kind = kinds[0]!
			const name = raw[kind] as string
			if (isUuidV7(name)) return raw as StoredColumnSource
			const found = resolveName(name, [kind], jsonPointer(path, kind), `The ${kind}`)
			return found ? { [kind]: found.id } as StoredColumnSource : raw as StoredColumnSource
		}
		const existingColumns = Array.isArray(existing?.inputs) ? existing.inputs.filter(isRecord) : []
		const columnInputs = Array.isArray(input.inputs) ? input.inputs : undefined
		const columns: { id: string; info?: ColumnInfo; path: string; byName: boolean }[] = []
		/** 呼叫端用名稱寫的來源（名詞、公式、Predicate 的名稱，或 member 的 `key`）。 */
		const writtenByName = (raw: unknown): boolean => {
			if (typeof raw === 'string') return !isUuidV7(raw)
			if (!isRecord(raw)) return false
			if (Object.hasOwn(raw, 'lifecycleId')) return Array.isArray(raw.member) && raw.member.some(entry => isKey(written(entry)))
			return ['noun', 'formula', 'predicate', 'output'].some(kind => typeof raw[kind] === 'string' && !isUuidV7(raw[kind]))
		}
		if (columnInputs) {
			table.inputs = columnInputs.map((raw, index) => {
				const path = jsonPointer(jsonPointer(at, 'inputs'), index)
				const wrapped = isRecord(raw) && Object.hasOwn(raw, 'source')
				const sourceAt = wrapped ? jsonPointer(path, 'source') : path
				const source = sourceOf(wrapped ? (raw as Record<string, unknown>).source : raw, sourceAt)
				const valid = isRecord(source) && (Object.hasOwn(source, 'lifecycleId') || isOperationSource(source) || ['noun', 'formula', 'predicate', 'output'].some(kind => typeof (source as Record<string, unknown>)[kind] === 'string'))
				const identity = valid ? columnSourceIdentity(source) : undefined
				const reused = identity === undefined ? undefined : existingColumns.find(column => isRecord(column.source) && columnSourceIdentity(column.source as StoredColumnSource) === identity)?.id
				const id = wrapped && (raw as Record<string, unknown>).id !== undefined ? (raw as Record<string, unknown>).id : typeof reused === 'string' ? reused : newId()
				const extra = wrapped ? Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([field]) => field !== 'id' && field !== 'source')) : {}
				columns.push({ id: String(id), path, byName: writtenByName(wrapped ? (raw as Record<string, unknown>).source : raw), ...(valid ? { info: columnInfo(source, world, lifecycles, deciding) } : {}) })
				return { ...extra, id, source }
			})
		}
		else if (Object.hasOwn(input, 'inputs')) table.inputs = input.inputs
		// 顯示名稱不能重複（11 §8 的寫入時拒絕）：`when` 用它找欄。用名稱寫的欄和別的欄同一個顯示名稱時拒絕；兩個都用 ID 寫的不算：讀取的
		// key 檢視在顯示名稱撞在一起時（例如同步帶進來的同名名詞）改寫 ID、`when` 也寫欄的 ID，原樣寫回才不會被拒絕（11 §2「讀取的 key 檢視只在
		// 名稱原樣寫回會解析回同一個 ID 時寫名稱」）。
		const byDisplay = new Map<string, number[]>()
		for (const [index, column] of columns.entries()) {
			if (!column.info) continue
			const match = asciiLower(column.info.display)
			byDisplay.set(match, [...(byDisplay.get(match) ?? []), index])
		}
		for (const [index, column] of columns.entries()) {
			const same = column.info ? byDisplay.get(asciiLower(column.info.display))! : []
			if (same.length < 2 || !column.byName) continue
			const other = same.find(item => item !== index)!
			issues.push({ code: INVALID, path: column.path, message: `This column's display name ${column.info!.display} is also the display name of the column at ${columns[other]!.path}; a column is shown by its source's name (a Lifecycle member by its key path, the operation column by operation), so a column written by name cannot share it: write this column's source by ID and the when keys by column ID (D377), or read another source (11 §8).` })
		}
		const columnFor = (key: string): typeof columns[number] | undefined => {
			const byId = columns.find(column => column.id === key)
			if (byId) return byId
			const same = byDisplay.get(asciiLower(key))
			return same?.length === 1 ? columns[same[0]!] : undefined
		}
		const when = (raw: unknown, path: string, place: string): unknown => {
			if (!isRecord(raw)) return raw
			const out: Record<string, unknown> = {}
			for (const [key, cell] of Object.entries(raw)) {
				const column = columnFor(key)
				if (!column) {
					const shared = byDisplay.get(asciiLower(key))
					unresolved(jsonPointer(path, key), shared && shared.length > 1
						? `${JSON.stringify(key)} is the display name of ${shared.length} columns of this table (${shared.map(index => columns[index]!.id).join(', ')}), so it cannot tell which one; write the column's ID as the when key (D377).`
						: `${JSON.stringify(key)} is not a column of this table: write the column's display name (its source's name; a Lifecycle member's key path) or its ID (11 §8).`)
					out[key] = cell
					continue
				}
				if (Object.hasOwn(out, column.id)) {
					issues.push({ code: INVALID, path: jsonPointer(path, key), message: `The column ${column.info?.display ?? column.id} is written twice in this when (11 §8).` })
					continue
				}
				writtenKeys.set(`${place}/when/${column.id}`, key)
				const one = (entry: unknown, entryAt: string) => {
					const converted = column.info?.operation ? operationId(entry, world, deciding) : valueId(entry, column.info?.type, column.info)
					if (converted.problem) unresolved(entryAt, converted.problem)
					return converted.value
				}
				out[column.id] = Array.isArray(cell) ? cell.map((entry, index) => one(entry, jsonPointer(jsonPointer(path, key), index))) : one(cell, jsonPointer(path, key))
			}
			return out
		}

		// ---- 輸出 ----
		const existingOutputs = Array.isArray(existing?.outputs) ? existing.outputs.filter(isRecord) : []
		const outputs: { id: string; key?: string; type?: DecisionScalarType; outcome?: true }[] = []
		if (Array.isArray(input.outputs)) {
			table.outputs = input.outputs.map((raw, index) => {
				const path = jsonPointer(jsonPointer(at, 'outputs'), index)
				if (!isRecord(raw)) return raw
				const key = typeof raw.key === 'string' ? raw.key : undefined
				const previous = key === undefined ? undefined : existingOutputs.find(output => typeof output.key === 'string' && asciiLower(output.key) === asciiLower(key) && !outputs.some(other => other.id === output.id))
				const id = workspaceId(raw.id, typeof previous?.id === 'string' ? previous.id : undefined, jsonPointer(path, 'id'))
				const out: Record<string, unknown> = { ...raw, id }
				const type = raw.type
				if (isOutcomeType(type)) out.type = { outcome: true }
				else if (isRecord(type) && Object.hasOwn(type, 'noun') && Object.keys(type).length === 1 && typeof type.noun === 'string') {
					const found = resolveName(type.noun, ['noun'], jsonPointer(jsonPointer(path, 'type'), 'noun'), 'The type noun')
					if (found) out.type = { noun: found.id }
				}
				else if (Object.hasOwn(raw, 'type')) {
					const old = isRecord(previous?.type) && !Object.hasOwn(previous.type, 'noun') ? previous.type : undefined
					const converted = nounTypeFromKeyView(type, old, newId, jsonPointer(path, 'type'))
					issues.push(...converted.issues.map(issue => ({ ...issue, code: INVALID })))
					out.type = converted.type
				}
				outputs.push({ id, ...(key ? { key } : {}), ...(outputValueType(out.type, world) ? { type: outputValueType(out.type, world)! } : {}), ...(isOutcomeType(out.type) ? { outcome: true as const } : {}) })
				return out
			})
		}
		else if (Object.hasOwn(input, 'outputs')) table.outputs = input.outputs
		const outputFor = (key: unknown) => typeof key === 'string' ? outputs.find(output => output.id === key) ?? outputs.find(output => output.key !== undefined && asciiLower(output.key) === asciiLower(key)) : undefined
		/** `operations`：結果的輸出在哪些操作的結果裡找（列是那一列的操作，`deny`、guard 是錨定的操作全部）。 */
		const outputValue = (output: typeof outputs[number] | undefined, raw: unknown, path: string, operations: readonly string[] = deciding): unknown => {
			if (output?.outcome) {
				const converted = outcomeId(raw, world, operations, operations.length === 1 ? `the operation ${operationKey(world, operations[0]!)}` : 'the operations this Rule anchors as condition or permission')
				if (converted.problem) issues.push({ code: converted.ambiguous ? AMBIGUOUS : UNRESOLVED, path, message: converted.problem })
				return converted.value
			}
			const converted = valueId(raw, output?.type)
			if (converted.problem) unresolved(path, converted.problem)
			return converted.value
		}
		const operationColumn = columns.find(column => column.info?.operation)?.id
		const outputValues = (raw: unknown, path: string): unknown => {
			if (!isRecord(raw)) return raw
			const output = outputFor(raw.output)
			if (raw.output !== undefined && !output) unresolved(jsonPointer(path, 'output'), `${JSON.stringify(raw.output)} is not an output of this table: write its key or ID (11 §8).`)
			return { ...raw, ...(output ? { output: output.id } : {}), ...(Array.isArray(raw.values) ? { values: raw.values.map((value, index) => outputValue(output, value, jsonPointer(jsonPointer(path, 'values'), index))) } : {}) }
		}
		if (Object.hasOwn(input, 'deny')) table.deny = outputValues(input.deny, jsonPointer(at, 'deny'))

		// ---- 規則和不可能的組合 ----
		const existingRules = Array.isArray(existing?.rules) ? existing.rules.filter(isRecord) : []
		const usedRuleIds = new Set<string>()
		if (Array.isArray(input.rules)) {
			table.rules = input.rules.map((raw, index) => {
				const path = jsonPointer(jsonPointer(at, 'rules'), index)
				if (!isRecord(raw)) return raw
				const key = typeof raw.key === 'string' ? raw.key : undefined
				const previous = raw.id === undefined && key !== undefined ? existingRules.find(rule => typeof rule.key === 'string' && asciiLower(rule.key) === asciiLower(key) && !usedRuleIds.has(String(rule.id))) : undefined
				const id = raw.id !== undefined ? raw.id : typeof previous?.id === 'string' ? previous.id : newId()
				usedRuleIds.add(String(id))
				const out: Record<string, unknown> = { ...raw, id }
				if (Object.hasOwn(raw, 'when')) out.when = when(raw.when, jsonPointer(path, 'when'), `rules/${index}`)
				if (isRecord(raw.then)) {
					const then: Record<string, unknown> = {}
					for (const [name, value] of Object.entries(raw.then)) {
						const output = outputFor(name)
						if (!output) {
							unresolved(jsonPointer(jsonPointer(path, 'then'), name), `${JSON.stringify(name)} is not an output of this table: write its key or ID (11 §8).`)
							then[name] = value
							continue
						}
						writtenKeys.set(`rules/${index}/then/${output.id}`, name)
						// 結果的 `key` 依那一列的操作解析（D489 (2)）；那一列對不到一個操作時寫入時拒絕（`operation-table.ts`），這裡在錨定的操作全部裡找。
						const row = rowOperations(out.when, operationColumn, deciding).filter(id => deciding.includes(id))
						then[output.id] = outputValue(output, value, jsonPointer(jsonPointer(path, 'then'), name), row.length === 1 ? row : deciding)
					}
					out.then = then
				}
				return out
			})
		}
		else if (Object.hasOwn(input, 'rules')) table.rules = input.rules
		if (Array.isArray(input.infeasible)) {
			const existingInfeasible = Array.isArray(existing?.infeasible) ? existing.infeasible.filter(isRecord) : []
			const used = new Set<string>()
			table.infeasible = input.infeasible.map((raw, index) => {
				const path = jsonPointer(jsonPointer(at, 'infeasible'), index)
				if (!isRecord(raw)) return raw
				const converted = Object.hasOwn(raw, 'when') ? when(raw.when, jsonPointer(path, 'when'), `infeasible/${index}`) : undefined
				const same = raw.id === undefined ? existingInfeasible.find(entry => !used.has(String(entry.id)) && JSON.stringify(entry.when) === JSON.stringify(converted)) : undefined
				const id = raw.id !== undefined ? raw.id : typeof same?.id === 'string' ? same.id : newId()
				used.add(String(id))
				return { ...raw, id, ...(converted === undefined ? {} : { when: converted }) }
			})
		}
		else if (Object.hasOwn(input, 'infeasible')) table.infeasible = input.infeasible

		// ---- guard：事件在這條 Rule 的 condition 錨點的事件裡找（11 §8）。----
		if (Array.isArray(input.guards)) {
			const anchors = Array.isArray(item.anchors) ? item.anchors.filter(isRecord) : []
			table.guards = input.guards.map((raw, index) => {
				const path = jsonPointer(jsonPointer(at, 'guards'), index)
				if (!isRecord(raw)) return raw
				const out = outputValues(raw, path) as Record<string, unknown>
				const event = written(raw.event)
				if (!isKey(event)) return { ...out, event }
				const candidates = new Map<string, string>()
				for (const anchor of anchors) {
					if (anchor.kind !== 'condition' || typeof anchor.event !== 'string' || typeof anchor.lifecycleId !== 'string') continue
					if (lifecycles(anchor.lifecycleId)?.eventKey(anchor.event) === event) candidates.set(anchor.event, anchor.lifecycleId)
				}
				if (candidates.size === 1) return { ...out, event: [...candidates.keys()][0] }
				if (candidates.size === 0) unresolved(jsonPointer(path, 'event'), `${JSON.stringify(event)} is not the key of an event this Rule anchors as a condition (anchors[] with kind condition); a guard produces one of those events (11 §8).`)
				else issues.push({ code: AMBIGUOUS, path: jsonPointer(path, 'event'), message: `${JSON.stringify(event)} is the key of condition-anchored events on ${candidates.size} Lifecycles (${[...new Set(candidates.values())].sort().join(', ')}), so the guard cannot tell which one it means; write the event's element ID (11 §8, D323).` })
				return { ...out, event }
			})
		}
		else if (Object.hasOwn(input, 'guards')) table.guards = input.guards
		// 欄位的順序照存放格式的慣例（讀起來和讀取的 key 檢視相同）。
		const ordered: Record<string, unknown> = {}
		for (const field of ['id', 'key', 'title', 'inputs', 'outputs', 'hitPolicy', 'deny', 'rules', 'infeasible', 'guards']) if (Object.hasOwn(table, field)) ordered[field] = table[field]
		for (const [field, value] of Object.entries(table)) if (!Object.hasOwn(ordered, field)) ordered[field] = value
		return { rule: item.rule, table: ordered, issues, keyPath }
	})
}

// ---- 讀取的 key 檢視 ----

/**
 * 存放的 `decisionTable` 換成讀取的 key 檢視（見檔頭）：名稱、顯示名稱、傳輸值和 `key` 只在寫回會解析回同一個 ID 時寫，否則寫 ID。
 * `ruleId`、`anchors` 是持有它的 Rule 和它的錨點（guard 的事件 `key` 在那裡找）。內容不合法時照存放的原樣。
 */
export function decisionTableKeyView(table: unknown, world: ExpressionWorld, lifecycles: LifecycleModelLookup, ruleId: string, anchors: unknown): JsonValue {
	if (!isRecord(table) || !Array.isArray(table.inputs) || !Array.isArray(table.outputs) || !Array.isArray(table.rules)) return table as JsonValue
	const own = world.definitionsOf(ruleId)
	/** 定義的名稱寫回會不會解析回這個 ID（先找這條 Rule，再找名稱空間；種類要對）。 */
	const sourceName = (id: string, kind: SourceKind): string | undefined => {
		const key = world.keyOf(id)
		if (key === undefined) return undefined
		const mine = own.filter(definition => nameMatch(definition.element.key) === nameMatch(key))
		if (mine.length > 0) return mine.length === 1 && mine[0]!.id === id && mine[0]!.kind === kind ? key : undefined
		const found = world.resolveName(key)
		return found.status === 'found' && found.id === id && found.kind === kind ? key : undefined
	}
	const deciding = decidingOperations(anchors)
	const { infos, displayCount, whenKey } = columnNaming(table.inputs, world, lifecycles, deciding)
	const inputs = table.inputs.map((column, index) => {
		if (!isRecord(column) || !isRecord(column.source)) return column as JsonValue
		const source = column.source
		const kind = columnSourceKind(source as StoredColumnSource)
		if (kind === 'operation') return { id: column.id, source: { ...source } } as JsonObject
		if (kind === 'lifecycle') {
			const model = typeof source.lifecycleId === 'string' ? lifecycles(source.lifecycleId) : undefined
			const member = Array.isArray(source.member) ? source.member : undefined
			const memberView = member && model && infos[index] && displayCount.get(asciiLower(infos[index]!.display)) === 1 ? memberKeys(model, member) : member
			return { id: column.id, source: { ...source, ...(memberView ? { member: memberView } : {}) } } as JsonObject
		}
		const target = columnSourceTarget(source as StoredColumnSource)
		const unique = infos[index] !== undefined && displayCount.get(asciiLower(infos[index]!.display)) === 1
		// 另一張決策表的輸出（D468）：顯示名稱唯一、原樣寫回會解析回同一個 ID 時寫 `<表>.<輸出>`。
		if (kind === 'output') return { id: column.id, source: { output: unique ? outputKeyName(world, target) : target } } as JsonObject
		// 顯示名稱和別的欄撞在一起時寫 ID（寫回時用 ID 寫的欄不算撞名，見 convertDecisionTables）。
		const name = unique ? sourceName(target, kind as SourceKind) : undefined
		return { id: column.id, source: name ?? { [kind]: target } } as JsonObject
	})
	const valueView = valueKeyView
	const whenView = whenViewer(table.inputs, infos, whenKey)
	const outputInfo = new Map(table.outputs.map(output => [isRecord(output) ? String(output.id) : '', isRecord(output) ? { key: typeof output.key === 'string' ? output.key : undefined, type: outputValueType(output.type, world), outcome: isOutcomeType(output.type) } : undefined]))
	const operationColumn = table.inputs.find(column => isRecord(column) && isRecord(column.source) && isOperationSource(column.source))
	const operationColumnId = isRecord(operationColumn) && typeof operationColumn.id === 'string' ? operationColumn.id : undefined
	/** 結果的值：在 `operations` 的結果裡用 `key` 寫回會解析回同一個 ID 時寫 `key`（D489 (2)）。 */
	const outcomeView = (value: unknown, operations: readonly string[]): unknown => {
		if (typeof value !== 'string' || !isUuidV7(value)) return value
		const found = world.outcome(value)
		if (!found || isUuidV7(found.outcome.key)) return value
		return outcomeId(found.outcome.key, world, operations, '').value === value ? found.outcome.key : value
	}
	const outputKeys = new Map<string, number>()
	for (const info of outputInfo.values()) if (info?.key) outputKeys.set(asciiLower(info.key), (outputKeys.get(asciiLower(info.key)) ?? 0) + 1)
	const outputName = (id: string): string => {
		const info = outputInfo.get(id)
		return info?.key && outputKeys.get(asciiLower(info.key)) === 1 && !outputInfo.has(info.key) ? info.key : id
	}
	const outputValuesView = (raw: unknown): unknown => {
		if (!isRecord(raw) || typeof raw.output !== 'string') return raw
		const type = outputInfo.get(raw.output)?.type
		const outcome = outputInfo.get(raw.output)?.outcome === true
		return { ...raw, output: outputName(raw.output), ...(Array.isArray(raw.values) ? { values: raw.values.map(value => outcome ? outcomeView(value, deciding) : valueView(value, type)) } : {}) }
	}
	const outputs = table.outputs.map((output) => {
		if (!isRecord(output)) return output as JsonValue
		const type = output.type
		const typeView = isOutcomeType(type) ? { outcome: true } : isRecord(type) && Object.hasOwn(type, 'noun') && typeof type.noun === 'string' ? { noun: sourceName(type.noun, 'noun') ?? type.noun } : nounTypeKeyView(type)
		const { id, ...rest } = output
		return { id, ...rest, type: typeView } as JsonObject
	})
	const rules = table.rules.map((rule) => {
		if (!isRecord(rule)) return rule as JsonValue
		const out: Record<string, unknown> = { ...rule }
		if (Object.hasOwn(rule, 'when')) out.when = whenView(rule.when)
		const row = rowOperations(rule.when, operationColumnId, deciding).filter(id => deciding.includes(id))
		if (isRecord(rule.then)) out.then = Object.fromEntries(Object.entries(rule.then).map(([output, value]) => [outputName(output), outputInfo.get(output)?.outcome ? outcomeView(value, row.length === 1 ? row : deciding) : valueView(value, outputInfo.get(output)?.type)]))
		return out as JsonObject
	})
	const guardAnchors = Array.isArray(anchors) ? anchors.filter(isRecord) : []
	const eventName = (event: unknown): unknown => {
		if (typeof event !== 'string') return event
		const anchor = guardAnchors.find(item => item.kind === 'condition' && item.event === event && typeof item.lifecycleId === 'string')
		const key = anchor ? lifecycles(anchor.lifecycleId as string)?.eventKey(event) : undefined
		if (key === undefined || !isKey(key)) return event
		const same = guardAnchors.filter(item => item.kind === 'condition' && typeof item.event === 'string' && typeof item.lifecycleId === 'string' && lifecycles(item.lifecycleId)?.eventKey(item.event) === key)
		return new Set(same.map(item => item.event)).size === 1 ? key : event
	}
	const view: Record<string, unknown> = {}
	for (const [field, value] of Object.entries(table)) {
		if (field === 'inputs') view.inputs = inputs
		else if (field === 'outputs') view.outputs = outputs
		else if (field === 'rules') view.rules = rules
		else if (field === 'deny') view.deny = outputValuesView(value)
		else if (field === 'infeasible' && Array.isArray(value)) view.infeasible = value.map(item => isRecord(item) ? { ...item, when: whenView(item.when) } : item)
		else if (field === 'guards' && Array.isArray(value)) view.guards = value.map(item => isRecord(item) ? { ...(outputValuesView(item) as Record<string, unknown>), event: eventName(item.event) } : item)
		else view[field] = value
	}
	return view as JsonObject
}

/** 一個值的 key 檢視：enum 寫傳輸值、狀態寫 `key`，只在寫回會解析回同一個 ID 時寫，否則照舊寫 ID。 */
function valueKeyView(value: unknown, type: ValueType | undefined, info?: ColumnInfo): unknown {
	if (typeof value !== 'string' || !isUuidV7(value) || !type) return value
	if (type.type === 'enum') {
		const found = type.values.find(item => item.id === value)
		const back = found ? type.values.find(item => item.value === found.value) : undefined
		return found && back?.id === value && !isUuidV7(found.value) ? found.value : value
	}
	if (type.type === 'states' && info?.model) {
		const key = info.model.keyOf(value)
		if (key === undefined || !type.states.includes(value) || !isKey(key)) return value
		const back = resolveStateIn(info.model, info.machine, key)
		return back.id === value ? key : value
	}
	return value
}

/** 一個 `when`（欄 ID → 儲存格）換成 key 檢視的寫法：欄寫 {@link columnNaming} 的 key，值照 {@link valueKeyView}。 */
function whenViewer(inputs: readonly unknown[], infos: readonly (ColumnInfo | undefined)[], whenKey: ReadonlyMap<string, string>): (when: unknown) => unknown {
	const columnById = new Map(inputs.map((column, index) => [isRecord(column) ? String(column.id) : '', infos[index]]))
	return (when) => {
		if (!isRecord(when)) return when
		return Object.fromEntries(Object.entries(when).map(([column, cell]) => {
			const info = columnById.get(column)
			const view = (entry: unknown) => valueKeyView(entry, info?.type, info)
			return [whenKey.get(column) ?? column, Array.isArray(cell) ? cell.map(view) : view(cell)]
		}))
	}
}

/** 每個欄解析好的樣子、顯示名稱出現幾次，以及讀取的 key 檢視在 `when` 裡用哪個 key 寫這個欄（顯示名稱或欄的 ID）。 */
function columnNaming(inputs: readonly unknown[], world: ExpressionWorld, lifecycles: LifecycleModelLookup, operations: readonly string[] = []): Readonly<{ infos: readonly (ColumnInfo | undefined)[]; displayCount: ReadonlyMap<string, number>; whenKey: ReadonlyMap<string, string> }> {
	const infos = inputs.map(column => isRecord(column) && isRecord(column.source) ? columnInfo(column.source as StoredColumnSource, world, lifecycles, operations) : undefined)
	const displayCount = new Map<string, number>()
	for (const info of infos) if (info) displayCount.set(asciiLower(info.display), (displayCount.get(asciiLower(info.display)) ?? 0) + 1)
	const columnIds = new Set(inputs.map(column => isRecord(column) ? String(column.id) : ''))
	const whenKey = new Map<string, string>()
	for (const [index, column] of inputs.entries()) {
		if (!isRecord(column) || typeof column.id !== 'string') continue
		const info = infos[index]
		// 寫回時先比欄的 ID，再比顯示名稱：顯示名稱唯一、而且不會被當成別的欄的 ID 時才寫顯示名稱。
		const usable = info && info.display !== column.id && displayCount.get(asciiLower(info.display)) === 1 && !columnIds.has(info.display) && isSourceResolved(info)
		whenKey.set(column.id, usable ? info!.display : column.id)
	}
	return { infos, displayCount, whenKey }
}

/** 決策表的一個欄在畫面上怎麼稱呼：`key` 是讀取的 key 檢視在 `when` 裡寫這個欄用的 key，`display` 是欄的顯示名稱（來源解析不到時是來源的 ID）。 */
export type DecisionTableColumnName = Readonly<{ id: string; key: string; display: string }>

/**
 * 存放的 `decisionTable` 每個欄的稱呼，順序和 `inputs` 相同（給 Workbench 的節點檢視排表：`when` 的 key 對到哪一欄、欄頭寫什麼；W-03i1）。
 * 和 {@link decisionTableKeyView} 用同一份判斷，所以這裡的 `key` 一定對得上那份檢視的 `when`。內容不合法時是空的。
 */
export function decisionTableColumnNames(table: unknown, world: ExpressionWorld, lifecycles: LifecycleModelLookup, anchors?: unknown): readonly DecisionTableColumnName[] {
	if (!isRecord(table) || !Array.isArray(table.inputs)) return []
	const { infos, whenKey } = columnNaming(table.inputs, world, lifecycles, decidingOperations(anchors))
	return table.inputs.flatMap((column, index) => {
		if (!isRecord(column) || typeof column.id !== 'string') return []
		return [{ id: column.id, key: whenKey.get(column.id) ?? column.id, display: infos[index]?.display ?? column.id }]
	})
}

/** 分析結果的區域（`decision-table-check.ts`，欄 ID 的寫法）換成畫面讀得懂的寫法：方塊用 key 檢視的 `when`，輸出的值用 key 檢視的值。 */
export type DecisionTableRegionNaming = Readonly<{
	/** 一個方塊（欄 ID → 儲存格）換成 key 檢視的 `when`：key 和 {@link decisionTableColumnNames} 的 `key` 相同。 */
	when: (box: unknown) => JsonValue
	/** 一個輸出的值換成 key 檢視的寫法（enum 寫傳輸值）；`output` 是輸出的 ID。 */
	value: (output: string, value: unknown) => JsonValue
}>

/**
 * 存放的 `decisionTable` 的區域怎麼顯示（給 Workbench 的檢查結果，W-03i2）。和 {@link decisionTableKeyView} 用同一份判斷，所以這裡的 `when` 排得進
 * 同一組欄底下。內容不合法時原樣回傳。
 */
export function decisionTableRegionNaming(table: unknown, world: ExpressionWorld, lifecycles: LifecycleModelLookup, anchors?: unknown): DecisionTableRegionNaming {
	if (!isRecord(table) || !Array.isArray(table.inputs) || !Array.isArray(table.outputs)) return { when: box => box as JsonValue, value: (_output, value) => value as JsonValue }
	const { infos, whenKey } = columnNaming(table.inputs, world, lifecycles, decidingOperations(anchors))
	const when = whenViewer(table.inputs, infos, whenKey)
	const types = new Map(table.outputs.map(output => [isRecord(output) ? String(output.id) : '', isRecord(output) ? outputValueType(output.type, world) : undefined]))
	const outcomes = new Set(table.outputs.flatMap(output => isRecord(output) && isOutcomeType(output.type) ? [String(output.id)] : []))
	// 結果的輸出（D489 (2)）：顯示結果的 `key`（結果的 ID 在整個 Workspace 不重複）。
	return { when: box => when(box) as JsonValue, value: (output, value) => (outcomes.has(output) && typeof value === 'string' ? world.outcome(value)?.outcome.key ?? value : valueKeyView(value, types.get(output))) as JsonValue }
}

/** 欄的來源解析得到（顯示名稱是來源的名稱，不是 ID）。 */
function isSourceResolved(info: ColumnInfo): boolean {
	return info.display !== columnSourceTarget(info.source)
}

/** member 路徑換成 `key`：每一層都解析回同一個 ID 時才寫 `key`，否則那一層寫 ID。 */
function memberKeys(model: LifecycleModel, member: readonly unknown[]): readonly unknown[] {
	const keys = member.map(id => typeof id === 'string' ? model.keyOf(id) ?? id : id)
	const back = resolveMemberPath(model, keys)
	return back.problem ? member : back.ids.map((id, index) => id === member[index] ? keys[index] : member[index])
}
