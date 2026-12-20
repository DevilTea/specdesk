// 時間型別（D465）：`duration` 是秒數（比照 decimal 帶 `scale`），`instant` 是 UTC 的整數秒。寫法是 ISO 8601，
// 運算和分析時是十進位的秒數：duration 是 scale 的格點上的秒數，instant 是 1970-01-01T00:00:00Z 起算的整數秒，
// 所以區間分析、線性整數算術、抽樣都照數值處理，只在讀寫值的地方換算。不做月曆運算、時區和閏秒。
import type { ExpressionLiteral, ExpressionScalarType } from './types'
import { canonicalDecimal } from '../core/lattice'
import { add, exact, format } from './arithmetic'

/** 時間型別的種類。 */
export type TimeKind = 'duration' | 'instant'

/** 數值型別：integer、decimal、money，以及當成數值運算的 duration、instant。 */
export type NumericExpressionType = Extract<ExpressionScalarType, { type: 'integer' | 'decimal' | 'money' | 'duration' | 'instant' }>

const SECONDS_PER_DAY = 86_400n
const DURATION = /^(-)?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/u
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/u

/** 0001-01-01 到 9999-12-31 之外的年份寫不成四位數的 ISO 8601，instant 的值域就是這一段。 */
const FIRST_YEAR = 1
const LAST_YEAR = 9999

/** 公曆的日期換成 1970-01-01 起算的天數（Howard Hinnant 的 days_from_civil，對所有年份成立）。 */
function daysFromCivil(year: number, month: number, day: number): number {
	const y = month <= 2 ? year - 1 : year
	const era = Math.floor(y / 400)
	const yearOfEra = y - era * 400
	const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1
	const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear
	return era * 146_097 + dayOfEra - 719_468
}

/** 天數換回公曆的日期（civil_from_days）。 */
function civilFromDays(days: number): [number, number, number] {
	const z = days + 719_468
	const era = Math.floor(z / 146_097)
	const dayOfEra = z - era * 146_097
	const yearOfEra = Math.floor((dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36_524) - Math.floor(dayOfEra / 146_096)) / 365)
	const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100))
	const mp = Math.floor((5 * dayOfYear + 2) / 153)
	const day = dayOfYear - Math.floor((153 * mp + 2) / 5) + 1
	const month = mp < 10 ? mp + 3 : mp - 9
	return [yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, day]
}

function daysInMonth(year: number, month: number): number {
	if (month === 2)
		return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28
	return [4, 6, 9, 11].includes(month) ? 30 : 31
}

/** instant 能寫的最早、最晚的秒數（0001-01-01T00:00:00Z、9999-12-31T23:59:59Z）。 */
export const INSTANT_MIN = String(BigInt(daysFromCivil(FIRST_YEAR, 1, 1)) * SECONDS_PER_DAY)
export const INSTANT_MAX = String(BigInt(daysFromCivil(LAST_YEAR, 12, 31)) * SECONDS_PER_DAY + SECONDS_PER_DAY - 1n)

/**
 * ISO 8601 的期間換成十進位的秒數（正規形式）：只收日、時、分、秒（`P30D`、`PT12H`、`PT0.2S`），只有秒可以有小數，至少寫
 * 一項，有 `T` 時後面至少一項；前面可以有 `-`（負的期間，例如兩個時間點相減）。1 天是 86400 秒。文法不對時回傳 undefined。
 */
export function parseDuration(text: string): string | undefined {
	const match = DURATION.exec(text)
	if (!match)
		return undefined
	const [, sign, days, hours, minutes, seconds] = match
	if (days === undefined && hours === undefined && minutes === undefined && seconds === undefined)
		return undefined
	if (text.includes('T') && hours === undefined && minutes === undefined && seconds === undefined)
		return undefined
	const whole = BigInt(days ?? 0) * SECONDS_PER_DAY + BigInt(hours ?? 0) * 3600n + BigInt(minutes ?? 0) * 60n
	const value = add({ n: whole, scale: 0 }, exact((seconds ?? '0').replace(/^0+(?=\d)/u, '')))
	return canonicalDecimal(`${sign ?? ''}${format(value, value.scale)}`)
}

/**
 * 秒數寫成正規的 ISO 8601 期間：天、時、分、秒依序拆開，是 0 的項目不寫，秒的小數去掉結尾的零；0 是 `PT0S`，負的在前面
 * 加 `-`。例如 90061.5 秒是 `P1DT1H1M1.5S`。
 */
