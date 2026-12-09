// bedrock 唯一的一套純量型別（D311、D326 第 5 點）。expression 和 decision 都從這裡取型別的種類、幣別和格點的規則；
// 各模組只在上面加自己的欄位（expression 的範圍和單位、decision 既有的 `number`），不另外定義相容的型別。

/** decimal 和 money 的 `scale` 上限：小數最多幾位。 */
export const MAX_SCALE = 18

/** 幣別代碼的文法：三個大寫英文字母，例如 `TWD`。和 JSON Schema 共用同一份文法。 */
export const currencyPattern = /^[A-Z]{3}$/.source
const currencyRegex = new RegExp(currencyPattern)

export interface BooleanScalarType { type: 'boolean' }
export interface IntegerScalarType { type: 'integer' }
/** 最多 `scale` 位小數的十進位數，也就是 `10^-scale` 的格點上的值。 */
export interface DecimalScalarType { type: 'decimal', scale: number }
/** 帶幣別的金額；格點和 decimal 相同。不同幣別的值不能相加、比較。 */
export interface MoneyScalarType { type: 'money', currency: string, scale: number }
export interface EnumScalarType { type: 'enum', values: readonly string[] }

export type NumericScalarType = IntegerScalarType | DecimalScalarType | MoneyScalarType

/** 數值型別可以加上的範圍：十進位字串，依數學上的值判斷，要在型別的格點上；沒寫的一邊延伸到無限大。 */
export interface ScalarRange {
	min?: string
	max?: string
}
export type ScalarType = BooleanScalarType | NumericScalarType | EnumScalarType

export function isCurrency(value: unknown): value is string {
	return typeof value === 'string' && currencyRegex.test(value)
}

export function isScale(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_SCALE
}

/** 數值型別的格點：integer 是 0，decimal 和 money 是 `scale`。 */
export function latticeScale(type: NumericScalarType): number {
	return type.type === 'integer' ? 0 : type.scale
}

/** money 的幣別；其他數值型別沒有幣別。 */
export function currencyOf(type: NumericScalarType): string | undefined {
	return type.type === 'money' ? type.currency : undefined
}

// 「一行」不含任何換行字元：LF、VT、FF、CR、NEL、U+2028、U+2029。
// 不用 u 旗標：Stryker 的 regex mutant 會產生 `\V` 這種在 u 模式下不合法的跳脫字元，整個檔案就無法載入。
const lineBreak = /[\n\v\f\r\u0085\u2028\u2029]/

/** enum 的值（D358、D370）：任意的傳輸值（例如 `IN_PROGRESS`），一行，去掉前後的空白之後不是空的。 */
export function isEnumValue(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0 && !lineBreak.test(value)
}
