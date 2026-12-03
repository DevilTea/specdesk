import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { FileNativePersistence, FileNativePersistenceOptions } from '../src/persistence'
import { applySemanticBatch, MAX_SEMANTIC_BATCH_OPERATIONS, SemanticBatchError, type SemanticBatchInput, type SemanticOperation } from '../src/platform/semantic/batch'
import { createSemanticNode, readSemanticNode } from '../src/platform/semantic/nodes'
import { MAX_EMBEDDED_NODES } from '../src/platform/semantic/schema'
import { readSemanticNodeById, searchSemanticNodes, semanticOutline } from '../src/platform/semantic/reads'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { crashImage, listFiles, makeStorageProject } from './support/storage-project'

// 驗收依據（P1-03，docs/plan/phase-1.md）：「一批操作中任一個失敗，整批都沒有寫入；崩潰後依交易日誌復原；代號重複或沒有定義時
// 整批拒絕，回應附上代號 → ID 對照表」，以及 P1-01 review 留下的條件（同一列）：寫入一律經過 `nodes.ts`（內嵌 ID 由工具配發、
// 整份取代時省略沒有刪除的節點拒絕、沒有 `id` 的是新節點）、搬移不論呼叫端的順序都成立（兩個方向和 Rule、Clause 互轉）。
// 其他行為照 RFC：
// - 24 §1、D250：暫時代號 `tmp:`，交易裡先配發 ID 再換掉代號，寫進檔案的一律是內部 ID。
// - 11 §2：換 Feature、Rule 和 Clause 互轉都不改 ID（沿用 spec-tool 的 reparent、promote、demote）；D252：內嵌節點軟刪除、
//   同一個 ID 復原；D250：關係的目標種類不對、重複的關係在寫入時拒絕；D110：目標不存在、已軟刪除不擋寫入。
// - 11 §2〔推得：D110、D250〕：Rule 轉成 Clause 之後，其他節點指向它、種類不再允許的關係只產生診斷，不擋寫入（和 spec-tool
//   的 promote 不同）；這一批新加的關係照 D250 檢查。spec-tool 的 demote：Clause 轉成 Rule 時拿掉自己的 `constrains` 要明確。
// - 20 §7：跨資源寫入走交易日誌，崩潰之後復原成整批之前或整批之後。
// - `ExpectedRevisionMutation`（每個修改都帶讀到的 revision）、D230（衝突中的資源要帶目標版本的 revision）。
// 變更集、權限和 MCP 的部分在 platform-projects-semantic.test.ts 和 platform-projects-mcp.test.ts。

const cleanup: string[] = []

afterEach(async () => {
	const { rm } = await import('node:fs/promises')
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function openEngine(options: Partial<FileNativePersistenceOptions> = {}) {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS, ...options })
	return { engine, project, root: join(project.repo, '.specdesk') }
}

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

/** 用 ID 讀一個節點，只取找到的那一個（讀取略過的檔案另外測）。 */
const nodeById = async (engine: FileNativePersistence, id: string) => (await readSemanticNodeById(engine, id)).view

const steps = [{ keyword: 'when' as const, text: '送出' }, { keyword: 'then' as const, text: '看到結果' }]
const missingId = () => createUuidV7Generator()()

/** 一個 Feature（兩條 Rule）、另一個 Feature（一條 Rule）、一個 Contract（一條 Clause）。 */
async function graph(engine: FileNativePersistence) {
	const a = await createSemanticNode(engine, 'feature', { title: 'A', summary: 'a', rules: [{ statement: 'A1' }, { statement: 'A2', notes: '備註' }] })
	const b = await createSemanticNode(engine, 'feature', { title: 'B', summary: 'b', rules: [{ statement: 'B1' }] })
	const c = await createSemanticNode(engine, 'contract', { title: 'C', summary: 'c', constrains: [a.id], clauses: [{ statement: 'C1' }] })
	return {
		a, b, c,
		a1: a.data.rules[0]!.id, a2: a.data.rules[1]!.id, b1: b.data.rules[0]!.id, c1: c.data.clauses[0]!.id,
	}
}

async function revisionsOf(engine: FileNativePersistence, ...ids: string[]): Promise<Record<string, string>> {
	const result: Record<string, string> = {}
	for (const id of ids) {
		const found = await nodeById(engine, id)
		if (!found) throw new Error(`no ${id}`)
		result[found.resource.id] = found.resource.revision
	}
	return result
}

function batch(operations: readonly SemanticOperation[], expectedRevisions?: Record<string, string>): SemanticBatchInput {
	return { operations, ...(expectedRevisions ? { expectedRevisions } : {}) }
}