export function formatDuration(seconds: string): string {
	const value = exact(canonicalDecimal(seconds))
	const negative = value.n < 0n
	const n = negative ? -value.n : value.n
	const unit = 10n ** BigInt(value.scale)
	let whole = n / unit
	const fraction = n % unit
	const days = whole / SECONDS_PER_DAY
	whole %= SECONDS_PER_DAY
	const hours = whole / 3600n
	whole %= 3600n
	const minutes = whole / 60n
	const rest = canonicalDecimal(format({ n: whole % 60n * unit + fraction, scale: value.scale }, value.scale))
	const time = `${hours ? `${hours}H` : ''}${minutes ? `${minutes}M` : ''}${rest !== '0' ? `${rest}S` : ''}`
	if (!days && !time)
		return 'PT0S'
	return `${negative ? '-' : ''}P${days ? `${days}D` : ''}${time ? `T${time}` : ''}`
}

/**
 * ISO 8601 的 UTC 時間點換成 1970-01-01T00:00:00Z 起算的整數秒：只收 `YYYY-MM-DDThh:mm:ssZ`（整數秒、`Z`），年份 0001 到 9999，
 * 日期要存在，沒有閏秒（秒最多 59）。不合法時回傳 undefined。
 */
export function parseInstant(text: string): string | undefined {
	const match = INSTANT.exec(text)
	if (!match)
		return undefined
	const [year, month, day, hour, minute, second] = match.slice(1)
		.map(Number) as [number, number, number, number, number, number]
	if (year < FIRST_YEAR || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month) || hour > 23 || minute > 59 || second > 59)
		return undefined
	return String(BigInt(daysFromCivil(year, month, day)) * SECONDS_PER_DAY + BigInt(hour * 3600 + minute * 60 + second))
}

/** 整數秒寫回 ISO 8601 的 UTC 時間點；超出 0001 到 9999 年時回傳 undefined。 */
export function formatInstant(seconds: string): string | undefined {
	const value = BigInt(seconds)
	if (value < BigInt(INSTANT_MIN) || value > BigInt(INSTANT_MAX))
		return undefined
	const days = value >= 0n ? value / SECONDS_PER_DAY : -((-value + SECONDS_PER_DAY - 1n) / SECONDS_PER_DAY)
	const rest = Number(value - days * SECONDS_PER_DAY)
	const [year, month, day] = civilFromDays(Number(days))
	const two = (n: number): string => String(n)
		.padStart(2, '0')
	return `${String(year)
		.padStart(4, '0')}-${two(month)}-${two(day)}T${two(Math.floor(rest / 3600))}:${two(Math.floor(rest % 3600 / 60))}:${two(rest % 60)}Z`
}

/** 型別是不是時間（duration、instant）；是時回傳種類。 */
export function timeOf(type: { readonly type: string }): TimeKind | undefined {
	return type.type === 'duration' || type.type === 'instant' ? type.type : undefined
}

/** 當成數值運算的型別：integer、decimal、money、duration、instant。 */
export function isNumericType(type: ExpressionScalarType): type is NumericExpressionType {
	return type.type === 'integer' || type.type === 'decimal' || type.type === 'money' || type.type === 'duration' || type.type === 'instant'
}

/** 數值型別的格點：integer 和 instant 是 0，decimal、money 和 duration 是 `scale`（duration 沒寫是 0）。 */
export function latticeOf(type: NumericExpressionType): number {
	return type.type === 'integer' || type.type === 'instant' ? 0 : type.scale ?? 0
}

/** 時間的值（ISO 8601）換成十進位的秒數；其他數值原樣。寫法不對時回傳 undefined。 */
export function secondsOf(kind: TimeKind | undefined, text: string): string | undefined {
	if (kind === 'duration')
		return parseDuration(text)
	if (kind === 'instant')
		return parseInstant(text)
	return text
}

/**
 * 數值型別範圍的一端，寫成十進位（時間是秒數）；沒有寫的一端是 undefined。instant 沒寫時是能寫的最早、最晚的時間點（
 * {@link INSTANT_MIN}、{@link INSTANT_MAX}）：超出的值寫不成 ISO 8601。形狀檢查已經保證寫法正確。
 */
export function numericBound(type: NumericExpressionType, which: 'min' | 'max'): string | undefined {
	const bound = type[which]
	if (type.type === 'instant')
		return bound === undefined ? (which === 'min' ? INSTANT_MIN : INSTANT_MAX) : parseInstant(bound)
	return bound === undefined ? undefined : secondsOf(timeOf(type), bound)
}

/** 數值字面值的值，寫成十進位（時間是秒數）。形狀檢查已經保證寫法正確。 */
export function numericLiteral(literal: Extract<ExpressionLiteral, { type: 'integer' | 'decimal' | 'money' | 'duration' | 'instant' }>): string {
	return secondsOf(timeOf(literal), literal.value)!
}

/** 十進位的值（時間是秒數）寫成這個型別的值：時間寫成 ISO 8601，其他是正規的十進位字串。instant 超出可以寫的範圍時回傳 undefined。 */
export function shownNumber(kind: TimeKind | undefined, value: string): string | undefined {
	if (kind === 'duration')
		return formatDuration(value)
	if (kind === 'instant')
		return formatInstant(canonicalDecimal(value))
	return canonicalDecimal(value)
}
