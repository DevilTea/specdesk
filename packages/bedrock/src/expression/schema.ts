// 由名詞的型別產生值的 JSON Schema（draft 2020-12，D313、D317、D333）。值的寫法和 `evaluateExpression` 的輸入相同：
// 數值是十進位字串，enum 是傳輸值，list 是欄位齊全的物件陣列。數值的格點和範圍寫成 pattern，所以標準的驗證器就能
// 擋下格點之間和範圍外的值；帶單位的數值另外加 `x-bedrock-unit` 標註，值是正規的單位字串（D359、D367）。
// duration、instant 是 ISO 8601 的字串（D465）：pattern 只寫文法和 duration 的小數位數，範圍寫在 `x-bedrock-min`、`x-bedrock-max`
// 標註（ISO 8601 的寫法），標準的驗證器不檢查範圍，`description` 寫明這一點（D484 (6)）。text 是一行文字（`maxLength`、`pattern`），集合是不重複的 enum 值的陣列。
// record 是 `additionalProperties: false` 的物件，可以不給的欄位不在 `required` 裡（D498 (3)）。list 的識別欄位寫在 `x-bedrock-identity`，ref 欄位是對方識別欄位的值的 schema 加上 `x-bedrock-ref`（對方 list 的名稱，D467 (2)）；識別值不重複、
// ref 指到存在的那一筆，標準的驗證器都不檢查，`description` 寫明這一點。
import type { SourcePath } from '../core/types'
import type { ExpressionDiagnostic, ExpressionFieldType, ExpressionLimits, ExpressionListType, ExpressionScalarType, ExpressionValueType } from './types'
import { toUnits } from '../core/lattice'
import { formatUnit } from '../core/unit'
import { patternOf } from './pattern'
import { isOpenSet, mayLack, onlyIfOf } from './records'
import { diagnostic, IDENTITY_TYPES, readLimits, readShape } from './shape'
import { latticeOf } from './time'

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

/** 一行文字：不含 LF、VT、FF、CR、NEL、U+2028、U+2029。 */
const TEXT_PATTERN = '^[^\\n\\v\\f\\r\\u0085\\u2028\\u2029]*$'

/** ISO 8601 的 UTC 時間點：`YYYY-MM-DDThh:mm:ssZ`，年份 0001 到 9999（月份的天數、閏年由求值時檢查）。 */
const INSTANT_PATTERN = '^(?!0000)\\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])T(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\dZ$'

/** ISO 8601 的期間：日、時、分、秒，至少一項，有 `T` 時後面至少一項；秒的小數最多 `scale` 位（結尾的零不算）。 */
function durationPattern(scale: number): string {
	const fraction = scale === 0 ? '(?:\\.0+)?' : `(?:\\.\\d{1,${scale}}0*)?`
	return `^-?P(?=\\d|T\\d)(?:\\d+D)?(?:T(?=\\d)(?:\\d+H)?(?:\\d+M)?(?:\\d+${fraction}S)?)?$`
}

/**
 * duration、instant 的 `description`：標準的驗證器只檢查 pattern（instant 不檢查日期是否存在），範圍寫在 `x-bedrock-min`、`x-bedrock-max`，
 * 要由認得這兩個標註的檢查補上。
 */
const DURATION_DESCRIPTION = 'An ISO 8601 duration in days, hours, minutes and seconds (-P1D for a negative one). The range is in x-bedrock-min and x-bedrock-max, which a standard JSON Schema validator does not check.'
const INSTANT_DESCRIPTION = 'An ISO 8601 UTC instant to the second (2026-01-01T00:00:00Z) between the years 0001 and 9999. A standard JSON Schema validator checks only the pattern, not whether the date exists, and does not check the range in x-bedrock-min and x-bedrock-max.'

