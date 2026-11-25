const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-](\d{2}):(\d{2})))?$/u

/**
 * ISO 8601 的日期（`2026-12-31`，UTC 的午夜）或日期加時間和時區（`2026-12-31T18:00:00+08:00`、`…Z`）；其他格式和不存在的
 * 日期（例如 2 月 30 日）一律是 NaN。JavaScript 的 `Date.parse` 會把 2 月 30 日當成 3 月 2 日，所以先自己檢查。
 * token 的到期日（`projects-http.ts`）和紀錄查詢的時間範圍（`audit-http.ts`）共用。
 */
export function parseIsoInstant(raw: string): number {
	const match = ISO_INSTANT.exec(raw)
	if (!match) return Number.NaN
	const [, year, month, dayOfMonth, hour, minute, second, zone, offsetHours, offsetMinutes] = match
	const days = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate()
	if (Number(month) < 1 || Number(month) > 12 || Number(dayOfMonth) < 1 || Number(dayOfMonth) > days) return Number.NaN
	if (hour !== undefined && (Number(hour) > 23 || Number(minute) > 59 || Number(second ?? 0) > 59)) return Number.NaN
	if (zone !== undefined && zone !== 'Z' && (Number(offsetHours) > 23 || Number(offsetMinutes) > 59)) return Number.NaN
	return Date.parse(raw)
}
