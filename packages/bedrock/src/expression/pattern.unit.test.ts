import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { describeExpressionPattern } from './index'
import { limitedMatcher, matchesPattern, matchPattern, patternOf, patternTexts, patternVariants, readPattern, samePattern, shortestText, spend } from './pattern'

function problem(source: string): string | undefined {
	const read = readPattern(source)
	return 'problem' in read ? read.problem : undefined
}

/** 隨機的樣式：收得下的每一種寫法都會出現。 */
const atom = fc.constantFrom('a', 'b', 'é', '😀', '.', '\\d', '\\D', '\\w', '\\W', '\\s', '\\S', '\\.', '\\\\', '\\/', '\\t', '[ab]', '[^a]', '[a-c\\d]', '[^\\w ]', '[a\\-z]', '[-a]', '[a-]', '[\\^a]')
const quantifier = fc.constantFrom('', '', '', '*', '+', '?', '{2}', '{1,}', '{0,2}', '{1,3}', '*?', '+?', '??', '{1,2}?')
const { pattern } = fc.letrec<{ pattern: string, item: string }>(tie => ({
	item: fc.tuple(fc.oneof({ maxDepth: 3 }, atom, tie('pattern')
		.map(inner => `(?:${inner})`), tie('pattern')
		.map(inner => `(${inner})`)), quantifier)
		.map(([body, repeat]) => `${body}${repeat}`),
	pattern: fc.array(fc.array(tie('item'), { minLength: 0, maxLength: 3 })
		.map(items => items.join('')), { minLength: 1, maxLength: 2 })
		.map(options => options.join('|'))
		.filter(source => source !== ''),
}))
const text = fc.array(fc.constantFrom('a', 'b', 'c', 'é', '😀', '1', ' ', '.', '-', '_', '\\', '/', '\t', '^', '　', 'Z'), { maxLength: 6 })
	.map(chars => chars.join(''))

