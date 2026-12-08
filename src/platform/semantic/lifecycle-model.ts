import { isRecord, jsonPointer } from '../../domain/validation'
import { LIFECYCLE_MEMBER_PATH_SEPARATOR, LIFECYCLE_STATE_KEY_SEPARATOR, MAX_LIFECYCLE_MEMBER_PATH_DEPTH } from './lifecycle'
import { compileLifecycle, type CompiledLifecycle } from './lifecycle-compile'
import {
	lifecycleCompiledName,
	lifecycleElementIdOfName,
	lifecycleElementsDigest,
	validateLifecycleElements,
	type LifecycleCompositionElement,
	type LifecycleElements,
	type LifecycleEventElement,
	type LifecycleFsmElement,
	type LifecycleMemberPath,
} from './lifecycle-elements'

/**
 * 存放的 Lifecycle（元素格式，F-04b；11 §7.2、§7.3，D323、D337）在其他模組裡的讀法：檢查過、編譯過的模型，加上引用解析和顯示用的
 * 小工具。所有分析都用 ID 衍生的名稱編譯（D337），所以這裡只有 `id` 模式的編譯結果；`key` 模式只給 Config 檢視（`reads.ts`）和
 * 等價性測試。
 *
 * **引用的形狀**（11 §7.3〔推得：D323〕）：別的資源指向 Lifecycle 裡的元素時存元素 ID。
 * - 公開事件：根的事件（根是 FSM 時就是它的事件；根是合成時是合成的 `events`）。錨點、`eventPath`、guard 只能指向公開事件。
 * - 狀態：狀態 ID 加上 member 路徑（從根往下到那台 FSM 的 member ID 陣列）；根是 FSM 時沒有 member 路徑，根是合成時一定要寫（11 §7.2）。
 *
 * **對到編譯結果**：編譯名稱是 `x` 加上 ID 去掉連字號（{@link lifecycleCompiledName}），編譯結果的 `data`（`lifecycle.ts` 的
 * `LifecycleData` 形狀）裡的狀態 key 是 `<member 編譯名稱以 . 連接>=<狀態編譯名稱>`（根是 FSM 時只有狀態編譯名稱）。現有的分析
 * （整合層 lint、衍生路徑、重放）都在這份資料上算，結果裡的名稱用 {@link LifecycleModel.leafOfCompiledKey}、
 * {@link lifecycleElementIdOfName} 對回元素，用 {@link LifecycleModel.displayCompiledState}、{@link LifecycleModel.eventKey} 顯示。
 *
 * **顯示**（11 §7.3「輸出一律帶 `{ id, key }` 和顯示用的路徑字串」〔推得：D323〕）：狀態寫成 D256 的 `outer.inner=state`（`key`），根是
 * FSM 時只有狀態的 `key`；事件是事件的 `key`。
 *
 * 結果依內容物件快取（WeakMap）：同一份讀到的資料不重複檢查、編譯。資料物件之後不能就地修改（這裡的呼叫端都是讀取或整份取代）。
 */

export type LifecycleStateRef = Readonly<{ member?: LifecycleMemberPath; state: string }>

/** 狀態引用的解析：找得到；member 路徑不對（`member`）；狀態不在路徑指到的 FSM（`state`）。 */
export type LifecycleStateResolution =
	| Readonly<{ ok: true; machine: string }>
	| Readonly<{ ok: false; missing: 'member' | 'state'; reason: string }>

/** member 路徑的解析：指到 FSM（`machine` 是那台 FSM），或解析不到（`reason` 說明）。 */
export type LifecycleMemberResolution = Readonly<{ ok: true; machine: string }> | Readonly<{ ok: false; reason: string }>

