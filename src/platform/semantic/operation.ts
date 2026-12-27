import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'

/**
 * 操作（建模擴充第 4 步；11 §2「操作」〔共識：D463〕，D489）：新的語意節點種類，一個操作一個檔案（`semantic/operations/<id>.json`，分類 `semantic`，
 * 20 §2〔推得：D243、D321、D463〕），不屬於 Feature。檔案是內部格式（D54）：
 *
 * ```text
 * {
 *   key, title,
 *   params?: [<名詞 ID>…],
 *   outcomes: [{ id, key, code, title, kind: "success" | "failure", source?: "environment", changes: [<名詞 ID>…], returns?: [<名詞 ID>…],
 *                choices?: [{ noun: <名詞 ID>, fresh?: true }…], events?: [{ lifecycleId, event: <公開事件 ID>, whenUnavailable?: <結果 ID> }], creates?: <Lifecycle ID>, whenExists?: <結果 ID> }…],
 *   notes?, derivedFrom?
 * }
 * ```
 *
 * - `key` 和名詞的 `key` 寫法相同，進 Workspace 的名稱空間（D324、D463；`names.ts`）。`title` 一行。
 * - `params` 是呼叫時帶進來的名詞（每次呼叫各自取值，D463 (1)），`changes` 是這個結果會改的名詞，沒列的維持原值。兩者都存名詞的內部 ID，MCP 寫名詞的
 *   `key`、`tmp:` 代號或 ID（`operation-key-view.ts`）。`params` 沒有內容時可以省略，和寫 `[]` 相同：都不存這個欄位，讀回來是 `[]`（D552 (6)）；`changes` 必填、可以是空的，寫入時省略等於空的
 *   （`nodes.ts`，比照 Scenario 的 `given`）。
 * - `returns` 是這個結果交給呼叫端的名詞（邏輯格式擴充 3a，docs/rfc/research/logic-extension.md §4.1、D515）：選填，有寫就至少一個，寫法和 `changes` 相同。回傳的值只屬於這一次，
 *   不是存下來的資料：沒有 `definedBy` 的，操作前沒有它的值，沒有回傳它的結果之後也沒有；有 `definedBy` 的操作前後都照定義算（`operation-returns.ts`）。同一個操作裡，同一個名詞不能同時是 `returns` 和任何一個結果的 `changes`，也不能同時是 `returns` 和 `params`。
 * - `choices` 是系統在這個結果裡自己挑的名詞（補格式 3c，docs/rfc/research/logic-extension.md §4.3，D464、D490 (2)、D524）：選填，有寫就至少一個。挑到的值要符合什麼寫成錨在這個結果上的 `choice` Rule；
 *   `fresh: true` 是和這個結果加進去的清單裡現有的識別值都不同（`operation-choices.ts`）。挑到的值只屬於這一次呼叫，選不到這個結果時沒有值；所以同一個名詞不能同時是這個操作的 `params`、任何結果的 `changes` 或 `returns`。
 *   次序沒有意義。
 * - 結果是帶 ID 的元素（D323、D358），順序就是合成時的優先順序（D463 (3)）。`key` 在這個操作裡不重複，比對用 ASCII 小寫（D341、D374）；`code` 是對外的代碼，
 *   任意不空的一行字串，在這個操作裡不重複、分大小寫（比照 enum 的 `value`，D358、D370）；至少一個結果（11 §2〔推得：D463、D472〕）。
 * - 只有失敗的結果可以寫 `source: "environment"`（D463 (1)）。
 * - `events`、`whenUnavailable`、`creates` 這一步只做結構檢查（D489 (3)）：語意（事件不可用時換結果、推出的 guard）在 `operation-lifecycle.ts`（建模擴充第 6 步，D493）。`whenUnavailable` 要是
 *   這個操作的失敗結果（A 級，D489 (3)）；同一個結果裡同一份 Lifecycle 的同一個事件只能寫一次。
 * - `whenExists`（17 §1.4 第 3 點、D557 (4)）：要 `creates` 的那一個已經有了時，換成這個操作的哪一個失敗結果；存法和 `whenUnavailable` 相同，指到不存在的、不是失敗的結果是 A 級
 *   （`semantic.operation_when_exists`）。只有結果是它，其他什麼都不做。要看 Lifecycle 的 `per` 才知道的在 `operation-creates.ts`（B 級）。
 *
 * **寫入時拒絕**（A 級，21 §4「問題的分級」〔共識：D472〕），{@link validateOperationData}：形狀、字面值、ID 格式；結果的 `id`、`key`、`code` 重複，`params`、
 * `changes`、`returns`、`choices` 裡的重複；同一個名詞同時是 `choices` 和 `params`、`changes` 或 `returns`；同一個名詞同時是 `returns` 和 `changes`、或 `returns` 和 `params`；`source` 寫在成功的結果上；`whenUnavailable` 不是這個操作的失敗結果；結果和事件的數量上限。名稱空間的重複在 `names.ts`。
 *
 * **validate 的 B 級**（`index-contributors.ts`）：`params`、`changes`、`returns`、`choices` 指到不存在的資源或不是名詞，別的操作回傳的名詞列在 `changes`、或有 `definedBy` 的名詞列在 `params`（D515、D552，`operation-returns.ts`），挑的名詞沒有限制或在挑到之前就被讀到（D524，`operation-choices.ts`），`events` 的 Lifecycle、事件和 `creates` 指錯（D489 (3)）；指到已軟刪除
 * 的目標只警告（D110），在交接範圍內擋 G2。
 */

export const OPERATION_RESOURCE_KIND = 'operation'

export const OUTCOME_KINDS = Object.freeze(['success', 'failure'] as const)
export type OutcomeKind = typeof OUTCOME_KINDS[number]

