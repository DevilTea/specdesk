// 文字的樣式（D497）：整段文字要符合的樣式，型別的 `pattern` 和 Predicate 的 `matches` 共用。寫法是 ECMAScript 正規表示式（`u` 旗標）的
// 子集，收得下的樣式意思和 `^(?:<樣式>)$` 相同，所以可以直接寫進 JSON Schema。比對不用 JavaScript 的 RegExp：把樣式編譯成有限自動機，同時走
// 所有可能，時間和「文字長度 × 樣式展開後的大小」成正比，不會因為樣式的寫法而變成指數。
//
// 收的寫法：
// - 字元，以及 `^ $ \ . * + ? ( ) [ ] { } | /` 前面加 `\`；`\t`。
// - `.`、`\d`、`\D`、`\w`、`\W`、`\s`、`\S`（`\d`、`\w` 只有 ASCII），和 `[...]`、`[^...]`。text 是一行文字，所以都不含換行字元。
// - `*`、`+`、`?`、`{n}`、`{n,}`、`{n,m}`（次數最多 100），後面可以加 `?`（整段比對時結果相同）。
// - `|`、`(...)`、`(?:...)`、命名的一段 `(?<名稱>...)`。
// 不收往前看、往後看、反向引用、`^`、`$`、`\b`（本來就比對整段文字）和 `\p{...}`。
import type { ExpressionPatternCharacters, ExpressionPatternPart } from './types'
import { compareText, LINE_BREAKS, textLength } from './text'

/** 重複的次數最多寫到幾。 */
const MAX_REPEAT = 100
/** 樣式展開之後最多幾步；比對一個字元的時間最多和它成正比。 */
const MAX_PROGRAM = 2_000
/** 括號最多幾層：解析和走訪是遞迴的。 */
const MAX_NESTING = 50

/** 字元的集合：排好、不重疊的碼位範圍，不含換行字元。 */
type CharSet = readonly (readonly [number, number])[]

type PatternNode
	= | { readonly kind: 'chars', readonly set: CharSet, readonly not: boolean, readonly items: readonly ExpressionPatternCharacters[] }
		| { readonly kind: 'sequence', readonly items: readonly PatternNode[] }
		| { readonly kind: 'choice', readonly items: readonly PatternNode[] }
		/** `max` 沒寫是沒有上限；`from`、`to` 是次數在樣式裡的位置。 */
		| { readonly kind: 'repeat', readonly items: readonly [PatternNode], readonly min: number, readonly max?: number, readonly from: number, readonly to: number }
		| { readonly kind: 'group', readonly items: readonly [PatternNode], readonly name: string }

/** 自動機的一步：吃一個字元、分成兩條路，或跳到別處；最後一步是比對成功。 */
type Step = { readonly set: CharSet } | { readonly to: readonly number[] } | undefined

export interface TextPattern {
	readonly source: string
	/** 給 JSON Schema 用的寫法：頭尾比對整段，命名的一段拿掉名稱（各種實作的寫法不同）。 */
	readonly anchored: string
	readonly root: PatternNode
	readonly program: readonly Step[]
	/** 比對時記走過的步：每一步上次走到是第幾輪，最後一格是輪數。 */
	readonly marks: Float64Array
	/** 符合的文字最短幾個字元；沒有任何文字符合時是無限大。 */
	readonly shortest: number
}

export interface PatternProblem {
	readonly problem: string
}

const LAST = 0x10FFFF

/** 範圍排好、合併重疊的。 */
function charSet(ranges: readonly (readonly [number, number])[]): CharSet {
	const result: [number, number][] = []
	for (const [low, high] of [...ranges].sort((a, b) => a[0] - b[0])) {
		const last = result.at(-1)
		if (last && low <= last[1] + 1)
			last[1] = Math.max(last[1], high)
		else
			result.push([low, high])
	}
	return result
}

function complement(set: CharSet): CharSet {
	const result: [number, number][] = []
	let next = 0
	for (const [low, high] of set) {
		if (low > next)
			result.push([next, low - 1])
		next = high + 1
	}
	if (next <= LAST)
		result.push([next, LAST])
	return result
}

const BREAKS = charSet(LINE_BREAKS.map(code => [code, code]))
/** 拿掉換行字元：text 的值沒有它們。 */
function oneLine(set: CharSet): CharSet {
	return complement(charSet([...complement(set), ...BREAKS]))
}

function has(set: CharSet, code: number): boolean {
	let low = 0
	let high = set.length - 1
	while (low <= high) {
		const middle = (low + high) >> 1
		const [from, to] = set[middle]!
		if (code < from)
			high = middle - 1
		else if (code > to)
			low = middle + 1
		else
			return true
	}
	return false
}

const DIGIT: CharSet = [[0x30, 0x39]]
const WORD: CharSet = [[0x30, 0x39], [0x41, 0x5A], [0x5F, 0x5F], [0x61, 0x7A]]
/** ECMAScript 的空白字元（`\s`）；換行字元另外拿掉。 */
const SPACE: CharSet = charSet([[0x09, 0x0D], [0x20, 0x20], [0xA0, 0xA0], [0x1680, 0x1680], [0x2000, 0x200A], [0x2028, 0x2029], [0x202F, 0x202F], [0x205F, 0x205F], [0x3000, 0x3000], [0xFEFF, 0xFEFF]])
const CLASSES: Readonly<Record<string, { readonly set: CharSet, readonly item: ExpressionPatternCharacters }>> = {
	d: { set: DIGIT, item: { class: 'digit' } },
	D: { set: complement(DIGIT), item: { class: 'notDigit' } },
	w: { set: WORD, item: { class: 'word' } },
	W: { set: complement(WORD), item: { class: 'notWord' } },
	s: { set: SPACE, item: { class: 'space' } },
	S: { set: complement(SPACE), item: { class: 'notSpace' } },
}
const SYNTAX = new Set('^$\\.*+?()[]{}|/')
const NAME = /^[a-z][A-Za-z0-9]*$/

class Refused extends Error {}