describe('semantic batch writes (P1-03; 24 §1, D67, D250)', () => {
	it('creates a Feature with its Rules, a Story and a Scenario in one batch through aliases, and answers the alias → ID map (acceptance)', async () => {
		const { engine, root } = await openEngine()
		const result = await applySemanticBatch(engine, batch([
			// Scenario 寫在前面：代號在交易一開始就配發，關係的目標可以是後面才建立的節點。
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '送出表單', steps, demonstrates: ['tmp:rule-title', 'tmp:f'] } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '表單', summary: '送出表單', rules: [{ statement: '標題必填', alias: 'tmp:rule-title' }, { statement: '內容可以空白' }] } },
			{ op: 'create', kind: 'story', data: { title: '撰寫', actor: 'PM', goal: '送出', value: '紀錄', motivates: ['tmp:f'] } },
		]))
		expect(Object.keys(result.aliases).sort()).toEqual(['tmp:f', 'tmp:rule-title', 'tmp:s'])
		const featureId = result.aliases['tmp:f']!
		const feature = await readSemanticNode(engine, 'feature', featureId)
		expect(feature?.data.rules.map(rule => rule.id)[0]).toBe(result.aliases['tmp:rule-title'])
		const scenario = await readSemanticNode(engine, 'scenario', result.aliases['tmp:s']!)
		expect([...scenario!.data.demonstrates].sort()).toEqual([featureId, result.aliases['tmp:rule-title']].sort())
		expect(result.operations.map(item => [item.op, item.kind])).toEqual([['create', 'scenario'], ['create', 'feature'], ['create', 'story']])
		expect(result.resources.map(item => item.action)).toEqual(['create', 'create', 'create'])
		// 寫進檔案的一律是內部 ID，沒有代號（24 §1）。
		for (const file of await listFiles(join(root, 'semantic'))) expect(await readFile(join(root, 'semantic', file), 'utf8')).not.toContain('tmp:')
	})

	it('writes nothing when any operation fails, including the last one or the storage engine\'s own check', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		const before = await listFiles(root)
		const bytes = await readFile(join(root, 'semantic', 'features', `${g.a.id}.json`))
		const step = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S', rules: [] } },
			{ op: 'update', id: g.a1, data: { statement: '改過' } },
			{ op: 'create', kind: 'scenario', data: { title: 'S', steps: [{ keyword: 'then', text: 'x' }, { keyword: 'when', text: 'y' }], demonstrates: ['tmp:f'] } },
		], await revisionsOf(engine, g.a1))))
		expect(step).toMatchObject({ code: 'semantic.invalid_node', diagnostics: [expect.objectContaining({ code: 'semantic.step_order', path: '/operations/2/data/steps' })] })
		// 種類不對是儲存引擎在寫入時檢查的（跨資源）：同樣整批不寫。
		const kind = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S', rules: [] } },
			{ op: 'create', kind: 'story', data: { title: 'T', actor: 'A', goal: 'G', value: 'V', motivates: [g.a1] } },
		])))
		expect(kind).toMatchObject({ code: 'semantic.invalid_node', diagnostics: [expect.objectContaining({ code: 'semantic.relation_target_kind', path: '/operations/1/data/motivates/0' })] })
		expect(await listFiles(root)).toEqual(before)
		expect(await readFile(join(root, 'semantic', 'features', `${g.a.id}.json`))).toEqual(bytes)
	})

	it('checks a forward alias reference against the whole batch: a relation to a node created later of the wrong kind is refused', async () => {
		const { engine } = await openEngine()
		const refused = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'scenario', data: { title: 'S', steps, demonstrates: ['tmp:story'] } },
			{ op: 'create', kind: 'story', alias: 'tmp:story', data: { title: 'T', actor: 'A', goal: 'G', value: 'V', motivates: [missingId()] } },
		])))
		expect(refused.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.relation_target_kind', path: '/operations/0/data/demonstrates/0' })])
	})

	it('refuses the whole batch for a duplicate, undefined or malformed alias, or an alias on a node that keeps its id (D250)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		const before = await listFiles(root)
		const duplicate = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'feature', alias: 'tmp:x', data: { title: 'F', summary: 'S', rules: [{ statement: 'R', alias: 'tmp:x' }] } },
		])))
		expect(duplicate).toMatchObject({ code: 'semantic.invalid_batch', diagnostics: [{ code: 'semantic.alias_duplicate', path: '/operations/0/data/rules/0/alias' }] })
		const undefinedAlias = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'story', data: { title: 'T', actor: 'A', goal: 'G', value: 'V', motivates: ['tmp:nowhere'] } },
			{ op: 'relate', id: 'tmp:also-nowhere', relation: 'motivates', add: [g.a.id] },
		])))
		expect(undefinedAlias.diagnostics.map(item => [item.code, item.path])).toEqual([
			['semantic.alias_undefined', '/operations/0/data/motivates/0'],
			['semantic.alias_undefined', '/operations/1/id'],
		])
		const malformed = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'feature', data: { title: 'F', summary: 'S', rules: [{ statement: 'R', alias: 'rule1' }] } },
		])))
		expect(malformed.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.invalid_alias', path: '/operations/0/data/rules/0/alias' })])
		const kept = await refusal(applySemanticBatch(engine, batch([
			{ op: 'update', id: g.b.id, data: { title: 'B', summary: 'b', rules: [{ id: g.b1, statement: 'B1', alias: 'tmp:b1' }] } },
		], await revisionsOf(engine, g.b.id))))
		expect(kept.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.invalid_alias', path: '/operations/0/data/rules/0/alias' })])
		expect(await listFiles(root)).toEqual(before)
	})

	it('treats every ID position as an internal ID or a tmp: alias: a real ID from elsewhere is not found, and a non-ID is refused', async () => {
		const { engine, project } = await openEngine()
		// 另一個變更集（另一個 worktree）裡的節點，在這個變更集裡不存在。
		const other = project.open(await project.worktree('other'), { collections: PRODUCT_RESOURCE_COLLECTIONS })
		const elsewhere = await createSemanticNode(other, 'feature', { title: 'F', summary: 'S', rules: [{ statement: 'R' }] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: elsewhere.id, data: { title: 'F', summary: 'S', rules: [] } }], { [elsewhere.id]: elsewhere.revision }))))
			.toMatchObject({ code: 'semantic.node_not_found', diagnostics: [expect.objectContaining({ path: '/operations/0/id' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'delete', id: 'feature1' }])))).toMatchObject({ code: 'semantic.invalid_batch', diagnostics: [expect.objectContaining({ code: 'semantic.invalid_id' })] })
		// 關係的目標不存在照 D110 不擋寫入（之後的檢查標出來）。
		const created = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'story', data: { title: 'T', actor: 'A', goal: 'G', value: 'V', motivates: [elsewhere.id] } }]))
		expect(created.resources).toHaveLength(1)
	})

	it('reads each other resource once per batch while checking content, however many resources the batch writes (P1-01 review: kind resolution cost)', async () => {
		const { engine, root } = await openEngine()
		const features = []
		for (let index = 0; index < 8; index++) features.push(await createSemanticNode(engine, 'feature', { title: `F${index}`, summary: 's', rules: [{ statement: `R${index}` }] }))
		const untouched = join(root, 'semantic', 'features', `${features[7]!.id}.json`).slice(root.length + 1)
		const reads: string[] = []
		const original = engine.readOptionalBytesUnlocked.bind(engine)
		engine.readOptionalBytesUnlocked = async (path: string) => {
			reads.push(path)
			return original(path)
		}
		const touched = features.slice(0, 5)
		await applySemanticBatch(engine, batch(touched.map(feature => ({ op: 'update', id: feature.data.rules[0]!.id, data: { statement: '改過' } })), Object.fromEntries(touched.map(feature => [feature.id, feature.revision]))))
		// 一次是批次寫入找內嵌節點時掃過所有 Feature，一次是儲存引擎的內容檢查（整批共用）；不是每個寫到的資源各掃一次。
		expect(reads.filter(path => path === untouched).length).toBeLessThanOrEqual(2)
	})

	it('refuses an empty or oversized batch', async () => {
		const { engine } = await openEngine()
		expect(await refusal(applySemanticBatch(engine, batch([])))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.batch_size' })] })
		const many: SemanticOperation[] = Array.from({ length: MAX_SEMANTIC_BATCH_OPERATIONS + 1 }, () => ({ op: 'create', kind: 'feature', data: { title: 'F', summary: 'S', rules: [] } }))
		expect(await refusal(applySemanticBatch(engine, batch(many)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.batch_size' })] })
	})
})

describe('every batch write goes through nodes.ts (P1-01 review)', () => {
	it('keeps embedded IDs, gives a node without id a new one, refuses a caller-chosen embedded ID and an omitted live node, and keeps deleted ones', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		// 先軟刪除 A2（D252）。
		await applySemanticBatch(engine, batch([{ op: 'delete', id: g.a2 }], await revisionsOf(engine, g.a.id)))
		const omitted = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', owner: g.b.id, data: { statement: 'B2' } },
			{ op: 'update', id: g.b.id, data: { title: 'B', summary: 'b', rules: [{ statement: '只有新的' }] } },
		], await revisionsOf(engine, g.b.id))))
		expect(omitted.diagnostics.map(item => item.code)).toEqual(['semantic.embedded_node_omitted', 'semantic.embedded_node_omitted'])
		const chosen = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'feature', data: { title: 'F', summary: 'S', rules: [{ id: missingId(), statement: 'R' }] } },
		])))
		expect(chosen.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.id_assigned_by_caller', path: '/operations/0/data/rules/0/id' })])
		expect((await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', owner: g.b.id, data: { id: missingId(), statement: 'R' } }], await revisionsOf(engine, g.b.id))))).diagnostics)
			.toEqual([expect.objectContaining({ code: 'semantic.id_assigned_by_caller', path: '/operations/0/data/id' })])
		// A2 已刪除：整份取代時省略它照原樣保留；A1 帶 id 保留；沒有 id 的是新的。
		const updated = await applySemanticBatch(engine, batch([
			{ op: 'update', id: g.a.id, data: { title: 'A', summary: 'a', rules: [{ statement: '新的' }, { id: g.a1, statement: 'A1 改過' }] } },
		], await revisionsOf(engine, g.a.id)))
		const stored = await readSemanticNode(engine, 'feature', g.a.id, { includeDeletedNodes: true })
		expect(stored!.data.rules.map(rule => [rule.statement, rule.deleted === true])).toEqual([['新的', false], ['A1 改過', false], ['A2', true]])
		expect(stored!.data.rules[1]!.id).toBe(g.a1)
		expect(stored!.data.rules[2]!.id).toBe(g.a2)
		expect(updated.resources).toEqual([expect.objectContaining({ id: g.a.id, action: 'update', revision: stored!.revision })])
	})

	it('adds, updates, soft-deletes and restores a single Rule or Clause by its ID (D252)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const added = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'clause', owner: g.c.id, alias: 'tmp:c2', data: { statement: 'C2', constrains: [g.a1] } },
			{ op: 'update', id: g.c1, data: { statement: 'C1 改過', notes: '為什麼' } },
			{ op: 'delete', id: g.a2 },
		], await revisionsOf(engine, g.c.id, g.a.id)))
		const c2 = added.aliases['tmp:c2']!
		expect(added.operations[0]).toMatchObject({ kind: 'clause', id: c2, owner: { kind: 'contract', id: g.c.id } })
		expect((await readSemanticNode(engine, 'contract', g.c.id))!.data.clauses).toEqual([{ id: g.c1, statement: 'C1 改過', notes: '為什麼' }, { id: c2, statement: 'C2', constrains: [g.a1] }])
		expect((await readSemanticNode(engine, 'feature', g.a.id))!.data.rules.map(rule => rule.id)).toEqual([g.a1])
		expect(await nodeById(engine, g.a2)).toMatchObject({ node: { kind: 'rule', deleted: true, data: { statement: 'A2', notes: '備註' } } })
		// 已刪除的節點不能改、不能再刪；復原用同一個 ID，內容不變。
		const revisions = await revisionsOf(engine, g.a.id)
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.a2, data: { statement: 'x' } }], revisions)))).toMatchObject({ code: 'semantic.resource_deleted', diagnostics: [expect.objectContaining({ code: 'semantic.node_deleted' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'delete', id: g.a2 }], revisions)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.node_deleted' })] })
		await applySemanticBatch(engine, batch([{ op: 'restore', id: g.a2 }], revisions))
		expect((await readSemanticNode(engine, 'feature', g.a.id))!.data.rules).toEqual([{ id: g.a1, statement: 'A1' }, { id: g.a2, statement: 'A2', notes: '備註' }])
	})

	it('soft-deletes and restores a resource, but not together with other changes to it in the same batch (D58)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await applySemanticBatch(engine, batch([{ op: 'delete', id: g.b.id }], await revisionsOf(engine, g.b.id)))
		expect(await readSemanticNode(engine, 'feature', g.b.id)).toMatchObject({ deleted: true })
		const revisions = await revisionsOf(engine, g.b.id)
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', owner: g.b.id, data: { statement: 'x' } }], revisions)))).toMatchObject({ code: 'semantic.resource_deleted' })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'restore', id: g.b.id }, { op: 'update', id: g.b1, data: { statement: 'x' } }], revisions)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.batch_conflicting_operations', path: '/operations/1' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S', rules: [] } }, { op: 'delete', id: 'tmp:f' }])))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.batch_conflicting_operations' })] })
		await applySemanticBatch(engine, batch([{ op: 'restore', id: g.b.id }], revisions))
		expect(await readSemanticNode(engine, 'feature', g.b.id)).toMatchObject({ deleted: false, data: { rules: [{ id: g.b1, statement: 'B1' }] } })
	})
})

