import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { claimSpace, does, flag, n, NATURAL, NUMBER, SYSTEM, TRUE } from './support/state-claim'
import { field, type Json, noun, TEXT, yes } from './support/state-model'

// 挑的值存進型別比較窄的名詞（17 §1.5）：挑到放不下的那幾個，之後什麼都不知道，不能說成立。答案照 17 章手推。

vi.setConfig({ testTimeout: 60_000 })
const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const present = (key: string): Json => ({ op: 'isPresent', args: [n(key)] })
const absent = (key: string): Json => ({ op: 'not', args: [present(key)] })
const CLAIMS = { always: { kind: 'invariant', assert: present('last') }, never: { kind: 'absence', after: absent('last'), never: absent('last') }, after: { kind: 'absence', after: yes(TRUE), never: absent('last') } }
/** `save` 挑 `a`（或由參數給），做 `last := a`。 */
const save = (from: Json, into: Json, initial: string, { fresh = true, param = false } = {}): readonly SemanticOperation[] => [
	noun('a', from), noun('last', into, { initial, ...SYSTEM }),
	...does('save', { last: n('a') }, param ? { params: ['a'] } : { extra: { choices: [{ noun: 'tmp:a', ...fresh ? { fresh } : {} }] } }),
]
const from = (min: number, max?: number): Json => ({ type: 'integer', min: String(min), ...max === undefined ? {} : { max: String(max) } })
const asks = async (spec: readonly SemanticOperation[]) => {
	const space = await claimSpace(cleanup, spec, CLAIMS)
	return Object.keys(CLAIMS).map(key => space.ask(key))
}
/** 照數字處理的還有試的值用完。 */
const OUTSIDE = expect.stringMatching(/^undecided (?:fresh_not_exhausted\(save done a\), )?value_out_of_type\(save done last\)$/u)

describe('挑的值放不進要存的名詞：沒有查完', () => {
	it.each([
		['`fresh` 挑的整數，下限比較高', save(NATURAL, from(3), '5')],
		['參數（對照）', save(NATURAL, from(3), '5', { param: true })],
		['不是 `fresh` 的挑值', save(NATURAL, from(3), '5', { fresh: false })],
		['上限比較低', save(NUMBER, { type: 'integer', max: '5000000' }, '5')],
		['上下限都有', save(NATURAL, from(3, 9), '5')],
		['一個只有下限，一個只有上限', save(NATURAL, { type: 'integer', max: '5000000' }, '5')],
		['文字的長度比較短', save(TEXT, { ...TEXT, maxLength: 3 }, 'ab')],
		['文字的樣式比較窄', save(TEXT, { ...TEXT, pattern: '[a-z]+' }, 'ab')],
		['文字的長度比較短，挑的也有限制', save({ ...TEXT, maxLength: 40 }, { ...TEXT, maxLength: 30 }, 'ab')],
	])('%s', async (_, spec) => {
		expect(await asks(spec)).toEqual([OUTSIDE, OUTSIDE, OUTSIDE])
	})

	it('存進清單的欄位', async () => {
		const rows = (type: Json) => [
			noun('a', NATURAL), noun('last', NATURAL, { initial: '5', ...SYSTEM }), flag('on'),
			noun('rows', { type: 'list', identity: 'id', fields: [field('id', type)] }, { ...SYSTEM, initial: [] }),
			...does('save', { last: n('a'), rows: { edit: { add: [{ record: { id: n('a') } }] } } }, { extra: { choices: [{ noun: 'tmp:a', fresh: true }] } }),
		]
		for (const answer of await asks(rows(from(3)))) expect(answer).toMatch(/^undecided .*value_out_of_type\(save done rows\)/u)
		for (const answer of await asks(rows(NATURAL))) expect(answer).toMatch(/^holds/u)
	})

	it('隔一個名詞再存', async () => {
		const spec = [...save(NATURAL, NATURAL, '5'), noun('kept', from(3), { initial: '5', ...SYSTEM }), ...does('keep', { kept: n('last') })]
		const space = await claimSpace(cleanup, spec, { c: { kind: 'invariant', assert: present('kept') } })
		expect(space.ask()).toBe('undecided value_out_of_type(keep done kept)')
	})
})

it('放得下的照樣成立', async () => {
	for (const spec of [save(NATURAL, NATURAL, '5'), save(from(3), NATURAL, '5'), save({ ...TEXT, maxLength: 30 }, { ...TEXT, maxLength: 40 }, 'ab')]) for (const answer of await asks(spec)) expect(answer).toMatch(/^holds/u)
})
