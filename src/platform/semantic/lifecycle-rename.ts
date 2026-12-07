import { renameLifecycleConfig, type LifecycleDiagnostic, type Rename, type RenameChange } from 'bedrock/lifecycle'

import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { LIFECYCLE_DEFINE_LIMITS } from './lifecycle-check'
import { LIFECYCLE_MEMBER_PATH_SEPARATOR, LIFECYCLE_NAME_PATTERN, LIFECYCLE_STATE_KEY_SEPARATOR, MAX_LIFECYCLE_MEMBER_PATH_DEPTH } from './lifecycle'

/**
 * Lifecycle 的原子改名（P1-23；11 §7.6、20 §3、24 §1「通用的原子改名」，D57、D234、D250、D256）：member、狀態、事件名稱是保留名稱，
 * 錨點、決策表的條件、`eventPath` 都用它們，所以改名要在同一個交易裡更新所有引用。這個檔案是純函式：算出新的 Lifecycle 內容，以及
 * 舊名稱 → 新名稱的對照（{@link LifecycleRenameMap}），再用對照改寫 Rule、Clause、Scenario；讀檔、revision 和交易在 `batch.ts` 的
 * `applyLifecycleRename`。
 *
 * **改模型**（11 §7.6，D234）：`renames` 原樣交給 merifold 0.2.0 的 `renameLifecycleConfig(config, renames)`。每一筆是
 * `{ kind, path?, from, to }`，`kind` 是 merifold 的五種（`state`、`event`、`member`、`signal`、`observable`；11 §7.6 寫成
 * `'state' | 'event' | 'member' | …`），`path` 是宣告所在的位置（`["defs", "mergeAttempt"]`，預設是最上層）。三種命名空間分開，
 * 可以互換名稱（同時套用）。`renameLifecycleConfig` 失敗時（名稱衝突、未知的名稱或路徑、超過檢查預算）沒有任何部分被套用，整批拒絕。
 * - 預算用 `defineLifecycle()` 的上限（{@link LIFECYCLE_DEFINE_LIMITS}，merifold 的 `renameLifecycleConfig` 接受同一組 `validation` 上限）。
 * - `to` 先檢查是小寫開頭的 camelCase（11 §7.2：`model` 裡所有的識別名稱都是這種寫法）；merifold 接受任何字串，不合的名稱寫入時
 *   一定被 `lifecycle.ts` 拒絕，先在這裡指出是哪一筆改名。
 *
 * **對照**（11 §7.6「依 `changes` 更新外殼的 key、所有錨點、決策表的條件和 `eventPath`」）：`changes` 列出 Config 裡每一處被改寫的
 * key 和值（以回傳的 Config 裡的路徑表示），但外部引用寫的是 member 路徑（D256），同一個宣告可能被好幾個 member 引用，所以要先把每一筆
 * 改名對到宣告（`renames` 的 `path`），再照 merifold 的 lexical lookup 解析每個 member 路徑落在哪些宣告（{@link resolveMemberDeclarations}，
 * 和 `lifecycle.ts` 的 `resolveMemberPath` 同一個規則）：
 * - 狀態：`path` 那個 FSM 宣告的狀態。所有解析到那個宣告的 member 路徑的 `<member 路徑>=<state>` 都改（單一 FSM 是最上層）。
 * - member：`path` 那個合成宣告的 member。member 路徑裡由那個合成解析的那一段改名。
 * - 事件：只有最上層的公開事件（合成的 `events`、單一 FSM 的轉換事件）會被外部引用（11 §7.3、§7.5）；member 內部事件的改名只改模型。
 * - signal、observable：外部沒有引用，只改模型。
 * 每一筆有效的改名（`from` 和 `to` 不同）都要在 `changes` 裡找到宣告那一層的 key 被改寫（例如 `defs/mergeAttempt/states/outcomePending`），
 * 找不到表示這裡對 merifold 路徑的理解和 merifold 不一致，丟出錯誤（不寫入任何東西），不猜。
 *
 * **改寫的引用**（都以舊的模型解析；解析不到的引用原本就是 D110 的問題，原樣保留）：
 * - Lifecycle 的外殼：`events` 的 key、`states` 的 key（`<member 路徑>=<state>` 或狀態名稱）、`fold.member`、`fold.merge` 的 key 和值。
 * - Rule、Clause 的 `anchors[]`（`lifecycleId` 是這份 Lifecycle 的）：`event`、`state`。
 * - 決策表：引用這份 Lifecycle 的條件的 `member`，以及 `rules[].when`、`infeasible[].when` 裡那個條件的值（狀態名稱）；
 *   `guards[].event` 是同一個節點裡這份 Lifecycle 的 condition 錨點的事件時一起改（11 §7.3：guard 只寫事件名稱，屬於哪個 Lifecycle
 *   由同一條 Rule 的 condition 錨點決定；D274 保證同一個名稱不會同時指兩個 Lifecycle）。
 * - Scenario 的 `eventPath`（`lifecycleId` 是這份 Lifecycle 的）：`events`。
 */

