import { getLifecycleEnabledEventTable } from 'bedrock/lifecycle'

import { canonicalJsonStringify } from '../../domain/canonical-json'
import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isRecord, type Diagnostic } from '../../domain/validation'
import { anchorsOf, isOperationAnchor } from './anchors'
import { activeLifecycleLimits } from './check-limits'
import type { ExpressionWorld, WorldOperation } from './expression-world'
import { snapshotStateKeys } from './lifecycle'
import { defineLifecycleModel } from './lifecycle-check'
import { lifecycleElementIdOfName } from './lifecycle-elements'
import type { LifecycleModel, LifecycleStateRef } from './lifecycle-model'
import { outcomeEventsRepaired, type StoredOutcome, type StoredOutcomeEvent } from './operation'
import { cellHas, classesOf, isNumeric } from './cell-classes'
import { answerHas, isStatefulKind, operationOutcomeRegions, unansweredSource, type ComposedSource, type Unanswered } from './operation-composition'
import type { StoredBox, StoredRegion } from './decision-table-compile'
import type { StoredCell, StoredInput, ValueType } from './decision-table'
import type { LifecycleDomainResolver } from './decision-table-check'
import { nounsReadBy } from './examples-check'
import { readsStateOf, type StatefulSource } from './state-values'

/**
 * 操作和 Lifecycle 的接合（建模擴充第 6 步；11 §7.4〔共識：D463 (3)(4)、D493〕）：
 *
 * - **可達的快照和可用的事件**（{@link lifecycleReach}）：模型的可用事件表（`bedrock/lifecycle` 的 `getLifecycleEnabledEventTable`，D421 的上限），每個可達的快照
 *   記它的狀態和每個公開事件走到哪個快照。這裡的「可用」照模型，不套 guard 抽象（D463 (3) 的「事件在可達的快照不可用」講的是 Lifecycle 的順序；guard 的區域是操作
 *   的條件選不選這個結果，D463 (4)）。
 * - **由操作觸發的事件**（{@link lifecycleTriggers}）：沒有軟刪除的操作的結果的 `events` 指到的事件。一個事件要嘛由操作觸發，要嘛是環境事件（D463 (4)）。
 * - **事件不可用時換結果**（{@link resolveUnavailable}，D463 (3)、D493 (2)）：結果的事件有任何一個不可用，整個結果換成不可用的事件的 `whenUnavailable` 裡在
 *   `outcomes` 順序最前面的，原本的事件全部不發生；換成的結果的事件也不可用時照同一條規則再換，遇到循環求不出。可不可用定不下來（候選的快照有的可用、有的不可用）時，
 *   只有不影響換成哪個結果時才算得出，否則求不出（D455 (1)「求不出值」）：{@link resolveFromCandidates} 把候選的快照照事件停下的位置分開，每一份各自換，
 *   全部換成同一個結果才算得出。
 * - **同一份 Lifecycle 的好幾個事件依序判斷**（{@link sequenceAvailability}，D494）：一個結果對同一份 Lifecycle 觸發的事件照 `events` 的順序走，第一個在操作之前的
 *   快照判斷，後面的在前一個走完的快照判斷；不同的 Lifecycle 各自從操作之前的快照判斷。走到不可用的事件就停：同一份 Lifecycle 後面的事件沒有快照可以判斷，不算進
 *   「好幾個不可用」（D494、D493 (2) 之後的推得）。
 * - **事件在可達的快照不可用又沒有 `whenUnavailable`**（{@link operationAvailabilityFindings}，D463 (3)）：未完成，報在操作的那個事件上。同樣依序判斷（D494）：
 *   從每個可達的快照照 `events` 的順序走，走到這個事件時不可用才報。同一個結果 `creates` 這份 Lifecycle 時從初始狀態開始走（D493 (3)），不看其他可達的快照。
 * - **要建立的主體已經有了**（`whenExists`，17 §1.4 第 3 點、D557 (4)）：在事件不可用換完之後才看。一次呼叫看不出那一個是不是已經有了，兩種都可能，所以 {@link resolveUnavailable} 不換；
 *   哪些結果可能因此變成別的由 {@link creatorsOf}、{@link leadsTo} 說。推出的 guard 不用看：換成的結果不觸發事件，區域只會少，不會多。
 */

/** 可達的一個快照：狀態 key（編譯名稱）、葉子狀態，以及每個可用的公開事件（元素 ID）走到的快照（列的位置）。 */
export type ReachRow = Readonly<{ keys: readonly string[]; states: readonly LifecycleStateRef[]; next: ReadonlyMap<string, number> }>

/** 一份 Lifecycle 的可達快照：第 0 列是初始狀態。`incomplete` 是超過 D421 的檢查預算，`invalid` 是模型編不過（另有診斷）。 */
export type LifecycleReach = Readonly<{ status: 'complete'; rows: readonly ReachRow[] }> | Readonly<{ status: 'incomplete' }> | Readonly<{ status: 'invalid' }>

const reaches = new WeakMap<LifecycleModel, Map<number, LifecycleReach>>()

