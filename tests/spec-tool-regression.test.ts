import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator, isUuidV7 } from '../src/domain/uuid-v7'
import type { FileNativePersistence } from '../src/persistence'
import { buildDerivedIndex, clearDerivedIndexCache, type DerivedIndex, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { clearSnapshotDigestCache, engineSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge, validateDerivedIndex } from '../src/platform/derived-index/validate'
import { applySemanticBatch, SemanticBatchError, type SemanticBatchInput, type SemanticOperation } from '../src/platform/semantic/batch'
import { exportGherkin } from '../src/platform/semantic/gherkin'
import { readSemanticNode, rulesOf } from '../src/platform/semantic/nodes'
import { readSemanticNodeById, searchSemanticNodes, semanticOutline } from '../src/platform/semantic/reads'
import { semanticBatchSchema } from '../src/server/semantic-http'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { listFiles, makeStorageProject } from './support/storage-project'

// 驗收依據（P1-02，docs/plan/phase-1.md 結束條件 1、D113、D335）：spec-tool c153b6b `src/v1/*.unit.test.ts` 的每個測試案例在
// tests/spec-tool-regression.md 的對照表都有一列；標「保留」或「改寫」的案例在這個檔案各有一個同代號的測試，打 specdesk
// 的寫入介面（批次寫入 `applySemanticBatch`，MCP 的 `write_semantic_nodes` 就是它）和讀取介面（用 ID 讀、大綱、搜尋、反向索引、
// validate、Gherkin 匯出）。測的是「spec-tool 的使用情境在 specdesk 做得到什麼」，斷言照 RFC，不照 spec-tool 的結果（D335）：
// - D153：整個 workspace 一個 revision、repo 根目錄的鎖檔、staging、不保證 crash-atomic 的寫入都不沿用。
// - D58、D110、D250：刪除是軟刪除；關係的目標不存在或已刪除不擋寫入，validate 診斷；種類不對、重複在寫入時拒絕。
// - D321：每條 Rule 一個檔案，帶 `parent` 和 `rank`。D331：Scenario 的步驟是三段，寫不出不合法的順序。
// - D336：Rule 和 Clause 合併，Contract 拿掉；Rule 可以帶 `constrains`（Feature 或 Rule，不能是自己的 Feature）。
// 每個行為更細的邊界在各自的測試檔（對照表的「落點」欄）；這裡一個案例一個情境，最後一個測試檢查對照表和這個檔案一致。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearSnapshotDigestCache()
})

const newId = createUuidV7Generator()

async function open() {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
	return { engine, root: join(project.repo, '.specdesk') }
}

function batch(operations: readonly SemanticOperation[], expectedRevisions?: Record<string, string>): SemanticBatchInput {
	return { operations, ...(expectedRevisions ? { expectedRevisions } : {}) }
}

const write = (engine: FileNativePersistence, operations: readonly SemanticOperation[], expectedRevisions?: Record<string, string>) => applySemanticBatch(engine, batch(operations, expectedRevisions))

async function refusal(promise: Promise<unknown>): Promise<SemanticBatchError> {
	try {
		await promise
	}
	catch (error) {
		if (error instanceof SemanticBatchError) return error
		throw error
	}
	throw new Error('expected a SemanticBatchError')
}

/** 拒絕時的診斷碼（排序、不重複）。 */
const codes = async (promise: Promise<unknown>): Promise<string[]> => [...new Set((await refusal(promise)).diagnostics.map(item => item.code))].sort()

const view = async (engine: FileNativePersistence, id: string) => (await readSemanticNodeById(engine, id)).view

async function revisions(engine: FileNativePersistence, ...ids: string[]): Promise<Record<string, string>> {
	const result: Record<string, string> = {}
	for (const id of ids) {
		const found = await view(engine, id)
		if (!found) throw new Error(`no ${id}`)
		result[id] = found.resource.revision
	}
	return result
}

const indexOf = (engine: FileNativePersistence): Promise<DerivedIndex> => engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))
const validate = async (engine: FileNativePersistence): Promise<readonly ValidationDiagnostic[]> => withoutLifecycleChecks(await validateDerivedIndex(await indexOf(engine)))
const levels = (list: readonly ValidationDiagnostic[]) => list.map(item => [item.level, item.code, item.file]).sort((a, b) => String(a).localeCompare(String(b)))
/** 寫入不擋、validate 報的 B 級（21 §4〔共識：D472〕）：關係的種類不對、`constrains` 指向自己或自己的 Feature。`[level, code, node]`，排過序。 */
const inconsistent = async (engine: FileNativePersistence) => (await validate(engine)).filter(item => ['validation.target_kind', 'semantic.constrains_own_parent', 'semantic.constrains_self'].includes(item.code)).map(item => [item.level, item.code, item.node ?? '']).sort((a, b) => String(a).localeCompare(String(b)))
const order = async (engine: FileNativePersistence, featureId: string) => (await rulesOf(engine, featureId)).map(item => item.id)
const semanticFiles = async (root: string) => {
	const result: Record<string, string> = {}
	for (const file of await listFiles(join(root, 'semantic'))) result[file] = await readFile(join(root, 'semantic', file), 'utf8')
	return result
}

const FEATURE = { title: '變更集', summary: '開、寫、merge' }
const STORY = { title: '撰寫規格', actor: 'PM', goal: '寫下需求', value: '團隊有共同的依據' }
const STEPS = { given: ['已登入'], when: ['送出'], then: ['看到結果'] }

/** Feature A（Rule A1、A2）、Feature B（Rule B1）、一個 Story（motivates A）、一個 Scenario（demonstrates A1 和 A）。 */
async function graph(engine: FileNativePersistence) {
	const { aliases } = await write(engine, [
		{ op: 'create', kind: 'feature', alias: 'tmp:a', data: { title: 'A', summary: 'a' } },
		{ op: 'create', kind: 'rule', alias: 'tmp:a1', data: { parent: 'tmp:a', statement: '甲規則' } },
		{ op: 'create', kind: 'rule', alias: 'tmp:a2', data: { parent: 'tmp:a', statement: '乙規則' } },
		{ op: 'create', kind: 'feature', alias: 'tmp:b', data: { title: 'B', summary: 'b' } },
		{ op: 'create', kind: 'rule', alias: 'tmp:b1', data: { parent: 'tmp:b', statement: '丙規則' } },
		{ op: 'create', kind: 'story', alias: 'tmp:story', data: { ...STORY, motivates: ['tmp:a'] } },
		{ op: 'create', kind: 'scenario', alias: 'tmp:scenario', data: { title: '送出表單', ...STEPS, demonstrates: ['tmp:a1', 'tmp:a'] } },
	])
	return { a: aliases['tmp:a']!, a1: aliases['tmp:a1']!, a2: aliases['tmp:a2']!, b: aliases['tmp:b']!, b1: aliases['tmp:b1']!, story: aliases['tmp:story']!, scenario: aliases['tmp:scenario']! }
}

