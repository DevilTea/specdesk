import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { join } from 'node:path'

import { afterAll, afterEach, describe, expect, it } from 'vitest'

import { DEFAULT_SQLITE_FILE_NAME, type DatabaseConfig } from '../src/platform/config'
import { openDatabase, type PlatformDatabase } from '../src/platform/database/connection'
import { INSTANCE_HOLDER_FILE, INSTANCE_LEASE_TABLE, readDatabaseLease, readInstanceHolder } from '../src/platform/instance-guard'
import { withPlatformProjects } from '../src/cli/platform-database'
import { createG0Project, type G0Project } from './support/g0'
import { createTestDatabase, RUNS_SQLITE, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { makeDirectoryOutsideGit } from './support/git'
import { freePort } from './support/workbench-server'
import { writeCurrentWorkspace } from './support/workspace-layout'

/**
 * 實例守衛在真正的伺服器上（P0-08、D191、D194；需要 `pnpm build`，`pnpm test` 會先建置）：
 *
 * - 同一個資料目錄的第二個伺服器以狀態碼 2 被拒絕，訊息說出持有者，第一個照常服務；
 * - 資料目錄不同、平台資料庫相同的第二個伺服器，在租約有效時被拒絕；
 * - 正常關閉（SIGTERM）釋放資料目錄和租約，下一個實例立刻可以啟動；還有連線沒結束時也在部署給的 30 秒內做完（#347）；
 * - 崩潰（SIGKILL）之後資料目錄的鎖不會擋住重新啟動，擋住的是還沒到期的租約（D194 接受的代價），租約到期後
 *   就能啟動；
 * - Workspace 裡沒有 server hold，專案的狀態放在 `projects/<id>/`。
 */

const SERVER = join(import.meta.dirname, '..', '.output', 'server', 'index.mjs')
const cleanup: string[] = []
const targets: TestDatabaseTarget[] = []
const servers: ChildProcess[] = []
const databases: PlatformDatabase[] = []

afterEach(async () => {
	for (const child of servers.splice(0)) {
		if (child.exitCode === null && child.signalCode === null) {
			const exited = new Promise(resolve => child.once('exit', resolve))
			child.kill('SIGKILL')
			await exited
		}
	}
	await Promise.all(databases.splice(0).map(database => database.close()))
	await Promise.all(targets.splice(0).map(target => target.dispose()))
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function makeBase(): Promise<string> {
	const base = await makeDirectoryOutsideGit('specdesk-guard-server-')
	cleanup.push(base)
	return base
}

type Server = Readonly<{
	child: ChildProcess
	port: number
	output: () => string
	exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
	/** 等到 `/api/health` 回 200，或程序結束。 */
	ready: () => Promise<'ready' | 'exited'>
}>

async function startServer(env: Record<string, string>): Promise<Server> {
	const port = await freePort()
	const child = spawn(process.execPath, [SERVER], {
		stdio: ['ignore', 'pipe', 'pipe'],
		env: { ...process.env, HOST: '127.0.0.1', NITRO_HOST: '127.0.0.1', PORT: String(port), NITRO_PORT: String(port), ...env },
	})
	servers.push(child)
	let output = ''
	child.stdout!.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
	child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
	return {
		child,
		port,
		output: () => output,
		exited,
		async ready() {
			const deadline = Date.now() + 20_000
			while (Date.now() < deadline) {
				if (child.exitCode !== null || child.signalCode !== null) return 'exited'
				try {
					if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return 'ready'
				}
				catch { /* not listening yet */ }
				await new Promise(resolve => setTimeout(resolve, 100))
			}
			throw new Error(`the server did not become ready within 20 seconds.\n${output}`)
		},
	}
}

async function stop(server: Server, signal: NodeJS.Signals): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
	server.child.kill(signal)
	return await server.exited
}

async function openFor(config: DatabaseConfig): Promise<PlatformDatabase> {
	const database = await openDatabase(config)
	databases.push(database)
	return database
}

/** 資料目錄 `home` 的平台資料庫裡一個完成 G0 的專案（P0-09：Workspace 在資料目錄裡的 clone）。 */
async function makeProject(home: string): Promise<G0Project> {
	const project = await withPlatformProjects({ ...process.env, SPECDESK_HOME: home }, services => createG0Project(services, { dataDirectory: home, prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')) }))
	remotes.push(project.remote)
	return project
}

const remotes: G0Project['remote'][] = []
afterAll(async () => {
	for (const remote of remotes.splice(0)) await remote.dispose()
})

describe.skipIf(!existsSync(SERVER) || !RUNS_SQLITE)('the instance guard on the packaged server', () => {
	it('refuses a second server on the same data directory, naming the running one, which keeps serving', async () => {
		const base = await makeBase()
		const home = join(base, 'home')
		const first = await startServer({ SPECDESK_HOME: home })
		expect(await first.ready(), first.output()).toBe('ready')
		const holder = readInstanceHolder(home)!
		expect(holder.pid).toBe(first.child.pid)

		const second = await startServer({ SPECDESK_HOME: home })
		expect((await second.exited).code, second.output()).toBe(2)
		expect(second.output()).toContain(`The data directory ${home} is in use by another specdesk instance`)
		expect(second.output()).toContain(holder.instanceId)
		expect(second.output()).toContain(`pid ${first.child.pid}`)
		expect(second.output()).not.toMatch(/Listening on/iu)
		expect(await first.ready()).toBe('ready')
		expect(readInstanceHolder(home)?.instanceId).toBe(holder.instanceId)
	}, 60_000)

	it('releases the data directory and the lease on a clean shutdown, so the next server starts at once', async () => {
		const base = await makeBase()
		const home = join(base, 'home')
		const project = await makeProject(home)
		const first = await startServer({ SPECDESK_HOME: home })
		expect(await first.ready(), first.output()).toBe('ready')
		expect(await stop(first, 'SIGTERM')).toEqual({ code: 0, signal: null })
		expect(existsSync(join(home, INSTANCE_HOLDER_FILE))).toBe(false)
		const database = await openFor({ kind: 'sqlite', path: join(home, DEFAULT_SQLITE_FILE_NAME) })
		expect(await readDatabaseLease(database)).toBeUndefined()

		const next = await startServer({ SPECDESK_HOME: home })
		expect(await next.ready(), next.output()).toBe('ready')
		// 專案的資料在資料目錄的 projects/<id>/（clone 和狀態），Workspace 裡沒有 server hold 或其他執行期檔案。
		expect(await readdir(join(home, 'projects'))).toEqual([project.projectId])
		expect((await readdir(project.workspaceRoot)).sort()).toEqual(['workspace.json'])
	}, 60_000)

	it('releases both within the 30 s of the deployment although a request never finishes', async () => {
		const base = await makeBase()
		const home = join(base, 'home')
		const server = await startServer({ SPECDESK_HOME: home, NITRO_SHUTDOWN_TIMEOUT: '' })
		expect(await server.ready(), server.output()).toBe('ready')
		// body 一直沒送完：這個連線在關閉時還在處理中。
		const socket = connect(server.port, '127.0.0.1')
		socket.on('error', () => {})
		await new Promise<void>(resolve => socket.once('connect', () => resolve()))
		socket.write(`POST /api/auth/sign-in HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nOrigin: http://127.0.0.1:${server.port}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{`)
		await new Promise(resolve => setTimeout(resolve, 300))
		const from = performance.now()
		expect(await stop(server, 'SIGTERM')).toEqual({ code: 0, signal: null })
		const took = performance.now() - from
		socket.destroy()
		// 真的等過那個連線，而且離 30 秒還有餘裕。
		expect(took).toBeGreaterThan(5000)
		expect(took).toBeLessThan(26_000)
		expect(existsSync(join(home, INSTANCE_HOLDER_FILE))).toBe(false)
		const database = await openFor({ kind: 'sqlite', path: join(home, DEFAULT_SQLITE_FILE_NAME) })
		expect(await readDatabaseLease(database)).toBeUndefined()
	}, 60_000)

	it('after a crash, is held back by the unexpired lease rather than by the data directory, and starts once the lease expires', async () => {
		const base = await makeBase()
		const home = join(base, 'home')
		const crashed = await startServer({ SPECDESK_HOME: home })
		expect(await crashed.ready(), crashed.output()).toBe('ready')
		const crashedHolder = readInstanceHolder(home)!
		expect(await stop(crashed, 'SIGKILL')).toEqual({ code: null, signal: 'SIGKILL' })
		// 崩潰留下 instance.json 和還沒到期的租約。
		expect(readInstanceHolder(home)?.instanceId).toBe(crashedHolder.instanceId)

		const early = await startServer({ SPECDESK_HOME: home })
		expect((await early.exited).code, early.output()).toBe(2)
		expect(early.output()).not.toContain('The data directory')
		expect(early.output()).toContain('is in use by another specdesk instance')
		expect(early.output()).toContain(crashedHolder.instanceId)
		expect(early.output()).toContain('lease is valid until')

		// 模擬租約到期。
		const database = await openFor({ kind: 'sqlite', path: join(home, DEFAULT_SQLITE_FILE_NAME) })
		await database.db.updateTable(INSTANCE_LEASE_TABLE).set({ expires_at: 0 }).execute()
		const later = await startServer({ SPECDESK_HOME: home })
		expect(await later.ready(), later.output()).toBe('ready')
		expect(later.output()).toContain('took over the expired platform database lease')
		expect((await readDatabaseLease(database))?.instanceId).toBe(readInstanceHolder(home)?.instanceId)
	}, 60_000)
})

describe.skipIf(!existsSync(SERVER) || !RUNS_SQLITE)('startup failures on the packaged server', () => {
	it('releases the lease it took when the migration refuses a newer database, so the next start is not held back by it', async () => {
		const base = await makeBase()
		const home = join(base, 'home')
		const first = await startServer({ SPECDESK_HOME: home })
		expect(await first.ready(), first.output()).toBe('ready')
		expect(await stop(first, 'SIGTERM')).toEqual({ code: 0, signal: null })
		const database = await openFor({ kind: 'sqlite', path: join(home, DEFAULT_SQLITE_FILE_NAME) })
		await database.db.insertInto('schema_migrations').values({ version: 99, name: 'from-a-newer-specdesk', applied_at: new Date().toISOString() }).execute()

		const refused = await startServer({ SPECDESK_HOME: home })
		expect((await refused.exited).code, refused.output()).toBe(2)
		expect(refused.output()).toContain('newer than this specdesk knows')
		expect(await readDatabaseLease(database)).toBeUndefined()
		// 再啟動一次：拒絕的原因仍然是資料庫比程式新，不是剛才那個程序留下的租約。
		const again = await startServer({ SPECDESK_HOME: home })
		expect((await again.exited).code, again.output()).toBe(2)
		expect(again.output()).toContain('newer than this specdesk knows')
		expect(again.output()).not.toContain('lease is valid until')
	}, 60_000)

	it('exits promptly when the database cannot be reached', async () => {
		const base = await makeBase()
		const port = await freePort()
		const started = performance.now()
		const server = await startServer({ SPECDESK_HOME: join(base, 'home'), SPECDESK_DATABASE_URL: `postgres://specdesk:unused@127.0.0.1:${port}/specdesk` })
		expect((await server.exited).code, server.output()).toBe(2)
		expect(server.output()).toContain('Could not connect to the PostgreSQL database')
		// 專案 runtime 等的實例守衛立刻失敗，關閉不必等 5 秒的逾時。
		expect(performance.now() - started).toBeLessThan(4000)
	}, 60_000)
})

describe.skipIf(!existsSync(SERVER)).each(TEST_DATABASE_KINDS)('two data directories sharing one %s platform database (D194)', (kind) => {
	it('refuses the second server while the first holds the lease, and starts it once the first shuts down', async () => {
		const base = await makeBase()
		const target = await createTestDatabase(kind)
		targets.push(target)
		const url = target.url
		const first = await startServer({ SPECDESK_HOME: join(base, 'home-a'), SPECDESK_DATABASE_URL: url })
		expect(await first.ready(), first.output()).toBe('ready')
		const holder = readInstanceHolder(join(base, 'home-a'))!

		const second = await startServer({ SPECDESK_HOME: join(base, 'home-b'), SPECDESK_DATABASE_URL: url })
		expect((await second.exited).code, second.output()).toBe(2)
		expect(second.output()).toContain('The platform database')
		expect(second.output()).toContain(holder.instanceId)
		expect(second.output()).toContain(join(base, 'home-a'))
		expect(second.output()).toContain('D194')
		// 第二個伺服器沒有留下自己的資料目錄守衛記錄。
		expect(existsSync(join(base, 'home-b', INSTANCE_HOLDER_FILE))).toBe(false)

		expect(await stop(first, 'SIGTERM')).toEqual({ code: 0, signal: null })
		const third = await startServer({ SPECDESK_HOME: join(base, 'home-b'), SPECDESK_DATABASE_URL: url })
		expect(await third.ready(), third.output()).toBe('ready')
		const database = await target.open()
		expect((await readDatabaseLease(database))?.holder?.dataDirectory).toBe(join(base, 'home-b'))
	}, 60_000)
})
