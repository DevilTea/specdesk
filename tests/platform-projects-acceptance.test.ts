import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { cp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { projectDataLayout } from '../src/server/projects/layout'
import { connectMcp, createAccountWithCli, startAcceptanceServer, type AcceptanceServer, type AcceptanceServerOptions, type HttpClient, type Json, type SignedInAccount } from './support/acceptance-server'
import { uniqueUsername } from './support/accounts'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, type BareRepository } from './support/g0'
import { git } from './support/git'
import { createTestCertificate, startGitHttpServer } from './support/git-http-server'
import { installRemoteHook, quiesceRemote, waitUntil, type RemoteHook } from './support/remote-hooks'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 第 0 階段的端到端驗收（P0-20，docs/plan/phase-0.md 的結束條件、D187、D228、D229）。打包後的伺服器當子程序（`.output`，
// `pnpm build` 產生），平台資料庫是 SQLite 或 PostgreSQL（`pnpm test:postgres`），遠端是本機的 bare repo（D26），不連外。
// 人透過 HTTP API、Agent 透過 MCP、部署的人透過 CLI 操作（D20、D193）；Workbench 的畫面由既有的 browser 驗收涵蓋。
//
// 情境：
// - S1 結束條件的主線：建立專案 → G0（repo 有 commit、沒有 Workspace，所以是「未初始化」，D175、D181）→ Agent 透過 MCP 開初始化
//   變更集寫入 Workspace（D214）→ 標成可以審查（D145）→ 另一位成員以職責身分核准（D124、D177、D182）→ merge → push。驗收照 RFC：
//   squash 成一個 commit、唯一的 parent 是原本的目標分支（D86）、只改 Workspace 資料夾（D70）、trailer 和簽章（22 §4.1、D128、
//   D129、D216）、bot 身分（23 §2 第 4 點、D217）、merge 之後刪掉遠端備份（D87）、專案變成「正常」（29 §8）、操作紀錄（22 §4）；
//   草稿和核准不足時 merge 回傳每一項診斷（22 §3），Agent token 不能核准也不能 merge（22 §1.2、§2）。
// - S5 push 被拒的兩種情況（23 §5 第 2 點、D183、D24、D206）：分支保護（pre-receive hook 拒絕）停止、不重試、回傳設定指引、記成
//   退回、專案不變成認證失效；non-fast-forward（hook 停住第一次 push，期間推進一個外部 commit，租約真的過時）重新 fetch、同步、
//   重試，結果疊在外部 commit 上。認證通過但沒有寫入權限（HTTPS 的 403）也是權限造成的拒絕，同樣停止、不重試、不是認證失效
//   （D227）；token 不被接受（401）才是認證失效（D119）。
// - S6 崩潰復原（23 §5 第 5 點、D183、D219、D229）：三個時間點都是 hook 停住之後對伺服器程序 SIGKILL，再重新啟動；不會 merge 兩次。
//   - push 前：push 已經送出、停在遠端的 pre-receive（還沒套用），伺服器被砍之後遠端拒絕。「記下 commit、還沒開始 git push」那一點
//     由程序內的測試涵蓋（tests/platform-projects-merge-crash-and-queue.test.ts 的「a crash after recording the merge but before the push …」）。
//   - push 後：遠端已經更新 ref、停在 post-receive，伺服器還沒記下結果。
//   - 遠端稍後才套用：以重新啟動的伺服器第一次看遠端為準，重新啟動時那次 push 還停在 pre-receive，目標分支還是 base，結果不明、
//     寫入擋住；之後遠端才套用，再按 merge（或下一次 fetch）確定成已 merge，不再 push。結果不明時放棄、之後才落地的情況照 D219。
// - S2 同步和衝突（23 §4；D133、D176、D221、D182、D127）：沒有衝突的同步 replay 到新的 base、核准照樣有效；雙方改成相同內容不算衝突；
//   真的衝突標出資源、HTTP 和 MCP 都看得到雙方的版本、檔案裡沒有衝突標記、擋住 merge、重新啟動之後還在；以目標分支的版本為基礎重新
//   撰寫或直接採用目標分支的版本都算一次寫入（序號加一、核准作廢）。
// - S3 改目標（23 §3 第 6 點、§5.1；D83、D182）：初始化時把 release/* 登記成長期分支，透過 HTTP 建立 release/1.0，Agent 透過 MCP 改目標；
//   目標世代加一、舊的核准作廢、帶舊世代的核准被拒，merge 只落在新的目標分支。
// - S4 備份還原（23 §3 第 7 點、§6；D87、D184、D208–D210、D216、D224）：資料目錄和資料庫都遺失的新平台用同一個 repo、同一個 slug 還原
//   成草稿、沒有核准、寫入者照帳號 ID、序號接下去、只採用 Workspace 的變更；只遺失資料目錄時自動重新 clone 並重建；從比較舊的資料目錄
//   備份還原時，靠簽章認得目標分支上自己的 merge（只有 SQLite）。merge 或放棄之後刪掉遠端備份。

/** 整條 Git 流程加上伺服器重新啟動的測試給明確的 timeout：CI 比本機慢很多。 */
const FLOW_MS = 120_000
/**
 * 等遠端備份的上限。服務在變更集最後一次改變（開啟、寫入、標成可以審查等）之後延遲 DEFAULT_BACKUP_DELAY_MS（10 秒）才推備份，
 * 每次改變都重新計時（D87：合併短時間內的多次寫入）；打包後的伺服器沒有設定可以調。
 */
const BACKUP_WAIT_MS = 40_000
const TRAILER_SIGNATURE = /^Specdesk-Signature: v1\.[0-9a-f]{16}\.[\w-]{43}$/u

/** 服務推遠端備份的延遲（DEFAULT_BACKUP_DELAY_MS）。 */
const BACKUP_DELAY_MS = 10_000

/** 一段時間內一直成立（等「不應該發生的事」沒有發生，例如被取消的備份；只能等滿這段時間）。 */
async function expectAbsentFor(condition: () => boolean, durationMs: number, what: string): Promise<void> {
	const until = Date.now() + durationMs
	while (Date.now() < until) {
		if (!condition()) throw new Error(`${what} appeared within ${durationMs} ms`)
		await new Promise(resolve => setTimeout(resolve, 250))
	}
}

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

/**
 * 在遠端的工作目錄直接改檔案、commit、push 到 `branch`（繞過 specdesk 的人或程式碼 PR，23 §4 第 4 點）。回傳新的 commit。
 */
function pushToRemote(remote: BareRepository, mutate: (workTree: string) => void, branch = 'main'): string {
	git(remote.workTree, 'fetch', '-q', 'origin')
	git(remote.workTree, 'checkout', '-q', '-B', branch, `origin/${branch}`)
	mutate(remote.workTree)
	git(remote.workTree, 'add', '-A')
	git(remote.workTree, 'commit', '-q', '-m', `upstream change on ${branch}`)
	git(remote.workTree, 'push', '-q', 'origin', branch)
	return git(remote.workTree, 'rev-parse', 'HEAD').trim()
}

/** 改 Workspace 以外的檔案（目標分支前進，例如程式碼 PR merge 進來）。 */
function pushOutsideCommit(remote: BareRepository, branch = 'main'): string {
	return pushToRemote(remote, workTree => writeFileSync(join(workTree, 'README.md'), `# spec\n\n${randomBytes(4).toString('hex')}\n`), branch)
}

