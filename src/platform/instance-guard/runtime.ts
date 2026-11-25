import type { DatabaseConfig } from '../config'
import { openDatabase, type PlatformDatabase } from '../database/connection'
import type { DatabaseGuardResult } from '../database/runtime'
import { acquireDatabaseLease, INSTANCE_LEASE_HEARTBEAT_MS, leaseTableExists, type DatabaseLease } from './database-lease'
import { acquireDataDirectoryGuard, type DataDirectoryGuard, type InstanceDetails } from './data-directory'
import { InstanceGuardError } from './errors'
import { createInstanceHolder, type InstanceHolder } from './holder'

/**
 * 伺服器程序的實例守衛（D191、D194），由 `server/plugins/02-instance-guard.ts` 和 `03-database.ts` 使用：
 *
 * 1. `02-instance-guard.ts` 取得資料目錄的獨占權（{@link startInstanceGuard}），在任何 listen、資料庫和
 *    專案 runtime 之前；
 * 2. `03-database.ts` 開啟資料庫後、migration 之前取得資料庫租約（{@link acquireInstanceLease}）；
 *    PostgreSQL 上租約用自己的連線（一條、查詢逾時一次心跳、TCP keepAlive），一般查詢塞滿連線池或卡住時也能續約；
 * 3. 兩者都完成後 {@link instanceGuardReady} resolve，專案的 runtime 才開始復原和讀寫；資料庫啟動失敗時它
 *    reject（{@link abortInstanceGuard}），等它的專案 runtime 立刻結束；
 * 4. 關閉時依相反順序釋放：先停專案 runtime，再釋放租約、關資料庫，最後放掉資料目錄。
 *
 * `nuxt dev` 重新載入時，新的 worker 在舊的 worker 結束之前就啟動；舊的 worker 收到 shutdown 後在 `close`
 * hook 依序釋放。所以 `nuxt dev` 用 {@link InstanceGuardStartOptions.retryForMs}：持有者還在時，在這段時間內
 * 重試兩部分，舊的 worker 釋放後就取得；時間到仍被持有就照常拒絕。部署用的伺服器和 `specdesk dev` 不重試。
 *
 * 平台管理的 CLI 指令（例如建立第一位管理員）不使用這個模組（D193）：它們只寫平台資料庫，不碰 clone、
 * worktree 和交易日誌，伺服器執行中也能執行。
 */

type Deferred = { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void }

function deferred(): Deferred {
	let resolve!: () => void
	let reject!: (error: unknown) => void
	const promise = new Promise<void>((done, fail) => {
		resolve = done
		reject = fail
	})
	// 沒有人等的時候，失敗不算未處理的 rejection（啟動失敗時程序本來就會結束）。
	promise.catch(() => {})
	return { promise, resolve, reject }
}

type GuardState = {
	holder: InstanceHolder
	options: InstanceGuardStartOptions
	dataDirectory?: DataDirectoryGuard
	dataDirectoryReady: Deferred
	/** 資料目錄取得之前就要記錄的內容（origin、開機識別），取得之後寫進 `instance.json`。 */
	details: InstanceDetails
	lease?: DatabaseLease
	/** PostgreSQL 上租約專用的連線；SQLite 時和伺服器共用，不另外關。 */
	leaseDatabase?: PlatformDatabase
	ready: Deferred
	failed: boolean
	retryUntil: number
}

let state: GuardState | undefined

export type InstanceGuardStartOptions = Readonly<{
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	/** 平台資料庫的設定；PostgreSQL 時租約用它另開一條連線。 */
	database: DatabaseConfig
	/** 執行中失去資料庫租約時呼叫（`database-lease.ts`）。 */
	onLeaseLost: (error: InstanceGuardError) => void
	/** 租約的效期和續約間隔；只給測試替換。 */
	lease?: Readonly<{ ttlMs?: number; heartbeatMs?: number }>
	/** 持有者還在時重試多久（毫秒）；只有 `nuxt dev` 使用，預設不重試。 */
	retryForMs?: number
	/** 重試的間隔（毫秒），預設 200。 */
	retryIntervalMs?: number
	/** 開始重試時呼叫一次（每一部分各一次），讓開發者知道在等誰。 */
	onWaiting?: (error: InstanceGuardError) => void
}>

function newState(options: InstanceGuardStartOptions): GuardState {
	if (state) throw new Error('The instance guard has already been started.')
	state = {
		holder: createInstanceHolder({ dataDirectory: options.dataDirectory }),
		options,
		dataDirectoryReady: deferred(),
		details: {},
		ready: deferred(),
		failed: false,
		retryUntil: Date.now() + (options.retryForMs ?? 0),
	}
	return state
}

function takeDataDirectory(current: GuardState): void {
	current.dataDirectory = acquireDataDirectoryGuard({ dataDirectory: current.options.dataDirectory, holder: current.holder })
	if (current.details.origin !== undefined || current.details.bootId !== undefined) current.dataDirectory.annotate(current.details)
	current.dataDirectoryReady.resolve()
}

function fail(current: GuardState, error: unknown): void {
	current.failed = true
	current.dataDirectoryReady.reject(error)
	current.ready.reject(error)
}

/**
 * 取得資料目錄的獨占權（同步，不重試）。拒絕時丟出 `InstanceGuardError`。一個程序只能啟動一次；失敗或釋放之後，
 * `releaseDataDirectoryGuard()` 清掉狀態才能再啟動。
 */