export type LifecycleModel = Readonly<{
	doc: LifecycleElements
	/** ID 名稱模式的編譯結果（D337）。 */
	compiled: CompiledLifecycle
	/** 行為投影的 digest（18 §2.1、11 §7.2，D323、D339）。 */
	digest: string
	rootKind: 'fsm' | 'composition'
	/** 公開事件（根的事件），依元素 ID。 */
	publicEvents: ReadonlyMap<string, LifecycleEventElement>
	/** 任何元素的 `key`；不是這份 Lifecycle 的元素時是 `undefined`。 */
	keyOf(id: string): string | undefined
	/** 公開事件的 `key`；不是公開事件時是 `undefined`。 */
	eventKey(id: string): string | undefined
	/** member 路徑解析到哪台 FSM（根是 FSM 時只接受空的路徑）。 */
	memberMachine(member: LifecycleMemberPath | undefined): LifecycleMemberResolution
	/** 狀態引用解析得到嗎。 */
	resolveState(ref: LifecycleStateRef): LifecycleStateResolution
	/** 一台 FSM 的狀態 ID（不是 FSM 時是空的）。 */
	statesOf(machine: string): readonly string[]
	/** 狀態引用的顯示（`outer.inner=state`；解析不到的部分顯示 ID）。 */
	displayState(ref: LifecycleStateRef): string
	/** member 路徑的顯示（`outer.inner`）。 */
	displayMember(member: LifecycleMemberPath): string
	/** 狀態引用在編譯結果裡的狀態 key。 */
	compiledStateKey(ref: LifecycleStateRef): string
	/** 編譯結果的狀態 key 對回狀態引用；不是這份 Lifecycle 的 key 時是 `undefined`。 */
	leafOfCompiledKey(key: string): LifecycleStateRef | undefined
	/** 編譯結果的狀態 key 的顯示（對不回時原樣）。 */
	displayCompiledState(key: string): string
	/** 編譯名稱（事件、狀態、member 等）的顯示：元素的 `key`；不是 ID 衍生的名稱時原樣。 */
	displayName(name: string): string
	/** 元素在存放格式裡的 JSON pointer。 */
	pointerOf(id: string): string | undefined
}>

const models = new WeakMap<object, LifecycleModel | null>()

/** 一份存放的 Lifecycle 內容的模型；內容不合法（繞過服務修改的檔案）時是 `undefined`。 */
export function lifecycleModelOf(data: unknown): LifecycleModel | undefined {
	if (!isRecord(data)) return undefined
	const hit = models.get(data)
	if (hit !== undefined) return hit ?? undefined
	const model = validateLifecycleElements(data).length > 0 ? undefined : buildModel(data as LifecycleElements)
	models.set(data, model ?? null)
	return model
}

