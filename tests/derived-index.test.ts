import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { buildDerivedIndex, clearDerivedIndexCache, type DerivedIndex, type IndexContributor, type ValidationDiagnostic, type WorkspaceIndexConfig } from '../src/platform/derived-index/index'
import { validateMergeResult } from '../src/platform/derived-index/merge-check'
import { clearSnapshotDigestCache, engineSnapshot, gitTreeSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge, validateDerivedIndex } from '../src/platform/derived-index/validate'
import { withGitSession } from '../src/platform/git/isolated-git'
import type { DecisionTable } from '../src/platform/semantic/decision-table'
import type { LifecycleDomainResolver } from '../src/platform/semantic/decision-table-check'
import { SEMANTIC_INDEX_CONTRIBUTORS } from '../src/platform/semantic/index-contributors'
import { createSemanticNode, deleteSemanticNode, readSemanticNode, updateSemanticNode, type SemanticInput } from '../src/platform/semantic/nodes'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { commitAll, git } from './support/git'
import { makeStorageProject, NOTES } from './support/storage-project'

// 驗收依據（P1-04，docs/plan/phase-1.md）：「引用不存在的目標時 merge 被擋、寫入照樣成功；指向已軟刪除資源只出現警告；刪掉索引後
// 重建的結果相同」。merge 被擋的那一段（合併前限制的接線）在 platform-projects-merge.test.ts、platform-projects-branch-merges.test.ts。
// 其他行為照 RFC：
// - 21 §1 第 3 點、§2、§3（D95）：反向關聯只靠可以重建的衍生索引；關聯和結構性引用都進索引。
// - 21 §4、D110：目標存在、種類、沒有重複的確定性檢查；目標不存在擋 merge，已軟刪除只警告（D58）。
// - 20 §7：圖完整性（關係合法、ID 唯一）在 validate 檢查；11 §2（D255）：兩個檔案有同一個內嵌節點 ID 時擋 merge；
//   目標分支上的內嵌節點 ID 在 merge 結果裡要仍然存在（可以是軟刪除）〔推得：D252、D255〕。
// - 22 §3：merge 之後的結果通過 schema（繞過服務的檔案）。20 §8〔推得：D249〕：Asset 的中繼資料和內容一致。
// - 11 §8（D110、D241）：決策表的 missing_target 擋 merge、deleted_target 只警告、advisory 不擋。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearSnapshotDigestCache()
})

const newId = createUuidV7Generator()

async function setup() {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: [...PRODUCT_RESOURCE_COLLECTIONS, NOTES] })
	const root = join(project.repo, '.specdesk')
	return { project, engine, root, repo: project.repo }
}

const story = (motivates: readonly string[]): SemanticInput['story'] => ({ title: '撰寫規格', actor: 'PM', goal: '寫下需求', value: '有共同的依據', motivates })
const feature = (rules: SemanticInput['feature']['rules'] = [{ statement: '標題必填' }]): SemanticInput['feature'] => ({ title: '變更集', summary: '開、寫、merge', rules })
const contract = (constrains: readonly string[], clauses: SemanticInput['contract']['clauses'] = [{ statement: 'CLI 回傳 JSON' }]): SemanticInput['contract'] => ({ title: 'CLI', summary: 'specdesk CLI', constrains, clauses })
const scenario = (demonstrates: readonly string[]): SemanticInput['scenario'] => ({ title: '開一個變更集', steps: [{ keyword: 'when', text: '開' }, { keyword: 'then', text: '看到' }], demonstrates })

async function graph(engine: FileNativePersistence) {
	const f = await createSemanticNode(engine, 'feature', feature([{ statement: '標題必填' }, { statement: '標題不超過 200 字' }]))
	const ruleId = f.data.rules[0]!.id
	const c = await createSemanticNode(engine, 'contract', contract([f.id], [{ statement: 'CLI 回傳 JSON', constrains: [ruleId] }]))
	const s = await createSemanticNode(engine, 'story', story([f.id]))
	const sc = await createSemanticNode(engine, 'scenario', scenario([ruleId, f.id]))
	return { featureId: f.id, ruleId, otherRuleId: f.data.rules[1]!.id, contractId: c.id, clauseId: c.data.clauses[0]!.id, storyId: s.id, scenarioId: sc.id }
}

