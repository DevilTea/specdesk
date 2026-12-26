// 整數線性公式的可滿足性（D345 第 2 點的判定程序）。公式是線性的「≤ 0」「= 0」用 and、or 組起來；變數都是整數，可以有上下界。
// 做法：
// - 每個情況先用變數的界和已有的限制互相收緊（{@link propagate}）：or 裡一定不成立的選項刪掉，只剩一個就直接採用，已經成立的 or 不用拆。
// - 再解有理數的放鬆問題（exact simplex，Bland 規則，一定會停），放鬆問題無解就剪掉；有解就挑選項最少的 or 逐一拆（深度優先）。
// - 沒有 or 之後做分支定界：放鬆問題的解有變數不是整數時，把它切成「≤ 下取整」和「≥ 下取整 + 1」兩個子問題。
// - 係數先除以最大公因數再取整（整數解才滿足的切割），單一變數的式子直接變成變數的界。
// 「無解」只在每一個情況、每一個子問題的放鬆問題都無解時才回報，所以不會把有解說成無解；變數有界時子問題有限，一定會停，
// 沒有界時靠預算停下來，回報 unknown。全部用 bigint 和精確有理數，不經過 JS number。
import type { SearchStats } from './proof-probe'
import type { Rational } from './rational'
import { proofProbe } from './proof-probe'
import { addRational, divideRational, floorDivide, floorRational, gcdOf, isIntegerRational, multiplyRational, rational, subtractRational, ZERO } from './rational'

/** 線性式 `Σ 係數 × 變數 + constant`：係數和常數是整數，變數用索引表示，係數是 0 的項不放。 */
export interface Linear {
	readonly terms: ReadonlyMap<number, bigint>
	readonly constant: bigint
}

/** `le` 是「線性式 ≤ 0」，`eq` 是「線性式 = 0」。空的 `and` 是真，空的 `or` 是假。`late` 見 {@link splitLast}。 */
export type LinearFormula
	= | { readonly kind: 'le', readonly linear: Linear }
		| { readonly kind: 'eq', readonly linear: Linear }
		| { readonly kind: 'and', readonly args: readonly LinearFormula[] }
		| { readonly kind: 'or', readonly args: readonly LinearFormula[], readonly late?: true }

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

/**
 * 同一個「或」，但是搜尋時別的「或」都拆完了才拆它：給「不相等就是大於或小於」這種多半不影響結論、一拆就讓情況數相乘的限制用。只影響順序，不影響有沒有解。
 */
