import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { FileNativePersistence, FileNativePersistenceOptions } from '../src/persistence'
import { applySemanticBatch, MAX_SEMANTIC_BATCH_OPERATIONS, SemanticBatchError, type SemanticBatchInput, type SemanticOperation } from '../src/platform/semantic/batch'
import { createSemanticNode, readSemanticNode, rulesOf } from '../src/platform/semantic/nodes'
import { readSemanticNodeById, searchSemanticNodes, semanticOutline } from '../src/platform/semantic/reads'
import { MAX_RANK_LENGTH } from '../src/platform/semantic/rule-rank'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { crashImage, listFiles, makeStorageProject } from './support/storage-project'

// 驗收依據（P1-03，docs/plan/phase-1.md）：「一批操作中任一個失敗，整批都沒有寫入；崩潰後依交易日誌復原；代號重複或沒有定義時
// 整批拒絕，回應附上代號 → ID 對照表」。F-01 (7)「同一批建立 Feature 和它的 Rule；搬移 ID 不變；呼叫端不寫 `rank`（24 §1 的推得）」、
// (5)「在已軟刪除的 Feature 底下建立或復原 Rule，寫入成功」、(6)「批次寫入沒有 `owner` 參數」。其他行為照 RFC：
// - 24 §1、D250：暫時代號 `tmp:`，交易裡先配發 ID 再換掉代號，寫進檔案的一律是內部 ID；「基礎重構之後的批次寫入」：Rule 的資料帶
//   `parent`、Feature 的資料不帶 Rule；建立和搬移用位置表示順序；`expectedRevisions` 以資源為單位，Rule 用自己的 revision。
// - 11 §2〔推得：D321、D57〕：`rank` 只在同一個 parent 底下比較，同值依 ID；搬移只改 `parent`、重排只改 `rank`，只寫這條 Rule 的檔案。
// - D250：關係的目標種類不對、重複的關係在寫入時拒絕；D110：目標不存在、已軟刪除不擋寫入。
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

