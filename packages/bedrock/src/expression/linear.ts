// 把運算式翻成整數線性公式（D345 第 2、3 點）。十進位乘上 10^scale 變成整數；每個名詞是一個整數變數，上下界來自型別的範圍。
// 在片段裡的有：加、減、乘以常數、除以常數加捨入、round、min、max、比較、if、有 `maxItems` 的 list 上的 sum 和 where。
// 變數相乘、除以變數和沒有 `maxItems` 的 list 不在片段裡，丟 `Unsupported`。
//
// 每個運算式翻成兩樣東西：
// - 值：數值是「整數線性式 / 10^scale」，boolean 是成立的條件，enum 是每個值成立的條件。
// - `ok`：求值成功的條件，照求值器的順序（`if` 只算選到的那一支，`all`、`any`、`in` 會短路；引用的公式超出宣告的範圍、
//   除以 0 是失敗）。
// 捨入、min、max、if 和 sum 的每一筆用輔助變數表示，輔助變數的定義放在 `constraints`。定義對每一組輸入都有解（即使求值會
// 失敗），所以不會排除任何輸入；輔助變數的上下界來自 `raw` 的區間分析。
import type { IntegerVariable, Linear, LinearFormula } from '../core/linear-integer'
import type { SourcePath } from '../core/types'
import type { CompiledExpression } from './definition'
import type { NumberRange, RangeAnalysis } from './ranges'
import type { ExpressionInputs, ExpressionNode, ExpressionPredicate, ExpressionRoundingMode, ExpressionScalarType } from './types'
import { canonicalDecimal, ceilUnits, floorUnits, fromUnits } from '../core/lattice'
import { addLinear, allOf, anyOf, conjunction, constantLinear, disjunction, equalTo, FALSE, isFalse, isTrue, lessOrEqual, lessThan, negate, scaleLinear, TRUE, variableLinear } from '../core/linear-integer'
import { ceilDivide, floorDivide, gcdOf } from '../core/rational'
import { divide, exact } from './arithmetic'

export type UnsupportedReason = 'nonlinear' | 'unbounded-list' | 'budget'

/** 翻不出來：`reason` 是原因，`path` 是定義裡的位置。 */
export class Unsupported extends Error {
	constructor(readonly reason: UnsupportedReason, readonly path: SourcePath, message: string) {
		super(message)
	}
}

type Fields = Readonly<Record<string, ExpressionScalarType>>
interface NumberSymbol { readonly kind: 'number', readonly linear: Linear, readonly scale: number }
interface TruthSymbol { readonly kind: 'boolean', readonly truth: LinearFormula }
interface EnumSymbol { readonly kind: 'enum', readonly cases: readonly { readonly when: LinearFormula, readonly value: string }[] }
type Symbolic = NumberSymbol | TruthSymbol | EnumSymbol
interface Encoded<T = Symbolic> { readonly value: T, readonly ok: LinearFormula }
/** `sum` 裡的一筆：欄位的型別和變數。 */
interface Slot { readonly fields: Fields, readonly variables: Readonly<Record<string, number>> }

export interface EncodedFormula {
	readonly value: Symbolic
	/** 運算式本身求值成功。 */
	readonly bodyOk: LinearFormula
	/** 值在宣告的範圍裡。 */
	readonly inRange: LinearFormula
	/** 公式求值成功：運算式成功，而且值在宣告的範圍裡。 */
	readonly ok: LinearFormula
}
export interface EncodedPredicate {
	readonly truth: LinearFormula
	readonly ok: LinearFormula
}

export interface Encoding {
	readonly variables: readonly IntegerVariable[]
	/** 輔助變數的定義和 list 的筆數編碼；每一條都要成立。 */
	readonly constraints: readonly LinearFormula[]
	readonly formulas: ReadonlyMap<string, EncodedFormula>
	readonly predicates: ReadonlyMap<string, EncodedPredicate>
	/** 把一組解換回名詞的輸入；數值寫成正規的十進位字串（D369）。 */
	readonly inputs: (model: readonly bigint[]) => ExpressionInputs
}

const TEN = 10n