export function splitLast(formula: LinearFormula): LinearFormula {
	return formula.kind === 'or' && formula.args.length > 1 ? { ...formula, late: true } : formula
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
 * 和花的時間成正比，所以問題再大，預算用完的時間也差不多）；用界收緊時每看一個係數也算 1。
 */
export interface IntegerBudget {
	readonly nodes: number
	readonly cases: number
	readonly work: number
}

/** 用掉的預算；`capped` 是有一種拆法用完了自己的上限而停下來，預算更多時可能走不同的路，用掉的也不同。 */
export interface UsedBudget extends IntegerBudget {
	readonly capped: boolean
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

/** 還沒拆的「或」；`origin` 是刪掉選項之前的那一個，`id` 是它的編號（{@link Watch}）。 */
type Or = LinearFormula & { readonly kind: 'or', readonly origin: LinearFormula, readonly id: number }
/** 搜尋的一個節點：變數的界、多變數的限制、還沒處理的式子（全部要成立）和還沒拆的 or。 */
interface Node {
	readonly lower: (bigint | undefined)[]
	readonly upper: (bigint | undefined)[]
	/** 多變數的限制，用線性組合的編號查（{@link Watch}）；`active` 是有限制的那幾個，照加進來的順序。 */
	readonly rows: (Row | undefined)[]
	readonly active: number[]
	readonly pending: LinearFormula[]
	readonly ors: Or[]
	/** 界改了、還沒照它收緊的變數。 */
	readonly touched: number[]
	/** 上一層放鬆問題的解：這一層從它附近開始找。只有 `lazy` 的拆法記（{@link SplitStrategy}）。 */
	readonly near?: readonly Rational[]
}

/**
 * 哪些限制和 or 要再看一次：變數的界或線性組合的限制一變，用到它的才標記，收緊時只看標記的。少標只會少收緊（結論變弱），不會說錯。一次搜尋的節點共用一份編號；標記只在處理一個節點時
 * 有意義，開始時清掉。
 */
class Watch {
	/** 線性組合的 `key` → 它的編號；當過限制的才編，節點的 `rows` 才不會很長。`atoms` 是同一個式子不必再用 `key` 查。 */
	private readonly combinations = new Map<string, { id: number | undefined }>()
	private readonly atoms = new Map<NormalAtom, { id: number | undefined }>()
	private numbered = 0
	private readonly items = new Map<LinearFormula, Or>()
	/** 變數 → 用到它的限制、or 的編號。 */
	private readonly rowsOf: number[][] = []
	private readonly orsOf: number[][] = []
	private readonly rowDue: boolean[] = []
	private readonly orDue: boolean[] = []
	/** or 的編號 → 在目前節點的 `ors` 的哪裡；不在或處理掉了是 -1。 */
	readonly at: number[] = []
	/** 標記的編號。 */
	private rows: number[] = []
	private ors: number[] = []

	private combinationOf(atom: NormalAtom): { id: number | undefined } {
		let found = this.atoms.get(atom)
		if (!found) {
			found = this.combinations.get(atom.key) ?? { id: undefined }
			this.combinations.set(atom.key, found)
			this.atoms.set(atom, found)
		}
		return found
	}

	/** 線性組合的編號；沒有當過限制時沒有。 */
	rowOf(atom: NormalAtom): number | undefined {
		return this.combinationOf(atom).id
	}

	/** 線性組合要當限制：還沒有編號時編一個。 */
	place(atom: NormalAtom): number {
		const found = this.combinationOf(atom)
		if (found.id === undefined) {
			found.id = this.numbered++
			for (const [variable] of atom.entries)
				(this.rowsOf[variable] ??= []).push(found.id)
		}
		return found.id
	}

	/** 還沒拆的 or 的編號；同一個式子同一個。 */
	itemOf(formula: LinearFormula & { readonly kind: 'or' }): Or {
		let item = this.items.get(formula)
		if (!item) {
			item = { ...formula, origin: formula, id: this.items.size }
			this.items.set(formula, item)
			this.at.push(-1)
			for (const variable of variablesOf(formula))
				(this.orsOf[variable] ??= []).push(item.id)
		}
		return item
	}

	private markRow(id: number): void {
		if (!this.rowDue[id]) {
			this.rowDue[id] = true
			this.rows.push(id)
		}
	}

	private markOrs(variable: number): void {
		for (const id of this.orsOf[variable] ?? []) {
			if (!this.orDue[id]) {
				this.orDue[id] = true
				this.ors.push(id)
			}
		}
	}

	/** 變數的界改了。 */
	touch(variable: number): void {
		this.rowsOf[variable]?.forEach(id => this.markRow(id))
		this.markOrs(variable)
	}

	/** 線性組合的限制改了：看它自己，和用到它的變數的 or（裡面可能有同一個線性組合）。 */
	restrict(id: number, { entries }: NormalAtom): void {
		this.markRow(id)
		for (const [variable] of entries)
			this.markOrs(variable)
	}

	/** 放進節點的 or 至少看一次；同一個式子已經在裡面時留一個就夠。 */
	add(item: Or, ors: Or[]): void {
		if (this.at[item.id]! >= 0)
			return
		this.at[item.id] = ors.push(item) - 1
		if (!this.orDue[item.id]) {
			this.orDue[item.id] = true
			this.ors.push(item.id)
		}
	}

	/** 取出標記的限制，標記清掉。 */
	takeRows(): readonly number[] {
		const { rows } = this
		this.rows = []
		for (const id of rows)
			this.rowDue[id] = false
		return rows
	}

	/** 取出標記的 or，照在節點裡的順序，標記清掉。 */
	takeOrs(): readonly number[] {
		const { ors } = this
		this.ors = []
		for (const id of ors)
			this.orDue[id] = false
		return ors.sort((a, b) => this.at[a]! - this.at[b]!)
	}

	/** 還有沒有標記的。 */
	get due(): boolean {
		return this.rows.length + this.ors.length > 0
	}

	/** 換成看這個節點。 */
	enter(node: Node): void {
		this.takeRows()
		this.takeOrs()
		this.at.fill(-1)
		for (const [index, item] of node.ors.entries())
			this.at[item.id] = index
		for (const variable of node.touched.splice(0))
			this.touch(variable)
	}
}

/** 從裡面往外算每個 and、or 的值，同一個公式物件只算一次。用明確的堆疊走訪，公式再深也不會用完呼叫堆疊。 */
function fromInside<T>(root: LinearFormula, known: WeakMap<LinearFormula, T>, atomic: (formula: LinearFormula & { kind: 'le' | 'eq' }) => T, combined: (kind: 'and' | 'or', args: readonly T[]) => T): T {
	const stack = [root]
	while (stack.length > 0) {
		const current = stack.at(-1)!
		if (known.has(current)) {
			stack.pop()
		}
		else if (current.kind === 'le' || current.kind === 'eq') {
			known.set(current, atomic(current))
		}
		else {
			const waiting = current.args.filter(arg => !known.has(arg))
			for (const arg of waiting)
				stack.push(arg)
			if (waiting.length === 0)
				known.set(current, combined(current.kind, current.args.map(arg => known.get(arg)!)))
		}
	}
	return known.get(root)!
}

const mentioned = new WeakMap<LinearFormula, ReadonlySet<number>>()
/** 公式用到的變數。 */
function variablesOf(formula: LinearFormula): ReadonlySet<number> {
	return fromInside<ReadonlySet<number>>(formula, mentioned, atom => new Set(atom.linear.terms.keys()), (_, args) => new Set(args.flatMap(arg => [...arg])))
}

class BudgetExceeded extends Error {}

function larger(a: bigint | undefined, b: bigint): bigint {
	return a === undefined || b > a ? b : a
}

function smaller(a: bigint | undefined, b: bigint): bigint {
	return a === undefined || b < a ? b : a
}

/** 一個 `≤ 0` 或 `= 0` 換成「`min ≤ Σ 係數 × 變數 ≤ max`」：係數除以最大公因數，第一個變數的係數是正的。`key` 一樣就是同一個線性組合。 */
interface NormalAtom extends Row {
	readonly key: string
	readonly entries: readonly (readonly [number, bigint])[]
}

// 同一個式子物件只換一次；`false` 是等式的常數除不盡，沒有整數解。
const normals = new WeakMap<LinearFormula, NormalAtom | false>()

function normalize(formula: LinearFormula & { kind: 'le' | 'eq' }): NormalAtom | false {
	const known = normals.get(formula)
	if (known !== undefined)
		return known
	const { kind, linear } = formula
	const divisor = gcdOf(linear.terms.values())
	let result: NormalAtom | false = false
	// 除以最大公因數：Σ (a/g) x ≤ ⌊−c/g⌋。
	if (kind === 'le' || linear.constant % divisor === 0n) {
		let max: bigint | undefined = floorDivide(-linear.constant, divisor)
		let min: bigint | undefined = kind === 'eq' ? max : undefined
		const sorted = [...linear.terms].sort(([a], [b]) => a - b)
		// 第一個變數的係數一律是正的，同一個線性組合才會合併成同一列。
		const flip = sorted[0]![1] < 0n
		const entries = sorted.map(([variable, coefficient]) => [variable, coefficient / (flip ? -divisor : divisor)] as const)
		if (flip)
			[min, max] = [-max, min === undefined ? undefined : -min]
		const key = entries.map(([variable, coefficient]) => `${variable}:${coefficient}`)
			.join(',')
		result = { key, entries, coefficients: new Map(entries), ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) }
	}
	normals.set(formula, result)
	return result
}

/** 把一個 `≤ 0` 或 `= 0` 放進節點；和已有的限制矛盾時回傳 false。 */
function assert(node: Node, formula: LinearFormula & { kind: 'le' | 'eq' }, watch: Watch): boolean {
	const normal = normalize(formula)
	if (normal === false)
		return false
	const { entries, coefficients, min, max } = normal
	if (entries.length === 1) {
		const variable = entries[0]![0]
		const [before, after] = [node.lower[variable], node.upper[variable]]
		if (min !== undefined)
			node.lower[variable] = larger(before, min)
		if (max !== undefined)
			node.upper[variable] = smaller(after, max)
		const [lower, upper] = [node.lower[variable], node.upper[variable]]
		if (lower !== before || upper !== after)
			watch.touch(variable)
		return lower === undefined || upper === undefined || lower <= upper
	}
	const id = watch.place(normal)
	const known = node.rows[id]
	const low = min === undefined ? known?.min : larger(known?.min, min)
	const high = max === undefined ? known?.max : smaller(known?.max, max)
	if (!known)
		node.active.push(id)
	else if (low === known.min && high === known.max)
		return true
	node.rows[id] = { coefficients, ...(low === undefined ? {} : { min: low }), ...(high === undefined ? {} : { max: high }) }
	watch.restrict(id, normal)
	return low === undefined || high === undefined || low <= high
}

/** 把還沒處理的式子全部放進節點：and 攤開，`≤ 0`、`= 0` 變成界或限制，or 留著之後拆。矛盾時回傳 false。 */
function drain(node: Node, watch: Watch): boolean {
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
			if (formula.args.length === 1) {
				node.pending.push(formula.args[0]!)
			}
			else {
				watch.add(watch.itemOf(formula), node.ors)
			}
		}
		else if (formula.linear.terms.size === 0) {
			if (formula.kind === 'le' ? formula.linear.constant > 0n : formula.linear.constant !== 0n)
				return false
		}
		else if (!assert(node, formula, watch)) {
			return false
		}
	}
	return true
}

