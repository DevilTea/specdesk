// 由名詞的型別產生值的 JSON Schema（draft 2020-12，D313、D317、D333）。值的寫法和 `evaluateExpression` 的輸入相同：
// 數值是十進位字串，enum 是傳輸值，list 是欄位齊全的物件陣列。數值的格點和範圍寫成 pattern，所以標準的驗證器就能
// 擋下格點之間和範圍外的值；帶單位的數值另外加 `x-bedrock-unit` 標註，值是正規的單位字串（D359、D367）。
import type { ExpressionDiagnostic, ExpressionLimits, ExpressionScalarType, ExpressionValueType } from './types'
import { toUnits } from '../core/lattice'
import { formatUnit } from '../core/unit'
import { readLimits, readShape } from './shape'

export type ExpressionJsonSchema = Readonly<Record<string, unknown>>

export type ExpressionValueSchemaResult
	= | { valid: true, schema: ExpressionJsonSchema }
		| { valid: false, diagnostics: readonly ExpressionDiagnostic[] }

const ANY = '\\d'
function digits(low: number, high: number): string {
	return low === high ? String(low) : low === 0 && high === 9 ? ANY : `[${low}-${high}]`
}
function acceptsZero(token: string): boolean {
	return token === '0' || token === ANY || token.startsWith('[0-')
}

/** 等長的數字字串 `[low, high]`（可以有前導零）寫成數字 token 的序列，每個序列的每個 token 比對一位數字。 */
function fixed(low: string, high: string): string[][] {
	if (!low.length)
		return [[]]
	const a = Number(low[0])
	const b = Number(high[0])
	const lowRest = low.slice(1)
	const highRest = high.slice(1)
	if (a === b) {
		return fixed(lowRest, highRest)
			.map(tokens => [String(a), ...tokens])
	}
	const lowFull = /^0*$/.test(lowRest)
	const highFull = /^9*$/.test(highRest)
	const result: string[][] = []
	if (!lowFull) {
		result.push(...fixed(lowRest, '9'.repeat(lowRest.length))
			.map(tokens => [String(a), ...tokens]))
	}
	const from = lowFull ? a : a + 1
	const to = highFull ? b : b - 1
	if (from <= to) {
		result.push([digits(from, to), ...Array.from<string>({ length: lowRest.length })
			.fill(ANY)])
	}
	if (!highFull) {
		result.push(...fixed('0'.repeat(highRest.length), highRest)
			.map(tokens => [String(b), ...tokens]))
	}
	return result
}

/** 沒有前導零的非負整數 `[low, high]`（high 省略時沒有上界）。 */
function integers(low: bigint, high?: bigint): string[] {
	const shortest = String(low).length
	const longest = high === undefined ? shortest : String(high).length
	const result: string[] = []
	for (let length = shortest; length <= longest; length++) {
		const from = length === shortest ? low : 10n ** BigInt(length - 1)
		const to = high !== undefined && length === longest ? high : 10n ** BigInt(length) - 1n
		result.push(...fixed(String(from), String(to))
			.map(tokens => tokens.join('')))
	}
	if (high === undefined)
		result.push(`[1-9]\\d{${shortest},}`)
	return result
}

/**
 * 小數部分：剛好 scale 位的 token 序列；結尾的 token 都接受 0 時可以省略（`.5` 等於 `.50`），全部接受 0 時可以沒有小數。
 * 最後可以再接任意個 0（D369：`1.2500` 和 `1.25` 是同一個值）。
 */
function fraction(tokens: readonly string[]): string {
	let tail = '0*'
	for (let index = tokens.length - 1; index > 0; index--) {
		tail = tokens.slice(index)
			.every(acceptsZero)
			? `(?:${tokens[index]}${tail})?`
			: `${tokens[index]}${tail}`
	}
	const body = `\\.${tokens[0]}${tail}`
	return tokens.every(acceptsZero) ? `(?:${body})?` : body
}

