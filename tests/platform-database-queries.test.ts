import type { Generated, Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest, type DatabaseMigration } from '../src/platform/database/migrator'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'

// 驗收依據：29 §5、D120（SQL 只用兩者共通的部分，透過支援兩種方言的 query builder 存取；同一套測試兩邊
// 都跑）。這裡的每個期望值都是寫死的常數，同一組期望在 SQLite 和 PostgreSQL 都通過，就表示兩邊的結果相同。
// 表格只用 `connection.ts` 開頭列出的共通型別。

interface TestSchema {
	test_owners: { id: string; name: string }
	test_items: {
		id: string
		owner_id: string
		label: string
		position: number
		created_ms: number
		weight: number | null
		archived: Generated<number>
		note: string | null
		payload: Uint8Array | null
	}
}

const TEST_TABLES: DatabaseMigration = {
	version: PLATFORM_MIGRATIONS.length + 1,
	name: 'test-round-trip',
	up: async (db) => {
		await db.schema.createTable('test_owners')
			.addColumn('id', 'text', column => column.primaryKey())
			.addColumn('name', 'text', column => column.notNull().unique())
			.execute()
		await db.schema.createTable('test_items')
			.addColumn('id', 'text', column => column.primaryKey())
			.addColumn('owner_id', 'text', column => column.notNull().references('test_owners.id').onDelete('cascade'))
			.addColumn('label', 'text', column => column.notNull())
			.addColumn('position', 'integer', column => column.notNull())
			.addColumn('created_ms', 'bigint', column => column.notNull())
			.addColumn('weight', 'double precision')
			.addColumn('archived', 'integer', column => column.notNull().defaultTo(0))
			.addColumn('note', 'text')
			.addColumn('payload', 'bytea')
			.execute()
		await db.schema.createIndex('test_items_owner_position').on('test_items').columns(['owner_id', 'position']).execute()
	},
}

// 2026-11-24T00:00:00.000Z 的毫秒數，超過 32 位元整數的範圍。
const CREATED_MS = 1_795_478_400_000

