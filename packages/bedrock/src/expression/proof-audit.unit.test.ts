import type { ExpressionDefinition, ExpressionNode, ExpressionPredicate } from './index'
import type { Encoding } from './linear'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FALSE, lessOrEqual, negate, variableLinear } from '../core/linear-integer'
import { analyzeExpressionBranches, checkExpression, defineExpression, proveExpression } from './index'
import { encodeExpression } from './linear'
import { AUDIT_FAILED } from './proof-audit'
import { analyzeRanges } from './ranges'

// 證明的核對：故意把線性編碼或區間分析改錯，證出來的主張不能當成證明。這裡的定義本身都沒有錯，沒有改壞時證得出來。

const spoiled = vi.hoisted((): { encoding?: (encoding: Encoding) => Encoding, truths?: boolean } => ({}))
vi.mock('./linear', async (importOriginal) => {
	const original = await importOriginal<typeof import('./linear')>()
	return { ...original, encodeExpression: vi.fn((...args: Parameters<typeof encodeExpression>) => {
		const encoding = original.encodeExpression(...args)
		return spoiled.encoding ? spoiled.encoding(encoding) : encoding
	}) }
})

const noun = (name: string): ExpressionNode => ({ noun: name })
const integer = (value: number): ExpressionNode => ({ literal: { type: 'integer', value: String(value) } })
const compared = (op: 'eq' | 'lt' | 'gte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const amount = (min: number, max: number) => ({ type: { type: 'integer', min: String(min), max: String(max) } as const })

const DEFINITION: ExpressionDefinition = {
	nouns: { x: amount(0, 9), y: amount(0, 9), names: { type: { type: 'list', maxItems: 2, identity: 'id', fields: { id: { type: 'text' }, n: { type: 'integer', min: '0', max: '9', optional: true }, up: { type: 'ref', list: 'names', optional: true }, tags: { type: 'set', values: ['a', 'b'] } } } }, serial: { type: { type: 'list', maxItems: 3, identity: 'n', fields: { n: { type: 'integer', max: '9' } } } } },
	formulas: {
		larger: { type: { type: 'integer' }, expression: { op: 'max', args: [noun('x'), noun('y')] } },
		halved: { type: { type: 'integer', optional: true }, expression: { op: 'if', condition: compared('lt', { op: 'add', args: [noun('x'), noun('y')] }, noun('x')), then: noun('x'), else: noun('y') } },
	},
	predicates: {
		// 線性編碼證得出來；區間分析看不出來。
		sure: { predicate: compared('gte', { formula: 'larger' }, noun('x')) },
		// x 是 0 時不成立。
		open: { predicate: compared('gte', { formula: 'larger' }, integer(1)) },
		named: { predicate: { op: 'forall', list: 'names', holds: { op: 'any', args: [compared('eq', { field: 'id' }, { literal: { type: 'text', value: 'me' } }), { op: 'not', args: [compared('eq', { field: 'id' }, { literal: { type: 'text', value: 'me' } })] }, compared('eq', { field: 'n' }, { field: 'up', follow: ['n'] }), { op: 'contains', args: [{ field: 'tags' }, { literal: { type: 'enum', value: 'a' } }] }] } } },
		numbered: { predicate: { op: 'forall', list: 'serial', holds: { op: 'any', args: [compared('lt', { field: 'n' }, noun('x')), compared('gte', { field: 'n' }, noun('x'))] } } },
	},
}

function define() {
	const result = defineExpression(DEFINITION)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

describe('the audit of a proof', () => {
	afterEach(() => {
		delete spoiled.encoding
		vi.mocked(encodeExpression)
			.mockClear()
	})

	it('confirms the proofs of a sound encoding', () => {
		for (const predicate of ['sure', 'named', 'numbered']) {
			expect(proveExpression(define(), predicate), predicate)
				.toEqual({ status: 'proved', method: 'linear' })
		}
		expect(encodeExpression)
			.toHaveBeenCalled()
	})

	it('does not accept a proof from constraints without any solution', () => {
		spoiled.encoding = encoding => ({ ...encoding, constraints: [...encoding.constraints, FALSE] })
		for (const kind of ['always', 'never'] as const) {
			expect(proveExpression(define(), { kind, predicate: 'open' }))
				.toMatchObject({ status: 'incomplete', reason: 'unconfirmed', method: 'linear', diagnostics: [{ code: 'PROOF_LIMIT', message: AUDIT_FAILED }] })
		}
		// 先證明、證不出再抽樣：抽樣照樣找到反例。
		expect(checkExpression(define(), 'open'))
			.toMatchObject({ status: 'counterexample', found: 'sample' })
		// 走不走得到分支也不能照它說走不到。
		expect(analyzeExpressionBranches(define(), { samples: 1 }))
			.toMatchObject({ success: true, branches: [{ branch: 'then', status: 'unknown', reason: 'unconfirmed' }, { branch: 'else', status: 'reached' }] })
	})

	it('does not accept a proof from constraints that leave out only some inputs', () => {
		// 第一個變數是名詞 x：限制只剩 x 大於 0 的輸入，還是有解，但反例都不見了。
		spoiled.encoding = encoding => ({ ...encoding, constraints: [...encoding.constraints, negate(lessOrEqual(variableLinear(0), { terms: new Map(), constant: 0n }))] })
		expect(proveExpression(define(), 'open'))
			.toMatchObject({ status: 'incomplete', reason: 'unconfirmed' })
		// 主張本身是對的也一樣：編碼排除了合法的輸入，就不能信它的證明。
		expect(proveExpression(define(), 'sure'))
			.toMatchObject({ status: 'incomplete', reason: 'unconfirmed' })
	})

	it('does not accept a proof that an evaluated input refutes, although the constraints allow it', () => {
		spoiled.encoding = encoding => ({ ...encoding, predicates: new Map([...encoding.predicates].map(([name, value]) => [name, { ...value, ok: FALSE }])) })
		expect(proveExpression(define(), 'open'))
			.toMatchObject({ status: 'incomplete', reason: 'unconfirmed', diagnostics: [{ message: AUDIT_FAILED }] })
	})

	it('audits interval proofs by evaluation', async () => {
		const ranges = await import('./ranges')
		const spy = vi.spyOn(ranges, 'rangesOf')
		try {
			spy.mockImplementation((compiled, mode) => {
				const analysis = analyzeRanges(compiled, mode)
				return { ...analysis, predicates: new Map([...analysis.predicates].map(([name, value]) => [name, { ...value, range: { kind: 'boolean', mayBeTrue: true, mayBeFalse: false } }])) }
			})
			expect(proveExpression(define(), 'open'))
				.toMatchObject({ status: 'incomplete', reason: 'unconfirmed', method: 'interval', diagnostics: [{ message: AUDIT_FAILED }] })
		}
		finally {
			spy.mockRestore()
		}
	})
})
