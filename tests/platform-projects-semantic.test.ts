import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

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
import { claimInSlice } from '../src/platform/semantic/claim-job'
import { claimOwners, ClaimRunError, setClaimExecutor } from '../src/platform/semantic/claim-runner'
import { createSemanticNode } from '../src/platform/semantic/nodes'
import { rankBetween } from '../src/platform/semantic/rule-rank'
import { SemanticBatchError } from '../src/platform/semantic/batch'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { withLifecycleKeyViews } from '../src/server/change-sets-http'
import { createApprovalService } from '../src/server/projects/approvals'
import type { ContentReader } from '../src/server/projects/branch-reader'
import { createChangeSetService } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { projectDataLayout } from '../src/server/projects/layout'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createSemanticService, guardedLifecycles } from '../src/server/projects/semantic'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { holdClaims } from './support/claims'
import { useSlicedClaims } from './support/expressions'
import { createBareRepository, createG0Project, type BareRepository } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { LIFECYCLE_CHECK_CODES, withoutLifecycleChecks } from './support/lifecycle-checks'
import { elementsOf, keyViewOf } from './support/lifecycle-elements'
import { noOtherRestrictions } from './support/merge-checks'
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
		return { ...g0, home, admin, remote, fetcher, service, gitLock, writeGate, semantic: createSemanticService({ changeSets: () => service, merges: noOtherRestrictions(store) }), approvals, roleId, member }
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
		await writeFile(join(workTree, '.specdesk', 'semantic', 'features', `${id}.json`), resourceJsonBytes({ id, title, summary: 'S', rank: 'a0' }))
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
				await createSemanticNode(engine, 'scenario', { title: '開變更集', when: [{ text: [{ text: '開一個變更集' }] }], then: [{ text: [{ text: '看到它' }] }], demonstrates: [rule.id] })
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
		const opened = await h.service.open(h.projectId, { title: '沒有結果的步驟' }, pm)
		const error = await refusal(h.service.write(h.projectId, opened.id, pm, {
			categories: ['semantic'],
			run: async (engine) => {
				await createSemanticNode(engine, 'feature', { title: 'F', summary: 'S' })
				await createSemanticNode(engine, 'scenario', { title: 'S', when: [{ text: [{ text: 'b' }] }], then: [], demonstrates: [generateUuidV7()] })
			},
		}))
		expect(error).toBeInstanceOf(SemanticValidationError)
		expect((error as SemanticValidationError).diagnostics.map(item => [item.code, item.path])).toContainEqual(['semantic.required', '/then'])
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
			{ op: 'create', kind: 'scenario', data: { title: '開變更集', when: [{ text: [{ text: '開一個變更集' }] }], then: [{ text: [{ text: '看到它' }] }], demonstrates: ['tmp:r'] } },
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

	// Workbench 變更集頁的「改了哪裡」：同一個節點在 base 和 head 的內容。
	it('reads a node at the change set\'s base (at=base) after the permission check; other at values and nodes not at the base are refused', async () => {
		const featureId = generateUuidV7()
		const ruleId = generateUuidV7()
		const h = await harness({ prepare: async (workTree) => {
			await writeFeatureFile(workTree, featureId)
			await writeRuleFile(workTree, { id: ruleId, parent: featureId, rank: 'a2', statement: [{ text: '原本' }] })
		} })
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '改前改後' }, pm)
		const before = await h.semantic.node(h.projectId, opened.id, ruleId, pm)
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'update', id: ruleId, data: { statement: '改了' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: featureId, statement: '新的' } },
		], expectedRevisions: { [ruleId]: before.resource.revision } }, pm)
		expect((await h.semantic.node(h.projectId, opened.id, ruleId, pm)).node.data).toMatchObject({ statement: [{ text: '改了' }] })
		expect((await h.semantic.nodeAt(h.projectId, opened.id, ruleId, 'base', pm)).node.data).toMatchObject({ parent: featureId, statement: [{ text: '原本' }] })
		expect(await refusal(h.semantic.nodeAt(h.projectId, opened.id, written.aliases['tmp:r']!, 'base', pm))).toMatchObject({ code: 'semantic.node_not_found' })
		expect(await refusal(h.semantic.nodeAt(h.projectId, opened.id, ruleId, 'source', pm))).toMatchObject({ code: 'semantic.invalid_query' })
		// 權限先檢查：不是成員的人用任何 at 都只看到專案不存在。
		const outsider = await account()
		expect(await refusal(h.semantic.nodeAt(h.projectId, opened.id, ruleId, 'nope', outsider))).toMatchObject({ code: 'project.not_found' })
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
		// MCP 和 HTTP 寫 key 檢視（F-04b）。
		const lifecycle = keyViewOf((JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'lifecycles', 'slice-a-pre-d218.json'), 'utf8')) as { data: Record<string, unknown> & { model: Record<string, unknown> } }).data as never) as Record<string, unknown> & { root: string; machines: Record<string, Record<string, unknown>> }
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:cs', data: lifecycle },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '變更集', summary: '寫入' } },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '開啟時才能寫', decisionTable: {
				key: 'canWrite',
				inputs: [{ lifecycleId: 'tmp:cs', member: ['lifecycle'] }],
				outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }],
				hitPolicy: 'first',
				rules: [{ key: 'open', when: { lifecycle: 'open' }, then: { allowed: 'yes' } }, { key: 'rest', then: { allowed: 'no' } }],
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

		// `define()` 無效的模型（空的 finalMembers 格式上合法，bedrock 拒絕）：整批不留，寫入序號不變、worktree 乾淨。
		const invalid = { ...lifecycle, machines: { ...lifecycle.machines, [lifecycle.root]: { ...lifecycle.machines[lifecycle.root], finalMembers: [] } } }
		const refused = await refusal(h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id, data: invalid }], expectedRevisions: { [id]: read.resource.revision } }, pm))
		expect(refused).toBeInstanceOf(SemanticBatchError)
		expect(refused).toMatchObject({ code: 'semantic.invalid_node', diagnostics: [expect.objectContaining({ code: 'lifecycle.model_invalid', path: expect.stringMatching(/^\/operations\/0\/data\/machines\//u) })] })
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
			await writeFile(join(workTree, '.specdesk', 'semantic', 'lifecycles', `${lifecycleId}.json`), resourceJsonBytes({ id: lifecycleId, ...elementsOf(door(title)) }))
		}
		const h = await harness({ prepare: workTree => writeLifecycle(workTree, '原本') })
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: 'Lifecycle 衝突' }, pm)
		const base = await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)
		const ours = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: lifecycleId, data: keyViewOf(door('我方')) }], expectedRevisions: { [lifecycleId]: base.resource.revision } }, pm)
		await pushToRemote(h.remote, workTree => writeLifecycle(workTree, '目標分支'))
		await h.fetcher.fetchNow(h.projectId)
		const conflicted = await h.service.get(h.projectId, opened.id, pm)
		expect(conflicted.conflicts).toEqual([{ path: `semantic/lifecycles/${lifecycleId}.json`, kind: 'lifecycle', key: lifecycleId }])
		const target = await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)
		expect(target.node.data).toMatchObject({ subject: { title: '目標分支' } })
		for (const expectedRevisions of [{}, { [lifecycleId]: ours.resources[0]!.revision }]) {
			const refused = await refusal(h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: lifecycleId, data: keyViewOf(door('我方')) }], expectedRevisions }, pm))
			expect(refused, JSON.stringify(expectedRevisions)).toMatchObject({ code: 'semantic.revision_conflict', diagnostics: [expect.objectContaining({ code: expectedRevisions[lifecycleId] ? 'semantic.revision_conflict' : 'semantic.conflict_revision_required', message: expect.stringContaining('D230') })] })
		}
		expect(await h.service.get(h.projectId, opened.id, pm)).toMatchObject({ writeSequence: conflicted.writeSequence, conflicts: [{ key: lifecycleId }] })
		const resolved = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: lifecycleId, data: keyViewOf(door('我方')) }], expectedRevisions: { [lifecycleId]: target.resource.revision } }, pm)
		expect(resolved).toMatchObject({ written: true, changeSet: { writeSequence: conflicted.writeSequence + 1, conflicts: [] } })
	})

	// D352：衝突時把自己的版本寫回。目標分支拿掉了我方 Rule 錨定的事件；衝突的我方版本附上 key 檢視（帶元素 ID），整份寫回之後
	// 事件用原本的 ID 回來，錨點恢復。
	it('writes back our version of a conflicted Lifecycle from its key view, keeping the element IDs so the Rule anchors resolve again (D352, D230)', async () => {
		const lifecycleId = generateUuidV7()
		const base = elementsOf({ subject: { title: '原本', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } } as never)
		const root = base.machines[base.root] as unknown as { events: Record<string, { key: string }>; states: Record<string, { key: string; on?: Record<string, string> }> }
		const closeId = Object.entries(root.events).find(([, event]) => event.key === 'close')![0]
		// 目標分支：拿掉 close（opened 不再有出口）。
		const target = structuredClone(base) as unknown as { subject: { title: string; summary: string }; machines: Record<string, typeof root> }
		target.subject.title = '目標分支'
		delete target.machines[base.root]!.events[closeId]
		for (const state of Object.values(target.machines[base.root]!.states)) if (state.on && closeId in state.on) delete state.on
		const writeLifecycle = async (workTree: string, data: object) => {
			await mkdir(join(workTree, '.specdesk', 'semantic', 'lifecycles'), { recursive: true })
			await writeFile(join(workTree, '.specdesk', 'semantic', 'lifecycles', `${lifecycleId}.json`), resourceJsonBytes({ id: lifecycleId, ...data }))
		}
		const h = await harness({ prepare: workTree => writeLifecycle(workTree, base) })
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '寫回我方' }, pm)
		const read = await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)
		const mine = { ...read.node.data as object, subject: { title: '我方', summary: '開和關' } }
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'update', id: lifecycleId, data: mine },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: 's' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '只有住戶能關門', anchors: [{ lifecycleId, event: 'close', kind: 'permission' }] } },
		], expectedRevisions: { [lifecycleId]: read.resource.revision } }, pm)
		const ruleFile = `semantic/rules/${written.aliases['tmp:r']}.json`
		await pushToRemote(h.remote, workTree => writeLifecycle(workTree, target))
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, opened.id, pm)).conflicts).toEqual([{ path: `semantic/lifecycles/${lifecycleId}.json`, kind: 'lifecycle', key: lifecycleId }])
		const anchorProblems = async () => (await h.semantic.validate(h.projectId, opened.id, pm)).diagnostics.filter(item => item.code.startsWith('anchor.')).map(item => [item.code, item.file])
		expect(await anchorProblems()).toEqual([['anchor.event_missing', ruleFile]])
		// 衝突工具（get_change_set_conflicts）的我方版本附上 key 檢視，可以直接整份寫回。
		const [conflict] = withLifecycleKeyViews(await h.service.conflicts(h.projectId, opened.id, pm)) as unknown as { ours: { keyView: { subject: { title: string }; machines: { door: { events: Record<string, { id: string }> } } } }; theirs: { keyView: object } }[]
		expect(conflict!.ours.keyView.subject.title).toBe('我方')
		expect(conflict!.ours.keyView.machines.door.events.close!.id).toBe(closeId)
		expect(conflict!.theirs.keyView).toMatchObject({ subject: { title: '目標分支' } })
		const current = await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)
		const resolved = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: lifecycleId, data: conflict!.ours.keyView }], expectedRevisions: { [lifecycleId]: current.resource.revision } }, pm)
		expect(resolved).toMatchObject({ written: true, changeSet: { conflicts: [] } })
		expect(((await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)).node.data as { machines: { door: { events: Record<string, { id: string }> } } }).machines.door.events.close!.id).toBe(closeId)
		expect(await anchorProblems()).toEqual([])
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
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '開門', when: [{ text: [{ text: '開門' }] }], then: [{ text: [{ text: '門是開的' }] }], demonstrates: ['tmp:r'], eventPath: { lifecycleId: 'tmp:door', events: ['open', 'close'] } } },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(door('closed')) },
		] }, pm)
		const scenarioId = written.aliases['tmp:s']!
		const lifecycleId = written.aliases['tmp:door']!
		expect(written.validation).toEqual([])
		expect(await h.semantic.node(h.projectId, opened.id, scenarioId, pm)).toMatchObject({ node: { data: { eventPath: { lifecycleId, events: [{ key: 'open' }, { key: 'close' }] } } }, replay: { status: 'walked', checked: true, reached: ['closed'] } })

		const lifecycleRevision = (await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)).resource.revision
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: lifecycleId, data: keyViewOf(door('opened')) }], expectedRevisions: { [lifecycleId]: lifecycleRevision } }, pm)
		const report = await h.semantic.validate(h.projectId, opened.id, pm)
		expect(withoutLifecycleChecks(report.diagnostics).map(item => [item.level, item.code, item.file, item.path])).toEqual([['advisory', 'event_path.blocked', `semantic/scenarios/${scenarioId}.json`, '/eventPath/events/0']])
		// 走不通是已知矛盾，這個變更集新造成的：merge 會擋（D472），等級照舊是 advisory。
		expect(report.mergeBlocked).toBe(true)
		expect(report.diagnostics.filter(item => item.blocksMerge).map(item => item.code)).toEqual(['event_path.blocked'])
		expect(await h.semantic.node(h.projectId, opened.id, scenarioId, pm)).toMatchObject({ replay: { status: 'blocked', checked: false, blocked: { step: 0, event: { key: 'open' } } } })

		// 寫入時解析不到的事件 key：整批拒絕（F-04b）。不存在的事件 ID：寫得進去，寫入的回應和 validate 都報 D110 的 error。
		const scenarioRevision = (await h.semantic.node(h.projectId, opened.id, scenarioId, pm)).resource.revision
		const slam = (events: unknown[]) => ({ op: 'update' as const, id: scenarioId, data: { title: '開門', when: [{ text: [{ text: '開門' }] }], then: [{ text: [{ text: '門是開的' }] }], demonstrates: [written.aliases['tmp:r']!], eventPath: { lifecycleId, events } } })
		const unresolved = await refusal(h.semantic.write(h.projectId, opened.id, { operations: [slam(['close', 'slam'])], expectedRevisions: { [scenarioId]: scenarioRevision } }, pm))
		expect(unresolved).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.lifecycle_ref_unresolved', path: '/operations/0/data/eventPath/events/1' })] })
		const missing = await h.semantic.write(h.projectId, opened.id, { operations: [slam(['close', generateUuidV7()])], expectedRevisions: { [scenarioId]: scenarioRevision } }, pm)
		expect(missing.validation.map(item => [item.level, item.code, item.path])).toEqual([['error', 'event_path.event_missing', '/eventPath/events/1']])
		expect((await h.semantic.validate(h.projectId, opened.id, pm)).mergeBlocked).toBe(true)
	})

	// W-03g2：作者撰寫的性質的檢查結果在寫入回應裡，位置和公式、Predicate 一樣換成 key 檢視的 `key`（D353、D361）；獨立的 validate 維持元素 ID 位置。
	it('warns in the write response about the Features left in a chapter the chapters operation removed (11 §6, D460)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: 'chapters' }, pm)
		const made = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'chapters', list: [{ alias: 'tmp:one', title: '一' }, { alias: 'tmp:two', title: '二' }] },
			{ op: 'create', kind: 'feature', alias: 'tmp:a', data: { title: 'A', summary: 'a', chapter: 'tmp:one' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:b', data: { title: 'B', summary: 'b', chapter: 'tmp:two' } },
		] }, pm)
		expect(made.validation).toEqual([])
		const chapters = made.resources.find(resource => resource.kind === 'chapters')!
		// 拿掉「一」：A 這一批沒有寫，回應一樣帶它的 warning；B 的章還在，沒有。
		const removed = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'chapters', list: [{ id: made.aliases['tmp:two']!, title: '二' }], expectedRevision: chapters.revision }] }, pm)
		expect(removed.validation.map(item => [item.level, item.code, item.node, item.path])).toEqual([['warning', 'semantic.chapter_missing', made.aliases['tmp:a'], '/chapter']])
	})

	// 21 §4「問題的分級」〔共識：D472〕：寫入只拒絕 A 級；B 級寫得進去，寫入的回應附上 error，validate 擋 merge。
	it('writes data inconsistencies (B) and returns them as errors in the write response; validate blocks the merge, and A is still refused (21 §4, D472)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: 'grading' }, pm)
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '訂單', summary: '訂單的規則。' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: '付款', summary: '付款的規則。' } },
			// constrains 指向自己的 Feature、指向 Story（種類不對）；名詞的型別自己矛盾（min 大於 max）。
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '共用的規則。', constrains: ['tmp:f', 'tmp:s'] } },
			{ op: 'create', kind: 'story', alias: 'tmp:s', data: { title: '下單', actor: '顧客', goal: '買東西', value: '拿到商品', motivates: ['tmp:g'] } },
			{ op: 'create', kind: 'noun', alias: 'tmp:n', data: { key: 'quantity', title: '數量', definition: '買幾個。', type: { type: 'integer', min: '5', max: '1' } } },
		] }, pm)
		const at = (alias: string) => written.aliases[alias]!
		expect(written.validation.filter(item => item.level === 'error').map(item => [item.code, item.node]).sort()).toEqual([
			['semantic.constrains_own_parent', at('tmp:r')],
			['semantic.noun_type_invalid', at('tmp:n')],
			['validation.target_kind', at('tmp:r')],
		].sort())
		const report = await h.semantic.validate(h.projectId, opened.id, pm)
		expect(report.mergeBlocked).toBe(true)
		expect(report.diagnostics.filter(item => item.level === 'error').map(item => item.code).sort()).toEqual(['semantic.constrains_own_parent', 'semantic.noun_type_invalid', 'validation.target_kind'])
		// A 級照舊拒絕：不認得的欄位。
		expect(await refusal(h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'create', kind: 'feature', data: { title: 'X', summary: 'x', owner: 'pm' } }] }, pm))).toMatchObject({ code: 'semantic.invalid_node', diagnostics: [expect.objectContaining({ code: 'semantic.unknown_field' })] })
	})

	// §13.4「同一筆 assertion FAIL，寫入回應用原本的分析、validate 用 guard 抽象之後的結論」→ 寫入回應改用和 validate 相同的結論（D472）。
	it('gives the write response the same Lifecycle conclusions as validate, under the decision-table guards (21 §4, 11 §7.4, D405, D472)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: 'guards' }, pm)
		const state = (is: string) => ({ kind: 'state', is })
		const order = keyViewOf({
			subject: { title: '訂單', summary: '送出、核准和分期。' },
			model: { kind: 'fsm', id: 'order', initial: 'submitted', states: {
				submitted: { on: { autoApprove: 'autoApproved', sendToReview: 'reviewing' } },
				reviewing: { on: { approve: 'reviewedApproved' } },
				autoApproved: { on: { offerInstalment: 'instalmentUnreviewed', finish: 'done' } },
				reviewedApproved: { on: { offerInstalment: 'instalment', finish: 'done' } },
				instalmentUnreviewed: { on: { finish: 'done' } },
				instalment: { on: { finish: 'done' } },
				done: { type: 'final' },
			}, assertions: { instalmentReviewed: { kind: 'invariant', assert: { kind: 'not', of: state('instalmentUnreviewed') } } } },
			events: { autoApprove: { condition: true }, sendToReview: { condition: true }, offerInstalment: { condition: true } },
			assertions: { instalmentReviewed: { necessary: true } },
		} as never)
		// 低於 10000 自動核准；30000 以上才提供分期：沒有審核就分期走不到，原本的分析報的 FAIL 在 guard 之下是資訊（W-05 的例子）。
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'noun', data: { key: 'total', title: '總額', definition: '訂單的總額。', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '訂單', summary: '訂單的規則。' } },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:order', data: order },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '總額低於門檻自動核准，其他送審。', anchors: [{ lifecycleId: 'tmp:order', event: 'autoApprove', kind: 'condition' }, { lifecycleId: 'tmp:order', event: 'sendToReview', kind: 'condition' }], decisionTable: { key: 'review', inputs: ['total'], outputs: [{ key: 'verdict', type: { type: 'enum', values: ['auto', 'review'] } }], hitPolicy: 'unique', rules: [{ key: 'small', when: { total: { lt: '10000' } }, then: { verdict: 'auto' } }, { key: 'large', when: { total: { gte: '10000' } }, then: { verdict: 'review' } }], guards: [{ event: 'autoApprove', output: 'verdict', values: ['auto'] }, { event: 'sendToReview', output: 'verdict', values: ['review'] }] } } },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '總額達到門檻提供分期。', anchors: [{ lifecycleId: 'tmp:order', event: 'offerInstalment', kind: 'condition' }], decisionTable: { key: 'instalment', inputs: ['total'], outputs: [{ key: 'offer', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'yes', when: { total: { gte: '30000' } }, then: { offer: true } }, { key: 'no', when: { total: { lt: '30000' } }, then: { offer: false } }], guards: [{ event: 'offerInstalment', output: 'offer', values: [true] }] } } },
		] }, pm)
		const lifecycleId = written.aliases['tmp:order']!
		const failed = (list: readonly { code: string; kind?: string }[]) => list.filter(item => item.code === 'lifecycle.assertion_failed').map(item => item.kind)
		const report = await h.semantic.validate(h.projectId, opened.id, pm)
		expect(failed(report.diagnostics.filter(item => item.node === lifecycleId))).toEqual(['information'])
		// 寫入的回應：和 validate 相同的結論（資訊），沒有原本分析的已知矛盾；位置是 key 檢視的名稱位置（D353）。
		const mine = written.diagnostics.filter(item => item.resource.id === lifecycleId)
		expect(failed(mine)).toEqual(['information'])
		expect(mine.find(item => item.code === 'lifecycle.assertion_failed')!.path).toMatch(/^\/machines\/order\//u)
		expect(failed(written.validation)).toEqual([])
	})

	// 寫入回應的 guard 結論只在有 guard 時才建整份索引（PR #288 review）：某條沒刪除的 Rule 有 condition 錨點在這批的 Lifecycle 上，決策表又帶 `guards`。
	it('builds the whole index for the guard conclusions only for the written Lifecycles a live Rule guards (D472)', () => {
		const [l1, l2, l3] = ['l1', 'l2', 'l3']
		const guarded = (lifecycleId: string, extra: Record<string, unknown> = {}) => ({ deleted: false, data: { anchors: [{ lifecycleId, event: 'e', kind: 'condition' }], decisionTable: { guards: [{ event: 'e', output: 'o', values: [true] }] }, ...extra } })
		expect([...guardedLifecycles([guarded(l1), guarded(l3)], new Set([l1, l2]))]).toEqual([l1])
		expect([...guardedLifecycles([{ ...guarded(l1), deleted: true }], new Set([l1]))]).toEqual([])
		expect([...guardedLifecycles([guarded(l1, { decisionTable: { guards: [] } }), guarded(l1, { decisionTable: {} })], new Set([l1]))]).toEqual([])
		expect([...guardedLifecycles([guarded(l1, { anchors: [{ lifecycleId: l1, kind: 'invariant' }] })], new Set([l1]))]).toEqual([])
	})

	it('places the findings of an authored property at its key in the write response (W-03g2; D353, D361)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: 'properties' }, pm)
		const twd = { type: 'money', currency: 'TWD', scale: 0 }
		const one = { literal: { type: 'money', currency: 'TWD', value: '1' } }
		const written = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '訂單', summary: '訂單的金額。' } },
			{ op: 'create', kind: 'noun', alias: 'tmp:price', data: { key: 'price', title: '價格', definition: '商品的價格。', type: { ...twd, min: '0', max: '1000' } } },
			{ op: 'create', kind: 'noun', alias: 'tmp:coupon', data: { key: 'coupon', title: '折價券', definition: '折價券的金額。', type: { ...twd, min: '0', max: '100' } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '應付金額是價格減折價券。', expression: {
				formulas: { payable: { type: twd, expression: { op: 'sub', args: [{ noun: 'price' }, { noun: 'coupon' }] } } },
				// 折價券多 1 元，應付金額不會變少：寫反了，抽樣找得到反例。
				properties: { wrong: { followUp: { coupon: { op: 'add', args: [{ noun: 'coupon' }, one] } }, holds: { op: 'gte', args: [{ formula: 'payable', run: 'followUp' }, { formula: 'payable' }] } } },
			} } },
		] }, pm)
		const ruleId = written.aliases['tmp:r']!
		const paths = (list: readonly { code: string; path: string }[]) => list.filter(item => item.code === 'property.counterexample').map(item => item.path)
		// 寫入不等抽樣（D499）：還沒有結果的先列在 `checks`，位置一樣是名稱。
		expect(paths(written.validation)).toEqual([])
		expect(written.checks.open.map(item => item.path)).toEqual(expect.arrayContaining(['/expression/properties/wrong', '/expression/formulas/payable']))
		await h.semantic.validate(h.projectId, opened.id, pm, { wait: true })
		const rule = (await h.semantic.node(h.projectId, opened.id, ruleId, pm))
		const rewritten = await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: ruleId, data: { ...rule.node.data, statement: '應付金額是價格減掉折價券。' } as never }], expectedRevisions: { [ruleId]: rule.resource.revision } }, pm)
		expect(paths(rewritten.validation)).toEqual(['/expression/properties/wrong'])
		const stored = (await h.semantic.node(h.projectId, opened.id, ruleId, pm)).node.data as { expression: { properties: Record<string, { id: string }> } }
		expect(paths((await h.semantic.validate(h.projectId, opened.id, pm)).diagnostics)).toEqual([`/expression/properties/${stored.expression.properties.wrong!.id}`])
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
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(full) },
		] }, pm)
		const lifecycleId = written.aliases['tmp:door']!
		const featureId = written.aliases['tmp:f']!
		// 寫到的 Lifecycle 的條件事件 denied 沒有 condition Rule：建議性診斷，不擋。寫入回應的位置是 key 檢視的名稱位置（D353），
		// 獨立的 validate 維持元素 ID 位置。
		const stored = (await h.semantic.node(h.projectId, opened.id, lifecycleId, pm)).node.data as { root: string; machines: Record<string, { id: string; events: Record<string, { id: string }> }> }
		const root = stored.machines[stored.root]!
		expect(written.validation.map(item => [item.level, item.code, item.path])).toEqual([['advisory', 'lifecycle.condition_event_unanchored', '/machines/door/events/denied/condition']])
		expect((await h.semantic.validate(h.projectId, opened.id, pm)).diagnostics.filter(item => item.code === 'lifecycle.condition_event_unanchored').map(item => item.path)).toEqual([`/machines/${root.id}/events/${root.events.denied!.id}/condition`])
		expect(await h.semantic.node(h.projectId, opened.id, written.aliases['tmp:r']!, pm)).toMatchObject({ node: { data: { anchors: [{ lifecycleId, event: { id: root.events.granted!.id, key: 'granted' }, kind: 'condition' }] } } })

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
		await h.semantic.write(h.projectId, opened.id, { operations: [{ op: 'update', id: lifecycleId, data: keyViewOf(door({ closed: { on: { open: 'checking' } }, checking: { on: { granted: 'opened', denied: 'closed' } }, opened: { type: 'final' } }, { granted: { condition: true }, denied: { condition: true } })) }], expectedRevisions: { [lifecycleId]: lifecycleRevision } }, pm)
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

	const counted = (key: string, max: string) => ({ statement: `${key} 的說明。`, expression: { formulas: { [key]: { type: { type: 'integer', min: '0', max }, expression: { op: 'add', args: [{ noun: 'count' }, { literal: { type: 'integer', value: '1' } }] } } } } })

	/** 變更集裡有一個名詞和一個 Feature；`free` 確認這時候沒有人佔著任何一把鎖。 */
	async function claimHarness() {
		const h = await harness()
		const pm = await h.member('pm')
		const opened = await h.service.open(h.projectId, { title: '公式' }, pm)
		const { aliases } = await h.semantic.write(h.projectId, opened.id, { operations: [
			{ op: 'create', kind: 'noun', data: { key: 'count', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
		] }, pm)
		const free = async () => {
			await h.service.withChangeSetLock(h.projectId, opened.id, async () => {})
			await h.gitLock.exclusive(h.projectId, async () => {})
			await h.writeGate.exclusive(h.projectId, async () => {})
		}
		return { h, pm, id: opened.id, feature: aliases['tmp:f']!, free }
	}
	const outOfRange = (outcome: Readonly<{ validation: readonly Readonly<{ code: string; path: string }>[] }>) => outcome.validation.filter(item => item.code === 'formula.result_out_of_range').map(item => item.path)

	it('answers a write without waiting: names every claim it affects that has no result, in other Rules too, and lists what is already known (D499)', async () => {
		const { h, pm, id, feature, free } = await claimHarness()
		const claims = holdClaims()
		try {
			const first = await h.semantic.write(h.projectId, id, { operations: [
				{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: feature, ...counted('next', '9') } },
				{ op: 'create', kind: 'rule', alias: 'tmp:other', data: { parent: feature, statement: '用到 next。', expression: { formulas: { twice: { type: { type: 'integer' }, expression: { op: 'add', args: [{ formula: 'next' }, { formula: 'next' }] } } } } } },
			] }, pm)
			const [rule, other] = [first.aliases['tmp:r']!, first.aliases['tmp:other']!]
			await free()
			// 反例還沒找到：不在診斷裡，講明還沒有結果。位置是名稱，和 `validation` 的寫法相同。
			expect(outOfRange(first)).toEqual([])
			expect(first.checks).toMatchObject({ complete: false, total: 2, done: 0, queued: 2 })
			expect(first.checks.open.map(item => [item.node, item.path, item.state, item.resource?.title])).toEqual([[rule, '/expression/formulas/next', 'queued', 'next 的說明。'], [other, '/expression/formulas/twice', 'queued', '用到 next。']])
			claims.open()
			expect((await h.semantic.validate(h.projectId, id, pm, { wait: true })).checks).toMatchObject({ complete: true })
			// 只改說明：定義沒變，用已經有的結果，反例照列。
			const reworded = await h.semantic.write(h.projectId, id, { operations: [{ op: 'update', id: rule, data: { parent: feature, ...counted('next', '9'), statement: '換一種說法。' } }], expectedRevisions: { [rule]: first.resources.find(item => item.id === rule)!.revision } }, pm)
			expect(outOfRange(reworded)).toEqual(['/expression/formulas/next'])
			expect(reworded.checks).toEqual({ complete: true, total: 1, done: 1, running: 0, queued: 0, unavailable: 0, skipped: 0, open: [] })
			// 改了公式：讀到它的另一條 Rule 沒有寫到，它的主張也要重算。
			const held = holdClaims()
			await h.semantic.validate(h.projectId, id, pm)
			held.release()
			await vi.waitFor(async () => expect((await h.semantic.validate(h.projectId, id, pm)).checks.complete).toBe(true), { timeout: 20_000 })
			const changed = await h.semantic.write(h.projectId, id, { operations: [{ op: 'update', id: rule, data: { parent: feature, ...counted('next', '10') } }], expectedRevisions: { [rule]: reworded.resources[0]!.revision } }, pm)
			expect(changed.checks).toMatchObject({ complete: false, total: 2 })
			expect(changed.checks.open.map(item => item.node)).toEqual([rule, other])
			// 不相干的寫入：兩邊讀到的內容相同，沒有影響到任何主張。
			const unrelated = await h.semantic.write(h.projectId, id, { operations: [{ op: 'create', kind: 'feature', data: { title: 'G', summary: 'S' } }] }, pm)
			expect(unrelated.checks).toEqual({ complete: true, total: 0, done: 0, running: 0, queued: 0, unavailable: 0, skipped: 0, open: [] })
			held.open()
		}
		finally {
			claims.open()
			useSlicedClaims()
		}
	})

	it('counts the claims a write affects also where claims are computed on the spot, instead of saying there are none (D499)', async () => {
		const { h, pm, id, feature } = await claimHarness()
		setClaimExecutor(undefined)
		try {
			const written = await h.semantic.write(h.projectId, id, { operations: [{ op: 'create', kind: 'rule', data: { parent: feature, ...counted('next', '9') } }] }, pm)
			expect(outOfRange(written)).toEqual(['/expression/formulas/next'])
			expect(written.checks).toEqual({ complete: true, total: 1, done: 1, running: 0, queued: 0, unavailable: 0, skipped: 0, open: [] })
			expect((await h.semantic.validate(h.projectId, id, pm)).checks).toEqual(written.checks)
		}
		finally { useSlicedClaims() }
	})

	it('says it does not know, and keeps the write, when the claims it affects cannot be worked out (D499)', async () => {
		const { h, pm, id, feature } = await claimHarness()
		const semantic = createSemanticService({ changeSets: () => ({ ...h.service, compareIndexes: async () => { throw new Error('git failed') } }) })
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			const written = await semantic.write(h.projectId, id, { operations: [{ op: 'create', kind: 'rule', data: { parent: feature, ...counted('next', '9') } }] }, pm)
			expect(written).toMatchObject({ written: true, checks: { complete: false } })
		}
		finally { warn.mockRestore() }
	})

	it('reads a Rule at once, says that its claims are still being checked, holds no lock, and shows them on a later read (D499)', async () => {
		const { h, pm, id, feature, free } = await claimHarness()
		const { aliases } = await h.semantic.write(h.projectId, id, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: feature, ...counted('next', '9') } }] }, pm)
		const rule = aliases['tmp:r']!
		for (const read of [() => h.semantic.node(h.projectId, id, rule, pm), () => h.semantic.nodeByKey(h.projectId, id, 'next', pm)]) {
			const claims = holdClaims()
			try {
				const first = await read()
				expect(first.definitions!.map(item => [item.key, item.checksPending, item.checks])).toEqual([['next', true, undefined]])
				await free()
				// 讀了就在背景算，下一次讀有結果。
				expect(claims.waiting()).toHaveLength(1)
				claims.open()
				await vi.waitFor(async () => expect((await read()).definitions!.map(item => [item.key, item.checksPending, item.checks?.map(check => check.status)])).toEqual([['next', undefined, ['counterexample', 'counterexample']]]), { timeout: 20_000 })
			}
			finally {
				claims.open()
				useSlicedClaims()
			}
		}
	})

	it('keeps nothing in the background for a change set that was closed while it was read (D499)', async () => {
		const { h, pm, id, feature } = await claimHarness()
		const { aliases } = await h.semantic.write(h.projectId, id, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: feature, ...counted('next', '9') } }] }, pm)
		const semantic = createSemanticService({ changeSets: () => ({ ...h.service, read: async (...given: Parameters<typeof h.service.read>) => {
			const found = await h.service.read(...given)
			await h.service.abandon(h.projectId, id, pm)
			return found
		} } as typeof h.service) })
		const claims = holdClaims()
		try {
			expect((await semantic.node(h.projectId, id, aliases['tmp:r']!, pm)).definitions![0]!.checksPending).toBe(true)
			expect([claims.waiting(), claimOwners()]).toEqual([[], []])
		}
		finally {
			claims.open()
			useSlicedClaims()
		}
	})

	it('keeps nothing in the background for a version that was written over while it was read, and reads it even when that cannot be told (D499)', async () => {
		const { h, pm, id, feature } = await claimHarness()
		const { aliases } = await h.semantic.write(h.projectId, id, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: feature, ...counted('next', '9') } }] }, pm)
		const reading = (after: () => Promise<unknown>, view = h.service.view) => createSemanticService({ changeSets: () => ({ ...h.service, view, read: async (...given: Parameters<typeof h.service.read>) => {
			const found = await h.service.read(...given)
			await after()
			return found
		} } as typeof h.service) })
		const claims = holdClaims()
		try {
			const written = reading(() => h.semantic.write(h.projectId, id, { operations: [{ op: 'create', kind: 'feature', data: { title: 'G', summary: 'S' } }] }, pm))
			expect((await written.node(h.projectId, id, aliases['tmp:r']!, pm)).definitions![0]!.checksPending).toBe(true)
			expect([claims.waiting(), claimOwners()]).toEqual([[], []])
			const unknown = reading(async () => {}, async () => { throw new Error('the database is away') })
			expect((await unknown.node(h.projectId, id, aliases['tmp:r']!, pm)).definitions![0]!.checksPending).toBe(true)
			expect([claims.waiting(), claimOwners()]).toEqual([[], []])
			// 還是現在的內容：留著算。
			await reading(async () => {}).node(h.projectId, id, aliases['tmp:r']!, pm)
			expect(claims.waiting()).toHaveLength(1)
		}
		finally {
			claims.open()
			useSlicedClaims()
		}
	})

	it('does not call the checks complete when only the diagnostics of the write miss a claim (D499)', async () => {
		const { h, pm, id, feature } = await claimHarness()
		const claims = holdClaims()
		try {
			const first = await h.semantic.write(h.projectId, id, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: feature, ...counted('next', '9') } }] }, pm)
			const rule = first.aliases['tmp:r']!
			await h.semantic.validate(h.projectId, id, pm)
			claims.release()
			await vi.waitFor(async () => expect((await h.semantic.validate(h.projectId, id, pm)).checks.complete).toBe(true), { timeout: 20_000 })
			// 影響到的主張和診斷是分開看的。這裡讓前者看到寫入之前的內容（都有結果），後者看到寫入之後的（還沒有）。
			const semantic = createSemanticService({ changeSets: () => ({ ...h.service, compareIndexes: async (...given: Parameters<typeof h.service.compareIndexes>) => {
				const found = await h.service.compareIndexes(...given)
				return found.since ? { ...found, since: { ...found.since, head: found.since.base } } : found
			} }) })
			const changed = await semantic.write(h.projectId, id, { operations: [{ op: 'update', id: rule, data: { parent: feature, ...counted('next', '8') } }], expectedRevisions: { [rule]: first.resources[0]!.revision } }, pm)
			expect(changed.validation.map(item => item.code)).not.toContain('formula.result_out_of_range')
			expect(changed.checks).toMatchObject({ complete: false, open: [{ node: rule }] })
		}
		finally {
			claims.open()
			useSlicedClaims()
		}
	})

	it('leaves the source of a branch read before it checks the claims (D499)', async () => {
		const { h, pm, id, feature } = await claimHarness()
		const { aliases } = await h.semantic.write(h.projectId, id, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: feature, ...counted('next', '9') } }] }, pm)
		// 分支的讀取在 git 鎖和 Git session 裡執行 `run`（`branch-reader.ts`）：這裡記下還在不在裡面。
		let inside = 0
		const branches = { read: async <T>(project: string, _branch: string, actor: ProjectActor, run: (reader: ContentReader) => Promise<T>) => h.service.read(project, id, actor, async (reader) => {
			inside++
			try { return await run(reader) }
			finally { inside-- }
		}) }
		const semantic = createSemanticService({ changeSets: () => h.service, branches: () => branches })
		const seen: number[] = []
		setClaimExecutor(async (job) => {
			seen.push(inside)
			return claimInSlice(job)
		})
		try {
			expect((await semantic.node(h.projectId, { branch: 'main' }, aliases['tmp:r']!, pm)).definitions![0]!.checksPending).toBe(true)
			await vi.waitFor(() => expect(seen).toHaveLength(1))
		}
		finally { useSlicedClaims() }
		expect(seen).toEqual([0])
	})

	it('reads a Rule and a Scenario when the claims have no result, and says so (D499)', async () => {
		const { h, pm, id, feature } = await claimHarness()
		const { aliases } = await h.semantic.write(h.projectId, id, { operations: [
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: feature, ...counted('next', '9'), expression: { ...counted('next', '9').expression, properties: { small: { holds: { op: 'lte', args: [{ noun: 'count' }, { literal: { type: 'integer', value: '9' } }] } } } } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '算', when: ['算'], then: ['看到'], demonstrates: ['tmp:r'], examples: { inputs: ['count'], expects: ['next'], rows: [{ title: '五', source: 'requirement', values: { count: '5' }, expect: { next: '6' } }] } } },
		] }, pm)
		setClaimExecutor(async () => { throw new ClaimRunError('the check worker stopped') })
		try {
			// 第一次讀在背景要，死掉之後的讀才知道沒有結果。
			const rule = await vi.waitFor(async () => {
				const found = await h.semantic.node(h.projectId, id, aliases['tmp:r']!, pm)
				expect(found.definitions![0]!.checksPending).toBeUndefined()
				return found
			}, { timeout: 20_000 })
			for (const item of [...rule.definitions!, ...rule.properties!]) {
				expect(item.checksUnavailable).toBe(true)
				expect([item.checks, item.checksSkipped, item.checksPending]).toEqual([undefined, undefined, undefined])
			}
			expect(rule.definitions![0]).toMatchObject({ key: 'next', text: expect.any(String) })
			// 邊界覆蓋不用等證明，照樣有；只有建議的例子列標沒有結果。
			await vi.waitFor(async () => {
				const scenario = await h.semantic.node(h.projectId, id, aliases['tmp:s']!, pm)
				expect(scenario).toMatchObject({ examples: expect.anything(), boundaries: [{ rule: { id: aliases['tmp:r'] }, boundaries: { domainEnds: { covered: 0 } } }] })
				const findings = scenario.boundaries![0]!.findings
				expect(findings.length).toBeGreaterThan(0)
				expect(findings.map(item => [item.suggestionsUnavailable, item.suggestions])).toEqual(findings.map(() => [true, undefined]))
			}, { timeout: 20_000 })
		}
		finally { useSlicedClaims() }
		await vi.waitFor(async () => {
			const again = await h.semantic.node(h.projectId, id, aliases['tmp:r']!, pm)
			expect(again.definitions![0]!.checksUnavailable).toBeUndefined()
			expect(again.definitions![0]!.checks).toHaveLength(2)
			const findings = (await h.semantic.node(h.projectId, id, aliases['tmp:s']!, pm)).boundaries![0]!.findings
			expect(findings.some(item => item.suggestionsPending || item.suggestionsUnavailable)).toBe(false)
			expect(findings.some(item => (item.suggestions?.length ?? 0) > 0)).toBe(true)
		}, { timeout: 20_000 })
	})
})