/** 解析樣式；不收的寫法丟 `Refused`，訊息說明是哪裡、改成什麼。 */
function parse(source: string): PatternNode {
	const chars = [...source]
	const names = new Set<string>()
	let at = 0
	const refuse = (problem: string, position = at): never => {
		throw new Refused(`${problem} (at character ${position + 1} of the pattern)`)
	}
	const take = (expected: string): boolean => {
		if (chars[at] !== expected)
			return false
		at++
		return true
	}
	const single = (char: string): { set: CharSet, item: ExpressionPatternCharacters } => {
		const code = char.codePointAt(0)!
		return { set: [[code, code]], item: { text: char } }
	}

	/** `\` 後面的寫法；`inClass` 是在 `[...]` 裡。 */
	function escape(inClass: boolean): { set: CharSet, item: ExpressionPatternCharacters } {
		const char = chars[at]
		if (char === undefined)
			return refuse('A pattern cannot end with \\')
		if (Object.hasOwn(CLASSES, char)) {
			at++
			return CLASSES[char]!
		}
		if (char === 't') {
			at++
			return single('\t')
		}
		if (SYNTAX.has(char) || (inClass && char === '-')) {
			at++
			return single(char)
		}
		if (/[1-9k]/.test(char))
			return refuse('A pattern has no back references', at - 1)
		if (/b/i.test(char))
			return refuse('A pattern has no \\b or \\B; it is matched against the whole text', at - 1)
		if (/[nrvf]/.test(char))
			return refuse('A text is one line, so a pattern has no line breaks', at - 1)
		if (/p/i.test(char))
			return refuse('A pattern has no \\p{...}; list the characters in [...]', at - 1)
		return refuse(`Unknown escape \\${char}; escape only the characters ^ $ \\ . * + ? ( ) [ ] { } | /`, at - 1)
	}

	function bracket(): PatternNode {
		const start = at - 1
		const not = take('^')
		const ranges: (readonly [number, number])[] = []
		const items: ExpressionPatternCharacters[] = []
		const atom = (): { set: CharSet, item: ExpressionPatternCharacters } => {
			const char = chars[at]
			if (char === undefined)
				return refuse('Unclosed [', start)
			if (char === '[')
				return refuse('Write \\[ for a [ inside [...]')
			at++
			return char === '\\' ? escape(true) : single(char)
		}
		while (!take(']')) {
			const position = at
			const from = atom()
			// `-` 在中間是範圍，在最後是字元本身。
			if (chars[at] !== '-' || chars[at + 1] === ']' || chars[at + 1] === undefined) {
				ranges.push(...from.set)
				items.push(from.item)
				continue
			}
			at++
			const to = atom()
			if (!('text' in from.item) || !('text' in to.item))
				return refuse('A range in [...] goes from one character to another; write \\- for a - next to a class such as \\d', position)
			const [low, high] = [from.set[0]![0], to.set[0]![0]]
			if (low > high)
				return refuse(`The range ${from.item.text}-${to.item.text} is backwards`, position)
			ranges.push([low, high])
			items.push({ from: from.item.text, to: to.item.text })
		}
		if (items.length === 0)
			return refuse('[] is empty', start)
		const set = charSet(ranges)
		return { kind: 'chars', set: oneLine(not ? complement(set) : set), not, items }
	}

	function group(depth: number): PatternNode {
		const start = at - 1
		if (depth >= MAX_NESTING)
			return refuse(`A pattern nests at most ${MAX_NESTING} groups`, start)
		let name: string | undefined
		if (take('?')) {
			if (take('<') && chars[at] !== '=' && chars[at] !== '!') {
				const end = chars.indexOf('>', at)
				name = end < 0
					? ''
					: chars.slice(at, end)
							.join('')
				if (!NAME.test(name))
					return refuse('A named part is (?<name>...); the name is a camelCase identifier', start)
				if (names.has(name))
					return refuse(`The name ${name} is used twice`, start)
				names.add(name)
				at = end + 1
			}
			else if (!take(':')) {
				return refuse('A pattern has no lookahead, lookbehind or flags', start)
			}
		}
		const inner = choice(depth + 1)
		if (!take(')'))
			return refuse('Unclosed (', start)
		return name === undefined ? inner : { kind: 'group', items: [inner], name }
	}

	/** 目前的位置是重複的次數時吃掉它。 */
	function quantifier(): { min: number, max?: number } | undefined {
		if (take('*'))
			return { min: 0 }
		if (take('+'))
			return { min: 1 }
		if (take('?'))
			return { min: 0, max: 1 }
		if (chars[at] !== '{')
			return undefined
		const start = at
		const end = chars.indexOf('}', at)
		const match = /^\{(\d{1,9})(,(\d{1,9})?)?\}$/.exec(chars.slice(at, end + 1)
			.join(''))
		if (end < 0 || !match)
			return refuse('A repeat is {n}, {n,} or {n,m}; write \\{ for the character {')
		at = end + 1
		const min = Number(match[1])
		const max = match[2] === undefined ? min : match[3] === undefined ? undefined : Number(match[3])
		if (min > MAX_REPEAT || (max !== undefined && max > MAX_REPEAT))
			return refuse(`A pattern repeats at most ${MAX_REPEAT} times; use * or + for no limit`, start)
		if (max !== undefined && min > max)
			return refuse(`The repeat ${match[0]} is backwards`, start)
		return { min, ...(max === undefined ? {} : { max }) }
	}

	function sequence(depth: number): PatternNode {
		const items: PatternNode[] = []
		for (let char = chars[at]; char !== undefined && char !== '|' && char !== ')'; char = chars[at]) {
			let item: PatternNode
			if ('*+?{'.includes(char))
				return refuse(char === '{' ? 'Nothing to repeat; write \\{ for the character {' : `Nothing to repeat; write \\${char} for the character ${char}`)
			if (char === ']' || char === '}')
				return refuse(`Write \\${char} for the character ${char}`)
			if (char === '^' || char === '$')
				return refuse(`A pattern is matched against the whole text, so leave out ^ and $; write \\${char} for the character ${char}`)
			at++
			if (char === '(') {
				item = group(depth)
			}
			else if (char === '[') {
				item = bracket()
			}
			else {
				const found = char === '.' ? { set: complement([]), item: { class: 'any' as const } } : char === '\\' ? escape(false) : single(char)
				item = { kind: 'chars', set: oneLine(found.set), not: false, items: [found.item] }
			}
			const from = at
			const repeat = quantifier()
			if (repeat) {
				item = { kind: 'repeat', items: [item], ...repeat, from, to: at }
				take('?')
			}
			items.push(item)
		}
		return items.length === 1 ? items[0]! : { kind: 'sequence', items }
	}

	function choice(depth: number): PatternNode {
		const items = [sequence(depth)]
		while (take('|'))
			items.push(sequence(depth))
		return items.length === 1 ? items[0]! : { kind: 'choice', items }
	}

	const broken = chars.findIndex(char => LINE_BREAKS.includes(char.codePointAt(0)!))
	if (broken >= 0)
		return refuse('A text is one line, so a pattern has no line breaks', broken)
	const root = choice(0)
	if (at < chars.length)
		return refuse('Unmatched )')
	return root
}

