// 證明層的性質測試（W-03b2 驗收 1、2）：隨機產生合法的定義，
// (1) 區間分析算出的值域要包住每一組隨機輸入求出的值；
// (2) 在線性片段、值域很小的定義上，`proveExpression` 的結果要和「把每一組輸入都求值一次」相同。
import type { ExpressionMutantVector } from './mutants'
import type { ExpressionClaim, ExpressionProofResult } from './proof'
import type { ExpressionDefinition, ExpressionEvaluationResult, ExpressionFormula, ExpressionInputs, ExpressionInputValue, ExpressionListMap, ExpressionNode, ExpressionPredicate, ExpressionProperty, ExpressionRoundingMode, ExpressionScalarType } from './types'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { canonicalDecimal, ceilUnits, compareDecimal, floorUnits, fromUnits } from '../core/lattice'
import { analyzeExpressionBranches } from './branches'
import { defineExpression, getCompiled, getExpressionDependencies } from './definition'
import { evaluateExpression, evaluateExpressionProperty } from './evaluation'
import { analyzeExpressionMonotonicity } from './monotonicity'
import { assessExpressionMutants, generateExpressionMutants } from './mutants'
import { analyzeExpressionRanges, proveExpression } from './proof'
import { AUDIT_FAILED } from './proof-audit'
import { analyzeRanges } from './ranges'

const roundings: readonly ExpressionRoundingMode[] = ['half-up', 'half-even', 'down', 'up', 'floor', 'ceiling']
const comparisons = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'] as const

/** 固定種子的亂數（mulberry32）：同一個種子產生同一份定義，失敗時用種子重現。 */
function source(seed: number) {
	let state = seed >>> 0
	const next = (): number => {
		state = (state + 0x6D2B79F5) >>> 0
		let t = state
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
	const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1))
	return {
		int,
		chance: (probability: number): boolean => next() < probability,
		pick: <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!,
	}
}

interface Shape {
	/** 只產生線性片段裡的運算：乘、除的另一邊一定是字面值。 */
	readonly linear: boolean
	/** 名詞的範圍都有限而且很小、list 一定有 `maxItems`，可以把輸入全部列出來。 */
	readonly small: boolean
}

/** 隨機產生一份合法的定義：名詞固定是 n、d、flag、mode、items，公式和 Predicate 可以引用排在前面的。 */
function randomDefinition(seed: number, shape: Shape): ExpressionDefinition {
	const random = source(seed)
	const { int, chance, pick } = random
	const numbers: string[] = []
	const booleans: string[] = []
	const enums: string[] = []
	const named: string[] = []

	const bounds = (scale: number, low: number, high: number): { min?: string, max?: string } => ({
		...(shape.small || chance(0.8) ? { min: fromUnits(BigInt(low), scale) } : {}),
		...(shape.small || chance(0.8) ? { max: fromUnits(BigInt(high), scale) } : {}),
	})
	const nouns: ExpressionDefinition['nouns'] = {
		n: { type: { type: 'integer', ...bounds(0, int(-1, 0), int(0, 2)) } },
		d: { type: { type: 'decimal', scale: 1, ...bounds(1, int(-1, 0), int(0, 1)) } },
		flag: { type: { type: 'boolean' } },
		mode: { type: { type: 'enum', values: ['x', 'y'] } },
		items: { type: {
			type: 'list',
			fields: { price: { type: 'decimal', scale: 1, ...bounds(1, int(-1, 0), int(0, 1)) }, gift: { type: 'boolean' } },
			...(shape.small ? { maxItems: int(0, 2) } : chance(0.7) ? { maxItems: int(0, 3) } : {}),
		} },
	}

	const literal = (): ExpressionNode => chance(0.5)
		? { literal: { type: 'integer', value: String(int(-3, 3)) } }
		: { literal: { type: 'decimal', value: pick(['0.5', '-0.5', '1.5', '0.25', '-1.25', '0.1', '2.0']) } }

	function leaf(inItem: boolean): ExpressionNode {
		const options: ExpressionNode[] = [literal(), { noun: 'n' }, { noun: 'd' }]
		if (inItem)
			options.push({ field: 'price' }, { field: 'price' })
		if (numbers.length)
			options.push({ formula: pick(numbers) })
		return pick(options)
	}

	function number(depth: number, inItem: boolean): ExpressionNode {
		if (depth <= 0 || chance(0.2))
			return leaf(inItem)
		const child = (): ExpressionNode => number(depth - 1, inItem)
		const rounding = pick(roundings)
		switch (pick(['add', 'sub', 'mul', 'mul', 'div', 'div', 'round', 'min', 'max', 'if', 'if', ...(inItem ? [] : ['sum', 'sum'])])) {
			case 'add':
				return { op: 'add', args: [child(), child()] }
			case 'sub':
				return { op: 'sub', args: [child(), child()] }
			case 'mul': {
				const other = shape.linear || chance(0.4) ? literal() : child()
				const args: [ExpressionNode, ExpressionNode] = chance(0.5) ? [child(), other] : [other, child()]
				return chance(0.5) ? { op: 'mul', args } : { op: 'mul', args, scale: int(0, 2), rounding }
			}
			case 'div': {
				// 字面值的除數偶爾是 0：這個除法一定失敗。
				const divisor = shape.linear || chance(0.5) ? (chance(0.1) ? { literal: { type: 'integer' as const, value: '0' } } : literal()) : child()
				return { op: 'div', args: [child(), divisor], scale: int(0, 2), rounding }
			}
			case 'round':
				return { op: 'round', arg: child(), scale: int(0, 2), rounding }
			case 'min':
			case 'max':
				return { op: chance(0.5) ? 'min' : 'max', args: Array.from({ length: int(1, 3) }, child) }
			case 'if':
				return { op: 'if', condition: predicate(depth - 1, inItem), then: child(), else: child() }
			default:
				return { op: 'sum', list: 'items', of: number(depth - 1, true), ...(chance(0.5) ? { where: predicate(depth - 1, true) } : {}) }
		}
	}

	function truth(inItem: boolean): ExpressionNode {
		const options: ExpressionNode[] = [{ noun: 'flag' }, { literal: { type: 'boolean', value: chance(0.5) } }]
		if (inItem)
			options.push({ field: 'gift' }, { field: 'gift' })
		if (booleans.length)
			options.push({ formula: pick(booleans) })
		return pick(options)
	}

	const choice = (): ExpressionNode => enums.length && chance(0.5) ? { formula: pick(enums) } : { noun: 'mode' }
	const label = (): ExpressionNode => ({ literal: { type: 'enum', value: pick(['x', 'y']) } })

	function predicate(depth: number, inItem: boolean): ExpressionPredicate {
		const child = (): ExpressionPredicate => predicate(depth - 1, inItem)
		const value = (): ExpressionNode => number(depth - 1, inItem)
		switch (pick(['compare', 'compare', 'compare', 'truth', 'enum', 'in', 'members', ...(depth > 0 ? ['all', 'any', 'not'] : []), ...(named.length && !inItem ? ['named'] : [])])) {
			case 'truth':
				return { op: chance(0.5) ? 'eq' : 'neq', args: [truth(inItem), truth(inItem)] }
			case 'enum':
				return { op: chance(0.5) ? 'eq' : 'neq', args: [choice(), label()] }
			case 'in':
				return { op: 'in', args: [value(), Array.from({ length: int(1, 3) }, value)] }
			case 'members':
				return { op: 'in', args: [choice(), Array.from({ length: int(1, 2) }, label)] }
			case 'all':
			case 'any':
				return { op: chance(0.5) ? 'all' : 'any', args: Array.from({ length: int(1, 3) }, child) }
			case 'not':
				return { op: 'not', args: [child()] }
			case 'named':
				return { predicate: pick(named) }
			default:
				return { op: pick(comparisons), args: [value(), value()] }
		}
	}

	const formulas: Record<string, ExpressionFormula> = {}
	const predicates: Record<string, { predicate: ExpressionPredicate }> = {}
	const count = int(3, 6)
	for (let index = 0; index < count; index++) {
		if (chance(0.45)) {
			predicates[`p${index}`] = { predicate: predicate(2, false) }
			named.push(`p${index}`)
			continue
		}
		const name = `f${index}`
		const kind = pick(['number', 'number', 'number', 'number', 'boolean', 'enum'])
		if (kind === 'boolean') {
			formulas[name] = { type: { type: 'boolean' }, expression: { op: 'if', condition: predicate(1, false), then: truth(false), else: truth(false) } }
			booleans.push(name)
		}
		else if (kind === 'enum') {
			formulas[name] = { type: { type: 'enum', values: ['x', 'y'] }, expression: { op: 'if', condition: predicate(1, false), then: label(), else: choice() } }
			enums.push(name)
		}
		else {
			const scale = int(0, 2)
			// 宣告的範圍有時很窄（求值會超出範圍）、有時只有一邊、有時沒有。
			const declared = pick([{}, {}, { min: '-2', max: '2' }, { min: '0', max: '1' }, { min: '0' }, { max: '1' }, { min: '-40', max: '40' }])
			formulas[name] = {
				type: scale === 0 ? { type: 'integer', ...declared } : { type: 'decimal', scale, ...declared },
				expression: { op: 'round', arg: number(3, false), scale, rounding: pick(roundings) },
			}
			numbers.push(name)
		}
	}
	return { nouns, formulas, predicates }
}

