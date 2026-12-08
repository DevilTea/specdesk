import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject, type JsonValue } from '../../domain/validation'
import type { LifecycleCompositionElement, LifecycleFsmElement, LifecycleMachineElement } from './lifecycle-elements'
import { elementRef, type LifecycleModel } from './lifecycle-model'

/**
 * 其他資源裡的 Lifecycle 引用的 MCP 寫法（F-04b；11 §7.3〔推得：D323〕、§8〔推得：D323、D324〕，D342）：
 *
 * | 位置 | 存放 | MCP 的輸入 | MCP 的輸出 |
 * | --- | --- | --- | --- |
 * | Rule `anchors[].event` | 公開事件的元素 ID | `key`、ID 或 `{ id, key }` | `{ id, key }`，錨點另外帶 `display` |
 * | Rule `anchors[].state`、`member` | 狀態 ID、member ID 陣列 | 同上（每一層各自） | 同上 |
 * | 決策表 Lifecycle 條件的 `member` | member ID 陣列 | 同上 | 同上 |
 * | 決策表 `rules[].when`、`infeasible[].when` 裡 Lifecycle 條件的值 | 狀態 ID | 同上 | 同上 |
 * | 決策表 `guards[].event` | 事件 ID | 同上；`key` 在這條 Rule 的 condition 錨點的事件裡找 | 同上 |
 * | Scenario `eventPath.events` | 公開事件的元素 ID | 同上 | 同上 |
 *
 * - **輸入**（{@link resolveLifecycleRefsInput}）：`{ id, key }` 物件裡 `id` 優先，`key` 只是參考（讀回來、改了名再原樣送回時不會出錯，
 *   11 §7.3）；ID（UUIDv7）原樣存（目標不存在照 D110 由 validate 報）；其他字串是 `key`，在這一批套用之後的 Lifecycle 裡換成 ID
 *   （`batch.ts` 先換好整批的 Lifecycle，再換引用）。`key` 解析不到（Lifecycle 不存在或讀不懂、沒有這個 `key`）時整批拒絕
 *   （`semantic.lifecycle_ref_unresolved`），和沒有定義的代號一樣：引用不能默默失去追蹤〔推得：D323、D342〕。guard 的 `key` 對到這條 Rule
 *   兩份以上的 Lifecycle 的 condition 錨點事件時分不出是哪一個，拒絕（`semantic.lifecycle_ref_ambiguous`），請寫 ID；這只是輸入的寫法，
 *   存的是 ID，D274 的寫入拒絕已經拿掉（D323）。錨點的 `display` 是讀取時的輸出欄位，寫回時忽略。
 * - **輸出**（{@link decorateLifecycleRefs}）：每個位置換成 `{ id, key }`（解析不到時只有 `id`），錨點加上顯示用的路徑字串 `display`
 *   （事件是 `key`，狀態是 D256 的 `outer.inner=state`）。
 */

/** 讀 Lifecycle：存在而且內容合法時是模型；不存在、讀不懂或內容不合法時是 `undefined`。 */
export type LifecycleModelSource = (id: string) => LifecycleModel | undefined | Promise<LifecycleModel | undefined>

/** 錨點讀取時才有的輸出欄位，寫回時忽略。 */
export const ANCHOR_OUTPUT_FIELDS: readonly string[] = Object.freeze(['display'])

// ---- 輸出 ----