describe.each(TEST_DATABASE_KINDS)('the same queries give the same results on %s', (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let db: Kysely<TestSchema>

	beforeAll(async () => {
		target = await createTestDatabase(kind)
		database = await target.open()
		await migrateToLatest(database, [...PLATFORM_MIGRATIONS, TEST_TABLES])
		db = database.db as unknown as Kysely<TestSchema>
		await db.insertInto('test_owners').values([{ id: 'o1', name: 'Ada' }, { id: 'o2', name: 'Grace' }]).execute()
		await db.insertInto('test_items').values([
			{ id: 'i1', owner_id: 'o1', label: 'Alpha', position: 2, created_ms: CREATED_MS, weight: 1.5, archived: 0, note: null, payload: null },
			{ id: 'i2', owner_id: 'o1', label: 'beta', position: 1, created_ms: CREATED_MS + 1, weight: null, archived: 1, note: '中文 ✓ émoji 🚀', payload: new Uint8Array([0, 1, 254, 255]) },
			{ id: 'i3', owner_id: 'o2', label: 'Gamma', position: 3, created_ms: CREATED_MS + 2, weight: -0.25, archived: 0, note: '', payload: null },
		]).execute()
	})
	afterAll(async () => {
		await target?.dispose()
	})

	it('reads back every common type unchanged', async () => {
		const rows = await db.selectFrom('test_items').selectAll().orderBy('position').execute()
		expect(rows.map(row => ({ ...row, payload: row.payload === null ? null : [...row.payload] }))).toEqual([
			{ id: 'i2', owner_id: 'o1', label: 'beta', position: 1, created_ms: CREATED_MS + 1, weight: null, archived: 1, note: '中文 ✓ émoji 🚀', payload: [0, 1, 254, 255] },
			{ id: 'i1', owner_id: 'o1', label: 'Alpha', position: 2, created_ms: CREATED_MS, weight: 1.5, archived: 0, note: null, payload: null },
			{ id: 'i3', owner_id: 'o2', label: 'Gamma', position: 3, created_ms: CREATED_MS + 2, weight: -0.25, archived: 0, note: '', payload: null },
		])
		expect(typeof rows[0]!.created_ms).toBe('number')
		expect(rows[0]!.payload).toBeInstanceOf(Uint8Array)
	})

	it('filters, joins, groups and counts the same way', async () => {
		expect(await db.selectFrom('test_items').select('id').where('label', '=', 'alpha').execute()).toEqual([])
		expect(await db.selectFrom('test_items').select('id').where('note', 'is', null).execute()).toEqual([{ id: 'i1' }])
		expect(await db.selectFrom('test_items').select('id').where('created_ms', '>', CREATED_MS).orderBy('created_ms', 'desc').execute()).toEqual([{ id: 'i3' }, { id: 'i2' }])
		expect(await db.selectFrom('test_items').select('id').where('id', 'in', ['i1', 'i3']).orderBy('id').execute()).toEqual([{ id: 'i1' }, { id: 'i3' }])
		const counts = await db.selectFrom('test_items')
			.innerJoin('test_owners', 'test_owners.id', 'test_items.owner_id')
			.select(eb => ['test_owners.name', eb.fn.countAll<number>().as('items'), eb.fn.max('test_items.position').as('last')])
			.groupBy('test_owners.name')
			.orderBy('test_owners.name')
			.execute()
		expect(counts).toEqual([{ name: 'Ada', items: 2, last: 2 }, { name: 'Grace', items: 1, last: 3 }])
		const total = await db.selectFrom('test_items').select(eb => eb.fn.countAll<number>().as('total')).executeTakeFirstOrThrow()
		expect(total).toEqual({ total: 3 })
		expect(await db.selectFrom('test_items').select('id').orderBy('position').limit(1).offset(1).execute()).toEqual([{ id: 'i1' }])
	})

	// sum() 和 avg() 在 PostgreSQL 回傳 numeric（pg 讀成字串）；慣例是在 SQL 裡把 sum 轉成 bigint、avg 轉成
	// double precision（`connection.ts` 開頭）。
	it('sums and averages to the same numbers when the result is cast as the convention says', async () => {
		const row = await db.selectFrom('test_items').select(eb => [
			eb.cast<number>(eb.fn.sum('created_ms'), 'bigint').as('total_ms'),
			eb.cast<number>(eb.fn.sum('position'), 'bigint').as('total_position'),
			eb.cast<number>(eb.fn.avg('position'), 'double precision').as('mean_position'),
			eb.cast<number>(eb.fn.avg('weight'), 'double precision').as('mean_weight'),
		]).executeTakeFirstOrThrow()
		expect(row).toEqual({ total_ms: 3 * CREATED_MS + 3, total_position: 6, mean_position: 2, mean_weight: 0.625 })
		const empty = await db.selectFrom('test_items').where('id', '=', 'nothing').select(eb => [
			eb.cast<number | null>(eb.fn.sum('position'), 'bigint').as('total'),
			eb.cast<number | null>(eb.fn.avg('position'), 'double precision').as('mean'),
		]).executeTakeFirstOrThrow()
		expect(empty).toEqual({ total: null, mean: null })
		// 不轉型時兩邊就不一樣：這正是需要這條慣例的原因。
		const uncast = await db.selectFrom('test_items').select(eb => [eb.fn.sum<string | number>('created_ms').as('total_ms'), eb.fn.avg<string | number>('position').as('mean_position')]).executeTakeFirstOrThrow()
		expect([typeof uncast.total_ms, typeof uncast.mean_position]).toEqual(kind === 'postgres' ? ['string', 'string'] : ['number', 'number'])
	})

	it('updates, upserts and returns rows the same way', async () => {
		await db.transaction().execute(async (transaction) => {
			const updated = await transaction.updateTable('test_items').set({ archived: 1 }).where('owner_id', '=', 'o2').returning(['id', 'archived']).execute()
			expect(updated).toEqual([{ id: 'i3', archived: 1 }])
			const upserted = await transaction.insertInto('test_owners').values({ id: 'o2', name: 'Grace Hopper' })
				.onConflict(conflict => conflict.column('id').doUpdateSet(eb => ({ name: eb.ref('excluded.name') })))
				.returning(['id', 'name'])
				.execute()
			expect(upserted).toEqual([{ id: 'o2', name: 'Grace Hopper' }])
			const ignored = await transaction.insertInto('test_owners').values({ id: 'o2', name: 'Ignored' }).onConflict(conflict => conflict.column('id').doNothing()).execute()
			expect(ignored.map(result => Number(result.numInsertedOrUpdatedRows ?? 0))).toEqual([0])
			throw new Error('roll back the changes above')
		}).catch((error: unknown) => {
			if (!(error instanceof Error) || error.message !== 'roll back the changes above') throw error
		})
		// 交易 rollback 之後，上面的修改都不在。
		expect(await db.selectFrom('test_owners').select(['id', 'name']).orderBy('id').execute()).toEqual([{ id: 'o1', name: 'Ada' }, { id: 'o2', name: 'Grace' }])
		expect(await db.selectFrom('test_items').select('archived').where('id', '=', 'i3').executeTakeFirstOrThrow()).toEqual({ archived: 0 })
	})

	it('enforces primary keys, unique constraints, not-null and foreign keys', async () => {
		await expect(db.insertInto('test_owners').values({ id: 'o1', name: 'Duplicate id' }).execute()).rejects.toThrow()
		await expect(db.insertInto('test_owners').values({ id: 'o3', name: 'Ada' }).execute()).rejects.toThrow()
		await expect(db.insertInto('test_items').values({ id: 'i9', owner_id: 'nobody', label: 'Orphan', position: 9, created_ms: CREATED_MS }).execute()).rejects.toThrow()
		await expect(db.insertInto('test_items').values({ id: 'i9', owner_id: 'o1', label: null as unknown as string, position: 9, created_ms: CREATED_MS }).execute()).rejects.toThrow()
		expect(await db.selectFrom('test_items').select(eb => eb.fn.countAll<number>().as('total')).executeTakeFirstOrThrow()).toEqual({ total: 3 })
	})

	it('cascades deletes through foreign keys', async () => {
		await db.transaction().execute(async (transaction) => {
			await transaction.deleteFrom('test_owners').where('id', '=', 'o1').execute()
			expect(await transaction.selectFrom('test_items').select('id').orderBy('id').execute()).toEqual([{ id: 'i3' }])
			throw new Error('keep the rows')
		}).catch((error: unknown) => {
			if (!(error instanceof Error) || error.message !== 'keep the rows') throw error
		})
		expect(await db.selectFrom('test_items').select('id').orderBy('id').execute()).toEqual([{ id: 'i1' }, { id: 'i2' }, { id: 'i3' }])
	})

	it('rejects integers outside the safe range instead of losing precision', async () => {
		const unsafe = '9007199254740993'
		await db.insertInto('test_items').values({ id: 'big', owner_id: 'o1', label: 'Big', position: 0, created_ms: unsafe as unknown as number }).execute()
		try {
			await expect(db.selectFrom('test_items').select('created_ms').where('id', '=', 'big').execute()).rejects.toThrow()
		}
		finally {
			await db.deleteFrom('test_items').where('id', '=', 'big').execute()
		}
	})
})