function buildModel(doc: LifecycleElements): LifecycleModel {
	const compiled = compileLifecycle(doc, 'id')
	const root = doc.machines[doc.root]!
	const publicEvents = new Map(Object.entries(root.events))
	const machineOf = (owner: string, member: string): string | undefined => {
		const machine = doc.machines[owner]
		return machine?.kind === 'composition' ? machine.members[member]?.machine : undefined
	}
	const keyOf = (id: string) => compiled.elements.get(id)?.key
	const memberMachine = (member: LifecycleMemberPath | undefined): LifecycleMemberResolution => {
		if (root.kind === 'fsm') return member === undefined || member.length === 0 ? { ok: true, machine: doc.root } : { ok: false, reason: 'the Lifecycle\'s root is an FSM, which has no members; leave member out' }
		if (member === undefined || member.length === 0) return { ok: false, reason: 'the Lifecycle\'s root is a composition, so a state needs its member path (member IDs from the root down to the FSM, 11 §7.2)' }
		if (member.length > MAX_LIFECYCLE_MEMBER_PATH_DEPTH) return { ok: false, reason: `the member path has ${member.length} levels; a model nests at most ${MAX_LIFECYCLE_MEMBER_PATH_DEPTH}` }
		let machine = doc.root
		for (const [index, id] of member.entries()) {
			if (doc.machines[machine]?.kind !== 'composition') return { ok: false, reason: `the member path continues past an FSM at position ${index}` }
			const next = machineOf(machine, id)
			if (next === undefined) return { ok: false, reason: `${id} is not a direct member of the composition at position ${index} of the member path` }
			machine = next
		}
		if (doc.machines[machine]?.kind !== 'fsm') return { ok: false, reason: 'the member path ends at a composition; continue it down to a member whose machine is an FSM' }
		return { ok: true, machine }
	}
	const statesOf = (machine: string): readonly string[] => {
		const found = doc.machines[machine]
		return found?.kind === 'fsm' ? Object.keys(found.states) : []
	}
	const resolveState = (ref: LifecycleStateRef): LifecycleStateResolution => {
		const machine = memberMachine(ref.member)
		if (!machine.ok) return { ok: false, missing: 'member', reason: machine.reason }
		return Object.hasOwn((doc.machines[machine.machine] as LifecycleFsmElement).states, ref.state) ? { ok: true, machine: machine.machine } : { ok: false, missing: 'state', reason: `${ref.state} is not a state of the FSM the member path leads to` }
	}
	const displayMember = (member: LifecycleMemberPath): string => member.map(id => keyOf(id) ?? id).join(LIFECYCLE_MEMBER_PATH_SEPARATOR)
	const displayState = (ref: LifecycleStateRef): string => {
		const state = keyOf(ref.state) ?? ref.state
		return ref.member === undefined || ref.member.length === 0 ? state : `${displayMember(ref.member)}${LIFECYCLE_STATE_KEY_SEPARATOR}${state}`
	}
	const compiledStateKey = (ref: LifecycleStateRef): string => {
		const state = lifecycleCompiledName(ref.state)
		return ref.member === undefined || ref.member.length === 0 ? state : `${ref.member.map(lifecycleCompiledName).join(LIFECYCLE_MEMBER_PATH_SEPARATOR)}${LIFECYCLE_STATE_KEY_SEPARATOR}${state}`
	}
	const leafOfCompiledKey = (key: string): LifecycleStateRef | undefined => {
		const at = key.indexOf(LIFECYCLE_STATE_KEY_SEPARATOR)
		const state = lifecycleElementIdOfName(at < 0 ? key : key.slice(at + 1))
		if (state === undefined) return undefined
		if (at < 0) return { state }
		const member: string[] = []
		for (const name of key.slice(0, at).split(LIFECYCLE_MEMBER_PATH_SEPARATOR)) {
			const id = lifecycleElementIdOfName(name)
			if (id === undefined) return undefined
			member.push(id)
		}
		return { member, state }
	}
	const displayName = (name: string): string => {
		const id = lifecycleElementIdOfName(name)
		return id === undefined ? name : keyOf(id) ?? name
	}
	return Object.freeze({
		doc,
		compiled,
		digest: lifecycleElementsDigest(doc),
		rootKind: root.kind,
		publicEvents,
		keyOf,
		eventKey: (id: string) => publicEvents.get(id)?.key,
		memberMachine,
		resolveState,
		statesOf,
		displayState,
		displayMember,
		compiledStateKey,
		leafOfCompiledKey,
		displayCompiledState: (key: string) => {
			const leaf = leafOfCompiledKey(key)
			return leaf ? displayState(leaf) : key
		},
		displayName,
		pointerOf: (id: string) => compiled.elements.get(id)?.pointer,
	})
}

/** `{ id, key }`：輸出引用時的形狀（11 §7.3〔推得：D323〕）；`key` 解析不到時省略。 */
export type LifecycleElementRef = Readonly<{ id: string; key?: string }>

export function elementRef(model: LifecycleModel | undefined, id: string): LifecycleElementRef {
	const key = model?.keyOf(id)
	return key === undefined ? { id } : { id, key }
}

/** 公開事件元素在存放格式裡的 JSON pointer。 */
export function publicEventPointer(model: LifecycleModel, id: string): string {
	return jsonPointer(jsonPointer(jsonPointer('/machines', model.doc.root), 'events'), id)
}

/** 合成的直接 member 的機器（給 key 檢視和引用解析用）。 */
export function memberMachineOf(doc: LifecycleElements, owner: string, member: string): string | undefined {
	const machine = doc.machines[owner]
	return machine?.kind === 'composition' ? (machine as LifecycleCompositionElement).members[member]?.machine : undefined
}
