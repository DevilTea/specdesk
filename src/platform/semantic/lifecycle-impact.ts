import { analyzeTestPlanImpact, compareLifecycleBehavior, generateTestPlan, type BehaviorDiff, type BehaviorObservation, type BehaviorWitness, type ValidLifecycleDefinition } from 'bedrock/lifecycle'

import { canonicalJsonStringify } from '../../domain/canonical-json'
import { isRecord } from '../../domain/validation'
import type { DerivedIndex, IndexedResource } from '../derived-index/index'
import { anchorsOnLifecycle, type AnchorKind } from './anchors'
import { activeLifecycleLimits } from './check-limits'
import { DERIVED_MAX_CASES } from './derived-paths'
import { replaySnapshot } from './event-path'
import { snapshotStateEntries, snapshotStateKeys } from './lifecycle'
import { defineLifecycleModel } from './lifecycle-check'
import { lifecycleBehaviorProjection, lifecycleElementIdOfName, type LifecycleElements } from './lifecycle-elements'
import { elementRef, lifecycleModelOf, type LifecycleElementRef, type LifecycleModel } from './lifecycle-model'
import { lifecyclePathTag } from './lifecycle-path-tag'
import { LIFECYCLE_RESOURCE_KIND } from './schema'

/**
 * Lifecycle 的行為差異（P1-24；21 §5「有模型時的行為差異」〔共識：D250〕，D147、D234、D243、D323）：比較變更集前後同一份 Lifecycle 的模型
 * （`bedrock/lifecycle` 的 `compareLifecycleBehavior`，RFC 寫的 `compareBehavior`），附在 Impact 上。只是附加的資訊：受影響的範圍照 D147 算，
 * 不因為「行為相同」而縮小（D243 第 3 點）。
 *
 * - **比較的對象**：Impact 出發點裡的 Lifecycle（內容有 notes、順序、`derivedFrom` 以外的改變）。每一份都列出來，行為相同的也列
 *   （`status: 'same'`），讓讀的人看得到「改了用語、行為沒變」。
 * - **對齊**（D323）：編譯時名稱由元素 ID 衍生（D337），所以兩個版本直接以元素 ID 對齊，只改 `key`（改名）不改變編譯結果，不需要先套用
 *   改名。刪掉一個元素、再加一個同 `key` 的新元素（ID 不同）是「拿掉一個、加上一個」，算差異。
 * - **新增名稱**（D234）：先用 `alignment: 'exact'` 比；根多了公開事件、signal、observable，或快照的形狀不同（多了 member）時改用
 *   `alignment: 'project'`（保守擴充：新版本投影到舊版本的詞彙上，新增的名稱不算差異，拿掉的算）。投影之後還是對不齊（拿掉 member、根換了
 *   一台機器）時是 `not_comparable`。
 * - **編譯出的 Config 完全相同**時行為一定相同，不呼叫比較，也不算進上限。旗標（`initiator`、`condition`、`interrupt`、`transient`）和
 *   `fold` 不在 Config 裡：只改它們時 `status` 是 `same`，改了什麼看 `elements` 和 `digestChanged`（行為投影的 digest，D339）。
 * - **`elements`**：兩個版本依元素 ID 對照出來的結構差異（新增、移除、改變的事件、狀態、member 和轉換）。它是「檔案裡改了什麼」，不是
 *   「行為哪裡不同」：一條到不了的轉換被拿掉時 `elements` 有它、`status` 仍是 `same`。
 * - **`witness`**：一條走得到差異的見證路徑（公開事件的序列）和走完之後兩個版本各自的狀態、可用事件；`fields` 是哪些觀察不同。
 * - **`anchors`**：落在有變化的事件、狀態上的錨點（head 上沒有軟刪除的 Rule）。`element`：錨定的公開事件自己改了，或它（經過 dispatch）送到
 *   的事件、轉換改了；錨定的狀態新增、移除、旗標改了，或是改動的轉換的來源、目標。`witness`：錨定的事件是見證路徑的最後一個事件，或錨定
 *   的狀態是見證路徑走完之後兩個版本不同的狀態。經過 route（signal）才受影響的事件不追，靠見證路徑呈現。
 * - **`paths`**（測試路徑的影響，`analyzeTestPlanImpact`）：舊版本依事件效果衍生的路徑（和 `get_derived_gherkin` 預設的同一組，11 §7.5）在
 *   新版本上觀察到的還一不一樣；不一樣的列出事件序列和 `@spec:path:` 的摘要（D338）。bedrock 比的是每一步的整個觀察（狀態、可用事件、
 *   observable、signal），所以經過「可用事件變了」的狀態的路徑都算不一樣，即使它走到的狀態沒變；`differs` 寫出第一個不一樣的那一步是哪些
 *   觀察不同，`walks` 另外寫出整條路徑在新版本還走不走得通（`blocked`：走不通）。走不通的排在前面。行為相同時不算（一定全部一樣）。
 *   新版本多出來的路徑不在這裡。
 * - **預算**：比較和路徑各自用目前生效的 Lifecycle 上限（11 §7.2，D421）；超過時 `incomplete`，已經找到的差異照樣列。真的要比較的
 *   Lifecycle 每次最多 {@link MAX_BEHAVIOR_LIFECYCLES} 份，其餘列在 `truncated`；每一種清單最多 {@link MAX_BEHAVIOR_ITEMS} 項，`omitted`
 *   寫出各少列幾項。
 * - 名稱照各自版本的 `key` 顯示（舊版本的觀察用舊的 `key`），都附元素 ID。
 */

