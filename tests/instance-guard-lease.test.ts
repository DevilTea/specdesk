import { sql } from 'kysely'
import { afterEach, describe, expect, it } from 'vitest'

import { openDatabase, type PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest, readSchemaState, type DatabaseMigration } from '../src/platform/database/migrator'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import {
	acquireDatabaseLease,
	createInstanceHolder,
	databaseClock,
	INSTANCE_LEASE_HEARTBEAT_MS,
	INSTANCE_LEASE_TTL_MS,
	InstanceGuardError,
	leaseTableExists,
	readDatabaseLease,
	type DatabaseLeaseOptions,
	type InstanceHolder,
} from '../src/platform/instance-guard'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'

/**
 * 實例守衛的資料庫部分（D194）：一列有心跳的租約。資料目錄不同、但用同一個平台資料庫的第二個實例，在租約
 * 有效時被拒絕，到期後可以接手；正常結束時釋放；SQLite 和 PostgreSQL 兩邊都跑（D120）。時間全部注入。
 */

const targets: TestDatabaseTarget[] = []

afterEach(async () => {
	await closePlatformDatabase()
	await Promise.all(targets.splice(0).map(target => target.dispose()))
})

async function migratedDatabase(kind: TestDatabaseTarget['kind']): Promise<{ target: TestDatabaseTarget; first: PlatformDatabase; second: PlatformDatabase }> {
	const target = await createTestDatabase(kind)
	targets.push(target)
	const first = await target.open()
	await migrateToLatest(first, PLATFORM_MIGRATIONS)
	// 另一個實例（不同的資料目錄）用自己的連線。
	const second = await target.open()
	return { target, first, second }
}

function holderFor(dataDirectory: string): InstanceHolder {
	return createInstanceHolder({ dataDirectory })
}

/** 可以手動推進的資料庫時鐘和單調時鐘。 */
function fakeClocks(start = 1_800_000_000_000) {
	const state = { now: start, monotonic: 0 }
	return {
		state,
		advance(ms: number) {
			state.now += ms
			state.monotonic += ms
		},
		options: { clock: async () => state.now, monotonic: () => state.monotonic, autoRenew: false } satisfies Partial<DatabaseLeaseOptions>,
	}
}

const noLoss = () => { throw new Error('the lease was unexpectedly lost') }

