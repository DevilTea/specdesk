import { generateUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type ValidationResult } from '../../domain/validation'
import { LIFECYCLE_MEMBER_PATH_SEPARATOR, LIFECYCLE_STATE_KEY_SEPARATOR } from './lifecycle'
import { validateLifecycleElements, type LifecycleElements, type LifecyclePredicate } from './lifecycle-elements'

/** 舊格式的 Config（`bedrock/lifecycle`）上 bedrock 解讀的欄位：宣告和狀態上多出來的欄位是舊外殼的說明，匯入時拒絕（`lifecycle.model_extra_field`）。 */
const MERIFOLD_CONFIG_KEYS: readonly string[] = Object.freeze(['kind', 'id', 'initial', 'states', 'emits', 'defs', 'members', 'events', 'routes', 'finalMembers', 'assertions', 'observables'])
const MERIFOLD_STATE_KEYS: readonly string[] = Object.freeze(['type', 'on'])

/**
 * 舊格式（11 §7.2 劃掉的那一版：`bedrock/lifecycle` 的 Config 加上外殼）→ 元素格式的匯入器（F-04a）。測試用它把舊格式的 fixture
 * 轉成元素格式（F-04b），之後的匯入也可以用；specdesk 的寫入路徑不用它。
 *
 * **對應**：
 * - Config 的每個宣告（根和每一層 `defs` 裡的）是一台機器，`key` 是宣告的 `id`；`members` 照 Config 的詞法查找（由內往外）解析到
 *   宣告。元素格式的機器攤平、以 ID 引用，所以 `defs` 裡的 key 要和宣告的 `id` 相同（不同時無法對應，回報
 *   `lifecycle.import_unsupported`）。
 * - 狀態、FSM 的事件（轉換和 signal 的 filter 用到的名稱）、合成的事件、member、signal（`emits`）、observable、assertion 各配發
 *   一個 ID；`routes`、`finalMembers`、predicate 裡的名稱照所在的範圍換成 ID。
 * - 外殼：`events` 寫到根的公開事件；`states` 的 `<member 路徑>=<state>` 寫到那台 FSM 的狀態元素（狀態元素被好幾個 member 共用，
 *   每條 member 路徑的條目逐一比較、沒寫的當成 `{}`，有任何不同（包括有寫和沒寫）就無法對應，回報 `lifecycle.import_conflict`，D350）；`fold` 的 member 路徑和狀態換成 ID。
 * - assertion 的 `necessary`：舊格式照 D277 只有明確標成必要（外殼 `assertions[<assertion key>].necessary: true`，key 是
 *   `lifecycle-check.ts` 的 `assertionKey`）才算必要，沒標示算探索性，所以匯入成 `false`〔推得：D277、D323〕。
 *
 * 結果再用 `validateLifecycleElements` 檢查；Config 本身不合法（例如引用不存在的狀態）時回報診斷，不產生元素格式。
 */

export type LegacyLifecycleInput = Readonly<{
	subject: unknown
	model: unknown
	events?: unknown
	states?: unknown
	fold?: unknown
	assertions?: unknown
	notes?: unknown
	derivedFrom?: unknown
}>

export type LifecycleImportOptions = Readonly<{
	/** 配發元素 ID；預設是 UUIDv7。測試傳入固定的產生器讓結果可以重現。 */
	newId?: () => string
}>

type Decl = {
	config: Record<string, unknown>
	pointer: string
	key: string
	id: string
	kind: 'fsm' | 'composition'
	/** 宣告所在的詞法範圍（自己的 `defs` 不算）。 */
	scope: Scope | undefined
	/** 合成自己的 `defs` 形成的範圍。 */
	inner?: Scope
	states: Map<string, string>
	events: Map<string, string>
	signals: Map<string, string>
	observables: Map<string, string>
	assertions: Map<string, string>
	members: Map<string, string>
	memberDecls: Map<string, Decl>
}

type Scope = Readonly<{ local: Map<string, Decl>; outer: Scope | undefined }>

class ImportError extends Error {
	constructor(readonly diagnostics: readonly Diagnostic[]) {
		super('The legacy lifecycle cannot be imported.')
	}
}

/** 匯入一份舊格式的 Lifecycle。 */
export function importLegacyLifecycle(input: LegacyLifecycleInput, options: LifecycleImportOptions = {}): ValidationResult<LifecycleElements> {
	try {
		const value = convert(input, options.newId ?? generateUuidV7)
		const issues = validateLifecycleElements(value)
		if (issues.length > 0) return { ok: false, diagnostics: issues }
		return { ok: true, value: value as LifecycleElements, diagnostics: [] }
	}
	catch (error) {
		if (error instanceof ImportError) return { ok: false, diagnostics: error.diagnostics }
		throw error
	}
}

