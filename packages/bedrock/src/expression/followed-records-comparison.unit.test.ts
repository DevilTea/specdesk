// 裡面有集合的 record：沿 ref 讀、在好幾層逐筆的運算裡兩邊各從不同層讀、裡面有可以不給的 record。和獨立的求值器（tests/expression/oracles/open-sets.ts）對照；證明和 `small` 的每一組輸入對照，所以對不對是確定的。
import type { Outcome, Reference } from '../../tests/expression/oracles/open-sets'
import type { ExpressionClaim } from './proof'
import type { ExpressionDefinition } from './types'
import { describe, expect, it, vi } from 'vitest'
import { everyInput, randomDefinition, randomInputs } from '../../tests/expression/oracles/followed-records'
import { reference } from '../../tests/expression/oracles/open-sets'
import { randomOf } from '../../tests/expression/oracles/optional-values'
import { checkExpression, defineExpression, evaluateExpression, evaluateExpressionProperty, proveExpression } from './index'

// 隨機比對算得多，CI 的機器上會超過預設的 5 秒；這裡量的是對不對，不是快不快。
vi.setConfig({ testTimeout: 30_000 })

type Written = any

function range(from: number, count: number): number[] {
	return Array.from({ length: count }, (_, index) => from + index)
}
/** 只有欄位多、又一層套一層的會展開成太多節點；其他的都要通過型別檢查。 */
function built(size: 'small' | 'wide', seed: number): { readonly definition: ExpressionDefinition, readonly handle: Written, readonly random: ReturnType<typeof randomOf> } | undefined {
	const random = randomOf(seed)
	const definition = randomDefinition(size, random)
	const result = defineExpression(definition)
	if (size === 'wide' && result.diagnostics[0]?.code === 'DEFINITION_LIMIT')
		return undefined
	expect(result.diagnostics, String(seed))
		.toEqual([])
	return { definition, handle: (result as Written).data, random }
}
const names = (definition: ExpressionDefinition, kind: 'formulas' | 'predicates' | 'properties'): string[] => Object.keys(definition[kind]!)

describe('records with sets, read through refs and with layers left out, compared with an independent reference', () => {
	it.each([['wide', 0, 80], ['small', 5000, 80]] as const)('evaluates %s definitions from seed %i', (size, from, count) => {
		const seen: Record<string, number> = { true: 0, false: 0, failed: 0, holds: 0, violated: 0 }
		for (const seed of range(from, count)) {
			const found = built(size, seed)
			if (!found)
				continue
			const { definition, handle, random } = found
			for (const index of range(0, 10)) {
				const inputs = randomInputs(definition.nouns, random)
				const about = `${seed}:${index}`
				const wanted = reference(definition, inputs)
				const result = evaluateExpression(handle, inputs) as Written
				expect(result.success, about)
					.toBe(true)
				for (const [kind, name] of [...names(definition, 'formulas')
					.map(name => ['formula', name] as const), ...names(definition, 'predicates')
					.map(name => ['predicate', name] as const)]) {
					const want: Outcome<unknown> = wanted[kind](name)
					const { diagnostic: _, ...found } = result[`${kind}s`][name]
					expect(found, `${about} ${name}`)
						.toEqual('failed' in want ? { status: 'failed' } : { status: 'value', value: want.value })
					if (kind === 'predicate')
						seen['failed' in want ? 'failed' : String(want.value)]!++
				}
				for (const name of names(definition, 'properties')) {
					const want = wanted.property(name)
					const outcome = 'failed' in want ? 'failed' : want.value
					expect((evaluateExpressionProperty(handle, name, inputs) as Written).outcome, `${about} ${name}`)
						.toBe(outcome)
					seen[outcome] = (seen[outcome] ?? 0) + 1
				}
			}
		}
		expect(Math.min(...Object.values(seen)), JSON.stringify(seen))
			.toBeGreaterThan(count / 3)
	})
})

/** 這組輸入是不是主張的反例。 */
function refutes(claim: Written, { formula, predicate, property }: Reference): boolean {
	const outcome: Outcome<unknown> = claim.formula ? formula(claim.formula) : claim.predicate ? predicate(claim.predicate) : property(claim.property)
	if (claim.kind === 'defined')
		return 'failed' in outcome
	return !('failed' in outcome) && outcome.value === (claim.kind === 'property' ? 'violated' : claim.kind === 'never')
}
/** 反例沒有列的名詞：展開時化簡掉、答案和它無關的 `record`（例如 `coalesce` 前面已經有必填的）。隨便給一個值，結果都一樣。 */
function complete(definition: ExpressionDefinition, inputs: Written, seed: number): Written {
	const others = Object.entries(randomInputs(definition.nouns, randomOf(seed)))
		.map(([name, value]) => [name, definition.nouns[name]!.type.type === 'list' ? [] : value])
	return { ...Object.fromEntries(others), ...inputs }
}
function claimsOf(definition: ExpressionDefinition): Exclude<ExpressionClaim, string>[] {
	return [
		...names(definition, 'formulas')
			.map(formula => ({ kind: 'defined' as const, formula })),
		...names(definition, 'predicates')
			.flatMap(predicate => [{ kind: 'always' as const, predicate }, { kind: 'never' as const, predicate }, { kind: 'defined' as const, predicate }]),
		...names(definition, 'properties')
			.map(property => ({ kind: 'property' as const, property })),
	]
}
/** 主張用到的名詞，連同它用的公式和 Predicate 用到的；讀清單的一定會用到 `nodes`。 */
function nounsUsed(definition: Written, claim: Written): readonly string[] {
	const found = new Set<string>()
	const visit = (value: Written): void => {
		if (typeof value !== 'object' || value === null)
			return
		for (const name of [value.noun, value.list]) {
			if (typeof name === 'string')
				found.add(name)
		}
		visit(definition.formulas[value.formula])
		visit(definition.predicates[value.predicate])
		Object.entries(value)
			.filter(([key]) => key !== 'type')
			.forEach(([, item]) => visit(item))
	}
	const property = definition.properties[claim.property]
	Object.keys(property?.followUp ?? {})
		.forEach(name => found.add(name))
	visit([property, definition.formulas[claim.formula], definition.predicates[claim.predicate]])
	return found.has('links') ? [...new Set(['nodes', ...found])] : [...found]
}

describe('proofs about records with sets checked against every input', () => {
	it.each([['proveExpression', 0, 24], ['checkExpression', 20000, 12]] as const)('answers with %s from seed %i', (how, from, count) => {
		const seen = { proved: 0, counterexample: 0, open: 0 }
		for (const seed of range(from, count)) {
			const { definition, handle } = built('small', seed)!
			for (const claim of claimsOf(definition)) {
				const about = `${seed} ${JSON.stringify(claim)}`
				const result: Written = how === 'proveExpression' ? proveExpression(handle, claim) : checkExpression(handle, claim, { samples: 40, shrinkSteps: 40 })
				if (result.status === 'counterexample') {
					seen.counterexample++
					expect(refutes(claim, reference(definition, complete(definition, result.inputs, seed))), about)
						.toBe(true)
				}
				else if (result.status === 'proved') {
					const all = everyInput(definition.nouns, nounsUsed(definition, claim), 2500)
					if (!all)
						continue
					seen.proved++
					expect(all.find(inputs => refutes(claim, reference(definition, inputs))), about)
						.toBeUndefined()
				}
				else {
					seen.open++
				}
			}
		}
		expect(Math.min(seen.proved, seen.counterexample), JSON.stringify(seen))
			.toBeGreaterThan(count)
	})
})
