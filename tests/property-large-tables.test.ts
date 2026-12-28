import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import type * as DecisionTableCheck from '../src/platform/semantic/decision-table-check'
import { expressionWorkspace, validate, write } from './support/expressions'

// 性質讀的決策表太大、寫不出哪些輸入是哪個值時（D542；和操作的結論同一個規則，11 §7.4「表沒有單一答案的輸入」）：知道沒有缺口也沒有矛盾，輸出就當成任何值，證明成立照樣成立，反例不算數。
// 真的超過預算的表要跑很久，所以換掉分析的結果。`pick` 表在 0..4 給 1，5..9 給 7。

const solver = vi.hoisted(() => ({ gap: false as boolean | 'unknown' }))
vi.mock('../src/platform/semantic/decision-table-check', async (original) => {
	const real = await original<typeof DecisionTableCheck>()
	return {
		...real,
		checkDecisionTable: async (...args: Parameters<typeof real.checkDecisionTable>) => {
			const check = await real.checkDecisionTable(...args)
			return check.analysis ? { ...check, analysis: { status: 'fallback', boxes: 100_001, gap: { exists: solver.gap }, contradiction: { exists: false } } } : check
		},
	}
})

const cleanup: string[] = []
afterEach(async () => {
	solver.gap = false
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const op = (name: string, ...args: readonly unknown[]) => ({ op: name, args })
const digit = { type: 'integer', min: '0', max: '9' }
const noun = (key: string) => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type: digit } }) as SemanticOperation
const AMOUNT = { output: 'pick.amount' }

async function checked(property: Readonly<Record<string, unknown>>, extra: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '分組', summary: '分組。' } } as SemanticOperation, noun('thing'), noun('other'),
		{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '表。', decisionTable: { key: 'pick', inputs: ['thing'], outputs: [{ key: 'amount', type: digit }], hitPolicy: 'unique', rules: [{ key: 'low', when: { thing: { lte: '4' } }, then: { amount: '1' } }, { key: 'high', when: { thing: { gte: '5' } }, then: { amount: '7' } }] } } } as unknown as SemanticOperation,
		...extra,
		{ op: 'create', kind: 'rule', alias: 'tmp:p', data: { parent: 'tmp:f', statement: '性質。', expression: { properties: { p: property } } } } as unknown as SemanticOperation,
	])
	return (await validate(engine)).filter(item => item.node === aliases['tmp:p']).map(item => ({ code: item.code, settled: item.sampling?.settled, message: item.message }))
}

describe('a property that reads a table too large to say which inputs give which output (D542)', () => {
	it('is proved when it holds for every value of the type, and a counterexample does not count', async () => {
		expect(await checked({ holds: op('lte', AMOUNT, int(9)) })).toEqual([])
		const [finding, ...rest] = await checked({ holds: op('neq', AMOUNT, int(5)) })
		expect(rest).toEqual([])
		expect(finding).toMatchObject({ code: 'property.sampling_incomplete', settled: undefined })
		expect(finding!.message).toContain('the analysis of the decision table of the output pick.amount did not finish, so the counterexample found treats that value as free and may not be real')
	})

	it('has no value anywhere when it may have a gap', async () => {
		solver.gap = 'unknown'
		// 和上面不同的內容：主張的結果照內容快取，換掉的分析不在鍵裡。
		const [finding] = await checked({ holds: op('gte', AMOUNT, int(0)) })
		expect(finding).toMatchObject({ code: 'property.sampling_incomplete' })
		expect(finding!.message).toContain('it has or may have inputs without a single answer (11 §6, D542).')
	})

	it('has no value where a column of the table may have none', async () => {
		const missing = { op: 'create', kind: 'noun', alias: 'tmp:note', data: { key: 'note', title: 'note', definition: '可以不給。', type: { ...digit, optional: true } } } as SemanticOperation
		const table = (key: string, predicate: unknown) => ({ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: `${key}。`, expression: { predicates: { [`${key}Column`]: { predicate } } }, decisionTable: { key, inputs: [`${key}Column`], outputs: [{ key: 'amount', type: digit }], hitPolicy: 'unique', rules: [{ key: 'yes', when: { [`${key}Column`]: true }, then: { amount: '1' } }, { key: 'no', when: { [`${key}Column`]: false }, then: { amount: '7' } }] } } }) as unknown as SemanticOperation
		const noted = op('gte', { noun: 'note' }, int(1))
		const [finding] = await checked({ holds: op('lte', { output: 'unasked.amount' }, int(9)) }, [missing, table('unasked', noted)])
		expect(finding?.message).toContain('may have no answer for some inputs')
		// 先問過有沒有給的每一組都有答案。
		expect(await checked({ holds: op('lte', { output: 'asked.amount' }, int(9)) }, [missing, table('asked', op('all', op('isPresent', { noun: 'note' }), noted))])).toEqual([])
	})

	it('does not know the output for the second inputs, except when the follow-up leaves the inputs of the table alone', async () => {
		const same = op('lte', { ...AMOUNT, run: 'followUp' }, int(9))
		expect(await checked({ followUp: { other: int(1) }, holds: same })).toEqual([])
		expect((await checked({ followUp: { thing: int(1) }, holds: same })).map(item => item.code)).toEqual(['property.sampling_incomplete'])
	})
})
