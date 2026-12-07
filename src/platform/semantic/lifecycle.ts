import { createHash } from 'node:crypto'

import { canonicalJsonStringify } from '../../domain/canonical-json'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { DERIVED_FROM_FIELD, SemanticValidationError, validateDerivedFromField } from './schema'

/**
 * Lifecycle 資源的格式和寫入時的內容檢查（P1-17；11 §7.1–§7.2，D231、D232、D234、D241、D243、D250）。merifold 的檢查（`define()`、
 * `verifyAssertions`、預算）在 `lifecycle-check.ts`。
 *
 * **資料形狀**（`semantic/lifecycles/<id>.json`，20 §2；檔案是內部格式，D54）：
 *
 * | 欄位 | 內容 | 依據 |
 * | --- | --- | --- |
 * | `subject` | `{ title, summary }`：主體的 title（一行，D253）和摘要，都必填 | 11 §7.2、D253 |
 * | `model` | merifold 0.2.0 的 Config（`kind: 'fsm'` 或 `'composition'`），原樣存放 | 11 §7.2、D243 |
 * | `events` | 選填，公開事件名稱 → `{ title?, initiator?, condition?, interrupt? }`：title 是 Gherkin 用語（一行）、發動者是 `user`、`service`、`environment`、條件事件只存 `true`；`interrupt` 只存 `true`，標示任何一步都可能發生的中斷（例如崩潰、取消），不算過渡步驟的一種結果（P1-19 的 `single_outcome_step`） | 11 §7.2、D232、D300 |
 * | `states` | 選填，狀態 key → `{ narrative?, transient? }`：敘述（一行，Gherkin 的 Given、Then）、過渡步驟只存 `true`；合成用 `<member 路徑>=<state>`（巢狀合成以 `.` 連接各層，例如 `outer.inner=state`），單一 FSM 直接用狀態名稱 | 11 §7.2、D256 |
 * | `fold` | 選填，`{ member?, merge? }`：投影到哪個 member（member 路徑，要指到 FSM；合成必填、單一 FSM 不寫），`merge` 是細狀態 → 粗狀態 | 11 §7.2、§7.5、D256 |
 * | `notes` | 選填，不屬於規格（D69） | 11 §7.2 |
 *
 * 外殼的條目都是選填：事件沒有 title 或發動者、狀態沒有敘述是整合層的診斷（11 §7.4，P1-19），不擋寫入。
 *
 * **寫入時拒絕**（11 §2：資源本身看得出來、和其他資源無關的錯誤；11 §7.2、§7.4）：
 * - 外殼的格式錯誤（不認得的欄位、必填欄位、值的種類）。
 * - `model` 裡有 merifold 不解讀的欄位（`lifecycle.model_extra_field`）：11 §7.2「`model` 只放 merifold 解讀行為用的欄位」。merifold
 *   只在 Config（最上層和 `defs` 裡的每個宣告）和狀態上保留不認得的欄位（README「Config/state metadata is preserved」），其他位置
 *   本來就由 `define()` 拒絕，所以這裡只檢查這兩種位置，用的是 merifold 0.2.0 的欄位（{@link MERIFOLD_CONFIG_KEYS}、
 *   {@link MERIFOLD_STATE_KEYS}，測試對照 merifold 的 `schema.json`）。title、敘述、過渡步驟都屬於這一類，要寫在外殼。
 * - `model` 裡的識別名稱不是小寫開頭的 camelCase（`lifecycle.invalid_name`，11 §7.2、20 §3）。檢查每個宣告（包括 `defs` 裡的）
 *   的 `id`、`defs` 的名稱、狀態名稱、FSM 轉換的事件名稱（公開和 member 內部的事件都算）、合成的 member 名稱和公開事件名稱、signal（`emits` 的 key）、observable 和 assertion 的名稱（〔推得：D250〕）。
 * - **名稱的三個不重複範圍**（11 §7.2）：member 名稱之間、同一個 member 的狀態名稱之間、公開事件名稱之間。三者在 Config 和外殼
 *   裡都是 JSON object 的 key（`members`、`states`、`events`），範圍內的重複在格式上就不可能；不同範圍同名（例如試作變更集模型的
 *   member `merge` 和事件 `merge`）照 RFC 允許，這裡不拒絕。
 * - 外殼引用模型裡沒有的名稱（`lifecycle.unknown_event`、`lifecycle.unknown_member`、`lifecycle.unknown_state`）：外殼和模型在同一
 *   個資源裡，照 11 §2 是寫入時拒絕的錯誤〔推得：11 §2〕；別的資源（錨點、決策表條件、`eventPath`）引用不存在的名稱才照 D110
 *   只產生診斷（11 §7.3）。所以直接修改模型、刪掉一個名稱時，外殼的條目要在同一次寫入裡一起拿掉或改名。
 * - `define()` 的 error（`lifecycle.model_invalid`，`lifecycle-check.ts`）。
 *
 * **digest**（18 §2.1、11 §7.2）：`model` 的 canonical JSON（`canonicalJsonStringify`，key 依字典序、沒有換行）的 SHA-256，寫成
 * `sha256:<hex>`。不存進檔案，讀取時計算（{@link lifecycleDigest}）。外殼和 `notes` 不在雜湊範圍內，所以只改說明時 digest 不變；
 * merifold 不依 key 的順序決定行為（README：key 順序不影響比較、宣告的分析依排序後的 key），所以 key 的順序不算在 digest 裡。
 *
 * **寫入時和讀取時**：
 * - 寫入時（儲存引擎的內容檢查，在獨占鎖裡，`collections.ts`）：上面的格式檢查，加上帶預算的 `define()`，error 拒絕寫入。
 * - 寫入之後（批次寫入的回應，`batch.ts`）和讀取時（`reads.ts`）：`lifecycle-check.ts` 的 {@link checkLifecycle} 算出
 *   `define()` 的 warning、`verifyAssertions` 的 FAIL 和「檢查沒有完成」，都是 D241 的建議性診斷，不擋寫入和 merge。結果是模型的
 *   純函式，依 digest 快取，同一份模型不重算。
 *
 * **接下來的工作項目接上的地方**：
 * - P1-18 錨點：{@link lifecycleNames} 給出公開事件和每個 member 路徑的狀態（`<member 路徑>=<state>`，D256），外殼的 `events[e].condition`
 *   是條件事件的標示。
 * - P1-19 整合層的檢查和檢視（`lifecycle-lint.ts`）：`fold` 這裡檢查名稱存在，細狀態的鏈（a 併進 b、b 又併進 c）不拒絕，由整合層照 D301 處理；折疊、
 *   非決定性和其他 lint 在 `lifecycle-lint.ts`，member 的列舉用 {@link lifecycleMemberDeclarations}。
 * - P1-21 `eventPath`：在 `defineLifecycleModel` 的 definition 上用 merifold 的 `transition()` 重放。
 * - P1-22 衍生 Gherkin：`generateTestPlan(definition, { coverage: { kind: 'effects' } })` 加上外殼的 title 和敘述。
 * - P1-23 改名：`renameConfig` 回傳的 `changes` 對應到外殼的 `events` key、`states` key（`<member>=<state>`）和 `fold` 的名稱。
 */

