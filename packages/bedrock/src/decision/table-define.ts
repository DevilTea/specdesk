// 決策表的檢查和編譯（D326 第 1 點）。只檢查表格本身：形狀、型別、儲存格和輸出的值、引用的欄和輸出、ID 不重複。
// 缺口、重疊、矛盾這些分析結果不擋 define（D241）。檢查先跑完、列出全部的問題；沒有問題時才編譯，編譯時不再檢查。
import type { SourcePath } from '../core/types'
import type { DecisionTable, DecisionTableAbsence, DecisionTableCell, DecisionTableCondition, DecisionTableHitPolicy, DecisionTableInputType, DecisionTableInterval, DecisionTableType, DecisionTableValue, DecisionTableWhen } from './table-types'
import type { DecisionDiagnostic, DecisionDiagnosticCode, DecisionLiteral } from './types'
import { numberPattern } from '../core/decimal'
import { canonicalDecimal, compareDecimal, latticeRange, toUnits } from '../core/lattice'
import { isCurrency, isEnumValue, isScale, MAX_SCALE } from '../core/scalar'

const numberRegex = new RegExp(numberPattern)
const HIT_POLICIES: ReadonlySet<unknown> = new Set<DecisionTableHitPolicy>(['unique', 'first', 'deny-overrides'])

/** 格點上的閉區間，用整數單位表示；沒有界的一端是 undefined。 */
export interface UnitRange {
	readonly min: bigint | undefined
	readonly max: bigint | undefined
}

/** 整數單位是否在區間裡。bigint 和 undefined 比較一定是 false，所以沒有界的一端不另外判斷。 */
export function withinRange(units: bigint, range: UnitRange): boolean {
	return !(units < range.min!) && !(units > range.max!)
}

/** `optional` 的欄沒有值（D498 (1)）：boolean、enum 欄把它當成多一個值。 */
export const ABSENT: { readonly absent: true } = Object.freeze({ absent: true })
export type TableValue = DecisionTableValue | typeof ABSENT

/**
 * 一個欄的條件編譯後的集合：boolean、enum 是值的集合（沒有值是 {@link ABSENT}），數值是格點上的區間的聯集（空的區間已經拿掉），
 * `absent` 是沒有值時也成立。
 */
export type CompiledCell
	= | { readonly values: ReadonlySet<TableValue> }
		| { readonly ranges: readonly UnitRange[], readonly absent: boolean }

/** 欄名 → 條件；沒寫的欄不在裡面（任何值）。 */
export type CompiledWhen = ReadonlyMap<string, CompiledCell>

export interface CompiledRule {
	readonly id: string
	readonly when: CompiledWhen
	readonly outputs: Readonly<Record<string, DecisionLiteral>>
	/** 輸出的正規形式，相同的輸出才有相同的 key。 */
	readonly outputKey: string
	/** deny-overrides 下這條規則是不是 deny 規則；其他 hit policy 一律 false。 */
	readonly denies: boolean
}

export interface CompiledTable {
	readonly table: DecisionTable
	/** 數值欄的格點和範圍（整數單位）。 */
	readonly numeric: ReadonlyMap<string, { readonly scale: number, readonly range: UnitRange }>
	readonly rules: readonly CompiledRule[]
	readonly infeasible: readonly { readonly id: string, readonly when: CompiledWhen }[]
}

type Data = Readonly<Record<string, unknown>>
type NumericType = Extract<DecisionTableType, { type: 'integer' | 'decimal' | 'money' }>
type EnumType = Extract<DecisionTableType, { type: 'enum' }>
type Types = Readonly<Record<string, DecisionTableInputType>>

function isRecord(value: unknown): value is Data {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}
export function isNumericType(type: DecisionTableType): type is NumericType {
	return type.type === 'integer' || type.type === 'decimal' || type.type === 'money'
}
function scaleOf(type: NumericType): number {
	return type.type === 'integer' ? 0 : type.scale
}
/** 十進位字串而且在 scale 的格點上。 */
function onLattice(value: unknown, scale: number): value is string {
	return typeof value === 'string' && numberRegex.test(value) && toUnits(value, scale) !== undefined
}
function bound(value: string | undefined, scale: number): bigint | undefined {
	return value === undefined ? undefined : toUnits(value, scale)
}
function rangeOf(type: NumericType): UnitRange {
	return { min: bound(type.min, scaleOf(type)), max: bound(type.max, scaleOf(type)) }
}

