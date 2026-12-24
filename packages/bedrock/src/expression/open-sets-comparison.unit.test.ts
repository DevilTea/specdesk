// 裝 text、整數和 ref 的集合（補格式組 2d）和一個獨立的求值器對照：它直接用陣列算，不經過改寫、展開和編碼（tests/expression/oracles/open-sets.ts）。定義由種子決定，同樣的種子一定得到同樣的
// 定義和輸入。`small` 的名詞值域很小，主張用到的名詞的全部輸入都算過，所以證明對不對是確定的。
import type { Inputs, Outcome, Reference, Setting } from '../../tests/expression/oracles/open-sets'
import type { ExpressionClaim } from './proof'
import type { ExpressionDefinition, SourcePath } from './types'
import { describe, expect, it, vi } from 'vitest'
import { everyInput, nounsOf, randomDefinition, randomInputs, reference } from '../../tests/expression/oracles/open-sets'
import { randomOf } from '../../tests/expression/oracles/optional-values'
import { analyzeExpressionBranches, analyzeExpressionMonotonicity, analyzeExpressionRanges, assessExpressionMutants, checkExpression, defineExpression, evaluateExpression, evaluateExpressionProperty, findExpressionBoundaryInputs, generateExpressionMutants, getExpressionComparisons, getExpressionDependencies, proveExpression } from './index'

// 隨機比對算得多，CI 的機器上會超過預設的 5 秒；這裡量的是對不對，不是快不快。
vi.setConfig({ testTimeout: 30_000 })

type Written = any

/** 定義通不過型別檢查的只有兩邊欄位不同的 record；其他的都是產生器或檢查的錯。 */
function defined(setting: Setting, seed: number, depth: number): { definition: ExpressionDefinition, handle: Written, random: ReturnType<typeof randomOf> } | undefined {
	const random = randomOf(seed)
	const definition = randomDefinition(setting, random, depth)
	const result = defineExpression(definition)
	if (!result.valid) {
		expect(result.diagnostics.map(item => item.message), String(seed))
			.toEqual(['Cannot compare records with different fields: only one of them has codes'])
		return undefined
	}
	return { definition, handle: result.data, random }
}
function range(from: number, count: number): number[] {
	return Array.from({ length: count }, (_, index) => from + index)
}
function names(definition: ExpressionDefinition): { formulas: string[], predicates: string[], properties: string[] } {
	return { formulas: Object.keys(definition.formulas!), predicates: Object.keys(definition.predicates!), properties: Object.keys(definition.properties!) }
}
/** 改寫和展開用的名稱都有 `#`，產生器寫的名稱和文字都沒有。 */
function expectAuthored(value: unknown, about: string): void {
	expect(JSON.stringify(value), about)
		.not
		.toContain('#')
}
/** `path` 指得到作者寫的地方。 */
function points(definition: ExpressionDefinition, path: SourcePath): boolean {
	let at: Written = definition
	return path.every((key) => {
		at = at?.[key]
		return at !== undefined
	})
}
const failing = <T>(outcome: Outcome<T>): boolean => 'failed' in outcome

describe('evaluation of open sets compared with an independent reference', () => {
	it.each([['text', 0, 160, 1], ['text', 5000, 60, 2], ['inner', 0, 120, 1], ['inner', 5000, 40, 2]] as const)('evaluates %s definitions from seed %i', (setting, from, count, depth) => {
		let [values, failures] = [0, 0]
		for (const seed of range(from, count)) {
			const built = defined(setting, seed, depth)
			if (!built)
				continue
			const { definition, handle, random } = built
			const { formulas, predicates, properties } = names(definition)
			for (const index of range(0, 8)) {
				const about = `${seed}:${index}`
				const inputs = randomInputs(setting, random)
				const wanted = reference(definition, inputs)
				const result = evaluateExpression(handle, inputs, { comparisons: true, branches: true, reads: true }) as Written
				expect(result.success, about)
					.toBe(true)
				expectAuthored(result, about)
				for (const { path } of [...result.comparisons, ...result.branches]) {
					expect(points(definition, path), about)
						.toBe(true)
				}
				for (const [kind, name] of [...formulas.map(name => ['formula', name] as const), ...predicates.map(name => ['predicate', name] as const)]) {
					const want: Outcome<unknown> = wanted[kind](name)
					const { diagnostic, ...found } = result[`${kind}s`][name]
					// 好幾個地方都求不出值時回報哪一個沒有規定，只比求不求得出來。
					expect(found, `${about} ${name}`)
						.toEqual('failed' in want ? { status: 'failed' } : { status: 'value', value: want.value })
					if ('failed' in want) {
						failures++
						expect(['VALUE_ABSENT', 'RESULT_OUT_OF_RANGE'])
							.toContain(diagnostic.code)
						expect(points(definition, diagnostic.path), about)
							.toBe(true)
					}
					else {
						values++
					}
				}
				for (const name of properties) {
					const want = wanted.property(name)
					const found = evaluateExpressionProperty(handle, name, inputs) as Written
					expectAuthored(found, about)
					expect(found.outcome, `${about} ${name}`)
						.toBe('failed' in want ? 'failed' : want.value)
				}
			}
		}
		expect(Math.min(values, failures))
			.toBeGreaterThan(count)
	})
})