/** 直接改遠端分支上的 Workspace 設定（`workspace.json`）。 */
function pushWorkspaceEdit(remote: BareRepository, edit: (settings: Json) => void, branch = 'main'): string {
	return pushToRemote(remote, (workTree) => {
		const path = join(workTree, '.specdesk', 'workspace.json')
		const settings = JSON.parse(readFileSync(path, 'utf8')) as Json
		edit(settings)
		writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`)
	}, branch)
}

/** 遠端某個 commit 上的 Workspace 設定。 */
function workspaceAt(remote: BareRepository, revision: string): Json {
	return JSON.parse(git(remote.path, 'show', `${revision}:.specdesk/workspace.json`)) as Json
}

describe.each(TEST_DATABASE_KINDS)('end-to-end acceptance on %s (P0-20)', { timeout: FLOW_MS }, (kind) => {
	let target: TestDatabaseTarget
	let server: AcceptanceServer
	let admin: SignedInAccount
	/** 這組測試的伺服器上的平台管理員（輔助函式的預設值；函式參數的 `admin` 可以換成別的平台的管理員）。 */
	const mainAdmin = (): SignedInAccount => admin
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
		// 被 SIGKILL 的伺服器留下的孤兒 git push、receive-pack 和 hook 都要已經結束（D229）：還在跑的話 quiesceRemote 強制結束它們，
		// 這裡在清掉所有暫存目錄之後讓整組測試失敗。
		const lingering: unknown[] = []
		for (const remote of remotes.splice(0)) {
			try {
				await quiesceRemote(remote, { timeoutMs: 10_000 })
			}
			catch (error) {
				lingering.push(error)
			}
			await remote.dispose()
		}
		await target?.dispose()
		expect(lingering).toEqual([])
	}, FLOW_MS)

	async function hook(remote: BareRepository, options: Parameters<typeof installRemoteHook>[1]): Promise<RemoteHook> {
		const installed = await installRemoteHook(remote, options)
		hooks.push(installed)
		return installed
	}

	/**
	 * 建立專案並透過 HTTP 走完 G0（本機 repo 不需要認證）。`workspace` 時遠端已經有 Workspace，clone 之後就是「正常」。`remote`、
	 * `slug` 給了時沿用（新平台接回同一個 repo），`as` 是在哪個平台、以哪位平台管理員建立（預設是這組測試的伺服器）。
	 */
	async function connectedProject(options: Readonly<{ workspace: boolean; remote?: BareRepository; slug?: string; as?: SignedInAccount }>): Promise<Readonly<{ slug: string; id: string; remote: BareRepository; phase: string }>> {
		const admin = options.as ?? mainAdmin()
		const remote = options.remote ?? await createBareRepository({ prepare: async (workTree) => {
			await writeFile(join(workTree, 'README.md'), '# spec\n')
			if (options.workspace) await writeCurrentWorkspace(join(workTree, '.specdesk'))
		} })
		if (!remotes.includes(remote)) remotes.push(remote)
		const slug = options.slug ?? `acc-${randomBytes(4).toString('hex')}`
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

	async function settingsRoleId(slug: string, admin: SignedInAccount = mainAdmin()): Promise<string> {
		const roles = await admin.http('GET', `/api/projects/${slug}/roles`)
		return (roles.body.roles as Json[]).find(role => role.template === 'project-settings')!.id as string
	}

	async function changeSetOf(slug: string, id: string, admin: SignedInAccount = mainAdmin()): Promise<Json> {
		const answered = await admin.http('GET', `/api/projects/${slug}/change-sets/${id}`)
		expect(answered.status, JSON.stringify(answered.body)).toBe(200)
		return answered.body.changeSet as Json
	}

	/** 專案管理開一個變更集、啟用一個模組（Workspace 設定，分類 config）、標成可以審查，再用「專案設定」職責核准（預設允許核准自己的變更）。 */
	async function approvedChangeSet(slug: string, module: 'ui' | 'api' | 'i18n' | 'test', admin: SignedInAccount = mainAdmin()): Promise<Json> {
		const opened = await admin.http('POST', `/api/projects/${slug}/change-sets`, { title: `啟用 ${module} 模組` })
		expect(opened.status, JSON.stringify(opened.body)).toBe(201)
		const id = opened.body.changeSet.id as string
		const written = await admin.http('POST', `/api/projects/${slug}/change-sets/${id}/workspace`, { change: { op: 'enable_module', module } })
		expect(written.status, JSON.stringify(written.body)).toBe(200)
		const ready = await admin.http('POST', `/api/projects/${slug}/change-sets/${id}/ready`)
		expect(ready.status, JSON.stringify(ready.body)).toBe(200)
		const approved = await admin.http('POST', `/api/projects/${slug}/change-sets/${id}/approvals`, { writeSequence: ready.body.changeSet.writeSequence, targetGeneration: ready.body.changeSet.targetGeneration, roleIds: [await settingsRoleId(slug, admin)] })
		expect(approved.status, JSON.stringify(approved.body)).toBe(201)
		expect(approved.body.evaluation.satisfied).toBe(true)
		return ready.body.changeSet as Json
	}

	async function auditOf(slug: string, changeSetId: string, admin: SignedInAccount = mainAdmin()): Promise<Json[]> {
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
		// commit message（22 §4.1）：標題是變更集的標題，最後一段是 trailer，照固定的順序：格式版本、種類、變更集、目標分支、作者（透過
		// Agent token 的專案管理）、核准人（以職責身分、對哪個分類）、執行 merge 的人，最後一行是服務的簽章（D216）。人都寫成顯示名稱
		// 加 `<account:ID>`。git 自己也認得這一段是 trailer。
		const message = git(remote.path, 'show', '-s', '--format=%B', commit).trimEnd().split('\n')
		expect(message[0]).toBe('初始化 Workspace')
		expect(message[1]).toBe('')
		const trailers = message.slice(message.lastIndexOf('') + 1)
		expect(trailers.slice(0, -1)).toEqual([
			'Specdesk-Format: 1',
			'Specdesk-Kind: change-set',
			`Specdesk-Change-Set: ${id}`,
			'Specdesk-Target: main',
			`Specdesk-Author: ${admin.displayName} <account:${admin.id}> via agent-token:${tokenId}`,
			`Specdesk-Approved-By: ${reviewer.displayName} <account:${reviewer.id}> as Settings approver for config`,
			`Specdesk-Merged-By: ${admin.displayName} <account:${admin.id}>`,
		])
		expect(trailers.at(-1)).toMatch(TRAILER_SIGNATURE)
		expect(git(remote.path, 'show', '-s', '--format=%(trailers:only,unfold)', commit).trimEnd().split('\n')).toEqual(trailers)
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
		// 只 push 了一次（不重試），遠端沒有動；變更集照常開啟，沒有結果不明的紀錄；專案沒有變成認證失效。這裡是遠端 pre-receive 的
		// 拒絕；認證通過但沒有寫入權限的拒絕（D227）在下一個 PR 驗收。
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
		// 第一次 push 停在遠端的 pre-receive；這段期間有人推了程式碼（例如 PR merge 進來）。放行之後遠端更新 ref 時發現目標分支已經
		// 不是 push 帶的舊值（ref transaction 的 old value 不符，`[remote rejected] … (incorrect old value provided)`），拒絕這次 push。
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

	/** 結果不明的期間：寫入、改標題、撤回核准一律拒絕（23 §5 第 5 點、D182、D212），寫入不會被吃掉。 */
	async function expectChangesRefused(slug: string, id: string): Promise<void> {
		const base = `/api/projects/${slug}/change-sets/${id}`
		expect(await admin.http('POST', `${base}/workspace`, { change: { op: 'enable_module', module: 'test' } })).toMatchObject({ status: 409, body: { code: 'change_set.merge_pending' } })
		expect(await admin.http('PATCH', base, { title: '新標題' })).toMatchObject({ status: 409, body: { code: 'change_set.merge_pending' } })
		expect(await admin.http('DELETE', `${base}/approvals`)).toMatchObject({ status: 409, body: { code: 'change_set.merge_pending' } })
	}

	it('S6 before the push lands: a server killed while its push waits at the remote, refused afterwards, keeps the result unknown after a restart; changes wait and merging again pushes the same commit once (23 §5 item 5, D183, D229)', async () => {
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
		// 目標分支還是 base：push 帶租約，結果不明，記下的 commit 留著（23 §5 第 5 點）。
		const pending = (await changeSetOf(project.slug, changeSet.id)).mergePending as Json | null
		expect(pending).toMatchObject({ targetBranch: 'main' })
		const recorded = pending!.commit as string
		expect(pause.pushes()).toEqual([recorded])
		await expectChangesRefused(project.slug, changeSet.id)
		// 再按一次 merge：推同一個 commit（同一個租約），遠端只有一個 squash commit。
		const merged = await admin.http('POST', mergePath(project.slug, changeSet.id), {})
		expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { commit: recorded, changeSet: { state: 'merged' } } })
		expect(remoteHead(project.remote)).toBe(recorded)
		expect(pause.pushes()).toEqual([recorded, recorded])
		expect(mergesOf(project.remote, changeSet.id)).toEqual([recorded])
		expect((await auditOf(project.slug, changeSet.id)).filter(event => event.action === 'change_set.merged')).toMatchObject([{ details: { commit: recorded, repushed: true } }])
	})

	it('S6 after the push lands: a server killed before it recorded the merge marks the change set merged on restart, deletes the backup, and never pushes again (23 §5 item 5, D183, D87, D229)', async () => {
		const project = await connectedProject({ workspace: true })
		const changeSet = await approvedChangeSet(project.slug, 'api')
		// 先等遠端備份推上去：確定成已 merge 之後要刪掉它（D87）。
		await waitUntil(() => remoteBackup(project.remote, changeSet.id) !== '', BACKUP_WAIT_MS, 'the remote backup of the change set')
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
		// 啟動時先 fetch：目標分支含有記下的那個 commit，就是落地了，標成已 merge（以遠端 Git 為準）。這裡靠的是記下的 commit；資料庫
		// 沒有記下時靠簽章認得自己的 merge（D216），那條路徑由程序內的測試涵蓋（tests/platform-projects-merge-unknown-results.test.ts）。
		await waitUntil(async () => (await changeSetOf(project.slug, changeSet.id)).state === 'merged', 30_000, 'the startup recovery to mark the change set merged')
		expect(await changeSetOf(project.slug, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: landed, mergePending: null })
		expect(pause.pushes()).toEqual([landed])
		expect(remoteHead(project.remote)).toBe(landed)
		expect(mergesOf(project.remote, changeSet.id)).toEqual([landed])
		expect((await auditOf(project.slug, changeSet.id)).filter(event => event.action === 'change_set.merged')).toMatchObject([{ details: { commit: landed, recovered: true } }])
		await waitUntil(() => remoteBackup(project.remote, changeSet.id) === '', 30_000, 'the remote backup to be deleted after the recovered merge')
		// 再按 merge 不會再推一次。
		expect(await admin.http('POST', mergePath(project.slug, changeSet.id), {})).toMatchObject({ status: 409, body: { code: 'change_set.closed' } })
		expect(pause.pushes()).toEqual([landed])
	})

	/** pre-receive 停住時 SIGKILL 伺服器，在那次 push 還停著時重新啟動。回傳停住的 hook 和 push 之前的目標分支。 */
	async function crashWithPushPaused(project: Readonly<{ slug: string; remote: BareRepository }>, changeSetId: string): Promise<Readonly<{ pause: RemoteHook; before: string }>> {
		const before = remoteHead(project.remote)
		const pause = await hook(project.remote, { pause: 'pre-receive' })
		const merging = mergeInFlight(admin.http, project.slug, changeSetId)
		await pause.paused()
		await server.crash()
		await merging
		await server.expireLease()
		await server.start()
		// 等重新啟動的伺服器第一次 fetch 完成（這時那次 push 還停著，它看到的目標分支是 base），之後才讓遠端套用；否則啟動時的
		// fetch 可能晚到、直接看到已經套用的結果。
		await waitUntil(async () => (await admin.http('GET', `/api/projects/${project.slug}/repository`)).body.fetch?.ok === true, 30_000, 'the first fetch of the restarted server')
		return { pause, before }
	}

	it('S6 the remote applies later: restarted while the push still waits, the server keeps the result unknown; once the remote applies it, merging again settles it without pushing (23 §5 item 5, D183, D229)', async () => {
		const project = await connectedProject({ workspace: true })
		const changeSet = await approvedChangeSet(project.slug, 'i18n')
		const { pause, before } = await crashWithPushPaused(project, changeSet.id)
		// 重新啟動的伺服器看到的目標分支還是 base：結果不明，變更集不接受任何改變。
		expect(remoteHead(project.remote)).toBe(before)
		const pending = (await changeSetOf(project.slug, changeSet.id)).mergePending as Json | null
		expect(pending).toMatchObject({ targetBranch: 'main' })
		const recorded = pending!.commit as string
		await expectChangesRefused(project.slug, changeSet.id)
		// 遠端這時才套用那次 push（ref 還是 base，租約符合）。
		await pause.release('accept')
		await pause.quiesce()
		await quiesceRemote(project.remote)
		expect(remoteHead(project.remote)).toBe(recorded)
		// 再按 merge：fetch 之後看到記下的 commit 在目標分支上，確定成已 merge，不再 push。伺服器也可能先自己確定了：`fetch.ok` 在啟動那次
		// fetch 的後續步驟之前就看得到，而 git 2.56 起，用 URL 推送成功也會更新本機的遠端追蹤分支，留下來的那個 push 一落地，後續步驟就看得到。
		// 這時按 merge 會說變更集已經 merge；兩種都對，都只能有原本那一次 push。
		const merged = await admin.http('POST', mergePath(project.slug, changeSet.id), {})
		if (merged.status === 409) expect(merged.body, JSON.stringify(merged.body)).toMatchObject({ code: 'change_set.closed' })
		else expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { commit: recorded, recovered: true } })
		expect(await changeSetOf(project.slug, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: recorded, mergePending: null })
		expect(pause.pushes()).toEqual([recorded])
		expect(mergesOf(project.remote, changeSet.id)).toEqual([recorded])
		// 伺服器重新啟動之後照常運作：同一個專案的下一個變更集照常 merge，疊在那個 commit 上。
		const next = await approvedChangeSet(project.slug, 'ui')
		const nextMerged = await admin.http('POST', mergePath(project.slug, next.id), {})
		expect(nextMerged, JSON.stringify(nextMerged.body)).toMatchObject({ status: 200, body: { changeSet: { state: 'merged' } } })
		expect(git(project.remote.path, 'rev-parse', `${nextMerged.body.commit as string}^@`).trim()).toBe(recorded)
	})

	it('S6 the remote applies later after the change set was abandoned: the next fetch marks it merged and logs that it was abandoned (D219, 23 §5 item 5, D229)', async () => {
		const project = await connectedProject({ workspace: true })
		const changeSet = await approvedChangeSet(project.slug, 'test')
		const { pause, before } = await crashWithPushPaused(project, changeSet.id)
		expect(remoteHead(project.remote)).toBe(before)
		const recorded = ((await changeSetOf(project.slug, changeSet.id)).mergePending as Json).commit as string
		// 結果不明的期間可以放棄（D219）；內容都在記下的 commit 裡，紀錄留著。
		const abandoned = await admin.http('POST', `/api/projects/${project.slug}/change-sets/${changeSet.id}/abandon`)
		expect(abandoned, JSON.stringify(abandoned.body)).toMatchObject({ status: 200, body: { changeSet: { state: 'abandoned', mergePending: { commit: recorded } } } })
		// 之後遠端套用了那次 push：下一次 fetch（這裡由另一個變更集的同步觸發，伺服器不重新啟動）改標成已 merge，記進操作紀錄。
		await pause.release('accept')
		await pause.quiesce()
		await quiesceRemote(project.remote)
		expect(remoteHead(project.remote)).toBe(recorded)
		const other = await admin.http('POST', `/api/projects/${project.slug}/change-sets`, { title: '觸發 fetch' })
		expect(other.status, JSON.stringify(other.body)).toBe(201)
		expect((await admin.http('POST', `/api/projects/${project.slug}/change-sets/${other.body.changeSet.id as string}/sync`)).status).toBe(200)
		await waitUntil(async () => (await changeSetOf(project.slug, changeSet.id)).state === 'merged', 30_000, 'the fetch to mark the abandoned change set merged')
		expect(await changeSetOf(project.slug, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: recorded, mergePending: null })
		expect((await auditOf(project.slug, changeSet.id)).filter(event => event.action === 'change_set.merged')).toMatchObject([{ details: { commit: recorded, recovered: true, previousState: 'abandoned' } }])
		expect(pause.pushes()).toEqual([recorded])
		expect(mergesOf(project.remote, changeSet.id)).toEqual([recorded])
	})

	// ---- S2 同步和衝突（23 §4；D133、D176、D221、D182、D127） ----

	const changeSetPath = (slug: string, id: string) => `/api/projects/${slug}/change-sets/${id}`

	/** 在變更集裡啟用一個模組（Workspace 設定）；`expectedRevision` 是以哪個版本為基礎重新撰寫。 */
	async function enableModule(slug: string, id: string, module: string, options: Readonly<{ expectedRevision?: string; as?: SignedInAccount }> = {}): Promise<Json> {
		const written = await (options.as ?? admin).http('POST', `${changeSetPath(slug, id)}/workspace`, { change: { op: 'enable_module', module }, ...(options.expectedRevision ? { expectedRevision: options.expectedRevision } : {}) })
		expect(written.status, JSON.stringify(written.body)).toBe(200)
		return written.body
	}

	/** 以「專案設定」職責核准變更集目前的版本（帶目前的寫入序號和目標世代，D182）。 */
	async function approveCurrent(slug: string, id: string, as: SignedInAccount = admin): Promise<Json> {
		const current = await changeSetOf(slug, id, as)
		const approved = await as.http('POST', `${changeSetPath(slug, id)}/approvals`, { writeSequence: current.writeSequence, targetGeneration: current.targetGeneration, roleIds: [await settingsRoleId(slug, as)] })
		expect(approved.status, JSON.stringify(approved.body)).toBe(201)
		return approved.body.evaluation as Json
	}

	async function evaluationOf(slug: string, id: string, as: SignedInAccount = admin): Promise<Json> {
		const answered = await as.http('GET', `${changeSetPath(slug, id)}/approvals`)
		expect(answered.status, JSON.stringify(answered.body)).toBe(200)
		return answered.body.evaluation as Json
	}

	/** 變更集在伺服器資料目錄裡的 worktree 上的 `workspace.json`（檢查沒有衝突標記，23 §4 第 2 點）。 */
	function worktreeWorkspace(projectId: string, id: string, dataDirectory = server.dataDirectory): string {
		return readFileSync(join(projectDataLayout(dataDirectory, projectId).worktrees, id, '.specdesk', 'workspace.json'), 'utf8')
	}

	it('S2: a conflict-free sync replays onto the advanced target and keeps the approvals; the same change on both sides is no conflict (D133, D176, D221, D182)', async () => {
		const project = await connectedProject({ workspace: true })
		const changeSet = await approvedChangeSet(project.slug, 'ui')
		// 目標分支前進（Workspace 以外的檔案）：同步把變更集重新套用到新的 base，寫入序號不變，核准照樣有效（D133）。
		const upstream = pushOutsideCommit(project.remote)
		const synced = await admin.http('POST', `${changeSetPath(project.slug, changeSet.id)}/sync`)
		expect(synced.status, JSON.stringify(synced.body)).toBe(200)
		expect(await changeSetOf(project.slug, changeSet.id)).toMatchObject({ baseCommit: upstream, writeSequence: changeSet.writeSequence, conflicts: [], changedPaths: ['workspace.json'] })
		expect(await evaluationOf(project.slug, changeSet.id)).toMatchObject({ satisfied: true })
		const merged = await admin.http('POST', mergePath(project.slug, changeSet.id), {})
		expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { changeSet: { state: 'merged' } } })
		expect(git(project.remote.path, 'rev-parse', `${merged.body.commit as string}^@`).trim()).toBe(upstream)
		expect(workspaceAt(project.remote, 'main').modules).toEqual(['ui'])

		// 雙方改成相同的內容不算衝突（D221）：有人直接在 main 上寫了和變更集一模一樣的 workspace.json。
		const opened = await admin.http('POST', `/api/projects/${project.slug}/change-sets`, { title: '和目標分支相同的修改' })
		const same = opened.body.changeSet.id as string
		const sameSequence = ((await enableModule(project.slug, same, 'api')).changeSet as Json).writeSequence as number
		const content = worktreeWorkspace(project.id, same)
		const target = pushToRemote(project.remote, workTree => writeFileSync(join(workTree, '.specdesk', 'workspace.json'), content))
		expect((await admin.http('POST', `${changeSetPath(project.slug, same)}/sync`)).status).toBe(200)
		expect(await changeSetOf(project.slug, same)).toMatchObject({ baseCommit: target, conflicts: [], changedPaths: [], writeSequence: sameSequence })
	})

	it('S2: a real conflict marks the resource, shows both sides over HTTP and MCP, blocks the merge, survives a restart, and a rewrite on the target version resolves it as a write (23 §4, D176, D182, D127)', async () => {
		const project = await connectedProject({ workspace: true })
		const changeSet = await approvedChangeSet(project.slug, 'ui')
		const token = await admin.http('POST', `/api/projects/${project.slug}/tokens`, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['config.write'] })
		expect(token.status, JSON.stringify(token.body)).toBe(201)
		// 變更集自己的版本（我方）的 revision。
		const oursRevision = (await admin.http('GET', `${changeSetPath(project.slug, changeSet.id)}/workspace`)).body.workspace.revision as string
		// 有人直接在 main 上把同一個資源改成別的內容。
		const theirs = pushWorkspaceEdit(project.remote, (settings) => { settings.modules = ['api'] })
		expect((await admin.http('POST', `${changeSetPath(project.slug, changeSet.id)}/sync`)).status).toBe(200)
		// 衝突的資源標成「衝突中」；有衝突的同步不加寫入序號（D182）；base 是新的目標分支。
		expect(await changeSetOf(project.slug, changeSet.id)).toMatchObject({ baseCommit: theirs, writeSequence: changeSet.writeSequence, conflicts: [{ path: 'workspace.json' }] })
		// 雙方的版本：我方在 Git ref 裡，對方是新 base 上的內容；HTTP 和 MCP 看到的一樣（23 §4 第 1、2 點）。
		const conflicts = await admin.http('GET', `${changeSetPath(project.slug, changeSet.id)}/conflicts`)
		expect(conflicts.status, JSON.stringify(conflicts.body)).toBe(200)
		const [conflict] = conflicts.body.conflicts as Json[]
		expect(JSON.parse(conflict!.ours.content as string).modules).toEqual(['ui'])
		expect(JSON.parse(conflict!.theirs.content as string).modules).toEqual(['api'])
		expect(conflict!.ours.ref).toMatch(new RegExp(`^refs/specdesk/conflicts/${changeSet.id}/`, 'u'))
		const agent = await connectMcp(server.origin, project.slug, token.body.secret as string)
		try {
			const viaMcp = await agent.call('get_change_set_conflicts', { changeSetId: changeSet.id })
			expect(viaMcp.isError, JSON.stringify(viaMcp.body)).toBe(false)
			expect(viaMcp.body.conflicts).toEqual(conflicts.body.conflicts)
		}
		finally { await agent.close() }
		// 檔案裡沒有衝突標記，worktree 是目標分支的版本（重新撰寫要以它為基礎）。
		expect(worktreeWorkspace(project.id, changeSet.id)).not.toContain('<<<<<<<')
		expect(JSON.parse(worktreeWorkspace(project.id, changeSet.id)).modules).toEqual(['api'])
		// 衝突沒解完不能 merge（22 §3）。
		const blocked = await admin.http('POST', mergePath(project.slug, changeSet.id), {})
		expect(blocked).toMatchObject({ status: 409, body: { code: 'merge.restrictions' } })
		expect((blocked.body.diagnostics as Json[]).map(item => item.code)).toContain('merge.conflicts')
		// 伺服器崩潰之後衝突照樣在（雙方都在 Git 物件裡，23 §4 第 2 點）：SIGKILL、重新啟動，等啟動時的 fetch 做完再看（目標分支沒有前進，不會再同步）。
		await server.crash()
		await server.expireLease()
		await server.start()
		await waitUntil(async () => (await admin.http('GET', `/api/projects/${project.slug}/repository`)).body.fetch?.ok === true, 30_000, 'the first fetch of the restarted server')
		expect((await changeSetOf(project.slug, changeSet.id)).conflicts).toMatchObject([{ path: 'workspace.json' }])
		expect((await admin.http('GET', `${changeSetPath(project.slug, changeSet.id)}/conflicts`)).body.conflicts).toEqual(conflicts.body.conflicts)
		// 重新撰寫要以目標分支上的版本為基礎（23 §4 第 1 點）：寫入衝突中的資源一律要帶目標版本的 expectedRevision，沒帶或帶我方版本的
		// revision 都被拒，回傳衝突的診斷，衝突照樣在（D230）。
		for (const extra of [{ expectedRevision: oursRevision }, {}]) {
			const unbased = await admin.http('POST', `${changeSetPath(project.slug, changeSet.id)}/workspace`, { change: { op: 'enable_module', module: 'ui' }, ...extra })
			expect(unbased, JSON.stringify(extra)).toMatchObject({ status: 409, body: { code: 'workspace.revision_conflict' } })
		}
		expect(await changeSetOf(project.slug, changeSet.id)).toMatchObject({ writeSequence: changeSet.writeSequence, conflicts: [{ path: 'workspace.json' }] })
		// 以目標分支的版本（它的 revision）為基礎重新撰寫：解決衝突、算一次寫入，核准作廢（D124、D182）。
		const targetVersion = await admin.http('GET', `${changeSetPath(project.slug, changeSet.id)}/workspace`)
		const resolved = await enableModule(project.slug, changeSet.id, 'ui', { expectedRevision: targetVersion.body.workspace.revision as string })
		expect(resolved.changeSet).toMatchObject({ writeSequence: changeSet.writeSequence + 1, conflicts: [] })
		expect(await evaluationOf(project.slug, changeSet.id)).toMatchObject({ satisfied: false })
		expect(await approveCurrent(project.slug, changeSet.id)).toMatchObject({ satisfied: true })
		const merged = await admin.http('POST', mergePath(project.slug, changeSet.id), {})
		expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { changeSet: { state: 'merged' } } })
		expect(git(project.remote.path, 'rev-parse', `${merged.body.commit as string}^@`).trim()).toBe(theirs)
		expect(workspaceAt(project.remote, 'main').modules).toEqual(['ui', 'api'])
	})

	it('S2: taking the target version through MCP resolves the conflict as a write and voids the approvals; abandoning then deletes the backup (23 §4 item 2, D182, D87)', async () => {
		const project = await connectedProject({ workspace: true })
		const changeSet = await approvedChangeSet(project.slug, 'i18n')
		await waitUntil(() => remoteBackup(project.remote, changeSet.id) !== '', BACKUP_WAIT_MS, 'the remote backup of the change set')
		pushWorkspaceEdit(project.remote, (settings) => { settings.modules = ['test'] })
		const token = await admin.http('POST', `/api/projects/${project.slug}/tokens`, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['config.write'] })
		const agent = await connectMcp(server.origin, project.slug, token.body.secret as string)
		try {
			expect(await agent.call('sync_change_set', { changeSetId: changeSet.id })).toMatchObject({ isError: false })
			expect((await changeSetOf(project.slug, changeSet.id)).conflicts).toMatchObject([{ path: 'workspace.json' }])
			const accepted = await agent.call('accept_target_version', { changeSetId: changeSet.id, path: 'workspace.json' })
			expect(accepted.isError, JSON.stringify(accepted.body)).toBe(false)
		}
		finally { await agent.close() }
		// 採用目標分支的版本也算一次寫入（序號加一、核准作廢），變更集相對新的 base 沒有差異了。
		expect(await changeSetOf(project.slug, changeSet.id)).toMatchObject({ writeSequence: changeSet.writeSequence + 1, conflicts: [], changedPaths: [] })
		expect(((await evaluationOf(project.slug, changeSet.id)).approvals as Json[]).filter(item => item.current)).toEqual([])
		// 放棄之後刪掉遠端備份（D87）。
		const abandoned = await admin.http('POST', `${changeSetPath(project.slug, changeSet.id)}/abandon`)
		expect(abandoned, JSON.stringify(abandoned.body)).toMatchObject({ status: 200, body: { changeSet: { state: 'abandoned' } } })
		await waitUntil(() => remoteBackup(project.remote, changeSet.id) === '', 30_000, 'the remote backup to be deleted after abandoning')
		// 採用目標版本那次寫入排了一次延遲的備份：放棄要取消它，超過備份延遲之後遠端照樣沒有這個變更集的備份。
		await expectAbsentFor(() => remoteBackup(project.remote, changeSet.id) === '', BACKUP_DELAY_MS + 3_000, 'the backup of the abandoned change set')
	})

	// ---- S3 改目標（23 §3 第 6 點、§5.1；D83、D182） ----

	it('S3: retargets through MCP onto a long-lived branch created over HTTP: the generation goes up, old approvals stop counting, and the merge lands on the new target only (D83, D182)', async () => {
		// 初始化變更集把 release/* 登記成長期分支、也是變更集能 merge 到的分支（D28、D83、D189）。
		const project = await connectedProject({ workspace: false })
		expect(project.phase).toBe('uninitialized')
		const init = (await admin.http('POST', `/api/projects/${project.slug}/change-sets`, { title: '初始化 Workspace' })).body.changeSet as Json
		expect((await admin.http('POST', `${changeSetPath(project.slug, init.id)}/workspace`, { change: { op: 'initialize' } })).status).toBe(200)
		const branches = await admin.http('POST', `${changeSetPath(project.slug, init.id)}/workspace`, { change: { op: 'update', branches: { longLived: ['main', 'release/*'], changeSetTargets: ['main', 'release/*'] } } })
		expect(branches.status, JSON.stringify(branches.body)).toBe(200)
		expect((await admin.http('POST', `${changeSetPath(project.slug, init.id)}/ready`)).status).toBe(200)
		await approveCurrent(project.slug, init.id)
		expect((await admin.http('POST', mergePath(project.slug, init.id), {})).status).toBe(200)

		// 建立長期分支要 branch.create（D180）：專案管理給自己一個帶這個權限的職責，再從 main 開出 release/1.0（23 §5.1 第 5 點）。
		const role = await admin.http('POST', `/api/projects/${project.slug}/roles`, { name: 'Branch creator', permissions: ['branch.create'] })
		expect(role.status, JSON.stringify(role.body)).toBe(201)
		const members = await admin.http('GET', `/api/projects/${project.slug}/members`)
		const mine = (members.body.members as Json[]).find(member => member.accountId === admin.id)!
		const roleIds = [...(mine.roleIds as string[]), role.body.role.id as string]
		const updated = await admin.http('PATCH', `/api/projects/${project.slug}/members/${admin.id}`, { roleIds })
		expect(updated.status, JSON.stringify(updated.body)).toBe(200)
		const created = await admin.http('POST', `/api/projects/${project.slug}/branches`, { name: 'release/1.0', from: { branch: 'main' } })
		expect(created.status, JSON.stringify(created.body)).toBe(201)
		const releaseTip = pushOutsideCommit(project.remote, 'release/1.0')
		const mainBefore = remoteHead(project.remote)

		// Agent 透過 MCP 開變更集（目標是預設的 main）、寫入、標成可以審查；專案管理核准（目標世代 0）。
		const token = await admin.http('POST', `/api/projects/${project.slug}/tokens`, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['config.write'] })
		const agent = await connectMcp(server.origin, project.slug, token.body.secret as string)
		let id: string
		let before: Json
		try {
			const opened = await agent.call('open_change_set', { title: '延到 1.0' })
			expect(opened, JSON.stringify(opened.body)).toMatchObject({ isError: false, body: { changeSet: { targetBranch: 'main' } } })
			id = opened.body.changeSet.id as string
			expect((await agent.call('update_workspace_settings', { changeSetId: id, change: { op: 'enable_module', module: 'ui' } })).isError).toBe(false)
			expect((await agent.call('mark_change_set_ready', { changeSetId: id })).isError).toBe(false)
			before = await changeSetOf(project.slug, id)
			expect(await approveCurrent(project.slug, id)).toMatchObject({ satisfied: true })
			// 改目標：權限和開變更集相同，所以 Agent 也能改（D182）；replay 到新目標，目標世代加一，寫入序號不變。
			const moved = await agent.call('retarget_change_set', { changeSetId: id, targetBranch: 'release/1.0' })
			expect(moved, JSON.stringify(moved.body)).toMatchObject({ isError: false, body: { changeSet: { targetBranch: 'release/1.0', targetGeneration: before.targetGeneration + 1, writeSequence: before.writeSequence, baseCommit: releaseTip, conflicts: [] } } })
		}
		finally { await agent.close() }
		// 舊的核准不再算數；帶舊的目標世代核准被拒（23 §3 第 8 點）。
		expect(await evaluationOf(project.slug, id)).toMatchObject({ satisfied: false })
		const stale = await admin.http('POST', `${changeSetPath(project.slug, id)}/approvals`, { writeSequence: before.writeSequence, targetGeneration: before.targetGeneration, roleIds: [await settingsRoleId(project.slug)] })
		expect(stale, JSON.stringify(stale.body)).toMatchObject({ status: 409, body: { code: 'approval.stale' } })
		expect(await approveCurrent(project.slug, id)).toMatchObject({ satisfied: true })
		// merge 只落在新的目標分支，main 不動。
		const merged = await admin.http('POST', mergePath(project.slug, id), {})
		expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { changeSet: { state: 'merged', targetBranch: 'release/1.0' } } })
		const commit = merged.body.commit as string
		expect(remoteHead(project.remote, 'release/1.0')).toBe(commit)
		expect(git(project.remote.path, 'rev-parse', `${commit}^@`).trim()).toBe(releaseTip)
		expect(remoteHead(project.remote)).toBe(mainBefore)
		expect(git(project.remote.path, 'show', '-s', '--format=%B', commit)).toContain('Specdesk-Target: release/1.0\n')
		expect(mergesOf(project.remote, id, 'release/1.0')).toEqual([commit])
		expect(mergesOf(project.remote, id)).toEqual([])
	})

	// ---- S4 備份還原（23 §3 第 7 點、§6；D87、D184、D208–D210、D216、D224） ----

	/** 另一個平台：自己的資料庫和資料目錄，同一把 SPECDESK_SECRET_KEY（金鑰另外保管，25 §2）。 */
	async function otherPlatform(options: AcceptanceServerOptions = {}): Promise<Readonly<{ target: TestDatabaseTarget; server: AcceptanceServer; admin: SignedInAccount; close: () => Promise<void> }>> {
		const otherTarget = await createTestDatabase(kind)
		let otherServer: AcceptanceServer | undefined
		try {
			otherServer = await startAcceptanceServer(otherTarget, options)
			const otherAdmin = await createAccountWithCli(otherServer, uniqueUsername('admin'), { admin: true })
			const started = otherServer
			return { target: otherTarget, server: started, admin: otherAdmin, close: async () => {
				await started.close()
				await otherTarget.dispose()
			} }
		}
		catch (error) {
			await otherServer?.close()
			await otherTarget.dispose()
			throw error
		}
	}

	it('S4: a new platform that lost the data directory and the database restores the remote backups as drafts without approvals, adopting only Workspace changes, then merges (D87, D184, D182; 23 §3 item 7)', async () => {
		// 原本的平台：一位作者和專案管理各寫一次（寫入序號 2），標成可以審查並核准。
		const lost = await otherPlatform()
		let restored: Awaited<ReturnType<typeof otherPlatform>> | undefined
		try {
			const project = await connectedProject({ workspace: true, as: lost.admin })
			const writer = await createAccountWithCli(lost.server, uniqueUsername('writer'))
			expect((await lost.admin.http('POST', `/api/projects/${project.slug}/members`, { account: writer.username, roleIds: [await settingsRoleId(project.slug, lost.admin)] })).status).toBe(201)
			const opened = await writer.http('POST', `/api/projects/${project.slug}/change-sets`, { title: '要還原的變更集' })
			expect(opened.status, JSON.stringify(opened.body)).toBe(201)
			const id = opened.body.changeSet.id as string
			await enableModule(project.slug, id, 'ui', { as: writer })
			await enableModule(project.slug, id, 'api', { as: lost.admin })
			expect((await writer.http('POST', `${changeSetPath(project.slug, id)}/ready`)).status).toBe(200)
			await approveCurrent(project.slug, id, lost.admin)
			await waitUntil(() => {
				const backup = remoteBackup(project.remote, id)
				return backup !== '' && JSON.stringify(workspaceAt(project.remote, backup).modules) === JSON.stringify(['ui', 'api'])
			}, BACKUP_WAIT_MS, 'the backup of both writes')
			// 有 push 權限的人另外推了一個備份 ref：除了 Workspace 也改了 CI 設定檔，trailer 寫得像服務推的，但沒有簽章。
			const forgedId = '019a0000-0000-7000-8000-00000000f0f0'
			const base = remoteHead(project.remote)
			git(project.remote.workTree, 'fetch', '-q', 'origin')
			git(project.remote.workTree, 'checkout', '-q', '--detach', base)
			writeFileSync(join(project.remote.workTree, 'evil.yml'), 'on: push\n')
			const forgedPath = join(project.remote.workTree, '.specdesk', 'workspace.json')
			writeFileSync(forgedPath, `${JSON.stringify({ ...JSON.parse(readFileSync(forgedPath, 'utf8')) as Json, modules: ['test'] }, null, 2)}\n`)
			git(project.remote.workTree, 'add', '-A')
			git(project.remote.workTree, 'commit', '-q', '-m', ['外來的備份', '', 'Specdesk-Format: 1', 'Specdesk-Kind: change-set-backup', `Specdesk-Change-Set: ${forgedId}`, 'Specdesk-Target: main', `Specdesk-Base: ${base}`, 'Specdesk-Created-By: Someone <account:nobody-here>', 'Specdesk-Title: 外來的備份', 'Specdesk-Author: Someone <account:nobody-here>', ''].join('\n'))
			git(project.remote.workTree, 'push', '-q', 'origin', `HEAD:refs/specdesk/change-sets/${forgedId}`)
			// 原本的平台整個不見了：伺服器沒了，資料目錄和資料庫都遺失。
			await lost.server.crash()
			await quiesceRemote(project.remote)
			await lost.close()

			// 新的平台：同一個 repo、同一個 slug（簽章綁定 slug，D224），走完 G0 之後列出遠端的備份。
			restored = await otherPlatform()
			const again = await connectedProject({ workspace: true, remote: project.remote, slug: project.slug, as: restored.admin })
			expect(again.phase).toBe('ready')
			const backups = await restored.admin.http('GET', `/api/projects/${project.slug}/change-sets/backups`)
			expect(backups.status, JSON.stringify(backups.body)).toBe(200)
			const listed = backups.body.backups as Json[]
			expect(listed.find(item => item.id === id)).toMatchObject({ title: '要還原的變更集', targetBranch: 'main', createdBy: { accountId: writer.id } })
			expect(listed.find(item => item.id === forgedId)).toBeDefined()
			// 還原：草稿、沒有核准；寫入序號從備份簽進的序號接下去（2 → 3，D182、D210）；備份的建立者不是這個平台的成員，還原的人
			// 當建立者；寫入者照帳號 ID（不知道分類，算作每個分類的作者，D184、D178）。
			const back = await restored.admin.http('POST', `/api/projects/${project.slug}/change-sets/backups/${id}/restore`)
			expect(back, JSON.stringify(back.body)).toMatchObject({ status: 201, body: { changeSet: { id, state: 'open', draft: true, writeSequence: 3, targetGeneration: 0, title: '要還原的變更集', createdBy: { accountId: restored.admin.id } } } })
			const detail = await changeSetOf(project.slug, id, restored.admin)
			expect((detail.authors as Json[]).map(author => [author.accountId, author.categories]).sort()).toEqual([[lost.admin.id, ['*']], [writer.id, ['*']]].sort())
			// 這兩個帳號在新平台不存在：用備份 trailer 裡的顯示名稱顯示（D184）。
			expect((detail.authors as Json[]).find(author => author.accountId === writer.id)?.displayName).toBe(writer.displayName)
			expect((detail.authors as Json[]).find(author => author.accountId === lost.admin.id)?.displayName).toBe(lost.admin.displayName)
			expect(detail.changedPaths).toEqual(['workspace.json'])
			expect(((await evaluationOf(project.slug, id, restored.admin)).approvals as Json[])).toEqual([])
			expect((await restored.admin.http('GET', `${changeSetPath(project.slug, id)}/workspace`)).body.workspace.settings.modules).toEqual(['ui', 'api'])
			// 外來的備份：只採用 Workspace 資料夾內的變更，CI 設定檔不採用並記進操作紀錄（23 §3 第 7 點）。
			const forged = await restored.admin.http('POST', `/api/projects/${project.slug}/change-sets/backups/${forgedId}/restore`)
			expect(forged, JSON.stringify(forged.body)).toMatchObject({ status: 201, body: { changeSet: { id: forgedId, draft: true } } })
			expect((await changeSetOf(project.slug, forgedId, restored.admin)).changedPaths).toEqual(['workspace.json'])
			expect((await auditOf(project.slug, forgedId, restored.admin)).find(event => event.action === 'change_set.restored')).toMatchObject({ details: { ignoredPaths: ['evil.yml'] } })
			// 還原的變更集照常走完核准和 merge；merge 之後刪掉遠端備份（D87）。
			expect((await restored.admin.http('POST', `${changeSetPath(project.slug, id)}/ready`)).status).toBe(200)
			expect(await approveCurrent(project.slug, id, restored.admin)).toMatchObject({ satisfied: true })
			const merged = await restored.admin.http('POST', mergePath(project.slug, id), {})
			expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { changeSet: { state: 'merged' } } })
			expect(workspaceAt(project.remote, 'main').modules).toEqual(['ui', 'api'])
			await waitUntil(() => remoteBackup(project.remote, id) === '', 30_000, 'the remote backup to be deleted after the merge')
		}
		finally {
			await lost.close().catch(() => {})
			await restored?.close()
		}
	})

	it('S4: when only the data directory is lost, the server clones again and rebuilds the open change set from its own backup as a draft with the approvals voided, never adopting a forged one (23 §3 item 7, §6, D87, D184, D209, D210)', async () => {
		// 資料庫在資料目錄外面（PostgreSQL，或 SQLite 用 SPECDESK_DATABASE_URL 指到別處）。
		const platform = await otherPlatform({ databaseOutsideDataDirectory: true })
		try {
			const project = await connectedProject({ workspace: true, as: platform.admin })
			const changeSet = await approvedChangeSet(project.slug, 'ui', platform.admin)
			// 另一個開啟中的變更集：有 push 權限的人在它的備份上接了一個改過內容的 commit，trailer 照抄（簽章對不上新的 tree）。
			const other = (await platform.admin.http('POST', `/api/projects/${project.slug}/change-sets`, { title: '備份被接了外來的 commit' })).body.changeSet as Json
			await enableModule(project.slug, other.id, 'api', { as: platform.admin })
			await waitUntil(() => remoteBackup(project.remote, changeSet.id) !== '' && remoteBackup(project.remote, other.id) !== '', BACKUP_WAIT_MS, 'the remote backups of both change sets')
			const ours = remoteBackup(project.remote, other.id)
			git(project.remote.workTree, 'fetch', '-q', 'origin', `refs/specdesk/change-sets/${other.id}`)
			git(project.remote.workTree, 'checkout', '-q', '--detach', ours)
			const forgedPath = join(project.remote.workTree, '.specdesk', 'workspace.json')
			writeFileSync(forgedPath, `${JSON.stringify({ ...JSON.parse(readFileSync(forgedPath, 'utf8')) as Json, modules: ['api', 'test'] }, null, 2)}\n`)
			git(project.remote.workTree, 'commit', '-q', '-a', '-C', ours)
			const forged = git(project.remote.workTree, 'rev-parse', 'HEAD').trim()
			git(project.remote.workTree, 'push', '-q', 'origin', `HEAD:refs/specdesk/change-sets/${other.id}`)
			expect(await evaluationOf(project.slug, changeSet.id, platform.admin)).toMatchObject({ satisfied: true })
			await platform.server.stop()
			await rm(platform.server.dataDirectory, { recursive: true, force: true })
			await platform.server.start()
			// 啟動時 fetch：重新 clone，再從遠端備份重建開啟中的變更集（草稿、核准作廢、寫入序號加一）。
			await waitUntil(async () => (await changeSetOf(project.slug, changeSet.id, platform.admin)).restoredAt !== null, 30_000, 'the change set to be rebuilt from its backup')
			expect(await changeSetOf(project.slug, changeSet.id, platform.admin)).toMatchObject({ state: 'open', draft: true, readyAt: null, writeSequence: changeSet.writeSequence + 1, changedPaths: ['workspace.json'] })
			expect(await evaluationOf(project.slug, changeSet.id, platform.admin)).toMatchObject({ satisfied: false })
			expect((await platform.admin.http('GET', `${changeSetPath(project.slug, changeSet.id)}/workspace`)).body.workspace.settings.modules).toEqual(['ui'])
			expect(JSON.parse(worktreeWorkspace(project.id, changeSet.id, platform.server.dataDirectory)).modules).toEqual(['ui'])
			// 外來的備份不默默採用（D209、D210）：用服務記下的、簽章驗得過的那一份重建，標出分歧交給人決定。
			await waitUntil(async () => (await changeSetOf(project.slug, other.id, platform.admin)).backup?.divergedCommit === forged, 30_000, 'the forged backup to be flagged')
			expect(await changeSetOf(project.slug, other.id, platform.admin)).toMatchObject({ state: 'open', available: true })
			expect((await platform.admin.http('GET', `${changeSetPath(project.slug, other.id)}/workspace`)).body.workspace.settings.modules).toEqual(['api'])
			expect(remoteBackup(project.remote, other.id)).toBe(forged)
			expect((await platform.admin.http('POST', `${changeSetPath(project.slug, changeSet.id)}/ready`)).status).toBe(200)
			expect(await approveCurrent(project.slug, changeSet.id, platform.admin)).toMatchObject({ satisfied: true })
			const merged = await platform.admin.http('POST', mergePath(project.slug, changeSet.id), {})
			expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { changeSet: { state: 'merged' } } })
			await waitUntil(() => remoteBackup(project.remote, changeSet.id) === '', 30_000, 'the remote backup to be deleted after the merge')
		}
		finally {
			await platform.close()
		}
	})

	it('S4: with the database older than the remote (the merge record gone after a crash), the server recognizes its own signed merge on restart and never pushes again (23 §5 item 5, D216)', async () => {
		const project = await connectedProject({ workspace: true })
		const changeSet = await approvedChangeSet(project.slug, 'ui')
		// push 已經落地（停在 post-receive）時伺服器被砍。
		const pause = await hook(project.remote, { pause: 'post-receive' })
		const merging = mergeInFlight(admin.http, project.slug, changeSet.id)
		await pause.paused()
		const landed = remoteHead(project.remote)
		await server.crash()
		await merging
		await pause.release('accept')
		await pause.quiesce()
		await quiesceRemote(project.remote)
		// 資料庫從比較舊的備份還原：沒有記下要推的 commit，變更集只是開著。伺服器只能靠目標分支上 merge commit 的簽章認得它（D216）。
		await server.withDatabase(async (database) => {
			await database.db.updateTable('change_sets').set({ merge_pending_commit: null, merge_pending_target: null, merge_pending_base: null, merge_pending_sequence: null, merge_pending_at: null }).where('id', '=', changeSet.id as string).execute()
		})
		await server.expireLease()
		await server.start()
		await waitUntil(async () => (await changeSetOf(project.slug, changeSet.id)).state === 'merged', 30_000, 'the startup recovery to recognize the signed merge')
		expect(await changeSetOf(project.slug, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: landed, mergePending: null })
		expect(pause.pushes()).toEqual([landed])
		expect(mergesOf(project.remote, changeSet.id)).toEqual([landed])
		expect((await auditOf(project.slug, changeSet.id)).filter(event => event.action === 'change_set.merged')).toMatchObject([{ details: { commit: landed, recovered: true } }])
	})

	// SQLite 的資料庫在資料目錄裡，整個資料目錄的備份就是資料庫和 clone 的一致快照（25 §2）；PostgreSQL 要另外備份資料庫，這裡沒有
	// 對應的工具，所以這個情境只跑 SQLite。
	it.runIf(kind === 'sqlite')('S4: restored from an older data-directory backup, the server recognizes its own signed merge on the target and marks the change set merged without pushing (23 §5 item 5, §6, D216)', async () => {
		const project = await connectedProject({ workspace: true })
		const changeSet = await approvedChangeSet(project.slug, 'api')
		await server.stop()
		const snapshot = `${server.dataDirectory}.snapshot-${randomBytes(3).toString('hex')}`
		await cp(server.dataDirectory, snapshot, { recursive: true, preserveTimestamps: true })
		try {
			await server.start()
			const merged = await admin.http('POST', mergePath(project.slug, changeSet.id), {})
			expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { changeSet: { state: 'merged' } } })
			const commit = merged.body.commit as string
			// 從 merge 之前的備份還原資料目錄（資料庫跟著回到變更集還開著、沒有記下 merge 的時候）。
			await server.stop()
			await rm(server.dataDirectory, { recursive: true, force: true })
			await cp(snapshot, server.dataDirectory, { recursive: true, preserveTimestamps: true })
			const pushes = await hook(project.remote, {})
			await server.start()
			// 啟動時 fetch，目標分支上簽章驗得過的 merge 帶著這個變更集的 ID：標成已 merge，不再 push（D216）。
			await waitUntil(async () => (await changeSetOf(project.slug, changeSet.id)).state === 'merged', 30_000, 'the startup recovery to recognize the signed merge')
			expect(await changeSetOf(project.slug, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: commit, mergePending: null })
			expect(pushes.pushes()).toEqual([])
			expect(mergesOf(project.remote, changeSet.id)).toEqual([commit])
		}
		finally {
			await rm(snapshot, { recursive: true, force: true })
		}
	})

	// ---- push 被拒：認證通過但沒有寫入權限（D227）和認證失敗（D119、D202） ----

	it('S5: a push the host refuses for lack of write permission (HTTP 403) stops with the guidance and no retry, leaves the credentials alone, and merges once the permission is back; a refused token (HTTP 401) marks the credentials failed (D227, D183, D119)', async () => {
		// 遠端是本機的 git http-backend，走 HTTPS 和 token（像 GitHub、GitLab）；伺服器用部署的 CA 設定信任測試憑證（23 §2 第 6 點）。
		const remote = await createBareRepository({ prepare: async (workTree) => {
			await writeFile(join(workTree, 'README.md'), '# spec\n')
			await writeCurrentWorkspace(join(workTree, '.specdesk'))
		} })
		remotes.push(remote)
		const certificate = createTestCertificate(dirname(remote.path))
		const token = `ghp_${randomBytes(12).toString('hex')}`
		const host = await startGitHttpServer(remote.path, { token, tls: certificate })
		const platform = await otherPlatform({ env: { GIT_SSL_CAINFO: certificate.certPath } })
		try {
			const slug = `acc-${randomBytes(4).toString('hex')}`
			expect((await platform.admin.http('POST', '/api/projects', { name: slug, slug })).status).toBe(201)
			for (const [method, path, body] of [['PUT', 'repository', { remoteUrl: host.url }], ['PUT', 'repository/credential', { kind: 'https_token', token, username: 'x-access-token' }], ['POST', 'repository/verify', undefined], ['POST', 'repository/clone', undefined]] as const) {
				const answered = await platform.admin.http(method, `/api/projects/${slug}/${path}`, body)
				expect(answered.status, `${method} ${path}: ${JSON.stringify(answered.body)}`).toBe(200)
			}
			// 備份關掉：這裡只看 merge 自己的 push。
			expect((await platform.admin.http('PUT', `/api/projects/${slug}/repository`, { changeSetBackups: false })).status).toBe(200)
			const changeSet = await approvedChangeSet(slug, 'ui', platform.admin)
			const before = remoteHead(remote)
			// GitHub 對沒有寫入權限的 token：通過 Basic 認證之後，receive-pack 回 HTTP 403。
			host.setPushDenied('Permission to team/spec.git denied to specdesk-bot.')
			const pushesBefore = host.receivePackRequests()
			const refused = await platform.admin.http('POST', mergePath(slug, changeSet.id), {})
			expect(refused, JSON.stringify(refused.body)).toMatchObject({ status: 409, body: { code: 'merge.push_rejected' } })
			expect(refused.body.message).toMatch(/write|permission/iu)
			// 只送了一次 receive-pack（不重試），遠端沒有動；變更集照常開啟、沒有結果不明的紀錄；專案不是認證失效（D227）。
			expect(host.receivePackRequests() - pushesBefore).toBe(1)
			expect(remoteHead(remote)).toBe(before)
			expect(await changeSetOf(slug, changeSet.id, platform.admin)).toMatchObject({ state: 'open', mergePending: null })
			expect(JSON.stringify((await platform.admin.http('GET', `/api/projects/${slug}`)).body.project)).not.toContain('credentials_failed')
			expect((await auditOf(slug, changeSet.id, platform.admin)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'push_rejected' } })
			// 平台上給了寫入權限之後再 merge 就成功（核准還在：沒有新的寫入）。
			host.setPushDenied(undefined)
			const merged = await platform.admin.http('POST', mergePath(slug, changeSet.id), {})
			expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { changeSet: { state: 'merged' } } })
			expect(mergesOf(remote, changeSet.id)).toEqual([merged.body.commit])
			// token 被撤銷（HTTP 401）：認證失敗，專案進入認證失效，merge 暫停（D119、29 §8）。
			const next = await approvedChangeSet(slug, 'api', platform.admin)
			host.setToken(`ghp_${randomBytes(12).toString('hex')}`)
			const failed = await platform.admin.http('POST', mergePath(slug, next.id), {})
			expect(failed.status, JSON.stringify(failed.body)).toBe(409)
			expect(JSON.stringify((await platform.admin.http('GET', `/api/projects/${slug}`)).body.project)).toContain('credentials_failed')
			expect(await platform.admin.http('POST', mergePath(slug, next.id), {})).toMatchObject({ status: 409, body: { code: 'project.credentials_invalid' } })
			expect(mergesOf(remote, next.id)).toEqual([])
		}
		finally {
			await platform.close()
			await host.close()
		}
	})
})
