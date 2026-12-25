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
import { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { projectErrorReply } from '../src/server/project-error-body'
import { createApprovalService } from '../src/server/projects/approvals'
import { createChangeSetService } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createFixtureService, FixtureError } from '../src/server/projects/fixtures'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { projectDataLayout } from '../src/server/projects/layout'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createSemanticService } from '../src/server/projects/semantic'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, createG0Project, type BareRepository } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { noOtherRestrictions } from './support/merge-checks'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P1-08，docs/plan/phase-1.md）：「Scenario 引用已軟刪除的範例資料時出現警告；範例資料不屬於任何 Partition」。照 RFC：
// - 22 §1.1、§2.1（D130、D178）：範例資料的分類是 `fixture`，寫入要 `fixture.write`，作者和核准都照 `fixture` 分類。
// - 24 §1：範例資料有自己的寫入工具（建立、修改、軟刪除）；D58：軟刪除可以復原，已刪除的預設不列出。
// - 21 §4（D110）：Scenario 引用已軟刪除的範例資料只警告、不擋 merge；寫入回應附上寫到的資源的診斷（24 §1）。
// - D142：範例資料顯示 JSON 和被誰引用。D230：衝突中的資源要帶目標版本的 revision（服務照 Asset 的做法）。
// SQLite 和 PostgreSQL 跑同一份。

const CLI: ProjectActor = { kind: 'cli', label: 'test' }

/** 遠端一開始就有的一份範例資料（D230 的衝突測試用）。 */
const SEEDED = '01936b3e-7d2a-7c4e-8f00-0000000000f1'

async function seed(workspace: string, name: string): Promise<void> {
	await mkdir(join(workspace, 'fixtures'), { recursive: true })
	await writeFile(join(workspace, 'fixtures', `${SEEDED}.json`), resourceJsonBytes({ id: SEEDED, name, value: 1 }))
}
type Account = Extract<ProjectActor, { kind: 'account' }>

