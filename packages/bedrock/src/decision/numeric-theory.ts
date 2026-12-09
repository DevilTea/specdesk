import type { Budget } from './solver-types'
import type { DecisionNumericLiteral } from './types'
import { parseNumeric } from '../core/decimal'

export interface NumericNode {
	constant?: DecisionNumericLiteral
	membership: 'integer' | 'noninteger' | 'any'
	/** 值要在 `10^-lattice` 的格點上（decimal、money）。`integer` 等於 lattice 0。 */
	lattice?: number
	/** 值不能在 `10^-offLattice` 的格點上。`noninteger` 等於 offLattice 0。 */
	offLattice?: number
}
export interface OrderEdge { from: number, to: number, strict: boolean }
interface Point { base: bigint, offset: number }
const compare = (a: Point, b: Point): number => a.base < b.base ? -1 : a.base > b.base ? 1 : a.offset - b.offset
function floorDiv(n: bigint, d: bigint): bigint {
	return n / d - (n < 0n && n % d !== 0n ? 1n : 0n)
}
function decimalString(n: bigint, scale: number): string {
	const sign = n < 0n ? '-' : ''
	const digits = (n < 0n ? -n : n).toString()
		.padStart(scale + 1, '0')
	if (!scale)
		return sign + digits
	const fraction = digits.slice(-scale)
		.replace(/0+$/, '')
	return sign + digits.slice(0, -scale) + (fraction ? `.${fraction}` : '')
}

/** SCC condensation of the order graph; component order is topological. */
function components(size: number, edges: readonly OrderEdge[], budget: Budget): { ids: number[], groups: number[][] } {
	const forward: number[][] = Array.from({ length: size }, () => [])
	const reverse: number[][] = Array.from({ length: size }, () => [])
	for (const edge of edges) {
		budget.tick()
		forward[edge.from]!.push(edge.to)
		reverse[edge.to]!.push(edge.from)
	}
	const seen = new Set<number>()
	const finished: number[] = []
	for (let start = 0; start < size; start++) {
		budget.tick()
		if (seen.has(start))
			continue
		seen.add(start)
		const stack = [{ node: start, index: 0 }]
		while (stack.length) {
			budget.tick()
			const current = stack.at(-1)!
			const next = forward[current.node]![current.index++]
			if (next === undefined) {
				finished.push(current.node)
				stack.pop()
			}
			else if (!seen.has(next)) {
				seen.add(next)
				stack.push({ node: next, index: 0 })
			}
		}
	}
	const ids = Array.from<number>({ length: size })
		.fill(-1)
	const groups: number[][] = []
	for (const start of finished.reverse()) {
		budget.tick()
		if (ids[start] !== -1)
			continue
		const id = groups.length
		const members: number[] = []
		groups.push(members)
		ids[start] = id
		const stack = [start]
		while (stack.length) {
			budget.tick()
			const node = stack.pop()!
			members.push(node)
			for (const next of reverse[node]!) {
				budget.tick()
				if (ids[next] === -1) {
					ids[next] = id
					stack.push(next)
				}
			}
		}
	}
	return { ids, groups }
}

/**
 * The order-only theory has no arbitrary difference offsets.
 * Collapse equality SCCs, propagate the least symbolic lower bound on the DAG,
 * rounding at integer anchors, retaining positive infinitesimal offsets for dense
 * strict edges and noninteger membership. Materialize one exact decimal epsilon.
 */