/** 一份 Lifecycle 模型的可達快照（依模型和目前的上限快取）。 */
export function lifecycleReach(model: LifecycleModel): LifecycleReach {
	const limits = activeLifecycleLimits()
	let byLimit = reaches.get(model)
	if (!byLimit) reaches.set(model, byLimit = new Map())
	const known = byLimit.get(limits.maxWork)
	if (known) return known
	let found: LifecycleReach
	const definition = defineLifecycleModel(model.compiled.config)
	if (!definition.valid) found = { status: 'invalid' }
	else {
		const table = getLifecycleEnabledEventTable(definition, { analysis: limits })
		if (table.status !== 'complete') found = { status: 'incomplete' }
		else {
			const fsm = (definition.data as Readonly<{ kind?: unknown }>).kind === 'fsm'
			const index = new Map<string, number>()
			table.rows.forEach((row, at) => index.set(canonicalJsonStringify(row.snapshot), at))
			found = {
				status: 'complete',
				rows: table.rows.map((row) => {
					const keys = snapshotStateKeys(row.snapshot, fsm)
					const next = new Map<string, number>()
					for (const transition of row.transitions) {
						const event = lifecycleElementIdOfName(transition.event)
						const target = index.get(canonicalJsonStringify(transition.target))
						if (event !== undefined && target !== undefined && !next.has(event)) next.set(event, target)
					}
					return { keys, states: keys.flatMap(key => model.leafOfCompiledKey(key) ?? []), next }
				}),
			}
		}
	}
	byLimit.set(limits.maxWork, found)
	return found
}

/** 狀態欄給的一個 member 的狀態。 */
export type GivenState = Readonly<{ member?: readonly string[]; state: string }>

const sameMember = (left: readonly string[] | undefined, right: readonly string[] | undefined) => (left ?? []).length === (right ?? []).length && (left ?? []).every((item, at) => item === right![at])

/**
 * 例子列在操作之前、在一份 Lifecycle 上可能的快照（D493 之後的推得，11 §7.4）：狀態欄給的狀態都在裡面的可達快照；`exact` 時（`eventPath` 走完的快照的全部葉子狀態）
 * 葉子狀態要剛好相同。
 */
export function candidateRows(reach: Extract<LifecycleReach, { status: 'complete' }>, given: Readonly<{ states: readonly GivenState[]; exact?: boolean }>): readonly number[] {
	const states = given.states
	return reach.rows.flatMap((row, at) => (given.exact !== true || row.states.length === states.length) && states.every(item => row.states.some(state => state.state === item.state && sameMember(state.member, item.member))) ? [at] : [])
}

/** 一個事件可不可用：`notReached` 是同一份 Lifecycle 前面的事件已經不可用，這個事件沒有快照可以判斷（D494）。 */
export type EventAvailability = Readonly<{ status: 'available' | 'unavailable' | 'notReached' } | { status: 'unknown'; reason: string; incomplete?: true }>

/** 從一個快照照順序走這些事件：第一個不可用的事件的位置（全部可用時是事件的個數）。 */
export function firstUnavailable(reach: Extract<LifecycleReach, { status: 'complete' }>, start: number, events: readonly string[]): number {
	let at = start
	for (const [position, event] of events.entries()) {
		const next = reach.rows[at]!.next.get(event)
		if (next === undefined) return position
		at = next
	}
	return events.length
}

/**
 * 一個結果對同一份 Lifecycle 觸發的事件（照 `events` 的順序）在這些候選快照上依序判斷（D494）：每個候選快照各自從頭走，事件在每個候選都走得到而且可用是可用、
 * 在每個候選都剛好走到它不可用是不可用、每個候選都在它前面就停下是 `notReached`，其他是定不下來（沒有候選的快照也算定不下來）。
 */
export function sequenceAvailability(reach: Extract<LifecycleReach, { status: 'complete' }>, rows: readonly number[], events: readonly string[], describe: () => string): readonly EventAvailability[] {
	if (rows.length === 0) return events.map(() => ({ status: 'unknown', reason: `no reachable state of the Lifecycle matches ${describe()}` }))
	const stops = rows.map(start => firstUnavailable(reach, start, events))
	return events.map((_, position) => {
		if (stops.every(stop => stop > position)) return { status: 'available' }
		if (stops.every(stop => stop === position)) return { status: 'unavailable' }
		if (stops.every(stop => stop < position)) return { status: 'notReached' }
		return { status: 'unknown', reason: position === 0 ? `the event is available in some of the states ${describe()} allows and not in others` : `after the events before it, the event is available in some of the states ${describe()} allows and not in others` }
	})
}

/** 照順序觸發這些事件之後的快照（每個事件在每個快照都要可用；不可用的快照略過）。 */
export function fireEvents(reach: Extract<LifecycleReach, { status: 'complete' }>, rows: readonly number[], events: readonly string[]): readonly number[] {
	let current = [...new Set(rows)]
	for (const event of events) current = [...new Set(current.flatMap(at => reach.rows[at]!.next.get(event) ?? []))]
	return current
}

/** 一組快照上一個 member 的狀態：每個快照都一樣時是那個狀態，否則定不下來。 */
export function stateAt(reach: Extract<LifecycleReach, { status: 'complete' }>, rows: readonly number[], member: readonly string[] | undefined): string | undefined {
	let found: string | undefined
	for (const at of rows) {
		const state = reach.rows[at]!.states.find(item => sameMember(item.member, member))?.state
		if (state === undefined || (found !== undefined && found !== state)) return undefined
		found = state
	}
	return found
}

/** 觸發一個事件的（操作、結果）。 */
export type OutcomeTrigger = Readonly<{ operation: string; outcome: string }>

const triggerIndexes = new WeakMap<ExpressionWorld, ReadonlyMap<string, ReadonlyMap<string, readonly OutcomeTrigger[]>>>()

/** 一份 Lifecycle 的每個事件由哪些（操作、結果）觸發（沒有軟刪除的操作；每份世界建一次）。沒有的事件不在裡面，是環境事件（D463 (4)）。 */
export function lifecycleTriggers(world: ExpressionWorld, lifecycleId: string): ReadonlyMap<string, readonly OutcomeTrigger[]> {
	let index = triggerIndexes.get(world)
	if (!index) {
		const built = new Map<string, Map<string, OutcomeTrigger[]>>()
		for (const operation of world.operations()) {
			if (operation.deleted) continue
			for (const outcome of operation.outcomes) {
				for (const event of outcome.events ?? []) {
					let byEvent = built.get(event.lifecycleId)
					if (!byEvent) built.set(event.lifecycleId, byEvent = new Map())
					const list = byEvent.get(event.event) ?? []
					if (!list.some(item => item.operation === operation.id && item.outcome === outcome.id)) byEvent.set(event.event, [...list, { operation: operation.id, outcome: outcome.id }])
				}
			}
		}
		triggerIndexes.set(world, index = built)
	}
	return index.get(lifecycleId) ?? new Map()
}

