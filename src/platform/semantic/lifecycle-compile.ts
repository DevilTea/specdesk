import type { LifecycleConfig } from 'bedrock/lifecycle'

import { isRecord, jsonPointer, type JsonObject, type JsonValue } from '../../domain/validation'
import { LIFECYCLE_MEMBER_PATH_SEPARATOR, LIFECYCLE_STATE_KEY_SEPARATOR, lifecycleMemberDeclarations, type LifecycleData, type LifecycleEventEntry, type LifecycleStateEntry } from './lifecycle'
import {
	lifecycleCompiledName,
	lifecycleElementIdOfName,
	validateLifecycleElements,
	type LifecycleAssertionElement,
	type LifecycleCompositionElement,
	type LifecycleElementKind,
	type LifecycleElements,
	type LifecycleFsmElement,
	type LifecycleMachineElement,
	type LifecycleMemberPath,
	type LifecyclePredicate,
} from './lifecycle-elements'
import { LIFECYCLE_MAX_MEMBER_PATHS } from './lifecycle-lint'
import { SemanticValidationError } from './schema'

/**
 * Lifecycle 元素格式的編譯器（F-04a；11 §7.2，D323、D337、D343、D344）：元素格式（`lifecycle-elements.ts`）→ `bedrock/lifecycle` 的
 * Config，以及把 bedrock 的結果對回元素。編譯器放在 specdesk（11 §7.2〔推得：D325、D337〕）；`bedrock/lifecycle` 不需要改。
 *
 * **兩種名稱**（D337）：
 * - `id`（正式做法）：每個名稱（根和機器的 `id`、`defs` 的 key、member、狀態、事件、signal、observable、assertion）用元素 ID 衍生的
 *   名稱（{@link lifecycleCompiledName}）。分析只看 digest 涵蓋的內容，改 `key` 不改變任何輸出。
 * - `key`：名稱用元素的 `key`，只給 Config 檢視和等價性測試用。四份舊格式 fixture 經過匯入器再用這個模式編譯，和原本的 Config
 *   逐字相同（canonical JSON）。
 *
 * **攤平**：根以外的機器都放進根的 `defs`（以名稱為 key），宣告的 `id` 和 `defs` 的 key 相同；Config 的詞法查找由內往外，放在根
 * 就到處都找得到（F-00 設計提案 §4.1）。物件依編譯後的名稱排序，`finalMembers`（集合）也依名稱排序，其他陣列（`dispatch`、
 * `routes`、predicate 的 `of`）保留順序；空的選填容器和 route 的 `optional: false` 不寫。所以同樣的元素格式一定編譯出位元組相同
 * 的 Config，digest 相同（`lifecycle-elements.ts` 的行為投影）的兩份內容編譯出的 ID 名稱 Config 也相同。
 *
 * **給現有分析的資料**（`data`）：Config 加上照編譯名稱寫的 `events`、`states`、`fold`、`assertions`，形狀就是 `lifecycle.ts` 的
 * `LifecycleData`，現有的整合層檢查（`lintLifecycle`）、衍生路徑和重放可以原樣使用。`fold` 照元素原樣寫出（鏈不展開），讓
 * `lintLifecycle` 的 D301 診斷照舊；正規化的分割另外在 {@link CompiledLifecycle.fold}。
 *
 * **fold 的正規化**（11 §7.2〔推得：D343、D344〕）：鏈遞移合併（a 併進 b、b 又併進 c 時 a 落在 c），列出每一條鏈；有循環時沒有
 * 分割（不產生折疊檢視），只回報鏈（D301）。`bedrock/lifecycle` 只會拿到平坦的對應。
 *
 * **對回元素**（11 §7.2「bedrock 回傳的名稱去掉 `x` 就是元素 ID」〔推得：D337〕）：{@link CompiledLifecycle} 的方法把快照、Config
 * 裡的路徑（`define()` 診斷和 assertion 結果的 `path`）、`data` 裡的 JSON pointer（整合層 lint 的 `path`）和訊息裡的名稱換回元素。
 */

export type LifecycleNaming = 'id' | 'key'

