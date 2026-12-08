import Ajv2020 from 'ajv/dist/2020.js'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { orderDiscount } from '../../fixtures/decision/order-discount'
import { decisionSchema, defineDecision, evaluateDecision, inspectDecision } from './index'
import { InspectionLimit, readDefinition, snapshotJson } from './shape'

const validate = new Ajv2020({ strict: true })
	.compile(decisionSchema)
const minimal = { inputs: {}, output: { type: 'integer' }, entry: 'a', nodes: { a: { kind: 'result', value: { type: 'integer', value: '0' } } } }

describe('schema shape reader', () => {
	it('agrees with independent Ajv for representative valid and invalid definitions', () => {
		const cases = [
			minimal,
			orderDiscount,
			{ ...minimal, output: { type: 'enum', values: ['a', 'b'] } },
			{ ...minimal, output: { type: 'enum', values: ['a', 'a'] } },
			{ ...minimal, output: { type: 'enum', values: [] } },
			{ ...minimal, nodes: {} },
			{ ...minimal, extra: 0 },
			{ ...minimal, inputs: { '': { type: 'boolean' } } },
			{ ...minimal, nodes: { a: { kind: 'branch', cases: [], fallback: 'a' } } },
			{ ...minimal, nodes: { a: { kind: 'result', value: { type: 'integer', value: '1\n' } } } },
			{ ...minimal, constraints: [{ op: 'eq', args: [] }] },
			{ ...minimal, constraints: [{ op: 'all', args: [false] }] },
			{ ...minimal, constraints: [{ op: 'not', args: [{ op: 'all', args: [] }, { op: 'any', args: [] }] }] },
			{ ...minimal, nodes: { a: { kind: 'result', value: { type: 'boolean', value: 'true' } } } },
			{ ...minimal, nodes: { a: { kind: 'result', value: { type: 'bool', value: true } } } },
			{ ...minimal, entry: '' },
			{ ...minimal, entry: 0 },
		]
		for (const value of cases) {
			const result = readDefinition(value)
			expect('definition' in result)
				.toBe(validate(value))
			if ('diagnostic' in result) {
				expect(result.diagnostic)
					.toMatchObject({ code: 'SCHEMA_INVALID', severity: 'error', path: expect.any(Array) })
				expect(result.diagnostic.message.length)
					.toBeGreaterThan(0)
			}
		}
	})
	it('compares the schema interpreter against Ajv using generated field replacements', () => {
		const key = fc.constantFrom('inputs', 'output', 'entry', 'nodes', 'defs', 'bindings', 'constraints', 'assertions')
		fc.assert(fc.property(key, fc.jsonValue(), (name, value) => {
			const candidate = { ...minimal, [name]: value }
			expect('definition' in readDefinition(candidate))
				.toBe(validate(candidate))
		}), { numRuns: 2000, seed: 20261206 })
	})
	it('rejects non-JSON and exotic objects without invoking accessors', () => {
		let called = false
		const accessor = {
			...minimal,
			get extra() {
				called = true
				return 1
			},
		}
		expect(inspectDecision(accessor))
			.toMatchObject({ status: 'invalid', diagnostics: [{ code: 'JSON_INVALID', path: ['extra'] }] })
		expect(called)
			.toBe(false)
		for (const value of [undefined, 1n, Number.NaN, Infinity, new Date(), Symbol('x'), () => null, { ...minimal, extra: undefined }, { ...minimal, [Symbol('x')]: 1 }, { ...minimal, constraints: Array.from({ length: 2 }) }]) {
			expect(inspectDecision(value).status)
				.toBe('invalid')
		}
		const cyclic: Record<string, unknown> = {}
		cyclic.self = cyclic
		expect(inspectDecision(cyclic))
			.toMatchObject({ status: 'invalid', diagnostics: [{ code: 'JSON_INVALID', path: ['self'] }] })
		const nonEnumerable = Object.defineProperty({ ...minimal }, 'hidden', { value: 1 })
		expect(inspectDecision(nonEnumerable))
			.toMatchObject({ status: 'invalid', diagnostics: [{ code: 'JSON_INVALID' }] })
		const sparse: unknown[] = Array.from({ length: 2 })
		delete sparse[0]
		expect(inspectDecision({ ...minimal, constraints: sparse }).status)
			.toBe('invalid')
		const extra = Object.assign([1], { extra: 1 })
		expect(inspectDecision({ ...minimal, constraints: extra }).status)
			.toBe('invalid')
	})
	it('distinguishes exhausted inspection limits from invalid definitions', () => {
		let nested: unknown = {}
		for (let n = 0; n < 300; n++)
			nested = { child: nested }
		expect(inspectDecision(nested))
			.toMatchObject({ status: 'incomplete', diagnostics: [{ code: 'INSPECTION_LIMIT' }] })
	})
})

