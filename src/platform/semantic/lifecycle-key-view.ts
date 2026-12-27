import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject, type JsonValue } from '../../domain/validation'
import {
	validateLifecycleElements,
	type LifecycleElementKind,
	type LifecycleElements,
	type LifecyclePredicate,
} from './lifecycle-elements'
import { SemanticValidationError } from './schema'

/**
 * Lifecycle 的 MCP key 檢視（F-04b；11 §7.2「MCP 的 key 檢視」，D323、D342）：形狀和存放的元素格式（`lifecycle-elements.ts`）相同，但
 * 每一層改成以 `key` 為 key、`id` 放在裡面，元素之間的引用寫 `key`。
 *
 * **讀取**（{@link lifecycleKeyView}）：存放格式換成 key 檢視，每個元素帶 `id`〔推得：D323〕。
 *
 * **寫入是整份取代**（{@link lifecycleFromKeyView}，D342）：
 * - 元素帶 `id` 就是那個既有的元素（可以改 `key`，這就是改名）。這份 Lifecycle 裡找不到的 `id`，只要是小寫 UUIDv7、沒有別的元素使用，
 *   就當成這個元素的 ID（新元素用它，不另外配發），例如 D230 衝突時把自己的版本寫回、刪掉的元素帶原本的 ID 加回來，引用不會斷（D352）。
 *   別種的既有元素正在用的 ID、同一次寫入裡重複的 ID 拒絕（`lifecycle.duplicate_id`），格式不對拒絕（`lifecycle.invalid_id`）。
 * - 沒有 `id` 時沿用同一個範圍裡同 `key` 的既有元素的 ID；範圍照 11 §7.2「`key` 的範圍」：機器在整份 Lifecycle 內，member、狀態、事件、
 *   signal、observable、assertion 在同一台機器內（機器先對應，再在對應到的既有機器裡找）。找不到的 `key` 是新元素，工具配發 ID；既有
 *   元素沒出現就是移除（引用照 11 §7.3「名稱被刪掉時」）。
 * - 一個沒有 `id` 的元素照 `key` 沿用的 ID，同一次寫入裡又被另一個元素用 `id` 明確指定（例如 `a` 用 `id` 改名成 `b`，同時新增一個
 *   沒有 `id` 的 `a`）：照 D342 的字面兩者是同一個 ID，元素 ID 不能重複（11 §7.2），所以拒絕（`lifecycle.duplicate_id`），請分成兩次
 *   寫入〔推得：D342、D57〕。
 * - 元素裡的引用寫 `key`，在它的範圍裡換成 ID：`initial`、`on` 的目標、signal filter 是同一台 FSM 的狀態和事件；`dispatch`、`routes`、
 *   `forward` 的 member 是同一個合成的直接 member，事件和 signal 屬於那個 member 的機器；member 的 `machine` 是機器的 `key`；predicate 的
 *   `member` 是宣告它的合成的直接 member，`is`、`event`、`name` 在選到的機器裡，`signal` 在宣告它的機器裡；assertion 的 `event` 在宣告它
 *   的機器裡；`fold.member` 是從根往下的 member `key` 路徑，`merge` 是那台 FSM 的狀態。解析不到的值原樣留下，由
 *   `validateLifecycleElements` 報出來（寫元素 ID 也解析得到）。
 * - 換好之後跑同一個資源的檢查；診斷的位置換回 key 檢視的位置（{@link KeyViewConversion.mapPath}）。
 * - key 檢視的元素不寫 `key` 欄位：`key` 就是屬性名稱（`semantic.unknown_field`）。
 */

/** key 檢視換成元素格式的結果：`mapPath` 把元素格式的 JSON pointer 換成 key 檢視的位置。 */
export type KeyViewConversion = Readonly<{ data: LifecycleElements; mapPath: (path: string) => string }>

type ChildField = 'states' | 'members' | 'events' | 'signals' | 'observables' | 'assertions'
const CHILD_KINDS: Readonly<Record<ChildField, LifecycleElementKind>> = Object.freeze({ states: 'state', members: 'member', events: 'event', signals: 'signal', observables: 'observable', assertions: 'assertion' })

// ---- 讀取 ----

