import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import type { ExpressionWorld } from '../src/platform/semantic/expression-world'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { checkOperationInvariant, invariantSubject, withValues, type ConclusionVerdict } from '../src/platform/semantic/operation-conclusions'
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
	return { engine, ids: aliases, verdict, reason: verdict.status === 'incomplete' ? verdict.reason : '' }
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

describe('several effects that set the same noun, of which one has no value (D495, D539)', () => {
	const A = noun('a', range(0, 2))
	const B = noun('b', range(0, 2))
	const also = (key: string, set: Json) => rule(key, { anchors: [{ operationId: 'go', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set }] } })
	/** `node`，但 `b` 是 0 時除以 0。 */
	const unless = (node: unknown) => op('max', node, op('mul', int(0), sixOver(n('b'))))
	const both = (first: Json, second: Json) => [also('one', first), also('two', second)]
	const goes = operation({ changes: ['a'] })

	const OPTIONAL = noun('given', range(0, 2, { optional: true }))
	const ZERO = formula('zero', range(0, 6), op('mul', int(0), sixOver(n('b'))))
	const LINES = noun('lines', { type: 'list', identity: 'id', maxItems: 2, fields: [{ key: 'id', title: 'id', type: range(1, 3) }, { key: 'size', title: 'size', type: range(0, 2) }] })
	const small = { op: 'forall', list: 'lines', as: 'x', holds: atMost({ of: 'x', field: 'size' }, 2) }
	it.each([
		['the operation divides by zero', [A, B, goes], { a: n('b') }, { a: unless(n('b')) }, atMost(n('a'), 2), 'another effect on a divides by zero'],
		['through a formula', [A, B, ZERO, goes], { a: n('b') }, { a: op('max', n('b'), f('zero')) }, atMost(n('a'), 2), 'the formula zero divides by zero'],
		['a value that is not given', [A, B, OPTIONAL, goes], { a: n('b') }, { a: op('max', n('b'), op('mul', int(0), n('given'))) }, atMost(n('a'), 2), 'another effect on a uses a value that is not given (given)'],
		['on a returned noun', [B, noun('back', range(0, 2)), operation({ returns: ['back'] })], { back: n('b') }, { back: unless(n('b')) }, atMost(n('back'), 2), 'another effect on back divides by zero'],
		['a field that both effects set', [B, LINES, operation({ changes: ['lines'] })], { lines: { op: 'map', set: { size: int(1) } } }, { lines: { op: 'map', set: { size: unless(int(1)) } } }, small, 'another effect on lines divides by zero'],
		['a changed item that the other effect removes', [B, LINES, operation({ changes: ['lines'] })], { lines: { edit: { remove: { where: op('lte', n('b'), int(0)) } } } }, { lines: { edit: { change: { set: { size: unless(int(1)) } } } } }, small, 'another effect on lines divides by zero'],
	] as const)('is not proved, in either order: %s', async (_, operations, sound, partial, predicate, why) => {
		for (const [first, second] of [[sound, partial], [partial, sound]] as const) {
			const { verdict, reason } = await checked(...operations, ...both(first, second), kept(predicate))
			expect(verdict).toMatchObject({ status: 'incomplete', certain: true, settled: true })
			expect(reason.replace('the effect on', 'another effect on')).toContain(why)
		}
	})

	it('is not proved when only the third effect has none', async () => {
		expect(await verdictOf(A, B, goes, ...both({ a: n('b') }, { a: op('min', n('b'), int(2)) }), also('three', { a: unless(n('b')) }), kept(atMost(n('a'), 2)))).toMatchObject({ status: 'incomplete', settled: true })
		// 都求得出時照樣是證明。
		expect(await verdictOf(A, B, goes, ...both({ a: n('b') }, { a: op('min', n('b'), int(2)) }), also('three', { a: op('max', n('b'), int(0)) }), kept(atMost(n('a'), 2)))).toEqual({ status: 'proved' })
	})

	it('does not call it a contradiction where another effect has no value, but does where all have one', async () => {
		// 只有 `b` 是 0 時 `a` 變成 0：那裡第二個 `effect` 除以 0，結果沒有答案。
		for (const sets of [[{ a: n('b') }, { a: unless(n('b')) }], [{ a: unless(n('b')) }, { a: n('b') }]] as const) {
			const { verdict, engine, ids } = await checked(A, B, goes, ...both(sets[0], sets[1]), kept(op('gte', n('a'), int(1))))
			expect(verdict).toMatchObject({ status: 'incomplete', settled: true })
			const anchors = (await validate(engine)).filter(item => item.code.startsWith('anchor.'))
			expect(anchors.map(item => item.code)).toEqual(['anchor.invariant_proof_incomplete'])
			expect(anchors[0]!.message).toContain(`"${ids['tmp:b']}":"0"`)
			// `b` 是 2 時兩個都是 2，超過 1。
			expect(await verdictOf(A, B, goes, ...both(sets[0], sets[1]), kept(atMost(n('a'), 1)))).toMatchObject({ status: 'counterexample' })
		}
	})
})

