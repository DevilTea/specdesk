// `collect`（補格式組 2c-1）和一個獨立的求值器對照：它直接在作者寫的定義和 JSON 的陣列上算，不經過型別檢查、展開和編碼。運算式由種子決定，同樣的種子一定得到同樣的定義和輸入。
import type { ExpressionDefinition, ExpressionInputs, ExpressionOutputValue } from './types'
import { describe, expect, it, vi } from 'vitest'
import { allOf, conjunction, negate, satisfiableWith } from '../core/linear-integer'
import { proveWithinSize } from './bounded-proof'
import { getCompiled } from './definition'
import { assessExpressionMutants, defineExpression, evaluateExpression, evaluateExpressionProperty, generateExpressionMutants, proveExpression, sampleExpression } from './index'
import { encodeExpression } from './linear'
import { rangesOf } from './ranges'
import { coreOf, lowerInputs } from './record-map'
import { generator } from './samples'

type Json = string | boolean | null | { readonly [key: string]: Json } | readonly Json[]
type Row = Readonly<Record<string, Json>>
/** 求不出值；`code` 是原因。 */
class Failed extends Error {
	constructor(readonly code: string) {
		super(code)
	}
}
/** 讀得到的一筆：它的代號、第幾個，和外面的那一筆。 */
interface Scope { readonly row: Row, readonly at: number, readonly list: string, readonly as?: string, readonly outer?: Scope }

// 隨機比對算得多，CI 的機器上會超過預設的 5 秒；這裡量的是對不對，不是快不快。
vi.setConfig({ testTimeout: 30_000 })

type Written = any

const FIRST_REASON = ['VALUE_ABSENT', 'DIVISION_BY_ZERO', 'RESULT_OUT_OF_RANGE', 'ORDER_TIED']
/** 每一筆都算，求不出值的理由取排在最前面的那一種。 */
function every<T, R>(items: readonly T[], one: (item: T) => R): readonly R[] {
	const failures: string[] = []
	const results = items.map((item) => {
		try {
			return [one(item)]
		}
		catch (error) {
			failures.push((error as Failed).code)
			return []
		}
	})
	if (failures.length > 0)
		throw new Failed(failures.sort((a, b) => FIRST_REASON.indexOf(a) - FIRST_REASON.indexOf(b))[0]!)
	return results.flat() as readonly R[]
}

const isNumber = (value: unknown): value is string => typeof value === 'string' && /^-?\d+$/.test(value)
/** 內容相同：清單不管順序，沒有值的欄位和 null 相同。 */
function shown(value: Json | undefined): string {
	if (value === undefined || value === null)
		return 'null'
	if (Array.isArray(value)) {
		return `[${value.map(shown)
			.sort()
			.join()}]`
	}
	if (typeof value !== 'object')
		return JSON.stringify(value)
	const fields = value as Row
	return `{${Object.keys(fields)
		.filter(key => fields[key] !== null)
		.sort()
		.map(key => `${key}:${shown(fields[key])}`)
		.join()}}`
}
function ordering(a: Json, b: Json): number {
	if (isNumber(a) && isNumber(b))
		return Number(a) - Number(b)
	return (a as string) < (b as string) ? -1 : a === b ? 0 : 1
}

/** 獨立的求值器。 */
class Reference {
	constructor(private readonly definition: Written, private readonly inputs: Written) {}

	private at(scope: Scope | undefined, of?: string): Scope {
		return of === undefined || scope!.as === of ? scope! : this.at(scope!.outer, of)
	}

	/** 往 `record` 裡面讀；經過的 `record` 沒有值時求不出值。 */
	private read(value: Json | undefined, steps: readonly string[]): Json {
		return steps.reduce<Json>((current, step) => {
			if (current === null)
				throw new Failed('VALUE_ABSENT')
			return (current as Row)[step] ?? null
		}, value ?? null)
	}

	/** 欄位的值；沿 ref 讀時換成對方的那一筆，經過的 ref 沒有值時求不出值。 */
	private field(node: Written, scope: Scope | undefined): Json {
		const item = this.at(scope, node.of)
		let type = this.definition.nouns[item.list]?.type.fields?.[node.field]
		let value = item.row[node.field] ?? null
		for (const step of node.follow ?? []) {
			if (type?.type !== 'ref') {
				value = this.read(value, [step])
				type = type?.fields?.[step]
				continue
			}
			if (value === null)
				throw new Failed('VALUE_ABSENT')
			const target = this.definition.nouns[type.list].type
			value = this.inputs[type.list].find((row: Row) => row[target.identity] === value)[step] ?? null
			type = target.fields[step]
		}
		return value
	}