type ConditionRule = Readonly<{ rule: string; kind: 'condition' | 'permission' }>

const conditionRuleIndexes = new WeakMap<ExpressionWorld, ReadonlyMap<string, readonly ConditionRule[]>>()

/** 用 `condition` 或 `permission` 錨在這個操作上、實際上沒有刪除的 Rule（依 `world.rules()` 的順序；一條 Rule 的每種錨點一筆；每份世界建一次索引）。 */
export function operationConditionRules(world: ExpressionWorld, operationId: string): readonly ConditionRule[] {
	let index = conditionRuleIndexes.get(world)
	if (!index) {
		const built = new Map<string, ConditionRule[]>()
		for (const rule of world.rules()) {
			if (world.ruleDeleted(rule.id)) continue
			const seen = new Set<string>()
			for (const anchor of anchorsOf(rule.data)) {
				if (!isOperationAnchor(anchor) || (anchor.kind !== 'condition' && anchor.kind !== 'permission')) continue
				const key = `${anchor.operationId}\u0000${anchor.kind}`
				if (seen.has(key)) continue
				seen.add(key)
				built.set(anchor.operationId, [...built.get(anchor.operationId) ?? [], { rule: rule.id, kind: anchor.kind }])
			}
		}
		conditionRuleIndexes.set(world, index = built)
	}
	return index.get(operationId) ?? []
}

/** 這個操作有沒有沒刪除的 Rule 用 `condition` 或 `permission` 錨在它上面（D463 (4)：它們算被觸發的條件事件的 condition Rule）。 */
export function operationHasConditionRules(world: ExpressionWorld, operationId: string): boolean {
	return operationConditionRules(world, operationId).length > 0
}

/**
 * 換結果的結果：算得出的結果（`replaced` 是經過的結果），或求不出的原因（`incomplete` 是 Lifecycle 超過檢查預算）。求不出時 `among` 是仍然可能選到的結果：
 * 循環上的結果；缺 `whenUnavailable`（或指到不存在的結果）的那個結果；可不可用定不下來時，那個結果（沒有確定不可用的事件，或定不下來的事件沒有 `whenUnavailable` 時）和它可能換成的結果（遞移）。
 * 在那之前已經確定換掉的結果不在裡面（D493 (2)）。
 */
export type ResolvedOutcome = Readonly<{ id: string; replaced: readonly string[] }> | Readonly<{ reason: string; among: readonly string[]; incomplete?: true }>

/** 從這些結果照 `whenUnavailable` 走得到的結果（含起點；不存在的結果不算）。 */
export function replacementsFrom(operation: WorldOperation, starts: Iterable<string>): ReadonlySet<string> {
	const byId = new Map(operation.outcomes.map(outcome => [outcome.id, outcome]))
	const found = new Set<string>()
	const queue = [...starts]
	while (queue.length > 0) {
		const id = queue.pop()!
		const outcome = byId.get(id)
		if (!outcome || found.has(id)) continue
		found.add(id)
		for (const event of outcome.events ?? []) if (event.whenUnavailable !== undefined) queue.push(event.whenUnavailable)
	}
	return found
}

/** 換掉之後會因為要建立的主體已經有了、再換成這個結果的結果（寫了 `whenExists` 指到它，17 §1.4 第 3 點）。 */
export function creatorsOf(operation: WorldOperation, outcome: string): readonly string[] {
	return operation.outcomes.filter(item => item.whenExists === outcome && item.id !== outcome).map(item => item.id)
}

/**
 * 從 `start` 出發可不可能最後是 `target`：照 `whenUnavailable` 走得到它，或走得到一個 `whenExists` 指到它的結果。主體已經有了只換一次（17 §1.4 第 3 點），所以 `whenExists` 不接著往下走。
 */
export function leadsTo(operation: WorldOperation, start: string, target: string): boolean {
	const reached = replacementsFrom(operation, [start])
	return reached.has(target) || creatorsOf(operation, target).some(id => reached.has(id))
}

/**
 * 事件不可用時換結果（D463 (3)、D493 (2)，見檔頭）。`availability` 回答一個結果的每個事件（和 `events` 同一個順序）可不可用：同一份 Lifecycle 的事件依序判斷
 * （{@link sequenceAvailability}，D494），同一個結果 `creates` 那份 Lifecycle 時從初始狀態開始，由呼叫端決定。
 */
