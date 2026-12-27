// 裝 text、整數和 ref 的集合（補格式組 2d）的對照：照 docs/expression/wire-format.md 的語意直接用陣列算，不改寫、不展開，也不用 src 的任何程式。給 open-sets-comparison.unit.test.ts
// 拿隨機的定義和輸入，跟求值、值域、證明、抽樣、分支、切換點和 mutant 的結果比。只收這裡的產生器會寫出來的運算。
import type { ExpressionDefinition } from '../../../src/expression/types'
import type { Random } from './optional-values'

/** 產生器寫出來的定義和 JSON，照 wire format 的文件讀。 */
type Written = any
export type Inputs = Readonly<Record<string, Written>>

/** 求不出值；`late` 是 `onlyIf` 不成立卻有值：性質的第二組輸入整組寫好之後才看。 */
class Failed extends Error {
	constructor(readonly code: 'VALUE_ABSENT' | 'RESULT_OUT_OF_RANGE', readonly late = false) {
		super(code)
	}
}
/** 性質的第二組輸入放不進名詞的範圍；`late` 同上。 */
class Discarded extends Error {
	constructor(readonly late: boolean) {
		super('DISCARDED')
	}
}
export type Outcome<T> = { readonly value: T } | { readonly failed: string }

/** 一個值；undefined 是沒有值，整數是 bigint，集合是 Set，一筆是物件，清單是陣列。 */
type Value = Written
interface Scope { readonly row: Written, readonly type: Written, readonly as?: string }
type Scopes = readonly Scope[]

const integerOf = (text: string): bigint => BigInt(text.replace(/\.0*$/, ''))
/** 照碼位的先後。 */
function byCodePoint(a: string, b: string): number {
	const [x, y] = [[...a], [...b]]
	const at = x.findIndex((letter, index) => letter !== y[index])
	return at === -1 ? x.length - y.length : at >= y.length ? 1 : x[at]!.codePointAt(0)! - y[at]!.codePointAt(0)!
}
function ordered(values: Iterable<string | bigint>): string[] {
	return [...values].sort((a, b) => typeof a === 'bigint' ? a < (b as bigint) ? -1 : 1 : byCodePoint(a, b as string))
		.map(String)
}

export interface Reference {
	/** 公式的結果，寫法和 `evaluateExpression` 的相同。 */
	readonly formula: (name: string) => Outcome<Written>
	readonly predicate: (name: string) => Outcome<boolean>
	readonly property: (name: string) => Outcome<'unmet' | 'discarded' | 'holds' | 'violated'>
}
interface Calculator extends Reference {
	readonly node: (node: Written, scopes: Scopes) => Value
	readonly truth: (predicate: Written, scopes: Scopes) => boolean
	readonly items: (list: Written, scopes: Scopes) => readonly [readonly Written[], Written]
}

/** 照定義算一組輸入。 */
export function reference(definition: ExpressionDefinition, inputs: Inputs): Reference {
	return calculator(definition, inputs)
}