	private items(node: Written, scope: Scope | undefined): readonly Scope[] {
		const { list } = node
		const [rows, name] = typeof list === 'string'
			? [this.inputs[list], list]
			: 'noun' in list ? [this.read(this.inputs[list.noun], list.follow), ''] : [this.field(list, scope), '']
		// 沒有給的清單讀不了（D498 (3)）。
		if (!rows)
			throw new Failed('VALUE_ABSENT')
		return (rows as readonly Row[]).map((row, at) => ({ row, at, list: name, ...(node.as ? { as: node.as } : {}), ...(scope ? { outer: scope } : {}) }))
	}

	/** 這份清單有沒有宣告順序。 */
	private isOrdered(list: Written, scope: Scope | undefined): boolean {
		const types = (type: Written, steps: readonly string[]): Written => steps.reduce((current, step) => current.fields[step], type)
		if (typeof list === 'string')
			return this.definition.nouns[list].type.ordered === true
		if ('noun' in list)
			return types(this.definition.nouns[list.noun].type, list.follow).ordered === true
		return this.definition.nouns[this.at(scope, list.of).list].type.fields[list.field].ordered === true
	}

	needed(node: Written, scope?: Scope): Exclude<Json, null> {
		const value = this.value(node, scope)
		if (value === null)
			throw new Failed('VALUE_ABSENT')
		return value
	}

	value(node: Written, scope?: Scope): Json {
		if (node.absent)
			return null
		if ('literal' in node)
			return node.literal.value
		if ('noun' in node)
			return this.read(this.inputs[node.noun], node.follow ?? [])
		if ('formula' in node) {
			const value = this.value(this.definition.formulas[node.formula].expression)
			return node.follow ? this.read(value, node.follow) : value
		}
		if ('field' in node)
			return this.field(node, scope)
		if ('position' in node)
			return String(this.at(scope, node.position).at + 1)
		if ('record' in node) {
			return Object.fromEntries(Object.entries(node.record)
				.map(([key, field]) => [key, this.value(field, scope)]))
		}
		switch (node.op) {
			case 'add':
				return String(node.args.reduce((sum: number, arg: Written) => sum + Number(this.needed(arg, scope)), 0))
			case 'if':
				return this.value(this.holds(node.condition, scope) ? node.then : node.else, scope)
			case 'coalesce':
				for (const arg of node.args) {
					const value = this.value(arg, scope)
					if (value !== null)
						return value
				}
				return null
			case 'count':
				return String(every(this.items(node, scope), item => !node.where || this.holds(node.where, item))
					.filter(Boolean).length)
			case 'sum':
				return String(every(this.items(node, scope), item => node.where && !this.holds(node.where, item) ? 0 : Number(this.needed(node.of, item)))
					.reduce((a, b) => a + b, 0))
			case 'collect':
				return this.collect(node, scope)
			default:
				throw new Error(`Not covered: ${JSON.stringify(node)}`)
		}
	}

	private collect(node: Written, scope: Scope | undefined): Json {
		const items = this.items(node, scope)
		const matches = every(items, item => !node.where || this.holds(node.where, item))
		const keys = node.orderBy ?? []
		const kept = every(items.filter((_, index) => matches[index]), item => ({ item, by: keys.map((key: Written) => this.needed(key.by, item)) as Json[] }))
		/** a 排在 b 前面。 */
		const before = (a: readonly Json[], b: readonly Json[]): boolean => {
			const level = keys.findIndex((_: Written, index: number) => ordering(a[index]!, b[index]!) !== 0)
			return level >= 0 && (ordering(a[level]!, b[level]!) < 0) === (keys[level].direction !== 'desc')
		}
		const best = kept.filter(({ by }) => !kept.some(other => before(other.by, by)))
		const first = this.isOrdered(node.list, scope) ? best.slice(0, 1) : best
		const results = every(first, ({ item }) => node.of === undefined ? item.row : this.value(node.of, item))
		if (new Set(results.map(shown)).size > 1)
			throw new Failed('ORDER_TIED')
		return results[0] ?? null
	}