/** 這組輸入是不是主張的反例。 */
function refutes(claim: Written, { formula, predicate, property }: Reference): boolean {
	const outcome: Outcome<unknown> = claim.formula ? formula(claim.formula) : claim.predicate ? predicate(claim.predicate) : property(claim.property)
	if (claim.kind === 'defined')
		return failing(outcome)
	if ('failed' in outcome)
		return claim.kind === 'given' && outcome.failed === 'VALUE_ABSENT'
	const { value } = outcome
	switch (claim.kind) {
		case 'always': return value === false
		case 'never': return value === true
		case 'property': return value === 'violated'
		case 'vacuous': return value === 'violated' || value === 'holds'
		default: return false
	}
}
/** 對這份定義問的主張；record 公式的 `range` 每個欄位各自問，和整筆的求值不一樣，不列。 */
function claimsOf(definition: ExpressionDefinition): Exclude<ExpressionClaim, string>[] {
	const { formulas, predicates, properties } = names(definition)
	return [
		...formulas.map(formula => ({ kind: 'defined' as const, formula })),
		...predicates.flatMap(predicate => [{ kind: 'always' as const, predicate }, { kind: 'never' as const, predicate }, { kind: 'defined' as const, predicate }]),
		...properties.flatMap(property => [{ kind: 'property' as const, property }, { kind: 'vacuous' as const, property }]),
	]
}
/** 主張用到的名詞：從作者寫的運算式一路找，沿 ref 讀的另外加上對方的清單。 */
function nounsUsed(definition: Written, claim: Written): readonly string[] {
	const found = new Set<string>()
	const visit = (value: Written): void => {
		if (typeof value !== 'object' || value === null || 'literal' in value)
			return
		for (const name of [value.noun, value.list]) {
			if (typeof name === 'string')
				found.add(name)
		}
		visit(definition.formulas[value.formula])
		visit(definition.predicates[value.predicate])
		Object.values(value)
			.forEach(visit)
	}
	const { followUp = {}, ...rest } = claim.property ? definition.properties[claim.property] : {}
	Object.keys(followUp)
		.forEach(name => found.add(name))
	visit([followUp, rest, definition.formulas[claim.formula], definition.predicates[claim.predicate]])
	return [...found, ...(found.has('orders') || found.has('team') ? ['users'] : [])].filter((name, index, all) => all.indexOf(name) === index)
}