function calculator(definition: Written, inputs: Inputs): Calculator {
	const known = new Map<string, { readonly value: Value } | Failed>()
	let second: Calculator | undefined

	const identityOf = (list: string): Written => {
		const { type } = definition.nouns[list]
		return type.fields[type.identity]
	}
	/** enum 值的集合直接寫 `values`，沒有 `of`。 */
	const elementOf = (type: Written): Written => type.of?.type === 'ref' ? identityOf(type.of.list) : type.of ?? { type: 'enum', values: type.values }
	function read(type: Written, value: Written): Value {
		if (value === null || value === undefined)
			return undefined
		switch (type.type) {
			case 'integer': return integerOf(value)
			case 'set': return new Set(elementOf(type).type === 'integer' ? value.map(integerOf) : value)
			case 'ref': return read(identityOf(type.list), value)
			case 'record': return readRow(type.fields, value)
			case 'list': return value.map((row: Written) => readRow(type.fields, row))
			default: return value
		}
	}
	function readRow(fields: Written, row: Written): Written {
		return Object.fromEntries(Object.entries(fields)
			.map(([key, type]) => [key, read(type, row[key])]))
	}
	const nouns: Written = Object.fromEntries(Object.entries(definition.nouns)
		.filter(([name]) => name in inputs)
		.map(([name, { type }]: [string, Written]) => [name, read(type, inputs[name])]))

	function given<T>(value: T | undefined): T {
		if (value === undefined)
			throw new Failed('VALUE_ABSENT')
		return value
	}
	/** 從一個值往裡面讀，經過 ref 時換成對方那一筆；連同讀到的型別。 */
	function follow(start: Value, type: Written, keys: readonly string[] = []): readonly [Value, Written] {
		return keys.reduce<readonly [Value, Written]>(([value, at], key) => {
			const found = given(value)
			if (at.type !== 'ref')
				return [found[key], at.fields[key]]
			const { type: list } = definition.nouns[at.list]
			return [nouns[at.list].find((row: Written) => row[list.identity] === found)[key], list.fields[key]]
		}, [start, type])
	}

	/** 值放不放得進宣告的型別；放不進去時求不出值。 */
	function fit(type: Written, value: Value): Value {
		if (value === undefined)
			return type.optional ? undefined : given(value)
		if (type.type === 'set') {
			for (const item of value)
				fit(elementOf(type), item)
			if (value.size > (type.maxItems ?? Number.POSITIVE_INFINITY))
				throw new Failed('RESULT_OUT_OF_RANGE')
			return value
		}
		if (type.type === 'record') {
			return Object.fromEntries(Object.entries(type.fields)
				.map(([key, field]: [string, Written]) => {
					const needed = !field.onlyIf || Object.entries(field.onlyIf)
						.every(([other, values]: [string, Written]) => values.includes(value[other]))
					if (!needed && value[key] !== undefined)
						throw new Failed('RESULT_OUT_OF_RANGE', true)
					return [key, needed ? fit(field, value[key]) : undefined]
				}))
		}
		const outside = type.type === 'integer'
			? (type.min !== undefined && value < BigInt(type.min)) || (type.max !== undefined && value > BigInt(type.max))
			: type.type === 'text' && ((type.maxLength !== undefined && [...value].length > type.maxLength) || (type.pattern !== undefined && !new RegExp(`^(?:${type.pattern})$`, 'u')
				.test(value)))
		if (outside)
			throw new Failed('RESULT_OUT_OF_RANGE')
		return value
	}

	const scopeOf = (scopes: Scopes, name: string | undefined): Scope => name === undefined ? scopes[0]! : scopes.find(scope => scope.as === name)!
	function items(list: Written, scopes: Scopes): readonly [readonly Written[], Written] {
		if (typeof list === 'string')
			return [nouns[list], definition.nouns[list].type]
		const scope = scopeOf(scopes, list.of)
		const [rows, type] = follow(scope.row[list.field], scope.type.fields[list.field], list.follow)
		return [given(rows), type]
	}
	/** 逐筆算；有一筆求不出值就求不出值，但是每一筆都要算。 */
	function each<T>(node: Written, scopes: Scopes, one: (inner: Scopes) => T): readonly T[] {
		const [rows, type] = node.run ? second!.items(node.list, []) : items(node.list, scopes)
		const results = rows.map((row) => {
			try {
				return { value: one([{ row, type, as: node.as }, ...scopes]) }
			}
			catch (error) {
				if (error instanceof Failed)
					return error
				throw error
			}
		})
		return results.map((result) => {
			if (result instanceof Failed)
				throw result
			return result.value
		})
	}

	function same(a: Value, b: Value): boolean {
		if (a === undefined || b === undefined)
			return a === b
		if (a instanceof Set)
			return a.size === b.size && [...a].every(item => b.has(item))
		return typeof a === 'object'
			? [...new Set([...Object.keys(a), ...Object.keys(b)])].every(key => same(a[key], b[key]))
			: a === b
	}

	function node(value: Written, scopes: Scopes): Value {
		if (value.run && !('list' in value)) {
			const { run: _, ...rest } = value
			return second!.node(rest, [])
		}
		if ('literal' in value) {
			const { literal } = value
			if (literal.type === 'set')
				return new Set(literal.of === 'integer' ? literal.values.map(integerOf) : literal.values)
			return literal.type === 'integer' ? integerOf(literal.value) : literal.value
		}
		if ('absent' in value)
			return undefined
		if ('noun' in value)
			return follow(nouns[value.noun], definition.nouns[value.noun].type, value.follow)[0]
		if ('formula' in value)
			return follow(formula(value.formula), definition.formulas[value.formula].type, value.follow)[0]
		if ('field' in value) {
			const scope = scopeOf(scopes, value.of)
			return follow(scope.row[value.field], scope.type.fields[value.field], value.follow)[0]
		}
		if ('record' in value) {
			return Object.fromEntries(Object.entries(value.record)
				.map(([key, field]) => [key, node(field, scopes)]))
		}
		const pair = (): readonly [Set<Value>, Set<Value>] => value.args.map((arg: Written) => given(node(arg, scopes)))
		switch (value.op) {
			case 'if': return node(truth(value.condition, scopes) ? value.then : value.else, scopes)
			case 'coalesce': return node(value.args[0], scopes) ?? node(value.args[1], scopes)
			case 'add': return given(node(value.args[0], scopes)) + given(node(value.args[1], scopes))
			case 'union': {
				const [a, b] = pair()
				return new Set([...a, ...b])
			}
			case 'intersect': {
				const [a, b] = pair()
				return new Set([...a].filter(item => b.has(item)))
			}
			case 'difference': {
				const [a, b] = pair()
				return new Set([...a].filter(item => !b.has(item)))
			}
			case 'unionOver': return new Set(each(value, scopes, inner => [...given(node(value.of, inner))])
				.flat())
			case 'count': return BigInt(given(node(value.arg, scopes)).size)
			default: throw new Error(`The reference does not know ${JSON.stringify(value)}`)
		}
	}

	function truth(value: Written, scopes: Scopes): boolean {
		if ('predicate' in value)
			return value.run ? second!.truth({ predicate: value.predicate }, []) : predicate(value.predicate)
		const [a, b]: readonly (() => Value)[] = (value.args ?? []).map((arg: Written) => () => given(node(arg, scopes)))
		switch (value.op) {
			case 'all': return value.args.every((arg: Written) => truth(arg, scopes))
			case 'any': return value.args.some((arg: Written) => truth(arg, scopes))
			case 'not': return !truth(value.args[0], scopes)
			case 'eq': return same(a!(), b!())
			case 'neq': return !same(a!(), b!())
			case 'gt': return a!() > b!()
			case 'gte': return a!() >= b!()
			case 'lt': return a!() < b!()
			case 'lte': return a!() <= b!()
			case 'contains': return a!()
				.has(b!())
			case 'subset': {
				const [left, right] = [a!(), b!()]
				return [...left].every(item => right.has(item))
			}
			case 'isEmpty': return a!().size === 0
			case 'isPresent': return node(value.args[0], scopes) !== undefined
			case 'forall': return each(value, scopes, inner => truth(value.holds, inner))
				.every(Boolean)
			case 'exists': return each(value, scopes, inner => truth(value.holds, inner))
				.some(Boolean)
			default: throw new Error(`The reference does not know ${JSON.stringify(value)}`)
		}
	}

	function once<T extends Value>(key: string, run: () => T): T {
		if (!known.has(key)) {
			try {
				known.set(key, { value: run() })
			}
			catch (error) {
				if (!(error instanceof Failed))
					throw error
				known.set(key, error)
			}
		}
		const found = known.get(key)!
		if (found instanceof Failed)
			throw found
		return found.value
	}
	function formula(name: string): Value {
		return once(`formula ${name}`, () => fit(definition.formulas[name].type, node(definition.formulas[name].expression, [])))
	}
	function predicate(name: string): boolean {
		return once(`predicate ${name}`, () => truth(definition.predicates[name].predicate, []))
	}

	function output(type: Written, value: Value): Written {
		if (value === undefined)
			return { type: 'absent' }
		if (type.type === 'set')
			return { type: 'set', values: ordered(value) }
		if (type.type === 'record') {
			return { type: 'record', fields: Object.fromEntries(Object.entries(type.fields)
				.filter(([key]) => value[key] !== undefined)
				.map(([key, field]) => [key, output(field, value[key])])) }
		}
		return { type: type.type, value: typeof value === 'bigint' ? String(value) : value }
	}
	/** 換回輸入的寫法。 */
	function written(value: Value): Written {
		if (value instanceof Set)
			return ordered(value)
		if (Array.isArray(value))
			return value.map(written)
		if (typeof value !== 'object')
			return typeof value === 'bigint' ? String(value) : value
		return Object.fromEntries(Object.entries(value)
			.filter(([, item]) => item !== undefined)
			.map(([key, item]) => [key, written(item)]))
	}
	/** 每一個 ref 都指得到。 */
	function linked(type: Written, value: Written, all: Inputs): boolean {
		if (value === undefined || value === null)
			return true
		switch (type.type) {
			// 性質用不到對方的清單時不看。
			case 'ref': return !(type.list in all) || all[type.list].some((row: Written) => row[definition.nouns[type.list].type.identity] === value)
			case 'set': return type.of?.type !== 'ref' || value.every((item: Written) => linked(type.of, item, all))
			case 'list': return value.every((row: Written) => linked({ type: 'record', fields: type.fields }, row, all))
			case 'record': return Object.entries(type.fields)
				.every(([key, field]) => linked(field, value[key], all))
			default: return true
		}
	}
	/** 算出來的新的值放進名詞；放不進去是 {@link Discarded}，和算的時候就求不出值不同。 */
	function placed(type: Written, value: Value): Value {
		try {
			return fit(type, value)
		}
		catch (error) {
			if (error instanceof Failed && error.code === 'RESULT_OUT_OF_RANGE')
				throw new Discarded(error.late)
			throw error
		}
	}
	/** 性質的一個 `followUp`：新的內容，寫成輸入。 */
	function changed(noun: string, change: Written): Written {
		const { type } = definition.nouns[noun]
		if (type.type !== 'list')
			return written(placed(type, node(change, []))) ?? null
		return nouns[noun].map((row: Written) => written({ ...row, ...Object.fromEntries(Object.entries(change.set)
			.map(([key, field]) => [key, placed(type.fields[key], node(field, [{ row, type, as: change.as }]))])) }))
	}
	function property(name: string): 'unmet' | 'discarded' | 'holds' | 'violated' {
		const { assume, followUp = {}, holds } = definition.properties[name]
		if (assume && !truth(assume, []))
			return 'unmet'
		const next: Record<string, Written> = { ...inputs }
		let discarded = false
		for (const [noun, change] of Object.entries(followUp)) {
			try {
				next[noun] = changed(noun, change)
			}
			catch (error) {
				if (!(error instanceof Discarded))
					throw error
				if (!error.late)
					return 'discarded'
				discarded = true
			}
		}
		if (discarded || !Object.entries(definition.nouns)
			.every(([noun, { type }]: [string, Written]) => linked(type, next[noun], next))) {
			return 'discarded'
		}
		second = calculator(definition, next)
		return truth(holds, []) ? 'holds' : 'violated'
	}

	function settled<T>(run: () => T): Outcome<T> {
		try {
			return { value: run() }
		}
		catch (error) {
			if (error instanceof Failed)
				return { failed: error.code }
			throw error
		}
	}
	return {
		node,
		truth,
		items,
		formula: name => settled(() => output(definition.formulas[name].type, formula(name))),
		predicate: name => settled(() => predicate(name)),
		property: name => settled(() => property(name)),
	}
}

