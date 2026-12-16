import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { FileNativePersistence } from '../src/persistence'
import { applySemanticBatch } from '../src/platform/semantic/batch'
import { clearEventPathReplayCache } from '../src/platform/semantic/event-path'
import { featureReading } from '../src/platform/semantic/feature-reading'
import type { LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { createSemanticNode, readSemanticNode, updateSemanticNode, type SemanticInput } from '../src/platform/semantic/nodes'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { keyViewOf } from './support/lifecycle-elements'
import { makeStorageProject } from './support/storage-project'

// 驗收依據：RFC 11 §6「節點檢視的分層和兩種模式」〔共識：D435、D436〕〔推得：D439〕。
// - Feature 閱讀畫面：motivates 它的 Story（D439 (2)）、主情境和它在狀態圖上的路徑、其他 Scenario 各一行（D435 (3)）。
// - 主情境：`mainScenario` 寫的 Scenario 可以用時用它；否則依 ID 第一個重放走完、最後的快照是 final 的；沒有時 ID 最小的（D439 (5)）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearEventPathReplayCache()
})

async function setup() {
	const project = await makeStorageProject(cleanup)
	return project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
}

/** 門：closed —open→ opened —close→ closed；opened —remove→ gone（final）。 */
const door = {
	subject: { title: '門', summary: '開、關、拆' },
	model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed', remove: 'gone' } }, gone: { type: 'final' } } },
	events: { open: { title: '開門', initiator: 'user' }, close: { title: '關門', initiator: 'user' }, remove: { title: '拆掉', initiator: 'user' } },
	states: { closed: { narrative: '門關著' }, opened: { narrative: '門開著' }, gone: { narrative: '門拆掉了' } },
}

const steps = { when: [{ text: [{ text: '動作' }] }], then: [{ text: [{ text: '結果' }] }] }

async function graph(engine: FileNativePersistence) {
	const lifecycleId = (await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: keyViewOf(door) }] })).aliases['tmp:l']!
	const doc = (await engine.collection('lifecycle').read(lifecycleId))!.data as unknown as LifecycleElements
	const events = Object.fromEntries(Object.entries(doc.machines[doc.root]!.events).map(([id, event]) => [event.key, id]))
	const path = (...names: string[]) => ({ lifecycleId, events: names.map(name => events[name]!) })
	const f = await createSemanticNode(engine, 'feature', { title: '門', summary: '門可以開關' })
	const r = await createSemanticNode(engine, 'rule', { parent: f.id, statement: [{ text: '鎖住不能開' }] })
	const other = await createSemanticNode(engine, 'feature', { title: '窗', summary: '別的' })
	const scenario = async (title: string, demonstrates: readonly string[], eventPath?: unknown) =>
		(await createSemanticNode(engine, 'scenario', { title, ...steps, demonstrates, ...(eventPath === undefined ? {} : { eventPath }) } as SemanticInput['scenario'])).id
	const open = await scenario('開門', [r.id], path('open'))
	const removed = await scenario('開門再拆掉', [f.id], path('open', 'remove'))
	const window = await scenario('開窗', [other.id])
	const story = await createSemanticNode(engine, 'story', { title: '出入', actor: '住戶', goal: '進出房間', value: '不用爬窗', motivates: [f.id] })
	await createSemanticNode(engine, 'story', { title: '通風', actor: '住戶', goal: '開窗', value: '通風', motivates: [other.id] })
	return { lifecycleId, featureId: f.id, open, removed, window, storyId: story.id }
}

async function reading(engine: FileNativePersistence, featureId: string) {
	return featureReading(engine, featureId, (await readSemanticNode(engine, 'feature', featureId))!.data)
}

describe('Feature reading view (D435, D436, D439)', () => {
	it('lists the Stories, picks the first Scenario that walks to a final state, and lists the other Scenarios', async () => {
		const engine = await setup()
		const ids = await graph(engine)
		const view = await reading(engine, ids.featureId)
		expect(view.stories).toEqual([{ id: ids.storyId, title: '出入', actor: '住戶', goal: '進出房間', value: '不用爬窗' }])
		expect(view.main).toMatchObject({ id: ids.removed, title: '開門再拆掉', chosen: 'fallback', steps: { given: [], when: ['動作'], then: ['結果'] } })
		expect(view.main!.path).toMatchObject({ lifecycleId: ids.lifecycleId, lifecycleTitle: '門', status: 'walked', final: true })
		expect(view.main!.path!.steps!.map(step => [step.event?.title, step.states.map(state => [state.key, state.narrative, state.final])])).toEqual([
			[undefined, [['closed', '門關著', false]]],
			['開門', [['opened', '門開著', false]]],
			['拆掉', [['gone', '門拆掉了', true]]],
		])
		expect(view.scenarios).toEqual([{ id: ids.open, title: '開門' }])
	})

	it('uses mainScenario when it names a usable Scenario, and the fallback when it does not', async () => {
		const engine = await setup()
		const ids = await graph(engine)
		const set = async (mainScenario: string) => {
			const current = (await readSemanticNode(engine, 'feature', ids.featureId))!
			await updateSemanticNode(engine, 'feature', { id: ids.featureId, expectedRevision: current.revision, data: { ...current.data, mainScenario } })
		}
		await set(ids.open)
		let view = await reading(engine, ids.featureId)
		expect(view.main).toMatchObject({ id: ids.open, chosen: 'field', path: { status: 'walked', final: false } })
		expect(view.scenarios.map(item => item.id)).toEqual([ids.removed])
		// 不示範這個 Feature 的 Scenario 用不了：改用後備。
		await set(ids.window)
		view = await reading(engine, ids.featureId)
		expect(view.main).toMatchObject({ id: ids.removed, chosen: 'fallback' })
	})

	it('falls back to the smallest ID when no Scenario reaches a final state, and has no main Scenario without Scenarios', async () => {
		const engine = await setup()
		const f = await createSemanticNode(engine, 'feature', { title: '空的', summary: '沒有情境' })
		expect(await reading(engine, f.id)).toEqual({ stories: [], scenarios: [] })
		const first = await createSemanticNode(engine, 'scenario', { title: '第一個', ...steps, demonstrates: [f.id] })
		const second = await createSemanticNode(engine, 'scenario', { title: '第二個', ...steps, demonstrates: [f.id] })
		const view = await reading(engine, f.id)
		expect(view.main).toEqual({ id: first.id, title: '第一個', chosen: 'fallback', steps: { given: [], when: ['動作'], then: ['結果'] } })
		expect(view.scenarios).toEqual([{ id: second.id, title: '第二個' }])
	})
})
