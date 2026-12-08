import type { DecisionValue } from './evaluation-types'
import type { DecisionLiteral, DecisionScalarDomain } from './types'
import { describe, expect, it } from 'vitest'
import { belongs, checkInputs, checkOutput } from './runtime-values'

const boolean: DecisionScalarDomain = { type: 'boolean' }
const integer: DecisionScalarDomain = { type: 'integer' }
const number: DecisionScalarDomain = { type: 'number' }
const tag: DecisionScalarDomain = { type: 'enum', values: ['a', ''] }
const b = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
const i = (value: string): DecisionLiteral => ({ type: 'integer', value })
const n = (value: string): DecisionLiteral => ({ type: 'number', value })
const e = (value: string): DecisionLiteral => ({ type: 'enum', value })

describe('runtime domain boundaries', () => {
	it('distinguishes scalar domain membership without coercion', () => {
		const cases: [DecisionLiteral, boolean[]][] = [
			[b(false), [true, false, false, false]],
			[b(true), [true, false, false, false]],
			[i('0'), [false, true, true, false]],
			[n('-2.000'), [false, true, true, false]],
			[n('-0.2'), [false, false, true, false]],
			[e('a'), [false, false, false, true]],
			[e(''), [false, false, false, true]],
			[e('b'), [false, false, false, false]],
		]
		for (const [value, expected] of cases) {
			expect([boolean, integer, number, tag].map(domain => belongs(value, domain)))
				.toEqual(expected)
		}
	})
	it('rejects malformed input envelopes and literals at their specific source paths', () => {
		for (const raw of [null, undefined, [], false, 1, 'x']) {
			expect(checkInputs(raw, {}))
				.toEqual({ violation: { path: [], message: 'Expected an input record' } })
		}
		expect(checkInputs({}, { x: boolean }))
			.toEqual({ violation: { path: ['x'], message: 'Missing required input' } })
		expect(checkInputs({ extra: b(true) }, {}))
			.toEqual({ violation: { path: ['extra'], message: 'Unexpected input' } })
		const cases: [DecisionScalarDomain, unknown[]][] = [
			[number, [n('NaN'), n('1e2'), n(' 1'), n('1.'), n(''), n('1\n'), { type: 'number', value: 1 }, { type: 'unknown', value: '1' }, i('1.0'), { type: 'integer', value: 1 }]],
			[tag, [{ type: 'enum', value: true }, { type: 'enum', value: 1 }, e('b'), e('A')]],
			[boolean, [{ type: 'boolean', value: 'true' }, { type: 'boolean', value: 1 }, { type: 'boolean' }, { type: 'boolean', extra: true }, { type: 'boolean', value: true, extra: 1 }, null, [], true, { value: true }, e('a')]],
			[integer, [n('1.1'), i('01'), i('1\n'), i('1.0')]],
		]
		for (const [domain, values] of cases) {
			for (const value of values) {
				expect(checkInputs({ p: value }, { p: domain }))
					.toEqual({ violation: { path: ['p'], message: 'Input is not a valid member of the declared domain' } })
			}
		}
		const good = { n: n('-0.10'), i: n('2.00'), e: e(''), b: b(false) }
		expect(checkInputs(good, { n: number, i: integer, e: tag, b: boolean }))
			.toEqual({ inputs: good })
	})
	it('rejects missing, incompatible and extra output fields independently', () => {
		const domain = { type: 'record', fields: { x: integer, tag } } as const
		const record = (fields: Record<string, DecisionLiteral>): DecisionValue => ({ type: 'record', fields })
		expect(checkOutput(record({ x: i('2'), tag: e('a') }), domain))
			.toBeUndefined()
		expect(checkOutput(b(true), domain))
			.toEqual({ path: [], message: 'Expected a record output' })
		expect(checkOutput(record({}), integer))
			.toEqual({ path: [], message: 'Output is not a member of the declared domain' })
		expect(checkOutput(e('a'), boolean))
			.toEqual({ path: [], message: 'Output is not a member of the declared domain' })
		expect(checkOutput(record({ tag: e('a') }), domain))
			.toEqual({ path: ['x'], message: 'Output field is missing or outside the declared domain' })
		expect(checkOutput(record({ x: n('0.1'), tag: e('a') }), domain))
			.toEqual({ path: ['x'], message: 'Output field is missing or outside the declared domain' })
		expect(checkOutput(record({ x: i('1'), tag: e('b') }), domain))
			.toEqual({ path: ['tag'], message: 'Output field is missing or outside the declared domain' })
		expect(checkOutput(record({ x: i('1'), tag: e('a'), extra: b(true) }), domain))
			.toEqual({ path: ['extra'], message: 'Unexpected output field' })
		expect(checkOutput(record({}), { type: 'record', fields: {} }))
			.toBeUndefined()
	})
	it('does not accept a numeric literal whose spelling matches an enum member', () => {
		const digits: DecisionScalarDomain = { type: 'enum', values: ['1', 'a'] }
		expect(belongs(i('1'), digits))
			.toBe(false)
		expect(belongs(e('1'), digits))
			.toBe(true)
		expect(checkInputs({ x: i('1') }, { x: digits }))
			.toEqual({ violation: { path: ['x'], message: 'Input is not a valid member of the declared domain' } })
	})
})
