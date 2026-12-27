import type { ExpressionShapeKind } from './shape'
import { describe, expect, it } from 'vitest'
import { defineExpression, getExpressionComparisons, getExpressionDependencies } from './definition'
import { evaluateExpression } from './evaluation'
import { proveExpression } from './proof'
import { checkExpressionShape } from './shape'

// 完整的 diagnostics（code、path、message）：呼叫端照 path 對回原始資料，照 message 顯示給人看，兩者都是契約的一部分。
function shape(input: unknown, kind: ExpressionShapeKind = 'definition', limits = {}) {
	const result = checkExpressionShape(input, kind, { limits })
	return result.valid ? 'valid' : result.diagnostics.map(item => `${item.code} ${JSON.stringify(item.path)} ${item.message}${item.severity === 'error' ? '' : ` (${item.severity})`}`)
}
function define(input: unknown, limits = {}) {
	const result = defineExpression(input, { limits })
	return result.valid ? 'valid' : result.diagnostics.map(item => `${item.code} ${JSON.stringify(item.path)} ${item.message}${item.severity === 'error' ? '' : ` (${item.severity})`}`)
}
const noun = (name: string) => ({ noun: name })
const int = (value: string) => ({ literal: { type: 'integer', value } })
const eq = (a: unknown, b: unknown) => ({ op: 'eq', args: [a, b] })

describe('type shapes', () => {
	it.each([
		[1, 'SHAPE_INVALID [] Expected a type'],
		[{ type: 1 }, 'SHAPE_INVALID [] Expected a type'],
		[{ type: 'boolean', extra: 1 }, 'SHAPE_INVALID [] Invalid boolean type'],
		[{ type: 'integer', scale: 0 }, 'SHAPE_INVALID [] Invalid integer type'],
		[{ type: 'integer', min: 'a' }, 'NUMBER_INVALID ["min"] Expected a decimal string'],
		[{ type: 'integer', max: 1 }, 'NUMBER_INVALID ["max"] Expected a decimal string'],
		[{ type: 'integer', min: '0.5' }, 'SCALE_MISMATCH ["min"] The bound has more fraction digits than the scale'],
		[{ type: 'integer', min: '2', max: '1' }, 'RANGE_INVALID [] min is greater than max'],
		[{ type: 'decimal' }, 'SHAPE_INVALID [] Invalid decimal type'],
		[{ type: 'decimal', scale: 19 }, 'SHAPE_INVALID ["scale"] Expected an integer scale from 0 to 18'],
		[{ type: 'decimal', scale: 1, min: '0.05' }, 'SCALE_MISMATCH ["min"] The bound has more fraction digits than the scale'],
		[{ type: 'decimal', scale: 1, max: '0.05' }, 'SCALE_MISMATCH ["max"] The bound has more fraction digits than the scale'],
		// 兩端不合法時不再比較大小。
		[{ type: 'decimal', scale: 1, min: '2', max: '1.55' }, 'SCALE_MISMATCH ["max"] The bound has more fraction digits than the scale'],
		[{ type: 'decimal', scale: 99, min: 'x' }, 'SHAPE_INVALID ["scale"] Expected an integer scale from 0 to 18'],
		[{ type: 'decimal', scale: 1, min: '0.15', unit: {} }, 'SCALE_MISMATCH ["min"] The bound has more fraction digits than the scale'],
		[{ type: 'money', currency: 'TWD' }, 'SHAPE_INVALID [] Invalid money type'],
		[{ type: 'money', currency: 'tw', scale: 0 }, 'SHAPE_INVALID ["currency"] Expected an ISO 4217 style currency code such as TWD'],
		[{ type: 'money', currency: 'TWD', scale: 20 }, 'SHAPE_INVALID ["scale"] Expected an integer scale from 0 to 18'],
		[{ type: 'money', currency: 'TWD', scale: 0, min: '1.5' }, 'SCALE_MISMATCH ["min"] The bound has more fraction digits than the scale'],
		[{ type: 'money', currency: 'TWD', scale: 0, unit: {} }, 'UNIT_INVALID ["unit"] A dimensionless value has no unit; omit it'],
		[{ type: 'money', currency: 'TWD', scale: 0, min: 'x', unit: {} }, 'NUMBER_INVALID ["min"] Expected a decimal string'],
		[{ type: 'integer', unit: { kg: 0 } }, 'UNIT_INVALID ["unit"] Exponents are nonzero integers: "kg"'],
		[{ type: 'enum', values: [] }, 'SHAPE_INVALID [] Invalid enum type'],
		[{ type: 'enum', values: ['a'], extra: 1 }, 'SHAPE_INVALID [] Invalid enum type'],
		[{ type: 'enum', values: 'a' }, 'SHAPE_INVALID [] Invalid enum type'],
		[{ type: 'enum', values: ['a', ''] }, 'SHAPE_INVALID [] Invalid enum type'],
		[{ type: 'list', fields: {} }, 'SHAPE_INVALID [] Expected a list with fields, an optional maxItems, an optional identity and an optional ordered'],
		[{ type: 'list', fields: [] }, 'SHAPE_INVALID [] Expected a list with fields, an optional maxItems, an optional identity and an optional ordered'],
		[{ type: 'list', fields: { a: { type: 'boolean' } }, maxItems: -1 }, 'SHAPE_INVALID [] Expected a list with fields, an optional maxItems, an optional identity and an optional ordered'],
		[{ type: 'list', fields: { a: { type: 'boolean' } }, maxItems: 1.5 }, 'SHAPE_INVALID [] Expected a list with fields, an optional maxItems, an optional identity and an optional ordered'],
		[{ type: 'list', fields: { a: { type: 'boolean' } }, extra: 1 }, 'SHAPE_INVALID [] Expected a list with fields, an optional maxItems, an optional identity and an optional ordered'],
		[{ type: 'list' }, 'SHAPE_INVALID [] Expected a list with fields, an optional maxItems, an optional identity and an optional ordered'],
		[{ type: 'enum', values: [' '] }, 'SHAPE_INVALID [] Invalid enum type'],
		[{ type: 'string' }, 'SHAPE_INVALID [] Invalid string type'],
	])('rejects the type %j', (input, expected) => {
		expect(shape(input, 'type'))
			.toEqual([expected])
	})

	it('checks both bounds before comparing them', () => {
		expect(shape({ type: 'decimal', scale: 1, min: 'x', max: '0.55' }, 'type'))
			.toEqual(['NUMBER_INVALID ["min"] Expected a decimal string', 'SCALE_MISMATCH ["max"] The bound has more fraction digits than the scale'])
		// 依數學上的值判斷（D369）：寫了結尾的零也在格點上。
		for (const input of [{ type: 'decimal', scale: 1, min: '0.50', max: '1.000' }, { type: 'integer', min: '-5.0', max: '7.00' }, { type: 'money', currency: 'TWD', scale: 0, max: '100.0' }]) {
			expect(shape(input, 'type'), JSON.stringify(input))
				.toBe('valid')
		}
		expect(shape({ type: 'integer', max: '9'.repeat(4) }, 'type', { maxDigits: 3 }))
			.toEqual(['DEFINITION_LIMIT [] The definition exceeds its node or depth limit (incomplete)'])
		expect(shape({ type: 'integer', min: '-999.0' }, 'type', { maxDigits: 3 }))
			.toEqual(['DEFINITION_LIMIT [] The definition exceeds its node or depth limit (incomplete)'])
		expect(shape({ type: 'integer', min: '-999' }, 'type', { maxDigits: 3 }))
			.toBe('valid')
	})

	it('accepts the boundaries of each rule', () => {
		for (const input of [{ type: 'integer', min: '1', max: '1' }, { type: 'decimal', scale: 2, min: '0.05', max: '0.5' }, { type: 'decimal', scale: 18 }, { type: 'decimal', scale: 0 }, { type: 'list', fields: { a: { type: 'boolean' } }, maxItems: 0 }, { type: 'money', currency: 'TWD', scale: 0, unit: { kg: -1 } }, { type: 'enum', values: ['a b'] }]) {
			expect(shape(input, 'type'), JSON.stringify(input))
				.toBe('valid')
		}
		expect(shape({ type: 'list', fields: { Bad: { type: 'boolean' }, ok: 1 } }, 'type'))
			.toEqual(['NAME_INVALID ["fields","Bad"] Field keys are camelCase identifiers', 'SHAPE_INVALID ["fields","ok"] Expected a type'])
	})
})