describe.each(TEST_DATABASE_KINDS)('the platform database lease (D194) on %s', (kind) => {
	it('uses a 60 s lease renewed every 10 s', () => {
		expect(INSTANCE_LEASE_TTL_MS).toBe(60_000)
		expect(INSTANCE_LEASE_HEARTBEAT_MS).toBe(10_000)
	})

	it('refuses a second instance with another data directory while the lease is valid, and lets it take over after expiry', async () => {
		const { first, second } = await migratedDatabase(kind)
		const clocks = fakeClocks()
		const a = holderFor('/data/a')
		const leaseA = await acquireDatabaseLease(first, { holder: a, ...clocks.options, onLost: noLoss })
		expect(await readDatabaseLease(first)).toMatchObject({ instanceId: a.instanceId, holder: a, expiresAt: clocks.state.now + INSTANCE_LEASE_TTL_MS })

		const b = holderFor('/data/b')
		clocks.advance(INSTANCE_LEASE_TTL_MS - 1)
		const refused = await acquireDatabaseLease(second, { holder: b, ...clocks.options, onLost: noLoss }).catch((error: unknown) => error)
		expect(refused).toBeInstanceOf(InstanceGuardError)
		expect(refused).toMatchObject({ code: 'instance.database_lease_held' })
		expect((refused as Error).message).toContain(a.instanceId)
		expect((refused as Error).message).toContain('/data/a')
		expect((refused as Error).message).toContain('D194')
		expect((await readDatabaseLease(first))?.instanceId).toBe(a.instanceId)

		// 到期之後（A 崩潰，沒有再續約）B 可以接手。
		clocks.advance(2)
		const leaseB = await acquireDatabaseLease(second, { holder: b, ...clocks.options, onLost: noLoss })
		expect(await readDatabaseLease(first)).toMatchObject({ instanceId: b.instanceId, holder: b })
		await leaseB.release()
		expect(leaseA.held).toBe(true)
	})

	it('keeps a renewed lease valid past its first expiry', async () => {
		const { first, second } = await migratedDatabase(kind)
		const clocks = fakeClocks()
		const lease = await acquireDatabaseLease(first, { holder: holderFor('/data/a'), ...clocks.options, onLost: noLoss })
		clocks.advance(INSTANCE_LEASE_HEARTBEAT_MS)
		await lease.renew()
		expect(lease.expiresAt).toBe(clocks.state.now + INSTANCE_LEASE_TTL_MS)
		clocks.advance(INSTANCE_LEASE_TTL_MS - INSTANCE_LEASE_HEARTBEAT_MS + 1)
		await expect(acquireDatabaseLease(second, { holder: holderFor('/data/b'), ...clocks.options, onLost: noLoss })).rejects.toMatchObject({ code: 'instance.database_lease_held' })
	})

	it('releases on clean shutdown so the next instance starts at once, and never deletes another instance\'s lease', async () => {
		const { first, second } = await migratedDatabase(kind)
		const clocks = fakeClocks()
		const a = await acquireDatabaseLease(first, { holder: holderFor('/data/a'), ...clocks.options, onLost: noLoss })
		await a.release()
		expect(a.held).toBe(false)
		expect(await readDatabaseLease(first)).toBeUndefined()
		const b = await acquireDatabaseLease(second, { holder: holderFor('/data/b'), ...clocks.options, onLost: noLoss })
		await a.release()
		expect((await readDatabaseLease(first))?.instanceId).toBe(b.holder.instanceId)
	})

	it('stops a holder whose expired lease another instance took over', async () => {
		const { first, second } = await migratedDatabase(kind)
		const clocks = fakeClocks()
		const lost: InstanceGuardError[] = []
		const a = await acquireDatabaseLease(first, { holder: holderFor('/data/a'), ...clocks.options, onLost: error => lost.push(error) })
		clocks.advance(INSTANCE_LEASE_TTL_MS + 1)
		const b = await acquireDatabaseLease(second, { holder: holderFor('/data/b'), ...clocks.options, onLost: noLoss })
		await a.renew()
		expect(lost.map(error => error.code)).toEqual(['instance.database_lease_lost'])
		expect(lost[0]!.message).toContain(b.holder.instanceId)
		expect(a.held).toBe(false)
		// 被接手的實例不會改到新的租約。
		await a.renew()
		await a.release()
		expect((await readDatabaseLease(first))?.instanceId).toBe(b.holder.instanceId)
	})

	it('stops a holder that cannot renew for the lease duration minus one heartbeat, before anyone may take over', async () => {
		const { first } = await migratedDatabase(kind)
		const clocks = fakeClocks()
		const lost: InstanceGuardError[] = []
		let failing = false
		const options = {
			...clocks.options,
			clock: async () => {
				if (failing) throw new Error('connection refused')
				return clocks.state.now
			},
		}
		const lease = await acquireDatabaseLease(first, { holder: holderFor('/data/a'), ...options, onLost: error => lost.push(error) })
		failing = true
		clocks.advance(INSTANCE_LEASE_TTL_MS - INSTANCE_LEASE_HEARTBEAT_MS - 1)
		await lease.renew()
		expect(lost).toEqual([])
		expect(lease.held).toBe(true)
		clocks.advance(1)
		await lease.renew()
		expect(lost.map(error => error.code)).toEqual(['instance.database_lease_lost'])
		expect(lease.held).toBe(false)
		// 停止的時間早於別人能接手的時間（到期時間是最後一次成功續約的時間加上效期）。
		expect(clocks.state.now).toBeLessThan(lease.expiresAt)
	})

	it('lets exactly one of two instances starting at the same time take the lease', async () => {
		const { first, second } = await migratedDatabase(kind)
		const clocks = fakeClocks()
		const results = await Promise.allSettled([
			acquireDatabaseLease(first, { holder: holderFor('/data/a'), ...clocks.options, onLost: noLoss }),
			acquireDatabaseLease(second, { holder: holderFor('/data/b'), ...clocks.options, onLost: noLoss }),
		])
		expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
		expect(results.filter(result => result.status === 'rejected').map(result => (result as PromiseRejectedResult).reason)).toEqual([expect.objectContaining({ code: 'instance.database_lease_held' })])
	})

	it('renews on its own every heartbeat', async () => {
		const { first } = await migratedDatabase(kind)
		const lease = await acquireDatabaseLease(first, { holder: holderFor('/data/a'), ttlMs: 400, heartbeatMs: 50, onLost: noLoss })
		const initial = (await readDatabaseLease(first))!.heartbeatAt
		await new Promise(resolve => setTimeout(resolve, 200))
		expect((await readDatabaseLease(first))!.heartbeatAt).toBeGreaterThan(initial)
		await lease.release()
	})
})

