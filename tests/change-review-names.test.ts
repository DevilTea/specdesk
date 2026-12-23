import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { FileNativePersistence } from '../src/persistence'
import { buildDerivedIndex, clearDerivedIndexCache, type DerivedIndex } from '../src/platform/derived-index/index'
import { clearSnapshotDigestCache, engineSnapshot } from '../src/platform/derived-index/snapshot'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { applySemanticBatch } from '../src/platform/semantic/batch'
import type { LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { generateUuidV7 } from '../src/domain/uuid-v7'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { semanticDiff, type NodeChange } from '../src/platform/impact/semantic-diff'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import type { ChangeSetComparison } from '../src/server/projects/change-sets'
import { withTitles } from '../src/server/projects/impact'
import { preExistingIn } from '../src/platform/derived-index/new-contradictions'
import { claimGate } from '../src/platform/semantic/claim-plan'
import { annotateDiagnostics } from '../src/server/projects/workspace-validation'
import { keyViewOf, lifecycleIds } from './support/lifecycle-elements'
import { makeStorageProject } from './support/storage-project'

// get_changes 和 validate 的讀取多帶的說明（判讀記在 docs/plan/handoff.md §1.2.20；24 §1 的工具輸出是實作細節）：
// - get_changes 的每個節點帶顯示名稱 `title`（head 的，`removed` 是 base 的），例子列另外帶持有它的 Scenario 的標題 `holderTitle`。
// - 每筆診斷帶所在的資源（種類、ID、標題），Lifecycle 檔案裡的帶 key 檢視的位置 `keyPath`，`path` 照 D353 維持元素格式。
// - base 上就有的同一筆診斷（等級、診斷碼、檔案、位置、節點、目標相同）標 `preExisting`，同樣的有幾筆就最多標幾筆。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearSnapshotDigestCache()
})

async function setup(): Promise<FileNativePersistence> {
	const project = await makeStorageProject(cleanup)
	return project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
}

function indexOf(engine: FileNativePersistence): Promise<DerivedIndex> {
	return engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))
}

/** 門：open 是條件事件，沒有 condition Rule 時 validate 報建議性診斷。 */
const DOOR = {
	subject: { title: '門', summary: '開、關' },
	model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } },
	events: { open: { title: '開門', condition: true }, close: { title: '關門' } },
	states: { closed: { narrative: '門是關的' }, opened: { narrative: '門是開的' } },
} as const

describe('validate diagnostics a reader can place (handoff §1.2.20)', () => {
	it('names the resource and the key path of each diagnostic, and marks the ones already on the base', async () => {
		const engine = await setup()
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(DOOR as never) }] })
		const doorId = written.aliases['tmp:door']!
		const ids = lifecycleIds((await engine.collection('lifecycle').read(doorId))!.data as unknown as LifecycleElements)
		const baseIndex = await indexOf(engine)
		const base = await validateDerivedIndex(baseIndex)
		const unanchored = base.find(item => item.code === 'lifecycle.condition_event_unanchored')!
		expect(unanchored.path).toBe(`/machines/${ids.machine('door')}/events/${ids.event('open')}/condition`)

		// 這個變更集新加的 Scenario 引用不存在的節點：error，不是 base 上就有的。
		const missing = generateUuidV7()
		const scenario = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '懸空', when: [{ text: [{ text: '送出' }] }], then: [{ text: [{ text: '看到' }] }], demonstrates: [missing] } }] })
		const scenarioId = scenario.aliases['tmp:s']!
		const head = await indexOf(engine)
		const found = await validateDerivedIndex(head)
		const annotated = await annotateDiagnostics(head, found, await preExistingIn({ index: baseIndex, diagnostics: base }, { index: head, diagnostics: found }, claimGate('wait')))

		const lifecycleItem = annotated.find(item => item.code === 'lifecycle.condition_event_unanchored')
		expect(lifecycleItem).toMatchObject({
			path: unanchored.path,
			keyPath: '/machines/door/events/open/condition',
			resource: { kind: 'lifecycle', id: doorId, title: '門' },
			preExisting: true,
		})
		const dangling = annotated.find(item => item.code === 'validation.target_missing')
		expect(dangling).toMatchObject({ level: 'error', target: missing, resource: { kind: 'scenario', id: scenarioId, title: '懸空' } })
		expect(dangling).not.toHaveProperty('preExisting')
		expect(dangling).not.toHaveProperty('keyPath')

		// 沒有 base 時不標；同一筆診斷在 base 上只有一筆時，head 上兩筆只標一筆。
		expect((await annotateDiagnostics(head, [unanchored])).some(item => item.preExisting)).toBe(false)
		expect((await annotateDiagnostics(head, [unanchored, unanchored], await preExistingIn({ index: baseIndex, diagnostics: [unanchored] }, { index: head, diagnostics: [unanchored, unanchored] }, claimGate('wait')))).map(item => item.preExisting === true)).toEqual([true, false])
	})
})

describe('get_changes nodes with display names (handoff §1.2.20)', () => {
	it('titles an added node from the head, a removed one from the base, and an example row by its Scenario', async () => {
		const engine = await setup()
		const before = await indexOf(engine)
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '表單', summary: '送出表單' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '標題必填' } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '送出', when: [{ text: [{ text: '送出' }] }], then: [{ text: [{ text: '看到' }] }], demonstrates: ['tmp:r'] } },
		] })
		const [featureId, ruleId, scenarioId] = (['tmp:f', 'tmp:r', 'tmp:s'] as const).map(alias => written.aliases[alias]!)
		const after = await indexOf(engine)
		const comparison = (base: DerivedIndex, head: DerivedIndex) => ({ base: { commit: 'b', index: base }, head: { commit: 'h', index: head } }) as unknown as ChangeSetComparison
		const titled = async (base: DerivedIndex, head: DerivedIndex) => (await withTitles(comparison(base, head), semanticDiff(base, head, PRODUCT_IMPACT_POLICY).nodes)).map(node => [node.id, node.status, node.title])
		const expected = (status: string) => [[featureId, status, '表單'], [ruleId, status, '標題必填'], [scenarioId, status, '送出']].sort()
		expect((await titled(before, after)).sort()).toEqual(expected('added'))
		expect((await titled(after, before)).sort()).toEqual(expected('removed'))

		const row = { id: generateUuidV7(), kind: 'exampleRow', file: `semantic/scenarios/${scenarioId}.json`, holder: scenarioId, deleted: false, status: 'added', affectsReferrers: true, notesChanged: false, reordered: false, digests: { base: null, head: 'x' } } satisfies NodeChange
		expect(await withTitles(comparison(before, after), [row])).toEqual([{ ...row, title: '', holderTitle: '送出' }])
	})
})
