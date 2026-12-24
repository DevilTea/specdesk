// 沒有的值（D498 (1)）的對照：照 docs/expression/wire-format.md 的語意另外寫一份求值，不用 src 的任何程式。給 optional-values.unit.test.ts 拿隨機的定義
// 和輸入，跟求值、證明、抽樣、值域和 mutant 的結果比。只收這裡的產生器會寫出來的運算。
import type { ExpressionDefinition as Definition, ExpressionListMap, ExpressionListType, ExpressionNode, ExpressionPredicate, ExpressionScalarType } from '../../../src/expression/types'

/** 這裡的產生器不寫 `record`；有 `record` 的定義由 records.ts 對照。 */
type Defined<K extends 'nouns' | 'formulas'> = NonNullable<Definition[K]>[string]
export type ExpressionDefinition = Omit<Definition, 'nouns' | 'formulas'> & {
	readonly nouns: Readonly<Record<string, Defined<'nouns'> & { type: ExpressionScalarType | FlatList }>>
	readonly formulas?: Readonly<Record<string, Defined<'formulas'> & { type: ExpressionScalarType }>>
}
type FlatList = Omit<ExpressionListType, 'fields'> & { fields: Readonly<Record<string, Field>> }

/** 一個值；null 是沒有值。整數直接用 number（產生器的數都很小）。 */
export type Plain = number | string | boolean | null
export type PlainRow = Readonly<Record<string, Plain>>
export type PlainInputs = Readonly<Record<string, Plain | readonly PlainRow[]>>

/** 求不出值的原因，和 diagnostic code 相同；`formula` 是超出範圍或沒有值的公式。 */
export class Failed extends Error {
	constructor(readonly code: 'VALUE_ABSENT' | 'DIVISION_BY_ZERO' | 'RESULT_OUT_OF_RANGE' | 'DISCARDED', readonly formula?: string) {
		super(code)
	}
}

type Field = ExpressionScalarType | { type: 'ref', list: string, optional?: true }

/** 產生器只寫 JavaScript 的意思也相同的樣式。 */
function fits(pattern: string, value: string): boolean {
	return new RegExp(`^(?:${pattern})$`, 'u')
		.test(value)
}

/** 值（不是沒有值）在不在型別裡。 */
export function belongs(definition: ExpressionDefinition, type: Field, value: Exclude<Plain, null>): boolean {
	if (type.type === 'ref') {
		const target = definition.nouns[type.list]!.type as { identity: string, fields: Record<string, ExpressionScalarType> }
		return belongs(definition, target.fields[target.identity]!, value)
	}
	if (type.type === 'boolean')
		return typeof value === 'boolean'
	if (type.type === 'enum')
		return type.values.includes(value as string)
	if (type.type === 'text')
		return typeof value === 'string' && (type.maxLength === undefined || [...value].length <= type.maxLength) && (type.pattern === undefined || fits(type.pattern, value))
	const { min, max } = type as { min?: string, max?: string }
	return typeof value === 'number' && (min === undefined || value >= Number(min)) && (max === undefined || value <= Number(max))
}

/** 一組輸入合不合法：值在型別裡、識別值不重複、有值的 ref 指得到。 */
export function legal(definition: ExpressionDefinition, inputs: PlainInputs): boolean {
	return Object.entries(definition.nouns)
		.every(([name, { type }]) => {
			const value = inputs[name]
			if (type.type !== 'list')
				return value === null ? type.optional === true : belongs(definition, type, value as Exclude<Plain, null>)
			const rows = value as readonly PlainRow[]
			if (rows.length > (type.maxItems ?? Number.POSITIVE_INFINITY) || (type.identity !== undefined && new Set(rows.map(row => row[type.identity!])).size !== rows.length))
				return false
			return rows.every(row => Object.entries(type.fields)
				.every(([field, declared]) => {
					const item = row[field] ?? null
					if (item === null)
						return declared.optional === true
					if (declared.type === 'ref') {
						const target = definition.nouns[declared.list]!.type as { identity: string }
						return (inputs[declared.list] as readonly PlainRow[]).some(other => other[target.identity] === item)
					}
					return belongs(definition, declared, item)
				}))
		})
}

interface Item { readonly row: PlainRow, readonly list: string }

export interface Evaluated {
	readonly formula: (name: string) => Plain
	readonly predicate: (name: string) => boolean
	readonly truth: (predicate: ExpressionPredicate, item?: Item) => boolean
	readonly node: (node: ExpressionNode, item?: Item) => Plain
}

