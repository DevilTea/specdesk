import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { handoffDefinitions } from '../src/platform/handoff/structured'
import type { HandoffExpansion } from '../src/platform/handoff/expansion'
import { CHECK_LIMITS_DEFAULT, setCheckLimits } from '../src/platform/semantic/check-limits'
import { computeCoverage, CROSS_LIFECYCLE_ASSUMPTION, DECISION_TABLE_ASSUMPTIONS, REACHABLE_LIFECYCLE_ASSUMPTION } from '../src/platform/semantic/coverage'
import { crossModelCheck } from '../src/platform/semantic/cross-model-check'
import { checkDecisionTable, type DecisionTableCheck } from '../src/platform/semantic/decision-table-check'
import type { StoredDecisionTable } from '../src/platform/semantic/decision-table'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { expressionWorkspace, indexOf, revisionOf, stored, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

/**
 * 跨模型的 guard 檢查（P1-33；11 §7.4、§8〔共識：D263、D282〕，種類照 D276）。驗收條件（phase-1 的 P1-33）：在可達快照上永遠不成立、
 * 永遠成立的 guard 各出現診斷；只在不可達的組合上有缺口的表不回報缺口；超過檢查預算時回報「檢查沒有完成」。
 *
 * 例子是一扇門：關著（`closed`）可以開（`open`，條件事件）或鎖（`lock`），開著可以關，鎖著可以解鎖。`broken` 有宣告，但是沒有任何轉換走得到。
 */

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	setCheckLimits(undefined)
})

type Engine = Awaited<ReturnType<typeof expressionWorkspace>>['engine']

const DOOR_STATES = {
	closed: { on: { open: 'opened', lock: 'locked' } },
	opened: { on: { close: 'closed' } },
	locked: { on: { unlock: 'closed' } },
	broken: {},
}
const door = (states: JsonObject = DOOR_STATES) => keyViewOf({ subject: { title: '門', summary: '開、關、鎖。' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states }, events: { open: { condition: true } } } as never)

/** 兩個開關，只能一起切換：可達的組合只有（off, off）和（on, on）。 */
const PAIR = keyViewOf({
	subject: { title: '一對開關', summary: '兩個開關一起切換。' },
	model: { kind: 'composition', id: 'pair', defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } }, members: { left: 'toggle', right: 'toggle' }, events: { flipBoth: [{ member: 'left', event: 'flip' }, { member: 'right', event: 'flip' }] } },
} as never)

/** 超過 `define()` 預算的合成（和 coverage.test.ts、event-paths.test.ts 的 ring 相同）。 */
function ring(size: number) {
	const members: Record<string, string> = {}
	const events: Record<string, unknown> = {}
	for (let index = 0; index < size; index++) members[`m${index}`] = 'toggle'
	for (let index = 0; index < size; index++) events[`e${index}`] = [{ member: `m${index}`, event: 'flip' }, { member: `m${(index + 1) % size}`, event: 'flip' }]
	return keyViewOf({ subject: { title: '環', summary: '切換。' }, model: { kind: 'composition', id: 'ring', defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } }, members, events } } as never)
}

const yesNo = { key: 'allowed', type: { type: 'boolean' } }
const rows = (map: Readonly<Record<string, boolean>>, column = 'door') => Object.entries(map).map(([state, allowed]) => ({ key: state, when: { [column]: state }, then: { allowed } }))

/** 寫進 Lifecycle 和一條帶決策表的 Rule（`anchorEvent` 有給時帶那個事件的 condition 錨點）。回傳 Rule 和 Lifecycle 的 ID。 */
async function workspace(engine: Engine, table: JsonObject, options: Readonly<{ lifecycles?: Readonly<Record<string, JsonObject>>; anchor?: Readonly<{ lifecycle: string; event: string }>; nouns?: readonly string[] }> = {}): Promise<Readonly<{ rule: string; lifecycles: Readonly<Record<string, string>> }>> {
	const lifecycles = options.lifecycles ?? { 'tmp:door': door() as unknown as JsonObject }
	const result = await write(engine, [
		...(options.nouns ?? []).map(key => ({ op: 'create' as const, kind: 'noun' as const, data: { key, title: key, definition: `${key} 的定義。`, type: { type: 'boolean' } } })),
		...Object.entries(lifecycles).map(([alias, data]) => ({ op: 'create' as const, kind: 'lifecycle' as const, alias, data })),
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: '門的規則。' } },
		{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '門的狀態決定能不能通過。', ...(options.anchor ? { anchors: [{ lifecycleId: options.anchor.lifecycle, event: options.anchor.event, kind: 'condition' }] } : {}), decisionTable: table } },
	])
	return { rule: result.aliases['tmp:r']!, lifecycles: Object.fromEntries(Object.keys(lifecycles).map(alias => [alias, result.aliases[alias]!])) }
}

