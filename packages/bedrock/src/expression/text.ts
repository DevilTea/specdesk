// 文字的運算（D467、D497）：長度、照碼位的先後，和不分大小寫（`foldCase`）。全部依 Unicode 碼位，不看語系和環境，所以同一份定義在
// 不同版本的 Node 上結果相同（D500）；Unicode 的資料是產生的檔案（`case-folding-data.ts`），版本是 `EXPRESSION_UNICODE_VERSION`。
import type { ExpressionFoldLetters } from './types'
import { FOLD_EXPANSIONS, FOLD_RUNS, UNICODE_VERSION } from './case-folding-data'

/** `foldCase` 的 `letters: "unicode"` 用的 case folding 資料的 Unicode 版本（D500）。 */
export const EXPRESSION_UNICODE_VERSION: string = UNICODE_VERSION

/** 換行字元：text 的值不含這些（和 enum 的值同一條規則）。 */
export const LINE_BREAKS: readonly number[] = [0x0A, 0x0B, 0x0C, 0x0D, 0x85, 0x2028, 0x2029]

/** text 的長度：Unicode code point 的個數（和 JSON Schema 的 `maxLength` 相同）。 */
export function textLength(value: string): number {
	return [...value].length
}

/** 照碼位的先後：負的是 `a` 在前面，0 是相同。JS 的 `<` 比的是 UTF-16 的單位，U+E000 以上的 BMP 字元和輔助平面的字元會排反。 */
export function compareText(a: string, b: string): number {
	const left = [...a]
	const right = [...b]
	for (let index = 0; index < Math.min(left.length, right.length); index++) {
		const difference = left[index]!.codePointAt(0)! - right[index]!.codePointAt(0)!
		if (difference !== 0)
			return difference
	}
	return left.length - right.length
}

let folding: ReadonlyMap<number, string> | undefined
/** 完整的 case folding（CaseFolding.txt 的 C 和 F）：碼位 → 換成的文字，沒列的不變。第一次用到時才展開。 */
function foldingTable(): ReadonlyMap<number, string> {
	if (folding)
		return folding
	const table = new Map<number, string>()
	const read = (code: string): number => Number.parseInt(code, 16)
	for (const run of FOLD_RUNS.flatMap(line => line.split(' '))) {
		const [first, count, step, offset] = run.split(',')
			.map(read) as [number, number, number, number]
		for (let index = 0; index < count; index++)
			table.set(first + index * step, String.fromCodePoint(first + index * step + offset))
	}
	for (const entry of FOLD_EXPANSIONS.flatMap(line => line.split(' '))) {
		const [from, to] = entry.split('=') as [string, string]
		table.set(read(from), String.fromCodePoint(...to.split(',')
			.map(read)))
	}
	folding = table
	return table
}

/**
 * 不分大小寫比較用的寫法（D497）：`ascii` 只把 A–Z 換成 a–z；`unicode` 是 Unicode 完整的 case folding，不是轉小寫：`ΟΔΟΣ` 和
 * `οδοσ`、`STRASSE` 和 `straße` 都得到相同的文字。結果可能比原本長（`ß` 是 `ss`）。
 */
export function foldText(value: string, letters: ExpressionFoldLetters): string {
	if (letters === 'ascii')
		return value.replace(/[A-Z]/g, letter => letter.toLowerCase())
	const table = foldingTable()
	return [...value].map(char => table.get(char.codePointAt(0)!) ?? char)
		.join('')
}

/** 只差大小寫的寫法，包括它自己（產生候選的文字用）。 */
export function caseVariants(text: string): string[] {
	const upper = text.toUpperCase()
	const lower = text.toLowerCase()
	return [text, lower, upper, `${upper.slice(0, 1)}${lower.slice(1)}`, `${lower.slice(0, 1)}${upper.slice(1)}`]
}