/** merifold 0.2.0 在 Config（FSM 和合成）上解讀的欄位（`schema.json` 的 `definitions.fsm`、`definitions.composition`）。 */
export const MERIFOLD_CONFIG_KEYS: readonly string[] = Object.freeze(['kind', 'id', 'initial', 'states', 'emits', 'defs', 'members', 'events', 'routes', 'finalMembers', 'assertions', 'observables'])

/** merifold 0.2.0 在狀態上解讀的欄位（`schema.json` 的 `definitions.state`）。 */
export const MERIFOLD_STATE_KEYS: readonly string[] = Object.freeze(['type', 'on'])

/** member、狀態、事件名稱：英文識別名稱，小寫開頭的 camelCase（11 §7.2、20 §3）。 */
export const LIFECYCLE_NAME_PATTERN = /^[a-z][A-Za-z0-9]*$/u

export const LIFECYCLE_INITIATORS = Object.freeze(['user', 'service', 'environment'] as const)
export type LifecycleInitiator = typeof LIFECYCLE_INITIATORS[number]

export type LifecycleEventEntry = Readonly<{ title?: string; initiator?: LifecycleInitiator; condition?: true; interrupt?: true }>
export type LifecycleStateEntry = Readonly<{ narrative?: string; transient?: true }>
export type LifecycleFold = Readonly<{ member?: string; merge?: Readonly<Record<string, string>> }>

