import fc from 'fast-check'

import type { LegacyLifecycleInput } from '../../src/platform/semantic/lifecycle-import'

/**
 * 隨機的舊格式 Lifecycle（Config 加上外殼），給匯入器和編譯器的性質測試（F-04a (3)、(4)、(5)）。
 *
 * 預設產生「正規形」：`defs` 都在根、`defs` 的 key 和宣告的 `id` 相同、沒有空的選填欄位、`finalMembers` 依名稱排序、route 的
 * `optional` 只寫 `true`、外殼的條目至少有一個欄位、共用的 FSM 每條 member 路徑都寫同樣的敘述，這是元素格式能逐字來回的範圍
 * （元素格式攤平機器、空的選填欄位和預設值不寫、集合依名稱排序、狀態的敘述只寫一次）。外殼可以明寫 `necessary: false`（D277 下
 * 等於沒寫，比較時另外處理）。
 *
 * 涵蓋：根是 FSM 或合成；最多三層的巢狀合成；同一台 FSM 被好幾個 member 使用（重用 def）；不同範圍的同名（名稱從同一個小池子取）；
 * signal（FSM 的 filter、合成的 forward 和 `final`）；多條 route、多個目的地；finalMembers；observable；五種 assertion 和各種
 * predicate；外殼的發動者、條件事件、中斷、過渡步驟、敘述；fold（包括鏈和循環）；必要標示。產生的模型不一定通過
 * `defineLifecycle()`，分析等價的性質也比較這種模型的診斷。
 *
 * 選項（都會離開正規形，只給特定的性質用）：
 * - `nestedDefs`：只被一個巢狀合成用到的 FSM 搬進那個合成自己的 `defs`（詞法範圍）。
 * - `shadow`：巢狀合成的 `defs` 另外宣告一個和根的宣告同名的機器（遮蔽）。
 * - `partialStates`：共用的 FSM 只在其中一條 member 路徑寫了外殼，而且真的有內容漏寫（D350：匯入必定拒絕）。
 */
export type LegacyLifecycleOptions = Readonly<{ nestedDefs?: boolean; shadow?: boolean; partialStates?: boolean }>

const NAMES = ['a', 'b', 'c', 'go', 'idle', 'done', 'merge', 'sync', 'run', 'stop'] as const

type Fsm = { kind: 'fsm'; id: string; initial: string; states: Record<string, Record<string, unknown>>; emits?: Record<string, Record<string, string>>; observables?: Record<string, unknown>; assertions?: Record<string, unknown> }
type Composition = { kind: 'composition'; id: string; defs?: Record<string, Fsm | Composition>; members: Record<string, string>; events?: Record<string, { member: string; event: string }[]>; routes?: unknown[]; emits?: Record<string, unknown>; finalMembers?: string[]; observables?: Record<string, unknown>; assertions?: Record<string, unknown> }
type Decl = Fsm | Composition

/** 一台機器公開的名稱（給引用它的合成用）。 */
type Facts = { decl: Decl; states: string[]; events: string[]; signals: string[]; observables: string[]; hasFinal: boolean }

export type LegacyLifecycle = LegacyLifecycleInput & { model: Decl }

/** mulberry32：固定 seed 的偽隨機數，[0, 1)。 */
function seededRandom(seed: number): () => number {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6D2B79F5) >>> 0
		let value = state
		value = Math.imul(value ^ (value >>> 15), value | 1)
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296
	}
}

/**
 * fast-check 只產生 seed，模型由 seed 決定（不用 `fc.gen()`：它依呼叫的參數快取 arbitrary，每次呼叫都是新的陣列參數時快取會一直
 * 長大，跑幾千次會用光記憶體）。代價是反例不會縮小，但失敗時 fast-check 會印出完整的模型和 seed。
 */
