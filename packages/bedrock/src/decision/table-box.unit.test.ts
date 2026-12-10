import type { Box } from './table-box'
import type { CompiledTable } from './table-define'
import { describe, expect, it, vi } from 'vitest'
import { BoxBudget, BoxLimit, boxPoint, boxWhen, coalesce, fullBox, intersectBox, intersectRegion, maskIndexes, normalizeRanges, sameCell, splitBox, subtractRegion, tableColumns, tidy, whenBox } from './table-box'
import { compileTable } from './table-define'

// 方塊代數的基本運算（W-03c2）：區間的正規形式、交集和差集、方塊的切割和合併、預算。

const unlimited = (): BoxBudget => new BoxBudget({ maxBoxes: Number.MAX_SAFE_INTEGER, maxWork: Number.MAX_SAFE_INTEGER })
const r = (min: bigint | undefined, max: bigint | undefined): { min: bigint | undefined, max: bigint | undefined } => ({ min, max })

function compiled(table: unknown): CompiledTable {
	const result = compileTable(table)
	if (!('table' in result))
		throw new Error(JSON.stringify(result))
	return result.table
}

const TABLE = compiled({
	inputs: {
		flag: { type: 'boolean' },
		level: { type: 'enum', values: ['a', 'b', 'c', 'd', 'e'] },
		amount: { type: 'decimal', scale: 2, min: '0', max: '100' },
		count: { type: 'integer' },
	},
	outputs: { ok: { type: 'boolean' } },
	hitPolicy: 'unique',
	rules: [
		{ id: 'r0', when: { level: ['e', 'b'], amount: [{ gt: '10', lte: '20' }, '5', { gte: '19', lt: '30' }], count: { lt: '0' } }, then: { ok: true } },
		{ id: 'r1', when: { amount: { gt: '200' } }, then: { ok: true } },
		{ id: 'r2', when: { flag: false }, then: { ok: false } },
	],
})
const COLUMNS = tableColumns(TABLE)

describe('ranges', () => {
	it('normalizes unions: drops empty ranges, merges overlapping and adjacent ones, keeps gaps of one lattice point', () => {
		expect(normalizeRanges([r(5n, 7n), r(1n, 3n), r(4n, 4n), r(9n, 8n), r(10n, 12n), r(11n, 11n)]))
			.toEqual([r(1n, 7n), r(10n, 12n)])
		expect(normalizeRanges([r(1n, 3n), r(5n, 6n)]))
			.toEqual([r(1n, 3n), r(5n, 6n)])
		expect(normalizeRanges([r(undefined, 3n), r(undefined, 5n), r(20n, undefined), r(7n, 9n), r(30n, 40n)]))
			.toEqual([r(undefined, 5n), r(7n, 9n), r(20n, undefined)])
		expect(normalizeRanges([r(undefined, 3n), r(2n, undefined)]))
			.toEqual([r(undefined, undefined)])
		expect(normalizeRanges([r(3n, 3n), r(undefined, 1n)]))
			.toEqual([r(undefined, 1n), r(3n, 3n)])
		expect(normalizeRanges([r(1n, 9n), r(2n, 3n)]))
			.toEqual([r(1n, 9n)])
		expect(normalizeRanges([r(5n, undefined), r(7n, 9n)]))
			.toEqual([r(5n, undefined)])
		expect(normalizeRanges([r(7n, 9n), r(5n, 6n)]))
			.toEqual([r(5n, 9n)])
	})
})

