import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { defineLifecycle } from 'bedrock/lifecycle'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { FileNativePersistence } from '../src/persistence'
import { categoryOfResource } from '../src/platform/change-sets/categories'
import { CHECK_LIMITS_DEFAULT, setCheckLimits } from '../src/platform/semantic/check-limits'
import { applySemanticBatch, MAX_SEMANTIC_BATCH_LIFECYCLES, SemanticBatchError, type SemanticBatchInput } from '../src/platform/semantic/batch'
import { LIFECYCLE_COLLECTION, lifecycleValidator } from '../src/platform/semantic/collections'
import { readDecisionTableReport } from '../src/platform/semantic/decision-table-check'
import { checkLifecycle, lifecycleDomainResolver, lifecycleModelRefusals } from '../src/platform/semantic/lifecycle-check'
import { lifecycleElementsDigest, type LifecycleElements, type LifecycleFsmElement } from '../src/platform/semantic/lifecycle-elements'
import { lifecycleKeyView } from '../src/platform/semantic/lifecycle-key-view'
import { readSemanticNodeById, searchSemanticNodes, semanticOutline } from '../src/platform/semantic/reads'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { outlineQuerySchema, searchQuerySchema, semanticBatchSchema } from '../src/server/semantic-http'
import { validate } from './support/expressions'
import { elementsOf, importFixture, keyViewOf, lifecycleIds, readLegacyFixture, withoutIds } from './support/lifecycle-elements'
import { makeStorageProject } from './support/storage-project'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（P1-17、F-04b，docs/plan/phase-1.md）：
// - F-04b (1)：Lifecycle 存元素格式（11 §7.2〔推得：D323〕）；`necessary` 必填；說明和旗標只在根的公開事件；寫入時跑同一個資源的檢查
//   （`lifecycle-elements.ts`，含 D349）和 ID 名稱模式編譯之後的 `define()`（D337）。每一條寫入路徑（儲存引擎、批次寫入）都擋。
// - 11 §7.2「MCP 的 key 檢視」、D342：批次寫入的 Lifecycle 是 key 檢視，整份取代時元素依 `id`、沒有 `id` 依同範圍同 `key` 對應；讀取回傳
//   key 檢視（這裡測批次寫入和讀取的接法，對應規則的細節在 lifecycle-key-view.test.ts）。
// - 11 §7.4、D241：`defineLifecycle()` 的 error 擋寫入；warning、assertion FAIL 是診斷，位置是存放格式裡的 JSON pointer，訊息用 `key`。必要
//   assertion 的 FAIL 是已知矛盾（D265）。
// - 18 §2.1、D323、D339：digest 是行為投影，只改說明和 `key` 不變。
// - 11 §7.2「檢查的預算」。11 §8、21 §2、D110：決策表條件的 domain 是 member 路徑指到的 FSM 的狀態 ID。D243：`semantic` 分類。
// fixture 是試作（docs/research/2026-12-02-spikes/spike-lifecycle/）轉成舊格式、再用匯入器（`lifecycle-import.ts`）轉成元素格式的資料
// （tests/support/lifecycle-elements.ts，固定的 ID）。

// 數 `defineLifecycle()` 被呼叫幾次（行為不變，只是包一層）：確認同一批寫入不會對同一份模型跑兩次。
vi.mock('bedrock/lifecycle', async (importOriginal) => {
	const actual = await importOriginal<typeof import('bedrock/lifecycle')>()
	return { ...actual, defineLifecycle: vi.fn(actual.defineLifecycle) }
})

const cleanup: string[] = []
// 這個檔案的「超過預算」模型（ring(12)）是照 1,000,000 工作量挑的：整個檔案把 Lifecycle 的工作量上限設回這個數字，預設值另外測（D421）。
beforeEach(() => { setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: 1_000_000 }) })
afterEach(() => { setCheckLimits(undefined) })

afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function openEngine(): Promise<FileNativePersistence> {
	const project = await makeStorageProject(cleanup)
	return project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
}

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

const codes = (diagnostics: readonly { code: string; path: string }[]) => diagnostics.map(item => [item.code, item.path])
const mutable = (doc: LifecycleElements) => structuredClone(doc) as unknown as { machines: Record<string, Record<string, Record<string, Record<string, unknown>>> & Record<string, unknown>> } & Record<string, unknown>

/** 一台 FSM 裡依 `key` 找狀態的 JSON pointer。 */
function statePointer(doc: LifecycleElements, machineKey: string, stateKey: string): string {
	const ids = lifecycleIds(doc)
	const machine = ids.machine(machineKey)
	const state = Object.entries((doc.machines[machine] as LifecycleFsmElement).states).find(([, item]) => item.key === stateKey)![0]
	return `/machines/${machine}/states/${state}`
}

// slice A 的三份 fixture 共有的整合層診斷（P1-19）：崩潰標成中斷（D300）之後 fetching、committing 只有一種結果；只用使用者無條件事件
// 到不了 final 的狀態只是資訊（D296）。細節在 lifecycle-lint.test.ts。
function sliceALints(doc: LifecycleElements): string[][] {
	return [['lifecycle.single_outcome_step', statePointer(doc, 'mergeAttempt', 'fetching')], ['lifecycle.single_outcome_step', statePointer(doc, 'mergeAttempt', 'committing')], ['lifecycle.user_cannot_finish', `/machines/${doc.root}`]]
}

