import type { DecisionInputs } from './evaluation-types'
import type { DecisionLiteral, DecisionScalarDomain } from './types'

/** 只有有限的純量值域，根輸入才能窮舉。 */
export const MAX_FINITE_COMBINATIONS = 10_000
export const MAX_FINITE_WORK = 20_000_000

export class EvaluationLimit extends Error {}

/** 整個有限證明共用，不會在每組指派重設。 */
export class EvaluationBudget {
	constructor(private remaining: number = MAX_FINITE_WORK) {}
	tick(cost = 1): void {
		this.remaining -= cost
		if (this.remaining < 0)
			throw new EvaluationLimit('Finite evaluation work limit exceeded')
	}
}

/** lazy、決定性的笛卡兒積。絕對不抽樣無限或過大的值域。 */
export function finiteInputs(domains: Readonly<Record<string, DecisionScalarDomain>>, maxCombinations = MAX_FINITE_COMBINATIONS): Iterable<DecisionInputs> | undefined {
	const columns: [string, readonly DecisionLiteral[]][] = []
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
