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
 * - 每 10 秒續約一次：到期前可以連續失敗 5 次。每次續約最多等一次心跳的時間，超過就當作失敗，下一次心跳
 *   照常再試，卡住的查詢不會擋住之後的續約。
 * - **看門狗**：每次成功取得或續約之後，排定在「這次續約開始的時間 + 效期 − 一次心跳」（50 秒）觸發；期間沒有
 *   再續約成功，看門狗就認定失去租約並停止（{@link DatabaseLeaseOptions.onLost}）。看門狗和續約的結果無關：
 *   續約卡住不回應、或是慢慢地失敗，都一樣在這個時間停止。比其他實例能接手的時間早一次心跳。這段時間用程序自己
 *   的單調時鐘量，不受系統時間調整影響；續約寫下的到期時間是資料庫時鐘的「讀取當下 + 效期」，不早於續約開始的
 *   時間加上效期，所以停止一定發生在別人能接手之前。事件迴圈被卡住時看門狗會晚觸發，一次心跳的餘裕涵蓋同步
 *   SQLite 最多 5 秒的 busy 等待。
 * - PostgreSQL 上，伺服器的租約用自己的連線（`runtime.ts`：連線池只有一條、TCP keepAlive、查詢逾時一次心跳），
 *   一般查詢塞滿連線池時也能續約；資料庫沒有回應時查詢會逾時，不會一直等。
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
	/** false 時不自動續約、也不啟動看門狗，由呼叫端呼叫 `renew()`；只給測試用。 */
	autoRenew?: boolean
	/** 每次續約最多等多久（毫秒），預設一次心跳。 */
	attemptTimeoutMs?: number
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
			if (inserted.numInsertedOrUpdatedRows !== undefined && Number(inserted.numInsertedOrUpdatedRows) === 1) {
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

	const attemptTimeoutMs = options.attemptTimeoutMs ?? heartbeatMs
	const automatic = options.autoRenew !== false
	let held = true
	let expiresAt = acquiredExpiresAt
	let renewing: Promise<void> | undefined
	let timer: ReturnType<typeof setInterval> | undefined
	let watchdog: ReturnType<typeof setTimeout> | undefined

	const stopTimers = (): void => {
		if (timer) clearInterval(timer)
		if (watchdog) clearTimeout(watchdog)
		timer = undefined
		watchdog = undefined
	}

	const lose = (error: InstanceGuardError): void => {
		if (!held) return
		held = false
		stopTimers()
		options.onLost(error)
	}

	const silenceError = (silentFor: number, cause?: unknown): InstanceGuardError => new InstanceGuardError(
		'instance.database_lease_lost',
		`This specdesk instance could not renew its platform database lease on ${database.display} for ${Math.round(silentFor / 1000)} s${cause === undefined ? '' : ` (${describeError(cause)})`}; another instance may take the lease over, so this instance stops (D194).`,
	)

	/** 看門狗：排定在最後一次成功續約開始的時間 + 效期 − 一次心跳，期間沒有再成功就停止。 */
	const armWatchdog = (): void => {
		if (!automatic || !held) return
		if (watchdog) clearTimeout(watchdog)
		const delay = Math.max(0, renewalStartedAt + ttlMs - heartbeatMs - monotonic())
		watchdog = setTimeout(() => {
			watchdog = undefined
			const silentFor = monotonic() - renewalStartedAt
			// 計時器可能比單調時鐘早一點點觸發；還沒到就重新排定。
			if (silentFor < ttlMs - heartbeatMs) armWatchdog()
			else lose(silenceError(silentFor))
		}, delay)
		watchdog.unref?.()
	}

	const renewOnce = async (): Promise<void> => {
		const startedAt = monotonic()
		const attempt = (async () => {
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
			// 逾時之後才完成的續約也算數（寫下的到期時間不早於它開始的時間加上效期），但不倒退。
			if (startedAt > renewalStartedAt) {
				expiresAt = next
				renewalStartedAt = startedAt
				armWatchdog()
			}
		})()
		try {
			await withTimeout(attempt, attemptTimeoutMs)
		}
		catch (error) {
			if (!held) return
			const silentFor = monotonic() - renewalStartedAt
			if (silentFor >= ttlMs - heartbeatMs) {
				lose(silenceError(silentFor, error))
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

	if (automatic) {
		timer = setInterval(() => { void renew() }, heartbeatMs)
		timer.unref?.()
		armWatchdog()
	}

	return Object.freeze({
		holder,
		get held() { return held },
		get expiresAt() { return expiresAt },
		renew,
		async release() {
			if (!held) return
			held = false
			stopTimers()
			// 進行中的續約最多等一次逾時的時間（`renewOnce` 有上限），不會被卡住的查詢擋住。
			await renewing?.catch(() => {})
			await db.deleteFrom(INSTANCE_LEASE_TABLE)
				.where('id', '=', PLATFORM_LEASE_ID)
				.where('instance_id', '=', holder.instanceId)
				.execute()
		},
	})
}

/** `promise` 在 `ms` 毫秒內沒有結束就以錯誤 reject（原本的工作照樣在背景進行）。 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timeout = setTimeout(() => reject(new Error(`the lease query did not finish within ${ms} ms`)), ms)
		timeout.unref?.()
		promise.then(
			(value) => { clearTimeout(timeout); resolve(value) },
			(error: unknown) => { clearTimeout(timeout); reject(error) },
		)
	})
}