export type StoredOutcomeEvent = Readonly<{ lifecycleId: string; event: string; whenUnavailable?: string }>
/** 系統自己挑的一個名詞；`fresh` 是和現有的識別值都不同（D524）。 */
export type StoredChoice = Readonly<{ noun: string; fresh?: true }>
export type StoredOutcome = Readonly<{ id: string; key: string; code: string; title: string; kind: OutcomeKind; source?: 'environment'; changes: readonly string[]; returns?: readonly string[]; choices?: readonly StoredChoice[]; events?: readonly StoredOutcomeEvent[]; creates?: string; whenExists?: string }>
export type OperationData = Readonly<{ key: string; title: string; params?: readonly string[]; outcomes: readonly StoredOutcome[]; notes?: string; derivedFrom?: readonly string[] }>

/** 寫入的內容：結果的 `changes` 可以省略（等於空的，`nodes.ts`）。 */
export type OperationInput = Omit<OperationData, 'outcomes'> & Readonly<{ outcomes: readonly (Omit<StoredOutcome, 'changes'> & Readonly<{ changes?: readonly string[] }>)[] }>

/** 一個操作最多幾個結果、一個結果最多觸發幾個事件（實作的上限，不是規格；和 enum 值、決策表的 guard 同一個量級）。 */
export const MAX_OPERATION_OUTCOMES = 1000
export const MAX_OUTCOME_EVENTS = 64
/** `params`、`changes`、`returns`、`choices` 最多幾個名詞（和關係目標的上限相同）。 */
export const MAX_OPERATION_NOUNS = 1000

/** 操作的欄位（`notes`、`derivedFrom` 由 `schema.ts` 共用的檢查處理）。 */
export const OPERATION_FIELDS: readonly string[] = Object.freeze(['key', 'title', 'params', 'outcomes', 'notes', 'derivedFrom'])
const OUTCOME_FIELDS: readonly string[] = Object.freeze(['id', 'key', 'code', 'title', 'kind', 'source', 'changes', 'returns', 'choices', 'events', 'creates', 'whenExists'])
const EVENT_FIELDS: readonly string[] = Object.freeze(['lifecycleId', 'event', 'whenUnavailable'])
const CHOICE_FIELDS: readonly string[] = Object.freeze(['noun', 'fresh'])

/** 結構性引用在衍生索引裡的關係名稱（21 §2「建模擴充新增的結構性引用」〔共識：D463〕）。 */
export const OPERATION_PARAMS_RELATION = 'operation.params'
export const OPERATION_CHANGES_RELATION = 'operation.changes'
export const OPERATION_RETURNS_RELATION = 'operation.returns'
export const OPERATION_CHOICES_RELATION = 'operation.choices'
export const OPERATION_EVENTS_RELATION = 'operation.events'
export const OPERATION_CREATES_RELATION = 'operation.creates'
/** 結果在衍生索引裡的元素種類（元素 ID 在整個 Workspace 不重複，20 §7）。 */
export const OUTCOME_ELEMENT_KIND = 'outcome'

const KEY_PATTERN = /^[a-z][A-Za-z0-9]*$/u
const MAX_KEY_LENGTH = 64
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/u

/** 比對用的 `key`：ASCII 小寫（D341、D374）。 */
export function outcomeKeyMatch(key: string): string {
	return key.replace(/[A-Z]/gu, letter => letter.toLowerCase())
}

function oneLine(value: unknown): value is string {
	return typeof value === 'string' && value.trim() !== '' && !LINE_BREAK.test(value)
}

/**
 * 操作自己的欄位（不讀其他資源；`key` 的名稱空間在 `names.ts`）。`key`、`title`、`notes`、`derivedFrom` 以外的欄位都在這裡檢查；`schema.ts` 另外檢查 `derivedFrom`、
 * `notes`。回傳的診斷全部是 A 級。
 */
