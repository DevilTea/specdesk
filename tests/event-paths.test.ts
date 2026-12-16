import { createHash } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { FileNativePersistence } from '../src/persistence'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { buildDerivedIndex, clearDerivedIndexCache, type DerivedIndex, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { validateMergeResult } from '../src/platform/derived-index/merge-check'
import { clearSnapshotDigestCache, engineSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge, validateDerivedIndex } from '../src/platform/derived-index/validate'
import { withGitSession } from '../src/platform/git/isolated-git'
import { applySemanticBatch, SemanticBatchError } from '../src/platform/semantic/batch'
import { CHECK_LIMITS_DEFAULT, LIFECYCLE_WORK_LIMIT_MIN, setCheckLimits } from '../src/platform/semantic/check-limits'
import { clearEventPathReplayCache, MAX_EVENT_PATH_EVENTS, replayEventPath, validateEventPathField, type EventPathReplayOptions } from '../src/platform/semantic/event-path'
import type { LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { checkedScenarioCells } from '../src/platform/semantic/index-contributors'
import { createSemanticNode, deleteSemanticNode, readSemanticNode, updateSemanticNode, type SemanticInput } from '../src/platform/semantic/nodes'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { semanticBatchSchema } from '../src/server/semantic-http'
import { commitAll, git } from './support/git'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { elementsOf, keyViewOf } from './support/lifecycle-elements'
import { featureWithRules, softDelete } from './support/semantic'
import { makeStorageProject } from './support/storage-project'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（P1-21，docs/plan/phase-1.md）：「改模型讓某條 `eventPath` 走不通時，那個 Scenario 出現診斷」。其他行為照 RFC：
// - 11 §2、§7.5：Scenario 選填 `eventPath`（Lifecycle ID 和事件序列；F-04b 之後存公開事件的元素 ID，D323），從模型的初始狀態重放，走不通時產生診斷；資源本身看得出來的
//   錯誤在寫入時拒絕，牽涉其他資源的（Lifecycle、事件名稱不存在）照 D110 只產生診斷。
// - 21 §2、§4（D110、D257）：結構性引用、兩層解析；目標不存在擋 merge，已軟刪除只警告；已軟刪除的來源只警告。11 §7.4：Lifecycle 已軟
//   刪除時，裡面的名稱不存在也只算「已軟刪除」。
// - 11 §7.3：只有公開事件（member 內部的事件不能用）。D256：巢狀合成的狀態 key 用 member 路徑。
// - 11 §6（D250）：重放成功時，在它 `demonstrates` 的 Rule（矩陣的列，也包括 Clause）的 Scenario 格標「經過檢查」。
// - 11 §7.2：檢查帶預算，超過時回報「檢查沒有完成」。D241〔推得〕：重放的結果是建議性診斷。
// - 24 §1：批次寫入的 `eventPath` 可以用同一批的暫時代號寫 Lifecycle ID。
// 兩種資料庫、變更集裡的寫入回應在 platform-projects-semantic.test.ts。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearSnapshotDigestCache()
	clearEventPathReplayCache()
})

async function setup() {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
	return { engine, repo: project.repo, root: join(project.repo, '.specdesk') }
}

function indexOf(engine: FileNativePersistence): Promise<DerivedIndex> {
	return engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))
}

async function validate(engine: FileNativePersistence): Promise<readonly ValidationDiagnostic[]> {
	return withoutLifecycleChecks(await validateDerivedIndex(await indexOf(engine)))
}

const pick = (list: readonly ValidationDiagnostic[]) => list.map(item => [item.level, item.code, item.file, item.path])
/** validate 依檔案排序。 */
const byFile = (rows: readonly (readonly string[])[]) => [...rows].sort((a, b) => a[2]! < b[2]! ? -1 : a[2]! > b[2]! ? 1 : 0)

async function refusal<T extends Error>(promise: Promise<unknown>, type: new (...args: never[]) => T): Promise<T> {
	try {
		await promise
	}
	catch (error) {
		if (error instanceof type) return error
		throw error
	}
	throw new Error('expected a refusal')
}

type Model = Record<string, unknown>

