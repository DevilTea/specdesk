// 單位（量綱）的代數、正規化和格式化（D359、D367；寫法見 docs/expression/wire-format.md 的「單位」）。單位名稱由作者自訂，每個名稱是獨立的基本單位，沒有換算。
// 存放的形式是名稱 → 非零整數指數的物件；字串（`kg*m/s^2`、`1/kg`）只在輸入和輸出的邊界轉換。

/** 單位：名稱 → 非零整數指數。無量綱不寫單位。 */
export type Unit = Readonly<Record<string, number>>

export type UnitParseResult
	= | { readonly ok: true, readonly unit?: Unit }
		| { readonly ok: false, readonly message: string }

// 名稱不能讀成文法、數字或別的名稱（D367、D370）：
// - 不能有空白（包括換行和 NEL）、運算子 `*` `/` `^` 和括號，NFKC 之後也不能有（例如全形的括號）；
// - 不能有看不見的字元（Unicode 類別 Cf）和常見的運算子相似字（∕ ⁄ × ÷ · ⋅）；
// - 不能像數字：開頭不能是數字（任何 Nd）、`+`、`-`、`.`。`1/kg` 的 `1` 因此不會是名稱。
// Cf 和 Nd 要 u 旗標，用字串建 RegExp：Stryker 對 regex 字面值產生的 mutant 在 u 模式下可能不合法，整個檔案就無法載入。
const forbidden = /[\s\u0085*/^()[\]{}]/u
// eslint-disable-next-line prefer-regex-literals -- 理由見上面：避免 Stryker 產生不合法的 u 模式 regex。
const invisible = new RegExp('\\p{Cf}', 'u')
const lookalikes = /[\u2215\u2044\u00D7\u00F7\u00B7\u22C5]/
// eslint-disable-next-line prefer-regex-literals -- 同上。
const numberLike = new RegExp('^[\\p{Nd}+\\-.]', 'u')
const exponentText = /^-?[1-9]\d*$/u

/** 單位名稱是否合法（不檢查 NFC；存放的名稱另外要求已經是 NFC）。 */
export function isUnitName(name: string): boolean {
	return name.length > 0 && !forbidden.test(name) && !forbidden.test(name.normalize('NFKC')) && !invisible.test(name) && !lookalikes.test(name) && !numberLike.test(name)
}

function byCodePoint(a: string, b: string): number {
	// 依碼位排序：JS 的字串比較是 UTF-16 code unit，代理對要轉成碼位才和碼位順序一致。
	const x = [...a]
	const y = [...b]
	for (let i = 0; i < Math.min(x.length, y.length); i++) {
		const order = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!
		if (order)
			return order
	}
	return x.length - y.length
}

/** 指數表的正規形式：拿掉指數 0，名稱依碼位排序；全部抵銷時回傳 undefined（無量綱）。 */
function canonical(exponents: ReadonlyMap<string, number>): Unit | undefined {
	const names = [...exponents.keys()].filter(name => exponents.get(name) !== 0)
		.sort(byCodePoint)
	if (!names.length)
		return undefined
	const unit: Record<string, number> = Object.create(null)
	for (const name of names)
		unit[name] = exponents.get(name)!
	return Object.freeze(unit)
}

function accumulate(target: Map<string, number>, name: string, exponent: number): boolean {
	const next = (target.get(name) ?? 0) + exponent
	if (!Number.isSafeInteger(next))
		return false
	target.set(name, next)
	return true
}

function parseString(text: string): UnitParseResult {
	if (text === '1')
		return { ok: true }
	const parts = text.split('/')
	if (parts.length > 2)
		return { ok: false, message: 'A unit has at most one "/"' }
	const exponents = new Map<string, number>()
	for (const [index, part] of parts.entries()) {
		const sign = index === 0 ? 1 : -1
		// 只有分子可以寫成 `1`（例如 `1/kg`）。
		if (index === 0 && part === '1' && parts.length === 2)
			continue
		for (const factor of part.split('*')) {
			const [rawName = '', exponent, ...rest] = factor.split('^')
			const name = rawName.normalize('NFC')
			if (rest.length || !isUnitName(name))
				return { ok: false, message: `Invalid unit factor ${JSON.stringify(factor)}` }
			if (exponent !== undefined && !exponentText.test(exponent))
				return { ok: false, message: `Exponents are nonzero integers: ${JSON.stringify(factor)}` }
			if (!accumulate(exponents, name, sign * (exponent === undefined ? 1 : Number(exponent))))
				return { ok: false, message: 'Unit exponent is too large' }
		}
	}
	return { ok: true, unit: canonical(exponents) }
}

