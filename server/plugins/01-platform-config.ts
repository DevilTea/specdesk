import { assertArgon2Available } from '../../src/platform/accounts/password'
import { loadPlatformConfig, PlatformConfigError, scrubSecretEnvironment, secretLiteralsForRedaction, setPlatformConfig } from '../../src/platform/config'
import { registerSecretLiterals } from '../../src/server/access/credentials'
import { diagnostics, setDiagnosticsLevel } from '../../src/logging/diagnostics'

/**
 * 平台設定（P0-03、D121、D190）：在 log 遮蔽（`00-log-redaction.ts`）之後、其他 plugin 之前讀一次
 * 環境變數並驗證。不合法時一次印出全部問題，以狀態碼 2 結束，不 listen、不開任何東西。
 *
 * - 機密登記給 log 遮蔽，然後從 `process.env` 移除，伺服器之後啟動的子程序不會繼承到
 *   （`nuxt dev` 的 worker 會重新載入 plugin，所以開發模式不移除）。
 * - 建置時的 prerender 不讀設定，建置不需要 `SPECDESK_SECRET_KEY`。
 */
export default defineNitroPlugin(() => {
	if (import.meta.prerender) return
	try {
		const config = loadPlatformConfig(process.env)
		// 密碼雜湊需要 Node.js 內建的 crypto.argon2（P0-05）；沒有的話現在就失敗，不等到第一次登入。
		assertArgon2Available()
		registerSecretLiterals(secretLiteralsForRedaction(config))
		if (!import.meta.dev) scrubSecretEnvironment(process.env)
		setDiagnosticsLevel(config.logLevel)
		setPlatformConfig(config)
	}
	catch (error) {
		diagnostics.error(`specdesk: ${error instanceof PlatformConfigError ? error.message : `could not read the platform configuration: ${error instanceof Error ? error.message : String(error)}`}`)
		process.exit(2)
	}
})
