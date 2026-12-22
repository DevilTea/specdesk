// 決策表的方塊代數（D326 第 2 點）：一個方塊是每一欄一個集合的直積。boolean、enum 欄的集合是值的位元遮罩，數值欄的
// 集合是格點上的閉區間（整數單位）的聯集。區域是互不相交的方塊的陣列，交集、差集都在方塊上精確計算，不列舉組合。
import type { CompiledCell, CompiledTable, CompiledWhen, TableValue, UnitRange } from './table-define'
import type { DecisionTableCell, DecisionTableCondition, DecisionTableInput, DecisionTableInputType, DecisionTableValue, DecisionTableWhen } from './table-types'
import { canonicalDecimal, fromUnits } from '../core/lattice'
import { ABSENT, isNumericType } from './table-define'

/** 數值欄的集合：依下界排序、互不相交也不相鄰、不空的閉區間；沒有界的一端是 undefined。 */
export type NumericSet = readonly UnitRange[]
/** `optional` 的數值欄的集合：有值時的區間，加上包不包括沒有值（D498 (1)）。 */
export interface OptionalSet { readonly ranges: NumericSet, readonly absent: boolean }
/** 一欄的集合：boolean、enum 是位元遮罩（第 i 位是欄的第 i 個值，`optional` 的欄最後一位是沒有值），數值是區間的聯集。 */
export type CellSet = bigint | NumericSet | OptionalSet
/** 方塊：照欄的順序，每一欄一個不空的集合。 */
export type Box = readonly CellSet[]

export type Column
	= | { readonly name: string, readonly kind: 'finite', readonly type: DecisionTableInputType, readonly values: readonly TableValue[], readonly index: ReadonlyMap<TableValue, number>, readonly full: bigint }
		| { readonly name: string, readonly kind: 'numeric', readonly type: DecisionTableInputType, readonly scale: number, readonly range: UnitRange, readonly full: NumericSet | OptionalSet }

/** 數值欄的集合裡有值的部分。 */
export function rangesOf(cell: NumericSet | OptionalSet): NumericSet {
	return isOptional(cell) ? cell.ranges : cell
}

function isOptional(cell: NumericSet | OptionalSet): cell is OptionalSet {
	return !Array.isArray(cell)
}

/** 方塊代數的預算用完：工作集的方塊數或計算量超過上限。 */
export class BoxLimit extends Error {}

/**
 * 方塊代數的預算：工作集最多幾個方塊、最多做多少單位的計算。計算量照實際的工作計：數值欄的一次運算是兩邊的區間數，
 * boolean、enum 欄的一次運算是遮罩的大小（每 1,024 個值多算一單位），組出一個方塊是欄數。
 */
export interface BoxLimits {
	readonly maxBoxes: number
	readonly maxWork: number
}

/** 每 1,024 個值多算一單位：很大的 enum 的遮罩運算和建 key 都和遮罩的大小成正比。 */
const MASK_BITS_PER_UNIT = 1024

export class BoxBudget {
	/** 工作集出現過最多的方塊數。 */
	peak = 0
	private work = 0
	private readonly weights: readonly number[]

	constructor(readonly limits: BoxLimits, columns: readonly Column[] = []) {
		this.weights = columns.map(column => column.kind === 'finite' ? 1 + Math.floor(column.values.length / MASK_BITS_PER_UNIT) : 1)
	}

	/** 一欄的一次運算：數值欄是兩邊的區間數，boolean、enum 欄是遮罩的大小。 */
	cost(index: number, a: CellSet, b?: CellSet): number {
		if (typeof a === 'bigint')
			return this.weights[index] ?? 1
		return rangesOf(a).length + (b === undefined ? 0 : rangesOf(b as NumericSet | OptionalSet).length)
	}

	tick(amount: number): void {
		this.work += amount
		if (this.work > this.limits.maxWork)
			throw new BoxLimit('Box algebra work limit exceeded')
	}

