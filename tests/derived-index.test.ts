import { mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { buildDerivedIndex, clearDerivedIndexCache, MAX_ASSET_CONTENT_BYTES, type DerivedIndex, type IndexContributor, type ValidationDiagnostic, type WorkspaceIndexConfig } from '../src/platform/derived-index/index'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { ASSET_MAX_BYTES_CEILING } from '../src/platform/config'
import { validateMergeResult } from '../src/platform/derived-index/merge-check'
import { clearSnapshotDigestCache, engineSnapshot, gitTreeSnapshot, hashWorktreeFiles, SnapshotReadError } from '../src/platform/derived-index/snapshot'
import { blocksMerge, validateDerivedIndex } from '../src/platform/derived-index/validate'
import { withGitSession, type GitSession } from '../src/platform/git/isolated-git'
import { PersistenceError } from '../src/persistence/errors'
import { MERGE_DIAGNOSTIC_LIST_LIMIT, workspaceValidationDiagnostics } from '../src/server/projects/workspace-validation'
import type { LifecycleDomainResolver } from '../src/platform/semantic/decision-table-check'
import { SEMANTIC_INDEX_CONTRIBUTORS } from '../src/platform/semantic/index-contributors'
import { createSemanticNode, deleteSemanticNode, readSemanticNode, updateSemanticNode, type SemanticInput } from '../src/platform/semantic/nodes'
import { applySemanticBatch } from '../src/platform/semantic/batch'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { commitAll, git } from './support/git'
import { keyViewOf, lifecycleIds } from './support/lifecycle-elements'
import type { LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { makeStorageProject, NOTES } from './support/storage-project'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（P1-04，docs/plan/phase-1.md）：「引用不存在的目標時 merge 被擋、寫入照樣成功；指向已軟刪除資源只出現警告；刪掉索引後
// 重建的結果相同」；F-01 (5)「Feature 軟刪除時它的 Rule 算已刪除，引用只警告；`parent` 不存在或不是 Feature 時寫入成功、validate 報 error
// 擋 merge；在已軟刪除的 Feature 底下建立或復原 Rule，寫入成功、Rule 算已刪除、merge 只警告」、(6)「merge 結果裡 Rule 檔不見擋 merge」。
// merge 被擋的那一段（合併前限制的接線）在 platform-projects-merge-basics.test.ts、platform-projects-branch-merges-checks.test.ts。
// 其他行為照 RFC：
// - 21 §1 第 3 點、§2、§3（D95）：反向關聯只靠可以重建的衍生索引；關聯和結構性引用都進索引；Rule 的 `parent` 是指向 Feature 的
//   結構性引用（21 §2〔推得：D321、D336〕）。
// - 21 §4、D110：目標存在、種類、沒有重複的確定性檢查；目標不存在擋 merge，已軟刪除只警告（D58）。
// - 20 §7：圖完整性（關係合法、ID 唯一）在 validate 檢查；21 §4〔共識：D321〕：目標分支上的資源檔（每條 Rule 一個檔案）在 merge 結果裡
//   要仍然存在（可以是軟刪除）。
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
const feature = (title = '變更集'): SemanticInput['feature'] => ({ title, summary: '開、寫、merge' })
const scenario = (demonstrates: readonly string[]): SemanticInput['scenario'] => ({ title: '開一個變更集', given: [], when: [{ text: [{ text: '開' }] }], then: [{ text: [{ text: '看到' }] }], demonstrates })

/** 一個 Feature（兩條 Rule）、一個共用政策 Feature（一條 Rule 用 constrains 指向第一條 Rule）、一個 Story、一個 Scenario。 */
async function graph(engine: FileNativePersistence) {
	const f = await createSemanticNode(engine, 'feature', feature())
	const rule = await createSemanticNode(engine, 'rule', { parent: f.id, statement: [{ text: '標題必填' }] })
	const other = await createSemanticNode(engine, 'rule', { parent: f.id, statement: [{ text: '標題不超過 ' }, { number: '200' }, { text: ' 字' }] })
	const policy = await createSemanticNode(engine, 'feature', feature('共用政策'))
	const policyRule = await createSemanticNode(engine, 'rule', { parent: policy.id, statement: [{ text: 'CLI 回傳 JSON' }], constrains: [rule.id] })
	const s = await createSemanticNode(engine, 'story', story([f.id]))
	const sc = await createSemanticNode(engine, 'scenario', scenario([rule.id, f.id]))
	return { featureId: f.id, ruleId: rule.id, otherRuleId: other.id, policyId: policy.id, policyRuleId: policyRule.id, storyId: s.id, scenarioId: sc.id }
}

/** 一條 Rule（只寫給定的欄位，parent 預設是一個新的 Feature）。 */
async function ruleIn(engine: FileNativePersistence, statement: string | SemanticInput['rule']['statement'], extra: Partial<SemanticInput['rule']> = {}) {
	const parent = extra.parent ?? (await createSemanticNode(engine, 'feature', feature())).id
	return createSemanticNode(engine, 'rule', { parent, statement: typeof statement === 'string' ? [{ text: statement }] : statement, ...extra })
}

async function softDelete(engine: FileNativePersistence, kind: 'story' | 'feature' | 'rule' | 'scenario', id: string) {
	expect((await deleteSemanticNode(engine, kind, { id, expectedRevision: (await readSemanticNode(engine, kind, id))!.revision })).ok).toBe(true)
}

function indexOf(engine: FileNativePersistence, config: WorkspaceIndexConfig = PRODUCT_WORKSPACE_INDEX): Promise<DerivedIndex> {
	return engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), config))
}