/** 好幾筆求不出值而且原因不同時，整個算哪一個（不看是哪一筆）：排在前面的先。 */
const REASONS = ['VALUE_ABSENT', 'DIVISION_BY_ZERO', 'RESULT_OUT_OF_RANGE', 'DISCARDED'] as const
/** 每一筆都求。 */
function every<T>(items: readonly PlainRow[], each: (row: PlainRow) => T): T[] {
	const results = items.map(row => attempt(() => each(row)))
	const failures = results.filter(item => item instanceof Failed)
	for (const reason of REASONS) {
		const found = failures.find(item => item.code === reason)
		if (found)
			throw found
	}
	return results as T[]
}

/** 一組輸入上的求值；`next` 是第二組輸入（性質的 `run: "followUp"`）。 */
export function evaluator(definition: ExpressionDefinition, inputs: PlainInputs, next?: Evaluated): Evaluated {
	const given = (value: ExpressionNode, item?: Item): Exclude<Plain, null> => {
		const found = node(value, item)
		if (found === null)
			throw new Failed('VALUE_ABSENT')
		return found
	}
	const rows = (list: string): readonly PlainRow[] => inputs[list] as readonly PlainRow[]
	function node(value: ExpressionNode, item?: Item): Plain {
		if ('absent' in value)
			return null
		if ('literal' in value)
			return value.literal.type === 'integer' ? Number(value.literal.value) : (value.literal as { value: string | boolean }).value
		if ('noun' in value)
			return value.run ? next!.node({ noun: value.noun }) : inputs[value.noun] as Plain
		if ('formula' in value)
			return value.run ? next!.formula(value.formula) : formula(value.formula)
		if ('field' in value) {
			let { row, list } = item!
			let field = value.field
			for (const step of value.follow ?? []) {
				if ((row[field] ?? null) === null)
					throw new Failed('VALUE_ABSENT')
				const target = ((definition.nouns[list]!.type as { fields: Record<string, Field> }).fields[field] as { list: string }).list
				const { identity } = definition.nouns[target]!.type as { identity: string }
				row = rows(target)
					.find(other => other[identity] === row[field])!
				list = target
				field = step
			}
			return row[field] ?? null
		}
		if ('record' in value || 'position' in value)
			throw new Error('the oracle does not know records and positions')
		switch (value.op) {
			case 'add':
				return (given(value.args[0], item) as number) + (given(value.args[1], item) as number)
			case 'sub':
				return (given(value.args[0], item) as number) - (given(value.args[1], item) as number)
			case 'div': {
				// 產生器只寫往 0 捨入成整數的除法。
				const [a, b] = [given(value.args[0], item) as number, given(value.args[1], item) as number]
				if (b === 0)
					throw new Failed('DIVISION_BY_ZERO')
				return Math.trunc(a / b) + 0
			}
			case 'foldCase':
				// 產生器只有 ASCII 字母；抽樣和證明另外會找 `unicode` 換過會變長的字元。
				return (given(value.arg, item) as string).replace(/[A-Z]/g, letter => letter.toLowerCase())
					.replace(/[\u00DF\u0390]/g, letter => value.letters === 'ascii' ? letter : letter === '\u00DF' ? 'ss' : '\u03B9\u0308\u0301')
			case 'max':
				return Math.max(...value.args.map(arg => given(arg, item) as number))
			case 'if':
				return truth(value.condition, item) ? node(value.then, item) : node(value.else, item)
			case 'coalesce': {
				for (const arg of value.args) {
					const found = node(arg, item)
					if (found !== null)
						return found
				}
				return null
			}
			case 'sum':
				// 每一筆都求；`where` 成立才求 `of`。
				return every(rows(value.list as string), (row) => {
					const entry = { row, list: value.list as string }
					return value.where && !truth(value.where, entry) ? 0 : given(value.of, entry) as number
				})
					.reduce((total, item) => total + item, 0)
			case 'count':
				return every(rows((value as { list: string }).list), row => 'where' in value && value.where ? truth(value.where, { row, list: value.list as string }) : true)
					.filter(Boolean).length
			default:
				throw new Error(`the oracle does not know ${value.op}`)
		}
	}
	function truth(value: ExpressionPredicate, item?: Item): boolean {
		if ('predicate' in value)
			return value.run ? next!.predicate(value.predicate) : predicate(value.predicate)
		switch (value.op) {
			case 'all':
				for (const arg of value.args) {
					if (!truth(arg, item))
						return false
				}
				return true
			case 'any':
				for (const arg of value.args) {
					if (truth(arg, item))
						return true
				}
				return false
			case 'not':
				return !truth(value.args[0], item)
			case 'isPresent':
				return node(value.args[0], item) !== null
			case 'matches':
				return fits(value.pattern, given(value.args[0], item) as string)
			case 'forall':
				return every(rows(value.list as string), row => truth(value.holds, { row, list: value.list as string }))
					.every(Boolean)
			case 'exists':
				return every(rows(value.list as string), row => truth(value.holds, { row, list: value.list as string }))
					.some(Boolean)
			case 'in': {
				const left = given(value.args[0], item)
				for (const option of value.args[1]) {
					if (given(option, item) === left)
						return true
				}
				return false
			}
			case 'eq':
			case 'neq':
			case 'lt':
			case 'lte':
			case 'gt':
			case 'gte': {
				const [a, b] = [given(value.args[0], item), given(value.args[1], item)]
				return value.op === 'eq' ? a === b : value.op === 'neq' ? a !== b : value.op === 'lt' ? a < b : value.op === 'lte' ? a <= b : value.op === 'gt' ? a > b : a >= b
			}
			default:
				throw new Error(`the oracle does not know ${value.op}`)
		}
	}
	const formulas = new Map<string, Plain | Failed>()
	function formula(name: string): Plain {
		if (!formulas.has(name)) {
			const { type, expression } = definition.formulas![name]!
			let result: Plain | Failed
			try {
				result = node(expression)
				if (result === null && !type.optional)
					result = new Failed('VALUE_ABSENT', name)
				else if (result !== null && !belongs(definition, type, result))
					result = new Failed('RESULT_OUT_OF_RANGE', name)
			}
			catch (error) {
				if (!(error instanceof Failed))
					throw error
				result = error
			}
			formulas.set(name, result)
		}
		const found = formulas.get(name)!
		if (found instanceof Failed)
			throw found
		return found
	}
	function predicate(name: string): boolean {
		return truth(definition.predicates![name]!.predicate)
	}
	return { formula, predicate, truth, node }
}

