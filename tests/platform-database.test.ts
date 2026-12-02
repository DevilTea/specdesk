import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inspect } from 'node:util'

import { createApp, createRouter, toWebHandler } from 'h3'
import { sql, type Kysely } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'

import healthRoute from '../server/api/health.get'
import { diagnostics } from '../src/logging/diagnostics'
import { DEFAULT_SQLITE_FILE_NAME, loadPlatformConfig, type DatabaseConfig } from '../src/platform/config'
import { checkSqliteParameters, DatabaseError, openDatabase, scrubDatabaseSecrets, SQLITE_BUSY_TIMEOUT_MS, type PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest, readSchemaState } from '../src/platform/database/migrator'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createTestDatabase, RUNS_SQLITE, TEST_DATABASE_KINDS, TEST_DATABASE_URL, type TestDatabaseTarget } from './support/database'
import { freePort } from './support/workbench-server'

// 驗收依據：29 §5、D120（沒有設定 SPECDESK_DATABASE_URL 時用資料目錄裡的 SQLite；設定時用 PostgreSQL）、
// 29 §4、D121（機密不出現在 log）、D191（單一實例）和 P0-04 的工作項目：伺服器啟動時開啟資料庫、執行
// migration，關閉時關掉；資料庫比程式新時拒絕啟動；網址和密碼不出現在錯誤和 log 裡。

const REPOSITORY_ROOT = join(import.meta.dirname, '..')
const SERVER_ENTRY = join(REPOSITORY_ROOT, '.output', 'server', 'index.mjs')
const PASSWORD = 'Sup3r-Secret-Database-Passw0rd'

