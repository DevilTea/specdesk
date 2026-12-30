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
import { createSemanticNode, readSemanticNode, rulesOf, type SemanticSource } from '../src/platform/semantic/nodes'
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
//   `update` 保留兩者，`data` 帶不同的 `chapter` 拒絕（比照 Rule 的 `parent`）；呼叫端不寫 `rank`（D460 (4)、(5)）。存著的 Feature 沒有合法的
//   `rank` 時，`update` 由工具配發、放在同組最後（#398 review）。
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

	// `rank` 必填（D460；D477 (1) 的暫時相容 2026-12-29 移除，spec-migration-record §4.8）：呼叫端不寫，每一條建立的路徑都由工具配發。
	it('gives every new Feature a rank after the live ones, in a batch and in a single write', async () => {
		const { engine } = await setup()
		const chapters = await write(engine, [{ op: 'chapters', list: [{ alias: 'tmp:one', title: '一' }] }])
		const one = chapters.aliases['tmp:one']!
		await createSemanticNode(engine, 'feature', { title: 'single1', summary: 's' })
		await write(engine, [feature('batch1'), feature('inOne', { chapter: one })])
		await createSemanticNode(engine, 'feature', { title: 'single2', summary: 's' })
		await createSemanticNode(engine, 'feature', { title: 'single3', summary: 's', chapter: one })
		await write(engine, [feature('batch2')])
		expect(await outlineTitles(engine)).toEqual(['inOne', 'single3', 'single1', 'batch1', 'single2', 'batch2'])
		expect(await validate(engine)).toEqual([])
		for (const id of await engine.collection('feature').ids()) expect((await readSemanticNode(engine, 'feature', id))!.data.rank).toEqual(expect.any(String))
	})

	it('reports a stored Feature without a rank, or with one that is not an order key, as an error; a move repairs it', async () => {
		const { engine, root } = await setup()
		const made = await write(engine, [feature('A'), feature('B'), feature('C')])
		const [a, b] = [made.aliases['tmp:A']!, made.aliases['tmp:B']!]
		const strip = async (id: string, rank?: string) => {
			const path = join(root, `semantic/features/${id}.json`)
			const { rank: _rank, ...data } = JSON.parse(await readFile(path, 'utf8')) as JsonObject
			void _rank
			await writeFile(path, resourceJsonBytes({ ...data, ...(rank === undefined ? {} : { rank }) }))
		}
		await strip(a)
		await strip(b, '!')
		const errors = async () => (await validate(engine)).map(item => [item.level, item.code, item.file, item.path])
		expect(await errors()).toEqual(expect.arrayContaining([
			['error', 'semantic.required', `semantic/features/${a}.json`, '/rank'],
			['error', 'semantic.invalid_value', `semantic/features/${b}.json`, '/rank'],
		]))
		expect(await errors()).toHaveLength(2)
		// 沒有合法的排序鍵的排在最後，和 Rule 相同，不再排在最前面。
		expect(await outlineTitles(engine)).toEqual(['C', 'A', 'B'])
		await write(engine, [{ op: 'move', id: a, place: { first: true } }, { op: 'move', id: b, place: { after: a } }], { [a]: await revisionOf(engine, a), [b]: await revisionOf(engine, b) })
		expect(await outlineTitles(engine)).toEqual(['A', 'B', 'C'])
		expect(await errors()).toEqual([])
	})

	/** 繞過服務改寫存著的節點：`change` 改它的內容（拿掉 `rank`、加上舊的 `mainScenario`…）。 */
	async function edit(root: string, directory: 'features' | 'rules', id: string, change: (data: Record<string, unknown>) => void): Promise<void> {
		const path = join(root, `semantic/${directory}/${id}.json`)
		const data = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
		change(data)
		await writeFile(path, resourceJsonBytes(data as JsonObject))
	}
	const strip = (data: Record<string, unknown>) => { delete data.rank }
	/** D460 之前寫、沒有搬過的 Feature：沒有 `rank`，還帶著 `mainScenario`。 */
	const old = (data: Record<string, unknown>) => {
		delete data.rank
		data.mainScenario = '01936b3e-7d2a-7c4e-8f00-000000000001'
	}
	const rankOf = async (engine: FileNativePersistence, id: string) => (await readSemanticNode(engine, 'feature', id))!.data.rank

	it('repairs a Feature that has neither a rank nor valid fields with one update: the tool assigns the rank, last in its chapter; the caller still cannot give one', async () => {
		const { engine, root } = await setup()
		const chapters = await write(engine, [{ op: 'chapters', list: [{ alias: 'tmp:one', title: '一' }] }])
		const one = chapters.aliases['tmp:one']!
		const made = await write(engine, [feature('X', { chapter: one }), feature('A', { chapter: one }), feature('B', { chapter: one }), feature('Other')])
		const x = made.aliases['tmp:X']!
		await edit(root, 'features', x, old)
		const revision = { [x]: await revisionOf(engine, x) }
		const refusedRank = await refusal(write(engine, [{ op: 'update', id: x, data: { title: 'X', summary: '改', rank: 'a9' } }], revision))
		expect(refusedRank.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.position_changed', path: '/operations/0/data/rank' })])
		const written = await write(engine, [{ op: 'update', id: x, data: { title: 'X', summary: '改' } }], revision)
		expect(written.resources.map(item => item.id)).toEqual([x])
		expect(await validate(engine)).toEqual([])
		expect(await outlineTitles(engine)).toEqual(['A', 'B', 'X', 'Other'])
		// 存著的 rank 合法時不變：update 不會搬動它。
		const a = made.aliases['tmp:A']!
		const before = await rankOf(engine, a)
		await write(engine, [{ op: 'update', id: a, data: { title: 'A', summary: '改' } }], { [a]: await revisionOf(engine, a) })
		expect(await rankOf(engine, a)).toBe(before)
		// 格式不對的 rank 也一樣；讀到的內容原樣寫回時照樣接受。
		await edit(root, 'features', a, (data) => { data.rank = '!' })
		await write(engine, [{ op: 'update', id: a, data: { title: 'A', summary: '改', chapter: one, rank: '!' } }], { [a]: await revisionOf(engine, a) })
		expect(await validate(engine)).toEqual([])
		expect(await outlineTitles(engine)).toEqual(['B', 'X', 'A', 'Other'])
	})

	it('refuses to assign the missing rank while another Feature it would have to rewrite conflicts with the target branch (D230, D286)', async () => {
		const { engine, root } = await setup()
		const made = await write(engine, [feature('A'), feature('P'), feature('Q')])
		const [p, q] = [made.aliases['tmp:P']!, made.aliases['tmp:Q']!]
		for (const id of [p, q]) await edit(root, 'features', id, strip)
		const repair = { operations: [{ op: 'update', id: q, data: { title: 'Q', summary: '改' } } as SemanticOperation], expectedRevisions: { [q]: await revisionOf(engine, q) } }
		expect((await refusal(applySemanticBatch(engine, repair, { conflicted: new Set([p]) }))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.rank_conflicted', message: expect.stringContaining(p) })])
		expect(await rankOf(engine, q)).toBeUndefined()
		// 衝突解決之後就配得到。
		await applySemanticBatch(engine, repair, {})
		expect(await validate(engine)).toEqual([])
		expect(await outlineTitles(engine)).toEqual(['A', 'P', 'Q'])
	})

	it('repairs several such Features one by one or in one batch, whatever state the others are in, and never writes the ones it was not asked to fix', async () => {
		for (const together of [false, true]) {
			const { engine, root } = await setup()
			const titles = ['A', 'P', 'Q', 'R']
			const made = await write(engine, titles.map(title => feature(title)))
			const id = (title: string) => made.aliases[`tmp:${title}`]!
			for (const title of ['P', 'Q', 'R']) await edit(root, 'features', id(title), old)
			const bytes = (title: string) => readFile(join(root, `semantic/features/${id(title)}.json`), 'utf8')
			const [p, r] = [await bytes('P'), await bytes('R')]
			const update = (title: string): SemanticOperation => ({ op: 'update', id: id(title), data: { title, summary: '修好' } })
			if (together) await write(engine, ['Q', 'R', 'P'].map(update), Object.fromEntries(await Promise.all(['P', 'Q', 'R'].map(async title => [id(title), await revisionOf(engine, id(title))]))))
			else {
				await write(engine, [update('Q')], { [id('Q')]: await revisionOf(engine, id('Q')) })
				// 還沒修的還是沒有 rank、排在最後，內容一個位元組都沒動。
				expect(await outlineTitles(engine)).toEqual(['A', 'Q', 'P', 'R'])
				expect([await bytes('P'), await bytes('R')]).toEqual([p, r])
				for (const title of ['R', 'P']) await write(engine, [update(title)], { [id(title)]: await revisionOf(engine, id(title)) })
			}
			expect(await validate(engine), String(together)).toEqual([])
			expect(await outlineTitles(engine), String(together)).toEqual(['A', 'Q', 'R', 'P'])
		}
	})

	// 鄰居沒有 `rank`：不能當成沒有鄰居（那樣會配到整組最前面的鍵，回報成功、位置卻錯）。Rule 走同一段程式。
	describe.each(['feature', 'rule'] as const)('placing a %s next to one without a rank', (kind) => {
		const directory = kind === 'feature' ? 'features' as const : 'rules' as const
		async function group(titles: readonly string[]) {
			const { engine, root } = await setup()
			const holder = kind === 'rule' ? (await write(engine, [feature('Holder')])).aliases['tmp:Holder']! : undefined
			const node = (title: string, place?: unknown): SemanticOperation => ({ op: 'create', kind, alias: `tmp:${title}`, data: kind === 'feature' ? { title, summary: title } : { parent: holder!, statement: title }, ...(place === undefined ? {} : { place }) } as SemanticOperation)
			const ids = new Map<string, string>()
			const add = async (operations: readonly SemanticOperation[]) => { for (const [alias, id] of Object.entries((await write(engine, operations)).aliases)) ids.set(alias.slice(4), id) }
			await add(titles.map(title => node(title)))
			const id = (title: string) => ids.get(title)!
			const nameOf = (found: string) => [...ids].find(([, value]) => value === found)![0]
			const order = async () => kind === 'feature' ? outlineTitles(engine) : (await rulesOf(engine, holder!)).map(rule => nameOf(rule.id))
			const revision = async (title: string) => ({ [id(title)]: (await engine.collection(kind).read(id(title)))!.revision as string })
			const move = async (title: string, place: unknown) => write(engine, [{ op: 'move', id: id(title), place } as SemanticOperation], await revision(title))
			const break_ = (title: string, change: (data: Record<string, unknown>) => void) => edit(root, directory, id(title), change)
			const errors = async () => (await validate(engine)).filter(item => item.level === 'error').map(item => item.file)
			return { engine, root, node, add, id, order, move, break_, errors, revision }
		}
		/** 內容本身不合法：多一個不認得的欄位。 */
		const broken = (data: Record<string, unknown>) => { data.mainScenario = 'x' }

		it('puts a new one and moved ones where they were asked to go', async () => {
			const g = await group(['A', 'B', 'C', 'X'])
			await g.break_('X', strip)
			await g.add([g.node('N')])
			expect(await g.order()).toEqual(['A', 'B', 'C', 'X', 'N'])
			await g.move('B', { last: true })
			expect(await g.order()).toEqual(['A', 'C', 'X', 'N', 'B'])
			await g.move('A', { after: g.id('X') })
			expect(await g.order()).toEqual(['C', 'X', 'A', 'N', 'B'])
			expect(await g.errors()).toEqual([])
		})

		it('places before and after one without a rank', async () => {
			for (const [place, expected] of [['before', ['A', 'N', 'X', 'Y']], ['after', ['A', 'X', 'N', 'Y']]] as const) {
				const g = await group(['A', 'X', 'Y'])
				await g.break_('X', strip)
				await g.break_('Y', (data) => { data.rank = '!' })
				await g.add([g.node('N', { [place]: g.id('X') })])
				expect(await g.order(), place).toEqual(expected)
				expect(await g.errors(), place).toEqual([])
			}
		})

		it('orders a group in which none has a rank, one move at a time', async () => {
			const g = await group(['A', 'B', 'C', 'D'])
			for (const title of ['A', 'B', 'C', 'D']) await g.break_(title, strip)
			for (const title of ['D', 'B', 'A', 'C']) await g.move(title, { last: true })
			expect(await g.order()).toEqual(['D', 'B', 'A', 'C'])
			expect(await g.errors()).toEqual([])
		})

		it('does not rewrite a neighbour whose content is not valid: it goes around it, and refuses only a place behind one that cannot get a rank', async () => {
			// X 沒有 rank、內容也不合法：最後是排在所有有 rank 的後面，X 留在最後。
			const g = await group(['A', 'B', 'X', 'Y'])
			await g.break_('X', (data) => { strip(data); broken(data) })
			await g.break_('Y', strip)
			const bytes = () => readFile(join(g.root, `semantic/${directory}/${g.id('X')}.json`), 'utf8')
			const before = await bytes()
			await g.add([g.node('N')])
			expect(await g.order()).toEqual(['A', 'B', 'Y', 'N', 'X'])
			await g.add([g.node('M', { before: g.id('X') })])
			expect(await g.order()).toEqual(['A', 'B', 'Y', 'N', 'M', 'X'])
			expect((await refusal(write(g.engine, [g.node('Z', { after: g.id('X') })]))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.invalid_place', path: '/operations/0/place', message: expect.stringContaining(g.id('X')) })])
			expect(await bytes()).toBe(before)
			expect([...new Set(await g.errors())]).toEqual([`semantic/${directory}/${g.id('X')}.json`])
		})

		it('keeps the rank of a neighbour whose content is not valid when the others get new ones, and refuses only when there is no room', async () => {
			const g = await group(['A', 'B', 'C', 'X'])
			await g.break_('A', (data) => { data.rank = 'a5' })
			await g.break_('B', (data) => { data.rank = 'a7'; broken(data) })
			await g.break_('C', (data) => { data.rank = 'a7' })
			await g.break_('X', strip)
			const file = join(g.root, `semantic/${directory}/${g.id('B')}.json`)
			const before = await readFile(file, 'utf8')
			await g.add([g.node('N')])
			expect(await g.order()).toEqual(['A', 'B', 'C', 'X', 'N'])
			// B、C 又同值，而且改得了的只有 C：插在兩個中間時改 C。
			await g.break_('C', (data) => { data.rank = 'a7' })
			await g.add([g.node('M', { after: g.id('B') })])
			expect(await g.order()).toEqual(['A', 'B', 'M', 'C', 'X', 'N'])
			expect(await readFile(file, 'utf8')).toBe(before)
			// 兩個同值的都不能改寫：中間沒有位置。
			await g.break_('C', (data) => { data.rank = 'a7'; broken(data) })
			expect((await refusal(write(g.engine, [g.node('Z', { after: g.id('B') })]))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.invalid_place', path: '/operations/0/place' })])
			await g.add([g.node('Z')])
			expect((await g.order()).at(-1)).toBe('Z')
		})

		it('keeps the order of the others when the same group also has one without a rank that cannot be rewritten', async () => {
			// B、C、D 同值，插在 B 後面要改 B，B 不能改寫，所以整組重新配發；X 沒有 rank 又不能改寫，Y 只是沒有 rank。
			const g = await group(['A', 'B', 'C', 'D', 'X', 'Y'])
			await g.break_('A', (data) => { data.rank = 'a5' })
			await g.break_('B', (data) => { data.rank = 'a7'; broken(data) })
			for (const title of ['C', 'D']) await g.break_(title, (data) => { data.rank = 'a7' })
			await g.break_('X', (data) => { strip(data); broken(data) })
			await g.break_('Y', strip)
			const bytes = () => Promise.all(['A', 'B', 'X'].map(title => readFile(join(g.root, `semantic/${directory}/${g.id(title)}.json`), 'utf8')))
			const before = await bytes()
			expect(await g.order()).toEqual(['A', 'B', 'C', 'D', 'X', 'Y'])
			await g.add([g.node('N', { after: g.id('B') })])
			expect(await g.order()).toEqual(['A', 'B', 'N', 'C', 'D', 'Y', 'X'])
			expect(await bytes()).toEqual(before)
			// 沒有位置時只說擋住的那兩個，不說 X：修好 X 也放不進去。
			await g.break_('N', (data) => { data.rank = 'a7'; broken(data) })
			const refused = (await refusal(write(g.engine, [g.node('Z', { after: g.id('B') })]))).diagnostics
			expect(refused).toEqual([expect.objectContaining({ code: 'semantic.invalid_place', message: expect.stringContaining(g.id('B')) })])
			expect(refused[0]!.message).not.toContain(g.id('X'))
		})

		it('refuses the single write behind one without a rank instead of putting it first', async () => {
			const g = await group(['A', 'X'])
			await g.break_('X', strip)
			const parent = kind === 'rule' ? (await readSemanticNode(g.engine, 'rule', g.id('A')))!.data.parent : undefined
			const single = kind === 'feature' ? createSemanticNode(g.engine, 'feature', { title: 'N', summary: 's' }) : createSemanticNode(g.engine, 'rule', { parent: parent!, statement: [{ text: 'N' }] })
			await expect(single).rejects.toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.rank_exhausted' })] })
		})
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