/** Feature A（兩條 Rule）、Feature B（一條 Rule）。 */
async function graph(engine: FileNativePersistence) {
	const a = await createSemanticNode(engine, 'feature', { title: 'A', summary: 'a' })
	const a1 = await createSemanticNode(engine, 'rule', { parent: a.id, statement: 'A1' })
	const a2 = await createSemanticNode(engine, 'rule', { parent: a.id, statement: 'A2', notes: '備註' })
	const b = await createSemanticNode(engine, 'feature', { title: 'B', summary: 'b' })
	const b1 = await createSemanticNode(engine, 'rule', { parent: b.id, statement: 'B1' })
	return { a, b, a1: a1.id, a2: a2.id, b1: b1.id }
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

/** 一個 Feature 的 Rule ID，依 rank 再依 ID（`includeDeleted` 時包括帶刪除標記的）。 */
async function order(engine: FileNativePersistence, featureId: string, includeDeleted = false): Promise<readonly string[]> {
	return (await rulesOf(engine, featureId, { includeDeleted })).map(rule => rule.id)
}

function batch(operations: readonly SemanticOperation[], expectedRevisions?: Record<string, string>): SemanticBatchInput {
	return { operations, ...(expectedRevisions ? { expectedRevisions } : {}) }
}

describe('semantic batch writes (P1-03; 24 §1, D67, D250)', () => {
	it('creates a Feature and its Rules, a Story and a Scenario in one batch through aliases, and answers the alias → ID map (acceptance; F-01 acceptance 7)', async () => {
		const { engine, root } = await openEngine()
		const result = await applySemanticBatch(engine, batch([
			// Scenario 寫在前面：代號在交易一開始就配發，關係的目標可以是後面才建立的節點。
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '送出表單', steps, demonstrates: ['tmp:rule-title', 'tmp:f'] } },
			// Rule 的 parent 也可以寫在 Feature 建立之前（24 §1：代號可以寫在任何寫內部 ID 的地方）。
			{ op: 'create', kind: 'rule', alias: 'tmp:rule-title', data: { parent: 'tmp:f', statement: '標題必填' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '表單', summary: '送出表單' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:rule-body', data: { parent: 'tmp:f', statement: '內容可以空白' } },
			{ op: 'create', kind: 'story', data: { title: '撰寫', actor: 'PM', goal: '送出', value: '紀錄', motivates: ['tmp:f'] } },
		]))
		expect(Object.keys(result.aliases).sort()).toEqual(['tmp:f', 'tmp:rule-body', 'tmp:rule-title', 'tmp:s'])
		const featureId = result.aliases['tmp:f']!
		expect((await readSemanticNode(engine, 'feature', featureId))!.data).toEqual({ title: '表單', summary: '送出表單' })
		// 建立的順序就是位置（預設最後），rank 由工具配發。
		expect(await order(engine, featureId)).toEqual([result.aliases['tmp:rule-title'], result.aliases['tmp:rule-body']])
		expect((await readSemanticNode(engine, 'rule', result.aliases['tmp:rule-title']!))!.data).toEqual({ parent: featureId, rank: expect.any(String), statement: '標題必填' })
		const scenario = await readSemanticNode(engine, 'scenario', result.aliases['tmp:s']!)
		expect([...scenario!.data.demonstrates].sort()).toEqual([featureId, result.aliases['tmp:rule-title']].sort())
		expect(result.operations.map(item => [item.op, item.kind])).toEqual([['create', 'scenario'], ['create', 'rule'], ['create', 'feature'], ['create', 'rule'], ['create', 'story']])
		expect(result.resources.map(item => item.action)).toEqual(['create', 'create', 'create', 'create', 'create'])
		// 寫進檔案的一律是內部 ID，沒有代號（24 §1）。
		for (const file of await listFiles(join(root, 'semantic'))) expect(await readFile(join(root, 'semantic', file), 'utf8')).not.toContain('tmp:')
	})

	it('refuses a caller-written rank, an id in new content and place on other kinds; it takes no owner (F-01 acceptance 6, 7)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', data: { parent: g.a.id, statement: 'R', rank: 'a' } }])))).toMatchObject({ code: 'semantic.invalid_node', diagnostics: [expect.objectContaining({ code: 'semantic.rank_assigned_by_tool', path: '/operations/0/data/rank' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', data: { id: missingId(), parent: g.a.id, statement: 'R' } }])))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.id_assigned_by_caller', path: '/operations/0/data/id' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'feature', place: { first: true }, data: { title: 'F', summary: 'S' } }])))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.invalid_value', path: '/operations/0/place' })] })
		// Feature 的資料不帶 Rule（11 §2、24 §1）。
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'feature', data: { title: 'F', summary: 'S', rules: [{ statement: 'R' }] } }])))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.unknown_field', path: '/operations/0/data/rules' })] })
		// 批次寫入的操作型別沒有 owner：寫了也不會被當成位置（MCP 的 schema 拒絕這個欄位，platform-projects-mcp.test.ts）。
		const written = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', owner: g.b.id, data: { parent: g.a.id, statement: 'R' } } as unknown as SemanticOperation]))
		expect((await readSemanticNode(engine, 'rule', written.operations[0]!.id))!.data.parent).toBe(g.a.id)
	})

	// F-01 驗收 (6)：內嵌節點的診斷整個拿掉（D321：沒有內嵌節點，也就沒有「省略」「同一個 ID 在兩個檔案裡」這類情況）。原始碼和
	// 介面文字裡都不再有這些診斷碼。
	it('has no embedded-node diagnostics left in the source or the interface text (F-01 acceptance 6)', async () => {
		const repo = join(import.meta.dirname, '..')
		const removed = ['semantic.embedded_node_omitted', 'semantic.ambiguous_node', 'semantic.duplicate_node_id', 'semantic.unknown_node_id', 'semantic.too_many_nodes', 'validation.embedded_node_vanished', 'embedded_node_omitted', 'ambiguous_node', 'embedded_node_vanished']
		const files = [
			...(await listFiles(join(repo, 'src'))).map(file => join('src', file)),
			...(await listFiles(join(repo, 'server'))).map(file => join('server', file)),
			...(await listFiles(join(repo, 'app', 'i18n'))).map(file => join('app', 'i18n', file)),
		].filter(file => /\.(?:ts|json|vue)$/u.test(file))
		expect(files.length).toBeGreaterThan(100)
		for (const file of files) {
			const text = await readFile(join(repo, file), 'utf8')
			for (const code of removed) expect(text.includes(code), `${file} mentions ${code}`).toBe(false)
		}
	})

	it('writes nothing when any operation fails, including the last one or the storage engine\'s own check', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		const before = await listFiles(root)
		const bytes = await readFile(join(root, 'semantic', 'rules', `${g.a1}.json`))
		const step = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'update', id: g.a1, data: { statement: '改過' } },
			{ op: 'create', kind: 'scenario', data: { title: 'S', steps: [{ keyword: 'then', text: 'x' }, { keyword: 'when', text: 'y' }], demonstrates: ['tmp:f'] } },
		], await revisionsOf(engine, g.a1))))
		expect(step).toMatchObject({ code: 'semantic.invalid_node', diagnostics: [expect.objectContaining({ code: 'semantic.step_order', path: '/operations/2/data/steps' })] })
		// 種類不對是儲存引擎在寫入時檢查的（跨資源）：同樣整批不寫。
		const kind = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'story', data: { title: 'T', actor: 'A', goal: 'G', value: 'V', motivates: [g.a1] } },
		])))
		expect(kind).toMatchObject({ code: 'semantic.invalid_node', diagnostics: [expect.objectContaining({ code: 'semantic.relation_target_kind', path: '/operations/1/data/motivates/0' })] })
		expect(await listFiles(root)).toEqual(before)
		expect(await readFile(join(root, 'semantic', 'rules', `${g.a1}.json`))).toEqual(bytes)
	})

	it('checks a forward alias reference against the whole batch: a relation to a node created later of the wrong kind is refused', async () => {
		const { engine } = await openEngine()
		const refused = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'scenario', data: { title: 'S', steps, demonstrates: ['tmp:story'] } },
			{ op: 'create', kind: 'story', alias: 'tmp:story', data: { title: 'T', actor: 'A', goal: 'G', value: 'V', motivates: [missingId()] } },
		])))
		expect(refused.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.relation_target_kind', path: '/operations/0/data/demonstrates/0' })])
	})

	it('refuses the whole batch for a duplicate, undefined or malformed alias (D250)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		const before = await listFiles(root)
		const duplicate = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'feature', alias: 'tmp:x', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:x', data: { parent: g.a.id, statement: 'R' } },
		])))
		expect(duplicate).toMatchObject({ code: 'semantic.invalid_batch', diagnostics: [{ code: 'semantic.alias_duplicate', path: '/operations/1/alias' }] })
		const undefinedAlias = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'story', data: { title: 'T', actor: 'A', goal: 'G', value: 'V', motivates: ['tmp:nowhere'] } },
			{ op: 'relate', id: 'tmp:also-nowhere', relation: 'motivates', add: [g.a.id] },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:no-feature', statement: 'R' } },
			{ op: 'move', id: g.a1, parent: 'tmp:no-target' },
		])))
		expect(undefinedAlias.diagnostics.map(item => [item.code, item.path])).toEqual([
			['semantic.alias_undefined', '/operations/0/data/motivates/0'],
			['semantic.alias_undefined', '/operations/1/id'],
			['semantic.alias_undefined', '/operations/2/data/parent'],
			['semantic.alias_undefined', '/operations/3/parent'],
		])
		const malformed = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', alias: 'rule1', data: { parent: g.a.id, statement: 'R' } },
		])))
		expect(malformed.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.invalid_alias', path: '/operations/0/alias' })])
		expect(await listFiles(root)).toEqual(before)
	})

	it('treats every ID position as an internal ID or a tmp: alias: a real ID from elsewhere is not found, and a non-ID is refused', async () => {
		const { engine, project } = await openEngine()
		// 另一個變更集（另一個 worktree）裡的節點，在這個變更集裡不存在。
		const other = project.open(await project.worktree('other'), { collections: PRODUCT_RESOURCE_COLLECTIONS })
		const elsewhere = await createSemanticNode(other, 'feature', { title: 'F', summary: 'S' })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: elsewhere.id, data: { title: 'F', summary: 'S' } }], { [elsewhere.id]: elsewhere.revision }))))
			.toMatchObject({ code: 'semantic.node_not_found', diagnostics: [expect.objectContaining({ path: '/operations/0/id' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'delete', id: 'feature1' }])))).toMatchObject({ code: 'semantic.invalid_batch', diagnostics: [expect.objectContaining({ code: 'semantic.invalid_id' })] })
		// 關係和 parent 的目標不存在照 D110 不擋寫入（之後的檢查標出來）。
		const created = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'story', data: { title: 'T', actor: 'A', goal: 'G', value: 'V', motivates: [elsewhere.id] } },
			{ op: 'create', kind: 'rule', data: { parent: elsewhere.id, statement: 'R' } },
		]))
		expect(created.resources).toHaveLength(2)
	})

	it('reads each other resource once per batch while checking content, however many resources the batch writes (P1-01 review: kind resolution cost)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		const rules = []
		for (let index = 0; index < 8; index++) rules.push(await createSemanticNode(engine, 'rule', { parent: g.b.id, statement: `R${index}` }))
		const untouched = join(root, 'semantic', 'rules', `${rules[7]!.id}.json`).slice(root.length + 1)
		const reads: string[] = []
		const original = engine.readOptionalBytesUnlocked.bind(engine)
		engine.readOptionalBytesUnlocked = async (path: string) => {
			reads.push(path)
			return original(path)
		}
		const touched = rules.slice(0, 5)
		await applySemanticBatch(engine, batch(touched.map(rule => ({ op: 'update', id: rule.id, data: { statement: '改過', constrains: [g.a.id] } })), Object.fromEntries(touched.map(rule => [rule.id, rule.revision]))))
		// 儲存引擎的內容檢查整批共用一份讀取：沒有寫到的 Rule 不會因為每個寫到的資源各讀一次。
		expect(reads.filter(path => path === untouched).length).toBeLessThanOrEqual(1)
	})

	it('refuses an empty or oversized batch', async () => {
		const { engine } = await openEngine()
		expect(await refusal(applySemanticBatch(engine, batch([])))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.batch_size' })] })
		const many: SemanticOperation[] = Array.from({ length: MAX_SEMANTIC_BATCH_OPERATIONS + 1 }, () => ({ op: 'create', kind: 'feature', data: { title: 'F', summary: 'S' } }))
		expect(await refusal(applySemanticBatch(engine, batch(many)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.batch_size' })] })
	})
})

describe('Rules are resources: update, delete and restore one Rule by its ID (D58, D321)', () => {
	it('updates, soft-deletes and restores a single Rule, writing only that Rule\'s file and asking for its own revision (24 §1, D230)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const featureRevision = (await readSemanticNode(engine, 'feature', g.a.id))!.revision
		// Rule 用自己的 revision；不需要 Feature 的。
		const missing = await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.a1, data: { statement: 'A1 改過' } }], { [g.a.id]: featureRevision })))
		expect(missing).toMatchObject({ code: 'semantic.revision_conflict', diagnostics: [expect.objectContaining({ code: 'semantic.expected_revision_required', message: expect.stringContaining(g.a1) })] })
		const updated = await applySemanticBatch(engine, batch([
			{ op: 'update', id: g.a1, data: { statement: 'A1 改過', notes: '為什麼' } },
			{ op: 'delete', id: g.a2 },
		], await revisionsOf(engine, g.a1, g.a2)))
		expect(updated.resources.map(item => [item.kind, item.id, item.action])).toEqual([['rule', g.a1, 'update'], ['rule', g.a2, 'delete']])
		expect((await readSemanticNode(engine, 'feature', g.a.id))!.revision).toBe(featureRevision)
		expect(await order(engine, g.a.id)).toEqual([g.a1])
		expect(await nodeById(engine, g.a2)).toMatchObject({ node: { kind: 'rule', deleted: true, data: { statement: 'A2', notes: '備註' } }, resource: { kind: 'rule', id: g.a2, deleted: true } })
		// 已刪除的 Rule 不能改、不能再刪；復原用同一個 ID，內容和位置不變。
		const revisions = await revisionsOf(engine, g.a2)
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.a2, data: { statement: 'x' } }], revisions)))).toMatchObject({ code: 'semantic.resource_deleted' })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'delete', id: g.a2 }], revisions)))).toMatchObject({ code: 'semantic.resource_deleted' })
		await applySemanticBatch(engine, batch([{ op: 'restore', id: g.a2 }], revisions))
		expect(await order(engine, g.a.id)).toEqual([g.a1, g.a2])
	})

	it('soft-deletes and restores a resource, but not together with other changes to it in the same batch (D58)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await applySemanticBatch(engine, batch([{ op: 'delete', id: g.b.id }], await revisionsOf(engine, g.b.id)))
		expect(await readSemanticNode(engine, 'feature', g.b.id)).toMatchObject({ deleted: true })
		const revisions = await revisionsOf(engine, g.b.id)
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'restore', id: g.b.id }, { op: 'update', id: g.b.id, data: { title: 'x', summary: 'y' } }], revisions)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.batch_conflicting_operations', path: '/operations/1' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } }, { op: 'delete', id: 'tmp:f' }])))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.batch_conflicting_operations' })] })
		await applySemanticBatch(engine, batch([{ op: 'restore', id: g.b.id }], revisions))
		expect(await readSemanticNode(engine, 'feature', g.b.id)).toMatchObject({ deleted: false })
	})

	it('creates, moves into and restores Rules under a soft-deleted Feature: the writes succeed and the Rules count as deleted (F-01 acceptance 5; 11 §2〔推得：D58、D110〕)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await applySemanticBatch(engine, batch([{ op: 'delete', id: g.a2 }], await revisionsOf(engine, g.a2)))
		await applySemanticBatch(engine, batch([{ op: 'delete', id: g.a.id }], await revisionsOf(engine, g.a.id)))
		const written = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', alias: 'tmp:new', data: { parent: g.a.id, statement: '在已刪除的 Feature 底下' } },
			{ op: 'move', id: g.b1, parent: g.a.id },
			{ op: 'restore', id: g.a2 },
			// 實際上已刪除的 Rule 本身沒有刪除標記：照樣能改（D110：牽涉其他資源，不擋寫入）。
			{ op: 'update', id: g.a1, data: { statement: 'A1 改過' } },
		], await revisionsOf(engine, g.b1, g.a2, g.a1)))
		const created = written.aliases['tmp:new']!
		for (const id of [created, g.b1, g.a2, g.a1]) expect(await nodeById(engine, id), id).toMatchObject({ node: { deleted: true, parentDeleted: true }, resource: { deleted: false } })
		expect(await order(engine, g.a.id)).toEqual([g.a1, g.a2, created, g.b1])
		// 讀取預設排除它們（D58）。
		expect((await searchSemanticNodes(engine, { query: 'A1' })).matches).toEqual([])
		// 復原 Feature 時，沒有自己帶刪除標記的 Rule 跟著回來（11 §2〔推得：D58、D321〕）。
		await applySemanticBatch(engine, batch([{ op: 'restore', id: g.a.id }], await revisionsOf(engine, g.a.id)))
		expect(await nodeById(engine, g.a1)).toMatchObject({ node: { deleted: false } })
		expect((await nodeById(engine, g.a1))!.node).not.toHaveProperty('parentDeleted')
	})
})