	/** 記下工作集的大小；超過上限時丟出 BoxLimit。 */
	hold(count: number): void {
		if (count > this.peak)
			this.peak = count
		if (count > this.limits.maxBoxes)
			throw new BoxLimit('Box algebra box limit exceeded')
	}
}

// 以下的 lo、hi 是 undefined 時代表沒有界（負無限大、正無限大）。

// bigint 和 undefined 比較一定是 false，所以沒有界的一端不另外判斷（和 table-define 的 withinRange 相同）。
function maxLower(a: bigint | undefined, b: bigint | undefined): bigint | undefined {
	return b === undefined || a! > b ? a : b
}
function minUpper(a: bigint | undefined, b: bigint | undefined): bigint | undefined {
	return b === undefined || a! < b ? a : b
}
function emptyRange(min: bigint | undefined, max: bigint | undefined): boolean {
	return min! > max!
}
/** 依下界排序（沒有下界的排最前面）。 */
function byLower(a: UnitRange, b: UnitRange): number {
	if (a.min === b.min)
		return 0
	if (a.min === undefined)
		return -1
	if (b.min === undefined)
		return 1
	return a.min < b.min ? -1 : 1
}

/** 區間的聯集寫成正規形式：拿掉空的區間，重疊或相鄰（格點上中間沒有值）的合併。 */
export function normalizeRanges(ranges: readonly UnitRange[]): NumericSet {
	const sorted = ranges.filter(range => !emptyRange(range.min, range.max))
		.sort(byLower)
	const result: UnitRange[] = []
	for (const range of sorted) {
		const last = result.at(-1)
		if (last && (last.max === undefined || range.min === undefined || range.min <= last.max + 1n)) {
			result[result.length - 1] = { min: last.min, max: last.max === undefined || range.max === undefined ? undefined : last.max > range.max ? last.max : range.max }
			continue
		}
		result.push(range)
	}
	return result
}

/** 上界 a 比 b 小（undefined 是正無限大）。 */
function endsBefore(a: bigint | undefined, b: bigint | undefined): boolean {
	return a !== undefined && (b === undefined || a < b)
}

/** 兩個正規形式的交集：照下界的順序同時走兩邊，線性時間；結果仍是正規形式。 */
function intersectRanges(a: NumericSet, b: NumericSet): NumericSet {
	const result: UnitRange[] = []
	let i = 0
	let j = 0
	while (i < a.length && j < b.length) {
		const x = a[i]!
		const y = b[j]!
		const min = maxLower(x.min, y.min)
		const max = minUpper(x.max, y.max)
		if (!emptyRange(min, max))
			result.push({ min, max })
		// 先結束的那一段不會再和另一邊後面的區間相交。
		if (endsBefore(x.max, y.max))
			i++
		else
			j++
	}
	return result
}

/** b 在整條數線上的補集。 */
function complement(b: NumericSet): NumericSet {
	const result: UnitRange[] = []
	// 目前這段空隙的起點；undefined 是負無限大。b 是正規形式，區間之間至少隔一個格點，所以空隙不會是空的。
	let from: bigint | undefined
	for (const range of b) {
		if (range.min !== undefined)
			result.push({ min: from, max: range.min - 1n })
		if (range.max === undefined)
			return result
		from = range.max + 1n
	}
	result.push({ min: from, max: undefined })
	return result
}

function subtractRanges(a: NumericSet, b: NumericSet): NumericSet {
	return intersectRanges(a, complement(b))
}

function sameRanges(a: NumericSet, b: NumericSet): boolean {
	return a.length === b.length && a.every((range, index) => range.min === b[index]!.min && range.max === b[index]!.max)
}