export const MAX_BEHAVIOR_LIFECYCLES = 20
export const MAX_BEHAVIOR_ITEMS = 50

export type LifecycleBehaviorTransition = Readonly<{
	machine: LifecycleElementRef
	state: LifecycleElementRef
	event: LifecycleElementRef
	/** 新增、移除的轉換的目標；改了目標的轉換是新的目標。 */
	target: LifecycleElementRef
	/** 只有改了目標的轉換：原本的目標。 */
	previous?: LifecycleElementRef
}>

type ElementDelta = Readonly<{ added: readonly LifecycleElementRef[]; removed: readonly LifecycleElementRef[]; changed: readonly LifecycleElementRef[] }>

export type LifecycleBehaviorElements = Readonly<{
	machines: Readonly<{ added: readonly LifecycleElementRef[]; removed: readonly LifecycleElementRef[] }>
	members: ElementDelta
	states: ElementDelta
	events: ElementDelta
	transitions: Readonly<{ added: readonly LifecycleBehaviorTransition[]; removed: readonly LifecycleBehaviorTransition[]; retargeted: readonly LifecycleBehaviorTransition[] }>
	/** 其他改了的地方：機器的 `initial`、`routes`、`finalMembers`、`signals`、`observables`、`assertions`，和最上層的 `root`、`fold`。 */
	other: readonly Readonly<{ machine?: LifecycleElementRef; field: string }>[]
}>

export type LifecycleBehaviorObservation = Readonly<{
	/** 狀態，寫成 `outer.inner=state`（`key`）。 */
	states: readonly string[]
	enabled: readonly LifecycleElementRef[]
	final: boolean
	deadEnd: boolean
	observables: Readonly<Record<string, boolean>>
}>

export type LifecycleBehaviorWitness = Readonly<{
	/** 公開事件的序列；空的表示初始狀態就不同。 */
	events: readonly LifecycleElementRef[]
	fields: readonly string[]
	before: LifecycleBehaviorObservation
	after: LifecycleBehaviorObservation
	/** 最後一步送出的公開 signal（兩邊不同時才有意義）。 */
	signals?: Readonly<{ before: readonly LifecycleElementRef[]; after: readonly LifecycleElementRef[] }>
}>

export type LifecycleBehaviorAnchor = Readonly<{
	rule: string
	file: string
	kind: AnchorKind
	event?: LifecycleElementRef
	state?: LifecycleElementRef
	member?: readonly string[]
	/** 給人看的目標（事件的 `key`，或 `outer.inner=state`）。 */
	shown: string
	on: readonly ('element' | 'witness')[]
}>

