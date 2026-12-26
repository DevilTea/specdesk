// 決策表的暴力 oracle：在有限的值域上列舉每一組輸入，直接照 docs/decision/table-format.md 的語意算出結果。
// 刻意不用 src 的任何程式（十進位、格點、編譯後的表），數值一律換成 10^-SCALE 的整數比較。
import type { DecisionTable, DecisionTableCell, DecisionTableCondition, DecisionTableInterval, DecisionTableType, DecisionTableValue } from '../../../src/decision/table-types'

export const SCALE = 24

/** 十進位字串 → 10^-SCALE 的整數（測試用的值都不超過 SCALE 位小數）。 */
export function scaled(value: string): bigint {
	const negative = value.startsWith('-')
	const [whole = '0', fraction = ''] = (negative ? value.slice(1) : value).split('.')
	const magnitude = BigInt(whole + fraction.padEnd(SCALE, '0'))
	return negative ? -magnitude : magnitude
}

/** 整數（10^-scale 的倍數）寫成最短的十進位字串：去掉結尾的零，`-0` 寫成 `0`。 */
export function shortest(units: bigint, scale: number): string {
	const negative = units < 0n
	let digits = (negative ? -units : units).toString()
		.padStart(scale + 1, '0')
	let whole = digits.slice(0, digits.length - scale)
	let fraction = digits.slice(digits.length - scale)
	fraction = fraction.replace(/0+$/, '')
	digits = whole + fraction
	whole = whole || '0'
	const text = fraction ? `${whole}.${fraction}` : whole
	return negative && /[1-9]/.test(digits) ? `-${text}` : text
}

/** 一個欄的所有值；數值欄要寫 `min` 和 `max`。 */
export function columnValues(type: DecisionTableType): DecisionTableValue[] {
	switch (type.type) {
		case 'boolean': return [true, false]
		case 'enum': return [...type.values]
		default: {
			const scale = type.type === 'integer' ? 0 : type.scale
			const step = 10n ** BigInt(SCALE - scale)
			const values: string[] = []
			for (let units = scaled(type.min!); units <= scaled(type.max!); units += step)
				values.push(shortest(units / step, scale))
			return values
		}
	}
}

/** 所有輸入的組合（欄名 → 值）。 */
export function allInputs(table: DecisionTable): Record<string, DecisionTableValue>[] {
	let combinations: Record<string, DecisionTableValue>[] = [{}]
	for (const [name, type] of Object.entries(table.inputs)) {
		const next: Record<string, DecisionTableValue>[] = []
		for (const combination of combinations) {
			for (const value of columnValues(type))
				next.push({ ...combination, [name]: value })
		}
		combinations = next
	}
	return combinations
}

/** 這裡的表沒有 `optional` 的欄（那一種在 table-optional.unit.test.ts），條件只有值和區間。 */
function conditionHolds(condition: DecisionTableValue | DecisionTableInterval, value: DecisionTableValue, type: DecisionTableType): boolean {
	if (typeof condition === 'boolean')
		return condition === value
	if (typeof condition === 'string')
		return sameValue(type, condition, value)
	const x = scaled(value as string)
	if (condition.gt !== undefined && !(x > scaled(condition.gt)))
		return false
	if (condition.gte !== undefined && !(x >= scaled(condition.gte)))
		return false
	if (condition.lt !== undefined && !(x < scaled(condition.lt)))
		return false
	if (condition.lte !== undefined && !(x <= scaled(condition.lte)))
		return false
	return true
}

function cellHolds(cell: DecisionTableCell, value: DecisionTableValue, type: DecisionTableType): boolean {
	return (Array.isArray(cell) ? cell : [cell]).some(condition => conditionHolds(condition as Exclude<DecisionTableCondition, { absent: boolean }>, value, type))
}

export function whenHolds(table: DecisionTable, when: Readonly<Record<string, DecisionTableCell>> | undefined, inputs: Record<string, DecisionTableValue>): boolean {
	return Object.entries(when ?? {})
		.every(([name, cell]) => cellHolds(cell, inputs[name]!, table.inputs[name]!))
}

function sameValue(type: DecisionTableType, a: DecisionTableValue, b: DecisionTableValue): boolean {
	return type.type === 'boolean' || type.type === 'enum' ? a === b : scaled(a as string) === scaled(b as string)
}

/** 輸入落在不可能的組合裡：在值域之外，不依規則回答（D371）。 */
export interface OracleOutside {
	status: 'infeasible'
	infeasible: string[]
}

export interface OracleResult {
	status: 'decided' | 'gap' | 'contradiction'
	matched: string[]
	deciding: string[]
	/** 決定時的輸出：輸出名稱 → 最短的十進位字串或原值。 */
	outputs?: Record<string, DecisionTableValue>
}

