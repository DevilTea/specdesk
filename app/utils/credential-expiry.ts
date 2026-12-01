/**
 * HTTPS token 的到期提醒（23 §7 表格、D226）：專案的 Git 認證是 HTTPS token 時，設定時由人填入到期日；到期前 14 天開始
 * 提醒專案管理者。這裡只判斷「要不要提醒、還剩幾天」，誰看得到由呼叫端決定（Workbench 只對有 `project.admin` 的成員顯示）。
 * 到期日一律顯示，不在這裡處理。
 */

/** 到期前幾天開始提醒（D226）。 */
export const HTTPS_TOKEN_REMINDER_DAYS = 14

const DAY_MS = 86_400_000

export type CredentialExpiry = Readonly<{ kind: string; expiresAt: string | null }>

export type ExpiryReminder =
	| Readonly<{ state: 'expired' }>
	| Readonly<{ state: 'soon'; daysLeft: number }>

/**
 * HTTPS token 已經到期，或在 {@link HTTPS_TOKEN_REMINDER_DAYS} 天內到期時回傳提醒；其他認證、沒有填到期日、讀不懂的
 * 日期或還早，都不提醒。`daysLeft` 無條件進位：剩 1 小時也算 1 天。
 */
export function httpsTokenExpiryReminder(credential: CredentialExpiry | null | undefined, now: number): ExpiryReminder | undefined {
	if (!credential || credential.kind !== 'https_token' || !credential.expiresAt) return undefined
	const expiresAt = Date.parse(credential.expiresAt)
	if (Number.isNaN(expiresAt)) return undefined
	const left = expiresAt - now
	if (left <= 0) return { state: 'expired' }
	if (left > HTTPS_TOKEN_REMINDER_DAYS * DAY_MS) return undefined
	return { state: 'soon', daysLeft: Math.ceil(left / DAY_MS) }
}