export type LifecycleBehaviorPaths = Readonly<{
	status: 'complete' | 'incomplete' | 'not_comparable'
	reason?: string
	/** 舊版本的路徑有沒有全部衍生出來（超過上限時只分析衍生出來的）。 */
	planStatus: 'complete' | 'incomplete'
	unchanged: number
	notAnalyzed: number
	changedTotal: number
	/** `changed` 裡在新版本走不通的路徑數。 */
	blockedTotal: number
	changed: readonly Readonly<{
		/** `@spec:path:` 的摘要（D338），和衍生 Scenario 的 tag 相同。 */
		tag?: string
		events: readonly LifecycleElementRef[]
		/** `initial`：初始狀態就不同；`event-removed`：路徑上的事件在新版本不存在；`step`：某一步的結果不同。 */
		reason: 'initial' | 'event-removed' | 'step'
		/** 第幾步開始不一樣（從 0 起算；初始狀態是 -1）。 */
		step: number
		/** 那一步哪些觀察不同：`accepted`（事件在那裡不能發生了）、`snapshot`（走到的狀態）、`enabled`、`observables`、`signals`。 */
		differs: readonly string[]
		/** 整條路徑在新版本重放的結果：`walked` 走得通、`blocked` 走不通、`blocked` 走不通（包括路徑上的事件在新版本已經不是公開事件）、`unknown` 沒有判斷（超過預算）。 */
		walks: 'walked' | 'blocked' | 'unknown'
	}>[]
}>

export type LifecycleBehaviorChange = Readonly<{
	lifecycle: string
	file: string
	title?: string
	/**
	 * `same`：行為相同；`different`：找到差異（`witness`）；`incomplete`：超過預算，沒有比完；`not_comparable`：兩個版本對不齊；
	 * `unavailable`：其中一邊沒有、已軟刪除或模型無效。
	 */
	status: 'same' | 'different' | 'incomplete' | 'not_comparable' | 'unavailable'
	alignment?: 'exact' | 'project'
	reason?: string
	/** 行為投影的 digest（D339）有沒有改變。 */
	digestChanged?: boolean
	elements?: LifecycleBehaviorElements
	witness?: LifecycleBehaviorWitness
	anchors?: readonly LifecycleBehaviorAnchor[]
	paths?: LifecycleBehaviorPaths
	/** 超過 {@link MAX_BEHAVIOR_ITEMS} 而沒有列出的項數，依清單。 */
	omitted?: Readonly<Record<string, number>>
}>

export type LifecycleBehavior = Readonly<{ changes: readonly LifecycleBehaviorChange[]; truncated: readonly string[] }>

type Side = Readonly<{ resource?: IndexedResource; model?: LifecycleModel; definition?: ValidLifecycleDefinition; reason?: string }>

function lifecycleIn(index: DerivedIndex, id: string): Side {
	const resource = index.resources.find(item => item.kind === LIFECYCLE_RESOURCE_KIND && item.id === id)
	if (!resource) return { reason: 'no Lifecycle' }
	if (resource.deleted) return { resource, reason: 'the Lifecycle is soft-deleted' }
	const model = lifecycleModelOf(resource.data)
	if (!model) return { resource, reason: 'the Lifecycle content is not valid' }
	const definition = defineLifecycleModel(model.compiled.config)
	if (!definition.valid) return { resource, model, reason: definition.diagnostics.some(item => item.severity === 'error') ? 'the model is not valid' : 'the model check did not finish within the check budget' }
	return { resource, model, definition }
}

const canonical = (value: unknown) => canonicalJsonStringify((value ?? null) as never)

// ---- 依元素 ID 的結構差異 ----

type Touched = Readonly<{ states: ReadonlySet<string>; innerEvents: ReadonlySet<string> }>

const innerEventKey = (machine: string, event: string) => `${machine}/${event}`
const record = (value: unknown): Record<string, unknown> => isRecord(value) ? value : {}