export function resolveUnavailable(operation: WorldOperation, start: string, availability: (outcome: StoredOutcome) => readonly EventAvailability[], eventName: (event: StoredOutcomeEvent) => string): ResolvedOutcome {
	const order = new Map(operation.outcomes.map((outcome, at) => [outcome.id, at]))
	const keyOf = (id: string) => operation.outcomes.find(outcome => outcome.id === id)?.key ?? id
	const visited: string[] = []
	let current = start
	for (;;) {
		if (visited.includes(current)) return { reason: `the outcomes ${[...visited, current].map(keyOf).join(' → ')} replace each other because their triggered events are unavailable, a cycle (D493)`, among: visited.slice(visited.indexOf(current)) }
		visited.push(current)
		const outcome = operation.outcomes.find(item => item.id === current)
		if (!outcome) return { reason: `the outcome ${current} is not an outcome of the operation`, among: visited.slice(-2, -1) }
		const unavailable: StoredOutcomeEvent[] = []
		const unknown: { event: StoredOutcomeEvent; reason: string; incomplete?: true }[] = []
		const statuses = availability(outcome)
		for (const [position, event] of (outcome.events ?? []).entries()) {
			const found = statuses[position]!
			if (found.status === 'unavailable') unavailable.push(event)
			else if (found.status === 'unknown') unknown.push({ event, reason: found.reason, ...(found.incomplete ? { incomplete: true as const } : {}) })
		}
		const rank = (event: StoredOutcomeEvent) => event.whenUnavailable === undefined ? -1 : order.get(event.whenUnavailable) ?? -1
		const missing = unavailable.find(event => event.whenUnavailable === undefined)
		if (missing) return { reason: `the outcome ${outcome.key} triggers ${eventName(missing)}, which is unavailable in the state before the operation, and the event has no whenUnavailable (D463)`, among: [current] }
		if (unavailable.length === 0 && unknown.length === 0) return { id: current, replaced: visited.slice(0, -1) }
		// 可不可用定不下來的事件：只有確定不可用的事件換成的結果排在它們可能換成的結果前面（或它們都可用也一樣）時才算得出。
		const best = unavailable.length === 0 ? undefined : unavailable.reduce((left, right) => rank(right) < rank(left) ? right : left)
		const blocking = unknown.filter(item => best === undefined || item.event.whenUnavailable === undefined || rank(item.event) < rank(best))
		if (blocking.length > 0) {
			const next = [...(best === undefined ? [] : [best]), ...blocking.map(item => item.event)].flatMap(event => event.whenUnavailable ?? [])
			const among = [...new Set([...(best === undefined || blocking.some(item => item.event.whenUnavailable === undefined) ? [current] : []), ...replacementsFrom(operation, next)])]
			return { reason: `whether ${blocking.map(item => `${eventName(item.event)} is available cannot be decided (${item.reason})`).join('; ')}`, among, ...(blocking.every(item => item.incomplete) ? { incomplete: true as const } : {}) }
		}
		current = best!.whenUnavailable!
	}
}

/**
 * 操作之前一份 Lifecycle 可能的快照（`given` 是依據，`describe` 寫出一部分候選快照的狀態，都是訊息用），或定不下來的原因（`incomplete` 是超過檢查預算）。
 */
export type BeforeCandidates = Readonly<{ reach: Extract<LifecycleReach, { status: 'complete' }>; rows: readonly number[]; given: string; describe: (rows: readonly number[]) => string }> | Readonly<{ reason: string; incomplete?: true }>

/**
 * 從操作之前的候選快照換結果（D493 (2)、D494）：`before` 給一份 Lifecycle 的候選快照（`created` 是同一個結果 `creates` 它）。先把所有候選一起判斷；
 * 有事件在一部分候選可用、一部分不可用而求不出時，把那份 Lifecycle 的候選照這個結果的事件停下的位置分成幾份，每一份各自再換（每個候選快照各自算出換成的結果），
 * 全部換成同一個結果時算得出（`replaced` 是各份經過的結果合起來），換成不同的結果時求不出。一份換成和前面不同的結果、或一份求不出時就停，不再算後面的；
 * 一份求不出時（例如遇到循環）訊息寫出是哪些候選狀態。
 */
export function resolveFromCandidates(operation: WorldOperation, start: string, before: (lifecycleId: string, created: boolean) => BeforeCandidates, eventName: (event: StoredOutcomeEvent) => string): ResolvedOutcome {
	const keyOf = (id: string) => operation.outcomes.find(outcome => outcome.id === id)?.key ?? id
	/** `disagree`：候選換成不同的結果。這個原因對整組候選都成立，往上不加「哪些候選狀態」。 */
	type Solved = ResolvedOutcome | Readonly<{ reason: string; among: readonly string[]; disagree: true }>
	const solve = (restricted: ReadonlyMap<string, readonly number[]>): Solved => {
		let split: Readonly<{ key: string; reach: Extract<LifecycleReach, { status: 'complete' }>; rows: readonly number[]; events: readonly string[]; given: string; describe: (rows: readonly number[]) => string; mixed: StoredOutcomeEvent }> | undefined
		const availability = (outcome: StoredOutcome): readonly EventAvailability[] => {
			const events = outcome.events ?? []
			const statuses: EventAvailability[] = events.map(() => ({ status: 'available' }))
			// 照 ID 的順序看，不照 `events` 的順序：不同 Lifecycle 之間換順序（D516）時，先分哪一份、求不出的種類都不變。
			for (const lifecycleId of [...new Set(events.map(event => event.lifecycleId))].sort()) {
				const positions = events.flatMap((event, at) => event.lifecycleId === lifecycleId ? [at] : [])
				const created = outcome.creates === lifecycleId
				const found = before(lifecycleId, created)
				let results: readonly EventAvailability[]
				if ('reason' in found) results = positions.map(() => ({ status: 'unknown', reason: found.reason, ...(found.incomplete ? { incomplete: true as const } : {}) }))
				else {
					const key = `${lifecycleId}\u0000${created}`
					const rows = restricted.get(key) ?? found.rows
					const names = positions.map(at => events[at]!.event)
					results = sequenceAvailability(found.reach, rows, names, () => found.given)
					const mixed = results.findIndex(item => item.status === 'unknown')
					if (split === undefined && rows.length > 1 && mixed >= 0) split = { key, reach: found.reach, rows, events: names, given: found.given, describe: found.describe, mixed: events[positions[mixed]!]! }
				}
				positions.forEach((at, step) => statuses[at] = results[step]!)
			}
			return statuses
		}
		const resolved = resolveUnavailable(operation, start, availability, eventName)
		if ('id' in resolved || !split) return resolved
		const { key, reach, rows, events, given, describe, mixed } = split
		const parts = new Map<number, number[]>()
		for (const row of rows) {
			const stop = firstUnavailable(reach, row, events)
			parts.set(stop, [...parts.get(stop) ?? [], row])
		}
		let found: string | undefined
		const replaced = new Set<string>()
		for (const part of parts.values()) {
			const result = solve(new Map([...restricted, [key, part]]))
			if (!('id' in result)) return 'disagree' in result ? result : { ...result, reason: `from ${describe(part)}, some of the states ${given} allows: ${result.reason}` }
			if (found !== undefined && result.id !== found) return { reason: `${eventName(mixed)} is available in some of the states ${given} allows and not in others, and the outcome then is ${keyOf(found)} or ${keyOf(result.id)} (D493 (2), D494)`, among: [found, result.id], disagree: true }
			found = result.id
			for (const id of result.replaced) replaced.add(id)
		}
		return { id: found!, replaced: [...replaced] }
	}
	const solved = solve(new Map())
	return 'disagree' in solved ? { reason: solved.reason, among: solved.among } : solved
}

