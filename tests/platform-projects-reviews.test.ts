import { randomBytes } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { FileNativePersistence, resourceJsonBytes } from '../src/persistence/file-native'
import { AccountService } from '../src/platform/accounts/service'
import { ApprovalStore } from '../src/platform/change-sets/approvals'
import { categoryOfResource } from '../src/platform/change-sets/categories'
import { ChangeSetStore } from '../src/platform/change-sets/store'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { pinDigests } from '../src/platform/impact/semantic-diff'
import { CONTENT_CATEGORIES, PROJECT_PERMISSION_KEYS, type ContentCategory } from '../src/platform/projects/permissions'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { DAY_MS, TokenService } from '../src/platform/projects/tokens'
import { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { deleteProjectReviewRows, ReviewThreadStore } from '../src/platform/reviews/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { LastValidSettingsStore } from '../src/platform/workspace/last-valid-settings'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../src/product/workspace-schema'
import { projectErrorReply } from '../src/server/project-error-body'
import { createApprovalService, workspaceApprovalRules } from '../src/server/projects/approvals'
import { createAssetService } from '../src/server/projects/assets'
import { createChangeSetService, type ChangeSetService } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createFixtureService } from '../src/server/projects/fixtures'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { createMergeService, type MergeService } from '../src/server/projects/merge'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createReviewService } from '../src/server/projects/reviews'
import { createSemanticService } from '../src/server/projects/semantic'
import { createTopicService } from '../src/server/projects/topics'
import { createWorkspaceSettingsService, type WorkspaceSettingsService } from '../src/server/projects/workspace-settings'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { claimOwners } from '../src/platform/semantic/claim-runner'
import { holdClaims, reads } from './support/claims'
import { useSlicedClaims, write } from './support/expressions'
import { createBareRepository, createG0Project } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P1-10，docs/plan/phase-1.md）：「Agent 只能標成 `ready`；人開的阻擋性留言串在 `open`、`ready` 時都擋 merge；長期分支
// 內容上的留言串不擋 merge」。照 RFC：
// - 27 §2（D165、D122、D125、D167）：四種狀態；resolve、dismiss、接受 ready 只能由人、而且要錨點分類的定案權限；人開的留言串發起人
//   可以自己 resolve，dismiss 不行；Agent 開的不適用。沒有內容分類的錨點：`{changeSetId}` 看變更集改到的分類，還沒改到任何資源時看
//   `changeset.merge`；Asset 看任一內容分類。
// - 27 §3（D153、D155、D247、D73、D58）：錨點 `{node}`（Rule、Clause 以節點本身為單位）、`{topicId}`、`{changeSetId}`、`{resourceId}`；
//   錨點用內部 ID，軟刪除的仍然解析得到。阻擋性（D126）：人開的預設是阻擋性、可以改成只是建議；Agent 開的不是。擋 merge 的是屬於
//   這個變更集的（在它的版本上開的，或錨定在它上面的）；長期分支內容上的不擋。
// - 27 §4 第 2 點（D73）：每則訊息記錄看到的版本；D247：節點的 digest（和交接的 pin 相同）。
// - 22 §1.2：Agent token 不能定案；權限是空的 token 只能讀。22 §3：合併前的限制「沒有開著的阻擋性留言串」。
// SQLite 和 PostgreSQL 跑同一份。

const CLI: ProjectActor = { kind: 'cli', label: 'test' }
type Account = Extract<ProjectActor, { kind: 'account' }>
const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4])

/** 遠端一開始就有的主題、Feature（Rule R0、R1）。 */
const TOPIC = '01936b3e-7d2a-7c4e-8f00-0000000000b1'
const FEATURE = '01936b3e-7d2a-7c4e-8f00-0000000000b2'
const R0 = '01936b3e-7d2a-7c4e-8f00-0000000000b3'
const R1 = '01936b3e-7d2a-7c4e-8f00-0000000000b4'

async function seed(workspace: string): Promise<void> {
	await mkdir(join(workspace, 'topics'), { recursive: true })
	await writeFile(join(workspace, 'topics', `${TOPIC}.json`), resourceJsonBytes({ id: TOPIC, title: '收藏', status: 'active' }))
	await mkdir(join(workspace, 'semantic', 'features'), { recursive: true })
	await mkdir(join(workspace, 'semantic', 'rules'), { recursive: true })
	await writeFile(join(workspace, 'semantic', 'features', `${FEATURE}.json`), resourceJsonBytes({ id: FEATURE, title: '收藏專案', summary: '收藏常用的專案', rank: 'a0' }))
	await writeFile(join(workspace, 'semantic', 'rules', `${R0}.json`), resourceJsonBytes({ id: R0, parent: FEATURE, rank: 'a2', statement: [{ text: '收藏最多 50 個' }] }))
	await writeFile(join(workspace, 'semantic', 'rules', `${R1}.json`), resourceJsonBytes({ id: R1, parent: FEATURE, rank: 'a4', statement: [{ text: '收藏的順序可以調整' }] }))
}

