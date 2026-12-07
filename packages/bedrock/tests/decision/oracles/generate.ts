import type { Formula, SolverQuery, Term } from '../../../src/decision/solver-types'
import type { DecisionLiteral, DecisionScalarDomain } from '../../../src/decision/types'
import process from 'node:process'
import { solve } from '../../../src/decision/solver'

let state = 20261206
function random(max: number): number {
	state = (Math.imul(state, 1664525) + 1013904223) >>> 0
	return Math.floor(state / 2 ** 32 * max)
}
function pick<T>(array: readonly T[]): T {
	return array[random(array.length)]!
}
const numeric = (value: string): DecisionLiteral => ({ type: 'number', value })
const enumValue = (value: string): DecisionLiteral => ({ type: 'enum', value })
const boolean = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
const variable = (index: number): Term => ({ variable: index })
function signed(formula: Formula): Formula {
	return random(3) === 0 ? { op: 'not', arg: formula } : formula
}
for (let index = 0; index < 1500; index++) {
	const domains: DecisionScalarDomain[] = []
	const numerics: Term[] = ['-3.000001', '-1.5', '-1', '-0.00001', '0', '0.00001', '0.9999', '1', '1.5', '3', '999999999999999999999999999999.00000001'].map(numeric)
	const enums: Term[] = ['a', 'b', 'c', 'd', 'e'].map(enumValue)
	const bools: Term[] = [boolean(true), boolean(false)]
	const count = 1 + random(7)
	for (let i = 0; i < count; i++) {
		const kind = random(6)
		if (kind < 4) {
			domains.push({ type: kind < 2 ? 'integer' : 'number' })
			numerics.push(variable(i))
		}
		else if (kind === 4) {
			domains.push({ type: 'enum', values: ['a', 'b', 'c', 'd'].filter(() => random(3) !== 0)
				.concat('e') })
			enums.push(variable(i))
		}
		else {
			domains.push({ type: 'boolean' })
			bools.push(variable(i))
		}
	}
	function atom(): Formula {
		const kind = random(7)
		if (kind < 4)
			return signed({ op: pick(['eq', 'lt', 'lte'] as const), left: pick(numerics), right: pick(numerics) })
		if (kind === 4)
			return signed({ op: 'integral', term: pick(numerics) })
		if (kind === 5)
			return signed(random(2) === 0 ? { op: 'eq', left: pick(enums), right: pick(enums) } : { op: 'member', term: pick(enums), values: ['a', 'b', 'c', 'd', 'e'].filter(() => random(2) === 0) })
		return signed({ op: 'eq', left: pick(bools), right: pick(bools) })
	}
	const formula: Formula = { op: 'and', args: Array.from({ length: 2 + random(10) }, () => random(3) === 0 ? { op: 'or', args: Array.from({ length: 1 + random(3) }, atom) } : atom()) }
	const query: SolverQuery = { variables: domains, formula }
	process.stdout.write(`${JSON.stringify({ query, actual: solve(query) })}\n`)
}