/**
 * 產生器用的名詞。
 * - `text`：識別欄位是 text，集合都有 `maxItems`。
 * - `inner`：識別欄位是整數，集合有的沒有 `maxItems`，清單的一筆裡面有清單，record 有 `onlyIf`。
 * - `small`：每一種值都只有幾個，全部的輸入數得完。
 */
export type Setting = 'text' | 'inner' | 'small'
const SPACES = {
	text: { texts: ['a', 'b', ''], integers: ['0', '1', '2'], ids: ['a', 'b', ''] },
	inner: { texts: ['a', 'b', ''], integers: ['0', '1', '2'], ids: ['0', '1', '2'] },
	small: { texts: ['a', 'b'], integers: ['0', '1'], ids: ['a', 'b'] },
} as const

const setOf = (of: Written, rest: Written = {}): Written => ({ type: 'set', of, ...rest })
export function nounsOf(setting: Setting): Written {
	const inner = setting === 'inner'
	const small = setting === 'small'
	const text = small ? { type: 'text', pattern: '[ab]' } : { type: 'text' }
	const integer = { type: 'integer', min: '0', max: small ? '1' : '2' }
	const user = { type: 'ref', list: 'users' }
	return Object.fromEntries(Object.entries({
		tags: setOf(small ? text : { type: 'text', maxLength: 1 }, inner ? {} : { maxItems: small ? 1 : 2 }),
		more: setOf(text, { maxItems: 2, optional: true }),
		nums: setOf(integer),
		few: setOf(small ? integer : { type: 'integer' }, { optional: true, ...(inner ? {} : { maxItems: small ? 1 : 2 }) }),
		word: text,
		maybe: { ...text, optional: true },
		n: integer,
		flag: { type: 'boolean' },
		users: { type: 'list', identity: 'id', maxItems: 2, fields: { id: inner ? integer : text, roles: setOf(text, inner ? {} : { maxItems: small ? 1 : 2 }), boss: { ...user, optional: true } } },
		team: setOf(user),
		box: { type: 'record', optional: true, fields: {
			...(inner ? { kind: { type: 'enum', values: ['x', 'y'] } } : {}),
			labels: setOf(text, { maxItems: small ? 1 : 2, ...(inner ? { onlyIf: { kind: ['x'] } } : {}) }),
			codes: setOf(integer, { optional: true }),
			size: integer,
		} },
		orders: { type: 'list', maxItems: small ? 1 : 2, fields: {
			tags: setOf(text, { maxItems: small ? 1 : 2 }),
			by: user,
			name: text,
			crew: setOf(user, { optional: true }),
			...(inner ? { lines: { type: 'list', maxItems: 2, fields: { tags: setOf(text, { maxItems: 2 }), marks: setOf(integer, { optional: true }), crew: setOf(user) } } } : {}),
		} },
	})
		.map(([name, type]) => [name, { type }]))
}