// 同一欄的集合一定是同一種寫法：有沒有 `optional` 由欄決定。
function intersectCell(a: CellSet, b: CellSet): CellSet {
	if (typeof a === 'bigint')
		return a & (b as bigint)
	return isOptional(a) ? { ranges: intersectRanges(a.ranges, (b as OptionalSet).ranges), absent: a.absent && (b as OptionalSet).absent } : intersectRanges(a, b as NumericSet)
}
function subtractCell(a: CellSet, b: CellSet): CellSet {
	if (typeof a === 'bigint')
		return a & ~(b as bigint)
	return isOptional(a) ? { ranges: subtractRanges(a.ranges, (b as OptionalSet).ranges), absent: a.absent && !(b as OptionalSet).absent } : subtractRanges(a, b as NumericSet)
}
function emptyCell(cell: CellSet): boolean {
	if (typeof cell === 'bigint')
		return cell === 0n
	return rangesOf(cell).length === 0 && !(isOptional(cell) && cell.absent)
}
export function sameCell(a: CellSet, b: CellSet): boolean {
	if (typeof a === 'bigint')
		return a === b
	return sameRanges(rangesOf(a), rangesOf(b as NumericSet | OptionalSet)) && (!isOptional(a) || a.absent === (b as OptionalSet).absent)
}

/** 兩個方塊的交集；空的時候是 undefined。 */
export function intersectBox(a: Box, b: Box, budget: BoxBudget): Box | undefined {
	const result: CellSet[] = []
	for (let index = 0; index < a.length; index++) {
		budget.tick(budget.cost(index, a[index]!, b[index]!))
		const cell = intersectCell(a[index]!, b[index]!)
		if (emptyCell(cell))
			return undefined
		result.push(cell)
	}
	return result
}

/**
 * 把 a 切成在 b 裡面的部分（`inside`，沒有交集時是 undefined）和在 b 外面的部分（`outside`，互不相交的方塊）。
 * 外面的部分逐欄切：第 i 塊的前 i 欄取交集、第 i 欄取差集、後面的欄照舊，所以最多是欄數塊。
 */
export function splitBox(a: Box, b: Box, budget: BoxBudget): { inside: Box | undefined, outside: Box[] } {
	const inside = intersectBox(a, b, budget)
	if (!inside)
		return { inside, outside: [a] }
	const outside: Box[] = []
	for (let index = 0; index < a.length; index++) {
		// 差集是補集加上交集，兩次都和兩邊的區間數成正比；組出一塊是欄數。
		budget.tick(2 * budget.cost(index, a[index]!, b[index]!))
		const rest = subtractCell(a[index]!, b[index]!)
		if (!emptyCell(rest)) {
			budget.tick(a.length)
			outside.push([...inside.slice(0, index), rest, ...a.slice(index + 1)])
		}
	}
	return { inside, outside }
}

/** 區域減掉一個方塊。 */
export function subtractRegion(region: readonly Box[], box: Box, budget: BoxBudget): Box[] {
	const result = region.flatMap(item => splitBox(item, box, budget).outside)
	budget.hold(result.length)
	return result
}

/** 區域和一個方塊的交集。 */
export function intersectRegion(region: readonly Box[], box: Box, budget: BoxBudget): Box[] {
	const result: Box[] = []
	for (const item of region) {
		const inside = intersectBox(item, box, budget)
		if (inside)
			result.push(inside)
	}
	budget.hold(result.length)
	return result
}

/** 合併時用的 key：遮罩換成這次合併裡的編號（不把很大的 bigint 轉成字串），區間寫成端點。 */
function keyer(): (cell: CellSet) => string {
	const ids = new Map<bigint, number>()
	return (cell) => {
		if (typeof cell !== 'bigint') {
			return rangesOf(cell)
				.map(range => `${range.min ?? ''}:${range.max ?? ''}`)
				.join(',') + (isOptional(cell) && cell.absent ? '?' : '')
		}
		let id = ids.get(cell)
		if (id === undefined) {
			id = ids.size
			ids.set(cell, id)
		}
		return `#${id}`
	}
}