describe('literal and expression shapes', () => {
	it.each([
		[{ literal: 1 }, ['SHAPE_INVALID ["literal"] Expected a literal']],
		[{ literal: { value: true } }, ['SHAPE_INVALID ["literal"] Expected a literal']],
		[{ literal: { type: 'boolean', value: 'x' } }, ['SHAPE_INVALID ["literal"] Invalid boolean literal']],
		[{ literal: { type: 'boolean', value: true, extra: 1 } }, ['SHAPE_INVALID ["literal"] Invalid boolean literal']],
		[{ literal: { type: 'enum', value: 'a', unit: { kg: 1 } } }, ['SHAPE_INVALID ["literal"] Invalid enum literal']],
		[{ literal: { type: 'integer', value: '1.5' } }, ['NUMBER_INVALID ["literal","value"] Expected a decimal string']],
		[{ literal: { type: 'decimal', value: 'x' } }, ['NUMBER_INVALID ["literal","value"] Expected a decimal string']],
		[{ literal: { type: 'decimal', value: '1.5', currency: 'TWD' } }, ['SHAPE_INVALID ["literal"] Invalid decimal literal']],
		[{ literal: { type: 'money', value: '1' } }, ['SHAPE_INVALID ["literal"] Invalid money literal']],
		[{ literal: { type: 'money', currency: 'tw', value: '1' } }, ['SHAPE_INVALID ["literal"] Invalid money literal']],
		[{ literal: { type: 'money', currency: 'TWD', value: 1 } }, ['NUMBER_INVALID ["literal","value"] Expected a decimal string']],
		[{ literal: { type: 'integer', value: '1', unit: { kg: 0 } } }, ['UNIT_INVALID ["literal","unit"] Exponents are nonzero integers: "kg"']],
		[{ literal: { type: 'string', value: 'x' } }, ['SHAPE_INVALID ["literal"] Invalid string literal']],
		[1, ['SHAPE_INVALID [] Expected an expression']],
		[{ literal: { type: 'integer', value: '1' }, extra: 1 }, ['SHAPE_INVALID [] Unexpected fields next to literal']],
		[{ noun: 1 }, ['SHAPE_INVALID [] Expected { noun: <name> }']],
		[{ noun: 'a', extra: 1 }, ['SHAPE_INVALID [] Expected { noun: <name> }']],
		[{ formula: 1 }, ['SHAPE_INVALID [] Expected { formula: <name> }']],
		[{ field: 'x' }, ['FIELD_OUTSIDE_LIST [] field is only allowed inside sum, count, forall, exists, unionOver and intersectOver']],
		[{ op: 'add', args: [noun('a')] }, ['SHAPE_INVALID [] Unknown or malformed expression']],
		[{ op: 'sub', args: [noun('a'), 1] }, ['SHAPE_INVALID ["args",1] Expected an expression']],
		[{ op: 'add', args: [1, 2] }, ['SHAPE_INVALID ["args",0] Expected an expression', 'SHAPE_INVALID ["args",1] Expected an expression']],
		[{ op: 'mul', args: [noun('a'), 1], scale: 2 }, ['ROUNDING_REQUIRED [] Give both scale and rounding', 'SHAPE_INVALID ["args",1] Expected an expression']],
		[{ op: 'mul', args: [noun('a')] }, ['SHAPE_INVALID [] Unknown or malformed expression']],
		[{ op: 'mul', args: [noun('a'), noun('b')], extra: 1 }, ['SHAPE_INVALID [] Unknown or malformed expression']],
		[{ op: 'mul', args: [noun('a'), noun('b')], scale: 19, rounding: 'down' }, ['SHAPE_INVALID ["scale"] Expected an integer scale from 0 to 18']],
		[{ op: 'div', args: [noun('a'), noun('b')], scale: 2, rounding: 'sideways' }, ['SHAPE_INVALID ["rounding"] Unknown rounding mode']],
		[{ op: 'div', args: [noun('a'), noun('b')] }, ['ROUNDING_REQUIRED [] Give both scale and rounding']],
		[{ op: 'mul', args: [noun('a'), noun('b')], rounding: 'down' }, ['ROUNDING_REQUIRED [] Give both scale and rounding']],
		[{ op: 'round', arg: 1, scale: 0, rounding: 'up' }, ['SHAPE_INVALID ["arg"] Expected an expression']],
		[{ op: 'round', arg: noun('a'), scale: 0 }, ['SHAPE_INVALID [] Unknown or malformed expression']],
		[{ op: 'round', arg: noun('a'), scale: 0, rounding: 'x' }, ['SHAPE_INVALID ["rounding"] Unknown rounding mode']],
		[{ op: 'min', args: [] }, ['SHAPE_INVALID [] Unknown or malformed expression']],
		[{ op: 'max', args: [noun('a'), 1] }, ['SHAPE_INVALID ["args",1] Expected an expression']],
		[{ op: 'max', args: noun('a') }, ['SHAPE_INVALID [] Unknown or malformed expression']],
		[{ op: 'if', condition: 1, then: 1, else: 1 }, ['SHAPE_INVALID ["condition"] Expected a predicate', 'SHAPE_INVALID ["then"] Expected an expression', 'SHAPE_INVALID ["else"] Expected an expression']],
		[{ op: 'if', condition: eq(noun('a'), noun('b')), then: noun('a') }, ['SHAPE_INVALID [] Unknown or malformed expression']],
		[{ op: 'sum', list: 1, of: noun('a') }, ['SHAPE_INVALID ["list"] Expected the name of a list noun, { noun: <record noun>, follow: [<field>, ...] } for a list inside a record, { formula: <list formula> } for the list a formula gives, or { field: <list field>, of: <item> } for a list inside an item']],
		[{ op: 'sum', list: 'l', of: 1, where: 1 }, ['SHAPE_INVALID ["where"] Expected a predicate', 'SHAPE_INVALID ["of"] Expected an expression']],
		[{ op: 'sum', list: 'l', of: { op: 'sum', list: 'm', of: { field: 'x' } } }, ['UNKNOWN_ITEM ["of","of"] More than one item is in reach here; name each with as on its operator, and say which one this field belongs to with of']],
		[{ op: 'sum', list: 'l', of: { field: 'x' }, where: { op: 'all', args: [{ predicate: 'p' }] } }, ['FIELD_OUTSIDE_LIST ["where","args",0] A named predicate cannot be used inside sum, count, forall, exists, unionOver or intersectOver']],
		[{ op: 'pow' }, ['SHAPE_INVALID [] Unknown or malformed expression']],
	])('rejects the expression %j', (input, expected) => {
		expect(shape(input, 'expression'))
			.toEqual(expected)
	})

	it('allows fields anywhere inside sum, including if, comparisons and named references around it', () => {
		expect(shape({ op: 'sum', list: 'l', of: { op: 'if', condition: { op: 'not', args: [{ op: 'in', args: [{ field: 'a' }, [{ field: 'b' }]] }] }, then: { op: 'round', arg: { field: 'a' }, scale: 0, rounding: 'up' }, else: { op: 'max', args: [{ field: 'b' }, { formula: 'f' }] } } }, 'expression'))
			.toBe('valid')
		expect(shape({ op: 'mul', args: [noun('a'), noun('b')] }, 'expression'))
			.toBe('valid')
		expect(shape({ op: 'mul', args: [noun('a'), noun('b')], scale: 0, rounding: 'floor' }, 'expression'))
			.toBe('valid')
		expect(shape({ literal: { type: 'decimal', value: '-1.23' } }, 'expression', { maxDigits: 3 }))
			.toBe('valid')
		expect(shape({ literal: { type: 'decimal', value: '1.234' } }, 'expression', { maxDigits: 3 }))
			.toEqual(['DEFINITION_LIMIT [] The definition exceeds its node or depth limit (incomplete)'])
	})
})

