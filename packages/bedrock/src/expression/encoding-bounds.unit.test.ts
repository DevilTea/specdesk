import type { Random } from '../../tests/expression/oracles/optional-values'
import type { LinearFormula } from '../core/linear-integer'
import type { CompiledExpression } from './definition'
import type { ExpressionDefinition, ExpressionNode, ExpressionPredicate } from './index'
import { describe, expect, it } from 'vitest'
import { randomOf, randomDefinition as randomOptional } from '../../tests/expression/oracles/optional-values'
import { randomDefinition as randomRecords } from '../../tests/expression/oracles/records'
import { conjunction, negate, satisfiableWith } from '../core/linear-integer'
import { compileExpression, getCompiled } from './definition'
import { checkExpression, defineExpression, evaluateExpression, proveExpression } from './index'
import { encodeExpression, Unsupported } from './linear'
import { rangesOf } from './ranges'
import { coreOf } from './record-map'
import { generator, inputsOf, repairedSamples, samplesOf, spaceOf } from './samples'

// 線性編碼的輔助變數照 `raw` 的值域訂上下界。值域漏掉編碼算得出來的值時，限制會排除合法的輸入，剩下的裡面找不到反例，不成立的主張就「證得出來」。
// 這裡不等剛好碰到反例，抽到的每一組合法輸入，不管求值成不成功，都查兩件事：
// 1. 代進編碼的限制要有解。
// 2. 值域說不可能的（成立、不成立、有值、沒有值），再加上那個結論就要無解。值域說錯時不一定會排除輸入，這一項在排除之前就看得出來。