/** 展開之後有幾步（不真的展開，巢狀的次數相乘時先擋下來）。 */
function sizeOf(node: PatternNode): number {
	if (node.kind === 'chars')
		return 1
	const inner = node.items.reduce((sum, item) => sum + sizeOf(item), 0)
	if (node.kind === 'choice')
		return inner + 2 * (node.items.length - 1)
	if (node.kind === 'repeat')
		// 裡面是空的也算一步：巢狀的空括號重複起來一樣要走那麼多次。
		return node.min * Math.max(1, inner) + (node.max === undefined ? inner + 2 : (node.max - node.min) * (inner + 1))
	return inner
}

const lengths = new WeakMap<PatternNode, number>()

/** 符合的文字最短幾個字元；沒有文字符合時是無限大。 */
function shortestOf(node: PatternNode): number {
	const known = lengths.get(node)
	if (known !== undefined)
		return known
	const length = measured(node)
	lengths.set(node, length)
	return length
}

function measured(node: PatternNode): number {
	switch (node.kind) {
		case 'chars':
			return node.set.length > 0 ? 1 : Number.POSITIVE_INFINITY
		case 'choice':
			return Math.min(...node.items.map(shortestOf))
		case 'repeat':
			return node.min === 0 ? 0 : node.min * shortestOf(node.items[0])
		default:
			return node.items.reduce((sum, item) => sum + shortestOf(item), 0)
	}
}

function programOf(root: PatternNode): readonly Step[] {
	const steps: Step[] = []
	const emit = (node: PatternNode): void => {
		switch (node.kind) {
			case 'chars':
				steps.push({ set: node.set })
				return
			case 'choice': {
				const ends: number[] = []
				node.items.forEach((item, index) => {
					if (index === node.items.length - 1)
						return emit(item)
					const split = steps.push(undefined) - 1
					emit(item)
					ends.push(steps.push(undefined) - 1)
					steps[split] = { to: [split + 1, steps.length] }
				})
				ends.forEach((end) => {
					steps[end] = { to: [steps.length] }
				})
				return
			}
			case 'repeat': {
				const [item] = node.items
				for (let count = 0; count < node.min; count++)
					emit(item)
				if (node.max === undefined) {
					const split = steps.push(undefined) - 1
					emit(item)
					steps.push({ to: [split] })
					steps[split] = { to: [split + 1, steps.length] }
					return
				}
				const splits: number[] = []
				for (let count = node.min; count < node.max; count++) {
					splits.push(steps.push(undefined) - 1)
					emit(item)
				}
				splits.forEach((split) => {
					steps[split] = { to: [split + 1, steps.length] }
				})
				return
			}
			default:
				node.items.forEach(emit)
		}
	}
	emit(root)
	steps.push(undefined)
	return steps
}

const cache = new Map<string, TextPattern | PatternProblem>()
const CACHE_LIMIT = 256

/** 解析並編譯一個樣式；不收的寫法回傳 `problem`。 */
export function readPattern(source: string): TextPattern | PatternProblem {
	const known = cache.get(source)
	if (known)
		return known
	if (cache.size >= CACHE_LIMIT)
		cache.clear()
	const result = compile(source)
	cache.set(source, result)
	return result
}

/** 命名的一段改成一般的括號；`[...]` 裡和 `\\` 後面的字元照原樣。 */
function unnamed(source: string): string {
	return source.replace(/(\\.|\[(?:\\.|[^\]\\])*\])|\(\?<[A-Za-z0-9]+>/gu, (_, kept?: string) => kept ?? '(?:')
}

function compile(source: string): TextPattern | PatternProblem {
	if (source === '')
		return { problem: 'A pattern is not empty' }
	try {
		const root = parse(source)
		if (sizeOf(root) > MAX_PROGRAM)
			return { problem: `The pattern is too large: its repeats expand to more than ${MAX_PROGRAM} steps` }
		const program = programOf(root)
		return { source, anchored: `^(?:${unnamed(source)})$`, root, program, marks: new Float64Array(program.length + 1), shortest: shortestOf(root) }
	}
	catch (error) {
		if (error instanceof Refused)
			return { problem: error.message }
		throw error
	}
}

/** 形狀檢查過的樣式（一定收得下）。 */
export function patternOf(source: string): TextPattern {
	return readPattern(source) as TextPattern
}

/** 目前走得到的步：`steps` 是吃字元的步，`done` 是走得到最後（比對成功）。 */
interface States { readonly steps: readonly number[], readonly done: boolean }

/** 到目前為止走了幾步（每走到自動機的一步、每試一次字元各算一步）。比對的工作量只用它算，不看時間，所以同樣的輸入一定停在同一個地方。 */
let walked = 0
/** {@link walked} 到這個數時丟 {@link StepsSpent}；只有 {@link spend} 會設。 */
let ceiling = Number.POSITIVE_INFINITY

class StepsSpent extends Error {}

/** 一段工作還可以走幾步。 */
export interface StepBudget { left: number }

/** 在 `budget` 之內做一段會比對樣式的工作，並扣掉它走的步數；用完時停下來，回傳 undefined。 */
export function spend<T>(budget: StepBudget, run: () => T): T | undefined {
	const [start, outer] = [walked, ceiling]
	ceiling = Math.min(outer, start + budget.left)
	try {
		return run()
	}
	catch (error) {
		// 外面那一層先用完時交給它處理。
		if (!(error instanceof StepsSpent) || walked > outer)
			throw error
		return undefined
	}
	finally {
		ceiling = outer
		budget.left = Math.max(0, budget.left - (walked - start))
	}
}

