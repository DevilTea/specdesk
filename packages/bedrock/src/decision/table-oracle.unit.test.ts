import type { DecisionTable, DecisionTableCell, DecisionTableCondition, DecisionTableRule, DecisionTableType, DecisionTableValue } from './table-types'
import type { DecisionLiteral } from './types'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { allInputs, columnValues, oracleMatch, SCALE, scaled, shortest } from '../../tests/decision/oracles/table-oracle'
import { defineDecisionTable, matchDecisionTable } from './index'

// match 和暴力 oracle（tests/decision/oracles/table-oracle.ts）比較：隨機產生小的有限值域上的決策表，列舉每一組輸入，
// 命中的規則、決定的那組規則、狀態和輸出都要相同；落在不可能的組合裡的輸入兩邊都要回答「值域之外」，列出同樣的組合（D371）。
// （W-03c1 驗收第 4 點）

const COLUMN_TYPES: readonly DecisionTableType[] = [
	{ type: 'boolean' },
	{ type: 'enum', values: ['red', 'green', 'blue'] },
	{ type: 'integer', min: '-2', max: '3' },
	{ type: 'decimal', scale: 1, min: '-0.2', max: '0.3' },
	{ type: 'money', currency: 'TWD', scale: 2, min: '9.98', max: '10.02' },
]
const OUTPUT_TYPES: readonly DecisionTableType[] = [
	{ type: 'boolean' },
	{ type: 'enum', values: ['permit', 'deny', 'review'] },
	{ type: 'integer', min: '0', max: '2' },
	{ type: 'decimal', scale: 2, min: '0', max: '0.03' },
	{ type: 'money', currency: 'USD', scale: 1, min: '-0.1', max: '0.1' },
]

/** 欄的值域再往外多一格，產生範圍外（永遠不成立）的條件。 */
function widened(type: DecisionTableType): string[] {
	const values = columnValues(type) as string[]
	const scale = type.type === 'integer' ? 0 : (type as { scale: number }).scale
	const units = (value: string): bigint => scaled(value) / 10n ** BigInt(SCALE - scale)
	return [shortest(units(values[0]!) - 1n, scale), ...values, shortest(units(values.at(-1)!) + 1n, scale)]
}

/** 同一個值的另一種寫法：結尾的零（D369）。 */
function spelled(value: string, extraZeros: number): string {
	return extraZeros === 0 ? value : value.includes('.') ? value + '0'.repeat(extraZeros) : `${value}.${'0'.repeat(extraZeros)}`
}

function conditionArbitrary(type: DecisionTableType): fc.Arbitrary<DecisionTableCondition> {
	if (type.type === 'boolean')
		return fc.boolean()
	if (type.type === 'enum')
		return fc.constantFrom(...type.values)
	const values = widened(type)
	const value = fc.tuple(fc.constantFrom(...values), fc.nat(2))
		.map(([item, zeros]) => spelled(item, zeros))
	const interval = fc.record({
		lower: fc.option(fc.tuple(fc.constantFrom('gt', 'gte'), value), { nil: undefined }),
		upper: fc.option(fc.tuple(fc.constantFrom('lt', 'lte'), value), { nil: undefined }),
	})
		.filter(({ lower, upper }) => lower !== undefined || upper !== undefined)
		.filter(({ lower, upper }) => !lower || !upper || Number(lower[1]) <= Number(upper[1]))
		.map(({ lower, upper }) => ({ ...(lower ? { [lower[0]]: lower[1] } : {}), ...(upper ? { [upper[0]]: upper[1] } : {}) }))
	return fc.oneof(value, interval)
}

function cellArbitrary(type: DecisionTableType): fc.Arbitrary<DecisionTableCell> {
	return fc.oneof(conditionArbitrary(type), fc.array(conditionArbitrary(type), { minLength: 1, maxLength: 3 }))
}