function elementDelta(before: LifecycleModel, after: LifecycleModel): Readonly<{ elements: LifecycleBehaviorElements; touched: Touched }> {
	const a = record(lifecycleBehaviorProjection(before.doc))
	const b = record(lifecycleBehaviorProjection(after.doc))
	// 名稱照 head 的 key；head 沒有的元素（移除的）照 base 的。
	const ref = (id: string): LifecycleElementRef => after.keyOf(id) === undefined ? elementRef(before, id) : elementRef(after, id)
	const machines = { added: [] as LifecycleElementRef[], removed: [] as LifecycleElementRef[] }
	const delta = () => ({ added: [] as LifecycleElementRef[], removed: [] as LifecycleElementRef[], changed: [] as LifecycleElementRef[] })
	const members = delta()
	const states = delta()
	const events = delta()
	const transitions = { added: [] as LifecycleBehaviorTransition[], removed: [] as LifecycleBehaviorTransition[], retargeted: [] as LifecycleBehaviorTransition[] }
	const other: { machine?: LifecycleElementRef; field: string }[] = []
	const touchedStates = new Set<string>()
	const touchedEvents = new Set<string>()
	const machinesA = record(a.machines)
	const machinesB = record(b.machines)
	const ids = (...maps: Record<string, unknown>[]) => [...new Set(maps.flatMap(map => Object.keys(map)))].sort()
	const compareMap = (left: Record<string, unknown>, right: Record<string, unknown>, into: ReturnType<typeof delta>, strip: (value: unknown) => unknown, touch: (id: string) => void) => {
		for (const id of ids(left, right)) {
			const inLeft = Object.hasOwn(left, id)
			const inRight = Object.hasOwn(right, id)
			if (inLeft && inRight && canonical(strip(left[id])) === canonical(strip(right[id]))) continue
			;(inLeft ? inRight ? into.changed : into.removed : into.added).push(ref(id))
			touch(id)
		}
	}
	const withoutOn = (value: unknown) => isRecord(value) ? Object.fromEntries(Object.entries(value).filter(([field]) => field !== 'on')) : value
	for (const machineId of ids(machinesA, machinesB)) {
		const left = record(machinesA[machineId])
		const right = record(machinesB[machineId])
		if (!Object.hasOwn(machinesA, machineId)) machines.added.push(ref(machineId))
		if (!Object.hasOwn(machinesB, machineId)) machines.removed.push(ref(machineId))
		compareMap(record(left.members), record(right.members), members, value => value, () => undefined)
		compareMap(record(left.states), record(right.states), states, withoutOn, id => touchedStates.add(id))
		compareMap(record(left.events), record(right.events), events, value => value, id => touchedEvents.add(innerEventKey(machineId, id)))
		for (const stateId of ids(record(left.states), record(right.states))) {
			const onA = record(record(record(left.states)[stateId]).on)
			const onB = record(record(record(right.states)[stateId]).on)
			for (const eventId of ids(onA, onB)) {
				const from = onA[eventId]
				const to = onB[eventId]
				if (from === to) continue
				const base = { machine: ref(machineId), state: ref(stateId), event: ref(eventId) }
				if (typeof from !== 'string' && typeof to === 'string') transitions.added.push({ ...base, target: ref(to) })
				else if (typeof from === 'string' && typeof to !== 'string') transitions.removed.push({ ...base, target: ref(from) })
				else if (typeof from === 'string' && typeof to === 'string') transitions.retargeted.push({ ...base, target: ref(to), previous: ref(from) })
				touchedStates.add(stateId)
				for (const target of [from, to]) if (typeof target === 'string') touchedStates.add(target)
				touchedEvents.add(innerEventKey(machineId, eventId))
			}
		}
		if (Object.hasOwn(machinesA, machineId) && Object.hasOwn(machinesB, machineId)) {
			for (const field of ['kind', 'initial', 'routes', 'finalMembers', 'signals', 'observables', 'assertions']) {
				if (canonical(left[field]) === canonical(right[field])) continue
				other.push({ machine: ref(machineId), field })
				if (field === 'initial') for (const state of [left.initial, right.initial]) if (typeof state === 'string') touchedStates.add(state)
			}
		}
	}
	for (const field of ['root', 'fold']) if (canonical(a[field]) !== canonical(b[field])) other.push({ field })
	return { elements: { machines, members, states, events, transitions, other }, touched: { states: touchedStates, innerEvents: touchedEvents } }
}

/** 根的公開事件（經過 dispatch 一層一層往下）送不送得到有變化的事件。 */
function reachesTouched(doc: LifecycleElements, machineId: string, eventId: string, touched: ReadonlySet<string>, seen = new Set<string>()): boolean {
	const key = innerEventKey(machineId, eventId)
	if (touched.has(key)) return true
	if (seen.has(key)) return false
	seen.add(key)
	const machine = doc.machines[machineId]
	if (machine?.kind !== 'composition') return false
	return (machine.events[eventId]?.dispatch ?? []).some((item) => {
		const next = machine.members[item.member]?.machine
		return next !== undefined && reachesTouched(doc, next, item.event, touched, seen)
	})
}

// ---- 見證路徑 ----

