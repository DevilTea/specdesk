import type { DecisionLiteral, DecisionNumericLiteral } from './types'

// 解析和 JSON schema 共用同一份文法。這是 R0 接受的 wire 文法。
// pattern 使用 ECMAScript 語法，不用 multiline 旗標。
export const integerPattern = /^-?(?:0|[1-9]\d*)$/.source
export const numberPattern = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.source
const integerRegex = new RegExp(integerPattern)
const numberRegex = new RegExp(numberPattern)

interface Decimal {
	readonly sign: -1 | 0 | 1
	readonly digits: string
	readonly scale: number
}

export function parseNumeric(literal: DecisionNumericLiteral): Decimal {
	const pattern = literal.type === 'integer' ? integerRegex : numberRegex
	if (!pattern.test(literal.value))
		throw new TypeError('Invalid numeric literal')
	const negative = literal.value.startsWith('-')
	const unsigned = negative ? literal.value.slice(1) : literal.value
	const [whole = '', fraction = ''] = unsigned.split('.')
	let digits = (whole + fraction).replace(/^0+/, '')
	if (!digits)
		return { sign: 0, digits: '0', scale: 0 }
	let scale = fraction.length
	let end = digits.length
	while (scale > 0 && digits[end - 1] === '0') {
		end--
		scale--
	}
	digits = digits.slice(0, end)
	return { sign: negative ? -1 : 1, digits, scale }
}

function compareMagnitude(a: Decimal, b: Decimal): -1 | 0 | 1 {
	const aOrder = a.digits.length - a.scale
	const bOrder = b.digits.length - b.scale
	if (aOrder !== bOrder)
		return aOrder < bOrder ? -1 : 1
	// 比較虛擬的結尾零，不實際建立補零後的字串。
	for (let i = 0; i < Math.max(a.digits.length, b.digits.length); i++) {
		const x = a.digits[i] ?? '0'
		const y = b.digits[i] ?? '0'
		if (x !== y)
			return x < y ? -1 : 1
	}
	return 0
}

export function compareNumeric(a: DecisionNumericLiteral, b: DecisionNumericLiteral): -1 | 0 | 1 {
	const left = parseNumeric(a)
	const right = parseNumeric(b)
	if (left.sign !== right.sign)
		return left.sign < right.sign ? -1 : 1
	if (left.sign === 0)
		return 0
	const magnitude = compareMagnitude(left, right)
	return left.sign === 1 || magnitude === 0 ? magnitude : magnitude === 1 ? -1 : 1
}

export function isNumeric(value: DecisionLiteral): value is DecisionNumericLiteral {
	return value.type === 'integer' || value.type === 'number'
}

export function isIntegral(value: DecisionNumericLiteral): boolean {
	return parseNumeric(value).scale === 0
}

export function equalValues(a: DecisionLiteral, b: DecisionLiteral): boolean {
	if (isNumeric(a) && isNumeric(b))
		return compareNumeric(a, b) === 0
	if (a.type !== b.type)
		throw new TypeError('Incompatible value kinds')
	return a.value === b.value
}