	holds(node: Written, scope?: Scope): boolean {
		if ('predicate' in node)
			return this.holds(this.definition.predicates[node.predicate].predicate)
		const { op, args } = node
		switch (op) {
			case 'all':
				return args.every((arg: Written) => this.holds(arg, scope))
			case 'any':
				return args.some((arg: Written) => this.holds(arg, scope))
			case 'not':
				return !this.holds(args[0], scope)
			case 'isPresent':
				return this.value(args[0], scope) !== null
			case 'exists':
				return every(this.items(node, scope), item => this.holds(node.holds, item))
					.includes(true)
			case 'forall':
				return !every(this.items(node, scope), item => this.holds(node.holds, item))
					.includes(false)
			default: {
				const [a, b] = [this.needed(args[0], scope), this.needed(args[1], scope)]
				if (op === 'eq' || op === 'neq')
					return (shown(a) === shown(b)) === (op === 'eq')
				const found = ordering(a, b)
				return op === 'lt' ? found < 0 : op === 'lte' ? found <= 0 : op === 'gt' ? found > 0 : found >= 0
			}
		}
	}
}
/** 值或求不出值的理由，寫成可以比的字串。 */
function expectedOf(definition: Written, inputs: Written, kind: 'formulas' | 'predicates' | 'properties', name: string): string {
	try {
		const reference = new Reference(definition, inputs)
		if (kind === 'properties') {
			return !reference.holds({ predicate: 'q' }) || new Reference(definition, changed(inputs))
				.holds({ predicate: 'q' })
				? 'holds'
				: 'violated'
		}
		return kind === 'predicates' ? String(reference.holds({ predicate: name })) : shown(reference.value({ formula: name }))
	}
	catch (error) {
		if (!(error instanceof Failed))
			throw error
		return error.code
	}
}
function plain(value: ExpressionOutputValue): Json {
	if (value.type === 'absent')
		return null
	if (value.type === 'record') {
		return Object.fromEntries(Object.entries(value.fields)
			.map(([key, field]) => [key, plain(field as ExpressionOutputValue)]))
	}
	return (value.type === 'list' ? value.items.map(item => plain(item as ExpressionOutputValue)) : value.type === 'set' ? value.values : value.value) as Json
}

// ── 隨機的定義 ──────────────────────────────────────────────

const digit = { type: 'integer', min: '0', max: '2' }
const NOUNS = {
	x: { type: digit },
	people: { type: { type: 'list', maxItems: 3, identity: 'id', fields: {
		id: { type: 'integer', min: '0', max: '3' },
		p: digit,
		t: { ...digit, optional: true },
		name: { type: 'text', maxLength: 2 },
		ok: { type: 'boolean' },
		team: { type: 'ref', list: 'teams', optional: true },
	} } },
	teams: { type: { type: 'list', maxItems: 2, identity: 'code', fields: { code: digit, w: digit } } },
	steps: { type: { type: 'list', maxItems: 3, ordered: true, fields: { p: digit, t: { ...digit, optional: true }, name: { type: 'text', maxLength: 2 }, ok: { type: 'boolean' }, info: { type: 'record', optional: true, fields: { n: digit } } } } },
	order: { type: { type: 'record', fields: { lines: { type: 'list', maxItems: 2, optional: true, fields: { p: digit, t: { ...digit, optional: true }, name: { type: 'text', maxLength: 2 }, ok: { type: 'boolean' } } } } } },
	groups: { type: { type: 'list', maxItems: 2, fields: { p: digit, members: { type: 'list', maxItems: 2, fields: { p: digit, t: { ...digit, optional: true }, name: { type: 'text', maxLength: 2 }, ok: { type: 'boolean' } } } } } },
}
/** 同樣的名詞，清單都有宣告順序（ref 指到的 `teams` 和外層的 `groups` 除外）：最上層的、有識別欄位的、`record` 裡的和一筆裡面的。 */
const ORDERED = { ...NOUNS, people: ordered(NOUNS.people), order: { type: { ...NOUNS.order.type, fields: { lines: { ...NOUNS.order.type.fields.lines, ordered: true } } } }, groups: { type: { ...NOUNS.groups.type, fields: { ...NOUNS.groups.type.fields, members: { ...NOUNS.groups.type.fields.members, ordered: true } } } } }
function ordered(noun: { readonly type: object }): object {
	return { type: { ...noun.type, ordered: true } }
}
type Random = ReturnType<typeof generator>
const int = (value: number): Written => ({ literal: { type: 'integer', value: String(value) } })
const text = (value: string): Written => ({ literal: { type: 'text', value } })

