import { randomBytes } from 'node:crypto'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { generateUuidV7 } from '../src/domain/uuid-v7'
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
import { SecretKeyring } from '../src/platform/secret-key'
import { LastValidSettingsStore } from '../src/platform/workspace/last-valid-settings'
import { projectErrorReply } from '../src/server/project-error-body'
import { createApprovalService, workspaceApprovalRules } from '../src/server/projects/approvals'
import { createAssetService } from '../src/server/projects/assets'
import { createChangeSetService, type ChangeSetService } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { projectDataLayout } from '../src/server/projects/layout'
import { createMergeService, type MergeService } from '../src/server/projects/merge'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createSemanticService } from '../src/server/projects/semantic'
import { createTopicService, TopicError } from '../src/server/projects/topics'
import { createWorkspaceSettingsService, type WorkspaceSettingsService } from '../src/server/projects/workspace-settings'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, createG0Project, type BareRepository } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P1-09，docs/plan/phase-1.md）：「只含主題的變更集預設不需要核准就能 merge；主題不算受影響（D147）」。照 RFC：
// - 22 §1.1、§2.1（D130、D143、D178）：主題的分類是 `topic`，寫入要 `topic.write`，作者照 `topic` 分類；核准規則預設 0 位，merge
//   仍然要 `changeset.merge`。24 §1：主題有自己的寫入工具（建立、修改、軟刪除）；D58：軟刪除可以復原，已刪除的預設不列出。
// - 10 §3（D64）：狀態只有進行中、已封存，由 Agent 設定。10 §4（D63）：語意節點用 `derivedFrom` 指向主題。
// - 20 §8（D115、D153）：想法的參考資料引用 Asset，「沒有引用的 Asset」不列出被引用的。D230：衝突中的資源要帶目標版本的 revision。
// SQLite 和 PostgreSQL 跑同一份。

const CLI: ProjectActor = { kind: 'cli', label: 'test' }
type Account = Extract<ProjectActor, { kind: 'account' }>
const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4])

/** 遠端一開始就有的一個主題（D230 的衝突測試用）。 */
const SEEDED = '01936b3e-7d2a-7c4e-8f00-0000000000a9'

async function seed(workspace: string, title: string): Promise<void> {
	await mkdir(join(workspace, 'topics'), { recursive: true })
	await writeFile(join(workspace, 'topics', `${SEEDED}.json`), resourceJsonBytes({ id: SEEDED, title, status: 'active' }))
}

