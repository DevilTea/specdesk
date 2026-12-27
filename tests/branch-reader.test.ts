import { rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { FileNativePersistence } from '../src/persistence'
import { gitTreeSnapshot, SnapshotReadError, type WorkspaceSnapshot } from '../src/platform/derived-index/snapshot'
import { withGitSession, type GitSession } from '../src/platform/git/isolated-git'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById, readSemanticNodeByKey, searchSemanticNodes, semanticOutline } from '../src/platform/semantic/reads'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { snapshotReader } from '../src/server/projects/branch-reader'
import { write } from './support/expressions'
import { git } from './support/git'
import { makeStorageProject, NOTES } from './support/storage-project'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'

// 驗收依據：Issue #265（B3 a'）讀內容的工具在長期分支上讀時，讀到的東西和變更集的儲存引擎相同（D84、D230）；PR #281 的 review：在分支上
// 列出一個集合或全部 Asset 時一次批次讀（一個 `git cat-file --batch`），不是每個 ID 各讀一次。
// (1) 集合和 Asset 的 list（含或不含標記刪除的）和儲存引擎在同一個 commit 上列出的完全相同。
// (2) list 只呼叫快照的 read 一次，一次拿全部的路徑。
// 驗收依據：#347 的缺口 64（讀 main 的一個節點約 40 秒：逐個讀的每個檔案各開一個 `git cat-file`）。
// (3) 讀取工具用到的讀法（節點、名稱、搜尋、大綱）開的 git 行程數不隨檔案數成長。
// (4) 逐個讀的結果和儲存引擎逐個讀的相同：標記刪除的、不存在的、讀不懂的（錯誤代碼和訊息）、不是一般檔案的；讀的時候分支往前走，讀到的還是
//     開始讀的那個 commit。
// (5) 一個檔案的 Git 物件壞掉，只有讀它的時候失敗。
// (6) 資料夾很大時分批讀，一批不超過上限，每個檔案都讀得到；只讀一個檔案時不讀別的。

const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1])