const noun = (name: string, ...follow: string[]): ExpressionNode => ({ noun: name, ...(follow.length > 0 ? { follow } : {}) })
const formula = (name: string, ...follow: string[]): ExpressionNode => ({ formula: name, ...(follow.length > 0 ? { follow } : {}) })
const integer = (value: number): ExpressionNode => ({ literal: { type: 'integer', value: String(value) } })
const present = (node: ExpressionNode): ExpressionPredicate => ({ op: 'isPresent', args: [node] })
const compared = (op: 'eq' | 'gte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })

function define(definition: unknown) {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

/** 編碼的限制排除掉的合法輸入，和值域說不可能、編碼卻算得出來的結論；翻不進線性編碼的定義不算。 */
function disagreements(definition: unknown, seed: number, count: number): { readonly checked: number, readonly found: readonly string[] } {
	const handle = define(definition)
	const { compiled } = coreOf(handle, getCompiled(handle)!)
	const { formulas = {}, predicates = {} } = compiled.definition
	const found: string[] = []
	let checked = 0
	for (const [kind, name] of [...Object.keys(formulas)
		.map(item => ['formulas', item] as const), ...Object.keys(predicates)
		.map(item => ['predicates', item] as const)]) {
		let encoding
		try {
			encoding = encodeExpression(compiled, rangesOf(compiled, 'raw'), { formulas: [], predicates: [], [kind]: [name] }, { maxVariables: 5_000, maxSize: 100_000 })
		}
		catch (error) {
			if (error instanceof Unsupported)
				continue
			throw error
		}
		const space = spaceOf(compiled, compiled.dependencies[kind][name]!.transitiveNouns, [])
		const samples = repairedSamples(space, samplesOf(space, generator(String(seed)), 0))
		const budget = { nodes: 1_000, cases: 1_000, work: 200_000 }
		const raw = rangesOf(compiled, 'raw')
		const impossible: readonly (readonly [string, LinearFormula])[] = [
			...[...encoding.predicates].flatMap(([item, { truth }]) => {
				const { mayBeTrue, mayBeFalse } = raw.predicates.get(item)!.range
				return [...(mayBeTrue ? [] : [[`${item} is true`, truth] as const]), ...(mayBeFalse ? [] : [[`${item} is false`, negate(truth)] as const])]
			}),
			...[...encoding.formulas].flatMap(([item, { present: given }]) => {
				const { mayBePresent, mayBeAbsent } = raw.formulas.get(item)!
				return [...(mayBePresent ? [] : [[`${item} has a value`, given] as const]), ...(mayBeAbsent ? [] : [[`${item} has no value`, negate(given)] as const])]
			}),
		]
		for (let index = 0; index < count; index++) {
			const inputs = inputsOf(space, samples.next().value!)
			const known = encoding.known(inputs)
			const status = satisfiableWith(encoding.variables, conjunction(encoding.constraints), known, budget)
			if (status === 'unsat')
				found.push(JSON.stringify(['excluded', kind, name, inputs]))
			for (const [conclusion, holds] of impossible) {
				if (satisfiableWith(encoding.variables, conjunction([...encoding.constraints, holds]), known, budget) === 'sat')
					found.push(JSON.stringify([conclusion, kind, name, inputs]))
			}
			if (status !== 'unknown')
				checked++
		}
	}
	return { checked, found }
}

/**
 * 永遠或有時求不出值的公式一個讀一個。其他隨機對照的產生器很少造得出「必填、而且一定沒有值」的公式，條件又要讀它，輔助變數的界才會看錯。
 * `records` 時公式是 `record`，少寫的欄位就是沒有值。
 */
function randomMissing(random: Random, records: boolean): ExpressionDefinition {
	const type = (optional: boolean) => ({ type: 'integer', min: '0', max: '9', ...(optional ? { optional: true } : {}) }) as const
	const whole = (optional: boolean) => records ? { type: 'record', fields: { m: type(false), k: type(random.chance(50)) }, ...(optional ? { optional: true } : {}) } as const : type(optional)
	const nouns = { a: { type: type(false) }, b: { type: type(true) }, r: { type: whole(random.chance(50)) } }
	const formulas: Record<string, { type: ReturnType<typeof whole>, expression: ExpressionNode }> = {}
	function scalar(depth: number): ExpressionNode {
		const read = random.pick([noun('a'), noun('b'), records ? noun('r', random.pick(['m', 'k'])) : noun('r'), ...Object.keys(formulas)
			.flatMap(name => records ? [formula(name, 'm'), formula(name, 'k')] : [formula(name), formula(name)])])
		const roll = random.int(depth <= 0 ? 4 : 9)
		if (roll === 0)
			return integer(random.int(40))
		if (roll <= 3)
			return read
		if (roll === 4)
			return { op: 'max', args: [scalar(depth - 1), scalar(depth - 1)] }
		if (roll === 5)
			return { op: 'coalesce', args: [scalar(depth - 1), scalar(depth - 1)] }
		return { op: 'if', condition: truth(depth - 1), then: scalar(depth - 1), else: scalar(depth - 1) }
	}
	function truth(depth: number): ExpressionPredicate {
		const roll = random.int(depth <= 0 ? 4 : 8)
		if (roll <= 1) {
			return present(records && random.chance(50)
				? random.pick([noun('r'), ...Object.keys(formulas)
						.map(name => formula(name))])
				: scalar(0))
		}
		if (roll <= 3)
			return { op: random.pick(['eq', 'gte', 'lt'] as const), args: [scalar(depth - 1), scalar(depth - 1)] }
		return roll === 7 ? { op: 'not', args: [truth(depth - 1)] } : { op: random.pick(['all', 'any'] as const), args: [truth(depth - 1), truth(depth - 1)] }
	}
	for (const name of ['f', 'g', 'h'].slice(0, 1 + random.int(3))) {
		const value = (): ExpressionNode => records ? random.chance(70) ? { record: { ...(random.chance(60) ? { m: scalar(1) } : {}), ...(random.chance(60) ? { k: scalar(1) } : {}) } } : noun('r') : scalar(1)
		// `a` 必填，所以這個條件一定成立：公式一定沒有值，型別檢查看不出來。
		const condition = random.chance(60) ? present(noun('a')) : truth(1)
		formulas[name] = { type: whole(random.chance(25)), expression: { op: 'if', condition, then: random.chance(60) ? { absent: true } : value(), else: value() } }
	}
	return { nouns, formulas, predicates: { p: { predicate: truth(3) }, q: { predicate: truth(3) } } } as ExpressionDefinition
}

describe('the bounds of the linear encoding', () => {
	const range = { type: 'integer', min: '0', max: '1000000' } as const
	const nouns = { a: { type: range }, b: { type: range }, x: { type: range } }
	const hit = compared('eq', { op: 'mul', args: [integer(3), noun('a')] }, { op: 'add', args: [{ op: 'mul', args: [integer(7), noun('b')] }, integer(11)] })
	/** 只有 `hit` 時成立；`asked` 讀一個永遠求不出值的公式，所以 `if` 的第一支只有求值失敗時才走得到。 */
	const claims = (asked: ExpressionPredicate, first = hit): ExpressionDefinition['predicates'] => ({ p: { predicate: { op: 'any', args: [first, compared('gte', { op: 'if', condition: { op: 'all', args: [hit, asked] }, then: integer(2_000_000), else: noun('a') }, integer(3_000_000))] } } })
	const never = { op: 'if', condition: present(noun('a')), then: { absent: true }, else: noun('x') } as const
	const required = { type: 'record', fields: { m: range, k: range } } as const
	const loose = { type: 'record', fields: { m: { ...range, optional: true }, k: { ...range, optional: true } } } as const
	const partial = { type: required, expression: { op: 'if', condition: present(noun('a')), then: { record: { m: noun('a') } }, else: noun('r') } } as const
	/** 整筆比的時候，成立的那一支也讀了 `s` 的每個欄位，證明才沒有別的地方找得到反例。 */
	const whole: ExpressionPredicate = { op: 'all', args: [hit, present(noun('s', 'k')), present(noun('s', 'm')), compared('eq', noun('s', 'm'), noun('a')), compared('eq', noun('s', 'k'), noun('r', 'k'))] }
	const records = { a: { type: range }, b: { type: range }, r: { type: required }, s: { type: loose } }

	it.each<[string, ExpressionDefinition, Record<string, unknown>]>([
		['a scalar formula', { nouns, formulas: { f: { type: range, expression: never } }, predicates: claims(present(formula('f'))) }, {}],
		['a formula that reads one', { nouns, formulas: { f: { type: range, expression: never }, g: { type: range, expression: formula('f') } }, predicates: claims(present(formula('g'))) }, {}],
		['a record compared as a whole', { nouns: records, formulas: { f: partial }, predicates: claims(compared('eq', noun('s'), formula('f')), whole) } as never, { r: { m: '0', k: '0' }, s: { m: '6', k: '0' } }],
		['a field of a record', { nouns: records, formulas: { f: partial }, predicates: claims(present(formula('f', 'k'))) } as never, { r: { m: '0', k: '0' }, s: {} }],
	])('keep the inputs where %s never has a value', (_, definition, others) => {
		const handle = define(definition)
		const inputs = { a: '6', b: '1', x: '0', ...others }
		const known = Object.fromEntries(Object.keys(definition.nouns)
			.map(name => [name, inputs[name as keyof typeof inputs]]))
		expect(evaluateExpression(handle, known, { formulas: [], predicates: ['p'] }))
			.toMatchObject({ success: true, predicates: { p: { status: 'value', value: true } } })
		for (const result of [proveExpression(handle, { kind: 'never', predicate: 'p' }), checkExpression(handle, { kind: 'never', predicate: 'p' })]) {
			expect(result)
				.toMatchObject({ status: 'counterexample' })
		}
	})

	it('take what must have a value as present, the way the encoding does', () => {
		const handle = define({ nouns, formulas: { f: { type: range, expression: never }, g: { type: { ...range, optional: true }, expression: never } } })
		const compiled = getCompiled(handle)!
		const missing = { op: 'checked', arg: { absent: true }, required: 'f.a' } as const
		// 編碼：沒有值寫在 `ok`，`present` 是成立。求值成功時（`refined`）照舊不可能有值；可以不給的公式兩邊都是沒有值。
		for (const node of [formula('f'), missing]) {
			expect(rangesOf(compiled, 'raw')
				.analyzed(node))
				.toMatchObject({ mayFail: true, mayBeAbsent: false, mayBePresent: true })
			expect(rangesOf(compiled, 'refined')
				.analyzed(node))
				.toMatchObject({ mayFail: true, mayBeAbsent: false, mayBePresent: false })
		}
		expect(rangesOf(compiled, 'raw')
			.analyzed(formula('g')))
			.toMatchObject({ mayFail: false, mayBeAbsent: true, mayBePresent: false })
	})

	it('cover the operands of coalesce behind one that must have a value and has none', () => {
		// 作者寫不出 `checked`，展開 `record` 時現在也不會放在這裡；直接編內部的定義。
		const compiled = compileExpression({ nouns: { b: { type: { type: 'integer', min: '0', max: '1', optional: true } }, y: { type: { type: 'integer', min: '5', max: '9' } } }, formulas: { f: { type: { type: 'integer' }, expression: { op: 'coalesce', args: [noun('b'), { op: 'checked', arg: { absent: true }, required: 'x' }, noun('y')] } } } }, {} as never) as CompiledExpression
		const encoding = encodeExpression(compiled, rangesOf(compiled, 'raw'), { formulas: ['f'], predicates: [] }, { maxVariables: 100, maxSize: 100_000 })
		expect(satisfiableWith(encoding.variables, conjunction(encoding.constraints), encoding.known({ b: null, y: '7' }), { nodes: 1_000, cases: 1_000, work: 200_000 }))
			.toBe('sat')
	})

	// `ENCODING_BOUNDS_SEED` 是第一個種子，`ENCODING_BOUNDS_CASES` 是每一種產生器幾份定義。
	const first = Number(process.env.ENCODING_BOUNDS_SEED ?? 1)
	const cases = Number(process.env.ENCODING_BOUNDS_CASES ?? 300)
	it.each<[string, (random: Random) => unknown]>([
		['formulas that never have a value', random => randomMissing(random, false)],
		['records that never have a value', random => randomMissing(random, true)],
		['optional values', randomOptional],
		['records', randomRecords],
	])('agree with the ranges on random definitions with %s', (_, random) => {
		let checked = 0
		const found: string[] = []
		for (let index = 0; index < cases; index++) {
			const seed = first * 1_000_000 + index
			const definition = random(randomOf(seed))
			if (!defineExpression(definition).valid)
				continue
			const result = disagreements(definition, seed, 6)
			checked += result.checked
			if (result.found.length > 0)
				found.push(`${seed} ${result.found[0]} ${JSON.stringify(definition)}`)
		}
		expect(found.slice(0, 3), `${found.length} definitions`)
			.toEqual([])
		expect(checked)
			.toBeGreaterThan(cases * 5)
	}, 60_000)
})