/** 隨機的一個 `collect` 和 `of` 的型別；`outer` 是外面那一筆的代號（讀它的 `p`）。 */
function randomCollect(random: Random, outer?: string): { readonly node: Written, readonly type: 'number' | 'text' | 'record' } {
	const pick = <T>(...items: readonly T[]): T => items[random.int(items.length)]!
	const list = pick<Written>('people', 'people', 'steps', { noun: 'order', follow: ['lines'] }, ...(outer === 'g' ? [{ field: 'members', of: 'g' }, { field: 'members', of: 'g' }] : []))
	const as = 'i'
	const f = (field: string, follow?: string[]): Written => ({ field, of: as, ...(follow ? { follow } : {}) })
	const number = (): Written => pick(
		f('p'),
		f('p'),
		f('t'),
		{ op: 'coalesce', args: [f('t'), int(1)] },
		{ op: 'if', condition: { op: 'eq', args: [f('ok'), { literal: { type: 'boolean', value: true } }] }, then: f('p'), else: int(1) },
		{ op: 'add', args: [f('p'), outer ? { field: 'p', of: outer } : { noun: 'x' }] },
		...(list === 'people' ? [f('id'), f('team', ['w'])] : []),
		...(list === 'steps' ? [{ position: as }, f('info', ['n'])] : []),
	)
	const where = pick<Written>(
		undefined,
		undefined,
		{ op: 'eq', args: [f('ok'), { literal: { type: 'boolean', value: true } }] },
		{ op: 'gte', args: [f('p'), outer ? { field: 'p', of: outer } : { noun: 'x' }] },
		{ op: 'isPresent', args: [f('t')] },
		{ op: 'lt', args: [f('t'), int(2)] },
		{ op: 'exists', list: 'steps', as: 's', holds: { op: 'eq', args: [{ field: 'p', of: 's' }, f('p')] } },
		{ op: 'forall', list: 'teams', as: 's', holds: { op: 'neq', args: [{ field: 'w', of: 's' }, f('p')] } },
	)
	const levels = random.int(list === 'steps' ? 3 : 2) + (list === 'steps' ? 0 : 1)
	const orderBy = Array.from({ length: levels }, () => ({ by: random.int(4) === 0 ? f('name') : number(), ...pick({}, { direction: 'asc' }, { direction: 'desc' }) }))
	const kind = pick('whole', 'record', 'number', 'number', 'text')
	const of = kind === 'whole' ? {} : { of: kind === 'record' ? { record: { a: number(), b: f('name') } } : kind === 'number' ? number() : f('name') }
	return { type: kind === 'number' || kind === 'text' ? kind : 'record', node: { op: 'collect', list, as, first: true, ...(where ? { where } : {}), ...(levels > 0 ? { orderBy } : {}), ...of } }
}

