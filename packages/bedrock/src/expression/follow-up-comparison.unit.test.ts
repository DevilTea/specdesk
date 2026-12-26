// 「第二組輸入合不合法」的主張（`fits`、`linked`）和一個獨立的求值器對照（tests/expression/oracles/edits.ts）。定義由種子決定；名詞的值域很小，全部的輸入都算過，所以證明對不對是確定的。
import type { PlainInputs } from '../../tests/expression/oracles/edits'
import type { ExpressionInputs } from './types'
import { describe, expect, it, vi } from 'vitest'
import { everyInput, everyLinkedInput, everyRefInput, followUpReference, randomFact, randomFollowUp, randomRefs, withRarePremise } from '../../tests/expression/oracles/edits'
import { randomOf } from '../../tests/expression/oracles/optional-values'
import { checkExpression, defineExpression, evaluateExpressionFollowUp, proveExpression } from './index'

// 隨機比對算得多，CI 的機器上會超過預設的 5 秒；這裡量的是對不對，不是快不快。
vi.setConfig({ testTimeout: 60_000 })

type Written = any
const ASKED = [undefined, 'links'] as const

/** 換成輸入的寫法：數值是字串，沒有值的欄位不寫。 */
function shown(inputs: PlainInputs): ExpressionInputs {
	return Object.fromEntries(Object.entries(inputs)
		.map(([noun, value]) => [noun, typeof value === 'number'
			? String(value)
			: value.map(row => Object.fromEntries(Object.entries(row)
					.filter(([, item]) => item !== null)
					.map(([field, item]) => [field, String(item!)])))]))
}
function build(seed: number, unlimited = false): { definition: Written, handle: Written } {
	const definition = randomFollowUp(randomOf(seed)) as Written
	if (unlimited)
		delete definition.nouns.items.type.maxItems
	const result = defineExpression(definition)
	expect(result.diagnostics, String(seed))
		.toEqual([])
	return { definition, handle: (result as Written).data }
}
const claimOf = (property: string, noun: 'links' | undefined): Written => noun ? { kind: 'linked', property, noun } : { kind: 'fits', property }
const seeds = (from: number, count: number): number[] => Array.from({ length: count }, (_, index) => from + index)

