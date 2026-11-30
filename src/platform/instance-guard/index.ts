/**
 * 實例守衛（D191、D194）：同一個資料目錄、同一個平台資料庫同時只能有一個 specdesk 實例。
 *
 * - 資料目錄：`data-directory.ts`（作業系統的檔案鎖，程序結束時由核心釋放）。
 * - 平台資料庫：`database-lease.ts`（一列有心跳的租約，到期才能接手）。
 * - 伺服器程序的啟動和釋放順序：`runtime.ts`。
 */
export { acquireDataDirectoryGuard, INSTANCE_LOCK_FILE, type DataDirectoryGuard, type InstanceDetails } from './data-directory'
export {
	acquireDatabaseLease,
	databaseClock,
	INSTANCE_LEASE_HEARTBEAT_MS,
	INSTANCE_LEASE_TABLE,
	INSTANCE_LEASE_TTL_MS,
	leaseTableExists,
	PLATFORM_LEASE_ID,
	readDatabaseLease,
	type DatabaseLease,
	type DatabaseLeaseOptions,
	type InstanceLeaseRow,
} from './database-lease'
export { InstanceGuardError, type InstanceGuardErrorCode } from './errors'
export { describeForeignOwnedPaths, findForeignOwnedPaths, IMAGE_SERVICE_UID, type ForeignOwnedPath, type OwnershipCheckOptions } from './ownership'
export { createInstanceHolder, describeInstanceHolder, INSTANCE_HOLDER_FILE, readInstanceHolder, type InstanceHolder } from './holder'
export {
	abortInstanceGuard,
	acquireInstanceLease,
	currentInstanceHolder,
	instanceGuardFailed,
	instanceGuardReady,
	recordInstanceDetails,
	releaseDataDirectoryGuard,
	releaseInstanceLease,
	startInstanceGuard,
	startInstanceGuardRetrying,
	type InstanceGuardStartOptions,
} from './runtime'