function fail(code: string, path: string, message: string): never {
	throw new ImportError([{ code, path, message }])
}

function record(value: unknown, path: string, what: string): Record<string, unknown> {
	if (!isRecord(value)) fail('semantic.invalid_value', path, `${what} is an object.`)
	return value
}

function optionalRecord(value: unknown, path: string, what: string): Record<string, unknown> {
	return value === undefined ? {} : record(value, path, what)
}

function lookup(map: ReadonlyMap<string, string>, name: unknown, path: string, what: string): string {
	const id = typeof name === 'string' ? map.get(name) : undefined
	if (id === undefined) fail('lifecycle.import_unresolved', path, `${String(name)} is not ${what}.`)
	return id
}

function convert(input: LegacyLifecycleInput, newId: () => string): Record<string, unknown> {
	const model = record(input.model, '/model', 'model')
	const all: Decl[] = []

	// 第一輪：收集宣告和每個宣告自己的名稱，配發 ID（依 Config 裡的順序，固定的產生器得到固定的結果）。
	const collect = (config: Record<string, unknown>, pointer: string, key: string, scope: Scope | undefined): Decl => {
		if (config.kind !== 'fsm' && config.kind !== 'composition') fail('semantic.invalid_value', jsonPointer(pointer, 'kind'), 'kind is fsm or composition.')
		if (typeof config.id !== 'string') fail('semantic.invalid_value', jsonPointer(pointer, 'id'), 'id is the declaration name.')
		if (config.id !== key) fail('lifecycle.import_unsupported', jsonPointer(pointer, 'id'), `The declaration id ${config.id} differs from its defs key ${key}; an element machine has a single key.`)
		for (const field of Object.keys(config)) {
			if (!MERIFOLD_CONFIG_KEYS.includes(field)) fail('lifecycle.model_extra_field', jsonPointer(pointer, field), `${field} is not a field the Lifecycle model reads.`)
		}
		const decl: Decl = {
			config,
			pointer,
			key,
			id: newId(),
			kind: config.kind,
			scope,
			states: new Map(),
			events: new Map(),
			signals: new Map(),
			observables: new Map(),
			assertions: new Map(),
			members: new Map(),
			memberDecls: new Map(),
		}
		all.push(decl)
		if (decl.kind === 'fsm') {
			const states = record(config.states, jsonPointer(pointer, 'states'), 'states')
			for (const [name, state] of Object.entries(states)) {
				decl.states.set(name, newId())
				const at = jsonPointer(jsonPointer(pointer, 'states'), name)
				const value = record(state, at, 'A state')
				for (const field of Object.keys(value)) {
					if (!MERIFOLD_STATE_KEYS.includes(field)) fail('lifecycle.model_extra_field', jsonPointer(at, field), `${field} is not a field the Lifecycle model reads.`)
				}
				if (value.type !== undefined && value.type !== 'final') fail('semantic.invalid_value', jsonPointer(at, 'type'), 'type is final.')
				for (const event of Object.keys(optionalRecord(value.on, jsonPointer(at, 'on'), 'on'))) {
					if (!decl.events.has(event)) decl.events.set(event, newId())
				}
			}
			for (const [name, filter] of Object.entries(optionalRecord(config.emits, jsonPointer(pointer, 'emits'), 'emits'))) {
				decl.signals.set(name, newId())
				const event = record(filter, jsonPointer(jsonPointer(pointer, 'emits'), name), 'A signal filter').event
				// filter 可以寫沒有轉換用到的事件（`define()` 回報 UNMATCHED_SIGNAL_FILTER）；事件元素照樣存在，編譯回來的 filter 才相同。
				if (typeof event === 'string' && !decl.events.has(event)) decl.events.set(event, newId())
			}
		}
		else {
			for (const name of Object.keys(record(config.members, jsonPointer(pointer, 'members'), 'members'))) decl.members.set(name, newId())
			for (const name of Object.keys(optionalRecord(config.events, jsonPointer(pointer, 'events'), 'events'))) decl.events.set(name, newId())
			for (const name of Object.keys(optionalRecord(config.emits, jsonPointer(pointer, 'emits'), 'emits'))) decl.signals.set(name, newId())
			const inner: Scope = { local: new Map(), outer: scope }
			decl.inner = inner
			for (const [name, child] of Object.entries(optionalRecord(config.defs, jsonPointer(pointer, 'defs'), 'defs')))
				inner.local.set(name, collect(record(child, jsonPointer(jsonPointer(pointer, 'defs'), name), 'A declaration'), jsonPointer(jsonPointer(pointer, 'defs'), name), name, inner))
		}
		for (const name of Object.keys(optionalRecord(config.observables, jsonPointer(pointer, 'observables'), 'observables'))) decl.observables.set(name, newId())
		for (const name of Object.keys(optionalRecord(config.assertions, jsonPointer(pointer, 'assertions'), 'assertions'))) decl.assertions.set(name, newId())
		return decl
	}
	if (typeof model.id !== 'string') fail('semantic.invalid_value', '/model/id', 'id is the root declaration name.')
	const root = collect(model, '/model', model.id, undefined)

	// member 照詞法查找解析到宣告。
	for (const decl of all) {
		if (decl.kind !== 'composition') continue
		for (const [name, reference] of Object.entries(record(decl.config.members, jsonPointer(decl.pointer, 'members'), 'members'))) {
			let found: Decl | undefined
			for (let scope: Scope | undefined = decl.inner; scope && !found; scope = scope.outer) found = typeof reference === 'string' ? scope.local.get(reference) : undefined
			if (!found) fail('lifecycle.import_unresolved', jsonPointer(jsonPointer(decl.pointer, 'members'), name), `${String(reference)} is not a declaration visible here.`)
			decl.memberDecls.set(name, found)
		}
	}

	// 第二輪：組出每台機器。
	const machines: Record<string, Record<string, unknown>> = {}
	for (const decl of all) machines[decl.id] = machine(decl)
	const result: Record<string, unknown> = { subject: input.subject, root: root.id, machines }
	applyShell(input, root, result)
	if (input.notes !== undefined) result.notes = input.notes
	if (input.derivedFrom !== undefined) result.derivedFrom = input.derivedFrom
	return result
}

