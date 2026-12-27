// 只檢查形狀：JSON 相容、欄位齊全、文法和名稱合法。不解析引用（名詞、公式、Predicate、欄位的名稱是否存在），也不推型別
// （幣別、單位、scale 是否相容），所以呼叫端可以在引用的目標還不在同一份資料裡時先檢查一個片段。
import type { SourcePath } from '../core/types'
import type { ExpressionDiagnostic, ExpressionDiagnosticCode, ExpressionLimits } from './types'
import { onLattice } from '../core/lattice'
import { isCurrency, isEnumValue, isScale, MAX_SCALE } from '../core/scalar'
import { storedUnitProblem } from '../core/unit'
import { compare, exact } from './arithmetic'
import { readPattern } from './pattern'
import { foldText, LINE_BREAKS } from './text'
import { secondsOf } from './time'

/** 預設上限。 */
export const DEFAULT_EXPRESSION_LIMITS: Readonly<ExpressionLimits> = Object.freeze({ maxNodes: 10_000, maxDepth: 64, maxWork: 1_000_000, maxListItems: 10_000, maxDigits: 1_000 })

export const NAME = /^[a-z][A-Za-z0-9]*$/u
export const INTEGER = /^-?(?:0|[1-9]\d*)$/u
export const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u
const ROUNDING = new Set(['half-up', 'half-even', 'down', 'up', 'floor', 'ceiling'])
const COMPARISONS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte'])

export function diagnostic(code: ExpressionDiagnosticCode, path: SourcePath, message: string, severity: ExpressionDiagnostic['severity'] = 'error'): ExpressionDiagnostic {
	return { code, severity, path, message }
}

export function readLimits(options: Partial<ExpressionLimits> | undefined): Readonly<ExpressionLimits> {
	const limits = { ...DEFAULT_EXPRESSION_LIMITS, ...options }
	for (const key of Object.keys(DEFAULT_EXPRESSION_LIMITS) as (keyof ExpressionLimits)[]) {
		if (!Number.isSafeInteger(limits[key]) || limits[key] < 0)
			throw new RangeError(`Invalid expression limit: ${key}.`)
	}
	return Object.freeze(limits)
}

class Limit extends Error {}
type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }

/** 只接受和 JSON 相容的純資料，複製並凍結；節點數有上限。 */
function snapshot(value: unknown, path: SourcePath, issues: ExpressionDiagnostic[], budget: { remaining: number }, ancestors = new Set<object>()): Json | undefined {
	if (--budget.remaining < 0)
		throw new Limit('snapshot')
	if (value === null || typeof value === 'string' || typeof value === 'boolean')
		return value
	if (typeof value === 'number' && Number.isFinite(value))
		return value
	if (typeof value !== 'object' || ancestors.has(value)) {
		issues.push(diagnostic('JSON_INVALID', path, 'Expected plain, acyclic JSON data'))
		return undefined
	}
	const prototype: unknown = Object.getPrototypeOf(value)
	ancestors.add(value)
	try {
		if (Array.isArray(value)) {
			if (prototype !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) {
				issues.push(diagnostic('JSON_INVALID', path, 'Expected a dense JSON array'))
				return undefined
			}
			return Object.freeze(value.map((item, index) => snapshot(item, [...path, index], issues, budget, ancestors) ?? null))
		}
		if (prototype !== Object.prototype && prototype !== null) {
			issues.push(diagnostic('JSON_INVALID', path, 'Expected a plain JSON object'))
			return undefined
		}
		const result: Record<string, Json> = Object.create(null)
		for (const key of Reflect.ownKeys(value)) {
			const descriptor = Object.getOwnPropertyDescriptor(value, key)!
			if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
				issues.push(diagnostic('JSON_INVALID', [...path, String(key)], 'Expected an enumerable data property with a string key'))
				continue
			}
			result[key] = snapshot(descriptor.value, [...path, key], issues, budget, ancestors) ?? null
		}
		return Object.freeze(result)
	}
	finally {
		ancestors.delete(value)
	}
}