export function validateOperationData(data: Readonly<Record<string, unknown>>): readonly Diagnostic[] {
	const issues: Diagnostic[] = []
	const add = (code: string, path: string, message: string) => issues.push({ code, path, message })
	for (const key of Object.keys(data)) if (!OPERATION_FIELDS.includes(key)) add('semantic.unknown_field', jsonPointer('', key), `${key} is not a field of an operation; it has ${OPERATION_FIELDS.join(', ')} (11 §2, D463).`)
	if (data.key === undefined) add('semantic.required', '/key', 'key is required: the operation\'s English identifier in camelCase, unique in the Workspace namespace (11 §2, D463).')
	else if (typeof data.key !== 'string' || data.key.length > MAX_KEY_LENGTH || !KEY_PATTERN.test(data.key)) add('semantic.invalid_key', '/key', `key is camelCase starting with a lowercase letter, ASCII letters and digits only, at most ${MAX_KEY_LENGTH} characters, for example createToken (11 §2, D463).`)
	if (data.title === undefined) add('semantic.required', '/title', 'title is required.')
	else if (!oneLine(data.title)) add('semantic.invalid_value', '/title', 'title is one line of text that is not empty.')
	if (Object.hasOwn(data, 'params')) nounList(issues, data.params, '/params', 'params', true)
	const outcomes = data.outcomes
	if (outcomes === undefined) {
		add('semantic.required', '/outcomes', 'outcomes is required: the ordered list of the operation\'s outcomes, at least one (11 §2, D463).')
		return issues
	}
	if (!Array.isArray(outcomes)) {
		add('semantic.invalid_value', '/outcomes', 'outcomes is an ordered list of { id, key, code, title, kind, source?, changes, returns?, choices?, events?, creates?, whenExists? } (11 §2, D463).')
		return issues
	}
	if (outcomes.length === 0) add('semantic.required', '/outcomes', 'An operation has at least one outcome (11 §2, D463).')
	if (outcomes.length > MAX_OPERATION_OUTCOMES) {
		add('semantic.operation_too_large', '/outcomes', `outcomes has ${outcomes.length} entries; an operation has at most ${MAX_OPERATION_OUTCOMES}.`)
		return issues
	}
	const ids = new Map<string, number>()
	const keys = new Map<string, number>()
	const codes = new Map<string, number>()
	const failures = new Set<string>()
	for (const outcome of outcomes) if (isRecord(outcome) && isUuidV7(outcome.id) && outcome.kind === 'failure') failures.add(outcome.id)
	for (const [index, outcome] of outcomes.entries()) {
		const at = jsonPointer('/outcomes', index)
		if (!isRecord(outcome)) {
			add('semantic.invalid_value', at, 'An outcome is { id, key, code, title, kind, source?, changes, returns?, choices?, events?, creates?, whenExists? } (11 §2, D463).')
			continue
		}
		for (const key of Object.keys(outcome)) if (!OUTCOME_FIELDS.includes(key)) add('semantic.unknown_field', jsonPointer(at, key), `${key} is not a field of an outcome; it has ${OUTCOME_FIELDS.join(', ')} (11 §2, D463).`)
		if (!isUuidV7(outcome.id)) add('semantic.invalid_id', jsonPointer(at, 'id'), 'An outcome\'s id is a lowercase UUIDv7 the tool assigns (D57, D323); write_semantic_nodes assigns it when you leave it out.')
		else if (ids.has(outcome.id)) add('semantic.operation_outcome_duplicate', jsonPointer(at, 'id'), `${outcome.id} is also the id of outcome ${ids.get(outcome.id)}; element IDs are unique (11 §2).`)
		else ids.set(outcome.id, index)
		if (typeof outcome.key !== 'string' || outcome.key.length > MAX_KEY_LENGTH || !KEY_PATTERN.test(outcome.key)) add('semantic.invalid_key', jsonPointer(at, 'key'), `An outcome's key is camelCase starting with a lowercase letter, ASCII letters and digits only, at most ${MAX_KEY_LENGTH} characters, for example forbidden (11 §2, D463).`)
		else {
			const match = outcomeKeyMatch(outcome.key)
			if (keys.has(match)) add('semantic.operation_outcome_duplicate', jsonPointer(at, 'key'), `The key ${outcome.key} is also the key of outcome ${keys.get(match)}; outcome keys are unique within an operation, ignoring case (11 §2, D341, D374).`)
			else keys.set(match, index)
		}
		if (!oneLine(outcome.code)) add('semantic.invalid_value', jsonPointer(at, 'code'), 'code is the outcome\'s external code: any one line of text that is not empty, for example semantic.revision_conflict (11 §2, D463, D370).')
		else if (codes.has(outcome.code)) add('semantic.operation_outcome_duplicate', jsonPointer(at, 'code'), `The code ${JSON.stringify(outcome.code)} is also the code of outcome ${codes.get(outcome.code)}; codes are unique within an operation, case-sensitive like an enum value (11 §2, D358).`)
		else codes.set(outcome.code, index)
		if (outcome.title === undefined) add('semantic.required', jsonPointer(at, 'title'), 'An outcome\'s title is required.')
		else if (!oneLine(outcome.title)) add('semantic.invalid_value', jsonPointer(at, 'title'), 'title is one line of text that is not empty.')
		if (!(OUTCOME_KINDS as readonly unknown[]).includes(outcome.kind)) add(outcome.kind === undefined ? 'semantic.required' : 'semantic.invalid_value', jsonPointer(at, 'kind'), 'kind is success or failure (11 §2, D463).')
		if (Object.hasOwn(outcome, 'source')) {
			if (outcome.source !== 'environment') add('semantic.invalid_value', jsonPointer(at, 'source'), 'source is only "environment": the failure is decided by an outside system, not by a Rule; leave it out otherwise (11 §2, D463).')
			else if (outcome.kind === 'success') add('semantic.operation_source_on_success', jsonPointer(at, 'source'), 'Only a failure outcome can have source: "environment" (11 §2, D463).')
		}
		if (outcome.changes === undefined) add('semantic.required', jsonPointer(at, 'changes'), 'changes is required: the nouns this outcome changes, [] when it changes none (11 §2, D463).')
		else nounList(issues, outcome.changes, jsonPointer(at, 'changes'), 'changes', true)
		if (Object.hasOwn(outcome, 'returns')) {
			nounList(issues, outcome.returns, jsonPointer(at, 'returns'), 'returns', false)
			returnConflicts(issues, data, outcome, index, at)
		}
		if (Object.hasOwn(outcome, 'choices')) choiceList(issues, data, outcome, index, at)
		if (Object.hasOwn(outcome, 'events')) outcomeEvents(issues, outcome.events, jsonPointer(at, 'events'), failures)
		if (Object.hasOwn(outcome, 'creates') && !isUuidV7(outcome.creates)) add('semantic.invalid_id', jsonPointer(at, 'creates'), 'creates is the internal ID (a lowercase UUIDv7) of the Lifecycle whose new subject this outcome starts (11 §2, D463).')
		if (Object.hasOwn(outcome, 'whenExists')) {
			if (!isUuidV7(outcome.whenExists)) add('semantic.invalid_id', jsonPointer(at, 'whenExists'), 'whenExists is stored as the ID of a failure outcome of this operation; write_semantic_nodes takes its key (17 §1.4, D557).')
			else if (!failures.has(outcome.whenExists)) add('semantic.operation_when_exists', jsonPointer(at, 'whenExists'), `whenExists names ${outcome.whenExists}, which is not a failure outcome of this operation; it names the failure outcome the operation returns when the subject that creates would make already exists. Name a failure outcome in outcomes, or add one (17 §1.4, D557).`)
		}
	}
	return issues
}

/**
 * 回傳的名詞在這個操作裡不能另外是 `changes`（任何一個結果的）或 `params`：回傳的值只屬於這一次、操作前沒有值，存下來的資料和呼叫時帶進來的值操作前都有。
 * 每個回傳的名詞各報第一個衝突的位置。
 */