describe('patterns over a whole text (D497)', () => {
	it('matches the whole text like the exported JSON Schema pattern', () => {
		fc.assert(fc.property(pattern, fc.array(text, { minLength: 1, maxLength: 5 }), (source, values) => {
			const compiled = readPattern(source)
			if ('problem' in compiled)
				throw new Error(`${source}: ${compiled.problem}`)
			const standard = new RegExp(compiled.anchored, 'u')
			// 產生的文字只比短的：巢狀的重複在 JavaScript 的 RegExp 上會跑到指數時間。
			for (const value of [...values, ...Object.values(patternTexts(source))
				.flat()
				.filter((generated: string) => generated.length <= 8)]) {
				expect(matchesPattern(source, value), `${source} on ${JSON.stringify(value)}`)
					.toBe(standard.test(value))
			}
		}), { numRuns: 300, seed: 498 })
	}, 60_000)

	it.each([
		['[a-z][A-Za-z0-9]*', ['orderId', 'a'], ['OrderId', 'order-id', '', 'orderId ']],
		['.*\\S.*', ['x', ' x ', '理由'], ['', '   ', '　']],
		['a{2,3}|b', ['aa', 'aaa', 'b'], ['a', 'aaaa', 'bb', 'aab']],
		['(?<stem>.+?)(?:\\.[^./]+)?', ['notes.txt', 'Makefile'], ['']],
		['[^@]+@(?<domain>.+)', ['x@y.com'], ['x', '@y']],
		['a||b', ['', 'a', 'b'], ['ab']],
	])('%s', (source, matching, failing) => {
		for (const value of matching) {
			expect(matchesPattern(source, value), value)
				.toBe(true)
		}
		for (const value of failing) {
			expect(matchesPattern(source, value), value)
				.toBe(false)
		}
	})

	it.each([
		['', /not empty/],
		['(?=a)b', /lookahead/],
		['(?!a)b', /lookahead/],
		['(?<=a)b', /lookahead, lookbehind/],
		['(?<!a)b', /lookahead, lookbehind/],
		['(a)\\1', /back references/],
		['(?<x>a)\\k<x>', /back references/],
		['^a', /leave out \^ and \$/],
		['a$', /leave out \^ and \$/],
		['\\ba', /\\b/],
		['\\p{L}', /\\p/],
		['a\\n', /line breaks/],
		['a\nb', /line breaks/],
		['a\\', /cannot end/],
		['\\q', /Unknown escape/],
		['a{101}', /at most 100/],
		['a{1,101}', /at most 100/],
		['a{3,2}', /backwards/],
		['a{,2}', /\{n,m\}/],
		['a{', /\{n,m\}/],
		['*a', /Nothing to repeat/],
		['{2}', /Nothing to repeat/],
		['a**', /Nothing to repeat/],
		['a]', /Write \\\]/],
		['a}', /Write \\\}/],
		['[]', /empty/],
		['[^]', /empty/],
		['[a', /Unclosed \[/],
		['[[a]', /Write \\\[/],
		['[z-a]', /backwards/],
		['[\\d-z]', /range/],
		['(a', /Unclosed \(/],
		['a)', /Unmatched/],
		['(?<Name>a)', /camelCase/],
		['(?<x>a)(?<x>b)', /twice/],
		['(?i)a', /flags/],
		[`${'('.repeat(60)}a${')'.repeat(60)}`, /at most 50 groups/],
		['(?:a{100}){100}', /too large/],
		[`${'(?:'.repeat(20)}${'){100}'.repeat(20)}`, /too large/],
	])('refuses %j and says why', (source, message) => {
		expect(problem(source))
			.toMatch(message)
	})

	it('takes time in proportion to the text, not exponential in it', () => {
		for (const source of ['(?:a+)+b', '(?:a|a)*b', '(?:a?){50}a{50}']) {
			const steps = (length: number): number => matchPattern(patternOf(source), 'a'.repeat(length)).steps
			// 文字變成 10 倍，步數大約 10 倍（留一點頭尾的餘裕）。
			expect(steps(10_000) / steps(1_000), source)
				.toBeLessThan(11)
		}
	})

	it('generates texts for sampling: matching and failing ones, with every repeat at its bounds', () => {
		fc.assert(fc.property(pattern, (source) => {
			const { matching, failing } = patternTexts(source)
			expect(matching.every(value => matchesPattern(source, value)))
				.toBe(true)
			expect(failing.some(value => matchesPattern(source, value)))
				.toBe(false)
			const { shortest } = patternOf(source)
			if (Number.isFinite(shortest)) {
				expect([...shortestText(source)].length)
					.toBe(shortest)
				expect(matching)
					.toContain(shortestText(source))
			}
		}), { numRuns: 200, seed: 498 })
		const code = patternTexts('[A-Z]{2,20}')
		expect(new Set(code.matching.map(value => value.length)))
			.toEqual(new Set([...code.matching.map(value => value.length), 2, 3, 19, 20]))
		expect(code.failing.map(value => value.length))
			.toEqual(expect.arrayContaining([0, 1, 21]))
		// 識別欄位要很多個不同的值。
		expect(new Set(patternTexts('[a-z][0-9]', 32).matching).size)
			.toBeGreaterThanOrEqual(32)
		// 巢狀的重複不會越乘越多。
		expect(patternTexts(`${'(?:'.repeat(40)}a${')*'.repeat(40)}`).matching.length)
			.toBeGreaterThan(0)
	}, 30_000)

	it('changes one repeat at a time and knows when nothing changed', () => {
		expect(patternVariants('[a-z]{2,20}'))
			.toEqual(['[a-z]{1,20}', '[a-z]{3,20}', '[a-z]{2,19}', '[a-z]{2,21}'])
		expect(patternVariants('a+b*c?d{3}e{2,}'))
			.toEqual(['a*b*c?d{3}e{2,}', 'a{2,}b*c?d{3}e{2,}', 'a+b+c?d{3}e{2,}', 'a+b*c{1}d{3}e{2,}', 'a+b*c{0,2}d{3}e{2,}', 'a+b*c?d{2}e{2,}', 'a+b*c?d{4}e{2,}', 'a+b*c?d{3}e+', 'a+b*c?d{3}e{3,}'])
		expect(patternVariants('abc'))
			.toEqual([])
		expect(patternVariants('a{100}'))
			.toEqual(['a{99}'])
		expect(samePattern('(?:a*)*', '(?:a+)*'))
			.toBe(true)
		expect(samePattern('a|b', '[ab]'))
			.toBe(true)
		expect(samePattern('a*', 'a+'))
			.toBe(false)
		fc.assert(fc.property(pattern, pattern, text, (a, b, value) => {
			if (samePattern(a, b) === true) {
				expect(matchesPattern(a, value), `${a} and ${b}`)
					.toBe(matchesPattern(b, value))
			}
			expect(samePattern(a, a))
				.not
				.toBe(false)
		}), { numRuns: 100, seed: 498 })
		expect(samePattern('(?:.?a){90}.*', '(?:.?a){90}.+'))
			.toBeUndefined()
	}, 30_000)

	it('leaves out a change that makes the pattern too large', () => {
		// 剛好 2,000 步：次數多一次就收不下，少一次的才列。
		expect(patternVariants('(?:a{20}){100}'))
			.toEqual(['(?:a{20}){99}', '(?:a{19}){100}'])
		const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
		const largest = `${label}(?:\\.${label}){1,8}`
		expect(readPattern(largest))
			.toHaveProperty('program')
		const variants = patternVariants(largest)
		expect(variants.length)
			.toBeGreaterThan(5)
		for (const variant of variants) {
			expect(readPattern(variant), variant)
				.toHaveProperty('program')
			expect(() => samePattern(largest, variant))
				.not
				.toThrow()
		}
	}, 30_000)

	it('stops after a fixed number of steps, whatever the pattern', () => {
		const heavy = '.{0,100}.{0,100}.{100}.{100}'
		const cost = matchPattern(patternOf(heavy), 'a'.repeat(300)).steps
		expect(cost)
			.toBeGreaterThan(100_000)
		const budget = { left: cost + 10 }
		expect(spend(budget, () => matchesPattern(heavy, 'a'.repeat(300))))
			.toBe(true)
		expect(budget.left)
			.toBe(10)
		// 用完就停，之後的都不做；例外不會跑到外面。
		expect(spend(budget, () => matchesPattern(heavy, 'a'.repeat(300))))
			.toBeUndefined()
		expect(budget.left)
			.toBe(0)
		expect(spend(budget, () => matchesPattern('a', 'a')))
			.toBeUndefined()
		// 外面那一層先用完時，裡面的不當成自己用完。
		const [outer, inner] = [{ left: 100 }, { left: 1_000 }]
		expect(spend(outer, () => spend(inner, () => matchesPattern(heavy, 'a'.repeat(300))) ?? 'inner'))
			.toBeUndefined()
		expect(() => spend({ left: 10 }, () => {
			throw new Error('own')
		}))
			.toThrow('own')
		// 沒有預算時照常比完。
		expect(matchesPattern(heavy, 'a'.repeat(300)))
			.toBe(true)

		const matcher = limitedMatcher(cost + 10)
		expect([matcher(heavy, 'a'.repeat(300)), matcher(heavy, 'b'.repeat(300)), matcher(heavy, 'a'.repeat(300))])
			.toEqual([true, undefined, true])
	})

	it.each([
		'.{0,100}.{0,100}.{100}.{100}',
		'.{0,100}'.repeat(5) + '.{100}'.repeat(5),
		'(?:.?){100}'.repeat(5) + '.{100}'.repeat(5),
		`${'(?:.?){100}'.repeat(5)}${'.{100}'.repeat(5)}.*`,
		`(?:${Array.from({ length: 200 })
			.fill('.{1,2}')
			.join('|')})*`,
		'(?:(?:(?:a?){10}){10}){10}',
	])('writes texts of a very large pattern in a bounded number of steps: %s', (source) => {
		const budget = { left: Number.MAX_SAFE_INTEGER }
		const { matching, failing, bounds } = spend(budget, () => patternTexts(source))!
		// 三段合起來的上限，加上每一段最後超過的那一步。
		expect(Number.MAX_SAFE_INTEGER - budget.left)
			.toBeLessThan(1_010_000)
		expect(matching)
			.toContain(shortestText(source))
		expect(bounds)
			.toContain(shortestText(source))
		for (const text of matching.slice(0, 5)) {
			expect(matchesPattern(source, text))
				.toBe(true)
		}
		for (const text of failing.slice(0, 5)) {
			expect(matchesPattern(source, text))
				.toBe(false)
		}
		const described = describeExpressionPattern(source)
		expect(described.valid && described.matching.length)
			.toBeGreaterThan(0)
	})

	it('describes a pattern for readers: its structure and examples', () => {
		expect(describeExpressionPattern('[a-z][A-Za-z0-9]*'))
			.toMatchObject({ valid: true, part: { kind: 'sequence', parts: [
				{ kind: 'characters', characters: [{ from: 'a', to: 'z' }] },
				{ kind: 'repeat', min: 0, part: { kind: 'characters', characters: [{ from: 'A', to: 'Z' }, { from: 'a', to: 'z' }, { from: '0', to: '9' }] } },
			] } })
		expect(describeExpressionPattern('ab(?<n>\\d)|[^x\\s]'))
			.toMatchObject({ valid: true, part: { kind: 'choice', options: [
				{ kind: 'sequence', parts: [{ kind: 'text', text: 'ab' }, { kind: 'group', name: 'n', part: { kind: 'characters', characters: [{ class: 'digit' }] } }] },
				{ kind: 'characters', not: true, characters: [{ text: 'x' }, { class: 'space' }] },
			] } })
		const described = describeExpressionPattern('[A-Z]{2,20}', { maxLength: 5 })
		if (!described.valid)
			throw new Error(described.message)
		expect(described.matching.length)
			.toBeGreaterThan(1)
		expect(described.matching.every(value => value.length <= 5 && matchesPattern('[A-Z]{2,20}', value)))
			.toBe(true)
		expect(described.failing.length)
			.toBeGreaterThan(0)
		expect(described.failing.some(value => matchesPattern('[A-Z]{2,20}', value)))
			.toBe(false)
		expect(describeExpressionPattern('a$'))
			.toMatchObject({ valid: false })
		expect(describeExpressionPattern('a{30}'))
			.toMatchObject({ matching: ['a'.repeat(30)] })
	})
})
