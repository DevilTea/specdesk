import { diagnostics } from '../../src/logging/diagnostics'
import { getTokenService } from '../../src/server/platform-tokens'

/**
 * 啟動時撤銷有效期間超過平台目前最長效期的 token（D199，P0-07）：平台調低 `SPECDESK_TOKEN_MAX_LIFETIME_DAYS` 之後重新
 * 啟動，那些 token 在這裡撤銷並記進各自專案的操作紀錄，之後調回來也不會恢復。驗證和列出 token 時另外會檢查用到的那些
 * （`TokenService.revokeOverLifetime`）。等資料庫的 migration 完成（`03-database.ts`）才執行；失敗只記下來，不擋啟動。
 */
export default defineNitroPlugin(() => {
	if (import.meta.prerender) return
	void getTokenService()
		.then(tokens => tokens.revokeOverLifetime())
		.catch((error: unknown) => diagnostics.warn(`specdesk: could not check the tokens against the maximum token lifetime at startup: ${error instanceof Error ? error.message : String(error)}`))
})
