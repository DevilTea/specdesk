import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { FileNativePersistence } from '../src/persistence/file-native'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../src/product/workspace-schema'
import type { ProjectContext, ProjectContextExtension } from '../src/server/projects/context'
import { projectDataLayout } from '../src/server/projects/layout'
import type { ProjectLookup, ProjectRuntimeRecord } from '../src/server/projects/lookup'
import { createProjectRuntimeRegistry, type ProjectRuntimeRegistry } from '../src/server/projects/registry'
import { transitionalProject, transitionalProjectId } from '../src/server/projects/transitional'
import { commitAll, initGit, makeDirectoryOutsideGit } from './support/git'
import { deferred } from './support/storage-project'
import { writeCurrentWorkspace } from './support/workspace-layout'

/**
 * 以專案為單位的 runtime（P0-08；29 §1「資料目錄底下，每個專案一個子目錄」、D134、D115、D191）：
 *
 * - 兩個專案同時運作、互不影響（P0-08 的驗收）：各自的資料子目錄和狀態目錄，一個專案的鎖不擋另一個；
 * - 程序啟動後，主要 worktree 的 `recover()` 在任何使用之前執行，而且等實例守衛完成才開始；
 * - 登記表第一次用到才開啟、之後共用；封存或刪除的 hook（`unload`）；
 * - 過渡期的專案（選定的 Workspace）。
 */

const cleanup: string[] = []
const registries: ProjectRuntimeRegistry[] = []

afterEach(async () => {
	await Promise.all(registries.splice(0).map(registry => registry.close()))
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function makeBase(): Promise<string> {
	const base = await makeDirectoryOutsideGit('specdesk-runtime-')
	cleanup.push(base)
	return base
}

/** 一個 Git repo，`.specdesk/` 是目前 schema 的 Workspace（已 commit）。 */
async function makeRepo(base: string, name: string): Promise<string> {
	const repo = join(base, name)
	await mkdir(repo, { recursive: true })
	initGit(repo)
	await writeCurrentWorkspace(join(repo, '.specdesk'))
	commitAll(repo, 'init')
	return repo
}

function lookupOf(records: readonly ProjectRuntimeRecord[], calls: string[] = []): ProjectLookup {
	return { find: async (id) => {
		calls.push(id)
		return records.find(record => record.id === id)
	} }
}

function registryFor(options: Parameters<typeof createProjectRuntimeRegistry>[0]): ProjectRuntimeRegistry {
	const registry = createProjectRuntimeRegistry(options)
	registries.push(registry)
	return registry
}

const record = (id: string, root: string): ProjectRuntimeRecord => ({ id, mainWorktree: { root, workspacePath: '.specdesk' } })

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
	return Promise.race([promise, new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), ms))])
}

describe('two projects side by side (P0-08 acceptance)', () => {
	it('gives each project its own data subdirectory and storage state, and a lock in one does not block the other', async () => {
		const base = await makeBase()
		const home = join(base, 'home')
		const alpha = await makeRepo(base, 'alpha')
		const beta = await makeRepo(base, 'beta')
		const registry = registryFor({ dataDirectory: home, serverInstanceId: 'server-1', lookup: lookupOf([record('alpha', alpha), record('beta', beta)]), engine: { lockWaitMilliseconds: 300 } })
		const [a, b] = await Promise.all([registry.open('alpha'), registry.open('beta')])

		expect(a.layout).toEqual(projectDataLayout(home, 'alpha'))
		expect(a.layout.root).toBe(join(home, 'projects', 'alpha'))
		expect(a.persistence.stateDirectory.startsWith(join(home, 'projects', 'alpha', 'storage'))).toBe(true)
		expect(b.persistence.stateDirectory.startsWith(join(home, 'projects', 'beta', 'storage'))).toBe(true)
		expect(a.persistence.root).toBe(join(alpha, '.specdesk'))
		expect(b.persistence.root).toBe(join(beta, '.specdesk'))
		// 每個專案各自的事件和租約，伺服器實例 ID 共用。
		expect(a.events).not.toBe(b.events)
		expect(a.leases).not.toBe(b.leases)
		expect(a.events.serverInstanceId).toBe('server-1')
		expect(b.events.serverInstanceId).toBe('server-1')

		const release = deferred()
		const entered = deferred()
		const holding = a.persistence.withLock(async () => {
			entered.resolve()
			await release.promise
		})
		await entered.promise
		try {
			// 同一個專案的鎖確實被持有（對照組）：等到上限就拒絕。
			await expect(a.persistence.withLock(async () => 'a')).rejects.toMatchObject({ code: 'persistence.lock_busy' })
			// 另一個專案照常取得鎖、讀寫。
			expect(await withTimeout(b.persistence.withLock(async () => 'b'), 2000)).toBe('b')
			const revision = await b.persistence.accessPresets.readRevision()
			const presets = await b.persistence.accessPresets.compareAndSwap({ key: 'access-presets', expectedRevision: revision!, resource: { presets: [] } })
			expect(presets.ok).toBe(true)
		}
		finally {
			release.resolve()
			await holding
		}
		// 寫入只落在 beta 的 Workspace。
		expect(JSON.parse(await readFile(join(beta, '.specdesk', 'access-presets.json'), 'utf8'))).toEqual({ presets: [] })
		expect(JSON.parse(await readFile(join(alpha, '.specdesk', 'access-presets.json'), 'utf8')).presets.length).toBeGreaterThan(0)
	})

	it('opens another worktree of the same project with the same data subdirectory (for P0-11)', async () => {
		const base = await makeBase()
		const home = join(base, 'home')
		const alpha = await makeRepo(base, 'alpha')
		const other = await makeRepo(base, 'alpha-change-set')
		const registry = registryFor({ dataDirectory: home, serverInstanceId: 's', lookup: lookupOf([record('alpha', alpha)]) })
		const context = await registry.open('alpha')
		const engine = context.openWorktreeEngine(other)
		expect(engine.stateDirectory.startsWith(join(home, 'projects', 'alpha', 'storage'))).toBe(true)
		expect(engine.stateDirectory).not.toBe(context.persistence.stateDirectory)
		expect(engine.workspacePath).toBe('.specdesk')
	})
})