/** 讀取時把 Rule、Scenario 內容裡的 Lifecycle 引用換成 `{ id, key }`（見檔頭）；沒有引用時原樣回傳。 */
export async function decorateLifecycleRefs(kind: string, data: JsonObject, lifecycleOf: LifecycleModelSource): Promise<JsonObject> {
	if (kind === 'scenario') {
		const path = data.eventPath
		if (!isRecord(path) || typeof path.lifecycleId !== 'string' || !Array.isArray(path.events)) return data
		const model = await lifecycleOf(path.lifecycleId)
		return { ...data, eventPath: { ...path, events: path.events.map(event => typeof event === 'string' ? elementRef(model, event) : event as JsonValue) } as JsonObject }
	}
	if (kind !== 'rule') return data
	const out: Record<string, JsonValue> = { ...data }
	const anchorModels = new Map<string, LifecycleModel | undefined>()
	const modelOf = async (id: unknown) => {
		if (typeof id !== 'string') return undefined
		if (!anchorModels.has(id)) anchorModels.set(id, await lifecycleOf(id))
		return anchorModels.get(id)
	}
	if (Array.isArray(data.anchors)) {
		const anchors: JsonValue[] = []
		for (const anchor of data.anchors) {
			if (!isRecord(anchor)) {
				anchors.push(anchor as JsonValue)
				continue
			}
			const model = await modelOf(anchor.lifecycleId)
			if (typeof anchor.event === 'string') anchors.push({ ...anchor, event: elementRef(model, anchor.event), display: model?.eventKey(anchor.event) ?? anchor.event } as JsonObject)
			else if (typeof anchor.state === 'string') {
				const member = Array.isArray(anchor.member) && anchor.member.every(item => typeof item === 'string') ? anchor.member as string[] : undefined
				anchors.push({ ...anchor, state: elementRef(model, anchor.state), ...(member ? { member: member.map(id => elementRef(model, id)) } : {}), display: model?.displayState({ state: anchor.state, ...(member ? { member } : {}) }) ?? anchor.state } as JsonObject)
			}
			else anchors.push(anchor as JsonValue)
		}
		out.anchors = anchors
	}
	const table = data.decisionTable
	if (isRecord(table)) {
		const lifecycleConditions = new Map<string, LifecycleModel | undefined>()
		const decorated: Record<string, JsonValue> = { ...table as Record<string, JsonValue> }
		if (Array.isArray(table.conditions)) {
			const conditions: JsonValue[] = []
			for (const condition of table.conditions) {
				if (!isRecord(condition) || typeof condition.lifecycleId !== 'string') {
					conditions.push(condition as JsonValue)
					continue
				}
				const model = await modelOf(condition.lifecycleId)
				if (typeof condition.name === 'string') lifecycleConditions.set(condition.name, model)
				conditions.push(Array.isArray(condition.member) ? { ...condition, member: condition.member.map(id => typeof id === 'string' ? elementRef(model, id) : id as JsonValue) } as JsonObject : condition as JsonObject)
			}
			decorated.conditions = conditions
		}
		const when = (value: unknown): JsonValue => {
			if (!isRecord(value)) return value as JsonValue
			return Object.fromEntries(Object.entries(value).map(([name, entry]) => {
				if (!lifecycleConditions.has(name)) return [name, entry as JsonValue]
				const model = lifecycleConditions.get(name)
				const one = (item: unknown) => typeof item === 'string' ? elementRef(model, item) : item as JsonValue
				return [name, Array.isArray(entry) ? entry.map(one) : one(entry)]
			}))
		}
		if (Array.isArray(table.rules)) decorated.rules = table.rules.map(rule => isRecord(rule) && rule.when !== undefined ? { ...rule as Record<string, JsonValue>, when: when(rule.when) } : rule as JsonValue)
		if (Array.isArray(table.infeasible)) decorated.infeasible = table.infeasible.map(item => isRecord(item) ? { ...item as Record<string, JsonValue>, when: when(item.when) } : item as JsonValue)
		if (Array.isArray(table.guards)) {
			// guard 的事件屬於這條 Rule 的 condition 錨點的 Lifecycle（11 §8）。
			const guardModel = async (event: string) => {
				for (const anchor of Array.isArray(data.anchors) ? data.anchors : []) {
					if (isRecord(anchor) && anchor.kind === 'condition' && anchor.event === event) return modelOf(anchor.lifecycleId)
				}
				return undefined
			}
			const guards: JsonValue[] = []
			for (const guard of table.guards) guards.push(isRecord(guard) && typeof guard.event === 'string' ? { ...guard as Record<string, JsonValue>, event: elementRef(await guardModel(guard.event), guard.event) } : guard as JsonValue)
			decorated.guards = guards
		}
		out.decisionTable = decorated
	}
	return out as JsonObject
}

// ---- 輸入 ----

/** 輸入的一個位置：`{ id, key }` 取 `id`（沒有 `id` 時取 `key`），字串原樣；其他值原樣（由內容檢查報錯）。 */
function written(value: unknown): unknown {
	if (isRecord(value) && Object.keys(value).every(field => field === 'id' || field === 'key')) {
		if (typeof value.id === 'string') return value.id
		if (typeof value.key === 'string') return value.key
	}
	return value
}