describe('columns and boxes', () => {
	it('reads the columns in input order: boolean as [true, false], enum values, numeric scale and range', () => {
		expect(COLUMNS.map(column => [column.name, column.kind]))
			.toEqual([['flag', 'finite'], ['level', 'finite'], ['amount', 'numeric'], ['count', 'numeric']])
		expect(COLUMNS[0])
			.toMatchObject({ values: [true, false], full: 0b11n })
		expect(COLUMNS[1])
			.toMatchObject({ values: ['a', 'b', 'c', 'd', 'e'], full: 0b11111n })
		expect(COLUMNS[2])
			.toMatchObject({ scale: 2, full: [r(0n, 10000n)] })
		expect(COLUMNS[3])
			.toMatchObject({ scale: 0, full: [r(undefined, undefined)] })
	})

	it('turns a rule into a box: value masks, normalized ranges clipped to the column range, whole columns for missing cells', () => {
		const box = whenBox(COLUMNS, TABLE.rules[0]!.when)!
		expect(box)
			.toEqual([0b11n, 0b10010n, [r(500n, 500n), r(1001n, 2999n)], [r(undefined, -1n)]])
		expect(whenBox(COLUMNS, TABLE.rules[1]!.when))
			.toBeUndefined()
		expect(whenBox(COLUMNS, TABLE.rules[2]!.when))
			.toEqual([0b10n, 0b11111n, [r(0n, 10000n)], [r(undefined, undefined)]])
		expect(fullBox(COLUMNS))
			.toEqual([0b11n, 0b11111n, [r(0n, 10000n)], [r(undefined, undefined)]])
	})

	it('writes a box back as a when: whole columns left out, column bounds left out, single values bare, unions as arrays', () => {
		expect(boxWhen(COLUMNS, whenBox(COLUMNS, TABLE.rules[0]!.when)!))
			.toEqual({ level: ['b', 'e'], amount: ['5', { gte: '10.01', lte: '29.99' }], count: { lte: '-1' } })
		expect(boxWhen(COLUMNS, [0b10n, 0b1n, [r(0n, 99n)], [r(3n, undefined)]]))
			.toEqual({ flag: false, level: 'a', amount: { lte: '0.99' }, count: { gte: '3' } })
		expect(boxWhen(COLUMNS, [0b1n, 0b11111n, [r(9901n, 10000n)], [r(-2n, 2n)]]))
			.toEqual({ flag: true, amount: { gte: '99.01' }, count: { gte: '-2', lte: '2' } })
		expect(boxWhen(COLUMNS, fullBox(COLUMNS)))
			.toEqual({})
	})

	it('picks a point of a box: the first value, the lower end, the upper end without a lower one, 0 without either', () => {
		expect(boxPoint(COLUMNS, [0b10n, 0b10100n, [r(1001n, 2000n), r(3000n, 3000n)], [r(undefined, -7n)]]))
			.toEqual({
				flag: { type: 'boolean', value: false },
				level: { type: 'enum', value: 'c' },
				amount: { type: 'decimal', value: '10.01' },
				count: { type: 'integer', value: '-7' },
			})
		expect(boxPoint(COLUMNS, fullBox(COLUMNS)))
			.toMatchObject({ flag: { value: true }, level: { value: 'a' }, amount: { value: '0' }, count: { value: '0' } })
		const money = compiled({ inputs: { total: { type: 'money', currency: 'TWD', scale: 1 } }, outputs: { ok: { type: 'boolean' } }, hitPolicy: 'unique', rules: [] })
		expect(boxPoint(tableColumns(money), [[r(15n, undefined)]]))
			.toEqual({ total: { type: 'money', currency: 'TWD', value: '1.5' } })
	})

	it('keeps large enum masks linear and their bit positions exact', () => {
		const values = Array.from({ length: 10_001 }, (_, index) => `v${index}`)
		const table = compiled({ inputs: { level: { type: 'enum', values } }, outputs: { ok: { type: 'boolean' } }, hitPolicy: 'unique', rules: [{ id: 'r', when: { level: ['v0', 'v4', 'v5', 'v10000'] }, then: { ok: true } }] })
		const columns = tableColumns(table)
		const box = whenBox(columns, table.rules[0]!.when)!
		expect(maskIndexes(box[0] as bigint))
			.toEqual([0, 4, 5, 10_000])
		expect(maskIndexes(0n))
			.toEqual([])
		expect(boxWhen(columns, box))
			.toEqual({ level: ['v0', 'v4', 'v5', 'v10000'] })
	})
})

