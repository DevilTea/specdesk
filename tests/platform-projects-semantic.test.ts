import { randomBytes } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { generateUuidV7 } from '../src/domain/uuid-v7'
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
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { createApprovalService } from '../src/server/projects/approvals'
import { createChangeSetService } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { projectDataLayout } from '../src/server/projects/layout'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, createG0Project } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P1-01，docs/plan/phase-1.md）：「寫到語意節點的變更集算 `semantic` 分類」。照 22 §1.1、§2.1（D130、D178、D124）：
// 寫入的權限照實際寫到的資源判斷（`semantic.write`），作者記成 `semantic`，核准規則要 `semantic` 分類的核准。內容檢查不通過的
// 寫入整個不算（11 §2、D250）。產品的儲存引擎不登記任何測試用的集合，用的是伺服器 runtime 真正登記的語意集合。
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
	async function harness() {
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const admin = await account()
		const remote = await createBareRepository({ prepare: async workTree => { await writeCurrentWorkspace(join(workTree, '.specdesk')) } })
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
			await service.close()
			await registry.close()
		})
		const roleId = async (template: string) => (await projects.listRoles(g0.projectId, CLI)).find(role => role.template === template)!.id
		const member = async (template: string): Promise<Account> => {
			const actor = await account()
			await projects.addMember(g0.projectId, { accountId: actor.accountId, roleIds: [await roleId(template)] }, CLI)
			return actor
		}
		return { ...g0, home, admin, service, approvals, roleId, member }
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
				const feature = await createSemanticNode(engine, 'feature', { title: '變更集', summary: '開、寫、merge', rules: [{ statement: '標題必填' }] })
				await createSemanticNode(engine, 'story', { title: '撰寫規格', actor: 'PM', goal: '寫下需求', value: '共同的依據', motivates: [feature.id] })
				await createSemanticNode(engine, 'scenario', { title: '開變更集', steps: [{ keyword: 'when', text: '開一個變更集' }, { keyword: 'then', text: '看到它' }], demonstrates: [feature.data.rules[0]!.id] })
				return feature.id
			},
		})
		expect(written.written).toBe(true)
		const detail = await h.service.get(h.projectId, opened.id, pm)
		expect(detail.changedPaths.map(path => path.replace(/[0-9a-f-]{36}\.json$/u, '<id>.json')).sort()).toEqual(['semantic/features/<id>.json', 'semantic/scenarios/<id>.json', 'semantic/stories/<id>.json'])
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
			run: engine => createSemanticNode(engine, 'feature', { title: 'F', summary: 'S', rules: [] }),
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
				await createSemanticNode(engine, 'feature', { title: 'F', summary: 'S', rules: [] })
				await createSemanticNode(engine, 'scenario', { title: 'S', steps: [{ keyword: 'then', text: 'a' }, { keyword: 'when', text: 'b' }], demonstrates: [generateUuidV7()] })
			},
		}))
		expect(error).toBeInstanceOf(SemanticValidationError)
		expect((error as SemanticValidationError).diagnostics.map(item => item.code)).toContain('semantic.step_order')
		const detail = await h.service.get(h.projectId, opened.id, pm)
		expect(detail).toMatchObject({ writeSequence: 0, changedPaths: [], authors: [] })
	})
})