/** 一個小的單一 FSM（舊格式寫法，用匯入器轉成元素格式）。 */
const DOOR = {
	subject: { title: '門', summary: '開和關' },
	model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } },
	// 用語寫齊，整合層檢查（P1-19）沒有診斷。
	events: { open: { title: '使用者開門', initiator: 'user' }, close: { title: '使用者關門', initiator: 'user' } },
	states: { closed: { narrative: '門是關的' }, opened: { narrative: '門是開的' } },
}
const door = () => elementsOf(DOOR)

/** 合成：member、狀態、事件同名（`merge`），範圍分開算（11 §7.2）。 */
const SAME_NAMES = {
	subject: { title: '同名', summary: '不同範圍可以同名' },
	model: {
		kind: 'composition',
		id: 'sameNames',
		defs: {
			attempt: { kind: 'fsm', id: 'attempt', initial: 'idle', states: { idle: { on: { merge: 'merge' } }, merge: { on: { finish: 'idle' } } } },
			flag: { kind: 'fsm', id: 'flag', initial: 'idle', states: { idle: { on: { merge: 'idle' } } } },
		},
		members: { merge: 'attempt', other: 'flag' },
		events: { merge: [{ member: 'merge', event: 'merge' }, { member: 'other', event: 'merge' }], finish: [{ member: 'merge', event: 'finish' }] },
	},
	events: { merge: { title: '開始 merge', initiator: 'user' } },
	states: { 'merge=idle': { narrative: '沒有 merge' }, 'merge=merge': { narrative: '正在 merge', transient: true }, 'other=idle': { narrative: '旗標' } },
	fold: { member: 'merge', merge: { merge: 'idle' } },
}

/** 兩層巢狀的合成（D256）：最上層的 member `top`、`outer`；`outer` 是合成 mid，裡面有 `flag` 和 `inner`（合成 leaf，member `gate`）。 */
const NESTED = {
	subject: { title: '巢狀', summary: '兩層合成' },
	model: {
		kind: 'composition',
		id: 'nested',
		defs: {
			toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } },
			gate: { kind: 'fsm', id: 'gate', initial: 'shut', states: { shut: { on: { knock: 'open' } }, open: { on: { knock: 'shut' } } } },
			midToggle: { kind: 'fsm', id: 'midToggle', initial: 'x', states: { x: { on: { flip: 'y' } }, y: { on: { flip: 'x' } } } },
			leaf: { kind: 'composition', id: 'leaf', members: { gate: 'gate' }, events: { knock: [{ member: 'gate', event: 'knock' }] } },
			mid: { kind: 'composition', id: 'mid', members: { flag: 'midToggle', inner: 'leaf' }, events: { pulse: [{ member: 'flag', event: 'flip' }], knock: [{ member: 'inner', event: 'knock' }] } },
		},
		members: { top: 'toggle', outer: 'mid' },
		events: { flip: [{ member: 'top', event: 'flip' }], pulse: [{ member: 'outer', event: 'pulse' }], knock: [{ member: 'outer', event: 'knock' }] },
	},
	events: { knock: { title: '敲門', initiator: 'user' } },
	states: { 'top=on': { narrative: '開著' }, 'outer.flag=x': { narrative: '旗標是 x' }, 'outer.inner.gate=open': { narrative: '門開了' } },
	fold: { member: 'outer.inner.gate', merge: { open: 'shut' } },
}

/** 12 個兩態 member 排成一圈，每個公開事件同時切換相鄰兩個（彼此耦合，bedrock 不能分解），可達狀態 2^11 = 2048 個以上。 */
function ring(size: number): LifecycleElements {
	const members: Record<string, string> = {}
	const events: Record<string, unknown> = {}
	for (let index = 0; index < size; index++) members[`m${index}`] = 'toggle'
	for (let index = 0; index < size; index++) events[`e${index}`] = [{ member: `m${index}`, event: 'flip' }, { member: `m${(index + 1) % size}`, event: 'flip' }]
	return elementsOf({
		subject: { title: '環', summary: '耦合的切換' },
		model: { kind: 'composition', id: 'ring', defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } }, members, events },
		events: Object.fromEntries(Object.keys(events).map(event => [event, { title: `切換 ${event}`, initiator: 'user' }])),
		// 共用的 FSM 每條 member 路徑的敘述都一樣（D350）。
		states: Object.fromEntries(Object.keys(members).flatMap(member => [[`${member}=off`, { narrative: '關' }], [`${member}=on`, { narrative: '開' }]])),
	})
}

