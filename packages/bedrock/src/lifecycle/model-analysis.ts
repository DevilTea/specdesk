import type { BudgetLimit } from './model-budget'
import type { CompiledModel } from './model-compiler'
import type { ReachableEntry, ValidLifecycleDefinition, VerifiedModel } from './model-definition'
import type { LifecycleSnapshot, TransitionResult } from './model-engine'
import { EngineBudget, EngineBudgetExceeded } from './model-budget'
import { getVerifiedModel } from './model-definition'
import { evaluateTransition, snapshotKey } from './model-engine'

/**
 * 在已驗證的可達圖上做的分析共用的上限。和測試計畫一樣用工作量、快照數和轉換數計算，都是確定的計數。
 * `maxSnapshots` 是可達快照的上限：可達快照數超過它時不列舉，直接回報 incomplete。
 */
export interface LifecycleAnalysisLimits {
	readonly maxWork: number
	readonly maxSnapshots: number
	readonly maxTransitions: number
}

export interface LifecycleAnalysisOptions {
	readonly analysis?: Partial<LifecycleAnalysisLimits>
}

export type LifecycleAnalysisLimit = BudgetLimit | 'snapshots' | 'transitions'

/** 分析在上限內沒有做完。這不是模型有問題的證據，也不附部分的結果。 */
export interface LifecycleAnalysisIncomplete {
	readonly status: 'incomplete'
	readonly reason: LifecycleAnalysisLimit
}

const defaults: LifecycleAnalysisLimits = Object.freeze({ maxWork: 10_000_000, maxSnapshots: 50_000, maxTransitions: 250_000 })

export function analysisLimitsOf(options: LifecycleAnalysisOptions): LifecycleAnalysisLimits {
	const limits = { ...defaults, ...options.analysis }
	for (const key of Object.keys(defaults) as (keyof LifecycleAnalysisLimits)[]) {
		if (!Number.isSafeInteger(limits[key]) || limits[key] < 0)
			throw new RangeError(`Invalid lifecycle analysis limit: ${key}`)
	}
	return Object.freeze(limits)
}

export class ReachableAnalysisLimit extends Error {
	constructor(readonly reason: LifecycleAnalysisLimit) {
		super('Lifecycle analysis budget exhausted.')
	}
}

export function incomplete(reason: LifecycleAnalysisLimit): LifecycleAnalysisIncomplete {
	return Object.freeze({ status: 'incomplete', reason })
}

/** 把共用預算或分析上限用完的例外換成 incomplete；其他例外照樣丟出。 */
export function incompleteOf(error: unknown): LifecycleAnalysisIncomplete {
	if (error instanceof ReachableAnalysisLimit)
		return incomplete(error.reason)
	if (error instanceof EngineBudgetExceeded)
		return incomplete(error.limit)
	throw error
}

/** 重新求值一條已驗證的邊：用模型量到的 macrostep 上限，扣共用的預算。 */
export function reevaluateEdge(v: VerifiedModel, snapshot: LifecycleSnapshot, event: string, budget: EngineBudget): TransitionResult {
	const outcome = evaluateTransition(v.model, snapshot, event, budget.macrostep(v.maxMacrostepWork))
	if (outcome.status === 'incomplete')
		throw new ReachableAnalysisLimit(outcome.limit)
	if (outcome.status !== 'success')
		throw new Error('Previously verified edge failed.')
	return outcome.result
}

export interface GraphEdge {
	readonly source: number
	readonly event: string
	readonly target: number
}

/** 根的可達圖：快照照已驗證索引的列舉順序，邊照每個快照可用事件的順序。 */
export interface ReachableGraph {
	readonly status: 'complete'
	readonly states: readonly ReachableEntry[]
	readonly edges: readonly GraphEdge[]
}

const graphs = new WeakMap<ValidLifecycleDefinition, Map<string, ReachableGraph | LifecycleAnalysisIncomplete>>()

/**
 * 在共用的預算下列出根的可達圖：可達快照取自 `defineLifecycle` 已經驗證的索引（不另外排程探索），每條邊用模型量到的
 * macrostep 上限重新求值。結果只取決於 definition 和上限，所以依兩者快取，同一個 definition 上的幾種分析只列舉一次。
 */
export function reachableGraph(definition: ValidLifecycleDefinition, limits: LifecycleAnalysisLimits): ReachableGraph | LifecycleAnalysisIncomplete {
	const v = getVerifiedModel(definition)
	let cache = graphs.get(definition)
	if (!cache) {
		cache = new Map()
		graphs.set(definition, cache)
	}
	const key = `${limits.maxWork}:${limits.maxSnapshots}:${limits.maxTransitions}`
	let graph = cache.get(key)
	if (!graph) {
		graph = buildGraph(v, limits)
		cache.set(key, graph)
	}
	return graph
}