describe('spec-tool regression: workspace.unit.test.ts', () => {
	it('W1: an initialized Workspace with no semantic content validates clean and reads as empty', async () => {
		const { engine, root } = await open()
		expect(await listFiles(join(root, 'semantic'))).toEqual([])
		expect(await validate(engine)).toEqual([])
		expect(await semanticOutline(engine)).toMatchObject({ entries: [], diagnostics: [] })
	})

	it('W3: IDs are lowercase UUIDv7 assigned by the tool; notes are part of the file, so changing only notes changes that resource\'s revision and no other', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		for (const id of Object.values(g)) expect(isUuidV7(id) && id === id.toLowerCase(), id).toBe(true)
		// 呼叫端不能自己指定新節點的 ID。
		expect(await codes(write(engine, [{ op: 'create', kind: 'feature', data: { ...FEATURE, id: newId() } }]))).toEqual(['semantic.id_assigned_by_caller'])
		const before = await revisions(engine, g.a, g.a1, g.story, g.scenario)
		const result = await write(engine, [{ op: 'update', id: g.a, data: { title: 'A', summary: 'a', notes: '為什麼有這個 Feature' } }], { [g.a]: before[g.a]! })
		expect(result.resources.map(item => item.id)).toEqual([g.a])
		const after = await revisions(engine, g.a, g.a1, g.story, g.scenario)
		expect(after[g.a]).not.toBe(before[g.a])
		expect([after[g.a1], after[g.story], after[g.scenario]]).toEqual([before[g.a1], before[g.story], before[g.scenario]])
	})

	it('W4: a Story may motivate a Feature that does not exist; the write succeeds, validate reports it and blocks the merge, and the reverse index lists only real sources', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		const missing = newId()
		await write(engine, [{ op: 'relate', id: g.story, relation: 'motivates', add: [missing] }], await revisions(engine, g.story))
		const diagnostics = await validate(engine)
		expect(diagnostics.map(item => [item.level, item.code, item.node, item.target])).toEqual([['error', 'validation.target_missing', g.story, missing]])
		expect(blocksMerge(diagnostics)).toHaveLength(1)
		const index = await indexOf(engine)
		expect(index.resolve(missing)).toEqual([])
		expect(index.referencesTo(g.a).filter(item => item.relation === 'motivates').map(item => item.source.id)).toEqual([g.story])
	})

	it('W5: a file in a semantic folder that is not a resource, or that cannot be parsed, is named by validate and by reads without hiding the rest', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		await writeFile(join(root, 'semantic', 'features', 'README.md'), '# not a resource\n')
		const broken = newId()
		await writeFile(join(root, 'semantic', 'stories', `${broken}.json`), '{ not json')
		const diagnostics = await validate(engine)
		expect(levels(diagnostics)).toEqual([
			['error', 'validation.off_layout_file', 'semantic/features/README.md'],
			['error', 'validation.unreadable_resource', `semantic/stories/${broken}.json`],
		])
		const outline = await semanticOutline(engine)
		expect(outline.entries.map(entry => entry.id).sort()).toEqual([g.a, g.b, g.story, g.scenario].sort())
		expect(outline.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.unreadable_resource', path: `semantic/stories/${broken}.json` })])
	})

	it('W6: a field the schema does not know is refused at write time, with nothing written', async () => {
		const { engine, root } = await open()
		expect(await codes(write(engine, [{ op: 'create', kind: 'feature', data: { ...FEATURE, owner: 'pm' } }]))).toEqual(['semantic.unknown_field'])
		expect(await listFiles(join(root, 'semantic'))).toEqual([])
	})

	it('W7: one ID in two collections is reported by validate at each file', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		// 服務不會配出重複的 ID；重複只會來自繞過服務的檔案。
		await writeFile(join(root, 'semantic', 'stories', `${g.a1}.json`), `${JSON.stringify({ id: g.a1, ...STORY, motivates: [g.a] }, null, 2)}\n`)
		const duplicates = (await validate(engine)).filter(item => item.code === 'validation.duplicate_id')
		expect(levels(duplicates)).toEqual([
			['error', 'validation.duplicate_id', `semantic/rules/${g.a1}.json`],
			['error', 'validation.duplicate_id', `semantic/stories/${g.a1}.json`],
		])
	})
})

describe('spec-tool regression: client.unit.test.ts', () => {
	it('C1: creates, reads, updates and soft-deletes a Feature under its own revision; a stale revision is a conflict and an unchanged update writes nothing', async () => {
		const { engine } = await open()
		const created = await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: FEATURE }])
		const id = created.aliases['tmp:f']!
		const first = (await view(engine, id))!
		expect(first).toMatchObject({ node: { kind: 'feature', id, data: FEATURE }, resource: { kind: 'feature', id, deleted: false } })
		const stale = first.resource.revision
		const updated = await write(engine, [{ op: 'update', id, data: { ...FEATURE, title: '變更集（改）' } }], { [id]: stale })
		expect(updated.resources).toEqual([expect.objectContaining({ kind: 'feature', id, action: 'update' })])
		expect(updated.resources[0]!.revision).not.toBe(stale)
		expect(await refusal(write(engine, [{ op: 'update', id, data: FEATURE }], { [id]: stale }))).toMatchObject({ code: 'semantic.revision_conflict' })
		const current = (await revisions(engine, id))[id]!
		// 內容沒有改變：不寫入，revision 不變。
		expect((await write(engine, [{ op: 'update', id, data: { ...FEATURE, title: '變更集（改）' } }], { [id]: current })).resources).toEqual([])
		expect((await revisions(engine, id))[id]).toBe(current)
		await write(engine, [{ op: 'delete', id }], { [id]: current })
		expect((await view(engine, id))!.resource.deleted).toBe(true)
		expect((await semanticOutline(engine)).entries).toEqual([])
		expect((await semanticOutline(engine, { includeDeleted: true })).entries.map(entry => entry.id)).toEqual([id])
	})

	it('C2: an update replaces the semantic fields and keeps the notes it is given, byte for byte', async () => {
		const { engine } = await open()
		const notes = '第一行\n\n- 清單\n  縮排保留\n'
		const { aliases } = await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { ...FEATURE, notes } }])
		const id = aliases['tmp:f']!
		// 工具配發的 `rank` 是位置，`update` 不動它（D460，11 §6「章」）。
		const { rank } = (await readSemanticNode(engine, 'feature', id))!.data
		expect(rank).toEqual(expect.any(String))
		await write(engine, [{ op: 'update', id, data: { title: '新標題', summary: '新摘要', notes } }], await revisions(engine, id))
		expect((await readSemanticNode(engine, 'feature', id))!.data).toEqual({ title: '新標題', summary: '新摘要', notes, rank })
	})

	it('C3: a Story motivates one or more Features; the reverse index answers who motivates a Feature, follows relation edits and drops a deleted Story from live reads', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		const incoming = async (id: string) => (await indexOf(engine)).referencesTo(id).filter(item => item.relation === 'motivates').map(item => item.source.id)
		expect(await incoming(g.a)).toEqual([g.story])
		expect(await incoming(g.b)).toEqual([])
		await write(engine, [{ op: 'relate', id: g.story, relation: 'motivates', add: [g.b], remove: [g.a] }], await revisions(engine, g.story))
		expect(await incoming(g.a)).toEqual([])
		expect(await incoming(g.b)).toEqual([g.story])
		expect((await indexOf(engine)).referencesFrom(g.story).map(item => [item.relation, item.target])).toEqual([['motivates', g.b]])
		// 至少一個目標：拿掉最後一個拒絕。
		expect(await refusal(write(engine, [{ op: 'relate', id: g.story, relation: 'motivates', remove: [g.b] }], await revisions(engine, g.story)))).toMatchObject({ code: 'semantic.invalid_node' })
		await write(engine, [{ op: 'delete', id: g.story }], await revisions(engine, g.story))
		expect((await indexOf(engine)).referencesTo(g.b).filter(item => item.relation === 'motivates').map(item => item.source.deleted)).toEqual([true])
		expect(await validate(engine)).toEqual([])
	})

	it('C4: duplicate or empty relations and unknown request fields are refused at write time; a target of the wrong kind is written and blocks the merge through validate (D472)', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		const before = await semanticFiles(root)
		const story = (motivates: unknown) => write(engine, [{ op: 'create', kind: 'story', data: { ...STORY, motivates } }])
		expect(await codes(story([g.a, g.a]))).toEqual(['semantic.duplicate_relation'])
		expect(await codes(story([]))).toEqual(['semantic.required'])
		expect(await codes(write(engine, [{ op: 'create', kind: 'story', data: { ...STORY, motivates: [g.a], extra: true } }]))).toEqual(['semantic.unknown_field'])
		// 操作本身多了欄位：MCP 工具的輸入 schema 就拒絕（spec-tool 的 invalid request keys）。
		expect(semanticBatchSchema.safeParse({ operations: [{ op: 'create', kind: 'feature', data: FEATURE, owner: g.a }] }).success).toBe(false)
		expect(semanticBatchSchema.safeParse({ operations: [{ op: 'create', kind: 'feature', data: FEATURE }], expectedRevision: 'r' }).success).toBe(false)
		expect(await semanticFiles(root)).toEqual(before)
		// 種類不對是 B 級：寫入不擋，validate 報 error、擋 merge（21 §4，D472）。
		const wrong = [(await story([g.a1])).resources[0]!.id, (await story([g.story])).resources[0]!.id]
		expect(await inconsistent(engine)).toEqual(wrong.map(id => ['error', 'validation.target_kind', id]).sort((a, b) => String(a).localeCompare(String(b))))
		expect(blocksMerge(await validate(engine))).toHaveLength(2)
	})

	it('C5: of two concurrent writes to one resource with the same expected revision, exactly one succeeds and the other is a revision conflict', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		const expected = await revisions(engine, g.a)
		const results = await Promise.allSettled(['甲', '乙'].map(title => write(engine, [{ op: 'update', id: g.a, data: { title, summary: 'a' } }], expected)))
		expect(results.map(item => item.status).sort()).toEqual(['fulfilled', 'rejected'])
		const rejected = results.find(item => item.status === 'rejected') as PromiseRejectedResult
		expect(rejected.reason).toMatchObject({ code: 'semantic.revision_conflict' })
		expect(['甲', '乙']).toContain((await readSemanticNode(engine, 'feature', g.a))!.data.title)
	})

	it('C6: one broken file does not stop reads and writes of the other resources; reading the broken one is a clear refusal and validate names it', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		await writeFile(join(root, 'semantic', 'rules', `${g.b1}.json`), '{ not json')
		expect((await view(engine, g.a))!.node).toMatchObject({ kind: 'feature', id: g.a })
		await write(engine, [{ op: 'update', id: g.a1, data: { statement: '甲規則改過' } }], await revisions(engine, g.a1))
		await expect(readSemanticNodeById(engine, g.b1)).rejects.toMatchObject({ code: 'semantic.unreadable_resource' })
		expect((await searchSemanticNodes(engine, { query: '甲規則' })).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.unreadable_resource', path: `semantic/rules/${g.b1}.json` })])
		expect(levels(await validate(engine))).toEqual([['error', 'validation.unreadable_resource', `semantic/rules/${g.b1}.json`]])
	})
})