/** 做一件事，求不出值時回傳原因。 */
export function attempt<T>(run: () => T): T | Failed {
	try {
		return run()
	}
	catch (error) {
		if (error instanceof Failed)
			return error
		throw error
	}
}

/** 一個性質在一組輸入上的結果，和 `evaluateExpressionProperty` 的 `outcome` 相同；`failed` 另外帶原因。 */
export function propertyOutcome(definition: ExpressionDefinition, name: string, inputs: PlainInputs): 'holds' | 'violated' | 'unmet' | 'discarded' | Failed {
	const property = definition.properties![name]!
	const first = evaluator(definition, inputs)
	return attempt(() => {
		if (property.assume && !first.truth(property.assume))
			return 'unmet'
		const second: Record<string, Plain | readonly PlainRow[]> = { ...inputs }
		const place = (type: Field, value: Plain): Plain => {
			if (value === null) {
				if (!type.optional)
					throw new Failed('VALUE_ABSENT')
				return null
			}
			if (!belongs(definition, type, value))
				throw new Failed('DISCARDED')
			return value
		}
		for (const [noun, entry] of Object.entries(property.followUp ?? {})) {
			const { type } = definition.nouns[noun]!
			if (type.type !== 'list') {
				second[noun] = place(type, first.node(entry as ExpressionNode))
				continue
			}
			second[noun] = every(inputs[noun] as readonly PlainRow[], (row) => {
				const changed: Record<string, Plain> = { ...row }
				for (const [field, expression] of Object.entries((entry as ExpressionListMap).set))
					changed[field] = place(type.fields[field]!, first.node(expression, { row, list: noun }))
				return changed
			})
		}
		if (!legal(definition, second))
			throw new Failed('DISCARDED')
		return evaluator(definition, inputs, evaluator(definition, second))
			.truth(property.holds)
			? 'holds'
			: 'violated'
	}) as ReturnType<typeof propertyOutcome>
}

export function outcomeOf(result: ReturnType<typeof propertyOutcome>): string {
	return result instanceof Failed ? (result.code === 'DISCARDED' ? 'discarded' : 'failed') : result
}

