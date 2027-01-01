import type { ExpressionTextFormat } from './pattern'

import { describe, expect, it } from 'vitest'
import { matchesPattern, shareExpressionTexts } from './pattern'

const LIMIT = 2n ** 63n - 1n
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const fits = ({ pattern, maxLength }: ExpressionTextFormat, text: string): boolean => (pattern === undefined || matchesPattern(pattern, text)) && (maxLength === undefined || [...text].length <= maxLength)

/** 每一塊：符合哪幾種、有幾段、最前面的幾段。 */
function shown(formats: readonly ExpressionTextFormat[], most = 3): readonly string[] | undefined {
	return shareExpressionTexts(formats, LIMIT)
		?.map(({ members, count, texts }) => {
			const found: string[] = []
			for (const text of texts()) {
				found.push(text)
				if (found.length === most)
					break
			}
			return `${members.map(Number)
				.join('')} ${count} ${JSON.stringify(found)}`
		})
}

describe('幾種文字互相重疊成哪幾塊', () => {
	it.each<[readonly ExpressionTextFormat[], readonly string[]]>([
		[[{ pattern: '[A-C][1-3]' }], ['1 9 ["A1","A2","A3"]']],
		[[{ pattern: '[a-c]+' }], ['1 infinite ["a","b","c"]']],
		[[{ pattern: '[a-c]+' }, { pattern: '[b-d]+' }], ['11 infinite ["b","c","bb"]', '10 infinite ["a","aa","ab"]', '01 infinite ["d","bd","cd"]']],
		[[{ pattern: 'a*', maxLength: 2 }, { pattern: 'a*' }], ['11 3 ["","a","aa"]', '01 infinite ["aaa","aaaa","aaaaa"]']],
		[[{ maxLength: 50 }, { maxLength: 51 }], ['11 more ["","a","b"]', `01 more ["${'a'.repeat(51)}","${'a'.repeat(50)}b","${'a'.repeat(50)}c"]`]],
		[[{ pattern: 'ab' }, { pattern: 'cd' }], ['10 1 ["ab"]', '01 1 ["cd"]']],
		[[{ pattern: '\\d{4}' }, { pattern: '[0-9]{4}' }], ['11 10000 ["0000","0001","0002"]']],
		[[{ pattern: UUID }, { maxLength: 36 }], ['11 more ["aaaaaaaa-aaaa-7aaa-aaaa-aaaaaaaaaaaa","aaaaaaaa-aaaa-7aaa-aaaa-aaaaaaaaaaab","aaaaaaaa-aaaa-7aaa-aaaa-aaaaaaaaaaac"]', '01 more ["","a","b"]']],
		[[{ pattern: 'ab', maxLength: 1 }], []],
	])('%j', (formats, expected) => expect(shown(formats))
		.toEqual(expected))

	it('和一段一段比的相同：數量、每一段各一次，都剛好符合那幾種', () => {
		const formats: readonly ExpressionTextFormat[] = [{ pattern: '[ab]{1,3}' }, { pattern: 'a+b?', maxLength: 2 }, { pattern: '(a|ab|ba)*', maxLength: 4 }, { pattern: 'b[abc]' }, { maxLength: 1, pattern: '[a-c]*' }]
		const all = ['']
		for (let at = 0; all[at]!.length < 4; at++) all.push(...['a', 'b', 'c'].map(char => all[at]! + char))
		for (let mask = 1; mask < 2 ** formats.length; mask++) {
			const own = formats.filter((_, at) => mask & (1 << at))
			const expected = new Map<string, string[]>()
			for (const text of all) {
				const key = own.map(format => Number(fits(format, text)))
					.join('')
				if (key.includes('1'))
					expected.set(key, [...expected.get(key) ?? [], text].sort())
			}
			const found = new Map(shareExpressionTexts(own, LIMIT)!.map(({ members, count, texts }) => [members.map(Number)
				.join(''), [count, [...texts()].sort()]]))
			expect(found, JSON.stringify(own))
				.toEqual(new Map([...expected].map(([key, texts]) => [key, [BigInt(texts.length), texts]])))
		}
	})

	it('超過步數、樣式不收：不知道', () => {
		expect(shareExpressionTexts([{ pattern: '(a|b|ab){1,90}c{1,90}(a|b|ab){1,90}', maxLength: 10_000 }, { pattern: '[a-c]{1,200}(ab|c){1,99}' }], LIMIT))
			.toBe(undefined)
		expect(shareExpressionTexts([{ pattern: '(' }], LIMIT))
			.toBe(undefined)
	})
})