describe.each(TEST_DATABASE_KINDS)('server startup with the lease (D194) on %s', (kind) => {
	it('creates the lease table with the migrations on a new database, then takes the lease', async () => {
		const target = await createTestDatabase(kind)
		targets.push(target)
		const probe = await target.open()
		expect(await leaseTableExists(probe)).toBe(false)
		const calls: string[] = []
		let lease: Awaited<ReturnType<typeof acquireDatabaseLease>> | undefined
		await startPlatformDatabase(target.config, {
			guard: async (database) => {
				if (!await leaseTableExists(database)) {
					calls.push('table_missing')
					return { status: 'table_missing' }
				}
				calls.push('acquired')
				const acquired = await acquireDatabaseLease(database, { holder: holderFor('/data/a'), autoRenew: false, onLost: noLoss })
				lease = acquired
				return { status: 'acquired', release: () => acquired.release() }
			},
		})
		expect(calls).toEqual(['table_missing', 'acquired'])
		expect((await readDatabaseLease(probe))?.instanceId).toBe(lease!.holder.instanceId)
		await lease!.release()
	})

	it('refuses before migrating while another instance holds a valid lease, and changes nothing', async () => {
		const target = await createTestDatabase(kind)
		targets.push(target)
		const other = await target.open()
		await migrateToLatest(other, PLATFORM_MIGRATIONS)
		const held = await acquireDatabaseLease(other, { holder: holderFor('/data/other'), autoRenew: false, onLost: noLoss })
		// 新版本的程式多了一個 migration；租約有效時不能套用。
		const newer: DatabaseMigration = { version: PLATFORM_MIGRATIONS.length + 1, name: 'newer', up: async (db) => { await db.schema.createTable('newer').addColumn('id', 'text', column => column.primaryKey()).execute() } }
		const started = startPlatformDatabase(target.config, {
			migrations: [...PLATFORM_MIGRATIONS, newer],
			guard: async (database) => {
				const acquired = await acquireDatabaseLease(database, { holder: holderFor('/data/new'), autoRenew: false, onLost: noLoss })
				return { status: 'acquired', release: () => acquired.release() }
			},
		})
		await expect(started).rejects.toMatchObject({ code: 'instance.database_lease_held' })
		expect((await readSchemaState(other)).version).toBe(PLATFORM_MIGRATIONS.length)
		expect((await readDatabaseLease(other))?.instanceId).toBe(held.holder.instanceId)
	})
})

describe.each(TEST_DATABASE_KINDS)('startup failures after the lease was taken (D194) on %s', (kind) => {
	it.each([
		['a migration fails', 'failing'],
		['the database is newer than this specdesk', 'newer'],
	] as const)('releases the lease before closing the database when %s', async (_label, failure) => {
		const target = await createTestDatabase(kind)
		targets.push(target)
		const probe = await target.open()
		await migrateToLatest(probe, PLATFORM_MIGRATIONS)
		if (failure === 'newer')
			await probe.db.insertInto('schema_migrations').values({ version: 99, name: 'from-a-newer-specdesk', applied_at: new Date().toISOString() }).execute()
		const failing: DatabaseMigration = { version: PLATFORM_MIGRATIONS.length + 1, name: 'failing', up: async () => { throw new Error('the migration failed') } }
		let taken: string | undefined
		const started = startPlatformDatabase(target.config, {
			migrations: failure === 'failing' ? [...PLATFORM_MIGRATIONS, failing] : PLATFORM_MIGRATIONS,
			guard: async (database) => {
				const acquired = await acquireDatabaseLease(database, { holder: holderFor('/data/a'), autoRenew: false, onLost: noLoss })
				taken = acquired.holder.instanceId
				return { status: 'acquired', release: () => acquired.release() }
			},
		})
		await expect(started).rejects.toMatchObject({ code: failure === 'failing' ? 'database.migration_failed' : 'database.schema_newer' })
		expect(taken).toBeDefined()
		// 租約已經釋放：重新啟動不必等 60 秒，也不會被自己剛才的租約擋住。
		expect(await readDatabaseLease(probe)).toBeUndefined()
	})
})