/** 變數的界之內，`Σ 係數 × 變數` 最小、最大是多少；`openMin`、`openMax` 是那一邊沒有界的項數（有的話 `min`、`max` 只加了有界的項）。 */
function reach(entries: Iterable<readonly [number, bigint]>, node: Node): { min: bigint, max: bigint, openMin: number, openMax: number } {
	const result = { min: 0n, max: 0n, openMin: 0, openMax: 0 }
	for (const [variable, coefficient] of entries) {
		const [low, high] = coefficient > 0n ? [node.lower[variable], node.upper[variable]] : [node.upper[variable], node.lower[variable]]
		if (low === undefined)
			result.openMin++
		else
			result.min += coefficient * low
		if (high === undefined)
			result.openMax++
		else
			result.max += coefficient * high
	}
	return result
}

/** 照節點現在的界和限制，式子一定成立（true）、一定不成立（false），還是看不出來（undefined）。只看得出來時才下結論，不會說錯。 */
function decide(root: LinearFormula, node: Node, watch: Watch, spend: (work: number) => void): boolean | undefined {
	// 深度可能很大，用明確的堆疊。每一層記到目前為止的結果：and 從 true 開始，遇到 false 就停；or 相反。
	const stack: { formula: LinearFormula & { kind: 'and' | 'or' }, next: number, open: boolean }[] = []
	let result: boolean | undefined
	let formula: LinearFormula | undefined = root
	for (;;) {
		if (formula !== undefined) {
			if (formula.kind === 'and' || formula.kind === 'or') {
				stack.push({ formula, next: 0, open: false })
				result = formula.kind === 'and'
			}
			else {
				result = decideAtom(formula, node, watch, spend)
			}
			formula = undefined
		}
		const top = stack.at(-1)
		if (top === undefined)
			return result
		const settled = top.formula.kind === 'or'
		if (top.next > 0 && result === undefined)
			top.open = true
		if ((top.next > 0 && result === settled) || top.next === top.formula.args.length) {
			result = result === settled && top.next > 0 ? settled : top.open ? undefined : !settled
			stack.pop()
			// 外層要看到這個結果：上一層的 next 已經大於 0。
			continue
		}
		formula = top.formula.args[top.next++]
	}
}

