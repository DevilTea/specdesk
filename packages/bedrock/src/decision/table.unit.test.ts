import type { DecisionTable, DecisionTableMatchResult } from './table-types'
import type { DecisionDiagnostic, DecisionLiteral } from './types'
import { describe, expect, it } from 'vitest'
import { defineDecisionTable, matchDecisionTable } from './index'
import { snapshotJson } from './shape'
import { compileTable } from './table-define'

// 決策表的格式、define 和 match（D326 第 1、3 點，D241，D344 第 4 點，D371；語意見 docs/decision/table-format.md）。
const b = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
const e = (value: string): DecisionLiteral => ({ type: 'enum', value })
const i = (value: string): DecisionLiteral => ({ type: 'integer', value })
const n = (value: string): DecisionLiteral => ({ type: 'number', value })
const d = (value: string): DecisionLiteral => ({ type: 'decimal', value })
const m = (value: string, currency = 'TWD'): DecisionLiteral => ({ type: 'money', currency, value })

function define(table: unknown) {
	const result = defineDecisionTable(table)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}
function problems(table: unknown): [DecisionDiagnostic['code'], DecisionDiagnostic['path']][] {
	const result = defineDecisionTable(table)
	expect(result)
		.toMatchObject({ valid: false, status: 'invalid' })
	return result.diagnostics.map(item => [item.code, item.path])
}
type Success = Extract<DecisionTableMatchResult, { success: true }>
function match(table: unknown, inputs: unknown): Success {
	const result = matchDecisionTable(define(table), inputs)
	if (!result.success)
		throw new Error(JSON.stringify(result.diagnostics))
	return result
}
function summary(result: Success): unknown {
	return { status: result.status, matched: result.matched, deciding: result.deciding, ...(result.status === 'decided' ? { outputs: result.outputs } : {}) }
}

/** 付款決策：金額相符、付款方式、總額。 */
const payment = {
	inputs: {
		matches: { type: 'boolean' },
		method: { type: 'enum', values: ['card', 'cashOnDelivery'] },
		total: { type: 'money', currency: 'TWD', scale: 0, min: '0' },
	},
	outputs: {
		allowed: { type: 'boolean' },
		reason: { type: 'enum', values: ['none', 'amountMismatch', 'cashOnDeliveryLimit'] },
	},
	hitPolicy: 'first',
	rules: [
		{ id: 'mismatch', when: { matches: false }, then: { allowed: false, reason: 'amountMismatch' } },
		{ id: 'codLimit', when: { method: 'cashOnDelivery', total: { gt: '20000' } }, then: { allowed: false, reason: 'cashOnDeliveryLimit' } },
		{ id: 'accept', then: { allowed: true, reason: 'none' } },
	],
} satisfies DecisionTable

