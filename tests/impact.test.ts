import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { buildDerivedIndex, clearDerivedIndexCache, type DerivedIndex, type IndexContributor, type WorkspaceIndexConfig } from '../src/platform/derived-index/index'
import { clearSnapshotDigestCache, engineSnapshot, gitTreeSnapshot } from '../src/platform/derived-index/snapshot'
import { withGitSession } from '../src/platform/git/isolated-git'
import { computeImpact } from '../src/platform/impact/impact'
import { nodeDigests, ownChangesSince, pinDigestOf, pinDigests, semanticDiff, type ImpactPolicy, type NodeChange } from '../src/platform/impact/semantic-diff'
import { applySemanticBatch } from '../src/platform/semantic/batch'
import { createSemanticNode, rulesOf, type SemanticInput } from '../src/platform/semantic/nodes'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { changedByChangeSet } from '../src/server/projects/impact'
import { commitAll, git } from './support/git'
import { keyViewOf } from './support/lifecycle-elements'
import { makeStorageProject, NOTES } from './support/storage-project'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（P1-13，docs/plan/phase-1.md）：「改 Rule 時，`demonstrates` 它的 Scenario 受影響；只改 `notes` 時沒有受影響的資源；
// 主題不出現在受影響清單裡；改 Feature 裡的一條 Rule 時，只有引用那條 Rule 的一方受影響」；F-01 (4)「只改 `rank`、搬到另一個 Feature，
// Impact 不列引用方（D254、D321，21 §5 的推得）」、(8)「Rule 可以帶 `derivedFrom`，只改它不算修改（D95、D271）」、(9)「Rule 的 digest 不含
// `notes`、`derivedFrom`、`rank`、`parent`（D281，18 §2.1 的推得）」。D152 不重開和「變更集仍要核准」在 platform-projects-impact-threads.test.ts。
// 其他行為照 RFC：
// - 21 §5（D147）：引用被改資源的一方受影響（關聯和結構性引用都算）；`governedBy` 兩個方向都算；`derivedFrom` 不算；主題、草圖不算；
//   只改 `notes` 不算；其他任何修改都算（包括用語欄位，〔推得：D147、D243〕）。
// - D321：每條 Rule 是自己的資源，節點粒度就是資源粒度；Feature 裡新增、刪掉或搬走 Rule，不算 Feature 本身修改（21 §5）。Feature 自己的
//   欄位改了，它的 Rule 不算受影響（和 Rule 內嵌時以節點比對的結果一樣，D247；Rule 的 `parent` 不讓 Rule 受影響，RFC 沒有明寫，見 F-01 回報）。
// - D154：Asset 替換後引用它的資源受影響。D58：軟刪除、復原是修改；Feature 軟刪除時它的 Rule 也算刪除（11 §2〔推得：D58、D321〕）。
// 比對的是兩個 commit 的 Git tree（變更集的 base 和 head，`ChangeSetService.compareIndexes`）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearSnapshotDigestCache()
})

const newId = createUuidV7Generator()

const feature = (title = '變更集'): SemanticInput['feature'] => ({ title, summary: '開、寫、merge' })
const scenario = (demonstrates: readonly string[], title = '開一個變更集'): SemanticInput['scenario'] => ({ title, when: [{ text: [{ text: '開' }] }], then: [{ text: [{ text: '看到' }] }], demonstrates })

async function setup() {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: [...PRODUCT_RESOURCE_COLLECTIONS, NOTES] })
	return { engine, root: join(project.repo, '.specdesk'), repo: project.repo }
}

/**
 * Feature F（Rule r0、r1）、共用政策 Feature P（Rule k constrains r0、Rule kf constrains F）、Story S（motivates F）、Scenario s0
 * （demonstrates r0）、s1（demonstrates r1）、sf（demonstrates F）。
 */
async function graph(engine: FileNativePersistence) {
	const f = await createSemanticNode(engine, 'feature', feature())
	const r0 = (await createSemanticNode(engine, 'rule', { parent: f.id, statement: [{ text: '標題必填' }] })).id
	const r1 = (await createSemanticNode(engine, 'rule', { parent: f.id, statement: [{ text: '標題不超過 200 字' }] })).id
	const p = await createSemanticNode(engine, 'feature', feature('共用政策'))
	const k = (await createSemanticNode(engine, 'rule', { parent: p.id, statement: [{ text: 'CLI 回傳 JSON' }], constrains: [r0] })).id
	const kf = (await createSemanticNode(engine, 'rule', { parent: p.id, statement: [{ text: '所有命令都有 --help' }], constrains: [f.id] })).id
	const s = await createSemanticNode(engine, 'story', { title: '撰寫規格', actor: 'PM', goal: '寫下需求', value: '共同的依據', motivates: [f.id] })
	const s0 = await createSemanticNode(engine, 'scenario', scenario([r0], 's0'))
	const s1 = await createSemanticNode(engine, 'scenario', scenario([r1], 's1'))
	const sf = await createSemanticNode(engine, 'scenario', scenario([f.id], 'sf'))
	return { featureId: f.id, r0, r1, policyId: p.id, k, kf, storyId: s.id, s0: s0.id, s1: s1.id, sf: sf.id }
}

function commit(repo: string, message: string): string {
	commitAll(repo, message)
	return git(repo, 'rev-parse', 'HEAD').trim()
}

function indexAt(repo: string, at: string, config: WorkspaceIndexConfig = PRODUCT_WORKSPACE_INDEX): Promise<DerivedIndex> {
	return withGitSession({ kind: 'none' }, async session => buildDerivedIndex(await gitTreeSnapshot(session, repo, { commit: at, workspacePath: '.specdesk' }), config))
}

/** 兩個 commit 之間的 diff 和 Impact（和 `src/server/projects/impact.ts` 同樣的組合）。 */
async function compare(repo: string, from: string, to: string, config: WorkspaceIndexConfig = PRODUCT_WORKSPACE_INDEX, policy: ImpactPolicy = PRODUCT_IMPACT_POLICY) {
	const base = await indexAt(repo, from, config)
	const head = await indexAt(repo, to, config)
	const diff = semanticDiff(base, head, policy)
	const changed = new Set(diff.nodes.filter(node => node.affectsReferrers).map(node => node.id))
	const affected = computeImpact(head, changed, policy, new Set(diff.nodes.map(node => node.id)), base)
	return { diff: diff.nodes, affected, affectedIds: affected.map(item => item.id).sort(), head }
}

/** 一個 Feature 的 Rule ID，依 rank 再依 ID。 */
async function rulesOfFeature(engine: FileNativePersistence, featureId: string): Promise<readonly string[]> {
	return (await rulesOf(engine, featureId)).map(rule => rule.id)
}

/** 繞過服務改一個檔案（測試精確控制內容；diff 只讀 Git tree）。 */
async function edit(root: string, path: string, change: (data: JsonObject) => JsonObject): Promise<void> {
	const data = JSON.parse(await readFile(join(root, path), 'utf8')) as JsonObject
	await writeFile(join(root, path), resourceJsonBytes(change(data)))
}

/** 改一條 Rule 的檔案。 */
const editRule = (root: string, id: string, change: (data: JsonObject) => JsonObject) => edit(root, `semantic/rules/${id}.json`, change)