function observation(model: LifecycleModel, observed: BehaviorObservation): LifecycleBehaviorObservation {
	return {
		states: snapshotStateKeys(observed.snapshot, model.rootKind === 'fsm').map(model.displayCompiledState),
		enabled: observed.enabled.map(name => namedRef(model, name)),
		final: observed.final,
		deadEnd: observed.deadEnd,
		observables: Object.fromEntries(Object.entries(observed.observables).map(([name, value]) => [model.displayName(name), value])),
	}
}

/** 編譯名稱換成 `{ id, key }`；不是 ID 衍生的名稱時原樣當成 `id`。 */
function namedRef(model: LifecycleModel, name: string): LifecycleElementRef {
	const id = lifecycleElementIdOfName(name)
	return id === undefined ? { id: name } : elementRef(model, id)
}

function witnessView(before: LifecycleModel, after: LifecycleModel, witness: BehaviorWitness): LifecycleBehaviorWitness {
	return {
		// 路徑兩邊都走得通，事件一定是兩邊都有的公開事件；名稱照 head。
		events: witness.events.map(name => namedRef(after.keyOf(lifecycleElementIdOfName(name) ?? '') === undefined ? before : after, name)),
		fields: [...witness.fields],
		before: observation(before, witness.before),
		after: observation(after, witness.after),
		...(witness.signals ? { signals: { before: witness.signals.before.map(name => namedRef(before, name)), after: witness.signals.after.map(name => namedRef(after, name)) } } : {}),
	}
}

/** 見證路徑走完之後兩個版本不同的狀態（狀態 ID）。 */
function witnessStates(before: LifecycleModel, after: LifecycleModel, witness: BehaviorWitness): ReadonlySet<string> {
	const leaves = (model: LifecycleModel, observed: BehaviorObservation) => new Map(snapshotStateEntries(observed.snapshot, model.rootKind === 'fsm').map(entry => [entry.member ?? '', entry.state]))
	const left = leaves(before, witness.before)
	const right = leaves(after, witness.after)
	const found = new Set<string>()
	for (const member of new Set([...left.keys(), ...right.keys()])) {
		if (left.get(member) === right.get(member)) continue
		for (const name of [left.get(member), right.get(member)]) {
			const id = name === undefined ? undefined : lifecycleElementIdOfName(name)
			if (id !== undefined) found.add(id)
		}
	}
	return found
}

// ---- 錨點 ----

function anchorsOn(head: DerivedIndex, lifecycleId: string, before: LifecycleModel, after: LifecycleModel, touched: Touched, witness: BehaviorWitness | undefined): readonly LifecycleBehaviorAnchor[] {
	const lastEvent = witness?.events.length ? lifecycleElementIdOfName(witness.events.at(-1)!) : undefined
	const differing = witness ? witnessStates(before, after, witness) : new Set<string>()
	const elementEvent = (id: string) => reachesTouched(after.doc, after.doc.root, id, touched.innerEvents) || reachesTouched(before.doc, before.doc.root, id, touched.innerEvents)
	const found: LifecycleBehaviorAnchor[] = []
	for (const entry of anchorsOnLifecycle(head, lifecycleId)) {
		if (entry.deleted) continue
		const anchor = entry.anchor
		const on: ('element' | 'witness')[] = []
		// 名稱照 head；head 已經沒有的元素（錨點還指著被拿掉的事件、狀態）照 base。
		const model = (id: string) => after.keyOf(id) === undefined ? before : after
		if (typeof anchor.event === 'string') {
			if (elementEvent(anchor.event)) on.push('element')
			if (anchor.event === lastEvent) on.push('witness')
			if (on.length > 0) found.push({ rule: entry.nodeId, file: entry.file, kind: anchor.kind, event: elementRef(model(anchor.event), anchor.event), shown: model(anchor.event).keyOf(anchor.event) ?? anchor.event, on })
			continue
		}
		const state = anchor.state!
		if (touched.states.has(state)) on.push('element')
		if (differing.has(state)) on.push('witness')
		if (on.length > 0) found.push({ rule: entry.nodeId, file: entry.file, kind: anchor.kind, state: elementRef(model(state), state), ...(anchor.member ? { member: anchor.member } : {}), shown: model(state).displayState({ state, ...(anchor.member ? { member: anchor.member } : {}) }), on })
	}
	return found
}

// ---- 測試路徑的影響 ----