describe('the position of a Rule: place, move and rank (11 §2, 24 §1, D321)', () => {
	it('places a new Rule first, last, before or after a live Rule of the same Feature, and refuses any other place', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const written = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', alias: 'tmp:first', place: { first: true }, data: { parent: g.a.id, statement: '最前' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:last', place: { last: true }, data: { parent: g.a.id, statement: '最後' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:between', place: { after: g.a1 }, data: { parent: g.a.id, statement: 'A1 之後' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:before', place: { before: 'tmp:between' }, data: { parent: g.a.id, statement: '在前一條之前' } },
		]))
		const id = (alias: string) => written.aliases[alias]!
		expect(await order(engine, g.a.id)).toEqual([id('tmp:first'), g.a1, id('tmp:before'), id('tmp:between'), g.a2, id('tmp:last')])
		// 只寫新 Rule 的檔案：Feature 和原本的 Rule 不動（鄰居沒有同值時）。
		expect(written.resources.map(item => item.id).sort()).toEqual(Object.values(written.aliases).sort())
		// 位置要是同一個 Feature 底下沒有帶刪除標記的 Rule。
		await applySemanticBatch(engine, batch([{ op: 'delete', id: g.a2 }], await revisionsOf(engine, g.a2)))
		for (const [label, place, code, path] of [
			['a Rule of another Feature', { after: g.b1 }, 'semantic.invalid_place', '/operations/0/place/after'],
			['a deleted Rule', { before: g.a2 }, 'semantic.invalid_place', '/operations/0/place/before'],
			['a Feature', { after: g.a.id }, 'semantic.invalid_place', '/operations/0/place/after'],
			['a Rule created later in the batch', { after: 'tmp:later' }, 'semantic.alias_used_before_create', '/operations/0/place/after'],
		] as const) {
			const refused = await refusal(applySemanticBatch(engine, batch([
				{ op: 'create', kind: 'rule', place, data: { parent: g.a.id, statement: 'X' } },
				{ op: 'create', kind: 'rule', alias: 'tmp:later', data: { parent: g.a.id, statement: 'Y' } },
			])))
			expect(refused.diagnostics, label).toEqual([expect.objectContaining({ code, path })])
		}
	})

	it('moves a Rule to another Feature keeping its ID, writing only the Rule\'s file, last by default or at a given place (F-01 acceptance 7)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		const featureBytes = await Promise.all([g.a.id, g.b.id].map(id => readFile(join(root, 'semantic', 'features', `${id}.json`), 'utf8')))
		const before = (await readSemanticNode(engine, 'rule', g.a2))!
		const moved = await applySemanticBatch(engine, batch([{ op: 'move', id: g.a2, parent: g.b.id }], await revisionsOf(engine, g.a2)))
		expect(moved.operations).toEqual([{ index: 0, op: 'move', kind: 'rule', id: g.a2 }])
		expect(moved.resources.map(item => [item.id, item.action])).toEqual([[g.a2, 'update']])
		expect(await order(engine, g.a.id)).toEqual([g.a1])
		expect(await order(engine, g.b.id)).toEqual([g.b1, g.a2])
		// 內容不變，只換 parent 和 rank。
		const after = (await readSemanticNode(engine, 'rule', g.a2))!
		expect({ ...after.data, parent: undefined, rank: undefined }).toEqual({ ...before.data, parent: undefined, rank: undefined })
		expect(after.data.parent).toBe(g.b.id)
		expect(await Promise.all([g.a.id, g.b.id].map(id => readFile(join(root, 'semantic', 'features', `${id}.json`), 'utf8')))).toEqual(featureBytes)
		// 搬回去放在最前；只給 place 是同一個 Feature 裡重排。
		await applySemanticBatch(engine, batch([{ op: 'move', id: g.a2, parent: g.a.id, place: { first: true } }], await revisionsOf(engine, g.a2)))
		expect(await order(engine, g.a.id)).toEqual([g.a2, g.a1])
		await applySemanticBatch(engine, batch([{ op: 'move', id: g.a2, place: { after: g.a1 } }], await revisionsOf(engine, g.a2)))
		expect(await order(engine, g.a.id)).toEqual([g.a1, g.a2])
		// 只給目前的 parent：不動，不寫入，也不需要 revision。
		expect(await applySemanticBatch(engine, batch([{ op: 'move', id: g.a2, parent: g.a.id }]))).toMatchObject({ resources: [] })
	})

	it('moves a Rule into a Feature created in the same batch, and a moved Rule can be moved again', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const result = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'feature', alias: 'tmp:new', data: { title: 'N', summary: 'n' } },
			{ op: 'move', id: g.a1, parent: 'tmp:new' },
			{ op: 'move', id: g.a1, parent: g.b.id, place: { first: true } },
		], await revisionsOf(engine, g.a1)))
		expect(await order(engine, result.aliases['tmp:new']!)).toEqual([])
		expect(await order(engine, g.b.id)).toEqual([g.a1, g.b1])
		expect(await order(engine, g.a.id)).toEqual([g.a2])
	})

	it('moves only live Rules, and refuses a place that is the Rule itself or a move with nothing to do', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const s = await createSemanticNode(engine, 'scenario', { title: 'S', steps, demonstrates: [g.a1] })
		const revisions = await revisionsOf(engine, g.a1)
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'move', id: g.a.id, parent: g.b.id }])))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.invalid_move' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'move', id: s.id, parent: g.b.id }])))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.invalid_move' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'move', id: g.a1 }], revisions)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.required', path: '/operations/0' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'move', id: g.a1, place: { after: g.a1 } }], revisions)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.invalid_place', path: '/operations/0/place/after' })] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'delete', id: g.a1 }, { op: 'move', id: g.a1, parent: g.b.id }], revisions)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.batch_conflicting_operations' })] })
		// 換位置要用 move：update 裡改 parent、rank 拒絕。
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.a1, data: { parent: g.b.id, statement: 'A1' } }], revisions)))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.position_changed', path: '/operations/0/data/parent' })] })
	})

	it('keeps the order of Rules with equal rank by ID, and reassigns only the tied run on the shorter side of the place, leaving the other Rules\' files alone (11 §2〔推得：D321〕; review 2)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		// 兩個變更集在同一個位置各插一條之後的狀態（同值、ID 決定先後）：直接在磁碟上做出來。
		const rank = (await readSemanticNode(engine, 'rule', g.a2))!.data.rank
		const tie = async (statement: string) => {
			const id = (await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', data: { parent: g.a.id, statement } }]))).operations[0]!.id
			const path = join(root, 'semantic', 'rules', `${id}.json`)
			await writeFile(path, `${JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')) as object, rank }, null, 2)}\n`)
			return id
		}
		const twin = await tie('A2 的雙胞胎')
		expect(g.a2 < twin).toBe(true)
		expect(await order(engine, g.a.id)).toEqual([g.a1, g.a2, twin])
		// 插在兩條同值的 Rule 中間：沒有夾得進去的鍵，只重新配發插入點後面那一段（twin），a1、a2 的檔案不動，也不需要 twin 的 revision。
		const placed = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', alias: 'tmp:middle', place: { after: g.a2 }, data: { parent: g.a.id, statement: '中間' } }]))
		const middle = placed.aliases['tmp:middle']!
		expect(await order(engine, g.a.id)).toEqual([g.a1, g.a2, middle, twin])
		expect(placed.resources.map(item => item.id).sort()).toEqual([middle, twin].sort())
		const rankOf = async (id: string) => (await readSemanticNode(engine, 'rule', id))!.data.rank
		expect(await rankOf(g.a2)).toBe(rank)
		expect(new Set(await Promise.all([g.a1, g.a2, middle, twin].map(rankOf))).size).toBe(4)
		// 重新配發只改 rank，其他內容不變。
		expect((await readSemanticNode(engine, 'rule', twin))!.data).toMatchObject({ statement: 'A2 的雙胞胎' })
		// 三條同值、插在第一條後面：前面那一邊只有一條，只改它。
		const [x, y] = [await tie('X'), await tie('Y')]
		const run = (await order(engine, g.a.id)).filter(id => [g.a2, x, y].includes(id))
		expect(run).toEqual([g.a2, x, y].sort())
		expect((await rulesOf(engine, g.a.id)).filter(rule => run.includes(rule.id)).every(rule => rule.data.rank === rank)).toBe(true)
		const second = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', alias: 'tmp:n', place: { after: run[0]! }, data: { parent: g.a.id, statement: 'N' } }]))
		expect(second.resources.map(item => item.id).sort()).toEqual([second.aliases['tmp:n']!, run[0]!].sort())
		expect((await order(engine, g.a.id)).filter(id => [...run, second.aliases['tmp:n']].includes(id))).toEqual([run[0], second.aliases['tmp:n'], run[1], run[2]])
	})

	it('reassigns the keys when the key after the last Rule would be longer than the cap (設計提案 §1.5)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		// 一直加在最後，最後一條的鍵每幾條就長一個字元：直接做出已經到上限的狀態。
		const path = join(root, 'semantic', 'rules', `${g.b1}.json`)
		await writeFile(path, `${JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')) as object, rank: 'z'.repeat(MAX_RANK_LENGTH) }, null, 2)}\n`)
		const appended = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', alias: 'tmp:next', data: { parent: g.b.id, statement: 'B2' } }]))
		const rules = await rulesOf(engine, g.b.id)
		expect(rules.map(rule => rule.id)).toEqual([g.b1, appended.aliases['tmp:next']])
		expect(rules.every(rule => rule.data.rank.length <= MAX_RANK_LENGTH)).toBe(true)
		expect(rules[0]!.data.rank).not.toBe('z'.repeat(MAX_RANK_LENGTH))
	})

	it('refuses to reassign the key of a Rule restored in the same batch, or of a conflicted Rule even with its target revision (D230, D286; review 1)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		const rank = (await readSemanticNode(engine, 'rule', g.a2))!.data.rank
		const twin = (await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', data: { parent: g.a.id, statement: '雙胞胎' } }]))).operations[0]!.id
		const path = join(root, 'semantic', 'rules', `${twin}.json`)
		await writeFile(path, `${JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')) as object, rank }, null, 2)}\n`)
		const place = { op: 'create' as const, kind: 'rule' as const, place: { after: g.a2 }, data: { parent: g.a.id, statement: '中間' } }
		// 衝突中的 twin 要重新配發：整批拒絕，帶不帶它（目標版本）的 revision 都一樣，工具不代替人解決衝突（D230、D286）。
		for (const revisions of [{}, await revisionsOf(engine, twin)]) {
			const conflicted = await refusal(applySemanticBatch(engine, batch([place], revisions), { conflicted: new Set([twin]) }))
			expect(conflicted, JSON.stringify(revisions)).toMatchObject({ code: 'semantic.rank_conflicted', diagnostics: [expect.objectContaining({ code: 'semantic.rank_conflicted', path: '/operations/0', message: expect.stringContaining(twin) })] })
		}
		// 衝突中、但不必重新配發的 Rule（a1）不擋。
		expect((await applySemanticBatch(engine, batch([{ ...place, place: { after: g.a1 } }]), { conflicted: new Set([g.a1]) })).resources).toHaveLength(1)
		// 要重新配發的 Rule 在同一批裡復原：整批拒絕。
		await applySemanticBatch(engine, batch([{ op: 'delete', id: twin }], await revisionsOf(engine, twin)))
		const restoring = await refusal(applySemanticBatch(engine, batch([{ op: 'restore', id: twin }, place], await revisionsOf(engine, twin))))
		expect(restoring.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.batch_conflicting_operations', path: '/operations/1' })])
	})
})

