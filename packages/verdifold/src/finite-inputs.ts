import type { RuntimeInputs } from './evaluation-types'
import type { Literal, ScalarDomain } from './types'

/** Root inputs are exhaustible only for finite scalar domains. */
export const MAX_FINITE_COMBINATIONS = 10_000
export const MAX_FINITE_WORK = 20_000_000

export class EvaluationLimit extends Error {}

/** Shared over an entire finite proof, not reset for each assignment. */
export class EvaluationBudget {
	constructor(private remaining: number = MAX_FINITE_WORK) {}
	tick(cost = 1): void {
		this.remaining -= cost
		if (this.remaining < 0)
			throw new EvaluationLimit('Finite evaluation work limit exceeded')
	}
}

/** Lazy, deterministic Cartesian product. Never samples an infinite or oversized domain. */
export function finiteInputs(domains: Readonly<Record<string, ScalarDomain>>, maxCombinations = MAX_FINITE_COMBINATIONS): Iterable<RuntimeInputs> | undefined {
	const columns: [string, readonly Literal[]][] = []
	let count = 1
	for (const [name, domain] of Object.entries(domains)) {
		if (domain.type === 'boolean') {
			count *= 2
			if (count > maxCombinations)
				return undefined
			columns.push([name, [{ type: 'boolean', value: false }, { type: 'boolean', value: true }]])
		}
		else if (domain.type === 'enum') {
			count *= domain.values.length
			if (count > maxCombinations)
				return undefined
			columns.push([name, domain.values.map(value => ({ type: 'enum', value }))])
		}
		else {
			return undefined
		}
	}
	if (count > maxCombinations)
		return undefined
	return {
		* [Symbol.iterator]() {
			const position = columns.map(() => 0)
			for (let n = 0; n < count; n++) {
				yield Object.fromEntries(columns.map(([name, values], index) => [name, values[position[index]!]!]))
				for (let i = position.length - 1; i >= 0; i--) {
					position[i]! += 1
					if (position[i]! < columns[i]![1].length)
						break
					position[i] = 0
				}
			}
		},
	}
}
