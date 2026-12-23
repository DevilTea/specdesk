// 整數線性公式的可滿足性（D345 第 2 點的判定程序）。公式是線性的「≤ 0」「= 0」用 and、or 組起來；變數都是整數，可以有上下界。
// 做法：
// - or 逐一拆情況（深度優先）；每個情況先解有理數的放鬆問題（exact simplex，Bland 規則，一定會停），放鬆問題無解就剪掉。
// - 沒有 or 之後做分支定界：放鬆問題的解有變數不是整數時，把它切成「≤ 下取整」和「≥ 下取整 + 1」兩個子問題。
// - 係數先除以最大公因數再取整（整數解才滿足的切割），單一變數的式子直接變成變數的界。
// 「無解」只在每一個情況、每一個子問題的放鬆問題都無解時才回報，所以不會把有解說成無解；變數有界時子問題有限，一定會停，
// 沒有界時靠預算停下來，回報 unknown。全部用 bigint 和精確有理數，不經過 JS number。
import type { Rational } from './rational'
import { addRational, compareRational, divideRational, floorDivide, floorRational, gcdOf, isIntegerRational, multiplyRational, rational, subtractRational, ZERO } from './rational'

/** 線性式 `Σ 係數 × 變數 + constant`：係數和常數是整數，變數用索引表示，係數是 0 的項不放。 */
export interface Linear {
	readonly terms: ReadonlyMap<number, bigint>
	readonly constant: bigint
}

/** `le` 是「線性式 ≤ 0」，`eq` 是「線性式 = 0」。空的 `and` 是真，空的 `or` 是假。 */
export type LinearFormula
	= | { readonly kind: 'le', readonly linear: Linear }
		| { readonly kind: 'eq', readonly linear: Linear }
		| { readonly kind: 'and', readonly args: readonly LinearFormula[] }
		| { readonly kind: 'or', readonly args: readonly LinearFormula[] }

export const TRUE: LinearFormula = Object.freeze({ kind: 'and', args: Object.freeze([]) })
export const FALSE: LinearFormula = Object.freeze({ kind: 'or', args: Object.freeze([]) })

/** 常數的線性式。 */
export function constantLinear(constant: bigint): Linear {
	return { terms: new Map(), constant }
}

/** 單一變數的線性式。 */
export function variableLinear(variable: number): Linear {
	return { terms: new Map([[variable, 1n]]), constant: 0n }
}

/** `a + factor × b`。 */
export function addLinear(a: Linear, b: Linear, factor: bigint = 1n): Linear {
	const terms = new Map(a.terms)
	for (const [variable, coefficient] of b.terms) {
		const sum = (terms.get(variable) ?? 0n) + coefficient * factor
		if (sum === 0n)
			terms.delete(variable)
		else
			terms.set(variable, sum)
	}
	return { terms, constant: a.constant + b.constant * factor }
}

/** `factor × a`。 */
export function scaleLinear(a: Linear, factor: bigint): Linear {
	return addLinear(constantLinear(0n), a, factor)
}

function atom(kind: 'le' | 'eq', linear: Linear): LinearFormula {
	if (linear.terms.size > 0)
		return { kind, linear }
	return (kind === 'le' ? linear.constant <= 0n : linear.constant === 0n) ? TRUE : FALSE
}

/** `a ≤ b`。 */
export function lessOrEqual(a: Linear, b: Linear): LinearFormula {
	return atom('le', addLinear(a, b, -1n))
}

/** `a < b`：變數和係數都是整數，所以是 `a − b + 1 ≤ 0`。 */
export function lessThan(a: Linear, b: Linear): LinearFormula {
	return atom('le', addLinear(addLinear(a, b, -1n), constantLinear(1n)))
}

/** `a = b`。 */
export function equalTo(a: Linear, b: Linear): LinearFormula {
	return atom('eq', addLinear(a, b, -1n))
}

function combine(kind: 'and' | 'or', args: readonly LinearFormula[]): LinearFormula {
	const flat: LinearFormula[] = []
	for (const arg of args) {
		if (arg.kind !== 'and' && arg.kind !== 'or') {
			flat.push(arg)
			continue
		}
		// 空的 and、or 是常數：和外層同一種時沒有作用，不同種時整個式子就是它。
		if (arg.args.length === 0) {
			if (arg.kind !== kind)
				return arg
			continue
		}
		if (arg.kind === kind) {
			for (const inner of arg.args)
				flat.push(inner)
		}
		else {
			flat.push(arg)
		}
	}
	if (flat.length === 0)
		return kind === 'and' ? TRUE : FALSE
	return flat.length === 1 ? flat[0]! : { kind, args: flat }
}