/** 一個型別所有合法的值（範圍要是有限的）。 */
function domain(type: ExpressionScalarType): readonly (string | boolean)[] {
	if (type.type === 'boolean')
		return [false, true]
	if (type.type === 'enum')
		return type.values
	const numeric = type as Extract<ExpressionScalarType, { type: 'integer' | 'decimal' | 'money' }>
	const scale = numeric.type === 'integer' ? 0 : numeric.scale
	const values: string[] = []
	for (let units = ceilUnits(numeric.min!, scale); units <= floorUnits(numeric.max!, scale); units++)
		values.push(canonicalDecimal(fromUnits(units, scale)))
	return values
}

function product<T>(choices: readonly (readonly T[])[]): T[][] {
	return choices.reduce<T[][]>((rows, options) => rows.flatMap(row => options.map(option => [...row, option])), [[]])
}

/** 列出這些名詞所有合法的輸入。 */
function everyInput(definition: ExpressionDefinition, nouns: readonly string[]): ExpressionInputs[] {
	const choices = nouns.map((name): readonly ExpressionInputValue[] => {
		const type = definition.nouns[name]!.type
		if (type.type !== 'list')
			return domain(type as ExpressionScalarType)
		const fields = Object.keys(type.fields)
		const rows = product(fields.map(field => domain(type.fields[field] as ExpressionScalarType)))
			.map(row => Object.fromEntries(fields.map((field, index) => [field, row[index]!])))
		return Array.from({ length: type.maxItems! + 1 }, (_, length) => product(Array.from<typeof rows>({ length })
			.fill(rows)))
			.flat()
	})
	return product(choices)
		.map(row => Object.fromEntries(nouns.map((name, index) => [name, row[index]!])))
}

interface Target { kind: 'always' | 'never' | 'range' | 'defined', formula?: string, predicate?: string, assume?: string }

/** 這組輸入是不是主張的反例：前提成立，而且結果是主張的否定。 */
function violates(target: Target, result: Extract<ExpressionEvaluationResult, { success: true }>): boolean {
	const truthOf = (name: string): boolean | undefined => {
		const item = result.predicates[name]!
		return item.status === 'value' ? item.value : undefined
	}
	if (target.assume !== undefined && truthOf(target.assume) !== true)
		return false
	if (target.kind === 'always')
		return truthOf(target.predicate!) === false
	if (target.kind === 'never')
		return truthOf(target.predicate!) === true
	const item = target.formula === undefined ? result.predicates[target.predicate!]! : result.formulas[target.formula]!
	if (item.status !== 'failed')
		return false
	if (target.kind === 'defined')
		return true
	return item.diagnostic.code === 'RESULT_OUT_OF_RANGE' && item.diagnostic.path.join('/') === `formulas/${target.formula}`
}

function request(target: Target): { formulas: string[], predicates: string[] } {
	return {
		formulas: target.formula === undefined ? [] : [target.formula],
		predicates: [...(target.predicate === undefined ? [] : [target.predicate]), ...(target.assume === undefined ? [] : [target.assume])],
	}
}

/** 一份定義上要比的主張：每個 Predicate 的 always 或 never、每個數值公式的 range、兩者的 defined，其中一部分加上前提。 */
function randomTargets(definition: ExpressionDefinition, seed: number): Target[] {
	const random = source(seed ^ 0x2545F491)
	const formulas = Object.keys(definition.formulas ?? {})
	const numeric = formulas.filter(name => definition.formulas![name]!.type.type !== 'boolean' && definition.formulas![name]!.type.type !== 'enum')
	const predicates = Object.keys(definition.predicates ?? {})
	const targets: Target[] = []
	for (const predicate of predicates)
		targets.push({ kind: random.pick(['always', 'never']), predicate }, { kind: 'defined', predicate })
	for (const formula of numeric)
		targets.push({ kind: 'range', formula }, { kind: 'defined', formula })
	for (const target of targets.slice()) {
		if (predicates.length && random.chance(0.4))
			targets.push({ ...target, assume: random.pick(predicates) })
	}
	return targets
}

function within(value: string, range: { min?: string, max?: string }): boolean {
	return (range.min === undefined || compareDecimal(range.min, value) <= 0) && (range.max === undefined || compareDecimal(value, range.max) <= 0)
}

// 三個隨機比對各跑一秒左右；mutation testing 的 dry run 逐個測試量 coverage 時會慢好幾倍，所以逾時放寬到 30 秒。
describe('range analysis on random definitions (W-03b2 acceptance 1)', () => {
	it('contains every value that evaluation produces', () => {
		let checked = 0
		fc.assert(fc.property(fc.integer({ min: 0, max: 2 ** 31 - 1 }), (seed) => {
			const definition = randomDefinition(seed, { linear: false, small: false })
			const defined = defineExpression(definition)
			fc.pre(defined.valid)
			const handle = defined.data!
			const compiled = getCompiled(handle)!
			const ranges = analyzeExpressionRanges(handle)
			if (!ranges.success)
				throw new Error('Range analysis failed')
			const refined = analyzeRanges(compiled, 'refined')
			const raw = analyzeRanges(compiled, 'raw')
			const random = source(seed ^ 0x5F3759DF)
			const scalar = (type: ExpressionScalarType): string | boolean => {
				if (type.type === 'boolean')
					return random.chance(0.5)
				if (type.type === 'enum')
					return random.pick(type.values)
				const numeric = type as Extract<ExpressionScalarType, { type: 'integer' | 'decimal' | 'money' }>
				const scale = numeric.type === 'integer' ? 0 : numeric.scale
				// 沒有界的一邊從另一邊往外取 12 格。
				const low = numeric.min === undefined ? (numeric.max === undefined ? -6n : floorUnits(numeric.max, scale) - 12n) : ceilUnits(numeric.min, scale)
				const high = numeric.max === undefined ? low + 12n : floorUnits(numeric.max, scale)
				return canonicalDecimal(fromUnits(low + BigInt(random.int(0, Number(high - low))), scale))
			}
			for (let round = 0; round < 12; round++) {
				const inputs = Object.fromEntries(Object.entries(definition.nouns)
					.map(([name, noun]): [string, ExpressionInputValue] => {
						const type = noun.type
						if (type.type !== 'list')
							return [name, scalar(type as ExpressionScalarType)]
						return [name, Array.from({ length: random.int(0, type.maxItems ?? 4) }, () => Object.fromEntries(Object.entries(type.fields)
							.map(([field, fieldType]) => [field, scalar(fieldType as ExpressionScalarType)])))]
					}))
				const result = evaluateExpression(handle, inputs)
				if (!result.success)
					throw new Error(JSON.stringify(result.diagnostics))
				for (const [name, item] of Object.entries(result.formulas)) {
					const analysis = refined.formulas.get(name)!
					if (item.status === 'failed') {
						// 分析說不會失敗的，求值就不能失敗；說運算式的值域在宣告的範圍裡的，求值就不能超出範圍。
						expect(analysis.mayFail, `${seed} ${name} failed with ${item.diagnostic.code}`)
							.toBe(true)
						if (item.diagnostic.code === 'RESULT_OUT_OF_RANGE' && item.diagnostic.path.join('/') === `formulas/${name}`) {
							expect(analysis.within, `${seed} ${name}`)
								.toBe(false)
						}
						continue
					}
					checked++
					const shown = ranges.formulas[name]!
					const body = raw.formulas.get(name)!.body
					if (item.value.type === 'boolean') {
						expect(shown, `${seed} ${name}`)
							.toMatchObject({ type: 'boolean', [item.value.value ? 'mayBeTrue' : 'mayBeFalse']: true })
					}
					else if (item.value.type === 'enum') {
						expect((shown as { values: readonly string[] }).values, `${seed} ${name}`)
							.toContain(item.value.value)
					}
					else {
						const value = (item.value as { value: string }).value
						expect(within(value, shown as { min?: string, max?: string }), `${seed} ${name} = ${value} outside ${JSON.stringify(shown)} for ${JSON.stringify(inputs)}`)
							.toBe(true)
						// `raw` 的值域不看宣告的範圍，同樣要包住求出的值。
						if (body.kind !== 'number')
							throw new Error('Expected a numeric range')
						expect(within(value, {
							...(body.lower ? { min: fromUnits(body.lower.n, body.lower.scale) } : {}),
							...(body.upper ? { max: fromUnits(body.upper.n, body.upper.scale) } : {}),
						}), `${seed} ${name} raw`)
							.toBe(true)
					}
				}
				for (const [name, item] of Object.entries(result.predicates)) {
					const analysis = refined.predicates.get(name)!
					if (item.status === 'failed') {
						expect(analysis.mayFail, `${seed} ${name} failed with ${item.diagnostic.code}`)
							.toBe(true)
						continue
					}
					checked++
					expect(ranges.predicates[name], `${seed} ${name} for ${JSON.stringify(inputs)}`)
						.toMatchObject({ [item.value ? 'mayBeTrue' : 'mayBeFalse']: true })
				}
			}
		}), { numRuns: 400, seed: 20261214 })
		// 測試要真的比到值：大部分的求值是成功的。
		expect(checked)
			.toBeGreaterThan(5000)
	}, 30_000)
})

