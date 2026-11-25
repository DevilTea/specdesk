import { sql, type Kysely } from 'kysely'

import { diagnostics } from '../../logging/diagnostics'
import { describeError, type PlatformDatabase } from '../database/connection'
import type { PlatformSchema } from '../database/schema'
import { InstanceGuardError } from './errors'
import { describeInstanceHolder, parseInstanceHolder, type InstanceHolder } from './holder'

/**
 * 實例守衛的資料庫部分（D194）：平台資料庫裡一列租約，記錄持有的實例和心跳時間。另一個實例的租約還沒到期時
 * 拒絕啟動；到期的租約可以接手。資料目錄不同、但連到同一個 PostgreSQL 的兩個實例因此不會同時執行。代價是
 * 崩潰之後重新啟動要等租約到期（D194 接受的代價）。
 *
 * 時間（{@link INSTANCE_LEASE_TTL_MS}、{@link INSTANCE_LEASE_HEARTBEAT_MS}）：
 *
 * - 租約效期 60 秒：崩潰後重新啟動最多等這麼久。太短的話，資料庫短暫斷線、PostgreSQL 重新啟動、事件迴圈被
 *   同步的 SQLite busy 等待（最多 5 秒，`connection.ts`）卡住，都可能讓執行中的實例失去租約。
 * - 每 10 秒續約一次：到期前可以連續失敗 5 次。
 * - 執行中的實例從最後一次成功續約「開始」的時間算起，超過「效期減一次心跳」（50 秒）還沒續約成功，就認定
 *   自己失去租約並停止（{@link DatabaseLeaseOptions.onLost}），比其他實例能接手的時間早一次心跳。這段時間用
 *   程序自己的單調時鐘量，不受系統時間調整影響；續約寫下的到期時間是資料庫時鐘的「讀取當下 + 效期」，不早於
 *   續約開始的時間加上效期，所以停止一定發生在別人能接手之前。
 *
 * 時鐘：到期時間的寫入和比較都用資料庫的時鐘（PostgreSQL 的 `clock_timestamp()`），不同主機的實例之間有時鐘
 * 誤差也不影響判斷。SQLite 在本機，資料庫的時鐘就是本機時鐘。
 *
 * 租約表格 `instance_lease` 在 migration 之前就會讀寫（伺服器要先確認沒有其他實例，才能升級 schema），所以
 * **這個表格建立之後不能再修改**；需要更多欄位時另建表格。
 */
export const INSTANCE_LEASE_TTL_MS = 60_000
export const INSTANCE_LEASE_HEARTBEAT_MS = 10_000
export const INSTANCE_LEASE_TABLE = 'instance_lease'
/** 整個平台只有一列租約。 */
export const PLATFORM_LEASE_ID = 'platform'

export type InstanceLeaseRow = Readonly<{
	instanceId: string
	holder: InstanceHolder | undefined
	acquiredAt: number
	heartbeatAt: number
	expiresAt: number
}>

export type DatabaseLeaseOptions = Readonly<{
	holder: InstanceHolder
	/** 租約效期（毫秒），預設 {@link INSTANCE_LEASE_TTL_MS}。 */
	ttlMs?: number
	/** 續約間隔（毫秒），預設 {@link INSTANCE_LEASE_HEARTBEAT_MS}；不能超過效期的一半。 */
	heartbeatMs?: number
	/**
	 * 失去租約時呼叫一次（被其他實例接手，或太久沒有續約成功）。呼叫之後不再續約。伺服器在這裡立刻結束，
	 * 不再寫入任何東西。
	 */
	onLost: (error: InstanceGuardError) => void
	/** 資料庫時鐘（毫秒）；只給測試替換。 */
	clock?: (database: PlatformDatabase) => Promise<number>
	/** 單調時鐘（毫秒）；只給測試替換。 */
	monotonic?: () => number
	/** false 時不自動續約，由呼叫端呼叫 `renew()`；只給測試用。 */
	autoRenew?: boolean
}>

export type DatabaseLease = Readonly<{
	holder: InstanceHolder
	readonly held: boolean
	/** 最近一次成功取得或續約後的到期時間（資料庫時鐘，毫秒）。 */
	readonly expiresAt: number
	/** 續約一次（自動續約也是呼叫它）。失去租約時呼叫 `onLost`，不丟出錯誤。 */
	renew(): Promise<void>
	/** 停止續約並刪除自己的租約列（別人的不動）。重複呼叫沒有作用。 */
	release(): Promise<void>
}>

