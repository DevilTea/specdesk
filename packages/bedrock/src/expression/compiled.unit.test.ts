// 編譯過的求值器（compiled.ts）的介面和三值的規則，逐條手寫；大量的對照在 compiled-comparison.unit.test.ts。預期值來自 docs/packages 的說明、docs/rfc/domains/17-state-model.md §1.5 和手算。
import type { ExpressionDefinition } from './index'
import { describe, expect, it } from 'vitest'
import { compileExpressionEvaluation, compileExpressionProperty, compileUncertainExpressionEvaluation, compileUncertainExpressionFollowUp, compileUncertainExpressionProperty, defineExpression, evaluateExpression, evaluateExpressionProperty, UNKNOWN_VALUE } from './index'
import { compileEvaluationWith } from './recorded'
import { addUnits, divideUnits, factorOf, fixedText, multiplyUnits, plainText, scaleUnits, subtractUnits, unitsOf } from './scaled'
import { workProbe } from './work-probe'

type Written = any
const op = (name: string, ...args: Written[]): Written => ({ op: name, args })
const noun = (name: string): Written => ({ noun: name })
const integer = (value: number | string): Written => ({ literal: { type: 'integer', value: String(value) } })
const YES = { literal: { type: 'boolean', value: true } }
const isTrue = (value: Written): Written => op('eq', value, YES)

