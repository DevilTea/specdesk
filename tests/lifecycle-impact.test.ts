import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { generateUuidV7 } from '../src/domain/uuid-v7'
import type { FileNativePersistence } from '../src/persistence'
import { clearDerivedIndexCache, type DerivedIndex } from '../src/platform/derived-index/index'
import { computeImpact } from '../src/platform/impact/impact'
import { semanticDiff } from '../src/platform/impact/semantic-diff'
import { clearDerivedPathsCache, deriveLifecyclePaths } from '../src/platform/semantic/derived-paths'
import type { LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { lifecycleBehavior, MAX_BEHAVIOR_LIFECYCLES } from '../src/platform/semantic/lifecycle-impact'
import { lifecycleKeyView } from '../src/platform/semantic/lifecycle-key-view'
import { lifecycleModelOf } from '../src/platform/semantic/lifecycle-model'
import { lifecyclePathTag } from '../src/platform/semantic/lifecycle-path-tag'
import { lifecycleElementIdOfName } from '../src/platform/semantic/lifecycle-elements'
import { clearNameCache } from '../src/platform/semantic/names'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { expressionWorkspace, indexOf, revisionOf, stored, write } from './support/expressions'
import { keyViewOf, lifecycleIds } from './support/lifecycle-elements'

// 驗收依據（P1-24，docs/plan/phase-1.md；21 §5「有模型時的行為差異」〔共識：D250〕，D147、D234、D243、D323）：
// - 只改事件的 title 時行為差異是「相同」，但錨定的 Rule 仍然受影響（D147、D243 第 3 點：不縮小範圍）。
// - 只改元素的 `key`（改名）時行為差異是「相同」，不需要先套用改名（D323：以元素 ID 對齊）；刪掉一個元素、再加一個同 `key` 的新元素算差異。
// - 刪掉一個轉換時列出見證路徑和落在上面的錨點；受影響的衍生路徑用 `analyzeTestPlanImpact` 算。
// - 新增名稱（事件、member）時用 `alignment: 'project'`（保守擴充，D234）：新增的不算差異。
// 接上 get_impact 的部分在 platform-projects-impact.test.ts。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearDerivedPathsCache()
	clearNameCache()
})

type States = Record<string, { on?: Record<string, string>; final?: true }>

/** 門：closed —open→ checking；checking —granted→ opened、—denied→ closed、—close→ closed（放棄）；opened —close→ closed。 */
const doorStates = (): States => ({ closed: { on: { open: 'checking' } }, checking: { on: { granted: 'opened', denied: 'closed', close: 'closed' } }, opened: { on: { close: 'closed' } } })
const DOOR_EVENTS = { granted: { condition: true }, denied: { condition: true }, open: { title: '刷卡' } }
const door = (states: States = doorStates(), events: Record<string, unknown> = DOOR_EVENTS, title = '門') => ({ subject: { title, summary: '刷卡開門' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states }, events })

/** 合成：`top` 是開關；`extra` 是之後加上的門閂。 */
function panel(withExtra: boolean) {
	return { subject: { title: '面板', summary: '開關' }, model: {
		kind: 'composition',
		id: 'panel',
		defs: {
			toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } },
			...(withExtra ? { gate: { kind: 'fsm', id: 'gate', initial: 'shut', states: { shut: { on: { knock: 'open' } }, open: { on: { knock: 'shut' } } } } } : {}),
		},
		members: { top: 'toggle', ...(withExtra ? { extra: 'gate' } : {}) },
		events: { switch: [{ member: 'top', event: 'flip' }], ...(withExtra ? { knock: [{ member: 'extra', event: 'knock' }] } : {}) },
	} }
}

async function docOf(engine: FileNativePersistence, id: string): Promise<LifecycleElements> {
	return await stored(engine, 'lifecycle', id) as unknown as LifecycleElements
}

/** 門和三條錨定它的 Rule：`close` 的 permission、`checking` 的 invariant、`open` 的 data。 */
async function workspace(model: ReturnType<typeof door> | ReturnType<typeof panel> = door()) {
	const { engine } = await expressionWorkspace(cleanup)
	const created = await write(engine, [
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: keyViewOf(model as never) },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門禁', summary: 'S' } },
	])
	const lifecycle = created.aliases['tmp:l']!
	return { engine, lifecycle, feature: created.aliases['tmp:f']! }
}