/** unique 命中多條、輸出不同是矛盾；first 只看第一條；deny-overrides 只看決定結果的那組（有 deny 時是 deny 規則）。 */
export function oracleMatch(table: DecisionTable, inputs: Record<string, DecisionTableValue>): OracleResult | OracleOutside {
	const infeasible = (table.infeasible ?? []).filter(entry => whenHolds(table, entry.when, inputs))
		.map(entry => entry.id)
	if (infeasible.length)
		return { status: 'infeasible', infeasible }
	const matched = table.rules.filter(rule => whenHolds(table, rule.when, inputs))
	let deciding = matched
	if (table.hitPolicy === 'first') {
		deciding = matched.slice(0, 1)
	}
	else if (table.hitPolicy === 'deny-overrides') {
		const deny = table.deny!
		const denying = matched.filter(rule => deny.values.some(value => sameValue(table.outputs[deny.output]!, value, rule.then[deny.output]!)))
		if (denying.length)
			deciding = denying
	}
	const base = { matched: matched.map(rule => rule.id), deciding: deciding.map(rule => rule.id) }
	if (!deciding.length)
		return { ...base, status: 'gap' }
	const outputs = Object.entries(table.outputs)
	const agree = deciding.every(rule => outputs.every(([name, type]) => sameValue(type, rule.then[name]!, deciding[0]!.then[name]!)))
	if (!agree)
		return { ...base, status: 'contradiction' }
	return {
		...base,
		status: 'decided',
		outputs: Object.fromEntries(outputs.map(([name, type]) => {
			const value = deciding[0]!.then[name]!
			return [name, typeof value === 'string' && type.type !== 'enum' ? shortest(scaled(value), SCALE) : value]
		})),
	}
}

/** 一組輸入的 key：照欄的順序。 */
export function inputKey(table: DecisionTable, inputs: Record<string, DecisionTableValue>): string {
	return JSON.stringify(Object.keys(table.inputs)
		.map(name => inputs[name]))
}

/** 輸出值的 key：數值依數學上的值。 */
export function valueKey(type: DecisionTableType, value: DecisionTableValue): string {
	return typeof value === 'string' && type.type !== 'enum' ? shortest(scaled(value), SCALE) : JSON.stringify(value)
}

/** 一組輸出值的 key：不重複、排序之後連接，和順序無關。 */
export function valueSetKey(keys: readonly string[]): string {
	return [...new Set(keys)].sort()
		.join('|')
}

/** 分析的暴力版本：列舉每一組輸入，每一項都是輸入 key 的集合。 */
export interface OracleAnalysis {
	possible: Set<string>
	gaps: Set<string>
	/** 決定結果的那組規則（ID 用逗號連接）→ 輸入。 */
	overlaps: Map<string, Set<string>>
	contradictions: Map<string, Set<string>>
	matches: Map<string, Set<string>>
	decides: Map<string, Set<string>>
	unreachable: string[]
	ineffective: string[]
	/** 輸出名稱 → 值的集合的 key（valueSetKey）→ 輸入。缺口的輸入不在裡面。 */
	outputs: Map<string, Map<string, Set<string>>>
}

function add<K>(map: Map<K, Set<string>>, key: K, value: string): void {
	const set = map.get(key)
	if (set)
		set.add(value)
	else
		map.set(key, new Set([value]))
}

/**
 * 照 docs/decision/table-analysis.md 的語意，在有限的值域上逐一算出分析的每一項。可能的值域是全部的輸入扣掉不可能的組合和
 * `exclude`；重疊只在 unique 下、決定結果的規則超過一條而且輸出相同；輸出值的區域依決定結果的規則在那個輸出上給出的
 * 值的集合分組。
 */
export function oracleAnalyze(table: DecisionTable, exclude: readonly Readonly<Record<string, DecisionTableCell>>[] = []): OracleAnalysis {
	const result: OracleAnalysis = { possible: new Set(), gaps: new Set(), overlaps: new Map(), contradictions: new Map(), matches: new Map(), decides: new Map(), unreachable: [], ineffective: [], outputs: new Map() }
	for (const inputs of allInputs(table)) {
		if (exclude.some(when => whenHolds(table, when, inputs)))
			continue
		const outcome = oracleMatch(table, inputs)
		if (outcome.status === 'infeasible')
			continue
		const key = inputKey(table, inputs)
		result.possible.add(key)
		for (const id of outcome.matched)
			add(result.matches, id, key)
		for (const id of outcome.deciding)
			add(result.decides, id, key)
		if (outcome.status === 'gap') {
			result.gaps.add(key)
			continue
		}
		const group = outcome.deciding.join(',')
		if (outcome.status === 'contradiction')
			add(result.contradictions, group, key)
		else if (table.hitPolicy === 'unique' && outcome.deciding.length > 1)
			add(result.overlaps, group, key)
		const deciding = table.rules.filter(rule => outcome.deciding.includes(rule.id))
		for (const [name, type] of Object.entries(table.outputs)) {
			if (!result.outputs.has(name))
				result.outputs.set(name, new Map())
			add(result.outputs.get(name)!, valueSetKey(deciding.map(rule => valueKey(type, rule.then[name]!))), key)
		}
	}
	result.unreachable = table.rules.filter(rule => !result.matches.has(rule.id))
		.map(rule => rule.id)
	result.ineffective = table.rules.filter(rule => result.matches.has(rule.id) && !result.decides.has(rule.id))
		.map(rule => rule.id)
	return result
}