function returnConflicts(issues: Diagnostic[], data: Readonly<Record<string, unknown>>, outcome: Readonly<Record<string, unknown>>, index: number, at: string): void {
	if (!Array.isArray(outcome.returns) || !Array.isArray(data.outcomes)) return
	const shown = typeof outcome.key === 'string' ? outcome.key : `outcome ${index}`
	for (const [position, item] of outcome.returns.entries()) {
		if (!isUuidV7(item)) continue
		const path = jsonPointer(jsonPointer(at, 'returns'), position)
		const param = Array.isArray(data.params) ? data.params.indexOf(item) : -1
		if (param >= 0) issues.push({ code: 'semantic.operation_returns_param', path, message: `${shown} returns ${item}, which is also a param of this operation (/params/${param}). The caller gives a param, and a returned value exists only after the outcome, so one noun cannot be both: take it out of one of the two lists, or return another noun (11 §2).` })
		const changing = data.outcomes.findIndex(other => isRecord(other) && Array.isArray(other.changes) && other.changes.includes(item))
		if (changing < 0) continue
		const other = data.outcomes[changing] as Readonly<Record<string, unknown>>
		issues.push({ code: 'semantic.operation_returns_changed', path, message: `${shown} returns ${item}, which is also in the changes of ${typeof other.key === 'string' ? other.key : `outcome ${changing}`} (/outcomes/${changing}/changes/${(other.changes as readonly unknown[]).indexOf(item)}). changes lists stored data, which has a value before the operation, and returns lists values that belong to this call only, so one noun cannot be both in an operation: take it out of one of the two lists, or return another noun (11 §2).` })
	}
}

/**
 * `choices`：`{ noun, fresh? }` 的清單，名詞不重複。挑到的值在選到這個結果時才有，只屬於這一次呼叫，所以不能另外是呼叫時帶進來的（`params`）、存下來的資料（任何結果的 `changes`）
 * 或交給呼叫端的（`returns`：要交出去時，用一個由它算出的名詞）。每個名詞各報第一個衝突的位置。
 */
function choiceList(issues: Diagnostic[], data: Readonly<Record<string, unknown>>, outcome: Readonly<Record<string, unknown>>, index: number, at: string): void {
	const path = jsonPointer(at, 'choices')
	const value = outcome.choices
	if (!Array.isArray(value)) {
		issues.push({ code: 'semantic.invalid_value', path, message: 'choices is a list of { noun, fresh? }: the nouns whose values the system picks in this outcome (11 §2, D524).' })
		return
	}
	if (value.length === 0) issues.push({ code: 'semantic.required', path, message: 'choices needs at least one noun; leave it out instead.' })
	if (value.length > MAX_OPERATION_NOUNS) {
		issues.push({ code: 'semantic.operation_too_large', path, message: `choices names ${value.length} nouns; at most ${MAX_OPERATION_NOUNS}.` })
		return
	}
	const shown = typeof outcome.key === 'string' ? outcome.key : `outcome ${index}`
	const outcomes = (Array.isArray(data.outcomes) ? data.outcomes : []).map(item => isRecord(item) ? item : {})
	const seen = new Set<string>()
	for (const [position, item] of value.entries()) {
		const itemAt = jsonPointer(path, position)
		if (!isRecord(item)) {
			issues.push({ code: 'semantic.invalid_value', path: itemAt, message: 'An entry of choices is { noun, fresh? } (11 §2, D524).' })
			continue
		}
		for (const key of Object.keys(item)) if (!CHOICE_FIELDS.includes(key)) issues.push({ code: 'semantic.unknown_field', path: jsonPointer(itemAt, key), message: `${key} is not a field of a choice; it has ${CHOICE_FIELDS.join(', ')} (11 §2, D524).` })
		if (Object.hasOwn(item, 'fresh') && item.fresh !== true) issues.push({ code: 'semantic.invalid_value', path: jsonPointer(itemAt, 'fresh'), message: 'fresh is only true: the picked value differs from every identity the list it is added to already has; leave it out otherwise (11 §2, D524).' })
		const at = jsonPointer(itemAt, 'noun')
		if (!isUuidV7(item.noun)) {
			issues.push({ code: 'semantic.invalid_id', path: at, message: 'noun is the internal ID (a lowercase UUIDv7) of a noun; write_semantic_nodes takes the noun\'s key.' })
			continue
		}
		const noun = item.noun
		if (seen.has(noun)) {
			issues.push({ code: 'semantic.duplicate_relation', path: at, message: `choices names ${noun} more than once.` })
			continue
		}
		seen.add(noun)
		const param = Array.isArray(data.params) ? data.params.indexOf(noun) : -1
		const listing = (field: 'changes' | 'returns') => outcomes.findIndex(other => Array.isArray(other[field]) && (other[field] as readonly unknown[]).includes(noun))
		const [changing, returning] = [listing('changes'), listing('returns')]
		const other = param >= 0
			? `a param of this operation (/params/${param}), which the caller gives`
			: changing >= 0
				? `in the changes of ${typeof outcomes[changing]!.key === 'string' ? outcomes[changing]!.key as string : `outcome ${changing}`}, which lists stored data`
				: returning >= 0
					? `in the returns of ${typeof outcomes[returning]!.key === 'string' ? outcomes[returning]!.key as string : `outcome ${returning}`}`
					: undefined
		if (other !== undefined) issues.push({ code: 'semantic.operation_choice_conflict', path: at, message: `${shown} lets the system pick ${noun}, which is also ${other}. A picked value exists only in the outcome that picks it and belongs to this call, so one noun cannot be both: ${param >= 0 ? 'if the caller gives the value, take it out of the choices; if the system picks it, take it out of the params; if there are two values, pick another noun' : `pick another noun, and let an effect copy it into the ${changing >= 0 ? 'stored' : 'returned'} one ({ noun: <the picked noun> })`} (11 §2, D524).` })
	}
}