describe('a counterexample while several effects set the same noun', () => {
	const also = (key: string, set: Json) => rule(key, { anchors: [{ operationId: 'go', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set }] } })

	it('is not proved when the violation is only where the other effect has no value, also when the rest is proved', async () => {
		// `some` 宣告 1 到 2：`other` 是 0 時超出範圍，沒有值；其他的證得出來。
		const { verdict } = await checked(COUNT, OTHER, formula('some', range(1, 2), n('other')), operation({ changes: ['count'] }), also('one', { count: n('other') }), also('two', { count: f('some') }), kept(op('gte', n('count'), int(1))))
		expect(verdict).toMatchObject({ status: 'incomplete', certain: true, settled: true })
	})

	it('is not reported where the other effect on the same field of a list has no value', async () => {
		const lines = noun('lines', { type: 'list', maxItems: 2, fields: [{ key: 'size', title: 'size', type: range(0, 2) }] })
		const sets = (value: unknown) => ({ lines: { op: 'map', set: { size: value } } })
		// 只有 `other` 是 0 時改成 0，那裡第二個沒有值。
		const holds = kept({ op: 'forall', list: 'lines', as: 'x', holds: op('gte', { of: 'x', field: 'size' }, int(1)) })
		expect(await verdictOf(OTHER, lines, formula('some', range(1, 2), n('other')), operation({ changes: ['lines'] }), also('one', sets(n('other'))), also('two', sets(f('some'))), holds)).toMatchObject({ status: 'incomplete', settled: true })
	})

	// 3 × `count` + 7 × `other` 是 1,234,567 時 `count` 至少 178,189：第二個 `effect` 的除法在那裡求得出。抽樣碰不到這種組合，只有證明找得到。
	const RARE = [noun('count', range(0, 1_000_000)), noun('next', range(0, 1_000_000)), noun('other', range(0, 100_000)), noun('spare', range(0, 9))]
	const NEXT = op('max', n('next'), op('mul', int(0), sixOver(n('next'))))
	/** `followUp` 取的是哪一個 `effect` 看內容（主張的切片會換 ID），取到有除法的那一個就證不了：`second` 寫成幾種一樣的，看取到 `one` 的。 */
	const rare = async (second: (at: number) => unknown) => {
		const sum = op('add', op('mul', int(3), n('count')), op('mul', int(7), n('other')))
		const found = await Promise.all([1, 2, 3, 4, 5, 6].map(at => checked(...RARE, operation({ changes: ['count'] }), also('one', { count: n('next') }), also('two', { count: second(at) }), kept(op('neq', sum, int(1_234_567))))))
		return found.flatMap(({ verdict, ids }) => verdict.status === 'counterexample' ? [{ found: verdict.found, sum: 3 * Number(verdict.inputs[ids['tmp:next']!]) + 7 * Number(verdict.inputs[ids['tmp:other']!]), spare: Object.hasOwn(verdict.inputs, ids['tmp:spare']!) }] : [])
	}

	it('is still reported when only the proof finds the inputs, and every effect has a value there', async () => {
		expect(await rare(at => op('max', NEXT, op('sub', int(at), int(at))))).toContainEqual({ found: 'proof', sum: 1_234_567, spare: false })
	})

	it('is still reported when only the other effect reads a noun, which the inputs found first do not have', async () => {
		// 補的只有 `spare`，`next` 要維持反例的值。
		expect(await rare(at => ({ op: 'if', condition: op('gte', n('spare'), int(at)), then: NEXT, else: NEXT }))).toContainEqual({ found: 'proof', sum: 1_234_567, spare: true })
	})
})

describe('what is left of a check that was only sampled', () => {
	const counts = (reached: number) => ({ samples: 200, checked: reached, unmet: 200 - reached, discarded: 0, failed: 0, limited: 0 })
	const sampled = (reached: number, size?: number): ConclusionVerdict => ({ status: 'sampled', counts: counts(reached), distinct: reached, ...(size === undefined ? {} : { bounded: { size } }) })
	const after = async (first: ConclusionVerdict, ...asked: readonly ConclusionVerdict[]) => (await withValues({} as ExpressionWorld, { verdict: first, cost: 1 }, { unshown: [] }, asked.map(verdict => async () => ({ verdict, cost: 1 })))).verdict

	it('counts the fewest inputs that any of the questions reached, and the smallest size tried in full', async () => {
		expect(await after(sampled(40, 3), sampled(12, 2))).toEqual(sampled(12, 2))
		expect(await after(sampled(12, 2), sampled(40, 3))).toEqual(sampled(12, 2))
		expect(await after(sampled(40, 3), sampled(30, 3), sampled(11, 1))).toEqual(sampled(11, 1))
		// 沒有每一種都試過的那一題，不能說試過。
		expect(await after(sampled(40, 3), sampled(12))).toEqual(sampled(12))
	})

	it('does not say every input up to a size was tried when one question did not finish', async () => {
		expect(await after(sampled(40, 3), { status: 'incomplete', reason: 'too few' })).toEqual(sampled(40))
		expect(await after(sampled(40, 3), { status: 'incomplete', reason: 'too few' }, sampled(12, 2))).toEqual(sampled(12))
	})

	it('is not finished when the check was proved and one question did not finish, and is only sampled when one is', async () => {
		expect(await after({ status: 'proved' }, sampled(12), { status: 'incomplete', reason: 'too few' })).toMatchObject({ status: 'incomplete', certain: true, settled: true })
		expect(await after({ status: 'proved' }, { status: 'proved' }, sampled(12))).toEqual(sampled(12))
		expect(await after({ status: 'proved' }, { status: 'proved' }, { status: 'proved' })).toEqual({ status: 'proved' })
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