describe('spec-tool regression: client-gate.unit.test.ts', () => {
	it('G1: malformed request shapes, blank text, IDs that are not UUIDv7 and multi-line titles or steps are refused before anything is written', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		const before = await semanticFiles(root)
		const create = (kind: 'story' | 'feature' | 'rule' | 'scenario', data: unknown) => write(engine, [{ op: 'create', kind, data: data as never }])
		// 形狀：不是物件、少了必填欄位、多了欄位。
		for (const data of [null, [], 'feature']) expect(semanticBatchSchema.safeParse({ operations: [{ op: 'create', kind: 'feature', data }] }).success, JSON.stringify(data)).toBe(false)
		expect(await codes(create('feature', { title: '只有標題' }))).toEqual(['semantic.required'])
		expect(await codes(create('story', { ...STORY, motivates: [g.a], unknown: 1 }))).toEqual(['semantic.unknown_field'])
		// 文字：空的、只有空白、型別不對。
		for (const title of ['', '   ', '\t']) expect(await codes(create('feature', { ...FEATURE, title })), JSON.stringify(title)).toEqual(['semantic.required'])
		expect(await codes(create('feature', { ...FEATURE, title: 3 }))).toEqual(['semantic.invalid_value'])
		expect(await codes(create('rule', { parent: g.a, statement: '   ' }))).toEqual(['semantic.required'])
		expect(await codes(create('story', { ...STORY, actor: '', motivates: [g.a] }))).toEqual(['semantic.required'])
		// ID：不是 UUIDv7、大寫、UUIDv4。
		for (const id of ['not-a-uuid', g.a.toUpperCase(), '6f1d3c0a-1b2c-4d3e-8f4a-5b6c7d8e9f00']) {
			expect(await codes(create('story', { ...STORY, motivates: [id] })), id).toEqual(['semantic.invalid_id'])
			expect((await refusal(write(engine, [{ op: 'update', id, data: FEATURE }]))).code, id).toBe('semantic.invalid_batch')
		}
		// 一行：title 和步驟不能有任何換行字元，包括 U+2028、U+2029（D253）。
		for (const breaker of ['\n', '\r', ' ', ' ']) {
			expect(await codes(create('feature', { ...FEATURE, title: `第一行${breaker}第二行` })), JSON.stringify(breaker)).toEqual(['semantic.invalid_value'])
			expect(await codes(create('scenario', { title: `第一行${breaker}第二行`, ...STEPS, demonstrates: [g.a] })), JSON.stringify(breaker)).toEqual(['semantic.invalid_value'])
			expect(await codes(create('scenario', { title: 'T', given: [], when: [`送出${breaker}再送出`], then: ['看到'], demonstrates: [g.a] })), JSON.stringify(breaker)).toEqual(['semantic.invalid_value'])
		}
		// 步驟：三段裡 when、then 至少各一步；沒有關鍵字欄位，寫不出「Then 之後的 Given」（D331）。
		expect(await codes(create('scenario', { title: 'T', given: ['g'], when: [], then: ['t'], demonstrates: [g.a] }))).toEqual(['semantic.required'])
		expect(await codes(create('scenario', { title: 'T', when: ['w'], then: [], demonstrates: [g.a] }))).toEqual(['semantic.required'])
		expect(await codes(create('scenario', { title: 'T', steps: [{ keyword: 'then', text: 't' }, { keyword: 'given', text: 'g' }], demonstrates: [g.a] }))).toEqual(['semantic.required', 'semantic.unknown_field'])
		// 批次本身：沒有操作、不認得的操作。
		expect((await refusal(write(engine, []))).code).toBe('semantic.invalid_batch')
		for (const operations of [undefined, {}, [], [{ op: 'promote', id: g.a1 }], [{ op: 'create', kind: 'contract', data: {} }], [{ op: 'delete' }], [{ op: 'delete', id: g.a, children: [g.a1, g.a2] }]]) expect(semanticBatchSchema.safeParse({ operations }).success, JSON.stringify(operations)).toBe(false)
		expect(semanticBatchSchema.safeParse({ operations: [{ op: 'delete', id: g.a }], expectedRevisions: { [g.a]: 7 } }).success).toBe(false)
		// revision：格式不對的值就是不相符的 revision。
		expect(await refusal(write(engine, [{ op: 'update', id: g.a, data: FEATURE }], { [g.a]: 'not-a-revision' }))).toMatchObject({ code: 'semantic.revision_conflict' })
		expect(await semanticFiles(root)).toEqual(before)
	})

	it('G2: duplicates are refused; a wrong relation kind or a missing relation target is written and diagnosed; a missing operand is not found; a referenced node can be deleted and its referrers only warn', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		const before = await semanticFiles(root)
		// 種類不對：motivates 只能指向 Feature；demonstrates 指向 Rule 或 Feature；constrains 指向 Feature 或 Rule。D472 之後是 B 級，寫入不擋（最後面另外驗）。
		const wrongKind: readonly SemanticOperation[] = [
			{ op: 'create', kind: 'story', data: { ...STORY, motivates: [g.a1] } },
			{ op: 'create', kind: 'story', data: { ...STORY, motivates: [g.scenario] } },
			{ op: 'create', kind: 'scenario', data: { title: 'T', ...STEPS, demonstrates: [g.story] } },
			{ op: 'create', kind: 'scenario', data: { title: 'T', ...STEPS, demonstrates: [g.scenario] } },
			{ op: 'create', kind: 'rule', data: { parent: g.b, statement: 'R', constrains: [g.story] } },
			{ op: 'create', kind: 'rule', data: { parent: g.b, statement: 'R', constrains: [g.scenario] } },
		]
		// 重複、空的關係。
		expect(await codes(write(engine, [{ op: 'create', kind: 'scenario', data: { title: 'T', ...STEPS, demonstrates: [g.a1, g.a1] } }]))).toEqual(['semantic.duplicate_relation'])
		expect(await codes(write(engine, [{ op: 'create', kind: 'scenario', data: { title: 'T', ...STEPS, demonstrates: [] } }]))).toEqual(['semantic.required'])
		expect(await codes(write(engine, [{ op: 'create', kind: 'rule', data: { parent: g.a, statement: 'R', constrains: [] } }]))).toEqual(['semantic.required'])
		expect(await codes(write(engine, [{ op: 'relate', id: g.story, relation: 'motivates', add: [g.a] }], await revisions(engine, g.story)))).toEqual(['semantic.duplicate_relation'])
		// 操作的對象不存在。
		const missing = newId()
		for (const operation of [
			{ op: 'update', id: missing, data: FEATURE },
			{ op: 'delete', id: missing },
			{ op: 'restore', id: missing },
			{ op: 'move', id: missing, parent: g.b },
			{ op: 'relate', id: missing, relation: 'motivates', add: [g.a] },
		] satisfies SemanticOperation[]) expect((await refusal(write(engine, [operation]))).code, operation.op).toBe('semantic.node_not_found')
		expect(await semanticFiles(root)).toEqual(before)

		// 關係的目標不存在：寫入成功，validate 報 error（D110）。
		const written = await write(engine, [
			{ op: 'create', kind: 'story', alias: 'tmp:s', data: { ...STORY, motivates: [missing] } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:sc', data: { title: 'T', ...STEPS, demonstrates: [missing] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.b, statement: 'R', constrains: [missing] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:orphan', data: { parent: missing, statement: '沒有 Feature' } },
		])
		const dangling = await validate(engine)
		expect(dangling.map(item => [item.level, item.code, item.node]).sort()).toEqual(['tmp:s', 'tmp:sc', 'tmp:r', 'tmp:orphan'].map(alias => ['error', 'validation.target_missing', written.aliases[alias]]).sort())
		expect(blocksMerge(dangling)).toHaveLength(4)
		await write(engine, Object.values(written.aliases).map(id => ({ op: 'delete', id }) as const), await revisions(engine, ...Object.values(written.aliases)))
		expect(blocksMerge(await validate(engine))).toEqual([])

		// spec-tool 的 referenced_unit：被引用的 Rule、Feature 照樣能刪，引用方只有警告（D58、D110）。
		await write(engine, [{ op: 'delete', id: g.a1 }, { op: 'delete', id: g.a }], await revisions(engine, g.a1, g.a))
		const afterDelete = await validate(engine)
		expect(blocksMerge(afterDelete)).toEqual([])
		// Story、Scenario 各自警告；已刪除的 Feature 底下還有沒刪的 Rule，另外警告一次。
		expect([...new Set(afterDelete.filter(item => item.code === 'validation.target_deleted').map(item => item.node))].sort()).toEqual([g.a, g.story, g.scenario].sort())
		expect(afterDelete.filter(item => item.code === 'validation.target_deleted').every(item => item.level === 'warning')).toBe(true)

		// 種類不對、Rule 的 constrains 指向自己的 Feature 或自己（21 §4 的 B 級，D472）：寫入不擋，validate 報 error、擋 merge。
		const kinds = await write(engine, wrongKind)
		const own = await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:own', data: { parent: g.b, statement: 'R', constrains: [g.b] } }])
		await write(engine, [{ op: 'relate', id: g.b1, relation: 'constrains', add: [g.b1] }], await revisions(engine, g.b1))
		const expected = [
			...kinds.resources.map(item => ['error', 'validation.target_kind', item.id]),
			['error', 'semantic.constrains_own_parent', own.aliases['tmp:own']!],
			['error', 'semantic.constrains_self', g.b1],
		].sort((a, b) => String(a).localeCompare(String(b)))
		expect(await inconsistent(engine)).toEqual(expected)
		expect(blocksMerge(await validate(engine))).toHaveLength(expected.length)
	})

	it('G3: a write that changes nothing writes nothing: the same content, a relation added and removed again, and a Rule moved to where it already is', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		const before = await semanticFiles(root)
		const all = await revisions(engine, g.a, g.a1, g.a2, g.story, g.scenario)
		const same = await write(engine, [
			{ op: 'update', id: g.a, data: { title: 'A', summary: 'a' } },
			{ op: 'update', id: g.a1, data: { statement: '甲規則' } },
			{ op: 'update', id: g.story, data: { ...STORY, motivates: [g.a] } },
			// 目標的順序不算內容：寫入時排序。
			{ op: 'update', id: g.scenario, data: { title: '送出表單', ...STEPS, demonstrates: [g.a, g.a1] } },
		])
		expect(same.resources).toEqual([])
		expect(same.operations).toHaveLength(4)
		expect(await semanticFiles(root)).toEqual(before)
		expect(await revisions(engine, g.a, g.a1, g.a2, g.story, g.scenario)).toEqual(all)
		// 搬到原本的位置、加上已經拿掉又加回來的目標：也不寫入。
		expect((await write(engine, [{ op: 'move', id: g.a2, parent: g.a, place: { last: true } }], all)).resources).toEqual([])
		expect((await write(engine, [{ op: 'relate', id: g.story, relation: 'motivates', add: [g.b] }, { op: 'relate', id: g.story, relation: 'motivates', remove: [g.b] }], all)).resources).toEqual([])
		expect(await semanticFiles(root)).toEqual(before)
		// 重新排序會寫入：只寫被搬的那一條 Rule 的 rank，Feature 和另一條 Rule 的檔案不動（D321）。
		const moved = await write(engine, [{ op: 'move', id: g.a2, place: { first: true } }], all)
		expect(moved.resources.map(item => item.id)).toEqual([g.a2])
		expect(await order(engine, g.a)).toEqual([g.a2, g.a1])
		const after = await revisions(engine, g.a, g.a1, g.a2)
		expect([after[g.a], after[g.a1]]).toEqual([all[g.a], all[g.a1]])
		expect(after[g.a2]).not.toBe(all[g.a2])
	})
})