/** 一個元素在元素格式裡的位置：`owner` 是它所在的機器（機器本身是自己）。 */
export type LifecycleElementInfo = Readonly<{ kind: LifecycleElementKind; id: string; key: string; owner: string; pointer: string }>

/** 快照裡的一個 FSM 葉子，對回元素：`member` 是 member 路徑（根是 FSM 時是空的），`state` 是狀態 ID。 */
export type LifecycleElementLeaf = Readonly<{ member: LifecycleMemberPath; state: string }>

/**
 * 對回元素格式的位置：`pointer` 是元素格式裡的 JSON pointer，`element` 是路徑上最深的元素 ID，`member` 是狀態所在的 member 路徑，
 * `machine` 是 Config 路徑所在的機器（{@link CompiledLifecycle.snapshot} 用它解讀診斷的快照）。
 */
export type LifecycleElementLocation = Readonly<{ pointer: string; element?: string; member?: LifecycleMemberPath; machine?: string }>

/** fold 的一條鏈（元素 ID）：`via` 從細狀態開始，沿著 merge 走到最後的粗狀態；`cycle` 時最後一個是重複出現的狀態。 */
export type LifecycleFoldChain = Readonly<{ fine: string; via: readonly string[]; cycle: boolean }>

/** 正規化之後的 fold：每個細狀態直接對到最後的粗狀態（元素 ID）。 */
export type NormalizedLifecycleFold = Readonly<{ member?: LifecycleMemberPath; merge: ReadonlyMap<string, string> }>

/** 照編譯名稱寫的舊格式資料（`LifecycleData`），加上 D277 形狀的必要標示（key 是 `lifecycle-check.ts` 的 `assertionKey`）。 */
export type CompiledLifecycleData = LifecycleData & Readonly<{ model: JsonObject; assertions?: Readonly<Record<string, Readonly<{ necessary: true }>>> }>

export type CompiledLifecycle = Readonly<{
	naming: LifecycleNaming
	config: LifecycleConfig
	data: CompiledLifecycleData
	/** 正規化的 fold；沒有 fold、或鏈形成循環時沒有。 */
	fold?: NormalizedLifecycleFold
	/** fold 的鏈和循環（D301），沒有時是空的。 */
	foldChains: readonly LifecycleFoldChain[]
	/**
	 * FSM 的 member 路徑超過上限（`LIFECYCLE_MAX_MEMBER_PATHS`），`data` 沒有寫 `states`（敘述和過渡步驟）。這時現有的整合層 lint
	 * 自己也只看前面的路徑、回報「檢查沒有完成」；呼叫端要把缺用語、過渡步驟這類結果當成沒有完成。
	 */
	statesTruncated: boolean
	/** 每個元素 ID 的資訊。 */
	elements: ReadonlyMap<string, LifecycleElementInfo>
	/** 元素在 Config 裡的名稱。 */
	nameOf(id: string): string
	/** Config 裡的名稱對回元素 ID：`owner` 是名稱所在的機器（機器本身的名稱不需要）。 */
	resolve(kind: LifecycleElementKind, owner: string | undefined, name: string): string | undefined
	/**
	 * bedrock 的快照對回元素（依 member 路徑、狀態 ID 排序）。`machine` 是快照所屬的機器（預設是根）：`define()` 對每個宣告各自
	 * 檢查，診斷的快照是那個宣告自己的快照，member 路徑從那台機器算起。
	 */
	snapshot(snapshot: unknown, machine?: string): readonly LifecycleElementLeaf[]
	/** Config 裡的路徑（`define()` 診斷、assertion 結果的 `path`）對回元素格式。 */
	locateConfigPath(path: readonly string[]): LifecycleElementLocation
	/** `data` 裡的 JSON pointer（整合層 lint 的 `path`）對回元素格式。 */
	locateDataPointer(pointer: string): LifecycleElementLocation
	/** `define()` 診斷的位置對回元素格式：一般是 {@link locateConfigPath}，個別診斷碼另外處理（見實作的註解）。 */
	locateDiagnostic(diagnostic: Readonly<{ code: string; path: readonly string[] }>): LifecycleElementLocation
	/** 訊息裡 ID 衍生的名稱換成元素的 `key`（`key` 模式不變；11 §7.2〔推得：D337〕）。 */
	message(text: string): string
}>