/** 門：closed —open→ opened —close→ closed；opened —lock→ locked（鎖住之後只能 unlock）。`initial` 可以換。 */
function doorModel(initial = 'closed'): Model {
	return { kind: 'fsm', id: 'door', initial, states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed', lock: 'locked' } }, locked: { on: { unlock: 'opened' } } } }
}
const lifecycle = (model: Model = doorModel()) => ({ subject: { title: '門', summary: '開、關、鎖' }, model })

/** 寫過的 Lifecycle（存放的元素格式）：測試用事件名稱寫 `eventPath`，{@link ev} 換成元素 ID。 */
const docs = new Map<string, LifecycleElements>()

/** 不存在的事件：依名稱固定的 UUIDv7。 */
function missingEvent(name: string): string {
	return `019a0000-0000-7000-8000-${createHash('sha256').update(name).digest('hex').slice(0, 12)}`
}

/** 公開事件的名稱換成那份 Lifecycle 的元素 ID（找不到時是 {@link missingEvent}）。 */
function idsIn(doc: LifecycleElements | undefined, names: readonly string[]): string[] {
	const events = doc ? Object.entries(doc.machines[doc.root]!.events) : []
	return names.map(name => events.find(([, event]) => event.key === name)?.[0] ?? missingEvent(name))
}
const ev = (lifecycleId: string, names: readonly string[]) => idsIn(docs.get(lifecycleId), names)

const SOME_LIFECYCLE = '019a0000-0000-7000-8000-000000000001'

/** 直接在一份模型上重放（不經過儲存）。 */
function replayModel(model: Model, names: readonly string[], options?: EventPathReplayOptions) {
	const data = elementsOf(lifecycle(model))
	return replayEventPath({ lifecycleId: SOME_LIFECYCLE, events: idsIn(data, names) }, { deleted: false, data }, options)
}

/**
 * 兩層巢狀的合成（D256）：最上層的 member `top`（切換）、`outer`（合成 mid，裡面的 member `inner` 是門閂）。最上層的公開事件
 * `switch` 送到 `top` 的 `flip`；`flip` 是 member 內部的事件，不是公開事件（11 §7.3）。
 */
function nestedModel(): Model {
	return {
		kind: 'composition',
		id: 'nested',
		defs: {
			toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } },
			gate: { kind: 'fsm', id: 'gate', initial: 'shut', states: { shut: { on: { knock: 'open' } }, open: { on: { knock: 'shut' } } } },
			mid: { kind: 'composition', id: 'mid', members: { inner: 'gate' }, events: { knock: [{ member: 'inner', event: 'knock' }] } },
		},
		members: { top: 'toggle', outer: 'mid' },
		events: { switch: [{ member: 'top', event: 'flip' }], knock: [{ member: 'outer', event: 'knock' }] },
	}
}

/** 超過 `define()` 預算的合成（和 lifecycles.test.ts 的 ring 相同：12 個耦合的切換）。 */
function ringModel(size: number): Model {
	const members: Record<string, string> = {}
	const events: Record<string, unknown> = {}
	for (let index = 0; index < size; index++) members[`m${index}`] = 'toggle'
	for (let index = 0; index < size; index++) events[`e${index}`] = [{ member: `m${index}`, event: 'flip' }, { member: `m${(index + 1) % size}`, event: 'flip' }]
	return { kind: 'composition', id: 'ring', defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } }, members, events }
}

/** 很寬的合成：`size` 個切換都收公開事件 `flip`（每一步改到每一個 member）。 */
function wideModel(size: number): Model {
	const members: Record<string, string> = {}
	for (let index = 0; index < size; index++) members[`m${index}`] = 'toggle'
	return { kind: 'composition', id: 'wide', defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } }, members, events: { flip: Object.keys(members).map(member => ({ member, event: 'flip' })) } }
}

const steps = { given: [], when: [{ text: [{ text: '開門再關門' }] }], then: [{ text: [{ text: '門是關的' }] }] }
const scenario = (demonstrates: readonly string[], eventPath?: unknown) => ({ title: '開門再關門', ...steps, demonstrates, ...(eventPath === undefined ? {} : { eventPath }) }) as SemanticInput['scenario']

async function remember(engine: FileNativePersistence, id: string): Promise<void> {
	docs.set(id, (await engine.collection('lifecycle').read(id))!.data as unknown as LifecycleElements)
}

async function createLifecycle(engine: FileNativePersistence, model: Model = doorModel()): Promise<string> {
	const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: keyViewOf(lifecycle(model)) }] })
	const id = created.aliases['tmp:l']!
	await remember(engine, id)
	return id
}

/** 整份取代（key 檢視不帶 id：照 D342 依 key 沿用既有元素的 ID，拿掉的事件就不存在了）。 */
async function updateModel(engine: FileNativePersistence, id: string, model: Model): Promise<void> {
	const stored = (await engine.collection('lifecycle').read(id))!
	await applySemanticBatch(engine, { operations: [{ op: 'update', id, data: keyViewOf(lifecycle(model)) }], expectedRevisions: { [id]: stored.revision } })
}

/** 一個 Feature（兩條 Rule）、一個共用政策 Feature（一條 Rule，D336 之前是 Contract 和 Clause）。 */
async function targets(engine: FileNativePersistence) {
	const feature = await featureWithRules(engine, { title: '門', summary: '門的規則' }, [{ statement: [{ text: '鎖住的門打不開' }] }, { statement: [{ text: '關著的門可以開' }] }])
	const policy = await featureWithRules(engine, { title: 'CLI', summary: 'door CLI' }, [{ statement: [{ text: 'CLI 回報門的狀態' }], constrains: [feature.id] }])
	return { featureId: feature.id, ruleId: feature.rules[0]!, otherRuleId: feature.rules[1]!, policyId: policy.id, policyRuleId: policy.rules[0]! }
}

