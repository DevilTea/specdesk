import type { DecisionTable, DecisionTableValue, DecisionTableVector, DecisionTableWhen } from './table-types'
import type { DecisionLiteral } from './types'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { tableArbitrary, whenArbitrary } from '../../tests/decision/oracles/table-generators'
import { allInputs, oracleMatch, valueKey, whenHolds } from '../../tests/decision/oracles/table-oracle'
import { assessDecisionTableMutants, defineDecisionTable, generateDecisionTableMutants, matchDecisionTable } from './index'
import { DEFAULT_TABLE_LIMITS } from './table-analysis'
import { assessMutants, DEFAULT_MUTANT_LIMIT } from './table-mutants'

// 決策表的 mutant（W-03c2 驗收第 7 點，11 §6〔推得：D345〕）：數值儲存格的端點 ±格點、開閉互換，一次只改一處；
// 對測試向量判斷抓到、存活或等價。

function define(table: unknown): ReturnType<typeof defineDecisionTable> & { valid: true } {
	const defined = defineDecisionTable(table)
	if (!defined.valid)
		throw new Error(JSON.stringify(defined.diagnostics))
	return defined
}

const TABLE = {
	inputs: {
		total: { type: 'money', currency: 'TWD', scale: 2, min: '0' },
		count: { type: 'integer' },
		member: { type: 'boolean' },
		tier: { type: 'enum', values: ['a', 'b'] },
	},
	outputs: { fee: { type: 'integer' } },
	hitPolicy: 'first',
	rules: [
		{ id: 'big', when: { total: { gt: '1000.50' }, member: true, tier: 'a' }, then: { fee: '0' } },
		{ id: 'some', when: { count: ['3', { gte: '10', lt: '20' }] }, then: { fee: '1' } },
		{ id: 'point', when: { count: { gte: '5', lte: '5' } }, then: { fee: '2' } },
		{ id: 'rest', then: { fee: '9' } },
	],
	infeasible: [{ id: 'never', when: { total: { gt: '1000000' } } }],
}

