import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { guardAbstraction } from '../src/platform/semantic/guard-abstraction'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { lifecycleModelOf } from '../src/platform/semantic/lifecycle-model'
import { membersReached } from '../src/platform/semantic/lifecycle-touch'
import { clearNameCache } from '../src/platform/semantic/names'
import { checkOperationInvariant, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, stored, validate, write } from './support/expressions'
import { elementsOf, keyViewOf } from './support/lifecycle-elements'

// 驗收依據：D503 (3)、D463 (2)（11 §7.3、§7.4；docs/rfc/research/state-model.md §15「D463 (2) 的修訂」）。
// (1) 合成的 Lifecycle 照 member 分：操作任何一個結果的任何一個事件送得到的 member 不能讀（B 級），其他的可以讀；單一狀態圖整份不能讀。不限寫法。
// (2) 事件送到了、在那個狀態不會換狀態的也算；經過 `routes` 送到的也算。只看格式，不跑狀態圖。
// (3) `creates` 的 Lifecycle 整份不能讀（D493 (3)）。
// (4) 訊息寫出讀到哪一個 member、哪個事件會送到它。
// (5) 讀到的是操作之前的狀態；那個 member 會被別的事件改，所以 guard 抽象不能把條件當成整條路徑不變的值（D405），代不出來時說沒有查完。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

