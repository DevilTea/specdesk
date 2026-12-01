import { describe, expect, it } from 'vitest'
import { HTTPS_TOKEN_REMINDER_DAYS, httpsTokenExpiryReminder } from '../app/utils/credential-expiry'

// 驗收依據：23 §7 的表格和 D226「HTTPS token 在到期前 14 天開始提醒專案管理者」。只有 HTTPS token 有到期日；
// SSH 金鑰和不用認證的本機 repo 不提醒，沒有填到期日的 token 也沒有可以提醒的日期。

const NOW = Date.parse('2026-12-02T00:00:00Z')
const DAY = 86_400_000
const token = (offset: number | null) => ({ kind: 'https_token', expiresAt: offset === null ? null : new Date(NOW + offset).toISOString() })

describe('the HTTPS token expiry reminder (D226)', () => {
	it('starts 14 days before the expiry date', () => {
		expect(HTTPS_TOKEN_REMINDER_DAYS).toBe(14)
		expect(httpsTokenExpiryReminder(token(14 * DAY), NOW)).toEqual({ state: 'soon', daysLeft: 14 })
		expect(httpsTokenExpiryReminder(token(14 * DAY + 1), NOW)).toBeUndefined()
		expect(httpsTokenExpiryReminder(token(30 * DAY), NOW)).toBeUndefined()
	})

	it('counts a part of a day as a whole day left, and says expired once the date has passed', () => {
		expect(httpsTokenExpiryReminder(token(3_600_000), NOW)).toEqual({ state: 'soon', daysLeft: 1 })
		expect(httpsTokenExpiryReminder(token(13.5 * DAY), NOW)).toEqual({ state: 'soon', daysLeft: 14 })
		expect(httpsTokenExpiryReminder(token(0), NOW)).toEqual({ state: 'expired' })
		expect(httpsTokenExpiryReminder(token(-DAY), NOW)).toEqual({ state: 'expired' })
	})

	it('never reminds about other credentials, a token without an expiry date or an unreadable date', () => {
		for (const kind of ['ssh_generated', 'ssh_imported', 'none'])
			expect(httpsTokenExpiryReminder({ kind, expiresAt: new Date(NOW + DAY).toISOString() }, NOW), kind).toBeUndefined()
		expect(httpsTokenExpiryReminder(token(null), NOW)).toBeUndefined()
		expect(httpsTokenExpiryReminder({ kind: 'https_token', expiresAt: 'soon' }, NOW)).toBeUndefined()
		expect(httpsTokenExpiryReminder(null, NOW)).toBeUndefined()
	})
})