/** 記下不是比對、但一樣要花時間的工作（例如產生文字）。 */
function walk(steps: number): void {
	walked += steps
	if (walked > ceiling)
		throw new StepsSpent()
}

/** 從 `starts` 不吃字元走得到的步。`marks` 記這一輪走過的步（同一個樣式重複用，不必每個字元配置一次）。 */
function reach({ program, marks }: TextPattern, starts: readonly number[]): States {
	const round = ++marks[program.length]!
	const steps: number[] = []
	const stack = [...starts]
	let [done, visited] = [false, 0]
	while (stack.length > 0) {
		const index = stack.pop()!
		if (marks[index] === round)
			continue
		marks[index] = round
		visited++
		const step = program[index]
		if (!step) {
			done = true
		}
		else if ('set' in step) {
			steps.push(index)
		}
		else {
			for (const target of step.to) {
				if (marks[target] !== round)
					stack.push(target)
			}
		}
	}
	walk(visited)
	return { steps, done }
}

function advance(pattern: TextPattern, states: States, code: number): States {
	const next: number[] = []
	// 展開的重複用的是同一個集合，連在一起時只看一次字元在不在裡面。
	let [last, inside]: [CharSet | undefined, boolean] = [undefined, false]
	for (const index of states.steps) {
		const { set } = pattern.program[index] as { set: CharSet }
		if (set !== last)
			[last, inside] = [set, has(set, code)]
		if (inside)
			next.push(index + 1)
	}
	walk(states.steps.length)
	return reach(pattern, next)
}

/** 整段文字符不符合樣式；`steps` 是走了幾步（和「文字長度 × 樣式的大小」成正比）。 */
export function matchPattern(pattern: TextPattern, text: string): { readonly matched: boolean, readonly steps: number } {
	const start = walked
	let states = reach(pattern, [0])
	for (const char of text) {
		states = advance(pattern, states, char.codePointAt(0)!)
		if (states.steps.length === 0 && !states.done)
			return { matched: false, steps: walked - start }
	}
	return { matched: states.done, steps: walked - start }
}

export function matchesPattern(source: string, text: string): boolean {
	return matchPattern(patternOf(source), text).matched
}

/** 總共最多走 `steps` 步的比對：同一組樣式和文字只比一次；步數用完之後，還沒比過的都不知道（undefined）。 */
export function limitedMatcher(steps: number): (source: string, text: string) => boolean | undefined {
	const budget: StepBudget = { left: steps }
	const known = new Map<string, boolean>()
	return (source, text) => {
		// 樣式和文字都沒有換行字元。
		const key = `${source}\n${text}`
		let result = known.get(key)
		if (result === undefined) {
			result = spend(budget, () => matchesPattern(source, text))
			if (result !== undefined)
				known.set(key, result)
		}
		return result
	}
}

/** 比較兩個樣式最多走幾步。 */
const MAX_COMPARE_STEPS = 100_000

/**
 * 兩個樣式符合的文字完全相同：同時走兩個自動機，走得到的每一組狀態都一起成功或一起不成功。超過步數（或 `budget` 剩下的）時不知道，回傳
 * undefined。mutant 用它拿掉改了也沒差的樣式。
 */
export function samePattern(left: string, right: string, budget: StepBudget = { left: MAX_COMPARE_STEPS }): boolean | undefined {
	const own: StepBudget = { left: Math.min(budget.left, MAX_COMPARE_STEPS) }
	const before = own.left
	const result = spend(own, () => sameStates(patternOf(left), patternOf(right)))
	budget.left -= before - own.left
	return result
}

/** 每個集合的邊界把碼位切成幾段，同一段裡的字元走法相同。展開的重複用同一個集合，只看一次；一個集合有幾段範圍就算幾步。 */
function segmentsOf(patterns: readonly TextPattern[]): readonly (readonly [number, number])[] {
	const cuts = new Set<number>([0])
	const sets = new Set(patterns.flatMap(pattern => pattern.program)
		.flatMap(step => step && 'set' in step ? [step.set] : []))
	for (const set of sets) {
		walk(set.length)
		set.forEach(([low, high]) => cuts.add(low) && cuts.add(high + 1))
	}
	const starts = [...cuts].filter(code => code <= LAST)
		.sort((x, y) => x - y)
	return starts.map((low, index) => [low, (starts[index + 1] ?? LAST + 1) - 1])
}

/** 同一組走得到的步，同一個字串。 */
function keyOf(states: States): string {
	return `${[...states.steps].sort((x, y) => x - y)
		.join(',')}${states.done ? '!' : ''}`
}

function sameStates(a: TextPattern, b: TextPattern): boolean {
	const codes = segmentsOf([a, b])
		.map(([low]) => low)
	const queue: [States, States][] = [[reach(a, [0]), reach(b, [0])]]
	const seen = new Set(queue.map(([x, y]) => `${keyOf(x)}|${keyOf(y)}`))
	for (const [x, y] of queue) {
		if (x.done !== y.done)
			return false
		for (const code of codes) {
			const next: [States, States] = [advance(a, x, code), advance(b, y, code)]
			const id = `${keyOf(next[0])}|${keyOf(next[1])}`
			if (seen.has(id))
				continue
			seen.add(id)
			queue.push(next)
		}
	}
	return true
}

/** 不是字元的碼位（代理對）：text 的值沒有它們，數有幾個字元時不算。 */
const SURROGATES = [0xD800, 0xDFFF] as const

/** 集合裡有幾個字元。 */
function charactersIn(set: CharSet): number {
	return set.reduce((sum, [low, high]) => sum + high - low + 1 - Math.max(0, Math.min(high, SURROGATES[1]) - Math.max(low, SURROGATES[0]) + 1), 0)
}

/** 符合的文字最長幾個字元；可以一直加長時是無限大，沒有文字符合時是 undefined。符合的文字有無限多個，和可以一直加長是同一件事：字元的種類有限。 */
function longestOf(node: PatternNode): number | undefined {
	if (node.kind === 'chars')
		return charactersIn(node.set) > 0 ? 1 : undefined
	const inner = node.items.map(longestOf)
	if (node.kind === 'choice')
		return inner.reduce((longest, item) => item === undefined || (longest !== undefined && longest >= item) ? longest : item, undefined)
	if (node.kind === 'repeat') {
		const [longest] = inner
		if (longest === undefined)
			return node.min === 0 ? 0 : undefined
		return longest === 0 || node.max === 0 ? 0 : (node.max ?? Number.POSITIVE_INFINITY) * longest
	}
	return inner.reduce<number | undefined>((sum, item) => sum === undefined || item === undefined ? undefined : sum + item, 0)
}