async function validate(engine: FileNativePersistence, config: WorkspaceIndexConfig = PRODUCT_WORKSPACE_INDEX): Promise<readonly ValidationDiagnostic[]> {
	return withoutLifecycleChecks(await validateDerivedIndex(await indexOf(engine, config)))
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

describe('derived reverse index (21 §1–§3, D95, D72, D321)', () => {
	it('indexes every Rule as its own node with its parent, and relations and structural references with reverse lookups', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		const index = await indexOf(engine)
		expect(index.resolve(ids.ruleId)).toEqual([{ id: ids.ruleId, kind: 'rule', parent: ids.featureId, file: `semantic/rules/${ids.ruleId}.json`, deleted: false }])
		expect(index.resolve(ids.featureId)).toEqual([{ id: ids.featureId, kind: 'feature', file: `semantic/features/${ids.featureId}.json`, deleted: false }])
		expect(index.referencesTo(ids.ruleId).map(item => [item.relation, item.category, item.source.id, item.source.kind, item.path])).toEqual([
			['constrains', 'relation', ids.policyRuleId, 'rule', '/constrains/0'],
			['demonstrates', 'relation', ids.scenarioId, 'scenario', `/demonstrates/${[ids.ruleId, ids.featureId].sort().indexOf(ids.ruleId)}`],
		])
		// Rule 的 parent 是指向 Feature 的結構性引用（21 §2〔推得：D321、D336〕）。
		expect(index.referencesTo(ids.featureId).map(item => [item.relation, item.category, item.source.id])).toEqual([
			['parent', 'structural', ids.ruleId],
			['parent', 'structural', ids.otherRuleId],
			['demonstrates', 'relation', ids.scenarioId],
			['motivates', 'relation', ids.storyId],
		])
		expect(index.referencesFrom(ids.scenarioId).map(item => item.target).sort()).toEqual([ids.ruleId, ids.featureId].sort())
		expect(index.referencesTo(ids.otherRuleId)).toEqual([])
		expect(await validateDerivedIndex(index)).toEqual([])
	})

	it('rebuilds to the same result: from the worktree, from the Git tree of the same content, and after the cache is cleared', async () => {
		const { engine, repo } = await setup()
		const ids = await graph(engine)
		await softDelete(engine, 'story', ids.storyId)
		await softDelete(engine, 'feature', ids.policyId)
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

	it('lets other collections plug in their own references', async () => {
		const { engine, root } = await setup()
		const ids = await graph(engine)
		const noteId = newId()
		await writeRaw(root, `notes/${noteId}.json`, { id: noteId, about: [ids.ruleId, newId()] })
		const notes: IndexContributor = {
			kind: 'note',
			directory: 'notes',
			extract: resource => ({ diagnostics: [], references: (resource.data.about as string[]).map((target, index) => ({ path: `/about/${index}`, relation: 'about', category: 'structural' as const, target })) }),
		}
		const config: WorkspaceIndexConfig = { contributors: [...SEMANTIC_INDEX_CONTRIBUTORS, notes] }
		const index = await indexOf(engine, config)
		expect(index.referencesTo(ids.ruleId).map(item => item.relation)).toContain('about')
		expect(pick(await validateDerivedIndex(index))).toEqual([['error', 'validation.target_missing', `notes/${noteId}.json`, '/about/1']])
		await expect(indexOf(engine, { contributors: [...SEMANTIC_INDEX_CONTRIBUTORS, { ...notes, directory: 'semantic/stories' }] })).rejects.toThrow(TypeError)
	})
})

describe('validate (21 §4, D110, D58, 20 §7)', () => {
	it('lets a write name a target that does not exist and reports it as an error that blocks merge', async () => {
		const { engine } = await setup()
		const missing = newId()
		const created = await createSemanticNode(engine, 'scenario', scenario([missing]))
		const diagnostics = await validate(engine)
		expect(pick(diagnostics)).toEqual([['error', 'validation.target_missing', `semantic/scenarios/${created.id}.json`, '/demonstrates/0']])
		expect(diagnostics[0]).toMatchObject({ node: created.id, target: missing })
		expect(blocksMerge(diagnostics)).toHaveLength(1)
	})

	it('only warns about a missing target while its source is soft-deleted, and blocks again once the source is restored (D257)', async () => {
		const { engine, root } = await setup()
		const missing = newId()
		const created = await createSemanticNode(engine, 'scenario', scenario([missing]))
		await deleteSemanticNode(engine, 'scenario', { id: created.id, expectedRevision: created.revision })
		const deleted = await validate(engine)
		expect(deleted.map(item => [item.level, item.code, item.target])).toEqual([['warning', 'validation.target_missing', missing]])
		expect(blocksMerge(deleted)).toEqual([])
		// 已刪除的來源持有的種類不對的關係也只警告（21 §4〔推得：D257〕）。
		const wrongKind = await ruleIn(engine, 'r')
		const kindStory = newId()
		await writeRaw(root, `semantic/stories/${kindStory}.json`, { ...story([wrongKind.id]), id: kindStory, deleted: true })
		expect((await validate(engine)).filter(item => item.code === 'validation.target_kind').map(item => item.level)).toEqual(['warning'])
		// 已刪除的 Feature 裡的 Rule 一樣算已刪除的來源（它的 constrains 指向不存在的目標，11 §2〔推得：D58、D321〕）。
		const policy = await createSemanticNode(engine, 'feature', feature('政策'))
		await createSemanticNode(engine, 'rule', { parent: policy.id, statement: [{ text: 'x' }], constrains: [missing] })
		expect((await validate(engine)).filter(item => item.level === 'error').map(item => item.code)).toEqual(['validation.target_missing'])
		await softDelete(engine, 'feature', policy.id)
		expect((await validate(engine)).every(item => item.level === 'warning')).toBe(true)
		const stored = (await readSemanticNode(engine, 'scenario', created.id))!
		expect((await engine.collection('scenario').restore({ id: created.id, expectedRevision: stored.revision })).ok).toBe(true)
		expect(pick(blocksMerge(await validate(engine)))).toEqual([['error', 'validation.target_missing', `semantic/scenarios/${created.id}.json`, '/demonstrates/0']])
	})

	it('reports files that do not fit the layout of the semantic folders and assets/ as errors; there is no contracts folder (D336)', async () => {
		const { engine, root, repo } = await setup()
		const asset = await engine.assets.create({ name: 'a.png', mediaType: 'image/png', content: Buffer.from([0x89, 0x50, 0x4E, 0x47]) })
		const stray = [
			'semantic/README.md',
			'semantic/features/notes.txt',
			`semantic/features/${newId().toUpperCase()}.json`,
			`semantic/unknown/${newId()}.json`,
			`semantic/contracts/${newId()}.json`,
			`semantic/rules/nested/${newId()}.json`,
			'assets/readme.txt',
			`assets/${asset.id}/thumbnail.png`,
			'assets/not-an-id/content',
		].sort()
		for (const path of stray) {
			await mkdir(join(root, path, '..'), { recursive: true })
			await writeFile(join(root, path), 'x')
		}
		const expected = stray.map(path => ['error', 'validation.off_layout_file', path, '/'])
		expect(pick(await validate(engine))).toEqual(expected)
		const head = commit(repo, 'stray files')
		expect(pick(await validateDerivedIndex(await indexAt(repo, head)))).toEqual(expected)
	})

	it('only warns about soft-deleted targets: a deleted resource, a deleted Rule, and a Rule of a deleted Feature (F-01 acceptance 5)', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		const other = await createSemanticNode(engine, 'feature', feature('另一個'))
		const otherRule = (await createSemanticNode(engine, 'rule', { parent: other.id, statement: [{ text: '另一條' }] })).id
		await createSemanticNode(engine, 'scenario', scenario([otherRule]))
		await softDelete(engine, 'rule', ids.ruleId)
		await softDelete(engine, 'feature', other.id)
		const index = await indexOf(engine)
		// Feature 軟刪除時它的 Rule 實際上算已刪除，Rule 的檔案不動（11 §2〔推得：D58、D321〕）。
		expect(index.resolve(otherRule)).toEqual([expect.objectContaining({ deleted: true, parent: other.id })])
		expect((await readSemanticNode(engine, 'rule', otherRule))!.deleted).toBe(false)
		const diagnostics = await validate(engine)
		expect(diagnostics.every(item => item.level === 'warning' && item.code === 'validation.target_deleted')).toBe(true)
		// 指向 Rule 的 demonstrates、constrains；已刪除 Feature 的 Rule 的 parent 也只警告。
		expect(diagnostics.map(item => item.target).sort()).toEqual([ids.ruleId, ids.ruleId, otherRule, other.id].sort())
		expect(blocksMerge(diagnostics)).toEqual([])
	})

	it('blocks the merge when a Rule\'s parent does not exist or is not a Feature, and only warns under a deleted Feature, once per Feature (F-01 acceptance 5; 11 §2〔推得：D110、D321〕)', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		const orphan = await createSemanticNode(engine, 'rule', { parent: newId(), statement: [{ text: '沒有 Feature' }] })
		const misplaced = await createSemanticNode(engine, 'rule', { parent: ids.storyId, statement: [{ text: '掛在 Story 底下' }] })
		const deletedParent = await createSemanticNode(engine, 'feature', feature('會被刪掉'))
		const underDeleted = await createSemanticNode(engine, 'rule', { parent: deletedParent.id, statement: [{ text: '已刪除的 Feature 底下' }] })
		const alsoUnder = await createSemanticNode(engine, 'rule', { parent: deletedParent.id, statement: [{ text: '同一個 Feature 底下的第二條' }] })
		await softDelete(engine, 'feature', deletedParent.id)
		const diagnostics = await validate(engine)
		// 已刪除的 Feature 底下的 Rule：每個 Feature 一筆警告，位置是 Feature 的檔案，列出 Rule 的數量和 ID（review 第 8 點）。
		expect(pick(diagnostics)).toEqual([
			['warning', 'validation.target_deleted', `semantic/features/${deletedParent.id}.json`, '/'],
			...[
				['error', 'validation.target_missing', `semantic/rules/${orphan.id}.json`, '/parent'],
				['error', 'validation.target_kind', `semantic/rules/${misplaced.id}.json`, '/parent'],
			].sort((a, b) => String(a[2]).localeCompare(String(b[2]))),
		])
		const grouped = diagnostics.find(item => item.code === 'validation.target_deleted')!
		expect(grouped).toMatchObject({ node: deletedParent.id, target: deletedParent.id })
		expect(grouped.message).toContain('2 Rules count as deleted')
		for (const id of [underDeleted.id, alsoUnder.id]) expect(grouped.message).toContain(id)
		expect(pick(blocksMerge(diagnostics)).map(item => item[1])).toEqual(['validation.target_missing', 'validation.target_kind'].sort((a, b) => diagnostics.findIndex(item => item.code === a) - diagnostics.findIndex(item => item.code === b)))
		// 不是 Feature 的 parent 不讓 Rule 跟著算已刪除：只有 Feature 的刪除會帶上它的 Rule。
		await softDelete(engine, 'story', ids.storyId)
		expect((await indexOf(engine)).resolve(misplaced.id)[0]!.deleted).toBe(false)
	})

	it('reports a relation whose target became the wrong kind as an error (graph integrity), not refused at write time', async () => {
		const { engine, root } = await setup()
		const ids = await graph(engine)
		// 繞過服務：Story 的 motivates 指向一條 Rule。
		await writeRaw(root, `semantic/stories/${ids.storyId}.json`, { ...story([ids.ruleId]), id: ids.storyId })
		expect(pick(await validate(engine))).toEqual([['error', 'validation.target_kind', `semantic/stories/${ids.storyId}.json`, '/motivates/0']])
	})

	it('reports the same ID in two collections, at each file, as errors (20 §7)', async () => {
		const { engine, root } = await setup()
		const ids = await graph(engine)
		await writeRaw(root, `semantic/stories/${ids.ruleId}.json`, { ...story([ids.featureId]), id: ids.ruleId })
		const diagnostics = (await validate(engine)).filter(item => item.code === 'validation.duplicate_id')
		expect(pick(diagnostics)).toEqual([`semantic/rules/${ids.ruleId}.json`, `semantic/stories/${ids.ruleId}.json`].map(file => ['error', 'validation.duplicate_id', file, '/']))
		expect(diagnostics.every(item => item.node === ids.ruleId)).toBe(true)
	})

	it('reports files that bypassed the service: invalid content, unreadable JSON and a wrong id, without hiding the rest', async () => {
		const { engine, root } = await setup()
		const ids = await graph(engine)
		// D331 之前的步驟格式（`steps` 帶關鍵字）：不轉換，是不合法的內容（F-06；F-00 設計提案 §8）。
		await writeRaw(root, `semantic/scenarios/${ids.scenarioId}.json`, { title: '開一個變更集', steps: [{ keyword: 'when', text: '再開' }, { keyword: 'then', text: '先看到' }], demonstrates: [ids.ruleId], id: ids.scenarioId })
		const broken = newId()
		await writeFile(join(root, `semantic/stories/${broken}.json`), '{ not json')
		const renamed = newId()
		await writeRaw(root, `semantic/stories/${renamed}.json`, { ...story([ids.featureId]), id: newId() })
		// Rule 檔裡多了 kind（11 §2：檔案裡沒有 kind），或 rank 不合法。
		await writeRaw(root, `semantic/rules/${ids.otherRuleId}.json`, { ...(await readSemanticNode(engine, 'rule', ids.otherRuleId))!.data, id: ids.otherRuleId, kind: 'clause', rank: '0' })
		// 另一個資源引用讀不懂的檔案：它照樣算存在（和寫入時的種類解析一致），不另外報目標不存在。
		await createSemanticNode(engine, 'scenario', scenario([ids.featureId]))
		expect(pick(await validate(engine))).toEqual([
			['error', 'semantic.invalid_value', `semantic/rules/${ids.otherRuleId}.json`, '/rank'],
			['error', 'semantic.unknown_field', `semantic/rules/${ids.otherRuleId}.json`, '/kind'],
			['error', 'semantic.unknown_field', `semantic/scenarios/${ids.scenarioId}.json`, '/steps'],
			['error', 'semantic.required', `semantic/scenarios/${ids.scenarioId}.json`, '/given'],
			['error', 'semantic.required', `semantic/scenarios/${ids.scenarioId}.json`, '/then'],
			['error', 'semantic.required', `semantic/scenarios/${ids.scenarioId}.json`, '/when'],
			['error', 'validation.unreadable_resource', `semantic/stories/${broken}.json`, '/'],
			['error', 'validation.unreadable_resource', `semantic/stories/${renamed}.json`, '/'],
		].sort((a, b) => String(a[2]).localeCompare(String(b[2])) || String(a[3]).localeCompare(String(b[3]))))
	})
})