describe('relation edits (11 §2, D110, D250, D336)', () => {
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
		// Rule 的 constrains（D336）：加上其他 Feature、Rule；指向自己的 Feature 拒絕；拿掉最後一個目標時整個欄位拿掉（有寫就不能是空的）。
		await applySemanticBatch(engine, batch([{ op: 'relate', id: g.a1, relation: 'constrains', add: [g.b.id, g.b1] }], await revisionsOf(engine, g.a1)))
		expect((await readSemanticNode(engine, 'rule', g.a1))!.data.constrains).toEqual([g.b.id, g.b1].sort())
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'relate', id: g.a1, relation: 'constrains', add: [g.a.id] }], await revisionsOf(engine, g.a1))))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.constrains_own_parent', path: '/operations/0' })] })
		await applySemanticBatch(engine, batch([{ op: 'relate', id: g.a1, relation: 'constrains', remove: [g.b.id, g.b1] }], await revisionsOf(engine, g.a1)))
		expect((await readSemanticNode(engine, 'rule', g.a1))!.data).not.toHaveProperty('constrains')
		// Feature 沒有 constrains（D336 之後只有 Rule 有）。
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'relate', id: g.a.id, relation: 'constrains', add: [g.b.id] }], await revisionsOf(engine, g.a.id))))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.invalid_relation' })] })
	})

	it('moving a Rule into the Feature it constrains is refused, because constrains cannot name its own parent, nor the Rule itself', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await applySemanticBatch(engine, batch([{ op: 'relate', id: g.a1, relation: 'constrains', add: [g.b.id] }], await revisionsOf(engine, g.a1)))
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'move', id: g.a1, parent: g.b.id }], await revisionsOf(engine, g.a1))))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.constrains_own_parent' })] })
		// review 第 4 點：constrains 也不能指向 Rule 自己（11 §2〔推得：D336、D250〕）。
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'relate', id: g.a1, relation: 'constrains', add: [g.a1] }], await revisionsOf(engine, g.a1))))).toMatchObject({ code: 'semantic.invalid_node', diagnostics: [expect.objectContaining({ code: 'semantic.constrains_self' })] })
		expect((await readSemanticNode(engine, 'rule', g.a1))!.data.constrains).toEqual([g.b.id])
	})
})