describe('proofs about open sets checked against every input', () => {
	it.each([['proveExpression', 0, 80, 1], ['proveExpression', 9000, 25, 2], ['checkExpression', 20000, 50, 1]] as const)('answers with %s from seed %i', (how, from, count, depth) => {
		const seen = { proved: 0, counterexample: 0, open: 0 }
		for (const seed of range(from, count)) {
			const built = defined('small', seed, depth)
			if (!built)
				continue
			const { definition, handle } = built
			for (const claim of claimsOf(definition)) {
				const about = `${seed} ${JSON.stringify(claim)}`
				const result: Written = how === 'proveExpression' ? proveExpression(handle, claim) : checkExpression(handle, claim, { samples: 40, shrinkSteps: 40 })
				expectAuthored(result, about)
				if (result.status === 'counterexample') {
					seen.counterexample++
					// 反例要能直接拿去求值，不能少了名詞。
					const target = claim as Written
					const asked = { formulas: target.formula === undefined ? [] : [target.formula], predicates: target.predicate === undefined ? [] : [target.predicate] }
					if (target.property === undefined) {
						expect((evaluateExpression(handle, result.inputs, asked) as Written).diagnostics, about)
							.toBeUndefined()
					}
					expect(refutes(claim, reference(definition, result.inputs)), about)
						.toBe(true)
				}
				else if (result.status === 'proved') {
					const all = everyInput(nounsUsed(definition, claim), 3000)
					if (!all)
						continue
					seen.proved++
					expect(all.find(inputs => refutes(claim, reference(definition, inputs))), about)
						.toBeUndefined()
				}
				else {
					// 只有幾段文字放得進的樣式，證明層不數有幾段，候選的反例可能換不回文字。編碼自己的錯是另一種訊息。
					seen.open++
					expect(['budget', 'unconfirmed', 'vacuous', 'no-samples', undefined], about)
						.toContain(result.reason)
					expect(JSON.stringify(result), about)
						.not
						.toContain('defect')
				}
			}
		}
		expect(Math.min(seen.proved, seen.counterexample), JSON.stringify(seen))
			.toBeGreaterThan(count)
	})

	it('lists every input of the small nouns', () => {
		expect(everyInput(['tags'], 100))
			.toEqual([{ tags: [] }, { tags: ['a'] }, { tags: ['b'] }])
		expect(everyInput(['nums', 'maybe'], 100))
			.toHaveLength(4 * 3)
		// 沒有人、只有一個人（兩種）、兩個人：這幾個人的子集合。
		expect(everyInput(['team'], 100))
			.toHaveLength(1 + 2 + 2 + 4)
		expect(everyInput(Object.keys(nounsOf('small')), 1000))
			.toBeUndefined()
	})
})