describe('the element format and write-time refusals (11 §7.2, §2, F-04b (1))', () => {
	it('accepts the converted spike models, a model whose member, state and event share a key, and nested compositions', () => {
		for (const name of ['slice-a-final', 'slice-a-pre-d218', 'slice-a-pre-d219', 'slice-c-forced-empty'])
			expect(lifecycleModelRefusals(importFixture(name)), name).toEqual([])
		expect(lifecycleModelRefusals(elementsOf(SAME_NAMES))).toEqual([])
		expect(lifecycleModelRefusals(elementsOf(NESTED))).toEqual([])
		expect(lifecycleModelRefusals(door())).toEqual([])
	})

	it('refuses a model that define() rejects, at the element in the stored format; and the same-resource errors before compiling', () => {
		const data = mutable(door())
		const ids = lifecycleIds(door())
		const root = data.machines[data.root as string]!
		// 終點狀態沒有出路：define() 的 dead end 只是 warning；一個轉換回到不存在的狀態，是同一個資源的錯誤。
		root.states![ids.state('opened').state]!.on = { [ids.event('close')]: 'nowhere' }
		expect(codes(lifecycleModelRefusals(data))).toEqual([['lifecycle.unknown_state', `/machines/${data.root as string}/states/${ids.state('opened').state}/on/${ids.event('close')}`]])
		// assertion 沒有 necessary：寫入拒絕（D323）。
		const assertion = mutable(importFixture('slice-a-final'))
		const assertionRoot = assertion.machines[assertion.root as string]!
		const [assertionId] = Object.keys(assertionRoot.assertions!)
		delete assertionRoot.assertions![assertionId!]!.necessary
		expect(codes(lifecycleModelRefusals(assertion))).toEqual([['semantic.required', `/machines/${assertion.root as string}/assertions/${assertionId}/necessary`]])
		// 說明和旗標寫在 member 內部的事件上：拒絕（11 §7.2〔推得：D323〕）。
		const inner = mutable(elementsOf(SAME_NAMES))
		const attempt = lifecycleIds(elementsOf(SAME_NAMES)).machine('attempt')
		const innerEvent = Object.keys(inner.machines[attempt]!.events!)[0]!
		inner.machines[attempt]!.events![innerEvent]!.title = '內部事件'
		expect(codes(lifecycleModelRefusals(inner))).toEqual([['lifecycle.wording_not_public', `/machines/${attempt}/events/${innerEvent}/title`]])
	})

	it('refuses the same errors on every write path: the storage engine and the batch write, keeping nothing', async () => {
		const engine = await openEngine()
		const data = mutable(door())
		const ids = lifecycleIds(door())
		data.machines[data.root as string]!.states![ids.state('opened').state]!.key = 'Opened'
		const direct = await refusal(engine.collection('lifecycle').create(data as never), SemanticValidationError)
		expect(direct).toMatchObject({ resource: { kind: 'lifecycle' } })
		expect(codes(direct.diagnostics)).toEqual([['lifecycle.invalid_name', `/machines/${data.root as string}/states/${ids.state('opened').state}/key`]])
		// 批次寫入的位置是 key 檢視裡的位置。
		const view = keyViewOf(DOOR) as { machines: { door: { states: Record<string, unknown> } } }
		view.machines.door.states.Opened = view.machines.door.states.opened
		delete view.machines.door.states.opened
		const batch = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'feature', data: { title: 'F', summary: 'S' } }, { op: 'create', kind: 'lifecycle', data: view }] }), SemanticBatchError)
		expect(batch).toMatchObject({ code: 'semantic.invalid_node' })
		expect(codes(batch.diagnostics)).toEqual(expect.arrayContaining([['lifecycle.invalid_name', '/operations/1/data/machines/door/states/Opened']]))
		expect(await engine.collection('lifecycle').ids()).toEqual([])
		expect(await engine.collection('feature').ids()).toEqual([])
	})

	it('registers the collection at semantic/lifecycles in the semantic category (20 §2, D243)', () => {
		expect(LIFECYCLE_COLLECTION).toMatchObject({ kind: 'lifecycle', directory: 'semantic/lifecycles' })
		expect(PRODUCT_RESOURCE_COLLECTIONS).toContain(LIFECYCLE_COLLECTION)
		expect(categoryOfResource('lifecycle')).toBe('semantic')
	})
})

describe('the behavior digest (18 §2.1, 11 §7.2, D323, D339)', () => {
	it('stays the same when only keys and wording change, and changes with flags, structure and IDs', () => {
		const data = importFixture('slice-a-final')
		const before = checkLifecycle(data).digest
		expect(before).toMatch(/^sha256:[0-9a-f]{64}$/u)
		expect(before).toBe(lifecycleElementsDigest(data))
		const reworded = mutable(data)
		reworded.subject = { title: '另一個標題', summary: '另一段摘要' }
		reworded.notes = '備註'
		const root = reworded.machines[reworded.root as string]!
		for (const event of Object.values(root.events!)) event.title = '改過的用語'
		for (const [index, machine] of Object.values(reworded.machines).entries()) (machine as Record<string, unknown>).key = `renamed${index}`
		expect(checkLifecycle(reworded).digest).toBe(before)
		const flagged = mutable(data)
		const write = Object.values(flagged.machines[flagged.root as string]!.events!).find(event => event.key === 'write')!
		write.initiator = 'service'
		expect(checkLifecycle(flagged).digest).not.toBe(before)
	})
})

