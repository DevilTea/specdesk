import type { DecisionLiteral, DecisionScalarDomain } from './types'

export type Term = DecisionLiteral | { variable: number }
export type Atom
	= | { op: 'eq' | 'lt' | 'lte', left: Term, right: Term }
		/** 值是 `10^-scale` 的整數倍（decimal、money 的格點）；沒有 scale 時是整數。 */
		| { op: 'integral', term: Term, scale?: number }
		| { op: 'member', term: Term, values: readonly string[] }
export type Formula = boolean | Atom | { op: 'and' | 'or', args: readonly Formula[] } | { op: 'not', arg: Formula }
export interface SolverQuery {
	variables: readonly DecisionScalarDomain[]
	formula: Formula
}
export type SolverResult
	= | { status: 'sat', witness: readonly DecisionLiteral[] }
		| { status: 'unsat' }
		| { status: 'unknown', reason: 'budget' }
export class SolverLimit extends Error {}
export class Budget {
	constructor(private remaining: number) {}
	tick(cost = 1): void {
		this.remaining -= cost
		if (this.remaining < 0)
			throw new SolverLimit('Solver work limit exceeded')
	}
}
export interface SignedAtom { atom: Atom, positive: boolean }