/**
 * 把主張用到的名詞的每一組輸入都求值一次，得到「有沒有反例」，再和 `proveExpression` 的結果比：沒有反例時要是證明，有反例時
 * 要是反例，而且回報的反例是格點上的合法輸入（只有用到的名詞、數值是正規的十進位字串、求值之後真的是反例）。
 * 預算用完（`incomplete`、`budget`）不算錯，記在 `incomplete/budget`，由呼叫的測試決定容許幾個：驗收寫的是「在預算內
 * 結果相同」。
 */
function compareWithEnumeration(definition: ExpressionDefinition, targets: readonly Target[], label = ''): Record<string, number> {
	const defined = defineExpression(definition)
	if (!defined.valid)
		throw new Error(JSON.stringify(defined.diagnostics))
	const handle = defined.data
	const dependencies = getExpressionDependencies(handle)!
	const seen: Record<string, number> = {}
	for (const target of targets) {
		const names = request(target)
		const nouns = [...new Set([
			...names.formulas.flatMap(name => dependencies.formulas[name]!.transitiveNouns),
			...names.predicates.flatMap(name => dependencies.predicates[name]!.transitiveNouns),
		])].sort()
		const expected = everyInput(definition, nouns)
			.some((inputs) => {
				const result = evaluateExpression(handle, inputs, names)
				if (!result.success)
					throw new Error(JSON.stringify(result.diagnostics))
				return violates(target, result)
			})
		const result: ExpressionProofResult = proveExpression(handle, target as ExpressionClaim)
		const context = `${label} ${JSON.stringify(target)} ${JSON.stringify(result)}`
		if (result.status === 'incomplete' && result.reason === 'budget') {
			seen['incomplete/budget'] = (seen['incomplete/budget'] ?? 0) + 1
			continue
		}
		expect(result.status, context)
			.toBe(expected ? 'counterexample' : 'proved')
		const key = `${result.status}/${(result as { method: string }).method}`
		seen[key] = (seen[key] ?? 0) + 1
		if (result.status !== 'counterexample')
			continue
		expect(Object.keys(result.inputs)
			.sort(), context)
			.toEqual(nouns)
		const check = evaluateExpression(handle, result.inputs, names)
		if (!check.success)
			throw new Error(`${context} ${JSON.stringify(check.diagnostics)}`)
		expect(violates(target, check), context)
			.toBe(true)
		for (const value of Object.values(result.inputs)
			.flatMap(input => Array.isArray(input) ? input.flatMap(item => Object.values(item as Record<string, string | boolean>)) : [input])) {
			if (typeof value === 'string' && /^-?\d/.test(value)) {
				expect(canonicalDecimal(value), context)
					.toBe(value)
			}
		}
	}
	return seen
}

function merge(total: Record<string, number>, part: Record<string, number>): void {
	for (const [key, count] of Object.entries(part))
		total[key] = (total[key] ?? 0) + count
}

describe('proofs on random small definitions (W-03b2 acceptance 2)', () => {
	it('agrees with evaluating every input', () => {
		const seen: Record<string, number> = {}
		fc.assert(fc.property(fc.integer({ min: 0, max: 2 ** 31 - 1 }), (seed) => {
			const definition = randomDefinition(seed, { linear: true, small: true })
			fc.pre(defineExpression(definition).valid)
			merge(seen, compareWithEnumeration(definition, randomTargets(definition, seed), String(seed)))
		}), { numRuns: 150, seed: 20261215 })
		// 三種結果都要比到，不然測試沒有比到東西。
		expect(seen['proved/interval'])
			.toBeGreaterThan(50)
		expect(seen['proved/linear'])
			.toBeGreaterThan(50)
		expect(seen['counterexample/linear'])
			.toBeGreaterThan(50)
		// 值域再小，拆情況的預算還是可能先用完（量到的大約是千分之一）；超過千分之五代表搜尋變差。
		const total = Object.values(seen)
			.reduce((sum, count) => sum + count, 0)
		expect((seen['incomplete/budget'] ?? 0) * 200)
			.toBeLessThanOrEqual(total)
	}, 30_000)
})

describe('branch reachability on random small definitions (W-03b3 acceptance 2)', () => {
	it('agrees with evaluating every input', () => {
		const seen: Record<string, number> = {}
		fc.assert(fc.property(fc.integer({ min: 0, max: 2 ** 31 - 1 }), (seed) => {
			const definition = randomDefinition(seed, { linear: true, small: true })
			const defined = defineExpression(definition)
			fc.pre(defined.valid)
			if (!defined.valid)
				return
			const handle = defined.data
			const dependencies = getExpressionDependencies(handle)!
			// 樣本給得少，讓一部分走得到的分支留給證明層找。
			const result = analyzeExpressionBranches(handle, { samples: seed % 3 === 0 ? 0 : 6 })
			if (!result.success)
				throw new Error(JSON.stringify(result.diagnostics))
			/** 把這個公式或 Predicate 用到的名詞的每一組輸入都求一次，記下求得出值時走過的分支。 */
			const walked = new Map<string, Set<string>>()
			const truth = (kind: 'formulas' | 'predicates', owner: string): Set<string> => {
				const known = walked.get(`${kind}/${owner}`)
				if (known)
					return known
				const found = new Set<string>()
				for (const inputs of everyInput(definition, dependencies[kind][owner]!.transitiveNouns)) {
					const evaluated = evaluateExpression(handle, inputs, { formulas: kind === 'formulas' ? [owner] : [], predicates: kind === 'predicates' ? [owner] : [], branches: true })
					if (!evaluated.success)
						throw new Error(JSON.stringify(evaluated.diagnostics))
					if (evaluated[kind][owner]!.status === 'value')
						evaluated.branches!.forEach(record => found.add(`${JSON.stringify(record.path)}${record.branch}`))
				}
				walked.set(`${kind}/${owner}`, found)
				return found
			}
			for (const branch of result.branches) {
				const [kind, owner] = branch.path as ['formulas' | 'predicates', string]
				const context = `${seed} ${JSON.stringify(branch)}`
				const key = `${JSON.stringify(branch.path)}${branch.branch}`
				if (branch.status === 'unknown') {
					// 值域很小的線性定義上只容許預算用完。
					expect(branch.reason, context)
						.toBe('budget')
					seen['unknown/budget'] = (seen['unknown/budget'] ?? 0) + 1
					continue
				}
				expect(branch.status, context)
					.toBe(truth(kind, owner)
						.has(key)
						? 'reached'
						: 'unreachable')
				const label = `${branch.status}/${branch.status === 'reached' ? branch.found : branch.method}`
				seen[label] = (seen[label] ?? 0) + 1
				if (branch.status !== 'reached')
					continue
				expect(Object.keys(branch.inputs)
					.sort(), context)
					.toEqual(dependencies[kind][owner]!.transitiveNouns)
				const check = evaluateExpression(handle, branch.inputs, { formulas: kind === 'formulas' ? [owner] : [], predicates: kind === 'predicates' ? [owner] : [], branches: true })
				if (!check.success)
					throw new Error(`${context} ${JSON.stringify(check.diagnostics)}`)
				expect(check[kind][owner]!.status, context)
					.toBe('value')
				expect(check.branches, context)
					.toContainEqual({ path: branch.path, branch: branch.branch })
			}
		}), { numRuns: 150, seed: 20261216 })
		// 四種結果都要比到。
		for (const label of ['reached/sample', 'reached/proof', 'unreachable/interval', 'unreachable/linear']) {
			expect(seen[label], label)
				.toBeGreaterThan(50)
		}
		const total = Object.values(seen)
			.reduce((sum, count) => sum + count, 0)
		expect((seen['unknown/budget'] ?? 0) * 100)
			.toBeLessThanOrEqual(total)
	}, 30_000)
})

