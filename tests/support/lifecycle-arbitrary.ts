import fc from 'fast-check'

import type { LegacyLifecycleInput } from '../../src/platform/semantic/lifecycle-import'

/**
 * 隨機的舊格式 Lifecycle（Config 加上外殼），給匯入器和編譯器的性質測試（F-04a (3)、(4)、(5)）。產生的 Config 是「正規形」：
 * `defs` 都在根、`defs` 的 key 和宣告的 `id` 相同、沒有空的選填欄位、外殼的條目至少有一個欄位，這些是元素格式能逐字來回的範圍
 * （元素格式攤平機器、選填欄位空的時候不寫）。
 *
 * 涵蓋：根是 FSM 或合成；巢狀合成；同一台 FSM 被好幾個 member 使用（重用 def）；不同範圍的同名（名稱從同一個小池子取，所以
 * member、事件、狀態、機器常常同名）；signal（FSM 的 filter、合成的 forward 和 `final`）、routes、finalMembers；observable；五種
 * assertion 和各種 predicate（`member`、巢狀的 all/any/not/implies、transition 的 signal 和 unchanged）；外殼的發動者、條件事件、
 * 中斷、過渡步驟、敘述；fold（包括鏈和循環）；D277 的必要標示。產生的模型不一定通過 `defineLifecycle()`（例如 finalMembers 指向
 * 沒有 final 的機器），分析等價的性質也比較這種模型的診斷。
 */

const NAMES = ['a', 'b', 'c', 'go', 'idle', 'done', 'merge', 'sync', 'run', 'stop'] as const

type Fsm = { kind: 'fsm'; id: string; initial: string; states: Record<string, Record<string, unknown>>; emits?: Record<string, Record<string, string>>; observables?: Record<string, unknown>; assertions?: Record<string, unknown> }
type Composition = { kind: 'composition'; id: string; defs?: Record<string, Fsm | Composition>; members: Record<string, string>; events?: Record<string, { member: string; event: string }[]>; routes?: unknown[]; emits?: Record<string, unknown>; finalMembers?: string[]; observables?: Record<string, unknown>; assertions?: Record<string, unknown> }
type Decl = Fsm | Composition

/** 一台機器公開的名稱（給引用它的合成用）。 */
type Facts = { decl: Decl; states: string[]; events: string[]; signals: string[]; observables: string[]; hasFinal: boolean }