function unionCell(a: CellSet, b: CellSet): CellSet {
	if (typeof a === 'bigint')
		return a | (b as bigint)
	const ranges = normalizeRanges([...rangesOf(a), ...rangesOf(b as NumericSet | OptionalSet)])
	return isOptional(a) ? { ranges, absent: a.absent || (b as OptionalSet).absent } : ranges
}

/**
 * 合併互不相交的方塊：只差一欄的方塊合成一塊（那一欄取聯集），直到不能再合併。結果仍然互不相交，涵蓋的範圍不變，
 * 只是方塊比較少，列出來比較好讀。
 */
export function coalesce(region: readonly Box[], budget: BoxBudget): Box[] {
	let current = [...region]
	const width = current[0]?.length ?? 0
	const cellKey = keyer()
	let changed = current.length > 1
	while (changed) {
		changed = false
		for (let column = 0; column < width && current.length > 1; column++) {
			const groups = new Map<string, Box>()
			for (const box of current) {
				const key = box.map((cell, index) => {
					budget.tick(budget.cost(index, cell))
					return index === column ? '' : cellKey(cell)
				})
					.join('|')
				const found = groups.get(key)
				if (found) {
					budget.tick(budget.cost(column, found[column]!, box[column]!))
					groups.set(key, [...found.slice(0, column), unionCell(found[column]!, box[column]!), ...found.slice(column + 1)])
					changed = true
				}
				else {
					groups.set(key, box)
				}
			}
			current = [...groups.values()]
		}
	}
	return current
}

/** 合併方塊只為了好讀：預算用完時照原樣回傳，結果仍然正確、完整。 */
export function tidy(region: readonly Box[], budget: BoxBudget): Box[] {
	try {
		return coalesce(region, budget)
	}
	catch (error) {
		if (error instanceof BoxLimit)
			return [...region]
		throw error
	}
}

/** 位元遮罩：第 i 位對應 indexes 裡的值。逐位元 OR 很大的 bigint 是平方時間，所以先組成十六進位字串。 */
function mask(indexes: Iterable<number>, size: number): bigint {
	const nibbles = new Uint8Array(Math.ceil(size / 4))
	for (const index of indexes)
		nibbles[nibbles.length - 1 - (index >> 2)]! |= 1 << (index & 3)
	let hex = ''
	for (const nibble of nibbles)
		hex += nibble.toString(16)
	return hex ? BigInt(`0x${hex}`) : 0n
}

/** 遮罩裡的位元位置，由小到大。 */
export function maskIndexes(value: bigint): number[] {
	const bits = value.toString(2)
	const result: number[] = []
	for (let index = bits.length - 1; index >= 0; index--) {
		if (bits[index] === '1')
			result.push(bits.length - 1 - index)
	}
	return result
}

/** 表格的欄，照 `inputs` 的順序。 */
export function tableColumns(table: CompiledTable): Column[] {
	return Object.entries(table.table.inputs)
		.map(([name, type]): Column => {
			if (isNumericType(type)) {
				const { scale, range } = table.numeric.get(name)!
				return { name, kind: 'numeric', type, scale, range, full: type.optional ? { ranges: [range], absent: true } : [range] }
			}
			const values: readonly TableValue[] = [...(type.type === 'boolean' ? [true, false] : type.values), ...(type.optional ? [ABSENT] : [])]
			return { name, kind: 'finite', type, values, index: new Map(values.map((value, index) => [value, index])), full: (1n << BigInt(values.length)) - 1n }
		})
}

function cellSet(column: Column, cell: CompiledCell): CellSet {
	if (column.kind === 'finite')
		return mask([...(cell as { values: ReadonlySet<TableValue> }).values].map(value => column.index.get(value)!), column.values.length)
	const { ranges, absent } = cell as Extract<CompiledCell, { ranges: unknown }>
	const inside = intersectRanges(normalizeRanges(ranges), [column.range])
	return column.type.optional ? { ranges: inside, absent } : inside
}

