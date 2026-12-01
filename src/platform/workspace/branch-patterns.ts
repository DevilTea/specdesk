/**
 * 分支樣式的比對（D189，23 §5.1 第 2 點）：比照 GitHub ruleset 的 fnmatch 寫法，細節照 GitHub 用的 Ruby `File.fnmatch` 加
 * `FNM_PATHNAME`（23 §5.1〔推得：D189〕）：
 *
 * - `*` 符合任意字元，但不跨 `/`；
 * - `**` 單獨成一段（剛好兩個 `*`，前面是開頭或 `/`，後面是結尾或 `/`）時跨 `/`、符合任意多層：`release/**` 符合
 *   `release/a/b`；後面接 `/` 時也可以是零層，所以「`**`、`/`、`main`」這個樣式也符合 `main`。這一點照共識，和 Ruby 不同
 *   （Ruby 加 `FNM_PATHNAME` 時，段落結尾的 `**` 不跨 `/`）；
 * - 其他的 `**`（在段落中間，例如 `qa**`、`a/**b`，或三個以上的 `*`）只是連在一起的 `*`，不跨 `/`；
 * - `?` 符合單一字元，不符合 `/`；
 * - `[...]` 是字元類別，`a-z` 是範圍，開頭的 `!` 或 `^` 是反向；類別不符合 `/`；
 * - `\` 讓下一個字元照字面比對；
 * - 結尾的 `/**` 只符合底下的分支：`release/**` 不符合 `release` 本身（23 §5.1〔推得：D189〕）；
 * - 其他邊界情況照 Ruby：第一個 `]` 就結束類別（`[]` 什麼都不符合）、顛倒的範圍只符合兩端、沒有結尾的 `[` 不符合、結尾
 *   單獨的 `\` 忽略；
 * - 其餘照字面比對；大小寫有別；比對分支的短名稱（不含 `refs/heads/`）。
 *
 * 例如 `[0-9]*` 符合 `2.0`、`10.1`，`release/*` 符合 `release/2.0`，不符合 `release/2.0/rc`。
 *
 * **時間**：比對不用回溯（正規表示式的回溯在 `*a*a*a…` 這種樣式上是指數時間，樣式由能改 Workspace 設定的人決定）。樣式先拆成
 * 一串 token，再同時追蹤所有可能的位置（NFA 模擬），時間是「樣式長度 × 分支名稱長度」，對固定的樣式是分支名稱的線性時間；兩者
 * 都有長度上限（樣式 255 個字元，`settings.ts`）。
 *
 * P0-13 用它檢查合併前限制的「merge 的方向在允許清單內」（D28、D83）；分支模型的其他規則（P0-14）也用同一個比對。
 */

type Token =
	| Readonly<{ kind: 'literal'; char: string }>
	/** `?`：一個不是 `/` 的字元。 */
	| Readonly<{ kind: 'one' }>
	| Readonly<{ kind: 'class'; negated: boolean; items: readonly Readonly<{ from: number; to: number }>[] }>
	/** `*`：任意個不是 `/` 的字元。 */
	| Readonly<{ kind: 'star' }>
	/** 單獨成一段、在樣式結尾的 `**`：任意字元，包括 `/`。 */
	| Readonly<{ kind: 'globstar' }>
	/** 單獨成一段、後面接 `/` 的 `**`：零層，或任意多層（每層是一段名稱加 `/`）。 */
	| Readonly<{ kind: 'directories' }>

/** 樣式拆成 token（快取：同一個樣式只拆一次）。 */
const compiled = new Map<string, readonly Token[]>()

/** 不符合任何字元的 token（沒有結尾的 `[`、空的 `[]`；Ruby 在這些地方一律不符合）。 */
const NEVER: Token = { kind: 'class', negated: false, items: [] }

function tokenize(pattern: string): readonly Token[] {
	const cached = compiled.get(pattern)
	if (cached) return cached
	const chars = [...pattern]
	const tokens: Token[] = []
	let index = 0
	// 目前的位置是不是一段的開頭（樣式開頭，或剛比完 `/`）。
	let segmentStart = true
	while (index < chars.length) {
		const char = chars[index]!
		if (char === '*') {
			let end = index
			while (chars[end] === '*') end += 1
			// 單獨成一段的 `**`（剛好兩個 `*`，前面是開頭或 `/`，後面是結尾或 `/`）跨 `/`；其他的 `*` 連在一起都只是 `*`。
			const standalone = end - index === 2 && segmentStart && (end === chars.length || chars[end] === '/')
			if (standalone && chars[end] === '/') {
				tokens.push({ kind: 'directories' })
				index = end + 1
				segmentStart = true
				continue
			}
			tokens.push(standalone ? { kind: 'globstar' } : { kind: 'star' })
			index = end
			segmentStart = false
			continue
		}
		segmentStart = false
		if (char === '?') {
			tokens.push({ kind: 'one' })
			index += 1
			continue
		}
		if (char === '[') {
			const parsed = characterClass(chars, index)
			tokens.push(parsed?.token ?? NEVER)
			// 沒有結尾的 `[`：之後的樣式都不會比到（Ruby 在這裡就不符合）。
			if (!parsed) break
			index = parsed.end
			continue
		}
		if (char === '\\') {
			// `\` 讓下一個字元照字面比對；結尾單獨的 `\` 照 Ruby 忽略（`b\` 符合 `b`）。
			const next = chars[index + 1]
			if (next !== undefined) tokens.push({ kind: 'literal', char: next })
			if (next === '/') segmentStart = true
			index += 2
			continue
		}
		tokens.push({ kind: 'literal', char })
		if (char === '/') segmentStart = true
		index += 1
	}
	if (compiled.size > 1000) compiled.clear()
	compiled.set(pattern, tokens)
	return tokens
}