export type AvailabilityFinding = Diagnostic & Readonly<{ level: 'advisory'; kind: DiagnosticKind; target?: string }>

/**
 * 事件在可達的快照不可用又沒有 `whenUnavailable`（D463 (3)：未完成），位置是那個事件 `/outcomes/<i>/events/<j>`。同一個結果對同一份 Lifecycle 的事件依序判斷（D494）：
 * 從每個可達的快照（同一個結果 `creates` 這份 Lifecycle 時只從初始狀態，D493 (3)）照 `events` 的順序走，走到這個事件時不可用才報；前面的事件已經不可用時停下，
 * 後面的不判斷。Lifecycle 不存在、已軟刪除、內容不合法時不看（結構的檢查另外報，例如 `operation.event_lifecycle_missing`）；事件不是公開事件時，從它開始的事件
 * 不看。可用事件表超過檢查預算時是檢查沒有完成（`operation.event_check_incomplete`）。操作已軟刪除時不檢查。
 */
export function operationAvailabilityFindings(world: ExpressionWorld, operationId: string): readonly AvailabilityFinding[] {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted) return []
	const findings: Readonly<{ order: readonly [number, number]; finding: AvailabilityFinding }>[] = []
	const list = Array.isArray(operation.data.outcomes) ? operation.data.outcomes : []
	for (const [index, raw] of list.entries()) {
		if (!isRecord(raw) || !Array.isArray(raw.events)) continue
		const outcome = operation.outcomes.find(item => item.id === raw.id)
		if (!outcome) continue
		// 同一份 Lifecycle 的事件照順序分組（D494）。
		const groups = new Map<string, { position: number; event: string; handled: boolean }[]>()
		for (const [position, event] of raw.events.entries()) {
			if (!isRecord(event) || typeof event.lifecycleId !== 'string' || typeof event.event !== 'string') continue
			groups.set(event.lifecycleId, [...groups.get(event.lifecycleId) ?? [], { position, event: event.event, handled: Object.hasOwn(event, 'whenUnavailable') }])
		}
		for (const [lifecycleId, all] of groups) {
			const lifecycle = world.lifecycle(lifecycleId)
			const model = lifecycle?.model
			if (!lifecycle || lifecycle.deleted || !model) continue
			const stop = all.findIndex(item => !model.publicEvents.has(item.event))
			const events = stop < 0 ? all : all.slice(0, stop)
			if (events.length === 0 || events.every(item => item.handled)) continue
			const path = (item: { position: number }) => `/outcomes/${index}/events/${item.position}`
			const shown = (event: string) => model.eventKey(event) ?? event
			const reach = lifecycleReach(model)
			if (reach.status === 'invalid') continue
			if (reach.status === 'incomplete') {
				for (const item of events) if (!item.handled) findings.push({ order: [index, item.position], finding: { level: 'advisory', kind: 'checkIncomplete', code: 'operation.event_check_incomplete', path: path(item), target: lifecycleId, message: `Whether ${shown(item.event)} is available in every reachable state of the Lifecycle ${lifecycleId} was not checked: listing its reachable states went over the check budget (11 §7.4, D421, D463).` } })
				continue
			}
			const created = outcome.creates === lifecycleId
			// 每個事件第一個不可用的地方：走到它時的快照。
			const blocked = new Map<number, number>()
			for (const start of created ? [0] : reach.rows.map((_, at) => at)) {
				let at = start
				for (const [step, item] of events.entries()) {
					const next = reach.rows[at]!.next.get(item.event)
					if (next === undefined) {
						if (!blocked.has(step)) blocked.set(step, at)
						break
					}
					at = next
				}
			}
			for (const [step, item] of events.entries()) {
				const at = blocked.get(step)
				if (at === undefined || item.handled) continue
				const where = reach.rows[at]!.keys.map(key => model.displayCompiledState(key)).join(', ')
				const after = step === 0 ? '' : ` after ${events.slice(0, step).map(entry => shown(entry.event)).join(', ')} (events of one Lifecycle are taken in order, D494)`
				findings.push({ order: [index, item.position], finding: { level: 'advisory', kind: 'unfinished', code: 'operation.event_unavailable_unhandled', path: path(item), target: lifecycleId, message: created
					? `The outcome ${outcome.key} creates a subject of the Lifecycle ${lifecycleId} and triggers ${shown(item.event)}, which is not available in the state ${where} it reaches from its initial state${after}, and the event has no whenUnavailable; give it whenUnavailable (a failure outcome of this operation), or trigger events the initial state allows (11 §7.4, D463, D493).`
					: `The outcome ${outcome.key} triggers ${shown(item.event)}, which is not available in the reachable state ${where} of the Lifecycle ${lifecycleId}${after}, and the event has no whenUnavailable; give it whenUnavailable (the failure outcome the operation returns then), or change the Lifecycle (11 §7.4, D463).` } })
			}
		}
	}
	return findings.sort((left, right) => left.order[0] - right.order[0] || left.order[1] - right.order[1]).map(item => item.finding)
}