/** 看起來是 UUID 的字串（任何版本、大小寫）：不是 `key`（`key` 是 camelCase），不是小寫 UUIDv7 時由內容檢查報 `semantic.invalid_id`。 */
const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

/** 寫的是 `key`（要換成 ID）的字串。 */
function isKey(value: unknown): value is string {
	return typeof value === 'string' && !isUuidV7(value) && !UUID_LIKE.test(value)
}

/** member 路徑裡第一個寫成 `key` 的值（診斷用）。 */
function firstKey(member: readonly unknown[] | undefined): string {
	return String(member?.map(written).find(isKey) ?? '')
}

function publicEventByKey(model: LifecycleModel, key: string): string | undefined {
	for (const [id, event] of model.publicEvents) if (event.key === key) return id
	return undefined
}

/** member 路徑（每一層可以是 `key` 或 ID）從根往下換成 ID；回傳路徑和指到的機器，解析不到的那一層回報。 */
function resolveMemberPath(model: LifecycleModel, member: readonly unknown[]): Readonly<{ ids: unknown[]; machine?: string; problem?: Readonly<{ index: number; message: string }> }> {
	let machine: string | undefined = model.doc.root
	const ids: unknown[] = []
	for (const [index, raw] of member.entries()) {
		const value = written(raw)
		const composition: LifecycleMachineElement | undefined = machine === undefined ? undefined : model.doc.machines[machine]
		if (!composition || composition.kind !== 'composition') {
			if (isKey(value)) return { ids, problem: { index, message: `${value} cannot be resolved: the member path continues past an FSM (11 §7.2).` } }
			ids.push(value)
			machine = undefined
			continue
		}
		const members: LifecycleCompositionElement['members'] = (composition as LifecycleCompositionElement).members
		let id: unknown = value
		if (isKey(value)) {
			id = Object.entries(members).find(([, item]) => item.key === value)?.[0]
			if (id === undefined) return { ids, problem: { index, message: `${value} is not the key of a direct member of the composition ${composition.key} (11 §7.2).` } }
		}
		ids.push(id)
		machine = typeof id === 'string' ? members[id]?.machine : undefined
	}
	return { ids, ...(machine === undefined ? {} : { machine }) }
}

/** 狀態（`key` 或 ID）在 member 路徑指到的 FSM 裡換成 ID。 */
function resolveStateIn(model: LifecycleModel, machine: string | undefined, value: unknown): Readonly<{ id?: unknown; problem?: string }> {
	if (!isKey(value)) return { id: value }
	const fsm = machine === undefined ? undefined : model.doc.machines[machine]
	if (!fsm || fsm.kind !== 'fsm') return { problem: `${value} cannot be resolved: the member path does not lead to an FSM (11 §7.2).` }
	const id = Object.entries((fsm as LifecycleFsmElement).states).find(([, state]) => state.key === value)?.[0]
	return id === undefined ? { problem: `${value} is not the key of a state of the FSM ${fsm.key}.` } : { id }
}

/**
 * 批次寫入的 Rule、Scenario 內容裡的 Lifecycle 引用換成 ID（見檔頭）。`at` 是內容在請求裡的位置（診斷用）。`lifecycleOf` 回傳這一批
 * 套用之後的 Lifecycle（`lifecycleId` 的暫時代號已經換好）。解析不到的 `key` 收進 `issues`。
 */
