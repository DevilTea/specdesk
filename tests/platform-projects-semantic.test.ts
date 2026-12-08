import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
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
import { ProjectError, ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { createSemanticNode } from '../src/platform/semantic/nodes'
import { rankBetween } from '../src/platform/semantic/rule-rank'
import { SemanticBatchError } from '../src/platform/semantic/batch'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { createApprovalService } from '../src/server/projects/approvals'
import { createChangeSetService } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { projectDataLayout } from '../src/server/projects/layout'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createSemanticService } from '../src/server/projects/semantic'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, createG0Project, type BareRepository } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { LIFECYCLE_CHECK_CODES, withoutLifecycleChecks } from './support/lifecycle-checks'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P1-01，docs/plan/phase-1.md）：「寫到語意節點的變更集算 `semantic` 分類」；P1-03：批次寫入整批落在變更集的一次
// 寫入裡、失敗時整批不留，衝突中的資源要帶目標版本的 `expectedRevision`（D230）。照 22 §1.1、§2.1（D130、D178、D124）：
// 寫入的權限照實際寫到的資源判斷（`semantic.write`），作者記成 `semantic`，核准規則要 `semantic` 分類的核准。內容檢查不通過的
// 寫入整個不算（11 §2、D250）。產品的儲存引擎不登記任何測試用的集合，用的是伺服器 runtime 真正登記的語意集合。
// F-01（D321、D176）：每條 Rule 一個檔案，同步和衝突以 Rule 的檔案為單位；同一個位置的並行插入兩邊順序相同（11 §2〔推得：D321〕）。
// SQLite 和 PostgreSQL 跑同一份。

const CLI: ProjectActor = { kind: 'cli', label: 'test' }
type Account = Extract<ProjectActor, { kind: 'account' }>