describe('jSON snapshot and schema diagnostic boundaries', () => {
	it('copies shared values rather than mistaking them for cycles and preserves JSON primitives', () => {
		const shared = Object.assign(Object.create(null), { yes: true, no: false, nil: null, count: 2, text: '' })
		const source = { first: shared, second: [shared] }
		const snapshot = snapshotJson(source) as typeof source
		expect(snapshot)
			.toEqual(source)
		expect(snapshot.first).not.toBe(shared)
		expect(snapshot.second[0]).not.toBe(snapshot.first)
		for (const value of [snapshot, snapshot.first, snapshot.second, snapshot.second[0]]) {
			expect(Object.isFrozen(value))
				.toBe(true)
		}
		shared.count = 3
		expect(snapshot.first.count)
			.toBe(2)
		expect(snapshot.second[0]!.count)
			.toBe(2)
	})
	it('rejects array accessors and hidden data with qualified error paths', () => {
		let called = false
		const accessor = [0]
		Object.defineProperty(accessor, 0, { enumerable: true, get() {
			called = true
			return 1
		} })
		const hidden = [0]
		Object.defineProperty(hidden, 0, { enumerable: false })
		for (const value of [accessor, hidden]) {
			expect(readDefinition({ ...minimal, constraints: value }))
				.toMatchObject({
					diagnostic: { code: 'JSON_INVALID', severity: 'error', path: ['constraints', 0], message: expect.any(String) },
				})
		}
		expect(called)
			.toBe(false)
		const nested = { ...minimal, extra: [undefined] }
		expect(readDefinition(nested))
			.toMatchObject({ diagnostic: { code: 'JSON_INVALID', path: ['extra', 0] } })
	})
	it('bounds depth and rejects huge sparse arrays before allocation', () => {
		let nested: unknown = null
		for (let index = 0; index < 256; index++)
			nested = { child: nested }
		expect(snapshotJson(nested))
			.toEqual(nested)
		expect(() => snapshotJson({ child: nested }))
			.toThrow(InspectionLimit)
		const excessive: unknown[] = []
		excessive.length = 1_000_000
		expect(() => snapshotJson(excessive))
			.toThrow(InspectionLimit)
	})
	it('returns nonempty schema diagnostics at the specific failing property', () => {
		const cases: [unknown, (string | number)[]][] = [
			[{ ...minimal, entry: '' }, ['entry']],
			[{ ...minimal, entry: 0 }, ['entry']],
			[{ ...minimal, extra: 0 }, ['extra']],
			[{ ...minimal, nodes: {} }, ['nodes']],
			[{ ...minimal, inputs: { '': { type: 'boolean' } } }, ['inputs', '']],
		]
		for (const [source, path] of cases) {
			const result = readDefinition(source)
			expect(result)
				.toMatchObject({ diagnostic: { code: 'SCHEMA_INVALID', severity: 'error', path } })
			if ('definition' in result)
				throw new Error('invalid fixture accepted')
			expect(result.diagnostic.message.length)
				.toBeGreaterThan(0)
		}
	})
})

