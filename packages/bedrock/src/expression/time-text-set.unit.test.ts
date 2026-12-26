import type { ExpressionMutantVector } from './mutants'
import type { ExpressionInputs, ExpressionNode } from './types'
import { describe, expect, it } from 'vitest'
import { findExpressionBoundaryInputs } from './boundaries'
import { analyzeExpressionBranches } from './branches'
import { defineExpression, getExpressionComparisons } from './definition'
import { evaluateExpression, evaluateExpressionProperty } from './evaluation'
import { analyzeExpressionMonotonicity } from './monotonicity'
import { assessExpressionMutants, generateExpressionMutants } from './mutants'
import { analyzeExpressionRanges, DEFAULT_EXPRESSION_PROOF_LIMITS, defaultInput, proveExpression } from './proof'
import { sampleExpression } from './sampling'
import { expressionValueSchema } from './schema'
import { checkExpressionShape } from './shape'
import { formatDuration, formatInstant, INSTANT_MAX, INSTANT_MIN, parseDuration, parseInstant } from './time'

// duration、instant（D465）、集合（D466）、text（D467）：型別、字面值、運算、求值和分析。
const DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']
const nouns = {
	start: { type: { type: 'instant' } },
	end: { type: { type: 'instant', min: '2026-01-01T00:00:00Z', max: '2026-12-31T23:59:59Z' } },
	wait: { type: { type: 'duration', min: 'PT0S', max: 'P30D' } },
	fine: { type: { type: 'duration', scale: 1 } },
	count: { type: { type: 'integer', min: '0', max: '10' } },
	rate: { type: { type: 'decimal', scale: 2 } },
	price: { type: { type: 'money', currency: 'TWD', scale: 0 } },
	day: { type: { type: 'enum', values: DAYS } },
	open: { type: { type: 'set', values: DAYS } },
	closed: { type: { type: 'set', values: DAYS } },
	colors: { type: { type: 'set', values: ['RED', 'BLUE'] } },
	name: { type: { type: 'text', maxLength: 5 } },
	note: { type: { type: 'text' } },
	stays: { type: { type: 'list', maxItems: 2, fields: { nights: { type: 'duration' }, label: { type: 'text', maxLength: 3 }, tags: { type: 'set', values: ['A', 'B'] } } } },
} as const
const noun = (name: string): ExpressionNode => ({ noun: name })
const duration = (value: string): ExpressionNode => ({ literal: { type: 'duration', value } })
const instant = (value: string): ExpressionNode => ({ literal: { type: 'instant', value } })
const text = (value: string): ExpressionNode => ({ literal: { type: 'text', value } })
const set = (...values: string[]): ExpressionNode => ({ literal: { type: 'set', values } })
const enumValue = (value: string): ExpressionNode => ({ literal: { type: 'enum', value } })
const integer = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })

function formulaCodes(type: unknown, expression: unknown): string[] {
	const result = defineExpression({ nouns, formulas: { f: { type, expression } } })
	return result.valid ? [] : result.diagnostics.map(item => item.code)
}
function predicateCodes(value: unknown): string[] {
	const result = defineExpression({ nouns, predicates: { p: { predicate: value } } })
	return result.valid ? [] : result.diagnostics.map(item => item.code)
}
function shapeCodes(value: unknown, kind: 'type' | 'expression' | 'predicate'): string[] {
	const result = checkExpressionShape(value, kind)
	return result.valid ? [] : result.diagnostics.map(item => item.code)
}
/** mutant 改過的值：字面值寫 `value`，比較子照寫。 */
function afterValue(mutant: { readonly after: unknown }): unknown {
	return typeof mutant.after === 'object' && mutant.after !== null && 'value' in mutant.after ? mutant.after.value : mutant.after
}
function defined(definition: unknown) {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}
const BASE: ExpressionInputs = { start: '2026-03-01T08:00:00Z', end: '2026-03-02T09:30:00Z', wait: 'PT2H', fine: 'PT1.5S', count: '3', rate: '1.5', price: '100', day: 'MON', open: ['MON', 'TUE'], closed: ['SUN'], colors: [], name: 'abc', note: '', stays: [] }
function value(type: unknown, expression: unknown, inputs: ExpressionInputs = BASE): unknown {
	const handle = defined({ nouns, formulas: { f: { type, expression } } })
	const result = evaluateExpression(handle, inputs, { formulas: ['f'] })
	if (!result.success)
		return result.diagnostics.map(item => item.code)
	const item = result.formulas.f!
	return item.status === 'value' ? item.value : item.diagnostic.code
}
function holds(predicate: unknown, inputs: ExpressionInputs = BASE): unknown {
	const handle = defined({ nouns, predicates: { p: { predicate } } })
	const result = evaluateExpression(handle, inputs, { predicates: ['p'] })
	if (!result.success)
		return result.diagnostics.map(item => item.code)
	const item = result.predicates.p!
	return item.status === 'value' ? item.value : item.diagnostic.code
}

describe('iSO 8601 values (D465)', () => {
	it('reads durations made of days, hours, minutes and seconds as seconds', () => {
		expect([parseDuration('P1D'), parseDuration('PT1H'), parseDuration('PT1M'), parseDuration('PT0.25S'), parseDuration('P1DT1H1M1.5S'), parseDuration('-PT90M'), parseDuration('PT00.50S'), parseDuration('P0D')])
			.toEqual(['86400', '3600', '60', '0.25', '90061.5', '-5400', '0.5', '0'])
		// 年、月、週沒有固定的秒數；空的、`T` 後面沒有東西、小數不在秒上、順序錯，都不是 duration。
		for (const bad of ['P1Y', 'P1M', 'P1W', 'P', 'PT', 'P1DT', 'PT1.5M', 'PT1S1M', '1D', 'P1D ', 'p1d', '+P1D', 'PT1,5S', 'PT.5S']) {
			expect(parseDuration(bad), bad)
				.toBeUndefined()
		}
	})

	it('writes durations in one canonical form', () => {
		expect(['90061.5', '0', '-5400', '86400', '0.50', '172800'].map(formatDuration))
			.toEqual(['P1DT1H1M1.5S', 'PT0S', '-PT1H30M', 'P1D', 'PT0.5S', 'P2D'])
		for (const written of ['PT24H', 'PT1440M', 'P1D', 'PT86400S']) {
			expect(formatDuration(parseDuration(written)!))
				.toBe('P1D')
		}
	})

	it('reads UTC instants to the second between the years 0001 and 9999', () => {
		expect([parseInstant('1970-01-01T00:00:00Z'), parseInstant('1970-01-02T00:00:01Z'), parseInstant('1969-12-31T23:59:59Z'), parseInstant('2024-02-29T00:00:00Z')])
			.toEqual(['0', '86401', '-1', '1709164800'])
		expect([INSTANT_MIN, INSTANT_MAX].map(formatInstant))
			.toEqual(['0001-01-01T00:00:00Z', '9999-12-31T23:59:59Z'])
		// 不存在的日期、閏秒、時區、小數秒、0000 年都不收。
		for (const bad of ['2025-02-29T00:00:00Z', '2026-04-31T00:00:00Z', '2026-13-01T00:00:00Z', '2026-00-10T00:00:00Z', '2026-01-00T00:00:00Z', '2026-01-01T24:00:00Z', '2026-01-01T00:60:00Z', '2026-12-31T23:59:60Z', '2026-01-01T00:00:00+08:00', '2026-01-01T00:00:00.5Z', '0000-01-01T00:00:00Z', '2026-01-01', '2026-01-01 00:00:00Z']) {
			expect(parseInstant(bad), bad)
				.toBeUndefined()
		}
		expect(formatInstant(String(BigInt(INSTANT_MAX) + 1n)))
			.toBeUndefined()
		expect(formatInstant(String(BigInt(INSTANT_MIN) - 1n)))
			.toBeUndefined()
		for (const written of ['1900-03-01T12:34:56Z', '2000-02-29T23:59:59Z', '2100-12-31T00:00:00Z', '0001-01-01T00:00:00Z']) {
			expect(formatInstant(parseInstant(written)!))
				.toBe(written)
		}
	})
})