describe('structural monotonicity on random small definitions (W-03b3 acceptance 2)', () => {
	it('never claims a direction that some pair of inputs contradicts', () => {
		const seen: Record<string, number> = {}
		fc.assert(fc.property(fc.integer({ min: 0, max: 2 ** 31 - 1 }), (seed) => {
			// 乘除兩邊都可以是變數：正負號的規則要在非線性的運算式上也成立。
			const definition = randomDefinition(seed, { linear: seed % 2 === 0, small: true })
			const defined = defineExpression(definition)
			fc.pre(defined.valid)
			if (!defined.valid)
				return
			const handle = defined.data
			const dependencies = getExpressionDependencies(handle)!
			const result = analyzeExpressionMonotonicity(handle)
			if (!result.success)
				throw new Error(JSON.stringify(result.diagnostics))
			const values = new Map<string, Map<string, string | undefined>>()
			/** 公式在這組輸入上的值；求不出來是 undefined。 */
			const valueOf = (formula: string, inputs: ExpressionInputs): string | undefined => {
				const known = values.get(formula) ?? new Map<string, string | undefined>()
				values.set(formula, known)
				const key = JSON.stringify(inputs)
				if (!known.has(key)) {
					const evaluated = evaluateExpression(handle, inputs, { formulas: [formula], predicates: [] })
					if (!evaluated.success)
						throw new Error(JSON.stringify(evaluated.diagnostics))
					const item = evaluated.formulas[formula]!
					known.set(key, item.status === 'value' ? (item.value as { value: string }).value : undefined)
				}
				return known.get(key)
			}
			for (const entry of result.monotonic) {
				const type = definition.nouns[entry.noun]!.type
				const label = `${type.type !== 'list' ? 'noun' : entry.field === undefined ? 'item' : 'field'}/${entry.direction}`
				for (const inputs of everyInput(definition, dependencies.formulas[entry.formula]!.transitiveNouns)) {
					/** 比這組輸入「大」的每一組輸入：那個名詞或欄位換成更大的值，或 list 多一筆。 */
					const larger: ExpressionInputs[] = []
					if (type.type !== 'list') {
						for (const value of domain(type as ExpressionScalarType)
							.filter(candidate => compareDecimal(candidate as string, inputs[entry.noun] as string) > 0))
							larger.push({ ...inputs, [entry.noun]: value })
					}
					else {
						const rows = inputs[entry.noun] as readonly Readonly<Record<string, string | boolean>>[]
						if (entry.field === undefined) {
							if (rows.length < type.maxItems!) {
								for (const [row] of everyInput({ nouns: { row: { type: { ...type, maxItems: 1 } } } }, ['row'])
									.map(one => one.row as readonly Readonly<Record<string, string | boolean>>[])
									.filter(one => one.length === 1))
									larger.push({ ...inputs, [entry.noun]: [...rows, row!] })
							}
						}
						else {
							rows.forEach((row, index) => {
								for (const value of domain(type.fields[entry.field!] as ExpressionScalarType)
									.filter(candidate => compareDecimal(candidate as string, row[entry.field!] as string) > 0))
									larger.push({ ...inputs, [entry.noun]: rows.map((other, position) => position === index ? { ...other, [entry.field!]: value } : other) })
							})
						}
					}
					const before = valueOf(entry.formula, inputs)
					if (before === undefined)
						continue
					for (const other of larger) {
						const after = valueOf(entry.formula, other)
						if (after === undefined)
							continue
						const order = compareDecimal(before, after)
						seen[`${label}/${order === 0 ? 'same' : 'moved'}`] = (seen[`${label}/${order === 0 ? 'same' : 'moved'}`] ?? 0) + 1
						if (entry.direction === 'nondecreasing' ? order > 0 : order < 0)
							throw new Error(`${seed} ${JSON.stringify(entry)} ${JSON.stringify(inputs)} -> ${before}, ${JSON.stringify(other)} -> ${after}`)
					}
				}
			}
		}), { numRuns: 150, seed: 20261217 })
		// 三種輸入、兩個方向都要有結果真的變了的配對，不然測試沒有比到東西。
		for (const label of ['noun/nondecreasing', 'noun/nonincreasing', 'field/nondecreasing', 'field/nonincreasing', 'item/nondecreasing', 'item/nonincreasing']) {
			expect(seen[`${label}/moved`], label)
				.toBeGreaterThan(10)
		}
	}, 60_000)
})