/** 數一個樣式符合的文字最多走幾步。 */
const MAX_COUNT_STEPS = 1_000_000

/**
 * 有幾段文字符合樣式，而且不超過 `maxLength` 個字元（空的也算一段；同一段文字有好幾種比對法時只算一次）：
 *
 * - 數得出來時是那個數；超過 `atMost` 時不往下數，是 `'more'`。
 * - 可以一直加長、又沒有 `maxLength` 時是 `'infinite'`。
 * - 超過步數，或樣式不收時不知道，是 undefined。
 */
export function countExpressionPatternTexts(source: string, options: { maxLength?: number, atMost: bigint }): bigint | 'more' | 'infinite' | undefined {
	const read = readPattern(source)
	return 'problem' in read ? undefined : spend({ left: MAX_COUNT_STEPS }, () => countTexts(read, options.maxLength, options.atMost))
}

/** 一段文字在自動機上只有一組走得到的步，所以照長度把「走到每一組的文字有幾段」加起來，不會重複算。 */
function countTexts(pattern: TextPattern, maxLength: number | undefined, atMost: bigint): bigint | 'more' | 'infinite' {
	const longest = longestOf(pattern.root)
	if (longest === undefined)
		return 0n
	if (longest === Number.POSITIVE_INFINITY && maxLength === undefined)
		return 'infinite'
	const letters = segmentsOf([pattern])
		.map(([low, high]) => ({ code: low, size: BigInt(charactersIn([[low, high]])) }))
		.filter(({ size }) => size > 0n)
	interface Node { readonly states: States, next?: ReadonlyMap<Node, bigint> }
	const nodes = new Map<string, Node>()
	const nodeOf = (states: States): Node => {
		const key = keyOf(states)
		const node = nodes.get(key) ?? { states }
		nodes.set(key, node)
		return node
	}
	const nextOf = (node: Node): ReadonlyMap<Node, bigint> => {
		if (node.next)
			return node.next
		const next = new Map<Node, bigint>()
		for (const { code, size } of letters) {
			const states = advance(pattern, node.states, code)
			if (states.steps.length === 0 && !states.done)
				continue
			const target = nodeOf(states)
			next.set(target, (next.get(target) ?? 0n) + size)
		}
		return node.next = next
	}
	let live = new Map([[nodeOf(reach(pattern, [0])), 1n]])
	let total = 0n
	for (let length = 0; live.size > 0; length++) {
		for (const [{ states }, count] of live)
			total += states.done ? count : 0n
		if (total > atMost)
			return 'more'
		if (length >= Math.min(longest, maxLength ?? longest))
			break
		const longer = new Map<Node, bigint>()
		for (const [node, count] of live) {
			const next = nextOf(node)
			walk(next.size + 1)
			for (const [target, size] of next) {
				// 走到這裡的已經超過上限時，走到結尾的也一定超過，不必記真正有幾段（一直加長會變成很大的數）。
				const sum = (longer.get(target) ?? 0n) + count * size
				longer.set(target, sum > atMost ? atMost + 1n : sum)
			}
		}
		live = longer
	}
	return total
}

/** 產生文字時優先用的字元：看得懂的先。 */
const FRIENDLY = [...'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', ...'-_. @/:,+#']

/** 一種文字：`pattern` 沒寫時是一行裡的任何字元。 */
export interface ExpressionTextFormat { readonly pattern?: string | undefined, readonly maxLength?: number | undefined }

/** 剛好符合其中幾種（`members` 照 `formats` 的順序）、不符合其他幾種的文字。 */
export interface ExpressionTextShare {
	readonly members: readonly boolean[]
	/** 有幾段；超過上限時是 `'more'`。 */
	readonly count: bigint | 'more' | 'infinite'
	/** 由短到長列出來，同一段只有一次；列得完時會結束。 */
	readonly texts: () => Generator<string>
}

const ANY_LINE = '.*'

/**
 * 幾種文字（樣式和長度一起算）互相重疊成哪幾塊：每一塊是剛好符合其中幾種的文字，有幾段、有哪幾段。一段都沒有的不列，每一種都不符合的也不列。
 * 同時走每一個樣式的自動機。超過步數，或有樣式不收時不知道，是 undefined。
 */
export function shareExpressionTexts(formats: readonly ExpressionTextFormat[], atMost: bigint): readonly ExpressionTextShare[] | undefined {
	const read = formats.map(({ pattern }) => readPattern(pattern ?? ANY_LINE))
	const patterns = read.flatMap(item => 'problem' in item ? [] : [item])
	return patterns.length < formats.length ? undefined : spend({ left: MAX_COUNT_STEPS }, () => shareTexts(patterns, formats.map(({ maxLength }) => maxLength), atMost))
}

interface ShareNode { readonly id: number, readonly states: readonly States[], next?: readonly (readonly [target: ShareNode, segment: number])[] }