function indexOf(engine: FileNativePersistence, config: WorkspaceIndexConfig = PRODUCT_WORKSPACE_INDEX): Promise<DerivedIndex> {
	return engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), config))
}

async function validate(engine: FileNativePersistence, config: WorkspaceIndexConfig = PRODUCT_WORKSPACE_INDEX): Promise<readonly ValidationDiagnostic[]> {
	return validateDerivedIndex(await indexOf(engine, config))
}

function indexAt(repo: string, commit: string, config: WorkspaceIndexConfig = PRODUCT_WORKSPACE_INDEX): Promise<DerivedIndex> {
	return withGitSession({ kind: 'none' }, async session => buildDerivedIndex(await gitTreeSnapshot(session, repo, { commit, workspacePath: '.specdesk' }), config))
}

function commit(repo: string, message: string): string {
	commitAll(repo, message)
	return git(repo, 'rev-parse', 'HEAD').trim()
}

/** 繞過服務直接寫一個語意檔案（例如有人直接 push）。 */
async function writeRaw(root: string, path: string, value: unknown): Promise<void> {
	await mkdir(join(root, path, '..'), { recursive: true })
	await writeFile(join(root, path), resourceJsonBytes(value))
}

const pick = (list: readonly ValidationDiagnostic[]) => list.map(item => [item.level, item.code, item.file, item.path])

describe('derived reverse index (21 §1–§3, D95, D72)', () => {
	it('indexes relations and nodes with reverse lookups, including embedded Rules and Clauses', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		const index = await indexOf(engine)
		expect(index.resolve(ids.ruleId)).toEqual([expect.objectContaining({ id: ids.ruleId, kind: 'rule', embedded: true, owner: ids.featureId, pointer: '/rules/0', file: `semantic/features/${ids.featureId}.json`, deleted: false })])
		expect(index.referencesTo(ids.ruleId).map(item => [item.relation, item.category, item.source.id, item.source.kind, item.path])).toEqual([
			['constrains', 'relation', ids.clauseId, 'clause', '/clauses/0/constrains/0'],
			['demonstrates', 'relation', ids.scenarioId, 'scenario', '/demonstrates/0'],
		])
		expect(index.referencesTo(ids.featureId).map(item => [item.relation, item.source.kind])).toEqual([['constrains', 'contract'], ['demonstrates', 'scenario'], ['motivates', 'story']])
		expect(index.referencesFrom(ids.scenarioId).map(item => item.target).sort()).toEqual([ids.ruleId, ids.featureId].sort())
		expect(index.referencesTo(ids.otherRuleId)).toEqual([])
		expect(await validateDerivedIndex(index)).toEqual([])
	})

	it('rebuilds to the same result: from the worktree, from the Git tree of the same content, and after the cache is cleared', async () => {
		const { engine, repo } = await setup()
		const ids = await graph(engine)
		await deleteSemanticNode(engine, 'story', { id: ids.storyId, expectedRevision: (await readSemanticNode(engine, 'story', ids.storyId))!.revision })
		await engine.assets.create({ name: 'logo.png', mediaType: 'image/png', content: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0, 255, 10, 13]) })
		const head = commit(repo, 'content')
		const fromWorktree = (await indexOf(engine)).toJSON()
		const fromGit = await indexAt(repo, head)
		expect(fromGit.toJSON()).toEqual(fromWorktree)
		// 同一個 tree 從快取拿到同一份；清掉快取（刪掉索引）重建，結果相同。
		expect(await indexAt(repo, head)).toBe(fromGit)
		clearDerivedIndexCache()
		clearSnapshotDigestCache()
		const rebuilt = await indexAt(repo, head)
		expect(rebuilt).not.toBe(fromGit)
		expect(rebuilt.toJSON()).toEqual(fromWorktree)
		expect(await validateDerivedIndex(rebuilt)).toEqual(await validateDerivedIndex(fromGit))
		expect((await indexOf(engine)).toJSON()).toEqual(fromWorktree)
	})

	it('has an index contributor for every collection the product registers, at the same directory', () => {
		// 新的集合（例如 P1-17 的 Lifecycle）登記在 workspace-collections.ts 時，也要在 workspace-index.ts 登記，否則它的 ID 不是節點，
		// 指向它的引用都會變成目標不存在。
		expect(PRODUCT_WORKSPACE_INDEX.contributors.map(item => [item.kind, item.directory])).toEqual(PRODUCT_RESOURCE_COLLECTIONS.map(item => [item.kind, item.directory]))
	})

	it('lets other collections plug in their own nodes and references', async () => {
		const { engine, root } = await setup()
		const ids = await graph(engine)
		const noteId = newId()
		await writeRaw(root, `notes/${noteId}.json`, { id: noteId, about: [ids.ruleId, newId()] })
		const notes: IndexContributor = {
			kind: 'note',
			directory: 'notes',
			extract: resource => ({ diagnostics: [], nodes: [], references: (resource.data.about as string[]).map((target, index) => ({ source: resource.id, path: `/about/${index}`, relation: 'about', category: 'structural' as const, target })) }),
		}
		const config: WorkspaceIndexConfig = { contributors: [...SEMANTIC_INDEX_CONTRIBUTORS, notes] }
		const index = await indexOf(engine, config)
		expect(index.referencesTo(ids.ruleId).map(item => item.relation)).toContain('about')
		expect(pick(await validateDerivedIndex(index))).toEqual([['error', 'validation.target_missing', `notes/${noteId}.json`, '/about/1']])
		await expect(indexOf(engine, { contributors: [...SEMANTIC_INDEX_CONTRIBUTORS, { ...notes, directory: 'semantic/stories' }] })).rejects.toThrow(TypeError)
	})
})