describe('mutants on random small definitions (W-03b3 acceptance 6)', () => {
	it('agrees with evaluating every input', () => {
		const seen: Record<string, number> = {}
		fc.assert(fc.property(fc.integer({ min: 0, max: 2 ** 31 - 1 }), (seed) => {
			const definition = randomDefinition(seed, { linear: seed % 2 === 0, small: true })
			const defined = defineExpression(definition)
			fc.pre(defined.valid)
			if (!defined.valid)
				return
			const handle = defined.data
			const dependencies = getExpressionDependencies(handle)!
			const owned = (kind: 'formulas' | 'predicates', owner: string) => ({ formulas: kind === 'formulas' ? [owner] : [], predicates: kind === 'predicates' ? [owner] : [] })
			// 向量：最後一個公式在兩組輸入上的結果（求不出值的那一組故意寫一個對不上的預期值，它什麼都不該抓到）。
			const last = Object.keys(definition.formulas ?? {})
				.at(-1)
			const vectors: ExpressionMutantVector[] = []
			if (last !== undefined) {
				const inputs = everyInput(definition, dependencies.formulas[last]!.transitiveNouns)
				for (const index of new Set([seed % inputs.length, (seed >>> 8) % inputs.length])) {
					const evaluated = evaluateExpression(handle, inputs[index]!, { formulas: [last], predicates: [] })
					if (!evaluated.success)
						throw new Error(JSON.stringify(evaluated.diagnostics))
					const item = evaluated.formulas[last]!
					vectors.push({ inputs: inputs[index]!, formulas: { [last]: item.status === 'value' ? (item.value as { value: string | boolean }).value : 'none' } })
				}
			}
			// 樣本給得少，讓一部分分得出來的 mutant 留給證明層找。
			const samples = seed % 3 === 0 ? 0 : 6
			const generated = generateExpressionMutants(handle, { limit: 12 })
			const assessed = assessExpressionMutants(handle, vectors, { limit: 12, samples })
			if (!generated.success || !assessed.success)
				throw new Error(JSON.stringify([generated, assessed]))
			expect(assessed.results.map(result => result.mutant), String(seed))
				.toEqual(generated.mutants.map(({ definition: _, ...mutant }) => mutant))
			expect(assessed.truncated)
				.toBe(generated.truncated)
			expect(assessed.status)
				.toBe(assessed.results.some(result => result.verdict === 'unknown') ? 'incomplete' : 'complete')
			const at = (value: unknown, path: readonly (string | number)[]): unknown => path.reduce<unknown>((inner, key) => (inner as Record<string | number, unknown>)[key], value)
			for (const [index, result] of assessed.results.entries()) {
				const mutant = generated.mutants[index]!
				const context = `${seed} ${JSON.stringify(result)}`
				// 改過的定義只有 `path` 那一處不同。
				const [before, after] = [at(definition, mutant.path), at(mutant.definition, mutant.path)] as [Record<string, unknown>, Record<string, unknown>]
				expect(mutant.change === 'toggle' ? [before.op, after.op] : [before.literal, after.literal], context)
					.toEqual([mutant.before, mutant.after])
				const restored = JSON.parse(JSON.stringify(mutant.definition)) as ExpressionDefinition
				const parent = at(restored, mutant.path.slice(0, -1)) as Record<string | number, unknown>
				parent[mutant.path.at(-1)!] = before
				expect(restored, context)
					.toEqual(definition)
				const changed = defineExpression(mutant.definition)
				if (!changed.valid)
					throw new Error(`${context} ${JSON.stringify(changed.diagnostics)}`)
				const [kind, owner] = mutant.path as ['formulas' | 'predicates', string]
				const nouns = dependencies[kind][owner]!.transitiveNouns
				/** 原本求得出值，而 mutant 求不出或值不同。 */
				const differs = (inputs: ExpressionInputs): boolean => {
					const [a, b] = [evaluateExpression(handle, inputs, owned(kind, owner)), evaluateExpression(changed.data, inputs, owned(kind, owner))]
					if (!a.success || !b.success)
						throw new Error(`${context} ${JSON.stringify([a, b])}`)
					return a[kind][owner]!.status === 'value' && JSON.stringify(a[kind][owner]) !== JSON.stringify(b[kind][owner])
				}
				const consistent = (target: typeof handle, vector: ExpressionMutantVector): boolean => {
					const evaluated = evaluateExpression(target, vector.inputs, { formulas: [last!], predicates: [] })
					if (!evaluated.success)
						throw new Error(`${context} ${JSON.stringify(evaluated.diagnostics)}`)
					const item = evaluated.formulas[last!]!
					return item.status === 'value' && (item.value as { value: unknown }).value === vector.formulas![last!]
				}
				const kills = vectors.map(vector => consistent(handle, vector) && !consistent(changed.data, vector))
				const label = result.verdict === 'killed' ? 'killed' : result.verdict === 'equivalent' ? `equivalent/${result.method}` : result.verdict === 'survived' ? `survived/${result.found}` : `unknown/${result.reason}`
				seen[label] = (seen[label] ?? 0) + 1
				if (result.verdict === 'killed') {
					expect(result.vector, context)
						.toBe(kills.indexOf(true))
					continue
				}
				expect(kills, context)
					.not
					.toContain(true)
				if (result.verdict === 'unknown') {
					// 值域很小的定義上只容許預算用完，或有變數相乘、除以變數。
					expect(seed % 2 === 0 ? ['budget'] : ['budget', 'nonlinear'], context)
						.toContain(result.reason)
					continue
				}
				const distinguishing = everyInput(definition, nouns)
					.filter(differs)
				if (result.verdict === 'equivalent') {
					expect(distinguishing, context)
						.toEqual([])
					continue
				}
				expect(Object.keys(result.witness.inputs)
					.sort(), context)
					.toEqual(nouns)
				expect(result.witness[kind === 'formulas' ? 'formula' : 'predicate'], context)
					.toBe(owner)
				expect(differs(result.witness.inputs), context)
					.toBe(true)
				const [a, b] = [evaluateExpression(handle, result.witness.inputs, owned(kind, owner)), evaluateExpression(changed.data, result.witness.inputs, owned(kind, owner))] as Extract<ExpressionEvaluationResult, { success: true }>[]
				expect({ status: 'value', value: result.witness.before }, context)
					.toEqual(a![kind][owner])
				expect(result.witness.after, context)
					.toEqual(b![kind][owner])
				expect(result.minimal, context)
					.toBe(true)
			}
		}), { numRuns: 150, seed: 20261218 })
		// 每一種結果都要比到。
		for (const [label, least] of Object.entries({ 'killed': 20, 'equivalent/interval': 100, 'equivalent/linear': 100, 'survived/sample': 50, 'survived/proof': 30 })) {
			expect(seen[label], label)
				.toBeGreaterThan(least)
		}
		const total = Object.values(seen)
			.reduce((sum, count) => sum + count, 0)
		expect((seen['unknown/budget'] ?? 0) * 50)
			.toBeLessThanOrEqual(total)
	}, 120_000)
})

/** 沒有界的那一邊補上一個小視窗、list 最多一筆：得到的輸入只是合法輸入的一部分，用來找「不該被證明」的反例。 */
function windowOf(definition: ExpressionDefinition): ExpressionDefinition {
	const scalar = (given: ExpressionScalarType): ExpressionScalarType => {
		if (given.type === 'boolean' || given.type === 'enum')
			return given
		const type = given as Extract<ExpressionScalarType, { type: 'integer' | 'decimal' | 'money' }>
		const scale = type.type === 'integer' ? 0 : type.scale
		const low = type.min === undefined ? undefined : ceilUnits(type.min, scale)
		const high = type.max === undefined ? undefined : floorUnits(type.max, scale)
		return {
			...type,
			min: fromUnits(low ?? (high === undefined ? -2n : high - 4n), scale),
			max: fromUnits(high ?? (low === undefined ? 2n : low + 4n), scale),
		}
	}
	return {
		...definition,
		nouns: Object.fromEntries(Object.entries(definition.nouns)
			.map(([name, noun]) => [name, {
				...noun,
				type: noun.type.type !== 'list'
					? scalar(noun.type as ExpressionScalarType)
					: {
							...noun.type,
							maxItems: Math.min(noun.type.maxItems ?? 1, 1),
							fields: Object.fromEntries(Object.entries(noun.type.fields)
								.map(([field, type]) => [field, scalar(type as ExpressionScalarType)])),
						},
			}])),
	}
}

describe('proofs on random definitions whose nouns may have no bounds', () => {
	it('never proves a claim that an input in a small window refutes, and confirms every counterexample', () => {
		const seen: Record<string, number> = {}
		const count = (key: string): void => {
			seen[key] = (seen[key] ?? 0) + 1
		}
		fc.assert(fc.property(fc.integer({ min: 0, max: 2 ** 31 - 1 }), (seed) => {
			const definition = randomDefinition(seed, { linear: true, small: false })
			const defined = defineExpression(definition)
			fc.pre(defined.valid)
			if (!defined.valid)
				return
			const handle = defined.data
			const dependencies = getExpressionDependencies(handle)!
			const window = windowOf(definition)
			for (const target of randomTargets(definition, seed)) {
				const names = request(target)
				const nouns = [...new Set([
					...names.formulas.flatMap(name => dependencies.formulas[name]!.transitiveNouns),
					...names.predicates.flatMap(name => dependencies.predicates[name]!.transitiveNouns),
				])].sort()
				const open = nouns.some((name) => {
					const type = definition.nouns[name]!.type
					const types = type.type === 'list' ? Object.values(type.fields) : [type]
					return types.some(item => item.type !== 'boolean' && item.type !== 'enum' && ((item as Extract<ExpressionScalarType, { type: 'integer' | 'decimal' | 'money' }>).min === undefined || (item as Extract<ExpressionScalarType, { type: 'integer' | 'decimal' | 'money' }>).max === undefined))
				})
				const result = proveExpression(handle, target as ExpressionClaim)
				expect(JSON.stringify(result), JSON.stringify([target, handle.definition]))
					.not.toContain(AUDIT_FAILED)
				const context = `${seed} ${JSON.stringify(target)} ${JSON.stringify(result)}`
				count(result.status === 'incomplete' ? `incomplete/${result.reason}` : `${result.status}/${result.method}${open ? '/open' : ''}`)
				if (result.status === 'proved') {
					for (const inputs of everyInput(window, nouns)) {
						const check = evaluateExpression(handle, inputs, names)
						if (!check.success)
							throw new Error(`${context} ${JSON.stringify(check.diagnostics)}`)
						expect(violates(target, check), `${context} ${JSON.stringify(inputs)}`)
							.toBe(false)
					}
				}
				if (result.status === 'counterexample') {
					const check = evaluateExpression(handle, result.inputs, names)
					if (!check.success)
						throw new Error(`${context} ${JSON.stringify(check.diagnostics)}`)
					expect(violates(target, check), context)
						.toBe(true)
				}
			}
		}), { numRuns: 100, seed: 20261216 })
		// 用到沒有界的名詞的主張要真的比到，兩種結果都要有。視窗只是合法輸入的一小部分（量到的是：線性算術找到的反例裡，大約
		// 八成在視窗裡也找得到反例），所以這個測試抓得到「證錯」的大部分，不是全部；完整的比對在上面有界的小定義上。
		expect(seen['proved/linear/open'], JSON.stringify(seen))
			.toBeGreaterThan(15)
		expect(seen['counterexample/linear/open'], JSON.stringify(seen))
			.toBeGreaterThan(80)
	}, 30_000)
})

