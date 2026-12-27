import { rm } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'

import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { expressionWorkspace, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據：
// - 訊息不露出編譯後的名稱（D463 (2)、D530：狀態寫成 `state of <名稱>` 和狀態的 `key`，和 `effect`、invariant 的訊息相同）；`sampling.inputs` 照舊是重放用的寫法。
// - 訊息說的改法照做之後，不會被別的診斷擋（D515、D524、D530）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
})

type Data = Readonly<Record<string, unknown>>
const int = (value: string) => ({ literal: { type: 'integer', value } })
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const choose = (condition: unknown, then: unknown, otherwise: unknown) => ({ op: 'if', condition, then, else: otherwise })
const noun = (key: string, type: unknown = { type: 'integer', min: '0', max: '9' }): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type } as never })
const rule = (alias: string, data: Data): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } as never })
const FEATURE: SemanticOperation = { op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '下單', summary: '下單。' } }
const LAMP: SemanticOperation = { op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never) as never }
const IS_ON = { state: { lifecycleId: 'tmp:lamp' }, in: ['on'] }

async function workspace(operations: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	await write(engine, [FEATURE, ...operations])
	return withoutLifecycleChecks(await validate(engine)).filter(item => item.kind !== 'information')
}
const COMPILED = /x[\da-f]{32}|lifecycleState[\da-f]/u
const one = (list: readonly ValidationDiagnostic[], code: string) => {
	const found = list.filter(item => item.code === code)
	expect(found.map(item => item.code)).toEqual([code])
	return found[0]!
}

describe('messages with the inputs of a counterexample', () => {
	const NOTE = noun('note', { type: 'integer', min: '0', max: '9', optional: true })
	const ITEMS = noun('items', { type: 'list', maxItems: 2, fields: [{ key: 'at', type: { type: 'integer', min: '0', max: '3' } }, { key: 'size', type: { type: 'integer', min: '0', max: '3' } }] })
	const EARLIEST = { op: 'collect', list: 'items', as: 'item', orderBy: [{ by: { field: 'at', of: 'item' } }], first: true, of: { field: 'size', of: 'item' } }
	const formula = (expression: unknown, type: Data = { type: 'integer', min: '0', max: '9' }) => rule('tmp:r', { expression: { formulas: { total: { type, expression } } } })
	const predicate = (value: unknown) => rule('tmp:r', { expression: { predicates: { fine: { predicate: value } } } })
	const property = (value: Data) => rule('tmp:r', { expression: { properties: { kept: value } } })
	const anchored = (assume: unknown, value: unknown) => rule('tmp:r', { anchors: [{ lifecycleId: 'tmp:lamp', state: 'on', kind: 'invariant', predicate: 'fine', assume }], expression: { predicates: { fine: { predicate: value } } } })
	const STOCK = { noun: 'stock' }
	/** 燈開著時才出錯，所以反例一定讀到狀態。 */
	const whenOn = (then: unknown, otherwise: unknown = int('1')) => choose(IS_ON, then, otherwise)

	it.each<readonly [string, string, readonly SemanticOperation[]]>([
		['a formula outside its range', 'formula.result_out_of_range', [formula(whenOn(int('10')))]],
		['a formula that divides by zero', 'formula.evaluation_failure', [formula({ ...op('div', int('9'), whenOn(int('0'))), scale: 0, rounding: 'down' }, { type: 'integer' })]],
		['a Predicate that reads a value not given', 'formula.value_absent', [NOTE, predicate(op('all', IS_ON, op('gte', { noun: 'note' }, int('1'))))]],
		['a property', 'property.counterexample', [property({ holds: op('not', IS_ON) })]],
		['a property that reads a value not given', 'property.value_absent', [NOTE, property({ holds: op('any', op('not', IS_ON), op('gte', { noun: 'note' }, int('0'))) })]],
		['the assume of an anchor', 'anchor.assume_counterexample', [noun('stock'), anchored(IS_ON, op('gte', STOCK, int('1')))]],
		['an assume that reads a value not given', 'anchor.value_absent', [NOTE, anchored(op('all', IS_ON, op('gte', { noun: 'note' }, int('1'))), op('any', IS_ON, op('not', IS_ON)))]],
	])('shows the state by name: %s', async (_name, code, operations) => {
		const item = one(await workspace([LAMP, ...operations]), code)
		expect(item.message).toContain('"state of lamp":"on"')
		expect(item.message).not.toMatch(COMPILED)
		// 完整的輸入照舊用重放看得懂的名稱。
		expect(Object.keys(item.sampling!.inputs!).some(name => COMPILED.test(name))).toBe(true)
	})

	it('shows both inputs of a property with a follow-up by name', async () => {
		const item = one(await workspace([LAMP, noun('stock'), rule('tmp:r', { expression: { formulas: { shown: { type: { type: 'integer' }, expression: whenOn(STOCK, int('0')) } }, properties: { kept: { followUp: { stock: int('0') }, holds: op('gte', { formula: 'shown', run: 'followUp' }, { formula: 'shown' }) } } } })]), 'property.counterexample')
		expect(item.message.match(/"state of lamp":"on"/gu)).toHaveLength(2)
		expect(item.message).not.toMatch(COMPILED)
	})

	it('shows the state by name when the order of a list is tied', async () => {
		const item = one(await workspace([LAMP, ITEMS, formula(whenOn(EARLIEST, int('0')), { type: 'integer', optional: true })]), 'formula.order_tied')
		expect(item.message).toContain('"state of lamp":"on"')
		expect(item.message).not.toMatch(COMPILED)
	})

	it('shows the enum value of a decision table output as it is written', async () => {
		const table = rule('tmp:t', { decisionTable: { key: 'pay', inputs: ['stock'], outputs: [{ key: 'way', type: { type: 'enum', values: ['card', 'cash'] } }], hitPolicy: 'unique', rules: [{ key: 'some', when: { stock: { gte: '1' } }, then: { way: 'card' } }, { key: 'none', when: { stock: '0' }, then: { way: 'cash' } }] } })
		const item = one(await workspace([noun('stock'), table, formula({ op: 'if', condition: op('eq', { output: 'pay.way' }, { literal: { type: 'enum', value: 'cash' } }), then: int('9'), else: int('0') }, { type: 'integer', min: '0', max: '1' })]), 'formula.result_out_of_range')
		expect(item.message).toContain(':"cash"')
		expect(item.message).not.toMatch(COMPILED)
	})
})

