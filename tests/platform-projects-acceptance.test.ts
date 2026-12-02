import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { connectMcp, createAccountWithCli, startAcceptanceServer, type AcceptanceServer, type HttpClient, type Json, type SignedInAccount } from './support/acceptance-server'
import { uniqueUsername } from './support/accounts'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, type BareRepository } from './support/g0'
import { git } from './support/git'
import { installRemoteHook, quiesceRemote, waitUntil, type RemoteHook } from './support/remote-hooks'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 第 0 階段的端到端驗收（P0-20，docs/plan/phase-0.md 的結束條件、D187、D228、D229）。打包後的伺服器當子程序（`.output`，
// `pnpm build` 產生），平台資料庫是 SQLite 或 PostgreSQL（`pnpm test:postgres`），遠端是本機的 bare repo（D26），不連外。
// 人透過 HTTP API、Agent 透過 MCP、部署的人透過 CLI 操作（D20、D193）；Workbench 的畫面由既有的 browser 驗收涵蓋。
//
// 這個 PR 的情境（其餘的同步和衝突、改目標、備份還原在下一個 PR）：
// - S1 結束條件的主線：建立專案 → G0（repo 有 commit、沒有 Workspace，所以是「未初始化」，D175、D181）→ Agent 透過 MCP 開初始化
//   變更集寫入 Workspace（D214）→ 標成可以審查（D145）→ 另一位成員以職責身分核准（D124、D177、D182）→ merge → push。驗收照 RFC：
//   squash 成一個 commit、唯一的 parent 是原本的目標分支（D86）、只改 Workspace 資料夾（D70）、trailer 和簽章（22 §4.1、D128、
//   D129、D216）、bot 身分（23 §2 第 4 點、D217）、merge 之後刪掉遠端備份（D87）、專案變成「正常」（29 §8）、操作紀錄（22 §4）；
//   草稿和核准不足時 merge 回傳每一項診斷（22 §3），Agent token 不能核准也不能 merge（22 §1.2、§2）。
// - S5 push 被拒的兩種情況（23 §5 第 2 點、D183、D24、D206）：分支保護（pre-receive hook 拒絕）停止、不重試、回傳設定指引、記成
//   退回、專案不變成認證失效；non-fast-forward（hook 停住第一次 push，期間推進一個外部 commit，租約真的過時）重新 fetch、同步、
//   重試，結果疊在外部 commit 上。
// - S6 崩潰復原（23 §5 第 5 點、D183、D216、D229）：push 落地前、push 落地後（資料庫還沒記下）、遠端稍後才套用，三個時間點都是
//   hook 停住之後對伺服器程序 SIGKILL，再重新啟動；不會 merge 兩次，結果不明時寫入擋住，再按 merge 推同一個 commit。

/** 整條 Git 流程加上伺服器重新啟動的測試給明確的 timeout：CI 比本機慢很多。 */
const FLOW_MS = 120_000
/** 寫入之後的遠端備份在打包後的伺服器固定延遲 10 秒（DEFAULT_BACKUP_DELAY_MS），等它的上限。 */
const BACKUP_WAIT_MS = 40_000
const TRAILER_SIGNATURE = /^Specdesk-Signature: v1\.[0-9a-f]{16}\.[\w-]{43}$/u

/** 遠端分支現在的 commit。 */
function remoteHead(remote: BareRepository, branch = 'main'): string {
	return git(remote.path, 'rev-parse', `refs/heads/${branch}`).trim()
}

/** 遠端分支上 trailer 提到這個變更集、Kind 是 change-set 的 commit（不會 merge 兩次的檢查）。 */
function mergesOf(remote: BareRepository, changeSetId: string, branch = 'main'): string[] {
	const commits = git(remote.path, 'log', '--format=%H', '-F', `--grep=Specdesk-Change-Set: ${changeSetId}`, `refs/heads/${branch}`).split('\n').filter(line => line.trim() !== '')
	return commits.filter(commit => git(remote.path, 'show', '-s', '--format=%B', commit).includes('Specdesk-Kind: change-set\n'))
}

/** 遠端的變更集備份 ref（23 §3 第 7 點，G0 的寫入測試在本機 bare repo 選了 `refs/specdesk/…`）。 */
function remoteBackup(remote: BareRepository, changeSetId: string): string {
	return git(remote.path, 'for-each-ref', '--format=%(objectname)', `refs/specdesk/change-sets/${changeSetId}`).trim()
}