describe('decision tables in validate (11 §8, D110, D241)', () => {
	const LIFECYCLE = newId()
	// member 路徑和狀態存元素 ID（D323）。
	const [SETUP, DRAFT, READY] = ['019a0000-0000-7000-8000-0000000005e7', '019a0000-0000-7000-8000-00000000d4af', '019a0000-0000-7000-8000-000000004ead']
	// W-03e 的格式：Lifecycle 欄加上同一條 Rule 的 Predicate 欄（不需要其他資源）。每次呼叫的元素 ID 和名稱都不同（名稱空間、元素 ID 唯一）。
	let tables = 0
	const table = (): Record<string, unknown> => {
		tables += 1
		const [predicate, phase, admin, allowed, yes, no] = [newId(), newId(), newId(), newId(), newId(), newId()]
		return {
			expression: { predicates: { [predicate]: { key: `isAdmin${tables}`, predicate: { op: 'eq', args: [{ literal: { type: 'integer', value: '1' } }, { literal: { type: 'integer', value: '2' } }] } } } },
			decisionTable: {
				id: newId(),
				key: `phaseTable${tables}`,
				inputs: [{ id: phase, source: { lifecycleId: LIFECYCLE, member: [SETUP] } }, { id: admin, source: { predicate } }],
				outputs: [{ id: allowed, key: 'allowed', type: { type: 'enum', values: [{ id: yes, value: 'yes' }, { id: no, value: 'no' }] } }],
				hitPolicy: 'unique',
				rules: [{ id: newId(), key: 'r1', when: { [admin]: true }, then: { [allowed]: yes } }],
			},
		}
	}
	const lifecycles = (deleted: boolean): LifecycleDomainResolver => ref => ref.lifecycleId === LIFECYCLE && ref.member?.length === 1 && ref.member[0] === SETUP ? { status: 'found', deleted, states: [DRAFT, READY] } : { status: 'lifecycle_missing' }

	it('blocks on a missing Lifecycle, warns on a deleted one, and never blocks on advisory findings', async () => {
		const { engine } = await setup()
		const r = await ruleIn(engine, '誰可以改', table() as never)
		const file = `semantic/rules/${r.id}.json`
		const index = await indexOf(engine)
		expect(index.referencesTo(LIFECYCLE).map(item => [item.relation, item.category, item.source.kind, item.path])).toEqual([['decisionTable.lifecycle', 'structural', 'rule', '/decisionTable/inputs/0/source/lifecycleId']])
		// 沒有這份 Lifecycle：目標不存在，只報決策表自己的一筆（兩層解析），不另外報 validation.target_missing。
		expect(pick(await validate(engine))).toEqual([['error', 'decision_table.lifecycle_missing', file, '/decisionTable/inputs/0/source/lifecycleId']])
		const deleted = await validate(engine, { ...PRODUCT_WORKSPACE_INDEX, context: { lifecycles: () => lifecycles(true) } })
		expect(pick(deleted.filter(item => item.level !== 'advisory'))).toEqual([['warning', 'decision_table.lifecycle_deleted', file, '/decisionTable/inputs/0/source/lifecycleId']])
		expect(deleted.filter(item => item.level === 'advisory').map(item => item.code)).toContain('decision_table.gap')
		expect(blocksMerge(deleted)).toEqual([])
	})

	it('drops advisory findings of a deleted Rule, or of a Rule in a deleted Feature, and only warns about its missing Lifecycle (D257)', async () => {
		const { engine } = await setup()
		const r = await ruleIn(engine, '誰可以改', table() as never)
		await softDelete(engine, 'rule', r.id)
		expect((await validate(engine)).map(item => [item.level, item.code])).toEqual([['warning', 'decision_table.lifecycle_missing']])
		expect(await validate(engine, { ...PRODUCT_WORKSPACE_INDEX, context: { lifecycles: () => lifecycles(false) } })).toEqual([])
		const f = await createSemanticNode(engine, 'feature', feature())
		await createSemanticNode(engine, 'rule', { parent: f.id, statement: [{ text: '另一張' }], ...table() } as never)
		await softDelete(engine, 'feature', f.id)
		// 已刪除 Feature 的 Rule：決策表只警告；它的 parent 指向已刪除的 Feature 也是警告（D110）。
		expect((await validate(engine)).map(item => [item.level, item.code]).sort()).toEqual([['warning', 'decision_table.lifecycle_missing'], ['warning', 'decision_table.lifecycle_missing'], ['warning', 'validation.target_deleted']])
		expect((await validate(engine, { ...PRODUCT_WORKSPACE_INDEX, context: { lifecycles: () => lifecycles(false) } })).map(item => item.code)).toEqual(['validation.target_deleted'])
	})
})