describe('predicate shapes', () => {
	it.each([
		[1, ['SHAPE_INVALID [] Expected a predicate']],
		[{ predicate: 1 }, ['SHAPE_INVALID [] Expected { predicate: <name> }']],
		[{ predicate: 'p', extra: 1 }, ['SHAPE_INVALID [] Expected { predicate: <name> }']],
		[{ op: 'gt', args: [1, noun('a')] }, ['SHAPE_INVALID ["args",0] Expected an expression']],
		[{ op: 'gt', args: [noun('a')] }, ['SHAPE_INVALID [] Unknown or malformed predicate']],
		[{ op: 'lte', args: [noun('a'), noun('b')], extra: 1 }, ['SHAPE_INVALID [] Unknown or malformed predicate']],
		[{ op: 'in', args: [1, [2]] }, ['SHAPE_INVALID ["args",0] Expected an expression', 'SHAPE_INVALID ["args",1,0] Expected an expression']],
		[{ op: 'in', args: [noun('a'), []] }, ['SHAPE_INVALID [] Unknown or malformed predicate']],
		[{ op: 'in', args: [noun('a'), noun('b')] }, ['SHAPE_INVALID [] Unknown or malformed predicate']],
		[{ op: 'in', args: [noun('a')] }, ['SHAPE_INVALID [] Unknown or malformed predicate']],
		[{ op: 'all', args: [1] }, ['SHAPE_INVALID ["args",0] Expected a predicate']],
		[{ op: 'any', args: [] }, ['SHAPE_INVALID [] Unknown or malformed predicate']],
		[{ op: 'all', args: [eq(noun('a'), noun('b'))], extra: 1 }, ['SHAPE_INVALID [] Unknown or malformed predicate']],
		[{ op: 'any', args: eq(noun('a'), noun('b')) }, ['SHAPE_INVALID [] Unknown or malformed predicate']],
		[{ op: 'not', args: [1] }, ['SHAPE_INVALID ["args",0] Expected a predicate']],
		[{ op: 'not', args: [eq(noun('a'), noun('b')), eq(noun('a'), noun('b'))] }, ['SHAPE_INVALID [] Unknown or malformed predicate']],
		[{ op: 'not', args: [eq(noun('a'), noun('b'))], extra: 1 }, ['SHAPE_INVALID [] Unknown or malformed predicate']],
		[{ op: 'not', args: eq(noun('a'), noun('b')) }, ['SHAPE_INVALID [] Unknown or malformed predicate']],
		[{ op: 'xor', args: [] }, ['SHAPE_INVALID [] Unknown or malformed predicate']],
		[{ op: 1, args: [noun('a'), noun('b')] }, ['SHAPE_INVALID [] Unknown or malformed predicate']],
	])('rejects the predicate %j', (input, expected) => {
		expect(shape(input, 'predicate'))
			.toEqual(expected)
	})
})

describe('limits', () => {
	// 每個巢狀的位置各自多一層：剛好在上限時合法，少一層就是 DEFINITION_LIMIT。
	const leaf = noun('a')
	it.each([
		['add arguments', { op: 'add', args: [{ op: 'add', args: [leaf, leaf] }, leaf] }, 'expression', 3],
		['mul arguments', { op: 'mul', args: [leaf, { op: 'mul', args: [leaf, leaf] }] }, 'expression', 3],
		['round argument', { op: 'round', arg: { op: 'round', arg: leaf, scale: 0, rounding: 'up' }, scale: 0, rounding: 'up' }, 'expression', 3],
		['min arguments', { op: 'min', args: [{ op: 'max', args: [leaf] }] }, 'expression', 3],
		['if condition', { op: 'if', condition: eq(leaf, leaf), then: leaf, else: leaf }, 'expression', 3],
		['if branches', { op: 'if', condition: { predicate: 'p' }, then: { op: 'add', args: [leaf, leaf] }, else: leaf }, 'expression', 3],
		['if else', { op: 'if', condition: { predicate: 'p' }, then: leaf, else: { op: 'add', args: [leaf, leaf] } }, 'expression', 3],
		['sum where', { op: 'sum', list: 'l', of: { field: 'x' }, where: eq({ field: 'x' }, leaf) }, 'expression', 3],
		['sum of', { op: 'sum', list: 'l', of: { op: 'add', args: [{ field: 'x' }, leaf] } }, 'expression', 3],
		['count where', { op: 'count', list: 'l', where: eq({ field: 'x' }, leaf) }, 'expression', 3],
		['unionOver of', { op: 'unionOver', list: 'l', of: { op: 'union', args: [{ field: 's' }, { field: 's' }] } }, 'expression', 3],
		['intersectOver of', { op: 'intersectOver', list: 'l', of: { op: 'union', args: [{ field: 's' }, { field: 's' }] } }, 'expression', 3],
		['forall holds', { op: 'forall', list: 'l', holds: eq({ field: 'x' }, leaf) }, 'predicate', 3],
		['exists holds', { op: 'exists', list: 'l', holds: eq({ field: 'x' }, leaf) }, 'predicate', 3],
		['comparison arguments', eq(leaf, leaf), 'predicate', 2],
		['in options', { op: 'in', args: [leaf, [{ op: 'add', args: [leaf, leaf] }]] }, 'predicate', 3],
		['all arguments', { op: 'all', args: [{ op: 'any', args: [eq(leaf, leaf)] }] }, 'predicate', 4],
		['not argument', { op: 'not', args: [{ op: 'not', args: [eq(leaf, leaf)] }] }, 'predicate', 4],
		['formula root', { nouns: {}, formulas: { f: { type: { type: 'integer' }, expression: { op: 'add', args: [leaf, leaf] } } } }, 'definition', 2],
		['predicate root', { nouns: {}, predicates: { p: { predicate: eq(leaf, leaf) } } }, 'definition', 2],
	] as const)('counts the depth through %s', (_label, input, kind, depth) => {
		expect(shape(input, kind, { maxDepth: depth }))
			.toBe('valid')
		expect(shape(input, kind, { maxDepth: depth - 1 }))
			.toEqual(['DEFINITION_LIMIT [] The definition exceeds its node or depth limit (incomplete)'])
	})

	it('counts every node against maxNodes and every JSON value against the snapshot budget', () => {
		const input = { op: 'add', args: [leaf, { op: 'add', args: [leaf, leaf] }] }
		expect(shape(input, 'expression', { maxNodes: 5 }))
			.toBe('valid')
		expect(shape(input, 'expression', { maxNodes: 4 }))
			.toEqual(['DEFINITION_LIMIT [] The definition exceeds its node or depth limit (incomplete)'])
		// 快照的預算是 maxNodes × 8：8 個 JSON 值剛好用完，9 個就超過。
		expect(shape([1, 2, 3, 4, 5, 6, 7], 'expression', { maxNodes: 1 }))
			.toEqual(['SHAPE_INVALID [] Expected an expression'])
		expect(shape([1, 2, 3, 4, 5, 6, 7, 8], 'expression', { maxNodes: 1 }))
			.toEqual(['DEFINITION_LIMIT [] The definition exceeds its size limit (incomplete)'])
		expect(() => checkExpressionShape({}, 'type', { limits: { maxDepth: 1.5 } }))
			.toThrow('Invalid expression limit: maxDepth.')
	})
})

describe('jSON data', () => {
	it('accepts only plain, dense and acyclic JSON', () => {
		const symbol = Symbol('s')
		const sparse = [noun('a'), noun('b')]
		delete (sparse as unknown[])[0]
		const extra = Object.assign([noun('a'), noun('b')], { more: 1 })
		const hidden = Object.defineProperty({ noun: 'a' }, 'secret', { value: 1, enumerable: false })
		const cyclic: Record<string, unknown> = { op: 'add' }
		cyclic.args = [cyclic, cyclic]
		const cases: [unknown, string[]][] = [
			[{ op: 'add', args: sparse }, ['JSON_INVALID ["args"] Expected a dense JSON array']],
			[{ op: 'add', args: extra }, ['JSON_INVALID ["args"] Expected a dense JSON array']],
			[{ op: 'add', args: [new Date(0), noun('b')] }, ['JSON_INVALID ["args",0] Expected a plain JSON object']],
			[{ noun: 'a', [symbol]: 1 }, ['JSON_INVALID ["Symbol(s)"] Expected an enumerable data property with a string key']],
			[hidden, ['JSON_INVALID ["secret"] Expected an enumerable data property with a string key']],
			[{ noun: () => 'a' }, ['JSON_INVALID ["noun"] Expected plain, acyclic JSON data']],
			[{ literal: { type: 'integer', value: Number.NaN } }, ['JSON_INVALID ["literal","value"] Expected plain, acyclic JSON data']],
			[{ literal: { type: 'integer', value: 1n } }, ['JSON_INVALID ["literal","value"] Expected plain, acyclic JSON data']],
			[cyclic, ['JSON_INVALID ["args",0] Expected plain, acyclic JSON data', 'JSON_INVALID ["args",1] Expected plain, acyclic JSON data']],
		]
		for (const [input, expected] of cases) {
			expect(shape(input, 'expression'), JSON.stringify(expected))
				.toEqual(expected)
		}
		// 同一個物件出現在兩個位置（不是循環）可以；null prototype 的物件也可以。
		const shared = noun('a')
		expect(shape({ op: 'add', args: [shared, shared] }, 'expression'))
			.toBe('valid')
		expect(shape(Object.assign(Object.create(null), { noun: 'a' }), 'expression'))
			.toBe('valid')
		expect(shape({ literal: { type: 'decimal', value: '1' } }, 'expression'))
			.toBe('valid')
		expect(shape({ literal: { type: 'integer', value: 1 } }, 'expression'))
			.toEqual(['NUMBER_INVALID ["literal","value"] Expected a decimal string'])
	})
})

