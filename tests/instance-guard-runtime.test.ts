import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { build } from 'esbuild'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import {
	abortInstanceGuard,
	acquireDatabaseLease,
	acquireInstanceLease,
	createInstanceHolder,
	instanceGuardFailed,
	instanceGuardReady,
	readDatabaseLease,
	releaseDataDirectoryGuard,
	releaseInstanceLease,
	startInstanceGuard,
	startInstanceGuardRetrying,
} from '../src/platform/instance-guard'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createTestDatabase, RUNS_SQLITE, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { makeDirectoryOutsideGit } from './support/git'

/**
 * 伺服器程序的實例守衛（`src/platform/instance-guard/runtime.ts`）：
 *
 * - `nuxt dev` 重新載入時，新的 worker 在限定時間內重試，舊的 worker 釋放後取得；時間到仍被持有就拒絕；
 * - 資料庫啟動失敗時 `instanceGuardReady()` reject，等它的專案 runtime 立刻停下；
 * - 取得租約時回傳釋放的方法（啟動在 migration 失敗時用它）。
 */

const cleanup: string[] = []
const targets: TestDatabaseTarget[] = []
const children: ChildProcess[] = []
let bundleDirectory: string
let childScript: string

beforeAll(async () => {
	bundleDirectory = mkdtempSync(join(tmpdir(), 'specdesk-guard-runtime-'))
	childScript = join(bundleDirectory, 'guard.cjs')
	await build({ entryPoints: [join(import.meta.dirname, 'support', 'instance-guard-child.ts')], bundle: true, platform: 'node', format: 'cjs', target: 'node24', outfile: childScript, logLevel: 'silent' })
})

afterAll(() => {
	rmSync(bundleDirectory, { recursive: true, force: true })
})

afterEach(async () => {
	await releaseInstanceLease().catch(() => {})
	releaseDataDirectoryGuard()
	for (const child of children.splice(0)) {
		if (child.exitCode === null && child.signalCode === null) {
			const exited = new Promise(resolve => child.once('exit', resolve))
			child.kill('SIGKILL')
			await exited
		}
	}
	await Promise.all(targets.splice(0).map(target => target.dispose()))
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function makeHome(): Promise<string> {
	const base = await makeDirectoryOutsideGit('specdesk-guard-runtime-')
	cleanup.push(base)
	return join(base, 'home')
}

/** 另一個程序持有資料目錄（像舊的 dev worker），SIGTERM 時正常釋放。 */
async function holdInChild(home: string): Promise<ChildProcess> {
	const child = spawn(process.execPath, [childScript, home], { stdio: ['ignore', 'pipe', 'pipe'] })
	children.push(child)
	await new Promise<void>((resolve, reject) => {
		child.stdout!.setEncoding('utf8').once('data', (chunk: string) => chunk.includes('"ok":true') ? resolve() : reject(new Error(chunk)))
	})
	return child
}

const neverLost = () => { throw new Error('the lease was unexpectedly lost') }

describe('retrying while the previous holder shuts down (nuxt dev reloads)', () => {
	it.runIf(RUNS_SQLITE)('takes the data directory once the previous holder releases it within the retry window', async () => {
		const home = await makeHome()
		const target = await createTestDatabase('sqlite')
		targets.push(target)
		const previous = await holdInChild(home)
		const started = performance.now()
		const acquiring = startInstanceGuardRetrying({ dataDirectory: home, database: target.config, onLeaseLost: neverLost, retryForMs: 5000, retryIntervalMs: 50 })
		setTimeout(() => previous.kill('SIGTERM'), 300)
		const holder = await acquiring
		expect(performance.now() - started).toBeGreaterThanOrEqual(250)
		expect(holder.dataDirectory).toBe(home)
	})

	it.runIf(RUNS_SQLITE)('refuses with the usual message when the holder is still there after the retry window', async () => {
		const home = await makeHome()
		const target = await createTestDatabase('sqlite')
		targets.push(target)
		await holdInChild(home)
		const started = performance.now()
		await expect(startInstanceGuardRetrying({ dataDirectory: home, database: target.config, onLeaseLost: neverLost, retryForMs: 400, retryIntervalMs: 50 })).rejects.toMatchObject({ code: 'instance.data_directory_held' })
		expect(performance.now() - started).toBeGreaterThanOrEqual(350)
		await expect(instanceGuardReady()).rejects.toMatchObject({ code: 'instance.data_directory_held' })
	})

	it.each(TEST_DATABASE_KINDS)('takes the %s lease once the previous holder releases it within the retry window', async (kind) => {
		const home = await makeHome()
		const target = await createTestDatabase(kind)
		targets.push(target)
		const database = await target.open()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		const previous = await acquireDatabaseLease(await target.open(), { holder: createInstanceHolder({ dataDirectory: '/data/old-worker' }), autoRenew: false, onLost: neverLost })
		startInstanceGuard({ dataDirectory: home, database: target.config, onLeaseLost: neverLost, retryForMs: 5000, retryIntervalMs: 50 })
		setTimeout(() => { void previous.release() }, 300)
		const result = await acquireInstanceLease(database)
		expect(result.status).toBe('acquired')
		await instanceGuardReady()
		expect((await readDatabaseLease(database))?.holder?.dataDirectory).toBe(home)
		// 回傳的釋放方法刪掉自己的租約。
		if (result.status === 'acquired') await result.release()
		expect(await readDatabaseLease(database)).toBeUndefined()
	})

	it.runIf(RUNS_SQLITE)('does not retry the lease outside nuxt dev', async () => {
		const home = await makeHome()
		const target = await createTestDatabase('sqlite')
		targets.push(target)
		const database = await target.open()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		await acquireDatabaseLease(await target.open(), { holder: createInstanceHolder({ dataDirectory: '/data/other' }), autoRenew: false, onLost: neverLost })
		startInstanceGuard({ dataDirectory: home, database: target.config, onLeaseLost: neverLost })
		await expect(acquireInstanceLease(database)).rejects.toMatchObject({ code: 'instance.database_lease_held' })
		await expect(instanceGuardReady()).rejects.toMatchObject({ code: 'instance.database_lease_held' })
		expect(instanceGuardFailed()).toBe(true)
	})
})

describe.runIf(RUNS_SQLITE)('a database startup failure', () => {
	it('rejects instanceGuardReady() at once, so a project runtime waiting on it stops instead of hanging', async () => {
		const home = await makeHome()
		const target = await createTestDatabase('sqlite')
		targets.push(target)
		startInstanceGuard({ dataDirectory: home, database: target.config, onLeaseLost: neverLost })
		const registry = createProjectRuntimeRegistry({ dataDirectory: home, lookup: { find: async () => undefined }, ready: instanceGuardReady() })
		const opening = registry.open('alpha')
		const failure = new Error('could not connect to the database')
		abortInstanceGuard(failure)
		await expect(opening).rejects.toBe(failure)
		expect(instanceGuardFailed()).toBe(true)
		const started = performance.now()
		await registry.close()
		expect(performance.now() - started).toBeLessThan(500)
	})
})