/** merifold 0.2.0 `renameLifecycleConfig` 的名稱種類（README「Explicit renames」）。 */
export const LIFECYCLE_RENAME_KINDS = Object.freeze(['state', 'event', 'member', 'signal', 'observable'] as const)
export type LifecycleRenameKind = typeof LIFECYCLE_RENAME_KINDS[number]

/** 一次改名最多幾筆（實作的上限，不是規格；merifold 對每一筆都計入工作量）。 */
export const MAX_LIFECYCLE_RENAMES = 200

export type LifecycleRename = Readonly<{ kind: LifecycleRenameKind; path?: readonly string[]; from: string; to: string }>

/**
 * 舊名稱 → 新名稱，全部以改名之前的模型解析。名稱解析不到（引用本來就不存在）時原樣回傳。
 * - `event`：最上層的公開事件。
 * - `stateKey`：外殼和錨點用的狀態 key（單一 FSM 是狀態名稱，合成是 `<member 路徑>=<state>`）。
 * - `memberPath`：member 路徑（`fold.member`、決策表條件的 `member`）。
 * - `memberState`：某個 member 路徑（單一 FSM 是 `undefined`）的一個狀態名稱（`fold.merge`、決策表 `when` 的值）。
 * - `changed`：有沒有任何外部引用可能改變（狀態、member、最上層事件的有效改名）。
 */
export type LifecycleRenameMap = Readonly<{
	changed: boolean
	event(name: string): string
	stateKey(key: string): string
	memberPath(path: string): string
	memberState(memberPath: string | undefined, state: string): string
}>

export type LifecycleRenameOutcome =
	| Readonly<{ ok: true; data: JsonObject; map: LifecycleRenameMap; changes: readonly Readonly<{ path: string; before: string; after: string }>[] }>
	| Readonly<{ ok: false; diagnostics: readonly Diagnostic[] }>

/** 宣告的位置當 Map 的 key（`[]` 是最上層，`["defs","x"]`、`["defs","x","defs","y"]`）。 */
function declarationKey(path: readonly string[]): string {
	return JSON.stringify(path)
}

/**
 * 對 Lifecycle 內容（`lifecycle.ts` 的格式，已經寫進去的版本）套用改名：新的內容（模型和外殼）、舊 → 新的對照，以及 merifold 的
 * `changes`（位置換成資源內容裡的 JSON pointer，`/model/...`）。失敗時回傳診斷，位置是請求裡的 `/renames/<i>/<欄位>`；模型本身的
 * 錯誤（只會出現在繞過服務修改的檔案）在 `/model/...`。
 */
export function renameLifecycle(data: JsonObject, renames: readonly LifecycleRename[]): LifecycleRenameOutcome {
	const names: Diagnostic[] = []
	for (const [index, rename] of renames.entries()) {
		if (isRecord(rename) && typeof rename.to === 'string' && !LIFECYCLE_NAME_PATTERN.test(rename.to))
			names.push({ code: 'lifecycle.invalid_name', path: `/renames/${index}/to`, message: `${JSON.stringify(rename.to)} is not an English identifier in camelCase starting with a lowercase letter; every name in a Lifecycle model is (11 §7.2, 20 §3).` })
	}
	if (names.length > 0) return { ok: false, diagnostics: names }
	const model = data.model
	const result = renameLifecycleConfig(model, renames as readonly Rename[], { validation: LIFECYCLE_DEFINE_LIMITS })
	if (!result.ok) return { ok: false, diagnostics: result.diagnostics.map(renameDiagnostic) }
	const map = renameMap(model, renames, result.changes)
	const renamedModel = JSON.parse(JSON.stringify(result.config)) as JsonObject
	const next: Record<string, unknown> = { ...data, model: renamedModel }
	if (isRecord(data.events)) next.events = renameKeys(data.events, map.event)
	if (isRecord(data.states)) next.states = renameKeys(data.states, map.stateKey)
	if (isRecord(data.fold)) next.fold = renameFold(data.fold, map)
	return {
		ok: true,
		data: next as JsonObject,
		map,
		changes: result.changes.map(change => ({ path: change.path.reduce((pointer, segment) => jsonPointer(pointer, segment), '/model'), before: change.before, after: change.after })),
	}
}

