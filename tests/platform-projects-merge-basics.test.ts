import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { generateUuidV7 } from '../src/domain/uuid-v7'
import type { WorkspaceManifest } from '../src/domain/workspace/schema'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { SnapshotReadError } from '../src/platform/derived-index/snapshot'
import { claimInSlice } from '../src/platform/semantic/claim-job'
import { ClaimRunError, setClaimExecutor } from '../src/platform/semantic/claim-runner'
import { SEMANTIC_INDEX_CONTRIBUTORS } from '../src/platform/semantic/index-contributors'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { AccountService } from '../src/platform/accounts/service'
import { ApprovalStore } from '../src/platform/change-sets/approvals'
import { MergeError } from '../src/platform/change-sets/merge'
import { verifyMergeMessage } from '../src/platform/change-sets/signature'
import { ChangeSetStore } from '../src/platform/change-sets/store'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { DAY_MS, TokenService } from '../src/platform/projects/tokens'
import { SecretKeyring } from '../src/platform/secret-key'
import { projectDataLayout } from '../src/server/projects/layout'
import { TEST_DATABASE_KINDS } from './support/database'
import { expressionWorkspace, useSlicedClaims, write } from './support/expressions'
import type { BareRepository } from './support/g0'
import type { GitHttpServer } from './support/git-http-server'
import { startSshServer } from './support/ssh-server'
import { git, makeDirectoryOutsideGit } from './support/git'
import { WORKSPACE, CLI, GIT_HEAVY_MS, setModules, renameNote, pushToRemote, remoteHead, mergesOf, installHook, useMergeSuite } from './support/merge-suite'