async function writeRaw(root: string, path: string, value: unknown): Promise<void> {
	await mkdir(join(root, path, '..'), { recursive: true })
	await writeFile(join(root, path), resourceJsonBytes(value))
}

const summary = (nodes: readonly NodeChange[]) => nodes.map(node => [node.id, node.status, node.affectsReferrers])
const sorted = (ids: readonly string[]) => [...ids].sort()

describe('semantic diff and impact at node level (21 §5, D147, D321)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	it('affects the Scenario that demonstrates a changed Rule and the Rule that constrains it, and nobody that references only the Feature or the other Rule (acceptance)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		await editRule(root, ids.r0, data => ({ ...data, statement: [{ text: '標題必填，不能只有空白' }] }))
		const head = commit(repo, 'change r0')
		const { diff, affected, affectedIds } = await compare(repo, base, head)
		// 只有 r0 改了（它自己的檔案）：Feature 和 r1 不算。
		expect(summary(diff)).toEqual([[ids.r0, 'modified', true]])
		expect(diff[0]).toEqual(expect.objectContaining({ kind: 'rule', parent: ids.featureId, file: `semantic/rules/${ids.r0}.json`, notesChanged: false, reordered: false }))
		expect(affectedIds).toEqual(sorted([ids.s0, ids.k]))
		expect(affected.find(item => item.id === ids.s0)).toMatchObject({ kind: 'scenario', category: 'semantic', deleted: false, changed: false, via: [{ changed: ids.r0, relation: 'demonstrates', category: 'relation', path: '/demonstrates/0', direction: 'referrer' }] })
		// constrains 在 Rule 上（D336）：受影響的是那條 Rule。
		expect(affected.find(item => item.id === ids.k)).toMatchObject({ kind: 'rule', file: `semantic/rules/${ids.k}.json`, category: 'semantic', via: [{ relation: 'constrains', path: '/constrains/0' }] })
	})

	it('affects whoever references the Feature itself when its own fields change, and not its Rules or the referrers of its Rules', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		// 用語欄位也算（21 §5〔推得：D147、D243〕）。
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, title: '變更集（改名）' }))
		const head = commit(repo, 'rename the feature')
		const { diff, affectedIds } = await compare(repo, base, head)
		expect(summary(diff)).toEqual([[ids.featureId, 'modified', true]])
		expect(affectedIds).toEqual(sorted([ids.kf, ids.storyId, ids.sf]))
	})

	it('does not count adding, deleting or moving Rules as a change to the Feature (21 §5, D321)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:r2', data: { parent: ids.featureId, statement: '新的' } }] })
		await editRule(root, ids.r1, data => ({ ...data, deleted: true }))
		const { diff } = await compare(repo, base, commit(repo, 'add and delete Rules'))
		expect(sorted(diff.map(node => `${node.id}:${node.status}`))).toEqual(sorted([`${written.aliases['tmp:r2']}:added`, `${ids.r1}:deleted`]))
	})

	it('affects nobody when only notes change, on a Feature or a Rule, and still lists the change (D147, D69)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, notes: '只是備註' }))
		for (const id of [ids.r0, ids.r1, ids.k]) await editRule(root, id, data => ({ ...data, notes: `備註 ${String(data.statement)}` }))
		await edit(root, `semantic/scenarios/${ids.s0}.json`, data => ({ ...data, notes: '備註' }))
		const head = commit(repo, 'notes only')
		const { diff, affected } = await compare(repo, base, head)
		expect(sorted(diff.map(node => node.id))).toEqual(sorted([ids.featureId, ids.r0, ids.r1, ids.k, ids.s0]))
		for (const node of diff) expect(node, node.id).toMatchObject({ status: 'unchanged', affectsReferrers: false, notesChanged: true })
		expect(affected).toEqual([])
		// notes 加上其他修改：照樣受影響，也標出 notes 改了。
		await editRule(root, ids.r1, data => ({ ...data, statement: [{ text: '改了' }], notes: '又改了備註' }))
		const again = await compare(repo, base, commit(repo, 'notes and statement'))
		expect(again.diff.find(node => node.id === ids.r1)).toMatchObject({ status: 'modified', notesChanged: true })
		expect(again.affectedIds).toEqual([ids.s1])
	})

	it('affects nobody when only the rank of a Rule changes, and marks it reordered (F-01 acceptance 4; D254, D321)', async () => {
		const { engine, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		await applySemanticBatch(engine, { operations: [{ op: 'move', id: ids.r1, place: { first: true } }], expectedRevisions: { [ids.r1]: (await engine.collection('rule').read(ids.r1))!.revision } })
		const { diff, affected } = await compare(repo, base, commit(repo, 'reorder'))
		// 只寫了 r1 的檔案；Feature 不算修改。這個變更集照樣「改到」r1（D149 照核准規則，21 §5〔推得〕）。
		expect(diff).toEqual([expect.objectContaining({ id: ids.r1, status: 'unchanged', affectsReferrers: false, reordered: true, notesChanged: false })])
		expect(diff[0]).not.toHaveProperty('movedFrom')
		expect(affected).toEqual([])
	})

	// review 第 2 點：`reordered` 是相對順序改了；工具重新配發同值的一段時，鍵改了但相對順序沒變的 Rule 不列在 diff 裡。
	// D346（21 §5）：只改順序不算 D149 的「這個變更集也改到它」；notes、搬移照算。
	it('lists only Rules whose relative order changed, not tied Rules whose keys the tool reassigned, and does not count an order-only change for D149 (D254, D321, D346)', async () => {
		const { engine, repo, root } = await setup()
		const ids = await graph(engine)
		// r1 和 r0 同值（並行插入之後的狀態）。
		const r0Rank = (await engine.collection('rule').read(ids.r0))!.data.rank as string
		await editRule(root, ids.r1, data => ({ ...data, rank: r0Rank }))
		const base = commit(repo, 'tied')
		const [first, second] = [ids.r0, ids.r1].sort()
		const inserted = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:m', place: { after: first! }, data: { parent: ids.featureId, statement: '中間' } }] })
		const middle = inserted.aliases['tmp:m']!
		expect(inserted.resources.map(item => item.id).sort()).toEqual([middle, second!].sort())
		const reorderBase = commit(repo, 'insert between tied Rules')
		const { diff, affected } = await compare(repo, base, reorderBase)
		// second 的鍵改了，但它還是在 first 後面：不列。只列新增的那一條。
		expect(diff.map(node => [node.id, node.status])).toEqual([[middle, 'added']])
		expect(affected).toEqual([])
		// 真的重排（r1 改到最前面）：只有鍵改了、而且先後變了的 r1 算重排；r0 的鍵沒變，不算。
		await applySemanticBatch(engine, { operations: [{ op: 'move', id: second!, place: { first: true } }], expectedRevisions: { [second!]: (await engine.collection('rule').read(second!))!.revision } })
		const reordered = await compare(repo, reorderBase, commit(repo, 'reorder'))
		expect(reordered.diff.map(node => [node.id, node.reordered])).toEqual([[second, true]])
		expect(changedByChangeSet(reordered.diff)).toEqual(new Set())
		// 只改 notes、搬到另一個 Feature 照算「改到它」。
		await editRule(root, ids.r0, data => ({ ...data, notes: '備註' }))
		await applySemanticBatch(engine, { operations: [{ op: 'move', id: ids.k, parent: ids.featureId }], expectedRevisions: { [ids.k]: (await engine.collection('rule').read(ids.k))!.revision } })
		const later = await compare(repo, reorderBase, commit(repo, 'notes and move'))
		expect(changedByChangeSet(later.diff)).toEqual(new Set([ids.r0, ids.k]))
	})

	// review F1：`reordered` 是最少的被搬集合（LIS），不是逐對比較。情境 A：搬進同值的一段時被工具改寫的鄰居不算重排；情境 B：使用者搬的
	// 那一條一定算重排，不會變成只顯示被越過的鄰居。
	it('marks only the Rule the caller moved as reordered, not the tied neighbour the tool rewrote or the neighbour it passed (review F1; D254, D321)', async () => {
		const { engine, repo, root } = await setup()
		const f = await createSemanticNode(engine, 'feature', feature('排序'))
		const create = async (statement: string) => (await createSemanticNode(engine, 'rule', { parent: f.id, statement: [{ text: statement }] })).id
		const rankOf = async (id: string) => (await engine.collection('rule').read(id))!.data.rank as string
		const revisionOf = async (id: string) => (await engine.collection('rule').read(id))!.revision
		const order = async () => (await rulesOfFeature(engine, f.id))
		// 情境 A：a、b 同值，c 在後面；把 c 搬到 a、b 中間。
		const [a, b] = [await create('A'), await create('B')].sort()
		const c = await create('C')
		await editRule(root, b!, data => ({ ...data, rank: 'a2' }))
		await editRule(root, a!, data => ({ ...data, rank: 'a2' }))
		await editRule(root, c, data => ({ ...data, rank: 'a4' }))
		const base = commit(repo, 'tied a and b')
		const moved = await applySemanticBatch(engine, { operations: [{ op: 'move', id: c, place: { after: a! } }], expectedRevisions: { [c]: await revisionOf(c) } })
		expect(await order()).toEqual([a, c, b])
		// 改寫 c 沒有越過的那一邊（a），被越過的 b 鍵不變。
		expect(moved.resources.map(item => item.id).sort()).toEqual([a!, c].sort())
		expect(await rankOf(b!)).toBe('a2')
		const first = await compare(repo, base, commit(repo, 'move c between a and b'))
		expect(first.diff.filter(node => node.reordered).map(node => node.id)).toEqual([c])
		expect(first.diff.find(node => node.id === a)).toBeUndefined()
		// 情境 B：p、q 同值，m 在前面；把 m 搬到 p、q 中間。m 一定算重排，被越過的 p 不算。
		const g = await createSemanticNode(engine, 'feature', feature('排序二'))
		const createIn = async (statement: string) => (await createSemanticNode(engine, 'rule', { parent: g.id, statement: [{ text: statement }] })).id
		const m = await createIn('M')
		const [p, q] = [await createIn('P'), await createIn('Q')].sort()
		await editRule(root, m, data => ({ ...data, rank: 'a1' }))
		await editRule(root, p!, data => ({ ...data, rank: 'a2' }))
		await editRule(root, q!, data => ({ ...data, rank: 'a2' }))
		const baseB = commit(repo, 'tied p and q')
		const movedB = await applySemanticBatch(engine, { operations: [{ op: 'move', id: m, place: { after: p! } }], expectedRevisions: { [m]: await revisionOf(m) } })
		expect(await rulesOfFeature(engine, g.id)).toEqual([p, m, q])
		expect(movedB.resources.map(item => item.id).sort()).toEqual([m, q!].sort())
		expect(await rankOf(m)).not.toBe('a1')
		const second = await compare(repo, baseB, commit(repo, 'move m between p and q'))
		expect(second.diff.filter(node => node.reordered).map(node => node.id)).toEqual([m])
	})

	it('keeps a Rule moved to another Feature as the same unchanged node: its referrers are not affected (F-01 acceptance 4; 21 §5〔推得：D147、D247、D321〕)', async () => {
		const { engine, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		await applySemanticBatch(engine, { operations: [{ op: 'move', id: ids.r1, parent: ids.policyId }], expectedRevisions: { [ids.r1]: (await engine.collection('rule').read(ids.r1))!.revision } })
		const { diff, affected } = await compare(repo, base, commit(repo, 'move r1'))
		expect(diff).toEqual([expect.objectContaining({ id: ids.r1, status: 'unchanged', affectsReferrers: false, parent: ids.policyId, movedFrom: ids.featureId, reordered: false, file: `semantic/rules/${ids.r1}.json` })])
		expect(affected).toEqual([])
	})

	it('treats relation target lists as sets: reordering the targets of demonstrates, motivates or constrains is no change, adding one is (21 §5〔推得：D147、D247、D254〕)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const other = await createSemanticNode(engine, 'feature', feature('另一個'))
		await edit(root, `semantic/scenarios/${ids.s0}.json`, data => ({ ...data, demonstrates: [ids.r0, ids.r1, ids.featureId] }))
		await edit(root, `semantic/stories/${ids.storyId}.json`, data => ({ ...data, motivates: [ids.featureId, other.id] }))
		await editRule(root, ids.k, data => ({ ...data, constrains: [ids.r0, ids.r1] }))
		const base = commit(repo, 'base')
		const reverse = (list: unknown) => [...(list as string[])].reverse()
		await edit(root, `semantic/scenarios/${ids.s0}.json`, data => ({ ...data, demonstrates: reverse(data.demonstrates) }))
		await edit(root, `semantic/stories/${ids.storyId}.json`, data => ({ ...data, motivates: reverse(data.motivates) }))
		await editRule(root, ids.k, data => ({ ...data, constrains: reverse(data.constrains) }))
		const reordered = commit(repo, 'reorder targets')
		expect((await compare(repo, base, reordered)).diff).toEqual([])
		// 加一個目標是修改。
		await edit(root, `semantic/scenarios/${ids.s0}.json`, data => ({ ...data, demonstrates: [...(data.demonstrates as string[]), ids.k] }))
		const added = await compare(repo, reordered, commit(repo, 'add a target'))
		expect(summary(added.diff)).toEqual([[ids.s0, 'modified', true]])
	})

	it('treats a soft delete and a restore as changes, including the Rules of a deleted Feature (D58, 11 §2〔推得：D58、D321〕)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		await editRule(root, ids.r1, data => ({ ...data, deleted: true }))
		const deleted = commit(repo, 'delete r1')
		const first = await compare(repo, base, deleted)
		expect(summary(first.diff)).toEqual([[ids.r1, 'deleted', true]])
		expect(first.diff[0]).toMatchObject({ deleted: true })
		expect(first.affectedIds).toEqual([ids.s1])
		await editRule(root, ids.r1, ({ deleted: _deleted, ...data }) => (void _deleted, data))
		const restored = commit(repo, 'restore r1')
		const second = await compare(repo, deleted, restored)
		expect(summary(second.diff)).toEqual([[ids.r1, 'restored', true]])
		expect(second.affectedIds).toEqual([ids.s1])
		expect((await compare(repo, base, restored)).diff).toEqual([])
		// 軟刪除整個 Feature：它的 Rule 實際上也刪除了（Rule 的檔案不動），引用它們的一方都受影響。
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, deleted: true }))
		const whole = await compare(repo, restored, commit(repo, 'delete the feature'))
		expect(sorted(whole.diff.map(node => `${node.id}:${node.status}`))).toEqual(sorted([`${ids.featureId}:deleted`, `${ids.r0}:deleted`, `${ids.r1}:deleted`]))
		expect(whole.affectedIds).toEqual(sorted([ids.kf, ids.storyId, ids.sf, ids.s0, ids.s1, ids.k]))
	})

	it('does not count a change of only derivedFrom on a Rule as a modification (F-01 acceptance 8; D95, D271)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const topic = await engine.collection('topic').create({ title: '想法', status: 'active' })
		const base = commit(repo, 'base')
		await applySemanticBatch(engine, { operations: [{ op: 'relate', id: ids.r0, relation: 'derivedFrom', add: [topic.id] }], expectedRevisions: { [ids.r0]: (await engine.collection('rule').read(ids.r0))!.revision } })
		const gained = commit(repo, 'gain derivedFrom')
		const first = await compare(repo, base, gained)
		expect(first.diff).toEqual([expect.objectContaining({ id: ids.r0, status: 'unchanged', affectsReferrers: false, sourceChanged: true })])
		expect(first.affected).toEqual([])
		// derivedFrom 加上其他修改：照樣受影響。
		await editRule(root, ids.r0, data => ({ ...data, statement: [{ text: '改了' }] }))
		expect((await compare(repo, gained, commit(repo, 'and a statement'))).affectedIds).toEqual(sorted([ids.s0, ids.k]))
	})

	it('lists added nodes and their referrers, marks referrers this change set also changed, and lists a node whose file is gone as removed', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'rule', alias: 'tmp:r2', data: { parent: ids.featureId, statement: '新的規則' } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s2', data: scenario(['tmp:r2'], 's2') },
		] })
		const head = commit(repo, 'add r2 and s2')
		const { diff, affected } = await compare(repo, base, head)
		const [r2, s2] = [written.aliases['tmp:r2']!, written.aliases['tmp:s2']!]
		expect(sorted(diff.map(node => `${node.id}:${node.status}`))).toEqual(sorted([`${r2}:added`, `${s2}:added`]))
		expect(affected).toEqual([expect.objectContaining({ id: s2, changed: true, via: [expect.objectContaining({ changed: r2 })] })])
		// 繞過服務整個刪掉 Story 和一條 Rule 的檔案（merge 會擋，21 §4）：diff 標成 removed。
		await rm(join(root, `semantic/stories/${ids.storyId}.json`))
		await rm(join(root, `semantic/rules/${ids.r1}.json`))
		const removed = await compare(repo, head, commit(repo, 'remove files'))
		expect(sorted(summary(removed.diff).map(item => item.join(':')))).toEqual(sorted([[ids.storyId, 'removed', true].join(':'), [ids.r1, 'removed', true].join(':')]))
	})

	it('gives the same digest to the same node content wherever it is read from, and a different one for a changed Rule only', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		const fromGit = nodeDigests(await indexAt(repo, base), PRODUCT_IMPACT_POLICY)
		const fromWorktree = nodeDigests(await engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX)), PRODUCT_IMPACT_POLICY)
		expect(fromWorktree).toEqual(fromGit)
		expect(fromGit.get(ids.r0)!.digest).toMatch(/^sha256:[0-9a-f]{64}$/u)
		await editRule(root, ids.r0, data => ({ ...data, statement: [{ text: '改了' }] }))
		const after = nodeDigests(await indexAt(repo, commit(repo, 'change r0')), PRODUCT_IMPACT_POLICY)
		expect(after.get(ids.r0)!.digest).not.toBe(fromGit.get(ids.r0)!.digest)
		expect(after.get(ids.r1)!.digest).toBe(fromGit.get(ids.r1)!.digest)
		expect(after.get(ids.featureId)!.digest).toBe(fromGit.get(ids.featureId)!.digest)
	})
})

