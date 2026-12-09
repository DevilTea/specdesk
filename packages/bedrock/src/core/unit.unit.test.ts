import type { Unit } from './unit'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { divideUnits, formatUnit, invertUnit, isUnitName, multiplyUnits, parseUnit, sameUnit, storedUnitProblem } from './unit'

// 單位的代數、正規化和格式化\uFF08D359、D367，11 §2\uFF09。
function unit(input: unknown): Unit | undefined {
	const result = parseUnit(input)
	if (!result.ok)
		throw new Error(result.message)
	return result.unit
}
const rejected = (input: unknown): boolean => !parseUnit(input).ok

describe('unit names', () => {
	it('accepts author-defined names and rejects the reserved characters and 1', () => {
		for (const name of ['kg', 'g', '箱', '件', '點數', 'Mm', 'mm', 'm²', 'TWD', 'a-b', 'a.b', 'é', 'kg2', 'k-1']) {
			expect(isUnitName(name), name)
				.toBe(true)
		}
		for (const name of ['', '1', 'k g', 'kg\n', '\u0085', 'a\u2028', 'a*b', 'a/b', 'a^b', '(kg)', 'k[g]', 'k{g}', '\u3000']) {
			expect(isUnitName(name), JSON.stringify(name))
				.toBe(false)
		}
	})

	it('rejects names that read as grammar, numbers or other names (D370)', () => {
		const cases: [string, string][] = [
			['k\u200Bg', 'zero width space (Cf)'],
			['\u2060kg', 'word joiner (Cf)'],
			['kg\u00AD', 'soft hyphen (Cf)'],
			['k\uFF0Ag', 'fullwidth asterisk, NFKC *'],
			['k\uFF0Fg', 'fullwidth solidus, NFKC /'],
			['k\uFF3Eg', 'fullwidth circumflex, NFKC ^'],
			['\uFF08kg\uFF09', 'fullwidth parentheses, NFKC ()'],
			['k\uFF3Bg', 'fullwidth bracket, NFKC ['],
			['k\uFE5Bg', 'small curly bracket, NFKC {'],
			['k\u2215g', 'division slash'],
			['k\u2044g', 'fraction slash'],
			['k\u00D7g', 'multiplication sign'],
			['k\u00F7g', 'division sign'],
			['k\u00B7g', 'middle dot'],
			['k\u22C5g', 'dot operator'],
			['10', 'starts with a digit'],
			['2kg', 'starts with a digit'],
			['\u0661kg', 'starts with an Arabic-Indic digit (Nd)'],
			['\uFF11kg', 'starts with a fullwidth digit (Nd)'],
			['+kg', 'starts with +'],
			['-kg', 'starts with -'],
			['.kg', 'starts with .'],
		]
		for (const [name, why] of cases) {
			expect(isUnitName(name), why)
				.toBe(false)
		}
		expect(parseUnit('k\u00D7g*s'))
			.toEqual({ ok: false, message: 'Invalid unit factor "k\u00D7g"' })
		expect(storedUnitProblem({ '2kg': 1 }))
			.toBe('Invalid unit name "2kg"')
	})
})

