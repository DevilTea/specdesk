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
 *  * | Scenario `eventPath.events` | 公開事件的元素 ID | 同上 | 同上 |
 *
 * - **輸入**（{@link resolveLifecycleRefsInput}）：`{ id, key }` 物件裡 `id` 優先，`key` 只是參考（讀回來、改了名再原樣送回時不會出錯，
 *   11 §7.3）；ID（UUIDv7）原樣存（目標不存在照 D110 由 validate 報）；其他字串是 `key`，在這一批套用之後的 Lifecycle 裡換成 ID
 *   （`batch.ts` 先換好整批的 Lifecycle，再換引用）。`key` 解析不到（Lifecycle 不存在或讀不懂、沒有這個 `key`）時整批拒絕
 *   （`semantic.lifecycle_ref_unresolved`），和沒有定義的代號一樣：引用不能默默失去追蹤〔推得：D323、D342〕。錨點的 `display` 是讀取時的
 *   輸出欄位，寫回時忽略。
 * - 決策表裡的 Lifecycle 引用（Lifecycle 欄的 member、儲存格的狀態、guard 的事件）在決策表的 key 檢視裡換（W-03e，`decision-table-key-view.ts`，
 *   用這裡的 {@link resolveMemberPath}、{@link resolveStateIn}）。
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
	return out as JsonObject
}

// ---- 輸入 ----

/** 輸入的一個位置：`{ id, key }` 取 `id`（沒有 `id` 時取 `key`），字串原樣；其他值原樣（由內容檢查報錯）。 */
export function written(value: unknown): unknown {
	if (isRecord(value) && Object.keys(value).every(field => field === 'id' || field === 'key')) {
		if (typeof value.id === 'string') return value.id
		if (typeof value.key === 'string') return value.key
	}
	return value
}

/** 看起來是 UUID 的字串（任何版本、大小寫）：不是 `key`（`key` 是 camelCase），不是小寫 UUIDv7 時由內容檢查報 `semantic.invalid_id`。 */
const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

/** 寫的是 `key`（要換成 ID）的字串。 */
export function isKey(value: unknown): value is string {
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
export function resolveMemberPath(model: LifecycleModel, member: readonly unknown[]): Readonly<{ ids: unknown[]; machine?: string; problem?: Readonly<{ index: number; message: string }> }> {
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
export function resolveStateIn(model: LifecycleModel, machine: string | undefined, value: unknown): Readonly<{ id?: unknown; problem?: string }> {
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
	return out
}