describe('definition shapes', () => {
	it('reports names, entries and descriptions with their paths', () => {
		expect(shape({ nouns: { a: { type: { type: 'boolean' }, description: 1 } }, formulas: { f: { type: { type: 'integer' }, expression: int('1'), description: 1 } }, predicates: { p: { predicate: eq(noun('a'), noun('a')), description: 1 } } }))
			.toEqual([
				'SHAPE_INVALID ["nouns","a"] Expected { type, identitiesOf?, description? }',
				'SHAPE_INVALID ["formulas","f"] Expected { type, expression, description? }',
				'SHAPE_INVALID ["predicates","p"] Expected { predicate, description? }',
			])
		expect(shape({ nouns: { a: { type: { type: 'boolean' }, description: 'ok' } }, formulas: { f: { type: { type: 'integer' }, expression: int('1'), description: 'ok' } }, predicates: { p: { predicate: eq(noun('a'), noun('a')), description: 'ok' } } }))
			.toBe('valid')
		expect(shape({ nouns: { a: { type: { type: 'boolean' } }, A: { type: { type: 'boolean' } } }, formulas: { a: { type: { type: 'integer' }, expression: int('1') }, b: { type: 1, expression: 1 } }, predicates: { a: { predicate: 1 } } }))
			.toEqual([
				'NAME_INVALID ["nouns","A"] Names are camelCase identifiers',
				'NAME_INVALID ["formulas","a"] a is already used in nouns; nouns, formulas and predicates share one namespace',
				'NAME_INVALID ["predicates","a"] a is already used in formulas; nouns, formulas and predicates share one namespace',
				'SHAPE_INVALID ["formulas","b","type"] Expected a type',
				'SHAPE_INVALID ["formulas","b","expression"] Expected an expression',
				'SHAPE_INVALID ["predicates","a","predicate"] Expected a predicate',
			])
		for (const input of [1, [], { nouns: 1 }, { nouns: {}, extra: 1 }, { nouns: {}, formulas: 1 }, { nouns: {}, predicates: [] }, {}]) {
			expect(shape(input), JSON.stringify(input))
				.toEqual(['SHAPE_INVALID [] Expected { nouns, formulas?, predicates?, properties? }'])
		}
	})
})

