import Ajv2020 from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'
import { orderDiscount } from '../../fixtures/decision/order-discount'
import { decisionSchema } from './index'

const ajv = new Ajv2020({ strict: true, allErrors: true })
const validate = ajv.compile(decisionSchema)
const minimal = { inputs: {}, output: { type: 'integer' }, entry: 'a', nodes: { a: { kind: 'result', value: { type: 'integer', value: '0' } } } }

describe('draft definition schema', () => {
	it('accepts minimal and composed fixtures losslessly', () => {
		expect(validate(minimal))
			.toBe(true)
		expect(validate(orderDiscount))
			.toBe(true)
		expect(validate(JSON.parse(JSON.stringify(orderDiscount))))
			.toBe(true)
	})
	it.each([
		{ ...minimal, extra: true },
		{ ...minimal, output: { type: 'enum', values: ['x', 'x'] } },
		{ ...minimal, output: { type: 'enum', values: [] } },
		{ ...minimal, output: { type: 'record', fields: { nested: { type: 'record', fields: {} } } } },
		{ ...minimal, inputs: { x: { type: 'record', fields: {} } } },
		{ ...minimal, nodes: {} },
		{ ...minimal, nodes: { a: { kind: 'branch', cases: [], fallback: 'a' } } },
		{ ...minimal, constraints: [{ op: 'custom', args: [] }] },
		{ ...minimal, constraints: [{ op: 'eq', args: [] }] },
		{ ...minimal, constraints: [{ op: 'not', args: [{ op: 'all', args: [] }, { op: 'any', args: [] }] }] },
		{ ...minimal, nodes: { a: { kind: 'result', value: { type: 'integer', value: 0 } } } },
		{ ...minimal, nodes: { a: { kind: 'result', value: { type: 'integer', value: '1.0' } } } },
		{ ...minimal, nodes: { a: { kind: 'result', value: { type: 'number', value: '1\n' } } } },
		{ ...minimal, nodes: { a: { kind: 'result', value: { input: 'x', binding: 'y' } } } },
		{ ...minimal, nodes: { a: { kind: 'result', value: { type: 'boolean', value: 'true' } } } },
		{ ...minimal, nodes: { a: { kind: 'result', value: { type: 'enum', value: 1 } } } },
		{ ...minimal, output: { type: 'enum', values: [1] } },
	])('rejects malformed shape %#', (definition) => {
		expect(validate(definition))
			.toBe(false)
	})
	it('does not pretend structural/semantic checking is complete', () => {
		expect(validate({ ...minimal, entry: 'missing' }))
			.toBe(true)
		expect(validate({ ...minimal, nodes: { a: { kind: 'result', value: { binding: 'missing' } } } }))
			.toBe(true)
	})
})