function decideAtom(formula: LinearFormula & { kind: 'le' | 'eq' }, node: Node, watch: Watch, spend: (work: number) => void): boolean | undefined {
	if (formula.linear.terms.size === 0)
		return formula.kind === 'le' ? formula.linear.constant <= 0n : formula.linear.constant === 0n
	const normal = normalize(formula)
	if (normal === false)
		return false
	spend(normal.entries.length)
	let low: bigint | undefined
	let high: bigint | undefined
	const [variable, coefficient] = normal.entries[0]!
	if (normal.entries.length === 1 && coefficient === 1n) {
		low = node.lower[variable]
		high = node.upper[variable]
	}
	else {
		const range = reach(normal.entries, node)
		low = range.openMin > 0 ? undefined : range.min
		high = range.openMax > 0 ? undefined : range.max
		// 同一個線性組合已經有限制時，限制也是它的界。
		const id = watch.rowOf(normal)
		const row = id === undefined ? undefined : node.rows[id]
		if (row?.min !== undefined)
			low = larger(low, row.min)
		if (row?.max !== undefined)
			high = smaller(high, row.max)
	}
	if ((normal.max !== undefined && low !== undefined && low > normal.max) || (normal.min !== undefined && high !== undefined && high < normal.min))
		return false
	return (normal.max === undefined || (high !== undefined && high <= normal.max)) && (normal.min === undefined || (low !== undefined && low >= normal.min)) ? true : undefined
}

const likelihoods = new WeakMap<LinearFormula, number>()
/** 粗略估計公式多容易成立：每個式子當成一半，彼此無關。只用來決定先拆哪一個 or，不影響有沒有解。 */
function likelihood(formula: LinearFormula): number {
	return fromInside(formula, likelihoods, () => 0.5, (kind, args) => kind === 'and' ? args.reduce((all, arg) => all * arg, 1) : 1 - args.reduce((none, arg) => none * (1 - arg), 1))
}

/** 收緊最多幾輪：界很寬時（x < y、y < x）每一輪只動 1，不能等它停；停下來不影響對錯，剩下的交給放鬆問題。 */
const PROPAGATION_ROUNDS = 16