function handleOf(definition: Written, options?: Written): Written {
	const result = defineExpression(definition as ExpressionDefinition, options)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

const int = (value: string): Written => ({ status: 'value', value: { type: 'integer', value } })
const NOUNS = {
	a: { type: { type: 'integer', min: '0', max: '9' } },
	b: { type: { type: 'integer', min: '0', max: '9', optional: true } },
	p: { type: { type: 'boolean' } },
	q: { type: { type: 'boolean', optional: true } },
	rows: { type: { type: 'list', maxItems: 4, fields: { n: { type: 'integer', min: '0', max: '9' }, m: { type: 'integer', min: '0', max: '9', optional: true } } } },
}
const RESULT = { type: 'integer', min: '-100', max: '100' }
const YES_PREDICATE = op('gte', noun('a'), integer(0))
const HALF = { op: 'div', args: [integer(4), noun('a')], scale: 0, rounding: 'down' }

describe('compileExpressionEvaluation', () => {
	const handle = handleOf({
		nouns: NOUNS,
		formulas: { total: { type: RESULT, expression: op('add', noun('a'), op('coalesce', noun('b'), integer(1))) }, half: { type: RESULT, expression: HALF } },
		predicates: { big: { predicate: op('gt', { formula: 'total' }, integer(5)) } },
	})

	it('evaluates one compiled function for many inputs', () => {
		const run = compileExpressionEvaluation(handle, { formulas: ['total'], predicates: ['big'] })
		expect(run({ a: '3', b: '4' }))
			.toEqual({ success: true, formulas: { total: int('7') }, predicates: { big: { status: 'value', value: true } } })
		expect(run({ a: '3', b: null }))
			.toEqual({ success: true, formulas: { total: int('4') }, predicates: { big: { status: 'value', value: false } } })
	})

	it('evaluates everything when no names are given', () => {
		const inputs = { a: '0', b: '4' }
		expect(compileExpressionEvaluation(handle)(inputs))
			.toEqual(evaluateExpression(handle, inputs))
		expect(compileExpressionEvaluation(handle)(inputs))
			.toMatchObject({ formulas: { half: { status: 'failed', diagnostic: { code: 'DIVISION_BY_ZERO', path: ['formulas', 'half', 'expression'] } } } })
	})

	it('shares frozen diagnostics between results', () => {
		const run = compileExpressionEvaluation(handle, { formulas: ['half'], predicates: [] })
		const [first, second] = [run({ a: '0' }), run({ a: '0' })] as Written[]
		expect(Object.isFrozen(first.formulas.half.diagnostic))
			.toBe(true)
		expect(second.formulas.half.diagnostic)
			.toEqual(first.formulas.half.diagnostic)
		// 裡面的也是：改了上一次的，下一次就會跟著錯。
		const missing = (compileExpressionEvaluation(handleOf({ nouns: NOUNS, predicates: { ask: { predicate: op('gt', noun('b'), integer(0)) } } }))({ b: null }) as Written).predicates.ask.diagnostic
		expect(missing)
			.toMatchObject({ code: 'VALUE_ABSENT', absent: { noun: 'b' } })
		expect([missing, missing.path, missing.absent].every(Object.isFrozen))
			.toBe(true)
	})

	it('keeps no input value unless it is asked to remember them', () => {
		const text = handleOf({ nouns: { code: { type: { type: 'text', pattern: 'A[0-9]+' } }, at: { type: { type: 'instant' } }, n: { type: { type: 'integer' } } }, formulas: { small: { type: { type: 'integer', max: '5' }, expression: noun('n') } }, predicates: { ask: { predicate: op('all', { op: 'matches', args: [noun('code')], pattern: 'A1+' }, op('gt', noun('at'), { literal: { type: 'instant', value: '2026-01-01T00:00:00Z' } })) } } })
		const inputs = { code: 'A11', at: '2026-01-02T00:00:00Z', n: '7' }
		const remembered = (request: Written): number => {
			const run = compileExpressionEvaluation(text, request)
			const count = counted('remembered', () => {
				expect(run(inputs))
					.toEqual(evaluateExpression(text, inputs))
			})
			expect(counted('remembered', () => run(inputs)), 'the second time everything is known')
				.toBe(request.remember ? 0 : count)
			return count
		}
		expect(remembered({}))
			.toBe(0)
		expect(remembered({ remember: true }))
			.toBeGreaterThan(0)
	})

	it.each([
		['a missing noun', { b: '1' }],
		['a value outside its type', { a: '10', b: '1' }],
		['a number that is not written as text', { a: 1, b: '1' }],
		['a noun nobody declared', { a: '1', b: '1', other: '1' }],
		['no object', null],
	])('reports %s like the interpreter', (_, inputs) => {
		const result = compileExpressionEvaluation(handle)(inputs)
		expect(result)
			.toEqual(evaluateExpression(handle, inputs))
		expect(result.success)
			.toBe(false)
		expect(compileUncertainExpressionEvaluation(handle)(inputs))
			.toEqual(result)
	})

	it.each([
		['a formula', { formulas: ['none'] }],
		['a predicate', { predicates: ['none'] }],
		['a sourceOnly noun', { sourceOnly: ['none'] }],
	])('reports %s that does not exist on every evaluation', (_, request) => {
		const run = compileExpressionEvaluation(handle, request)
		expect(run({ a: '1', b: '1' }))
			.toEqual(evaluateExpression(handle, { a: '1', b: '1' }, request))
		expect(run({ a: '1', b: '1' }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID' }] })
	})

	it('refuses a handle that defineExpression did not make', () => {
		expect(compileExpressionEvaluation({} as Written)({}))
			.toEqual(evaluateExpression({} as Written, {}))
		expect(compileExpressionProperty({} as Written, 'x')({}))
			.toEqual(evaluateExpressionProperty({} as Written, 'x', {}))
	})

	it.each(['comparisons', 'branches', 'reads'])('refuses to record %s', (key) => {
		expect(() => compileExpressionEvaluation(handle, { [key]: true }))
			.toThrow(new TypeError(`A compiled evaluation does not record ${key}; use evaluateExpression`))
	})

	it('keeps the request it was compiled with', () => {
		const formulas = ['total']
		const run = compileExpressionEvaluation(handle, { formulas, predicates: [] })
		formulas.push('half')
		expect(run({ a: '1', b: '1' }))
			.toEqual({ success: true, formulas: { total: int('2') }, predicates: {} })
	})

	it('is exact beyond the safe integers', () => {
		const wide = { type: 'integer', min: '-99999999999999999999999999', max: '99999999999999999999999999' }
		const big = handleOf({
			nouns: { x: { type: wide }, y: { type: wide } },
			formulas: { product: { type: { type: 'integer', min: `-${'9'.repeat(60)}`, max: '9'.repeat(60) }, expression: op('mul', noun('x'), noun('y')) }, sum: { type: wide, expression: op('add', noun('x'), noun('y')) } },
		})
		const run = compileExpressionEvaluation(big)
		expect(run({ x: '9007199254740991', y: '3' }))
			.toMatchObject({ formulas: { product: int('27021597764222973'), sum: int('9007199254740994') } })
		expect(run({ x: '12345678901234567890', y: '-98765432109876543210' }))
			.toMatchObject({ formulas: { product: int('-1219326311370217952237463801111263526900'), sum: int('-86419753208641975320') } })
	})

	it('orders text by code points, not by UTF-16 units', () => {
		// 「～」是 U+FF5E，「😀」是 U+1F600；照 UTF-16 的單位比會反過來。
		const words = handleOf({
			nouns: { words: { type: { type: 'list', maxItems: 3, fields: { word: { type: 'text' } } } } },
			formulas: { first: { type: { type: 'text', optional: true }, expression: { op: 'collect', list: 'words', first: true, orderBy: [{ by: { field: 'word' } }], of: { field: 'word' } } } },
		})
		expect(compileExpressionEvaluation(words)({ words: [{ word: '😀' }, { word: '～' }] }))
			.toEqual({ success: true, formulas: { first: { status: 'value', value: { type: 'text', value: '～' } } }, predicates: {} })
	})

	it('stops at the same limits', () => {
		const definition = { nouns: NOUNS, formulas: { total: { type: RESULT, expression: { op: 'sum', list: 'rows', of: { field: 'n' } } } } }
		const rows = Array.from({ length: 4 }, () => ({ n: '1' }))
		for (const limits of [{ maxWork: 4 }, { maxDigits: 3 }]) {
			const limited = handleOf(definition, { limits })
			expect(compileExpressionEvaluation(limited)({ rows }))
				.toEqual(evaluateExpression(limited, { rows }))
		}
		expect(compileExpressionEvaluation(handleOf(definition, { limits: { maxWork: 4 } }))({ rows }))
			.toMatchObject({ formulas: { total: { status: 'failed', diagnostic: { code: 'EVALUATION_LIMIT' } } } })
	})
})

/** 執行時數到幾次（或多少位）{@link workProbe} 的 `what`。 */
function counted(what: 'node' | 'power' | 'remembered', run: () => void): number {
	let total = 0
	workProbe.current = { counted: (kind, amount) => void (total += kind === what ? amount : 0) }
	try {
		run()
	}
	finally {
		workProbe.current = undefined
	}
	return total
}

describe('large numbers', () => {
	it('charges work by the number of digits', () => {
		// 320 位的加法多扣 11 個 work（limits.unit.test.ts）：少算的話，剛好不夠的時候會求出值。
		const definition = { nouns: { a: { type: { type: 'integer' } } }, formulas: { y: { type: { type: 'integer' }, expression: op('add', noun('a'), noun('a')) } } }
		const inputs = { a: '9'.repeat(320) }
		const statuses = Array.from({ length: 20 }, (_, index) => {
			const handle = handleOf(definition, { limits: { maxWork: index + 1 } })
			const result = compileExpressionEvaluation(handle)(inputs) as Written
			expect(result, String(index + 1))
				.toEqual(evaluateExpression(handle, inputs))
			return result.formulas?.y.status
		})
		expect(new Set(statuses))
			.toEqual(new Set(['failed', 'value']))
	})

	it('finds an identity that does not fit in a safe integer', () => {
		// 超過 8 筆時用索引找。
		const list = (extra: Written): Written => ({ type: { type: 'list', identity: 'id', fields: { id: { type: 'integer' }, ...extra } } })
		const handle = handleOf({
			nouns: { l: list({ next: { type: 'ref', list: 'l' } }) },
			predicates: { ask: { predicate: { op: 'forall', list: 'l', holds: op('gt', { field: 'next', follow: ['id'] }, { field: 'id' }) } } },
		})
		const id = (index: number): string => String(2n ** 64n * BigInt(index + 1))
		const inputs = (next: (index: number) => number): Written => ({ l: Array.from({ length: 12 }, (_, index) => ({ id: id(index), next: id(next(index)) })) })
		for (const [given, want, fallbacks] of [[inputs(index => index), false, []], [inputs(index => index + 1), undefined, ['inputs']]] as const) {
			// 找不到時會退回原本的求值器，結果還是對的：要看有沒有退回。
			const reasons: string[] = []
			const result = compileEvaluationWith(handle, {}, reason => reasons.push(reason))(given) as Written
			expect(reasons)
				.toEqual(fallbacks)
			expect(result)
				.toEqual(evaluateExpression(handle, given))
			expect(result.predicates?.ask.value)
				.toBe(want)
		}
	})
})

describe('the cost of compiling', () => {
	const product = (count: number): Written => count === 1 ? noun('d') : op('mul', product(count >> 1), product(count - (count >> 1)))
	const definition = (leaves: number, options: number): Written => ({ nouns: { d: { type: { type: 'decimal', scale: 18 } } }, predicates: { ask: { predicate: op('in', product(leaves), Array.from({ length: options }, (_, index) => integer(index))) } } })

	it('does not compile a value with more fraction digits than a value can have', () => {
		// 位數一直相加的乘法：每個選項都要換成同樣的位數。56 個 18 位是 1,008 位，超過 1,000。
		const reasons: string[] = []
		const large = handleOf(definition(56, 50))
		let run: Written
		expect(counted('power', () => run = compileEvaluationWith(large, {}, reason => reasons.push(reason))))
			.toBe(0)
		expect(run({ d: '0' }))
			.toEqual(evaluateExpression(large, { d: '0' }))
		expect(reasons)
			.toEqual(['unsupported'])
	})

	it('computes one power of ten for all the values that need it', () => {
		const digits = (options: number): number => counted('power', () => compileExpressionEvaluation(handleOf(definition(50, options))))
		expect(digits(10))
			.toBe(900)
		expect(digits(200))
			.toBe(900)
	})

	it('does not compile more parts than a definition can have, also when a record is written out as one part per field', () => {
		const fields = (count: number): Written => Object.fromEntries(Array.from({ length: count }, (_, index) => [`f${index}`, { type: 'integer' }]))
		const chosen = (count: number): Written => handleOf({
			nouns: { rows: { type: { type: 'list', fields: { box: { type: 'record', fields: fields(count) }, n: { type: 'integer' } } } }, other: { type: { type: 'record', fields: fields(count) } } },
			formulas: { first: { type: { type: 'record', fields: fields(count) }, expression: { op: 'coalesce', args: [{ op: 'collect', list: 'rows', first: true, where: op('gt', { field: 'n' }, integer(1)), orderBy: [{ by: { field: 'n' } }], of: { field: 'box' } }, { noun: 'other' }] } } },
		})
		const other = (count: number): Written => Object.fromEntries(Array.from({ length: count }, (_, index) => [`f${index}`, String(index)]))
		for (const [count, reasons] of [[10, []], [60, ['unsupported']]] as const) {
			const handle = chosen(count)
			const got: string[] = []
			let run: Written
			const nodes = counted('node', () => run = compileEvaluationWith(handle, {}, reason => got.push(reason)))
			const inputs = { rows: [{ box: other(count), n: '2' }], other: other(count) }
			expect(nodes)
				.toBeLessThanOrEqual(10_001)
			expect(run(inputs))
				.toEqual(evaluateExpression(handle, inputs))
			expect(got)
				.toEqual(reasons)
			// 有不知道的值時沒有別的求值器可以用。
			expect(compileUncertainExpressionEvaluation(handle)({ ...inputs, rows: [{ box: other(count), n: UNKNOWN_VALUE }] }))
				.toEqual({ success: true, formulas: { first: { status: 'unknown' } }, predicates: {} })
		}
	})

	it('compiles twice as many parts for twice as many branches', () => {
		const nested = (depth: number): number => {
			const branches = (left: number): Written => left === 0 ? noun('a') : { op: 'if', condition: op('gt', noun('a'), integer(left)), then: noun('a'), else: branches(left - 1) }
			const handle = handleOf({ nouns: NOUNS, properties: { step: { followUp: { a: branches(depth) }, holds: YES_PREDICATE } } })
			return counted('node', () => compileUncertainExpressionProperty(handle, 'step'))
		}
		expect(nested(40) / nested(20))
			.toBeLessThan(2.1)
	})
})

describe('compileExpressionProperty', () => {
	const property = (followUp: Written, holds: Written, when?: Written): Written => ({ nouns: NOUNS, properties: { step: { followUp, holds, ...(when ? { assume: when } : {}) } } })
	it('gives the same outcome and second inputs', () => {
		const handle = handleOf(property({ a: op('add', noun('a'), integer(1)) }, op('gt', { noun: 'a', run: 'followUp' }, noun('a')), op('neq', noun('a'), integer(3))))
		const run = compileExpressionProperty(handle, 'step')
		expect(run({ a: '4' }))
			.toEqual({ success: true, outcome: 'holds', followUp: { a: '5' } })
		expect(run({ a: '3' }))
			.toEqual({ success: true, outcome: 'unmet' })
		expect(run({ a: '9' }))
			.toMatchObject({ success: true, outcome: 'discarded', diagnostic: { code: 'INPUT_OUT_OF_RANGE' } })
		for (const a of ['4', '3', '9']) {
			expect(run({ a }))
				.toEqual(evaluateExpressionProperty(handle, 'step', { a }))
		}
	})

	it('chooses which failure to report by its own place, also when a record is written out', () => {
		// 整筆的檢查另外再算一次 `city`，放在別的位置：報的要是同一個。
		const record = { type: 'record', fields: { city: { type: 'text' }, level: { type: 'text' } } }
		const handle = handleOf({ nouns: { some: { type: { type: 'set', of: { type: 'text' }, maxItems: 3, optional: true } }, maybe: { type: { type: 'text', optional: true } } }, formulas: { whole: { type: { ...record, optional: true }, expression: { record: { city: { op: 'if', condition: op('subset', noun('some'), noun('some')), then: { literal: { type: 'text', value: 'x' } }, else: noun('maybe') }, level: noun('maybe') } } } } })
		const inputs = { some: null, maybe: null }
		expect(compileExpressionEvaluation(handle)(inputs))
			.toEqual(evaluateExpression(handle, inputs))
	})

	it('stops at the work limit also when the second inputs are discarded', () => {
		// 公式的工作量（20 個 1）算進去之後就回傳了：兩筆的識別值都變成 1。
		const definition = {
			nouns: { l: { type: { type: 'list', identity: 'id', fields: { id: { type: 'integer' } } } } },
			formulas: { f: { type: { type: 'integer' }, expression: op('min', ...Array.from({ length: 20 }, () => integer(1))) } },
			properties: { step: { followUp: { l: { op: 'map', set: { id: { formula: 'f' } } } }, holds: op('eq', integer(1), integer(1)) } },
		}
		const inputs = { l: [{ id: '1' }, { id: '2' }] }
		const outcomes = [10, 21, 22, 23, 24, 25, 30, 1000].map((maxWork) => {
			const handle = handleOf(definition, { limits: { maxWork } })
			const result = compileExpressionProperty(handle, 'step')(inputs) as Written
			expect(result, String(maxWork))
				.toEqual(evaluateExpressionProperty(handle, 'step', inputs))
			return result.diagnostic.code
		})
		expect(new Set(outcomes))
			.toEqual(new Set(['EVALUATION_LIMIT', 'INPUT_INVALID']))
	})

	it('reads a formula and a predicate over the second inputs', () => {
		const handle = handleOf({
			nouns: NOUNS,
			formulas: { twice: { type: RESULT, expression: op('mul', noun('a'), integer(2)) } },
			predicates: { even: { predicate: op('eq', { formula: 'twice' }, integer(4)) } },
			properties: { step: { followUp: { a: op('add', noun('a'), integer(1)) }, holds: op('all', op('eq', { formula: 'twice', run: 'followUp' }, integer(4)), op('eq', { formula: 'twice' }, integer(2)), { predicate: 'even', run: 'followUp' }, op('not', { predicate: 'even' })) } },
		})
		expect(compileExpressionProperty(handle, 'step')({ a: '1' }))
			.toEqual({ success: true, outcome: 'holds', followUp: { a: '2' } })
	})

	it('reports a property that does not exist', () => {
		const handle = handleOf(property({ a: noun('a') }, YES_PREDICATE))
		expect(compileExpressionProperty(handle, 'none')({ a: '1' }))
			.toEqual(evaluateExpressionProperty(handle, 'none', { a: '1' }))
	})

	it('writes an unknown result where it is, and does not know what depends on it', () => {
		const handle = handleOf(property({ a: noun('b'), b: integer(2) }, op('gt', { noun: 'a', run: 'followUp' }, integer(1))))
		const run = compileUncertainExpressionProperty(handle, 'step')
		expect(run({ a: '1', b: '3' }))
			.toEqual({ success: true, outcome: 'holds', followUp: { a: '3', b: '2' } })
		// b 可以沒有值，a 不行：不知道第二組輸入合不合法。
		expect(run({ a: '1', b: UNKNOWN_VALUE }))
			.toMatchObject({ success: true, outcome: 'unknown' })
	})

	it('does not trust a computed unknown to fit its type, even when nothing reads it', () => {
		// a 加一可能超出 9：第二組輸入可能不合法，holds 沒有讀到它也不知道。照抄的不會。
		const holds = op('gte', { noun: 'b', run: 'followUp' }, integer(0))
		const run = (followUp: Written): unknown => compileUncertainExpressionProperty(handleOf(property({ a: followUp, b: integer(2) }, holds)), 'step')({ a: UNKNOWN_VALUE, b: '3' })
		expect(run(op('add', noun('a'), integer(1))))
			.toEqual({ success: true, outcome: 'unknown', followUp: { a: UNKNOWN_VALUE, b: '2' } })
		expect(run(noun('a')))
			.toEqual({ success: true, outcome: 'holds', followUp: { a: UNKNOWN_VALUE, b: '2' } })
	})

	it('keeps the rows that a change does not touch', () => {
		const handle = handleOf(property({ rows: { op: 'map', set: { m: noun('a') } } }, YES_PREDICATE))
		const result = compileUncertainExpressionProperty(handle, 'step')({ a: '2', rows: [{ n: UNKNOWN_VALUE, m: '1' }, { n: '5' }] }) as Written
		expect(result.followUp.rows[0].n)
			.toBe(UNKNOWN_VALUE)
		expect(result.followUp.rows)
			.toEqual([{ n: UNKNOWN_VALUE, m: '2' }, { n: '5', m: '2' }])
	})
})

describe('what each noun becomes', () => {
	const U = UNKNOWN_VALUE
	const next = (followUp: Written, inputs: Written, nouns: Written = {}): Written => {
		const result = compileUncertainExpressionFollowUp(handleOf({ nouns: { ...NOUNS, ...nouns }, properties: { step: { followUp, holds: isTrue(YES) } } }), 'step')(inputs) as Written
		return result.success
			? Object.fromEntries(Object.entries(result.nouns as Record<string, Written>)
					.map(([name, { status, value, diagnostic }]) => [name, status === 'outside' ? 'outside' : diagnostic ? [value, diagnostic.code] : value]))
			: result.diagnostics.map(({ code }: Written) => code)
	}
	const ITEMS = { items: { type: { type: 'list', identity: 'id', fields: { id: { type: 'text' }, n: { type: 'integer', min: '0', max: '9' }, m: { type: 'integer', optional: true } } } } }
	const items = [{ id: 'x', n: '1', m: '2' }, { id: 'y', n: '3' }]
	const changed = (set: Written): Written => ({ items: { op: 'map', set } })

	it('answers for each noun on its own', () => {
		expect(next({ a: op('add', noun('a'), integer(1)), b: noun('a'), p: YES }, { a: '9', b: '1', p: false }))
			.toEqual({ a: 'outside', b: '9', p: true })
		expect(next({ a: op('add', noun('b'), integer(1)), p: YES }, { a: '1', b: null, p: false }))
			.toEqual({ a: [U, 'VALUE_ABSENT'], p: true })
		expect(next({ a: op('add', noun('b'), integer(1)), p: YES }, { a: '1', b: U, p: false }))
			.toEqual({ a: U, p: true })
	})

	it('tells a value that must be there and is not from one that cannot be computed', () => {
		expect(next({ a: noun('b') }, { a: '1', b: null }))
			.toEqual({ a: 'outside' })
		expect(next({ b: noun('b') }, { b: null }))
			.toEqual({ b: null })
	})

	it('does not know only the cell of the row that cannot be computed', () => {
		expect(next(changed({ n: op('add', { field: 'm' }, integer(1)) }), { items }, ITEMS))
			.toEqual({ items: [[{ id: 'x', n: '3', m: '2' }, { id: 'y', n: U }], 'VALUE_ABSENT'] })
		expect(next(changed({ n: { field: 'm' } }), { items }, ITEMS))
			.toEqual({ items: 'outside' })
		// 另一筆確定放不進型別時，這一格不知道也一樣放不進。
		expect(next(changed({ n: op('add', { field: 'm' }, integer(8)) }), { items }, ITEMS))
			.toEqual({ items: 'outside' })
		expect(next(changed({ n: op('add', { field: 'm' }, integer(8)) }), { items: [{ id: 'y', n: '3' }, { id: 'x', n: '1', m: U }] }, ITEMS))
			.toEqual({ items: [[{ id: 'y', n: U }, { id: 'x', n: U, m: U }], 'VALUE_ABSENT'] })
	})

	it('edits a list, and does not know any of it when the rows are not known', () => {
		const remove = (value: Written): Written => ({ items: { edit: { remove: { where: op('gt', { field: 'm' }, value) }, add: [{ record: { id: { literal: { type: 'text', value: 'z' } }, n: integer(0) } }] } } })
		const both = [{ id: 'x', n: '1', m: '2' }, { id: 'y', n: '3', m: '0' }]
		expect(next(remove(integer(1)), { items: both }, ITEMS))
			.toEqual({ items: [{ id: 'y', n: '3', m: '0' }, { id: 'z', n: '0' }] })
		expect(next(remove(noun('a')), { items: both, a: U }, ITEMS))
			.toEqual({ items: U })
		expect(next(remove(integer(1)), { items }, ITEMS))
			.toEqual({ items: [U, 'VALUE_ABSENT'] })
		expect(next({ items: { edit: { add: [{ record: { id: { literal: { type: 'text', value: 'x' } }, n: integer(0) } }] } } }, { items }, ITEMS))
			.toEqual({ items: 'outside' })
	})

	it('puts records back together', () => {
		const box = { box: { type: { type: 'record', fields: { n: { type: 'integer', max: '9' }, m: { type: 'integer', optional: true } } } } }
		const written = (n: Written): Written => ({ box: { record: { n } }, a: integer(1) })
		expect(next(written(op('add', noun('a'), integer(1))), { box: { n: '1', m: '2' }, a: '3' }, box))
			.toEqual({ box: { n: '4' }, a: '1' })
		expect(next(written(op('add', noun('a'), integer(1))), { box: { n: '1', m: '2' }, a: U }, box))
			.toEqual({ box: { n: U }, a: '1' })
		expect(next(written(op('add', noun('a'), integer(1))), { box: { n: '1' }, a: '9' }, box))
			.toEqual({ box: 'outside', a: '1' })
	})

	it('does not look at the refs, and still refuses inputs that are not valid', () => {
		const nouns = { ...ITEMS, picks: { type: { type: 'list', fields: { of: { type: 'ref', list: 'items' } } } } }
		expect(next({ picks: { edit: { add: [{ record: { of: { literal: { type: 'text', value: 'new' } } } }] } } }, { items, picks: [{ of: 'x' }] }, nouns))
			.toEqual({ picks: [{ of: 'x' }, { of: 'new' }] })
		expect(next({ picks: { op: 'map', set: { of: { field: 'of' } } } }, { items, picks: [{ of: 'none' }] }, nouns))
			.toEqual(['INPUT_INVALID'])
		expect(next({ a: noun('b') }, { a: '1' }))
			.toEqual(['INPUT_MISSING'])
		expect(compileUncertainExpressionFollowUp(handleOf({ nouns: NOUNS, properties: { step: { followUp: { a: noun('b') }, holds: isTrue(YES) } } }), 'none')({ a: '1', b: '1' }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID' }] })
	})
})

describe('three values', () => {
	const U = UNKNOWN_VALUE
	const FAILS = op('gt', HALF, integer(0))
	const [P, Q] = [isTrue(noun('p')), isTrue(noun('q'))]
	function ask(predicate: Written, inputs: Written): unknown {
		const handle = handleOf({ nouns: NOUNS, predicates: { ask: { predicate } } })
		const result = compileUncertainExpressionEvaluation(handle)(inputs) as Written
		if (!result.success)
			throw new Error(JSON.stringify(result.diagnostics))
		const item = result.predicates.ask
		return item.status === 'value' ? item.value : item.status === 'failed' ? item.diagnostic.code : item.status
	}
	const each = (name: string, holds: Written): Written => ({ op: name, list: 'rows', holds })
	const small = op('lt', { field: 'n' }, integer(5))

	it.each<[string, Written, Written, unknown]>([
		['all: decided before the unknown', op('all', P, Q), { p: false, q: U }, false],
		['all: unknown first, although the rest is false', op('all', P, Q), { p: U, q: false }, 'unknown'],
		['all: needs the unknown', op('all', P, Q), { p: true, q: U }, 'unknown'],
		['any: decided before the unknown', op('any', P, Q), { p: true, q: U }, true],
		['any: unknown first, although the rest is true', op('any', P, Q), { p: U, q: true }, 'unknown'],
		['any: needs the unknown', op('any', P, Q), { p: false, q: U }, 'unknown'],
		['not', op('not', P), { p: U }, 'unknown'],
		['the same unknown on both sides', op('eq', noun('a'), noun('a')), { a: U }, 'unknown'],
		['a value every item of the type satisfies', op('gte', noun('a'), integer(0)), { a: U }, 'unknown'],
		['isPresent of an unknown', op('isPresent', noun('b')), { b: U }, 'unknown'],
		['isPresent of a known value', op('isPresent', noun('b')), { b: null }, false],
		['if: only the branch that is taken', op('eq', { op: 'if', condition: P, then: integer(1), else: noun('a') }, integer(1)), { p: true, a: U }, true],
		['if: the other branch', op('eq', { op: 'if', condition: P, then: integer(1), else: noun('a') }, integer(1)), { p: false, a: U }, 'unknown'],
		['if: unknown condition, equal branches', op('eq', { op: 'if', condition: P, then: integer(1), else: integer(1) }, integer(1)), { p: U }, 'unknown'],
		['coalesce: the first is known', op('eq', op('coalesce', noun('b'), noun('a')), integer(1)), { b: '1', a: U }, true],
		['coalesce: the first is unknown', op('eq', op('coalesce', noun('b'), integer(1)), integer(1)), { b: U }, 'unknown'],
		['in: found before the unknown', op('in', integer(1), [integer(1), noun('a')]), { a: U }, true],
		['in: unknown before the match', op('in', integer(1), [noun('a'), integer(1)]), { a: U }, 'unknown'],
		['an unknown before a failure', op('all', P, FAILS), { p: U, a: '0' }, 'unknown'],
		['a failure before an unknown', op('all', FAILS, P), { p: U, a: '0' }, 'DIVISION_BY_ZERO'],
		['a failure that is never reached', op('any', P, FAILS), { p: true, a: '0' }, true],
		['exists: another item is already enough', each('exists', small), { rows: [{ n: '1' }, { n: U }] }, 'unknown'],
		['forall: another item already fails', each('forall', small), { rows: [{ n: '9' }, { n: U }] }, 'unknown'],
		['a quantifier that never reads the unknown', each('forall', small), { rows: [{ n: '1', m: U }] }, true],
		['a quantifier over an unknown list', each('exists', small), { rows: U }, 'unknown'],
		['a quantifier over no items', each('exists', small), { rows: [] }, false],
		['count with an unknown condition', op('gte', { op: 'count', list: 'rows', where: small }, integer(1)), { rows: [{ n: '1' }, { n: U }] }, 'unknown'],
		['count of the items, whatever they are', op('eq', { op: 'count', list: 'rows' }, integer(1)), { rows: [{ n: U }] }, true],
		['sum: unknown only where it is not kept', op('eq', { op: 'sum', list: 'rows', of: op('coalesce', { field: 'm' }, integer(0)), where: small }, integer(2)), { rows: [{ n: '1', m: '2' }, { n: '9', m: U }] }, true],
	])('%s', (_, predicate, inputs, want) => {
		expect(ask(predicate, inputs))
			.toBe(want)
	})

	it('does not know where a ref leads when an identity over there is unknown', () => {
		const handle = handleOf({
			nouns: {
				teams: { type: { type: 'list', identity: 'id', maxItems: 3, fields: { id: { type: 'text' }, size: { type: 'integer', min: '0', max: '9' } } } },
				people: { type: { type: 'list', maxItems: 3, fields: { team: { type: 'ref', list: 'teams' } } } },
			},
			predicates: { ask: { predicate: { ...each('exists', op('gt', { field: 'team', follow: ['size'] }, integer(1))), list: 'people' } } },
		})
		const run = compileUncertainExpressionEvaluation(handle)
		expect(run({ teams: [{ id: 'A', size: '5' }, { id: U, size: '5' }], people: [{ team: 'B' }] }))
			.toEqual({ success: true, formulas: {}, predicates: { ask: { status: 'unknown' } } })
		expect(run({ teams: [{ id: 'A', size: '5' }, { id: U, size: '5' }], people: [{ team: 'A' }] }))
			.toEqual({ success: true, formulas: {}, predicates: { ask: { status: 'value', value: true } } })
		expect(run({ teams: [{ id: 'A', size: '5' }], people: [{ team: U }] }))
			.toEqual({ success: true, formulas: {}, predicates: { ask: { status: 'unknown' } } })
	})

	it('leaves the items that do not read the unknown alone', () => {
		const handle = handleOf({
			nouns: NOUNS,
			formulas: { next: { type: RESULT, expression: op('add', noun('a'), integer(1)) }, half: { type: RESULT, expression: { ...HALF, args: [integer(4), noun('b')] } }, other: { type: RESULT, expression: integer(7) } },
		})
		expect(compileUncertainExpressionEvaluation(handle)({ a: U, b: '0' }))
			.toMatchObject({ success: true, formulas: { next: { status: 'unknown' }, half: { status: 'failed', diagnostic: { code: 'DIVISION_BY_ZERO' } }, other: int('7') } })
	})

	it('compares the unknown value by identity, and the exact evaluation does not know it', () => {
		const handle = handleOf({ nouns: NOUNS, predicates: { ask: { predicate: op('gt', noun('a'), integer(1)) } } })
		for (const run of [compileExpressionEvaluation(handle), (inputs: unknown) => evaluateExpression(handle, inputs)]) {
			expect(run({ a: U }))
				.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_INVALID', path: ['a'] }] })
		}
		expect(compileUncertainExpressionEvaluation(handle)({ a: { unknown: true } }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_INVALID', path: ['a'] }] })
	})

	it('still checks the inputs it does know', () => {
		const handle = handleOf({ nouns: NOUNS, predicates: { ask: { predicate: op('gt', noun('a'), op('coalesce', noun('b'), integer(1))) } } })
		const run = compileUncertainExpressionEvaluation(handle)
		expect(run({ a: '99', b: U }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_OUT_OF_RANGE', path: ['a'] }] })
		expect(run({ b: U }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_MISSING', path: ['a'] }] })
	})

	it('says so when unknown values and a limit meet', () => {
		const handle = handleOf({ nouns: NOUNS, predicates: { ask: { predicate: each('exists', small) } } }, { limits: { maxWork: 4 } })
		expect(compileUncertainExpressionEvaluation(handle)({ rows: [{ n: U }, { n: '1' }, { n: '1' }, { n: '1' }] }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'EVALUATION_LIMIT', severity: 'incomplete' }] })
	})

	it('does not know a record or a list with one unknown computed value', () => {
		const handle = handleOf({
			nouns: { home: { type: { type: 'record', fields: { city: { type: 'integer', min: '0', max: '9' }, zip: { type: 'integer', min: '0', max: '9' } } } } },
			formulas: { copy: { type: { type: 'record', fields: { city: { type: 'integer', min: '0', max: '9' }, zip: { type: 'integer', min: '0', max: '9' } } }, expression: noun('home') } },
			predicates: { ask: { predicate: op('gt', { noun: 'home', follow: ['zip'] }, integer(1)) } },
		})
		const run = compileUncertainExpressionEvaluation(handle)
		expect(run({ home: { city: U, zip: '3' } }))
			.toEqual({ success: true, formulas: { copy: { status: 'unknown' } }, predicates: { ask: { status: 'value', value: true } } })
		expect(run({ home: U }))
			.toMatchObject({ success: true, predicates: { ask: { status: 'unknown' } } })
	})
})

describe('scaled arithmetic', () => {
	const MOST = Number.MAX_SAFE_INTEGER
	it('keeps one way to write a value: numbers while they are safe, bigints beyond', () => {
		expect([unitsOf(BigInt(MOST)), unitsOf(BigInt(MOST) + 1n), unitsOf(-BigInt(MOST) - 1n)])
			.toEqual([MOST, 9007199254740992n, -9007199254740992n])
		expect([addUnits(MOST, 1), addUnits(9007199254740992n, -1), subtractUnits(-MOST, 2), subtractUnits(9007199254740992n, 1)])
			.toEqual([9007199254740992n, MOST, -9007199254740993n, MOST])
		expect([multiplyUnits(MOST, 3), multiplyUnits(3, -4), scaleUnits(MOST, factorOf(1)), scaleUnits(-12, factorOf(2)), scaleUnits(1, factorOf(17))])
			.toEqual([27021597764222973n, -12, 90071992547409910n, -1200, 100000000000000000n])
		// -0 會讓 `===` 以外的比法和寫出來的字不同。
		expect([multiplyUnits(0, -5), divideUnits(-1, 5, 'down'), divideUnits(0, -5, 'half-up')].map(value => Object.is(value, 0)))
			.toEqual([true, true, true])
	})

	// 每一欄手算：商是 -2.5、-1.5、1.5、2.5、2.25、-2.75。
	it.each([
		['down', [-2, -1, 1, 2, 2, -2]],
		['up', [-3, -2, 2, 3, 3, -3]],
		['floor', [-3, -2, 1, 2, 2, -3]],
		['ceiling', [-2, -1, 2, 3, 3, -2]],
		['half-up', [-3, -2, 2, 3, 2, -3]],
		['half-even', [-2, -2, 2, 2, 2, -3]],
	] as const)('rounds %s the same for numbers and bigints', (mode, want) => {
		const quotients = [[-5, 2], [3, -2], [3, 2], [5, 2], [9, 4], [11, -4]] as const
		expect(quotients.map(([a, b]) => divideUnits(a, b, mode)))
			.toEqual(want)
		const many = 10n ** 20n
		expect(quotients.map(([a, b]) => divideUnits(BigInt(a) * many, BigInt(b) * many, mode)))
			.toEqual(want)
	})

	it('writes decimals', () => {
		expect([fixedText(1250, 2), fixedText(-5, 2), fixedText(100, 0), plainText(1250, 2), plainText(1200, 2), plainText(100, 0), plainText(0, 2)])
			.toEqual(['12.50', '-0.05', '100', '12.5', '12', '100', '0'])
	})
})