/** 全部成立；會攤平巢狀的 and，去掉真，有假就是假。 */
export function conjunction(args: readonly LinearFormula[]): LinearFormula {
	return combine('and', args)
}

/** 至少一個成立；會攤平巢狀的 or，去掉假，有真就是真。 */
export function disjunction(args: readonly LinearFormula[]): LinearFormula {
	return combine('or', args)
}

/** `conjunction` 的不定參數寫法，給參數少的地方用。 */
export function allOf(...args: readonly LinearFormula[]): LinearFormula {
	return combine('and', args)
}

/** `disjunction` 的不定參數寫法，給參數少的地方用。 */
export function anyOf(...args: readonly LinearFormula[]): LinearFormula {
	return combine('or', args)
}

/** 公式是不是常數的真（空的 and）。 */
export function isTrue(formula: LinearFormula): boolean {
	return formula.kind === 'and' && formula.args.length === 0
}

/** 公式是不是常數的假（空的 or）。 */
export function isFalse(formula: LinearFormula): boolean {
	return formula.kind === 'or' && formula.args.length === 0
}

// 同一個公式物件的否定只算一次：公式被很多地方共用時（同一個條件的 c 和 ¬c），否定之後還是共用，不會越算越大。
const negations = new WeakMap<LinearFormula, LinearFormula>()

/** 否定：`≤ 0` 變成 `≥ 1`，`= 0` 變成「≤ −1 或 ≥ 1」，and 和 or 互換。用明確的堆疊走訪，公式再深也不會用完呼叫堆疊。 */
export function negate(formula: LinearFormula): LinearFormula {
	const stack = [formula]
	while (stack.length > 0) {
		const current = stack.at(-1)!
		if (negations.has(current)) {
			stack.pop()
		}
		else if (current.kind === 'le') {
			negations.set(current, atom('le', addLinear(constantLinear(1n), current.linear, -1n)))
		}
		else if (current.kind === 'eq') {
			negations.set(current, anyOf(atom('le', addLinear(current.linear, constantLinear(1n))), atom('le', addLinear(constantLinear(1n), current.linear, -1n))))
		}
		else {
			const waiting = current.args.filter(arg => !negations.has(arg))
			for (const arg of waiting)
				stack.push(arg)
			if (waiting.length === 0)
				negations.set(current, combine(current.kind === 'and' ? 'or' : 'and', current.args.map(arg => negations.get(arg)!)))
		}
	}
	return negations.get(formula)!
}

/** 公式展開成樹之後的節點數（共用的子公式重複算）；超過 `limit` 就停，回傳值會大於 `limit`。 */
export function formulaSize(formula: LinearFormula, limit: number): number {
	let size = 0
	const stack = [formula]
	while (stack.length > 0 && size <= limit) {
		const current = stack.pop()!
		size++
		if (current.kind === 'and' || current.kind === 'or') {
			for (const arg of current.args)
				stack.push(arg)
		}
	}
	return size
}

export interface IntegerVariable {
	readonly min?: bigint
	readonly max?: bigint
}

/**
 * 預算：`nodes` 是解放鬆問題的次數，`cases` 是 or 拆出的情況數，`work` 是 simplex 的運算量（建表和 pivot 時每動一個係數算 1，
 * 和花的時間成正比，所以問題再大，預算用完的時間也差不多）。
 */
export interface IntegerBudget {
	readonly nodes: number
	readonly cases: number
	readonly work: number
}

/** `sat` 附一組解（每個變數的值）；`unknown` 是預算用完。 */
export type IntegerResult
	= | { readonly status: 'sat', readonly model: readonly bigint[] }
		| { readonly status: 'unsat' }
		| { readonly status: 'unknown' }

/** 幾個變數的線性組合的上下界：`min ≤ Σ 係數 × 變數 ≤ max`。 */
interface Row {
	readonly coefficients: ReadonlyMap<number, bigint>
	readonly min?: bigint
	readonly max?: bigint
}