describe('moving Rules and Clauses keeps their IDs (11 §2, spec-tool reparent, promote, demote)', () => {
	async function rulesOf(engine: FileNativePersistence, id: string) {
		return (await readSemanticNode(engine, 'feature', id, { includeDeletedNodes: true }))!.data.rules
	}

	it('moves a Rule from A to B and from B to A, in either order with other operations, without a deletion mark in the source', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await applySemanticBatch(engine, batch([{ op: 'move', id: g.a2, to: g.b.id }], await revisionsOf(engine, g.a.id, g.b.id)))
		expect(await rulesOf(engine, g.a.id)).toEqual([{ id: g.a1, statement: 'A1' }])
		expect(await rulesOf(engine, g.b.id)).toEqual([{ id: g.b1, statement: 'B1' }, { id: g.a2, statement: 'A2', notes: '備註' }])
		// 反方向，前後再改兩個 Feature：搬進來的節點在目的地可以用 id 保留、在來源不再存在。
		await applySemanticBatch(engine, batch([
			{ op: 'update', id: g.b.id, data: { title: 'B 改過', summary: 'b', rules: [{ id: g.a2, statement: 'A2' }, { id: g.b1, statement: 'B1' }] } },
			{ op: 'move', id: g.a2, to: g.a.id },
			{ op: 'update', id: g.a.id, data: { title: 'A', summary: 'a', rules: [{ id: g.a2, statement: 'A2 回來了' }, { id: g.a1, statement: 'A1' }] } },
		], await revisionsOf(engine, g.a.id, g.b.id)))
		expect(await rulesOf(engine, g.a.id)).toEqual([{ id: g.a2, statement: 'A2 回來了' }, { id: g.a1, statement: 'A1' }])
		expect(await rulesOf(engine, g.b.id)).toEqual([{ id: g.b1, statement: 'B1' }])
		expect((await readSemanticNode(engine, 'feature', g.b.id))!.data.title).toBe('B 改過')
	})

	it('swaps Rules between two Features in one batch (the storage engine checks the batch as a whole)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await applySemanticBatch(engine, batch([
			{ op: 'move', id: g.a1, to: g.b.id },
			{ op: 'move', id: g.b1, to: g.a.id },
		], await revisionsOf(engine, g.a.id, g.b.id)))
		expect((await rulesOf(engine, g.a.id)).map(rule => rule.id)).toEqual([g.a2, g.b1])
		expect((await rulesOf(engine, g.b.id)).map(rule => rule.id)).toEqual([g.a1])
	})

	it('moves a Rule into a Feature created in the same batch, and a moved node can be moved again', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const result = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'feature', alias: 'tmp:new', data: { title: 'N', summary: 'n', rules: [] } },
			{ op: 'move', id: g.a1, to: 'tmp:new' },
			{ op: 'move', id: g.a1, to: g.b.id },
		], await revisionsOf(engine, g.a.id, g.b.id)))
		expect(await rulesOf(engine, result.aliases['tmp:new']!)).toEqual([])
		expect((await rulesOf(engine, g.b.id)).map(rule => rule.id)).toEqual([g.b1, g.a1])
		expect((await rulesOf(engine, g.a.id)).map(rule => rule.id)).toEqual([g.a2])
	})

	it('turns a Rule into a Clause and back with the same ID; Scenarios demonstrating it stay valid', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const s = await createSemanticNode(engine, 'scenario', { title: 'S', steps, demonstrates: [g.a2] })
		const promoted = await applySemanticBatch(engine, batch([{ op: 'move', id: g.a2, to: g.c.id, constrains: [g.b.id] }], await revisionsOf(engine, g.a.id, g.c.id)))
		expect(promoted.operations[0]).toMatchObject({ kind: 'clause', id: g.a2, owner: { kind: 'contract', id: g.c.id } })
		expect((await readSemanticNode(engine, 'contract', g.c.id))!.data.clauses).toEqual([{ id: g.c1, statement: 'C1' }, { id: g.a2, statement: 'A2', notes: '備註', constrains: [g.b.id] }])
		expect(await nodeById(engine, g.a2)).toMatchObject({ node: { kind: 'clause' } })
		// Clause → Rule：自己的 constrains 要明確拿掉。
		const revisions = await revisionsOf(engine, g.c.id, g.b.id)
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'move', id: g.a2, to: g.b.id }], revisions)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.conversion_drops_relation', path: '/operations/0/dropConstrains' })] })
		await applySemanticBatch(engine, batch([{ op: 'move', id: g.a2, to: g.b.id, dropConstrains: true }], revisions))
		expect(await rulesOf(engine, g.b.id)).toEqual([{ id: g.b1, statement: 'B1' }, { id: g.a2, statement: 'A2', notes: '備註' }])
		// Scenario 的 demonstrates 不受影響（Rule、Clause 都是允許的目標），改寫它照樣通過內容檢查。
		expect(await readSemanticNode(engine, 'scenario', s.id)).toMatchObject({ data: { demonstrates: [g.a2] } })
		await applySemanticBatch(engine, batch([{ op: 'update', id: s.id, data: { title: 'S2', steps, demonstrates: [g.a2] } }], await revisionsOf(engine, s.id)))
	})

	// 11 §2〔推得：D110、D250〕：轉換之後其他節點指向它、種類不再允許的關係只產生診斷，不擋寫入；這一批新加的關係照樣檢查。
	it('turns a Rule into a Clause even while other Clauses constrain it, in another Contract or in the target itself, and keeps those Contracts writable (D110)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await applySemanticBatch(engine, batch([{ op: 'relate', id: g.c1, relation: 'constrains', add: [g.a2] }], await revisionsOf(engine, g.c.id)))
		const other = await createSemanticNode(engine, 'contract', { title: 'D', summary: 'd', constrains: [g.b.id], clauses: [{ statement: 'D1', constrains: [g.a1] }] })
		const d1 = other.data.clauses[0]!.id
		// C1 在另一個 Contract（C）裡指向 A2；同一批也改了 C 的另一個欄位，C 照樣寫得進去（C1 的關係不是這一批新加的）。
		await applySemanticBatch(engine, batch([
			{ op: 'move', id: g.a2, to: other.id },
			{ op: 'create', kind: 'clause', owner: g.c.id, data: { statement: 'C2' } },
		], await revisionsOf(engine, g.a.id, g.c.id, other.id)))
		expect(await nodeById(engine, g.a2)).toMatchObject({ node: { kind: 'clause' }, resource: { id: other.id } })
		expect((await readSemanticNode(engine, 'contract', g.c.id))!.data.clauses[0]).toEqual({ id: g.c1, statement: 'C1', constrains: [g.a2] })
		// 目的地自己的 Clause（D1）指向的 Rule 搬進同一個 Contract：一樣寫得進去。
		await applySemanticBatch(engine, batch([{ op: 'move', id: g.a1, to: other.id }], await revisionsOf(engine, g.a.id, other.id)))
		expect((await readSemanticNode(engine, 'contract', other.id))!.data.clauses.map(clause => clause.id)).toEqual([d1, g.a2, g.a1])
		// 之後改寫這兩個 Contract 的其他內容也不被原本就在的關係擋住。
		await applySemanticBatch(engine, batch([{ op: 'update', id: d1, data: { statement: 'D1 改過', constrains: [g.a1] } }, { op: 'update', id: g.c1, data: { statement: 'C1 改過', constrains: [g.a2] } }], await revisionsOf(engine, other.id, g.c.id)))
		// 這一批新加、指向 Clause 的關係照樣拒絕（D250）：同一批轉換之後才加的也一樣。
		const added = await refusal(applySemanticBatch(engine, batch([{ op: 'relate', id: g.c1, relation: 'constrains', add: [g.a1] }], await revisionsOf(engine, g.c.id))))
		expect(added).toMatchObject({ code: 'semantic.invalid_node', diagnostics: [expect.objectContaining({ code: 'semantic.relation_target_kind' })] })
		const sameBatch = await refusal(applySemanticBatch(engine, batch([
			{ op: 'move', id: g.b1, to: g.c.id },
			{ op: 'relate', id: d1, relation: 'constrains', add: [g.b1] },
		], await revisionsOf(engine, g.b.id, g.c.id, other.id))))
		expect(sameBatch.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.relation_target_kind', path: '/operations/1' })])
	})

	it('refuses to turn a Rule marked uiNotNeeded into a Clause until the flag is cleared (RFC open question, refused for now)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const flagged = await createSemanticNode(engine, 'feature', { title: 'U', summary: 'u', rules: [{ statement: 'U1', uiNotNeeded: true }] })
		const u1 = flagged.data.rules[0]!.id
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'move', id: u1, to: g.c.id }], await revisionsOf(engine, flagged.id, g.c.id))))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.conversion_drops_field' })] })
		await applySemanticBatch(engine, batch([{ op: 'update', id: u1, data: { statement: 'U1' } }, { op: 'move', id: u1, to: g.c.id }], await revisionsOf(engine, flagged.id, g.c.id)))
	})

	it('moves only live Rules and Clauses into a Feature or a Contract', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const s = await createSemanticNode(engine, 'scenario', { title: 'S', steps, demonstrates: [g.a1] })
		const revisions = await revisionsOf(engine, g.a.id, g.b.id)
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'move', id: g.a.id, to: g.b.id }], revisions)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.invalid_move' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'move', id: g.a1, to: s.id }], revisions)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.invalid_owner', path: '/operations/0/to' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'move', id: g.a1, to: g.b.id, dropConstrains: true }], revisions)))).toMatchObject({ diagnostics: [expect.objectContaining({ path: '/operations/0/dropConstrains' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'delete', id: g.a1 }, { op: 'move', id: g.a1, to: g.b.id }], revisions)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.node_deleted' })] })
	})
})

