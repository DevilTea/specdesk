import type { PlatformDatabase } from '../database/connection'
import { acquireDatabaseLease, leaseTableExists, type DatabaseLease } from './database-lease'
import { acquireDataDirectoryGuard, type DataDirectoryGuard } from './data-directory'
import type { InstanceGuardError } from './errors'
import { createInstanceHolder, type InstanceHolder } from './holder'

/**
 * 伺服器程序的實例守衛（D191、D194），由 `server/plugins/02-instance-guard.ts` 和 `03-database.ts` 使用：
 *
 * 1. `02-instance-guard.ts` 同步取得資料目錄的獨占權（{@link startInstanceGuard}），在任何 listen、資料庫和
 *    專案 runtime 之前；
 * 2. `03-database.ts` 開啟資料庫後、migration 之前取得資料庫租約（{@link acquireInstanceLease}）；
 * 3. 兩者都完成後 {@link instanceGuardReady} resolve，專案的 runtime 才開始復原和讀寫；
 * 4. 關閉時依相反順序釋放：先停專案 runtime，再釋放租約、關資料庫，最後放掉資料目錄。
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
	dataDirectory: DataDirectoryGuard
	lease?: DatabaseLease
	ready: Deferred
	options: InstanceGuardStartOptions
}

let state: GuardState | undefined
let skipped: Promise<void> | undefined

export type InstanceGuardStartOptions = Readonly<{
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	/** 執行中失去資料庫租約時呼叫（`database-lease.ts`）。 */
	onLeaseLost: (error: InstanceGuardError) => void
	/** 租約的效期和續約間隔；只給測試替換。 */
	lease?: Readonly<{ ttlMs?: number; heartbeatMs?: number }>
}>

/** 取得資料目錄的獨占權。拒絕時丟出 `InstanceGuardError`。一個程序只能啟動一次（釋放後可以再啟動）。 */
export function startInstanceGuard(options: InstanceGuardStartOptions): InstanceHolder {
	if (state) throw new Error('The instance guard has already been started.')
	const holder = createInstanceHolder({ dataDirectory: options.dataDirectory })
	const dataDirectory = acquireDataDirectoryGuard({ dataDirectory: options.dataDirectory, holder })
	state = { holder, dataDirectory, ready: deferred(), options }
	return holder
}

/** `nuxt dev` 不使用實例守衛（見 `02-instance-guard.ts`）；之後 {@link instanceGuardReady} 直接 resolve。 */
export function skipInstanceGuard(): void {
	skipped = Promise.resolve()
}

/**
 * `startPlatformDatabase` 的 `guard`：租約表格存在時取得租約，拒絕時丟出 `InstanceGuardError`；表格還不存在時
 * 回傳 `'table_missing'`，migration 之後會再呼叫一次。
 */
export async function acquireInstanceLease(database: PlatformDatabase): Promise<'acquired' | 'table_missing'> {
	const current = state
	if (!current) throw new Error('The instance guard has not been started.')
	if (current.lease) return 'acquired'
	try {
		if (!await leaseTableExists(database)) return 'table_missing'
		current.lease = await acquireDatabaseLease(database, {
			holder: current.holder,
			...current.options.lease,
			onLost: current.options.onLeaseLost,
		})
	}
	catch (error) {
		current.ready.reject(error)
		throw error
	}
	current.ready.resolve()
	return 'acquired'
}

/** 資料目錄和資料庫租約都取得之後 resolve；守衛沒有啟動（也沒有略過）時 reject。 */
export function instanceGuardReady(): Promise<void> {
	if (skipped) return skipped
	if (!state) return Promise.reject(new Error('The instance guard has not been started.'))
	return state.ready.promise
}

/** 目前程序的持有者；守衛沒有啟動時是 undefined。 */
export function currentInstanceHolder(): InstanceHolder | undefined {
	return state?.dataDirectory.holder
}

/** 網路設定決定之後，把伺服器內部的 origin 記進 `instance.json`（給 `specdesk invite create`）。 */
export function recordInstanceOrigin(origin: string): void {
	state?.dataDirectory.recordOrigin(origin)
}

/** 停止續約並刪除自己的租約列。資料庫關閉之前呼叫。 */
export async function releaseInstanceLease(): Promise<void> {
	const lease = state?.lease
	if (!lease) return
	state!.lease = undefined
	await lease.release()
}

/** 放掉資料目錄（最後一步）。之後可以再啟動。 */
export function releaseDataDirectoryGuard(): void {
	const current = state
	state = undefined
	skipped = undefined
	current?.ready.reject(new Error('The instance guard was released.'))
	current?.dataDirectory.release()
}