describe('shapes of the new types and nodes', () => {
	it('accepts the new types and rejects malformed ones', () => {
		for (const good of [{ type: 'duration' }, { type: 'duration', scale: 3, min: '-PT1H', max: 'P1D' }, { type: 'instant', min: '2026-01-01T00:00:00Z' }, { type: 'text' }, { type: 'text', maxLength: 1 }, { type: 'set', values: ['A'] }]) {
			expect(shapeCodes(good, 'type'), JSON.stringify(good))
				.toEqual([])
		}
		expect(shapeCodes({ type: 'duration', min: '1' }, 'type'))
			.toEqual(['NUMBER_INVALID'])
		expect(shapeCodes({ type: 'duration', max: 'P1Y' }, 'type'))
			.toEqual(['NUMBER_INVALID'])
		expect(shapeCodes({ type: 'duration', scale: 0, min: 'PT0.5S' }, 'type'))
			.toEqual(['SCALE_MISMATCH'])
		expect(shapeCodes({ type: 'duration', min: 'P1D', max: 'PT1H' }, 'type'))
			.toEqual(['RANGE_INVALID'])
		expect(shapeCodes({ type: 'duration', unit: { s: 1 } }, 'type'))
			.toEqual(['SHAPE_INVALID'])
		expect(shapeCodes({ type: 'instant', min: '2026-02-30T00:00:00Z' }, 'type'))
			.toEqual(['NUMBER_INVALID'])
		expect(shapeCodes({ type: 'instant', scale: 0 }, 'type'))
			.toEqual(['SHAPE_INVALID'])
		expect(shapeCodes({ type: 'instant', min: '2026-02-01T00:00:00Z', max: '2026-01-01T00:00:00Z' }, 'type'))
			.toEqual(['RANGE_INVALID'])
		for (const bad of [0, -1, 1.5, '3']) {
			expect(shapeCodes({ type: 'text', maxLength: bad }, 'type'), String(bad))
				.toEqual(['SHAPE_INVALID'])
		}
		expect(shapeCodes({ type: 'set', values: [] }, 'type'))
			.toEqual(['SHAPE_INVALID'])
		expect(shapeCodes({ type: 'set', values: ['A', 'A'] }, 'type'))
			.toEqual(['SHAPE_INVALID'])
		expect(shapeCodes({ type: 'set', values: ['A'], of: 'x' }, 'type'))
			.toEqual(['SHAPE_INVALID'])
	})

	it('accepts the new literals and rejects malformed ones', () => {
		for (const good of [duration('PT0S'), duration('-P1DT0.5S'), instant('2026-01-01T00:00:00Z'), text(''), text('a b'), set(), set('A', 'B')]) {
			expect(shapeCodes(good, 'expression'), JSON.stringify(good))
				.toEqual([])
		}
		expect(shapeCodes(duration('P1M'), 'expression'))
			.toEqual(['NUMBER_INVALID'])
		expect(shapeCodes(instant('2026-01-01'), 'expression'))
			.toEqual(['NUMBER_INVALID'])
		expect(shapeCodes(text('a\nb'), 'expression'))
			.toEqual(['SHAPE_INVALID'])
		expect(shapeCodes({ literal: { type: 'text', value: 1 } }, 'expression'))
			.toEqual(['SHAPE_INVALID'])
		expect(shapeCodes(set('A', 'A'), 'expression'))
			.toEqual(['SHAPE_INVALID'])
		expect(shapeCodes({ literal: { type: 'set', value: 'A' } }, 'expression'))
			.toEqual(['SHAPE_INVALID'])
		expect(shapeCodes({ literal: { type: 'duration', value: 'PT1S', unit: { s: 1 } } }, 'expression'))
			.toEqual(['SHAPE_INVALID'])
	})

	it('accepts the set operations and rejects malformed ones', () => {
		for (const good of [{ op: 'union', args: [set(), set()] }, { op: 'intersect', args: [set(), set()] }, { op: 'difference', args: [set(), set()] }, { op: 'count', arg: set() }]) {
			expect(shapeCodes(good, 'expression'), JSON.stringify(good))
				.toEqual([])
		}
		for (const good of [{ op: 'contains', args: [set(), enumValue('A')] }, { op: 'subset', args: [set(), set()] }, { op: 'isEmpty', args: [set()] }]) {
			expect(shapeCodes(good, 'predicate'), JSON.stringify(good))
				.toEqual([])
		}
		expect(shapeCodes({ op: 'union', args: [set()] }, 'expression'))
			.toEqual(['SHAPE_INVALID'])
		expect(shapeCodes({ op: 'count', args: [set()] }, 'expression'))
			.toEqual(['SHAPE_INVALID'])
		expect(shapeCodes({ op: 'isEmpty', args: [set(), set()] }, 'predicate'))
			.toEqual(['SHAPE_INVALID'])
		expect(shapeCodes({ op: 'subset', args: [set()] }, 'predicate'))
			.toEqual(['SHAPE_INVALID'])
	})
})