describe('decision tables against real Lifecycles (P1-17; 11 §8, D110, D256)', () => {
	const door = () => ({
		subject: { title: '門', summary: '開和關' },
		model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } },
	})
	// W-03e 的格式：Lifecycle 欄存狀態的元素 ID。
	const [DOOR, TABLE, ALLOWED, YES, NO, R1, R2] = [newId(), newId(), newId(), newId(), newId(), newId(), newId()]
	const doorTableOf = (lifecycleId: string, state: string, opened: string): Record<string, unknown> => ({
		id: TABLE,
		key: 'openDoor',
		inputs: [{ id: DOOR, source: { lifecycleId } }],
		outputs: [{ id: ALLOWED, key: 'allowed', type: { type: 'enum', values: [{ id: YES, value: 'yes' }, { id: NO, value: 'no' }] } }],
		hitPolicy: 'unique',
		rules: [{ id: R1, key: 'r1', when: { [DOOR]: state }, then: { [ALLOWED]: YES } }, { id: R2, key: 'r2', when: { [DOOR]: opened }, then: { [ALLOWED]: NO } }],
	})

	it('resolves a Lifecycle in the Workspace: an existing state passes, a missing state blocks (also at merge), a deleted Lifecycle only warns', async () => {
		const { engine, repo } = await setup()
		const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(door()) }] })
		const lifecycleId = created.aliases['tmp:door']!
		const stateIds = lifecycleIds((await engine.collection('lifecycle').read(lifecycleId))!.data as unknown as LifecycleElements)
		// 決策表存狀態的元素 ID；不存在的狀態寫一個不存在的 ID（D110）。
		const doorTable = (id: string, state: string) => doorTableOf(id, state === 'ajar' ? '019a0000-0000-7000-8000-0000000000a1' : stateIds.state(state).state, stateIds.state('opened').state)
		const index = await indexOf(engine)
		expect(index.resolve(lifecycleId)).toEqual([expect.objectContaining({ kind: 'lifecycle', file: `semantic/lifecycles/${lifecycleId}.json` })])
		const r = await ruleIn(engine, '開著的門', { decisionTable: doorTable(lifecycleId, 'closed') } as never)
		expect(await validate(engine)).toEqual([])
		const base = commit(repo, 'a table on the door')
		// 不存在的狀態：目標不存在（D110），worktree 和 merge 都擋。
		const current = (await readSemanticNode(engine, 'rule', r.id))!
		expect((await updateSemanticNode(engine, 'rule', { id: r.id, expectedRevision: current.revision, data: { ...current.data, decisionTable: doorTable(lifecycleId, 'ajar') as never } })).ok).toBe(true)
		const file = `semantic/rules/${r.id}.json`
		expect(pick(blocksMerge(await validate(engine)))).toEqual([['error', 'decision_table.state_missing', file, `/decisionTable/rules/0/when/${DOOR}`]])
		const broken = commit(repo, 'a state the door does not have')
		const merge = await withGitSession({ kind: 'none' }, session => validateMergeResult(session, repo, { result: broken, base, workspacePath: '.specdesk', config: PRODUCT_WORKSPACE_INDEX }))
		expect(pick(blocksMerge(merge))).toEqual([['error', 'decision_table.state_missing', file, `/decisionTable/rules/0/when/${DOOR}`]])
		// 已軟刪除的 Lifecycle：只警告。
		const fixed = (await readSemanticNode(engine, 'rule', r.id))!
		expect((await updateSemanticNode(engine, 'rule', { id: r.id, expectedRevision: fixed.revision, data: { ...fixed.data, decisionTable: doorTable(lifecycleId, 'closed') as never } })).ok).toBe(true)
		const stored = (await engine.collection('lifecycle').read(lifecycleId))!
		expect((await engine.collection('lifecycle').delete({ id: lifecycleId, expectedRevision: stored.revision })).ok).toBe(true)
		expect(pick(await validate(engine))).toEqual([['warning', 'decision_table.lifecycle_deleted', file, '/decisionTable/inputs/0/source/lifecycleId']])
	})
})