const noun = (key: string, type: unknown, extra: Readonly<Record<string, unknown>> = {}): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type, ...extra } })
const outcome = (key: string, kind: 'success' | 'failure', extra: Readonly<Record<string, unknown>> = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...extra })
const event = (name: string, whenUnavailable?: string) => ({ lifecycleId: 'tmp:parcel', event: name, ...(whenUnavailable === undefined ? {} : { whenUnavailable }) })
const operation = (key: string, outcomes: readonly unknown[], extra: Readonly<Record<string, unknown>> = {}): SemanticOperation => ({ op: 'create', kind: 'operation', alias: `tmp:${key}`, data: { key, title: key, outcomes, ...extra } })
const rule = (alias: string, data: Readonly<Record<string, unknown>>): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${alias}`, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } })
const define = (alias: string, predicates: Readonly<Record<string, unknown>>): SemanticOperation => rule(alias, { expression: { predicates: Object.fromEntries(Object.entries(predicates).map(([key, predicate]) => [key, { predicate }])) } })
const bool = (value: boolean) => ({ literal: { type: 'boolean', value } })
const int = (value: string) => ({ literal: { type: 'integer', value } })
const is = (left: unknown, value: boolean) => ({ op: 'eq', args: [left, bool(value)] })
const all = (...args: unknown[]) => ({ op: 'all', args })
const any = (...args: unknown[]) => ({ op: 'any', args })
const not = (part: unknown) => ({ op: 'not', args: [part] })
const seal = (...states: string[]) => ({ state: { lifecycleId: 'tmp:parcel', member: ['seal'] }, in: states })
const trip = (...states: string[]) => ({ state: { lifecycleId: 'tmp:parcel', member: ['trip'] }, in: states })
const enough = { op: 'gte', args: [{ noun: 'approvals' }, int('2')] }
const APPROVALS = noun('approvals', { type: 'integer', min: '0', max: '9' })
/** 決策表算出的數，同時看封條和 `source`：在封條好的時候不是狀態就決定的，也寫不成剩下的條件。 */
const gradedBy = (source: string, cell: unknown) => rule('t', { decisionTable: { key: 'gradedTable', inputs: [{ lifecycleId: 'tmp:parcel', member: ['seal'] }, source], outputs: [{ key: 'points', type: { type: 'integer', min: '0', max: '9' } }], hitPolicy: 'first', rules: [{ key: 'good', when: { seal: 'intact', [source]: cell }, then: { points: '5' } }, { key: 'other', then: { points: '0' } }] } })
const graded = { op: 'gte', args: [{ output: 'gradedTable.points' }, int('2')] }

/** 包裹：封條（intact -damage-> broken -repair-> intact）和行程（waiting -send-> sent -inspect-> inspected；inspected 收到 send 留在原地）。`drop` 同時送到兩邊。`conditions` 是條件事件（有決策表的 guard）。 */
const parcel = (options: Readonly<{ repair?: boolean; drop?: boolean; conditions?: readonly string[] }> = {}) => keyViewOf({ subject: { title: '包裹', summary: '封條和行程' }, model: {
	kind: 'composition',
	id: 'parcel',
	defs: {
		seal: { kind: 'fsm', id: 'seal', initial: 'intact', states: { intact: { on: { damage: 'broken' } }, broken: { on: options.repair === false ? {} : { repair: 'intact' } } } },
		trip: { kind: 'fsm', id: 'trip', initial: 'waiting', states: { waiting: { on: { send: 'sent' } }, sent: { on: { inspect: 'inspected' } }, inspected: { on: { send: 'inspected' } } } },
	},
	members: { seal: 'seal', trip: 'trip' },
	events: { damage: [{ member: 'seal', event: 'damage' }], ...(options.repair === false ? {} : { repair: [{ member: 'seal', event: 'repair' }] }), send: [{ member: 'trip', event: 'send' }], inspect: [{ member: 'trip', event: 'inspect' }], ...(options.drop === false ? {} : { drop: [{ member: 'seal', event: 'damage' }, { member: 'trip', event: 'send' }] }) },
}, ...(options.conditions ? { events: Object.fromEntries(options.conditions.map(name => [name, { condition: true }])) } : {}) } as never)

async function workspace(extra: readonly SemanticOperation[], lifecycle: unknown = parcel()) {
	const { engine, root } = await expressionWorkspace(cleanup)
	const result = await write(engine, [
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '寄送', summary: '寄包裹。' } },
		rule('base', {}),
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:parcel', data: lifecycle as never },
		...extra,
	])
	return { engine, root, ids: result.aliases }
}
type Engine = Awaited<ReturnType<typeof workspace>>['engine']

const SEND = operation('sendParcel', [outcome('sent', 'success', { events: [event('send', 'refused')] }), outcome('refused', 'failure')])
const INSPECT = operation('inspectParcel', [outcome('inspected', 'success', { events: [event('inspect', 'skipped')] }), outcome('skipped', 'failure')])
/** 錨在操作上的條件：Predicate 不成立時是 `target`。 */
const condition = (alias: string, on: string, target: string, predicate: unknown, kind = 'condition'): SemanticOperation => rule(alias, { anchors: [{ operationId: on, kind, outcome: target, predicate: alias }], expression: { predicates: { [alias]: { predicate } } } })

const reads = async (engine: Engine, file: string) => {
	const full = (await validate(engine)).filter(item => item.file === file)
	clearFocusedCache()
	expect(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))).toEqual(full)
	return full.filter(item => item.code.startsWith('anchor.operation_reads_'))
}
/** 一個操作的一條條件讀什麼、那個操作怎麼寫時報了哪些。 */
const found = async (predicate: unknown, op: SemanticOperation = SEND, extra: readonly SemanticOperation[] = [], lifecycle?: unknown) => {
	const { engine, ids } = await workspace([...extra, op, condition('ok', (op as unknown as { data: { key: string } }).data.key, 'refused', predicate)], lifecycle)
	return reads(engine, `semantic/rules/${ids['tmp:ok']}.json`)
}
const TRIGGERED = 'anchor.operation_reads_triggered_state'

describe('which part of the state a condition can read (D503 (3))', () => {
	it('lets a condition read a member no event of the operation reaches, and not the member it changes', async () => {
		expect(await found(seal('intact'))).toEqual([])
		const changed = await found(trip('waiting'))
		expect(changed.map(item => [item.level, item.code, item.path])).toEqual([['error', TRIGGERED, '/anchors/0/predicate']])
		expect(changed[0]!.message).toContain('the member trip (send reaches it)')
		// 兩個都讀時只列會被改到的。
		const both = await found(all(seal('intact'), trip('waiting')))
		expect(both.map(item => item.code)).toEqual([TRIGGERED])
		expect(both[0]!.message).toContain('the member trip (send')
		expect(both[0]!.message).not.toContain('seal')
	})

	it('looks through formulas, outputs, computed nouns and other Predicates member by member', async () => {
		const table = (member: string, state: string) => rule('t', { decisionTable: { key: 'stateTable', inputs: [{ lifecycleId: 'tmp:parcel', member: [member] }], outputs: [{ key: 'yes', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'y', when: { [member]: state }, then: { yes: true } }, { key: 'n', then: { yes: false } }] } })
		const forms = (member: string, state: string): readonly (readonly [unknown, readonly SemanticOperation[]])[] => {
			const inState = { state: { lifecycleId: 'tmp:parcel', member: [member] }, in: [state] }
			return [
				[{ predicate: 'inState' }, [define('d', { inState })]],
				[is({ output: 'stateTable.yes' }, true), [table(member, state)]],
				[is({ noun: 'flag' }, true), [define('d', { inState }), noun('flag', { type: 'boolean' }, { definedBy: { predicate: 'inState' } })]],
				[is({ noun: 'flag' }, true), [table(member, state), noun('flag', { type: 'boolean' }, { definedBy: { output: 'stateTable.yes' } })]],
				[{ op: 'gte', args: [{ formula: 'count' }, int('1')] }, [rule('d', { expression: { predicates: { inState: { predicate: inState } }, formulas: { count: { type: { type: 'integer', min: '0', max: '1' }, expression: { op: 'if', condition: { predicate: 'inState' }, then: int('1'), else: int('0') } } } } })]],
			]
		}
		for (const [predicate, extra] of forms('seal', 'intact')) expect(await found(predicate, SEND, extra)).toEqual([])
		for (const [predicate, extra] of forms('trip', 'waiting')) {
			const list = await found(predicate, SEND, extra)
			expect(list.map(item => item.code)).toEqual([TRIGGERED])
			expect(list[0]!.message).toContain('the member trip (send reaches it)')
		}
	})

	it('counts every event of every outcome, and an event that leaves the state as it is', async () => {
		// 失敗的結果也會改封條。
		const refusedDamages = operation('sendParcel', [outcome('sent', 'success', { events: [event('send', 'refused')] }), outcome('refused', 'failure', { events: [event('damage')] })])
		const list = await found(seal('intact'), refusedDamages)
		expect(list.map(item => item.code)).toEqual([TRIGGERED])
		expect(list[0]!.message).toContain('the member seal (damage reaches it)')
		// 一個事件送到兩個 member。
		const drops = operation('sendParcel', [outcome('sent', 'success', { events: [event('drop', 'refused')] }), outcome('refused', 'failure')])
		expect((await found(seal('intact'), drops))[0]!.message).toContain('seal (drop reaches it)')
		// inspected 收到 send 留在原地，還是送到了。
		expect((await found(trip('inspected'))).map(item => item.code)).toEqual([TRIGGERED])
		// 兩個事件都送到時都列。
		const twice = operation('sendParcel', [outcome('sent', 'success', { events: [event('send', 'refused'), event('inspect')] }), outcome('refused', 'failure')])
		expect((await found(trip('waiting'), twice))[0]!.message).toContain('trip (send, inspect reach it)')
	})

	it('keeps the whole of a single state machine and of a created Lifecycle out of reach', async () => {
		const single = keyViewOf({ subject: { title: '包裹', summary: '一張圖' }, model: { kind: 'fsm', id: 'parcel', initial: 'waiting', states: { waiting: { on: { send: 'sent' } }, sent: {} } } } as never)
		const list = await found({ state: { lifecycleId: 'tmp:parcel' }, in: ['waiting'] }, SEND, [], single)
		expect(list.map(item => item.code)).toEqual([TRIGGERED])
		expect(list[0]!.message).toContain('which the operation changes with send')
		// 建立的主體：建立之前沒有任何一個 member，同一個操作也觸發它時一樣。
		const creates = (events: readonly unknown[]) => operation('sendParcel', [outcome('sent', 'success', { creates: 'tmp:parcel', ...(events.length > 0 ? { events } : {}) }), outcome('refused', 'failure')])
		for (const events of [[], [event('send')]]) expect((await found(seal('intact'), creates(events))).map(item => item.code)).toEqual(['anchor.operation_reads_created_state'])
		expect((await found(trip('waiting'), creates([event('send')]))).map(item => item.code)).toEqual([TRIGGERED])
	})

	it('counts the whole Lifecycle where the events of the operation cannot be resolved', async () => {
		// 事件不存在，或 `events` 讀不懂（手改 Git）：不知道會改到哪裡。
		const unknown = { lifecycleId: '', event: '01900000-0000-7000-8000-00000000dead' }
		for (const events of [[unknown], [{ ...unknown, event: 3 }]]) {
			const { engine, root, ids } = await workspace([SEND, condition('ok', 'sendParcel', 'refused', seal('intact'))])
			const rule = `semantic/rules/${ids['tmp:ok']}.json`
			expect(await reads(engine, rule)).toEqual([])
			const file = join(root, `semantic/operations/${ids['tmp:sendParcel']}.json`)
			const data = JSON.parse(await readFile(file, 'utf8'))
			data.outcomes[1].events = events.map(item => ({ ...item, lifecycleId: ids['tmp:parcel'] }))
			await writeFile(file, JSON.stringify(data))
			clearDerivedIndexCache()
			const list = await reads(engine, rule)
			expect(list.map(item => item.code)).toEqual([TRIGGERED])
			expect(list[0]!.message).toContain('which part of it the events of the operation change is not known')
		}
	})

	it('treats permission like condition', async () => {
		const { engine, ids } = await workspace([SEND, condition('a', 'sendParcel', 'refused', seal('intact'), 'permission'), condition('b', 'sendParcel', 'refused', trip('waiting'), 'permission')])
		expect((await reads(engine, `semantic/rules/${ids['tmp:a']}.json`)).length).toBe(0)
		expect((await reads(engine, `semantic/rules/${ids['tmp:b']}.json`)).map(item => item.code)).toEqual([TRIGGERED])
	})
})

describe('the members an event reaches', () => {
	const reached = (model: unknown, name: string) => {
		const doc = lifecycleModelOf(elementsOf({ subject: { title: 'x', summary: 'x' }, model } as never))!
		const id = [...doc.publicEvents].find(([, item]) => item.key === name)![0]
		return membersReached(doc, id).map(path => doc.displayMember(path)).sort()
	}
	const fsm = (id: string, extra: Readonly<Record<string, unknown>> = {}) => ({ kind: 'fsm', id, initial: 'a', states: { a: { on: { go: 'b', back: 'a' } }, b: {} }, ...extra })

	it('goes down nested compositions', () => {
		const inner = { kind: 'composition', id: 'inner', defs: { m: fsm('m') }, members: { x: 'm', y: 'm' }, events: { go: [{ member: 'x', event: 'go' }], other: [{ member: 'y', event: 'go' }] } }
		const model = { kind: 'composition', id: 'outer', defs: { inner, z: fsm('z') }, members: { in: 'inner', z: 'z' }, events: { go: [{ member: 'in', event: 'go' }], all: [{ member: 'in', event: 'other' }, { member: 'z', event: 'go' }] } }
		expect(reached(model, 'go')).toEqual(['in.x'])
		expect(reached(model, 'all')).toEqual(['in.y', 'z'])
	})

	it('follows a signal of the final state and one passed on by a nested composition', () => {
		// inner 走完（final）送出 finished，也把 m 的 moved 往外轉發成 passed；外層各自送到另一個 member。
		const ends = fsm('m', { states: { a: { on: { go: 'b', back: 'a' } }, b: { type: 'final' } }, emits: { moved: { target: 'b' } } })
		const inner = { kind: 'composition', id: 'inner', defs: { m: ends }, members: { x: 'm' }, events: { go: [{ member: 'x', event: 'go' }], back: [{ member: 'x', event: 'back' }] }, emits: { finished: { final: true }, passed: { member: 'x', signal: 'moved' } }, finalMembers: ['x'] }
		const model = (signal: string) => ({ kind: 'composition', id: 'outer', defs: { inner, z: fsm('z') }, members: { in: 'inner', z: 'z' }, events: { go: [{ member: 'in', event: 'go' }], back: [{ member: 'in', event: 'back' }], other: [{ member: 'z', event: 'go' }] }, routes: [{ from: { member: 'in', signal }, to: [{ member: 'z', event: 'go', optional: true }] }] })
		expect(reached(model('finished'), 'go')).toEqual(['in.x', 'z'])
		expect(reached(model('passed'), 'go')).toEqual(['in.x', 'z'])
		// back 不會送出 moved，所以也不會往外轉發；最終狀態的 signal 一律當成可能（只看格式）。
		expect(reached(model('passed'), 'back')).toEqual(['in.x'])
		expect(reached(model('finished'), 'back')).toEqual(['in.x', 'z'])
	})

	it('follows the signals the event can send through routes, and only those', () => {
		const model = { kind: 'composition', id: 'outer', defs: { source: fsm('source', { states: { a: { on: { go: 'b', back: 'a' } }, b: { on: { go: 'b' } } }, emits: { moved: { target: 'b' }, stayed: { source: 'b', event: 'back' } } }), m: fsm('m') }, members: { first: 'source', second: 'm', third: 'm' }, events: { go: [{ member: 'first', event: 'go' }], back: [{ member: 'first', event: 'back' }], third: [{ member: 'third', event: 'go' }] }, routes: [{ from: { member: 'first', signal: 'moved' }, to: [{ member: 'second', event: 'go', optional: true }] }, { from: { member: 'first', signal: 'stayed' }, to: [{ member: 'third', event: 'go', optional: true }] }] }
		expect(reached(model, 'go')).toEqual(['first', 'second'])
		// back 不會到 b，不送出 moved；也不從 b 出發，不送出 stayed。
		expect(reached(model, 'back')).toEqual(['first'])
		expect(reached(model, 'third')).toEqual(['third'])
	})
})

describe('an example row (D355, D493)', () => {
	it('reads the state before the operation, from the state columns or the eventPath', async () => {
		const scenario = (alias: string, extra: Readonly<Record<string, unknown>>, examples: unknown): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: `tmp:${alias}`, data: { title: alias, given: ['開始'], when: ['做 {{ref:sendParcel}}'], then: ['結束'], demonstrates: ['tmp:base'], examples, ...extra } } as SemanticOperation)
		const rows = (values: readonly Readonly<Record<string, unknown>>[]) => values.map((item, at) => ({ title: `r${at}`, source: 'requirement', values: item, expect: { outcome: 'sent', 'after.sentFlag': true, 'after.intactFlag': true } }))
		const { engine, ids } = await workspace([
			SEND, define('d', { isSent: trip('sent'), isIntact: seal('intact') }), noun('sentFlag', { type: 'boolean' }, { definedBy: { predicate: 'isSent' } }), noun('intactFlag', { type: 'boolean' }, { definedBy: { predicate: 'isIntact' } }), condition('ok', 'sendParcel', 'refused', seal('intact')),
			scenario('columns', {}, { inputs: [{ lifecycleId: 'tmp:parcel', member: ['seal'] }, { lifecycleId: 'tmp:parcel', member: ['trip'] }], expects: [{ outcome: true }, { after: 'sentFlag' }, { after: 'intactFlag' }], rows: rows([{ seal: 'intact', trip: 'waiting' }, { seal: 'broken', trip: 'waiting' }]) }),
			scenario('path', { eventPath: { lifecycleId: 'tmp:parcel', events: ['damage'] } }, { inputs: [], expects: [{ outcome: true }, { after: 'sentFlag' }, { after: 'intactFlag' }], rows: rows([{}]) }),
			scenario('repaired', { eventPath: { lifecycleId: 'tmp:parcel', events: ['damage', 'repair'] } }, { inputs: [], expects: [{ outcome: true }, { after: 'sentFlag' }, { after: 'intactFlag' }], rows: rows([{}]) }),
		])
		const actual = async (alias: string) => (await readSemanticNodeById(engine, ids[`tmp:${alias}`]!)).view!.examples!.rows!.map(row => row.expects.map(item => item.status))
		expect(await actual('columns')).toEqual([['consistent', 'consistent', 'consistent'], ['mismatch', 'mismatch', 'mismatch']])
		expect(await actual('path')).toEqual([['mismatch', 'mismatch', 'mismatch']])
		expect(await actual('repaired')).toEqual([['consistent', 'consistent', 'consistent']])
	})

	it('judges each step of the eventPath with the state at that step', async () => {
		const path = (alias: string, events: readonly string[]): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: `tmp:${alias}`, data: { title: alias, given: ['開始'], when: ['看看'], then: ['結束'], demonstrates: ['tmp:base'], eventPath: { lifecycleId: 'tmp:parcel', events }, examples: { inputs: ['approvals'], expects: [], rows: [{ title: 'r', source: 'requirement', values: { approvals: '3' }, expect: {} }] } } } as SemanticOperation)
		const { engine, ids } = await workspace([APPROVALS, SEND, INSPECT, condition('ok', 'sendParcel', 'refused', all(seal('intact'), enough)), condition('bad', 'inspectParcel', 'skipped', seal('broken')),
			path('good', ['send', 'damage', 'inspect']), path('late', ['damage', 'send']), path('early', ['send', 'inspect'])])
		const list = (await validate(engine)).filter(item => item.code.startsWith('example.'))
		const of = (alias: string) => list.filter(item => item.file === `semantic/scenarios/${ids[`tmp:${alias}`]}.json`).map(item => item.code)
		expect([of('good'), of('late'), of('early')]).toEqual([[], ['example.mismatch'], ['example.mismatch']])
	})

	it('leaves the params of the operation on the path open only where the state does not already decide', async () => {
		const path = (alias: string, events: readonly string[]): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: `tmp:${alias}`, data: { title: alias, given: ['開始'], when: ['看看'], then: ['結束'], demonstrates: ['tmp:base'], eventPath: { lifecycleId: 'tmp:parcel', events }, examples: { inputs: ['approvals'], expects: [], rows: [{ title: 'r', source: 'requirement', values: { approvals: '3' }, expect: {} }] } } } as SemanticOperation)
		const { engine, ids } = await workspace([APPROVALS, noun('urgent', { type: 'boolean' }), { ...SEND, data: { ...(SEND as { data: object }).data, params: ['urgent'] } } as SemanticOperation, condition('ok', 'sendParcel', 'refused', all(seal('intact'), is({ noun: 'urgent' }, true))), path('open', ['send']), path('decided', ['damage', 'send']), path('openThen', ['send', 'damage']), path('decidedThen', ['damage', 'send', 'repair'])])
		const list = (await validate(engine)).filter(item => item.code.startsWith('example.'))
		const of = (alias: string) => list.filter(item => item.file === `semantic/scenarios/${ids[`tmp:${alias}`]}.json`).map(item => item.code)
		expect([of('open'), of('decided')]).toEqual([[], ['example.mismatch']])
		// 看的是那一步的狀態，不是走完的。
		expect([of('openThen'), of('decidedThen')]).toEqual([[], ['example.mismatch']])
	})

	describe('a value worked out from the state and the params', () => {
		const urgent = is({ noun: 'urgent' }, true)
		const high = { op: 'gte', args: [{ formula: 'score' }, int('2')] }
		const branch = (test: unknown, then: unknown, otherwise: unknown) => ({ op: 'if', condition: test, then, else: otherwise })
		const score = (expression: unknown) => rule('d', { expression: { formulas: { score: { type: { type: 'integer', min: '0', max: '9' }, expression } } } })
		/** `send` 有參數 `urgent`、條件是 `predicate` 時，走 `events` 的一列報了哪些。 */
		const row = async (predicate: unknown, extra: readonly SemanticOperation[], events: readonly string[] = ['damage', 'send']) => {
			const { engine, ids } = await workspace([APPROVALS, noun('urgent', { type: 'boolean' }), { ...SEND, data: { ...(SEND as { data: object }).data, params: ['urgent'] } } as SemanticOperation, ...extra, condition('ok', 'sendParcel', 'refused', predicate),
				{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 's', given: ['開始'], when: ['看看'], then: ['結束'], demonstrates: ['tmp:base'], eventPath: { lifecycleId: 'tmp:parcel', events }, examples: { inputs: ['approvals'], expects: [], rows: [{ title: 'r', source: 'requirement', values: { approvals: '0' }, expect: {} }] } } } as SemanticOperation])
			const list = await validate(engine)
			expect(list.filter(item => item.level === 'error').map(item => item.message)).toEqual([])
			return list.filter(item => item.file === `semantic/scenarios/${ids['tmp:s']}.json` && item.code.startsWith('example.')).map(item => item.code)
		}
		const hurried = score(branch(all(seal('intact'), urgent), int('5'), int('0')))

		it('contradicts the row where the state alone already decides against it', async () => {
			// 壞了的時候 score 一定是 0，封條也不是好的：不管參數是什麼都寄不出去。
			expect(await row(all(seal('intact'), high), [hurried])).toEqual(['example.mismatch'])
			expect(await row(all(high, seal('intact')), [hurried])).toEqual(['example.mismatch'])
			expect(await row(high, [hurried])).toEqual(['example.mismatch'])
			expect(await row(not(any(seal('broken'), high)), [hurried])).toEqual(['example.mismatch'])
			// 狀態沒有決定時照參數的規則：不限。
			expect(await row(high, [hurried], ['send'])).toEqual([])
			expect(await row(any(high, seal('broken')), [hurried])).toEqual([])
		})

		it('works the state out inside nested values', async () => {
			expect(await row({ op: 'gte', args: [{ op: 'add', args: [{ formula: 'score' }, int('1')] }, int('3')] }, [hurried])).toEqual(['example.mismatch'])
			expect(await row({ op: 'gte', args: [{ op: 'add', args: [{ formula: 'score' }, int('2')] }, int('2')] }, [hurried])).toEqual([])
			expect(await row({ op: 'eq', args: [{ formula: 'score' }, int('5')] }, [hurried])).toEqual(['example.mismatch'])
			const nested = score(branch(seal('intact'), branch(urgent, int('5'), int('3')), branch(seal('broken'), int('1'), branch(urgent, int('5'), int('3')))))
			expect(await row(high, [nested])).toEqual(['example.mismatch'])
			expect(await row(high, [nested], ['send'])).toEqual([])
		})

		const GRADED = gradedBy('urgent', true)

		it('says a value that cannot be worked out was not checked instead of passing in silence (D523)', async () => {
			expect(await row(graded, [GRADED])).toEqual(['example.not_evaluable'])
			// 不必知道它就決定了的照樣判斷，先後都是。
			expect(await row(all(graded, seal('intact')), [GRADED])).toEqual(['example.mismatch'])
			expect(await row(all(seal('intact'), graded), [GRADED])).toEqual(['example.mismatch'])
			expect(await row(any(graded, seal('broken')), [GRADED])).toEqual([])
		})

		it('keeps the order of evaluation where an earlier part has no value', async () => {
			const NOTE = noun('note', { type: 'integer', min: '0', max: '9', optional: true })
			const divided = (by: unknown, from: unknown = int('6')) => ({ op: 'gte', args: [{ op: 'div', args: [from, by], scale: 0, rounding: 'floor' }, int('1')] })
			const level = score(branch(seal('intact'), int('2'), int('0')))
			const slow = is({ noun: 'urgent' }, false)
			// 壞了的時候除以零：排在前面時整條求不出值，排在後面時不會求到它。
			expect(await row(all(divided({ formula: 'score' }), seal('intact'), urgent), [level])).toEqual(['example.not_evaluable'])
			expect(await row(all(seal('intact'), divided({ formula: 'score' }), urgent), [level])).toEqual(['example.mismatch'])
			expect(await row(not(all(divided({ formula: 'score' }), seal('intact'), urgent)), [level])).toEqual(['example.not_evaluable'])
			expect(await row(all(divided({ formula: 'score' }), urgent), [level])).toEqual(['example.not_evaluable'])
			// 被除數要看名詞也一樣：除數在這個狀態是零。
			expect(await row(not(all(divided({ formula: 'score' }, { noun: 'approvals' }), seal('intact'), urgent)), [level])).toEqual(['example.not_evaluable'])
			// 代不出來的也看得出一定求不出值。
			expect(await row(not(all(divided({ formula: 'score' }, { output: 'gradedTable.points' }), seal('intact'))), [level, GRADED])).toEqual(['example.not_evaluable'])
			const picked = { op: 'if', condition: urgent, then: int('6'), else: int('3') }
			expect(await row(divided({ formula: 'score' }, picked), [level])).toEqual(['example.not_evaluable'])
			expect(await row(divided({ formula: 'score' }, picked), [level], ['send'])).toEqual([])
			// 前面的可能沒有值：不能說整條一定不成立（反過來是一定成立）。
			const noted = { op: 'gte', args: [{ noun: 'note' }, int('1')] }
			expect(await row(not(all(noted, seal('intact'), urgent)), [NOTE])).toEqual(['example.not_evaluable'])
			// 看參數又看狀態的比較自己可能沒有值時，由它前面問過的條件看，不算不確定。
			const mixed = { op: 'gte', args: [{ op: 'add', args: [{ noun: 'note' }, { formula: 'score' }] }, int('1')] }
			expect(await row(all({ op: 'isPresent', args: [{ noun: 'note' }] }, mixed, urgent), [NOTE, level])).toEqual([])
			// 先問過有沒有值的一定求得出。
			expect(await row(all({ op: 'isPresent', args: [{ noun: 'note' }] }, noted, seal('intact'), urgent), [NOTE])).toEqual(['example.mismatch'])
			expect(await row(all(slow, seal('intact')), [])).toEqual(['example.mismatch'])
			// 壞了的時候公式的值超出宣告的範圍，求不出值：不能拿那個值來比。
			expect(await row(high, [score(branch(all(seal('intact'), urgent), int('5'), int('12')))])).toEqual(['example.not_evaluable'])
		})
	})

	it('leaves a value of the state and the params open too', async () => {
		// 分數同時看狀態和參數，封條好的時候要看參數才知道：讀到參數的投影掉（11 §7.4），不是求不出。
		const { engine, ids } = await workspace([APPROVALS, noun('urgent', { type: 'boolean' }), { ...SEND, data: { ...(SEND as { data: object }).data, params: ['urgent'] } } as SemanticOperation,
			rule('d', { expression: { predicates: { hurried: { predicate: all(seal('intact'), is({ noun: 'urgent' }, true)) } }, formulas: { score: { type: { type: 'integer', min: '0', max: '9' }, expression: { op: 'if', condition: { predicate: 'hurried' }, then: int('5'), else: int('0') } } } } }), condition('ok', 'sendParcel', 'refused', { op: 'gte', args: [{ formula: 'score' }, int('2')] }),
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 's', given: ['開始'], when: ['看看'], then: ['結束'], demonstrates: ['tmp:base'], eventPath: { lifecycleId: 'tmp:parcel', events: ['send'] }, examples: { inputs: ['approvals'], expects: [], rows: [{ title: 'r', source: 'requirement', values: { approvals: '3' }, expect: {} }] } } } as SemanticOperation])
		expect((await validate(engine)).filter(item => item.file === `semantic/scenarios/${ids['tmp:s']}.json` && item.code.startsWith('example.')).map(item => item.code)).toEqual([])
	})
})

describe('the guard abstraction (D405, D463 (4))', () => {
	const analyze = async (extra: readonly SemanticOperation[], lifecycle?: unknown) => {
		const { engine, ids } = await workspace(extra, lifecycle)
		const index = await indexOf(engine)
		const result = await guardAbstraction(ids['tmp:parcel']!, await stored(engine, 'lifecycle', ids['tmp:parcel']!), { world: indexWorld(index), lifecycles: indexLifecycleResolver(index), limits: { combinations: 1_048_576, work: 50_000_000 } })
		return { result, codes: result.findings.filter(item => item.code === 'lifecycle.state_unreachable_under_guards' || item.code === 'lifecycle.guard_check_incomplete').map(item => item.code === 'lifecycle.state_unreachable_under_guards' ? `unreachable ${item.message.match(/The state (\S+)/u)?.[1]}` : item.code), messages: result.findings.map(item => item.message) }
	}
	const one = (key: string, predicate: unknown) => rule('d', { expression: { predicates: { [key]: { predicate } } } })

	it('reads the state in each snapshot instead of one value for the whole path', async () => {
		// 封條好的才寄、壞的才檢查：寄出之後封條會壞，inspected 走得到。當成整條路徑不變的一個值會說走不到。
		const { result, codes } = await analyze([SEND, INSPECT, one('intact', seal('intact')), condition('ok', 'sendParcel', 'refused', { predicate: 'intact' }), condition('bad', 'inspectParcel', 'skipped', not({ predicate: 'intact' }))])
		expect([result.applied, codes]).toEqual([true, []])
		// 沒有剩下要看的名詞：一組。
		expect(result.statistics!.combinations).toBe(1)
	})

	it('still finds a state no path reaches', async () => {
		// 壞了才寄、好的才檢查，而且修不好：寄出之後封條一定是壞的。
		const { result, codes } = await analyze([SEND, INSPECT, condition('bad', 'sendParcel', 'refused', seal('broken')), condition('ok', 'inspectParcel', 'skipped', seal('intact'))], parcel({ repair: false }))
		expect([result.applied, codes]).toEqual([true, ['unreachable trip=inspected']])
	})

	it('leaves the rest of the condition as a value that stays the same', async () => {
		// 核准夠、封條好的才寄；核准不夠才檢查：核准數在整條路徑上不變，inspected 走不到。
		const split = await analyze([APPROVALS, one('enough', enough), SEND, INSPECT, condition('ok', 'sendParcel', 'refused', all(seal('intact'), { predicate: 'enough' })), condition('few', 'inspectParcel', 'skipped', all(seal('intact', 'broken'), not({ predicate: 'enough' })))], parcel({ drop: false }))
		expect([split.result.applied, split.codes, split.result.statistics!.combinations]).toEqual([true, ['unreachable trip=inspected'], 2])
		// 核准夠了也能檢查：走得到。
		const same = await analyze([APPROVALS, one('enough', enough), SEND, INSPECT, condition('ok', 'sendParcel', 'refused', all(seal('intact'), { predicate: 'enough' })), condition('many', 'inspectParcel', 'skipped', any(seal('broken'), { predicate: 'enough' }))])
		expect([same.result.applied, same.codes]).toEqual([true, []])
	})

	it('keeps what is left in two states related to each other', async () => {
		const urgent = is({ noun: 'urgent' }, true)
		// 好的時候要核准夠而且急件，壞的時候只要核准夠；檢查要「不是核准夠」。寄出表示核准夠，inspected 走不到。
		const mixed = any(all(seal('intact'), { predicate: 'enough' }, urgent), all(seal('broken'), { predicate: 'enough' }))
		const { result, codes } = await analyze([APPROVALS, noun('urgent', { type: 'boolean' }), one('enough', enough), SEND, INSPECT, condition('ok', 'sendParcel', 'refused', mixed), condition('few', 'inspectParcel', 'skipped', all(seal('intact', 'broken'), not({ predicate: 'enough' })))], parcel({ drop: false }))
		expect([result.applied, codes]).toEqual([true, ['unreachable trip=inspected']])
	})

	it('reads the state through outputs and computed nouns', async () => {
		const table = rule('t', { decisionTable: { key: 'sealTable', inputs: [{ lifecycleId: 'tmp:parcel', member: ['seal'] }], outputs: [{ key: 'grade', type: { noun: 'sealGrade' } }], hitPolicy: 'unique', rules: [{ key: 'g', when: { seal: 'intact' }, then: { grade: 'good' } }, { key: 'b', when: { seal: 'broken' }, then: { grade: 'bad' } }] } })
		const grade = (left: unknown, value: string) => ({ op: 'eq', args: [left, { literal: { type: 'enum', value } }] })
		for (const [left, extra] of [[{ output: 'sealTable.grade' }, [noun('sealGrade', { type: 'enum', values: ['good', 'bad'] })]], [{ noun: 'sealGrade' }, [noun('sealGrade', { type: 'enum', values: ['good', 'bad'] }, { definedBy: { output: 'sealTable.grade' } })]]] as const) {
			const open = await analyze([table, ...extra, SEND, INSPECT, condition('ok', 'sendParcel', 'refused', grade(left, 'good')), condition('bad', 'inspectParcel', 'skipped', grade(left, 'bad'))])
			expect([open.result.applied, open.codes]).toEqual([true, []])
			const closed = await analyze([table, ...extra, SEND, INSPECT, condition('ok', 'sendParcel', 'refused', grade(left, 'bad')), condition('bad', 'inspectParcel', 'skipped', grade(left, 'good'))], parcel({ repair: false }))
			expect([closed.result.applied, closed.codes]).toEqual([true, ['unreachable trip=inspected']])
			// 不等於。
			const other = await analyze([table, ...extra, SEND, INSPECT, condition('ok', 'sendParcel', 'refused', { ...grade(left, 'good'), op: 'neq' }), condition('bad', 'inspectParcel', 'skipped', grade(left, 'good'))], parcel({ repair: false }))
			expect([other.result.applied, other.codes]).toEqual([true, ['unreachable trip=inspected']])
		}
	})

	it('says the check did not finish where the output has no single answer', async () => {
		// 封條好、核准不夠時表沒有答案：不知道條件成不成立。
		const table = rule('t', { decisionTable: { key: 'gradeTable', inputs: [{ lifecycleId: 'tmp:parcel', member: ['seal'] }, 'approvals'], outputs: [{ key: 'good', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'g', when: { seal: 'intact', approvals: { gte: '2' } }, then: { good: true } }, { key: 'b', when: { seal: 'broken' }, then: { good: false } }] } })
		const { result, codes } = await analyze([APPROVALS, table, SEND, condition('ok', 'sendParcel', 'refused', is({ output: 'gradeTable.good' }, true))])
		expect([result.applied, codes]).toEqual([false, ['lifecycle.guard_check_incomplete']])
	})

	it('leaves the params open only where the state does not decide', async () => {
		const urgent = is({ noun: 'urgent' }, true)
		const params = (op: SemanticOperation) => ({ ...op, data: { ...(op as { data: object }).data, params: ['urgent'] } }) as SemanticOperation
		const { result, codes } = await analyze([noun('urgent', { type: 'boolean' }), params(SEND), params(INSPECT), condition('bad', 'sendParcel', 'refused', all(seal('broken'), urgent)), condition('ok', 'inspectParcel', 'skipped', all(seal('intact'), urgent))], parcel({ repair: false }))
		expect([result.applied, codes]).toEqual([true, ['unreachable trip=inspected']])
		// 每次呼叫各自取值：寄的時候是急件、檢查的時候不是。
		const free = await analyze([noun('urgent', { type: 'boolean' }), params(SEND), params(INSPECT), condition('bad', 'sendParcel', 'refused', all(seal('intact'), urgent)), condition('ok', 'inspectParcel', 'skipped', all(seal('intact'), not(urgent)))], parcel({ drop: false }))
		expect([free.result.applied, free.codes]).toEqual([true, []])
	})

	it('works out a comparison that only reads the state in each state', async () => {
		// 壞了算 2、好的算 0；核准夠了、壞了才寄，好的才檢查（修不好）：走不到 inspected。
		const count = rule('d', { expression: { predicates: { intact: { predicate: seal('intact') }, enough: { predicate: enough } }, formulas: { count: { type: { type: 'integer', min: '0', max: '3' }, expression: { op: 'if', condition: { predicate: 'intact' }, then: int('0'), else: int('2') } } } } })
		const broken = { op: 'gte', args: [{ formula: 'count' }, int('1')] }
		const summed = { op: 'lt', args: [int('2'), { op: 'add', args: [{ formula: 'count' }, int('1')] }] }
		const same = { op: 'eq', args: [{ formula: 'count' }, { op: 'add', args: [{ formula: 'count' }, int('0')] }] }
		const analyzed = async (first: unknown, second: unknown) => {
			const { result, codes } = await analyze([APPROVALS, count, SEND, INSPECT, condition('a', 'sendParcel', 'refused', all(first, { predicate: 'enough' })), condition('b', 'inspectParcel', 'skipped', all(second, { predicate: 'enough' }))], parcel({ repair: false, drop: false }))
			return [result.applied, codes]
		}
		for (const form of [broken, summed]) {
			expect(await analyzed(form, not(form))).toEqual([true, ['unreachable trip=inspected']])
			expect(await analyzed(not(form), form)).toEqual([true, []])
		}
		expect(await analyzed(not(same), broken)).toEqual([true, ['unreachable trip=sent', 'unreachable trip=inspected']])
	})

	it('projects a value of the state and the params away instead of giving up', async () => {
		// 好的時候看這次呼叫是不是急件：參數每次呼叫各自取值。
		const params = (op: SemanticOperation) => ({ ...op, data: { ...(op as { data: object }).data, params: ['urgent'] } }) as SemanticOperation
		const score = rule('d', { expression: { predicates: { intact: { predicate: seal('intact') }, isUrgent: { predicate: is({ noun: 'urgent' }, true) } }, formulas: { score: { type: { type: 'integer', min: '0', max: '9' }, expression: { op: 'if', condition: all({ predicate: 'intact' }, { predicate: 'isUrgent' }), then: int('5'), else: int('0') } } } } })
		const high = { op: 'gte', args: [{ formula: 'score' }, int('2')] }
		const { result, codes } = await analyze([noun('urgent', { type: 'boolean' }), score, params(SEND), params(INSPECT), condition('a', 'sendParcel', 'refused', high), condition('b', 'inspectParcel', 'skipped', not(high))], parcel({ drop: false }))
		expect([result.applied, codes]).toEqual([true, []])
		// 不是這個操作的參數時還是一個固定的值：急件的寄出之後封條壞了，分數就是 0，照樣能檢查。
		const fixed = await analyze([noun('urgent', { type: 'boolean' }), score, SEND, INSPECT, condition('a', 'sendParcel', 'refused', high), condition('b', 'inspectParcel', 'skipped', not(high))], parcel({ drop: false }))
		expect([fixed.result.applied, fixed.codes]).toEqual([true, []])
		// 封條壞不了時走不到。
		const kept = await analyze([noun('urgent', { type: 'boolean' }), score, SEND, INSPECT, condition('a', 'sendParcel', 'refused', high), condition('b', 'inspectParcel', 'skipped', all(seal('intact'), not(high)))], parcel({ drop: false }))
		expect([kept.result.applied, kept.codes]).toEqual([true, ['unreachable trip=inspected']])
		// 代不出來的：讀到參數的投影掉，只會放寬；沒有參數的說沒有查完。
		const [first, second] = [condition('a', 'sendParcel', 'refused', graded), condition('b', 'inspectParcel', 'skipped', not(graded))]
		const open = await analyze([noun('urgent', { type: 'boolean' }), gradedBy('urgent', true), params(SEND), params(INSPECT), first, second], parcel({ drop: false }))
		expect([open.result.applied, open.codes]).toEqual([true, []])
		const stuck = await analyze([noun('urgent', { type: 'boolean' }), gradedBy('urgent', true), SEND, INSPECT, first, second], parcel({ drop: false }))
		expect([stuck.result.applied, stuck.codes]).toEqual([false, ['lifecycle.guard_check_incomplete']])
	})

	it('keeps the params of one operation apart from another that reads the same Predicate', async () => {
		// sendParcel 的急件是參數（每次呼叫各自取值），resendParcel 讀的是固定的名詞；檢查要不是急件：用 sendParcel 寄，走得到。
		const hurried = one('hurried', all(seal('intact'), is({ noun: 'urgent' }, true)))
		const resend = operation('resendParcel', [outcome('resent', 'success', { events: [event('send', 'refusedAgain')] }), outcome('refusedAgain', 'failure')])
		const withParams = { ...SEND, data: { ...(SEND as { data: object }).data, params: ['urgent'] } } as SemanticOperation
		const shared = rule('shared', { anchors: [{ operationId: 'sendParcel', kind: 'condition', outcome: 'refused', predicate: 'hurried' }, { operationId: 'resendParcel', kind: 'condition', outcome: 'refusedAgain', predicate: 'hurried' }] })
		const calm = condition('calm', 'inspectParcel', 'skipped', all(seal('intact', 'broken'), not(is({ noun: 'urgent' }, true))))
		const both = await analyze([noun('urgent', { type: 'boolean' }), hurried, withParams, resend, INSPECT, shared, calm], parcel({ drop: false }))
		expect([both.result.applied, both.codes]).toEqual([true, []])
	})

	it('says which nouns read together with the state an operation changes', async () => {
		const approve = operation('approve', [outcome('approved', 'success', { changes: ['approvals'] })])
		const { messages } = await analyze([APPROVALS, approve, SEND, condition('ok', 'sendParcel', 'refused', all(seal('intact'), enough))])
		expect(messages.filter(item => item.includes('read the noun approvals')).length).toBe(1)
	})

	it('says the check did not finish when the value in a state cannot be worked out', async () => {
		const { result, codes, messages } = await analyze([APPROVALS, gradedBy('approvals', { gte: '2' }), SEND, INSPECT, condition('ok', 'sendParcel', 'refused', graded), condition('bad', 'inspectParcel', 'skipped', not(graded))])
		expect([result.applied, codes]).toEqual([false, ['lifecycle.guard_check_incomplete']])
		expect(messages.join('\n')).toContain('changes with the state of this Lifecycle')
	})

	it('does the same for a decision table that guards a condition event', async () => {
		const guarded = keyViewOf({ subject: { title: '包裹', summary: '封條和行程' }, model: { kind: 'composition', id: 'parcel', defs: {
			seal: { kind: 'fsm', id: 'seal', initial: 'intact', states: { intact: { on: { damage: 'broken' } }, broken: { on: { repair: 'intact' } } } },
			trip: { kind: 'fsm', id: 'trip', initial: 'waiting', states: { waiting: { on: { send: 'sent' } }, sent: { on: { inspect: 'inspected' } }, inspected: {} } },
		}, members: { seal: 'seal', trip: 'trip' }, events: { damage: [{ member: 'seal', event: 'damage' }], repair: [{ member: 'seal', event: 'repair' }], send: [{ member: 'trip', event: 'send' }], inspect: [{ member: 'trip', event: 'inspect' }] } }, events: { send: { condition: true }, inspect: { condition: true } } } as never)
		const guard = (name: string, value: boolean) => rule(name, { anchors: [{ lifecycleId: 'tmp:parcel', event: name, kind: 'condition' }], decisionTable: { key: `${name}Table`, inputs: ['intact'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'y', when: { intact: true }, then: { ok: value } }, { key: 'n', when: { intact: false }, then: { ok: !value } }], guards: [{ event: name, output: 'ok', values: [true] }] } })
		const { result, codes } = await analyze([one('intact', seal('intact')), guard('send', true), guard('inspect', false)], guarded)
		expect([result.applied, codes]).toEqual([true, []])
	})
})

describe('a value the guard tables and the conditions left of a state both read (D405)', () => {
	const analyze = async (extra: readonly SemanticOperation[], conditions: readonly string[]) => {
		const { engine, ids } = await workspace([APPROVALS, noun('fragile', { type: 'boolean' }), define('d', { enough }), ...extra], parcel({ repair: false, drop: false, conditions }))
		const index = await indexOf(engine)
		const result = await guardAbstraction(ids['tmp:parcel']!, await stored(engine, 'lifecycle', ids['tmp:parcel']!), { world: indexWorld(index), lifecycles: indexLifecycleResolver(index) })
		return [result.applied, result.findings.filter(item => item.code.includes('guard')).map(item => item.message.match(/The state (\S+)/u)?.[1] ?? item.message)]
	}
	/** 環境事件的 guard 表。`breaks` 決定事件，`notify` 只是同一張表的另一個輸出。 */
	const guardTable = (name: string, inputs: readonly unknown[], rules: readonly (readonly [Readonly<Record<string, unknown>>, boolean, boolean])[], extra: Readonly<Record<string, unknown>> = {}) => rule(`${name}Rule`, { anchors: [{ lifecycleId: 'tmp:parcel', event: name, kind: 'condition' }], decisionTable: { key: `${name}Table`, inputs, outputs: [{ key: 'breaks', type: { type: 'boolean' } }, { key: 'notify', type: { type: 'boolean' } }], hitPolicy: 'first', rules: rules.map(([when, breaks, notify], at) => ({ key: `r${at}`, ...(Object.keys(when).length > 0 ? { when } : {}), then: { breaks, notify } })), guards: [{ event: name, output: 'breaks', values: [true] }], ...extra } })
	const onlyNotify = guardTable('damage', ['fragile', 'enough'], [[{ fragile: true, enough: true }, true, true], [{ fragile: true }, true, false], [{}, false, false]])
	const ready = all(seal('intact'), { predicate: 'enough' })
	const few = condition('few', 'inspectParcel', 'skipped', all(seal('intact', 'broken'), not({ predicate: 'enough' })))

	it('tells its two values apart when a guard table reads it but does not decide the event by it', async () => {
		// 核准夠、封條好的就寄得出去；`enough` 在 damage 的表只決定另一個輸出。
		expect(await analyze([onlyNotify, SEND, condition('ok', 'sendParcel', 'refused', ready)], ['damage'])).toEqual([true, []])
		// 還是同一個變數：寄出表示核准夠，不夠才檢查的走不到。
		expect(await analyze([onlyNotify, SEND, INSPECT, condition('ok', 'sendParcel', 'refused', ready), few], ['damage'])).toEqual([true, ['trip=inspected']])
	})

	it('does so where only guard tables read the state', async () => {
		const send = guardTable('send', ['ready'], [[{ ready: true }, true, false], [{}, false, false]])
		expect(await analyze([onlyNotify, define('r', { ready }), send], ['damage', 'send'])).toEqual([true, []])
	})

	it('does so where no rule of the guard table looks at the column', async () => {
		const unused = guardTable('damage', ['fragile', 'enough'], [[{ fragile: true }, true, false], [{}, false, false]])
		expect(await analyze([unused, SEND, condition('ok', 'sendParcel', 'refused', ready)], ['damage'])).toEqual([true, []])
	})

	it('judges the combinations a guard table allows only where the state is known', async () => {
		// 表宣告不會發生的組合讀到狀態：要在快照上看，不能先拿掉整組值。
		const states = define('s', { intact: seal('intact'), broken: seal('broken') })
		const send = guardTable('send', ['intact', 'broken'], [[{ intact: true, broken: false }, true, false], [{ intact: false, broken: true }, false, false]], { infeasible: [{ when: { intact: true, broken: true }, why: '不會同時。' }, { when: { intact: false, broken: false }, why: '一定是其中一個。' }] })
		expect(await analyze([states, send], ['send'])).toEqual([true, []])
	})

	it('keeps them related where the guard table decides the event by it', async () => {
		const used = guardTable('damage', ['fragile', 'enough'], [[{ fragile: true, enough: true }, true, true], [{}, false, false]])
		expect(await analyze([used, SEND, condition('ok', 'sendParcel', 'refused', ready)], ['damage'])).toEqual([true, []])
		// 核准不夠才寄、壞了才檢查：封條要核准夠才會壞，走不到 inspected。
		expect(await analyze([used, SEND, INSPECT, condition('ok', 'sendParcel', 'refused', all(seal('intact'), not({ predicate: 'enough' }))), condition('bad', 'inspectParcel', 'skipped', seal('broken'))], ['damage'])).toEqual([true, ['trip=inspected']])
	})
})

describe('conclusions, handoff (D463, D503 (3))', () => {
	const COUNT = noun('sentCount', { type: 'integer', min: '0', max: '9' })
	const verdict = async (predicate: unknown, extra: readonly SemanticOperation[]) => {
		const op = operation('sendParcel', [outcome('sent', 'success', { changes: ['sentCount'], events: [event('send', 'refused')] }), outcome('refused', 'failure')])
		const { engine, ids } = await workspace([COUNT, APPROVALS, op, ...extra, rule('inv', { anchors: [{ operationId: 'sendParcel', kind: 'invariant', outcome: 'sent', predicate: 'holds' }], expression: { predicates: { holds: { predicate } } } })])
		const index = await indexOf(engine)
		const world = indexWorld(index)
		return (await checkOperationInvariant(world, invariantSubject(world, ids['tmp:inv']!, 0)!, indexLifecycleResolver(index))).verdict
	}
	const effect = (value: unknown) => rule('eff', { anchors: [{ operationId: 'sendParcel', kind: 'effect', outcome: 'sent' }], expression: { effects: [{ outcome: 'sent', set: { sentCount: value } }] } })

	it('uses the condition as a fact about the state before the operation', async () => {
		const byState = effect({ op: 'if', condition: seal('intact'), then: int('1'), else: int('0') })
		const atLeastOne = { op: 'gte', args: [{ noun: 'sentCount' }, int('1')] }
		// 選到 sent 表示操作之前封條是好的，effect 讀的也是操作之前的狀態。
		expect(await verdict(atLeastOne, [byState, condition('ok', 'sendParcel', 'refused', seal('intact'))])).toEqual({ status: 'proved' })
		// 條件反過來時不成立。
		expect((await verdict(atLeastOne, [byState, condition('ok', 'sendParcel', 'refused', seal('broken'))])).status).not.toBe('proved')
		// 條件的狀態部分不成立時，名詞的部分不能當成前提。
		const copied = { op: 'gte', args: [{ noun: 'sentCount' }, int('2')] }
		expect(await verdict(copied, [effect({ noun: 'approvals' }), condition('ok', 'sendParcel', 'refused', all(seal('broken'), enough))])).toEqual({ status: 'proved' })
		expect((await verdict(copied, [effect({ noun: 'approvals' }), condition('ok', 'sendParcel', 'refused', any(seal('broken'), enough))])).status).not.toBe('proved')
	})

	it('does not say an invariant about a state of the triggered Lifecycle holds after the operation', async () => {
		for (const about of [seal('intact'), trip('waiting')]) expect(await verdict(any(about), [effect(int('1')), condition('ok', 'sendParcel', 'refused', seal('intact'))])).toMatchObject({ status: 'skipped', reason: 'state' })
	})

	it('hands the condition over with the events it decides', async () => {
		const { engine, ids } = await workspace([SEND, condition('ok', 'sendParcel', 'refused', seal('intact'))])
		const built = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:f']!, gitCommit: 'commit-1', threads: async () => [] })
		const anchors = built.lifecycles.find(item => item.ref === ids['tmp:parcel'])!.anchors
		expect(anchors.find(item => item.on === 'event' && item.name === 'send')!.rules).toEqual([{ ref: ids['tmp:ok'], kind: 'condition' }])
	})
})
