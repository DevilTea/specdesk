import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import type * as DecisionTableCheck from '../src/platform/semantic/decision-table-check'
import { expressionWorkspace, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 操作有參數時，例子列的條件讀到的決策表太大、分析沒有做完，表又宣告了不可能的輸入或有一欄求不出值（11 §7.4「跟著狀態變的值」、D523）：那個狀態落在那裡時沒有答案，
// 整個條件求不出，不看順序和用不用得到，和分析做得完的表一樣。真的超過預算的表要跑很久，所以大部分的例子換掉分析的結果：沒有缺口也沒有矛盾，寫不出哪些輸入是哪個值；最後一個例子是真的超過預算的表。

const solver = vi.hoisted(() => ({ real: false, analyses: [] as { status: string; gap: { exists: unknown }; contradiction: { exists: unknown } }[] }))
const { analyses } = solver
vi.mock('../src/platform/semantic/decision-table-check', async (original) => {
	const real = await original<typeof DecisionTableCheck>()
	return {
		...real,
		checkDecisionTable: async (...args: Parameters<typeof real.checkDecisionTable>) => {
			const check = await real.checkDecisionTable(...args)
			if (check.analysis) solver.analyses.push(check.analysis)
			return check.analysis && !solver.real ? { ...check, analysis: { status: 'fallback', boxes: 100_001, gap: { exists: false }, contradiction: { exists: false } } } : check
		},
	}
})

const cleanup: string[] = []
afterEach(async () => {
	solver.real = false
	solver.analyses.length = 0
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

const SEAL = { lifecycleId: 'tmp:parcel', member: ['seal'] }
const seal = (state: string) => ({ state: SEAL, in: [state] })
const op = (name: string, ...args: readonly unknown[]) => ({ op: name, args })
const graded = op('gte', { output: 'gradedTable.points' }, { literal: { type: 'integer', value: '2' } })
const int = (value: string) => ({ literal: { type: 'integer', value } })
const NOTED = op('gte', { noun: 'note' }, int('1'))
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

const RULES = [{ key: 'good', when: { seal: 'intact', urgent: true }, then: { points: '5' } }, { key: 'calm', when: { seal: 'intact', urgent: false }, then: { points: '0' } }]
/** 封條壞掉是表宣告的不可能。 */
const IMPOSSIBLE = { inputs: [SEAL, 'urgent'], rules: RULES, infeasible: [{ why: '壞了不會來問', when: { seal: 'broken' } }] }
/** 唯一一欄是公式 6 ÷ lvl：封條壞的時候 lvl 是 0，求不出值。 */
const DIVIDED = { inputs: ['share'], rules: [{ key: 'any', then: { points: '5' } }] }
/** 有一欄拿可以不給的名詞去比，沒給時求不出值；表本身每一組都有答案。 */
const UNASKED = { inputs: ['noted', 'urgent'], rules: [{ key: 'good', when: { urgent: true }, then: { points: '5' } }, { key: 'calm', when: { urgent: false }, then: { points: '0' } }] }
/** 同上，先問過有沒有給。 */
const ASKED = { ...UNASKED, inputs: ['asked', 'urgent'] }

/** `send` 有參數 `urgent`、條件是 `predicate` 時，走 `events` 的一列報了哪些。 */
async function row(predicate: unknown, events: readonly string[], table: Readonly<Record<string, unknown>> = IMPOSSIBLE) {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '寄送', summary: '寄包裹。' } },
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:parcel', data: PARCEL },
		{ op: 'create', kind: 'noun', alias: 'tmp:urgent', data: { key: 'urgent', title: '急件', definition: '是不是急件。', type: { type: 'boolean' } } },
		{ op: 'create', kind: 'noun', alias: 'tmp:note', data: { key: 'note', title: '備註', definition: '可以不給的數。', type: { type: 'integer', min: '0', max: '9', optional: true } } },
		{ op: 'create', kind: 'noun', data: { key: 'weight', title: '重量', definition: '重量。', type: { type: 'integer', min: '0', max: '2000' } } },
		{ op: 'create', kind: 'noun', data: { key: 'width', title: '寬', definition: '寬。', type: { type: 'integer', min: '0', max: '2000' } } },
		{ op: 'create', kind: 'noun', data: { key: 'height', title: '高', definition: '高。', type: { type: 'integer', min: '0', max: '2000' } } },
		{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '備註。', expression: { formulas: { lvl: { type: { type: 'integer', min: '0', max: '9' }, expression: { op: 'if', condition: seal('intact'), then: int('2'), else: int('0') } }, share: { type: { type: 'integer', min: '0', max: '9' }, expression: { op: 'div', args: [int('6'), { formula: 'lvl' }], scale: 0, rounding: 'floor' } } }, predicates: { noted: { predicate: NOTED }, asked: { predicate: op('all', op('isPresent', { noun: 'note' }), NOTED) } } } } },
		{ op: 'create', kind: 'operation', alias: 'tmp:sendParcel', data: { key: 'sendParcel', title: '寄出', params: ['urgent'], outcomes: [{ key: 'sent', code: 'SENT', title: '寄出了', kind: 'success', events: [{ lifecycleId: 'tmp:parcel', event: 'send', whenUnavailable: 'refused' }] }, { key: 'refused', code: 'REFUSED', title: '沒寄', kind: 'failure' }] } },
		{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '評分。', decisionTable: { key: 'gradedTable', outputs: [{ key: 'points', type: { type: 'integer', min: '0', max: '9' } }], hitPolicy: 'unique', ...table } } },
		{ op: 'create', kind: 'rule', alias: 'tmp:ok', data: { parent: 'tmp:f', statement: '才寄。', anchors: [{ operationId: 'sendParcel', kind: 'condition', outcome: 'refused', predicate: 'ok' }], expression: { predicates: { ok: { predicate } } } } },
		{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '寄', given: ['開始'], when: ['寄'], then: ['結束'], demonstrates: ['tmp:ok'], eventPath: { lifecycleId: 'tmp:parcel', events }, examples: { inputs: [], expects: [], rows: [{ title: '一列', source: 'requirement', values: {}, expect: {} }] } } },
	] as unknown as readonly SemanticOperation[])
	return (await validate(engine)).filter(item => item.file === `semantic/scenarios/${aliases['tmp:s']}.json` && item.code.startsWith('example.') && item.code !== 'example.infeasible').map(item => item.code)
}

