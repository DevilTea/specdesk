import type { DecisionTable, DecisionTableAnalysis, DecisionTableCell, DecisionTableCondition, DecisionTableInputs, DecisionTableInputType, DecisionTableRegion, DecisionTableRule } from './table-types'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { analyzeDecisionTable, assessDecisionTableMutants, compareDecisionTables, defineDecisionTable, generateDecisionTableMutants, matchDecisionTable } from './index'
import { compiledTable } from './table'
import { analyzeTable, DEFAULT_TABLE_LIMITS } from './table-analysis'

// 可以沒有值的欄（D498 (1)、設計 research/logic-extension.md §2.3）：`{ absent: true }` 是沒有值，`{ absent: false }` 是有值；單一的值和區間只在有值
// 時成立，沒寫的欄包括沒有值。值的語意在這裡另外寫一份（不用 src 的程式），逐一列舉輸入比對。

type Plain = boolean | number | string | null
type Inputs = Readonly<Record<string, Plain>>

const COLUMNS: Readonly<Record<string, DecisionTableInputType>> = {
	flag: { type: 'boolean', optional: true },
	tier: { type: 'enum', values: ['red', 'green'], optional: true },
	ranged: { type: 'integer', min: '0', max: '3', optional: true },
	open: { type: 'integer', optional: true },
	plain: { type: 'boolean' },
}
const VALUES: Readonly<Record<string, readonly Plain[]>> = {
	flag: [true, false, null],
	tier: ['red', 'green', null],
	ranged: [0, 1, 2, 3, null],
	// 沒有界：條件的端點在 −1 到 2，前後各多一格就涵蓋每一段。
	open: [-3, -2, -1, 0, 1, 2, 3, null],
	plain: [true, false],
}

function conditionHolds(condition: DecisionTableCondition, value: Plain): boolean {
	if (typeof condition === 'object' && 'absent' in condition)
		return condition.absent === (value === null)
	if (value === null)
		return false
	if (typeof condition !== 'object')
		return typeof value === 'number' ? Number(condition) === value : condition === value
	const number = value as number
	return (condition.gt === undefined || number > Number(condition.gt)) && (condition.gte === undefined || number >= Number(condition.gte))
		&& (condition.lt === undefined || number < Number(condition.lt)) && (condition.lte === undefined || number <= Number(condition.lte))
}
function whenHolds(when: Readonly<Record<string, DecisionTableCell>> | undefined, inputs: Inputs): boolean {
	return Object.entries(when ?? {})
		.every(([name, cell]) => (Array.isArray(cell) ? cell as readonly DecisionTableCondition[] : [cell as DecisionTableCondition]).some(condition => conditionHolds(condition, inputs[name]!)))
}
/** 一組輸入的結果：`outside`、`gap`、`contradiction`，或決定的輸出；`matched`、`deciding` 是規則的 ID。 */
function outcome(table: DecisionTable, inputs: Inputs, exclude: readonly Readonly<Record<string, DecisionTableCell>>[] = []): { result: string, matched: string[], deciding: string[] } {
	if ([...(table.infeasible ?? []).map(entry => entry.when), ...exclude].some(when => whenHolds(when, inputs)))
		return { result: 'outside', matched: [], deciding: [] }
	const matched = table.rules.filter(rule => whenHolds(rule.when, inputs))
	const deciding = table.hitPolicy === 'first' ? matched.slice(0, 1) : matched
	const outputs = new Set(deciding.map(rule => String(rule.then.o)))
	return { result: outputs.size === 0 ? 'gap' : outputs.size > 1 ? 'contradiction' : [...outputs][0]!, matched: matched.map(rule => rule.id), deciding: deciding.map(rule => rule.id) }
}
function allInputs(names: readonly string[]): Inputs[] {
	return names.reduce<Inputs[]>((rows, name) => rows.flatMap(row => VALUES[name]!.map(value => ({ ...row, [name]: value }))), [{}])
}
function literals(inputs: Inputs): DecisionTableInputs {
	return Object.fromEntries(Object.entries(inputs)
		.map(([name, value]) => [name, value === null ? { absent: true } : typeof value === 'boolean' ? { type: 'boolean', value } : typeof value === 'number' ? { type: 'integer', value: String(value) } : { type: 'enum', value }]))
}
function plain(inputs: DecisionTableInputs): Inputs {
	return Object.fromEntries(Object.entries(inputs)
		.map(([name, input]) => [name, 'absent' in input ? null : input.type === 'integer' ? Number(input.value) : input.value]))
}

