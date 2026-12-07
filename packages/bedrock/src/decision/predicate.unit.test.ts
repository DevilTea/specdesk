import type { DecisionExpression, DecisionLiteral, DecisionPredicate } from './types'
import { describe, expect, it } from 'vitest'
import { evaluatePredicate, predicateSteps } from './predicate'

const integer = (value: string): DecisionLiteral => ({ type: 'integer', value })
const bool = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
function resolve(expression: DecisionExpression): DecisionLiteral {
	if ('type' in expression)
		return expression
	throw new Error('unexpected demand')
}
const yes: DecisionPredicate = { op: 'eq', args: [bool(true), bool(true)] }
const no: DecisionPredicate = { op: 'eq', args: [bool(true), bool(false)] }
const poison: DecisionPredicate = { op: 'eq', args: [{ binding: 'poison' }, bool(true)] }

describe('predicate semantics', () => {
	it.each([
		['eq', false, true, false],
		['neq', true, false, true],
		['gt', false, false, true],
		['gte', false, true, true],
		['lt', true, false, false],
		['lte', true, true, false],
	] as const)('%s truth table', (op, less, equal, greater) => {
		expect(evaluatePredicate({ op, args: [integer('1'), integer('2')] }, resolve))
			.toBe(less)
		expect(evaluatePredicate({ op, args: [integer('2'), integer('2')] }, resolve))
			.toBe(equal)
		expect(evaluatePredicate({ op, args: [integer('3'), integer('2')] }, resolve))
			.toBe(greater)
	})
	it('short-circuits in declared order', () => {
		expect(evaluatePredicate({ op: 'all', args: [yes, no, poison] }, resolve))
			.toBe(false)
		expect(evaluatePredicate({ op: 'any', args: [no, yes, poison] }, resolve))
			.toBe(true)
		expect(() => evaluatePredicate({ op: 'all', args: [yes, poison, no] }, resolve))
			.toThrow('unexpected demand')
		expect(() => evaluatePredicate({ op: 'any', args: [no, poison, yes] }, resolve))
			.toThrow('unexpected demand')
	})
	it('handles membership, not and empty logical operators', () => {
		expect(evaluatePredicate({ op: 'all', args: [] }, resolve))
			.toBe(true)
		expect(evaluatePredicate({ op: 'any', args: [] }, resolve))
			.toBe(false)
		expect(evaluatePredicate({ op: 'not', args: [yes] }, resolve))
			.toBe(false)
		expect(evaluatePredicate({ op: 'not', args: [no] }, resolve))
			.toBe(true)
		expect(evaluatePredicate({ op: 'in', args: [integer('2'), [integer('1'), integer('2'), { binding: 'poison' }]] }, resolve))
			.toBe(true)
		expect(evaluatePredicate({ op: 'in', args: [integer('2'), [integer('1')]] }, resolve))
			.toBe(false)
		expect(evaluatePredicate({ op: 'in', args: [integer('2'), []] }, resolve))
			.toBe(false)
	})
	it('does not treat incompatible operands as a legal predicate', () => {
		expect(() => evaluatePredicate({ op: 'gt', args: [bool(true), bool(false)] }, resolve))
			.toThrow(TypeError)
		expect(() => evaluatePredicate({ op: 'eq', args: [integer('1'), bool(true)] }, resolve))
			.toThrow(TypeError)
	})
})

describe('predicate demand paths', () => {
	it('requests operands and emits nested predicate paths in execution order', () => {
		const pred: DecisionPredicate = { op: 'all', args: [
			{ op: 'not', args: [{ op: 'eq', args: [bool(true), bool(false)] }] },
			{ op: 'in', args: [integer('2'), [integer('1'), integer('2'), integer('3')]] },
		] }
		const observed: unknown[] = []
		const demanded: unknown[] = []
		const steps = predicateSteps(pred, ['constraints', 0], (p, path, value) => observed.push({ op: p.op, path, value }))
		let step = steps.next()
		while (!step.done) {
			demanded.push(step.value.path)
			step = steps.next(resolve(step.value.expression))
		}
		expect(step.value)
			.toBe(true)
		expect(demanded)
			.toEqual([
				['constraints', 0, 'args', 0, 'args', 0, 'args', 0],
				['constraints', 0, 'args', 0, 'args', 0, 'args', 1],
				['constraints', 0, 'args', 1, 'args', 0],
				['constraints', 0, 'args', 1, 'args', 1, 0],
				['constraints', 0, 'args', 1, 'args', 1, 1],
			])
		expect(observed)
			.toEqual([
				{ op: 'eq', path: ['constraints', 0, 'args', 0, 'args', 0], value: false },
				{ op: 'not', path: ['constraints', 0, 'args', 0], value: true },
				{ op: 'in', path: ['constraints', 0, 'args', 1], value: true },
				{ op: 'all', path: ['constraints', 0], value: true },
			])
	})
	it('rejects ordered comparisons with either operand nonnumeric', () => {
		for (const args of [[bool(true), integer('1')], [integer('1'), bool(true)]] as const) {
			expect(() => evaluatePredicate({ op: 'gt', args }, resolve))
				.toThrow('Ordering requires numeric operands')
		}
	})
})
