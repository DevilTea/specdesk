import { createHash } from 'node:crypto'

import { canonicalJsonStringify } from '../../domain/canonical-json'
import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic } from '../../domain/validation'
import { LIFECYCLE_INITIATORS, LIFECYCLE_NAME_PATTERN, type LifecycleInitiator } from './lifecycle'
import { PER_FIELD, validatePer, type StoredPer } from './noun-state'
import { DERIVED_FROM_FIELD, validateDerivedFromField } from './schema'

/**
 * Lifecycle 的元素格式（F-04a；11 §7.2，D323、D337、D339、D342）：specdesk 自己的格式，分析時由 `lifecycle-compile.ts` 編譯成
 * `bedrock/lifecycle` 的 Config。存放的 `semantic/lifecycles/<id>.json` 就是這個格式（F-04b）；MCP 讀寫的是同一個形狀的 key 檢視
 * （`lifecycle-key-view.ts`）。
 *
 * **檔案結構**（11 §7.2〔推得：D323、D54〕，欄位照 F-00 設計提案 §4.1、§4.2）：
 *
 * | 欄位 | 內容 |
 * | --- | --- |
 * | `subject` | `{ title, summary }`，title 一行（D253） |
 * | `root` | 根機器的元素 ID |
 * | `machines` | 以元素 ID 為 key：每一台 FSM 或合成，全部攤平在這裡；編譯時根以外的機器都放進根的 `defs` |
 * | `fold` | 選填，`{ member?: [<member ID>…], merge: { <細狀態 ID>: <粗狀態 ID> } }`；根是合成時 `member` 必填，是 FSM 時不寫 |
 * | `per` | 選填，這份 Lifecycle 的主體是哪一個（17 §1.1，`noun-state.ts`）；算進 digest |
 * | `notes`、`derivedFrom` | 和其他語意節點相同（D69；21 §3） |
 *
 * **元素**：機器、member、狀態、事件、signal、observable、assertion 各有 UUIDv7 的 ID 和 `key`；route 沒有自己的 ID。
 * - FSM：`key`、`kind: 'fsm'`、`initial`、`states`、`events`，選填 `signals`、`observables`、`assertions`、`title`。
 * - 合成：`key`、`kind: 'composition'`、`members`、`events`，選填 `routes`、`signals`、`finalMembers`、`observables`、`assertions`、`title`。
 * - member：`key`、`machine`，選填 `title`。狀態：`key`，選填 `on`、`final: true`、`transient: true`、`title`（一行的短名稱，D437）、`narrative`。
 * - 事件：`key`；合成的事件另外有 `dispatch`（`[{ member, event }]`）。根的公開事件（根是 FSM 時就是它的事件）才可以寫 `title`、
 *   `initiator`、`condition: true`、`interrupt: true`（11 §7.2〔推得：D323〕）。
 * - signal：FSM 寫 `select`（`{ source?, event?, target? }`，至少一項），合成寫 `forward`（`{ member, signal }` 或 `{ final: true }`）。
 * - route：`{ from: { member, signal }, to: [{ member, event, optional? }] }`。
 * - observable：`key`、`predicate`，選填 `title`。assertion：`key`、`necessary`（必填，D323）、`kind`、`assert`，依種類有 `when`、
 *   `event`、`within`，選填 `title`。
 * - predicate 和 Config 的形狀相同，名稱換成元素 ID；`member` 只能是宣告它的合成的直接 member（和 Config 相同）。
 *
 * **同一個資源內的檢查**（{@link validateLifecycleElements}；11 §2、F-00 設計提案 §4.7）：欄位、必填、值的種類；`key` 的寫法和
 * 不重複的範圍（11 §7.2「`key` 的範圍」）；元素 ID 是 UUIDv7、整份不重複；說明和旗標只在根的公開事件；`necessary` 必填；敘述和
 * title 只能一行；內部引用都解析得到（member 的機器不能形成循環；根是 FSM 時 `machines` 只有它自己；根不能是 member）。FSM 沒用到的事件（D349）
 * 2026-12-18 D472 之後是未完成，不在這裡（{@link lifecycleUnusedEvents}）。`fold.merge` 的鏈和循環
 * 不擋（D301，由編譯器正規化並回報）。`defineLifecycle()` 的檢查在編譯之後（`lifecycle-compile.ts`）。
 *
 * **digest**（{@link lifecycleElementsDigest}；11 §7.2，D323、D339）：拿掉 `key`、`title`、`narrative`、`subject`、`notes`、`derivedFrom`
 * 之後的 canonical JSON 的 SHA-256；旗標、`fold`、結構和 ID 都在雜湊範圍內。
 */

export type LifecycleMemberPath = readonly string[]

export type LifecyclePredicate = Readonly<{
	kind: string
	member?: string
	is?: string
	event?: string
	name?: string
	signal?: string
	count?: number
	of?: LifecyclePredicate | readonly LifecyclePredicate[]
	if?: LifecyclePredicate
	then?: LifecyclePredicate
}>

export type LifecycleStateElement = Readonly<{ key: string; on?: Readonly<Record<string, string>>; final?: true; transient?: true; title?: string; narrative?: string }>
export type LifecycleEventWording = Readonly<{ title?: string; initiator?: LifecycleInitiator; condition?: true; interrupt?: true }>
export type LifecycleEventElement = LifecycleEventWording & Readonly<{ key: string; dispatch?: readonly Readonly<{ member: string; event: string }>[] }>
export type LifecycleSignalElement = Readonly<{
	key: string
	select?: Readonly<{ source?: string; event?: string; target?: string }>
	forward?: Readonly<{ member: string; signal: string }> | Readonly<{ final: true }>
}>
export type LifecycleRouteElement = Readonly<{ from: Readonly<{ member: string; signal: string }>; to: readonly Readonly<{ member: string; event: string; optional?: boolean }>[] }>
export type LifecycleObservableElement = Readonly<{ key: string; predicate: LifecyclePredicate; title?: string }>
export type LifecycleAssertionElement = Readonly<{
	key: string
	necessary: boolean
	kind: 'invariant' | 'transition' | 'reachability' | 'recoverability' | 'response'
	when?: LifecyclePredicate
	assert: LifecyclePredicate
	event?: string
	within?: number
	title?: string
}>
export type LifecycleMemberElement = Readonly<{ key: string; machine: string; title?: string }>