describe('generateDecisionTableMutants', () => {
	it('moves each numeric endpoint one lattice step down and up and toggles open and closed, one change per mutant', () => {
		const result = generateDecisionTableMutants(define(TABLE).data)
		if (!result.success)
			throw new Error('generation failed')
		expect(result.truncated)
			.toBe(false)
		expect(result.mutants.map(mutant => [mutant.rule, mutant.path, mutant.change, mutant.before, mutant.after]))
			.toEqual([
				['big', ['rules', 0, 'when', 'total', 'gt'], 'decrease', { bound: 'gt', value: '1000.50' }, { bound: 'gt', value: '1000.49' }],
				['big', ['rules', 0, 'when', 'total', 'gt'], 'increase', { bound: 'gt', value: '1000.50' }, { bound: 'gt', value: '1000.51' }],
				['big', ['rules', 0, 'when', 'total', 'gt'], 'toggle', { bound: 'gt', value: '1000.50' }, { bound: 'gte', value: '1000.50' }],
				['some', ['rules', 1, 'when', 'count', 0], 'decrease', { bound: 'value', value: '3' }, { bound: 'value', value: '2' }],
				['some', ['rules', 1, 'when', 'count', 0], 'increase', { bound: 'value', value: '3' }, { bound: 'value', value: '4' }],
				['some', ['rules', 1, 'when', 'count', 1, 'gte'], 'decrease', { bound: 'gte', value: '10' }, { bound: 'gte', value: '9' }],
				['some', ['rules', 1, 'when', 'count', 1, 'gte'], 'increase', { bound: 'gte', value: '10' }, { bound: 'gte', value: '11' }],
				['some', ['rules', 1, 'when', 'count', 1, 'gte'], 'toggle', { bound: 'gte', value: '10' }, { bound: 'gt', value: '10' }],
				['some', ['rules', 1, 'when', 'count', 1, 'lt'], 'decrease', { bound: 'lt', value: '20' }, { bound: 'lt', value: '19' }],
				['some', ['rules', 1, 'when', 'count', 1, 'lt'], 'increase', { bound: 'lt', value: '20' }, { bound: 'lt', value: '21' }],
				['some', ['rules', 1, 'when', 'count', 1, 'lt'], 'toggle', { bound: 'lt', value: '20' }, { bound: 'lte', value: '20' }],
				// 下界大於上界的改法不產生：gte 5 不能往上，lte 5 不能往下。
				['point', ['rules', 2, 'when', 'count', 'gte'], 'decrease', { bound: 'gte', value: '5' }, { bound: 'gte', value: '4' }],
				['point', ['rules', 2, 'when', 'count', 'gte'], 'toggle', { bound: 'gte', value: '5' }, { bound: 'gt', value: '5' }],
				['point', ['rules', 2, 'when', 'count', 'lte'], 'increase', { bound: 'lte', value: '5' }, { bound: 'lte', value: '6' }],
				['point', ['rules', 2, 'when', 'count', 'lte'], 'toggle', { bound: 'lte', value: '5' }, { bound: 'lt', value: '5' }],
			])
		const [first, , third] = result.mutants
		expect(first!.table)
			.toEqual({ ...TABLE, rules: [{ ...TABLE.rules[0], when: { total: { gt: '1000.49' }, member: true, tier: 'a' } }, ...TABLE.rules.slice(1)] })
		expect(third!.table.rules[0]!.when)
			.toEqual({ total: { gte: '1000.50' }, member: true, tier: 'a' })
		expect(result.mutants[3]!.table.rules[1]!.when)
			.toEqual({ count: ['2', { gte: '10', lt: '20' }] })
		expect(result.mutants[8]!.table.rules[1]!.when)
			.toEqual({ count: ['3', { gte: '10', lt: '19' }] })
		for (const mutant of result.mutants) {
			expect(defineDecisionTable(mutant.table).valid)
				.toBe(true)
			expect(mutant.table.infeasible)
				.toEqual(TABLE.infeasible)
		}
	})

	it('stops at the limit and says whether more mutants exist', () => {
		const data = define(TABLE).data
		expect(generateDecisionTableMutants(data, { limit: 2 }))
			.toMatchObject({ success: true, truncated: true, mutants: [{ change: 'decrease' }, { change: 'increase' }] })
		expect(generateDecisionTableMutants(data, { limit: 15 }))
			.toMatchObject({ success: true, truncated: false })
		expect(generateDecisionTableMutants(data, { limit: 14 }))
			.toMatchObject({ success: true, truncated: true })
		expect(generateDecisionTableMutants(data, { limit: 0 }))
			.toEqual({ success: true, mutants: [], truncated: true })
		const many = define({ inputs: { x: { type: 'integer' } }, outputs: { y: { type: 'boolean' } }, hitPolicy: 'first', rules: Array.from({ length: 100 }, (_, index) => ({ id: `r${index}`, when: { x: String(index) }, then: { y: true } })) })
		const limited = generateDecisionTableMutants(many.data)
		expect(limited.success && [limited.mutants.length, limited.truncated])
			.toEqual([DEFAULT_MUTANT_LIMIT, false])
		expect(DEFAULT_MUTANT_LIMIT)
			.toBe(200)
		const more = define({ inputs: { x: { type: 'integer' } }, outputs: { y: { type: 'boolean' } }, hitPolicy: 'first', rules: Array.from({ length: 101 }, (_, index) => ({ id: `r${index}`, when: { x: String(index) }, then: { y: true } })) })
		expect(generateDecisionTableMutants(more.data))
			.toMatchObject({ success: true, truncated: true })
		expect(generateDecisionTableMutants(define({ ...TABLE, rules: [{ id: 'flags', when: { member: true, tier: ['a', 'b'] }, then: { fee: '1' } }] }).data))
			.toEqual({ success: true, mutants: [], truncated: false })
		const decimal = generateDecisionTableMutants(define({ inputs: { rate: { type: 'decimal', scale: 3 } }, outputs: { ok: { type: 'boolean' } }, hitPolicy: 'unique', rules: [{ id: 'r', when: { rate: '0.5' }, then: { ok: true } }] }).data)
		expect(decimal.success && decimal.mutants.map(mutant => mutant.after.value))
			.toEqual(['0.499', '0.501'])
	})

	it('rejects invalid options and handles that define did not create', () => {
		const data = define(TABLE).data
		for (const limit of [-1, 1.5, '3', null]) {
			expect(generateDecisionTableMutants(data, { limit } as never), String(limit))
				.toEqual({ success: false, diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path: ['limit'], message: 'Expected a non-negative safe integer' }] })
		}
		expect(generateDecisionTableMutants(data, { exclude: [] } as never))
			.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID', path: ['exclude'] }] })
		expect(generateDecisionTableMutants({ ...data } as never))
			.toMatchObject({ success: false, diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED' }] })
	})
})