/** 條件是有沒有值，不是值或區間。 */
export function isAbsence(condition: DecisionTableCondition): condition is DecisionTableAbsence {
	return typeof condition === 'object' && Object.hasOwn(condition, 'absent')
}

const enumSets = new WeakMap<EnumType, ReadonlySet<unknown>>()
/** enum 的值的集合：成員檢查不隨值的數量變慢，很大的 enum 也是線性時間。 */
function inEnum(type: EnumType, value: unknown): boolean {
	let values = enumSets.get(type)
	if (!values) {
		values = new Set(type.values)
		enumSets.set(type, values)
	}
	return values.has(value)
}

/** 一個值是不是型別的成員（包括範圍和格點）；是的話回傳正規形式的字面值（D369）。 */
function member(value: unknown, type: DecisionTableType): DecisionLiteral | undefined {
	if (type.type === 'boolean')
		return typeof value === 'boolean' ? { type: 'boolean', value } : undefined
	if (type.type === 'enum')
		return inEnum(type, value) ? { type: 'enum', value: value as string } : undefined
	if (!onLattice(value, scaleOf(type)) || !withinRange(toUnits(value, scaleOf(type))!, rangeOf(type)))
		return undefined
	const canonical = canonicalDecimal(value)
	return type.type === 'money' ? { type: 'money', currency: type.currency, value: canonical } : { type: type.type, value: canonical }
}

/** 區間的一邊：沒寫是 undefined，兩個都寫或值不是字串是 null。 */
function side(value: Data, open: string, closed: string): { key: string, value: string } | null | undefined {
	const key = Object.hasOwn(value, open) ? open : Object.hasOwn(value, closed) ? closed : undefined
	if (key === undefined)
		return undefined
	return (Object.hasOwn(value, open) && Object.hasOwn(value, closed)) || typeof value[key] !== 'string' ? null : { key, value: value[key] as string }
}

/** 檢查的工作量用完。 */
class TableCheckLimit extends Error {}
/** 檢查的工作量上限：每個節點和字串的每個字元算一單位。 */
export const MAX_CHECK_WORK = 10_000_000
/** 一個 JSON 值的工作量：字串是長度加一，其他是一。 */
function cost(value: unknown): number {
	return typeof value === 'string' ? value.length + 1 : 1
}

class Checker {
	readonly diagnostics: DecisionDiagnostic[] = []
	private readonly ids = new Map<string, SourcePath>()
	private work = 0

	constructor(private readonly maxWork: number) {}

	/** 花掉工作量；用完時丟出 TableCheckLimit，define 回報檢查沒有完成。 */
	tick(amount: number): void {
		this.work += amount
		if (this.work > this.maxWork)
			throw new TableCheckLimit('Decision table inspection exceeded its resource limit')
	}

	fail(code: DecisionDiagnosticCode, path: SourcePath, message: string, related?: SourcePath): false {
		this.diagnostics.push({ code, severity: 'error', path, message, ...(related ? { related: [related] } : {}) })
		return false
	}

	/** 欄位齊全、沒有不認得的欄位。 */
	keys(value: unknown, path: SourcePath, required: readonly string[], optional: readonly string[]): value is Data {
		if (!isRecord(value))
			return this.fail('SCHEMA_INVALID', path, 'Expected an object')
		const before = this.diagnostics.length
		this.tick(Object.keys(value).length + 1)
		for (const key of required) {
			if (!Object.hasOwn(value, key))
				this.fail('SCHEMA_INVALID', [...path, key], 'Missing required property')
		}
		for (const key of Object.keys(value)) {
			if (!required.includes(key) && !optional.includes(key))
				this.fail('SCHEMA_INVALID', [...path, key], 'Unexpected property')
		}
		return this.diagnostics.length === before
	}