describe('snapshot diagnostics and malformed schema variants', () => {
	it('keeps qualified, meaningful JSON errors for invalid primitives, sparse arrays, and object descriptors', () => {
		const cycle: Record<string, unknown> = {}
		cycle.self = cycle
		const sparse: unknown[] = []
		sparse.length = 2
		const disguisedHole = Object.assign(sparse, { extra: true, another: false })
		const nonEnumerable = Object.defineProperty({}, 'hidden', { value: 1 })
		const cases: [unknown, (string | number)[]][] = [
			[{ bad: Infinity }, ['bad']],
			[{ bad: undefined }, ['bad']],
			[{ bad: cycle }, ['bad', 'self']],
			[{ bad: disguisedHole }, ['bad', 0]],
			[{ bad: Object.assign([1], { extra: true }) }, ['bad']],
			[{ bad: new Date() }, ['bad']],
			[{ bad: { [Symbol('key')]: 1 } }, ['bad']],
			[{ bad: nonEnumerable }, ['bad', 'hidden']],
		]
		// 空陣列是合法的 JSON，但當成多餘的 definition 屬性是不合法的。
		for (const [source, path] of cases) {
			const result = readDefinition(source)
			expect(result)
				.toMatchObject({ diagnostic: { code: 'JSON_INVALID', severity: 'error', path } })
			if ('definition' in result)
				throw new Error('invalid JSON accepted')
			expect(result.diagnostic.message.length)
				.toBeGreaterThan(0)
		}
		expect(snapshotJson({ bad: [] }))
			.toEqual({ bad: [] })
	})
	it('converts unexpected object inspection failures into JSON_INVALID', () => {
		const source = new Proxy({}, {
			ownKeys() {
				throw new TypeError('fixture trap')
			},
		})
		expect(readDefinition(source))
			.toEqual({ diagnostic: { code: 'JSON_INVALID', severity: 'error', path: [], message: 'Unable to inspect supplied JSON value' } })
	})
	it('uses qualified, nonempty diagnostics for missing properties, invalid tuples and enum values', () => {
		const fixtures: [unknown, (string | number)[]][] = [
			[{ inputs: {}, output: { type: 'integer' }, nodes: minimal.nodes }, ['entry']],
			[{ ...minimal, nodes: { a: { kind: 'result' } } }, ['nodes', 'a', 'value']],
			[{ ...minimal, constraints: null }, ['constraints']],
			[{ ...minimal, constraints: [{ op: 'eq', args: [{ input: 'x' }] }] }, ['constraints', 0, 'args']],
			[{ ...minimal, constraints: [{ op: 'eq', args: [{ input: 'x' }, { input: 'x' }, { input: 'x' }] }] }, ['constraints', 0, 'args']],
			[{ ...minimal, output: { type: 'enum', values: ['duplicate', 'duplicate'] } }, ['output', 'values']],
			[{ ...minimal, output: { type: 'enum', values: [] } }, ['output', 'values']],
			[{ ...minimal, nodes: { a: { kind: 'result', value: { type: 'integer', value: 'bad' } } } }, ['nodes', 'a', 'value', 'value']],
		]
		for (const [source, path] of fixtures) {
			expect(validate(source))
				.toBe(false)
			const result = readDefinition(source)
			expect(result)
				.toMatchObject({ diagnostic: { code: 'SCHEMA_INVALID', severity: 'error', path } })
			if ('definition' in result)
				throw new Error('invalid fixture accepted')
			expect(result.diagnostic.message.length)
				.toBeGreaterThan(0)
		}
	})
})

describe('actionable schema failure reasons', () => {
	it('reports the kind of invalid JSON at its precise source path', () => {
		const cycle: Record<string, unknown> = {}
		cycle.self = cycle
		const sparse: unknown[] = []
		sparse.length = 1
		const fixtures = [
			[{ x: undefined }, ['x'], 'Expected a JSON value'],
			[{ x: cycle }, ['x', 'self'], 'Cyclic JSON value'],
			[{ x: sparse }, ['x'], 'Expected a dense JSON array without extra properties'],
			[{ x: new Date() }, ['x'], 'Expected a plain JSON object'],
			[{ x: { [Symbol('key')]: 0 } }, ['x'], 'JSON objects cannot have symbol keys'],
			[{ x: Object.defineProperty({}, 'hidden', { value: true }) }, ['x', 'hidden'], 'Expected an enumerable data property'],
		] as const
		for (const [source, path, message] of fixtures) {
			expect(readDefinition(source))
				.toEqual({ diagnostic: { code: 'JSON_INVALID', severity: 'error', path, message } })
		}
	})
	it('distinguishes missing properties, malformed values, and unexpected fields', () => {
		const fixtures = [
			[{ ...minimal, entry: '' }, ['entry'], 'String is too short'],
			[{ ...minimal, entry: 0 }, ['entry'], 'Expected a string'],
			[{ ...minimal, extra: true }, ['extra'], 'Unexpected property'],
			[{ ...minimal, nodes: {} }, ['nodes'], 'Too few properties'],
			[{ ...minimal, nodes: { a: { kind: 'result' } } }, ['nodes', 'a', 'value'], 'Missing required property'],
			[{ ...minimal, constraints: null }, ['constraints'], 'Expected an array'],
			[{ ...minimal, output: { type: 'enum', values: ['a', 'a'] } }, ['output', 'values'], 'Duplicate array item'],
			[{ ...minimal, output: { type: 'enum', values: [] } }, ['output', 'values'], 'Unexpected array length'],
			[{ ...minimal, nodes: { a: { kind: 'result', value: { type: 'integer', value: 'bad' } } } }, ['nodes', 'a', 'value', 'value'], 'String does not match the required pattern'],
		] as const
		for (const [source, path, message] of fixtures) {
			expect(readDefinition(source))
				.toEqual({ diagnostic: { code: 'SCHEMA_INVALID', severity: 'error', path, message } })
		}
	})
})