const WHOLE = { type: 'record', optional: true, fields: { p: digit, t: { ...digit, optional: true }, name: { type: 'text' }, ok: { type: 'boolean' } } }
const STEP = { ...WHOLE, fields: { ...WHOLE.fields, info: { type: 'record', optional: true, fields: { n: { type: 'integer' } } } } }
const PERSON = { ...WHOLE, fields: { ...WHOLE.fields, id: { type: 'integer' }, team: { type: 'integer', optional: true } } }
const same = (value: Written): Written => ({ op: 'eq', args: [value, int(2)] })
const CHANGE = {
	x: { op: 'if', condition: same({ noun: 'x' }), then: int(0), else: { op: 'add', args: [{ noun: 'x' }, int(1)] } },
	steps: { op: 'map', as: 's', set: { p: { op: 'coalesce', args: [{ field: 't', of: 's' }, int(0)] } } },
	people: { op: 'map', as: 's', set: { p: { op: 'if', condition: same({ field: 'p', of: 's' }), then: { noun: 'x' }, else: int(2) } } },
}
/** 改過的輸入（{@link CHANGE}）。 */
function changed(inputs: Written): Written {
	return {
		...inputs,
		x: String((Number(inputs.x) + 1) % 3),
		steps: inputs.steps?.map((row: Row) => ({ ...row, p: row.t ?? '0' })),
		people: inputs.people?.map((row: Row) => ({ ...row, p: row.p === '2' ? inputs.x : '2' })),
	}
}
/** 一個隨機的定義：`f` 是 `collect` 自己（或它的一個欄位），`q` 是把它放在別的運算裡，`e` 是放在別的逐筆運算裡而且讀外面那一筆。 */
function randomDefinition(random: Random, nouns: object): Written {
	const one = randomCollect(random)
	const numberOf = ({ node, type }: ReturnType<typeof randomCollect>): Written | undefined => type === 'number' ? node : undefined
	const number = numberOf(one)
	const type = one.type === 'number' ? { type: 'integer', optional: true } : one.type === 'text' ? { type: 'text', optional: true } : one.node.of ? { type: 'record', optional: true, fields: { a: { type: 'integer', optional: true }, b: { type: 'text' } } } : one.node.list === 'people' ? PERSON : one.node.list === 'steps' ? STEP : WHOLE
	const inner = randomCollect(random, 'g')
	const held = inner.type === 'number' ? { op: 'gte', args: [inner.node, { field: 'p', of: 'g' }] } : inner.type === 'text' ? { op: 'neq', args: [inner.node, text('a')] } : { op: 'isPresent', args: [inner.node] }
	const asked = [
		{ op: 'isPresent', args: [{ formula: 'f' }] },
		number ? { op: 'gt', args: [number, int(1)] } : { op: 'isPresent', args: [one.node] },
		number ? { op: 'eq', args: [{ op: 'coalesce', args: [number, int(1)] }, { noun: 'x' }] } : { op: 'not', args: [{ op: 'isPresent', args: [one.node] }] },
		number ? { op: 'eq', args: [{ op: 'if', condition: { op: 'isPresent', args: [number] }, then: number, else: int(2) }, { noun: 'x' }] } : { op: 'any', args: [{ op: 'eq', args: [{ noun: 'x' }, int(0)] }, { op: 'isPresent', args: [one.node] }] },
	]
	return {
		nouns,
		formulas: { f: { type, expression: one.node } },
		// 改了 `x`、`steps`、`people` 之後，`q` 成立的還是成立。
		properties: { kept: { followUp: CHANGE, holds: { op: 'any', args: [{ op: 'not', args: [{ predicate: 'q' }] }, { predicate: 'q', run: 'followUp' }] } } },
		// 文字都寫成字面值，編碼裡每個文字的先後才是固定的。
		predicates: { names: { predicate: { op: 'any', args: ['', 'b'].map(value => ({ op: 'eq', args: [text(value), text('a')] })) } }, q: { predicate: asked[random.int(asked.length)] }, e: { predicate: { op: random.int(2) === 0 ? 'exists' : 'forall', list: 'groups', as: 'g', holds: held } } },
	}
}

/** 隨機的一組合法輸入：值很少，常常並列。 */
function randomInputs(random: Random, nouns: object): Written {
	const number = (): string => String(random.int(3))
	const maybe = <T>(value: T): T | undefined => random.int(3) === 0 ? undefined : value
	const strip = (row: object): object => Object.fromEntries(Object.entries(row)
		.filter(([, value]) => value !== undefined))
	const line = (): object => strip({ p: number(), t: maybe(number()), name: ['a', 'b', ''][random.int(3)], ok: random.int(2) === 0 })
	const many = <T>(most: number, one: (index: number) => T): T[] => Array.from({ length: random.int(most + 1) }, (_, index) => one(index))
	const teams = many(2, index => ({ code: String(index), w: number() }))
	const start = random.int(2)
	// 有宣告順序時，識別值不照大小排。
	const last = nouns === ORDERED ? random.int(3) : undefined
	return {
		x: number(),
		teams,
		people: many(3, index => ({ ...line(), id: String(start + (last === undefined ? index : (index + last) % 3)), ...(teams.length > 0 && random.int(2) === 0 ? { team: String(random.int(teams.length)) } : {}) })),
		steps: many(3, () => strip({ ...line(), info: maybe({ n: number() }) })),
		order: strip({ lines: maybe(many(2, line)) }),
		groups: many(2, () => ({ p: number(), members: many(2, line) })),
	}
}

