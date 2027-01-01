import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, claimSpace, does, flag, happens, n, NATURAL, not, number, NUMBER, plus, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, failure, field, int, type Json, noun, operation, outcome, predicated, rule, TEXT, yes } from './support/state-model'

// 參數之間差一個數，其中一個存下來再和門檻比（17 §5.1〔共識：D566〕）：關鍵的那一組沒試到時不能說成立。答案照 17 章手推。

vi.setConfig({ testTimeout: 60_000 })
const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const always = (assert: Json): Json => ({ c: { kind: 'invariant', assert } })
const ask = async (spec: readonly SemanticOperation[], claim: Json) => (await claimSpace(cleanup, spec, claim)).ask()
const status = async (spec: readonly SemanticOperation[], claim: Json) => (await ask(spec, claim)).split(' ')[0]
const params = (...keys: readonly string[]) => keys.map(key => noun(key, NATURAL))
/** `go(a, b)`：`when` 成立才做 `x := a`。 */
const go = (when: Json, given: readonly string[] = ['a', 'b'], set: Json = { x: n('a') }) => [...params(...given), number('x', 0), ...does('go', set, { params: given, when })]
const GAP = cmp('eq', n('b'), plus('a', 500))

describe('參數之間差一個固定的數', () => {
	it.each([
		['小於', cmp('lt', n('x'), int(4099))], ['不超過', cmp('lte', n('x'), int(4099))], ['不等於', cmp('neq', n('x'), int(4099))],
		['門檻換成 12', cmp('lt', n('x'), int(12))], ['不大於', not(cmp('gt', n('x'), int(4099)))], ['不是至少', not(cmp('gte', n('x'), int(4099)))],
	])('%s：不成立', async (_, assert) => {
		expect(await status(go(GAP), always(assert))).toBe('fails')
	})

	it('附得出那一次', async () => {
		expect(await ask(go(GAP), always(cmp('lt', n('x'), int(4099))))).toBe('fails go(a=4099 b=4599):done')
	})

	it.each([
		['三個連起來', go(all(GAP, cmp('eq', n('c'), plus('b', 500))), ['a', 'b', 'c'])],
		['另一邊寫加減', go(cmp('eq', cmp('sub', n('b'), n('a')), int(500)))],
		['差乘上去', go(cmp('eq', n('b'), plus(cmp('mul', n('a'), int(2)), 500)))],
		['加起來是固定的數', go(cmp('eq', plus('a', 'b'), int(5000)))],
		['存進去的時候再加', go(GAP, ['a', 'b'], { x: plus('a', 7) })],
		['差是設定', [noun('d', NUMBER, { initial: '500', ...SYSTEM }), ...go(cmp('eq', n('b'), plus('a', 'd')))]],
		['差是另一個參數', go(all(cmp('eq', n('b'), plus('a', 'c')), cmp('gte', n('c'), int(500))), ['a', 'b', 'c'])],
		['差寫在公式裡', [rule('tmp:far', { expression: { formulas: { far: { type: NUMBER, expression: plus('a', 500) } } } }), ...go(cmp('eq', n('b'), { formula: 'far' }))]],
		['差寫在 Predicate 裡', [rule('tmp:near', { expression: { predicates: { near: { predicate: GAP } } } }), ...go({ predicate: 'near' })]],
		['不等式', go(all(cmp('gte', n('b'), plus('a', 500)), cmp('lte', n('b'), plus('a', 501))))],
	] as const)('%s：不成立', async (_, spec) => {
		expect(await status(spec, always(cmp('lt', n('x'), int(4099))))).toBe('fails')
	})

	it('挑的值的限制', async () => {
		const spec = [...params('a', 'b'), number('x', 0), operation('go', [outcome('done', { changes: ['x'], choices: [{ noun: 'tmp:b' }] })], ['a']), effect('tmp:e', 'go', 'done', { x: n('a') }), predicated('choice', 'tmp:l', 'go', 'done', GAP)]
		expect(await status(spec, always(cmp('lt', n('x'), int(4099))))).toBe('fails')
	})

	it('和存下來的差一個數，和清單的欄位差一個數', async () => {
		const stored = [...params('a', 'b'), number('base', 0), number('x', 0), ...does('put', { base: n('b') }, { params: ['b'] }), ...does('go', { x: n('a') }, { params: ['a'], when: cmp('eq', n('base'), plus('a', 500)) })]
		expect(await status(stored, always(cmp('lt', n('x'), int(4099))))).toBe('fails')
		const rows = [
			...params('a', 'b'), noun('id', TEXT), number('x', 0), noun('rows', { type: 'list', identity: 'id', fields: [field('id', TEXT), field('qty', NATURAL)] }, { ...SYSTEM, initial: [] }),
			...does('put', { rows: { edit: { add: [{ record: { id: n('id'), qty: n('b') } }] } } }, { params: ['b'], extra: { choices: [{ noun: 'tmp:id', fresh: true }] } }),
			...does('go', { x: n('a') }, { params: ['a'], when: { op: 'exists', list: 'rows', as: 'r', holds: cmp('eq', { field: 'qty', of: 'r' }, plus('a', 500)) } }),
		]
		expect(await status(rows, always(cmp('lt', n('x'), int(4099))))).toBe('fails')
	})

	it('主張看的是那一次給的值，或改的是別的名詞', async () => {
		expect(await status(go(GAP), { c: { kind: 'absence', after: yes(TRUE), never: happens('go', 'done', { a: int(4099) }) } })).toBe('fails')
		const marked = [...params('a', 'b'), flag('on'), ...does('go', { on: { op: 'if', condition: cmp('gte', n('a'), int(4099)), then: TRUE, else: n('on') } }, { params: ['a', 'b'], when: GAP })]
		expect(await status(marked, always(not(yes(n('on')))))).toBe('fails')
	})

	it('推不到的不說成立', async () => {
		for (const when of [cmp('eq', n('b'), plus(cmp('mul', n('a'), n('a')), 500)), cmp('eq', n('b'), plus(cmp('mul', n('a'), n('c')), 9000))]) {
			expect(await status(go(when, ['a', 'b', 'c']), always(cmp('lt', n('x'), int(4099))))).not.toBe('holds')
		}
	})
})

describe('本來就對的照樣成立', () => {
	it.each([
		['另外擋掉', go(all(GAP, cmp('lt', n('a'), int(4099))))],
		['另外擋掉，寫在另一個參數', go(all(GAP, cmp('lt', n('b'), int(4599))))],
		['參數之間沒有加減', go(all(cmp('lte', n('a'), n('b')), cmp('lt', n('b'), int(4099))))],
	] as const)('%s', async (_, spec) => {
		expect(await status(spec, always(cmp('lt', n('x'), int(4099))))).toBe('holds')
	})
})