export type LifecycleData = Readonly<{
	subject: Readonly<{ title: string; summary: string }>
	model: JsonObject
	events?: Readonly<Record<string, LifecycleEventEntry>>
	states?: Readonly<Record<string, LifecycleStateEntry>>
	fold?: LifecycleFold
	notes?: string
	/** 來源主題（P1-09，11 §7.3〔推得：D250〕）。 */
	derivedFrom?: readonly string[]
}>

/** 合成的 `states` key 裡 member 和狀態之間的分隔（11 §7.2）。 */
export const LIFECYCLE_STATE_KEY_SEPARATOR = '='

/**
 * 模型宣告的名稱，從 Config 的結構直接讀（不需要 `define()` 完成，超過預算時照樣能檢查外殼和解析引用）：
 * - `kind`：最上層是單一 FSM 或合成；不是兩者時是 `undefined`（`define()` 會拒絕）。
 * - `events`：公開事件。合成是 `events` 的 key；單一 FSM 是所有狀態的轉換事件（11 §7.3）。
 * - `states`：單一 FSM 的狀態。
 * - `member(path)`：合成的一個 member 路徑（D256：巢狀合成用 `.` 連接各層 member 名稱，例如 `outer.inner`；一層就是 member
 *   名稱）指到哪裡。指向 FSM 時是它宣告的全部狀態；指向合成（還要往下寫）或找不到宣告時是 `null`；不是模型裡的 member 路徑時是
 *   `undefined`。路徑逐層解析、不先列出全部路徑：同一個合成被很多 member 引用時，路徑數是各層 member 數的乘積（8 層 × 4 個就是
 *   65,536 條），列舉會爆炸。
 */
export type LifecycleNames = Readonly<{
	kind: 'fsm' | 'composition' | undefined
	events: ReadonlySet<string>
	states: ReadonlySet<string>
	member(path: string): ReadonlySet<string> | null | undefined
}>

/** member 路徑各層之間的分隔（D256）。 */
export const LIFECYCLE_MEMBER_PATH_SEPARATOR = '.'

/** member 路徑最多幾層（merifold 的 `maxDepth` 上限也是 128；更深的模型在編譯前就用完預算，寫不進去）。 */
export const MAX_LIFECYCLE_MEMBER_PATH_DEPTH = 128

export function lifecycleNames(model: unknown): LifecycleNames {
	const none = () => undefined
	const empty: LifecycleNames = { kind: undefined, events: new Set(), states: new Set(), member: none }
	if (!isRecord(model)) return empty
	if (model.kind === 'fsm') return { kind: 'fsm', events: fsmEvents(model), states: new Set(keys(model.states)), member: none }
	if (model.kind !== 'composition') return empty
	const resolved = new Map<string, ReadonlySet<string> | null | undefined>()
	const member = (path: string): ReadonlySet<string> | null | undefined => {
		if (!resolved.has(path)) resolved.set(path, resolveMemberPath(model, path))
		return resolved.get(path)
	}
	return { kind: 'composition', events: new Set(keys(model.events)), states: new Set(), member }
}

/**
 * 逐層解析一個 member 路徑，照 merifold 的 lexical lookup：member 先在所在合成自己的 `defs` 找宣告，再往外層找；被引用的合成在
 * 它宣告的位置解析自己的 member。路徑中間的一層要是合成，最後一層是 FSM（回傳狀態）或合成（`null`）。
 */
function resolveMemberPath(model: Record<string, unknown>, path: string): ReadonlySet<string> | null | undefined {
	const segments = path.split(LIFECYCLE_MEMBER_PATH_SEPARATOR)
	if (segments.length > MAX_LIFECYCLE_MEMBER_PATH_DEPTH) return undefined
	let composition: Record<string, unknown> = model
	let scopes: readonly Record<string, unknown>[] = []
	for (const [index, segment] of segments.entries()) {
		const members = isRecord(composition.members) ? composition.members : {}
		if (!Object.hasOwn(members, segment)) return undefined
		const reference = members[segment]
		const inner = [isRecord(composition.defs) ? composition.defs : {}, ...scopes]
		const scope = typeof reference === 'string' ? inner.find(defs => Object.hasOwn(defs, reference)) : undefined
		const declaration = scope ? scope[reference as string] : undefined
		const last = index === segments.length - 1
		if (last) return isRecord(declaration) && declaration.kind === 'fsm' ? new Set(keys(declaration.states)) : null
		if (!isRecord(declaration) || declaration.kind !== 'composition') return undefined
		composition = declaration
		scopes = inner.slice(inner.indexOf(scope!))
	}
	return undefined
}

