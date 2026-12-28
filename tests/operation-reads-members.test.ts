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
// (6) 決定結果的決策表（輸出是 `{ outcome: true }`，錨點不寫 `predicate`）讀什麼就是條件讀什麼（11 §7.3「讀法不限」、D489 (2)）：同樣的診斷，位置是那一欄；guard 抽象和例子列的結果和寫成 Predicate 相同。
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

/** 決定結果的決策表：`rules` 是每一列的條件和結果。 */
const decide = (alias: string, on: string | readonly string[], inputs: readonly unknown[], rules: readonly (readonly [Readonly<Record<string, unknown>>, string])[], kinds: readonly string[] = ['condition']): SemanticOperation => rule(alias, {
	anchors: (typeof on === 'string' ? [on] : on).flatMap(operationId => kinds.map(kind => ({ operationId, kind }))),
	decisionTable: { key: `${alias}Table`, inputs, outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'first', rules: rules.map(([when, result], at) => ({ key: `r${at}`, ...(Object.keys(when).length > 0 ? { when } : {}), then: { result } })) },
})
const member = (name: string) => ({ lifecycleId: 'tmp:parcel', member: [name] })

describe('a table that decides the outcome (11 §7.3, D489 (2), D503 (3))', () => {
	const CREATED = 'anchor.operation_reads_created_state'
	const reported = async (extra: readonly SemanticOperation[], lifecycle?: unknown) => {
		const { engine, ids } = await workspace(extra, lifecycle)
		return reads(engine, `semantic/rules/${ids['tmp:ok']}.json`)
	}
	const places = (list: Awaited<ReturnType<typeof reported>>) => list.map(item => [item.level, item.code, item.path])

	it('reports each column that reads a member the operation changes, at the column', async () => {
		const list = await reported([APPROVALS, SEND, decide('ok', 'sendParcel', ['approvals', member('seal'), member('trip')], [[{ approvals: { gte: '2' }, seal: 'intact', trip: 'waiting' }, 'sent'], [{}, 'refused']])])
		expect(places(list)).toEqual([['error', TRIGGERED, '/decisionTable/inputs/2']])
		expect(list[0]!.message).toContain('the member trip (send reaches it)')
		expect(list[0]!.message).toContain('sendParcel')
		expect(await reported([APPROVALS, SEND, decide('ok', 'sendParcel', ['approvals', member('seal')], [[{ approvals: { gte: '2' }, seal: 'intact' }, 'sent'], [{}, 'refused']])])).toEqual([])
	})

	it('looks through Predicates, formulas, outputs and computed nouns', async () => {
		for (const [name, state, codes] of [['seal', 'intact', []], ['trip', 'waiting', [TRIGGERED]]] as const) {
			const inState = { state: member(name), in: [state] }
			const table = rule('t', { decisionTable: { key: 'stateTable', inputs: [member(name)], outputs: [{ key: 'yes', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'y', when: { [name]: state }, then: { yes: true } }, { key: 'n', then: { yes: false } }] } })
			const count = rule('d', { expression: { predicates: { inState: { predicate: inState } }, formulas: { count: { type: { type: 'integer', min: '0', max: '1' }, expression: { op: 'if', condition: { predicate: 'inState' }, then: int('1'), else: int('0') } } } } })
			const forms: readonly (readonly [string, unknown, readonly SemanticOperation[]])[] = [
				['inState', true, [define('d', { inState })]],
				['count', '1', [count]],
				['stateTable.yes', true, [table]],
				['flag', true, [define('d', { inState }), noun('flag', { type: 'boolean' }, { definedBy: { predicate: 'inState' } })]],
				['flag', true, [table, noun('flag', { type: 'boolean' }, { definedBy: { output: 'stateTable.yes' } })]],
			]
			for (const [column, value, extra] of forms) {
				const input = column === 'stateTable.yes' ? { output: column } : column
				expect(places(await reported([...extra, SEND, decide('ok', 'sendParcel', [input], [[{ [column]: value }, 'sent'], [{}, 'refused']])]))).toEqual(codes.map(code => ['error', code, '/decisionTable/inputs/0']))
			}
		}
	})

	it('reports a column once, for every anchor and operation it is wrong for', async () => {
		const twice = await reported([SEND, decide('ok', 'sendParcel', [member('trip')], [[{ trip: 'waiting' }, 'sent'], [{}, 'refused']], ['condition', 'permission'])])
		expect(places(twice)).toEqual([['error', TRIGGERED, '/decisionTable/inputs/0']])
		// 兩個操作都看這一欄：一筆，兩個操作都寫出來。
		const both = await reported([SEND, INSPECT, decide('ok', ['sendParcel', 'inspectParcel'], [{ operation: true }, member('trip')], [[{ operation: 'sendParcel', trip: 'waiting' }, 'sent'], [{ operation: 'sendParcel' }, 'refused'], [{ operation: 'inspectParcel', trip: 'sent' }, 'inspected'], [{ operation: 'inspectParcel' }, 'skipped']])])
		expect(places(both)).toEqual([['error', TRIGGERED, '/decisionTable/inputs/1']])
		for (const text of ['sendParcel', 'send reaches it', 'inspectParcel', 'inspect reaches it']) expect(both[0]!.message).toContain(text)
	})

	it('leaves out a column that only the rows of another operation look at', async () => {
		// wrapParcel 只改封條，它的列看行程；sendParcel 只改行程，它的列看封條。
		const wrap = operation('wrapParcel', [outcome('wrapped', 'success', { events: [event('repair', 'intactAlready')] }), outcome('intactAlready', 'failure')])
		const shared = (sendLooksAt: 'seal' | 'trip') => [SEND, wrap, decide('ok', ['sendParcel', 'wrapParcel'], [{ operation: true }, member('seal'), member('trip')], [[{ operation: 'sendParcel', [sendLooksAt]: sendLooksAt === 'seal' ? 'intact' : 'waiting' }, 'sent'], [{ operation: 'sendParcel' }, 'refused'], [{ operation: 'wrapParcel', trip: 'waiting' }, 'wrapped'], [{ operation: 'wrapParcel' }, 'intactAlready']])]
		expect(await reported(shared('seal'))).toEqual([])
		const list = await reported(shared('trip'))
		expect(places(list)).toEqual([['error', TRIGGERED, '/decisionTable/inputs/2']])
		expect(list[0]!.message).not.toContain('wrapParcel')
	})

	it('keeps the whole of a single state machine and of a created Lifecycle out of reach', async () => {
		const single = keyViewOf({ subject: { title: '包裹', summary: '一張圖' }, model: { kind: 'fsm', id: 'parcel', initial: 'waiting', states: { waiting: { on: { send: 'sent' } }, sent: {} } } } as never)
		expect(places(await reported([SEND, decide('ok', 'sendParcel', [{ lifecycleId: 'tmp:parcel' }], [[{ parcel: 'waiting' }, 'sent'], [{}, 'refused']])], single))).toEqual([['error', TRIGGERED, '/decisionTable/inputs/0']])
		const creates = (events: readonly unknown[]) => operation('sendParcel', [outcome('sent', 'success', { creates: 'tmp:parcel', ...(events.length > 0 ? { events } : {}) }), outcome('refused', 'failure')])
		const table = decide('ok', 'sendParcel', [member('seal'), member('trip')], [[{ seal: 'intact', trip: 'waiting' }, 'sent'], [{}, 'refused']])
		expect(places(await reported([creates([]), table]))).toEqual([['error', CREATED, '/decisionTable/inputs/0'], ['error', CREATED, '/decisionTable/inputs/1']])
		// 也觸發它：會被改到的那一欄報觸發的，另一欄還是報建立的。
		expect(places(await reported([creates([event('send')]), table])).sort()).toEqual([['error', CREATED, '/decisionTable/inputs/0'], ['error', TRIGGERED, '/decisionTable/inputs/1']])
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
		const level = score(branch(seal('intact'), int('2'), int('0')))
		const NOTE = noun('note', { type: 'integer', min: '0', max: '9', optional: true })
		const noted = { op: 'gte', args: [{ noun: 'note' }, int('1')] }
		const present = (value: unknown) => ({ op: 'isPresent', args: [value] })
		const plus = (value: unknown, more: string, least: string) => ({ op: 'gte', args: [{ op: 'add', args: [value, int(more)] }, int(least)] })
		const divided = (by: unknown, from: unknown = int('6')) => ({ op: 'gte', args: [{ op: 'div', args: [from, by], scale: 0, rounding: 'floor' }, int('1')] })
		const picked = branch(urgent, int('6'), int('3'))
		const SCORE = { formula: 'score' }
		const nested = score(branch(seal('intact'), branch(urgent, int('5'), int('3')), branch(seal('broken'), int('1'), branch(urgent, int('5'), int('3')))))
		const optional = (expression: unknown) => rule('d', { expression: { formulas: { score: { type: { type: 'integer', min: '0', max: '9', optional: true }, expression } } } })
		const some = optional(branch(all(seal('intact'), urgent), int('5'), { absent: true }))
		const GRADED = gradedBy('urgent', true)
		const table = (rules: readonly unknown[], extra: Readonly<Record<string, unknown>> = {}, inputs: readonly unknown[] = [{ lifecycleId: 'tmp:parcel', member: ['seal'] }, 'urgent']) => rule('t', { decisionTable: { key: 'gradedTable', inputs, outputs: [{ key: 'points', type: { type: 'integer', min: '0', max: '9' } }], hitPolicy: 'unique', rules, ...extra } })
		const good = { key: 'good', when: { seal: 'intact', urgent: true }, then: { points: '5' } }
		const calm = { key: 'calm', when: { seal: 'intact', urgent: false }, then: { points: '0' } }
		const damaged = (key: string, points: string) => ({ key, when: { seal: 'broken' }, then: { points } })
		const [MISMATCH, UNANSWERED, SILENT] = [['example.mismatch'], ['example.not_evaluable'], []] as const

		// 說明、條件、另外的規格、結果；最後是走的路徑，沒寫時是封條先壞了才寄。
		const cases: readonly (readonly [string, unknown, readonly SemanticOperation[], readonly string[], (readonly string[])?])[] = [
			// 壞了的時候 score 一定是 0，封條也不是好的：不管參數是什麼都寄不出去。
			['the state decides against a part of all', all(seal('intact'), high), [hurried], MISMATCH],
			['the same with the parts swapped', all(high, seal('intact')), [hurried], MISMATCH],
			['the state decides the value of the formula', high, [hurried], MISMATCH],
			['the state decides a part of any under not', not(any(seal('broken'), high)), [hurried], MISMATCH],
			// 狀態沒有決定時照參數的規則：不限。
			['the param still decides', high, [hurried], SILENT, ['send']],
			['the state decides for the condition', any(high, seal('broken')), [hurried], SILENT],
			['a value inside add', plus(SCORE, '1', '3'), [hurried], MISMATCH],
			['a value inside add that is enough', plus(SCORE, '2', '2'), [hurried], SILENT],
			['a value compared with eq', { op: 'eq', args: [SCORE, int('5')] }, [hurried], MISMATCH],
			['a value looked up with in', { op: 'in', args: [SCORE, [int('5'), int('6')]] }, [hurried], MISMATCH],
			['a value looked up with in where the param decides', { op: 'in', args: [SCORE, [int('5'), int('6')]] }, [hurried], SILENT, ['send']],
			['a value looked up with in that is the first option', { op: 'in', args: [SCORE, [int('0'), int('6')]] }, [hurried], SILENT],
			['an option that follows the state', { op: 'in', args: [int('5'), [SCORE, int('6')]] }, [hurried], MISMATCH],
			['an option that follows the state and matches', { op: 'in', args: [int('0'), [SCORE, int('6')]] }, [hurried], SILENT],
			['an if inside an if', high, [nested], MISMATCH],
			['an if inside an if where the param decides', high, [nested], SILENT, ['send']],
			// 可以沒有值的公式：壞了的時候沒有值。
			['isPresent of a formula the state leaves without a value', present(SCORE), [some], MISMATCH],
			['isPresent where the param decides', present(SCORE), [some], SILENT, ['send']],
			['a missing value that is compared', high, [some], UNANSWERED],
			['coalesce over a missing value', { op: 'gte', args: [{ op: 'coalesce', args: [SCORE, int('1')] }, int('2')] }, [some], MISMATCH],
			['coalesce over a missing value that is enough', { op: 'gte', args: [{ op: 'coalesce', args: [SCORE, int('3')] }, int('2')] }, [some], SILENT],
			// 決策表算出的數同時看狀態和參數，代不出來：不能安靜通過（D523）；不必知道它就決定了的照樣判斷，先後都是。
			['an output that cannot be worked out', graded, [GRADED], UNANSWERED],
			['an output that does not matter in all', all(graded, seal('intact')), [GRADED], MISMATCH],
			['the same output after the part that decides', all(seal('intact'), graded), [GRADED], MISMATCH],
			['an output that does not matter in any', any(graded, seal('broken')), [GRADED], SILENT],
			// 壞了的時候除以零：排在前面時整條求不出值，排在後面時不會求到它。
			['an earlier part divides by zero', all(divided(SCORE), seal('intact'), urgent), [level], UNANSWERED],
			['a later part divides by zero', all(seal('intact'), divided(SCORE), urgent), [level], MISMATCH],
			['an earlier part divides by zero under not', not(all(divided(SCORE), seal('intact'), urgent)), [level], UNANSWERED],
			['a part divides by zero and the param decides the rest', all(divided(SCORE), urgent), [level], UNANSWERED],
			// 被除數要看名詞、參數或代不出來的輸出也一樣：除數在這個狀態是零。
			['a noun divided by zero', not(all(divided(SCORE, { noun: 'approvals' }), seal('intact'), urgent)), [level], UNANSWERED],
			['an output divided by zero', not(all(divided(SCORE, { output: 'gradedTable.points' }), seal('intact'))), [level, GRADED], UNANSWERED],
			['a value of the param divided by zero', divided(SCORE, picked), [level], UNANSWERED],
			['a value of the param divided by two', divided(SCORE, picked), [level], SILENT, ['send']],
			// 和狀態無關、本來就求不出值的部分：除以常數 0，和值一定超出範圍的公式。
			['a part that never has a value whatever the state', any(divided(int('0'), { noun: 'approvals' }), all(seal('broken'), urgent)), [], UNANSWERED],
			['a part that reads a formula that never has a value', any(all(plus(SCORE, '0', '1'), urgent), all(seal('broken'), urgent)), [score({ op: 'add', args: [{ noun: 'approvals' }, int('10')] })], UNANSWERED],
			['a mixed value with a formula that never has a value', any({ op: 'gte', args: [{ op: 'add', args: [SCORE, branch(seal('intact'), int('1'), int('2'))] }, int('1')] }, urgent), [score({ op: 'add', args: [{ noun: 'approvals' }, int('10')] })], UNANSWERED],
			// 前面的可能沒有值：不能說整條一定不成立（反過來是一定成立）。先問過有沒有值的一定求得出。
			['an earlier part may have no value', not(all(noted, seal('intact'), urgent)), [NOTE], UNANSWERED],
			['an earlier part that was asked for first', all(present({ noun: 'note' }), noted, seal('intact'), urgent), [NOTE], MISMATCH],
			['a mixed value that was asked for first', all(present({ noun: 'note' }), { op: 'gte', args: [{ op: 'add', args: [{ noun: 'note' }, SCORE] }, int('1')] }, urgent), [NOTE, level], SILENT],
			['an earlier part that always has a value', all(is({ noun: 'urgent' }, false), seal('intact')), [], MISMATCH],
			// 壞了的時候公式的值超出宣告的範圍，求不出值：不能拿那個值來比。
			['a formula out of its range', high, [score(branch(all(seal('intact'), urgent), int('5'), int('12')))], UNANSWERED],
			// 讀到的輸出沒有答案時整條求不出，不看它排在哪裡、用不用得到（`output-facts.ts` 的 `undecidedIn`）：和一般的運算式不同。
			...([
				['a table with a gap in the state', [table([good])]],
				['a table that contradicts itself in the state', [table([good, calm, damaged('high', '5'), damaged('low', '0')])]],
				['a table that declares the state impossible', [table([good, calm], { infeasible: [{ why: '壞了不會來問', when: { seal: 'broken' } }] })]],
				['a table with a gap that only the param decides', [table([{ key: 'good', when: { urgent: true }, then: { points: '5' } }], {}, ['urgent'])]],
			] as const).flatMap(([title, extra]) => ([
				['before the part that decides', all(graded, seal('intact'))],
				['after the part that decides', all(seal('intact'), graded)],
				['in any', any(graded, seal('broken'))],
				['in any after the part that decides', any(seal('broken'), graded)],
				['under not', not(all(graded, seal('intact')))],
			] as const).map(([place, predicate]) => [`${title}, ${place}`, predicate, extra, UNANSWERED] as const)),
			// 沒有答案的不是這個狀態：不受影響。
			['a table that declares only another state impossible', any(seal('intact'), graded), [table([good, calm], { infeasible: [{ why: '壞了不會來問', when: { seal: 'broken' } }] })], SILENT, ['send']],
		]
		for (const [title, predicate, extra, expected, events] of cases) {
			it(`${title}: ${expected[0] ?? 'nothing to report'}`, async () => {
				expect((await row(predicate, extra, events)).filter(code => code !== 'example.infeasible')).toEqual(expected)
			}, 60_000)
		}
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
		// 公式看狀態選核准數或 0：狀態代進去就算得出來，壞了之後一定不到 2，走得到。
		const score = rule('d', { expression: { predicates: { intact: { predicate: seal('intact') } }, formulas: { score: { type: { type: 'integer', min: '0', max: '9' }, expression: { op: 'if', condition: { predicate: 'intact' }, then: { noun: 'approvals' }, else: int('0') } } } } })
		const formula = await analyze([APPROVALS, score, SEND, INSPECT, condition('ok', 'sendParcel', 'refused', { op: 'gte', args: [{ formula: 'score' }, int('2')] }), condition('bad', 'inspectParcel', 'skipped', { op: 'lt', args: [{ formula: 'score' }, int('2')] })])
		expect([formula.result.applied, formula.codes]).toEqual([true, []])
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

	describe('a column of a guard table that may have no value', () => {
		const NOTE = noun('note', { type: 'integer', min: '0', max: '9', optional: true })
		const WAITING = keyViewOf({ subject: { title: '包裹', summary: '封條和行程' }, model: { kind: 'composition', id: 'parcel', defs: {
			seal: { kind: 'fsm', id: 'seal', initial: 'intact', states: { intact: { on: { damage: 'broken' } }, broken: { on: { repair: 'intact' } } } },
			trip: { kind: 'fsm', id: 'trip', initial: 'waiting', states: { waiting: { on: { send: 'sent' } }, sent: { on: { inspect: 'inspected' } }, inspected: {} } },
		}, members: { seal: 'seal', trip: 'trip' }, events: { damage: [{ member: 'seal', event: 'damage' }], repair: [{ member: 'seal', event: 'repair' }], send: [{ member: 'trip', event: 'send' }], inspect: [{ member: 'trip', event: 'inspect' }] } }, events: { send: { condition: true }, inspect: { condition: true } } } as never)
		/** 寄出要那一欄是 `yes`，檢查要它是 `no`：同一個值不可能兩個都要，除非它求不出、兩張表都沒有決定。 */
		const guard = (name: string, column: string, yes: unknown, no: unknown, more: Readonly<Record<string, unknown>> = {}) => rule(name, { anchors: [{ lifecycleId: 'tmp:parcel', event: name, kind: 'condition' }], decisionTable: { key: `${name}Table`, inputs: [column], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'y', when: { [column]: yes }, then: { ok: true } }, { key: 'n', when: { [column]: no }, then: { ok: false } }], guards: [{ event: name, output: 'ok', values: [true] }], ...more } })
		const both = (column: string, yes: unknown, no: unknown, more?: Readonly<Record<string, unknown>>) => [guard('send', column, yes, no, more), guard('inspect', column, no, yes, more)]
		const upstream = (rules: readonly unknown[]) => rule('t', { decisionTable: { key: 'gradedTable', inputs: ['approvals'], outputs: [{ key: 'points', type: { type: 'integer', min: '0', max: '9' } }], hitPolicy: 'unique', rules } })
		const noted = { op: 'gte', args: [{ noun: 'note' }, int('1')] }
		const present = { op: 'isPresent', args: [{ noun: 'note' }] }
		const level = (expression: unknown, optional = false) => rule('d', { expression: { formulas: { level: { type: { type: 'integer', min: '0', max: '9', ...(optional ? { optional: true } : {}) }, expression } } } })
		const ruledOut = ['unreachable trip=inspected']
		it.each<readonly [string, readonly SemanticOperation[], readonly string[]]>([
			['a Predicate over a noun that may be missing', [NOTE, one('ready', noted), ...both('ready', true, false)], []],
			['a Predicate that asks for the noun first', [NOTE, one('ready', all(present, noted)), ...both('ready', true, false)], ruledOut],
			['a Predicate over a noun that is always there', [APPROVALS, one('ready', { op: 'gte', args: [{ noun: 'approvals' }, int('1')] }), ...both('ready', true, false)], ruledOut],
			['a formula over a noun that may be missing', [NOTE, level({ op: 'min', args: [{ noun: 'note' }, int('9')] }), ...both('level', { gte: '1' }, { lt: '1' })], []],
			['a formula out of its range', [APPROVALS, level({ op: 'add', args: [{ noun: 'approvals' }, int('5')] }), ...both('level', { gte: '7' }, { lt: '7' })], []],
			['a computed noun', [NOTE, one('ready', noted), noun('readyFlag', { type: 'boolean' }, { definedBy: { predicate: 'ready' } }), ...both('readyFlag', true, false)], []],
			// 上游的表有缺口（核准數是 0 時）：讀到它的 Predicate 求不出。沒有缺口的照舊。
			['a Predicate over an output without an answer', [APPROVALS, upstream([{ key: 'some', when: { approvals: { gte: '1' } }, then: { points: '5' } }]), one('ready', graded), ...both('ready', true, false)], []],
			['a Predicate over an output that always has an answer', [APPROVALS, upstream([{ key: 'some', when: { approvals: { gte: '1' } }, then: { points: '5' } }, { key: 'none', when: { approvals: { lt: '1' } }, then: { points: '0' } }]), one('ready', graded), ...both('ready', true, false)], ruledOut],
			// 表宣告不可能的是某些值；求不出值不是其中一個，不能當成不會發生。
			['a formula with values the tables declare impossible', [NOTE, level({ op: 'min', args: [{ noun: 'note' }, int('9')] }), ...both('level', { gte: '1', lt: '8' }, { lt: '1' }, { infeasible: [{ why: '不會到 8', when: { level: { gte: '8' } } }] })], []],
			// 沿 Predicate 讀到這份 Lifecycle 的狀態：狀態代進去之後剩下的條件，和狀態決定了但前面可能求不出的，也一樣。
			['a Predicate over the state and a noun that may be missing', [NOTE, one('ready', all(any(seal('intact'), seal('broken')), noted)), ...both('ready', true, false)], []],
			['a Predicate over the state that asks for the noun first', [NOTE, one('ready', all(any(seal('intact'), seal('broken')), present, noted)), ...both('ready', true, false)], ruledOut],
			['a Predicate the state decides after a part that may have no value', [NOTE, one('ready', all(noted, seal('intact'), seal('broken'))), ...both('ready', true, false)], []],
			['a Predicate the state decides first', [NOTE, one('ready', all(seal('intact'), seal('broken'), noted)), ...both('ready', true, false)], ['unreachable trip=sent', ...ruledOut]],
		])('keeps the edge where the table decides nothing: %s', async (_, extra, expected) => {
			const { result, codes } = await analyze(extra, WAITING)
			expect([result.applied, codes]).toEqual([true, expected])
		}, 60_000)
	})

	// D565：操作的條件或決定結果的表求不出值時，那個事件會不會發生沒有決定，和環境事件的表一樣留著那條邊；證得出不成立的才拿掉。
	describe('a condition of an operation that may have no value (D565)', () => {
		const NOTE = noun('note', { type: 'integer', min: '0', max: '9', optional: true })
		const noted = { op: 'gte', args: [{ noun: 'note' }, int('1')] }
		const asked = all({ op: 'isPresent', args: [{ noun: 'note' }] }, noted)
		/** 看過狀態才輪到 `part`，但是狀態不決定結果。 */
		const seen = (part: unknown) => all(any(seal('intact'), seal('broken')), part)
		const divided = (divisor: unknown) => ({ op: 'gte', args: [{ op: 'div', args: [int('6'), divisor], scale: 0, rounding: 'floor' }, int('2')] })
		const outcomes = { send: ['sendParcel', 'sent', 'refused'], inspect: ['inspectParcel', 'inspected', 'skipped'] } as const
		/** 決定結果的表：第一條符合的 `rules` 是 true 時觸發事件。 */
		const table = (name: keyof typeof outcomes, inputs: readonly unknown[], rules: readonly (readonly [Readonly<Record<string, unknown>>, boolean])[], kinds?: readonly string[]) => {
			const [on, yes, no] = outcomes[name]
			return decide(`${name}Rule`, on, inputs, rules.map(([when, happens]) => [when, happens ? yes : no] as const), kinds)
		}
		/** 寄出要 `ready` 成立，檢查要它不成立：同一個值不可能兩個都要，除非它求不出。 */
		const tables = (kinds?: readonly string[]) => [table('send', ['ready'], [[{ ready: true }, true], [{ ready: false }, false]], kinds), table('inspect', ['ready'], [[{ ready: false }, true], [{ ready: true }, false]], kinds)]
		const conditions = (kind?: string) => [condition('ok', 'sendParcel', 'refused', seen({ predicate: 'ready' }), kind), condition('bad', 'inspectParcel', 'skipped', not(seen({ predicate: 'ready' })), kind)]
		/** 環境事件的表也讀 `ready`（不影響它會不會發生），所以直接讀它的和沿狀態讀到的是同一個變數。 */
		const shared = rule('damaged', { anchors: [{ lifecycleId: 'tmp:parcel', event: 'damage', kind: 'condition' }], decisionTable: { key: 'damagedTable', inputs: ['ready'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'any', then: { ok: true } }], guards: [{ event: 'damage', output: 'ok', values: [true] }] } })
		const count = (min: string) => noun('count', { type: 'integer', min, max: '9' })
		const approvals = (cell: unknown) => ({ approvals: cell })
		const few = table('inspect', ['approvals'], [[approvals({ lt: '5' }), true], [approvals({ gte: '5' }), false]])
		const ruledOut = ['unreachable trip=inspected']
		const forms: readonly (readonly [string, readonly SemanticOperation[]])[] = [['deciding tables', tables()], ['permission tables', tables(['permission'])], ['conditions', conditions()], ['permissions', conditions('permission')], ['a condition through the state and a table', [conditions()[0]!, tables()[1]!, shared]]]
		const values: readonly (readonly [string, readonly SemanticOperation[], readonly string[]])[] = [
			['a noun that may be missing', [NOTE, one('ready', noted)], []],
			['a noun it asks for first', [NOTE, one('ready', asked)], ruledOut],
			['a divisor that may be 0', [count('0'), one('ready', divided({ noun: 'count' }))], []],
			['a divisor that is never 0', [count('1'), one('ready', divided({ noun: 'count' }))], ruledOut],
			// 讀狀態的條件在每個狀態都求不出值時代不出來，照舊是檢查沒有完成，不推論。
			['a division by 0', [one('ready', divided(int('0')))], []],
		]
		it.each(forms.flatMap(([form, rules]) => values.map(([value, defined, expected]) => [`${form}, ${value}`, [SEND, INSPECT, ...defined, ...rules], value === 'a division by 0' && !form.endsWith('tables') ? [false, ['lifecycle.guard_check_incomplete']] : [true, expected]] as const)))('keeps the edge unless it is proved false: %s', async (_, extra, expected) => {
			const { result, codes } = await analyze(extra, parcel({ drop: false, ...(extra.includes(shared) ? { conditions: ['damage'] } : {}) }))
			expect([result.applied, codes]).toEqual(expected)
		}, 60_000)

		it.each<readonly [string, readonly SemanticOperation[], readonly string[]]>([
			// 各自的條件：核准數不夠就不會寄出，另一條求不求得出都一樣。
			['another condition that fails', [SEND, INSPECT, one('ready', noted), condition('ok', 'sendParcel', 'refused', { predicate: 'ready' }), table('send', ['approvals'], [[approvals({ gte: '5' }), true], [{}, false]]), few], ruledOut],
			// 同一張表有一欄求不出時整張沒有答案，就算有一條規則不看它。
			['another column of the same table', [SEND, INSPECT, one('ready', noted), table('send', ['approvals', 'ready'], [[approvals({ lt: '5' }), false], [{ ready: true }, true], [{}, false]]), few], []],
			['another column, asked for first', [SEND, INSPECT, one('ready', asked), table('send', ['approvals', 'ready'], [[approvals({ lt: '5' }), false], [{ ready: true }, true], [{}, false]]), few], ruledOut],
			['a column no rule of the table looks at', [SEND, INSPECT, one('ready', noted), table('send', ['approvals', 'ready'], [[approvals({ gte: '5' }), true], [{}, false]]), few], []],
			['a column the state decides', [SEND, INSPECT, one('ready', all(noted, seal('intact'), seal('broken'))), table('send', ['approvals', 'ready'], [[approvals({ gte: '5' }), true], [{}, false]]), few], []],
			// 每次呼叫各自取值的參數求不出值時也一樣。
			['a param that may be missing', [operation('sendParcel', [outcome('sent', 'success', { events: [event('send', 'refused')] }), outcome('refused', 'failure')], { params: ['note'] }), INSPECT, one('ready', noted), table('send', ['approvals', 'ready'], [[approvals({ gte: '5' }), true], [{}, false]]), few], []],
			['a param that may be missing and the state', [operation('sendParcel', [outcome('sent', 'success', { events: [event('send', 'refused')] }), outcome('refused', 'failure')], { params: ['note'] }), INSPECT, one('ready', seen(noted)), table('send', ['approvals', 'ready'], [[approvals({ gte: '5' }), true], [{}, false]]), few], []],
			['a param it asks for first', [operation('sendParcel', [outcome('sent', 'success', { events: [event('send', 'refused')] }), outcome('refused', 'failure')], { params: ['note'] }), INSPECT, one('ready', asked), table('send', ['approvals', 'ready'], [[approvals({ gte: '5' }), true], [{}, false]]), few], ruledOut],
			// 讀狀態的欄也在那張表裡：求不出時不看它。
			['a state column of the same table', [SEND, INSPECT, one('ready', noted), table('send', [member('seal'), 'ready'], [[{ seal: 'broken' }, true], [{}, false]]), table('inspect', [member('seal')], [[{ seal: 'intact' }, true], [{}, false]])], []],
			['a state column of a table that always answers', [SEND, INSPECT, one('ready', asked), table('send', [member('seal'), 'ready'], [[{ seal: 'broken' }, true], [{}, false]]), table('inspect', [member('seal')], [[{ seal: 'intact' }, true], [{}, false]])], ruledOut],
			// 兩個操作都會觸發：一個操作的表求不出，那個操作可能觸發。它自己的另一條條件不成立時就不會，也不影響另一個操作的表讀同一個名詞。
			['a table of another operation that a condition rules out', [SEND, operation('resendParcel', [outcome('resent', 'success', { events: [event('send', 'refused')] }), outcome('refused', 'failure')]), INSPECT, one('ready', noted), table('send', ['approvals'], [[approvals({ gte: '5' }), true], [{}, false]]), condition('brokenOnly', 'resendParcel', 'refused', seal('broken')), decide('again', 'resendParcel', ['approvals', 'ready'], [[approvals({ gte: '7' }), 'resent'], [{}, 'refused']]), table('inspect', ['approvals', member('seal')], [[{ approvals: { lt: '5' }, seal: 'intact' }, true], [{}, false]])], ruledOut],
			['a table of another operation', [SEND, operation('resendParcel', [outcome('resent', 'success', { events: [event('send', 'refused')] }), outcome('refused', 'failure')]), INSPECT, one('ready', noted), table('send', ['approvals'], [[approvals({ gte: '5' }), true], [{}, false]]), decide('again', 'resendParcel', ['approvals', 'ready'], [[approvals({ gte: '7' }), 'resent'], [{}, 'refused']]), few], []],
			// 一張表決定兩個操作：只有包裝的列看、讀到寄出才回傳的名詞的欄，不影響寄出。
			['a column only the rows of another operation look at', [operation('sendParcel', [outcome('sent', 'success', { events: [event('send', 'refused')], returns: ['note'] }), outcome('refused', 'failure')]), operation('wrapParcel', [outcome('wrapped', 'success'), outcome('unwrapped', 'failure')]), INSPECT, one('ready', noted),
				decide('ok', ['sendParcel', 'wrapParcel'], [{ operation: true }, 'approvals', 'ready'], [[{ operation: 'sendParcel', approvals: { gte: '5' } }, 'sent'], [{ operation: 'sendParcel' }, 'refused'], [{ operation: 'wrapParcel', ready: true }, 'wrapped'], [{ operation: 'wrapParcel' }, 'unwrapped']]), few], ruledOut],
			// 表怎麼填都只給失敗：求不出時也不會寄出。有缺口就可能沒有給失敗。
			['a table that only gives failures', [operation('sendParcel', [outcome('sent', 'success', { events: [event('send', 'refused')] }), outcome('refused', 'failure'), outcome('lost', 'failure')]), INSPECT, one('ready', noted), decide('sendRule', 'sendParcel', ['ready'], [[{ ready: true }, 'lost'], [{}, 'refused']]), few], [...ruledOut, 'unreachable trip=sent']],
			['a table that only gives one failure', [SEND, INSPECT, one('ready', noted), table('send', ['ready'], [[{ ready: true }, false], [{}, false]]), few], [...ruledOut, 'unreachable trip=sent']],
			['a table with a success no input selects', [SEND, INSPECT, one('ready', noted), table('send', ['ready', 'approvals'], [[{ ready: true }, false], [{}, false], [approvals({ gte: '5' }), true]]), few], [...ruledOut, 'unreachable trip=sent']],
			['a table with a failure and a gap', [SEND, INSPECT, one('ready', noted), table('send', ['approvals', 'ready'], [[approvals({ lt: '5' }), false]]), few], []],
			['a table with a failure and a gap, asked for first', [SEND, INSPECT, one('ready', asked), table('send', ['approvals', 'ready'], [[approvals({ lt: '5' }), false]]), few], ruledOut],
			['a table without an answer to some inputs', [SEND, INSPECT, table('send', ['approvals'], [[approvals({ lt: '4' }), false]]), table('inspect', ['approvals'], [[approvals({ lt: '5' }), true], [{}, false]])], []],
		])('looks at the whole table and at nothing else: %s', async (_, extra, expected) => {
			const { result, codes } = await analyze([APPROVALS, NOTE, ...extra], parcel({ repair: false, drop: false }))
			expect([result.applied, [...codes].sort()]).toEqual([true, expected])
		}, 60_000)

		// 求不出的只有那張表：別的 Rule 讀同一欄、要相反的值時，不能拿那張表的欄說兩邊衝突（D565 (2)）。每一種都對照先問過有沒有給的，那時兩邊真的衝突。
		const VIP = noun('vip', { type: 'boolean' })
		const second = (inputs: readonly unknown[], rules: readonly (readonly [Readonly<Record<string, unknown>>, boolean])[]) => decide('second', 'sendParcel', inputs, rules.map(([when, happens]) => [when, happens ? 'sent' : 'refused'] as const))
		const needsVip = table('send', ['ready', 'vip'], [[{ vip: true }, true], [{}, false]])
		const inspectWithoutVip = table('inspect', ['vip'], [[{ vip: false }, true], [{}, false]])
		const neverSent = ['unreachable trip=inspected', 'unreachable trip=sent']
		it.each<readonly [string, readonly SemanticOperation[], readonly string[]]>([
			['another table asks for the opposite', [needsVip, second(['vip'], [[{ vip: false }, true], [{}, false]])], neverSent],
			['another table without an answer because of the same value', [needsVip, second(['ready', 'vip'], [[{ vip: false }, true], [{}, false]])], neverSent],
			['a condition asks for the opposite', [define('v', { isVip: is({ noun: 'vip' }, true) }), table('send', ['ready', 'isVip'], [[{ isVip: false }, true], [{}, false]]), rule('ok', { anchors: [{ operationId: 'sendParcel', kind: 'condition', outcome: 'refused', predicate: 'isVip' }] })], neverSent],
			['a condition reads the same value', [table('send', ['ready'], [[{ ready: false }, true], [{}, false]]), rule('ok', { anchors: [{ operationId: 'sendParcel', kind: 'condition', outcome: 'refused', predicate: 'ready' }] })], neverSent],
			// 只有一部分衝突：第一張表有答案時核准數至少 5，寄出一定要 vip；檢查要不是 vip。
			['another table that agrees in part', [table('send', ['ready', 'approvals'], [[approvals({ gte: '5' }), true], [{}, false]]), second(['approvals', 'vip'], [[approvals({ lt: '5' }), true], [{ vip: true }, true], [{}, false]]), inspectWithoutVip], ['unreachable trip=inspected']],
		])('does not let a table without an answer contradict another rule: %s', async (_, extra, expected) => {
			for (const [value, codes] of [[noted, []], [asked, expected]] as const) {
				const found = await analyze([APPROVALS, NOTE, VIP, SEND, INSPECT, one('ready', value), ...extra], parcel({ repair: false, drop: false }))
				expect([found.result.applied, [...found.codes].sort()]).toEqual([true, codes])
			}
		}, 60_000)

		// 好幾個成功的結果（D489 (2)）：表給過一個成功的結果，也可能什麼都沒給，那時另一個成功的結果也可能。
		const SEVERAL = operation('sendParcel', [outcome('held', 'success'), outcome('sent', 'success', { events: [event('send', 'refused')] }), outcome('refused', 'failure')])
		const IS_VIP = define('v', { isVip: is({ noun: 'vip' }, true) })
		const holdsVip = decide('send', 'sendParcel', ['ready', 'isVip'], [[{ isVip: true }, 'held']])
		const severalSuccesses: readonly (readonly [string, readonly SemanticOperation[]])[] = [
			['a condition that needs the same value', [IS_VIP, holdsVip, rule('ok', { anchors: [{ operationId: 'sendParcel', kind: 'condition', outcome: 'refused', predicate: 'isVip' }] })]],
			['another table that gives the other success', [IS_VIP, holdsVip, second(['isVip'], [[{ isVip: true }, true], [{}, false]])]],
		]
		it.each(severalSuccesses)('keeps every success a table with a gap may leave open: %s', async (_, rules) => {
			for (const [value, codes] of [[noted, []], [asked, neverSent]] as const) {
				const found = await analyze([NOTE, VIP, SEVERAL, INSPECT, one('ready', value), ...rules], parcel({ repair: false, drop: false }))
				expect([found.result.applied, [...found.codes].sort()]).toEqual([true, codes])
			}
			// 沒有缺口、每一列都給 `held` 時，求不出答案也不會是 `sent`。
			const full = await analyze([NOTE, VIP, SEVERAL, INSPECT, one('ready', noted), IS_VIP, decide('send', 'sendParcel', ['ready', 'isVip'], [[{ isVip: true }, 'held'], [{}, 'held']]), ...rules.slice(2)], parcel({ repair: false, drop: false }))
			expect([full.result.applied, [...full.codes].sort()]).toEqual([true, neverSent])
		}, 60_000)

		it('ignores whether a table has an answer when that changes nothing', async () => {
			// 在每個狀態都代不出來的欄，本來會讓整個檢查沒有完成；表給的都是同一個結果，或另一條條件一定不成立時，有沒有答案都一樣。
			const unknown = one('ready', seen(divided(int('0'))))
			const check = async (rules: readonly SemanticOperation[]) => {
				const { result, codes } = await analyze([APPROVALS, NOTE, SEND, INSPECT, unknown, ...rules, few], parcel({ repair: false, drop: false }))
				return [result.applied, [...codes].sort()]
			}
			const least = second(['approvals'], [[approvals({ gte: '5' }), true], [{}, false]])
			expect(await check([table('send', ['ready'], [[{ ready: true }, true], [{}, false]]), least])).toEqual([false, ['lifecycle.guard_check_incomplete']])
			expect(await check([table('send', ['ready'], [[{ ready: true }, true], [{}, true]]), least])).toEqual([true, ruledOut])
			// 有缺口的表不是每次都有同一個答案，但是沒有給失敗的結果，寄不寄出不看它。
			expect(await check([table('send', ['ready'], [[{ ready: true }, true]]), least])).toEqual([true, ruledOut])
		}, 60_000)

		it('does not look at what an effect cannot work out', async () => {
			// `effect` 只說寄出之後的值，不決定會不會寄出：它求不出值時，照舊由條件說走不到。
			const least = table('send', ['approvals'], [[approvals({ gte: '5' }), true], [{}, false]])
			const writes = rule('written', { anchors: [{ operationId: 'sendParcel', kind: 'effect', outcome: 'sent' }], expression: { effects: [{ outcome: 'sent', set: { total: { op: 'min', args: [{ noun: 'note' }, int('9')] } } }] } })
			const send = operation('sendParcel', [outcome('sent', 'success', { changes: ['total'], events: [event('send', 'refused')] }), outcome('refused', 'failure')])
			const { result, codes } = await analyze([APPROVALS, NOTE, noun('total', { type: 'integer', min: '0', max: '9' }), send, INSPECT, least, writes, few], parcel({ repair: false, drop: false }))
			expect([result.applied, codes, result.findings.some(item => item.message.includes('note'))]).toEqual([true, ruledOut, false])
		}, 60_000)

		it('does not settle an assertion by an edge that may not exist, and says which value may be missing (D568)', async () => {
			const reached = { kind: 'state', member: 'trip', is: 'inspected' }
			const lifecycle = keyViewOf({ subject: { title: '包裹', summary: '行程' }, model: { kind: 'composition', id: 'parcel', defs: {
				seal: { kind: 'fsm', id: 'seal', initial: 'intact', states: { intact: { on: { damage: 'broken' } }, broken: {} } },
				trip: { kind: 'fsm', id: 'trip', initial: 'waiting', states: { waiting: { on: { send: 'sent' } }, sent: { on: { inspect: 'inspected' } }, inspected: {} } },
			}, members: { seal: 'seal', trip: 'trip' }, events: { damage: [{ member: 'seal', event: 'damage' }], send: [{ member: 'trip', event: 'send' }], inspect: [{ member: 'trip', event: 'inspect' }] }, assertions: { never: { kind: 'invariant', assert: { kind: 'not', of: reached } }, can: { kind: 'reachability', assert: reached }, always: { kind: 'recoverability', assert: reached } } }, assertions: { never: { necessary: true }, can: { necessary: true } } } as never)
			const seenBy = async (value: unknown) => {
				const { result, messages } = await analyze([NOTE, SEND, INSPECT, one('ready', value), ...tables()], lifecycle)
				// 求得出值的不寫「求得出」。
				expect(messages.filter(item => item.includes('= worked out') || item.includes('with  with'))).toEqual([])
				return [[...result.assertions.values()], result.findings.filter(item => item.code === 'lifecycle.assertion_failed').map(item => item.kind), messages.some(item => item.includes('ready = no value (not proved to always have one)'))]
			}
			// 反例和走法都要經過求不出值的條件：兩個都沒有查完（D568；細節在 uncertain-edges.test.ts）。求得出值時寄出之後一定檢查不了，所以回不去的反例照舊。
			for (const value of [noted, seen(noted)]) expect(await seenBy(value)).toEqual([['incomplete', 'incomplete', 'fail'], ['information'], true])
			expect(await seenBy(asked)).toEqual([['pass', 'fail', 'fail'], ['information', 'knownContradiction', 'information'], false])
		}, 60_000)

		it('tries only the values a condition can have', async () => {
			// 一定求不出值的只有一種；沿狀態讀到同一個 Predicate 的兩個操作一起求得出或求不出：求得出時兩條邊都在或都拿掉；求不出的三種是直接讀的那一邊、沿狀態讀的那一邊，或兩邊都不知道在不在（D568）。
			const zero = await analyze([SEND, INSPECT, one('ready', divided(int('0'))), ...tables()], parcel({ drop: false }))
			expect([zero.result.applied, zero.result.statistics?.combinations]).toEqual([true, 1])
			const both = await analyze([NOTE, SEND, INSPECT, one('ready', noted), conditions()[0]!, table('inspect', ['ready'], [[{ ready: true }, true], [{ ready: false }, false]]), shared], parcel({ drop: false, conditions: ['damage'] }))
			expect([both.result.applied, both.result.statistics?.removedEdgeSets]).toEqual([true, 5])
			// 一個事件自己讀的條件併成一個值時，「成立」不包括求不出（D568）。
			const lone = keyViewOf({ subject: { title: '包裹', summary: '行程' }, model: { kind: 'fsm', id: 'trip', initial: 'waiting', states: { waiting: { on: { send: 'sent' } }, sent: {} }, assertions: { never: { kind: 'invariant', assert: { kind: 'not', of: { kind: 'state', is: 'sent' } } } } }, assertions: { never: { necessary: true } } } as never)
			for (const value of [noted, asked]) {
				const { messages } = await analyze([NOTE, SEND, one('ready', value), table('send', ['ready'], [[{ ready: true }, true], [{}, false]])], lone)
				expect(messages.filter(item => item.includes(`the conditions of the operations that trigger send = met:`))).toHaveLength(1)
			}
		}, 60_000)

		it('names only the nouns that decide whether the event happens', async () => {
			// 沒有規則看的欄，求得出值時不影響事件會不會發生；可能求不出值時會。
			const change = operation('fixParcel', [outcome('fixed', 'success', { changes: ['approvals', 'note'] })])
			const changed = async (value: unknown) => (await analyze([APPROVALS, count('0'), NOTE, change, SEND, one('ready', value), table('send', ['count', 'approvals', 'ready'], [[{ count: { gte: '5' } }, true], [{}, false]])], parcel({ drop: false }))).result.findings.filter(item => item.code === 'lifecycle.guard_value_changed_by_operation').map(item => item.message.match(/read the noun (\S+),/u)?.[1])
			expect(await changed(asked)).toEqual([])
			expect(await changed(noted)).toEqual(['note'])
		}, 60_000)

		it('does not contradict an example row when the deciding table may have no answer', async () => {
			const withNote = operation('sendParcel', [outcome('sent', 'success', { events: [event('send', 'refused')] }), outcome('refused', 'failure')], { params: ['note'] })
			// 核准數不夠就不寄；`ready` 沒有規則看，但是它求不出值時整張表沒有答案。
			const enoughOnly = table('send', ['approvals', 'ready'], [[approvals({ gte: '5' }), true], [{}, false]])
			const codes = async (op: SemanticOperation, value: unknown, values: Readonly<Record<string, unknown>>, rules: readonly SemanticOperation[] = [enoughOnly]) => {
				const { engine, ids } = await workspace([APPROVALS, NOTE, op, one('ready', value), ...rules, { op: 'create', kind: 'scenario', alias: 'tmp:row', data: { title: 'row', given: ['開始'], when: ['看看'], then: ['結束'], demonstrates: ['tmp:base'], eventPath: { lifecycleId: 'tmp:parcel', events: ['send'] }, examples: { inputs: Object.keys(values), expects: [], rows: [{ title: 'r', source: 'requirement', values, expect: {} }] } } } as SemanticOperation], parcel({ drop: false }))
				return (await validate(engine)).filter(item => item.file === `semantic/scenarios/${ids['tmp:row']}.json` && item.code.startsWith('example.')).map(item => [item.code, item.message.includes('the decision table sendRuleTable may have no answer for some values of the operation\'s params')])
			}
			const [mismatch, unanswered] = [[['example.mismatch', false]], [['example.not_evaluable', false]]]
			expect(await codes(SEND, noted, { approvals: '3', note: null })).toEqual(unanswered)
			expect(await codes(SEND, noted, { approvals: '3' })).toEqual(unanswered)
			expect(await codes(SEND, noted, { approvals: '3', note: '2' })).toEqual(mismatch)
			// 另一張表讀同一欄、要相反的值：那張表沒有答案時不能說兩邊衝突；給了備註就真的衝突。
			const shares = [VIP, table('send', ['ready', 'vip'], [[{ vip: true }, true], [{}, false]]), second(['vip'], [[{ vip: false }, true], [{}, false]])]
			expect(await codes(SEND, noted, { note: null, vip: false }, shares)).toEqual(unanswered)
			expect(await codes(SEND, noted, { note: '3', vip: false }, shares)).toEqual(mismatch)
			expect(await codes(SEND, asked, { note: null, vip: false }, shares)).toEqual(mismatch)
			for (const [, rules] of severalSuccesses) {
				expect(await codes(SEVERAL, noted, { note: null, vip: true }, [VIP, ...rules])).toEqual(unanswered)
				expect(await codes(SEVERAL, noted, { note: '3', vip: true }, [VIP, ...rules])).toEqual(mismatch)
			}
			// 另一條條件確定不成立：表有沒有答案都不會寄出（D565 (1)），不管求不出的那一欄有沒有規則看。條件自己求不出、或表可能給寄出時不知道。
			const needsIt = [VIP, IS_VIP, rule('ok', { anchors: [{ operationId: 'sendParcel', kind: 'condition', outcome: 'refused', predicate: 'isVip' }] })]
			for (const when of [{ approvals: { lt: '5' } }, { ready: true }]) {
				const decided = [...needsIt, decide('send', 'sendParcel', ['ready', 'approvals'], [[when, 'sent'], [{}, 'refused']])]
				expect(await codes(SEND, noted, { note: null, approvals: '3', vip: false }, decided)).toEqual(mismatch)
				expect(await codes(SEND, noted, { note: null, approvals: '3', vip: true }, decided)).toEqual(unanswered)
			}
			const needsBoth = [...needsIt, rule('also', { anchors: [{ operationId: 'sendParcel', kind: 'condition', outcome: 'refused', predicate: 'ready' }] })]
			expect(await codes(SEND, noted, { note: null, vip: false }, needsBoth)).toEqual(mismatch)
			expect(await codes(SEND, noted, { note: null, vip: true }, needsBoth)).toEqual(unanswered)
			// 求不出的是條件，那張表在這一列有答案、給了失敗：不算它也可能沒有答案。
			const memo = [noun('memo', { type: 'integer', min: '0', max: '9', optional: true }), rule('also', { anchors: [{ operationId: 'sendParcel', kind: 'condition', outcome: 'refused', predicate: 'also' }], expression: { predicates: { also: { predicate: { op: 'gte', args: [{ noun: 'memo' }, int('1')] } } } } }), enoughOnly]
			expect(await codes(SEND, noted, { note: '2', approvals: '3', memo: null }, memo)).toEqual(mismatch)
			expect(await codes(SEND, noted, { note: null, approvals: '3', memo: '2' }, memo)).toEqual(unanswered)
			expect(await codes(SEND, noted, { note: '2', approvals: '6', memo: null }, memo)).toEqual(unanswered)
			// 另一個操作確定會觸發同一個事件時，這一個求不求得出都一樣。
			const again = [VIP, IS_VIP, operation('resendParcel', [outcome('resent', 'success', { events: [event('send', 'refused')] }), outcome('refused', 'failure')]), rule('ok', { anchors: [{ operationId: 'resendParcel', kind: 'condition', outcome: 'refused', predicate: 'isVip' }] }), table('send', ['ready'], [[{ ready: true }, true], [{}, false]])]
			expect(await codes(SEND, noted, { note: null, vip: true }, again)).toEqual([])
			expect(await codes(SEND, noted, { note: null, vip: false }, again)).toEqual(unanswered)
			// 兩張表各有自己的原因可能沒有答案（一欄求不出，一欄沒有給或讀參數）：要兩張都沒有答案才寄得出時也不知道。
			const [MEMO, GOLD] = [noun('memo', { type: 'integer', min: '0', max: '9', optional: true }), noun('gold', { type: 'boolean' })]
			const memoed = define('m', { memoed: { op: 'gte', args: [{ noun: 'memo' }, int('1')] } })
			const golden = (on: string, success: string) => decide('golden', on, ['memoed', 'gold'], [[{ gold: true }, success], [{}, 'refused']])
			const pair = [VIP, IS_VIP, MEMO, GOLD, memoed, decide('send', 'sendParcel', ['ready', 'vip'], [[{ vip: true }, 'sent'], [{}, 'refused']])]
			const withMemo = operation('sendParcel', [outcome('sent', 'success', { events: [event('send', 'refused')] }), outcome('refused', 'failure')], { params: ['memo'] })
			for (const op of [SEND, withMemo]) {
				expect(await codes(op, noted, { note: null, vip: false, gold: false }, [...pair, golden('sendParcel', 'sent')])).toEqual(unanswered)
				expect(await codes(op, noted, { note: '3', vip: false, gold: false }, [...pair, golden('sendParcel', 'sent')])).toEqual(mismatch)
			}
			// 沒有規則看的欄沒有給時，那張表也可能沒有答案，不能說它一定觸發：只有它，或另一個操作求不出時都一樣。
			expect(await codes(SEND, noted, { gold: true }, [MEMO, GOLD, memoed, golden('sendParcel', 'sent')])).toEqual(unanswered)
			expect(await codes(SEND, noted, { gold: true, memo: '0' }, [MEMO, GOLD, memoed, golden('sendParcel', 'sent')])).toEqual([])
			const resend = [...pair, rule('ok', { anchors: [{ operationId: 'sendParcel', kind: 'condition', outcome: 'refused', predicate: 'isVip' }] }), operation('resendParcel', [outcome('resent', 'success', { events: [event('send', 'refused')] }), outcome('refused', 'failure')]), golden('resendParcel', 'resent')]
			expect(await codes(SEND, noted, { note: null, vip: true, gold: true }, resend)).toEqual(unanswered)
			expect(await codes(SEND, noted, { note: null, vip: true, gold: true, memo: '0' }, resend)).toEqual([])
			// 狀態決定了讀參數的那一段，剩下的條件不讀參數；參數不給時前面那一段求不出，整條就求不出（D565 (3)），那一欄也有值時不能拿那一列的值說求得出。
			const early = [VIP, noun('memo', { type: 'integer', min: '0', max: '9', optional: true }), define('m', { early: all(any({ op: 'gte', args: [{ noun: 'memo' }, int('1')] }, seal('intact')), is({ noun: 'vip' }, true)) })]
			const needsEarly = [...early, rule('ok', { anchors: [{ operationId: 'sendParcel', kind: 'condition', outcome: 'refused', predicate: 'early' }] })]
			expect(await codes(withMemo, noted, { memo: '3', vip: false }, needsEarly)).toEqual(unanswered)
			expect(await codes(withMemo, noted, { memo: '3', vip: true }, needsEarly)).toEqual([])
			expect(await codes(SEND, noted, { memo: '3', vip: false }, needsEarly)).toEqual(mismatch)
			expect(await codes(SEND, noted, { memo: null, vip: false }, needsEarly)).toEqual(unanswered)
			// 決定結果的表讀它時，有的呼叫會讓整張表沒有答案；不會有答案的呼叫不影響有答案的那些。
			const decidesEarly = [...early, decide('send', 'sendParcel', ['early'], [[{ early: true }, 'sent'], [{}, 'refused']])]
			expect(await codes(withMemo, noted, { memo: '3', vip: false }, decidesEarly)).toEqual(unanswered)
			expect(await codes(withMemo, noted, { memo: '3', vip: true }, decidesEarly)).toEqual([])
			expect(await codes(SEND, noted, { memo: '3', vip: false }, decidesEarly)).toEqual(mismatch)
			// 可能求不出的那一段不讀參數時，用這一列的值就知道：讀參數的那一段不影響求不求得出。
			const withVip = operation('sendParcel', [outcome('sent', 'success', { events: [event('send', 'refused')] }), outcome('refused', 'failure')], { params: ['vip'] })
			const apart = [VIP, MEMO, GOLD, define('m', { apart: all(any({ op: 'gte', args: [{ noun: 'memo' }, int('1')] }, seal('intact')), any(seal('intact'), is({ noun: 'vip' }, true)), is({ noun: 'gold' }, true)) }), rule('ok', { anchors: [{ operationId: 'sendParcel', kind: 'condition', outcome: 'refused', predicate: 'apart' }] })]
			expect(await codes(withVip, noted, { memo: '3', vip: true, gold: false }, apart)).toEqual(mismatch)
			expect(await codes(withVip, noted, { memo: null, vip: true, gold: false }, apart)).toEqual(unanswered)
			// 另一條條件確定不成立時照舊不會寄出。
			const alsoFew = [...needsEarly, rule('also', { anchors: [{ operationId: 'sendParcel', kind: 'condition', outcome: 'refused', predicate: 'also' }], expression: { predicates: { also: { predicate: { op: 'gte', args: [{ noun: 'approvals' }, int('5')] } } } } })]
			expect(await codes(withMemo, noted, { memo: '3', vip: false, approvals: '3' }, alsoFew)).toEqual(mismatch)
			// 有沒有答案都一樣的表不影響這一列。
			expect(await codes(SEND, noted, { note: null, approvals: '6' }, [table('send', ['ready'], [[{ ready: true }, true], [{}, true]]), second(['approvals'], [[approvals({ gte: '5' }), true], [{}, false]])])).toEqual([])
			// 一張表已經給了排在前面的成功時，另一張只給成功的表有沒有答案都一樣。
			const eitherWhen = (when: Record<string, unknown>) => [VIP, decide('first', 'sendParcel', ['ready', 'vip'], [[when, 'sent'], [{}, 'held']]), decide('second', 'sendParcel', ['approvals'], [[{ approvals: { gte: '5' } }, 'sent'], [{}, 'held']])]
			const sentFirst = operation('sendParcel', [outcome('sent', 'success', { events: [event('send', 'refused')] }), outcome('held', 'success'), outcome('refused', 'failure')])
			for (const either of [eitherWhen({ vip: true }), eitherWhen({ ready: true })]) {
				for (const row of [{ note: null, vip: false }, { vip: false }]) {
					expect(await codes(sentFirst, noted, { ...row, approvals: '6' }, either)).toEqual([])
					expect(await codes(sentFirst, noted, { ...row, approvals: '3' }, either)).toEqual(unanswered)
				}
			}
			// 參數每次呼叫各自取值，有的值讓表求不出答案；先問過有沒有給的照舊是矛盾。
			for (const through of [(value: unknown) => value, seen]) {
				expect(await codes(withNote, through(noted), { approvals: '3' })).toEqual([['example.not_evaluable', true]])
				expect(await codes(withNote, through(asked), { approvals: '3' })).toEqual(mismatch)
				expect(await codes(withNote, through(noted), { approvals: '6' })).toEqual([])
			}
		}, 240_000)
	})
})