/** 等 `condition` 成立，最多 `ms` 毫秒。 */
async function waitFor(condition: () => boolean, ms: number): Promise<void> {
	const deadline = performance.now() + ms
	while (!condition() && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
}

describe.each(TEST_DATABASE_KINDS)('a renewal that hangs or fails slowly (D194) on %s', (kind) => {
	const ttlMs = 600
	const heartbeatMs = 100

	/**
	 * A 取得租約之後，續約的資料庫時鐘查詢依 `behavior` 卡住或慢慢失敗；B 用真正的資料庫時鐘每 10 毫秒試一次。
	 * 回傳 A 停止和 B 接手的時間（單調時鐘）。
	 */
	async function race(behavior: (database: PlatformDatabase) => Promise<number>, extra: Partial<DatabaseLeaseOptions> = {}): Promise<{ acquiredAt: number; lostAt: number | undefined; tookOverAt: number }> {
		const { first, second } = await migratedDatabase(kind)
		let renewing = false
		let lostAt: number | undefined
		const lease = await acquireDatabaseLease(first, {
			holder: holderFor('/data/a'),
			ttlMs,
			heartbeatMs,
			clock: database => renewing ? behavior(database) : databaseClock(database),
			onLost: () => { lostAt = performance.now() },
			...extra,
		})
		const acquiredAt = performance.now()
		renewing = true
		let tookOverAt: number | undefined
		const b = holderFor('/data/b')
		while (tookOverAt === undefined && performance.now() - acquiredAt < ttlMs * 3) {
			try {
				const taken = await acquireDatabaseLease(second, { holder: b, ttlMs, heartbeatMs, autoRenew: false, onLost: noLoss })
				tookOverAt = performance.now()
				await taken.release()
			}
			catch (error) {
				if ((error as { code?: string }).code !== 'instance.database_lease_held') throw error
				await new Promise(resolve => setTimeout(resolve, 10))
			}
		}
		await waitFor(() => lostAt !== undefined, 50)
		expect(lease.held).toBe(lostAt === undefined)
		return { acquiredAt, lostAt, tookOverAt: tookOverAt! }
	}

	it('stops before another instance can take over when renewals never answer', async () => {
		const result = await race(() => new Promise<number>(() => {}))
		expect(result.tookOverAt).toBeDefined()
		expect(result.lostAt, 'A never stopped although B took the lease over').toBeDefined()
		expect(result.lostAt!).toBeLessThan(result.tookOverAt)
		// 看門狗在最後一次成功（取得）之後「效期 − 一次心跳」觸發。
		expect(result.lostAt! - result.acquiredAt).toBeLessThan(ttlMs)
	})

	it('stops through the watchdog alone, even when one renewal attempt may hang longer than the lease', async () => {
		const result = await race(() => new Promise<number>(() => {}), { attemptTimeoutMs: ttlMs * 10 })
		expect(result.lostAt, 'A never stopped although B took the lease over').toBeDefined()
		expect(result.lostAt!).toBeLessThan(result.tookOverAt)
	})

	it('stops before another instance can take over when renewals fail slowly', async () => {
		const slowFailure = () => new Promise<number>((_resolve, reject) => setTimeout(() => reject(new Error('connection reset')), heartbeatMs * 2.5))
		const result = await race(slowFailure)
		expect(result.lostAt, 'A never stopped although B took the lease over').toBeDefined()
		expect(result.lostAt!).toBeLessThan(result.tookOverAt)
	})

	it('releases promptly even while a renewal hangs', async () => {
		// 釋放最多等進行中的那次續約逾時（一次心跳），再加一個 DELETE，上限是三次心跳。這個測試把心跳拉長到 400 毫秒：
		// 心跳 100 毫秒時上限只有 300 毫秒，CI 的 PostgreSQL 光是 DELETE 就量到過 200 毫秒（issue #108）。效期跟著拉長，
		// 看門狗不會在量測的期間介入。
		const slowHeartbeatMs = 400
		const { first } = await migratedDatabase(kind)
		let hang = false
		const lease = await acquireDatabaseLease(first, {
			holder: holderFor('/data/a'),
			ttlMs: slowHeartbeatMs * 10,
			heartbeatMs: slowHeartbeatMs,
			clock: database => hang ? new Promise<number>(() => {}) : databaseClock(database),
			onLost: () => {},
		})
		hang = true
		await new Promise(resolve => setTimeout(resolve, slowHeartbeatMs + 20))
		const started = performance.now()
		await lease.release()
		expect(performance.now() - started).toBeLessThan(slowHeartbeatMs * 3)
		expect(await readDatabaseLease(first)).toBeUndefined()
	})
})

describe.runIf(TEST_DATABASE_KINDS.includes('postgres'))('the lease connection on PostgreSQL', () => {
	it('times out a query the database does not answer in time', async () => {
		const target = await createTestDatabase('postgres')
		targets.push(target)
		const lease = await openDatabase(target.config, { max: 1, queryTimeoutMs: 200, keepAlive: true })
		try {
			const started = performance.now()
			await expect(sql`select pg_sleep(2)`.execute(lease.db)).rejects.toThrow(/timeout/iu)
			expect(performance.now() - started).toBeLessThan(1500)
		}
		finally {
			await lease.close()
		}
	})
})
