import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { BranchMergeStore } from '../src/platform/change-sets/branch-merges'
import { MergeError } from '../src/platform/change-sets/merge'
import { verifyBackupMessage } from '../src/platform/change-sets/signature'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { ProjectService } from '../src/platform/projects/service'
import { DAY_MS, TokenService } from '../src/platform/projects/tokens'
import { SecretKeyring } from '../src/platform/secret-key'
import type { BranchMergeService } from '../src/server/projects/branch-merges'
import { createProjectLifecycle } from '../src/server/projects/lifecycle'
import { TEST_DATABASE_KINDS } from './support/database'
import type { BareRepository } from './support/g0'
import { git } from './support/git'
import { deferred } from './support/storage-project'
import { TEST_NOTE_PATH } from './support/test-resource'
import { CLI, GIT_HEAVY_MS, RELEASE, GIT_FLOW, setModules, renameNote, editNote, pushTo, editJson, remoteHead, parentsOf, messageOf, installHook, type Opened, useBranchMergesSuite } from './support/branch-merges-suite'

// push 被拒絕、封存、和變更集 merge 排隊、合併變更集的備份、長期分支，以及從目的分支歷史拿回資源的判斷
// （criss-cross、octopus）。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('branch merges on %s', (kind) => {
	const { state, account, refusal, quietly, harness, changeOn, auditOf, noteRenamed } = useBranchMergesSuite(kind)
	let database: PlatformDatabase
	let projects: ProjectService
	let branchStore: BranchMergeStore
	let tokens: TokenService
	let keyring: SecretKeyring
	beforeAll(() => {
		({ database, projects, branchStore, tokens, keyring } = state())
	})

	it('answers branch.push_rejected, not failed credentials, when branch protection refuses creating a branch (D24, 23 §5.1 item 5)', async () => {
		const h = await harness()
		// GitLab 對不能建立保護分支的 deploy key 或 token：ref 層級的拒絕（`git push --porcelain` 把它寫到標準輸出）。
		const hook = await installHook(h.remote, { branch: 'release/2.0', reject: 'GitLab: You are not allowed to push code to protected branches on this project.' })
		const refused = await quietly(() => refusal(h.branches.createBranch(h.projectId, { name: 'release/2.0', from: { branch: 'develop' } }, h.admin)))
		expect(refused).toMatchObject({ code: 'branch.push_rejected', failure: 'rejected' })
		expect(hook.attempts()).toBe(1)
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(git(h.remote.path, 'for-each-ref', 'refs/heads/release/2.0').trim()).toBe('')
	}, GIT_HEAVY_MS)

	it('treats a branch merge or branch creation the host refuses for lack of write permission (HTTP 403) as a permission refusal, not as failed credentials; a 401 still is (D227, D119)', async () => {
		const crash = { before: false }
		const h = await harness({ http: true, branchMerges: { afterRecordPending: async () => { if (crash.before) throw new Error('crash before the push') } } })
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const before = remoteHead(h.remote, 'main')
		// GitHub 對沒有寫入權限的 token：通過認證之後回 HTTP 403。
		h.http!.setPushDenied('Permission to team/spec.git denied to specdesk-bot.')
		const refused = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)))
		expect(refused).toMatchObject({ code: 'branch_merge.push_rejected', failure: 'push_denied' })
		expect(refused.message).toContain('D227')
		expect(remoteHead(h.remote, 'main')).toBe(before)
		// 第一次 push 被明確拒絕：確定沒有落地，不留紀錄（23 §5 第 5 點）。
		expect(await branchStore.pending(h.projectId)).toEqual([])
		expect((await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.refused').at(-1)).toMatchObject({ details: { reason: 'push_rejected', failure: 'push_denied' } })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		// 建立長期分支的 push 也一樣。
		expect(await quietly(() => refusal(h.branches.createBranch(h.projectId, { name: 'release/2.0', from: { branch: 'develop' } }, h.admin)))).toMatchObject({ code: 'branch.push_rejected', failure: 'push_denied' })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		// 重推（記下 commit 之後崩潰，再按一次）被拒：只代表這一次沒有成功，紀錄留著，結果不明（23 §5 第 5 點〔推得：D183〕）。
		h.http!.setPushDenied(undefined)
		crash.before = true
		await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).rejects.toThrow('crash before the push')
		const [pending] = await branchStore.pending(h.projectId)
		expect(pending).toBeDefined()
		crash.before = false
		h.http!.setPushDenied('Permission to team/spec.git denied to specdesk-bot.')
		const repushRefused = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)))
		expect(repushRefused).toMatchObject({ code: 'branch_merge.result_unknown', failure: 'push_denied' })
		expect(repushRefused.message).toContain('refused pushing the branch merge to main again')
		expect(repushRefused.message).toContain('D227')
		expect((await branchStore.pending(h.projectId)).map(item => item.mergeCommit)).toEqual([pending!.mergeCommit])
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		// 補上寫入權限之後照常進行（推同一個 commit），不必更新認證。
		h.http!.setPushDenied(undefined)
		expect(await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).toMatchObject({ kind: 'merged', commit: pending!.mergeCommit, recovered: true })
		// token 在 push 時不被接受（401）才是認證失效（D119）。
		await changeOn(h, RELEASE, engine => renameNote(engine, 'After'))
		h.http!.setPushDenied('Invalid username or token.', { status: 401 })
		expect(await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)))).toMatchObject({ code: 'project.credentials_invalid' })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(true)
	}, GIT_HEAVY_MS)

	it('refuses a source that moved since the caller looked, and stops when the project is being archived (D185)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const seen = remoteHead(h.remote, RELEASE)
		pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, 'late.txt'), 'l\n'))
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main', expectedSourceCommit: seen }, h.admin))).toMatchObject({ code: 'branch_merge.source_moved' })
		expect(await refusal(h.branches.merge(h.projectId, { source: '../x', target: 'main' }, h.admin))).toMatchObject({ code: 'branch_merge.invalid_input' })
		h.merges.stopMerges(h.projectId)
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin))).toMatchObject({ code: 'branch_merge.stopped' })
		h.merges.resumeMerges(h.projectId)
	}, GIT_HEAVY_MS)

	it('merges branches in the same process after the project is unarchived (D185)', async () => {
		const h = await harness()
		// 和伺服器 runtime 一樣接起來的封存流程（`runtime.ts` 的 hooks）。
		const lifecycle = createProjectLifecycle({
			projects: async () => projects,
			registry: h.registry,
			dataDirectory: h.home,
			hooks: {
				stopMerges: id => h.merges.stopMerges(id),
				resumeMerges: id => h.merges.resumeMerges(id),
				drainMergeQueue: id => h.merges.drainMergeQueue(id),
				stopFetch: id => h.fetcher.stopFetch(id),
				resumeFetch: id => h.fetcher.resumeFetch(id),
			},
		})
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		await quietly(() => lifecycle.archive(h.projectId, h.admin))
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin))).toMatchObject({ code: 'project.archived' })
		await lifecycle.unarchive(h.projectId, h.admin)
		expect(await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).toMatchObject({ kind: 'merged' })
	}, GIT_HEAVY_MS)

	it('queues a branch merge behind a change set merge into the same target (22 §3, 23 §5 item 6)', async () => {
		const gate = deferred()
		const entered = deferred()
		const queued = deferred()
		const hold = { on: false }
		const h = await harness({ merge: { beforePush: async () => {
			if (!hold.on) return
			entered.resolve()
			await gate.promise
		} }, onQueued: () => queued.resolve() })
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		// develop 上的變更集 merge 停在 push 之前；同時執行 release → develop 的分支合併。
		const opened = await h.service.open(h.projectId, { title: 'on develop', targetBranch: 'develop' }, h.admin)
		const written = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => renameNote(engine, 'Develop') })
		await h.service.markReady(h.projectId, opened.id, h.admin)
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		hold.on = true
		const changeSetMerge = h.merges.merge(h.projectId, opened.id, h.admin)
		await entered.promise
		hold.on = false
		const hook = await installHook(h.remote, { branch: 'develop' })
		const branchMerge = h.branches.merge(h.projectId, { source: RELEASE, target: 'develop' }, h.admin)
		// 分支合併確定已經排在佇列裡（在變更集的 merge 後面），才放行變更集的 push。
		await queued.promise
		gate.resolve()
		const first = await changeSetMerge
		const second = await branchMerge as Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'merged' }>
		expect(second.kind).toBe('merged')
		expect(parentsOf(h.remote, second.commit)[0]).toBe(first.commit)
		// 兩次 push 各一次：分支合併等到變更集的 merge 落地才開始，沒有 non-fast-forward 重試。
		expect(hook.attempts()).toBe(2)
		expect((await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.pending_cleared')).toEqual([])
	}, GIT_HEAVY_MS)

	it('backs up a merge change set with its source, and restores it as a merge change set with its external commits recomputed against the current target (22 §4.1, 23 §5.1, D184)', async () => {
		const h = await harness()
		const first = pushTo(h.remote, RELEASE, workTree => editJson(workTree, 'workspace.json', value => ({ ...value, modules: ['ui'] })))
		const external = pushTo(h.remote, RELEASE, workTree => editNote(workTree, 'Pushed'))
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'change_set' }>
		const id = opened.changeSet.id
		await vi.waitFor(async () => expect(git(h.remote.path, 'for-each-ref', '--format=%(objectname)', `refs/specdesk/change-sets/${id}`).trim()).not.toBe(''), { timeout: 20_000, interval: 50 })
		const backup = git(h.remote.path, 'rev-parse', `refs/specdesk/change-sets/${id}`).trim()
		const body = messageOf(h.remote, backup)
		expect(body).toContain(`\nSpecdesk-Source: ${RELEASE}\nSpecdesk-Source-Commit: ${external}\n`)
		expect(parentsOf(h.remote, backup)).toContain(external)
		const tree = git(h.remote.path, 'rev-parse', `${backup}^{tree}`).trim()
		expect(verifyBackupMessage({ signer: keyring.changeSetBackups, project: h.slug }, body, tree, parentsOf(h.remote, backup))).toBe(true)
		expect(opened.externalCommits.map(item => item.commit)).toEqual([external, first])
		// 之後有人把第一個外部 commit 直接推進 main（fast-forward）：還原時以目前的 main 重新計算，不照備份的 Base。
		git(h.remote.workTree, 'push', '-q', 'origin', `${first}:refs/heads/main`)
		// 資料庫遺失（這個變更集的紀錄不見了），再從備份還原：仍然是合併變更集，外部 commit 照簽章重新找出來。
		await h.service.close()
		await database.db.deleteFrom('change_set_external_commits').where('change_set_id', '=', id).execute()
		await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', id).execute()
		await database.db.deleteFrom('change_set_conflicts').where('change_set_id', '=', id).execute()
		await database.db.deleteFrom('change_sets').where('id', '=', id).execute()
		// 這裡不 fetch：還原自己先 fetch，以遠端目前的 main 計算（本機的遠端追蹤分支還是舊的）。
		expect(git(h.clone, 'rev-parse', 'refs/remotes/origin/main').trim()).not.toBe(first)
		const restored = await quietly(() => h.service.restoreBackup(h.projectId, id, h.admin))
		expect(restored).toMatchObject({ id, kind: 'merge-change-set', source: { branch: RELEASE, commit: external }, draft: true, targetBranch: 'main' })
		expect((await h.service.get(h.projectId, id, h.admin)).externalCommits).toEqual([{ commit: external, paths: [TEST_NOTE_PATH] }])
		await h.service.markReady(h.projectId, id, h.admin)
		await h.approvals.approve(h.projectId, id, { writeSequence: restored.writeSequence, targetGeneration: restored.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		const merged = await h.merges.merge(h.projectId, id, h.admin)
		expect(parentsOf(h.remote, merged.commit)[1]).toBe(external)
	}, GIT_HEAVY_MS)

	it('takes only long-lived branches as change set targets, when opening, retargeting and merging (23 §5.1, D83)', async () => {
		const h = await harness()
		git(h.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/feature/x')
		await h.fetcher.fetchNow(h.projectId)
		expect(await refusal(h.service.open(h.projectId, { title: 'x', targetBranch: 'feature/x' }, h.admin))).toMatchObject({ code: 'change_set.not_long_lived' })
		const opened = await h.service.open(h.projectId, { title: 'release work', targetBranch: RELEASE }, h.admin)
		expect(await refusal(h.service.retarget(h.projectId, opened.id, { targetBranch: 'feature/x' }, h.admin))).toMatchObject({ code: 'change_set.not_long_lived' })
		const written = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['ui']) })
		await h.service.markReady(h.projectId, opened.id, h.admin)
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		// 專案預設分支上的設定把 release/* 拿掉：release/1.0 不再是長期分支（D166），merge 擋下。
		pushTo(h.remote, 'main', workTree => editJson(workTree, 'workspace.json', value => ({ ...value, branches: { ...GIT_FLOW, longLived: ['main', 'develop', 'hotfix/*'] } })))
		await h.fetcher.fetchNow(h.projectId)
		const refused = await refusal(h.merges.merge(h.projectId, opened.id, h.admin)) as MergeError
		expect(refused.diagnostics.map(item => item.code)).toContain('merge.not_long_lived')
	}, GIT_HEAVY_MS)

	it('creates long-lived branches from a long-lived branch or a reachable tag, only with branch.create, and never over an existing branch (23 §5.1 item 5, D83, D180)', async () => {
		const ref: { remote?: BareRepository } = {}
		const h = await harness({ branchMerges: { beforeCreatePush: async (name) => {
			if (name === 'release/2.2' && ref.remote) git(ref.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/release/2.2')
		} } })
		ref.remote = h.remote
		const develop = remoteHead(h.remote, 'develop')
		expect(await h.branches.createBranch(h.projectId, { name: 'release/2.0', from: { branch: 'develop' } }, h.admin)).toEqual({ branch: 'release/2.0', commit: develop })
		expect(remoteHead(h.remote, 'release/2.0')).toBe(develop)
		expect((await auditOf(h.projectId)).filter(event => event.action === 'branch.created')).toMatchObject([{ details: { branch: 'release/2.0', commit: develop, fromBranch: 'develop' } }])
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'release/2.0', from: { branch: 'main' } }, h.admin))).toMatchObject({ code: 'branch.exists' })
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'feature/y', from: { branch: 'main' } }, h.admin))).toMatchObject({ code: 'branch.not_long_lived' })
		git(h.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/feature/x')
		await h.fetcher.fetchNow(h.projectId)
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'hotfix/1', from: { branch: 'feature/x' } }, h.admin))).toMatchObject({ code: 'branch.source_not_long_lived' })
		// tag：annotated tag 剝到 commit；tag 指到不在任何長期分支上的 commit 時拒絕。
		const mainTip = remoteHead(h.remote, 'main')
		git(h.remote.workTree, 'tag', '-a', '-m', 'v1', 'v1.0', mainTip)
		const orphan = pushTo(h.remote, 'feature/x', workTree => writeFileSync(join(workTree, 'x.txt'), 'x\n'))
		git(h.remote.workTree, 'tag', 'only-feature', orphan)
		git(h.remote.workTree, 'push', '-q', 'origin', 'refs/tags/v1.0', 'refs/tags/only-feature')
		expect(await h.branches.createBranch(h.projectId, { name: 'hotfix/1.0.1', from: { tag: 'v1.0' } }, h.admin)).toEqual({ branch: 'hotfix/1.0.1', commit: mainTip })
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'hotfix/x', from: { tag: 'only-feature' } }, h.admin))).toMatchObject({ code: 'branch.tag_unreachable' })
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'hotfix/y', from: { tag: 'nope' } }, h.admin))).toMatchObject({ code: 'branch.source_missing' })
		// 檢查之後、push 之前別人先建立了同名的分支：「必須不存在」的租約擋下，不覆蓋。
		expect(await quietly(() => refusal(h.branches.createBranch(h.projectId, { name: 'release/2.2', from: { branch: 'develop' } }, h.admin)))).toMatchObject({ code: 'branch.exists' })
		expect(remoteHead(h.remote, 'release/2.2')).toBe(mainTip)
		// 權限：branch.create；Agent token 不行。
		const writerRole = (await projects.createRole(h.projectId, { name: 'writer', permissions: ['config.write', 'branch.merge'] }, CLI)).id
		const writer = await account()
		await projects.addMember(h.projectId, { accountId: writer.accountId, roleIds: [writerRole] }, CLI)
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'release/3.0', from: { branch: 'main' } }, writer))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['branch.create'] })
		const agent = await tokens.create(h.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['config.write'] }, h.admin)
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'release/3.0', from: { branch: 'main' } }, { kind: 'account', accountId: h.admin.accountId, via: { tokenId: agent.token.id, projectId: h.projectId, permissions: ['config.write'] } }))).toMatchObject({ code: 'branch_merge.agent_token' })
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'release/3.0', from: { branch: 'main', tag: 'v1.0' } }, h.admin))).toMatchObject({ code: 'branch.invalid_input' })
	}, GIT_HEAVY_MS)

	// ---- 第 2 輪 review（PR #37）的回歸測試 ----

	/** 在遠端的工作目錄組一個 commit：tree 從 `from` 開始，`replace` 的路徑換成另一個 commit 的版本，parent 照給的順序。不移動任何 ref。 */
	function craft(remote: BareRepository, input: Readonly<{ from: string; replace: Readonly<Record<string, string>>; parents: readonly string[]; message: string }>): string {
		const wt = remote.workTree
		git(wt, 'fetch', '-q', 'origin')
		git(wt, 'read-tree', input.from)
		for (const [path, fromCommit] of Object.entries(input.replace)) {
			const [meta] = git(wt, 'ls-tree', fromCommit, '--', path).trim().split('\t')
			const [mode, , oid] = meta!.split(' ')
			git(wt, 'update-index', '--add', '--cacheinfo', `${mode},${oid},${path}`)
		}
		const tree = git(wt, 'write-tree').trim()
		const commit = git(wt, 'commit-tree', tree, ...input.parents.flatMap(parent => ['-p', parent]), '-m', input.message).trim()
		git(wt, 'read-tree', 'HEAD')
		return commit
	}

	it('flags a merge that takes a resource back to a parent from the target history: matching an out-of-range parent counts unless it also matches the merge base (review PROBE A, 23 §5.1)', async () => {
		const h = await harness()
		const initial = remoteHead(h.remote, 'main')
		const d1 = await changeOn(h, 'develop', engine => setModules(engine, ['ui']))
		// M 的 parent 是 develop 目前的 commit（D1）和舊的 commit；workspace.json 取舊的版本，等於把 develop 上核准過的修改改回去。
		const m = craft(h.remote, { from: d1, replace: { '.specdesk/workspace.json': initial }, parents: [d1, initial], message: 'innocent looking merge' })
		git(h.remote.workTree, 'push', '-q', 'origin', `${m}:refs/heads/${RELEASE}`)
		const result = await h.branches.merge(h.projectId, { source: RELEASE, target: 'develop' }, h.admin)
		expect(result).toMatchObject({ kind: 'change_set', externalCommits: [{ commit: m, paths: ['.specdesk/workspace.json'] }] })
		expect((JSON.parse(git(h.remote.path, 'show', 'refs/heads/develop:.specdesk/workspace.json')) as { modules: string[] }).modules).toEqual(['ui'])
	}, GIT_HEAVY_MS)

	it('in a criss-cross history, judges each merge against the merge base of its own parents: a clean merge passes, a revert to a target parent is flagged (23 §5.1)', async () => {
		const h = await harness()
		const a = pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, 'a.txt'), 'a\n'), 'main work')
		const b = pushTo(h.remote, RELEASE, workTree => editJson(workTree, 'workspace.json', value => ({ ...value, modules: ['ui'] })), 'release work')
		// criss-cross：main 和 release 各自 merge 對方，之後的 merge base 有兩個（a 和 b）。
		const wt = h.remote.workTree
		git(wt, 'checkout', '-q', '-B', 'cc-main', a)
		git(wt, 'merge', '-q', '--no-ff', '-m', 'main takes release', b)
		const mainTip = git(wt, 'rev-parse', 'HEAD').trim()
		git(wt, 'checkout', '-q', '-B', 'cc-release', b)
		git(wt, 'merge', '-q', '--no-ff', '-m', 'release takes main', a)
		const releaseMerge = git(wt, 'rev-parse', 'HEAD').trim()
		git(wt, 'push', '-q', 'origin', `${mainTip}:refs/heads/main`, `${releaseMerge}:refs/heads/${RELEASE}`)
		expect(git(wt, 'merge-base', '--all', mainTip, releaseMerge).trim().split('\n').sort()).toEqual([a, b].sort())
		// r 的 parents 是 releaseMerge 和 a，merge base 是 a：releaseMerge 那一邊改過 workspace.json，r 卻取 a 的版本（丟掉那一邊的修改），算改到。
		const r = craft(h.remote, { from: releaseMerge, replace: { '.specdesk/workspace.json': a }, parents: [releaseMerge, a], message: 'take the old settings back' })
		git(wt, 'push', '-q', 'origin', `${r}:refs/heads/${RELEASE}`)
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		expect(opened.kind).toBe('change_set')
		expect(opened.externalCommits.find(item => item.commit === r)).toEqual({ commit: r, paths: ['.specdesk/workspace.json'] })
		// releaseMerge 是 b 和 a 乾淨的 merge（merge base 是最初的 commit，只有 b 那一邊改過 workspace.json，採用的就是它），不算。
		expect(opened.externalCommits.map(item => item.commit)).toEqual([r])
	}, GIT_HEAVY_MS)

	it('handles octopus merges strictly: any path that differs from any parent counts (23 §5.1)', async () => {
		const h = await harness()
		const wt = h.remote.workTree
		git(wt, 'fetch', '-q', 'origin')
		const tip = remoteHead(h.remote, RELEASE)
		git(wt, 'checkout', '-q', '-B', 'o1', tip)
		editJson(wt, 'workspace.json', value => ({ ...value, modules: ['ui'] }))
		git(wt, 'commit', '-qam', 'side one')
		const s1 = git(wt, 'rev-parse', 'HEAD').trim()
		git(wt, 'checkout', '-q', '-B', 'o2', tip)
		noteRenamed('Octo')(wt)
		git(wt, 'commit', '-qam', 'side two')
		const s2 = git(wt, 'rev-parse', 'HEAD').trim()
		git(wt, 'checkout', '-q', '-B', 'o3', tip)
		writeFileSync(join(wt, 'three.txt'), '3\n')
		git(wt, 'add', '-A')
		git(wt, 'commit', '-qm', 'side three')
		git(wt, 'merge', '-q', '--no-ff', '-m', 'octopus', 'o1', 'o2')
		const octopus = git(wt, 'rev-parse', 'HEAD').trim()
		expect(git(wt, 'rev-parse', `${octopus}^@`).trim().split('\n')).toHaveLength(3)
		// 另一個 octopus 在 merge 時另外改了 workspace.json：和三個 parent 都不同，算。
		git(wt, 'checkout', '-q', '-B', 'o4', tip)
		writeFileSync(join(wt, 'four.txt'), '4\n')
		git(wt, 'add', '-A')
		git(wt, 'commit', '-qm', 'side four')
		git(wt, 'checkout', '-q', '-B', 'o5', tip)
		writeFileSync(join(wt, 'five.txt'), '5\n')
		git(wt, 'add', '-A')
		git(wt, 'commit', '-qm', 'side five')
		git(wt, 'checkout', '-q', octopus)
		git(wt, 'merge', '-q', '--no-ff', '--no-commit', 'o4', 'o5')
		editJson(wt, 'workspace.json', value => ({ ...value, modules: ['ui', 'i18n'] }))
		git(wt, 'add', '-A')
		git(wt, 'commit', '-qm', 'evil octopus')
		const evilOctopus = git(wt, 'rev-parse', 'HEAD').trim()
		git(wt, 'push', '-q', 'origin', `HEAD:refs/heads/${RELEASE}`)
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		// 乾淨的 octopus 也算：workspace.json 和 o3 那一邊不同、測試用 note 和 o1、o3 那一邊不同（octopus 一律從嚴）。
		expect(opened.externalCommits.map(item => item.commit).sort()).toEqual([s1, s2, octopus, evilOctopus].sort())
		expect(opened.externalCommits.find(item => item.commit === octopus)?.paths).toEqual([`.specdesk/${TEST_NOTE_PATH}`, '.specdesk/workspace.json'])
		expect(opened.externalCommits.find(item => item.commit === evilOctopus)?.paths).toEqual([`.specdesk/${TEST_NOTE_PATH}`, '.specdesk/workspace.json'])
	}, GIT_HEAVY_MS)
})