/** 推出的 guard 的一個變數（和 guard 抽象的變數同一種 key：`<kind>\u0000<target>`，另一份 Lifecycle 的狀態再加 `\u0000<member>`）。 */
export type DerivedVariable = Readonly<{ key: string; display: string; type: ValueType; label: (value: StoredInput) => string; unanswered?: Unanswered }>

/**
 * 一個操作讓事件可能發生的區域（`operation` 是操作的 key），觸發這個事件的每個結果合在一起：會不會發生要合起來看（D568）。`boxes` 裡的值選得到其中一個結果；`doubtful` 是求不出來、不能說不會選到的，
 * `why` 是原因（表有缺口）。`tables` 是決定結果的表裡，有欄可能求不出值、又會影響是不是這個結果的（D565）：`failing` 有一欄求不出時整張表沒有答案。
 * `answer` 是方塊裡說那張表有沒有答案的 key（`0` 是有，`others` 是沒有答案時的每一種可能，見 `operation-composition.ts`），它不是變數，由 {@link answersAllow} 看。
 * `open` 是投影掉的欄（讀到參數）可能求不出：有的呼叫會讓表沒有答案；`never` 是每次呼叫都沒有答案的原因。讀參數的條件怎麼呼叫都求不出值時也寫成一筆，`others` 是它能分出差別的每一種值。
 * `classes` 是一欄能分出差別的值，不知道它的型別時沒有。
 */
export type DerivedTable = Readonly<{ table: string; answer: string; others: readonly string[]; failing: ReadonlySet<string>; open: boolean; never?: string }>
export type DerivedPart = Readonly<{ operation: string; boxes: StoredRegion; doubtful: readonly Readonly<{ why: string; boxes: StoredRegion }>[]; tables: readonly DerivedTable[]; classes: (key: string) => Readonly<{ values: readonly StoredInput[]; numeric: boolean }> | undefined }>

/** 可能選得到這個結果的方塊：確定的和求不出來的。 */
export const regionOf = ({ boxes, doubtful }: Pick<DerivedPart, 'boxes' | 'doubtful'>): StoredRegion => [...boxes, ...doubtful.flatMap(item => item.boxes)]

/** 事件會不會發生看哪些變數：區域的欄，和決定結果的表裡可能求不出值的欄（沒有規則看的也算，D565）。 */
export const derivedKeys = (parts: readonly Omit<DerivedPart, 'classes'>[]): readonly string[] => [...new Set(parts.flatMap((part) => {
	const answers = new Set(part.tables.map(table => table.answer))
	return [...regionOf(part).flatMap(box => Object.keys(box).filter(key => !answers.has(key))), ...part.tables.flatMap(table => [...table.failing])]
}))]

/** 方塊要的每張表的答案做不做得到；`answers` 說一張表可能有答案、沒有答案，或都可能。 */
export const answersAllow = (box: StoredBox, tables: readonly DerivedTable[], answers: (table: DerivedTable) => 'answered' | 'silent' | 'either') => tables.every((table) => {
	if (!Object.hasOwn(box, table.answer)) return true
	const cell = box[table.answer]!
	const state = answers(table)
	return (state !== 'silent' && answerHas(cell, '0')) || (state !== 'answered' && table.others.some(value => answerHas(cell, value)))
})

/** 逐一試不知道的值和表的答案時最多幾種組合；超過就當成不知道。 */
const COVERED_COMBINATIONS_LIMIT = 1024

/**
 * 不管不知道的是什麼，`boxes` 都有一個成立（方塊裡知道的欄由呼叫端先看過）：`unknown` 的欄試每一種能分出差別的值，沒有答案的表試它給得出的每一種。合成的方塊互斥，好幾個合起來才涵蓋得了，
 * 也不會因為 Rule 的先後不同（D568）。`others` 已經包含表給得出的每一個結果，所以那張表其實有答案時也成立。
 */
export function covers({ tables, classes }: Pick<DerivedPart, 'tables' | 'classes'>, boxes: readonly StoredBox[], silent: (table: DerivedTable) => boolean, unknown: (key: string) => boolean): boolean {
	const answerOf = new Map(tables.map(table => [table.answer, table]))
	const holds = new Map<string, readonly ((cell: StoredCell) => boolean)[]>()
	for (const key of new Set(boxes.flatMap(box => Object.keys(box)))) {
		const table = answerOf.get(key)
		if (table) holds.set(key, (silent(table) ? table.others : ['0']).map(value => cell => answerHas(cell, value)))
		else if (unknown(key)) {
			const found = classes(key)
			holds.set(key, (found?.values ?? []).map(value => cell => cellHas(cell, value, found!.numeric)))
		}
	}
	/** 沒有一種可能的（不知道有哪些值）不能拿來涵蓋。 */
	const usable = boxes.filter(box => Object.keys(box).every(key => holds.get(key)?.length !== 0))
	const every = (left: readonly StoredBox[], [key, ...rest]: readonly string[]): boolean => left.length > 0
		&& (key === undefined || holds.get(key)!.every(test => every(left.filter(box => !Object.hasOwn(box, key) || test(box[key]!)), rest)))
	const used = [...holds.keys()].filter(key => usable.some(box => Object.hasOwn(box, key)))
	return used.reduce((product, key) => product * holds.get(key)!.length, 1) <= COVERED_COMBINATIONS_LIMIT && every(usable, used)
}

