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
import { createSemanticNode, type SemanticInput } from '../src/platform/semantic/nodes'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { commitAll, git } from './support/git'
import { makeStorageProject, NOTES } from './support/storage-project'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（P1-13，docs/plan/phase-1.md）：「改 Rule 時，`demonstrates` 它的 Scenario 受影響；只改 `notes` 時沒有受影響的資源；
// 主題不出現在受影響清單裡；改 Feature 裡的一條 Rule 時，只有引用那條 Rule 的一方受影響」。其他行為照 RFC：
// - 21 §5（D147）：引用被改資源的一方受影響（關聯和結構性引用都算）；`governedBy` 兩個方向都算；`derivedFrom` 不算；主題、草圖不算；
//   只改 `notes` 不算；其他任何修改都算（包括用語欄位，〔推得：D147、D243〕）。
// - D254：只調整 Rule、Clause 的順序不算。D247：Impact 以節點為單位（Rule、Clause），引用 Feature 本身的一方只在它自己的欄位改了時
//   受影響。D154：Asset 替換後引用它的資源受影響。D58、D252：軟刪除、復原是修改。
// 比對的是兩個 commit 的 Git tree（變更集的 base 和 head，`ChangeSetService.compareIndexes`）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearSnapshotDigestCache()
})

const newId = createUuidV7Generator()

const feature = (rules: SemanticInput['feature']['rules']): SemanticInput['feature'] => ({ title: '變更集', summary: '開、寫、merge', rules })
const scenario = (demonstrates: readonly string[], title = '開一個變更集'): SemanticInput['scenario'] => ({ title, steps: [{ keyword: 'when', text: '開' }, { keyword: 'then', text: '看到' }], demonstrates })

async function setup() {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: [...PRODUCT_RESOURCE_COLLECTIONS, NOTES] })
	return { engine, root: join(project.repo, '.specdesk'), repo: project.repo }
}