/** 搜尋的一個節點：變數的界、多變數的限制、還沒處理的式子（全部要成立）和還沒拆的 or。 */
interface Node {
	readonly lower: (bigint | undefined)[]
	readonly upper: (bigint | undefined)[]
	readonly rows: Map<string, Row>
	readonly pending: LinearFormula[]
	readonly ors: (LinearFormula & { kind: 'or' })[]
}

class BudgetExceeded extends Error {}

function larger(a: bigint | undefined, b: bigint): bigint {
	return a === undefined || b > a ? b : a
}

function smaller(a: bigint | undefined, b: bigint): bigint {
	return a === undefined || b < a ? b : a
}

/** 把一個 `≤ 0` 或 `= 0` 放進節點；和已有的限制矛盾時回傳 false。 */
function assert(node: Node, kind: 'le' | 'eq', linear: Linear): boolean {
	const divisor = gcdOf(linear.terms.values())
	// 除以最大公因數：Σ (a/g) x ≤ ⌊−c/g⌋；等式的常數除不盡時沒有整數解。
	if (kind === 'eq' && linear.constant % divisor !== 0n)
		return false
	let max: bigint | undefined = floorDivide(-linear.constant, divisor)
	let min: bigint | undefined = kind === 'eq' ? max : undefined
	const entries = [...linear.terms].sort(([a], [b]) => a - b)
	// 第一個變數的係數一律是正的，同一個線性組合才會合併成同一列。
	const flip = entries[0]![1] < 0n
	const coefficients = new Map(entries.map(([variable, coefficient]) => [variable, coefficient / (flip ? -divisor : divisor)] as const))
	if (flip)
		[min, max] = [max === undefined ? undefined : -max, min === undefined ? undefined : -min]
	if (coefficients.size === 1) {
		const variable = entries[0]![0]
		if (min !== undefined)
			node.lower[variable] = larger(node.lower[variable], min)
		if (max !== undefined)
			node.upper[variable] = smaller(node.upper[variable], max)
		return node.lower[variable] === undefined || node.upper[variable] === undefined || node.lower[variable] <= node.upper[variable]
	}
	const key = [...coefficients].map(([variable, coefficient]) => `${variable}:${coefficient}`)
		.join(',')
	const known = node.rows.get(key)
	const low = min === undefined ? known?.min : larger(known?.min, min)
	const high = max === undefined ? known?.max : smaller(known?.max, max)
	node.rows.set(key, { coefficients, ...(low === undefined ? {} : { min: low }), ...(high === undefined ? {} : { max: high }) })
	return low === undefined || high === undefined || low <= high
}

/** 把還沒處理的式子全部放進節點：and 攤開，`≤ 0`、`= 0` 變成界或限制，or 留著之後拆。矛盾時回傳 false。 */
function drain(node: Node): boolean {
	while (node.pending.length > 0) {
		const formula = node.pending.pop()!
		if (formula.kind === 'and') {
			// 不用展開運算子：參數很多時會超過呼叫的引數上限。
			for (const arg of formula.args)
				node.pending.push(arg)
		}
		else if (formula.kind === 'or') {
			if (formula.args.length === 0)
				return false
			if (formula.args.length === 1)
				node.pending.push(formula.args[0]!)
			else
				node.ors.push(formula as LinearFormula & { kind: 'or' })
		}
		else if (formula.linear.terms.size === 0) {
			if (formula.kind === 'le' ? formula.linear.constant > 0n : formula.linear.constant !== 0n)
				return false
		}
		else if (!assert(node, formula.kind, formula.linear)) {
			return false
		}
	}
	return true
}

function within(value: Rational, min: bigint | undefined, max: bigint | undefined): -1 | 0 | 1 {
	if (min !== undefined && compareRational(value, rational(min)) < 0)
		return -1
	if (max !== undefined && compareRational(value, rational(max)) > 0)
		return 1
	return 0
}

/**
 * 有理數放鬆問題的可行性（Dutertre 和 de Moura 的 general simplex）：每一列是一個基本變數等於非基本變數的線性組合，
 * 每個變數都有界；基本變數超出界時，找一個還能往那個方向動的非基本變數 pivot。基本變數和非基本變數都挑索引最小的
 * （Bland 規則），所以一定會停。可行時回傳原本的變數的值，不可行時回傳 undefined。
 */