describe('expected revisions (ExpectedRevisionMutation, D230)', () => {
	it('needs the current revision of every existing resource the batch changes, and checks any other revision it is given', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const stale = await revisionsOf(engine, g.a1, g.b1)
		await applySemanticBatch(engine, batch([{ op: 'update', id: g.b1, data: { statement: 'B1 改過' } }], await revisionsOf(engine, g.b1)))
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.b1, data: { statement: 'x' } }], stale)))).toMatchObject({ code: 'semantic.revision_conflict', diagnostics: [expect.objectContaining({ path: `/expectedRevisions/${g.b1}` })] })
		// 沒有改到的資源也照樣比對；不存在的 key 拒絕。
		const fresh = await revisionsOf(engine, g.a1, g.b1)
		const two: SemanticOperation[] = [{ op: 'update', id: g.a1, data: { statement: 'x' } }, { op: 'update', id: g.b1, data: { statement: 'y' } }]
		expect(await refusal(applySemanticBatch(engine, batch(two, { ...fresh, [g.a.id]: 'r_stale' })))).toMatchObject({ diagnostics: [expect.objectContaining({ path: `/expectedRevisions/${g.a.id}` })] })
		expect(await refusal(applySemanticBatch(engine, batch(two, { ...fresh, [missingId()]: 'r' })))).toMatchObject({ code: 'semantic.invalid_batch', diagnostics: [expect.objectContaining({ code: 'semantic.node_not_found' })] })
		// 內容沒有改變的操作不寫入，也不需要 revision。
		expect(await applySemanticBatch(engine, batch([{ op: 'update', id: g.a1, data: { statement: 'A1' } }]))).toMatchObject({ resources: [] })
	})

	it('names a conflicted resource whose target revision is missing or stale (D230)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const conflicted = new Set([g.a1])
		const missing = await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.a1, data: { statement: 'x' } }]), { conflicted }))
		expect(missing.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.conflict_revision_required', message: expect.stringContaining('D230') })])
		const stale = await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.a1, data: { statement: 'x' } }], { [g.a1]: 'r_ours' }), { conflicted }))
		expect(stale.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.revision_conflict', message: expect.stringContaining('target') })])
		await applySemanticBatch(engine, batch([{ op: 'update', id: g.a1, data: { statement: 'x' } }], await revisionsOf(engine, g.a1)), { conflicted })
	})

	it('allows expectedRevisions up to one per operation plus 100 preconditions', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const extra = (count: number) => Object.fromEntries(Array.from({ length: count }, () => [missingId(), 'r']))
		const operation: SemanticOperation = { op: 'update', id: g.a1, data: { statement: 'x' } }
		// 101 個：上限之內，照樣比對（不存在的資源拒絕）。
		expect(await refusal(applySemanticBatch(engine, batch([operation], { ...await revisionsOf(engine, g.a1), ...extra(100) })))).toMatchObject({ diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'semantic.node_not_found' })]) })
		expect(await refusal(applySemanticBatch(engine, batch([operation], { ...await revisionsOf(engine, g.a1), ...extra(101) })))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.too_many_revisions' })] })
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
			{ op: 'move', id: g.a2, parent: g.b.id },
			{ op: 'create', kind: 'scenario', data: { title: 'S', steps, demonstrates: [g.a2] } },
		], await revisionsOf(engine, g.a2))).catch(() => undefined)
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
			expect(await order(reopened, g.b.id)).toEqual([g.b1, g.a2])
			expect(await order(reopened, g.a.id)).toEqual([g.a1])
		}
	})
})

