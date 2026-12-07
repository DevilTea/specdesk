import type { ExpressionNode } from './types'
import { describe, expect, it } from 'vitest'
import { defineExpression, getExpressionDependencies } from './definition'
import { evaluateExpression } from './evaluation'

function valid(definition: unknown) {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

const one: ExpressionNode = { literal: { type: 'integer', value: '1' } }
function chain(length: number, step: (previous: ExpressionNode) => ExpressionNode) {
	return {
		nouns: { start: { type: { type: 'integer' } } },
		formulas: Object.fromEntries(Array.from({ length }, (_, index) => [`f${index}`, { type: { type: 'integer' }, expression: step(index === 0 ? { noun: 'start' } : { formula: `f${index - 1}` }) }])) as Record<string, { type: { type: 'integer' }, expression: ExpressionNode }>,
	}
}

describe('long reference chains (review: no RangeError)', () => {
	it('checks and evaluates a chain of 1000 formulas that each add 1 to the previous one', () => {
		// 修正前：每個公式從深度 1 重新遞迴到前一個公式，1000 層就丟出 Maximum call stack size exceeded。
		const handle = valid(chain(1000, previous => ({ op: 'add', args: [previous, one] })))
		expect(evaluateExpression(handle, { start: '0' }, { formulas: ['f999'], predicates: [] }))
			.toEqual({ success: true, formulas: { f999: { status: 'value', value: { type: 'integer', value: '1000' } } }, predicates: {} })
		expect(getExpressionDependencies(handle)!.formulas.f999!.transitiveFormulas)
			.toHaveLength(999)
	})

	it('checks and evaluates a chain of 2000 plain references, declared in reverse order', () => {
		const definition = chain(2000, previous => previous)
		const handle = valid({ ...definition, formulas: Object.fromEntries(Object.entries(definition.formulas)
			.reverse()) })
		expect(evaluateExpression(handle, { start: '7' }, { formulas: ['f1999'], predicates: [] }))
			.toMatchObject({ success: true, formulas: { f1999: { status: 'value', value: { value: '7' } } } })
	})

	it('reports a chain over the node limit as DEFINITION_LIMIT', () => {
		expect(defineExpression(chain(6000, previous => ({ op: 'add', args: [previous, one] }))))
			.toEqual({ valid: false, diagnostics: [{ code: 'DEFINITION_LIMIT', severity: 'incomplete', path: [], message: 'The definition exceeds its node or depth limit' }] })
	})

	it('reports every formula on a long cycle once, and not the formulas that only depend on it', () => {
		const looped = chain(1500, previous => previous)
		looped.formulas.f0 = { type: { type: 'integer' }, expression: { formula: 'f1499' } }
		const result = defineExpression({ ...looped, formulas: { ...looped.formulas, tail: { type: { type: 'integer' }, expression: { formula: 'f3' } } } })
		expect(result.valid)
			.toBe(false)
		const diagnostics = result.valid ? [] : result.diagnostics
		expect(diagnostics.every(d => d.code === 'REFERENCE_CYCLE'))
			.toBe(true)
		expect(diagnostics)
			.toHaveLength(1500)
		expect(diagnostics.some(d => d.path[1] === 'tail'))
			.toBe(false)
	})
})

describe('number size limit (review: work must bound the size of values)', () => {
	const squaring = {
		nouns: { x: { type: { type: 'integer' } } },
		formulas: Object.fromEntries(Array.from({ length: 24 }, (_, index) => {
			const previous: ExpressionNode = index === 0 ? { noun: 'x' } : { formula: `f${index - 1}` }
			return [`f${index}`, { type: { type: 'integer' }, expression: { op: 'mul', args: [previous, previous] } }]
		})),
	}

	it('stops repeated squaring with EVALUATION_LIMIT instead of building huge numbers', () => {
		// 修正前：f23 = 10^(2^24) 有 1677 萬位，要算好幾秒，再多幾層就要幾分鐘或用完記憶體。
		const result = evaluateExpression(valid(squaring), { x: '10' }, { formulas: ['f8', 'f23'], predicates: [] })
		// f8 = 10^512 有 513 位，還在 1000 位的上限內；f9 = 10^1024 有 1025 位，相乘時超過。
		expect(result)
			.toMatchObject({ success: true, formulas: { f8: { status: 'value' }, f23: { status: 'failed', diagnostic: { code: 'EVALUATION_LIMIT', severity: 'incomplete', path: ['formulas', 'f9', 'expression'] } } } })
		const small = defineExpression(squaring, { limits: { maxDigits: 3 } })
		expect(small.valid && evaluateExpression(small.data, { x: '10' }, { formulas: ['f0', 'f1'], predicates: [] }))
			.toMatchObject({ success: true, formulas: { f0: { status: 'value', value: { value: '100' } }, f1: { status: 'failed', diagnostic: { code: 'EVALUATION_LIMIT' } } } })
	})

	it('charges work by the number of digits, and bounds inputs and literals', () => {
		const definition = { nouns: { x: { type: { type: 'integer' } } }, formulas: { y: { type: { type: 'integer' }, expression: { op: 'add', args: [{ noun: 'x' }, { noun: 'x' }] } } } }
		const cheap = defineExpression(definition, { limits: { maxWork: 5 } })
		expect(cheap.valid && evaluateExpression(cheap.data, { x: '1' }))
			.toMatchObject({ success: true, formulas: { y: { status: 'value', value: { value: '2' } } } })
		// 同樣的節點數，320 位數的加法要多扣 11 個 work 單位。
		expect(cheap.valid && evaluateExpression(cheap.data, { x: '9'.repeat(320) }))
			.toMatchObject({ success: true, formulas: { y: { status: 'failed', diagnostic: { code: 'EVALUATION_LIMIT' } } } })
		expect(evaluateExpression(valid(definition), { x: '1'.repeat(1001) }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'EVALUATION_LIMIT', severity: 'incomplete', path: ['x'] }] })
		expect(defineExpression({ nouns: {}, formulas: { f: { type: { type: 'integer' }, expression: { literal: { type: 'integer', value: '1'.repeat(1001) } } } } }))
			.toMatchObject({ valid: false, diagnostics: [{ code: 'DEFINITION_LIMIT' }] })
	})
})