type MachineCommon = Readonly<{
	key: string
	title?: string
	events: Readonly<Record<string, LifecycleEventElement>>
	signals?: Readonly<Record<string, LifecycleSignalElement>>
	observables?: Readonly<Record<string, LifecycleObservableElement>>
	assertions?: Readonly<Record<string, LifecycleAssertionElement>>
}>
export type LifecycleFsmElement = MachineCommon & Readonly<{ kind: 'fsm'; initial: string; states: Readonly<Record<string, LifecycleStateElement>> }>
export type LifecycleCompositionElement = MachineCommon & Readonly<{
	kind: 'composition'
	members: Readonly<Record<string, LifecycleMemberElement>>
	routes?: readonly LifecycleRouteElement[]
	finalMembers?: readonly string[]
}>
export type LifecycleMachineElement = LifecycleFsmElement | LifecycleCompositionElement

export type LifecycleFoldElement = Readonly<{ member?: LifecycleMemberPath; merge: Readonly<Record<string, string>> }>

export type LifecycleElements = Readonly<{
	subject: Readonly<{ title: string; summary: string }>
	root: string
	machines: Readonly<Record<string, LifecycleMachineElement>>
	fold?: LifecycleFoldElement
	per?: StoredPer
	notes?: string
	derivedFrom?: readonly string[]
}>

/** 元素的種類（ID 衍生的名稱對回元素時用）。 */
export type LifecycleElementKind = 'machine' | 'member' | 'state' | 'event' | 'signal' | 'observable' | 'assertion'