/** 一組合法的隨機輸入；集合的順序是隨機的。 */
export function randomInputs(setting: Setting, random: Random): Inputs {
	const { texts, integers, ids } = SPACES[setting]
	const most = setting === 'small' ? 1 : 2
	const some = (values: readonly string[], limit: number): string[] => {
		const rest = [...values]
		return Array.from({ length: random.int(Math.min(limit, rest.length) + 1) }, () => rest.splice(random.int(rest.length), 1)[0]!)
	}
	const perhaps = <T>(run: () => T): T | undefined => random.chance(35) ? undefined : run()
	const clean = (row: Written): Written => Object.fromEntries(Object.entries(row)
		.filter(([, value]) => value !== undefined))
	const users = some(ids, 2)
	const inner = setting === 'inner'
	const kind = random.pick(['x', 'y'])
	return {
		tags: some(texts, most),
		more: perhaps(() => some(texts, 2)) ?? null,
		// 同一個整數的另一種寫法。
		nums: some(integers.map(value => value === '1' ? '1.0' : value), 3),
		few: perhaps(() => some(integers, most)) ?? null,
		word: random.pick(texts),
		maybe: perhaps(() => random.pick(texts)) ?? null,
		n: random.pick(integers),
		flag: random.chance(50),
		users: users.map(id => clean({ id, roles: some(texts, most), boss: perhaps(() => random.pick(users)) })),
		team: some(users, 2),
		box: perhaps(() => clean({ ...(inner ? { kind } : {}), labels: inner && kind === 'y' ? undefined : some(texts, most), codes: perhaps(() => some(integers, 3)), size: random.pick(integers) })) ?? null,
		orders: users.length === 0
			? []
			: Array.from({ length: random.int(most + 1) }, () => clean({
					tags: some(texts, most),
					by: random.pick(users),
					name: random.pick(texts),
					crew: perhaps(() => some(users, 2)),
					...(inner ? { lines: Array.from({ length: random.int(3) }, () => clean({ tags: some(texts, 2), marks: perhaps(() => some(integers, 3)), crew: some(users, 2) })) } : {}),
				})),
	}
}

