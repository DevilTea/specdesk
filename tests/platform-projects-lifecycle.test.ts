import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { listAudit } from '../src/platform/accounts/audit'
import { AccountService } from '../src/platform/accounts/service'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { SecretKeyring } from '../src/platform/secret-key'
import type { ProjectContextExtension } from '../src/server/projects/context'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { projectDataLayout } from '../src/server/projects/layout'
import { createProjectLifecycle, type ProjectLifecycleHooks } from '../src/server/projects/lifecycle'
import { createProjectRuntimeRegistry, type ProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createProjectWriteGate, type ProjectWriteGate } from '../src/server/projects/write-gate'
import { deleteProjectRepositoryRows, ProjectRepositoryStore, RepositoryError } from '../src/platform/repositories/store'
import { createG0Project, type BareRepository } from './support/g0'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { makeDirectoryOutsideGit } from './support/git'
import { deferred } from './support/storage-project'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據：29 §7（封存唯讀、可以解除；刪除只限已封存的專案和平台管理員、要輸入名稱、刪除資料庫裡的專案資料、資料
// 目錄和認證，盡量刪除遠端備份 ref、刪不掉就列出來；兩者都記進平台 audit log）、D136、D185（封存的順序：停止 merge →
// 等佇列清空 → 歸檔 merge，失敗時照常封存並告知 → 設成唯讀）、29 §8（已刪除：端點消失）；P0-08 的 `registry.unload`
// 是刪目錄之前的屏障。SQLite 和 PostgreSQL 跑同一份。