/** 編譯時 ID 衍生的名稱的前綴（D337）。 */
const COMPILED_NAME_PREFIX = 'x'
const COMPILED_NAME_PATTERN = /^x([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/u

/** 元素 ID 衍生的編譯名稱（D337）：`x` 加上 ID 去掉連字號的 32 位十六進位。 */
export function lifecycleCompiledName(id: string): string {
	return `${COMPILED_NAME_PREFIX}${id.replaceAll('-', '')}`
}

/** {@link lifecycleCompiledName} 的反向：不是 ID 衍生的名稱時是 `undefined`（11 §7.2「去掉 `x` 就是元素 ID」〔推得：D337〕）。 */
export function lifecycleElementIdOfName(name: string): string | undefined {
	const match = COMPILED_NAME_PATTERN.exec(name)
	return match ? match.slice(1).join('-') : undefined
}

/** 狀態變數編譯後的名稱的前綴（`expression-compile.ts`）：後面是 Lifecycle 和 member 的 ID，都去掉連字號、接在一起。 */
export const STATE_VARIABLE_PREFIX = 'lifecycleState'
/** 由 Predicate 算出的名詞在逐筆求值的地方換成的隱藏公式的名稱的前綴（`expression-compile.ts`）：後面是名詞的 ID，去掉連字號。 */
export const DERIVED_PREDICATE_PREFIX = 'predicateNoun'

/** 一個 predicate 欄位指向的元素種類；`member` 之外的欄位在 `member` 選到的機器（沒寫時是宣告它的機器）裡解析。 */
export const LIFECYCLE_PREDICATE_KINDS = Object.freeze({
	state: { required: ['is'], optional: ['member'], edge: false },
	final: { required: [], optional: ['member'], edge: false },
	deadEnd: { required: [], optional: ['member'], edge: false },
	enabled: { required: ['event'], optional: ['member'], edge: false },
	observable: { required: ['name'], optional: ['member'], edge: false },
	signal: { required: ['signal'], optional: ['count'], edge: true },
	unchanged: { required: [], optional: ['member'], edge: true },
	all: { required: ['of'], optional: [], edge: false },
	any: { required: ['of'], optional: [], edge: false },
	not: { required: ['of'], optional: [], edge: false },
	implies: { required: ['if', 'then'], optional: [], edge: false },
} as const satisfies Record<string, { required: readonly string[]; optional: readonly string[]; edge: boolean }>)

/** assertion 每個種類的欄位（和 `bedrock/lifecycle` 的結構相同，另外加上元素的 `key`、`necessary`、`title`）。 */
const ASSERTION_FIELDS = Object.freeze({
	invariant: { required: ['assert'], optional: ['when'] },
	transition: { required: ['assert'], optional: ['event', 'when'] },
	reachability: { required: ['assert'], optional: [] },
	recoverability: { required: ['assert'], optional: ['when', 'within'] },
	response: { required: ['assert', 'within'], optional: ['when'] },
} as const satisfies Record<LifecycleAssertionElement['kind'], { required: readonly string[]; optional: readonly string[] }>)

/** predicate 巢狀的上限（和儲存的 JSON 深度同一個量級；更深的內容在讀檔時就被拒絕）。 */
const MAX_PREDICATE_DEPTH = 64

// ---- digest ----

/** digest 不含的欄位（D323、D339）：說明、`key`；最上層另外是主體、`notes`、`derivedFrom`。 */
const DIGEST_EXCLUDED_FIELDS: ReadonlySet<string> = new Set(['key', 'title', 'narrative'])
const DIGEST_EXCLUDED_TOP_FIELDS: ReadonlySet<string> = new Set(['subject', 'notes', DERIVED_FROM_FIELD])

/** 機器上選填、空的時候等於沒寫的容器（編譯時空的不寫進 Config）。 */
const OPTIONAL_MACHINE_MAPS = ['signals', 'observables', 'assertions'] as const

/**
 * 行為相同、寫法不同的內容換成同一種寫法（digest 只隨行為改變，D339）。原則是「編譯出的 Config 相同就算同一種寫法」：
 * - 空的 `signals`、`observables`、`assertions` 和空的 `routes` 等於沒寫（編譯時不寫進 Config）。
 * - route 目的地的 `optional: false` 是預設值，等於沒寫（編譯時不寫）。
 * - `finalMembers` 是集合（`bedrock/lifecycle` 要每一個都到 final），依 ID 排序（編譯時依編譯名稱排序）。
 * - 狀態的 `on: {}` 和沒寫 `on` 不合併：編譯時照寫（D218 之前的變體有 `on: {}`，fixture 要逐字相同），Config 不同。
 * - 空的 `finalMembers` 不是沒寫：`bedrock/lifecycle` 把它當成不合法的 Config，行為不同。
 * 不是物件的部分原樣保留（檢查不通過的內容也能算 digest）。
 */
function behaviorNormalForm(data: Record<string, unknown>): Record<string, unknown> {
	if (!isRecord(data.machines)) return data
	const machines = Object.fromEntries(Object.entries(data.machines).map(([id, machine]) => {
		if (!isRecord(machine)) return [id, machine]
		const out: Record<string, unknown> = { ...machine }
		for (const field of OPTIONAL_MACHINE_MAPS) {
			if (isRecord(out[field]) && Object.keys(out[field]).length === 0) delete out[field]
		}
		if (Array.isArray(out.routes)) {
			if (out.routes.length === 0) delete out.routes
			else {
				out.routes = out.routes.map((route: unknown) => isRecord(route) && Array.isArray(route.to)
					? { ...route, to: route.to.map((item: unknown) => isRecord(item) && item.optional === false ? Object.fromEntries(Object.entries(item).filter(([field]) => field !== 'optional')) : item) }
					: route)
			}
		}
		if (Array.isArray(out.finalMembers) && out.finalMembers.every(item => typeof item === 'string')) out.finalMembers = [...out.finalMembers].sort()
		return [id, out]
	}))
	return { ...data, machines }
}

/**
 * 行為的投影（D323、D339）：先換成同一種寫法（{@link behaviorNormalForm}），再遞迴拿掉 `key`、`title`、`narrative`，最上層再拿掉
 * `subject`、`notes`、`derivedFrom`。
 */
export function lifecycleBehaviorProjection(data: unknown): unknown {
	const project = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(project)
		if (!isRecord(value)) return value
		return Object.fromEntries(Object.entries(value).filter(([field]) => !DIGEST_EXCLUDED_FIELDS.has(field)).map(([field, item]) => [field, project(item)]))
	}
	if (!isRecord(data)) return project(data)
	return project(Object.fromEntries(Object.entries(behaviorNormalForm(data)).filter(([field]) => !DIGEST_EXCLUDED_TOP_FIELDS.has(field))))
}

/** 元素格式的 digest（18 §2.1、11 §7.2）：行為投影的 canonical JSON 的 SHA-256，寫成 `sha256:<hex>`。 */
export function lifecycleElementsDigest(data: unknown): string {
	return `sha256:${createHash('sha256').update(canonicalJsonStringify(lifecycleBehaviorProjection(data)), 'utf8').digest('hex')}`
}

// ---- 同一個資源內的檢查 ----

class Issues {
	readonly list: Diagnostic[] = []

	add(code: string, path: string, message: string): void {
		this.list.push({ code, path, message })
	}
}

/** 第一輪收集的機器摘要：第二輪解析跨機器的引用（member 的機器的事件、signal、狀態）時用。 */
type MachineFacts = {
	kind: 'fsm' | 'composition' | undefined
	pointer: string
	states: Set<string>
	events: Set<string>
	signals: Set<string>
	observables: Set<string>
	/** member ID → 機器 ID（機器 ID 不是字串時不在裡面）。 */
	members: Map<string, string | undefined>
}

const MACHINE_FIELDS = {
	fsm: ['key', 'kind', 'title', 'initial', 'states', 'events', 'signals', 'observables', 'assertions'],
	composition: ['key', 'kind', 'title', 'members', 'events', 'routes', 'signals', 'finalMembers', 'observables', 'assertions'],
} as const

const WORDING_FIELDS = ['title', 'initiator', 'condition', 'interrupt'] as const

/**
 * 檢查一份元素格式的 Lifecycle 本身（不跑 `defineLifecycle()`，不讀其他資源）。回傳的診斷是空的就通過；通過的內容可以交給
 * `lifecycle-compile.ts` 編譯。
 */
export function validateLifecycleElements(data: unknown): readonly Diagnostic[] {
	const issues = new Issues()
	if (!isRecord(data)) {
		issues.add('semantic.invalid_value', '', 'A Lifecycle is a JSON object.')
		return issues.list
	}
	fields(issues, data, '', ['subject', 'root', 'machines', 'fold', PER_FIELD, 'notes', DERIVED_FROM_FIELD])
	if (Object.hasOwn(data, PER_FIELD)) issues.list.push(...validatePer(data.per))
	issues.list.push(...validateDerivedFromField(data))
	if (data.subject === undefined) issues.add('semantic.required', '/subject', 'subject is required: { title, summary } of the subject this Lifecycle describes (11 §7.2).')
	else if (!isRecord(data.subject)) issues.add('semantic.invalid_value', '/subject', 'subject is an object { title, summary }.')
	else {
		fields(issues, data.subject, '/subject', ['title', 'summary'])
		text(issues, data.subject, '/subject', 'title', true, true)
		text(issues, data.subject, '/subject', 'summary', true, false)
	}
	if (data.notes !== undefined && typeof data.notes !== 'string') issues.add('semantic.invalid_value', '/notes', 'notes is text.')
	if (data.machines === undefined) {
		issues.add('semantic.required', '/machines', 'machines is required: every FSM and composition of the Lifecycle, keyed by element ID (11 §7.2).')
		return issues.list
	}
	if (!isRecord(data.machines)) {
		issues.add('semantic.invalid_value', '/machines', 'machines maps each machine ID to an FSM or a composition.')
		return issues.list
	}
	const machines = data.machines
	const ids = new Map<string, string>()
	const claim = (id: string, pointer: string) => {
		if (!isUuidV7(id)) {
			issues.add('lifecycle.invalid_id', pointer, `${JSON.stringify(id)} is not an element ID: element IDs are lowercase UUIDv7 issued by the tool (11 §7.2).`)
			return
		}
		const first = ids.get(id)
		if (first !== undefined) issues.add('lifecycle.duplicate_id', pointer, `The element ID ${id} is already used at ${first}; every element of a Lifecycle has its own ID (D57, 11 §7.2).`)
		else ids.set(id, pointer)
	}

	// 第一輪：每台機器自己的元素（ID、key、欄位），收集跨機器解析要用的摘要。
	const facts = new Map<string, MachineFacts>()
	const machineKeys = new Keys(issues, 'machine', 'the Lifecycle')
	for (const [id, machine] of Object.entries(machines)) {
		const at = jsonPointer('/machines', id)
		claim(id, at)
		facts.set(id, collectMachine(issues, machine, at, claim, machineKeys))
	}

	// 根。
	let rootKind: 'fsm' | 'composition' | undefined
	if (data.root === undefined) issues.add('semantic.required', '/root', 'root is required: the element ID of the root machine (11 §7.2).')
	else if (typeof data.root !== 'string') issues.add('semantic.invalid_value', '/root', 'root is the element ID of the root machine.')
	else if (!facts.has(data.root)) issues.add('lifecycle.unknown_machine', '/root', `${data.root} is not a machine in machines.`)
	else {
		rootKind = facts.get(data.root)!.kind
		if (rootKind === 'fsm') {
			for (const id of facts.keys()) {
				if (id !== data.root) issues.add('lifecycle.root_fsm_extra_machine', jsonPointer('/machines', id), 'When the root is an FSM, machines holds only the root: an FSM has no members, so no other machine can be used (11 §7.2).')
			}
		}
	}
	const root = typeof data.root === 'string' && facts.has(data.root) ? data.root : undefined

	// 第二輪：引用。
	for (const [id, machine] of Object.entries(machines)) {
		if (!isRecord(machine)) continue
		checkMachineReferences(issues, id, machine, facts, root)
	}
	machineCycles(issues, facts)
	if (data.fold !== undefined) checkFold(issues, data.fold, root, rootKind, facts)
	return issues.list
}

/** `key` 的寫法和不重複（11 §7.2「`key` 的範圍」〔推得：D250、D323〕）。 */
class Keys {
	readonly #seen = new Map<string, string>()

	constructor(private readonly issues: Issues, private readonly kind: string, private readonly scope: string) {}

	check(value: unknown, at: string): void {
		const path = jsonPointer(at, 'key')
		if (value === undefined) {
			this.issues.add('semantic.required', path, `key is required: the English identifier of the ${this.kind} (11 §7.2).`)
			return
		}
		if (typeof value !== 'string' || !LIFECYCLE_NAME_PATTERN.test(value)) {
			this.issues.add('lifecycle.invalid_name', path, `The ${this.kind} key ${JSON.stringify(value)} is not an English identifier in camelCase starting with a lowercase letter (11 §7.2).`)
			return
		}
		const first = this.#seen.get(value)
		if (first !== undefined) this.issues.add('lifecycle.duplicate_key', path, `The ${this.kind} key ${value} is already used at ${first}; ${this.kind} keys are unique within ${this.scope} (11 §7.2).`)
		else this.#seen.set(value, at)
	}
}

function collectMachine(issues: Issues, machine: unknown, at: string, claim: (id: string, pointer: string) => void, machineKeys: Keys): MachineFacts {
	const facts: MachineFacts = { kind: undefined, pointer: at, states: new Set(), events: new Set(), signals: new Set(), observables: new Set(), members: new Map() }
	if (!isRecord(machine)) {
		issues.add('semantic.invalid_value', at, 'A machine is an object with kind fsm or composition.')
		return facts
	}
	machineKeys.check(machine.key, at)
	if (machine.kind !== 'fsm' && machine.kind !== 'composition') {
		issues.add(machine.kind === undefined ? 'semantic.required' : 'semantic.invalid_value', jsonPointer(at, 'kind'), 'kind is fsm or composition.')
		return facts
	}
	facts.kind = machine.kind
	fields(issues, machine, at, MACHINE_FIELDS[machine.kind])
	text(issues, machine, at, 'title', false, true)
	const elements = (field: string, required: boolean, kind: string, each: (value: Record<string, unknown>, pointer: string) => void): Set<string> => {
		const result = new Set<string>()
		const value = machine[field]
		const pointer = jsonPointer(at, field)
		if (value === undefined) {
			if (required) issues.add('semantic.required', pointer, `${field} is required.`)
			return result
		}
		if (!isRecord(value)) {
			issues.add('semantic.invalid_value', pointer, `${field} maps each ${kind} ID to the ${kind}.`)
			return result
		}
		const keys = new Keys(issues, kind, `the same ${machine.kind === 'fsm' ? 'FSM' : 'composition'}`)
		for (const [id, element] of Object.entries(value)) {
			const elementAt = jsonPointer(pointer, id)
			claim(id, elementAt)
			result.add(id)
			if (!isRecord(element)) {
				issues.add('semantic.invalid_value', elementAt, `A ${kind} is an object.`)
				continue
			}
			keys.check(element.key, elementAt)
			each(element, elementAt)
		}
		return result
	}
	if (machine.kind === 'fsm') {
		facts.states = elements('states', true, 'state', (state, pointer) => {
			fields(issues, state, pointer, ['key', 'on', 'final', 'transient', 'title', 'narrative'])
			onlyTrue(issues, state, pointer, 'final', 'final is stored only as true (a final state); leave it out otherwise.')
			onlyTrue(issues, state, pointer, 'transient', 'transient is stored only as true (an intermediate step, not a state the subject stays in); leave it out otherwise.')
			// 狀態的短名稱（D437）：和事件的 `title` 一樣是說明，不算進 digest（{@link DIGEST_EXCLUDED_FIELDS}）。
			text(issues, state, pointer, 'title', false, true)
			text(issues, state, pointer, 'narrative', false, true)
		})
		if (machine.initial === undefined) issues.add('semantic.required', jsonPointer(at, 'initial'), 'initial is required: the ID of the initial state.')
	}
	else {
		elements('members', true, 'member', (member, pointer) => {
			fields(issues, member, pointer, ['key', 'machine', 'title'])
			text(issues, member, pointer, 'title', false, true)
		})
		if (isRecord(machine.members)) {
			for (const [id, member] of Object.entries(machine.members)) facts.members.set(id, isRecord(member) && typeof member.machine === 'string' ? member.machine : undefined)
		}
	}
	facts.events = elements('events', true, 'event', (event, pointer) => {
		fields(issues, event, pointer, machine.kind === 'fsm' ? ['key', ...WORDING_FIELDS] : ['key', 'dispatch', ...WORDING_FIELDS])
		text(issues, event, pointer, 'title', false, true)
		if (event.initiator !== undefined && !(LIFECYCLE_INITIATORS as readonly unknown[]).includes(event.initiator))
			issues.add('semantic.invalid_value', jsonPointer(pointer, 'initiator'), `initiator is one of ${LIFECYCLE_INITIATORS.join(', ')} (11 §7.2).`)
		onlyTrue(issues, event, pointer, 'condition', 'condition is stored only as true (a condition event, D232); leave it out otherwise.')
		onlyTrue(issues, event, pointer, 'interrupt', 'interrupt is stored only as true (an interruption that can happen at any step, D300); leave it out otherwise.')
	})
	facts.signals = elements('signals', false, 'signal', (signal, pointer) => {
		fields(issues, signal, pointer, ['key', machine.kind === 'fsm' ? 'select' : 'forward'])
	})
	facts.observables = elements('observables', false, 'observable', (observable, pointer) => {
		fields(issues, observable, pointer, ['key', 'predicate', 'title'])
		text(issues, observable, pointer, 'title', false, true)
		if (observable.predicate === undefined) issues.add('semantic.required', jsonPointer(pointer, 'predicate'), 'predicate is required.')
	})
	elements('assertions', false, 'assertion', (assertion, pointer) => {
		text(issues, assertion, pointer, 'title', false, true)
		if (assertion.necessary === undefined) issues.add('semantic.required', jsonPointer(pointer, 'necessary'), 'necessary is required: true for a necessary assertion (its failure is a known contradiction), false for an exploratory one; there is no default (D323).')
		else if (typeof assertion.necessary !== 'boolean') issues.add('semantic.invalid_value', jsonPointer(pointer, 'necessary'), 'necessary is true or false (D323).')
		const kind = assertion.kind
		if (typeof kind !== 'string' || !Object.hasOwn(ASSERTION_FIELDS, kind)) {
			issues.add(kind === undefined ? 'semantic.required' : 'semantic.invalid_value', jsonPointer(pointer, 'kind'), `kind is one of ${Object.keys(ASSERTION_FIELDS).join(', ')}.`)
			fields(issues, assertion, pointer, ['key', 'necessary', 'kind', 'title', 'when', 'assert', 'event', 'within'])
			return
		}
		const shape = ASSERTION_FIELDS[kind as keyof typeof ASSERTION_FIELDS]
		fields(issues, assertion, pointer, ['key', 'necessary', 'kind', 'title', ...shape.required, ...shape.optional])
		for (const field of shape.required) {
			if (assertion[field] === undefined) issues.add('semantic.required', jsonPointer(pointer, field), `${field} is required for a ${kind} assertion.`)
		}
		if (assertion.within !== undefined && (typeof assertion.within !== 'number' || !Number.isFinite(assertion.within)))
			issues.add('semantic.invalid_value', jsonPointer(pointer, 'within'), 'within is a number of steps.')
	})
	return facts
}

/** 第二輪：一台機器裡的引用都解析得到。 */
/**
 * FSM 沒有用到的事件（11 §7.2「FSM 的事件要被用到」〔共識：D349〕）：事件元素要出現在某個狀態的 `on`，或某個 signal filter 的 `event`。Config 的 FSM
 * 事件只來自轉換，沒用到的事件編譯之後會消失。2026-12-18 D472 修訂：沒有用到是 D 級的未完成（比照 `define()` 的「沒有用到的宣告」），不擋寫入；
 * 診斷指向那個事件元素（存放的元素格式的位置）。`data` 要先通過 {@link validateLifecycleElements}。
 */
export function lifecycleUnusedEvents(data: unknown): readonly Readonly<{ path: string; event: string }>[] {
	const found: { path: string; event: string }[] = []
	const machines = isRecord(data) && isRecord(data.machines) ? data.machines : {}
	for (const [machineId, machine] of Object.entries(machines)) {
		if (!isRecord(machine) || machine.kind !== 'fsm' || !isRecord(machine.events)) continue
		const used = new Set<unknown>()
		for (const state of Object.values(isRecord(machine.states) ? machine.states : {})) {
			if (isRecord(state) && isRecord(state.on)) for (const eventId of Object.keys(state.on)) used.add(eventId)
		}
		for (const signal of Object.values(isRecord(machine.signals) ? machine.signals : {})) {
			if (isRecord(signal) && isRecord(signal.select)) used.add(signal.select.event)
		}
		for (const eventId of Object.keys(machine.events)) {
			if (!used.has(eventId)) found.push({ path: jsonPointer(jsonPointer(jsonPointer('/machines', machineId), 'events'), eventId), event: eventId })
		}
	}
	return found
}

function checkMachineReferences(issues: Issues, id: string, machine: Record<string, unknown>, all: ReadonlyMap<string, MachineFacts>, root: string | undefined): void {
	const isRoot = id === root
	const facts = all.get(id)!
	const at = facts.pointer
	const reference = (value: unknown, pointer: string, set: ReadonlySet<string>, code: string, what: string): value is string => {
		if (value === undefined) {
			issues.add('semantic.required', pointer, `${what} is required.`)
			return false
		}
		if (typeof value !== 'string') {
			issues.add('semantic.invalid_value', pointer, `${what} is an element ID.`)
			return false
		}
		if (!set.has(value)) {
			issues.add(code, pointer, `${value} is not ${what}.`)
			return false
		}
		return true
	}
	/** member 所在合成的直接 member，回傳它的機器摘要。 */
	const member = (value: unknown, pointer: string): MachineFacts | undefined => {
		if (!reference(value, pointer, new Set(facts.members.keys()), 'lifecycle.unknown_member', 'a direct member of this composition')) return undefined
		const machineId = facts.members.get(value)
		return machineId === undefined ? undefined : all.get(machineId)
	}
	const events = isRecord(machine.events) ? machine.events : {}
	const signals = isRecord(machine.signals) ? machine.signals : {}

	if (facts.kind === 'fsm') {
		reference(machine.initial, jsonPointer(at, 'initial'), facts.states, 'lifecycle.unknown_state', 'a state of this FSM')
		for (const [stateId, state] of Object.entries(isRecord(machine.states) ? machine.states : {})) {
			if (!isRecord(state) || state.on === undefined) continue
			const onAt = jsonPointer(jsonPointer(jsonPointer(at, 'states'), stateId), 'on')
			if (!isRecord(state.on)) {
				issues.add('semantic.invalid_value', onAt, 'on maps an event ID of this FSM to the ID of the target state.')
				continue
			}
			for (const [eventId, target] of Object.entries(state.on)) {
				const pointer = jsonPointer(onAt, eventId)
				if (!facts.events.has(eventId)) issues.add('lifecycle.unknown_event', pointer, `${eventId} is not an event of this FSM.`)
				reference(target, pointer, facts.states, 'lifecycle.unknown_state', 'a state of this FSM')
			}
		}
		for (const [signalId, signal] of Object.entries(signals)) {
			if (!isRecord(signal)) continue
			const pointer = jsonPointer(jsonPointer(jsonPointer(at, 'signals'), signalId), 'select')
			if (signal.select === undefined) {
				issues.add('semantic.required', pointer, 'select is required: { source?, event?, target? } of the transitions that emit this signal.')
				continue
			}
			if (!isRecord(signal.select)) {
				issues.add('semantic.invalid_value', pointer, 'select is an object { source?, event?, target? }.')
				continue
			}
			fields(issues, signal.select, pointer, ['source', 'event', 'target'])
			if (signal.select.source === undefined && signal.select.event === undefined && signal.select.target === undefined)
				issues.add('semantic.required', pointer, 'select names at least one of source, event and target.')
			if (signal.select.source !== undefined) reference(signal.select.source, jsonPointer(pointer, 'source'), facts.states, 'lifecycle.unknown_state', 'a state of this FSM')
			if (signal.select.event !== undefined) reference(signal.select.event, jsonPointer(pointer, 'event'), facts.events, 'lifecycle.unknown_event', 'an event of this FSM')
			if (signal.select.target !== undefined) reference(signal.select.target, jsonPointer(pointer, 'target'), facts.states, 'lifecycle.unknown_state', 'a state of this FSM')
		}
		// FSM 的事件要被用到（D349）：2026-12-18 D472 之後沒用到的事件是 D 級的未完成，不在這裡拒絕，見 {@link lifecycleUnusedEvents}。
	}
	else if (facts.kind === 'composition') {
		for (const [memberId, value] of Object.entries(isRecord(machine.members) ? machine.members : {})) {
			if (!isRecord(value)) continue
			const pointer = jsonPointer(jsonPointer(jsonPointer(at, 'members'), memberId), 'machine')
			if (reference(value.machine, pointer, new Set(all.keys()), 'lifecycle.unknown_machine', 'a machine in machines') && value.machine === root)
				issues.add('lifecycle.root_is_member', pointer, 'The root machine cannot be a member: it is not a declaration other machines can use (11 §7.2).')
		}
		for (const [eventId, event] of Object.entries(events)) {
			if (!isRecord(event)) continue
			const pointer = jsonPointer(jsonPointer(jsonPointer(at, 'events'), eventId), 'dispatch')
			if (event.dispatch === undefined) {
				issues.add('semantic.required', pointer, 'dispatch is required: the member events this public event sends ([{ member, event }]).')
				continue
			}
			if (!Array.isArray(event.dispatch)) {
				issues.add('semantic.invalid_value', pointer, 'dispatch is an array of { member, event }.')
				continue
			}
			event.dispatch.forEach((item: unknown, index: number) => memberEvent(item, jsonPointer(pointer, index), false))
		}
		if (machine.routes !== undefined) {
			const pointer = jsonPointer(at, 'routes')
			if (!Array.isArray(machine.routes)) issues.add('semantic.invalid_value', pointer, 'routes is an array of { from, to }.')
			else {
				machine.routes.forEach((route: unknown, index: number) => {
					const routeAt = jsonPointer(pointer, index)
					if (!isRecord(route)) {
						issues.add('semantic.invalid_value', routeAt, 'A route is an object { from: { member, signal }, to: [{ member, event, optional? }] }.')
						return
					}
					fields(issues, route, routeAt, ['from', 'to'])
					memberSignal(route.from, jsonPointer(routeAt, 'from'))
					if (!Array.isArray(route.to) || route.to.length === 0) issues.add(route.to === undefined ? 'semantic.required' : 'semantic.invalid_value', jsonPointer(routeAt, 'to'), 'to is a non-empty array of { member, event, optional? }.')
					else route.to.forEach((item: unknown, toIndex: number) => memberEvent(item, jsonPointer(jsonPointer(routeAt, 'to'), toIndex), true))
				})
			}
		}
		for (const [signalId, signal] of Object.entries(signals)) {
			if (!isRecord(signal)) continue
			const pointer = jsonPointer(jsonPointer(jsonPointer(at, 'signals'), signalId), 'forward')
			if (signal.forward === undefined) issues.add('semantic.required', pointer, 'forward is required: { member, signal } of a direct member, or { final: true }.')
			else if (isRecord(signal.forward) && Object.hasOwn(signal.forward, 'final')) {
				fields(issues, signal.forward, pointer, ['final'])
				if (signal.forward.final !== true) issues.add('semantic.invalid_value', jsonPointer(pointer, 'final'), 'final is stored only as true.')
			}
			else memberSignal(signal.forward, pointer)
		}
		if (machine.finalMembers !== undefined) {
			const pointer = jsonPointer(at, 'finalMembers')
			if (!Array.isArray(machine.finalMembers)) issues.add('semantic.invalid_value', pointer, 'finalMembers is an array of member IDs.')
			else machine.finalMembers.forEach((item: unknown, index: number) => member(item, jsonPointer(pointer, index)))
		}
	}

	// 說明和旗標只在根的公開事件（11 §7.2〔推得：D323〕）。
	for (const [eventId, event] of Object.entries(events)) {
		if (!isRecord(event) || isRoot) continue
		for (const field of WORDING_FIELDS) {
			if (Object.hasOwn(event, field))
				issues.add('lifecycle.wording_not_public', jsonPointer(jsonPointer(jsonPointer(at, 'events'), eventId), field), `${field} is written only on the public events of the root machine: anchors point at public events and derived Gherkin uses their titles (11 §7.2, §7.3, §7.5).`)
		}
	}

	function memberEvent(item: unknown, pointer: string, route: boolean): void {
		if (!isRecord(item)) {
			issues.add('semantic.invalid_value', pointer, route ? 'A route destination is an object { member, event, optional? }.' : 'A dispatch entry is an object { member, event }.')
			return
		}
		fields(issues, item, pointer, route ? ['member', 'event', 'optional'] : ['member', 'event'])
		if (route && item.optional !== undefined && typeof item.optional !== 'boolean') issues.add('semantic.invalid_value', jsonPointer(pointer, 'optional'), 'optional is true or false.')
		const target = member(item.member, jsonPointer(pointer, 'member'))
		if (target) reference(item.event, jsonPointer(pointer, 'event'), target.events, 'lifecycle.unknown_event', 'an event of the member\'s machine')
		else if (item.event === undefined) issues.add('semantic.required', jsonPointer(pointer, 'event'), 'event is required.')
	}

	function memberSignal(item: unknown, pointer: string): void {
		if (!isRecord(item)) {
			issues.add(item === undefined ? 'semantic.required' : 'semantic.invalid_value', pointer, 'A member signal is an object { member, signal }.')
			return
		}
		fields(issues, item, pointer, ['member', 'signal'])
		const target = member(item.member, jsonPointer(pointer, 'member'))
		if (target) reference(item.signal, jsonPointer(pointer, 'signal'), target.signals, 'lifecycle.unknown_signal', 'a signal of the member\'s machine')
	}

	// observable 和 assertion 的 predicate。
	const predicateIssues = (value: unknown, pointer: string, edge: boolean) => checkPredicate(issues, value, pointer, edge, facts, all, 0)
	for (const [observableId, observable] of Object.entries(isRecord(machine.observables) ? machine.observables : {})) {
		if (isRecord(observable) && observable.predicate !== undefined) predicateIssues(observable.predicate, jsonPointer(jsonPointer(jsonPointer(at, 'observables'), observableId), 'predicate'), false)
	}
	for (const [assertionId, assertion] of Object.entries(isRecord(machine.assertions) ? machine.assertions : {})) {
		if (!isRecord(assertion) || typeof assertion.kind !== 'string' || !Object.hasOwn(ASSERTION_FIELDS, assertion.kind)) continue
		const pointer = jsonPointer(jsonPointer(at, 'assertions'), assertionId)
		if (assertion.when !== undefined) predicateIssues(assertion.when, jsonPointer(pointer, 'when'), false)
		if (assertion.assert !== undefined) predicateIssues(assertion.assert, jsonPointer(pointer, 'assert'), assertion.kind === 'transition')
		if (assertion.event !== undefined) reference(assertion.event, jsonPointer(pointer, 'event'), facts.events, 'lifecycle.unknown_event', 'an event of this machine')
	}
}

/** 一個 predicate：結構和 Config 相同，引用的元素在範圍內（`member` 是宣告它的合成的直接 member）。 */
function checkPredicate(issues: Issues, value: unknown, pointer: string, edge: boolean, machine: MachineFacts, all: ReadonlyMap<string, MachineFacts>, depth: number): void {
	if (depth > MAX_PREDICATE_DEPTH) {
		issues.add('semantic.invalid_value', pointer, `A predicate nests at most ${MAX_PREDICATE_DEPTH} levels.`)
		return
	}
	if (!isRecord(value)) {
		issues.add('semantic.invalid_value', pointer, 'A predicate is an object with a kind.')
		return
	}
	const kind = value.kind
	if (typeof kind !== 'string' || !Object.hasOwn(LIFECYCLE_PREDICATE_KINDS, kind)) {
		issues.add(kind === undefined ? 'semantic.required' : 'semantic.invalid_value', jsonPointer(pointer, 'kind'), `kind is one of ${Object.keys(LIFECYCLE_PREDICATE_KINDS).join(', ')}.`)
		return
	}
	const shape = LIFECYCLE_PREDICATE_KINDS[kind as keyof typeof LIFECYCLE_PREDICATE_KINDS]
	if (shape.edge && !edge) {
		issues.add('semantic.invalid_value', jsonPointer(pointer, 'kind'), `A ${kind} predicate looks at a transition, so it is used only in the assert of a transition assertion.`)
		return
	}
	fields(issues, value, pointer, ['kind', ...shape.required, ...shape.optional])
	for (const field of shape.required) {
		if (value[field] === undefined) issues.add('semantic.required', jsonPointer(pointer, field), `${field} is required for a ${kind} predicate.`)
	}
	switch (kind) {
		case 'all':
		case 'any':
			if (!Array.isArray(value.of) || value.of.length === 0) {
				if (value.of !== undefined) issues.add('semantic.invalid_value', jsonPointer(pointer, 'of'), 'of is a non-empty array of predicates.')
			}
			else value.of.forEach((child: unknown, index: number) => checkPredicate(issues, child, jsonPointer(jsonPointer(pointer, 'of'), index), edge, machine, all, depth + 1))
			return
		case 'not':
			if (value.of !== undefined) checkPredicate(issues, value.of, jsonPointer(pointer, 'of'), edge, machine, all, depth + 1)
			return
		case 'implies':
			if (value.if !== undefined) checkPredicate(issues, value.if, jsonPointer(pointer, 'if'), edge, machine, all, depth + 1)
			if (value.then !== undefined) checkPredicate(issues, value.then, jsonPointer(pointer, 'then'), edge, machine, all, depth + 1)
			return
		case 'signal':
			if (value.signal !== undefined && (typeof value.signal !== 'string' || !machine.signals.has(value.signal)))
				issues.add('lifecycle.unknown_signal', jsonPointer(pointer, 'signal'), `${String(value.signal)} is not a signal of this machine.`)
			if (value.count !== undefined && (typeof value.count !== 'number' || !Number.isFinite(value.count)))
				issues.add('semantic.invalid_value', jsonPointer(pointer, 'count'), 'count is a number.')
			return
	}
	let selected: MachineFacts | undefined = machine
	if (value.member !== undefined) {
		if (typeof value.member !== 'string' || !machine.members.has(value.member)) {
			issues.add('lifecycle.unknown_member', jsonPointer(pointer, 'member'), `${String(value.member)} is not a direct member of this ${machine.kind === 'fsm' ? 'FSM (an FSM has no members)' : 'composition'}.`)
			return
		}
		const machineId = machine.members.get(value.member)
		selected = machineId === undefined ? undefined : all.get(machineId)
		if (!selected) return
	}
	if (kind === 'state' && value.is !== undefined) {
		if (selected.kind !== 'fsm') issues.add('lifecycle.unknown_state', jsonPointer(pointer, 'is'), 'A state predicate selects an FSM: name a member whose machine is an FSM, or use it in an FSM.')
		else if (typeof value.is !== 'string' || !selected.states.has(value.is)) issues.add('lifecycle.unknown_state', jsonPointer(pointer, 'is'), `${String(value.is)} is not a state of the selected FSM.`)
	}
	if (kind === 'enabled' && value.event !== undefined && (typeof value.event !== 'string' || !selected.events.has(value.event)))
		issues.add('lifecycle.unknown_event', jsonPointer(pointer, 'event'), `${String(value.event)} is not an event of the selected machine.`)
	if (kind === 'observable' && value.name !== undefined && (typeof value.name !== 'string' || !selected.observables.has(value.name)))
		issues.add('lifecycle.unknown_observable', jsonPointer(pointer, 'name'), `${String(value.name)} is not an observable of the selected machine.`)
}

/** member 的機器不能形成循環（F-00 設計提案 §4.7）。 */
function machineCycles(issues: Issues, all: ReadonlyMap<string, MachineFacts>): void {
	const marks = new Map<string, 'visiting' | 'done'>()
	for (const start of all.keys()) {
		if (marks.has(start)) continue
		const stack: { id: string; edges: Iterator<[string, string | undefined]> }[] = [{ id: start, edges: all.get(start)!.members.entries() }]
		marks.set(start, 'visiting')
		while (stack.length > 0) {
			const frame = stack.at(-1)!
			const edge = frame.edges.next()
			if (edge.done) {
				marks.set(frame.id, 'done')
				stack.pop()
				continue
			}
			const [memberId, target] = edge.value
			if (target === undefined || !all.has(target)) continue
			const mark = marks.get(target)
			if (mark === 'visiting')
				issues.add('lifecycle.machine_cycle', jsonPointer(jsonPointer(jsonPointer(all.get(frame.id)!.pointer, 'members'), memberId), 'machine'), `The member uses ${target}, which already contains this machine: member machines cannot form a cycle.`)
			else if (mark === undefined) {
				marks.set(target, 'visiting')
				stack.push({ id: target, edges: all.get(target)!.members.entries() })
			}
		}
	}
}

function checkFold(issues: Issues, fold: unknown, root: string | undefined, rootKind: 'fsm' | 'composition' | undefined, all: ReadonlyMap<string, MachineFacts>): void {
	if (!isRecord(fold)) {
		issues.add('semantic.invalid_value', '/fold', 'fold is an object { member?, merge }.')
		return
	}
	fields(issues, fold, '/fold', ['member', 'merge'])
	let states: ReadonlySet<string> | undefined
	if (rootKind === 'composition') {
		if (fold.member === undefined) issues.add('semantic.required', '/fold/member', 'fold.member is the member path (member IDs from the root down to an FSM) the abstract view projects onto (11 §7.2).')
		else states = resolveMemberPathStates(issues, fold.member, '/fold/member', root!, all)
	}
	else if (rootKind === 'fsm') {
		if (fold.member !== undefined) issues.add('semantic.invalid_value', '/fold/member', 'A Lifecycle whose root is an FSM has no members; leave fold.member out (11 §7.2).')
		states = all.get(root!)!.states
	}
	if (fold.merge === undefined) {
		issues.add('semantic.required', '/fold/merge', 'fold.merge is required: each fine state ID mapped to the coarse state ID it folds into.')
		return
	}
	if (!isRecord(fold.merge)) {
		issues.add('semantic.invalid_value', '/fold/merge', 'fold.merge maps a fine state ID to the coarse state ID it folds into.')
		return
	}
	for (const [fine, coarse] of Object.entries(fold.merge)) {
		const at = jsonPointer('/fold/merge', fine)
		if (states && !states.has(fine)) issues.add('lifecycle.unknown_state', at, `${fine} is not a state of the FSM the fold projects onto (11 §7.2).`)
		if (typeof coarse !== 'string') issues.add('semantic.invalid_value', at, 'A fold maps a fine state ID to a coarse state ID.')
		else if (coarse === fine) issues.add('semantic.invalid_value', at, `${fine} cannot fold into itself; leave it out.`)
		else if (states && !states.has(coarse)) issues.add('lifecycle.unknown_state', at, `${coarse} is not a state of the FSM the fold projects onto (11 §7.2).`)
	}
}

/** member 路徑（從根的合成往下到 FSM 的 member ID 陣列，11 §7.2）指到的 FSM 的狀態；解析不到時記下診斷。 */
function resolveMemberPathStates(issues: Issues, path: unknown, pointer: string, root: string, all: ReadonlyMap<string, MachineFacts>): ReadonlySet<string> | undefined {
	if (!Array.isArray(path) || path.length === 0) {
		issues.add('semantic.invalid_value', pointer, 'A member path is a non-empty array of member IDs from the root down to an FSM (11 §7.2).')
		return undefined
	}
	let machine = all.get(root)!
	for (const [index, member] of path.entries()) {
		const at = jsonPointer(pointer, index)
		if (machine.kind !== 'composition') {
			issues.add('lifecycle.unknown_member', at, 'The member path continues past an FSM; it ends at the member whose machine is the FSM (11 §7.2).')
			return undefined
		}
		if (typeof member !== 'string' || !machine.members.has(member)) {
			issues.add('lifecycle.unknown_member', at, `${String(member)} is not a direct member of the composition at this point of the member path.`)
			return undefined
		}
		const next = all.get(machine.members.get(member) ?? '')
		if (!next) return undefined
		machine = next
	}
	if (machine.kind !== 'fsm') {
		issues.add('lifecycle.unknown_member', pointer, 'The member path ends at a composition; continue it down to a member whose machine is an FSM (11 §7.2).')
		return undefined
	}
	return machine.states
}

function fields(issues: Issues, value: Record<string, unknown>, path: string, allowed: readonly string[]): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) issues.add('semantic.unknown_field', jsonPointer(path, key), `${key} is not a field here.`)
	}
}

function onlyTrue(issues: Issues, value: Record<string, unknown>, path: string, field: string, message: string): void {
	if (Object.hasOwn(value, field) && value[field] !== true) issues.add('semantic.invalid_value', jsonPointer(path, field), message)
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