describe.each(TEST_DATABASE_KINDS)('topics in change sets on %s (P1-09)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
	let approvalStore: ApprovalStore
	let lastValidStore: LastValidSettingsStore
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
		tokens = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }) })
		base = await makeDirectoryOutsideGit('specdesk-topics-')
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

	/** 走完 G0 的專案，加上和伺服器 runtime 一樣接起來的變更集、Workspace 設定、核准（讀目標分支上的規則）、merge、Asset、語意節點和主題。 */
	async function harness(options: Readonly<{ prepare?: (workspace: string) => Promise<void> }> = {}) {
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const admin = await account()
		const remote = await createBareRepository({ prepare: async (workTree) => {
			await writeCurrentWorkspace(join(workTree, '.specdesk'))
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
		return {
			...g0, remote, home, admin, service, approvals, merges, roleId, member, memberWith,
			topics: createTopicService({ changeSets: () => service }),
			semantic: createSemanticService({ changeSets: () => service }),
			assets: createAssetService({ changeSets: () => service, maxBytes: () => 1024 * 1024 }),
		}
	}

	/** 有人直接在遠端的 main 上改了 Workspace（繞過服務）。 */
	async function pushToRemote(remote: BareRepository, mutate: (workspace: string) => Promise<void>): Promise<void> {
		git(remote.workTree, 'checkout', '-q', 'main')
		git(remote.workTree, 'fetch', '-q', 'origin')
		git(remote.workTree, 'reset', '-q', '--hard', 'origin/main')
		await mutate(join(remote.workTree, '.specdesk'))
		git(remote.workTree, 'add', '-A')
		git(remote.workTree, 'commit', '-q', '-m', 'outside change')
		git(remote.workTree, 'push', '-q', 'origin', 'main')
	}

	it('merges a change set holding only a topic with zero approvals, by someone with changeset.merge (acceptance; D143, D144, 22 §2.1)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '先保留想法' }, pm)
		const created = await h.topics.create(h.projectId, opened.id, { title: '專案收藏', summary: '收藏常用的專案', userStories: ['身為 PM，我想要收藏專案，以便快速打開'] }, pm)
		expect(created).toMatchObject({ written: true, topic: { title: '專案收藏', status: 'active', deleted: false } })
		const detail = await h.service.get(h.projectId, opened.id, pm)
		expect(detail.changedPaths).toEqual([`topics/${created.topic.id}.json`])
		expect(detail.authors).toEqual([expect.objectContaining({ accountId: pm.accountId, categories: ['topic'] })])
		await h.service.markReady(h.projectId, opened.id, pm)
		const evaluation = await h.approvals.evaluateForMerge(h.projectId, opened.id)
		expect(evaluation).toMatchObject({ satisfied: true, changedCategories: ['topic'], unclassifiedPaths: [], approvals: [], diagnostics: [] })
		// merge 仍然要「merge 變更集」權限：PM 範本沒有。
		expect(await refusal(h.merges.merge(h.projectId, opened.id, pm))).toMatchObject({ code: 'auth.scope_denied' })
		const result = await h.merges.merge(h.projectId, opened.id, h.admin)
		expect(result).toMatchObject({ changeSet: { state: 'merged' } })
		const merged = git(h.remote.path, 'rev-parse', 'refs/heads/main').trim()
		expect(git(h.remote.path, 'ls-tree', '-r', '--name-only', merged, '.specdesk/topics').trim()).toBe(`.specdesk/topics/${created.topic.id}.json`)
		expect(git(h.remote.path, 'show', '-s', '--format=%B', merged)).not.toContain('Specdesk-Approved-By')

		// 之後的變更集用 derivedFrom 指向已 merge 的主題（D144）：語意節點照語意規格的規則核准。
		const next = await h.service.open(h.projectId, { title: '從主題建立 Feature' }, pm)
		const written = await h.semantic.write(h.projectId, next.id, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '收藏', summary: '收藏專案', rules: [], derivedFrom: [created.topic.id] } },
			// Lifecycle 也可以帶 derivedFrom（11 §7.3〔推得：D250〕）。
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: { subject: { title: '收藏', summary: '收藏、取消' }, model: { kind: 'fsm', id: 'favorite', initial: 'off', states: { off: { on: { add: 'on' } }, on: { on: { remove: 'off' } } } }, derivedFrom: [created.topic.id] } },
		] }, pm)
		expect(withoutLifecycleChecks(written.validation)).toEqual([])
		const featureId = written.aliases['tmp:f']!
		const lifecycleId = written.aliases['tmp:l']!
		expect((await h.topics.get(h.projectId, next.id, created.topic.id, pm)).derivedBy).toEqual([
			{ kind: 'feature', id: featureId, file: `semantic/features/${featureId}.json`, path: '/derivedFrom/0' },
			{ kind: 'lifecycle', id: lifecycleId, file: `semantic/lifecycles/${lifecycleId}.json`, path: '/derivedFrom/0' },
		])
		// 已軟刪除的語意節點不列（D58）。
		const node = await h.semantic.node(h.projectId, next.id, featureId, pm)
		await h.semantic.write(h.projectId, next.id, { operations: [{ op: 'delete', id: featureId }], expectedRevisions: { [featureId]: node.resource.revision } }, pm)
		expect((await h.topics.get(h.projectId, next.id, created.topic.id, pm)).derivedBy.map(item => item.id)).toEqual([lifecycleId])
		await h.service.markReady(h.projectId, next.id, pm)
		expect(await h.approvals.evaluateForMerge(h.projectId, next.id)).toMatchObject({ satisfied: false, changedCategories: ['semantic'] })
	})

	it('still needs the semantic approvals when a change set holds a topic and semantic nodes (22 §2.1)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '主題加上 Feature' }, pm)
		const topic = await h.topics.create(h.projectId, opened.id, { title: '想法' }, pm)
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'create', kind: 'feature', data: { title: 'F', summary: 'S', rules: [], derivedFrom: [topic.topic.id] } }] }, pm)
		const ready = await h.service.markReady(h.projectId, opened.id, pm)
		const before = await h.approvals.evaluateForMerge(h.projectId, opened.id)
		expect(before.satisfied).toBe(false)
		expect([...before.changedCategories].sort()).toEqual(['semantic', 'topic'])
		expect(before.diagnostics.map(item => item.code)).toEqual(['approval.category_unsatisfied'])
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: ready.writeSequence, targetGeneration: ready.targetGeneration, roleIds: [await h.roleId('pm')] }, pm)
		expect((await h.approvals.evaluateForMerge(h.projectId, opened.id)).satisfied).toBe(true)
	})

	it('refuses topics from someone without topic.write and keeps nothing (22 §1.1)', async () => {
		const h = await harness()
		// QA 有 `semantic.write`，沒有 `topic.write`。
		const qa = await h.member('qa')
		const opened = await h.service.open(h.projectId, { title: '不能寫主題' }, qa)
		expect(await refusal(h.topics.create(h.projectId, opened.id, { title: 'x' }, qa))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['topic.write'] })
		expect(await h.service.get(h.projectId, opened.id, qa)).toMatchObject({ writeSequence: 0, changedPaths: [], authors: [] })
		// 只有 `topic.write` 的 token 也能寫（24 §1 自己的一組工具）。
		const writer = await h.memberWith(['topic.write'])
		const created = await tokens.create(h.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['topic.write'] }, writer)
		const agent: ProjectActor = { kind: 'account', accountId: writer.accountId, via: { tokenId: created.token.id, projectId: h.projectId, permissions: ['topic.write'] } }
		const mine = await h.service.open(h.projectId, { title: 'Agent 寫主題' }, agent)
		expect(await h.topics.create(h.projectId, mine.id, { title: '想法' }, agent)).toMatchObject({ written: true })
	})

	it('creates, updates (status, clearing fields), soft-deletes, restores and lists topics with revisions; refuses invalid content with diagnostics (24 §1, 10 §3, D58)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '主題' }, pm)
		const invalid = await refusal(h.topics.create(h.projectId, opened.id, { title: 'a\nb', status: 'paused' }, pm))
		expect(invalid).toBeInstanceOf(TopicError)
		expect(invalid).toMatchObject({ code: 'topic.invalid' })
		expect((invalid as TopicError).diagnostics.map(item => [item.code, item.path])).toEqual([['topic.invalid_value', '/title'], ['topic.invalid_status', '/status']])
		expect(projectErrorReply(invalid)).toMatchObject({ status: 400, body: { code: 'topic.invalid' } })

		const created = await h.topics.create(h.projectId, opened.id, { title: '原本', summary: '想法簡述', userStories: ['草稿'], links: ['https://example.com/research'] }, pm)
		const id = created.topic.id
		// 封存：只改狀態，其他內容沿用；帶 null 拿掉選填的欄位；什麼都沒帶時拒絕；revision 不對時拒絕。
		const archived = await h.topics.update(h.projectId, opened.id, id, { expectedRevision: created.topic.revision, status: 'archived' }, pm)
		expect((await h.topics.get(h.projectId, opened.id, id, pm)).topic).toEqual({ id, title: '原本', summary: '想法簡述', userStories: ['草稿'], links: ['https://example.com/research'], status: 'archived', revision: archived.topic.revision, deleted: false })
		expect(await refusal(h.topics.update(h.projectId, opened.id, id, { expectedRevision: archived.topic.revision }, pm))).toMatchObject({ code: 'topic.invalid_input' })
		const stale = await refusal(h.topics.update(h.projectId, opened.id, id, { expectedRevision: created.topic.revision, title: 'x' }, pm))
		expect(stale).toMatchObject({ code: 'topic.revision_conflict' })
		expect(projectErrorReply(stale)).toMatchObject({ status: 409 })
		const cleared = await h.topics.update(h.projectId, opened.id, id, { expectedRevision: archived.topic.revision, summary: null, userStories: null, links: null, status: 'active' }, pm)
		expect((await h.topics.get(h.projectId, opened.id, id, pm)).topic).toEqual({ id, title: '原本', status: 'active', revision: cleared.topic.revision, deleted: false })
		// 必填的標題不能拿掉。
		expect(await refusal(h.topics.update(h.projectId, opened.id, id, { expectedRevision: cleared.topic.revision, title: null }, pm))).toMatchObject({ code: 'topic.invalid' })

		const other = await h.topics.create(h.projectId, opened.id, { title: '已封存的', status: 'archived' }, pm)
		expect((await h.topics.list(h.projectId, opened.id, pm)).topics.map(item => item.id)).toEqual([id, other.topic.id])
		expect((await h.topics.list(h.projectId, opened.id, pm, { status: 'archived' })).topics.map(item => item.id)).toEqual([other.topic.id])
		const deleted = await h.topics.remove(h.projectId, opened.id, id, { expectedRevision: cleared.topic.revision }, pm)
		expect(deleted.topic).toMatchObject({ id, deleted: true })
		expect((await h.topics.list(h.projectId, opened.id, pm)).topics.map(item => item.id)).toEqual([other.topic.id])
		expect((await h.topics.list(h.projectId, opened.id, pm, { includeDeleted: true })).topics.map(item => item.id)).toEqual([id, other.topic.id])
		expect(await refusal(h.topics.update(h.projectId, opened.id, id, { expectedRevision: deleted.topic.revision, title: 'x' }, pm))).toMatchObject({ code: 'topic.deleted' })
		const restored = await h.topics.restore(h.projectId, opened.id, id, { expectedRevision: deleted.topic.revision }, pm)
		expect(restored.topic).toMatchObject({ id, deleted: false, title: '原本' })
		expect(await refusal(h.topics.restore(h.projectId, opened.id, id, { expectedRevision: restored.topic.revision }, pm))).toMatchObject({ code: 'topic.not_deleted' })
		expect(await refusal(h.topics.get(h.projectId, opened.id, generateUuidV7(), pm))).toMatchObject({ code: 'topic.not_found' })
		// 所有成員都能讀（D122），不是成員的人看不到專案。
		const qa = await h.member('qa')
		expect((await h.topics.list(h.projectId, opened.id, qa)).topics).toHaveLength(2)
		expect(await refusal(h.topics.list(h.projectId, opened.id, await account()))).toMatchObject({ code: 'project.not_found' })
	})

	it('counts the Assets a topic refers to as referenced in the unreferenced listing, but not those of a deleted topic (20 §8, D115)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '參考資料' }, pm)
		const sketch = (await h.assets.upload(h.projectId, opened.id, { name: 'sketch.png', mediaType: 'image/png', contentBase64: PNG.toString('base64') }, pm)).asset
		const loose = (await h.assets.upload(h.projectId, opened.id, { name: 'loose.png', mediaType: 'image/png', contentBase64: Buffer.concat([PNG, Buffer.from([9])]).toString('base64') }, pm)).asset
		const unreferenced = async () => (await h.assets.list(h.projectId, opened.id, pm, { unreferenced: true })).map(item => item.id).sort()
		expect(await unreferenced()).toEqual([sketch.id, loose.id].sort())
		const topic = await h.topics.create(h.projectId, opened.id, { title: '想法', references: [sketch.id] }, pm)
		expect(await unreferenced()).toEqual([loose.id])
		expect((await h.topics.get(h.projectId, opened.id, topic.topic.id, pm)).topic.references).toEqual([sketch.id])
		await h.topics.remove(h.projectId, opened.id, topic.topic.id, { expectedRevision: topic.topic.revision }, pm)
		expect(await unreferenced()).toEqual([sketch.id, loose.id].sort())
		// 引用不存在的 Asset：寫入成功，validate 擋 merge（D110）。
		await h.topics.create(h.projectId, opened.id, { title: '另一個', references: [generateUuidV7()] }, pm)
		const report = await h.semantic.validate(h.projectId, opened.id, pm)
		expect(report.diagnostics.map(item => [item.level, item.code, item.path])).toEqual([['error', 'validation.target_missing', '/references/0']])
		expect(report.mergeBlocked).toBe(true)
	})

	it('keeps the Asset listing and topic reads working, with a diagnostic naming the right folder, when a folder was turned into a symbolic link outside specdesk (21 §4)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '資料夾被改過' }, pm)
		const asset = (await h.assets.upload(h.projectId, opened.id, { name: 'sketch.png', mediaType: 'image/png', contentBase64: PNG.toString('base64') }, pm)).asset
		const topic = await h.topics.create(h.projectId, opened.id, { title: '想法', references: [asset.id] }, pm)
		const workspace = join(projectDataLayout(h.home, h.projectId).worktrees, opened.id, '.specdesk')
		const elsewhere = join(h.home, 'elsewhere')
		await mkdir(elsewhere, { recursive: true })

		// 語意資料夾讀不到：get_topic 照樣回應，診斷指名那個資料夾，不怪到 topics/。
		await mkdir(join(workspace, 'semantic'), { recursive: true })
		await rm(join(workspace, 'semantic', 'features'), { recursive: true, force: true })
		await symlink(elsewhere, join(workspace, 'semantic', 'features'))
		const read = await h.topics.get(h.projectId, opened.id, topic.topic.id, pm)
		expect(read.derivedBy).toEqual([])
		expect(read.diagnostics).toEqual([expect.objectContaining({ code: 'topic.unreadable_folder', path: 'semantic/features' })])
		await rm(join(workspace, 'semantic', 'features'))

		// topics/ 讀不到：Asset 清單照樣列出（主題的引用無從得知），列主題回診斷，讀一個主題回指名 topics/ 的錯誤。
		await rm(join(workspace, 'topics'), { recursive: true, force: true })
		await symlink(elsewhere, join(workspace, 'topics'))
		expect((await h.assets.list(h.projectId, opened.id, pm, { unreferenced: true })).map(item => item.id)).toEqual([asset.id])
		expect(await h.topics.list(h.projectId, opened.id, pm)).toEqual({ topics: [], diagnostics: [expect.objectContaining({ code: 'topic.unreadable_folder', path: 'topics', message: expect.stringContaining('topics/') })] })
		const refused = await refusal(h.topics.get(h.projectId, opened.id, topic.topic.id, pm))
		expect(refused).toMatchObject({ code: 'topic.unreadable', message: expect.stringContaining('topics/') })
	})

	// D230（23 §4 第 1 點）：衝突中的主題要帶目標分支版本的 revision。
	it('refuses a write to a conflicted topic without the target version\'s revision or with the change set\'s old one; the target revision resolves it (D230)', async () => {
		const h = await harness({ prepare: workspace => seed(workspace, '原本') })
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '衝突' }, pm)
		const baseRead = await h.topics.get(h.projectId, opened.id, SEEDED, pm)
		const ours = await h.topics.update(h.projectId, opened.id, SEEDED, { expectedRevision: baseRead.topic.revision, status: 'archived' }, pm)
		await pushToRemote(h.remote, workspace => seed(workspace, '目標分支改了標題'))
		const synced = await h.service.sync(h.projectId, opened.id, pm)
		expect(synced.conflicts).toEqual([{ path: `topics/${SEEDED}.json`, kind: 'topic', key: SEEDED }])
		const stale = await refusal(h.topics.update(h.projectId, opened.id, SEEDED, { expectedRevision: ours.topic.revision, title: 'x' }, pm))
		expect(stale).toMatchObject({ code: 'topic.revision_conflict', message: expect.stringContaining('D230') })
		expect(await refusal(h.topics.remove(h.projectId, opened.id, SEEDED, {}, pm))).toMatchObject({ code: 'topic.revision_conflict', message: expect.stringContaining('D230') })
		const targetRead = await h.topics.get(h.projectId, opened.id, SEEDED, pm)
		expect(targetRead.topic).toMatchObject({ title: '目標分支改了標題', status: 'active' })
		const resolved = await h.topics.update(h.projectId, opened.id, SEEDED, { expectedRevision: targetRead.topic.revision, status: 'archived' }, pm)
		expect(resolved).toMatchObject({ written: true, changeSet: { conflicts: [] }, topic: { title: '目標分支改了標題', status: 'archived' } })
	})
})