function renameDiagnostic(item: LifecycleDiagnostic): Diagnostic {
	const [head, ...rest] = item.path
	const path = head === 'renames' ? rest.reduce((pointer, segment) => jsonPointer(pointer, segment), '/renames') : item.path.reduce((pointer, segment) => jsonPointer(pointer, segment), '/model')
	const code = item.code === 'INVALID_RENAME' ? 'lifecycle.invalid_rename' : item.code === 'VALIDATION_BUDGET_EXCEEDED' ? 'lifecycle.check_incomplete' : 'lifecycle.model_invalid'
	return { code, path, message: `The Lifecycle rename refused the renames, so nothing was renamed (11 §7.6): ${item.code}: ${item.message}` }
}

function renameKeys(record: Readonly<Record<string, unknown>>, rename: (key: string) => string): Record<string, unknown> {
	return Object.fromEntries(Object.entries(record).map(([key, value]) => [rename(key), value]))
}

function renameFold(fold: Readonly<Record<string, unknown>>, map: LifecycleRenameMap): Record<string, unknown> {
	const member = typeof fold.member === 'string' ? fold.member : undefined
	const next: Record<string, unknown> = { ...fold }
	if (member !== undefined) next.member = map.memberPath(member)
	if (isRecord(fold.merge)) {
		const state = (name: string) => map.memberState(member, name)
		next.merge = Object.fromEntries(Object.entries(fold.merge).map(([fine, coarse]) => [state(fine), typeof coarse === 'string' ? state(coarse) : coarse]))
	}
	return next
}

/** 一個 member 路徑每一段由哪個合成宣告解析，最後一段是 FSM 時是哪個宣告；不是模型裡的 member 路徑時是 `undefined`。 */
type MemberDeclarations = Readonly<{ containers: readonly string[]; target?: string }>

/**
 * 逐層解析 member 路徑，記下宣告的位置。規則和 `lifecycle.ts` 的 `resolveMemberPath` 相同（merifold 的 lexical lookup）：member 先在
 * 所在合成自己的 `defs` 找宣告，再往外層找；被引用的合成在它宣告的位置解析自己的 member。
 */
export function resolveMemberDeclarations(model: unknown, path: string): MemberDeclarations | undefined {
	if (!isRecord(model) || model.kind !== 'composition') return undefined
	const segments = path.split(LIFECYCLE_MEMBER_PATH_SEPARATOR)
	if (segments.length > MAX_LIFECYCLE_MEMBER_PATH_DEPTH) return undefined
	let composition: Record<string, unknown> = model
	let compositionPath: readonly string[] = []
	let scopes: readonly Readonly<{ defs: Record<string, unknown>; owner: readonly string[] }>[] = []
	const containers: string[] = []
	for (const [index, segment] of segments.entries()) {
		const members = isRecord(composition.members) ? composition.members : {}
		if (!Object.hasOwn(members, segment)) return undefined
		containers.push(declarationKey(compositionPath))
		const reference = members[segment]
		const inner = [{ defs: isRecord(composition.defs) ? composition.defs : {}, owner: compositionPath }, ...scopes]
		const scope = typeof reference === 'string' ? inner.find(item => Object.hasOwn(item.defs, reference)) : undefined
		if (!scope) return index === segments.length - 1 ? { containers } : undefined
		const declaration = scope.defs[reference as string]
		const declarationPath = [...scope.owner, 'defs', reference as string]
		if (index === segments.length - 1) return isRecord(declaration) && declaration.kind === 'fsm' ? { containers, target: declarationKey(declarationPath) } : { containers }
		if (!isRecord(declaration) || declaration.kind !== 'composition') return undefined
		composition = declaration
		compositionPath = declarationPath
		scopes = inner.slice(inner.indexOf(scope))
	}
	return undefined
}

function samePath(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((segment, index) => segment === right[index])
}

/**
 * 從 `renames`（merifold 已經驗證過：每一筆的宣告、種類、`from` 都存在，改名之後不衝突）和 `changes` 算出對照。每一筆有效的狀態、
 * member、最上層事件改名，都要在 `changes` 裡看到宣告那一層的 key 被改寫。
 */
