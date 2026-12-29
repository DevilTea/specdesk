import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { expressionWorkspace, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 作者寫的性質和錨點的 `assume` 讀決策表的輸出時，輸出照表由輸入決定（D542；依據是 D468、D495 (1)、D523，操作的結論已經這樣算）。
// 預期值照表手算：`thing` 是 0..9；`pick` 表在 0..4 給 name、auto，5..9 給 plain、edit，所以沒有一組輸入同時是 name 和 edit。

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

type Json = Readonly<Record<string, unknown>>
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const word = (value: string) => ({ literal: { type: 'enum', value } })
const range = (min: number, max: number, more: Json = {}) => ({ type: 'integer', min: String(min), max: String(max), ...more })
const op = (name: string, ...args: readonly unknown[]) => ({ op: name, args })
const THING = { noun: 'thing' }
const noun = (key: string, type: unknown, more: Json = {}): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type, ...more } } as SemanticOperation)
const rule = (key: string, data: Json): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${key}`, data: { parent: 'tmp:f', statement: `${key}。`, ...data } } as SemanticOperation)
const row = (key: string, when: Json, by: string, how: string) => ({ key, when, then: { by, how } })
const LOW = row('low', { thing: { lte: '4' } }, 'name', 'auto')
const HIGH = row('high', { thing: { gte: '5' } }, 'plain', 'edit')
const pick = (rules: readonly unknown[] = [LOW, HIGH], more: Json = {}) => rule('pick', { decisionTable: { key: 'pick', inputs: ['thing'], outputs: [{ key: 'by', type: { type: 'enum', values: ['name', 'plain'] } }, { key: 'how', type: { type: 'enum', values: ['auto', 'edit'] } }], hitPolicy: 'unique', rules, ...more } })
/** 沒有規則回答 4。 */
const GAP = [row('low', { thing: { lte: '3' } }, 'name', 'auto'), HIGH]
const fee = (rules: readonly unknown[] = [{ key: 'low', when: { thing: { lte: '4' } }, then: { amount: '1' } }, { key: 'high', when: { thing: { gte: '5' } }, then: { amount: '7' } }]) => rule('fee', { decisionTable: { key: 'fee', inputs: ['thing'], outputs: [{ key: 'amount', type: range(0, 9) }], hitPolicy: 'unique', rules } })
const by = (value: string, more: Json = {}) => op('eq', { output: 'pick.by', ...more }, word(value))
const how = (value: string) => op('eq', { output: 'pick.how' }, word(value))
const NEVER_BOTH = op('not', op('all', by('name'), how('edit')))
/** 下一個 `thing`，最多 9。 */
const NEXT = op('min', op('add', THING, int(1)), int(9))
const GO = { op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: '做', outcomes: [{ key: 'done', code: 'go.done', title: '完成', kind: 'success' }, { key: 'no', code: 'go.no', title: '不行', kind: 'failure' }] } } as unknown as SemanticOperation
const LAMP: SemanticOperation = { op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } }, dead: { on: { revive: 'off' } } } } } as never) as never }

async function workspace(operations: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '分組', summary: '分組。' } } as SemanticOperation, noun('thing', range(0, 9)), ...operations])
	return { engine, aliases, found: await validate(engine) }
}

/** 一條 Rule 的性質檢查到哪裡，和它的診斷。 */
async function checked(property: Json, operations: readonly SemanticOperation[] = [pick()]) {
	const { engine, aliases, found } = await workspace([...operations, rule('p', { expression: { properties: { p: property } } })])
	const [check] = (await readSemanticNodeById(engine, aliases['tmp:p']!)).view!.properties![0]!.checks!
	const findings = found.filter(item => item.node === aliases['tmp:p'])
	const inputs = findings[0]?.sampling?.inputs
	return { status: check!.status, text: check!.text, codes: findings.map(item => item.code), message: findings[0]?.message ?? '', settled: findings[0]?.sampling?.settled, inputs: inputs && Object.fromEntries(Object.entries(inputs).map(([id, value]) => [Object.entries(aliases).find(([, item]) => item === id)?.[0].slice(4) ?? id, value])), aliases }
}

describe('a property that reads the output of a decision table', () => {
	it('is proved when no input gives the outputs that would break it', async () => {
		expect(await checked({ holds: NEVER_BOTH })).toMatchObject({ status: 'proved', codes: [] })
	})

	it.each<readonly [string, Json, readonly SemanticOperation[]]>([
		['through a Predicate', { holds: { predicate: 'never' } }, [pick(), rule('defs', { expression: { predicates: { never: { predicate: NEVER_BOTH } } } })]],
		['through a formula', { holds: op('lte', { formula: 'cost' }, int(1)) }, [pick(), rule('defs', { expression: { formulas: { cost: { type: range(0, 9), expression: { op: 'if', condition: NEVER_BOTH, then: int(1), else: int(2) } } } } })]],
		['through a noun computed from it', { holds: op('any', op('lte', THING, int(4)), op('eq', { noun: 'price' }, int(7))) }, [fee(), noun('price', range(0, 9), { definedBy: { output: 'fee.amount' } })]],
		['through another table', { holds: op('eq', { output: 'odd.is' }, { literal: { type: 'boolean', value: false } }) }, [pick(), rule('odd', { decisionTable: { key: 'odd', inputs: ['pick.by', 'pick.how'], outputs: [{ key: 'is', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'both', when: { 'pick.by': 'name', 'pick.how': 'edit' }, then: { is: true } }, { key: 'rest', when: {}, then: { is: false } }] } })]],
		['in its assume', { assume: by('name'), holds: op('lte', THING, int(4)) }, [pick()]],
	])('is proved %s', async (_, property, operations) => {
		expect(await checked(property, operations)).toMatchObject({ status: 'proved', codes: [] })
	})

	it('reports a real counterexample with the inputs of the table', async () => {
		expect(await checked({ holds: how('auto') })).toMatchObject({ status: 'counterexample', codes: ['property.counterexample'], inputs: { thing: '5' } })
		expect(await checked({ holds: op('lte', { noun: 'price' }, int(6)) }, [fee(), noun('price', range(0, 9), { definedBy: { output: 'fee.amount' } })])).toMatchObject({ status: 'counterexample', inputs: { thing: '5' } })
	})

	it('says so when its assume needs outputs no input gives', async () => {
		expect(await checked({ assume: op('all', by('name'), how('edit')), holds: op('gte', THING, int(9)) })).toMatchObject({ status: 'vacuous', codes: ['property.vacuous'] })
	})

	it('works for a table that also decides the outcome of an operation', async () => {
		const table = rule('result', { anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'result', inputs: ['thing'], outputs: [{ key: 'result', type: { outcome: true } }, { key: 'more', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'low', when: { thing: { lte: '4' } }, then: { result: 'done', more: true } }, { key: 'high', when: { thing: { gte: '5' } }, then: { result: 'no', more: false } }] } })
		const more = op('eq', { output: 'result.more' }, { literal: { type: 'boolean', value: true } })
		expect(await checked({ assume: more, holds: op('lte', THING, int(4)) }, [GO, table])).toMatchObject({ status: 'proved', codes: [] })
		expect(await checked({ holds: more }, [GO, table])).toMatchObject({ status: 'counterexample', inputs: { thing: '5' } })
	})

	it('works for a table with many different values', async () => {
		const many = fee(Array.from({ length: 10 }, (_, at) => ({ key: `r${at}`, when: { thing: String(at) }, then: { amount: String(9 - at) } })))
		const sum = op('add', { output: 'fee.amount' }, THING)
		expect(await checked({ holds: op('eq', sum, int(9)) }, [many])).toMatchObject({ status: 'proved', codes: [] })
		expect(await checked({ holds: op('neq', { output: 'fee.amount' }, int(2)) }, [many])).toMatchObject({ status: 'counterexample', inputs: { thing: '7' } })
	})
})

describe('inputs for which the table has no single answer (D495 (1))', () => {
	it.each<readonly [string, readonly SemanticOperation[], string, Json]>([
		['a gap', [pick(GAP)], 'the decision table of the output pick.by has no single answer for some inputs (no rule answers them)', { thing: '4' }],
		['rules that contradict each other', [pick([row('low', { thing: { lte: '5' } }, 'name', 'auto'), HIGH])], 'its rules contradict each other', { thing: '5' }],
	])('does not call it proved, and names one: %s', async (_, operations, why, at) => {
		const { status, text, codes, message, settled, aliases } = await checked({ holds: NEVER_BOTH }, operations)
		expect({ status, codes, settled }).toEqual({ status: 'incomplete', codes: ['property.sampling_incomplete'], settled: true })
		expect(message).toContain(why)
		expect(message).toContain(`for example ${JSON.stringify({ [aliases['tmp:thing']!]: at.thing })}`)
		expect(message).toContain('leave them out with assume')
		expect(text).toContain('no counterexample was found where the decision tables it reads have an answer')
	})

	it('does not report such an input as a counterexample, but still reports a real one', async () => {
		// 只有 4 會讓它不成立，而 4 沒有答案。
		expect((await checked({ holds: op('any', op('neq', THING, int(4)), how('auto'), how('edit'), by('name'), by('plain')) }, [pick(GAP)])).status).toBe('incomplete')
		expect(await checked({ holds: op('any', op('neq', THING, int(4)), op('all', by('name'), by('plain'))) }, [pick(GAP)])).toMatchObject({ status: 'incomplete' })
		expect(await checked({ holds: how('auto') }, [pick(GAP)])).toMatchObject({ status: 'counterexample', inputs: { thing: '5' } })
	})

	it('is not settled when the other inputs were not checked either', async () => {
		// 第二組輸入一定超出範圍，沒有一組輸入檢查到。
		const { status, message, settled } = await checked({ followUp: { thing: op('add', THING, int(20)) }, holds: by('name') }, [pick(GAP)])
		expect({ status, settled }).toEqual({ status: 'incomplete', settled: undefined })
		expect(message).toContain('and for the other inputs,')
	})

	it('is proved when the assume leaves them out without reading the output', async () => {
		expect(await checked({ assume: op('neq', THING, int(4)), holds: NEVER_BOTH }, [pick(GAP)])).toMatchObject({ status: 'proved', codes: [] })
		expect(await checked({ assume: { predicate: 'answered' }, holds: NEVER_BOTH }, [pick(GAP), rule('defs', { expression: { predicates: { answered: { predicate: op('all', op('neq', THING, int(4)), by('name')) } } } })])).toMatchObject({ status: 'proved' })
		// 那一組輸入上輸出沒有值，讀輸出的條件不能拿來排除它，不管條件寫的是哪一個值。
		for (const value of ['name', 'plain']) expect((await checked({ assume: by(value), holds: NEVER_BOTH }, [pick(GAP)])).status).toBe('incomplete')
	})

	it('looks through the tables a table reads', async () => {
		const next = (rules: readonly unknown[]) => rule('next', { decisionTable: { key: 'next', inputs: ['pick.by'], outputs: [{ key: 'step', type: range(0, 9) }], hitPolicy: 'unique', rules } })
		const all = next([{ key: 'any', when: {}, then: { step: '1' } }])
		// 下游的表不管上游給什麼都一樣，上游沒有答案時它還是沒有答案。
		expect((await checked({ holds: op('eq', { output: 'next.step' }, int(1)) }, [pick(GAP), all])).status).toBe('incomplete')
		expect((await checked({ holds: op('eq', { output: 'next.step' }, int(1)) }, [pick(), all])).status).toBe('proved')
		const partial = next([{ key: 'name', when: { 'pick.by': 'name' }, then: { step: '1' } }])
		expect(await checked({ holds: op('eq', { output: 'next.step' }, int(1)) }, [pick(), partial])).toMatchObject({ status: 'incomplete', settled: true })
	})

	it('counts a column without a value as no answer', async () => {
		const share = rule('defs', { expression: { formulas: { share: { type: range(0, 9), expression: { op: 'div', args: [int(9), THING], scale: 0, rounding: 'floor' } } } } })
		const table = rule('size', { decisionTable: { key: 'size', inputs: ['share'], outputs: [{ key: 'big', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'yes', when: { share: { gte: '5' } }, then: { big: true } }, { key: 'no', when: { share: { lte: '4' } }, then: { big: false } }] } })
		const big = op('eq', { output: 'size.big' }, { literal: { type: 'boolean', value: true } })
		// `thing` 是 0 時 `share` 除以 0；1 時是 9。
		expect((await checked({ holds: op('any', op('neq', THING, int(1)), big) }, [share, table])).status).toBe('incomplete')
		expect((await checked({ assume: op('gte', THING, int(1)), holds: op('any', op('neq', THING, int(1)), big) }, [share, table])).status).not.toMatch(/incomplete|counterexample/u)
	})

	it('has no answer at all with an operation column', async () => {
		const table = rule('odd', { anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'odd', inputs: [{ operation: true }, 'thing'], outputs: [{ key: 'result', type: { outcome: true } }, { key: 'is', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'rest', when: {}, then: { result: 'done', is: false } }] } })
		const { status, message, settled } = await checked({ holds: op('eq', { output: 'odd.is' }, { literal: { type: 'boolean', value: false } }) }, [GO, table])
		expect(status).toBe('incomplete')
		expect(message).toContain('has an operation column, which has a value only for the operation under test (11 §6, D542).')
		expect(settled).toBe(true)
	})
})

describe('inputs that never happen', () => {
	it('leaves out what the table declares infeasible', async () => {
		const table = pick(GAP, { infeasible: [{ when: { thing: '4' }, why: '不會是 4。' }] })
		expect(await checked({ holds: op('all', NEVER_BOTH, op('neq', THING, int(4))) }, [table])).toMatchObject({ status: 'proved', codes: [] })
		// 沒有讀那張表的性質不受影響。
		expect(await checked({ holds: op('neq', THING, int(4)) }, [table])).toMatchObject({ status: 'counterexample', inputs: { thing: '4' } })
		// 下游的表沒有提到上游給什麼，上游宣告不會發生的一樣不會發生。
		const any = rule('next', { decisionTable: { key: 'next', inputs: ['pick.by'], outputs: [{ key: 'step', type: range(0, 9) }], hitPolicy: 'unique', rules: [{ key: 'any', when: {}, then: { step: '1' } }] } })
		expect(await checked({ holds: op('all', op('eq', { output: 'next.step' }, int(1)), op('neq', THING, int(4))) }, [table, any])).toMatchObject({ status: 'proved' })
	})

	it.each([['name', 'plain'], ['plain', 'name']])('does not take that from a table that has no answer there: %s never happens', async (never, given) => {
		// 4 在上游沒有答案，不管下游把上游的哪一個值宣告成不會發生，都不能說 4 不會發生。
		const next = rule('next', { decisionTable: { key: 'next', inputs: ['pick.by'], outputs: [{ key: 'step', type: range(0, 9) }], hitPolicy: 'unique', rules: [{ key: 'given', when: { 'pick.by': given }, then: { step: '1' } }], infeasible: [{ when: { 'pick.by': never }, why: '不會發生。' }] } })
		const step = op('eq', { output: 'next.step' }, int(1))
		expect(await checked({ holds: step }, [pick(GAP), next])).toMatchObject({ status: 'incomplete', settled: true })
		expect((await checked({ holds: step }, [pick(), next])).status).toBe('proved')
	})

	it('leaves out states the Lifecycle never reaches (D355)', async () => {
		const table = rule('light', { decisionTable: { key: 'light', inputs: [{ lifecycleId: 'tmp:lamp' }], outputs: [{ key: 'level', type: range(0, 9) }], hitPolicy: 'unique', rules: [{ key: 'on', when: { lamp: 'on' }, then: { level: '9' } }, { key: 'off', when: { lamp: 'off' }, then: { level: '0' } }, { key: 'dead', when: { lamp: 'dead' }, then: { level: '5' } }] } })
		expect(await checked({ holds: op('neq', { output: 'light.level' }, int(5)) }, [LAMP, table])).toMatchObject({ status: 'proved', codes: [] })
		expect(await checked({ holds: op('neq', { output: 'light.level' }, int(9)) }, [LAMP, table])).toMatchObject({ status: 'counterexample' })
	})
})

describe('states that are each reached, but never together (D355)', () => {
	// 兩個開關只能一起切換。
	const pair = { op: 'create', kind: 'lifecycle', alias: 'tmp:pair', data: keyViewOf({ subject: { title: '一對開關', summary: '一起切換。' }, model: { kind: 'composition', id: 'pair', defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } }, members: { left: 'toggle', right: 'toggle' }, events: { flipBoth: [{ member: 'left', event: 'flip' }, { member: 'right', event: 'flip' }] } } } as never) } as unknown as SemanticOperation
	const side = (member: string) => ({ lifecycleId: 'tmp:pair', member: [member] })

	it('does not look at them', async () => {
		const table = (member: string) => rule(member, { decisionTable: { key: `${member}Table`, inputs: [side(member)], outputs: [{ key: 'lit', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: ['on', 'off'].map(state => ({ key: state, when: { [member]: state }, then: { lit: state === 'on' } })) } })
		const lit = (member: string, value: boolean) => op('eq', { output: `${member}Table.lit` }, { literal: { type: 'boolean', value } })
		expect(await checked({ holds: op('any', lit('left', false), lit('right', true)) }, [pair, table('left'), table('right')])).toMatchObject({ status: 'proved', codes: [] })
		expect((await checked({ holds: lit('left', false) }, [pair, table('left'), table('right')])).status).toBe('counterexample')
	})

	it('still finds the real counterexample, and does not count a gap there', async () => {
		const level = (rules: readonly unknown[]) => rule('both', { decisionTable: { key: 'both', inputs: [side('left'), side('right')], outputs: [{ key: 'n', type: range(0, 9) }], hitPolicy: 'first', rules } })
		const n = { output: 'both.n' }
		const all = [{ key: 'odd', when: { left: 'on', right: 'off' }, then: { n: '5' } }, { key: 'on', when: { left: 'on' }, then: { n: '2' } }, { key: 'rest', when: {}, then: { n: '0' } }]
		// 5 走不到；一起開的時候是 2。
		expect((await checked({ holds: op('lt', n, int(2)) }, [pair, level(all)])).status).toBe('counterexample')
		expect((await checked({ holds: op('neq', n, int(5)) }, [pair, level(all)])).status).toBe('proved')
		const gap = [{ key: 'on', when: { left: 'on', right: 'on' }, then: { n: '2' } }, { key: 'off', when: { left: 'off', right: 'off' }, then: { n: '0' } }]
		expect((await checked({ holds: op('neq', n, int(5)) }, [pair, level(gap)])).status).toBe('proved')
	})
})

describe('an output read with the second inputs', () => {
	it('is computed again from them', async () => {
		// 4 是 name，下一個 5 是 plain：以前當成輸出沒有變，說成證明了。
		const { status, inputs } = await checked({ followUp: { thing: NEXT }, holds: op('any', by('plain'), by('name', { run: 'followUp' })) })
		expect({ status, inputs }).toEqual({ status: 'counterexample', inputs: { thing: '4' } })
		expect((await checked({ followUp: { thing: NEXT }, holds: op('any', by('name'), by('plain', { run: 'followUp' })) })).status).toBe('proved')
		const price = [fee(), noun('price', range(0, 9), { definedBy: { output: 'fee.amount' } })]
		expect((await checked({ followUp: { thing: NEXT }, holds: op('gte', { noun: 'price', run: 'followUp' }, { noun: 'price' }) }, price)).status).toBe('proved')
		expect((await checked({ followUp: { thing: NEXT }, holds: op('eq', { noun: 'price', run: 'followUp' }, { noun: 'price' }) }, price))).toMatchObject({ status: 'counterexample', inputs: { thing: '4' } })
	})

	it('is not proved when they have no single answer, or never happen', async () => {
		const property = { assume: op('neq', THING, int(4)), followUp: { thing: NEXT }, holds: op('any', by('name'), by('plain', { run: 'followUp' })) }
		const gap = await checked(property, [pick(GAP)])
		expect(gap).toMatchObject({ status: 'incomplete', settled: true })
		expect(gap.message).toContain('with the follow-up inputs, the decision table of the output pick.by has no single answer')
		const declared = await checked(property, [pick(GAP, { infeasible: [{ when: { thing: '4' }, why: '不會是 4。' }] })])
		expect(declared.status).toBe('incomplete')
		expect(declared.message).toContain('declares impossible')
		expect((await checked({ ...property, assume: op('gte', THING, int(5)) }, [pick(GAP)])).status).toBe('proved')
	})

	it('needs no second answer when the follow-up leaves the inputs of the table alone', async () => {
		const other = { assume: op('neq', THING, int(4)), followUp: { other: int(1) }, holds: op('any', by('name'), by('plain', { run: 'followUp' })) }
		expect((await checked(other, [noun('other', range(0, 9)), pick(GAP)])).status).toBe('proved')
	})
})

describe('an anchor with an assume', () => {
	const anchored = async (assume: unknown, predicate: unknown, operations: readonly SemanticOperation[] = [pick()]) => {
		const { aliases, found } = await workspace([LAMP, ...operations, rule('a', { anchors: [{ lifecycleId: 'tmp:lamp', state: 'on', kind: 'invariant', predicate: 'fine', assume }], expression: { predicates: { fine: { predicate } } } })])
		return found.filter(item => item.node === aliases['tmp:a'] && item.code.startsWith('anchor.') && item.path.endsWith('/assume')).map(item => ({ code: item.code, inputs: item.sampling?.inputs && Object.values(item.sampling.inputs), settled: item.sampling?.settled, message: item.message }))
	}

	it('takes the outputs from the table', async () => {
		expect(await anchored(op('gte', THING, int(0)), NEVER_BOTH)).toEqual([])
		expect(await anchored(by('name'), op('lte', THING, int(4)))).toEqual([])
		expect(await anchored(op('gte', THING, int(5)), by('name'))).toMatchObject([{ code: 'anchor.assume_counterexample', inputs: ['5'] }])
	})

	it('never holds when the table gives its outputs only apart, though each may come out by itself (D579 (4))', async () => {
		expect((await anchored(op('all', by('name'), how('edit')), op('gte', THING, int(9)))).map(item => item.code)).toEqual(['anchor.assume_vacuous'])
		// 表有輸入沒有單一答案時不能說永遠不成立，照舊是沒有檢查完。
		expect((await anchored(op('all', by('name'), how('edit')), op('gte', THING, int(9)), [pick(GAP)])).map(item => item.code)).toEqual(['anchor.sampling_incomplete'])
	})

	it('did not finish when an input has no single answer', async () => {
		const [finding, ...rest] = await anchored(op('gte', THING, int(0)), NEVER_BOTH, [pick(GAP)])
		expect(rest).toEqual([])
		expect(finding).toMatchObject({ code: 'anchor.sampling_incomplete', settled: true })
		expect(finding!.message).toContain('has no single answer for some inputs (no rule answers them), for example')
		expect(await anchored(op('neq', THING, int(4)), NEVER_BOTH, [pick(GAP)])).toEqual([])
	})

	it('is not settled when the other inputs were not checked either', async () => {
		// 每一組輸入都超過求值的上限。
		let power: unknown = { noun: 'huge' }
		for (let at = 0; at < 10; at++) power = op('mul', power, power)
		const huge = noun('huge', { type: 'integer', min: '10' })
		const [finding] = await anchored(op('gte', power, int(0)), NEVER_BOTH, [pick(GAP), huge])
		expect(finding).toMatchObject({ code: 'anchor.sampling_incomplete', settled: undefined })
		expect(finding!.message).toContain('and for the other inputs,')
	})
})

describe('the checks of a formula or Predicate on its own (D468)', () => {
	it('still take any value of the type of the output', async () => {
		const { found } = await workspace([pick(), rule('r', { expression: { formulas: { cost: { type: range(0, 1), expression: { op: 'if', condition: NEVER_BOTH, then: int(1), else: int(2) } } } } })])
		expect(found.filter(item => item.kind === 'knownContradiction').map(item => item.code)).toEqual(['formula.result_out_of_range'])
	})
})