describe('defineDecisionTable', () => {
	it('accepts a table and keeps an immutable snapshot that later edits do not affect', () => {
		const table = structuredClone(payment) as DecisionTable & { rules: { id: string }[] }
		const result = defineDecisionTable(table)
		expect(result)
			.toMatchObject({ valid: true, status: 'valid', diagnostics: [] })
		if (!result.valid)
			return
		table.rules[0]!.id = 'edited'
		expect(result.data.table.rules[0]!.id)
			.toBe('mismatch')
		expect(Object.isFrozen(result.data.table.rules[0]))
			.toBe(true)
		expect(result.data.table)
			.toEqual(payment)
	})

	it('accepts tables with gaps, overlaps and contradictions (D241)', () => {
		const table = {
			inputs: { level: { type: 'integer', min: '0', max: '10' } },
			outputs: { grade: { type: 'enum', values: ['low', 'high'] } },
			hitPolicy: 'unique',
			rules: [
				{ id: 'low', when: { level: { lte: '5' } }, then: { grade: 'low' } },
				{ id: 'high', when: { level: { gte: '5', lte: '8' } }, then: { grade: 'high' } },
			],
		}
		expect(defineDecisionTable(table))
			.toMatchObject({ valid: true, diagnostics: [] })
		expect(defineDecisionTable({ ...table, rules: [] }))
			.toMatchObject({ valid: true, diagnostics: [] })
		expect(defineDecisionTable({ ...table, hitPolicy: 'deny-overrides', deny: { output: 'grade', values: [] } }))
			.toMatchObject({ valid: true, diagnostics: [] })
	})

	it('does not take reasons: rules and infeasible combinations only have their IDs and conditions (D344)', () => {
		expect(problems({ ...payment, rules: [{ ...payment.rules[2], why: 'default' }] }))
			.toEqual([['SCHEMA_INVALID', ['rules', 0, 'why']]])
		expect(problems({ ...payment, infeasible: [{ id: 'x', when: {}, why: 'impossible' }] }))
			.toEqual([['SCHEMA_INVALID', ['infeasible', 0, 'why']]])
		expect(defineDecisionTable({ ...payment, infeasible: [{ id: 'x', when: { matches: false, total: '0' } }] }).valid)
			.toBe(true)
	})

	it('checks the shape of the table, the hit policy and deny', () => {
		expect(problems(null))
			.toEqual([['SCHEMA_INVALID', []]])
		expect(problems({ inputs: {}, outputs: [], extra: 1 }))
			.toEqual([
				['SCHEMA_INVALID', ['hitPolicy']],
				['SCHEMA_INVALID', ['rules']],
				['SCHEMA_INVALID', ['extra']],
			])
		expect(problems({ inputs: {}, outputs: [], hitPolicy: 'any', rules: {} }))
			.toEqual([
				['SCHEMA_INVALID', ['inputs']],
				['SCHEMA_INVALID', ['outputs']],
				['SCHEMA_INVALID', ['hitPolicy']],
				['SCHEMA_INVALID', ['rules']],
			])
		expect(problems({ ...payment, hitPolicy: 'deny-overrides' }))
			.toEqual([['SCHEMA_INVALID', ['deny']]])
		expect(problems({ ...payment, deny: { output: 'allowed', values: [false] } }))
			.toEqual([['SCHEMA_INVALID', ['deny']]])
		expect(problems({ ...payment, hitPolicy: 'deny-overrides', deny: { output: 'allowed', values: [false], extra: 1 } }))
			.toEqual([['SCHEMA_INVALID', ['deny', 'extra']]])
		expect(problems({ ...payment, hitPolicy: 'deny-overrides', deny: { output: 1, values: {} } }))
			.toEqual([['SCHEMA_INVALID', ['deny', 'output']], ['SCHEMA_INVALID', ['deny', 'values']]])
		expect(problems({ ...payment, hitPolicy: 'deny-overrides', deny: { output: 'missing', values: [] } }))
			.toEqual([['OUTPUT_NOT_FOUND', ['deny', 'output']]])
		expect(problems({ ...payment, hitPolicy: 'deny-overrides', deny: { output: 'reason', values: ['none', 'other', true] } }))
			.toEqual([['OUTPUT_DOMAIN', ['deny', 'values', 1]], ['OUTPUT_DOMAIN', ['deny', 'values', 2]]])
		expect(problems({ ...payment, infeasible: {} }))
			.toEqual([['SCHEMA_INVALID', ['infeasible']]])
		expect(problems({ ...payment, inputs: { '': { type: 'boolean' } }, rules: [] }))
			.toEqual([['SCHEMA_INVALID', ['inputs', '']]])
	})

	it('checks the types of inputs and outputs', () => {
		const typed = (type: unknown) => problems({ inputs: { x: type }, outputs: { y: { type: 'boolean' } }, hitPolicy: 'unique', rules: [] })
		expect(typed(1))
			.toEqual([['SCHEMA_INVALID', ['inputs', 'x']]])
		expect(typed({ type: 'number' }))
			.toEqual([['SCHEMA_INVALID', ['inputs', 'x', 'type']]])
		expect(typed({ type: 'boolean', min: '0' }))
			.toEqual([['SCHEMA_INVALID', ['inputs', 'x', 'min']]])
		expect(typed({ type: 'integer', unit: { kg: 1 } }))
			.toEqual([['SCHEMA_INVALID', ['inputs', 'x', 'unit']]])
		expect(typed({ type: 'decimal' }))
			.toEqual([['SCHEMA_INVALID', ['inputs', 'x', 'scale']]])
		expect(typed({ type: 'decimal', scale: 19 }))
			.toEqual([['DOMAIN_INVALID', ['inputs', 'x', 'scale']]])
		expect(typed({ type: 'money', currency: 'twd', scale: 0 }))
			.toEqual([['DOMAIN_INVALID', ['inputs', 'x', 'currency']]])
		expect(typed({ type: 'money', currency: 'TWD' }))
			.toEqual([['SCHEMA_INVALID', ['inputs', 'x', 'scale']]])
		expect(typed({ type: 'money', currency: 'TWD', scale: -1 }))
			.toEqual([['DOMAIN_INVALID', ['inputs', 'x', 'scale']]])
		expect(typed({ type: 'integer', min: '0.5', max: 'x' }))
			.toEqual([['DOMAIN_INVALID', ['inputs', 'x', 'min']], ['DOMAIN_INVALID', ['inputs', 'x', 'max']]])
		expect(typed({ type: 'decimal', scale: 1, min: '0.25' }))
			.toEqual([['DOMAIN_INVALID', ['inputs', 'x', 'min']]])
		expect(typed({ type: 'integer', min: '3', max: '2' }))
			.toEqual([['DOMAIN_INVALID', ['inputs', 'x']]])
		expect(typed({ type: 'enum' }))
			.toEqual([['SCHEMA_INVALID', ['inputs', 'x', 'values']]])
		for (const values of [[], ['a', 'a'], [' '], ['a\nb'], [1], 'a']) {
			expect(typed({ type: 'enum', values }))
				.toEqual([['DOMAIN_INVALID', ['inputs', 'x', 'values']]])
		}
		// 範圍依數學上的值判斷（D369）：結尾的零和整數寫成小數都可以，相等的兩端也可以。
		for (const type of [{ type: 'integer', min: '2.0', max: '2' }, { type: 'decimal', scale: 1, min: '-0.50', max: '0.5' }, { type: 'money', currency: 'TWD', scale: 0, max: '10' }, { type: 'enum', values: ['IN PROGRESS', 'done'] }]) {
			expect(defineDecisionTable({ inputs: { x: type }, outputs: { y: { type: 'boolean' } }, hitPolicy: 'unique', rules: [] }).valid)
				.toBe(true)
		}
	})

	it('checks rule IDs and references to inputs and outputs', () => {
		const rule = (fields: Record<string, unknown>) => problems({ ...payment, rules: [{ id: 'r', then: { allowed: true, reason: 'none' }, ...fields }] })
		expect(rule({ id: '' }))
			.toEqual([['SCHEMA_INVALID', ['rules', 0, 'id']]])
		expect(rule({ when: { other: true } }))
			.toEqual([['INPUT_NOT_FOUND', ['rules', 0, 'when', 'other']]])
		expect(rule({ when: [] }))
			.toEqual([['SCHEMA_INVALID', ['rules', 0, 'when']]])
		expect(rule({ then: { allowed: true } }))
			.toEqual([['OUTPUT_MISSING', ['rules', 0, 'then']]])
		expect(rule({ then: { allowed: true, reason: 'none', extra: 1 } }))
			.toEqual([['OUTPUT_NOT_FOUND', ['rules', 0, 'then', 'extra']]])
		expect(rule({ then: { allowed: 'yes', reason: 'unknown' } }))
			.toEqual([['OUTPUT_DOMAIN', ['rules', 0, 'then', 'allowed']], ['OUTPUT_DOMAIN', ['rules', 0, 'then', 'reason']]])
		expect(rule({ then: 1 }))
			.toEqual([['SCHEMA_INVALID', ['rules', 0, 'then']]])
		expect(problems({ ...payment, rules: [1, { id: 'r' }] }))
			.toEqual([['SCHEMA_INVALID', ['rules', 0]], ['SCHEMA_INVALID', ['rules', 1, 'then']]])
		const duplicate = defineDecisionTable({ ...payment, rules: [payment.rules[0], payment.rules[0]], infeasible: [{ id: 'mismatch', when: {} }, { when: {} }] })
		expect(duplicate.diagnostics)
			.toEqual([
				{ code: 'ID_DUPLICATE', severity: 'error', path: ['rules', 1, 'id'], message: 'Rules and infeasible combinations need distinct IDs', related: [['rules', 0, 'id']] },
				{ code: 'ID_DUPLICATE', severity: 'error', path: ['infeasible', 0, 'id'], message: 'Rules and infeasible combinations need distinct IDs', related: [['rules', 0, 'id']] },
				{ code: 'SCHEMA_INVALID', severity: 'error', path: ['infeasible', 1, 'id'], message: 'Missing required property' },
			])
		// 輸入或輸出本身不合法時，不另外回報引用它們的規則。
		expect(problems({ ...payment, inputs: 1, outputs: 1, infeasible: [{ id: 'x', when: { a: true } }] }))
			.toEqual([['SCHEMA_INVALID', ['inputs']], ['SCHEMA_INVALID', ['outputs']]])
	})

	it('checks the values of output cells, including the range and the lattice (D369)', () => {
		const outputs = (type: unknown, value: unknown) => defineDecisionTable({ inputs: { x: { type: 'boolean' } }, outputs: { y: type }, hitPolicy: 'unique', rules: [{ id: 'r', then: { y: value } }] })
		const money = { type: 'money', currency: 'TWD', scale: 2, min: '0', max: '100' }
		for (const value of ['0', '1.250', '100.00']) {
			expect(outputs(money, value).valid, value)
				.toBe(true)
		}
		for (const value of ['1.255', '-0.01', '100.01', 'abc', 1, true]) {
			expect(outputs(money, value).diagnostics.map(item => item.code), String(value))
				.toEqual(['OUTPUT_DOMAIN'])
		}
		expect(outputs({ type: 'integer' }, '2.0').valid)
			.toBe(true)
		expect(outputs({ type: 'integer' }, '2.5').valid)
			.toBe(false)
		expect(outputs({ type: 'enum', values: ['a'] }, true).valid)
			.toBe(false)
	})

	it('checks condition cells against the column type', () => {
		const inputs = {
			flag: { type: 'boolean' },
			color: { type: 'enum', values: ['red', 'green'] },
			count: { type: 'integer', min: '0', max: '10' },
			price: { type: 'decimal', scale: 2 },
		}
		const cells = (when: unknown) => problems({ inputs, outputs: { y: { type: 'boolean' } }, hitPolicy: 'unique', rules: [{ id: 'r', when, then: { y: true } }] })
		expect(cells({ flag: 'true', color: true, count: 'red', price: '1.255' }))
			.toEqual([
				['CELL_INVALID', ['rules', 0, 'when', 'flag']],
				['CELL_INVALID', ['rules', 0, 'when', 'color']],
				['CELL_INVALID', ['rules', 0, 'when', 'count']],
				['CELL_INVALID', ['rules', 0, 'when', 'price']],
			])
		expect(cells({ color: 'blue', count: true }))
			.toEqual([['CELL_INVALID', ['rules', 0, 'when', 'color']], ['CELL_INVALID', ['rules', 0, 'when', 'count']]])
		expect(cells({ flag: { gt: '1' }, color: { lt: '1' } }))
			.toEqual([['CELL_INVALID', ['rules', 0, 'when', 'flag']], ['CELL_INVALID', ['rules', 0, 'when', 'color']]])
		expect(cells({ count: {}, price: { gt: '1', gte: '1' } }))
			.toEqual([['SCHEMA_INVALID', ['rules', 0, 'when', 'count']], ['SCHEMA_INVALID', ['rules', 0, 'when', 'price']]])
		expect(cells({ count: { lt: '1', lte: '2' }, price: { gt: 1 } }))
			.toEqual([['SCHEMA_INVALID', ['rules', 0, 'when', 'count']], ['SCHEMA_INVALID', ['rules', 0, 'when', 'price']]])
		expect(cells({ count: { gte: '1', between: '2' } }))
			.toEqual([['SCHEMA_INVALID', ['rules', 0, 'when', 'count', 'between']]])
		expect(cells({ count: { gt: '0.5', lt: 'x' } }))
			.toEqual([['CELL_INVALID', ['rules', 0, 'when', 'count', 'gt']], ['CELL_INVALID', ['rules', 0, 'when', 'count', 'lt']]])
		expect(cells({ count: { gte: '5', lte: '4' } }))
			.toEqual([['CELL_INVALID', ['rules', 0, 'when', 'count']]])
		expect(cells({ flag: 1, color: null, count: [], price: [['1']] }))
			.toEqual([
				['SCHEMA_INVALID', ['rules', 0, 'when', 'flag']],
				['SCHEMA_INVALID', ['rules', 0, 'when', 'color']],
				['SCHEMA_INVALID', ['rules', 0, 'when', 'count']],
				['SCHEMA_INVALID', ['rules', 0, 'when', 'price', 0]],
			])
		expect(cells({ count: ['1', 'x', { gte: '2' }, { lte: 'y' }] }))
			.toEqual([['CELL_INVALID', ['rules', 0, 'when', 'count', 1]], ['CELL_INVALID', ['rules', 0, 'when', 'count', 3, 'lte']]])
		expect(problems({ inputs, outputs: { y: { type: 'boolean' } }, hitPolicy: 'unique', rules: [], infeasible: [{ id: 'x', when: { color: 'blue' } }, { id: 'y' }] }))
			.toEqual([['CELL_INVALID', ['infeasible', 0, 'when', 'color']], ['SCHEMA_INVALID', ['infeasible', 1, 'when']]])
		// 範圍外的值、空的區間和結尾的零都可以寫：它們只是不會成立（D369；格式文件的 define 錯誤不含範圍）。
		expect(defineDecisionTable({ inputs, outputs: { y: { type: 'boolean' } }, hitPolicy: 'unique', rules: [{ id: 'r', when: { count: ['11', { lt: '0' }, { gte: '3', lt: '3' }, { gt: '3', lt: '4' }], price: '1.250', flag: [true, false], color: ['red'] }, then: { y: true } }] }))
			.toMatchObject({ valid: true, diagnostics: [] })
	})

	it('reports each problem with its code, path and message', () => {
		const full = (table: unknown) => defineDecisionTable(table)
			.diagnostics
			.map(item => [item.code, item.path, item.message, ...(item.related ? [item.related] : [])])
		const base = { inputs: { x: { type: 'boolean' } }, outputs: { y: { type: 'boolean' } }, rules: [] }
		expect(full(1))
			.toEqual([['SCHEMA_INVALID', [], 'Expected an object']])
		expect(full({ inputs: [], outputs: {}, hitPolicy: 'any', rules: {}, infeasible: 1 }))
			.toEqual([
				['SCHEMA_INVALID', ['inputs'], 'Expected an object'],
				['SCHEMA_INVALID', ['outputs'], 'Expected at least one entry'],
				['SCHEMA_INVALID', ['hitPolicy'], 'Expected unique, first or deny-overrides'],
				['SCHEMA_INVALID', ['rules'], 'Expected an array'],
				['SCHEMA_INVALID', ['infeasible'], 'Expected an array'],
			])
		expect(full({ ...base, inputs: { '': { type: 'boolean' }, 'a': 1, 'b': { type: 1 }, 'c': { type: 'decimal', scale: 'x' }, 'd': { type: 'money', currency: 'twd', scale: 0 }, 'e': { type: 'enum', values: ['a', ' '] }, 'f': { type: 'integer', min: '3', max: '2' }, 'g': { type: 'decimal', scale: -1, min: '1' }, 'h': { type: 'integer', min: '0.5' }, 'i': { type: 'boolean', extra: 1 } }, hitPolicy: 'first' }))
			.toEqual([
				['SCHEMA_INVALID', ['inputs', ''], 'Names are non-empty strings'],
				['SCHEMA_INVALID', ['inputs', 'a'], 'Expected a type'],
				['SCHEMA_INVALID', ['inputs', 'b', 'type'], 'Unknown type'],
				['DOMAIN_INVALID', ['inputs', 'c', 'scale'], 'Expected an integer scale from 0 to 18'],
				['DOMAIN_INVALID', ['inputs', 'd', 'currency'], 'Expected an ISO 4217 style currency code such as TWD'],
				['DOMAIN_INVALID', ['inputs', 'e', 'values'], 'Expected distinct, non-blank, single-line enum values'],
				['DOMAIN_INVALID', ['inputs', 'f'], 'min is greater than max'],
				['DOMAIN_INVALID', ['inputs', 'g', 'scale'], 'Expected an integer scale from 0 to 18'],
				['DOMAIN_INVALID', ['inputs', 'h', 'min'], 'Expected a decimal string on the lattice of the type'],
				['SCHEMA_INVALID', ['inputs', 'i', 'extra'], 'Unexpected property'],
			])
		expect(full({ ...base, hitPolicy: 'first', deny: { output: 'z' } }))
			.toEqual([['SCHEMA_INVALID', ['deny'], 'Only deny-overrides takes deny']])
		expect(full({ ...base, hitPolicy: 'deny-overrides' }))
			.toEqual([['SCHEMA_INVALID', ['deny'], 'deny-overrides needs deny']])
		expect(full({ ...base, hitPolicy: 'deny-overrides', deny: { output: 'z', values: 1 } }))
			.toEqual([['OUTPUT_NOT_FOUND', ['deny', 'output'], 'deny.output is not an output of the table'], ['SCHEMA_INVALID', ['deny', 'values'], 'Expected an array']])
		// 名稱是 "1" 的輸出不會被數字 1 引用到。
		expect(full({ ...base, outputs: { 1: { type: 'boolean' } }, hitPolicy: 'deny-overrides', deny: { output: 1, values: ['x'] } }))
			.toEqual([['SCHEMA_INVALID', ['deny', 'output'], 'Expected an output name']])
		// 輸出本身不合法時，不另外檢查 deny 的值。
		expect(full({ ...base, outputs: 1, hitPolicy: 'deny-overrides', deny: { output: 'y', values: ['no'] } }))
			.toEqual([['SCHEMA_INVALID', ['outputs'], 'Expected an object']])
		expect(full({
			inputs: { b: { type: 'boolean' }, e: { type: 'enum', values: ['a'] }, n: { type: 'integer' } },
			outputs: { y: { type: 'boolean' } },
			hitPolicy: 'unique',
			rules: [
				{ id: 'r1', when: { b: 'true', e: true, n: 'x', z: 1 }, then: { y: 'no', w: true } },
				{ id: 'r1', when: { b: { gt: '1' }, e: 'b', n: { gte: '2', lte: '1' } }, then: {} },
				{ id: 5, when: { n: [], b: [[true]], e: null }, then: { y: true } },
				{ id: 'r3', when: { n: { gt: '1', gte: '1', lt: '5' } }, then: { y: true } },
				{ id: 'r4', when: { n: { lt: '1', lte: '2', gt: '0' } }, then: { y: true } },
				{ id: 'r5', when: { n: { gt: '0.5' } }, then: { y: true } },
				{ id: 'r6', when: { n: { between: '1' } }, then: { y: true } },
				{ id: 'r7', when: [], then: [] },
			],
			infeasible: [{ id: 'r3', when: {} }, 2],
		}))
			.toEqual([
				['CELL_INVALID', ['rules', 0, 'when', 'b'], 'A boolean column takes true or false'],
				['CELL_INVALID', ['rules', 0, 'when', 'e'], 'A boolean condition needs a boolean column'],
				['CELL_INVALID', ['rules', 0, 'when', 'n'], 'Expected a decimal string on the lattice of the column'],
				['INPUT_NOT_FOUND', ['rules', 0, 'when', 'z'], 'The column is not an input of the table'],
				['OUTPUT_DOMAIN', ['rules', 0, 'then', 'y'], 'The value is not a member of the output type'],
				['OUTPUT_NOT_FOUND', ['rules', 0, 'then', 'w'], 'The key is not an output of the table'],
				['ID_DUPLICATE', ['rules', 1, 'id'], 'Rules and infeasible combinations need distinct IDs', [['rules', 0, 'id']]],
				['CELL_INVALID', ['rules', 1, 'when', 'b'], 'Intervals need a numeric column'],
				['CELL_INVALID', ['rules', 1, 'when', 'e'], 'The value is not one of the enum values'],
				['CELL_INVALID', ['rules', 1, 'when', 'n'], 'The lower bound is greater than the upper bound'],
				['OUTPUT_MISSING', ['rules', 1, 'then'], 'The rule does not set the output "y"'],
				['SCHEMA_INVALID', ['rules', 2, 'id'], 'Expected a non-empty string'],
				['SCHEMA_INVALID', ['rules', 2, 'when', 'n'], 'A union needs at least one condition'],
				['SCHEMA_INVALID', ['rules', 2, 'when', 'b', 0], 'Expected a value, an interval or an array of them'],
				['SCHEMA_INVALID', ['rules', 2, 'when', 'e'], 'Expected a value, an interval or an array of them'],
				['SCHEMA_INVALID', ['rules', 3, 'when', 'n'], 'An interval has at most one lower bound (gt or gte), at most one upper bound (lt or lte) and at least one of them'],
				['SCHEMA_INVALID', ['rules', 4, 'when', 'n'], 'An interval has at most one lower bound (gt or gte), at most one upper bound (lt or lte) and at least one of them'],
				['CELL_INVALID', ['rules', 5, 'when', 'n', 'gt'], 'Expected a decimal string on the lattice of the column'],
				['SCHEMA_INVALID', ['rules', 6, 'when', 'n', 'between'], 'Unexpected property'],
				['SCHEMA_INVALID', ['rules', 7, 'when'], 'Expected an object'],
				['SCHEMA_INVALID', ['rules', 7, 'then'], 'Expected an object'],
				['ID_DUPLICATE', ['infeasible', 0, 'id'], 'Rules and infeasible combinations need distinct IDs', [['rules', 3, 'id']]],
				['SCHEMA_INVALID', ['infeasible', 1], 'Expected an object'],
			])
	})

	it('checks cells only against valid column types', () => {
		// 型別本身不合法時，引用那一欄的儲存格不另外檢查，也不會因為型別的欄位缺少而出錯。
		expect(problems({
			inputs: { ok: { type: 'boolean' }, m: { type: 'money', currency: 'TWD' }, e: { type: 'enum' }, d: { type: 'decimal', scale: 19 } },
			outputs: { y: { type: 'integer', min: 'x' } },
			hitPolicy: 'unique',
			rules: [{ id: 'r', when: { ok: true, m: { gt: '1' }, e: 'a', d: 'x' }, then: { y: '1' } }],
		}))
			.toEqual([['SCHEMA_INVALID', ['inputs', 'm', 'scale']], ['SCHEMA_INVALID', ['inputs', 'e', 'values']], ['DOMAIN_INVALID', ['inputs', 'd', 'scale']], ['DOMAIN_INVALID', ['outputs', 'y', 'min']]])
	})

	it('returns unverified when the check work budget runs out', () => {
		// 一個 10,000,001 位的數字在快照裡只是一個節點，但每個字元都算工作量，在解析之前就用完預算。
		const huge = '1'.padEnd(10_000_001, '0')
		expect(defineDecisionTable({ inputs: { x: { type: 'integer' } }, outputs: { y: { type: 'boolean' } }, hitPolicy: 'unique', rules: [{ id: 'r', when: { x: huge }, then: { y: true } }] }))
			.toEqual({ valid: false, status: 'unverified', diagnostics: [{ code: 'INSPECTION_LIMIT', severity: 'error', path: [], message: 'Decision table inspection exceeded its resource limit' }] })
		// 字串的長度算進工作量：1,000 個 9 個字元的 enum 值超過 5,000 單位。
		const values = Array.from({ length: 1_000 }, (_, index) => `value${String(index)
			.padStart(4, '0')}`)
		const table = snapshotJson({ inputs: { x: { type: 'enum', values } }, outputs: { y: { type: 'enum', values } }, hitPolicy: 'unique', rules: [{ id: 'r', when: { x: values }, then: { y: values[0] } }] })
		expect(compileTable(table, 5_000))
			.toEqual({ limit: 'Decision table inspection exceeded its resource limit' })
		expect(compileTable(table, 20_000))
			.toEqual({ limit: 'Decision table inspection exceeded its resource limit' })
		expect(compileTable(table, 40_000))
			.toHaveProperty('table')
	})

	it('counts one unit for each node and each character of the strings it checks', () => {
		const limit = { limit: 'Decision table inspection exceeded its resource limit' }
		// 根物件 5 單位（4 個欄位加一）、兩個型別各 2 單位，一共 9。
		const tiny = snapshotJson({ inputs: { x: { type: 'boolean' } }, outputs: { y: { type: 'boolean' } }, hitPolicy: 'unique', rules: [] })
		expect(compileTable(tiny, 9))
			.toHaveProperty('table')
		expect(compileTable(tiny, 8))
			.toEqual(limit)
		// 一個 2,001 個字元的字串出現在 ID、輸出的值、區間的端點或範圍裡，都會用完 1,000 單位；換成短的字串就不會。
		const long = '1'.padEnd(2_001, '0')
		const table = (id: string, then: string, bound: string, min: string) => snapshotJson({ inputs: { x: { type: 'integer', min } }, outputs: { y: { type: 'integer' } }, hitPolicy: 'unique', rules: [{ id, when: { x: { gte: bound } }, then: { y: then } }] })
		expect(compileTable(table('r', '1', '1', '0'), 1_000))
			.toHaveProperty('table')
		const cases: [string, string, string, string][] = [[long, '1', '1', '0'], ['r', long, '1', '0'], ['r', '1', long, '0'], ['r', '1', '1', long]]
		for (const args of cases) {
			expect(compileTable(table(...args), 1_000))
				.toEqual(limit)
		}
	})

	it('reports JSON problems and the inspection limit', () => {
		const cyclic: Record<string, unknown> = { ...payment }
		cyclic.self = cyclic
		expect(defineDecisionTable(cyclic))
			.toMatchObject({ valid: false, status: 'invalid', diagnostics: [{ code: 'JSON_INVALID', path: ['self'] }] })
		expect(defineDecisionTable({ ...payment, rules: Array.from({ length: 200_000 }, () => ({ id: 'r', then: { allowed: true, reason: 'none' } })) }))
			.toMatchObject({ valid: false, status: 'unverified', diagnostics: [{ code: 'INSPECTION_LIMIT', path: [] }] })
	})
})