function renameMap(model: unknown, renames: readonly LifecycleRename[], changes: readonly RenameChange[]): LifecycleRenameMap {
	const states = new Map<string, Map<string, string>>()
	const members = new Map<string, Map<string, string>>()
	const events = new Map<string, string>()
	const add = (table: Map<string, Map<string, string>>, key: string, from: string, to: string) => {
		const entry = table.get(key) ?? new Map<string, string>()
		entry.set(from, to)
		table.set(key, entry)
	}
	const rootIsFsm = isRecord(model) && model.kind === 'fsm'
	for (const rename of renames) {
		if (rename.from === rename.to) continue
		const at = rename.path ?? []
		let declared: (change: RenameChange) => boolean
		if (rename.kind === 'state') {
			add(states, declarationKey(at), rename.from, rename.to)
			declared = change => samePath(change.path, [...at, 'states', rename.to])
		}
		else if (rename.kind === 'member') {
			add(members, declarationKey(at), rename.from, rename.to)
			declared = change => samePath(change.path, [...at, 'members', rename.to])
		}
		else if (rename.kind === 'event' && at.length === 0) {
			events.set(rename.from, rename.to)
			declared = rootIsFsm
				? change => change.path.length === 4 && change.path[0] === 'states' && change.path[2] === 'on' && change.path[3] === rename.to
				: change => samePath(change.path, ['events', rename.to])
		}
		else continue
		if (!changes.some(change => change.before === rename.from && change.after === rename.to && declared(change)))
			throw new Error(`The Lifecycle rename did not report the declaration of the ${rename.kind} ${rename.from} → ${rename.to} at ${JSON.stringify(at)}; the references were not rewritten.`)
	}
	const changed = states.size > 0 || members.size > 0 || events.size > 0
	const resolved = new Map<string, MemberDeclarations | undefined>()
	const resolve = (path: string) => {
		if (!resolved.has(path)) resolved.set(path, resolveMemberDeclarations(model, path))
		return resolved.get(path)
	}
	const memberPath = (path: string): string => {
		const found = resolve(path)
		if (!found) return path
		return path.split(LIFECYCLE_MEMBER_PATH_SEPARATOR).map((segment, index) => members.get(found.containers[index]!)?.get(segment) ?? segment).join(LIFECYCLE_MEMBER_PATH_SEPARATOR)
	}
	const memberState = (path: string | undefined, state: string): string => {
		const target = path === undefined ? (rootIsFsm ? declarationKey([]) : undefined) : resolve(path)?.target
		return (target === undefined ? undefined : states.get(target)?.get(state)) ?? state
	}
	return {
		changed,
		event: name => events.get(name) ?? name,
		memberPath,
		memberState,
		stateKey(key) {
			if (rootIsFsm) return memberState(undefined, key)
			const at = key.indexOf(LIFECYCLE_STATE_KEY_SEPARATOR)
			if (at < 0) return key
			const member = key.slice(0, at)
			return `${memberPath(member)}${LIFECYCLE_STATE_KEY_SEPARATOR}${memberState(member, key.slice(at + 1))}`
		},
	}
}

/**
 * 改寫一條 Rule 或 Clause 對這份 Lifecycle 的引用（錨點、決策表）。沒有任何改變時回傳 `undefined`，呼叫端就不寫這個節點。
 */
export function renameNodeReferences(node: Readonly<Record<string, unknown>>, lifecycleId: string, map: LifecycleRenameMap): Record<string, unknown> | undefined {
	if (!map.changed) return undefined
	let changed = false
	const next: Record<string, unknown> = { ...node }
	const conditionEvents = new Set<string>()
	if (Array.isArray(node.anchors)) {
		next.anchors = node.anchors.map((anchor: unknown) => {
			if (!isRecord(anchor) || anchor.lifecycleId !== lifecycleId) return anchor
			if (anchor.kind === 'condition' && typeof anchor.event === 'string') conditionEvents.add(anchor.event)
			const copy: Record<string, unknown> = { ...anchor }
			if (typeof anchor.event === 'string') copy.event = map.event(anchor.event)
			if (typeof anchor.state === 'string') copy.state = map.stateKey(anchor.state)
			if (copy.event !== anchor.event || copy.state !== anchor.state) changed = true
			return copy
		})
	}
	if (isRecord(node.decisionTable)) {
		const table = renameDecisionTable(node.decisionTable, lifecycleId, map, conditionEvents)
		if (table) {
			next.decisionTable = table
			changed = true
		}
	}
	return changed ? next : undefined
}

