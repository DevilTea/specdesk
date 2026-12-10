import type { DecisionTableType, DecisionTableValue } from './table-types'
import type { DecisionLiteral } from './types'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { spelled, tableArbitrary } from '../../tests/decision/oracles/table-generators'
import { allInputs, oracleMatch } from '../../tests/decision/oracles/table-oracle'
import { defineDecisionTable, matchDecisionTable } from './index'

// match 和暴力 oracle（tests/decision/oracles/table-oracle.ts）比較：隨機產生小的有限值域上的決策表，列舉每一組輸入，
// 命中的規則、決定的那組規則、狀態和輸出都要相同；落在不可能的組合裡的輸入兩邊都要回答「值域之外」，列出同樣的組合（D371）。
// （W-03c1 驗收第 4 點）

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
