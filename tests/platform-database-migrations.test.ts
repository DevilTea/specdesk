import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { build } from 'esbuild'
import { sql } from 'kysely'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { diagnostics } from '../src/logging/diagnostics'
import { DatabaseError, type PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest, readSchemaState, validateMigrations, type DatabaseMigration, type MigrationDatabase } from '../src/platform/database/migrator'
import { closePlatformDatabase, getPlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createTestDatabase, RUNS_SQLITE, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'

// 驗收依據：29 §5、D120（SQLite 和 PostgreSQL 跑同一套 migration；資料庫自己的 schema migration 和
// Workspace 的 D62 無關；鎖由應用層管理）、D191（單一實例）和 P0-04 的工作項目：
// migration 依版本套用、每個在自己的交易裡、記在 migration 表格；從空的資料庫套用，重跑沒有作用；
// 資料庫有程式不認得的較新版本時拒絕啟動；migration 失敗時 rollback，停在前一個版本；啟動時並行安全。

const BASE = PLATFORM_MIGRATIONS.length

function createTable(name: string): (db: MigrationDatabase) => Promise<void> {
	return async (db) => {
		await db.schema.createTable(name).addColumn('id', 'text', column => column.primaryKey()).execute()
	}
}

/** PLATFORM_MIGRATIONS 後面接上測試用的 migration，版本依序配發。 */
function withTestMigrations(...extra: readonly Readonly<{ name: string; up: DatabaseMigration['up'] }>[]): DatabaseMigration[] {
	return [...PLATFORM_MIGRATIONS, ...extra.map((migration, index) => ({ ...migration, version: BASE + index + 1 }))]
}

async function tableExists(database: PlatformDatabase, table: string): Promise<boolean> {
	try {
		await sql`select count(*) from ${sql.table(table)}`.execute(database.db)
		return true
	}
	catch {
		return false
	}
}

describe.runIf(RUNS_SQLITE)('validateMigrations', () => {
	it('accepts the platform migrations', () => {
		expect(() => validateMigrations(PLATFORM_MIGRATIONS)).not.toThrow()
		expect(PLATFORM_MIGRATIONS[0]).toMatchObject({ version: 1, name: 'schema-migrations' })
	})

	it('rejects versions that are not consecutive from 1, and duplicate names', () => {
		const up = async () => {}
		expect(() => validateMigrations([{ version: 2, name: 'a', up }])).toThrow(/consecutive from 1/u)
		expect(() => validateMigrations([{ version: 1, name: 'a', up }, { version: 3, name: 'b', up }])).toThrow(/consecutive from 1/u)
		expect(() => validateMigrations([{ version: 1, name: 'a', up }, { version: 2, name: 'a', up }])).toThrow(/used twice/u)
		expect(() => validateMigrations([{ version: 1, name: 'Not Valid', up }])).toThrow(/invalid name/u)
	})

	it('types migration values as the values both databases store as is', () => {
		// `pnpm typecheck` 檢查這裡的 @ts-expect-error：migration 寫入 Date 或 boolean 在型別檢查時就被擋下。
		const writes = async (db: MigrationDatabase) => {
			await db.insertInto('t').values({ id: 'a', at: '2026-11-24T00:00:00.000Z', size: 1, data: new Uint8Array(1), note: null }).execute()
			// @ts-expect-error Date 不是 SqlValue
			await db.insertInto('t').values({ at: new Date() }).execute()
			// @ts-expect-error boolean 不是 SqlValue
			await db.insertInto('t').values({ archived: true }).execute()
		}
		expect(typeof writes).toBe('function')
	})
})

describe.each(TEST_DATABASE_KINDS)('schema migrations on %s', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase

	afterEach(async () => {
		await closePlatformDatabase()
		await target?.dispose()
	})

	async function fresh(): Promise<PlatformDatabase> {
		target = await createTestDatabase(kind)
		database = await target.open()
		return database
	}

	it('applies every migration to an empty database and records each version once', async () => {
		await fresh()
		expect(await readSchemaState(database)).toEqual({ version: 0, applied: [] })
		const migrations = withTestMigrations({ name: 'test-notes', up: createTable('test_notes') })
		const result = await migrateToLatest(database, migrations, { now: () => new Date('2026-11-24T00:00:00.000Z') })
		expect(result).toEqual({ from: 0, to: BASE + 1, applied: migrations.map(migration => migration.version) })
		const state = await readSchemaState(database)
		expect(state.version).toBe(BASE + 1)
		expect(state.applied).toEqual(migrations.map(migration => ({ version: migration.version, name: migration.name, appliedAt: '2026-11-24T00:00:00.000Z' })))
		expect(await tableExists(database, 'test_notes')).toBe(true)
	})

	it('does nothing when run again on an up-to-date database', async () => {
		await fresh()
		const migrations = withTestMigrations({ name: 'test-notes', up: createTable('test_notes') })
		await migrateToLatest(database, migrations, { now: () => new Date('2026-11-24T00:00:00.000Z') })
		const before = await readSchemaState(database)
		const again = await migrateToLatest(database, migrations, { now: () => new Date('2030-01-01T00:00:00.000Z') })
		expect(again).toEqual({ from: BASE + 1, to: BASE + 1, applied: [] })
		expect(await readSchemaState(database)).toEqual(before)
	})

	// W-03h2（11 §7.4，D278、D329）：版本 21 在 `review_decisions` 加 `binding`（Decision 的種類和綁定）；既有的 Decision 是 null（一般的結論紀錄）。
	it('adds binding to review_decisions at version 21, null for the Decisions already there (W-03h2)', async () => {
		await fresh()
		await migrateToLatest(database, PLATFORM_MIGRATIONS.filter(migration => migration.version <= 20))
		await sql`insert into projects (id, slug, name, phase, created_at, updated_at) values ('p1', 'p1', 'P', 'ready', 1, 1)`.execute(database.db)
		await sql`insert into review_threads (id, project_id, kind, anchor_kind, anchor_id, anchor_node_kind, state, blocking, change_set_id, opened_branch, opened_by, opened_via, opened_by_agent, message_count, created_at, updated_at) values ('t1', 'p1', 'review', 'node', 'n1', 'rule', 'resolved', 1, null, 'main', 'a1', '', 0, 1, 1, 1)`.execute(database.db)
		await sql`insert into review_decisions (thread_id, project_id, body, author_account_id, author_via, author_name, author_agent, created_at) values ('t1', 'p1', 'kept as is', 'a1', '', 'A', 0, 1)`.execute(database.db)
		const result = await migrateToLatest(database, PLATFORM_MIGRATIONS)
		expect(result.applied).toContain(21)
		expect(PLATFORM_MIGRATIONS.find(migration => migration.version === 21)?.name).toBe('review-decision-bindings')
		expect((await sql<{ body: string; binding: string | null }>`select body, binding from review_decisions where thread_id = 't1'`.execute(database.db)).rows).toEqual([{ body: 'kept as is', binding: null }])
	})

	// W-03f（27 §3、D357）：版本 20 在 `review_threads` 加 `anchor_row`（錨定在例子表的列上時的列 ID）；既有的留言串是 null，不用轉換。
	it('adds anchor_row to review_threads at version 20, null for the threads already there (W-03f)', async () => {
		await fresh()
		await migrateToLatest(database, PLATFORM_MIGRATIONS.filter(migration => migration.version <= 19))
		await sql`insert into projects (id, slug, name, phase, created_at, updated_at) values ('p1', 'p1', 'P', 'ready', 1, 1)`.execute(database.db)
		await sql`insert into review_threads (id, project_id, kind, anchor_kind, anchor_id, anchor_node_kind, state, blocking, change_set_id, opened_branch, opened_by, opened_via, opened_by_agent, message_count, created_at, updated_at) values ('t1', 'p1', 'review', 'node', 'n1', 'rule', 'open', 1, null, 'main', 'a1', '', 0, 1, 1, 1)`.execute(database.db)
		const result = await migrateToLatest(database, PLATFORM_MIGRATIONS)
		expect(result.applied).toContain(20)
		expect(PLATFORM_MIGRATIONS.find(migration => migration.version === 20)?.name).toBe('review-row-anchors')
		expect((await sql<{ anchor_row: string | null }>`select anchor_row from review_threads where id = 't1'`.execute(database.db)).rows).toEqual([{ anchor_row: null }])
	})

	// F-04b（D323）：版本 19 刪掉 Lifecycle 的改名紀錄表；表裡有資料也照樣刪，再跑一次不做事。
	it('drops the Lifecycle rename table at version 19 even when it holds a record, and does nothing when run again (F-04b)', async () => {
		await fresh()
		const upTo18 = PLATFORM_MIGRATIONS.filter(migration => migration.version <= 18)
		expect(upTo18).toHaveLength(18)
		await migrateToLatest(database, upTo18)
		await sql`insert into projects (id, slug, name, phase, created_at, updated_at) values ('p1', 'p1', 'P', 'ready', 1, 1)`.execute(database.db)
		await sql`insert into change_sets (id, project_id, title, target_branch, base_commit, head_commit, state, draft, write_sequence, target_generation, sync_count, created_by_name, created_via, created_at, updated_at) values ('c1', 'p1', 'T', 'main', 'a', 'a', 'open', 0, 1, 0, 0, 'n', 'web', 1, 1)`.execute(database.db)
		await sql`insert into change_set_lifecycle_renames (change_set_id, position, write_sequence, lifecycle_id, renames, digest_before, digest_after, recorded_at) values ('c1', 0, 1, 'l1', '[]', 'sha256:a', 'sha256:b', 1)`.execute(database.db)
		expect(await tableExists(database, 'change_set_lifecycle_renames')).toBe(true)
		const result = await migrateToLatest(database, PLATFORM_MIGRATIONS)
		expect(result.applied).toContain(19)
		expect(PLATFORM_MIGRATIONS.find(migration => migration.version === 19)?.name).toBe('drop-change-set-lifecycle-renames')
		expect(await tableExists(database, 'change_set_lifecycle_renames')).toBe(false)
		// 其他資料不受影響。
		expect(Number((await sql<{ count: number | string }>`select count(*) as count from change_sets`.execute(database.db)).rows[0]!.count)).toBe(1)
		const before = await readSchemaState(database)
		expect(await migrateToLatest(database, PLATFORM_MIGRATIONS)).toEqual({ from: BASE, to: BASE, applied: [] })
		expect(await readSchemaState(database)).toEqual(before)
		expect(await tableExists(database, 'change_set_lifecycle_renames')).toBe(false)
	})

	it('applies only the migrations an older database is missing, in order', async () => {
		await fresh()
		const order: string[] = []
		const tracked = (name: string) => async (db: MigrationDatabase) => {
			order.push(name)
			await createTable(name.replace('-', '_'))(db)
		}
		await migrateToLatest(database, withTestMigrations({ name: 'test-a', up: tracked('test-a') }))
		const result = await migrateToLatest(database, withTestMigrations({ name: 'test-a', up: tracked('test-a') }, { name: 'test-b', up: tracked('test-b') }, { name: 'test-c', up: tracked('test-c') }))
		expect(result).toEqual({ from: BASE + 1, to: BASE + 3, applied: [BASE + 2, BASE + 3] })
		expect(order).toEqual(['test-a', 'test-b', 'test-c'])
	})

	it('refuses a database with a migration newer than this code knows, without changing it', async () => {
		await fresh()
		await migrateToLatest(database, withTestMigrations({ name: 'test-a', up: createTable('test_a') }, { name: 'test-b', up: createTable('test_b') }))
		const before = await readSchemaState(database)
		// 舊版的程式只認得前面的 migration。
		const older = withTestMigrations({ name: 'test-a', up: createTable('test_a') })
		const refusal = await migrateToLatest(database, older).catch((error: unknown) => error)
		expect(refusal).toBeInstanceOf(DatabaseError)
		expect(refusal).toMatchObject({ code: 'database.schema_newer' })
		expect((refusal as Error).message).toContain(`schema version ${BASE + 2}, newer than this specdesk knows (version ${BASE + 1})`)
		expect((refusal as Error).message).toContain(database.display)
		expect(await readSchemaState(database)).toEqual(before)
	})

	it('refuses to start the platform database when it records an unknown newer migration', async () => {
		await fresh()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		// 較新的 specdesk 留下的紀錄。
		await database.db.insertInto('schema_migrations').values({ version: BASE + 1, name: 'from-a-newer-specdesk', applied_at: new Date().toISOString() }).execute()
		const refusal = await startPlatformDatabase(target.config).catch((error: unknown) => error)
		expect(refusal).toMatchObject({ name: 'DatabaseError', code: 'database.schema_newer' })
		await expect(getPlatformDatabase()).rejects.toBe(refusal)
		expect((await readSchemaState(database)).version).toBe(BASE + 1)
	})

	it('refuses a database whose recorded history does not match this code', async () => {
		await fresh()
		await migrateToLatest(database, withTestMigrations({ name: 'test-a', up: createTable('test_a') }))
		const renamed = withTestMigrations({ name: 'test-renamed', up: createTable('test_a') })
		await expect(migrateToLatest(database, renamed)).rejects.toMatchObject({ code: 'database.schema_mismatch' })
	})

	it('rolls back a failing migration and leaves the database at the previous version', async () => {
		await fresh()
		const failing = withTestMigrations(
			{ name: 'test-a', up: createTable('test_a') },
			{
				name: 'test-b',
				up: async (db) => {
					await createTable('test_b')(db)
					await db.insertInto('test_b').values({ id: 'written-before-the-failure' }).execute()
					throw new Error('the migration broke halfway')
				},
			},
		)
		const failure = await migrateToLatest(database, failing).catch((error: unknown) => error)
		expect(failure).toBeInstanceOf(DatabaseError)
		expect(failure).toMatchObject({ code: 'database.migration_failed' })
		expect((failure as Error).message).toContain(`Database migration ${BASE + 2} (test-b) failed and was rolled back`)
		expect((failure as Error).message).toContain(`stays at schema version ${BASE + 1}`)
		expect((failure as Error).message).toContain('the migration broke halfway')
		// 前一個 migration 已經 commit；失敗的那個連同它建立的表格和寫入的資料都 rollback。
		const state = await readSchemaState(database)
		expect(state.version).toBe(BASE + 1)
		expect(state.applied.map(applied => applied.name)).toEqual([...PLATFORM_MIGRATIONS.map(migration => migration.name), 'test-a'])
		expect(await tableExists(database, 'test_a')).toBe(true)
		expect(await tableExists(database, 'test_b')).toBe(false)
		// 修好之後再跑，從停下來的地方繼續。
		const fixed = withTestMigrations({ name: 'test-a', up: createTable('test_a') }, { name: 'test-b', up: createTable('test_b') })
		expect(await migrateToLatest(database, fixed)).toEqual({ from: BASE + 1, to: BASE + 2, applied: [BASE + 2] })
	})

	it('rolls back the bookkeeping migration itself when it fails on an empty database', async () => {
		await fresh()
		const broken: DatabaseMigration[] = [{
			version: 1,
			name: PLATFORM_MIGRATIONS[0]!.name,
			up: async (db) => {
				await PLATFORM_MIGRATIONS[0]!.up(db)
				throw new Error('broken bookkeeping')
			},
		}]
		await expect(migrateToLatest(database, broken)).rejects.toMatchObject({ code: 'database.migration_failed' })
		expect(await readSchemaState(database)).toEqual({ version: 0, applied: [] })
		expect(await tableExists(database, 'schema_migrations')).toBe(false)
	})

	it('opens the database once per process and closes it', async () => {
		target = await createTestDatabase(kind)
		await expect(getPlatformDatabase()).rejects.toThrow(/has not been started/u)
		const starting = startPlatformDatabase(target.config)
		expect(() => startPlatformDatabase(target.config)).toThrow(/already been started/u)
		// 啟動完成前取得的連線，等 migration 完成才回傳。
		const early = await getPlatformDatabase()
		expect((await readSchemaState(early)).version).toBe(BASE)
		const { database: started, migration } = await starting
		expect(started).toBe(early)
		expect(migration).toMatchObject({ from: 0, to: BASE })
		await closePlatformDatabase()
		await closePlatformDatabase()
		await expect(sql`select 1`.execute(started.db)).rejects.toThrow()
		await expect(getPlatformDatabase()).rejects.toThrow(/has not been started/u)
		// 關閉後可以再啟動，資料庫已經是最新版本。
		const restarted = await startPlatformDatabase(target.config)
		expect(restarted.migration).toEqual({ from: BASE, to: BASE, applied: [] })
	})

	// 其他連線（例如 pg_dump 或沒結束的 psql 交易）拿著表格的鎖時，migration 不會無限期等下去。
	it.runIf(kind === 'postgres')('gives up after the lock timeout when another connection holds a lock', async () => {
		await fresh()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		const holder = await target.open()
		await holder.db.transaction().execute(async (transaction) => {
			await sql`lock table schema_migrations in access exclusive mode`.execute(transaction)
			const startedAt = Date.now()
			const failure = await migrateToLatest(database, withTestMigrations({ name: 'test-a', up: createTable('test_a') }), { lockTimeoutMs: 300 }).catch((error: unknown) => error)
			expect(failure).toMatchObject({ name: 'DatabaseError', code: 'database.unavailable' })
			expect((failure as Error).message).toMatch(/lock timeout/u)
			expect(Date.now() - startedAt).toBeLessThan(5_000)
		})
		// 鎖放掉之後照常升級。
		expect(await migrateToLatest(database, withTestMigrations({ name: 'test-a', up: createTable('test_a') }))).toMatchObject({ applied: [BASE + 1] })
	})

	// Kysely 在 rollback 失敗時丟出的是 rollback 的錯誤；migration 自己的錯誤不能因此不見。
	it.runIf(kind === 'postgres')('keeps the migration error when rolling back fails too', async () => {
		await fresh()
		const admin = await target.open()
		const warn = vi.spyOn(diagnostics, 'warn').mockImplementation(() => {})
		try {
			const dies = withTestMigrations({
				name: 'test-dies',
				up: async (db) => {
					const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db)
					await sql`select pg_terminate_backend(${rows[0]!.pid})`.execute(admin.db)
					await new Promise(resolve => setTimeout(resolve, 500))
					throw new Error('the original migration failure')
				},
			})
			const failure = await migrateToLatest(database, dies).catch((error: unknown) => error)
			expect(failure).toMatchObject({ name: 'DatabaseError', code: 'database.migration_failed' })
			expect((failure as Error).message).toContain(`Database migration ${BASE + 1} (test-dies) failed, and rolling it back also failed (`)
			expect((failure as Error).message).toContain(`stays at schema version ${BASE}: the original migration failure`)
			expect(((failure as Error).cause as Error).message).toBe('the original migration failure')
		}
		finally {
			warn.mockRestore()
		}
	})
})