function defined(definition: Written): ReturnType<typeof defineExpression> & { valid: true } {
	const result = defineExpression(definition as ExpressionDefinition)
	if (!result.valid)
		throw new Error(`${JSON.stringify(result.diagnostics)}\n${JSON.stringify(definition)}`)
	return result
}
const asked = [['formulas', 'f'], ['predicates', 'q'], ['predicates', 'e']] as const
/** 求值器的結果和獨立的求值器比；回傳每一種結果各看到幾次。 */
function compareEvaluation(seed: string, definitions: number, samples: number, nouns: object = NOUNS): ReadonlyMap<string, number> {
	const random = generator(seed)
	const seen = new Map<string, number>()
	for (let index = 0; index < definitions; index++) {
		const definition = randomDefinition(random, nouns)
		const handle = defined(definition).data
		for (let sample = 0; sample < samples; sample++) {
			const inputs = randomInputs(random, nouns)
			const property = evaluateExpressionProperty(handle, 'kept', inputs)
			const outcome = !property.success ? 'invalid' : property.outcome === 'failed' ? property.diagnostic.code : property.outcome
			if (outcome !== expectedOf(definition, inputs, 'properties', 'kept'))
				throw new Error(`kept is ${outcome}, expected ${expectedOf(definition, inputs, 'properties', 'kept')}\n${JSON.stringify(definition)}\n${JSON.stringify(inputs)}`)
			seen.set(outcome, (seen.get(outcome) ?? 0) + 1)
			const result = evaluateExpression(handle, inputs)
			if (!result.success)
				throw new Error(JSON.stringify(result.diagnostics))
			for (const [kind, name] of asked) {
				const item = result[kind][name]!
				const got = item.status !== 'value' ? item.diagnostic.code : typeof item.value === 'boolean' ? String(item.value) : shown(plain(item.value))
				const expected = expectedOf(definition, inputs, kind, name)
				if (got !== expected)
					throw new Error(`${name} is ${got}, expected ${expected}\n${JSON.stringify(definition[kind][name])}\n${JSON.stringify(inputs)}`)
				const label = item.status !== 'value' ? got : typeof item.value === 'boolean' ? got : got === 'null' ? 'absent' : 'value'
				seen.set(label, (seen.get(label) ?? 0) + 1)
			}
		}
	}
	return seen
}

/** 證明用的編碼和獨立的求值器比：輸入固定時，只能是求值器說的那一種結果。 */
function compareEncoding(seed: string, definitions: number, samples: number, nouns: object = NOUNS): ReadonlyMap<string, number> {
	const random = generator(seed)
	const seen = new Map<string, number>()
	const limits = { nodes: 40_000, cases: 20_000, work: 20_000_000 }
	for (let index = 0; index < definitions; index++) {
		const definition = randomDefinition(random, nouns)
		const handle = defined(definition).data
		const written = getCompiled(handle)!
		const { compiled } = coreOf(handle, written)
		for (const name of ['q', 'e'] as const) {
			const encoding = encodeExpression(compiled, rangesOf(compiled, 'raw'), { formulas: [], predicates: [name, 'names'] }, { maxVariables: 4_000, maxSize: 400_000 })
			const { truth, ok } = encoding.predicates.get(name)!
			const base = conjunction(encoding.constraints)
			for (let sample = 0; sample < samples; sample++) {
				const inputs = randomInputs(random, nouns)
				const expected = expectedOf(definition, inputs, 'predicates', name)
				const as = expected === 'true' ? allOf(ok, truth) : expected === 'false' ? allOf(ok, negate(truth)) : negate(ok)
				const known = encoding.known(compiled === written ? inputs : (lowerInputs(written, inputs, written.dependencies.predicates[name]!.transitiveNouns) as { inputs: ExpressionInputs }).inputs)
				const [agrees, differs] = [as, negate(as)].map(formula => satisfiableWith(encoding.variables, allOf(base, formula), known, { ...limits }))
				// 用完預算的不下結論。
				if (agrees === 'unknown' || differs === 'unknown') {
					seen.set('unknown', (seen.get('unknown') ?? 0) + 1)
					continue
				}
				if (agrees !== 'sat' || differs !== 'unsat')
					throw new Error(`${name} should be ${expected}, found ${agrees}/${differs}\n${JSON.stringify(definition.predicates[name])}\n${JSON.stringify(definition.formulas)}\n${JSON.stringify(inputs)}`)
				seen.set(expected, (seen.get(expected) ?? 0) + 1)
			}
		}
	}
	return seen
}