describe('impact through other references (21 §5, D147, D154, D243)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	it('affects the Rule whose decision table names a changed Lifecycle (structural reference, 21 §5〔推得：D147、D243〕)', async () => {
		const { engine, repo } = await setup()
		const door = (title: string) => ({ subject: { title, summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } })
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(door('門')) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 's' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '開著才能通過', decisionTable: {
				key: 'doorPass',
				inputs: [{ lifecycleId: 'tmp:door' }],
				outputs: [{ key: 'pass', type: { type: 'enum', values: ['yes', 'no'] } }],
				hitPolicy: 'first',
				rules: [{ key: 'open', when: { door: 'opened' }, then: { pass: 'yes' } }, { key: 'rest', then: { pass: 'no' } }],
			} } },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '不相關' } },
		] })
		const base = commit(repo, 'base')
		const doorId = written.aliases['tmp:door']!
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: keyViewOf(door('大門')) }], expectedRevisions: { [doorId]: (await engine.collection('lifecycle').read(doorId))!.revision } })
		const { diff, affected } = await compare(repo, base, commit(repo, 'rename the door'))
		expect(summary(diff)).toEqual([[doorId, 'modified', true]])
		expect(affected).toEqual([expect.objectContaining({ id: written.aliases['tmp:r']!, kind: 'rule', via: [expect.objectContaining({ relation: 'decisionTable.lifecycle', category: 'structural', path: '/decisionTable/inputs/0/source/lifecycleId' })] })])
	})

	it('does not count a change of only derivedFrom on a Feature or Lifecycle as a modification; other edits still affect referrers (D271)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const topic = await engine.collection('topic').create({ title: '想法', status: 'active' })
		const door = (title: string, extra: Record<string, unknown> = {}) => ({ subject: { title, summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } }, ...extra })
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(door('門')) },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario([ids.featureId], '開門'), eventPath: { lifecycleId: 'tmp:door', events: ['open'] } } },
		] })
		const [doorId, scenarioId] = [written.aliases['tmp:door']!, written.aliases['tmp:s']!]
		const revision = async () => (await engine.collection('lifecycle').read(doorId))!.revision
		const base = commit(repo, 'base')
		// 加上 derivedFrom：Feature 和 Lifecycle 都只標 sourceChanged，不算修改，沒有受影響的一方。
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, derivedFrom: [topic.id] }))
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: keyViewOf(door('門', { derivedFrom: [topic.id] })) }], expectedRevisions: { [doorId]: await revision() } })
		const gained = commit(repo, 'gain derivedFrom')
		const first = await compare(repo, base, gained)
		expect(first.diff.map(node => [node.id, node.status, node.affectsReferrers, node.sourceChanged]).sort()).toEqual(sorted([ids.featureId, doorId]).map(id => [id, 'unchanged', false, true]))
		expect(first.affected).toEqual([])
		// 拿掉 derivedFrom 也一樣。
		await edit(root, `semantic/features/${ids.featureId}.json`, ({ derivedFrom: _dropped, ...data }) => (void _dropped, data))
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: keyViewOf(door('門')) }], expectedRevisions: { [doorId]: await revision() } })
		const lost = await compare(repo, gained, commit(repo, 'lose derivedFrom'))
		expect(lost.affected).toEqual([])
		expect(lost.diff.every(node => node.status === 'unchanged' && node.sourceChanged === true)).toBe(true)
		// 其他修改照樣讓引用方受影響：改 Lifecycle 的用語，帶它 eventPath 的 Scenario 受影響；改 Feature 的標題，引用它的一方受影響。
		const before = git(repo, 'rev-parse', 'HEAD').trim()
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: keyViewOf(door('大門', { derivedFrom: [topic.id] })) }], expectedRevisions: { [doorId]: await revision() } })
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, title: '變更集（改）' }))
		const other = await compare(repo, before, commit(repo, 'other edits'))
		expect(other.affectedIds).toEqual(sorted([scenarioId, ids.sf, ids.kf, ids.storyId]))
	})

	// 其他集合的引用（範例資料 P1-08、主題 P1-09、`{{ref}}` P1-05 等）由各自的 contributor 加進索引，Impact 不用改。這裡用測試用的集合
	// 代表：`note` 用 `uses` 引用 Asset、`about` 引用 Rule、`derivedFrom` 引用主題、`governedBy` 引用 Rule。主題是產品的集合（P1-09）。
	const notes: IndexContributor = {
		kind: 'note',
		directory: 'notes',
		extract: resource => ({ diagnostics: [], references: (['uses', 'about', 'derivedFrom', 'governedBy'] as const).flatMap(relation => ((resource.data[relation] ?? []) as string[]).map((target, index) => ({ path: `/${relation}/${index}`, relation, category: relation === 'uses' || relation === 'about' ? 'structural' as const : 'relation' as const, target }))) }),
	}
	const config: WorkspaceIndexConfig = { ...PRODUCT_WORKSPACE_INDEX, contributors: [...PRODUCT_WORKSPACE_INDEX.contributors, notes] }

	it('affects whoever uses an Asset when it is replaced, renamed or soft-deleted (D154, D147)', async () => {
		const { engine, root, repo } = await setup()
		const asset = await engine.assets.create({ name: 'logo.png', mediaType: 'image/png', content: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1]) })
		const noteId = newId()
		await writeRaw(root, `notes/${noteId}.json`, { id: noteId, uses: [asset.id] })
		const base = commit(repo, 'base')
		const revision = async () => (await engine.assets.read(asset.id))!.revision
		await engine.assets.replace({ id: asset.id, expectedRevision: await revision(), mediaType: 'image/png', content: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 2]) })
		const replaced = commit(repo, 'replace')
		const first = await compare(repo, base, replaced, config)
		expect(first.diff).toEqual([expect.objectContaining({ id: asset.id, kind: 'asset', status: 'modified', file: `assets/${asset.id}/asset.json` })])
		expect(first.affected).toEqual([expect.objectContaining({ id: noteId, kind: 'note', category: null, via: [expect.objectContaining({ changed: asset.id, relation: 'uses' })] })])
		// 只改名稱也是修改（D147 只排除 notes）。
		await engine.assets.rename({ id: asset.id, expectedRevision: await revision(), name: 'logo-2.png' })
		const renamed = commit(repo, 'rename')
		expect((await compare(repo, replaced, renamed, config)).affectedIds).toEqual([noteId])
		await engine.assets.delete({ id: asset.id, expectedRevision: await revision() })
		const deleted = await compare(repo, renamed, commit(repo, 'delete'), config)
		expect(summary(deleted.diff)).toEqual([[asset.id, 'deleted', true]])
		expect(deleted.affectedIds).toEqual([noteId])
	})

	it('treats a structural reference list as a set only when the policy says so (some orders matter, such as decision table conditions)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const noteId = newId()
		await writeRaw(root, `notes/${noteId}.json`, { id: noteId, uses: [ids.r0, ids.r1] })
		const base = commit(repo, 'base')
		await edit(root, `notes/${noteId}.json`, data => ({ ...data, uses: [ids.r1, ids.r0] }))
		const head = commit(repo, 'reorder uses')
		expect(summary((await compare(repo, base, head, config)).diff)).toEqual([[noteId, 'modified', true]])
		expect((await compare(repo, base, head, config, { ...PRODUCT_IMPACT_POLICY, unorderedStructuralRelations: ['uses'] })).diff).toEqual([])
	})

	it('never lists a topic, does not follow derivedFrom, and follows governedBy both ways (acceptance; D147)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const topicId = newId()
		const noteId = newId()
		const asset = await engine.assets.create({ name: 'sketch.png', mediaType: 'image/png', content: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1]) })
		// 主題用參考資料引用 Asset（P1-09）；Story、r1 和 note 從主題衍生（derivedFrom），note 另外受 r1 約束（governedBy）。
		await writeRaw(root, `topics/${topicId}.json`, { id: topicId, title: '想法', status: 'active', references: [asset.id] })
		await edit(root, `semantic/stories/${ids.storyId}.json`, data => ({ ...data, derivedFrom: [topicId] }))
		await editRule(root, ids.r1, data => ({ ...data, derivedFrom: [topicId] }))
		await writeRaw(root, `notes/${noteId}.json`, { id: noteId, derivedFrom: [topicId], governedBy: [ids.r1], text: 'a' })
		const base = commit(repo, 'base')
		// 改 r0、主題本身（Story、r1 和 note 的 derivedFrom 指向它）和主題引用的 Asset。
		await editRule(root, ids.r0, data => ({ ...data, statement: [{ text: '改了' }] }))
		await edit(root, `topics/${topicId}.json`, data => ({ ...data, title: '想法（改）', status: 'archived' }))
		await engine.assets.replace({ id: asset.id, expectedRevision: (await engine.assets.read(asset.id))!.revision, mediaType: 'image/png', content: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 2]) })
		const first = await compare(repo, base, commit(repo, 'change r0, the topic and its Asset'), config)
		expect(first.head.diagnostics).toEqual([])
		expect(sorted(first.diff.map(node => node.id))).toEqual(sorted([ids.r0, topicId, asset.id]))
		expect(first.affectedIds).toEqual(sorted([ids.s0, ids.k]))
		// governedBy 兩個方向：改 r1，note 受影響（它引用 r1）；改 note，r1 也受影響（被改的一方的 governedBy 目標）。
		await editRule(root, ids.r1, data => ({ ...data, statement: [{ text: '改了' }] }))
		const second = await compare(repo, base, commit(repo, 'change r1'), config)
		expect(second.affected.find(item => item.id === noteId)).toMatchObject({ via: [{ changed: ids.r1, relation: 'governedBy', direction: 'referrer' }] })
		const before = git(repo, 'rev-parse', 'HEAD').trim()
		await edit(root, `notes/${noteId}.json`, data => ({ ...data, text: 'b' }))
		const third = await compare(repo, before, commit(repo, 'change the note'), config)
		expect(third.affected).toEqual([expect.objectContaining({ id: ids.r1, kind: 'rule', via: [expect.objectContaining({ changed: noteId, relation: 'governedBy', direction: 'target' })] })])
	})

	it('affects the former target when a governedBy is removed or its holder is gone (21 §5〔推得：D147〕)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const noteId = newId()
		await writeRaw(root, `notes/${noteId}.json`, { id: noteId, governedBy: [ids.r1], text: 'a' })
		const base = commit(repo, 'base')
		await edit(root, `notes/${noteId}.json`, data => ({ ...data, governedBy: [] }))
		const dropped = await compare(repo, base, commit(repo, 'drop governedBy'), config)
		expect(dropped.affected).toEqual([expect.objectContaining({ id: ids.r1, via: [expect.objectContaining({ changed: noteId, relation: 'governedBy', direction: 'target', removed: true, path: '/governedBy/0' })] })])
		// 持有它的一方整個不見了（繞過服務刪檔）也一樣。
		await rm(join(root, `notes/${noteId}.json`))
		const gone = await compare(repo, base, commit(repo, 'remove the note'), config)
		expect(gone.diff).toEqual([expect.objectContaining({ id: noteId, status: 'removed' })])
		expect(gone.affectedIds).toEqual([ids.r1])
	})

	it('marks an affected node as changed by this change set even when only its notes changed (D149 per approval rules, 21 §5〔推得〕)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		await editRule(root, ids.r0, data => ({ ...data, statement: [{ text: '改了' }] }))
		await edit(root, `semantic/scenarios/${ids.s0}.json`, data => ({ ...data, notes: '只改備註' }))
		const { affected } = await compare(repo, base, commit(repo, 'change r0, notes of s0'))
		expect(affected.find(item => item.id === ids.s0)).toMatchObject({ changed: true })
		expect(affected.find(item => item.id === ids.k)).toMatchObject({ changed: false })
	})
})

