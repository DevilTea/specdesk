import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { AccountService } from '../src/platform/accounts/service'
import { BranchMergeError, BranchMergeStore } from '../src/platform/change-sets/branch-merges'
import { MergeError } from '../src/platform/change-sets/merge'
import { verifyMergeMessage } from '../src/platform/change-sets/signature'
import { ChangeSetStore } from '../src/platform/change-sets/store'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { DAY_MS, TokenService } from '../src/platform/projects/tokens'
import { SecretKeyring } from '../src/platform/secret-key'
import type { BranchMergeService } from '../src/server/projects/branch-merges'
import { TEST_DATABASE_KINDS } from './support/database'
import { git } from './support/git'
import { TEST_NOTE_PATH, testNoteTitle } from './support/test-resource'
import { CLI, GIT_HEAVY_MS, RELEASE, GIT_FLOW, setModules, renameNote, editNote, pushTo, editJson, remoteHead, parentsOf, messageOf, type Opened, useBranchMergesSuite } from './support/branch-merges-suite'

// Git flow 的分支合併（merge commit）、方向和權限、外部 commit 的核准、資源衝突和 Workspace 以外的衝突。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('branch merges on %s', (kind) => {
	const { state, account, refusal, quietly, harness, changeOn, auditOf } = useBranchMergesSuite(kind)
	let accounts: AccountService
	let projects: ProjectService
	let store: ChangeSetStore
	let branchStore: BranchMergeStore
	let tokens: TokenService
	let keyring: SecretKeyring
	beforeAll(() => {
		({ accounts, projects, store, branchStore, tokens, keyring } = state())
	})

	it('merges release/* into main under Git flow as a merge commit with the branch-merge trailers, carrying files outside the Workspace (acceptance; 23 §5.1, D83, D128, D220)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		// Workspace 以外的檔案：release 和 main 各自改了 README 的不同行（照 Git 的 merge 帶過去，D220）；這不是外部 commit（沒有改到 Workspace）。
		pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, 'README.md'), 'one\ntwo\nthree\nfour\nfive (release)\n'), 'release note')
		pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, 'README.md'), 'one (main)\ntwo\nthree\nfour\nfive\n'), 'main note')
		const mainBefore = remoteHead(h.remote, 'main')
		const releaseTip = remoteHead(h.remote, RELEASE)
		const result = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(result).toMatchObject({ kind: 'merged', sourceCommit: releaseTip, recovered: false })
		const commit = (result as Extract<typeof result, { kind: 'merged' }>).commit
		expect(remoteHead(h.remote, 'main')).toBe(commit)
		// 一律產生 merge commit：兩個 parent，依序是目的分支和來源（23 §5.1）。
		expect(parentsOf(h.remote, commit)).toEqual([mainBefore, releaseTip])
		const name = (await accounts.getAccount(h.admin.accountId)).displayName
		expect(messageOf(h.remote, commit)).toBe(`Merge branch '${RELEASE}' into main\n\nSpecdesk-Format: 1\nSpecdesk-Kind: branch-merge\nSpecdesk-Source: ${RELEASE}\nSpecdesk-Target: main\nSpecdesk-Merged-By: ${name} <account:${h.admin.accountId}>\n`)
		expect(git(h.remote.path, 'show', '-s', '--format=%an <%ae>|%cn <%ce>', commit).trim()).toBe('specdesk <specdesk@specdesk.invalid>|specdesk <specdesk@specdesk.invalid>')
		expect(JSON.parse(git(h.remote.path, 'show', `${commit}:.specdesk/workspace.json`))).toMatchObject({ modules: ['ui'] })
		expect(git(h.remote.path, 'show', `${commit}:README.md`)).toBe('one (main)\ntwo\nthree\nfour\nfive (release)\n')
		const merged = (await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.merged')
		expect(merged).toMatchObject([{ details: { sourceBranch: RELEASE, targetBranch: 'main', mergeCommit: commit, sourceCommit: releaseTip, recovered: false } }])
		expect(await branchStore.pending(h.projectId)).toEqual([])
		// 再按一次：已經是最新，不產生空的 merge commit。
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin))).toMatchObject({ code: 'branch_merge.up_to_date' })
		expect(remoteHead(h.remote, 'main')).toBe(commit)
		// 不 squash：release 之後的修改再合併一次，不會再遇到已經合併過的內容（沒有衝突、不開合併變更集）。
		await changeOn(h, RELEASE, engine => renameNote(engine, 'Second'))
		const again = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(again).toMatchObject({ kind: 'merged' })
		expect(parentsOf(h.remote, (again as Extract<typeof again, { kind: 'merged' }>).commit)[0]).toBe(commit)
	}, GIT_HEAVY_MS)

	it('enforces the direction on the target branch\'s settings, long-lived ends, two branches and both schema versions (23 §5.1, D28, D83, D166, D189, D62)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote, 'main')
		const codes = async (source: string, target_: string) => ((await refusal(h.branches.merge(h.projectId, { source, target: target_ }, h.admin))) as BranchMergeError).diagnostics.map(item => item.code)
		expect(await codes('develop', 'main')).toEqual(['branch_merge.direction'])
		expect(await codes('main', RELEASE)).toEqual(['branch_merge.direction'])
		expect(await codes(RELEASE, RELEASE)).toEqual(['branch_merge.same_branch', 'branch_merge.direction'])
		// `release/*` 不符合 `release/1.0/rc`（D189）：不是長期分支。
		git(h.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/feature/x', 'main:refs/heads/release/1.0-rc')
		await h.fetcher.fetchNow(h.projectId)
		expect(await codes('feature/x', 'main')).toEqual(['branch_merge.not_long_lived', 'branch_merge.direction'])
		expect(await codes('main', 'nope')).toContain('branch_merge.target_missing')
		// 來源分支上的設定允許 develop → main 也不算：方向讀目的分支上的版本（D166）。
		pushTo(h.remote, 'develop', workTree => editJson(workTree, 'workspace.json', value => ({ ...value, branches: { ...GIT_FLOW, branchMerges: [...GIT_FLOW.branchMerges, { from: 'develop', to: 'main' }] } })))
		expect(await codes('develop', 'main')).toEqual(['branch_merge.direction'])
		// 來源的 Workspace 是不支援的 schema 版本（22 §3：兩邊都要）。
		pushTo(h.remote, RELEASE, workTree => editJson(workTree, 'workspace.json', value => ({ ...value, schemaVersion: 999 })))
		expect(await quietly(() => codes(RELEASE, 'main'))).toEqual(['branch_merge.source_schema'])
		expect(remoteHead(h.remote, 'main')).toBe(before)
		const refused = (await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.refused')
		expect(refused.at(-1)).toMatchObject({ details: { reason: 'restrictions', sourceBranch: RELEASE, targetBranch: 'main', codes: ['branch_merge.source_schema'] } })
	}, GIT_HEAVY_MS)

	it('needs branch.merge, refuses Agent tokens and writes via personal-token for a personal token (22 §1.1, §1.2, D129)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const agent = await tokens.create(h.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['config.write'] }, h.admin)
		const viaAgent: ProjectActor = { kind: 'account', accountId: h.admin.accountId, via: { tokenId: agent.token.id, projectId: h.projectId, permissions: ['config.write'] } }
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, viaAgent))).toMatchObject({ code: 'branch_merge.agent_token' })
		const mergerRole = (await projects.createRole(h.projectId, { name: 'merge only', permissions: ['changeset.merge'] }, CLI)).id
		const merger = await account()
		await projects.addMember(h.projectId, { accountId: merger.accountId, roleIds: [mergerRole] }, CLI)
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, merger))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['branch.merge'] })
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, await account()))).toMatchObject({ code: 'project.not_found' })
		const personal = await tokens.create(h.projectId, { name: 'CI', type: 'personal', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['branch.merge'] }, h.admin)
		const viaPersonal: ProjectActor = { kind: 'account', accountId: h.admin.accountId, via: { tokenId: personal.token.id, projectId: h.projectId, permissions: ['branch.merge'] } }
		const result = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, viaPersonal) as Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'merged' }>
		expect(messageOf(h.remote, result.commit)).toContain(`<account:${h.admin.accountId}> via personal-token:${personal.token.id}\n`)
	}, GIT_HEAVY_MS)

	it('finds an external commit, opens a ready merge change set that needs approval, pins the source, and merges it as a signed two-parent merge commit (acceptance; D180, D222, 23 §5.1)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		// 有人繞過服務直接改了 release 上的 Workspace（外部 commit）。
		const external = pushTo(h.remote, RELEASE, workTree => editNote(workTree, 'Pushed'))
		const mainBefore = remoteHead(h.remote, 'main')
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(opened).toMatchObject({ kind: 'change_set', conflicts: [], externalCommits: [{ commit: external, paths: [`.specdesk/${TEST_NOTE_PATH}`] }] })
		expect(remoteHead(h.remote, 'main')).toBe(mainBefore)
		const changeSet = (opened as Extract<typeof opened, { kind: 'change_set' }>).changeSet
		// D222：沒有衝突、只因為外部 commit 而開的一開始就是「可以審查」。
		expect(changeSet).toMatchObject({ kind: 'merge-change-set', source: { branch: RELEASE, commit: external }, targetBranch: 'main', draft: false, baseCommit: mainBefore })
		expect(await h.service.get(h.projectId, changeSet.id, h.admin)).toMatchObject({ externalCommits: [{ commit: external, paths: [TEST_NOTE_PATH] }] })
		// 核准範圍是外部 commit 改到的資源（config）；還沒核准時不能 merge。
		expect((await h.approvals.status(h.projectId, changeSet.id, h.admin)).changedCategories).toEqual(['config'])
		const unapproved = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)) as MergeError
		expect(unapproved.diagnostics.map(item => item.code)).toContain('merge.approvals')
		// 來源固定（〔推得：D182〕）：之後 release 再前進，合併變更集照樣是建立時的那個 commit。
		const later = pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, 'later.txt'), 'later\n'), 'later on release')
		// 同一組有開啟中的合併變更集時，分支合併指向它；合併變更集不能改目標。
		const blocked = await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin))
		expect(blocked).toMatchObject({ code: 'branch_merge.merge_change_set_open', changeSetId: changeSet.id })
		expect(await refusal(h.service.retarget(h.projectId, changeSet.id, { targetBranch: 'develop' }, h.admin))).toMatchObject({ code: 'change_set.merge_change_set_retarget' })
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: changeSet.writeSequence, targetGeneration: changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		// P1-10（D167）：關閉時記下改到的分類，和開啟中同一個判斷（合併變更集照它的核准範圍）。
		const whileOpen = await h.service.changedCategories(h.projectId, (await store.get(h.projectId, changeSet.id))!)
		const changedBefore = (await h.service.get(h.projectId, changeSet.id, h.admin)).changedPaths
		expect(changedBefore).toEqual([TEST_NOTE_PATH, 'workspace.json'].sort())
		// main 不在 changeSetTargets 裡也能 merge：合併變更集的方向是分支合併的方向（22 §3）。
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged.changeSet.state).toBe('merged')
		// 關閉之後的檔案清單是 base（第一個 parent）到兩個 parent 的 merge commit，和 merge 前相同（23 §3、27 §7）；head 清掉了也一樣。
		git(h.clone, 'reflog', 'expire', '--expire=now', '--all')
		git(h.clone, 'gc', '--quiet', '--prune=now')
		expect(await h.service.get(h.projectId, changeSet.id, h.admin)).toMatchObject({ state: 'merged', changedPaths: changedBefore, changedPathsAvailable: true })
		expect((await store.get(h.projectId, changeSet.id))!.closedCategories).toEqual({ categories: whileOpen.categories, assets: false })
		expect(whileOpen.categories).toEqual(['config'])
		expect(parentsOf(h.remote, merged.commit)).toEqual([mainBefore, external])
		const body = messageOf(h.remote, merged.commit)
		expect(body).toContain(`\n\nSpecdesk-Format: 1\nSpecdesk-Kind: merge-change-set\nSpecdesk-Change-Set: ${changeSet.id}\nSpecdesk-Source: ${RELEASE}\nSpecdesk-Target: main\n`)
		expect(body).toMatch(/\nSpecdesk-Approved-By: .+ as .+ for config\n/u)
		const tree = git(h.remote.path, 'rev-parse', `${merged.commit}^{tree}`).trim()
		expect(verifyMergeMessage({ signer: keyring.changeSetMerges, project: h.slug }, body, tree, [mainBefore, external])).toBe(true)
		expect(testNoteTitle(git(h.remote.path, 'show', `${merged.commit}:.specdesk/${TEST_NOTE_PATH}`))).toBe('Pushed')
		expect(JSON.parse(git(h.remote.path, 'show', `${merged.commit}:.specdesk/workspace.json`))).toMatchObject({ modules: ['ui'] })
		// 之後的 fetch 照簽章認得它（不是自稱的 merge），release 之後的 commit 另外再合併一次。
		await h.fetcher.fetchNow(h.projectId)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergeClaimCommit: null })
		const next = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(next).toMatchObject({ kind: 'merged', sourceCommit: later })
	}, GIT_HEAVY_MS)

	it('cannot be talked out of the external-commit check by forged trailers, backup commits, cherry-picked signed commits or evil merges; clean merges and commits outside the Workspace pass (D180, D216, 23 §5.1)', async () => {
		const h = await harness()
		const signedOnDevelop = await changeOn(h, 'develop', engine => setModules(engine, ['ui']))
		const forgedKind = pushTo(h.remote, RELEASE, workTree => editJson(workTree, 'workspace.json', value => ({ ...value, modules: ['i18n'] })), `forged\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set\nSpecdesk-Change-Set: 01936b3e-7d2a-7c4e-8f00-00000000abcd\nSpecdesk-Target: ${RELEASE}\nSpecdesk-Signature: v1.k.AAAA\n`)
		const backupKind = pushTo(h.remote, RELEASE, workTree => editNote(workTree, 'B'), `backup\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set-backup\nSpecdesk-Change-Set: 01936b3e-7d2a-7c4e-8f00-00000000abce\nSpecdesk-Target: ${RELEASE}\n`)
		// 服務簽過章的 commit 搬到另一個分支：parent 不同，簽章驗不過。
		git(h.remote.workTree, 'fetch', '-q', 'origin')
		const picked = pushTo(h.remote, RELEASE, workTree => editJson(workTree, 'workspace.json', value => ({ ...value, modules: ['ui'] })), messageOf(h.remote, signedOnDevelop))
		// 只改 Workspace 以外的檔案：不是外部 commit（D180 只看改到 Workspace 的）。
		pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, 'notes.txt'), 'n\n'), 'notes')
		// 乾淨的人工 merge：內容都和某個 parent 相同，不算（帶進來的外部 commit 本身另外算）；evil merge 在 merge 時另外改了 Workspace，算。
		const tip = remoteHead(h.remote, RELEASE)
		git(h.remote.workTree, 'checkout', '-q', '-B', 'side', tip)
		editJson(h.remote.workTree, 'workspace.json', value => ({ ...value, modules: ['ui', 'i18n'] }))
		git(h.remote.workTree, 'add', '-A')
		git(h.remote.workTree, 'commit', '-q', '-m', 'side work')
		const sideWork = git(h.remote.workTree, 'rev-parse', 'HEAD').trim()
		git(h.remote.workTree, 'checkout', '-q', '-B', 'clean', tip)
		writeFileSync(join(h.remote.workTree, 'other.txt'), 'o\n')
		git(h.remote.workTree, 'add', '-A')
		git(h.remote.workTree, 'commit', '-q', '-m', 'other work')
		git(h.remote.workTree, 'merge', '-q', '--no-ff', '-m', 'clean merge', 'side')
		const cleanMerge = git(h.remote.workTree, 'rev-parse', 'HEAD').trim()
		git(h.remote.workTree, 'checkout', '-q', '-B', 'side2', cleanMerge)
		writeFileSync(join(h.remote.workTree, 'side2.txt'), 's\n')
		git(h.remote.workTree, 'add', '-A')
		git(h.remote.workTree, 'commit', '-q', '-m', 'side2 work')
		git(h.remote.workTree, 'checkout', '-q', '-B', 'evil', cleanMerge)
		git(h.remote.workTree, 'merge', '-q', '--no-ff', '--no-commit', 'side2')
		editJson(h.remote.workTree, 'workspace.json', value => ({ ...value, modules: [] }))
		git(h.remote.workTree, 'add', '-A')
		git(h.remote.workTree, 'commit', '-q', '-m', 'evil merge')
		const evilMerge = git(h.remote.workTree, 'rev-parse', 'HEAD').trim()
		git(h.remote.workTree, 'push', '-q', 'origin', `HEAD:refs/heads/${RELEASE}`)
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(opened.kind).toBe('change_set')
		const found = (opened as Extract<typeof opened, { kind: 'change_set' }>).externalCommits
		expect(found.map(item => item.commit).sort()).toEqual([forgedKind, backupKind, picked, sideWork, evilMerge].sort())
		expect(found.map(item => item.commit)).not.toContain(cleanMerge)
		expect(found.find(item => item.commit === evilMerge)?.paths).toEqual(['.specdesk/workspace.json'])
	}, GIT_HEAVY_MS)

	it('opens a draft merge change set on a resource conflict; a rewrite needs approval, taking the target version does not (D176, D222, 23 §5.1)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		await changeOn(h, RELEASE, engine => renameNote(engine, 'From release'))
		// main 上同一個資源改成別的內容（直接 push：main 不是變更集的目標）。
		const mainTip = pushTo(h.remote, 'main', workTree => editJson(workTree, 'workspace.json', value => ({ ...value, modules: ['i18n'] })))
		const releaseTip = remoteHead(h.remote, RELEASE)
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(opened).toMatchObject({ kind: 'change_set', externalCommits: [], conflicts: ['.specdesk/workspace.json'] })
		const changeSet = (opened as Extract<typeof opened, { kind: 'change_set' }>).changeSet
		expect(changeSet).toMatchObject({ draft: true, conflicts: [{ path: 'workspace.json' }] })
		// 衝突的雙方版本都在 Git ref 裡：我方是來源 commit。
		const conflicts = await h.service.conflicts(h.projectId, changeSet.id, h.admin)
		expect(conflicts[0]).toMatchObject({ ours: { commit: releaseTip }, theirs: { commit: mainTip } })
		// 只有來源改到的資源（測試用 note）照來源的版本帶過去，不需要核准；衝突還沒解，核准範圍是空的。
		expect((await h.approvals.status(h.projectId, changeSet.id, h.admin)).changedCategories).toEqual([])
		const rewritten = await h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['ui', 'i18n']) })
		expect(rewritten.changeSet.conflicts).toEqual([])
		expect((await h.approvals.status(h.projectId, changeSet.id, h.admin)).changedCategories).toEqual(['config'])
		await h.service.markReady(h.projectId, changeSet.id, h.admin)
		const unapproved = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)) as MergeError
		expect(unapproved.diagnostics.map(item => item.code)).toContain('merge.approvals')
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: rewritten.changeSet.writeSequence, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(parentsOf(h.remote, merged.commit)).toEqual([mainTip, releaseTip])
		expect(JSON.parse(git(h.remote.path, 'show', `${merged.commit}:.specdesk/workspace.json`))).toMatchObject({ modules: ['ui', 'i18n'] })
		expect(testNoteTitle(git(h.remote.path, 'show', `${merged.commit}:.specdesk/${TEST_NOTE_PATH}`))).toBe('From release')
		expect(messageOf(h.remote, merged.commit)).toMatch(/\nSpecdesk-Author: .+\n/u)

		// 採用目的分支的版本解衝突：內容已經在目的分支上核准過，不需要核准（23 §5.1〔推得：D127、D180〕）。
		await changeOn(h, RELEASE, engine => setModules(engine, ['test']))
		const mainAgain = pushTo(h.remote, 'main', workTree => editJson(workTree, 'workspace.json', value => ({ ...value, modules: ['api'] })))
		const second = (await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)) as Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'change_set' }>
		await h.service.acceptTarget(h.projectId, second.changeSet.id, { path: 'workspace.json' }, h.admin)
		expect((await h.approvals.status(h.projectId, second.changeSet.id, h.admin)).changedCategories).toEqual([])
		await h.service.markReady(h.projectId, second.changeSet.id, h.admin)
		const kept = await h.merges.merge(h.projectId, second.changeSet.id, h.admin)
		expect(parentsOf(h.remote, kept.commit)[0]).toBe(mainAgain)
		expect(JSON.parse(git(h.remote.path, 'show', `${kept.commit}:.specdesk/workspace.json`))).toMatchObject({ modules: ['api'] })
	}, GIT_HEAVY_MS)

	it('does not treat identical changes on both sides as a conflict in a branch merge (D221)', async () => {
		const h = await harness()
		const signed = await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const same = git(h.remote.path, 'show', `${signed}:.specdesk/workspace.json`)
		pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, '.specdesk', 'workspace.json'), same))
		const result = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(result.kind).toBe('merged')
	}, GIT_HEAVY_MS)

	it('rejects the branch merge when files outside the Workspace conflict, and opens no merge change set (D220)', async () => {
		const h = await harness()
		pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, 'NOTES.md'), 'release\n'))
		pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, 'NOTES.md'), 'main\n'))
		const before = remoteHead(h.remote, 'main')
		const refused = await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)) as BranchMergeError
		expect(refused).toMatchObject({ code: 'branch_merge.restrictions' })
		expect(refused.diagnostics.map(item => item.code)).toEqual(['branch_merge.outside_conflict'])
		expect(remoteHead(h.remote, 'main')).toBe(before)
		expect((await store.list(h.projectId, ['open'])).filter(record => record.kind === 'merge-change-set')).toEqual([])
	}, GIT_HEAVY_MS)

	it('treats an access-presets.json an older Workspace still has as a file of no resource: not validated in the result, and an external change to it cannot pass the approval rules (D122, D180, 22 §3)', async () => {
		const h = await harness()
		// uiux 名冊留下的 Access presets 檔案已經在 main 上（內容也不合法），release 從 main 重新開出來；D122 之後它不在 Workspace 格式裡。
		pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, '.specdesk', 'access-presets.json'), '{ "presets": 5 }\n'), 'leftover on main')
		const resetRelease = () => {
			git(h.remote.workTree, 'fetch', '-q', 'origin')
			git(h.remote.workTree, 'push', '-q', '--force', 'origin', `origin/main:refs/heads/${RELEASE}`)
		}
		resetRelease()
		// 有人在 release 上直接改它（外部 commit，D180）：開合併變更集，它對不到任何內容分類，核准規則照 fail closed 擋下
		// （`approval.unknown_resource`），不會因為不認得就放行。
		const external = pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, '.specdesk', 'access-presets.json'), '{ "presets": 6 }\n'))
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		expect(opened.externalCommits).toEqual([{ commit: external, paths: ['.specdesk/access-presets.json'] }])
		const status = await h.approvals.status(h.projectId, opened.changeSet.id, h.admin)
		expect(status).toMatchObject({ satisfied: false, unclassifiedPaths: ['access-presets.json'] })
		expect(status.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'approval.unknown_resource', path: 'access-presets.json' })]))
		await h.service.abandon(h.projectId, opened.changeSet.id, h.admin)
		// 沒有改到它的分支合併照常執行：merge 之後的結果裡有這個壞掉的檔案，但不驗證它（不是 `branch_merge.invalid_result`）。
		resetRelease()
		await changeOn(h, RELEASE, engine => setModules(engine, ['api']))
		const merged = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(merged).toMatchObject({ kind: 'merged' })
		const commit = (merged as Extract<typeof merged, { kind: 'merged' }>).commit
		expect(git(h.remote.path, 'show', `${commit}:.specdesk/access-presets.json`)).toBe('{ "presets": 5 }\n')
		expect(JSON.parse(git(h.remote.path, 'show', `${commit}:.specdesk/workspace.json`))).toMatchObject({ modules: ['api'] })
	}, GIT_HEAVY_MS)

	// P1-10（D167）：合併變更集裡不屬於任何資源的檔案（`file`）採用目的分支的版本解衝突之後放棄，關閉時記下的分類和開啟中相同。
	it('records what a merge change set changed when it is abandoned after taking the target version of a file of no resource (P1-10, D167)', async () => {
		const h = await harness()
		pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, '.specdesk', 'access-presets.json'), '{ "presets": 5 }\n'), 'leftover on main')
		git(h.remote.workTree, 'fetch', '-q', 'origin')
		git(h.remote.workTree, 'push', '-q', '--force', 'origin', `origin/main:refs/heads/${RELEASE}`)
		pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, '.specdesk', 'access-presets.json'), '{ "presets": 7 }\n'), 'main changes it')
		pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, '.specdesk', 'access-presets.json'), '{ "presets": 6 }\n'), 'release changes it')
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		expect(opened.changeSet.conflicts).toEqual([expect.objectContaining({ path: 'access-presets.json', kind: 'file' })])
		await h.service.acceptTarget(h.projectId, opened.changeSet.id, { path: 'access-presets.json' }, h.admin)
		expect((await store.authors(opened.changeSet.id)).map(author => author.category)).toContain('*')
		const whileOpen = await h.service.changedCategories(h.projectId, (await store.get(h.projectId, opened.changeSet.id))!)
		await h.service.abandon(h.projectId, opened.changeSet.id, h.admin)
		expect((await store.get(h.projectId, opened.changeSet.id))!.closedCategories).toEqual({ categories: whileOpen.categories, assets: false })
	}, GIT_HEAVY_MS)
})