/**
 * 模型裡的一個 FSM（P1-19 的狀態圖、缺用語和過渡步驟的檢查）：`member` 是 member 路徑（D256；單一 FSM 是 `undefined`），
 * `declaration` 是它的 FSM 宣告，`pointer` 是宣告在 Lifecycle 內容裡的 JSON pointer（例如 `/model/defs/mergeAttempt`）。
 * `origins` 是這個 FSM 的每個事件由哪些公開事件送來（沿著每一層合成的 `events` 往下走；單一 FSM 的事件就是公開事件）；只由
 * signal（`routes`）觸發的事件不在裡面。
 */
export type LifecycleMemberDeclaration = Readonly<{ member: string | undefined; declaration: Record<string, unknown>; pointer: string; origins: ReadonlyMap<string, ReadonlySet<string>> }>

/**
 * 列出模型裡的每個 FSM member 路徑（依 Config 裡 `members` 的順序，深度優先）和它的宣告，照 {@link resolveMemberPath} 的 lexical
 * lookup。路徑數是各層 member 數的乘積，所以最多列 `limit` 個，超過時 `truncated`。解析不到的 member 略過（`define()` 會拒絕）。
 */
export function lifecycleMemberDeclarations(model: unknown, limit: number): Readonly<{ members: readonly LifecycleMemberDeclaration[]; truncated: boolean }> {
	if (!isRecord(model)) return { members: [], truncated: false }
	if (model.kind === 'fsm') return { members: [{ member: undefined, declaration: model, pointer: '/model', origins: new Map([...fsmEvents(model)].map(event => [event, new Set([event])])) }], truncated: false }
	if (model.kind !== 'composition') return { members: [], truncated: false }
	type Scope = Readonly<{ defs: Record<string, unknown>; pointer: string }>
	const members: LifecycleMemberDeclaration[] = []
	let truncated = false
	/** `incoming`：這個合成的每個事件（它自己的 `events` 的 key）由哪些公開事件送來。 */
	const walk = (composition: Record<string, unknown>, pointer: string, prefix: string, scopes: readonly Scope[], depth: number, incoming: ReadonlyMap<string, ReadonlySet<string>>) => {
		const inner: Scope[] = [{ defs: isRecord(composition.defs) ? composition.defs : {}, pointer: jsonPointer(pointer, 'defs') }, ...scopes]
		// 這個合成的事件送到 member 的哪些事件（`events` 的 destinations）：每個 member 的事件由哪些公開事件送來。
		const toMember = new Map<string, Map<string, Set<string>>>()
		for (const [event, destinations] of Object.entries(isRecord(composition.events) ? composition.events : {})) {
			for (const destination of Array.isArray(destinations) ? destinations : []) {
				if (!isRecord(destination) || typeof destination.member !== 'string' || typeof destination.event !== 'string') continue
				const byEvent = toMember.get(destination.member) ?? new Map<string, Set<string>>()
				const origins = byEvent.get(destination.event) ?? new Set<string>()
				for (const origin of incoming.get(event) ?? []) origins.add(origin)
				byEvent.set(destination.event, origins)
				toMember.set(destination.member, byEvent)
			}
		}
		for (const [name, reference] of Object.entries(isRecord(composition.members) ? composition.members : {})) {
			if (truncated) return
			if (typeof reference !== 'string') continue
			const scope = inner.find(item => Object.hasOwn(item.defs, reference))
			const declaration = scope?.defs[reference]
			if (!scope || !isRecord(declaration)) continue
			const path = prefix === '' ? name : `${prefix}${LIFECYCLE_MEMBER_PATH_SEPARATOR}${name}`
			const at = jsonPointer(scope.pointer, reference)
			if (declaration.kind === 'fsm') {
				if (members.length >= limit) {
					truncated = true
					return
				}
				members.push({ member: path, declaration, pointer: at, origins: toMember.get(name) ?? new Map() })
			}
			else if (declaration.kind === 'composition' && depth < MAX_LIFECYCLE_MEMBER_PATH_DEPTH) {
				walk(declaration, at, path, inner.slice(inner.indexOf(scope)), depth + 1, toMember.get(name) ?? new Map())
			}
		}
	}
	walk(model, '/model', '', [], 1, new Map(keys(model.events).map(event => [event, new Set([event])])))
	return { members, truncated }
}