export function legacyLifecycleArbitraryWith(options: LegacyLifecycleOptions = {}): fc.Arbitrary<LegacyLifecycle> {
	return fc.noShrink(fc.integer({ min: 0, max: 0x7FFFFFFF })).map((seed) => {
		const random = seededRandom(seed)
		const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1))
		const shuffled = <T>(list: readonly T[], count: number): T[] => {
			const copy = [...list]
			for (let index = 0; index < count; index++) {
				const other = int(index, copy.length - 1)
				;[copy[index], copy[other]] = [copy[other]!, copy[index]!]
			}
			return copy.slice(0, count)
		}
		const names = (min: number, max: number): string[] => shuffled(NAMES, int(min, max))
		const pickOne = <T>(list: readonly T[]): T => list[int(0, list.length - 1)]!
		const chance = (percent: number) => int(1, 100) <= percent
		const subset = <T>(list: readonly T[], max: number): T[] => shuffled(list, int(1, Math.min(max, list.length)))

		const fsm = (id: string): Facts => {
			const stateNames = chance(10) ? names(1, 1) : names(2, 5)
			const eventNames = names(1, 4)
			const states: Fsm['states'] = {}
			const used = new Set<string>()
			let hasFinal = false
			for (const [index, state] of stateNames.entries()) {
				if (index > 0 && chance(20)) {
					states[state] = { type: 'final' }
					hasFinal = true
					continue
				}
				const on: Record<string, string> = {}
				for (const event of eventNames) {
					if (chance(55)) {
						on[event] = pickOne(stateNames)
						used.add(event)
					}
				}
				states[state] = Object.keys(on).length > 0 ? { on } : chance(30) ? { on: {} } : {}
			}
			const events = eventNames.filter(event => used.has(event))
			const decl: Fsm = { kind: 'fsm', id, initial: stateNames[0]!, states }
			const signals = chance(40) ? names(1, 2) : []
			if (signals.length > 0) {
				decl.emits = Object.fromEntries(signals.map((signal) => {
					const filter: Record<string, string> = {}
					if (chance(50)) filter.source = pickOne(stateNames)
					if (events.length > 0 && chance(50)) filter.event = pickOne(events)
					if (chance(50) || Object.keys(filter).length === 0) filter.target = pickOne(stateNames)
					return [signal, filter]
				}))
			}
			const facts: Facts = { decl, states: stateNames, events, signals, observables: [], hasFinal }
			addObservablesAndAssertions(facts, new Map())
			return facts
		}

		/** predicate：`edge` 時可以用 transition 的 signal、unchanged。 */
		const predicate = (self: Facts, members: ReadonlyMap<string, Facts>, depth: number, edge: boolean, observableDeclaration: boolean): Record<string, unknown> => {
			const options = ['state', 'final', 'enabled', 'observable', ...(edge ? ['signal', 'unchanged'] : []), ...(depth < 2 ? ['all', 'any', 'not', 'implies'] : [])]
			for (let attempt = 0; attempt < 8; attempt++) {
				const kind = pickOne(options)
				const memberName = members.size > 0 && (observableDeclaration || chance(70)) ? pickOne([...members.keys()]) : undefined
				const selected = memberName === undefined ? self : members.get(memberName)!
				const withMember = (value: Record<string, unknown>) => memberName === undefined ? value : { ...value, member: memberName }
				switch (kind) {
					case 'state':
						if (selected.decl.kind === 'fsm') return withMember({ kind, is: pickOne(selected.states) })
						break
					case 'final':
						return withMember({ kind: selected.hasFinal && chance(60) ? 'final' : 'deadEnd' })
					case 'enabled':
						if (selected.events.length > 0) return withMember({ kind, event: pickOne(selected.events) })
						break
					case 'observable':
						if (memberName !== undefined && selected.observables.length > 0) return withMember({ kind, name: pickOne(selected.observables) })
						break
					case 'signal':
						if (self.signals.length > 0) return { kind, signal: pickOne(self.signals), ...(chance(30) ? { count: 1 } : {}) }
						break
					case 'unchanged':
						return withMember({ kind })
					case 'all':
					case 'any':
						return { kind, of: Array.from({ length: int(1, 2) }, () => predicate(self, members, depth + 1, edge, observableDeclaration)) }
					case 'not':
						return { kind, of: predicate(self, members, depth + 1, edge, observableDeclaration) }
					case 'implies':
						return { kind, if: predicate(self, members, depth + 1, edge, observableDeclaration), then: predicate(self, members, depth + 1, edge, observableDeclaration) }
				}
			}
			return { kind: 'deadEnd' }
		}

		const addObservablesAndAssertions = (facts: Facts, members: ReadonlyMap<string, Facts>) => {
			if (members.size > 0 && chance(50)) {
				facts.observables = names(1, 2)
				facts.decl.observables = Object.fromEntries(facts.observables.map(name => [name, predicate(facts, members, 1, false, true)]))
			}
			if (chance(60)) {
				facts.decl.assertions = Object.fromEntries(names(1, 3).map((name) => {
					const kind = pickOne(['invariant', 'transition', 'reachability', 'recoverability', 'response'] as const)
					const assertion: Record<string, unknown> = { kind }
					if (kind === 'transition' && facts.events.length > 0 && chance(60)) assertion.event = pickOne(facts.events)
					if (kind !== 'reachability' && chance(50)) assertion.when = predicate(facts, members, 1, false, false)
					assertion.assert = predicate(facts, members, 0, kind === 'transition', false)
					if (kind === 'response' || (kind === 'recoverability' && chance(50))) assertion.within = int(1, 4)
					return [name, assertion]
				}))
			}
		}

		/** `prefer`：最近建好的合成，讓巢狀可以一層疊一層。 */
		const composition = (id: string, available: ReadonlyMap<string, Facts>, prefer: string | undefined): Facts => {
			const memberNames = names(1, 4)
			const members = new Map(memberNames.map((name, index) => [name, available.get(index === 0 && prefer !== undefined && chance(80) ? prefer : pickOne([...available.keys()]))!]))
			const decl: Composition = { kind: 'composition', id, members: Object.fromEntries(memberNames.map(name => [name, members.get(name)!.decl.id])) }
			const withEvents = memberNames.filter(name => members.get(name)!.events.length > 0)
			const events: Record<string, { member: string; event: string }[]> = {}
			if (withEvents.length > 0) {
				// 公開事件的名稱先從小池子取（和其他範圍同名），不夠時用 `ev<n>`。
				const pool = names(0, NAMES.length)
				let extra = 0
				const nextName = () => pool.shift() ?? `ev${extra++}`
				// 大多數 member 的事件各有一個只送給它的公開事件，member 才會各自前進，可達狀態才會多。
				for (const member of withEvents) {
					for (const event of members.get(member)!.events) {
						if (chance(65)) events[nextName()] = [{ member, event }]
					}
				}
				for (let count = int(withEvents.length > 1 ? 1 : 0, 3); count > 0; count--) {
					const targets = subset(withEvents, 2)
					events[nextName()] = targets.map(member => ({ member, event: pickOne(members.get(member)!.events) }))
				}
				if (Object.keys(events).length === 0) events[nextName()] = [{ member: withEvents[0]!, event: members.get(withEvents[0]!)!.events[0]! }]
				decl.events = events
			}
			const withSignals = memberNames.filter(name => members.get(name)!.signals.length > 0)
			if (withSignals.length > 0 && withEvents.length > 0 && chance(50)) {
				decl.routes = Array.from({ length: int(1, 2) }, () => {
					const from = pickOne(withSignals)
					return {
						from: { member: from, signal: pickOne(members.get(from)!.signals) },
						to: subset(withEvents, 2).map(member => ({ member, event: pickOne(members.get(member)!.events), ...(chance(30) ? { optional: true } : {}) })),
					}
				})
			}
			const finals = memberNames.filter(name => members.get(name)!.hasFinal)
			if (finals.length > 0 && chance(60)) decl.finalMembers = subset(finals, finals.length).sort()
			const signals: string[] = []
			if (chance(40)) {
				const emits: Record<string, unknown> = {}
				for (const signal of names(1, 2)) {
					if (decl.finalMembers && chance(40)) emits[signal] = { final: true }
					else if (withSignals.length > 0) {
						const member = pickOne(withSignals)
						emits[signal] = { member, signal: pickOne(members.get(member)!.signals) }
					}
					else continue
					signals.push(signal)
				}
				if (signals.length > 0) decl.emits = emits
			}
			const facts: Facts = { decl, states: [], events: Object.keys(events), signals, observables: [], hasFinal: decl.finalMembers !== undefined }
			addObservablesAndAssertions(facts, members)
			return facts
		}

		const rootIsFsm = chance(15)
		let root: Facts
		const nested: string[] = []
		if (rootIsFsm) root = fsm(pickOne(NAMES))
		else {
			const machineNames = names(2, 7)
			const rootName = machineNames.pop()!
			const available = new Map<string, Facts>()
			const compositions = Math.min(machineNames.length - 1, int(0, 3))
			const fsmCount = machineNames.length - compositions
			for (const name of machineNames.slice(0, fsmCount)) available.set(name, fsm(name))
			for (const name of machineNames.slice(fsmCount)) {
				available.set(name, composition(name, new Map(available), nested.at(-1)))
				nested.push(name)
			}
			root = composition(rootName, available, nested.at(-1))
			;(root.decl as Composition).defs = Object.fromEntries([...available].map(([name, facts]) => [name, facts.decl]))
		}

		// 外殼。
		const input: Record<string, unknown> = { subject: { title: '隨機的 Lifecycle', summary: '性質測試產生的模型。' }, model: root.decl }
		const publicEvents = root.decl.kind === 'fsm' ? root.events : Object.keys(root.decl.events ?? {})
		const events: Record<string, unknown> = {}
		for (const event of publicEvents) {
			const entry: Record<string, unknown> = {}
			if (chance(60)) entry.title = `事件 ${event}`
			if (chance(60)) entry.initiator = pickOne(['user', 'service', 'environment'])
			if (chance(25)) entry.condition = true
			if (chance(15)) entry.interrupt = true
			if (Object.keys(entry).length > 0) events[event] = entry
		}
		if (Object.keys(events).length > 0) input.events = events
		// 每個 FSM 的每個狀態一份敘述和過渡步驟，寫到每一條用到它的 member 路徑（元素格式的狀態被 member 共用）；`partialStates`
		// 時共用的 FSM 只寫第一條路徑。
		const stateShell = new Map<string, Record<string, unknown>>()
		const written = new Set<string>()
		// partialStates 時有沒有真的漏寫（共用的 FSM 有寫了內容的條目、另一條路徑沒寫）。
		let dropped = false
		const states: Record<string, unknown> = {}
		const fsmPaths: { path: string; states: string[] }[] = []
		const defs = root.decl.kind === 'composition' ? (root.decl.defs ?? {}) : {}
		const walk = (decl: Decl, prefix: string | undefined) => {
			if (decl.kind === 'fsm') {
				fsmPaths.push({ path: prefix ?? '', states: Object.keys(decl.states) })
				for (const state of Object.keys(decl.states)) {
					const shellKey = `${decl.id}\0${state}`
					if (!stateShell.has(shellKey)) {
						const entry: Record<string, unknown> = {}
						if (chance(60)) entry.narrative = `狀態 ${state}`
						if (chance(25)) entry.transient = true
						stateShell.set(shellKey, entry)
					}
					const entry = stateShell.get(shellKey)!
					if (options.partialStates && written.has(shellKey)) {
						dropped ||= Object.keys(entry).length > 0
						continue
					}
					written.add(shellKey)
					if (Object.keys(entry).length > 0) states[prefix === undefined ? state : `${prefix}=${state}`] = entry
				}
				return
			}
			for (const [member, reference] of Object.entries(decl.members)) walk(defs[reference]!, prefix === undefined ? member : `${prefix}.${member}`)
		}
		walk(root.decl, undefined)
		if (Object.keys(states).length > 0) input.states = states
		if (fsmPaths.length > 0 && chance(50)) {
			const target = pickOne(fsmPaths)
			const merge: Record<string, string> = {}
			for (const fine of target.states) {
				const others = target.states.filter(state => state !== fine)
				if (others.length > 0 && chance(40)) merge[fine] = pickOne(others)
			}
			input.fold = { ...(root.decl.kind === 'composition' ? { member: target.path } : {}), merge }
		}

		// 巢狀 defs：只被一個巢狀合成用到的 FSM 搬進它自己的 `defs`（member 路徑不變，外殼照舊）。
		if (options.nestedDefs && root.decl.kind === 'composition') {
			const users = new Map<string, Set<string>>()
			const note = (owner: string, decl: Composition) => {
				for (const reference of Object.values(decl.members)) users.set(reference, (users.get(reference) ?? new Set()).add(owner))
			}
			note(root.decl.id, root.decl)
			for (const name of nested) note(name, defs[name] as Composition)
			for (const name of nested) {
				const owner = defs[name] as Composition
				for (const reference of new Set(Object.values(owner.members))) {
					if (defs[reference]?.kind !== 'fsm' || users.get(reference)?.size !== 1) continue
					owner.defs = { ...owner.defs, [reference]: defs[reference]! }
					delete defs[reference]
				}
			}
		}
		// 遮蔽：巢狀合成的 `defs` 宣告一個和根的 FSM 同名、但沒有人用的機器。
		if (options.shadow && nested.length > 0) {
			const owner = defs[nested[0]!] as Composition
			const shadowed = Object.keys(defs).find(name => defs[name]!.kind === 'fsm' && !Object.values(owner.members).includes(name))
			if (shadowed !== undefined) owner.defs = { ...owner.defs, [shadowed]: { kind: 'fsm', id: shadowed, initial: 'only', states: { only: {} } } }
		}

		// D277 的必要標示：key 是 `assertionKey`（`defs` 的名稱路徑加上 assertion 名稱），明寫 `true` 或 `false`。
		const marks: Record<string, unknown> = {}
		const markAll = (decl: Decl, prefix: string) => {
			for (const name of Object.keys(decl.assertions ?? {})) {
				if (chance(40)) marks[`${prefix}${name}`] = { necessary: true }
				else if (chance(30)) marks[`${prefix}${name}`] = { necessary: false }
			}
			if (decl.kind === 'composition') for (const [name, child] of Object.entries(decl.defs ?? {})) markAll(child, `${prefix}${name}/`)
		}
		markAll(root.decl, '')
		if (Object.keys(marks).length > 0) input.assertions = marks
		return { legacy: input as LegacyLifecycle, dropped }
	})
		.filter(({ legacy, dropped }) => stateProductBound(legacy.model) <= MAX_STATE_PRODUCT && (!options.partialStates || dropped))
		.map(({ legacy }) => legacy)
}