/** 每個元素 ID 的 `key`。 */
function keysOf(doc: LifecycleElements): Map<string, string> {
	const keys = new Map<string, string>()
	for (const [id, machine] of Object.entries(doc.machines)) {
		keys.set(id, machine.key)
		for (const field of Object.keys(CHILD_KINDS) as ChildField[]) {
			const map = (machine as Record<string, unknown>)[field]
			if (isRecord(map)) for (const [childId, child] of Object.entries(map)) if (isRecord(child) && typeof child.key === 'string') keys.set(childId, child.key)
		}
	}
	return keys
}

/** 元素格式的 JSON pointer 換成 key 檢視的位置：元素 ID 的那一段換成 `key`；key 檢視沒有 `key` 欄位，指向它的位置改指元素本身。 */
function keyViewPath(keyOf: (segment: string) => string | undefined, path: string): string {
	if (path === '' || !path.startsWith('/')) return path
	const segments = path.slice(1).split('/').map(segment => segment.replaceAll('~1', '/').replaceAll('~0', '~'))
	const mapped = segments.map(segment => keyOf(segment) ?? segment)
	if (mapped.length >= 3 && mapped.at(-1) === 'key' && keyOf(segments.at(-2)!) !== undefined) mapped.pop()
	return mapped.reduce((pointer, segment) => jsonPointer(pointer, segment), '')
}

/**
 * 存放格式（元素格式）裡的位置換成 key 檢視的位置（D353）：MCP 和 HTTP 回應裡 Lifecycle 的診斷位置（寫入回應的建議性診斷、讀取的檢查結果、
 * 搜尋的 `fields`、衍生 Gherkin 的診斷）都寫成 key 檢視的名稱位置，和 Agent 寫入的格式一致。validate 和存放的資料維持元素格式。
 */
export function lifecycleKeyViewPath(doc: LifecycleElements): (path: string) => string {
	const keys = keysOf(doc)
	return path => keyViewPath(segment => keys.get(segment), path)
}

/**
 * Lifecycle 檔案的文字內容（例如變更集衝突的兩個版本，23 §4）換成 key 檢視：拿掉引擎管理的 `id`、`deleted`，內容合法時回傳 key 檢視，
 * 讀不懂或不合法時是 `null`。D352 之後把自己的版本寫回就是把這份 key 檢視（帶 `id`）整份寫回，引用不會斷。
 */
export function lifecycleKeyViewOfFile(content: string | null): JsonObject | null {
	if (content === null) return null
	let parsed: unknown
	try { parsed = JSON.parse(content) }
	catch { return null }
	if (!isRecord(parsed)) return null
	const data: Record<string, unknown> = { ...parsed }
	delete data.id
	delete data.deleted
	return validateLifecycleElements(data).length === 0 ? lifecycleKeyView(data as unknown as LifecycleElements) : null
}

