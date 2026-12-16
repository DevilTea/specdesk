import type { AccountService, IssuedSetupLink } from '../platform/accounts/service'
import { firstAdminLinkUrl } from '../platform/accounts/secrets'
import { writeUnredacted } from './access/redaction'

/** setTimeout 的上限約 24.8 天，720 小時的連結要分段等。 */
const MAX_TIMER_MS = 2_147_483_647
/** 到期時重新產生失敗（例如資料庫暫時連不上），隔多久再試。 */
const RETRY_MS = 60_000

export type FirstAdminLinkOptions = Readonly<{
	accounts: AccountService
	/** 連結的 origin：公開網址（`SPECDESK_PUBLIC_URL` 或 `--origin`），沒有設定時用伺服器內部的 loopback origin。 */
	origin: string
	/** 連結有效幾小時（預設同設定連結，D195：24 小時）。 */
	hours?: number
	/** 測試用：取代標準輸出。 */
	write?: (lines: readonly string[]) => void
	/** 測試用：取代 setTimeout。 */
	schedule?: (run: () => void, delayMs: number) => { cancel(): void }
	now?: () => number
}>

/**
 * 建立第一位平台管理員的連結這行訊息（29 §2，D433）。直接寫到標準輸出，不經過 log 遮罩：連結本來就是要給部署的人開的。
 */
export function firstAdminBanner(origin: string, link: IssuedSetupLink): readonly string[] {
	return [
		`specdesk: there are no platform accounts yet. Open this one-time link to create the first platform administrator; it expires ${link.expiresAt}:`,
		`  ${firstAdminLinkUrl(origin, link.token)}`,
		'specdesk: anyone holding this link can create that administrator, so keep the log private. The link stops working once any account exists, and a restart prints a new one.',
		'  Or create the administrator on the host instead: specdesk account create <username> --admin',
		'specdesk: then sign in to the Workbench, create a project and connect its repository there (G0).',
	]
}

function defaultSchedule(run: () => void, delayMs: number): { cancel(): void } {
	const timer = setTimeout(run, delayMs)
	timer.unref?.()
	return { cancel: () => clearTimeout(timer) }
}

/**
 * 平台還沒有任何帳號時產生建立第一位平台管理員的一次性連結並印出來（D433）；連結到期時平台還是沒有帳號，就印新的。
 * 已經有帳號（包括 CLI 建立的）就什麼都不印，也不再排下一次。`first` 在第一次檢查結束時完成：有印出連結時為 true；
 * 之後到期重新產生時出錯交給 `onError`，一分鐘後再試。
 */
export function startFirstAdminLink(options: FirstAdminLinkOptions & Readonly<{ onError?: (error: unknown) => void }>): { stop(): void; first: Promise<boolean> } {
	const write = options.write ?? writeUnredacted
	const schedule = options.schedule ?? defaultSchedule
	const now = options.now ?? Date.now
	let stopped = false
	let pending: { cancel(): void } | undefined

	const waitUntil = (expiresAt: number): void => {
		if (stopped) return
		const remaining = expiresAt - now()
		pending = schedule(() => {
			pending = undefined
			if (remaining > MAX_TIMER_MS) waitUntil(expiresAt)
			else issue().catch((error: unknown) => {
				options.onError?.(error)
				waitUntil(now() + RETRY_MS)
			})
		}, Math.max(0, Math.min(remaining, MAX_TIMER_MS)))
	}

	const issue = async (): Promise<boolean> => {
		if (stopped) return false
		const link = await options.accounts.issueFirstAdminLink(options.hours === undefined ? {} : { hours: options.hours })
		if (stopped || !link) return false
		write(firstAdminBanner(options.origin, link))
		waitUntil(Date.parse(link.expiresAt))
		return true
	}

	return {
		stop: () => {
			stopped = true
			pending?.cancel()
		},
		first: issue(),
	}
}
