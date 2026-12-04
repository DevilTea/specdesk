import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { resourceJsonBytes } from '../src/persistence/file-native'
import { AccountService } from '../src/platform/accounts/service'
import { ApprovalStore } from '../src/platform/change-sets/approvals'
import { ChangeSetStore } from '../src/platform/change-sets/store'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { DAY_MS, TokenService } from '../src/platform/projects/tokens'
import { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { deleteProjectInboxRows, InboxStore, REVIEW_MENTION_MAX } from '../src/platform/reviews/mentions'
import { ReviewThreadStore } from '../src/platform/reviews/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { LastValidSettingsStore } from '../src/platform/workspace/last-valid-settings'
import { projectErrorReply } from '../src/server/project-error-body'
import { createApprovalService, workspaceApprovalRules } from '../src/server/projects/approvals'
import { createChangeSetService, type ChangeSetService } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { createInboxService } from '../src/server/projects/inbox'
import { createMergeService, type MergeService } from '../src/server/projects/merge'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createReviewArchiver } from '../src/server/projects/review-archive'
import { createArchiveReader } from '../src/server/projects/review-archive-reader'
import { createReviewService } from '../src/server/projects/reviews'
import { createWorkspaceSettingsService, type WorkspaceSettingsService } from '../src/server/projects/workspace-settings'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, createG0Project } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P1-12，docs/plan/phase-1.md）：「mention 職責時，擁有它的每個成員都收到；已讀後未讀數量減少」。照 RFC：
// - 27 §5（D150）：留言可以 mention 成員或職責；mention 職責時通知所有擁有這個職責的成員；第一版的通知只有收件匣和未讀數量。
// - 24 §1：MCP 有「mention 成員或職責、讀取收件匣」。22 §1.2（D85）：名冊上只有人，token 寫的算擁有者寫的；權限是空的 token 只能讀。
// - 29 §8（D197、D236）：封存和認證失效時讀取照常、留言關閉；未初始化時不開放讀取。
// RFC 沒寫、這裡採保守做法的部分（送出當下展開職責、作者本人不通知、Agent 不能標成已讀、重新加入後舊通知不回來）見
// `src/platform/reviews/mentions.ts`、`src/server/projects/inbox.ts` 的說明，待 owner 確認。SQLite 和 PostgreSQL 跑同一份。

const CLI: ProjectActor = { kind: 'cli', label: 'test' }
type Account = Extract<ProjectActor, { kind: 'account' }>

const TOPIC = '01936b3e-7d2a-7c4e-8f00-0000000000b1'
const AT = { branch: 'main' }

async function seed(workspace: string): Promise<void> {
	await mkdir(join(workspace, 'topics'), { recursive: true })
	await writeFile(join(workspace, 'topics', `${TOPIC}.json`), resourceJsonBytes({ id: TOPIC, title: '收藏', status: 'active' }))
}