/** snapshot 裡的一個 FSM 葉子：member 路徑（單一 FSM 是 `undefined`）和狀態。 */
export type SnapshotLeaf = Readonly<{ member: string | undefined; state: string }>

/**
 * merifold 的 snapshot 換成 FSM 葉子，依 snapshot 的 member 順序：單一 FSM 的 snapshot 是 `{ <根的 id>: <state> }`；合成以 `.`
 * 連接各層 member（D256）。snapshot 換成狀態 key 只有這一份寫法：衍生路徑（`derived-paths.ts`）、`eventPath` 重放
 * （`event-path.ts`）、整合層的可用事件表和折疊（`lifecycle-lint.ts`）都用它，彼此不會不一致。
 */
export function snapshotStateEntries(snapshot: unknown, fsm: boolean): readonly SnapshotLeaf[] {
	if (!isRecord(snapshot)) return []
	if (fsm) return Object.values(snapshot).filter((value): value is string => typeof value === 'string').map(state => ({ member: undefined, state }))
	const entries: SnapshotLeaf[] = []
	const walk = (node: Record<string, unknown>, prefix: string) => {
		for (const [member, value] of Object.entries(node)) {
			const path = prefix === '' ? member : `${prefix}${LIFECYCLE_MEMBER_PATH_SEPARATOR}${member}`
			if (typeof value === 'string') entries.push({ member: path, state: value })
			else if (isRecord(value)) walk(value, path)
		}
	}
	walk(snapshot, '')
	return entries
}

/** 一個葉子的狀態 key：單一 FSM 是狀態名稱，合成是 `<member 路徑>=<state>`（11 §7.2、D256）。 */
export function stateEntryKey(entry: SnapshotLeaf): string {
	return entry.member === undefined ? entry.state : `${entry.member}${LIFECYCLE_STATE_KEY_SEPARATOR}${entry.state}`
}

/** merifold 的 snapshot 換成狀態 key（{@link snapshotStateEntries} 加上 {@link stateEntryKey}）。 */
export function snapshotStateKeys(snapshot: unknown, fsm: boolean): readonly string[] {
	return snapshotStateEntries(snapshot, fsm).map(stateEntryKey)
}

/** 一個 Lifecycle 的狀態 key（`states` 外殼、錨點的 `state`）指到哪裡；不存在時說明是 member 還是狀態不存在。 */
export function resolveLifecycleStateKey(names: LifecycleNames, key: string): Readonly<{ ok: true; member?: string; state: string }> | Readonly<{ ok: false; missing: 'member' | 'state'; member?: string }> {
	if (names.kind !== 'composition') return names.states.has(key) ? { ok: true, state: key } : { ok: false, missing: 'state' }
	const at = key.indexOf(LIFECYCLE_STATE_KEY_SEPARATOR)
	if (at < 0) return { ok: false, missing: 'member' }
	const member = key.slice(0, at)
	const state = key.slice(at + 1)
	const states = names.member(member)
	if (states === undefined || states === null) return { ok: false, missing: 'member', member }
	return states.has(state) ? { ok: true, member, state } : { ok: false, missing: 'state', member }
}

/** `model` 的 digest（18 §2.1）：canonical JSON 的 SHA-256。 */
export function lifecycleDigest(model: unknown): string {
	return `sha256:${createHash('sha256').update(canonicalJsonStringify(model), 'utf8').digest('hex')}`
}

class Issues {
	readonly list: Diagnostic[] = []

	add(code: string, path: string, message: string): void {
		this.list.push({ code, path, message })
	}
}

/**
 * 檢查一份 Lifecycle 內容本身（不跑 merifold 的 `define()`，不讀其他資源）：外殼的格式、`model` 裡多出來的欄位、名稱的寫法、外殼
 * 引用的名稱存在。回傳的診斷是空的就通過；`define()` 的 error 由 `lifecycle-check.ts` 另外檢查。
 */