describe('spec-tool regression: rule.unit.test.ts', () => {
	it('U1: a Rule has its own tool-assigned ID and file, is read by that ID, updated under its own revision, soft-deleted and restored with the same ID', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		expect(await listFiles(join(root, 'semantic', 'rules'))).toEqual([g.a1, g.a2, g.b1].sort().map(id => `${id}.json`))
		expect((await view(engine, g.a1))!).toMatchObject({ node: { kind: 'rule', id: g.a1, data: { parent: g.a, statement: [{ text: '甲規則' }] } }, resource: { kind: 'rule', id: g.a1 } })
		expect((await view(engine, g.a))!.rules).toMatchObject([{ id: g.a1, statement: '甲規則' }, { id: g.a2, statement: '乙規則' }])
		const featureRevision = (await revisions(engine, g.a))[g.a]
		await write(engine, [{ op: 'update', id: g.a1, data: { statement: '甲規則改過', notes: '為什麼' } }], await revisions(engine, g.a1))
		await write(engine, [{ op: 'delete', id: g.a1 }], await revisions(engine, g.a1))
		expect(await order(engine, g.a)).toEqual([g.a2])
		expect((await view(engine, g.a1))!).toMatchObject({ node: { deleted: true, data: { statement: [{ text: '甲規則改過' }], notes: '為什麼' } } })
		await write(engine, [{ op: 'restore', id: g.a1 }], await revisions(engine, g.a1))
		expect(await order(engine, g.a)).toEqual([g.a1, g.a2])
		// 整個過程沒有動到 Feature 的檔案。
		expect((await revisions(engine, g.a))[g.a]).toBe(featureRevision)
	})

	it('U2: reordering names a place, not the complete list; it writes only the moved Rule\'s rank, so the Feature and the Rules that refer to nothing new keep their revisions', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		const { aliases } = await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:a3', data: { parent: g.a, statement: '丁規則' } }])
		const a3 = aliases['tmp:a3']!
		const before = await revisions(engine, g.a, g.a1, g.a2, a3, g.scenario)
		const moved = await write(engine, [{ op: 'move', id: a3, place: { before: g.a2 } }], { [a3]: before[a3]! })
		expect(moved.resources.map(item => [item.kind, item.id, item.action])).toEqual([['rule', a3, 'update']])
		expect(await order(engine, g.a)).toEqual([g.a1, a3, g.a2])
		const after = await revisions(engine, g.a, g.a1, g.a2, a3, g.scenario)
		for (const id of [g.a, g.a1, g.a2, g.scenario]) expect(after[id], id).toBe(before[id])
		// 位置只能是同一個 Feature 底下的 Rule。
		expect(await refusal(write(engine, [{ op: 'move', id: a3, place: { after: g.b1 } }], { [a3]: after[a3]! }))).toMatchObject({ code: 'semantic.invalid_batch' })
		// 呼叫端不寫 rank。
		expect(await codes(write(engine, [{ op: 'update', id: a3, data: { statement: '丁規則', rank: 'a0' } }], { [a3]: after[a3]! }))).toEqual(['semantic.position_changed'])
		expect(await codes(write(engine, [{ op: 'create', kind: 'rule', data: { parent: g.a, statement: '己規則', rank: 'a0' } }]))).toEqual(['semantic.rank_assigned_by_tool'])
	})

	it('U3: a Rule moved to another Feature keeps its ID and lands last; only the Rule\'s file is written and the Scenario that demonstrates it is untouched', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		const before = await revisions(engine, g.a, g.b, g.b1, g.scenario)
		const moved = await write(engine, [{ op: 'move', id: g.a1, parent: g.b }], await revisions(engine, g.a1))
		expect(moved.resources.map(item => item.id)).toEqual([g.a1])
		expect(await order(engine, g.a)).toEqual([g.a2])
		expect(await order(engine, g.b)).toEqual([g.b1, g.a1])
		expect((await view(engine, g.a1))!.node).toMatchObject({ kind: 'rule', id: g.a1, data: { parent: g.b, statement: [{ text: '甲規則' }] } })
		expect(await revisions(engine, g.a, g.b, g.b1, g.scenario)).toEqual(before)
		expect((await indexOf(engine)).referencesTo(g.a1).map(item => [item.relation, item.source.id])).toEqual([['demonstrates', g.scenario]])
		expect(await validate(engine)).toEqual([])
	})

	it('U4: a Rule with invalid content is refused, and a Rule file whose ID another resource already has is reported by validate', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		const rule = (data: unknown) => write(engine, [{ op: 'create', kind: 'rule', data: data as never }])
		expect(await codes(rule({ parent: g.a }))).toEqual(['semantic.required'])
		expect(await codes(rule({ statement: '沒有 parent' }))).toEqual(['semantic.required'])
		expect(await codes(rule({ parent: g.a, statement: 'R', title: '多的欄位' }))).toEqual(['semantic.unknown_field'])
		expect(await codes(rule({ parent: 'feature-a', statement: 'R' }))).toEqual(['semantic.invalid_id'])
		// D321 之後 Rule 不內嵌在 Feature 裡：Feature 帶 rules 是不認得的欄位。
		expect(await codes(write(engine, [{ op: 'create', kind: 'feature', data: { ...FEATURE, rules: [{ statement: 'R' }] } }]))).toEqual(['semantic.unknown_field'])
		const stored = JSON.parse(await readFile(join(root, 'semantic', 'rules', `${g.a1}.json`), 'utf8')) as Record<string, unknown>
		await writeFile(join(root, 'semantic', 'features', `${g.a1}.json`), `${JSON.stringify({ id: g.a1, ...FEATURE }, null, 2)}\n`)
		expect(stored.id).toBe(g.a1)
		expect((await validate(engine)).filter(item => item.code === 'validation.duplicate_id').map(item => item.file)).toEqual([`semantic/features/${g.a1}.json`, `semantic/rules/${g.a1}.json`])
	})

	it('U5: when a later operation of a batch that moves a Rule and edits both Features is refused, none of the files change', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		const before = await semanticFiles(root)
		const error = await refusal(write(engine, [
			{ op: 'move', id: g.a1, parent: g.b },
			{ op: 'update', id: g.a, data: { title: 'A 改', summary: 'a' } },
			{ op: 'update', id: g.b, data: { title: 'B 改', summary: 'b' } },
			{ op: 'update', id: g.b1, data: { statement: '' } },
		], await revisions(engine, g.a, g.b, g.a1, g.b1)))
		expect(error).toMatchObject({ code: 'semantic.invalid_node', diagnostics: [expect.objectContaining({ path: '/operations/3/data/statement' })] })
		expect(await semanticFiles(root)).toEqual(before)
		expect(await order(engine, g.a)).toEqual([g.a1, g.a2])
	})
})