/** 用一列限制收緊其他變數的界；矛盾時回傳 false。 */
function tighten(row: Row, node: Node, watch: Watch): boolean {
	const range = reach(row.coefficients, node)
	if ((row.max !== undefined && range.openMin === 0 && range.min > row.max) || (row.min !== undefined && range.openMax === 0 && range.max < row.min))
		return false
	for (const [variable, coefficient] of row.coefficients) {
		const up = coefficient > 0n
		const [low, high] = up ? [node.lower[variable], node.upper[variable]] : [node.upper[variable], node.lower[variable]]
		// 其他項都取最小時，這一項最多是 row.max − 其他；取最大時最少是 row.min − 其他。
		const most = row.max === undefined || range.openMin > (low === undefined ? 1 : 0) ? undefined : row.max - (low === undefined ? range.min : range.min - coefficient * low)
		const least = row.min === undefined || range.openMax > (high === undefined ? 1 : 0) ? undefined : row.min - (high === undefined ? range.max : range.max - coefficient * high)
		const top = up ? most : least
		const bottom = up ? least : most
		if (top !== undefined) {
			const bound = floorDivide(up ? top : -top, up ? coefficient : -coefficient)
			if (node.upper[variable] === undefined || bound < node.upper[variable]) {
				node.upper[variable] = bound
				watch.touch(variable)
			}
		}
		if (bottom !== undefined) {
			const bound = -floorDivide(up ? -bottom : bottom, up ? coefficient : -coefficient)
			if (node.lower[variable] === undefined || bound > node.lower[variable]) {
				node.lower[variable] = bound
				watch.touch(variable)
			}
		}
		// 後面的變數照舊用這一輪開始時的範圍算：只會收得比較鬆，下一輪補上。每個變數都重算整列的話，成本是項數的平方。
		if (node.lower[variable] !== undefined && node.upper[variable] !== undefined && node.lower[variable] > node.upper[variable])
			return false
	}
	return true
}

/**
 * 變數的界和限制互相收緊，直到沒有變化（最多 {@link PROPAGATION_ROUNDS} 輪）：限制收緊變數的界；or 裡一定不成立的選項刪掉，只剩一個就採用，
 * 有一個一定成立就不用拆。矛盾時回傳 false。每一步都只拿掉不可能的情況，不會少掉解。
 */
function propagate(node: Node, watch: Watch, spend: (work: number) => void, blame: (item: Or) => void): boolean {
	watch.enter(node)
	if (!drain(node, watch))
		return false
	for (let round = 0; round < PROPAGATION_ROUNDS && watch.due; round++) {
		for (const id of watch.takeRows()) {
			// 別的節點才有的限制也會標記。
			const row = node.rows[id]
			if (!row)
				continue
			spend(row.coefficients.size)
			if (!tighten(row, node, watch))
				return false
		}
		// or 只剩一個選項時可能再定下別的 or，一路看到沒有標記的。每個 or 只會變少，一定會停。
		for (let ors = watch.takeOrs(); ors.length > 0; ors = watch.takeOrs()) {
			for (const id of ors) {
				const at = watch.at[id]!
				// 別的節點才有的，或已經處理掉的。
				if (at < 0)
					continue
				const item = node.ors[at]!
				const left: LinearFormula[] = []
				let satisfied = false
				for (const option of item.args) {
					const answer = decide(option, node, watch, spend)
					if (answer === true) {
						satisfied = true
						break
					}
					if (answer === undefined)
						left.push(option)
				}
				if (!satisfied && left.length > 1) {
					if (left.length < item.args.length)
						node.ors[at] = { ...item, args: left }
					continue
				}
				watch.at[id] = -1
				if (satisfied)
					continue
				if (left.length === 1)
					node.pending.push(left[0]!)
				if (left.length === 0 || !drain(node, watch)) {
					blame(item)
					return false
				}
			}
		}
	}
	const open = node.ors.filter((item, index) => watch.at[item.id] === index)
	node.ors.splice(0, node.ors.length, ...open)
	return true
}

function within(value: Rational, min: bigint | undefined, max: bigint | undefined): -1 | 0 | 1 {
	if (min !== undefined && value.n < min * value.d)
		return -1
	if (max !== undefined && value.n > max * value.d)
		return 1
	return 0
}

/**
 * 有理數放鬆問題的可行性（Dutertre 和 de Moura 的 general simplex）：每一列是一個基本變數等於非基本變數的線性組合，
 * 每個變數都有界；基本變數超出界時，找一個還能往那個方向動的非基本變數 pivot。基本變數和非基本變數都挑索引最小的
 * （Bland 規則），所以一定會停。可行時回傳原本的變數的值，不可行時回傳 undefined。
 */
