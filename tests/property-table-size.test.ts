import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { readSemanticNodeById } from '../src/platform/semantic/reads'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { keyViewOf } from './support/lifecycle-elements'
import { expressionWorkspace, validate, write } from './support/expressions'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 性質讀的決策表照表寫成式子會超過 bedrock 的上限時（D542；strictness.md 第 30 列）：輸出當成任何值，證明成立照樣成立；找到的輸入照表算一次，還是不成立才是反例，不然是檢查沒有完成。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

type Json = Readonly<Record<string, unknown>>
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const op = (name: string, ...args: readonly unknown[]) => ({ op: name, args })
const range = (max: number, more: Json = {}) => ({ type: 'integer', min: '0', max: String(max), ...more })
const noun = (key: string, type: unknown, more: Json = {}) => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type, ...more } }) as SemanticOperation
const rule = (key: string, data: Json) => ({ op: 'create', kind: 'rule', alias: `tmp:${key}`, data: { parent: 'tmp:f', statement: `${key}。`, ...data } }) as unknown as SemanticOperation
const THING = { noun: 'thing' }
const AMOUNT = { output: 'fee.amount' }
const ROWS = 700
/** `thing` 是幾就在第幾條；`gives` 是那一條給的值，沒有給的是缺口。 */
const fee = (gives: (at: number) => number | undefined) => rule('fee', { decisionTable: { key: 'fee', inputs: ['thing'], outputs: [{ key: 'amount', type: range(999) }], hitPolicy: 'unique', rules: Array.from({ length: ROWS }, (_, at) => ({ key: `r${at}`, when: { thing: String(at) }, then: { amount: String(gives(at)) } })).filter((_, at) => gives(at) !== undefined) } })
/** 給 1 到 700，不給 0，也不給 700 以上。 */
const PLUS_ONE = fee(at => at + 1)

async function checked(property: Json, operations: readonly SemanticOperation[] = [PLUS_ONE]) {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '費用', summary: '費用。' } } as SemanticOperation, noun('thing', range(ROWS - 1)), noun('maybe', range(9, { optional: true })), ...operations, rule('p', { expression: { properties: { p: property } } })])
	const found = (await validate(engine)).filter(item => item.node === aliases['tmp:p'])
	const [check] = (await readSemanticNodeById(engine, aliases['tmp:p']!)).view!.properties![0]!.checks!
	return { status: check!.status, settled: found[0]?.sampling?.settled, codes: found.map(item => item.code), message: found[0]?.message ?? '', thing: found[0]?.sampling?.inputs?.[aliases['tmp:thing']!], next: found[0]?.sampling?.followUp?.[aliases['tmp:thing']!] }
}