describe('a deciding table and a Predicate that say the same (D489 (2))', () => {
	const path = (alias: string, events: readonly string[], inputs: readonly unknown[], values: Readonly<Record<string, unknown>>): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: `tmp:${alias}`, data: { title: alias, given: ['開始'], when: ['做 {{ref:sendParcel}}'], then: ['結束'], demonstrates: ['tmp:base'], ...(events.length > 0 ? { eventPath: { lifecycleId: 'tmp:parcel', events } } : {}), examples: { inputs, expects: [{ outcome: true }], rows: [{ title: 'r', source: 'requirement', values, expect: { outcome: 'sent' } }] } } } as SemanticOperation)
	/** guard 抽象的結果，和每個 Scenario 的列的診斷、算出的結果。 */
	const facts = async (extra: readonly SemanticOperation[], scenarios: readonly string[], lifecycle: unknown) => {
		const { engine, ids } = await workspace(extra, lifecycle)
		const index = await indexOf(engine)
		const guard = await guardAbstraction(ids['tmp:parcel']!, await stored(engine, 'lifecycle', ids['tmp:parcel']!), { world: indexWorld(index), lifecycles: indexLifecycleResolver(index), limits: { combinations: 1_048_576, work: 50_000_000 } })
		const list = await validate(engine)
		return {
			guard: [guard.applied, guard.findings.filter(item => item.code.includes('guard')).map(item => [item.code, item.message.match(/The state (\S+)/u)?.[1]])],
			rows: await Promise.all(scenarios.map(async alias => [list.filter(item => item.file === `semantic/scenarios/${ids[`tmp:${alias}`]}.json` && item.code.startsWith('example.')).map(item => item.code), (await readSemanticNodeById(engine, ids[`tmp:${alias}`]!)).view!.examples!.rows!.map(row => row.expects.map(item => item.status))])),
		}
	}

	it('give the same guard and the same rows', async () => {
		const columns = [member('seal'), member('trip')]
		const scenarios = [path('plain', [], [...columns, 'approvals'], { seal: 'intact', trip: 'waiting', approvals: '3' }), path('few', [], [...columns, 'approvals'], { seal: 'broken', trip: 'waiting', approvals: '1' }), path('damaged', ['damage'], ['approvals'], { approvals: '3' }), path('through', ['send', 'damage', 'inspect'], ['approvals'], { approvals: '3' }), path('early', ['send', 'inspect'], ['approvals'], { approvals: '3' })]
		const names = ['plain', 'few', 'damaged', 'through', 'early']
		const common = [APPROVALS, SEND, INSPECT, define('d', { intact: seal('intact') }), noun('intactFlag', { type: 'boolean' }, { definedBy: { predicate: 'intact' } })]
		for (const [sendAt, inspectAt, lifecycle] of [['intact', 'broken', parcel({ drop: false })], ['broken', 'intact', parcel({ repair: false, drop: false })]] as const) {
			const written = await facts([...common, condition('ok', 'sendParcel', 'refused', all(seal(sendAt), enough)), condition('bad', 'inspectParcel', 'skipped', seal(inspectAt)), ...scenarios], names, lifecycle)
			// 直接讀狀態的欄，和沿 Predicate、算出的名詞讀到的欄。
			for (const [column, key] of [[member('seal'), 'seal'], ['intact', 'intact'], ['intactFlag', 'intactFlag']] as const) {
				const at = (state: string) => key === 'seal' ? state : state === 'intact'
				const tables = await facts([...common, decide('ok', 'sendParcel', [column, 'approvals'], [[{ [key]: at(sendAt), approvals: { gte: '2' } }, 'sent'], [{}, 'refused']]), decide('bad', 'inspectParcel', [column], [[{ [key]: at(inspectAt) }, 'inspected'], [{}, 'skipped']]), ...scenarios], names, lifecycle)
				expect([key, tables]).toEqual([key, written])
			}
			expect(written.rows).toEqual(sendAt === 'intact'
				? [[[], [['consistent']]], [['example.mismatch'], [['mismatch']]], [['example.mismatch'], [['mismatch']]], [['example.mismatch'], [['mismatch']]], [['example.mismatch'], [['consistent']]]]
				: [[['example.mismatch'], [['mismatch']]], [['example.mismatch'], [['mismatch']]], [[], [['consistent']]], [['example.mismatch', 'example.mismatch'], [['consistent']]], [['example.mismatch', 'example.mismatch'], [['mismatch']]]])
			expect(written.guard).toEqual(sendAt === 'intact' ? [true, []] : [true, [['lifecycle.state_unreachable_under_guards', 'trip=inspected']]])
		}
	})
})