function relaxation(node: Node, spend: (work: number) => void, stats?: SearchStats): readonly Rational[] | undefined {
	const count = node.lower.length
	const rows = node.active.map(id => node.rows[id]!)
	const lower = [...node.lower, ...rows.map(row => row.min)]
	const upper = [...node.upper, ...rows.map(row => row.max)]
	// 非基本變數先放在界上（沒有界時是 0），基本變數的值由它們算出。記了上一層的解時，改放在它取整數、再移進現在的界裡的地方：多出來的限制通常只差一點，不用從頭 pivot。
	const value: Rational[] = node.lower.map((min, index) => {
		const max = node.upper[index]
		const near = node.near && floorRational(node.near[index]!)
		return rational(near === undefined ? min ?? max ?? 0n : min !== undefined && near < min ? min : max !== undefined && near > max ? max : near)
	})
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
			// 一開始的值都是整數。
			total += coefficient * value[variable]!.n
		}
		tableau.set(count + index, coefficients)
		value.push(rational(total))
		check(count + index)
		spend(coefficients.size)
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

/** 式子在一組值上是不是全部成立。 */
function holdAt(roots: readonly LinearFormula[], model: readonly bigint[], watch: Watch, spend: (work: number) => void): boolean {
	const point: Node = { lower: [...model], upper: [...model], rows: [], active: [], pending: [], ors: [], touched: [] }
	return roots.every(root => decide(root, point, watch, spend) === true)
}

function child(node: Node, near: readonly Rational[] | undefined, pending: readonly LinearFormula[], ors: Node['ors'], touched: readonly number[] = []): Node {
	return { ...(near ? { near } : {}), lower: [...node.lower], upper: [...node.upper], rows: [...node.rows], active: [...node.active], pending: [...pending], ors: [...ors], touched: [...touched] }
}

/** 式子在一個點上成不成立；點可以不是整數。公式的深度可能很大，用明確的堆疊走訪。 */
function satisfiedAt(root: LinearFormula, point: readonly Rational[], spend: (work: number) => void): boolean {
	/** 走到一半的 and、or 和下一個要看的參數。 */
	const stack: { readonly formula: LinearFormula & { kind: 'and' | 'or' }, next: number }[] = []
	let formula = root
	for (;;) {
		let answer: boolean
		if (formula.kind === 'and' || formula.kind === 'or') {
			if (formula.args.length > 0) {
				stack.push({ formula, next: 1 })
				formula = formula.args[0]!
				continue
			}
			answer = formula.kind === 'and'
		}
		else {
			spend(formula.linear.terms.size)
			let total = rational(formula.linear.constant)
			for (const [variable, coefficient] of formula.linear.terms)
				total = addRational(total, multiplyRational(rational(coefficient), point[variable]!))
			answer = formula.kind === 'le' ? total.n <= 0n : total.n === 0n
		}
		// 答案定了上一層就往上；還沒定就看下一個參數。
		for (;;) {
			const top = stack.at(-1)
			if (!top)
				return answer
			if (answer === (top.formula.kind === 'and') && top.next < top.formula.args.length) {
				formula = top.formula.args[top.next++]!
				break
			}
			stack.pop()
		}
	}
}

/**
 * 一種拆法。平常選項最少的 or 先拆，一樣少時照寫的順序，`cases` 算每次拆出幾個選項。
 *
 * - `focused`：試後面的選項時記下前面的都不成立，同樣的情況不會找第二次；最不容易成立、最常造成矛盾的 or 先拆；`cases` 只算沒有馬上矛盾的。同一個條件出現在很多個 or 裡的公式（巢狀的量詞）情況少很多。
 * - `lazy`：只拆放鬆問題的解還不滿足的 or。和矛盾無關的 or 多半已經滿足，不會每一個都拆開。放鬆問題從上一層的解開始找，pivot 少很多；沒有開時每次從界上開始，找到的解比較小：文字用編號表示，編號小的
 *   才換得回符合樣式的文字，候選的反例比較容易確認。
 */
export interface SplitStrategy {
	readonly focused: boolean
	readonly lazy: boolean
}

export const PLAIN: SplitStrategy = { focused: false, lazy: false }
export const FOCUSED: SplitStrategy = { focused: true, lazy: false }
export const LAZY: SplitStrategy = { focused: true, lazy: true }

/** 第一種拆法第一輪做到累計多少工作量；之後每一輪加倍。小的問題在這一輪做完，輪不到第二種。 */
const FIRST_TURN = 4_000
/** 第二種拆法的工作量是第一種的幾分之一：它不是很快做完，就是和第一種一樣要找很多種情況；原本靠第一種做得完的，預算幾乎都留給它。 */
const SECOND_SHARE = 16