/**
 * `[` 開始的字元類別，照 Ruby `File.fnmatch` 的解析：開頭的 `!` 或 `^` 是反向；第一個 `]` 就結束類別（所以 `[]` 是空的類別，
 * 什麼都不符合，`[!]` 符合任何一個字元）；`\` 讓下一個字元照字面；`a-z` 是範圍，`-` 後面是 `]` 時 `-` 是一般字元；顛倒的範圍
 * （`z-a`）只符合兩端的字元。沒有結尾的 `]` 時回傳 undefined。
 */
function characterClass(chars: readonly string[], start: number): Readonly<{ token: Token; end: number }> | undefined {
	let index = start + 1
	let negated = false
	if (chars[index] === '!' || chars[index] === '^') {
		negated = true
		index += 1
	}
	const items: { from: number; to: number }[] = []
	const read = (): number | undefined => {
		if (chars[index] === '\\') index += 1
		const char = chars[index]
		if (char === undefined) return undefined
		index += 1
		return char.codePointAt(0)!
	}
	while (index < chars.length && chars[index] !== ']') {
		const from = read()
		if (from === undefined || index >= chars.length) return undefined
		if (chars[index] === '-' && chars[index + 1] !== ']') {
			index += 1
			const to = read()
			if (to === undefined) return undefined
			items.push({ from, to })
			continue
		}
		items.push({ from, to: from })
	}
	if (index >= chars.length) return undefined
	return { token: { kind: 'class', negated, items }, end: index + 1 }
}

function classMatches(token: Extract<Token, { kind: 'class' }>, char: string): boolean {
	if (char === '/') return false
	const code = char.codePointAt(0)!
	const inside = token.items.some(item => code === item.from || code === item.to || (code >= item.from && code <= item.to))
	return token.negated ? !inside : inside
}

/** `state` 加進集合，連同不消耗字元就能到的位置（`*`、`**`、`**` 加 `/` 都可以符合空字串）。 */
function addState(tokens: readonly Token[], states: Uint8Array, state: number): void {
	let current = state
	while (current <= tokens.length && states[current] === 0) {
		states[current] = 1
		const token = tokens[current]
		if (token === undefined || (token.kind !== 'star' && token.kind !== 'globstar' && token.kind !== 'directories')) return
		current += 1
	}
}

/** `pattern` 符合分支的短名稱 `branch`（D189）。 */
export function matchesBranchPattern(pattern: string, branch: string): boolean {
	const tokens = tokenize(pattern)
	// `states[i]`：在 token i 之前（還沒開始比對它）；`inside[i]`：token i 是 `**` 加 `/`，正在比對其中一層的名稱（這時不能跳過它）。
	let states = new Uint8Array(tokens.length + 1)
	let inside = new Uint8Array(tokens.length)
	addState(tokens, states, 0)
	for (const char of branch) {
		const next = new Uint8Array(tokens.length + 1)
		const nextInside = new Uint8Array(tokens.length)
		for (let state = 0; state < tokens.length; state++) {
			if (inside[state] === 1) {
				// 一層的名稱：遇到 `/` 結束這一層，回到這個 token 之前（可以再一層，或跳到下一個 token）。
				if (char === '/') addState(tokens, next, state)
				else nextInside[state] = 1
			}
			if (states[state] === 0) continue
			const token = tokens[state]!
			switch (token.kind) {
				case 'literal':
					if (token.char === char) addState(tokens, next, state + 1)
					break
				case 'one':
					if (char !== '/') addState(tokens, next, state + 1)
					break
				case 'class':
					if (classMatches(token, char)) addState(tokens, next, state + 1)
					break
				case 'star':
					if (char !== '/') addState(tokens, next, state)
					break
				case 'globstar':
					addState(tokens, next, state)
					break
				case 'directories':
					// 開始一層的名稱（`/` 不能開頭，分支名稱沒有 `//`）。
					if (char !== '/') nextInside[state] = 1
					break
			}
		}
		if (!next.includes(1) && !nextInside.includes(1)) return false
		states = next
		inside = nextInside
	}
	return states[tokens.length] === 1
}

/** 分支符合清單裡任何一個樣式。 */
export function matchesAnyBranchPattern(patterns: readonly string[], branch: string): boolean {
	return patterns.some(pattern => matchesBranchPattern(pattern, branch))
}
