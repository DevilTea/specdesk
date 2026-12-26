import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { checkOperationInvariant, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { expressionWorkspace, indexOf, validate, write } from './support/expressions'

// 操作後的 invariant 求不出值。驗收依據是 D495 (1)（求不出的輸入是檢查沒有完成，不算證明）和 D360（證不出、抽樣也沒有找到的，只標抽樣通過）：
// 性質的證明只說「求得出值時成立」，公式宣告的範圍又可以直接用，所以操作後每一組都除以 0 時原本照樣是「已證明」。

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

type Json = Readonly<Record<string, unknown>>
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const range = (min: number, max: number, more: Json = {}) => ({ type: 'integer', min: String(min), max: String(max), ...more })
const n = (key: string) => ({ noun: key })
const f = (key: string) => ({ formula: key })
const op = (name: string, ...args: readonly unknown[]) => ({ op: name, args })
const atMost = (node: unknown, value: number) => op('lte', node, int(value))
/** 6 除以 `node`，捨去小數。 */
const sixOver = (node: unknown) => ({ op: 'div', args: [int(6), node], scale: 0, rounding: 'floor' })

const noun = (key: string, type: unknown, more: Json = {}): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type, ...more } } as SemanticOperation)
const rule = (key: string, data: Json): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${key}`, data: { parent: 'tmp:f', statement: `${key}。`, ...data } } as SemanticOperation)
const formula = (key: string, type: unknown, expression: unknown) => rule(`${key}Rule`, { expression: { formulas: { [key]: { type, expression } } } })
const FEATURE = { op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '分組', summary: '分組。' } } as SemanticOperation
/** 只有一個結果 `done` 的操作。 */
const operation = (outcome: Json, params: readonly string[] = []): SemanticOperation => ({ op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: 'go', ...(params.length > 0 ? { params } : {}), outcomes: [{ key: 'done', code: 'DONE', title: 'done', kind: 'success', ...outcome }] } } as SemanticOperation)
const effect = (set: Json) => rule('effect', { anchors: [{ operationId: 'go', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set }] } })
const kept = (predicate: unknown) => rule('kept', { anchors: [{ operationId: 'go', kind: 'invariant', outcome: 'done', predicate: 'kept' }], expression: { predicates: { kept: { predicate } } } })
/** 前提：`predicate` 不成立時是另一個結果。 */
const requires = (key: string, predicate: unknown) => rule(key, { anchors: [{ operationId: 'go', kind: 'condition', outcome: 'refused', predicate: key }], expression: { predicates: { [key]: { predicate } } } })

const COUNT = noun('count', range(0, 2))
const OTHER = noun('other', range(0, 2))
/** 每組幾個人；沒有組數時除以 0。 */
const SHARE = formula('share', range(0, 6), sixOver(n('count')))

async function checked(...operations: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [FEATURE, ...operations])
	const index = await indexOf(engine)
	const world = indexWorld(index)
	const { verdict } = await checkOperationInvariant(world, invariantSubject(world, aliases['tmp:kept']!, 0)!, indexLifecycleResolver(index))
	return { engine, verdict, reason: verdict.status === 'incomplete' ? verdict.reason : '' }
}
const verdictOf = async (...operations: readonly SemanticOperation[]) => (await checked(...operations)).verdict

describe('an invariant that has no value after the outcome', () => {
	it.each([
		['a formula divides by zero for every input', [COUNT, SHARE, operation({ changes: ['count'] }), effect({ count: int(0) }), kept(atMost(f('share'), 6))], 'the formula share divides by zero'],
		['a formula divides by zero for some inputs', [COUNT, OTHER, SHARE, operation({ changes: ['count'] }), effect({ count: n('other') }), kept(atMost(f('share'), 6))], 'the formula share divides by zero'],
		['a formula leaves its declared range', [COUNT, OTHER, formula('gap', range(0, 3), op('sub', n('other'), n('count'))), operation({ changes: ['count'] }), effect({ count: int(2) }), kept(atMost(f('gap'), 2))], 'the formula gap is outside its declared range'],
		['the Predicate itself divides by zero', [COUNT, OTHER, operation({ changes: ['count'] }), effect({ count: n('other') }), kept(atMost(sixOver(n('count')), 6))], 'the Predicate kept divides by zero'],
		['an optional noun is left without a value', [noun('limit', range(0, 2, { optional: true })), noun('given', range(0, 2, { optional: true })), operation({ changes: ['limit'] }), effect({ limit: n('given') }), kept(atMost(n('limit'), 2))], 'the Predicate kept uses a value that is not given (limit)'],
		['a sum over a changed list leaves its range', [noun('lines', { type: 'list', maxItems: 2, fields: [{ key: 'amount', title: 'amount', type: range(0, 3) }] }), formula('total', range(0, 4), { op: 'sum', list: 'lines', of: { field: 'amount' } }), operation({ changes: ['lines'] }), effect({ lines: { op: 'map', set: { amount: int(3) } } }), kept(atMost(f('total'), 4))], 'the formula total is outside its declared range'],
		['a noun computed by such a formula', [COUNT, SHARE, noun('shown', range(0, 6), { definedBy: f('share') }), operation({ changes: ['count'] }), effect({ count: int(0) }), kept(atMost(n('shown'), 6))], 'the formula share divides by zero'],
		['a formula reads what the operation returns', [COUNT, noun('groups', range(0, 2)), formula('each', range(0, 6), sixOver(n('groups'))), operation({ returns: ['groups'] }), effect({ groups: n('count') }), kept(atMost(f('each'), 6))], 'the formula each divides by zero'],
		['a returned noun is computed by such a formula, and nothing changes', [COUNT, SHARE, noun('shown', range(0, 6), { definedBy: f('share') }), operation({ returns: ['shown'] }), kept(atMost(n('shown'), 6))], 'the formula share divides by zero'],
		['the effect itself has no value', [COUNT, OTHER, SHARE, noun('last', range(0, 6)), operation({ changes: ['last'] }), effect({ last: f('share') }), kept(atMost(n('last'), 6))], 'the formula share divides by zero'],
	] as const)('is not proved: %s', async (_, operations, why) => {
		const { verdict, reason, engine } = await checked(...operations)
		// 求得出的輸入都查完了，沒有反例；沒有完成的只有求不出的。
		expect(verdict).toMatchObject({ status: 'incomplete', certain: true })
		expect(reason).toContain(why)
		expect((await validate(engine)).filter(item => item.code.startsWith('anchor.')).map(item => [item.code, item.level === 'advisory' && item.kind])).toEqual([['anchor.invariant_proof_incomplete', 'checkIncomplete']])
	})

	it('still reports a counterexample when another input gives one', async () => {
		// `other` 是 0 時除以 0，是 1 時每組 6 個人，超過 5。
		expect(await verdictOf(COUNT, OTHER, SHARE, operation({ changes: ['count'] }), effect({ count: n('other') }), kept(atMost(f('share'), 5)))).toMatchObject({ status: 'counterexample' })
	})
})

describe('an invariant that always has a value after the outcome', () => {
	it.each([
		['the effect gives a value the formula accepts', [COUNT, SHARE, operation({ changes: ['count'] }), effect({ count: int(1) }), kept(atMost(f('share'), 6))]],
		['a condition rules out the inputs without a value', [COUNT, OTHER, SHARE, { ...operation({ changes: ['count'] }), data: { key: 'go', title: 'go', outcomes: [{ key: 'refused', code: 'REFUSED', title: 'refused', kind: 'failure' }, { key: 'done', code: 'DONE', title: 'done', kind: 'success', changes: ['count'] }] } } as SemanticOperation, requires('some', op('gte', n('other'), int(1))), effect({ count: op('max', n('other'), int(1)) }), kept(atMost(f('share'), 6))]],
		['the Predicate asks for the value first', [noun('limit', range(0, 2, { optional: true })), noun('given', range(0, 2, { optional: true })), operation({ changes: ['limit'] }), effect({ limit: n('given') }), kept(op('any', op('not', op('isPresent', n('limit'))), atMost(n('limit'), 2)))]],
	] as const)('is proved: %s', async (_, operations) => {
		expect(await verdictOf(...operations)).toEqual({ status: 'proved' })
	})

	it('does not count inputs that had no value before the operation', async () => {
		// `count` 沒有改：它是 0 時操作前就求不出值，由公式自己報。除以名詞的公式證不出一直有值，所以是抽樣通過。
		const { verdict, engine } = await checked(COUNT, OTHER, SHARE, operation({ changes: ['other'] }), effect({ other: int(0) }), kept(op('lte', n('other'), f('share'))))
		expect(verdict).toMatchObject({ status: 'sampled' })
		expect((await validate(engine)).map(item => item.code)).toContain('formula.evaluation_failure')
		expect((await validate(engine)).filter(item => item.code.startsWith('anchor.'))).toEqual([])
	})

	it('does not ask again when the outcome changes nothing the invariant reads', async () => {
		// 操作後的值就是操作前的值，而前提已經說操作前成立，也就求得出值：`count` 是 0 時由公式自己報。
		const { verdict, engine } = await checked(COUNT, SHARE, operation({}), kept(atMost(f('share'), 6)))
		expect(verdict).toEqual({ status: 'proved' })
		expect((await validate(engine)).map(item => item.code)).toContain('formula.evaluation_failure')
	})

	it('asks when nothing is assumed before the operation, because the Predicate reads only the params of the call (D521, D539)', async () => {
		// `less` 是 `count` 減 1，`count` 是 0 時超出範圍。
		const LESS = formula('less', range(0, 1), op('sub', n('count'), int(1)))
		const holds = kept(atMost(f('less'), 1))
		const { verdict, reason } = await checked(COUNT, LESS, operation({}, ['count']), holds)
		expect(verdict).toMatchObject({ status: 'incomplete', certain: true, settled: true })
		expect(reason).toContain('the formula less is outside its declared range')
		// 條件排除了那一組時照樣是證明。
		const guarded = { ...operation({}, ['count']), data: { key: 'go', title: 'go', params: ['count'], outcomes: [{ key: 'refused', code: 'REFUSED', title: 'refused', kind: 'failure' }, { key: 'done', code: 'DONE', title: 'done', kind: 'success' }] } } as SemanticOperation
		expect(await verdictOf(COUNT, LESS, guarded, requires('some', op('gte', n('count'), int(1))), holds)).toEqual({ status: 'proved' })
		// 同一個參數、別的結果會改它：算存著的資料，前提有「操作前成立」。
		const stored = { ...guarded, data: { key: 'go', title: 'go', params: ['count'], outcomes: [{ key: 'refused', code: 'REFUSED', title: 'refused', kind: 'failure', changes: ['count'] }, { key: 'done', code: 'DONE', title: 'done', kind: 'success' }] } } as SemanticOperation
		expect(await verdictOf(COUNT, OTHER, LESS, stored, requires('small', atMost(n('other'), 1)), holds)).toEqual({ status: 'proved' })
	})

	it('has no result when no input satisfies the premise, also when only trying every input shows that (D539)', async () => {
		const go = { op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: 'go', outcomes: [{ key: 'refused', code: 'REFUSED', title: 'refused', kind: 'failure' }, { key: 'done', code: 'DONE', title: 'done', kind: 'success', changes: ['count'] }] } } as SemanticOperation
		// 兩個 0..2 的整數相乘不會是 3：不是線性的，證明層看不出來。操作後的 `gap` 是 `other` 的平方，2 時超出範圍。
		const gap = formula('gap', range(0, 3), op('mul', n('count'), n('other')))
		expect(await verdictOf(COUNT, OTHER, gap, go, requires('three', op('eq', op('mul', n('count'), n('other')), int(3))), effect({ count: n('other') }), kept(atMost(f('gap'), 3)))).toEqual({ status: 'vacuous' })
	})

	it('is proved although the conditions multiply nouns, when the Predicate has a value for every valid input', async () => {
		const outcomes = [{ key: 'refused', code: 'REFUSED', title: 'refused', kind: 'failure' }, { key: 'done', code: 'DONE', title: 'done', kind: 'success', changes: ['count'] }]
		const go = { op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: 'go', outcomes } } as SemanticOperation
		expect(await verdictOf(COUNT, OTHER, go, requires('product', atMost(op('mul', n('count'), n('other')), 3)), effect({ count: { op: 'if', condition: op('gt', n('count'), int(0)), then: op('sub', n('count'), int(1)), else: int(0) } }), kept(atMost(n('count'), 2)))).toEqual({ status: 'proved' })
	})

	it('is only sampled when neither a proof nor an input without a value is found', async () => {
		// 相乘的前提讓 `gap` 一直在範圍裡；證明層看不出來，抽樣也找不到例外。
		const outcomes = [{ key: 'refused', code: 'REFUSED', title: 'refused', kind: 'failure' }, { key: 'done', code: 'DONE', title: 'done', kind: 'success', changes: ['count'] }]
		const go = { op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: 'go', outcomes } } as SemanticOperation
		const wide = [noun('count', range(0, 20)), noun('other', range(0, 20))]
		const gap = formula('gap', range(0, 400), op('sub', op('mul', n('count'), n('count')), n('count')))
		expect(await verdictOf(...wide, go, gap, requires('any', atMost(n('other'), 19)), effect({ count: n('other') }), kept(atMost(f('gap'), 400)))).toMatchObject({ status: 'sampled' })
	})
})
