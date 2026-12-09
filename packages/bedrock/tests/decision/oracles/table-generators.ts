// 決策表的隨機產生器：小的有限值域上的表（數值欄都有 min、max），給 match、分析、比較和 mutant 對暴力 oracle 比較。
import type { DecisionTable, DecisionTableCell, DecisionTableCondition, DecisionTableRule, DecisionTableType, DecisionTableValue } from '../../../src/decision/table-types'
import fc from 'fast-check'
import { columnValues, SCALE, scaled, shortest } from './table-oracle'

export const COLUMN_TYPES: readonly DecisionTableType[] = [
	{ type: 'boolean' },
	{ type: 'enum', values: ['red', 'green', 'blue'] },
	{ type: 'integer', min: '-2', max: '3' },
	{ type: 'decimal', scale: 1, min: '-0.2', max: '0.3' },
	{ type: 'money', currency: 'TWD', scale: 2, min: '9.98', max: '10.02' },
]
export const OUTPUT_TYPES: readonly DecisionTableType[] = [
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
export function spelled(value: string, extraZeros: number): string {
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

export function whenArbitrary(inputs: Readonly<Record<string, DecisionTableType>>, minLength = 0): fc.Arbitrary<Record<string, DecisionTableCell>> {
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

export const tableArbitrary: fc.Arbitrary<DecisionTable> = fc.record({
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
