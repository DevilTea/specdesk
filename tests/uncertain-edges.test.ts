import { rm } from 'node:fs/promises'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { handoffLifecycles } from '../src/platform/handoff/structured'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { computeCoverage, lifecycleFacts, necessaryAssertionFailures } from '../src/platform/semantic/coverage'
import { guardAbstraction } from '../src/platform/semantic/guard-abstraction'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { expressionWorkspace, indexOf, stored, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 靠不確定的邊得到的結論不能說確定（11 §7.4，D568）：因為求不出值才留著的邊，不知道那個事件會不會發生。
// 驗收條件來自 D568 的規則：只靠確定的邊就成立的照說，要經過不確定的邊的是檢查沒有完成，而且寫出是哪個操作或事件的哪一個條件。

const cleanup: string[] = []
beforeEach(() => {
	clearNameCache()
	clearDerivedIndexCache()
	clearFocusedCache()
})
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

const noun = (key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type } })
const outcome = (key: string, kind: 'success' | 'failure', events: readonly (readonly [string, string?])[] = []) => ({ key, code: key.toUpperCase(), title: key, kind, ...(events.length > 0 ? { events: events.map(([name, whenUnavailable]) => ({ lifecycleId: 'tmp:trip', event: name, ...(whenUnavailable === undefined ? {} : { whenUnavailable }) })) } : {}) })
const operation = (key: string, outcomes: readonly unknown[], extra: Readonly<Record<string, unknown>> = {}): SemanticOperation => ({ op: 'create', kind: 'operation', alias: `tmp:${key}`, data: { key, title: key, outcomes, ...extra } })
const rule = (alias: string, data: Readonly<Record<string, unknown>>): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${alias}`, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } })
const predicate = (key: string, value: unknown) => rule(`${key}Rule`, { expression: { predicates: { [key]: { predicate: value } } } })
const condition = (alias: string, on: string, target: string, value: unknown) => rule(alias, { anchors: [{ operationId: on, kind: 'condition', outcome: target, predicate: alias }], expression: { predicates: { [alias]: { predicate: value } } } })
/** 決定一個操作的結果的表。 */
const decide = (alias: string, on: string, inputs: readonly unknown[], rules: readonly (readonly [Readonly<Record<string, unknown>>, string])[], hitPolicy = 'first') => rule(alias, { anchors: [{ operationId: on, kind: 'condition' }], decisionTable: { key: `${alias}Table`, inputs, outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy, rules: rules.map(([when, result], at) => ({ key: `r${at}`, ...(Object.keys(when).length > 0 ? { when } : {}), then: { result } })) } })
/** 環境事件的 guard 表：`yes` 時會發生，`no` 時不會。 */
const guard = (name: string, column: string, yes: unknown, no: unknown) => rule(`${name}Guard`, { anchors: [{ lifecycleId: 'tmp:trip', event: name, kind: 'condition' }], decisionTable: { key: `${name}Guard`, inputs: [column], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'y', when: { [column]: yes }, then: { ok: true } }, { key: 'n', when: { [column]: no }, then: { ok: false } }], guards: [{ event: name, output: 'ok', values: [true] }] } })
const int = (value: string) => ({ literal: { type: 'integer', value } })
const all = (...args: unknown[]) => ({ op: 'all', args })
const is = (state: string) => ({ kind: 'state', is: state })

const NOTE = noun('note', { type: 'integer', min: '0', max: '9', optional: true })
const APPROVALS = noun('approvals', { type: 'integer', min: '0', max: '9' })
/** 備註可以不給：沒有給時求不出值。 */
const noted = { op: 'gte', args: [{ noun: 'note' }, int('1')] }
const asked = all({ op: 'isPresent', args: [{ noun: 'note' }] }, noted)
const never = { op: 'gte', args: [{ op: 'div', args: [int('6'), int('0')], scale: 0, rounding: 'floor' }, int('2')] }

type States = Readonly<Record<string, Readonly<Record<string, string>>>>
const LINE: States = { waiting: { send: 'sent' }, sent: { inspect: 'inspected' }, inspected: {} }
/** 不能走到 `target`，和走得到 `target`；兩個都是必要的。 */
const about = (target: string) => ({ never: { kind: 'invariant', assert: { kind: 'not', of: is(target) } }, can: { kind: 'reachability', assert: is(target) } })
const machine = (states: States, assertions: Readonly<Record<string, unknown>>, conditions: readonly string[] = []) => keyViewOf({ subject: { title: '包裹', summary: '行程' }, model: { kind: 'fsm', id: 'trip', initial: 'waiting', states: Object.fromEntries(Object.entries(states).map(([name, on]) => [name, Object.keys(on).length > 0 ? { on } : {}])), assertions }, assertions: Object.fromEntries(Object.keys(assertions).map(key => [key, { necessary: true }])), ...(conditions.length > 0 ? { events: Object.fromEntries(conditions.map(name => [name, { condition: true }])) } : {}) } as never)

const analyze = async (extra: readonly SemanticOperation[], lifecycle: unknown) => {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '寄件', summary: '寄件的規則。' } }, { op: 'create', kind: 'lifecycle', alias: 'tmp:trip', data: lifecycle } as SemanticOperation, ...extra])
	const id = aliases['tmp:trip']!
	const index = await indexOf(engine)
	const data = await stored(engine, 'lifecycle', id)
	const result = await guardAbstraction(id, data, { world: indexWorld(index), lifecycles: indexLifecycleResolver(index) })
	const keys = new Map(Object.values(data.machines as Record<string, { assertions?: Record<string, { key: string }> }>).flatMap(item => Object.entries(item.assertions ?? {}).map(([key, value]) => [key, value.key] as const)))
	const own = result.findings.filter(item => ['lifecycle.assertion_failed', 'lifecycle.guard_check_incomplete', 'lifecycle.state_unreachable_under_guards'].includes(item.code))
	return {
		engine, index, id, data, result, aliases,
		/** 每個 assertion 的結論。 */
		concluded: Object.fromEntries([...result.assertions].map(([path, status]) => [[...keys].find(([key]) => path.includes(key.replaceAll('-', '')))?.[1] ?? path, status])),
		/** 位置（assertion 的 key）、代碼、種類。 */
		found: own.map(item => [item.assertion === undefined ? undefined : keys.get(item.assertion), item.code.replace('lifecycle.', ''), item.kind]),
		messages: own.map(item => item.message),
	}
}

const SEND = operation('sendParcel', [outcome('sent', 'success', [['send', 'refused']]), outcome('refused', 'failure')])
const INSPECT = operation('inspectParcel', [outcome('inspected', 'success', [['inspect', 'skipped']]), outcome('skipped', 'failure')])
/** 寄出要 `ready` 成立，檢查是它不成立時的失敗結果觸發的：兩個都發生只能是它求不出值。 */
const opposite = [SEND, operation('inspectParcel', [outcome('ok', 'success'), outcome('inspected', 'failure', [['inspect', 'gone']]), outcome('gone', 'failure')]), ...[['sendParcel', 'refused'], ['inspectParcel', 'inspected']].map(([on, target]) => rule(`${on}Rule`, { anchors: [{ operationId: on, kind: 'condition', outcome: target, predicate: 'ready' }] }))]
const tables = [decide('send', 'sendParcel', ['ready'], [[{ ready: true }, 'sent'], [{ ready: false }, 'refused']]), decide('inspect', 'inspectParcel', ['ready'], [[{ ready: false }, 'inspected'], [{ ready: true }, 'skipped']])]
const UNSETTLED = (key: string) => [key, 'guard_check_incomplete', 'checkIncomplete']

describe('conclusions that rest on an edge whose condition cannot be worked out (D568)', () => {
	it.each<readonly [string, readonly SemanticOperation[], readonly string[], RegExp]>([
		['conditions of operations', opposite, [], /send \(the operation sendParcel: ready may have no value\); inspect \(the operation inspectParcel: ready may have no value\)/u],
		['tables that decide the outcome', [SEND, INSPECT, ...tables], [], /send \(the operation sendParcel: ready may have no value\); inspect \(the operation inspectParcel: ready may have no value\)/u],
		['guard tables of environment events', [guard('send', 'ready', true, false), guard('inspect', 'ready', false, true)], ['send', 'inspect'], /send \(the decision table sendGuard: ready may have no value\); inspect \(the decision table inspectGuard: ready may have no value\)/u],
	])('does not settle a counterexample or a way that needs it: %s', async (_, rules, conditions, why) => {
		const unsettled = await analyze([NOTE, predicate('ready', noted), ...rules], machine(LINE, about('inspected'), conditions))
		expect(unsettled.concluded).toEqual({ never: 'incomplete', can: 'incomplete' })
		// 沒有證明走不到，照 D565 不列。
		expect(unsettled.found.sort()).toEqual([UNSETTLED('can'), UNSETTLED('never')])
		for (const message of unsettled.messages) {
			expect(message).toMatch(why)
			expect(message).toContain('witness events [send, inspect]')
			expect(message).toContain('ready = no value (not proved to always have one)')
			expect(message).toContain('D568')
		}
		// 先問過有沒有給的一定求得出：照舊是證明走不到。
		const settled = await analyze([NOTE, predicate('ready', asked), ...rules], machine(LINE, about('inspected'), conditions))
		expect(settled.concluded).toEqual({ never: 'pass', can: 'fail' })
	}, 60_000)

	it('keeps a counterexample and a way that only take certain edges', async () => {
		// 另一條路不看備註：確定的反例照樣擋，走法也只寫確定的邊。
		const { concluded, found, messages } = await analyze([NOTE, predicate('ready', noted), SEND, INSPECT, ...tables], machine({ ...LINE, waiting: { send: 'sent', carry: 'handed' }, handed: { check: 'inspected' } }, about('inspected')))
		expect(concluded).toEqual({ never: 'fail', can: 'pass' })
		expect(found).toEqual([['never', 'assertion_failed', 'knownContradiction']])
		expect(messages[0]).toContain('witness events [carry, check]')
	}, 60_000)

	it('keeps a conclusion some value settles, whatever another value leaves open', async () => {
		// 只有寄出要看備註：備註至少 1 時確定會寄出，沒有給時不知道，結論已經有了。
		const { concluded, found } = await analyze([NOTE, predicate('ready', noted), SEND, tables[0]!], machine(LINE, about('inspected')))
		expect(concluded).toEqual({ never: 'fail', can: 'pass' })
		expect(found).toEqual([['never', 'assertion_failed', 'knownContradiction']])
	}, 60_000)

	it('folds the values one event reads without losing that it may not happen', async () => {
		// 除以 0 怎麼給值都求不出：寄出只有「不知道」一種。
		const zero = await analyze([predicate('ready', never), SEND, tables[0]!], machine(LINE, about('sent')))
		expect(zero.concluded).toEqual({ never: 'incomplete', can: 'incomplete' })
		expect(zero.messages[0]).toContain('the conditions of the operations that trigger send = not settled')
		expect(zero.messages[0]).toContain('send (the operation sendParcel: ready may have no value)')
		expect(zero.result.statistics?.combinations).toBe(1)
		// 沒有規則看的欄求不出值，整張表也沒有答案。每一列都給同一個結果時，有沒有答案都一樣（D565）：事件不受限，沒有 guard 要套用。
		const unread = async (rules: Parameters<typeof decide>[3]) => (await analyze([APPROVALS, predicate('ready', never), SEND, decide('send', 'sendParcel', ['ready', 'approvals'], rules)], machine(LINE, about('sent')))).concluded
		expect(await unread([[{ approvals: { gte: '5' } }, 'sent'], [{}, 'refused']])).toEqual({ never: 'incomplete', can: 'incomplete' })
		expect(await unread([[{}, 'sent']])).toEqual({})
	}, 60_000)

	it('still checks the rest when a column no rule looks at has no answer in some state', async () => {
		// `grade` 只有寄出之後有答案。兩張表都有這一欄，但是沒有規則看它：只影響表有沒有答案。
		const grade = rule('grade', { decisionTable: { key: 'gradeTable', inputs: [{ lifecycleId: 'tmp:trip' }], outputs: [{ key: 'points', type: { type: 'integer', min: '0', max: '9' } }], hitPolicy: 'first', rules: [{ key: 'r', when: { trip: 'sent' }, then: { points: '5' } }] } })
		const run = async (sent: string, target: string) => (await analyze([APPROVALS, SEND, INSPECT, grade, decide('send', 'sendParcel', [{ output: 'gradeTable.points' }, 'approvals'], [[{ approvals: { gte: '5' } }, sent], [{}, 'refused']]), decide('inspect', 'inspectParcel', [{ output: 'gradeTable.points' }], [[{}, 'inspected']])], machine(LINE, about(target)))).concluded
		expect(await run('refused', 'sent')).toEqual({ never: 'pass', can: 'fail' })
		expect(await run('sent', 'sent')).toEqual({ never: 'incomplete', can: 'incomplete' })
	}, 60_000)

	it('says that the Rules may have no value when only the params of the operation make the event uncertain', async () => {
		// 核准數至少 5 才寄；備註是參數，沒有給時整張表沒有答案。事件不是不受限，假設要寫出「或那些 Rule 可能求不出值」。
		const send = operation('sendParcel', [outcome('sent', 'success', [['send', 'refused']]), outcome('refused', 'failure')], { params: ['note'] })
		const run = async (value: unknown) => analyze([NOTE, APPROVALS, predicate('ready', value), send, decide('send', 'sendParcel', ['ready', 'approvals'], [[{ approvals: { gte: '5' } }, 'sent'], [{}, 'refused']])], machine({ waiting: { send: 'sent' }, sent: { back: 'waiting' } }, { stay: { kind: 'invariant', assert: { kind: 'not', of: is('sent') } } }))
		for (const value of [noted, asked]) {
			const { concluded, messages } = await run(value)
			expect(concluded).toEqual({ stay: 'fail' })
			expect(messages[0]).toContain('or may have no value')
		}
	}, 60_000)

	it('looks at every way for the obligations about what follows', async () => {
		const states = (assertions: Readonly<Record<string, unknown>>) => machine({ waiting: { send: 'sent' }, sent: { inspect: 'waiting' } }, assertions)
		const home = { kind: 'recoverability', assert: is('waiting') }
		const soon = { kind: 'response', when: is('sent'), assert: is('waiting'), within: 1 }
		// 兩條邊都不確定：都在、都不在時都回得去，只有寄出發生時回不去。
		const both = await analyze([predicate('ready', never), SEND, INSPECT, ...tables], states({ home, soon }))
		expect(both.concluded).toEqual({ home: 'incomplete', soon: 'incomplete' })
		expect(both.messages.every(message => message.includes('inspect (the operation inspectParcel: ready may have no value)'))).toBe(true)
		// 只有去的那一條不確定：去得了就一定回得來。
		const back = await analyze([NOTE, predicate('ready', noted), SEND, tables[0]!], states({ home, soon }))
		expect(back.concluded).toEqual({ home: 'pass', soon: 'pass' })
		// 寄出確定、回來的不確定。備註是 1 以上時檢查一定不會發生，那一組已經是確定的反例。
		const out = await analyze([NOTE, predicate('ready', noted), INSPECT, tables[1]!], states({ home, soon }))
		expect(out.concluded).toEqual({ home: 'fail', soon: 'fail' })
		const zero = await analyze([predicate('ready', never), INSPECT, tables[1]!], states({ home, soon }))
		expect(zero.concluded).toEqual({ home: 'incomplete', soon: 'incomplete' })
	}, 90_000)

	it('does not know which success it is where a table without an answer may give none', async () => {
		// 表給過 `held`、其他是缺口：備註沒有給時，可能是 `held`，也可能什麼都沒給，那時 `sent` 也可能。
		const several = operation('sendParcel', [outcome('held', 'success'), outcome('sent', 'success', [['send', 'refused']]), outcome('refused', 'failure')])
		const many = [predicate('enough', { op: 'gte', args: [{ noun: 'approvals' }, int('5')] }), rule('many', { anchors: [{ operationId: 'sendParcel', kind: 'condition', outcome: 'refused', predicate: 'enough' }] })]
		const run = async (value: unknown) => (await analyze([NOTE, APPROVALS, predicate('ready', value), several, ...many, decide('send', 'sendParcel', ['ready', 'enough'], [[{ enough: true }, 'held']])], machine(LINE, about('sent')))).concluded
		expect(await run(noted)).toEqual({ never: 'incomplete', can: 'incomplete' })
		expect(await run(asked)).toEqual({ never: 'pass', can: 'fail' })
	}, 60_000)

	it('trusts an outcome that no table without an answer can change', async () => {
		const failing = (order: readonly string[]) => operation('inspectParcel', [outcome('ok', 'success'), ...order.map(key => outcome(key, 'failure', key === 'inspected' ? [['inspect', 'gone']] : [])), outcome('gone', 'failure')])
		const cases = async (order: readonly string[], given: string) => (await analyze([predicate('ready', never), APPROVALS, failing(order), condition('few', 'inspectParcel', 'inspected', { op: 'gte', args: [{ noun: 'approvals' }, int('5')] }), decide('late', 'inspectParcel', ['ready'], [[{ ready: true }, given], [{}, 'ok']])], machine({ waiting: { inspect: 'inspected' }, inspected: {} }, about('inspected')))).concluded
		// 核准不夠就給 `inspected`；表沒有答案時最多給排在後面的 `refused`，改變不了它。
		expect(await cases(['inspected', 'refused'], 'refused')).toEqual({ never: 'fail', can: 'pass' })
		// 表可能給排在前面的 `refused`：不知道是哪一個。
		expect(await cases(['refused', 'inspected'], 'refused')).toEqual({ never: 'incomplete', can: 'incomplete' })
	}, 60_000)

	it('tells what a call decides from what only a call without an answer could do', async () => {
		// 寄出看核准數（不是參數），備註是參數、沒有規則看它。檢查要核准不到 5：寄得出又檢查得到，只能是那次呼叫沒有答案。
		const send = operation('sendParcel', [outcome('sent', 'success', [['send', 'refused']]), outcome('refused', 'failure')], { params: ['note'] })
		const rules = [send, decide('send', 'sendParcel', ['ready', 'approvals'], [[{ approvals: { gte: '5' } }, 'sent'], [{}, 'refused']]), INSPECT, decide('inspect', 'inspectParcel', ['approvals'], [[{ approvals: { lt: '5' } }, 'inspected'], [{}, 'skipped']])]
		const run = async (value: unknown, target: string) => analyze([NOTE, APPROVALS, predicate('ready', value), ...rules], machine(LINE, about(target)))
		// 給了備註的呼叫一定寄得出。
		expect((await run(noted, 'sent')).concluded).toEqual({ never: 'fail', can: 'pass' })
		const { concluded, messages } = await run(noted, 'inspected')
		expect(concluded).toEqual({ never: 'incomplete', can: 'incomplete' })
		expect(messages[0]).toContain('the decision table sendTable may have no answer for some values of the params')
		expect((await run(asked, 'inspected')).concluded).toEqual({ never: 'pass', can: 'fail' })
		// 每次呼叫都沒有答案：寄不寄得出也不知道。
		expect((await run(all(never, noted), 'sent')).concluded).toEqual({ never: 'incomplete', can: 'incomplete' })
		// 同一個事件來回：都發生、都不發生時都回得去；有一次呼叫沒有答案時，去了可能回不來。
		const few = decide('send', 'sendParcel', ['ready', 'approvals'], [[{ approvals: { lt: '5' } }, 'sent'], [{}, 'refused']])
		const round = async (value: unknown) => (await analyze([NOTE, APPROVALS, predicate('ready', value), send, few], machine({ waiting: { send: 'sent' }, sent: { send: 'waiting' } }, { home: { kind: 'recoverability', assert: is('waiting') } }))).concluded
		expect(await round(noted)).toEqual({ home: 'incomplete' })
		expect(await round(asked)).toEqual({ home: 'pass' })
	}, 90_000)

	it('leaves the params to each call, unless no value of them gives an answer', async () => {
		const withNote = operation('sendParcel', [outcome('sent', 'success', [['send', 'refused']]), outcome('refused', 'failure')], { params: ['note', 'approvals'] })
		const run = async (value: unknown, rules: readonly SemanticOperation[]) => {
			const { concluded, found } = await analyze([NOTE, APPROVALS, predicate('ready', value), withNote, ...rules], machine(LINE, about('sent')))
			return Object.keys(concluded).length > 0 ? concluded : found
		}
		// 給了備註的呼叫一定有答案：事件不受限，就是原本的分析。
		const unrestricted = [['never', 'assertion_failed', 'knownContradiction']]
		expect(await run(noted, [tables[0]!])).toEqual(unrestricted)
		const zero = all(never, noted)
		expect(await run(zero, [tables[0]!])).toEqual({ never: 'incomplete', can: 'incomplete' })
		// 每次呼叫都沒有答案，和有的呼叫沒有答案，原因的說法不同。
		const { messages } = await analyze([NOTE, APPROVALS, predicate('ready', zero), withNote, tables[0]!], machine(LINE, about('sent')))
		expect(messages[0]).toContain('the decision table sendTable never has an answer')
		expect(await run(zero, [condition('ok', 'sendParcel', 'refused', { predicate: 'ready' })])).toEqual({ never: 'incomplete', can: 'incomplete' })
		expect(await run(noted, [condition('ok', 'sendParcel', 'refused', { predicate: 'ready' })])).toEqual(unrestricted)
	}, 60_000)

	it('does not let an example row pass through a table that never has an answer', async () => {
		// 讀參數的欄怎麼呼叫都求不出：表不會有答案，這一列的核准數夠也不能說會寄出。
		const withNote = operation('sendParcel', [outcome('sent', 'success', [['send', 'refused']]), outcome('refused', 'failure')], { params: ['note'] })
		const run = async (value: unknown, approvals: string) => {
			const scenario: SemanticOperation = { op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 's', given: ['開始'], when: ['看看'], then: ['結束'], demonstrates: ['tmp:send'], eventPath: { lifecycleId: 'tmp:trip', events: ['send'] }, examples: { inputs: ['approvals'], expects: [], rows: [{ title: 'r', source: 'requirement', values: { approvals }, expect: {} }] } } } as SemanticOperation
			const { engine, aliases } = await analyze([NOTE, APPROVALS, predicate('ready', value), withNote, decide('send', 'sendParcel', ['ready', 'approvals'], [[{ approvals: { gte: '5' } }, 'sent'], [{}, 'refused']]), scenario], machine(LINE, about('sent')))
			return (await validate(engine)).filter(item => item.file === `semantic/scenarios/${aliases['tmp:s']}.json` && item.code.startsWith('example.')).map(item => [item.code, item.message.includes('the decision table sendTable never has an answer')])
		}
		for (const approvals of ['3', '6']) expect(await run(all(never, noted), approvals)).toEqual([['example.not_evaluable', true]])
		expect(await run(noted, '3')).toEqual([['example.not_evaluable', false]])
		expect(await run(noted, '6')).toEqual([])
	}, 60_000)

	it('does not count as failed or as finished anywhere else', async () => {
		const anchored = rule('known', { anchors: [{ lifecycleId: 'tmp:trip', state: 'sent', kind: 'invariant' }] })
		const read = async (value: unknown) => {
			const { engine, index, id, data, result, aliases } = await analyze([NOTE, predicate('ready', value), SEND, INSPECT, ...tables, anchored], machine(LINE, about('inspected')))
			const coverage = await computeCoverage(index)
			const [handoff] = handoffLifecycles(index, { lifecycles: [{ id, relations: [], from: [] }] } as never, [], () => undefined, item => item, () => result)
			return {
				failures: necessaryAssertionFailures(data, lifecycleFacts(data), result),
				cell: coverage.rows.find(row => row.nodeId === aliases['tmp:known'])?.lifecycle.map(cell => cell.status),
				handoff: handoff!.assertions.map(item => [item.key, item.underGuards]).sort(),
				blocking: (await validate(engine)).filter(item => item.kind === 'knownContradiction').map(item => item.code),
			}
		}
		expect(await read(noted)).toEqual({ failures: [], cell: ['check_incomplete'], handoff: [['can', 'incomplete'], ['never', 'incomplete']], blocking: [] })
		// 對照：證明走不到時，走得到的那一個確定不成立。
		expect(await read(asked)).toEqual({ failures: ['can'], cell: ['necessary_assertion_failed'], handoff: [['can', 'fail'], ['never', 'pass']], blocking: ['lifecycle.assertion_failed'] })
	}, 60_000)
})

describe('a failure outcome of a table without an answer (D568)', () => {
	/** 檢查是失敗的結果 `inspected` 觸發的；寄出要核准不到 3。 */
	const failing = operation('inspectParcel', [outcome('ok', 'success'), outcome('early', 'failure'), outcome('inspected', 'failure', [['inspect', 'gone']]), outcome('gone', 'failure')])
	const few = decide('send', 'sendParcel', ['approvals'], [[{ approvals: { lt: '3' } }, 'sent'], [{}, 'refused']])
	const many = { approvals: { gte: '7' } }
	const some = { approvals: { gte: '3', lt: '7' } }
	const run = async (rules: readonly SemanticOperation[]) => analyze([APPROVALS, SEND, few, failing, ...rules], machine(LINE, about('inspected')))

	it('keeps the edge, uncertain, where the table has a gap', async () => {
		const gap = await run([decide('look', 'inspectParcel', ['approvals'], [[many, 'inspected'], [some, 'ok']])])
		expect(gap.concluded).toEqual({ never: 'incomplete', can: 'incomplete' })
		expect(gap.found.sort()).toEqual([UNSETTLED('can'), UNSETTLED('never')])
		expect(gap.messages[0]).toContain('inspect (the operation inspectParcel: the decision table lookTable has no rule for some values)')
		const full = await run([decide('look', 'inspectParcel', ['approvals'], [[many, 'inspected'], [{}, 'ok']])])
		expect(full.concluded).toEqual({ never: 'pass', can: 'fail' })
		expect(full.found).toContainEqual([undefined, 'state_unreachable_under_guards', 'unfinished'])
	}, 60_000)

	it('keeps what it said where the rows of the table contradict each other', async () => {
		// 核准不到 3 時兩列都符合：表自己有診斷，邊照舊算確定（docs/plan/strictness.md）。
		const rows = (low: string): Parameters<typeof decide>[3] => [[many, 'inspected'], [some, 'ok'], [{ approvals: { lt: '3' } }, 'ok'], [{ approvals: { lt: '3' } }, low]]
		const clash = await run([decide('look', 'inspectParcel', ['approvals'], rows('inspected'), 'unique')])
		expect(clash.concluded).toEqual({ never: 'fail', can: 'pass' })
		const agreed = await run([decide('look', 'inspectParcel', ['approvals'], rows('ok'), 'unique')])
		expect(agreed.concluded).toEqual({ never: 'pass', can: 'fail' })
	}, 60_000)

	it('removes it where the outcome is decided without the table', async () => {
		const table = decide('look', 'inspectParcel', ['approvals'], [[many, 'inspected'], [some, 'ok']])
		// 核准不到 3 時另一條條件先給排在前面的 `early`。
		const early = await run([table, condition('enough', 'inspectParcel', 'early', { op: 'gte', args: [{ noun: 'approvals' }, int('0')] })])
		expect(early.concluded.never).toBe('incomplete')
		const decided = await run([table, decide('first', 'inspectParcel', ['approvals'], [[{ approvals: { lt: '3' } }, 'early'], [{}, 'ok']])])
		expect(decided.concluded).toEqual({ never: 'pass', can: 'fail' })
		// 表怎麼填都給不出 `inspected`：有缺口也不會是它。
		const other = await run([decide('look', 'inspectParcel', ['approvals'], [[many, 'gone'], [some, 'ok']]), condition('sealed', 'inspectParcel', 'inspected', { op: 'lt', args: [{ noun: 'approvals' }, int('9')] })])
		expect(other.found.some(([, code]) => code === 'guard_check_incomplete')).toBe(false)
	}, 60_000)

	it('does not contradict an example row that falls in the gap', async () => {
		const scenario = (approvals: string): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: `tmp:s${approvals}`, data: { title: approvals, given: ['開始'], when: ['看看'], then: ['結束'], demonstrates: ['tmp:look'], eventPath: { lifecycleId: 'tmp:trip', events: ['inspect'] }, examples: { inputs: ['approvals'], expects: [], rows: [{ title: 'r', source: 'requirement', values: { approvals }, expect: {} }] } } } as SemanticOperation)
		const { engine, aliases } = await analyze([APPROVALS, failing, decide('look', 'inspectParcel', ['approvals'], [[many, 'inspected'], [some, 'ok']]), scenario('1'), scenario('5'), scenario('8')], machine({ waiting: { inspect: 'inspected' }, inspected: {} }, about('inspected')))
		const list = await validate(engine)
		const codes = (alias: string) => list.filter(item => item.file === `semantic/scenarios/${aliases[alias]}.json` && item.code.startsWith('example.')).map(item => [item.code, item.message.includes('the decision table lookTable has no rule for some values')])
		expect(codes('tmp:s1')).toEqual([['example.not_evaluable', true]])
		expect(codes('tmp:s5')).toEqual([['example.mismatch', false]])
		expect(codes('tmp:s8')).toEqual([])
	}, 60_000)

	it('says what an example row cannot work out when the gap may not be reached either', async () => {
		// 缺口要備註的條件成立才落得到；這一列沒有給備註，條件和表都求不出。
		const scenario: SemanticOperation = { op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 's', given: ['開始'], when: ['看看'], then: ['結束'], demonstrates: ['tmp:look'], eventPath: { lifecycleId: 'tmp:trip', events: ['inspect'] }, examples: { inputs: ['approvals', 'note'], expects: [], rows: [{ title: 'r', source: 'requirement', values: { approvals: '1', note: null }, expect: {} }] } } } as SemanticOperation
		const { engine, aliases } = await analyze([NOTE, APPROVALS, failing, predicate('ready', noted), decide('look', 'inspectParcel', ['approvals', 'ready'], [[many, 'inspected'], [some, 'ok'], [{ ready: false }, 'ok']]), scenario], machine({ waiting: { inspect: 'inspected' }, inspected: {} }, about('inspected')))
		const list = (await validate(engine)).filter(item => item.file === `semantic/scenarios/${aliases['tmp:s']}.json` && item.code.startsWith('example.'))
		expect(list.map(item => [item.code, item.message.includes('ready')])).toEqual([['example.not_evaluable', true]])
	}, 60_000)
})

describe('what one operation may give, taken together (D568, D565 (5))', () => {
	const two = (extra: readonly unknown[], more: Readonly<Record<string, unknown>> = {}) => operation('sendParcel', [outcome('sent', 'success', [['send', 'refused']]), ...extra, outcome('refused', 'failure')], more)
	const express = outcome('express', 'success', [['send', 'refused']])
	const late = outcome('late', 'failure', [['send', 'refused']])
	const either = (other: string) => decide('send', 'sendParcel', ['ready'], [[{ ready: true }, 'sent'], [{ ready: false }, other]])
	/** 原本的分析：事件不受限。 */
	const unrestricted = [['never', 'assertion_failed', 'knownContradiction']]
	const conclude = async (rules: readonly SemanticOperation[], target = 'sent') => {
		const { concluded, found } = await analyze(rules, machine(LINE, about(target)))
		return Object.keys(concluded).length > 0 ? concluded : found
	}
	const row = (rule: string, events: readonly string[], values: Readonly<Record<string, unknown>>): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 's', given: ['開始'], when: ['看看'], then: ['結束'], demonstrates: [rule], eventPath: { lifecycleId: 'tmp:trip', events }, examples: { inputs: Object.keys(values), expects: [], rows: [{ title: 'r', source: 'requirement', values, expect: {} }] } } } as SemanticOperation)
	const checked = async (rules: readonly SemanticOperation[]) => {
		const { engine, aliases } = await analyze(rules, machine(LINE, about('sent')))
		return (await validate(engine)).filter(item => item.file === `semantic/scenarios/${aliases['tmp:s']}.json` && item.code.startsWith('example.')).map(item => item.code)
	}
	const CERTAIN = { never: 'fail', can: 'pass' }
	const OPEN = { never: 'incomplete', can: 'incomplete' }

	it.each<readonly [string, unknown, string]>([['two successes', express, 'express'], ['a success and a failure', late, 'late']])('is certain when every outcome the table can give triggers the event: %s', async (_, extra, other) => {
		// `ready` 怎麼給都求不出：表沒有答案，但是它給得出的兩個結果都會寄。
		expect(await conclude([predicate('ready', never), two([extra]), either(other)])).toEqual(unrestricted)
		// 給得出不會寄的結果時還是不知道。
		expect(await conclude([APPROVALS, predicate('ready', never), two([extra]), decide('send', 'sendParcel', ['ready', 'approvals'], [[{ approvals: { gte: '7' } }, 'refused'], [{ ready: true }, 'sent'], [{}, other]])])).toEqual(OPEN)
		// 備註可以不給：給了的照條件，沒有給的不管是哪一個都會寄。
		expect(await conclude([NOTE, predicate('ready', noted), two([extra]), either(other)])).toEqual(unrestricted)
		expect(await checked([NOTE, predicate('ready', noted), two([extra]), either(other), row('tmp:send', ['send'], { note: null })])).toEqual([])
		expect(await checked([NOTE, predicate('ready', noted), two([late, express]), either('refused'), row('tmp:send', ['send'], { note: null })])).toEqual(['example.not_evaluable'])
		// 核准不到 3 時另一條條件一定拒絕：寄不寄要看核准，不看備註。
		const enough = condition('enough', 'sendParcel', 'refused', { op: 'gte', args: [{ noun: 'approvals' }, int('3')] })
		expect(await conclude([APPROVALS, predicate('ready', never), operation('sendParcel', [outcome('refused', 'failure'), outcome('sent', 'success', [['send', 'refused']]), extra]), either(other), enough])).toEqual(CERTAIN)
	}, 90_000)

	it('does not join different operations that trigger the same event', async () => {
		// 兩個操作各在相反的時候寄，`ready` 求不出：每一個都可能不寄，不能合起來說一定有一個會。
		const other = operation('carryParcel', [outcome('carried', 'success', [['send', 'kept']]), outcome('kept', 'failure')])
		expect(await conclude([predicate('ready', never), SEND, other, either('refused'), decide('carry', 'carryParcel', ['ready'], [[{ ready: false }, 'carried'], [{ ready: true }, 'kept']])])).toEqual(OPEN)
	}, 60_000)

	it.each([['first', 0], ['last', 1]] as const)('keeps the event open where only an operation that never has an answer may trigger it, listed %s', async (_, at) => {
		// 核准至少 5 時搬運一定會觸發；不到 5 時只剩寄件，它的條件怎麼呼叫都求不出。去了可能回不來。
		const carry = [operation('carryParcel', [outcome('carried', 'success', [['send', 'kept']]), outcome('kept', 'failure')]), condition('enough', 'carryParcel', 'kept', { op: 'gte', args: [{ noun: 'approvals' }, int('5')] })]
		const open = [two([], { params: ['note'] }), condition('ok', 'sendParcel', 'refused', all(never, noted))]
		const { concluded } = await analyze([NOTE, APPROVALS, ...(at === 0 ? [...open, ...carry] : [...carry, ...open])], machine({ waiting: { send: 'sent' }, sent: { send: 'waiting' } }, { home: { kind: 'recoverability', assert: is('waiting') } }))
		expect(concluded).toEqual({ home: 'incomplete' })
	}, 60_000)

	it('joins the outcomes where the table has a gap', async () => {
		// 核准不到 2 時表沒有答案：不是 `late` 就是成功，兩個都會寄。
		const gap = decide('send', 'sendParcel', ['approvals'], [[{ approvals: { gte: '5' } }, 'late'], [{ approvals: { gte: '2', lt: '5' } }, 'refused']])
		expect(await conclude([APPROVALS, two([late]), gap])).toEqual(CERTAIN)
		expect(await checked([APPROVALS, two([late]), gap, row('tmp:send', ['send'], { approvals: '1' })])).toEqual([])
		expect(await checked([APPROVALS, two([late]), gap, row('tmp:send', ['send'], { approvals: '3' })])).toEqual(['example.mismatch'])
	}, 60_000)

	it('joins the outcomes of a condition that no value of the params lets work out', async () => {
		const zero = all(never, noted)
		const by = (extra: unknown, target: string) => [NOTE, predicate('ready', zero), two([extra], { params: ['note'] }), condition('ok', 'sendParcel', target, { predicate: 'ready' })]
		expect(await conclude(by(late, 'late'))).toEqual(unrestricted)
		expect(await conclude(by(late, 'refused'))).toEqual(OPEN)
	}, 60_000)

	it('does not contradict an example row where a condition on the params can never be worked out', async () => {
		// 條件讀參數、除以 0：怎麼呼叫都求不出，所以不能說這一列選不到觸發的結果。
		const zero = predicate('ready', { op: 'gte', args: [{ op: 'div', args: [{ op: 'coalesce', args: [{ noun: 'note' }, int('1')] }, int('0')], scale: 0, rounding: 'floor' }, int('2')] })
		const failing = operation('sendParcel', [outcome('ok', 'success'), outcome('sent', 'failure', [['send', 'gone']]), outcome('gone', 'failure')], { params: ['note'] })
		const by = (target: string) => condition('ok', 'sendParcel', target, { predicate: 'ready' })
		const at = row('tmp:ok', ['send'], { approvals: '1' })
		expect(await checked([NOTE, APPROVALS, zero, two([], { params: ['note'] }), by('refused'), at])).toEqual(['example.not_evaluable'])
		expect(await checked([NOTE, APPROVALS, zero, failing, by('sent'), at])).toEqual(['example.not_evaluable'])
		// 另一條條件在這一列確定不成立，給的也是 `sent`：不管求不出的那一條怎樣，都會寄。
		const nine = condition('nine', 'sendParcel', 'sent', { op: 'gte', args: [{ noun: 'approvals' }, int('9')] })
		expect(await checked([NOTE, APPROVALS, zero, failing, by('sent'), nine, at])).toEqual([])
	}, 60_000)

	it.each([['first', ['ready', 'enough']], ['last', ['enough', 'ready']]] as const)('does not look at which Rule comes first: the condition that cannot be worked out is %s', async (_, order) => {
		// 兩條條件都給 `inspected`。核准不到 5 時，求不出的那一條不管成不成立，都是 `inspected`。
		const look = operation('inspectParcel', [outcome('ok', 'success'), outcome('inspected', 'failure', [['inspect', 'gone']]), outcome('gone', 'failure')])
		const enough = predicate('enough', { op: 'gte', args: [{ noun: 'approvals' }, int('5')] })
		const rules = order.map((name, at) => rule(`c${at}`, { anchors: [{ operationId: 'inspectParcel', kind: 'condition', outcome: 'inspected', predicate: name }] }))
		expect(await conclude([APPROVALS, SEND, look, enough, predicate('ready', never), ...rules], 'inspected')).toEqual(CERTAIN)
		const at = (approvals: string) => checked([NOTE, APPROVALS, SEND, look, enough, predicate('ready', noted), ...rules, row('tmp:c0', ['send', 'inspect'], { note: null, approvals })])
		expect(await at('1')).toEqual([])
		expect(await at('6')).toEqual(['example.not_evaluable'])
	}, 60_000)

	it('tries every combination of the conditions that cannot be worked out, up to a number of them', async () => {
		const look = operation('inspectParcel', [outcome('ok', 'success'), outcome('inspected', 'failure', [['inspect', 'gone']]), outcome('early', 'failure', [['inspect', 'gone']]), outcome('gone', 'failure')])
		// 十條求不出的條件加上知道不成立的那一條：每一種都試過。再多一條就超過上限，當成不知道。
		const enough = predicate('enough', { op: 'gte', args: [{ noun: 'approvals' }, int('5')] })
		const many = (count: number) => [APPROVALS, SEND, look, enough, ...Array.from({ length: count }, (_, at) => condition(`zero${at}`, 'inspectParcel', 'inspected', never)), rule('last', { anchors: [{ operationId: 'inspectParcel', kind: 'condition', outcome: 'inspected', predicate: 'enough' }] })]
		expect(await conclude(many(10), 'inspected')).toEqual(CERTAIN)
		expect(await conclude(many(11), 'inspected')).toEqual(OPEN)
	}, 90_000)
})

describe('a value that follows the state and the params of the operation (11 §7.4)', () => {
	const send = operation('sendParcel', [outcome('sent', 'success', [['send', 'refused']]), outcome('refused', 'failure')], { params: ['approvals'] })
	/** 狀態和核准數一起決定分數；`gap` 時核准不到 3 沒有答案。 */
	const grade = (gap: boolean) => rule('graded', { decisionTable: { key: 'gradedTable', inputs: [{ lifecycleId: 'tmp:trip' }, 'approvals'], outputs: [{ key: 'points', type: { type: 'integer', min: '0', max: '9' } }], hitPolicy: 'first', rules: [{ key: 'good', when: { trip: 'waiting', approvals: { gte: '3' } }, then: { points: '5' } }, ...(gap ? [] : [{ key: 'other', then: { points: '0' } }])] } })
	/** 在 `waiting` 是 `then`，不然是 0，再加 1。 */
	const level = (then: unknown) => rule('sum', { expression: { formulas: { level: { type: { type: 'integer', min: '0', max: '30' }, expression: { op: 'add', args: [{ op: 'if', condition: { state: { lifecycleId: 'tmp:trip' }, in: ['waiting'] }, then, else: int('0') }, int('1')] } } } } })
	const two = (value: unknown) => ({ op: 'gte', args: [value, int('2')] })
	const refuse = rule('refuse', { anchors: [{ operationId: 'sendParcel', kind: 'condition', outcome: 'refused', predicate: 'ready' }] })
	const choose = decide('send', 'sendParcel', ['ready'], [[{ ready: true }, 'sent'], [{}, 'refused']])
	const direct = decide('send', 'sendParcel', [{ formula: 'level' }], [[{ level: { gte: '2' } }, 'sent'], [{}, 'refused']])
	const params = { noun: 'approvals' }

	it.each<readonly [string, readonly SemanticOperation[]]>([
		['a condition on a formula', [level(params), predicate('ready', two({ formula: 'level' })), refuse]],
		['a condition on the output of a decision table', [grade(false), predicate('ready', two({ output: 'gradedTable.points' })), refuse]],
		['a table that reads the formula', [level(params), direct]],
		['a table that reads a Predicate on the output', [grade(false), predicate('ready', two({ output: 'gradedTable.points' })), choose]],
	])('is left open when it always has a value: %s', async (_, rules) => {
		const { concluded, messages } = await analyze([APPROVALS, send, ...rules], machine(LINE, about('sent')))
		expect(concluded).toEqual({ never: 'fail', can: 'pass' })
		expect(messages.join('\n')).not.toMatch(/(level|ready) may have no value/u)
	}, 60_000)

	it.each<readonly [string, readonly SemanticOperation[]]>([
		// 核准數可以是 0：除以它就求不出。
		['a table that reads the formula', [level({ op: 'div', args: [int('6'), params], scale: 0, rounding: 'floor' }), direct]],
		['a condition on the output of a decision table', [grade(true), predicate('ready', two({ output: 'gradedTable.points' })), refuse]],
		['a table that reads a Predicate on the output', [grade(true), predicate('ready', two({ output: 'gradedTable.points' })), choose]],
	])('stays unsettled when it may have none: %s', async (_, rules) => {
		const { concluded, messages } = await analyze([APPROVALS, send, ...rules], machine(LINE, about('sent')))
		expect(concluded).toEqual({ never: 'incomplete', can: 'incomplete' })
		expect(messages[0]).toMatch(/(level|ready) may have no value/u)
	}, 60_000)

	it('joins the outcomes over every value it may have', async () => {
		// 核准數是 0 時求不出；求得出時不知道是多少，但是每一段都要看。
		const both = operation('sendParcel', [outcome('sent', 'success', [['send', 'refused']]), outcome('express', 'success', [['send', 'refused']]), outcome('refused', 'failure')], { params: ['approvals'] })
		const run = async (rules: Parameters<typeof decide>[3]) => (await analyze([APPROVALS, both, level({ op: 'div', args: [int('6'), params], scale: 0, rounding: 'floor' }), decide('send', 'sendParcel', [{ formula: 'level' }], rules)], machine(LINE, about('sent')))).concluded
		expect(await run([[{ level: { gte: '2' } }, 'sent'], [{}, 'express']])).toEqual({})
		expect(await run([[{ level: { gte: '4' } }, 'sent'], [{ level: { lt: '3' } }, 'express'], [{}, 'refused']])).toEqual({ never: 'incomplete', can: 'incomplete' })
	}, 60_000)
})