type Claim = Parameters<typeof proveExpression>[1]
/** 問自己的（`own`）主張在這組輸入上一定錯了：求值停在它自己裡面，原因就是問的那一種。停在它引用的地方時不知道。 */
function brokenBySelf(handle: ReturnType<typeof defined>['data'], { kind, formula, predicate }: Written, inputs: Written): boolean {
	const result = evaluateExpression(handle, inputs, { formulas: formula ? [formula] : [], predicates: predicate ? [predicate] : [] })
	const item = result.success && (formula ? result.formulas[formula]! : result.predicates[predicate]!)
	return item && item.status === 'failed' && item.diagnostic.path[1] === (formula ?? predicate) && item.diagnostic.code === (kind === 'settled' ? 'ORDER_TIED' : 'VALUE_ABSENT')
}
/** 主張在這組輸入上錯了。 */
function broken(definition: Written, claim: Exclude<Claim, string>, inputs: Written): boolean {
	const target = claim as Written
	const [kind, name] = target.property !== undefined ? ['properties', target.property] as const : target.formula === undefined ? ['predicates', target.predicate] as const : ['formulas', target.formula] as const
	const found = expectedOf(definition, inputs, kind, name)
	// 反例照原本的定義求值時，可能停在引用的那一個，原因也可能不同。
	if (target.own)
		return FIRST_REASON.includes(found)
	switch (claim.kind) {
		case 'always':
			return found === 'false'
		case 'never':
			return found === 'true'
		case 'settled':
			return found === 'ORDER_TIED'
		case 'given':
			return found === 'VALUE_ABSENT'
		case 'property':
			return found === 'violated'
		default:
			return FIRST_REASON.includes(found)
	}
}
/** 證明、抽樣和限定大小的結論和獨立的求值器比：反例要真的是反例，證明了的在隨機的輸入上不能有反例。 */
function compareClaims(seed: string, definitions: number, samples: number, nouns: object = NOUNS): ReadonlyMap<string, number> {
	const random = generator(seed)
	const seen = new Map<string, number>()
	const limits = { maxCases: 200, maxWork: 200_000 }
	for (let index = 0; index < definitions; index++) {
		const definition = randomDefinition(random, nouns)
		const handle = defined(definition).data
		const claims: readonly Exclude<Claim, string>[] = [
			{ kind: 'settled', formula: 'f' },
			{ kind: 'settled', predicate: 'q' },
			{ kind: 'settled', predicate: 'e' },
			{ kind: 'given', predicate: 'e' },
			{ kind: 'defined', predicate: 'q' },
			{ kind: 'always', predicate: 'q' },
			{ kind: 'never', predicate: 'q' },
			{ kind: 'always', predicate: 'e' },
			{ kind: 'property', property: 'kept' },
			{ kind: 'settled', property: 'kept' },
			{ kind: 'settled', predicate: 'q', own: true },
			{ kind: 'given', predicate: 'q', own: true },
			{ kind: 'settled', formula: 'f', own: true },
		]
		const inputs = Array.from({ length: samples }, () => randomInputs(random, nouns))
		// 限定大小看的是展開之後的定義（checkExpression 也是這樣呼叫它）。
		const core = coreOf(handle, getCompiled(handle)!)
		const withinSize = (claim: Written): ReturnType<typeof proveWithinSize> => {
			const result = proveWithinSize(core.handle, claim.formula === undefined ? claim : { ...claim, formula: core.whole('formulas', claim.formula), ...(claim.own ? { own: core.parts('formulas', claim.formula) } : {}) }, { limits })
			return result.status === 'counterexample' ? { ...result, inputs: core.inputs(result.inputs) } : result
		}
		for (const claim of claims) {
			const proof = proveExpression(handle, claim, { limits })
			const sampled = sampleExpression(handle, claim, { samples: 40 })
			const bounded = proof.status === 'incomplete' ? withinSize(claim) : undefined
			for (const [method, result] of [['proof', proof], ['sample', sampled], ['bounded', bounded]] as const) {
				if (!result)
					continue
				const label = `${method} ${result.status}`
				seen.set(label, (seen.get(label) ?? 0) + 1)
				const size = result.status === 'bounded' ? result.bounded.size : Number.POSITIVE_INFINITY
				const small = (value: unknown): boolean => typeof value !== 'object' || value === null || ((!Array.isArray(value) || value.length <= size) && Object.values(value)
					.every(small))
				const wrong = result.status === 'counterexample'
					? broken(definition, claim, { ...inputs[0], ...result.inputs }) ? undefined : result.inputs
					: result.status === 'proved' || result.status === 'bounded' ? inputs.find(item => small(item) && ((claim as Written).own ? brokenBySelf(handle, claim, item) : broken(definition, claim, item))) : undefined
				if (wrong)
					throw new Error(`${label} is wrong about ${JSON.stringify(claim)}\n${JSON.stringify(definition.predicates)}\n${JSON.stringify(definition.formulas)}\n${JSON.stringify(wrong)}`)
				if (result.status === 'proved' && sampled.status === 'counterexample')
					throw new Error(`Proof and sampling disagree about ${JSON.stringify(claim)}\n${JSON.stringify(definition)}`)
			}
		}
	}
	return seen
}

