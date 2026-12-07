import type { EngineBudget } from './model-budget'
import type { CompiledComposition } from './model-compiler'
import type { ReachableEntry } from './model-definition'
import type { Snapshot } from './model-engine'
import { snapshotKey } from './model-engine'

/** Private factor graph; no public strategy or mutable index is exposed. */
export interface Factor {
	readonly members: readonly string[]
	readonly events: readonly string[]
	readonly entries: Map<string, FactorEntry>
	readonly queue: FactorEntry[]
}
export interface FactorEntry {
	readonly snapshot: Snapshot
	readonly enabled: readonly string[]
	readonly previous: FactorEntry | undefined
	readonly event: string | undefined
	readonly depth: number
	readonly maxEvent: string | undefined
	readonly children: FactorEntry[]
}

function compare(a: string, b: string) {
	return a < b ? -1 : a > b ? 1 : 0
}

export function compareWitness(a: readonly string[], b: readonly string[]): number {
	if (a.length !== b.length)
		return a.length - b.length
	for (let i = 0; i < a.length; i++) {
		const order = compare(a[i]!, b[i]!)
		if (order)
			return order
	}
	return 0
}

/**
 * A public event and a route are hyperedges, including every destination.
 * A root final gate is global, so reject that case before any exploration.
 */
export function partition(model: CompiledComposition, budget: EngineBudget): Factor[] | undefined {
	if (model.finalMembers || model.members.size < 2)
		return undefined
	const parents = new Map<string, string>()
	for (const member of model.members.keys()) {
		budget.consume()
		parents.set(member, member)
	}
	function root(member: string): string {
		let r = member
		while (parents.get(r) !== r) {
			budget.consume()
			r = parents.get(r)!
		}
		// Compress iteratively, including pathological chains.
		while (member !== r) {
			budget.consume()
			const next = parents.get(member)!
			parents.set(member, r)
			member = next
		}
		return r
	}
	for (const destinations of model.events.values()) {
		const first = destinations[0]!.member
		for (const destination of destinations) {
			budget.consume()
			parents.set(root(destination.member), root(first))
		}
	}
	for (const route of model.routes) {
		budget.consume()
		for (const destination of route.to) {
			budget.consume()
			parents.set(root(destination.member), root(route.from.member))
		}
	}
	const groups = new Map<string, { members: string[], events: string[] }>()
	for (const member of model.members.keys()) {
		budget.consume()
		const r = root(member)
		let group = groups.get(r)
		if (!group) {
			group = { members: [], events: [] }
			groups.set(r, group)
		}
		group.members.push(member)
	}
	if (groups.size < 2)
		return undefined
	for (const [event, destinations] of model.events) {
		budget.consume()
		groups.get(root(destinations[0]!.member))!.events.push(event)
	}
	return [...groups.values()].map(g => ({ ...g, entries: new Map(), queue: [] }))
}

export function project(snapshot: Snapshot, members: readonly string[], budget: EngineBudget): Snapshot {
	return Object.freeze(Object.fromEntries(members.map((member) => {
		budget.consume()
		return [member, snapshot[member]!]
	})))
}

export function representative(initial: Snapshot, local: Snapshot, budget: EngineBudget): Snapshot {
	return Object.freeze(Object.fromEntries(Object.entries(initial)
		.map(([member, state]) => {
			budget.consume()
			return [member, Object.hasOwn(local, member) ? local[member]! : state]
		})))
}

function mergedEntry(tuple: readonly FactorEntry[], budget?: EngineBudget): ReachableEntry {
	const members: [string, string | Snapshot][] = []
	const events: string[] = []
	for (const entry of tuple) {
		budget?.consume()
		for (const pair of Object.entries(entry.snapshot)) {
			budget?.consume()
			members.push(pair)
		}
		for (const event of entry.enabled) {
			budget?.consume()
			events.push(event)
		}
	}
	return Object.freeze({
		snapshot: Object.freeze(Object.fromEntries(members.sort(([a], [b]) => {
			budget?.consume()
			return compare(a, b)
		}))),
		enabled: Object.freeze(events.sort((a, b) => {
			budget?.consume()
			return compare(a, b)
		})),
		final: false,
	})
}

/**
 * In a lexicographically least shuffle of disjoint alphabets, the group
 * containing the largest event must finish last: once that event reaches
 * its head, every remaining event of the other groups is smaller.
 */
function lastGroup(tuple: readonly FactorEntry[]): number {
	let last = -1
	let largest: string | undefined
	for (let i = 0; i < tuple.length; i++) {
		const event = tuple[i]!.maxEvent
		if (event !== undefined && (largest === undefined || compare(event, largest) > 0)) {
			last = i
			largest = event
		}
	}
	return last
}

export function localWitness(entry: FactorEntry, budget: EngineBudget): string[] {
	const result: string[] = []
	let current = entry
	while (current.previous) {
		budget.consume()
		result.push(current.event!)
		current = current.previous
	}
	return result.reverse()
}