export function startInstanceGuard(options: InstanceGuardStartOptions): InstanceHolder {
	const current = newState(options)
	try {
		takeDataDirectory(current)
	}
	catch (error) {
		// 失敗的狀態留著（`instanceGuardReady()` reject），`releaseDataDirectoryGuard()` 才清掉。
		fail(current, error)
		throw error
	}
	return current.holder
}

/**
 * 取得資料目錄的獨占權；被持有時在 `retryForMs` 內重試（`nuxt dev`）。時間到仍被持有、或其他錯誤時以
 * `InstanceGuardError` reject。資料庫租約（{@link acquireInstanceLease}）會先等這一步完成。
 */
export async function startInstanceGuardRetrying(options: InstanceGuardStartOptions): Promise<InstanceHolder> {
	const current = newState(options)
	let waited = false
	for (;;) {
		try {
			takeDataDirectory(current)
			return current.holder
		}
		catch (error) {
			const retry = error instanceof InstanceGuardError && error.code === 'instance.data_directory_held' && Date.now() < current.retryUntil
			if (!retry || state !== current) {
				fail(current, error)
				throw error
			}
			if (!waited) options.onWaiting?.(error)
			waited = true
		}
		await sleep(options.retryIntervalMs ?? 200)
		if (state !== current) throw new Error('The instance guard was released while it was being acquired.')
	}
}

/**
 * `startPlatformDatabase` 的 `guard`：租約表格存在時取得租約，拒絕時丟出 `InstanceGuardError`；表格還不存在時
 * 回傳 `table_missing`，migration 之後會再呼叫一次。取得時回傳釋放的方法，啟動在 migration 失敗時用它先釋放
 * 租約再關資料庫。
 */
export async function acquireInstanceLease(database: PlatformDatabase): Promise<DatabaseGuardResult> {
	const current = state
	if (!current) throw new Error('The instance guard has not been started.')
	if (current.lease) return { status: 'acquired', release: releaseInstanceLease }
	try {
		await current.dataDirectoryReady.promise
		if (!await leaseTableExists(database)) return { status: 'table_missing' }
		const heartbeatMs = current.options.lease?.heartbeatMs ?? INSTANCE_LEASE_HEARTBEAT_MS
		const leaseDatabase = database.kind === 'postgres'
			? await openDatabase(current.options.database, { max: 1, queryTimeoutMs: heartbeatMs, keepAlive: true })
			: database
		let waited = false
		try {
			for (;;) {
				try {
					current.lease = await acquireDatabaseLease(leaseDatabase, { holder: current.holder, ...current.options.lease, onLost: current.options.onLeaseLost })
					break
				}
				catch (error) {
					const retry = error instanceof InstanceGuardError && error.code === 'instance.database_lease_held' && Date.now() < current.retryUntil && state === current
					if (!retry) throw error
					if (!waited) current.options.onWaiting?.(error)
					waited = true
					await sleep(current.options.retryIntervalMs ?? 200)
				}
			}
		}
		catch (error) {
			if (leaseDatabase !== database) await leaseDatabase.close().catch(() => {})
			throw error
		}
		if (leaseDatabase !== database) current.leaseDatabase = leaseDatabase
	}
	catch (error) {
		fail(current, error)
		throw error
	}
	current.ready.resolve()
	return { status: 'acquired', release: releaseInstanceLease }
}

/** 資料目錄和資料庫租約都取得之後 resolve；守衛沒有啟動、或啟動失敗時 reject。 */
export function instanceGuardReady(): Promise<void> {
	if (!state) return Promise.reject(new Error('The instance guard has not been started.'))
	return state.ready.promise
}

/** 資料庫啟動失敗時呼叫：等守衛的專案 runtime 立刻停下，不必等關閉的逾時。 */
export function abortInstanceGuard(error: unknown): void {
	if (state) fail(state, error)
}

/** 守衛是否已經啟動失敗（失敗的原因已經由啟動它的 plugin 回報）。 */
export function instanceGuardFailed(): boolean {
	return state?.failed ?? false
}

/** 目前程序的持有者；守衛沒有啟動時是 undefined。 */
export function currentInstanceHolder(): InstanceHolder | undefined {
	return state?.dataDirectory?.holder ?? state?.holder
}

/**
 * 把伺服器內部的 origin（網路設定決定之後才知道）和開機識別記進 `instance.json`，給 `specdesk account create|setup-link`
 * 判斷記錄是不是這次開機、這個伺服器的。資料目錄還沒取得時，取得之後才寫入。
 */
export function recordInstanceDetails(details: InstanceDetails): void {
	const current = state
	if (!current) return
	current.details = { ...current.details, ...details }
	current.dataDirectory?.annotate(current.details)
}

/** 停止續約並刪除自己的租約列，關掉租約專用的連線。資料庫關閉之前呼叫。重複呼叫沒有作用。 */
export async function releaseInstanceLease(): Promise<void> {
	const current = state
	const lease = current?.lease
	if (!current || !lease) return
	current.lease = undefined
	const leaseDatabase = current.leaseDatabase
	current.leaseDatabase = undefined
	try {
		await lease.release()
	}
	finally {
		await leaseDatabase?.close()
	}
}

/** 放掉資料目錄（最後一步）。之後可以再啟動。 */
export function releaseDataDirectoryGuard(): void {
	const current = state
	state = undefined
	if (!current) return
	if (!current.failed) {
		current.dataDirectoryReady.reject(new Error('The instance guard was released.'))
		current.ready.reject(new Error('The instance guard was released.'))
	}
	current.dataDirectory?.release()
}

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms))
}