function whenArbitrary(inputs: Readonly<Record<string, DecisionTableType>>, minLength = 0): fc.Arbitrary<Record<string, DecisionTableCell>> {
	const names = Object.keys(inputs)
	return fc.subarray(names, { minLength })
		.chain(chosen => fc.tuple(...chosen.map(name => cellArbitrary(inputs[name]!)))
			.map(cells => Object.fromEntries(chosen.map((name, index) => [name, cells[index]!]))))
}

function outputValue(type: DecisionTableType): fc.Arbitrary<DecisionTableValue> {
	if (type.type === 'boolean')
		return fc.boolean()
	if (type.type === 'enum')
		return fc.constantFrom(...type.values)
	return fc.tuple(fc.constantFrom(...(columnValues(type) as string[])), fc.nat(1))
		.map(([item, zeros]) => spelled(item, zeros))
}

const tableArbitrary: fc.Arbitrary<DecisionTable> = fc.record({
	columns: fc.uniqueArray(fc.nat(COLUMN_TYPES.length - 1), { minLength: 1, maxLength: 3 }),
	outputs: fc.uniqueArray(fc.nat(OUTPUT_TYPES.length - 1), { minLength: 1, maxLength: 2 }),
	hitPolicy: fc.constantFrom('unique', 'first', 'deny-overrides') as fc.Arbitrary<DecisionTable['hitPolicy']>,
	denyOutput: fc.nat(1),
})
	.chain(({ columns, outputs: outputIndexes, hitPolicy, denyOutput }) => {
		// 名稱不用來源的意思，和編譯器產生的名稱一樣只是識別字。
		const inputs = Object.fromEntries(columns.map(index => [`c${index}`, COLUMN_TYPES[index]!]))
		const outputs = Object.fromEntries(outputIndexes.map(index => [`o${index}`, OUTPUT_TYPES[index]!]))
		const outputNames = Object.keys(outputs)
		const then = fc.tuple(...outputNames.map(name => outputValue(outputs[name]!)))
			.map(values => Object.fromEntries(outputNames.map((name, index) => [name, values[index]!])))
		const rule = fc.record({ when: fc.option(whenArbitrary(inputs), { nil: undefined }), then })
		// deny 可以指向任何一個輸出；值也可能有結尾的零，和規則的輸出依值比較（D369）。
		const denyName = outputNames[denyOutput % outputNames.length]!
		const deny = fc.tuple(fc.subarray(columnValues(outputs[denyName]!)), fc.nat(1))
			.map(([values, zeros]) => ({ output: denyName, values: values.map(value => typeof value === 'string' && /^-?\d/u.test(value) ? spelled(value, zeros) : value) }))
		return fc.record({
			rules: fc.array(rule, { maxLength: 6 }),
			// 至少限制一欄，免得整個值域都是不可能的組合，規則永遠用不到。
			infeasible: fc.array(whenArbitrary(inputs, 1), { maxLength: 2 }),
			deny,
		})
			.map(({ rules, infeasible, deny: denyValue }): DecisionTable => ({
				inputs,
				outputs,
				hitPolicy,
				...(hitPolicy === 'deny-overrides' ? { deny: denyValue } : {}),
				rules: rules.map((item, index): DecisionTableRule => ({ id: `r${index}`, ...(item.when ? { when: item.when } : {}), then: item.then })),
				infeasible: infeasible.map((when, index) => ({ id: `x${index}`, when })),
			}))
	})

/** 數值的另一種寫法：結尾的零，0 有時寫成 `-0`（D369）。 */
function numeric(value: string, variant: number): string {
	return spelled(value === '0' && variant % 2 ? '-0' : value, variant % 3)
}