describe('merge-time checks on Git trees (22 §3, 21 §4, 20 §8)', () => {
	async function check(repo: string, result: string, base: string) {
		return withGitSession({ kind: 'none' }, session => validateMergeResult(session, repo, { result, base, workspacePath: '.specdesk', config: PRODUCT_WORKSPACE_INDEX }))
	}

	it('blocks when a Rule file on the target branch is gone from the result, but not when it is soft-deleted or moved to another Feature (F-01 acceptance 6)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		const file = `semantic/rules/${ids.otherRuleId}.json`
		const stored = JSON.parse(await readFile(join(root, file), 'utf8')) as JsonObject
		await rm(join(root, file))
		const removed = commit(repo, 'remove a Rule outright')
		expect(pick(await check(repo, removed, base))).toEqual([['error', 'validation.resource_vanished', file, '/']])
		// 軟刪除的照樣存在。
		await writeRaw(root, file, { ...stored, deleted: true })
		expect(await check(repo, commit(repo, 'soft-delete it'), base)).toEqual([])
		// 搬到另一個 Feature（只改 parent）還是同一個 Rule 檔。
		await writeRaw(root, file, { ...stored, parent: ids.policyId })
		expect(await check(repo, commit(repo, 'move it'), base)).toEqual([])
	})

	it('blocks when a resource file on the target branch is gone from the result, but not when it is soft-deleted (21 §4)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const asset = await engine.assets.create({ name: 'a.png', mediaType: 'image/png', content: Buffer.from([0x89, 0x50, 0x4E, 0x47]) })
		const base = commit(repo, 'base')
		await softDelete(engine, 'story', ids.storyId)
		expect(await check(repo, commit(repo, 'soft-delete the Story'), base)).toEqual([])
		await rm(join(root, `semantic/stories/${ids.storyId}.json`))
		await rm(join(root, `assets/${asset.id}`), { recursive: true })
		const removed = commit(repo, 'delete files outside specdesk')
		expect(pick(await check(repo, removed, base))).toEqual([
			['error', 'validation.resource_vanished', `assets/${asset.id}/asset.json`, '/'],
			['error', 'validation.resource_vanished', `semantic/stories/${ids.storyId}.json`, '/'],
		])
	})

	it('counts a resource whose ID is now another kind of resource as vanished, a Rule included (21 §4, D134)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		await rm(join(root, `semantic/stories/${ids.storyId}.json`))
		await writeRaw(root, `semantic/features/${ids.storyId}.json`, { id: ids.storyId, title: '原本是 Story', summary: 's', rank: 'a0' })
		await rm(join(root, `semantic/rules/${ids.otherRuleId}.json`))
		await writeRaw(root, `semantic/stories/${ids.otherRuleId}.json`, { ...story([ids.featureId]), id: ids.otherRuleId })
		const changed = commit(repo, 'IDs that changed kind')
		expect(pick(await check(repo, changed, base)).filter(item => item[1] === 'validation.resource_vanished')).toEqual([
			['error', 'validation.resource_vanished', `semantic/rules/${ids.otherRuleId}.json`, '/'],
			['error', 'validation.resource_vanished', `semantic/stories/${ids.storyId}.json`, '/'],
		])
	})

	it('reports a dangling reference and a soft-deleted target in the result with their levels', async () => {
		const { engine, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		const dangling = await createSemanticNode(engine, 'scenario', scenario([newId()]))
		await softDelete(engine, 'feature', ids.featureId)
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

describe('diagnostics of the resources a write changed (24 §1)', () => {
	it('reports duplicates with any resource or Asset by name, and keeps too_large', async () => {
		const { engine, root } = await setup()
		const ids = await graph(engine)
		const asset = await engine.assets.create({ name: 'a.png', mediaType: 'image/png', content: Buffer.from([0x89, 0x50, 0x4E, 0x47]) })
		// 繞過服務：一條 Rule 用了 Asset 的 ID，另一條用了 Story 的 ID（沒有被引用的 Story）。
		await writeRaw(root, `semantic/rules/${asset.id}.json`, { id: asset.id, parent: ids.featureId, rank: 'a5', statement: [{ text: 'r' }] })
		await writeRaw(root, `semantic/rules/${ids.storyId}.json`, { id: ids.storyId, parent: ids.featureId, rank: 'a6', statement: [{ text: 'r' }] })
		const files = [`semantic/rules/${asset.id}.json`, `semantic/rules/${ids.storyId}.json`]
		const full = await validate(engine)
		clearFocusedCache()
		const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, files))
		const nodes = new Set([asset.id, ids.storyId])
		expect(focused).toEqual(full.filter(item => files.includes(item.file ?? '') || (item.code === 'validation.duplicate_id' && nodes.has(item.node ?? ''))))
		expect(focused.filter(item => item.code === 'validation.duplicate_id').map(item => item.node).sort()).toEqual([asset.id, asset.id, ids.storyId, ids.storyId].sort())
		// too_large 照列出的大小保留。
		const tight: WorkspaceIndexConfig = { ...PRODUCT_WORKSPACE_INDEX, limits: { snapshotBytes: 600 } }
		expect((await engine.withReadLock(() => validateResources(engineSnapshot(engine), tight, files))).map(item => item.code)).toContain('validation.too_large')
	})

	it('reads the parent of a referenced Rule, so a target in a deleted Feature only warns, the same as the whole Workspace (F-01 acceptance 5)', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		await softDelete(engine, 'feature', ids.featureId)
		const written = await createSemanticNode(engine, 'scenario', scenario([ids.otherRuleId]))
		const files = [`semantic/scenarios/${written.id}.json`]
		const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, files))
		expect(pick(focused)).toEqual([['warning', 'validation.target_deleted', files[0], '/demonstrates/0']])
		expect(focused).toEqual((await validate(engine)).filter(item => item.file === files[0]))
	})

	it('also lists the one warning of the deleted Feature a written Rule belongs to, counting only the Rules written (review 8; F-01 acceptance 5)', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		await softDelete(engine, 'feature', ids.featureId)
		const written = await createSemanticNode(engine, 'rule', { parent: ids.featureId, statement: [{ text: '已刪除的 Feature 底下新建的' }] })
		const files = [`semantic/rules/${written.id}.json`]
		const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, files))
		expect(pick(focused)).toEqual([['warning', 'validation.target_deleted', `semantic/features/${ids.featureId}.json`, '/']])
		// 訊息只講這次寫到的 Rule，不寫成 Feature 底下的總數（review F4）。
		expect(focused[0]!.message).toContain(`so the Rule written here counts as deleted too (${written.id})`)
		// 整個 Workspace 的那一筆列出這個 Feature 全部的 Rule。
		const whole = (await validate(engine)).find(item => item.code === 'validation.target_deleted' && item.node === ids.featureId)!
		expect(whole.message).toContain('3 Rules count as deleted')
	})

	// P1-04 review：引用方的快取照內容戳記。同樣大小、修改時間被設回原值的改寫（同一個 inode）也要重新解析，否則拿到舊的引用。
	it('reparses a Rule rewritten in place with the same size and modification time when a written Lifecycle reads its referrers', async () => {
		const { engine, root } = await setup()
		const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf({ subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } }, events: { open: { condition: true } } }) }] })
		const lifecycleId = created.aliases['tmp:door']!
		const open = lifecycleIds((await engine.collection('lifecycle').read(lifecycleId))!.data as unknown as LifecycleElements).event('open')
		const other = newId()
		const f = await createSemanticNode(engine, 'feature', feature())
		const ruleId = newId()
		const path = join(root, `semantic/rules/${ruleId}.json`)
		const fixed = new Date('2026-01-01T00:00:00Z')
		await writeRaw(root, `semantic/rules/${ruleId}.json`, { id: ruleId, parent: f.id, rank: 'a2', statement: [{ text: 'r' }], anchors: [{ lifecycleId, event: open, kind: 'condition' }] })
		await utimes(path, fixed, fixed)
		const files = [`semantic/lifecycles/${lifecycleId}.json`]
		const unanchored = async () => (await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, files))).filter(item => item.code === 'lifecycle.condition_event_unanchored')
		clearFocusedCache()
		expect(await unanchored()).toEqual([])
		// 改寫成指向另一份 Lifecycle（同樣長度的 ID），把修改時間設回原值。
		await writeFile(path, resourceJsonBytes({ id: ruleId, parent: f.id, rank: 'a2', statement: [{ text: 'r' }], anchors: [{ lifecycleId: other, event: open, kind: 'condition' }] }))
		await utimes(path, fixed, fixed)
		expect((await unanchored()).map(item => item.code)).toEqual(['lifecycle.condition_event_unanchored'])
	})

	it('matches the whole-Workspace validation for those resources while reading only them, their targets and the targets\' parents', { timeout: HEAVY_TEST_TIMEOUT_MS }, async () => {
		const { engine, root } = await setup()
		// 幾百個檔案：100 個 Feature（各 3 條 Rule）、100 個 Story、200 個 Scenario。
		const features: { id: string; rules: string[] }[] = []
		for (let index = 0; index < 100; index++) {
			const id = newId()
			const rules = [newId(), newId(), newId()]
			await writeRaw(root, `semantic/features/${id}.json`, { id, title: `F${index}`, summary: 's', rank: 'a0' })
			for (const [position, rule] of rules.entries()) await writeRaw(root, `semantic/rules/${rule}.json`, { id: rule, parent: id, rank: ['a2', 'a3', 'a4'][position]!, statement: [{ text: 'r' }] })
			features.push({ id, rules })
		}
		const stories: string[] = []
		for (let index = 0; index < 100; index++) {
			const id = newId()
			await writeRaw(root, `semantic/stories/${id}.json`, { ...story([features[index]!.id]), id })
			stories.push(id)
		}
		for (let index = 0; index < 200; index++) {
			const id = newId()
			await writeRaw(root, `semantic/scenarios/${id}.json`, { ...scenario([features[index % 100]!.rules[0]!]), id })
		}
		const missing = newId()
		const written = await createSemanticNode(engine, 'scenario', scenario([features[0]!.rules[1]!, features[1]!.id, missing]))
		// 繞過服務、和 Story 同一個 ID 的 Rule 檔：重複。
		const duplicate = stories[7]!
		await writeRaw(root, `semantic/rules/${duplicate}.json`, { id: duplicate, parent: features[2]!.id, rank: 'a8', statement: [{ text: 'r' }] })
		// 繞過服務、指向一個 Story 的 Scenario：目標是不讀內容的集合，照檔名找到它，報種類不對（不是目標不存在）。
		const wrongKind = newId()
		await writeRaw(root, `semantic/scenarios/${wrongKind}.json`, { ...scenario([stories[5]!]), id: wrongKind })
		const files = [`semantic/scenarios/${written.id}.json`, `semantic/scenarios/${wrongKind}.json`, `semantic/rules/${duplicate}.json`]
		const reads: string[] = []
		const counting = (snapshot: ReturnType<typeof engineSnapshot>) => ({ ...snapshot, read: async (paths: readonly string[]) => {
			reads.push(...paths)
			return snapshot.read(paths)
		} })
		const focused = await engine.withReadLock(() => validateResources(counting(engineSnapshot(engine)), PRODUCT_WORKSPACE_INDEX, files))
		const focusedReads = new Set(reads).size
		reads.length = 0
		const full = await engine.withReadLock(async () => validateDerivedIndex(await buildDerivedIndex(counting(engineSnapshot(engine)), PRODUCT_WORKSPACE_INDEX)))
		const nodes = new Set([written.id, wrongKind, duplicate])
		expect(focused).toEqual(full.filter(item => files.includes(item.file ?? '') || (item.code === 'validation.duplicate_id' && nodes.has(item.node ?? ''))))
		expect(pick(focused)).toEqual([
			['error', 'validation.duplicate_id', `semantic/rules/${duplicate}.json`, '/'],
			['error', 'validation.duplicate_id', `semantic/stories/${duplicate}.json`, '/'],
			['error', 'validation.target_missing', `semantic/scenarios/${written.id}.json`, '/demonstrates/2'],
			['error', 'validation.target_kind', `semantic/scenarios/${wrongKind}.json`, '/demonstrates/0'],
		].sort((a, b) => String(a[2]).localeCompare(String(b[2])) || String(a[1]).localeCompare(String(b[1]))))
		// 讀的是寫到的三個檔案、被引用的 Rule、Feature 和 Story、Rule 和寫到的 Rule 的 parent（features[0]、features[2]）；
		// 其他 Feature、Rule、Story 和 Scenario 不讀。
		expect(focusedReads).toBeLessThanOrEqual(10)
		// 整個 Workspace 的驗證另外試讀章的清單（`semantic/chapters.json`，D460；這裡不存在）。
		expect(new Set(reads).size).toBe(704)
	})
})