/** 規則或不可能的組合的條件寫成方塊；有一欄是空的集合時是 undefined（條件永遠不成立）。沒寫的欄是整欄。 */
export function whenBox(columns: readonly Column[], when: CompiledWhen): Box | undefined {
	const box = columns.map(column => when.has(column.name) ? cellSet(column, when.get(column.name)!) : column.full)
	return box.some(emptyCell) ? undefined : box
}

export function fullBox(columns: readonly Column[]): Box {
	return columns.map(column => column.full)
}

function decimalText(units: bigint, scale: number): string {
	return canonicalDecimal(fromUnits(units, scale))
}

/** 一段區間寫成條件；和欄的範圍相同的那一邊不寫（區域本來就在欄的範圍裡）。 */
function rangeCondition(range: UnitRange, column: Extract<Column, { kind: 'numeric' }>): DecisionTableCondition {
	const { scale, range: bounds } = column
	// 兩端都沒有界的區間就是整欄，已經不寫；區間在欄的範圍裡，所以沒有界的一端和欄的那一端相同。
	if (range.min === range.max)
		return decimalText(range.min!, scale)
	return {
		...(range.min === bounds.min ? {} : { gte: decimalText(range.min!, scale) }),
		...(range.max === bounds.max ? {} : { lte: decimalText(range.max!, scale) }),
	}
}

/** 一欄的集合寫成條件：有值的部分是全部的值時寫 `{ absent: false }`，沒有值寫在最後。 */
function cellConditions(column: Column, cell: CellSet): DecisionTableCondition[] {
	if (column.kind === 'finite') {
		const values = maskIndexes(cell as bigint)
			.map(position => column.values[position]!)
		const given = values.filter((value): value is DecisionTableValue => value !== ABSENT)
		const whole = column.type.optional && given.length === column.values.length - 1
		return [...(whole ? [{ absent: false }] : given), ...(values.length > given.length ? [{ absent: true }] : [])]
	}
	const ranges = rangesOf(cell as NumericSet | OptionalSet)
	const whole = column.type.optional && sameRanges(ranges, [column.range])
	return [...(whole ? [{ absent: false }] : ranges.map(range => rangeCondition(range, column))), ...(isOptional(cell as NumericSet | OptionalSet) && (cell as OptionalSet).absent ? [{ absent: true }] : [])]
}

/** 方塊寫回決策表的條件：整欄的欄不寫；數值寫成閉區間（只有一個值時寫成那個值），多段時寫成陣列。 */
export function boxWhen(columns: readonly Column[], box: Box): DecisionTableWhen {
	const when: Record<string, DecisionTableCell> = {}
	for (const [index, column] of columns.entries()) {
		const cell = box[index]!
		if (sameCell(cell, column.full))
			continue
		const conditions = cellConditions(column, cell)
		when[column.name] = conditions.length === 1 ? conditions[0]! : conditions
	}
	return when
}

/** 方塊裡的一組輸入（見證）：每一欄取第一個值；數值取第一段的下界，沒有下界時取上界，兩邊都沒有時取 0。只剩沒有值時才取沒有值。 */
export function boxPoint(columns: readonly Column[], box: Box): Record<string, DecisionTableInput> {
	return Object.fromEntries(columns.map((column, index): [string, DecisionTableInput] => {
		const cell = box[index]!
		const type = column.type
		if (column.kind === 'finite') {
			const value = column.values[maskIndexes(cell as bigint)[0]!]!
			if (value === ABSENT)
				return [column.name, ABSENT]
			return [column.name, type.type === 'boolean' ? { type: 'boolean', value: value as boolean } : { type: 'enum', value: value as string }]
		}
		const [range] = rangesOf(cell as NumericSet | OptionalSet)
		if (!range)
			return [column.name, ABSENT]
		const value = decimalText(range.min ?? range.max ?? 0n, column.scale)
		return [column.name, type.type === 'money' ? { type: 'money', currency: type.currency, value } : { type: type.type as 'integer' | 'decimal', value }]
	}))
}