/** match 的輸入字面值；integer、decimal 欄有時用 number 的字面值，decimal 的整數值有時寫成 integer。 */
function literal(type: DecisionTableType, value: DecisionTableValue, variant: number): DecisionLiteral {
	switch (type.type) {
		case 'boolean': return { type: 'boolean', value: value as boolean }
		case 'enum': return { type: 'enum', value: value as string }
		case 'integer': return variant % 4 === 1 ? { type: 'number', value: numeric(value as string, variant) } : { type: 'integer', value: value === '0' && variant % 2 ? '-0' : value as string }
		case 'decimal':
			if (variant % 4 === 1)
				return { type: 'number', value: numeric(value as string, variant) }
			return !(value as string).includes('.') && variant % 4 === 3 ? { type: 'integer', value: value as string } : { type: 'decimal', value: numeric(value as string, variant) }
		case 'money': return { type: 'money', currency: type.currency, value: numeric(value as string, variant) }
	}
}

function plainOutputs(outputs: Readonly<Record<string, DecisionLiteral>>): Record<string, DecisionTableValue> {
	return Object.fromEntries(Object.entries(outputs)
		.map(([name, item]) => [name, item.value]))
}

describe('matchDecisionTable against the brute-force oracle', () => {
	it('agrees on every input of random tables over small finite domains', () => {
		let inputsChecked = 0
		const seen = new Set<string>()
		fc.assert(fc.property(tableArbitrary, fc.nat(11), (table, variant) => {
			const defined = defineDecisionTable(table)
			expect(defined.diagnostics)
				.toEqual([])
			if (!defined.valid)
				return
			for (const inputs of allInputs(table)) {
				const raw = Object.fromEntries(Object.entries(inputs)
					.map(([name, value]) => [name, literal(table.inputs[name]!, value, variant)]))
				const actual = matchDecisionTable(defined.data, raw)
				const expected = oracleMatch(table, inputs)
				seen.add(Object.values(raw)
					.map(item => item.type === 'number'
						? 'number'
						: String(item.value)
							.startsWith('-0')
							? '-0'
							: '')
					.join(' '))
				inputsChecked++
				if (expected.status === 'infeasible') {
					expect(actual, JSON.stringify({ table, inputs }))
						.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_DOMAIN', details: { infeasible: expected.infeasible } }] })
					continue
				}
				if (!actual.success)
					throw new Error(JSON.stringify(actual.diagnostics))
				const { outputs, ...rest } = expected
				expect({ status: actual.status, matched: actual.matched, deciding: actual.deciding }, JSON.stringify({ table, inputs }))
					.toEqual(rest)
				if (actual.status === 'decided') {
					expect(plainOutputs(actual.outputs))
						.toEqual(outputs)
					for (const [name, item] of Object.entries(actual.outputs)) {
						const type = table.outputs[name]!
						expect(item)
							.toMatchObject(type.type === 'money' ? { type: 'money', currency: type.currency } : { type: type.type })
					}
				}
			}
		}), { numRuns: 150, seed: 20261209 })
		expect(inputsChecked)
			.toBeGreaterThan(1000)
		// 樣本裡有 number 的字面值和 -0 的寫法。
		expect([...seen].join(' '))
			.toMatch(/number/u)
		expect([...seen].join(' '))
			.toMatch(/-0/u)
	})

	it('produces every status, every hit policy, money outputs and deny on a later output in the generated sample', () => {
		const seen = new Set<string>()
		fc.assert(fc.property(tableArbitrary, (table) => {
			const defined = defineDecisionTable(table)
			if (!defined.valid)
				return
			if (Object.values(table.outputs)
				.some(type => type.type === 'money')) {
				seen.add('money output')
			}
			if (table.deny && table.deny.output !== Object.keys(table.outputs)[0])
				seen.add('deny on a later output')
			for (const inputs of allInputs(table))
				seen.add(`${table.hitPolicy}:${oracleMatch(table, inputs).status}`)
		}), { numRuns: 150, seed: 20261209 })
		for (const policy of ['unique', 'first', 'deny-overrides']) {
			for (const status of ['decided', 'gap', 'infeasible', ...(policy === 'first' ? [] : ['contradiction'])]) {
				expect(seen, `${policy}:${status}`)
					.toContain(`${policy}:${status}`)
			}
		}
		expect(seen)
			.toContain('money output')
		expect(seen)
			.toContain('deny on a later output')
	})
})