/** 存放的元素格式換成 key 檢視（內容要先通過 `validateLifecycleElements`）。 */
export function lifecycleKeyView(doc: LifecycleElements): JsonObject {
	const keys = keysOf(doc)
	const key = (id: unknown): JsonValue => typeof id === 'string' ? keys.get(id) ?? id : id as JsonValue
	const predicate = (value: LifecyclePredicate): JsonObject => {
		const out: JsonObject = {}
		for (const [field, item] of Object.entries(value)) {
			if (field === 'of') out.of = Array.isArray(item) ? item.map(child => predicate(child)) : predicate(item as LifecyclePredicate)
			else if (field === 'if' || field === 'then') out[field] = predicate(item as LifecyclePredicate)
			else if (field === 'member' || field === 'is' || field === 'event' || field === 'name' || field === 'signal') out[field] = key(item)
			else out[field] = item as JsonValue
		}
		return out
	}
	const entries = (map: Readonly<Record<string, Record<string, unknown>>> | undefined, convert: (value: Record<string, unknown>) => JsonObject): JsonObject | undefined => {
		if (map === undefined) return undefined
		return Object.fromEntries(Object.entries(map).map(([id, value]) => {
			const { key: name, ...rest } = value
			return [String(name), { id, ...convert(rest) }]
		}))
	}
	const machines: JsonObject = {}
	for (const [id, machine] of Object.entries(doc.machines)) {
		const out: JsonObject = { id }
		for (const [field, value] of Object.entries(machine)) {
			if (field === 'key') continue
			switch (field) {
				case 'initial':
					out.initial = key(value)
					break
				case 'states':
					out.states = entries(value, state => ({ ...state, ...(isRecord(state.on) ? { on: Object.fromEntries(Object.entries(state.on).map(([event, target]) => [String(key(event)), key(target)])) } : {}) }) as JsonObject)!
					break
				case 'members':
					out.members = entries(value, member => ({ ...member, machine: key(member.machine) }) as JsonObject)!
					break
				case 'events':
					out.events = entries(value, event => ({ ...event, ...(Array.isArray(event.dispatch) ? { dispatch: event.dispatch.map((item: Record<string, unknown>) => ({ member: key(item.member), event: key(item.event) })) } : {}) }) as JsonObject)!
					break
				case 'signals':
					out.signals = entries(value, (signal) => {
						if (isRecord(signal.select)) return { ...signal, select: Object.fromEntries(Object.entries(signal.select).map(([part, ref]) => [part, key(ref)])) } as JsonObject
						if (isRecord(signal.forward) && !Object.hasOwn(signal.forward, 'final')) return { ...signal, forward: { member: key(signal.forward.member), signal: key(signal.forward.signal) } } as JsonObject
						return signal as JsonObject
					})!
					break
				case 'observables':
					out.observables = entries(value, observable => ({ ...observable, predicate: predicate(observable.predicate as LifecyclePredicate) }) as JsonObject)!
					break
				case 'assertions':
					out.assertions = entries(value, (assertion) => {
						const converted: JsonObject = {}
						for (const [part, item] of Object.entries(assertion)) {
							if (part === 'when' || part === 'assert') converted[part] = predicate(item as LifecyclePredicate)
							else if (part === 'event') converted.event = key(item)
							else converted[part] = item as JsonValue
						}
						return converted
					})!
					break
				case 'routes':
					out.routes = (value as readonly Record<string, Record<string, unknown> | Record<string, unknown>[]>[]).map(route => ({
						from: { member: key((route.from as Record<string, unknown>).member), signal: key((route.from as Record<string, unknown>).signal) },
						to: (route.to as Record<string, unknown>[]).map(item => ({ member: key(item.member), event: key(item.event), ...(item.optional === undefined ? {} : { optional: item.optional as boolean }) })),
					}))
					break
				case 'finalMembers':
					out.finalMembers = (value as readonly string[]).map(key)
					break
				default:
					out[field] = value as JsonValue
			}
		}
		machines[machine.key] = out
	}
	const view: JsonObject = { subject: doc.subject as unknown as JsonObject, root: key(doc.root), machines }
	if (doc.fold) {
		view.fold = {
			...(doc.fold.member ? { member: doc.fold.member.map(key) } : {}),
			merge: Object.fromEntries(Object.entries(doc.fold.merge).map(([fine, coarse]) => [String(key(fine)), key(coarse)])),
		}
	}
	if (doc.per !== undefined) view.per = doc.per
	if (doc.notes !== undefined) view.notes = doc.notes
	if (doc.derivedFrom !== undefined) view.derivedFrom = [...doc.derivedFrom]
	return view
}

// ---- 寫入 ----

type ExistingIndex = Readonly<{
	/** 既有元素 ID → 種類。 */
	kinds: ReadonlyMap<string, LifecycleElementKind>
	/** 既有元素 ID → `key`。 */
	keys: ReadonlyMap<string, string>
	/** 既有機器的 `key` → ID。 */
	machines: ReadonlyMap<string, string>
	/** 既有機器 ID → 那台機器裡某一種元素的 `key` → ID。 */
	children: ReadonlyMap<string, ReadonlyMap<ChildField, ReadonlyMap<string, string>>>
}>