/**
 * 編譯一份元素格式的 Lifecycle。內容要先通過 {@link validateLifecycleElements}；不通過時丟出 {@link SemanticValidationError}。
 */
export function compileLifecycle(input: unknown, naming: LifecycleNaming = 'id'): CompiledLifecycle {
	const issues = validateLifecycleElements(input)
	if (issues.length > 0) throw new SemanticValidationError('The lifecycle is not valid.', issues)
	const doc = input as LifecycleElements
	const elements = indexElements(doc)
	const nameOf = (id: string): string => naming === 'id' ? lifecycleCompiledName(id) : elements.get(id)!.key
	const scoped = new Map<string, Map<string, string>>()
	for (const info of elements.values()) {
		const scope = scopeKey(info.kind, info.kind === 'machine' ? undefined : info.owner)
		let names = scoped.get(scope)
		if (!names) scoped.set(scope, names = new Map())
		names.set(nameOf(info.id), info.id)
	}
	const resolve = (kind: LifecycleElementKind, owner: string | undefined, name: string): string | undefined => scoped.get(scopeKey(kind, kind === 'machine' ? undefined : owner))?.get(name)
	const machineOfMember = (owner: string, member: string): string => (doc.machines[owner] as LifecycleCompositionElement).members[member]!.machine

	const config = compileConfig(doc, nameOf)
	const { fold, foldChains } = normalizeFold(doc)
	const { data, statesTruncated } = compileData(doc, config, nameOf, resolve)

	const snapshot = (value: unknown, machine = doc.root): readonly LifecycleElementLeaf[] => {
		const leaves: LifecycleElementLeaf[] = []
		if (!isRecord(value) || doc.machines[machine] === undefined) return leaves
		if (doc.machines[machine].kind === 'fsm') {
			// FSM 的快照是 `{ <FSM 的名稱>: <狀態> }`。
			for (const state of Object.values(value)) {
				const id = typeof state === 'string' ? resolve('state', machine, state) : undefined
				if (id) leaves.push({ member: [], state: id })
			}
			return leaves
		}
		const walk = (node: Record<string, unknown>, machine: string, path: readonly string[]) => {
			for (const [name, item] of Object.entries(node)) {
				const member = resolve('member', machine, name)
				if (!member) continue
				const inner = machineOfMember(machine, member)
				const at = [...path, member]
				if (typeof item === 'string') {
					const state = resolve('state', inner, item)
					if (state) leaves.push({ member: at, state })
				}
				else if (isRecord(item)) walk(item, inner, at)
			}
		}
		walk(value, machine, [])
		return leaves.sort((left, right) => compareText(left.member.join('/'), right.member.join('/')) || compareText(left.state, right.state))
	}

	const locateConfigPath = (path: readonly string[]): LifecycleElementLocation => {
		let machine = doc.root
		let pointer = jsonPointer('/machines', machine)
		let element: string | undefined = machine
		let index = 0
		const literal = () => {
			for (; index < path.length; index++) pointer = jsonPointer(pointer, path[index]!)
		}
		const next = (kind: LifecycleElementKind, field: string): string | undefined => {
			const name = path[index + 1]
			const id = name === undefined ? undefined : resolve(kind, machine, name)
			if (!id) return undefined
			pointer = jsonPointer(jsonPointer(pointer, field), id)
			element = id
			index += 2
			return id
		}
		if (path[0] === 'defs' && path[1] !== undefined) {
			const id = resolve('machine', undefined, path[1])
			if (id) {
				machine = id
				pointer = jsonPointer('/machines', id)
				element = id
				index = 2
			}
		}
		const field = path[index]
		const kind = doc.machines[machine]!.kind
		if (field === 'states' && kind === 'fsm') {
			if (next('state', 'states')) {
				if (path[index] === 'on') next('event', 'on')
				else if (path[index] === 'type') {
					// Config 的 `type: 'final'` 是元素的 `final: true`。
					pointer = jsonPointer(pointer, 'final')
					index += 1
				}
			}
		}
		else if (field === 'members') next('member', 'members')
		else if (field === 'events') {
			// 合成的事件後面接 `dispatch` 的索引；FSM 的事件只會出現在行為診斷的位置（`[…, 'events', <事件>]`）。
			if (next('event', 'events') && kind === 'composition' && path[index] !== undefined) {
				pointer = jsonPointer(jsonPointer(pointer, 'dispatch'), path[index]!)
				index += 1
			}
		}
		else if (field === 'emits') {
			if (next('signal', 'signals') && path[index] !== undefined) pointer = jsonPointer(pointer, kind === 'fsm' ? 'select' : 'forward')
		}
		else if (field === 'observables') {
			if (next('observable', 'observables')) pointer = jsonPointer(pointer, 'predicate')
		}
		else if (field === 'assertions') next('assertion', 'assertions')
		literal()
		return { pointer, element, machine }
	}

	const memberPath = (names: readonly string[]): Readonly<{ member: string[]; machine: string }> | undefined => {
		let machine = doc.root
		const member: string[] = []
		for (const name of names) {
			if (doc.machines[machine]!.kind !== 'composition') return undefined
			const id = resolve('member', machine, name)
			if (!id) return undefined
			member.push(id)
			machine = machineOfMember(machine, id)
		}
		return { member, machine }
	}

	const locateDataPointer = (text: string): LifecycleElementLocation => {
		const segments = text === '' ? [] : text.slice(1).split('/').map(segment => segment.replaceAll('~1', '/').replaceAll('~0', '~'))
		const rest = (pointer: string, from: number) => segments.slice(from).reduce((at, segment) => jsonPointer(at, segment), pointer)
		const [head, second] = segments
		if (head === 'model') return locateConfigPath(segments.slice(1))
		if (head === 'events' && second !== undefined) {
			const id = resolve('event', doc.root, second)
			if (id) return { pointer: rest(jsonPointer(jsonPointer(jsonPointer('/machines', doc.root), 'events'), id), 2), element: id }
		}
		if (head === 'states' && second !== undefined) {
			const rootIsFsm = doc.machines[doc.root]!.kind === 'fsm'
			const at = second.indexOf(LIFECYCLE_STATE_KEY_SEPARATOR)
			const resolved = rootIsFsm ? { member: [], machine: doc.root } : at < 0 ? undefined : memberPath(second.slice(0, at).split(LIFECYCLE_MEMBER_PATH_SEPARATOR))
			const state = resolved && resolve('state', resolved.machine, rootIsFsm ? second : second.slice(at + 1))
			if (resolved && state) return { pointer: rest(jsonPointer(jsonPointer(jsonPointer('/machines', resolved.machine), 'states'), state), 2), element: state, member: resolved.member }
		}
		if (head === 'fold' && second === 'merge' && segments[2] !== undefined) {
			const machine = foldMachine(doc)
			const state = machine && resolve('state', machine, segments[2])
			if (state) return { pointer: rest(jsonPointer('/fold/merge', state), 3), element: state }
		}
		return { pointer: text }
	}

	const locateDiagnostic = (diagnostic: Readonly<{ code: string; path: readonly string[] }>): LifecycleElementLocation => {
		const location = locateConfigPath(diagnostic.path)
		// FSM 的 NEVER_ENABLED_EVENT：bedrock 的 path 只到 `[…, 'states']`，事件名稱只在訊息裡，診斷沒有結構化的事件欄位，所以只
		// 對到機器。F-04b 的 UI 用 `message()`（名稱換成 key）顯示是哪個事件；要精確對到事件元素，需要 bedrock 在診斷帶事件名稱。
		if (diagnostic.code === 'NEVER_ENABLED_EVENT' && diagnostic.path.at(-1) === 'states' && location.machine !== undefined && doc.machines[location.machine]?.kind === 'fsm')
			return { pointer: jsonPointer('/machines', location.machine), element: location.machine, machine: location.machine }
		return location
	}

	const message = naming === 'key'
		? (text: string) => text
		: (text: string) => text.replaceAll(/x[0-9a-f]{32}/gu, (name) => {
				const id = lifecycleElementIdOfName(name)
				return id === undefined ? name : elements.get(id)?.key ?? name
			})

	return {
		naming,
		config,
		data,
		...(fold ? { fold } : {}),
		foldChains,
		statesTruncated,
		elements,
		nameOf,
		resolve,
		snapshot,
		locateConfigPath,
		locateDataPointer,
		locateDiagnostic,
		message,
	}
}