/** 換成 bedrock 的輸入：整數寫成字串，沒有值的欄位省略。 */
export function toInputs(definition: ExpressionDefinition, inputs: PlainInputs): Record<string, unknown> {
	const shown = (value: Plain): unknown => typeof value === 'number' ? String(value) : value
	return Object.fromEntries(Object.entries(inputs)
		.map(([name, value]) => [name, definition.nouns[name]!.type.type !== 'list'
			? shown(value as Plain)
			: (value as readonly PlainRow[]).map(row => Object.fromEntries(Object.entries(row)
					.filter(([, item]) => item !== null)
					.map(([field, item]) => [field, shown(item)])))]))
}

/** bedrock 的輸入換回來。 */
export function fromInputs(definition: ExpressionDefinition, inputs: Readonly<Record<string, unknown>>): PlainInputs {
	const integer = (list: string | undefined, field: string): boolean => {
		const type = list === undefined ? definition.nouns[field]!.type as Field : (definition.nouns[list]!.type as { fields: Record<string, Field> }).fields[field]!
		if (type.type !== 'ref')
			return type.type === 'integer'
		return integer(type.list, (definition.nouns[type.list]!.type as { identity: string }).identity)
	}
	return Object.fromEntries(Object.entries(inputs)
		.map(([name, value]) => [name, Array.isArray(value)
			? (value as readonly Record<string, unknown>[]).map(row => Object.fromEntries(Object.keys((definition.nouns[name]!.type as { fields: Record<string, Field> }).fields)
					.map(field => [field, row[field] === undefined ? null : integer(name, field) ? Number(row[field]) : row[field] as Plain])))
			: value !== null && integer(undefined, name) ? Number(value) : value as Plain]))
}

// ---- 產生器 ----

export interface Random {
	readonly int: (bound: number) => number
	readonly pick: <T>(items: readonly T[]) => T
	readonly chance: (percent: number) => boolean
}

/** 決定性的亂數（mulberry32）。 */
export function randomOf(seed: number): Random {
	let state = Math.imul(seed, 7919) ^ 0x9E3779B9
	const next = (): number => {
		state = (state + 0x6D2B79F5) | 0
		let value = Math.imul(state ^ (state >>> 15), 1 | state)
		value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296
	}
	const int = (bound: number): number => Math.floor(next() * bound)
	return { int, pick: items => items[int(items.length)]!, chance: percent => int(100) < percent }
}

type Kind = 'integer' | 'boolean' | 'enum' | 'text'
const ENUM = ['p', 'q', 'r']
const TEXTS = ['', 'a', 'b', 'ab', 'abc', 'A']
/** 每一個都放得進 `TEXTS` 的某個長度不超過 1 的值。 */
const PATTERNS = ['a*', '[ab]*', '[A-Z]?']

function typeOf(kind: Kind, optional: boolean, random: Random): ExpressionScalarType {
	// 整數的範圍有時候不包括 0，也不和別的範圍重疊：值域放錯時才看得出來。
	const from = random.chance(70) ? 0 : random.pick([4, 9, -7])
	const own: ExpressionScalarType = kind === 'integer'
		? { type: 'integer', min: String(from), max: String(from + 1 + random.int(3)) }
		: kind === 'boolean' ? { type: 'boolean' } : kind === 'enum' ? { type: 'enum', values: ENUM } : { type: 'text', ...(random.chance(50) ? { maxLength: 1 + random.int(2) } : {}), ...(random.chance(20) ? { pattern: random.pick(PATTERNS) } : {}) }
	return optional ? { ...own, optional: true } : own
}

/**
 * 一份隨機的定義，型別檢查一定通過；`list` 沒有給時不用清單。有時候有一個一定沒有值的公式 `n`；它是 text 時，名詞和字面值有時候都沒有文字，文字只會
 * 從它來。
 */