describe('focused reads (P1-03; 24 §1, D58)', () => {
	it('reads one node with its own revision, a Feature with its Rules in order, an outline in pages, and searches text; deleted nodes only on request', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await applySemanticBatch(engine, batch([{ op: 'delete', id: g.a2 }], await revisionsOf(engine, g.a2)))
		await applySemanticBatch(engine, batch([{ op: 'delete', id: g.b.id }], await revisionsOf(engine, g.b.id)))
		const rule = await nodeById(engine, g.a1)
		const stored = (await readSemanticNode(engine, 'rule', g.a1))!
		expect(rule).toEqual({ node: { kind: 'rule', id: g.a1, deleted: false, data: stored.data }, resource: { kind: 'rule', id: g.a1, revision: stored.revision, deleted: false, title: 'A1' }, diagnostics: [] })
		const feature = (await nodeById(engine, g.a.id))!
		expect(feature.node.data).toEqual({ title: 'A', summary: 'a' })
		expect(feature.rules).toEqual([{ id: g.a1, revision: stored.revision, rank: stored.data.rank, statement: 'A1' }])
		expect((await readSemanticNodeById(engine, g.a.id, { includeDeletedRules: true })).view!.rules!.map(item => [item.id, item.deleted])).toEqual([[g.a1, undefined], [g.a2, true]])
		expect(await nodeById(engine, missingId())).toBeUndefined()
		const outline = await semanticOutline(engine)
		expect(outline.entries.map(entry => entry.id)).toEqual([g.a.id])
		expect(outline.entries[0]).toEqual({ kind: 'feature', id: g.a.id, revision: (await readSemanticNode(engine, 'feature', g.a.id))!.revision, title: 'A', rules: [{ id: g.a1, revision: stored.revision, rank: stored.data.rank, statement: 'A1' }] })
		const all = await semanticOutline(engine, { includeDeleted: true })
		expect(all.entries.map(entry => entry.id)).toEqual([g.a.id, g.b.id])
		expect(all.entries[0]!.rules!.map(item => [item.id, item.deleted])).toEqual([[g.a1, undefined], [g.a2, true]])
		const first = await semanticOutline(engine, { limit: 1, includeDeleted: true })
		expect(first.entries).toHaveLength(1)
		const second = await semanticOutline(engine, { limit: 1, includeDeleted: true, cursor: first.nextCursor! })
		expect(second).toEqual({ entries: [expect.objectContaining({ id: g.b.id })], diagnostics: [] })
		expect(await searchSemanticNodes(engine, { query: 'a2' })).toEqual({ matches: [], truncated: false, diagnostics: [] })
		// B 已軟刪除：B1 實際上也算已刪除，不列出（11 §2〔推得：D58、D321〕）。
		expect((await searchSemanticNodes(engine, { query: 'b1' })).matches).toEqual([])
		const a = await searchSemanticNodes(engine, { query: 'a' })
		expect(a.matches.map(match => [match.kind, match.id, match.fields, match.resource.id])).toEqual([['feature', g.a.id, ['/title', '/summary'], g.a.id], ['rule', g.a1, ['/statement'], g.a1]])
		expect((await searchSemanticNodes(engine, { query: 'a', limit: 1 })).truncated).toBe(true)
		expect((await searchSemanticNodes(engine, { query: '1', kinds: ['rule'] })).matches.map(match => match.id)).toEqual([g.a1])
	})

	it('lists the other nodes and names a broken file in diagnostics; a direct read of it is a clear refusal (P1-03 review)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		await writeFile(join(root, 'semantic', 'rules', `${g.b1}.json`), '{ not json')
		const outline = await semanticOutline(engine)
		expect(outline.entries.map(entry => entry.id).sort()).toEqual([g.a.id, g.b.id].sort())
		expect(outline.entries.find(entry => entry.id === g.b.id)!.rules).toEqual([])
		expect(outline.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.unreadable_resource', path: `semantic/rules/${g.b1}.json` })])
		expect((await searchSemanticNodes(engine, { query: 'A1' })).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.unreadable_resource' })])
		await expect(readSemanticNodeById(engine, g.b1)).rejects.toMatchObject({ code: 'semantic.unreadable_resource' })
		// 批次寫入也不被它擋住（算位置時略過）。
		await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', data: { parent: g.b.id, statement: 'B2' } }]))
	})
})

describe('limits keep one batch from holding the change set for long (P1-03 review)', () => {
	it('keeps relation edits on a node with 1000 targets fast, and refuses over-cap relations and batches', async () => {
		const { engine } = await openEngine()
		const targets = Array.from({ length: 1000 }, () => missingId())
		const story = await createSemanticNode(engine, 'story', { title: 'T', actor: 'A', goal: 'G', value: 'V', motivates: targets })
		let current = targets
		const operations: SemanticOperation[] = Array.from({ length: 10 }, () => {
			const remove = current.slice(0, 500)
			const add = Array.from({ length: 500 }, () => missingId())
			current = [...current.slice(500), ...add]
			return { op: 'relate', id: story.id, relation: 'motivates', remove, add }
		})
		const started = performance.now()
		await applySemanticBatch(engine, batch(operations, { [story.id]: story.revision }))
		expect(performance.now() - started).toBeLessThan(15_000)
		expect((await readSemanticNode(engine, 'story', story.id))!.data.motivates).toHaveLength(1000)
		const tooMany = await refusal(applySemanticBatch(engine, batch([{ op: 'relate', id: story.id, relation: 'motivates', add: [missingId()] }], await revisionsOf(engine, story.id))))
		expect(tooMany.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.too_many_targets' })])
		const big: SemanticOperation[] = Array.from({ length: 11 }, () => ({ op: 'create', kind: 'story', data: { title: 'T', actor: 'A', goal: 'G', value: 'V', motivates: Array.from({ length: 1000 }, () => missingId()) } }))
		expect(await refusal(applySemanticBatch(engine, batch(big)))).toMatchObject({ code: 'semantic.invalid_batch', diagnostics: [expect.objectContaining({ code: 'semantic.batch_too_large', path: '/operations' })] })
	})
})

describe('pre-assigned IDs in the storage engine (P1-03 review)', () => {
	it('refuses a pre-assigned ID that is another resource, even soft-deleted or in another collection', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await applySemanticBatch(engine, batch([{ op: 'delete', id: g.b.id }], await revisionsOf(engine, g.b.id)))
		const story = { title: 'T', actor: 'A', goal: 'G', value: 'V', motivates: [g.a.id] }
		await expect(engine.writeBatch([{ action: 'create', kind: 'story', id: g.b.id, data: story }])).rejects.toMatchObject({ code: 'persistence.resource_exists' })
		await expect(engine.writeBatch([{ action: 'create', kind: 'story', id: g.a1, data: story }])).rejects.toMatchObject({ code: 'persistence.resource_exists' })
	})
})

describe('acting on an alias before its create (P1-03 review)', () => {
	it('names the alias instead of answering not found', async () => {
		const { engine } = await openEngine()
		const refused = await refusal(applySemanticBatch(engine, batch([
			{ op: 'update', id: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
		])))
		expect(refused).toMatchObject({ code: 'semantic.invalid_batch', diagnostics: [expect.objectContaining({ code: 'semantic.alias_used_before_create', path: '/operations/0/id', message: expect.stringContaining('tmp:f') })] })
	})
})

describe('decision tables in a batch (P1-20)', () => {
	it('replaces a tmp: alias in a decision table condition\'s lifecycleId before validation (24 §1)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const table = (lifecycleId: string) => ({
			conditions: [{ name: 'phase', lifecycleId }],
			outputs: [{ name: 'allowed', domain: ['yes', 'no'] }],
			hitPolicy: 'first',
			rules: [{ id: 'r1', then: { allowed: 'no' } }],
		})
		// 用另一個建立操作的代號代替 Lifecycle，確認換成 ID 之後才檢查格式。
		const written = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.b.id, statement: 'R', decisionTable: table('tmp:later') } },
			{ op: 'create', kind: 'feature', alias: 'tmp:later', data: { title: 'L', summary: 'l' } },
		]))
		expect((await readSemanticNode(engine, 'rule', written.aliases['tmp:r']!))!.data.decisionTable).toMatchObject({ conditions: [{ name: 'phase', lifecycleId: written.aliases['tmp:later'] }] })
		expect(await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.b1, data: { statement: 'B1', decisionTable: table('tmp:nowhere') } }], await revisionsOf(engine, g.b1))))).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.alias_undefined', path: '/operations/0/data/decisionTable/conditions/0/lifecycleId' })] })
	})
})