function witness(tuple: readonly FactorEntry[], budget: EngineBudget): readonly string[] {
	const paths = tuple.map(entry => localWitness(entry, budget))
	const positions = paths.map(() => 0)
	const events: string[] = []
	for (;;) {
		let next = -1
		for (let i = 0; i < paths.length; i++) {
			budget.consume()
			const event = paths[i]![positions[i]!]
			if (event !== undefined && (next === -1 || compare(event, paths[next]![positions[next]!]!) < 0))
				next = i
		}
		if (next === -1)
			return events
		events.push(paths[next]![positions[next]!]!)
		positions[next] = positions[next]! + 1
	}
}

export interface ReachableIndex {
	count: () => bigint
	lookup: (snapshot: Snapshot, budget: EngineBudget) => ReachableEntry | undefined
	values: () => Iterable<ReachableEntry>
	finals: () => Iterable<ReachableEntry>
	deadEnds: () => Iterable<ReachableEntry>
}

export function explicitIndex(entries: ReadonlyMap<string, ReachableEntry>): ReachableIndex {
	return {
		count: () => BigInt(entries.size),
		lookup: (snapshot, budget) => entries.get(snapshotKey(snapshot, budget)),
		values: () => entries.values(),
		* finals() {
			for (const entry of entries.values()) {
				if (entry.final)
					yield entry
			}
		},
		* deadEnds() {
			for (const entry of entries.values()) {
				if (!entry.final && entry.enabled.length === 0)
					yield entry
			}
		},
	}
}

/**
 * Build eager, exact dead-end diagnostics under the shared ledger, without
 * traversing the whole product. The current public diagnostic array cannot
 * compress multiple snapshots into one warning.
 */
export function collectDeadEnds(factors: readonly Factor[], budget: EngineBudget, materialize: () => void): readonly ReachableEntry[] {
	const choices = factors.map(f => f.queue.filter((entry) => {
		budget.consume()
		return entry.enabled.length === 0
	}))
	if (choices.some(c => c.length === 0))
		return []
	// Iterative odometer avoids recursion on wide products. Charge every
	// combination before retaining its snapshot/witness.
	const positions = choices.map(() => 0)
	const output: { entry: ReachableEntry, path: readonly string[] }[] = []
	for (;;) {
		budget.consume()
		const tuple = choices.map((entries, i) => {
			budget.consume()
			return entries[positions[i]!]!
		})
		const item = { entry: mergedEntry(tuple, budget), path: witness(tuple, budget) }
		materialize()
		output.push(item)
		let i = positions.length - 1
		while (i >= 0) {
			budget.consume()
			positions[i] = positions[i]! + 1
			if (positions[i]! < choices[i]!.length)
				break
			positions[i--] = 0
		}
		if (i < 0)
			break
	}
	output.sort((a, b) => {
		budget.consume(1 + Math.min(a.path.length, b.path.length))
		return compareWitness(a.path, b.path)
	})
	return Object.freeze(output.map((item) => {
		budget.consume()
		return item.entry
	}))
}

/**
 * Enumerate the product's canonical BFS witness tree, not its full graph.
 * Each tuple has exactly one predecessor obtained by dropping the last
 * event of the lexicographically least shortest global witness.
 */
export function factorizedIndex(factors: readonly Factor[], deadEnds: readonly ReachableEntry[], initial: Snapshot, budget: EngineBudget): ReachableIndex {
	let count = 1n
	for (const factor of factors) {
		budget.consume()
		count *= BigInt(factor.queue.length)
	}
	return {
		count: () => count,
		lookup(snapshot, budget) {
			const tuple: FactorEntry[] = []
			for (const factor of factors) {
				const local = project(snapshot, factor.members, budget)
				const entry = factor.entries.get(snapshotKey(local, budget))
				if (!entry)
					return undefined
				tuple.push(entry)
			}
			const entry = mergedEntry(tuple, budget)
			return tuple.every((local, index) => local === factors[index]!.queue[0])
				? Object.freeze({ ...entry, snapshot: initial })
				: entry
		},
		* values() {
			let layer = [factors.map(f => f.queue[0]!)]
			while (layer.length) {
				const next: FactorEntry[][] = []
				for (const tuple of layer) {
					yield mergedEntry(tuple)
					const children: { tuple: FactorEntry[], event: string }[] = []
					for (let i = 0; i < tuple.length; i++) {
						for (const child of tuple[i]!.children) {
							const candidate = [...tuple]
							candidate[i] = child
							if (lastGroup(candidate) === i)
								children.push({ tuple: candidate, event: child.event! })
						}
					}
					children.sort((a, b) => compare(a.event, b.event))
					for (const child of children)
						next.push(child.tuple)
				}
				layer = next
			}
		},
		finals: () => [],
		deadEnds: () => deadEnds,
	}
}