export function validateLifecycleData(data: unknown): readonly Diagnostic[] {
	const issues = new Issues()
	if (!isRecord(data)) {
		issues.add('semantic.invalid_value', '', 'A Lifecycle is a JSON object.')
		return issues.list
	}
	fields(issues, data, '', ['subject', 'model', 'events', 'states', 'fold', 'notes', DERIVED_FROM_FIELD])
	// 外殼選填的 `derivedFrom`：來源主題（P1-09；11 §7.3、21 §3〔推得：D250〕），格式和語意節點的相同；目標的種類在寫入時檢查（`collections.ts`）。
	issues.list.push(...validateDerivedFromField(data))
	if (data.subject === undefined) issues.add('semantic.required', '/subject', 'subject is required: { title, summary } of the subject this Lifecycle describes (11 §7.2).')
	else if (!isRecord(data.subject)) issues.add('semantic.invalid_value', '/subject', 'subject is an object { title, summary }.')
	else {
		fields(issues, data.subject, '/subject', ['title', 'summary'])
		text(issues, data.subject, '/subject', 'title', true, true)
		text(issues, data.subject, '/subject', 'summary', true, false)
	}
	if (data.notes !== undefined && typeof data.notes !== 'string') issues.add('semantic.invalid_value', '/notes', 'notes is text.')
	if (data.model === undefined) {
		issues.add('semantic.required', '/model', 'model is required: a Lifecycle model (11 §7.2).')
		return issues.list
	}
	if (!isRecord(data.model)) {
		issues.add('semantic.invalid_value', '/model', 'model is a Lifecycle model object (kind fsm or composition).')
		return issues.list
	}
	declaration(issues, data.model, '/model')
	const names = lifecycleNames(data.model)
	events(issues, data.events, names)
	states(issues, data.states, names)
	fold(issues, data.fold, names)
	return issues.list
}

/**
 * 批次寫入準備一份 Lifecycle（`batch.ts`）：檢查內容本身，不改寫內容。診斷的位置就是呼叫端寫的位置。內容不合法時丟出
 * {@link SemanticValidationError}。
 */
export function prepareLifecycleData(input: unknown): Readonly<{ data: JsonObject; mapPath: (path: string) => string }> {
	const local = validateLifecycleData(input)
	if (local.length > 0) throw new SemanticValidationError('The lifecycle is not valid.', local)
	return { data: input as JsonObject, mapPath: path => path }
}

// ---- 內部的檢查 ----

function keys(value: unknown): string[] {
	return isRecord(value) ? Object.keys(value) : []
}

function fsmEvents(config: Record<string, unknown>): Set<string> {
	const result = new Set<string>()
	for (const state of Object.values(isRecord(config.states) ? config.states : {})) {
		for (const event of keys(isRecord(state) ? state.on : undefined)) result.add(event)
	}
	return result
}

/** 一個宣告（最上層或 `defs` 裡的）：只放 merifold 解讀的欄位，名稱是 camelCase；遞迴檢查 `defs`。 */
function declaration(issues: Issues, config: Record<string, unknown>, path: string): void {
	for (const key of Object.keys(config)) {
		if (!MERIFOLD_CONFIG_KEYS.includes(key)) issues.add('lifecycle.model_extra_field', jsonPointer(path, key), extraField(key))
	}
	// 每個宣告的 `id`（根的 `id` 和 `defs` 裡的）也是識別名稱（11 §7.2〔推得：D250〕）；不是字串時由 `define()` 拒絕。
	if (typeof config.id === 'string') name(issues, jsonPointer(path, 'id'), config.id, 'id')
	if (isRecord(config.states)) {
		for (const [state, value] of Object.entries(config.states)) {
			const at = jsonPointer(jsonPointer(path, 'states'), state)
			name(issues, at, state, 'state')
			if (!isRecord(value)) continue
			for (const key of Object.keys(value)) {
				if (!MERIFOLD_STATE_KEYS.includes(key)) issues.add('lifecycle.model_extra_field', jsonPointer(at, key), extraField(key))
			}
			if (isRecord(value.on)) for (const event of Object.keys(value.on)) name(issues, jsonPointer(jsonPointer(at, 'on'), event), event, 'event')
		}
	}
	if (config.kind === 'composition') {
		for (const member of keys(config.members)) name(issues, jsonPointer(jsonPointer(path, 'members'), member), member, 'member')
		for (const event of keys(config.events)) name(issues, jsonPointer(jsonPointer(path, 'events'), event), event, 'event')
	}
	// 模型裡其他的識別名稱（11 §7.2〔推得：D250〕）：signal（`emits` 的 key）、observable、assertion 的名稱。
	for (const signal of keys(config.emits)) name(issues, jsonPointer(jsonPointer(path, 'emits'), signal), signal, 'signal')
	for (const observable of keys(config.observables)) name(issues, jsonPointer(jsonPointer(path, 'observables'), observable), observable, 'observable')
	for (const assertion of keys(config.assertions)) name(issues, jsonPointer(jsonPointer(path, 'assertions'), assertion), assertion, 'assertion')
	if (isRecord(config.defs)) {
		for (const [key, value] of Object.entries(config.defs)) {
			const at = jsonPointer(jsonPointer(path, 'defs'), key)
			name(issues, at, key, 'declaration')
			if (isRecord(value)) declaration(issues, value, at)
		}
	}
}

