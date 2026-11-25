import { AccountService } from '../platform/accounts/service'
import { getPlatformConfig } from '../platform/config'
import { getPlatformDatabase } from '../platform/database/runtime'

/**
 * 伺服器程序共用的平台帳號服務（P0-05）：第一次用到時，用平台設定（session 子金鑰、政策、登入提供者）和
 * 平台資料庫建立一份。資料庫還在 migration 時會等它完成（`getPlatformDatabase`）。
 */
let pending: Promise<AccountService> | undefined

export function getAccountService(): Promise<AccountService> {
	pending ??= (async () => {
		const config = getPlatformConfig()
		const database = await getPlatformDatabase()
		return new AccountService({ db: database.db, signer: config.secretKey.sessions, policy: config.policy, providers: config.auth.providers })
	})()
	pending.catch(() => { pending = undefined })
	return pending
}

/** 測試用：丟掉共用的實例（換了平台設定或資料庫之後）。 */
export function resetAccountService(): void {
	pending = undefined
}