describe.each(TEST_DATABASE_KINDS)('archiving and deleting a project on the server on %s', (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let base: string
	let repositories: ProjectRepositoryStore
	const registries: ProjectRuntimeRegistry[] = []
	const remotes: BareRepository[] = []

	beforeAll(async () => {
		target = await createTestDatabase(kind)
		database = await target.open()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		accounts = new AccountService({ db: database.db, signer: SecretKeyring.fromKeys(randomBytes(32)).sessions, policy: { passwordMinLength: 12, signInRateLimit: { maxAttempts: 10, windowSeconds: 60 } } })
		projects = new ProjectService({ db: database.db, policy: { projectCreators: 'admins' } })
		repositories = new ProjectRepositoryStore({ db: database.db, cipher: SecretKeyring.fromKeys(randomBytes(32)).gitCredentials })
		base = await makeDirectoryOutsideGit('specdesk-lifecycle-')
	})

	afterEach(async () => {
		await Promise.all(registries.splice(0).map(registry => registry.close()))
		await Promise.all(remotes.splice(0).map(remote => remote.dispose()))
	})

	afterAll(async () => {
		await target.dispose()
		await rm(base, { recursive: true, force: true })
	})

	async function admin(): Promise<ProjectActor> {
		const created = await accounts.createAccount({ username: `a-${randomBytes(4).toString('hex')}`, admin: true }, { kind: 'system' })
		return { kind: 'account', accountId: created.account.id }
	}

	/** 一個完成 G0 的專案（本機 bare repo 的 `.specdesk/`，clone 在資料目錄裡），runtime 從資料庫查它。 */
	async function setup(options: Readonly<{ hooks?: ProjectLifecycleHooks; extensions?: readonly ProjectContextExtension[]; removeDirectory?: (path: string) => Promise<void>; writeGate?: ProjectWriteGate; wrapProjects?: (service: ProjectService) => ProjectService }> = {}) {
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		const actor = await admin()
		const g0 = await createG0Project({ projects, repositories }, {
			dataDirectory: home,
			name: 'Lifecycle',
			adminAccountId: actor.kind === 'account' ? actor.accountId : '',
			prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')),
		})
		remotes.push(g0.remote)
		const project = (await projects.findProject(g0.projectId))!
		const registry = createProjectRuntimeRegistry({ dataDirectory: home, lookup: createDatabaseProjectLookup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: home }), ...(options.extensions ? { extensions: options.extensions } : {}) })
		registries.push(registry)
		const service = options.wrapProjects ? options.wrapProjects(projects) : projects
		const lifecycle = createProjectLifecycle({ projects: async () => service, registry, dataDirectory: home, hooks: { deleteTables: [deleteProjectRepositoryRows], ...options.hooks }, ...(options.removeDirectory ? { removeDirectory: options.removeDirectory } : {}), ...(options.writeGate ? { writeGate: options.writeGate } : {}) })
		return { project, registry, lifecycle, actor, home, remote: g0.remote, layout: projectDataLayout(home, project.id) }
	}

	it('archives in the D185 order, read-only afterwards, and unarchives', async () => {
		const order: string[] = []
		const ref: { lifecycle?: ReturnType<typeof createProjectLifecycle> } = {}
		let projectId = ''
		const hooks: ProjectLifecycleHooks = {
			stopMerges: () => { order.push('stopMerges') },
			drainMergeQueue: async () => { order.push(`drain:${ref.lifecycle!.mergesStopped(projectId) ? 'merges stopped' : 'merges running'}`) },
			archiveFinalizedThreads: async () => {
				order.push(`archiveMerge:${(await projects.projectState(projectId))!.archived ? 'archived' : 'writable'}`)
				return { unarchived: [] }
			},
			stopFetch: async () => { order.push(`stopFetch:${(await projects.projectState(projectId))!.archived ? 'archived' : 'writable'}`) },
			resumeMerges: () => { order.push('resumeMerges') },
			resumeFetch: () => { order.push('resumeFetch') },
		}
		const unloads: string[] = []
		const { project, registry, lifecycle, actor } = await setup({ hooks, extensions: [{ name: 'probe', open: async () => () => { unloads.push('teardown') } }] })
		ref.lifecycle = lifecycle
		projectId = project.id
		await registry.open(project.id)
		const outcome = await lifecycle.archive(project.slug, actor)
		expect(order).toEqual(['stopMerges', 'drain:merges stopped', 'archiveMerge:writable', 'stopFetch:archived'])
		expect(unloads).toEqual(['teardown'])
		expect(outcome).toMatchObject({ project: { archived: true }, unarchivedThreads: [], archiveMergeError: null })
		expect(lifecycle.mergesStopped(project.id)).toBe(false)
		// 封存的專案照樣能讀：runtime 重新開啟。
		expect((await registry.open(project.id)).projectId).toBe(project.id)
		expect((await listAudit(database.db, { projectId: project.id }))[0]).toMatchObject({ action: 'project.archived', details: { unarchivedThreads: [], archiveMergeError: null } })
		expect(await lifecycle.unarchive(project.slug, actor)).toMatchObject({ archived: false })
		// 解除封存時恢復封存成功時停下的 merge（commit 之後不恢復），再恢復 fetch：同一個程序不必重新啟動就能 merge。
		expect(order.slice(-2)).toEqual(['resumeMerges', 'resumeFetch'])
	})

	it('still archives when the archive merge fails, and says which threads stayed in the database (D185)', async () => {
		const { project, lifecycle, actor } = await setup({ hooks: { archiveFinalizedThreads: async () => { throw new Error('authentication failed') } } })
		const outcome = await lifecycle.archive(project.slug, actor)
		// 沒有錯誤代碼的錯誤只記成 unexpected_error：訊息可能帶 git 的原始輸出（D205），只寫進伺服器的 log。
		expect(outcome).toMatchObject({ project: { archived: true }, archiveMergeError: 'unexpected_error' })
		expect((await listAudit(database.db, { projectId: project.id }))[0]).toMatchObject({ action: 'project.archived', details: { archiveMergeError: 'unexpected_error' } })
	})

	it('records only the code and the failure class of a failed archive merge, never the raw git output (D205, P0-16)', async () => {
		const raw = 'fatal: unable to access https://git.internal.example:8443/team/spec.git/: Could not resolve host 10.0.0.7'
		const failure = new RepositoryError('repository.write_failed', 'The remote refused the push.', { failure: 'auth', detail: raw })
		const { project, lifecycle, actor } = await setup({ hooks: { archiveFinalizedThreads: async () => { throw failure } } })
		const outcome = await lifecycle.archive(project.slug, actor)
		expect(outcome.archiveMergeError).toBe('repository.write_failed (auth)')
		const event = (await listAudit(database.db, { projectId: project.id }))[0]
		expect(event).toMatchObject({ action: 'project.archived', details: { archiveMergeError: 'repository.write_failed (auth)' } })
		expect(JSON.stringify([outcome, event])).not.toMatch(/git\.internal|10\.0\.0\.7|fatal:/u)
	})

	it('refuses an unfit delete before the write gate: it neither waits behind writes nor blocks them', async () => {
		const gate = createProjectWriteGate()
		const { project, lifecycle, actor } = await setup({ writeGate: gate })
		const created = await accounts.createAccount({ username: `u-${randomBytes(4).toString('hex')}` }, { kind: 'system' })
		const user: ProjectActor = { kind: 'account', accountId: created.account.id }
		await lifecycle.archive(project.slug, actor)
		// 一個進行中的寫入佔著共享區段。
		const writing = deferred()
		const write = gate.shared(project.id, () => writing.promise)
		const within = <T>(promise: Promise<T>) => Promise.race([promise.then(() => 'settled', () => 'settled'), new Promise(resolve => setTimeout(() => resolve('waiting'), 200))])
		// 不是平台管理員、名稱不符：都不排在寫入後面，馬上被拒絕。
		const notAdmin = lifecycle.delete(project.slug, { confirmName: 'Lifecycle' }, user)
		expect(await within(notAdmin)).toBe('settled')
		await expect(notAdmin).rejects.toMatchObject({ code: 'platform.admin_required' })
		const wrongName = lifecycle.delete(project.slug, { confirmName: 'nope' }, actor)
		expect(await within(wrongName)).toBe('settled')
		await expect(wrongName).rejects.toMatchObject({ code: 'project.name_mismatch' })
		// 也沒有擋住之後的寫入。
		expect(await within(gate.shared(project.id, async () => 'written'))).toBe('settled')
		writing.resolve()
		await write
		expect(await projects.projectState(project.id)).toMatchObject({ deleted: false })
	})

	it('stops nothing when the caller may not archive, and resumes merges when archiving fails', async () => {
		const stopped: string[] = []
		const { project, lifecycle } = await setup({ hooks: { stopMerges: () => { stopped.push('stop') }, resumeMerges: () => { stopped.push('resume') }, drainMergeQueue: async () => { throw new Error('queue stuck') } } })
		const created = await accounts.createAccount({ username: `u-${randomBytes(4).toString('hex')}` }, { kind: 'system' })
		// 不是成員：和專案不存在一樣。
		await expect(lifecycle.archive(project.slug, { kind: 'account', accountId: created.account.id })).rejects.toMatchObject({ code: 'project.not_found' })
		expect(stopped).toEqual([])
		const actor = await admin()
		await expect(lifecycle.archive(project.slug, actor)).rejects.toThrow('queue stuck')
		expect(stopped).toEqual(['stop', 'resume'])
		expect((await projects.projectState(project.id))!.archived).toBe(false)
		expect(lifecycle.mergesStopped(project.id)).toBe(false)
	})

	it('runs one archive at a time per project, keeping merges stopped until the first one finishes', async () => {
		const drained = deferred()
		const calls: string[] = []
		const { project, lifecycle, actor } = await setup({ hooks: {
			stopMerges: () => { calls.push('stop') },
			resumeMerges: () => { calls.push('resume') },
			drainMergeQueue: async () => { calls.push('drain'); await drained.promise },
		} })
		const first = lifecycle.archive(project.slug, actor)
		const second = lifecycle.archive(project.slug, actor)
		await new Promise(resolve => setTimeout(resolve, 30))
		expect(lifecycle.mergesStopped(project.id)).toBe(true)
		drained.resolve()
		await expect(first).resolves.toMatchObject({ project: { archived: true } })
		// 後到的封存在前一個結束之後才檢查：已經封存，什麼都不停、也不恢復 merge。
		await expect(second).rejects.toMatchObject({ code: 'project.archived' })
		expect(calls).toEqual(['stop', 'drain'])
		expect(lifecycle.mergesStopped(project.id)).toBe(false)
	})

	it('runs an unarchive only after the archive that is still stopping fetching has finished (D185)', async () => {
		const order: string[] = []
		const entered = deferred()
		const release = deferred()
		const { project, lifecycle, actor } = await setup({
			hooks: {
				stopMerges: () => { order.push('stopMerges') },
				resumeMerges: () => { order.push('resumeMerges') },
				stopFetch: async () => {
					order.push('stopFetch')
					entered.resolve()
					await release.promise
					order.push('stopFetch:done')
				},
				resumeFetch: () => { order.push('resumeFetch') },
			},
			// 記下解除封存寫進資料庫的時間點。
			wrapProjects: service => new Proxy(service, { get(target, key) {
				if (key === 'unarchive') return (...args: Parameters<ProjectService['unarchive']>) => {
					order.push('unarchive')
					return target.unarchive(...args)
				}
				const value: unknown = Reflect.get(target, key, target)
				return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
			} }),
		})
		const archiving = lifecycle.archive(project.slug, actor)
		// 封存已經 commit，停在 commit 之後的 stopFetch。
		await entered.promise
		const unarchiving = lifecycle.unarchive(project.slug, actor)
		// 只讓微任務跑完（不等時間）：沒有排在封存後面的話，解除封存這時已經呼叫 ProjectService.unarchive。
		for (let tick = 0; tick < 20; tick++) await Promise.resolve()
		release.resolve()
		await archiving
		expect(await unarchiving).toMatchObject({ archived: false })
		expect(order).toEqual(['stopMerges', 'stopFetch', 'stopFetch:done', 'unarchive', 'resumeMerges', 'resumeFetch'])
	})

	it('resumes merges on unarchive only for an archive done in this process, not after a restart while archived (D185)', async () => {
		const calls: string[] = []
		const hooks: ProjectLifecycleHooks = { stopMerges: () => { calls.push('stop') }, resumeMerges: () => { calls.push('resume') } }
		const { project, registry, home, lifecycle, actor } = await setup({ hooks })
		await lifecycle.archive(project.slug, actor)
		expect(calls).toEqual(['stop'])
		// 重新啟動：新的 lifecycle（程序裡沒有記錄），新的 merge 服務本來就沒有停，解除封存不恢復。
		const restarted = createProjectLifecycle({ projects: async () => projects, registry, dataDirectory: home, hooks })
		await restarted.unarchive(project.slug, actor)
		expect(calls).toEqual(['stop'])
		// 同一個程序裡封存、解除封存：恢復一次。
		await restarted.archive(project.slug, actor)
		await restarted.unarchive(project.slug, actor)
		expect(calls).toEqual(['stop', 'stop', 'resume'])
	})

	it('keeps merges stopped and still stops fetching when the unload fails after the project is archived', async () => {
		const calls: string[] = []
		let failTeardown = false
		const { project, registry, lifecycle, actor } = await setup({
			hooks: { resumeMerges: () => { calls.push('resume') }, stopFetch: () => { calls.push('stopFetch') } },
			extensions: [{ name: 'broken-teardown', open: async () => () => { if (failTeardown) throw new Error('teardown failed') } }],
		})
		await registry.open(project.id)
		failTeardown = true
		await expect(lifecycle.archive(project.slug, actor)).rejects.toThrow('teardown failed')
		expect((await projects.projectState(project.id))!.archived).toBe(true)
		expect(calls).toEqual(['stopFetch'])
	})

	it('deletes an archived project: backup refs, then the unload barrier, then the data directory, then the database rows', async () => {
		const teardown = deferred()
		let gated = false
		const order: string[] = []
		const { project, registry, lifecycle, actor, layout, remote } = await setup({
			hooks: { deleteRemoteBackups: async () => { order.push('backups'); return { remaining: ['refs/specdesk/change-sets/0193'] } } },
			extensions: [{ name: 'slow-teardown', open: async () => async () => {
				if (!gated) return
				order.push('teardown started')
				await teardown.promise
				order.push('teardown done')
			} }],
			removeDirectory: async (path) => {
				order.push(`remove:${(await projects.projectState(project.id))!.deleted ? 'deleting' : 'live'}`)
				await rm(path, { recursive: true, force: true })
			},
		})
		await registry.open(project.id)
		expect(existsSync(layout.root)).toBe(true)
		await expect(lifecycle.delete(project.slug, { confirmName: 'Lifecycle' }, actor)).rejects.toMatchObject({ code: 'project.not_archived' })
		await lifecycle.archive(project.slug, actor)
		await registry.open(project.id)
		await expect(lifecycle.delete(project.slug, { confirmName: 'lifecycle' }, actor)).rejects.toMatchObject({ code: 'project.name_mismatch' })
		gated = true
		const deleting = lifecycle.delete(project.slug, { confirmName: 'Lifecycle' }, actor)
		await new Promise(resolve => setTimeout(resolve, 50))
		// 屏障：context 的 teardown 還沒結束，目錄還在。
		expect(order).toEqual(['backups', 'teardown started'])
		expect(existsSync(layout.root)).toBe(true)
		teardown.resolve()
		const outcome = await deleting
		expect(order).toEqual(['backups', 'teardown started', 'teardown done', 'remove:deleting'])
		expect(outcome).toEqual({ project: { id: project.id, slug: project.slug, name: 'Lifecycle' }, remainingBackupRefs: ['refs/specdesk/change-sets/0193'] })
		expect(existsSync(layout.root)).toBe(false)
		// 遠端的規格 repo 完全不動（29 §7）。
		expect(existsSync(remote.path)).toBe(true)
		expect(await projects.projectState(project.id)).toBeUndefined()
		await expect(registry.open(project.id)).rejects.toMatchObject({ code: 'project.not_found' })
		expect((await listAudit(database.db, { projectId: project.id }))[0]).toMatchObject({ action: 'project.deleted', details: { remainingBackupRefs: ['refs/specdesk/change-sets/0193'] } })
	})

	it('leaves a project being deleted when removing its directory fails, and deletes it on the next try', async () => {
		let failures = 1
		const { project, lifecycle, actor, layout, registry } = await setup({
			removeDirectory: async (path) => {
				if (failures-- > 0) throw new Error('EBUSY')
				await rm(path, { recursive: true, force: true })
			},
		})
		await registry.open(project.id)
		await lifecycle.archive(project.slug, actor)
		await expect(lifecycle.delete(project.slug, { confirmName: 'Lifecycle' }, actor)).rejects.toThrow('EBUSY')
		expect(await projects.projectState(project.id)).toMatchObject({ deleted: true })
		// 端點已經消失：runtime 不再開啟它。
		await expect(registry.open(project.id)).rejects.toMatchObject({ code: 'project.not_found' })
		await lifecycle.delete(project.id, { confirmName: 'Lifecycle' }, actor)
		expect(await projects.projectState(project.id)).toBeUndefined()
		expect(existsSync(layout.root)).toBe(false)
	})

	it('deletes the project when the remote backup refs cannot be deleted, recording only the code and the failure class (29 §7, D205)', async () => {
		const raw = 'fatal: unable to access https://git.internal.example:8443/team/spec.git/: Could not resolve host 10.0.0.7'
		const { project, lifecycle, actor } = await setup({ hooks: { deleteRemoteBackups: async () => { throw new RepositoryError('repository.write_failed', 'The remote refused the push.', { failure: 'network', detail: raw }) } } })
		await lifecycle.archive(project.slug, actor)
		const outcome = await lifecycle.delete(project.slug, { confirmName: 'Lifecycle' }, actor)
		expect(outcome.remainingBackupRefs).toEqual(['(could not list or delete the backup refs: repository.write_failed (network))'])
		const event = (await listAudit(database.db, { projectId: project.id }))[0]
		expect(event).toMatchObject({ action: 'project.deleted', details: { remainingBackupRefs: outcome.remainingBackupRefs } })
		expect(JSON.stringify([outcome, event])).not.toMatch(/git\.internal|10\.0\.0\.7|fatal:/u)
	})
})