/** 在遠端的工作目錄改 Workspace 以外的檔案、commit、push 到 main（目標分支前進，例如程式碼 PR merge 進來）。回傳新的 commit。 */
function pushOutsideCommit(remote: BareRepository): string {
	git(remote.workTree, 'pull', '-q', '--ff-only', 'origin', 'main')
	writeFileSync(join(remote.workTree, 'README.md'), `# spec\n\n${randomBytes(4).toString('hex')}\n`)
	git(remote.workTree, 'add', '-A')
	git(remote.workTree, 'commit', '-q', '-m', 'upstream change')
	git(remote.workTree, 'push', '-q', 'origin', 'main')
	return git(remote.workTree, 'rev-parse', 'HEAD').trim()
}

describe.each(TEST_DATABASE_KINDS)('end-to-end acceptance on %s (P0-20)', { timeout: FLOW_MS }, (kind) => {
	let target: TestDatabaseTarget
	let server: AcceptanceServer
	let admin: SignedInAccount
	let reviewer: SignedInAccount
	const remotes: BareRepository[] = []
	const hooks: RemoteHook[] = []

	beforeAll(async () => {
		target = await createTestDatabase(kind)
		server = await startAcceptanceServer(target)
		// 第一位平台管理員由 CLI 建立（D117、D193）；審閱的人是一般帳號。
		admin = await createAccountWithCli(server, uniqueUsername('admin'), { admin: true })
		reviewer = await createAccountWithCli(server, uniqueUsername('reviewer'))
	}, FLOW_MS)

	afterEach(async () => {
		// 測試中途失敗時：停住的 push 一律拒絕放行、等它們結束，伺服器被砍掉的話重新啟動，下一個測試照常開始。
		for (const hook of hooks.splice(0)) await hook.remove()
		if (!server.running()) {
			await server.expireLease()
			await server.start()
		}
	}, FLOW_MS)

	afterAll(async () => {
		await server?.close()
		for (const remote of remotes.splice(0)) {
			await quiesceRemote(remote)
			await remote.dispose()
		}
		await target?.dispose()
	}, FLOW_MS)

	async function hook(remote: BareRepository, options: Parameters<typeof installRemoteHook>[1]): Promise<RemoteHook> {
		const installed = await installRemoteHook(remote, options)
		hooks.push(installed)
		return installed
	}

	/** 建立專案並透過 HTTP 走完 G0（本機 repo 不需要認證）。`workspace` 時遠端已經有 Workspace，clone 之後就是「正常」。 */
	async function connectedProject(options: Readonly<{ workspace: boolean }>): Promise<Readonly<{ slug: string; id: string; remote: BareRepository; phase: string }>> {
		const remote = await createBareRepository({ prepare: async (workTree) => {
			await writeFile(join(workTree, 'README.md'), '# spec\n')
			if (options.workspace) await writeCurrentWorkspace(join(workTree, '.specdesk'))
		} })
		remotes.push(remote)
		const slug = `acc-${randomBytes(4).toString('hex')}`
		const created = await admin.http('POST', '/api/projects', { name: `Acceptance ${slug}`, slug })
		expect(created.status, JSON.stringify(created.body)).toBe(201)
		expect(created.body.project.phase).toBe('setup')
		for (const [method, path, body] of [['PUT', 'repository', { remoteUrl: remote.path }], ['PUT', 'repository/credential', { kind: 'none' }], ['POST', 'repository/verify', undefined]] as const) {
			const answered = await admin.http(method, `/api/projects/${slug}/${path}`, body)
			expect(answered.status, `${method} ${path}: ${JSON.stringify(answered.body)}`).toBe(200)
		}
		const cloned = await admin.http('POST', `/api/projects/${slug}/repository/clone`)
		expect(cloned.status, JSON.stringify(cloned.body)).toBe(200)
		return { slug, id: created.body.project.id as string, remote, phase: cloned.body.project.phase as string }
	}

	async function settingsRoleId(slug: string): Promise<string> {
		const roles = await admin.http('GET', `/api/projects/${slug}/roles`)
		return (roles.body.roles as Json[]).find(role => role.template === 'project-settings')!.id as string
	}

	async function changeSetOf(slug: string, id: string): Promise<Json> {
		const answered = await admin.http('GET', `/api/projects/${slug}/change-sets/${id}`)
		expect(answered.status, JSON.stringify(answered.body)).toBe(200)
		return answered.body.changeSet as Json
	}

	/** 專案管理開一個變更集、啟用一個模組（Workspace 設定，分類 config）、標成可以審查，再用「專案設定」職責核准（預設允許核准自己的變更）。 */
	async function approvedChangeSet(slug: string, module: 'ui' | 'api' | 'i18n' | 'test'): Promise<Json> {
		const opened = await admin.http('POST', `/api/projects/${slug}/change-sets`, { title: `啟用 ${module} 模組` })
		expect(opened.status, JSON.stringify(opened.body)).toBe(201)
		const id = opened.body.changeSet.id as string
		const written = await admin.http('POST', `/api/projects/${slug}/change-sets/${id}/workspace`, { change: { op: 'enable_module', module } })
		expect(written.status, JSON.stringify(written.body)).toBe(200)
		const ready = await admin.http('POST', `/api/projects/${slug}/change-sets/${id}/ready`)
		expect(ready.status, JSON.stringify(ready.body)).toBe(200)
		const approved = await admin.http('POST', `/api/projects/${slug}/change-sets/${id}/approvals`, { writeSequence: ready.body.changeSet.writeSequence, targetGeneration: ready.body.changeSet.targetGeneration, roleIds: [await settingsRoleId(slug)] })
		expect(approved.status, JSON.stringify(approved.body)).toBe(201)
		expect(approved.body.evaluation.satisfied).toBe(true)
		return ready.body.changeSet as Json
	}

	async function auditOf(slug: string, changeSetId: string): Promise<Json[]> {
		const answered = await admin.http('GET', `/api/projects/${slug}/audit?targetId=${changeSetId}&limit=1000`)
		expect(answered.status, JSON.stringify(answered.body)).toBe(200)
		return answered.body.events as Json[]
	}

	const mergePath = (slug: string, id: string) => `/api/projects/${slug}/change-sets/${id}/merge`

	/** 送出 merge 但不等回應（伺服器會在途中被砍掉，請求失敗是預期的）。 */
	function mergeInFlight(http: HttpClient, slug: string, id: string): Promise<unknown> {
		return http('POST', mergePath(slug, id), {}).catch((error: unknown) => error)
	}

	/** 崩潰之後：等孤兒 push 結束，租約到期，在同一個資料目錄和資料庫重新啟動。 */
	async function restartAfterCrash(remote: BareRepository, pushHook: RemoteHook): Promise<void> {
		await pushHook.quiesce()
		await quiesceRemote(remote)
		await server.expireLease()
		await server.start()
	}

	it('S1: creates a project, initializes the empty Workspace through an Agent over MCP, approves and merges it over HTTP, and pushes one squash commit (exit condition)', async () => {
		const session = await admin.http('GET', '/api/session')
		expect(session.body.account).toMatchObject({ username: admin.username, admin: true })

		// 建立專案：G0 完成前專案的內容回應「尚未設定」（29 §8）。
		const slug = `acc-${randomBytes(4).toString('hex')}`
		const remote = await createBareRepository({ prepare: workTree => writeFile(join(workTree, 'README.md'), '# spec\n') })
		remotes.push(remote)
		const created = await admin.http('POST', '/api/projects', { name: 'Acceptance', slug })
		expect(created).toMatchObject({ status: 201, body: { project: { phase: 'setup' } } })
		expect(await admin.http('GET', `/api/projects/${slug}/workspace`)).toMatchObject({ status: 409, body: { code: 'project.not_configured' } })
		for (const [method, path, body] of [['PUT', 'repository', { remoteUrl: remote.path }], ['PUT', 'repository/credential', { kind: 'none' }], ['POST', 'repository/verify', undefined]] as const)
			expect((await admin.http(method, `/api/projects/${slug}/${path}`, body)).status).toBe(200)
		const cloned = await admin.http('POST', `/api/projects/${slug}/repository/clone`)
		// repo 有 commit、沒有 Workspace：G0 完成後是「未初始化」（D175、D181）。
		expect(cloned).toMatchObject({ status: 200, body: { project: { phase: 'uninitialized' } } })

		// 審閱的人只能核准設定（自訂的職責，D122），不能 merge。
		const role = await admin.http('POST', `/api/projects/${slug}/roles`, { name: 'Settings approver', permissions: ['config.approve'] })
		expect(role.status, JSON.stringify(role.body)).toBe(201)
		expect((await admin.http('POST', `/api/projects/${slug}/members`, { account: reviewer.username, roleIds: [role.body.role.id] })).status).toBe(201)

		// 寫入：Agent 用專案管理發給它的 token，透過 MCP 開初始化變更集、寫入 Workspace、標成可以審查（D20、D85、D214、D223）。
		const token = await admin.http('POST', `/api/projects/${slug}/tokens`, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['config.write'] })
		expect(token.status, JSON.stringify(token.body)).toBe(201)
		const tokenId = token.body.token.id as string
		const agent = await connectMcp(server.origin, slug, token.body.secret as string)
		let id: string
		try {
			const opened = await agent.call('open_change_set', { title: '初始化 Workspace' })
			expect(opened).toMatchObject({ isError: false, body: { changeSet: { draft: true, writeSequence: 0, createdBy: { accountId: admin.id, via: `agent-token:${tokenId}` } } } })
			id = opened.body.changeSet.id as string
			expect(await agent.call('update_workspace_settings', { changeSetId: id, change: { op: 'initialize' } })).toMatchObject({ isError: false, body: { written: true, changeSet: { writeSequence: 1 } } })
			// 草稿、沒有核准時 merge 被擋下，每一項沒通過的限制都回傳診斷碼（22 §3、D145）。
			const early = await admin.http('POST', mergePath(slug, id), {})
			expect(early).toMatchObject({ status: 409, body: { code: 'merge.restrictions' } })
			expect((early.body.diagnostics as Json[]).map(item => item.code)).toEqual(expect.arrayContaining(['merge.draft', 'merge.approvals']))
			expect(await agent.call('mark_change_set_ready', { changeSetId: id })).toMatchObject({ isError: false, body: { changeSet: { draft: false } } })
		}
		finally { await agent.close() }

		// 核准：Agent token 不能核准（22 §1.2、§2）；審閱的人帶他看到的寫入序號和目標世代，以職責身分核准（D182、D177）。
		const ready = await changeSetOf(slug, id)
		const approvalBody = { writeSequence: ready.writeSequence, targetGeneration: ready.targetGeneration, roleIds: [role.body.role.id] }
		const agentHttp = (method: string, path: string, body?: unknown) => fetch(`${server.origin}${path}`, { method, headers: { 'authorization': `Bearer ${token.body.secret as string}`, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }).then(async response => ({ status: response.status, body: await response.json() as Json }))
		expect((await agentHttp('POST', `/api/projects/${slug}/change-sets/${id}/approvals`, approvalBody)).status).toBe(403)
		expect(await agentHttp('POST', mergePath(slug, id), {})).toMatchObject({ status: 403, body: { code: 'merge.agent_token' } })
		const approved = await reviewer.http('POST', `/api/projects/${slug}/change-sets/${id}/approvals`, approvalBody)
		expect(approved, JSON.stringify(approved.body)).toMatchObject({ status: 201, body: { evaluation: { satisfied: true } } })
		// 審閱的人沒有「merge 變更集」權限。
		expect((await reviewer.http('POST', mergePath(slug, id), {})).status).toBe(403)

		// 遠端備份（D87）：寫入之後延遲推上去，merge 之後刪掉。
		await waitUntil(() => remoteBackup(remote, id) !== '', BACKUP_WAIT_MS, 'the remote backup of the change set')

		// merge → push。
		const before = remoteHead(remote)
		const merged = await admin.http('POST', mergePath(slug, id), {})
		expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { recovered: false, changeSet: { id, state: 'merged' } } })
		const commit = merged.body.commit as string
		expect(remoteHead(remote)).toBe(commit)
		expect(merged.body.changeSet.mergedCommit).toBe(commit)
		// 一個 squash commit，唯一的 parent 是原本的目標分支（D86）；只改到 Workspace 資料夾（D70）。
		expect(git(remote.path, 'rev-parse', `${commit}^@`).trim()).toBe(before)
		const paths = git(remote.path, 'diff', '--name-only', before, commit).trim().split('\n')
		expect(paths).toContain('.specdesk/workspace.json')
		expect(paths.every(path => path.startsWith('.specdesk/'))).toBe(true)
		// trailer（22 §4.1）：作者是透過 Agent token 的專案管理、核准人以職責身分、執行 merge 的人；最後一行是服務的簽章（D216）。
		const message = git(remote.path, 'show', '-s', '--format=%B', commit).trimEnd().split('\n')
		const trailers = message.slice(message.indexOf('Specdesk-Format: 1'))
		expect(trailers.slice(0, 4)).toEqual(['Specdesk-Format: 1', 'Specdesk-Kind: change-set', `Specdesk-Change-Set: ${id}`, 'Specdesk-Target: main'])
		expect(trailers.find(line => line.startsWith('Specdesk-Author: '))).toMatch(new RegExp(`<account:${admin.id}> via agent-token:${tokenId}$`, 'u'))
		expect(trailers.find(line => line.startsWith('Specdesk-Approved-By: '))).toMatch(new RegExp(`<account:${reviewer.id}> as Settings approver for config$`, 'u'))
		expect(trailers.find(line => line.startsWith('Specdesk-Merged-By: '))).toMatch(new RegExp(`<account:${admin.id}>$`, 'u'))
		expect(trailers.at(-1)).toMatch(TRAILER_SIGNATURE)
		// Git 的 author 和 committer 是 bot 的身分（23 §2 第 4 點、D217）。
		expect(git(remote.path, 'show', '-s', '--format=%an <%ae>|%cn <%ce>', commit).trim()).toBe('specdesk <specdesk@specdesk.invalid>|specdesk <specdesk@specdesk.invalid>')
		await waitUntil(() => remoteBackup(remote, id) === '', 10_000, 'the remote backup to be deleted after the merge')

		// 專案變成「正常」（29 §8）；變更集已 merge，不能再 merge 一次。
		expect((await admin.http('GET', `/api/projects/${slug}`)).body.project.phase).toBe('ready')
		expect(await changeSetOf(slug, id)).toMatchObject({ state: 'merged', mergedCommit: commit, mergePending: null })
		expect(await admin.http('POST', mergePath(slug, id), {})).toMatchObject({ status: 409, body: { code: 'change_set.closed' } })
		// 操作紀錄（22 §4）：開啟、寫入（記下 Agent token）、標成可以審查、核准、merge。
		const events = await auditOf(slug, id)
		const actions = events.map(event => event.action as string)
		expect(actions).toEqual(expect.arrayContaining(['change_set.opened', 'change_set.written', 'change_set.marked_ready', 'change_set.approved', 'change_set.merged']))
		expect(events.find(event => event.action === 'change_set.written')?.actor).toMatchObject({ accountId: admin.id, token: { id: tokenId, type: 'agent' } })
		expect(events.find(event => event.action === 'change_set.merged')).toMatchObject({ actor: { accountId: admin.id }, details: { commit, target: 'main' } })
	})

	it('S5: does not retry a push that branch protection refuses: answers the guidance, records the refusal, and merges once the bot may push (D183, D24, D206)', async () => {
		const project = await connectedProject({ workspace: true })
		expect(project.phase).toBe('ready')
		const changeSet = await approvedChangeSet(project.slug, 'ui')
		const before = remoteHead(project.remote)
		const protection = await hook(project.remote, { reject: 'GH006: Protected branch update failed for refs/heads/main.' })
		const refused = await admin.http('POST', mergePath(project.slug, changeSet.id), {})
		expect(refused, JSON.stringify(refused.body)).toMatchObject({ status: 409, body: { code: 'merge.push_rejected' } })
		expect(refused.body.message).toContain('bypass')
		// 只 push 了一次（不重試），遠端沒有動；變更集照常開啟，沒有結果不明的紀錄；專案沒有變成認證失效（D227 也一樣）。
		expect(protection.pushes()).toHaveLength(1)
		expect(remoteHead(project.remote)).toBe(before)
		expect(await changeSetOf(project.slug, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		const state = (await admin.http('GET', `/api/projects/${project.slug}`)).body.project as Json
		expect(state.phase).toBe('ready')
		expect(JSON.stringify(state)).not.toContain('credentials_failed')
		expect((await auditOf(project.slug, changeSet.id)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'push_rejected', failure: 'rejected' } })
		// 平台上設定好 bot 的權限之後再 merge 就成功，核准還在（沒有新的寫入）。
		await protection.remove()
		const merged = await admin.http('POST', mergePath(project.slug, changeSet.id), {})
		expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { changeSet: { state: 'merged' } } })
		expect(mergesOf(project.remote, changeSet.id)).toEqual([merged.body.commit])
	})

	it('S5: re-fetches, re-syncs and retries a push that a concurrent push made non-fast-forward, and lands on top of it (D183)', async () => {
		const project = await connectedProject({ workspace: true })
		const changeSet = await approvedChangeSet(project.slug, 'api')
		// 第一次 push 停在遠端的 pre-receive；這段期間有人推了程式碼（例如 PR merge 進來），放行之後租約過時、被遠端拒絕。
		const pause = await hook(project.remote, { pause: 'pre-receive' })
		const merging = admin.http('POST', mergePath(project.slug, changeSet.id), {})
		await pause.paused()
		const upstream = pushOutsideCommit(project.remote)
		await pause.release('accept')
		const merged = await merging
		expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { changeSet: { state: 'merged' } } })
		const commit = merged.body.commit as string
		// 重新 fetch、同步之後疊在外部 commit 上，仍然只有一個 squash commit，只改 Workspace（外部的 README 保留）。
		expect(remoteHead(project.remote)).toBe(commit)
		expect(git(project.remote.path, 'rev-parse', `${commit}^@`).trim()).toBe(upstream)
		expect(git(project.remote.path, 'show', '--name-only', '--format=', commit).trim()).toBe('.specdesk/workspace.json')
		expect(mergesOf(project.remote, changeSet.id)).toEqual([commit])
		// 遠端看到三次 push：被拒絕的第一次、外部 commit、重試的那一次。
		const pushes = pause.pushes()
		expect(pushes).toHaveLength(3)
		expect(pushes[1]).toBe(upstream)
		expect(pushes[2]).toBe(commit)
		expect(pushes[0]).not.toBe(commit)
		expect((await auditOf(project.slug, changeSet.id)).find(event => event.action === 'change_set.merged')).toMatchObject({ details: { attempt: 2 } })
	})

	it('S6: a server killed while its push waits at the remote, refused afterwards, keeps the result unknown after a restart; changes wait and merging again pushes the same commit once (23 §5 item 5, D183, D229)', async () => {
		const project = await connectedProject({ workspace: true })
		const changeSet = await approvedChangeSet(project.slug, 'ui')
		const before = remoteHead(project.remote)
		const pause = await hook(project.remote, { pause: 'pre-receive' })
		const merging = mergeInFlight(admin.http, project.slug, changeSet.id)
		await pause.paused()
		await server.crash()
		await merging
		// 遠端在連線中斷之後拒絕那次 push：沒有落地。
		await pause.release('reject')
		await restartAfterCrash(project.remote, pause)
		expect(remoteHead(project.remote)).toBe(before)
		// 目標分支還是 base：push 帶租約，結果不明，記下的 commit 留著（23 §5 第 5 點）；寫入一律擋住，不會被吃掉（D182）。
		const pending = (await changeSetOf(project.slug, changeSet.id)).mergePending as Json | null
		expect(pending).toMatchObject({ targetBranch: 'main' })
		const recorded = pending!.commit as string
		expect(pause.pushes()).toEqual([recorded])
		expect(await admin.http('POST', `/api/projects/${project.slug}/change-sets/${changeSet.id}/workspace`, { change: { op: 'enable_module', module: 'test' } })).toMatchObject({ status: 409, body: { code: 'change_set.merge_pending' } })
		// 再按一次 merge：推同一個 commit（同一個租約），遠端只有一個 squash commit。
		const merged = await admin.http('POST', mergePath(project.slug, changeSet.id), {})
		expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { commit: recorded, changeSet: { state: 'merged' } } })
		expect(remoteHead(project.remote)).toBe(recorded)
		expect(pause.pushes()).toEqual([recorded, recorded])
		expect(mergesOf(project.remote, changeSet.id)).toEqual([recorded])
		expect((await auditOf(project.slug, changeSet.id)).filter(event => event.action === 'change_set.merged')).toMatchObject([{ details: { commit: recorded, repushed: true } }])
	})

	it('S6: a server killed after its push landed but before it recorded the merge marks the change set merged on restart, without pushing again (23 §5 item 5, D183, D216, D229)', async () => {
		const project = await connectedProject({ workspace: true })
		const changeSet = await approvedChangeSet(project.slug, 'api')
		const before = remoteHead(project.remote)
		// post-receive 停住時遠端的 ref 已經更新，送出 push 的程序還不知道結果。
		const pause = await hook(project.remote, { pause: 'post-receive' })
		const merging = mergeInFlight(admin.http, project.slug, changeSet.id)
		await pause.paused()
		const landed = remoteHead(project.remote)
		expect(landed).not.toBe(before)
		await server.crash()
		await merging
		await pause.release('accept')
		await restartAfterCrash(project.remote, pause)
		// 啟動時先 fetch，認得目標分支上自己簽章的 merge，標成已 merge（以遠端 Git 為準）。
		await waitUntil(async () => (await changeSetOf(project.slug, changeSet.id)).state === 'merged', 30_000, 'the startup recovery to mark the change set merged')
		expect(await changeSetOf(project.slug, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: landed, mergePending: null })
		expect(pause.pushes()).toEqual([landed])
		expect(remoteHead(project.remote)).toBe(landed)
		expect(mergesOf(project.remote, changeSet.id)).toEqual([landed])
		expect(git(project.remote.path, 'show', '-s', '--format=%B', landed).trimEnd().split('\n').at(-1)).toMatch(TRAILER_SIGNATURE)
		expect((await auditOf(project.slug, changeSet.id)).filter(event => event.action === 'change_set.merged')).toMatchObject([{ details: { commit: landed, recovered: true } }])
		// 再按 merge 不會再推一次。
		expect(await admin.http('POST', mergePath(project.slug, changeSet.id), {})).toMatchObject({ status: 409, body: { code: 'change_set.closed' } })
		expect(pause.pushes()).toEqual([landed])
	})

	it('S6: a push the remote applies after the server was killed is settled by the startup fetch, and never merged twice (23 §5 item 5, D183, D229)', async () => {
		const project = await connectedProject({ workspace: true })
		const changeSet = await approvedChangeSet(project.slug, 'i18n')
		const before = remoteHead(project.remote)
		const pause = await hook(project.remote, { pause: 'pre-receive' })
		const merging = mergeInFlight(admin.http, project.slug, changeSet.id)
		await pause.paused()
		await server.crash()
		await merging
		// 遠端在伺服器已經不在之後才套用那次 push（ref 還是 base，租約符合）。
		await pause.release('accept')
		await restartAfterCrash(project.remote, pause)
		const landed = remoteHead(project.remote)
		expect(landed).not.toBe(before)
		expect(pause.pushes()).toEqual([landed])
		await waitUntil(async () => (await changeSetOf(project.slug, changeSet.id)).state === 'merged', 30_000, 'the startup recovery to mark the change set merged')
		expect(await changeSetOf(project.slug, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: landed, mergePending: null })
		expect(mergesOf(project.remote, changeSet.id)).toEqual([landed])
		expect(pause.pushes()).toEqual([landed])
		// 伺服器重新啟動之後照常運作：同一個專案的下一個變更集照常 merge。
		const next = await approvedChangeSet(project.slug, 'ui')
		const merged = await admin.http('POST', mergePath(project.slug, next.id), {})
		expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { changeSet: { state: 'merged' } } })
		expect(git(project.remote.path, 'rev-parse', `${merged.body.commit as string}^@`).trim()).toBe(landed)
	})

	it('leaves no push running at the remotes, including the ones the killed servers started (D229)', async () => {
		// 被 SIGKILL 的伺服器留下的孤兒 git push 和 receive-pack 都已經結束；沒有結束時 quiesceRemote 強制結束它們並丟出錯誤。
		for (const remote of remotes) await quiesceRemote(remote, { timeoutMs: 10_000 })
	})
})
