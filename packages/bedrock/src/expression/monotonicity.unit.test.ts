// 結構上的單調性（W-03b3 驗收 2；D347 第 1 點 (b)、11 §6）：每一條規則各有例子，列出來的方向另外用「把每一對輸入都求
// 一次」確認；推不出來的不列。
import type { ExpressionMonotonicity } from './monotonicity'
import type { ExpressionDefinition, ExpressionInputs, ExpressionInputValue, ExpressionNode, ExpressionPredicate, ExpressionScalarType } from './types'
import { describe, expect, it } from 'vitest'
import { compareDecimal } from '../core/lattice'
import { defineExpression, getExpressionDependencies } from './definition'
import { evaluateExpression } from './evaluation'
import { analyzeExpressionMonotonicity } from './monotonicity'

const int = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
const noun = (name: string): ExpressionNode => ({ noun: name })
const ref = (name: string): ExpressionNode => ({ formula: name })
const field = (name: string): ExpressionNode => ({ field: name })
const is = (op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const when = (condition: ExpressionPredicate, then: ExpressionNode, otherwise: ExpressionNode): ExpressionNode => ({ op: 'if', condition, then, else: otherwise })
const add = (a: ExpressionNode, b: ExpressionNode): ExpressionNode => ({ op: 'add', args: [a, b] })
const sub = (a: ExpressionNode, b: ExpressionNode): ExpressionNode => ({ op: 'sub', args: [a, b] })
const mul = (a: ExpressionNode, b: ExpressionNode): ExpressionNode => ({ op: 'mul', args: [a, b] })
const div = (a: ExpressionNode, b: ExpressionNode): ExpressionNode => ({ op: 'div', args: [a, b], scale: 0, rounding: 'half-up' })
const total = (of: ExpressionNode, where?: ExpressionPredicate): ExpressionNode => ({ op: 'sum', list: 'items', of, ...(where ? { where } : {}) })
const integer = (min: string, max: string) => ({ type: 'integer' as const, min, max })
const whole = { type: 'integer' as const }
const yes: ExpressionNode = { literal: { type: 'boolean', value: true } }
const no: ExpressionNode = { literal: { type: 'boolean', value: false } }

const nouns: ExpressionDefinition['nouns'] = {
	price: { type: integer('0', '3') },
	qty: { type: integer('0', '3') },
	coupon: { type: integer('0', '3') },
	count: { type: integer('1', '3') },
	debt: { type: integer('-3', '-1') },
	drift: { type: integer('-2', '2') },
	vip: { type: { type: 'boolean' } },
	items: { type: { type: 'list', maxItems: 2, fields: { amount: integer('0', '2'), loss: integer('-2', '0'), swing: integer('-1', '1'), gift: { type: 'boolean' } } } },
}

function analyzed(formulas: NonNullable<ExpressionDefinition['formulas']>, predicates?: ExpressionDefinition['predicates']) {
	const definition: ExpressionDefinition = { nouns, formulas, ...(predicates ? { predicates } : {}) }
	const defined = defineExpression(definition)
	if (!defined.valid)
		throw new Error(JSON.stringify(defined.diagnostics))
	const result = analyzeExpressionMonotonicity(defined.data)
	if (!result.success)
		throw new Error(JSON.stringify(result.diagnostics))
	return { definition, handle: defined.data, monotonic: result.monotonic }
}

/** 一個公式的結果寫成好比對的字串：`名詞 ↑`、`list.欄位 ↓`、`list+ ↑`（多一筆）。 */
function shown(monotonic: readonly ExpressionMonotonicity[], formula: string): string[] {
	return monotonic.filter(entry => entry.formula === formula)
		.map(entry => `${entry.noun}${entry.field === undefined ? (nouns[entry.noun]!.type.type === 'list' ? '+' : '') : `.${entry.field}`} ${entry.direction === 'nondecreasing' ? '↑' : '↓'}`)
}

function domain(type: ExpressionScalarType): readonly (string | boolean)[] {
	if (type.type === 'boolean')
		return [false, true]
	if (type.type === 'enum')
		return type.values
	const values: string[] = []
	const { min, max } = type as Extract<ExpressionScalarType, { type: 'integer' | 'decimal' | 'money' }>
	for (let value = Number(min); value <= Number(max); value++)
		values.push(String(value))
	return values
}

function product<T>(choices: readonly (readonly T[])[]): T[][] {
	return choices.reduce<T[][]>((rows, options) => rows.flatMap(row => options.map(option => [...row, option])), [[]])
}

type Row = Readonly<Record<string, string | boolean>>

/** 每一種列；公式沒用到的欄位固定成第一個值，不然配對多到跑不完。 */
function everyRow(fields: Readonly<Record<string, ExpressionScalarType>>, used: ReadonlySet<string>): Row[] {
	const names = Object.keys(fields)
	return product(names.map(name => used.has(name)
		? domain(fields[name]!)
		: domain(fields[name]!)
				.slice(0, 1)))
		.map(row => Object.fromEntries(names.map((name, index) => [name, row[index]!])))
}

function everyInput(names: readonly string[], used: ReadonlySet<string>): ExpressionInputs[] {
	const choices = names.map((name): readonly ExpressionInputValue[] => {
		const type = nouns[name]!.type
		if (type.type !== 'list')
			return domain(type as ExpressionScalarType)
		const rows = everyRow(type.fields as Readonly<Record<string, ExpressionScalarType>>, used)
		return Array.from({ length: type.maxItems! + 1 }, (_, length) => product(Array.from<Row[]>({ length })
			.fill(rows)))
			.flat()
	})
	return product(choices)
		.map(row => Object.fromEntries(names.map((name, index) => [name, row[index]!])))
}

/** 比這組輸入「大」的每一組輸入：那個名詞或欄位換成更大的值，或 list 多一筆。 */
function larger(inputs: ExpressionInputs, entry: Pick<ExpressionMonotonicity, 'noun' | 'field'>, used: ReadonlySet<string>): ExpressionInputs[] {
	const type = nouns[entry.noun]!.type
	if (type.type !== 'list') {
		return domain(type as ExpressionScalarType)
			.filter(value => Number(value) > Number(inputs[entry.noun]))
			.map(value => ({ ...inputs, [entry.noun]: value }))
	}
	const rows = inputs[entry.noun] as readonly Row[]
	if (entry.field === undefined) {
		return rows.length < type.maxItems!
			? everyRow(type.fields as Readonly<Record<string, ExpressionScalarType>>, used)
					.map(row => ({ ...inputs, [entry.noun]: [...rows, row] }))
			: []
	}
	return rows.flatMap((row, index) => domain(type.fields[entry.field!] as ExpressionScalarType)
		.filter(value => Number(value) > Number(row[entry.field!]))
		.map(value => ({ ...inputs, [entry.noun]: rows.map((other, position) => position === index ? { ...other, [entry.field!]: value } : other) })))
}

/** 一個公式（連同它引用的公式）讀到的欄位。 */
function fieldsOf(definition: ExpressionDefinition, formula: string, seen = new Set<string>()): Set<string> {
	const text = JSON.stringify(definition.formulas![formula]!.expression)
	const fields = new Set(Array.from(text.matchAll(/"field":"([^"]+)"/g), match => match[1]!))
	for (const [, other] of text.matchAll(/"formula":"([^"]+)"/g)) {
		if (seen.has(other!))
			continue
		seen.add(other!)
		for (const name of fieldsOf(definition, other!, seen))
			fields.add(name)
	}
	return fields
}

/**
 * 把一個公式對一個輸入的每一對「小、大」都求一次，回傳看到的走向：`up` 是有一對變大、`down` 是有一對變小（兩次都求得
 * 出值的才算）。
 */
function observed(context: ReturnType<typeof analyzed>, formula: string, entry: Pick<ExpressionMonotonicity, 'noun' | 'field'>): { up: boolean, down: boolean } {
	const names = getExpressionDependencies(context.handle)!.formulas[formula]!.transitiveNouns
	const used = fieldsOf(context.definition, formula)
	const valueOf = (inputs: ExpressionInputs): string | undefined => {
		const result = evaluateExpression(context.handle, inputs, { formulas: [formula], predicates: [] })
		if (!result.success)
			throw new Error(JSON.stringify(result.diagnostics))
		const item = result.formulas[formula]!
		return item.status === 'value' ? (item.value as { value: unknown }).value as string : undefined
	}
	const seen = { up: false, down: false }
	for (const inputs of everyInput(names, used)) {
		const before = valueOf(inputs)
		if (before === undefined)
			continue
		for (const other of larger(inputs, entry, used)) {
			const after = valueOf(other)
			if (after === undefined)
				continue
			const order = compareDecimal(before, after)
			seen.up ||= order < 0
			seen.down ||= order > 0
		}
	}
	return seen
}

/** 列出來的每個方向都沒有相反的配對，而且真的有變動的配對（不然只是和它無關）。 */
function confirm(context: ReturnType<typeof analyzed>): void {
	for (const entry of context.monotonic) {
		const seen = observed(context, entry.formula, entry)
		expect(seen, JSON.stringify(entry))
			.toEqual(entry.direction === 'nondecreasing' ? { up: true, down: false } : { up: false, down: true })
	}
}

describe('sums, differences, min, max and rounding', () => {
	const context = () => analyzed({
		plus: { type: whole, expression: add(noun('price'), noun('qty')) },
		minus: { type: whole, expression: sub(noun('price'), noun('coupon')) },
		cancels: { type: whole, expression: sub(noun('price'), noun('price')) },
		least: { type: whole, expression: { op: 'min', args: [noun('price'), sub(int('3'), noun('coupon')), int('2')] } },
		most: { type: whole, expression: { op: 'max', args: [noun('price'), sub(int('1'), noun('coupon'))] } },
		halved: { type: whole, expression: { op: 'round', arg: { op: 'mul', args: [noun('price'), { literal: { type: 'decimal', value: '0.5' } }] }, scale: 0, rounding: 'half-even' } },
		viaReference: { type: integer('-3', '3'), expression: sub(int('0'), ref('minus')) },
		constant: { type: whole, expression: int('7') },
	})

	it('keeps the direction through add, min, max and round, and turns it around on the right of sub', () => {
		expect(shown(context().monotonic, 'plus'))
			.toEqual(['price ↑', 'qty ↑'])
		expect(shown(context().monotonic, 'minus'))
			.toEqual(['coupon ↓', 'price ↑'])
		expect(shown(context().monotonic, 'least'))
			.toEqual(['coupon ↓', 'price ↑'])
		expect(shown(context().monotonic, 'most'))
			.toEqual(['coupon ↓', 'price ↑'])
		expect(shown(context().monotonic, 'halved'))
			.toEqual(['price ↑'])
	})

	it('follows a referenced formula', () => {
		expect(shown(context().monotonic, 'viaReference'))
			.toEqual(['coupon ↑', 'price ↓'])
	})

	it('lists nothing when the two sides disagree or the formula does not depend on any input', () => {
		expect(shown(context().monotonic, 'cancels'))
			.toEqual([])
		expect(shown(context().monotonic, 'constant'))
			.toEqual([])
	})

	it('lists entries in the order of the formulas, then noun and field', () => {
		expect(context().monotonic.slice(0, 4))
			.toEqual([
				{ formula: 'plus', noun: 'price', direction: 'nondecreasing' },
				{ formula: 'plus', noun: 'qty', direction: 'nondecreasing' },
				{ formula: 'minus', noun: 'coupon', direction: 'nonincreasing' },
				{ formula: 'minus', noun: 'price', direction: 'nondecreasing' },
			])
	})

	it('agrees with every pair of inputs', () => confirm(context()), 30_000)
})

describe('products and quotients', () => {
	const context = () => analyzed({
		subtotal: { type: whole, expression: mul(noun('price'), noun('qty')) },
		square: { type: whole, expression: mul(noun('price'), noun('price')) },
		debtSquare: { type: whole, expression: mul(noun('debt'), noun('debt')) },
		minusSquare: { type: whole, expression: mul(noun('price'), sub(int('0'), noun('price'))) },
		driftSquare: { type: whole, expression: mul(noun('drift'), noun('drift')) },
		owed: { type: whole, expression: mul(noun('drift'), noun('debt')) },
		tripled: { type: whole, expression: mul(int('-3'), noun('price')) },
		opposed: { type: whole, expression: mul(noun('price'), sub(int('3'), noun('price'))) },
		share: { type: whole, expression: div(noun('price'), noun('count')) },
		perDebt: { type: whole, expression: div(noun('price'), noun('debt')) },
		driftShare: { type: whole, expression: div(noun('drift'), noun('count')) },
		overDrift: { type: whole, expression: div(noun('price'), noun('drift')) },
		inverse: { type: whole, expression: div(int('6'), noun('count')) },
		ratio: { type: whole, expression: div(noun('count'), noun('count')) },
		growing: { type: whole, expression: div(mul(noun('count'), noun('count')), sub(int('4'), noun('count'))) },
	})

	it('needs the sign of the other factor', () => {
		expect(shown(context().monotonic, 'subtotal'))
			.toEqual(['price ↑', 'qty ↑'])
		// drift 可能是正的也可能是負的：debt 變大時 drift × debt 往哪邊走不一定。
		expect(shown(context().monotonic, 'owed'))
			.toEqual(['drift ↓'])
		expect(shown(context().monotonic, 'tripled'))
			.toEqual(['price ↓'])
	})

	it('handles the same input on both sides when the signs are known', () => {
		expect(shown(context().monotonic, 'square'))
			.toEqual(['price ↑'])
		expect(shown(context().monotonic, 'debtSquare'))
			.toEqual(['debt ↓'])
		expect(shown(context().monotonic, 'minusSquare'))
			.toEqual(['price ↓'])
		expect(shown(context().monotonic, 'driftSquare'))
			.toEqual([])
		// 兩個非負的因數一個變大、一個變小。
		expect(shown(context().monotonic, 'opposed'))
			.toEqual([])
	})

	it('turns the direction around for the divisor, and needs the divisor on one side of zero', () => {
		expect(shown(context().monotonic, 'share'))
			.toEqual(['count ↓', 'price ↑'])
		expect(shown(context().monotonic, 'perDebt'))
			.toEqual(['debt ↓', 'price ↓'])
		// 被除數的正負號不知道：除數變大時往哪邊走不一定。
		expect(shown(context().monotonic, 'driftShare'))
			.toEqual(['drift ↑'])
		expect(shown(context().monotonic, 'overDrift'))
			.toEqual([])
		expect(shown(context().monotonic, 'inverse'))
			.toEqual(['count ↓'])
		expect(shown(context().monotonic, 'ratio'))
			.toEqual([])
		// 被除數變大、除數變小（都是正的）。
		expect(shown(context().monotonic, 'growing'))
			.toEqual(['count ↑'])
	})

	it('agrees with every pair of inputs', () => confirm(context()), 30_000)

	it('leaves out only directions that really go both ways, or that it cannot see', () => {
		expect(observed(context(), 'driftSquare', { noun: 'drift' }))
			.toEqual({ up: true, down: true })
		expect(observed(context(), 'owed', { noun: 'debt' }))
			.toEqual({ up: true, down: true })
		expect(observed(context(), 'opposed', { noun: 'price' }))
			.toEqual({ up: true, down: true })
		expect(observed(context(), 'driftShare', { noun: 'count' }))
			.toEqual({ up: true, down: true })
		expect(observed(context(), 'overDrift', { noun: 'drift' }))
			.toEqual({ up: true, down: true })
		expect(observed(context(), 'overDrift', { noun: 'price' }))
			.toEqual({ up: true, down: true })
		// count ÷ count 永遠是 1：結構上看不出來。
		expect(observed(context(), 'ratio', { noun: 'count' }))
			.toEqual({ up: false, down: false })
	}, 30_000)
})

describe('conditions', () => {
	const context = () => analyzed({
		shipping: { type: whole, expression: when(is('eq', noun('vip'), yes), int('0'), add(noun('price'), int('1'))) },
		fee: { type: whole, expression: when(is('gte', noun('price'), int('2')), int('0'), int('3')) },
		either: { type: whole, expression: when(is('eq', noun('vip'), yes), noun('price'), sub(int('0'), noun('price'))) },
		gated: { type: whole, expression: when(is('gte', noun('qty'), int('2')), noun('price'), mul(noun('price'), int('2'))) },
		named: { type: whole, expression: when({ predicate: 'many' }, noun('price'), noun('coupon')) },
		listed: { type: whole, expression: when({ op: 'in', args: [noun('coupon'), [int('1'), noun('qty')]] }, noun('price'), int('0')) },
		combined: { type: whole, expression: when({ op: 'all', args: [{ op: 'not', args: [{ predicate: 'many' }] }, { op: 'any', args: [is('gt', noun('coupon'), int('1'))] }] }, noun('price'), int('0')) },
		flag: { type: { type: 'boolean' }, expression: when(is('gte', noun('price'), int('2')), yes, no) },
		byFlag: { type: whole, expression: when(is('eq', ref('flag'), yes), noun('qty'), int('0')) },
		reset: { type: whole, expression: when(is('gte', noun('price'), int('2')), int('0'), noun('price')) },
		listedBoth: { type: whole, expression: when({ op: 'in', args: [noun('coupon'), [int('1'), noun('qty')]] }, add(noun('coupon'), noun('qty')), int('0')) },
	}, { many: { predicate: is('gte', noun('qty'), int('2')) } })

	it('takes both branches when the condition does not depend on the input', () => {
		expect(shown(context().monotonic, 'shipping'))
			.toEqual(['price ↑'])
		expect(shown(context().monotonic, 'gated'))
			.toEqual(['price ↑'])
		expect(shown(context().monotonic, 'either'))
			.toEqual([])
	})

	it('lists nothing for an input the condition depends on, also through named predicates, in, all, any, not and formulas', () => {
		expect(shown(context().monotonic, 'fee'))
			.toEqual([])
		expect(shown(context().monotonic, 'named'))
			.toEqual(['coupon ↑', 'price ↑'])
		expect(shown(context().monotonic, 'listed'))
			.toEqual(['price ↑'])
		expect(shown(context().monotonic, 'combined'))
			.toEqual(['price ↑'])
		expect(shown(context().monotonic, 'byFlag'))
			.toEqual(['qty ↑'])
		// 分支裡的方向再清楚，條件一和那個輸入有關就不列。
		expect(shown(context().monotonic, 'reset'))
			.toEqual([])
		expect(shown(context().monotonic, 'listedBoth'))
			.toEqual([])
	})

	it('lists only numeric formulas', () => {
		expect(shown(context().monotonic, 'flag'))
			.toEqual([])
	})

	it('agrees with every pair of inputs', () => confirm(context()), 30_000)

	it('leaves out only directions that really go both ways, or that it cannot see', () => {
		expect(observed(context(), 'gated', { noun: 'qty' }))
			.toEqual({ up: false, down: true })
		expect(observed(context(), 'either', { noun: 'price' }))
			.toEqual({ up: true, down: true })
		expect(observed(context(), 'byFlag', { noun: 'price' }))
			.toEqual({ up: true, down: false })
		expect(observed(context(), 'reset', { noun: 'price' }))
			.toEqual({ up: true, down: true })
		expect(observed(context(), 'listedBoth', { noun: 'qty' }))
			.toEqual({ up: true, down: true })
		expect(observed(context(), 'listedBoth', { noun: 'coupon' }))
			.toEqual({ up: true, down: true })
	})
})

describe('sums over a list', () => {
	const paid = is('eq', field('gift'), no)
	const context = () => analyzed({
		amounts: { type: whole, expression: total(field('amount')) },
		losses: { type: whole, expression: total(field('loss')) },
		swings: { type: whole, expression: total(field('swing')) },
		paid: { type: whole, expression: total(field('amount'), paid) },
		large: { type: whole, expression: total(field('amount'), is('gte', field('amount'), int('2'))) },
		priced: { type: whole, expression: total(mul(field('amount'), noun('price'))) },
		gated: { type: whole, expression: total(field('amount'), is('gte', noun('price'), int('2'))) },
		net: { type: whole, expression: sub(total(field('amount')), total(field('loss'))) },
		withTotal: { type: whole, expression: total(add(field('amount'), ref('amounts'))) },
		minusTotal: { type: whole, expression: total(sub(field('amount'), ref('amounts'))) },
		whenLarge: { type: whole, expression: total(int('1'), is('gte', ref('amounts'), int('2'))) },
		lossPlusTotal: { type: whole, expression: total(add(field('loss'), ref('losses'))) },
		howMany: { type: whole, expression: total(int('1')) },
		floored: { type: whole, expression: total({ op: 'max', args: [int('0'), add(int('2'), ref('losses'))] }) },
	})

	it('moves with a field of one item, and with one more item when the sign of the term is known', () => {
		expect(shown(context().monotonic, 'amounts'))
			.toEqual(['items+ ↑', 'items.amount ↑'])
		expect(shown(context().monotonic, 'losses'))
			.toEqual(['items+ ↓', 'items.loss ↑'])
		expect(shown(context().monotonic, 'swings'))
			.toEqual(['items.swing ↑'])
		expect(shown(context().monotonic, 'howMany'))
			.toEqual(['items+ ↑'])
		expect(shown(context().monotonic, 'net'))
			.toEqual(['items+ ↑', 'items.amount ↑', 'items.loss ↓'])
	})

	it('lists nothing for an input the filter depends on', () => {
		expect(shown(context().monotonic, 'paid'))
			.toEqual(['items+ ↑', 'items.amount ↑'])
		expect(shown(context().monotonic, 'large'))
			.toEqual(['items+ ↑'])
		expect(shown(context().monotonic, 'gated'))
			.toEqual(['items+ ↑', 'items.amount ↑'])
	})

	it('moves with an input outside the list when every term does', () => {
		expect(shown(context().monotonic, 'priced'))
			.toEqual(['items+ ↑', 'items.amount ↑', 'price ↑'])
	})

	it('accounts for a term or a filter that sums the same list again', () => {
		expect(shown(context().monotonic, 'withTotal'))
			.toEqual(['items+ ↑', 'items.amount ↑'])
		expect(shown(context().monotonic, 'minusTotal'))
			.toEqual([])
		expect(shown(context().monotonic, 'whenLarge'))
			.toEqual([])
		// 每一筆都多加一次總和：多一筆時總和變小（或不變），新的那一項也不是正的。
		expect(shown(context().monotonic, 'lossPlusTotal'))
			.toEqual(['items+ ↓', 'items.loss ↑'])
		// 新的那一項不是負的，但原本的每一項會因為多一筆而變小。
		expect(shown(context().monotonic, 'floored'))
			.toEqual(['items.loss ↑'])
	})

	it('agrees with every pair of inputs', () => confirm(context()), 30_000)

	it('leaves out only directions that really go both ways, or that it cannot see', () => {
		expect(observed(context(), 'swings', { noun: 'items' }))
			.toEqual({ up: true, down: true })
		expect(observed(context(), 'large', { noun: 'items', field: 'amount' }))
			.toEqual({ up: true, down: false })
		expect(observed(context(), 'gated', { noun: 'price' }))
			.toEqual({ up: true, down: false })
		expect(observed(context(), 'whenLarge', { noun: 'items', field: 'amount' }))
			.toEqual({ up: true, down: false })
		expect(observed(context(), 'floored', { noun: 'items' }))
			.toEqual({ up: true, down: true })
		// 每一項減掉總和：n 筆的結果是總和 × (1 − n)，其實只會變小，但結構上看不出來。
		expect(observed(context(), 'minusTotal', { noun: 'items' }))
			.toEqual({ up: false, down: true })
		expect(observed(context(), 'minusTotal', { noun: 'items', field: 'amount' }))
			.toEqual({ up: false, down: true })
	})
})

describe('requests that cannot be analyzed', () => {
	it('rejects a definition that was not validated', () => {
		expect(analyzeExpressionMonotonicity({} as never))
			.toEqual({ success: false, diagnostics: [expect.objectContaining({ code: 'DEFINITION_NOT_VALIDATED' })] })
	})
})