describe('model checks as advisory diagnostics (11 §7.4, D241)', () => {
	it('passes the final slice A model with every assertion verified; the only findings are the integration-layer lints shared by slice A', () => {
		const doc = importFixture('slice-a-final')
		const check = checkLifecycle(doc)
		expect(check).toMatchObject({ status: 'complete', assertions: { status: 'pass' } })
		expect(codes(check.findings)).toEqual(sliceALints(doc))
		expect(check.assertions!.results).toHaveLength(13)
		// 訊息用元素的 key，不是編譯名稱。
		expect(check.findings.map(item => item.message).join('\n')).not.toMatch(/x[0-9a-f]{32}/u)
		expect(check.findings[0]!.message).toContain('merge=fetching')
	})

	it('reports the dead end of the pre-D218 variant as a define() warning and its failed exploratory assertion as information (exit condition 3)', () => {
		const doc = importFixture('slice-a-pre-d218')
		const check = checkLifecycle(doc)
		expect(check.status).toBe('complete')
		const lifted = lifecycleIds(doc).assertion('claimCanBeLifted')
		expect(codes(check.findings)).toEqual([['lifecycle.define_warning', `/machines/${lifecycleIds(doc).machine('claim')}`], ['lifecycle.assertion_failed', `/machines/${doc.root}/assertions/${lifted}`], ...sliceALints(doc)])
		expect(check.findings[0]).toMatchObject({ level: 'advisory', kind: 'unfinished', message: expect.stringContaining('DEAD_END_STATE') })
		expect(check.findings[1]).toMatchObject({ kind: 'information', assertion: lifted, message: expect.stringContaining('assertion claimCanBeLifted fails') })
	})

	it('reports the failed escapeHatch assertion of the pre-D219 variant; marked necessary, the failure is a known contradiction (D265, D323)', () => {
		const doc = importFixture('slice-a-pre-d219')
		const escape = lifecycleIds(doc).assertion('escapeHatch')
		const check = checkLifecycle(doc)
		expect(codes(check.findings)).toEqual([['lifecycle.assertion_failed', `/machines/${doc.root}/assertions/${escape}`], ...sliceALints(doc)])
		expect(check.findings[0]).toMatchObject({ kind: 'information', assertion: escape, message: expect.stringContaining('pushOutcomeUnknown') })
		const necessary = mutable(doc)
		necessary.machines[necessary.root as string]!.assertions![escape]!.necessary = true
		expect(checkLifecycle(necessary).findings[0]).toMatchObject({ code: 'lifecycle.assertion_failed', kind: 'knownContradiction' })
		expect(checkLifecycle(importFixture('slice-a-final')).assertions!.results.find(result => result.path.at(-1)?.endsWith(lifecycleIds(importFixture('slice-a-final')).assertion('escapeHatch').replaceAll('-', '')))).toMatchObject({ status: 'pass' })
	})

	it('reports the empty state machine\'s dead end from define(), followed by the integration-layer lints (P1-19)', () => {
		expect(checkLifecycle(importFixture('slice-c-forced-empty')).findings.map(item => item.code)).toEqual(['lifecycle.define_warning', 'lifecycle.state_wording_missing', 'lifecycle.empty_state_machine'])
	})

	it('reports a model over the define() budget as check incomplete, without refusing it (11 §7.2)', { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
		const data = ring(12)
		expect(lifecycleModelRefusals(data)).toEqual([])
		const check = checkLifecycle(data)
		expect(check.status).toBe('incomplete')
		expect(codes(check.findings)).toEqual([['lifecycle.check_incomplete', `/machines/${data.root}`]])
		expect(check.assertions).toBeUndefined()
		expect(checkLifecycle(data, { define: { maxWork: 10_000_000, maxSnapshots: 50_000, maxTransitions: 250_000 } }).status).toBe('complete')
		expect(checkLifecycle(ring(8)).status).toBe('complete')
	})

	// 驗收依據（D421）：Lifecycle 的工作量上限是平台設定，預設 4,000,000；超過時的訊息寫出是哪一個設定和現在的值。ring(12) 在 1,000,000 之下做不完
	// （上一個測試），預設之下做得完。
	it('finishes under the default work limit what the old limit could not, and names the setting when the limit is reached (D421)', { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
		const data = ring(12)
		const limited = checkLifecycle(data)
		expect(limited.status).toBe('incomplete')
		expect(limited.findings[0]!.message).toContain('the limit is SPECDESK_LIFECYCLE_WORK_LIMIT, now 1000000')
		setCheckLimits(undefined)
		expect(checkLifecycle(data).status).toBe('complete')
		// 呼叫端自己指定上限時（測試）不提設定。
		expect(checkLifecycle(data, { define: { maxWork: 1_000_000 } }).findings[0]!.message).not.toContain('SPECDESK_LIFECYCLE_WORK_LIMIT')
		// assertion 的預算用完時也寫出設定。
		setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: 10_000 })
		const doc = importFixture('slice-a-final')
		const assertions = checkLifecycle(doc)
		expect(assertions.findings.find(item => item.code === 'lifecycle.check_incomplete')?.message).toContain('the limit is SPECDESK_LIFECYCLE_WORK_LIMIT, now 10000')
	})

	it('reports assertions over their budget as check incomplete', () => {
		const doc = importFixture('slice-a-final')
		const check = checkLifecycle(doc, { assertions: { maxWork: 1_000 } })
		expect(check.status).toBe('incomplete')
		expect(codes(check.findings)).toEqual([['lifecycle.check_incomplete', `/machines/${doc.root}`], ...sliceALints(doc)])
		expect(check.findings[0]).toMatchObject({ kind: 'checkIncomplete', message: expect.stringContaining('13 assertion(s) not verified') })
	})

	it('refuses a model whose budget runs out before it compiles, keeps one that runs out while exploring (11 §7.2)', async () => {
		const workspace = { kinds: [], read: async () => undefined, ids: async () => [], stored: async () => undefined, isAsset: async () => false }
		const validate = (data: unknown, limits?: Parameters<typeof lifecycleValidator>[0]) => (async () => lifecycleValidator(limits)({ id: 'x', data: data as never, workspace }))()
		const doc = importFixture('slice-a-final')
		const early = await refusal(validate(doc, { define: { maxWork: 10 } }), SemanticValidationError)
		expect(codes(early.diagnostics)).toEqual([['lifecycle.model_unverified', `/machines/${doc.root}`]])
		await validate(ring(12))
	})
})