/** `params`、`changes`、`returns`：名詞 ID 的清單，不重複。`params`、`changes` 可以是空的；`returns` 有寫就至少一個。 */
function nounList(issues: Diagnostic[], value: unknown, path: string, field: string, emptyAllowed: boolean): void {
	if (!Array.isArray(value)) {
		issues.push({ code: 'semantic.invalid_value', path, message: `${field} is a list of noun internal IDs (11 §2, D463).` })
		return
	}
	if (value.length === 0 && !emptyAllowed) issues.push({ code: 'semantic.required', path, message: `${field} needs at least one noun; leave it out instead.` })
	if (value.length > MAX_OPERATION_NOUNS) {
		issues.push({ code: 'semantic.operation_too_large', path, message: `${field} names ${value.length} nouns; at most ${MAX_OPERATION_NOUNS}.` })
		return
	}
	const seen = new Set<string>()
	for (const [index, item] of value.entries()) {
		if (!isUuidV7(item)) issues.push({ code: 'semantic.invalid_id', path: jsonPointer(path, index), message: `An entry of ${field} is the internal ID (a lowercase UUIDv7) of a noun; write_semantic_nodes takes the noun's key.` })
		else if (seen.has(item)) issues.push({ code: 'semantic.duplicate_relation', path: jsonPointer(path, index), message: `${field} names ${item} more than once.` })
		else seen.add(item)
	}
}

function outcomeEvents(issues: Diagnostic[], value: unknown, path: string, failures: ReadonlySet<string>): void {
	if (!Array.isArray(value)) {
		issues.push({ code: 'semantic.invalid_value', path, message: 'events is a list of { lifecycleId, event, whenUnavailable? } (11 §2, D463).' })
		return
	}
	if (value.length === 0) issues.push({ code: 'semantic.required', path, message: 'events needs at least one event; leave it out instead.' })
	if (value.length > MAX_OUTCOME_EVENTS) {
		issues.push({ code: 'semantic.operation_too_large', path, message: `events has ${value.length} entries; an outcome triggers at most ${MAX_OUTCOME_EVENTS}.` })
		return
	}
	const seen = new Set<string>()
	for (const [index, item] of value.entries()) {
		const at = jsonPointer(path, index)
		if (!isRecord(item)) {
			issues.push({ code: 'semantic.invalid_value', path: at, message: 'An event is { lifecycleId, event, whenUnavailable? } (11 §2, D463).' })
			continue
		}
		for (const key of Object.keys(item)) if (!EVENT_FIELDS.includes(key)) issues.push({ code: 'semantic.unknown_field', path: jsonPointer(at, key), message: `${key} is not a field of a triggered event; it has ${EVENT_FIELDS.join(', ')} (11 §2, D463).` })
		if (!isUuidV7(item.lifecycleId)) issues.push({ code: 'semantic.invalid_id', path: jsonPointer(at, 'lifecycleId'), message: 'lifecycleId is the internal ID (a lowercase UUIDv7) of a Lifecycle (11 §7.3).' })
		if (!isUuidV7(item.event)) issues.push({ code: 'semantic.invalid_id', path: jsonPointer(at, 'event'), message: 'event is stored as the element ID (a lowercase UUIDv7) of a public event; write_semantic_nodes takes its key (11 §7.3, D323).' })
		else if (isUuidV7(item.lifecycleId)) {
			const key = `${item.lifecycleId} ${item.event}`
			if (seen.has(key)) issues.push({ code: 'semantic.operation_event_duplicate', path: at, message: `This outcome already triggers the event ${item.event} of the Lifecycle ${item.lifecycleId}; list each event once (11 §2, D463).` })
			seen.add(key)
		}
		if (Object.hasOwn(item, 'whenUnavailable')) {
			if (!isUuidV7(item.whenUnavailable)) issues.push({ code: 'semantic.invalid_id', path: jsonPointer(at, 'whenUnavailable'), message: 'whenUnavailable is stored as the ID of a failure outcome of this operation; write_semantic_nodes takes its key (11 §2, D489).' })
			else if (!failures.has(item.whenUnavailable)) issues.push({ code: 'semantic.operation_when_unavailable', path: jsonPointer(at, 'whenUnavailable'), message: `whenUnavailable names ${item.whenUnavailable}, which is not a failure outcome of this operation; it names the failure outcome the operation returns when the event is not available (11 §2, D489).` })
		}
	}
}

/** {@link operationOutcomes} 修過形狀的結果和修過的欄位。 */
const repairedOutcomes = new WeakMap<StoredOutcome, ReadonlySet<string>>()

/** 這個結果的內容是不是形狀不對、讀出時修過（手改 Git；寫入檢查另外報 A 級）：修過的清單少了東西，不能拿來證明。 */
export const outcomeRepaired = (outcome: StoredOutcome): boolean => repairedOutcomes.has(outcome)

/** 這個結果的 `events` 或 `creates` 是不是修過（{@link outcomeRepaired}）：觸發哪些事件、事件不可用或主體已經有了時換成什麼、建立哪份 Lifecycle 都不知道。 */
export const outcomeEventsRepaired = (outcome: StoredOutcome): boolean => ['events', 'creates', 'whenExists'].some(field => repairedOutcomes.get(outcome)?.has(field))

/**
 * 一份操作內容裡的結果（不合法的略過）。`changes`、`returns`、`choices`、`events`、`creates` 的形狀不對時（手改 Git，寫入檢查已經報 A 級）在這裡修好，用它們的地方都不必再防：不是清單的當沒有寫，
 * 清單裡形狀不對的拿掉。形狀對的結果是原來的物件。
 */
export function operationOutcomes(data: unknown): readonly StoredOutcome[] {
	if (!isRecord(data) || !Array.isArray(data.outcomes)) return []
	return data.outcomes.filter((item): item is StoredOutcome => isRecord(item) && isUuidV7(item.id) && typeof item.key === 'string').map(wellShaped)
}