/** 兩個觀察哪些欄位不同（{@link LifecycleBehaviorPaths} 的 `differs`）。 */
function differingFields(expected: unknown, actual: unknown): readonly string[] {
	if (!isRecord(expected) || !isRecord(actual)) return []
	const sortedList = (value: unknown) => Array.isArray(value) ? [...value].sort() : value
	return ['accepted', 'snapshot', 'enabled', 'observables', 'signals'].filter(field => canonical(field === 'enabled' ? sortedList(expected[field]) : expected[field]) !== canonical(field === 'enabled' ? sortedList(actual[field]) : actual[field]))
}

function pathImpact(lifecycleId: string, before: Required<Pick<Side, 'model' | 'definition'>>, after: Required<Pick<Side, 'model' | 'definition'>>, alignment: 'exact' | 'project'): LifecycleBehaviorPaths & Readonly<{ omitted: number }> {
	const limits = activeLifecycleLimits()
	const plan = generateTestPlan(before.definition, { coverage: { kind: 'effects' }, analysis: { ...limits, maxCases: DERIVED_MAX_CASES } })
	const impact = analyzeTestPlanImpact(before.definition, after.definition, plan, { alignment, analysis: limits })
	const changed = impact.changed.map((item) => {
		const events = plan.scopes[item.scope]?.cases[item.case]?.events ?? []
		const ids = events.map(lifecycleElementIdOfName)
		const resolved = ids.every(id => id !== undefined)
		return {
			...(resolved && events.length > 0 ? { tag: lifecyclePathTag(lifecycleId, ids as string[]) } : {}),
			events: events.map(name => namedRef(before.model, name)),
			reason: item.reason,
			step: item.step,
			// 事件在新版本不存在時沒有可以比的觀察：算那個事件不能發生了。
			differs: item.reason === 'event-removed' ? ['accepted'] : differingFields(item.expected, item.actual),
			walks: !resolved ? 'unknown' as const : (ids as string[]).some(id => !after.model.publicEvents.has(id)) ? 'blocked' as const : replaySnapshot(after.model, ids as string[]).status,
		}
	})
	// 走不通的排在前面（清單有上限）；其餘照 bedrock 的順序。
	changed.sort((left, right) => Number(right.walks === 'blocked') - Number(left.walks === 'blocked'))
	return {
		status: impact.status === 'unaligned' ? 'not_comparable' : impact.status,
		...(impact.status === 'complete' ? {} : { reason: impact.reason }),
		planStatus: impact.priorPlanStatus,
		unchanged: impact.unchanged,
		notAnalyzed: impact.notAnalyzed,
		changedTotal: changed.length,
		blockedTotal: changed.filter(item => item.walks === 'blocked').length,
		changed: changed.slice(0, MAX_BEHAVIOR_ITEMS),
		omitted: Math.max(0, changed.length - MAX_BEHAVIOR_ITEMS),
	}
}

// ---- 組合 ----

function compare(before: Required<Pick<Side, 'model' | 'definition'>>, after: Required<Pick<Side, 'model' | 'definition'>>): BehaviorDiff {
	const analysis = activeLifecycleLimits()
	// 新版本多了公開事件時一定有新增的名稱：直接用 project，不先跑一次完全對齊。
	if ([...after.model.publicEvents.keys()].some(id => !before.model.publicEvents.has(id))) return compareLifecycleBehavior(before.definition, after.definition, { alignment: 'project', analysis })
	return compareWith(before.definition, after.definition, analysis)
}

function compareWith(before: ValidLifecycleDefinition, after: ValidLifecycleDefinition, analysis: ReturnType<typeof activeLifecycleLimits>): BehaviorDiff {
	const exact = compareLifecycleBehavior(before, after, { alignment: 'exact', analysis })
	const names = exact.interfaces
	const addedNames = names !== null && (names.events.added.length > 0 || names.signals.added.length > 0 || names.observables.added.length > 0)
	if (!(addedNames || (exact.status === 'unaligned' && exact.reason === 'snapshot-shape'))) return exact
	return compareLifecycleBehavior(before, after, { alignment: 'project', analysis })
}

/** 清單截到 {@link MAX_BEHAVIOR_ITEMS} 項，少列的項數記在 `omitted`。 */
function capped<T>(list: readonly T[], name: string, omitted: Record<string, number>): readonly T[] {
	if (list.length <= MAX_BEHAVIOR_ITEMS) return list
	omitted[name] = list.length - MAX_BEHAVIOR_ITEMS
	return list.slice(0, MAX_BEHAVIOR_ITEMS)
}