/**
 * 一份 Lifecycle 的事件由操作推出的 guard（D463 (4)、D493 (4)）：`regions` 是事件（元素 ID）→ 事件可能發生的區域，以變數的 key 寫；讀這份 Lifecycle 自己狀態的欄
 * 是 `self\u0000<member>`（在每個快照讀那時的狀態，`selfMembers` 給 member）。點不在區域裡時事件不會發生；求不出值的欄不能拿來說不在裡面（D565）。
 *
 * `stateful` 是沿定義讀到這份 Lifecycle 狀態的欄（{@link statefulKey}；操作的條件可以讀不會被它改到的 member，D503 (3)）：值在每個快照各自算（`state-values.ts`），不是整條路徑不變的變數。
 * `params` 是那個操作的參數：狀態代進去之後還要看參數的，就和其他讀到參數的欄一樣投影掉。
 */
export type DerivedStateful = Readonly<{ source: StatefulSource; params: ReadonlySet<string> }>
export type DerivedGuards = Readonly<{ status: 'complete'; regions: ReadonlyMap<string, readonly DerivedPart[]>; variables: ReadonlyMap<string, DerivedVariable>; selfMembers: ReadonlyMap<string, readonly string[] | undefined>; stateful: ReadonlyMap<string, DerivedStateful>; nouns: ReadonlyMap<string, ReadonlySet<string>>; unreadable?: string }> | Readonly<{ status: 'incomplete'; reason: string }>

/** 讀這份 Lifecycle 自己狀態的欄在推出的區域裡的 key。 */
export const selfStateKey = (member: readonly string[] | undefined) => `self\u0000${(member ?? []).join('.')}`

/** 沿定義讀這份 Lifecycle 狀態的欄在推出的區域裡的 key。讀到參數的欄每個操作各一個：同一個 Predicate 在別的操作可能不看那個參數。 */
export const statefulKey = (source: StatefulSource, operation: string | undefined) => `stateful\u0000${source.kind}\u0000${source.target}${operation === undefined ? '' : `\u0000${operation}`}`

/** guard 抽象的變數 key（`guard-abstraction.ts` 用同一種寫法）。 */
export const guardVariableKey = (kind: string, target: string, member?: readonly string[]) => `${kind}\u0000${target}${kind === 'lifecycle' ? `\u0000${(member ?? []).join('.')}` : ''}`

/**
 * 推出的 guard（D463 (4)，D493 之後的推得，11 §7.4）：觸發事件 E 的每個（操作、結果 X）貢獻 X 被合成選到的區域，再併上 `whenUnavailable` 指到 X 的結果 Y 的區域
 * （Y 的事件不可用時換成 X；不可用的條件投影掉，遞移）。操作的參數（`params`，每次呼叫各自取值，D463 (1)）投影掉：參數的名詞欄，和讀到參數的公式、Predicate、
 * 決策表輸出、由定義算出的名詞的欄（讀什麼不知道時也投影掉，只會放寬）。只有文字的錨點的欄留下，是 guard 抽象裡一個固定的 boolean 變數（D493 之後的推得）。
 * 一個觸發的操作的合成算不出時整份是 `incomplete`。`unreadable` 是有操作的 `events` 或 `creates` 形狀不對（手改 Git，A 級已經報了）：它可能也觸發這些事件，區域可能少算，
 * 點不在區域裡不能說事件不會發生。`nouns` 是每個事件的區域讀到的名詞（遞移），guard 讀的值被操作改掉的提醒用。
 */
const derivedCache = new WeakMap<ExpressionWorld, Map<string, Promise<DerivedGuards>>>()

export function derivedGuards(world: ExpressionWorld, lifecycleId: string, lifecycles: LifecycleDomainResolver): Promise<DerivedGuards> {
	// 每份世界、每份 Lifecycle 算一次（validate 的 guard 抽象和每個 Scenario 共用）；同一份世界的 Lifecycle 值域都從同一個來源解析。
	let perWorld = derivedCache.get(world)
	if (!perWorld) derivedCache.set(world, perWorld = new Map())
	let found = perWorld.get(lifecycleId)
	if (!found) perWorld.set(lifecycleId, found = computeDerivedGuards(world, lifecycleId, lifecycles))
	return found
}