const isNounId = (item: unknown): boolean => typeof item === 'string'
const isChoice = (item: unknown): boolean => isRecord(item) && typeof item.noun === 'string' && (item.fresh === undefined || item.fresh === true)
const isOutcomeEvent = (item: unknown): boolean => isRecord(item) && typeof item.lifecycleId === 'string' && typeof item.event === 'string' && (item.whenUnavailable === undefined || typeof item.whenUnavailable === 'string')

function wellShaped(outcome: StoredOutcome): StoredOutcome {
	const raw = outcome as Readonly<Record<string, unknown>>
	const listed = (value: unknown, entry: (item: unknown) => boolean) => Array.isArray(value) && value.every(entry)
	const given = (key: string) => raw[key] !== undefined
	const bad = new Set([
		...(listed(raw.changes, isNounId) ? [] : ['changes']),
		...(!given('returns') || listed(raw.returns, isNounId) ? [] : ['returns']),
		...(!given('choices') || listed(raw.choices, isChoice) ? [] : ['choices']),
		...(!given('events') || listed(raw.events, isOutcomeEvent) ? [] : ['events']),
		...(!given('creates') || typeof raw.creates === 'string' ? [] : ['creates']),
		...(!given('whenExists') || typeof raw.whenExists === 'string' ? [] : ['whenExists']),
	])
	if (bad.size === 0) return outcome
	const { changes, returns, choices, events, creates, whenExists, ...rest } = raw
	const kept = (value: unknown, entry: (item: unknown) => boolean) => Array.isArray(value) ? value.filter(entry) : undefined
	const [keptReturns, keptChoices, keptEvents] = [kept(returns, isNounId), kept(choices, isChoice), kept(events, isOutcomeEvent)]
	const repaired = {
		...rest,
		changes: kept(changes, isNounId) ?? [],
		...(keptReturns ? { returns: keptReturns } : {}),
		...(keptChoices ? { choices: keptChoices } : {}),
		...(keptEvents ? { events: keptEvents } : {}),
		...(typeof creates === 'string' ? { creates } : {}),
		...(typeof whenExists === 'string' ? { whenExists } : {}),
	} as unknown as StoredOutcome
	repairedOutcomes.set(repaired, bad)
	return repaired
}

/** 一份操作內容裡的結構性引用（格式不對的略過）：`params`、`changes`、`returns`、`choices` → 名詞，`events` → Lifecycle，`creates` → Lifecycle。 */
export type OperationReference = Readonly<{ path: string; relation: string; target: string; event?: string }>

/** 指到名詞的關係。 */
export const OPERATION_NOUN_RELATIONS: readonly string[] = Object.freeze([OPERATION_PARAMS_RELATION, OPERATION_CHANGES_RELATION, OPERATION_RETURNS_RELATION, OPERATION_CHOICES_RELATION])

/** 一份操作內容直接提到的名詞（`params`、`changes`、`returns`、`choices`，照出現的順序、不重複）。 */
export function operationNouns(data: unknown): readonly string[] {
	return [...new Set(operationReferences(data).filter(reference => OPERATION_NOUN_RELATIONS.includes(reference.relation)).map(reference => reference.target))]
}

export function operationReferences(data: unknown): readonly OperationReference[] {
	if (!isRecord(data)) return []
	const found: OperationReference[] = []
	if (Array.isArray(data.params)) for (const [index, item] of data.params.entries()) if (isUuidV7(item)) found.push({ path: `/params/${index}`, relation: OPERATION_PARAMS_RELATION, target: item })
	if (!Array.isArray(data.outcomes)) return found
	for (const [index, outcome] of data.outcomes.entries()) {
		if (!isRecord(outcome)) continue
		const at = `/outcomes/${index}`
		if (Array.isArray(outcome.changes)) for (const [position, item] of outcome.changes.entries()) if (isUuidV7(item)) found.push({ path: `${at}/changes/${position}`, relation: OPERATION_CHANGES_RELATION, target: item })
		if (Array.isArray(outcome.returns)) for (const [position, item] of outcome.returns.entries()) if (isUuidV7(item)) found.push({ path: `${at}/returns/${position}`, relation: OPERATION_RETURNS_RELATION, target: item })
		if (Array.isArray(outcome.choices)) for (const [position, item] of outcome.choices.entries()) if (isRecord(item) && isUuidV7(item.noun)) found.push({ path: `${at}/choices/${position}/noun`, relation: OPERATION_CHOICES_RELATION, target: item.noun })
		if (Array.isArray(outcome.events)) {
			for (const [position, item] of outcome.events.entries()) {
				if (isRecord(item) && isUuidV7(item.lifecycleId)) found.push({ path: `${at}/events/${position}/lifecycleId`, relation: OPERATION_EVENTS_RELATION, target: item.lifecycleId, ...(isUuidV7(item.event) ? { event: item.event } : {}) })
			}
		}
		if (isUuidV7(outcome.creates)) found.push({ path: `${at}/creates`, relation: OPERATION_CREATES_RELATION, target: outcome.creates })
	}
	return found
}

/** 這個結果由系統挑的名詞。 */
export function chosenNouns(outcome: StoredOutcome | undefined): readonly string[] {
	return (outcome?.choices ?? []).map(choice => choice.noun)
}

/** 這個操作的任何一個結果由系統挑的名詞：選到挑它的結果之前沒有值。 */
export function operationChoices(outcomes: readonly StoredOutcome[]): ReadonlySet<string> {
	return new Set(outcomes.flatMap(chosenNouns))
}

/**
 * 寫入前的正規化（D552 (6)）：省略和寫 `[]` 存成同樣的內容。省略的 `changes` 存成空的（比照 Scenario 省略的 `given`，`nodes.ts`），只補形狀對的結果；空的 `params` 不存，
 * 所以既有的檔案不必改寫，以前的版本也讀得懂。
 */