function buildGraph(v: VerifiedModel, limits: LifecycleAnalysisLimits): ReachableGraph | LifecycleAnalysisIncomplete {
	// 分解計算的索引可以有遠多於實際保留項目的可達快照；先比數量，不列舉。
	if (v.reachable.count() > BigInt(limits.maxSnapshots))
		return incomplete('snapshots')
	const budget = new EngineBudget(limits.maxWork, v.limits.maxDepth)
	try {
		const states: ReachableEntry[] = []
		const index = new Map<string, number>()
		for (const entry of v.reachable.values()) {
			budget.consume()
			index.set(snapshotKey(entry.snapshot, budget), states.length)
			states.push(entry)
		}
		const edges: GraphEdge[] = []
		for (const [source, entry] of states.entries()) {
			for (const event of entry.enabled) {
				if (edges.length >= limits.maxTransitions)
					throw new ReachableAnalysisLimit('transitions')
				const result = reevaluateEdge(v, entry.snapshot, event, budget)
				const target = index.get(snapshotKey(result.transition.target, budget))
				if (target === undefined)
					throw new Error('Expected verified target snapshot.')
				edges.push(Object.freeze({ source, event, target }))
			}
		}
		return Object.freeze({ status: 'complete', states: Object.freeze(states), edges: Object.freeze(edges) })
	}
	catch (error) {
		return incompleteOf(error)
	}
}

function stringList(value: unknown, what: string): readonly string[] {
	if (!Array.isArray(value) || value.some(item => typeof item !== 'string'))
		throw new TypeError(`Expected ${what} to be an array of strings.`)
	return value as readonly string[]
}

/** 驗證根的公開事件名稱。 */
export function rootEvents(v: VerifiedModel, value: unknown, what: string): ReadonlySet<string> {
	const events = stringList(value, what)
	for (const event of events) {
		if (!v.model.eventNames.has(event))
			throw new RangeError(`Unknown root event in ${what}: ${JSON.stringify(event)}.`)
	}
	return new Set(events)
}

/**
 * 一條 member 路徑（從根往下的直接 member key）解析成讀取那台 FSM 狀態的函式。根是 FSM 時路徑是空的；路徑要剛好停在
 * 一台 FSM 上，否則丟出 RangeError。
 */
export function memberStateReader(model: CompiledModel, value: unknown, what: string): Readonly<{ states: ReadonlySet<string>, read: (snapshot: LifecycleSnapshot) => string }> {
	const path = stringList(value, what)
	let current = model
	for (const key of path) {
		const child = current.kind === 'composition' ? current.members.get(key) : undefined
		if (!child)
			throw new RangeError(`Unknown member in ${what}: ${JSON.stringify(key)}.`)
		current = child
	}
	if (current.kind !== 'fsm')
		throw new RangeError(`Expected ${what} to end at an FSM member.`)
	const states = new Set(current.states.keys())
	if (model.kind === 'fsm')
		return { states, read: snapshot => snapshot[model.id] as string }
	return {
		states,
		read(snapshot) {
			let node: string | LifecycleSnapshot = snapshot
			for (const key of path)
				node = (node as LifecycleSnapshot)[key]!
			return node as string
		},
	}
}

// ---- 在可達圖上的分析 ----

export interface LifecycleEnabledTransition {
	readonly event: string
	readonly target: LifecycleSnapshot
}

export interface LifecycleEnabledEventRow {
	readonly snapshot: LifecycleSnapshot
	readonly final: boolean
	/** 這個快照可以發生的根事件和走到的快照，照事件名稱的順序；沒有列出的事件在這裡不能發生。 */
	readonly transitions: readonly LifecycleEnabledTransition[]
}

export type LifecycleEnabledEventTable
	= | { readonly status: 'complete', readonly rows: readonly LifecycleEnabledEventRow[] }
		| LifecycleAnalysisIncomplete

/** 可用事件表：每個可達快照一列（照可達快照的列舉順序，第一列是初始快照），列出可以發生的根事件和走到的快照。 */
export function getLifecycleEnabledEventTable(definition: ValidLifecycleDefinition, options: LifecycleAnalysisOptions = {}): LifecycleEnabledEventTable {
	const graph = reachableGraph(definition, analysisLimitsOf(options))
	if (graph.status !== 'complete')
		return graph
	const transitions = graph.states.map((): LifecycleEnabledTransition[] => [])
	for (const edge of graph.edges)
		transitions[edge.source]!.push(Object.freeze({ event: edge.event, target: graph.states[edge.target]!.snapshot }))
	const rows = graph.states.map((entry, index) => Object.freeze({ snapshot: entry.snapshot, final: entry.final, transitions: Object.freeze(transitions[index]!) }))
	return Object.freeze({ status: 'complete', rows: Object.freeze(rows) })
}