function scopeKey(kind: LifecycleElementKind, owner: string | undefined): string {
	return `${kind}\0${owner ?? ''}`
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0
}

/** 每個元素 ID 的種類、`key`、所在的機器和位置（route 沒有 ID，不在裡面）。 */
function indexElements(doc: LifecycleElements): Map<string, LifecycleElementInfo> {
	const elements = new Map<string, LifecycleElementInfo>()
	const add = (kind: LifecycleElementKind, id: string, key: string, owner: string, pointer: string) => elements.set(id, { kind, id, key, owner, pointer })
	for (const [machineId, machine] of Object.entries(doc.machines)) {
		const at = jsonPointer('/machines', machineId)
		add('machine', machineId, machine.key, machineId, at)
		const each = (kind: LifecycleElementKind, field: string, map: Readonly<Record<string, { key: string }>> | undefined) => {
			for (const [id, element] of Object.entries(map ?? {})) add(kind, id, element.key, machineId, jsonPointer(jsonPointer(at, field), id))
		}
		if (machine.kind === 'fsm') each('state', 'states', machine.states)
		else each('member', 'members', machine.members)
		each('event', 'events', machine.events)
		each('signal', 'signals', machine.signals)
		each('observable', 'observables', machine.observables)
		each('assertion', 'assertions', machine.assertions)
	}
	return elements
}