function machine(decl: Decl): Record<string, unknown> {
	const { config, pointer } = decl
	const out: Record<string, unknown> = { key: decl.key, kind: decl.kind }
	const memberDecl = (name: unknown, path: string): Decl => {
		const found = typeof name === 'string' ? decl.memberDecls.get(name) : undefined
		if (!found) fail('lifecycle.import_unresolved', path, `${String(name)} is not a direct member.`)
		return found
	}
	if (decl.kind === 'fsm') {
		out.initial = lookup(decl.states, config.initial, jsonPointer(pointer, 'initial'), 'a state of this FSM')
		const states: Record<string, unknown> = {}
		for (const [name, state] of Object.entries(config.states as Record<string, Record<string, unknown>>)) {
			const at = jsonPointer(jsonPointer(pointer, 'states'), name)
			const element: Record<string, unknown> = { key: name }
			const on = Object.entries(optionalRecord(state.on, jsonPointer(at, 'on'), 'on'))
			if (state.on !== undefined) element.on = Object.fromEntries(on.map(([event, target]) => [decl.events.get(event)!, lookup(decl.states, target, jsonPointer(jsonPointer(at, 'on'), event), 'a state of this FSM')]))
			if (state.type === 'final') element.final = true
			states[decl.states.get(name)!] = element
		}
		out.states = states
		out.events = Object.fromEntries([...decl.events].map(([name, id]) => [id, { key: name }]))
		const signals = Object.entries(optionalRecord(config.emits, jsonPointer(pointer, 'emits'), 'emits'))
		if (signals.length > 0) {
			out.signals = Object.fromEntries(signals.map(([name, filter]) => {
				const at = jsonPointer(jsonPointer(pointer, 'emits'), name)
				const value = filter as Record<string, unknown>
				const select: Record<string, string> = {}
				if (value.source !== undefined) select.source = lookup(decl.states, value.source, jsonPointer(at, 'source'), 'a state of this FSM')
				if (value.event !== undefined) select.event = lookup(decl.events, value.event, jsonPointer(at, 'event'), 'an event of this FSM')
				if (value.target !== undefined) select.target = lookup(decl.states, value.target, jsonPointer(at, 'target'), 'a state of this FSM')
				return [decl.signals.get(name)!, { key: name, select }]
			}))
		}
	}
	else {
		out.members = Object.fromEntries([...decl.members].map(([name, id]) => [id, { key: name, machine: decl.memberDecls.get(name)!.id }]))
		const events: Record<string, unknown> = {}
		for (const [name, destinations] of Object.entries(optionalRecord(config.events, jsonPointer(pointer, 'events'), 'events'))) {
			const at = jsonPointer(jsonPointer(pointer, 'events'), name)
			if (!Array.isArray(destinations)) fail('semantic.invalid_value', at, 'A composition event is an array of { member, event }.')
			events[decl.events.get(name)!] = {
				key: name,
				dispatch: destinations.map((item: unknown, index: number) => {
					const value = record(item, jsonPointer(at, index), 'A destination')
					const target = memberDecl(value.member, jsonPointer(jsonPointer(at, index), 'member'))
					return { member: decl.members.get(value.member as string)!, event: lookup(target.events, value.event, jsonPointer(jsonPointer(at, index), 'event'), 'an event of the member') }
				}),
			}
		}
		out.events = events
		if (config.routes !== undefined) {
			if (!Array.isArray(config.routes)) fail('semantic.invalid_value', jsonPointer(pointer, 'routes'), 'routes is an array.')
			out.routes = config.routes.map((route: unknown, index: number) => {
				const at = jsonPointer(jsonPointer(pointer, 'routes'), index)
				const value = record(route, at, 'A route')
				const from = record(value.from, jsonPointer(at, 'from'), 'from')
				const source = memberDecl(from.member, jsonPointer(jsonPointer(at, 'from'), 'member'))
				if (!Array.isArray(value.to)) fail('semantic.invalid_value', jsonPointer(at, 'to'), 'to is an array.')
				return {
					from: { member: decl.members.get(from.member as string)!, signal: lookup(source.signals, from.signal, jsonPointer(jsonPointer(at, 'from'), 'signal'), 'a signal of the member') },
					to: value.to.map((item: unknown, toIndex: number) => {
						const toAt = jsonPointer(jsonPointer(at, 'to'), toIndex)
						const destination = record(item, toAt, 'A destination')
						const target = memberDecl(destination.member, jsonPointer(toAt, 'member'))
						return {
							member: decl.members.get(destination.member as string)!,
							event: lookup(target.events, destination.event, jsonPointer(toAt, 'event'), 'an event of the member'),
							...(destination.optional === undefined ? {} : { optional: destination.optional }),
						}
					}),
				}
			})
		}
		const signals = Object.entries(optionalRecord(config.emits, jsonPointer(pointer, 'emits'), 'emits'))
		if (signals.length > 0) {
			out.signals = Object.fromEntries(signals.map(([name, selector]) => {
				const at = jsonPointer(jsonPointer(pointer, 'emits'), name)
				const value = record(selector, at, 'A signal')
				if (value.final === true) return [decl.signals.get(name)!, { key: name, forward: { final: true } }]
				const source = memberDecl(value.member, jsonPointer(at, 'member'))
				return [decl.signals.get(name)!, { key: name, forward: { member: decl.members.get(value.member as string)!, signal: lookup(source.signals, value.signal, jsonPointer(at, 'signal'), 'a signal of the member') } }]
			}))
		}
		if (config.finalMembers !== undefined) {
			if (!Array.isArray(config.finalMembers)) fail('semantic.invalid_value', jsonPointer(pointer, 'finalMembers'), 'finalMembers is an array.')
			out.finalMembers = config.finalMembers.map((name: unknown, index: number) => lookup(decl.members, name, jsonPointer(jsonPointer(pointer, 'finalMembers'), index), 'a direct member'))
		}
	}
	const predicate = (value: unknown, at: string): LifecyclePredicate => {
		const p = record(value, at, 'A predicate')
		const out: Record<string, unknown> = { kind: p.kind }
		let selected = decl
		if (p.member !== undefined) {
			selected = memberDecl(p.member, jsonPointer(at, 'member'))
			out.member = decl.members.get(p.member as string)!
		}
		if (p.is !== undefined) out.is = lookup(selected.states, p.is, jsonPointer(at, 'is'), 'a state of the selected FSM')
		if (p.event !== undefined) out.event = lookup(selected.events, p.event, jsonPointer(at, 'event'), 'an event of the selected machine')
		if (p.name !== undefined) out.name = lookup(selected.observables, p.name, jsonPointer(at, 'name'), 'an observable of the selected machine')
		if (p.signal !== undefined) out.signal = lookup(decl.signals, p.signal, jsonPointer(at, 'signal'), 'a signal of this machine')
		if (p.count !== undefined) out.count = p.count
		if (p.of !== undefined) out.of = Array.isArray(p.of) ? p.of.map((child: unknown, index: number) => predicate(child, jsonPointer(jsonPointer(at, 'of'), index))) : predicate(p.of, jsonPointer(at, 'of'))
		if (p.if !== undefined) out.if = predicate(p.if, jsonPointer(at, 'if'))
		if (p.then !== undefined) out.then = predicate(p.then, jsonPointer(at, 'then'))
		for (const field of Object.keys(p)) {
			if (!['kind', 'member', 'is', 'event', 'name', 'signal', 'count', 'of', 'if', 'then'].includes(field)) fail('semantic.unknown_field', jsonPointer(at, field), `${field} is not a predicate field.`)
		}
		return out as LifecyclePredicate
	}
	const observables = Object.entries(optionalRecord(config.observables, jsonPointer(pointer, 'observables'), 'observables'))
	if (observables.length > 0)
		out.observables = Object.fromEntries(observables.map(([name, value]) => [decl.observables.get(name)!, { key: name, predicate: predicate(value, jsonPointer(jsonPointer(pointer, 'observables'), name)) }]))
	const assertions = Object.entries(optionalRecord(config.assertions, jsonPointer(pointer, 'assertions'), 'assertions'))
	if (assertions.length > 0) {
		out.assertions = Object.fromEntries(assertions.map(([name, value]) => {
			const at = jsonPointer(jsonPointer(pointer, 'assertions'), name)
			const assertion = record(value, at, 'An assertion')
			const element: Record<string, unknown> = { key: name, necessary: false, kind: assertion.kind }
			if (assertion.event !== undefined) element.event = lookup(decl.events, assertion.event, jsonPointer(at, 'event'), 'an event of this machine')
			if (assertion.when !== undefined) element.when = predicate(assertion.when, jsonPointer(at, 'when'))
			if (assertion.assert !== undefined) element.assert = predicate(assertion.assert, jsonPointer(at, 'assert'))
			if (assertion.within !== undefined) element.within = assertion.within
			for (const field of Object.keys(assertion)) {
				if (!['kind', 'event', 'when', 'assert', 'within'].includes(field)) fail('semantic.unknown_field', jsonPointer(at, field), `${field} is not an assertion field.`)
			}
			return [decl.assertions.get(name)!, element]
		}))
	}
	return out
}