export function solveNumeric(nodes: readonly NumericNode[], edges: readonly OrderEdge[], budget: Budget): DecisionNumericLiteral[] | undefined {
	const { ids, groups } = components(nodes.length, edges, budget)
	const incoming: OrderEdge[][] = groups.map(() => [])
	for (const edge of edges) {
		budget.tick()
		const from = ids[edge.from]!
		const to = ids[edge.to]!
		if (from === to) {
			if (edge.strict)
				return undefined
		}
		else {
			incoming[to]!.push({ from, to, strict: edge.strict })
		}
	}
	const constants = nodes.map((node) => {
		if (!node.constant)
			return undefined
		budget.tick(node.constant.value.length + 1)
		return parseNumeric(node.constant)
	})
	// 共同的 scale 也要細到每個格點要求，格點的步長才是整數單位。
	// integer 等於 lattice 0（0 一定是最粗的），noninteger 等於 offLattice 0（和 offLattice 取較細的）。
	const on = nodes.map(node => node.membership === 'integer' ? 0 : node.lattice)
	const off = nodes.map(node => node.membership === 'noninteger' ? Math.max(0, node.offLattice ?? 0) : node.offLattice)
	const scale = [...constants.map(item => item?.scale), ...on, ...off].reduce<number>((max, item) => Math.max(max, item ?? 0), 0)
	// Cost is charged before allocating powers of ten or widening coefficients.
	budget.tick((scale + 1) * (nodes.length + 1))
	const unit = 10n ** BigInt(scale)
	const exact = constants.map(item => item ? BigInt(item.sign) * BigInt(item.digits) * 10n ** BigInt(scale - item.scale) : undefined)
	let minimum = 0n
	for (const value of exact) {
		if (value !== undefined && value < minimum)
			minimum = value
	}
	// A path has at most groups.length integer advancements before any anchor.
	const origin = (floorDiv(minimum, unit) - BigInt(groups.length + 1)) * unit
	const assignment: Point[] = []
	for (const [id, members] of groups.entries()) {
		budget.tick(members.length + 1)
		let lower: Point = { base: origin, offset: 0 }
		for (const edge of incoming[id]!) {
			budget.tick()
			const prev = assignment[edge.from]!
			const next = { base: prev.base, offset: prev.offset + Number(edge.strict) }
			if (compare(next, lower) > 0)
				lower = next
		}
		// 同一個等價類裡：要求的格點取最粗的（scale 最小），排除的格點取最細的（scale 最大）。
		let required: number | undefined
		let excluded: number | undefined
		let fixed: bigint | undefined
		for (const node of members) {
			const own = on[node]
			const not = off[node]
			if (own !== undefined)
				required = Math.min(required ?? own, own)
			if (not !== undefined)
				excluded = Math.max(excluded ?? not, not)
			const constant = exact[node]
			if (constant !== undefined) {
				if (fixed !== undefined && fixed !== constant)
					return undefined
				fixed = constant
			}
		}
		// 格點 s 包含在格點 t 裡（s ≤ t）：要在 s 上又不能在 t 上，無解。
		if (required !== undefined && excluded !== undefined && excluded >= required)
			return undefined
		const step = (latticeScale: number): bigint => 10n ** BigInt(scale - latticeScale)
		const isOn = (base: bigint, latticeScale: number | undefined): boolean => latticeScale !== undefined && base % step(latticeScale) === 0n
		if (fixed !== undefined) {
			const point = { base: fixed, offset: 0 }
			if (compare(point, lower) < 0 || (required !== undefined && !isOn(fixed, required)) || isOn(fixed, excluded))
				return undefined
			assignment.push(point)
		}
		else if (required !== undefined) {
			// 不小於下界的最小格點；碰到要排除的格點時再往上一格（required 比 excluded 細，所以下一格一定不在排除的格點上）。
			const size = step(required)
			const floor = floorDiv(lower.base, size) * size
			const first = floor === lower.base && lower.offset === 0 ? floor : floor + size
			assignment.push({ base: isOn(first, excluded) ? first + size : first, offset: 0 })
		}
		else if (isOn(lower.base, excluded) && lower.offset === 0) {
			assignment.push({ base: lower.base, offset: 1 })
		}
		else {
			assignment.push(lower)
		}
	}
	// Every offset is at most the number of groups; epsilon cannot cross
	// any distinct base values or integer boundaries at the common scale.
	const extraScale = String(groups.length + 1).length + 1
	const multiplier = 10n ** BigInt(extraScale)
	return nodes.map((_node, index) => {
		budget.tick(scale + extraScale + 1)
		const point = assignment[ids[index]!]!
		const value = decimalString(point.base * multiplier + BigInt(point.offset), scale + extraScale)
		return { type: on[index] === 0 ? 'integer' : 'number', value }
	})
}