describe('limits and failures of bypassing content (21 §4: fail closed, never crash)', () => {
	it('reports a deeply nested file as unreadable instead of overflowing the stack, on both sources and on the engine read path', async () => {
		const { engine, root, repo } = await setup()
		const id = newId()
		const deep = `{"id":"${id}","title":${'['.repeat(3000)}${']'.repeat(3000)}}`
		await mkdir(join(root, 'semantic/stories'), { recursive: true })
		await writeFile(join(root, `semantic/stories/${id}.json`), deep)
		const expected = [['error', 'validation.unreadable_resource', `semantic/stories/${id}.json`, '/']]
		expect(pick(await validate(engine))).toEqual(expected)
		expect(pick(await validateDerivedIndex(await indexAt(repo, commit(repo, 'deep'))))).toEqual(expected)
		const refused = await readSemanticNode(engine, 'story', id).catch((error: unknown) => error)
		expect(refused).toBeInstanceOf(PersistenceError)
		expect((refused as PersistenceError).diagnostics.map(item => item.code)).toEqual(['persistence.json_too_deep'])
	})

	it('does not read files over the size cap, and stops at the total budget with a blocking diagnostic', async () => {
		const { engine, root, repo } = await setup()
		await graph(engine)
		const big = newId()
		// 預設的上限：4 MiB 再多一點，大部分是空白（Git 會壓縮，讀進來卻很大）。
		await writeFile(join(root, `semantic/stories/${big}.json`), `{"id":"${big}"${' '.repeat(4 * 1024 * 1024)}}`)
		const head = commit(repo, 'big')
		const expected = [['error', 'validation.unreadable_resource', `semantic/stories/${big}.json`, '/']]
		expect(pick(await validate(engine))).toEqual(expected)
		expect(pick(await validateDerivedIndex(await indexAt(repo, head)))).toEqual(expected)
		// 總量的預算：調小之後其餘的檔案不讀，報一筆 validation.too_large；不讀的檔案照檔名算存在，不連帶報目標不存在。
		const tight: WorkspaceIndexConfig = { ...PRODUCT_WORKSPACE_INDEX, limits: { snapshotBytes: 600 } }
		const limited = await validate(engine, tight)
		expect(limited.map(item => item.code)).toContain('validation.too_large')
		expect(limited.map(item => item.code)).not.toContain('validation.target_missing')
		expect(blocksMerge(limited).length).toBeGreaterThan(0)
	})

	function stubSession(answers: (args: readonly string[]) => Awaited<ReturnType<GitSession['run']>>): GitSession {
		return { directory: '/nowhere', scratchGitDir: '/nowhere', redact: text => text, run: async args => answers(args) }
	}
	const ok = (stdout: string, bytes?: Buffer) => ({ ok: true as const, stdout, stderr: '', ...(bytes ? { stdoutBytes: bytes } : {}) })
	const failed = { ok: false as const, stdout: '', stderr: 'git timed out', exitCode: null, timedOut: true }

	it('fails closed when the Workspace tree OID cannot be resolved, instead of treating it as empty', async () => {
		const oid = 'a'.repeat(40)
		const listing = `100644 blob ${oid}     10\t.specdesk/semantic/stories/${newId()}.json\0`
		await expect(gitTreeSnapshot(stubSession(args => args[0] === 'ls-tree' ? ok(listing) : failed), '/repo', { commit: 'c'.repeat(40), workspacePath: '.specdesk' })).rejects.toBeInstanceOf(SnapshotReadError)
		// 沒有任何檔案時本來就是空的，不需要 tree OID。
		const empty = await gitTreeSnapshot(stubSession(args => args[0] === 'ls-tree' ? ok('') : failed), '/repo', { commit: 'c'.repeat(40), workspacePath: '.specdesk' })
		expect(empty.identity).toBe('empty')
	})

	it('fails closed when git reports an object missing, instead of calling the file unreadable', async () => {
		const oid = 'b'.repeat(40)
		const path = `semantic/stories/${newId()}.json`
		const snapshot = await gitTreeSnapshot(stubSession((args) => {
			if (args[0] === 'ls-tree') return ok(`100644 blob ${oid}     10\t.specdesk/${path}\0`)
			if (args[0] === 'rev-parse') return ok(`${'d'.repeat(40)}\n`)
			return ok('', Buffer.from(`${oid} missing\n`))
		}), '/repo', { commit: 'c'.repeat(40), workspacePath: '.specdesk' })
		await expect(snapshot.read([path])).rejects.toBeInstanceOf(SnapshotReadError)
		await expect(buildDerivedIndex(snapshot, PRODUCT_WORKSPACE_INDEX)).rejects.toBeInstanceOf(SnapshotReadError)
	})

	it('blocks the merge when the result cannot be read, and lists at most a bounded number of diagnostics with the total', async () => {
		const unreadable = await workspaceValidationDiagnostics({ code: 'merge.invalid_result', config: PRODUCT_WORKSPACE_INDEX, read: async () => { throw new SnapshotReadError('timed out') } })
		expect(unreadable.blocking.map(item => item.code)).toEqual(['merge.invalid_result'])
		const many: ValidationDiagnostic[] = Array.from({ length: 150 }, (_, index) => ({ level: index % 2 === 0 ? 'error' : 'warning', code: 'validation.target_missing', path: `/demonstrates/${index}`, message: 'x' }))
		const outcome = await workspaceValidationDiagnostics({ code: 'merge.invalid_result', config: PRODUCT_WORKSPACE_INDEX, read: async () => [...many, ...many.map(item => ({ ...item, path: `${item.path}/again` }))] })
		expect(outcome.blocking).toHaveLength(1 + MERGE_DIAGNOSTIC_LIST_LIMIT + 1)
		expect(outcome.blocking.at(-1)).toMatchObject({ code: 'validation.more_diagnostics', message: expect.stringContaining('150 in all') })
		expect(outcome.warnings.at(-1)).toMatchObject({ code: 'validation.more_diagnostics', level: 'warning' })
	})

	it('ignores empty folders in the worktree (Git does not keep them), catches a gitlink in the Git tree, and treats a semantic folder that is a file alike', async () => {
		const { engine, root, repo } = await setup()
		await graph(engine)
		// 建立 Asset 失敗留下的空資料夾、集合目錄裡的空資料夾：worktree 上不算不符合版面。
		await mkdir(join(root, `assets/${newId()}`), { recursive: true })
		await mkdir(join(root, 'semantic/features/empty'), { recursive: true })
		expect(await validate(engine)).toEqual([])
		// gitlink：Git 裡是 160000 的項目（merge 時讀 Git 物件會擋），worktree 裡只是空資料夾。
		await mkdir(join(root, 'semantic/features/vendored'), { recursive: true })
		git(repo, 'update-index', '--add', '--cacheinfo', `160000,${'e'.repeat(40)},.specdesk/semantic/features/vendored`)
		const head = commit(repo, 'gitlink')
		expect(await validate(engine)).toEqual([])
		expect(pick(await validateDerivedIndex(await indexAt(repo, head)))).toEqual([['error', 'validation.off_layout_file', 'semantic/features/vendored', '/']])
		// `semantic` 整個是一個檔案。
		const other = await setup()
		await writeFile(join(other.root, 'semantic'), 'not a folder')
		const fileHead = commit(other.repo, 'semantic is a file')
		const fileResult = pick(await validate(other.engine))
		expect(fileResult).toEqual([['error', 'validation.off_layout_file', 'semantic', '/']])
		expect(pick(await validateDerivedIndex(await indexAt(other.repo, fileHead)))).toEqual(fileResult)
	})

	it('does not read Asset content whose size differs from its metadata or is over the cap', async () => {
		const { engine, root, repo } = await setup()
		const asset = await engine.assets.create({ name: 'a.bin', mediaType: 'application/octet-stream', content: Buffer.from([1, 2, 3]) })
		const contentFile = `assets/${asset.id}/content`
		// 大小和記下的不同：不必讀內容就是不一致（讀取計數為零）。
		await writeFile(join(root, contentFile), Buffer.alloc(MAX_ASSET_CONTENT_BYTES + 1))
		const digests: string[] = []
		const counting = (snapshot: ReturnType<typeof engineSnapshot>) => ({ ...snapshot, digests: async (paths: readonly string[], maxBytes: number) => {
			digests.push(...paths)
			return snapshot.digests(paths, maxBytes)
		} })
		const expected = [['error', 'asset.content_mismatch', contentFile, '/']]
		expect(pick(await engine.withReadLock(async () => validateDerivedIndex(await buildDerivedIndex(counting(engineSnapshot(engine)), PRODUCT_WORKSPACE_INDEX))))).toEqual(expected)
		expect(digests).toEqual([])
		expect(pick(await validateDerivedIndex(await indexAt(repo, commit(repo, 'oversized content'))))).toEqual(expected)
		// 記下的大小本身超過上限：同樣不讀。
		const metadataFile = `assets/${asset.id}/asset.json`
		const metadata = JSON.parse(await readFile(join(root, metadataFile), 'utf8')) as JsonObject
		await writeRaw(root, metadataFile, { ...metadata, size: MAX_ASSET_CONTENT_BYTES + 1 })
		expect(pick(await validate(engine))).toEqual(expected)
		// 鎖外的雜湊照上限，不讀大檔。
		expect((await hashWorktreeFiles(engine.root, [contentFile], MAX_ASSET_CONTENT_BYTES)).get(contentFile)).toEqual({ size: MAX_ASSET_CONTENT_BYTES + 1, digest: '' })
		expect(MAX_ASSET_CONTENT_BYTES).toBeGreaterThanOrEqual(ASSET_MAX_BYTES_CEILING)
	})

	it('refuses to write a resource nested deeper than it could read back', async () => {
		const { engine } = await setup()
		let deep: unknown = 'leaf'
		for (let level = 0; level < 3000; level++) deep = [deep]
		const refused = await engine.collection('note').create({ title: 'deep', body: deep as JsonObject['x'] }).catch((error: unknown) => error)
		expect(refused).toBeInstanceOf(PersistenceError)
		expect((refused as PersistenceError).diagnostics.map(item => item.code)).toEqual(['persistence.json_too_deep'])
		// 剛好在上限內的照樣寫得進去、讀得回來。
		let edge: unknown = 'leaf'
		for (let level = 0; level < 62; level++) edge = [edge]
		const created = await engine.collection('note').create({ title: 'edge', body: edge as JsonObject['x'] })
		expect((await engine.collection('note').read(created.id))?.data).toMatchObject({ title: 'edge' })
	})

	it('checks Asset contents outside the lock to the same result as inside it', async () => {
		const { engine, root } = await setup()
		await engine.assets.create({ name: 'a.png', mediaType: 'image/png', content: Buffer.from([0x89, 0x50, 0x4E, 0x47, 1]) })
		const bad = await engine.assets.create({ name: 'b.png', mediaType: 'image/png', content: Buffer.from([0x89, 0x50, 0x4E, 0x47, 2]) })
		// 大小相同、位元組不同：要算 digest 才看得出來。
		await writeFile(join(root, `assets/${bad.id}/content`), Buffer.from([0x89, 0x50, 0x4E, 0x47, 9]))
		const deferred = await engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, { deferAssetContent: true }))
		expect(deferred.pendingAssetContent).toHaveLength(2)
		await expect(validateDerivedIndex(deferred)).rejects.toThrow(TypeError)
		const completed = deferred.withAssetContent(await hashWorktreeFiles(engine.root, deferred.pendingAssetContent.map(item => item.file), MAX_ASSET_CONTENT_BYTES))
		expect(await validateDerivedIndex(completed)).toEqual(await validate(engine))
		expect(pick(await validateDerivedIndex(completed))).toEqual([['error', 'asset.content_mismatch', `assets/${bad.id}/content`, '/']])
	})
})