function indexExisting(doc: LifecycleElements | undefined): ExistingIndex {
	const kinds = new Map<string, LifecycleElementKind>()
	const keys = new Map<string, string>()
	const machines = new Map<string, string>()
	const children = new Map<string, Map<ChildField, Map<string, string>>>()
	for (const [id, machine] of Object.entries(doc?.machines ?? {})) {
		kinds.set(id, 'machine')
		keys.set(id, machine.key)
		machines.set(machine.key, id)
		const byField = new Map<ChildField, Map<string, string>>()
		for (const field of Object.keys(CHILD_KINDS) as ChildField[]) {
			const map = (machine as Record<string, unknown>)[field]
			const byKey = new Map<string, string>()
			if (isRecord(map)) {
				for (const [childId, child] of Object.entries(map)) {
					kinds.set(childId, CHILD_KINDS[field])
					if (isRecord(child) && typeof child.key === 'string') {
						byKey.set(child.key, childId)
						keys.set(childId, child.key)
					}
				}
			}
			byField.set(field, byKey)
		}
		children.set(id, byField)
	}
	return { kinds, keys, machines, children }
}

/**
 * key 檢視換成元素格式（整份取代，D342）。`existing` 是目前存放的內容（新建時沒有）；`newId` 配發新元素的 ID。內容不合法時丟出
 * `SemanticValidationError`，診斷的位置是 key 檢視裡的位置。
 */