async function computeDerivedGuards(world: ExpressionWorld, lifecycleId: string, lifecycles: LifecycleDomainResolver): Promise<DerivedGuards> {
	const triggers = lifecycleTriggers(world, lifecycleId)
	const regions = new Map<string, readonly DerivedPart[]>()
	const variables = new Map<string, DerivedVariable>()
	const selfMembers = new Map<string, readonly string[] | undefined>()
	const stateful = new Map<string, DerivedStateful>()
	const nouns = new Map<string, Set<string>>()
	for (const [event, list] of triggers) {
		const parts: DerivedPart[] = []
		const read = new Set<string>()
		for (const operationId of [...new Set(list.map(item => item.operation))]) {
			const operation = world.operation(operationId)!
			const composed = await operationOutcomeRegions(world, operationId, lifecycles)
			if (composed.status !== 'complete') return { status: 'incomplete', reason: composed.reason }
			const params = new Set(Array.isArray(operation.data.params) ? operation.data.params.filter((item): item is string => typeof item === 'string') : [])
			/** 投影掉的欄裡，不管參數是什麼都求不出值的（D568）：方塊裡換成 {@link DerivedTable} 的一欄。 */
			const neverAnswered = new Map<string, Readonly<{ table: DerivedTable; cell: (cell: StoredCell) => StoredCell }>>()
			const composedBoxes = [...composed.regions.values(), ...[...composed.possible.values()].flatMap(list => list.map(item => item.region))].flat()
			/** 一欄的變數的 key；投影掉的欄沒有。`used` 是它影響事件會不會發生，讀到的名詞才算進 `nouns`。 */
			const keyOf = async (column: Readonly<{ display: string; source: ComposedSource; type: ValueType; label: (value: StoredInput) => string }>, used: boolean): Promise<string | undefined> => {
				const source = column.source
				if (source.kind === 'lifecycle' && source.target === lifecycleId) {
					const key = selfStateKey(source.member)
					selfMembers.set(key, source.member)
					return key
				}
				let unanswered: Unanswered | undefined
				if (isStatefulKind(source.kind)) {
					const reads = nounsReadBy(world, { kind: source.kind === 'noun' ? 'noun' : source.kind === 'output' ? 'output' : 'definition', id: source.target })
					const from = { kind: source.kind, target: source.target } as StatefulSource
					if (readsStateOf(world, from, lifecycleId)) {
						const own = !reads || [...reads].some(noun => params.has(noun))
						const key = statefulKey(from, own ? operationId : undefined)
						stateful.set(key, { source: from, params: own ? params : new Set() })
						if (!variables.has(key)) variables.set(key, { key, display: column.display, type: column.type, label: column.label })
						if (used) for (const noun of reads ?? []) if (!params.has(noun)) read.add(noun)
						return key
					}
					if (!reads || [...reads].some(noun => params.has(noun))) return undefined
					if (used) for (const noun of reads) read.add(noun)
					unanswered = await unansweredSource(world, from, lifecycles)
				}
				if (source.kind === 'operation') return undefined
				const key = guardVariableKey(source.kind, source.target, source.member)
				if (!variables.has(key)) variables.set(key, { key, display: column.display, type: column.type, label: column.label, ...(unanswered ? { unanswered } : {}) })
				return key
			}
			const keys = new Map<string, string | undefined>()
			for (const [name, column] of composed.columns) {
				const key = await keyOf(column, true)
				keys.set(name, key)
				if (key === undefined && isStatefulKind(column.source.kind) && await unansweredSource(world, column.source as StatefulSource, lifecycles) === 'always') {
					const values = classesOf({ type: column.type, conditions: composedBoxes.flatMap(box => Object.hasOwn(box, name) ? [box[name]!] : []) })
					neverAnswered.set(name, {
						table: { table: column.display, answer: `never\u0000${operationId}\u0000${name}`, others: values.map((_, at) => String(at + 1)), failing: new Set(), open: false, never: `${column.display} has no value for any params` },
						cell: cell => values.flatMap((value, at) => cellHas(cell, value, isNumeric(column.type)) ? [String(at + 1)] : []),
					})
				}
			}
			const outcomesOf = (outcome: string, visited: ReadonlySet<string>): readonly string[] => {
				if (visited.has(outcome)) return []
				const next = new Set([...visited, outcome])
				return [outcome, ...operation.outcomes.filter(item => (item.events ?? []).some(entry => entry.whenUnavailable === outcome)).flatMap(item => outcomesOf(item.id, next))]
			}
			const selected = new Set(list.filter(item => item.operation === operationId).flatMap(item => outcomesOf(item.outcome, new Set())))
			const answers = new Map(composed.tables.map(item => [item.answer, `answer\u0000${operationId}\u0000${item.answer}`]))
			const project = (box: StoredBox): StoredBox => Object.fromEntries(Object.entries(box).flatMap(([name, cell]) => {
				const silent = neverAnswered.get(name)
				if (silent) return [[silent.table.answer, silent.cell(cell)]]
				const key = answers.get(name) ?? keys.get(name)
				return key === undefined ? [] : [[key, cell]]
			}))
			const boxes = [...selected].flatMap(outcome => composed.regions.get(outcome) ?? []).map(project)
			const doubtful = [...selected].flatMap(outcome => composed.possible.get(outcome) ?? []).map(({ table, region }) => ({ why: `the decision table ${table} has no rule for some values`, boxes: region.map(project) }))
			const mentioned = new Set(regionOf({ boxes, doubtful }).flatMap(box => Object.keys(box)))
			const tables: DerivedTable[] = [...neverAnswered.values()].flatMap(({ table }) => mentioned.has(table.answer) ? [table] : [])
			for (const { table, answer, others, columns } of composed.tables) {
				const key = answers.get(answer)!
				// 有沒有答案都一樣的表不看（區域裡沒有它的 `answer`）。
				if (!mentioned.has(key)) continue
				const failing = new Set<string>()
				let open = false
				let never = false
				for (const column of columns) {
					const from = await keyOf(column, true)
					if (from === undefined) {
						open = true
						never ||= await unansweredSource(world, column.source as StatefulSource, lifecycles) === 'always'
					}
					// 跟著狀態變的值在哪些快照求不出，由讀的一方看（`guard-abstraction.ts`、`examples-check.ts`）。
					else failing.add(from)
				}
				tables.push({ table, answer: key, others, failing, open, ...(never ? { never: `the decision table ${table} never has an answer` } : {}) })
			}
			const classes = new Map<string, ReturnType<DerivedPart['classes']>>()
			parts.push({ operation: typeof operation.data.key === 'string' ? operation.data.key : operationId, boxes, doubtful, tables, classes: (key) => {
				if (!classes.has(key)) {
					const type = variables.get(key)?.type
					classes.set(key, type && { values: classesOf({ type, conditions: boxes.flatMap(box => Object.hasOwn(box, key) ? [box[key]!] : []) }), numeric: isNumeric(type) })
				}
				return classes.get(key)
			} })
		}
		regions.set(event, parts)
		nouns.set(event, read)
	}
	const broken = world.operations().flatMap(operation => operation.deleted ? [] : operation.outcomes.filter(outcomeEventsRepaired).map(outcome => `${outcome.key} of the operation ${world.keyOf(operation.id) ?? operation.id}`))
	return { status: 'complete', regions, variables, selfMembers, stateful, nouns, ...(broken.length > 0 ? { unreadable: `the events of the outcome ${broken.join(', ')} cannot be read (validate reports it), so which outcomes trigger an event is not known` } : {}) }
}