describe('schema variant selection and inspection budgets', () => {
	const result = (value: unknown) => ({ ...minimal, nodes: { a: { kind: 'result', value } } })
	it('checks every array item and every variant, including null values', () => {
		const fixtures = [
			// 第一個 constraint 合法；錯誤在第二個。
			[{ ...minimal, constraints: [{ op: 'all', args: [] }, { op: 'bogus', args: [] }] }, ['constraints', 1, 'op'], 'Unexpected enum member'],
			[result(null), ['nodes', 'a', 'value'], 'Expected an object'],
		] as const
		for (const [source, path, message] of fixtures) {
			expect(validate(source))
				.toBe(false)
			expect(readDefinition(source))
				.toEqual({ diagnostic: { code: 'SCHEMA_INVALID', severity: 'error', path, message } })
		}
	})
	it('prefers the deepest error among undiscriminated variants, but never over a discriminated variant', () => {
		// 沒有任何變體的 const 判別欄位相符：採用最深的錯誤，也就是 record 變體裡的欄位，
		// 而不是第一個變體（literal）在 value 這一層缺少 type 的錯誤。
		expect(readDefinition(result({ record: { a: { input: 5 } } })))
			.toEqual({ diagnostic: { code: 'SCHEMA_INVALID', severity: 'error', path: ['nodes', 'a', 'value', 'record', 'a', 'type'], message: 'Missing required property' } })
		// op: 'call' 選中 call 變體；即使 record 變體的錯誤更深，也回報 call 變體的錯誤。
		expect(readDefinition(result({ record: { a: { input: 5 } }, op: 'call', decision: 'd', args: {} })))
			.toEqual({ diagnostic: { code: 'SCHEMA_INVALID', severity: 'error', path: ['nodes', 'a', 'value', 'record'], message: 'Unexpected property' } })
	})
	it('names exhausted snapshot budgets in public input diagnostics', () => {
		const checked = defineDecision({ inputs: { x: { type: 'boolean' } }, output: { type: 'boolean' }, entry: 'a', nodes: { a: { kind: 'result', value: { input: 'x' } } } })
		if (!checked.valid)
			throw new Error(JSON.stringify(checked))
		let nested: unknown = null
		for (let index = 0; index < 257; index++)
			nested = { child: nested }
		const excessive: unknown[] = []
		excessive.length = 2_000_000
		for (const [x, message] of [[nested, 'JSON snapshot budget exhausted'], [excessive, 'Array snapshot budget exhausted']] as const) {
			expect(evaluateDecision(checked.data, { x }))
				.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_INSPECTION_LIMIT', path: ['inputs'], message }] })
		}
	})
	it('bounds schema interpretation work separately from snapshot work', () => {
		// 4 萬個比較的快照只有約 28 萬個 JSON 值，在快照的上限內；但每個運算元都要逐一比對
		// expression 的變體，檢查的工作量會超過上限，所以最後一個不合法的 constraint 不會被讀到。
		const operand = { input: 'x' }
		const constraints: unknown[] = Array.from({ length: 40_000 }, () => ({ op: 'eq', args: [operand, operand] }))
		constraints.push({ op: 'bogus', args: [] })
		const source = { ...minimal, constraints }
		expect(() => snapshotJson(source)).not.toThrow()
		expect(() => readDefinition(source))
			.toThrow(InspectionLimit)
		expect(inspectDecision(source))
			.toMatchObject({ status: 'incomplete', diagnostics: [{ code: 'INSPECTION_LIMIT' }] })
	}, 30_000)
})
