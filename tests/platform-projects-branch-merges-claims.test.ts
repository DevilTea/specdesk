import { cpSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { claimInSlice } from '../src/platform/semantic/claim-job'
import { ClaimRunError, setClaimExecutor } from '../src/platform/semantic/claim-runner'
import { GIT_HEAVY_MS, pushTo, RELEASE, remoteHead, setModules, useBranchMergesSuite } from './support/branch-merges-suite'
import { TEST_DATABASE_KINDS } from './support/database'
import { copyFormulaWorkspace, useSlicedClaims } from './support/expressions'
import { git, makeDirectoryOutsideGit } from './support/git'

// 分支合併等證明的時候不佔 git 鎖，主張沒有結果時不合併（D499，組 0a-1）。
//
// 來源分支只比目的分支多 commit，所以 Git 的 merge 結果就是來源的 tree；這裡直接給它，不跑 `git merge-tree --write-tree`（要 git 2.38 以上），其他都是真的。
vi.mock('../src/platform/git/branch-merge', async (original) => {
	const actual = await original<typeof import('../src/platform/git/branch-merge')>()
	const gitMergeTree: typeof actual.gitMergeTree = async (session, cwd, _target, source) => {
		const tree = await session.run(['rev-parse', '--verify', `${source}^{tree}`], { cwd })
		if (!tree.ok) throw new Error(tree.stderr)
		return { tree: tree.stdout.trim(), conflicted: [] }
	}
	return { ...actual, gitMergeTree }
})
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('the claims of a branch merge on %s', (kind) => {
	const { harness, changeOn, cleanups } = useBranchMergesSuite(kind)

	it('checks the claims without holding the git lock, and does not merge without a result', async () => {
		const h = await harness()
		const source = await makeDirectoryOutsideGit('specdesk-formula-')
		cleanups.push(() => rm(source, { recursive: true, force: true }))
		await copyFormulaWorkspace(source)
		pushTo(h.remote, 'main', workTree => cpSync(source, join(workTree, '.specdesk/semantic'), { recursive: true }), 'a Rule with a formula')
		git(h.remote.workTree, 'fetch', '-q', 'origin')
		git(h.remote.workTree, 'push', '-q', '--force', 'origin', `origin/main:refs/heads/${RELEASE}`)
		await h.fetcher.fetchNow(h.projectId)
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const before = remoteHead(h.remote, 'main')
		// 來源分支的內容在上一步 merge 時驗證過、留在快取裡；清掉才要重新算。
		clearDerivedIndexCache()
		try {
			setClaimExecutor(async () => { throw new ClaimRunError('the check worker stopped') })
			await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).rejects.toBeInstanceOf(ClaimRunError)
			expect(remoteHead(h.remote, 'main')).toBe(before)
			let release: (() => void) | undefined
			setClaimExecutor(async (job) => {
				await new Promise<void>((resolve) => { release = resolve })
				return claimInSlice(job)
			})
			const merging = h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
			await vi.waitFor(() => expect(release).toBeDefined(), { timeout: 30_000 })
			// 重新 clone 要的獨占拿得到。
			await h.gitLock.exclusive(h.projectId, async () => {})
			expect(remoteHead(h.remote, 'main')).toBe(before)
			release!()
			expect(await merging).toMatchObject({ kind: 'merged' })
			expect(remoteHead(h.remote, 'main')).not.toBe(before)
		}
		finally { useSlicedClaims() }
	}, GIT_HEAVY_MS)
})