/** `small` 的這幾個名詞的每一組合法的輸入（集合只列一種順序）；超過 `limit` 組時是 undefined。 */
export function everyInput(nouns: readonly string[], limit: number): readonly Inputs[] | undefined {
	const types = nounsOf('small')
	/** `ids` 是這組輸入裡 `users` 的識別值。 */
	function values(type: Written, ids: readonly string[]): readonly Written[] {
		const own = (): readonly Written[] => {
			switch (type.type) {
				case 'boolean': return [true, false]
				case 'integer': return SPACES.small.integers
				case 'ref': return ids
				case 'set': return subsets(values(type.of, ids), type.maxItems ?? 2)
				case 'record': return rows(type.fields, ids)
				default: return SPACES.small.texts
			}
		}
		return type.optional ? [undefined, ...own()] : own()
	}
	function rows(fields: Written, ids: readonly string[]): readonly Written[] {
		return Object.entries(fields)
			.reduce<readonly Written[]>((all, [key, type]) => {
				const options = values(type, ids)
				return all.flatMap(row => options.map(value => value === undefined ? row : { ...row, [key]: value }))
			}, [{}])
	}
	const needsUsers = nouns.some(name => ['users', 'team', 'orders'].includes(name))
	const teams = needsUsers ? subsets(SPACES.small.ids, 2) : [[]]
	const all: Inputs[] = []
	for (const ids of teams) {
		const { id: _, ...rest } = types.users.type.fields
		const options = nouns.map((name) => {
			const { type } = types[name]
			if (name === 'users') {
				const others = rows(rest, ids)
				return ids.reduce<readonly Written[]>((lists, id) => lists.flatMap(list => others.map(other => [...list, { id, ...other }])), [[]])
			}
			// 只有一筆，沒有人時連一筆都寫不出來。
			return name === 'orders'
				? [[], ...rows(type.fields, ids)
						.map(row => [row])]
				: values(type, ids)
		})
		if (all.length + options.reduce((size, { length }) => size * length, 1) > limit)
			return undefined
		all.push(...options.reduce<readonly Inputs[]>((found, choices, index) => found.flatMap(inputs => choices.map(value => ({ ...inputs, [nouns[index]!]: value ?? null }))), [{}]))
	}
	return all
}
function subsets<T>(values: readonly T[], most: number): readonly (readonly T[])[] {
	return values.reduce<readonly (readonly T[])[]>((all, value) => [...all, ...all.map(set => [...set, value])], [[]])
		.filter(set => set.length <= most)
}