describe.each(TEST_DATABASE_KINDS)('concurrent migrations on %s', (kind) => {
	let bundleDirectory: string
	let child: string
	let target: TestDatabaseTarget | undefined

	beforeAll(async () => {
		// 子程序用 CommonJS 輸出：打包進去的 pg 需要真正的 require。
		bundleDirectory = mkdtempSync(join(tmpdir(), 'specdesk-db-child-'))
		child = join(bundleDirectory, 'migrate.cjs')
		await build({ entryPoints: [join(import.meta.dirname, 'support', 'database-migrate-child.ts')], bundle: true, platform: 'node', format: 'cjs', target: 'node24', outfile: child, logLevel: 'silent' })
	})
	afterEach(async () => {
		await target?.dispose()
	})
	afterAll(() => {
		rmSync(bundleDirectory, { recursive: true, force: true })
	})

	function runChild(environment: Record<string, string>): Promise<{ status: number | null; line: string }> {
		return new Promise((resolve, reject) => {
			const migrate = spawn(process.execPath, [child], { env: { ...process.env, ...environment }, stdio: ['ignore', 'pipe', 'pipe'] })
			let output = ''
			migrate.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
			migrate.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
			migrate.once('error', reject)
			migrate.once('exit', status => resolve({ status, line: output.trim() }))
		})
	}

	it('lets two processes start on the same empty database; every version is applied exactly once', async () => {
		target = await createTestDatabase(kind)
		const environment: Record<string, string> = target.config.kind === 'sqlite'
			? { SPECDESK_HOME: join(target.home, 'data') }
			: { SPECDESK_HOME: target.home, SPECDESK_DATABASE_URL: target.config.url.reveal() }
		const results = await Promise.all([runChild(environment), runChild(environment)])
		for (const result of results) expect(result, result.line).toMatchObject({ status: 0 })
		const reports = results.map(result => JSON.parse(result.line.split('\n').at(-1)!) as { result: { applied: number[]; to: number } })
		for (const report of reports) expect(report.result.to).toBe(BASE + 1)
		// 兩個程序套用的版本合起來剛好每個一次。
		const applied = reports.flatMap(report => report.result.applied).sort((a, b) => a - b)
		expect(applied).toEqual(Array.from({ length: BASE + 1 }, (_, index) => index + 1))
		const database = await target.open()
		const state = await readSchemaState(database)
		expect(state.applied.map(entry => entry.version)).toEqual(applied)
	}, 30_000)

	// 兩個程序同時開啟一個全新的 SQLite 檔案時，後到的那個切換成 WAL 會立刻得到「database is locked」，
	// SQLite 不會為這個動作呼叫 busy handler（`connection.ts` 自己重試）。競爭不一定每次都發生，所以跑幾輪。
	it.runIf(kind === 'sqlite')('opens a brand-new SQLite file from several processes at once', async () => {
		for (let round = 0; round < 6; round += 1) {
			const roundTarget = await createTestDatabase(kind)
			try {
				const environment = { SPECDESK_HOME: join(roundTarget.home, 'data'), SPECDESK_TEST_MIGRATION_HOLD_MS: '0' }
				const results = await Promise.all([runChild(environment), runChild(environment), runChild(environment)])
				for (const result of results) expect(result, `round ${round}: ${result.line}`).toMatchObject({ status: 0 })
			}
			finally {
				await roundTarget.dispose()
			}
		}
	}, 60_000)
})