export type LifecycleStateChangeCheck
	= | { readonly status: 'complete', readonly found: boolean }
		| LifecycleAnalysisIncomplete

/** 有沒有任何可達的轉換讓根快照改變（`found: false` 表示每個可達的轉換都回到原來的快照，或根本沒有可達的轉換）。 */
export function hasLifecycleStateChangingTransition(definition: ValidLifecycleDefinition, options: LifecycleAnalysisOptions = {}): LifecycleStateChangeCheck {
	const graph = reachableGraph(definition, analysisLimitsOf(options))
	if (graph.status !== 'complete')
		return graph
	return Object.freeze({ status: 'complete', found: graph.edges.some(edge => edge.source !== edge.target) })
}

export interface LifecycleFinishQuery {
	/** 允許使用的根事件。 */
	readonly events: readonly string[]
}

export type LifecycleStatesUnableToFinish
	= | { readonly status: 'complete', readonly states: readonly LifecycleSnapshot[] }
		| LifecycleAnalysisIncomplete

/**
 * 只用 `events` 裡的根事件時走不到 final 快照的可達快照，照可達快照的列舉順序。從可達的 final 快照沿著只用這些事件的轉換反向找，
 * 找不到的就是走不到。模型沒有可達的 final 快照時，每個可達快照都在結果裡。
 */
export function findLifecycleStatesUnableToFinish(definition: ValidLifecycleDefinition, query: LifecycleFinishQuery, options: LifecycleAnalysisOptions = {}): LifecycleStatesUnableToFinish {
	const allowed = rootEvents(getVerifiedModel(definition), query.events, 'events')
	const graph = reachableGraph(definition, analysisLimitsOf(options))
	if (graph.status !== 'complete')
		return graph
	const predecessors = graph.states.map((): number[] => [])
	for (const edge of graph.edges) {
		if (allowed.has(edge.event))
			predecessors[edge.target]!.push(edge.source)
	}
	const reaches = graph.states.map(entry => entry.final)
	const queue = graph.states.flatMap((entry, index) => entry.final ? [index] : [])
	for (let head = 0; head < queue.length; head++) {
		for (const previous of predecessors[queue[head]!]!) {
			if (!reaches[previous]) {
				reaches[previous] = true
				queue.push(previous)
			}
		}
	}
	return Object.freeze({ status: 'complete', states: Object.freeze(graph.states.filter((_, index) => !reaches[index])
		.map(entry => entry.snapshot)) })
}

// ---- 可達快照的投影 ----

export interface LifecycleProjectionQuery {
	/** 要投影的 FSM member，每一個是從根往下的 member key 路徑；根是 FSM 時寫空的路徑。 */
	readonly members: readonly (readonly string[])[]
	/** 只看這個根事件可以發生的可達快照。 */
	readonly whenEnabled?: string
}

export type LifecycleReachableProjections
	= | { readonly status: 'complete', readonly projections: readonly (readonly string[])[] }
		| LifecycleAnalysisIncomplete

/**
 * 可達快照在指定 member 上的投影：每個投影是那些 member 的狀態（照 `members` 的順序），去掉重複，照第一次出現的可達快照的順序。
 * 有 `whenEnabled` 時只看那個根事件可以發生的快照。只讀已驗證的可達快照，不求值轉換，所以不用 `maxTransitions`。
 */
export function getLifecycleReachableProjections(definition: ValidLifecycleDefinition, query: LifecycleProjectionQuery, options: LifecycleAnalysisOptions = {}): LifecycleReachableProjections {
	const v = getVerifiedModel(definition)
	if (!Array.isArray(query.members))
		throw new TypeError('Expected members to be an array of member paths.')
	const readers = query.members.map((path, index) => memberStateReader(v.model, path, `members[${index}]`))
	const event = query.whenEnabled
	if (event !== undefined && typeof event !== 'string')
		throw new TypeError('Expected whenEnabled to be a root event name.')
	if (event !== undefined)
		rootEvents(v, [event], 'whenEnabled')
	const limits = analysisLimitsOf(options)
	if (v.reachable.count() > BigInt(limits.maxSnapshots))
		return incomplete('snapshots')
	const budget = new EngineBudget(limits.maxWork, v.limits.maxDepth)
	try {
		const seen = new Set<string>()
		const projections: (readonly string[])[] = []
		for (const entry of v.reachable.values()) {
			budget.consume(1 + readers.length)
			if (event !== undefined && !entry.enabled.includes(event))
				continue
			const projection = readers.map(reader => reader.read(entry.snapshot))
			const key = JSON.stringify(projection)
			if (!seen.has(key)) {
				seen.add(key)
				projections.push(Object.freeze(projection))
			}
		}
		return Object.freeze({ status: 'complete', projections: Object.freeze(projections) })
	}
	catch (error) {
		return incompleteOf(error)
	}
}