describe('box operations', () => {
	const A: Box = [0b11n, 0b111n, [r(0n, 100n)]]
	const B: Box = [0b01n, 0b110n, [r(50n, undefined)]]

	it('intersects boxes column by column and reports an empty intersection', () => {
		expect(intersectBox(A, B, unlimited()))
			.toEqual([0b01n, 0b110n, [r(50n, 100n)]])
		expect(intersectBox(A, [0b11n, 0b1000n, [r(0n, 1n)]], unlimited()))
			.toBeUndefined()
		expect(intersectBox(A, [0b11n, 0b1n, [r(101n, 200n)]], unlimited()))
			.toBeUndefined()
	})

	it('splits a box into the part inside another box and disjoint pieces outside, at most one piece per column', () => {
		const { inside, outside } = splitBox(A, B, unlimited())
		expect(inside)
			.toEqual([0b01n, 0b110n, [r(50n, 100n)]])
		expect(outside)
			.toEqual([
				[0b10n, 0b111n, [r(0n, 100n)]],
				[0b01n, 0b001n, [r(0n, 100n)]],
				[0b01n, 0b110n, [r(0n, 49n)]],
			])
		expect(splitBox(A, [0b11n, 0b1000n, [r(0n, 1n)]], unlimited()))
			.toEqual({ inside: undefined, outside: [A] })
		expect(splitBox(B, A, unlimited()))
			.toEqual({ inside: [0b01n, 0b110n, [r(50n, 100n)]], outside: [[0b01n, 0b110n, [r(101n, undefined)]]] })
		expect(splitBox(A, [0b11n, 0b111n, [r(undefined, undefined)]], unlimited()))
			.toEqual({ inside: A, outside: [] })
	})

	it('subtracts unbounded and multi-range sets exactly', () => {
		const whole: Box = [[r(undefined, undefined)]]
		expect(subtractRegion([whole], [[r(0n, 9n), r(20n, 29n)]], unlimited()))
			.toEqual([[[r(undefined, -1n), r(10n, 19n), r(30n, undefined)]]])
		expect(subtractRegion([whole], [[r(undefined, 5n), r(8n, undefined)]], unlimited()))
			.toEqual([[[r(6n, 7n)]]])
		expect(subtractRegion([[[r(0n, 10n)]]], [[r(undefined, undefined)]], unlimited()))
			.toEqual([])
		expect(intersectRegion([[[r(0n, 10n)]], [[r(20n, 30n)]]], [[r(5n, 25n)]], unlimited()))
			.toEqual([[[r(5n, 10n)]], [[r(20n, 25n)]]])
	})

	it('merges boxes that differ in one column until nothing changes, without changing what they cover', () => {
		const merged = coalesce([
			[0b01n, 0b001n, [r(0n, 4n)]],
			[0b01n, 0b010n, [r(0n, 4n)]],
			[0b10n, 0b011n, [r(0n, 4n)]],
			[0b11n, 0b011n, [r(5n, 9n)]],
			[0b11n, 0b100n, [r(20n, 30n)]],
		], unlimited())
		expect(merged)
			.toEqual([[0b11n, 0b011n, [r(0n, 9n)]], [0b11n, 0b100n, [r(20n, 30n)]]])
		// 有兩欄不同的方塊不能合併；不同欄的 key 不會連在一起而撞在一起（1 和 37 的 36 進位是 "1" 和 "11"）。
		const apart: Box[] = [[[r(0n, 1n)], [r(0n, 1n)]], [[r(5n, 6n)], [r(7n, 8n)]]]
		expect(coalesce(apart, unlimited()))
			.toEqual(apart)
		const keys: Box[] = [[1n, 37n, [r(0n, 0n)]], [37n, 1n, [r(1n, 1n)]]]
		expect(coalesce(keys, unlimited()))
			.toEqual(keys)
		expect(coalesce([[[r(0n, 1n), r(5n, 5n)], 1n], [[r(0n, 1n), r(6n, 6n)], 2n]], unlimited()))
			.toEqual([[[r(0n, 1n), r(5n, 5n)], 1n], [[r(0n, 1n), r(6n, 6n)], 2n]])
		expect(coalesce([], unlimited()))
			.toEqual([])
		expect(coalesce([A], unlimited()))
			.toEqual([A])
	})

	it('compares cells by value', () => {
		expect(sameCell(0b101n, 0b101n))
			.toBe(true)
		expect(sameCell(0b101n, 0b100n))
			.toBe(false)
		expect(sameCell([r(1n, 2n)], [r(1n, 2n)]))
			.toBe(true)
		expect(sameCell([r(1n, 2n)], [r(1n, 3n)]))
			.toBe(false)
		expect(sameCell([r(1n, 2n)], [r(0n, 2n)]))
			.toBe(false)
		expect(sameCell([r(1n, 2n)], [r(1n, 2n), r(4n, 5n)]))
			.toBe(false)
		expect(sameCell([r(1n, 2n), r(4n, 5n)], [r(1n, 2n), r(4n, 6n)]))
			.toBe(false)
		expect(sameCell([r(1n, 2n), r(4n, 5n)], [r(1n, 2n), r(4n, 5n)]))
			.toBe(true)
	})
})