const int = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
const dec = (value: string): ExpressionNode => ({ literal: { type: 'decimal', value } })
const noun = (name: string): ExpressionNode => ({ noun: name })
const ref = (name: string): ExpressionNode => ({ formula: name })
const field = (name: string): ExpressionNode => ({ field: name })
const yes: ExpressionNode = { literal: { type: 'boolean', value: true } }
const no: ExpressionNode = { literal: { type: 'boolean', value: false } }
const is = (op: typeof comparisons[number], a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })

describe('proofs on small definitions, one feature at a time', () => {
	it.each(roundings)('encodes %s rounding of quotients, products and round exactly', (rounding) => {
		// x 是 −9..9 的整數、y 是 −0.30..0.30 的兩位小數；除數有正有負、有奇有偶（偶數才會剛好一半）、也有小數。
		const quotient = (divisor: ExpressionNode, scale = 0): ExpressionNode => ({ op: 'div', args: [noun('x'), divisor], scale, rounding })
		const expressions: Record<string, ExpressionNode> = {
			byThree: quotient(int('3')),
			byMinusThree: quotient(int('-3')),
			byFour: quotient(int('4')),
			byMinusFour: quotient(int('-4')),
			byTwo: quotient(int('2')),
			byOneAndHalf: quotient(dec('1.5')),
			byQuarter: quotient(dec('-0.25')),
			tenths: quotient(int('8'), 1),
			product: { op: 'mul', args: [noun('x'), dec('0.35')], scale: 0, rounding },
			productTenths: { op: 'mul', args: [dec('-0.15'), noun('x')], scale: 1, rounding },
			rounded: { op: 'round', arg: { op: 'mul', args: [noun('y'), int('10')] }, scale: 0, rounding },
			roundedTenths: { op: 'round', arg: noun('y'), scale: 1, rounding },
			fraction: { op: 'div', args: [noun('y'), int('2')], scale: 2, rounding },
		}
		const thresholds = ['-3', '-2', '-1', '0', '1', '2', '3', '-0.1', '0.1', '-0.2', '0.2']
		const predicates: Record<string, { predicate: ExpressionPredicate }> = {}
		const targets: Target[] = []
		for (const name of Object.keys(expressions)) {
			for (const [index, threshold] of thresholds.entries()) {
				predicates[`${name}AtMost${index}`] = { predicate: is('lte', ref(name), dec(threshold)) }
				predicates[`${name}Is${index}`] = { predicate: is('eq', ref(name), dec(threshold)) }
				targets.push({ kind: 'always', predicate: `${name}AtMost${index}` }, { kind: 'never', predicate: `${name}AtMost${index}` }, { kind: 'never', predicate: `${name}Is${index}` })
			}
		}
		const seen = compareWithEnumeration({
			nouns: { x: { type: { type: 'integer', min: '-9', max: '9' } }, y: { type: { type: 'decimal', scale: 2, min: '-0.30', max: '0.30' } } },
			formulas: Object.fromEntries(Object.entries(expressions)
				.map(([name, expression]) => [name, { type: { type: 'decimal', scale: 2 }, expression }])),
			predicates,
		}, targets, rounding)
		expect(seen['incomplete/budget'])
			.toBeUndefined()
		expect(seen['proved/linear'])
			.toBeGreaterThan(40)
		expect(seen['counterexample/linear'])
			.toBeGreaterThan(100)
	})

	it('expands a list with maxItems: where, constant terms, bounded terms and per-item rounding', () => {
		const paid = is('eq', field('gift'), no)
		const expressions: Record<string, ExpressionNode> = {
			total: { op: 'sum', list: 'items', of: field('price') },
			paid: { op: 'sum', list: 'items', of: field('price'), where: paid },
			count: { op: 'sum', list: 'items', of: int('1') },
			countPaid: { op: 'sum', list: 'items', of: int('1'), where: paid },
			signed: { op: 'sum', list: 'items', of: { op: 'sub', args: [field('price'), dec('0.1')] } },
			signedPaid: { op: 'sum', list: 'items', of: { op: 'sub', args: [field('price'), dec('0.1')] }, where: paid },
			chosen: { op: 'sum', list: 'items', of: { op: 'if', condition: paid, then: field('price'), else: dec('0.1') } },
			halves: { op: 'sum', list: 'items', of: { op: 'div', args: [field('quantity'), int('2')], scale: 0, rounding: 'half-up' } },
			large: { op: 'sum', list: 'items', of: field('price'), where: is('gte', field('quantity'), int('1')) },
			shared: { op: 'sum', list: 'items', of: noun('bonus') },
			twice: { op: 'add', args: [{ op: 'sum', list: 'items', of: field('price') }, { op: 'sum', list: 'items', of: field('quantity') }] },
		}
		const pairs: [string, string][] = [['paid', 'total'], ['total', 'paid'], ['countPaid', 'count'], ['signed', 'total'], ['signedPaid', 'paid'], ['paid', 'chosen'], ['chosen', 'total'], ['large', 'total'], ['halves', 'count'], ['count', 'halves'], ['shared', 'count'], ['total', 'twice']]
		const predicates: Record<string, { predicate: ExpressionPredicate }> = {}
		const targets: Target[] = []
		for (const [a, b] of pairs) {
			predicates[`${a}AtMost${b}`] = { predicate: is('lte', ref(a), ref(b)) }
			predicates[`${a}Is${b}`] = { predicate: is('eq', ref(a), ref(b)) }
			targets.push({ kind: 'always', predicate: `${a}AtMost${b}` }, { kind: 'always', predicate: `${a}Is${b}` }, { kind: 'never', predicate: `${a}Is${b}` })
		}
		for (const [name, limit] of [['total', '0.4'], ['total', '0.3'], ['paid', '0.1'], ['count', '1'], ['signed', '-0.2'], ['signed', '-0.3'], ['signedPaid', '0.2'], ['chosen', '0'], ['halves', '2'], ['shared', '1']] as const) {
			const key = `${name}Limit${limit.replace(/\W/g, '')}`
			predicates[key] = { predicate: is('lte', ref(name), dec(limit)) }
			predicates[`${key}Low`] = { predicate: is('gte', ref(name), dec(limit)) }
			targets.push({ kind: 'always', predicate: key }, { kind: 'never', predicate: key }, { kind: 'always', predicate: `${key}Low` }, { kind: 'never', predicate: `${key}Low` })
		}
		predicates.nonEmpty = { predicate: is('gte', ref('count'), int('1')) }
		predicates.full = { predicate: is('eq', ref('count'), int('2')) }
		// 有前提的主張：list 不是空的、剛好兩筆。
		targets.push(
			{ kind: 'always', predicate: 'signedLimit02', assume: 'full' },
			{ kind: 'always', predicate: 'signedLimit03Low', assume: 'full' },
			{ kind: 'never', predicate: 'totalLimit04Low', assume: 'nonEmpty' },
			{ kind: 'always', predicate: 'countLimit1', assume: 'nonEmpty' },
			{ kind: 'never', predicate: 'full', assume: 'countLimit1' },
		)
		const seen = compareWithEnumeration({
			nouns: {
				items: { type: { type: 'list', maxItems: 2, fields: { price: { type: 'decimal', scale: 1, min: '0', max: '0.2' }, quantity: { type: 'integer', min: '0', max: '2' }, gift: { type: 'boolean' } } } },
				bonus: { type: { type: 'integer', min: '-1', max: '1' } },
			},
			formulas: Object.fromEntries(Object.entries(expressions)
				.map(([name, expression]) => [name, { type: { type: 'decimal', scale: 1 }, expression }])),
			predicates,
		}, targets)
		expect(seen['incomplete/budget'])
			.toBeUndefined()
		expect(seen['proved/linear'])
			.toBeGreaterThanOrEqual(8)
		expect(seen['counterexample/linear'])
			.toBeGreaterThan(30)
	})

	it('follows the evaluation order when it decides whether evaluation can fail', () => {
		// narrow 在 n 是 −1 時超出宣告的範圍；broken 一定除以 0。
		const narrow = ref('narrow')
		const broken: ExpressionNode = { op: 'div', args: [noun('n'), int('0')], scale: 0, rounding: 'floor' }
		const fine = is('gte', noun('n'), int('0'))
		const bad = is('lt', noun('n'), int('0'))
		const uses = is('gte', narrow, int('0'))
		const gift = is('eq', field('gift'), yes)
		const formulas: Record<string, ExpressionNode> = {
			guarded: { op: 'if', condition: fine, then: narrow, else: int('0') },
			unguarded: { op: 'if', condition: bad, then: narrow, else: int('0') },
			guardedElse: { op: 'if', condition: bad, then: int('0'), else: narrow },
			onCondition: { op: 'if', condition: uses, then: int('1'), else: int('0') },
			constantCondition: { op: 'if', condition: is('lt', int('1'), int('2')), then: noun('n'), else: broken },
			constantConditionFails: { op: 'if', condition: is('gt', int('1'), int('2')), then: noun('n'), else: broken },
			least: { op: 'min', args: [noun('n'), narrow] },
			sum: { op: 'add', args: [narrow, int('1')] },
			product: { op: 'mul', args: [narrow, int('2')] },
			rounded: { op: 'round', arg: narrow, scale: 0, rounding: 'floor' },
			divided: { op: 'div', args: [narrow, int('2')], scale: 0, rounding: 'floor' },
			always: broken,
			perItem: { op: 'sum', list: 'items', of: narrow },
			perGift: { op: 'sum', list: 'items', of: broken, where: gift },
			perItemWhere: { op: 'sum', list: 'items', of: int('1'), where: uses },
			perItemGuarded: { op: 'sum', list: 'items', of: { op: 'if', condition: gift, then: int('1'), else: narrow } },
		}
		const predicates: Record<string, ExpressionPredicate> = {
			uses,
			allGuarded: { op: 'all', args: [fine, uses] },
			allUnguarded: { op: 'all', args: [uses, fine] },
			allThree: { op: 'all', args: [is('lte', noun('n'), int('1')), fine, uses] },
			anyGuarded: { op: 'any', args: [bad, uses] },
			anyUnguarded: { op: 'any', args: [uses, bad] },
			anyThree: { op: 'any', args: [is('gt', noun('n'), int('1')), bad, uses] },
			negated: { op: 'not', args: [uses] },
			member: { op: 'in', args: [noun('n'), [int('-1'), narrow]] },
			memberLate: { op: 'in', args: [noun('n'), [int('0'), narrow]] },
			memberLeft: { op: 'in', args: [narrow, [int('0'), int('1')]] },
			named: { predicate: 'allUnguarded' },
			flagged: { op: 'eq', args: [noun('flag'), { op: 'if', condition: fine, then: yes, else: { formula: 'truthy' } }] },
		}
		const targets: Target[] = [
			...Object.keys(formulas)
				.flatMap((formula): Target[] => [{ kind: 'defined', formula }, { kind: 'range', formula }, { kind: 'defined', formula, assume: 'fine' }]),
			...Object.keys(predicates)
				.flatMap((predicate): Target[] => [{ kind: 'defined', predicate }, { kind: 'always', predicate }, { kind: 'never', predicate }, { kind: 'defined', predicate, assume: 'fine' }, { kind: 'always', predicate, assume: 'uses' }]),
			{ kind: 'range', formula: 'narrow' },
			{ kind: 'defined', formula: 'narrow' },
			{ kind: 'range', formula: 'narrow', assume: 'fine' },
			{ kind: 'defined', formula: 'truthy' },
		]
		const seen = compareWithEnumeration({
			nouns: {
				n: { type: { type: 'integer', min: '-1', max: '2' } },
				flag: { type: { type: 'boolean' } },
				items: { type: { type: 'list', maxItems: 2, fields: { gift: { type: 'boolean' } } } },
			},
			formulas: {
				narrow: { type: { type: 'integer', min: '0', max: '2' }, expression: noun('n') },
				truthy: { type: { type: 'boolean' }, expression: { op: 'if', condition: uses, then: yes, else: no } },
				...Object.fromEntries(Object.entries(formulas)
					.map(([name, expression]) => [name, { type: { type: 'integer' }, expression }])),
			},
			predicates: { fine: { predicate: fine }, ...Object.fromEntries(Object.entries(predicates)
				.map(([name, predicate]) => [name, { predicate }])) },
		}, targets)
		expect(seen['incomplete/budget'])
			.toBeUndefined()
		expect(seen['proved/linear'])
			.toBeGreaterThan(15)
		expect(seen['counterexample/linear'])
			.toBeGreaterThan(30)
	})

	it('encodes min, max, if, in and comparisons of booleans and enums', () => {
		const label = (value: string): ExpressionNode => ({ literal: { type: 'enum', value } })
		const positive = is('gt', noun('n'), int('0'))
		const formulas: Record<string, ExpressionFormula> = {
			least: { type: { type: 'decimal', scale: 1 }, expression: { op: 'min', args: [noun('n'), noun('d'), int('1')] } },
			most: { type: { type: 'decimal', scale: 1 }, expression: { op: 'max', args: [noun('n'), noun('d')] } },
			single: { type: { type: 'integer' }, expression: { op: 'max', args: [noun('n')] } },
			absolute: { type: { type: 'integer' }, expression: { op: 'if', condition: positive, then: noun('n'), else: { op: 'sub', args: [int('0'), noun('n')] } } },
			clamped: { type: { type: 'decimal', scale: 1, min: '0', max: '1' }, expression: { op: 'min', args: [int('1'), { op: 'max', args: [int('0'), noun('d')] }] } },
			tier: { type: { type: 'enum', values: ['low', 'mid', 'high'] }, expression: { op: 'if', condition: positive, then: label('high'), else: { op: 'if', condition: is('eq', noun('flag'), yes), then: label('mid'), else: noun('mode') } } },
			both: { type: { type: 'boolean' }, expression: { op: 'if', condition: positive, then: noun('flag'), else: no } },
			fee: { type: { type: 'decimal', scale: 1 }, expression: { op: 'if', condition: is('eq', ref('tier'), label('high')), then: dec('0.5'), else: noun('d') } },
		}
		const predicates: Record<string, ExpressionPredicate> = {
			leastAtMostMost: is('lte', ref('least'), ref('most')),
			leastIsMost: is('eq', ref('least'), ref('most')),
			leastBelowOne: is('lt', ref('least'), int('1')),
			mostAtLeastN: is('gte', ref('most'), noun('n')),
			mostAboveD: is('gt', ref('most'), noun('d')),
			singleIsN: is('eq', ref('single'), noun('n')),
			absoluteNonNegative: is('gte', ref('absolute'), int('0')),
			absoluteAtMostOne: is('lte', ref('absolute'), int('1')),
			absoluteDiffers: is('neq', ref('absolute'), noun('n')),
			clampedIsD: is('eq', ref('clamped'), noun('d')),
			tierHigh: is('eq', ref('tier'), label('high')),
			tierNotLow: is('neq', ref('tier'), label('low')),
			tierIsMode: is('eq', ref('tier'), noun('mode')),
			tierDiffersFromMode: is('neq', ref('tier'), noun('mode')),
			tierListed: { op: 'in', args: [ref('tier'), [label('mid'), label('high')]] },
			modeListed: { op: 'in', args: [noun('mode'), [label('low'), label('mid'), label('high')]] },
			bothIsFlag: is('eq', ref('both'), noun('flag')),
			bothDiffers: is('neq', ref('both'), noun('flag')),
			bothImpliesPositive: { op: 'any', args: [is('eq', ref('both'), no), positive] },
			nListed: { op: 'in', args: [noun('n'), [int('-1'), noun('d'), ref('absolute')]] },
			feeSmall: is('lte', ref('fee'), dec('0.4')),
			feeIsHalf: is('eq', ref('fee'), dec('0.5')),
			notBoth: { op: 'not', args: [{ op: 'all', args: [positive, is('eq', noun('flag'), yes)] }] },
		}
		const names = Object.keys(predicates)
		const targets: Target[] = [
			...names.flatMap((predicate): Target[] => [{ kind: 'always', predicate }, { kind: 'never', predicate }]),
			...names.map((predicate, index): Target => ({ kind: index % 2 ? 'always' : 'never', predicate, assume: names[(index + 7) % names.length]! })),
			{ kind: 'range', formula: 'clamped' },
			{ kind: 'range', formula: 'tier' },
		]
		const seen = compareWithEnumeration({
			nouns: {
				n: { type: { type: 'integer', min: '-2', max: '2' } },
				d: { type: { type: 'decimal', scale: 1, min: '-0.3', max: '1.2' } },
				flag: { type: { type: 'boolean' } },
				mode: { type: { type: 'enum', values: ['low', 'mid', 'high'] } },
			},
			formulas,
			predicates: Object.fromEntries(Object.entries(predicates)
				.map(([name, predicate]) => [name, { predicate }])),
		}, targets)
		expect(seen['incomplete/budget'])
			.toBeUndefined()
		expect(seen['proved/linear'])
			.toBeGreaterThan(8)
		expect(seen['counterexample/linear'])
			.toBeGreaterThan(30)
	})
})