describe('type checking diagnostics', () => {
	const nouns = {
		count: { type: { type: 'integer' } },
		rate: { type: { type: 'decimal', scale: 3 } },
		whole: { type: { type: 'decimal', scale: 0 } },
		fine: { type: { type: 'decimal', scale: 1 } },
		twd: { type: { type: 'money', currency: 'TWD', scale: 0 } },
		usd: { type: { type: 'money', currency: 'USD', scale: 2 } },
		flag: { type: { type: 'boolean' } },
		level: { type: { type: 'enum', values: ['a', 'b'] } },
		lines: { type: { type: 'list', fields: { amount: { type: 'integer' } } } },
	}
	const formula = (type: unknown, expression: unknown) => define({ nouns, formulas: { f: { type, expression } } })
	const integer = { type: 'integer' }
	const at = (...path: (string | number)[]) => JSON.stringify(['formulas', 'f', 'expression', ...path])

	it('reports references with their names and paths', () => {
		expect(formula(integer, noun('missing')))
			.toEqual([`UNKNOWN_NOUN ${at()} Unknown noun "missing"`])
		expect(formula(integer, { formula: 'missing' }))
			.toEqual([`UNKNOWN_FORMULA ${at()} Unknown formula "missing"`])
		expect(formula(integer, noun('lines')))
			.toEqual([`TYPE_MISMATCH ${at()} lines is a list; read its items with sum, count, forall, exists, unionOver and intersectOver`])
		expect(formula(integer, { op: 'sum', list: 'missing', of: { field: 'amount' } }))
			.toEqual([`UNKNOWN_NOUN ${at('list')} Unknown noun "missing"`])
		expect(formula(integer, { op: 'sum', list: 'count', of: { field: 'amount' } }))
			.toEqual([`TYPE_MISMATCH ${at('list')} count is not a list`])
		expect(formula(integer, { op: 'sum', list: 'lines', of: { field: 'nope' } }))
			.toEqual([`UNKNOWN_FIELD ${at('of')} Unknown field "nope"`])
		expect(formula(integer, { op: 'sum', list: 'lines', of: { field: 'amount' }, where: eq({ field: 'amount' }, noun('flag')) }))
			.toEqual([`TYPE_MISMATCH ${at('where')} Cannot compare integer with boolean`])
		expect(formula(integer, { op: 'sum', list: 'lines', of: noun('flag') }))
			.toEqual([`TYPE_MISMATCH ${at('of')} Expected a number, found boolean`])
		expect(define({ nouns, predicates: { p: { predicate: { predicate: 'missing' } } } }))
			.toEqual(['UNKNOWN_PREDICATE ["predicates","p","predicate"] Unknown predicate "missing"'])
		expect(define({ nouns, predicates: { p: { predicate: { predicate: 'q' } }, q: { predicate: { predicate: 'p' } } } }))
			.toEqual(['REFERENCE_CYCLE ["predicates","p"] p is part of a reference cycle', 'REFERENCE_CYCLE ["predicates","q"] q is part of a reference cycle'])
	})

	it('reports operand types at the operand', () => {
		expect(formula(integer, { op: 'add', args: [noun('count'), noun('flag')] }))
			.toEqual([`TYPE_MISMATCH ${at('args', 1)} Expected a number, found boolean`])
		expect(formula(integer, { op: 'sub', args: [noun('level'), noun('count')] }))
			.toEqual([`TYPE_MISMATCH ${at('args', 0)} Expected a number, found enum`])
		expect(formula(integer, { op: 'mul', args: [noun('count'), noun('flag')] }))
			.toEqual([`TYPE_MISMATCH ${at('args', 1)} Expected a number, found boolean`])
		expect(formula(integer, { op: 'div', args: [noun('flag'), noun('count')], scale: 0, rounding: 'down' }))
			.toEqual([`TYPE_MISMATCH ${at('args', 0)} Expected a number, found boolean`])
		expect(formula(integer, { op: 'round', arg: noun('level'), scale: 0, rounding: 'down' }))
			.toEqual([`TYPE_MISMATCH ${at('arg')} Expected a number, found enum`])
		expect(formula(integer, { op: 'max', args: [noun('count'), noun('flag')] }))
			.toEqual([`TYPE_MISMATCH ${at('args', 1)} Expected a number, found boolean`])
		expect(formula(integer, { op: 'if', condition: eq(noun('level'), noun('count')), then: noun('count'), else: noun('count') }))
			.toEqual([`TYPE_MISMATCH ${at('condition')} Cannot compare enum with integer`])
		expect(formula(integer, { op: 'if', condition: { op: 'not', args: [{ op: 'gt', args: [noun('level'), noun('level')] }] }, then: noun('count'), else: noun('count') }))
			.toEqual([`TYPE_MISMATCH ${at('condition', 'args', 0)} Cannot order enum and enum`])
		expect(formula(integer, { op: 'if', condition: { op: 'in', args: [noun('level'), [{ literal: { type: 'enum', value: 'a' } }, noun('flag')]] }, then: noun('count'), else: noun('count') }))
			.toEqual([`TYPE_MISMATCH ${at('condition', 'args', 1, 1)} Cannot compare enum with boolean`])
		expect(formula(integer, { op: 'if', condition: { op: 'in', args: [noun('missing'), [noun('flag')]] }, then: noun('count'), else: noun('count') }))
			.toEqual([`UNKNOWN_NOUN ${at('condition', 'args', 0)} Unknown noun "missing"`])
		expect(formula(integer, { op: 'if', condition: { op: 'in', args: [noun('flag'), [noun('missing')]] }, then: noun('count'), else: noun('count') }))
			.toEqual([`UNKNOWN_NOUN ${at('condition', 'args', 1, 0)} Unknown noun "missing"`])
		expect(formula(integer, { op: 'if', condition: eq(noun('flag'), noun('flag')), then: noun('missing'), else: noun('nope') }))
			.toEqual([`UNKNOWN_NOUN ${at('then')} Unknown noun "missing"`, `UNKNOWN_NOUN ${at('else')} Unknown noun "nope"`])
		expect(formula(integer, { op: 'if', condition: eq(noun('flag'), noun('flag')), then: noun('count'), else: noun('flag') }))
			.toEqual([`TYPE_MISMATCH ${at()} Cannot combine integer with boolean`])
		expect(formula({ type: 'boolean' }, { op: 'if', condition: eq(noun('flag'), noun('flag')), then: noun('level'), else: noun('flag') }))
			.toEqual([`TYPE_MISMATCH ${at()} Cannot combine enum with boolean`])
		expect(formula({ type: 'boolean' }, { op: 'if', condition: eq(noun('flag'), noun('flag')), then: noun('flag'), else: noun('level') }))
			.toEqual([`TYPE_MISMATCH ${at()} Cannot combine boolean with enum`])
		expect(formula(integer, { op: 'if', condition: eq(noun('flag'), noun('level')), then: noun('count'), else: noun('missing') }))
			.toEqual([`TYPE_MISMATCH ${at('condition')} Cannot compare boolean with enum`, `UNKNOWN_NOUN ${at('else')} Unknown noun "missing"`])
	})

	it('reports money rules with both currencies', () => {
		expect(formula({ type: 'money', currency: 'TWD', scale: 0 }, { op: 'mul', args: [noun('twd'), noun('twd')] }))
			.toEqual([`TYPE_MISMATCH ${at()} Cannot multiply money by money`])
		expect(formula({ type: 'money', currency: 'TWD', scale: 0 }, { op: 'div', args: [noun('count'), noun('twd')], scale: 0, rounding: 'down' }))
			.toEqual([`TYPE_MISMATCH ${at()} Cannot divide a number by money`])
		expect(formula({ type: 'decimal', scale: 2 }, { op: 'div', args: [noun('twd'), noun('usd')], scale: 2, rounding: 'down' }))
			.toEqual([`CURRENCY_MISMATCH ${at()} Cannot combine money TWD with money USD`])
		expect(formula({ type: 'decimal', scale: 2 }, noun('twd')))
			.toEqual(['CURRENCY_MISMATCH ["formulas","f"] Cannot combine money TWD with decimal'])
		// 同幣別相除，幣別抵銷；金額除以數值仍是同幣別。
		expect(formula({ type: 'decimal', scale: 2 }, { op: 'div', args: [noun('twd'), noun('twd')], scale: 2, rounding: 'down' }))
			.toBe('valid')
		expect(formula({ type: 'money', currency: 'TWD', scale: 0 }, { op: 'div', args: [noun('twd'), noun('count')], scale: 0, rounding: 'down' }))
			.toBe('valid')
		expect(formula({ type: 'money', currency: 'TWD', scale: 0 }, { op: 'mul', args: [noun('count'), noun('twd')] }))
			.toBe('valid')
		expect(formula({ type: 'money', currency: 'TWD', scale: 0 }, { op: 'round', arg: noun('twd'), scale: 0, rounding: 'down' }))
			.toBe('valid')
		expect(formula(integer, { op: 'round', arg: noun('twd'), scale: 0, rounding: 'down' }))
			.toEqual(['CURRENCY_MISMATCH ["formulas","f"] Cannot combine money TWD with integer'])
	})

	it('infers integers and scales the way the formula declarations need', () => {
		// integer：兩個整數相加減、相乘，明確給了 scale 0，或 round 到 0。
		for (const expression of [{ op: 'add', args: [noun('count'), int('1')] }, { op: 'mul', args: [noun('count'), noun('count')] }, { op: 'mul', args: [noun('rate'), noun('rate')], scale: 0, rounding: 'down' }, { op: 'round', arg: noun('rate'), scale: 0, rounding: 'down' }, { op: 'max', args: [noun('count'), int('3')] }, { op: 'div', args: [noun('count'), noun('count')], scale: 0, rounding: 'down' }]) {
			expect(formula(integer, expression), JSON.stringify(expression))
				.toBe('valid')
		}
		for (const expression of [{ op: 'add', args: [noun('count'), noun('whole')] }, { op: 'mul', args: [noun('count'), noun('whole')] }, { op: 'max', args: [noun('count'), noun('whole')] }, { op: 'round', arg: noun('rate'), scale: 1, rounding: 'down' }, { op: 'if', condition: eq(noun('flag'), noun('flag')), then: noun('count'), else: noun('whole') }]) {
			expect(formula(integer, expression), JSON.stringify(expression))
				.toEqual(['TYPE_MISMATCH ["formulas","f"] The expression is not an integer; round it to scale 0'])
		}
		// scale：加減、min、max、if 取兩邊較細的；乘法相加。
		for (const expression of [{ op: 'add', args: [noun('fine'), noun('rate')] }, { op: 'max', args: [noun('fine'), noun('rate')] }, { op: 'if', condition: eq(noun('flag'), noun('flag')), then: noun('rate'), else: noun('fine') }, { op: 'mul', args: [noun('fine'), noun('fine')] }]) {
			expect(formula({ type: 'decimal', scale: 1 }, expression), JSON.stringify(expression))
				.toEqual([expression.op === 'mul' ? 'SCALE_MISMATCH ["formulas","f"] The expression has 2 fraction digits but the formula declares 1; use round' : 'SCALE_MISMATCH ["formulas","f"] The expression has 3 fraction digits but the formula declares 1; use round'])
		}
		expect(formula({ type: 'decimal', scale: 3 }, { op: 'add', args: [noun('fine'), noun('rate')] }))
			.toBe('valid')
	})

	it('checks enums and kinds against the declaration', () => {
		const enumType = { type: 'enum', values: ['a'] }
		expect(formula(enumType, { op: 'if', condition: eq(noun('flag'), noun('flag')), then: { literal: { type: 'enum', value: 'b' } }, else: { literal: { type: 'enum', value: 'c' } } }))
			.toEqual(['TYPE_MISMATCH ["formulas","f"] Values not in the declared enum: b, c'])
		expect(formula(enumType, { literal: { type: 'enum', value: 'b' } }))
			.toEqual(['TYPE_MISMATCH ["formulas","f"] Values not in the declared enum: b'])
		expect(formula(enumType, { literal: { type: 'enum', value: 'a' } }))
			.toBe('valid')
		expect(formula(integer, noun('flag')))
			.toEqual(['TYPE_MISMATCH ["formulas","f"] The expression is boolean but the formula declares integer'])
		expect(formula({ type: 'boolean' }, noun('level')))
			.toEqual(['TYPE_MISMATCH ["formulas","f"] The expression is enum but the formula declares boolean'])
		expect(formula({ type: 'boolean' }, { op: 'if', condition: eq(noun('flag'), noun('flag')), then: noun('flag'), else: { literal: { type: 'boolean', value: false } } }))
			.toBe('valid')
		expect(formula(enumType, noun('count')))
			.toEqual(['TYPE_MISMATCH ["formulas","f"] The expression is integer but the formula declares enum'])
		expect(formula({ type: 'decimal', scale: 0 }, noun('level')))
			.toEqual(['TYPE_MISMATCH ["formulas","f"] The expression is enum but the formula declares decimal'])
	})

	it('checks a shared predicate once and reports its error once', () => {
		const result = define({ nouns, predicates: { bad: { predicate: { op: 'gt', args: [noun('flag'), noun('flag')] } }, a: { predicate: { predicate: 'bad' } }, b: { predicate: { op: 'all', args: [{ predicate: 'bad' }, { predicate: 'a' }] } } } })
		expect(result)
			.toEqual(['TYPE_MISMATCH ["predicates","bad","predicate"] Cannot order boolean and boolean'])
		const formulas = define({ nouns, formulas: { bad: { type: integer, expression: noun('flag') }, a: { type: integer, expression: { formula: 'bad' } }, b: { type: integer, expression: { op: 'add', args: [{ formula: 'bad' }, { formula: 'a' }] } } } })
		expect(formulas)
			.toEqual(['TYPE_MISMATCH ["formulas","bad"] The expression is boolean but the formula declares integer'])
	})

	it('lists dependencies and comparisons in sorted order', () => {
		const result = defineExpression({ nouns: { z: { type: { type: 'integer' } }, a: { type: { type: 'integer' } } }, formulas: { y: { type: { type: 'integer' }, expression: noun('z') }, b: { type: { type: 'integer' }, expression: { formula: 'y' } } }, predicates: { x: { predicate: { op: 'gt', args: [{ formula: 'b' }, noun('a')] } }, c: { predicate: { op: 'all', args: [{ predicate: 'x' }, { op: 'lt', args: [noun('a'), noun('z')] }] } } } })
		if (!result.valid)
			throw new Error('invalid')
		const dependencies = getExpressionDependencies(result.data)!
		expect(Object.keys(dependencies.formulas))
			.toEqual(['b', 'y'])
		expect(Object.keys(dependencies.predicates))
			.toEqual(['c', 'x'])
		expect(Object.keys(dependencies.dependents))
			.toEqual(['a', 'b', 'c', 'x', 'y', 'z'])
		expect(dependencies.dependents)
			.toEqual({ a: ['predicate:c', 'predicate:x'], b: ['predicate:c', 'predicate:x'], c: [], x: ['predicate:c'], y: ['formula:b', 'predicate:c', 'predicate:x'], z: ['formula:b', 'formula:y', 'predicate:c', 'predicate:x'] })
		expect(dependencies.predicates.c)
			.toEqual({ nouns: ['a', 'z'], formulas: [], predicates: ['x'], transitiveNouns: ['a', 'z'], transitiveFormulas: ['b', 'y'], transitivePredicates: ['x'] })
		expect(getExpressionComparisons(result.data)!.map(site => site.path))
			.toEqual([['predicates', 'c', 'predicate', 'args', 1], ['predicates', 'x', 'predicate']])
		for (const handle of [1, null, 'x', {}]) {
			expect([getExpressionDependencies(handle as never), getExpressionComparisons(handle as never)])
				.toEqual([undefined, undefined])
		}
	})
})