export const legacyLifecycleArbitrary: fc.Arbitrary<LegacyLifecycleInput & { model: Decl }> = fc.gen().map((g) => {
	const names = (min: number, max: number): string[] => g(fc.shuffledSubarray, [...NAMES], { minLength: min, maxLength: max })
	const pickOne = <T>(list: readonly T[]): T => list[g(fc.nat, { max: list.length - 1 })]!
	// 不用 fc.integer 的偏向（偏向小的值），讓機率照字面。
	const chance = (percent: number) => g(() => fc.noBias(fc.integer({ min: 1, max: 100 }))) <= percent

	const fsm = (id: string): Facts => {
		const stateNames = chance(10) ? names(1, 1) : names(2, 4)
		const eventNames = names(1, 4)
		const states: Fsm['states'] = {}
		const used = new Set<string>()
		let hasFinal = false
		for (const [index, state] of stateNames.entries()) {
			if (index > 0 && chance(25)) {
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
					return { kind, of: Array.from({ length: g(fc.integer, { min: 1, max: 2 }) }, () => predicate(self, members, depth + 1, edge, observableDeclaration)) }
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
				if (kind === 'response' || (kind === 'recoverability' && chance(50))) assertion.within = g(fc.integer, { min: 1, max: 4 })
				return [name, assertion]
			}))
		}
	}

	const composition = (id: string, available: ReadonlyMap<string, Facts>): Facts => {
		const memberNames = names(1, 3)
		const members = new Map(memberNames.map(name => [name, available.get(pickOne([...available.keys()]))!]))
		const decl: Composition = { kind: 'composition', id, members: Object.fromEntries(memberNames.map(name => [name, members.get(name)!.decl.id])) }
		const withEvents = memberNames.filter(name => members.get(name)!.events.length > 0)
		const events: Record<string, { member: string; event: string }[]> = {}
		if (withEvents.length > 0) {
			for (const event of names(2, 5)) {
				const targets = g(fc.shuffledSubarray, withEvents, { minLength: 1, maxLength: chance(70) ? 1 : Math.min(2, withEvents.length) })
				events[event] = targets.map(member => ({ member, event: pickOne(members.get(member)!.events) }))
			}
			decl.events = events
		}
		const withSignals = memberNames.filter(name => members.get(name)!.signals.length > 0)
		if (withSignals.length > 0 && withEvents.length > 0 && chance(50)) {
			const from = pickOne(withSignals)
			decl.routes = [{ from: { member: from, signal: pickOne(members.get(from)!.signals) }, to: [{ member: pickOne(withEvents), event: '', ...(chance(30) ? { optional: true } : {}) }].map(item => ({ ...item, event: pickOne(members.get(item.member)!.events) })) }]
		}
		const finals = memberNames.filter(name => members.get(name)!.hasFinal)
		if (finals.length > 0 && chance(60)) decl.finalMembers = g(fc.shuffledSubarray, finals, { minLength: 1 })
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

	const rootIsFsm = chance(20)
	let root: Facts
	if (rootIsFsm) root = fsm(pickOne(NAMES))
	else {
		const machineNames = names(2, 5)
		const rootName = machineNames.pop()!
		const available = new Map<string, Facts>()
		const fsmCount = Math.max(1, machineNames.length - (chance(40) ? 1 : 0))
		for (const name of machineNames.slice(0, fsmCount)) available.set(name, fsm(name))
		for (const name of machineNames.slice(fsmCount)) available.set(name, composition(name, new Map(available)))
		root = composition(rootName, available)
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
	// 每個 FSM 的每個狀態一份敘述和過渡步驟，寫到每一條用到它的 member 路徑（元素格式的狀態被 member 共用）。
	const stateShell = new Map<string, Record<string, unknown>>()
	const states: Record<string, unknown> = {}
	const fsmPaths: { path: string; facts: Facts }[] = []
	const defs = root.decl.kind === 'composition' ? (root.decl.defs ?? {}) : {}
	const factsOf = (name: string): Decl => defs[name]!
	const walk = (decl: Decl, prefix: string | undefined) => {
		if (decl.kind === 'fsm') {
			fsmPaths.push({ path: prefix ?? '', facts: { decl, states: Object.keys(decl.states), events: [], signals: [], observables: [], hasFinal: false } })
			for (const state of Object.keys(decl.states)) {
				const shellKey = `${decl.id}\0${state}`
				if (!stateShell.has(shellKey)) {
					const entry: Record<string, unknown> = {}
					if (chance(60)) entry.narrative = `狀態 ${state}`
					if (chance(25)) entry.transient = true
					stateShell.set(shellKey, entry)
				}
				const entry = stateShell.get(shellKey)!
				if (Object.keys(entry).length > 0) states[prefix === undefined ? state : `${prefix}=${state}`] = entry
			}
			return
		}
		for (const [member, reference] of Object.entries(decl.members)) walk(factsOf(reference), prefix === undefined ? member : `${prefix}.${member}`)
	}
	walk(root.decl, undefined)
	if (Object.keys(states).length > 0) input.states = states
	if (fsmPaths.length > 0 && chance(50)) {
		const target = pickOne(fsmPaths)
		const merge: Record<string, string> = {}
		for (const fine of target.facts.states) {
			const others = target.facts.states.filter(state => state !== fine)
			if (others.length > 0 && chance(40)) merge[fine] = pickOne(others)
		}
		input.fold = { ...(root.decl.kind === 'composition' ? { member: target.path } : {}), merge }
	}
	const assertionKeys = [
		...Object.keys(root.decl.assertions ?? {}),
		...Object.entries(defs).flatMap(([name, decl]) => Object.keys(decl.assertions ?? {}).map(assertion => `${name}/${assertion}`)),
	]
	const necessary = assertionKeys.filter(() => chance(40))
	if (necessary.length > 0) input.assertions = Object.fromEntries(necessary.map(key => [key, { necessary: true }]))
	return input as LegacyLifecycleInput & { model: Decl }
})