function extraField(key: string): string {
	return `${key} is not a field the Lifecycle model reads. model holds only what the Lifecycle model check uses to interpret behavior; titles, narratives and transient flags go in the envelope (events, states, subject) so that editing them does not change the model digest (11 §7.2).`
}

function name(issues: Issues, path: string, value: string, kind: 'member' | 'state' | 'event' | 'id' | 'declaration' | 'signal' | 'observable' | 'assertion'): void {
	if (!LIFECYCLE_NAME_PATTERN.test(value))
		issues.add('lifecycle.invalid_name', path, `The ${kind} name ${JSON.stringify(value)} is not an English identifier in camelCase starting with a lowercase letter (11 §7.2, 20 §3); every identifier in model is, and the wording goes in the envelope.`)
}

function events(issues: Issues, value: unknown, names: LifecycleNames): void {
	if (value === undefined) return
	if (!isRecord(value)) {
		issues.add('semantic.invalid_value', '/events', 'events maps each public event name to { title?, initiator?, condition?, interrupt? }.')
		return
	}
	for (const [event, entry] of Object.entries(value)) {
		const at = jsonPointer('/events', event)
		if (!names.events.has(event))
			issues.add('lifecycle.unknown_event', at, names.kind === 'composition'
				? `${event} is not a public event of the model (a key of the composition's events); member events cannot be described here (11 §7.2, §7.3).`
				: `${event} is not an event of the model (an event on a transition of the FSM) (11 §7.2).`)
		if (!isRecord(entry)) {
			issues.add('semantic.invalid_value', at, 'An event entry is an object { title?, initiator?, condition?, interrupt? }.')
			continue
		}
		fields(issues, entry, at, ['title', 'initiator', 'condition', 'interrupt'])
		text(issues, entry, at, 'title', false, true)
		if (entry.initiator !== undefined && !(LIFECYCLE_INITIATORS as readonly unknown[]).includes(entry.initiator))
			issues.add('semantic.invalid_value', jsonPointer(at, 'initiator'), `initiator is one of ${LIFECYCLE_INITIATORS.join(', ')} (11 §7.2).`)
		if (Object.hasOwn(entry, 'condition') && entry.condition !== true)
			issues.add('semantic.invalid_value', jsonPointer(at, 'condition'), 'condition is stored only as true (a condition event, D232); leave it out otherwise.')
		if (Object.hasOwn(entry, 'interrupt') && entry.interrupt !== true)
			issues.add('semantic.invalid_value', jsonPointer(at, 'interrupt'), 'interrupt is stored only as true (an interruption that can happen at any step, such as a crash; it is not an outcome of a transient step, D300); leave it out otherwise.')
	}
}

function states(issues: Issues, value: unknown, names: LifecycleNames): void {
	if (value === undefined) return
	if (!isRecord(value)) {
		issues.add('semantic.invalid_value', '/states', 'states maps each state key to { narrative?, transient? }.')
		return
	}
	for (const [key, entry] of Object.entries(value)) {
		const at = jsonPointer('/states', key)
		stateKey(issues, at, key, names)
		if (!isRecord(entry)) {
			issues.add('semantic.invalid_value', at, 'A state entry is an object { narrative?, transient? }.')
			continue
		}
		fields(issues, entry, at, ['narrative', 'transient'])
		text(issues, entry, at, 'narrative', false, true)
		if (Object.hasOwn(entry, 'transient') && entry.transient !== true)
			issues.add('semantic.invalid_value', jsonPointer(at, 'transient'), 'transient is stored only as true (an intermediate step, not a state the subject stays in); leave it out otherwise.')
	}
}