describe('storing Lifecycles through the batch write: the key view (24 §1, 11 §7.2, D342)', () => {
	it('creates a Lifecycle from the key view, stores the element format, and reads it back as the key view with ids', async () => {
		const engine = await openEngine()
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:d', data: keyViewOf(DOOR) }] })
		const id = written.aliases['tmp:d']!
		expect(written.diagnostics).toEqual([])
		const stored = (await engine.collection('lifecycle').read(id))!.data as unknown as LifecycleElements
		expect(stored.machines[stored.root]!.key).toBe('door')
		const view = (await readSemanticNodeById(engine, id)).view!
		expect(view.node.data).toEqual(lifecycleKeyView(stored))
		expect(withoutIds(view.node.data)).toEqual(keyViewOf(DOOR))
		expect(view.lifecycle!.digest).toBe(lifecycleElementsDigest(stored))
	})

	it('keeps element IDs on a whole replace by id and by key: renaming a key with id keeps the ID (D342)', async () => {
		const engine = await openEngine()
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:d', data: keyViewOf(DOOR) }] })
		const id = written.aliases['tmp:d']!
		const before = (await engine.collection('lifecycle').read(id))!.data as unknown as LifecycleElements
		const read = (await readSemanticNodeById(engine, id)).view!.node.data as { machines: { door: { states: Record<string, { id: string }> } } }
		// `closed` 帶著 id 改成 `shut`；其他元素不帶 id，照 key 沿用。
		const next = withoutIds(read) as { machines: { door: { states: Record<string, unknown>; initial: string; events: Record<string, unknown> } } }
		next.machines.door.states.shut = { ...next.machines.door.states.closed as object, id: read.machines.door.states.closed!.id }
		delete next.machines.door.states.closed
		next.machines.door.initial = 'shut'
		;(next.machines.door.states.opened as { on: Record<string, string> }).on.close = 'shut'
		await applySemanticBatch(engine, { operations: [{ op: 'update', id, data: next }], expectedRevisions: { [id]: written.resources[0]!.revision } })
		const after = (await engine.collection('lifecycle').read(id))!.data as unknown as LifecycleElements
		expect(Object.keys((after.machines[after.root] as LifecycleFsmElement).states).sort()).toEqual(Object.keys((before.machines[before.root] as LifecycleFsmElement).states).sort())
		expect(lifecycleIds(after).state('shut').state).toBe(lifecycleIds(before).state('closed').state)
		expect(lifecycleElementsDigest(after)).toBe(lifecycleElementsDigest(before))
	})

	it('creates a Lifecycle with an alias that a decision table in the same batch names by member and state keys, and resolves the member\'s states (24 §1, 11 §8)', async () => {
		const engine = await openEngine()
		// W-03e 的 key 檢視：Lifecycle 欄寫 member 的 key，`when` 以欄的顯示名稱（member 的 key 路徑）為 key、寫狀態的 key。
		const table = {
			key: 'canWrite',
			inputs: [{ lifecycleId: 'tmp:cs', member: ['lifecycle'] }],
			outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }],
			hitPolicy: 'first',
			rules: [{ key: 'open', when: { lifecycle: 'open' }, then: { allowed: 'yes' } }, { key: 'rest', then: { allowed: 'no' } }],
		}
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '變更集', summary: '寫入' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '開啟時才能寫', decisionTable: table } },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:cs', data: keyViewOf(readLegacyFixture('slice-a-pre-d218')) },
		] })
		const id = written.aliases['tmp:cs']!
		expect(written.resources.map(item => [item.kind, item.action])).toEqual([['feature', 'create'], ['rule', 'create'], ['lifecycle', 'create']])
		expect(written.diagnostics.map(item => [item.code, item.level, item.resource.id])).toEqual([['lifecycle.define_warning', 'advisory', id], ['lifecycle.assertion_failed', 'advisory', id], ['lifecycle.single_outcome_step', 'advisory', id], ['lifecycle.single_outcome_step', 'advisory', id], ['lifecycle.user_cannot_finish', 'advisory', id]])
		const lifecycle = (await engine.collection('lifecycle').read(id))!.data as unknown as LifecycleElements
		const rule = (await engine.collection('rule').read(written.aliases['tmp:r']!))!
		const stored = rule.data.decisionTable as { inputs: { id: string; source: { lifecycleId: string; member: string[] } }[]; rules: { when?: Record<string, string> }[] }
		const ids = lifecycleIds(lifecycle)
		expect(stored.inputs[0]!.source).toEqual({ lifecycleId: id, member: ids.member(['lifecycle']) })
		expect(stored.rules[0]!.when).toEqual({ [stored.inputs[0]!.id]: ids.state('open', ['lifecycle']).state })
		const report = (await readDecisionTableReport(engine, rule.id))!
		expect(report.findings.filter(item => item.level !== 'advisory')).toEqual([])
		expect(report.analysis).toBeDefined()
	})

	it('updates with the expected revision, refuses an update without it, and soft-deletes and restores a Lifecycle (D58)', async () => {
		const engine = await openEngine()
		const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:d', data: keyViewOf(DOOR) }] })
		const id = created.aliases['tmp:d']!
		const revision = created.resources[0]!.revision
		const reworded = { ...keyViewOf(DOOR), subject: { title: '大門', summary: '開和關' } }
		const missing = await refusal(applySemanticBatch(engine, { operations: [{ op: 'update', id, data: reworded }] }), SemanticBatchError)
		expect(missing).toMatchObject({ code: 'semantic.revision_conflict', diagnostics: [expect.objectContaining({ code: 'semantic.expected_revision_required' })] })
		const updated = await applySemanticBatch(engine, { operations: [{ op: 'update', id, data: reworded }], expectedRevisions: { [id]: revision } })
		expect(updated.resources).toEqual([expect.objectContaining({ kind: 'lifecycle', id, action: 'update' })])
		// 和原本相同的內容（照 key 沿用全部 ID）不產生寫入。
		const same = await applySemanticBatch(engine, { operations: [{ op: 'update', id, data: reworded }], expectedRevisions: { [id]: updated.resources[0]!.revision } })
		expect(same).toMatchObject({ resources: [], diagnostics: [] })
		const deleted = await applySemanticBatch(engine, { operations: [{ op: 'delete', id }], expectedRevisions: { [id]: updated.resources[0]!.revision } })
		expect((await engine.collection('lifecycle').read(id))!.deleted).toBe(true)
		await applySemanticBatch(engine, { operations: [{ op: 'restore', id }], expectedRevisions: { [id]: deleted.resources[0]!.revision } })
		for (const operation of [{ op: 'move', id, to: id }, { op: 'relate', id, relation: 'motivates', add: [id] }] as const) {
			const refused = await refusal(applySemanticBatch(engine, { operations: [operation] } as SemanticBatchInput), SemanticBatchError)
			expect(refused.code, operation.op).toBe('semantic.invalid_batch')
		}
		// Story 的 motivates 指向 Lifecycle：種類不對是 B 級，寫入不擋，validate 報（21 §4，D472）。
		const related = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'story', alias: 'tmp:s', data: { title: 'S', actor: 'a', goal: 'g', value: 'v', motivates: [id] } }] })
		expect((await validate(engine)).filter(item => item.code === 'validation.target_kind').map(item => [item.node, item.path, item.level])).toEqual([[related.aliases['tmp:s'], '/motivates/0', 'error']])
	})

	it('refuses a batch that changes more Lifecycles than the cap before checking any of them, and accepts one at the cap', async () => {
		const engine = await openEngine()
		const creates = (count: number) => Array.from({ length: count }, (_, index) => ({ op: 'create' as const, kind: 'lifecycle' as const, alias: `tmp:l${index}`, data: keyViewOf(DOOR) }))
		const refused = await refusal(applySemanticBatch(engine, { operations: creates(MAX_SEMANTIC_BATCH_LIFECYCLES + 1) }), SemanticBatchError)
		expect(codes(refused.diagnostics)).toEqual([['semantic.batch_too_many_lifecycles', '/operations']])
		expect(await engine.collection('lifecycle').ids()).toEqual([])
		const written = await applySemanticBatch(engine, { operations: creates(MAX_SEMANTIC_BATCH_LIFECYCLES) })
		expect(written.resources).toHaveLength(MAX_SEMANTIC_BATCH_LIFECYCLES)
	})

	it('writes a model over the check budget and reports check incomplete in the response (11 §7.2)', async () => {
		const engine = await openEngine()
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:r', data: withoutIds(lifecycleKeyView(ring(12))) as Record<string, unknown> }] })
		expect(written.resources).toHaveLength(1)
		expect(written.diagnostics.map(item => [item.code, item.resource.id])).toEqual([['lifecycle.check_incomplete', written.aliases['tmp:r']]])
	})

	it('runs define() once per new model in a batch: the write-time check and the response share the cache', async () => {
		const engine = await openEngine()
		const doors = Array.from({ length: 5 }, (_, index) => ({ ...keyViewOf({ ...DOOR, model: { ...DOOR.model, states: { ...DOOR.model.states, [`extra${index}x${Date.now()}`]: { on: { open: 'closed' } } } } }) }))
		const calls = vi.mocked(defineLifecycle).mock.calls.length
		await applySemanticBatch(engine, { operations: doors.map((data, index) => ({ op: 'create' as const, kind: 'lifecycle' as const, alias: `tmp:d${index}`, data })) })
		// 每一份新的模型只跑一次 defineLifecycle()；批次寫入事先換 key 檢視、解析引用時會編譯，但不跑 define()。
		expect(vi.mocked(defineLifecycle).mock.calls.length - calls).toBe(5)
	})

	it('accepts Lifecycle operations and kinds in the MCP and HTTP input schemas', () => {
		expect(semanticBatchSchema.safeParse({ operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: keyViewOf(DOOR) }] }).success).toBe(true)
		expect(outlineQuerySchema.safeParse({ kinds: ['lifecycle', 'feature'] }).success).toBe(true)
		expect(searchQuerySchema.safeParse({ query: '門', kinds: ['lifecycle'] }).success).toBe(true)
	})
})