export async function resolveLifecycleRefsInput(kind: string, data: Readonly<Record<string, unknown>>, at: string, lifecycleOf: LifecycleModelSource, issues: Diagnostic[]): Promise<Readonly<Record<string, unknown>>> {
	const unresolved = (path: string, value: string, why: string) => issues.push({ code: 'semantic.lifecycle_ref_unresolved', path, message: `${JSON.stringify(value)} does not resolve: ${why} A Lifecycle reference written as a key is resolved in the Lifecycle after this batch; write the element ID instead, or fix the key (11 §7.3, D323).` })
	const modelFor = async (lifecycleId: unknown, path: string, value: string): Promise<LifecycleModel | undefined> => {
		const model = typeof lifecycleId === 'string' && isUuidV7(lifecycleId) ? await lifecycleOf(lifecycleId) : undefined
		if (!model) unresolved(path, value, `the Lifecycle ${String(lifecycleId)} does not exist in this change set after this batch, or its content cannot be read.`)
		return model
	}
	if (kind === 'scenario') {
		const path = data.eventPath
		if (!isRecord(path) || !Array.isArray(path.events)) return data
		const events: unknown[] = []
		for (const [index, raw] of path.events.entries()) {
			const value = written(raw)
			if (!isKey(value)) {
				events.push(value)
				continue
			}
			const itemAt = jsonPointer(jsonPointer(jsonPointer(at, 'eventPath'), 'events'), index)
			const model = await modelFor(path.lifecycleId, itemAt, value)
			const id = model && publicEventByKey(model, value)
			if (model && id === undefined) unresolved(itemAt, value, `it is not the key of a public event of the Lifecycle ${String(path.lifecycleId)}.`)
			events.push(id ?? value)
		}
		return { ...data, eventPath: { ...path, events } }
	}
	if (kind !== 'rule') return data
	const out: Record<string, unknown> = { ...data }
	if (Array.isArray(data.anchors)) {
		const anchors: unknown[] = []
		for (const [index, raw] of data.anchors.entries()) {
			if (!isRecord(raw)) {
				anchors.push(raw)
				continue
			}
			const itemAt = jsonPointer(jsonPointer(at, 'anchors'), index)
			const anchor: Record<string, unknown> = Object.fromEntries(Object.entries(raw).filter(([field]) => !ANCHOR_OUTPUT_FIELDS.includes(field)))
			if (Object.hasOwn(anchor, 'event')) {
				const value = written(anchor.event)
				if (isKey(value)) {
					const model = await modelFor(anchor.lifecycleId, jsonPointer(itemAt, 'event'), value)
					const id = model && publicEventByKey(model, value)
					if (model && id === undefined) unresolved(jsonPointer(itemAt, 'event'), value, `it is not the key of a public event of the Lifecycle ${String(anchor.lifecycleId)}.`)
					anchor.event = id ?? value
				}
				else anchor.event = value
			}
			if (Object.hasOwn(anchor, 'state') || Object.hasOwn(anchor, 'member')) {
				const member = Array.isArray(anchor.member) ? anchor.member : undefined
				const state = written(anchor.state)
				const needs = isKey(state) || (member?.some(item => isKey(written(item))) ?? false)
				if (!needs) {
					anchor.state = state
					if (member) anchor.member = member.map(written)
				}
				else {
					const model = await modelFor(anchor.lifecycleId, jsonPointer(itemAt, isKey(state) ? 'state' : 'member'), isKey(state) ? state : firstKey(member))
					if (model) {
						const path = resolveMemberPath(model, member ?? [])
						if (path.problem) unresolved(jsonPointer(jsonPointer(itemAt, 'member'), path.problem.index), String(written(member![path.problem.index])), path.problem.message)
						else {
							if (member) anchor.member = path.ids
							const resolved = resolveStateIn(model, path.machine, state)
							if (resolved.problem) unresolved(jsonPointer(itemAt, 'state'), String(state), resolved.problem)
							else anchor.state = resolved.id
						}
					}
				}
			}
			anchors.push(anchor)
		}
		out.anchors = anchors
	}
	const table = data.decisionTable
	if (isRecord(table)) {
		const tableAt = jsonPointer(at, 'decisionTable')
		const next: Record<string, unknown> = { ...table }
		/** Lifecycle 條件：名稱 → 模型和 member 路徑指到的 FSM。 */
		const conditions = new Map<string, Readonly<{ model?: LifecycleModel; machine?: string; lifecycleId: unknown }>>()
		if (Array.isArray(table.conditions)) {
			const list: unknown[] = []
			for (const [index, raw] of table.conditions.entries()) {
				if (!isRecord(raw) || !Object.hasOwn(raw, 'lifecycleId')) {
					list.push(raw)
					continue
				}
				const condition: Record<string, unknown> = { ...raw }
				const member = Array.isArray(raw.member) ? raw.member : undefined
				const needsMember = member?.some(item => isKey(written(item))) ?? false
				const model = typeof raw.lifecycleId === 'string' && isUuidV7(raw.lifecycleId) ? await lifecycleOf(raw.lifecycleId) : undefined
				let machine: string | undefined
				if (needsMember && !model) unresolved(jsonPointer(jsonPointer(jsonPointer(tableAt, 'conditions'), index), 'member'), firstKey(member), `the Lifecycle ${String(raw.lifecycleId)} does not exist in this change set after this batch, or its content cannot be read.`)
				else if (model) {
					const path = resolveMemberPath(model, member ?? [])
					if (path.problem && needsMember) unresolved(jsonPointer(jsonPointer(jsonPointer(jsonPointer(tableAt, 'conditions'), index), 'member'), path.problem.index), String(written(member![path.problem.index])), path.problem.message)
					else {
						if (member) condition.member = path.ids
						machine = path.machine
					}
				}
				else if (member) condition.member = member.map(written)
				if (typeof raw.name === 'string') conditions.set(raw.name, { ...(model ? { model } : {}), ...(machine ? { machine } : {}), lifecycleId: raw.lifecycleId })
				list.push(condition)
			}
			next.conditions = list
		}
		const when = (value: unknown, path: string): unknown => {
			if (!isRecord(value)) return value
			return Object.fromEntries(Object.entries(value).map(([name, entry]) => {
				const condition = conditions.get(name)
				if (!condition) return [name, entry]
				const one = (item: unknown, itemAt: string) => {
					const raw = written(item)
					if (!isKey(raw)) return raw
					if (!condition.model) {
						unresolved(itemAt, raw, `the Lifecycle ${String(condition.lifecycleId)} does not exist in this change set after this batch, or its content cannot be read.`)
						return raw
					}
					const resolved = resolveStateIn(condition.model, condition.machine, raw)
					if (resolved.problem) unresolved(itemAt, raw, resolved.problem)
					return resolved.id ?? raw
				}
				return [name, Array.isArray(entry) ? entry.map((item, index) => one(item, jsonPointer(jsonPointer(path, name), index))) : one(entry, jsonPointer(path, name))]
			}))
		}
		if (Array.isArray(table.rules)) next.rules = table.rules.map((rule, index) => isRecord(rule) && rule.when !== undefined ? { ...rule, when: when(rule.when, jsonPointer(jsonPointer(jsonPointer(tableAt, 'rules'), index), 'when')) } : rule)
		if (Array.isArray(table.infeasible)) next.infeasible = table.infeasible.map((item, index) => isRecord(item) ? { ...item, when: when(item.when, jsonPointer(jsonPointer(jsonPointer(tableAt, 'infeasible'), index), 'when')) } : item)
		if (Array.isArray(table.guards)) {
			const anchors = Array.isArray(out.anchors) ? out.anchors : []
			const guards: unknown[] = []
			for (const [index, raw] of table.guards.entries()) {
				if (!isRecord(raw)) {
					guards.push(raw)
					continue
				}
				const value = written(raw.event)
				if (!isKey(value)) {
					guards.push({ ...raw, event: value })
					continue
				}
				// guard 的事件是這條 Rule 的 condition 錨點的事件（11 §8）：`key` 在那些錨點的事件裡找。
				const itemAt = jsonPointer(jsonPointer(jsonPointer(tableAt, 'guards'), index), 'event')
				const candidates = new Map<string, string>()
				for (const anchor of anchors) {
					if (!isRecord(anchor) || anchor.kind !== 'condition' || typeof anchor.event !== 'string' || typeof anchor.lifecycleId !== 'string') continue
					const model = await lifecycleOf(anchor.lifecycleId)
					if (model?.eventKey(anchor.event) === value) candidates.set(anchor.event, anchor.lifecycleId)
				}
				if (candidates.size === 1) guards.push({ ...raw, event: [...candidates.keys()][0] })
				else {
					if (candidates.size === 0) unresolved(itemAt, value, 'it is not the key of an event this Rule anchors as a condition (anchors[] with kind condition); a guard produces one of those events (11 §8).')
					else issues.push({ code: 'semantic.lifecycle_ref_ambiguous', path: itemAt, message: `${JSON.stringify(value)} is the key of condition-anchored events on ${candidates.size} Lifecycles (${[...new Set(candidates.values())].sort().join(', ')}), so the guard cannot tell which one it means; write the event's element ID (11 §8, D323).` })
					guards.push({ ...raw, event: value })
				}
			}
			next.guards = guards
		}
		out.decisionTable = next
	}
	return out
}