describe.each(TEST_DATABASE_KINDS)('mentions and the inbox on %s (P1-12)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
	let lastValidStore: LastValidSettingsStore
	let approvalStore: ApprovalStore
	let keyring: SecretKeyring
	let tokens: TokenService
	let base: string
	const cleanups: (() => Promise<void>)[] = []

	beforeAll(async () => {
		target = await createTestDatabase(kind)
		database = await target.open()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		keyring = SecretKeyring.fromKeys(randomBytes(32))
		accounts = new AccountService({ db: database.db, signer: keyring.sessions, policy: { passwordMinLength: 12, signInRateLimit: { maxAttempts: 10, windowSeconds: 60 } } })
		projects = new ProjectService({ db: database.db, policy: { projectCreators: 'admins' } })
		repositories = new ProjectRepositoryStore({ db: database.db, cipher: keyring.gitCredentials })
		store = new ChangeSetStore({ db: database.db })
		lastValidStore = new LastValidSettingsStore({ db: database.db })
		approvalStore = new ApprovalStore({ db: database.db })
		tokens = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }) })
		base = await makeDirectoryOutsideGit('specdesk-inbox-')
	})

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
	})

	afterAll(async () => {
		await target.dispose()
		await rm(base, { recursive: true, force: true })
	})

	async function account(): Promise<Account> {
		const name = `u-${randomBytes(4).toString('hex')}`
		const created = await accounts.createAccount({ username: name, displayName: `Person ${name}` }, { kind: 'system' })
		return { kind: 'account', accountId: created.account.id }
	}

	async function refusal(promise: Promise<unknown>): Promise<Error> {
		try {
			await promise
		}
		catch (error) {
			if (error instanceof Error) return error
			throw error
		}
		throw new Error('expected a refusal')
	}

	/** 走完 G0 的專案（遠端有一個主題），接上留言串和收件匣服務。`empty`：遠端只有 README（未初始化）。 */
	async function harness(options: Readonly<{ empty?: boolean }> = {}) {
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const admin = await account()
		const remote = await createBareRepository({ prepare: async (workTree) => {
			if (options.empty) return writeFile(join(workTree, 'README.md'), '# spec\n')
			await writeCurrentWorkspace(join(workTree, '.specdesk'))
			await seed(join(workTree, '.specdesk'))
		} })
		cleanups.push(remote.dispose)
		const g0 = await createG0Project({ projects, repositories }, { dataDirectory: home, adminAccountId: admin.accountId, remote })
		const gitLock = createProjectGitLock()
		const writeGate = createProjectWriteGate()
		// 留言串、收件匣和歸檔共用的時間（測試把它往後撥，跳過歸檔前的等待時間，P1-11）。
		const clock = { offset: 0 }
		const now = () => Date.now() + clock.offset
		const reviewStore = new ReviewThreadStore({ db: database.db, now })
		const inboxStore = new InboxStore({ db: database.db, now })
		const holder: { service?: ChangeSetService; settings?: WorkspaceSettingsService; merges?: MergeService; archiver?: ReturnType<typeof createReviewArchiver> } = {}
		const registry = createProjectRuntimeRegistry({
			dataDirectory: home,
			lookup: createDatabaseProjectLookup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: home }),
			extensions: [{ name: 'change-sets', open: context => holder.service!.extension.open(context) }],
		})
		const fetcher = createProjectFetcher({
			projects: async () => projects,
			repositories: async () => repositories,
			dataDirectory: home,
			allowLocalRemotes: true,
			gitLock,
			onFetched: async (id) => {
				await holder.merges!.afterFetch(id)
				await holder.settings!.afterFetch(id)
				await holder.service!.afterFetch(id)
			},
			onRecloned: async (id) => {
				await registry.unload(id)
				await holder.service!.afterReclone(id)
			},
		})
		const settings = createWorkspaceSettingsService({ projects: async () => projects, repositories: async () => repositories, changeSets: () => holder.service!, lastValidSettings: async () => lastValidStore, dataDirectory: home, gitLock })
		holder.settings = settings
		const service = createChangeSetService({
			projects: async () => projects,
			repositories: async () => repositories,
			changeSets: async () => store,
			tokens: async () => tokens,
			registry: () => registry,
			dataDirectory: home,
			writeGate,
			gitLock,
			allowLocalRemotes: true,
			backupDelayMs: 20,
			backupRetryMs: 50,
			backupSigner: () => keyring.changeSetBackups,
			fetchNow: id => fetcher.fetchNow(id),
			defaultTargetBranch: id => settings.defaultTargetBranch(id),
		})
		holder.service = service
		const reader = createArchiveReader({ repositories: async () => repositories, workspaceSettings: () => settings, dataDirectory: home, gitLock })
		// 記下從歸檔分支讀了哪些訊息（收件匣只讀列在那一頁的訊息，審查發現的成本問題）。
		const archiveReads = { threads: [] as string[], refs: [] as string[] }
		const archive: typeof reader = {
			...reader,
			messages: async (projectId, snapshot, threadId) => {
				archiveReads.threads.push(threadId)
				return reader.messages(projectId, snapshot, threadId)
			},
			messagesAt: async (projectId, snapshot, refs) => {
				archiveReads.refs.push(...refs.map(ref => `${ref.threadId}#${ref.position}`))
				return reader.messagesAt(projectId, snapshot, refs)
			},
		}
		const reviews = createReviewService({
			projects: async () => projects,
			changeSets: async () => store,
			changeSetService: () => service,
			reviews: async () => reviewStore,
			tokens: async () => tokens,
			repositories: async () => repositories,
			workspaceSettings: () => settings,
			dataDirectory: home,
			gitLock,
			archive,
			now,
			// 和伺服器一樣：標記刪除時問歸檔服務這個標記還在不在進行（結果不明留下的標記不算）。
			archiveClaims: { isActive: claim => holder.archiver!.isActiveClaim(claim), cleanup: projectId => holder.archiver!.cleanupObjects(projectId) },
		})
		const approvals = createApprovalService({ projects: async () => projects, changeSets: async () => store, approvals: async () => approvalStore, tokens: async () => tokens, changeSetService: () => service, writeGate, rules: workspaceApprovalRules(settings) })
		const merges = createMergeService({
			projects: async () => projects,
			repositories: async () => repositories,
			changeSets: async () => store,
			tokens: async () => tokens,
			changeSetService: () => service,
			approvals: () => approvals,
			workspaceSettings: () => settings,
			registry: () => registry,
			dataDirectory: home,
			writeGate,
			gitLock,
			allowLocalRemotes: true,
			mergeSigner: () => keyring.changeSetMerges,
			fetchNow: id => fetcher.fetchNow(id),
			reviewBlockers: (projectId, changeSetId) => reviews.mergeBlockers(projectId, changeSetId),
		})
		holder.merges = merges
		const archiver = holder.archiver = createReviewArchiver({
			projects: async () => projects,
			repositories: async () => repositories,
			reviews: async () => reviewStore,
			workspaceSettings: () => settings,
			merges: () => merges,
			dataDirectory: home,
			writeGate,
			gitLock,
			allowLocalRemotes: true,
			fetchNow: id => fetcher.fetchNow(id),
			mergeSigner: () => keyring.changeSetMerges,
			now,
		})
		cleanups.push(async () => {
			await archiver.close()
			await fetcher.close()
			await service.close()
			await registry.close()
		})
		const inbox = createInboxService({ projects: async () => projects, reviews: () => reviews, inbox: async () => inboxStore, tokens: async () => tokens })
		const roleId = async (template: string) => (await projects.listRoles(g0.projectId, CLI)).find(role => role.template === template)!.id
		const member = async (...templates: string[]): Promise<Account> => {
			const actor = await account()
			await projects.addMember(g0.projectId, { accountId: actor.accountId, roleIds: await Promise.all(templates.map(roleId)) }, CLI)
			return actor
		}
		const tokenOf = async (owner: Account, type: 'agent' | 'personal', permissions: readonly string[]): Promise<ProjectActor> => {
			const created = await tokens.create(g0.projectId, { name: type === 'agent' ? 'Agent' : 'script', type, expiresAt: Date.now() + 30 * DAY_MS, permissions: [...permissions] }, owner)
			return { kind: 'account', accountId: owner.accountId, via: { tokenId: created.token.id, projectId: g0.projectId, permissions } }
		}
		/** 在 main 上對主題開一個留言串。 */
		const thread = (actor: ProjectActor, mentions?: unknown, body = '請看一下') => reviews.open(g0.projectId, { anchor: { topicId: TOPIC }, at: AT, body, ...(mentions !== undefined ? { mentions } : {}) }, actor)
		const unread = async (actor: ProjectActor) => (await inbox.unreadCount(g0.projectId, actor)).unreadCount
		return { ...g0, remote, admin, clock, reviewStore, archiveReads, reader, reviews, inbox, archiver, roleId, member, tokenOf, thread, unread }
	}

	it('notifies every member holding a mentioned role, and the unread count drops as items are read (acceptance; 27 §5, D150)', async () => {
		const h = await harness()
		const author = await h.member('ux')
		const pmA = await h.member('pm')
		const pmB = await h.member('pm', 'qa')
		const qa = await h.member('qa')
		const pmRole = await h.roleId('pm')
		const opened = await h.thread(author, [{ roleId: pmRole }])
		// 擁有 PM 職責的兩個人都收到；沒有這個職責的人、作者本人沒有。
		expect(opened.notified).toEqual([pmA.accountId, pmB.accountId].sort())
		expect(opened.message.mentions).toEqual([{ roleId: pmRole, name: 'PM' }])
		for (const actor of [pmA, pmB]) expect(await h.unread(actor)).toBe(1)
		expect(await h.unread(qa)).toBe(0)
		expect(await h.unread(author)).toBe(0)
		const listed = await h.inbox.list(h.projectId, pmA)
		expect(listed).toMatchObject({ unreadCount: 1, items: [{ read: false, readAt: null, reasons: { direct: false, roleIds: [pmRole] }, thread: { id: opened.thread.id }, message: { id: opened.message.id, body: '請看一下', mentions: [{ roleId: pmRole }] } }] })
		// 回覆再 mention 本人和 PM：同一則訊息只有一則通知，原因兩個都記下。
		const reply = await h.reviews.reply(h.projectId, opened.thread.id, { body: '補充', at: AT, mentions: [{ accountId: pmA.accountId }, { roleId: pmRole }, { accountId: pmA.accountId }] }, author)
		expect(reply.message.mentions).toEqual([{ accountId: pmA.accountId, name: expect.any(String) }, { roleId: pmRole, name: 'PM' }])
		const second = await h.inbox.list(h.projectId, pmA)
		expect(second.unreadCount).toBe(2)
		expect(second.items.map(item => [item.message!.id, item.reasons])).toEqual([[reply.message.id, { direct: true, roleIds: [pmRole] }], [opened.message.id, { direct: false, roleIds: [pmRole] }]])
		// 標成已讀：未讀數量減少；再標一次不算改變；只看未讀的不再列出。
		const marked = await h.inbox.mark(h.projectId, pmA, { ids: [second.items[0]!.id] })
		expect(marked).toEqual({ updated: 1, unreadCount: 1 })
		expect(await h.inbox.mark(h.projectId, pmA, { ids: [second.items[0]!.id] })).toEqual({ updated: 0, unreadCount: 1 })
		expect((await h.inbox.list(h.projectId, pmA, { unread: true })).items.map(item => item.message!.id)).toEqual([opened.message.id])
		expect((await h.inbox.list(h.projectId, pmA, { unread: false })).items[0]).toMatchObject({ read: true, readAt: expect.any(String) })
		// 標回未讀、整個留言串標成已讀、全部標成已讀。
		expect(await h.inbox.mark(h.projectId, pmA, { ids: [second.items[0]!.id], read: false })).toEqual({ updated: 1, unreadCount: 2 })
		// 另一個留言串的通知不受「整個留言串」影響，「全部」才一起標。
		await h.thread(author, [{ accountId: pmA.accountId }], '另一串')
		expect(await h.inbox.mark(h.projectId, pmA, { threadId: opened.thread.id })).toEqual({ updated: 2, unreadCount: 1 })
		expect(await h.inbox.mark(h.projectId, pmA, { all: true })).toEqual({ updated: 1, unreadCount: 0 })
		expect(await h.inbox.mark(h.projectId, pmB, { all: true })).toEqual({ updated: 2, unreadCount: 0 })
		// 只動自己的通知：別人的通知 ID 不受影響，也不會報錯透露它存在。
		const qaThread = await h.thread(author, [{ accountId: qa.accountId }])
		const qaItem = (await h.inbox.list(h.projectId, qa)).items[0]!
		expect(qaItem.message!.id).toBe(qaThread.message.id)
		expect(await h.inbox.mark(h.projectId, pmA, { ids: [qaItem.id] })).toEqual({ updated: 0, unreadCount: 0 })
		expect(await h.unread(qa)).toBe(1)
		// 讀留言串時每則訊息帶 mention；讀取不會標成已讀。
		const detail = await h.reviews.get(h.projectId, opened.thread.id, qa)
		expect(detail.messages.map(message => message.mentions.length)).toEqual([1, 2])
		expect(await h.unread(qa)).toBe(1)
	})

	it('expands a role when the message is sent: later holders get nothing, former holders keep theirs, deactivated accounts are skipped (D150)', async () => {
		const h = await harness()
		const author = await h.member('ux')
		const keeps = await h.member('qa')
		const later = await h.member('ux')
		const away = await h.member('qa')
		const qaRole = await h.roleId('qa')
		await accounts.deactivate(away.accountId, { kind: 'system' })
		const opened = await h.thread(author, [{ roleId: qaRole }])
		expect(opened.notified).toEqual([keeps.accountId])
		// 之後拿到 QA 的人不會收到舊的通知；被拿掉 QA 的人已經收到的照樣留著。
		await projects.setMemberRoles(h.projectId, later.accountId, [qaRole], CLI)
		await projects.setMemberRoles(h.projectId, keeps.accountId, [], CLI)
		expect(await h.unread(later)).toBe(0)
		expect(await h.unread(keeps)).toBe(1)
		// 停用的帳號不是成員（29 §2），也不能直接 mention；恢復之後，停用期間的職責 mention 不會補發。
		expect(await refusal(h.thread(author, [{ accountId: away.accountId }]))).toMatchObject({ code: 'review.mention_not_found' })
		await accounts.restore(away.accountId, { kind: 'system' })
		expect(await h.unread(away)).toBe(0)
		// 職責改名之後，訊息記的仍然是送出當時的名稱。
		await projects.updateRole(h.projectId, qaRole, { name: 'Quality' }, CLI)
		expect((await h.reviews.get(h.projectId, opened.thread.id, author)).messages[0]!.mentions).toEqual([{ roleId: qaRole, name: 'QA' }])
	})

	it('refuses mentions of non-members, unknown or foreign roles and malformed lists, writing nothing (27 §5, D150)', async () => {
		const h = await harness()
		const author = await h.member('ux')
		const pm = await h.member('pm')
		const outsider = await account()
		const other = await harness()
		const foreignRole = await other.roleId('pm')
		const opened = await h.thread(author)
		// 別的專案的成員（不是這個專案的）、別的專案的職責都不算。
		for (const mentions of [[{ accountId: outsider.accountId }], [{ accountId: other.admin.accountId }], [{ roleId: foreignRole }], [{ roleId: '01936b3e-7d2a-7c4e-8f00-0000000000ff' }], [{ accountId: pm.accountId }, { accountId: outsider.accountId }]]) {
			const refused = await refusal(h.reviews.reply(h.projectId, opened.thread.id, { body: 'x', at: AT, mentions }, author))
			expect(refused).toMatchObject({ code: 'review.mention_not_found' })
			expect(projectErrorReply(refused)).toMatchObject({ status: 404 })
		}
		expect(await refusal(h.thread(author, [{ accountId: outsider.accountId }], '新的'))).toMatchObject({ code: 'review.mention_not_found' })
		// 整則訊息都沒有寫入，也沒有人收到通知。
		expect((await h.reviews.get(h.projectId, opened.thread.id, author)).thread.messageCount).toBe(1)
		expect((await h.reviews.list(h.projectId, author)).threads).toHaveLength(1)
		expect(await h.unread(pm)).toBe(0)
		// 寫法不對。
		const tooMany = Array.from({ length: REVIEW_MENTION_MAX + 1 }, (_, index) => ({ roleId: `r${index}` }))
		for (const mentions of [{ roleId: 'x' }, [{ accountId: pm.accountId, roleId: 'x' }], [{ name: 'pm' }], ['pm'], [{ roleId: '' }], tooMany, Array.from({ length: 1001 }, () => ({ accountId: pm.accountId }))]) {
			expect(await refusal(h.reviews.reply(h.projectId, opened.thread.id, { body: 'x', at: AT, mentions }, author)), JSON.stringify(mentions).slice(0, 80)).toMatchObject({ code: 'review.invalid_input' })
		}
		// 重複的只算一次：數量照去掉重複之後算。
		const repeated = Array.from({ length: REVIEW_MENTION_MAX + 5 }, () => ({ accountId: pm.accountId }))
		expect((await h.reviews.reply(h.projectId, opened.thread.id, { body: 'x', at: AT, mentions: repeated }, author)).message.mentions).toHaveLength(1)
		// owner 決定（2026-12-04，細節 22）：mention 只看結構化的 `mentions` 欄位，不解析內文；內文裡長得像 mention 的文字照原樣留著，
		// 不通知任何人。
		const inBody = `@${pm.accountId} {{member:${pm.accountId}}} {{role:${await h.roleId('pm')}}}`
		const textOnly = await h.reviews.reply(h.projectId, opened.thread.id, { body: inBody, at: AT }, author)
		expect(textOnly).toMatchObject({ notified: [], message: { body: inBody, mentions: [] } })
		expect(await h.unread(pm)).toBe(1)
		// 改狀態也可以帶 mention。
		expect((await h.reviews.markReady(h.projectId, opened.thread.id, { body: '好了', mentions: [{ accountId: pm.accountId }] }, author)).notified).toEqual([pm.accountId])
		expect(await h.unread(pm)).toBe(2)
	})

	it('lets an Agent mention and read its owner\'s inbox but not mark it; people mark it, and tokens without permissions only read (24 §1, 22 §1.2, D85)', async () => {
		const h = await harness()
		const owner = await h.member('pm')
		const colleague = await h.member('pm')
		const pmRole = await h.roleId('pm')
		const agent = await h.tokenOf(owner, 'agent', ['topic.write'])
		// Agent 寫的訊息照樣通知擁有者（Agent 請它的擁有者看一下）；人自己寫的不通知自己。
		const byAgent = await h.thread(agent, [{ roleId: pmRole }])
		expect(byAgent.message.author).toMatchObject({ accountId: owner.accountId, agent: true })
		expect(byAgent.notified).toEqual([owner.accountId, colleague.accountId].sort())
		const byOwner = await h.thread(owner, [{ roleId: pmRole }, { accountId: owner.accountId }])
		expect(byOwner.notified).toEqual([colleague.accountId])
		// Agent 讀得到擁有者的收件匣，但不能標成已讀。
		const seen = await h.inbox.list(h.projectId, agent)
		expect(seen).toMatchObject({ unreadCount: 1, items: [{ message: { id: byAgent.message.id } }] })
		const refused = await refusal(h.inbox.mark(h.projectId, agent, { all: true }))
		expect(refused).toMatchObject({ code: 'review.inbox_agent_not_allowed' })
		expect(projectErrorReply(refused)).toMatchObject({ status: 403 })
		expect(await h.unread(owner)).toBe(1)
		// 權限是空的個人 token 只能讀；有權限的個人 token 可以標成已讀。
		const reader = await h.tokenOf(owner, 'personal', [])
		expect(await h.unread(reader)).toBe(1)
		expect(await refusal(h.inbox.mark(h.projectId, reader, { all: true }))).toMatchObject({ code: 'auth.scope_denied' })
		const personal = await h.tokenOf(owner, 'personal', ['topic.write'])
		expect(await h.inbox.mark(h.projectId, personal, { all: true })).toEqual({ updated: 1, unreadCount: 0 })
		// 撤銷的 token、別的專案的 token、不是成員的人都當成找不到專案。
		const revoked = await h.tokenOf(owner, 'agent', ['topic.write'])
		await tokens.revoke(h.projectId, (revoked as { via: { tokenId: string } }).via.tokenId, owner)
		expect(await refusal(h.inbox.list(h.projectId, revoked))).toMatchObject({ code: 'project.not_found' })
		const elsewhere = await harness()
		expect(await refusal(elsewhere.inbox.list(elsewhere.projectId, agent))).toMatchObject({ code: 'project.not_found' })
		expect(await refusal(h.inbox.unreadCount(h.projectId, await account()))).toMatchObject({ code: 'project.not_found' })
		// mention 的對象：目前的成員和職責（給 Agent 查 ID）；停用的帳號不列。
		const away = await h.member('qa')
		await accounts.deactivate(away.accountId, { kind: 'system' })
		const targets = await h.inbox.mentionTargets(h.projectId, agent)
		expect(targets.members.map(item => item.accountId)).toEqual(expect.arrayContaining([owner.accountId, colleague.accountId, h.admin.accountId]))
		expect(targets.members.map(item => item.accountId)).not.toContain(away.accountId)
		expect(targets.roles).toEqual(expect.arrayContaining([{ roleId: pmRole, name: 'PM' }]))
	})

	it('hides notifications from before a member was removed and added back, and pages the inbox newest first', async () => {
		const h = await harness()
		const author = await h.member('ux')
		const pm = await h.member('pm')
		const pmRole = await h.roleId('pm')
		const opened = await h.thread(author, [{ accountId: pm.accountId }])
		await projects.removeMember(h.projectId, pm.accountId, CLI)
		expect(await refusal(h.inbox.list(h.projectId, pm))).toMatchObject({ code: 'project.not_found' })
		expect(await refusal(h.inbox.mark(h.projectId, pm, { all: true }))).toMatchObject({ code: 'project.not_found' })
		// 移出專案再加入：之前的通知不會回來（比照 token 和核准）。
		await projects.addMember(h.projectId, { accountId: pm.accountId, roleIds: [pmRole] }, CLI)
		expect(await h.inbox.list(h.projectId, pm)).toEqual({ items: [], unreadCount: 0 })
		// 加入前的通知也標不到（審查發現：標成已讀原本沒有套用「成為成員之後」的條件）。
		expect(await h.inbox.mark(h.projectId, pm, { all: true })).toEqual({ updated: 0, unreadCount: 0 })
		expect(await h.inbox.mark(h.projectId, pm, { threadId: opened.thread.id })).toEqual({ updated: 0, unreadCount: 0 })
		expect((await database.db.selectFrom('inbox_items').select('read_at').where('project_id', '=', h.projectId).where('account_id', '=', pm.accountId).execute()).map(row => row.read_at)).toEqual([null])
		const bodies: string[] = []
		for (let index = 0; index < 3; index += 1) {
			bodies.push(`第 ${index} 則`)
			await h.reviews.reply(h.projectId, opened.thread.id, { body: bodies.at(-1)!, at: AT, mentions: [{ roleId: pmRole }] }, author)
		}
		const first = await h.inbox.list(h.projectId, pm, { limit: 2 })
		expect(first.items.map(item => item.message!.body)).toEqual(['第 2 則', '第 1 則'])
		expect(first.unreadCount).toBe(3)
		const rest = await h.inbox.list(h.projectId, pm, { limit: 2, cursor: first.nextCursor! })
		expect(rest.items.map(item => item.message!.body)).toEqual(['第 0 則'])
		expect(rest.nextCursor).toBeUndefined()
		expect(await refusal(h.inbox.list(h.projectId, pm, { cursor: 'x' }))).toMatchObject({ code: 'review.invalid_input' })
		for (const input of [{}, { ids: [], all: true }, { threadId: opened.thread.id, all: true }, { ids: ['x'] }, { threadId: 'x' }, { all: false }, { all: true, read: 'yes' }])
			expect(await refusal(h.inbox.mark(h.projectId, pm, input)), JSON.stringify(input)).toMatchObject({ code: 'review.invalid_input' })
	})

	it('follows the project state: the inbox reads and marks while archived or with failed credentials, mentions stop with comments; nothing before the Workspace exists (29 §8, D197, D236)', async () => {
		const h = await harness()
		const author = await h.member('ux')
		const pm = await h.member('pm')
		const opened = await h.thread(author, [{ accountId: pm.accountId }])
		// owner 決定（2026-12-04，細節 23）：收件匣的讀取和標成已讀照 29 §8 的讀取規則，封存和認證失效時都可以。
		await projects.setCredentialsFailed(h.projectId, true, CLI)
		expect(await h.unread(pm)).toBe(1)
		expect((await h.inbox.list(h.projectId, pm)).items).toHaveLength(1)
		expect(await h.inbox.mark(h.projectId, pm, { all: true })).toEqual({ updated: 1, unreadCount: 0 })
		expect(await h.inbox.mark(h.projectId, pm, { all: true, read: false })).toEqual({ updated: 1, unreadCount: 1 })
		expect(await refusal(h.reviews.reply(h.projectId, opened.thread.id, { body: 'x', at: AT, mentions: [{ accountId: pm.accountId }] }, author))).toMatchObject({ code: 'project.credentials_invalid' })
		await projects.setCredentialsFailed(h.projectId, false, CLI)
		await projects.archive(h.projectId, h.admin)
		expect(await h.unread(pm)).toBe(1)
		expect((await h.inbox.list(h.projectId, pm)).items).toHaveLength(1)
		expect(await h.inbox.mark(h.projectId, pm, { all: true })).toEqual({ updated: 1, unreadCount: 0 })
		expect(await refusal(h.reviews.reply(h.projectId, opened.thread.id, { body: 'x', at: AT, mentions: [{ accountId: pm.accountId }] }, author))).toMatchObject({ code: 'project.archived' })

		// 未初始化和設定中：讀取和標成已讀都關閉。
		const fresh = await harness({ empty: true })
		expect(await refusal(fresh.inbox.list(fresh.projectId, fresh.admin))).toMatchObject({ code: 'project.uninitialized' })
		expect(await refusal(fresh.inbox.unreadCount(fresh.projectId, fresh.admin))).toMatchObject({ code: 'project.uninitialized' })
		expect(await refusal(fresh.inbox.mark(fresh.projectId, fresh.admin, { all: true }))).toMatchObject({ code: 'project.uninitialized' })
		const owner = await account()
		const slug = `setup-${randomBytes(3).toString('hex')}`
		const configuring = (await projects.createProject({ name: slug, slug, assignments: [{ accountId: owner.accountId, templates: ['project-admin', 'pm'] }] }, CLI)).project
		expect(configuring.phase).toBe('setup')
		expect(await refusal(h.inbox.list(configuring.id, owner))).toMatchObject({ code: 'project.not_configured' })
		expect(await refusal(h.inbox.unreadCount(configuring.id, owner))).toMatchObject({ code: 'project.not_configured' })
		expect(await refusal(h.inbox.mark(configuring.id, owner, { all: true }))).toMatchObject({ code: 'project.not_configured' })
	})

	// P1-11（27 §4、D72–D75）：mention 是訊息內容，跟著訊息歸檔；通知是每個人自己的狀態，歸檔之後照樣留著、從歸檔分支讀訊息。
	it('archives mentions with their messages, keeps notifications after the thread leaves the database, and follows withdrawals, tombstones and edits (P1-11, D75)', async () => {
		const h = await harness()
		const author = await h.member('ux')
		const pm = await h.member('pm')
		const qa = await h.member('qa')
		const qaRole = await h.roleId('qa')
		const opened = await h.thread(author, [{ accountId: pm.accountId }, { roleId: qaRole }], '第一則')
		const threadId = opened.thread.id
		await h.reviews.reply(h.projectId, threadId, { body: '第二則', at: AT, mentions: [{ accountId: pm.accountId }] }, author)
		await h.reviews.reply(h.projectId, threadId, { body: '第三則', at: AT, mentions: [{ accountId: pm.accountId }, { accountId: qa.accountId }] }, author)
		expect([await h.unread(pm), await h.unread(qa)]).toEqual([3, 2])
		// 修改不改 mention，也不再通知。
		const edited = await h.reviews.editMessage(h.projectId, threadId, 0, { body: '第一則（改過）' }, author)
		expect(edited.message.mentions).toEqual(opened.message.mentions)
		expect([await h.unread(pm), await h.unread(qa)]).toEqual([3, 2])
		// 歸檔前撤回：mention 和因為它收到的通知一起刪掉。
		const withdrawn = await h.reviews.removeMessage(h.projectId, threadId, 2, author)
		expect(withdrawn).toMatchObject({ removal: 'withdrawn', message: { position: 2, withdrawn: true, mentions: [] } })
		expect([await h.unread(pm), await h.unread(qa)]).toEqual([2, 1])
		expect((await h.reviews.get(h.projectId, threadId, author)).messages.map(message => message.mentions.length)).toEqual([2, 1, 0])
		// resolve、過了等待時間之後歸檔：留言串從資料庫刪掉。
		const resolved = await h.reviews.resolve(h.projectId, threadId, { at: AT, decision: '維持原樣' }, pm)
		h.clock.offset = Date.parse(resolved.thread.closedAt!) + 25 * 60 * 60 * 1000 - Date.now()
		// 等待時間過了、還沒歸檔：標記刪除，內文和 mention 一起清掉（D297）；通知留著、指向已刪除的訊息。
		expect(await h.reviews.removeMessage(h.projectId, threadId, 1, author)).toMatchObject({ removal: 'tombstone', contentInGitHistory: false, message: { body: '', mentions: [] } })
		expect(await database.db.selectFrom('review_mentions').select('position').where('thread_id', '=', threadId).where('message_position', '=', 1).execute()).toEqual([])
		expect(await database.db.selectFrom('inbox_items').select('account_id').where('thread_id', '=', threadId).where('message_position', '=', 1).execute()).toEqual([{ account_id: pm.accountId }])
		expect((await h.reviews.get(h.projectId, threadId, qa)).messages[1]).toMatchObject({ body: '', mentions: [], deleted: { by: author.accountId } })
		expect((await h.inbox.list(h.projectId, pm)).items[0]).toMatchObject({ position: 1, content: 'available', thread: { decision: { body: '維持原樣' } }, message: { body: '', mentions: [], deleted: { by: author.accountId } } })
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [threadId] })
		const rows = async (table: 'review_threads' | 'review_mentions' | 'inbox_items') => (await database.db.selectFrom(table).select('project_id').where('project_id', '=', h.projectId).execute()).length
		expect([await rows('review_threads'), await rows('review_mentions'), await rows('inbox_items')]).toEqual([0, 0, 3])
		// 歸檔檔案帶 mention 和送出當時的名稱；撤回的、歸檔前標記刪除的訊息沒有（D297：只留已刪除、誰刪的和時間）。
		const archived = (position: number) => JSON.parse(git(h.remote.path, 'show', `refs/heads/main:.specdesk/reviews/${threadId}/messages/${position}.json`)) as Record<string, unknown>
		expect(archived(0).mentions).toEqual([{ accountId: pm.accountId, name: expect.stringMatching(/^Person /u) }, { name: 'QA', roleId: qaRole }])
		expect(archived(1)).toMatchObject({ redacted: true })
		expect(archived(1)).not.toHaveProperty('mentions')
		expect(archived(1)).not.toHaveProperty('body')
		expect(archived(2)).not.toHaveProperty('mentions')
		// 讀已經歸檔的留言串和收件匣：訊息從歸檔分支讀，mention 照樣在。
		expect((await h.reviews.get(h.projectId, threadId, qa)).messages.map(message => message.mentions)).toEqual([opened.message.mentions, [], [], []])
		h.archiveReads.threads.length = 0
		h.archiveReads.refs.length = 0
		const pmInbox = await h.inbox.list(h.projectId, pm)
		// 只讀這一頁列出的訊息（位置 1、0），不讀整個留言串。
		expect(h.archiveReads).toEqual({ threads: [], refs: [`${threadId}#1`, `${threadId}#0`] })
		expect([...(await h.reader.messagesAt(h.projectId, await h.reader.snapshot(h.projectId), [{ threadId, position: 3 }])).keys()]).toEqual([`${threadId}#3`])
		expect(pmInbox.unreadCount).toBe(2)
		expect(pmInbox.items.map(item => [item.position, item.content, item.thread?.archive.state, item.message?.body])).toEqual([[1, 'available', 'archived', ''], [0, 'available', 'archived', '第一則（改過）']])
		expect(pmInbox.items[1]!.message!.mentions).toEqual(opened.message.mentions)
		// 歸檔之後標記刪除：內容和 mention 不顯示，通知留著、指向已刪除的訊息。
		expect(await h.reviews.removeMessage(h.projectId, threadId, 0, author)).toMatchObject({ removal: 'tombstone' })
		const afterTombstone = await h.inbox.list(h.projectId, pm)
		expect(afterTombstone.items[1]).toMatchObject({ position: 0, content: 'available', read: false, message: { body: '', mentions: [], deleted: { by: author.accountId } } })
		expect(await h.inbox.mark(h.projectId, pm, { threadId })).toEqual({ updated: 2, unreadCount: 0 })
		// 收件匣的帳號有外鍵（帳號不會被刪掉）。
		expect(await refusal(database.db.insertInto('inbox_items').values({ id: '01936b3e-7d2a-7c4e-8f00-0000000000ed', project_id: h.projectId, account_id: 'no-such-account', thread_id: threadId, message_position: 0, direct: 1, via_roles: '[]', read_at: null, created_at: 0 }).execute())).toBeInstanceOf(Error)
		// 讀不到的訊息（例如歸檔分支上沒有）照樣列出，標成 `unavailable`。
		const missing = '01936b3e-7d2a-7c4e-8f00-0000000000ee'
		await database.db.insertInto('inbox_items').values({ id: '01936b3e-7d2a-7c4e-8f00-0000000000ef', project_id: h.projectId, account_id: qa.accountId, thread_id: missing, message_position: 0, direct: 1, via_roles: '[]', read_at: null, created_at: Date.now() + h.clock.offset }).execute()
		expect((await h.inbox.list(h.projectId, qa)).items.map(item => [item.threadId, item.content, item.thread, item.message])).toEqual([[threadId, 'available', expect.any(Object), expect.any(Object)], [missing, 'unavailable', null, null]])
		// 留言串在（資料庫或歸檔分支），但沒有那個位置的訊息：也是 `unavailable`。
		const open = await h.thread(author, undefined, '還開著')
		for (const [index, thread] of [threadId, open.thread.id].entries())
			await database.db.insertInto('inbox_items').values({ id: `01936b3e-7d2a-7c4e-8f00-00000000010${index}`, project_id: h.projectId, account_id: pm.accountId, thread_id: thread, message_position: 99, direct: 1, via_roles: '[]', read_at: null, created_at: Date.now() + h.clock.offset }).execute()
		expect((await h.inbox.list(h.projectId, pm)).items.filter(item => item.position === 99).map(item => [item.threadId, item.content])).toEqual([[open.thread.id, 'unavailable'], [threadId, 'unavailable']])
	})

	// 審查發現：mention 的名稱照 code point 算（和顯示名稱的上限相同），emoji 多的名稱照樣歸檔得了。
	it('archives a mention of a person whose display name is 60 emoji (code points, not UTF-16 units)', async () => {
		const h = await harness()
		const author = await h.member('ux')
		const created = await accounts.createAccount({ username: `e-${randomBytes(4).toString('hex')}`, displayName: '😀'.repeat(60) }, { kind: 'system' })
		await projects.addMember(h.projectId, { accountId: created.account.id, roleIds: [await h.roleId('pm')] }, CLI)
		const emoji: Account = { kind: 'account', accountId: created.account.id }
		const opened = await h.thread(author, [{ accountId: emoji.accountId }])
		expect(opened.message.mentions).toEqual([{ accountId: emoji.accountId, name: '😀'.repeat(60) }])
		const resolved = await h.reviews.resolve(h.projectId, opened.thread.id, {}, emoji)
		h.clock.offset = Date.parse(resolved.thread.closedAt!) + 25 * 60 * 60 * 1000 - Date.now()
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [opened.thread.id], held: [] })
		expect((await h.inbox.list(h.projectId, emoji)).items[0]).toMatchObject({ content: 'available', message: { mentions: [{ accountId: emoji.accountId, name: '😀'.repeat(60) }] } })
	})

	// 審查發現：資料庫的寫入自己去重複、檢查上限（P1-14 的系統 mention 加上使用者的 mention 也歸檔得了）。
	it('dedupes and caps mentions in the store itself, whatever the caller passes', async () => {
		const h = await harness()
		const author = await h.member('ux')
		const pm = await h.member('pm')
		const opened = await h.thread(author)
		const by = { accountId: author.accountId, via: '', displayName: 'Author', tokenName: null, agent: false }
		const appended = await h.reviewStore.append(h.projectId, opened.thread.id, { kind: 'comment', body: 'x', author: by, seen: null, mentions: [{ kind: 'account', id: pm.accountId }, { kind: 'role', id: await h.roleId('pm') }, { kind: 'account', id: pm.accountId }] })
		expect(appended.ok && appended.mentions.map(mention => mention.id)).toEqual([pm.accountId, await h.roleId('pm')])
		const tooMany = Array.from({ length: REVIEW_MENTION_MAX + 1 }, (_, index) => ({ kind: 'role' as const, id: `role-${index}` }))
		expect(await refusal(h.reviewStore.append(h.projectId, opened.thread.id, { kind: 'comment', body: 'x', author: by, seen: null, mentions: tooMany }))).toMatchObject({ code: 'review.invalid_input' })
		expect(await refusal(h.reviewStore.open({ projectId: h.projectId, anchorKind: 'topic', anchorId: TOPIC, anchorNodeKind: 'topic', blocking: false, changeSetId: null, openedBranch: 'main', opener: by, body: 'x', seen: opened.message.seen!, mentions: tooMany }))).toMatchObject({ code: 'review.invalid_input' })
		expect((await h.reviews.get(h.projectId, opened.thread.id, author)).thread.messageCount).toBe(2)
	})

	// D297、D292：mention 是訊息內容。歸檔前標記刪除時和內文一起清掉、不寫進 Git；內容已經在 Git 歷史裡（落地）時只在讀取時不顯示，資料庫
	// 和 Git 歷史裡的 mention 照舊。兩種情況收件匣的通知都留著，指向已刪除的訊息。
	it('only hides the mentions of a message whose content is already in the Git history (D292), and clears them otherwise (D297)', async () => {
		const h = await harness()
		const author = await h.member('ux')
		const pm = await h.member('pm')
		const opened = await h.thread(author, [{ accountId: pm.accountId }], 'IN-HISTORY')
		await h.reviews.resolve(h.projectId, opened.thread.id, {}, pm)
		// 例如封存專案時立刻歸檔：等待時間還沒過，內容已經在歷史裡。
		await database.db.updateTable('review_threads').set({ archive_landed: Date.now() }).where('id', '=', opened.thread.id).execute()
		expect(await h.reviews.removeMessage(h.projectId, opened.thread.id, 0, author)).toMatchObject({ removal: 'tombstone', contentInGitHistory: true, message: { body: '', mentions: [] } })
		expect(await database.db.selectFrom('review_mentions').select('target_id').where('thread_id', '=', opened.thread.id).execute()).toEqual([{ target_id: pm.accountId }])
		expect((await h.reviews.get(h.projectId, opened.thread.id, author)).messages[0]).toMatchObject({ body: '', mentions: [], deleted: { by: author.accountId } })
		expect((await h.inbox.list(h.projectId, pm)).items).toMatchObject([{ position: 0, content: 'available', read: false, message: { body: '', mentions: [], deleted: { by: author.accountId } } }])
	})

	// 審查發現：push 結果不明、之後標記刪除、下一次確定沒有落地時，歸檔清掉內容後重新產生檔案（D297、D183）。這條路徑也要帶 mention，否則
	// 其他訊息的 mention 不會寫進 Git，落地之後資料庫的那一份又被刪掉，就永遠遺失了。
	it('keeps the mentions of the other messages when an archive with an unknown push result is regenerated after a deletion (D297, D183)', async () => {
		const bin = join(base, `git-${randomBytes(4).toString('hex')}`)
		const flag = join(bin, 'break-push')
		const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
		await mkdir(bin, { recursive: true })
		await writeFile(join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do if [ "$arg" = push ] && [ -f '${flag}' ]; then echo 'fatal: the remote end hung up unexpectedly' >&2; exit 128; fi; done\nexec '${real}' "$@"\n`)
		await chmod(join(bin, 'git'), 0o755)
		const path = process.env.PATH
		process.env.PATH = `${bin}:${path ?? ''}`
		cleanups.push(async () => { process.env.PATH = path })
		const h = await harness()
		const author = await h.member('ux')
		const pm = await h.member('pm')
		const opened = await h.thread(author, [{ accountId: pm.accountId }], '第一則')
		const threadId = opened.thread.id
		await h.reviews.reply(h.projectId, threadId, { body: '第二則', at: AT, mentions: [{ accountId: pm.accountId }] }, author)
		const resolved = await h.reviews.resolve(h.projectId, threadId, {}, pm)
		h.clock.offset = Date.parse(resolved.thread.closedAt!) + 25 * 60 * 60 * 1000 - Date.now()
		await writeFile(flag, '')
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'failed', reason: 'result_unknown' })
		// 結果不明之後標記刪除第二則：下一次歸檔照遠端確定（沒有落地），清掉內容、重新產生檔案再歸檔。
		expect(await h.reviews.removeMessage(h.projectId, threadId, 1, author)).toMatchObject({ removal: 'tombstone' })
		await rm(flag)
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [threadId] })
		const archived = (position: number) => JSON.parse(git(h.remote.path, 'show', `refs/heads/main:.specdesk/reviews/${threadId}/messages/${position}.json`)) as Record<string, unknown>
		expect(archived(0).mentions).toEqual([{ accountId: pm.accountId, name: expect.any(String) }])
		expect(archived(1)).toMatchObject({ redacted: true })
		expect(archived(1)).not.toHaveProperty('mentions')
		expect((await h.reviews.get(h.projectId, threadId, pm)).messages[0]!.mentions).toEqual([{ accountId: pm.accountId, name: expect.any(String) }])
	})

	it('deletes mentions and inbox items with the project before the threads they point at (29 §7)', async () => {
		const h = await harness()
		const author = await h.member('ux')
		const pm = await h.member('pm')
		await h.thread(author, [{ accountId: pm.accountId }])
		const count = async (table: 'inbox_items' | 'review_mentions') => (await database.db.selectFrom(table).select('project_id').where('project_id', '=', h.projectId).execute()).length
		expect([await count('inbox_items'), await count('review_mentions')]).toEqual([1, 1])
		await database.db.transaction().execute(trx => deleteProjectInboxRows(trx, h.projectId))
		expect([await count('inbox_items'), await count('review_mentions')]).toEqual([0, 0])
	})
})