describe('example data references (P1-08, D91, D147)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	it('treats a Scenario\'s fixtures as a set, counts adding or removing one, and affects the Scenario when a dataset it uses changes', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const [f1, f2, f3] = [newId(), newId(), newId()]
		for (const [id, name] of [[f1, '一'], [f2, '二'], [f3, '三']] as const) await writeRaw(root, `fixtures/${id}.json`, { id, name, value: { n: name } })
		await edit(root, `semantic/scenarios/${ids.s0}.json`, data => ({ ...data, fixtures: [f1, f2] }))
		const base = commit(repo, 'base')
		// 只換順序：不算修改（21 §5〔推得〕）。
		await edit(root, `semantic/scenarios/${ids.s0}.json`, data => ({ ...data, fixtures: [f2, f1] }))
		const reordered = commit(repo, 'reorder fixtures')
		expect((await compare(repo, base, reordered)).diff).toEqual([])
		// 加一個、拿掉一個：修改。
		await edit(root, `semantic/scenarios/${ids.s0}.json`, data => ({ ...data, fixtures: [f2, f1, f3] }))
		const added = commit(repo, 'add a fixture')
		expect(summary((await compare(repo, reordered, added)).diff)).toEqual([[ids.s0, 'modified', true]])
		await edit(root, `semantic/scenarios/${ids.s0}.json`, data => ({ ...data, fixtures: [f2, f3] }))
		const removed = commit(repo, 'remove a fixture')
		expect(summary((await compare(repo, added, removed)).diff)).toEqual([[ids.s0, 'modified', true]])
		// 範例資料改了：用 `fixtures` 引用它的 Scenario 受影響（D147：改了範例資料，用到它的資源受影響）。
		await edit(root, `fixtures/${f2}.json`, data => ({ ...data, value: { n: '二（改）' } }))
		const changed = await compare(repo, removed, commit(repo, 'change a dataset'))
		expect(summary(changed.diff)).toEqual([[f2, 'modified', true]])
		expect(changed.affected).toEqual([expect.objectContaining({ id: ids.s0, kind: 'scenario', category: 'semantic', via: [expect.objectContaining({ changed: f2, relation: 'fixtures', category: 'structural', path: '/fixtures/0' })] })])
	})
})