const temporaryDirectories: string[] = []
const openedDatabases: PlatformDatabase[] = []
const targets: TestDatabaseTarget[] = []
afterEach(async () => {
	await Promise.all(openedDatabases.splice(0).map(database => database.close()))
	await Promise.all(targets.splice(0).map(target => target.dispose()))
	for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function temporaryHome(): string {
	const directory = mkdtempSync(join(tmpdir(), 'specdesk-db-home-'))
	temporaryDirectories.push(directory)
	return join(directory, 'data')
}

function configFor(env: Record<string, string>): DatabaseConfig {
	return loadPlatformConfig({ SPECDESK_SECRET_KEY: process.env.SPECDESK_SECRET_KEY, ...env }).database
}

async function open(config: DatabaseConfig): Promise<PlatformDatabase> {
	const database = await openDatabase(config)
	openedDatabases.push(database)
	return database
}

async function pragma(database: PlatformDatabase, name: string): Promise<unknown> {
	const { rows } = await sql.raw<Record<string, unknown>>(`PRAGMA ${name}`).execute(database.db)
	return Object.values(rows[0] ?? {})[0]
}

describe.runIf(RUNS_SQLITE)('SQLite', () => {
	it('defaults to specdesk.sqlite in the data directory, created private', async () => {
		const home = temporaryHome()
		const config = configFor({ SPECDESK_HOME: home })
		expect(config).toEqual({ kind: 'sqlite', path: join(home, DEFAULT_SQLITE_FILE_NAME) })
		expect(existsSync(home)).toBe(false)
		const database = await open(config)
		expect(database).toMatchObject({ kind: 'sqlite', display: join(home, DEFAULT_SQLITE_FILE_NAME) })
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		expect(statSync(join(home, DEFAULT_SQLITE_FILE_NAME)).isFile()).toBe(true)
		if (process.platform !== 'win32') {
			expect(statSync(home).mode & 0o777).toBe(0o700)
			expect(statSync(join(home, DEFAULT_SQLITE_FILE_NAME)).mode & 0o777).toBe(0o600)
		}
	})

	it('uses the file a sqlite:// URL names', async () => {
		const file = join(temporaryHome(), 'elsewhere', 'platform.db')
		const database = await open(configFor({ SPECDESK_HOME: temporaryHome(), SPECDESK_DATABASE_URL: `sqlite://${file}` }))
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		expect(database.display).toBe(file)
		expect(existsSync(file)).toBe(true)
	})

	it('turns on WAL, full synchronous commits, foreign keys and the busy timeout', async () => {
		const database = await open(configFor({ SPECDESK_HOME: temporaryHome() }))
		expect(await pragma(database, 'journal_mode')).toBe('wal')
		expect(await pragma(database, 'synchronous')).toBe(2)
		expect(await pragma(database, 'foreign_keys')).toBe(1)
		expect(await pragma(database, 'busy_timeout')).toBe(SQLITE_BUSY_TIMEOUT_MS)
	})

	it('reports a database file it cannot open', async () => {
		// 設定的位置是一個目錄。
		const directory = temporaryHome()
		mkdirSync(directory, { recursive: true })
		const config = configFor({ SPECDESK_HOME: temporaryHome(), SPECDESK_DATABASE_URL: `sqlite://${directory}` })
		const failure = await openDatabase(config).catch((error: unknown) => error)
		expect(failure).toMatchObject({ name: 'DatabaseError', code: 'database.unavailable' })
		expect((failure as Error).message).toContain(`Could not open the SQLite database ${directory}: `)
	})

	it('refuses parameters that node:sqlite would misread, instead of shifting values into other columns', async () => {
		const database = await open(configFor({ SPECDESK_HOME: temporaryHome() }))
		await sql`create table stamped (at text, id text)`.execute(database.db)
		const db = database.db as unknown as Kysely<{ stamped: { at: unknown; id: string | null } }>
		// 第一個參數是物件時，node:sqlite 把它當成具名參數，後面的值整個往前移（at 變成 'a'、id 變成 null）。
		for (const [value, type] of [[new Date('2026-11-24T00:00:00.000Z'), 'Date'], [true, 'boolean'], [{ nested: 1 }, 'Object']] as const) {
			await expect(db.insertInto('stamped').values({ at: value, id: 'a' }).execute()).rejects.toThrow(`SQL parameter 1 is a ${type}`)
		}
		await expect(db.insertInto('stamped').values({ at: 'x', id: new Date() as unknown as string }).execute()).rejects.toThrow('SQL parameter 2 is a Date')
		expect(await db.selectFrom('stamped').selectAll().execute()).toEqual([])
		// 合法的值照樣寫入。
		await db.insertInto('stamped').values([{ at: '2026-11-24T00:00:00.000Z', id: 'a' }, { at: null, id: 'b' }, { at: 1n, id: 'c' }, { at: new Uint8Array([1, 2]), id: 'd' }]).execute()
		const rows = await db.selectFrom('stamped').selectAll().orderBy('id').execute()
		expect(rows.map(row => ({ ...row, at: row.at instanceof Uint8Array ? [...row.at] : row.at }))).toEqual([
			{ at: '2026-11-24T00:00:00.000Z', id: 'a' },
			{ at: null, id: 'b' },
			{ at: '1', id: 'c' },
			{ at: [1, 2], id: 'd' },
		])
	})

	it('accepts only null, numbers, bigints, strings and binary values as parameters', () => {
		expect(checkSqliteParameters([null, 1, 2n, 'x', new Uint8Array(1), Buffer.from('y')])).toHaveLength(6)
		expect(() => checkSqliteParameters(['x', 1, new Date(0)])).toThrow(/^SQL parameter 3 is a Date, .*ISO 8601/u)
		expect(() => checkSqliteParameters([false])).toThrow('SQL parameter 1 is a boolean')
		expect(() => checkSqliteParameters(['x', undefined])).toThrow('SQL parameter 2 is a undefined')
	})

	// 交易用 BEGIN IMMEDIATE：開始時就拿到寫入鎖，另一個程序的寫入要等這個交易結束。預設的 deferred 交易先讀後寫時，
	// 中間只要另一個程序 commit，寫入就立刻以 SQLITE_BUSY_SNAPSHOT 失敗，不會等 busy timeout。
	it('lets a transaction that reads and then writes finish while another process wants to write', async () => {
		const home = temporaryHome()
		const database = await open(configFor({ SPECDESK_HOME: home }))
		await sql`create table entries (id text primary key)`.execute(database.db)
		const writer = `
			const { DatabaseSync } = require('node:sqlite')
			const database = new DatabaseSync(process.argv[1], { timeout: 5000 })
			database.prepare("insert into entries (id) values ('external')").run()
			database.close()
		`
		let external: Promise<{ status: number | null; stderr: string }> | undefined
		await database.db.transaction().execute(async (transaction) => {
			expect((await sql<{ total: number }>`select count(*) as total from entries`.execute(transaction)).rows).toEqual([{ total: 0 }])
			external = new Promise((resolve) => {
				const child = spawn(process.execPath, ['-e', writer, join(home, DEFAULT_SQLITE_FILE_NAME)], { stdio: ['ignore', 'ignore', 'pipe'] })
				let stderr = ''
				child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
				child.once('exit', status => resolve({ status, stderr }))
			})
			// 給另一個程序足夠的時間寫入（deferred 交易時它會直接 commit）或開始等待（IMMEDIATE 時）。
			await Promise.race([external, new Promise(resolve => setTimeout(resolve, 1_500))])
			await sql`insert into entries (id) values ('ours')`.execute(transaction)
		})
		const result = await external!
		expect(result.status, result.stderr).toBe(0)
		expect((await sql<{ id: string }>`select id from entries order by id`.execute(database.db)).rows).toEqual([{ id: 'external' }, { id: 'ours' }])
	}, 20_000)
})

describe('PostgreSQL connections', () => {
	// pg-pool 只替閒置的 client 接 error 事件；借出去的 client 斷線時沒有人接的話，整個程序會結束。
	it.runIf(TEST_DATABASE_KINDS.includes('postgres'))('survives a connection that is terminated while it is checked out', async () => {
		const target = await createTestDatabase('postgres')
		targets.push(target)
		if (target.config.kind !== 'postgres') throw new Error('expected a PostgreSQL target')
		const database = await target.open()
		const admin = await target.open()
		const warn = vi.spyOn(diagnostics, 'warn').mockImplementation(() => {})
		try {
			const failure = await database.db.transaction().execute(async (transaction) => {
				const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(transaction)
				await sql`select pg_terminate_backend(${rows[0]!.pid})`.execute(admin.db)
				await new Promise(resolve => setTimeout(resolve, 1_000))
				await sql`select 1`.execute(transaction)
			}).catch((error: unknown) => error)
			expect(failure).toBeInstanceOf(Error)
			expect(warn).toHaveBeenCalledWith(expect.stringContaining(`specdesk: a PostgreSQL connection to ${target.config.display} failed: `))
			for (const [message] of warn.mock.calls) expect(String(message)).not.toContain(target.config.url.reveal())
			// 壞掉的連線被丟掉，連線池照常可以用。
			expect((await sql<{ one: number }>`select 1 as one`.execute(database.db)).rows).toEqual([{ one: 1 }])
		}
		finally {
			warn.mockRestore()
		}
	}, 20_000)
})

describe.runIf(RUNS_SQLITE)('health', () => {
	function healthApp() {
		const app = createApp()
		const router = createRouter()
		router.get('/api/health', healthRoute)
		app.use(router)
		const handle = toWebHandler(app)
		return async () => {
			const response = await handle(new Request('http://127.0.0.1/api/health'))
			return { status: response.status, retryAfter: response.headers.get('retry-after'), body: await response.json() as unknown }
		}
	}

	afterEach(async () => {
		await closePlatformDatabase()
	})

	it('answers 503 with a code until the platform database is open and migrated', async () => {
		const health = healthApp()
		expect(await health()).toEqual({ status: 503, retryAfter: '1', body: { status: 'starting', code: 'database.starting' } })
		const target = await createTestDatabase('sqlite')
		targets.push(target)
		const starting = startPlatformDatabase(target.config)
		expect(await health()).toEqual({ status: 503, retryAfter: '1', body: { status: 'starting', code: 'database.starting' } })
		await starting
		expect(await health()).toEqual({ status: 200, retryAfter: null, body: { status: 'ok' } })
		await closePlatformDatabase()
		expect((await health()).status).toBe(503)
	})

	it('answers 503 unavailable when the platform database failed to start', async () => {
		const health = healthApp()
		const target = await createTestDatabase('sqlite')
		targets.push(target)
		const database = await target.open()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		// 程式不認得資料庫的版本（較新的 specdesk 升級過）。
		await expect(startPlatformDatabase(target.config, { migrations: [] })).rejects.toMatchObject({ code: 'database.schema_newer' })
		expect(await health()).toEqual({ status: 503, retryAfter: '1', body: { status: 'unavailable', code: 'database.unavailable' } })
	})
})

describe('PostgreSQL secrets', () => {
	it.runIf(RUNS_SQLITE)('keeps the URL and password out of a connection error', async () => {
		const port = await freePort()
		const url = `postgres://specdesk:${PASSWORD}@127.0.0.1:${port}/specdesk?application_name=x&password=${PASSWORD}`
		const config = configFor({ SPECDESK_HOME: temporaryHome(), SPECDESK_DATABASE_URL: url })
		const failure = await openDatabase(config).catch((error: unknown) => error)
		expect(failure).toBeInstanceOf(DatabaseError)
		expect(failure).toMatchObject({ code: 'database.unavailable' })
		const message = (failure as Error).message
		expect(message).toContain(`Could not connect to the PostgreSQL database postgres://specdesk:<redacted>@127.0.0.1:${port}/specdesk?<redacted>`)
		expect(message).toMatch(/ECONNREFUSED/u)
		for (const shown of [message, inspect(failure), JSON.stringify(failure), String((failure as Error).stack)]) {
			expect(shown).not.toContain(PASSWORD)
			expect(shown).not.toContain(url)
		}
	})

	it.runIf(RUNS_SQLITE)('scrubs the URL and its user:password@ part from text', () => {
		const url = `postgres://specdesk:${PASSWORD}@db.example:5432/specdesk`
		expect(scrubDatabaseSecrets(`failed: ${url} and specdesk:${PASSWORD}@db.example`, url)).toBe('failed: <redacted> and <redacted>@db.example')
	})

	it.runIf(TEST_DATABASE_KINDS.includes('postgres'))('keeps a wrong password out of an authentication error', async () => {
		const url = new URL(TEST_DATABASE_URL!)
		url.password = PASSWORD
		const failure = await openDatabase(configFor({ SPECDESK_HOME: temporaryHome(), SPECDESK_DATABASE_URL: url.href })).catch((error: unknown) => error)
		expect(failure).toMatchObject({ name: 'DatabaseError', code: 'database.unavailable' })
		expect((failure as Error).message).toMatch(/password authentication failed|authentication/iu)
		expect((failure as Error).message).not.toContain(PASSWORD)
		expect(inspect(failure)).not.toContain(PASSWORD)
	})
})

describe.runIf(RUNS_SQLITE)('packaged CLI bundling', () => {
	// CLI 把 `src/` 打包成 ESM 再載入（`bin/bundle.mjs`）。打包進去的 pg 是 CommonJS，沒有補上 require 的話，
	// 一用到 PostgreSQL 就會失敗（Dynamic require of "events" is not supported）。在另一個 Node.js 程序裡
	// 執行，和實際的 CLI 一樣，不經過 Vitest 的模組載入。
	it('loads both database drivers from the CLI bundle', async () => {
		const home = temporaryHome()
		const port = await freePort()
		const script = `
			const { withBundled } = await import(${JSON.stringify(pathToFileURL(join(REPOSITORY_ROOT, 'bin', 'bundle.mjs')).href)})
			const outcome = await withBundled('src/platform/database/connection.ts', async (module) => {
				const sqlite = await module.openDatabase({ kind: 'sqlite', path: process.env.TEST_SQLITE_PATH })
				await sqlite.close()
				const failure = await module.openDatabase({ kind: 'postgres', url: { reveal: () => process.env.TEST_POSTGRES_URL }, display: 'unreachable' }).catch(error => error)
				return { sqlite: sqlite.kind, failure: { name: failure.name, code: failure.code, message: failure.message } }
			})
			console.log(JSON.stringify(outcome))
		`
		const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
			cwd: REPOSITORY_ROOT,
			encoding: 'utf8',
			env: { ...process.env, TEST_SQLITE_PATH: join(home, DEFAULT_SQLITE_FILE_NAME), TEST_POSTGRES_URL: `postgres://specdesk:${PASSWORD}@127.0.0.1:${port}/specdesk` },
			timeout: 30_000,
		})
		expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0)
		const outcome = JSON.parse(run.stdout.trim().split('\n').at(-1)!) as { sqlite: string; failure: { name: string; code: string; message: string } }
		expect(outcome.sqlite).toBe('sqlite')
		expect(outcome.failure).toMatchObject({ name: 'DatabaseError', code: 'database.unavailable', message: expect.stringMatching(/ECONNREFUSED/u) })
	}, 30_000)
})

