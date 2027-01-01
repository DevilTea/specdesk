import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, claimSpace, does, FALSE, flag, happens, n, not, SYSTEM, TRUE } from './support/state-claim'
import { cmp, failure, int, type Json, lamp, noun, operation, outcome, predicated, TEXT, yes } from './support/state-model'

// `reachability` 走不到時沒有走法可以附：有 `for` 時，答案帶是哪一組值（docs/plan/state-model.md §3.3）。其他種類的走法自己帶。

vi.setConfig({ testTimeout: 60_000 })
const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const DIGIT = { type: 'integer', min: '1', max: '3' }
/** `set(kind)` 把 `last` 換成 `kind`；`refused` 列的不行。`last` 一開始是 1。 */
const choose = (...refused: readonly number[]): readonly SemanticOperation[] => [
	noun('kind', DIGIT), noun('last', DIGIT, { initial: '1', ...SYSTEM }),
	...does('set', { last: n('kind') }, { params: ['kind'], when: all(yes(TRUE), ...refused.map(value => cmp('neq', n('kind'), int(value)))) }),
]
const SAME = cmp('eq', n('last'), n('kind'))

/** 答案和是哪一組：`answer` 是答案自己帶的，`trace` 是走法帶的。 */
async function asked(spec: readonly SemanticOperation[], claim: Json) {
	const space = await claimSpace(cleanup, spec, { c: claim })
	const answer = space.answer('c')
	if (answer.status !== 'fails') return answer.status
	const show = (values: ReadonlyMap<string, unknown> = new Map()) => [...values].map(([id, value]) => `${space.names([id])[0]}=${String(value)}`)
	return Object.fromEntries([['answer', answer.asked], ['trace', answer.trace?.asked]].flatMap(([from, own]) => own && typeof own === 'object' ? [[from, [...show(own.names), ...show(own.given)].join(' ')]] : []))
}

describe('`reachability` 走不到的那一組', () => {
	const claim = { kind: 'reachability', for: ['kind'], assert: SAME }
	it('只有一組走不到時就是它，好幾組時是最先問到的；沒有走法', async () => {
		expect(await asked(choose(2), claim)).toEqual({ answer: 'kind=2' })
		expect(await asked(choose(3), claim)).toEqual({ answer: 'kind=3' })
		expect(await asked(choose(3, 2), claim)).toEqual({ answer: 'kind=2' })
	})

	it('都走得到就成立；沒有 `for` 時不帶', async () => {
		expect(await asked(choose(), claim)).toBe('holds')
		expect(await asked([flag('on')], { kind: 'reachability', assert: yes(n('on')) })).toEqual({})
	})

	it('主張說的主體也帶，從來沒有建立過也一樣', async () => {
		const account = (...more: readonly SemanticOperation[]) => [noun('acc', TEXT), lamp('account', { per: { nounId: 'tmp:acc' } }), ...more]
		const both = { ...claim, assert: all(SAME, { state: { lifecycleId: 'tmp:account' }, in: ['on'] }) }
		expect(await asked([...choose(2), ...account(operation('register', [failure('taken'), outcome('done', { creates: 'tmp:account', whenExists: 'taken' })], ['acc']))], both)).toEqual({ answer: expect.stringMatching(/^acc=\S+ kind=2$/u) })
		expect(await asked([...choose(), ...account(operation('register', [failure('never'), outcome('done', { creates: 'tmp:account' })], ['acc']), predicated('condition', 'tmp:closed', 'register', 'never', yes(FALSE)))], both)).toEqual({ answer: expect.stringMatching(/^acc=\S+ kind=1$/u) })
	})
})

it('其他種類寫在走法裡', async () => {
	expect(await asked(choose(2), { kind: 'recoverability', for: ['kind'], assert: SAME })).toEqual({ trace: 'kind=2' })
	const [only, start] = [choose(1, 3), cmp('neq', n('kind'), int(1))]
	expect(await asked(only, { kind: 'invariant', for: ['kind'], assert: not(all(SAME, start)) })).toEqual({ trace: 'kind=2' })
	expect(await asked(only, { kind: 'absence', for: ['kind'], after: yes(TRUE), never: happens('set', 'done', { kind: n('kind') }) })).toEqual({ trace: 'kind=2' })
})
