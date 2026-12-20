// `if` 分支走不走得到（W-03b3 驗收 2；D347 第 1 點 (b)、D360）：抽樣走到的、證明走不到的、證明層找到輸入的，以及
// 兩邊都答不出來的。
import type { ExpressionBranch } from './branches'
import type { ExpressionDefinition, ExpressionInputs, ExpressionLimits, ExpressionNode, ExpressionPredicate } from './types'
import { describe, expect, it } from 'vitest'
import { analyzeExpressionBranches } from './branches'
import { defineExpression } from './definition'
import { evaluateExpression } from './evaluation'

const int = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
const noun = (name: string): ExpressionNode => ({ noun: name })
const ref = (name: string): ExpressionNode => ({ formula: name })
const field = (name: string): ExpressionNode => ({ field: name })
const is = (op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const when = (condition: ExpressionPredicate, then: ExpressionNode, otherwise: ExpressionNode): ExpressionNode => ({ op: 'if', condition, then, else: otherwise })
const add = (a: ExpressionNode, b: ExpressionNode): ExpressionNode => ({ op: 'add', args: [a, b] })
const sub = (a: ExpressionNode, b: ExpressionNode): ExpressionNode => ({ op: 'sub', args: [a, b] })
const times = (a: ExpressionNode, b: ExpressionNode): ExpressionNode => ({ op: 'mul', args: [a, b] })
const integer = (range: { min?: string, max?: string } = {}) => ({ type: 'integer' as const, ...range })

function valid(definition: unknown, limits?: Partial<ExpressionLimits>) {
	const result = defineExpression(definition, limits === undefined ? {} : { limits })
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

function analyze(definition: ExpressionDefinition, options: Parameters<typeof analyzeExpressionBranches>[1] = {}, limits?: Partial<ExpressionLimits>): readonly ExpressionBranch[] {
	const result = analyzeExpressionBranches(valid(definition, limits), options)
	if (!result.success)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.branches
}

/** 一個分支的結果，寫成好比對的一行：位置、分支、狀態和方法或原因。 */
function line(branch: ExpressionBranch): string {
	const detail = branch.status === 'reached' ? branch.found : branch.status === 'unreachable' ? branch.method : branch.reason
	return `${branch.path.join('/')} ${branch.branch} ${branch.status} ${detail}`
}

/** 回報成走得到的輸入真的走得到：直接求那個公式或 Predicate，求得出值，而且記下了這個分支。 */
function confirm(definition: ExpressionDefinition, branch: ExpressionBranch, limits?: Partial<ExpressionLimits>): void {
	if (branch.status !== 'reached')
		return
	const [kind, owner] = branch.path as ['formulas' | 'predicates', string]
	const result = evaluateExpression(valid(definition, limits), branch.inputs, { formulas: kind === 'formulas' ? [owner] : [], predicates: kind === 'predicates' ? [owner] : [], branches: true })
	if (!result.success)
		throw new Error(JSON.stringify(result.diagnostics))
	expect(result[kind][owner]!.status, line(branch))
		.toBe('value')
	expect(result.branches, line(branch))
		.toContainEqual({ path: branch.path, branch: branch.branch })
}

const shop: ExpressionDefinition = {
	nouns: {
		amount: { type: integer({ min: '0', max: '100000' }) },
		x: { type: integer({ min: '-1000', max: '1000' }) },
		y: { type: integer({ min: '-1000', max: '1000' }) },
		vip: { type: { type: 'boolean' } },
	},
	formulas: {
		fee: { type: integer(), expression: when(is('gte', noun('amount'), int('1000')), int('0'), int('60')) },
		negative: { type: integer(), expression: when(is('lt', noun('amount'), int('0')), int('1'), int('2')) },
		nested: { type: integer(), expression: when(is('gt', noun('x'), int('10')), when(is('lt', noun('x'), int('5')), int('1'), int('2')), when(is('gt', noun('x'), int('20')), int('3'), int('4'))) },
		narrow: { type: integer(), expression: when(is('eq', sub(times(noun('x'), int('3')), times(noun('y'), int('7'))), int('1001')), int('1'), int('0')) },
		product: { type: integer(), expression: when(is('eq', times(noun('x'), noun('y')), int('999983')), int('1'), int('0')) },
		inCondition: { type: integer(), expression: when(is('gt', when(is('eq', noun('vip'), { literal: { type: 'boolean', value: true } }), int('1'), int('2')), int('1')), int('10'), int('20')) },
		uses: { type: integer(), expression: add(ref('fee'), int('1')) },
	},
}

describe('branches of an if', () => {
	const branches = () => analyze(shop)

	it('lists both branches of every if in document order, formulas before predicates', () => {
		expect(branches()
			.map(branch => `${branch.path.join('/')} ${branch.branch}`))
			.toEqual([
				'formulas/fee/expression then',
				'formulas/fee/expression else',
				'formulas/negative/expression then',
				'formulas/negative/expression else',
				'formulas/nested/expression then',
				'formulas/nested/expression else',
				'formulas/nested/expression/then then',
				'formulas/nested/expression/then else',
				'formulas/nested/expression/else then',
				'formulas/nested/expression/else else',
				'formulas/narrow/expression then',
				'formulas/narrow/expression else',
				'formulas/product/expression then',
				'formulas/product/expression else',
				'formulas/inCondition/expression then',
				'formulas/inCondition/expression else',
				'formulas/inCondition/expression/condition/args/0 then',
				'formulas/inCondition/expression/condition/args/0 else',
			])
	})

	it('finds an input for a reachable branch by sampling', () => {
		expect(branches()
			.slice(0, 2))
			.toEqual([
				{ path: ['formulas', 'fee', 'expression'], branch: 'then', status: 'reached', found: 'sample', inputs: { amount: '100000' } },
				{ path: ['formulas', 'fee', 'expression'], branch: 'else', status: 'reached', found: 'sample', inputs: { amount: '0' } },
			])
	})

	it('proves a branch unreachable from the ranges alone', () => {
		expect(branches()
			.slice(2, 4)
			.map(line))
			.toEqual(['formulas/negative/expression then unreachable interval', 'formulas/negative/expression else reached sample'])
	})

	it('proves a branch unreachable when the conditions on the way contradict each other', () => {
		expect(branches()
			.slice(4, 10)
			.map(line))
			.toEqual([
				'formulas/nested/expression then reached sample',
				'formulas/nested/expression else reached sample',
				'formulas/nested/expression/then then unreachable linear',
				'formulas/nested/expression/then else reached sample',
				'formulas/nested/expression/else then unreachable linear',
				'formulas/nested/expression/else else reached sample',
			])
	})

	it('asks the proof layer for an input when sampling misses the branch', () => {
		const [then, otherwise] = branches()
			.slice(10, 12)
		expect(line(then!))
			.toBe('formulas/narrow/expression then reached proof')
		expect(line(otherwise!))
			.toBe('formulas/narrow/expression else reached sample')
		const { x, y } = (then as { inputs: ExpressionInputs }).inputs as { x: string, y: string }
		expect(Number(x) * 3 - Number(y) * 7)
			.toBe(1001)
	})

	it('reports unknown, with the reason, when neither sampling nor the proof settles it', () => {
		expect(branches()[12])
			.toEqual({
				path: ['formulas', 'product', 'expression'],
				branch: 'then',
				status: 'unknown',
				reason: 'nonlinear',
				// 指到公式裡相乘的那個位置。
				diagnostics: [expect.objectContaining({ code: 'PROOF_UNSUPPORTED', severity: 'incomplete', path: ['formulas', 'product', 'expression', 'condition', 'args', 0] })],
			})
		expect(line(branches()[13]!))
			.toBe('formulas/product/expression else reached sample')
	})

	it('covers an if inside the condition of another if', () => {
		expect(branches()
			.slice(14)
			.map(line))
			.toEqual([
				'formulas/inCondition/expression then reached sample',
				'formulas/inCondition/expression else reached sample',
				'formulas/inCondition/expression/condition/args/0 then reached sample',
				'formulas/inCondition/expression/condition/args/0 else reached sample',
			])
	})

	it('reports inputs that really reach the branch', () => {
		for (const branch of branches())
			confirm(shop, branch)
	})

	it('gives the same result for the same definition and settings, and goes straight to the proof with no samples', () => {
		expect(analyze(shop))
			.toEqual(branches())
		const proved = analyze(shop, { samples: 0 })
		// 相乘的那個公式證明層處理不了，沒有樣本時兩支都答不出來。
		expect(proved.map(line))
			.toEqual(branches()
				.map(line)
				.map(text => text.startsWith('formulas/product/') ? text.replace(/ (?:reached sample|unknown nonlinear)$/, ' unknown nonlinear') : text.replace('reached sample', 'reached proof')))
		for (const branch of proved)
			confirm(shop, branch)
	})

	it('uses the seed and the extra thresholds for the samples', () => {
		const seeded = analyze(shop, { seed: 'other', thresholds: ['777'] })
		expect(seeded.map(line))
			.toEqual(branches()
				.map(line))
		expect(analyze(shop, { seed: 'other', thresholds: ['777'] }))
			.toEqual(seeded)
	})
})

describe('what counts as reaching a branch', () => {
	it('needs the formula to evaluate: a branch whose value is out of the declared range is unreachable', () => {
		const definition: ExpressionDefinition = {
			nouns: { x: { type: integer({ min: '0', max: '10' }) } },
			formulas: {
				capped: { type: integer({ max: '5' }), expression: when(is('gt', noun('x'), int('3')), int('10'), noun('x')) },
				broken: { type: integer(), expression: add(when(is('gt', noun('x'), int('3')), int('1'), int('2')), { op: 'div', args: [int('10'), sub(noun('x'), noun('x'))], scale: 0, rounding: 'down' }) },
			},
		}
		expect(analyze(definition)
			.map(line))
			.toEqual([
				'formulas/capped/expression then unreachable linear',
				'formulas/capped/expression else reached sample',
				'formulas/broken/expression/args/0 then unreachable linear',
				'formulas/broken/expression/args/0 else unreachable linear',
			])
	})

	it('needs the predicate to evaluate, and follows the short circuit of all, any and in', () => {
		const definition: ExpressionDefinition = {
			nouns: { x: { type: integer({ min: '0', max: '10' }) } },
			predicates: {
				// 走到第二個條件時 x > 5，所以 x < 3 那一支走不到。
				both: { predicate: { op: 'all', args: [is('gt', noun('x'), int('5')), is('gt', when(is('lt', noun('x'), int('3')), int('1'), int('2')), int('0'))] } },
				// 走到第二個條件時 x <= 5，所以 x > 7 那一支走不到。
				either: { predicate: { op: 'any', args: [is('gt', noun('x'), int('5')), is('gt', when(is('gt', noun('x'), int('7')), int('1'), int('2')), int('1'))] } },
				// 走到第二個選項時 x 不是 1。
				listed: { predicate: { op: 'in', args: [noun('x'), [int('1'), when(is('eq', noun('x'), int('1')), int('2'), int('3'))]] } },
				flipped: { predicate: { op: 'not', args: [is('gt', when(is('gt', noun('x'), int('11')), int('1'), int('2')), int('1'))] } },
				// 除以 0：這個 Predicate 永遠求不出值。
				broken: { predicate: is('gt', add(when(is('gt', noun('x'), int('3')), int('1'), int('2')), { op: 'div', args: [int('10'), sub(noun('x'), noun('x'))], scale: 0, rounding: 'down' }), int('0')) },
			},
		}
		const branches = analyze(definition)
		expect(branches.map(line))
			.toEqual([
				'predicates/both/predicate/args/1/args/0 then unreachable linear',
				'predicates/both/predicate/args/1/args/0 else reached sample',
				'predicates/either/predicate/args/1/args/0 then unreachable linear',
				'predicates/either/predicate/args/1/args/0 else reached sample',
				'predicates/listed/predicate/args/1/1 then unreachable linear',
				'predicates/listed/predicate/args/1/1 else reached sample',
				'predicates/flipped/predicate/args/0/args/0 then unreachable interval',
				'predicates/flipped/predicate/args/0/args/0 else reached sample',
				'predicates/broken/predicate/args/0/args/0 then unreachable linear',
				'predicates/broken/predicate/args/0/args/0 else unreachable linear',
			])
		for (const branch of branches)
			confirm(definition, branch)
		expect(analyze(definition, { samples: 0 })
			.map(line))
			.toEqual(branches.map(line)
				.map(text => text.replace('reached sample', 'reached proof')))
	})

	it('does not count an input over the evaluation limits', () => {
		const definition: ExpressionDefinition = {
			nouns: { x: { type: integer() } },
			formulas: { big: { type: integer(), expression: when(is('gt', noun('x'), int('99')), int('1'), int('0')) } },
		}
		const branches = analyze(definition, {}, { maxDigits: 2 })
		expect(branches.map(line))
			.toEqual(['formulas/big/expression then unknown unconfirmed', 'formulas/big/expression else reached sample'])
		expect(branches[0])
			.toMatchObject({ diagnostics: [{ code: 'PROOF_LIMIT', severity: 'incomplete', path: ['formulas', 'big', 'expression'] }] })
	})
})

describe('branches inside a sum', () => {
	const lines = (maxItems?: number) => ({ type: 'list' as const, ...(maxItems === undefined ? {} : { maxItems }), fields: { qty: integer({ min: '1', max: '9' }), price: integer({ min: '0', max: '500' }), gift: { type: 'boolean' as const } } })
	const formulas: ExpressionDefinition['formulas'] = {
		// 每一筆：數量 10 以上才打折，可是數量最多 9。
		bulk: { type: integer(), expression: { op: 'sum', list: 'lines', of: when(is('gte', field('qty'), int('10')), int('0'), field('price')) } },
		// 篩掉贈品之後，`of` 裡再問是不是贈品。
		paid: { type: integer(), expression: { op: 'sum', list: 'lines', of: when(is('eq', field('gift'), { literal: { type: 'boolean', value: true } }), int('0'), field('price')), where: is('eq', field('gift'), { literal: { type: 'boolean', value: false } }) } },
		// `where` 裡的 `if`：每一筆都會求。
		picked: { type: integer(), expression: { op: 'sum', list: 'lines', of: int('1'), where: is('gt', when(is('gt', field('price'), int('499')), field('qty'), int('0')), int('8')) } },
		// 外層的條件和明細上的條件合在一起才走得到。
		outer: { type: integer(), expression: when(is('gt', noun('floor'), int('400')), { op: 'sum', list: 'lines', of: when(is('gt', field('price'), noun('floor')), int('1'), int('0')) }, int('0')) },
	}
	const bounded: ExpressionDefinition = { nouns: { lines: { type: lines(3) }, floor: { type: integer({ min: '0', max: '1000' }) } }, formulas }

	it('reaches a branch when some item gets there', () => {
		const branches = analyze(bounded)
		expect(branches.map(line))
			.toEqual([
				'formulas/bulk/expression/of then unreachable linear',
				'formulas/bulk/expression/of else reached sample',
				'formulas/paid/expression/of then unreachable linear',
				'formulas/paid/expression/of else reached sample',
				'formulas/picked/expression/where/args/0 then reached sample',
				'formulas/picked/expression/where/args/0 else reached sample',
				'formulas/outer/expression then reached sample',
				'formulas/outer/expression else reached sample',
				// 要 floor > 400，又要有一筆 price > floor：樣本沒碰到，證明層找到。
				'formulas/outer/expression/then/of then reached proof',
				'formulas/outer/expression/then/of else reached sample',
			])
		for (const branch of branches)
			confirm(bounded, branch)
	})

	it('finds the item through the proof layer too', () => {
		const branches = analyze(bounded, { samples: 0 })
		expect(branches.map(line))
			.toEqual([
				'formulas/bulk/expression/of then unreachable linear',
				'formulas/bulk/expression/of else reached proof',
				'formulas/paid/expression/of then unreachable linear',
				'formulas/paid/expression/of else reached proof',
				'formulas/picked/expression/where/args/0 then reached proof',
				'formulas/picked/expression/where/args/0 else reached proof',
				'formulas/outer/expression then reached proof',
				'formulas/outer/expression else reached proof',
				'formulas/outer/expression/then/of then reached proof',
				'formulas/outer/expression/then/of else reached proof',
			])
		for (const branch of branches)
			confirm(bounded, branch)
		// 外層要 floor > 400，那一筆要 price > floor。
		const inputs = (branches[8] as unknown as { inputs: { floor: string, lines: { price: string }[] } }).inputs
		expect(Number(inputs.floor))
			.toBeGreaterThan(400)
		expect(inputs.lines.some(item => Number(item.price) > Number(inputs.floor)))
			.toBe(true)
	})

	it('cannot prove a branch unreachable over a list without maxItems', () => {
		const open: ExpressionDefinition = { nouns: { lines: { type: lines() }, floor: { type: integer({ min: '0', max: '1000' }) } }, formulas: { bulk: formulas!.bulk! } }
		const branches = analyze(open)
		expect(branches.map(line))
			.toEqual(['formulas/bulk/expression/of then unknown unbounded-list', 'formulas/bulk/expression/of else reached sample'])
		expect(branches[0])
			.toMatchObject({ diagnostics: [{ code: 'PROOF_UNSUPPORTED', severity: 'incomplete', path: ['nouns', 'lines'] }] })
	})
})

describe('branches inside list counts, quantifiers and aggregates (D466, D467 (3))', () => {
	const sets = { type: 'set' as const, values: ['A', 'B'] }
	const none: ExpressionNode = { literal: { type: 'set', values: [] } }
	const definition: ExpressionDefinition = {
		nouns: { lines: { type: { type: 'list', maxItems: 3, fields: { qty: integer({ min: '1', max: '9' }), tags: sets } } } },
		formulas: {
			// 每一筆都求 `where`：數量 10 以上走不到。
			counted: { type: integer(), expression: { op: 'count', list: 'lines', where: is('gt', when(is('gte', field('qty'), int('10')), int('1'), field('qty')), int('5')) } },
			joined: { type: sets, expression: { op: 'unionOver', list: 'lines', of: when(is('gte', field('qty'), int('10')), field('tags'), none) } },
			common: { type: sets, expression: { op: 'intersectOver', list: 'lines', of: when(is('gt', field('qty'), int('8')), field('tags'), none) } },
		},
		predicates: {
			every: { predicate: { op: 'forall', list: 'lines', holds: is('gt', when(is('lt', field('qty'), int('1')), int('0'), field('qty')), int('0')) } },
			some: { predicate: { op: 'exists', list: 'lines', holds: is('gt', when(is('gt', field('qty'), int('4')), int('1'), int('0')), int('0')) } },
		},
	}

	it('reaches a branch when some item gets there, and proves it unreachable for every item otherwise', () => {
		const branches = analyze(definition)
		expect(branches.map(line))
			.toEqual([
				'formulas/counted/expression/where/args/0 then unreachable linear',
				'formulas/counted/expression/where/args/0 else reached sample',
				'formulas/joined/expression/of then unreachable linear',
				'formulas/joined/expression/of else reached sample',
				'formulas/common/expression/of then reached sample',
				'formulas/common/expression/of else reached sample',
				'predicates/every/predicate/holds/args/0 then unreachable linear',
				'predicates/every/predicate/holds/args/0 else reached sample',
				'predicates/some/predicate/holds/args/0 then reached sample',
				'predicates/some/predicate/holds/args/0 else reached sample',
			])
		for (const branch of branches)
			confirm(definition, branch)
		// 證明層也找得到那一筆。
		const proved = analyze(definition, { samples: 0 })
		expect(proved.filter(branch => branch.status === 'reached')
			.map(line))
			.toEqual([
				'formulas/counted/expression/where/args/0 else reached proof',
				'formulas/joined/expression/of else reached proof',
				'formulas/common/expression/of then reached proof',
				'formulas/common/expression/of else reached proof',
				'predicates/every/predicate/holds/args/0 else reached proof',
				'predicates/some/predicate/holds/args/0 then reached proof',
				'predicates/some/predicate/holds/args/0 else reached proof',
			])
		for (const branch of proved)
			confirm(definition, branch)
	})
})

describe('requests that cannot be analyzed', () => {
	it('rejects a definition that was not validated', () => {
		expect(analyzeExpressionBranches({} as never))
			.toEqual({ success: false, diagnostics: [expect.objectContaining({ code: 'DEFINITION_NOT_VALIDATED' })] })
	})

	it('rejects invalid settings', () => {
		const handle = valid(shop)
		expect(() => analyzeExpressionBranches(handle, { samples: -1 }))
			.toThrow(new RangeError('Invalid expression sampling option: samples.'))
		expect(() => analyzeExpressionBranches(handle, { limits: { maxNodes: -1 } }))
			.toThrow(new RangeError('Invalid expression proof limit: maxNodes.'))
	})

	it('lists nothing for a definition without an if, and nothing for the if of a property', () => {
		const definition: ExpressionDefinition = {
			nouns: { x: { type: integer({ min: '0', max: '10' }) } },
			formulas: { twice: { type: integer(), expression: times(noun('x'), int('2')) } },
			properties: { p: { holds: is('gte', when(is('gt', noun('x'), int('3')), int('1'), int('2')), int('1')) } },
		}
		expect(analyze(definition))
			.toEqual([])
	})
})