// F-03 (2)、(3a)、(5)（docs/plan/phase-1.md）：「引用目標是 Rule、名詞；種類不對、不存在擋 merge，已刪除只警告（D110，21 §2〔推得：
// D280、D321、D324〕）」「名詞的 `definition` 可以引用其他名詞和 Rule（D340）」「像 UUID 的文字帶提示、不擋寫入（D324）」。來源已軟刪除時
// 照 D257 只警告；儲存的文字片段裡的 `{{ref:` 只是文字（D324）。
describe('fragment references in validate (F-03; 21 §2, §4, D110, D257, D324, D340)', () => {
	const noun = (key: string, definition: SemanticInput['noun']['definition'] = [{ text: `${key} 的定義` }]): SemanticInput['noun'] => ({ key, title: key, definition })

	it('indexes each target once per field at its first fragment, from a Rule statement and a noun definition, and passes when the targets exist (D324, D340)', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		const coupon = await createSemanticNode(engine, 'noun', noun('coupon'))
		const referring = await ruleIn(engine, [{ text: '見 ' }, { ref: ids.ruleId }, { text: ' 和 ' }, { ref: coupon.id }, { text: '，再見 ' }, { ref: ids.ruleId }])
		const amount = await createSemanticNode(engine, 'noun', noun('amount', [{ text: '' }, { ref: coupon.id }, { text: ' 的金額，依 ' }, { ref: ids.ruleId }]))
		const index = await indexOf(engine)
		const refs = (id: string) => index.referencesFrom(id).filter(item => item.relation.endsWith('.ref')).map(item => [item.relation, item.category, item.target, item.path, item.allowed])
		expect(refs(referring.id)).toEqual([
			['statement.ref', 'structural', ids.ruleId, '/statement/1/ref', ['rule', 'noun']],
			['statement.ref', 'structural', coupon.id, '/statement/3/ref', ['rule', 'noun']],
		])
		// 寫入時正規化：開頭的空字串文字片段拿掉，位置是存起來的位置。
		expect(refs(amount.id)).toEqual([
			['definition.ref', 'structural', coupon.id, '/definition/0/ref', ['rule', 'noun']],
			['definition.ref', 'structural', ids.ruleId, '/definition/2/ref', ['rule', 'noun']],
		])
		expect(index.referencesTo(coupon.id).map(item => [item.source.id, item.source.kind, item.relation]).sort()).toEqual([[amount.id, 'noun', 'definition.ref'], [referring.id, 'rule', 'statement.ref']].sort())
		expect(await validateDerivedIndex(index)).toEqual([])
	})

	it('writes references to missing and wrong-kind targets and blocks the merge; deleted Rules and nouns only warn (acceptance 2; D110, 21 §4)', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		const missing = newId()
		const created = await ruleIn(engine, [{ text: '見 ' }, { ref: missing }])
		const file = `semantic/rules/${created.id}.json`
		const diagnostics = await validate(engine)
		expect(pick(diagnostics)).toEqual([['error', 'validation.target_missing', file, '/statement/1/ref']])
		expect(diagnostics[0]).toMatchObject({ node: created.id, target: missing })
		expect(blocksMerge(diagnostics)).toHaveLength(1)
		// 指向 Feature、Scenario、Story（不是 Rule、名詞）：寫入成功，validate 回報種類不對、擋 merge。名詞的 definition 也一樣。
		const wrong = await ruleIn(engine, [{ text: '見' }, { ref: ids.featureId }, { text: ' ' }, { ref: ids.scenarioId }, { text: ' ' }, { ref: ids.storyId }])
		const wrongNoun = await createSemanticNode(engine, 'noun', noun('wrong', [{ text: '見 ' }, { ref: ids.featureId }]))
		const kinds = (await validate(engine)).filter(item => item.file === `semantic/rules/${wrong.id}.json` || item.file === `semantic/nouns/${wrongNoun.id}.json`)
		expect(kinds.map(item => [item.level, item.code, item.path, item.target]).sort()).toEqual([
			['error', 'validation.target_kind', '/statement/1/ref', ids.featureId],
			['error', 'validation.target_kind', '/statement/3/ref', ids.scenarioId],
			['error', 'validation.target_kind', '/statement/5/ref', ids.storyId],
			['error', 'validation.target_kind', '/definition/1/ref', ids.featureId],
		].sort())
		// 目標已軟刪除：Rule 所屬的 Feature 已軟刪除、名詞自己軟刪除，都只警告。
		const third = await createSemanticNode(engine, 'feature', feature('會被刪掉'))
		const deletedRule = (await createSemanticNode(engine, 'rule', { parent: third.id, statement: [{ text: '會被刪掉' }] })).id
		const gone = await createSemanticNode(engine, 'noun', noun('gone'))
		const pointing = await ruleIn(engine, [{ text: '見 ' }, { ref: deletedRule }, { text: ' 和 ' }, { ref: gone.id }])
		await softDelete(engine, 'feature', third.id)
		expect((await deleteSemanticNode(engine, 'noun', { id: gone.id, expectedRevision: gone.revision })).ok).toBe(true)
		expect((await validate(engine)).filter(item => item.file === `semantic/rules/${pointing.id}.json`).map(item => [item.level, item.code, item.target]).sort()).toEqual([['warning', 'validation.target_deleted', deletedRule], ['warning', 'validation.target_deleted', gone.id]].sort())
		// 復原名詞之後警告消失（引用被刪除後復原）。
		const current = (await readSemanticNode(engine, 'noun', gone.id))!
		expect((await engine.collection('noun').restore({ id: gone.id, expectedRevision: current.revision })).ok).toBe(true)
		expect((await validate(engine)).filter(item => item.file === `semantic/rules/${pointing.id}.json`).map(item => [item.level, item.code, item.target])).toEqual([['warning', 'validation.target_deleted', deletedRule]])
	})

	it('only warns about a missing target while the referring Rule or noun is soft-deleted, and blocks again once it is restored (D257)', async () => {
		const { engine } = await setup()
		const missing = newId()
		const created = await ruleIn(engine, [{ text: '見 ' }, { ref: missing }])
		const defining = await createSemanticNode(engine, 'noun', noun('orphan', [{ text: '見 ' }, { ref: missing }]))
		await softDelete(engine, 'rule', created.id)
		expect((await deleteSemanticNode(engine, 'noun', { id: defining.id, expectedRevision: defining.revision })).ok).toBe(true)
		const whileDeleted = await validate(engine)
		expect(whileDeleted.map(item => [item.level, item.code, item.target])).toEqual([['warning', 'validation.target_missing', missing], ['warning', 'validation.target_missing', missing]])
		expect(blocksMerge(whileDeleted)).toEqual([])
		const current = (await readSemanticNode(engine, 'rule', created.id))!
		expect((await engine.collection('rule').restore({ id: created.id, expectedRevision: current.revision })).ok).toBe(true)
		expect(pick(blocksMerge(await validate(engine)))).toEqual([['error', 'validation.target_missing', `semantic/rules/${created.id}.json`, '/statement/1/ref']])
	})

	it('allows a Rule or a noun to refer to itself (nothing in 21 §2 forbids it)', async () => {
		const { engine } = await setup()
		const f = await createSemanticNode(engine, 'feature', feature())
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'rule', alias: 'tmp:self', data: { parent: f.id, statement: '見本條 {{ref:tmp:self}}' } },
			{ op: 'create', kind: 'noun', alias: 'tmp:n', data: { key: 'loop', title: '迴圈', definition: '本身是 {{ref:loop}}' } },
		] })
		const index = await indexOf(engine)
		expect(index.referencesFrom(written.aliases['tmp:self']!).filter(item => item.relation === 'statement.ref').map(item => item.target)).toEqual([written.aliases['tmp:self']])
		expect(index.referencesFrom(written.aliases['tmp:n']!).filter(item => item.relation === 'definition.ref').map(item => item.target)).toEqual([written.aliases['tmp:n']])
		expect(await validate(engine)).toEqual([])
	})

	it('reports a statement that bypassed the service as a string or with a malformed fragment, and treats {{ref: inside a stored text fragment as text (11 §2, 22 §3, D324)', async () => {
		const { engine, root } = await setup()
		const f = await createSemanticNode(engine, 'feature', feature())
		const asString = newId()
		const malformed = newId()
		const literal = newId()
		await writeRaw(root, `semantic/rules/${asString}.json`, { id: asString, parent: f.id, rank: 'a2', statement: `見 {{ref:${f.id}}}` })
		await writeRaw(root, `semantic/rules/${malformed}.json`, { id: malformed, parent: f.id, rank: 'a4', statement: [{ text: '見 ' }, { ref: 'not-an-id' }, { text: 'x', ref: f.id }] })
		await writeRaw(root, `semantic/rules/${literal}.json`, { id: literal, parent: f.id, rank: 'a6', statement: [{ text: `字面的 {{ref:${f.id}}}` }] })
		const diagnostics = await validate(engine)
		expect(pick(diagnostics.filter(item => item.level === 'error'))).toEqual([
			['error', 'semantic.invalid_value', `semantic/rules/${asString}.json`, '/statement'],
			['error', 'semantic.invalid_id', `semantic/rules/${malformed}.json`, '/statement/1/ref'],
			['error', 'semantic.invalid_value', `semantic/rules/${malformed}.json`, '/statement/2'],
		])
		const index = await indexOf(engine)
		for (const id of [asString, malformed, literal]) expect(index.referencesFrom(id).map(item => item.relation)).toEqual(['parent'])
	})

	it('hints at text that looks like an internal ID without blocking anything, and not for a deleted node (acceptance 5; D324)', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		const upper = ids.ruleId.toUpperCase()
		const typo = `${ids.ruleId.slice(0, -1)}x`.replace(/x$/u, '0')
		const hinted = await ruleIn(engine, [{ text: `照 ${ids.ruleId} 和 ${upper}` }, { ref: ids.otherRuleId }, { text: `，還有 ${typo}` }])
		const hintedNoun = await createSemanticNode(engine, 'noun', noun('legacy', [{ text: `舊的 ID 是 550e8400-e29b-41d4-a716-446655440000` }]))
		const diagnostics = await validate(engine)
		expect(blocksMerge(diagnostics)).toEqual([])
		expect(diagnostics.map(item => [item.level, item.kind, item.code, item.node, item.path])).toEqual([
			['advisory', 'information', 'semantic.text_looks_like_id', hintedNoun.id, '/definition/0/text'],
			['advisory', 'information', 'semantic.text_looks_like_id', hinted.id, '/statement/0/text'],
			['advisory', 'information', 'semantic.text_looks_like_id', hinted.id, '/statement/2/text'],
		])
		await softDelete(engine, 'rule', hinted.id)
		expect((await validate(engine)).map(item => item.node)).toEqual([hintedNoun.id])
	})
})

