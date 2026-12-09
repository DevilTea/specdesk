import { describe, expect, it } from 'vitest'
import { defineExpression } from './definition'
import { checkExpressionShape } from './shape'

// 只檢查形狀的入口：不讀引用和型別\uFF08W-03b1 驗收第 5 點\uFF09。
function codes(input: unknown, kind?: Parameters<typeof checkExpressionShape>[1]) {
	const result = checkExpressionShape(input, kind)
	return result.valid ? [] : result.diagnostics.map(item => [item.code, item.path])
}

describe('checkExpressionShape', () => {
	it('accepts a definition whose references and types are wrong, which defineExpression rejects', () => {
		const definition = {
			nouns: {},
			formulas: {
				total: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'add', args: [{ noun: 'missing' }, { formula: 'elsewhere' }] } },
				mixed: { type: { type: 'integer' }, expression: { op: 'add', args: [{ literal: { type: 'money', currency: 'USD', value: '1' } }, { literal: { type: 'decimal', value: '1.5', unit: { kg: 1 } } }] } },
			},
			predicates: {
				p: { predicate: { op: 'gt', args: [{ literal: { type: 'enum', value: 'IN PROGRESS' } }, { literal: { type: 'boolean', value: true } }] } },
				q: { predicate: { op: 'all', args: [{ predicate: 'unknown' }, { predicate: 'q' }] } },
				r: { predicate: { op: 'in', args: [{ noun: 'x' }, [{ formula: 'y' }]] } },
				s: { predicate: { op: 'not', args: [{ op: 'eq', args: [{ op: 'sum', list: 'nothing', of: { field: 'nope' }, where: { op: 'lt', args: [{ field: 'a' }, { field: 'b' }] } }, { literal: { type: 'integer', value: '0' } }] }] } },
			},
		}
		expect(checkExpressionShape(definition))
			.toEqual({ valid: true, diagnostics: [] })
		expect(defineExpression(definition).valid)
			.toBe(false)
	})

	it('checks fragments: a noun type, an expression or a predicate on its own', () => {
		expect(codes({ type: 'list', fields: { unitPrice: { type: 'money', currency: 'TWD', scale: 0 }, status: { type: 'enum', values: ['IN_PROGRESS', 'in progress', '處理中'] } }, maxItems: 100 }, 'type'))
			.toEqual([])
		expect(codes({ op: 'sum', list: 'items', of: { field: 'unitPrice' } }, 'expression'))
			.toEqual([])
		expect(codes({ predicate: 'elsewhere' }, 'predicate'))
			.toEqual([])
		expect(codes({ field: 'x' }, 'expression'))
			.toEqual([['FIELD_OUTSIDE_LIST', []]])
		expect(codes({ op: 'add', args: [{ noun: 'a' }] }, 'expression'))
			.toEqual([['SHAPE_INVALID', []]])
		expect(codes({ op: 'gt', args: [{ noun: 'a' }, { literal: { type: 'decimal', value: '1e3' } }] }, 'predicate'))
			.toEqual([['NUMBER_INVALID', ['args', 1, 'literal', 'value']]])
		expect(codes({ type: 'decimal', scale: 2, unit: 'kg' }, 'type'))
			.toEqual([['UNIT_INVALID', ['unit']]])
		expect(codes({ type: 'list', fields: { Bad: { type: 'boolean' }, snake_case: { type: 'boolean' }, ok: { type: 'text' } } }, 'type'))
			.toEqual([['NAME_INVALID', ['fields', 'Bad']], ['NAME_INVALID', ['fields', 'snake_case']], ['SHAPE_INVALID', ['fields', 'ok']]])
	})

	it('accepts any non-empty single-line enum value and rejects the rest (D358)', () => {
		for (const value of ['IN_PROGRESS', 'in_progress', 'in progress', '處理中', '1', '-']) {
			expect(codes({ type: 'enum', values: [value] }, 'type'), value)
				.toEqual([])
		}
		for (const values of [[], [''], ['a\nb'], ['a\u2028b'], ['x', 'x'], [1]]) {
			expect(codes({ type: 'enum', values }, 'type'), JSON.stringify(values))
				.toEqual([['SHAPE_INVALID', []]])
		}
		expect(codes({ literal: { type: 'enum', value: 'IN PROGRESS' } }, 'expression'))
			.toEqual([])
		expect(codes({ literal: { type: 'enum', value: '' } }, 'expression'))
			.toEqual([['SHAPE_INVALID', ['literal']]])
	})

	it('reports every shape problem with its path, including names', () => {
		expect(codes({ nouns: { Bad: { type: { type: 'boolean' } }, x: { type: { type: 'integer', min: 'a' } } }, formulas: { x: { type: { type: 'boolean' }, expression: { op: 'pow' } }, f: 1 }, predicates: { p: { predicate: {} }, q: { predicate: 1, description: 2 } } }))
			.toEqual([
				['NAME_INVALID', ['nouns', 'Bad']],
				['NAME_INVALID', ['formulas', 'x']],
				['NUMBER_INVALID', ['nouns', 'x', 'type', 'min']],
				['SHAPE_INVALID', ['formulas', 'x', 'expression']],
				['SHAPE_INVALID', ['formulas', 'f']],
				['SHAPE_INVALID', ['predicates', 'p', 'predicate']],
				['SHAPE_INVALID', ['predicates', 'q']],
			])
		expect(codes({ nouns: {}, formulas: { f: { type: { type: 'integer' }, expression: { op: 'div', args: [{ noun: 'a' }, { noun: 'b' }], scale: 2 } } } }))
			.toEqual([['ROUNDING_REQUIRED', ['formulas', 'f', 'expression']]])
		expect(codes({ nouns: {}, formulas: { f: { type: { type: 'integer' }, expression: { op: 'sum', list: 'a', of: { op: 'sum', list: 'b', of: { field: 'x' } } } } } }))
			.toEqual([['NESTED_SUM', ['formulas', 'f', 'expression', 'of']]])
		expect(codes({ nouns: {}, predicates: { p: { predicate: { op: 'eq', args: [{ op: 'sum', list: 'a', of: { field: 'x' }, where: { predicate: 'q' } }, { noun: 'n' }] } } } }))
			.toEqual([['FIELD_OUTSIDE_LIST', ['predicates', 'p', 'predicate', 'args', 0, 'where']]])
		expect(codes({ nouns: {}, predicates: { p: { predicate: { op: 'in', args: [{ noun: 'a' }, []] } } } }))
			.toEqual([['SHAPE_INVALID', ['predicates', 'p', 'predicate']]])
		expect(codes({ nouns: {}, predicates: { p: { predicate: { op: 'not', args: [] } } } }))
			.toEqual([['SHAPE_INVALID', ['predicates', 'p', 'predicate']]])
		expect(codes({ nouns: [] }))
			.toEqual([['SHAPE_INVALID', []]])
		expect(codes({ nouns: {}, formulas: [] }))
			.toEqual([['SHAPE_INVALID', []]])
		expect(codes({ nouns: {}, predicates: 'p' }))
			.toEqual([['SHAPE_INVALID', []]])
	})

	it('rejects non-JSON data and stops at its limits', () => {
		expect(codes({ nouns: new Map() }))
			.toEqual([['JSON_INVALID', ['nouns']]])
		expect(checkExpressionShape({ op: 'add', args: [{ noun: 'a' }, { noun: 'b' }] }, 'expression', { limits: { maxNodes: 2 } }))
			.toEqual({ valid: false, diagnostics: [{ code: 'DEFINITION_LIMIT', severity: 'incomplete', path: [], message: 'The definition exceeds its node or depth limit' }] })
		expect(checkExpressionShape({ nouns: { a: { type: { type: 'boolean' } } } }, 'definition', { limits: { maxNodes: 0 } }))
			.toEqual({ valid: false, diagnostics: [{ code: 'DEFINITION_LIMIT', severity: 'incomplete', path: [], message: 'The definition exceeds its size limit' }] })
		expect(checkExpressionShape({ not: 'checked' }, 'predicate', { limits: { maxDepth: 0 } }))
			.toMatchObject({ valid: false, diagnostics: [{ code: 'DEFINITION_LIMIT' }] })
		expect(() => checkExpressionShape({}, 'type', { limits: { maxNodes: -1 } }))
			.toThrow(RangeError)
	})
})