/**
 * 在一份隨機的定義上隨機寫幾個性質：前提、第二組輸入（純量名詞換成新值、list 用 `map`）和 `holds`（比較兩次求值的公式、
 * Predicate 和名詞）。型別不合的丟掉，留下通過檢查的。
 */
function randomProperties(definition: ExpressionDefinition, seed: number): Record<string, ExpressionProperty> {
	const { int, chance, pick } = source(seed ^ 0x1B873593)
	const formulas = Object.keys(definition.formulas ?? {})
	const numeric = formulas.filter(name => definition.formulas![name]!.type.type !== 'boolean' && definition.formulas![name]!.type.type !== 'enum')
	const predicates = Object.keys(definition.predicates ?? {})
	const integer = (value: number): ExpressionNode => ({ literal: { type: 'integer', value: String(value) } })
	const tenth = (value: number): ExpressionNode => ({ literal: { type: 'decimal', value: fromUnits(BigInt(value), 1) } })
	const followUp = (): ExpressionProperty['followUp'] => {
		const entries: Record<string, ExpressionNode | ExpressionListMap> = {}
		if (chance(0.5))
			entries.n = pick<ExpressionNode>([{ op: 'add', args: [{ noun: 'n' }, integer(int(-1, 1))] }, integer(int(-1, 1)), { op: 'mul', args: [{ noun: 'n' }, integer(int(-1, 2))] }])
		if (chance(0.4))
			entries.d = pick<ExpressionNode>([{ op: 'add', args: [{ noun: 'd' }, tenth(int(-2, 2))] }, { noun: 'n' }, tenth(int(-1, 1))])
		if (chance(0.2))
			entries.flag = { literal: { type: 'boolean', value: chance(0.5) } }
		if (chance(0.2))
			entries.mode = { literal: { type: 'enum', value: pick(['x', 'y']) } }
		if (chance(0.5)) {
			entries.items = { op: 'map', set: {
				...(chance(0.8) ? { price: pick<ExpressionNode>([{ op: 'add', args: [{ field: 'price' }, tenth(int(-1, 1))] }, { noun: 'd' }, { op: 'sub', args: [tenth(0), { field: 'price' }] }]) } : {}),
				...(chance(0.4) ? { gift: pick<ExpressionNode>([{ literal: { type: 'boolean', value: chance(0.5) } }, { noun: 'flag' }]) } : {}),
			} }
			if (Object.keys((entries.items as ExpressionListMap).set).length === 0)
				delete entries.items
		}
		return entries
	}
	const holds = (depth: number): ExpressionPredicate => {
		const options = ['noun', ...(numeric.length ? ['formula', 'formula', 'formula'] : []), ...(predicates.length ? ['predicate', 'predicate', 'implies'] : []), ...(depth > 0 ? ['all', 'any', 'not'] : [])]
		switch (pick(options)) {
			case 'formula': {
				const name = pick(numeric)
				return { op: pick(comparisons), args: [{ formula: name, run: 'followUp' }, chance(0.8) ? { formula: name } : integer(int(-1, 1))] }
			}
			case 'predicate':
				return { predicate: pick(predicates), run: 'followUp' }
			case 'implies': {
				const name = pick(predicates)
				return { op: 'any', args: [{ op: 'not', args: [{ predicate: name }] }, { predicate: name, run: 'followUp' }] }
			}
			case 'all':
			case 'any':
				return { op: chance(0.5) ? 'all' : 'any', args: [holds(depth - 1), holds(depth - 1)] }
			case 'not':
				return { op: 'not', args: [holds(depth - 1)] }
			default:
				return { op: pick(comparisons), args: [{ noun: 'n', run: 'followUp' }, chance(0.5) ? { noun: 'n' } : { op: 'sum', list: 'items', of: { noun: 'n', run: 'followUp' } }] }
		}
	}
	const properties: Record<string, ExpressionProperty> = {}
	for (let index = 0; index < 4; index++) {
		const candidate: ExpressionProperty = {
			...(chance(0.4) ? { assume: predicates.length && chance(0.7) ? { predicate: pick(predicates) } : { op: pick(comparisons), args: [{ noun: 'n' }, integer(int(-1, 1))] } } : {}),
			...(chance(0.85) ? { followUp: followUp() } : {}),
			holds: { predicate: '' },
		}
		candidate.holds = candidate.followUp ? holds(1) : numeric.length ? { op: pick(comparisons), args: [{ formula: pick(numeric) }, integer(int(-1, 1))] } : { op: 'eq', args: [{ noun: 'n' }, integer(0)] }
		if (defineExpression({ ...definition, properties: { candidate } }).valid)
			properties[`q${index}`] = candidate
	}
	return properties
}