function stateKey(issues: Issues, path: string, key: string, names: LifecycleNames): void {
	const resolved = resolveLifecycleStateKey(names, key)
	if (resolved.ok) return
	if (names.kind !== 'composition') {
		issues.add('lifecycle.unknown_state', path, `${key} is not a state of the model (11 §7.2).`)
		return
	}
	if (resolved.missing === 'member') {
		const known = resolved.member !== undefined && names.member(resolved.member) !== undefined
		issues.add('lifecycle.unknown_member', path, resolved.member === undefined
			? `${key} is not <member path>=<state>; a composition's state keys name the member, with nested members joined by . such as outer.inner=state (11 §7.2, D256).`
			: known
				? `The member ${resolved.member} is a composition; continue the member path down to an FSM member, such as ${resolved.member}.<member>=<state> (11 §7.2, D256).`
				: `${resolved.member} is not a member path of the model (member names joined by ., D256).`)
		return
	}
	issues.add('lifecycle.unknown_state', path, `${key.slice(key.indexOf(LIFECYCLE_STATE_KEY_SEPARATOR) + 1)} is not a state of the member ${resolved.member} (11 §7.2).`)
}

function fold(issues: Issues, value: unknown, names: LifecycleNames): void {
	if (value === undefined) return
	if (!isRecord(value)) {
		issues.add('semantic.invalid_value', '/fold', 'fold is an object { member?, merge? }.')
		return
	}
	fields(issues, value, '/fold', ['member', 'merge'])
	let states: ReadonlySet<string> | undefined
	if (names.kind === 'composition') {
		if (value.member === undefined) issues.add('semantic.required', '/fold/member', 'fold.member names the member the abstract view projects onto (11 §7.2).')
		else if (typeof value.member !== 'string') issues.add('semantic.invalid_value', '/fold/member', 'fold.member is a member name.')
		else {
			const found = names.member(value.member)
			if (found === undefined) issues.add('lifecycle.unknown_member', '/fold/member', `${value.member} is not a member path of the model (member names joined by ., D256).`)
			else if (found === null) issues.add('lifecycle.unknown_member', '/fold/member', `The member ${value.member} is a composition; the abstract view projects onto an FSM member, so continue the member path (11 §7.2, D256).`)
			else states = found
		}
	}
	else {
		if (value.member !== undefined) issues.add('semantic.invalid_value', '/fold/member', 'A single-FSM Lifecycle has no members; leave fold.member out (11 §7.2).')
		if (names.kind === 'fsm') states = names.states
	}
	if (value.merge === undefined) return
	if (!isRecord(value.merge)) {
		issues.add('semantic.invalid_value', '/fold/merge', 'fold.merge maps a fine state to the coarse state it folds into.')
		return
	}
	for (const [fine, coarse] of Object.entries(value.merge)) {
		const at = jsonPointer('/fold/merge', fine)
		if (states && !states.has(fine)) issues.add('lifecycle.unknown_state', at, `${fine} is not a state of ${typeof value.member === 'string' ? `the member ${value.member}` : 'the model'} (11 §7.2).`)
		if (typeof coarse !== 'string') issues.add('semantic.invalid_value', at, 'A fold maps a fine state to the name of a coarse state.')
		else if (coarse === fine) issues.add('semantic.invalid_value', at, `${fine} cannot fold into itself; leave it out.`)
		else if (states && !states.has(coarse)) issues.add('lifecycle.unknown_state', at, `${coarse} is not a state of ${typeof value.member === 'string' ? `the member ${value.member}` : 'the model'} (11 §7.2).`)
	}
}

function fields(issues: Issues, value: Record<string, unknown>, path: string, allowed: readonly string[]): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) issues.add('semantic.unknown_field', jsonPointer(path, key), `${key} is not a field here.`)
	}
}

function text(issues: Issues, value: Record<string, unknown>, path: string, field: string, required: boolean, singleLine: boolean): void {
	const item = value[field]
	const at = jsonPointer(path, field)
	if (item === undefined) {
		if (required) issues.add('semantic.required', at, `${field} is required.`)
		return
	}
	if (typeof item !== 'string') issues.add('semantic.invalid_value', at, `${field} is text.`)
	else if (item.trim() === '') issues.add('semantic.required', at, `${field} cannot be empty${required ? '' : '; leave it out instead'}.`)
	else if (singleLine && /[\n\v\f\r\u0085\u2028\u2029]/u.test(item)) issues.add('semantic.invalid_value', at, `${field} is a single line (it becomes a Gherkin step or title, 11 §7.5).`)
}