type LeaseExecutor = Kysely<PlatformSchema>

/** 資料庫的時鐘（毫秒）。 */
export async function databaseClock(database: PlatformDatabase): Promise<number> {
	if (database.kind === 'sqlite') return Date.now()
	const { rows } = await sql<{ now_ms: number }>`select cast(floor(extract(epoch from clock_timestamp()) * 1000) as bigint) as now_ms`.execute(database.db)
	const value = Number(rows[0]?.now_ms)
	if (!Number.isSafeInteger(value)) throw new Error('The database did not return its current time.')
	return value
}

/**
 * 租約表格是否已經存在。全新的資料庫，或比租約更早的版本，要等 migration 建立表格之後才能取得租約
 * （`runtime.ts`）。和 `migrator.ts` 一樣，兩種資料庫查詢表格目錄的方式不同。
 */
export async function leaseTableExists(database: PlatformDatabase): Promise<boolean> {
	const query = database.kind === 'sqlite'
		? sql<{ present: number }>`select count(*) as present from sqlite_master where type = 'table' and name = ${INSTANCE_LEASE_TABLE}`
		: sql<{ present: number }>`select count(*) as present from information_schema.tables where table_schema = current_schema() and table_name = ${INSTANCE_LEASE_TABLE}`
	const { rows } = await query.execute(database.db)
	return Number(rows[0]?.present ?? 0) > 0
}

/** 目前的租約列；沒有時回傳 undefined。 */
export async function readDatabaseLease(database: PlatformDatabase): Promise<InstanceLeaseRow | undefined> {
	return await readRow(database.db)
}

async function readRow(executor: LeaseExecutor): Promise<InstanceLeaseRow | undefined> {
	const row = await executor.selectFrom(INSTANCE_LEASE_TABLE).selectAll().where('id', '=', PLATFORM_LEASE_ID).executeTakeFirst()
	if (!row) return undefined
	let holder: InstanceHolder | undefined
	try { holder = parseInstanceHolder(JSON.parse(row.holder) as unknown) }
	catch { holder = undefined }
	return Object.freeze({ instanceId: row.instance_id, holder, acquiredAt: Number(row.acquired_at), heartbeatAt: Number(row.heartbeat_at), expiresAt: Number(row.expires_at) })
}

/**
 * 取得平台資料庫的租約：沒有租約時建立；另一個實例的租約已經到期時接手；還沒到期時丟出
 * `instance.database_lease_held`。建立和接手都以比較後寫入的方式進行，兩個實例同時啟動時只有一邊成功。
 * 租約表格必須已經存在（{@link leaseTableExists}）。
 */