/**
 * 可達狀態數的上界（每條 FSM member 路徑的狀態數相乘）最多多少。三層巢狀、每層四個 member 時上界可以到幾萬，分析一份要幾百 MB，
 * 現有的 Lifecycle 檢查又依 digest 快取 64 份，跑幾千次會用光記憶體，所以濾掉上界太大的模型；剩下的偶爾會到 100 個以上的可達狀態。
 */
const MAX_STATE_PRODUCT = 3_000

function stateProductBound(model: Decl): number {
	const defs: Record<string, Decl> = model.kind === 'composition' ? (model.defs ?? {}) : {}
	let product = 1
	const walk = (decl: Decl | undefined, scopes: readonly Record<string, Decl>[]): void => {
		if (decl === undefined || product > MAX_STATE_PRODUCT) return
		if (decl.kind === 'fsm') {
			product *= Object.keys(decl.states).length
			return
		}
		const inner = [decl.defs ?? {}, ...scopes]
		for (const reference of Object.values(decl.members)) walk(inner.find(scope => Object.hasOwn(scope, reference))?.[reference], inner)
	}
	walk(model, [defs])
	return product
}

export const legacyLifecycleArbitrary: fc.Arbitrary<LegacyLifecycle> = legacyLifecycleArbitraryWith()