describe('parseUnit', () => {
	it('parses the string form with * ^ and at most one /', () => {
		expect(unit('kg'))
			.toEqual({ kg: 1 })
		expect(unit('kg*m/s^2'))
			.toEqual({ kg: 1, m: 1, s: -2 })
		expect(unit('1/kg'))
			.toEqual({ kg: -1 })
		expect(unit('g/kg'))
			.toEqual({ g: 1, kg: -1 })
		expect(unit('1/s^2'))
			.toEqual({ s: -2 })
		expect(unit('kg*kg'))
			.toEqual({ kg: 2 })
		expect(unit('m/s*s'))
			.toEqual({ m: 1, s: -2 })
		expect(unit('kg^-1'))
			.toEqual({ kg: -1 })
		expect(unit('kg^3/kg'))
			.toEqual({ kg: 2 })
		// 分大小寫：mm\uFF08毫米\uFF09和 Mm\uFF08百萬米\uFF09是不同的單位。
		expect(unit('mm/Mm'))
			.toEqual({ Mm: -1, mm: 1 })
	})

	it('normalizes dimensionless writings to no unit', () => {
		for (const input of ['1', 'kg/kg', 'kg*s/s*kg', {}, { kg: 0 }, { kg: 0, s: 0 }]) {
			expect(unit(input), JSON.stringify(input))
				.toBeUndefined()
		}
		expect(parseUnit('1'))
			.toEqual({ ok: true })
	})

	it('accepts objects, drops zero exponents and applies NFC to names', () => {
		expect(unit({ kg: -1 }))
			.toEqual({ kg: -1 })
		expect(unit({ s: -2, kg: 1, m: 0 }))
			.toEqual({ kg: 1, s: -2 })
		// 分解寫法的 é\uFF08e + U+0301\uFF09和組合好的 é 是同一個單位，指數合併。
		expect(unit({ e\u0301: 1, é: 1 }))
			.toEqual({ é: 2 })
		expect(unit('e\u0301*é'))
			.toEqual({ é: 2 })
		expect(Object.keys(unit({ e\u0301: 1 })!))
			.toEqual(['é'])
		expect(Object.isFrozen(unit({ kg: 1 })))
			.toBe(true)
	})

	it.each([
		'kg/m/s',
		'kg^0',
		'kg^1.5',
		'kg^+2',
		'kg^02',
		'kg^',
		'kg^2^3',
		'k g',
		' kg',
		'kg*',
		'*kg',
		'kg**m',
		'/kg',
		'kg/',
		'(kg)',
		'1*kg',
		'kg/1',
		'1/1',
		'',
		`kg^${'9'.repeat(20)}`,
		'kg^9007199254740991*kg',
	])('rejects the malformed string %j', (input) => {
		expect(rejected(input))
			.toBe(true)
	})

	it('rejects malformed objects and other values', () => {
		for (const input of [{ 1: 1 }, { 'k g': 1 }, { kg: 1.5 }, { kg: '1' }, { kg: Number.NaN }, { kg: 2 ** 53 }, { e\u0301: 2 ** 52, é: 2 ** 52 }, [], null, 1, true, undefined]) {
			expect(rejected(input), JSON.stringify(input))
				.toBe(true)
		}
		expect(parseUnit(null))
			.toEqual({ ok: false, message: 'Expected a unit object or string' })
	})

	it('explains why a unit is rejected', () => {
		const cases: [unknown, string][] = [
			['kg/m/s', 'A unit has at most one "/"'],
			['k g', 'Invalid unit factor "k g"'],
			['1*kg', 'Invalid unit factor "1"'],
			['kg^2^3', 'Invalid unit factor "kg^2^3"'],
			['kg^0', 'Exponents are nonzero integers: "kg^0"'],
			['kg^2x', 'Exponents are nonzero integers: "kg^2x"'],
			['kg^9007199254740991*kg', 'Unit exponent is too large'],
			[{ 'k g': 1 }, 'Invalid unit name "k g"'],
			[{ kg: 0.5 }, 'Exponents are integers: "kg"'],
			[{ e\u0301: 2 ** 52, é: 2 ** 52 }, 'Unit exponent is too large'],
		]
		for (const [input, message] of cases) {
			expect(parseUnit(input), JSON.stringify(input))
				.toEqual({ ok: false, message })
		}
		// 多位數的指數。
		expect(unit('kg^12/s^10'))
			.toEqual({ kg: 12, s: -10 })
		expect(() => multiplyUnits({ kg: 2 ** 52 }, { kg: 2 ** 52 }))
			.toThrow('Unit exponent is too large')
	})
})

describe('formatUnit', () => {
	it('writes the canonical string', () => {
		expect(formatUnit({ kg: -1 }))
			.toBe('1/kg')
		expect(formatUnit({ s: -2, m: 1, kg: 1 }))
			.toBe('kg*m/s^2')
		expect(formatUnit({ kg: -1, g: 1 }))
			.toBe('g/kg')
		expect(formatUnit({ s: -2 }))
			.toBe('1/s^2')
		expect(formatUnit({ kg: 2 }))
			.toBe('kg^2')
		expect(formatUnit({ b: -3, a: -1 }))
			.toBe('1/a*b^3')
		expect(formatUnit(undefined))
			.toBe('1')
		expect(formatUnit({}))
			.toBe('1')
		// 指數 0 的名稱不寫進分子也不寫進分母。
		expect(formatUnit({ kg: 0, s: -1 }))
			.toBe('1/s')
	})

	it('sorts names by code point, not by UTF-16 code unit', () => {
		// U+FFFD 的碼位小於 U+1F600，但 UTF-16 的代理對 0xD83D 小於 0xFFFD。
		expect(formatUnit({ '\u{1F600}': 1, '\uFFFD': 1 }))
			.toBe('\uFFFD*\u{1F600}')
		expect(formatUnit({ ab: 1, a: 1, B: 1 }))
			.toBe('B*a*ab')
		expect(Object.keys(unit({ '\u{1F600}': 1, '\uFFFD': 1, 'a\u{1F600}': 1, 'a': 1 })!))
			.toEqual(['a', 'a\u{1F600}', '\uFFFD', '\u{1F600}'])
	})
})