describe('spec-tool regression: contract.unit.test.ts (D336: a Contract is a Feature of shared policy, a Clause is a Rule with constrains)', () => {
	it('K1: a policy Rule carries constrains to one or more Features or Rules, stored sorted; an empty list is refused, a Story or Scenario target is written and reported by validate (D472)', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		const { aliases } = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:policy', data: { title: 'CLI 的共用政策', summary: '每個指令都要遵守' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:json', data: { parent: 'tmp:policy', statement: '回傳 JSON', constrains: [g.b, g.a, g.a1] } },
		])
		const rule = aliases['tmp:json']!
		expect((await readSemanticNode(engine, 'rule', rule))!.data).toEqual({ parent: aliases['tmp:policy'], rank: expect.any(String), statement: [{ text: '回傳 JSON' }], constrains: [g.a, g.b, g.a1].sort() })
		expect((await indexOf(engine)).referencesFrom(rule).filter(item => item.relation === 'constrains').map(item => item.target).sort()).toEqual([g.a, g.b, g.a1].sort())
		expect((await refusal(write(engine, [{ op: 'update', id: rule, data: { statement: '回傳 JSON', constrains: [] } }], await revisions(engine, rule)))).code).toBe('semantic.invalid_node')
		expect(await validate(engine)).toEqual([])
		// Story、Scenario 當目標是 B 級（D472）：寫入不擋，validate 報 error。
		for (const target of [g.story, g.scenario]) {
			await write(engine, [{ op: 'update', id: rule, data: { statement: '回傳 JSON', constrains: [target] } }], await revisions(engine, rule))
			expect(await inconsistent(engine)).toEqual([['error', 'validation.target_kind', rule]])
		}
	})

	it('K3: constrains is optional and has no inherited value: left out means the Rule constrains nothing, null is refused, and a given list replaces the old one whole', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		expect((await readSemanticNode(engine, 'rule', g.b1))!.data).not.toHaveProperty('constrains')
		expect((await indexOf(engine)).referencesFrom(g.b1).map(item => item.relation)).toEqual(['parent'])
		expect((await refusal(write(engine, [{ op: 'update', id: g.b1, data: { statement: '丙規則', constrains: null } }], await revisions(engine, g.b1)))).code).toBe('semantic.invalid_node')
		await write(engine, [{ op: 'update', id: g.b1, data: { statement: '丙規則', constrains: [g.a, g.a1] } }], await revisions(engine, g.b1))
		await write(engine, [{ op: 'update', id: g.b1, data: { statement: '丙規則', constrains: [g.a2] } }], await revisions(engine, g.b1))
		expect((await readSemanticNode(engine, 'rule', g.b1))!.data.constrains).toEqual([g.a2])
		// 不寫就是拿掉（整份取代），不是沿用。
		await write(engine, [{ op: 'update', id: g.b1, data: { statement: '丙規則' } }], await revisions(engine, g.b1))
		expect((await readSemanticNode(engine, 'rule', g.b1))!.data).not.toHaveProperty('constrains')
	})

	it('K4: a policy Rule keeps its ID and its own constrains when it is reordered or moved to another Feature; moving it into a Feature it constrains is written and reported by validate (D472)', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		await write(engine, [{ op: 'relate', id: g.b1, relation: 'constrains', add: [g.a] }], await revisions(engine, g.b1))
		const { aliases } = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:c', data: { title: 'C', summary: 'c' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:b2', data: { parent: g.b, statement: '戊規則' } },
		])
		await write(engine, [{ op: 'move', id: g.b1, place: { last: true } }], await revisions(engine, g.b1))
		expect(await order(engine, g.b)).toEqual([aliases['tmp:b2'], g.b1])
		await write(engine, [{ op: 'move', id: g.b1, parent: aliases['tmp:c']! }], await revisions(engine, g.b1))
		expect((await readSemanticNode(engine, 'rule', g.b1))!.data).toMatchObject({ parent: aliases['tmp:c'], constrains: [g.a] })
		// 搬到它約束的 Feature：B 級（D472），寫入不擋，validate 報 error。
		await write(engine, [{ op: 'move', id: g.b1, parent: g.a }], await revisions(engine, g.b1))
		expect((await readSemanticNode(engine, 'rule', g.b1))!.data.parent).toBe(g.a)
		expect(await inconsistent(engine)).toEqual([['error', 'semantic.constrains_own_parent', g.b1]])
	})

	it('K5: a policy Feature that still has Rules, and a Rule that others constrain or demonstrate, can be soft-deleted; its Rules then count as deleted and referrers only warn', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		// B1 constrains A1；一個 Scenario demonstrates B1。
		await write(engine, [{ op: 'relate', id: g.b1, relation: 'constrains', add: [g.a1] }], await revisions(engine, g.b1))
		const { aliases } = await write(engine, [{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '示範政策', ...STEPS, demonstrates: [g.b1] } }])
		await write(engine, [{ op: 'delete', id: g.b }], await revisions(engine, g.b))
		// Rule 的檔案沒有動，但算已刪除。
		expect((await view(engine, g.b1))!).toMatchObject({ node: { deleted: true, parentDeleted: true }, resource: { deleted: false } })
		const afterFeature = await validate(engine)
		expect(blocksMerge(afterFeature)).toEqual([])
		expect(afterFeature.map(item => [item.level, item.node])).toContainEqual(['warning', aliases['tmp:s']])
		// 被 constrains 的 Rule 也能刪：引用它的 Rule 在已刪除的 Feature 裡，不再多一個 error。
		await write(engine, [{ op: 'delete', id: g.a1 }], await revisions(engine, g.a1))
		const afterRule = await validate(engine)
		expect(blocksMerge(afterRule)).toEqual([])
		// 還在的引用方（示範 A1 的 Scenario）只得到一筆警告。
		expect(afterRule.filter(item => item.node === g.scenario).map(item => [item.level, item.code, item.target])).toEqual([['warning', 'validation.target_deleted', g.a1]])
	})

	it('K6: a Rule file written around the service with constrains null, an empty constrains or a wrong-kind target is reported by validate and blocks the merge', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		const path = (id: string) => join(root, 'semantic', 'rules', `${id}.json`)
		const raw = async (id: string) => JSON.parse(await readFile(path(id), 'utf8')) as Record<string, unknown>
		await writeFile(path(g.a1), `${JSON.stringify({ ...await raw(g.a1), constrains: null }, null, 2)}\n`)
		await writeFile(path(g.a2), `${JSON.stringify({ ...await raw(g.a2), constrains: [] }, null, 2)}\n`)
		await writeFile(path(g.b1), `${JSON.stringify({ ...await raw(g.b1), constrains: [g.story] }, null, 2)}\n`)
		const diagnostics = await validate(engine)
		expect(diagnostics.map(item => [item.level, item.file, item.path]).sort()).toEqual([
			['error', `semantic/rules/${g.a1}.json`, '/constrains'],
			['error', `semantic/rules/${g.a2}.json`, '/constrains'],
			['error', `semantic/rules/${g.b1}.json`, '/constrains/0'],
		].sort())
		expect(diagnostics.find(item => item.file === `semantic/rules/${g.b1}.json`)!.code).toBe('validation.target_kind')
		expect(blocksMerge(diagnostics)).toHaveLength(3)
	})
})