type ServerRun = Readonly<{ status: number | null; output: string }>

/**
 * 啟動建置好的伺服器（`pnpm test` 會先建置），等到它印出資料庫的狀態或結束。還在執行時送 SIGTERM，
 * 確認關閉時正常結束。
 */
async function runServer(env: Record<string, string>): Promise<ServerRun> {
	const port = await freePort()
	const server = spawn(process.execPath, [SERVER_ENTRY], {
		stdio: ['ignore', 'pipe', 'pipe'],
		env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port), ...env },
	})
	let output = ''
	const exited = new Promise<number | null>(resolve => server.once('exit', status => resolve(status)))
	const ready = new Promise<void>((resolve) => {
		const onData = (chunk: string) => {
			output += chunk
			if (output.includes('specdesk: platform database ')) resolve()
		}
		server.stdout.setEncoding('utf8').on('data', onData)
		server.stderr.setEncoding('utf8').on('data', onData)
	})
	const timeout = setTimeout(() => server.kill('SIGKILL'), 20_000)
	try {
		const first = await Promise.race([ready.then(() => 'ready' as const), exited.then(() => 'exited' as const)])
		if (first === 'ready') server.kill('SIGTERM')
		return { status: await exited, output }
	}
	finally {
		clearTimeout(timeout)
	}
}