function scaleOf(type: ExpressionScalarType): number {
	return type.type === 'integer' || type.type === 'boolean' || type.type === 'enum' ? 0 : type.scale
}

function aligned(a: NumberSymbol, b: NumberSymbol): [Linear, Linear, number] {
	const scale = Math.max(a.scale, b.scale)
	return [scaleLinear(a.linear, TEN ** BigInt(scale - a.scale)), scaleLinear(b.linear, TEN ** BigInt(scale - b.scale)), scale]
}

function within(linear: Linear, min: bigint, max: bigint): LinearFormula {
	return allOf(lessOrEqual(constantLinear(min), linear), lessOrEqual(linear, constantLinear(max)))
}

function same(a: Symbolic, b: Symbolic): LinearFormula {
	if (a.kind === 'number') {
		const [x, y] = aligned(a, b as NumberSymbol)
		return equalTo(x, y)
	}
	if (a.kind === 'boolean') {
		const other = (b as TruthSymbol).truth
		return anyOf(allOf(a.truth, other), allOf(negate(a.truth), negate(other)))
	}
	return disjunction(a.cases.flatMap(x => (b as EnumSymbol).cases.filter(y => x.value === y.value)
		.map(y => allOf(x.when, y.when))))
}

function different(a: Symbolic, b: Symbolic): LinearFormula {
	if (a.kind === 'number')
		return negate(same(a, b))
	if (a.kind === 'boolean') {
		const other = (b as TruthSymbol).truth
		return anyOf(allOf(a.truth, negate(other)), allOf(negate(a.truth), other))
	}
	return disjunction(a.cases.flatMap(x => (b as EnumSymbol).cases.filter(y => x.value !== y.value)
		.map(y => allOf(x.when, y.when))))
}

/** 條件成立時是 `then`、不成立時是 `otherwise`；兩邊相同時就是它，不留下「c 或非 c」。 */
function choose(condition: LinearFormula, then: LinearFormula, otherwise: LinearFormula): LinearFormula {
	if ((isTrue(then) && isTrue(otherwise)) || (isFalse(then) && isFalse(otherwise)))
		return then
	return anyOf(allOf(condition, then), allOf(negate(condition), otherwise))
}

/**
 * 把 `targets` 列的公式和 Predicate、連同它們依賴的定義翻成整數線性公式。`raw` 是 `raw` 模式的區間分析；`maxVariables` 是
 * 變數（名詞、list 的每一筆和輔助變數）的上限，超過時丟 `Unsupported('budget')`。
 */