describe('relation edits (11 §2, D110, D250)', () => {
	it('adds and removes targets; refuses a duplicate, a missing removal, a relation the node does not have and a target of the wrong kind; accepts a missing target', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const story = await createSemanticNode(engine, 'story', { title: 'T', actor: 'A', goal: 'G', value: 'V', motivates: [g.a.id] })
		const revisions = await revisionsOf(engine, story.id)
		const missing = missingId()
		await applySemanticBatch(engine, batch([{ op: 'relate', id: story.id, relation: 'motivates', add: [g.b.id, missing], remove: [g.a.id] }], revisions))
		expect((await readSemanticNode(engine, 'story', story.id))!.data.motivates).toEqual([g.b.id, missing].sort())
		const next = await revisionsOf(engine, story.id)
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'relate', id: story.id, relation: 'motivates', add: [g.b.id] }], next)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.duplicate_relation', path: '/operations/0/add/0' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'relate', id: story.id, relation: 'motivates', remove: [g.a.id] }], next)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.relation_not_found', path: '/operations/0/remove/0' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'relate', id: story.id, relation: 'demonstrates', add: [g.a1] }], next)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.invalid_relation' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'relate', id: story.id, relation: 'motivates', add: [g.a1] }], next)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.relation_target_kind', path: '/operations/0' })] })
		// Clause 的 constrains：拿掉最後一個目標不等於回到 Contract 的範圍（11 §2：有寫就不能是空的），拒絕。
		await applySemanticBatch(engine, batch([{ op: 'relate', id: g.c1, relation: 'constrains', add: [g.a1] }], await revisionsOf(engine, g.c.id)))
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'relate', id: g.c1, relation: 'constrains', remove: [g.a1] }], await revisionsOf(engine, g.c.id))))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.required', path: '/operations/0' })] })
	})
})

describe('expected revisions (ExpectedRevisionMutation, D230)', () => {
	it('needs the current revision of every existing resource the batch changes, and checks any other revision it is given', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const missing = await refusal(applySemanticBatch(engine, batch([{ op: 'move', id: g.a1, to: g.b.id }], await revisionsOf(engine, g.a.id))))
		expect(missing).toMatchObject({ code: 'semantic.revision_conflict', diagnostics: [expect.objectContaining({ code: 'semantic.expected_revision_required', message: expect.stringContaining(g.b.id) })] })
		const stale = { ...await revisionsOf(engine, g.a.id, g.b.id) }
		await applySemanticBatch(engine, batch([{ op: 'update', id: g.b1, data: { statement: 'B1 改過' } }], await revisionsOf(engine, g.b.id)))
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'move', id: g.a1, to: g.b.id }], stale)))).toMatchObject({ code: 'semantic.revision_conflict', diagnostics: [expect.objectContaining({ path: `/expectedRevisions/${g.b.id}` })] })
		// 沒有改到的資源也照樣比對；不是資源的 key 拒絕。
		const fresh = await revisionsOf(engine, g.a.id, g.b.id)
		const two: SemanticOperation[] = [{ op: 'update', id: g.a1, data: { statement: 'x' } }, { op: 'update', id: g.b1, data: { statement: 'y' } }]
		expect(await refusal(applySemanticBatch(engine, batch(two, { ...fresh, [g.c.id]: 'r_stale' })))).toMatchObject({ diagnostics: [expect.objectContaining({ path: `/expectedRevisions/${g.c.id}` })] })
		expect(await refusal(applySemanticBatch(engine, batch(two, { ...fresh, [g.a1]: 'r' })))).toMatchObject({ code: 'semantic.invalid_batch', diagnostics: [expect.objectContaining({ code: 'semantic.node_not_found' })] })
		// 內容沒有改變的操作不寫入，也不需要 revision。
		expect(await applySemanticBatch(engine, batch([{ op: 'move', id: g.a1, to: g.a.id }]))).toMatchObject({ resources: [] })
	})

	it('names a conflicted resource whose target revision is missing or stale (D230)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const conflicted = new Set([g.a.id])
		const missing = await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.a1, data: { statement: 'x' } }]), { conflicted }))
		expect(missing.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.conflict_revision_required', message: expect.stringContaining('D230') })])
		const stale = await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.a1, data: { statement: 'x' } }], { [g.a.id]: 'r_ours' }), { conflicted }))
		expect(stale.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.revision_conflict', message: expect.stringContaining('target') })])
		await applySemanticBatch(engine, batch([{ op: 'update', id: g.a1, data: { statement: 'x' } }], await revisionsOf(engine, g.a.id)), { conflicted })
	})
})