/** 非負的整數單位 `[low, high]` 在 scale 的格點上寫成十進位字串的所有寫法：值在格點上就接受，可以有任意個結尾的零（D369）。 */
function magnitudes(low: bigint, high: bigint | undefined, scale: number): string[] {
	if (scale === 0) {
		return [`(?:${integers(low, high)
			.join('|')})(?:\\.0+)?`]
	}
	const base = 10n ** BigInt(scale)
	const pad = (units: bigint): string => String(units)
		.padStart(scale, '0')
	const fractions = (from: bigint, to: bigint): string[] => fixed(pad(from), pad(to))
		.map(fraction)
	const join = (wholes: readonly string[], parts: readonly string[]): string[] => wholes.flatMap(whole => parts.map(part => `(?:${whole})${part}`))
	const first = low / base
	if (high !== undefined && first === high / base)
		return join([String(first)], fractions(low % base, high % base))
	const result = join([String(first)], fractions(low % base, base - 1n))
	const last = high === undefined ? undefined : high / base
	if (last === undefined || first + 1n <= last - 1n)
		result.push(...join(integers(first + 1n, last === undefined ? undefined : last - 1n), [`(?:\\.\\d{1,${scale}}0*)?`]))
	if (last !== undefined)
		result.push(...join([String(last)], fractions(0n, high! % base)))
	return result
}

/**
 * 十進位字串的 pattern：值在 scale 的格點上、在整數單位的閉區間 `[min, max]` 裡（省略的一端沒有界）。負數寫 `-` 加上
 * 絕對值；0 在範圍裡時 `-0` 也接受，和求值時的輸入文法相同。位數（不算正負號和小數點）超過 maxDigits 的寫法不接受，
 * 和求值時的上限一致。
 */
export function decimalPattern(scale: number, maxDigits: number, min?: bigint, max?: bigint): string {
	const alternatives: string[] = []
	if (max === undefined || max >= 0n)
		alternatives.push(...magnitudes(min !== undefined && min > 0n ? min : 0n, max, scale))
	if (min === undefined || min <= 0n) {
		alternatives.push(`-(?:${magnitudes(max !== undefined && max < 0n ? -max : 0n, min === undefined ? undefined : -min, scale)
			.join('|')})`)
	}
	return `^(?!(?:\\D*\\d){${maxDigits + 1}})(?:${alternatives.join('|')})$`
}

function scalarSchema(type: ExpressionScalarType, maxDigits: number): ExpressionJsonSchema {
	switch (type.type) {
		case 'boolean':
			return { type: 'boolean' }
		case 'enum':
			return { type: 'string', enum: [...type.values] }
		default: {
			const scale = type.type === 'integer' ? 0 : type.scale
			// 範圍已經由形狀檢查確定在格點上。
			const min = type.min === undefined ? undefined : toUnits(type.min, scale)
			const max = type.max === undefined ? undefined : toUnits(type.max, scale)
			return { type: 'string', pattern: decimalPattern(scale, maxDigits, min, max), ...(type.unit ? { 'x-bedrock-unit': formatUnit(type.unit) } : {}) }
		}
	}
}

function freeze<T>(value: T): T {
	if (typeof value === 'object' && value !== null) {
		Object.values(value)
			.forEach(freeze)
		Object.freeze(value)
	}
	return value
}

/**
 * 名詞的型別產生值的 JSON Schema（draft 2020-12，不帶 `$schema`，可以直接放進 OpenAPI 3.1 的 component）。型別不合法時
 * 回傳形狀檢查的 diagnostics。
 */
export function expressionValueSchema(type: unknown, options: { limits?: Partial<ExpressionLimits> } = {}): ExpressionValueSchemaResult {
	const limits = readLimits(options.limits)
	const read = readShape(type, 'type', limits)
	if (!('data' in read))
		return { valid: false, diagnostics: read.diagnostics }
	const value = read.data as ExpressionValueType
	if (value.type !== 'list')
		return { valid: true, schema: freeze(scalarSchema(value, limits.maxDigits)) }
	const keys = Object.keys(value.fields)
	return { valid: true, schema: freeze({
		type: 'array',
		items: { type: 'object', properties: Object.fromEntries(keys.map(key => [key, scalarSchema(value.fields[key]!, limits.maxDigits)])), required: keys, additionalProperties: false },
		...(value.maxItems === undefined ? {} : { maxItems: value.maxItems }),
	}) }
}