export function encodeExpression(compiled: CompiledExpression, raw: RangeAnalysis, targets: { readonly formulas: readonly string[], readonly predicates: readonly string[] }, maxVariables: number): Encoding {
	const { definition, dependencies } = compiled
	const variables: IntegerVariable[] = []
	const constraints: LinearFormula[] = []
	const formulas = new Map<string, EncodedFormula>()
	const predicates = new Map<string, EncodedPredicate>()
	const scalars = new Map<string, { readonly type: ExpressionScalarType, readonly variable: number }>()
	const lists = new Map<string, { readonly fields: Fields, readonly slots: readonly { readonly present: number, readonly variables: Readonly<Record<string, number>> }[] }>()

	function fresh(bounds: IntegerVariable, path: SourcePath): number {
		if (variables.length >= maxVariables)
			throw new Unsupported('budget', path, `The proof needs more than ${maxVariables} variables`)
		variables.push(bounds)
		return variables.length - 1
	}

	function scalarVariable(type: ExpressionScalarType, path: SourcePath): number {
		if (type.type === 'boolean')
			return fresh({ min: 0n, max: 1n }, path)
		if (type.type === 'enum')
			return fresh({ min: 0n, max: BigInt(type.values.length - 1) }, path)
		const scale = scaleOf(type)
		return fresh({
			...(type.min === undefined ? {} : { min: ceilUnits(type.min, scale) }),
			...(type.max === undefined ? {} : { max: floorUnits(type.max, scale) }),
		}, path)
	}

	function symbolOf(type: ExpressionScalarType, variable: number): Symbolic {
		const linear = variableLinear(variable)
		if (type.type === 'boolean')
			return { kind: 'boolean', truth: lessOrEqual(constantLinear(1n), linear) }
		if (type.type === 'enum')
			return { kind: 'enum', cases: type.values.map((value, index) => ({ when: equalTo(linear, constantLinear(BigInt(index))), value })) }
		return { kind: 'number', linear, scale: scaleOf(type) }
	}

	/** 輔助變數的上下界：這個運算式在 `raw` 分析裡的值域，換成 scale 的整數單位。 */
	function boundsOf(node: ExpressionNode, slot: Slot | undefined, scale: number): IntegerVariable {
		const range = raw.node(node, slot?.fields) as NumberRange
		const units = (value: { n: bigint, scale: number }, round: (n: bigint, d: bigint) => bigint): bigint =>
			scale >= value.scale ? value.n * TEN ** BigInt(scale - value.scale) : round(value.n, TEN ** BigInt(value.scale - scale))
		return {
			...(range.lower ? { min: units(range.lower, ceilDivide) } : {}),
			...(range.upper ? { max: units(range.upper, floorDivide) } : {}),
		}
	}

	/** `numerator / denominator` 照 mode 捨入成整數（`denominator` 是正的）；除不盡時用一個輔助變數表示商。 */
	function rounded(numerator: Linear, denominator: bigint, mode: ExpressionRoundingMode, bounds: IntegerVariable, path: SourcePath): Linear {
		const common = gcdOf([denominator, numerator.constant, ...numerator.terms.values()])
		const n = { terms: new Map([...numerator.terms].map(([variable, coefficient]) => [variable, coefficient / common] as const)), constant: numerator.constant / common }
		const d = denominator / common
		if (d === 1n)
			return n
		if (n.terms.size === 0)
			return constantLinear(divide({ n: n.constant, scale: 0 }, { n: d, scale: 0 }, 0, mode).n)
		const quotient = variableLinear(fresh(bounds, path))
		// 餘數 e = n − d × 商。往下取整是 0 ≤ e ≤ d − 1，往上取整是 −(d − 1) ≤ e ≤ 0。
		const remainder = addLinear(n, quotient, -d)
		const floor = within(remainder, 0n, d - 1n)
		const ceiling = within(remainder, 1n - d, 0n)
		const negative = lessOrEqual(n, constantLinear(-1n))
		const twice = scaleLinear(remainder, 2n)
		switch (mode) {
			case 'floor':
				constraints.push(floor)
				break
			case 'ceiling':
				constraints.push(ceiling)
				break
			case 'down':
				constraints.push(anyOf(allOf(negate(negative), floor), allOf(negative, ceiling)))
				break
			case 'up':
				constraints.push(anyOf(allOf(negate(negative), ceiling), allOf(negative, floor)))
				break
			case 'half-up':
				// 離商最近的整數，剛好一半時往遠離 0 的方向：非負時 −d ≤ 2e ≤ d − 1，負的時候 −d + 1 ≤ 2e ≤ d。
				constraints.push(anyOf(allOf(negate(negative), within(twice, -d, d - 1n)), allOf(negative, within(twice, 1n - d, d))))
				break
			case 'half-even': {
				// 剛好一半（2e = ±d）時商要是偶數；d 是奇數時不會剛好一半。
				const options = [within(twice, 1n - d, d - 1n)]
				if (d % 2n === 0n) {
					const half = variableLinear(fresh({
						...(bounds.min === undefined ? {} : { min: floorDivide(bounds.min, 2n) }),
						...(bounds.max === undefined ? {} : { max: ceilDivide(bounds.max, 2n) }),
					}, path))
					const even = equalTo(quotient, scaleLinear(half, 2n))
					options.push(allOf(equalTo(twice, constantLinear(-d)), even), allOf(equalTo(twice, constantLinear(d)), even))
				}
				constraints.push(disjunction(options))
				break
			}
		}
		return quotient
	}

	function numberOf(node: ExpressionNode, path: SourcePath, slot: Slot | undefined): Encoded<NumberSymbol> {
		return encodeNode(node, path, slot) as Encoded<NumberSymbol>
	}

	function encodeNode(node: ExpressionNode, path: SourcePath, slot: Slot | undefined): Encoded {
		if ('literal' in node) {
			const literal = node.literal
			if (literal.type === 'boolean')
				return { value: { kind: 'boolean', truth: literal.value ? TRUE : FALSE }, ok: TRUE }
			if (literal.type === 'enum')
				return { value: { kind: 'enum', cases: [{ when: TRUE, value: literal.value }] }, ok: TRUE }
			const value = exact(literal.value)
			return { value: { kind: 'number', linear: constantLinear(value.n), scale: value.scale }, ok: TRUE }
		}
		if ('noun' in node) {
			const noun = scalars.get(node.noun)!
			return { value: symbolOf(noun.type, noun.variable), ok: TRUE }
		}
		if ('formula' in node) {
			const formula = formulas.get(node.formula)!
			return { value: formula.value, ok: formula.ok }
		}
		if ('field' in node)
			return { value: symbolOf(slot!.fields[node.field]!, slot!.variables[node.field]!), ok: TRUE }
		switch (node.op) {
			case 'add':
			case 'sub': {
				const a = numberOf(node.args[0], [...path, 'args', 0], slot)
				const b = numberOf(node.args[1], [...path, 'args', 1], slot)
				const [x, y, scale] = aligned(a.value, b.value)
				return { value: { kind: 'number', linear: addLinear(x, y, node.op === 'add' ? 1n : -1n), scale }, ok: allOf(a.ok, b.ok) }
			}
			case 'mul': {
				const a = numberOf(node.args[0], [...path, 'args', 0], slot)
				const b = numberOf(node.args[1], [...path, 'args', 1], slot)
				const [constant, other] = a.value.linear.terms.size === 0 ? [a.value, b.value] : [b.value, a.value]
				if (constant.linear.terms.size > 0)
					throw new Unsupported('nonlinear', path, 'Multiplying two operands that both depend on inputs is outside the linear fragment')
				const product = scaleLinear(other.linear, constant.linear.constant)
				const scale = a.value.scale + b.value.scale
				const ok = allOf(a.ok, b.ok)
				if (node.scale === undefined)
					return { value: { kind: 'number', linear: product, scale }, ok }
				if (node.scale >= scale)
					return { value: { kind: 'number', linear: scaleLinear(product, TEN ** BigInt(node.scale - scale)), scale: node.scale }, ok }
				return { value: { kind: 'number', linear: rounded(product, TEN ** BigInt(scale - node.scale), node.rounding!, boundsOf(node, slot, node.scale), path), scale: node.scale }, ok }
			}
			case 'div': {
				const a = numberOf(node.args[0], [...path, 'args', 0], slot)
				const b = numberOf(node.args[1], [...path, 'args', 1], slot)
				if (b.value.linear.terms.size > 0)
					throw new Unsupported('nonlinear', path, 'Dividing by an operand that depends on inputs is outside the linear fragment')
				const scale = node.scale!
				const divisor = b.value.linear.constant
				if (divisor === 0n)
					return { value: { kind: 'number', linear: constantLinear(0n), scale }, ok: FALSE }
				// (a / 10^sa) / (b / 10^sb) 在 scale 的整數單位是 a × 10^(sb + scale) / (b × 10^sa)；除數是負的時候上下一起變號。
				const direction = divisor < 0n ? -1n : 1n
				const numerator = scaleLinear(a.value.linear, direction * TEN ** BigInt(b.value.scale + scale))
				const denominator = direction * divisor * TEN ** BigInt(a.value.scale)
				return { value: { kind: 'number', linear: rounded(numerator, denominator, node.rounding!, boundsOf(node, slot, scale), path), scale }, ok: allOf(a.ok, b.ok) }
			}
			case 'round': {
				const a = numberOf(node.arg, [...path, 'arg'], slot)
				const linear = node.scale >= a.value.scale
					? scaleLinear(a.value.linear, TEN ** BigInt(node.scale - a.value.scale))
					: rounded(a.value.linear, TEN ** BigInt(a.value.scale - node.scale), node.rounding, boundsOf(node, slot, node.scale), path)
				return { value: { kind: 'number', linear, scale: node.scale }, ok: a.ok }
			}
			case 'min':
			case 'max': {
				const args = node.args.map((arg, index) => numberOf(arg, [...path, 'args', index], slot))
				const scale = Math.max(...args.map(arg => arg.value.scale))
				const linears = args.map(arg => scaleLinear(arg.value.linear, TEN ** BigInt(scale - arg.value.scale)))
				const ok = conjunction(args.map(arg => arg.ok))
				if (linears.length === 1)
					return { value: { kind: 'number', linear: linears[0]!, scale }, ok }
				// 每一個都不隨輸入改變時直接算出來，結果還是常數，外面的乘、除才留在片段裡。
				if (linears.every(linear => linear.terms.size === 0)) {
					const constants = linears.map(linear => linear.constant)
					const pick = constants.reduce((a, b) => (node.op === 'min' ? b < a : b > a) ? b : a)
					return { value: { kind: 'number', linear: constantLinear(pick), scale }, ok }
				}
				// 結果不超過（min）或不小於（max）每一個，而且等於其中一個。
				const result = variableLinear(fresh(boundsOf(node, slot, scale), path))
				constraints.push(conjunction(linears.map(linear => node.op === 'min' ? lessOrEqual(result, linear) : lessOrEqual(linear, result))))
				constraints.push(disjunction(linears.map(linear => equalTo(result, linear))))
				return { value: { kind: 'number', linear: result, scale }, ok }
			}
			case 'if': {
				const condition = encodePredicate(node.condition, [...path, 'condition'], slot)
				const then = encodeNode(node.then, [...path, 'then'], slot)
				const otherwise = encodeNode(node.else, [...path, 'else'], slot)
				const ok = allOf(condition.ok, choose(condition.truth, then.ok, otherwise.ok))
				if (isTrue(condition.truth) || isFalse(condition.truth))
					return { value: (isTrue(condition.truth) ? then : otherwise).value, ok }
				if (then.value.kind === 'boolean')
					return { value: { kind: 'boolean', truth: choose(condition.truth, then.value.truth, (otherwise.value as TruthSymbol).truth) }, ok }
				if (then.value.kind === 'enum') {
					// 同一個值的條件合在一起，值的個數不會超過 enum 的值。
					const cases = new Map<string, LinearFormula[]>()
					const branches = [[condition.truth, then.value], [negate(condition.truth), otherwise.value as EnumSymbol]] as const
					for (const [guard, branch] of branches) {
						for (const { when, value } of branch.cases)
							cases.set(value, [...(cases.get(value) ?? []), allOf(guard, when)])
					}
					return { value: { kind: 'enum', cases: [...cases].map(([value, options]) => ({ when: disjunction(options), value })) }, ok }
				}
				const [x, y, scale] = aligned(then.value, otherwise.value as NumberSymbol)
				const result = variableLinear(fresh(boundsOf(node, slot, scale), path))
				constraints.push(anyOf(allOf(condition.truth, equalTo(result, x)), allOf(negate(condition.truth), equalTo(result, y))))
				return { value: { kind: 'number', linear: result, scale }, ok }
			}
			case 'sum': {
				const list = lists.get(node.list)!
				let total = constantLinear(0n)
				let scale = 0
				const oks: LinearFormula[] = []
				for (const entry of list.slots) {
					const item: Slot = { fields: list.fields, variables: entry.variables }
					const present = lessOrEqual(constantLinear(1n), variableLinear(entry.present))
					const where = node.where ? encodePredicate(node.where, [...path, 'where'], item) : { truth: TRUE, ok: TRUE }
					const of = numberOf(node.of, [...path, 'of'], item)
					scale = of.value.scale
					// 沒有這一筆時不求值；有的時候先求 where，成立才求 of。
					oks.push(anyOf(negate(present), allOf(where.ok, anyOf(negate(where.truth), of.ok))))
					// counted 是 0 或 1：這一筆存在而且 where 成立。
					let counted = variableLinear(entry.present)
					if (!isTrue(where.truth)) {
						counted = variableLinear(fresh({ min: 0n, max: 1n }, path))
						const included = lessOrEqual(constantLinear(1n), counted)
						constraints.push(anyOf(allOf(included, present, where.truth), allOf(negate(included), anyOf(negate(present), negate(where.truth)))))
					}
					const value = of.value.linear
					if (value.terms.size === 0) {
						total = addLinear(total, counted, value.constant)
						continue
					}
					// 這一筆貢獻的值 term：counted 是 1 時等於 value，是 0 時等於 0。value 的上下界都有限時寫成線性的不等式，
					// 放鬆問題就能直接用；否則拆成兩種情況。
					const { min, max } = boundsOf(node.of, item, scale)
					const zero = constantLinear(0n)
					const term = variableLinear(fresh({
						...(min === undefined ? {} : { min: min < 0n ? min : 0n }),
						...(max === undefined ? {} : { max: max > 0n ? max : 0n }),
					}, path))
					if (min === undefined || max === undefined) {
						const included = lessOrEqual(constantLinear(1n), counted)
						constraints.push(anyOf(allOf(included, equalTo(term, value)), allOf(negate(included), equalTo(term, zero))))
					}
					else {
						constraints.push(allOf(
							lessOrEqual(scaleLinear(counted, min), term),
							lessOrEqual(term, scaleLinear(counted, max)),
							// value − max × (1 − counted) ≤ term ≤ value − min × (1 − counted)
							lessOrEqual(addLinear(addLinear(value, constantLinear(-max)), counted, max), term),
							lessOrEqual(term, addLinear(addLinear(value, constantLinear(-min)), counted, min)),
						))
					}
					total = addLinear(total, term)
				}
				return { value: { kind: 'number', linear: total, scale }, ok: conjunction(oks) }
			}
		}
	}

	function encodePredicate(predicate: ExpressionPredicate, path: SourcePath, slot: Slot | undefined): EncodedPredicate {
		if ('predicate' in predicate)
			return predicates.get(predicate.predicate)!
		switch (predicate.op) {
			case 'all':
			case 'any': {
				const args = predicate.args.map((arg, index) => encodePredicate(arg, [...path, 'args', index], slot))
				// 短路：`all` 前面的不成立、`any` 前面的成立時，後面的不求值。
				const ok = args.reduceRight((rest, arg) => allOf(arg.ok, anyOf(predicate.op === 'all' ? negate(arg.truth) : arg.truth, rest)), TRUE)
				const truths = args.map(arg => arg.truth)
				return { truth: predicate.op === 'all' ? conjunction(truths) : disjunction(truths), ok }
			}
			case 'not': {
				const arg = encodePredicate(predicate.args[0], [...path, 'args', 0], slot)
				return { truth: negate(arg.truth), ok: arg.ok }
			}
			case 'in': {
				const left = encodeNode(predicate.args[0], [...path, 'args', 0], slot)
				const options = predicate.args[1].map((option, index) => encodeNode(option, [...path, 'args', 1, index], slot))
				const matches = options.map(option => same(left.value, option.value))
				// 選項照順序比，比到相等就停。
				const ok = options.reduceRight((rest, option, index) => allOf(option.ok, anyOf(matches[index]!, rest)), TRUE)
				return { truth: disjunction(matches), ok: allOf(left.ok, ok) }
			}
			default: {
				const a = encodeNode(predicate.args[0], [...path, 'args', 0], slot)
				const b = encodeNode(predicate.args[1], [...path, 'args', 1], slot)
				const ok = allOf(a.ok, b.ok)
				if (predicate.op === 'eq')
					return { truth: same(a.value, b.value), ok }
				if (predicate.op === 'neq')
					return { truth: different(a.value, b.value), ok }
				const [x, y] = aligned(a.value as NumberSymbol, b.value as NumberSymbol)
				switch (predicate.op) {
					case 'lt':
						return { truth: lessThan(x, y), ok }
					case 'lte':
						return { truth: lessOrEqual(x, y), ok }
					case 'gt':
						return { truth: lessThan(y, x), ok }
					case 'gte':
						return { truth: lessOrEqual(y, x), ok }
				}
			}
		}
	}

	// 用到的名詞照名稱的順序建變數，同一份定義每次編出來的變數編號都一樣。
	const needed = new Set<string>()
	const keys = new Set<string>()
	for (const [kind, names] of [['formula', targets.formulas], ['predicate', targets.predicates]] as const) {
		for (const name of names) {
			const entry = dependencies[kind === 'formula' ? 'formulas' : 'predicates'][name]!
			keys.add(`${kind}:${name}`)
			entry.transitiveNouns.forEach(noun => needed.add(noun))
			entry.transitiveFormulas.forEach(dependency => keys.add(`formula:${dependency}`))
			entry.transitivePredicates.forEach(dependency => keys.add(`predicate:${dependency}`))
		}
	}
	for (const name of [...needed].sort()) {
		const type = definition.nouns[name]!.type
		if (type.type !== 'list') {
			scalars.set(name, { type: type as ExpressionScalarType, variable: scalarVariable(type as ExpressionScalarType, ['nouns', name]) })
			continue
		}
		if (type.maxItems === undefined)
			throw new Unsupported('unbounded-list', ['nouns', name], `The list ${name} has no maxItems, so sums over it cannot be expanded`)
		const fields = type.fields as Fields
		const slots: { present: number, variables: Record<string, number> }[] = []
		for (let index = 0; index < type.maxItems; index++) {
			const present = fresh({ min: 0n, max: 1n }, ['nouns', name])
			// 存在的筆排在前面：前一筆不存在時，這一筆也不存在。
			if (index > 0)
				constraints.push(lessOrEqual(variableLinear(present), variableLinear(slots[index - 1]!.present)))
			const entries: Record<string, number> = Object.create(null)
			for (const field of Object.keys(fields)
				.sort())
				entries[field] = scalarVariable(fields[field]!, ['nouns', name])
			slots.push({ present, variables: entries })
		}
		lists.set(name, { fields, slots })
	}
	// 照「被引用的先」的順序翻，引用的地方直接查表。
	for (const key of compiled.order) {
		if (!keys.has(key))
			continue
		const [kind, name] = key.split(':') as ['formula' | 'predicate', string]
		if (kind === 'predicate') {
			predicates.set(name, encodePredicate(definition.predicates![name]!.predicate, ['predicates', name, 'predicate'], undefined))
			continue
		}
		const formula = definition.formulas![name]!
		const body = encodeNode(formula.expression, ['formulas', name, 'expression'], undefined)
		const type = formula.type as ExpressionScalarType
		let inRange = TRUE
		if (body.value.kind === 'number' && type.type !== 'boolean' && type.type !== 'enum') {
			const bound = (text: string): NumberSymbol => {
				const value = exact(text)
				return { kind: 'number', linear: constantLinear(value.n), scale: value.scale }
			}
			const checks: LinearFormula[] = []
			if (type.min !== undefined) {
				const [x, y] = aligned(bound(type.min), body.value)
				checks.push(lessOrEqual(x, y))
			}
			if (type.max !== undefined) {
				const [x, y] = aligned(body.value, bound(type.max))
				checks.push(lessOrEqual(x, y))
			}
			inRange = conjunction(checks)
		}
		formulas.set(name, { value: body.value, bodyOk: body.ok, inRange, ok: allOf(body.ok, inRange) })
	}

	function scalarInput(type: ExpressionScalarType, value: bigint): string | boolean {
		if (type.type === 'boolean')
			return value === 1n
		if (type.type === 'enum')
			return type.values[Number(value)]!
		return canonicalDecimal(fromUnits(value, scaleOf(type)))
	}

	return {
		variables,
		constraints,
		formulas,
		predicates,
		inputs: model => Object.fromEntries([
			...[...scalars].map(([name, { type, variable }]) => [name, scalarInput(type, model[variable]!)] as const),
			...[...lists].map(([name, { fields, slots }]) => [name, slots.filter(entry => model[entry.present] === 1n)
				.map(entry => Object.fromEntries(Object.keys(fields)
					.map(field => [field, scalarInput(fields[field]!, model[entry.variables[field]!]!)] as const)))] as const),
		]),
	}
}
