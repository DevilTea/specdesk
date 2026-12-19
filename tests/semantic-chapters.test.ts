import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { categoryOfResource } from '../src/platform/change-sets/categories'
import { buildDerivedIndex, clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearSnapshotDigestCache, engineSnapshot, gitTreeSnapshot } from '../src/platform/derived-index/snapshot'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { withGitSession } from '../src/platform/git/isolated-git'
import { computeImpact } from '../src/platform/impact/impact'
import { semanticDiff } from '../src/platform/impact/semantic-diff'
import { applySemanticBatch, SemanticBatchError, type SemanticOperation } from '../src/platform/semantic/batch'
import { CHAPTERS_PATH } from '../src/platform/semantic/chapters'
import { indexSemanticSource } from '../src/platform/semantic/index-contributors'
import { createSemanticNode, readSemanticNode, type SemanticSource } from '../src/platform/semantic/nodes'
import { semanticOutline } from '../src/platform/semantic/reads'
import { PRODUCT_RESOURCE_COLLECTIONS, PRODUCT_RESOURCE_DOCUMENTS } from '../src/product/workspace-collections'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { changedByChangeSet } from '../src/server/projects/impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { commitAll, git } from './support/git'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { makeStorageProject } from './support/storage-project'

// 驗收依據：RFC 11 §6「章」〔共識：D457、D460〕。
// - 章的清單存在 `semantic/chapters.json`，`{ chapters: [{ id, title }] }`，陣列順序是章的順序，ID 由工具配發（D460 (3)）。
// - `write_semantic_nodes` 的 `chapters { list: [{ id?, alias?, title }] }` 整份取代清單，帶 expectedRevision；沒有 id 的是新章，可以帶 alias，
//   同一批的其他操作用代號指它（D460 (5)）。
// - Feature 選填 `chapter`、工具配發的 `rank`；`rank` 只在同一章（或未分章）裡比，同值照 ID；`create`、`move` 帶 `place`，`move` 改得了 `chapter`；
//   `update` 保留兩者，`data` 帶不同的 `chapter` 拒絕（比照 Rule 的 `parent`）；呼叫端不寫 `rank`（D460 (4)、(5)）。
// - `chapter` 指到清單裡沒有的章：validate warning、不擋 merge，排進未分章（D460 (4)）。
// - `get_semantic_outline` 照章的順序回傳每章的 Feature（照 rank），最後是未分章（D460 (5)）。
// - `chapter`、`rank` 不算進 digest，只改它們不讓引用方受影響（D460 (4)）。
// - 兩個變更集同時改清單是衝突（D176）：清單是儲存引擎認得的資源，分類是 semantic。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearSnapshotDigestCache()
	clearFocusedCache()
})

async function setup() {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS, documents: PRODUCT_RESOURCE_DOCUMENTS })
	return { engine, root: join(project.repo, '.specdesk'), repo: project.repo }
}

/** 讀取的來源：引擎的集合加上章的清單（變更集的唯讀檢視也是這樣交出來，`change-sets.ts`）。 */
const sourceOf = (engine: FileNativePersistence): SemanticSource => ({ collection: kind => engine.collection(kind), chapters: () => engine.readDocument('chapters') })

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

async function validate(engine: FileNativePersistence): Promise<readonly ValidationDiagnostic[]> {
	return withoutLifecycleChecks(await validateDerivedIndex(await engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))))
}

const write = (engine: FileNativePersistence, operations: readonly SemanticOperation[], expectedRevisions: Readonly<Record<string, string>> = {}) => applySemanticBatch(engine, { operations, expectedRevisions })
const feature = (title: string, extra: JsonObject = {}, alias = `tmp:${title}`): SemanticOperation => ({ op: 'create', kind: 'feature', alias, data: { title, summary: title, ...extra } })

async function outlineTitles(engine: FileNativePersistence): Promise<readonly string[]> {
	return (await semanticOutline(sourceOf(engine), { kinds: ['feature'] })).entries.map(entry => entry.title)
}