export function withDefaultLists(data: Record<string, unknown>): void {
	if (isEmptyList(data.params)) delete data.params
	if (!Array.isArray(data.outcomes)) return
	data.outcomes = data.outcomes.map(outcome => isRecord(outcome) && !Object.hasOwn(outcome, 'changes') ? { ...outcome, changes: [] } : outcome)
}

const isEmptyList = (value: unknown): boolean => Array.isArray(value) && value.length === 0

/** 這個結果有沒有回傳這個名詞。 */
export function outcomeReturns(outcome: StoredOutcome, noun: string): boolean {
	return outcome.returns?.includes(noun) === true
}

/**
 * 操作的內容，把沒有意義的順序拿掉（21 §5，D516）；只用來比較：Impact 和語意 diff 的 digest、交接的 pin、操作的「值」（`expression-impact.ts`）都用這一份。存的內容照作者寫的順序，不經過這裡。
 * - `params`、結果的 `changes`、`returns`、`choices` 是集合，照（名詞的）ID 排序。空的 `params` 和沒有寫相同（手改 Git 時可能有，D552 (6)）。
 * - `events` 裡不同 Lifecycle 的事件之間沒有先後（不可用時換成哪個結果照 `outcomes` 的順序，D493 (2)），照 Lifecycle 的 ID 分組；同一份 Lifecycle 的事件依序判斷、依序走（D494），留著原本的先後。
 *   `whenUnavailable` 跟著它的事件。
 * - 結果的順序有意義（合成的優先順序，D463 (3)），不動。
 *
 * `events` 裡有形狀不對的項目時（手改 Git）整份不動：分不出是哪一份 Lifecycle 的。
 */
export function withoutListOrder(content: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
	const sorted = (record: Readonly<Record<string, unknown>>, fields: readonly string[]) => Object.fromEntries(Object.entries(record).map(([field, value]) => [field, fields.includes(field) && Array.isArray(value) ? [...value].sort() : value]))
	const lifecycleOf = (event: unknown) => (event as StoredOutcomeEvent).lifecycleId
	const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
	const { params, ...others } = content
	const result = sorted(isEmptyList(params) ? others : content, ['params'])
	if (!Array.isArray(result.outcomes)) return result
	return { ...result, outcomes: result.outcomes.map((outcome) => {
		if (!isRecord(outcome)) return outcome
		const unordered = sorted(outcome, ['changes', 'returns'])
		const chosen = (item: unknown) => (item as StoredChoice).noun
		const lists = Array.isArray(unordered.choices) && unordered.choices.every(isChoice) ? { ...unordered, choices: [...unordered.choices].sort((a, b) => compare(chosen(a), chosen(b))) } : unordered
		// `sort` 是穩定的：同一份 Lifecycle 的事件維持先後。
		return Array.isArray(lists.events) && lists.events.every(isOutcomeEvent) ? { ...lists, events: [...lists.events].sort((a, b) => compare(lifecycleOf(a), lifecycleOf(b))) } : lists
	}) }
}

/** 這個操作的任何一個結果會回傳的名詞。操作前沒有值的是其中沒有 `definedBy` 的（`examples-check.ts` 的 `returnedOnlyAfter`，D515）。 */
export function returnedNouns(outcomes: readonly StoredOutcome[]): ReadonlySet<string> {
	return new Set(outcomes.flatMap(outcome => outcome.returns ?? []))
}

/** 一份操作內容的結果 ID → 結果（給錨點和效果的解析用）。 */
export function outcomeIndex(data: JsonObject | undefined): ReadonlyMap<string, StoredOutcome> {
	return new Map(operationOutcomes(data).map(outcome => [outcome.id, outcome]))
}

/** 結構檢查看到的 Lifecycle：不存在時是 `undefined`（讀不懂的檔案也算，D110）。 */
export type OperationLifecycle = Readonly<{ deleted: boolean; data: unknown }> | undefined

export type OperationFinding = Diagnostic & Readonly<{ level: 'error' | 'warning'; target?: string }>

/**
 * 結果觸發的事件的結構檢查（D489 (3)；21 §2「建模擴充新增的結構性引用」〔共識：D463〕）：Lifecycle 不存在（`operation.event_lifecycle_missing`）、事件不是它的公開事件
 * （`operation.event_missing`）是 B 級（error，擋 merge 和 G2）；Lifecycle 已軟刪除只警告（`operation.event_lifecycle_deleted`，D110），裡面的事件不存在也只寫在
 * 訊息裡。操作本身已軟刪除時 error 降成 warning（D257）。`creates` 和 `params`、`changes`、`returns`、`choices` 照一般規則（衍生索引的 `allowed`）。事件不可用時換結果、
 * 推出的 guard 等語意在 `operation-lifecycle.ts`（建模擴充第 6 步，D463 (3)(4)、D493），這裡不看。
 */
export function operationEventFindings(data: unknown, lifecycleOf: (id: string) => OperationLifecycle, options: Readonly<{ sourceDeleted?: boolean; modelOf: (data: unknown) => Readonly<{ publicEvents: ReadonlyMap<string, unknown>; keyOf(id: string): string | undefined }> | undefined }>): readonly OperationFinding[] {
	const findings: OperationFinding[] = []
	const error = options.sourceDeleted === true ? 'warning' as const : 'error' as const
	for (const reference of operationReferences(data)) {
		if (reference.relation !== OPERATION_EVENTS_RELATION) continue
		const lifecycle = lifecycleOf(reference.target)
		if (!lifecycle) {
			findings.push({ level: error, code: 'operation.event_lifecycle_missing', path: reference.path, target: reference.target, message: `The outcome triggers an event of the Lifecycle ${reference.target}, which does not exist (D110, D489).` })
			continue
		}
		const model = options.modelOf(lifecycle.data)
		const eventPath = reference.path.replace(/\/lifecycleId$/u, '/event')
		const missing = reference.event !== undefined && !model?.publicEvents.has(reference.event)
		const shown = reference.event === undefined ? '' : model?.keyOf(reference.event) ? `${model.keyOf(reference.event)} (${reference.event})` : reference.event
		if (lifecycle.deleted) findings.push({ level: 'warning', code: 'operation.event_lifecycle_deleted', path: reference.path, target: reference.target, message: `The outcome triggers an event of the Lifecycle ${reference.target}, which is deleted${missing ? ` (and has no public event ${shown})` : ''} (D110, D489).` })
		else if (missing) findings.push({ level: error, code: 'operation.event_missing', path: eventPath, target: reference.target, message: model ? `${shown} is not a public event of the Lifecycle ${reference.target}; an outcome triggers a public event (the root's events) (11 §7.3, D489).` : `The event ${shown} cannot be resolved: the content of the Lifecycle ${reference.target} is not valid (validate reports it) (D110).` })
	}
	return findings
}