function renameDecisionTable(table: Readonly<Record<string, unknown>>, lifecycleId: string, map: LifecycleRenameMap, conditionEvents: ReadonlySet<string>): Record<string, unknown> | undefined {
	let changed = false
	const next: Record<string, unknown> = { ...table }
	// 條件名稱 → 這個條件的 member 路徑（舊的；單一 FSM 是 undefined）。
	const lifecycleConditions = new Map<string, string | undefined>()
	if (Array.isArray(table.conditions)) {
		next.conditions = table.conditions.map((condition: unknown) => {
			if (!isRecord(condition) || condition.lifecycleId !== lifecycleId || typeof condition.name !== 'string') return condition
			const member = typeof condition.member === 'string' ? condition.member : undefined
			lifecycleConditions.set(condition.name, member)
			if (member === undefined) return condition
			const renamed = map.memberPath(member)
			if (renamed === member) return condition
			changed = true
			return { ...condition, member: renamed }
		})
	}
	const when = (value: unknown): unknown => {
		if (!isRecord(value)) return value
		const copy: Record<string, unknown> = { ...value }
		for (const [name, member] of lifecycleConditions) {
			if (!Object.hasOwn(value, name)) continue
			const item = value[name]
			const renamed = typeof item === 'string' ? map.memberState(member, item) : Array.isArray(item) ? item.map(entry => typeof entry === 'string' ? map.memberState(member, entry) : entry) : item
			if (typeof item === 'string' ? renamed !== item : Array.isArray(item) && (renamed as unknown[]).some((entry, index) => entry !== item[index])) {
				copy[name] = renamed
				changed = true
			}
		}
		return copy
	}
	if (lifecycleConditions.size > 0) {
		for (const field of ['rules', 'infeasible'] as const) {
			const list = table[field]
			if (Array.isArray(list)) next[field] = list.map((item: unknown) => isRecord(item) && Object.hasOwn(item, 'when') ? { ...item, when: when(item.when) } : item)
		}
	}
	if (Array.isArray(table.guards) && conditionEvents.size > 0) {
		next.guards = table.guards.map((guard: unknown) => {
			if (!isRecord(guard) || typeof guard.event !== 'string' || !conditionEvents.has(guard.event)) return guard
			const renamed = map.event(guard.event)
			if (renamed === guard.event) return guard
			changed = true
			return { ...guard, event: renamed }
		})
	}
	return changed ? next : undefined
}

/**
 * 一份 Feature、Contract、Scenario 的內容有沒有結構性地引用這份 Lifecycle（錨點、決策表條件、`eventPath`；包括已刪除的內嵌節點）。
 * 衝突中的資源兩邊的版本都用它判斷（D286〔推得〕）。
 */
export function referencesLifecycle(data: unknown, lifecycleId: string): boolean {
	if (!isRecord(data)) return false
	if (isRecord(data.eventPath) && data.eventPath.lifecycleId === lifecycleId) return true
	const nodes = [...(Array.isArray(data.rules) ? data.rules : []), ...(Array.isArray(data.clauses) ? data.clauses : [])]
	return nodes.some(node => isRecord(node) && (
		(Array.isArray(node.anchors) && node.anchors.some(anchor => isRecord(anchor) && anchor.lifecycleId === lifecycleId))
		|| (isRecord(node.decisionTable) && Array.isArray(node.decisionTable.conditions) && node.decisionTable.conditions.some(condition => isRecord(condition) && condition.lifecycleId === lifecycleId))
	))
}

/** 改寫一個 Scenario 的 `eventPath`（指向這份 Lifecycle 時）。沒有任何改變時回傳 `undefined`。 */
export function renameScenarioReferences(data: Readonly<Record<string, unknown>>, lifecycleId: string, map: LifecycleRenameMap): Record<string, unknown> | undefined {
	if (!map.changed) return undefined
	const eventPath = data.eventPath
	if (!isRecord(eventPath) || eventPath.lifecycleId !== lifecycleId || !Array.isArray(eventPath.events)) return undefined
	const events = eventPath.events.map((event: unknown) => typeof event === 'string' ? map.event(event) : event)
	if (events.every((event, index) => event === (eventPath.events as unknown[])[index])) return undefined
	return { ...data, eventPath: { ...eventPath, events } }
}