// F-06 驗收 (2)：步驟片段是文字和名詞引用。21 §2「F 之後的結構性引用」：Scenario 步驟的引用 → 名詞，一般規則（不存在、種類不對擋
// merge，已軟刪除只警告，D110、D257）；11 §2「步驟只能引用名詞，不能引用 Rule」〔推得：D324、D331〕。
describe('Scenario step references in validate (F-06; 11 §2, 21 §2, §4, D110, D257, D324, D331)', () => {
	const noun = (key: string): SemanticInput['noun'] => ({ key, title: key, definition: [{ text: `${key} 的定義` }] })
	const steps = (given: SemanticInput['scenario']['when'], then: SemanticInput['scenario']['when'] = [{ text: [{ text: '看到' }] }]) => ({ given, when: [{ text: [{ text: '做' }] }], then })

	it('indexes each noun a Scenario\'s steps name once, at its first fragment, and passes when the nouns exist', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		const coupon = await createSemanticNode(engine, 'noun', noun('coupon'))
		const amount = await createSemanticNode(engine, 'noun', noun('amount'))
		const created = await createSemanticNode(engine, 'scenario', { title: 'S', ...steps([{ text: [{ text: '有' }, { ref: coupon.id }] }, { text: [{ ref: amount.id }, { text: ' 和 ' }, { ref: coupon.id }] }], [{ text: [{ text: '看到' }, { ref: amount.id }] }]), demonstrates: [ids.featureId] })
		const index = await indexOf(engine)
		expect(index.referencesFrom(created.id).filter(item => item.relation === 'step.ref').map(item => [item.category, item.target, item.path, item.allowed])).toEqual([
			['structural', coupon.id, '/given/0/text/1/ref', ['noun']],
			['structural', amount.id, '/given/1/text/0/ref', ['noun']],
		])
		expect(await validate(engine)).toEqual([])
	})

	it('writes a step reference to a Rule, a missing node or a deleted noun; the first two block the merge, the last only warns', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		const missing = newId()
		const gone = await createSemanticNode(engine, 'noun', noun('gone'))
		const toRule = await createSemanticNode(engine, 'scenario', { title: '引用 Rule', ...steps([{ text: [{ text: '照' }, { ref: ids.ruleId }] }]), demonstrates: [ids.featureId] })
		const toMissing = await createSemanticNode(engine, 'scenario', { title: '引用不存在的', ...steps([], [{ text: [{ text: '看到' }, { ref: missing }] }]), demonstrates: [ids.featureId] })
		const toGone = await createSemanticNode(engine, 'scenario', { title: '引用刪掉的名詞', ...steps([{ text: [{ text: '有' }, { ref: gone.id }] }]), demonstrates: [ids.featureId] })
		expect((await deleteSemanticNode(engine, 'noun', { id: gone.id, expectedRevision: gone.revision })).ok).toBe(true)
		const diagnostics = await validate(engine)
		expect(diagnostics.map(item => [item.level, item.code, item.node, item.path, item.target]).sort()).toEqual([
			['error', 'validation.target_kind', toRule.id, '/given/0/text/1/ref', ids.ruleId],
			['error', 'validation.target_missing', toMissing.id, '/then/0/text/1/ref', missing],
			['warning', 'validation.target_deleted', toGone.id, '/given/0/text/1/ref', gone.id],
		].sort())
		expect(pick(blocksMerge(diagnostics)).map(item => item[2]).sort()).toEqual([`semantic/scenarios/${toMissing.id}.json`, `semantic/scenarios/${toRule.id}.json`].sort())
		// 引用方的 Scenario 軟刪除時，不存在的目標只警告（D257）。
		await softDelete(engine, 'scenario', toMissing.id)
		expect((await validate(engine)).find(item => item.node === toMissing.id)).toMatchObject({ level: 'warning', code: 'validation.target_missing' })
	})

	it('reports a stored Scenario without given as an error: the stored format always has the three sections (11 §2〔推得：D331〕)', async () => {
		const { engine, root } = await setup()
		const ids = await graph(engine)
		const bare = newId()
		await writeRaw(root, `semantic/scenarios/${bare}.json`, { id: bare, title: 'S', when: [{ text: [{ text: '做' }] }], then: [{ text: [{ text: '看到' }] }], demonstrates: [ids.featureId] })
		const diagnostics = await validate(engine)
		expect(pick(diagnostics)).toEqual([['error', 'semantic.required', `semantic/scenarios/${bare}.json`, '/given']])
		expect(blocksMerge(diagnostics)).toHaveLength(1)
	})

	it('hints at step text that looks like an internal ID without blocking anything (D324)', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		const hinted = await createSemanticNode(engine, 'scenario', { title: 'S', ...steps([], [{ text: [{ text: `看到 ${ids.ruleId}` }] }]), demonstrates: [ids.featureId] })
		const diagnostics = await validate(engine)
		expect(diagnostics.map(item => [item.level, item.kind, item.code, item.node, item.path])).toEqual([['advisory', 'information', 'semantic.text_looks_like_id', hinted.id, '/then/0/text/0/text']])
		await softDelete(engine, 'scenario', hinted.id)
		expect(await validate(engine)).toEqual([])
	})
})