describe.each(TEST_DATABASE_KINDS)('review threads on %s (P1-10)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
	let approvalStore: ApprovalStore
	let lastValidStore: LastValidSettingsStore
	let reviewStore: ReviewThreadStore
	let tokens: TokenService
	let keyring: SecretKeyring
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
		approvalStore = new ApprovalStore({ db: database.db })
		lastValidStore = new LastValidSettingsStore({ db: database.db })
		reviewStore = new ReviewThreadStore({ db: database.db })
		tokens = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }) })
		base = await makeDirectoryOutsideGit('specdesk-reviews-')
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

	/**
	 * 走完 G0 的專案（遠端有主題和 Feature），加上和伺服器 runtime 一樣接起來的變更集、核准、merge（帶留言串的限制）和留言串。`empty`：遠端只有
	 * README（未初始化）；`prepare`：另外寫進遠端的 Workspace；`beforePush`：merge 每次 push 之前。留言串服務看到的變更集服務模擬重新 clone
	 * 之後的狀態：已經關閉的變更集讀不到它改了什麼（base 到 head 的 commit 不在了）。
	 */
	async function harness(options: Readonly<{ empty?: boolean; prepare?: (workspace: string) => Promise<void>; beforePush?: (changeSetId: string) => Promise<void>; onWaivers?: (contains: (mergedCommit: string) => Promise<boolean>) => void; checksWaitMs?: number }> = {}) {
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const admin = await account()
		const remote = await createBareRepository({ prepare: async (workTree) => {
			if (options.empty) return writeFile(join(workTree, 'README.md'), '# spec\n')
			await writeCurrentWorkspace(join(workTree, '.specdesk'))
			await seed(join(workTree, '.specdesk'))
			await options.prepare?.(join(workTree, '.specdesk'))
		} })
		cleanups.push(remote.dispose)
		const g0 = await createG0Project({ projects, repositories }, { dataDirectory: home, adminAccountId: admin.accountId, remote })
		const writeGate = createProjectWriteGate()
		const gitLock = createProjectGitLock()
		const holder: { service?: ChangeSetService; merges?: MergeService; settings?: WorkspaceSettingsService } = {}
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
		const approvals = createApprovalService({
			projects: async () => projects,
			changeSets: async () => store,
			approvals: async () => approvalStore,
			tokens: async () => tokens,
			changeSetService: () => service,
			writeGate,
			rules: workspaceApprovalRules(settings),
		})
		const afterReclone: ChangeSetService = { ...service, changedCategories: async (projectId, record) => {
			if (record.state !== 'open') throw new Error('The commits of a closed change set are gone after a re-clone.')
			return service.changedCategories(projectId, record)
		} }
		const reviews = createReviewService({
			...(options.checksWaitMs === undefined ? {} : { checksWaitMs: options.checksWaitMs }),
			projects: async () => projects,
			changeSets: async () => store,
			changeSetService: () => afterReclone,
			reviews: async () => reviewStore,
			tokens: async () => tokens,
			repositories: async () => repositories,
			workspaceSettings: () => settings,
			dataDirectory: home,
			gitLock,
		})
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
			contradictionWaivers: (projectId, changeSetId, anchorIds, contains) => { options.onWaivers?.(contains); return reviews.mergeWaivers(projectId, changeSetId, anchorIds, contains) },
			...(options.beforePush ? { beforePush: options.beforePush } : {}),
		})
		holder.merges = merges
		cleanups.push(async () => {
			await fetcher.close()
			await service.close()
			await registry.close()
		})
		const roleId = async (template: string) => (await projects.listRoles(g0.projectId, CLI)).find(role => role.template === template)!.id
		const member = async (template: string): Promise<Account> => {
			const actor = await account()
			await projects.addMember(g0.projectId, { accountId: actor.accountId, roleIds: [await roleId(template)] }, CLI)
			return actor
		}
		const memberWith = async (permissions: readonly string[]): Promise<Account> => {
			const role = await projects.createRole(g0.projectId, { name: `r-${randomBytes(3).toString('hex')}`, permissions }, CLI)
			const actor = await account()
			await projects.addMember(g0.projectId, { accountId: actor.accountId, roleIds: [role.id] }, CLI)
			return actor
		}
		/** 這個人的 Agent token（權限從本人的職責裡選）。 */
		const agentOf = async (owner: Account, permissions: readonly string[]): Promise<ProjectActor> => {
			const created = await tokens.create(g0.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS, permissions: [...permissions] }, owner)
			return { kind: 'account', accountId: owner.accountId, via: { tokenId: created.token.id, projectId: g0.projectId, permissions } }
		}
		const topics = createTopicService({ changeSets: () => service })
		/** 只改主題的變更集（核准預設 0 位，D143），標成可以審查。 */
		const topicChangeSet = async (actor: Account, title = '改主題') => {
			const opened = await service.open(g0.projectId, { title }, actor)
			const current = await topics.get(g0.projectId, opened.id, TOPIC, actor)
			await topics.update(g0.projectId, opened.id, TOPIC, { expectedRevision: current.topic.revision, title: `${title} ${randomBytes(2).toString('hex')}` }, actor)
			await service.markReady(g0.projectId, opened.id, actor)
			return opened
		}
		return {
			...g0, remote, home, admin, service, approvals, merges, reviews, settings, roleId, member, memberWith, agentOf, topics, topicChangeSet,
			fixtures: createFixtureService({ changeSets: () => service }),
			semantic: createSemanticService({ changeSets: () => service, merges: () => merges }),
			assets: createAssetService({ changeSets: () => service, maxBytes: () => 1024 * 1024 }),
		}
	}

	it('blocks the merge with a person\'s blocking thread while it is open and while it is ready, and lets it merge once resolved (acceptance; D126, 22 §3)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const reviewer = await h.member('qa')
		const changeSet = await h.topicChangeSet(pm)
		// 審查人在變更集的版本上對主題留言：人開的預設是阻擋性（D126），屬於這個變更集。
		const opened = await h.reviews.open(h.projectId, { anchor: { topicId: TOPIC }, at: { changeSetId: changeSet.id }, body: '標題要再想一下' }, reviewer)
		expect(opened.thread).toMatchObject({ anchor: { topicId: TOPIC }, anchorKind: 'topic', state: 'open', blocking: true, changeSetId: changeSet.id, openedOn: { changeSetId: changeSet.id }, openedBy: { accountId: reviewer.accountId, agent: false } })
		const blocked = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))
		expect(blocked).toMatchObject({ code: 'merge.restrictions' })
		expect((blocked as unknown as { diagnostics: readonly { code: string; path: string }[] }).diagnostics).toEqual([expect.objectContaining({ code: 'merge.review_threads', path: `/reviewThreads/${opened.thread.id}` })])
		// Agent 標成 ready：還是擋（ready 要等人接受）。
		const agent = await h.agentOf(pm, ['topic.write'])
		const ready = await h.reviews.markReady(h.projectId, opened.thread.id, { body: '已改標題', at: { changeSetId: changeSet.id } }, agent)
		expect(ready.thread.state).toBe('ready')
		expect(ready.message).toMatchObject({ kind: 'state', state: 'ready', author: { accountId: pm.accountId, agent: true, tokenName: 'Agent' } })
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))).toMatchObject({ code: 'merge.restrictions' })
		// 接受 ready：有 `topic.finalize` 的人 resolve 之後就能 merge。
		const resolved = await h.reviews.resolve(h.projectId, opened.thread.id, {}, pm)
		expect(resolved.thread).toMatchObject({ state: 'resolved', closedBy: pm.accountId })
		expect(resolved.thread.closedAt).not.toBeNull()
		expect(await h.merges.merge(h.projectId, changeSet.id, h.admin)).toMatchObject({ changeSet: { state: 'merged' } })
	})

	it('does not block with threads on long-lived branch content, advisory threads or Agent threads (acceptance; D126)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		// 長期分支（main）的內容上開的阻擋性留言串：不屬於任何變更集，不擋修正它的變更集。
		const onMain = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'main' }, body: '上限要再確認' }, pm)
		expect(onMain.thread).toMatchObject({ blocking: true, changeSetId: null, openedOn: { branch: 'main' }, anchorKind: 'rule' })
		const changeSet = await h.topicChangeSet(pm)
		// 只是建議的、Agent 開的：屬於這個變更集，但不擋。
		const advisory = await h.reviews.open(h.projectId, { anchor: { changeSetId: changeSet.id }, body: '可以考慮拆小一點', blocking: false }, pm)
		expect(advisory.thread).toMatchObject({ blocking: false, changeSetId: changeSet.id, anchorKind: 'change-set' })
		const agent = await h.agentOf(pm, ['topic.write'])
		const byAgent = await h.reviews.open(h.projectId, { anchor: { topicId: TOPIC }, at: { changeSetId: changeSet.id }, body: '我注意到標題重複' }, agent)
		expect(byAgent.thread).toMatchObject({ blocking: false, changeSetId: changeSet.id, openedBy: { agent: true } })
		expect(await h.reviews.mergeBlockers(h.projectId, changeSet.id)).toEqual([])
		expect(await h.merges.merge(h.projectId, changeSet.id, h.admin)).toMatchObject({ changeSet: { state: 'merged' } })
		// 長期分支上的留言串照樣開著（它擋 G2，P1-16）。
		expect((await h.reviews.get(h.projectId, onMain.thread.id, pm)).thread.state).toBe('open')
	})

	it('lets an Agent open, reply and mark ready only: it cannot ask for blocking, resolve, dismiss or change blocking (acceptance; 27 §2, D122, D126)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const changeSet = await h.topicChangeSet(pm)
		const agent = await h.agentOf(pm, ['topic.write', 'semantic.write'])
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { topicId: TOPIC }, at: { changeSetId: changeSet.id }, body: 'x', blocking: true }, agent))).toMatchObject({ code: 'review.blocking_not_allowed' })
		const opened = await h.reviews.open(h.projectId, { anchor: { node: R1 }, at: { changeSetId: changeSet.id }, body: '順序要存在哪裡？' }, agent)
		const reply = await h.reviews.reply(h.projectId, opened.thread.id, { body: '補充：要跨裝置', at: { changeSetId: changeSet.id } }, agent)
		expect(reply.message).toMatchObject({ kind: 'comment', position: 1, author: { agent: true } })
		for (const run of [() => h.reviews.resolve(h.projectId, opened.thread.id, {}, agent), () => h.reviews.dismiss(h.projectId, opened.thread.id, {}, agent), () => h.reviews.setBlocking(h.projectId, opened.thread.id, { blocking: true }, agent)]) {
			const refused = await refusal(run())
			expect(refused).toMatchObject({ code: 'review.agent_not_allowed' })
			expect(projectErrorReply(refused)).toMatchObject({ status: 403 })
		}
		// 人開的留言串，Agent 也只能標成 ready。
		const human = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { changeSetId: changeSet.id }, body: '上限的理由？' }, pm)
		expect(await refusal(h.reviews.resolve(h.projectId, human.thread.id, {}, agent))).toMatchObject({ code: 'review.agent_not_allowed' })
		expect((await h.reviews.markReady(h.projectId, human.thread.id, {}, agent)).thread.state).toBe('ready')
		// ready 只能從 open 來。
		expect(await refusal(h.reviews.markReady(h.projectId, human.thread.id, {}, agent))).toMatchObject({ code: 'review.invalid_transition' })
		// Agent 開的留言串：擁有者本人不能用「發起人自己 resolve」（D125：Agent 開的不適用），要有定案權限。
		const qa = await h.member('qa')
		const qaAgent = await h.agentOf(qa, ['semantic.write'])
		const qaThread = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { changeSetId: changeSet.id }, body: 'Agent 開的' }, qaAgent)
		expect(await refusal(h.reviews.resolve(h.projectId, qaThread.thread.id, {}, qa))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['semantic.finalize'] })
		expect((await h.reviews.resolve(h.projectId, qaThread.thread.id, {}, pm)).thread.state).toBe('resolved')
	})

	it('decides who may resolve and dismiss by the anchor\'s category; the opener may resolve but not dismiss their own (27 §2, D125, D167)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const qa = await h.member('qa')
		const ux = await h.member('ux')
		const changeSet = await h.topicChangeSet(pm)
		// QA 對語意節點留言：QA 沒有 `semantic.finalize`，可以 resolve 自己開的，不能 dismiss。
		const own = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { changeSetId: changeSet.id }, body: '問題' }, qa)
		expect(await refusal(h.reviews.dismiss(h.projectId, own.thread.id, {}, qa))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['semantic.finalize'] })
		expect((await h.reviews.resolve(h.projectId, own.thread.id, { body: '已得到解答' }, qa)).thread.state).toBe('resolved')
		// 別人開的：UX 沒有 `semantic.finalize`，不能 resolve；PM 可以 dismiss。
		const other = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { changeSetId: changeSet.id }, body: '另一個問題' }, qa)
		expect(await refusal(h.reviews.resolve(h.projectId, other.thread.id, {}, ux))).toMatchObject({ code: 'auth.scope_denied' })
		expect((await h.reviews.dismiss(h.projectId, other.thread.id, {}, pm)).thread.state).toBe('dismissed')
		// 定案之後不再改變，也不能回覆。
		expect(await refusal(h.reviews.resolve(h.projectId, other.thread.id, {}, pm))).toMatchObject({ code: 'review.invalid_transition' })
		expect(await refusal(h.reviews.reply(h.projectId, other.thread.id, { body: 'x', at: { changeSetId: changeSet.id } }, pm))).toMatchObject({ code: 'review.invalid_transition' })
		// 主題：`topic.finalize`（PM 有，QA 沒有）。
		const onTopic = await h.reviews.open(h.projectId, { anchor: { topicId: TOPIC }, at: { changeSetId: changeSet.id }, body: '主題的問題' }, ux)
		expect(await refusal(h.reviews.resolve(h.projectId, onTopic.thread.id, {}, qa))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['topic.finalize'] })
		// `{changeSetId}`（D167）：變更集改到的分類（這裡是 topic）。
		const onChangeSet = await h.reviews.open(h.projectId, { anchor: { changeSetId: changeSet.id }, body: '方向不對' }, ux)
		expect(await refusal(h.reviews.dismiss(h.projectId, onChangeSet.thread.id, {}, qa))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['topic.finalize'] })
		expect((await h.reviews.dismiss(h.projectId, onChangeSet.thread.id, {}, pm)).thread.state).toBe('dismissed')
		// 還沒改到任何資源的變更集：`changeset.merge`（PM 沒有，管理者有）。
		const empty = await h.service.open(h.projectId, { title: '空的' }, pm)
		const onEmpty = await h.reviews.open(h.projectId, { anchor: { changeSetId: empty.id }, body: '還沒寫' }, ux)
		expect(await refusal(h.reviews.dismiss(h.projectId, onEmpty.thread.id, {}, pm))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['changeset.merge'] })
		expect((await h.reviews.dismiss(h.projectId, onEmpty.thread.id, {}, h.admin)).thread.state).toBe('dismissed')
		// 個人 token 帶定案權限可以（22 §1.2）；權限是空的 token 只能讀。
		const finalizer = await h.memberWith(['semantic.finalize'])
		const personal = await tokens.create(h.projectId, { name: 'script', type: 'personal', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['semantic.finalize'] }, finalizer)
		const viaPersonal: ProjectActor = { kind: 'account', accountId: finalizer.accountId, via: { tokenId: personal.token.id, projectId: h.projectId, permissions: ['semantic.finalize'] } }
		const third = await h.reviews.open(h.projectId, { anchor: { node: R1 }, at: { changeSetId: changeSet.id }, body: '第三個' }, qa)
		const viaToken = await h.reviews.resolve(h.projectId, third.thread.id, {}, viaPersonal)
		expect(viaToken.message.author).toEqual({ accountId: finalizer.accountId, displayName: expect.any(String), via: `personal-token:${personal.token.id}`, tokenName: 'script', agent: false })
		const readOnly = await tokens.create(h.projectId, { name: 'reader', type: 'personal', expiresAt: Date.now() + 30 * DAY_MS, permissions: [] }, finalizer)
		const reader: ProjectActor = { kind: 'account', accountId: finalizer.accountId, via: { tokenId: readOnly.token.id, projectId: h.projectId, permissions: [] } }
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { node: R1 }, at: { changeSetId: changeSet.id }, body: 'x' }, reader))).toMatchObject({ code: 'auth.scope_denied' })
		expect((await h.reviews.get(h.projectId, third.thread.id, reader)).messages).toHaveLength(2)
		// 不是成員：找不到專案。
		expect(await refusal(h.reviews.list(h.projectId, await account()))).toMatchObject({ code: 'project.not_found' })
	})

	it('lets the opener or someone who may finalize the thread change whether it blocks, records each change in its history, and counts it for the merge (D126, D288)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const qa = await h.member('qa')
		const ux = await h.member('ux')
		const changeSet = await h.topicChangeSet(pm)
		const opened = await h.reviews.open(h.projectId, { anchor: { changeSetId: changeSet.id }, body: '先看一下', blocking: false }, qa)
		expect(await h.reviews.mergeBlockers(h.projectId, changeSet.id)).toEqual([])
		// 不是發起人、也沒有這個留言串的定案權限（topic.finalize）：不能改。
		expect(await refusal(h.reviews.setBlocking(h.projectId, opened.thread.id, { blocking: true }, ux))).toMatchObject({ code: 'review.blocking_not_allowed' })
		// 發起人本人。
		const changed = await h.reviews.setBlocking(h.projectId, opened.thread.id, { blocking: true, body: '其實要擋' }, qa)
		expect(changed.thread.blocking).toBe(true)
		expect(changed.message).toMatchObject({ kind: 'blocking', blocking: true, body: '其實要擋', seen: null, author: { accountId: qa.accountId } })
		expect((await h.reviews.mergeBlockers(h.projectId, changeSet.id)).map(thread => thread.id)).toEqual([opened.thread.id])
		expect(await refusal(h.reviews.setBlocking(h.projectId, opened.thread.id, { blocking: true }, qa))).toMatchObject({ code: 'review.invalid_transition' })
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))).toMatchObject({ code: 'merge.restrictions' })
		// 有定案權限的人（PM 有 topic.finalize）可以在不關掉討論的情況下解除阻擋。
		const lifted = await h.reviews.setBlocking(h.projectId, opened.thread.id, { blocking: false, body: '先不擋，之後再談' }, pm)
		expect(lifted.message).toMatchObject({ kind: 'blocking', blocking: false, author: { accountId: pm.accountId } })
		// Agent 開的留言串開的時候不是阻擋性；有定案權限的人可以改成阻擋性，之後照樣擋 merge。
		const agent = await h.agentOf(pm, ['topic.write'])
		const byAgent = await h.reviews.open(h.projectId, { anchor: { changeSetId: changeSet.id }, body: '我注意到標題重複' }, agent)
		expect(byAgent.thread.blocking).toBe(false)
		expect(await refusal(h.reviews.setBlocking(h.projectId, byAgent.thread.id, { blocking: true }, ux))).toMatchObject({ code: 'review.blocking_not_allowed' })
		await h.reviews.setBlocking(h.projectId, byAgent.thread.id, { blocking: true }, pm)
		expect((await h.reviews.mergeBlockers(h.projectId, changeSet.id)).map(thread => thread.id)).toEqual([byAgent.thread.id])
		await h.reviews.setBlocking(h.projectId, byAgent.thread.id, { blocking: false }, pm)
		expect(await h.merges.merge(h.projectId, changeSet.id, h.admin)).toMatchObject({ changeSet: { state: 'merged' } })
		// 每次改變都留在留言串的歷程裡。
		expect((await h.reviews.get(h.projectId, opened.thread.id, pm)).messages.map(message => [message.kind, message.blocking ?? null, message.author.accountId])).toEqual([['comment', null, qa.accountId], ['blocking', true, qa.accountId], ['blocking', false, pm.accountId]])
	})

	it('lets a member take a ready thread back to open with a note; an Agent cannot take back a ready a person marked (D288)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const ux = await h.member('ux')
		const changeSet = await h.topicChangeSet(pm)
		const agent = await h.agentOf(pm, ['topic.write'])
		const opened = await h.reviews.open(h.projectId, { anchor: { changeSetId: changeSet.id }, body: '標題要改' }, pm)
		// 只有 ready 能退回；說明必填。
		expect(await refusal(h.reviews.reopen(h.projectId, opened.thread.id, { body: '還沒好' }, ux))).toMatchObject({ code: 'review.invalid_transition' })
		await h.reviews.markReady(h.projectId, opened.thread.id, { body: '改好了' }, agent)
		expect(await refusal(h.reviews.reopen(h.projectId, opened.thread.id, {}, ux))).toMatchObject({ code: 'review.invalid_input' })
		// Agent 標的 ready：成員（沒有定案權限也可以）退回；Agent 也可以退回 Agent 標的。
		const back = await h.reviews.reopen(h.projectId, opened.thread.id, { body: '標題還是重複' }, ux)
		expect(back.thread.state).toBe('open')
		expect(back.message).toMatchObject({ kind: 'state', state: 'open', body: '標題還是重複', author: { accountId: ux.accountId } })
		await h.reviews.markReady(h.projectId, opened.thread.id, {}, agent)
		expect((await h.reviews.reopen(h.projectId, opened.thread.id, { body: '我再改一次' }, agent)).thread.state).toBe('open')
		// 人標的 ready：Agent 不能退回。
		await h.reviews.markReady(h.projectId, opened.thread.id, {}, ux)
		expect(await refusal(h.reviews.reopen(h.projectId, opened.thread.id, { body: '不同意' }, agent))).toMatchObject({ code: 'review.agent_not_allowed' })
		// ready 時照樣擋 merge。
		expect((await h.reviews.mergeBlockers(h.projectId, changeSet.id)).map(thread => [thread.id, thread.state])).toEqual([[opened.thread.id, 'ready']])

		// Agent 檢查完「誰標的 ready」之後、寫入之前，人退回再由人標成 ready：Agent 的退回不能落地（review）。
		const raced = await h.reviews.open(h.projectId, { anchor: { changeSetId: changeSet.id }, body: '另一個' }, pm)
		await h.reviews.markReady(h.projectId, raced.thread.id, {}, agent)
		const lastStateChange = reviewStore.lastStateChange.bind(reviewStore)
		const spy = vi.spyOn(reviewStore, 'lastStateChange').mockImplementationOnce(async (...args) => {
			const found = await lastStateChange(...args)
			await h.reviews.reopen(h.projectId, raced.thread.id, { body: '還沒好' }, ux)
			await h.reviews.markReady(h.projectId, raced.thread.id, { body: '我看過了' }, ux)
			return found
		})
		try {
			expect(await refusal(h.reviews.reopen(h.projectId, raced.thread.id, { body: '我再改一次' }, agent))).toMatchObject({ code: 'review.invalid_transition' })
		}
		finally {
			spy.mockRestore()
		}
		const after = await h.reviews.get(h.projectId, raced.thread.id, pm)
		expect(after.thread.state).toBe('ready')
		expect(after.messages.map(message => [message.state ?? null, message.author.agent])).toEqual([[null, false], ['ready', true], ['open', false], ['ready', false]])
	})

	it('does not count an Asset as a category for a change set thread: adding one to a Rule-only change set does not let QA dismiss the PM\'s blocking thread (D167, D289)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const qa = await h.member('qa')
		const opened = await h.service.open(h.projectId, { title: '改 Rule 加一張圖' }, pm)
		const rule = await h.semantic.node(h.projectId, opened.id, R0, pm)
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: R0, data: { statement: '收藏最多 100 個' } }], expectedRevisions: { [R0]: rule.resource.revision } }, pm)
		const thread = await h.reviews.open(h.projectId, { anchor: { changeSetId: opened.id }, body: '上限的理由？' }, pm)
		await h.assets.upload(h.projectId, opened.id, { name: 'sketch.png', mediaType: 'image/png', contentBase64: PNG.toString('base64') }, pm)
		// QA 有 test.finalize、fixture.finalize，沒有 semantic.finalize：加了 Asset 也不能 dismiss。
		expect(await refusal(h.reviews.dismiss(h.projectId, thread.thread.id, {}, qa))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['semantic.finalize'] })
		await h.service.abandon(h.projectId, opened.id, pm)
		expect(await refusal(h.reviews.dismiss(h.projectId, thread.thread.id, {}, qa))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['semantic.finalize'] })
		// 只改 Asset 的變更集：看 merge 變更集權限，開啟中和關閉之後都一樣。
		const assetOnly = await h.service.open(h.projectId, { title: '只有一張圖' }, pm)
		await h.assets.upload(h.projectId, assetOnly.id, { name: 'only.png', mediaType: 'image/png', contentBase64: PNG.toString('base64') }, pm)
		const onAssetOnly = await h.reviews.open(h.projectId, { anchor: { changeSetId: assetOnly.id }, body: '這張圖要嗎？' }, pm)
		expect(await refusal(h.reviews.dismiss(h.projectId, onAssetOnly.thread.id, {}, qa))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['changeset.merge'] })
		await h.service.abandon(h.projectId, assetOnly.id, pm)
		expect(await refusal(h.reviews.dismiss(h.projectId, onAssetOnly.thread.id, {}, pm))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['changeset.merge'] })
		expect((await h.reviews.dismiss(h.projectId, onAssetOnly.thread.id, {}, h.admin)).thread.state).toBe('dismissed')
	})

	it('validates anchors in the version read: nodes by their own ID (Rules too), topics, change sets and other resources; deleted ones still resolve (27 §3, D247, D58)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '錨點' }, pm)
		const at = { changeSetId: opened.id }
		const asset = (await h.assets.upload(h.projectId, opened.id, { name: 'sketch.png', mediaType: 'image/png', contentBase64: PNG.toString('base64') }, pm)).asset
		expect((await h.reviews.open(h.projectId, { anchor: { resourceId: asset.id }, at, body: '這張圖' }, pm)).thread).toMatchObject({ anchorKind: 'asset', anchor: { resourceId: asset.id } })
		expect((await h.reviews.open(h.projectId, { anchor: { node: FEATURE }, at, body: 'Feature 本身' }, pm)).thread.anchorKind).toBe('feature')
		// 寫法要對：主題用 `{topicId}`、語意節點用 `{node}`；不存在的 ID、只在變更集裡的 Asset 在 main 上都解析不到。
		const wrong = await refusal(h.reviews.open(h.projectId, { anchor: { resourceId: TOPIC }, at, body: 'x' }, pm))
		expect(wrong).toMatchObject({ code: 'review.anchor_not_found' })
		expect(wrong.message).toContain('{ topicId }')
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { topicId: R0 }, at, body: 'x' }, pm))).toMatchObject({ code: 'review.anchor_not_found' })
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { node: '01936b3e-7d2a-7c4e-8f00-0000000000ff' }, at, body: 'x' }, pm))).toMatchObject({ code: 'review.anchor_not_found' })
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { resourceId: asset.id }, at: { branch: 'main' }, body: 'x' }, pm))).toMatchObject({ code: 'review.anchor_not_found' })
		// 版本：沒有寫、不是長期分支、不是開啟中的變更集都拒絕。
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { node: R0 }, body: 'x' }, pm))).toMatchObject({ code: 'review.invalid_input' })
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'feature/x' }, body: 'x' }, pm))).toMatchObject({ code: 'review.version_not_found' })
		// 分支要是分支名稱：git 的 revision 寫法（`main~1` 是 main 的前一個 commit）在讀之前就拒絕，不會解析成另一個 commit。
		for (const branch of ['main~1', 'main^', 'main@{0}'])
			expect(await refusal(h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch }, body: 'x' }, pm))).toMatchObject({ code: 'review.invalid_input' })
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { changeSetId: '01936b3e-7d2a-7c4e-8f00-0000000000fe' }, body: 'x' }, pm))).toMatchObject({ code: 'review.version_not_found' })
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { changeSetId: opened.id }, at: { branch: 'main' }, body: 'x' }, pm))).toMatchObject({ code: 'review.invalid_input' })
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { node: R0, topicId: TOPIC }, at, body: 'x' }, pm))).toMatchObject({ code: 'review.invalid_input' })
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { node: R0 }, at, body: '   ' }, pm))).toMatchObject({ code: 'review.invalid_input' })
		// 軟刪除的 Rule 仍然解析得到（D58），記成 `deleted`。
		const rule = await h.semantic.node(h.projectId, opened.id, R1, pm)
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'delete', id: R1 }], expectedRevisions: { [R1]: rule.resource.revision } }, pm)
		const onDeleted = await h.reviews.open(h.projectId, { anchor: { node: R1 }, at, body: '為什麼刪掉' }, pm)
		expect(onDeleted.thread.anchorKind).toBe('rule')
		expect(onDeleted.message.seen).toMatchObject({ anchor: 'deleted' })
		// 列表：依錨點、變更集、狀態篩選，分頁。
		const listed = await h.reviews.list(h.projectId, pm, { anchor: { node: R1 } })
		expect(listed.threads.map(thread => thread.id)).toEqual([onDeleted.thread.id])
		const page = await h.reviews.list(h.projectId, pm, { changeSetId: opened.id, limit: 2 })
		expect(page.threads).toHaveLength(2)
		const rest = await h.reviews.list(h.projectId, pm, { changeSetId: opened.id, cursor: page.nextCursor! })
		expect(rest.threads).toHaveLength(1)
		expect(rest.nextCursor).toBeUndefined()
		expect((await h.reviews.list(h.projectId, pm, { states: ['resolved'] })).threads).toEqual([])
	})

	// W-03f（27 §3〔共識：D356、D357〕〔推得：D155、D329、D357〕）：留言可以錨定在例子表的列上，`{ node: <Scenario ID>, row: <列 ID> }`，記下的 digest 是列的
	// digest；拿掉的列就是刪除、不留刪除標記，之後的訊息看到 `missing`（27 §4 第 7 點：照解析不到的錨點歸檔）。
	it('anchors a thread on a row of a Scenario\'s examples table, with the row\'s digest; a removed row reads as missing (W-03f, D356, D357)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '例子表' }, pm)
		const at = { changeSetId: opened.id }
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'noun', alias: 'tmp:count', data: { key: 'favoriteCount', title: '收藏數', definition: '收藏的專案數。', type: { type: 'integer', min: '0' } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '收藏', when: ['收藏一個專案'], then: ['收藏成功'], demonstrates: [R0], examples: { inputs: ['favoriteCount'], expects: [], rows: [{ title: 'A', source: 'requirement', values: { favoriteCount: '1' }, expect: {} }, { title: 'B', source: 'requirement', values: { favoriteCount: '49' }, expect: {} }, { title: 'C', source: 'requirement', values: { favoriteCount: '10' }, expect: {} }] } } },
		] }, pm)
		const scenario = written.aliases['tmp:s']!
		const node = await h.semantic.node(h.projectId, opened.id, scenario, pm)
		const rows = ((node.node.data.examples as Record<string, unknown>).rows as { id: string }[]).map(row => row.id)
		const version = await h.service.compareIndexes(h.projectId, opened.id, pm, PRODUCT_WORKSPACE_INDEX)
		const onRow = await h.reviews.open(h.projectId, { anchor: { node: scenario, row: rows[0] }, at, body: '這一列的數字對嗎？' }, pm)
		expect(onRow.thread).toMatchObject({ anchor: { node: scenario, row: rows[0] }, anchorKind: 'scenario' })
		expect(onRow.message.seen).toMatchObject({ anchor: 'present', digest: pinDigests(version.head.index, PRODUCT_IMPACT_POLICY).get(rows[0]!) })
		expect(onRow.message.seen!.digest).not.toBe(pinDigests(version.head.index, PRODUCT_IMPACT_POLICY).get(scenario))
		// 先找到 Scenario 再找列：沒有這一列、不是 Scenario 都解析不到；row 只跟 node。
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { node: scenario, row: R1 }, at, body: 'x' }, pm))).toMatchObject({ code: 'review.anchor_not_found' })
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { node: R0, row: rows[0] }, at, body: 'x' }, pm))).toMatchObject({ code: 'review.anchor_not_found' })
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { topicId: TOPIC, row: rows[0] }, at, body: 'x' }, pm))).toMatchObject({ code: 'review.invalid_input' })
		// 列表（27 §3〔共識：D382〕）：給了列只列那一列的留言串；只給 Scenario 時是 Scenario 本身和它所有列上的留言串（本身 1 串＋列上 3 串 → 4 串）。
		const onScenario = await h.reviews.open(h.projectId, { anchor: { node: scenario }, at, body: '整個情境' }, pm)
		const onOthers = [await h.reviews.open(h.projectId, { anchor: { node: scenario, row: rows[1] }, at, body: 'B 這一列' }, pm), await h.reviews.open(h.projectId, { anchor: { node: scenario, row: rows[2] }, at, body: 'C 這一列' }, pm)]
		expect((await h.reviews.list(h.projectId, pm, { anchor: { node: scenario, row: rows[0] } })).threads.map(thread => thread.id)).toEqual([onRow.thread.id])
		expect((await h.reviews.list(h.projectId, pm, { anchor: { node: scenario } })).threads.map(thread => thread.id).sort()).toEqual([onRow.thread.id, ...onOthers.map(item => item.thread.id), onScenario.thread.id].sort())
		// 拿掉那一列（整份取代、依 title 對應）：之後的訊息看到 missing。
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: scenario, data: { title: '收藏', when: ['收藏一個專案'], then: ['收藏成功'], demonstrates: [R0], examples: { inputs: ['favoriteCount'], expects: [], rows: [{ title: 'B', source: 'requirement', values: { favoriteCount: '49' }, expect: {} }] } } }], expectedRevisions: { [scenario]: node.resource.revision } }, pm)
		const reply = await h.reviews.reply(h.projectId, onRow.thread.id, { body: '那一列拿掉了', at }, pm)
		expect(reply.message.seen).toMatchObject({ anchor: 'missing', digest: null })
	})

	it('records the version each message saw: change set or branch, commit and the node digest (27 §4, D73, D247)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '改 Rule' }, pm)
		const before = await h.service.compareIndexes(h.projectId, opened.id, pm, PRODUCT_WORKSPACE_INDEX)
		const first = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { changeSetId: opened.id }, body: '上限太低' }, pm)
		expect(first.message.seen).toEqual({ changeSetId: opened.id, branch: null, commit: before.head.commit, writeSequence: 0, anchor: 'present', digest: pinDigests(before.head.index, PRODUCT_IMPACT_POLICY).get(R0) })
		// 改了 Rule 之後的回覆看到新的 digest；main 上還是舊的。
		const rule = await h.semantic.node(h.projectId, opened.id, R0, pm)
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: R0, data: { statement: '收藏最多 100 個' } }], expectedRevisions: { [R0]: rule.resource.revision } }, pm)
		const after = await h.service.compareIndexes(h.projectId, opened.id, pm, PRODUCT_WORKSPACE_INDEX)
		const reply = await h.reviews.reply(h.projectId, first.thread.id, { body: '改成 100 了', at: { changeSetId: opened.id } }, pm)
		expect(reply.message.seen).toMatchObject({ changeSetId: opened.id, commit: after.head.commit, writeSequence: 1, anchor: 'present' })
		expect(reply.message.seen!.digest).not.toBe(first.message.seen!.digest)
		const onMain = await h.reviews.reply(h.projectId, first.thread.id, { body: 'main 上還是 50', at: { branch: 'main' } }, pm)
		expect(onMain.message.seen).toMatchObject({ changeSetId: null, branch: 'main', commit: before.base.commit, anchor: 'present', digest: first.message.seen!.digest })
		// 回覆一定要寫版本（錨定在開啟中的變更集上時預設是那個變更集）。
		expect(await refusal(h.reviews.reply(h.projectId, first.thread.id, { body: 'x' }, pm))).toMatchObject({ code: 'review.invalid_input' })
		const whole = await h.reviews.open(h.projectId, { anchor: { changeSetId: opened.id }, body: '整體' }, pm)
		expect(whole.message.seen).toEqual({ changeSetId: opened.id, branch: null, commit: after.head.commit, writeSequence: 1, anchor: null, digest: null })
		expect((await h.reviews.reply(h.projectId, whole.thread.id, { body: '同意' }, pm)).message.seen).toMatchObject({ changeSetId: opened.id })
		// 留言串和全部的訊息依序讀得到；狀態改變沒寫版本時不記。
		await h.reviews.markReady(h.projectId, first.thread.id, {}, pm)
		const detail = await h.reviews.get(h.projectId, first.thread.id, pm)
		expect(detail.messages.map(message => [message.position, message.kind, message.seen?.branch ?? message.seen?.changeSetId ?? null])).toEqual([[0, 'comment', opened.id], [1, 'comment', opened.id], [2, 'comment', 'main'], [3, 'state', null]])
		expect(detail.thread).toMatchObject({ state: 'ready', messageCount: 4 })
	})

	it('stores threads with conditional state changes and deletes them with the project (store; 29 §7)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const changeSet = await h.topicChangeSet(pm)
		const opened = await h.reviews.open(h.projectId, { anchor: { changeSetId: changeSet.id }, body: '整體' }, pm)
		// 兩個人同時定案：只有一個成功，另一個拿到目前的狀態。
		const results = await Promise.allSettled([h.reviews.resolve(h.projectId, opened.thread.id, {}, pm), h.reviews.dismiss(h.projectId, opened.thread.id, {}, pm)])
		expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
		expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'review.invalid_transition' } })
		expect((await h.reviews.get(h.projectId, opened.thread.id, pm)).thread.messageCount).toBe(2)
		await database.db.transaction().execute(trx => deleteProjectReviewRows(trx, h.projectId))
		expect(await reviewStore.get(h.projectId, opened.thread.id)).toBeUndefined()
		expect(await reviewStore.messages(h.projectId, opened.thread.id)).toEqual([])
	})

	it('opens threads on a change set version and makes them blocking under the change set lock, so a merge in flight sees all of them (22 §3, D126)', async () => {
		let reached!: () => void
		let release!: () => void
		const atPush = new Promise<void>((resolve) => { reached = resolve })
		const gate = new Promise<void>((resolve) => { release = resolve })
		const h = await harness({ beforePush: async () => {
			reached()
			await gate
		} })
		const pm = await h.member('pm')
		const qa = await h.member('qa')
		const changeSet = await h.topicChangeSet(pm)
		const advisory = await h.reviews.open(h.projectId, { anchor: { changeSetId: changeSet.id }, body: '只是建議', blocking: false }, qa)
		const merging = h.merges.merge(h.projectId, changeSet.id, h.admin)
		// merge 已經通過合併前的限制、停在 push 之前：這時候開的阻擋性留言串、改成阻擋性，都要等 merge 結束，之後變更集已經關閉。
		await atPush
		const opening = refusal(h.reviews.open(h.projectId, { anchor: { topicId: TOPIC }, at: { changeSetId: changeSet.id }, body: '等一下' }, qa))
		const blocking = refusal(h.reviews.setBlocking(h.projectId, advisory.thread.id, { blocking: true }, qa))
		release()
		expect(await merging).toMatchObject({ changeSet: { state: 'merged' } })
		expect(await opening).toMatchObject({ code: 'review.version_not_found' })
		expect(await blocking).toMatchObject({ code: 'review.invalid_transition' })
		expect((await h.reviews.list(h.projectId, qa, { changeSetId: changeSet.id })).threads.map(thread => [thread.id, thread.blocking])).toEqual([[advisory.thread.id, false]])
	})

	it('decides who finalizes a thread on a closed change set from what it changed when it closed, the same as while it was open, without its commits (D167)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const qa = await h.member('qa')
		const ux = await h.member('ux')
		// 誰能定案：沒有定案權限的人被拒絕時回傳的 `requiredKeys`。
		const finalizers = async (threadId: string) => ((await refusal(h.reviews.resolve(h.projectId, threadId, {}, qa))) as unknown as { requiredKeys: readonly string[] }).requiredKeys
		const changeSet = await h.topicChangeSet(pm)
		const onMerged = await h.reviews.open(h.projectId, { anchor: { changeSetId: changeSet.id }, body: '之後再看', blocking: false }, ux)
		const whileOpen = await finalizers(onMerged.thread.id)
		expect(whileOpen).toEqual(['topic.finalize'])
		await h.merges.merge(h.projectId, changeSet.id, h.admin)
		// 留言串服務看到的 commit 已經不在：照關閉時記下的分類判斷，不回 version_unavailable，結果和開啟中相同。
		expect(await finalizers(onMerged.thread.id)).toEqual(whileOpen)
		expect((await h.reviews.resolve(h.projectId, onMerged.thread.id, {}, pm)).thread.state).toBe('resolved')
		// 寫了又改回原樣：改到的分類（淨差異）是空的，開啟中和關閉之後都看 `changeset.merge`，不看寫入過的分類。
		const reverted = await h.service.open(h.projectId, { title: '改了又改回來' }, pm)
		const original = await h.topics.get(h.projectId, reverted.id, TOPIC, pm)
		const changed = await h.topics.update(h.projectId, reverted.id, TOPIC, { expectedRevision: original.topic.revision, title: '暫時' }, pm)
		await h.topics.update(h.projectId, reverted.id, TOPIC, { expectedRevision: changed.topic.revision, title: original.topic.title }, pm)
		const onReverted = await h.reviews.open(h.projectId, { anchor: { changeSetId: reverted.id }, body: '還是一樣', blocking: false }, ux)
		expect(await finalizers(onReverted.thread.id)).toEqual(['changeset.merge'])
		await h.service.abandon(h.projectId, reverted.id, pm)
		expect(await finalizers(onReverted.thread.id)).toEqual(['changeset.merge'])
		// 沒有寫入就放棄的變更集：`changeset.merge`。
		const empty = await h.service.open(h.projectId, { title: '空的' }, pm)
		const onAbandoned = await h.reviews.open(h.projectId, { anchor: { changeSetId: empty.id }, body: '還沒寫', blocking: false }, ux)
		await h.service.abandon(h.projectId, empty.id, pm)
		expect(await refusal(h.reviews.dismiss(h.projectId, onAbandoned.thread.id, {}, pm))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['changeset.merge'] })
		expect((await h.reviews.dismiss(h.projectId, onAbandoned.thread.id, {}, h.admin)).thread.state).toBe('dismissed')
	})

	it('gives a change set restored from its backup the same finalizers while open and after it closes (D184, D167)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const qa = await h.member('qa')
		const finalizers = async (threadId: string) => ((await refusal(h.reviews.resolve(h.projectId, threadId, {}, qa))) as unknown as { requiredKeys: readonly string[] }).requiredKeys
		const opened = await h.service.open(h.projectId, { title: '會遺失' }, pm)
		const current = await h.topics.get(h.projectId, opened.id, TOPIC, pm)
		await h.topics.update(h.projectId, opened.id, TOPIC, { expectedRevision: current.topic.revision, title: '改過' }, pm)
		// 等寫入之後的備份推上去（備份的 tree 就是 head 的 tree）。
		const headTree = git(h.clone, 'rev-parse', `${(await store.get(h.projectId, opened.id))!.headCommit}^{tree}`).trim()
		await vi.waitFor(() => expect(git(h.remote.path, 'for-each-ref', '--format=%(objectname)', `refs/specdesk/change-sets/${opened.id}`).trim() === '' ? '' : git(h.remote.path, 'rev-parse', `refs/specdesk/change-sets/${opened.id}^{tree}`).trim()).toBe(headTree), { timeout: 20_000, interval: 50 })
		// 資料庫遺失這個變更集，再從備份還原：寫入的紀錄照備份重建，改到的分類照內容算。
		await h.service.close()
		await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', opened.id).execute()
		await database.db.deleteFrom('change_set_conflicts').where('change_set_id', '=', opened.id).execute()
		await database.db.deleteFrom('change_sets').where('id', '=', opened.id).execute()
		await h.service.restoreBackup(h.projectId, opened.id, pm)
		expect((await store.get(h.projectId, opened.id))?.restoredAt).not.toBeNull()
		const thread = await h.reviews.open(h.projectId, { anchor: { changeSetId: opened.id }, body: '還原的', blocking: false }, pm)
		expect(await finalizers(thread.thread.id)).toEqual(['topic.finalize'])
		await h.service.abandon(h.projectId, opened.id, pm)
		expect(await finalizers(thread.thread.id)).toEqual(['topic.finalize'])
	})

	it('refuses NUL in a message, keeps newlines, and pages the messages of a thread (review)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const at = { branch: 'main' }
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { node: R0 }, at, body: 'a\u0000b' }, pm))).toMatchObject({ code: 'review.invalid_input' })
		const opened = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at, body: '第一行\n第二行' }, pm)
		expect(opened.message.body).toBe('第一行\n第二行')
		expect(await refusal(h.reviews.reply(h.projectId, opened.thread.id, { body: '有\u0000', at }, pm))).toMatchObject({ code: 'review.invalid_input' })
		for (const body of ['二', '三']) await h.reviews.reply(h.projectId, opened.thread.id, { body, at }, pm)
		const first = await h.reviews.get(h.projectId, opened.thread.id, pm, { limit: 2 })
		expect(first.messages.map(message => message.position)).toEqual([0, 1])
		expect(first.nextCursor).toBe('1')
		const rest = await h.reviews.get(h.projectId, opened.thread.id, pm, { cursor: first.nextCursor!, limit: 2 })
		expect(rest.messages.map(message => message.body)).toEqual(['三'])
		expect(rest.nextCursor).toBeUndefined()
		expect(await refusal(h.reviews.get(h.projectId, opened.thread.id, pm, { cursor: 'x' }))).toMatchObject({ code: 'review.invalid_input' })
	})

	// 每條 Rule 一個檔案之後（D321），同一個 ID 只會因為繞過服務的檔案出現在兩個集合裡（validate 報 `validation.duplicate_id`）。
	it('anchors a duplicated ID on its copy that is not deleted (20 §7, like P1-05)', async () => {
		const duplicate = '01936b3e-7d2a-7c4e-8f00-0000000000c1'
		const h = await harness({ prepare: async (workspace) => {
			// 已軟刪除的那一份是 Feature 的檔案；沒有刪除的那一份是 Rule 的檔案。
			await writeFile(join(workspace, 'semantic', 'features', `${duplicate}.json`), resourceJsonBytes({ id: duplicate, title: '舊的', summary: '舊的', rank: 'a0', deleted: true }))
			await writeFile(join(workspace, 'semantic', 'rules', `${duplicate}.json`), resourceJsonBytes({ id: duplicate, parent: FEATURE, rank: 'a8', statement: [{ text: '新的說法' }] }))
		} })
		const pm = await h.member('pm')
		const opened = await h.reviews.open(h.projectId, { anchor: { node: duplicate }, at: { branch: 'main' }, body: '哪一個？' }, pm)
		expect(opened.thread.anchorKind).toBe('rule')
		expect(opened.message.seen).toMatchObject({ anchor: 'present' })
	})

	// P1-28（docs/plan/phase-1.md）的驗收：「每個分類 × 撰寫、核准、定案的權限矩陣測試」。第 1 階段有資源的分類是 config、semantic、fixture、
	// topic（`categories.ts`）；其餘六個分類還沒有資源，它們的權限放在「別的分類的權限」那一邊：全部加起來也寫不了、核准不了、定案不了
	// 這四個分類的內容（22 §1.1、D130）。工具列給誰看在 `permission-categories.test.ts`。
	describe('the permission matrix: category × write, approve, finalize (P1-28; 22 §1.1, D122, D130, D154, D167, D243)', () => {
		type Harness = Awaited<ReturnType<typeof harness>>
		/** 專案的一位成員，帶一個只有這些權限的職責。 */
		async function holder(h: Harness, permissions: readonly string[]): Promise<Readonly<{ actor: Account; roleId: string }>> {
			const role = await projects.createRole(h.projectId, { name: `r-${randomBytes(3).toString('hex')}`, permissions }, CLI)
			const actor = await account()
			await projects.addMember(h.projectId, { accountId: actor.accountId, roleIds: [role.id] }, CLI)
			return { actor, roleId: role.id }
		}

		/** 在變更集裡寫一個這個分類的資源；回傳定案權限看這個分類的錨點。 */
		const WRITES: Readonly<Record<'config' | 'semantic' | 'fixture' | 'topic', (h: Harness, changeSetId: string, actor: Account) => Promise<Record<string, string>>>> = {
			// Workspace 設定沒有自己的錨點（`{scope:"workspace"}` 還沒做）：只改設定的變更集，`{changeSetId}` 看 `config.finalize`（D167）。
			config: async (h, changeSetId, actor) => {
				await h.settings.configure(h.projectId, changeSetId, { op: 'update', approvals: { distinctApprovers: true } }, actor)
				return { changeSetId }
			},
			semantic: async (h, changeSetId, actor) => {
				const rule = await h.semantic.node(h.projectId, changeSetId, R0, actor)
				await h.semantic.write(h.projectId, changeSetId, { operations: [{ op: 'update', id: R0, data: { statement: '收藏最多 100 個' } }], expectedRevisions: { [R0]: rule.resource.revision } }, actor)
				return { node: R0 }
			},
			fixture: async (h, changeSetId, actor) => {
				const created = await h.fixtures.create(h.projectId, changeSetId, { name: '三個專案', value: [1, 2, 3] }, actor)
				return { resourceId: created.fixture.id }
			},
			topic: async (h, changeSetId, actor) => {
				const current = await h.topics.get(h.projectId, changeSetId, TOPIC, actor)
				await h.topics.update(h.projectId, changeSetId, TOPIC, { expectedRevision: current.topic.revision, title: '收藏功能' }, actor)
				return { topicId: TOPIC }
			},
		}
		const CATEGORIES = Object.keys(WRITES) as (keyof typeof WRITES)[]

		it('covers every category that has resources: a collection mapped to a new category must get a row here', () => {
			const withResources = new Set(['workspace', ...PRODUCT_RESOURCE_COLLECTIONS.map(collection => collection.kind)].map(kind => categoryOfResource(kind)))
			expect([...withResources].sort()).toEqual([...CATEGORIES].sort())
		})

		it.each(CATEGORIES)('%s: only its own write, approve and finalize permissions write, approve and finalize it', async (category: ContentCategory & keyof typeof WRITES) => {
			const h = await harness()
			const own = ['write', 'approve', 'finalize'].map(action => `${category}.${action}`)
			// 別的分類的每一個權限加上流程類的權限，就是沒有這個分類的三個。
			const outsider = await holder(h, PROJECT_PERMISSION_KEYS.filter(key => !own.includes(key)))
			const writer = await holder(h, [`${category}.write`])
			const approver = await holder(h, [`${category}.approve`])
			const finalizer = await holder(h, [`${category}.finalize`])
			const opened = await h.service.open(h.projectId, { title: `改 ${category}` }, writer.actor)

			// 撰寫：要 `<分類>.write`（D122）；核准和定案的權限不能寫。
			for (const who of [outsider, approver, finalizer])
				expect(await refusal(WRITES[category](h, opened.id, who.actor))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: [`${category}.write`] })
			const anchor = await WRITES[category](h, opened.id, writer.actor)
			await h.service.markReady(h.projectId, opened.id, writer.actor)

			// 核准：要 `<分類>.approve`（22 §2.1）；撰寫和定案的權限不能核准。
			const record = (await store.get(h.projectId, opened.id))!
			const approval = (who: Readonly<{ actor: Account; roleId: string }>) => h.approvals.approve(h.projectId, opened.id, { writeSequence: record.writeSequence, targetGeneration: record.targetGeneration, roleIds: [who.roleId] }, who.actor)
			for (const who of [outsider, writer, finalizer])
				expect(await refusal(approval(who))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: [`${category}.approve`] })
			expect((await approval(approver)).approval).toMatchObject({ accountId: approver.actor.accountId })

			// 定案：resolve、dismiss、改阻擋性都要 `<分類>.finalize`（22 §1.1、27 §2、D167、D288）；撰寫和核准的權限不行。留言串由另一個人開
			// （發起人本人可以 resolve 自己開的、改它的阻擋性，D125、D126；`ui` 不是這裡的任何一個分類）。
			const asker = await holder(h, ['ui.write'])
			const first = (await h.reviews.open(h.projectId, { anchor, at: { changeSetId: opened.id }, body: '這裡要再確認' }, asker.actor)).thread.id
			const second = (await h.reviews.open(h.projectId, { anchor, at: { changeSetId: opened.id }, body: '還有一個問題' }, asker.actor)).thread.id
			const denied = { code: 'auth.scope_denied', requiredKeys: [`${category}.finalize`] }
			for (const who of [outsider, writer, approver]) {
				expect(await refusal(h.reviews.resolve(h.projectId, first, {}, who.actor))).toMatchObject(denied)
				expect(await refusal(h.reviews.dismiss(h.projectId, first, {}, who.actor))).toMatchObject(denied)
				// 改阻擋性的拒絕有自己的代碼，訊息裡寫出要哪個定案權限（D126）。
				const blocked = await refusal(h.reviews.setBlocking(h.projectId, first, { blocking: false }, who.actor))
				expect(blocked).toMatchObject({ code: 'review.blocking_not_allowed' })
				expect(blocked.message).toContain(`(${category}.finalize)`)
			}
			expect((await h.reviews.setBlocking(h.projectId, first, { blocking: false }, finalizer.actor)).thread.blocking).toBe(false)
			expect((await h.reviews.resolve(h.projectId, first, {}, finalizer.actor)).thread.state).toBe('resolved')
			expect((await h.reviews.dismiss(h.projectId, second, {}, finalizer.actor)).thread.state).toBe('dismissed')
		})

		it('Asset: any write permission writes it, nobody approves it, any finalize permission finalizes a thread on it (D154, D167, D249)', async () => {
			const h = await harness()
			const png = { mediaType: 'image/png', contentBase64: PNG.toString('base64') }
			// 每一個分類的撰寫權限單獨都能寫 Asset，包括這個階段還沒有資源的分類。
			const writer = await holder(h, ['ui.write'])
			const noWrite = await holder(h, PROJECT_PERMISSION_KEYS.filter(key => !key.endsWith('.write')))
			const noFinalize = await holder(h, PROJECT_PERMISSION_KEYS.filter(key => !key.endsWith('.finalize')))
			const opened = await h.service.open(h.projectId, { title: '加一張圖' }, writer.actor)
			expect(await refusal(h.assets.upload(h.projectId, opened.id, { name: 'no.png', ...png }, noWrite.actor))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: CONTENT_CATEGORIES.map(category => `${category}.write`) })
			const asset = (await h.assets.upload(h.projectId, opened.id, { name: 'sketch.png', ...png }, writer.actor)).asset
			for (const category of CONTENT_CATEGORIES.filter(category => category !== 'ui'))
				expect((await h.assets.upload(h.projectId, opened.id, { name: `${category}.png`, ...png }, (await holder(h, [`${category}.write`])).actor)).asset.name, category).toBe(`${category}.png`)
			await h.service.markReady(h.projectId, opened.id, writer.actor)
			// 只改 Asset 的變更集沒有要核准的分類（D249）：有全部核准權限的人也核准不了。
			const record = (await store.get(h.projectId, opened.id))!
			expect(await refusal(h.approvals.approve(h.projectId, opened.id, { writeSequence: record.writeSequence, targetGeneration: record.targetGeneration, roleIds: [noWrite.roleId] }, noWrite.actor))).toMatchObject({ code: 'approval.nothing_to_approve' })
			// 錨定在 Asset 上：每一個內容分類的定案權限單獨都能定案（D167）；撰寫、核准和流程類的權限不行。
			for (const category of CONTENT_CATEGORIES) {
				const thread = await h.reviews.open(h.projectId, { anchor: { resourceId: asset.id }, at: { changeSetId: opened.id }, body: `這張圖（${category}）` }, writer.actor)
				expect(await refusal(h.reviews.dismiss(h.projectId, thread.thread.id, {}, noFinalize.actor)), category).toMatchObject({ code: 'auth.scope_denied', requiredKeys: CONTENT_CATEGORIES.map(each => `${each}.finalize`) })
				expect((await h.reviews.dismiss(h.projectId, thread.thread.id, {}, (await holder(h, [`${category}.finalize`])).actor)).thread.state, category).toBe('dismissed')
			}
		})
	})

	it('follows the project state: no comments or finalizing while credentials failed or archived, reads go on; nothing before the Workspace exists (29 §8, D197, D236)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.reviews.open(h.projectId, { anchor: { topicId: TOPIC }, at: { branch: 'main' }, body: '問題' }, pm)
		await projects.setCredentialsFailed(h.projectId, true, CLI)
		expect(await refusal(h.reviews.open(h.projectId, { anchor: { topicId: TOPIC }, at: { branch: 'main' }, body: 'x' }, pm))).toMatchObject({ code: 'project.credentials_invalid' })
		expect(await refusal(h.reviews.reply(h.projectId, opened.thread.id, { body: 'x', at: { branch: 'main' } }, pm))).toMatchObject({ code: 'project.credentials_invalid' })
		expect(await refusal(h.reviews.resolve(h.projectId, opened.thread.id, {}, pm))).toMatchObject({ code: 'project.credentials_invalid' })
		expect((await h.reviews.get(h.projectId, opened.thread.id, pm)).thread.state).toBe('open')
		await projects.setCredentialsFailed(h.projectId, false, CLI)
		await projects.archive(h.projectId, h.admin)
		expect(await refusal(h.reviews.markReady(h.projectId, opened.thread.id, {}, pm))).toMatchObject({ code: 'project.archived' })
		expect(await refusal(h.reviews.dismiss(h.projectId, opened.thread.id, {}, pm))).toMatchObject({ code: 'project.archived' })
		expect(await refusal(h.reviews.setBlocking(h.projectId, opened.thread.id, { blocking: false }, pm))).toMatchObject({ code: 'project.archived' })
		expect((await h.reviews.list(h.projectId, pm)).threads.map(thread => thread.id)).toEqual([opened.thread.id])

		const fresh = await harness({ empty: true })
		expect((await projects.projectState(fresh.projectId))?.phase).toBe('uninitialized')
		expect(await refusal(fresh.reviews.list(fresh.projectId, fresh.admin))).toMatchObject({ code: 'project.uninitialized' })
		expect(await refusal(fresh.reviews.open(fresh.projectId, { anchor: { topicId: TOPIC }, at: { branch: 'main' }, body: 'x' }, fresh.admin))).toMatchObject({ code: 'project.uninitialized' })
	})

	// C 級（21 §4、22 §3〔共識：D472〕）：merge 擋這個 merge 新造成的已知矛盾，用診斷碼、節點和位置和目標分支 merge 前的狀態比（D459）；
	// 目標分支上本來就有的不擋；新的可以用豁免的 Decision（11 §7.4）放行。
	it('blocks a merge with the known contradictions it brings, not the ones the target branch has, and lets a waived one through (C, 21 §4, 22 §3, D472)', async () => {
		const role = { key: 'role', title: '角色', definition: '使用者的角色。', type: { type: 'enum', values: ['admin', 'guest'] } }
		const table = { key: 'access', inputs: ['role'], outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }], hitPolicy: 'unique', rules: [{ key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }, { key: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }] }
		const examples = (value: string, expected: string) => ({ inputs: ['role'], expects: ['access.allowed'], rows: [{ title: value, source: 'requirement', values: { role: value }, expect: { 'access.allowed': expected } }] })
		let ids: Readonly<Record<string, string>> = {}
		// merge 服務給豁免查詢的 `contains`（D394、D482 (4)）：答的是這次 merge 的結果包不包含那個 commit。
		let contains: ((mergedCommit: string) => Promise<boolean>) | undefined
		const h = await harness({ onWaivers: (given) => { contains = given }, prepare: async (workspace) => {
			// 目標分支上本來就有的矛盾：訪客那一列預期 yes，表說 no。
			const engine = new FileNativePersistence({ worktreeRoot: dirname(workspace), dataDirectory: join(base, `engine-${randomBytes(4).toString('hex')}`), schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY, collections: PRODUCT_RESOURCE_COLLECTIONS })
			const written = await write(engine, [
				{ op: 'create', kind: 'noun', data: role },
				{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: FEATURE, statement: '管理員可以收藏，訪客不行。', decisionTable: table } },
				{ op: 'create', kind: 'scenario', alias: 'tmp:old', data: { title: '訪客收藏', when: ['收藏'], then: ['看到結果'], demonstrates: ['tmp:r'], examples: examples('guest', 'yes') } },
			])
			ids = Object.fromEntries(Object.entries(written.aliases).map(([alias, id]) => [alias.slice(4), id]))
		} })
		const pm = await h.member('pm')
		// 本來就有的不擋：只改主題的變更集照常 merge。
		const topicOnly = await h.topicChangeSet(pm)
		const validated = async (id: string) => {
			const report = await h.semantic.validate(h.projectId, id, pm, { wait: true })
			return { mergeBlocked: report.mergeBlocked, blocking: report.diagnostics.filter(item => item.blocksMerge).map(item => [item.code, item.node, item.path]), known: report.diagnostics.filter(item => item.code === 'example.mismatch').map(item => item.preExisting ?? false) }
		}
		// validate 說的和 merge 做的一樣（`mergeBlocked`、`blocksMerge`）。
		expect(await validated(topicOnly.id)).toEqual({ mergeBlocked: false, blocking: [], known: [true] })
		expect(await h.merges.merge(h.projectId, topicOnly.id, h.admin)).toMatchObject({ changeSet: { state: 'merged' } })
		// 這個變更集帶進新的矛盾：管理員那一列預期 no，表說 yes。
		const opened = await h.service.open(h.projectId, { title: '管理員的例子' }, pm)
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'create', kind: 'scenario', alias: 'tmp:new', data: { title: '管理員收藏', when: ['收藏'], then: ['看到結果'], demonstrates: [ids.r!], examples: examples('admin', 'no') } }] }, pm)
		const scenario = written.aliases['tmp:new']!
		await h.service.markReady(h.projectId, opened.id, pm)
		const record = (await store.get(h.projectId, opened.id))!
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: record.writeSequence, targetGeneration: record.targetGeneration, roleIds: [await h.roleId('pm')] }, pm)
		const blocked = await refusal(h.merges.merge(h.projectId, opened.id, h.admin)) as Error & { diagnostics: readonly { code: string; node?: string; path: string }[] }
		// 先 merge 的只改主題的變更集在這次的結果裡；不在這個 clone 裡的 commit 不算。
		const earlier = (await store.get(h.projectId, topicOnly.id))!.mergedCommit!
		expect(await contains!(earlier)).toBe(true)
		expect(await contains!('0'.repeat(40))).toBe(false)
		expect(blocked).toMatchObject({ code: 'merge.restrictions' })
		expect(blocked.diagnostics.map(item => [item.code, item.node ?? null])).toEqual([['merge.new_contradiction', null], ['example.mismatch', scenario]])
		const mismatch = blocked.diagnostics[1]!
		expect(mismatch.path).toMatch(/^\/examples\/rows\/0\/expect\//u)
		expect(await validated(opened.id)).toMatchObject({ mergeBlocked: true, blocking: [[mismatch.code, scenario, mismatch.path]] })
		// 豁免：在變更集的版本上 resolve 錨在那一列的留言串，附上豁免的 Decision。
		const node = await h.semantic.node(h.projectId, opened.id, scenario, pm)
		const row = ((node.node.data.examples as Record<string, unknown>).rows as { id: string }[])[0]!.id
		const at = { changeSetId: opened.id }
		const thread = await h.reviews.open(h.projectId, { anchor: { node: scenario, row }, at, body: '管理員這一列先照這樣，下一版再改。', blocking: false }, pm)
		await h.reviews.resolve(h.projectId, thread.thread.id, { at, decision: { body: '先豁免，下一版改例子。', kind: 'waive', finding: { code: mismatch.code, node: scenario, path: mismatch.path.replace('/rows/0/', `/rows/${row}/`) } } }, pm)
		expect(await validated(opened.id)).toMatchObject({ mergeBlocked: false, blocking: [] })
		expect(await h.merges.merge(h.projectId, opened.id, h.admin)).toMatchObject({ changeSet: { state: 'merged' } })
		// 之後別的 merge 查豁免時，這個已經 merge 的變更集的 Decision 要那次 merge 在結果裡才算（D394、D482 (4)）。
		const mergedCommit = (await store.get(h.projectId, opened.id))!.mergedCommit!
		const asked: string[] = []
		const later = (answer: boolean) => h.reviews.mergeWaivers(h.projectId, null, [scenario], async (commit) => { asked.push(commit); return answer })
		expect((await later(true)).map(binding => binding.finding?.node)).toEqual([scenario])
		expect(await later(false)).toEqual([])
		expect(asked).toEqual([mergedCommit, mergedCommit])
	})

	// 豁免要那個版本真的有這個矛盾（D499、11 §7.4）：還沒算完時不能說沒有，也不能記一份不確定的。
	it('records a waiver as soon as the contradiction is known, waits for the node\'s own claims otherwise, and says so when they are not done (D499)', async () => {
		const formula = (key: string, max: string) => ({ parent: FEATURE, statement: `${key} 的說明。`, expression: { formulas: { [key]: { type: { type: 'integer', min: '0', max }, expression: { op: 'add', args: [{ noun: 'amount' }, { literal: { type: 'integer', value: '1' } }] } } } } })
		let ids: Readonly<Record<string, string>> = {}
		const h = await harness({ checksWaitMs: 200, prepare: async (workspace) => {
			const engine = new FileNativePersistence({ worktreeRoot: dirname(workspace), dataDirectory: join(base, `engine-${randomBytes(4).toString('hex')}`), schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY, collections: PRODUCT_RESOURCE_COLLECTIONS })
			ids = (await write(engine, [
				{ op: 'create', kind: 'noun', data: { key: 'amount', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
				{ op: 'create', kind: 'rule', alias: 'tmp:bad', data: formula('bad', '9') },
				{ op: 'create', kind: 'rule', alias: 'tmp:other', data: formula('other', '10') },
			])).aliases
		} })
		const pm = await h.member('pm')
		const rule = ids['tmp:bad']!
		const at = { branch: 'main' }
		const open = async () => (await h.reviews.open(h.projectId, { anchor: { node: rule }, at, body: '先這樣。', blocking: false }, pm)).thread.id
		const { id: reading } = await h.service.open(h.projectId, { title: 'read' }, pm)
		const { data } = (await h.semantic.node(h.projectId, reading, rule, pm)).node as unknown as { data: { expression: { formulas: Record<string, { id: string }> } } }
		const finding = { code: 'formula.result_out_of_range', node: rule, path: `/expression/formulas/${data.expression.formulas.bad!.id}` }
		const waive = (thread: string) => h.reviews.resolve(h.projectId, thread, { at, decision: { body: '下一版改。', kind: 'waive', finding } }, pm)
		const claims = holdClaims()
		try {
			const thread = await open()
			// 只等錨點的節點自己的主張；到了時間還沒算完：不記，留言串還開著。
			expect(await refusal(waive(thread))).toMatchObject({ code: 'review.checks_pending', checksPending: { remaining: 1 } })
			expect(claims.waiting().map(reads('bad'))).toEqual([true])
			expect((await h.reviews.get(h.projectId, thread, pm)).thread.state).toBe('open')
			// 別的 Rule 的主張沒有結果不影響。
			claims.release()
			await vi.waitFor(async () => expect((await waive(thread)).thread.state).toBe('resolved'), { timeout: 20_000 })
			expect(claims.started).toHaveLength(1)
			// 「接受為驗證依據」不看矛盾，不用等。
			const accepted = await open()
			const fresh = holdClaims()
			expect((await h.reviews.resolve(h.projectId, accepted, { at, decision: { body: '人工確認過。', kind: 'accept_as_evidence' } }, pm)).thread.state).toBe('resolved')
			expect(fresh.started).toEqual([])
			// 檢查中途停了：另一個代碼。
			holdClaims({ open: true, dies: () => true })
			clearDerivedIndexCache()
			expect(await refusal(waive(await open()))).toMatchObject({ code: 'review.checks_unavailable' })
		}
		finally {
			claims.open()
			useSlicedClaims()
		}
	})

	it('does not wait for a waiver that cannot hold, asks again who may record it after waiting, and leaves nothing behind for a closed change set (D499)', async () => {
		const formula = { parent: FEATURE, statement: '加一。', expression: { formulas: { bad: { type: { type: 'integer', min: '0', max: '9' }, expression: { op: 'add', args: [{ noun: 'amount' }, { literal: { type: 'integer', value: '1' } }] } } } } }
		const setup = async (checksWaitMs: number) => {
			const h = await harness({ checksWaitMs })
			const pm = await h.member('pm')
			const { id } = await h.service.open(h.projectId, { title: '公式' }, pm)
			const rule = (await h.semantic.write(h.projectId, id, { operations: [
				{ op: 'create', kind: 'noun', data: { key: 'amount', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
				{ op: 'create', kind: 'rule', alias: 'tmp:r', data: formula },
			] }, pm)).aliases['tmp:r']!
			const at = { changeSetId: id }
			const thread = (await h.reviews.open(h.projectId, { anchor: { node: rule }, at, body: '先這樣。', blocking: false }, pm)).thread.id
			const waive = (finding?: Readonly<{ code: string; node: string; path: string }>) => h.reviews.resolve(h.projectId, thread, { at, decision: { body: '下一版改。', kind: 'waive', ...(finding ? { finding } : {}) } }, pm)
			return { h, pm, id, rule, thread, waive }
		}
		try {
			const patient = await setup(60_000)
			const claims = holdClaims()
			// 算完也不會成立的請求馬上拒絕，不要主張。
			expect(await refusal(patient.waive({ code: 'formula.result_out_of_range', node: FEATURE, path: '/statement' }))).toMatchObject({ code: 'review.invalid_input' })
			expect(claims.started).toEqual([])
			// 等的時候拿掉了權限：算完了也不記。
			const waiting = refusal(patient.waive())
			await vi.waitFor(() => expect(claims.waiting()).toHaveLength(1), { timeout: 20_000 })
			await projects.setMemberRoles(patient.h.projectId, patient.pm.accountId, [await patient.h.roleId('qa')], CLI)
			claims.release()
			expect(await waiting).toMatchObject({ code: 'auth.scope_denied' })
			expect((await patient.h.reviews.get(patient.h.projectId, patient.thread, patient.h.admin)).thread.state).toBe('open')
			// 等不到，變更集也關閉了：不留在背景。
			const brief = await setup(10_000)
			clearDerivedIndexCache()
			const left = holdClaims()
			const closed = refusal(brief.waive())
			await vi.waitFor(() => expect(left.waiting()).toHaveLength(1), { timeout: 20_000 })
			await brief.h.service.abandon(brief.h.projectId, brief.id, brief.pm)
			expect(await closed).toMatchObject({ code: 'review.version_not_found' })
			expect([left.waiting(), claimOwners()]).toEqual([[], []])
			// 等到了，但是變更集已經關閉：也不記。
			const late = await setup(60_000)
			clearDerivedIndexCache()
			const done = holdClaims()
			const abandoned = refusal(late.waive())
			await vi.waitFor(() => expect(done.waiting()).toHaveLength(1), { timeout: 20_000 })
			await late.h.service.abandon(late.h.projectId, late.id, late.pm)
			done.release()
			expect(await abandoned).toMatchObject({ code: 'review.version_not_found' })
			expect((await late.h.reviews.get(late.h.projectId, late.thread, late.pm)).thread.state).toBe('open')
		}
		finally { useSlicedClaims() }
	})
})