describe('details of node digests (18 §2.1, D281, D321, D152)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	it('pins a Rule by a digest without notes, derivedFrom, rank and parent, and changes it for anything else (F-01 acceptance 9; 18 §2.1〔推得：D281、D254、D321〕)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const topic = await engine.collection('topic').create({ title: '想法', status: 'active' })
		const pinOf = async (at: string) => pinDigests(await indexAt(repo, at), PRODUCT_IMPACT_POLICY).get(ids.r1)
		const base = await pinOf(commit(repo, 'base'))
		await editRule(root, ids.r1, data => ({ ...data, notes: '備註', derivedFrom: [topic.id], rank: 'a9', parent: ids.policyId }))
		expect(await pinOf(commit(repo, 'notes, derivedFrom, rank and parent'))).toBe(base)
		for (const [label, change] of [
			['statement', (data: JsonObject) => ({ ...data, statement: [{ text: '改了' }] })],
			['uiNotNeeded', (data: JsonObject) => ({ ...data, uiNotNeeded: true })],
			['constrains', (data: JsonObject) => ({ ...data, constrains: [ids.featureId] })],
		] as const) {
			const before = git(repo, 'rev-parse', 'HEAD').trim()
			await editRule(root, ids.r1, change)
			expect(await pinOf(commit(repo, label)), label).not.toBe(base)
			git(repo, 'reset', '-q', '--hard', before)
		}
	})

	// F-02 驗收 7（D340）：名詞的 digest 只排除 notes、derivedFrom；key 包含在內，改 key 讓交接過期（由名詞產生的 JSON Schema、OpenAPI 用它，D333）。
	it('pins a noun by a digest without notes and derivedFrom only, so changing its key makes a handoff stale (F-02 acceptance 7; D340)', async () => {
		const { engine, root, repo } = await setup()
		const noun = await createSemanticNode(engine, 'noun', { key: 'orderId', title: '訂單編號', definition: [{ text: '訂單的識別碼。' }] })
		const topic = await engine.collection('topic').create({ title: '想法', status: 'active' })
		const file = `semantic/nouns/${noun.id}.json`
		const pinOf = async (at: string) => pinDigests(await indexAt(repo, at), PRODUCT_IMPACT_POLICY).get(noun.id)
		const base = await pinOf(commit(repo, 'base'))
		expect(base).toMatch(/^sha256:[0-9a-f]{64}$/u)
		await edit(root, file, data => ({ ...data, notes: '備註', derivedFrom: [topic.id] }))
		expect(await pinOf(commit(repo, 'notes and derivedFrom'))).toBe(base)
		for (const [label, change] of [
			['key', (data: JsonObject) => ({ ...data, key: 'orderNumber' })],
			['key letter case', (data: JsonObject) => ({ ...data, key: 'orderID' })],
			['title', (data: JsonObject) => ({ ...data, title: '訂單號碼' })],
			['definition', (data: JsonObject) => ({ ...data, definition: [{ text: '訂單的唯一識別碼。' }] })],
		] as const) {
			const before = git(repo, 'rev-parse', 'HEAD').trim()
			await edit(root, file, change)
			expect(await pinOf(commit(repo, label)), label).not.toBe(base)
			git(repo, 'reset', '-q', '--hard', before)
		}
		// 名詞的修改照 D147 讓引用方受影響（F-02 還沒有引用名詞的地方；只改 notes 時不算修改）。
		const start = git(repo, 'rev-parse', 'HEAD').trim()
		await edit(root, file, data => ({ ...data, key: 'orderNumber' }))
		const renamed = await compare(repo, start, commit(repo, 'rename'))
		expect(summary(renamed.diff)).toEqual([[noun.id, 'modified', true]])
	})

	it('pins a Lifecycle by its behavior projection, and every other node by the Impact digest (18 §2.1, D323, D339)', async () => {
		const { engine, repo } = await setup()
		const door = (title: string, initial = 'closed') => ({ subject: { title, summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial, states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } })
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(door('門')) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 's' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: 'r' } },
		] })
		const [doorId, ruleId] = [written.aliases['tmp:door']!, written.aliases['tmp:r']!]
		const first = await indexAt(repo, commit(repo, 'base'))
		const pins = pinDigests(first, PRODUCT_IMPACT_POLICY)
		expect(pins.get(ruleId)).toBe(nodeDigests(first, PRODUCT_IMPACT_POLICY).get(ruleId)!.digest)
		expect(pins.get(doorId)).not.toBe(nodeDigests(first, PRODUCT_IMPACT_POLICY).get(doorId)!.digest)
		// 只改說明：Impact 的 digest 變了（D147 只排除 notes），pin 不變（交接不過期，D323）。
		const revision = async () => (await engine.collection('lifecycle').read(doorId))!.revision
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: keyViewOf(door('大門')) }], expectedRevisions: { [doorId]: await revision() } })
		const second = await indexAt(repo, commit(repo, 'rename the door'))
		expect(nodeDigests(second, PRODUCT_IMPACT_POLICY).get(doorId)!.digest).not.toBe(nodeDigests(first, PRODUCT_IMPACT_POLICY).get(doorId)!.digest)
		expect(pinDigests(second, PRODUCT_IMPACT_POLICY).get(doorId)).toBe(pins.get(doorId))
		// 改旗標（事件的發動者）：pin 變了（D339：會改變檢查結果的旗標都算行為）。
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: keyViewOf({ ...door('大門'), events: { open: { initiator: 'user' } } }) }], expectedRevisions: { [doorId]: await revision() } })
		expect(pinDigests(await indexAt(repo, commit(repo, 'mark an initiator')), PRODUCT_IMPACT_POLICY).get(doorId)).not.toBe(pins.get(doorId))
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: keyViewOf(door('大門', 'opened')) }], expectedRevisions: { [doorId]: await revision() } })
		expect(pinDigests(await indexAt(repo, commit(repo, 'change the model')), PRODUCT_IMPACT_POLICY).get(doorId)).not.toBe(pins.get(doorId))
	})

	it('gives the same pin digest for one node as the whole map: Rules, Lifecycle, deleted and duplicated nodes (P1-10 pinDigestOf)', async () => {
		const { engine, root, repo } = await setup()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf({ subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } }) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 's' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r0', data: { parent: 'tmp:f', statement: '留著' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r1', data: { parent: 'tmp:f', statement: '刪掉' } },
		] })
		const r1 = written.aliases['tmp:r1']!
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: r1 }], expectedRevisions: { [r1]: (await engine.collection('rule').read(r1))!.revision } })
		// 同一個 ID 在兩個集合裡（繞過服務）；一個整個已軟刪除的 Feature 和它的 Rule。
		const [duplicate, deletedFeature, ruleOfDeleted] = [newId(), newId(), newId()]
		await writeRaw(root, `semantic/rules/${duplicate}.json`, { id: duplicate, parent: written.aliases['tmp:f'], rank: 'a8', statement: [{ text: '一份' }] })
		await writeRaw(root, `semantic/stories/${duplicate}.json`, { id: duplicate, title: 'S', actor: 'A', goal: 'G', value: 'V', motivates: [written.aliases['tmp:f']] })
		await writeRaw(root, `semantic/features/${deletedFeature}.json`, { id: deletedFeature, title: 'H', summary: 's', rank: 'a0', deleted: true })
		await writeRaw(root, `semantic/rules/${ruleOfDeleted}.json`, { id: ruleOfDeleted, parent: deletedFeature, rank: 'a2', statement: [{ text: '跟著刪除' }] })
		const index = await indexAt(repo, commit(repo, 'nodes of every kind'))
		const pins = pinDigests(index, PRODUCT_IMPACT_POLICY)
		expect([...index.nodes.keys()]).toEqual(expect.arrayContaining([written.aliases['tmp:door']!, written.aliases['tmp:f']!, written.aliases['tmp:r0']!, r1, duplicate, deletedFeature, ruleOfDeleted]))
		expect(nodeDigests(index, PRODUCT_IMPACT_POLICY).get(duplicate)!.duplicate).toBe(true)
		expect(nodeDigests(index, PRODUCT_IMPACT_POLICY).get(ruleOfDeleted)!.deleted).toBe(true)
		for (const id of index.nodes.keys()) expect(pinDigestOf(index, PRODUCT_IMPACT_POLICY, id), id).toBe(pins.get(id))
		expect(pinDigestOf(index, PRODUCT_IMPACT_POLICY, newId())).toBeUndefined()
	})

	it('counts only the change set\'s own modifications since a confirmation, not what a sync brought in (D152, 21 §5〔推得〕)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const at = async (base: string, head: string) => ({ base: await indexAt(repo, base), head: await indexAt(repo, head) })
		const b0 = commit(repo, 'target b0')
		const edits = {
			r0: (statement: string) => editRule(root, ids.r0, data => ({ ...data, statement: [{ text: statement }] })),
			sf: (title: string) => edit(root, `semantic/scenarios/${ids.sf}.json`, data => ({ ...data, title })),
			story: (title: string) => edit(root, `semantic/stories/${ids.storyId}.json`, data => ({ ...data, title })),
		}
		// 變更集改了 r0，確認時是 (b0, h0)。
		await edits.r0('我方')
		const h0 = commit(repo, 'change set h0')
		// 目標分支另外改了 sf 的標題（b1）；同步之後的 head 是 b1 加上變更集的修改（h1）。
		git(repo, 'checkout', '-q', '--detach', b0)
		await edits.sf('目標分支改的')
		const b1 = commit(repo, 'target b1')
		await edits.r0('我方')
		const h1 = commit(repo, 'change set h1 (synced)')
		const synced = ownChangesSince(await at(b0, h0), await at(b1, h1), PRODUCT_IMPACT_POLICY)
		expect(synced.nodes).toEqual([])
		// 單純比較兩個 head 會看到同步帶進來的 sf。
		expect(summary(semanticDiff(await indexAt(repo, h0), await indexAt(repo, h1), PRODUCT_IMPACT_POLICY).nodes)).toEqual([[ids.sf, 'modified', true]])
		// 確認之後變更集又改了 Story：只列 Story；只改 notes 不算（D152）。
		await edits.story('又改了')
		await edit(root, `semantic/scenarios/${ids.s0}.json`, data => ({ ...data, notes: '備註' }))
		const h2 = commit(repo, 'change set h2')
		expect(summary(ownChangesSince(await at(b0, h0), await at(b1, h2), PRODUCT_IMPACT_POLICY).nodes)).toEqual([[ids.storyId, 'modified', true]])
	})
})

