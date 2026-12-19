import { existsSync } from 'node:fs'
import { userInfo } from 'node:os'

import { assertArgon2Available } from '../platform/accounts/password'
import { AccountService } from '../platform/accounts/service'
import type { AuditActor } from '../platform/accounts/audit'
import { loadPlatformConfig, type PlatformConfig } from '../platform/config'
import { DatabaseError, openDatabase, type PlatformDatabase } from '../platform/database/connection'
import { ProjectService } from '../platform/projects/service'
import { TokenService } from '../platform/projects/tokens'
import { ProjectRepositoryStore } from '../platform/repositories/store'
import { RejectionCountStore } from '../platform/rejections/counts'
import { PLATFORM_MIGRATIONS } from '../platform/database/migrations'
import { checkSchemaState, migrateToLatest, readSchemaState } from '../platform/database/migrator'

/**
 * CLI 存取平台資料庫的方式（D193）：讀和伺服器相同的平台設定（`SPECDESK_*`，包括 `SPECDESK_SECRET_KEY`），
 * 開啟平台資料庫，做完就關閉。
 *
 * 平台管理的 CLI 可以在伺服器執行時使用：只寫平台資料庫，不碰 clone、worktree 或交易日誌，也不拿實例守衛。
 * SQLite 的並行寫入由 WAL、busy timeout 和 `BEGIN IMMEDIATE` 處理（`connection.ts`）；伺服器下一次查詢就看得到
 * CLI 的變更（例如停用帳號後，那個人的下一個請求就被拒絕）。
 *
 * schema 的版本：
 * - CLI 只替**全新**的資料庫（版本 0）套用 migration，所以伺服器第一次啟動之前也能建立第一位平台管理員。
 * - 資料庫比 CLI 舊時拒絕（`database.schema_older`）：升級只由伺服器啟動時做，CLI 不會在執行中的舊伺服器底下
 *   改 schema。請先啟動版本相符的伺服器。
 * - 資料庫比 CLI 新時拒絕（`database.schema_newer`），歷史不符時也拒絕（`database.schema_mismatch`）。
 * - 唯讀的指令（`readOnly`）不建立資料庫，也不套用 migration：還沒有資料庫或資料庫是空的時，回傳 `empty()`。
 */
export type PlatformAccountsOptions<T> = Readonly<{ readOnly?: Readonly<{ empty: () => T | Promise<T> }> }>

export async function withPlatformAccounts<T>(
	env: Readonly<Record<string, string | undefined>>,
	run: (accounts: AccountService, config: PlatformConfig) => Promise<T>,
	options: PlatformAccountsOptions<T> = {},
): Promise<T> {
	return withPlatformDatabase(env, (database, config) => run(new AccountService({ db: database.db, signer: config.secretKey.sessions, policy: config.policy, providers: config.auth.providers }), config), options)
}

/**
 * 平台帳號和專案（P0-06）一起用：同一條連線上的 {@link AccountService}、{@link ProjectService}、{@link TokenService}（P0-07）和專案 G0 的
 * 資料（{@link ProjectRepositoryStore}，P0-09；CLI 只讀它的檢視，不碰 clone，D193），以及被拒的計數表（{@link RejectionCountStore}，D283）。schema 的規則和
 * {@link withPlatformAccounts} 相同。
 */
export async function withPlatformProjects<T>(
	env: Readonly<Record<string, string | undefined>>,
	run: (services: Readonly<{ accounts: AccountService; projects: ProjectService; tokens: TokenService; repositories: ProjectRepositoryStore; rejections: RejectionCountStore }>, config: PlatformConfig) => Promise<T>,
	options: PlatformAccountsOptions<T> = {},
): Promise<T> {
	return withPlatformDatabase(env, (database, config) => {
		const projects = new ProjectService({ db: database.db, policy: config.policy })
		return run({
			accounts: new AccountService({ db: database.db, signer: config.secretKey.sessions, policy: config.policy, providers: config.auth.providers }),
			projects,
			// P0-07：CLI 只列出和撤銷 token（`specdesk project token`），不發 token。
			tokens: new TokenService({ db: database.db, projects, policy: () => config.policy }),
			repositories: new ProjectRepositoryStore({ db: database.db, cipher: config.secretKey.gitCredentials }),
			// 寫入和 merge 被拒的計數表：CLI 只回填轉移紀錄（D456 (3)，`specdesk project rejections backfill`）。
			rejections: new RejectionCountStore({ db: database.db }),
		}, config)
	}, options)
}

async function withPlatformDatabase<T>(
	env: Readonly<Record<string, string | undefined>>,
	run: (database: PlatformDatabase, config: PlatformConfig) => Promise<T>,
	options: PlatformAccountsOptions<T>,
): Promise<T> {
	const config = loadPlatformConfig(env)
	assertArgon2Available()
	if (options.readOnly && config.database.kind === 'sqlite' && !existsSync(config.database.path)) return options.readOnly.empty()
	const database = await openDatabase(config.database)
	try {
		const state = await readSchemaState(database)
		checkSchemaState(state, PLATFORM_MIGRATIONS, database.display)
		if (state.version === 0) {
			if (options.readOnly) return await options.readOnly.empty()
			await migrateToLatest(database, PLATFORM_MIGRATIONS)
		}
		else if (state.version < PLATFORM_MIGRATIONS.length) {
			throw new DatabaseError('database.schema_older', `The platform database ${database.display} is at schema version ${state.version}, older than this specdesk (version ${PLATFORM_MIGRATIONS.length}). Start the matching specdesk server first: it upgrades the database when it starts, and the CLI never upgrades it under a running server.`)
		}
		return await run(database, config)
	}
	finally {
		await database.close()
	}
}

/** CLI 動作在 audit log 裡的身分：主機上的作業系統使用者。 */
export function cliActor(): Extract<AuditActor, Readonly<{ kind: 'cli' }>> {
	let label = 'unknown'
	try { label = userInfo().username || label }
	catch { /* 沒有使用者名稱（例如容器裡的任意 uid）時記成 unknown */ }
	return { kind: 'cli', label }
}
