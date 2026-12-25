// `edit`（移除、改、新增）和整份換成清單公式，和一個獨立的求值器對照（tests/expression/oracles/edits.ts）。定義由種子決定，同樣的種子一定得到同樣的定義和輸入；名詞的值域很小，全部的輸入都算過，
// 所以證明對不對是確定的。性質不挑，有反例的主張要找得到反例，或停在沒有完成。
import type { PlainInputs, Result } from '../../tests/expression/oracles/edits'
import type { ExpressionInputs } from './types'
import { describe, expect, it, vi } from 'vitest'
import { everyInput, randomDefinition, randomSourceOnly, reference, withRarePremise } from '../../tests/expression/oracles/edits'
import { randomOf } from '../../tests/expression/oracles/optional-values'
import { checkExpression, defineExpression, evaluateExpressionProperty, proveExpression } from './index'

// 隨機比對算得多，CI 的機器上會超過預設的 5 秒；這裡量的是對不對，不是快不快。
vi.setConfig({ testTimeout: 60_000 })

type Written = any

/** 換成輸入的寫法：數值是字串，沒有值的欄位不寫。 */
function shown(inputs: PlainInputs): ExpressionInputs {
	const cell = (value: number | string): string => String(value)
	return Object.fromEntries(Object.entries(inputs)
		.map(([noun, value]) => [noun, typeof value === 'number'
			? cell(value)
			: value.map(row => Object.fromEntries(Object.entries(row)
					.filter(([, item]) => item !== null)
					.map(([field, item]) => [field, cell(item!)])))]))
}
function build(seed: number, maxItems = true): { definition: Written, handle: Written } {
	const definition = randomDefinition(randomOf(seed)) as Written
	if (!maxItems)
		delete definition.nouns.items.type.maxItems
	const result = defineExpression(definition)
	expect(result.diagnostics, String(seed))
		.toEqual([])
	return { definition, handle: (result as Written).data }
}
/** 性質用到的名詞；`links` 只有寫到它的性質才用得到。 */
function nounsOf(definition: Written, name: string): Set<string> {
	const written = JSON.stringify([definition.properties[name], definition.predicates.known])
	const property = JSON.stringify(definition.properties[name])
	return new Set(['items', 'k', ...(property.includes('"links"') || (property.includes('"known"') && written.includes('"links"')) ? ['links'] : [])])
}
const seeds = (from: number, count: number): number[] => Array.from({ length: count }, (_, index) => from + index)