// 每個測試都走完 G0、開變更集、在 worktree 寫入和 commit（和 workspace-config 測試一樣重），完整的 `pnpm test` 下會超過 5 秒。
describe.each(TEST_DATABASE_KINDS)('semantic nodes in change sets on %s', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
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
		base = await makeDirectoryOutsideGit('specdesk-semantic-')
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

	/** 走完 G0 的專案（遠端已經有 Workspace），加上和伺服器 runtime 一樣接起來的變更集和核准服務（核准規則用預設）。 */
	async function harness(options: Readonly<{ prepare?: (workTree: string) => Promise<void>; backupMessageMaxBytes?: number }> = {}) {
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const admin = await account()
		const remote = await createBareRepository({ prepare: async (workTree) => {
			await writeCurrentWorkspace(join(workTree, '.specdesk'))
			await options.prepare?.(workTree)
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
			...(options.backupMessageMaxBytes !== undefined ? { backupMessageMaxBytes: options.backupMessageMaxBytes } : {}),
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
		return { ...g0, home, admin, remote, fetcher, service, semantic: createSemanticService({ changeSets: () => service }), approvals, roleId, member }
	}

	/** 有人直接在遠端的分支上改了 Workspace（繞過服務）。 */
	async function pushToRemote(remote: BareRepository, mutate: (workTree: string) => Promise<void>): Promise<void> {
		git(remote.workTree, 'checkout', '-q', 'main')
		git(remote.workTree, 'fetch', '-q', 'origin')
		git(remote.workTree, 'reset', '-q', '--hard', 'origin/main')
		await mutate(remote.workTree)
		git(remote.workTree, 'add', '-A')
		git(remote.workTree, 'commit', '-q', '-m', 'outside change')
		git(remote.workTree, 'push', '-q', 'origin', 'main')
	}

	/** 在 worktree 寫一個 Feature 的檔案（Feature 只有自己的欄位，D321）。 */
	async function writeFeatureFile(workTree: string, id: string, title = '變更集'): Promise<void> {
		await mkdir(join(workTree, '.specdesk', 'semantic', 'features'), { recursive: true })
		await writeFile(join(workTree, '.specdesk', 'semantic', 'features', `${id}.json`), resourceJsonBytes({ id, title, summary: 'S' }))
	}

	/** 在 worktree 寫一條 Rule 的檔案（`semantic/rules/<id>.json`，D321）。 */
	async function writeRuleFile(workTree: string, rule: Readonly<{ id: string; parent: string; rank: string; statement: unknown } & Record<string, unknown>>): Promise<void> {
		await mkdir(join(workTree, '.specdesk', 'semantic', 'rules'), { recursive: true })
		await writeFile(join(workTree, '.specdesk', 'semantic', 'rules', `${rule.id}.json`), resourceJsonBytes(rule))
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

	it('counts a change set that writes semantic nodes as the semantic category for authors and approvals (acceptance; 22 §1.1, §2.1, D130, D178)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '語意規格' }, pm)
		const written = await h.service.write(h.projectId, opened.id, pm, {
			categories: ['semantic'],
			run: async (engine) => {
				const feature = await createSemanticNode(engine, 'feature', { title: '變更集', summary: '開、寫、merge' })
				const rule = await createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: '標題必填' }] })
				await createSemanticNode(engine, 'story', { title: '撰寫規格', actor: 'PM', goal: '寫下需求', value: '共同的依據', motivates: [feature.id] })
				await createSemanticNode(engine, 'scenario', { title: '開變更集', steps: [{ keyword: 'when', text: '開一個變更集' }, { keyword: 'then', text: '看到它' }], demonstrates: [rule.id] })
				return feature.id
			},
		})
		expect(written.written).toBe(true)
		const detail = await h.service.get(h.projectId, opened.id, pm)
		expect(detail.changedPaths.map(path => path.replace(/[0-9a-f-]{36}\.json$/u, '<id>.json')).sort()).toEqual(['semantic/features/<id>.json', 'semantic/rules/<id>.json', 'semantic/scenarios/<id>.json', 'semantic/stories/<id>.json'])
		expect(detail.changedPaths).toContain(`semantic/features/${written.result}.json`)
		expect(detail.authors).toEqual([expect.objectContaining({ accountId: pm.accountId, categories: ['semantic'] })])
		await h.service.markReady(h.projectId, opened.id, pm)
		const status = await h.approvals.status(h.projectId, opened.id, pm)
		expect(status).toMatchObject({ changedCategories: ['semantic'], satisfied: false })
		expect(status.categories.map(category => category.category)).toEqual(['semantic'])
		// 只有 Workspace 配置核准權限的人滿足不了；有 `semantic.approve` 的人（PM 範本）滿足。
		const settingsReviewer = await h.member('project-settings')
		const settings = await h.roleId('project-settings')
		await refusal(h.approvals.approve(h.projectId, opened.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, settingsReviewer))
		expect((await h.approvals.status(h.projectId, opened.id, pm)).satisfied).toBe(false)
		const reviewer = await h.member('pm')
		const approved = await h.approvals.approve(h.projectId, opened.id, { writeSequence: 1, targetGeneration: 0, roleIds: [await h.roleId('pm')] }, reviewer)
		expect(approved.evaluation).toMatchObject({ satisfied: true, changedCategories: ['semantic'] })
	})

	it('refuses a semantic write by someone without semantic.write, whatever categories the write declares, and keeps nothing (22 §1.1)', async () => {
		const h = await harness()
		// 建立者有「專案設定」（`config.*`），沒有 `semantic.write`。
		const opened = await h.service.open(h.projectId, { title: '不能寫語意' }, h.admin)
		const error = await refusal(h.service.write(h.projectId, opened.id, h.admin, {
			categories: ['config'],
			run: engine => createSemanticNode(engine, 'feature', { title: 'F', summary: 'S' }),
		}))
		expect(error).toBeInstanceOf(ProjectError)
		expect(error).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['semantic.write'] })
		const detail = await h.service.get(h.projectId, opened.id, h.admin)
		expect(detail).toMatchObject({ writeSequence: 0, changedPaths: [], authors: [] })
		expect(git(join(projectDataLayout(h.home, h.projectId).worktrees, opened.id), 'status', '--porcelain')).toBe('')
	})

	it('rolls back a change-set write whose semantic content is refused (11 §2, D250)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '步驟順序不對' }, pm)
		const error = await refusal(h.service.write(h.projectId, opened.id, pm, {
			categories: ['semantic'],
			run: async (engine) => {
				await createSemanticNode(engine, 'feature', { title: 'F', summary: 'S' })
				await createSemanticNode(engine, 'scenario', { title: 'S', steps: [{ keyword: 'then', text: 'a' }, { keyword: 'when', text: 'b' }], demonstrates: [generateUuidV7()] })
			},
		}))
		expect(error).toBeInstanceOf(SemanticValidationError)
		expect((error as SemanticValidationError).diagnostics.map(item => item.code)).toContain('semantic.step_order')
		const detail = await h.service.get(h.projectId, opened.id, pm)
		expect(detail).toMatchObject({ writeSequence: 0, changedPaths: [], authors: [] })
	})

	it('writes a batch as one change set write with semantic authorship, keeps nothing of a refused batch, and reads it back (P1-03; 24 §1, D67)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '批次寫入' }, pm)
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '變更集', summary: '開、寫、merge' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '標題必填' } },
			{ op: 'create', kind: 'story', data: { title: '撰寫規格', actor: 'PM', goal: '寫下需求', value: '共同的依據', motivates: ['tmp:f'] } },
			{ op: 'create', kind: 'scenario', data: { title: '開變更集', steps: [{ keyword: 'when', text: '開一個變更集' }, { keyword: 'then', text: '看到它' }], demonstrates: ['tmp:r'] } },
		] }, pm)
		expect(written).toMatchObject({ written: true, changeSet: { writeSequence: 1 }, overlaps: [], aliases: { 'tmp:f': expect.any(String), 'tmp:r': expect.any(String) } })
		expect(written.resources).toHaveLength(4)
		const detail = await h.service.get(h.projectId, opened.id, pm)
		expect(detail.changedPaths).toHaveLength(4)
		expect(detail.authors).toEqual([expect.objectContaining({ accountId: pm.accountId, categories: ['semantic'] })])

		// 任一個操作失敗時整批不留：寫入序號不變、worktree 乾淨。
		const featureId = written.aliases['tmp:f']!
		const ruleId = written.aliases['tmp:r']!
		const node = await h.semantic.node(h.projectId, opened.id, ruleId, pm)
		expect(node).toMatchObject({ node: { kind: 'rule', data: { parent: featureId, statement: [{ text: '標題必填' }] } }, resource: { kind: 'rule', id: ruleId } })
		const feature = await h.semantic.node(h.projectId, opened.id, featureId, pm)
		const refused = await refusal(h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'rule', data: { parent: featureId, statement: '標題不超過 200 字' } },
			{ op: 'relate', id: featureId, relation: 'motivates', add: [featureId] },
		] }, pm))
		expect(refused).toBeInstanceOf(SemanticBatchError)
		expect(refused).toMatchObject({ code: 'semantic.invalid_batch', diagnostics: [expect.objectContaining({ code: 'semantic.invalid_relation', path: '/operations/1/relation' })] })
		expect(await h.service.get(h.projectId, opened.id, pm)).toMatchObject({ writeSequence: 1 })
		expect(git(join(projectDataLayout(h.home, h.projectId).worktrees, opened.id), 'status', '--porcelain')).toBe('')

		// 內容和原本相同的一批不產生寫入。
		expect(await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'move', id: ruleId, parent: featureId }] }, pm)).toMatchObject({ written: false, resources: [], changeSet: { writeSequence: 1 } })
		const outline = await h.semantic.outline(h.projectId, opened.id, pm, { kinds: ['feature'] })
		expect(outline.entries).toEqual([expect.objectContaining({ id: featureId, revision: feature.resource.revision, rules: [expect.objectContaining({ id: ruleId, revision: node.resource.revision, statement: '標題必填' })] })])
		expect((await h.semantic.search(h.projectId, opened.id, pm, { query: '標題' })).matches.map(match => match.kind)).toEqual(['rule'])
		// 所有成員都能讀（D122），不是成員的人看不到專案。
		const reader = await h.member('qa')
		expect((await h.semantic.outline(h.projectId, opened.id, reader)).entries).toHaveLength(3)
		const outsider = await account()
		expect(await refusal(h.semantic.outline(h.projectId, opened.id, outsider))).toMatchObject({ code: 'project.not_found' })
		expect(await refusal(h.semantic.node(h.projectId, opened.id, generateUuidV7(), pm))).toMatchObject({ code: 'semantic.node_not_found' })
	})

	it('refuses a batch from someone without semantic.write and keeps nothing (22 §1.1, D122)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '不能寫語意' }, h.admin)
		const error = await refusal(h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'create', kind: 'feature', data: { title: 'F', summary: 'S' } }] }, h.admin))
		expect(error).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['semantic.write'] })
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ writeSequence: 0, changedPaths: [] })
	})

	// D230（23 §4 第 1 點）：衝突中的資源一律要帶目標分支版本的 revision；worktree 裡就是目標分支的版本。
	it('refuses a batch that changes a conflicted resource without the target version\'s revision or with the change set\'s old one; the target revision resolves it (D230)', async () => {
		const featureId = generateUuidV7()
		const ruleId = generateUuidV7()
		const h = await harness({ prepare: async (workTree) => {
			await writeFeatureFile(workTree, featureId)
			await writeRuleFile(workTree, { id: ruleId, parent: featureId, rank: 'a2', statement: [{ text: '原本' }] })
		} })
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '衝突' }, pm)
		const base = await h.semantic.node(h.projectId, opened.id, ruleId, pm)
		const ours = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: ruleId, data: { statement: '我方' } }], expectedRevisions: { [ruleId]: base.resource.revision } }, pm)
		await pushToRemote(h.remote, workTree => writeRuleFile(workTree, { id: ruleId, parent: featureId, rank: 'a2', statement: [{ text: '目標分支改了' }] }))
		await h.fetcher.fetchNow(h.projectId)
		const conflicted = await h.service.get(h.projectId, opened.id, pm)
		expect(conflicted.conflicts).toEqual([{ path: `semantic/rules/${ruleId}.json`, kind: 'rule', key: ruleId }])
		const target = await h.semantic.node(h.projectId, opened.id, ruleId, pm)
		expect(target.node.data).toMatchObject({ statement: [{ text: '目標分支改了' }] })
		const oursRevision = ours.resources[0]!.revision
		for (const expectedRevisions of [{}, { [ruleId]: oursRevision }]) {
			const refused = await refusal(h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: ruleId, data: { statement: '我方' } }], expectedRevisions }, pm))
			expect(refused, JSON.stringify(expectedRevisions)).toMatchObject({ code: 'semantic.revision_conflict', diagnostics: [expect.objectContaining({ message: expect.stringContaining('D230') })] })
		}
		expect(await h.service.get(h.projectId, opened.id, pm)).toMatchObject({ writeSequence: conflicted.writeSequence, conflicts: [{ key: ruleId }] })
		const resolved = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: ruleId, data: { statement: '我方' } }], expectedRevisions: { [ruleId]: target.resource.revision } }, pm)
		expect(resolved).toMatchObject({ written: true, changeSet: { writeSequence: conflicted.writeSequence + 1, conflicts: [] } })
		expect((await h.semantic.node(h.projectId, opened.id, ruleId, pm)).node.data).toMatchObject({ parent: featureId, statement: [{ text: '我方' }] })
	})

	// F-01 驗收 (2)：Rule 各自是一個檔案，兩邊改同一個 Feature 的不同 Rule、或各新增一條，同步不衝突；改同一條才衝突（D176、D321）。
	// 目標分支上的修改模擬另一個已經 merge 的變更集。
	it('syncs without a conflict when the other side changed a different Rule of the same Feature or added one, and conflicts on the same Rule (F-01 acceptance 2; D176, D321)', async () => {
		const featureId = generateUuidV7()
		const [x, y] = [generateUuidV7(), generateUuidV7()].sort()
		const h = await harness({ prepare: async (workTree) => {
			await writeFeatureFile(workTree, featureId)
			await writeRuleFile(workTree, { id: x!, parent: featureId, rank: 'a2', statement: [{ text: 'X' }] })
			await writeRuleFile(workTree, { id: y!, parent: featureId, rank: 'a4', statement: [{ text: 'Y' }] })
		} })
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '改 X、加一條' }, pm)
		const xBase = await h.semantic.node(h.projectId, opened.id, x!, pm)
		const ours = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'update', id: x!, data: { statement: '我方改 X' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:ours', data: { parent: featureId, statement: '我方加的' } },
		], expectedRevisions: { [x!]: xBase.resource.revision } }, pm)
		const oursNew = ours.aliases['tmp:ours']!
		// 另一邊改 Y、在同一個 Feature 加一條、改 Feature 自己的標題：都是別的檔案。
		const theirsNew = generateUuidV7()
		await pushToRemote(h.remote, async (workTree) => {
			await writeRuleFile(workTree, { id: y!, parent: featureId, rank: 'a4', statement: [{ text: '對方改 Y' }] })
			await writeRuleFile(workTree, { id: theirsNew, parent: featureId, rank: 'a8', statement: [{ text: '對方加的' }] })
			await writeFeatureFile(workTree, featureId, '對方改了標題')
		})
		await h.fetcher.fetchNow(h.projectId)
		const synced = await h.service.get(h.projectId, opened.id, pm)
		expect(synced.conflicts).toEqual([])
		const feature = await h.semantic.node(h.projectId, opened.id, featureId, pm)
		expect(feature.node.data).toMatchObject({ title: '對方改了標題' })
		expect(feature.rules!.map(rule => [rule.id, rule.statement])).toEqual(expect.arrayContaining([[x, '我方改 X'], [y, '對方改 Y'], [oursNew, '我方加的'], [theirsNew, '對方加的']]))
		expect(feature.rules).toHaveLength(4)

		// 兩邊改同一條 Rule：只有那個 Rule 的檔案衝突。
		await pushToRemote(h.remote, workTree => writeRuleFile(workTree, { id: x!, parent: featureId, rank: 'a2', statement: [{ text: '對方也改 X' }] }))
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, opened.id, pm)).conflicts).toEqual([{ path: `semantic/rules/${x}.json`, kind: 'rule', key: x }])
	}, 60_000)

	// F-01 驗收 (3)：兩個變更集在同一個位置插入，服務算出相同的 rank；同步之後兩條都在，順序依 rank 再依 ID，兩邊相同（11 §2〔推得：D321〕）。
	it('keeps both Rules inserted at the same place by two change sets, ordered by rank then ID the same way on both sides (F-01 acceptance 3; 11 §2)', async () => {
		const featureId = generateUuidV7()
		const [first, last] = [generateUuidV7(), generateUuidV7()]
		const h = await harness({ prepare: async (workTree) => {
			await writeFeatureFile(workTree, featureId)
			await writeRuleFile(workTree, { id: first, parent: featureId, rank: 'a2', statement: [{ text: '第一條' }] })
			await writeRuleFile(workTree, { id: last, parent: featureId, rank: 'a4', statement: [{ text: '最後一條' }] })
		} })
		const pm = await h.member('pm')
		const a = await h.service.open(h.projectId, { title: 'A' }, pm)
		const b = await h.service.open(h.projectId, { title: 'B' }, pm)
		const insert = async (changeSetId: string, statement: string) => (await h.semantic.write(h.projectId, changeSetId, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:r', place: { after: first }, data: { parent: featureId, statement } }] }, pm)).aliases['tmp:r']!
		const fromA = await insert(a.id, 'A 插入的')
		const fromB = await insert(b.id, 'B 插入的')
		const rankOf = async (changeSetId: string, id: string) => ((await h.semantic.node(h.projectId, changeSetId, id, pm)).node.data as { rank: string }).rank
		const rank = await rankOf(a.id, fromA)
		expect(rank).toBe(rankBetween('a2', 'a4'))
		expect(await rankOf(b.id, fromB)).toBe(rank)
		// 兩個變更集的新檔案先後到目標分支（模擬兩邊依序 merge），兩邊各自同步。
		const ruleBytes = (changeSetId: string, id: string) => readFileSync(join(projectDataLayout(h.home, h.projectId).worktrees, changeSetId, '.specdesk', 'semantic', 'rules', `${id}.json`))
		const [bytesA, bytesB] = [ruleBytes(a.id, fromA), ruleBytes(b.id, fromB)]
		await pushToRemote(h.remote, async (workTree) => {
			await writeFile(join(workTree, '.specdesk', 'semantic', 'rules', `${fromA}.json`), bytesA)
			await writeFile(join(workTree, '.specdesk', 'semantic', 'rules', `${fromB}.json`), bytesB)
		})
		await h.fetcher.fetchNow(h.projectId)
		const expected = [first, ...[fromA, fromB].sort(), last]
		for (const changeSet of [a, b]) {
			expect((await h.service.get(h.projectId, changeSet.id, pm)).conflicts).toEqual([])
			const feature = await h.semantic.node(h.projectId, changeSet.id, featureId, pm)
			expect(feature.rules!.map(rule => rule.id), changeSet.title).toEqual(expected)
			const outline = await h.semantic.outline(h.projectId, changeSet.id, pm, { kinds: ['feature'] })
			expect(outline.entries[0]!.rules!.map(rule => rule.id), changeSet.title).toEqual(expected)
		}
	}, 60_000)

	// F-02 驗收 2、3（D324、D341）：兩個變更集各自新增只差大小寫的名詞，各自寫入都成功（各在自己的變更集裡唯一）；一邊先到目標分支、另一邊
	// 同步之後沒有 Git 衝突（兩個檔案），validate 報 error 擋 merge；名稱的讀取不替呼叫端挑一個；改名之後解除。
	it('lets two change sets each add a noun of the same name ignoring case, then blocks the merge of the second by validate until one is renamed (F-02 acceptance 2, 3; D324, D341)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const a = await h.service.open(h.projectId, { title: 'A' }, pm)
		const b = await h.service.open(h.projectId, { title: 'B' }, pm)
		const add = async (changeSetId: string, key: string) => {
			const written = await h.semantic.write(h.projectId, changeSetId, { operations: [{ op: 'create', kind: 'noun', alias: 'tmp:n', data: { key, title: key, definition: [{ text: `${key} 的定義` }] } }] }, pm)
			expect(written).toMatchObject({ written: true, validation: [] })
			return written.aliases['tmp:n']!
		}
		const fromA = await add(a.id, 'orderId')
		const fromB = await add(b.id, 'orderID')
		expect((await h.semantic.validate(h.projectId, b.id, pm)).mergeBlocked).toBe(false)
		// A 的新檔案到了目標分支（模擬 A 先 merge），B 同步。
		const nounFile = (changeSetId: string, id: string) => join(projectDataLayout(h.home, h.projectId).worktrees, changeSetId, '.specdesk', 'semantic', 'nouns', `${id}.json`)
		const bytesA = readFileSync(nounFile(a.id, fromA))
		await pushToRemote(h.remote, async (workTree) => {
			await mkdir(join(workTree, '.specdesk', 'semantic', 'nouns'), { recursive: true })
			await writeFile(join(workTree, '.specdesk', 'semantic', 'nouns', `${fromA}.json`), bytesA)
		})
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, b.id, pm)).conflicts).toEqual([])
		const report = await h.semantic.validate(h.projectId, b.id, pm)
		expect(report.mergeBlocked).toBe(true)
		expect(report.diagnostics.filter(item => item.code === 'validation.name_duplicate').map(item => [item.level, item.node]).sort()).toEqual([['error', fromA], ['error', fromB]].sort())
		// A 只有自己的名詞，沒有重複。
		expect((await h.semantic.validate(h.projectId, a.id, pm)).mergeBlocked).toBe(false)
		// B 裡用名稱讀：兩個沒刪除的同名名詞，不替呼叫端挑一個。
		expect(await refusal(h.semantic.nodeByKey(h.projectId, b.id, 'orderId', pm))).toMatchObject({ code: 'semantic.name_ambiguous' })
		expect((await h.semantic.nodeByKey(h.projectId, a.id, 'ORDERID', pm)).node).toMatchObject({ kind: 'noun', id: fromA })
		// B 再加一個同名的照樣拒絕；改自己的名詞的標題照常寫入，回應的驗證列出既有的重複。
		expect(await refusal(h.semantic.write(h.projectId, b.id, { operations: [{ op: 'create', kind: 'noun', data: { key: 'orderid', title: 'x', definition: [{ text: 'x' }] } }] }, pm))).toMatchObject({ code: 'semantic.invalid_node', diagnostics: [expect.objectContaining({ code: 'semantic.name_duplicate', path: '/operations/0/data/key' })] })
		const read = await h.semantic.node(h.projectId, b.id, fromB, pm)
		const retitled = await h.semantic.write(h.projectId, b.id, { operations: [{ op: 'update', id: fromB, data: { ...read.node.data, title: '訂單 ID' } }], expectedRevisions: { [fromB]: read.resource.revision } }, pm)
		expect(retitled.validation.map(item => [item.code, item.node])).toEqual([['validation.name_duplicate', fromB]])
		// 改名之後 merge 不再被擋。
		const current = await h.semantic.node(h.projectId, b.id, fromB, pm)
		await h.semantic.write(h.projectId, b.id, { operations: [{ op: 'update', id: fromB, data: { ...current.node.data, key: 'orderNumber' } }], expectedRevisions: { [fromB]: current.resource.revision } }, pm)
		expect((await h.semantic.validate(h.projectId, b.id, pm)).mergeBlocked).toBe(false)
	}, 60_000)

	// PR #123 review 第 1 點（D230、D286）：插在兩條同值的 Rule 中間要重新配發另一條 Rule 的鍵，那條 Rule 衝突中時整批拒絕，帶目標版本的
	// revision 也一樣；修正前帶了 revision 就寫入成功，衝突被當成已解決，我方對它的修改不見。
	it('refuses to reassign the order key of a conflicted Rule, even with the target revision, so the conflict and our edit stay (review 1; D230, D286)', async () => {
		const featureId = generateUuidV7()
		const [a, b] = [generateUuidV7(), generateUuidV7()].sort()
		const h = await harness({ prepare: async (workTree) => {
			await writeFeatureFile(workTree, featureId)
			// A、B 同值（兩個變更集並行插入之後的狀態）。
			await writeRuleFile(workTree, { id: a!, parent: featureId, rank: 'a2', statement: [{ text: 'A' }] })
			await writeRuleFile(workTree, { id: b!, parent: featureId, rank: 'a2', statement: [{ text: 'B 原本' }] })
		} })
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '衝突中的兄弟' }, pm)
		const bBase = await h.semantic.node(h.projectId, opened.id, b!, pm)
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: b!, data: { statement: '我方改 B（重要）' } }], expectedRevisions: { [b!]: bBase.resource.revision } }, pm)
		await pushToRemote(h.remote, workTree => writeRuleFile(workTree, { id: b!, parent: featureId, rank: 'a2', statement: [{ text: '對方改 B' }] }))
		await h.fetcher.fetchNow(h.projectId)
		const conflicted = await h.service.get(h.projectId, opened.id, pm)
		expect(conflicted.conflicts).toEqual([{ path: `semantic/rules/${b}.json`, kind: 'rule', key: b }])
		// 插在 A 和 B 中間：B 的鍵要重新配發。照 D230 帶 B 目標版本的 revision 也拒絕。
		const op = { op: 'create' as const, kind: 'rule' as const, alias: 'tmp:m', place: { after: a! }, data: { parent: featureId, statement: '中間' } }
		const target = await h.semantic.node(h.projectId, opened.id, b!, pm)
		for (const expectedRevisions of [{}, { [b!]: target.resource.revision }]) {
			const refused = await refusal(h.semantic.write(h.projectId, opened.id, { operations: [op], expectedRevisions }, pm))
			expect(refused, JSON.stringify(expectedRevisions)).toMatchObject({ code: 'semantic.rank_conflicted', diagnostics: [expect.objectContaining({ code: 'semantic.rank_conflicted', message: expect.stringContaining(b!) })] })
		}
		// 衝突照舊，沒有新的寫入；我方的版本還在衝突的 ours 那一邊，worktree 裡是目標版本。
		expect(await h.service.get(h.projectId, opened.id, pm)).toMatchObject({ writeSequence: conflicted.writeSequence, conflicts: [{ key: b }] })
		expect((await h.semantic.node(h.projectId, opened.id, b!, pm)).node.data).toMatchObject({ statement: [{ text: '對方改 B' }], rank: 'a2' })
		// 人先解決衝突（在目標版本上寫回我方的內容），之後插入照常。
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: b!, data: { statement: '我方改 B（重要）' } }], expectedRevisions: { [b!]: target.resource.revision } }, pm)
		const placed = await h.semantic.write(h.projectId, opened.id, { operations: [op] }, pm)
		expect(placed).toMatchObject({ written: true, changeSet: { conflicts: [] } })
		expect((await h.semantic.node(h.projectId, opened.id, featureId, pm)).rules!.map(rule => rule.id)).toEqual([a, placed.aliases['tmp:m'], b])
		expect((await h.semantic.node(h.projectId, opened.id, b!, pm)).node.data).toMatchObject({ statement: [{ text: '我方改 B（重要）' }] })
	}, 60_000)

	// PR #123 review 第 2 點：同值時只重新配發插入點旁邊那一段，不相干的 Rule 的檔案不動，另一邊改它時同步不衝突。
	it('leaves the other Rules of the Feature alone when breaking a tie, so another change to them syncs without a conflict (review 2; D176, D321)', async () => {
		const featureId = generateUuidV7()
		const [a, b] = [generateUuidV7(), generateUuidV7()].sort()
		const p = generateUuidV7()
		const h = await harness({ prepare: async (workTree) => {
			await writeFeatureFile(workTree, featureId)
			await writeRuleFile(workTree, { id: p, parent: featureId, rank: 'a0', statement: [{ text: 'P（不相干）' }] })
			await writeRuleFile(workTree, { id: a!, parent: featureId, rank: 'a2', statement: [{ text: 'A' }] })
			await writeRuleFile(workTree, { id: b!, parent: featureId, rank: 'a2', statement: [{ text: 'B' }] })
		} })
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '打破同值' }, pm)
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:m', place: { after: a! }, data: { parent: featureId, statement: '中間' } }] }, pm)
		expect(written.resources.map(item => item.id).sort()).toEqual([written.aliases['tmp:m']!, b!].sort())
		await pushToRemote(h.remote, workTree => writeRuleFile(workTree, { id: p, parent: featureId, rank: 'a0', statement: [{ text: '對方改 P' }] }))
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, opened.id, pm)).conflicts).toEqual([])
		expect((await h.semantic.node(h.projectId, opened.id, featureId, pm)).rules!.map(rule => rule.id)).toEqual([p, a, written.aliases['tmp:m'], b])
	}, 60_000)

	// P1-03 review：大綱、搜尋、用 ID 找節點在同一把共用鎖裡讀（`ChangeSetReader.snapshot`）。
	it('makes a write that moves a Rule wait while a snapshot read is in progress, so the snapshot sees one consistent view, without a deadlock (P1-03)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '快照' }, pm)
		const created = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:a', data: { title: 'A', summary: 'a' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:a', statement: 'R' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:b', data: { title: 'B', summary: 'b' } },
		] }, pm)
		const [a, b, r] = [created.aliases['tmp:a']!, created.aliases['tmp:b']!, created.aliases['tmp:r']!]
		const revisions = Object.fromEntries(created.resources.map(item => [item.id, item.revision]))
		let settled = false
		const seen = await h.service.read(h.projectId, opened.id, pm, reader => reader.snapshot(async (source) => {
			const first = (await source.collection('rule').read(r))!.data.parent
			const move = h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'move', id: r, parent: b }], expectedRevisions: { [r]: revisions[r]! } }, pm).finally(() => { settled = true })
			// 給寫入足夠的時間：沒有快照時它會在這段時間裡完成。
			for (let index = 0; index < 30 && !settled; index++) await new Promise(resolve => setTimeout(resolve, 100))
			const second = (await source.collection('rule').read(r))!.data.parent
			return { first, second, settledDuringSnapshot: settled, move }
		}))
		expect(seen.settledDuringSnapshot).toBe(false)
		expect(seen.first).toBe(a)
		expect(seen.second).toBe(a)
		expect(await seen.move).toMatchObject({ written: true })
		expect(await h.semantic.node(h.projectId, opened.id, r, pm)).toMatchObject({ resource: { id: r }, node: { data: { parent: b } } })
	})

	// P1-17：Lifecycle 屬於 `semantic` 分類（D243），在變更集裡用同一個批次寫入（24 §1）；`define()` 的 error 擋寫入、warning 和
	// assertion FAIL 只附在回應的診斷（11 §7.4、D241）。
	it('writes a Lifecycle as a semantic resource in a change set, returns its advisory diagnostics, refuses an invalid model and keeps nothing (P1-17; D243, D241)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: 'Lifecycle' }, pm)
		const lifecycle = (JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'lifecycles', 'slice-a-pre-d218.json'), 'utf8')) as { data: Record<string, unknown> & { model: Record<string, unknown> } }).data
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:cs', data: lifecycle },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '變更集', summary: '寫入' } },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '開啟時才能寫', decisionTable: {
				conditions: [{ name: 'phase', lifecycleId: 'tmp:cs', member: 'lifecycle' }],
				outputs: [{ name: 'allowed', domain: ['yes', 'no'] }],
				hitPolicy: 'first',
				rules: [{ id: 'open', when: { phase: 'open' }, then: { allowed: 'yes' } }, { id: 'rest', then: { allowed: 'no' } }],
			} } },
		] }, pm)
		const id = written.aliases['tmp:cs']!
		expect(written).toMatchObject({ written: true, changeSet: { writeSequence: 1 } })
		expect(written.diagnostics.map(item => [item.code, item.resource.id])).toEqual([['lifecycle.define_warning', id], ['lifecycle.assertion_failed', id], ['lifecycle.single_outcome_step', id], ['lifecycle.single_outcome_step', id], ['lifecycle.user_cannot_finish', id]])
		// 每一筆 Lifecycle 的檢查結果只在 diagnostics 出現一次（24 §1），validation 不重複列出。
		expect(written.validation.filter(item => item.node === id && LIFECYCLE_CHECK_CODES.has(item.code))).toEqual([])
		const detail = await h.service.get(h.projectId, opened.id, pm)
		expect(detail.changedPaths).toContain(`semantic/lifecycles/${id}.json`)
		expect(detail.authors).toEqual([expect.objectContaining({ accountId: pm.accountId, categories: ['semantic'] })])
		await h.service.markReady(h.projectId, opened.id, pm)
		expect(await h.approvals.status(h.projectId, opened.id, pm)).toMatchObject({ changedCategories: ['semantic'] })

		const read = await h.semantic.node(h.projectId, opened.id, id, pm)
		expect(read).toMatchObject({ node: { kind: 'lifecycle', id }, resource: { kind: 'lifecycle', title: '變更集' }, lifecycle: { status: 'complete', digest: expect.stringMatching(/^sha256:/u) } })
		expect((await h.semantic.outline(h.projectId, opened.id, pm, { kinds: ['lifecycle'] })).entries.map(entry => entry.id)).toEqual([id])

		// `define()` 無效的模型：整批不留，寫入序號不變、worktree 乾淨。
		const invalid = { ...lifecycle, model: { ...lifecycle.model, finalMembers: ['nobody'] } }
		const refused = await refusal(h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id, data: invalid }], expectedRevisions: { [id]: read.resource.revision } }, pm))
		expect(refused).toBeInstanceOf(SemanticBatchError)
		expect(refused).toMatchObject({ code: 'semantic.invalid_node', diagnostics: [expect.objectContaining({ code: 'lifecycle.model_invalid', path: expect.stringMatching(/^\/operations\/0\/data\/model\//u) })] })
		expect(await h.service.get(h.projectId, opened.id, pm)).toMatchObject({ writeSequence: 1 })
		expect(git(join(projectDataLayout(h.home, h.projectId).worktrees, opened.id), 'status', '--porcelain')).toBe('')

		// 沒有 `semantic.write` 的人不能寫 Lifecycle（22 §1.1）。
		const denied = await refusal(h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'create', kind: 'lifecycle', data: lifecycle }] }, h.admin))
		expect(denied).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['semantic.write'] })
	})

	// D230 也適用於 Lifecycle：衝突中的 Lifecycle 要帶目標分支版本的 revision。
	it('refuses a batch that changes a conflicted Lifecycle without the target version\'s revision or with the change set\'s old one; the target revision resolves it (P1-17, D230)', async () => {
		const lifecycleId = generateUuidV7()
		const door = (title: string) => ({
			subject: { title, summary: '開和關' },
			model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } },
		})
		const writeLifecycle = async (workTree: string, title: string) => {
			await mkdir(join(workTree, '.specdesk', 'semantic', 'lifecycles'), { recursive: true })
			await writeFile(join(workTree, '.specdesk', 'semantic', 'lifecycles', `${lifecycleId}.json`), resourceJsonBytes({ id: lifecycleId, ...door(title) }))
		}
		const h = await harness({ prepare: workTree => writeLifecycle(workTree, '原本') })
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: 'Lifecycle 衝突' }, pm)
		const base = await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)
		const ours = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: lifecycleId, data: door('我方') }], expectedRevisions: { [lifecycleId]: base.resource.revision } }, pm)
		await pushToRemote(h.remote, workTree => writeLifecycle(workTree, '目標分支'))
		await h.fetcher.fetchNow(h.projectId)
		const conflicted = await h.service.get(h.projectId, opened.id, pm)
		expect(conflicted.conflicts).toEqual([{ path: `semantic/lifecycles/${lifecycleId}.json`, kind: 'lifecycle', key: lifecycleId }])
		const target = await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)
		expect(target.node.data).toMatchObject({ subject: { title: '目標分支' } })
		for (const expectedRevisions of [{}, { [lifecycleId]: ours.resources[0]!.revision }]) {
			const refused = await refusal(h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: lifecycleId, data: door('我方') }], expectedRevisions }, pm))
			expect(refused, JSON.stringify(expectedRevisions)).toMatchObject({ code: 'semantic.revision_conflict', diagnostics: [expect.objectContaining({ code: expectedRevisions[lifecycleId] ? 'semantic.revision_conflict' : 'semantic.conflict_revision_required', message: expect.stringContaining('D230') })] })
		}
		expect(await h.service.get(h.projectId, opened.id, pm)).toMatchObject({ writeSequence: conflicted.writeSequence, conflicts: [{ key: lifecycleId }] })
		const resolved = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: lifecycleId, data: door('我方') }], expectedRevisions: { [lifecycleId]: target.resource.revision } }, pm)
		expect(resolved).toMatchObject({ written: true, changeSet: { writeSequence: conflicted.writeSequence + 1, conflicts: [] } })
	})

	// P1-21：Scenario 的 `eventPath` 在變更集裡用同一批的暫時代號引用 Lifecycle（24 §1）；讀取附上重放結果，改模型讓路徑走不通時
	// validate 在那個 Scenario 上出現診斷（驗收），事件不存在照 D110 擋 merge，寫入的回應也帶診斷。
	it('replays a Scenario\'s eventPath in a change set and reports a diagnostic once a model change breaks it (P1-21 acceptance; 11 §7.5, D110)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: 'eventPath' }, pm)
		const door = (initial: string) => ({
			subject: { title: '門', summary: '開和關' },
			model: { kind: 'fsm', id: 'door', initial, states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } },
		})
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: '門的規則' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '關著的門可以開' } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '開門', steps: [{ keyword: 'when', text: '開門' }, { keyword: 'then', text: '門是開的' }], demonstrates: ['tmp:r'], eventPath: { lifecycleId: 'tmp:door', events: ['open', 'close'] } } },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: door('closed') },
		] }, pm)
		const scenarioId = written.aliases['tmp:s']!
		const lifecycleId = written.aliases['tmp:door']!
		expect(written.validation).toEqual([])
		expect(await h.semantic.node(h.projectId, opened.id, scenarioId, pm)).toMatchObject({ node: { data: { eventPath: { lifecycleId, events: ['open', 'close'] } } }, replay: { status: 'walked', checked: true, reached: ['closed'] } })

		const lifecycleRevision = (await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)).resource.revision
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: lifecycleId, data: door('opened') }], expectedRevisions: { [lifecycleId]: lifecycleRevision } }, pm)
		const report = await h.semantic.validate(h.projectId, opened.id, pm)
		expect(withoutLifecycleChecks(report.diagnostics).map(item => [item.level, item.code, item.file, item.path])).toEqual([['advisory', 'event_path.blocked', `semantic/scenarios/${scenarioId}.json`, '/eventPath/events/0']])
		expect(report.mergeBlocked).toBe(false)
		expect(await h.semantic.node(h.projectId, opened.id, scenarioId, pm)).toMatchObject({ replay: { status: 'blocked', checked: false, blocked: { step: 0, event: 'open' } } })

		// 不存在的事件：寫得進去，寫入的回應和 validate 都報 D110 的 error。
		const scenarioRevision = (await h.semantic.node(h.projectId, opened.id, scenarioId, pm)).resource.revision
		const missing = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: scenarioId, data: { title: '開門', steps: [{ keyword: 'when', text: '開門' }, { keyword: 'then', text: '門是開的' }], demonstrates: [written.aliases['tmp:r']!], eventPath: { lifecycleId, events: ['close', 'slam'] } } }], expectedRevisions: { [scenarioId]: scenarioRevision } }, pm)
		expect(missing.validation.map(item => [item.level, item.code, item.path])).toEqual([['error', 'event_path.event_missing', '/eventPath/events/1']])
		expect((await h.semantic.validate(h.projectId, opened.id, pm)).mergeBlocked).toBe(true)
	})

	// P1-18：Rule 的 `anchors` 在變更集裡用同一批的暫時代號引用 Lifecycle（24 §1）；不允許的種類 × 目標整批拒絕（11 §2）；寫入的回應
	// 帶條件事件沒有 condition Rule 的建議性診斷（D241）；刪掉還被引用的名稱時寫入成功、merge 被擋（11 §7.3、D110，驗收）。
	it('anchors Rules to a Lifecycle in a change set, refuses a disallowed kind × target, and blocks the merge once a referenced name is deleted (P1-18 acceptance; 11 §7.3, D110)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: 'anchors' }, pm)
		const door = (states: Record<string, unknown>, events: Record<string, unknown>) => ({ subject: { title: '門', summary: '刷卡開門' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states }, events })
		const full = door({ closed: { on: { open: 'checking' } }, checking: { on: { granted: 'opened', denied: 'closed' } }, opened: { on: { close: 'closed' } } }, { granted: { condition: true }, denied: { condition: true } })
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: '門的規則' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '刷卡成功才開門', anchors: [{ lifecycleId: 'tmp:door', event: 'granted', kind: 'condition' }] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:p', data: { parent: 'tmp:f', statement: '只有住戶能關門', anchors: [{ lifecycleId: 'tmp:door', event: 'close', kind: 'permission' }] } },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: full },
		] }, pm)
		const lifecycleId = written.aliases['tmp:door']!
		const featureId = written.aliases['tmp:f']!
		// 寫到的 Lifecycle 的條件事件 denied 沒有 condition Rule：建議性診斷，不擋。
		expect(written.validation.map(item => [item.level, item.code, item.path])).toEqual([['advisory', 'lifecycle.condition_event_unanchored', '/events/denied/condition']])
		expect(await h.semantic.node(h.projectId, opened.id, written.aliases['tmp:r']!, pm)).toMatchObject({ node: { data: { anchors: [{ lifecycleId, event: 'granted', kind: 'condition' }] } } })

		// condition 錨定在狀態上：寫入時整批拒絕。
		const refused = await refusal(h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'rule', data: { parent: featureId, statement: '刷卡失敗不開門', anchors: [{ lifecycleId, state: 'closed', kind: 'condition' }] } },
		] }, pm))
		expect(refused).toMatchObject({ code: 'semantic.invalid_node', diagnostics: [expect.objectContaining({ code: 'semantic.anchor_kind_target', path: '/operations/0/data/anchors/0/state' })] })
		const fixed = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'rule', data: { parent: featureId, statement: '刷卡失敗不開門', anchors: [{ lifecycleId, event: 'denied', kind: 'condition' }] } },
		] }, pm)
		expect(fixed.validation).toEqual([])
		const clean = await h.semantic.validate(h.projectId, opened.id, pm)
		expect(withoutLifecycleChecks(clean.diagnostics)).toEqual([])
		expect(clean.mergeBlocked).toBe(false)

		// 改模型拿掉 close（外殼不用改）：寫入成功，validate 在錨定它的 Rule 上報「目標不存在」，擋 merge。
		const lifecycleRevision = (await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)).resource.revision
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: lifecycleId, data: door({ closed: { on: { open: 'checking' } }, checking: { on: { granted: 'opened', denied: 'closed' } }, opened: { type: 'final' } }, { granted: { condition: true }, denied: { condition: true } }) }], expectedRevisions: { [lifecycleId]: lifecycleRevision } }, pm)
		const report = await h.semantic.validate(h.projectId, opened.id, pm)
		expect(withoutLifecycleChecks(report.diagnostics).map(item => [item.level, item.code, item.file, item.path])).toEqual([['error', 'anchor.event_missing', `semantic/rules/${written.aliases['tmp:p']}.json`, '/anchors/0/event']])
		expect(report.mergeBlocked).toBe(true)
	})

	// 用 ID 讀一個資源本身不掃描別的檔案（D321 之後沒有內嵌節點）；要讀的其他檔案讀不懂時才列出：讀 Rule 時它的 Feature（判斷是否
	// 實際上已刪除），讀 Feature 時每一條 Rule（可能屬於它）。
	it('lists the unreadable files it skipped in the diagnostics of a successful read by ID (P1-03)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '壞掉的檔案' }, pm)
		const created = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:a', data: { title: 'A', summary: 'a' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:k', data: { parent: 'tmp:a', statement: 'K' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:c', data: { title: 'C', summary: 'c' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:x', data: { parent: 'tmp:c', statement: 'X' } },
		] }, pm)
		const semanticDirectory = join(projectDataLayout(h.home, h.projectId).worktrees, opened.id, '.specdesk', 'semantic')
		await writeFile(join(semanticDirectory, 'features', `${created.aliases['tmp:a']}.json`), '{ not json')
		await writeFile(join(semanticDirectory, 'rules', `${created.aliases['tmp:x']}.json`), '{ not json')
		const rule = await h.semantic.node(h.projectId, opened.id, created.aliases['tmp:k']!, pm)
		expect(rule).toMatchObject({ node: { kind: 'rule', deleted: false }, diagnostics: [expect.objectContaining({ code: 'semantic.unreadable_resource', path: `semantic/features/${created.aliases['tmp:a']}.json` })] })
		const feature = await h.semantic.node(h.projectId, opened.id, created.aliases['tmp:c']!, pm)
		expect(feature).toMatchObject({ node: { kind: 'feature' }, rules: [], diagnostics: [expect.objectContaining({ code: 'semantic.unreadable_resource', path: `semantic/rules/${created.aliases['tmp:x']}.json` })] })
	})

	// P1-23：Lifecycle 的原子改名在變更集裡是一次寫入（分類 `semantic`）：模型、外殼、錨點、決策表條件、`eventPath` 一起改；`renameConfig`
	// 失敗時整批拒絕、什麼都不留（11 §7.6）。平台層的細節（slice A、互換、崩潰復原）在 lifecycle-rename.test.ts。
	const doorLifecycle = () => ({
		subject: { title: '門', summary: '刷卡開門' },
		model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'checking' } }, checking: { on: { granted: 'opened', denied: 'closed' } }, opened: { on: { close: 'closed' } } } },
		events: { granted: { condition: true }, denied: { condition: true } },
	})
	const doorRule = (lifecycleId: string) => ({
		statement: '刷卡的結果決定開不開門',
		anchors: [{ lifecycleId, event: 'granted', kind: 'condition' }, { lifecycleId, event: 'denied', kind: 'condition' }, { lifecycleId, state: 'closed', kind: 'invariant' }],
		decisionTable: {
			conditions: [{ name: 'door', lifecycleId }, { name: 'card', domain: ['valid', 'invalid'] }],
			outputs: [{ name: 'ok', domain: ['yes', 'no'] }],
			hitPolicy: 'first',
			rules: [{ id: 'pass', when: { door: 'checking', card: 'valid' }, then: { ok: 'yes' } }, { id: 'rest', then: { ok: 'no' } }],
			guards: [{ event: 'granted', output: 'ok', values: ['yes'] }, { event: 'denied', output: 'ok', values: ['no'] }],
		},
	})

	it('renames Lifecycle names and every reference in one change set write with semantic authorship, and keeps nothing of a refused rename (P1-23 acceptance; 11 §7.6, 20 §7)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '改名' }, pm)
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: doorLifecycle() },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: '門的規則' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', ...doorRule('tmp:door') } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '刷卡開門', steps: [{ keyword: 'when', text: '刷卡' }, { keyword: 'then', text: '門開了' }], demonstrates: ['tmp:r'], eventPath: { lifecycleId: 'tmp:door', events: ['open', 'granted'] } } },
		] }, pm)
		const lifecycleId = written.aliases['tmp:door']!
		const ruleId = written.aliases['tmp:r']!
		const scenarioId = written.aliases['tmp:s']!
		const sequence = (await h.service.get(h.projectId, opened.id, pm)).writeSequence
		const revision = (await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)).resource.revision

		// 名稱衝突：整批拒絕，變更集沒有新的寫入。
		const refused = await refusal(h.semantic.rename(h.projectId, opened.id, { lifecycleId, renames: [{ kind: 'state', from: 'closed', to: 'opened' }], expectedRevisions: { [lifecycleId]: revision } }, pm))
		expect(refused).toMatchObject({ code: 'semantic.invalid_batch', diagnostics: [expect.objectContaining({ code: 'lifecycle.invalid_rename', path: '/renames/0/to' })] })
		expect((await h.service.get(h.projectId, opened.id, pm)).writeSequence).toBe(sequence)

		const renamed = await h.semantic.rename(h.projectId, opened.id, { lifecycleId, renames: [{ kind: 'state', from: 'checking', to: 'verifying' }, { kind: 'event', from: 'granted', to: 'accepted' }], expectedRevisions: { [lifecycleId]: revision } }, pm)
		expect(renamed).toMatchObject({ written: true, changeSet: { writeSequence: sequence + 1 }, referrerFiles: 2, skipped: [], validation: [] })
		expect(renamed.resources.map(item => item.kind).sort()).toEqual(['lifecycle', 'rule', 'scenario'])
		expect(await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)).toMatchObject({ node: { data: { model: { states: { verifying: { on: { accepted: 'opened', denied: 'closed' } } } }, events: { accepted: { condition: true } } } } })
		const rule = await h.semantic.node(h.projectId, opened.id, ruleId, pm)
		expect(rule.node.data).toMatchObject({ anchors: [{ event: 'accepted' }, { event: 'denied' }, { state: 'closed' }], decisionTable: { rules: [{ when: { door: 'verifying' } }, {}], guards: [{ event: 'accepted' }, { event: 'denied' }] } })
		expect(await h.semantic.node(h.projectId, opened.id, scenarioId, pm)).toMatchObject({ node: { data: { eventPath: { events: ['open', 'accepted'] } } }, replay: { status: 'walked' } })
		expect(await h.semantic.validate(h.projectId, opened.id, pm)).toMatchObject({ mergeBlocked: false })
		const detail = await h.service.get(h.projectId, opened.id, pm)
		expect(detail.changedPaths).toEqual(expect.arrayContaining([`semantic/lifecycles/${lifecycleId}.json`, `semantic/rules/${ruleId}.json`, `semantic/scenarios/${scenarioId}.json`]))
		expect(detail.authors).toEqual([expect.objectContaining({ accountId: pm.accountId, categories: ['semantic'] })])
	})

	it('refuses a rename that would rewrite a conflicted resource, even with the target version\'s revision, until the conflict is resolved (P1-23, D286)', async () => {
		const lifecycleId = generateUuidV7()
		const featureId = generateUuidV7()
		const ruleId = generateUuidV7()
		const writeRule = (workTree: string, statement: string) => writeRuleFile(workTree, { id: ruleId, parent: featureId, rank: 'a2', ...doorRule(lifecycleId), statement: [{ text: statement }] })
		const h = await harness({ prepare: async (workTree) => {
			await mkdir(join(workTree, '.specdesk', 'semantic', 'lifecycles'), { recursive: true })
			await writeFile(join(workTree, '.specdesk', 'semantic', 'lifecycles', `${lifecycleId}.json`), resourceJsonBytes({ id: lifecycleId, ...doorLifecycle() }))
			await writeFeatureFile(workTree, featureId)
			await writeRule(workTree, '原本')
		} })
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '衝突中改名' }, pm)
		const base = await h.semantic.node(h.projectId, opened.id, ruleId, pm)
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: ruleId, data: { ...(base.node.data as Record<string, unknown>), statement: '我方' } }], expectedRevisions: { [ruleId]: base.resource.revision } }, pm)
		await pushToRemote(h.remote, workTree => writeRule(workTree, '目標分支'))
		await h.fetcher.fetchNow(h.projectId)
		const conflicted = await h.service.get(h.projectId, opened.id, pm)
		expect(conflicted.conflicts).toEqual([{ path: `semantic/rules/${ruleId}.json`, kind: 'rule', key: ruleId }])
		const lifecycleRevision = (await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)).resource.revision
		const input = { lifecycleId, renames: [{ kind: 'state' as const, from: 'closed', to: 'shut' }] }
		const target = await h.semantic.node(h.projectId, opened.id, ruleId, pm)
		// 帶不帶目標版本的 revision 都拒絕：改名不代替人解決衝突（不照 D230 以目標版本改寫）。
		for (const expectedRevisions of [{ [lifecycleId]: lifecycleRevision }, { [lifecycleId]: lifecycleRevision, [ruleId]: target.resource.revision }]) {
			const refused = await refusal(h.semantic.rename(h.projectId, opened.id, { ...input, expectedRevisions }, pm))
			expect(refused, JSON.stringify(expectedRevisions)).toMatchObject({ code: 'semantic.rename_conflicted', diagnostics: [expect.objectContaining({ code: 'semantic.rename_conflicted', message: expect.stringContaining(ruleId) })] })
		}
		expect(await h.service.get(h.projectId, opened.id, pm)).toMatchObject({ writeSequence: conflicted.writeSequence, conflicts: [{ key: ruleId }] })
		expect(await store.lifecycleRenames(opened.id)).toEqual([])
		// 人先解決衝突（這裡在目標版本上寫回我方的 statement），之後改名照常。
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: ruleId, data: { ...(target.node.data as Record<string, unknown>), statement: '我方' } }], expectedRevisions: { [ruleId]: target.resource.revision } }, pm)
		const renamed = await h.semantic.rename(h.projectId, opened.id, { ...input, expectedRevisions: { [lifecycleId]: lifecycleRevision } }, pm)
		expect(renamed).toMatchObject({ written: true, changeSet: { conflicts: [] } })
		expect((await h.semantic.node(h.projectId, opened.id, ruleId, pm)).node.data).toMatchObject({ statement: [{ text: '我方' }], anchors: [{ event: 'granted' }, { event: 'denied' }, { state: 'shut' }] })
	}, 60_000)

	it('records every rename in the change set, in order with the model digests, keeps no record of a refused rename, and keeps them after the change set closes (P1-23, D287, D73)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '改名紀錄' }, pm)
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: doorLifecycle() },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: '門的規則' } },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', ...doorRule('tmp:door') } },
		] }, pm)
		const lifecycleId = written.aliases['tmp:door']!
		const revisionOf = async () => (await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)).resource.revision
		const digestOf = async () => (await h.semantic.node(h.projectId, opened.id, lifecycleId, pm) as unknown as { lifecycle: { digest: string } }).lifecycle.digest
		const digest0 = await digestOf()
		const swap = [{ kind: 'state' as const, from: 'closed', to: 'opened' }, { kind: 'state' as const, from: 'opened', to: 'closed' }]
		const first = await h.semantic.rename(h.projectId, opened.id, { lifecycleId, renames: swap, expectedRevisions: { [lifecycleId]: await revisionOf() } }, pm)
		const digest1 = await digestOf()
		expect(first).toMatchObject({ digestBefore: digest0, digestAfter: digest1 })
		await refusal(h.semantic.rename(h.projectId, opened.id, { lifecycleId, renames: [{ kind: 'state', from: 'ghost', to: 'spirit' }], expectedRevisions: { [lifecycleId]: await revisionOf() } }, pm))
		const second = await h.semantic.rename(h.projectId, opened.id, { lifecycleId, renames: [{ kind: 'event', path: [], from: 'granted', to: 'accepted' }], expectedRevisions: { [lifecycleId]: await revisionOf() } }, pm)
		const digest2 = await digestOf()
		const records = await store.lifecycleRenames(opened.id)
		expect(records).toEqual([
			{ position: 0, writeSequence: first.changeSet.writeSequence, lifecycleId, renames: swap, digestBefore: digest0, digestAfter: digest1, recordedAt: expect.any(Number) },
			{ position: 1, writeSequence: second.changeSet.writeSequence, lifecycleId, renames: [{ kind: 'event', path: [], from: 'granted', to: 'accepted' }], digestBefore: digest1, digestAfter: digest2, recordedAt: expect.any(Number) },
		])
		expect(digest1).not.toBe(digest0)
		await h.service.abandon(h.projectId, opened.id, pm)
		expect(await store.lifecycleRenames(opened.id)).toEqual(records)
		// merge 之後也留著（D73）：merge 關閉變更集的那一步（`markMerged`）不刪改名紀錄。
		const merging = await h.service.open(h.projectId, { title: '要 merge 的改名' }, pm)
		const created = await h.semantic.write(h.projectId, merging.id, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: doorLifecycle() }] }, pm)
		const mergingLifecycle = created.aliases['tmp:door']!
		const renamed = await h.semantic.rename(h.projectId, merging.id, { lifecycleId: mergingLifecycle, renames: swap, expectedRevisions: { [mergingLifecycle]: (await h.semantic.node(h.projectId, merging.id, mergingLifecycle, pm)).resource.revision } }, pm)
		const kept = await store.lifecycleRenames(merging.id)
		expect(kept).toHaveLength(1)
		await store.markMerged(h.projectId, merging.id, { commit: renamed.changeSet.headCommit, recovered: false }, { kind: 'system' })
		expect((await store.get(h.projectId, merging.id))?.state).toBe('merged')
		expect(await store.lifecycleRenames(merging.id)).toEqual(kept)
	}, 60_000)

	it('refuses a rename whose records would make the change set\'s backup too large to restore, and writes nothing (P1-23, D287, D208)', async () => {
		// 上限調小（預設接近 1 MiB）：每一次改名在備份裡多一行紀錄，幾次之後放不下。
		const limit = 2000
		const h = await harness({ backupMessageMaxBytes: limit })
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '改名紀錄的上限' }, pm)
		const created = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: doorLifecycle() }] }, pm)
		const lifecycleId = created.aliases['tmp:door']!
		const swap = [{ kind: 'state' as const, from: 'closed', to: 'opened' }, { kind: 'state' as const, from: 'opened', to: 'closed' }]
		let refused: Error | undefined
		let succeeded = 0
		for (let attempt = 0; attempt < 10 && !refused; attempt++) {
			const sequence = (await h.service.get(h.projectId, opened.id, pm)).writeSequence
			const revision = (await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)).resource.revision
			try {
				await h.semantic.rename(h.projectId, opened.id, { lifecycleId, renames: swap, expectedRevisions: { [lifecycleId]: revision } }, pm)
				succeeded++
			}
			catch (error) {
				refused = error as Error
				expect((await h.service.get(h.projectId, opened.id, pm)).writeSequence).toBe(sequence)
			}
		}
		expect(succeeded).toBeGreaterThan(0)
		expect(refused).toMatchObject({ code: 'semantic.rename_backup_too_large', diagnostics: [expect.objectContaining({ code: 'semantic.rename_backup_too_large', path: '/renames', message: expect.stringContaining(String(limit)) })] })
		expect(await store.lifecycleRenames(opened.id)).toHaveLength(succeeded)
	}, 60_000)

	it('refuses a rename while a conflicted resource references the Lifecycle only in this change set\'s version (P1-23, D286, review M2)', async () => {
		const lifecycleId = generateUuidV7()
		const featureId = generateUuidV7()
		const ruleId = generateUuidV7()
		const writeRule = (workTree: string, statement: string) => writeRuleFile(workTree, { id: ruleId, parent: featureId, rank: 'a2', statement: [{ text: statement }] })
		const h = await harness({ prepare: async (workTree) => {
			await mkdir(join(workTree, '.specdesk', 'semantic', 'lifecycles'), { recursive: true })
			await writeFile(join(workTree, '.specdesk', 'semantic', 'lifecycles', `${lifecycleId}.json`), resourceJsonBytes({ id: lifecycleId, ...doorLifecycle() }))
			await writeFeatureFile(workTree, featureId)
			await writeRule(workTree, '還沒有錨點')
		} })
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '我方才有錨點' }, pm)
		// 我方版本的 Rule 加上錨定這份 Lifecycle 的錨點；目標分支只改 statement，沒有錨點。
		const base = await h.semantic.node(h.projectId, opened.id, ruleId, pm)
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: ruleId, data: { statement: '關著的門', anchors: [{ lifecycleId, state: 'closed', kind: 'invariant' }] } }], expectedRevisions: { [ruleId]: base.resource.revision } }, pm)
		await pushToRemote(h.remote, workTree => writeRule(workTree, '目標分支'))
		await h.fetcher.fetchNow(h.projectId)
		const conflicted = await h.service.get(h.projectId, opened.id, pm)
		expect(conflicted.conflicts).toEqual([{ path: `semantic/rules/${ruleId}.json`, kind: 'rule', key: ruleId }])
		expect((await h.semantic.node(h.projectId, opened.id, ruleId, pm)).node.data).not.toHaveProperty('anchors')
		const refused = await refusal(h.semantic.rename(h.projectId, opened.id, { lifecycleId, renames: [{ kind: 'state', from: 'closed', to: 'shut' }], expectedRevisions: { [lifecycleId]: (await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)).resource.revision } }, pm))
		expect(refused).toMatchObject({ code: 'semantic.rename_conflicted', diagnostics: [expect.objectContaining({ message: expect.stringContaining('this change set\'s version') })] })
		expect(await h.service.get(h.projectId, opened.id, pm)).toMatchObject({ writeSequence: conflicted.writeSequence })
	}, 60_000)
})
