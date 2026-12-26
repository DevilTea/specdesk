import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { gitTreeSnapshot, type WorkspaceSnapshot } from '../src/platform/derived-index/snapshot'
import { withGitSession } from '../src/platform/git/isolated-git'
import { snapshotReader } from '../src/server/projects/branch-reader'
import { git } from './support/git'
import { makeStorageProject, NOTES } from './support/storage-project'

// 驗收依據：Issue #265（B3 a'）讀內容的工具在長期分支上讀時，讀到的東西和變更集的儲存引擎相同（D84、D230）；PR #281 的 review：在分支上
// 列出一個集合或全部 Asset 時一次批次讀（一個 `git cat-file --batch`），不是每個 ID 各讀一次。
// (1) 集合和 Asset 的 list（含或不含標記刪除的）和儲存引擎在同一個 commit 上列出的完全相同。
// (2) list 只呼叫快照的 read 一次，一次拿全部的路徑。

const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1])

describe('the branch reader over a Git snapshot (Issue #265)', () => {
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
})