	range(value: Data, path: SourcePath, scale: number): boolean {
		this.tick(cost(value.min) + cost(value.max))
		const bad = ['min', 'max'].filter(key => Object.hasOwn(value, key) && !onLattice(value[key], scale))
		for (const key of bad)
			this.fail('DOMAIN_INVALID', [...path, key], 'Expected a decimal string on the lattice of the type')
		if (bad.length)
			return false
		return !(typeof value.min === 'string' && typeof value.max === 'string' && compareDecimal(value.min, value.max) > 0) || this.fail('DOMAIN_INVALID', path, 'min is greater than max')
	}

	scale(value: Data, path: SourcePath): boolean {
		return isScale(value.scale) || this.fail('DOMAIN_INVALID', [...path, 'scale'], `Expected an integer scale from 0 to ${MAX_SCALE}`)
	}

	/** 型別合法時是 true；只有合法的型別會拿來檢查儲存格和輸出的值。`input` 是輸入欄：可以寫 `optional`。 */
	type(value: unknown, path: SourcePath, input: boolean): boolean {
		if (!isRecord(value))
			return this.fail('SCHEMA_INVALID', path, 'Expected a type')
		if (input && Object.hasOwn(value, 'optional')) {
			const { optional, ...rest } = value
			return optional === true ? this.type(rest, path, false) : this.fail('SCHEMA_INVALID', [...path, 'optional'], 'optional is true or left out')
		}
		switch (value.type) {
			case 'boolean':
				return this.keys(value, path, ['type'], [])
			case 'integer':
				return this.keys(value, path, ['type'], ['min', 'max']) && this.range(value, path, 0)
			case 'decimal':
				return this.keys(value, path, ['type', 'scale'], ['min', 'max']) && this.scale(value, path) && this.range(value, path, value.scale as number)
			case 'money':
				return this.keys(value, path, ['type', 'currency', 'scale'], ['min', 'max'])
					&& (isCurrency(value.currency) || this.fail('DOMAIN_INVALID', [...path, 'currency'], 'Expected an ISO 4217 style currency code such as TWD'))
					&& this.scale(value, path) && this.range(value, path, value.scale as number)
			case 'enum':
				return this.keys(value, path, ['type', 'values'], [])
					&& ((Array.isArray(value.values) && this.ticked(value.values) && value.values.length > 0 && value.values.every(isEnumValue) && new Set(value.values).size === value.values.length)
						|| this.fail('DOMAIN_INVALID', [...path, 'values'], 'Expected distinct, non-blank, single-line enum values'))
			default:
				return this.fail('SCHEMA_INVALID', [...path, 'type'], 'Unknown type')
		}
	}

	/** 名稱 → 型別的表，至少一個；全部合法時回傳它。 */
	types(value: unknown, path: SourcePath, input: boolean): Types | undefined {
		if (!isRecord(value))
			return void this.fail('SCHEMA_INVALID', path, 'Expected an object')
		const entries = Object.entries(value)
		if (!entries.length)
			return void this.fail('SCHEMA_INVALID', path, 'Expected at least one entry')
		const valid = entries.map(([name, type]) => name ? this.type(type, [...path, name], input) : this.fail('SCHEMA_INVALID', [...path, name], 'Names are non-empty strings'))
		return valid.every(Boolean) ? value as Types : undefined
	}

	/** 陣列的每一項都花掉工作量；回傳 true，方便串在條件裡。 */
	ticked(values: readonly unknown[]): true {
		this.tick(values.reduce<number>((total, item) => total + cost(item), 1))
		return true
	}

	interval(value: unknown, type: DecisionTableType, path: SourcePath): void {
		if (!this.keys(value, path, [], ['gt', 'gte', 'lt', 'lte']))
			return
		this.ticked(Object.values(value))
		const lower = side(value, 'gt', 'gte')
		const upper = side(value, 'lt', 'lte')
		if (lower === null || upper === null || (!lower && !upper))
			return void this.fail('SCHEMA_INVALID', path, 'An interval has at most one lower bound (gt or gte), at most one upper bound (lt or lte) and at least one of them')
		if (!isNumericType(type))
			return void this.fail('CELL_INVALID', path, 'Intervals need a numeric column')
		const bad = [lower, upper].filter(item => item && !onLattice(item.value, scaleOf(type)))
		for (const item of bad)
			this.fail('CELL_INVALID', [...path, item!.key], 'Expected a decimal string on the lattice of the column')
		if (!bad.length && lower && upper && compareDecimal(lower.value, upper.value) > 0)
			this.fail('CELL_INVALID', path, 'The lower bound is greater than the upper bound')
	}