async function doorWorkspace() {
	const { engine, lifecycle, feature } = await workspace()
	const ids = lifecycleIds(await docOf(engine, lifecycle))
	const rules = await write(engine, [
		{ op: 'create', kind: 'rule', alias: 'tmp:close', data: { parent: feature, statement: '誰都可以關門。', anchors: [{ lifecycleId: lifecycle, kind: 'permission', event: ids.event('close') }] } as never },
		{ op: 'create', kind: 'rule', alias: 'tmp:checking', data: { parent: feature, statement: '檢查中不能進出。', anchors: [{ lifecycleId: lifecycle, kind: 'invariant', ...ids.state('checking') }] } as never },
		{ op: 'create', kind: 'rule', alias: 'tmp:open', data: { parent: feature, statement: '刷卡時記錄卡號。', anchors: [{ lifecycleId: lifecycle, kind: 'data', event: ids.event('open') }] } as never },
	])
	return { engine, lifecycle, ids, rules: { close: rules.aliases['tmp:close']!, checking: rules.aliases['tmp:checking']!, open: rules.aliases['tmp:open']! } }
}

/** 整份取代（不帶 id：照 D342 依 key 沿用既有元素的 ID）。 */
async function replace(engine: FileNativePersistence, id: string, model: ReturnType<typeof door> | ReturnType<typeof panel>): Promise<void> {
	await write(engine, [{ op: 'update', id, data: keyViewOf(model as never) }], { [id]: await revisionOf(engine, 'lifecycle', id) })
}

/** 改帶 id 的 key 檢視再整份寫回（改名、換 ID 用）。 */
async function editKeyView(engine: FileNativePersistence, id: string, edit: (view: JsonObject) => void): Promise<void> {
	const view = structuredClone(lifecycleKeyView(await docOf(engine, id))) as JsonObject
	edit(view)
	await write(engine, [{ op: 'update', id, data: view }], { [id]: await revisionOf(engine, 'lifecycle', id) })
}

async function change(engine: FileNativePersistence, edit: () => Promise<void>): Promise<Readonly<{ base: DerivedIndex; head: DerivedIndex; lifecycles: readonly string[]; affected: readonly string[] }>> {
	const base = await indexOf(engine)
	await edit()
	const head = await indexOf(engine)
	const diff = semanticDiff(base, head, PRODUCT_IMPACT_POLICY)
	const sources = diff.nodes.filter(node => node.affectsReferrers)
	const affected = computeImpact(head, sources.map(node => node.id), PRODUCT_IMPACT_POLICY, new Set(diff.nodes.map(node => node.id)), base)
	return { base, head, lifecycles: sources.filter(node => node.kind === 'lifecycle').map(node => node.id), affected: affected.map(node => node.id).sort() }
}

const keys = (list: readonly Readonly<{ key?: string }>[]) => list.map(item => item.key)
const noElements = { machines: { added: [], removed: [] }, members: { added: [], removed: [], changed: [] }, states: { added: [], removed: [], changed: [] }, events: { added: [], removed: [], changed: [] }, transitions: { added: [], removed: [], retargeted: [] }, other: [] }