/** Feature F（Rule r0、r1）、Contract C（constrains F；Clause k constrains r0）、Story S（motivates F）、Scenario s0（demonstrates r0）、s1（demonstrates r1）、sf（demonstrates F）。 */
async function graph(engine: FileNativePersistence) {
	const f = await createSemanticNode(engine, 'feature', feature([{ statement: '標題必填' }, { statement: '標題不超過 200 字' }]))
	const [r0, r1] = f.data.rules.map(rule => rule.id) as [string, string]
	const c = await createSemanticNode(engine, 'contract', { title: 'CLI', summary: 'specdesk CLI', constrains: [f.id], clauses: [{ statement: 'CLI 回傳 JSON', constrains: [r0] }] })
	const s = await createSemanticNode(engine, 'story', { title: '撰寫規格', actor: 'PM', goal: '寫下需求', value: '共同的依據', motivates: [f.id] })
	const s0 = await createSemanticNode(engine, 'scenario', scenario([r0], 's0'))
	const s1 = await createSemanticNode(engine, 'scenario', scenario([r1], 's1'))
	const sf = await createSemanticNode(engine, 'scenario', scenario([f.id], 'sf'))
	return { featureId: f.id, r0, r1, contractId: c.id, clauseId: c.data.clauses[0]!.id, storyId: s.id, s0: s0.id, s1: s1.id, sf: sf.id }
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

/** 繞過服務改一個檔案（測試精確控制內容；diff 只讀 Git tree）。 */
async function edit(root: string, path: string, change: (data: JsonObject) => JsonObject): Promise<void> {
	const data = JSON.parse(await readFile(join(root, path), 'utf8')) as JsonObject
	await writeFile(join(root, path), resourceJsonBytes(change(data)))
}

async function writeRaw(root: string, path: string, value: unknown): Promise<void> {
	await mkdir(join(root, path, '..'), { recursive: true })
	await writeFile(join(root, path), resourceJsonBytes(value))
}

type Rules = { id: string; statement: string; notes?: string; deleted?: true }[]
const rulesOf = (data: JsonObject) => data.rules as unknown as Rules
const summary = (nodes: readonly NodeChange[]) => nodes.map(node => [node.id, node.status, node.affectsReferrers])
const sorted = (ids: readonly string[]) => [...ids].sort()

describe('semantic diff and impact at node level (21 §5, D147, D247)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	it('affects the Scenario that demonstrates a changed Rule and the Clause that constrains it, and nobody that references only the Feature or the other Rule (acceptance)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, rules: rulesOf(data).map(rule => rule.id === ids.r0 ? { ...rule, statement: '標題必填，不能只有空白' } : rule) }))
		const head = commit(repo, 'change r0')
		const { diff, affected, affectedIds } = await compare(repo, base, head)
		// 只有 r0 改了：Feature 自己的欄位沒變，不算（D247）。
		expect(summary(diff)).toEqual([[ids.r0, 'modified', true]])
		expect(diff[0]).toMatchObject({ kind: 'rule', embedded: true, owner: ids.featureId, file: `semantic/features/${ids.featureId}.json`, notesChanged: false, reordered: false })
		expect(affectedIds).toEqual(sorted([ids.s0, ids.clauseId]))
		expect(affected.find(item => item.id === ids.s0)).toMatchObject({ kind: 'scenario', embedded: false, category: 'semantic', deleted: false, changed: false, via: [{ changed: ids.r0, relation: 'demonstrates', category: 'relation', path: '/demonstrates/0', direction: 'referrer' }] })
		// Clause 是自己的節點：受影響的是那個 Clause，不是整個 Contract（D247）。
		expect(affected.find(item => item.id === ids.clauseId)).toMatchObject({ kind: 'clause', embedded: true, owner: ids.contractId, category: 'semantic', via: [{ relation: 'constrains', path: '/clauses/0/constrains/0' }] })
	})

	it('affects whoever references the Feature itself when its own fields change, and not the referrers of its Rules', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		// 用語欄位也算（21 §5〔推得：D147、D243〕）。
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, title: '變更集（改名）' }))
		const head = commit(repo, 'rename the feature')
		const { diff, affectedIds } = await compare(repo, base, head)
		expect(summary(diff)).toEqual([[ids.featureId, 'modified', true]])
		expect(affectedIds).toEqual(sorted([ids.contractId, ids.storyId, ids.sf]))
	})

	it('affects nobody when only notes change, on a resource, a Rule or a Clause, and still lists the change (D147, D69)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, notes: '只是備註', rules: rulesOf(data).map(rule => ({ ...rule, notes: `備註 ${rule.statement}` })) }))
		await edit(root, `semantic/contracts/${ids.contractId}.json`, data => ({ ...data, clauses: (data.clauses as JsonObject[]).map(clause => ({ ...clause, notes: '備註' })) }))
		await edit(root, `semantic/scenarios/${ids.s0}.json`, data => ({ ...data, notes: '備註' }))
		const head = commit(repo, 'notes only')
		const { diff, affected } = await compare(repo, base, head)
		expect(sorted(diff.map(node => node.id))).toEqual(sorted([ids.featureId, ids.r0, ids.r1, ids.clauseId, ids.s0]))
		for (const node of diff) expect(node, node.id).toMatchObject({ status: 'unchanged', affectsReferrers: false, notesChanged: true })
		expect(affected).toEqual([])
		// notes 加上其他修改：照樣受影響，也標出 notes 改了。
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, rules: rulesOf(data).map(rule => rule.id === ids.r1 ? { ...rule, statement: '改了', notes: '又改了備註' } : rule) }))
		const again = await compare(repo, base, commit(repo, 'notes and statement'))
		expect(again.diff.find(node => node.id === ids.r1)).toMatchObject({ status: 'modified', notesChanged: true })
		expect(again.affectedIds).toEqual([ids.s1])
	})

	it('affects nobody when only the order of Rules or Clauses changes (D254)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, rules: [...rulesOf(data)].reverse() }))
		const head = commit(repo, 'reorder')
		const { diff, affected } = await compare(repo, base, head)
		expect(diff).toEqual([expect.objectContaining({ id: ids.featureId, status: 'unchanged', affectsReferrers: false, reordered: true, notesChanged: false })])
		expect(affected).toEqual([])
	})

	it('treats relation target lists as sets: reordering the targets of demonstrates, motivates or constrains is no change, adding one is (21 §5〔推得：D147、D247、D254〕)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const other = await createSemanticNode(engine, 'feature', feature([]))
		await edit(root, `semantic/scenarios/${ids.s0}.json`, data => ({ ...data, demonstrates: [ids.r0, ids.r1, ids.featureId] }))
		await edit(root, `semantic/stories/${ids.storyId}.json`, data => ({ ...data, motivates: [ids.featureId, other.id] }))
		await edit(root, `semantic/contracts/${ids.contractId}.json`, data => ({ ...data, constrains: [ids.featureId, other.id], clauses: (data.clauses as JsonObject[]).map(clause => ({ ...clause, constrains: [ids.r0, ids.r1] })) }))
		const base = commit(repo, 'base')
		const reverse = (list: unknown) => [...(list as string[])].reverse()
		await edit(root, `semantic/scenarios/${ids.s0}.json`, data => ({ ...data, demonstrates: reverse(data.demonstrates) }))
		await edit(root, `semantic/stories/${ids.storyId}.json`, data => ({ ...data, motivates: reverse(data.motivates) }))
		await edit(root, `semantic/contracts/${ids.contractId}.json`, data => ({ ...data, constrains: reverse(data.constrains), clauses: (data.clauses as JsonObject[]).map(clause => ({ ...clause, constrains: reverse(clause.constrains) })) }))
		const reordered = commit(repo, 'reorder targets')
		expect((await compare(repo, base, reordered)).diff).toEqual([])
		// 加一個目標是修改。
		await edit(root, `semantic/scenarios/${ids.s0}.json`, data => ({ ...data, demonstrates: [...(data.demonstrates as string[]), ids.clauseId] }))
		const added = await compare(repo, reordered, commit(repo, 'add a target'))
		expect(summary(added.diff)).toEqual([[ids.s0, 'modified', true]])
	})

	it('treats a soft delete and a restore as changes, including the Rules of a deleted Feature (D58, D252)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, rules: rulesOf(data).map(rule => rule.id === ids.r1 ? { ...rule, deleted: true as const } : rule) }))
		const deleted = commit(repo, 'delete r1')
		const first = await compare(repo, base, deleted)
		expect(summary(first.diff)).toEqual([[ids.r1, 'deleted', true]])
		expect(first.diff[0]).toMatchObject({ deleted: true })
		expect(first.affectedIds).toEqual([ids.s1])
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, rules: rulesOf(data).map(rule => ({ id: rule.id, statement: rule.statement })) }))
		const restored = commit(repo, 'restore r1')
		const second = await compare(repo, deleted, restored)
		expect(summary(second.diff)).toEqual([[ids.r1, 'restored', true]])
		expect(second.affectedIds).toEqual([ids.s1])
		expect((await compare(repo, base, restored)).diff).toEqual([])
		// 軟刪除整個 Feature：它的 Rule 實際上也刪除了，引用它們的一方都受影響。
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, deleted: true }))
		const whole = await compare(repo, restored, commit(repo, 'delete the feature'))
		expect(sorted(whole.diff.map(node => `${node.id}:${node.status}`))).toEqual(sorted([`${ids.featureId}:deleted`, `${ids.r0}:deleted`, `${ids.r1}:deleted`]))
		expect(whole.affectedIds).toEqual(sorted([ids.contractId, ids.storyId, ids.sf, ids.s0, ids.s1, ids.clauseId]))
	})

	it('keeps a Rule moved to another Feature as the same unchanged node; a Rule that becomes a Clause is a change (P1-03, D247)', async () => {
		const { engine, repo } = await setup()
		const ids = await graph(engine)
		const other = await createSemanticNode(engine, 'feature', feature([]))
		const base = commit(repo, 'base')
		const read = async (id: string, kind: 'feature' | 'contract') => (await engine.collection(kind).read(id))!.revision
		await applySemanticBatch(engine, { operations: [{ op: 'move', id: ids.r1, to: other.id }], expectedRevisions: { [ids.featureId]: await read(ids.featureId, 'feature'), [other.id]: await read(other.id, 'feature') } })
		const moved = commit(repo, 'move r1')
		const first = await compare(repo, base, moved)
		expect(first.diff).toEqual([expect.objectContaining({ id: ids.r1, status: 'unchanged', affectsReferrers: false, owner: other.id, movedFrom: ids.featureId, file: `semantic/features/${other.id}.json` })])
		expect(first.affected).toEqual([])
		// 搬進 Contract 變成 Clause：種類改了，引用它的一方受影響。
		await applySemanticBatch(engine, { operations: [{ op: 'move', id: ids.r1, to: ids.contractId }], expectedRevisions: { [other.id]: await read(other.id, 'feature'), [ids.contractId]: await read(ids.contractId, 'contract') } })
		const converted = await compare(repo, moved, commit(repo, 'rule becomes clause'))
		expect(converted.diff).toEqual([expect.objectContaining({ id: ids.r1, kind: 'clause', previousKind: 'rule', status: 'modified', movedFrom: other.id, owner: ids.contractId })])
		expect(converted.affectedIds).toEqual([ids.s1])
	})

	it('lists added nodes and their referrers, marks referrers this change set also changed, and lists a node whose file is gone as removed', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'rule', owner: ids.featureId, alias: 'tmp:r2', data: { statement: '新的規則' } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s2', data: scenario(['tmp:r2'], 's2') },
		], expectedRevisions: { [ids.featureId]: (await engine.collection('feature').read(ids.featureId))!.revision } })
		const head = commit(repo, 'add r2 and s2')
		const { diff, affected } = await compare(repo, base, head)
		const [r2, s2] = [written.aliases['tmp:r2']!, written.aliases['tmp:s2']!]
		expect(sorted(diff.map(node => `${node.id}:${node.status}`))).toEqual(sorted([`${r2}:added`, `${s2}:added`]))
		expect(affected).toEqual([expect.objectContaining({ id: s2, changed: true, via: [expect.objectContaining({ changed: r2 })] })])
		// 繞過服務整個刪掉 Story 的檔案（merge 會擋，21 §4）：diff 標成 removed。
		await rm(join(root, `semantic/stories/${ids.storyId}.json`))
		const removed = await compare(repo, head, commit(repo, 'remove the story file'))
		expect(summary(removed.diff)).toEqual([[ids.storyId, 'removed', true]])
	})

	it('gives the same digest to the same node content wherever it is read from, and a different one for a changed Rule only', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const base = commit(repo, 'base')
		const fromGit = nodeDigests(await indexAt(repo, base), PRODUCT_IMPACT_POLICY)
		const fromWorktree = nodeDigests(await engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX)), PRODUCT_IMPACT_POLICY)
		expect(fromWorktree).toEqual(fromGit)
		expect(fromGit.get(ids.r0)!.digest).toMatch(/^sha256:[0-9a-f]{64}$/u)
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, rules: rulesOf(data).map(rule => rule.id === ids.r0 ? { ...rule, statement: '改了' } : rule) }))
		const after = nodeDigests(await indexAt(repo, commit(repo, 'change r0')), PRODUCT_IMPACT_POLICY)
		// 交接的 pin 以節點為單位（D247）：同一個檔案裡的 r1 和 Feature 本身的 digest 不變。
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
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: door('門') },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 's', rules: [{ statement: '開著才能通過', alias: 'tmp:r', decisionTable: {
				conditions: [{ name: 'door', lifecycleId: 'tmp:door' }],
				outputs: [{ name: 'pass', domain: ['yes', 'no'] }],
				hitPolicy: 'first',
				rules: [{ id: 'open', when: { door: 'opened' }, then: { pass: 'yes' } }, { id: 'rest', then: { pass: 'no' } }],
			} }, { statement: '不相關' }] } },
		] })
		const base = commit(repo, 'base')
		const doorId = written.aliases['tmp:door']!
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: door('大門') }], expectedRevisions: { [doorId]: (await engine.collection('lifecycle').read(doorId))!.revision } })
		const { diff, affected } = await compare(repo, base, commit(repo, 'rename the door'))
		expect(summary(diff)).toEqual([[doorId, 'modified', true]])
		expect(affected).toEqual([expect.objectContaining({ id: written.aliases['tmp:r']!, kind: 'rule', via: [expect.objectContaining({ relation: 'decisionTable.lifecycle', category: 'structural', path: '/rules/0/decisionTable/conditions/0/lifecycleId' })] })])
	})

	it('does not count a change of only derivedFrom on a Feature or Lifecycle as a modification; other edits still affect referrers (D271)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const topic = await engine.collection('topic').create({ title: '想法', status: 'active' })
		const door = (title: string, extra: Record<string, unknown> = {}) => ({ subject: { title, summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } }, ...extra })
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: door('門') },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario([ids.featureId], '開門'), eventPath: { lifecycleId: 'tmp:door', events: ['open'] } } },
		] })
		const [doorId, scenarioId] = [written.aliases['tmp:door']!, written.aliases['tmp:s']!]
		const revision = async () => (await engine.collection('lifecycle').read(doorId))!.revision
		const base = commit(repo, 'base')
		// 加上 derivedFrom：Feature 和 Lifecycle 都只標 sourceChanged，不算修改，沒有受影響的一方。
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, derivedFrom: [topic.id] }))
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: door('門', { derivedFrom: [topic.id] }) }], expectedRevisions: { [doorId]: await revision() } })
		const gained = commit(repo, 'gain derivedFrom')
		const first = await compare(repo, base, gained)
		expect(first.diff.map(node => [node.id, node.status, node.affectsReferrers, node.sourceChanged]).sort()).toEqual(sorted([ids.featureId, doorId]).map(id => [id, 'unchanged', false, true]))
		expect(first.affected).toEqual([])
		// 拿掉 derivedFrom 也一樣。
		await edit(root, `semantic/features/${ids.featureId}.json`, ({ derivedFrom: _dropped, ...data }) => (void _dropped, data))
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: door('門') }], expectedRevisions: { [doorId]: await revision() } })
		const lost = await compare(repo, gained, commit(repo, 'lose derivedFrom'))
		expect(lost.affected).toEqual([])
		expect(lost.diff.every(node => node.status === 'unchanged' && node.sourceChanged === true)).toBe(true)
		// 其他修改照樣讓引用方受影響：改 Lifecycle 的用語，帶它 eventPath 的 Scenario 受影響；改 Feature 的標題，demonstrates 它的 Scenario 受影響。
		const before = git(repo, 'rev-parse', 'HEAD').trim()
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: door('大門', { derivedFrom: [topic.id] }) }], expectedRevisions: { [doorId]: await revision() } })
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, title: '變更集（改）' }))
		const other = await compare(repo, before, commit(repo, 'other edits'))
		expect(other.affectedIds).toEqual(sorted([scenarioId, ids.sf, ids.contractId, ids.storyId]))
	})

	// 其他集合的引用（範例資料 P1-08、主題 P1-09、`{{ref}}` P1-05 等）由各自的 contributor 加進索引，Impact 不用改。這裡用測試用的集合
	// 代表：`note` 用 `uses` 引用 Asset、`about` 引用 Rule、`derivedFrom` 引用主題、`governedBy` 引用 Rule。主題是產品的集合（P1-09）。
	const notes: IndexContributor = {
		kind: 'note',
		directory: 'notes',
		extract: resource => ({ diagnostics: [], nodes: [], references: (['uses', 'about', 'derivedFrom', 'governedBy'] as const).flatMap(relation => ((resource.data[relation] ?? []) as string[]).map((target, index) => ({ source: resource.id, path: `/${relation}/${index}`, relation, category: relation === 'uses' || relation === 'about' ? 'structural' as const : 'relation' as const, target }))) }),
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
		// 主題用參考資料引用 Asset（P1-09）；Story 和 note 從主題衍生（derivedFrom），note 另外受 r1 約束（governedBy）。
		await writeRaw(root, `topics/${topicId}.json`, { id: topicId, title: '想法', status: 'active', references: [asset.id] })
		await edit(root, `semantic/stories/${ids.storyId}.json`, data => ({ ...data, derivedFrom: [topicId] }))
		await writeRaw(root, `notes/${noteId}.json`, { id: noteId, derivedFrom: [topicId], governedBy: [ids.r1], text: 'a' })
		const base = commit(repo, 'base')
		// 改 r0、主題本身（Story 和 note 的 derivedFrom 指向它）和主題引用的 Asset。
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, rules: rulesOf(data).map(rule => rule.id === ids.r0 ? { ...rule, statement: '改了' } : rule) }))
		await edit(root, `topics/${topicId}.json`, data => ({ ...data, title: '想法（改）', status: 'archived' }))
		await engine.assets.replace({ id: asset.id, expectedRevision: (await engine.assets.read(asset.id))!.revision, mediaType: 'image/png', content: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 2]) })
		const first = await compare(repo, base, commit(repo, 'change r0, the topic and its Asset'), config)
		expect(first.head.diagnostics).toEqual([])
		expect(sorted(first.diff.map(node => node.id))).toEqual(sorted([ids.r0, topicId, asset.id]))
		expect(first.affectedIds).toEqual(sorted([ids.s0, ids.clauseId]))
		// governedBy 兩個方向：改 r1，note 受影響（它引用 r1）；改 note，r1 也受影響（被改的一方的 governedBy 目標）。
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, rules: rulesOf(data).map(rule => rule.id === ids.r1 ? { ...rule, statement: '改了' } : rule) }))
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
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, rules: rulesOf(data).map(rule => rule.id === ids.r0 ? { ...rule, statement: '改了' } : rule) }))
		await edit(root, `semantic/scenarios/${ids.s0}.json`, data => ({ ...data, notes: '只改備註' }))
		const { affected } = await compare(repo, base, commit(repo, 'change r0, notes of s0'))
		expect(affected.find(item => item.id === ids.s0)).toMatchObject({ changed: true })
		expect(affected.find(item => item.id === ids.clauseId)).toMatchObject({ changed: false })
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