/**
 * 找一組整數解讓公式成立。`variables` 是每個變數的上下界（沒有寫的一邊沒有界），公式裡的變數索引要在這個範圍裡。
 * 回傳 `sat` 和一組解、`unsat`，或預算用完時的 `unknown`。同樣的輸入一定得到同樣的結果。`used` 收到用掉的預算（好幾個問題共用一份預算時用）。
 *
 * 先拆哪一個 or 決定要找幾種情況，沒有一種拆法對所有的公式都好，所以兩種輪流做，先有答案的算數。第一種由 `focused` 決定（{@link SplitStrategy}），第二種兩個都開。
 */
export function solveIntegerFormula(variables: readonly IntegerVariable[], formula: LinearFormula, budget: IntegerBudget, used?: (budget: UsedBudget) => void, focused = false): IntegerResult {
	return solveInTurns(variables, formula, budget, [focused ? FOCUSED : PLAIN, LAZY], FIRST_TURN, used)
}

/**
 * 幾種拆法輪流做，先有答案的算數；每一種的答案都是對的，差別只在做不做得完。輪流照工作量算，不看時間。`work` 是全部合計的上限；`nodes` 和 `cases` 每一種各算各的，`used` 收到最多的那一種。
 * 除了 {@link solveIntegerFormula}，測試也用它把每一種拆法分開對照。
 */
export function solveInTurns(variables: readonly IntegerVariable[], formula: LinearFormula, budget: IntegerBudget, strategies: readonly SplitStrategy[], first: number, used?: (budget: UsedBudget) => void): IntegerResult {
	const total = { work: 0 }
	const running = strategies.map((strategy, index) => {
		const spent = { nodes: 0, cases: 0, work: 0 }
		return { spent, share: index === 0 ? 1 : SECOND_SHARE, steps: search(variables, formula, budget, spent, total, strategy), stopped: false }
	})
	let result: IntegerResult = { status: 'unknown' }
	let capped = false
	for (let turn = first; result.status === 'unknown' && total.work <= budget.work && running.some(item => !item.stopped); turn *= 2) {
		for (const item of running) {
			// 一次至少看完一個節點，超出的算在累計裡，之後的輪次就少做。
			while (result.status === 'unknown' && !item.stopped && item.spent.work < turn / item.share) {
				const step = item.steps.next()
				if (step.done) {
					item.stopped = true
					result = step.value
					capped ||= result.status === 'unknown'
				}
			}
		}
	}
	for (const { steps } of running)
		steps.return({ status: 'unknown' })
	used?.({ nodes: Math.max(...running.map(item => item.spent.nodes)), cases: Math.max(...running.map(item => item.spent.cases)), work: total.work, capped })
	return result
}