const money = (value: string): DecisionLiteral => ({ type: 'money', currency: 'TWD', value })
const integer = (value: string): DecisionLiteral => ({ type: 'integer', value })
function vector(total: string, count: string, member: boolean, tier: string, fee: string): DecisionTableVector {
	return { inputs: { total: money(total), count: integer(count), member: { type: 'boolean', value: member }, tier: { type: 'enum', value: tier } }, outputs: { fee: integer(fee) } }
}

describe('assessDecisionTableMutants', () => {
	const data = define(TABLE).data

	it('kills a mutant when a vector that agrees with the table disagrees with the mutant, reports survivors with a distinguishing input and leaves out equivalent mutants', () => {
		const vectors = [
			vector('5', '0', false, 'a', '7'), // 和原本的表不一致：不能用來抓 mutant。
			vector('1000.51', '0', true, 'a', '0'),
			vector('0', '3', false, 'b', '1'),
		]
		const result = assessDecisionTableMutants(data, vectors)
		if (!result.success)
			throw new Error('assessment failed')
		expect(result.status)
			.toBe('complete')
		expect(result.results.map(item => [item.mutant.path.join('/'), item.mutant.change, item.verdict, 'vector' in item ? item.vector : undefined]))
			.toEqual([
				['rules/0/when/total/gt', 'decrease', 'survived', undefined],
				['rules/0/when/total/gt', 'increase', 'killed', 1],
				['rules/0/when/total/gt', 'toggle', 'survived', undefined],
				['rules/1/when/count/0', 'decrease', 'killed', 2],
				['rules/1/when/count/0', 'increase', 'killed', 2],
				['rules/1/when/count/1/gte', 'decrease', 'survived', undefined],
				['rules/1/when/count/1/gte', 'increase', 'survived', undefined],
				['rules/1/when/count/1/gte', 'toggle', 'survived', undefined],
				['rules/1/when/count/1/lt', 'decrease', 'survived', undefined],
				['rules/1/when/count/1/lt', 'increase', 'survived', undefined],
				['rules/1/when/count/1/lt', 'toggle', 'survived', undefined],
				['rules/2/when/count/gte', 'decrease', 'survived', undefined],
				['rules/2/when/count/gte', 'toggle', 'survived', undefined],
				['rules/2/when/count/lte', 'increase', 'survived', undefined],
				['rules/2/when/count/lte', 'toggle', 'survived', undefined],
			])
		const survivor = result.results[0]!
		expect(survivor)
			.toEqual({
				verdict: 'survived',
				witness: {
					inputs: { total: money('1000.5'), count: integer('3'), member: { type: 'boolean', value: true }, tier: { type: 'enum', value: 'a' } },
					before: { status: 'decided', outputs: { fee: integer('1') } },
					after: { status: 'decided', outputs: { fee: integer('0') } },
				},
				mutant: { rule: 'big', path: ['rules', 0, 'when', 'total', 'gt'], change: 'decrease', before: { bound: 'gt', value: '1000.50' }, after: { bound: 'gt', value: '1000.49' } },
			})
		// 見證真的分辨得出兩張表。
		const mutants = generateDecisionTableMutants(data)
		const mutant = mutants.success ? define(mutants.mutants[0]!.table).data : data
		expect(matchDecisionTable(data, survivor.verdict === 'survived' ? survivor.witness.inputs : {}))
			.toMatchObject({ outputs: { fee: integer('1') } })
		expect(matchDecisionTable(mutant, survivor.verdict === 'survived' ? survivor.witness.inputs : {}))
			.toMatchObject({ outputs: { fee: integer('0') } })
	})

	it('treats mutants that change no possible input as equivalent, including with excluded regions', () => {
		const table = define({
			inputs: { x: { type: 'integer', min: '0', max: '10' } },
			outputs: { y: { type: 'boolean' } },
			hitPolicy: 'unique',
			rules: [
				{ id: 'beyond', when: { x: { gte: '20' } }, then: { y: true } },
				{ id: 'low', when: { x: { lt: '5' } }, then: { y: false } },
				{ id: 'rest', when: { x: { gte: '5' } }, then: { y: true } },
			],
		}).data
		const result = assessDecisionTableMutants(table, [])
		expect(result.success && result.results.map(item => item.verdict))
			.toEqual(['equivalent', 'equivalent', 'equivalent', 'survived', 'survived', 'survived', 'survived', 'survived', 'survived'])
		const excluded = assessDecisionTableMutants(table, [], { exclude: [{ x: { gte: '3', lte: '6' } }] })
		expect(excluded.success && excluded.results.map(item => item.verdict))
			.toEqual(['equivalent', 'equivalent', 'equivalent', 'equivalent', 'equivalent', 'equivalent', 'equivalent', 'equivalent', 'equivalent'])
		expect(assessDecisionTableMutants(table, [], { limit: 1 }))
			.toMatchObject({ success: true, status: 'complete', truncated: true, results: [{ verdict: 'equivalent' }] })
		expect(assessDecisionTableMutants(table, [], { limit: 9 }))
			.toMatchObject({ success: true, status: 'complete', truncated: false })
		expect(assessDecisionTableMutants(table, [], { limit: 8 }))
			.toMatchObject({ success: true, truncated: true })
	})

	it('compares expected outputs by mathematical value, accepts partial outputs and ignores vectors outside the domain', () => {
		const table = define({
			inputs: { x: { type: 'integer' } },
			outputs: { rate: { type: 'decimal', scale: 2 }, price: { type: 'money', currency: 'TWD', scale: 0 }, label: { type: 'enum', values: ['l', 'h'] } },
			hitPolicy: 'first',
			rules: [{ id: 'low', when: { x: { lt: '10' } }, then: { rate: '0.5', price: '10', label: 'l' } }, { id: 'high', then: { rate: '1', price: '20', label: 'h' } }],
		}).data
		const x = (value: string): DecisionTableVector['inputs'] => ({ x: { type: 'integer', value } })
		const verdicts = (vectors: readonly DecisionTableVector[]): unknown => {
			const result = assessDecisionTableMutants(table, vectors)
			return result.success && result.results.map(item => item.verdict === 'killed' ? item.vector : item.verdict)
		}
		// 9 在 lt 10 和改過的 lt 9 之間：只有往下的 mutant 會被抓到。
		expect(verdicts([{ inputs: x('9'), outputs: { rate: { type: 'number', value: '0.50' } } }]))
			.toEqual([0, 'survived', 'survived'])
		expect(verdicts([{ inputs: x('9'), outputs: { rate: { type: 'decimal', value: '0.5' }, price: money('10.0'), label: { type: 'enum', value: 'l' } } }]))
			.toEqual([0, 'survived', 'survived'])
		expect(verdicts([{ inputs: x('10'), outputs: { rate: integer('1') } }]))
			.toEqual(['survived', 0, 0])
		// 和原本的表不一致的向量（值不同、種類不同、幣別不同、沒有這個輸出、輸入不在值域裡）不能抓 mutant。
		for (const outputs of [{ rate: integer('2') }, { rate: { type: 'enum', value: '0.5' } }, { price: { type: 'money', currency: 'USD', value: '10' } }, { price: integer('10') }, { label: { type: 'boolean', value: true } }, { label: { type: 'enum', value: 'h' } }, { other: integer('1') }] as const) {
			expect(verdicts([{ inputs: x('9'), outputs: outputs as never }]), JSON.stringify(outputs))
				.toEqual(['survived', 'survived', 'survived'])
		}
		expect(verdicts([{ inputs: { x: { type: 'boolean', value: true } }, outputs: {} }]))
			.toEqual(['survived', 'survived', 'survived'])
		// 沒寫輸出的向量只要求決定：lt 9 的 mutant 在 9 也決定（high），抓不到。
		expect(verdicts([{ inputs: x('9'), outputs: {} }]))
			.toEqual(['survived', 'survived', 'survived'])
	})

	it('reports unknown when the comparison runs out and no vector kills the mutant', () => {
		const result = assessMutants(data, [vector('1000.51', '0', true, 'a', '0')], [], 3, { ...DEFAULT_TABLE_LIMITS, maxWork: 0 })
		expect(result)
			.toMatchObject({ success: true, status: 'incomplete', truncated: true, results: [{ verdict: 'unknown' }, { verdict: 'killed', vector: 0 }, { verdict: 'unknown' }] })
	})

	it('rejects invalid vectors and options', () => {
		const bad = (vectors: unknown, path: (string | number)[], message: string): void => {
			expect(assessDecisionTableMutants(data, vectors as never), JSON.stringify(vectors))
				.toEqual({ success: false, diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path: ['vectors', ...path], message }] })
		}
		bad({}, [], 'Expected an array of test vectors')
		bad([null], [0], 'Expected a test vector with inputs and outputs')
		bad(['x'], [0], 'Expected a test vector with inputs and outputs')
		bad([[]], [0], 'Expected a test vector with inputs and outputs')
		bad([{ inputs: {}, outputs: {}, why: 'x' }], [0], 'Expected a test vector with inputs and outputs')
		bad([{ inputs: {} }], [0, 'outputs'], 'Expected an object of output literals')
		bad([{ inputs: {}, outputs: null }], [0, 'outputs'], 'Expected an object of output literals')
		bad([{ inputs: {}, outputs: [] }], [0, 'outputs'], 'Expected an object of output literals')
		for (const literal of [null, 'x', { type: 'boolean', value: 'true' }, { type: 'enum', value: 1 }, { type: 'integer', value: 1 }, { type: 'number', value: '1e3' }, { type: 'decimal', value: '.5' }, { type: 'money', currency: 'twd', value: '1' }, { type: 'money', currency: 'TWD', value: 1 }, { type: 'money', currency: 'TWD', value: '1.' }, { type: 'record', value: {} }])
			bad([{ inputs: {}, outputs: { fee: integer('1') } }, { inputs: {}, outputs: { fee: literal } }], [1, 'outputs', 'fee'], 'Expected an output literal')
		expect(assessDecisionTableMutants(data, [], { limit: -1 }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID', path: ['limit'] }] })
		expect(assessDecisionTableMutants(data, [], { exclude: [{ size: 1 }] } as never))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_NOT_FOUND' }] })
		expect(assessDecisionTableMutants({ ...data } as never, []))
			.toMatchObject({ success: false, diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED' }] })
		expect(assessDecisionTableMutants(data, [{ inputs: {}, outputs: { fee: { type: 'money', currency: 'TWD', value: '1' } } }]))
			.toMatchObject({ success: true })
	})
})

function oracleOutcome(table: DecisionTable, exclude: readonly DecisionTableWhen[], inputs: Record<string, DecisionTableValue>): string {
	if (exclude.some(when => whenHolds(table, when, inputs)))
		return 'outside'
	const result = oracleMatch(table, inputs)
	if (result.status !== 'decided')
		return result.status
	return JSON.stringify(Object.entries(table.outputs)
		.map(([name, type]) => valueKey(type, result.outputs![name]!)))
}

function literal(table: DecisionTable, name: string, value: DecisionTableValue, from: 'inputs' | 'outputs'): DecisionLiteral {
	const type = table[from][name]!
	if (type.type === 'boolean')
		return { type: 'boolean', value: value as boolean }
	if (type.type === 'enum')
		return { type: 'enum', value: value as string }
	return type.type === 'money' ? { type: 'money', currency: type.currency, value: value as string } : { type: type.type, value: value as string }
}

/** 一個向量在表上一致：oracle 決定結果，輸出相同。 */
function oracleConsistent(table: DecisionTable, item: { inputs: Record<string, DecisionTableValue>, outputs: Record<string, DecisionTableValue> }): boolean {
	const result = oracleMatch(table, item.inputs)
	return result.status === 'decided' && Object.entries(item.outputs)
		.every(([name, value]) => valueKey(table.outputs[name]!, value) === valueKey(table.outputs[name]!, result.outputs![name]!))
}

describe('assessDecisionTableMutants against the brute-force oracle', () => {
	it('kills exactly the mutants a consistent vector tells apart and calls equivalent exactly the mutants with the same outcome everywhere', () => {
		const verdicts = new Set<string>()
		const arbitrary = tableArbitrary.chain(table => fc.tuple(fc.constant(table), fc.array(whenArbitrary(table.inputs, 1), { maxLength: 1 }), fc.array(fc.nat(10_000), { maxLength: 4 })))
		fc.assert(fc.property(arbitrary, ([table, exclude, picks]) => {
			const inputs = allInputs(table)
			// 向量：從全部的輸入挑幾組，預期輸出照 oracle 的結果（決定的時候）或隨便一個規則的輸出（可能不一致）。
			const plain = picks.map((pick, index) => {
				const item = inputs[pick % inputs.length]!
				const result = oracleMatch(table, item)
				const outputs = result.status === 'decided' && index % 3 !== 2 ? result.outputs! : table.rules[pick % Math.max(1, table.rules.length)]?.then ?? {}
				return { inputs: item, outputs: { ...outputs } }
			})
			const vectors = plain.map(item => ({
				inputs: Object.fromEntries(Object.entries(item.inputs)
					.map(([name, value]) => [name, literal(table, name, value, 'inputs')])),
				outputs: Object.fromEntries(Object.entries(item.outputs)
					.map(([name, value]) => [name, literal(table, name, value, 'outputs')])),
			}))
			const data = define(table).data
			const assessment = assessDecisionTableMutants(data, vectors, { exclude, limit: 30 })
			const mutants = generateDecisionTableMutants(data, { limit: 30 })
			if (!assessment.success || !mutants.success)
				throw new Error('assessment failed')
			for (const [index, result] of assessment.results.entries()) {
				const mutant = mutants.mutants[index]!.table
				const context = JSON.stringify({ table, mutant, exclude, plain })
				const killer = plain.findIndex(item => oracleConsistent(table, item) && !oracleConsistent(mutant, item))
				verdicts.add(result.verdict)
				if (killer >= 0) {
					expect(result, context)
						.toMatchObject({ verdict: 'killed', vector: killer })
					continue
				}
				const same = inputs.every(item => oracleOutcome(table, exclude, item) === oracleOutcome(mutant, exclude, item))
				expect(result.verdict, context)
					.toBe(same ? 'equivalent' : 'survived')
				if (result.verdict === 'survived') {
					const witness = Object.fromEntries(Object.entries(result.witness.inputs)
						.map(([name, item]) => [name, item.value]))
					expect(oracleOutcome(table, exclude, witness), context)
						.not
						.toBe(oracleOutcome(mutant, exclude, witness))
				}
			}
		}), { numRuns: 80, seed: 20261213 })
		expect([...verdicts].sort())
			.toEqual(['equivalent', 'killed', 'survived'])
	}, 60_000)
})
