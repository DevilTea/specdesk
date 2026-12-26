// 有理數放鬆問題的可行性（exact simplex）：給一組變數的界和幾列線性限制，找一組有理數解。整數線性公式的判定（linear-integer.ts）每個節點解一次。
//
// 絕大多數的節點在一開始的那組值上每一列就都在界裡，不用 pivot；這時只要把每一列的值算出來看一次。所以先看一次（{@link startsInside}），有超出的才建 simplex 的表。看的時候係數和值放得進安全整數的
// 用 JS number 算：安全整數的加和乘沒有捨入，每一步都確認沒有超出範圍，超出時那一列改用 bigint。表一律是 bigint 的精確有理數。
import type { SearchStats } from './proof-probe'
import type { Rational } from './rational'
import { addRational, divideRational, floorRational, isIntegerRational, multiplyRational, rational, subtractRational, ZERO } from './rational'

/** 幾個變數的線性組合的上下界：`min ≤ Σ 係數 × 變數 ≤ max`。 */
export interface Row {
	readonly coefficients: ReadonlyMap<number, bigint>
	readonly min?: bigint
	readonly max?: bigint
	/** 用 number 存的同一列，第一次要時才填（{@link smallOf}）。 */
	small?: SmallRow | false
}

/** 放得進安全整數的一列；沒有界的一邊是無限大。 */
interface SmallRow {
	readonly variables: readonly number[]
	readonly coefficients: readonly number[]
	readonly min: number
	readonly max: number
}

/** 一個點：每個變數的值，整數是 bigint，不是整數的才是有理數。 */
export type Point = readonly (bigint | Rational)[]

/** 要解的放鬆問題：每個變數的界、要成立的限制，和上一層放鬆問題的解（從它附近開始找）。 */
export interface Relaxation {
	readonly lower: readonly (bigint | undefined)[]
	readonly upper: readonly (bigint | undefined)[]
	readonly rows: readonly Row[]
	readonly near?: Point | undefined
}

/** 不大於它的最大整數。 */
export function floorOf(value: bigint | Rational): bigint {
	return typeof value === 'bigint' ? value : floorRational(value)
}

/** 非基本變數先放在界上（沒有界時是 0），基本變數的值由它們算出。記了上一層的解時，改放在它取整數、再移進現在的界裡的地方：多出來的限制通常只差一點，不用從頭 pivot。 */
function startOf({ lower, upper, near: known }: Relaxation): bigint[] {
	return lower.map((min, index) => {
		const max = upper[index]
		if (known === undefined)
			return min ?? max ?? 0n
		const near = floorOf(known[index]!)
		return min !== undefined && near < min ? min : max !== undefined && near > max ? max : near
	})
}

const terms = new WeakMap<Row['coefficients'], Pick<SmallRow, 'variables' | 'coefficients'> | false>()
/** 係數換成 number；有一個放不下時是 false。同一個線性組合只換一次。 */
function smallTerms(coefficients: Row['coefficients']): Pick<SmallRow, 'variables' | 'coefficients'> | false {
	let found = terms.get(coefficients)
	if (found === undefined) {
		const numbers = [...coefficients.values()].map(Number)
		found = numbers.every(Number.isSafeInteger) && { variables: [...coefficients.keys()], coefficients: numbers }
		terms.set(coefficients, found)
	}
	return found
}

/** 一列用 number 存的樣子；係數或界放不下時是 false。 */
function smallOf(row: Row): SmallRow | false {
	if (row.small === undefined) {
		const min = row.min === undefined ? 0 : Number(row.min)
		const max = row.max === undefined ? 0 : Number(row.max)
		const small = Number.isSafeInteger(min) && Number.isSafeInteger(max) && smallTerms(row.coefficients)
		row.small = small && { ...small, min: row.min === undefined ? Number.NEGATIVE_INFINITY : min, max: row.max === undefined ? Number.POSITIVE_INFINITY : max }
	}
	return row.small
}

/** 一列在 `values` 上的值在不在界裡；算不了（有放不進安全整數的）時是 undefined。 */
function smallInside({ variables, coefficients, min, max }: SmallRow, values: readonly number[]): boolean | undefined {
	let total = 0
	for (let index = 0; index < variables.length; index++) {
		const product = coefficients[index]! * values[variables[index]!]!
		total += product
		// 真正的結果超出範圍時，捨入之後也一定在範圍外；放不進安全整數的值是 NaN，比出來也不成立。
		if (!(Math.abs(product) <= Number.MAX_SAFE_INTEGER && Math.abs(total) <= Number.MAX_SAFE_INTEGER))
			return undefined
	}
	return total >= min && total <= max
}

function exactInside({ coefficients, min, max }: Row, values: readonly bigint[]): boolean {
	let total = 0n
	for (const [variable, coefficient] of coefficients)
		total += coefficient * values[variable]!
	return (min === undefined || total >= min) && (max === undefined || total <= max)
}

/** 每一列在 `start` 上是不是都在界裡。每看一列照它的係數個數記一次工作量，和建表時每個係數算 1 相同。 */
function startsInside(rows: readonly Row[], start: readonly bigint[], spend: (work: number) => void): boolean {
	const values = start.map((value) => {
		const small = Number(value)
		return Number.isSafeInteger(small) ? small : Number.NaN
	})
	let inside = true
	for (const row of rows) {
		if (inside) {
			const small = smallOf(row)
			inside = (small ? smallInside(small, values) : undefined) ?? exactInside(row, start)
		}
		spend(row.coefficients.size)
	}
	return inside
}