describe('type rules (D465, D466, D467)', () => {
	it('subtracts instants into a duration and moves an instant by a whole-second duration', () => {
		expect(formulaCodes({ type: 'duration' }, { op: 'sub', args: [noun('end'), noun('start')] }))
			.toEqual([])
		expect(formulaCodes({ type: 'instant' }, { op: 'add', args: [noun('start'), noun('wait')] }))
			.toEqual([])
		expect(formulaCodes({ type: 'instant' }, { op: 'add', args: [noun('wait'), noun('start')] }))
			.toEqual([])
		expect(formulaCodes({ type: 'instant' }, { op: 'sub', args: [noun('start'), duration('P1D')] }))
			.toEqual([])
		// 時間點加時間點、時間減時間點沒有意義。
		expect(formulaCodes({ type: 'instant' }, { op: 'add', args: [noun('start'), noun('end')] }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formulaCodes({ type: 'instant' }, { op: 'sub', args: [noun('wait'), noun('start')] }))
			.toEqual(['TYPE_MISMATCH'])
		// 帶小數秒的期間要先 round 才能加到時間點上。
		expect(formulaCodes({ type: 'instant' }, { op: 'add', args: [noun('start'), noun('fine')] }))
			.toEqual(['SCALE_MISMATCH'])
		expect(formulaCodes({ type: 'instant' }, { op: 'add', args: [noun('start'), { op: 'round', arg: noun('fine'), scale: 0, rounding: 'half-up' }] }))
			.toEqual([])
		expect(formulaCodes({ type: 'instant' }, { op: 'add', args: [noun('start'), duration('PT0.5S')] }))
			.toEqual(['SCALE_MISMATCH'])
	})

	it('scales durations by plain numbers and divides durations into a plain number', () => {
		expect(formulaCodes({ type: 'duration', scale: 2 }, { op: 'mul', args: [noun('wait'), noun('rate')] }))
			.toEqual([])
		expect(formulaCodes({ type: 'duration' }, { op: 'mul', args: [noun('count'), noun('wait')] }))
			.toEqual([])
		expect(formulaCodes({ type: 'duration', scale: 1 }, { op: 'div', args: [noun('wait'), integer('4')], scale: 1, rounding: 'down' }))
			.toEqual([])
		expect(formulaCodes({ type: 'decimal', scale: 2 }, { op: 'div', args: [noun('wait'), noun('fine')], scale: 2, rounding: 'down' }))
			.toEqual([])
		expect(formulaCodes({ type: 'duration', scale: 1 }, { op: 'add', args: [noun('wait'), noun('fine')] }))
			.toEqual([])
		expect(formulaCodes({ type: 'duration' }, { op: 'add', args: [noun('wait'), noun('fine')] }))
			.toEqual(['SCALE_MISMATCH'])
		// 不能和金額、時間點相乘，不能拿數值去除以期間，期間相乘沒有意義。
		for (const bad of [
			{ op: 'mul', args: [noun('wait'), noun('price')] },
			{ op: 'mul', args: [noun('wait'), noun('wait')] },
			{ op: 'mul', args: [noun('start'), integer('2')] },
			{ op: 'div', args: [integer('2'), noun('wait')], scale: 0, rounding: 'down' },
			{ op: 'div', args: [noun('start'), integer('2')], scale: 0, rounding: 'down' },
			{ op: 'add', args: [noun('wait'), integer('1')] },
			{ op: 'add', args: [noun('note'), noun('note')] },
			{ op: 'add', args: [noun('open'), noun('open')] },
		]) {
			expect(formulaCodes({ type: 'duration' }, bad), JSON.stringify(bad))
				.toEqual(['TYPE_MISMATCH'])
		}
		expect(formulaCodes({ type: 'instant' }, { op: 'round', arg: noun('start'), scale: 0, rounding: 'down' }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formulaCodes({ type: 'duration' }, { op: 'sum', list: 'stays', of: { field: 'nights' } }))
			.toEqual([])
	})

	it('compares times only with the same kind of time', () => {
		expect(predicateCodes({ op: 'lt', args: [noun('start'), noun('end')] }))
			.toEqual([])
		expect(predicateCodes({ op: 'gte', args: [noun('wait'), duration('PT1H')] }))
			.toEqual([])
		expect(predicateCodes({ op: 'in', args: [noun('wait'), [duration('PT1H'), duration('PT2H')]] }))
			.toEqual([])
		expect(predicateCodes({ op: 'lt', args: [noun('start'), noun('wait')] }))
			.toEqual(['TYPE_MISMATCH'])
		expect(predicateCodes({ op: 'gte', args: [noun('wait'), integer('0')] }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formulaCodes({ type: 'duration' }, { op: 'max', args: [noun('wait'), noun('count')] }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formulaCodes({ type: 'instant' }, { op: 'if', condition: { op: 'lt', args: [noun('start'), noun('end')] }, then: noun('start'), else: noun('end') }))
			.toEqual([])
		// 宣告的型別要放得下：instant 不能放進 duration，小數秒放不進 scale 0。
		expect(formulaCodes({ type: 'duration' }, noun('start')))
			.toEqual(['TYPE_MISMATCH'])
		expect(formulaCodes({ type: 'duration' }, noun('fine')))
			.toEqual(['SCALE_MISMATCH'])
		expect(formulaCodes({ type: 'integer' }, noun('wait')))
			.toEqual(['TYPE_MISMATCH'])
	})

	it('compares text for equality and order, but not with in', () => {
		expect(predicateCodes({ op: 'eq', args: [noun('name'), text('abc')] }))
			.toEqual([])
		expect(predicateCodes({ op: 'neq', args: [noun('name'), noun('note')] }))
			.toEqual([])
		for (const op of ['lt', 'lte', 'gt', 'gte']) {
			expect(predicateCodes({ op, args: [noun('name'), noun('note')] }), op)
				.toEqual([])
		}
		expect(predicateCodes({ op: 'in', args: [noun('name'), [text('a')]] }))
			.toEqual(['TYPE_MISMATCH'])
		expect(predicateCodes({ op: 'eq', args: [noun('name'), enumValue('MON')] }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formulaCodes({ type: 'text' }, { op: 'if', condition: { op: 'eq', args: [noun('name'), text('a')] }, then: noun('name'), else: text('none') }))
			.toEqual([])
		// 宣告的長度和數值的範圍一樣，是求值時檢查（見 evaluation），不是型別錯誤。
		expect(formulaCodes({ type: 'text', maxLength: 4 }, noun('name')))
			.toEqual([])
		expect(formulaCodes({ type: 'text', maxLength: 4 }, noun('note')))
			.toEqual([])
	})

	it('combines sets over overlapping universes and asks set questions', () => {
		expect(formulaCodes({ type: 'set', values: DAYS }, { op: 'union', args: [noun('open'), noun('closed')] }))
			.toEqual([])
		expect(formulaCodes({ type: 'set', values: DAYS }, { op: 'intersect', args: [noun('open'), set('MON')] }))
			.toEqual([])
		expect(formulaCodes({ type: 'set', values: DAYS }, { op: 'difference', args: [noun('open'), set()] }))
			.toEqual([])
		expect(formulaCodes({ type: 'integer', min: '0', max: '7' }, { op: 'count', arg: noun('open') }))
			.toEqual([])
		expect(predicateCodes({ op: 'contains', args: [noun('open'), noun('day')] }))
			.toEqual([])
		expect(predicateCodes({ op: 'subset', args: [noun('closed'), noun('open')] }))
			.toEqual([])
		expect(predicateCodes({ op: 'isEmpty', args: [{ op: 'intersect', args: [noun('open'), noun('closed')] }] }))
			.toEqual([])
		// 宇集沒有交集、集合放進 enum、集合拿來比大小或相等、count 的對象不是集合，都是型別錯誤。
		for (const bad of [
			{ op: 'union', args: [noun('open'), noun('colors')] },
			{ op: 'union', args: [noun('open'), noun('day')] },
			{ op: 'difference', args: [noun('note'), noun('open')] },
		]) {
			expect(formulaCodes({ type: 'set', values: DAYS }, bad), JSON.stringify(bad))
				.toEqual(['TYPE_MISMATCH'])
		}
		expect(formulaCodes({ type: 'integer' }, { op: 'count', arg: noun('day') }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formulaCodes({ type: 'set', values: ['MON'] }, noun('open')))
			.toEqual(['TYPE_MISMATCH'])
		expect(formulaCodes({ type: 'set', values: DAYS }, set('XYZ')))
			.toEqual(['TYPE_MISMATCH'])
		for (const bad of [
			{ op: 'contains', args: [noun('open'), enumValue('RED')] },
			{ op: 'contains', args: [noun('day'), noun('day')] },
			{ op: 'contains', args: [noun('open'), noun('open')] },
			{ op: 'subset', args: [noun('open'), noun('colors')] },
			{ op: 'subset', args: [noun('open'), noun('day')] },
			{ op: 'isEmpty', args: [noun('day')] },
			{ op: 'eq', args: [noun('open'), noun('closed')] },
			{ op: 'neq', args: [noun('open'), set()] },
			{ op: 'lt', args: [noun('open'), noun('closed')] },
			{ op: 'in', args: [noun('open'), [set()]] },
		]) {
			expect(predicateCodes(bad), JSON.stringify(bad))
				.toEqual(['TYPE_MISMATCH'])
		}
	})

	it('records comparisons of times with the kind of time', () => {
		const handle = defined({ nouns, predicates: { p: { predicate: { op: 'all', args: [{ op: 'lt', args: [noun('start'), noun('end')] }, { op: 'gte', args: [noun('fine'), duration('PT1S')] }, { op: 'eq', args: [noun('name'), text('a')] }] } } } })
		expect(getExpressionComparisons(handle)!
			.map(site => [site.operand, site.time, site.scale]))
			.toEqual([['number', 'instant', 0], ['number', 'duration', 1], ['text', undefined, undefined]])
	})
})

describe('evaluation', () => {
	it('computes times in ISO 8601 and keeps calendar-free arithmetic', () => {
		expect(value({ type: 'duration' }, { op: 'sub', args: [noun('end'), noun('start')] }))
			.toEqual({ type: 'duration', value: 'P1DT1H30M' })
		expect(value({ type: 'duration' }, { op: 'sub', args: [noun('start'), noun('end')] }))
			.toEqual({ type: 'duration', value: '-P1DT1H30M' })
		expect(value({ type: 'instant' }, { op: 'add', args: [noun('start'), duration('P30D')] }))
			.toEqual({ type: 'instant', value: '2026-03-31T08:00:00Z' })
		expect(value({ type: 'instant' }, { op: 'sub', args: [instant('2024-03-01T00:00:00Z'), duration('P1D')] }))
			.toEqual({ type: 'instant', value: '2024-02-29T00:00:00Z' })
		expect(value({ type: 'duration', scale: 2 }, { op: 'mul', args: [noun('wait'), noun('rate')] }))
			.toEqual({ type: 'duration', value: 'PT3H' })
		expect(value({ type: 'duration', scale: 1 }, { op: 'add', args: [noun('wait'), noun('fine')] }))
			.toEqual({ type: 'duration', value: 'PT2H1.5S' })
		expect(value({ type: 'decimal', scale: 2 }, { op: 'div', args: [noun('wait'), duration('PT1H')], scale: 2, rounding: 'down' }))
			.toEqual({ type: 'decimal', value: '2.00' })
		expect(value({ type: 'duration' }, { op: 'sum', list: 'stays', of: { field: 'nights' } }, { ...BASE, stays: [{ nights: 'P1D', label: 'a', tags: [] }, { nights: 'PT12H', label: 'b', tags: ['A'] }] }))
			.toEqual({ type: 'duration', value: 'P1DT12H' })
		expect(holds({ op: 'lt', args: [noun('start'), noun('end')] }))
			.toBe(true)
		expect(holds({ op: 'eq', args: [noun('wait'), duration('PT120M')] }))
			.toBe(true)
	})

	it('fails a formula whose value leaves its type', () => {
		// 9999 年之後寫不成 ISO 8601，等於超出 instant 的範圍。
		expect(value({ type: 'instant' }, { op: 'add', args: [noun('start'), duration('P3000000D')] }))
			.toBe('RESULT_OUT_OF_RANGE')
		expect(value({ type: 'instant', max: '2026-03-01T00:00:00Z' }, noun('start')))
			.toBe('RESULT_OUT_OF_RANGE')
		expect(value({ type: 'duration', min: 'PT0S' }, { op: 'sub', args: [noun('start'), noun('end')] }))
			.toBe('RESULT_OUT_OF_RANGE')
		expect(value({ type: 'text', maxLength: 2 }, noun('name')))
			.toBe('RESULT_OUT_OF_RANGE')
		expect(value({ type: 'text', maxLength: 3 }, noun('name')))
			.toEqual({ type: 'text', value: 'abc' })
	})

	it('names the actual range of a time formula that leaves it, in ISO 8601', () => {
		const handle = defined({
			nouns,
			formulas: {
				later: { type: { type: 'instant' }, expression: { op: 'add', args: [noun('start'), duration('PT1S')] } },
				capped: { type: { type: 'duration', scale: 1, min: 'PT0.50S', max: 'PT24H' }, expression: noun('wait') },
				counted: { type: { type: 'integer', min: '0', max: '2.0' }, expression: noun('count') },
				short: { type: { type: 'text', maxLength: 2 }, expression: noun('name') },
			},
		})
		const result = evaluateExpression(handle, { ...BASE, start: '9999-12-31T23:59:59Z', wait: 'P2D' }, { formulas: ['later', 'capped', 'counted', 'short'] })
		const messages = result.success
			? Object.fromEntries(Object.entries(result.formulas)
					.map(([name, item]) => [name, item.status === 'failed' ? item.diagnostic.message : item.status]))
			: {}
		// instant 沒寫端點時是可以寫的範圍；duration 的端點寫成正規形式（D484 (5)）；數值照寫的端點（既有的訊息不變）。
		expect(messages)
			.toEqual({ later: 'later is outside 0001-01-01T00:00:00Z..9999-12-31T23:59:59Z', capped: 'capped is outside PT0.5S..P1D', counted: 'counted is outside 0..2.0', short: 'short is longer than 2 characters' })
	})

	it('compares text by its exact characters', () => {
		expect(holds({ op: 'eq', args: [noun('name'), text('abc')] }))
			.toBe(true)
		expect(holds({ op: 'eq', args: [noun('name'), text('ABC')] }))
			.toBe(false)
		expect(holds({ op: 'eq', args: [noun('note'), text('')] }))
			.toBe(true)
		expect(value({ type: 'text', maxLength: 5 }, { op: 'if', condition: { op: 'eq', args: [noun('note'), text('')] }, then: noun('name'), else: text('x') }))
			.toEqual({ type: 'text', value: 'abc' })
	})

	it('computes set operations in the order of the universe', () => {
		const inputs = { ...BASE, open: ['TUE', 'MON', 'FRI'], closed: ['FRI', 'SUN'] }
		expect(value({ type: 'set', values: DAYS }, { op: 'union', args: [noun('open'), noun('closed')] }, inputs))
			.toEqual({ type: 'set', values: ['MON', 'TUE', 'FRI', 'SUN'] })
		expect(value({ type: 'set', values: DAYS }, { op: 'intersect', args: [noun('open'), noun('closed')] }, inputs))
			.toEqual({ type: 'set', values: ['FRI'] })
		expect(value({ type: 'set', values: DAYS }, { op: 'difference', args: [noun('open'), noun('closed')] }, inputs))
			.toEqual({ type: 'set', values: ['MON', 'TUE'] })
		expect(value({ type: 'integer' }, { op: 'count', arg: { op: 'union', args: [noun('open'), noun('closed')] } }, inputs))
			.toEqual({ type: 'integer', value: '4' })
		expect(holds({ op: 'contains', args: [noun('open'), enumValue('FRI')] }, inputs))
			.toBe(true)
		expect(holds({ op: 'contains', args: [noun('closed'), noun('day')] }, inputs))
			.toBe(false)
		expect(holds({ op: 'subset', args: [set('MON'), noun('open')] }, inputs))
			.toBe(true)
		expect(holds({ op: 'subset', args: [noun('closed'), noun('open')] }, inputs))
			.toBe(false)
		expect(holds({ op: 'isEmpty', args: [{ op: 'intersect', args: [noun('open'), set('SAT')] }] }, inputs))
			.toBe(true)
		expect(holds({ op: 'isEmpty', args: [noun('open')] }, inputs))
			.toBe(false)
	})

	it('rejects input values that are not of the type', () => {
		for (const [name, bad] of [
			['start', '2026-03-01T08:00:00+08:00'],
			['start', '2026-02-30T00:00:00Z'],
			['end', '2025-12-31T23:59:59Z'],
			['wait', 'P31D'],
			['wait', '-PT1S'],
			['wait', 'PT0.5S'],
			['wait', '7200'],
			['fine', 'PT0.25S'],
			['name', 'abcdef'],
			['name', 'a\nb'],
			['name', 1],
			['open', ['MON', 'MON']],
			['open', ['XYZ']],
			['open', 'MON'],
		] as const) {
			const handle = defined({ nouns, predicates: { p: { predicate: { op: 'eq', args: [noun('count'), noun('count')] } } } })
			const result = evaluateExpression(handle, { ...BASE, [name]: bad }, { predicates: [] })
			expect(result.success, `${name} ${JSON.stringify(bad)}`)
				.toBe(false)
		}
		// 碼位計長度：emoji 是一個字元。
		expect(holds({ op: 'eq', args: [noun('name'), text('👍👍👍👍👍')] }, { ...BASE, name: '👍👍👍👍👍' }))
			.toBe(true)
	})
})

describe('analysis', () => {
	it('analyzes ranges of times, text and sets', () => {
		const handle = defined({
			nouns,
			formulas: {
				left: { type: { type: 'duration' }, expression: { op: 'sub', args: [noun('end'), noun('end')] } },
				waited: { type: { type: 'instant' }, expression: { op: 'add', args: [noun('end'), noun('wait')] } },
				label: { type: { type: 'text' }, expression: { op: 'if', condition: { op: 'lt', args: [noun('count'), integer('5')] }, then: text('low'), else: text('high') } },
				both: { type: { type: 'set', values: DAYS }, expression: { op: 'union', args: [noun('open'), set('MON')] } },
				size: { type: { type: 'integer' }, expression: { op: 'count', arg: noun('open') } },
			},
		})
		const result = analyzeExpressionRanges(handle)
		expect(result.success && result.formulas)
			.toEqual({
				left: { type: 'duration', min: '-P364DT23H59M59S', max: 'P364DT23H59M59S' },
				waited: { type: 'instant', min: '2026-01-01T00:00:00Z', max: '2027-01-30T23:59:59Z' },
				label: { type: 'text', values: ['high', 'low'] },
				both: { type: 'set', values: DAYS },
				size: { type: 'number', min: '0', max: '7' },
			})
	})

	it('proves and refutes claims over times by the interval and linear methods', () => {
		const handle = defined({
			nouns,
			predicates: {
				waitNotNegative: { predicate: { op: 'gte', args: [noun('wait'), duration('PT0S')] } },
				later: { predicate: { op: 'gt', args: [{ op: 'add', args: [noun('end'), noun('wait')] }, noun('end')] } },
				afterStart: { predicate: { op: 'gte', args: [{ op: 'add', args: [noun('end'), noun('wait')] }, noun('end')] } },
			},
		})
		expect(proveExpression(handle, 'waitNotNegative'))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(handle, 'afterStart'))
			.toEqual({ status: 'proved', method: 'linear' })
		const refuted = proveExpression(handle, 'later')
		expect(refuted.status)
			.toBe('counterexample')
		expect(refuted.status === 'counterexample' && refuted.inputs)
			.toEqual({ end: expect.stringMatching(/^2026-.*Z$/u), wait: 'PT0S' })
	})

	it('proves and refutes claims over sets and text', () => {
		const handle = defined({
			nouns,
			predicates: {
				intersectInside: { predicate: { op: 'subset', args: [{ op: 'intersect', args: [noun('open'), noun('closed')] }, noun('open')] } },
				differenceApart: { predicate: { op: 'isEmpty', args: [{ op: 'intersect', args: [{ op: 'difference', args: [noun('open'), noun('closed')] }, noun('closed')] }] } },
				countBound: { predicate: { op: 'lte', args: [{ op: 'count', arg: { op: 'union', args: [noun('open'), noun('closed')] } }, { op: 'add', args: [{ op: 'count', arg: noun('open') }, { op: 'count', arg: noun('closed') }] }] } },
				containsDay: { predicate: { op: 'any', args: [{ op: 'contains', args: [noun('open'), noun('day')] }, { op: 'contains', args: [noun('closed'), noun('day')] }] } },
				namedAbc: { predicate: { op: 'any', args: [{ op: 'eq', args: [noun('name'), text('abc')] }, { op: 'eq', args: [noun('name'), noun('note')] }] } },
				textReflexive: { predicate: { op: 'eq', args: [noun('name'), noun('name')] } },
			},
		})
		for (const proved of ['intersectInside', 'differenceApart', 'countBound', 'textReflexive']) {
			expect(proveExpression(handle, proved), proved)
				.toMatchObject({ status: 'proved' })
		}
		const day = proveExpression(handle, 'containsDay')
		expect(day.status)
			.toBe('counterexample')
		if (day.status === 'counterexample') {
			const { open, closed, day: picked } = day.inputs as { open: string[], closed: string[], day: string }
			expect(open.includes(picked) || closed.includes(picked))
				.toBe(false)
		}
		const named = proveExpression(handle, 'namedAbc')
		expect(named.status)
			.toBe('counterexample')
		if (named.status === 'counterexample') {
			const { name, note } = named.inputs as { name: string, note: string }
			expect(name).not.toBe('abc')
			expect(name).not.toBe(note)
			expect([...name].length)
				.toBeLessThanOrEqual(5)
		}
	})

	it('keeps the other text values apart from every literal and proves equality chains of text and enum variables', () => {
		const handle = defined({
			nouns: { ...nouns, x: { type: { type: 'text' } }, y: { type: { type: 'text' } }, z: { type: { type: 'text' } }, a: { type: { type: 'enum', values: DAYS } }, b: { type: { type: 'enum', values: DAYS } } },
			predicates: {
				// 字面值長得像「其他的值」的內部標記（`\u0000` 加數字）時，x 仍然可以是別的值。
				nul: { predicate: { op: 'eq', args: [noun('x'), text('\u00000')] } },
				nulOrOther: { predicate: { op: 'any', args: [{ op: 'eq', args: [noun('x'), text('\u00000')] }, { op: 'eq', args: [noun('x'), text('\u00001')] }] } },
				textTransitive: { predicate: { op: 'any', args: [{ op: 'neq', args: [noun('x'), noun('y')] }, { op: 'neq', args: [noun('y'), noun('z')] }, { op: 'eq', args: [noun('x'), noun('z')] }] } },
				textPigeonhole: { predicate: { op: 'any', args: [{ op: 'eq', args: [noun('x'), noun('y')] }, { op: 'eq', args: [noun('y'), noun('z')] }, { op: 'eq', args: [noun('x'), noun('z')] }] } },
				enumTransitive: { predicate: { op: 'any', args: [{ op: 'neq', args: [noun('day'), noun('a')] }, { op: 'neq', args: [noun('a'), noun('b')] }, { op: 'eq', args: [noun('day'), noun('b')] }] } },
				enumIn: { predicate: { op: 'any', args: [{ op: 'not', args: [{ op: 'in', args: [noun('day'), [noun('a')]] }] }, { op: 'eq', args: [noun('a'), noun('day')] }] } },
				differentLength: { predicate: { op: 'any', args: [{ op: 'neq', args: [noun('name'), noun('x')] }, { op: 'neq', args: [noun('x'), noun('note')] }, { op: 'eq', args: [noun('name'), noun('note')] }] } },
			},
		})
		for (const name of ['nul', 'nulOrOther']) {
			const found = proveExpression(handle, name)
			expect(found.status, name)
				.toBe('counterexample')
			if (found.status === 'counterexample') {
				const evaluated = evaluateExpression(handle, found.inputs, { predicates: [name] })
				expect(evaluated.success && evaluated.predicates[name], name)
					.toEqual({ status: 'value', value: false })
			}
		}
		for (const name of ['textTransitive', 'enumTransitive', 'enumIn']) {
			expect(proveExpression(handle, name), name)
				.toEqual({ status: 'proved', method: 'linear' })
		}
		expect(proveExpression(handle, 'textPigeonhole').status)
			.toBe('counterexample')
		// 值的清單不同（`name` 有 maxLength）時照逐值的寫法，結果一樣對。
		expect(proveExpression(handle, 'differentLength'))
			.toMatchObject({ status: 'proved' })
		// name 最多 5 個字元，放不下 'abcdef'：x 是 'abcdef' 時 name 一定和它不同。兩邊可能的值的清單不同，不能只比位置。
		// 值的個數相同、順序不同的 enum 也不能只比位置。
		const lengths = defined({ nouns: { ...nouns, x: { type: { type: 'text' } }, abc: { type: { type: 'enum', values: ['A', 'B', 'C'] } }, reversed: { type: { type: 'enum', values: ['C', 'B', 'A'] } } }, predicates: {
			tooLong: { predicate: { op: 'any', args: [{ op: 'neq', args: [noun('name'), noun('x')] }, { op: 'neq', args: [noun('x'), text('abcdef')] }] } },
			sameDay: { predicate: { op: 'any', args: [{ op: 'neq', args: [noun('abc'), noun('reversed')] }, { op: 'neq', args: [noun('abc'), enumValue('A')] }, { op: 'eq', args: [noun('reversed'), enumValue('A')] }] } },
		} })
		for (const name of ['tooLong', 'sameDay']) {
			expect(proveExpression(lengths, name), name)
				.toMatchObject({ status: 'proved' })
		}
	})

	it('reaches only examples or sampling for a duration times a noun, and proves a duration times a constant', () => {
		const handle = defined({
			nouns,
			predicates: {
				grows: { predicate: { op: 'gte', args: [{ op: 'mul', args: [noun('wait'), noun('count')] }, noun('wait')] } },
				tripled: { predicate: { op: 'gte', args: [{ op: 'mul', args: [noun('wait'), integer('3')] }, noun('wait')] } },
			},
		})
		// 乘以名詞在線性片段之外（D465：duration 乘以名詞只到 `examples` 或 `sampled`）；count 是 0 時不成立，抽樣找得到。
		expect(proveExpression(handle, 'grows'))
			.toMatchObject({ status: 'incomplete', reason: 'nonlinear' })
		expect(sampleExpression(handle, { kind: 'always', predicate: 'grows' }, { seed: 'd' }))
			.toMatchObject({ status: 'counterexample', inputs: { count: '0' } })
		expect(proveExpression(handle, 'tripled'))
			.toEqual({ status: 'proved', method: 'linear' })
	})

	// 量集合的證明規模（modeling-extension §3、§11 第 1 步）：36 個值的逐值運算和 `count`，用預設的上限。
	it('proves per-value set claims over a universe of 36 values within the default limits', () => {
		const values = Array.from({ length: 36 }, (_, index) => `V${index}`)
		const many = { type: 'set', values }
		const actual = { op: 'intersect', args: [{ op: 'intersect', args: [noun('a'), noun('b')] }, noun('c')] }
		const count = (arg: unknown): unknown => ({ op: 'count', arg })
		const definition = {
			nouns: { a: { type: many }, b: { type: many }, c: { type: many }, v: { type: { type: 'enum', values } } },
			predicates: {
				withinCap: { predicate: { op: 'subset', args: [actual, noun('b')] } },
				distributes: { predicate: { op: 'subset', args: [{ op: 'intersect', args: [noun('a'), { op: 'union', args: [noun('b'), noun('c')] }] }, { op: 'union', args: [{ op: 'intersect', args: [noun('a'), noun('b')] }, { op: 'intersect', args: [noun('a'), noun('c')] }] }] } },
				member: { predicate: { op: 'any', args: [{ op: 'not', args: [{ op: 'contains', args: [actual, noun('v')] }] }, { op: 'contains', args: [noun('a'), noun('v')] }] } },
				apart: { predicate: { op: 'isEmpty', args: [{ op: 'intersect', args: [{ op: 'difference', args: [noun('a'), noun('b')] }, noun('b')] }] } },
				countWithin: { predicate: { op: 'lte', args: [count(actual), count(noun('a'))] } },
				countUnion: { predicate: { op: 'lte', args: [count({ op: 'union', args: [noun('a'), noun('b')] }), { op: 'add', args: [count(noun('a')), count(noun('b'))] }] } },
				inclusionExclusion: { predicate: { op: 'eq', args: [{ op: 'add', args: [count({ op: 'union', args: [noun('a'), noun('b')] }), count({ op: 'intersect', args: [noun('a'), noun('b')] })] }, { op: 'add', args: [count(noun('a')), count(noun('b'))] }] } },
				notAll: { predicate: { op: 'lt', args: [count({ op: 'difference', args: [noun('a'), noun('b')] }), integer('36')] } },
				someLeft: { predicate: { op: 'not', args: [{ op: 'isEmpty', args: [actual] }] } },
			},
		}
		const handle = defined(definition)
		for (const name of ['withinCap', 'distributes', 'member', 'apart', 'countWithin', 'countUnion']) {
			expect(proveExpression(handle, name, { limits: DEFAULT_EXPRESSION_PROOF_LIMITS }), name)
				.toEqual({ status: 'proved', method: 'linear' })
		}
		const all = proveExpression(handle, 'notAll')
		expect(all.status === 'counterexample' && (all.inputs as { a: string[], b: string[] }))
			.toEqual({ a: values, b: [] })
		expect(proveExpression(handle, 'someLeft'))
			.toMatchObject({ status: 'counterexample' })
		// 逐值的恆等式加總之後（排容原理）放鬆問題看不出來，分支定界在預設上限內證不完：照實回報 incomplete。
		expect(proveExpression(handle, 'inclusionExclusion'))
			.toMatchObject({ status: 'incomplete', reason: 'budget' })
	})

	it('samples counterexamples with ISO times, text and sets', () => {
		const handle = defined({
			nouns,
			predicates: {
				short: { predicate: { op: 'lt', args: [noun('wait'), duration('P10D')] } },
				early: { predicate: { op: 'lt', args: [noun('end'), instant('2026-06-01T00:00:00Z')] } },
				fewTags: { predicate: { op: 'lte', args: [{ op: 'count', arg: noun('open') }, integer('2')] } },
				named: { predicate: { op: 'neq', args: [noun('name'), text('abc')] } },
			},
		})
		const short = sampleExpression(handle, { kind: 'always', predicate: 'short' }, { seed: 's' })
		expect(short)
			.toMatchObject({ status: 'counterexample', inputs: { wait: 'P10D' }, minimal: true })
		const early = sampleExpression(handle, { kind: 'always', predicate: 'early' }, { seed: 's' })
		expect(early)
			.toMatchObject({ status: 'counterexample', inputs: { end: '2026-06-01T00:00:00Z' }, minimal: true })
		const few = sampleExpression(handle, { kind: 'always', predicate: 'fewTags' }, { seed: 's' })
		expect(few.status === 'counterexample' && (few.inputs.open as string[]).length)
			.toBe(3)
		const named = sampleExpression(handle, { kind: 'always', predicate: 'named' }, { seed: 's' })
		expect(named)
			.toMatchObject({ status: 'counterexample', inputs: { name: 'abc' } })
	})

	it('finds inputs on the boundaries of time comparisons', () => {
		const handle = defined({ nouns, predicates: { p: { predicate: { op: 'lt', args: [{ op: 'sub', args: [noun('end'), noun('start')] }, duration('P90D')] } } } })
		const [site] = getExpressionComparisons(handle)!
		const result = findExpressionBoundaryInputs(handle, ([-1, 0, 1] as const).map(step => ({ path: site!.path, step })), { seed: 'b', samples: 0 })
		expect(result.success)
			.toBe(true)
		if (result.success) {
			for (const [index, point] of result.points.entries()) {
				expect(point.status, String(index))
					.toBe('found')
				const { start, end } = (point as unknown as { inputs: { start: string, end: string } }).inputs
				expect((Date.parse(end) - Date.parse(start)) / 1000 - 90 * 86_400)
					.toBe(index - 1)
			}
		}
	})

	it('finds the direction of time inputs and leaves set operations unknown', () => {
		const handle = defined({
			nouns,
			formulas: {
				due: { type: { type: 'instant' }, expression: { op: 'add', args: [noun('end'), noun('wait')] } },
				size: { type: { type: 'integer' }, expression: { op: 'count', arg: noun('open') } },
			},
		})
		const result = analyzeExpressionMonotonicity(handle)
		expect(result.success && result.monotonic)
			.toEqual([
				{ formula: 'due', noun: 'end', direction: 'nondecreasing' },
				{ formula: 'due', noun: 'wait', direction: 'nondecreasing' },
			])
	})

	it('moves time literals one step of seconds when generating mutants and compares set and time values', () => {
		const handle = defined({
			nouns,
			formulas: {
				due: { type: { type: 'instant' }, expression: { op: 'add', args: [noun('end'), duration('P1D')] } },
				both: { type: { type: 'set', values: DAYS }, expression: { op: 'union', args: [noun('open'), set('MON')] } },
			},
			predicates: { soon: { predicate: { op: 'lt', args: [noun('count'), integer('3')] } } },
		})
		const generated = generateExpressionMutants(handle)
		// duration、instant 的字面值也移動一個格點（秒），寫成正規的 ISO 8601；集合的字面值不改。
		expect(generated.success && generated.mutants.map(mutant => [mutant.path.join('.'), mutant.change, afterValue(mutant)]))
			.toEqual([
				['formulas.due.expression.args.1', 'decrease', 'PT23H59M59S'],
				['formulas.due.expression.args.1', 'increase', 'P1DT1S'],
				['predicates.soon.predicate.args.1', 'decrease', '2'],
				['predicates.soon.predicate.args.1', 'increase', '4'],
			])
		// 和 instant 比較：格點是比較另一邊的秒數的小數位數；比較的一邊是字面值時不另外互換比較子（和數值相同）。
		const compared = defined({ nouns, predicates: { late: { predicate: { op: 'gte', args: [noun('end'), instant('2026-03-01T00:00:00Z')] } }, long: { predicate: { op: 'gt', args: [noun('fine'), duration('PT1.5S')] } } } })
		const moved = generateExpressionMutants(compared)
		expect(moved.success && moved.mutants.map(mutant => [mutant.change, afterValue(mutant)]))
			.toEqual([['decrease', '2026-02-28T23:59:59Z'], ['increase', '2026-03-01T00:00:01Z'], ['decrease', 'PT1.4S'], ['increase', 'PT1.6S']])
		// 移出 instant 可以寫的範圍的那一邊不產生。
		const edge = defined({ nouns, predicates: { last: { predicate: { op: 'lte', args: [noun('start'), instant('9999-12-31T23:59:59Z')] } } } })
		const atEdge = generateExpressionMutants(edge)
		expect(atEdge.success && atEdge.mutants.map(mutant => mutant.change))
			.toEqual(['decrease'])
		const inputs = { ...BASE, end: '2026-03-02T00:00:00Z', open: ['TUE'] }
		const vectors: ExpressionMutantVector[] = [{ inputs, formulas: { due: 'PT0S' } }, { inputs, formulas: { due: '2026-03-03T00:00:00Z', both: ['TUE', 'MON'] } }]
		const assessed = assessExpressionMutants(handle, vectors, { seed: 'm' })
		expect(assessed.success)
			.toBe(true)
		const wrong = assessExpressionMutants(handle, [{ inputs, formulas: { both: [1] } }] as unknown as ExpressionMutantVector[])
		expect(wrong.success)
			.toBe(false)
	})
})

describe('proof encodings of sets, enums and text', () => {
	it('simplifies set operations with literal sets and branches on sets', () => {
		const handle = defined({
			nouns,
			predicates: {
				// 和字面值的聯集、交集、差集各種化簡（常數 0 和 1 在左或右）。
				unionLiteral: { predicate: { op: 'contains', args: [{ op: 'union', args: [set('MON'), noun('open')] }, enumValue('MON')] } },
				unionLiteralRight: { predicate: { op: 'subset', args: [noun('open'), { op: 'union', args: [noun('open'), set('TUE')] }] } },
				intersectLiteral: { predicate: { op: 'subset', args: [{ op: 'intersect', args: [set('MON', 'TUE'), noun('open')] }, set('MON', 'TUE')] } },
				intersectLiteralRight: { predicate: { op: 'subset', args: [{ op: 'intersect', args: [noun('open'), set('MON')] }, noun('open')] } },
				differenceFromLiteral: { predicate: { op: 'isEmpty', args: [{ op: 'intersect', args: [{ op: 'difference', args: [set('MON', 'TUE'), noun('open')] }, noun('open')] }] } },
				differenceOfLiteral: { predicate: { op: 'subset', args: [{ op: 'difference', args: [noun('open'), set('MON')] }, noun('open')] } },
				differenceMissing: { predicate: { op: 'isEmpty', args: [{ op: 'difference', args: [set('MON'), { op: 'union', args: [set('MON'), noun('closed')] }] }] } },
				branch: { predicate: { op: 'subset', args: [{ op: 'if', condition: { op: 'contains', args: [noun('open'), noun('day')] }, then: noun('open'), else: { op: 'union', args: [noun('open'), set('MON')] } } as unknown as ExpressionNode, { op: 'union', args: [noun('open'), set('MON')] }] } },
				sameBranch: { predicate: { op: 'subset', args: [{ op: 'if', condition: { op: 'lt', args: [noun('count'), integer('3')] }, then: set('MON'), else: set('MON') } as unknown as ExpressionNode, noun('open')] } },
				// enum 的值是 `if` 時照情況展開，不用 one-hot。
				enumBranch: { predicate: { op: 'contains', args: [noun('open'), { op: 'if', condition: { op: 'lt', args: [noun('count'), integer('3')] }, then: enumValue('MON'), else: noun('day') }] } },
				absent: { predicate: { op: 'not', args: [{ op: 'contains', args: [set('MON'), noun('day')] }] } },
			},
		})
		for (const proved of ['unionLiteral', 'unionLiteralRight', 'intersectLiteral', 'intersectLiteralRight', 'differenceFromLiteral', 'differenceOfLiteral', 'differenceMissing', 'branch']) {
			expect(proveExpression(handle, proved), proved)
				.toEqual({ status: 'proved', method: 'linear' })
		}
		const same = proveExpression(handle, 'sameBranch')
		expect(same.status === 'counterexample' && (same.inputs as { open: string[] }).open)
			.toEqual([])
		const branch = proveExpression(handle, 'enumBranch')
		expect(branch.status)
			.toBe('counterexample')
		if (branch.status === 'counterexample') {
			const inputs = branch.inputs as { count: string, open: string[], day: string }
			expect(inputs.open).not.toContain(Number(inputs.count) < 3 ? 'MON' : inputs.day)
		}
		expect(proveExpression(handle, 'absent'))
			.toMatchObject({ status: 'counterexample', inputs: { day: 'MON' } })
	})

	it('proves text formulas within their length or finds a value that is too long', () => {
		const handle = defined({
			nouns,
			formulas: {
				fits: { type: { type: 'text', maxLength: 3 }, expression: { op: 'if', condition: { op: 'lt', args: [noun('count'), integer('3')] }, then: text('ab'), else: text('abc') } },
				tooLong: { type: { type: 'text', maxLength: 2 }, expression: { op: 'if', condition: { op: 'lt', args: [noun('count'), integer('3')] }, then: text('ab'), else: text('abc') } },
				// 區間看不出來（name 最長 5 個字），線性的編碼看得出只有 name 是 `x` 時才取 name。
				passed: { type: { type: 'text', maxLength: 4 }, expression: { op: 'if', condition: { op: 'eq', args: [noun('name'), text('x')] }, then: noun('name'), else: { op: 'if', condition: { op: 'eq', args: [noun('name'), text('abcde')] }, then: text('none'), else: text('y') } } },
			},
		})
		expect(proveExpression(handle, { kind: 'defined', formula: 'fits' }))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(handle, { kind: 'defined', formula: 'tooLong' }))
			.toMatchObject({ status: 'counterexample', inputs: { count: '3' } })
		expect(proveExpression(handle, { kind: 'defined', formula: 'passed' }))
			.toEqual({ status: 'proved', method: 'linear' })
	})

	it('evaluates properties whose follow-up changes times and sets', () => {
		const handle = defined({
			nouns,
			properties: {
				later: { followUp: { end: { op: 'add', args: [noun('end'), duration('PT1H')] }, open: { op: 'union', args: [noun('open'), set('SAT')] } }, holds: { op: 'all', args: [{ op: 'lt', args: [noun('end'), { noun: 'end', run: 'followUp' }] }, { op: 'contains', args: [{ noun: 'open', run: 'followUp' }, enumValue('SAT')] }, { op: 'not', args: [{ op: 'isEmpty', args: [{ noun: 'open', run: 'followUp' }] }] }] } },
			},
		})
		const result = evaluateExpressionProperty(handle, 'later', { ...BASE, open: ['TUE'] })
		expect(result)
			.toMatchObject({ success: true, outcome: 'holds', followUp: { end: '2026-03-02T10:30:00Z', open: ['TUE', 'SAT'] } })
		expect(proveExpression(handle, { kind: 'property', property: 'later' }))
			.toMatchObject({ status: 'proved' })
	})

	it('walks set predicates in branches and leaves set formulas out of monotonicity', () => {
		const handle = defined({
			nouns,
			formulas: {
				fee: { type: { type: 'integer' }, expression: { op: 'if', condition: { op: 'all', args: [{ op: 'contains', args: [noun('open'), noun('day')] }, { op: 'subset', args: [noun('closed'), noun('open')] }, { op: 'isEmpty', args: [noun('colors')] }] }, then: { op: 'count', arg: noun('open') }, else: integer('0') } },
				both: { type: { type: 'set', values: DAYS }, expression: { op: 'difference', args: [noun('open'), noun('closed')] } },
			},
		})
		const branches = analyzeExpressionBranches(handle, { seed: 'x' })
		expect(branches.success && branches.branches.map(branch => branch.status))
			.toEqual(['reachable', 'reachable'].map(() => expect.any(String)))
		const monotonic = analyzeExpressionMonotonicity(handle)
		expect(monotonic.success && monotonic.monotonic)
			.toEqual([])
		expect(formulaCodes({ type: 'set', values: DAYS }, { op: 'if', condition: { op: 'lt', args: [noun('count'), integer('3')] }, then: noun('open'), else: set('MON') }))
			.toEqual([])
		expect(formulaCodes({ type: 'instant' }, { op: 'sum', list: 'stays', of: noun('start') }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formulaCodes({ type: 'integer' }, { op: 'count', arg: { op: 'add', args: [noun('wait'), integer('1')] } }))
			.toEqual(['TYPE_MISMATCH'])
	})

	it('samples random text, enum and set values once the systematic samples run out', () => {
		const handle = defined({ nouns, predicates: { p: { predicate: { op: 'any', args: [{ op: 'eq', args: [noun('name'), noun('note')] }, { op: 'neq', args: [noun('name'), noun('note')] }, { op: 'contains', args: [noun('open'), noun('day')] }] } } } })
		expect(sampleExpression(handle, { kind: 'always', predicate: 'p' }, { seed: 'r', samples: 300 }))
			.toMatchObject({ status: 'passed', counts: { checked: 300 } })
	})

	it('starts unused inputs from a neutral value of each type', () => {
		expect([{ type: 'text' }, { type: 'set', values: ['A'] }, { type: 'duration' }, { type: 'duration', min: 'PT1H' }, { type: 'instant' }, { type: 'instant', min: '2026-01-01T00:00:00Z' }, { type: 'instant', max: '1900-01-01T00:00:00Z' }].map(type => defaultInput(type as never)))
			.toEqual(['', [], 'PT0S', 'PT1H', '1970-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '1900-01-01T00:00:00Z'])
	})
})

describe('jSON Schema of the new values', () => {
	function matches(type: unknown, value: unknown): boolean {
		const result = expressionValueSchema(type)
		if (!result.valid)
			throw new Error(JSON.stringify(result.diagnostics))
		const schema = result.schema as { type: string, pattern?: string, maxLength?: number, items?: { enum: string[] }, uniqueItems?: boolean }
		if (schema.type === 'array') {
			return Array.isArray(value) && value.every(item => schema.items!.enum.includes(item)) && new Set(value).size === value.length
		}
		return typeof value === 'string' && new RegExp(schema.pattern!, 'u')
			.test(value) && (schema.maxLength === undefined || [...value].length <= schema.maxLength)
	}

	it('describes durations, instants, text and sets', () => {
		expect(expressionValueSchema({ type: 'instant', min: '2026-01-01T00:00:00Z' }))
			.toMatchObject({ valid: true, schema: { 'type': 'string', 'format': 'date-time', 'x-bedrock-min': '2026-01-01T00:00:00Z' } })
		expect(expressionValueSchema({ type: 'duration', max: 'P1D' }))
			.toMatchObject({ valid: true, schema: { 'type': 'string', 'x-bedrock-max': 'P1D' } })
		// 標準的驗證器不檢查 `x-bedrock-*` 的範圍、不檢查日期是否存在：description 寫明（D484 (6) 的要求，不提 SpecDesk）。
		const described = (type: unknown) => {
			const result = expressionValueSchema(type)
			return result.valid ? String(result.schema.description) : ''
		}
		expect(described({ type: 'duration' }))
			.toContain('x-bedrock-min and x-bedrock-max, which a standard JSON Schema validator does not check')
		expect(described({ type: 'instant' }))
			.toContain('not whether the date exists')
		expect(described({ type: 'text' }))
			.toBe('undefined')
		expect(expressionValueSchema({ type: 'set', values: ['A', 'B'] }))
			.toMatchObject({ valid: true, schema: { type: 'array', items: { type: 'string', enum: ['A', 'B'] }, uniqueItems: true } })
		expect(expressionValueSchema({ type: 'text', maxLength: 3 }))
			.toMatchObject({ valid: true, schema: { type: 'string', maxLength: 3 } })
		for (const good of ['P1D', 'PT0S', '-PT1H30M', 'PT1.0S', 'P1DT2H']) {
			expect(matches({ type: 'duration' }, good), good)
				.toBe(true)
		}
		for (const bad of ['P1Y', 'PT', 'P', 'PT0.5S', '1D']) {
			expect(matches({ type: 'duration' }, bad), bad)
				.toBe(false)
		}
		expect(matches({ type: 'duration', scale: 2 }, 'PT0.25S'))
			.toBe(true)
		expect(matches({ type: 'duration', scale: 2 }, 'PT0.125S'))
			.toBe(false)
		expect(matches({ type: 'instant' }, '2026-01-01T00:00:00Z'))
			.toBe(true)
		for (const bad of ['0000-01-01T00:00:00Z', '2026-01-01T00:00:00+08:00', '2026-13-01T00:00:00Z', '2026-01-01T24:00:00Z']) {
			expect(matches({ type: 'instant' }, bad), bad)
				.toBe(false)
		}
		expect(matches({ type: 'text', maxLength: 3 }, 'abc'))
			.toBe(true)
		expect(matches({ type: 'text', maxLength: 3 }, 'abcd'))
			.toBe(false)
		expect(matches({ type: 'text' }, 'a\u2028b'))
			.toBe(false)
		expect(matches({ type: 'set', values: ['A', 'B'] }, ['B']))
			.toBe(true)
		expect(matches({ type: 'set', values: ['A', 'B'] }, ['A', 'A']))
			.toBe(false)
	})
})

// D537：`union` 的兩邊都直接是集合字面值時不用有交集。
describe('the union of two set literals that share no value', () => {
	const union = (...args: ExpressionNode[]): unknown => ({ op: 'union', args })
	const either = (then: ExpressionNode): ExpressionNode => ({ op: 'if', condition: { op: 'isEmpty', args: [noun('open')] }, then, else: set() })
	const messages = (expression: unknown): string[] => {
		const result = defineExpression({ nouns, formulas: { f: { type: { type: 'set', values: DAYS }, expression } } })
		return result.valid ? [] : result.diagnostics.map(item => `${item.code} ${item.message}`)
	}
	const written = {
		nouns,
		formulas: {
			free: { type: { type: 'set', values: DAYS }, expression: union(set('MON'), set('TUE', 'WED')) },
			busy: { type: { type: 'integer' }, expression: { op: 'add', args: [{ op: 'count', arg: union(set('MON'), set('TUE', 'WED')) }, noun('count')] } },
		},
		predicates: {
			known: { predicate: { op: 'any', args: [{ op: 'not', args: [{ op: 'in', args: [noun('day'), [enumValue('MON'), enumValue('TUE')]] }] }, { op: 'contains', args: [union(set('MON'), set('TUE', 'WED')), noun('day')] }] } },
			isFree: { predicate: { op: 'contains', args: [union(set('MON'), set('TUE', 'WED')), noun('day')] } },
			crowded: { predicate: { op: 'gte', args: [{ op: 'add', args: [{ op: 'count', arg: union(set('MON'), set('TUE', 'WED')) }, noun('count')] }, integer('5')] } },
			impossible: { predicate: { op: 'lt', args: [{ op: 'add', args: [{ op: 'count', arg: union(set('MON'), set('TUE', 'WED')) }, noun('count')] }, integer('3')] } },
		},
	}

	it('accepts only literals written directly, and its type has the values of both sides', () => {
		expect(messages(union(set('MON'), set('TUE'))))
			.toEqual([])
		// 宣告的型別少了其中一邊的值就放不下：兩邊的值都在型別裡。
		for (const values of [['MON'], ['TUE']]) {
			expect(formulaCodes({ type: 'set', values }, union(set('MON'), set('TUE'))), values.join())
				.toEqual(['TYPE_MISMATCH'])
		}
		// 合起來之後照型別和別的集合比：和其中一邊有交集就可以。
		expect(predicateCodes({ op: 'subset', args: [union(set('RED'), set('MON')), noun('open')] }))
			.toEqual([])
		expect(predicateCodes({ op: 'subset', args: [union(set('GREEN'), set('PINK')), noun('open')] }))
			.toEqual(['TYPE_MISMATCH'])
	})

	it('still refuses everything else that shares no value, and says how to combine written values', () => {
		const how = '; to combine values of the same enum written here, list them in one set literal, or move one side into a formula that declares the set type'
		expect(messages(union(either(set('MON')), either(set('TUE')))))
			.toEqual([`TYPE_MISMATCH No value of set {MON} is a value of set {TUE}${how}`])
		expect(messages(union(either(set('MON')), set('TUE'))))
			.toEqual([`TYPE_MISMATCH No value of set {MON} is a value of set {TUE}${how}`])
		expect(messages({ op: 'union', args: [union(set('MON'), set('TUE')), set('WED')] }))
			.toEqual([`TYPE_MISMATCH No value of set {MON, TUE} is a value of set {WED}${how}`])
		for (const op of ['intersect', 'difference']) {
			expect(messages({ op, args: [set('MON'), set('TUE')] }), op)
				.toEqual(['TYPE_MISMATCH No value of set {MON} is a value of set {TUE}'])
		}
		expect(messages(union(noun('open'), set('RED'))))
			.toEqual([`TYPE_MISMATCH No value of set {${DAYS.join(', ')}} is a value of set {RED}`])
		expect(predicateCodes({ op: 'subset', args: [set('MON'), set('TUE')] }))
			.toEqual(['TYPE_MISMATCH'])
		// 元素的型別不同照舊不能一起算。
		const texts: ExpressionNode = { literal: { type: 'set', of: 'text', values: ['MON'] } }
		const integers: ExpressionNode = { literal: { type: 'set', of: 'integer', values: ['1'] } }
		for (const args of [[texts, integers], [texts, set('MON')], [set('MON'), integers]] as const) {
			expect(formulaCodes({ type: 'set', values: DAYS }, union(...args)))
				.toEqual(['TYPE_MISMATCH'])
		}
	})

	it('evaluates, proves, samples and finds boundaries and mutants like one literal with all the values', () => {
		const handle = defined(written)
		const one = defined(JSON.parse(JSON.stringify(written)
			.replaceAll(JSON.stringify(union(set('MON'), set('TUE', 'WED'))), JSON.stringify(set('MON', 'TUE', 'WED')))))
		for (const day of DAYS) {
			const inputs = { day, count: '2' }
			const result = evaluateExpression(handle, inputs)
			expect(result)
				.toEqual(evaluateExpression(one, inputs))
			expect(result)
				.toMatchObject({ success: true, formulas: { free: { value: { type: 'set', values: ['MON', 'TUE', 'WED'] } }, busy: { value: { value: '5' } } }, predicates: { isFree: { value: ['MON', 'TUE', 'WED'].includes(day) }, crowded: { value: true } } })
		}
		expect(proveExpression(handle, { kind: 'always', predicate: 'known' }))
			.toMatchObject({ status: 'proved' })
		expect(proveExpression(handle, { kind: 'never', predicate: 'impossible' }))
			.toMatchObject({ status: 'proved' })
		const wrong = proveExpression(handle, { kind: 'always', predicate: 'isFree' })
		expect(wrong)
			.toMatchObject({ status: 'counterexample', inputs: { day: expect.stringMatching(/^(?:THU|FRI|SAT|SUN)$/u) } })
		expect(proveExpression(handle, { kind: 'always', predicate: 'crowded' }))
			.toMatchObject({ status: 'counterexample' })
		expect(sampleExpression(handle, { kind: 'always', predicate: 'known' }))
			.toMatchObject({ status: 'passed' })
		expect(sampleExpression(handle, { kind: 'always', predicate: 'isFree' }))
			.toMatchObject({ status: 'counterexample' })
		// 切換點：3 個值加件數 ≥ 5，差 −1 和 0 是件數 1 和 2；< 3 的差 −1 走不到。
		const at = (name: string) => getExpressionComparisons(handle)!.find(site => site.path[1] === name)!.path
		expect(findExpressionBoundaryInputs(handle, [{ path: at('crowded'), step: -1 }, { path: at('crowded'), step: 0 }, { path: at('impossible'), step: -1 }]))
			.toMatchObject({ success: true, points: [{ status: 'found', inputs: { count: '1' } }, { status: 'found', inputs: { count: '2' } }, { status: 'unreachable' }] })
		// mutant：和寫成一個字面值的那一份產生同樣多個，判斷也相同。
		const vectors: ExpressionMutantVector[] = [{ inputs: { day: 'MON', count: '2' }, predicates: { isFree: true, crowded: true, known: true } }, { inputs: { day: 'THU', count: '1' }, predicates: { isFree: false, crowded: false, known: true } }]
		const verdicts = (subject: typeof handle) => {
			const result = assessExpressionMutants(subject, vectors)
			if (!result.success)
				throw new Error(JSON.stringify(result.diagnostics))
			return result.results.map(item => [item.mutant.change, afterValue(item.mutant), item.verdict])
		}
		expect(verdicts(handle).length)
			.toBeGreaterThan(0)
		expect(verdicts(handle))
			.toEqual(verdicts(one))
		expect(verdicts(handle)
			.some(([, , verdict]) => verdict === 'killed'))
			.toBe(true)
	})
})