function shareTexts(patterns: readonly TextPattern[], longest: readonly (number | undefined)[], atMost: bigint): readonly ExpressionTextShare[] {
	const segments = segmentsOf(patterns)
		.map(([low, high]) => ({ low, high, size: BigInt(charactersIn([[low, high]])) }))
		.filter(({ size }) => size > 0n)
	const nodes = new Map<string, ShareNode>()
	const nodeOf = (states: readonly States[]): ShareNode => {
		const key = states.map(keyOf)
			.join('|')
		const node = nodes.get(key) ?? { id: nodes.size, states }
		nodes.set(key, node)
		return node
	}
	const nextOf = (node: ShareNode): readonly (readonly [target: ShareNode, segment: number])[] => node.next ??= segments.flatMap(({ low }, segment) => {
		const states = node.states.map((own, index) => advance(patterns[index]!, own, low))
		return states.every(({ steps, done }) => steps.length === 0 && !done) ? [] : [[nodeOf(states), segment] as const]
	})
	/** 走到這裡、剛好這麼長的文字符合哪幾種；都不符合時是空的字串。 */
	const shareAt = ({ states }: ShareNode, length: number): string => {
		const own = states.map(({ done }, index) => done && length <= (longest[index] ?? length) ? '1' : '0')
			.join('')
		return own.includes('1') ? own : ''
	}
	const start = nodeOf(patterns.map(pattern => reach(pattern, [0])))
	/** 比這個長之後，符合哪幾種只看走到哪裡。 */
	const settled = Math.max(0, ...longest.map(length => length === undefined ? 0 : length + 1))
	const counts = new Map<string, bigint | 'more' | 'infinite'>()
	let live = new Map([[start, 1n]])
	let pending: ReadonlySet<ShareNode> | undefined
	for (let length = 0; live.size > 0; length++) {
		if (length === settled) {
			pending = unsettled([...live.keys()], nextOf, node => shareAt(node, length), share => counts.set(share, 'infinite'))
			live = new Map([...live].filter(([node]) => pending!.has(node)))
		}
		const longer = new Map<ShareNode, bigint>()
		for (const [node, count] of live) {
			const share = shareAt(node, length)
			const known = counts.get(share) ?? 0n
			if (share !== '' && typeof known === 'bigint')
				counts.set(share, known + count > atMost ? 'more' : known + count)
			const next = nextOf(node)
			walk(next.length + 1)
			for (const [target, segment] of next) {
				if (pending && !pending.has(target))
					continue
				const sum = (longer.get(target) ?? 0n) + count * segments[segment]!.size
				longer.set(target, sum > atMost ? atMost + 1n : sum)
			}
		}
		live = longer
	}
	return [...counts].sort(([left], [right]) => compareText(right, left))
		.map(([share, count]) => ({ members: [...share].map(item => item === '1'), count, texts: () => textsOf(share, count) }))

	function* textsOf(share: string, count: bigint | 'more' | 'infinite'): Generator<string> {
		const known = new Map<string, boolean>()
		const ends = (node: ShareNode, left: number, length: number): boolean => {
			if (left === 0)
				return shareAt(node, length) === share
			const key = `${node.id} ${left} ${Math.min(length, settled + 1)}`
			let found = known.get(key)
			if (found === undefined) {
				known.set(key, found = nextOf(node)
					.some(([target]) => ends(target, left - 1, length)))
			}
			return found
		}
		function* from(node: ShareNode, left: number, length: number, text: string): Generator<string> {
			if (left === 0) {
				yield text
				return
			}
			const next = nextOf(node)
				.filter(([target]) => ends(target, left - 1, length))
			// 看得懂的字元先，不管在哪一段。
			for (const char of FRIENDLY) {
				const code = char.codePointAt(0)!
				const found = next.find(([, segment]) => segments[segment]!.low <= code && code <= segments[segment]!.high)
				if (found)
					yield* from(found[0], left - 1, length, text + char)
			}
			for (const [target, segment] of next) {
				for (let code = segments[segment]!.low; code <= segments[segment]!.high; code++) {
					if ((code < SURROGATES[0] || code > SURROGATES[1]) && !FRIENDLY.includes(String.fromCodePoint(code)))
						yield* from(target, left - 1, length, text + String.fromCodePoint(code))
				}
			}
		}
		let left = typeof count === 'bigint' ? count : undefined
		let layer = new Set([start])
		for (let length = 0; layer.size > 0 && (left === undefined || left > 0n); length++) {
			const found = [...layer].some(node => shareAt(node, length) === share)
			layer = new Set([...layer].flatMap(node => nextOf(node)
				.map(([target]) => target)))
			if (!found)
				continue
			for (const text of from(start, length, length, '')) {
				yield text
				if (left !== undefined && --left === 0n)
					return
			}
		}
	}
}

/**
 * 從 `starts` 再往下走，還要繼續數的地方：走得到某一塊、而那一塊的文字不是無限多。中間繞得了圈的那一塊有無限多段，交給 `endless`。
 */
function unsettled(starts: readonly ShareNode[], nextOf: (node: ShareNode) => readonly (readonly [target: ShareNode, segment: number])[], shareOf: (node: ShareNode) => string, endless: (share: string) => void): ReadonlySet<ShareNode> {
	const all = new Set(starts)
	const before = new Map<ShareNode, ShareNode[]>()
	for (const node of all) {
		for (const [target] of nextOf(node)) {
			before.set(target, [...before.get(target) ?? [], node])
			all.add(target)
		}
	}
	const pending = new Set<ShareNode>()
	for (const share of new Set([...all].map(shareOf))) {
		if (share === '')
			continue
		const leads = new Set([...all].filter(node => shareOf(node) === share))
		for (const node of leads) {
			walk(1)
			for (const from of before.get(node) ?? [])
				leads.add(from)
		}
		// 一直拿掉走不下去的，剩下的就是圈。
		const rest = new Set(leads)
		for (let removed = true; removed;) {
			removed = false
			for (const node of rest) {
				walk(1)
				if (!nextOf(node)
					.some(([target]) => rest.has(target))) {
					removed = rest.delete(node)
				}
			}
		}
		if (rest.size > 0) {
			endless(share)
		}
		else {
			for (const node of leads) pending.add(node)
		}
	}
	return pending
}

/** 差一個字的文字換上去的字元，依序試。 */
const REPLACEMENTS = ['A', 'a', '0', '-', ' ', '_', '.']

type Pick = (count: number) => number

/** 每個集合可以挑的字元；展開的重複用同一個集合，只算一次。 */
const choices = new WeakMap<CharSet, readonly string[]>()
function choicesOf(set: CharSet): readonly string[] {
	let found = choices.get(set)
	if (!found) {
		found = FRIENDLY.filter(char => has(set, char.codePointAt(0)!))
		if (found.length === 0) {
			// 不用代理對的一半：寫不成合法的 Unicode 文字。
			const candidates = set.flatMap(([low, high]) => Array.from({ length: Math.min(8, high - low + 1) }, (_, index) => low + index))
				.filter(code => code < 0xD800 || code > 0xDFFF)
			found = (candidates.length > 0 ? candidates : [set[0]![0]]).map(code => String.fromCodePoint(code))
		}
		choices.set(set, found)
	}
	return found
}