describe('crash recovery (20 §7)', () => {
	it.each([
		['before the commit mark: rolled back to before the batch', 'transaction.before_commit', 'before'],
		['after the commit mark: the whole batch', 'transaction.after_commit', 'after'],
	] as const)('recovers a batch interrupted %s', async (_label, point, expected) => {
		const { engine, project, root } = await openEngine()
		const g = await graph(engine)
		const before = new Map<string, Buffer>()
		for (const file of await listFiles(root)) before.set(file, await readFile(join(root, file)))
		const image = crashImage(project.base, point)
		const crashing: FileNativePersistence = project.open(project.repo, {
			collections: PRODUCT_RESOURCE_COLLECTIONS,
			async fault(at) {
				if (at !== point || image.captured) return
				await image.capture(root, crashing.stateDirectory)
				throw new Error('simulated crash')
			},
		})
		await applySemanticBatch(crashing, batch([
			{ op: 'move', id: g.a2, to: g.b.id },
			{ op: 'create', kind: 'scenario', data: { title: 'S', steps, demonstrates: [g.a2] } },
		], await revisionsOf(engine, g.a.id, g.b.id))).catch(() => undefined)
		await image.restore()
		const reopened = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
		await reopened.recover()
		const files = await listFiles(root)
		if (expected === 'before') {
			expect(files).toEqual([...before.keys()])
			for (const [file, bytes] of before) expect(await readFile(join(root, file)), file).toEqual(bytes)
		}
		else {
			expect(files.filter(file => file.startsWith('semantic/scenarios/'))).toHaveLength(1)
			expect((await readSemanticNode(reopened, 'feature', g.b.id))!.data.rules.map(rule => rule.id)).toEqual([g.b1, g.a2])
			expect((await readSemanticNode(reopened, 'feature', g.a.id))!.data.rules.map(rule => rule.id)).toEqual([g.a1])
		}
	})
})

describe('focused reads (P1-03; 24 §1, D252)', () => {
	it('reads one node with its resource revision, an outline in pages, and searches text; deleted nodes only on request', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await applySemanticBatch(engine, batch([{ op: 'delete', id: g.a2 }], await revisionsOf(engine, g.a.id)))
		await applySemanticBatch(engine, batch([{ op: 'delete', id: g.c.id }], await revisionsOf(engine, g.c.id)))
		const rule = await nodeById(engine, g.a1)
		const feature = await readSemanticNode(engine, 'feature', g.a.id)
		expect(rule).toEqual({ node: { kind: 'rule', id: g.a1, deleted: false, data: { statement: 'A1' } }, resource: { kind: 'feature', id: g.a.id, revision: feature!.revision, deleted: false, title: 'A' }, diagnostics: [] })
		expect((await nodeById(engine, g.a.id))!.node.data).toEqual({ title: 'A', summary: 'a', rules: [{ id: g.a1, statement: 'A1' }] })
		expect(await nodeById(engine, missingId())).toBeUndefined()
		const outline = await semanticOutline(engine)
		expect(outline.entries.map(entry => entry.id)).toEqual([g.a.id, g.b.id].sort())
		expect(outline.entries.find(entry => entry.id === g.a.id)).toEqual({ kind: 'feature', id: g.a.id, revision: feature!.revision, title: 'A', rules: [{ id: g.a1, kind: 'rule', statement: 'A1' }] })
		const all = await semanticOutline(engine, { includeDeleted: true })
		expect(all.entries.map(entry => entry.id)).toContain(g.c.id)
		expect(all.entries.find(entry => entry.id === g.a.id)!.rules).toEqual([{ id: g.a1, kind: 'rule', statement: 'A1' }, { id: g.a2, kind: 'rule', statement: 'A2', deleted: true }])
		const first = await semanticOutline(engine, { limit: 1 })
		expect(first.entries).toHaveLength(1)
		const second = await semanticOutline(engine, { limit: 1, cursor: first.nextCursor! })
		expect(second).toEqual({ entries: [expect.objectContaining({ id: [g.a.id, g.b.id].sort()[1] })], diagnostics: [] })
		const found = await searchSemanticNodes(engine, { query: 'a2' })
		expect(found).toEqual({ matches: [], truncated: false, diagnostics: [] })
		const a = await searchSemanticNodes(engine, { query: 'a' })
		expect(a.matches.map(match => [match.kind, match.id, match.fields])).toEqual([['feature', g.a.id, ['/title', '/summary']], ['rule', g.a1, ['/statement']]])
		expect((await searchSemanticNodes(engine, { query: 'a', limit: 1 })).truncated).toBe(true)
		expect((await searchSemanticNodes(engine, { query: '1', kinds: ['rule'] })).matches.map(match => match.id).sort()).toEqual([g.a1, g.b1].sort())
	})
})


// ---- PR #76 review ----

describe('limits keep one batch from holding the change set for long (P1-03 review)', () => {
	it('keeps relation edits on a node with 1000 targets fast, and refuses over-cap relations and batches', async () => {
		const { engine } = await openEngine()
		const targets = Array.from({ length: 1000 }, () => missingId())
		const story = await createSemanticNode(engine, 'story', { title: 'T', actor: 'A', goal: 'G', value: 'V', motivates: targets })
		// 每個操作換掉一半的目標：一批最多 10000 個目標，這就是同一個節點上能做到的最壞情況（review 量到 N=40 要 19 秒）。
		let current = targets
		const operations: SemanticOperation[] = Array.from({ length: 10 }, () => {
			const remove = current.slice(0, 500)
			const add = Array.from({ length: 500 }, () => missingId())
			current = [...current.slice(500), ...add]
			return { op: 'relate', id: story.id, relation: 'motivates', remove, add }
		})
		const started = performance.now()
		await applySemanticBatch(engine, batch(operations, { [story.id]: story.revision }))
		// 寬鬆的上限：review 量到的二次方行為在這個量級要幾十秒。
		expect(performance.now() - started).toBeLessThan(15_000)
		expect((await readSemanticNode(engine, 'story', story.id))!.data.motivates).toHaveLength(1000)
		// 單一關係最多 1000 個目標，每一條寫入路徑都檢查（單一寫入也是）。
		const tooMany = await refusal(applySemanticBatch(engine, batch([{ op: 'relate', id: story.id, relation: 'motivates', add: [missingId()] }], await revisionsOf(engine, story.id))))
		expect(tooMany.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.too_many_targets' })])
		// 一批的關係目標總數有上限。
		const big: SemanticOperation[] = Array.from({ length: 11 }, () => ({ op: 'create', kind: 'story', data: { title: 'T', actor: 'A', goal: 'G', value: 'V', motivates: Array.from({ length: 1000 }, () => missingId()) } }))
		expect(await refusal(applySemanticBatch(engine, batch(big)))).toMatchObject({ code: 'semantic.invalid_batch', diagnostics: [expect.objectContaining({ code: 'semantic.batch_too_large', path: '/operations' })] })
	})
})

describe('duplicate embedded IDs across files (D255)', () => {
	/** 兩個 Feature 都有沒刪除的同一條 Rule（例如兩個變更集各自搬了它，先後 merge）：直接在磁碟上做出這個狀態。 */
	async function duplicated() {
		const opened = await openEngine()
		const g = await graph(opened.engine)
		const path = join(opened.root, 'semantic', 'features', `${g.b.id}.json`)
		const stored = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown> & { rules: unknown[] }
		await writeFile(path, `${JSON.stringify({ ...stored, rules: [...stored.rules, { id: g.a2, statement: 'A2 的另一份' }] }, null, 2)}\n`)
		return { ...opened, g }
	}

	it('keeps both files writable, asks which copy to act on, and removes one copy without a deletion mark while another live copy remains', async () => {
		const { engine, g } = await duplicated()
		// 兩個檔案都照樣寫得進去（只拒絕這次新加的重複）。
		await applySemanticBatch(engine, batch([
			{ op: 'update', id: g.a.id, data: { title: 'A 改過', summary: 'a', rules: [{ id: g.a1, statement: 'A1' }, { id: g.a2, statement: 'A2', notes: '備註' }] } },
			{ op: 'update', id: g.b1, data: { statement: 'B1 改過' } },
		], await revisionsOf(engine, g.a.id, g.b.id)))
		const revisions = await revisionsOf(engine, g.a.id, g.b.id)
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.a2, data: { statement: 'x' } }], revisions)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.ambiguous_node', path: '/operations/0/id' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'delete', id: g.a2, owner: g.c.id }], revisions)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.invalid_owner', path: '/operations/0/owner' })] })
		// 拿掉 B 裡的那一份：不留刪除標記；A 的那一份不受影響。
		const removed = await applySemanticBatch(engine, batch([{ op: 'delete', id: g.a2, owner: g.b.id }], revisions))
		expect(removed.operations[0]).toMatchObject({ op: 'delete', removedDuplicate: true, owner: { id: g.b.id } })
		expect((await readSemanticNode(engine, 'feature', g.b.id, { includeDeletedNodes: true }))!.data.rules).toEqual([{ id: g.b1, statement: 'B1 改過' }])
		expect((await readSemanticNode(engine, 'feature', g.a.id))!.data.rules.map(rule => rule.id)).toEqual([g.a1, g.a2])
		// 最後一份照 D252 軟刪除，不需要 owner。
		await applySemanticBatch(engine, batch([{ op: 'delete', id: g.a2 }], await revisionsOf(engine, g.a.id)))
		expect(await nodeById(engine, g.a2)).toMatchObject({ node: { deleted: true }, resource: { id: g.a.id } })
	})

	it('still refuses a duplicate this write introduces', async () => {
		const { engine, g } = await duplicated()
		// 把 A 的 A2 搬進已經有一份的 B：同一個檔案裡重複。
		const moved = await refusal(applySemanticBatch(engine, batch([{ op: 'move', id: g.a2, owner: g.a.id, to: g.b.id }], await revisionsOf(engine, g.a.id, g.b.id))))
		expect(moved.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.duplicate_node_id' })])
		// 繞過批次工具，直接把 A1 寫進 C 當成 Clause：A1 是新加進 C 的、已經是 A 的 Rule。
		const c = (await readSemanticNode(engine, 'contract', g.c.id))!
		const direct = engine.collection('contract').update({ id: g.c.id, expectedRevision: c.revision, data: { ...c.data, clauses: [...c.data.clauses, { id: g.a1, statement: 'X' }] } as never })
		await expect(direct).rejects.toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.duplicate_node_id' })] })
	})
})

