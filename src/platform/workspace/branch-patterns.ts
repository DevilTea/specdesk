/**
 * 分支樣式的比對（D189，23 §5.1 第 2 點）：比照 GitHub ruleset 的 fnmatch 寫法。
 *
 * - `*` 符合任意字元，但不跨 `/`；
 * - `**` 可以跨 `/`；
 * - `?` 符合單一字元（不含 `/`，和 `*` 一樣以 `/` 分段，比照 fnmatch 的 `FNM_PATHNAME`）；
 * - `[...]` 是字元類別，`a-z` 是範圍，開頭的 `!` 或 `^` 是反向（fnmatch 的寫法）；類別不符合 `/`；
 * - 其餘照字面比對；大小寫有別；比對分支的短名稱（不含 `refs/heads/`）。
 *
 * 例如 `[0-9]*` 符合 `2.0`、`10.1`，`release/*` 符合 `release/2.0`，不符合 `release/2.0/rc`。
 *
 * P0-13 用它檢查合併前限制的「merge 的方向在允許清單內」（變更集能 merge 到的分支，D28、D83）；分支模型的其他規則
 * （長期分支、分支合併的方向，P0-14）也用同一個比對。樣式本身的格式在 `settings.ts` 的 `branchPattern` 檢查。
 */

/** 樣式轉成整段比對的正規表示式。沒有結尾的 `[` 照字面比對（git 的分支名稱不能有 `[`，所以不會符合任何分支）。 */
export function branchPatternRegExp(pattern: string): RegExp {
	let source = '^'
	let index = 0
	while (index < pattern.length) {
		const char = pattern[index]!
		if (char === '*') {
			if (pattern[index + 1] === '*') {
				source += '.*'
				index += 2
				while (pattern[index] === '*') index += 1
			}
			else {
				source += '[^/]*'
				index += 1
			}
			continue
		}
		if (char === '?') {
			source += '[^/]'
			index += 1
			continue
		}
		if (char === '[') {
			const parsed = characterClass(pattern, index)
			if (parsed) {
				source += parsed.source
				index = parsed.end
				continue
			}
		}
		source += escapeRegExp(char)
		index += 1
	}
	return new RegExp(`${source}$`, 'u')
}

/** `pattern` 符合分支的短名稱 `branch`（D189）。 */
export function matchesBranchPattern(pattern: string, branch: string): boolean {
	return branchPatternRegExp(pattern).test(branch)
}

/** 分支符合清單裡任何一個樣式。 */
export function matchesAnyBranchPattern(patterns: readonly string[], branch: string): boolean {
	return patterns.some(pattern => matchesBranchPattern(pattern, branch))
}

/** `[` 開始的字元類別；沒有結尾的 `]` 時回傳 undefined（照字面比對）。開頭的 `]` 算類別裡的字元。 */
function characterClass(pattern: string, start: number): Readonly<{ source: string; end: number }> | undefined {
	let index = start + 1
	let negated = false
	if (pattern[index] === '!' || pattern[index] === '^') {
		negated = true
		index += 1
	}
	const first = index
	const items: string[] = []
	while (index < pattern.length && (pattern[index] !== ']' || index === first)) {
		const char = pattern[index]!
		if (pattern[index + 1] === '-' && index + 2 < pattern.length && pattern[index + 2] !== ']') {
			const to = pattern[index + 2]!
			if (char.codePointAt(0)! <= to.codePointAt(0)!) items.push(`${escapeClassChar(char)}-${escapeClassChar(to)}`)
			index += 3
			continue
		}
		items.push(escapeClassChar(char))
		index += 1
	}
	if (index >= pattern.length) return undefined
	// 類別不符合 `/`（以 `/` 分段）；空的類別（例如範圍寫反了）什麼都不符合。
	const body = items.join('')
	const source = body === '' ? (negated ? '[^/]' : '(?!)') : `(?!/)[${negated ? '^' : ''}${body}]`
	return { source, end: index + 1 }
}

function escapeRegExp(char: string): string {
	return /[\\^$.*+?()[\]{}|/]/u.test(char) ? `\\${char}` : char
}

function escapeClassChar(char: string): string {
	return /[\\\]^[-]/u.test(char) ? `\\${char}` : char
}
