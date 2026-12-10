import type { DecisionTable, DecisionTableOutcome, DecisionTableValue, DecisionTableWhen } from './table-types'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { tableArbitrary, whenArbitrary } from '../../tests/decision/oracles/table-generators'
import { allInputs, oracleMatch, valueKey, whenHolds } from '../../tests/decision/oracles/table-oracle'
import { compareDecisionTables, defineDecisionTable, generateDecisionTableMutants } from './index'
import { compiledTable } from './table'
import { DEFAULT_TABLE_LIMITS } from './table-analysis'
import { compareTables } from './table-compare'

// 行為比較（W-03c2 驗收第 6 點）：輸出改變、新增或失去覆蓋的區域；小的有限值域上和暴力 oracle 比較每一組輸入。

function define(table: unknown): ReturnType<typeof defineDecisionTable> & { valid: true } {
	const defined = defineDecisionTable(table)
	if (!defined.valid)
		throw new Error(JSON.stringify(defined.diagnostics))
	return defined
}

const compare = (before: unknown, after: unknown, options?: unknown): ReturnType<typeof compareDecisionTables> => compareDecisionTables(define(before).data, define(after).data, options as never)

const BASE = {
	inputs: { tier: { type: 'enum', values: ['basic', 'plus', 'pro'] }, amount: { type: 'integer', min: '0' } },
	outputs: { fee: { type: 'integer' }, review: { type: 'boolean' } },
	hitPolicy: 'unique',
	rules: [
		{ id: 'small', when: { amount: { lt: '100' } }, then: { fee: '0', review: false } },
		{ id: 'basic', when: { tier: 'basic', amount: { gte: '100' } }, then: { fee: '10', review: false } },
		{ id: 'plus', when: { tier: 'plus', amount: { gte: '100' } }, then: { fee: '5', review: false } },
	],
}