async function check(engine: Engine, rule: string): Promise<DecisionTableCheck> {
	const index = await indexOf(engine)
	const data = await stored(engine, 'rule', rule)
	return checkDecisionTable(data.decisionTable as unknown as StoredDecisionTable, { world: indexWorld(index), lifecycles: indexLifecycleResolver(index), rule }, '/decisionTable')
}

const brief = (found: DecisionTableCheck) => found.findings.filter(item => item.level === 'advisory').map(item => [item.code, item.kind])
const doorTable = (map: Readonly<Record<string, boolean>>, extra: JsonObject = {}): JsonObject => ({ key: 'pass', inputs: [{ lifecycleId: 'tmp:door' }], outputs: [yesNo], hitPolicy: 'unique', rules: rows(map), ...extra })
const openGuard = { guards: [{ event: 'open', output: 'allowed', values: [true] }] }
const onOpen = { anchor: { lifecycle: 'tmp:door', event: 'open' } }

describe('cross-model guard check (P1-33, D263)', () => {
	it('does not report a gap that only covers a state the Lifecycle never reaches, and keeps the declared result beside it', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { rule, lifecycles } = await workspace(engine, doorTable({ closed: false, opened: true, locked: false }))
		const found = await check(engine, rule)
		expect(brief(found)).toEqual([])
		expect(found.analysis).toMatchObject({ gap: { exists: false }, gaps: [], reachable: { status: 'complete', lifecycles: [lifecycles['tmp:door']], declared: { gap: { exists: true } } } })
		expect(found.analysis!.reachable!.declared!.gaps).toHaveLength(1)
		expect(found.analysis!.reachable!.unreachable).toHaveLength(1)
		// validate 和覆蓋用同一份結果：沒有缺口的診斷，決策表算驗證依據，主張寫明不算到不了的組合。
		expect((await validate(engine)).filter(item => item.node === rule && item.code.startsWith('decision_table.'))).toEqual([])
		const row = (await computeCoverage(await indexOf(engine))).rows.find(item => item.nodeId === rule)!
		const evidence = row.evidence.find(item => item.kind === 'decision_table')!
		expect(evidence.claim).toContain('never reached, which do not count (D263)')
		expect(evidence.assumptions).toEqual([...DECISION_TABLE_ASSUMPTIONS, REACHABLE_LIFECYCLE_ASSUMPTION])
	})

	it('still reports a gap on a state the Lifecycle reaches', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { rule } = await workspace(engine, doorTable({ closed: false, opened: true }))
		const found = await check(engine, rule)
		expect(brief(found)).toEqual([['decision_table.gap', 'unfinished']])
		expect(found.findings.find(item => item.code === 'decision_table.gap')!.message).toContain('door=locked')
		expect(found.analysis!.reachable!.declared!.gaps).toHaveLength(1)
	})

	it('reports the gap again once a transition makes the state reachable', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const reachable = door({ ...DOOR_STATES, opened: { on: { close: 'closed', smash: 'broken' } } })
		const { rule } = await workspace(engine, doorTable({ closed: false, opened: true, locked: false }), { lifecycles: { 'tmp:door': reachable as unknown as JsonObject } })
		expect(brief(await check(engine, rule))).toEqual([['decision_table.gap', 'unfinished']])
	})

	it('flags a guard that never holds on the reachable snapshots where its conditional event can occur', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		// 表本身有產生（opened）也有不產生的輸入，所以表本身的 guard 診斷（D388）沒有；`open` 只在 closed 可以發生，那裡永遠不產生。
		const { rule, lifecycles } = await workspace(engine, doorTable({ closed: false, opened: true, locked: false, broken: false }, openGuard), onOpen)
		const found = await check(engine, rule)
		expect(brief(found)).toEqual([['decision_table.guard_never_occurs_reachable', 'knownContradiction']])
		const finding = found.findings.find(item => item.code === 'decision_table.guard_never_occurs_reachable')!
		expect(finding.path).toBe('/decisionTable/guards/0')
		expect(finding.message).toContain(`On the reachable snapshots of the Lifecycle ${lifecycles['tmp:door']} where the conditional event`)
		expect(finding.message).toContain('door=opened')
		expect(found.analysis!.reachable!.guards).toMatchObject([{ index: 0, lifecycle: lifecycles['tmp:door'], settled: true, occurs: [] }])
		// 表本身的結果（guard 抽象用的）照宣告的狀態算，沒有變。
		expect(found.analysis!.guards![0]!.occurs).toHaveLength(1)
		expect((await validate(engine)).filter(item => item.node === rule && item.code.startsWith('decision_table.')).map(item => [item.code, item.level, item.kind])).toEqual([['decision_table.guard_never_occurs_reachable', 'advisory', 'knownContradiction']])
	})

	it('flags a guard that always holds on the reachable snapshots where its conditional event can occur', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { rule } = await workspace(engine, doorTable({ closed: true, opened: false, locked: false, broken: false }, openGuard), onOpen)
		const found = await check(engine, rule)
		expect(brief(found)).toEqual([['decision_table.guard_always_occurs_reachable', 'knownContradiction']])
		expect(found.findings[0]!.message).toContain('door in {opened, locked, broken}')
	})

	it('reports nothing for a guard that both holds and fails where its event can occur', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const table: JsonObject = { key: 'pass', inputs: [{ lifecycleId: 'tmp:door' }, 'hasKey'], outputs: [yesNo], hitPolicy: 'first', rules: [{ key: 'key', when: { door: 'closed', hasKey: true }, then: { allowed: true } }, { key: 'rest', then: { allowed: false } }], ...openGuard }
		const { rule } = await workspace(engine, table, { ...onOpen, nouns: ['hasKey'] })
		const found = await check(engine, rule)
		expect(brief(found)).toEqual([])
		expect(found.analysis!.reachable!.guards).toMatchObject([{ index: 0, settled: true }])
		expect(found.analysis!.reachable!.guards![0]!.occurs.length).toBeGreaterThan(0)
		expect(found.analysis!.reachable!.guards![0]!.absent.length).toBeGreaterThan(0)
	})

	it('counts the guard diagnostic as unfinished while the snapshots where the event can occur still have a gap (D388\'s reading)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		// closed × hasKey=false 沒有規則：那裡兩邊都不算，補完之後結果會變。
		const table: JsonObject = { key: 'pass', inputs: [{ lifecycleId: 'tmp:door' }, 'hasKey'], outputs: [yesNo], hitPolicy: 'unique', rules: [{ key: 'closedKey', when: { door: 'closed', hasKey: true }, then: { allowed: false } }, { key: 'opened', when: { door: 'opened' }, then: { allowed: true } }, { key: 'locked', when: { door: 'locked' }, then: { allowed: false } }], ...openGuard }
		const { rule } = await workspace(engine, table, { ...onOpen, nouns: ['hasKey'] })
		expect(brief(await check(engine, rule))).toEqual([['decision_table.gap', 'unfinished'], ['decision_table.guard_never_occurs_reachable', 'unfinished']])
	})

	it('does not repeat a guard the table itself never produces (D388)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { rule } = await workspace(engine, doorTable({ closed: false, opened: false, locked: false, broken: false }, openGuard), onOpen)
		expect(brief(await check(engine, rule))).toEqual([['decision_table.guard_never_occurs', 'knownContradiction']])
	})

	it('relates the members of one Lifecycle through its reachable snapshots', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const table: JsonObject = { key: 'both', inputs: [{ lifecycleId: 'tmp:pair', member: ['left'] }, { lifecycleId: 'tmp:pair', member: ['right'] }], outputs: [yesNo], hitPolicy: 'unique', rules: [{ key: 'off', when: { left: 'off', right: 'off' }, then: { allowed: false } }, { key: 'on', when: { left: 'on', right: 'on' }, then: { allowed: true } }] }
		const { rule } = await workspace(engine, table, { lifecycles: { 'tmp:pair': PAIR as unknown as JsonObject } })
		const found = await check(engine, rule)
		expect(brief(found)).toEqual([])
		expect(found.analysis!.reachable!.declared!.gaps!.length).toBeGreaterThan(0)
		// 到不了的組合是（off, on）和（on, off）。
		expect(found.analysis!.reachable!.unreachable).toHaveLength(2)
	})

	it('multiplies the reachable states of two different Lifecycles without relating them, and says so in the handoff (D282)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		// 兩扇各自的門：broken 都到不了，不算缺口；（opened, opened）兩邊各自可達，就算實際上不會同時發生也照樣算缺口。
		const combos = ['closed', 'opened', 'locked'].flatMap(front => ['closed', 'opened', 'locked'].filter(back => !(front === 'opened' && back === 'opened')).map(back => ({ key: `${front}${back}`, when: { front, back }, then: { allowed: false } })))
		const table: JsonObject = { key: 'two', inputs: [{ lifecycleId: 'tmp:front' }, { lifecycleId: 'tmp:back' }], outputs: [yesNo], hitPolicy: 'unique', rules: combos }
		const named = (id: string) => keyViewOf({ subject: { title: id, summary: '一扇門。' }, model: { kind: 'fsm', id, initial: 'closed', states: DOOR_STATES } } as never) as unknown as JsonObject
		const { rule, lifecycles } = await workspace(engine, table, { lifecycles: { 'tmp:front': named('front'), 'tmp:back': named('back') } })
		const found = await check(engine, rule)
		expect(brief(found)).toEqual([['decision_table.gap', 'unfinished']])
		expect(found.findings[0]!.message).toContain('front=opened, back=opened')
		expect(found.analysis!.gaps).toHaveLength(1)
		expect(found.analysis!.reachable!.lifecycles).toEqual([lifecycles['tmp:front'], lifecycles['tmp:back']])
		const index = await indexOf(engine)
		const tableId = (await stored(engine, 'rule', rule)).decisionTable as unknown as { id: string }
		const expansion = { definitions: [{ id: tableId.id, kind: 'decisionTable', holder: rule, from: [rule] }] } as unknown as HandoffExpansion
		expect(handoffDefinitions(index, expansion, id => id)[0]!.assumptions).toEqual([...DECISION_TABLE_ASSUMPTIONS, REACHABLE_LIFECYCLE_ASSUMPTION, CROSS_LIFECYCLE_ASSUMPTION])
	})

	it('evaluates a guard whose Lifecycle the table does not read on the reachable combinations of the Lifecycles it reads', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		// 條件事件在 front，表只讀 back：back 到不了 broken，那是唯一產生事件的輸入。
		const named = (id: string, events?: JsonObject) => keyViewOf({ subject: { title: id, summary: '一扇門。' }, model: { kind: 'fsm', id, initial: 'closed', states: DOOR_STATES }, ...(events ? { events } : {}) } as never) as unknown as JsonObject
		const table: JsonObject = { key: 'other', inputs: [{ lifecycleId: 'tmp:back' }], outputs: [yesNo], hitPolicy: 'unique', rules: rows({ closed: false, opened: false, locked: false, broken: true }, 'back'), ...openGuard }
		const { rule } = await workspace(engine, table, { lifecycles: { 'tmp:front': named('front', { open: { condition: true } }), 'tmp:back': named('back') }, anchor: { lifecycle: 'tmp:front', event: 'open' } })
		const found = await check(engine, rule)
		expect(brief(found)).toEqual([['decision_table.guard_never_occurs_reachable', 'knownContradiction']])
		expect(found.findings[0]!.message).toContain('On the reachable state combinations of the Lifecycles this table reads')
	})

	it('reports the check incomplete when the Lifecycle is over the check budget, and keeps the result over the declared states (11 §7.2)', async () => {
		// 和 coverage.test.ts 相同：這個環是照 1,000,000 工作量上限做的「超過上限」的模型。
		setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: 1_000_000 })
		const { engine } = await expressionWorkspace(cleanup)
		const table: JsonObject = { key: 'ring', inputs: [{ lifecycleId: 'tmp:ring', member: ['m0'] }], outputs: [yesNo], hitPolicy: 'unique', rules: [{ key: 'on', when: { m0: 'on' }, then: { allowed: true } }] }
		const { rule } = await workspace(engine, table, { lifecycles: { 'tmp:ring': ring(12) as unknown as JsonObject } })
		const found = await check(engine, rule)
		expect(brief(found)).toEqual([['decision_table.gap', 'unfinished'], ['decision_table.reachable_check_incomplete', 'checkIncomplete']])
		expect(found.analysis!.reachable).toMatchObject({ status: 'incomplete' })
		expect(found.analysis!.reachable!.declared).toBeUndefined()
	})

	it('does not list the reachable snapshots, or report the check incomplete, when the table has no gap over the declared states and no guard', async () => {
		setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: 1_000_000 })
		const { engine } = await expressionWorkspace(cleanup)
		const table: JsonObject = { key: 'ring', inputs: [{ lifecycleId: 'tmp:ring', member: ['m0'] }], outputs: [yesNo], hitPolicy: 'unique', rules: [{ key: 'on', when: { m0: 'on' }, then: { allowed: true } }, { key: 'off', when: { m0: 'off' }, then: { allowed: false } }] }
		const { rule } = await workspace(engine, table, { lifecycles: { 'tmp:ring': ring(12) as unknown as JsonObject } })
		const found = await check(engine, rule)
		expect(brief(found)).toEqual([])
		expect(found.analysis!.reachable).toMatchObject({ status: 'complete', declared: { gap: { exists: false } } })
		expect(found.analysis!.reachable!.unreachable).toBeUndefined()
	})

	it('reports the check incomplete when the analysis with the excluded combinations does not finish', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { rule } = await workspace(engine, doorTable({ closed: false, opened: true, locked: false }))
		const found = await check(engine, rule)
		const compiled = found.compiled!
		const declared = { ...found.analysis!, gap: found.analysis!.reachable!.declared!.gap, gaps: found.analysis!.reachable!.declared!.gaps! }
		const models = new Map(compiled.columns.flatMap(column => column.model ? [[column.target, column.model] as const] : []))
		const result = crossModelCheck({ table: compiled.table, columns: compiled.columns, models, guardLifecycles: () => [], analysis: declared, analyze: () => undefined })
		expect(result).toMatchObject({ view: { status: 'incomplete', reason: expect.stringContaining('refused the unreachable combinations') } })
		expect(result!.restricted).toBeUndefined()
	})

	describe('a deleted Lifecycle (D579 (2)): the gaps count every declared state', () => {
		const remove = async (engine: Engine, id: string) => write(engine, [{ op: 'delete', id }], { [id]: await revisionOf(engine, 'lifecycle', id) })
		const gapsOf = async (engine: Engine, rule: string) => (await validate(engine)).filter(item => item.node === rule && item.code === 'decision_table.gap')

		it('reports the gap on a state the deleted Lifecycle never reached, in the check, validate and coverage', async () => {
			const { engine } = await expressionWorkspace(cleanup)
			const { rule, lifecycles } = await workspace(engine, doorTable({ closed: false, opened: true, locked: false }))
			const id = lifecycles['tmp:door']!
			expect(await gapsOf(engine, rule)).toEqual([])
			await remove(engine, id)
			const found = await check(engine, rule)
			expect(brief(found)).toEqual([['decision_table.gap', 'unfinished']])
			expect(found.findings.find(item => item.code === 'decision_table.gap')!.message).toContain('door=broken')
			// 沒有路徑走得到的狀態為什麼也算，訊息要說得出來。
			expect(found.findings.find(item => item.code === 'decision_table.gap')!.message).toContain(`The Lifecycle ${id} is deleted`)
			expect(found.analysis!.gap.exists).toBe(true)
			expect(found.analysis!.gaps).toHaveLength(1)
			expect(await gapsOf(engine, rule)).toMatchObject([{ level: 'advisory', kind: 'unfinished' }])
			const row = (await computeCoverage(await indexOf(engine))).rows.find(item => item.nodeId === rule)!
			expect(row.evidence.filter(item => item.kind === 'decision_table')).toEqual([])
		})

		it('counts the combinations of members that a deleted Lifecycle never reaches together', async () => {
			const { engine } = await expressionWorkspace(cleanup)
			const table: JsonObject = { key: 'both', inputs: [{ lifecycleId: 'tmp:pair', member: ['left'] }, { lifecycleId: 'tmp:pair', member: ['right'] }], outputs: [yesNo], hitPolicy: 'unique', rules: [{ key: 'off', when: { left: 'off', right: 'off' }, then: { allowed: false } }, { key: 'on', when: { left: 'on', right: 'on' }, then: { allowed: true } }] }
			const { rule, lifecycles } = await workspace(engine, table, { lifecycles: { 'tmp:pair': PAIR as unknown as JsonObject } })
			await remove(engine, lifecycles['tmp:pair']!)
			expect((await check(engine, rule)).analysis!.gaps).toHaveLength(2)
		})

		it('still limits the other Lifecycle of the table to the states it reaches', async () => {
			const { engine } = await expressionWorkspace(cleanup)
			const named = (id: string) => keyViewOf({ subject: { title: id, summary: '一扇門。' }, model: { kind: 'fsm', id, initial: 'closed', states: DOOR_STATES } } as never) as unknown as JsonObject
			const combos = ['closed', 'opened', 'locked'].flatMap(front => ['closed', 'opened', 'locked'].map(back => ({ key: `${front}${back}`, when: { front, back }, then: { allowed: false } })))
			const { rule, lifecycles } = await workspace(engine, { key: 'two', inputs: [{ lifecycleId: 'tmp:front' }, { lifecycleId: 'tmp:back' }], outputs: [yesNo], hitPolicy: 'unique', rules: combos }, { lifecycles: { 'tmp:front': named('front'), 'tmp:back': named('back') } })
			expect(brief(await check(engine, rule))).toEqual([])
			await remove(engine, lifecycles['tmp:back']!)
			const messages = (await check(engine, rule)).findings.filter(item => item.code === 'decision_table.gap').map(item => item.message)
			expect(messages.length).toBeGreaterThan(0)
			// back 的 broken 算缺口；front 沒有刪除，它的 broken 走不到，照舊不算。
			expect(messages.every(message => message.includes('back=broken') && !/front(=broken| in \{[^}]*broken)/.test(message))).toBe(true)
		})

		it('changes only the gaps: a guard is still checked on the reachable snapshots where its event can occur', async () => {
			const { engine } = await expressionWorkspace(cleanup)
			const { rule, lifecycles } = await workspace(engine, doorTable({ closed: false, opened: true, locked: false }, openGuard), onOpen)
			expect(brief(await check(engine, rule))).toEqual([['decision_table.guard_never_occurs_reachable', 'knownContradiction']])
			await remove(engine, lifecycles['tmp:door']!)
			expect(brief(await check(engine, rule))).toEqual([['decision_table.gap', 'unfinished'], ['decision_table.guard_never_occurs_reachable', 'knownContradiction']])
		})

		it('checks a guard whose Lifecycle the table does not read on the reachable states of the deleted Lifecycle it reads', async () => {
			const { engine } = await expressionWorkspace(cleanup)
			const named = (id: string, events?: JsonObject) => keyViewOf({ subject: { title: id, summary: '一扇門。' }, model: { kind: 'fsm', id, initial: 'closed', states: DOOR_STATES }, ...(events ? { events } : {}) } as never) as unknown as JsonObject
			const table: JsonObject = { key: 'other', inputs: [{ lifecycleId: 'tmp:back' }], outputs: [yesNo], hitPolicy: 'unique', rules: rows({ closed: false, opened: false, locked: false, broken: true }, 'back'), ...openGuard }
			const { rule, lifecycles } = await workspace(engine, table, { lifecycles: { 'tmp:front': named('front', { open: { condition: true } }), 'tmp:back': named('back') }, anchor: { lifecycle: 'tmp:front', event: 'open' } })
			await remove(engine, lifecycles['tmp:back']!)
			expect(brief(await check(engine, rule))).toEqual([['decision_table.guard_never_occurs_reachable', 'knownContradiction']])
		})

		it('does not need the reachable snapshots of a deleted Lifecycle that is over the check budget', async () => {
			setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: 1_000_000 })
			const { engine } = await expressionWorkspace(cleanup)
			const { rule, lifecycles } = await workspace(engine, { key: 'ring', inputs: [{ lifecycleId: 'tmp:ring', member: ['m0'] }], outputs: [yesNo], hitPolicy: 'unique', rules: [{ key: 'on', when: { m0: 'on' }, then: { allowed: true } }] }, { lifecycles: { 'tmp:ring': ring(12) as unknown as JsonObject } })
			expect(brief(await check(engine, rule)).map(([code]) => code)).toContain('decision_table.reachable_check_incomplete')
			await remove(engine, lifecycles['tmp:ring']!)
			expect(brief(await check(engine, rule))).toEqual([['decision_table.gap', 'unfinished']])
		})
	})

	it('does nothing for a table without Lifecycle columns, or when the resolver gives no model', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { rule } = await workspace(engine, doorTable({ closed: false, opened: true, locked: false }))
		const index = await indexOf(engine)
		const data = await stored(engine, 'rule', rule)
		const resolver = indexLifecycleResolver(index)
		const withoutModel = await checkDecisionTable(data.decisionTable as unknown as StoredDecisionTable, { world: indexWorld(index), lifecycles: async (ref) => {
			const rest = { ...await resolver(ref) as Record<string, unknown> }
			delete rest.model
			return rest as never
		}, rule }, '/decisionTable')
		expect(withoutModel.analysis!.reachable).toBeUndefined()
		expect(brief(withoutModel)).toEqual([['decision_table.gap', 'unfinished']])
	})
})