describe('validate (21 §4, D110, D58, 20 §7, D255)', () => {
	it('lets a write name a target that does not exist and reports it as an error that blocks merge', async () => {
		const { engine } = await setup()
		const missing = newId()
		const created = await createSemanticNode(engine, 'scenario', scenario([missing]))
		const diagnostics = await validate(engine)
		expect(pick(diagnostics)).toEqual([['error', 'validation.target_missing', `semantic/scenarios/${created.id}.json`, '/demonstrates/0']])
		expect(diagnostics[0]).toMatchObject({ node: created.id, target: missing })
		expect(blocksMerge(diagnostics)).toHaveLength(1)
	})

	it('only warns about soft-deleted targets: a deleted resource, a deleted Rule, and a Rule of a deleted Feature', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		const other = await createSemanticNode(engine, 'feature', feature([{ statement: '另一條' }]))
		const otherRule = other.data.rules[0]!.id
		await createSemanticNode(engine, 'scenario', scenario([otherRule]))
		const current = (await readSemanticNode(engine, 'feature', ids.featureId))!
		const rules = current.data.rules.map(rule => rule.id === ids.ruleId ? { id: rule.id, deleted: true as const } : rule)
		expect((await updateSemanticNode(engine, 'feature', { id: ids.featureId, expectedRevision: current.revision, data: { ...current.data, rules } })).ok).toBe(true)
		await deleteSemanticNode(engine, 'feature', { id: other.id, expectedRevision: (await readSemanticNode(engine, 'feature', other.id))!.revision })
		const diagnostics = await validate(engine)
		expect(diagnostics.every(item => item.level === 'warning' && item.code === 'validation.target_deleted')).toBe(true)
		expect(diagnostics.map(item => item.target).sort()).toEqual([ids.ruleId, ids.ruleId, otherRule].sort())
		expect(blocksMerge(diagnostics)).toEqual([])
	})

	it('reports a relation whose target became the wrong kind as an error (graph integrity), not refused at write time', async () => {
		const { engine, root } = await setup()
		const ids = await graph(engine)
		// 繞過服務：Story 的 motivates 指向一條 Rule。
		await writeRaw(root, `semantic/stories/${ids.storyId}.json`, { ...story([ids.ruleId]), id: ids.storyId })
		expect(pick(await validate(engine))).toEqual([['error', 'validation.target_kind', `semantic/stories/${ids.storyId}.json`, '/motivates/0']])
	})

	it('reports the same embedded ID in two files, at each copy, as errors (D255)', async () => {
		const { engine, root } = await setup()
		const ids = await graph(engine)
		const copy = newId()
		await writeRaw(root, `semantic/features/${copy}.json`, { id: copy, title: '複本', summary: '同一條 Rule', rules: [{ id: ids.ruleId, statement: '標題必填' }] })
		const diagnostics = await validate(engine)
		expect(pick(diagnostics)).toEqual([ids.featureId, copy].sort().map(id => ['error', 'validation.duplicate_id', `semantic/features/${id}.json`, '/rules/0/id']))
		expect(diagnostics.every(item => item.node === ids.ruleId)).toBe(true)
	})

	it('reports files that bypassed the service: invalid content, unreadable JSON and a wrong id, without hiding the rest', async () => {
		const { engine, root } = await setup()
		const ids = await graph(engine)
		await writeRaw(root, `semantic/scenarios/${ids.scenarioId}.json`, { ...scenario([ids.ruleId]), steps: [{ keyword: 'then', text: '先看到' }, { keyword: 'when', text: '再開' }], id: ids.scenarioId })
		const broken = newId()
		await writeFile(join(root, `semantic/stories/${broken}.json`), '{ not json')
		const renamed = newId()
		await writeRaw(root, `semantic/stories/${renamed}.json`, { ...story([ids.featureId]), id: newId() })
		// 另一個資源引用讀不懂的檔案：它照樣算存在（和寫入時的種類解析一致），不另外報目標不存在。
		await createSemanticNode(engine, 'scenario', scenario([ids.featureId]))
		expect(pick(await validate(engine))).toEqual([
			['error', 'semantic.step_order', `semantic/scenarios/${ids.scenarioId}.json`, '/steps'],
			['error', 'validation.unreadable_resource', `semantic/stories/${broken}.json`, '/'],
			['error', 'validation.unreadable_resource', `semantic/stories/${renamed}.json`, '/'],
		].sort((a, b) => String(a[2]).localeCompare(String(b[2]))))
	})
})