describe('reading Lifecycles (24 §1, D58)', () => {
	it('reads a Lifecycle by ID with its digest and checks, lists it in the outline after the other kinds, and searches its wording', async () => {
		const engine = await openEngine()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門的規則', summary: 's' } },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:a', data: keyViewOf(readLegacyFixture('slice-a-pre-d219')) },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:d', data: keyViewOf(DOOR) },
		] })
		const id = written.aliases['tmp:a']!
		const view = (await readSemanticNodeById(engine, id)).view!
		expect(view).toMatchObject({ node: { kind: 'lifecycle', id, deleted: false }, resource: { kind: 'lifecycle', id, title: '變更集' }, diagnostics: [] })
		expect(view.lifecycle!.findings.map(item => item.code)).toEqual(['lifecycle.assertion_failed', 'lifecycle.single_outcome_step', 'lifecycle.single_outcome_step', 'lifecycle.user_cannot_finish'])
		const outline = await semanticOutline(engine)
		expect(outline.entries.map(entry => entry.kind)).toEqual(['feature', 'lifecycle', 'lifecycle'])
		const search = await searchSemanticNodes(engine, { query: '門' })
		expect(search.matches.map(match => [match.kind, match.label])).toEqual([['feature', '門的規則'], ['lifecycle', '門']])
		const doorId = written.aliases['tmp:d']!
		const stored = (await engine.collection('lifecycle').read(doorId))!.data as unknown as LifecycleElements
		// 搜尋的 fields 是 key 檢視的名稱位置（D353）。
		const root = `/machines/${stored.machines[stored.root]!.key}`
		expect([...search.matches[1]!.fields].sort()).toEqual(['/subject/title', `${root}/events/close/title`, `${root}/events/open/title`, `${root}/states/closed/narrative`, `${root}/states/opened/narrative`].sort())
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: doorId }], expectedRevisions: { [doorId]: written.resources[2]!.revision } })
		expect((await semanticOutline(engine, { kinds: ['lifecycle'] })).entries.map(entry => entry.id)).toEqual([id])
		expect((await searchSemanticNodes(engine, { query: '門', kinds: ['lifecycle'] })).matches).toEqual([])
		expect((await readSemanticNodeById(engine, doorId)).view).toMatchObject({ node: { kind: 'lifecycle', deleted: true } })
	})

	it('computes the views on the ID-named compilation and shows keys; the config view compiles with keys (11 §7.5, D337)', async () => {
		const engine = await openEngine()
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:s', data: keyViewOf(SAME_NAMES) }] })
		const view = (await readSemanticNodeById(engine, written.aliases['tmp:s']!, { lifecycleViews: ['diagrams', 'folded', 'enabled', 'config'] })).view!
		expect(JSON.stringify(view.lifecycleViews)).not.toMatch(/x[0-9a-f]{32}/u)
		expect(view.lifecycleViews!.diagrams!.members.map(member => member.member).sort()).toEqual(['merge', 'other'])
		expect(view.lifecycleViews!.config).toMatchObject({ kind: 'composition', id: 'sameNames', members: { merge: 'attempt', other: 'flag' } })
	})

	it('reports a Lifecycle edited around the service as invalid when read, and skips an unreadable file in listings', async () => {
		const project = await makeStorageProject(cleanup)
		const engine = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:d', data: keyViewOf(DOOR) }, { op: 'create', kind: 'lifecycle', alias: 'tmp:e', data: keyViewOf(DOOR) }] })
		const path = (alias: string) => join(project.repo, '.specdesk', 'semantic', 'lifecycles', `${written.aliases[alias]}.json`)
		// 舊格式（Config 加外殼）的檔案：新程式當成讀不懂的內容（F-00 設計提案 §8）。
		await writeFile(path('tmp:d'), `${JSON.stringify({ id: written.aliases['tmp:d'], ...DOOR })}\n`)
		const view = (await readSemanticNodeById(engine, written.aliases['tmp:d']!)).view!
		expect(view.diagnostics.map(item => item.code)).toContain('semantic.required')
		expect(view.lifecycle).toMatchObject({ status: 'invalid' })
		await writeFile(path('tmp:e'), '{ not json')
		const outline = await semanticOutline(engine, { kinds: ['lifecycle'] })
		expect(outline.entries.map(entry => entry.id)).toEqual([written.aliases['tmp:d']])
		expect(outline.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.unreadable_resource', path: `semantic/lifecycles/${written.aliases['tmp:e']}.json` })])
	})
})