/** 一種拆法從頭找到尾；每看完一個節點停一次，可以接著做。 */
function* search(variables: readonly IntegerVariable[], formula: LinearFormula, budget: IntegerBudget, spent: { nodes: number, cases: number, work: number }, total: { work: number }, { focused, lazy }: SplitStrategy): Generator<void, IntegerResult> {
	const spend = (amount: number): void => {
		spent.work += amount
		total.work += amount
		if (total.work > budget.work)
			throw new BudgetExceeded()
	}
	const stats: SearchStats | undefined = proofProbe.current && { ...spent, variables: variables.length, rows: 0, splits: 0, branches: 0, pivots: 0, simplex: 0, largest: 0n }
	const stack: Node[] = [{ lower: variables.map(variable => variable.min), upper: variables.map(variable => variable.max), rows: [], active: [], pending: [formula], ors: [], touched: [] }]
	const watch = new Watch()
	if (variables.some(variable => variable.min !== undefined && variable.max !== undefined && variable.min > variable.max))
		return { status: 'unsat' }
	const tried = (options: number): void => {
		spent.cases += options
		if (spent.cases > budget.cases)
			throw new BudgetExceeded()
	}
	/** 每個 or 造成幾次矛盾。 */
	const blamed = new Map<LinearFormula, number>()
	const blame = (item: Or): void => {
		if (!focused)
			return
		blamed.set(item.origin, (blamed.get(item.origin) ?? 0) + 1)
	}
	const weight = (item: Or): number => (blamed.get(item.origin) ?? 0) + 1
	try {
		while (stack.length > 0) {
			const node = stack.pop()!
			if (!propagate(node, watch, spend, blame)) {
				yield
				continue
			}
			if (++spent.nodes > budget.nodes)
				throw new BudgetExceeded()
			// 一試就矛盾的選項很便宜，已經算在 work 裡。
			if (focused)
				tried(1)
			const before = spent.work
			const relaxed = proofProbe.current?.start('relax')
			const solution = relaxation(node, spend, stats)
			relaxed?.()
			if (stats) {
				stats.simplex += spent.work - before
				stats.rows = Math.max(stats.rows, node.active.length)
			}
			if (!solution) {
				yield
				continue
			}
			const near = lazy ? solution : undefined
			const fractional = solution.findIndex(value => !isIntegerRational(value))
			const model = fractional < 0 ? solution.map(value => value.n) : undefined
			if (node.ors.length > 0) {
				// 還沒拆的 or 剛好都成立時，這組值就是解。
				if (model && holdAt(node.ors, model, watch, spend))
					return { status: 'sat', model }
				// 標了 `late` 的排在最後。解剛好滿足每一個 or 但不是整數時，從全部的裡面挑。
				const open = lazy ? node.ors.map(item => !satisfiedAt(item, solution, spend)) : []
				const some = open.includes(true)
				let fewest = some ? open.indexOf(true) : 0
				for (const [index, item] of node.ors.entries()) {
					if (some && !open[index])
						continue
					const best = node.ors[fewest]!
					if (!focused ? item.args.length < best.args.length : item.late === best.late ? likelihood(item) * weight(best) <= likelihood(best) * weight(item) : best.late)
						fewest = index
				}
				const chosen = node.ors[fewest]!
				const rest = node.ors.filter((_, index) => index !== fewest)
				if (stats)
					stats.splits++
				if (!focused)
					tried(chosen.args.length)
				// 後放的先處理：倒著放，情況照寫的順序試。
				for (const [index, option] of [...chosen.args.entries()].reverse()) {
					stack.push(child(node, near, focused
						? [option, ...chosen.args.slice(0, index)
								.map(negate)]
						: [option], rest))
				}
				yield
				continue
			}
			if (model)
				return { status: 'sat', model }
			if (stats)
				stats.branches++
			const floor = floorRational(solution[fractional]!)
			const above = child(node, near, [], [], [fractional])
			above.lower[fractional] = floor + 1n
			const below = child(node, near, [], [], [fractional])
			below.upper[fractional] = floor
			stack.push(above, below)
			yield
		}
	}
	catch (error) {
		if (error instanceof BudgetExceeded) {
			if (stats)
				stats.exhausted = spent.nodes > budget.nodes ? 'nodes' : spent.cases > budget.cases ? 'cases' : 'work'
			return { status: 'unknown' }
		}
		throw error
	}
	finally {
		if (stats)
			proofProbe.current?.searched(Object.assign(stats, spent))
	}
	return { status: 'unsat' }
}

/** 變數的界之內，這個線性式最小、最大是多少；沒有界的那一邊是 undefined。 */
export function extent(linear: Linear, boundsOf: (variable: number) => IntegerVariable): { readonly min: bigint | undefined, readonly max: bigint | undefined } {
	let min: bigint | undefined = linear.constant
	let max: bigint | undefined = linear.constant
	for (const [variable, coefficient] of linear.terms) {
		const bounds = boundsOf(variable)
		const [low, high] = coefficient > 0n ? [bounds.min, bounds.max] : [bounds.max, bounds.min]
		min = min === undefined || low === undefined ? undefined : min + coefficient * low
		max = max === undefined || high === undefined ? undefined : max + coefficient * high
	}
	return { min, max }
}

/**
 * 有些變數的值已經知道（`known`：變數的編號到值）時，公式有沒有解。輔助變數大多由已知的變數一路算得出來，所以先反覆代入：由界就看得出真假的式子換成常數，只剩
 * 一個變數的等式和不等式收緊那個變數的界，界收到一個值就是知道了。沒有新的變化時，剩下的交給 {@link solveInTurns}，`used` 收到它用掉的預算。
 */
export function satisfiableWith(variables: readonly IntegerVariable[], formula: LinearFormula, known: ReadonlyMap<number, bigint>, budget: IntegerBudget, used?: (budget: UsedBudget) => void): IntegerResult['status'] {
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
			const { min, max } = extent(current.linear, variable => ({ min: lower[variable], max: upper[variable] }))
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
			const node: Node = { lower: [lower[variable]], upper: [upper[variable]], rows: [], active: [], pending: [], ors: [], touched: [] }
			if (!assert(node, { kind: item.kind, linear: { terms: new Map([[0, coefficient]]), constant: item.linear.constant } }, new Watch()))
				return 'unsat'
			changed ||= node.lower[0] !== lower[variable] || node.upper[0] !== upper[variable]
			lower[variable] = node.lower[0]
			upper[variable] = node.upper[0]
		}
	}
	const bounds = lower.map((min, index): IntegerVariable => ({ ...(min === undefined ? {} : { min }), ...(upper[index] === undefined ? {} : { max: upper[index] }) }))
	// 已知的定下來之後多半有解，沒定下來的 or 只要有一個選項成立就好：先用只拆不滿足的。
	return solveInTurns(bounds, rest, budget, [LAZY, PLAIN], FIRST_TURN, used).status
}
