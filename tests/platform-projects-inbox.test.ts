import { randomBytes } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { resourceJsonBytes } from '../src/persistence/file-native'
import { AccountService } from '../src/platform/accounts/service'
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
import { createChangeSetService, type ChangeSetService } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { createInboxService } from '../src/server/projects/inbox'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createReviewService } from '../src/server/projects/reviews'
import { createWorkspaceSettingsService, type WorkspaceSettingsService } from '../src/server/projects/workspace-settings'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, createG0Project } from './support/g0'
import { makeDirectoryOutsideGit } from './support/git'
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
	let reviewStore: ReviewThreadStore
	let inboxStore: InboxStore
	let tokens: TokenService
	let base: string
	const cleanups: (() => Promise<void>)[] = []

	beforeAll(async () => {
		target = await createTestDatabase(kind)
		database = await target.open()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		const keyring = SecretKeyring.fromKeys(randomBytes(32))
		accounts = new AccountService({ db: database.db, signer: keyring.sessions, policy: { passwordMinLength: 12, signInRateLimit: { maxAttempts: 10, windowSeconds: 60 } } })
		projects = new ProjectService({ db: database.db, policy: { projectCreators: 'admins' } })
		repositories = new ProjectRepositoryStore({ db: database.db, cipher: keyring.gitCredentials })
		store = new ChangeSetStore({ db: database.db })
		lastValidStore = new LastValidSettingsStore({ db: database.db })
		reviewStore = new ReviewThreadStore({ db: database.db })
		inboxStore = new InboxStore({ db: database.db })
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
		const holder: { service?: ChangeSetService; settings?: WorkspaceSettingsService } = {}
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
			writeGate: createProjectWriteGate(),
			gitLock,
			allowLocalRemotes: true,
			backupDelayMs: 20,
			backupRetryMs: 50,
			backupSigner: () => SecretKeyring.fromKeys(randomBytes(32)).changeSetBackups,
			fetchNow: id => fetcher.fetchNow(id),
			defaultTargetBranch: id => settings.defaultTargetBranch(id),
		})
		holder.service = service
		cleanups.push(async () => {
			await fetcher.close()
			await service.close()
			await registry.close()
		})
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
		})
		const inbox = createInboxService({ projects: async () => projects, reviews: async () => reviewStore, inbox: async () => inboxStore, tokens: async () => tokens })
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
		return { ...g0, admin, reviews, inbox, roleId, member, tokenOf, thread, unread }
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
		expect(second.items.map(item => [item.message.id, item.reasons])).toEqual([[reply.message.id, { direct: true, roleIds: [pmRole] }], [opened.message.id, { direct: false, roleIds: [pmRole] }]])
		// 標成已讀：未讀數量減少；再標一次不算改變；只看未讀的不再列出。
		const marked = await h.inbox.mark(h.projectId, pmA, { ids: [second.items[0]!.id] })
		expect(marked).toEqual({ updated: 1, unreadCount: 1 })
		expect(await h.inbox.mark(h.projectId, pmA, { ids: [second.items[0]!.id] })).toEqual({ updated: 0, unreadCount: 1 })
		expect((await h.inbox.list(h.projectId, pmA, { unread: true })).items.map(item => item.message.id)).toEqual([opened.message.id])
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
		expect(qaItem.message.id).toBe(qaThread.message.id)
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
		for (const mentions of [{ roleId: 'x' }, [{ accountId: pm.accountId, roleId: 'x' }], [{ name: 'pm' }], ['pm'], [{ roleId: '' }], tooMany]) {
			expect(await refusal(h.reviews.reply(h.projectId, opened.thread.id, { body: 'x', at: AT, mentions }, author)), JSON.stringify(mentions).slice(0, 80)).toMatchObject({ code: 'review.invalid_input' })
		}
		// 重複的只算一次：數量照去掉重複之後算。
		const repeated = Array.from({ length: REVIEW_MENTION_MAX + 5 }, () => ({ accountId: pm.accountId }))
		expect((await h.reviews.reply(h.projectId, opened.thread.id, { body: 'x', at: AT, mentions: repeated }, author)).message.mentions).toHaveLength(1)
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
		const bodies: string[] = []
		for (let index = 0; index < 3; index += 1) {
			bodies.push(`第 ${index} 則`)
			await h.reviews.reply(h.projectId, opened.thread.id, { body: bodies.at(-1)!, at: AT, mentions: [{ roleId: pmRole }] }, author)
		}
		const first = await h.inbox.list(h.projectId, pm, { limit: 2 })
		expect(first.items.map(item => item.message.body)).toEqual(['第 2 則', '第 1 則'])
		expect(first.unreadCount).toBe(3)
		const rest = await h.inbox.list(h.projectId, pm, { limit: 2, cursor: first.nextCursor! })
		expect(rest.items.map(item => item.message.body)).toEqual(['第 0 則'])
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
		await projects.setCredentialsFailed(h.projectId, true, CLI)
		expect(await h.unread(pm)).toBe(1)
		expect(await refusal(h.reviews.reply(h.projectId, opened.thread.id, { body: 'x', at: AT, mentions: [{ accountId: pm.accountId }] }, author))).toMatchObject({ code: 'project.credentials_invalid' })
		await projects.setCredentialsFailed(h.projectId, false, CLI)
		await projects.archive(h.projectId, h.admin)
		expect((await h.inbox.list(h.projectId, pm)).items).toHaveLength(1)
		expect(await h.inbox.mark(h.projectId, pm, { all: true })).toEqual({ updated: 1, unreadCount: 0 })

		const fresh = await harness({ empty: true })
		expect(await refusal(fresh.inbox.list(fresh.projectId, fresh.admin))).toMatchObject({ code: 'project.uninitialized' })
		expect(await refusal(fresh.inbox.mark(fresh.projectId, fresh.admin, { all: true }))).toMatchObject({ code: 'project.uninitialized' })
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