describe('details of node digests (D247, D255, 18 §2.1, D152)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	it('sees a change to the second copy of a Rule ID repeated in one Feature (D255)', async () => {
		const { root, repo } = await setup()
		const featureId = newId()
		const ruleId = newId()
		await writeRaw(root, `semantic/features/${featureId}.json`, { id: featureId, title: 'F', summary: 's', rules: [{ id: ruleId, statement: '第一份' }, { id: ruleId, statement: '第二份' }] })
		const base = commit(repo, 'base')
		expect((await indexAt(repo, base)).resolve(ruleId).map(node => node.pointer)).toEqual(['/rules/0', '/rules/1'])
		await edit(root, `semantic/features/${featureId}.json`, data => ({ ...data, rules: [{ id: ruleId, statement: '第一份' }, { id: ruleId, statement: '第二份改了' }] }))
		expect(summary((await compare(repo, base, commit(repo, 'change the second copy'))).diff)).toEqual([[ruleId, 'modified', true]])
	})

	it('pins a Lifecycle by its model only, and every other node by the Impact digest (18 §2.1, D247)', async () => {
		const { engine, repo } = await setup()
		const door = (title: string, initial = 'closed') => ({ subject: { title, summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial, states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } })
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: door('門') },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 's', rules: [{ statement: 'r', alias: 'tmp:r' }] } },
		] })
		const [doorId, ruleId] = [written.aliases['tmp:door']!, written.aliases['tmp:r']!]
		const first = await indexAt(repo, commit(repo, 'base'))
		const pins = pinDigests(first, PRODUCT_IMPACT_POLICY)
		expect(pins.get(ruleId)).toBe(nodeDigests(first, PRODUCT_IMPACT_POLICY).get(ruleId)!.digest)
		expect(pins.get(doorId)).not.toBe(nodeDigests(first, PRODUCT_IMPACT_POLICY).get(doorId)!.digest)
		// 只改外殼的說明：Impact 的 digest 變了（D147 只排除 notes），pin 不變（交接不過期）。
		const revision = async () => (await engine.collection('lifecycle').read(doorId))!.revision
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: door('大門') }], expectedRevisions: { [doorId]: await revision() } })
		const second = await indexAt(repo, commit(repo, 'rename the door'))
		expect(nodeDigests(second, PRODUCT_IMPACT_POLICY).get(doorId)!.digest).not.toBe(nodeDigests(first, PRODUCT_IMPACT_POLICY).get(doorId)!.digest)
		expect(pinDigests(second, PRODUCT_IMPACT_POLICY).get(doorId)).toBe(pins.get(doorId))
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: door('大門', 'opened') }], expectedRevisions: { [doorId]: await revision() } })
		expect(pinDigests(await indexAt(repo, commit(repo, 'change the model')), PRODUCT_IMPACT_POLICY).get(doorId)).not.toBe(pins.get(doorId))
	})

	it('gives the same pin digest for one node as the whole map: embedded, Lifecycle, deleted and duplicated nodes (P1-10 pinDigestOf, D247, D255)', async () => {
		const { engine, root, repo } = await setup()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: { subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 's', rules: [{ statement: '留著', alias: 'tmp:r0' }, { statement: '刪掉', alias: 'tmp:r1' }] } },
		] })
		const featureId = written.aliases['tmp:f']!
		const revision = (await engine.collection('feature').read(featureId))!.revision
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: written.aliases['tmp:r1']! }], expectedRevisions: { [featureId]: revision } })
		// 同一個 ID 的 Rule 在兩個 Feature 裡（D255），其中一份已軟刪除；另一個整個已軟刪除的 Feature。
		const [duplicate, g, deletedFeature] = [newId(), newId(), newId()]
		await writeRaw(root, `semantic/features/${g}.json`, { id: g, title: 'G', summary: 's', rules: [{ id: duplicate, statement: '一份' }] })
		await writeRaw(root, `semantic/features/${deletedFeature}.json`, { id: deletedFeature, title: 'H', summary: 's', deleted: true, rules: [{ id: duplicate, statement: '另一份', deleted: true }] })
		const index = await indexAt(repo, commit(repo, 'nodes of every kind'))
		const pins = pinDigests(index, PRODUCT_IMPACT_POLICY)
		expect([...index.nodes.keys()]).toEqual(expect.arrayContaining([written.aliases['tmp:door']!, featureId, written.aliases['tmp:r0']!, written.aliases['tmp:r1']!, duplicate, g, deletedFeature]))
		expect(nodeDigests(index, PRODUCT_IMPACT_POLICY).get(duplicate)!.duplicate).toBe(true)
		for (const id of index.nodes.keys()) expect(pinDigestOf(index, PRODUCT_IMPACT_POLICY, id), id).toBe(pins.get(id))
		expect(pinDigestOf(index, PRODUCT_IMPACT_POLICY, newId())).toBeUndefined()
	})

	it('counts only the change set\'s own modifications since a confirmation, not what a sync brought in (D152, 21 §5〔推得〕)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const at = async (base: string, head: string) => ({ base: await indexAt(repo, base), head: await indexAt(repo, head) })
		const b0 = commit(repo, 'target b0')
		const edits = {
			r0: (statement: string) => edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, rules: rulesOf(data).map(rule => rule.id === ids.r0 ? { ...rule, statement } : rule) })),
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