describe('evaluation diagnostics', () => {
	function run(definition: unknown, inputs: unknown, request = {}, limits = {}) {
		const result = defineExpression(definition, { limits })
		if (!result.valid)
			throw new Error(JSON.stringify(result.diagnostics))
		const evaluated = evaluateExpression(result.data, inputs, request)
		if (!evaluated.success)
			return evaluated.diagnostics.map(item => `${item.code} ${JSON.stringify(item.path)} ${item.message}${item.severity === 'error' ? '' : ` (${item.severity})`}`)
		const describe = (item: { status: string, value?: unknown, diagnostic?: { code: string, path: unknown, message: string } }) => item.status === 'value' ? item.value : `${item.diagnostic!.code} ${JSON.stringify(item.diagnostic!.path)} ${item.diagnostic!.message}`
		return { formulas: Object.fromEntries(Object.entries(evaluated.formulas)
			.map(([name, item]) => [name, describe(item)])), predicates: Object.fromEntries(Object.entries(evaluated.predicates)
			.map(([name, item]) => [name, describe(item)])), ...(evaluated.comparisons ? { comparisons: evaluated.comparisons } : {}) }
	}
	const inputsDefinition = {
		nouns: {
			flag: { type: { type: 'boolean' } },
			level: { type: { type: 'enum', values: ['a', 'b'] } },
			count: { type: { type: 'integer', min: '-5' } },
			rate: { type: { type: 'decimal', scale: 1, max: '9.5' } },
			price: { type: { type: 'money', currency: 'TWD', scale: 2, min: '0', max: '100' } },
			lines: { type: { type: 'list', maxItems: 2, fields: { amount: { type: 'integer' }, kind: { type: 'enum', values: ['x'] } } } },
		},
	}

	it('reports every input problem with its path and message', () => {
		expect(run(inputsDefinition, { flag: 'yes', level: 'c', count: '1e1', rate: '1.25', price: '-1', lines: 'x', extra: 1 }))
			.toEqual([
				'INPUT_UNEXPECTED ["extra"] Unknown noun "extra"',
				'INPUT_INVALID ["flag"] Expected a boolean',
				'INPUT_INVALID ["level"] Expected one of a, b',
				'INPUT_INVALID ["count"] Expected a decimal string',
				'INPUT_INVALID ["rate"] Expected at most 1 fraction digits',
				'INPUT_OUT_OF_RANGE ["price"] Expected a value from 0 to 100',
				'INPUT_INVALID ["lines"] Expected a list',
			])
		expect(run(inputsDefinition, { count: '-6', rate: '9.6', price: '1e2', lines: [1, { amount: '1', other: 1 }] }))
			.toEqual([
				'INPUT_OUT_OF_RANGE ["count"] Expected a value from -5 to ∞',
				'INPUT_OUT_OF_RANGE ["rate"] Expected a value from -∞ to 9.5',
				'INPUT_INVALID ["price"] Expected a decimal string',
				'INPUT_INVALID ["lines",0] Expected an object',
				'INPUT_UNEXPECTED ["lines",1,"other"] Unknown field "other"',
				'INPUT_MISSING ["lines",1,"kind"] Missing field kind',
			])
		expect(run(inputsDefinition, { lines: Array.from({ length: 3 }, () => ({ amount: '1', kind: 'x' })) }))
			.toEqual(['INPUT_OUT_OF_RANGE ["lines"] Expected at most 2 items'])
		expect(run(inputsDefinition, { lines: Array.from({ length: 3 }, () => ({ amount: '1', kind: 'x' })) }, {}, { maxListItems: 2 }))
			.toEqual(['EVALUATION_LIMIT ["lines"] Expected at most 2 items (incomplete)'])
		expect(run(inputsDefinition, { lines: Array.from({ length: 2 }, () => ({ amount: '1', kind: 'x' })) }, {}, { maxListItems: 2 }))
			.toEqual({ formulas: {}, predicates: {} })
		expect(run(inputsDefinition, { count: '-1234' }, {}, { maxDigits: 3 }))
			.toEqual(['EVALUATION_LIMIT ["count"] A value has more than 3 digits (incomplete)'])
		expect(run(inputsDefinition, { rate: '-12.5' }, {}, { maxDigits: 3 }))
			.toEqual({ formulas: {}, predicates: {} })
		for (const raw of [null, [], 'x']) {
			expect(run(inputsDefinition, raw))
				.toEqual(['INPUT_INVALID [] Expected an object of noun values'])
		}
		// 依數學上的值判斷（D369）：結尾多寫的零不影響是否在格點上。
		expect(run(inputsDefinition, { count: '2.0', rate: '1.20', price: '9.990' }))
			.toEqual({ formulas: {}, predicates: {} })
		expect(run(inputsDefinition, { count: '2.5', rate: '1.25' }))
			.toEqual(['INPUT_INVALID ["count"] Expected at most 0 fraction digits', 'INPUT_INVALID ["rate"] Expected at most 1 fraction digits'])
		// 範圍的兩端都是閉的。
		expect(run(inputsDefinition, { flag: true, level: 'a', count: '-5', rate: '9.5', price: '100', lines: [] }))
			.toEqual({ formulas: {}, predicates: {} })
		expect(run(inputsDefinition, { flag: true, level: 'a', count: '0', rate: '0', price: '0', lines: [] }))
			.toEqual({ formulas: {}, predicates: {} })
	})

	const failing = {
		nouns: { a: { type: { type: 'integer' } }, b: { type: { type: 'integer' } }, flag: { type: { type: 'boolean' } }, level: { type: { type: 'enum', values: ['x', 'y'] } }, lines: { type: { type: 'list', fields: { n: { type: 'integer' } } } } },
		formulas: {
			nested: { type: { type: 'integer' }, expression: { op: 'add', args: [int('1'), { op: 'if', condition: eq(noun('flag'), { literal: { type: 'boolean', value: true } }), then: { op: 'div', args: [noun('a'), noun('b')], scale: 0, rounding: 'down' }, else: { op: 'round', arg: { op: 'div', args: [noun('b'), noun('a')], scale: 1, rounding: 'down' }, scale: 0, rounding: 'down' } }] } },
			inMax: { type: { type: 'integer' }, expression: { op: 'max', args: [int('1'), { op: 'sub', args: [int('2'), { op: 'div', args: [noun('a'), noun('b')], scale: 0, rounding: 'down' }] }] } },
			inSum: { type: { type: 'integer' }, expression: { op: 'sum', list: 'lines', of: { op: 'div', args: [{ field: 'n' }, noun('b')], scale: 0, rounding: 'down' } } },
			bounded: { type: { type: 'integer', min: '0', max: '10' }, expression: { op: 'mul', args: [noun('a'), int('3')] } },
			lowerOnly: { type: { type: 'integer', min: '0' }, expression: noun('a') },
			upperOnly: { type: { type: 'integer', max: '0' }, expression: noun('a') },
			pick: { type: { type: 'enum', values: ['x', 'y'] }, expression: { op: 'if', condition: { op: 'in', args: [noun('a'), [int('0'), int('1')]] }, then: noun('level'), else: { literal: { type: 'enum', value: 'y' } } } },
		},
		predicates: {
			inNot: { predicate: { op: 'not', args: [{ op: 'gt', args: [int('0'), { op: 'div', args: [noun('a'), noun('b')], scale: 0, rounding: 'down' }] }] } },
			inOption: { predicate: { op: 'in', args: [int('0'), [noun('a'), { op: 'div', args: [noun('a'), noun('b')], scale: 0, rounding: 'down' }]] } },
			inAll: { predicate: { op: 'all', args: [eq(noun('flag'), noun('flag')), eq({ op: 'div', args: [noun('a'), noun('b')], scale: 0, rounding: 'down' }, int('1'))] } },
		},
	}

	it('reports a failing formula or predicate at the failing node', () => {
		expect(run(failing, { a: '7', b: '0', flag: true, level: 'x', lines: [{ n: '1' }] }))
			.toEqual({
				formulas: {
					nested: 'DIVISION_BY_ZERO ["formulas","nested","expression","args",1,"then"] Division by zero',
					inMax: 'DIVISION_BY_ZERO ["formulas","inMax","expression","args",1,"args",1] Division by zero',
					inSum: 'DIVISION_BY_ZERO ["formulas","inSum","expression","of"] Division by zero',
					bounded: 'RESULT_OUT_OF_RANGE ["formulas","bounded"] bounded is outside 0..10',
					lowerOnly: { type: 'integer', value: '7' },
					upperOnly: 'RESULT_OUT_OF_RANGE ["formulas","upperOnly"] upperOnly is outside -∞..0',
					pick: { type: 'enum', value: 'y' },
				},
				predicates: {
					inNot: 'DIVISION_BY_ZERO ["predicates","inNot","predicate","args",0,"args",1] Division by zero',
					inOption: 'DIVISION_BY_ZERO ["predicates","inOption","predicate","args",1,1] Division by zero',
					inAll: 'DIVISION_BY_ZERO ["predicates","inAll","predicate","args",1,"args",0] Division by zero',
				},
			})
		expect(run(failing, { a: '0', b: '0', flag: false, level: 'x', lines: [] }))
			.toMatchObject({
				formulas: { nested: 'DIVISION_BY_ZERO ["formulas","nested","expression","args",1,"else","arg"] Division by zero', inSum: { type: 'integer', value: '0' }, lowerOnly: { type: 'integer', value: '0' }, upperOnly: { type: 'integer', value: '0' }, pick: { type: 'enum', value: 'x' } },
				predicates: { inOption: true },
			})
		expect(run(failing, { a: '-1', b: '1', flag: true, level: 'y', lines: [] }))
			.toMatchObject({ formulas: { bounded: 'RESULT_OUT_OF_RANGE ["formulas","bounded"] bounded is outside 0..10', lowerOnly: 'RESULT_OUT_OF_RANGE ["formulas","lowerOnly"] lowerOnly is outside 0..∞', pick: { type: 'enum', value: 'y' } } })
	})

	it('reports queries and handles that it cannot use', () => {
		const result = defineExpression(failing)
		if (!result.valid)
			throw new Error('invalid')
		expect(evaluateExpression(result.data, {}, { formulas: ['nope', 7 as never], predicates: ['missing'] }))
			.toEqual({ success: false, diagnostics: [
				{ code: 'QUERY_INVALID', severity: 'error', path: ['formulas', 'nope'], message: 'Unknown formula "nope"' },
				{ code: 'QUERY_INVALID', severity: 'error', path: ['formulas', '7'], message: 'Unknown formula 7' },
				{ code: 'QUERY_INVALID', severity: 'error', path: ['predicates', 'missing'], message: 'Unknown predicate "missing"' },
			] })
		expect(evaluateExpression({ definition: failing } as never, {}))
			.toEqual({ success: false, diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED', severity: 'error', path: [], message: 'Evaluation requires a validated definition' }] })
		expect(proveExpression({ definition: failing } as never, 'inNot'))
			.toEqual({ status: 'incomplete', reason: 'invalid', diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED', severity: 'error', path: [], message: 'Proof requires a validated definition' }] })
		expect(proveExpression(result.data, 'nope'))
			.toEqual({ status: 'incomplete', reason: 'invalid', diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path: ['predicates', 'nope'], message: 'Unknown predicate "nope"' }] })
		expect(proveExpression(result.data, 3 as never))
			.toEqual({ status: 'incomplete', reason: 'invalid', diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path: ['predicates', '3'], message: 'Unknown predicate 3' }] })
	})

	it('compares with every operator on both sides of the boundary', () => {
		const ops = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'] as const
		const definition = { nouns: { a: { type: { type: 'decimal', scale: 2 } }, b: { type: { type: 'integer' } }, e: { type: { type: 'enum', values: ['x', 'y'] } }, f: { type: { type: 'boolean' } } }, predicates: {
			...Object.fromEntries(ops.map(op => [op, { predicate: { op, args: [noun('a'), noun('b')] } }])),
			sameEnum: { predicate: eq(noun('e'), { literal: { type: 'enum', value: 'x' } }) },
			otherEnum: { predicate: { op: 'neq', args: [noun('e'), { literal: { type: 'enum', value: 'x' } }] } },
			sameFlag: { predicate: eq(noun('f'), { literal: { type: 'boolean', value: true } }) },
			member: { predicate: { op: 'in', args: [noun('b'), [int('1'), int('2')]] } },
		} }
		const rows: [string, string, string, boolean, boolean[]][] = [
			['1.00', '1', 'x', true, [true, false, false, true, false, true]],
			['0.99', '1', 'y', false, [false, true, false, false, true, true]],
			['1.01', '1', 'x', false, [false, true, true, true, false, false]],
			['2', '2', 'y', true, [true, false, false, true, false, true]],
		]
		for (const [a, b, e, f, expected] of rows) {
			const result = run(definition, { a, b, e, f }) as { predicates: Record<string, boolean> }
			expect(ops.map(op => result.predicates[op]), `${a} ? ${b}`)
				.toEqual(expected)
			expect([result.predicates.sameEnum, result.predicates.otherEnum, result.predicates.sameFlag, result.predicates.member])
				.toEqual([e === 'x', e !== 'x', f, b === '1' || b === '2'])
		}
		expect(run({ nouns: { a: { type: { type: 'decimal', scale: 3 } } }, predicates: { p: { predicate: { op: 'gte', args: [noun('a'), { literal: { type: 'decimal', value: '10.0' } }] } } } }, { a: '10.500' }, { comparisons: true }))
			.toMatchObject({ comparisons: [{ left: '10.5', right: '10', result: true }] })
		expect(run({ nouns: { a: { type: { type: 'integer' } } }, predicates: { p: { predicate: { op: 'gte', args: [noun('a'), int('100')] } } } }, { a: '100' }, { comparisons: true }))
			.toMatchObject({ comparisons: [{ left: '100', right: '100', result: true }] })
	})

	it('charges one unit of work per node and one per 32 digits of each arithmetic result', () => {
		// add(a, a)：add 節點、兩個引用各 1，相加的結果 1 位數再 1，一共 4。
		const definition = { nouns: { a: { type: { type: 'integer' } } }, formulas: { f: { type: { type: 'integer' }, expression: { op: 'add', args: [noun('a'), noun('a')] } } } }
		expect(run(definition, { a: '1' }, {}, { maxWork: 4 }))
			.toEqual({ formulas: { f: { type: 'integer', value: '2' } }, predicates: {} })
		expect(run(definition, { a: '1' }, {}, { maxWork: 3 }))
			.toEqual({ formulas: { f: 'EVALUATION_LIMIT ["formulas","f","expression"] Evaluation exceeded its work limit' }, predicates: {} })
		// 33 位數的結果多扣 1。
		expect(run(definition, { a: '5'.repeat(32) }, {}, { maxWork: 5 }))
			.toEqual({ formulas: { f: { type: 'integer', value: (BigInt('5'.repeat(32)) * 2n).toString() } }, predicates: {} })
		expect(run(definition, { a: '5'.repeat(32) }, {}, { maxWork: 4 }))
			.toEqual({ formulas: { f: 'EVALUATION_LIMIT ["formulas","f","expression"] Evaluation exceeded its work limit' }, predicates: {} })
		// predicate 的每個節點也計費：eq(a, a) 是 3。
		const predicate = { nouns: { a: { type: { type: 'integer' } } }, predicates: { p: { predicate: eq(noun('a'), noun('a')) } } }
		expect(run(predicate, { a: '1' }, {}, { maxWork: 3 }))
			.toEqual({ formulas: {}, predicates: { p: true } })
		expect(run(predicate, { a: '1' }, {}, { maxWork: 2 }))
			.toEqual({ formulas: {}, predicates: { p: 'EVALUATION_LIMIT ["predicates","p","predicate","args",1] Evaluation exceeded its work limit' } })
		// 負數的位數不算正負號。
		const product = { nouns: { a: { type: { type: 'integer' } } }, formulas: { f: { type: { type: 'integer' }, expression: { op: 'mul', args: [noun('a'), int('9')] } } } }
		expect(run(product, { a: '-111' }, {}, { maxDigits: 3 }))
			.toEqual({ formulas: { f: { type: 'integer', value: '-999' } }, predicates: {} })
		expect(run(product, { a: '-112' }, {}, { maxDigits: 3 }))
			.toEqual({ formulas: { f: 'EVALUATION_LIMIT ["formulas","f","expression"] A value has more than 3 digits' }, predicates: {} })
	})

	it('evaluates long reference chains without deep recursion in either direction', () => {
		// 只要求最上層的公式或 Predicate；被引用的部分先依順序算好，求值時不會沿著引用鏈遞迴。每一層把引用包在 60 層的
		// 運算裡，沿著引用鏈遞迴時一共要 18,000 層以上，會用完呼叫堆疊。Stryker 插樁後比較慢，逾時放寬到 30 秒。
		const levels = 300
		const nesting = 60
		const wrapNode = (inner: unknown): unknown => Array.from({ length: nesting })
			.reduce<unknown>(node => ({ op: 'add', args: [node, int('0')] }), inner)
		const wrapPredicate = (inner: unknown): unknown => Array.from({ length: nesting / 2 })
			.reduce<unknown>(node => ({ op: 'not', args: [{ op: 'not', args: [node] }] }), inner)
		const predicates: Record<string, unknown> = { p0: { predicate: eq(noun('a'), int('1')) } }
		const formulas: Record<string, unknown> = { f0: { type: { type: 'integer' }, expression: noun('a') } }
		for (let index = 1; index < levels; index++) {
			predicates[`p${index}`] = { predicate: wrapPredicate({ predicate: `p${index - 1}` }) }
			formulas[`f${index}`] = { type: { type: 'integer' }, expression: wrapNode({ formula: `f${index - 1}` }) }
		}
		const definition = { nouns: { a: { type: { type: 'integer' } } }, formulas: { ...formulas, top: { type: { type: 'integer' }, expression: { op: 'if', condition: { predicate: `p${levels - 1}` }, then: int('1'), else: int('0') } } }, predicates: { ...predicates, last: { predicate: { op: 'gt', args: [{ formula: `f${levels - 1}` }, int('0')] } } } }
		const limits = { maxNodes: 1_000_000, maxDepth: 200, maxWork: 10_000_000 }
		expect(run(definition, { a: '1' }, { formulas: ['top'], predicates: [] }, limits))
			.toEqual({ formulas: { top: { type: 'integer', value: '1' } }, predicates: {} })
		expect(run(definition, { a: '1' }, { formulas: [], predicates: ['last'] }, limits))
			.toEqual({ formulas: {}, predicates: { last: true } })
	}, 30_000)
})