// ---- MCP 的 key 檢視（24 §1「讀寫工具接受和回傳名稱」〔共識：D323、D324〕）----

/**
 * 寫入的 key 檢視換成存放的形式（`batch.ts` 在套用時呼叫；名詞和 Lifecycle 事件的名稱另外在整批套用之後換）：
 * - 結果的 `id`：有寫就照寫（格式由內容檢查報）；沒寫時沿用這個操作目前同 `key`（ASCII 小寫比對）的結果的 ID，找不到時工具配發（D342、D352 的規則）。
 * - `whenUnavailable`、`whenExists`：寫這個操作的結果的 `key`（ASCII 小寫比對）或 ID，換成 ID；`key` 對不到時拒絕（`semantic.operation_ref_unresolved`）。
 * `existing` 是目前的內容（這一批前面的版本或磁碟上的版本；新建時沒有）。
 */
export function operationFromKeyView(input: Readonly<Record<string, unknown>>, existing: unknown, newId: () => string): Readonly<{ data: Record<string, unknown>; issues: readonly Diagnostic[] }> {
	if (!Array.isArray(input.outcomes)) return { data: { ...input }, issues: [] }
	const before = operationOutcomes(existing)
	const used = new Set<string>()
	for (const outcome of input.outcomes) if (isRecord(outcome) && typeof outcome.id === 'string') used.add(outcome.id)
	const outcomes = input.outcomes.map((outcome) => {
		if (!isRecord(outcome) || Object.hasOwn(outcome, 'id')) return outcome
		const match = typeof outcome.key === 'string' ? before.find(item => outcomeKeyMatch(item.key) === outcomeKeyMatch(outcome.key as string) && !used.has(item.id)) : undefined
		const id = match?.id ?? newId()
		used.add(id)
		return { id, ...outcome }
	})
	const byKey = new Map<string, string>()
	for (const outcome of outcomes) if (isRecord(outcome) && typeof outcome.key === 'string' && typeof outcome.id === 'string' && !byKey.has(outcomeKeyMatch(outcome.key))) byKey.set(outcomeKeyMatch(outcome.key), outcome.id)
	const issues: Diagnostic[] = []
	const resolved = outcomes.map((outcome, index) => {
		if (!isRecord(outcome)) return outcome
		const instead = typeof outcome.whenExists === 'string' && !isUuidV7(outcome.whenExists) ? byKey.get(outcomeKeyMatch(outcome.whenExists)) : undefined
		if (instead === undefined && typeof outcome.whenExists === 'string' && !isUuidV7(outcome.whenExists)) issues.push({ code: 'semantic.operation_ref_unresolved', path: `/outcomes/${index}/whenExists`, message: `${JSON.stringify(outcome.whenExists)} is not the key of an outcome of this operation; whenExists names one of its failure outcomes by key or ID (17 §1.4, D557).` })
		const named = instead === undefined ? outcome : { ...outcome, whenExists: instead }
		if (!Array.isArray(outcome.events)) return named
		const events = outcome.events.map((event, position) => {
			if (!isRecord(event) || typeof event.whenUnavailable !== 'string' || isUuidV7(event.whenUnavailable)) return event
			const id = byKey.get(outcomeKeyMatch(event.whenUnavailable))
			if (id === undefined) issues.push({ code: 'semantic.operation_ref_unresolved', path: `/outcomes/${index}/events/${position}/whenUnavailable`, message: `${JSON.stringify(event.whenUnavailable)} is not the key of an outcome of this operation; whenUnavailable names one of its failure outcomes by key or ID (11 §2, D489).` })
			return id === undefined ? event : { ...event, whenUnavailable: id }
		})
		return { ...named, events }
	})
	return { data: { ...input, outcomes: resolved }, issues }
}

/**
 * 讀取的 key 檢視（{@link operationFromKeyView} 的反向）：沒有 `params` 時補成 `[]`（D552 (6)）；`whenUnavailable`、`whenExists` 寫結果的 `key`（這個操作裡 `key` 唯一，原樣寫回解析回同一個 ID）；名詞和 Lifecycle 的引用由
 * 呼叫端換（`reads.ts`）。
 */
export function operationKeyView(stored: JsonObject): JsonObject {
	const data: JsonObject = Object.hasOwn(stored, 'params') ? stored : { ...stored, params: [] }
	if (!Array.isArray(data.outcomes)) return data
	const keyOf = new Map(operationOutcomes(data).map(outcome => [outcome.id, outcome.key]))
	const named = (holder: Readonly<Record<string, unknown>>, field: 'whenUnavailable' | 'whenExists') => typeof holder[field] === 'string' && keyOf.has(holder[field]) ? { ...holder, [field]: keyOf.get(holder[field])! } : holder
	return {
		...data,
		outcomes: data.outcomes.map((outcome) => {
			if (!isRecord(outcome)) return outcome
			const shown = named(outcome, 'whenExists')
			return Array.isArray(outcome.events) ? { ...shown, events: outcome.events.map(event => isRecord(event) ? named(event, 'whenUnavailable') : event) } : shown
		}),
	} as JsonObject
}