type Kind = 'text' | 'integer' | 'user'
interface Around { readonly list: string, readonly as: string }

/** 一份隨機的定義：公式、Predicate 和兩個性質，集合的運算一個套一個，最多 `depth` 層。極少數會因為兩邊的 record 欄位不同而通不過型別檢查。 */
export function randomDefinition(setting: Setting, random: Random, depth: number): ExpressionDefinition {
	const { texts, integers, ids } = SPACES[setting]
	const inner = setting === 'inner'
	const formulas: Record<string, Written> = {}
	const predicates: Record<string, Written> = {}
	const properties: Record<string, Written> = {}
	const known: Record<Kind | 'record', string[]> = { text: [], integer: [], user: [], record: [] }
	const kinds: readonly Kind[] = ['text', 'text', 'integer', 'user']
	let names = 0
	let running = false
	const of = (around: readonly Around[], list: string, ...fields: readonly (readonly [string, ...string[]])[]): Written[] => around
		.filter(scope => scope.list === list)
		.flatMap(({ as }) => fields.map(([field, ...follow]) => ({ field, of: as, ...(follow.length > 0 ? { follow } : {}) })))
	const literal = (type: 'text' | 'integer', values: readonly string[]): Written => ({ literal: { type: 'set', of: type, values } })

	function leaf(kind: Kind, around: readonly Around[]): Written {
		const found: Written[] = [
			...known[kind].map(formula => ({ formula })),
			...(kind === 'text'
				? [{ noun: 'tags' }, { noun: 'more' }, { noun: 'box', follow: ['labels'] }, literal('text', random.pick([texts, ['a'], [], ['b', 'a']])), ...of(around, 'orders', ['tags'], ['by', 'roles']), ...of(around, 'lines', ['tags']), ...of(around, 'users', ['roles'], ['boss', 'roles']), ...known.record.map(formula => ({ formula, follow: ['labels'] }))]
				: kind === 'integer'
					? [{ noun: 'nums' }, { noun: 'few' }, { noun: 'box', follow: ['codes'] }, literal('integer', random.pick([['0', '3'], ['1'], []])), ...of(around, 'lines', ['marks']), ...known.record.map(formula => ({ formula, follow: ['codes'] }))]
					: [{ noun: 'team' }, ...of(around, 'orders', ['crew']), ...of(around, 'lines', ['crew'])]),
		]
		const picked = random.pick(found)
		return running && !('literal' in picked) && !('field' in picked) && random.chance(60) ? { ...picked, run: 'followUp' } : picked
	}
	/** 逐筆的運算讀哪一份清單。 */
	function over(around: readonly Around[]): { readonly list: Written, readonly scope: Around } {
		const as = `x${names++}`
		const outer = around.filter(scope => scope.list === 'orders')
		if (inner && outer.length > 0 && random.chance(40))
			return { list: { field: 'lines', of: random.pick(outer).as }, scope: { list: 'lines', as } }
		const list = random.pick(['orders', 'users'])
		return { list, scope: { list, as } }
	}
	function set(kind: Kind, around: readonly Around[], left: number): Written {
		if (left <= 0 || random.chance(20))
			return leaf(kind, around)
		const deeper = (): Written => set(kind, around, left - 1)
		switch (random.int(7)) {
			case 0:
			case 1: return { op: 'union', args: [deeper(), deeper()] }
			case 2: return { op: 'intersect', args: [deeper(), deeper()] }
			case 3: return { op: 'difference', args: [deeper(), deeper()] }
			case 4: return { op: 'if', condition: condition(around, left - 1), then: deeper(), else: deeper() }
			case 5: return { op: 'coalesce', args: [deeper(), deeper()] }
			default: {
				const { list, scope } = over(around)
				return { op: 'unionOver', list, as: scope.as, of: set(kind, [...around, scope], left - 1) }
			}
		}
	}
	function value(kind: Kind, around: readonly Around[]): Written {
		return random.pick<Written>(kind === 'text'
			? [{ noun: 'word' }, { noun: 'maybe' }, { literal: { type: 'text', value: random.pick(texts) } }, ...of(around, 'orders', ['name'])]
			: kind === 'integer'
				? [{ noun: 'n' }, { literal: { type: 'integer', value: random.pick(integers) } }, { noun: 'box', follow: ['size'] }]
				: [{ literal: { type: inner ? 'integer' : 'text', value: random.pick(ids) } }, ...of(around, 'orders', ['by']), ...of(around, 'users', ['id'], ['boss'])])
	}
	const size = (around: readonly Around[], left: number): Written => random.chance(30) ? { noun: 'n' } : { op: 'count', arg: set(random.pick(kinds), around, left) }
	function record(around: readonly Around[], left: number): Written {
		if (random.chance(30))
			return { noun: 'box' }
		if (known.record.length > 0 && random.chance(30))
			return { formula: random.pick(known.record) }
		if (left > 0 && random.chance(30))
			return random.chance(50) ? { op: 'coalesce', args: [{ noun: 'box' }, record(around, left - 1)] } : { op: 'if', condition: condition(around, left - 1), then: record(around, left - 1), else: record(around, left - 1) }
		return { record: {
			...(inner ? { kind: random.pick<Written>([{ noun: 'box', follow: ['kind'] }, { literal: { type: 'enum', value: 'x' } }]) } : {}),
			labels: set('text', around, left),
			...(random.chance(70) ? { codes: random.chance(20) ? { absent: true } : set('integer', around, left) } : {}),
			size: { noun: 'n' },
		} }
	}
	function condition(around: readonly Around[], left: number): Written {
		const kind = random.pick(kinds)
		if (left > 0 && random.chance(25))
			return random.chance(50) ? { op: random.pick(['all', 'any']), args: [condition(around, left - 1), condition(around, left - 1)] } : { op: 'not', args: [condition(around, left - 1)] }
		switch (random.int(9)) {
			case 0:
			case 1: return { op: 'contains', args: [set(kind, around, left), value(kind, around)] }
			case 2:
			case 3: return { op: 'subset', args: [set(kind, around, left), set(kind, around, left)] }
			case 4: return { op: 'isEmpty', args: [set(kind, around, left)] }
			case 5: return { op: random.pick(['gt', 'gte', 'lt', 'lte']), args: [size(around, left), size(around, left)] }
			case 6: {
				const { list, scope } = over(around)
				return { op: random.pick(['forall', 'exists']), list, as: scope.as, holds: condition([...around, scope], left - 1) }
			}
			case 7: return { op: 'isPresent', args: [random.chance(70) ? set(kind, around, left) : record(around, left)] }
			default: return left > 0 ? { op: random.pick(['eq', 'neq']), args: [record(around, left - 1), record(around, left - 1)] } : { op: 'eq', args: [{ noun: 'flag' }, { literal: { type: 'boolean', value: random.chance(50) } }] }
		}
	}

	const elements = { text: { type: 'text' }, integer: { type: 'integer' }, user: { type: 'ref', list: 'users' } }
	for (let index = 0; index < 4; index++) {
		const name = `f${index}`
		const kind = random.pick([...kinds, 'record', 'size'] as const)
		if (kind === 'size') {
			formulas[name] = { type: { type: 'integer' }, expression: { op: 'add', args: [size([], depth), size([], depth)] } }
			continue
		}
		const bounded = random.chance(25) ? { max: '1' } : {}
		if (kind === 'record') {
			const type = { type: 'record', ...(random.chance(50) ? { optional: true } : {}), fields: {
				...(inner ? { kind: { type: 'enum', values: ['x', 'y'] } } : {}),
				labels: setOf({ type: 'text' }, { optional: true }),
				codes: setOf({ type: 'integer', ...bounded }, { optional: true, ...(random.chance(20) ? { maxItems: 1 } : {}) }),
				size: { type: 'integer' },
			} }
			formulas[name] = { type, expression: record([], depth) }
		}
		else {
			formulas[name] = { type: setOf({ ...elements[kind], ...(kind === 'integer' ? bounded : {}) }, { ...(random.chance(20) ? { maxItems: 1 + random.int(2) } : {}), ...(random.chance(40) ? { optional: true } : {}) }), expression: set(kind, [], depth) }
		}
		known[kind].push(name)
	}
	for (let index = 0; index < 3; index++)
		predicates[`p${index}`] = { predicate: condition([], depth) }

	const map = (): Written => ({ op: 'map', as: 'o', set: {
		name: value('text', [{ list: 'orders', as: 'o' }]),
		...random.pick<Written>([{}, { crew: { absent: true } }, { crew: { field: 'crew', of: 'o' } }]),
	} })
	const changes: Readonly<Record<string, () => Written>> = {
		tags: () => set('text', [], depth - 1),
		more: () => random.chance(20) ? { absent: true } : set('text', [], depth - 1),
		nums: () => set('integer', [], depth - 1),
		team: () => set('user', [], depth - 1),
		box: () => record([], depth - 1),
		word: () => value('text', []),
		orders: map,
	}
	for (let index = 0; index < 2; index++) {
		const targets = [...new Set([random.pick(Object.keys(changes)), random.pick(Object.keys(changes))])]
		const assume = random.chance(50) ? { assume: condition([], depth - 1) } : {}
		const followUp = Object.fromEntries(targets.map(noun => [noun, changes[noun]!()]))
		running = true
		const holds = random.pick<() => Written>([
			() => ({ op: 'subset', args: [set('text', [], depth), set('text', [], depth)] }),
			() => ({ op: 'not', args: [{ predicate: 'p0', run: 'followUp' }] }),
			() => ({ op: 'eq', args: [{ noun: 'box' }, { noun: 'box', run: 'followUp' }] }),
			() => condition([], depth),
		])()
		running = false
		properties[`q${index}`] = { ...assume, followUp, holds }
	}
	return { nouns: nounsOf(setting), formulas, predicates, properties }
}