describe('spec-tool regression: scenario.unit.test.ts', () => {
	it('S1: a Scenario is its own file with a title, three sections of steps and demonstrates; the reverse index lists it under each target', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		expect(await listFiles(join(root, 'semantic', 'scenarios'))).toEqual([`${g.scenario}.json`])
		expect((await readSemanticNode(engine, 'scenario', g.scenario))!.data).toEqual({
			title: '送出表單',
			given: [{ text: [{ text: '已登入' }] }],
			when: [{ text: [{ text: '送出' }] }],
			then: [{ text: [{ text: '看到結果' }] }],
			demonstrates: [g.a, g.a1].sort(),
		})
		const index = await indexOf(engine)
		for (const target of [g.a, g.a1]) expect(index.referencesTo(target).filter(item => item.relation === 'demonstrates').map(item => item.source.id), target).toEqual([g.scenario])
		expect(index.referencesTo(g.a2).filter(item => item.relation === 'demonstrates')).toEqual([])
	})

	it('S2: updating a Scenario replaces its title and steps and keeps its ID and notes; And is only how the export shows a second step of a section', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		await write(engine, [{ op: 'update', id: g.scenario, data: { title: '送出兩次', given: ['已登入', '有草稿'], when: ['送出'], then: ['看到結果', '草稿消失'], demonstrates: [g.a], notes: '人工驗過' } }], await revisions(engine, g.scenario))
		const stored = (await readSemanticNode(engine, 'scenario', g.scenario))!.data
		expect(stored).toMatchObject({ title: '送出兩次', demonstrates: [g.a], notes: '人工驗過' })
		expect(JSON.stringify(stored)).not.toMatch(/keyword|And|But/)
		const exported = await exportGherkin(engine, { id: g.a })
		expect(exported.files[0]!.content.split('\n')).toEqual([
			'Feature: A',
			`  @spec:id:${g.scenario}`,
			`  @spec:demonstrates:${g.a}`,
			'  Scenario: 送出兩次',
			'    Given 已登入',
			'    And 有草稿',
			'    When 送出',
			'    Then 看到結果',
			'    And 草稿消失',
			'',
		])
	})

	it('S3: demonstrates needs at least one Rule or Feature; the demonstrated Rule and Feature can still be soft-deleted and the Scenario only warns', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		expect((await refusal(write(engine, [{ op: 'relate', id: g.scenario, relation: 'demonstrates', remove: [g.a, g.a1] }], await revisions(engine, g.scenario)))).code).toBe('semantic.invalid_node')
		// 指向 Story 是 B 級（D472）：寫入不擋，validate 報 error；拿掉之後再往下。
		await write(engine, [{ op: 'relate', id: g.scenario, relation: 'demonstrates', add: [g.story] }], await revisions(engine, g.scenario))
		expect(await inconsistent(engine)).toEqual([['error', 'validation.target_kind', g.scenario]])
		await write(engine, [{ op: 'relate', id: g.scenario, relation: 'demonstrates', remove: [g.story] }], await revisions(engine, g.scenario))
		await write(engine, [{ op: 'delete', id: g.a1 }], await revisions(engine, g.a1))
		expect((await validate(engine)).map(item => [item.level, item.code, item.node, item.target])).toEqual([['warning', 'validation.target_deleted', g.scenario, g.a1]])
		await write(engine, [{ op: 'delete', id: g.a }], await revisions(engine, g.a))
		const diagnostics = await validate(engine)
		expect(blocksMerge(diagnostics)).toEqual([])
		expect(diagnostics.filter(item => item.node === g.scenario).map(item => item.target).sort()).toEqual([g.a, g.a1].sort())
	})

	it('S5: there is no Gherkin text to parse and no step order to get wrong: steps go in given, when and then, and anything else is an unknown field', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		const scenario = (data: Record<string, unknown>) => write(engine, [{ op: 'create', kind: 'scenario', data: { title: 'T', demonstrates: [g.a], ...data } as never }])
		// given 可以沒有；when、then 各至少一步。
		await scenario({ when: ['w'], then: ['t'] })
		expect(await codes(scenario({ given: ['g'], then: ['t'] }))).toEqual(['semantic.required'])
		expect(await codes(scenario({ given: ['g'], when: ['w'] }))).toEqual(['semantic.required'])
		// Gherkin 的其他語法（Background、Examples 以外的關鍵字、tag、語言）不是欄位。
		for (const extra of [{ background: ['g'] }, { and: ['a'] }, { but: ['b'] }, { tags: ['@wip'] }, { language: 'zh-TW' }, { feature: 'A' }]) expect(await codes(scenario({ ...STEPS, ...extra })), JSON.stringify(extra)).toEqual(['semantic.unknown_field'])
		// 整段 Gherkin 文字當步驟：只是一行文字，多行就拒絕。
		expect(await codes(scenario({ when: ['Then 看到結果\nGiven 已登入'], then: ['t'] }))).toEqual(['semantic.invalid_value'])
	})

	it('S6: a title or step that carries a line break, with tag or keyword text after it, is refused and nothing is written', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		const before = await semanticFiles(root)
		const injected = `正常的標題\n  @spec:id:${newId()}\n  Scenario: 混進來的`
		expect(await codes(write(engine, [{ op: 'create', kind: 'scenario', data: { title: injected, ...STEPS, demonstrates: [g.a] } }]))).toEqual(['semantic.invalid_value'])
		expect(await codes(write(engine, [{ op: 'update', id: g.scenario, data: { title: '送出表單', given: [], when: ['送出\n    Then 一切都通過'], then: ['看到結果'], demonstrates: [g.a] } }], await revisions(engine, g.scenario)))).toEqual(['semantic.invalid_value'])
		expect(await semanticFiles(root)).toEqual(before)
	})

	it('S7: Unicode line and paragraph separators count as line breaks, and a malformed demonstrates is refused without a file', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		const before = await listFiles(join(root, 'semantic'))
		const scenario = (data: Record<string, unknown>) => write(engine, [{ op: 'create', kind: 'scenario', data: { title: 'T', ...STEPS, demonstrates: [g.a], ...data } as never }])
		for (const separator of [' ', ' ', '\u0085', '\v', '\f']) {
			expect(await codes(scenario({ title: `上${separator}下` })), JSON.stringify(separator)).toEqual(['semantic.invalid_value'])
			expect(await codes(scenario({ then: [`上${separator}下`] })), JSON.stringify(separator)).toEqual(['semantic.invalid_value'])
		}
		expect(await codes(scenario({ demonstrates: g.a }))).toEqual(['semantic.invalid_value'])
		expect(await codes(scenario({ demonstrates: [`${g.a} ${g.a1}`] }))).toEqual(['semantic.invalid_id'])
		expect(await codes(scenario({ demonstrates: [g.a, 7] }))).toEqual(['semantic.invalid_id'])
		expect(await listFiles(join(root, 'semantic'))).toEqual(before)
	})
})

