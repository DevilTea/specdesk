// 數值比較的切換點（W-03g2 的「沒涵蓋的邊界附建議的例子列」用的通用能力）：抽樣碰到的、證明層找到的、證明沒有的，以及
// 兩邊都答不出來的。
import type { SourcePath } from '../core/types'
import type { ExpressionBoundaryInputs, ExpressionBoundaryOptions, ExpressionBoundaryPoint } from './boundaries'
import type { ExpressionDefinition, ExpressionLimits, ExpressionNode, ExpressionPredicate } from './types'
import { describe, expect, it } from 'vitest'
import { findExpressionBoundaryInputs } from './boundaries'
import { defineExpression, getExpressionComparisons } from './definition'
import { evaluateExpression } from './evaluation'

const int = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
const noun = (name: string): ExpressionNode => ({ noun: name })
const field = (name: string): ExpressionNode => ({ field: name })
const is = (op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const when = (condition: ExpressionPredicate, then: ExpressionNode, otherwise: ExpressionNode): ExpressionNode => ({ op: 'if', condition, then, else: otherwise })
const times = (a: ExpressionNode, b: ExpressionNode): ExpressionNode => ({ op: 'mul', args: [a, b] })
const integer = (range: { min?: string, max?: string } = {}) => ({ type: 'integer' as const, ...range })

function valid(definition: unknown, limits?: Partial<ExpressionLimits>) {
	const result = defineExpression(definition, limits === undefined ? {} : { limits })
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

function find(definition: ExpressionDefinition, points: readonly ExpressionBoundaryPoint[], options: ExpressionBoundaryOptions = {}): readonly ExpressionBoundaryInputs[] {
	const result = findExpressionBoundaryInputs(valid(definition), points, options)
	if (!result.success)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.points
}

/** 一個結果寫成好比對的一行：狀態，和找到的方式、證明的方法或原因。 */
function line(point: ExpressionBoundaryInputs): string {
	return `${point.status} ${point.status === 'found' ? point.found : point.status === 'unreachable' ? point.method : point.reason}`
}

/** 找到的輸入；不是 `found` 時測試失敗。 */
function inputsOf<T = unknown>(point: ExpressionBoundaryInputs | undefined): T {
	if (point?.status !== 'found')
		throw new Error(`Not found: ${JSON.stringify(point)}`)
	return point.inputs as unknown as T
}

/** 這組輸入直接求那個公式或 Predicate 求得出值，而且算到那個比較時兩邊的差（左減右）有 `difference`。 */
function differences(definition: ExpressionDefinition, path: SourcePath, inputs: unknown): string[] {
	const [kind, owner] = path as ['formulas' | 'predicates', string]
	const result = evaluateExpression(valid(definition), inputs, { formulas: kind === 'formulas' ? [owner] : [], predicates: kind === 'predicates' ? [owner] : [], comparisons: true })
	if (!result.success)
		throw new Error(JSON.stringify(result.diagnostics))
	expect(result[kind][owner]!.status)
		.toBe('value')
	return result.comparisons!.filter(record => JSON.stringify(record.path) === JSON.stringify(path))
		.map(record => String(Number(record.left) - Number(record.right)))
}

const shop: ExpressionDefinition = {
	nouns: {
		amount: { type: integer({ min: '0', max: '100000' }) },
		x: { type: integer({ min: '-1000', max: '1000' }) },
		y: { type: integer({ min: '-1000', max: '1000' }) },
		flag: { type: { type: 'boolean' } },
	},
	formulas: {
		fee: { type: integer(), expression: when(is('gte', noun('amount'), int('1000')), int('0'), int('60')) },
		floor: { type: integer(), expression: when(is('gte', noun('amount'), int('0')), int('1'), int('2')) },
		nested: { type: integer(), expression: when(is('gt', noun('x'), int('10')), when(is('lt', noun('x'), noun('y')), int('1'), int('2')), int('3')) },
		product: { type: integer(), expression: when(is('eq', times(noun('x'), noun('y')), int('999983')), int('1'), int('0')) },
		bounded: { type: integer({ max: '5' }), expression: when(is('gt', noun('x'), int('7')), noun('x'), int('0')) },
		extra: { type: integer(), expression: when(is('gte', noun('amount'), int('1000')), noun('x'), noun('y')) },
	},
	predicates: {
		both: { predicate: { op: 'all', args: [is('gt', noun('x'), int('0')), is('lt', noun('y'), noun('x'))] } },
		either: { predicate: { op: 'any', args: [is('gt', noun('x'), int('0')), is('lt', noun('y'), int('5'))] } },
	},
}

const feeAt: SourcePath = ['formulas', 'fee', 'expression', 'condition']

describe('inputs on the switch points of a comparison', () => {
	it('finds one input for each step by sampling, shrunk to the only value that fits', () => {
		const points = find(shop, [{ path: feeAt, step: -1 }, { path: feeAt, step: 0 }, { path: feeAt, step: 1 }])
		expect(points)
			.toEqual([
				{ status: 'found', found: 'sample', inputs: { amount: '999' }, minimal: true },
				{ status: 'found', found: 'sample', inputs: { amount: '1000' }, minimal: true },
				{ status: 'found', found: 'sample', inputs: { amount: '1001' }, minimal: true },
			])
	})

	it('asks the proof layer when there are no samples, and confirms what it finds by evaluation', () => {
		const points = find(shop, [{ path: feeAt, step: 1 }, { path: feeAt, step: -1 }], { samples: 0 })
		expect(points)
			.toEqual([
				{ status: 'found', found: 'proof', inputs: { amount: '1001' }, minimal: true },
				{ status: 'found', found: 'proof', inputs: { amount: '999' }, minimal: true },
			])
	})

	it('shrinks the other nouns of a found input and says so when the steps run out', () => {
		const at: SourcePath = ['formulas', 'extra', 'expression', 'condition']
		for (const options of [{}, { samples: 0 }]) {
			expect(find(shop, [{ path: at, step: 0 }], options))
				.toEqual([{ status: 'found', found: options.samples === 0 ? 'proof' : 'sample', inputs: { amount: '1000', x: '0', y: '0' }, minimal: true }])
		}
		const [unshrunk] = find(shop, [{ path: at, step: 0 }], { shrinkSteps: 0, seed: 'unshrunk' })
		expect(unshrunk)
			.toMatchObject({ status: 'found', found: 'sample', inputs: { amount: '1000' }, minimal: false })
		expect(inputsOf(unshrunk))
			.not
			.toEqual({ amount: '1000', x: '0', y: '0' })
		expect(differences(shop, at, inputsOf(unshrunk)))
			.toEqual(['0'])
	})

	it('proves that no valid input is on a switch point outside the ranges', () => {
		const at: SourcePath = ['formulas', 'floor', 'expression', 'condition']
		expect(find(shop, [{ path: at, step: -1 }, { path: at, step: 0 }])
			.map(line))
			.toEqual(['unreachable interval', 'found sample'])
	})

	it('counts the conditions on the way: an outer if, and the short circuit of all and any', () => {
		// x > 10 才走到 x < y：差 0 時 x = y，而且 x 至少是 11。
		const inner: SourcePath = ['formulas', 'nested', 'expression', 'then', 'condition']
		const [proved] = find(shop, [{ path: inner, step: 0 }], { samples: 0 })
		expect(proved)
			.toMatchObject({ status: 'found', found: 'proof' })
		expect(differences(shop, inner, inputsOf(proved)))
			.toEqual(['0'])
		// all：前面的 x > 0 成立才算 y < x。
		const second: SourcePath = ['predicates', 'both', 'predicate', 'args', 1]
		for (const options of [{}, { samples: 0 }]) {
			const [found] = find(shop, [{ path: second, step: -1 }], options)
			expect(found!.status)
				.toBe('found')
			const inputs = inputsOf<{ x: string, y: string }>(found)
			expect(Number(inputs.x))
				.toBeGreaterThan(0)
			expect(differences(shop, second, inputs))
				.toEqual(['-1'])
		}
		// any：前面的 x > 0 不成立才算 y < 5。
		const later: SourcePath = ['predicates', 'either', 'predicate', 'args', 1]
		for (const options of [{}, { samples: 0 }]) {
			const [found] = find(shop, [{ path: later, step: 0 }], options)
			const inputs = inputsOf<{ x: string, y: string }>(found)
			expect(Number(inputs.x))
				.toBeLessThanOrEqual(0)
			expect(inputs.y)
				.toBe('5')
		}
	})

	it('needs the formula to evaluate: a switch point that only inputs out of the declared range reach is unreachable', () => {
		// x > 7 的 +1 是 x = 8，但 x = 8 時結果 8 超出宣告的上限 5。
		const at: SourcePath = ['formulas', 'bounded', 'expression', 'condition']
		expect(find(shop, [{ path: at, step: 1 }, { path: at, step: 0 }])
			.map(line))
			.toEqual(['unreachable linear', 'found sample'])
	})

	it('reports unknown, with the reason, when neither sampling nor the proof settles it', () => {
		const at: SourcePath = ['formulas', 'product', 'expression', 'condition']
		const [point] = find(shop, [{ path: at, step: 0 }], { samples: 20 })
		expect(point)
			.toMatchObject({ status: 'unknown', reason: 'nonlinear', diagnostics: [expect.objectContaining({ code: 'PROOF_UNSUPPORTED', severity: 'incomplete' })] })
	})

	it('keeps the order of the request across formulas and predicates, and answers a repeated point twice', () => {
		const second: SourcePath = ['predicates', 'both', 'predicate', 'args', 0]
		const floor: SourcePath = ['formulas', 'floor', 'expression', 'condition']
		const points = find(shop, [{ path: second, step: 0 }, { path: floor, step: -1 }, { path: feeAt, step: 0 }, { path: second, step: 0 }, { path: floor, step: -1 }], { samples: 0 })
		expect(points.map(line))
			.toEqual(['found proof', 'unreachable interval', 'found proof', 'found proof', 'unreachable interval'])
		expect(points[0])
			.toEqual(points[3])
		const sampled = find(shop, [{ path: second, step: 0 }, { path: second, step: 0 }])
		expect(sampled.map(line))
			.toEqual(['found sample', 'found sample'])
	})

	it('gives the same result for the same request and settings, and uses the seed and the thresholds', () => {
		const at: SourcePath = ['formulas', 'nested', 'expression', 'then', 'condition']
		const request = [{ path: at, step: 1 as const }]
		expect(find(shop, request, { shrinkSteps: 0 }))
			.toEqual(find(shop, request, { shrinkSteps: 0 }))
		expect(find(shop, request, { shrinkSteps: 0, seed: 'a' }))
			.not
			.toEqual(find(shop, request, { shrinkSteps: 0, seed: 'b' }))
		// 門檻不在定義裡的比較：amount × 7 ≥ 5005 的切換點是 amount = 715，只有另外給門檻時抽樣才碰得到。
		const far: ExpressionDefinition = { nouns: { amount: shop.nouns.amount! }, formulas: { far: { type: integer(), expression: when(is('eq', times(noun('amount'), noun('amount')), int('511225')), int('1'), int('0')) } } }
		const farAt: SourcePath = ['formulas', 'far', 'expression', 'condition']
		expect(find(far, [{ path: farAt, step: 0 }], { samples: 50 })
			.map(line))
			.toEqual(['unknown nonlinear'])
		expect(find(far, [{ path: farAt, step: 0 }], { samples: 50, thresholds: ['715'] }))
			.toEqual([{ status: 'found', found: 'sample', inputs: { amount: '715' }, minimal: true }])
	})
})

describe('the grid of the difference', () => {
	const money = (value: string, unit?: Record<string, number>): ExpressionNode => ({ literal: { type: 'money', currency: 'TWD', value, ...(unit ? { unit } : {}) } })
	const priced: ExpressionDefinition = {
		nouns: {
			price: { type: { type: 'money', currency: 'TWD', scale: 2, min: '0', max: '5000' } },
			rate: { type: { type: 'decimal', scale: 3, min: '0', max: '1' } },
			perKg: { type: { type: 'money', currency: 'TWD', scale: 1, min: '0', max: '900', unit: { kg: -1 } } },
			count: { type: integer({ min: '0', max: '50' }) },
		},
		predicates: {
			cheap: { predicate: is('lte', noun('price'), money('99.5')) },
			low: { predicate: is('lt', noun('rate'), { literal: { type: 'decimal', value: '0.25' } }) },
			bulk: { predicate: is('gt', noun('perKg'), money('30', { kg: -1 })) },
			mixed: { predicate: is('gte', noun('count'), { literal: { type: 'decimal', value: '2.5' } }) },
		},
	}

	it('steps by the finer scale of the two sides, in the currency and unit of the comparison', () => {
		for (const options of [{}, { samples: 0 }]) {
			const points = find(priced, [
				{ path: ['predicates', 'cheap', 'predicate'], step: 1 },
				{ path: ['predicates', 'cheap', 'predicate'], step: -1 },
				{ path: ['predicates', 'low', 'predicate'], step: -1 },
				{ path: ['predicates', 'bulk', 'predicate'], step: 1 },
				{ path: ['predicates', 'bulk', 'predicate'], step: 0 },
			], options)
			expect(points.map(point => inputsOf(point)))
				.toEqual([{ price: '99.51' }, { price: '99.49' }, { rate: '0.249' }, { perKg: '30.1' }, { perKg: '30' }])
		}
	})

	it('proves that an integer cannot be one decimal step away from a literal off its grid', () => {
		// count 是整數、門檻 2.5：差只會是 …、−0.5、0.5、…，碰不到 0 和 ±0.1。
		expect(getExpressionComparisons(valid(priced))!.find(site => site.path[1] === 'mixed')!.scale)
			.toBe(1)
		expect(find(priced, [{ path: ['predicates', 'mixed', 'predicate'], step: 0 }, { path: ['predicates', 'mixed', 'predicate'], step: 1 }])
			.map(line))
			.toEqual(['unreachable linear', 'unreachable linear'])
	})
})

describe('comparisons inside a sum', () => {
	const cart: ExpressionDefinition = {
		nouns: {
			items: { type: { type: 'list', maxItems: 3, fields: { price: integer({ min: '0', max: '500' }), quantity: integer({ min: '1', max: '9' }) } } },
		},
		formulas: {
			bulky: { type: integer(), expression: { op: 'sum', list: 'items', of: when(is('gte', field('price'), int('100')), int('1'), int('0')), where: is('gt', field('quantity'), int('2')) } },
		},
	}
	const inOf: SourcePath = ['formulas', 'bulky', 'expression', 'of', 'condition']

	it('finds a list with an item on the switch point, among the items that pass the filter', () => {
		for (const options of [{}, { samples: 0 }]) {
			const [found] = find(cart, [{ path: inOf, step: -1 }], options)
			expect(found!.status)
				.toBe('found')
			const inputs = inputsOf<{ items: { price: string, quantity: string }[] }>(found)
			expect(inputs.items.some(item => item.price === '99' && Number(item.quantity) > 2))
				.toBe(true)
		}
		expect(find(cart, [{ path: inOf, step: -1 }]))
			.toEqual([{ status: 'found', found: 'sample', inputs: { items: [{ price: '99', quantity: '3' }] }, minimal: true }])
	})

	it('finds a switch point of the filter itself on any item', () => {
		const [found] = find(cart, [{ path: ['formulas', 'bulky', 'expression', 'where'], step: 0 }], { samples: 0 })
		expect(found)
			.toMatchObject({ status: 'found', found: 'proof' })
		expect(inputsOf<{ items: { quantity: string }[] }>(found).items.some(item => item.quantity === '2'))
			.toBe(true)
	})
})

describe('comparisons of other kinds beside the one asked for', () => {
	// 列舉的比較兩邊也是字串、布林的是 boolean；同一個定義裡有它們時，數值比較的切換點照樣找得到。
	const definition: ExpressionDefinition = {
		nouns: {
			amount: { type: integer({ min: '0', max: '5000' }) },
			method: { type: { type: 'enum', values: ['card', 'cash'] } },
			member: { type: { type: 'boolean' } },
		},
		predicates: {
			free: {
				predicate: { op: 'all', args: [
					is('eq', noun('method'), { literal: { type: 'enum', value: 'card' } }),
					is('eq', noun('member'), { literal: { type: 'boolean', value: true } }),
					is('gte', noun('amount'), int('1000')),
				] },
			},
		},
	}
	const at: SourcePath = ['predicates', 'free', 'predicate', 'args', 2]

	it('finds the step of the numeric comparison by sampling and by proof', () => {
		for (const options of [{}, { samples: 0 }]) {
			const points = find(definition, [{ path: at, step: -1 }, { path: at, step: 0 }], options)
			expect(points.map(point => point.status))
				.toEqual(['found', 'found'])
			expect(points.map(point => inputsOf<{ amount: string, method: string, member: boolean }>(point)))
				.toEqual([{ amount: '999', method: 'card', member: true }, { amount: '1000', method: 'card', member: true }])
		}
	})
})

describe('a candidate the evaluator cannot run', () => {
	it('does not count an input over the evaluation limits', () => {
		// 差是 1 的輸入只有 x = 100，位數超過求值的上限：證明層找得到，求值跑不出來，不算找到。
		const definition: ExpressionDefinition = {
			nouns: { x: { type: integer() } },
			formulas: { big: { type: integer(), expression: when(is('gt', noun('x'), int('99')), int('1'), int('0')) } },
		}
		const at: SourcePath = ['formulas', 'big', 'expression', 'condition']
		const result = findExpressionBoundaryInputs(valid(definition, { maxDigits: 2 }), [{ path: at, step: 1 }, { path: at, step: 0 }])
		expect(result)
			.toEqual({ success: true, points: [
				{ status: 'unknown', reason: 'unconfirmed', diagnostics: [{ code: 'PROOF_LIMIT', severity: 'incomplete', path: at, message: 'A candidate input for the boundary could not be confirmed by evaluation' }] },
				expect.objectContaining({ status: 'found', inputs: { x: '99' } }),
			] })
	})
})

describe('requests that cannot be answered', () => {
	it('rejects a definition that was not validated', () => {
		expect(findExpressionBoundaryInputs({} as never, []))
			.toEqual({ success: false, diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED', severity: 'error', path: [], message: 'Finding boundary inputs requires a validated definition' }] })
	})

	it('rejects invalid settings', () => {
		const handle = valid(shop)
		expect(() => findExpressionBoundaryInputs(handle, [{ path: feeAt, step: 0 }], { samples: -1 }))
			.toThrow(new RangeError('Invalid expression sampling option: samples.'))
		expect(() => findExpressionBoundaryInputs(handle, [{ path: feeAt, step: 0 }], { shrinkSteps: -1 }))
			.toThrow(new RangeError('Invalid expression sampling option: shrinkSteps.'))
		expect(() => findExpressionBoundaryInputs(handle, [], { limits: { maxNodes: -1 } }))
			.toThrow(new RangeError('Invalid expression proof limit: maxNodes.'))
	})

	it('answers nothing for no points', () => {
		expect(findExpressionBoundaryInputs(valid(shop), []))
			.toEqual({ success: true, points: [] })
	})

	it('rejects a point that is not a step of -1, 0 or 1 on a numeric comparison of a formula or predicate', () => {
		const definition: ExpressionDefinition = {
			nouns: { x: { type: integer({ min: '0', max: '10' }) }, tier: { type: { type: 'enum', values: ['a', 'b'] } } },
			formulas: { twice: { type: integer(), expression: times(noun('x'), int('2')) } },
			predicates: {
				positive: { predicate: is('gt', noun('x'), int('0')) },
				isA: { predicate: is('eq', noun('tier'), { literal: { type: 'enum', value: 'a' } }) },
				oneOf: { predicate: { op: 'in', args: [noun('x'), [int('1'), int('2')]] } },
			},
			properties: { p: { holds: is('gte', noun('x'), int('0')) } },
		}
		const handle = valid(definition)
		const rejected = (index: number) => ({ success: false, diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path: [], message: `Point ${index} is not a step of -1, 0 or 1 on a numeric comparison of a formula or predicate` }] })
		const good: ExpressionBoundaryPoint = { path: ['predicates', 'positive', 'predicate'], step: 0 }
		expect(findExpressionBoundaryInputs(handle, [good]))
			.toMatchObject({ success: true })
		for (const bad of [
			{ path: ['predicates', 'isA', 'predicate'], step: 0 },
			{ path: ['predicates', 'oneOf', 'predicate'], step: 0 },
			{ path: ['properties', 'p', 'holds'], step: 0 },
			{ path: ['formulas', 'twice', 'expression'], step: 0 },
			{ path: ['predicates', 'positive'], step: 0 },
			{ path: ['predicates', 'positive', 'predicate'], step: 2 },
			{ path: ['predicates', 'positive', 'predicate'], step: '0' },
			{ path: ['predicates', 'positive', 'predicate'] },
			{ step: 0 },
			null,
		]) {
			expect(findExpressionBoundaryInputs(handle, [good, bad as never]), JSON.stringify(bad))
				.toEqual(rejected(1))
		}
	})
})