describe('Lifecycle behavior difference on Impact (P1-24; 21 §5, D147, D234, D243, D323)', () => {
	it('answers "same" when only an event title changes, and the anchored Rules are still affected', async () => {
		const { engine, lifecycle, rules } = await doorWorkspace()
		const { base, head, lifecycles, affected } = await change(engine, () => replace(engine, lifecycle, door(doorStates(), { ...DOOR_EVENTS, open: { title: '感應卡片' } })))
		expect(lifecycles).toEqual([lifecycle])
		expect(lifecycleBehavior(base, head, lifecycles)).toEqual({ truncated: [], changes: [{ lifecycle, file: expect.stringContaining(lifecycle), title: '門', status: 'same', alignment: 'exact', digestChanged: false, elements: noElements }] })
		// 不縮小範圍（D147、D243 第 3 點）：三條錨定它的 Rule 都受影響。
		expect(affected).toEqual([rules.close, rules.checking, rules.open].sort())
	})

	it('aligns by element ID: a rename (key only) is "same" without applying the rename first; a new element under the old key is a difference (D323)', async () => {
		const { engine, lifecycle, ids, rules } = await doorWorkspace()
		const rename = (view: JsonObject, fresh?: string) => {
			const machine = (view.machines as JsonObject).door as JsonObject
			const events = machine.events as Record<string, JsonObject>
			const states = machine.states as Record<string, { on: Record<string, string> }>
			if (fresh === undefined) {
				events.shut = events.close!
				delete events.close
				for (const state of Object.values(states)) {
					if (state.on.close === undefined) continue
					state.on.shut = state.on.close
					delete state.on.close
				}
			}
			else events.shut = { id: fresh }
		}
		const renamed = await change(engine, () => editKeyView(engine, lifecycle, view => rename(view)))
		expect((await docOf(engine, lifecycle)).machines[ids.machine('door')]!.events[ids.event('close')]).toEqual({ key: 'shut' })
		expect(lifecycleBehavior(renamed.base, renamed.head, renamed.lifecycles).changes).toEqual([expect.objectContaining({ status: 'same', alignment: 'exact', digestChanged: false, elements: noElements })])
		expect(Object.hasOwn(lifecycleBehavior(renamed.base, renamed.head, renamed.lifecycles).changes[0]!, 'anchors')).toBe(false)
		expect(renamed.affected).toEqual([rules.close, rules.checking, rules.open].sort())

		// 同一個 key、換一個新的 ID：舊的事件拿掉、加上一個新的事件；錨點還指著舊的 ID。
		const fresh = generateUuidV7()
		const swapped = await change(engine, () => editKeyView(engine, lifecycle, view => rename(view, fresh)))
		const [result] = lifecycleBehavior(swapped.base, swapped.head, swapped.lifecycles).changes
		// 有新增的名稱，改用 project；拿掉的事件算差異。
		expect(result).toMatchObject({ status: 'different', alignment: 'project', digestChanged: true })
		expect(result!.elements!.events).toEqual({ added: [{ id: fresh, key: 'shut' }], removed: [{ id: ids.event('close'), key: 'shut' }], changed: [] })
		expect(result!.witness).toMatchObject({ events: [{ key: 'open' }], fields: ['enabled'] })
		expect(result!.witness!.before.enabled).toContainEqual({ id: ids.event('close'), key: 'shut' })
		// 經過被拿掉的事件的舊路徑在新版本走不通（事件已經不存在），排在前面。
		expect(result!.paths!.blockedTotal).toBeGreaterThan(0)
		const gone = result!.paths!.changed.filter(item => item.events.some(event => event.id === ids.event('close')))
		expect(gone.length).toBeGreaterThan(0)
		expect(gone.every(item => item.walks === 'blocked')).toBe(true)
		expect(result!.paths!.changed.filter(item => item.reason === 'event-removed').every(item => item.differs.join() === 'accepted')).toBe(true)
		expect(result!.anchors).toEqual([expect.objectContaining({ rule: rules.close, kind: 'permission', event: { id: ids.event('close'), key: 'shut' }, on: ['element'] }), expect.objectContaining({ rule: rules.checking, shown: 'checking', on: ['element'] }), expect.objectContaining({ rule: rules.open, shown: 'open', on: ['witness'] })])
	})

	it('lists the witness path, the anchors on the change and the derived paths that no longer hold when a transition is removed', async () => {
		const { engine, lifecycle, ids, rules } = await doorWorkspace()
		const before = lifecycleModelOf(await docOf(engine, lifecycle))!
		const derived = deriveLifecyclePaths(before.compiled.config).paths
		const { base, head, lifecycles, affected } = await change(engine, async () => {
			const states = doorStates()
			delete states.checking!.on!.close
			await replace(engine, lifecycle, door(states))
		})
		const behavior = lifecycleBehavior(base, head, lifecycles)
		expect(behavior.truncated).toEqual([])
		const [result] = behavior.changes
		expect(result).toMatchObject({ lifecycle, status: 'different', alignment: 'exact', digestChanged: true })
		const ref = { machine: { id: ids.machine('door'), key: 'door' }, state: { id: ids.state('checking').state, key: 'checking' }, event: { id: ids.event('close'), key: 'close' }, target: { id: ids.state('closed').state, key: 'closed' } }
		expect(result!.elements).toEqual({ ...noElements, transitions: { added: [], removed: [ref], retargeted: [] } })
		// 見證路徑：open 之後，舊版本可以 close，新版本不行。
		expect(result!.witness).toEqual({
			events: [{ id: ids.event('open'), key: 'open' }],
			fields: ['enabled'],
			before: { states: ['checking'], enabled: expect.any(Array), final: false, deadEnd: false, observables: {} },
			after: { states: ['checking'], enabled: expect.any(Array), final: false, deadEnd: false, observables: {} },
			signals: { before: [], after: [] },
		})
		expect(keys(result!.witness!.before.enabled).sort()).toEqual(['close', 'denied', 'granted'])
		expect(keys(result!.witness!.after.enabled).sort()).toEqual(['denied', 'granted'])
		// 錨點：close 的轉換改了、checking 是那條轉換的來源（element）；open 是見證路徑的最後一個事件（witness）。
		expect(result!.anchors).toEqual([
			{ rule: rules.close, file: expect.any(String), kind: 'permission', event: { id: ids.event('close'), key: 'close' }, shown: 'close', on: ['element'] },
			{ rule: rules.checking, file: expect.any(String), kind: 'invariant', state: { id: ids.state('checking').state, key: 'checking' }, shown: 'checking', on: ['element'] },
			{ rule: rules.open, file: expect.any(String), kind: 'data', event: { id: ids.event('open'), key: 'open' }, shown: 'open', on: ['witness'] },
		])
		// 測試路徑（analyzeTestPlanImpact）：經過 checking 的舊路徑觀察到的可用事件都不一樣了；其中 open → close 在新版本走不通，排在最前面，
		// 摘要和衍生 Scenario 的 tag 相同（D338）。
		const lost = [ids.event('open'), ids.event('close')]
		const through = derived.filter(path => path.events.length >= 1)
		expect(derived.some(path => path.events.map(lifecycleElementIdOfName).join() === lost.join())).toBe(true)
		expect(result!.paths).toMatchObject({ status: 'complete', planStatus: 'complete', unchanged: derived.length - through.length, notAnalyzed: 0, changedTotal: through.length, blockedTotal: 1 })
		expect(result!.paths!.changed[0]).toEqual({ tag: lifecyclePathTag(lifecycle, lost), events: [{ id: lost[0], key: 'open' }, { id: lost[1], key: 'close' }], reason: 'step', step: 0, differs: ['enabled'], walks: 'blocked' })
		expect(result!.paths!.changed.slice(1).map(item => [item.walks, item.differs])).toEqual(through.slice(1).map(() => ['walked', ['enabled']]))
		expect(affected).toEqual([rules.close, rules.checking, rules.open].sort())
	})

	it('uses the project alignment for added names: a new event or member is a conservative extension, not a difference (D234)', async () => {
		const { engine, lifecycle } = await doorWorkspace()
		const added = await change(engine, async () => {
			const states = doorStates()
			states.opened!.on!.hold = 'opened'
			await replace(engine, lifecycle, door(states))
		})
		const [event] = lifecycleBehavior(added.base, added.head, added.lifecycles).changes
		expect(event).toMatchObject({ status: 'same', alignment: 'project', digestChanged: true })
		expect(keys(event!.elements!.events.added)).toEqual(['hold'])
		expect(event!.elements!.transitions.added).toEqual([expect.objectContaining({ state: expect.objectContaining({ key: 'opened' }), event: expect.objectContaining({ key: 'hold' }), target: expect.objectContaining({ key: 'opened' }) })])
		expect(Object.hasOwn(event!, 'paths')).toBe(false)

		const composed = await workspace(panel(false))
		const member = await change(composed.engine, () => replace(composed.engine, composed.lifecycle, panel(true)))
		const [result] = lifecycleBehavior(member.base, member.head, member.lifecycles).changes
		expect(result).toMatchObject({ status: 'same', alignment: 'project' })
		expect(keys(result!.elements!.members.added)).toEqual(['extra'])
		expect(keys(result!.elements!.machines.added)).toEqual(['gate'])
		// 反過來拿掉 member：投影之後也對不齊。
		const removed = await change(composed.engine, () => replace(composed.engine, composed.lifecycle, panel(false)))
		expect(lifecycleBehavior(removed.base, removed.head, removed.lifecycles).changes).toEqual([expect.objectContaining({ status: 'not_comparable', alignment: 'project', reason: 'snapshot-shape' })])
	})

	it('reports a flag-only change as "same" with the changed element, a new Lifecycle as unavailable, and caps the number compared', async () => {
		const { engine, lifecycle, ids } = await doorWorkspace()
		const flagged = await change(engine, () => replace(engine, lifecycle, door(doorStates(), { ...DOOR_EVENTS, close: { interrupt: true } })))
		expect(lifecycleBehavior(flagged.base, flagged.head, flagged.lifecycles).changes).toEqual([expect.objectContaining({ status: 'same', alignment: 'exact', digestChanged: true, elements: { ...noElements, events: { added: [], removed: [], changed: [{ id: ids.event('close'), key: 'close' }] } }, anchors: [expect.objectContaining({ shown: 'close', on: ['element'] })] })])

		const many = Array.from({ length: MAX_BEHAVIOR_LIFECYCLES + 1 }, (_, n) => `tmp:l${n}`)
		const created = await change(engine, async () => {
			for (const alias of many) await write(engine, [{ op: 'create', kind: 'lifecycle', alias, data: keyViewOf(door() as never) }])
		})
		expect(created.lifecycles).toHaveLength(many.length)
		expect(lifecycleBehavior(created.base, created.head, created.lifecycles).changes.map(item => [item.status, item.reason])).toEqual(many.map(() => ['unavailable', 'before: no Lifecycle']))
		const all = await change(engine, async () => {
			const states = doorStates()
			delete states.checking!.on!.close
			for (const id of created.lifecycles) await replace(engine, id, door(states))
		})
		const capped = lifecycleBehavior(all.base, all.head, all.lifecycles)
		expect(capped.changes).toHaveLength(MAX_BEHAVIOR_LIFECYCLES)
		expect(capped.truncated).toEqual([[...all.lifecycles].sort().at(-1)])
	}, 60_000)
})