describe('property proofs on random small definitions (W-03b3 acceptance 5)', () => {
	it('agrees with evaluating the property on every input', () => {
		const seen: Record<string, number> = {}
		const count = (key: string): void => {
			seen[key] = (seen[key] ?? 0) + 1
		}
		fc.assert(fc.property(fc.integer({ min: 0, max: 2 ** 31 - 1 }), (seed) => {
			const base = randomDefinition(seed, { linear: true, small: true })
			fc.pre(defineExpression(base).valid)
			const definition = { ...base, properties: randomProperties(base, seed) }
			const defined = defineExpression(definition)
			if (!defined.valid)
				throw new Error(`${seed} ${JSON.stringify(defined.diagnostics)}`)
			const handle = defined.data
			for (const property of Object.keys(definition.properties)) {
				const nouns = getCompiled(handle)!.properties.get(property)!
				const outcomes = new Set(everyInput(definition, nouns)
					.map((inputs) => {
						const result = evaluateExpressionProperty(handle, property, inputs)
						if (!result.success)
							throw new Error(`${seed} ${property} ${JSON.stringify(result.diagnostics)}`)
						return result.outcome
					}))
				for (const kind of ['property', 'vacuous'] as const) {
					const expected = kind === 'property' ? outcomes.has('violated') : outcomes.has('violated') || outcomes.has('holds')
					const result = proveExpression(handle, { kind, property })
					const context = `${seed} ${kind} ${property} ${JSON.stringify(definition.properties[property])} ${JSON.stringify(result)}`
					if (result.status === 'incomplete' && result.reason === 'budget') {
						count('incomplete/budget')
						continue
					}
					expect(result.status, context)
						.toBe(expected ? 'counterexample' : 'proved')
					count(`${kind}/${result.status}/${(result as { method: string }).method}`)
					if (result.status !== 'counterexample')
						continue
					expect(Object.keys(result.inputs), context)
						.toEqual(nouns)
					const check = evaluateExpressionProperty(handle, property, result.inputs)
					expect(check.success && (check.outcome === 'violated' || (kind === 'vacuous' && check.outcome === 'holds')), context)
						.toBe(true)
				}
			}
		}), { numRuns: 150, seed: 20261216 })
		// 每一種結果都要比到，不然測試沒有比到東西。
		for (const key of ['property/proved/interval', 'property/proved/linear', 'property/counterexample/linear', 'vacuous/proved/linear', 'vacuous/counterexample/linear']) {
			expect(seen[key], key)
				.toBeGreaterThan(50)
		}
		const total = Object.values(seen)
			.reduce((sum, value) => sum + value, 0)
		expect((seen['incomplete/budget'] ?? 0) * 100)
			.toBeLessThanOrEqual(total)
	}, 60_000)
})