// P1-05：statement 裡的 `{{ref:tmp:…}}`（24 §1：代號可以寫在任何寫內部 ID 的地方，包括 `{{ref:…}}`；寫進檔案的一律是內部 ID；
// 沒有定義的代號整批拒絕）。標記本身寫錯是 11 §2 的寫入錯誤，整批失敗（24 §1）。
describe('{{ref}} text references in a batch (P1-05; 24 §1, D250, 11 §2)', () => {
	it('replaces tmp: aliases inside statements with IDs before validation: new Rules and updates', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const written = await applySemanticBatch(engine, batch([
			// 代號可以寫在定義它的操作之前。
			{ op: 'create', kind: 'rule', alias: 'tmp:early', data: { parent: g.b.id, statement: '見 {{ref:tmp:late}} 和 {{ref:tmp:inner}}' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'f' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:inner', data: { parent: 'tmp:f', statement: `依 {{ref:tmp:early}}、{{ref:${g.a1}}}` } },
			{ op: 'create', kind: 'rule', alias: 'tmp:late', data: { parent: g.a.id, statement: '{{ref:tmp:inner}}{{ref:tmp:inner}}' } },
			{ op: 'update', id: g.a2, data: { statement: '改成引用 {{ref:tmp:late}}', notes: '備註' } },
		], await revisionsOf(engine, g.a2)))
		const { 'tmp:early': early, 'tmp:inner': inner, 'tmp:late': late } = written.aliases as Record<string, string>
		expect((await nodeById(engine, early!))?.node.data.statement).toBe(`見 {{ref:${late}}} 和 {{ref:${inner}}}`)
		expect((await nodeById(engine, inner!))?.node.data.statement).toBe(`依 {{ref:${early}}}、{{ref:${g.a1}}}`)
		expect((await nodeById(engine, late!))?.node).toMatchObject({ kind: 'rule', data: { statement: `{{ref:${inner}}}{{ref:${inner}}}` } })
		expect((await nodeById(engine, g.a2))?.node.data.statement).toBe(`改成引用 {{ref:${late}}}`)
	})

	it('refuses the whole batch for an undefined alias or a malformed marker in a statement, and writes nothing', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const before = await revisionsOf(engine, g.a1, g.b1)
		const undefinedAlias = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', data: { parent: g.b.id, statement: 'ok' } },
			{ op: 'update', id: g.a1, data: { statement: '見 {{ref:tmp:nowhere}}' } },
			{ op: 'create', kind: 'rule', data: { parent: g.b.id, statement: '{{ref:tmp:also}}' } },
		], before)))
		expect(undefinedAlias.diagnostics.map(item => [item.code, item.path])).toEqual([
			['semantic.alias_undefined', '/operations/1/data/statement'],
			['semantic.alias_undefined', '/operations/2/data/statement'],
		])
		const malformed = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', data: { parent: g.b.id, statement: 'ok' } },
			{ op: 'update', id: g.a1, data: { statement: `見 {{ref:${g.b1}` } },
		], before)))
		expect(malformed.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.invalid_text_ref', path: '/operations/1/data/statement' })])
		expect(await revisionsOf(engine, g.a1, g.b1)).toEqual(before)
	})

	// 21 §2〔共識：D250、D258、D259〕：讀取時把標記換成目標 statement 的第一行，已軟刪除的加上標示、不存在的顯示 ID 標成不存在；
	// 讀取回應保留原始標記供寫回；`\{{ref:` 是字面文字。
	it('reads a statement with display text and references, keeps the raw text for writing back, and round-trips an escaped literal (D258, D259)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const missing = missingId()
		const gone = await createSemanticNode(engine, 'feature', { title: 'D', summary: 'd' })
		const d1 = (await createSemanticNode(engine, 'rule', { parent: gone.id, statement: 'D1' })).id
		const c1 = (await createSemanticNode(engine, 'rule', { parent: g.b.id, statement: 'C1' })).id
		const raw = `見 {{ref:${g.a1}}}、{{ref:${c1}}}、{{ref:${g.b1}}}、{{ref:${missing}}}、{{ref:${g.a.id}}}、{{ref:${d1}}}；寫法是 \\{{ref:<內部 ID>}}`
		const written = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.a.id, statement: raw } },
			{ op: 'update', id: c1, data: { statement: 'C1 第一行\n第二行' } },
			{ op: 'delete', id: g.b1 },
			// 所屬的 Feature 已軟刪除的 Rule 也算已刪除。
			{ op: 'delete', id: gone.id },
		], await revisionsOf(engine, c1, g.b1, gone.id)))
		const ruleId = written.aliases['tmp:r']!
		const view = (await readSemanticNodeById(engine, ruleId)).view!
		expect(view.node.data.statement).toBe(raw)
		expect(view.statements).toEqual([{
			node: ruleId,
			path: '/statement',
			text: `見 A1、C1 第一行、B1 (deleted)、${missing} (missing)、A、D1 (deleted)；寫法是 {{ref:<內部 ID>}}`,
			references: [
				{ id: g.a1, kind: 'rule', label: 'A1', deleted: false, missing: false },
				{ id: c1, kind: 'rule', label: 'C1 第一行', deleted: false, missing: false },
				{ id: g.b1, kind: 'rule', label: 'B1', deleted: true, missing: false },
				{ id: missing, label: missing, deleted: false, missing: true },
				{ id: g.a.id, kind: 'feature', label: 'A', deleted: false, missing: false },
				{ id: d1, kind: 'rule', label: 'D1', deleted: true, missing: false },
			],
		}])
		expect((await readSemanticNodeById(engine, g.a1)).view!.statements).toBeUndefined()
		// 讀到的原文直接寫回：內容不變（跳脫和標記都還在）。
		await applySemanticBatch(engine, batch([{ op: 'update', id: ruleId, data: view.node.data }], await revisionsOf(engine, ruleId)))
		expect((await readSemanticNodeById(engine, ruleId)).view!.node.data.statement).toBe(raw)
		// 大綱和搜尋只回原文。
		const outline = await semanticOutline(engine, { kinds: ['feature'] })
		expect(outline.entries.find(entry => entry.id === g.a.id)!.rules!.find(rule => rule.id === ruleId)!.statement).toBe(raw)
		expect((await searchSemanticNodes(engine, { query: '寫法是' })).matches).toEqual([expect.objectContaining({ id: ruleId, label: raw })])
	})

	it('labels wrong-kind targets by kind and name (Lifecycle, example data, Asset, Scenario), and falls back to the ID for an unreadable file (21 §4)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		const lifecycle = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: { subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } } }]))
		const doorId = lifecycle.aliases['tmp:door']!
		const fixture = await engine.collection('fixture').create({ name: '三個專案', value: [1, 2, 3] })
		const asset = await engine.assets.create({ name: 'logo.png', mediaType: 'image/png', content: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]) })
		const scenario = await createSemanticNode(engine, 'scenario', { title: '開門', steps, demonstrates: [g.a1] })
		const unreadable = missingId()
		await mkdir(join(root, 'semantic', 'stories'), { recursive: true })
		await writeFile(join(root, 'semantic', 'stories', `${unreadable}.json`), '{')
		const written = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.a.id, statement: `{{ref:${doorId}}} {{ref:${fixture.id}}} {{ref:${asset.id}}} {{ref:${scenario.id}}} {{ref:${unreadable}}} {{ref:${g.b1}}}` } }]))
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

	// review 第 3 點：被引用的 Rule 檔讀不懂時不算「不存在」：label 用 ID，檔案記進 diagnostics，同一個檔案只記一次；和這次讀取無關的
	// 讀不懂的檔案不列。
	it('shows an unreadable referenced Rule by its ID rather than as missing, and lists its file once (D258, P1-03)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		const missing = missingId()
		const written = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.a.id, statement: `見 {{ref:${g.b1}}}、再見 {{ref:${g.b1}}} 和 {{ref:${missing}}}` } },
			{ op: 'create', kind: 'rule', alias: 'tmp:clean', data: { parent: g.a.id, statement: `見 {{ref:${g.a2}}}` } },
		]))
		await writeFile(join(root, 'semantic', 'rules', `${g.b1}.json`), '{ not json')
		await writeFile(join(root, 'semantic', 'features', `${missingId()}.json`), '{')
		const read = await readSemanticNodeById(engine, written.aliases['tmp:r']!)
		expect(read.view!.statements![0]!.references).toEqual([
			{ id: g.b1, kind: 'rule', label: g.b1, deleted: false, missing: false },
			{ id: missing, label: missing, deleted: false, missing: true },
		])
		expect(read.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.unreadable_resource', `semantic/rules/${g.b1}.json`]])
		// 引用都解析得到的 Rule：讀不懂的檔案和這次讀取無關，不列。
		expect((await readSemanticNodeById(engine, written.aliases['tmp:clean']!)).diagnostics).toEqual([])
	})

	it('lists the Feature file of a readable referenced Rule when that file cannot be read, once (review nit)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		const written = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.a.id, statement: `見 {{ref:${g.b1}}} 和 {{ref:${g.b1}}}` } }]))
		await writeFile(join(root, 'semantic', 'features', `${g.b.id}.json`), '{ not json')
		const read = await readSemanticNodeById(engine, written.aliases['tmp:r']!)
		// b1 讀得懂，照常顯示；它的 Feature 讀不懂，判斷不了是否實際上已刪除，檔案列進 diagnostics。
		expect(read.view!.statements![0]!.references).toEqual([{ id: g.b1, kind: 'rule', label: 'B1', deleted: false, missing: false }])
		expect(read.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.unreadable_resource', `semantic/features/${g.b.id}.json`]])
	})

	it('resolves missing targets without reading other files one by one, and refuses too many references per statement and per batch', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		// 繞過服務：一條 Rule 有 100 個解析不到的引用。
		const ruleId = missingId()
		await writeFile(join(root, 'semantic', 'rules', `${ruleId}.json`), `${JSON.stringify({ id: ruleId, parent: g.a.id, rank: 'a8', statement: Array.from({ length: 100 }, () => `{{ref:${missingId()}}}`).join(' ') })}\n`)
		let reads = 0
		const counted = {
			collection: (kind: string) => {
				const collection = engine.collection(kind)
				// 找節點本身會依種類試讀這個 ID；其他 ID 不該逐一讀（Rule 的 parent 照樣讀一次）。
				return { read: (id: string) => (id !== ruleId && id !== g.a.id && reads++, collection.read(id)), list: collection.list.bind(collection), ids: collection.ids.bind(collection) }
			},
			assets: engine.assets,
		}
		const started = performance.now()
		const view = (await readSemanticNodeById(counted, ruleId)).view!
		expect(performance.now() - started).toBeLessThan(5000)
		expect(view.statements![0]!.references.every(reference => reference.missing)).toBe(true)
		expect(view.statements![0]!.references).toHaveLength(100)
		expect(reads).toBe(0)
		// 一段 statement 最多 100 個不同的引用；批次寫入把引用算進目標總數。
		const tooMany = await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.a1, data: { statement: Array.from({ length: 101 }, () => `{{ref:${missingId()}}}`).join(' ') } }], await revisionsOf(engine, g.a1))))
		expect(tooMany.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.too_many_text_refs', path: '/operations/0/data/statement' })])
		const many = (count: number) => Array.from({ length: count }, () => `{{ref:${missingId()}}}`).join(' ')
		const tooLarge = await refusal(applySemanticBatch(engine, batch(Array.from({ length: 101 }, () => ({ op: 'create' as const, kind: 'rule' as const, data: { parent: g.b.id, statement: many(100) } })))))
		expect(tooLarge.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.batch_too_large' })])
	})

	it('reports a repeated undefined alias once per statement', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const refused = await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.a1, data: { statement: '{{ref:tmp:x}} {{ref:tmp:x}} {{ref:tmp:y}}' } }], await revisionsOf(engine, g.a1))))
		expect(refused.diagnostics.map(item => [item.code, item.message.split(' ')[0]])).toEqual([['semantic.alias_undefined', 'tmp:x'], ['semantic.alias_undefined', 'tmp:y']])
	})
})
