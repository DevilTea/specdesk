import type { IntegerBudget, IntegerResult, IntegerVariable, Linear, LinearFormula, SplitStrategy } from './linear-integer'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { addLinear, allOf, anyOf, constantLinear, equalTo, FALSE, FOCUSED, LAZY, lessOrEqual, lessThan, negate, PLAIN, satisfiableWith, scaleLinear, solveIntegerFormula, solveInTurns, splitLast, TRUE, variableLinear } from './linear-integer'

// 整數線性公式的判定程序（D345 第 2 點）：小值域上和暴力列舉比較，解一定要真的滿足公式。
const budget: IntegerBudget = { nodes: 10_000, cases: 10_000, work: 10_000_000 }
const x = variableLinear(0)
const y = variableLinear(1)
const of = constantLinear

function valueOf(linear: Linear, model: readonly bigint[]): bigint {
	let total = linear.constant
	for (const [variable, coefficient] of linear.terms)
		total += coefficient * model[variable]!
	return total
}

/** 每一種拆法單獨做，還有兩種每看一個節點就換手：小的公式在 {@link solveIntegerFormula} 裡輪不到第二種。 */
const STRATEGIES: readonly (readonly [string, readonly SplitStrategy[]])[] = [['plain', [PLAIN]], ['focused', [FOCUSED]], ['lazy', [LAZY]], ['plain and lazy in turns', [PLAIN, LAZY]], ['focused and lazy in turns', [FOCUSED, LAZY]]]
function solveBy(strategies: readonly SplitStrategy[], variables: readonly IntegerVariable[], formula: LinearFormula): IntegerResult {
	return solveInTurns(variables, formula, budget, strategies, 1)
}

/** oracle：直接照定義算公式在一組值上成不成立。 */
function holds(formula: LinearFormula, model: readonly bigint[]): boolean {
	switch (formula.kind) {
		case 'le':
			return valueOf(formula.linear, model) <= 0n
		case 'eq':
			return valueOf(formula.linear, model) === 0n
		case 'and':
			return formula.args.every(arg => holds(arg, model))
		case 'or':
			return formula.args.some(arg => holds(arg, model))
	}
}

/** oracle：列舉有界變數的所有組合。 */
function* points(variables: readonly IntegerVariable[], prefix: bigint[] = []): Generator<bigint[]> {
	if (prefix.length === variables.length) {
		yield prefix
		return
	}
	const { min, max } = variables[prefix.length]!
	for (let value = min!; value <= max!; value++)
		yield* points(variables, [...prefix, value])
}

function satisfiable(variables: readonly IntegerVariable[], formula: LinearFormula): boolean {
	for (const point of points(variables)) {
		if (holds(formula, point))
			return true
	}
	return false
}

const coefficient = fc.bigInt({ min: -4n, max: 4n })
function linears(count: number): fc.Arbitrary<Linear> {
	return fc.tuple(fc.array(coefficient, { minLength: count, maxLength: count }), fc.bigInt({ min: -12n, max: 12n }))
		.map(([coefficients, constant]) => coefficients.reduce<Linear>((sum, value, index) => addLinear(sum, variableLinear(index), value), of(constant)))
}
function formulas(count: number): fc.Arbitrary<LinearFormula> {
	return fc.letrec<{ formula: LinearFormula }>(tie => ({
		formula: fc.oneof(
			{ depthSize: 'small', maxDepth: 3 },
			fc.tuple(fc.constantFrom('le' as const, 'eq' as const), linears(count))
				.map(([kind, linear]): LinearFormula => ({ kind, linear })),
			fc.array(tie('formula'), { maxLength: 3 })
				.map(args => allOf(...args)),
			fc.array(tie('formula'), { maxLength: 3 })
				.map(args => anyOf(...args)),
			tie('formula')
				.map(negate),
		),
	})).formula
}
const boxes = fc.array(fc.tuple(fc.bigInt({ min: -3n, max: 3n }), fc.bigInt({ min: 0n, max: 4n })), { minLength: 1, maxLength: 3 })
	.map(bounds => bounds.map(([min, size]): IntegerVariable => ({ min, max: min + size })))

describe('linear expressions', () => {
	it('adds, scales and drops zero coefficients', () => {
		const sum = addLinear(addLinear(x, y, 3n), of(5n))
		expect([...sum.terms])
			.toEqual([[0, 1n], [1, 3n]])
		expect(sum.constant)
			.toBe(5n)
		const cancelled = addLinear(sum, y, -3n)
		expect([...cancelled.terms])
			.toEqual([[0, 1n]])
		const scaled = scaleLinear(sum, -2n)
		expect([...scaled.terms])
			.toEqual([[0, -2n], [1, -6n]])
		expect(scaled.constant)
			.toBe(-10n)
		expect(scaleLinear(sum, 0n).terms.size)
			.toBe(0)
	})
})