function parseObject(value: Readonly<Record<string, unknown>>): UnitParseResult {
	const exponents = new Map<string, number>()
	for (const [rawName, exponent] of Object.entries(value)) {
		const name = rawName.normalize('NFC')
		if (!isUnitName(name))
			return { ok: false, message: `Invalid unit name ${JSON.stringify(rawName)}` }
		if (!Number.isSafeInteger(exponent))
			return { ok: false, message: `Exponents are integers: ${JSON.stringify(rawName)}` }
		if (!accumulate(exponents, name, exponent as number))
			return { ok: false, message: 'Unit exponent is too large' }
	}
	return { ok: true, unit: canonical(exponents) }
}

/**
 * 輸入的單位轉成正規的存放形式。接受物件（`{ "kg": -1 }`，指數 0 的項目拿掉）或字串（`*` 相乘、`^` 寫指數、最多一個
 * `/`，`/` 後面都是分母；`"1"` 和只有分母時的分子 `1` 是空的）。名稱做 NFC 正規化，同一個名稱的指數合併；全部抵銷時
 * 是無量綱，結果沒有 `unit`。
 */
export function parseUnit(input: unknown): UnitParseResult {
	if (typeof input === 'string')
		return parseString(input)
	if (typeof input === 'object' && input !== null && !Array.isArray(input))
		return parseObject(input as Readonly<Record<string, unknown>>)
	return { ok: false, message: 'Expected a unit object or string' }
}

/** 正規的單位字串：名稱依碼位排序，正指數在分子、負指數寫成正的放在 `/` 後面，指數 1 不寫，沒有分子時寫 `1`。 */
export function formatUnit(unit: Unit | undefined): string {
	const names = Object.keys(unit ?? {})
		.sort(byCodePoint)
	const factor = (name: string, exponent: number): string => exponent === 1 ? name : `${name}^${exponent}`
	const numerator = names.filter(name => unit![name]! > 0)
		.map(name => factor(name, unit![name]!))
	const denominator = names.filter(name => unit![name]! < 0)
		.map(name => factor(name, -unit![name]!))
	const top = numerator.length ? numerator.join('*') : '1'
	return denominator.length ? `${top}/${denominator.join('*')}` : top
}

/** 存放的單位要已經是正規形式：不空的物件，名稱合法而且是 NFC，指數是非零整數。不合法時回傳原因。 */
export function storedUnitProblem(value: unknown): string | undefined {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		return 'Expected a unit object such as { "kg": 1 }'
	const entries = Object.entries(value)
	if (!entries.length)
		return 'A dimensionless value has no unit; omit it'
	for (const [name, exponent] of entries) {
		if (!isUnitName(name) || name.normalize('NFC') !== name)
			return `Invalid unit name ${JSON.stringify(name)}`
		if (!Number.isSafeInteger(exponent) || exponent === 0)
			return `Exponents are nonzero integers: ${JSON.stringify(name)}`
	}
	return undefined
}

function table(unit: Unit | undefined): Map<string, number> {
	return new Map(Object.entries(unit ?? {}))
}

/** 單位相乘：指數相加；全部抵銷時是無量綱（undefined）。指數超出安全整數時丟 RangeError。 */
export function multiplyUnits(a: Unit | undefined, b: Unit | undefined): Unit | undefined {
	const exponents = table(a)
	for (const [name, exponent] of Object.entries(b ?? {})) {
		if (!accumulate(exponents, name, exponent))
			throw new RangeError('Unit exponent is too large')
	}
	return canonical(exponents)
}

/** 單位的倒數：指數變號。 */
export function invertUnit(unit: Unit | undefined): Unit | undefined {
	return canonical(new Map(Object.entries(unit ?? {})
		.map(([name, exponent]) => [name, -exponent])))
}

/** 單位相除：a × b⁻¹。 */
export function divideUnits(a: Unit | undefined, b: Unit | undefined): Unit | undefined {
	return multiplyUnits(a, invertUnit(b))
}

/** 兩個單位是否相同（無量綱等於 undefined 或空物件）。 */
export function sameUnit(a: Unit | undefined, b: Unit | undefined): boolean {
	const x = Object.entries(a ?? {})
	return x.length === Object.keys(b ?? {}).length && x.every(([name, exponent]) => Object.hasOwn(b!, name) && b![name] === exponent)
}