/** 在 `engine` 的狀態目錄放一筆套用到一半的交易：`workspace.json` 已經被改掉，備份是原本的內容。 */
async function plantHalfAppliedTransaction(engine: FileNativePersistence): Promise<Readonly<{ manifest: string; original: string; transaction: string }>> {
	const manifest = join(engine.root, 'workspace.json')
	const original = await readFile(manifest, 'utf8')
	const transaction = join(engine.stateDirectory, 'transactions', '0190a000-0000-4000-8000-000000000001')
	await mkdir(join(transaction, 'backup'), { recursive: true })
	await writeFile(join(transaction, 'backup', 'workspace.json'), original)
	await writeFile(join(transaction, 'journal.json'), JSON.stringify({ format: 'specdesk-storage-journal/1', layout: 'v1', workspacePath: '.specdesk', entries: [{ path: 'workspace.json', existed: true }] }))
	await writeFile(join(transaction, 'APPLYING'), '')
	await writeFile(manifest, '{"half":"applied"}\n')
	return { manifest, original, transaction }
}

describe('startup recovery', () => {
	it('waits for the instance guard, then runs recover() before any extension or caller sees the project', async () => {
		const base = await makeBase()
		const home = join(base, 'home')
		const alpha = await makeRepo(base, 'alpha')
		// 上一個程序崩潰留下的交易（狀態目錄和 worktree.json 已經存在）。
		const crashed = new FileNativePersistence({ worktreeRoot: alpha, workspacePath: '.specdesk', dataDirectory: projectDataLayout(home, 'alpha').root, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY })
		await crashed.recover()
		const { manifest, original, transaction } = await plantHalfAppliedTransaction(crashed)

		const guard = deferred()
		const seenByExtension: string[] = []
		const probe: ProjectContextExtension = { name: 'probe', open: async () => { seenByExtension.push(await readFile(manifest, 'utf8')) } }
		const registry = registryFor({ dataDirectory: home, serverInstanceId: 's', lookup: lookupOf([record('alpha', alpha)]), ready: guard.promise, extensions: [probe] })
		const opening = registry.open('alpha')
		await new Promise(resolve => setTimeout(resolve, 150))
		// 實例守衛完成之前什麼都不碰：交易還在，檔案還是套用到一半的樣子。
		expect(existsSync(transaction)).toBe(true)
		expect(await readFile(manifest, 'utf8')).toBe('{"half":"applied"}\n')
		expect(registry.peek('alpha')).toBeUndefined()

		guard.resolve()
		const context = await opening
		expect(context.startupRecovery).toMatchObject({ rolledBack: 1, changed: true })
		expect(await readFile(manifest, 'utf8')).toBe(original)
		expect(existsSync(transaction)).toBe(false)
		// 擴充（P0-11、P0-13 的 hook）看到的是復原之後的內容。
		expect(seenByExtension).toEqual([original])
		expect(registry.peek('alpha')).toBe(context)
	})

	it('fails the open, keeps nothing cached and closes the extensions already opened when an extension fails', async () => {
		const base = await makeBase()
		const alpha = await makeRepo(base, 'alpha')
		const closed: string[] = []
		let failNext = true
		const extensions: ProjectContextExtension[] = [
			{ name: 'first', open: async () => () => { closed.push('first') } },
			{ name: 'second', open: async () => { if (failNext) throw new Error('second failed') } },
		]
		const registry = registryFor({ dataDirectory: join(base, 'home'), serverInstanceId: 's', lookup: lookupOf([record('alpha', alpha)]), extensions })
		await expect(registry.open('alpha')).rejects.toThrow('second failed')
		expect(closed).toEqual(['first'])
		expect(registry.loaded()).toEqual([])
		failNext = false
		expect((await registry.open('alpha')).projectId).toBe('alpha')
	})
})