export function lifecycleFromKeyView(input: unknown, existing: LifecycleElements | undefined, newId: () => string): KeyViewConversion {
	const issues: Diagnostic[] = []
	if (!isRecord(input)) throw new SemanticValidationError('The lifecycle is not valid.', [{ code: 'semantic.invalid_value', path: '', message: 'A Lifecycle is a JSON object (the key view: machines keyed by key, each element with its id, 11 §7.2).' }])
	const old = indexExisting(existing)
	// 先收集所有明確寫出的 `id`：照 `key` 沿用的 ID 如果也被明確指定給別的元素，就是 D342 字面上的重複。
	// 同一個 `id` 明確寫在好幾個元素上時，保留它的是「既有的那個」（存放版本裡就是這個 ID、同種同 `key`），其他的拒絕；都不是既有的
	// 時保留第一個（照走訪順序）。`explicit` 是每個明寫的 ID 由誰保留。
	const explicit = new Map<string, string>()
	const heldByExisting = new Set<string>()
	const machinesInput = isRecord(input.machines) ? input.machines : undefined
	const noteExplicit = (value: unknown, at: string, key: string, kind: LifecycleElementKind) => {
		if (!isRecord(value) || typeof value.id !== 'string') return
		const existing = old.kinds.get(value.id) === kind && old.keys.get(value.id) === key
		if (explicit.has(value.id) && (!existing || heldByExisting.has(value.id))) return
		explicit.set(value.id, at)
		if (existing) heldByExisting.add(value.id)
	}
	for (const [machineKey, machine] of Object.entries(machinesInput ?? {})) {
		const at = jsonPointer('/machines', machineKey)
		noteExplicit(machine, at, machineKey, 'machine')
		if (!isRecord(machine)) continue
		for (const field of Object.keys(CHILD_KINDS) as ChildField[]) {
			if (isRecord(machine[field])) for (const [childKey, child] of Object.entries(machine[field])) noteExplicit(child, jsonPointer(jsonPointer(at, field), childKey), childKey, CHILD_KINDS[field])
		}
	}
	const keyOfId = new Map<string, string>()
	/** 這次轉換已經用掉的 ID → 第一個用它的元素的位置：同一個 `id` 明確寫在兩個元素上時，第二個拒絕（元素 ID 不重複，11 §7.2）。 */
	const used = new Map<string, string>()
	/** 決定一個元素的 ID（D342）。 */
	const assign = (value: unknown, key: string, at: string, kind: LifecycleElementKind, byKey: ReadonlyMap<string, string> | undefined): string => {
		if (isRecord(value) && value.id !== undefined) {
			const id = value.id
			const refuse = (code: string, path: string, message: string): string => {
				issues.push({ code, path, message })
				const fresh = newId()
				keyOfId.set(fresh, key)
				return fresh
			}
			if (typeof id !== 'string' || !isUuidV7(id)) return refuse('lifecycle.invalid_id', jsonPointer(at, 'id'), `${JSON.stringify(id)} is not an element ID: element IDs are lowercase UUIDv7 (11 §7.2); leave id out to have the tool assign one (D134).`)
			// D352：不認得的 ID 只要格式正確、這份 Lifecycle 裡沒有別的元素使用，就是這個元素的 ID（新元素用它）。別種的既有元素正在用、
			// 或同一次寫入已經有元素明寫或沿用它，就是重複（元素 ID 在一份 Lifecycle 裡不重複，D57、D323）。
			const owner = old.kinds.get(id)
			if (owner !== undefined && owner !== kind) return refuse('lifecycle.duplicate_id', jsonPointer(at, 'id'), `${id} is the ID of an existing ${owner} of this Lifecycle, so this ${kind} cannot take it; element IDs are unique in a Lifecycle (D352, 11 §7.2).`)
			const holder = explicit.get(id)
			if (holder !== undefined && holder !== at) return refuse('lifecycle.duplicate_id', at, `This ${kind} names the ID ${id}, which ${holder} also names in the same write; element IDs are unique in a Lifecycle (11 §7.2), so each element keeps its own id (D342, D352).`)
			if (used.has(id)) return refuse('lifecycle.duplicate_id', at, `This ${kind} names the ID ${id}, which ${used.get(id)} already takes in the same write; element IDs are unique in a Lifecycle (11 §7.2), so each element keeps its own id (D342, D352).`)
			keyOfId.set(id, key)
			used.set(id, at)
			return id
		}
		const matched = byKey?.get(key)
		if (matched !== undefined) {
			const claimed = explicit.get(matched)
			if (claimed !== undefined) {
				issues.push({ code: 'lifecycle.duplicate_id', path: at, message: `This ${kind} has no id, so it takes the ID ${matched} of the existing ${kind} with the key ${key} (D342); but ${claimed} names that ID explicitly in the same write, and element IDs are unique (11 §7.2). A rename by id and a new element with the old key cannot be written at once: write them in two writes, or give this element no key of an existing one.` })
				const fresh = newId()
				keyOfId.set(fresh, key)
				return fresh
			}
			keyOfId.set(matched, key)
			used.set(matched, at)
			return matched
		}
		const fresh = newId()
		keyOfId.set(fresh, key)
		return fresh
	}

	// 第一輪：每台機器和它的元素的 ID。
	type MachinePlan = { id: string; key: string; at: string; value: unknown; children: Map<ChildField, Map<string, string>> }
	const plans: MachinePlan[] = []
	const machineIds = new Map<string, string>()
	for (const [machineKey, value] of Object.entries(machinesInput ?? {})) {
		const at = jsonPointer('/machines', machineKey)
		const id = assign(value, machineKey, at, 'machine', old.machines)
		machineIds.set(machineKey, id)
		const children = new Map<ChildField, Map<string, string>>()
		if (isRecord(value)) {
			const previous = old.children.get(id)
			for (const field of Object.keys(CHILD_KINDS) as ChildField[]) {
				const map = value[field]
				const byKey = new Map<string, string>()
				if (isRecord(map)) for (const [childKey, child] of Object.entries(map)) byKey.set(childKey, assign(child, childKey, jsonPointer(jsonPointer(at, field), childKey), CHILD_KINDS[field], previous?.get(field)))
				children.set(field, byKey)
			}
		}
		plans.push({ id, key: machineKey, at, value, children })
	}
	const planById = new Map(plans.map(plan => [plan.id, plan]))
	const machineOfMember = (plan: MachinePlan, memberId: string): MachinePlan | undefined => {
		if (!isRecord(plan.value) || !isRecord(plan.value.members)) return undefined
		for (const [memberKey, member] of Object.entries(plan.value.members)) {
			if (plan.children.get('members')?.get(memberKey) !== memberId || !isRecord(member)) continue
			const target = typeof member.machine === 'string' ? machineIds.get(member.machine) ?? member.machine : undefined
			return target === undefined ? undefined : planById.get(target)
		}
		return undefined
	}
	const ref = (map: ReadonlyMap<string, string> | undefined, value: unknown): JsonValue => typeof value === 'string' && map?.has(value) ? map.get(value)! : value as JsonValue

	// 第二輪：元素和引用。
	const entryFields = (value: Record<string, unknown>, at: string): Record<string, unknown> => {
		const rest: Record<string, unknown> = { ...value }
		delete rest.id
		if (Object.hasOwn(rest, 'key')) issues.push({ code: 'semantic.unknown_field', path: jsonPointer(at, 'key'), message: 'In the key view the key of an element is its property name; to rename an element, change the property name and keep its id (D342).' })
		delete rest.key
		return rest
	}
	const machines: Record<string, JsonValue> = {}
	for (const plan of plans) {
		if (!isRecord(plan.value)) {
			machines[plan.id] = plan.value as JsonValue
			continue
		}
		const states = plan.children.get('states')
		const events = plan.children.get('events')
		const signals = plan.children.get('signals')
		const members = plan.children.get('members')
		const memberChildren = (memberValue: unknown, field: ChildField) => typeof memberValue === 'string' ? (() => {
			const target = members?.has(memberValue) ? machineOfMember(plan, members.get(memberValue)!) : undefined
			return target?.children.get(field)
		})() : undefined
		const predicate = (value: unknown): JsonValue => {
			if (!isRecord(value)) return value as JsonValue
			const selected = value.member === undefined ? plan : (typeof value.member === 'string' && members?.has(value.member) ? machineOfMember(plan, members.get(value.member)!) : undefined)
			const out: Record<string, JsonValue> = {}
			for (const [field, item] of Object.entries(value)) {
				if (field === 'of') out.of = Array.isArray(item) ? item.map(predicate) : predicate(item)
				else if (field === 'if' || field === 'then') out[field] = predicate(item)
				else if (field === 'member') out.member = ref(members, item)
				else if (field === 'is') out.is = ref(selected?.children.get('states'), item)
				else if (field === 'event') out.event = ref(selected?.children.get('events'), item)
				else if (field === 'name') out.name = ref(selected?.children.get('observables'), item)
				else if (field === 'signal') out.signal = ref(signals, item)
				else out[field] = item as JsonValue
			}
			return out
		}
		const element: Record<string, JsonValue> = { key: plan.key }
		const rest = entryFields(plan.value, plan.at)
		for (const [field, value] of Object.entries(rest)) {
			const children = plan.children.get(field as ChildField)
			const childMap = (convert: (child: Record<string, unknown>, at: string) => Record<string, JsonValue>): JsonValue => {
				if (!isRecord(value)) return value as JsonValue
				return Object.fromEntries(Object.entries(value).map(([childKey, child]) => {
					const at = jsonPointer(jsonPointer(plan.at, field), childKey)
					const id = children!.get(childKey)!
					if (!isRecord(child)) return [id, child as JsonValue]
					return [id, { key: childKey, ...convert(entryFields(child, at), at) }]
				}))
			}
			switch (field) {
				case 'initial':
					element.initial = ref(states, value)
					break
				case 'states':
					element.states = childMap(state => ({ ...state as Record<string, JsonValue>, ...(isRecord(state.on) ? { on: Object.fromEntries(Object.entries(state.on).map(([event, target]) => [String(ref(events, event)), ref(states, target)])) } : {}) }))
					break
				case 'members':
					element.members = childMap(member => ({ ...member as Record<string, JsonValue>, ...(Object.hasOwn(member, 'machine') ? { machine: ref(machineIds, member.machine) } : {}) }))
					break
				case 'events':
					element.events = childMap(event => ({
						...event as Record<string, JsonValue>,
						...(Array.isArray(event.dispatch) ? { dispatch: event.dispatch.map(item => isRecord(item) ? { ...item as Record<string, JsonValue>, member: ref(members, item.member), event: ref(memberChildren(item.member, 'events'), item.event) } : item as JsonValue) } : {}),
					}))
					break
				case 'signals':
					element.signals = childMap((signal) => {
						const out: Record<string, JsonValue> = { ...signal as Record<string, JsonValue> }
						if (isRecord(signal.select)) out.select = Object.fromEntries(Object.entries(signal.select).map(([part, item]) => [part, ref(part === 'event' ? events : states, item)]))
						if (isRecord(signal.forward) && !Object.hasOwn(signal.forward, 'final')) out.forward = { ...signal.forward as Record<string, JsonValue>, member: ref(members, signal.forward.member), signal: ref(memberChildren(signal.forward.member, 'signals'), signal.forward.signal) }
						return out
					})
					break
				case 'observables':
					element.observables = childMap(observable => ({ ...observable as Record<string, JsonValue>, ...(Object.hasOwn(observable, 'predicate') ? { predicate: predicate(observable.predicate) } : {}) }))
					break
				case 'assertions':
					element.assertions = childMap((assertion) => {
						const out: Record<string, JsonValue> = {}
						for (const [part, item] of Object.entries(assertion)) {
							if (part === 'when' || part === 'assert') out[part] = predicate(item)
							else if (part === 'event') out.event = ref(events, item)
							else out[part] = item as JsonValue
						}
						return out
					})
					break
				case 'routes':
					element.routes = Array.isArray(value)
						? value.map(route => isRecord(route)
							? {
									...route as Record<string, JsonValue>,
									...(isRecord(route.from) ? { from: { ...route.from as Record<string, JsonValue>, member: ref(members, route.from.member), signal: ref(memberChildren(route.from.member, 'signals'), route.from.signal) } } : {}),
									...(Array.isArray(route.to) ? { to: route.to.map(item => isRecord(item) ? { ...item as Record<string, JsonValue>, member: ref(members, item.member), event: ref(memberChildren(item.member, 'events'), item.event) } : item as JsonValue) } : {}),
								}
							: route as JsonValue)
						: value as JsonValue
					break
				case 'finalMembers':
					element.finalMembers = Array.isArray(value) ? value.map(item => ref(members, item)) : value as JsonValue
					break
				default:
					element[field] = value as JsonValue
			}
		}
		machines[plan.id] = element
	}

	const data: Record<string, JsonValue> = {}
	for (const [field, value] of Object.entries(input)) {
		if (field === 'machines') data.machines = machinesInput ? machines : value as JsonValue
		else if (field === 'root') data.root = ref(machineIds, value)
		else if (field === 'fold' && isRecord(value)) data.fold = convertFold(value, input.root, machineIds, planById, machineOfMember)
		else data[field] = value as JsonValue
	}
	const mapPath = (path: string): string => keyViewPath(segment => keyOfId.get(segment), path)
	issues.push(...validateLifecycleElements(data).map(item => ({ ...item, path: mapPath(item.path) })))
	if (issues.length > 0) throw new SemanticValidationError('The lifecycle is not valid.', dedupe(issues))
	return { data: data as unknown as LifecycleElements, mapPath }
}