describe('budget', () => {
	it('throws when the working set or the work exceeds the limits and remembers the largest working set', () => {
		const budget = new BoxBudget({ maxBoxes: 3, maxWork: 10 })
		budget.hold(2)
		budget.hold(3)
		budget.hold(1)
		expect(budget.peak)
			.toBe(3)
		expect(() => budget.hold(4))
			.toThrow(new BoxLimit('Box algebra box limit exceeded'))
		expect(budget.peak)
			.toBe(4)
		budget.tick(10)
		expect(() => budget.tick(1))
			.toThrow(new BoxLimit('Box algebra work limit exceeded'))
	})

	it('charges one unit per column for every box operation', () => {
		const A: Box = [0b11n, 0b111n, [r(0n, 100n)]]
		const budget = new BoxBudget({ maxBoxes: 100, maxWork: 5 })
		intersectBox(A, A, budget)
		expect(() => intersectBox(A, A, budget))
			.toThrow(BoxLimit)
		const split = new BoxBudget({ maxBoxes: 100, maxWork: 5 })
		expect(() => splitBox(A, [0b01n, 0b111n, [r(0n, 100n)]], split))
			.toThrow(BoxLimit)
		expect(() => subtractRegion([A, A], [0b01n, 0b111n, [r(0n, 100n)]], new BoxBudget({ maxBoxes: 1, maxWork: 100 })))
			.toThrow(BoxLimit)
		expect(() => intersectRegion([A, A], A, new BoxBudget({ maxBoxes: 1, maxWork: 100 })))
			.toThrow(BoxLimit)
		expect(() => coalesce([A, [0b11n, 0b111n, [r(200n, 300n)]]], new BoxBudget({ maxBoxes: 100, maxWork: 5 })))
			.toThrow(BoxLimit)
	})

	it('charges for the size of each cell: the ranges on both sides and one unit per 1,024 enum values (review of W-03c2)', () => {
		const values = Array.from({ length: 5_000 }, (_, index) => `v${index}`)
		const columns = tableColumns(compiled({ inputs: { level: { type: 'enum', values }, flag: { type: 'boolean' }, n: { type: 'integer' } }, outputs: { ok: { type: 'boolean' } }, hitPolicy: 'unique', rules: [] }))
		const budget = new BoxBudget({ maxBoxes: 100, maxWork: 1_000 }, columns)
		expect([budget.cost(0, 1n), budget.cost(1, 1n), budget.cost(2, [r(0n, 1n), r(3n, 4n)], [r(0n, 9n)]), budget.cost(2, [r(0n, 1n)])])
			.toEqual([5, 1, 3, 1])
		expect(new BoxBudget({ maxBoxes: 1, maxWork: 1 })
			.cost(0, 1n))
			.toBe(1)
		// 交集照兩邊的區間數計：3 + 1 = 4 單位。
		const many: Box = [[r(0n, 1n), r(3n, 4n), r(6n, 7n)]]
		const one: Box = [[r(0n, 10n)]]
		expect(intersectBox(many, one, new BoxBudget({ maxBoxes: 10, maxWork: 4 })))
			.toEqual([[r(0n, 1n), r(3n, 4n), r(6n, 7n)]])
		expect(() => intersectBox(many, one, new BoxBudget({ maxBoxes: 10, maxWork: 3 })))
			.toThrow(BoxLimit)
		// 切割：交集 4、差集 2 × 4、組出一塊 1。
		expect(splitBox(one, many, new BoxBudget({ maxBoxes: 10, maxWork: 13 })).outside)
			.toEqual([[[r(2n, 2n), r(5n, 5n), r(8n, 10n)]]])
		expect(() => splitBox(one, many, new BoxBudget({ maxBoxes: 10, maxWork: 12 })))
			.toThrow(BoxLimit)
		// 很大的 enum：遮罩運算一次 5 單位。
		const wide: Box = [1n, 1n, [r(0n, 0n)]]
		expect(() => intersectBox(wide, wide, new BoxBudget({ maxBoxes: 10, maxWork: 6 }, columns)))
			.toThrow(BoxLimit)
		expect(intersectBox(wide, wide, new BoxBudget({ maxBoxes: 10, maxWork: 8 }, columns)))
			.toEqual(wide)
		// 合併：每一輪每個方塊的每一格照大小計（2 欄 × 2 塊 × 3 單位），聯集再計一次（1）。
		const pair: Box[] = [[[r(0n, 1n), r(3n, 4n)], 1n], [[r(0n, 1n), r(3n, 4n)], 2n]]
		expect(coalesce(pair, new BoxBudget({ maxBoxes: 10, maxWork: 13 })))
			.toEqual([[[r(0n, 1n), r(3n, 4n)], 3n]])
		expect(() => coalesce(pair, new BoxBudget({ maxBoxes: 10, maxWork: 12 })))
			.toThrow(BoxLimit)
	})

	it('merges boxes without turning enum masks into long strings (review of W-03c2)', () => {
		const spy = vi.spyOn(BigInt.prototype, 'toString')
		try {
			const merged = coalesce([[1n << 5_000n, [r(0n, 1n)]], [1n << 5_000n, [r(2n, 3n)]], [1n, [r(5n, 5n)]]], unlimited())
			expect(merged)
				.toEqual([[1n << 5_000n, [r(0n, 3n)]], [1n, [r(5n, 5n)]]])
			expect(spy.mock.calls)
				.toEqual([])
		}
		finally {
			spy.mockRestore()
		}
	})

	it('intersects long unions in one pass and keeps them normalized', () => {
		const evens: Box = [Array.from({ length: 50 }, (_, index) => r(BigInt(index * 4), BigInt(index * 4 + 1)))]
		const window: Box = [[r(undefined, 5n), r(9n, 18n), r(190n, undefined)]]
		expect(intersectBox(evens, window, unlimited()))
			.toEqual([[r(0n, 1n), r(4n, 5n), r(9n, 9n), r(12n, 13n), r(16n, 17n), r(192n, 193n), r(196n, 197n)]])
		expect(intersectBox(window, evens, unlimited()))
			.toEqual([[r(0n, 1n), r(4n, 5n), r(9n, 9n), r(12n, 13n), r(16n, 17n), r(192n, 193n), r(196n, 197n)]])
	})

	it('tidies a region only while the budget lasts and otherwise returns it unchanged', () => {
		const region: Box[] = [[0b01n], [0b10n]]
		expect(tidy(region, unlimited()))
			.toEqual([[0b11n]])
		const exhausted = new BoxBudget({ maxBoxes: 10, maxWork: 0 })
		const kept = tidy(region, exhausted)
		expect(kept)
			.toEqual(region)
		expect(kept)
			.not
			.toBe(region)
	})
})