describe('decision tables in validate (11 §8, D110, D241)', () => {
	const LIFECYCLE = newId()
	const table = (extra: Partial<DecisionTable> = {}): DecisionTable => ({
		conditions: [{ name: 'phase', lifecycleId: LIFECYCLE, member: 'setup' }, { name: 'role', domain: ['admin', 'member'] }],
		outputs: [{ name: 'allowed', domain: ['yes', 'no'] }],
		hitPolicy: 'unique',
		rules: [{ id: 'r1', when: { role: 'admin' }, then: { allowed: 'yes' } }],
		...extra,
	} as DecisionTable)
	const lifecycles = (deleted: boolean): LifecycleDomainResolver => ref => ref.lifecycleId === LIFECYCLE && ref.member === 'setup' ? { status: 'found', deleted, states: ['draft', 'ready'] } : { status: 'lifecycle_missing' }

	it('blocks on a missing Lifecycle, warns on a deleted one, and never blocks on advisory findings', async () => {
		const { engine } = await setup()
		const f = await createSemanticNode(engine, 'feature', feature([{ statement: '誰可以改', decisionTable: table() }]))
		const file = `semantic/features/${f.id}.json`
		const index = await indexOf(engine)
		expect(index.referencesTo(LIFECYCLE).map(item => [item.relation, item.category, item.source.kind, item.path])).toEqual([['decisionTable.lifecycle', 'structural', 'rule', '/rules/0/decisionTable/conditions/0/lifecycleId']])
		// 沒有 Lifecycle（P1-17 之前）：目標不存在，只報決策表自己的一筆（兩層解析），不另外報 validation.target_missing。
		expect(pick(await validate(engine))).toEqual([['error', 'decision_table.lifecycle_missing', file, '/rules/0/decisionTable/conditions/0']])
		const deleted = await validate(engine, { ...PRODUCT_WORKSPACE_INDEX, context: { lifecycles: () => lifecycles(true) } })
		expect(pick(deleted.filter(item => item.level !== 'advisory'))).toEqual([['warning', 'decision_table.lifecycle_deleted', file, '/rules/0/decisionTable/conditions/0']])
		expect(deleted.filter(item => item.level === 'advisory').map(item => item.code)).toContain('decision_table.gap')
		expect(blocksMerge(deleted)).toEqual([])
	})

	it('drops advisory findings of a deleted Rule but keeps its D110 findings', async () => {
		const { engine } = await setup()
		const f = await createSemanticNode(engine, 'feature', feature([{ statement: '誰可以改', decisionTable: table() }, { statement: '另一條' }]))
		const current = (await readSemanticNode(engine, 'feature', f.id))!
		const rules = current.data.rules.map((rule, index) => index === 0 ? { id: rule.id, deleted: true as const } : rule)
		expect((await updateSemanticNode(engine, 'feature', { id: f.id, expectedRevision: current.revision, data: { ...current.data, rules } })).ok).toBe(true)
		expect((await validate(engine)).map(item => item.code)).toEqual(['decision_table.lifecycle_missing'])
		expect(await validate(engine, { ...PRODUCT_WORKSPACE_INDEX, context: { lifecycles: () => lifecycles(false) } })).toEqual([])
	})
})