/**
 * 有理數放鬆問題的可行性（Dutertre 和 de Moura 的 general simplex）：每一列是一個基本變數等於非基本變數的線性組合，
 * 每個變數都有界；基本變數超出界時，找一個還能往那個方向動的非基本變數 pivot。基本變數和非基本變數都挑索引最小的
 * （Bland 規則），所以一定會停。可行時回傳原本的變數的值，不可行時回傳 undefined。
 */
export function relaxation(problem: Relaxation, spend: (work: number) => void, stats?: SearchStats): Point | undefined {
	const start = startOf(problem)
	if (startsInside(problem.rows, start, spend)) {
		if (stats)
			measure(stats, problem.rows.map(row => new Map([...row.coefficients].map(([variable, coefficient]) => [variable, rational(coefficient)]))))
		return start
	}
	return pivoted(problem, start, spend, stats)
}

function within(value: Rational, min: bigint | undefined, max: bigint | undefined): -1 | 0 | 1 {
	if (min !== undefined && value.n < min * value.d)
		return -1
	if (max !== undefined && value.n > max * value.d)
		return 1
	return 0
}

/** 建表之後一直 pivot 到每一列都在界裡，或看得出不可行。`start` 是一開始的值；建表的工作量已經記過（{@link startsInside}）。 */
function pivoted(problem: Relaxation, start: readonly bigint[], spend: (work: number) => void, stats?: SearchStats): Point | undefined {
	const { rows } = problem
	const count = start.length
	const lower = [...problem.lower, ...rows.map(row => row.min)]
	const upper = [...problem.upper, ...rows.map(row => row.max)]
	const value = start.map(item => rational(item))
	const tableau = new Map<number, Map<number, Rational>>()
	/** 超出界的基本變數和超出哪一邊；一次 pivot 只動到幾個基本變數的值，不用每次全部重看。 */
	const outside = new Map<number, -1 | 1>()
	const check = (basic: number): void => {
		const side = within(value[basic]!, lower[basic], upper[basic])
		if (side === 0)
			outside.delete(basic)
		else
			outside.set(basic, side)
	}
	for (const [index, row] of rows.entries()) {
		const coefficients = new Map<number, Rational>()
		let total = 0n
		for (const [variable, coefficient] of row.coefficients) {
			coefficients.set(variable, rational(coefficient))
			total += coefficient * start[variable]!
		}
		tableau.set(count + index, coefficients)
		value.push(rational(total))
		check(count + index)
	}
	for (;;) {
		// Bland 規則：超出界的基本變數和能動的非基本變數都挑索引最小的。
		let leaving: number | undefined
		let direction: -1 | 0 | 1 = 0
		for (const [basic, side] of outside) {
			if (leaving === undefined || basic < leaving) {
				leaving = basic
				direction = side
			}
		}
		if (leaving === undefined) {
			measure(stats, tableau.values())
			return value.slice(0, count)
				.map(item => isIntegerRational(item) ? item.n : item)
		}
		const row = tableau.get(leaving)!
		// 基本變數太小時要讓它變大：係數是正的非基本變數往上動，係數是負的往下動；太大時相反。
		let entering: number | undefined
		for (const [variable, coefficient] of row) {
			if (entering !== undefined && variable > entering)
				continue
			const up = (coefficient.n > 0n) === (direction < 0)
			const movable = up
				? upper[variable] === undefined || value[variable]!.n < upper[variable] * value[variable]!.d
				: lower[variable] === undefined || value[variable]!.n > lower[variable] * value[variable]!.d
			if (movable)
				entering = variable
		}
		if (entering === undefined) {
			measure(stats, tableau.values())
			return undefined
		}
		if (stats)
			stats.pivots++
		spend(row.size)
		const target = rational(direction < 0 ? lower[leaving]! : upper[leaving]!)
		const pivot = row.get(entering)!
		const step = divideRational(subtractRational(target, value[leaving]!), pivot)
		value[leaving] = target
		value[entering] = addRational(value[entering]!, step)
		// 把這一列改寫成 entering 等於其他變數的組合，再代進其他列。
		const solved = new Map<number, Rational>([[leaving, divideRational(rational(1n), pivot)]])
		for (const [variable, coefficient] of row) {
			if (variable !== entering)
				solved.set(variable, divideRational(rational(-coefficient.n, coefficient.d), pivot))
		}
		tableau.delete(leaving)
		outside.delete(leaving)
		for (const [basic, other] of tableau) {
			const factor = other.get(entering)
			if (factor === undefined)
				continue
			value[basic] = addRational(value[basic]!, multiplyRational(factor, step))
			check(basic)
			other.delete(entering)
			spend(solved.size)
			for (const [variable, coefficient] of solved) {
				const sum = addRational(other.get(variable) ?? ZERO, multiplyRational(factor, coefficient))
				if (sum.n === 0n)
					other.delete(variable)
				else
					other.set(variable, sum)
			}
		}
		tableau.set(entering, solved)
		check(entering)
	}
}

/** 量測時記下表裡最大的分子、分母。 */
function measure(stats: SearchStats | undefined, rows: Iterable<ReadonlyMap<number, Rational>>): void {
	if (!stats)
		return
	for (const row of rows) {
		for (const { n, d } of row.values()) {
			const size = n < 0n ? -n : n
			stats.largest = size > stats.largest ? size : stats.largest
			stats.largest = d > stats.largest ? d : stats.largest
		}
	}
}