describe('formula constructors', () => {
	it('decides atoms without variables', () => {
		expect(lessOrEqual(of(1n), of(1n)))
			.toBe(TRUE)
		expect(lessOrEqual(of(2n), of(1n)))
			.toBe(FALSE)
		expect(lessThan(of(1n), of(1n)))
			.toBe(FALSE)
		expect(lessThan(of(0n), of(1n)))
			.toBe(TRUE)
		expect(equalTo(of(3n), of(3n)))
			.toBe(TRUE)
		expect(equalTo(of(3n), of(4n)))
			.toBe(FALSE)
	})

	it('flattens nested connectives and absorbs constants', () => {
		const a = lessOrEqual(x, of(1n))
		const b = lessOrEqual(y, of(2n))
		const c = equalTo(x, y)
		expect(allOf())
			.toEqual(TRUE)
		expect(anyOf())
			.toEqual(FALSE)
		expect(allOf(a))
			.toBe(a)
		expect(anyOf(a))
			.toBe(a)
		expect(allOf(a, allOf(b, c)))
			.toEqual({ kind: 'and', args: [a, b, c] })
		expect(anyOf(a, anyOf(b, c)))
			.toEqual({ kind: 'or', args: [a, b, c] })
		expect(allOf(a, anyOf(b, c)))
			.toEqual({ kind: 'and', args: [a, { kind: 'or', args: [b, c] }] })
		expect(anyOf(a, allOf(b, c)))
			.toEqual({ kind: 'or', args: [a, { kind: 'and', args: [b, c] }] })
		expect(allOf(a, TRUE, b))
			.toEqual({ kind: 'and', args: [a, b] })
		expect(allOf(a, FALSE, b))
			.toBe(FALSE)
		expect(anyOf(a, FALSE, b))
			.toEqual({ kind: 'or', args: [a, b] })
		expect(anyOf(a, TRUE, b))
			.toBe(TRUE)
	})

	it('negates by the integer rules', () => {
		// ¬(x ≤ 3) 是 x ≥ 4。
		expect(negate(lessOrEqual(x, of(3n))))
			.toEqual(lessOrEqual(of(4n), x))
		// ¬(x = 3) 是 x ≤ 2 或 x ≥ 4。
		expect(negate(equalTo(x, of(3n))))
			.toEqual(anyOf(lessOrEqual(x, of(2n)), lessOrEqual(of(4n), x)))
		expect(negate(TRUE))
			.toEqual(FALSE)
		expect(negate(FALSE))
			.toEqual(TRUE)
		expect(negate(allOf(lessOrEqual(x, of(3n)), lessOrEqual(y, of(0n)))))
			.toEqual(anyOf(lessOrEqual(of(4n), x), lessOrEqual(of(1n), y)))
	})

	it('keeps the meaning of a formula under negation', () => {
		fc.assert(fc.property(formulas(2), fc.bigInt({ min: -6n, max: 6n }), fc.bigInt({ min: -6n, max: 6n }), (formula, a, b) => {
			expect(holds(negate(formula), [a, b]))
				.toBe(!holds(formula, [a, b]))
		}), { numRuns: 300, seed: 20261213 })
	})
})

