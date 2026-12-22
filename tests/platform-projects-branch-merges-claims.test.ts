import { describe, expect, it, vi } from 'vitest'

import type { BranchMergeError } from '../src/platform/change-sets/branch-merges'
import { applySemanticBatch } from '../src/platform/semantic/batch'
import { claimOwners, releaseClaims } from '../src/platform/semantic/claim-runner'
import { branchMergeOwnersOf } from '../src/server/projects/branch-merges'
import { projectErrorReply } from '../src/server/project-error-body'
import { CLI, GIT_HEAVY_MS, RELEASE, remoteHead, useBranchMergesSuite } from './support/branch-merges-suite'
import { holdClaims } from './support/claims'
import { TEST_DATABASE_KINDS } from './support/database'
import { useSlicedClaims } from './support/expressions'

// 分支合併影響到的主張還沒有結果時不合併，也不等（D499，組 0a-2）；和變更集的 merge 相同，見 platform-projects-checks-pending.test.ts。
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
	const { state, harness, changeOn, refusal, auditOf } = useBranchMergesSuite(kind)

	it('answers without waiting while a claim it affects has no result, holds no lock, and merges when it is done', async () => {
		const h = await harness()
		const role = (await state().projects.listRoles(h.projectId, CLI)).find(item => item.id === h.settingsRole)!
		await state().projects.updateRole(h.projectId, h.settingsRole, { permissions: [...role.permissions, 'semantic.write', 'semantic.approve'] }, CLI)
		await changeOn(h, RELEASE, async (engine) => {
			await applySemanticBatch(engine, { operations: [
				{ op: 'create', kind: 'noun', data: { key: 'count', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
				{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
				{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '加一。', expression: { formulas: { next: { type: { type: 'integer', min: '0', max: '10' }, expression: { op: 'add', args: [{ noun: 'count' }, { literal: { type: 'integer', value: '1' } }] } } } } } },
			] })
		})
		const before = remoteHead(h.remote, 'main')
		const branches = h.makeBranches({ checksGraceMs: 0 })
		const merge = (using = branches) => using.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		const refused = async (code: string) => vi.waitFor(async () => {
			const error = await refusal(merge()) as BranchMergeError
			expect(error.code).toBe(code)
			return error
		}, { timeout: 20_000 })
		let dead = true
		const dying = holdClaims({ open: true, dies: () => dead })
		try {
			// worker 沒有結果：專用的代碼，再試一次。
			const error = await refused('branch_merge.checks_unavailable')
			expect(error.diagnostics.map(item => item.code)).toEqual(['branch_merge.checks_unavailable', 'validation.check_unavailable'])
			dead = false
			const claims = holdClaims()
			const pending = await refused('branch_merge.checks_pending')
			expect(projectErrorReply(pending)).toMatchObject({ status: 409, body: { code: 'branch_merge.checks_pending', checksPending: { remaining: 1 } } })
			expect((await auditOf(h.projectId)).filter(entry => entry.action.includes('refused'))).toEqual([])
			expect(remoteHead(h.remote, 'main')).toBe(before)
			// 在鎖外面等一下：等的時候 git 鎖拿得到獨占，算完就合併。
			const patient = h.makeBranches({ checksGraceMs: 30_000 })
			const stopped = refusal(merge(patient))
			await new Promise(resolve => setTimeout(resolve, 200))
			h.merges.stopMerges(h.projectId)
			await h.merges.drainMergeQueue(h.projectId)
			// 封存時正在等的馬上停，之後不再推。
			expect(await stopped).toMatchObject({ code: 'branch_merge.stopped' })
			expect(remoteHead(h.remote, 'main')).toBe(before)
			h.merges.resumeMerges(h.projectId)
			expect(claimOwners()).toEqual([`branch-merge:${h.projectId}:${RELEASE} main`])
			releaseClaims(branchMergeOwnersOf(h.projectId))
			expect(claimOwners()).toEqual([])
			const merging = merge(patient)
			await vi.waitFor(() => expect(claims.waiting()).toHaveLength(1), { timeout: 20_000 })
			await h.gitLock.exclusive(h.projectId, async () => {})
			claims.open()
			expect(await merging).toMatchObject({ kind: 'merged' })
			expect(claimOwners()).toEqual([])
			expect(remoteHead(h.remote, 'main')).not.toBe(before)
		}
		finally {
			dying.open()
			useSlicedClaims()
		}
	}, GIT_HEAVY_MS)
})