async function revisionOf(engine: FileNativePersistence, id: string): Promise<string> {
	return (await readSemanticNode(engine, 'feature', id))!.revision
}

describe('chapters (11 §6, D457, D460)', () => {
	it('adds a chapter and moves a Feature into it in one batch through the alias; the outline lists chapters in order and Ungrouped last (D460 example)', async () => {
		const { engine, root } = await setup()
		const first = await write(engine, [feature('開啟變更集', {}, 'tmp:open'), feature('變更集從草稿到 merge', {}, 'tmp:flow'), feature('Token', {}, 'tmp:token')])
		const [open, flow] = [first.aliases['tmp:open'], first.aliases['tmp:flow']]
		// 沒有分章：都在未分章，依建立的位置（rank）排。
		expect(await outlineTitles(engine)).toEqual(['開啟變更集', '變更集從草稿到 merge', 'Token'])
		await write(engine, [{ op: 'move', id: flow!, place: { first: true } }], { [flow!]: await revisionOf(engine, flow!) })
		expect(await outlineTitles(engine)).toEqual(['變更集從草稿到 merge', '開啟變更集', 'Token'])

		const result = await write(engine, [
			{ op: 'chapters', list: [{ alias: 'tmp:changeSets', title: '變更集' }] },
			{ op: 'move', id: open!, chapter: 'tmp:changeSets' },
			{ op: 'move', id: flow!, chapter: 'tmp:changeSets', place: { after: open! } },
		], { [open!]: await revisionOf(engine, open!), [flow!]: await revisionOf(engine, flow!) })
		const chapterId = result.aliases['tmp:changeSets']!
		expect(result.operations[0]).toEqual({ index: 0, op: 'chapters', kind: 'chapters', id: 'chapters' })
		expect(JSON.parse(await readFile(join(root, CHAPTERS_PATH), 'utf8'))).toEqual({ chapters: [{ id: chapterId, title: '變更集' }] })
		expect((await readSemanticNode(engine, 'feature', open!))!.data.chapter).toBe(chapterId)
		const outline = await semanticOutline(sourceOf(engine), { kinds: ['feature'] })
		expect(outline.entries.map(entry => [entry.title, entry.chapter])).toEqual([['開啟變更集', chapterId], ['變更集從草稿到 merge', chapterId], ['Token', undefined]])
		expect(outline.chapters).toEqual({ revision: expect.any(String), list: [{ id: chapterId, title: '變更集' }] })
		// 索引上的讀取（Workbench）一樣。
		const index = await engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))
		expect((await semanticOutline(indexSemanticSource(index), { kinds: ['feature'] })).entries.map(entry => entry.title)).toEqual(['開啟變更集', '變更集從草稿到 merge', 'Token'])
		expect((await validate(engine)).filter(item => item.file === CHAPTERS_PATH || item.code === 'semantic.chapter_missing')).toEqual([])
	})

	it('replaces the whole list with expectedRevision: keeps IDs, reorders and renames; refuses an unknown id, a duplicate and a stale or missing revision', async () => {
		const { engine } = await setup()
		const created = await write(engine, [{ op: 'chapters', list: [{ alias: 'tmp:a', title: 'A' }, { alias: 'tmp:b', title: 'B' }] }])
		const [a, b] = [created.aliases['tmp:a']!, created.aliases['tmp:b']!]
		const revision = (await engine.readDocument('chapters'))!.revision
		// 檔案存在之後要帶 revision。
		expect((await refusal(write(engine, [{ op: 'chapters', list: [] }]))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.expected_revision_required', path: '/operations/0/expectedRevision' })])
		expect((await refusal(write(engine, [{ op: 'chapters', list: [], expectedRevision: 'r_stale' }]))).code).toBe('semantic.revision_conflict')
		expect((await refusal(write(engine, [{ op: 'chapters', list: [{ id: '019b0000-0000-7000-8000-000000000000', title: 'X' }], expectedRevision: revision }]))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.chapter_not_found', path: '/operations/0/list/0/id' })])
		expect((await refusal(write(engine, [{ op: 'chapters', list: [{ id: a, title: 'A' }, { id: a, title: 'A again' }], expectedRevision: revision }]))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.chapter_duplicate', path: '/operations/0/list/1/id' })])
		expect((await refusal(write(engine, [{ op: 'chapters', list: [{ title: ' ' }], expectedRevision: revision }]))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.required', path: '/operations/0/list/0/title' })])
		expect((await refusal(write(engine, [{ op: 'chapters', list: [], expectedRevision: revision }, { op: 'chapters', list: [], expectedRevision: revision }]))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.batch_conflicting_operations' })])
		await write(engine, [{ op: 'chapters', list: [{ id: b, title: 'B 改名' }, { id: a, title: 'A' }, { title: 'C' }], expectedRevision: revision }])
		const list = (await semanticOutline(sourceOf(engine))).chapters.list
		expect(list.slice(0, 2)).toEqual([{ id: b, title: 'B 改名' }, { id: a, title: 'A' }])
		expect(list[2]).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/u), title: 'C' })
	})

	it('assigns a Feature\'s rank within its chapter: create and move take place; update keeps chapter and rank; the caller never writes rank', async () => {
		const { engine } = await setup()
		const chapters = await write(engine, [{ op: 'chapters', list: [{ alias: 'tmp:one', title: '一' }, { alias: 'tmp:two', title: '二' }] }])
		const [one, two] = [chapters.aliases['tmp:one']!, chapters.aliases['tmp:two']!]
		const made = await write(engine, [
			feature('A', { chapter: one }),
			feature('B', { chapter: one }),
			{ op: 'create', kind: 'feature', alias: 'tmp:C', place: { first: true }, data: { title: 'C', summary: 'C', chapter: one } },
			feature('D', { chapter: two }),
			{ op: 'create', kind: 'feature', alias: 'tmp:E', place: { before: 'tmp:A' }, data: { title: 'E', summary: 'E', chapter: one } },
		])
		const id = (title: string) => made.aliases[`tmp:${title}`]!
		expect(await outlineTitles(engine)).toEqual(['C', 'E', 'A', 'B', 'D'])
		// 搬到另一章（沒有 place 時放最後）、在同一章裡換位置、搬到未分章（chapter: null）。
		await write(engine, [{ op: 'move', id: id('A'), chapter: two }], { [id('A')]: await revisionOf(engine, id('A')) })
		expect(await outlineTitles(engine)).toEqual(['C', 'E', 'B', 'D', 'A'])
		await write(engine, [{ op: 'move', id: id('A'), place: { first: true } }], { [id('A')]: await revisionOf(engine, id('A')) })
		expect(await outlineTitles(engine)).toEqual(['C', 'E', 'B', 'A', 'D'])
		await write(engine, [{ op: 'move', id: id('C'), chapter: null }], { [id('C')]: await revisionOf(engine, id('C')) })
		expect(await outlineTitles(engine)).toEqual(['E', 'B', 'A', 'D', 'C'])
		expect((await readSemanticNode(engine, 'feature', id('C')))!.data).not.toHaveProperty('chapter')

		// place 要是同一章的 Feature。
		expect((await refusal(write(engine, [{ op: 'move', id: id('B'), place: { before: id('D') } }], { [id('B')]: await revisionOf(engine, id('B')) }))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.invalid_place', path: '/operations/0/place/before' })])
		// update：寫回讀到的 chapter、rank 照樣過；寫不同的 chapter 或 rank 被拒，要用 move。
		const stored = (await readSemanticNode(engine, 'feature', id('B')))!
		await write(engine, [{ op: 'update', id: id('B'), data: { ...stored.data, summary: '改了' } }], { [id('B')]: stored.revision })
		const updated = (await readSemanticNode(engine, 'feature', id('B')))!
		expect(updated.data).toMatchObject({ chapter: one, rank: stored.data.rank, summary: '改了' })
		expect((await refusal(write(engine, [{ op: 'update', id: id('B'), data: { ...updated.data, chapter: two } }], { [id('B')]: updated.revision }))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.position_changed', path: '/operations/0/data/chapter', message: expect.stringContaining('move') })])
		expect((await refusal(write(engine, [{ op: 'update', id: id('B'), data: { ...updated.data, rank: 'zz' } }], { [id('B')]: updated.revision }))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.position_changed', path: '/operations/0/data/rank' })])
		const { chapter: _chapter, rank: _rank, ...withoutPosition } = updated.data as JsonObject
		void _chapter
		void _rank
		await write(engine, [{ op: 'update', id: id('B'), data: { ...withoutPosition, summary: '再改' } }], { [id('B')]: updated.revision })
		expect((await readSemanticNode(engine, 'feature', id('B')))!.data).toMatchObject({ chapter: one, rank: stored.data.rank })
		expect((await refusal(write(engine, [{ op: 'create', kind: 'feature', data: { title: 'F', summary: 'F', rank: 'a0' } }]))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.rank_assigned_by_tool', path: '/operations/0/data/rank' })])
		// Feature 沒有 parent，Rule 沒有 chapter。
		expect((await refusal(write(engine, [{ op: 'move', id: id('B'), parent: id('A') }], { [id('B')]: (await revisionOf(engine, id('B'))) }))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.invalid_move', path: '/operations/0/parent' })])
		const rule = await write(engine, [{ op: 'create', kind: 'rule', data: { parent: id('B'), statement: 'R' } }])
		expect((await refusal(write(engine, [{ op: 'move', id: rule.operations[0]!.id, chapter: one }]))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.invalid_move', path: '/operations/0/chapter' })])
	})

	it('warns about a chapter that is not in the list and lists that Feature under Ungrouped; an invalid chapter list blocks the merge', async () => {
		const { engine, root } = await setup()
		const chapters = await write(engine, [{ op: 'chapters', list: [{ alias: 'tmp:one', title: '一' }] }])
		const one = chapters.aliases['tmp:one']!
		const made = await write(engine, [feature('A', { chapter: one }), feature('B')])
		const a = made.aliases['tmp:A']!
		// 拿掉還有 Feature 的章：寫入成功，validate 給 warning，A 排進未分章（在 B 後面：兩個都在未分章，照 rank）。
		await write(engine, [{ op: 'chapters', list: [], expectedRevision: (await engine.readDocument('chapters'))!.revision }])
		const file = `semantic/features/${a}.json`
		const found = await validate(engine)
		expect(found.filter(item => item.file === file).map(item => [item.level, item.code, item.path])).toEqual([['warning', 'semantic.chapter_missing', '/chapter']])
		const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
		expect(focused).toEqual(found.filter(item => item.file === file))
		const outline = await semanticOutline(sourceOf(engine), { kinds: ['feature'] })
		expect(outline.entries.map(entry => [entry.title, entry.chapter])).toEqual([['A', undefined], ['B', undefined]])

		// 繞過服務寫壞清單：merge 前的驗證是 error；清單合乎版面（不是 off_layout_file）。
		await writeFile(join(root, CHAPTERS_PATH), resourceJsonBytes({ chapters: [{ id: 'x', title: '' }] }))
		const broken = (await validate(engine)).filter(item => item.file === CHAPTERS_PATH)
		expect(broken.map(item => [item.level, item.code])).toEqual([['error', 'semantic.invalid_id'], ['error', 'semantic.required']])
		expect((await validate(engine)).some(item => item.code === 'validation.off_layout_file')).toBe(false)
	})

	it('pages the outline\'s Features in chapter order with the cursor', async () => {
		const { engine } = await setup()
		const chapters = await write(engine, [{ op: 'chapters', list: [{ alias: 'tmp:one', title: '一' }] }])
		await write(engine, [feature('A'), feature('B', { chapter: chapters.aliases['tmp:one']! }), feature('C')])
		const titles: string[] = []
		let cursor: string | undefined
		do {
			const page = await semanticOutline(sourceOf(engine), { kinds: ['feature'], limit: 1, ...(cursor ? { cursor } : {}) })
			titles.push(...page.entries.map(entry => entry.title))
			cursor = page.nextCursor
		} while (cursor)
		expect(titles).toEqual(['B', 'A', 'C'])
	})

	// owner 2026-12-19（D477）：D460 之前寫的 Feature 沒有 rank，照 ID 排在同組最前面；放在最後（預設）或有 rank 的成員旁邊只寫新的那一個，
	// 放在沒有 rank 的成員之間或前面時才替需要的那幾個補 rank。
	it('puts Features without a rank (written before D460) first by ID, and writes only the new Feature when it goes after them', async () => {
		const { engine, repo } = await setup()
		const olds: Awaited<ReturnType<typeof createSemanticNode>>[] = []
		for (const title of ['old1', 'old2', 'old3', 'old4']) olds.push(await createSemanticNode(engine, 'feature', { title, summary: title }))
		commitAll(repo, 'pre-D460 Features without rank')
		const made = await write(engine, [feature('new')])
		const created = made.aliases['tmp:new']!
		expect(git(repo, 'status', '--porcelain').trimEnd().split('\n')).toEqual([`?? .specdesk/semantic/features/${created}.json`])
		for (const old of olds) expect((await readSemanticNode(engine, 'feature', old.id))!.revision).toBe(old.revision)
		expect(await outlineTitles(engine)).toEqual(['old1', 'old2', 'old3', 'old4', 'new'])

		// 放在最後一個沒有 rank 的後面、或有 rank 的成員旁邊：一樣只寫新的。
		commitAll(repo, 'new')
		await write(engine, [feature('afterOld4', { }, 'tmp:a4')].map(op => ({ ...op, place: { after: olds[3]!.id } }) as SemanticOperation))
		await write(engine, [{ ...feature('beforeNew', {}, 'tmp:bn'), place: { before: created } } as SemanticOperation])
		expect(git(repo, 'status', '--porcelain').trimEnd().split('\n')).toHaveLength(2)
		expect(git(repo, 'status', '--porcelain')).not.toMatch(/^ ?M/m)
		expect(await outlineTitles(engine)).toEqual(['old1', 'old2', 'old3', 'old4', 'afterOld4', 'beforeNew', 'new'])
	})

	it('creates a Feature after the Features without a rank even while one of them conflicts with the target branch', async () => {
		const { engine } = await setup()
		const a = await createSemanticNode(engine, 'feature', { title: 'a', summary: 'a' })
		await createSemanticNode(engine, 'feature', { title: 'b', summary: 'b' })
		await applySemanticBatch(engine, { operations: [feature('new')] }, { conflicted: new Set([a.id]) })
		expect(await outlineTitles(engine)).toEqual(['a', 'b', 'new'])
		// 要替衝突中的那一個補 rank 才放得進去時，照 D230、D286 拒絕。
		const refused = await refusal(applySemanticBatch(engine, { operations: [{ ...feature('first', {}, 'tmp:first'), place: { first: true } } as SemanticOperation] }, { conflicted: new Set([a.id]) }))
		expect(refused.code).toBe('semantic.rank_conflicted')
	})

	it('gives a rank only to the Features without one that must come after a Feature placed among them', async () => {
		const { engine, repo } = await setup()
		const olds: Awaited<ReturnType<typeof createSemanticNode>>[] = []
		for (const title of ['old1', 'old2', 'old3', 'old4']) olds.push(await createSemanticNode(engine, 'feature', { title, summary: title }))
		commitAll(repo, 'pre-D460 Features without rank')
		const base = git(repo, 'rev-parse', 'HEAD').trim()
		// 放在 old2 和 old3 之間：old3、old4 補 rank，old1、old2 不動。
		const made = await write(engine, [{ ...feature('mid'), place: { after: olds[1]!.id } } as SemanticOperation])
		expect(await outlineTitles(engine)).toEqual(['old1', 'old2', 'mid', 'old3', 'old4'])
		const rankOf = async (id: string) => (await readSemanticNode(engine, 'feature', id))!.data.rank
		expect(await rankOf(olds[0]!.id)).toBeUndefined()
		expect(await rankOf(olds[1]!.id)).toBeUndefined()
		expect(await rankOf(olds[2]!.id)).toEqual(expect.any(String))
		expect(await rankOf(olds[3]!.id)).toEqual(expect.any(String))
		const changed = git(repo, 'status', '--porcelain').trimEnd().split('\n').sort()
		expect(changed).toEqual([` M .specdesk/semantic/features/${olds[2]!.id}.json`, ` M .specdesk/semantic/features/${olds[3]!.id}.json`, `?? .specdesk/semantic/features/${made.aliases['tmp:mid']!}.json`].sort())
		// 變更集的差異：補上 rank 的 old3、old4 前後順序沒變，不算重排（沒有 rank 的排在前面，D477）；只有 mid 是新的。
		commitAll(repo, 'mid')
		const at = (commit: string) => withGitSession({ kind: 'none' }, async session => buildDerivedIndex(await gitTreeSnapshot(session, repo, { commit, workspacePath: '.specdesk' }), PRODUCT_WORKSPACE_INDEX))
		const diff = semanticDiff(await at(base), await at(git(repo, 'rev-parse', 'HEAD').trim()), PRODUCT_IMPACT_POLICY)
		expect(diff.nodes.filter(node => node.reordered || node.movedFrom !== undefined)).toEqual([])
		expect(diff.nodes.filter(node => node.status !== 'unchanged').map(node => [node.id, node.status])).toEqual([[made.aliases['tmp:mid']!, 'added']])
		// 放在最前面：剩下沒有 rank 的都要補。
		await write(engine, [{ ...feature('top'), place: { first: true } } as SemanticOperation])
		expect(await outlineTitles(engine)).toEqual(['top', 'old1', 'old2', 'mid', 'old3', 'old4'])
		expect(await rankOf(olds[0]!.id)).toEqual(expect.any(String))
		expect(await rankOf(olds[1]!.id)).toEqual(expect.any(String))
		// 搬到最前面也照樣排得對。
		await write(engine, [{ op: 'move', id: olds[3]!.id, place: { first: true } }], { [olds[3]!.id]: await revisionOf(engine, olds[3]!.id) })
		expect(await outlineTitles(engine)).toEqual(['old4', 'top', 'old1', 'old2', 'mid', 'old3'])
	})

	it('places a Feature left in a removed chapter in Ungrouped, as it reads (D460 (4))', async () => {
		const { engine } = await setup()
		const chapters = await write(engine, [{ op: 'chapters', list: [{ alias: 'tmp:one', title: 'one' }] }])
		const one = chapters.aliases['tmp:one']!
		const made = await write(engine, [feature('X1', { chapter: one }), feature('X2', { chapter: one }), feature('X3', { chapter: one }), feature('Y')])
		await write(engine, [{ op: 'chapters', list: [], expectedRevision: (await engine.readDocument('chapters'))!.revision }])
		// 拿掉「one」之後 X1–X3 讀成未分章；它們有 rank，和 Y 照 rank 排（兩組各自配發的 rank，交錯的順序不固定）。
		const before = await outlineTitles(engine)
		expect([...before].sort()).toEqual(['X1', 'X2', 'X3', 'Y'])
		const after = (list: readonly string[], anchor: string, title: string) => list.flatMap(item => item === anchor ? [item, title] : [item])
		// 預設放最後：排在整組（包括 X1–X3）的後面。
		await write(engine, [feature('Z')])
		expect(await outlineTitles(engine)).toEqual([...before, 'Z'])
		// 放在 X3 後面：X3 在這一組裡，照樣接受。
		await write(engine, [{ ...feature('W'), place: { after: made.aliases['tmp:X3']! } } as SemanticOperation])
		expect(await outlineTitles(engine)).toEqual(after([...before, 'Z'], 'X3', 'W'))
		const ungrouped = await outlineTitles(engine)
		// 同一批先拿掉章：照這一批的清單算組，那一章的 T1 已經是未分章，放在它後面照樣接受。
		const two = await write(engine, [{ op: 'chapters', list: [{ alias: 'tmp:two', title: 'two' }], expectedRevision: (await engine.readDocument('chapters'))!.revision }, feature('T1', { chapter: 'tmp:two' })])
		await write(engine, [
			{ op: 'chapters', list: [], expectedRevision: (await engine.readDocument('chapters'))!.revision },
			{ ...feature('V'), place: { after: two.aliases['tmp:T1']! } } as SemanticOperation,
		])
		const now = await outlineTitles(engine)
		expect([...now].sort()).toEqual([...ungrouped, 'T1', 'V'].sort())
		expect(now[now.indexOf('T1') + 1]).toBe('V')
	})

	it('keeps chapter and rank out of the digest: moving a Feature makes no referrer affected, and the list is a semantic resource for conflicts and approvals', async () => {
		const { engine, root, repo } = await setup()
		const chapters = await write(engine, [{ op: 'chapters', list: [{ alias: 'tmp:one', title: '一' }] }])
		const made = await write(engine, [feature('A'), { op: 'create', kind: 'story', data: { title: 'S', actor: 'a', goal: 'g', value: 'v', motivates: ['tmp:A'] } }])
		const a = made.aliases['tmp:A']!
		commitAll(repo, 'base')
		const base = git(repo, 'rev-parse', 'HEAD').trim()
		await write(engine, [{ op: 'move', id: a, chapter: chapters.aliases['tmp:one']! }], { [a]: await revisionOf(engine, a) })
		commitAll(repo, 'move')
		const head = git(repo, 'rev-parse', 'HEAD').trim()
		expect(JSON.parse(await readFile(join(root, `semantic/features/${a}.json`), 'utf8')).chapter).toBe(chapters.aliases['tmp:one'])
		const at = (commit: string) => withGitSession({ kind: 'none' }, async session => buildDerivedIndex(await gitTreeSnapshot(session, repo, { commit, workspacePath: '.specdesk' }), PRODUCT_WORKSPACE_INDEX))
		const before = await at(base)
		const after = await at(head)
		const diff = semanticDiff(before, after, PRODUCT_IMPACT_POLICY)
		expect(diff.nodes.filter(node => node.affectsReferrers)).toEqual([])
		expect(computeImpact(after, new Set([a]), PRODUCT_IMPACT_POLICY, new Set(diff.nodes.map(node => node.id)), before).filter(item => item.id !== a)).toHaveLength(1)
		expect(computeImpact(after, new Set(diff.nodes.filter(node => node.affectsReferrers).map(node => node.id)), PRODUCT_IMPACT_POLICY, new Set(diff.nodes.map(node => node.id)), before)).toEqual([])
		expect(engine.classifyResourcePath(CHAPTERS_PATH)).toEqual({ kind: 'chapters', key: 'chapters' })
		expect(categoryOfResource('chapters')).toBe('semantic')
		// 搬章比照 Rule 列在 diff 裡（owner 2026-12-19「比照 Rule 列出來」，D477）：從未分章搬來的 movedFrom 是 null。
		expect(diff.nodes.map(node => [node.id, node.status, node.movedFrom, node.parent, node.reordered])).toEqual([[a, 'unchanged', null, chapters.aliases['tmp:one'], false]])
	})

	// review 的 probe3：只改章的清單、搬章和重排，get_changes 也要看得到。
	it('carries the base title of a removed chapter, so a Feature moved out of it can name it', async () => {
		const { engine, repo } = await setup()
		const chapters = await write(engine, [{ op: 'chapters', list: [{ alias: 'tmp:one', title: '出貨' }, { alias: 'tmp:two', title: '退貨' }] }])
		const one = chapters.aliases['tmp:one']!
		const made = await write(engine, [feature('A', { chapter: one })])
		const a = made.aliases['tmp:A']!
		commitAll(repo, 'base')
		const base = git(repo, 'rev-parse', 'HEAD').trim()
		await write(engine, [{ op: 'move', id: a, chapter: null }], { [a]: await revisionOf(engine, a) })
		await write(engine, [{ op: 'chapters', list: [{ id: chapters.aliases['tmp:two']!, title: '退貨' }], expectedRevision: (await engine.readDocument('chapters'))!.revision }])
		commitAll(repo, 'remove the chapter')
		const at = (commit: string) => withGitSession({ kind: 'none' }, async session => buildDerivedIndex(await gitTreeSnapshot(session, repo, { commit, workspacePath: '.specdesk' }), PRODUCT_WORKSPACE_INDEX))
		const diff = semanticDiff(await at(base), await at(git(repo, 'rev-parse', 'HEAD').trim()), PRODUCT_IMPACT_POLICY)
		expect(diff.nodes.find(node => node.id === a)).toMatchObject({ movedFrom: one })
		expect(diff.nodes.find(node => node.kind === 'chapters')).toMatchObject({ chapterChanges: { added: [], removed: [one], removedTitles: { [one]: '出貨' }, renamed: [], reordered: false } })
	})

	it('lists a Feature moved to another chapter or reordered like a Rule, and the chapter list as an entry of its own', async () => {
		const { engine, repo } = await setup()
		const chapters = await write(engine, [{ op: 'chapters', list: [{ alias: 'tmp:one', title: '一' }, { alias: 'tmp:two', title: '二' }, { alias: 'tmp:three', title: '三' }] }])
		const [one, two, three] = ['tmp:one', 'tmp:two', 'tmp:three'].map(alias => chapters.aliases[alias]!) as [string, string, string]
		const made = await write(engine, [feature('A', { chapter: one }), feature('B', { chapter: one }), feature('C', { chapter: one }), feature('D')])
		const [a, b, c, d] = ['tmp:A', 'tmp:B', 'tmp:C', 'tmp:D'].map(alias => made.aliases[alias]!) as [string, string, string, string]
		commitAll(repo, 'base')
		const base = git(repo, 'rev-parse', 'HEAD').trim()
		// C 搬到 A 前面（重排）；B 搬到「二」；D 從未分章搬到「三」；章：改「一」的名稱、對調「二」和「三」、加「四」。
		await write(engine, [{ op: 'move', id: c, place: { before: a } }], { [c]: await revisionOf(engine, c) })
		await write(engine, [{ op: 'move', id: b, chapter: two }], { [b]: await revisionOf(engine, b) })
		await write(engine, [{ op: 'move', id: d, chapter: three }], { [d]: await revisionOf(engine, d) })
		const listed = await write(engine, [{ op: 'chapters', list: [{ id: one, title: '一（改）' }, { id: three, title: '三' }, { id: two, title: '二' }, { alias: 'tmp:four', title: '四' }], expectedRevision: (await engine.readDocument('chapters'))!.revision }])
		commitAll(repo, 'move and reorder')
		const head = git(repo, 'rev-parse', 'HEAD').trim()
		const at = (commit: string) => withGitSession({ kind: 'none' }, async session => buildDerivedIndex(await gitTreeSnapshot(session, repo, { commit, workspacePath: '.specdesk' }), PRODUCT_WORKSPACE_INDEX))
		const diff = semanticDiff(await at(base), await at(head), PRODUCT_IMPACT_POLICY)
		const features = diff.nodes.filter(node => node.kind === 'feature').map(node => [node.id, node.status, node.movedFrom, node.reordered, node.affectsReferrers])
		expect(features).toEqual([[b, 'unchanged', one, false, false], [c, 'unchanged', undefined, true, false], [d, 'unchanged', null, false, false]].sort((x, y) => (x[0] as string) < (y[0] as string) ? -1 : 1))
		const list = diff.nodes.find(node => node.kind === 'chapters')
		expect(list).toMatchObject({ id: 'chapters', file: CHAPTERS_PATH, status: 'modified', affectsReferrers: false, chapterChanges: { added: [listed.aliases['tmp:four']], removed: [], renamed: [one], reordered: true } })
		// 搬章、重排、章的清單都不讓引用方受影響。
		expect(diff.nodes.filter(node => node.affectsReferrers)).toEqual([])
		// 只搬章或只重排的 Feature 也不算 D149 的「這個變更集也改到它」（11 §6〔推得：D460、D477〕；Rule 搬到另一個 Feature 才算，見 impact.test.ts）。
		expect([...changedByChangeSet(diff.nodes)].filter(id => [a, b, c, d].includes(id))).toEqual([])
	})
})