describe('edits compared with an independent reference', () => {
	it('evaluates every input of small definitions', () => {
		const seen: Record<Result['outcome'], number> = { holds: 0, violated: 0, unmet: 0, discarded: 0, failed: 0 }
		for (const seed of seeds(0, 60)) {
			const { definition, handle } = build(seed)
			for (const name of Object.keys(definition.properties)) {
				for (const [index, inputs] of everyInput(definition, nounsOf(definition, name))
					.entries()) {
					if (index % 7 !== seed % 7)
						continue
					const about = `${seed} ${name} ${JSON.stringify(inputs)}`
					const expected = reference(definition, name, inputs)
					const actual = evaluateExpressionProperty(handle, name, shown(inputs)) as Written
					expect(actual.outcome, about)
						.toBe(expected.outcome)
					seen[expected.outcome]++
					if (expected.next) {
						expect(actual.followUp, about)
							.toEqual(shown(expected.next))
					}
				}
			}
		}
		// 每一種結果都對照到夠多次。
		expect(Math.min(...Object.values(seen)))
			.toBeGreaterThan(300)
	})

	it.each([['', false], [' when the premise holds for one input in a million', true]])('never proves what an input violates, and only reports real counterexamples%s', (_, rare) => {
		const seen = { proved: 0, counterexample: 0, trueClaims: 0, falseClaims: 0 }
		for (const seed of seeds(1000, 60)) {
			const { definition, handle: plain } = build(seed)
			const handle = rare ? (defineExpression(withRarePremise(definition)) as Written).data : plain
			for (const name of Object.keys(definition.properties)) {
				const violated = everyInput(definition, nounsOf(definition, name))
					.some(inputs => reference(definition, name, inputs).outcome === 'violated')
				seen[violated ? 'falseClaims' : 'trueClaims']++
				const proof = proveExpression(handle, { kind: 'property', property: name })
				if (proof.status === 'incomplete')
					continue
				seen[proof.status]++
				expect(proof.status, `${seed} ${name}`)
					.toBe(violated ? 'counterexample' : 'proved')
				if (proof.status === 'counterexample') {
					expect(evaluateExpressionProperty(handle, name, proof.inputs), `${seed} ${name}`)
						.toMatchObject({ outcome: 'violated' })
				}
			}
		}
		// 大部分的主張兩邊都要有答案，不是都停在沒有完成。
		expect(seen.proved)
			.toBeGreaterThan(seen.trueClaims * 0.75)
		expect(seen.counterexample)
			.toBeGreaterThan(seen.falseClaims * 0.75)
	})

	it('draws 200 different definitions for the source-only comparison', () => {
		expect(new Set(seeds(4000, 200)
			.map(seed => JSON.stringify(randomSourceOnly(randomOf(seed))))).size)
			.toBe(200)
	})

	// 200 份定義分成四題：放在同一題時，CI 較慢的機器會超過時間上限。
	it.each([4000, 4050, 4100, 4150])('answers the same for nouns that belong to the source inputs only (50 definitions from seed %i)', (from) => {
		const seen = { proved: 0, counterexample: 0, incomplete: 0, dangling: 0, failed: 0 }
		for (const seed of seeds(from, 50)) {
			const definition = randomSourceOnly(randomOf(seed)) as Written
			const result = defineExpression(definition) as Written
			expect(result.diagnostics, String(seed))
				.toEqual([])
			for (const [at, name] of Object.keys(definition.properties)
				.entries()) {
				let violated = false
				for (const [index, inputs] of everyInput(definition, new Set(['items', 'k', 'links']))
					.entries()) {
					const expected = reference(definition, name, inputs)
					violated ||= expected.outcome === 'violated'
					if (index % 11 !== (seed + at) % 11)
						continue
					const actual = evaluateExpressionProperty(result.data, name, shown(inputs)) as Written
					expect(actual.outcome, `${seed} ${name} ${JSON.stringify(inputs)}`)
						.toBe(expected.outcome)
					const [link] = inputs.links as readonly Written[]
					if (link && expected.next && !(expected.next.items as readonly Written[]).some(row => row.id === link.to))
						seen.dangling++
					if (expected.outcome === 'failed')
						seen.failed++
				}
				const proof = proveExpression(result.data, { kind: 'property', property: name })
				seen[proof.status]++
				if (proof.status !== 'incomplete') {
					expect(proof.status, `${seed} ${name}`)
						.toBe(violated ? 'counterexample' : 'proved')
				}
			}
		}
		expect(Math.min(...Object.values(seen)))
			.toBeGreaterThan(12)
	})

	it('only claims a size that no input within it violates when the list has no maxItems', () => {
		let bounded = 0
		for (const seed of seeds(2000, 12)) {
			const { definition, handle } = build(seed, false)
			for (const name of Object.keys(definition.properties)) {
				const result = checkExpression(handle, { kind: 'property', property: name }, { samples: 20, limits: { maxWork: 100_000 } }) as Written
				const size = result.status === 'proved' ? Number.POSITIVE_INFINITY : result.bounded?.size
				if (size === undefined || result.status === 'counterexample')
					continue
				bounded++
				const violated = everyInput(definition, nounsOf(definition, name))
					.filter(inputs => (inputs.items as readonly unknown[]).length <= size)
					.find(inputs => reference(definition, name, inputs).outcome === 'violated')
				expect(violated, `${seed} ${name}`)
					.toBeUndefined()
			}
		}
		expect(bounded)
			.toBeGreaterThan(5)
	})

	it('claims no missing value only when no input has one', () => {
		let proved = 0
		for (const seed of seeds(3000, 30)) {
			const { definition, handle } = build(seed)
			for (const name of Object.keys(definition.properties)) {
				const proof = proveExpression(handle, { kind: 'given', property: name })
				if (proof.status !== 'proved')
					continue
				proved++
				const absent = everyInput(definition, nounsOf(definition, name))
					.map(inputs => evaluateExpressionProperty(handle, name, shown(inputs)) as Written)
					.find(result => result.outcome === 'failed' && result.diagnostic.code === 'VALUE_ABSENT')
				expect(absent, `${seed} ${name}`)
					.toBeUndefined()
			}
		}
		expect(proved)
			.toBeGreaterThan(20)
	})
})