describe('matchDecisionTable', () => {
	it('returns the matched rules, the deciding rules and the outputs under first', () => {
		const at = (matches: boolean, method: string, total: string) => summary(match(payment, { matches: b(matches), method: e(method), total: m(total) }))
		expect(at(true, 'card', '50000'))
			.toEqual({ status: 'decided', matched: ['accept'], deciding: ['accept'], outputs: { allowed: b(true), reason: e('none') } })
		expect(at(false, 'cashOnDelivery', '20001'))
			.toEqual({ status: 'decided', matched: ['mismatch', 'codLimit', 'accept'], deciding: ['mismatch'], outputs: { allowed: b(false), reason: e('amountMismatch') } })
		expect(at(true, 'cashOnDelivery', '20000'))
			.toEqual({ status: 'decided', matched: ['accept'], deciding: ['accept'], outputs: { allowed: b(true), reason: e('none') } })
		expect(at(true, 'cashOnDelivery', '20001'))
			.toEqual({ status: 'decided', matched: ['codLimit', 'accept'], deciding: ['codLimit'], outputs: { allowed: b(false), reason: e('cashOnDeliveryLimit') } })
		expect(summary(match({ ...payment, rules: payment.rules.slice(0, 2) }, { matches: b(true), method: e('card'), total: m('1') })))
			.toEqual({ status: 'gap', matched: [], deciding: [] })
	})

	const grades = {
		inputs: { score: { type: 'integer', min: '0', max: '100' } },
		outputs: { grade: { type: 'enum', values: ['fail', 'pass', 'merit'] }, note: { type: 'integer' } },
		hitPolicy: 'unique',
		rules: [
			{ id: 'fail', when: { score: { lt: '60' } }, then: { grade: 'fail', note: '0' } },
			{ id: 'pass', when: { score: { gte: '60', lt: '90' } }, then: { grade: 'pass', note: '1' } },
			{ id: 'passAgain', when: { score: ['60', '70'] }, then: { grade: 'pass', note: '1.0' } },
			{ id: 'merit', when: { score: { gte: '85', lte: '95' } }, then: { grade: 'merit', note: '2' } },
		],
	} satisfies DecisionTable

	it('decides under unique only when every matched rule gives the same outputs', () => {
		const at = (score: string) => summary(match(grades, { score: i(score) }))
		expect(at('59'))
			.toEqual({ status: 'decided', matched: ['fail'], deciding: ['fail'], outputs: { grade: e('fail'), note: i('0') } })
		// 重疊但輸出相同（`1` 和 `1.0` 依值相同）不是矛盾。
		expect(at('60'))
			.toEqual({ status: 'decided', matched: ['pass', 'passAgain'], deciding: ['pass', 'passAgain'], outputs: { grade: e('pass'), note: i('1') } })
		expect(at('86'))
			.toEqual({ status: 'contradiction', matched: ['pass', 'merit'], deciding: ['pass', 'merit'] })
		expect(at('96'))
			.toEqual({ status: 'gap', matched: [], deciding: [] })
		expect(at('90'))
			.toEqual({ status: 'decided', matched: ['merit'], deciding: ['merit'], outputs: { grade: e('merit'), note: i('2') } })
	})

	it('looks only at the matched deny rules under deny-overrides, and at all matched rules when none denies', () => {
		const access = {
			inputs: { role: { type: 'enum', values: ['guest', 'member', 'admin'] }, locked: { type: 'boolean' } },
			outputs: { decision: { type: 'enum', values: ['permit', 'deny', 'block'] }, reason: { type: 'enum', values: ['none', 'locked', 'guest'] } },
			hitPolicy: 'deny-overrides',
			deny: { output: 'decision', values: ['deny', 'block'] },
			rules: [
				{ id: 'members', when: { role: ['member', 'admin'] }, then: { decision: 'permit', reason: 'none' } },
				{ id: 'lockedOut', when: { locked: true }, then: { decision: 'deny', reason: 'locked' } },
				{ id: 'noGuests', when: { role: 'guest' }, then: { decision: 'deny', reason: 'guest' } },
				{ id: 'admins', when: { role: 'admin' }, then: { decision: 'permit', reason: 'none' } },
				{ id: 'adminLocked', when: { role: 'admin', locked: true }, then: { decision: 'deny', reason: 'locked' } },
			],
		} satisfies DecisionTable
		const at = (role: string, locked: boolean) => summary(match(access, { role: e(role), locked: b(locked) }))
		expect(at('member', false))
			.toEqual({ status: 'decided', matched: ['members'], deciding: ['members'], outputs: { decision: e('permit'), reason: e('none') } })
		expect(at('admin', false))
			.toEqual({ status: 'decided', matched: ['members', 'admins'], deciding: ['members', 'admins'], outputs: { decision: e('permit'), reason: e('none') } })
		expect(at('member', true))
			.toEqual({ status: 'decided', matched: ['members', 'lockedOut'], deciding: ['lockedOut'], outputs: { decision: e('deny'), reason: e('locked') } })
		expect(at('admin', true))
			.toEqual({ status: 'decided', matched: ['members', 'lockedOut', 'admins', 'adminLocked'], deciding: ['lockedOut', 'adminLocked'], outputs: { decision: e('deny'), reason: e('locked') } })
		// 決定結果的那組 deny 規則輸出不同。
		expect(at('guest', true))
			.toEqual({ status: 'contradiction', matched: ['lockedOut', 'noGuests'], deciding: ['lockedOut', 'noGuests'] })
		expect(summary(match({ ...access, rules: access.rules.slice(0, 1) }, { role: e('guest'), locked: b(false) })))
			.toEqual({ status: 'gap', matched: [], deciding: [] })
		// 沒有 deny 規則命中時，看全部命中的規則。
		const permits = { ...access, rules: [access.rules[0]!, { id: 'blocked', when: { role: 'admin' }, then: { decision: 'permit', reason: 'locked' } }] }
		expect(summary(match(permits, { role: e('admin'), locked: b(false) })))
			.toEqual({ status: 'contradiction', matched: ['members', 'blocked'], deciding: ['members', 'blocked'] })
		// deny 的值依數學上的值比較。
		const numeric = {
			inputs: { x: { type: 'boolean' } },
			outputs: { level: { type: 'decimal', scale: 1 } },
			hitPolicy: 'deny-overrides',
			deny: { output: 'level', values: ['0.50'] },
			rules: [{ id: 'a', then: { level: '1' } }, { id: 'b', when: { x: true }, then: { level: '0.5' } }],
		} satisfies DecisionTable
		expect(summary(match(numeric, { x: b(true) })))
			.toEqual({ status: 'decided', matched: ['a', 'b'], deciding: ['b'], outputs: { level: d('0.5') } })
		expect(summary(match(numeric, { x: b(false) })))
			.toEqual({ status: 'decided', matched: ['a'], deciding: ['a'], outputs: { level: d('1') } })
	})

	it('reasons on the lattice of the column: no value lies between lattice points', () => {
		const table = (scale: number, rules: unknown[]) => ({ inputs: { amount: scale ? { type: 'decimal', scale } : { type: 'integer' } }, outputs: { band: { type: 'integer' } }, hitPolicy: 'unique', rules })
		const split = table(0, [{ id: 'below', when: { amount: { lt: '1000' } }, then: { band: '0' } }, { id: 'above', when: { amount: { gte: '1000' } }, then: { band: '1' } }])
		expect([match(split, { amount: i('999') }).deciding, match(split, { amount: i('1000') }).deciding])
			.toEqual([['below'], ['above']])
		const cents = table(2, [{ id: 'below', when: { amount: { lte: '999' } }, then: { band: '0' } }, { id: 'above', when: { amount: { gte: '1000' } }, then: { band: '1' } }])
		expect(match(cents, { amount: d('999.01') }).status)
			.toBe('gap')
		expect(match(cents, { amount: d('999.00') }).deciding)
			.toEqual(['below'])
		const open = table(1, [{ id: 'inside', when: { amount: { gt: '0.1', lt: '0.3' } }, then: { band: '0' } }])
		expect(['0.1', '0.2', '0.3'].map(value => match(open, { amount: d(value) }).status))
			.toEqual(['gap', 'decided', 'gap'])
	})

	it('matches numeric values by their mathematical value (D369)', () => {
		const table = {
			inputs: { rate: { type: 'decimal', scale: 2 }, count: { type: 'integer' } },
			outputs: { rate: { type: 'decimal', scale: 2 }, count: { type: 'integer' } },
			hitPolicy: 'first',
			rules: [{ id: 'r', when: { rate: '1.50', count: '2' }, then: { rate: '1.50', count: '2.0' } }],
		} satisfies DecisionTable
		for (const inputs of [{ rate: d('1.5'), count: i('2') }, { rate: d('1.500'), count: n('2.0') }, { rate: n('1.50'), count: d('2') }]) {
			expect(summary(match(table, inputs)))
				.toEqual({ status: 'decided', matched: ['r'], deciding: ['r'], outputs: { rate: d('1.5'), count: i('2') } })
		}
		expect(match(table, { rate: i('1'), count: i('2') }).status)
			.toBe('gap')
	})

	it('writes each output as a literal of its type in canonical form (D369)', () => {
		const table = {
			inputs: { x: { type: 'boolean' } },
			outputs: { fee: { type: 'money', currency: 'USD', scale: 2 }, rate: { type: 'decimal', scale: 3 }, count: { type: 'integer', min: '-5' }, level: { type: 'enum', values: ['a', 'b'] }, ok: { type: 'boolean' } },
			hitPolicy: 'unique',
			rules: [{ id: 'r', then: { fee: '10.50', rate: '-0.000', count: '-5.0', level: 'b', ok: false } }],
		} satisfies DecisionTable
		expect(match(table, { x: b(true) }))
			.toMatchObject({ status: 'decided', outputs: { fee: m('10.5', 'USD'), rate: d('0'), count: i('-5'), level: e('b'), ok: b(false) } })
	})

	it('rejects an input inside a declared infeasible combination as outside the domain, naming the combinations (D371)', () => {
		const members = {
			inputs: { role: { type: 'enum', values: ['guest', 'member'] }, level: { type: 'enum', values: ['none', 'silver', 'gold'] } },
			outputs: { discount: { type: 'integer' } },
			hitPolicy: 'unique',
			rules: [{ id: 'gold', when: { level: 'gold' }, then: { discount: '10' } }, { id: 'guest', when: { role: 'guest', level: 'none' }, then: { discount: '0' } }],
			infeasible: [{ id: 'guestGold', when: { role: 'guest', level: 'gold' } }, { id: 'guestLevel', when: { role: 'guest', level: ['silver', 'gold'] } }],
		} satisfies DecisionTable
		const handle = define(members)
		expect(matchDecisionTable(handle, { role: e('guest'), level: e('gold') }))
			.toEqual({ success: false, diagnostics: [{ code: 'INPUT_DOMAIN', severity: 'error', path: ['inputs'], message: 'Input falls in a declared infeasible combination', related: [['infeasible', 0], ['infeasible', 1]], details: { infeasible: ['guestGold', 'guestLevel'] } }] })
		// 沒有規則處理的組合也一樣：在值域之外，不是缺口。
		expect(matchDecisionTable(handle, { role: e('guest'), level: e('silver') }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_DOMAIN', related: [['infeasible', 1]], details: { infeasible: ['guestLevel'] } }] })
		expect(summary(match(members, { role: e('member'), level: e('gold') })))
			.toEqual({ status: 'decided', matched: ['gold'], deciding: ['gold'], outputs: { discount: i('10') } })
		expect(summary(match(members, { role: e('member'), level: e('silver') })))
			.toEqual({ status: 'gap', matched: [], deciding: [] })
		// 數值的不可能的組合也在格點上判斷；範圍檢查先於不可能的組合。
		const zero = { ...payment, infeasible: [{ id: 'zero', when: { total: { lt: '1' } } }] }
		expect(matchDecisionTable(define(zero), { matches: b(true), method: e('card'), total: m('0') }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_DOMAIN', details: { infeasible: ['zero'] } }] })
		expect(matchDecisionTable(define(zero), { matches: b(true), method: e('card'), total: m('-1') }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_DOMAIN', path: ['inputs', 'total'], message: 'Input is outside the declared range' }] })
		expect(match(zero, { matches: b(true), method: e('card'), total: m('1') }).status)
			.toBe('decided')
	})

	it('rejects inputs outside the columns, the types and the ranges', () => {
		const handle = define(payment)
		const failure = (inputs: unknown) => {
			const result = matchDecisionTable(handle, inputs)
			expect(result.success)
				.toBe(false)
			return result.success ? undefined : result.diagnostics.map(item => [item.code, item.path])
		}
		const valid = { matches: b(true), method: e('card'), total: m('10') }
		expect(matchDecisionTable(handle, { ...valid, total: m('-1') }))
			.toEqual({ success: false, diagnostics: [{ code: 'INPUT_DOMAIN', severity: 'error', path: ['inputs', 'total'], message: 'Input is outside the declared range' }] })
		expect(failure({ ...valid, total: m('10', 'USD') }))
			.toEqual([['INPUT_DOMAIN', ['inputs', 'total']]])
		expect(failure({ ...valid, total: m('10.5') }))
			.toEqual([['INPUT_DOMAIN', ['inputs', 'total']]])
		expect(failure({ ...valid, method: e('cash') }))
			.toEqual([['INPUT_DOMAIN', ['inputs', 'method']]])
		expect(failure({ matches: b(true), method: e('card') }))
			.toEqual([['INPUT_DOMAIN', ['inputs', 'total']]])
		expect(failure({ ...valid, extra: b(true) }))
			.toEqual([['INPUT_DOMAIN', ['inputs', 'extra']]])
		expect(failure([]))
			.toEqual([['INPUT_DOMAIN', ['inputs']]])
		expect(failure({ ...valid, total: new Date() }))
			.toEqual([['INPUT_INVALID', ['inputs', 'total']]])
		expect(failure(Array.from({ length: 2_000_000 })))
			.toEqual([['INPUT_INSPECTION_LIMIT', ['inputs']]])
		const upper = define({ inputs: { x: { type: 'integer', max: '5' } }, outputs: { y: { type: 'boolean' } }, hitPolicy: 'unique', rules: [] })
		expect(matchDecisionTable(upper, { x: i('6') }).success)
			.toBe(false)
		expect(matchDecisionTable(upper, { x: i('5') }).success)
			.toBe(true)
		expect(matchDecisionTable(upper, { x: i('-1000') }).success)
			.toBe(true)
	})

	it('requires a handle from defineDecisionTable', () => {
		const handle = define(payment)
		expect(matchDecisionTable({ ...handle }, { matches: b(true), method: e('card'), total: m('1') }))
			.toEqual({ success: false, diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED', severity: 'error', path: [], message: 'Matching requires a validated decision table' }] })
	})
})