describe('a noun in the changes that another operation returns (D515, D530)', () => {
	const operation = (key: string, extra: Data): SemanticOperation => ({ op: 'create', kind: 'operation', alias: `tmp:${key}`, data: { key, title: key, outcomes: [{ key: 'done', code: `${key}_DONE`, title: '完成', kind: 'success', ...extra }] } as never })
	const effect = (target: string, set: Data) => rule(`tmp:${target}Fx`, { anchors: [{ operationId: target, kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set }] } })
	const reads = (alias: string, value: unknown) => rule(`tmp:${alias}`, { anchors: [{ operationId: 'use', kind: 'invariant', outcome: 'done', predicate: alias }], expression: { predicates: { [alias]: { predicate: value } } } })
	const positive = (key: string) => op('gte', { noun: key }, int('1'))
	const codes = (list: readonly ValidationDiagnostic[]) => list.map(item => `${item.code} ${item.path}`).sort()
	const BASE = [noun('receipt'), noun('stored'), noun('stock')]

	it('does not tell to write an effect, which operation.changes_returned_noun would still refuse', async () => {
		const operations = [...BASE, operation('issue', { returns: ['receipt'] }), effect('issue', { receipt: int('1') }), operation('use', { changes: ['receipt', 'stock'] })]
		const found = await workspace([...operations, reads('one', positive('receipt')), reads('both', op('all', positive('receipt'), positive('stock')))])
		const messages = found.filter(item => item.code === 'anchor.invariant_not_checked').map(item => item.message)
		const [one, both] = messages.sort((a, b) => a.length - b.length)
		expect(messages).toHaveLength(2)
		for (const message of messages) expect(message).toMatch(/Take receipt out of the changes: another operation returns it, for that one call\. There, give another noun an effect with the same expression as the returned one, and read that noun/u)
		expect(one).not.toContain('expression.effects')
		expect(both).toContain('Set stock in expression.effects')
		// 只有真的可以寫 `effect` 的那一個說「沒有寫改成什麼」。
		expect(found.filter(item => item.code === 'operation.change_not_computed').map(item => item.path)).toEqual(['/outcomes/0/changes/1'])
		expect(found.filter(item => item.code === 'operation.changes_returned_noun').map(item => item.path)).toEqual(expect.arrayContaining(['/outcomes/0/changes/0', '/outcomes/0/returns/0']))
		// 以前的說法照做還是被擋。
		clearDerivedIndexCache()
		expect(codes(await workspace([...operations, effect('use', { receipt: int('1'), stock: int('1') }), reads('one', positive('receipt'))]))).toEqual(['operation.changes_returned_noun /outcomes/0/changes/0', 'operation.changes_returned_noun /outcomes/0/returns/0'])
	})

	it('has nothing left to say once the message is followed', async () => {
		expect(await workspace([...BASE, operation('issue', { returns: ['receipt'], changes: ['stored'] }), effect('issue', { receipt: int('1'), stored: int('1') }), operation('use', { changes: ['stock'] }), effect('use', { stock: int('1') }), reads('one', positive('stored'))])).toEqual([])
	})
})