describe('the eventPath format and write-time refusals (11 §2, §7.5)', () => {
	it('refuses format errors the Scenario shows by itself, and only those', () => {
		const [open, close] = [missingEvent('open'), missingEvent('close')]
		const ok = { lifecycleId: SOME_LIFECYCLE, events: [open, close, open] }
		expect(validateEventPathField({})).toEqual([])
		expect(validateEventPathField({ eventPath: ok })).toEqual([])
		const codes = (value: unknown) => validateEventPathField({ eventPath: value }).map(item => [item.code, item.path])
		expect(codes('open')).toEqual([['semantic.invalid_value', '/eventPath']])
		expect(codes({ ...ok, extra: 1 })).toEqual([['semantic.unknown_field', '/eventPath/extra']])
		expect(codes({ events: [open] })).toEqual([['semantic.required', '/eventPath/lifecycleId']])
		expect(codes({ ...ok, lifecycleId: 'tmp:door' })).toEqual([['semantic.invalid_id', '/eventPath/lifecycleId']])
		expect(codes({ lifecycleId: ok.lifecycleId })).toEqual([['semantic.required', '/eventPath/events']])
		expect(codes({ ...ok, events: open })).toEqual([['semantic.invalid_value', '/eventPath/events']])
		// 空的路徑什麼都沒檢查：有寫就至少一個事件。
		expect(codes({ ...ok, events: [] })).toEqual([['semantic.required', '/eventPath/events']])
		expect(codes({ ...ok, events: Array.from({ length: MAX_EVENT_PATH_EVENTS + 1 }, () => open) })).toEqual([['semantic.too_many_events', '/eventPath/events']])
		expect(codes({ ...ok, events: Array.from({ length: MAX_EVENT_PATH_EVENTS }, () => open) })).toEqual([])
		// 存的是元素 ID（D323）：名稱（要透過批次寫入換成 ID）和其他不是 UUIDv7 的值在任何 Lifecycle 裡都不存在。
		expect(codes({ ...ok, events: [open, 'close', 'allow_push', 3] })).toEqual([['semantic.invalid_id', '/eventPath/events/1'], ['semantic.invalid_id', '/eventPath/events/2'], ['semantic.invalid_id', '/eventPath/events/3']])
	})

	it('stores an eventPath on a Scenario, refuses a malformed one, and does not refuse a missing Lifecycle or event (D110)', async () => {
		const { engine } = await setup()
		const { ruleId } = await targets(engine)
		const refused = await refusal(createSemanticNode(engine, 'scenario', scenario([ruleId], { lifecycleId: SOME_LIFECYCLE, events: [] })), SemanticValidationError)
		expect(refused.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.required', '/eventPath/events']])
		// 不存在的 Lifecycle、不存在的事件：寫得進去，由 validate 回報（D110）。
		const created = await createSemanticNode(engine, 'scenario', scenario([ruleId], { lifecycleId: SOME_LIFECYCLE, events: [missingEvent('teleport')] }))
		expect((await readSemanticNode(engine, 'scenario', created.id))!.data.eventPath).toEqual({ lifecycleId: SOME_LIFECYCLE, events: [missingEvent('teleport')] })
	})

	it('resolves a tmp: alias in eventPath.lifecycleId and event keys within the batch, even before the Lifecycle is created (24 §1, 11 §7.3〔推得：D323〕)', async () => {
		const { engine } = await setup()
		const { ruleId } = await targets(engine)
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario([ruleId], { lifecycleId: 'tmp:door', events: ['open'] }) },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(lifecycle()) },
		] })
		await remember(engine, written.aliases['tmp:door']!)
		const stored = (await readSemanticNode(engine, 'scenario', written.aliases['tmp:s']!))!
		expect(stored.data.eventPath).toEqual({ lifecycleId: written.aliases['tmp:door'], events: ev(written.aliases['tmp:door']!, ['open']) })
		// 讀取時事件是 `{ id, key }`。
		expect((await readSemanticNodeById(engine, written.aliases['tmp:s']!)).view!.node.data.eventPath).toEqual({ lifecycleId: written.aliases['tmp:door'], events: [{ id: ev(written.aliases['tmp:door']!, ['open'])[0], key: 'open' }] })
		const unresolved = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'scenario', data: scenario([ruleId], { lifecycleId: written.aliases['tmp:door'], events: ['open', 'slam'] }) }] }), SemanticBatchError)
		expect(unresolved.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.lifecycle_ref_unresolved', '/operations/0/data/eventPath/events/1']])
		const undefinedAlias = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'scenario', data: scenario([ruleId], { lifecycleId: 'tmp:nowhere', events: ['open'] }) }] }), SemanticBatchError)
		expect(undefinedAlias.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.alias_undefined', '/operations/0/data/eventPath/lifecycleId']])
		// MCP 的輸入格式接受 eventPath（Scenario 的 data 是內容本身）。
		expect(semanticBatchSchema.safeParse({ operations: [{ op: 'create', kind: 'scenario', data: scenario([ruleId], { lifecycleId: 'tmp:door', events: ['open'] }) }] }).success).toBe(true)
	})
})