/** mutant 的判斷和獨立的求值器比：「等價」的在隨機的輸入上分不出來，見證真的分得出來。 */
function compareMutants(seed: string, definitions: number, samples: number, nouns: object = NOUNS): ReadonlyMap<string, number> {
	const random = generator(seed)
	const seen = new Map<string, number>()
	for (let index = 0; index < definitions; index++) {
		const definition = randomDefinition(random, nouns)
		const handle = defined(definition).data
		const result = assessExpressionMutants(handle, [], { within: { formulas: ['f'], predicates: ['e'] }, limit: 12, samples: 40, limits: { maxCases: 100, maxWork: 100_000 } })
		if (!result.success)
			throw new Error(JSON.stringify(result.diagnostics))
		const mutants = generateExpressionMutants(handle, { within: { formulas: ['f'], predicates: ['e'] }, limit: 12 }) as { mutants: readonly { definition: Written }[] }
		const inputs = Array.from({ length: samples }, () => randomInputs(random, nouns))
		for (const [at, verdict] of result.results.entries()) {
			const label = `${verdict.mutant.change} ${verdict.verdict}`
			seen.set(label, (seen.get(label) ?? 0) + 1)
			const [kind, name] = verdict.mutant.path as ['formulas' | 'predicates', string]
			const differs = (item: Written): boolean => {
				const before = expectedOf(definition, item, kind, name)
				return !FIRST_REASON.includes(before) && before !== expectedOf(mutants.mutants[at]!.definition, item, kind, name)
			}
			const wrong = verdict.verdict === 'survived'
				? differs({ ...inputs[0], ...verdict.witness.inputs }) ? undefined : verdict.witness.inputs
				: verdict.verdict === 'equivalent' ? inputs.find(differs) : undefined
			if (wrong)
				throw new Error(`${label} is wrong: ${JSON.stringify(verdict.mutant)}\n${JSON.stringify(definition[kind][name])}\n${JSON.stringify(wrong)}`)
		}
	}
	return seen
}

describe('collect and an evaluator that only knows the written definition', () => {
	it('evaluates to the same values, for the same reasons when there is none', () => {
		const seen = compareEvaluation('evaluation', 100, 20)
		for (const outcome of ['value', 'absent', 'true', 'false', 'holds', 'violated', 'VALUE_ABSENT', 'ORDER_TIED']) {
			expect(seen.get(outcome), outcome)
				.toBeGreaterThan(50)
		}
	})

	it('is encoded for proofs as what it evaluates to', () => {
		const seen = compareEncoding('encoding', 40, 4)
		for (const outcome of ['true', 'false', 'VALUE_ABSENT', 'ORDER_TIED']) {
			expect(seen.get(outcome), outcome)
				.toBeGreaterThan(5)
		}
		expect(seen.get('unknown') ?? 0)
			.toBeLessThan(5)
	})

	it('is not wrong in what it proves, finds and has checked up to a size', () => {
		const seen = compareClaims('claims', 12, 40)
		for (const outcome of ['proof proved', 'proof counterexample', 'sample counterexample', 'bounded bounded']) {
			expect(seen.get(outcome), outcome)
				.toBeGreaterThan(0)
		}
	})

	// 平手時照清單原本的順序（D511），所以不會並列。
	it.each([
		['value', () => compareEvaluation('ordered evaluation', 100, 20, ORDERED)],
		['true', () => compareEncoding('ordered encoding', 30, 4, ORDERED)],
		['proof proved', () => compareClaims('ordered claims', 8, 40, ORDERED)],
		['orderKey survived', () => compareMutants('ordered mutants', 6, 40, ORDERED)],
	] as const)('never ties on lists with an order, wherever they are: %s', (outcome, compare) => {
		const seen = compare()
		expect(seen.has('ORDER_TIED'))
			.toBe(false)
		expect(seen.get(outcome))
			.toBeGreaterThan(0)
	})

	it('is not wrong about its mutants', () => {
		const seen = compareMutants('mutants', 8, 40)
		for (const change of ['orderKey', 'direction', 'where']) {
			expect(seen.get(`${change} survived`), change)
				.toBeGreaterThan(0)
		}
		expect((seen.get('orderKey equivalent') ?? 0) + (seen.get('direction equivalent') ?? 0))
			.toBeGreaterThan(0)
	})
})