// F-03 (6)（docs/plan/phase-1.md）：「被引用的 Rule、名詞改了，引用方在 Impact（D147）」。引用方是 statement 引用它的 Rule，以及
// definition 引用它的名詞（21 §2「F 之後的結構性引用」）；只改 notes 不算（D147）。
describe('fragment references in impact (F-03; 21 §5, D147, D324, D340)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	const noun = (key: string, definition: SemanticInput['noun']['definition'] = [{ text: `${key} 的定義` }]): SemanticInput['noun'] => ({ key, title: key, definition })
	const editNoun = (root: string, id: string, change: (data: JsonObject) => JsonObject) => edit(root, `semantic/nouns/${id}.json`, change)

	it('affects the Rules and nouns that refer to a changed Rule, and nobody for a change to another Rule (acceptance 6)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const referring = await createSemanticNode(engine, 'feature', feature('引用方'))
		const referringRule = (await createSemanticNode(engine, 'rule', { parent: referring.id, statement: [{ text: '依 ' }, { ref: ids.r0 }, { text: '，兩次 ' }, { ref: ids.r0 }] })).id
		const plainRule = (await createSemanticNode(engine, 'rule', { parent: referring.id, statement: [{ text: '不引用' }] })).id
		const referringNoun = (await createSemanticNode(engine, 'noun', noun('title', [{ text: '標題，規則見 ' }, { ref: ids.r0 }]))).id
		const base = commit(repo, 'base')
		await editRule(root, ids.r0, data => ({ ...data, statement: [{ text: '標題必填，不能只有空白' }] }))
		const { affected, affectedIds } = await compare(repo, base, commit(repo, 'change r0'))
		expect(affectedIds).toEqual(sorted([ids.s0, ids.k, referringRule, referringNoun]))
		expect(affected.find(item => item.id === referringRule)).toMatchObject({ kind: 'rule', file: `semantic/rules/${referringRule}.json`, category: 'semantic', via: [{ changed: ids.r0, relation: 'statement.ref', category: 'structural', path: '/statement/1/ref', direction: 'referrer' }] })
		expect(affected.find(item => item.id === referringNoun)).toMatchObject({ kind: 'noun', via: [{ changed: ids.r0, relation: 'definition.ref', path: '/definition/1/ref', direction: 'referrer' }] })
		expect(affectedIds).not.toContain(plainRule)
		// 改 r1：沒有片段引用它，只有 s1 受影響。
		await editRule(root, ids.r1, data => ({ ...data, statement: [{ text: '改了' }] }))
		const before = git(repo, 'rev-parse', 'HEAD').trim()
		expect((await compare(repo, before, commit(repo, 'change r1'))).affectedIds).toEqual([ids.s1])
	})

	it('affects the Rules and nouns that refer to a changed noun: its key, title or definition, but not its notes (acceptance 6; D147, D340)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const coupon = (await createSemanticNode(engine, 'noun', noun('coupon'))).id
		const ruleId = (await createSemanticNode(engine, 'rule', { parent: ids.featureId, statement: [{ ref: coupon }, { text: ' 不能重複使用' }] })).id
		const amount = (await createSemanticNode(engine, 'noun', noun('amount', [{ ref: coupon }, { text: ' 折抵的金額' }]))).id
		let at = commit(repo, 'base')
		for (const [what, change] of [
			['key', (data: JsonObject) => ({ ...data, key: 'voucher' })],
			['title', (data: JsonObject) => ({ ...data, title: '折價券' })],
			['definition', (data: JsonObject) => ({ ...data, definition: [{ text: '可以折抵的券' }] })],
		] as const) {
			await editNoun(root, coupon, change)
			const next = commit(repo, `change ${what}`)
			expect((await compare(repo, at, next)).affectedIds, what).toEqual(sorted([ruleId, amount]))
			at = next
		}
		await editNoun(root, coupon, data => ({ ...data, notes: '只是備註' }))
		const notesOnly = commit(repo, 'notes only')
		expect((await compare(repo, at, notesOnly)).affectedIds).toEqual([])
		// 名詞的引用方改了，不讓它引用的名詞受影響（引用存在來源上，21 §1）。
		await editNoun(root, amount, data => ({ ...data, definition: [{ text: '改寫的定義，還是引用 ' }, { ref: coupon }] }) as JsonObject)
		expect((await compare(repo, notesOnly, commit(repo, 'change amount'))).affectedIds).toEqual([])
	})

	it('affects the Scenarios whose steps refer to a changed noun, and nobody for its notes (F-06 acceptance 5; D147, 21 §2)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const coupon = (await createSemanticNode(engine, 'noun', noun('coupon'))).id
		const other = (await createSemanticNode(engine, 'noun', noun('other'))).id
		// 同一個名詞在好幾步、好幾段出現，Scenario 只列一次，位置是第一次出現的片段。
		const referring = (await createSemanticNode(engine, 'scenario', { title: '用折價券結帳', given: [{ text: [{ text: '有一張' }, { ref: coupon }] }], when: [{ text: [{ text: '結帳' }] }], then: [{ text: [{ ref: coupon }, { text: '用掉了' }] }], demonstrates: [ids.featureId] })).id
		const unrelated = (await createSemanticNode(engine, 'scenario', { title: '用別的', when: [{ text: [{ text: '用' }, { ref: other }] }], then: [{ text: [{ text: '看到' }] }], demonstrates: [ids.featureId] })).id
		let at = commit(repo, 'base')
		for (const [what, change] of [
			['key', (data: JsonObject) => ({ ...data, key: 'voucher' })],
			['title', (data: JsonObject) => ({ ...data, title: '折價券' })],
			['definition', (data: JsonObject) => ({ ...data, definition: [{ text: '可以折抵的券' }] })],
		] as const) {
			await editNoun(root, coupon, change)
			const next = commit(repo, `change ${what}`)
			const { affected, affectedIds } = await compare(repo, at, next)
			expect(affectedIds, what).toEqual([referring])
			expect(affected[0], what).toMatchObject({ kind: 'scenario', file: `semantic/scenarios/${referring}.json`, via: [{ changed: coupon, relation: 'step.ref', category: 'structural', path: '/given/0/text/1/ref', direction: 'referrer' }] })
			at = next
		}
		await editNoun(root, coupon, data => ({ ...data, notes: '只是備註' }))
		expect((await compare(repo, at, commit(repo, 'notes only'))).affectedIds).toEqual([])
		// 另一個名詞改了，只有引用它的 Scenario 受影響。
		await editNoun(root, other, data => ({ ...data, title: '別的' }))
		const before = git(repo, 'rev-parse', 'HEAD').trim()
		expect((await compare(repo, before, commit(repo, 'change other'))).affectedIds).toEqual([unrelated])
	})

	it('counts adding, removing or reordering a reference as a change to the referring Rule', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const referring = await createSemanticNode(engine, 'feature', feature('引用方'))
		const ruleId = (await createSemanticNode(engine, 'rule', { parent: referring.id, statement: [{ text: '先 ' }, { ref: ids.r0 }, { text: ' 再 ' }, { ref: ids.r1 }] })).id
		const base = commit(repo, 'base')
		await editRule(root, ruleId, data => ({ ...data, statement: [{ text: '先 ' }, { ref: ids.r1 }, { text: ' 再 ' }, { ref: ids.r0 }] }) as JsonObject)
		const swapped = await compare(repo, base, commit(repo, 'swap the references'))
		expect(summary(swapped.diff)).toEqual([[ruleId, 'modified', true]])
		// 引用方自己改了，不讓它引用的 Rule 受影響（引用存在來源上，21 §1）。
		expect(swapped.affectedIds).toEqual([])
	})
})