describe('enum comparisons', () => {
	// D375：enum 字面值的型別是它那一個值；eq、neq、in 的每個選項兩邊是 enum 時值要有交集，否則比較的結果永遠相同。比較的一邊是 if 時
	// 每一支分別和另一邊檢查；if 本身的兩支取聯集，由宣告的型別檢查。
	const nouns = { status: { type: { type: 'enum', values: ['open', 'closed'] } }, color: { type: { type: 'enum', values: ['red'] } }, size: { type: { type: 'enum', values: ['open', 'big'] } }, flag: { type: { type: 'boolean' } } }
	const lit = (value: string) => ({ literal: { type: 'enum', value } })
	const predicate = (body: unknown) => define({ nouns, predicates: { p: { predicate: body } } })
	const formula = (type: unknown, expression: unknown) => define({ nouns, formulas: { f: { type, expression } } })
	const yes = { op: 'eq', args: [noun('flag'), { literal: { type: 'boolean', value: true } }] }
	it.each([
		[eq(noun('status'), lit('red')), 'TYPE_MISMATCH ["predicates","p","predicate"] No value of enum {open, closed} is a value of enum {red}'],
		[eq(lit('red'), noun('status')), 'TYPE_MISMATCH ["predicates","p","predicate"] No value of enum {red} is a value of enum {open, closed}'],
		[{ op: 'neq', args: [noun('status'), noun('color')] }, 'TYPE_MISMATCH ["predicates","p","predicate"] No value of enum {open, closed} is a value of enum {red}'],
		[{ op: 'in', args: [noun('status'), [lit('open'), lit('red')]] }, 'TYPE_MISMATCH ["predicates","p","predicate","args",1,1] No value of enum {open, closed} is a value of enum {red}'],
		[eq(lit('a'), lit('b')), 'TYPE_MISMATCH ["predicates","p","predicate"] No value of enum {a} is a value of enum {b}'],
	])('refuses %j', (body, expected) => {
		expect(predicate(body))
			.toEqual([expected])
	})
	it('accepts enums that share a value and literals of the enum', () => {
		expect(predicate(eq(noun('status'), lit('open'))))
			.toBe('valid')
		expect(predicate(eq(noun('status'), noun('size'))))
			.toBe('valid')
		expect(predicate({ op: 'in', args: [lit('closed'), [noun('status')]] }))
			.toBe('valid')
	})
	it('unites the branches of an if and leaves the check to the declared type', () => {
		expect(formula({ type: 'enum', values: ['a', 'b'] }, { op: 'if', condition: yes, then: lit('a'), else: lit('b') }))
			.toBe('valid')
		expect(formula({ type: 'enum', values: ['open', 'closed', 'red'] }, { op: 'if', condition: yes, then: noun('status'), else: lit('red') }))
			.toBe('valid')
		// 兩個沒有共同值的 enum 也取聯集，宣告的型別是聯集時可以（D375）。
		expect(formula({ type: 'enum', values: ['open', 'closed', 'red'] }, { op: 'if', condition: yes, then: noun('status'), else: noun('color') }))
			.toBe('valid')
		expect(formula({ type: 'enum', values: ['open', 'closed'] }, { op: 'if', condition: yes, then: noun('status'), else: noun('color') }))
			.toEqual(['TYPE_MISMATCH ["formulas","f"] Values not in the declared enum: red'])
	})
	it('checks each branch of an if on one side of a comparison against the other side, nested ifs included', () => {
		// 訂單狀態 = (if 急件 then 訂單狀態 else 顏色.紅)：紅那一支和訂單狀態沒有交集（D375 的例子）。
		expect(predicate(eq({ op: 'if', condition: yes, then: noun('status'), else: lit('red') }, noun('status'))))
			.toEqual(['TYPE_MISMATCH ["predicates","p","predicate"] No value of enum {red} is a value of enum {open, closed}'])
		expect(predicate(eq(noun('status'), { op: 'if', condition: yes, then: noun('status'), else: lit('red') })))
			.toEqual(['TYPE_MISMATCH ["predicates","p","predicate"] No value of enum {red} is a value of enum {open, closed}'])
		expect(predicate(eq(noun('color'), { op: 'if', condition: yes, then: lit('a'), else: lit('b') })))
			.toEqual(['TYPE_MISMATCH ["predicates","p","predicate"] No value of enum {a} is a value of enum {red}', 'TYPE_MISMATCH ["predicates","p","predicate"] No value of enum {b} is a value of enum {red}'])
		const nested = { op: 'if', condition: yes, then: { op: 'if', condition: yes, then: noun('status'), else: lit('red') }, else: lit('open') }
		expect(predicate({ op: 'in', args: [noun('size'), [nested]] }))
			.toEqual(['TYPE_MISMATCH ["predicates","p","predicate","args",1,0] No value of enum {red} is a value of enum {open, big}'])
		// 每一支都和另一邊有交集：可以。
		expect(predicate(eq({ op: 'if', condition: yes, then: noun('status'), else: lit('big') }, noun('size'))))
			.toBe('valid')
		expect(predicate(eq({ op: 'if', condition: yes, then: noun('status'), else: noun('color') }, { op: 'if', condition: yes, then: noun('status'), else: noun('color') })))
			.toBe('valid')
	})
	it('gives an if over two enums that share a value the united type', () => {
		const result = defineExpression({ nouns, formulas: { f: { type: { type: 'enum', values: ['open', 'closed', 'big'] }, expression: { op: 'if', condition: yes, then: noun('status'), else: noun('size') } } }, predicates: { p: { predicate: eq({ formula: 'f' }, lit('big')) } } })
		expect(result.valid)
			.toBe(true)
		// 推得出型別，Predicate 的比較才記得到。
		expect(getExpressionComparisons((result as { data: Parameters<typeof getExpressionComparisons>[0] }).data)!.map(site => site.path))
			.toEqual([['formulas', 'f', 'expression', 'condition'], ['predicates', 'p', 'predicate']])
	})
})