	absence(value: Data, type: DecisionTableInputType, path: SourcePath): void {
		if (!this.keys(value, path, ['absent'], []))
			return
		if (typeof value.absent !== 'boolean')
			this.fail('SCHEMA_INVALID', [...path, 'absent'], 'Expected true (no value) or false (any value)')
		else if (!type.optional)
			this.fail('CELL_INVALID', path, 'absent needs an optional column')
	}

	condition(value: unknown, type: DecisionTableInputType, path: SourcePath): void {
		this.tick(cost(value))
		if (typeof value === 'boolean') {
			if (type.type !== 'boolean')
				this.fail('CELL_INVALID', path, 'A boolean condition needs a boolean column')
		}
		else if (typeof value === 'string') {
			if (type.type === 'boolean')
				this.fail('CELL_INVALID', path, 'A boolean column takes true or false')
			else if (type.type === 'enum' && !inEnum(type, value))
				this.fail('CELL_INVALID', path, 'The value is not one of the enum values')
			else if (isNumericType(type) && !onLattice(value, scaleOf(type)))
				this.fail('CELL_INVALID', path, 'Expected a decimal string on the lattice of the column')
		}
		else if (isRecord(value) && Object.hasOwn(value, 'absent')) {
			this.absence(value, type, path)
		}
		else if (isRecord(value)) {
			this.interval(value, type, path)
		}
		else {
			this.fail('SCHEMA_INVALID', path, 'Expected a value, an interval or an array of them')
		}
	}

	when(value: unknown, inputs: Types | undefined, path: SourcePath): void {
		if (!isRecord(value))
			return void this.fail('SCHEMA_INVALID', path, 'Expected an object')
		for (const [name, cell] of Object.entries(value)) {
			const cellPath = [...path, name]
			if (!inputs)
				continue
			if (!Object.hasOwn(inputs, name)) {
				this.fail('INPUT_NOT_FOUND', cellPath, 'The column is not an input of the table')
			}
			else if (!Array.isArray(cell)) {
				this.condition(cell, inputs[name]!, cellPath)
			}
			else if (!cell.length) {
				this.fail('SCHEMA_INVALID', cellPath, 'A union needs at least one condition')
			}
			else {
				for (const [index, item] of cell.entries())
					this.condition(Array.isArray(item) ? null : item, inputs[name]!, [...cellPath, index])
			}
		}
	}

	id(value: Data, path: SourcePath): void {
		this.tick(cost(value.id))
		if (typeof value.id !== 'string' || !value.id)
			return void this.fail('SCHEMA_INVALID', [...path, 'id'], 'Expected a non-empty string')
		const first = this.ids.get(value.id)
		if (first)
			return void this.fail('ID_DUPLICATE', [...path, 'id'], 'Rules and infeasible combinations need distinct IDs', first)
		this.ids.set(value.id, [...path, 'id'])
	}

	value(value: unknown, outputs: Types, name: string, path: SourcePath): void {
		this.tick(cost(value))
		if (!member(value, outputs[name]!))
			this.fail('OUTPUT_DOMAIN', path, 'The value is not a member of the output type')
	}

	deny(value: unknown, outputs: Types | undefined): void {
		if (!this.keys(value, ['deny'], ['output', 'values'], []))
			return
		const output = value.output
		const known = typeof output === 'string' && outputs !== undefined && Object.hasOwn(outputs, output)
		if (typeof output !== 'string')
			this.fail('SCHEMA_INVALID', ['deny', 'output'], 'Expected an output name')
		else if (outputs && !known)
			this.fail('OUTPUT_NOT_FOUND', ['deny', 'output'], 'deny.output is not an output of the table')
		if (!Array.isArray(value.values))
			return void this.fail('SCHEMA_INVALID', ['deny', 'values'], 'Expected an array')
		if (known) {
			for (const [index, item] of value.values.entries())
				this.value(item, outputs, output, ['deny', 'values', index])
		}
	}