describe('compareDecisionTables', () => {
	it('reports no differences for tables with the same behaviour, even when rules or enum order differ', () => {
		expect(compare(BASE, BASE))
			.toEqual({ success: true, status: 'complete', boxes: expect.any(Number) as unknown, differences: [] })
		const reordered = { ...BASE, inputs: { amount: BASE.inputs.amount, tier: { type: 'enum', values: ['pro', 'basic', 'plus'] } }, rules: [...BASE.rules].reverse(), hitPolicy: 'first' }
		expect(compare(BASE, reordered))
			.toMatchObject({ status: 'complete', differences: [] })
		// 數值輸出依數學上的值比較。
		expect(compare(BASE, { ...BASE, rules: BASE.rules.map(rule => ({ ...rule, then: { ...rule.then, fee: `${rule.then.fee}` } })) }))
			.toMatchObject({ differences: [] })
	})

	it('lists changed outputs, gained and lost coverage, contradictions added and removed and domain changes', () => {
		const after = {
			...BASE,
			rules: [
				{ id: 'small', when: { amount: { lt: '50' } }, then: { fee: '0', review: false } },
				{ id: 'basic', when: { tier: 'basic', amount: { gte: '100' } }, then: { fee: '12', review: false } },
				{ id: 'plus', when: { tier: 'plus', amount: { gte: '100' } }, then: { fee: '5', review: false } },
				{ id: 'pro', when: { tier: 'pro', amount: { gte: '100' } }, then: { fee: '1', review: true } },
				{ id: 'flag', when: { tier: 'plus', amount: { gte: '1000' } }, then: { fee: '5', review: true } },
			],
			infeasible: [{ id: 'noSmallPro', when: { tier: 'pro', amount: { lt: '50' } } }],
		}
		const result = compare(BASE, after)
		if (!result.success)
			throw new Error('comparison failed')
		const decided = (fee: string, review: boolean): DecisionTableOutcome => ({ status: 'decided', outputs: { fee: { type: 'integer', value: fee }, review: { type: 'boolean', value: review } } })
		expect(result.status)
			.toBe('complete')
		expect(result.differences)
			.toEqual([
				{ kind: 'coverage-lost', before: decided('0', false), after: { status: 'outside' }, region: [{ tier: 'pro', amount: { lte: '49' } }] },
				{ kind: 'coverage-lost', before: decided('0', false), after: { status: 'gap' }, region: [{ amount: { gte: '50', lte: '99' } }] },
				{ kind: 'output-changed', before: decided('10', false), after: decided('12', false), region: [{ tier: 'basic', amount: { gte: '100' } }] },
				{ kind: 'contradiction-added', before: decided('5', false), after: { status: 'contradiction' }, region: [{ tier: 'plus', amount: { gte: '1000' } }] },
				{ kind: 'coverage-gained', before: { status: 'gap' }, after: decided('1', true), region: [{ tier: 'pro', amount: { gte: '100' } }] },
			])
		const back = compare(after, BASE)
		expect(back.success && back.differences.map(item => item.kind))
			.toEqual(['coverage-gained', 'output-changed', 'contradiction-removed', 'coverage-gained', 'coverage-lost'])
		expect(back.success && back.differences[0])
			.toEqual({ kind: 'coverage-gained', before: { status: 'outside' }, after: decided('0', false), region: [{ tier: 'pro', amount: { lte: '49' } }] })
		// 缺口改宣告成不可能的組合：只有值域改變。
		expect(compare(BASE, { ...BASE, infeasible: [{ id: 'noPro', when: { tier: 'pro', amount: { gte: '100' } } }] }))
			.toEqual({ success: true, status: 'complete', boxes: expect.any(Number) as unknown, differences: [{ kind: 'domain-changed', before: { status: 'gap' }, after: { status: 'outside' }, region: [{ tier: 'pro', amount: { gte: '100' } }] }] })
	})

	it('compares on the same domain minus the excluded regions', () => {
		const after = { ...BASE, rules: BASE.rules.slice(1) }
		expect(compare(BASE, after, { exclude: [{ amount: { lt: '100' } }] }))
			.toMatchObject({ status: 'complete', differences: [] })
		expect(compare(BASE, after, { exclude: [{ amount: { lt: '50' } }] }))
			.toMatchObject({ differences: [{ kind: 'coverage-lost', region: [{ amount: { gte: '50', lte: '99' } }] }] })
	})

	it('needs the same input columns and domains and the same output names', () => {
		const inputDomain = { success: false, diagnostics: [{ code: 'COMPARISON_INPUT_DOMAIN', severity: 'error', path: ['inputs'], message: 'Compared decision tables need the same input columns and domains' }] }
		const changes: object[] = [
			{ inputs: { tier: BASE.inputs.tier } },
			{ inputs: { ...BASE.inputs, extra: { type: 'boolean' } } },
			{ inputs: { tier: BASE.inputs.tier, total: BASE.inputs.amount } },
			{ inputs: { ...BASE.inputs, tier: { type: 'enum', values: ['basic', 'plus', 'max'] } } },
			{ inputs: { ...BASE.inputs, tier: { type: 'enum', values: ['basic', 'plus'] } } },
			{ inputs: { ...BASE.inputs, tier: { type: 'boolean' } } },
			{ inputs: { ...BASE.inputs, amount: { type: 'integer', min: '1' } } },
			{ inputs: { ...BASE.inputs, amount: { type: 'integer' } } },
			{ inputs: { ...BASE.inputs, amount: { type: 'integer', min: '0', max: '9' } } },
			{ inputs: { ...BASE.inputs, amount: { type: 'decimal', scale: 0, min: '0' } } },
		]
		for (const change of changes) {
			const after = { ...BASE, ...change, rules: [] }
			expect(compare({ ...BASE, rules: [] }, after), JSON.stringify(change))
				.toEqual(inputDomain)
		}
		const decimals = (scale: number, min = '0'): object => ({ ...BASE, inputs: { ...BASE.inputs, amount: { type: 'decimal', scale, min } }, rules: [] })
		expect(compare(decimals(1), decimals(2)))
			.toEqual(inputDomain)
		expect(compare(decimals(1, '0'), decimals(1, '0.00')))
			.toMatchObject({ success: true })
		const money = (currency: string): object => ({ ...BASE, inputs: { ...BASE.inputs, amount: { type: 'money', currency, scale: 0 } }, rules: [] })
		expect(compare(money('TWD'), money('USD')))
			.toEqual(inputDomain)
		expect(compare(money('TWD'), money('TWD')))
			.toMatchObject({ success: true })
		const bools = { ...BASE, inputs: { ...BASE.inputs, tier: { type: 'boolean' } }, rules: [] }
		expect(compare(bools, bools))
			.toMatchObject({ success: true })
		const outputDomain = { success: false, diagnostics: [{ code: 'COMPARISON_OUTPUT_DOMAIN', severity: 'error', path: ['outputs'], message: 'Compared decision tables need the same output names' }] }
		for (const outputs of [{ fee: BASE.outputs.fee }, { fee: BASE.outputs.fee, flagged: BASE.outputs.review }, { ...BASE.outputs, extra: BASE.outputs.review }]) {
			expect(compare({ ...BASE, rules: [] }, { ...BASE, outputs, rules: [] }), JSON.stringify(outputs))
				.toEqual(outputDomain)
		}
		// 輸出的型別可以不同，值依數學上的值比較；money 另外比幣別，enum 的字串不等於同樣寫法的數值。
		expect(compare(BASE, { ...BASE, outputs: { ...BASE.outputs, fee: { type: 'decimal', scale: 2 } } }))
			.toMatchObject({ success: true, differences: [] })
		const fees = (fee: object): object => ({ ...BASE, outputs: { ...BASE.outputs, fee }, rules: BASE.rules.map(rule => ({ ...rule, then: { ...rule.then, fee: '5' } })) })
		const changed = (before: object, after: object): unknown => {
			const result = compare(fees(before), fees(after))
			return result.success && result.differences.map(item => item.kind)
		}
		expect(changed({ type: 'money', currency: 'TWD', scale: 0 }, { type: 'money', currency: 'TWD', scale: 2 }))
			.toEqual([])
		expect(changed({ type: 'money', currency: 'TWD', scale: 0 }, { type: 'money', currency: 'USD', scale: 0 }))
			.toEqual(['output-changed'])
		expect(changed({ type: 'money', currency: 'TWD', scale: 0 }, { type: 'integer' }))
			.toEqual(['output-changed'])
		expect(changed({ type: 'enum', values: ['5'] }, { type: 'integer' }))
			.toEqual(['output-changed'])
		expect(changed({ type: 'enum', values: ['5'] }, { type: 'enum', values: ['6', '5'] }))
			.toEqual([])
	})

	it('rejects handles that define did not create and invalid options', () => {
		const data = define(BASE).data
		expect(compareDecisionTables(data, { ...data } as never))
			.toEqual({ success: false, diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED', severity: 'error', path: [], message: 'Analysis requires a validated decision table' }] })
		expect(compareDecisionTables({ ...data } as never, data))
			.toMatchObject({ success: false, diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED' }] })
		expect(compareDecisionTables(data, data, { exclude: [{ size: 1 }] } as never))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_NOT_FOUND', path: ['exclude', 0, 'size'] }] })
		expect(compareDecisionTables(data, data, { limit: 1 } as never))
			.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID', path: ['limit'] }] })
	})

	it('reports incomplete when the box algebra runs out, keeping the differences already found', () => {
		const after = define({ ...BASE, rules: BASE.rules.map(rule => ({ ...rule, then: { ...rule.then, review: true } })) })
		const before = define(BASE)
		const full = compareTables(compiledTable(before.data)!, compiledTable(after.data)!, [])
		expect(full.success && full.differences.length)
			.toBe(3)
		const none = compareTables(compiledTable(before.data)!, compiledTable(after.data)!, [], { ...DEFAULT_TABLE_LIMITS, maxWork: 0 })
		expect(none)
			.toEqual({ success: true, status: 'incomplete', boxes: expect.any(Number) as unknown, differences: [] })
		const partial = Array.from({ length: 200 }, (_, index) => compareTables(compiledTable(before.data)!, compiledTable(after.data)!, [], { ...DEFAULT_TABLE_LIMITS, maxWork: index }))
			.find(result => result.success && result.status === 'incomplete' && result.differences.length)
		expect(partial)
			.toMatchObject({ status: 'incomplete', differences: [{ kind: 'output-changed' }] })
		// 每張表各自切成 6 塊，交集有 36 塊：只有交集超過方塊的上限。
		const grid = (column: string, output: string): ReturnType<typeof define> => define({
			inputs: { x: { type: 'integer', min: '0', max: '5' }, y: { type: 'integer', min: '0', max: '5' } },
			outputs: { o: { type: 'integer' } },
			hitPolicy: 'unique',
			rules: Array.from({ length: 6 }, (_, index) => ({ id: `r${index}`, when: { [column]: String(index) }, then: { o: output + String(index) } })),
		})
		const left = compiledTable(grid('x', '1').data)!
		const right = compiledTable(grid('y', '2').data)!
		expect(compareTables(left, right, [], { ...DEFAULT_TABLE_LIMITS, maxBoxes: 20 }))
			.toMatchObject({ status: 'incomplete', boxes: 21 })
		expect(compareTables(left, right, [], { ...DEFAULT_TABLE_LIMITS, maxBoxes: 36 }))
			.toMatchObject({ status: 'complete', boxes: 36 })
	})
})

/** oracle 的結果：值域之外、缺口、矛盾，或決定的輸出（依數學上的值）。 */
function oracleOutcome(table: DecisionTable, exclude: readonly DecisionTableWhen[], inputs: Record<string, DecisionTableValue>): string {
	if (exclude.some(when => whenHolds(table, when, inputs)))
		return 'outside'
	const result = oracleMatch(table, inputs)
	if (result.status === 'infeasible')
		return 'outside'
	if (result.status !== 'decided')
		return result.status
	return JSON.stringify(Object.entries(table.outputs)
		.map(([name, type]) => valueKey(type, result.outputs![name]!)))
}

function outcomeText(table: DecisionTable, outcome: DecisionTableOutcome): string {
	if (outcome.status !== 'decided')
		return outcome.status
	return JSON.stringify(Object.entries(table.outputs)
		.map(([name, type]) => valueKey(type, outcome.outputs[name]!.value)))
}

/** 和原本的表比較的對象：mutant、換 hit policy、規則反過來、少一條規則。 */
function variants(table: DecisionTable): DecisionTable[] {
	const defined = define(table)
	const mutants = generateDecisionTableMutants(defined.data, { limit: 4 })
	const policies = (['unique', 'first', 'deny-overrides'] as const).filter(policy => policy !== table.hitPolicy)
		.map((policy): DecisionTable => {
			const { deny: _deny, ...rest } = table
			const output = Object.keys(table.outputs)[0]!
			const first = table.rules[0]?.then[output]
			return { ...rest, hitPolicy: policy, ...(policy === 'deny-overrides' ? { deny: { output, values: first === undefined ? [] : [first] } } : {}) }
		})
	return [
		...(mutants.success ? mutants.mutants.map(mutant => mutant.table) : []),
		...policies,
		{ ...table, rules: [...table.rules].reverse() },
		{ ...table, rules: table.rules.slice(1) },
		{ ...table, infeasible: [] },
	]
}

describe('compareDecisionTables against the brute-force oracle', () => {
	it('lists exactly the inputs whose outcome differs, with both outcomes, in disjoint boxes', () => {
		const kinds = new Set<string>()
		fc.assert(fc.property(tableArbitrary.chain(table => fc.tuple(fc.constant(table), fc.array(whenArbitrary(table.inputs, 1), { maxLength: 1 }))), ([table, exclude]) => {
			for (const other of variants(table)) {
				const result = compare(table, other, { exclude })
				if (!result.success || result.status !== 'complete')
					throw new Error(JSON.stringify(result))
				const context = JSON.stringify({ table, other, exclude })
				for (const inputs of allInputs(table)) {
					const before = oracleOutcome(table, exclude, inputs)
					const after = oracleOutcome(other, exclude, inputs)
					const hits = result.differences.flatMap(difference => difference.region.filter(when => whenHolds(table, when, inputs))
						.map(() => difference))
					if (before === after) {
						expect(hits, context)
							.toEqual([])
						continue
					}
					expect(hits.length, `${context} ${JSON.stringify(inputs)}`)
						.toBe(1)
					expect([outcomeText(table, hits[0]!.before), outcomeText(other, hits[0]!.after)], context)
						.toEqual([before, after])
					kinds.add(hits[0]!.kind)
				}
			}
		}), { numRuns: 60, seed: 20261212 })
		expect([...kinds].sort())
			.toEqual(['contradiction-added', 'contradiction-removed', 'coverage-gained', 'coverage-lost', 'domain-changed', 'output-changed'])
	}, 60_000)
})