describe('the registry', () => {
	it('opens a project on first use, shares the context, and refuses an unknown or malformed project ID', async () => {
		const base = await makeBase()
		const alpha = await makeRepo(base, 'alpha')
		const calls: string[] = []
		const registry = registryFor({ dataDirectory: join(base, 'home'), serverInstanceId: 's', lookup: lookupOf([record('alpha', alpha)], calls) })
		expect(registry.loaded()).toEqual([])
		const [first, second] = await Promise.all([registry.open('alpha'), registry.open('alpha')])
		expect(first).toBe(second)
		expect(await registry.open('alpha')).toBe(first)
		expect(calls).toEqual(['alpha'])
		await expect(registry.open('missing')).rejects.toMatchObject({ code: 'project.not_found' })
		await expect(registry.open('../alpha')).rejects.toMatchObject({ code: 'project.not_found' })
		expect(calls).toEqual(['alpha', 'missing'])
	})

	it('unloads a project for archive or delete (P0-06): its context closes and the next open starts a new one', async () => {
		const base = await makeBase()
		const alpha = await makeRepo(base, 'alpha')
		const beta = await makeRepo(base, 'beta')
		const torn: string[] = []
		const tracker: ProjectContextExtension = { name: 'tracker', open: async (context: ProjectContext) => () => { torn.push(context.projectId) } }
		const registry = registryFor({ dataDirectory: join(base, 'home'), serverInstanceId: 's', lookup: lookupOf([record('alpha', alpha), record('beta', beta)]), extensions: [tracker] })
		const first = await registry.open('alpha')
		const otherProject = await registry.open('beta')
		await registry.unload('alpha')
		expect(torn).toEqual(['alpha'])
		expect(registry.peek('alpha')).toBeUndefined()
		expect(registry.peek('beta')).toBe(otherProject)
		const reopened = await registry.open('alpha')
		expect(reopened).not.toBe(first)
		await registry.close()
		expect(torn.sort()).toEqual(['alpha', 'alpha', 'beta'])
		await expect(registry.open('alpha')).rejects.toMatchObject({ code: 'project.runtime_closed' })
	})
})

describe('unload as a barrier (P0-06 deletes projects/<id>/ after it)', () => {
	it('waits for in-flight reads and writes, refuses new ones at once, and leaves the old context unusable', async () => {
		const base = await makeBase()
		const alpha = await makeRepo(base, 'alpha')
		const registry = registryFor({ dataDirectory: join(base, 'home'), serverInstanceId: 's', lookup: lookupOf([record('alpha', alpha)]) })
		const context = await registry.open('alpha')
		const release = deferred()
		const entered = deferred()
		let writeFinished = false
		const writing = context.persistence.withLock(async () => {
			entered.resolve()
			await release.promise
			writeFinished = true
		})
		await entered.promise

		let unloaded = false
		const unloading = registry.unload('alpha').then(() => { unloaded = true })
		await new Promise(resolve => setTimeout(resolve, 100))
		// 進行中的寫入還沒結束，unload 不能 resolve；新的讀寫已經被拒絕。
		expect(unloaded).toBe(false)
		await expect(context.persistence.withReadLock(async () => 'read')).rejects.toMatchObject({ code: 'persistence.closed' })
		release.resolve()
		await writing
		await unloading
		expect(writeFinished).toBe(true)
		// 舊的 context 之後一律拒絕。
		await expect(context.persistence.withLock(async () => 'write')).rejects.toMatchObject({ code: 'persistence.closed' })
		await expect(context.persistence.recover()).rejects.toMatchObject({ code: 'persistence.closed' })
		await expect(context.app.readAccessPresets()).rejects.toMatchObject({ code: 'persistence.closed' })
		// 重新開啟得到新的、可以使用的 context。
		const reopened = await registry.open('alpha')
		expect(await reopened.persistence.withLock(async () => 'ok')).toBe('ok')
	})
})

describe('the transitional project (until P0-06 and P0-09)', () => {
	it('exposes the selected Workspace as one project with a stable ID, its Git top level as the main worktree and its data in projects/<id>/', async () => {
		const base = await makeBase()
		const home = join(base, 'home')
		const repo = await makeRepo(base, 'specs')
		const transitional = transitionalProject(join(repo, '.specdesk'))
		expect(transitional.projectId).toMatch(/^local-[0-9a-f]{24}$/u)
		expect(transitionalProjectId(join(repo, '.specdesk'))).toBe(transitional.projectId)
		expect(transitionalProjectId(join(base, 'other', '.specdesk'))).not.toBe(transitional.projectId)
		expect(await transitional.lookup.find(transitional.projectId)).toEqual({ id: transitional.projectId, mainWorktree: { root: repo, workspacePath: '.specdesk' } })
		expect(await transitional.lookup.find('another')).toBeUndefined()

		const registry = registryFor({ dataDirectory: home, serverInstanceId: 's', lookup: transitional.lookup })
		const context = await registry.open(transitional.projectId)
		expect(context.persistence.stateDirectory.startsWith(join(home, 'projects', transitional.projectId, 'storage'))).toBe(true)
		expect(await readdir(join(home, 'projects'))).toEqual([transitional.projectId])
		// Workspace 裡沒有執行期檔案（原本的 server hold 已經拿掉）。
		expect((await readdir(join(repo, '.specdesk'))).sort()).toEqual(['access-presets.json', 'workspace.json'])
	})
})
