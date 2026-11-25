import { userInfo } from 'node:os'

import { assertArgon2Available } from '../platform/accounts/password'
import { AccountService } from '../platform/accounts/service'
import type { AuditActor } from '../platform/accounts/audit'
import { loadPlatformConfig, type PlatformConfig } from '../platform/config'
import { openDatabase } from '../platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../platform/database/migrations'
import { migrateToLatest } from '../platform/database/migrator'

/**
 * CLI 存取平台資料庫的方式（D193）：讀和伺服器相同的平台設定（`SPECDESK_*`，包括 `SPECDESK_SECRET_KEY`），
 * 開啟平台資料庫，有還沒套用的 migration 就先套用（和伺服器啟動時一樣，所以伺服器還沒啟動過也能建立第一位
 * 平台管理員），做完就關閉。
 *
 * 平台管理的 CLI 可以在伺服器執行時使用：只寫平台資料庫，不碰 clone、worktree 或交易日誌，也不拿實例守衛。
 * SQLite 的並行寫入由 WAL、busy timeout 和 `BEGIN IMMEDIATE` 處理（`connection.ts`）；伺服器下一次查詢就看得到
 * CLI 的變更（例如停用帳號後，那個人的下一個請求就被拒絕）。
 */
export async function withPlatformAccounts<T>(env: Readonly<Record<string, string | undefined>>, run: (accounts: AccountService, config: PlatformConfig) => Promise<T>): Promise<T> {
	const config = loadPlatformConfig(env)
	assertArgon2Available()
	const database = await openDatabase(config.database)
	try {
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		const accounts = new AccountService({ db: database.db, signer: config.secretKey.sessions, policy: config.policy, providers: config.auth.providers })
		return await run(accounts, config)
	}
	finally {
		await database.close()
	}
}

/** CLI 動作在 audit log 裡的身分：主機上的作業系統使用者。 */
export function cliActor(): AuditActor {
	let label = 'unknown'
	try { label = userInfo().username || label }
	catch { /* 沒有使用者名稱（例如容器裡的任意 uid）時記成 unknown */ }
	return { kind: 'cli', label }
}