export function randomDefinition(random: Random): ExpressionDefinition {
	const missing = random.chance(35) ? random.pick(['integer', 'integer', 'text', 'boolean', 'enum'] as const) : undefined
	const bare = missing === 'text' && random.chance(60)
	const kinds: readonly Kind[] = bare ? ['integer', 'boolean', 'enum'] : ['integer', 'boolean', 'enum', 'text']
	const scalars: Record<string, Kind> = {}
	const nouns: Record<string, { type: ExpressionDefinition['nouns'][string]['type'] }> = {}
	for (const name of ['x', 'y', 'z', 'w'].slice(0, 1 + random.int(4))) {
		scalars[name] = random.chance(45) ? 'integer' : random.pick(kinds)
		nouns[name] = { type: typeOf(scalars[name], random.chance(70), random) }
	}
	const fields: Record<string, Kind> = { n: 'integer', ...(random.chance(60) ? { t: random.pick(kinds) } : {}) }
	const lists: Record<string, Record<string, Kind>> = {}
	if (random.chance(50)) {
		lists.rows = { ...fields }
		const identity = random.chance(60)
		nouns.rows = { type: { type: 'list', maxItems: 1 + random.int(2), fields: { ...(identity ? { id: { type: 'enum', values: ['p', 'q'] } } : {}), ...Object.fromEntries(Object.entries(fields)
			.map(([name, kind]) => [name, typeOf(kind, random.chance(70), random)])), ...(identity ? { up: { type: 'ref', list: 'rows', optional: true } } : {}) }, ...(identity ? { identity: 'id' } : {}) } }
		if (identity)
			lists.rows.up = 'enum'
	}
	const formulas: Record<string, { type: ExpressionScalarType, expression: ExpressionNode }> = {}
	const predicates: Record<string, { predicate: ExpressionPredicate }> = {}
	const known: Record<string, Kind> = {}

	const literal = (kind: Kind): ExpressionNode => kind === 'integer'
		? { literal: { type: 'integer', value: String(random.int(4)) } }
		: kind === 'boolean' ? { literal: { type: 'boolean', value: random.chance(50) } } : kind === 'enum' ? { literal: { type: 'enum', value: random.pick(ENUM) } } : bare ? { formula: 'n' } : { literal: { type: 'text', value: random.pick(TEXTS) } }
	/** 直接讀得到的這一種值；`list` 是目前的一筆所在的清單，`run` 是第二組輸入。 */
	const sources = (kind: Kind, list: string | undefined, run: boolean): ExpressionNode[] => {
		const of = (names: Readonly<Record<string, Kind>>): string[] => Object.keys(names)
			.filter(name => names[name] === kind)
		const second = run && random.chance(60) ? { run: 'followUp' as const } : {}
		return [
			...of(scalars)
				.map(noun => ({ noun, ...second })),
			...of(known)
				.map(formula => ({ formula, ...second })),
			...(list === undefined
				? []
				: of(lists[list]!)
						.flatMap((field): ExpressionNode[] => [{ field }, ...(lists[list]!.up && random.chance(40) ? [{ field: 'up', follow: [field] }] : [])])),
		]
	}
	function node(kind: Kind, depth: number, list: string | undefined, run = false): ExpressionNode {
		const found = sources(kind, list, run)
		if (depth <= 0 || random.chance(30))
			return found.length > 0 && random.chance(80) ? random.pick(found) : literal(kind)
		const inner = (): ExpressionNode => node(kind, depth - 1, list, run)
		const roll = random.int(kind === 'integer' ? 8 : 4)
		if (roll === 0)
			return { op: 'coalesce', args: [...(random.chance(20) ? [{ absent: true } as const] : [inner()]), ...Array.from({ length: 1 + random.int(3) }, inner)] }
		if (roll <= 2)
			return { op: 'if', condition: truth(depth - 1, list, run), then: inner(), else: random.chance(35) ? { absent: true } : inner() }
		if (kind === 'text' && random.chance(40))
			return { op: 'foldCase', arg: inner(), letters: random.pick(['ascii', 'unicode']) }
		if (kind !== 'integer' || roll === 3)
			return inner()
		if (random.chance(15))
			return { op: 'div', args: [inner(), random.chance(70) ? literal('integer') : inner()], scale: 0, rounding: 'down' }
		if (roll <= 5)
			return { op: random.pick(['add', 'sub'] as const), args: [inner(), inner()] }
		if (roll === 6 || list !== undefined || !lists.rows)
			return { op: 'max', args: [inner(), inner()] }
		return random.chance(50)
			? { op: 'sum', list: 'rows', of: node('integer', 0, 'rows', run), ...(random.chance(60) ? { where: truth(1, 'rows', run) } : {}) }
			: { op: 'count', list: 'rows', where: truth(1, 'rows', run) }
	}
	function truth(depth: number, list: string | undefined, run = false): ExpressionPredicate {
		const roll = random.int(depth <= 0 ? 4 : 9)
		if (roll <= 1) {
			const kind = random.pick([...kinds, ...(missing ? [missing] : [])])
			const found = sources(kind, list, run)
			return { op: 'isPresent', args: [found.length > 0 ? random.pick(found) : node(kind, depth, list, run)] }
		}
		if (roll <= 3) {
			const kind = random.pick(['integer', 'integer', 'enum', 'text', 'boolean'] as const)
			if (kind === 'text' && random.chance(30))
				return { op: 'matches', args: [node(kind, depth - 1, list, run)], pattern: random.pick(PATTERNS) }
			const op = kind === 'integer' || (kind === 'text' && random.chance(30)) ? random.pick(['eq', 'neq', 'lt', 'gte'] as const) : random.pick(['eq', 'neq'] as const)
			return { op, args: [node(kind, depth - 1, list, run), node(kind, depth - 1, list, run)] }
		}
		if (roll <= 6)
			return { op: random.pick(['all', 'any'] as const), args: [truth(depth - 1, list, run), truth(depth - 1, list, run)] }
		if (roll === 7)
			return { op: 'not', args: [truth(depth - 1, list, run)] }
		const names = Object.keys(predicates)
		if (list === undefined && names.length > 0 && random.chance(50))
			return { predicate: random.pick(names), ...(run && random.chance(60) ? { run: 'followUp' as const } : {}) }
		if (list === undefined && lists.rows)
			return { op: random.pick(['forall', 'exists'] as const), list: 'rows', holds: truth(1, 'rows', run) }
		return { op: 'in', args: [node('integer', 0, list, run), [literal('integer'), node('integer', 0, list, run)]] }
	}
	if (missing) {
		formulas.n = { type: typeOf(missing, true, random), expression: random.chance(60) ? { absent: true } : { op: 'if', condition: { op: 'lt', args: [node('integer', 0, undefined), node('integer', 0, undefined)] }, then: { absent: true }, else: { absent: true } } }
		known.n = missing
	}
	for (const name of ['f', 'g'].slice(0, 1 + random.int(2))) {
		const kind = random.pick(['integer', 'integer', 'boolean', 'enum', 'text'] as const)
		formulas[name] = { type: typeOf(kind, random.chance(50), random), expression: node(kind, 2, undefined) }
		known[name] = kind
		if (name === 'f')
			predicates.p = { predicate: truth(2, undefined) }
	}
	predicates.q = { predicate: truth(2, undefined) }
	const definition: ExpressionDefinition = { nouns, formulas, predicates }
	if (random.chance(50)) {
		const changed = random.pick(Object.keys(scalars))
		const optional = (nouns[changed]!.type as ExpressionScalarType).optional
		const followUp: Record<string, ExpressionNode | ExpressionListMap> = random.chance(70)
			? { [changed]: optional && random.chance(30) ? { absent: true } : node(scalars[changed]!, 1, undefined) }
			: {}
		if (lists.rows && random.chance(50)) {
			const { fields: own } = nouns.rows!.type as unknown as { fields: Record<string, Field> }
			const field = random.pick(Object.keys(fields))
			followUp.rows = { op: 'map', set: { [field]: own[field]!.optional && random.chance(40) ? { absent: true } : node(fields[field]!, 1, 'rows') } }
		}
		const run = Object.keys(followUp).length > 0
		return { ...definition, properties: { r: { ...(random.chance(60) ? { assume: truth(1, undefined) } : {}), ...(run ? { followUp } : {}), holds: truth(2, undefined, run) } } }
	}
	return definition
}