describe('merge-time checks on Git trees (22 §3, 11 §2, 20 §8)', () => {
	async function check(repo: string, result: string, base: string) {
		return withGitSession({ kind: 'none' }, session => validateMergeResult(session, repo, { result, base, workspacePath: '.specdesk', config: PRODUCT_WORKSPACE_INDEX }))
	}

	it('blocks when an embedded ID on the target branch vanishes from the result, but not when it is soft-deleted or moved', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		const file = `semantic/features/${ids.featureId}.json`
		const stored = JSON.parse(await readFile(join(root, file), 'utf8')) as JsonObject & { rules: JsonObject[] }
		await writeRaw(root, file, { ...stored, rules: stored.rules.filter(rule => rule.id !== ids.otherRuleId) })
		const removed = commit(repo, 'remove a Rule outright')
		expect(pick(await check(repo, removed, base))).toEqual([['error', 'validation.embedded_node_vanished', file, '/rules/1/id']])
		// 軟刪除的照樣存在。
		await writeRaw(root, file, { ...stored, rules: [stored.rules[0], { ...stored.rules[1], deleted: true }] })
		const softDeleted = commit(repo, 'soft-delete it')
		expect(await check(repo, softDeleted, base)).toEqual([])
		// 搬到另一個 Feature 的也算存在。
		await writeRaw(root, file, { ...stored, rules: [stored.rules[0]] })
		const other = newId()
		await writeRaw(root, `semantic/features/${other}.json`, { id: other, title: '另一個', summary: '搬過來', rules: [stored.rules[1]] })
		const moved = commit(repo, 'move it')
		expect(await check(repo, moved, base)).toEqual([])
	})

	it('reports a dangling reference and a soft-deleted target in the result with their levels', async () => {
		const { engine, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		const dangling = await createSemanticNode(engine, 'scenario', scenario([newId()]))
		await deleteSemanticNode(engine, 'feature', { id: ids.featureId, expectedRevision: (await readSemanticNode(engine, 'feature', ids.featureId))!.revision })
		const result = commit(repo, 'result')
		const diagnostics = await check(repo, result, base)
		expect(blocksMerge(diagnostics).map(item => [item.code, item.file])).toEqual([['validation.target_missing', `semantic/scenarios/${dangling.id}.json`]])
		expect(diagnostics.filter(item => item.level === 'warning').length).toBeGreaterThan(0)
	})

	it('checks Asset metadata against the content in Git, bytes as stored (20 §8)', async () => {
		const { engine, root, repo } = await setup()
		const content = Buffer.from(Array.from({ length: 256 }, (_, index) => index))
		const asset = await engine.assets.create({ name: 'raw.bin', mediaType: 'application/octet-stream', content })
		const base = commit(repo, 'asset')
		expect(await check(repo, base, base)).toEqual([])
		const contentFile = `assets/${asset.id}/content`
		await writeFile(join(root, contentFile), Buffer.concat([content.subarray(0, 255), Buffer.from([0])]))
		const changed = commit(repo, 'change the bytes outside specdesk')
		expect(pick(await check(repo, changed, base))).toEqual([['error', 'asset.content_mismatch', contentFile, '/']])
		// worktree 上的驗證得到同樣的結果。
		expect(pick(await validate(engine))).toEqual([['error', 'asset.content_mismatch', contentFile, '/']])
		await rm(join(root, contentFile))
		const missing = commit(repo, 'remove the content')
		expect(pick(await check(repo, missing, base))).toEqual([['error', 'asset.content_missing', contentFile, '/']])
		const metadataFile = `assets/${asset.id}/asset.json`
		const metadata = JSON.parse(await readFile(join(root, metadataFile), 'utf8')) as JsonObject
		await writeFile(join(root, contentFile), content)
		await writeRaw(root, metadataFile, { ...metadata, size: -1 })
		const invalid = commit(repo, 'break the metadata')
		expect(pick(await check(repo, invalid, base))).toEqual([['error', 'asset.invalid_size', metadataFile, '/size']])
	})
})