describe.each(TEST_DATABASE_KINDS)('example data in change sets on %s', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
	let approvalStore: ApprovalStore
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
		base = await makeDirectoryOutsideGit('specdesk-fixtures-')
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

	/** 走完 G0 的專案，加上和伺服器 runtime 一樣接起來的變更集、核准、語意節點和範例資料的服務。 */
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
		const holder: { service?: ReturnType<typeof createChangeSetService> } = {}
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
			onFetched: async (id) => { await holder.service!.afterFetch(id) },
			onRecloned: async (id) => {
				await registry.unload(id)
				await holder.service!.afterReclone(id)
			},
		})
		const service = createChangeSetService({
			projects: async () => projects,
			repositories: async () => repositories,
			changeSets: async () => store,
			registry: () => registry,
			dataDirectory: home,
			writeGate,
			gitLock,
			allowLocalRemotes: true,
			backupDelayMs: 20,
			backupRetryMs: 50,
			backupSigner: () => keyring.changeSetBackups,
			fetchNow: id => fetcher.fetchNow(id),
		})
		holder.service = service
		const approvals = createApprovalService({
			projects: async () => projects,
			changeSets: async () => store,
			approvals: async () => approvalStore,
			changeSetService: () => service,
			writeGate,
			rules: async () => undefined,
		})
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
		return { ...g0, remote, home, admin, service, approvals, roleId, member, fixtures: createFixtureService({ changeSets: () => service }), semantic: createSemanticService({ changeSets: () => service, merges: noOtherRestrictions(store) }) }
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

	it('writes example data as the fixture category for permission, authors and approvals (22 §1.1, §2.1, D130, D178)', async () => {
		const h = await harness()
		const qa = await h.member('qa')
		const opened = await h.service.open(h.projectId, { title: '範例資料' }, qa)
		const created = await h.fixtures.create(h.projectId, opened.id, { name: '三個專案', value: [{ slug: 'a' }, { slug: 'b' }] }, qa)
		expect(created).toMatchObject({ written: true, changeSet: { writeSequence: 1 }, fixture: { name: '三個專案', deleted: false } })
		const detail = await h.service.get(h.projectId, opened.id, qa)
		expect(detail.changedPaths).toEqual([`fixtures/${created.fixture.id}.json`])
		expect(detail.authors).toEqual([expect.objectContaining({ accountId: qa.accountId, categories: ['fixture'] })])
		await h.service.markReady(h.projectId, opened.id, qa)
		const status = await h.approvals.status(h.projectId, opened.id, qa)
		expect(status).toMatchObject({ changedCategories: ['fixture'], satisfied: false })
		// `fixture.approve`（後端範本）滿足；只有語意規格核准權限的 PM 滿足不了。
		const pm = await h.member('pm')
		await refusal(h.approvals.approve(h.projectId, opened.id, { writeSequence: 1, targetGeneration: 0, roleIds: [await h.roleId('pm')] }, pm))
		const backend = await h.member('backend')
		const approved = await h.approvals.approve(h.projectId, opened.id, { writeSequence: 1, targetGeneration: 0, roleIds: [await h.roleId('backend')] }, backend)
		expect(approved.evaluation).toMatchObject({ satisfied: true, changedCategories: ['fixture'] })
	})

	it('refuses example data from someone without fixture.write and keeps nothing (22 §1.1)', async () => {
		const h = await harness()
		// PM 有 `semantic.write`，沒有 `fixture.write`。
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '不能寫範例資料' }, pm)
		expect(await refusal(h.fixtures.create(h.projectId, opened.id, { name: 'x', value: 1 }, pm))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['fixture.write'] })
		expect(await h.service.get(h.projectId, opened.id, pm)).toMatchObject({ writeSequence: 0, changedPaths: [], authors: [] })
		expect(git(join(projectDataLayout(h.home, h.projectId).worktrees, opened.id), 'status', '--porcelain')).toBe('')
	})

	it('creates, updates, soft-deletes, restores and lists example data with revisions; refuses invalid content with diagnostics (24 §1, D58)', async () => {
		const h = await harness()
		const qa = await h.member('qa')
		const opened = await h.service.open(h.projectId, { title: '範例資料' }, qa)
		// 內容不合法時整次寫入不算，回每一項的診斷。
		const missing = await refusal(h.fixtures.create(h.projectId, opened.id, { name: 'a\nb' }, qa))
		expect(missing).toBeInstanceOf(FixtureError)
		expect(missing).toMatchObject({ code: 'fixture.invalid', diagnostics: [expect.objectContaining({ code: 'fixture.invalid_name', path: '/name' }), expect.objectContaining({ code: 'fixture.required', path: '/value' })] })
		expect(projectErrorReply(missing)).toMatchObject({ status: 400, body: { code: 'fixture.invalid' } })

		const created = await h.fixtures.create(h.projectId, opened.id, { name: '原本', value: { count: 1 } }, qa)
		const id = created.fixture.id
		// 只改名稱時 value 沿用；什麼都沒帶時拒絕；revision 不對時拒絕。
		const renamed = await h.fixtures.update(h.projectId, opened.id, id, { expectedRevision: created.fixture.revision, name: '改名' }, qa)
		expect((await h.fixtures.get(h.projectId, opened.id, id, qa)).fixture).toEqual({ id, name: '改名', value: { count: 1 }, revision: renamed.fixture.revision, deleted: false })
		expect(await refusal(h.fixtures.update(h.projectId, opened.id, id, { expectedRevision: renamed.fixture.revision }, qa))).toMatchObject({ code: 'fixture.invalid_input' })
		const stale = await refusal(h.fixtures.update(h.projectId, opened.id, id, { expectedRevision: created.fixture.revision, value: 2 }, qa))
		expect(stale).toMatchObject({ code: 'fixture.revision_conflict' })
		expect(projectErrorReply(stale)).toMatchObject({ status: 409 })
		const changed = await h.fixtures.update(h.projectId, opened.id, id, { expectedRevision: renamed.fixture.revision, value: [1, 2] }, qa)

		const deleted = await h.fixtures.remove(h.projectId, opened.id, id, { expectedRevision: changed.fixture.revision }, qa)
		expect(deleted.fixture).toMatchObject({ id, deleted: true })
		expect((await h.fixtures.list(h.projectId, opened.id, qa)).fixtures).toEqual([])
		expect((await h.fixtures.list(h.projectId, opened.id, qa, { includeDeleted: true })).fixtures).toEqual([deleted.fixture])
		expect(await refusal(h.fixtures.update(h.projectId, opened.id, id, { expectedRevision: deleted.fixture.revision, name: 'x' }, qa))).toMatchObject({ code: 'fixture.deleted' })
		expect(await refusal(h.fixtures.remove(h.projectId, opened.id, id, { expectedRevision: deleted.fixture.revision }, qa))).toMatchObject({ code: 'fixture.deleted' })
		const restored = await h.fixtures.restore(h.projectId, opened.id, id, { expectedRevision: deleted.fixture.revision }, qa)
		expect((await h.fixtures.get(h.projectId, opened.id, id, qa)).fixture).toEqual({ id, name: '改名', value: [1, 2], revision: restored.fixture.revision, deleted: false })
		expect(await refusal(h.fixtures.restore(h.projectId, opened.id, id, { expectedRevision: restored.fixture.revision }, qa))).toMatchObject({ code: 'fixture.not_deleted' })
		expect(await refusal(h.fixtures.get(h.projectId, opened.id, generateUuidV7(), qa))).toMatchObject({ code: 'fixture.not_found' })
		// 所有成員都能讀（D122），不是成員的人看不到專案。
		const pm = await h.member('pm')
		expect((await h.fixtures.list(h.projectId, opened.id, pm)).fixtures.map(item => item.id)).toEqual([id])
		expect(await refusal(h.fixtures.list(h.projectId, opened.id, await account()))).toMatchObject({ code: 'project.not_found' })
	})

	it('warns, without blocking the merge, when a Scenario refers to deleted example data, and shows which Scenarios refer to a dataset (acceptance; D58, D110, D142)', async () => {
		const h = await harness()
		const qa = await h.member('qa')
		const opened = await h.service.open(h.projectId, { title: 'Scenario 引用範例資料' }, qa)
		const fixture = await h.fixtures.create(h.projectId, opened.id, { name: '三個專案', value: [1, 2, 3] }, qa)
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '專案列表', summary: '列出專案' } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '列出專案', given: [{ text: [{ text: '有三個專案' }] }], when: [{ text: [{ text: '打開列表' }] }], then: [{ text: [{ text: '看到三個' }] }], demonstrates: ['tmp:f'], fixtures: [fixture.fixture.id] } },
		] }, qa)
		const scenarioId = written.aliases['tmp:s']!
		expect(written.validation).toEqual([])
		expect((await h.fixtures.get(h.projectId, opened.id, fixture.fixture.id, qa)).referencedBy).toEqual([{ kind: 'scenario', id: scenarioId, file: `semantic/scenarios/${scenarioId}.json`, path: '/fixtures/0' }])

		await h.fixtures.remove(h.projectId, opened.id, fixture.fixture.id, { expectedRevision: fixture.fixture.revision }, qa)
		const report = await h.semantic.validate(h.projectId, opened.id, qa)
		expect(report.diagnostics.map(item => [item.level, item.code, item.file, item.path])).toEqual([['warning', 'validation.target_deleted', `semantic/scenarios/${scenarioId}.json`, '/fixtures/0']])
		expect(report).toMatchObject({ mergeBlocked: false, summary: { errors: 0, warnings: 1 } })
		// 寫入回應附上這一批寫到的資源的診斷（24 §1）：改寫 Scenario 時看得到已刪除的範例資料。
		const node = await h.semantic.node(h.projectId, opened.id, scenarioId, qa)
		const rewritten = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: scenarioId, data: { ...node.node.data, title: '列出所有專案' } }], expectedRevisions: { [scenarioId]: node.resource.revision } }, qa)
		expect(rewritten.validation.map(item => [item.level, item.code, item.path])).toEqual([['warning', 'validation.target_deleted', '/fixtures/0']])
		// 引用不存在的範例資料：寫入成功，merge 被擋（D110）。
		const missing = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'create', kind: 'scenario', data: { title: '另一個', when: [{ text: [{ text: 'a' }] }], then: [{ text: [{ text: 'b' }] }], demonstrates: [written.aliases['tmp:f']!], fixtures: [generateUuidV7()] } }] }, qa)
		expect(missing.validation.map(item => [item.level, item.code])).toEqual([['error', 'validation.target_missing']])
		expect((await h.semantic.validate(h.projectId, opened.id, qa)).mergeBlocked).toBe(true)
	})

	it('types example data by a noun written by key, checks the value in validate, and lists names and evaluates formulas through the service (W-03d acceptance 8, 9; 19 §4, D328, D333)', async () => {
		const h = await harness()
		const qa = await h.member('qa')
		const opened = await h.service.open(h.projectId, { title: '名詞的型別' }, qa)
		await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'noun', data: { key: 'lineItems', title: '明細', definition: '明細。', type: { type: 'list', fields: [{ key: 'price', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } }, { key: 'qty', type: { type: 'integer', min: '1' } }] } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '訂單', summary: '訂單' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '小計', expression: { formulas: { total: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'sum', list: 'LineItems', of: { op: 'mul', args: [{ field: 'price' }, { field: 'qty' }] } } } } } } },
		] }, qa)
		// noun 寫名稱（不分大小寫），存 ID；讀取帶 id 和 key。
		const good = await h.fixtures.create(h.projectId, opened.id, { name: '兩筆明細', noun: 'lineitems', value: [{ price: '100', qty: '2' }, { price: '5', qty: '1' }] }, qa)
		const read = await h.fixtures.get(h.projectId, opened.id, good.fixture.id, qa)
		expect(read.fixture.noun).toMatchObject({ key: 'lineItems' })
		await expect(h.fixtures.create(h.projectId, opened.id, { name: 'x', noun: 'total', value: 1 }, qa)).rejects.toMatchObject({ code: 'fixture.invalid_input' })
		await expect(h.fixtures.create(h.projectId, opened.id, { name: 'x', noun: 'missing', value: 1 }, qa)).rejects.toMatchObject({ code: 'fixture.invalid_input' })
		// 值不符合名詞：寫入成功（不在寫入時檢查，D333），validate 報 error、擋 merge；拿掉 noun 之後就不檢查。
		const bad = await h.fixtures.create(h.projectId, opened.id, { name: '錯的明細', noun: 'lineItems', value: [{ price: '1.5', qty: '1' }] }, qa)
		const report = await h.semantic.validate(h.projectId, opened.id, qa)
		expect(report.diagnostics.map(item => [item.level, item.code, item.file, item.path])).toEqual([['error', 'fixture.value_mismatch', `fixtures/${bad.fixture.id}.json`, '/value/0/price']])
		expect(report.mergeBlocked).toBe(true)
		await h.fixtures.update(h.projectId, opened.id, bad.fixture.id, { expectedRevision: bad.fixture.revision, noun: null }, qa)
		expect((await h.semantic.validate(h.projectId, opened.id, qa)).mergeBlocked).toBe(false)
		// 查名稱和試算（不寫入）。
		const names = await h.semantic.names(h.projectId, opened.id, qa, { prefix: 'LINE' })
		expect(names.names.map(item => [item.name, item.kind, item.referencedBy])).toEqual([['lineItems', 'noun', 2]])
		const evaluated = await h.semantic.evaluate(h.projectId, opened.id, qa, { definitions: ['total'], inputs: { lineItems: [{ price: '100', qty: '2' }] } })
		expect(evaluated.results).toEqual([expect.objectContaining({ name: 'total', status: 'value', value: '200', currency: 'TWD' })])
	})

	// D230（23 §4 第 1 點）：衝突中的範例資料要帶目標分支版本的 revision；接受目標版本也要 `fixture.write`。
	it('refuses a write to a conflicted dataset without the target version\'s revision or with the change set\'s old one; the target revision resolves it (D230)', async () => {
		const h = await harness({ prepare: workspace => seed(workspace, '原本') })
		const qa = await h.member('qa')
		const opened = await h.service.open(h.projectId, { title: '衝突' }, qa)
		const base = await h.fixtures.get(h.projectId, opened.id, SEEDED, qa)
		const ours = await h.fixtures.update(h.projectId, opened.id, SEEDED, { expectedRevision: base.fixture.revision, value: 2 }, qa)
		await pushToRemote(h.remote, workspace => seed(workspace, '目標分支改了名稱'))
		const synced = await h.service.sync(h.projectId, opened.id, qa)
		expect(synced.conflicts).toEqual([{ path: `fixtures/${SEEDED}.json`, kind: 'fixture', key: SEEDED }])
		const stale = await refusal(h.fixtures.update(h.projectId, opened.id, SEEDED, { expectedRevision: ours.fixture.revision, value: 3 }, qa))
		expect(stale).toMatchObject({ code: 'fixture.revision_conflict', message: expect.stringContaining('D230') })
		const omitted = await refusal(h.fixtures.remove(h.projectId, opened.id, SEEDED, {}, qa))
		expect(omitted).toMatchObject({ code: 'fixture.revision_conflict', message: expect.stringContaining('D230') })
		expect(await h.service.get(h.projectId, opened.id, qa)).toMatchObject({ writeSequence: synced.writeSequence, conflicts: [{ key: SEEDED }] })
		const target = await h.fixtures.get(h.projectId, opened.id, SEEDED, qa)
		expect(target.fixture).toMatchObject({ name: '目標分支改了名稱', value: 1 })
		const resolved = await h.fixtures.update(h.projectId, opened.id, SEEDED, { expectedRevision: target.fixture.revision, value: 4 }, qa)
		expect(resolved).toMatchObject({ written: true, changeSet: { conflicts: [] }, fixture: { name: '目標分支改了名稱' } })
	})

	it('lets only someone with fixture.write take the target version of a conflicted dataset (D230, 22 §1.1)', async () => {
		const h = await harness({ prepare: workspace => seed(workspace, '原本') })
		const qa = await h.member('qa')
		const opened = await h.service.open(h.projectId, { title: '接受目標版本' }, qa)
		const base = await h.fixtures.get(h.projectId, opened.id, SEEDED, qa)
		await h.fixtures.update(h.projectId, opened.id, SEEDED, { expectedRevision: base.fixture.revision, value: 2 }, qa)
		await pushToRemote(h.remote, workspace => seed(workspace, '目標分支'))
		await h.service.sync(h.projectId, opened.id, qa)
		const pm = await h.member('pm')
		expect(await refusal(h.service.acceptTarget(h.projectId, opened.id, { path: `fixtures/${SEEDED}.json` }, pm))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['fixture.write'] })
		const accepted = await h.service.acceptTarget(h.projectId, opened.id, { path: `fixtures/${SEEDED}.json` }, qa)
		expect(accepted.conflicts).toEqual([])
	})

	it('refuses with a clear error when the fixtures folder was turned into a symbolic link outside specdesk, and names the alias of a wrong-kind reference in the write response', async () => {
		const h = await harness()
		const qa = await h.member('qa')
		const opened = await h.service.open(h.projectId, { title: '資料夾被改過' }, qa)
		// Scenario 的 fixtures 寫了這一批的 Feature 的代號：寫入成功，回應的診斷說出呼叫端寫的代號和 21 §2。
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'scenario', data: { title: 'S', when: [{ text: [{ text: 'a' }] }], then: [{ text: [{ text: 'b' }] }], demonstrates: ['tmp:f'], fixtures: ['tmp:f'] } },
		] }, qa)
		expect(written.validation).toEqual([expect.objectContaining({ level: 'error', code: 'validation.target_kind', path: '/fixtures/0', message: expect.stringMatching(/21 §2.*is tmp:f of this batch\.$/u) })])

		const worktree = join(projectDataLayout(h.home, h.projectId).worktrees, opened.id)
		await mkdir(join(h.home, 'elsewhere'), { recursive: true })
		await symlink(join(h.home, 'elsewhere'), join(worktree, '.specdesk', 'fixtures'))
		const refused = await refusal(h.fixtures.create(h.projectId, opened.id, { name: 'x', value: 1 }, qa))
		expect(refused).toBeInstanceOf(FixtureError)
		expect(refused).toMatchObject({ code: 'fixture.unreadable', message: expect.stringContaining('fixtures/') })
		expect(projectErrorReply(refused)).toMatchObject({ status: 422 })
		// 失敗的寫入把 worktree 還原（拿掉沒有追蹤的符號連結），所以再放一次，讀取和驗證也看得到。
		await rm(join(worktree, '.specdesk', 'fixtures'), { recursive: true, force: true })
		await symlink(join(h.home, 'elsewhere'), join(worktree, '.specdesk', 'fixtures'))
		expect(await refusal(h.fixtures.list(h.projectId, opened.id, qa))).toMatchObject({ code: 'fixture.unreadable' })
		expect((await h.semantic.validate(h.projectId, opened.id, qa)).diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'validation.off_layout_file', file: 'fixtures' })]))
		// 變成一般檔案時也一樣。
		await rm(join(worktree, '.specdesk', 'fixtures'), { recursive: true, force: true })
		await writeFile(join(worktree, '.specdesk', 'fixtures'), 'x')
		expect(await refusal(h.fixtures.create(h.projectId, opened.id, { name: 'x', value: 1 }, qa))).toMatchObject({ code: 'fixture.unreadable' })
	})
})