/** 一組隨機的合法輸入。 */
export function randomInputs(definition: ExpressionDefinition, random: Random): PlainInputs {
	const value = (type: ExpressionScalarType): Plain => {
		if (type.optional && random.chance(40))
			return null
		if (type.type === 'boolean')
			return random.chance(50)
		if (type.type === 'enum')
			return random.pick(type.values)
		if (type.type === 'text')
			return random.pick([...TEXTS, 'z', 'ba'].filter(text => (type.maxLength === undefined || text.length <= type.maxLength) && (type.pattern === undefined || fits(type.pattern, text))))
		const { min, max } = type as { min: string, max: string }
		return Number(min) + random.int(Number(max) - Number(min) + 1)
	}
	return Object.fromEntries(Object.entries(definition.nouns)
		.map(([name, { type }]) => {
			if (type.type !== 'list')
				return [name, value(type)]
			const count = random.int(type.maxItems! + 1)
			const ids = random.chance(50) ? ['p', 'q'] : ['q', 'p']
			const rows = Array.from({ length: count }, (_, index) => Object.fromEntries(Object.entries(type.fields)
				.map(([field, declared]): [string, Plain] => [field, field === type.identity ? ids[index]! : declared.type === 'ref' ? (random.chance(40) ? null : random.pick(ids.slice(0, count))) : value(declared)])))
			return [name, rows]
		}))
}