describe('the branch reader over a Git snapshot (Issue #265)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	const cleanup: string[] = []
	afterEach(async () => {
		await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	})

	it('lists a collection and the Assets the way the storage engine does, with one batch read each', async () => {
		const project = await makeStorageProject(cleanup)
		const engine = project.open(project.repo)
		const notes = engine.collection(NOTES.kind)
		const created = []
		for (let index = 0; index < 5; index++) created.push(await notes.create({ title: `note ${index}` }))
		await notes.delete({ id: created[1]!.id, expectedRevision: created[1]!.revision })
		const assets = []
		for (let index = 0; index < 3; index++) assets.push(await engine.assets.create({ name: `a${index}.png`, mediaType: 'image/png', content: Buffer.concat([PNG, Buffer.from([index])]) }))
		await engine.assets.delete({ id: assets[0]!.id, expectedRevision: assets[0]!.revision })
		git(project.repo, 'add', '-A')
		git(project.repo, 'commit', '-q', '-m', 'content')
		const commit = git(project.repo, 'rev-parse', 'HEAD').trim()

		await withGitSession({ kind: 'none' }, async (session) => {
			const snapshot = await gitTreeSnapshot(session, project.repo, { commit, workspacePath: '.specdesk' })
			const reads: (readonly string[])[] = []
			const counted: WorkspaceSnapshot = { ...snapshot, read: async (paths) => {
				reads.push(paths)
				return snapshot.read(paths)
			} }
			const reader = snapshotReader(counted, { projectId: 'p', source: { branch: 'main' }, commit: 'c' }, [NOTES], async () => { throw new Error('not used') })

			expect(await reader.collection(NOTES.kind).list()).toEqual(await notes.list())
			expect(reads).toHaveLength(1)
			expect(reads[0]).toHaveLength(5)
			reads.length = 0
			expect(await reader.collection(NOTES.kind).list({ includeDeleted: true })).toEqual(await notes.list({ includeDeleted: true }))
			expect(reads).toHaveLength(1)

			reads.length = 0
			expect(await reader.assets.list()).toEqual(await engine.assets.list())
			expect(reads).toHaveLength(1)
			expect(reads[0]).toHaveLength(3)
			reads.length = 0
			expect(await reader.assets.list({ includeDeleted: true })).toEqual(await engine.assets.list({ includeDeleted: true }))
			expect(reads).toHaveLength(1)
		})
	})

	const notUsed = async () => { throw new Error('not used') }
	const origin = { projectId: 'p', source: { branch: 'main' }, commit: 'c' }

	/** 只數 `git cat-file`，照樣執行。 */
	function counting(session: GitSession): Readonly<{ session: GitSession; reads: () => number }> {
		let reads = 0
		return {
			session: { ...session, run: (args, options) => {
				if (args[0] === 'cat-file') reads++
				return session.run(args, options)
			} },
			reads: () => reads,
		}
	}

	/** `size` 個 Feature，每個有一條有公式的 Rule、一個名詞和一個 Scenario。 */
	async function specification(engine: FileNativePersistence, size: number): Promise<Readonly<Record<string, string>>> {
		const operations: SemanticOperation[] = []
		for (let index = 0; index < size; index++) {
			operations.push(
				{ op: 'create', kind: 'noun', alias: `tmp:n${index}`, data: { key: `amount${index}`, title: `金額 ${index}`, definition: '一筆金額。', type: { type: 'integer' } } },
				{ op: 'create', kind: 'feature', alias: `tmp:f${index}`, data: { title: `功能 ${index}`, summary: '說明。' } },
				{ op: 'create', kind: 'rule', alias: `tmp:r${index}`, data: { parent: `tmp:f${index}`, statement: `{{ref:amount${index}}} 要加倍。`, expression: { formulas: { [`double${index}`]: { title: '加倍', type: { type: 'integer' }, expression: { op: 'add', args: [{ noun: `amount${index}` }, { noun: `amount${index}` }] } } } } } },
				{ op: 'create', kind: 'scenario', alias: `tmp:s${index}`, data: { title: `加倍 ${index}`, when: ['送出'], then: ['加倍'], demonstrates: [`tmp:r${index}`] } },
			)
		}
		const { aliases } = await write(engine, operations)
		return Object.fromEntries(Object.entries(aliases).map(([alias, id]) => [alias.slice(4), id]))
	}

	it('starts as many git processes for a large specification as for a small one (#347)', async () => {
		const counts: Record<string, number>[] = []
		for (const size of [3, 12]) {
			const project = await makeStorageProject(cleanup)
			const engine = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
			const ids = await specification(engine, size)
			git(project.repo, 'add', '-A')
			git(project.repo, 'commit', '-q', '-m', 'content')
			const commit = git(project.repo, 'rev-parse', 'HEAD').trim()
			const found: Record<string, number> = {}
			await withGitSession({ kind: 'none' }, async (session) => {
				const reads = {
					rule: (source: Parameters<typeof readSemanticNodeById>[0]) => readSemanticNodeById(source, ids.r1!),
					feature: (source: Parameters<typeof readSemanticNodeById>[0]) => readSemanticNodeById(source, ids.f1!),
					// 沒有快取的名稱表要讀全部定義名稱的檔案；有快取時還要讀每條 Rule 的 Feature。
					key: (source: Parameters<typeof readSemanticNodeById>[0]) => readSemanticNodeByKey(source, 'double1'),
					keyAgain: (source: Parameters<typeof readSemanticNodeById>[0]) => readSemanticNodeByKey(source, 'amount1'),
					search: (source: Parameters<typeof readSemanticNodeById>[0]) => searchSemanticNodes(source, { query: '加倍' }),
					outline: (source: Parameters<typeof readSemanticNodeById>[0]) => semanticOutline(source, {}),
				}
				clearNameCache()
				for (const [name, read] of Object.entries(reads)) {
					const counted = counting(session)
					const snapshot = await gitTreeSnapshot(counted.session, project.repo, { commit, workspacePath: '.specdesk' })
					const result = await snapshotReader(snapshot, origin, PRODUCT_RESOURCE_COLLECTIONS, notUsed).snapshot(read)
					expect(result, name).toEqual(await read(engine))
					found[name] = counted.reads()
				}
			})
			counts.push(found)
		}
		expect(counts[1]).toEqual(counts[0])
		// 每個資料夾最多兩個：第一次只讀要的那一個，之後一次讀一批。
		for (const [name, count] of Object.entries(counts[1]!)) expect(count, name).toBeLessThanOrEqual(2 * 6)
	})

	it('reads one resource at a time the way the storage engine does, and stays on its commit when the branch moves', async () => {
		const project = await makeStorageProject(cleanup)
		const engine = project.open(project.repo)
		const notes = engine.collection(NOTES.kind)
		const ids: string[] = []
		for (let index = 0; index < 6; index++) ids.push((await notes.create({ title: `note ${index}` })).id)
		await notes.delete({ id: ids[1]!, expectedRevision: (await notes.read(ids[1]!))!.revision })
		await writeFile(join(project.repo, '.specdesk/notes', `${ids[2]}.json`), '{ not json')
		const newId = createUuidV7Generator()
		const [missing, linked] = [newId(), newId()]
		const outcome = async (read: () => Promise<unknown>) => {
			try { return { value: await read() } }
			catch (error) { return { name: (error as Error).name, code: (error as { code?: unknown }).code, message: (error as Error).message } }
		}
		const expected = new Map<string, unknown>()
		for (const id of [...ids, missing, 'not-an-id']) expected.set(id, await outcome(() => notes.read(id)))
		expect(expected.get(ids[2]!)).toMatchObject({ code: expect.stringMatching(/^persistence\./u) })
		expect(expected.get(missing)).toEqual({ value: undefined })
		await symlink(`${ids[0]}.json`, join(project.repo, '.specdesk/notes', `${linked}.json`))
		git(project.repo, 'add', '-A')
		git(project.repo, 'commit', '-q', '-m', 'content')
		const commit = git(project.repo, 'rev-parse', 'HEAD').trim()

		await withGitSession({ kind: 'none' }, async (session) => {
			const open = async () => snapshotReader(await gitTreeSnapshot(session, project.repo, { commit, workspacePath: '.specdesk' }), origin, [NOTES], notUsed)
			const reader = await open()
			expect(await outcome(() => reader.collection(NOTES.kind).read(ids[0]!))).toEqual(expected.get(ids[0]!))
			// 讀到一半，分支上改了一個、刪了一個檔案。
			await notes.update({ id: ids[3]!, expectedRevision: (await notes.read(ids[3]!))!.revision, data: { title: 'changed' } })
			await rm(join(project.repo, '.specdesk/notes', `${ids[4]}.json`))
			git(project.repo, 'add', '-A')
			git(project.repo, 'commit', '-q', '-m', 'later')
			for (const [id, result] of expected) expect(await outcome(() => reader.collection(NOTES.kind).read(id)), id).toEqual(result)
			// 符號連結不是一般檔案，當成不存在（檔頭）。
			expect(await reader.collection(NOTES.kind).read(linked)).toBeUndefined()
			expect(await reader.collection(NOTES.kind).ids()).toEqual(ids)
			// 同時讀的結果一樣。
			const together = await open()
			expect(await Promise.all([...expected.keys()].map(id => outcome(() => together.collection(NOTES.kind).read(id))))).toEqual([...expected.values()])
		})
	})

	it('fails only the read of a file whose Git object is broken, not the reads of the files next to it', async () => {
		const project = await makeStorageProject(cleanup)
		const notes = project.open(project.repo).collection(NOTES.kind)
		const ids: string[] = []
		for (let index = 0; index < 4; index++) ids.push((await notes.create({ title: `note ${index}` })).id)
		git(project.repo, 'add', '-A')
		git(project.repo, 'commit', '-q', '-m', 'content')
		const oid = git(project.repo, 'rev-parse', `HEAD:.specdesk/notes/${ids[2]}.json`).trim()

		await withGitSession({ kind: 'none' }, async (session) => {
			// 列 tree 要物件的大小，所以先列好，再弄壞。
			const open = () => gitTreeSnapshot(session, project.repo, { commit: git(project.repo, 'rev-parse', 'HEAD').trim(), workspacePath: '.specdesk' })
			const [one, two] = [await open(), await open()]
			await rm(join(project.repo, '.git/objects', oid.slice(0, 2), oid.slice(2)))
			const inOrder = snapshotReader(one, origin, [NOTES], notUsed).collection(NOTES.kind)
			await inOrder.ids()
			for (const id of ids) {
				if (id === ids[2]) await expect(inOrder.read(id)).rejects.toThrow(SnapshotReadError)
				else expect(await inOrder.read(id)).toEqual(await notes.read(id))
			}
			const together = snapshotReader(two, origin, [NOTES], notUsed).collection(NOTES.kind)
			const results = await Promise.allSettled(ids.map(id => together.read(id)))
			expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled', 'rejected', 'fulfilled'])
		})
	})

	it('reads a large folder in bounded batches, and a single file alone', async () => {
		const newId = createUuidV7Generator()
		const ids = Array.from({ length: 12 }, () => newId())
		const MIB = 1024 * 1024
		// 只宣告大小（每個 5 MiB），內容很小；最後一個大到讀不到（`snapshot.ts` 的上限），快照不給它的內容。
		const sizes = new Map(ids.map((id, index) => [`notes/${id}.json`, index === 11 ? 40 * MIB : 5 * MIB]))
		const reads: (readonly string[])[] = []
		const snapshot: WorkspaceSnapshot = {
			list: async () => [...sizes].map(([path, size]) => ({ path, regular: true, size, stamp: path })),
			read: async (paths) => {
				reads.push(paths)
				return new Map(paths.filter(path => sizes.get(path)! <= 32 * MIB).map(path => [path, Buffer.from(JSON.stringify({ id: path.slice('notes/'.length, -'.json'.length), title: 'x' }))]))
			},
			digests: notUsed,
		}
		const single = snapshotReader(snapshot, origin, [NOTES], notUsed)
		expect((await single.collection(NOTES.kind).read(ids[3]!))?.id).toBe(ids[3])
		expect(reads).toEqual([[`notes/${ids[3]}.json`]])

		reads.length = 0
		const each = snapshotReader(snapshot, origin, [NOTES], notUsed).collection(NOTES.kind)
		for (const id of await each.ids()) expect((await each.read(id))?.id).toBe(id === ids[11] ? undefined : id)
		expect(reads.map(paths => paths.length)).toEqual([3, 3, 3, 2, 1])
		expect(reads.flat()).toEqual([...sizes.keys()])

		// 不知道大小的（Git 物件不見）單獨讀，不會讓一批沒有上限。
		reads.length = 0
		sizes.set(`notes/${ids[1]}.json`, Number.NaN)
		const unknown = snapshotReader(snapshot, origin, [NOTES], notUsed).collection(NOTES.kind)
		for (const id of await unknown.ids()) await unknown.read(id)
		expect(reads.map(paths => paths.length)).toEqual([1, 1, 3, 3, 3, 1])
	})

	it('shares one batch between reads at the same time, and stops reading ahead when a large folder is not read in order', async () => {
		const newId = createUuidV7Generator()
		const ids = Array.from({ length: 40 }, () => newId())
		const folder = (size: number) => {
			const reads: number[] = []
			const snapshot: WorkspaceSnapshot = {
				list: async () => ids.map(id => ({ path: `notes/${id}.json`, regular: true, size, stamp: id })),
				read: async (paths) => {
					reads.push(paths.length)
					await new Promise(resolve => setImmediate(resolve))
					return new Map(paths.map(path => [path, Buffer.from(JSON.stringify({ id: path.slice('notes/'.length, -'.json'.length), title: 'x' }))]))
				},
				digests: notUsed,
			}
			return { reads, notes: snapshotReader(snapshot, origin, [NOTES], notUsed).collection(NOTES.kind) }
		}
		const small = folder(1024)
		// 第一個只讀自己，其他的等它讀完，發現沒有要的，再共用下一批。
		expect((await Promise.all(ids.map(id => small.notes.read(id)))).map(note => note?.id)).toEqual(ids)
		expect(small.reads).toEqual([1, 40])

		// 每個 4 MiB，一批 4 個。倒著讀時每一批只用得到一個：預讀到資料夾的 2 倍（80 個）之後逐個讀。
		const large = folder(4 * 1024 * 1024)
		await large.notes.ids()
		for (const id of ids.toReversed()) expect((await large.notes.read(id))?.id).toBe(id)
		expect(large.reads.reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(2 * 40 + 4 + 40)
		expect(large.reads.at(-1)).toBe(1)
	})
})
