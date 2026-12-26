import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { mayDivideByZero } from '../src/platform/semantic/expression-check'
import type { LegacyLifecycleInput } from '../src/platform/semantic/lifecycle-import'
import { keyViewOf } from './support/lifecycle-elements'
import { expressionWorkspace, validate, write } from './support/expressions'

// 直接寫在 `effect` 和 `assume` 裡的除法求不出值要提醒（D540；比照 `formula.evaluation_failure`，前提是選得到那個結果的輸入）。
// 預期值照求值的規則手算：`count` 是 0..2，6 除以 `count` 只有在 `count` 是 0 時求不出。

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

type Json = Readonly<Record<string, unknown>>
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const range = (min: number, max: number, more: Json = {}) => ({ type: 'integer', min: String(min), max: String(max), ...more })
const op = (name: string, ...args: readonly unknown[]) => ({ op: name, args })
const n = (key: string) => ({ noun: key })
const COUNT = n('count')
const over = (amount: unknown, divisor: unknown) => ({ op: 'div', args: [amount, divisor], scale: 0, rounding: 'floor' })
const SHARE = over(int(6), COUNT)
const some = op('gte', COUNT, int(1))
const guarded = (value: unknown) => ({ op: 'if', condition: some, then: value, else: int(0) })

const noun = (key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type } } as SemanticOperation)
const rule = (key: string, data: Json): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${key}`, data: { parent: 'tmp:f', statement: `${key}。`, ...data } } as SemanticOperation)
const operation = (changes: readonly string[]): SemanticOperation => ({ op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: 'go', outcomes: [{ key: 'refused', code: 'REFUSED', title: 'refused', kind: 'failure' }, { key: 'done', code: 'DONE', title: 'done', kind: 'success', changes }] } } as SemanticOperation)
const effect = (set: Json) => rule('effect', { anchors: [{ operationId: 'go', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set }] } })
const requires = (predicate: unknown) => rule('requires', { anchors: [{ operationId: 'go', kind: 'condition', outcome: 'refused', predicate: 'requires' }], expression: { predicates: { requires: { predicate } } } })
const shareFormula = rule('shareRule', { expression: { formulas: { share: { type: range(0, 6), expression: SHARE } } } })
const LINES = noun('lines', { type: 'list', identity: 'line', maxItems: 2, fields: [{ key: 'line', title: 'line', type: range(1, 9) }, { key: 'amount', title: 'amount', type: range(0, 6) }, { key: 'parts', title: 'parts', type: range(0, 2) }] })

/** 在 `tmp:<alias>` 上的建議性診斷。 */
async function found(alias: string, ...operations: readonly SemanticOperation[]) {
	const { list, ...rest } = await checked(alias, ...operations)
	expect(list.filter(item => item.level === 'error')).toEqual([])
	return { list, ...rest }
}
/** 同上，內容有錯也可以。 */
async function checked(alias: string, ...operations: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '分組', summary: '分組。' } } as SemanticOperation, noun('count', range(0, 2)), noun('last', range(0, 6)), ...operations])
	const list = await validate(engine)
	return { list, own: list.filter(item => item.node === aliases[`tmp:${alias}`] && item.level === 'advisory'), ids: aliases }
}
const codes = (items: readonly { code: string }[]) => items.map(item => item.code)

describe('a division written directly in an effect (D540)', () => {
	it('is reported with an input that selects the outcome, as unfinished and not blocking', async () => {
		const { own, ids } = await found('effect', operation(['last']), effect({ last: SHARE }))
		expect(own.map(item => [item.code, item.kind, item.level, item.path])).toEqual([['effect.evaluation_failure', 'unfinished', 'advisory', '/expression/effects/0']])
		expect(own[0]!.sampling).toMatchObject({ claim: 'effect', inputs: { [ids['tmp:count']!]: '0' } })
		expect(own[0]!.message).toContain('For inputs that select the outcome done, evaluating this effect fails: it divides by zero for')
		expect(own[0]!.target).toBeDefined()
	})

	it.each([
		['in a branch that is taken', ['last'], { last: { op: 'if', condition: some, then: int(1), else: SHARE } }],
		['by a noun that is always zero in part of the inputs', ['last'], { last: op('min', over(int(6), op('sub', COUNT, int(1))), int(6)) }],
		['in one of two nouns', ['last', 'count'], { count: int(1), last: SHARE }],
	])('is reported %s', async (_, changes, set) => {
		expect(codes((await found('effect', operation(changes), effect(set))).own)).toContain('effect.evaluation_failure')
	})

	it.each([
		['a field of every item', { lines: { op: 'map', set: { amount: over(int(6), { field: 'parts' }) } } }],
		['which items are removed', { lines: { edit: { remove: { where: op('gt', over(int(6), { field: 'parts' }), int(3)) } } } }],
		['a value an item is changed to', { lines: { edit: { change: { set: { amount: over(int(6), { field: 'parts' }) } } } } }],
		['a field of an item that is added', { lines: { edit: { add: [{ record: { line: int(9), amount: SHARE, parts: int(1) } }] } } }],
	])('is reported in a change of a list: %s', async (_, set) => {
		expect(codes((await found('effect', LINES, operation(['lines']), effect(set))).own)).toContain('effect.evaluation_failure')
	})

	it.each([
		['a condition refuses those inputs', [operation(['last']), requires(some), effect({ last: SHARE })]],
		['the effect tests the divisor first', [operation(['last']), effect({ last: guarded(SHARE) })]],
		['the divisor is a fixed number', [operation(['last']), effect({ last: over(COUNT, int(2)) })]],
		['the divisor is never zero', [noun('groups', range(1, 3)), operation(['last']), effect({ last: over(int(6), n('groups')) })]],
	])('is not reported when %s', async (_, operations) => {
		expect((await found('effect', ...operations)).own).toEqual([])
	})

	it('is not settled when only inputs that may select the outcome fail', async () => {
		// 兩個成功結果，沒有決策表決定是哪一個：不知道選到的是不是 done。
		const undecided = { op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: 'go', outcomes: [{ key: 'done', code: 'DONE', title: 'done', kind: 'success', changes: ['last'] }, { key: 'other', code: 'OTHER', title: 'other', kind: 'success' }] } } as SemanticOperation
		const { own } = await found('effect', undecided, effect({ last: SHARE }))
		expect(own.map(item => [item.code, item.kind])).toEqual([['effect.value_check_incomplete', 'checkIncomplete']])
		expect(own[0]!.message).toContain('no decision table decides between the success outcomes')
		expect(own[0]!.message).toContain('it divides by zero for')
		expect((await found('effect', undecided, effect({ last: guarded(SHARE) }))).own).toEqual([])
	})

	it('is not settled, once, when it is not known which inputs select the outcome', async () => {
		// 條件讀操作回傳的名詞（另外報錯）：前提算不出來。證明了每一組合法的輸入都求得出時才算查完。
		const returns = { op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: 'go', outcomes: [{ key: 'refused', code: 'REFUSED', title: 'refused', kind: 'failure' }, { key: 'done', code: 'DONE', title: 'done', kind: 'success', changes: ['last'], returns: ['token'] }] } } as SemanticOperation
		const base = [noun('token', range(0, 2)), noun('spare', range(0, 2, { optional: true })), returns, requires(op('gte', n('token'), int(1)))]
		const notSettled = [['effect.value_check_incomplete', 'checkIncomplete']]
		const kinds = async (value: unknown) => (await checked('effect', ...base, effect({ last: value }))).own.filter(item => item.code.startsWith('effect.') && !item.code.startsWith('effect.result_')).map(item => [item.code, item.level === 'advisory' && item.kind])
		expect(await kinds(SHARE)).toEqual(notSettled)
		expect(await kinds(over(COUNT, op('max', int(2), int(1))))).toEqual([])
		// `count` 是 0 時先除以 0，看不出後面會不會讀到沒有給的 `spare`，那一題也沒有查完：只列一筆。
		expect(await kinds(op('min', SHARE, { op: 'if', condition: some, then: int(1), else: n('spare') }))).toEqual(notSettled)
	})

	it('leaves a formula to report itself', async () => {
		const only = await found('effect', shareFormula, operation(['last']), effect({ last: { formula: 'share' } }))
		expect(only.own).toEqual([])
		expect(codes(only.list)).toContain('formula.evaluation_failure')
		// 自己也寫了一個除法時，寫的順序不影響報不報。
		const parts = noun('parts', range(0, 2))
		const [theirs, ours] = [{ formula: 'share' }, over(int(6), n('parts'))]
		for (const args of [[theirs, ours], [ours, theirs]]) {
			const { own, ids } = await found('effect', shareFormula, parts, operation(['last']), effect({ last: op('min', ...args) }))
			expect(codes(own)).toEqual(['effect.evaluation_failure'])
			expect(own[0]!.sampling!.inputs).toMatchObject({ [ids['tmp:parts']!]: '0' })
		}
		// 自己的除法沒有問題時，不因為公式的多報。
		const fine = await found('effect', shareFormula, parts, operation(['last']), requires(op('gte', n('parts'), int(1))), effect({ last: op('min', theirs, ours) }))
		expect(fine.own).toEqual([])
	})

	it('reports a missing value on its own, and the division too when it is met first', async () => {
		const spare = noun('spare', range(0, 2, { optional: true }))
		const absent = await found('effect', spare, operation(['last']), effect({ last: over(int(6), op('add', n('spare'), int(1))) }))
		expect(codes(absent.own)).toEqual(['effect.value_absent'])
		const both = await found('effect', spare, operation(['last']), effect({ last: op('min', SHARE, op('add', n('spare'), int(1))) }))
		expect(codes(both.own)).toEqual(expect.arrayContaining(['effect.evaluation_failure', 'effect.value_absent']))
	})
})

describe('a division written directly in an assume (D540)', () => {
	const property = (assume: unknown) => rule('p', { expression: { properties: { p: { assume, holds: op('lte', COUNT, int(2)) } } } })
	const enough = op('gte', SHARE, int(3))

	it('is reported for a property, because those inputs are left out without a word', async () => {
		const { own, ids } = await found('p', property(enough))
		expect(own.map(item => [item.code, item.kind])).toEqual([['property.evaluation_failure', 'unfinished']])
		expect(own[0]!.sampling).toMatchObject({ claim: 'property', inputs: { [ids['tmp:count']!]: '0' } })
		expect(own[0]!.message).toContain('it divides by zero')
		expect((await found('p', property(op('all', some, enough)))).own).toEqual([])
		// 公式自己報。
		const other = await found('p', shareFormula, property(op('gte', { formula: 'share' }, int(3))))
		expect(other.own).toEqual([])
		expect(codes(other.list)).toContain('formula.evaluation_failure')
	})

	it('is reported with its own inputs when a formula that fails is met first, and not for that formula', async () => {
		const parts = noun('parts', range(0, 2))
		const [theirs, ours] = [op('gte', { formula: 'share' }, int(3)), op('gte', over(int(6), n('parts')), int(3))]
		for (const args of [[theirs, ours], [ours, theirs]]) {
			const { own, ids } = await found('p', shareFormula, parts, property(op('all', ...args)))
			expect(codes(own)).toEqual(['property.evaluation_failure'])
			expect(own[0]!.sampling!.inputs).toMatchObject({ [ids['tmp:parts']!]: '0' })
		}
		// 自己的除法有先排除 0：求不出的只有公式，它自己報。
		const safe = op('all', op('gte', n('parts'), int(1)), theirs, ours)
		expect((await found('p', shareFormula, parts, property(safe))).own).toEqual([])
	})

	it('is reported for an anchor', async () => {
		const LAMP: LegacyLifecycleInput = { subject: { title: '燈', summary: '燈。' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } }, events: {} }
		const anchored = (assume: unknown) => [{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf(LAMP) } as SemanticOperation, rule('inv', { anchors: [{ lifecycleId: 'tmp:lamp', state: 'on', kind: 'invariant', predicate: 'small', assume }], expression: { predicates: { small: { predicate: op('lte', COUNT, int(2)) } } } })]
		const { own } = await found('inv', ...anchored(enough))
		expect(own.map(item => [item.code, item.kind, item.path]).filter(([code]) => code !== 'anchor.sampling_incomplete')).toEqual([['anchor.evaluation_failure', 'unfinished', '/anchors/0/assume']])
		expect(codes((await found('inv', ...anchored(op('all', some, enough)))).own)).not.toContain('anchor.evaluation_failure')
	})
})

describe('places that already report it', () => {
	it('is a Predicate, also one that limits what the system picks', async () => {
		const picks = [
			{ op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: 'go', outcomes: [{ key: 'done', code: 'DONE', title: 'done', kind: 'success', choices: ['last'] }] } } as SemanticOperation,
			rule('limit', { anchors: [{ operationId: 'go', kind: 'choice', outcome: 'done', predicate: 'limit' }], expression: { predicates: { limit: { predicate: op('lte', n('last'), SHARE) } } } }),
		]
		expect(codes((await found('limit', ...picks)).own)).toContain('formula.evaluation_failure')
	})
})

it('asks only for a divisor that is not a fixed number', () => {
	expect([SHARE, over(int(6), int(2)), { set: { a: [guarded(SHARE)] } }, op('mul', COUNT, COUNT), over(SHARE, int(2)), undefined].map(mayDivideByZero)).toEqual([true, false, true, false, true, false])
})