/** 以編譯名稱為 key、依名稱排序的物件；空的時候是 `undefined`（Config 不寫空的選填欄位）。 */
function named<T>(entries: Iterable<readonly [string, T]>, nameOf: (id: string) => string, map: (value: T, id: string) => JsonValue): JsonObject | undefined {
	const list = [...entries].map(([id, value]) => [nameOf(id), map(value, id)] as const).sort(([left], [right]) => compareText(left, right))
	return list.length === 0 ? undefined : Object.fromEntries(list)
}

function withOptional(target: JsonObject, field: string, value: JsonValue | undefined): void {
	if (value !== undefined) target[field] = value
}

function compileConfig(doc: LifecycleElements, nameOf: (id: string) => string): LifecycleConfig {
	// predicate 裡的名稱都是元素 ID，ID 全域唯一，所以不需要知道 `member` 選到哪台機器就能換成名稱。
	const predicate = (value: LifecyclePredicate, owner: string): JsonObject => {
		const out: JsonObject = { kind: value.kind }
		if (value.member !== undefined) out.member = nameOf(value.member)
		if (value.is !== undefined) out.is = nameOf(value.is)
		if (value.event !== undefined) out.event = nameOf(value.event)
		if (value.name !== undefined) out.name = nameOf(value.name)
		if (value.signal !== undefined) out.signal = nameOf(value.signal)
		if (value.count !== undefined) out.count = value.count
		if (value.of !== undefined) out.of = Array.isArray(value.of) ? value.of.map(child => predicate(child, owner)) : predicate(value.of as LifecyclePredicate, owner)
		if (value.if !== undefined) out.if = predicate(value.if, owner)
		if (value.then !== undefined) out.then = predicate(value.then, owner)
		return out
	}
	const common = (machine: LifecycleMachineElement, id: string, out: JsonObject) => {
		withOptional(out, 'observables', named(Object.entries(machine.observables ?? {}), nameOf, observable => predicate(observable.predicate, id)))
		withOptional(out, 'assertions', named(Object.entries(machine.assertions ?? {}), nameOf, (assertion: LifecycleAssertionElement) => {
			const compiled: JsonObject = { kind: assertion.kind }
			if (assertion.event !== undefined) compiled.event = nameOf(assertion.event)
			if (assertion.when !== undefined) compiled.when = predicate(assertion.when, id)
			compiled.assert = predicate(assertion.assert, id)
			if (assertion.within !== undefined) compiled.within = assertion.within
			return compiled
		}))
	}
	const fsm = (machine: LifecycleFsmElement, id: string): JsonObject => {
		const out: JsonObject = { kind: 'fsm', id: nameOf(id), initial: nameOf(machine.initial) }
		out.states = named(Object.entries(machine.states), nameOf, (state) => {
			const compiled: JsonObject = {}
			if (state.final === true) compiled.type = 'final'
			// 寫了 `on` 就照寫（包括空的 `on: {}`，試作的 D218 之前的變體就有），沒寫就不寫。
			if (state.on !== undefined) compiled.on = named(Object.entries(state.on), nameOf, target => nameOf(target)) ?? {}
			return compiled
		}) ?? {}
		withOptional(out, 'emits', named(Object.entries(machine.signals ?? {}), nameOf, (signal) => {
			const select: JsonObject = {}
			if (signal.select?.source !== undefined) select.source = nameOf(signal.select.source)
			if (signal.select?.event !== undefined) select.event = nameOf(signal.select.event)
			if (signal.select?.target !== undefined) select.target = nameOf(signal.select.target)
			return select
		}))
		common(machine, id, out)
		return out
	}
	const composition = (machine: LifecycleCompositionElement, id: string): JsonObject => {
		const out: JsonObject = { kind: 'composition', id: nameOf(id) }
		out.members = named(Object.entries(machine.members), nameOf, member => nameOf(member.machine)) ?? {}
		withOptional(out, 'events', named(Object.entries(machine.events), nameOf, event => (event.dispatch ?? []).map(item => ({ member: nameOf(item.member), event: nameOf(item.event) }))))
		if (machine.routes !== undefined && machine.routes.length > 0) {
			out.routes = machine.routes.map(route => ({
				from: { member: nameOf(route.from.member), signal: nameOf(route.from.signal) },
				to: route.to.map(item => ({ member: nameOf(item.member), event: nameOf(item.event), ...(item.optional === true ? { optional: true } : {}) })),
			}))
		}
		withOptional(out, 'emits', named(Object.entries(machine.signals ?? {}), nameOf, (signal): JsonObject => {
			const forward = signal.forward!
			if ('final' in forward) return { final: true }
			return { member: nameOf(forward.member), signal: nameOf(forward.signal) }
		}))
		// finalMembers 是集合（每一個都要到 final），依編譯名稱排序；route 的 `optional: false` 是預設值，不寫。兩者都和 digest 的寫法一致。
		if (machine.finalMembers !== undefined) out.finalMembers = machine.finalMembers.map(nameOf).sort(compareText)
		common(machine, id, out)
		return out
	}
	const declare = (id: string): JsonObject => {
		const machine = doc.machines[id]!
		return machine.kind === 'fsm' ? fsm(machine, id) : composition(machine, id)
	}
	const root = declare(doc.root)
	if (root.kind === 'composition') {
		const defs = named(Object.keys(doc.machines).filter(id => id !== doc.root).map(id => [id, id] as const), nameOf, id => declare(id))
		if (defs) root.defs = defs
	}
	return root as unknown as LifecycleConfig
}

