// bedrock 共用的精確十進位（D311）：原本是 decision 的 values.ts，decision 和 expression 共用同一份，語意逐字保留。

/**
 * 十進位字串和它的文法：integer 只接受整數，number、decimal 和 money 可以有小數。值不經過 JS number。money 另外帶幣別，
 * 幣別不影響數值的比較（不同幣別的值在定義時就被拒絕，D326 第 5 點）。
 */
export interface DecimalLiteral {
	readonly type: 'integer' | 'number' | 'decimal' | 'money'
	readonly value: string
	readonly currency?: string
}
type Literal = DecimalLiteral | { readonly type: 'boolean', readonly value: boolean } | { readonly type: 'enum', readonly value: string }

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

export function parseNumeric(literal: DecimalLiteral): Decimal {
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

export function compareNumeric(a: DecimalLiteral, b: DecimalLiteral): -1 | 0 | 1 {
	const left = parseNumeric(a)
	const right = parseNumeric(b)
	if (left.sign !== right.sign)
		return left.sign < right.sign ? -1 : 1
	if (left.sign === 0)
		return 0
	const magnitude = compareMagnitude(left, right)
	return left.sign === 1 || magnitude === 0 ? magnitude : magnitude === 1 ? -1 : 1
}

export function isIntegral(value: DecimalLiteral): boolean {
	return parseNumeric(value).scale === 0
}

export function isNumeric(value: Literal): value is DecimalLiteral {
	return value.type === 'integer' || value.type === 'number' || value.type === 'decimal' || value.type === 'money'
}

export function equalValues(a: Literal, b: Literal): boolean {
	if (isNumeric(a) && isNumeric(b))
		return compareNumeric(a, b) === 0
	if (a.type !== b.type)
		throw new TypeError('Incompatible value kinds')
	return a.value === b.value
}
