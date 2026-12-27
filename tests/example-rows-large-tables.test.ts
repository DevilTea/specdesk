import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import type * as DecisionTableCheck from '../src/platform/semantic/decision-table-check'
import { expressionWorkspace, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 操作有參數時，例子列的條件讀到的決策表太大、分析沒有做完，表又宣告了不可能的輸入（11 §7.4「跟著狀態變的值」、D523）：那個狀態落在不可能的輸入時沒有答案，
// 整個條件求不出，不看順序和用不用得到，和分析做得完的表一樣。真的超過預算的表要跑很久，所以換掉分析的結果：沒有缺口也沒有矛盾，寫不出哪些輸入是哪個值。

vi.mock('../src/platform/semantic/decision-table-check', async (original) => {
	const real = await original<typeof DecisionTableCheck>()
	return {
		...real,
		checkDecisionTable: async (...args: Parameters<typeof real.checkDecisionTable>) => {
			const check = await real.checkDecisionTable(...args)
			return check.analysis ? { ...check, analysis: { status: 'fallback', boxes: 100_001, gap: { exists: false }, contradiction: { exists: false } } } : check
		},
	}
})

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

const SEAL = { lifecycleId: 'tmp:parcel', member: ['seal'] }
const seal = (state: string) => ({ state: SEAL, in: [state] })
const op = (name: string, ...args: readonly unknown[]) => ({ op: name, args })
const graded = op('gte', { output: 'gradedTable.points' }, { literal: { type: 'integer', value: '2' } })
const PARCEL = keyViewOf({ subject: { title: '包裹', summary: '封條和行程' }, model: {
	kind: 'composition',
	id: 'parcel',
	defs: {
		seal: { kind: 'fsm', id: 'seal', initial: 'intact', states: { intact: { on: { damage: 'broken' } }, broken: {} } },
		trip: { kind: 'fsm', id: 'trip', initial: 'waiting', states: { waiting: { on: { send: 'sent' } }, sent: {} } },
	},
	members: { seal: 'seal', trip: 'trip' },
	events: { damage: [{ member: 'seal', event: 'damage' }], send: [{ member: 'trip', event: 'send' }] },
} } as never)

/** `send` 有參數 `urgent`、條件是 `predicate` 時，走 `events` 的一列報了哪些；封條壞掉是表宣告的不可能。 */
async function row(predicate: unknown, events: readonly string[]) {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '寄送', summary: '寄包裹。' } },
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:parcel', data: PARCEL },
		{ op: 'create', kind: 'noun', alias: 'tmp:urgent', data: { key: 'urgent', title: '急件', definition: '是不是急件。', type: { type: 'boolean' } } },
		{ op: 'create', kind: 'operation', alias: 'tmp:sendParcel', data: { key: 'sendParcel', title: '寄出', params: ['urgent'], outcomes: [{ key: 'sent', code: 'SENT', title: '寄出了', kind: 'success', events: [{ lifecycleId: 'tmp:parcel', event: 'send', whenUnavailable: 'refused' }] }, { key: 'refused', code: 'REFUSED', title: '沒寄', kind: 'failure' }] } },
		{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '評分。', decisionTable: { key: 'gradedTable', inputs: [SEAL, 'urgent'], outputs: [{ key: 'points', type: { type: 'integer', min: '0', max: '9' } }], hitPolicy: 'unique', rules: [{ key: 'good', when: { seal: 'intact', urgent: true }, then: { points: '5' } }, { key: 'calm', when: { seal: 'intact', urgent: false }, then: { points: '0' } }], infeasible: [{ why: '壞了不會來問', when: { seal: 'broken' } }] } } },
		{ op: 'create', kind: 'rule', alias: 'tmp:ok', data: { parent: 'tmp:f', statement: '才寄。', anchors: [{ operationId: 'sendParcel', kind: 'condition', outcome: 'refused', predicate: 'ok' }], expression: { predicates: { ok: { predicate } } } } },
		{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '寄', given: ['開始'], when: ['寄'], then: ['結束'], demonstrates: ['tmp:ok'], eventPath: { lifecycleId: 'tmp:parcel', events }, examples: { inputs: [], expects: [], rows: [{ title: '一列', source: 'requirement', values: {}, expect: {} }] } } },
	] as unknown as readonly SemanticOperation[])
	return (await validate(engine)).filter(item => item.file === `semantic/scenarios/${aliases['tmp:s']}.json` && item.code.startsWith('example.') && item.code !== 'example.infeasible').map(item => item.code)
}

describe('an example row whose condition reads a large table that declares the state impossible', () => {
	it.each([
		['any, before the output', op('any', seal('broken'), graded)],
		['not all, after the output', op('not', op('all', graded, seal('intact')))],
		['all, after the output', op('all', graded, seal('intact'))],
	])('is not evaluable: %s', async (_, predicate) => {
		expect(await row(predicate, ['damage', 'send'])).toEqual(['example.not_evaluable'])
	}, 60_000)

	it('leaves a state the table does not declare impossible alone', async () => {
		expect(await row(op('any', seal('intact'), graded), ['send'])).toEqual([])
		expect(await row(op('all', seal('broken'), graded), ['send'])).toEqual(['example.mismatch'])
	}, 60_000)
})