	rule(value: unknown, inputs: Types | undefined, outputs: Types | undefined, path: SourcePath): void {
		if (!this.keys(value, path, ['id', 'then'], ['when']))
			return
		this.id(value, path)
		if (Object.hasOwn(value, 'when'))
			this.when(value.when, inputs, [...path, 'when'])
		const then = value.then
		if (!isRecord(then))
			return void this.fail('SCHEMA_INVALID', [...path, 'then'], 'Expected an object')
		if (!outputs)
			return
		for (const [name, item] of Object.entries(then)) {
			if (Object.hasOwn(outputs, name))
				this.value(item, outputs, name, [...path, 'then', name])
			else
				this.fail('OUTPUT_NOT_FOUND', [...path, 'then', name], 'The key is not an output of the table')
		}
		for (const name of Object.keys(outputs)
			.filter(key => !Object.hasOwn(then, key)))
			this.fail('OUTPUT_MISSING', [...path, 'then'], `The rule does not set the output ${JSON.stringify(name)}`)
	}

	infeasible(value: unknown, inputs: Types | undefined, path: SourcePath): void {
		if (!this.keys(value, path, ['id', 'when'], []))
			return
		this.id(value, path)
		this.when(value.when, inputs, [...path, 'when'])
	}

	table(value: unknown): void {
		if (!this.keys(value, [], ['inputs', 'outputs', 'hitPolicy', 'rules'], ['deny', 'infeasible']))
			return
		const inputs = this.types(value.inputs, ['inputs'], true)
		const outputs = this.types(value.outputs, ['outputs'], false)
		const hitPolicy = value.hitPolicy
		if (!HIT_POLICIES.has(hitPolicy))
			this.fail('SCHEMA_INVALID', ['hitPolicy'], 'Expected unique, first or deny-overrides')
		else if (hitPolicy !== 'deny-overrides' && Object.hasOwn(value, 'deny'))
			this.fail('SCHEMA_INVALID', ['deny'], 'Only deny-overrides takes deny')
		else if (hitPolicy === 'deny-overrides' && !Object.hasOwn(value, 'deny'))
			this.fail('SCHEMA_INVALID', ['deny'], 'deny-overrides needs deny')
		else if (hitPolicy === 'deny-overrides')
			this.deny(value.deny, outputs)
		if (!Array.isArray(value.rules))
			this.fail('SCHEMA_INVALID', ['rules'], 'Expected an array')
		else
			value.rules.forEach((rule, index) => this.rule(rule, inputs, outputs, ['rules', index]))
		if (Object.hasOwn(value, 'infeasible') && !Array.isArray(value.infeasible))
			this.fail('SCHEMA_INVALID', ['infeasible'], 'Expected an array')
		else
			((value.infeasible ?? []) as readonly unknown[]).forEach((entry, index) => this.infeasible(entry, inputs, ['infeasible', index]))
	}
}

// 以下只處理檢查過的表，所以不再判斷形狀和值。

/** 一個數值條件在格點上的區間；沒有值的條件沒有區間，「有值」是整條數線。 */
export function compileCondition(condition: DecisionTableCondition, type: DecisionTableType): UnitRange[] {
	if (isAbsence(condition))
		return condition.absent ? [] : [{ min: undefined, max: undefined }]
	const scale = scaleOf(type as NumericType)
	if (typeof condition === 'string') {
		const units = toUnits(condition, scale)
		return [{ min: units, max: units }]
	}
	const interval = condition as DecisionTableInterval
	const lower = interval.gt ?? interval.gte
	const upper = interval.lt ?? interval.lte
	const range = latticeRange({
		...(lower === undefined ? {} : { lower: { value: lower, inclusive: interval.gte !== undefined } }),
		...(upper === undefined ? {} : { upper: { value: upper, inclusive: interval.lte !== undefined } }),
	}, scale)
	return range.empty ? [] : [{ min: range.min, max: range.max }]
}