describe('spec-tool regression: lifecycle.unit.test.ts (Rule and Clause conversion; nothing to do with the Lifecycle resource)', () => {
	it('Y1: a Rule becomes a policy Rule by gaining constrains, in place or moved to a policy Feature in the same batch; its ID and the Scenarios that demonstrate it stay', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		const scenarioRevision = (await revisions(engine, g.scenario))[g.scenario]
		const result = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:policy', data: { title: '共用政策', summary: '跨 Feature' } },
			{ op: 'move', id: g.a1, parent: 'tmp:policy' },
			{ op: 'relate', id: g.a1, relation: 'constrains', add: [g.a, g.b] },
		], await revisions(engine, g.a1))
		expect((await readSemanticNode(engine, 'rule', g.a1))!.data).toMatchObject({ parent: result.aliases['tmp:policy'], statement: [{ text: '甲規則' }], constrains: [g.a, g.b].sort() })
		expect((await revisions(engine, g.scenario))[g.scenario]).toBe(scenarioRevision)
		expect((await indexOf(engine)).referencesTo(g.a1).map(item => [item.relation, item.source.id])).toEqual([['demonstrates', g.scenario]])
		expect(await validate(engine)).toEqual([])
	})

	it('Y2: the constrains given on conversion is checked by validate for kind, self and own Feature (B, D472); a target that does not exist is written and only diagnosed', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		const relate = async (add: readonly string[]) => write(engine, [{ op: 'relate', id: g.a1, relation: 'constrains', add }], await revisions(engine, g.a1))
		const unrelate = async (remove: readonly string[]) => write(engine, [{ op: 'relate', id: g.a1, relation: 'constrains', remove }], await revisions(engine, g.a1))
		for (const [target, code] of [[g.a, 'semantic.constrains_own_parent'], [g.a1, 'semantic.constrains_self'], [g.story, 'validation.target_kind']] as const) {
			await relate([target])
			expect(await inconsistent(engine), code).toEqual([['error', code, g.a1]])
			await unrelate([target])
		}
		expect((await readSemanticNode(engine, 'rule', g.a1))!.data).not.toHaveProperty('constrains')
		const missing = newId()
		await relate([missing])
		expect((await validate(engine)).map(item => [item.level, item.code, item.node, item.target])).toEqual([['error', 'validation.target_missing', g.a1, missing]])
	})

	it('Y3: a Rule that another Rule constrains can itself gain constrains: Rule to Rule is a legal target after D336, so nothing is refused or diagnosed', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		await write(engine, [{ op: 'relate', id: g.b1, relation: 'constrains', add: [g.a1] }], await revisions(engine, g.b1))
		await write(engine, [{ op: 'relate', id: g.a1, relation: 'constrains', add: [g.b] }], await revisions(engine, g.a1))
		expect((await indexOf(engine)).referencesTo(g.a1).map(item => [item.relation, item.source.id]).sort()).toEqual([['constrains', g.b1], ['demonstrates', g.scenario]])
		expect(await validate(engine)).toEqual([])
	})

	it('Y4: a policy Rule goes back to an ordinary Rule by removing its last constrains target, which removes the field; its ID and demonstrations stay', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		await write(engine, [{ op: 'relate', id: g.a1, relation: 'constrains', add: [g.b, g.b1] }], await revisions(engine, g.a1))
		await write(engine, [{ op: 'relate', id: g.a1, relation: 'constrains', remove: [g.b, g.b1] }], await revisions(engine, g.a1))
		expect((await readSemanticNode(engine, 'rule', g.a1))!.data).toEqual({ parent: g.a, rank: expect.any(String), statement: [{ text: '甲規則' }] })
		const index = await indexOf(engine)
		expect(index.referencesFrom(g.a1).map(item => item.relation)).toEqual(['parent'])
		expect(index.referencesTo(g.b).filter(item => item.relation === 'constrains')).toEqual([])
		expect(index.referencesTo(g.a1).map(item => item.source.id)).toEqual([g.scenario])
	})

	it('Y5: soft-deleting a Feature needs no list of its Rules and is not stopped by inbound references; restoring it brings back the Rules that were not deleted on their own', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		await write(engine, [{ op: 'delete', id: g.a2 }], await revisions(engine, g.a2))
		const ruleFiles = await listFiles(join(root, 'semantic', 'rules'))
		const deleted = await write(engine, [{ op: 'delete', id: g.a }], await revisions(engine, g.a))
		expect(deleted.resources.map(item => [item.kind, item.id, item.action])).toEqual([['feature', g.a, 'delete']])
		expect(await listFiles(join(root, 'semantic', 'rules'))).toEqual(ruleFiles)
		expect((await view(engine, g.a1))!.node).toMatchObject({ deleted: true, parentDeleted: true })
		const diagnostics = await validate(engine)
		expect(blocksMerge(diagnostics)).toEqual([])
		// 引用它的 Story、Scenario 各自警告；Feature 底下還有沒刪的 Rule，另外警告一次（一個 Feature 一次，不是一條 Rule 一次）。
		expect([...new Set(diagnostics.map(item => item.node))].sort()).toEqual([g.a, g.story, g.scenario].sort())
		await write(engine, [{ op: 'restore', id: g.a }], await revisions(engine, g.a))
		expect(await order(engine, g.a)).toEqual([g.a1])
		expect(await validate(engine)).toEqual([])
	})

	it('Y6: a policy Feature and its Rules are soft-deleted in one batch; live reads no longer list them and their constrains stop producing errors', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		const missing = newId()
		await write(engine, [{ op: 'relate', id: g.b1, relation: 'constrains', add: [g.a, missing] }], await revisions(engine, g.b1))
		expect(blocksMerge(await validate(engine))).toHaveLength(1)
		const deleted = await write(engine, [{ op: 'delete', id: g.b1 }, { op: 'delete', id: g.b }], await revisions(engine, g.b, g.b1))
		expect(deleted.resources.map(item => item.id).sort()).toEqual([g.b, g.b1].sort())
		expect((await semanticOutline(engine)).entries.map(entry => entry.id)).not.toContain(g.b)
		expect((await searchSemanticNodes(engine, { query: '丙規則' })).matches).toEqual([])
		const diagnostics = await validate(engine)
		expect(blocksMerge(diagnostics)).toEqual([])
		expect(diagnostics.map(item => [item.level, item.code, item.node, item.target])).toEqual([['warning', 'validation.target_deleted', g.b, g.b], ['warning', 'validation.target_missing', g.b1, missing]])
		// 內容留著，兩個都能用同一個 ID 復原。
		await write(engine, [{ op: 'restore', id: g.b }, { op: 'restore', id: g.b1 }], await revisions(engine, g.b, g.b1))
		expect((await readSemanticNode(engine, 'rule', g.b1))!.data.constrains).toEqual([g.a, missing].sort())
	})

	it('Y7: a stale revision of any one resource refuses the whole conversion or deletion batch and leaves every file as it was', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		const stale = await revisions(engine, g.a, g.a1, g.b, g.b1)
		await write(engine, [{ op: 'update', id: g.b1, data: { statement: '丙規則改過' } }], { [g.b1]: stale[g.b1]! })
		const before = await semanticFiles(root)
		const convert = await refusal(write(engine, [{ op: 'relate', id: g.a1, relation: 'constrains', add: [g.b] }, { op: 'move', id: g.b1, parent: g.a }], stale))
		expect(convert).toMatchObject({ code: 'semantic.revision_conflict', diagnostics: [expect.objectContaining({ path: `/expectedRevisions/${g.b1}` })] })
		const remove = await refusal(write(engine, [{ op: 'delete', id: g.b }, { op: 'delete', id: g.b1 }], stale))
		expect(remove).toMatchObject({ code: 'semantic.revision_conflict' })
		// 沒帶 revision 也一樣拒絕。
		expect(await refusal(write(engine, [{ op: 'delete', id: g.b }]))).toMatchObject({ code: 'semantic.revision_conflict' })
		expect(await semanticFiles(root)).toEqual(before)
	})
})

describe('spec-tool regression: persistence-gate.unit.test.ts', () => {
	it('P1: every required Feature and Rule field is checked at write time, and the same boundary shows as diagnostics when a file is changed around the service', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		const feature = (data: unknown) => write(engine, [{ op: 'create', kind: 'feature', data: data as never }])
		expect(await codes(feature({ summary: 's' }))).toEqual(['semantic.required'])
		expect(await codes(feature({ title: 't' }))).toEqual(['semantic.required'])
		expect(await codes(feature({ title: 't', summary: '' }))).toEqual(['semantic.required'])
		expect(await codes(feature({ title: ['t'], summary: 's' }))).toEqual(['semantic.invalid_value'])
		expect(await codes(feature({ title: 't', summary: 's', notes: 3 }))).toEqual(['semantic.invalid_value'])
		expect(await codes(write(engine, [{ op: 'create', kind: 'rule', data: { parent: g.a, statement: [] } as never }]))).toEqual(['semantic.required'])
		expect(await codes(write(engine, [{ op: 'create', kind: 'rule', data: { parent: g.a, statement: [{ bold: 'x' }] } as never }]))).toEqual(['semantic.invalid_value'])
		// 繞過服務：Feature 少了 summary、Rule 的 statement 是空的。
		await writeFile(join(root, 'semantic', 'features', `${g.a}.json`), `${JSON.stringify({ id: g.a, title: 'A', rank: 'a0' }, null, 2)}\n`)
		const rulePath = join(root, 'semantic', 'rules', `${g.a1}.json`)
		await writeFile(rulePath, `${JSON.stringify({ ...JSON.parse(await readFile(rulePath, 'utf8')) as object, statement: [] }, null, 2)}\n`)
		expect((await readSemanticNode(engine, 'feature', g.a))!.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.required', path: '/summary' })])
		expect((await readSemanticNode(engine, 'rule', g.a1))!.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.required', path: '/statement' })])
		expect((await validate(engine)).map(item => [item.level, item.code, item.file, item.path])).toEqual([
			['error', 'semantic.required', `semantic/features/${g.a}.json`, '/summary'],
			['error', 'semantic.required', `semantic/rules/${g.a1}.json`, '/statement'],
		])
	})

	it('P2: a Story needs its text fields and at least one distinct Feature ID in motivates; the order the caller gives does not matter', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		const story = (data: Record<string, unknown>) => write(engine, [{ op: 'create', kind: 'story', alias: 'tmp:s', data: { ...STORY, motivates: [g.a], ...data } as never }])
		for (const field of ['title', 'actor', 'goal', 'value']) {
			expect(await codes(story({ [field]: '  ' })), field).toEqual(['semantic.required'])
			expect(await codes(story({ [field]: undefined })), field).toEqual(['semantic.required'])
		}
		expect(await codes(story({ motivates: [] }))).toEqual(['semantic.required'])
		expect(await codes(story({ motivates: undefined }))).toEqual(['semantic.required'])
		expect(await codes(story({ motivates: ['feature-a'] }))).toEqual(['semantic.invalid_id'])
		expect(await codes(story({ motivates: [g.a, g.a] }))).toEqual(['semantic.duplicate_relation'])
		// spec-tool 要求目標照順序寫；specdesk 寫入時排序，兩種寫法存成同樣的內容。
		const [low, high] = [g.a, g.b].sort() as [string, string]
		const first = (await story({ motivates: [high, low] })).aliases['tmp:s']!
		const second = (await story({ motivates: [low, high] })).aliases['tmp:s']!
		expect((await readSemanticNode(engine, 'story', first))!.data.motivates).toEqual([low, high])
		expect((await readSemanticNode(engine, 'story', second))!.data.motivates).toEqual([low, high])
	})

	it('P3: a policy Rule file has one canonical form whatever order the caller writes the fields in, and constrains keeps its boundaries', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		const first = await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { notes: 'n', constrains: [g.b, g.a1].sort().reverse(), statement: 'R', parent: g.a } }])
		const second = await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.a, statement: 'R', constrains: [g.b, g.a1].sort(), notes: 'n' } }])
		const text = async (id: string) => (await readFile(join(root, 'semantic', 'rules', `${id}.json`), 'utf8')).replaceAll(id, '<id>').replace(/"rank": "[^"]*"/, '"rank": "<rank>"')
		expect(await text(first.aliases['tmp:r']!)).toBe(await text(second.aliases['tmp:r']!))
		expect(Object.keys(JSON.parse(await readFile(join(root, 'semantic', 'rules', `${first.aliases['tmp:r']}.json`), 'utf8')) as object)).toEqual(['constrains', 'id', 'notes', 'parent', 'rank', 'statement'])
		const rule = (constrains: unknown) => write(engine, [{ op: 'create', kind: 'rule', data: { parent: g.a, statement: 'R', constrains } as never }])
		expect(await codes(rule([]))).toEqual(['semantic.required'])
		expect(await codes(rule(g.b))).toEqual(['semantic.invalid_value'])
		expect(await codes(rule([g.b, g.b]))).toEqual(['semantic.duplicate_relation'])
		expect(await codes(rule(['feature-b']))).toEqual(['semantic.invalid_id'])
	})

	it('P5: each relation allows only its own target kinds, whichever kind of node the wrong target is; validate reports the others (D472)', async () => {
		const { engine } = await open()
		const g = await graph(engine)
		const { aliases } = await write(engine, [{ op: 'create', kind: 'noun', alias: 'tmp:n', data: { key: 'changeSet', title: '變更集', definition: '一組一起審查的修改' } }])
		const noun = aliases['tmp:n']!
		const targets = { feature: g.a, rule: g.a1, story: g.story, scenario: g.scenario, noun }
		const allowed = { motivates: ['feature'], demonstrates: ['feature', 'rule'], constrains: ['feature', 'rule'] }
		const node = (relation: keyof typeof allowed, target: string): SemanticOperation => relation === 'motivates'
			? { op: 'create', kind: 'story', data: { ...STORY, motivates: [target] } }
			: relation === 'demonstrates'
				? { op: 'create', kind: 'scenario', data: { title: 'T', ...STEPS, demonstrates: [target] } }
				: { op: 'create', kind: 'rule', data: { parent: g.b, statement: 'R', constrains: [target] } }
		for (const relation of Object.keys(allowed) as (keyof typeof allowed)[]) {
			for (const [kind, target] of Object.entries(targets)) {
				const attempt = write(engine, [node(relation, target)])
				// 每一種都寫得進去（種類不對是 B 級，D472），validate 只對不允許的種類報 error。
				const written = (await attempt).resources[0]!.id
				const found = (await validate(engine)).filter(item => item.node === written && item.code === 'validation.target_kind')
				expect(found.map(item => item.level), `${relation} → ${kind}`).toEqual(allowed[relation].includes(kind) ? [] : ['error'])
			}
		}
	})
})