describe('an example row whose condition reads a table too large to list', () => {
	it.each([
		['any, before the output', op('any', seal('broken'), graded)],
		['not all, after the output', op('not', op('all', graded, seal('intact')))],
		['all, after the output', op('all', graded, seal('intact'))],
	])('is not evaluable: %s', async (_, predicate) => {
		expect(await row(predicate, ['damage', 'send'])).toEqual(['example.not_evaluable'])
	}, 60_000)

	it('is not evaluable where a column of the table may have no value', async () => {
		expect(await row(op('any', seal('broken'), graded), ['damage', 'send'], UNASKED)).toEqual(['example.not_evaluable'])
		expect(await row(op('any', seal('broken'), graded), ['damage', 'send'], ASKED)).toEqual([])
	}, 60_000)

	const urgent = op('eq', { noun: 'urgent' }, { literal: { type: 'boolean', value: true } })
	const damaged = [['any', op('any', seal('broken'), op('all', graded, urgent))], ['all', op('all', graded, seal('intact'), urgent)]] as const
	it.each(damaged)('is not evaluable where the only column divides by zero: %s', async (_, predicate) => {
		expect(await row(predicate, ['damage', 'send'], DIVIDED)).toEqual(['example.not_evaluable'])
	}, 60_000)

	it.each(damaged)('is not evaluable for a table that is really over the budget: %s', async (_, predicate) => {
		solver.real = true
		// 互相重疊的 999 條規則和一條兜底（一張表最多 1,000 條），答案都是 5：沒有缺口也沒有矛盾，方塊超過預算，由 solver 判斷。
		let seed = 7
		const random = (limit: number) => (seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0, (seed >>> 8) % limit)
		const rules = [...Array.from({ length: 999 }, (_, at) => ({ key: `r${at}`, when: Object.fromEntries(['weight', 'width', 'height'].map(name => [name, { gte: String(random(1_000)), lte: String(1_000 + random(1_000)) }])), then: { points: '5' } })), { key: 'other', then: { points: '5' } }]
		expect(await row(predicate, ['damage', 'send'], { inputs: ['share', 'weight', 'width', 'height'], rules })).toEqual(['example.not_evaluable'])
		expect(analyses.filter(item => item.status === 'fallback').map(item => [item.gap.exists, item.contradiction.exists])).toContainEqual([false, false])
	}, 180_000)

	it('leaves a state the table does not declare impossible alone', async () => {
		expect(await row(op('any', seal('intact'), graded), ['send'])).toEqual([])
		expect(await row(op('all', seal('broken'), graded), ['send'])).toEqual(['example.mismatch'])
	}, 60_000)
})
