import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { countExpressionPatternTexts, describeExpressionPattern } from './index'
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

describe('how many texts a pattern matches', () => {
	const LIMIT = 2n ** 64n
	const count = (source: string, maxLength?: number, atMost = LIMIT) => countExpressionPatternTexts(source, { ...(maxLength === undefined ? {} : { maxLength }), atMost })

	/** 只用 a、b 兩個字元的小樣式：每一層最多加倍，所以有限的最長 8 個字元，無限的在 9 到 12 個字元之間一定還有。 */
	const LONGEST = 8
	const small = (depth: number): fc.Arbitrary<string> => depth === 0
		? fc.constantFrom('a', 'b', '[ab]', '[^\\s\\S]', '')
		: fc.oneof(
				small(0),
				fc.tuple(small(depth - 1), small(depth - 1))
					.map(([left, right]) => `(?:${left})(?:${right})`),
				fc.tuple(small(depth - 1), small(depth - 1))
					.map(([left, right]) => `(?:${left}|${right})`),
				fc.tuple(small(depth - 1), fc.constantFrom('*', '+', '?', '{2}', '{0,2}', '{1,2}', '{0}'))
					.map(([inner, repeat]) => `(?:${inner})${repeat}`),
			)
	const texts = ((): readonly string[] => {
		const all = ['']
		for (const text of all) {
			if (text.length < LONGEST + 4)
				all.push(`${text}a`, `${text}b`)
		}
		return all
	})()

	it('agrees with listing every text over a small alphabet', () => {
		const seen = { infinite: 0, more: 0, counted: 0, none: 0, several: 0 }
		fc.assert(fc.property(small(3)
			.filter(source => source !== ''), fc.integer({ min: 0, max: LONGEST }), fc.bigInt({ min: 0n, max: 20n }), (source, maxLength, atMost) => {
			// 用 JavaScript 的 RegExp 逐一比對，和要測的自動機沒有共用程式。
			const standard = new RegExp(`^(?:${source})$`, 'u')
			const matched = texts.filter(text => standard.test(text))
			const infinite = matched.some(text => text.length > LONGEST)
			const within = (texts: readonly string[], most: bigint) => texts.length > most ? 'more' : BigInt(texts.length)
			expect(count(source), source)
				.toBe(infinite ? 'infinite' : BigInt(matched.length))
			const short = matched.filter(text => text.length <= maxLength)
			expect(count(source, maxLength), `${source} up to ${maxLength}`)
				.toBe(BigInt(short.length))
			expect(count(source, maxLength, atMost), `${source} up to ${maxLength}, at most ${atMost}`)
				.toBe(within(short, atMost))
			seen[infinite ? 'infinite' : 'counted']++
			seen.more += short.length > atMost ? 1 : 0
			seen.none += matched.length === 0 ? 1 : 0
			seen.several += short.length > 1 ? 1 : 0
		}), { numRuns: 400, seed: 564 })
		for (const [kind, times] of Object.entries(seen)) {
			expect(times, kind)
				.toBeGreaterThan(20)
		}
	}, 60_000)

	it.each<[string, string, number | undefined, bigint | 'more' | 'infinite']>([
		['9 個', '[A-C][1-3]', undefined, 9n],
		['空的也算一段', 'a?', undefined, 2n],
		['只有空的', '(?:)', undefined, 1n],
		['maxLength 截斷', '[ab]*', 3, 15n],
		['maxLength 比最短的還短', 'a{5}', 3, 0n],
		['maxLength 沒有截到', '[A-C][1-3]', 36, 9n],
		['同一段文字有好幾種比對法', '(?:a|a|aa?)(?:a|b)?', undefined, 5n],
		['沒有 maxLength 的重複', '[a-z]+', undefined, 'infinite'],
		['重複的裡面是空的', '(?:)*', undefined, 1n],
		['重複 0 次', '(?:a*){0}', undefined, 1n],
		['走得到、但是到不了結尾的圈', 'b|a*[^\\s\\S]', undefined, 1n],
		['走得到、但是到不了結尾的圈，maxLength 很大', 'b|a*[^\\s\\S]', 1_000_000_000, 1n],
		['進不去的圈', 'b|[^\\s\\S]a*', undefined, 1n],
		['裡面沒有文字的圈', 'b[^\\s\\S]*', undefined, 1n],
		['沒有文字符合', '[^\\s\\S]', undefined, 0n],
		['UUID', '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}', undefined, 'more'],
		['UUID，另外有 maxLength', '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}', 36, 'more'],
		['剛好 2 的 64 次方個', '[0-9a-f]{16}', undefined, LIMIT],
		['比 2 的 64 次方多一個', '[0-9a-f]{16}|g', undefined, 'more'],
		['任何一個字元，不含代理對和換行', '.', undefined, 0x110000n - 0x800n - 7n],
		['很長的文字，每個長度一段', 'a*', 10_000, 10_001n],
	])('%s', (_, source, maxLength, expected) => {
		expect(count(source, maxLength))
			.toBe(expected)
	})

	it('looks at a large repeated class once, and counts its ranges as steps', () => {
		// 不相鄰的字元，每一個都是一段範圍。
		const letters = Array.from({ length: 100_000 }, (_, index) => String.fromCodePoint(0x10000 + index * 2))
			.join('')
		// 字元太多，數不完；每次重複都看一遍的話，還沒開始數就要十幾秒。
		expect(count(`(?:[${letters}]{100}){19}|1`))
			.toBeUndefined()
		// 重複的是同一個集合，只算一次；分開寫的每一個都算。
		const some = letters.slice(0, 2_000)
		expect(samePattern(`[${some}]{60}`, 'a', { left: 50_000 }))
			.toBe(false)
		expect(samePattern(`[${some}]`.repeat(60), 'a', { left: 50_000 }))
			.toBeUndefined()
	}, 10_000)

	it('does not know when counting takes too many steps, or when the pattern is refused', () => {
		expect(count('[ab]*a[ab]{30}', 60, 2n ** 100n))
			.toBeUndefined()
		expect(count('a*', 1_000_000_000))
			.toBeUndefined()
		expect(count('a$'))
			.toBeUndefined()
	})
})