function relaxation(node: Node, spend: (work: number) => void): readonly Rational[] | undefined {
	const count = node.lower.length
	const rows = [...node.rows.values()]
	const lower = [...node.lower, ...rows.map(row => row.min)]
	const upper = [...node.upper, ...rows.map(row => row.max)]
	// 非基本變數先放在界上（沒有界時是 0），基本變數的值由它們算出。
	const value: Rational[] = node.lower.map((min, index) => rational(min ?? node.upper[index] ?? 0n))
	const tableau = new Map<number, Map<number, Rational>>()
	for (const [index, row] of rows.entries()) {
		const coefficients = new Map<number, Rational>()
		let total = ZERO
		for (const [variable, coefficient] of row.coefficients) {
			coefficients.set(variable, rational(coefficient))
			total = addRational(total, multiplyRational(rational(coefficient), value[variable]!))
		}
		tableau.set(count + index, coefficients)
		value.push(total)
		spend(coefficients.size)
	}
	for (;;) {
		// Bland 規則：超出界的基本變數和能動的非基本變數都挑索引最小的。
		let leaving: number | undefined
		let direction: -1 | 0 | 1 = 0
		for (const basic of tableau.keys()) {
			if (leaving !== undefined && basic > leaving)
				continue
			const side = within(value[basic]!, lower[basic], upper[basic])
			if (side !== 0) {
				leaving = basic
				direction = side
			}
		}
		if (leaving === undefined)
			return value.slice(0, count)
		const row = tableau.get(leaving)!
		// 基本變數太小時要讓它變大：係數是正的非基本變數往上動，係數是負的往下動；太大時相反。
		let entering: number | undefined
		for (const [variable, coefficient] of row) {
			if (entering !== undefined && variable > entering)
				continue
			const up = (coefficient.n > 0n) === (direction < 0)
			const movable = up
				? upper[variable] === undefined || compareRational(value[variable]!, rational(upper[variable])) < 0
				: lower[variable] === undefined || compareRational(value[variable]!, rational(lower[variable])) > 0
			if (movable)
				entering = variable
		}
		if (entering === undefined)
			return undefined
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
		for (const [basic, other] of tableau) {
			const factor = other.get(entering)
			if (factor === undefined)
				continue
			value[basic] = addRational(value[basic]!, multiplyRational(factor, step))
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
	}
}

function child(node: Node, pending: readonly LinearFormula[], ors: Node['ors']): Node {
	return { lower: [...node.lower], upper: [...node.upper], rows: new Map(node.rows), pending: [...pending], ors: [...ors] }
}

/**
 * 找一組整數解讓公式成立。`variables` 是每個變數的上下界（沒有寫的一邊沒有界），公式裡的變數索引要在這個範圍裡。
 * 回傳 `sat` 和一組解、`unsat`，或預算用完時的 `unknown`。同樣的輸入一定得到同樣的結果。
 */
export function solveIntegerFormula(variables: readonly IntegerVariable[], formula: LinearFormula, budget: IntegerBudget): IntegerResult {
	let nodes = 0
	let cases = 0
	let work = 0
	const stack: Node[] = [{ lower: variables.map(variable => variable.min), upper: variables.map(variable => variable.max), rows: new Map(), pending: [formula], ors: [] }]
	if (variables.some(variable => variable.min !== undefined && variable.max !== undefined && variable.min > variable.max))
		return { status: 'unsat' }
	try {
		while (stack.length > 0) {
			const node = stack.pop()!
			if (!drain(node))
				continue
			if (++nodes > budget.nodes)
				throw new BudgetExceeded()
			const solution = relaxation(node, (amount) => {
				work += amount
				if (work > budget.work)
					throw new BudgetExceeded()
			})
			if (!solution)
				continue
			if (node.ors.length > 0) {
				const [first, ...rest] = node.ors
				cases += first!.args.length
				if (cases > budget.cases)
					throw new BudgetExceeded()
				// 後放的先處理：倒著放，情況照寫的順序試。
				for (const option of [...first!.args].reverse())
					stack.push(child(node, [option], rest))
				continue
			}
			const fractional = solution.findIndex(value => !isIntegerRational(value))
			if (fractional < 0)
				return { status: 'sat', model: solution.map(value => value.n) }
			const floor = floorRational(solution[fractional]!)
			const above = child(node, [], [])
			above.lower[fractional] = floor + 1n
			const below = child(node, [], [])
			below.upper[fractional] = floor
			stack.push(above, below)
		}
	}
	catch (error) {
		if (error instanceof BudgetExceeded)
			return { status: 'unknown' }
		throw error
	}
	return { status: 'unsat' }
}

/** 變數的界之內，這個線性式最小、最大是多少；沒有界的那一邊是 undefined。 */
function extent(linear: Linear, lower: readonly (bigint | undefined)[], upper: readonly (bigint | undefined)[]): { readonly min: bigint | undefined, readonly max: bigint | undefined } {
	let min: bigint | undefined = linear.constant
	let max: bigint | undefined = linear.constant
	for (const [variable, coefficient] of linear.terms) {
		const [low, high] = coefficient > 0n ? [lower[variable], upper[variable]] : [upper[variable], lower[variable]]
		min = min === undefined || low === undefined ? undefined : min + coefficient * low
		max = max === undefined || high === undefined ? undefined : max + coefficient * high
	}
	return { min, max }
}

/**
 * 有些變數的值已經知道（`known`：變數的編號到值）時，公式有沒有解。輔助變數大多由已知的變數一路算得出來，所以先反覆代入：由界就看得出真假的式子換成常數，只剩
 * 一個變數的等式和不等式收緊那個變數的界，界收到一個值就是知道了。沒有新的變化時，剩下的交給 {@link solveIntegerFormula}。
 */
export function satisfiableWith(variables: readonly IntegerVariable[], formula: LinearFormula, known: ReadonlyMap<number, bigint>, budget: IntegerBudget): IntegerResult['status'] {
	const lower = variables.map(variable => variable.min)
	const upper = variables.map(variable => variable.max)
	for (const [variable, value] of known) {
		if ((lower[variable] !== undefined && value < lower[variable]) || (upper[variable] !== undefined && value > upper[variable]))
			return 'unsat'
		lower[variable] = value
		upper[variable] = value
	}
	/** 代入已經知道的值，換掉由界看得出真假的式子。同一個物件只算一次；公式的深度可能很大，用明確的堆疊走訪。 */
	const reduced = (root: LinearFormula): LinearFormula => {
		const results = new Map<LinearFormula, LinearFormula>()
		const stack = [root]
		while (stack.length > 0) {
			const current = stack.at(-1)!
			if (results.has(current)) {
				stack.pop()
				continue
			}
			if (current.kind === 'and' || current.kind === 'or') {
				const waiting = current.args.filter(arg => !results.has(arg))
				for (const arg of waiting)
					stack.push(arg)
				if (waiting.length === 0)
					results.set(current, combine(current.kind, current.args.map(arg => results.get(arg)!)))
				continue
			}
			const { min, max } = extent(current.linear, lower, upper)
			const never = (min !== undefined && min > 0n) || (current.kind === 'eq' && max !== undefined && max < 0n)
			const always = max !== undefined && max <= 0n && (current.kind === 'le' || (max === 0n && min === 0n))
			if (never || always) {
				results.set(current, never ? FALSE : TRUE)
				continue
			}
			let { constant } = current.linear
			const terms = new Map<number, bigint>()
			for (const [variable, coefficient] of current.linear.terms) {
				if (lower[variable] !== undefined && lower[variable] === upper[variable])
					constant += coefficient * lower[variable]
				else
					terms.set(variable, coefficient)
			}
			results.set(current, atom(current.kind, { terms, constant }))
		}
		return results.get(root)!
	}
	let rest = formula
	for (let changed = true; changed;) {
		changed = false
		rest = reduced(rest)
		if (isFalse(rest))
			return 'unsat'
		for (const item of rest.kind === 'and' ? rest.args : [rest]) {
			if ((item.kind !== 'le' && item.kind !== 'eq') || item.linear.terms.size !== 1)
				continue
			const [[variable, coefficient]] = [...item.linear.terms] as [[number, bigint]]
			const node: Node = { lower: [lower[variable]], upper: [upper[variable]], rows: new Map(), pending: [], ors: [] }
			if (!assert(node, item.kind, { terms: new Map([[0, coefficient]]), constant: item.linear.constant }))
				return 'unsat'
			changed ||= node.lower[0] !== lower[variable] || node.upper[0] !== upper[variable]
			lower[variable] = node.lower[0]
			upper[variable] = node.upper[0]
		}
	}
	const bounds = lower.map((min, index): IntegerVariable => ({ ...(min === undefined ? {} : { min }), ...(upper[index] === undefined ? {} : { max: upper[index] }) }))
	return solveIntegerFormula(bounds, rest, budget).status
}