describe('storedUnitProblem', () => {
	it('accepts only the canonical stored form', () => {
		expect(storedUnitProblem({ kg: 1 }))
			.toBeUndefined()
		expect(storedUnitProblem({ s: -2, kg: 1 }))
			.toBeUndefined()
		expect(storedUnitProblem({}))
			.toBe('A dimensionless value has no unit; omit it')
		expect(storedUnitProblem('kg'))
			.toBe('Expected a unit object such as { "kg": 1 }')
		expect(storedUnitProblem(null))
			.toBe('Expected a unit object such as { "kg": 1 }')
		expect(storedUnitProblem([]))
			.toBe('Expected a unit object such as { "kg": 1 }')
		expect(storedUnitProblem({ kg: 0 }))
			.toBe('Exponents are nonzero integers: "kg"')
		expect(storedUnitProblem({ kg: 1.5 }))
			.toBe('Exponents are nonzero integers: "kg"')
		expect(storedUnitProblem({ 1: 1 }))
			.toBe('Invalid unit name "1"')
		expect(storedUnitProblem({ e\u0301: 1 }))
			.toBe('Invalid unit name "e\u0301"')
	})
})

// 性質測試：單位代數是交換、結合的，相消後是無量綱；物件和字串互轉後相同。
const names = fc.oneof(
	fc.constantFrom('kg', 'g', 'm', 's', 'Mm', 'mm', '箱', '件', '點數', 'é', '\uFFFD', '\u{1F600}', 'TWD2'),
	fc.string({ minLength: 1, maxLength: 4 })
		.filter(name => isUnitName(name) && name.normalize('NFC') === name),
)
const units = fc.dictionary(names, fc.integer({ min: -4, max: 4 }), { maxKeys: 4 })
	.map(raw => unit(raw))

describe('unit algebra properties', () => {
	it('is commutative and associative', () => {
		fc.assert(fc.property(units, units, units, (a, b, c) => {
			expect(multiplyUnits(a, b))
				.toEqual(multiplyUnits(b, a))
			expect(multiplyUnits(multiplyUnits(a, b), c))
				.toEqual(multiplyUnits(a, multiplyUnits(b, c)))
		}))
	})

	it('cancels a unit with its inverse and keeps the identity', () => {
		fc.assert(fc.property(units, units, (a, b) => {
			expect(multiplyUnits(a, invertUnit(a)))
				.toBeUndefined()
			expect(divideUnits(a, a))
				.toBeUndefined()
			expect(divideUnits(multiplyUnits(a, b), b))
				.toEqual(a)
			expect(multiplyUnits(a, undefined))
				.toEqual(a)
			expect(invertUnit(invertUnit(a)))
				.toEqual(a)
			expect(sameUnit(multiplyUnits(a, b), multiplyUnits(b, a)))
				.toBe(true)
		}))
	})

	it('round-trips between the object and the canonical string', () => {
		fc.assert(fc.property(units, (a) => {
			const text = formatUnit(a)
			expect(unit(text))
				.toEqual(a)
			expect(formatUnit(unit(text)))
				.toBe(text)
			if (a) {
				expect(storedUnitProblem(a))
					.toBeUndefined()
				// key 的順序不影響結果。
				const shuffled = Object.fromEntries(Object.entries(a)
					.reverse())
				expect(formatUnit(shuffled))
					.toBe(text)
				expect(unit(shuffled))
					.toEqual(a)
			}
		}))
	})

	it('compares units by exponents, not by key order', () => {
		expect(sameUnit({ kg: 1, s: -1 }, { s: -1, kg: 1 }))
			.toBe(true)
		expect(sameUnit({ kg: 1 }, { kg: 2 }))
			.toBe(false)
		expect(sameUnit({ kg: 1 }, { g: 1 }))
			.toBe(false)
		expect(sameUnit({ kg: 1 }, undefined))
			.toBe(false)
		expect(sameUnit(undefined, { kg: 1 }))
			.toBe(false)
		expect(sameUnit(undefined, {}))
			.toBe(true)
		expect(sameUnit({ kg: 1, g: 1 }, { kg: 1 }))
			.toBe(false)
	})

	it('reports an exponent overflow instead of losing precision', () => {
		expect(() => multiplyUnits({ kg: 2 ** 52 }, { kg: 2 ** 52 }))
			.toThrow(RangeError)
	})
})
