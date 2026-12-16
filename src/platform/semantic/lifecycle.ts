import { createHash } from 'node:crypto'

import { canonicalJsonStringify } from '../../domain/canonical-json'
import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type JsonObject } from '../../domain/validation'

/**
 * Lifecycle 的共用常數，以及分析用的資料（Config 加外殼）的讀法（P1-17、F-04b；11 §7.2，D256、D323、D337）。
 *
 * F-04b 之後 Lifecycle 資源存 specdesk 自己的元素格式（`lifecycle-elements.ts`；存放的內容在其他模組裡用 `lifecycle-model.ts` 讀）。分析
 * 時用 ID 衍生的名稱編譯成 `bedrock/lifecycle` 的 Config（`lifecycle-compile.ts`，D337），編譯結果的 `data` 是這裡的
 * {@link LifecycleData}：Config 加上照編譯名稱寫的外殼（`events`、`states`、`fold`）。整合層的檢查和檢視（`lifecycle-lint.ts`）、衍生
 * 路徑（`derived-paths.ts`）和重放（`event-path.ts`）都在這份資料上算，這裡是它們共用的讀法：公開事件、member 路徑、snapshot 換成
 * 狀態 key（單一 FSM 是狀態名稱，合成是 `<member 路徑>=<state>`，巢狀合成以 `.` 連接，D256）。名稱都是編譯名稱，結果再對回元素
 * （`lifecycle-model.ts`）。
 *
 * {@link lifecycleDigest} 是 Config 的 canonical JSON 的 SHA-256：只給分析結果的快取用（同樣的行為投影編譯出同樣的 Config）。交接和
 * 豁免用的 digest 是元素格式的行為投影（`lifecycle-elements.ts` 的 `lifecycleElementsDigest`，D323、D339）。
 */

/** member、狀態、事件名稱：英文識別名稱，小寫開頭的 camelCase（11 §7.2、20 §3）。 */
export const LIFECYCLE_NAME_PATTERN = /^[a-z][A-Za-z0-9]*$/u

export const LIFECYCLE_INITIATORS = Object.freeze(['user', 'service', 'environment'] as const)
export type LifecycleInitiator = typeof LIFECYCLE_INITIATORS[number]

export type LifecycleEventEntry = Readonly<{ title?: string; initiator?: LifecycleInitiator; condition?: true; interrupt?: true }>
/** 狀態的說明和旗標：`title` 是狀態圖上的短名稱（D437），`narrative` 是衍生 Gherkin 的文字（11 §7.5）。 */
export type LifecycleStateEntry = Readonly<{ title?: string; narrative?: string; transient?: true }>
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

/** 分析用的 Config 的 digest：canonical JSON 的 SHA-256（只給快取用，見檔頭）。 */
export function lifecycleDigest(model: unknown): string {
	return `sha256:${createHash('sha256').update(canonicalJsonStringify(model), 'utf8').digest('hex')}`
}

/** member 路徑的格式（不看 Lifecycle，11 §7.2〔推得：D323〕）：不空的元素 ID 陣列，不超過深度上限；合格時是 `undefined`。 */
export function memberPathProblem(value: unknown): string | undefined {
	if (!Array.isArray(value) || value.length === 0) return 'member is the member path: a non-empty array of member IDs from the root down to the FSM (11 §7.2).'
	if (value.length > MAX_LIFECYCLE_MEMBER_PATH_DEPTH) return `The member path has ${value.length} levels; a model nests at most ${MAX_LIFECYCLE_MEMBER_PATH_DEPTH}.`
	const bad = value.findIndex(item => !isUuidV7(item))
	return bad < 0 ? undefined : `member[${bad}] is not an element ID (a lowercase UUIDv7, 11 §7.2).`
}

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