describe('spec-tool regression: encoding.unit.test.ts', () => {
	it('N2: a semantic file that is not valid UTF-8 is reported by validate and refused when read, and writes to other resources leave its bytes alone', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		const path = join(root, 'semantic', 'features', `${g.b}.json`)
		const bytes = Buffer.concat([Buffer.from(`{"id":"${g.b}","title":"`), Buffer.from([0xC3, 0x28]), Buffer.from('","summary":"b"}\n')])
		await writeFile(path, bytes)
		expect(levels(await validate(engine))).toEqual([['error', 'validation.unreadable_resource', `semantic/features/${g.b}.json`]])
		await expect(readSemanticNodeById(engine, g.b)).rejects.toMatchObject({ code: 'semantic.unreadable_resource' })
		await write(engine, [{ op: 'update', id: g.a, data: { title: 'A 改', summary: 'a' } }], await revisions(engine, g.a))
		expect((await readFile(path)).equals(bytes)).toBe(true)
	})

	it('N3: non-ASCII text in titles, statements and notes reads back exactly, and survives an unrelated update of another field', async () => {
		const { engine, root } = await open()
		const text = '規格 ✏️ café – “引號” 𝒳 é'
		const { aliases } = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: text, summary: text, notes: `${text}\n第二行 ${text}` } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: text } },
		])
		const id = aliases['tmp:f']!
		await write(engine, [{ op: 'update', id, data: { title: text, summary: '只改摘要', notes: `${text}\n第二行 ${text}` } }], await revisions(engine, id))
		expect((await readSemanticNode(engine, 'feature', id))!.data).toEqual({ title: text, summary: '只改摘要', notes: `${text}\n第二行 ${text}`, rank: expect.any(String) })
		expect((await readSemanticNode(engine, 'rule', aliases['tmp:r']!))!.data.statement).toEqual([{ text }])
		// 檔案是 UTF-8，不轉成 \u 跳脫。
		expect(await readFile(join(root, 'semantic', 'features', `${id}.json`), 'utf8')).toContain(`"title": "${text}"`)
	})
})

describe('spec-tool regression: journal.unit.test.ts', () => {
	it('J1: when the content check of a later operation fails, the files an earlier operation would modify or create are as they were', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		const before = await semanticFiles(root)
		const error = await refusal(write(engine, [
			{ op: 'update', id: g.a, data: { title: 'A 改', summary: 'a' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:new', data: { title: '新的', summary: 'n' } },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:new', statement: '新的 Rule' } },
			{ op: 'create', kind: 'story', data: { ...STORY, motivates: ['tmp:new', g.a1], extra: true } },
		], await revisions(engine, g.a)))
		expect(error).toMatchObject({ code: 'semantic.invalid_node', diagnostics: [expect.objectContaining({ code: 'semantic.unknown_field', path: expect.stringContaining('/operations/3') })] })
		expect(await semanticFiles(root)).toEqual(before)
		expect(await validate(engine)).toEqual([])
	})

	it('J2: when an operation after a deletion fails, the deletion does not happen either', async () => {
		const { engine, root } = await open()
		const g = await graph(engine)
		const before = await semanticFiles(root)
		const error = await refusal(write(engine, [
			{ op: 'delete', id: g.scenario },
			{ op: 'delete', id: g.a1 },
			{ op: 'update', id: g.b, data: { title: '', summary: 'b' } },
		], await revisions(engine, g.scenario, g.a1, g.b)))
		expect(error.code).toBe('semantic.invalid_node')
		expect(await semanticFiles(root)).toEqual(before)
		expect((await view(engine, g.scenario))!.resource.deleted).toBe(false)
		expect(await order(engine, g.a)).toEqual([g.a1, g.a2])
	})
})

describe('spec-tool regression table (tests/spec-tool-regression.md)', () => {
	it('gives every spec-tool v1 unit test a row, and every row marked 保留 or 改寫 a test of the same ID in this file', async () => {
		const table = await readFile(join(import.meta.dirname, 'spec-tool-regression.md'), 'utf8')
		const rows = table.split('\n').map(line => /^\| ([A-Z]\d+) \| (.+?) \| .+? \| (保留|改寫|不搬)(?:：[^|]*)? \| ([^|]*) \| ([^|]*) \|$/.exec(line)).filter(match => match !== null).map(match => ({ id: match[1]!, name: match[2]!, handling: match[3]!, basis: match[4]!.trim(), landing: match[5]!.trim() }))
		// spec-tool c153b6b：15 個檔案、73 個測試案例。
		expect(rows).toHaveLength(73)
		expect(new Set(rows.map(row => row.id)).size).toBe(73)
		const counts: Record<string, number> = {}
		for (const row of rows) counts[row.id[0]!] = (counts[row.id[0]!] ?? 0) + 1
		expect(counts).toEqual({ W: 7, C: 6, G: 3, U: 6, K: 7, S: 8, Y: 8, P: 5, N: 3, J: 2, O: 11, L: 7 })
		const source = await readFile(import.meta.filename, 'utf8')
		const tested = [...source.matchAll(/^\tit\('([A-Z]\d+): /gm)].map(match => match[1]!)
		// 一個代號只有一個測試，而且沒有被跳過的。
		expect(new Set(tested).size).toBe(tested.length)
		expect(source).not.toMatch(/\b(?:it|describe)\.(?:skip|todo|only)\(/)
		const moved = rows.filter(row => row.handling !== '不搬')
		expect([...tested].sort()).toEqual(moved.map(row => row.id).sort())
		for (const row of rows) {
			// 每一列都有依據；不搬的列沒有落點，搬的列寫出測試檔。
			expect(row.basis, row.id).not.toBe('')
			if (row.handling === '不搬') expect(row.landing, row.id).toBe('—')
			else expect(row.landing, row.id).toContain('tests/spec-tool-regression.test.ts')
		}
		const stats = Object.fromEntries([...table.matchAll(/^\| (保留|改寫|不搬) \| (\d+) \|$/gm)].map(match => [match[1]!, Number(match[2])]))
		expect(stats).toEqual({ 保留: rows.filter(row => row.handling === '保留').length, 改寫: rows.filter(row => row.handling === '改寫').length, 不搬: rows.filter(row => row.handling === '不搬').length })
	})
})