describe('replaying an eventPath from the initial state (11 §7.5, §6)', () => {
	it('marks the demonstrated Rules as checked when the path walks, and reports a diagnostic on the Scenario once a model change breaks it (acceptance)', async () => {
		const { engine, repo } = await setup()
		const ids = await targets(engine)
		const lifecycleId = await createLifecycle(engine)
		const created = await createSemanticNode(engine, 'scenario', scenario([ids.ruleId, ids.policyRuleId, ids.featureId], { lifecycleId, events: ev(lifecycleId, ['open', 'lock', 'unlock', 'close']) }))
		const file = `semantic/scenarios/${created.id}.json`
		expect(await validate(engine)).toEqual([])
		const read = await readSemanticNodeById(engine, created.id)
		expect(read.view!.replay).toEqual({ lifecycleId, status: 'walked', checked: true, reached: ['closed'], findings: [] })
		// 「經過檢查」標在 Rule 的 Scenario 格；Feature 不是矩陣的列。
		expect(checkedScenarioCells(await indexOf(engine))).toEqual([
			{ nodeId: ids.ruleId, nodeKind: 'rule', scenarioId: created.id, lifecycleId },
			{ nodeId: ids.policyRuleId, nodeKind: 'rule', scenarioId: created.id, lifecycleId },
		].sort((a, b) => a.nodeId < b.nodeId ? -1 : 1))
		// 結構性引用進衍生索引（Impact 用），兩層解析由 contributor 做，不另外報 validation.target_missing。
		expect((await indexOf(engine)).referencesTo(lifecycleId).map(item => [item.relation, item.category, item.source.id, item.path, item.resolvedBy])).toEqual([['eventPath.lifecycle', 'structural', created.id, '/eventPath/lifecycleId', 'contributor']])
		commitAll(repo, 'a walked path')
		const base = git(repo, 'rev-parse', 'HEAD').trim()

		// 改模型：門一開始就是開著的，第一個事件 open 走不通。
		await updateModel(engine, lifecycleId, doorModel('opened'))
		const broken = await validate(engine)
		expect(pick(broken)).toEqual([['advisory', 'event_path.blocked', file, '/eventPath/events/0']])
		// 走不通的手寫 `eventPath` 是已知矛盾（11 §7.5〔共識：D276〕），交接時列在 `readiness.blocking`。
		expect(broken[0]).toMatchObject({ node: created.id, target: lifecycleId, kind: 'knownContradiction', message: expect.stringContaining('opened') })
		// 建議性診斷（D241〔推得〕）不擋 merge。
		expect(blocksMerge(broken)).toEqual([])
		const replay = (await readSemanticNodeById(engine, created.id)).view!.replay!
		expect(replay).toMatchObject({ status: 'blocked', checked: false, blocked: { step: 0, event: { key: 'open' }, at: ['opened'], enabled: expect.arrayContaining([expect.objectContaining({ key: 'close' }), expect.objectContaining({ key: 'lock' })]) } })
		expect(replay.blocked!.enabled).toHaveLength(2)
		expect(checkedScenarioCells(await indexOf(engine))).toEqual([])

		// 走到一半才走不通：鎖住之後不能 close。
		await updateModel(engine, lifecycleId, doorModel())
		const scenarioNow = (await readSemanticNode(engine, 'scenario', created.id))!
		expect((await updateSemanticNode(engine, 'scenario', { id: created.id, expectedRevision: scenarioNow.revision, data: { ...scenarioNow.data, eventPath: { lifecycleId, events: ev(lifecycleId, ['open', 'lock', 'close']) } } })).ok).toBe(true)
		expect((await readSemanticNodeById(engine, created.id)).view!.replay).toMatchObject({ status: 'blocked', blocked: { step: 2, event: { key: 'close' }, at: ['locked'], enabled: [{ key: 'unlock' }] } })
		expect(pick(await validate(engine))).toEqual([['advisory', 'event_path.blocked', file, '/eventPath/events/2']])

		// 模型拿掉事件：名稱不存在（D110），擋 merge。
		const fixed = (await readSemanticNode(engine, 'scenario', created.id))!
		expect((await updateSemanticNode(engine, 'scenario', { id: created.id, expectedRevision: fixed.revision, data: { ...fixed.data, eventPath: { lifecycleId, events: ev(lifecycleId, ['open', 'lock', 'unlock']) } } })).ok).toBe(true)
		expect(await validate(engine)).toEqual([])
		await updateModel(engine, lifecycleId, { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } })
		const missing = await validate(engine)
		expect(pick(missing)).toEqual([['error', 'event_path.event_missing', file, '/eventPath/events/1'], ['error', 'event_path.event_missing', file, '/eventPath/events/2']])
		expect((await readSemanticNodeById(engine, created.id)).view!.replay).toMatchObject({ status: 'unresolved', checked: false })
		commitAll(repo, 'a missing event')
		const result = git(repo, 'rev-parse', 'HEAD').trim()
		const merge = await withGitSession({ kind: 'none' }, session => validateMergeResult(session, repo, { result, base, workspacePath: '.specdesk', config: PRODUCT_WORKSPACE_INDEX }))
		expect(pick(blocksMerge(merge))).toEqual([['error', 'event_path.event_missing', file, '/eventPath/events/1'], ['error', 'event_path.event_missing', file, '/eventPath/events/2']])
	})

	it('replays on a nested composition and reports the reached states with member paths; member events are not public (D256, 11 §7.3)', async () => {
		const { engine } = await setup()
		const { ruleId } = await targets(engine)
		const lifecycleId = await createLifecycle(engine, nestedModel())
		const walked = await createSemanticNode(engine, 'scenario', scenario([ruleId], { lifecycleId, events: ev(lifecycleId, ['knock', 'switch']) }))
		// 先後照元素 ID（D351：改 key 不改變輸出），這裡只比內容。
		const walkedReplay = (await readSemanticNodeById(engine, walked.id)).view!.replay!
		expect({ ...walkedReplay, reached: [...walkedReplay.reached!].sort() }).toEqual({ lifecycleId, status: 'walked', checked: true, reached: ['outer.inner=open', 'top=on'], findings: [] })
		const internal = await createSemanticNode(engine, 'scenario', scenario([ruleId], { lifecycleId, events: ev(lifecycleId, ['knock', 'flip']) }))
		expect(pick(await validate(engine))).toEqual([['error', 'event_path.event_missing', `semantic/scenarios/${internal.id}.json`, '/eventPath/events/1']])
		expect((await validate(engine))[0]!.message).toContain('member events cannot')
		expect([...replayModel(nestedModel(), ['switch', 'switch', 'knock', 'knock', 'knock']).reached!].sort()).toEqual(['outer.inner=open', 'top=off'])
		// 走不通時的狀態也用 member 路徑：門閂打開之後就不能再敲。
		const latch = nestedModel() as { defs: Record<string, unknown> }
		latch.defs.gate = { kind: 'fsm', id: 'gate', initial: 'shut', states: { shut: { on: { knock: 'open' } }, open: { type: 'final' } } }
		const latched = replayModel(latch, ['knock', 'knock'])
		expect(latched).toMatchObject({ status: 'blocked', blocked: { step: 1, event: { key: 'knock' }, enabled: [{ key: 'switch' }] } })
		expect([...latched.blocked!.at].sort()).toEqual(['outer.inner=open', 'top=off'])
	})

	it('reports a missing Lifecycle as missing (blocks merge) and a deleted one only as a warning; a deleted Lifecycle does not mark checked (D110, 11 §7.4)', async () => {
		const { engine, root } = await setup()
		const { ruleId } = await targets(engine)
		const lifecycleId = await createLifecycle(engine)
		const missingId = '019a0000-0000-7000-8000-0000000000aa'
		const orphan = await createSemanticNode(engine, 'scenario', scenario([ruleId], { lifecycleId: missingId, events: ev(missingId, ['open']) }))
		const onDoor = await createSemanticNode(engine, 'scenario', scenario([ruleId], { lifecycleId, events: ev(lifecycleId, ['open']) }))
		const ghost = await createSemanticNode(engine, 'scenario', scenario([ruleId], { lifecycleId, events: ev(lifecycleId, ['open', 'teleport']) }))
		const fileOf = (id: string) => `semantic/scenarios/${id}.json`
		expect(pick(await validate(engine))).toEqual(byFile([
			['error', 'event_path.lifecycle_missing', fileOf(orphan.id), '/eventPath/lifecycleId'],
			['error', 'event_path.event_missing', fileOf(ghost.id), '/eventPath/events/1'],
		]))
		expect((await readSemanticNodeById(engine, orphan.id)).view!.replay).toMatchObject({ status: 'unresolved', checked: false, findings: [{ level: 'error', code: 'event_path.lifecycle_missing' }] })

		// 軟刪除 Lifecycle：只警告；裡面沒有的事件也只算「已軟刪除」；照樣重放，但不標「經過檢查」。
		const stored = (await engine.collection('lifecycle').read(lifecycleId))!
		expect((await engine.collection('lifecycle').delete({ id: lifecycleId, expectedRevision: stored.revision })).ok).toBe(true)
		const deleted = await validate(engine)
		expect(pick(deleted)).toEqual(byFile([
			['error', 'event_path.lifecycle_missing', fileOf(orphan.id), '/eventPath/lifecycleId'],
			['warning', 'event_path.lifecycle_deleted', fileOf(onDoor.id), '/eventPath/lifecycleId'],
			['warning', 'event_path.lifecycle_deleted', fileOf(ghost.id), '/eventPath/lifecycleId'],
		]))
		expect(deleted.find(item => item.file === fileOf(ghost.id))!.message).toContain(missingEvent('teleport'))
		expect((await readSemanticNodeById(engine, onDoor.id)).view!.replay).toEqual({ lifecycleId, status: 'walked', lifecycleDeleted: true, checked: false, reached: ['opened'], findings: [expect.objectContaining({ level: 'warning', code: 'event_path.lifecycle_deleted' })] })
		expect(checkedScenarioCells(await indexOf(engine))).toEqual([])

		// 讀不懂的 Lifecycle 檔案算不存在（D110），它自己另有 error。
		await writeFile(join(root, 'semantic', 'lifecycles', `${lifecycleId}.json`), '{ not json')
		clearDerivedIndexCache()
		const unreadable = await validate(engine)
		expect(pick(unreadable.filter(item => item.file === fileOf(onDoor.id)))).toEqual([['error', 'event_path.lifecycle_missing', fileOf(onDoor.id), '/eventPath/lifecycleId']])
		expect((await readSemanticNodeById(engine, onDoor.id)).view!.replay).toMatchObject({ status: 'unresolved', findings: [{ code: 'event_path.lifecycle_missing' }] })
	})

	it('only warns about the references of a deleted Scenario, drops its advisory findings and does not mark checked (D257, D252)', async () => {
		const { engine } = await setup()
		const { ruleId } = await targets(engine)
		const lifecycleId = await createLifecycle(engine)
		const orphan = await createSemanticNode(engine, 'scenario', scenario([ruleId], { lifecycleId: '019a0000-0000-7000-8000-0000000000aa', events: ev('019a0000-0000-7000-8000-0000000000aa', ['open']) }))
		const blocked = await createSemanticNode(engine, 'scenario', scenario([ruleId], { lifecycleId, events: ev(lifecycleId, ['close']) }))
		const walked = await createSemanticNode(engine, 'scenario', scenario([ruleId], { lifecycleId, events: ev(lifecycleId, ['open']) }))
		expect(pick(await validate(engine))).toEqual(byFile([
			['error', 'event_path.lifecycle_missing', `semantic/scenarios/${orphan.id}.json`, '/eventPath/lifecycleId'],
			['advisory', 'event_path.blocked', `semantic/scenarios/${blocked.id}.json`, '/eventPath/events/0'],
		]))
		expect(checkedScenarioCells(await indexOf(engine)).map(cell => cell.scenarioId)).toEqual([walked.id])
		for (const id of [orphan.id, blocked.id, walked.id]) {
			const stored = (await readSemanticNode(engine, 'scenario', id))!
			expect((await deleteSemanticNode(engine, 'scenario', { id, expectedRevision: stored.revision })).ok).toBe(true)
		}
		expect(pick(await validate(engine))).toEqual([['warning', 'event_path.lifecycle_missing', `semantic/scenarios/${orphan.id}.json`, '/eventPath/lifecycleId']])
		expect(checkedScenarioCells(await indexOf(engine))).toEqual([])
		// 讀取和 validate 一致：同樣的等級（D257 降級後）、沒有建議性診斷、不標「經過檢查」。
		const read = async (id: string) => (await readSemanticNodeById(engine, id)).view!
		expect(await read(walked.id)).toMatchObject({ node: { deleted: true }, replay: { status: 'walked', checked: false, findings: [] } })
		expect((await read(blocked.id)).replay).toMatchObject({ status: 'blocked', checked: false, findings: [] })
		expect((await read(orphan.id)).replay).toMatchObject({ status: 'unresolved', findings: [{ level: 'warning', code: 'event_path.lifecycle_missing', path: '/eventPath/lifecycleId' }] })
	})

	it('reports an unfinished check when define() runs out of budget, and does not mark checked (11 §7.2)', async () => {
		// 這個環是照舊的 1,000,000 工作量上限做的「超過上限」的模型（D421 之後預設是 4,000,000）；檔案最後的 afterEach 改回預設。
		setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: 1_000_000 })
		const { engine } = await setup()
		const { ruleId } = await targets(engine)
		const lifecycleId = await createLifecycle(engine, ringModel(12))
		const created = await createSemanticNode(engine, 'scenario', scenario([ruleId], { lifecycleId, events: ev(lifecycleId, ['e0']) }))
		const incomplete = await validate(engine)
		expect(pick(incomplete)).toEqual([['advisory', 'event_path.replay_incomplete', `semantic/scenarios/${created.id}.json`, '/eventPath']])
		// 超過預算是檢查沒有完成（11 §7.5〔共識：D276〕），不是矛盾。
		expect(incomplete[0]!.kind).toBe('checkIncomplete')
		expect((await readSemanticNodeById(engine, created.id)).view!.replay).toMatchObject({ status: 'unknown', reason: 'budget', checked: false })
		expect(checkedScenarioCells(await indexOf(engine))).toEqual([])
		// 同樣的路徑在預算內的模型上走得通（上限是真的在起作用）。
		expect(replayModel(ringModel(8), ['e0'])).toMatchObject({ status: 'walked', checked: true })
		// 內容本身無效（繞過服務的檔案，例如舊格式）：不重放。
		expect(replayEventPath({ lifecycleId, events: [missingEvent('open')] }, { deleted: false, data: lifecycle() })).toMatchObject({ status: 'unknown', reason: 'invalid', findings: [{ level: 'advisory', code: 'event_path.replay_incomplete' }] })
	})

	it('stops replaying a path when it uses up the replay budget, quickly, even though define() finished (11 §7.2)', { timeout: 60_000 }, async () => {
		const { engine } = await setup()
		const { ruleId } = await targets(engine)
		// 很寬的合成：3000 個切換都收同一個公開事件；`define()` 在預算內完成，但一步要約 3 萬的工作量。
		const lifecycleId = await createLifecycle(engine, wideModel(3000))
		const long = Array.from({ length: MAX_EVENT_PATH_EVENTS }, () => 'flip')
		const created = await createSemanticNode(engine, 'scenario', scenario([ruleId], { lifecycleId, events: ev(lifecycleId, long) }))
		clearEventPathReplayCache()
		const started = performance.now()
		const replay = (await readSemanticNodeById(engine, created.id)).view!.replay!
		const validated = await validate(engine)
		// 沒有預算時這兩次各要十幾秒（1000 步 × 每步約 10 ms）；有預算時重放在用完 100 萬工作量時停下（3000 個 member 的模型在開發機上約
		// 1.2 秒，CI 約慢 2.5 倍），validate 重用重放的快取。時間的上限只是保險：機器慢的時候有預算也會超過 10 秒（高負載下量到 11 秒，
		// issue #108），所以留到 30 秒；「停在預算」由下面走過的事件數和 validate 的 finding 確認，和機器的速度無關。
		expect(performance.now() - started).toBeLessThan(30_000)
		expect(replay).toMatchObject({ status: 'unknown', reason: 'budget', checked: false, findings: [{ level: 'advisory', code: 'event_path.replay_incomplete', path: '/eventPath' }] })
		expect(replay.findings[0]!.message).toMatch(/used up the replay budget of 1000000 units of work after \d+ event\(s\)/u)
		// 一步約 3 萬的工作量，100 萬的預算在 1000 步的前幾十步就用完。
		expect(Number(/after (\d+) event\(s\)/u.exec(replay.findings[0]!.message)?.[1])).toBeLessThan(MAX_EVENT_PATH_EVENTS / 10)
		expect(pick(validated)).toEqual([['advisory', 'event_path.replay_incomplete', `semantic/scenarios/${created.id}.json`, '/eventPath']])
		expect(checkedScenarioCells(await indexOf(engine))).toEqual([])
		// 預算是 bedrock 實際扣的工作量（F-05）：同一個模型上短的路徑照樣重放。
		expect(replayModel(wideModel(3000), ['flip', 'flip', 'flip'])).toMatchObject({ status: 'walked', reached: expect.arrayContaining(['m0=on', 'm2999=on']) })
		// 上限照實際的工作量：找出剛好夠的上限，少一單位就停在最後一步之前。
		let [low, high] = [0, 1_000_000]
		while (low < high) {
			const middle = Math.floor((low + high) / 2)
			if (replayModel(wideModel(50), ['flip', 'flip'], { maxWork: middle }).status === 'walked') high = middle
			else low = middle + 1
		}
		expect(low).toBeGreaterThan(2 * 50)
		expect(replayModel(wideModel(50), ['flip', 'flip'], { maxWork: low })).toMatchObject({ status: 'walked' })
		const short = replayModel(wideModel(50), ['flip', 'flip'], { maxWork: low - 1 })
		expect(short).toMatchObject({ status: 'unknown', reason: 'budget', checked: false })
		expect(short.findings[0]!.message).toContain(`used up the replay budget of ${low - 1} units of work after 1 event(s)`)
	})

	it('scales the replay budget with SPECDESK_LIFECYCLE_WORK_LIMIT, a quarter of it, and says so when it runs out (11 §7.2, D427)', () => {
		const events = ['flip', 'flip']
		// 剛好夠的工作量，同上一個測試的找法。
		let [low, high] = [0, 1_000_000]
		while (low < high) {
			const middle = Math.floor((low + high) / 2)
			if (replayModel(wideModel(150), events, { maxWork: middle }).status === 'walked') high = middle
			else low = middle + 1
		}
		// 設定不能低於最低值；測試直接呼叫 setCheckLimits，所以先確定兩個值都在範圍內，換算才是平台實際會用到的情況。
		expect((low - 1) * 4).toBeGreaterThanOrEqual(LIFECYCLE_WORK_LIMIT_MIN)
		try {
			clearEventPathReplayCache()
			setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: low * 4 })
			expect(replayModel(wideModel(150), events)).toMatchObject({ status: 'walked' })
			setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: (low - 1) * 4 })
			const short = replayModel(wideModel(150), events)
			expect(short).toMatchObject({ status: 'unknown', reason: 'budget', checked: false })
			expect(short.findings[0]!.message).toContain(`used up the replay budget of ${low - 1} units of work after 1 event(s)`)
			expect(short.findings[0]!.message).toContain(`or raise SPECDESK_LIFECYCLE_WORK_LIMIT (now ${(low - 1) * 4}; the replay gets a quarter of it)`)
		}
		finally {
			setCheckLimits(undefined)
			clearEventPathReplayCache()
		}
	})

	it('caches replays by the compiled Config and events (11 §7.2)', { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
		clearEventPathReplayCache()
		const lifecycleId = SOME_LIFECYCLE
		const data = elementsOf(lifecycle(wideModel(2000)))
		const events = idsIn(data, Array.from({ length: 40 }, () => 'flip'))
		const first = replayEventPath({ lifecycleId, events }, { deleted: false, data })
		expect(first).toMatchObject({ status: 'walked' })
		// 不同的物件、同樣的內容：編譯出同樣的 Config，命中快取（重放的耗時遠小於第一次）。
		const started = performance.now()
		const again = replayEventPath({ lifecycleId, events: [...events] }, { deleted: false, data: structuredClone(data) })
		expect(again.reached).toEqual(first.reached)
		expect(performance.now() - started).toBeLessThan(2000)
		// 換了事件序列就重算：40 步 flip 回到 off，41 步是 on。
		expect(replayEventPath({ lifecycleId, events: [...events, events[0]!] }, { deleted: false, data })).toMatchObject({ status: 'walked', reached: expect.arrayContaining(['m0=on']) })
	})

	it('lists only live Rules as checked cells (11 §6, D58; 11 §2〔推得：D58、D321〕)', async () => {
		const { engine } = await setup()
		const ids = await targets(engine)
		const lifecycleId = await createLifecycle(engine)
		await createSemanticNode(engine, 'scenario', scenario([ids.ruleId, ids.otherRuleId, ids.policyId], { lifecycleId, events: ev(lifecycleId, ['open']) }))
		const cells = () => indexOf(engine).then(index => checkedScenarioCells(index).map(cell => cell.nodeId).sort())
		expect(await cells()).toEqual([ids.ruleId, ids.otherRuleId].sort())
		// 軟刪除一條 Rule：它的格子不列。
		await softDelete(engine, 'rule', ids.ruleId)
		expect(await cells()).toEqual([ids.otherRuleId])
		// 整個 Feature 軟刪除：它的 Rule 實際上都算已刪除，不列。
		await softDelete(engine, 'feature', ids.featureId)
		expect(await cells()).toEqual([])
	})

	it('reports event_path diagnostics in the response check of a batch write (focused validation, 24 §1)', async () => {
		const { engine, root } = await setup()
		const { ruleId } = await targets(engine)
		const lifecycleId = await createLifecycle(engine)
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario([ruleId], { lifecycleId, events: ev(lifecycleId, ['close']) }) }] })
		const { validateResources } = await import('../src/platform/derived-index/focused')
		const file = `semantic/scenarios/${written.aliases['tmp:s']}.json`
		const found = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
		expect(pick(found)).toEqual([['advisory', 'event_path.blocked', file, '/eventPath/events/0']])
		// 繞過服務寫壞 eventPath：schema 錯誤，不重放。
		const raw = { id: written.aliases['tmp:s'], ...scenario([ruleId], { lifecycleId, events: [] }) }
		await writeFile(join(root, file), resourceJsonBytes(raw))
		clearDerivedIndexCache()
		expect(pick(await validate(engine))).toEqual([['error', 'semantic.required', file, '/eventPath/events']])
	})
})

afterEach(() => { setCheckLimits(undefined) })