type Data = Readonly<Record<string, unknown>>
export function record(value: unknown): value is Data {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function keys(value: Data, required: readonly string[], optional: readonly string[]): boolean {
	return required.every(key => Object.hasOwn(value, key)) && Object.keys(value)
		.every(key => required.includes(key) || optional.includes(key))
}

interface Context {
	readonly issues: ExpressionDiagnostic[]
	readonly limits: Readonly<ExpressionLimits>
	nodes: number
	/** 目前在有 `followUp` 的性質的 `holds` 裡：引用可以寫 `run`。 */
	run?: boolean
}

/** 每一個子項目都檢查（錯誤全部列出），全部合法才是 true。 */
function every(results: readonly boolean[]): boolean {
	return results.every(Boolean)
}

function fail(context: Context, code: ExpressionDiagnosticCode, path: SourcePath, message: string): false {
	context.issues.push(diagnostic(code, path, message))
	return false
}

function unit(owner: Data, path: SourcePath, context: Context): boolean {
	const problem = owner.unit === undefined ? undefined : storedUnitProblem(owner.unit)
	return problem === undefined || fail(context, 'UNIT_INVALID', [...path, 'unit'], problem)
}

/** 範圍的兩端（D369）：依數學上的值判斷，`"0.50"` 和 `"0.5"` 相同；要落在型別的格點上（integer 是 0），位數不超過上限。 */
function range(value: Data, path: SourcePath, context: Context, lattice: number): boolean {
	let ok = true
	for (const bound of ['min', 'max'] as const) {
		const text = value[bound]
		if (text === undefined)
			continue
		if (typeof text !== 'string' || !NUMBER.test(text)) {
			ok = fail(context, 'NUMBER_INVALID', [...path, bound], 'Expected a decimal string')
			continue
		}
		if (digitCount(text) > context.limits.maxDigits)
			throw new Limit('definition')
		if (!onLattice(text, lattice))
			ok = fail(context, 'SCALE_MISMATCH', [...path, bound], 'The bound has more fraction digits than the scale')
	}
	if (ok && typeof value.min === 'string' && typeof value.max === 'string' && compare(exact(value.min), exact(value.max)) > 0)
		ok = fail(context, 'RANGE_INVALID', path, 'min is greater than max')
	return ok
}

/**
 * 時間型別範圍的兩端（D465）：duration 是 ISO 8601 的期間、要落在 `scale` 的格點上，instant 是 ISO 8601 的 UTC 時間；`min` 不能
 * 晚於（大於）`max`。
 */
function timeRange(value: Data, path: SourcePath, context: Context, kind: 'duration' | 'instant', lattice: number): boolean {
	let ok = true
	const seconds: Partial<Record<'min' | 'max', string>> = {}
	for (const bound of ['min', 'max'] as const) {
		const text = value[bound]
		if (text === undefined)
			continue
		const parsed = typeof text === 'string' ? secondsOf(kind, text) : undefined
		if (parsed === undefined) {
			ok = fail(context, 'NUMBER_INVALID', [...path, bound], kind === 'duration' ? 'Expected an ISO 8601 duration in days, hours, minutes and seconds, such as PT12H' : 'Expected an ISO 8601 UTC time such as 2026-12-18T00:00:00Z')
			continue
		}
		if (digitCount(parsed) > context.limits.maxDigits)
			throw new Limit('definition')
		if (!onLattice(parsed, lattice))
			ok = fail(context, 'SCALE_MISMATCH', [...path, bound], 'The bound has more fraction digits of a second than the scale')
		seconds[bound] = parsed
	}
	if (ok && seconds.min !== undefined && seconds.max !== undefined && compare(exact(seconds.min), exact(seconds.max)) > 0)
		ok = fail(context, 'RANGE_INVALID', path, 'min is greater than max')
	return ok
}

/** 一行文字（不含換行字元）；text 的值和字面值都照這一條。 */
export function isLine(value: unknown): value is string {
	return typeof value === 'string' && !LINE_BREAKS.some(code => value.includes(String.fromCharCode(code)))
}

/** 樣式（D497）要是收得下的寫法。 */
function pattern(value: unknown, path: SourcePath, context: Context): boolean {
	if (typeof value !== 'string')
		return fail(context, 'SHAPE_INVALID', path, 'Expected a pattern: a string')
	const read = readPattern(value)
	return !('problem' in read) || fail(context, 'PATTERN_INVALID', path, read.problem)
}

/** text 的 `maxLength` 和 `pattern`：各自合法，而且至少有一段文字兩個都符合（否則型別自己矛盾，和 `min` 大於 `max` 一樣）。 */
function textType(value: Data, path: SourcePath, context: Context): boolean {
	if (value.pattern === undefined)
		return true
	if (!pattern(value.pattern, [...path, 'pattern'], context))
		return false
	const { shortest } = readPattern(value.pattern as string) as { shortest: number }
	if (shortest <= ((value.maxLength ?? Number.MAX_SAFE_INTEGER) as number))
		return true
	return fail(context, 'RANGE_INVALID', path, Number.isFinite(shortest) ? `The shortest text the pattern matches has ${shortest} characters, more than maxLength` : 'No text matches the pattern')
}

/** enum 值的陣列：每一個都是合法的 enum 值，不重複。 */
function enumValues(value: unknown): value is readonly string[] {
	return Array.isArray(value) && value.every(isEnumValue) && new Set(value).size === value.length
}

/** 數值的位數（不算正負號和小數點）。 */
export function digitCount(value: string): number {
	return value.replace(/[-.]/g, '').length
}

function scale(value: Data, path: SourcePath, context: Context): boolean {
	return isScale(value.scale) || fail(context, 'SHAPE_INVALID', [...path, 'scale'], `Expected an integer scale from 0 to ${MAX_SCALE}`)
}

/** 型別的 `optional` 拿掉之後的其餘欄位（D498 (1)）；寫錯時回報，回傳 undefined。 */
function withoutOptional(value: Data, path: SourcePath, context: Context): Data | undefined {
	if (!Object.hasOwn(value, 'optional'))
		return value
	const { optional, ...rest } = value
	return optional === true ? rest : void fail(context, 'SHAPE_INVALID', [...path, 'optional'], 'optional is true or left out')
}

function scalarType(input: unknown, path: SourcePath, context: Context): boolean {
	if (!record(input) || typeof input.type !== 'string')
		return fail(context, 'SHAPE_INVALID', path, 'Expected a type')
	const value = withoutOptional(input, path, context)
	if (!value)
		return false
	switch (value.type) {
		case 'boolean':
			if (keys(value, ['type'], []))
				return true
			break
		case 'integer':
			if (keys(value, ['type'], ['min', 'max', 'unit']))
				return range(value, path, context, 0) && unit(value, path, context)
			break
		case 'decimal':
			if (keys(value, ['type', 'scale'], ['min', 'max', 'unit']))
				return scale(value, path, context) && range(value, path, context, value.scale as number) && unit(value, path, context)
			break
		case 'money':
			if (keys(value, ['type', 'currency', 'scale'], ['min', 'max', 'unit'])) {
				if (!isCurrency(value.currency))
					return fail(context, 'SHAPE_INVALID', [...path, 'currency'], 'Expected an ISO 4217 style currency code such as TWD')
				return scale(value, path, context) && range(value, path, context, value.scale as number) && unit(value, path, context)
			}
			break
		case 'enum':
		case 'set':
			if (value.type === 'set' && Object.hasOwn(value, 'of'))
				return openSetType(value, path, context)
			if (keys(value, ['type', 'values'], []) && enumValues(value.values) && value.values.length > 0)
				return true
			break
		case 'duration':
			if (keys(value, ['type'], ['scale', 'min', 'max']))
				return (value.scale === undefined || scale(value, path, context)) && timeRange(value, path, context, 'duration', (value.scale ?? 0) as number)
			break
		case 'instant':
			if (keys(value, ['type'], ['min', 'max']))
				return timeRange(value, path, context, 'instant', 0)
			break
		case 'text':
			if (keys(value, ['type'], ['maxLength', 'pattern']) && (value.maxLength === undefined || (Number.isSafeInteger(value.maxLength) && (value.maxLength as number) > 0)))
				return textType(value, path, context)
			break
	}
	return fail(context, 'SHAPE_INVALID', path, `Invalid ${input.type} type`)
}

/** 文字、整數或識別值的集合：`of` 是裡面的值的型別，每個值都一定有，所以不能寫 `optional`、`onlyIf`。 */
function openSetType(value: Data, path: SourcePath, context: Context): boolean {
	const { of } = value
	if (!keys(value, ['type', 'of'], ['maxItems']) || !record(of) || (value.maxItems !== undefined && (!Number.isSafeInteger(value.maxItems) || (value.maxItems as number) < 0)))
		return fail(context, 'SHAPE_INVALID', path, 'Expected { type: "set", of: <text, integer or ref type> } with an optional maxItems')
	const at: SourcePath = [...path, 'of']
	if (Object.hasOwn(of, 'optional') || Object.hasOwn(of, 'onlyIf'))
		return fail(context, 'SHAPE_INVALID', at, 'The values of a set always exist; of cannot have optional or onlyIf')
	if (of.type === 'text' || of.type === 'integer')
		return scalarType(of, at, context)
	return of.type === 'ref' ? refType(of, at, context) : fail(context, 'SHAPE_INVALID', at, 'The values of a set are text, integers or the identities of a list; a set of enum values is written { type: "set", values }')
}

/** `{ type: "ref", list }`；`list` 指到什麼由 `defineExpression` 檢查。 */
function refType(value: Data, path: SourcePath, context: Context): boolean {
	if (!keys(value, ['type', 'list'], []) || typeof value.list !== 'string')
		return fail(context, 'SHAPE_INVALID', path, 'Expected { type: "ref", list: <list noun> }')
	return NAME.test(value.list) || fail(context, 'NAME_INVALID', [...path, 'list'], 'Names are camelCase identifiers')
}

/** 識別欄位的型別（D467 (2)）：text、integer 或 enum。 */
export const IDENTITY_TYPES: ReadonlySet<string> = new Set(['text', 'integer', 'enum'])

/** 一組欄位：key 合法，每一個都是欄位的型別，`onlyIf` 看的是同一筆的 enum 欄位。 */
function fieldTypes(fields: Data, path: SourcePath, context: Context, inList: boolean, depth: number): boolean {
	const ok = every(Object.entries(fields)
		.map(([field, type]) => every([
			NAME.test(field) || fail(context, 'NAME_INVALID', [...path, 'fields', field], 'Field keys are camelCase identifiers'),
			fieldType(type, [...path, 'fields', field], context, inList, depth),
		])))
	return ok && every(Object.keys(fields)
		.map(field => onlyIf(fields as Readonly<Record<string, Data>>, field, [...path, 'fields', field, 'onlyIf'], context)))
}

/** 欄位的 `onlyIf`（D498 (3)）：剛好看一個同一筆的 enum 欄位，值是它的一部分；不能和 `optional` 一起寫，也不能繞回自己。 */
function onlyIf(fields: Readonly<Record<string, Data>>, field: string, path: SourcePath, context: Context): boolean {
	const type = fields[field]!
	if (!Object.hasOwn(type, 'onlyIf'))
		return true
	const given = type.onlyIf
	const [entry, ...others] = record(given) ? Object.entries(given) : []
	if (!entry || others.length > 0)
		return fail(context, 'SHAPE_INVALID', path, 'onlyIf is { <enum field of the same item>: [<its values>] } with exactly one field')
	if (Object.hasOwn(type, 'optional'))
		return fail(context, 'SHAPE_INVALID', path, 'A field with onlyIf is required when its condition holds and left out otherwise; it cannot be optional as well')
	const [key, values] = entry
	const governor = Object.hasOwn(fields, key) ? fields[key]! : undefined
	if (governor?.type !== 'enum')
		return fail(context, 'SHAPE_INVALID', [...path, key], `onlyIf names ${JSON.stringify(key)}, which is not an enum field of the same item`)
	if (!enumValues(values) || values.length === 0 || !values.every(value => (governor.values as readonly string[]).includes(value)))
		return fail(context, 'SHAPE_INVALID', [...path, key], `Expected one or more different values of ${key}`)
	// 沿著看的欄位走，回到自己時沒有一個欄位能先決定。
	const seen = new Set<string>()
	for (let at: string | undefined = key; at !== undefined && !seen.has(at);) {
		if (at === field)
			return fail(context, 'SHAPE_INVALID', path, `onlyIf of ${field} depends on itself`)
		seen.add(at)
		const next: unknown = fields[at]?.onlyIf
		at = record(next) ? Object.keys(next)[0] : undefined
	}
	return true
}

/** 欄位的型別拿掉 `onlyIf` 的其餘部分：它在每個欄位都看過之後才檢查（{@link onlyIf}）。 */
function withoutOnlyIf(input: unknown): unknown {
	if (!record(input) || !Object.hasOwn(input, 'onlyIf'))
		return input
	const { onlyIf: _onlyIf, ...rest } = input
	return rest
}

/** 一筆 `record`（D498 (3)）：`fields` 至少一個欄位，可以是另一筆 `record`。巢狀的深度和運算式同一個上限。 */
function recordType(input: Data, path: SourcePath, context: Context, inList: boolean, depth: number): boolean {
	if (depth > context.limits.maxDepth)
		throw new Limit('definition')
	const value = withoutOptional(input, path, context)
	if (!value)
		return false
	if (!keys(value, ['type', 'fields'], []) || !record(value.fields) || Object.keys(value.fields).length === 0)
		return fail(context, 'SHAPE_INVALID', path, 'Expected { type: "record", fields: { <field>: <type> } } with at least one field')
	return fieldTypes(value.fields, path, context, inList, depth + 1)
}

/** list 和 `record` 的欄位：純量、`record`、裡面的清單，或指向另一個 list 的 ref（D467 (2)；`list` 指到什麼由 `defineExpression` 檢查）。ref 只能在 list 的一筆裡面。 */
function fieldType(raw: unknown, path: SourcePath, context: Context, inList: boolean, depth: number): boolean {
	const input = withoutOnlyIf(raw)
	if (record(input) && input.type === 'record')
		return recordType(input, path, context, inList, depth)
	if (record(input) && input.type === 'list') {
		if (depth > context.limits.maxDepth)
			throw new Limit('definition')
		const value = withoutOptional(input, path, context)
		return value !== undefined && listType(value, path, context, depth + 1)
	}
	if (!record(input) || input.type !== 'ref')
		return scalarType(input, path, context)
	const value = withoutOptional(input, path, context)
	if (!value)
		return false
	if (!inList)
		return fail(context, 'SHAPE_INVALID', path, 'A ref is only allowed in the items of a list')
	return refType(value, path, context)
}

/** 純量或 `record`。 */
function itemType(value: unknown, path: SourcePath, context: Context): boolean {
	return record(value) && value.type === 'record' ? recordType(value, path, context, false, 1) : scalarType(value, path, context)
}

function valueType(value: unknown, path: SourcePath, context: Context): boolean {
	return record(value) && value.type === 'list' ? listType(value, path, context, 1) : itemType(value, path, context)
}

function listType(value: Data, path: SourcePath, context: Context, depth: number): boolean {
	if (!keys(value, ['type', 'fields'], ['maxItems', 'identity', 'ordered']) || !record(value.fields) || Object.keys(value.fields).length === 0 || (value.maxItems !== undefined && (!Number.isSafeInteger(value.maxItems) || (value.maxItems as number) < 0)))
		return fail(context, 'SHAPE_INVALID', path, 'Expected a list with fields, an optional maxItems, an optional identity and an optional ordered')
	if (value.ordered !== undefined && value.ordered !== true)
		return fail(context, 'SHAPE_INVALID', [...path, 'ordered'], 'ordered is true or left out')
	const fields = value.fields
	const ok = fieldTypes(fields, path, context, true, depth)
	if (value.identity === undefined)
		return ok
	// 識別欄位是這個 list 的一個 text、integer 或 enum 欄位（D467 (2)）。
	const identity = typeof value.identity === 'string' && Object.hasOwn(fields, value.identity) ? fields[value.identity] : undefined
	if (!record(identity) || !IDENTITY_TYPES.has(identity.type as string))
		return fail(context, 'SHAPE_INVALID', [...path, 'identity'], 'identity is the key of a field of this list whose type is text, integer or enum')
	// 每一筆都要認得出來，識別欄位一定有值（D498 (1)）。
	if (identity.optional !== undefined)
		return fail(context, 'SHAPE_INVALID', [...path, 'fields', value.identity as string, 'optional'], 'The identity of a list always has a value; it cannot be optional')
	if (identity.onlyIf !== undefined)
		return fail(context, 'SHAPE_INVALID', [...path, 'fields', value.identity as string, 'onlyIf'], 'The identity of a list always has a value; it cannot have onlyIf')
	return ok
}

function literal(value: unknown, path: SourcePath, context: Context): boolean {
	if (!record(value) || typeof value.type !== 'string')
		return fail(context, 'SHAPE_INVALID', path, 'Expected a literal')
	switch (value.type) {
		case 'boolean':
			if (keys(value, ['type', 'value'], []) && typeof value.value === 'boolean')
				return true
			break
		case 'enum':
			if (keys(value, ['type', 'value'], []) && isEnumValue(value.value))
				return true
			break
		case 'integer':
		case 'decimal':
		case 'money': {
			if (!keys(value, value.type === 'money' ? ['type', 'currency', 'value'] : ['type', 'value'], ['unit']))
				break
			if (typeof value.value !== 'string' || !(value.type === 'integer' ? INTEGER : NUMBER).test(value.value))
				return fail(context, 'NUMBER_INVALID', [...path, 'value'], 'Expected a decimal string')
			if (value.type === 'money' && !isCurrency(value.currency))
				break
			if (digitCount(value.value) > context.limits.maxDigits)
				throw new Limit('definition')
			return unit(value, path, context)
		}
		case 'duration':
		case 'instant': {
			if (!keys(value, ['type', 'value'], []))
				break
			const seconds = typeof value.value === 'string' ? secondsOf(value.type, value.value) : undefined
			if (seconds === undefined)
				return fail(context, 'NUMBER_INVALID', [...path, 'value'], value.type === 'duration' ? 'Expected an ISO 8601 duration in days, hours, minutes and seconds, such as PT12H' : 'Expected an ISO 8601 UTC time such as 2026-12-18T00:00:00Z')
			if (digitCount(seconds) > context.limits.maxDigits)
				throw new Limit('definition')
			return true
		}
		case 'text':
			if (keys(value, ['type', 'value'], []) && isLine(value.value))
				return true
			break
		case 'set':
			if (Object.hasOwn(value, 'of'))
				return openSetLiteral(value, path, context)
			if (keys(value, ['type', 'values'], []) && enumValues(value.values))
				return true
			break
	}
	return fail(context, 'SHAPE_INVALID', path, `Invalid ${value.type} literal`)
}

/** 文字或整數的集合的字面值：值不重複；整數照數值比，`"1"` 和 `"01"` 之類的寫法本來就不合法。 */
function openSetLiteral(value: Data, path: SourcePath, context: Context): boolean {
	const { of, values } = value
	if (!keys(value, ['type', 'of', 'values'], []) || (of !== 'text' && of !== 'integer') || !Array.isArray(values))
		return fail(context, 'SHAPE_INVALID', path, 'Expected { type: "set", of: "text" or "integer", values: [...] }')
	const ok = every(values.map((item, index) => {
		const at: SourcePath = [...path, 'values', index]
		if (of === 'text')
			return isLine(item) || fail(context, 'SHAPE_INVALID', at, 'Expected one line of text')
		if (typeof item !== 'string' || !INTEGER.test(item))
			return fail(context, 'NUMBER_INVALID', at, 'Expected an integer as a decimal string')
		if (digitCount(item) > context.limits.maxDigits)
			throw new Limit('definition')
		return true
	}))
	if (!ok)
		return false
	const seen = new Set<string>()
	return every((values as readonly string[]).map((item, index) => {
		const key = of === 'integer' && item === '-0' ? '0' : item
		if (seen.has(key))
			return fail(context, 'SHAPE_INVALID', [...path, 'values', index], `${JSON.stringify(item)} is in the set more than once`)
		seen.add(key)
		return true
	}))
}

function enter(context: Context, depth: number): void {
	if (++context.nodes > context.limits.maxNodes || depth > context.limits.maxDepth)
		throw new Limit('definition')
}

function rounding(node: Data, path: SourcePath, context: Context, required: boolean): boolean {
	const hasScale = node.scale !== undefined
	const hasRounding = node.rounding !== undefined
	if (hasScale && !isScale(node.scale))
		return fail(context, 'SHAPE_INVALID', [...path, 'scale'], `Expected an integer scale from 0 to ${MAX_SCALE}`)
	if (hasRounding && !ROUNDING.has(node.rounding as string))
		return fail(context, 'SHAPE_INVALID', [...path, 'rounding'], 'Unknown rounding mode')
	if ((required || hasScale || hasRounding) && !(hasScale && hasRounding))
		return fail(context, 'ROUNDING_REQUIRED', path, 'Give both scale and rounding')
	return true
}

function pair(value: Data): value is Data & { args: readonly [unknown, unknown] } {
	return keys(value, ['op', 'args'], []) && Array.isArray(value.args) && value.args.length === 2
}

/** `run` 只能寫在有 `followUp` 的性質的 `holds` 裡，值只有 `followUp`。 */
function run(value: Data, path: SourcePath, context: Context): boolean {
	if (value.run === undefined)
		return true
	if (!context.run)
		return fail(context, 'SHAPE_INVALID', [...path, 'run'], 'run is only allowed in the holds of a property that has followUp')
	return value.run === 'followUp' || fail(context, 'SHAPE_INVALID', [...path, 'run'], 'Expected run: "followUp"')
}

/**
 * 逐筆的運算讀的清單（D498 (3)）：list 名詞的名稱、`{ noun, follow }`、清單公式的 `{ formula }`，或外面那一筆裡面的 `{ field, of, follow }`。
 */
function listSource(value: unknown, path: SourcePath, context: Context, items: Items): boolean {
	if (typeof value === 'string')
		return true
	if (record(value) && Object.hasOwn(value, 'field')) {
		if (!keys(value, ['field'], ['of', 'follow']) || typeof value.field !== 'string' || (value.follow !== undefined && !(Array.isArray(value.follow) && value.follow.length > 0 && value.follow.every(item => typeof item === 'string' && NAME.test(item)))))
			return fail(context, 'SHAPE_INVALID', path, 'Expected { field: <list field>, of?: <item>, follow?: [<field>, ...] } for a list inside an item')
		if (items.length === 0)
			return fail(context, 'FIELD_OUTSIDE_LIST', path, 'A list inside an item is only read inside an operator that reads the items of the list around it')
		return readsItem(value, path, context, items)
	}
	if (record(value) && Object.hasOwn(value, 'formula'))
		return (keys(value, ['formula'], []) && typeof value.formula === 'string') || fail(context, 'SHAPE_INVALID', path, 'Expected { formula: <list formula> } for the list a formula gives')
	const { follow } = record(value) ? value : {}
	return (record(value) && keys(value, ['noun', 'follow'], []) && typeof value.noun === 'string' && Array.isArray(follow) && follow.length > 0 && follow.every(item => typeof item === 'string' && NAME.test(item)))
		|| fail(context, 'SHAPE_INVALID', path, 'Expected the name of a list noun, { noun: <record noun>, follow: [<field>, ...] } for a list inside a record, { formula: <list formula> } for the list a formula gives, or { field: <list field>, of: <item> } for a list inside an item')
}

/** 逐筆求值的地方，外到內每一筆的代號；沒有取代號的是 undefined。空的是不在逐筆求值的地方。 */
type Items = readonly (string | undefined)[]

/** 逐筆運算的 `as` 加進外面的那幾筆；代號寫錯或和外面的重複（只差大小寫也算，D551 (14)）時回報、回傳 undefined。 */
function entered(value: Data, path: SourcePath, context: Context, items: Items): Items | undefined {
	const name = value.as
	if (name === undefined)
		return [...items, undefined]
	if (typeof name !== 'string' || !NAME.test(name))
		return void fail(context, 'NAME_INVALID', [...path, 'as'], 'as is a camelCase identifier')
	const same = items.find(item => item !== undefined && foldText(item, 'ascii') === foldText(name, 'ascii'))
	if (same !== undefined)
		return void fail(context, 'NAME_INVALID', [...path, 'as'], `${same} is already the name of an item outside this one${same === name ? '' : `, and ${name} differs from it only in letter case`}; give each item its own name`)
	return [...items, name]
}

/** `key` 寫的要是外面某一筆的代號。 */
function namesItem(value: Data, key: 'of' | 'position', path: SourcePath, context: Context, items: Items): boolean {
	const names = items.filter(item => item !== undefined)
	return names.includes(value[key] as string) || fail(context, 'UNKNOWN_ITEM', [...path, key], `${key} names no item here; ${names.length === 0 ? 'name the item with as on the operator that reads the list' : `the items are ${names.join(', ')}`}`)
}

/** `{ field, of }` 讀哪一筆：`of` 要是外面某一筆的代號；外面不只一筆時不能省略。 */
function readsItem(value: Data, path: SourcePath, context: Context, items: Items): boolean {
	if (value.of !== undefined)
		return namesItem(value, 'of', path, context, items)
	return items.length === 1 || fail(context, 'UNKNOWN_ITEM', path, 'More than one item is in reach here; name each with as on its operator, and say which one this field belongs to with of')
}

/** 沒有 `first` 的 `collect`：結果是清單。 */
const collectsList = (value: unknown): value is Data => record(value) && value.op === 'collect' && !Object.hasOwn(value, 'first')
/** 整個運算式的結果是清單：一個沒有 `first` 的 `collect`，或把幾個接起來的 `concat`。 */
const givesList = (value: unknown): value is Data => collectsList(value) || (record(value) && value.op === 'concat')

function node(value: unknown, path: SourcePath, context: Context, depth: number, items: Items): boolean {
	enter(context, depth)
	if (!record(value))
		return fail(context, 'SHAPE_INVALID', path, 'Expected an expression')
	const child = (item: unknown, key: string | number, ...rest: (string | number)[]): boolean => node(item, [...path, key, ...rest], context, depth + 1, items)
	if (Object.hasOwn(value, 'absent'))
		return (keys(value, ['absent'], []) && value.absent === true) || fail(context, 'SHAPE_INVALID', path, 'Expected { absent: true }')
	if (Object.hasOwn(value, 'literal'))
		return keys(value, ['literal'], []) ? literal(value.literal, [...path, 'literal'], context) : fail(context, 'SHAPE_INVALID', path, 'Unexpected fields next to literal')
	for (const reference of ['noun', 'formula', 'field'] as const) {
		if (!Object.hasOwn(value, reference))
			continue
		if (!keys(value, [reference], reference === 'field' ? ['of', 'follow'] : ['run', 'follow']) || typeof value[reference] !== 'string')
			return fail(context, 'SHAPE_INVALID', path, `Expected { ${reference}: <name> }`)
		if (!run(value, path, context))
			return false
		// `follow` 沿 ref 讀對方的欄位（D467 (3)），或讀 `record` 裡面的欄位（D498 (3)）：至少一個欄位的 key。
		if (value.follow !== undefined && (!Array.isArray(value.follow) || value.follow.length === 0 || !value.follow.every(item => typeof item === 'string' && NAME.test(item))))
			return fail(context, 'SHAPE_INVALID', [...path, 'follow'], 'Expected follow: a list of at least one field key')
		if (reference !== 'field')
			return true
		return items.length === 0 ? fail(context, 'FIELD_OUTSIDE_LIST', path, 'field is only allowed inside sum, count, forall, exists, unionOver and intersectOver') : readsItem(value, path, context, items)
	}
	if (Object.hasOwn(value, 'position')) {
		if (!keys(value, ['position'], []) || typeof value.position !== 'string')
			return fail(context, 'SHAPE_INVALID', path, 'Expected { position: <item> }')
		return items.length === 0 ? fail(context, 'FIELD_OUTSIDE_LIST', path, 'position is only allowed inside sum, count, forall, exists, unionOver, intersectOver, collect and map') : namesItem(value, 'position', path, context, items)
	}
	// 組一筆 `record`（D498 (3)）；哪些欄位可以省略看它放到哪裡，由 `defineExpression` 檢查。
	if (Object.hasOwn(value, 'record')) {
		if (!keys(value, ['record'], []) || !record(value.record))
			return fail(context, 'SHAPE_INVALID', path, 'Expected { record: { <field>: <expression> } }')
		return every(Object.entries(value.record)
			.map(([field, item]) => every([
				NAME.test(field) || fail(context, 'NAME_INVALID', [...path, 'record', field], 'Field keys are camelCase identifiers'),
				child(item, 'record', field),
			])))
	}
	switch (value.op) {
		case 'add':
		case 'sub':
			if (pair(value))
				return every(value.args.map((arg, index) => child(arg, 'args', index)))
			break
		case 'mul':
		case 'div':
			if (keys(value, ['op', 'args'], ['scale', 'rounding']) && Array.isArray(value.args) && value.args.length === 2)
				return every([rounding(value, path, context, value.op === 'div'), ...value.args.map((arg, index) => child(arg, 'args', index))])
			break
		case 'round':
			if (keys(value, ['op', 'arg', 'scale', 'rounding'], []))
				return every([rounding(value, path, context, true), child(value.arg, 'arg')])
			break
		case 'min':
		case 'max':
			if (keys(value, ['op', 'args'], []) && Array.isArray(value.args) && value.args.length > 0)
				return every(value.args.map((arg, index) => child(arg, 'args', index)))
			break
		case 'coalesce':
			if (keys(value, ['op', 'args'], []) && Array.isArray(value.args) && value.args.length > 1)
				return every(value.args.map((arg, index) => child(arg, 'args', index)))
			break
		case 'if':
			if (keys(value, ['op', 'condition', 'then', 'else'], []))
				return every([predicate(value.condition, [...path, 'condition'], context, depth + 1, items), child(value.then, 'then'), child(value.else, 'else')])
			break
		case 'foldCase':
			if (keys(value, ['op', 'arg', 'letters'], []) && (value.letters === 'ascii' || value.letters === 'unicode'))
				return child(value.arg, 'arg')
			break
		case 'union':
		case 'intersect':
		case 'difference':
			if (pair(value))
				return every(value.args.map((arg, index) => child(arg, 'args', index)))
			break
		case 'count':
			if (keys(value, ['op', 'arg'], []))
				return child(value.arg, 'arg')
			// list 的筆數（D467 (3)）：和 `sum` 一樣逐筆求 `where`。
			if (keys(value, ['op', 'list'], ['as', 'where'])) {
				const inner = entered(value, path, context, items)
				if (!listSource(value.list, [...path, 'list'], context, items) || !inner)
					return false
				return value.where === undefined || predicate(value.where, [...path, 'where'], context, depth + 1, inner)
			}
			break
		case 'unionOver':
		case 'intersectOver':
			if (keys(value, ['op', 'list', 'of'], ['as'])) {
				const inner = entered(value, path, context, items)
				if (!listSource(value.list, [...path, 'list'], context, items) || !inner)
					return false
				return node(value.of, [...path, 'of'], context, depth + 1, inner)
			}
			break
		case 'sum':
			if (keys(value, ['op', 'list', 'of'], ['as', 'where'])) {
				const inner = entered(value, path, context, items)
				if (!listSource(value.list, [...path, 'list'], context, items) || !inner)
					return false
				return every([
					value.where === undefined || predicate(value.where, [...path, 'where'], context, depth + 1, inner),
					node(value.of, [...path, 'of'], context, depth + 1, inner),
				])
			}
			break
		case 'collect':
			return collectsList(value)
				? fail(context, 'SHAPE_INVALID', path, 'collect without first gives a list; it is only allowed as the whole expression of a formula whose type is a list. Use first: true to take one item')
				: collect(value, path, context, depth, items)
		case 'concat':
			return fail(context, 'SHAPE_INVALID', path, 'concat gives a list; it is only allowed as the whole expression of a formula whose type is a list')
	}
	return fail(context, 'SHAPE_INVALID', path, 'Unknown or malformed expression')
}

/** 清單公式的整個運算式：一個沒有 `first` 的 `collect`，或 `concat`，它的每一份都是一個這種 `collect`。 */
function listNode(value: unknown, path: SourcePath, context: Context): boolean {
	if (!givesList(value))
		return fail(context, 'SHAPE_INVALID', path, 'The expression of a list formula is one collect without first, or a concat of them')
	enter(context, 1)
	if (value.op === 'collect')
		return collect(value, path, context, 1, [])
	if (!keys(value, ['op', 'args'], []) || !Array.isArray(value.args) || value.args.length === 0)
		return fail(context, 'SHAPE_INVALID', path, 'Expected { op: "concat", args: [<collect without first>, ...] } with at least one of them')
	return every(value.args.map((arg: unknown, index) => {
		const at = [...path, 'args', index]
		if (!collectsList(arg))
			return fail(context, 'SHAPE_INVALID', at, 'Each of the args of concat is one collect without first')
		enter(context, 2)
		return collect(arg, at, context, 2, [])
	}))
}

/** `collect`：有 `first` 時取第一筆；沒有時結果是清單，由 {@link listNode} 讀（別的地方在 `node` 擋下）。 */
function collect(value: Data, path: SourcePath, context: Context, depth: number, items: Items): boolean {
	const list = !Object.hasOwn(value, 'first')
	if (!list && Object.hasOwn(value, 'limit'))
		return fail(context, 'SHAPE_INVALID', [...path, 'limit'], 'collect takes either first or limit, not both')
	if (!list && value.first !== true)
		return fail(context, 'SHAPE_INVALID', [...path, 'first'], 'Expected first: true')
	if (!keys(value, list ? ['op', 'list'] : ['op', 'list', 'first'], ['as', 'where', 'orderBy', 'of', ...list ? ['limit'] : []]))
		return fail(context, 'SHAPE_INVALID', path, list ? 'Expected { op: "collect", list, as?, where?, orderBy?, limit?, of? }' : 'Expected { op: "collect", list, first: true, as?, where?, orderBy?, of? }')
	const { orderBy = [] } = value
	if (!Array.isArray(orderBy) || (value.orderBy !== undefined && orderBy.length === 0))
		return fail(context, 'SHAPE_INVALID', [...path, 'orderBy'], 'Expected orderBy: a list of at least one { by, direction? }')
	const inner = entered(value, path, context, items)
	if (!listSource(value.list, [...path, 'list'], context, items) || !inner)
		return false
	return every([
		value.where === undefined || predicate(value.where, [...path, 'where'], context, depth + 1, inner),
		...orderBy.map((key: unknown, index) => {
			const at = [...path, 'orderBy', index]
			return record(key) && keys(key, ['by'], ['direction']) && (key.direction === undefined || key.direction === 'asc' || key.direction === 'desc')
				? node(key.by, [...at, 'by'], context, depth + 1, inner)
				: fail(context, 'SHAPE_INVALID', at, 'Expected { by: <expression>, direction?: "asc" or "desc" }')
		}),
		// `limit` 在清單外面求，讀不到那一筆。
		value.limit === undefined || node(value.limit, [...path, 'limit'], context, depth + 1, items),
		value.of === undefined || node(value.of, [...path, 'of'], context, depth + 1, inner),
	])
}

function predicate(value: unknown, path: SourcePath, context: Context, depth: number, items: Items): boolean {
	enter(context, depth)
	if (!record(value))
		return fail(context, 'SHAPE_INVALID', path, 'Expected a predicate')
	const expression = (item: unknown, ...rest: (string | number)[]): boolean => node(item, [...path, ...rest], context, depth + 1, items)
	if (Object.hasOwn(value, 'predicate')) {
		if (!keys(value, ['predicate'], ['run']) || typeof value.predicate !== 'string')
			return fail(context, 'SHAPE_INVALID', path, 'Expected { predicate: <name> }')
		if (!run(value, path, context))
			return false
		return items.length === 0 || fail(context, 'FIELD_OUTSIDE_LIST', path, 'A named predicate cannot be used inside sum, count, forall, exists, unionOver or intersectOver')
	}
	const op = value.op
	if (typeof op === 'string' && (COMPARISONS.has(op) || op === 'contains' || op === 'subset') && pair(value))
		return every(value.args.map((arg, index) => expression(arg, 'args', index)))
	if (op === 'in' && pair(value) && Array.isArray(value.args[1]) && value.args[1].length > 0)
		return every([expression(value.args[0], 'args', 0), ...(value.args[1] as unknown[]).map((option, index) => expression(option, 'args', 1, index))])
	if ((op === 'all' || op === 'any') && keys(value, ['op', 'args'], []) && Array.isArray(value.args) && value.args.length > 0)
		return every(value.args.map((arg, index) => predicate(arg, [...path, 'args', index], context, depth + 1, items)))
	if (op === 'not' && keys(value, ['op', 'args'], []) && Array.isArray(value.args) && value.args.length === 1)
		return predicate(value.args[0], [...path, 'args', 0], context, depth + 1, items)
	if (op === 'matches' && keys(value, ['op', 'args', 'pattern'], []) && Array.isArray(value.args) && value.args.length === 1)
		return every([pattern(value.pattern, [...path, 'pattern'], context), expression(value.args[0], 'args', 0)])
	if ((op === 'isEmpty' || op === 'isPresent') && keys(value, ['op', 'args'], []) && Array.isArray(value.args) && value.args.length === 1)
		return expression(value.args[0], 'args', 0)
	// 量詞（D467 (3)）：對 list 的每一筆求 `holds`。
	if ((op === 'forall' || op === 'exists') && keys(value, ['op', 'list', 'holds'], ['as'])) {
		const inner = entered(value, path, context, items)
		if (!listSource(value.list, [...path, 'list'], context, items) || !inner)
			return false
		return predicate(value.holds, [...path, 'holds'], context, depth + 1, inner)
	}
	return fail(context, 'SHAPE_INVALID', path, 'Unknown or malformed predicate')
}

function described(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Data {
	return record(value) && keys(value, required, ['description', ...optional]) && (value.description === undefined || typeof value.description === 'string')
}

/** list 名詞的 `{ edit: { remove?, change?, add? } }`，至少寫一個。`add` 的每一筆讀不到清單的任何一筆。 */
function edit(entry: Data, path: SourcePath, context: Context): boolean {
	enter(context, 1)
	const body = entry.edit
	if (!keys(entry, ['edit'], []) || !record(body) || !keys(body, [], ['remove', 'change', 'add']) || Object.keys(body).length === 0)
		return fail(context, 'SHAPE_INVALID', path, 'Expected { edit: { remove?: { as?, where }, change?: { as?, where?, set }, add?: [{ record }, ...] } } with at least one of them')
	const at = [...path, 'edit']
	const { remove, change, add } = body
	const results: boolean[] = []
	if (Object.hasOwn(body, 'remove')) {
		const inner = record(remove) && keys(remove, ['where'], ['as'])
			? entered(remove, [...at, 'remove'], context, [])
			: void fail(context, 'SHAPE_INVALID', [...at, 'remove'], 'Expected { as?: <item>, where: <predicate> }')
		results.push(inner !== undefined && predicate((remove as Data).where, [...at, 'remove', 'where'], context, 2, inner))
	}
	if (Object.hasOwn(body, 'change')) {
		const inner = record(change) && keys(change, ['set'], ['as', 'where']) && record(change.set) && Object.keys(change.set).length > 0
			? entered(change, [...at, 'change'], context, [])
			: void fail(context, 'SHAPE_INVALID', [...at, 'change'], 'Expected { as?: <item>, where?: <predicate>, set: { <field>: <expression> } } with at least one field')
		if (!inner)
			return false
		const { where, set } = change as Data
		results.push(where === undefined || predicate(where, [...at, 'change', 'where'], context, 2, inner), ...Object.entries(set as Data)
			.map(([field, item]) => node(item, [...at, 'change', 'set', field], context, 2, inner)))
	}
	if (Object.hasOwn(body, 'add')) {
		if (!Array.isArray(add) || add.length === 0)
			return fail(context, 'SHAPE_INVALID', [...at, 'add'], 'Expected a list of at least one { record: { <field>: <expression> } }')
		results.push(...add.map((item: unknown, index) => record(item) && Object.hasOwn(item, 'record')
			? node(item, [...at, 'add', index], context, 2, [])
			: fail(context, 'SHAPE_INVALID', [...at, 'add', index], 'Expected { record: { <field>: <expression> } }')))
	}
	return every(results)
}

/** 一個性質：`{ holds, assume?, followUp?, sourceOnly?, description? }`；`followUp` 的每一項是運算式，或 list 名詞的 `{ op: "map", set }`、`{ edit }`。 */
function property(value: unknown, path: SourcePath, context: Context): boolean {
	if (!record(value) || !keys(value, ['holds'], ['assume', 'followUp', 'sourceOnly', 'description']) || (value.description !== undefined && typeof value.description !== 'string') || (value.followUp !== undefined && !record(value.followUp)))
		return fail(context, 'SHAPE_INVALID', path, 'Expected { holds, assume?, followUp?, sourceOnly?, description? }')
	if (value.sourceOnly !== undefined) {
		const [nouns, { followUp }] = [value.sourceOnly, value]
		if (followUp === undefined || !Array.isArray(nouns) || nouns.length === 0 || !nouns.every(noun => typeof noun === 'string') || new Set(nouns).size !== nouns.length)
			return fail(context, 'SHAPE_INVALID', [...path, 'sourceOnly'], 'sourceOnly is a non-empty list of distinct noun names, next to a followUp')
		const changed = nouns.findIndex(noun => Object.hasOwn(followUp as Data, noun as string))
		if (changed >= 0)
			return fail(context, 'SHAPE_INVALID', [...path, 'sourceOnly', changed], `${JSON.stringify(nouns[changed])} is changed by followUp, so it does not belong to the source inputs only`)
	}
	const results = [value.assume === undefined || predicate(value.assume, [...path, 'assume'], context, 1, [])]
	for (const [noun, entry] of Object.entries((value.followUp ?? {}) as Data)) {
		const at = [...path, 'followUp', noun]
		if (record(entry) && Object.hasOwn(entry, 'edit')) {
			results.push(edit(entry, at, context))
			continue
		}
		if (!record(entry) || entry.op !== 'map') {
			results.push(node(entry, at, context, 1, []))
			continue
		}
		enter(context, 1)
		const inner = entered(entry, at, context, [])
		if (!keys(entry, ['op', 'set'], ['as']) || !record(entry.set) || Object.keys(entry.set).length === 0) {
			results.push(fail(context, 'SHAPE_INVALID', at, 'Expected { op: "map", set: { <field>: <expression> } }'))
		}
		else if (!inner) {
			results.push(false)
		}
		else {
			results.push(...Object.entries(entry.set)
				.map(([field, item]) => node(item, [...at, 'set', field], context, 2, inner)))
		}
	}
	context.run = value.followUp !== undefined
	try {
		results.push(predicate(value.holds, [...path, 'holds'], context, 1, []))
	}
	finally {
		context.run = false
	}
	return every(results)
}

/** 名詞的 `identitiesOf`（型別已經檢查過）。 */
function identitiesOf(noun: Data, path: SourcePath, context: Context): boolean {
	const type = noun.type as Data
	return noun.identitiesOf === undefined || (typeof noun.identitiesOf === 'string' && NAME.test(noun.identitiesOf) && type.type === 'list' && type.identity !== undefined)
		|| fail(context, 'SHAPE_INVALID', path, 'identitiesOf is the name of the list noun whose identities the items of this one have; only a list noun with an identity has it')
}

function definition(value: unknown, context: Context): boolean {
	if (!record(value) || !keys(value, ['nouns'], ['formulas', 'predicates', 'properties']) || !record(value.nouns) || (value.formulas !== undefined && !record(value.formulas)) || (value.predicates !== undefined && !record(value.predicates)) || (value.properties !== undefined && !record(value.properties)))
		return fail(context, 'SHAPE_INVALID', [], 'Expected { nouns, formulas?, predicates?, properties? }')
	const names = new Map<string, string>()
	let ok = true
	for (const section of ['nouns', 'formulas', 'predicates'] as const) {
		for (const name of Object.keys((value[section] ?? {}) as Data)) {
			if (!NAME.test(name))
				ok = fail(context, 'NAME_INVALID', [section, name], 'Names are camelCase identifiers')
			else if (names.has(name))
				ok = fail(context, 'NAME_INVALID', [section, name], `${name} is already used in ${names.get(name)}; nouns, formulas and predicates share one namespace`)
			names.set(name, section)
		}
	}
	for (const [name, noun] of Object.entries(value.nouns)) {
		ok = (described(noun, ['type'], ['identitiesOf']) ? valueType(noun.type, ['nouns', name, 'type'], context) && identitiesOf(noun, ['nouns', name, 'identitiesOf'], context) : fail(context, 'SHAPE_INVALID', ['nouns', name], 'Expected { type, identitiesOf?, description? }')) && ok
	}
	for (const [name, formula] of Object.entries((value.formulas ?? {}) as Data)) {
		ok = (described(formula, ['type', 'expression'])
			? every([valueType(formula.type, ['formulas', name, 'type'], context), (record(formula.type) && formula.type.type === 'list' ? listNode(formula.expression, ['formulas', name, 'expression'], context) : node(formula.expression, ['formulas', name, 'expression'], context, 1, []))])
			: fail(context, 'SHAPE_INVALID', ['formulas', name], 'Expected { type, expression, description? }')) && ok
	}
	for (const [name, entry] of Object.entries((value.predicates ?? {}) as Data)) {
		ok = (described(entry, ['predicate'])
			? predicate(entry.predicate, ['predicates', name, 'predicate'], context, 1, [])
			: fail(context, 'SHAPE_INVALID', ['predicates', name], 'Expected { predicate, description? }')) && ok
	}
	// 性質不被引用，名稱自成一個名稱空間。
	for (const [name, entry] of Object.entries((value.properties ?? {}) as Data)) {
		ok = (NAME.test(name)
			? property(entry, ['properties', name], context)
			: fail(context, 'NAME_INVALID', ['properties', name], 'Names are camelCase identifiers')) && ok
	}
	return ok
}

/** 只檢查形狀時的目標：整份定義、名詞的型別、運算式或 Predicate。 */
export type ExpressionShapeKind = 'definition' | 'type' | 'expression' | 'predicate'

export type ExpressionShapeResult
	= | { valid: true, diagnostics: readonly ExpressionDiagnostic[] }
		| { valid: false, diagnostics: readonly ExpressionDiagnostic[] }

/** 內部用：複製、凍結並檢查形狀，成功時回傳凍結的資料。 */
export function readShape(input: unknown, kind: ExpressionShapeKind, limits: Readonly<ExpressionLimits>): { data: unknown } | { diagnostics: readonly ExpressionDiagnostic[] } {
	const issues: ExpressionDiagnostic[] = []
	const context: Context = { issues, limits, nodes: 0 }
	try {
		const data = snapshot(input, [], issues, { remaining: limits.maxNodes * 8 })
		if (issues.length)
			return { diagnostics: issues }
		const valid = kind === 'definition'
			? definition(data, context)
			: kind === 'type'
				? valueType(data, [], context)
				: kind === 'expression'
					? (givesList(data) ? listNode(data, [], context) : node(data, [], context, 1, []))
					: predicate(data, [], context, 1, [])
		return valid ? { data } : { diagnostics: issues }
	}
	catch (error) {
		if (error instanceof Limit)
			return { diagnostics: [diagnostic('DEFINITION_LIMIT', [], error.message === 'snapshot' ? 'The definition exceeds its size limit' : 'The definition exceeds its node or depth limit', 'incomplete')] }
		throw error
	}
}

/**
 * 只檢查形狀，不讀引用和型別（單獨檢查運算式時不知道要放到哪裡，結果是清單的 `collect` 也收）：JSON 相容、欄位齊全、數值和單位的文法、名稱、捨入的寫法、`field` 和巢狀 `sum` 的位置。
 * 引用的名詞、公式、Predicate 和欄位不必存在；幣別、單位、scale 的相容性要等 `defineExpression`。
 */
export function checkExpressionShape(input: unknown, kind: ExpressionShapeKind = 'definition', options: { limits?: Partial<ExpressionLimits> } = {}): ExpressionShapeResult {
	const read = readShape(input, kind, readLimits(options.limits))
	return 'data' in read ? { valid: true, diagnostics: [] } : { valid: false, diagnostics: read.diagnostics }
}