// P1-05 的驗收：「被引用的 Rule 改了，引用它的 Rule 出現在 Impact 裡」（21 §5〔推得：D147、D243〕：改了 Rule，在 statement 裡引用它的
// Rule、Clause 受影響）。以節點為單位（D247）：只有引用那條 Rule 的一方受影響。
describe('{{ref}} text references in impact (P1-05; 21 §5, D147, D243, D247)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	it('affects the Rule and the Clause whose statements name a changed Rule, and nobody for a change to another Rule (acceptance)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const referring = await createSemanticNode(engine, 'feature', feature([{ statement: `依 {{ref:${ids.r0}}}，兩次 {{ref:${ids.r0}}}` }, { statement: '不引用' }]))
		const [referringRule, plainRule] = referring.data.rules.map(rule => rule.id) as [string, string]
		const c = await createSemanticNode(engine, 'contract', { title: 'API', summary: 'HTTP 以外', constrains: [ids.featureId], clauses: [{ statement: `見 {{ref:${ids.r0}}}` }] })
		const referringClause = c.data.clauses[0]!.id
		const base = commit(repo, 'base')
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, rules: rulesOf(data).map(rule => rule.id === ids.r0 ? { ...rule, statement: '標題必填，不能只有空白' } : rule) }))
		const { affected, affectedIds } = await compare(repo, base, commit(repo, 'change r0'))
		expect(affectedIds).toEqual(sorted([ids.s0, ids.clauseId, referringRule, referringClause]))
		expect(affected.find(item => item.id === referringRule)).toMatchObject({ kind: 'rule', embedded: true, owner: referring.id, category: 'semantic', via: [{ changed: ids.r0, relation: 'statement.ref', category: 'structural', path: '/rules/0/statement', direction: 'referrer' }] })
		expect(affected.find(item => item.id === referringClause)).toMatchObject({ kind: 'clause', owner: c.id, via: [{ changed: ids.r0, relation: 'statement.ref', path: '/clauses/0/statement' }] })
		expect(affectedIds).not.toContain(plainRule)
		// 改 r1：沒有 statement 引用它，只有 s1 受影響。
		await edit(root, `semantic/features/${ids.featureId}.json`, data => ({ ...data, rules: rulesOf(data).map(rule => rule.id === ids.r1 ? { ...rule, statement: '改了' } : rule) }))
		const before = git(repo, 'rev-parse', 'HEAD').trim()
		expect((await compare(repo, before, commit(repo, 'change r1'))).affectedIds).toEqual([ids.s1])
	})

	it('counts adding, removing or moving a reference in a statement as a change to the referring Rule (the statement is text)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		const referring = await createSemanticNode(engine, 'feature', feature([{ statement: `先 {{ref:${ids.r0}}} 再 {{ref:${ids.r1}}}` }]))
		const ruleId = referring.data.rules[0]!.id
		const base = commit(repo, 'base')
		await edit(root, `semantic/features/${referring.id}.json`, data => ({ ...data, rules: [{ id: ruleId, statement: `先 {{ref:${ids.r1}}} 再 {{ref:${ids.r0}}}` }] }))
		const swapped = await compare(repo, base, commit(repo, 'swap the references'))
		expect(summary(swapped.diff)).toEqual([[ruleId, 'modified', true]])
		// 引用方自己改了，不讓它引用的 Rule 受影響（引用存在來源上，21 §1）。
		expect(swapped.affectedIds).toEqual([])
	})
})