/** fold 投影到的 FSM（元素 ID）：根是 FSM 時是根，否則照 member 路徑往下。 */
function foldMachine(doc: LifecycleElements): string | undefined {
	if (!doc.fold) return undefined
	let machine = doc.root
	for (const member of doc.fold.member ?? []) machine = (doc.machines[machine] as LifecycleCompositionElement).members[member]!.machine
	return machine
}

/** fold 的鏈照鏈走到底（D301）：和 `lifecycle-lint.ts` 的 `foldMerge` 同一個做法，用元素 ID。 */
function normalizeFold(doc: LifecycleElements): Readonly<{ fold?: NormalizedLifecycleFold; foldChains: readonly LifecycleFoldChain[] }> {
	if (!doc.fold) return { foldChains: [] }
	const merge = doc.fold.merge
	const resolved = new Map<string, string>()
	const chains: LifecycleFoldChain[] = []
	let cyclic = false
	for (const [fine, coarse] of Object.entries(merge)) {
		const via = [fine, coarse]
		const seen = new Set(via)
		let current = coarse
		let cycle = false
		while (Object.hasOwn(merge, current)) {
			current = merge[current]!
			via.push(current)
			if (seen.has(current)) {
				cycle = true
				break
			}
			seen.add(current)
		}
		if (via.length > 2) chains.push({ fine, via, cycle })
		cyclic ||= cycle
		resolved.set(fine, current)
	}
	if (cyclic) return { foldChains: chains }
	return { fold: { ...(doc.fold.member ? { member: doc.fold.member } : {}), merge: resolved }, foldChains: chains }
}