/** 外殼的 `events`、`states`、`fold`、`assertions` 寫到元素上。 */
function applyShell(input: LegacyLifecycleInput, root: Decl, result: Record<string, unknown>): void {
	const machines = result.machines as Record<string, Record<string, unknown>>
	const rootMachine = machines[root.id]!
	for (const [name, entry] of Object.entries(optionalRecord(input.events, '/events', 'events'))) {
		const id = lookup(root.events, name, jsonPointer('/events', name), 'a public event of the model')
		const value = record(entry, jsonPointer('/events', name), 'An event entry')
		Object.assign((rootMachine.events as Record<string, Record<string, unknown>>)[id]!, value)
	}
	/** member 路徑（`.` 連接的 member 名稱）解析到 FSM 宣告和 member ID 陣列。 */
	const memberPath = (text: string, at: string): Readonly<{ decl: Decl; member: string[] }> => {
		let decl = root
		const member: string[] = []
		for (const name of text.split(LIFECYCLE_MEMBER_PATH_SEPARATOR)) {
			const next = decl.memberDecls.get(name)
			if (!next) fail('lifecycle.import_unresolved', at, `${text} is not a member path of the model.`)
			member.push(decl.members.get(name)!)
			decl = next
		}
		if (decl.kind !== 'fsm') fail('lifecycle.import_unresolved', at, `${text} ends at a composition, not an FSM.`)
		return { decl, member }
	}
	// 外殼的狀態條目，依 `<member 路徑>=<狀態>` 記下（根是 FSM 時 key 就是狀態名稱）。
	const written = new Map<string, Readonly<{ key: string; shell: Record<string, unknown> }>>()
	for (const [key, entry] of Object.entries(optionalRecord(input.states, '/states', 'states'))) {
		const at = jsonPointer('/states', key)
		let decl = root
		let state = key
		let path = ''
		if (root.kind === 'composition') {
			const separator = key.indexOf(LIFECYCLE_STATE_KEY_SEPARATOR)
			if (separator < 0) fail('lifecycle.import_unresolved', at, `${key} is not <member path>=<state>.`)
			path = key.slice(0, separator)
			decl = memberPath(path, at).decl
			state = key.slice(separator + 1)
		}
		lookup(decl.states, state, at, 'a state of the member')
		const value = record(entry, at, 'A state entry')
		const shell: Record<string, unknown> = {}
		if (value.narrative !== undefined) shell.narrative = value.narrative
		if (value.transient !== undefined) shell.transient = value.transient
		for (const field of Object.keys(value)) {
			if (field !== 'narrative' && field !== 'transient') fail('semantic.unknown_field', jsonPointer(at, field), `${field} is not a field here.`)
		}
		written.set(`${path}\0${state}`, { key, shell })
	}
	// 元素格式的狀態被每一條用到那台 FSM 的 member 路徑共用，敘述和過渡步驟只寫一次（D323）。每條路徑的外殼逐一比較，沒寫的路徑
	// 當成 `{}`，有任何不同（包括有寫和沒寫）就無法對應，回報 import_conflict，不自動拆開 FSM（D350）。
	const paths = new Map<Decl, string[]>()
	const walk = (decl: Decl, prefix: string | undefined) => {
		if (decl.kind === 'fsm') {
			paths.set(decl, [...(paths.get(decl) ?? []), prefix ?? ''])
			return
		}
		for (const [name, member] of decl.memberDecls) walk(member, prefix === undefined ? name : `${prefix}${LIFECYCLE_MEMBER_PATH_SEPARATOR}${name}`)
	}
	walk(root, undefined)
	for (const [decl, list] of paths) {
		for (const [state, id] of decl.states) {
			const entries = list.map(path => written.get(`${path}\0${state}`))
			const shells = entries.map(entry => JSON.stringify(entry?.shell ?? {}))
			if (shells.some(shell => shell !== shells[0])) {
				// 有不同就一定有寫了的條目；診斷指向第一個寫了的條目，訊息寫出和它不同的那條路徑。
				const first = entries.findIndex(entry => entry !== undefined)
				const other = list[shells.findIndex(shell => shell !== shells[first])]!
				fail('lifecycle.import_conflict', jsonPointer('/states', entries[first]!.key), `The state ${state} is shared by several member paths, but the entry for ${entries[first]!.key} differs from the member path ${other}${written.has(`${other}\0${state}`) ? '' : ', which has no entry'}; the element format writes a state's narrative and transient flag once, so every member path needs the same entry or none (D323, D350).`)
			}
			const shell = entries[0]?.shell ?? {}
			Object.assign((machines[decl.id]!.states as Record<string, Record<string, unknown>>)[id]!, shell)
		}
	}
	if (input.fold !== undefined) {
		const fold = record(input.fold, '/fold', 'fold')
		let decl = root
		const out: Record<string, unknown> = {}
		if (fold.member !== undefined) {
			if (typeof fold.member !== 'string') fail('semantic.invalid_value', '/fold/member', 'fold.member is a member path.')
			const resolved = memberPath(fold.member, '/fold/member')
			decl = resolved.decl
			out.member = resolved.member
		}
		out.merge = Object.fromEntries(Object.entries(optionalRecord(fold.merge, '/fold/merge', 'fold.merge')).map(([fine, coarse]) => [
			lookup(decl.states, fine, jsonPointer('/fold/merge', fine), 'a state of the fold member'),
			lookup(decl.states, coarse, jsonPointer('/fold/merge', fine), 'a state of the fold member'),
		]))
		result.fold = out
	}
	for (const [key, mark] of Object.entries(optionalRecord(input.assertions, '/assertions', 'assertions'))) {
		const at = jsonPointer('/assertions', key)
		const parts = key.split('/')
		const decl = parts.length === 1 ? root : findDecl(root, parts.slice(0, -1))
		const id = decl && lookup(decl.assertions, parts.at(-1), at, 'an assertion of the model')
		if (!decl || !id) fail('lifecycle.import_unresolved', at, `${key} is not an assertion of the model.`)
		const value = record(mark, at, 'An assertion mark')
		if (value.necessary !== undefined && typeof value.necessary !== 'boolean') fail('semantic.invalid_value', jsonPointer(at, 'necessary'), 'necessary is true or false.')
		;(machines[decl.id]!.assertions as Record<string, Record<string, unknown>>)[id]!.necessary = value.necessary === true
	}
}

/** `assertionKey` 的 `defs` 名稱路徑找到宣告（每一層是外層宣告的 `defs` 裡的名稱）。 */
function findDecl(root: Decl, names: readonly string[]): Decl | undefined {
	let decl: Decl | undefined = root
	for (const name of names) decl = decl?.inner?.local.get(name)
	return decl
}