/** 集合裡的一個字元：`pick(n)` 從 n 個候選裡挑一個。 */
function charOf(set: CharSet, pick: Pick): string {
	const found = choicesOf(set)
	return found[pick(found.length)]!
}

/** 只要求 `path` 最後一個節點出現（重複時剛好 `count` 次），其他地方都取最短的文字；`path` 是從根到它的每一個節點。湊不出來時是 undefined。 */
function focused(root: PatternNode, path: readonly PatternNode[], count: number): string | undefined {
	const focus = path.at(-1)
	const contains = (item: PatternNode): boolean => path.includes(item)
	const build = (item: PatternNode): string | undefined => {
		walk(1)
		if (item.kind === 'chars')
			return item.set.length > 0 ? charOf(item.set, () => 0) : undefined
		if (item.kind === 'choice') {
			return build(item.items.find(contains) ?? item.items.reduce((best, option) => shortestOf(option) < shortestOf(best) ? option : best))
		}
		if (item.kind === 'repeat') {
			const times = item === focus ? count : Math.max(item.min, contains(item.items[0]) ? 1 : 0)
			const one = times === 0 ? '' : build(item.items[0])
			return one?.repeat(times)
		}
		const parts = item.items.map(build)
		return parts.includes(undefined) ? undefined : parts.join('')
	}
	return build(root)
}

/** 決定性的亂數（線性同餘），種子由樣式的內容算。 */
function pickerOf(seed: string): Pick {
	let state = [...seed].reduce((sum, char) => (sum * 31 + char.codePointAt(0)!) % 2_147_483_647, 7)
	return (count) => {
		state = (state * 48_271 + 11) % 2_147_483_647
		return Math.floor(state / 2_147_483_647 * count)
	}
}

/** 隨機產生一段文字最多走幾個節點；用完之後重複取下限，巢狀的重複才不會越乘越多。 */
const RANDOM_BUDGET = 200

/** 照樣式隨機產生一段文字；重複最多比下限多 4 次。湊不出來時是 undefined。 */
function randomText(root: PatternNode, pick: Pick): string | undefined {
	let left = RANDOM_BUDGET
	const build = (node: PatternNode): string | undefined => {
		left--
		walk(1)
		if (node.kind === 'chars')
			return node.set.length > 0 ? charOf(node.set, pick) : undefined
		if (node.kind === 'choice') {
			const reachable = node.items.filter(option => Number.isFinite(shortestOf(option)))
			return reachable.length === 0 ? undefined : build(reachable[pick(reachable.length)]!)
		}
		const extra = node.kind === 'repeat' && left > 0 ? pick(Math.min((node.max ?? Number.POSITIVE_INFINITY) - node.min, 4) + 1) : 0
		const items = node.kind === 'repeat'
			? Array.from<PatternNode>({ length: node.min + extra })
					.fill(node.items[0])
			: node.items
		const parts = items.map(build)
		return parts.includes(undefined) ? undefined : parts.join('')
	}
	return build(root)
}

/** 差一個字：少一個、多一個、換一個字元。 */
function edits(text: string): string[] {
	const chars = [...text]
	const places = [...new Set([0, Math.floor(chars.length / 2), chars.length - 1])].filter(place => place >= 0 && place < chars.length)
	return places.flatMap(place => [
		[...chars.slice(0, place), ...chars.slice(place + 1)].join(''),
		...REPLACEMENTS.map(char => [...chars.slice(0, place), char, ...chars.slice(place + 1)].join('')),
	])
		.concat(REPLACEMENTS.map(char => `${text}${char}`))
}

export interface PatternTexts {
	readonly matching: readonly string[]
	readonly failing: readonly string[]
	/** 重複的次數剛好在下限、上限和差一次的，以及每一種選擇各一個：抽樣一定會試的，符合和不符合的都有。 */
	readonly bounds: readonly string[]
}

function byLength(a: string, b: string): number {
	return textLength(a) - textLength(b) || compareText(a, b)
}

const texts = new Map<string, PatternTexts>()

/** 從最短的幾個符合的文字改一個字。 */
const EDITED = 4
/** 差一個字的文字最多列幾個。 */
const MAX_NEAR = 24
/** 最多替幾個重複和選擇產生剛好在次數邊界上的文字；樣式再大，產生的時間也有上限。 */
const MAX_FOCUSED = 60

/** 產生一個樣式的文字最多走幾步（產生和確認符不符合都算），三段各分到一部分：次數在邊界上的、隨機的和差一個字的。 */
const TEXT_STEPS = { bounds: 500_000, random: 250_000, near: 250_000 }

/**
 * 由樣式反過來產生的文字（抽樣和說明用），由短到長、不重複：`matching` 是符合的，包括每個重複的次數剛好在下限、上限的，至少 `wanted` 個（樣式
 * 湊得出那麼多，而且步數夠時）；`failing` 是不符合的，次數少一次、多一次和差一個字的。樣式很大時步數（{@link TEXT_STEPS}）會先用完，只有用完之前
 * 產生的，但最短的符合的文字一定有。同一個樣式每次的結果相同。
 */