describe('newly added relations are judged by node (11 §2〔推得：D110、D250〕)', () => {
	it('keeps a moved Clause\'s own relations, even to a node that became a Clause', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await applySemanticBatch(engine, batch([{ op: 'relate', id: g.c1, relation: 'constrains', add: [g.a1] }], await revisionsOf(engine, g.c.id)))
		const d = await createSemanticNode(engine, 'contract', { title: 'D', summary: 'd', constrains: [g.b.id], clauses: [] })
		const e = await createSemanticNode(engine, 'contract', { title: 'E', summary: 'e', constrains: [g.b.id], clauses: [] })
		// A1 轉成 Clause（C1 的 constrains 留下種類不對的關係，之後由 validate 標出）。
		await applySemanticBatch(engine, batch([{ op: 'move', id: g.a1, to: d.id }], await revisionsOf(engine, g.a.id, d.id)))
		// 再把 C1 從 C 搬到 E：C1 原本就有這個關係，不算新加。
		await applySemanticBatch(engine, batch([{ op: 'move', id: g.c1, to: e.id }], await revisionsOf(engine, g.c.id, e.id)))
		expect((await readSemanticNode(engine, 'contract', e.id))!.data.clauses).toEqual([{ id: g.c1, statement: 'C1', constrains: [g.a1] }])
	})
})

describe('focused reads skip an unreadable file (P1-03 review)', () => {
	it('lists the other nodes and names the broken file in diagnostics; a direct read of it is a clear refusal', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		await writeFile(join(root, 'semantic', 'features', `${g.b.id}.json`), '{ not json')
		const outline = await semanticOutline(engine)
		expect(outline.entries.map(entry => entry.id).sort()).toEqual([g.a.id, g.c.id].sort())
		expect(outline.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.unreadable_resource', path: `semantic/features/${g.b.id}.json` })])
		expect((await searchSemanticNodes(engine, { query: 'C1' })).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.unreadable_resource' })])
		const clause = await readSemanticNodeById(engine, g.c1)
		expect(clause.view).toMatchObject({ node: { kind: 'clause' } })
		const missing = await readSemanticNodeById(engine, missingId())
		expect(missing).toEqual({ diagnostics: [expect.objectContaining({ path: `semantic/features/${g.b.id}.json` })] })
		await expect(readSemanticNodeById(engine, g.b.id)).rejects.toMatchObject({ code: 'semantic.unreadable_resource' })
		// 批次寫入也不被它擋住（找內嵌節點時略過）。
		await applySemanticBatch(engine, batch([{ op: 'update', id: g.c1, data: { statement: 'C1 改過' } }], await revisionsOf(engine, g.c.id)))
	})
})

describe('pre-assigned IDs in the storage engine (P1-03 review)', () => {
	it('refuses a pre-assigned ID that is another resource (even soft-deleted, in another collection) or an embedded node', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await applySemanticBatch(engine, batch([{ op: 'delete', id: g.b.id }], await revisionsOf(engine, g.b.id)))
		const story = { title: 'T', actor: 'A', goal: 'G', value: 'V', motivates: [g.a.id] }
		await expect(engine.writeBatch([{ action: 'create', kind: 'story', id: g.b.id, data: story }])).rejects.toMatchObject({ code: 'persistence.resource_exists' })
		await expect(engine.writeBatch([{ action: 'create', kind: 'story', id: g.c.id, data: story }])).rejects.toMatchObject({ code: 'persistence.resource_exists' })
		await expect(engine.writeBatch([{ action: 'create', kind: 'story', id: g.a1, data: story }])).rejects.toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.duplicate_node_id' })] })
	})
})

describe('acting on an alias before its create (P1-03 review)', () => {
	it('names the alias instead of answering not found', async () => {
		const { engine } = await openEngine()
		const refused = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', owner: 'tmp:f', data: { statement: 'R' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S', rules: [] } },
		])))
		expect(refused).toMatchObject({ code: 'semantic.invalid_batch', diagnostics: [expect.objectContaining({ code: 'semantic.alias_used_before_create', path: '/operations/0/owner', message: expect.stringContaining('tmp:f') })] })
	})
})

// ---- PR #76 re-check ----

describe('re-check follow-ups (P1-03)', () => {
	it('soft-deletes a duplicated copy when the only other copy sits in a soft-deleted Feature (11 §2〔推得：D58、D255〕)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		const path = join(root, 'semantic', 'features', `${g.b.id}.json`)
		const stored = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown> & { rules: unknown[] }
		await writeFile(path, `${JSON.stringify({ ...stored, rules: [...stored.rules, { id: g.a2, statement: 'A2 的另一份' }] }, null, 2)}\n`)
		// A（有另一份 A2）被軟刪除：那一份不算「還沒刪除」。
		await applySemanticBatch(engine, batch([{ op: 'delete', id: g.a.id }], await revisionsOf(engine, g.a.id)))
		const result = await applySemanticBatch(engine, batch([{ op: 'delete', id: g.a2, owner: g.b.id }], await revisionsOf(engine, g.b.id)))
		expect(result.operations[0]).not.toHaveProperty('removedDuplicate')
		expect((await readSemanticNode(engine, 'feature', g.b.id, { includeDeletedNodes: true }))!.data.rules).toEqual([{ id: g.b1, statement: 'B1' }, { id: g.a2, statement: 'A2 的另一份', deleted: true }])
	})

	it('caps the embedded nodes of a Feature or Contract at 1000, deleted ones included, on every write path', async () => {
		const { engine } = await openEngine()
		const rules = (count: number) => Array.from({ length: count }, (_, index) => ({ statement: `R${index}` }))
		const full = await createSemanticNode(engine, 'feature', { title: 'F', summary: 'S', rules: rules(MAX_EMBEDDED_NODES) })
		expect(full.data.rules).toHaveLength(1000)
		await expect(createSemanticNode(engine, 'feature', { title: 'F', summary: 'S', rules: rules(MAX_EMBEDDED_NODES + 1) })).rejects.toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.too_many_nodes', path: '/rules' })] })
		const refused = await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', owner: full.id, data: { statement: 'one more' } }], { [full.id]: full.revision })))
		expect(refused.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.too_many_nodes' })])
	})

	it('allows expectedRevisions up to two per operation plus 100 preconditions', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const extra = (count: number) => Object.fromEntries(Array.from({ length: count }, () => [missingId(), 'r']))
		const operation: SemanticOperation = { op: 'update', id: g.a1, data: { statement: 'x' } }
		// 102 個：上限之內，照樣比對（不存在的資源拒絕）。
		expect(await refusal(applySemanticBatch(engine, batch([operation], { ...await revisionsOf(engine, g.a.id), ...extra(101) })))).toMatchObject({ diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'semantic.node_not_found' })]) })
		expect(await refusal(applySemanticBatch(engine, batch([operation], { ...await revisionsOf(engine, g.a.id), ...extra(102) })))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.too_many_revisions' })] })
	})

	it('keeps a decision table through Rule → Clause → Rule (fields both kinds have survive a conversion)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const decisionTable = {
			conditions: [{ name: 'role', domain: ['admin', 'guest'] }],
			outputs: [{ name: 'allowed', domain: ['yes', 'no'] }],
			hitPolicy: 'first',
			rules: [{ id: 'r1', when: { role: 'admin' }, then: { allowed: 'yes' } }, { id: 'r2', then: { allowed: 'no' } }],
		}
		const created = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', owner: g.b.id, alias: 'tmp:t', data: { statement: '只有管理者可以', decisionTable } }], await revisionsOf(engine, g.b.id)))
		const id = created.aliases['tmp:t']!
		await applySemanticBatch(engine, batch([{ op: 'move', id, to: g.c.id }], await revisionsOf(engine, g.b.id, g.c.id)))
		expect(await nodeById(engine, id)).toMatchObject({ node: { kind: 'clause', data: { statement: '只有管理者可以', decisionTable } } })
		await applySemanticBatch(engine, batch([{ op: 'move', id, to: g.b.id }], await revisionsOf(engine, g.b.id, g.c.id)))
		expect(await nodeById(engine, id)).toMatchObject({ node: { kind: 'rule', data: { statement: '只有管理者可以', decisionTable } } })
	})

	it('replaces a tmp: alias in a decision table condition\'s lifecycleId before validation (24 §1, P1-20)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const table = (lifecycleId: string) => ({
			conditions: [{ name: 'phase', lifecycleId }],
			outputs: [{ name: 'allowed', domain: ['yes', 'no'] }],
			hitPolicy: 'first',
			rules: [{ id: 'r1', then: { allowed: 'no' } }],
		})
		// 第 1 階段還沒有 Lifecycle 資源（P1-17）：用另一個建立操作的代號代替，確認換成 ID 之後才檢查格式。
		const written = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', owner: g.b.id, data: { statement: 'R', decisionTable: table('tmp:later') } },
			{ op: 'create', kind: 'feature', alias: 'tmp:later', data: { title: 'L', summary: 'l', rules: [{ statement: 'X', decisionTable: table('tmp:later') }] } },
		], await revisionsOf(engine, g.b.id)))
		const rule = (await readSemanticNode(engine, 'feature', g.b.id))!.data.rules.at(-1)!
		expect(rule.decisionTable).toMatchObject({ conditions: [{ name: 'phase', lifecycleId: written.aliases['tmp:later'] }] })
		expect((await readSemanticNode(engine, 'feature', written.aliases['tmp:later']!))!.data.rules[0]!.decisionTable).toMatchObject({ conditions: [{ lifecycleId: written.aliases['tmp:later'] }] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.b1, data: { statement: 'B1', decisionTable: table('tmp:nowhere') } }], await revisionsOf(engine, g.b.id))))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.alias_undefined', path: '/operations/0/data/decisionTable/conditions/0/lifecycleId' })] })
	})
})