export function compileWhen(when: DecisionTableWhen | undefined, inputs: Types): CompiledWhen {
	return new Map(Object.entries(when ?? {})
		.map(([name, cell]: [string, DecisionTableCell]) => {
			const type = inputs[name]!
			const items = (Array.isArray(cell) ? cell : [cell]) as readonly DecisionTableCondition[]
			const compiled: CompiledCell = isNumericType(type)
				? { ranges: items.flatMap(item => compileCondition(item, type)), absent: items.some(item => isAbsence(item) && item.absent) }
				: { values: new Set(items.flatMap((item): readonly TableValue[] => !isAbsence(item) ? [item as DecisionTableValue] : item.absent ? [ABSENT] : type.type === 'boolean' ? [true, false] : (type as EnumType).values)) }
			return [name, compiled]
		}))
}

function compile(table: DecisionTable): CompiledTable {
	const outputNames = Object.keys(table.outputs)
	const key = (literals: readonly DecisionLiteral[]): string => JSON.stringify(literals.map(literal => literal.value))
	const deny = table.deny && new Set(table.deny.values.map(value => key([member(value, table.outputs[table.deny!.output]!)!])))
	return {
		table,
		numeric: new Map(Object.entries(table.inputs)
			.filter((entry): entry is [string, NumericType] => isNumericType(entry[1]))
			.map(([name, type]) => [name, { scale: scaleOf(type), range: rangeOf(type) }])),
		rules: table.rules.map((rule) => {
			const literals = outputNames.map(name => Object.freeze(member(rule.then[name], table.outputs[name]!)!))
			return {
				id: rule.id,
				when: compileWhen(rule.when, table.inputs),
				outputs: Object.freeze(Object.fromEntries(outputNames.map((name, index) => [name, literals[index]!]))),
				outputKey: key(literals),
				denies: deny !== undefined && deny.has(key([literals[outputNames.indexOf(table.deny!.output)]!])),
			}
		}),
		infeasible: (table.infeasible ?? []).map(entry => ({ id: entry.id, when: compileWhen(entry.when, table.inputs) })),
	}
}

/**
 * 檢查已經是 JSON 快照的決策表；全部合法時回傳編譯後的表，否則回傳全部的 diagnostics，工作量用完時回傳 `limit`。
 * `maxWork` 只給測試調整。
 */
export function compileTable(value: unknown, maxWork = MAX_CHECK_WORK): { table: CompiledTable } | { diagnostics: readonly DecisionDiagnostic[] } | { limit: string } {
	const check = new Checker(maxWork)
	try {
		check.table(value)
	}
	catch (error) {
		if (error instanceof TableCheckLimit)
			return { limit: error.message }
		throw error
	}
	return check.diagnostics.length ? { diagnostics: check.diagnostics } : { table: compile(value as DecisionTable) }
}

/**
 * 檢查並編譯分析時額外排除的區域：JSON 快照的陣列，每一項的寫法和規則的 `when` 相同，path 是 `["exclude", <索引>, ...]`。
 * `maxWork` 只給測試調整。
 */
export function compileExclusions(value: unknown, inputs: Readonly<Record<string, DecisionTableInputType>>, maxWork = MAX_CHECK_WORK): { regions: readonly CompiledWhen[] } | { diagnostics: readonly DecisionDiagnostic[] } | { limit: string } {
	if (!Array.isArray(value))
		return { diagnostics: [{ code: 'SCHEMA_INVALID', severity: 'error', path: ['exclude'], message: 'Expected an array' }] }
	const check = new Checker(maxWork)
	try {
		value.forEach((entry, index) => check.when(entry, inputs, ['exclude', index]))
	}
	catch (error) {
		if (error instanceof TableCheckLimit)
			return { limit: error.message }
		throw error
	}
	return check.diagnostics.length ? { diagnostics: check.diagnostics } : { regions: value.map(entry => compileWhen(entry as DecisionTableWhen, inputs)) }
}