export function patternTexts(source: string, wanted = 12): PatternTexts {
	const key = `${wanted}\n${source}`
	const known = texts.get(key)
	if (known)
		return known
	const pattern = patternOf(source)
	const matching = new Set<string>()
	const failing = new Set<string>()
	const bounds = new Set<string>()
	const add = (text: string | undefined): void => {
		if (text !== undefined)
			(matchPattern(pattern, text).matched ? matching : failing).add(text)
	}
	const bound = (text: string | undefined): void => {
		add(text)
		if (text !== undefined)
			bounds.add(text)
	}
	// 最短的照樣式的結構湊出來，一定符合，不用再比對。
	const shortest = focused(pattern.root, [], 0)
	if (shortest !== undefined) {
		matching.add(shortest)
		bounds.add(shortest)
	}
	let left = MAX_FOCUSED
	const visit = (node: PatternNode, path: readonly PatternNode[]): void => {
		if (node.kind === 'chars' || left <= 0)
			return
		if (node.kind === 'repeat') {
			left--
			for (const count of new Set([node.min - 1, node.min, node.min + 1, ...(node.max === undefined ? [] : [node.max - 1, node.max, node.max + 1])]))
				bound(count < 0 ? undefined : focused(pattern.root, path, count))
		}
		for (const item of node.items) {
			if (node.kind === 'choice' && left-- > 0)
				bound(focused(pattern.root, [...path, item], 1))
			visit(item, [...path, item])
		}
	}
	spend({ left: TEXT_STEPS.bounds }, () => visit(pattern.root, [pattern.root]))
	const pick = pickerOf(source)
	spend({ left: TEXT_STEPS.random }, () => {
		for (let count = 0; count < wanted * 20 && matching.size < wanted * 2; count++)
			add(randomText(pattern.root, pick))
	})
	const near = new Set<string>()
	spend({ left: TEXT_STEPS.near }, () => {
		for (const text of [...matching].sort(byLength)
			.slice(0, EDITED)) {
			for (const edited of edits(text)) {
				if (near.size < MAX_NEAR && !matching.has(edited) && !near.has(edited) && !matchPattern(pattern, edited).matched)
					near.add(edited)
			}
		}
	})
	// 空的文字符不符合，看最短的就知道。
	const empty = shortest === '' ? [] : ['']
	const result = {
		matching: [...matching].sort(byLength),
		// 次數剛好差一次的一定留著，其餘用差一個字的補到上限。
		failing: [...new Set([...empty, ...failing, ...near])].sort(byLength),
		bounds: [...bounds],
	}
	if (texts.size >= CACHE_LIMIT)
		texts.clear()
	texts.set(key, result)
	return result
}

/** 符合樣式、不超過 `maxLength` 的最短文字；形狀檢查保證一定有。 */
export function shortestText(source: string): string {
	return focused(patternOf(source).root, [], 0)!
}

/**
 * 改樣式的一處重複：次數的下限、上限各少一次、多一次，`*` 和 `+` 互換（mutant 用，D497）。照位置的順序，回傳改過的整個樣式；改了之後收不下的
 * （多一次就超過 {@link MAX_PROGRAM} 步）不列。
 */
export function patternVariants(source: string): readonly string[] {
	const chars = [...source]
	const found: string[] = []
	const visit = (node: PatternNode): void => {
		if (node.kind === 'chars')
			return
		if (node.kind === 'repeat') {
			const written = (min: number, max: number | undefined): string => max === undefined
				? min === 0 ? '*' : min === 1 ? '+' : `{${min},}`
				: min === 0 && max === 1 ? '?' : min === max ? `{${min}}` : `{${min},${max}}`
			const { min, max } = node
			const changed: (readonly [number, number | undefined])[] = max === undefined
				? [[min - 1, max], [min + 1, max]]
				: min === max ? [[min - 1, min - 1], [min + 1, min + 1]] : [[min - 1, max], [min + 1, max], [min, max - 1], [min, max + 1]]
			for (const [low, high] of changed) {
				if (low >= 0 && low <= MAX_REPEAT && (high === undefined || (high >= 1 && high >= low && high <= MAX_REPEAT)))
					found.push([...chars.slice(0, node.from), written(low, high), ...chars.slice(node.to)].join(''))
			}
		}
		node.items.forEach(visit)
	}
	visit(patternOf(source).root)
	return [...new Set(found)].filter(variant => variant !== source && !('problem' in readPattern(variant)))
}

/** 樣式的結構寫成說明用的部分：連續的單一字元合成一段文字。 */
export function patternPart(source: string): ExpressionPatternPart {
	const literal = (node: PatternNode): string | undefined => {
		const [item] = node.kind === 'chars' && !node.not && node.items.length === 1 ? node.items : []
		return item && 'text' in item ? item.text : undefined
	}
	const part = (node: PatternNode): ExpressionPatternPart => {
		switch (node.kind) {
			case 'chars': {
				const text = literal(node)
				return text === undefined ? { kind: 'characters', ...(node.not ? { not: true } : {}), characters: node.items } : { kind: 'text', text }
			}
			case 'choice':
				return { kind: 'choice', options: node.items.map(part) }
			case 'repeat':
				return { kind: 'repeat', part: part(node.items[0]), min: node.min, ...(node.max === undefined ? {} : { max: node.max }) }
			case 'group':
				return { kind: 'group', name: node.name, part: part(node.items[0]) }
			case 'sequence': {
				const parts: ExpressionPatternPart[] = []
				for (const item of node.items.map(part)) {
					const last = parts.at(-1)
					if (item.kind === 'text' && last?.kind === 'text')
						parts[parts.length - 1] = { kind: 'text', text: last.text + item.text }
					else
						parts.push(item)
				}
				return parts.length === 1 ? parts[0]! : { kind: 'sequence', parts }
			}
		}
	}
	return part(patternOf(source).root)
}

/** 樣式的說明：結構，以及符合和不符合的例子（由短到長，各最多三個）；不收的樣式是 `valid: false` 和原因。 */
export type ExpressionPatternDescription
	= | { valid: true, part: ExpressionPatternPart, matching: readonly string[], failing: readonly string[] }
		| { valid: false, message: string }

/** 說明用的例子最長幾個字元。 */
const MAX_EXAMPLE_LENGTH = 24

/**
 * 給人看的樣式說明（D497）：`part` 是結構，`matching`、`failing` 是工具產生的例子。`failing` 只差一個字；`maxLength` 給了的話，符合的例子不超過它。
 * 同一個樣式每次的結果相同。
 */
export function describeExpressionPattern(source: string, options: { maxLength?: number } = {}): ExpressionPatternDescription {
	const read = readPattern(source)
	if ('problem' in read)
		return { valid: false, message: read.problem }
	const limit = Math.min(options.maxLength ?? MAX_EXAMPLE_LENGTH, MAX_EXAMPLE_LENGTH)
	const { matching, failing } = patternTexts(source)
	const three = (items: readonly string[]): readonly string[] => {
		const shown = items.filter(item => textLength(item) <= limit)
		// 最短的、中間的、最長的各一個。
		return [...new Set([0, Math.floor((shown.length - 1) / 2), shown.length - 1])].flatMap(index => shown[index] === undefined ? [] : [shown[index]!])
	}
	const examples = three(matching)
	return { valid: true, part: patternPart(source), matching: examples.length > 0 ? examples : matching.slice(0, 1), failing: three(failing) }
}