describe('the params of the operation in a deciding table (D463 (1))', () => {
	it('are left open like in a Predicate, and the state still decides', async () => {
		const params = (op: SemanticOperation) => ({ ...op, data: { ...(op as { data: object }).data, params: ['urgent'] } }) as SemanticOperation
		const through = (alias: string, events: readonly string[]): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: `tmp:${alias}`, data: { title: alias, given: ['開始'], when: ['看看'], then: ['結束'], demonstrates: ['tmp:base'], eventPath: { lifecycleId: 'tmp:parcel', events }, examples: { inputs: ['approvals'], expects: [], rows: [{ title: 'r', source: 'requirement', values: { approvals: '3' }, expect: {} }] } } } as SemanticOperation)
		for (const [column, key, at] of [[member('seal'), 'seal', (state: string) => state], ['intact', 'intact', (state: string) => state === 'intact']] as const) {
			const { engine, ids } = await workspace([APPROVALS, noun('urgent', { type: 'boolean' }), define('d', { intact: seal('intact') }), params(SEND), params(INSPECT),
				decide('ok', 'sendParcel', [column, 'urgent'], [[{ [key]: at('broken'), urgent: true }, 'sent'], [{}, 'refused']]), decide('bad', 'inspectParcel', [column, 'urgent'], [[{ [key]: at('intact'), urgent: true }, 'inspected'], [{}, 'skipped']]),
				through('open', ['damage', 'send']), through('decided', ['send'])], parcel({ repair: false, drop: false }))
			const index = await indexOf(engine)
			const guard = await guardAbstraction(ids['tmp:parcel']!, await stored(engine, 'lifecycle', ids['tmp:parcel']!), { world: indexWorld(index), lifecycles: indexLifecycleResolver(index) })
			expect([key, guard.applied, guard.findings.filter(item => item.code.includes('guard')).map(item => item.message.match(/The state (\S+)/u)?.[1])]).toEqual([key, true, ['trip=inspected']])
			const list = await validate(engine)
			expect(['open', 'decided'].map(alias => list.filter(item => item.file === `semantic/scenarios/${ids[`tmp:${alias}`]}.json` && item.code.startsWith('example.')).map(item => item.code))).toEqual([[], ['example.mismatch']])
		}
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