function condition(name: string): fc.Arbitrary<DecisionTableCondition> {
	const own: fc.Arbitrary<DecisionTableCondition> = COLUMNS[name]!.type === 'boolean'
		? fc.boolean()
		: COLUMNS[name]!.type === 'enum'
			? fc.constantFrom('red', 'green')
			: fc.oneof(fc.integer({ min: -1, max: 2 })
					.map(String), fc.tuple(fc.constantFrom('gt', 'gte', 'lt', 'lte'), fc.integer({ min: -1, max: 2 }))
					.map(([side, value]): DecisionTableCondition => ({ [side]: String(value) })))
	return COLUMNS[name]!.optional
		? fc.oneof({ weight: 3, arbitrary: own }, { weight: 1, arbitrary: fc.boolean()
				.map(absent => ({ absent })) })
		: own
}
const cell = (name: string): fc.Arbitrary<DecisionTableCell> => fc.oneof(condition(name), fc.array(condition(name), { minLength: 1, maxLength: 3 }))
function when(names: readonly string[], minLength = 0): fc.Arbitrary<Record<string, DecisionTableCell>> {
	return fc.subarray([...names], { minLength })
		.chain(chosen => fc.tuple(...chosen.map(cell))
			.map(cells => Object.fromEntries(chosen.map((name, index) => [name, cells[index]!]))))
}
const tables: fc.Arbitrary<DecisionTable> = fc.uniqueArray(fc.constantFrom(...Object.keys(COLUMNS)), { minLength: 1, maxLength: 3 })
	.chain(names => fc.record({
		hitPolicy: fc.constantFrom('unique' as const, 'first' as const),
		rules: fc.array(fc.tuple(when(names), fc.integer({ min: 0, max: 2 })), { maxLength: 6 }),
		infeasible: fc.array(when(names, 1), { maxLength: 1 }),
	})
		.map(({ hitPolicy, rules, infeasible }): DecisionTable => ({
			inputs: Object.fromEntries(names.map(name => [name, COLUMNS[name]!])),
			outputs: { o: { type: 'integer' } },
			hitPolicy,
			rules: rules.map(([item, value], index): DecisionTableRule => ({ id: `r${index}`, when: item, then: { o: String(value) } })),
			infeasible: infeasible.map((item, index) => ({ id: `x${index}`, when: item })),
		})))

function define(table: unknown) {
	const result = defineDecisionTable(table)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}
function complete(analysis: DecisionTableAnalysis): Extract<DecisionTableAnalysis, { status: 'complete' }> {
	if (!analysis.success || analysis.status !== 'complete')
		throw new Error(JSON.stringify(analysis))
	return analysis
}

