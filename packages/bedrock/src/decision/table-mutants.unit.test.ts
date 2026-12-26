import type { DecisionTable, DecisionTableValue, DecisionTableVector, DecisionTableWhen } from './table-types'
import type { DecisionLiteral } from './types'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { tableArbitrary, whenArbitrary } from '../../tests/decision/oracles/table-generators'
import { allInputs, oracleMatch, valueKey, whenHolds } from '../../tests/decision/oracles/table-oracle'
import { assessDecisionTableMutants, defineDecisionTable, generateDecisionTableMutants, matchDecisionTable } from './index'
import { compiledTable } from './table'
import { DEFAULT_TABLE_LIMITS } from './table-analysis'
import { assessMutants, DEFAULT_MUTANT_LIMIT } from './table-mutants'

// 決策表的 mutant（W-03c2 驗收第 7 點，D345）：數值儲存格的端點 ±格點、開閉互換，一次只改一處；
// 對測試向量判斷抓到、存活或等價。語意見 docs/decision/table-analysis.md 的「mutant」。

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
	it('moves each numeric endpoint one lattice step down and up and toggles open and closed, one change per mutant, keeping one of each meaning', () => {
		const result = generateDecisionTableMutants(define(TABLE).data)
		if (!result.success)
			throw new Error('generation failed')
		expect(result.truncated)
			.toBe(false)
		expect(result.mutants.map(mutant => [mutant.rule, mutant.path, mutant.change, mutant.before, mutant.after]))
			.toEqual([
				['big', ['rules', 0, 'when', 'total', 'gt'], 'decrease', { bound: 'gt', value: '1000.50' }, { bound: 'gt', value: '1000.49' }],
				['big', ['rules', 0, 'when', 'total', 'gt'], 'increase', { bound: 'gt', value: '1000.50' }, { bound: 'gt', value: '1000.51' }],
				// gte 1000.50 和 gt 1000.49 在格點上相同，開閉互換的那一個不另外列。
				// 單一的值 3 當成 3～3：只移一端（D373）。
				['some', ['rules', 1, 'when', 'count', 0], 'decrease', { bound: 'value', value: '3' }, { bound: 'gte', value: '2' }],
				['some', ['rules', 1, 'when', 'count', 0], 'increase', { bound: 'value', value: '3' }, { bound: 'lte', value: '4' }],
				['some', ['rules', 1, 'when', 'count', 1, 'gte'], 'decrease', { bound: 'gte', value: '10' }, { bound: 'gte', value: '9' }],
				['some', ['rules', 1, 'when', 'count', 1, 'gte'], 'increase', { bound: 'gte', value: '10' }, { bound: 'gte', value: '11' }],
				['some', ['rules', 1, 'when', 'count', 1, 'lt'], 'decrease', { bound: 'lt', value: '20' }, { bound: 'lt', value: '19' }],
				['some', ['rules', 1, 'when', 'count', 1, 'lt'], 'increase', { bound: 'lt', value: '20' }, { bound: 'lt', value: '21' }],
				// 下界大於上界的改法不產生：gte 5 不能往上，lte 5 不能往下。
				['point', ['rules', 2, 'when', 'count', 'gte'], 'decrease', { bound: 'gte', value: '5' }, { bound: 'gte', value: '4' }],
				['point', ['rules', 2, 'when', 'count', 'gte'], 'toggle', { bound: 'gte', value: '5' }, { bound: 'gt', value: '5' }],
				['point', ['rules', 2, 'when', 'count', 'lte'], 'increase', { bound: 'lte', value: '5' }, { bound: 'lte', value: '6' }],
				// lt 5 和上面的 gt 5 一樣讓條件變空，不另外列。
			])
		const [first] = result.mutants
		expect(first!.table)
			.toEqual({ ...TABLE, rules: [{ ...TABLE.rules[0], when: { total: { gt: '1000.49' }, member: true, tier: 'a' } }, ...TABLE.rules.slice(1)] })
		expect(result.mutants[2]!.table.rules[1]!.when)
			.toEqual({ count: [{ gte: '2', lte: '3' }, { gte: '10', lt: '20' }] })
		expect(result.mutants[3]!.table.rules[1]!.when)
			.toEqual({ count: [{ gte: '3', lte: '4' }, { gte: '10', lt: '20' }] })
		expect(result.mutants[6]!.table.rules[1]!.when)
			.toEqual({ count: ['3', { gte: '10', lt: '19' }] })
		expect(result.mutants[9]!.table.rules[2]!.when)
			.toEqual({ count: { gt: '5', lte: '5' } })
		for (const mutant of result.mutants) {
			expect(defineDecisionTable(mutant.table).valid)
				.toBe(true)
			expect(mutant.table.infeasible)
				.toEqual(TABLE.infeasible)
		}
	})

	it('treats a single value v as v～v and moves only one end, never producing the neighbouring single values (D373)', () => {
		// 件數 = 3 → 免運：產生 件數 2～3、件數 3～4，不產生 件數 = 2、件數 = 4。
		const shipping = define({
			inputs: { count: { type: 'integer', min: '1', max: '10' } },
			outputs: { free: { type: 'boolean' } },
			hitPolicy: 'first',
			rules: [{ id: 'three', when: { count: '3' }, then: { free: true } }, { id: 'rest', then: { free: false } }],
		})
		const result = generateDecisionTableMutants(shipping.data)
		expect(result.success && result.mutants.map(mutant => [mutant.change, mutant.after, mutant.table.rules[0]!.when]))
			.toEqual([
				['decrease', { bound: 'gte', value: '2' }, { count: { gte: '2', lte: '3' } }],
				['increase', { bound: 'lte', value: '4' }, { count: { gte: '3', lte: '4' } }],
			])
		// 只有一端外面的例子才分辨得出來：件數 2 抓到往下的，件數 4 抓到往上的，件數 3 兩個都抓不到。
		const count = (value: string, free: boolean): DecisionTableVector => ({ inputs: { count: { type: 'integer', value } }, outputs: { free: { type: 'boolean', value: free } } })
		const verdicts = (vectors: readonly DecisionTableVector[]): unknown => {
			const assessment = assessDecisionTableMutants(shipping.data, vectors)
			return assessment.success && assessment.results.map(item => item.verdict)
		}
		expect(verdicts([count('3', true)]))
			.toEqual(['survived', 'survived'])
		expect(verdicts([count('2', false), count('4', false)]))
			.toEqual(['killed', 'killed'])
		// v 是欄的 min（或 max）時，往外移一格裁到欄的範圍之後和原本相同，不產生。
		const edges = define({
			inputs: { count: { type: 'integer', min: '1', max: '10' } },
			outputs: { free: { type: 'boolean' } },
			hitPolicy: 'first',
			rules: [{ id: 'one', when: { count: '1' }, then: { free: true } }, { id: 'ten', when: { count: '10' }, then: { free: true } }, { id: 'rest', then: { free: false } }],
		})
		const edge = generateDecisionTableMutants(edges.data)
		expect(edge.success && edge.mutants.map(mutant => [mutant.rule, mutant.change, mutant.after]))
			.toEqual([['one', 'increase', { bound: 'lte', value: '2' }], ['ten', 'decrease', { bound: 'gte', value: '9' }]])
		// decimal 的格點：0.5 在 scale 3 是 0.499～0.5 和 0.5～0.501。
		const decimal = generateDecisionTableMutants(define({ inputs: { rate: { type: 'decimal', scale: 3 } }, outputs: { ok: { type: 'boolean' } }, hitPolicy: 'unique', rules: [{ id: 'r', when: { rate: '0.5' }, then: { ok: true } }] }).data)
		expect(decimal.success && decimal.mutants.map(mutant => mutant.table.rules[0]!.when))
			.toEqual([{ rate: { gte: '0.499', lte: '0.5' } }, { rate: { gte: '0.5', lte: '0.501' } }])
	})

	it('stops at the limit and says whether more mutants exist', () => {
		const data = define(TABLE).data
		expect(generateDecisionTableMutants(data, { limit: 2 }))
			.toMatchObject({ success: true, truncated: true, mutants: [{ change: 'decrease' }, { change: 'increase' }] })
		expect(generateDecisionTableMutants(data, { limit: 11 }))
			.toMatchObject({ success: true, truncated: false })
		expect(generateDecisionTableMutants(data, { limit: 10 }))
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
				// 2～3、3～4 都還包含 3，件數 3 的向量抓不到。
				['rules/1/when/count/0', 'decrease', 'survived', undefined],
				['rules/1/when/count/0', 'increase', 'survived', undefined],
				['rules/1/when/count/1/gte', 'decrease', 'survived', undefined],
				['rules/1/when/count/1/gte', 'increase', 'survived', undefined],
				['rules/1/when/count/1/lt', 'decrease', 'survived', undefined],
				['rules/1/when/count/1/lt', 'increase', 'survived', undefined],
				['rules/2/when/count/gte', 'decrease', 'survived', undefined],
				['rules/2/when/count/gte', 'toggle', 'survived', undefined],
				['rules/2/when/count/lte', 'increase', 'survived', undefined],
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

	it('looks past the first matching rule under first: a later rule with the same outputs makes the mutant equivalent', () => {
		const table = define({
			inputs: { x: { type: 'integer' } },
			outputs: { y: { type: 'enum', values: ['A', 'B'] } },
			hitPolicy: 'first',
			rules: [
				{ id: 'low', when: { x: { lt: '10' } }, then: { y: 'A' } },
				{ id: 'small', when: { x: { lt: '20' } }, then: { y: 'A' } },
				{ id: 'rest', then: { y: 'B' } },
			],
		}).data
		// lt 9：x = 9 改由 small 決定，仍然是 A；lt 11：x = 10 本來就由 small 決定。只有 small 的 mutant 改變結果。
		const result = assessDecisionTableMutants(table, [])
		expect(result.success && result.results.map(item => [item.mutant.rule, item.mutant.change, item.verdict]))
			.toEqual([
				['low', 'decrease', 'equivalent'],
				['low', 'increase', 'equivalent'],
				['small', 'decrease', 'survived'],
				['small', 'increase', 'survived'],
			])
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
			.toEqual(['survived', 'survived', 'survived', 'survived'])
		// beyond 的端點在欄的範圍外，改了也和原本相同，不產生 mutant。
		expect(result.success && result.results.map(item => item.mutant.rule))
			.toEqual(['low', 'low', 'rest', 'rest'])
		const excluded = assessDecisionTableMutants(table, [], { exclude: [{ x: { gte: '3', lte: '6' } }] })
		expect(excluded.success && excluded.results.map(item => item.verdict))
			.toEqual(['equivalent', 'equivalent', 'equivalent', 'equivalent'])
		expect(assessDecisionTableMutants(table, [], { limit: 1, exclude: [{ x: { gte: '3', lte: '6' } }] }))
			.toMatchObject({ success: true, status: 'complete', truncated: true, results: [{ verdict: 'equivalent' }] })
		expect(assessDecisionTableMutants(table, [], { limit: 4 }))
			.toMatchObject({ success: true, status: 'complete', truncated: false })
		expect(assessDecisionTableMutants(table, [], { limit: 3 }))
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
		// 9 在 lt 10 和改過的 lt 9 之間：只有往下的 mutant 會被抓到。lte 10 和 lt 11 相同，只列一個。
		expect(verdicts([{ inputs: x('9'), outputs: { rate: { type: 'number', value: '0.50' } } }]))
			.toEqual([0, 'survived'])
		expect(verdicts([{ inputs: x('9'), outputs: { rate: { type: 'decimal', value: '0.5' }, price: money('10.0'), label: { type: 'enum', value: 'l' } } }]))
			.toEqual([0, 'survived'])
		expect(verdicts([{ inputs: x('10'), outputs: { rate: integer('1') } }]))
			.toEqual(['survived', 0])
		// 和原本的表不一致的向量（值不同、種類不同、幣別不同、輸入不在值域裡）不能抓 mutant。
		for (const outputs of [{ rate: integer('2') }, { rate: { type: 'enum', value: '0.5' } }, { price: { type: 'money', currency: 'USD', value: '10' } }, { price: integer('10') }, { label: { type: 'boolean', value: true } }, { label: { type: 'enum', value: 'h' } }] as const) {
			expect(verdicts([{ inputs: x('9'), outputs: outputs as never }]), JSON.stringify(outputs))
				.toEqual(['survived', 'survived'])
		}
		expect(verdicts([{ inputs: { x: { type: 'boolean', value: true } }, outputs: {} }]))
			.toEqual(['survived', 'survived'])
		// 沒寫輸出的向量只要求決定：lt 9 的 mutant 在 9 也決定（high），抓不到。
		expect(verdicts([{ inputs: x('9'), outputs: {} }]))
			.toEqual(['survived', 'survived'])
	})

	it('dedupes each candidate by its own condition, without sorting the whole cell again (second review of W-03c2)', () => {
		// 一格裡有 2,000 個相鄰的點或互相重疊的區間：每個候選只看被改的那一個條件，不重新整理整格。
		const cells: unknown[][] = [
			Array.from({ length: 2_000 }, (_, index) => String(index)),
			Array.from({ length: 2_000 }, (_, index) => ({ gte: String(index), lte: String(index + 10) })),
		]
		for (const cell of cells) {
			const data = define({ inputs: { n: { type: 'integer' } }, outputs: { o: { type: 'boolean' } }, hitPolicy: 'unique', rules: [{ id: 'r', when: { n: cell }, then: { o: true } }] }).data
			const spy = vi.spyOn(Array.prototype, 'sort')
			let result: ReturnType<typeof generateDecisionTableMutants>
			let sorts: number
			try {
				result = generateDecisionTableMutants(data)
				// mockRestore 會清掉呼叫紀錄，先記下來。
				sorts = spy.mock.calls.length
			}
			finally {
				spy.mockRestore()
			}
			expect(sorts)
				.toBe(0)
			// 被其他條件蓋住的 mutant 照樣產生（判斷時是 equivalent），所以到上限為止。
			expect(result)
				.toMatchObject({ success: true, truncated: true })
		}
	})

	it('charges the size of the changed cell to the shared budget when it judges a mutant (second review of W-03c2)', () => {
		const data = define({ inputs: { n: { type: 'integer' } }, outputs: { o: { type: 'boolean' } }, hitPolicy: 'unique', rules: [{ id: 'r', when: { n: Array.from({ length: 2_000 }, (_, index) => String(index)) }, then: { o: true } }] }).data
		const compiled = compiledTable(data)!
		// 每個 mutant 整理那一格要花格子的大小，20 個就超過 50,000 單位。
		expect(assessMutants(compiled, [], [], 20, { ...DEFAULT_TABLE_LIMITS, maxWork: 50_000 }))
			.toMatchObject({ success: true, status: 'incomplete' })
		expect(assessMutants(compiled, [], [], 20))
			.toMatchObject({ success: true, status: 'complete' })
	})

	it('checks the vectors against one changed rule each and charges them to the budget (second review of W-03c2)', () => {
		const tiers = define({
			inputs: { n: { type: 'integer', min: '0' } },
			outputs: { o: { type: 'integer' } },
			hitPolicy: 'unique',
			rules: Array.from({ length: 100 }, (_, index) => ({ id: `t${index}`, when: { n: index === 99 ? { gte: String(index * 10) } : { gte: String(index * 10), lt: String(index * 10 + 10) } }, then: { o: String(index % 7) } })),
		}).data
		const compiled = compiledTable(tiers)!
		const vectors = Array.from({ length: 300 }, (_, index) => ({ inputs: { n: integer(String((index % 100) * 10 + 5)) }, outputs: { o: integer(String((index % 100) % 7)) } }))
		// 向量都在每段中間、抓不到 mutant。沒有向量時剛好夠用的預算，加上 300 個向量的檢查就不夠了：向量的檢查也計入預算。
		const complete = (maxWork: number): boolean => {
			const result = assessMutants(compiled, [], [], 20, { ...DEFAULT_TABLE_LIMITS, maxWork })
			return result.success && result.status === 'complete'
		}
		const enough = Array.from({ length: 200 }, (_, index) => index * 250)
			.find(complete)!
		expect(enough)
			.toBeGreaterThan(0)
		expect(assessMutants(compiled, vectors, [], 20, { ...DEFAULT_TABLE_LIMITS, maxWork: enough }))
			.toMatchObject({ success: true, status: 'incomplete' })
		expect(assessMutants(compiled, vectors, [], 20))
			.toMatchObject({ success: true, status: 'complete' })
		// 段的邊界上的向量照樣抓得到：只重新算被改的那一條規則。
		const edges = [{ inputs: { n: integer('10') }, outputs: { o: integer('1') } }, { inputs: { n: integer('9') }, outputs: { o: integer('0') } }]
		const killed = assessMutants(compiled, edges, [], 4)
		expect(killed.success && killed.results.map(item => [item.mutant.change, item.mutant.path.at(-1), item.verdict, 'vector' in item ? item.vector : undefined]))
			.toEqual([
				// t0 的 gte 0 是欄的 min：往下一格和原本相同、開閉互換和往上一格相同，都不產生。
				['increase', 'gte', 'survived', undefined],
				['decrease', 'lt', 'killed', 1],
				['increase', 'lt', 'killed', 0],
				['decrease', 'gte', 'killed', 1],
			])
	})

	it('shares one budget across all mutants: after it runs out, the mutants no vector kills are unknown (review of W-03c2)', () => {
		const compiled = compiledTable(data)!
		const runs = Array.from({ length: 400 }, (_, index) => assessMutants(compiled, [vector('1000.51', '0', true, 'a', '0')], [], 11, { ...DEFAULT_TABLE_LIMITS, maxWork: index * 5 }))
		const partial = runs.find(run => run.success && run.results.some(item => item.verdict === 'survived') && run.results.some(item => item.verdict === 'unknown'))
		expect(partial)
			.toMatchObject({ success: true, status: 'incomplete' })
		if (!partial?.success)
			return
		const verdicts = partial.results.map(item => item.verdict)
		const firstUnknown = verdicts.indexOf('unknown')
		// 用完之後，向量抓得到的照樣是 killed，其他都是 unknown。
		expect(verdicts.slice(firstUnknown)
			.every(verdict => verdict === 'unknown' || verdict === 'killed'))
			.toBe(true)
		expect(verdicts.slice(0, firstUnknown))
			.toContain('survived')
		expect(assessMutants(compiled, [vector('1000.51', '0', true, 'a', '0')], [], 11))
			.toMatchObject({ status: 'complete' })
	})

	it('reports unknown when the budget runs out, counting the vector checks too', () => {
		const compiled = compiledTable(data)!
		const vectors = [vector('1000.51', '0', true, 'a', '0')]
		// 向量的檢查也計入預算：一單位都沒有時全部是 unknown。
		expect(assessMutants(compiled, vectors, [], 3, { ...DEFAULT_TABLE_LIMITS, maxWork: 0 }))
			.toMatchObject({ success: true, status: 'incomplete', truncated: true, results: [{ verdict: 'unknown' }, { verdict: 'unknown' }, { verdict: 'unknown' }] })
		// 夠做向量的檢查、不夠比較時：向量抓得到的是 killed，其他是 unknown。
		const partial = Array.from({ length: 200 }, (_, index) => assessMutants(compiled, vectors, [], 3, { ...DEFAULT_TABLE_LIMITS, maxWork: index }))
			.find(result => result.success && result.results.some(item => item.verdict === 'killed'))
		expect(partial)
			.toMatchObject({ success: true, status: 'incomplete', results: [{ verdict: 'unknown' }, { verdict: 'killed', vector: 0 }, { verdict: 'unknown' }] })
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
		const inputs = vector('1', '0', true, 'a', '0').inputs
		bad([{ inputs, outputs: {}, why: 'x' }], [0], 'Expected a test vector with inputs and outputs')
		bad([{ outputs: {} }], [0, 'inputs'], 'Expected an object of input literals')
		bad([{ inputs: [], outputs: {} }], [0, 'inputs'], 'Expected an object of input literals')
		bad([{ inputs: { ...inputs, size: integer('1') }, outputs: {} }], [0, 'inputs', 'size'], 'The column is not an input of the table')
		const { count: _count, ...partial } = inputs
		bad([{ inputs: partial, outputs: {} }], [0, 'inputs', 'count'], 'Missing input column')
		bad([{ inputs }], [0, 'outputs'], 'Expected an object of output literals')
		bad([{ inputs, outputs: null }], [0, 'outputs'], 'Expected an object of output literals')
		bad([{ inputs, outputs: [] }], [0, 'outputs'], 'Expected an object of output literals')
		bad([{ inputs, outputs: { price: integer('1') } }], [0, 'outputs', 'price'], 'The key is not an output of the table')
		for (const literal of [null, 'x', { type: 'boolean', value: 'true' }, { type: 'enum', value: 1 }, { type: 'integer', value: 1 }, { type: 'number', value: '1e3' }, { type: 'decimal', value: '.5' }, { type: 'money', currency: 'twd', value: '1' }, { type: 'money', currency: 'TWD', value: 1 }, { type: 'money', currency: 'TWD', value: '1.' }, { type: 'record', value: {} }])
			bad([{ inputs, outputs: { fee: integer('1') } }, { inputs, outputs: { fee: literal } }], [1, 'outputs', 'fee'], 'Expected an output literal')
		expect(assessDecisionTableMutants(data, [], { limit: -1 }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID', path: ['limit'] }] })
		expect(assessDecisionTableMutants(data, [], { exclude: [{ size: 1 }] } as never))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_NOT_FOUND' }] })
		expect(assessDecisionTableMutants({ ...data } as never, []))
			.toMatchObject({ success: false, diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED' }] })
		// 值不在值域裡（種類不對、超出範圍）不是錯誤。
		expect(assessDecisionTableMutants(data, [{ inputs: { ...inputs, total: integer('-5'), tier: { type: 'enum', value: 'z' } }, outputs: { fee: { type: 'money', currency: 'TWD', value: '1' } } }]))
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
						.map(([name, item]) => [name, (item as DecisionLiteral).value]))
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