describe('server startup', () => {
	it.runIf(RUNS_SQLITE)('opens the SQLite database in SPECDESK_HOME, migrates it and closes it on shutdown', async () => {
		const home = temporaryHome()
		const run = await runServer({ SPECDESK_HOME: home })
		const path = join(home, DEFAULT_SQLITE_FILE_NAME)
		expect(run.output).toContain(`specdesk: platform database sqlite ${path} at schema version ${PLATFORM_MIGRATIONS.length}, upgraded from schema version 0.`)
		expect(run.status, run.output).toBe(0)
		// 正常關閉時 SQLite 做完 checkpoint，刪掉 WAL 檔案。
		expect(existsSync(`${path}-wal`)).toBe(false)
		const database = await open({ kind: 'sqlite', path })
		expect((await readSchemaState(database)).version).toBe(PLATFORM_MIGRATIONS.length)
	}, 30_000)

	it.runIf(RUNS_SQLITE)('refuses to start when the database has a migration newer than this specdesk knows', async () => {
		const home = temporaryHome()
		const database = await open(configFor({ SPECDESK_HOME: home }))
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		await database.db.insertInto('schema_migrations').values({ version: PLATFORM_MIGRATIONS.length + 1, name: 'from-a-newer-specdesk', applied_at: new Date().toISOString() }).execute()
		await database.close()
		const run = await runServer({ SPECDESK_HOME: home })
		expect(run.status, run.output).toBe(2)
		expect(run.output).toContain(`schema version ${PLATFORM_MIGRATIONS.length + 1}, newer than this specdesk knows (version ${PLATFORM_MIGRATIONS.length})`)
	}, 30_000)

	it.runIf(RUNS_SQLITE)('refuses to start when PostgreSQL cannot be reached, without logging the URL or password', async () => {
		const port = await freePort()
		const url = `postgres://specdesk:${PASSWORD}@127.0.0.1:${port}/specdesk`
		const run = await runServer({ SPECDESK_HOME: temporaryHome(), SPECDESK_DATABASE_URL: url })
		expect(run.status, run.output).toBe(2)
		expect(run.output).toContain(`Could not connect to the PostgreSQL database postgres://specdesk:<redacted>@127.0.0.1:${port}/specdesk`)
		expect(run.output).not.toContain(PASSWORD)
		expect(run.output).not.toContain(url)
	}, 30_000)

	it.runIf(TEST_DATABASE_KINDS.includes('postgres'))('opens and migrates PostgreSQL when SPECDESK_DATABASE_URL names it', async () => {
		const target = await createTestDatabase('postgres')
		targets.push(target)
		if (target.config.kind !== 'postgres') throw new Error('expected a PostgreSQL target')
		const run = await runServer({ SPECDESK_HOME: temporaryHome(), SPECDESK_DATABASE_URL: target.config.url.reveal() })
		expect(run.output).toContain(`specdesk: platform database postgres ${target.config.display} at schema version ${PLATFORM_MIGRATIONS.length}, upgraded from schema version 0.`)
		expect(run.status, run.output).toBe(0)
		expect(run.output).not.toContain(new URL(TEST_DATABASE_URL!).password || '\u0000')
		const database = await target.open()
		expect((await readSchemaState(database)).version).toBe(PLATFORM_MIGRATIONS.length)
	}, 30_000)
})