describe('the Lifecycle domain resolver for decision tables (11 §8, 21 §2, D110)', () => {
	it('resolves the states of the FSM a member path leads to, a single FSM\'s states, and reports missing Lifecycles and members', async () => {
		const engine = await openEngine()
		const sliceA = importFixture('slice-a-final')
		const doorDoc = door()
		const nestedDoc = elementsOf(NESTED)
		const cs = (await engine.collection('lifecycle').create(sliceA as never)).id
		const doorId = (await engine.collection('lifecycle').create(doorDoc as never)).id
		const nestedId = (await engine.collection('lifecycle').create(nestedDoc as never)).id
		const resolve = lifecycleDomainResolver(engine)
		const a = lifecycleIds(sliceA)
		const lifecycleFsm = sliceA.machines[a.machine('lifecycle')] as LifecycleFsmElement
		expect(await resolve({ lifecycleId: cs, member: a.member(['lifecycle']) })).toMatchObject({ status: 'found', deleted: false, states: Object.keys(lifecycleFsm.states) })
		expect(await resolve({ lifecycleId: cs, member: [a.machine('lifecycle')] })).toMatchObject({ status: 'member_missing', deleted: false })
		expect(await resolve({ lifecycleId: cs })).toMatchObject({ status: 'member_missing', deleted: false })
		const d = lifecycleIds(doorDoc)
		expect(await resolve({ lifecycleId: doorId })).toMatchObject({ status: 'found', deleted: false, states: [d.state('closed').state, d.state('opened').state] })
		expect(await resolve({ lifecycleId: doorId, member: [d.event('open')] })).toMatchObject({ status: 'member_missing', deleted: false })
		const n = lifecycleIds(nestedDoc)
		expect(await resolve({ lifecycleId: nestedId, member: n.member(['outer', 'inner', 'gate']) })).toMatchObject({ status: 'found', states: [n.state('shut', ['outer', 'inner', 'gate']).state, n.state('open', ['outer', 'inner', 'gate']).state] })
		for (const member of [['outer'], ['outer', 'inner']]) expect(await resolve({ lifecycleId: nestedId, member: n.member(member) }), member.join('.')).toMatchObject({ status: 'member_missing', deleted: false })
		expect(await resolve({ lifecycleId: '019ae000-0000-7000-8000-00000000ffff' })).toEqual({ status: 'lifecycle_missing' })
		// 訊息顯示狀態的 key。
		const found = await resolve({ lifecycleId: doorId })
		expect(found.status === 'found' && found.label?.(d.state('closed').state)).toBe('closed')
	})

	it('turns a state the decision table names but the Lifecycle lacks into a missing target, and a deleted Lifecycle into a deleted target (D110)', async () => {
		const engine = await openEngine()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:d', data: keyViewOf(DOOR) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 's' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '只有關著的門能開', decisionTable: {
				key: 'openDoor',
				inputs: [{ lifecycleId: 'tmp:d' }],
				outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }],
				hitPolicy: 'unique',
				// 不存在的狀態寫 ID（寫 key 會在寫入時解析不到）：照 D110 寫入成功。
				rules: [{ key: 'closed', when: { door: 'closed' }, then: { allowed: 'yes' } }, { key: 'ajar', when: { door: '019ae000-0000-7000-8000-00000000aaaa' }, then: { allowed: 'no' } }],
			} } },
		] })
		const ruleId = written.aliases['tmp:r']!
		const doorId = written.aliases['tmp:d']!
		const findings = (await readDecisionTableReport(engine, ruleId))!.findings
		const column = ((await engine.collection('rule').read(ruleId))!.data.decisionTable as { inputs: { id: string }[] }).inputs[0]!.id
		expect(findings.filter(item => item.level === 'error').map(item => [item.code, item.path])).toEqual([['decision_table.state_missing', `/decisionTable/rules/1/when/${column}`]])
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: doorId }], expectedRevisions: { [doorId]: written.resources.find(item => item.id === doorId)!.revision } })
		const after = (await readDecisionTableReport(engine, ruleId))!.findings
		expect(after.map(item => [item.level, item.code])).toEqual(expect.arrayContaining([['warning', 'decision_table.lifecycle_deleted'], ['warning', 'decision_table.state_missing']]))
		expect(after.filter(item => item.level === 'error')).toEqual([])
	})

	it('refuses a key that does not resolve in the batch, before writing anything (11 §7.3〔推得：D323〕)', async () => {
		const engine = await openEngine()
		const refused = await refusal(applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:d', data: keyViewOf(DOOR) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 's' } },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '只有關著的門能開', decisionTable: {
				key: 'openDoor',
				inputs: [{ lifecycleId: 'tmp:d' }],
				outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }],
				hitPolicy: 'unique',
				rules: [{ key: 'ajar', when: { door: 'ajar' }, then: { allowed: 'no' } }],
			} } },
		] }), SemanticBatchError)
		expect(codes(refused.diagnostics)).toEqual([['semantic.decision_table_ref_unresolved', '/operations/2/data/decisionTable/rules/0/when/door']])
		expect(await engine.collection('lifecycle').ids()).toEqual([])
	})
})