export async function acquireDatabaseLease(database: PlatformDatabase, options: DatabaseLeaseOptions): Promise<DatabaseLease> {
	const ttlMs = options.ttlMs ?? INSTANCE_LEASE_TTL_MS
	const heartbeatMs = options.heartbeatMs ?? INSTANCE_LEASE_HEARTBEAT_MS
	if (!(Number.isSafeInteger(ttlMs) && ttlMs > 0 && Number.isSafeInteger(heartbeatMs) && heartbeatMs > 0 && heartbeatMs * 2 <= ttlMs))
		throw new RangeError(`The instance lease needs a heartbeat of at most half its duration (got ${heartbeatMs} ms and ${ttlMs} ms).`)
	const clock = options.clock ?? databaseClock
	const monotonic = options.monotonic ?? (() => performance.now())
	const { holder } = options
	const db = database.db
	const holderText = JSON.stringify(holder)

	let acquiredExpiresAt: number | undefined
	let renewalStartedAt = 0
	for (let attempt = 0; attempt < 5 && acquiredExpiresAt === undefined; attempt++) {
		const startedAt = monotonic()
		const now = await clock(database)
		const current = await readRow(db)
		const expiresAt = now + ttlMs
		if (!current) {
			const inserted = await db.insertInto(INSTANCE_LEASE_TABLE)
				.values({ id: PLATFORM_LEASE_ID, instance_id: holder.instanceId, holder: holderText, acquired_at: now, heartbeat_at: now, expires_at: expiresAt })
				.onConflict(conflict => conflict.column('id').doNothing())
				.executeTakeFirst()
			if (Number(inserted.numInsertedOrUpdatedRows ?? 0n) === 1) {
				acquiredExpiresAt = expiresAt
				renewalStartedAt = startedAt
			}
			continue
		}
		if (current.instanceId !== holder.instanceId && current.expiresAt > now) {
			throw new InstanceGuardError(
				'instance.database_lease_held',
				`The platform database ${database.display} is in use by another specdesk instance: ${describeInstanceHolder(current.holder)}, whose lease is valid until ${new Date(current.expiresAt).toISOString()} (renewed every ${Math.round(heartbeatMs / 1000)} s). Only one instance may use a platform database (D194). Stop that instance before starting a new one; if it crashed, start again after its lease expires.`,
			)
		}
		// 到期的租約（或自己的）：只有在它仍是剛才讀到的那一列時才接手。
		const updated = await db.updateTable(INSTANCE_LEASE_TABLE)
			.set({ instance_id: holder.instanceId, holder: holderText, acquired_at: now, heartbeat_at: now, expires_at: expiresAt })
			.where('id', '=', PLATFORM_LEASE_ID)
			.where('instance_id', '=', current.instanceId)
			.where('heartbeat_at', '=', current.heartbeatAt)
			.executeTakeFirst()
		if (Number(updated.numUpdatedRows) === 1) {
			if (current.instanceId !== holder.instanceId)
				diagnostics.warn(`specdesk: took over the expired platform database lease of ${describeInstanceHolder(current.holder)}, which expired at ${new Date(current.expiresAt).toISOString()}.`)
			acquiredExpiresAt = expiresAt
			renewalStartedAt = startedAt
		}
	}
	if (acquiredExpiresAt === undefined) {
		const current = await readRow(db).catch(() => undefined)
		throw new InstanceGuardError('instance.database_lease_held', `The platform database ${database.display} lease kept changing while this instance tried to take it; another specdesk instance is starting at the same time: ${describeInstanceHolder(current?.holder)}. Only one instance may use a platform database (D194).`)
	}

	let held = true
	let expiresAt = acquiredExpiresAt
	let renewing: Promise<void> | undefined
	let timer: ReturnType<typeof setInterval> | undefined

	const lose = (error: InstanceGuardError): void => {
		if (!held) return
		held = false
		if (timer) clearInterval(timer)
		timer = undefined
		options.onLost(error)
	}

	const renewOnce = async (): Promise<void> => {
		const startedAt = monotonic()
		try {
			const now = await clock(database)
			const next = now + ttlMs
			const updated = await db.updateTable(INSTANCE_LEASE_TABLE)
				.set({ heartbeat_at: now, expires_at: next })
				.where('id', '=', PLATFORM_LEASE_ID)
				.where('instance_id', '=', holder.instanceId)
				.executeTakeFirst()
			if (!held) return
			if (Number(updated.numUpdatedRows) !== 1) {
				const current = await readRow(db).catch(() => undefined)
				lose(new InstanceGuardError('instance.database_lease_lost', `This specdesk instance lost the platform database lease on ${database.display}: it is now held by ${describeInstanceHolder(current?.holder)}. Two instances must never run against one platform database (D194); this instance stops.`))
				return
			}
			expiresAt = next
			renewalStartedAt = startedAt
		}
		catch (error) {
			if (!held) return
			const silentFor = monotonic() - renewalStartedAt
			if (silentFor >= ttlMs - heartbeatMs) {
				lose(new InstanceGuardError('instance.database_lease_lost', `This specdesk instance could not renew its platform database lease on ${database.display} for ${Math.round(silentFor / 1000)} s (${describeError(error)}); another instance may take the lease over, so this instance stops (D194).`))
				return
			}
			diagnostics.warn(`specdesk: could not renew the platform database lease on ${database.display}: ${describeError(error)}; retrying.`)
		}
	}

	const renew = (): Promise<void> => {
		if (!held) return Promise.resolve()
		renewing ??= renewOnce().finally(() => { renewing = undefined })
		return renewing
	}

	if (options.autoRenew !== false) {
		timer = setInterval(() => { void renew() }, heartbeatMs)
		timer.unref?.()
	}

	return Object.freeze({
		holder,
		get held() { return held },
		get expiresAt() { return expiresAt },
		renew,
		async release() {
			if (!held) return
			held = false
			if (timer) clearInterval(timer)
			timer = undefined
			await renewing?.catch(() => {})
			await db.deleteFrom(INSTANCE_LEASE_TABLE)
				.where('id', '=', PLATFORM_LEASE_ID)
				.where('instance_id', '=', holder.instanceId)
				.execute()
		},
	})
}