describe('optional columns (D498 (1))', () => {
	it('gives the same answers as trying every input: match, regions, witnesses, the solver, comparisons and mutants', () => {
		const seen = new Set<string>()
		fc.assert(fc.property(tables.chain(table => fc.tuple(fc.constant(table), fc.array(when(Object.keys(table.inputs), 1), { maxLength: 1 }), fc.nat())), ([table, exclude, pick]) => {
			const handle = define(table)
			const rows = allInputs(Object.keys(table.inputs))
			const context = JSON.stringify({ table, exclude })
			const listed = (region: DecisionTableRegion): Inputs[] => rows.filter((row) => {
				const count = region.filter(item => whenHolds(item, row)).length
				// 方塊互不相交。
				expect(count, context)
					.toBeLessThanOrEqual(1)
				return count > 0
			})
			const where = (holds: (found: ReturnType<typeof outcome>) => boolean): Inputs[] => rows.filter((row) => {
				const found = outcome(table, row, exclude)
				return found.result !== 'outside' && holds(found)
			})
			for (const row of rows) {
				const expected = outcome(table, row)
				const result = matchDecisionTable(handle, literals(row))
				const actual = !result.success ? 'outside' : result.status === 'decided' ? String((result.outputs.o as { value: string }).value) : result.status
				expect(actual, `${context} ${JSON.stringify(row)}`)
					.toBe(expected.result)
				if (result.success) {
					expect([result.matched, result.deciding])
						.toEqual([expected.matched, expected.deciding])
				}
			}
			const analysis = complete(analyzeDecisionTable(handle, { exclude }))
			expect(listed(analysis.possible), context)
				.toEqual(where(() => true))
			expect(listed(analysis.gaps), context)
				.toEqual(where(found => found.result === 'gap'))
			for (const rule of analysis.rules) {
				expect(listed(rule.matches), context)
					.toEqual(where(found => found.matched.includes(rule.id)))
				expect(listed(rule.decides), context)
					.toEqual(where(found => found.deciding.includes(rule.id)))
			}
			for (const group of analysis.contradictions) {
				expect(listed(group.region), context)
					.toEqual(where(found => found.result === 'contradiction' && found.deciding.join() === group.rules.join()))
			}
			// 區域寫回去當排除的區域，仍然是同一塊。
			if (analysis.gaps.length > 0) {
				seen.add('gap')
				expect(complete(analyzeDecisionTable(handle, { exclude: [...exclude, ...analysis.gaps] })).gap.exists, context)
					.toBe(false)
			}
			// 方塊代數沒有預算時改用 solver，答案相同，見證是真的。
			const solved = analyzeTable(compiledTable(handle)!, [], { ...DEFAULT_TABLE_LIMITS, maxBoxes: 0 })
			for (const [kind, status] of [['gap', 'gap'], ['contradiction', 'contradiction']] as const) {
				const exists = rows.some(row => outcome(table, row).result === status)
				for (const [answer, excluded] of [[analysis[kind], exclude], [solved.success ? solved[kind] : undefined, []]] as const) {
					expect(answer!.exists, `${kind} ${context}`)
						.toBe(excluded.length > 0 ? where(found => found.result === status).length > 0 : exists)
					if (answer!.exists === true) {
						expect(outcome(table, plain(answer!.witness), excluded).result, context)
							.toBe(status)
						if (Object.values(answer!.witness)
							.some(input => 'absent' in input)) {
							seen.add('absent witness')
						}
					}
				}
			}
			// 換掉一條規則的條件：比較列出的區域就是結果不同的輸入。
			if (table.rules.length > 0) {
				const index = pick % table.rules.length
				const changed: DecisionTable = { ...table, rules: table.rules.map((rule, position) => position === index ? { ...rule, when: table.rules[(index + 1) % table.rules.length]!.when ?? {} } : rule) }
				const compared = compareDecisionTables(handle, define(changed))
				if (!compared.success || compared.status !== 'complete')
					throw new Error(JSON.stringify(compared))
				const different = new Set(compared.differences.flatMap(item => listed(item.region))
					.map(row => JSON.stringify(row)))
				expect(rows.filter(row => different.has(JSON.stringify(row))), context)
					.toEqual(rows.filter(row => outcome(table, row).result !== outcome(changed, row).result))
			}
			// mutant：沒有向量時等價和存活和逐一列舉相同；用全部的輸入當向量時，存活的都抓得到。
			const vectors = rows.flatMap((row) => {
				const { result } = outcome(table, row)
				return /^\d$/.test(result) ? [{ inputs: literals(row), outputs: { o: { type: 'integer' as const, value: result } } }] : []
			})
			const generated = generateDecisionTableMutants(handle)
			if (!generated.success)
				throw new Error(JSON.stringify(generated))
			for (const given of [[], vectors]) {
				const assessed = assessDecisionTableMutants(handle, given)
				if (!assessed.success)
					throw new Error(JSON.stringify(assessed))
				for (const [position, result] of assessed.results.entries()) {
					const { table: mutated } = generated.mutants[position]!
					expect(result.verdict === 'equivalent', `${JSON.stringify(result.mutant)} ${context}`)
						.toBe(rows.every(row => outcome(table, row).result === outcome(mutated, row).result))
					seen.add(result.verdict)
					if (result.verdict === 'killed') {
						expect(given.length)
							.toBeGreaterThan(0)
					}
				}
			}
		}), { numRuns: 400, seed: 498 })
		for (const item of ['gap', 'absent witness', 'killed', 'equivalent', 'survived']) {
			expect(seen)
				.toContain(item)
		}
	}, 60_000)

	it('judges a mutant beside a cell for no value like trying every input', () => {
		const table: DecisionTable = { inputs: { n: { type: 'integer', min: '0', max: '4', optional: true } }, outputs: { o: { type: 'integer' } }, hitPolicy: 'first', rules: [
			{ id: 'a', when: { n: [{ absent: true }, { gte: '3' }] }, then: { o: '1' } },
			{ id: 'b', then: { o: '0' } },
		] }
		const assess = (inputs: readonly (number | null)[]) => {
			const result = assessDecisionTableMutants(define(table), inputs.map(n => ({ inputs: literals({ n }), outputs: { o: { type: 'integer', value: n === null || n >= 3 ? '1' : '0' } } })))
			return result.success ? result.results.map(item => [item.mutant.path.at(-2), item.mutant.change, item.verdict]) : result
		}
		// 沒有值那一格沒有端點可以改；沒有值的向量抓不到端點的 mutant。
		expect(assess([null]))
			.toEqual([[1, 'decrease', 'survived'], [1, 'increase', 'survived']])
		expect(assess([null, 2, 3]))
			.toEqual([[1, 'decrease', 'killed'], [1, 'increase', 'killed']])
	})

	it('keeps the inputs without a value in the changed cell', () => {
		// 改成 `gt 1` 沒有差別：同一格還有 `gte 0`。改過的那一格要留著「沒有值」，不然會以為沒有值時結果變了。
		const table: DecisionTable = { inputs: { n: { type: 'integer', min: '0', max: '4', optional: true } }, outputs: { o: { type: 'integer' } }, hitPolicy: 'first', rules: [
			{ id: 'a', when: { n: [{ absent: true }, { gte: '1' }, { gte: '0' }] }, then: { o: '1' } },
			{ id: 'b', then: { o: '0' } },
		] }
		const result = assessDecisionTableMutants(define(table), [])
		expect(result.success && result.results.filter(item => item.mutant.path.at(-2) === 1)
			.map(item => item.verdict))
			.toEqual(['equivalent', 'equivalent'])
	})

	it('asks what happens without a value, and keeps no value apart from false and zero', () => {
		const table = (rules: DecisionTable['rules']): DecisionTable => ({ inputs: { amount: { type: 'integer', min: '0', optional: true }, member: { type: 'boolean', optional: true } }, outputs: { o: { type: 'integer' } }, hitPolicy: 'unique', rules })
		// 每個金額都有答案，沒有金額時沒有。
		const amounts = complete(analyzeDecisionTable(define(table([{ id: 'low', when: { amount: { lt: '100' } }, then: { o: '1' } }, { id: 'high', when: { amount: { gte: '100' } }, then: { o: '2' } }]))))
		expect(amounts.gaps)
			.toEqual([{ amount: { absent: true } }])
		expect(amounts.gap)
			.toEqual({ exists: true, witness: { amount: { absent: true }, member: { type: 'boolean', value: true } } })
		const zero = define(table([{ id: 'zero', when: { amount: '0', member: false }, then: { o: '1' } }]))
		expect(matchDecisionTable(zero, { amount: { type: 'integer', value: '0' }, member: { type: 'boolean', value: false } }))
			.toMatchObject({ status: 'decided' })
		for (const inputs of [{ amount: { absent: true }, member: { type: 'boolean', value: false } }, { amount: { type: 'integer', value: '0' }, member: { absent: true } }]) {
			expect(matchDecisionTable(zero, inputs))
				.toMatchObject({ status: 'gap' })
		}
		// 有值的部分整個寫成 `{ absent: false }`，不是「任何值」。
		expect(complete(analyzeDecisionTable(define(table([{ id: 'none', when: { amount: { absent: true } }, then: { o: '0' } }])))).gaps)
			.toEqual([{ amount: { absent: false } }])
	})

	it('refuses no value where the column does not allow it', () => {
		const codes = (table: unknown) => defineDecisionTable(table).diagnostics.map(item => [item.code, item.path.join('/')])
		const table = (input: unknown, cell: unknown, output: unknown = { type: 'integer' }) => ({ inputs: { n: input }, outputs: { o: output }, hitPolicy: 'unique', rules: [{ id: 'r', when: { n: cell }, then: { o: '1' } }] })
		expect(codes(table({ type: 'integer' }, { absent: true })))
			.toEqual([['CELL_INVALID', 'rules/0/when/n']])
		expect(codes(table({ type: 'integer', optional: false }, '1')))
			.toEqual([['SCHEMA_INVALID', 'inputs/n/optional']])
		expect(codes(table({ type: 'integer', optional: true }, { absent: 'yes' })))
			.toEqual([['SCHEMA_INVALID', 'rules/0/when/n/absent']])
		expect(codes(table({ type: 'integer', optional: true }, { absent: true, gt: '1' })))
			.toEqual([['SCHEMA_INVALID', 'rules/0/when/n/gt']])
		expect(codes(table({ type: 'integer' }, '1', { type: 'integer', optional: true })))
			.toEqual([['SCHEMA_INVALID', 'outputs/o/optional']])
		const handle = define(table({ type: 'integer' }, '1'))
		for (const n of [{ absent: true }, null, { absent: false }]) {
			expect(matchDecisionTable(handle, { n }))
				.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_DOMAIN', path: ['inputs', 'n'] }] })
		}
		const optional = define(table({ type: 'integer', optional: true }, '1'))
		// 沒有值也要寫出來，漏寫仍然是缺欄。
		for (const inputs of [{}, { n: { absent: false } }, { n: null }]) {
			expect(matchDecisionTable(optional, inputs))
				.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_DOMAIN' }] })
		}
		// 一欄可不可以沒有值也是值域的一部分。
		expect(compareDecisionTables(handle, optional))
			.toMatchObject({ success: false, diagnostics: [{ code: 'COMPARISON_INPUT_DOMAIN' }] })
	})
})