/**
 * 給現有分析的舊格式資料：Config 加上照編譯名稱寫的外殼。舊格式的 `states` 以 member 路徑為 key，路徑數是各層 member 數的乘積，
 * 所以最多列 `LIFECYCLE_MAX_MEMBER_PATHS` 條（和整合層 lint 同一個上限）。超過時列出哪幾條取決於 member 依名稱的排序，兩種名稱
 * 會不同，所以整個 `states` 不寫，`statesTruncated` 回報 true。
 */
function compileData(doc: LifecycleElements, config: LifecycleConfig, nameOf: (id: string) => string, resolve: (kind: LifecycleElementKind, owner: string | undefined, name: string) => string | undefined): Readonly<{ data: CompiledLifecycleData; statesTruncated: boolean }> {
	const root = doc.machines[doc.root]!
	const events: Record<string, LifecycleEventEntry> = {}
	for (const [id, event] of Object.entries(root.events)) {
		const entry = {
			...(event.title === undefined ? {} : { title: event.title }),
			...(event.initiator === undefined ? {} : { initiator: event.initiator }),
			...(event.condition === true ? { condition: true as const } : {}),
			...(event.interrupt === true ? { interrupt: true as const } : {}),
		}
		if (Object.keys(entry).length > 0) events[nameOf(id)] = entry
	}
	const states: Record<string, LifecycleStateEntry> = {}
	const declarations = lifecycleMemberDeclarations(config, LIFECYCLE_MAX_MEMBER_PATHS)
	for (const member of declarations.truncated ? [] : declarations.members) {
		const machineId = typeof member.declaration.id === 'string' ? resolve('machine', undefined, member.declaration.id) : undefined
		const machine = machineId === undefined ? undefined : doc.machines[machineId]
		if (!machine || machine.kind !== 'fsm') continue
		for (const [id, state] of Object.entries(machine.states)) {
			const entry = {
				...(state.title === undefined ? {} : { title: state.title }),
				...(state.narrative === undefined ? {} : { narrative: state.narrative }),
				...(state.transient === true ? { transient: true as const } : {}),
			}
			if (Object.keys(entry).length === 0) continue
			states[member.member === undefined ? nameOf(id) : `${member.member}${LIFECYCLE_STATE_KEY_SEPARATOR}${nameOf(id)}`] = entry
		}
	}
	const assertions: Record<string, { necessary: true }> = {}
	for (const [machineId, machine] of Object.entries(doc.machines)) {
		for (const [id, assertion] of Object.entries(machine.assertions ?? {})) {
			if (assertion.necessary) assertions[machineId === doc.root ? nameOf(id) : `${nameOf(machineId)}/${nameOf(id)}`] = { necessary: true }
		}
	}
	const fold = doc.fold
		? {
				...(doc.fold.member ? { member: doc.fold.member.map(nameOf).join(LIFECYCLE_MEMBER_PATH_SEPARATOR) } : {}),
				merge: Object.fromEntries(Object.entries(doc.fold.merge).map(([fine, coarse]) => [nameOf(fine), nameOf(coarse)])),
			}
		: undefined
	const data: CompiledLifecycleData = {
		subject: doc.subject,
		model: config as unknown as JsonObject,
		...(Object.keys(events).length > 0 ? { events } : {}),
		...(Object.keys(states).length > 0 ? { states } : {}),
		...(fold ? { fold } : {}),
		...(Object.keys(assertions).length > 0 ? { assertions } : {}),
		...(doc.notes === undefined ? {} : { notes: doc.notes }),
		...(doc.derivedFrom === undefined ? {} : { derivedFrom: doc.derivedFrom }),
	}
	return { data, statesTruncated: declarations.truncated }
}