describe('other analyses of open sets compared with the reference', () => {
	function sampled(setting: Setting, seed: number): { definition: ExpressionDefinition, handle: Written, inputs: readonly Inputs[], results: readonly Reference[] } | undefined {
		const built = defined(setting, seed, 1)
		if (!built)
			return undefined
		const inputs = range(0, 60)
			.map(() => randomInputs(setting, built.random))
		return { ...built, inputs, results: inputs.map(item => reference(built.definition, item)) }
	}

	it.each([['text', 100], ['inner', 100]] as const)('never proves what a random input refutes (%s, from seed %i)', (setting, from) => {
		let proved = 0
		for (const seed of range(from, 40)) {
			const built = sampled(setting, seed)
			for (const claim of built ? claimsOf(built.definition) : []) {
				const { definition, handle, results } = built!
				const about = `${seed} ${JSON.stringify(claim)}`
				const result = proveExpression(handle, claim)
				expectAuthored(result, about)
				if (result.status === 'counterexample') {
					expect(refutes(claim, reference(definition, result.inputs)), about)
						.toBe(true)
				}
				if (result.status === 'proved') {
					proved++
					expect(results.some(item => refutes(claim, item)), about)
						.toBe(false)
				}
			}
		}
		expect(proved)
			.toBeGreaterThan(20)
	})

	/** 求出來的值在不在分析的值域裡。 */
	function within(range: Written, output: Written): boolean {
		if (output === undefined || output.type === 'absent')
			return range.mayBeAbsent === true
		if (range.type === 'set')
			return output.values.every((value: string) => range.of.type === 'none' ? false : within(range.of, { value }))
		if (range.type === 'record') {
			return Object.entries(range.fields)
				.every(([key, field]) => within(field, output.fields[key]))
		}
		return range.type !== 'integer' && range.type !== 'number' ? true : (range.min === undefined || BigInt(output.value) >= BigInt(range.min.value ?? range.min)) && (range.max === undefined || BigInt(output.value) <= BigInt(range.max.value ?? range.max))
	}
	it('keeps every value inside the analyzed range, and lists only authored names', () => {
		for (const seed of range(300, 60)) {
			const built = sampled(seed % 2 === 0 ? 'text' : 'inner', seed)
			if (!built)
				continue
			const { definition, handle, results } = built
			const ranges = analyzeExpressionRanges(handle) as Written
			expectAuthored([ranges, analyzeExpressionMonotonicity(handle), getExpressionComparisons(handle), getExpressionDependencies(handle)], String(seed))
			for (const name of names(definition).formulas) {
				for (const { formula } of results) {
					const outcome = formula(name)
					expect('failed' in outcome || within(ranges.formulas[name], outcome.value), `${seed} ${name} ${JSON.stringify(ranges.formulas[name])}`)
						.toBe(true)
				}
			}
		}
	})

	it('finds inputs for branches and boundary steps', () => {
		const found = { branch: 0, boundary: 0, unreachable: 0 }
		for (const seed of range(500, 60)) {
			const built = sampled(seed % 2 === 0 ? 'text' : 'inner', seed)
			if (!built)
				continue
			const { handle, inputs } = built
			const about = String(seed)
			/** 走到的分支和比較；求不出值時不算。 */
			const walked = (path: SourcePath, given: Inputs): Written => {
				const [kind, name] = path as ['formulas' | 'predicates', string]
				const result = evaluateExpression(handle, given, { formulas: [], predicates: [], [kind]: [name], comparisons: true, branches: true }) as Written
				expect(result.success, `${about} ${JSON.stringify(result.diagnostics)}`)
					.toBe(true)
				return result[kind][name].status === 'value' ? result : { comparisons: [], branches: [] }
			}
			const at = (path: SourcePath) => (record: Written): boolean => JSON.stringify(record.path) === JSON.stringify(path)
			for (const branch of (analyzeExpressionBranches(handle, { samples: 30 }) as Written).branches) {
				expectAuthored(branch, about)
				const takes = (given: Inputs): boolean => walked(branch.path, given)
					.branches
					.some((record: Written) => at(branch.path)(record) && record.branch === branch.branch)
				if (branch.status === 'reached') {
					found.branch++
					expect(takes(branch.inputs), about)
						.toBe(true)
				}
				if (branch.status === 'unreachable') {
					found.unreachable++
					expect(inputs.some(takes), about)
						.toBe(false)
				}
			}
			const wanted = getExpressionComparisons(handle)!
				.filter(site => site.operand === 'number')
				.slice(0, 3)
				.map(({ path }, index) => ({ path, step: ([-1, 0, 1] as const)[index]! }))
			const { points: answers } = findExpressionBoundaryInputs(handle, wanted, { samples: 30, shrinkSteps: 30 }) as Written
			for (const [index, answer] of answers.entries()) {
				const { path, step } = wanted[index]!
				expectAuthored(answer, about)
				const lands = (given: Inputs): boolean => walked(path!, given)
					.comparisons
					.some((record: Written) => at(path)(record) && Number(record.left) - Number(record.right) === step)
				if (answer.status === 'found') {
					found.boundary++
					expect(lands(answer.inputs), about)
						.toBe(true)
				}
				if (answer.status === 'unreachable') {
					expect(inputs.some(lands), about)
						.toBe(false)
				}
			}
		}
		expect(Math.min(...Object.values(found)))
			.toBeGreaterThan(5)
	})

	it('assesses mutants', () => {
		const seen: Record<string, number> = {}
		for (const seed of range(700, 90)) {
			const built = sampled('text', seed)
			if (!built)
				continue
			const { definition, handle, inputs, results } = built
			const { mutants } = generateExpressionMutants(handle, { limit: 4 }) as Written
			const { results: verdicts } = assessExpressionMutants(handle, [], { limit: 4, samples: 30, shrinkSteps: 30 }) as Written
			for (const [index, verdict] of verdicts.entries()) {
				expectAuthored(verdict, String(seed))
				seen[verdict.verdict] = (seen[verdict.verdict] ?? 0) + 1
				const [kind, name] = verdict.mutant.path
				const outcome = (item: Reference): Outcome<unknown> => kind === 'formulas' ? item.formula(name) : item.predicate(name)
				const changed = (given: Inputs): Outcome<unknown> => outcome(reference(mutants[index].definition, given))
				if (verdict.verdict === 'survived') {
					expect(changed(verdict.witness.inputs), String(seed))
						.not
						.toEqual(outcome(reference(definition, verdict.witness.inputs)))
				}
				if (verdict.verdict === 'equivalent') {
					for (const [at, item] of results.entries()) {
						const before = outcome(item)
						if (!failing(before)) {
							expect(changed(inputs[at]!), String(seed))
								.toEqual(before)
						}
					}
				}
			}
		}
		expect(Math.min(seen.survived ?? 0, seen.equivalent ?? 0))
			.toBeGreaterThan(4)
	})
})