describe('a property that reads a table too large to write out (D542)', { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
	it('is proved when it holds for every value of the type', async () => {
		expect(await checked({ holds: op('lte', AMOUNT, int(999)) })).toMatchObject({ status: 'proved', codes: [] })
	})

	it('reports inputs for which it does not hold by the table, and only those', async () => {
		expect(await checked({ holds: op('gte', AMOUNT, int(2)) })).toMatchObject({ status: 'counterexample', codes: ['property.counterexample'], thing: '0' })
		expect(await checked({ holds: op('gte', { noun: 'price' }, int(2)) }, [PLUS_ONE, noun('price', range(999), { definedBy: { output: 'fee.amount' } })])).toMatchObject({ status: 'counterexample', thing: '0' })
		const { status, codes, message } = await checked({ holds: op('gte', AMOUNT, int(1)) })
		expect({ status, codes }).toEqual({ status: 'incomplete', codes: ['property.sampling_incomplete'] })
		expect(message).toContain('the decision table of the output fee.amount is too large to write out for the check, so the counterexample found treats that value as free and may not be real')
	})

	it('takes any value for the second inputs too, and looks those up as well', async () => {
		const followUp = { thing: op('min', op('add', THING, int(1)), int(ROWS - 1)) }
		const next = { ...AMOUNT, run: 'followUp' }
		expect((await checked({ followUp, holds: op('any', op('lte', next, int(999)), op('eq', next, AMOUNT)) })).status).toBe('proved')
		expect(await checked({ followUp, holds: op('eq', next, AMOUNT) })).toMatchObject({ status: 'counterexample', thing: '0', next: '1' })
		expect((await checked({ followUp, holds: op('gte', next, AMOUNT) })).status).toBe('incomplete')
		// 改的不是表讀的名詞時，輸出沒有變。
		expect((await checked({ followUp: { maybe: int(1) }, holds: op('eq', next, AMOUNT) })).status).toBe('proved')
	})

	it('checks the second inputs where the table declares some impossible', async () => {
		// 每一種都有規則，699 又宣告不會發生：第二組輸入落在那裡時不算反例。
		const { data } = PLUS_ONE as unknown as { data: { decisionTable: Json } }
		const table = { ...PLUS_ONE, data: { ...data, decisionTable: { ...data.decisionTable, infeasible: [{ when: { thing: String(ROWS - 1) }, why: '不會發生。' }] } } } as unknown as SemanticOperation
		const followUp = { thing: op('min', op('add', THING, int(1)), int(ROWS - 1)) }
		const next = { ...AMOUNT, run: 'followUp' }
		expect(await checked({ followUp, holds: op('eq', next, AMOUNT) }, [table])).toMatchObject({ status: 'counterexample', codes: ['property.counterexample'], thing: '0', next: '1' })
		const only = await checked({ followUp, assume: op('eq', THING, int(ROWS - 2)), holds: op('lt', next, int(ROWS)) }, [table])
		expect(only).toMatchObject({ status: 'incomplete', codes: ['property.sampling_incomplete'], settled: undefined })
		// 輸出是任何值都成立時，其他的輸入查完了。
		expect(await checked({ followUp, holds: op('lte', next, int(999)) }, [table])).toMatchObject({ status: 'incomplete', settled: true })
	})

	it('is not proved where the table has no answer', async () => {
		const { status, message } = await checked({ holds: op('lte', AMOUNT, int(999)) }, [fee(at => at === 5 ? undefined : at + 1)])
		expect(status).toBe('incomplete')
		expect(message).toContain('has no single answer for some inputs')
		expect(message).toContain('whether there is any such input could not be settled')
		// 第二組輸入會不會落在宣告不會發生的組合，也不知道。
		const last = { ...PLUS_ONE, data: { ...(PLUS_ONE as { data: Json }).data, decisionTable: { ...((fee(at => at === ROWS - 1 ? undefined : at + 1) as { data: Json }).data.decisionTable as Json), infeasible: [{ when: { thing: String(ROWS - 1) }, why: '不會發生。' }] } } } as unknown as SemanticOperation
		expect((await checked({ followUp: { thing: op('min', op('add', THING, int(1)), int(ROWS - 1)) }, holds: op('lte', { ...AMOUNT, run: 'followUp' }, int(999)) }, [last])).message).toContain('declares impossible')
		expect((await checked({ holds: op('lte', AMOUNT, int(999)) }, [last])).status).toBe('proved')
	})

	it('does not report a missing value for an output the table never gives', async () => {
		const added = op('gte', op('add', { noun: 'maybe' }, int(1)), int(0))
		const never = await checked({ holds: op('any', op('gte', AMOUNT, int(1)), added) })
		expect(never).toMatchObject({ status: 'incomplete', codes: ['property.sampling_incomplete'] })
		expect(never.message).toContain('whether it always has a value was not settled')
		expect((await checked({ holds: op('any', op('gte', AMOUNT, int(2)), added) })).codes).toContain('property.value_absent')
	})

	it('reports a division by zero in its assume only when the table gives it (D540)', async () => {
		const over = (amount: number, divisor: unknown) => ({ op: 'div', args: [int(amount), divisor], scale: 0, rounding: 'floor' })
		const less = op('sub', AMOUNT, int(1))
		const holds = op('lte', AMOUNT, int(999))
		const unsettled = 'Whether the assume of this property has an answer for every legal input was not settled'
		expect(await checked({ assume: op('gte', over(6, less), int(-6)), holds })).toMatchObject({ codes: ['property.evaluation_failure'], thing: '0' })
		// 表不會給 0。
		const never = await checked({ assume: op('gte', over(6, AMOUNT), int(0)), holds })
		expect(never.codes).toEqual(['property.sampling_incomplete'])
		expect(never.message).toContain(unsettled)
		// 照表算時求不出的是公式，不是 `assume` 自己寫的除法。
		const share = rule('share', { expression: { formulas: { share: { type: { type: 'integer' }, expression: over(6, less) } } } })
		const behind = await checked({ assume: op('gte', op('add', over(6, AMOUNT), { formula: 'share' }), int(-6)), holds }, [PLUS_ONE, share])
		expect(behind.codes).toEqual(['property.sampling_incomplete'])
		expect(behind.message).toContain(unsettled)
	})

	it('is the same for the assume of an anchor', async () => {
		const lamp = { op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never) } as unknown as SemanticOperation
		const anchor = async (assume: unknown, most: number) => {
			const { engine } = await expressionWorkspace(cleanup)
			const { aliases } = await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '費用', summary: '費用。' } } as SemanticOperation, noun('thing', range(ROWS - 1)), PLUS_ONE, lamp, rule('p', { anchors: [{ lifecycleId: 'tmp:lamp', state: 'on', kind: 'invariant', predicate: 'small', assume }], expression: { predicates: { small: { predicate: op('gte', AMOUNT, int(most)) } } } })])
			return (await validate(engine)).filter(item => item.node === aliases['tmp:p'] && item.code.startsWith('anchor.assume') || item.code === 'anchor.sampling_incomplete').map(item => item.code)
		}
		expect(await anchor(op('gte', THING, int(0)), 0)).toEqual([])
		expect(await anchor(op('lte', THING, int(0)), 2)).toEqual(['anchor.assume_counterexample'])
		expect(await anchor(op('gte', THING, int(0)), 1)).toEqual(['anchor.sampling_incomplete'])
	})
})

describe('a large table that can be written out (D542)', { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
	it('is still followed where the property does not hold for every value', async () => {
		const table = fee(at => at < 100 ? at % 2 * 2 + 1 : undefined)
		const inside = op('lt', THING, int(100))
		expect((await checked({ assume: inside, holds: op('neq', AMOUNT, int(2)) }, [table])).status).toBe('proved')
		// 讀到輸出的 `assume` 照表算永遠不成立時，要說什麼都沒檢查到，不能說證明了。
		expect((await checked({ assume: op('all', inside, op('eq', AMOUNT, int(2))), holds: op('lte', AMOUNT, int(999)) }, [table])).status).toBe('vacuous')
		// 前提只在宣告不會發生的輸入上成立，也一樣。
		const { data } = table as unknown as { data: { decisionTable: Json } }
		const declared = { ...table, data: { ...data, decisionTable: { ...data.decisionTable, infeasible: [{ when: { thing: { gte: '100' } }, why: '不會發生。' }] } } } as unknown as SemanticOperation
		expect((await checked({ assume: op('gte', THING, int(100)), holds: op('lte', AMOUNT, int(999)) }, [declared])).status).toBe('vacuous')
	})
})