function cappedElements(elements: LifecycleBehaviorElements, omitted: Record<string, number>): LifecycleBehaviorElements {
	const group = <T extends Readonly<Record<string, readonly unknown[]>>>(value: T, name: string): T => Object.fromEntries(Object.entries(value).map(([field, list]) => [field, capped(list, `elements.${name}.${field}`, omitted)])) as unknown as T
	return { machines: group(elements.machines, 'machines'), members: group(elements.members, 'members'), states: group(elements.states, 'states'), events: group(elements.events, 'events'), transitions: group(elements.transitions, 'transitions'), other: capped(elements.other, 'elements.other', omitted) }
}

/** `lifecycles` 是要比較的 Lifecycle（Impact 的出發點）；`base` 是比較的基準。 */
export function lifecycleBehavior(base: DerivedIndex, head: DerivedIndex, lifecycles: Iterable<string>): LifecycleBehavior {
	const changes: LifecycleBehaviorChange[] = []
	const truncated: string[] = []
	let compared = 0
	for (const id of [...new Set(lifecycles)].sort()) {
		const before = lifecycleIn(base, id)
		const after = lifecycleIn(head, id)
		const resource = after.resource ?? before.resource
		if (!resource) continue
		const title = isRecord(resource.data.subject) && typeof resource.data.subject.title === 'string' ? resource.data.subject.title : undefined
		const common = { lifecycle: id, file: resource.file, ...(title === undefined ? {} : { title }) }
		const omitted: Record<string, number> = {}
		const finish = (change: LifecycleBehaviorChange) => changes.push(Object.keys(omitted).length > 0 ? { ...change, omitted } : change)
		// 兩邊的內容都讀得懂時先列結構差異（模型無效的一邊也算）。
		const structure = before.model && after.model ? elementDelta(before.model, after.model) : undefined
		const digestChanged = before.model && after.model ? before.model.digest !== after.model.digest : undefined
		const described = { ...(digestChanged === undefined ? {} : { digestChanged }), ...(structure ? { elements: cappedElements(structure.elements, omitted) } : {}) }
		if (!before.definition || !after.definition || !before.model || !after.model || !structure) {
			const reasons = [before.definition ? undefined : `before: ${before.reason}`, after.definition ? undefined : `after: ${after.reason}`].filter(item => item !== undefined)
			finish({ ...common, status: 'unavailable', reason: reasons.join('; '), ...described })
			continue
		}
		const anchors = (witness?: BehaviorWitness) => {
			const list = anchorsOn(head, id, before.model!, after.model!, structure.touched, witness)
			return list.length > 0 ? { anchors: capped(list, 'anchors', omitted) } : {}
		}
		// 編譯出的 Config 完全相同：行為一定相同，不比較，也不算進上限。
		if (canonical(before.model.compiled.config) === canonical(after.model.compiled.config)) {
			finish({ ...common, status: 'same', alignment: 'exact', ...described, ...anchors() })
			continue
		}
		if (compared >= MAX_BEHAVIOR_LIFECYCLES) {
			truncated.push(id)
			continue
		}
		compared += 1
		const result = compare(before as Required<Pick<Side, 'model' | 'definition'>>, after as Required<Pick<Side, 'model' | 'definition'>>)
		if (result.status === 'unaligned') {
			finish({ ...common, status: 'not_comparable', alignment: result.alignment, reason: result.reason, ...described, ...anchors() })
			continue
		}
		const witness = result.status === 'different' ? result.witness : result.status === 'incomplete' ? result.knownDifference : undefined
		let paths: LifecycleBehaviorPaths | undefined
		if (result.status !== 'same') {
			const { omitted: more, ...rest } = pathImpact(id, { model: before.model, definition: before.definition }, { model: after.model, definition: after.definition }, result.alignment)
			if (more > 0) omitted['paths.changed'] = more
			paths = rest
		}
		finish({
			...common,
			status: result.status,
			alignment: result.alignment,
			...(result.status === 'incomplete' ? { reason: result.reason } : {}),
			...described,
			...(witness ? { witness: witnessView(before.model, after.model, witness) } : {}),
			...anchors(witness),
			...(paths ? { paths } : {}),
		})
	}
	return { changes, truncated }
}