function scalarSchema(type: ExpressionScalarType, maxDigits: number): ExpressionJsonSchema {
	switch (type.type) {
		case 'boolean':
			return { type: 'boolean' }
		case 'enum':
			return { type: 'string', enum: [...type.values] }
		case 'text':
			return {
				type: 'string',
				// 標準的 `pattern` 不是整段比對，要包成 `^(?:…)$`（D497）；樣式裡的 `.`、`[^…]` 在標準的驗證器裡會比到換行字元，所以一行的規則另外列。
				...(type.pattern === undefined ? { pattern: TEXT_PATTERN } : { pattern: patternOf(type.pattern).anchored, allOf: [{ pattern: TEXT_PATTERN }] }),
				...(type.maxLength === undefined ? {} : { maxLength: type.maxLength }),
			}
		case 'set':
			return { type: 'array', items: { type: 'string', enum: [...type.values] }, uniqueItems: true }
		case 'duration':
		case 'instant':
			return {
				type: 'string',
				...(type.type === 'instant' ? { format: 'date-time' } : {}),
				pattern: type.type === 'instant' ? INSTANT_PATTERN : durationPattern(type.scale ?? 0),
				description: type.type === 'instant' ? INSTANT_DESCRIPTION : DURATION_DESCRIPTION,
				...(type.min === undefined ? {} : { 'x-bedrock-min': type.min }),
				...(type.max === undefined ? {} : { 'x-bedrock-max': type.max }),
			}
		default: {
			const scale = latticeOf(type)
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

/** `onlyIf` 寫成 `if`、`then`、`else`（D498 (3)）：條件相同的欄位合成一段。看的欄位沒有值時條件不成立（D509），所以 `if` 要寫 `required`。 */
function onlyIfSchemas(fields: Readonly<Record<string, ExpressionFieldType>>): readonly ExpressionJsonSchema[] {
	const groups = new Map<string, { readonly key: string, readonly values: readonly string[], readonly fields: string[] }>()
	for (const [name, field] of Object.entries(fields)) {
		const condition = onlyIfOf(field)
		if (!condition)
			continue
		const id = JSON.stringify([condition.key, [...condition.values].sort()])
		const group = groups.get(id) ?? { ...condition, fields: [] }
		groups.set(id, group)
		group.fields.push(name)
	}
	return [...groups.values()].map(group => ({
		if: { properties: { [group.key]: { enum: group.values } }, required: [group.key] },
		then: { required: group.fields },
		else: { properties: Object.fromEntries(group.fields.map(field => [field, false])) },
	}))
}

/**
 * 名詞的型別產生值的 JSON Schema（draft 2020-12，不帶 `$schema`，可以直接放進 OpenAPI 3.1 的 component）。型別不合法時
 * 回傳形狀檢查的 diagnostics。
 */
export function expressionValueSchema(type: unknown, options: { limits?: Partial<ExpressionLimits>, refs?: Readonly<Record<string, unknown>> } = {}): ExpressionValueSchemaResult {
	const limits = readLimits(options.limits)
	const read = readShape(type, 'type', limits)
	if (!('data' in read))
		return { valid: false, diagnostics: read.diagnostics }
	const value = read.data as ExpressionValueType
	const issues: ExpressionDiagnostic[] = []
	/** 一筆：list 的一筆，或一個 `record`。 */
	const objectSchema = (fields: Readonly<Record<string, ExpressionFieldType>>, path: SourcePath): ExpressionJsonSchema => {
		const conditions = onlyIfSchemas(fields)
		return {
			type: 'object',
			properties: Object.fromEntries(Object.entries(fields)
				.map(([key, field]) => [key, fieldSchema(field, [...path, 'fields', key])])),
			required: Object.keys(fields)
				.filter(key => !mayLack(fields[key]!)),
			additionalProperties: false,
			...(conditions.length > 0 ? { allOf: conditions } : {}),
		}
	}
	function fieldSchema(field: ExpressionFieldType, path: SourcePath): ExpressionJsonSchema {
		if (field.type === 'record')
			return objectSchema(field.fields, path)
		if (field.type === 'list')
			return listSchema(field, path)
		if (isOpenSet(field)) {
			// `maxItems` 只寫作者宣告的；從範圍或對方清單推出來的不寫。
			const { of, maxItems } = field
			return { type: 'array', items: of.type === 'ref' ? fieldSchema(of, [...path, 'of']) : scalarSchema(of as ExpressionScalarType, limits.maxDigits), uniqueItems: true, ...(maxItems === undefined ? {} : { maxItems }) }
		}
		if (field.type !== 'ref')
			return scalarSchema(field, limits.maxDigits)
		// ref（D467 (2)）：值是對方識別欄位的值，對方識別欄位的型別由呼叫端給（`refs`，key 是 list 的名稱）。
		const identity = options.refs && Object.hasOwn(options.refs, field.list) ? readShape(options.refs[field.list], 'type', limits) : undefined
		const scalar = identity && 'data' in identity ? identity.data as ExpressionValueType : undefined
		if (!scalar || !IDENTITY_TYPES.has(scalar.type)) {
			issues.push(diagnostic('UNKNOWN_NOUN', [...path, 'list'], `Expected refs.${field.list}: the type of the identity of ${field.list} (text, integer or enum)`))
			return {}
		}
		return { ...scalarSchema(scalar as ExpressionScalarType, limits.maxDigits), 'x-bedrock-ref': field.list, 'description': `The identity of an item of ${field.list}; standard validators do not check that the item exists` }
	}
	function listSchema(list: ExpressionListType, path: SourcePath): ExpressionJsonSchema {
		const notes = [
			...(list.identity === undefined ? [] : [`Items have distinct values of ${list.identity}; standard validators do not check this`]),
			...(list.ordered ? ['The order of the items is part of the value'] : []),
		]
		return {
			type: 'array',
			items: objectSchema(list.fields, path),
			...(list.maxItems === undefined ? {} : { maxItems: list.maxItems }),
			...(list.identity === undefined ? {} : { 'x-bedrock-identity': list.identity }),
			...(list.ordered ? { 'x-bedrock-ordered': true } : {}),
			...(notes.length === 0 ? {} : { description: notes.join('. ') }),
		}
	}
	const schema = fieldSchema(value, [])
	if (issues.length)
		return { valid: false, diagnostics: issues }
	// `optional` 的名詞沒有值時是 null（D498 (1)）；list 名詞不能是 `optional`。
	return { valid: true, schema: freeze(value.type !== 'list' && value.optional ? { anyOf: [schema, { type: 'null' }] } : schema) }
}