// merge 的基本流程和合併前的限制、bot 身分、權限，以及 push 被拒絕時的處理（分支保護、沒有寫入權限、認證失效）。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('change set merges on %s', (kind) => {
	const { state, cleanups, account, refusal, quietly, auditOf, harness, approvedChangeSet } = useMergeSuite(kind)
	let accounts: AccountService
	let projects: ProjectService
	let store: ChangeSetStore
	let approvalStore: ApprovalStore
	let tokens: TokenService
	let keyring: SecretKeyring
	beforeAll(() => {
		({ accounts, projects, store, approvalStore, tokens, keyring } = state())
	})

	/** 讓目標分支有一條帶公式的 Rule（驗證時有一個主張要算）。 */
	async function seedFormula(remote: BareRepository): Promise<string> {
		const temporary: string[] = []
		cleanups.push(async () => { await Promise.all(temporary.map(path => rm(path, { recursive: true, force: true }))) })
		const { engine, root } = await expressionWorkspace(temporary)
		await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:n', data: { key: 'count', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '加一。', expression: { formulas: { next: { type: { type: 'integer', min: '0', max: '10' }, expression: { op: 'add', args: [{ noun: 'count' }, { literal: { type: 'integer', value: '1' } }] } } } } } },
		])
		return pushToRemote(remote, workTree => cpSync(join(root, 'semantic'), join(workTree, '.specdesk/semantic'), { recursive: true }))
	}

	it('checks the claims of the merge result without holding the git lock, and checks again when the target moved meanwhile (D499)', async () => {
		const h = await harness()
		await seedFormula(h.remote)
		const changeSet = await approvedChangeSet(h)
		const waiting: (() => void)[] = []
		let held = true
		let checked = 0
		setClaimExecutor(async (job) => {
			checked++
			if (held) await new Promise<void>(resolve => waiting.push(resolve))
			return claimInSlice(job)
		})
		try {
			const merging = h.merges.merge(h.projectId, changeSet.id, h.admin)
			await vi.waitFor(() => expect(waiting).toHaveLength(1), { timeout: 20_000 })
			// 主張還在算：什麼都沒有 push，git 鎖拿得到獨占區段（重新 clone 不必等證明）。
			await h.gitLock.exclusive(h.projectId, async () => {})
			// 這時目標分支前進，公式宣告的上限改了。
			const moved = pushToRemote(h.remote, (workTree) => {
				const directory = join(workTree, '.specdesk/semantic/rules')
				const file = join(directory, readdirSync(directory)[0]!)
				writeFileSync(file, readFileSync(file, 'utf8').replace(/"max":\s*"10"/u, '"max":"11"'))
			})
			expect(mergesOf(h.remote, changeSet.id)).toEqual([])
			held = false
			for (const release of waiting) release()
			const result = await merging
			// 推的是同步到新的目標分支之後、重新檢查過的內容。
			expect(git(h.remote.path, 'rev-parse', `${result.commit}^@`).trim()).toBe(moved)
			expect(checked).toBe(2)
		}
		finally { useSlicedClaims() }
	}, GIT_HEAVY_MS)

	it('does not merge when a claim has no result, and merges once it has one (D499)', async () => {
		const h = await harness()
		const before = await seedFormula(h.remote)
		const changeSet = await approvedChangeSet(h)
		setClaimExecutor(async () => { throw new ClaimRunError('the check worker stopped') })
		try {
			await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toBeInstanceOf(ClaimRunError)
			expect(remoteHead(h.remote)).toBe(before)
			expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		}
		finally { useSlicedClaims() }
		expect((await h.merges.merge(h.projectId, changeSet.id, h.admin)).changeSet.state).toBe('merged')
	}, GIT_HEAVY_MS)

	it('merges an approved change set as one squash commit with the trailers, closes it and cleans up (acceptance flow; D86, D128, D129, 23 §5)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		// 等第一次備份推上去，確認 merge 之後刪掉它（D87）。
		await vi.waitFor(async () => expect((await store.get(h.projectId, changeSet.id))!.backupCommit).not.toBeNull(), { timeout: 10_000 })
		const changedBefore = (await h.service.get(h.projectId, changeSet.id, h.admin)).changedPaths
		expect(changedBefore).toEqual(['workspace.json'])
		const result = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		const after = remoteHead(h.remote)
		expect(result).toMatchObject({ commit: after, recovered: false, changeSet: { id: changeSet.id, state: 'merged', mergedCommit: after, mergePending: null } })
		// 一個 squash commit，唯一的 parent 是原本的目標分支（D86）；樹是變更集的內容。
		expect(git(h.remote.path, 'rev-parse', `${after}^@`).trim()).toBe(before)
		expect(JSON.parse(git(h.remote.path, 'show', `${after}:.specdesk/workspace.json`))).toMatchObject({ modules: ['ui'] })
		expect(git(h.remote.path, 'diff', '--name-only', before, after).trim().split('\n')).toEqual(['.specdesk/workspace.json'])
		// trailer（22 §4.1）：作者、核准人（as 職責 for 分類）、執行的人；Git 的 author 和 committer 是 bot 的身分（預設是服務內部的）。
		const name = (await accounts.getAccount(h.admin.accountId)).displayName
		const body = git(h.remote.path, 'cat-file', 'commit', after).split('\n\n').slice(1).join('\n\n')
		// 最後一行是服務的簽章（D216），用 merge 的子金鑰驗得過；備份的子金鑰驗不過。
		const signature = /\nSpecdesk-Signature: (v1\.[0-9a-f]{16}\.[\w-]{43})\n$/u.exec(body)
		expect(signature).not.toBeNull()
		const [tree, parent] = [git(h.remote.path, 'rev-parse', `${after}^{tree}`).trim(), before]
		expect(verifyMergeMessage({ signer: keyring.changeSetMerges, project: h.slug }, body, tree, [parent])).toBe(true)
		expect(verifyMergeMessage({ signer: keyring.changeSetBackups, project: h.slug }, body, tree, [parent])).toBe(false)
		expect(body.slice(0, signature!.index + 1)).toBe([
			'啟用 UI 模組',
			'',
			'Specdesk-Format: 1',
			'Specdesk-Kind: change-set',
			`Specdesk-Change-Set: ${changeSet.id}`,
			'Specdesk-Target: main',
			`Specdesk-Author: ${name} <account:${h.admin.accountId}>`,
			`Specdesk-Approved-By: ${name} <account:${h.admin.accountId}> as 專案設定 for config`,
			`Specdesk-Merged-By: ${name} <account:${h.admin.accountId}>`,
			'',
		].join('\n'))
		expect(git(h.remote.path, 'show', '-s', '--format=%an <%ae>|%cn <%ce>', after).trim()).toBe('specdesk <specdesk@specdesk.invalid>|specdesk <specdesk@specdesk.invalid>')
		// 資料庫：已 merge、核准刪掉（已經寫進 trailer），記進操作紀錄。
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: after, mergePending: null })
		expect(await approvalStore.list(changeSet.id)).toEqual([])
		const merged = (await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merged')
		expect(merged).toMatchObject({ actor: { accountId: h.admin.accountId }, details: { commit: after, target: 'main', sequence: 1, recovered: false, approvers: [h.admin.accountId] } })
		// 本機：遠端追蹤分支和主要 worktree 跟上遠端（23 §5 第 5 點）；變更集的 worktree 和 ref 刪掉。
		expect(git(h.clone, 'rev-parse', 'refs/remotes/origin/main').trim()).toBe(after)
		expect(git(h.clone, 'rev-parse', 'HEAD').trim()).toBe(after)
		expect(JSON.parse(readFileSync(join(h.workspaceRoot, 'workspace.json'), 'utf8'))).toMatchObject({ modules: ['ui'] })
		expect(existsSync(join(projectDataLayout(h.home, h.projectId).worktrees, changeSet.id))).toBe(false)
		expect(git(h.clone, 'for-each-ref', `refs/specdesk/change-sets/${changeSet.id}`).trim()).toBe('')
		// 遠端的備份刪掉（D87）。
		expect(git(h.remote.path, 'for-each-ref', `refs/specdesk/change-sets/${changeSet.id}`).trim()).toBe('')
		// 關閉之後「檔案和作者」照樣列出 merge 改到的檔案（23 §3、27 §7）：base 到 merge commit，和 merge 前的清單相同。
		// 變更集的 head 清掉之後也一樣（squash 的 merge commit 不以 head 為 parent，D86）。
		git(h.clone, 'reflog', 'expire', '--expire=now', '--all')
		git(h.clone, 'gc', '--quiet', '--prune=now')
		expect(() => git(h.clone, 'cat-file', '-e', `${changeSet.headCommit}^{commit}`)).toThrow()
		expect(await h.service.get(h.projectId, changeSet.id, h.admin)).toMatchObject({ state: 'merged', changedPaths: changedBefore, changedPathsAvailable: true })
		// 不能再 merge 一次。
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))).toMatchObject({ code: 'change_set.closed' })
		expect(remoteHead(h.remote)).toBe(after)
	}, GIT_HEAVY_MS)

	it('writes the bot identity from the project settings as the author and committer (23 §2 item 4, D27, D128)', async () => {
		const h = await harness()
		expect(await refusal(h.setup.configure(h.projectId, { botIdentity: { name: 'Bad <bot>', email: 'bot@example.com' } }, CLI))).toMatchObject({ code: 'repository.invalid_bot_identity' })
		expect(await refusal(h.setup.configure(h.projectId, { botIdentity: { name: 'Bot', email: 'not an email' } }, CLI))).toMatchObject({ code: 'repository.invalid_bot_identity' })
		// git 去掉頭尾的雜訊字元之後名稱是空的：每一次 merge 都會失敗，設定時就擋下（D217）。
		for (const name of [';', '.,:', '"<>"', "'"]) expect(await refusal(h.setup.configure(h.projectId, { botIdentity: { name, email: 'bot@example.com' } }, CLI))).toMatchObject({ code: 'repository.invalid_bot_identity' })
		expect((await h.setup.configure(h.projectId, { botIdentity: { name: ' Spec Bot ', email: 'spec-bot@example.com' } }, CLI)).botIdentity).toEqual({ name: 'Spec Bot', email: 'spec-bot@example.com' })
		const changeSet = await approvedChangeSet(h)
		const { commit } = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(git(h.remote.path, 'show', '-s', '--format=%an <%ae>|%cn <%ce>', commit).trim()).toBe('Spec Bot <spec-bot@example.com>|Spec Bot <spec-bot@example.com>')
		// null 改回服務內部的身分。
		expect((await h.setup.configure(h.projectId, { botIdentity: null }, CLI)).botIdentity).toBeNull()
	}, GIT_HEAVY_MS)

	it('refuses with every unmet restriction at once, records the refusal and pushes nothing (22 §3, D127, D206)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		// 草稿、沒有核准、沒有內容。
		const empty = await h.service.open(h.projectId, { title: '空的' }, h.admin)
		const error = await refusal(h.merges.merge(h.projectId, empty.id, h.admin)) as MergeError
		expect(error).toMatchObject({ code: 'merge.restrictions' })
		expect(error.diagnostics.map(item => item.code)).toEqual(expect.arrayContaining(['merge.draft', 'merge.empty']))
		const refused = (await auditOf(h.projectId, empty.id)).find(event => event.action === 'change_set.merge_refused')
		expect(refused).toMatchObject({ actor: { accountId: h.admin.accountId }, details: { reason: 'restrictions' } })
		expect((refused!.details as { codes: string[] }).codes).toEqual(expect.arrayContaining(['merge.draft', 'merge.empty']))
		// 有內容、可以審查，但還沒有核准（config 預設要 1 位）。
		const unapproved = await approvedChangeSet(h, { approve: false })
		const missing = await refusal(h.merges.merge(h.projectId, unapproved.id, h.admin)) as MergeError
		expect(missing.diagnostics.map(item => item.code)).toEqual(['merge.approvals', 'approval.category_unsatisfied'])
		// 核准之後又寫入：核准作廢，不能 merge（D182）。
		await h.approvals.approve(h.projectId, unapproved.id, { writeSequence: 1, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		await h.service.write(h.projectId, unapproved.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['ui', 'api']) })
		expect((await refusal(h.merges.merge(h.projectId, unapproved.id, h.admin)) as MergeError).diagnostics.map(item => item.code)).toContain('merge.approvals')
		// merge 之後的結果不合法（Workspace 設定有不認得的欄位）：Workspace 設定的診斷也一起回傳。
		const invalid = await approvedChangeSet(h, { write: async (engine) => {
			const current = (await engine.workspace.read('workspace'))!
			const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...current.resource, unexpected: true } as unknown as WorkspaceManifest })
			if (!result.ok) throw new Error('revision conflict')
		} })
		const bad = await refusal(h.merges.merge(h.projectId, invalid.id, h.admin)) as MergeError
		expect(bad.diagnostics.map(item => item.code)).toEqual(expect.arrayContaining(['merge.invalid_result', 'workspace.unknown_field']))
		expect(remoteHead(h.remote)).toBe(before)
		for (const id of [empty.id, unapproved.id, invalid.id]) expect(await store.get(h.projectId, id)).toMatchObject({ state: 'open', mergePending: null })
	}, GIT_HEAVY_MS)

	// P1-04（22 §3、D110、D58）：merge 之後的結果要通過衍生索引的驗證。目標分支上已經有繞過服務 push 的語意檔案，變更集本身沒有
	// 改到它，merge 照樣被擋（和 Workspace 設定一樣看整個結果）；之後有人直接 push 修正成指向已軟刪除的 Feature，merge 成功、回應帶警告。
	it('blocks a merge whose result references a missing target, and only warns about a soft-deleted target (P1-04; 22 §3, D110, D58)', async () => {
		const featureId = generateUuidV7()
		const scenarioId = generateUuidV7()
		const missing = generateUuidV7()
		const scenarioFile = (demonstrates: string) => ({ id: scenarioId, title: '送出', given: [], when: [{ text: [{ text: '送出' }] }], then: [{ text: [{ text: '看到結果' }] }], demonstrates: [demonstrates] })
		const h = await harness({ prepare: async (workTree) => {
			await WORKSPACE(workTree)
			await mkdir(join(workTree, '.specdesk/semantic/scenarios'), { recursive: true })
			await mkdir(join(workTree, '.specdesk/semantic/features'), { recursive: true })
			await writeFile(join(workTree, `.specdesk/semantic/scenarios/${scenarioId}.json`), resourceJsonBytes(scenarioFile(missing)))
			await writeFile(join(workTree, `.specdesk/semantic/features/${featureId}.json`), resourceJsonBytes({ id: featureId, deleted: true, title: '舊的', summary: '已刪除' }))
		} })
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		const blocked = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)) as MergeError
		expect(blocked.code).toBe('merge.restrictions')
		expect(blocked.diagnostics).toEqual([
			expect.objectContaining({ code: 'merge.invalid_result', path: '/' }),
			expect.objectContaining({ code: 'validation.target_missing', level: 'error', file: `semantic/scenarios/${scenarioId}.json`, path: '/demonstrates/0', target: missing }),
		])
		expect(remoteHead(h.remote)).toBe(before)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		pushToRemote(h.remote, (workTree) => {
			writeFileSync(join(workTree, `.specdesk/semantic/scenarios/${scenarioId}.json`), resourceJsonBytes(scenarioFile(featureId)))
		}, { message: 'fix the reference outside specdesk' })
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged).toMatchObject({ recovered: false, changeSet: { state: 'merged' }, warnings: [{ code: 'validation.target_deleted', level: 'warning', target: featureId, file: `semantic/scenarios/${scenarioId}.json` }] })
		expect(remoteHead(h.remote)).toBe(merged.commit)
	}, GIT_HEAVY_MS)

	// F-02 驗收 2（D324、D341）：兩個變更集各自新增只差大小寫的名詞，先後到了目標分支（這裡直接 push 第二個，兩個檔案沒有 Git 衝突）。
	// merge 的結果有兩個沒刪除的同名名詞，validate 報 error，merge 被擋；把其中一個軟刪除之後（已刪除的不佔名稱），merge 成功。
	it('blocks a merge whose result has two live nouns of the same name ignoring case, and lets it through once one is deleted (F-02 acceptance 2; D324, D341)', async () => {
		const [first, second] = [generateUuidV7(), generateUuidV7()].sort() as [string, string]
		const nounFile = (id: string, key: string, extra: Record<string, unknown> = {}) => resourceJsonBytes({ id, key, title: key, definition: [{ text: `${key} 的定義` }], ...extra })
		const h = await harness({ prepare: async (workTree) => {
			await WORKSPACE(workTree)
			await mkdir(join(workTree, '.specdesk/semantic/nouns'), { recursive: true })
			await writeFile(join(workTree, `.specdesk/semantic/nouns/${first}.json`), nounFile(first, 'orderId'))
			await writeFile(join(workTree, `.specdesk/semantic/nouns/${second}.json`), nounFile(second, 'orderID'))
		} })
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		const blocked = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)) as MergeError
		expect(blocked.code).toBe('merge.restrictions')
		expect(blocked.diagnostics).toEqual([
			expect.objectContaining({ code: 'merge.invalid_result', path: '/' }),
			expect.objectContaining({ code: 'validation.name_duplicate', level: 'error', file: `semantic/nouns/${first}.json`, path: '/key', node: first }),
			expect.objectContaining({ code: 'validation.name_duplicate', level: 'error', file: `semantic/nouns/${second}.json`, path: '/key', node: second }),
		])
		expect(remoteHead(h.remote)).toBe(before)
		pushToRemote(h.remote, (workTree) => {
			writeFileSync(join(workTree, `.specdesk/semantic/nouns/${second}.json`), nounFile(second, 'orderID', { deleted: true }))
		}, { message: 'delete one of them outside specdesk' })
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged).toMatchObject({ recovered: false, changeSet: { state: 'merged' } })
	}, GIT_HEAVY_MS)

	// P1-04（21 §4〔推得：D250、22 §3〕）：merge 結果讀不到（例如 git 逾時）時 fail closed，不當成通過。
	it('blocks the merge when the result cannot be read for validation (P1-04; fail closed)', async () => {
		const failing = { kind: 'note', directory: 'notes', extract: () => ({ diagnostics: [], nodes: [], references: [] }), check: async () => { throw new SnapshotReadError('git timed out') } }
		const h = await harness({ merge: { workspaceIndex: { ...PRODUCT_WORKSPACE_INDEX, contributors: [...SEMANTIC_INDEX_CONTRIBUTORS, failing] } } })
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		const blocked = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)) as MergeError
		expect(blocked.diagnostics).toEqual([expect.objectContaining({ code: 'merge.invalid_result', message: expect.stringContaining('could not be read') })])
		expect(remoteHead(h.remote)).toBe(before)
	}, GIT_HEAVY_MS)

	it('checks the merge direction and the schema version on the target branch (D28, D83, D189, D166, D62)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		// 目標分支上的設定只允許 `release/*`：main 不在允許清單內。
		pushToRemote(h.remote, (workTree) => {
			const path = join(workTree, '.specdesk', 'workspace.json')
			const manifest = JSON.parse(readFileSync(path, 'utf8')) as { branches: Record<string, unknown> }
			writeFileSync(path, `${JSON.stringify({ ...manifest, branches: { ...manifest.branches, changeSetTargets: ['release/*'] } }, null, '\t')}\n`)
		})
		const direction = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)) as MergeError
		expect(direction.diagnostics.map(item => item.code)).toContain('merge.direction')
		// 樣式（D189）：`[a-z]*` 符合 main。
		pushToRemote(h.remote, (workTree) => {
			const path = join(workTree, '.specdesk', 'workspace.json')
			const manifest = JSON.parse(readFileSync(path, 'utf8')) as { branches: Record<string, unknown> }
			writeFileSync(path, `${JSON.stringify({ ...manifest, branches: { ...manifest.branches, changeSetTargets: ['release/*', '[a-z]*'] } }, null, '\t')}\n`)
		})
		// 目標分支改了 workspace.json，和變更集衝突：解衝突（採用目標分支的版本）再重寫、重新核准。
		const synced = await h.service.sync(h.projectId, changeSet.id, h.admin)
		expect(synced.conflicts.map(conflict => conflict.path)).toEqual(['workspace.json'])
		await h.service.acceptTarget(h.projectId, changeSet.id, { path: 'workspace.json' }, h.admin)
		const rewritten = await h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['ui']) })
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: rewritten.changeSet.writeSequence, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged.changeSet.state).toBe('merged')
		// 目標分支上的 Workspace 是不支援的 schema 版本：先升級（D62）。
		const next = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Renamed') })
		pushToRemote(h.remote, (workTree) => {
			const path = join(workTree, '.specdesk', 'workspace.json')
			const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
			writeFileSync(path, `${JSON.stringify({ ...manifest, schemaVersion: 999 }, null, '\t')}\n`)
		})
		const schema = await quietly(() => refusal(h.merges.merge(h.projectId, next.id, h.admin))) as MergeError
		expect(schema.diagnostics.map(item => item.code)).toContain('merge.target_schema')
	}, GIT_HEAVY_MS)

	it('refuses a change set that changes files outside the Workspace folder (D70)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		// 繞過服務在變更集的 ref 上接一個改到 Workspace 以外的 commit（服務不會這樣寫；這是最後一道防線）。
		const worktree = join(projectDataLayout(h.home, h.projectId).worktrees, changeSet.id)
		writeFileSync(join(worktree, 'outside.txt'), 'not specdesk\n')
		git(worktree, 'add', '-A')
		git(worktree, 'commit', '-q', '-m', 'outside')
		git(h.clone, 'update-ref', `refs/specdesk/change-sets/${changeSet.id}`, git(worktree, 'rev-parse', 'HEAD').trim())
		const error = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)) as MergeError
		expect(error.diagnostics.map(item => item.code)).toContain('merge.outside_workspace')
	}, GIT_HEAVY_MS)

	it('refuses Agent tokens and members without changeset.merge; a personal token merges as via personal-token (22 §1.2, §2, D129)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		const agent = await tokens.create(h.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['config.write'] }, h.admin)
		const viaAgent: ProjectActor = { kind: 'account', accountId: h.admin.accountId, via: { tokenId: agent.token.id, projectId: h.projectId, permissions: ['config.write'] } }
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, viaAgent))).toMatchObject({ code: 'merge.agent_token' })
		const writerRole = (await projects.createRole(h.projectId, { name: '設定撰寫', permissions: ['config.write'] }, CLI)).id
		const writer = await account()
		await projects.addMember(h.projectId, { accountId: writer.accountId, roleIds: [writerRole] }, CLI)
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, writer))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['changeset.merge'] })
		const stranger = await account()
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, stranger))).toMatchObject({ code: 'project.not_found' })
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, CLI))).toMatchObject({ code: 'project.not_found' })
		const personal = await tokens.create(h.projectId, { name: 'CI', type: 'personal', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['changeset.merge'] }, h.admin)
		const viaPersonal: ProjectActor = { kind: 'account', accountId: h.admin.accountId, via: { tokenId: personal.token.id, projectId: h.projectId, permissions: ['changeset.merge'] } }
		const { commit } = await h.merges.merge(h.projectId, changeSet.id, viaPersonal)
		const name = (await accounts.getAccount(h.admin.accountId)).displayName
		expect(git(h.remote.path, 'show', '-s', '--format=%B', commit)).toContain(`Specdesk-Merged-By: ${name} <account:${h.admin.accountId}> via personal-token:${personal.token.id}\n`)
	}, GIT_HEAVY_MS)

	it('does not retry a push refused by branch protection; answers the guidance and records the refusal (acceptance; D183, D24, D206)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		const hook = await installHook(h.remote, { reject: 'GH006: Protected branch update failed for refs/heads/main.' })
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))) as MergeError
		expect(error).toMatchObject({ code: 'merge.push_rejected', failure: 'rejected' })
		expect(error.message).toContain('bypass')
		// 只 push 了一次（不重試），遠端沒有動，變更集照常開啟、沒有留下結果不明的紀錄。
		expect(hook.attempts()).toBe(1)
		expect(remoteHead(h.remote)).toBe(before)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'push_rejected', failure: 'rejected' } })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		// 設定好權限之後再 merge 就成功（核准還在：沒有新的寫入）。
		await hook.remove()
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged.changeSet.state).toBe('merged')
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
	}, GIT_HEAVY_MS)

	it('re-fetches, re-syncs and retries a non-fast-forward push, up to a bound (D183)', async () => {
		let race = 0
		const h = await harness({ merge: { beforePush: async (_id, attempt) => {
			if (attempt <= race) pushToRemote(remoteOf(), workTree => writeFileSync(join(workTree, `code-${attempt}-${randomBytes(2).toString('hex')}.txt`), 'code\n'))
		} } })
		const remoteOf = () => h.remote
		// 第一次 push 之前有人推了程式碼：重新 fetch、同步，第二次成功。
		race = 1
		const changeSet = await approvedChangeSet(h)
		const result = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		const external = git(h.remote.path, 'rev-parse', `${result.commit}^`).trim()
		expect(git(h.remote.path, 'show', '-s', '--format=%s', external).trim()).toBe('upstream change')
		expect(git(h.remote.path, 'show', '--name-only', '--format=', result.commit).trim()).toBe('.specdesk/workspace.json')
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merged')).toMatchObject({ details: { attempt: 2 } })
		// 一直有人推：重試到上限就停止，記成退回，沒有 merge。
		race = Number.POSITIVE_INFINITY
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Moving') })
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, second.id, h.admin)))
		expect(error).toMatchObject({ code: 'merge.target_moving' })
		expect(await store.get(h.projectId, second.id)).toMatchObject({ state: 'open', mergePending: null })
		expect((await auditOf(h.projectId, second.id)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'non_fast_forward', attempts: 3 } })
		expect(mergesOf(h.remote, second.id)).toEqual([])
	}, GIT_HEAVY_MS)

	it('treats a GitLab protected-branch refusal as a push rejection, not as failed credentials (D183, D24)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		// GitLab 對不能 push 到保護分支的 deploy key 或 token 的實際訊息（ref 層級，已經通過認證）。
		const hook = await installHook(h.remote, { reject: 'GitLab: You are not allowed to push code to protected branches on this project.' })
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'merge.push_rejected', failure: 'rejected' })
		expect(hook.attempts()).toBe(1)
		expect(remoteHead(h.remote)).toBe(before)
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'push_rejected', failure: 'rejected' } })
	}, GIT_HEAVY_MS)

	it('treats a push the host refuses for lack of write permission, like GitHub\'s HTTP 403, as a permission refusal: not retried, and the credentials stay valid (D227, D183)', async () => {
		const h = await harness({ http: true })
		const before = remoteHead(h.remote)
		// 備份關掉：這裡要看 merge 自己的 push 被拒絕（備份的 push 另外測）。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		// GitHub 對沒有寫入權限的 token：通過 Basic 認證之後、receive-pack 之前回 HTTP 403。
		h.http!.setPushDenied('Permission to team/spec.git denied to specdesk-bot.')
		const requests = h.http!.receivePackRequests()
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'merge.push_rejected', failure: 'push_denied' })
		expect(error.message).toContain('D227')
		// 不重試：只有一次 push（`info/refs?service=git-receive-pack` 被拒，沒有送出 pack）。
		expect(h.http!.receivePackRequests() - requests).toBe(1)
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(remoteHead(h.remote)).toBe(before)
		// 第一次 push 被明確拒絕：確定沒有落地，紀錄清掉（23 §5 第 5 點）。
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'push_rejected', failure: 'push_denied' } })
		// 平台在送出 pack 的 POST 才拒絕（`RPC failed; HTTP 403`）也一樣。
		h.http!.setPushDenied('Permission to team/spec.git denied to specdesk-bot.', { stage: 'post' })
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.push_rejected', failure: 'push_denied' })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		// 專案沒有暫停：補上寫入權限之後直接 merge，不必更新認證。
		h.http!.setPushDenied(undefined)
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged).toMatchObject({ changeSet: { state: 'merged' } })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
	}, GIT_HEAVY_MS)

	it('refuses a first push the host denies for lack of write permission even while the target moved, without retrying (D227, D183)', async () => {
		const state: { remote?: BareRepository; http?: GitHttpServer; armed: boolean } = { armed: false }
		const h = await harness({ http: true, merge: { beforePush: async () => {
			if (!state.armed || !state.remote) return
			state.armed = false
			// 這次 push 之前有人推了程式碼，目標分支前進；token 同時只剩讀取權限。
			pushToRemote(state.remote, workTree => writeFileSync(join(workTree, `code-${randomBytes(2).toString('hex')}.txt`), 'code\n'))
			state.http!.setPushDenied('Permission to team/spec.git denied to specdesk-bot.')
		} } })
		state.remote = h.remote
		state.http = h.http
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		const requests = h.http!.receivePackRequests()
		state.armed = true
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'merge.push_rejected', failure: 'push_denied' })
		// 不重試（不會因為目標分支前進就重新 fetch、再推一次）。
		expect(h.http!.receivePackRequests() - requests).toBe(1)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([])
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
	}, GIT_HEAVY_MS)

	it('does not let text a hook prints decide the outcome when the push breaks off: the result stays unknown and the credentials valid (23 §5 item 5, D227)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		// hook 印出像 git 自己的 403、認證失敗、找不到 repo 的文字（例如照抄 commit 訊息），接著連線中斷（receive-pack 被砍掉），
		// 沒有任何 ref 的結果。這些文字經過 sideband，git 加上 `remote: `，不能拿來判斷。
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, [
			'#!/bin/sh',
			'echo "error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403" >&2',
			'echo "fatal: unable to access \'https://example.invalid/x.git/\': The requested URL returned error: 403" >&2',
			'echo "ERROR: The key you are authenticating with has been marked as read only." >&2',
			'echo "fatal: Authentication failed for \'https://example.invalid/x.git/\'" >&2',
			'echo "ERROR: Repository not found." >&2',
			'sleep 1',
			'kill -9 $PPID',
			'sleep 5',
			'',
		].join('\n'))
		await chmod(hook, 0o755)
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		await rm(hook, { force: true })
		expect(error).toMatchObject({ code: 'merge.result_unknown' })
		expect((error as MergeError).failure).not.toMatch(/^(?:push_denied|auth|not_found|host_key)$/u)
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).not.toBeNull()
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(remoteHead(h.remote)).toBe(before)
	}, GIT_HEAVY_MS)

	it('still marks the project credentials-failed when the host does not accept the token at the push, HTTP 401 (D119, D202)', async () => {
		const h = await harness({ http: true })
		const before = remoteHead(h.remote)
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		// token 在 merge 前的 fetch 和 push 之間失效：push 時 401，git 回報 `Authentication failed`。
		h.http!.setPushDenied('Invalid username or token. Password authentication is not supported for Git operations.', { status: 401 })
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'project.credentials_invalid' })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(true)
		expect(remoteHead(h.remote)).toBe(before)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'credentials', failure: 'auth' } })
		// 認證失效時 merge 暫停（29 §8）。
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))).toMatchObject({ code: 'project.credentials_invalid' })
	}, GIT_HEAVY_MS)

	it('keeps the recorded merge when pushing it again is refused for lack of write permission: the earlier push may still land (23 §5 item 5, D227)', async () => {
		const crash = { before: true }
		const h = await harness({ http: true, merge: { afterRecordPending: async () => {
			if (crash.before) throw new Error('simulated crash before the push')
		} } })
		const before = remoteHead(h.remote)
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending
		expect(pending).not.toBeNull()
		// 重推被拒：只代表這一次沒有成功，紀錄留著，結果不明；專案的認證沒有失效。
		crash.before = false
		h.http!.setPushDenied('Permission to team/spec.git denied to specdesk-bot.')
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'merge.result_unknown', failure: 'push_denied' })
		expect(error.message).toContain('refused pushing the merge to main again')
		// 結果不明之外也給設定指引（D227）。
		expect(error.message).toContain('D227')
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending!.commit })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(remoteHead(h.remote)).toBe(before)
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_unconfirmed')).toMatchObject({ details: { failure: 'push_denied', repushed: true } })
		// 寫入權限補上之後再按一次：推同一個 commit。
		h.http!.setPushDenied(undefined)
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged.commit).toBe(pending!.commit)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([pending!.commit])
	}, GIT_HEAVY_MS)

	it('treats a read-only deploy key over SSH as a permission refusal, not as failed credentials (D227)', async (context) => {
		const server = await startSshServer()
		if (!server) {
			context.skip()
			return
		}
		cleanups.push(() => server.close())
		// 像 GitHub 的唯讀 deploy key：SSH 認證通過，平台在 receive-pack 之前拒絕（authorized_keys 的 forced command 模擬）；`readOnly`
		// 存在之前照常服務（G0 的寫入測試要推得上去）。
		const gateDirectory = await makeDirectoryOutsideGit('specdesk-ssh-gate-')
		cleanups.push(() => rm(gateDirectory, { recursive: true, force: true }))
		const readOnly = join(gateDirectory, 'read-only')
		const gate = join(gateDirectory, 'gate.sh')
		await writeFile(gate, [
			'#!/bin/sh',
			'case "$SSH_ORIGINAL_COMMAND" in',
			`  git-receive-pack*) if [ -e '${readOnly}' ]; then echo 'ERROR: The key you are authenticating with has been marked as read only.' >&2; exit 1; fi ;;`,
			'esac',
			'exec /bin/sh -c "$SSH_ORIGINAL_COMMAND"',
			'',
		].join('\n'))
		await chmod(gate, 0o755)
		const h = await harness({ ssh: { server, authorize: publicKey => server.authorize(`command="${gate}" ${publicKey.trim()}`) } })
		const before = remoteHead(h.remote)
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		await writeFile(readOnly, '')
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'merge.push_rejected', failure: 'push_denied' })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(remoteHead(h.remote)).toBe(before)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		// 金鑰本身被拿掉（`Permission denied (publickey)`）才是認證失敗（D119）：merge 前的 fetch 就把專案標成認證失效。
		await rm(readOnly)
		await server.authorize('')
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'project.credentials_invalid' })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(true)
	}, GIT_HEAVY_MS)
})
