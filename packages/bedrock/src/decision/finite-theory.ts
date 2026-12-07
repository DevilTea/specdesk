import type { Budget } from './solver-types'

export type FiniteValue = string | boolean
export interface FiniteEdge { left: number, right: number, equal: boolean }
export function solveFinite(nodes: readonly (readonly FiniteValue[])[], edges: readonly FiniteEdge[], budget: Budget): FiniteValue[] | undefined {
	const parent = nodes.map((_, i) => i)
	function find(i: number): number {
		while (parent[i] !== i) {
			budget.tick()
			parent[i] = parent[parent[i]!]!
			i = parent[i]!
		}
		return i
	}
	for (const edge of edges) {
		budget.tick()
		if (edge.equal)
			parent[find(edge.left)] = find(edge.right)
	}
	const domains = new Map<number, Set<FiniteValue>>()
	for (const [i, values] of nodes.entries()) {
		budget.tick(values.length + 1)
		const id = find(i)
		const previous = domains.get(id)
		domains.set(id, new Set(previous ? values.filter(value => previous.has(value)) : values))
		if (!domains.get(id)!.size)
			return undefined
	}
	const neighbors = new Map<number, Set<number>>()
	for (const edge of edges) {
		budget.tick()
		if (edge.equal)
			continue
		const a = find(edge.left)
		const b = find(edge.right)
		if (a === b)
			return undefined
		for (const [from, to] of [[a, b], [b, a]] as const) {
			const set = neighbors.get(from) ?? new Set<number>()
			set.add(to)
			neighbors.set(from, set)
		}
	}
	const groups = [...domains.entries()].sort((a, b) => a[1].size - b[1].size)
	const choices = groups.map(([, values]) => [...values])
	const assigned = new Map<number, FiniteValue>()
	const indices = groups.map(() => 0)
	let level = 0
	while (level >= 0 && level < groups.length) {
		budget.tick()
		const id = groups[level]![0]
		const value = choices[level]![indices[level]!]
		if (value === undefined) {
			indices[level] = 0
			assigned.delete(id)
			level--
			continue
		}
		indices[level]!++
		let allowed = true
		for (const neighbor of neighbors.get(id) ?? []) {
			budget.tick()
			if (assigned.get(neighbor) === value) {
				allowed = false
				break
			}
		}
		if (allowed) {
			assigned.set(id, value)
			level++
		}
	}
	if (level < 0)
		return undefined
	return nodes.map((_, i) => assigned.get(find(i))!)
}