// P1-05：statement 裡的 `{{ref:tmp:…}}`（24 §1：代號可以寫在任何寫內部 ID 的地方，包括 `{{ref:…}}`；寫進檔案的一律是內部 ID；
// 沒有定義的代號整批拒絕）。標記本身寫錯是 11 §2 的寫入錯誤，整批失敗（24 §1）。
describe('{{ref}} text references in a batch (P1-05; 24 §1, D250, 11 §2)', () => {
	it('replaces tmp: aliases inside statements with IDs before validation: new Rules, Rules inside a new Feature, Clauses and updates', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const written = await applySemanticBatch(engine, batch([
			// 代號可以寫在定義它的操作之前。
			{ op: 'create', kind: 'rule', owner: g.b.id, alias: 'tmp:early', data: { statement: '見 {{ref:tmp:late}} 和 {{ref:tmp:inner}}' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'f', rules: [{ alias: 'tmp:inner', statement: `依 {{ref:tmp:early}}、{{ref:${g.a1}}}` }] } },
			{ op: 'create', kind: 'clause', owner: g.c.id, alias: 'tmp:late', data: { statement: '{{ref:tmp:inner}}{{ref:tmp:inner}}' } },
			{ op: 'update', id: g.a2, data: { statement: '改成引用 {{ref:tmp:late}}', notes: '備註' } },
		], await revisionsOf(engine, g.a.id, g.b.id, g.c.id)))
		const { 'tmp:early': early, 'tmp:inner': inner, 'tmp:late': late } = written.aliases as Record<string, string>
		expect((await nodeById(engine, early!))?.node.data.statement).toBe(`見 {{ref:${late}}} 和 {{ref:${inner}}}`)
		expect((await nodeById(engine, inner!))?.node.data.statement).toBe(`依 {{ref:${early}}}、{{ref:${g.a1}}}`)
		expect((await nodeById(engine, late!))?.node).toMatchObject({ kind: 'clause', data: { statement: `{{ref:${inner}}}{{ref:${inner}}}` } })
		expect((await nodeById(engine, g.a2))?.node.data.statement).toBe(`改成引用 {{ref:${late}}}`)
	})

	it('refuses the whole batch for an undefined alias or a malformed marker in a statement, and writes nothing', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const before = await revisionsOf(engine, g.a.id, g.b.id)
		const undefinedAlias = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', owner: g.b.id, data: { statement: 'ok' } },
			{ op: 'update', id: g.a1, data: { statement: '見 {{ref:tmp:nowhere}}' } },
			{ op: 'create', kind: 'feature', data: { title: 'F', summary: 'f', rules: [{ statement: '{{ref:tmp:also}}' }] } },
		], before)))
		expect(undefinedAlias.diagnostics.map(item => [item.code, item.path])).toEqual([
			['semantic.alias_undefined', '/operations/1/data/statement'],
			['semantic.alias_undefined', '/operations/2/data/rules/0/statement'],
		])
		const malformed = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', owner: g.b.id, data: { statement: 'ok' } },
			{ op: 'update', id: g.a1, data: { statement: `見 {{ref:${g.b1}` } },
		], before)))
		expect(malformed.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.invalid_text_ref', path: '/operations/1/data/statement' })])
		expect(await revisionsOf(engine, g.a.id, g.b.id)).toEqual(before)
	})

	// 21 §2〔共識：D250、D258、D259〕：讀取時把標記換成目標 statement 的第一行，已軟刪除的加上標示、不存在的顯示 ID 標成不存在；
	// 讀取回應保留原始標記供寫回；`\{{ref:` 是字面文字。
	it('reads a statement with display text and references, keeps the raw text for writing back, and round-trips an escaped literal (D258, D259)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const missing = missingId()
		const gone = await createSemanticNode(engine, 'feature', { title: 'D', summary: 'd', rules: [{ statement: 'D1' }] })
		const d1 = gone.data.rules[0]!.id
		const raw = `見 {{ref:${g.a1}}}、{{ref:${g.c1}}}、{{ref:${g.b1}}}、{{ref:${missing}}}、{{ref:${g.a.id}}}、{{ref:${d1}}}；寫法是 \\{{ref:<內部 ID>}}`
		const written = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', owner: g.a.id, alias: 'tmp:r', data: { statement: raw } },
			{ op: 'update', id: g.c1, data: { statement: 'Clause 第一行\n第二行' } },
			{ op: 'delete', id: g.b1 },
			// 所在的 Feature 已軟刪除的 Rule 也算已刪除。
			{ op: 'delete', id: gone.id },
		], await revisionsOf(engine, g.a.id, g.b.id, g.c.id, gone.id)))
		const ruleId = written.aliases['tmp:r']!
		const view = (await readSemanticNodeById(engine, ruleId)).view!
		expect(view.node.data.statement).toBe(raw)
		expect(view.statements).toEqual([{
			node: ruleId,
			path: '/statement',
			text: `見 A1、Clause 第一行、B1 (deleted)、${missing} (missing)、A、D1 (deleted)；寫法是 {{ref:<內部 ID>}}`,
			references: [
				{ id: g.a1, kind: 'rule', label: 'A1', deleted: false, missing: false },
				{ id: g.c1, kind: 'clause', label: 'Clause 第一行', deleted: false, missing: false },
				{ id: g.b1, kind: 'rule', label: 'B1', deleted: true, missing: false },
				{ id: missing, label: missing, deleted: false, missing: true },
				{ id: g.a.id, kind: 'feature', label: 'A', deleted: false, missing: false },
				{ id: d1, kind: 'rule', label: 'D1', deleted: true, missing: false },
			],
		}])
		// Feature 讀到的每條 Rule 一樣附上，位置相對於 Feature；沒有 `{{ref:` 的 statement 不列。
		const feature = (await readSemanticNodeById(engine, g.a.id)).view!
		expect(feature.statements?.map(item => [item.node, item.path])).toEqual([[ruleId, '/rules/2/statement']])
		expect((await readSemanticNodeById(engine, g.a1)).view!.statements).toBeUndefined()
		// 讀到的原文直接寫回：內容不變（跳脫和標記都還在）。
		await applySemanticBatch(engine, batch([{ op: 'update', id: ruleId, data: view.node.data }], await revisionsOf(engine, g.a.id)))
		expect((await readSemanticNodeById(engine, ruleId)).view!.node.data.statement).toBe(raw)
		// 大綱和搜尋只回原文。
		const outline = await semanticOutline(engine, { kinds: ['feature'] })
		expect(outline.entries.find(entry => entry.id === g.a.id)!.rules!.find(rule => rule.id === ruleId)!.statement).toBe(raw)
		expect((await searchSemanticNodes(engine, { query: '寫法是' })).matches).toEqual([expect.objectContaining({ id: ruleId, label: raw })])
	})

	it('labels wrong-kind targets by kind and name (Lifecycle, example data, Asset, Scenario), falls back to the ID for an unreadable file, and prefers the live copy of a duplicate ID (21 §4, D255)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		const lifecycle = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: { subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } } }]))
		const doorId = lifecycle.aliases['tmp:door']!
		const fixture = await engine.collection('fixture').create({ name: '三個專案', value: [1, 2, 3] })
		const asset = await engine.assets.create({ name: 'logo.png', mediaType: 'image/png', content: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]) })
		const scenario = await createSemanticNode(engine, 'scenario', { title: '開門', steps, demonstrates: [g.a1] })
		// 繞過服務：讀不懂的 Story 檔，和一份更早的 Feature 裡同一個 Rule ID 的已刪除副本（D255；依檔名排在 B 前面）。
		const unreadable = missingId()
		await mkdir(join(root, 'semantic', 'stories'), { recursive: true })
		await writeFile(join(root, 'semantic', 'stories', `${unreadable}.json`), '{')
		// 已刪除的副本一份排在 B 前面、一份排在後面：不論順序都用沒有刪除的那一份。
		for (const copy of ['01800000-0000-7000-8000-000000000001', 'ffffffff-ffff-7fff-bfff-ffffffffffff'])
			await writeFile(join(root, 'semantic', 'features', `${copy}.json`), `${JSON.stringify({ id: copy, title: 'Copy', summary: 'c', rules: [{ id: g.b1, statement: 'B1 的已刪除副本', deleted: true }] })}\n`)
		const written = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', owner: g.a.id, alias: 'tmp:r', data: { statement: `{{ref:${doorId}}} {{ref:${fixture.id}}} {{ref:${asset.id}}} {{ref:${scenario.id}}} {{ref:${unreadable}}} {{ref:${g.b1}}}` } }], await revisionsOf(engine, g.a.id)))
		const view = (await readSemanticNodeById(engine, written.aliases['tmp:r']!)).view!
		expect(view.statements![0]!.references).toEqual([
			{ id: doorId, kind: 'lifecycle', label: '門', deleted: false, missing: false },
			{ id: fixture.id, kind: 'fixture', label: '三個專案', deleted: false, missing: false },
			{ id: asset.id, kind: 'asset', label: 'logo.png', deleted: false, missing: false },
			{ id: scenario.id, kind: 'scenario', label: '開門', deleted: false, missing: false },
			{ id: unreadable, kind: 'story', label: unreadable, deleted: false, missing: false },
			{ id: g.b1, kind: 'rule', label: 'B1', deleted: false, missing: false },
		])
	})

	it('shows a deleted Rule\'s statement only with includeDeletedNodes, and lists an unreadable Feature once and only when a reference is missing', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		const written = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', owner: g.a.id, alias: 'tmp:gone', data: { statement: `見 {{ref:${g.b1}}}` } },
			{ op: 'create', kind: 'rule', owner: g.b.id, alias: 'tmp:missing', data: { statement: `見 {{ref:${missingId()}}}` } },
		], await revisionsOf(engine, g.a.id, g.b.id)))
		await applySemanticBatch(engine, batch([{ op: 'delete', id: written.aliases['tmp:gone']! }], await revisionsOf(engine, g.a.id)))
		expect((await readSemanticNodeById(engine, g.a.id)).view!.statements).toBeUndefined()
		expect((await readSemanticNodeById(engine, g.a.id, { includeDeletedNodes: true })).view!.statements).toEqual([expect.objectContaining({ node: written.aliases['tmp:gone'], path: '/rules/2/statement', text: '見 B1' })])
		const broken = missingId()
		await writeFile(join(root, 'semantic', 'features', `${broken}.json`), '{')
		const unreadable = (item: { code: string }) => item.code === 'semantic.unreadable_resource'
		// Feature A 的引用都解析得到：讀不懂的檔案和這次讀取無關，不列。
		expect((await readSemanticNodeById(engine, g.a.id, { includeDeletedNodes: true })).diagnostics.filter(unreadable)).toEqual([])
		// 讀 Rule 時找節點本來就列出略過的檔案；有引用解析不到時也只列一次。
		const rule = await readSemanticNodeById(engine, written.aliases['tmp:missing']!)
		expect(rule.diagnostics.filter(unreadable).map(item => item.path)).toEqual([`semantic/features/${broken}.json`])
		expect((await readSemanticNodeById(engine, g.b.id)).diagnostics.filter(unreadable).map(item => item.path)).toEqual([`semantic/features/${broken}.json`])
	})

	it('resolves missing targets without reading other files one by one, and refuses too many references per statement and per batch', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		// 繞過服務：50 條 Rule，每條 100 個解析不到的引用。
		const featureId = missingId()
		const rules = Array.from({ length: 50 }, () => ({ id: missingId(), statement: Array.from({ length: 100 }, () => `{{ref:${missingId()}}}`).join(' ') }))
		await writeFile(join(root, 'semantic', 'features', `${featureId}.json`), `${JSON.stringify({ id: featureId, title: 'Big', summary: 'b', rules })}\n`)
		let reads = 0
		const counted = {
			collection: (kind: string) => {
				const collection = engine.collection(kind)
				// 找節點本身會依種類試讀這個 ID；其他 ID 在 Feature、Contract 以外的集合裡都不該逐一讀。
				return { read: (id: string) => (kind !== 'feature' && kind !== 'contract' && id !== featureId && reads++, collection.read(id)), list: collection.list.bind(collection), ids: collection.ids.bind(collection) }
			},
			assets: engine.assets,
		}
		const started = performance.now()
		const view = (await readSemanticNodeById(counted, featureId)).view!
		expect(performance.now() - started).toBeLessThan(5000)
		expect(view.statements).toHaveLength(50)
		expect(view.statements!.every(item => item.references.length === 100 && item.references.every(reference => reference.missing))).toBe(true)
		expect(reads).toBe(0)
		// 一段 statement 最多 100 個不同的引用；批次寫入把引用算進目標總數。
		const tooMany = await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.a1, data: { statement: Array.from({ length: 101 }, () => `{{ref:${missingId()}}}`).join(' ') } }], await revisionsOf(engine, g.a.id))))
		expect(tooMany.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.too_many_text_refs', path: '/operations/0/data/statement' })])
		const many = (count: number) => Array.from({ length: count }, () => `{{ref:${missingId()}}}`).join(' ')
		const tooLarge = await refusal(applySemanticBatch(engine, batch(Array.from({ length: 101 }, () => ({ op: 'create' as const, kind: 'rule' as const, owner: g.b.id, data: { statement: many(100) } })), await revisionsOf(engine, g.b.id))))
		expect(tooLarge.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.batch_too_large' })])
		// 新 Feature 裡的 Rule 的引用也算。
		const embedded = await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'feature', data: { title: 'F', summary: 'f', rules: Array.from({ length: 101 }, () => ({ statement: many(100) })) } }])))
		expect(embedded.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.batch_too_large' })])
	})

	it('reports a repeated undefined alias once per statement', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const refused = await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.a1, data: { statement: '{{ref:tmp:x}} {{ref:tmp:x}} {{ref:tmp:y}}' } }], await revisionsOf(engine, g.a.id))))
		expect(refused.diagnostics.map(item => [item.code, item.message.split(' ')[0]])).toEqual([['semantic.alias_undefined', 'tmp:x'], ['semantic.alias_undefined', 'tmp:y']])
	})
})