describe('solveIntegerFormula', () => {
	it('finds a model inside the bounds', () => {
		// 2x + 3y = 12，x、y 在 [0, 10]：解是 (0, 4)、(3, 2)、(6, 0) 其中之一。
		const formula = equalTo(addLinear(scaleLinear(x, 2n), y, 3n), of(12n))
		const result = solveIntegerFormula([{ min: 0n, max: 10n }, { min: 0n, max: 10n }], formula, budget)
		expect(result.status)
			.toBe('sat')
		if (result.status === 'sat') {
			expect(holds(formula, result.model))
				.toBe(true)
			expect(result.model.every(value => value >= 0n && value <= 10n))
				.toBe(true)
		}
	})

	it('rejects an equality with no integer solution by divisibility', () => {
		// 2x + 4y = 7 沒有整數解；變數沒有界也要立刻知道，不能靠預算。
		const formula = equalTo(addLinear(scaleLinear(x, 2n), y, 4n), of(7n))
		expect(solveIntegerFormula([{}, {}], formula, { nodes: 1, cases: 0, work: 0 }))
			.toEqual({ status: 'unsat' })
	})

	it('rejects a fractional gap with tightened bounds', () => {
		// 1 ≤ 2x ≤ 1 夾出 x = 1/2：除以公因數取整之後上下界矛盾。
		const formula = allOf(lessOrEqual(of(1n), scaleLinear(x, 2n)), lessOrEqual(scaleLinear(x, 2n), of(1n)))
		expect(solveIntegerFormula([{}], formula, { nodes: 1, cases: 0, work: 0 }))
			.toEqual({ status: 'unsat' })
	})

	it('branches when the relaxation is fractional', () => {
		// x + y = 1 且 x = y 的有理數解是 (1/2, 1/2)，整數無解；每一列單獨看都看不出來，要靠分支。
		const formula = allOf(
			lessOrEqual(of(1n), addLinear(x, y)),
			lessOrEqual(y, x),
			lessOrEqual(addLinear(x, y), of(1n)),
			lessOrEqual(addLinear(x, y, -1n), of(0n)),
		)
		expect(solveIntegerFormula([{ min: -5n, max: 5n }, { min: -5n, max: 5n }], formula, budget))
			.toEqual({ status: 'unsat' })
		// 放寬成 x + y ≤ 2 之後 (1, 1) 是解。
		const relaxed = allOf(lessOrEqual(of(1n), addLinear(x, y)), lessOrEqual(y, x), lessOrEqual(addLinear(x, y), of(2n)), lessOrEqual(x, y))
		const result = solveIntegerFormula([{ min: -5n, max: 5n }, { min: -5n, max: 5n }], relaxed, budget)
		expect(result)
			.toEqual({ status: 'sat', model: [1n, 1n] })
	})

	it('tries the alternatives of a disjunction in order', () => {
		const formula = anyOf(allOf(lessOrEqual(x, of(-1n)), lessOrEqual(of(1n), x)), equalTo(x, of(7n)), equalTo(x, of(9n)))
		expect(solveIntegerFormula([{ min: 0n, max: 20n }], formula, budget))
			.toEqual({ status: 'sat', model: [7n] })
	})

	it('reports constants and contradictory bounds', () => {
		expect(solveIntegerFormula([{ min: 2n, max: 5n }, {}, { max: -3n }], TRUE, budget))
			.toEqual({ status: 'sat', model: [2n, 0n, -3n] })
		expect(solveIntegerFormula([{ min: 2n, max: 5n }], FALSE, budget))
			.toEqual({ status: 'unsat' })
		expect(solveIntegerFormula([{ min: 2n, max: 1n }], TRUE, budget))
			.toEqual({ status: 'unsat' })
		expect(solveIntegerFormula([{ min: 0n, max: 3n }], lessOrEqual(of(4n), x), budget))
			.toEqual({ status: 'unsat' })
	})

	it('stops with unknown when a budget runs out', () => {
		// x + y 是奇數、x − y 是偶數：兩個一起沒有整數解，但每一列單獨看都除得盡，有理數的放鬆問題也有解；
		// 變數沒有界，分支定界不會自己停。
		const [a, b] = [variableLinear(2), variableLinear(3)]
		const endless = allOf(equalTo(addLinear(x, y), addLinear(scaleLinear(a, 2n), of(1n))), equalTo(addLinear(x, y, -1n), scaleLinear(b, 2n)))
		expect(solveIntegerFormula([{}, {}, {}, {}], endless, { nodes: 50, cases: 10, work: 1_000_000 }))
			.toEqual({ status: 'unknown' })
		expect(solveIntegerFormula([{}, {}, {}, {}], endless, { nodes: 100_000, cases: 10, work: 200 }))
			.toEqual({ status: 'unknown' })
		// 變數有界時同一個問題會停，答案是無解。
		const bounded = { min: -3n, max: 3n }
		expect(solveIntegerFormula([bounded, bounded, bounded, bounded], endless, budget))
			.toEqual({ status: 'unsat' })
		// 拆情況的預算：每一種拆法都要拆不只一個情況。
		const choice = (linear: Linear): LinearFormula => anyOf(equalTo(linear, of(0n)), equalTo(linear, of(1n)))
		const choices = allOf(choice(x), choice(y), choice(variableLinear(2)), lessOrEqual(of(3n), addLinear(addLinear(x, y), variableLinear(2))))
		expect(solveIntegerFormula([{}, {}, {}], choices, { nodes: 1000, cases: 1, work: 1_000_000 }))
			.toEqual({ status: 'unknown' })
		expect(solveIntegerFormula([{}, {}, {}], choices, { nodes: 1000, cases: 100, work: 1_000_000 }))
			.toEqual({ status: 'sat', model: [1n, 1n, 1n] })
	})

	it('stops exactly when a budget is used up', () => {
		// 一個節點解一次放鬆問題：預算剛好夠時有答案，少 1 就是 unknown。
		const one = equalTo(x, of(1n))
		expect(solveIntegerFormula([{}], one, { nodes: 1, cases: 0, work: 0 }))
			.toEqual({ status: 'sat', model: [1n] })
		expect(solveIntegerFormula([{}], one, { nodes: 0, cases: 0, work: 0 }))
			.toEqual({ status: 'unknown' })
		// 二選一算 2 個情況；用界看兩個選項各看一個係數，放鬆問題的解代進第一個、第二個選項又各看一個，一共 4。
		const either = anyOf(equalTo(x, of(1n)), equalTo(x, of(2n)))
		expect(solveIntegerFormula([{}], either, { nodes: 10, cases: 2, work: 4 }))
			.toEqual({ status: 'sat', model: [1n] })
		expect(solveIntegerFormula([{}], either, { nodes: 10, cases: 1, work: 4 }))
			.toEqual({ status: 'unknown' })
		expect(solveIntegerFormula([{}], either, { nodes: 10, cases: 2, work: 3 }))
			.toEqual({ status: 'unknown' })
		// 用界收緊看兩列、各兩個係數，沒有收緊到什麼，算 4。兩列各有兩個係數：建表算 4；x + y ≥ 3 不成立，換一次基底算 2、代進另一列算 2；接著 x − y ≤ 1 不成立，再換一次又是 4。
		// 一共 16。
		const rows = allOf(lessOrEqual(of(3n), addLinear(x, y)), lessOrEqual(addLinear(x, y, -1n), of(1n)))
		const box = [{ min: 0n, max: 5n }, { min: 0n, max: 5n }]
		expect(solveIntegerFormula(box, rows, { nodes: 10, cases: 0, work: 16 }))
			.toEqual({ status: 'sat', model: [2n, 1n] })
		expect(solveIntegerFormula(box, rows, { nodes: 10, cases: 0, work: 15 }))
			.toEqual({ status: 'unknown' })
	})

	it('finds a contradiction between two rows of the same combination without solving a relaxation', () => {
		// 同一個線性組合不管變數寫的順序和正負號都合併成同一列，矛盾在放進節點時就發現，不用花節點的預算。
		const reversed: Linear = { terms: new Map([[1, 1n], [0, 1n]]), constant: 0n }
		const none = { nodes: 0, cases: 0, work: 0 }
		expect(solveIntegerFormula([{}, {}], allOf(lessOrEqual(addLinear(x, y), of(3n)), lessOrEqual(of(5n), reversed)), none))
			.toEqual({ status: 'unsat' })
		expect(solveIntegerFormula([{}, {}], allOf(lessOrEqual(addLinear(x, y), of(3n)), lessOrEqual(of(3n), reversed)), none))
			.toEqual({ status: 'unknown' })
		expect(solveIntegerFormula([{}], FALSE, none))
			.toEqual({ status: 'unsat' })
		expect(solveIntegerFormula([{}], allOf(lessOrEqual(x, of(3n)), lessOrEqual(of(5n), x)), none))
			.toEqual({ status: 'unsat' })
	})

	it('drops the alternatives that the bounds rule out before it splits anything', () => {
		const z = variableLinear(2)
		const none = { nodes: 0, cases: 0, work: 1_000 }
		const box = [{ min: 0n, max: 9n }, { min: 0n, max: 9n }, { min: 0n, max: 9n }]
		// x ≥ 6 之後第一個 or 只剩 y ≥ 5，和 x + y ≤ 10 矛盾：不解放鬆問題、不拆情況。
		const chain = allOf(lessOrEqual(of(6n), x), anyOf(lessOrEqual(x, of(5n)), lessOrEqual(of(5n), y)), lessOrEqual(addLinear(x, y), of(10n)))
		expect(solveIntegerFormula(box, chain, none))
			.toEqual({ status: 'unsat' })
		// 兩個變數的差已經有限制時，or 裡相反的那個選項也看得出來。
		const order = allOf(lessThan(x, y), anyOf(lessOrEqual(y, x), lessOrEqual(of(10n), z)))
		expect(solveIntegerFormula([{}, {}, { max: 9n }], order, none))
			.toEqual({ status: 'unsat' })
		// 收緊的界取整到剛好：2x ≤ −5 是 x ≤ −3，2x ≥ 5 是 x ≥ 3，不多也不少。界鬆一點就會留下兩個選項要拆。
		const signed = [{ min: -9n, max: 9n }, { min: -9n, max: 9n }]
		const twice = addLinear(scaleLinear(x, 2n), y)
		const below = allOf(lessOrEqual(of(4n), y), lessOrEqual(twice, of(-1n)))
		const above = allOf(lessOrEqual(y, of(-4n)), lessOrEqual(of(1n), twice))
		expect(solveIntegerFormula(signed, allOf(below, anyOf(lessOrEqual(of(-2n), x), equalTo(x, of(-2n)))), none))
			.toEqual({ status: 'unsat' })
		expect(solveIntegerFormula(signed, allOf(above, anyOf(lessOrEqual(x, of(2n)), equalTo(x, of(2n)))), none))
			.toEqual({ status: 'unsat' })
		expect(solveIntegerFormula(signed, allOf(below, equalTo(x, of(-3n))), budget))
			.toEqual({ status: 'sat', model: [-3n, 4n] })
		expect(solveIntegerFormula(signed, allOf(above, equalTo(x, of(3n))), budget))
			.toEqual({ status: 'sat', model: [3n, -5n] })
		// 一定成立的 or 不用拆。
		expect(solveIntegerFormula(box, anyOf(lessOrEqual(x, of(9n)), equalTo(y, of(3n))), { nodes: 1, cases: 0, work: 1_000 }))
			.toMatchObject({ status: 'sat' })
		// 放鬆問題的解剛好讓 or 成立時也不用拆。
		expect(solveIntegerFormula(box, anyOf(lessOrEqual(x, of(3n)), lessOrEqual(of(7n), x)), { nodes: 1, cases: 0, work: 1_000 }))
			.toMatchObject({ status: 'sat' })
	})

	it('looks again at a disjunction when a row over its variables changes', () => {
		// 變數都沒有界，只有 x − y 的限制變了：z ≤ 9 讓第二個 or 只剩 x < y，第一個 or 的兩個選項才都不成立。寫的順序不管哪個在前都一樣。
		const [z, u] = [variableLinear(2), variableLinear(3)]
		const both = anyOf(allOf(lessOrEqual(y, x), lessOrEqual(u, of(3n))), allOf(lessOrEqual(y, x), lessOrEqual(of(5n), u)))
		const late = anyOf(lessThan(x, y), lessOrEqual(of(10n), z))
		for (const formula of [allOf(both, late), allOf(late, both)]) {
			expect(solveIntegerFormula([{}, {}, { max: 9n }, {}], formula, { nodes: 0, cases: 0, work: 1_000 }))
				.toEqual({ status: 'unsat' })
		}
	})

	it('finds the smallest values it can unless it only splits what is open', () => {
		// 候選的反例靠它：文字用編號表示，編號小的才換得回符合樣式的文字。x + y ≥ 5 先讓 x 是 5，y 選了 5 之後 x 不用再是 5。
		const formula = allOf(lessOrEqual(of(5n), addLinear(x, y)), anyOf(equalTo(y, of(5n)), equalTo(y, of(7n))))
		for (const strategy of [PLAIN, FOCUSED]) {
			expect(solveBy([strategy], [{ min: 0n, max: 9n }, { min: 0n, max: 9n }], formula))
				.toEqual({ status: 'sat', model: [0n, 5n] })
		}
	})

	it('splits the disjunction with the fewest alternatives first', () => {
		const three = anyOf(equalTo(x, of(1n)), equalTo(x, of(3n)), equalTo(x, of(5n)))
		const two = anyOf(equalTo(y, of(2n)), equalTo(y, of(4n)))
		// 先拆 y 的兩個選項，每一個都讓 x 的選項全部不成立：只算 2 個情況。先拆 x 的話要 3 個。
		const formula = allOf(three, two, equalTo(addLinear(x, y), of(20n)))
		expect(solveIntegerFormula([{ min: 0n, max: 30n }, { min: 0n, max: 30n }], formula, { nodes: 10, cases: 2, work: 1_000 }))
			.toEqual({ status: 'unsat' })
	})

	it('does not wait for bounds that only move a little each round', () => {
		// x < y、y < x 在很寬的界裡每一輪只收 1：收緊有輪數的上限，交給放鬆問題馬上看出無解。
		const wide = { min: -(10n ** 30n), max: 10n ** 30n }
		const cycle = allOf(lessThan(x, y), lessThan(addLinear(y, variableLinear(2)), addLinear(x, variableLinear(2))))
		expect(solveIntegerFormula([wide, wide, wide], cycle, { nodes: 5, cases: 0, work: 1_000 }))
			.toEqual({ status: 'unsat' })
		const loop = allOf(lessThan(x, y), lessThan(y, variableLinear(2)), lessThan(variableLinear(2), x))
		expect(solveIntegerFormula([wide, wide, wide], loop, { nodes: 5, cases: 0, work: 1_000 }))
			.toEqual({ status: 'unsat' })
	})

	it.each(STRATEGIES)('agrees with enumeration when the numbers are too large for floating point (%s)', (_, strategies) => {
		// 小範圍的問題整個搬到很大的數字上：每個變數換成「倍數 × 小的變數 + 位移」，答案不變，列舉小的那一邊當標準答案。
		const seen = { sat: 0, unsat: 0 }
		const shifts = fc.tuple(fc.constantFrom(1n, 3n, 10n ** 9n, 10n ** 18n + 9n), fc.bigInt({ min: -(10n ** 20n), max: 10n ** 20n }))
		fc.assert(fc.property(boxes.chain(variables => fc.tuple(fc.constant(variables), formulas(variables.length), fc.array(shifts, { minLength: variables.length, maxLength: variables.length }))), ([variables, formula, moved]) => {
			const count = variables.length
			// 大的變數接在小的後面；公式裡的 x 換成「大的變數 − 位移」，係數一起乘上其他變數的倍數，才能保持整數。
			const product = moved.reduce((all, [scale]) => all * scale, 1n)
			const replace = (item: LinearFormula): LinearFormula => {
				if (item.kind === 'and' || item.kind === 'or')
					return { kind: item.kind, args: item.args.map(replace) }
				let linear = of(item.linear.constant * product)
				for (const [variable, factor] of item.linear.terms) {
					const [scale, shift] = moved[variable]!
					linear = addLinear(linear, addLinear(variableLinear(count + variable), of(-shift)), factor * (product / scale))
				}
				return linear.terms.size === 0 ? (item.kind === 'le' ? linear.constant <= 0n : linear.constant === 0n) ? TRUE : FALSE : { kind: item.kind, linear }
			}
			const links = moved.map(([scale, shift], index) => equalTo(variableLinear(count + index), addLinear(scaleLinear(variableLinear(index), scale), of(shift))))
			const result = solveBy(strategies, [...variables, ...variables.map(() => ({}))], allOf(...links, replace(formula)))
			const expected = satisfiable(variables, formula) ? 'sat' : 'unsat'
			expect(result.status)
				.toBe(expected)
			seen[expected]++
			if (result.status === 'sat') {
				expect(holds(formula, result.model.slice(0, count)))
					.toBe(true)
			}
		}), { numRuns: 1_500, seed: 20261223 })
		expect(Math.min(seen.sat, seen.unsat))
			.toBeGreaterThan(200)
	})

	it('accepts formulas that were not simplified by the builders', () => {
		const box = [{ min: 0n, max: 10n }]
		// 只有一個選項的 or 就是那個選項，不算拆情況。
		const single: LinearFormula = { kind: 'or', args: [lessOrEqual(of(5n), x)] }
		expect(solveIntegerFormula(box, single, { nodes: 10, cases: 0, work: 0 }))
			.toEqual({ status: 'sat', model: [5n] })
		// 沒有變數的 ≤ 0 和 = 0 照常數判斷。
		const constant = (kind: 'le' | 'eq', value: bigint): LinearFormula => ({ kind, linear: of(value) })
		const atLeastTwo = lessOrEqual(of(2n), x)
		expect(solveIntegerFormula(box, { kind: 'and', args: [constant('le', 0n), constant('le', -1n), constant('eq', 0n), atLeastTwo] }, budget))
			.toEqual({ status: 'sat', model: [2n] })
		expect(solveIntegerFormula(box, { kind: 'and', args: [constant('le', 1n), atLeastTwo] }, budget))
			.toEqual({ status: 'unsat' })
		expect(solveIntegerFormula(box, { kind: 'and', args: [constant('eq', 1n), atLeastTwo] }, budget))
			.toEqual({ status: 'unsat' })
		expect(solveIntegerFormula(box, { kind: 'and', args: [constant('eq', -1n), atLeastTwo] }, budget))
			.toEqual({ status: 'unsat' })
	})

	it('agrees with enumeration when the same conditions are shared by many choices', () => {
		// 幾個條件重複出現在很多個 or 裡，有的標成最後才拆：巢狀的量詞翻出來就是這種形狀。
		const shared = fc.tuple(boxes, fc.integer({ min: 3, max: 6 }))
			.chain(([variables, count]) => fc.tuple(
				fc.constant(variables),
				fc.array(fc.tuple(fc.constantFrom('le' as const, 'eq' as const), linears(variables.length))
					.map(([kind, linear]): LinearFormula => ({ kind, linear })), { minLength: count, maxLength: count }),
				fc.array(fc.tuple(fc.array(fc.array(fc.tuple(fc.nat(), fc.boolean()), { minLength: 1, maxLength: 3 }), { minLength: 2, maxLength: 4 }), fc.boolean()), { minLength: 3, maxLength: 8 }),
			))
			.map(([variables, atoms, choices]) => [variables, allOf(...choices.map(([options, late]) => {
				const choice = anyOf(...options.map(option => allOf(...option.map(([index, holds]) => holds ? atoms[index % atoms.length]! : negate(atoms[index % atoms.length]!)))))
				return late ? splitLast(choice) : choice
			}))] as const)
		const seen = { sat: 0, unsat: 0 }
		fc.assert(fc.property(shared, ([variables, formula]) => {
			const expected = satisfiable(variables, formula) ? 'sat' : 'unsat'
			seen[expected]++
			for (const [name, strategies] of STRATEGIES) {
				const result = solveBy(strategies, variables, formula)
				expect(result.status, name)
					.toBe(expected)
				if (result.status === 'sat') {
					expect(holds(formula, result.model))
						.toBe(true)
				}
			}
		}), { numRuns: 1_500, seed: 20261224 })
		expect(Math.min(seen.sat, seen.unsat))
			.toBeGreaterThan(200)
	})

	it.each(STRATEGIES)('agrees with brute-force enumeration on small boxes (%s)', (_, strategies) => {
		fc.assert(fc.property(boxes.chain(variables => fc.tuple(fc.constant(variables), formulas(variables.length))), ([variables, formula]) => {
			const result = solveBy(strategies, variables, formula)
			expect(result.status)
				.toBe(satisfiable(variables, formula) ? 'sat' : 'unsat')
			if (result.status === 'sat') {
				expect(holds(formula, result.model))
					.toBe(true)
				expect(result.model.every((value, index) => value >= variables[index]!.min! && value <= variables[index]!.max!))
					.toBe(true)
			}
		}), { numRuns: 500, seed: 20261213 })
	})

	it.each(STRATEGIES)('never gives a wrong answer when variables have no bounds (%s)', (_, strategies) => {
		// 沒有界的那一邊用 −6..6 的視窗列舉：sat 的解要真的滿足公式和有寫的界，unsat 時視窗裡不能有解。
		const open = fc.array(fc.tuple(fc.option(fc.bigInt({ min: -3n, max: 1n }), { nil: undefined }), fc.option(fc.bigInt({ min: 1n, max: 5n }), { nil: undefined })), { minLength: 1, maxLength: 3 })
			.map(bounds => bounds.map(([min, max]): IntegerVariable => ({ ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) })))
		// 只算至少有一個變數少一邊的界的那些：每個變數都有界的在上一個測試比過了。
		const seen = { sat: 0, unsat: 0, unknown: 0 }
		fc.assert(fc.property(open.chain(variables => fc.tuple(fc.constant(variables), formulas(variables.length))), ([variables, formula]) => {
			const result = solveBy(strategies, variables, formula)
			if (variables.some(({ min, max }) => min === undefined || max === undefined))
				seen[result.status]++
			if (result.status === 'sat') {
				expect(holds(formula, result.model))
					.toBe(true)
				expect(result.model.every((value, index) => (variables[index]!.min === undefined || value >= variables[index]!.min) && (variables[index]!.max === undefined || value <= variables[index]!.max)))
					.toBe(true)
			}
			if (result.status === 'unsat') {
				expect(satisfiable(variables.map(({ min, max }) => ({ min: min ?? -6n, max: max ?? 6n })), formula))
					.toBe(false)
			}
		}), { numRuns: 400, seed: 20261216 })
		// 兩種答案都要比到；預算用完（沒有界時分支定界不一定會停）只能是少數。
		expect(seen.sat)
			.toBeGreaterThan(100)
		expect(seen.unsat)
			.toBeGreaterThan(40)
		expect(seen.unknown)
			.toBeLessThan(20)
	})

	it('agrees with enumeration once some variables are known', () => {
		const seen = { sat: 0, unsat: 0, unknown: 0 }
		fc.assert(fc.property(boxes.chain(variables => fc.tuple(fc.constant(variables), formulas(variables.length), fc.tuple(...variables.map(({ min, max }) => fc.option(fc.bigInt({ min: min! - 1n, max: max! + 1n }), { nil: undefined }))))), ([variables, formula, values]) => {
			const known = new Map(values.flatMap((value, index) => value === undefined ? [] : [[index, value] as const]))
			const fixed = variables.map((bounds, index): IntegerVariable => {
				const value = known.get(index)
				// 已知的值超出變數的界時無解：界是空的。
				return value === undefined ? bounds : { min: value > bounds.min! ? value : bounds.min!, max: value < bounds.max! ? value : bounds.max! }
			})
			const status = satisfiableWith(variables, formula, known, budget)
			seen[status]++
			expect(status)
				.toBe(fixed.every(({ min, max }) => min! <= max!) && satisfiable(fixed, formula) ? 'sat' : 'unsat')
		}), { numRuns: 1_000, seed: 20261222 })
		expect(Math.min(seen.sat, seen.unsat))
			.toBeGreaterThan(100)
	})

	it('does not split what already holds once some variables are known', () => {
		// 前面的 or 都已經滿足，只有最後一個 or 要拆：照順序拆會先拆完前面的。
		const values = Array.from({ length: 16 }, (_, index) => variableLinear(index))
		const formula = allOf(
			...values.map((value, index) => anyOf(lessOrEqual(value, of(BigInt(index))), lessOrEqual(of(30n), value))),
			anyOf(lessOrEqual(of(20n), values[6]!), lessOrEqual(of(20n), values[7]!), lessOrEqual(of(20n), values[8]!)),
			lessOrEqual(addLinear(values[0]!, values[1]!), addLinear(variableLinear(16), of(20n))),
		)
		const variables = Array.from({ length: 17 }, () => ({ min: 0n, max: 40n }))
		expect(satisfiableWith(variables, formula, new Map([[16, 9n]]), { nodes: 4, cases: 100, work: 100_000 }))
			.toBe('sat')
		expect(solveInTurns(variables, allOf(formula, equalTo(variableLinear(16), of(9n))), { nodes: 4, cases: 100, work: 100_000 }, [PLAIN], 1_000))
			.toEqual({ status: 'unknown' })
	})

	it('works out the other variables from the known ones without searching', () => {
		// z = 3x + y，w 是 z 除以 2 往下取整，u 是 w 和 5 比較小的那個：知道 x、y 之後一路算得出來，不用解任何放鬆問題。
		const [z, w, u] = [variableLinear(2), variableLinear(3), variableLinear(4)]
		const formula = allOf(
			equalTo(z, addLinear(scaleLinear(x, 3n), y)),
			lessOrEqual(scaleLinear(w, 2n), z),
			lessThan(z, addLinear(scaleLinear(w, 2n), of(2n))),
			lessOrEqual(u, w),
			lessOrEqual(u, of(5n)),
			anyOf(equalTo(u, w), equalTo(u, of(5n))),
		)
		const variables = Array.from({ length: 5 }, () => ({}))
		// 剩下的公式是真：只花一個節點確認。
		expect(satisfiableWith(variables, formula, new Map([[0, 4n], [1, 1n]]), { nodes: 1, cases: 0, work: 0 }))
			.toBe('sat')
		expect(satisfiableWith(variables, allOf(formula, lessThan(u, of(5n))), new Map([[0, 4n], [1, 1n]]), { nodes: 0, cases: 0, work: 0 }))
			.toBe('unsat')
		expect(satisfiableWith(variables, formula, new Map([[0, 4n]]), { nodes: 0, cases: 0, work: 0 }))
			.toBe('unknown')
	})

	it('keeps the order of the search when it is not focused', () => {
		// 選項少的先拆，一樣少時照寫的順序：先試 y 的第一個選項，用掉的情況數也固定。
		const box = [{ min: 0n, max: 9n }, { min: 0n, max: 9n }]
		const apart = (value: Linear, ...options: bigint[]): LinearFormula => anyOf(...options.map(option => equalTo(value, of(option))))
		const formula = allOf(apart(x, 7n, 5n, 3n), apart(y, 8n, 2n), apart(addLinear(x, y), 7n, 5n))
		let used: IntegerBudget | undefined
		expect(solveIntegerFormula(box, formula, budget, spent => used = { ...spent }))
			.toEqual({ status: 'sat', model: [5n, 2n] })
		expect(used)
			.toEqual({ nodes: 2, cases: 2, work: 28, capped: false })
	})

	it('splits only what the relaxation leaves open, and takes turns by work', () => {
		// 每一筆「x ≤ 0 或 x ≥ 5」，另外說沒有一筆在 3 到 9：和主張無關的 or 不用拆，照順序拆是 2 的次方。
		const count = 16
		const each = Array.from({ length: count }, (_, index) => variableLinear(index))
		const present = each.map((_, index) => variableLinear(count + index))
		const apart = each.map((value, index) => anyOf(equalTo(present[index]!, of(0n)), lessOrEqual(value, of(0n)), lessOrEqual(of(9n), value)))
		// 主張的否定：有一筆在 3 到 5。
		const some = anyOf(...each.map((value, index) => allOf(equalTo(present[index]!, of(1n)), lessOrEqual(of(3n), value), lessOrEqual(value, of(5n)))))
		const variables = [...each.map(() => ({ min: 0n, max: 20n })), ...present.map(() => ({ min: 0n, max: 1n }))]
		const nodes = (strategies: readonly SplitStrategy[]): number => {
			let used = 0
			expect(solveInTurns(variables, allOf(...apart, some), budget, strategies, 1_000, spent => used = spent.nodes))
				.toEqual({ status: 'unsat' })
			return used
		}
		expect(nodes([LAZY]))
			.toBeLessThan(40)
		expect(nodes([PLAIN, LAZY]))
			.toBeLessThan(200)
		// 照順序拆的碰到自己的上限而停下來、另一種找到答案：預算更多時用掉的會不同，要說得出來。
		const capped = [60, 100_000].map((nodes) => {
			let found: boolean | undefined
			expect(solveInTurns(variables, allOf(...apart, some), { ...budget, nodes }, [PLAIN, LAZY], 1_000, (used) => {
				found = used.capped
			}))
				.toEqual({ status: 'unsat' })
			return found
		})
		expect(capped)
			.toEqual([true, false])
	})

	it('adds up the work of every strategy and reports the most nodes and cases', () => {
		// 只有分數的解、沒有界：每一種都停不下來，合計剛好超過上限就停。
		const z = variableLinear(2)
		const endless = allOf(equalTo(addLinear(x, y), addLinear(scaleLinear(z, 2n), of(1n))), equalTo(addLinear(x, y, -1n), scaleLinear(variableLinear(3), 2n)))
		const spent: IntegerBudget[] = []
		const limits = { nodes: 1_000_000, cases: 1_000_000, work: 5_000 }
		for (const strategies of [[PLAIN], [LAZY], [PLAIN, LAZY]]) {
			expect(solveInTurns([{}, {}, {}, {}], endless, limits, strategies, 100, used => spent.push(used)))
				.toEqual({ status: 'unknown' })
		}
		const [plain, lazy, both] = spent as [IntegerBudget, IntegerBudget, IntegerBudget]
		// 超過的那一步不會做完，所以只多出一步的量。
		for (const { work } of spent) {
			expect(work)
				.toBeGreaterThan(5_000)
			expect(work)
				.toBeLessThan(5_100)
		}
		expect(both.nodes)
			.toBeLessThan(plain.nodes)
		expect(both.nodes)
			.toBeGreaterThan(plain.nodes / 2)
		expect(lazy.cases)
			.toBe(lazy.nodes)
	})

	it('gives the same answer for the same input', () => {
		fc.assert(fc.property(boxes.chain(variables => fc.tuple(fc.constant(variables), formulas(variables.length))), ([variables, formula]) => {
			expect(solveIntegerFormula(variables, formula, budget))
				.toEqual(solveIntegerFormula(variables, formula, budget))
		}), { numRuns: 60, seed: 20261214 })
	})
})