describe('claims about the second set of inputs, compared with an independent reference', () => {
	it('evaluates every input of small definitions', () => {
		const seen: Record<string, number> = { holds: 0, violated: 0, unmet: 0, discarded: 0, failed: 0 }
		for (const seed of seeds(0, 60)) {
			const { definition, handle } = build(seed)
			for (const name of Object.keys(definition.properties)) {
				for (const [index, inputs] of everyLinkedInput(definition)
					.entries()) {
					if (index % 13 !== seed % 13)
						continue
					for (const noun of ASKED) {
						const expected = followUpReference(definition, name, inputs, noun)
						const actual = evaluateExpressionFollowUp(handle, claimOf(name, noun), shown(inputs)) as Written
						expect(actual.outcome, `${seed} ${name} ${noun} ${JSON.stringify(inputs)}`)
							.toBe(expected)
						seen[expected]!++
					}
				}
			}
		}
		// 每一種結果都對照到夠多次。
		expect(Math.min(...Object.values(seen)))
			.toBeGreaterThan(300)
	})

	it.each([['', false], [' when the premise holds for one input in a million', true]])('never proves what an input violates, and only reports real counterexamples%s', (_, rare) => {
		const seen = { proved: 0, vacuous: 0, counterexample: 0, trueClaims: 0, falseClaims: 0, unchecked: 0 }
		for (const seed of seeds(1000, 60)) {
			const { definition, handle: plain } = build(seed)
			const handle = rare ? (defineExpression(withRarePremise(definition)) as Written).data : plain
			const all = everyLinkedInput(definition)
			for (const name of Object.keys(definition.properties)) {
				for (const noun of ASKED) {
					const about = `${seed} ${name} ${noun}`
					const outcomes = new Set(all.map(inputs => followUpReference(definition, name, inputs, noun)))
					const truth = outcomes.has('violated') ? 'counterexample' : outcomes.has('holds') ? 'proved' : 'vacuous'
					seen[truth === 'counterexample' ? 'falseClaims' : truth === 'proved' ? 'trueClaims' : 'unchecked']++
					const proof = proveExpression(handle, claimOf(name, noun))
					if (proof.status !== 'incomplete') {
						expect(proof.status, about)
							.toBe(truth === 'counterexample' ? 'counterexample' : 'proved')
					}
					const result = checkExpression(handle, claimOf(name, noun)) as Written
					if (result.status === 'counterexample') {
						seen.counterexample++
						expect(truth, about)
							.toBe('counterexample')
						expect(evaluateExpressionFollowUp(handle, claimOf(name, noun), result.inputs), about)
							.toMatchObject({ outcome: 'violated', diagnostic: result.diagnostic })
					}
					// 沒有輸入檢查得到的主張不能回報成證明。
					if (result.status === 'proved' || result.reason === 'vacuous') {
						seen[result.status === 'proved' ? 'proved' : 'vacuous']++
						expect(result.status === 'proved' ? 'proved' : 'vacuous', about)
							.toBe(truth)
					}
				}
			}
		}
		expect(seen.proved)
			.toBeGreaterThan(seen.trueClaims * 0.75)
		expect(seen.counterexample)
			.toBeGreaterThan(seen.falseClaims * 0.75)
		expect(Math.min(...Object.values(seen)))
			.toBeGreaterThan(5)
	})

	it('does not read more out of a premise about the items than it says', () => {
		const seen = { proved: 0, counterexample: 0, trueClaims: 0, falseClaims: 0, holds: 0, violated: 0, unmet: 0, failed: 0 }
		for (const seed of seeds(5000, 400)) {
			const definition = randomFact(randomOf(seed)) as Written
			const plain = defineExpression(definition) as Written
			expect(plain.diagnostics, String(seed))
				.toEqual([])
			const outcomes = everyInput(definition, new Set())
				.map((inputs, index) => {
					const expected = followUpReference(definition, 'p', inputs)
					if (index % 19 === seed % 19) {
						expect((evaluateExpressionFollowUp(plain.data, claimOf('p', undefined), shown(inputs)) as Written).outcome, `${seed} ${JSON.stringify(inputs)}`)
							.toBe(expected)
						seen[expected as 'holds']++
					}
					return expected
				})
			const violated = outcomes.includes('violated')
			seen[violated ? 'falseClaims' : 'trueClaims']++
			for (const { data } of [plain, defineExpression(withRarePremise(definition)) as Written]) {
				const { status } = proveExpression(data, claimOf('p', undefined))
				if (status === 'incomplete')
					continue
				seen[status]++
				expect(status, String(seed))
					.toBe(violated ? 'counterexample' : 'proved')
			}
		}
		expect(seen.proved)
			.toBeGreaterThan(seen.trueClaims * 2 * 0.75)
		expect(seen.counterexample)
			.toBeGreaterThan(seen.falseClaims * 2 * 0.75)
		expect(Math.min(...Object.values(seen)))
			.toBeGreaterThan(40)
	})

	it('looks at the refs in a list inside an item or a record only when the followUp keeps that list', () => {
		const uses: Written = { type: 'list', maxItems: 1, optional: true, fields: { to: { type: 'ref', list: 'items' }, a: { type: 'integer', min: '0', max: '1' } } }
		const seen = { proved: 0, counterexample: 0, removed: 0 }
		for (const seed of seeds(3000, 60)) {
			const { formulas = {}, predicates = {}, ...written } = randomFollowUp(randomOf(seed)) as Written
			// 讀到 `links` 的公式和 Predicate 拿掉，用到它們的性質不看。
			const names = ['links']
			const reads = (value: unknown): boolean => names.some(name => JSON.stringify(value)
				.includes(`"${name}"`))
			const all = Object.entries({ ...formulas, ...predicates })
			// 一層一層找：讀到拿掉的那些的也拿掉。
			all.forEach(() => names.push(...all.filter(([name, value]) => !names.includes(name) && reads(value))
				.map(([name]) => name)))
			const without = (entries: Written): Written => Object.fromEntries(Object.entries(entries)
				.filter(([name]) => !names.includes(name)))
			const definition: Written = { ...written, formulas: without(formulas), predicates: without(predicates) }
			const { chance, pick } = randomOf(seed + 1)
			for (const [name, { assume, followUp: { links: _links, ...followUp } }] of Object.entries(definition.properties as Record<string, Written>)) {
				if (reads([assume ?? null, followUp]))
					continue
				const single = chance(50)
				const own = (field: string): Written => single ? { noun: 'bags', follow: [field] } : { field, of: 'bag' }
				const limit = pick([0, 1, 2])
				const kept = (n: number): boolean => n >= limit
				const next = { op: 'if', condition: { op: 'lt', args: [own('n'), { literal: { type: 'integer', value: String(limit) } }] }, then: { absent: true }, else: own('uses') }
				const bags = single ? { record: { n: own('n'), uses: next } } : { op: 'map', as: 'bag', set: { uses: next } }
				const fields = { n: { type: 'integer', min: '0', max: '1' }, uses }
				const defined = defineExpression({
					...definition,
					nouns: { ...definition.nouns, bags: { type: single ? { type: 'record', fields } : { type: 'list', maxItems: 1, fields } } },
					properties: { [name]: { ...(assume ? { assume } : {}), followUp: { ...followUp, bags }, holds: { op: 'eq', args: [own('n'), own('n')].map(() => ({ literal: { type: 'integer', value: '1' } })) } } },
				}) as Written
				expect(defined.diagnostics, String(seed))
					.toEqual([])
				const claim = { kind: 'linked', property: name, noun: 'bags' } as const
				const about = `${seed} ${name} ${single}`
				const property = { ...definition, properties: { [name]: { assume, followUp } } }
				const outcomes = new Set<string>()
				// `links` 是每一種裡面的清單；拿掉之後和沒有一筆一樣。
				for (const [index, inputs] of everyLinkedInput(definition)
					.filter(({ links }) => (links as readonly Written[]).every(row => row.to !== null))
					.entries()) {
					for (const n of [0, 1]) {
						const expected = followUpReference(property, name, { ...inputs, links: kept(n) ? inputs.links! : [] }, 'links')
						outcomes.add(expected)
						if ((index + n) % 17 !== 0)
							continue
						const { links, ...rest } = shown(inputs) as Written
						const bag = { n: String(n), uses: links }
						expect((evaluateExpressionFollowUp(defined.data, claim, { ...rest, bags: single ? bag : [bag] }) as Written).outcome, `${about} ${n} ${JSON.stringify(inputs)}`)
							.toBe(expected)
						seen.removed += !kept(n) && links.length > 0 ? 1 : 0
					}
				}
				const { status } = checkExpression(defined.data, claim)
				if (status === 'proved') {
					expect([outcomes.has('violated'), outcomes.has('holds')], about)
						.toEqual([false, true])
				}
				if (status === 'counterexample') {
					expect([...outcomes], about)
						.toContain('violated')
				}
				if (status === 'proved' || status === 'counterexample')
					seen[status]++
			}
		}
		expect(Math.min(...Object.values(seen)))
			.toBeGreaterThan(5)
	})

	it('takes a ref as linked without a search only when it is copied from a ref or an identity', () => {
		const seen = { proved: 0, counterexample: 0, trueClaims: 0, falseClaims: 0, unlimited: 0 }
		for (const seed of seeds(7000, 300)) {
			const definition = randomRefs(randomOf(seed)) as Written
			const claim = { kind: 'linked', property: 'p', noun: Object.keys(definition.properties.p.followUp)[0]! } as const
			const built = defineExpression(definition) as Written
			expect(built.diagnostics, String(seed))
				.toEqual([])
			const violated = everyRefInput(definition)
				.some(inputs => (evaluateExpressionFollowUp(built.data, claim, inputs) as Written).outcome === 'violated')
			seen[violated ? 'falseClaims' : 'trueClaims']++
			// 清單沒有上限時，有反例的一定還是有；全部的輸入都沒有反例的，證出來的才數。
			const unlimited = JSON.parse(JSON.stringify(definition), (key, value) => key === 'maxItems' ? undefined : value) as Written
			for (const one of [definition, withRarePremise(definition), unlimited, withRarePremise(unlimited)] as Written[]) {
				const { status } = proveExpression((defineExpression(one) as Written).data, claim)
				if (status === 'incomplete')
					continue
				seen[status]++
				seen.unlimited += status === 'proved' && one.nouns.items.type.maxItems === undefined ? 1 : 0
				expect(status, `${seed} ${JSON.stringify(definition.properties)}`)
					.toBe(violated ? 'counterexample' : 'proved')
			}
		}
		expect(Math.min(...Object.values(seen)))
			.toBeGreaterThan(60)
	})

	it('only claims a size that no input within it violates when the list has no maxItems', () => {
		let bounded = 0
		for (const seed of seeds(2000, 12)) {
			const { definition, handle } = build(seed, true)
			for (const name of Object.keys(definition.properties)) {
				for (const noun of ASKED) {
					const result = checkExpression(handle, claimOf(name, noun), { samples: 20, limits: { maxWork: 100_000 } }) as Written
					const size = result.status === 'proved' ? Number.POSITIVE_INFINITY : result.bounded?.size
					if (size === undefined || result.status === 'counterexample')
						continue
					bounded++
					const violated = everyLinkedInput(definition)
						.filter(inputs => (inputs.items as readonly unknown[]).length <= size)
						.find(inputs => followUpReference(definition, name, inputs, noun) === 'violated')
					expect(violated, `${seed} ${name} ${noun}`)
						.toBeUndefined()
				}
			}
		}
		expect(bounded)
			.toBeGreaterThan(5)
	})
})
