/**
 * 分支樣式的比對（D189，23 §5.1 第 2 點）：比照 GitHub ruleset 的 fnmatch 寫法，細節照 GitHub 用的 Ruby `File.fnmatch` 加
 * `FNM_PATHNAME`（23 §5.1〔推得：D189〕）：
 *
 * - `*` 符合任意字元，但不跨 `/`；
 * - `**` 可以跨 `/`；`**` 後面接 `/` 時可以符合零層，所以「`**`、`/`、`main`」這個樣式也符合 `main`；
 * - `?` 符合單一字元，不符合 `/`；
 * - `[...]` 是字元類別，`a-z` 是範圍，開頭的 `!` 或 `^` 是反向；類別不符合 `/`；沒有結尾的 `[` 照字面比對；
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
	/** `**`（後面不是 `/`）：任意字元。 */
	| Readonly<{ kind: 'globstar' }>
	/** `**` 後面接 `/`：零層，或任意字元接著一個 `/`。 */
	| Readonly<{ kind: 'directories' }>

/** 樣式拆成 token（快取：同一個樣式只拆一次）。 */
const compiled = new Map<string, readonly Token[]>()

function tokenize(pattern: string): readonly Token[] {
	const cached = compiled.get(pattern)
	if (cached) return cached
	const chars = [...pattern]
	const tokens: Token[] = []
	let index = 0
	while (index < chars.length) {
		const char = chars[index]!
		if (char === '*') {
			let end = index
			while (chars[end] === '*') end += 1
			if (end - index >= 2) {
				if (chars[end] === '/') {
					tokens.push({ kind: 'directories' })
					index = end + 1
				}
				else {
					tokens.push({ kind: 'globstar' })
					index = end
				}
			}
			else {
				tokens.push({ kind: 'star' })
				index = end
			}
			continue
		}
		if (char === '?') {
			tokens.push({ kind: 'one' })
			index += 1
			continue
		}
		if (char === '[') {
			const parsed = characterClass(chars, index)
			if (parsed) {
				tokens.push(parsed.token)
				index = parsed.end
				continue
			}
		}
		tokens.push({ kind: 'literal', char })
		index += 1
	}
	if (compiled.size > 1000) compiled.clear()
	compiled.set(pattern, tokens)
	return tokens
}

/** `[` 開始的字元類別；沒有結尾的 `]` 時回傳 undefined（照字面比對）。開頭的 `]` 算類別裡的字元。 */
function characterClass(chars: readonly string[], start: number): Readonly<{ token: Token; end: number }> | undefined {
	let index = start + 1
	let negated = false
	if (chars[index] === '!' || chars[index] === '^') {
		negated = true
		index += 1
	}
	const first = index
	const items: { from: number; to: number }[] = []
	while (index < chars.length && (chars[index] !== ']' || index === first)) {
		const from = chars[index]!.codePointAt(0)!
		if (chars[index + 1] === '-' && index + 2 < chars.length && chars[index + 2] !== ']') {
			const to = chars[index + 2]!.codePointAt(0)!
			if (from <= to) items.push({ from, to })
			index += 3
			continue
		}
		items.push({ from, to: from })
		index += 1
	}
	if (index >= chars.length) return undefined
	return { token: { kind: 'class', negated, items }, end: index + 1 }
}

function classMatches(token: Extract<Token, { kind: 'class' }>, char: string): boolean {
	if (char === '/') return false
	const code = char.codePointAt(0)!
	const inside = token.items.some(item => code >= item.from && code <= item.to)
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