/** fold 的 member 路徑（從根往下的 member `key`）和 merge 的狀態 `key` 換成 ID。 */
function convertFold(
	fold: Record<string, unknown>,
	root: unknown,
	machineIds: ReadonlyMap<string, string>,
	planById: ReadonlyMap<string, { children: Map<ChildField, Map<string, string>> }>,
	machineOfMember: (plan: never, memberId: string) => { id: string; children: Map<ChildField, Map<string, string>> } | undefined,
): JsonValue {
	let plan = typeof root === 'string' ? planById.get(machineIds.get(root) ?? root) as { id: string; children: Map<ChildField, Map<string, string>> } | undefined : undefined
	const out: Record<string, JsonValue> = {}
	for (const [field, value] of Object.entries(fold)) {
		if (field === 'member' && Array.isArray(value)) {
			out.member = value.map((item) => {
				const id = typeof item === 'string' ? plan?.children.get('members')?.get(item) ?? item : item
				plan = plan && typeof id === 'string' ? machineOfMember(plan as never, id) : undefined
				return id as JsonValue
			})
		}
		else if (field !== 'merge') out[field] = value as JsonValue
	}
	if (Object.hasOwn(fold, 'merge')) {
		const states = plan?.children.get('states')
		const merge = fold.merge
		out.merge = isRecord(merge) ? Object.fromEntries(Object.entries(merge).map(([fine, coarse]) => [typeof fine === 'string' && states?.has(fine) ? states.get(fine)! : fine, typeof coarse === 'string' && states?.has(coarse) ? states.get(coarse)! : coarse as JsonValue])) : merge as JsonValue
	}
	return out
}

function dedupe(list: readonly Diagnostic[]): readonly Diagnostic[] {
	const seen = new Set<string>()
	return list.filter((item) => {
		const key = `${item.code}\0${item.path}\0${item.message}`
		if (seen.has(key)) return false
		seen.add(key)
		return true
	})
}
