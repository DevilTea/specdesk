// 清單公式（補格式組 2c-2）和一個獨立的求值器對照：它直接在作者寫的定義和 JSON 的陣列上算，不經過型別檢查、展開和編碼。定義由種子決定，同樣的種子一定得到同樣的定義和輸入。
import type { ExpressionDefinition, ExpressionInputs, ExpressionOutputValue } from './types'
import { describe, expect, it, vi } from 'vitest'
import { allOf, conjunction, negate, satisfiableWith } from '../core/linear-integer'
import { proveWithinSize } from './bounded-proof'
import { getCompiled } from './definition'
import { analyzeExpressionBranches, assessExpressionMutants, defineExpression, evaluateExpression, evaluateExpressionProperty, findExpressionBoundaryInputs, generateExpressionMutants, getExpressionComparisons, proveExpression, sampleExpression } from './index'
import { encodeExpression } from './linear'
import { rangesOf } from './ranges'
import { coreOf, lowerInputs } from './record-map'
import { generator } from './samples'

// 隨機比對算得多，CI 的機器上會超過預設的 5 秒；這裡量的是對不對，不是快不快。
vi.setConfig({ testTimeout: 30_000 })

type Written = any
type Row = Readonly<Record<string, Written>>
/** 求不出值；`code` 是原因。 */
class Failed extends Error {
	constructor(readonly code: string) {
		super(code)
	}
}
interface Scope { readonly row: Row, readonly at: number, readonly type: Written, readonly as?: string, readonly outer?: Scope }
/** 一份清單：每一筆和它的型別。 */
interface Items { readonly rows: readonly Row[], readonly type: Written }

const REASONS = ['VALUE_ABSENT', 'DIVISION_BY_ZERO', 'RESULT_OUT_OF_RANGE', 'ORDER_TIED']
/** 每一個都算，求不出值的原因取排在最前面的那一種。 */
function every<T, R>(items: readonly T[], one: (item: T, index: number) => R): readonly R[] {
	const failures: string[] = []
	const results = items.map((item, index) => {
		try {
			return [one(item, index)]
		}
		catch (error) {
			if (!(error instanceof Failed))
				throw error
			failures.push(error.code)
			return []
		}
	})
	if (failures.length > 0)
		throw new Failed(REASONS.find(code => failures.includes(code))!)
	return results.flat() as readonly R[]
}
/** 內容寫成字串：沒有值的欄位和沒有寫相同。 */
function shown(value: Written): string {
	if (value === undefined || value === null)
		return 'null'
	if (typeof value !== 'object')
		return JSON.stringify(value)
	return `{${Object.keys(value)
		.filter(key => value[key] !== null && value[key] !== undefined)
		.sort()
		.map(key => `${key}:${shown(value[key])}`)
		.join()}}`
}
function shownItems({ rows, type }: Items): string {
	const all = rows.map(shown)
	return `[${(type.ordered ? all : all.sort()).join()}]`
}
const isNumber = (value: Written): boolean => typeof value === 'string' && /^-?\d+$/.test(value)
function order(a: Written, b: Written): number {
	return isNumber(a) && isNumber(b) ? Number(a) - Number(b) : a < b ? -1 : a === b ? 0 : 1
}

/** 獨立的求值器。`next` 是第二組輸入的。 */
class Reference {
	constructor(private readonly definition: Written, private readonly inputs: Written, private readonly next?: Reference) {}

	private at(scope: Scope | undefined, of?: string): Scope {
		return of === undefined || scope!.as === of ? scope! : this.at(scope!.outer, of)
	}

	private field(node: Written, scope: Scope | undefined): Written {
		const item = this.at(scope, node.of)
		let type = item.type.fields[node.field]
		let value = item.row[node.field] ?? null
		for (const step of node.follow ?? []) {
			if (value === null)
				throw new Failed('VALUE_ABSENT')
			if (type.type === 'ref') {
				const target = this.definition.nouns[type.list].type
				value = this.inputs[type.list].find((row: Row) => row[target.identity] === value)
				type = target
			}
			value = value[step] ?? null
			type = type.fields[step]
		}
		return value
	}

	private list(source: Written, scope: Scope | undefined): Items {
		if (typeof source === 'string')
			return { rows: this.inputs[source], type: this.definition.nouns[source].type }
		if ('formula' in source)
			return this.formula(source.formula)
		if ('field' in source)
			return { rows: this.field(source, scope), type: this.at(scope, source.of).type.fields[source.field] }
		const [key] = source.follow
		const rows = this.inputs[source.noun][key]
		if (!rows)
			throw new Failed('VALUE_ABSENT')
		return { rows, type: this.definition.nouns[source.noun].type.fields[key] }
	}

	private items(node: Written, scope: Scope | undefined): readonly Scope[] {
		const { rows, type } = this.list(node.list, scope)
		return rows.map((row, at) => ({ row, at, type, ...(node.as ? { as: node.as } : {}), ...(scope ? { outer: scope } : {}) }))
	}

	/** 一個值放不放得進宣告的型別。 */
	private fits(value: Written, type: Written): boolean {
		if (type.type === 'record') {
			return Object.entries(type.fields)
				.every(([key, field]) => (value[key] ?? null) === null || this.fits(value[key], field))
		}
		if (type.type === 'integer')
			return (type.min === undefined || Number(value) >= Number(type.min)) && (type.max === undefined || Number(value) <= Number(type.max))
		return type.type !== 'text' || type.maxLength === undefined || value.length <= type.maxLength
	}

	/** 一份 `collect` 留下來的每一筆，還沒有看放不放得進型別。 */
	private part(type: Written, node: Written): readonly Row[] {
		const source = this.list(node.list, undefined)
		const { sorted, before } = this.arranged(node, undefined)
		const limit = node.limit ? Number(this.needed(node.limit)) : Infinity
		if (limit < 0)
			throw new Failed('RESULT_OUT_OF_RANGE')
		const ties = (a: number, b: number): boolean => !source.type.ordered && !before(sorted[a]!, sorted[b]!) && !before(sorted[b]!, sorted[a]!)
		const size = Math.min(limit, sorted.length)
		const cut = size > 0 && size < sorted.length && ties(size - 1, size)
		const looked = sorted.filter((_, index) => index < size || (cut && ties(size - 1, index)))
		const rows = every(looked, ({ item }) => node.of ? this.value(node.of, item) : item.row)
		const differ = (from: number, to: number): boolean => rows.slice(from, to)
			.some((row, a) => rows.slice(from, to)
				.some((other, b) => ties(from + a, from + b) && shown(row) !== shown(other)))
		if ((cut && differ(looked.findIndex((_, index) => ties(size - 1, index)), looked.length)) || (type.ordered && differ(0, size)))
			throw new Failed('ORDER_TIED')
		return rows.slice(0, size)
	}

	formula(name: string): Items {
		const { type, expression } = this.definition.formulas[name]
		const parts: readonly Written[] = expression.op === 'concat' ? expression.args : [expression]
		const rows = every(parts, part => this.part(type, part))
		const kept = every(rows.flat(), (row: Row) => {
			every(Object.entries(type.fields), ([key, field]: [string, Written]) => {
				if ((row[key] ?? null) === null) {
					if (!field.optional)
						throw new Failed('VALUE_ABSENT')
				}
				else if (!this.fits(row[key], field)) {
					throw new Failed('RESULT_OUT_OF_RANGE')
				}
			})
			return row
		})
		if (kept.length > (type.maxItems ?? Infinity) || (type.identity && new Set(kept.map(row => row[type.identity])).size < kept.length))
			throw new Failed('RESULT_OUT_OF_RANGE')
		return { rows: kept, type }
	}

	needed(node: Written, scope?: Scope): Written {
		const value = this.value(node, scope)
		if (value === null)
			throw new Failed('VALUE_ABSENT')
		return value
	}

	value(node: Written, scope?: Scope): Written {
		if (node.run)
			return this.next!.value({ ...node, run: undefined }, scope)
		if (node.absent)
			return null
		if ('literal' in node)
			return node.literal.value
		if ('noun' in node)
			return this.inputs[node.noun]
		if ('formula' in node)
			return this.value(this.definition.formulas[node.formula].expression)
		if ('field' in node)
			return this.field(node, scope)
		if ('position' in node)
			return String(this.at(scope, node.position).at + 1)
		if ('record' in node) {
			return Object.fromEntries(every(Object.entries(node.record), ([key, field]) => [key, this.value(field, scope)]))
		}
		switch (node.op) {
			case 'add':
				return String(node.args.reduce((sum: number, arg: Written) => sum + Number(this.needed(arg, scope)), 0))
			case 'if':
				return this.value(this.holds(node.condition, scope) ? node.then : node.else, scope)
			case 'coalesce':
				return this.value(node.args[0], scope) ?? this.value(node.args[1], scope)
			case 'count':
				return String(every(this.items(node, scope), item => !node.where || this.holds(node.where, item))
					.filter(Boolean).length)
			case 'sum':
				return String(every(this.items(node, scope), item => node.where && !this.holds(node.where, item) ? 0 : Number(this.needed(node.of, item)))
					.reduce((a, b) => a + b, 0))
			case 'collect': {
				const { sorted, before } = this.arranged(node, scope)
				const first = sorted.filter(each => !before(sorted[0]!, each))
				const results = every(this.list(node.list, scope).type.ordered ? first.slice(0, 1) : first, ({ item }) => node.of ? this.value(node.of, item) : item.row)
				if (new Set(results.map(shown)).size > 1)
					throw new Failed('ORDER_TIED')
				return results[0] ?? null
			}
			default:
				throw new Error(`Not covered: ${JSON.stringify(node)}`)
		}
	}

	/** `where` 成立的每一筆，排好的；平手的照原本的順序。 */
	private arranged(node: Written, scope: Scope | undefined): { readonly sorted: readonly { readonly item: Scope, readonly by: readonly Written[] }[], readonly before: (a: { readonly by: readonly Written[] }, b: { readonly by: readonly Written[] }) => boolean } {
		const items = this.items(node, scope)
		const matches = every(items, item => !node.where || this.holds(node.where, item))
		const keys: readonly Written[] = node.orderBy ?? []
		const kept = every(items.filter((_, index) => matches[index]), item => ({ item, by: keys.map(key => this.needed(key.by, item)) }))
		const before = (a: { readonly by: readonly Written[] }, b: { readonly by: readonly Written[] }): boolean => {
			const level = keys.findIndex((_, index) => order(a.by[index], b.by[index]) !== 0)
			return level >= 0 && (order(a.by[level], b.by[level]) < 0) === (keys[level].direction !== 'desc')
		}
		// 一筆一筆插進去：排在第一個比它後面的前面。
		const sorted: (typeof kept)[number][] = []
		for (const each of kept) {
			const place = sorted.findIndex(other => before(each, other))
			sorted.splice(place < 0 ? sorted.length : place, 0, each)
		}
		return { sorted, before }
	}

	/** `eq`、`neq` 的一邊：清單公式和 list 名詞整份比。 */
	private side(node: Written, scope?: Scope): string {
		if (node.run)
			return this.next!.side({ ...node, run: undefined }, scope)
		if ('formula' in node && this.definition.formulas[node.formula].type.type === 'list')
			return shownItems(this.formula(node.formula))
		return 'noun' in node && this.definition.nouns[node.noun].type.type === 'list' ? shownItems(this.list(node.noun, scope)) : shown(this.needed(node, scope))
	}

	holds(node: Written, scope?: Scope): boolean {
		if (node.run)
			return this.next!.holds({ ...node, run: undefined }, scope)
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
			case 'eq':
			case 'neq':
				return (this.side(args[0], scope) === this.side(args[1], scope)) === (op === 'eq')
			default: {
				const found = order(this.needed(args[0], scope), this.needed(args[1], scope))
				return op === 'lt' ? found < 0 : op === 'lte' ? found <= 0 : op === 'gt' ? found > 0 : found >= 0
			}
		}
	}

	/** 一個公式的結果，寫成可以比的字串。 */
	result(name: string): string {
		return this.definition.formulas[name].type.type === 'list' ? shownItems(this.formula(name)) : shown(this.value({ formula: name }))
	}
}

const digit = { type: 'integer', min: '0', max: '2' }
const FIELDS = { p: digit, t: { ...digit, optional: true }, name: { type: 'text', maxLength: 2 }, ok: { type: 'boolean' } }
const NOUNS: Written = {
	x: { type: { type: 'integer', min: '-1', max: '4' } },
	people: { type: { type: 'list', maxItems: 3, identity: 'id', fields: { id: { type: 'integer', min: '0', max: '3' }, ...FIELDS, team: { type: 'ref', list: 'teams', optional: true } } } },
	teams: { type: { type: 'list', maxItems: 2, identity: 'code', fields: { code: digit, w: digit } } },
	rows: { type: { type: 'list', maxItems: 3, fields: FIELDS } },
	steps: { type: { type: 'list', maxItems: 3, ordered: true, fields: FIELDS } },
	order: { type: { type: 'record', fields: { lines: { type: 'list', maxItems: 3, optional: true, fields: FIELDS } } } },
	groups: { type: { type: 'list', maxItems: 2, fields: { ...FIELDS, members: { type: 'list', maxItems: 2, fields: { p: digit } } } } },
}
interface Random { readonly pick: <T>(items: readonly T[]) => T, readonly chance: (rate: number) => boolean }
function randomOf(seed: string): Random {
	const { int } = generator(seed)
	return { pick: items => items[int(items.length)]!, chance: rate => int(100) < rate * 100 }
}
const int = (value: number): Written => ({ literal: { type: 'integer', value: String(value) } })
const text = (value: string): Written => ({ literal: { type: 'text', value } })
const compare = (op: string, ...args: Written[]): Written => ({ op, args })

/** 一個條件；`read` 讀一筆的欄位。 */
function randomWhere(random: Random, read: (field: string) => Written): Written {
	return random.pick([
		compare('eq', read('ok'), { literal: { type: 'boolean', value: true } }),
		compare('lt', read('p'), int(2)),
		compare('gte', read('p'), { noun: 'x' }),
		{ op: 'isPresent', args: [read('t')] },
		{ op: 'all', args: [{ op: 'isPresent', args: [read('t')] }, compare('neq', read('t'), int(1))] },
		compare('eq', read('name'), text('a')),
		// 沒有值時求不出值。
		...(random.chance(0.3) ? [compare('gt', read('t'), int(0))] : []),
	])
}
interface Picked { readonly formula: Written, readonly ordered: boolean }
/** 一個清單公式：`source` 是讀的清單，`from` 是它的型別。 */
function randomList(random: Random, source: Written, from: Written): Picked {
	const as = random.chance(0.3) ? 'r' : undefined
	const read = (field: string, follow?: readonly string[]): Written => ({ field, ...(as ? { of: as } : {}), ...(follow ? { follow } : {}) })
	const nested = random.chance(0.25) && from.fields.info ? [read('info', ['m'])] : []
	const keys = [read('p'), read('name'), compare('add', read('p'), int(1)), { op: 'coalesce', args: [read('t'), int(1)] }, ...(from.identity ? [read(from.identity), read(from.identity)] : []), ...(from.ordered ? [{ position: as }] : []).filter(() => as !== undefined), ...nested]
	const orderBy = random.chance(0.75) ? Array.from({ length: random.chance(0.3) ? 2 : 1 }, () => ({ by: random.pick(keys), ...(random.chance(0.5) ? { direction: random.pick(['asc', 'desc']) } : {}) })) : undefined
	const arranged = orderBy !== undefined || from.ordered === true
	const ordered = arranged && random.chance(0.4)
	const limit = arranged && random.chance(0.75) ? random.pick([int(0), int(1), int(1), int(2), int(2), int(3), { noun: 'x' }, { op: 'count', list: 'teams' }]) : undefined
	const where = random.chance(0.4) ? randomWhere(random, read) : undefined
	const whole = random.chance(0.25)
	const identity = whole ? from.identity : random.chance(0.25) ? 'k' : undefined
	const maxItems = random.chance(0.4) ? random.pick([1, 2, 3]) : undefined
	const narrow = random.chance(0.15) ? { ...digit, max: '1' } : { type: 'integer', min: '0', max: '9' }
	const fields = whole
		? from.fields
		: { ...(identity ? { k: { type: 'integer' } } : {}), p: narrow, t: { ...digit, optional: true }, name: { type: 'text', ...(random.chance(0.2) ? { maxLength: 1 } : {}) }, ok: { type: 'boolean' }, info: { type: 'record', optional: true, fields: { m: { type: 'integer' } } } }
	const constant = random.chance(0.3)
	const team = !whole && from.fields.team && random.chance(0.5)
		? random.pick([read('team'), read('team'), { op: 'if', condition: compare('eq', read('p'), int(1)), then: read('team'), else: { absent: true } }])
		: undefined
	if (team)
		(fields as Written).team = { type: 'ref', list: 'teams', ...(random.chance(0.5) ? { optional: true } : {}) }
	const of = whole
		? undefined
		: { record: {
				...(identity ? { k: from.identity && random.chance(0.6) ? read(from.identity) : read('p') } : {}),
				p: constant ? int(1) : random.pick([read('p'), read('p'), compare('add', read('p'), int(1)), read('t'), ...(from.fields.members ? [{ op: 'count', list: read('members'), where: compare('lt', { field: 'p', ...(as ? { of: undefined } : {}) }, int(1)) }] : [])]),
				...(random.chance(0.5) ? { t: random.pick([read('t'), { op: 'if', condition: compare('eq', read('p'), int(1)), then: read('t'), else: { absent: true } }]) } : {}),
				...(team ? { team } : {}),
				name: constant ? text('a') : random.pick([read('name'), text('ab')]),
				ok: constant ? { literal: { type: 'boolean', value: true } } : read('ok'),
				...(random.chance(0.4) ? { info: random.pick([{ record: { m: read('p') } }, { op: 'if', condition: compare('eq', read('p'), int(1)), then: { record: { m: int(2) } }, else: { absent: true } }]) } : {}),
			} }
	if (of?.record.p.op === 'count' && as) {
		// 裡面的清單的一筆和外面的都看得到，各自取代號。
		of.record.p = { ...of.record.p, as: 'm', where: compare('lt', { field: 'p', of: 'm' }, int(1)) }
	}
	else if (of?.record.p.op === 'count') {
		of.record.p = read('p')
	}
	return {
		ordered,
		formula: {
			type: { type: 'list', fields, ...(identity ? { identity } : {}), ...(maxItems === undefined ? {} : { maxItems }), ...(ordered ? { ordered: true } : {}) },
			expression: { op: 'collect', list: source, ...(as ? { as } : {}), ...(where ? { where } : {}), ...(orderBy ? { orderBy } : {}), ...(limit ? { limit } : {}), ...(of ? { of } : {}) },
		},
	}
}
/** 讀一個清單公式的條件。 */
function randomReading(random: Random, name: string, formula: Written): Written {
	const list = { formula: name }
	const field = (key: string): Written => ({ field: key })
	const { type } = formula
	// 算出來的識別值會重複，照它排也會選到好幾筆：另外多出一些，不然很少遇到。
	if (type.identity && random.chance(0.4)) {
		const direction = random.pick(['asc', 'desc'])
		return compare('lte', { op: 'coalesce', args: [{ op: 'collect', list, orderBy: [{ by: field(type.identity), direction }], first: true, of: field(random.pick(['p', 't'])) }, int(0)] }, int(1))
	}
	return random.pick([
		compare('gte', { op: 'count', list }, int(random.pick([1, 2]))),
		compare('lte', { op: 'sum', list, of: field('p') }, int(2)),
		{ op: 'forall', list, holds: compare('lte', field('p'), int(1)) },
		{ op: 'exists', list, holds: { op: 'isPresent', args: [field('t')] } },
		compare('lte', { op: 'coalesce', args: [{ op: 'collect', list, orderBy: [{ by: field('p') }], first: true, of: field('p') }, int(0)] }, int(0)),
		{ op: 'isPresent', args: [{ op: 'collect', list, orderBy: [{ by: field('p'), direction: 'desc' }, { by: field('name') }], first: true, of: field('t') }] },
		...(type.ordered
			? [
					{ op: 'exists', list, as: 'i', holds: { op: 'all', args: [compare('eq', { position: 'i' }, int(2)), compare('gte', { field: 'p', of: 'i' }, int(1))] } },
					compare('eq', { op: 'coalesce', args: [{ op: 'collect', list, first: true, of: field('p') }, int(0)] }, int(1)),
					compare('lte', { op: 'sum', list, as: 'i', of: { position: 'i' } }, int(3)),
				]
			: []),
		...(type.fields.team ? [{ op: 'exists', list, holds: { op: 'all', args: [{ op: 'isPresent', args: [field('team')] }, compare('gte', { field: 'team', follow: ['w'] }, int(1))] } }] : []),
	])
}
function randomDefinition(random: Random): Written {
	const source = random.pick(['people', 'people', 'rows', 'steps', 'order', 'groups'])
	const first = source === 'order'
		? randomList(random, { noun: 'order', follow: ['lines'] }, NOUNS.order.type.fields.lines)
		: source === 'groups' ? { formula: undefined, ordered: false } : randomList(random, source, NOUNS[source].type)
	// 整筆裡面有清單的不能不寫 `of`。
	const make = (): Written => {
		for (;;) {
			const { formula } = randomList(random, 'groups', NOUNS.groups.type)
			if (formula.expression.of)
				return formula
		}
	}
	const a = first.formula ?? make()
	const chained = randomList(random, { formula: 'a' }, a.type).formula
	const other = source !== 'groups' && source !== 'order' ? NOUNS[source].type : undefined
	const same = other && JSON.stringify(a.type) === JSON.stringify(other)
	/** 同一個型別、同一份來源，條件不同的另一個公式。 */
	const twin = { type: a.type, expression: { ...a.expression, where: random.chance(0.5) ? undefined : randomWhere(random, field => ({ field, ...(a.expression.as ? { of: a.expression.as } : {}) })) } }
	if (!twin.expression.where)
		delete twin.expression.where
	return {
		nouns: NOUNS,
		formulas: { a, b: chained, c: twin },
		predicates: {
			q: { predicate: randomReading(random, 'a', a) },
			// 每一個用到的文字都出現一次，編碼才分得出輸入是哪一個。
			names: { predicate: { op: 'any', args: ['', 'a', 'ab'].map(value => compare('eq', text(value), text('b'))) } },
			e: { predicate: random.chance(0.6) ? randomReading(random, 'b', chained) : compare(random.pick(['eq', 'neq']), { formula: 'a' }, random.pick([{ formula: 'c' }, ...(same ? [{ noun: source }] : [])])) },
		},
		properties: { kept: {
			followUp: { x: { op: 'if', condition: compare('lt', { noun: 'x' }, int(4)), then: compare('add', { noun: 'x' }, int(1)), else: { noun: 'x' } }, people: { op: 'map', set: { p: random.pick([int(1), { field: 'p' }]) } } },
			holds: random.pick([
				compare('eq', { formula: 'a' }, { formula: 'a', run: 'followUp' }),
				compare('lte', { op: 'count', list: { formula: 'a' } }, int(2)),
				{ op: 'any', args: [{ op: 'not', args: [{ predicate: 'q' }] }, { predicate: 'q', run: 'followUp' }] },
			]),
		} },
	}
}
/** 沒有寫的部分照機率加上；放得進 `type` 的另一份 `collect`。 */
function randomPart(random: Random, type: Written, source: Written, from: Written): Written {
	const as = random.chance(0.3) ? 'r' : undefined
	const read = (field: string): Written => ({ field, ...(as ? { of: as } : {}) })
	const orderBy = type.ordered && !from.ordered ? true : random.chance(0.6)
	const keys = [read('p'), read('name'), { op: 'coalesce', args: [read('t'), int(1)] }, ...(from.identity ? [read(from.identity), read(from.identity)] : [])]
	const limit = (orderBy || from.ordered) && random.chance(0.5) ? random.pick([int(0), int(1), int(1), int(2), { noun: 'x' }]) : undefined
	const constant = random.chance(0.2)
	/** 每個欄位可以放的值；`undefined` 是省略。 */
	const cells: Written = {
		p: constant ? [int(0)] : [read('p'), read('p'), compare('add', read('p'), int(1)), int(2)],
		t: [read('t'), read('p'), undefined, { op: 'if', condition: compare('eq', read('p'), int(1)), then: read('t'), else: { absent: true } }],
		name: constant ? [text('b')] : [read('name'), read('name'), text('ab')],
		ok: constant ? [{ literal: { type: 'boolean', value: false } }] : [read('ok')],
		info: [undefined, { record: { m: read('p') } }],
		team: from.fields.team ? [read('team')] : [undefined],
	}
	const identity = [from.identity ? read(from.identity) : read('p'), from.identity ? read(from.identity) : compare('add', read('p'), int(1)), int(3)]
	const of = Object.fromEntries(Object.keys(type.fields)
		.map(key => [key, random.pick(key === type.identity ? identity : cells[key])])
		.filter(([, value]) => value !== undefined))
	return {
		op: 'collect',
		list: source,
		...(as ? { as } : {}),
		...(random.chance(0.4) ? { where: randomWhere(random, read) } : {}),
		...(orderBy ? { orderBy: [{ by: random.pick(keys), ...(random.chance(0.5) ? { direction: random.pick(['asc', 'desc']) } : {}) }] } : {}),
		...(limit ? { limit } : {}),
		of: { record: of },
	}
}
/** 把一個清單公式改成接起來的：原本的那一份、別的來源的，或同一份來源裡條件相反的（識別值不會重複）。 */
function randomConcat(random: Random, { type, expression }: Written, sources: readonly (readonly [Written, Written])[]): Written {
	const usable = sources.filter(([, from]) => from.fields.team || !type.fields.team || type.fields.team.optional)
	const parts: Written[] = [expression]
	if (random.chance(0.4)) {
		const where = expression.where ?? randomWhere(random, field => ({ field, ...(expression.as ? { of: expression.as } : {}) }))
		parts[0] = { ...expression, where }
		parts.push({ ...expression, where: { op: 'not', args: [where] } })
	}
	else if (random.chance(0.85)) {
		parts.push(randomPart(random, type, ...random.pick(usable)))
	}
	if (random.chance(0.15))
		parts.push(randomPart(random, type, ...random.pick(usable)))
	const { maxItems, ...rest } = type
	return { type: maxItems === undefined || random.chance(0.5) ? rest : { ...rest, maxItems: maxItems + 1 }, expression: { op: 'concat', args: random.chance(0.3) ? parts.reverse() : parts } }
}
/** 和 {@link randomDefinition} 相同，但是至少一個清單公式是接起來的。 */
function randomConcats(random: Random): Written {
	const definition = randomDefinition(random)
	const { a, b, c } = definition.formulas
	const sources = [
		...['people', 'people', 'rows', 'steps'].map(name => [name, NOUNS[name].type] as const),
		[{ noun: 'order', follow: ['lines'] }, NOUNS.order.type.fields.lines] as const,
	]
	const both = random.chance(0.3)
	const first = both || random.chance(0.7) ? randomConcat(random, a, sources) : a
	const joined = first !== a
	// 比整份的另一邊：同樣的幾份換順序，或原本沒有接起來的。
	const twin = joined
		? { type: first.type, expression: random.chance(0.6) ? { op: 'concat', args: [...first.expression.args].reverse() } : c.expression }
		: c
	return { ...definition, formulas: { a: first, b: !joined || both ? randomConcat(random, b, [[{ formula: 'a' }, a.type], ...sources]) : b, c: twin } }
}
function randomInputs(random: Random): Written {
	const pick = (): string => String(random.pick([0, 1, 2]))
	const row = (): Row => ({ p: pick(), ...(random.chance(0.6) ? { t: pick() } : {}), name: random.pick(['', 'a', 'a', 'ab']), ok: random.chance(0.5) })
	const rows = (max: number, make: () => Row = row): readonly Row[] => Array.from({ length: random.pick(Array.from({ length: max + 2 }, (_, size) => Math.min(size, max))) }, make)
	const teams = ['0', '1', '2'].filter(() => random.chance(0.5))
		.slice(0, 2)
		.map(code => ({ code, w: pick() }))
	const people = ['2', '0', '3', '1'].filter(() => random.chance(0.7))
		.slice(0, 3)
		.map(id => ({ id, ...row(), ...(teams.length > 0 && random.chance(0.7) ? { team: random.pick(teams).code } : {}) }))
	return {
		x: String(random.pick([-1, 0, 1, 1, 2, 2, 3, 4])),
		people,
		teams,
		rows: rows(3),
		steps: rows(3),
		order: random.chance(0.85) ? { lines: rows(3) } : {},
		groups: rows(2, () => ({ ...row(), members: rows(2, () => ({ p: pick() })) })),
	}
}

function changed(definition: Written, inputs: Written): Written {
	const { x, people } = definition.properties.kept.followUp
	const base = new Reference(definition, inputs)
	return { ...inputs, x: base.value(x), people: inputs.people.map((row: Row, at: number) => ({ ...row, p: base.value(people.set.p, { row, at, type: NOUNS.people.type }) })) }
}
/** 求得出值時是結果，否則是原因。 */
function expectedOf(definition: Written, inputs: Written, kind: 'formulas' | 'predicates' | 'properties', name: string): string {
	try {
		if (kind === 'properties') {
			return new Reference(definition, inputs, new Reference(definition, changed(definition, inputs)))
				.holds(definition.properties[name].holds)
				? 'holds'
				: 'violated'
		}
		const reference = new Reference(definition, inputs)
		return kind === 'predicates' ? String(reference.holds({ predicate: name })) : reference.result(name)
	}
	catch (error) {
		if (!(error instanceof Failed))
			throw error
		return error.code
	}
}
function plain(value: ExpressionOutputValue): Written {
	return value.type === 'record'
		? Object.fromEntries(Object.entries(value.fields)
				.map(([key, field]) => [key, plain(field)]))
		: 'value' in value ? value.value : null
}
function defined(definition: Written): Extract<ReturnType<typeof defineExpression>, { valid: true }> {
	const result = defineExpression(definition as ExpressionDefinition)
	if (!result.valid)
		throw new Error(`${JSON.stringify(result.diagnostics)}\n${JSON.stringify(definition.formulas)}`)
	return result
}
const tally = (seen: Map<string, number>, label: string): void => void seen.set(label, (seen.get(label) ?? 0) + 1)
const written = (definition: Written, inputs: Written): string => `${JSON.stringify(definition.formulas)}\n${JSON.stringify(definition.predicates)}\n${JSON.stringify(definition.properties.kept.holds)}\n${JSON.stringify(inputs)}`

function compareEvaluation(seed: string, definitions: number, samples: number, make = randomDefinition): ReadonlyMap<string, number> {
	const random = randomOf(seed)
	const seen = new Map<string, number>()
	for (let index = 0; index < definitions; index++) {
		const definition = make(random)
		const handle = defined(definition).data
		for (let sample = 0; sample < samples; sample++) {
			const inputs = randomInputs(random)
			const property = evaluateExpressionProperty(handle, 'kept', inputs)
			const outcome = !property.success ? JSON.stringify(property) : property.outcome === 'failed' ? property.diagnostic.code : property.outcome
			if (outcome !== expectedOf(definition, inputs, 'properties', 'kept'))
				throw new Error(`kept is ${outcome}, expected ${expectedOf(definition, inputs, 'properties', 'kept')}\n${written(definition, inputs)}`)
			tally(seen, outcome)
			const result = evaluateExpression(handle, inputs)
			if (!result.success)
				throw new Error(JSON.stringify(result.diagnostics))
			for (const [kind, name] of [['formulas', 'a'], ['formulas', 'b'], ['predicates', 'q'], ['predicates', 'e']] as const) {
				const item = result[kind][name]!
				const got = item.status !== 'value'
					? item.diagnostic.code
					: typeof item.value === 'boolean' ? String(item.value) : item.value.type === 'list' ? shownItems({ rows: item.value.items.map(plain), type: definition.formulas[name].type }) : shown(plain(item.value))
				if (got !== expectedOf(definition, inputs, kind, name))
					throw new Error(`${name} is ${got}, expected ${expectedOf(definition, inputs, kind, name)}\n${written(definition, inputs)}`)
				tally(seen, got.startsWith('[') ? got === '[]' ? 'empty' : 'list' : got)
			}
		}
	}
	return seen
}

/** 證明用的編碼：輸入固定時，只能是求值器說的那一種結果。 */
function compareEncoding(seed: string, definitions: number, samples: number, make = randomDefinition, work = 20_000_000): ReadonlyMap<string, number> {
	const random = randomOf(seed)
	const seen = new Map<string, number>()
	const limits = { nodes: 40_000, cases: 20_000, work }
	for (let index = 0; index < definitions; index++) {
		const definition = make(random)
		const source = getCompiled(defined(definition).data)!
		const { compiled } = coreOf(defined(definition).data, source)
		for (const [kind, name] of [['predicates', 'q'], ['predicates', 'e'], ['formulas', 'b']] as const) {
			const encoding = encodeExpression(compiled, rangesOf(compiled, 'raw'), { formulas: kind === 'formulas' ? [name] : [], predicates: kind === 'formulas' ? ['names'] : [name, 'names'] }, { maxVariables: 4_000, maxSize: 400_000 })
			const base = conjunction(encoding.constraints)
			for (let sample = 0; sample < samples; sample++) {
				const inputs = randomInputs(random)
				const expected = expectedOf(definition, inputs, kind, name)
				const { ok, truth } = kind === 'formulas' ? { ok: encoding.formulas.get(name)!.ok, truth: undefined } : encoding.predicates.get(name)!
				const as = REASONS.includes(expected) ? negate(ok) : !truth ? ok : allOf(ok, expected === 'true' ? truth : negate(truth))
				const known = encoding.known((lowerInputs(source, inputs, source.dependencies[kind][name]!.transitiveNouns) as { inputs: ExpressionInputs }).inputs)
				const [agrees, differs] = [as, negate(as)].map(formula => satisfiableWith(encoding.variables, allOf(base, formula), known, { ...limits }))
				if (agrees === 'unknown' || differs === 'unknown') {
					tally(seen, 'unknown')
					continue
				}
				if (agrees !== 'sat' || differs !== 'unsat')
					throw new Error(`${name} should be ${expected}, found ${agrees}/${differs}\n${written(definition, inputs)}`)
				tally(seen, expected.startsWith('[') ? 'list' : expected)
			}
		}
	}
	return seen
}

type Claim = Exclude<Parameters<typeof proveExpression>[1], string>
/** 問自己的（`own`）主張在這組輸入上一定錯了：求值停在它自己裡面，原因就是問的那一種。停在它引用的地方時不知道。 */
function brokenBySelf(definition: Written, handle: ReturnType<typeof defined>['data'], { kind, formula, predicate }: Written, inputs: Written): boolean {
	const code = expectedOf(definition, inputs, formula ? 'formulas' : 'predicates', formula ?? predicate)
	if (code !== (kind === 'settled' ? 'ORDER_TIED' : 'VALUE_ABSENT'))
		return false
	const result = evaluateExpression(handle, inputs, { formulas: formula ? [formula] : [], predicates: predicate ? [predicate] : [] })
	const item = result.success && (formula ? result.formulas[formula]! : result.predicates[predicate]!)
	return item && item.status === 'failed' && item.diagnostic.path[1] === (formula ?? predicate)
}
/** 主張在這組輸入上錯了。 */
function broken(definition: Written, handle: ReturnType<typeof defined>['data'], claim: Claim, inputs: Written): boolean {
	const target = claim as Written
	const [kind, name] = target.property !== undefined ? ['properties', target.property] as const : target.formula === undefined ? ['predicates', target.predicate] as const : ['formulas', target.formula] as const
	const found = expectedOf(definition, inputs, kind, name)
	// 反例照原本的定義求值時，可能停在引用的那一個，原因也可能不同。
	if (target.own)
		return REASONS.includes(found)
	switch (claim.kind) {
		case 'always':
			return found === 'false'
		case 'never':
			return found === 'true'
		case 'settled':
			return found === 'ORDER_TIED'
		case 'given':
			return found === 'VALUE_ABSENT'
		case 'range': {
			// 只問它自己的結果放不放得進宣告的型別：引用的公式超出範圍、`limit` 是負的不算。
			const result = evaluateExpression(handle, inputs, { formulas: [name], predicates: [] })
			const item = result.success && result.formulas[name]!
			return found === 'RESULT_OUT_OF_RANGE' && item && item.status === 'failed' && item.diagnostic.path.length === 2 && item.diagnostic.path[1] === name
		}
		case 'property':
			return found === 'violated'
		default:
			return REASONS.includes(found)
	}
}
/** 反例只有用到的名詞；其他的補上空的，`teams` 補上 `people` 指到的那幾筆。 */
function completed(inputs: Written): Written {
	const codes = new Set((inputs.people ?? []).flatMap((row: Row) => row.team === undefined ? [] : [row.team]))
	return { x: '0', people: [], teams: [...codes].map(code => ({ code, w: '0' })), rows: [], steps: [], order: {}, groups: [], ...inputs }
}
/** 證明、抽樣和限定大小的結論：反例要真的是反例，證明了的在隨機的輸入上不能有反例。 */
function compareClaims(seed: string, definitions: number, samples: number, make = randomDefinition): ReadonlyMap<string, number> {
	const random = randomOf(seed)
	const seen = new Map<string, number>()
	const limits = { maxCases: 200, maxWork: 200_000 }
	for (let index = 0; index < definitions; index++) {
		const definition = make(random)
		const handle = defined(definition).data
		const claims: readonly Claim[] = [
			...['a', 'b'].flatMap((formula): Claim[] => [{ kind: 'settled', formula }, { kind: 'given', formula }, { kind: 'defined', formula }, { kind: 'range', formula }]),
			...['q', 'e'].flatMap((predicate): Claim[] => [{ kind: 'settled', predicate }, { kind: 'defined', predicate }, { kind: 'always', predicate }, { kind: 'never', predicate }]),
			{ kind: 'property', property: 'kept' },
			{ kind: 'settled', property: 'kept' },
			{ kind: 'settled', formula: 'b', own: true },
			{ kind: 'given', formula: 'b', own: true },
			{ kind: 'settled', predicate: 'e', own: true },
			{ kind: 'given', predicate: 'e', own: true },
			{ kind: 'given', predicate: 'q', own: true },
		]
		const inputs = Array.from({ length: samples }, () => randomInputs(random))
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
				tally(seen, label)
				const size = result.status === 'bounded' ? result.bounded.size : Number.POSITIVE_INFINITY
				const small = (value: unknown): boolean => typeof value !== 'object' || value === null || ((!Array.isArray(value) || value.length <= size) && Object.values(value)
					.every(small))
				const wrong = result.status === 'counterexample'
					? broken(definition, handle, claim, completed(result.inputs)) ? undefined : result.inputs
					: result.status === 'proved' || result.status === 'bounded' ? inputs.find(item => small(item) && ((claim as Written).own ? brokenBySelf(definition, handle, claim, item) : broken(definition, handle, claim, item))) : undefined
				if (wrong)
					throw new Error(`${label} is wrong about ${JSON.stringify(claim)}\n${written(definition, wrong)}`)
				if (result.status === 'proved' && sampled.status === 'counterexample')
					throw new Error(`Proof and sampling disagree about ${JSON.stringify(claim)}\n${written(definition, sampled.inputs)}`)
			}
		}
	}
	return seen
}

/** mutant 的判斷：「等價」的在隨機的輸入上分不出來，見證真的分得出來。 */
function compareMutants(seed: string, definitions: number, samples: number, make = randomDefinition): ReadonlyMap<string, number> {
	const random = randomOf(seed)
	const seen = new Map<string, number>()
	const options = { within: { formulas: ['a', 'b'] }, limit: 12 }
	for (let index = 0; index < definitions; index++) {
		const definition = make(random)
		const handle = defined(definition).data
		const result = assessExpressionMutants(handle, [], { ...options, samples: 40, limits: { maxCases: 100, maxWork: 100_000 } })
		if (!result.success)
			throw new Error(JSON.stringify(result.diagnostics))
		const { mutants } = generateExpressionMutants(handle, options) as { mutants: readonly { definition: Written }[] }
		const inputs = Array.from({ length: samples }, () => randomInputs(random))
		for (const [at, verdict] of result.results.entries()) {
			const { change, path } = verdict.mutant
			const label = `${path.at(path[3] === 'args' ? 5 : 3) === 'limit' ? 'limit' : change} ${verdict.verdict}`
			tally(seen, label)
			const differs = (item: Written): boolean => {
				const before = expectedOf(definition, item, 'formulas', path[1] as string)
				return !REASONS.includes(before) && before !== expectedOf(mutants[at]!.definition, item, 'formulas', path[1] as string)
			}
			const wrong = verdict.verdict === 'survived'
				? differs(completed(verdict.witness.inputs)) ? undefined : verdict.witness.inputs
				: verdict.verdict === 'equivalent' ? inputs.find(differs) : undefined
			if (wrong)
				throw new Error(`${label} is wrong: ${JSON.stringify(path)}\n${written(definition, wrong)}`)
		}
	}
	return seen
}

/** 分支和切換點的結論：說走得到的，那組輸入真的走到；說走不到的，隨機的輸入都沒有走到。 */
function compareReaches(seed: string, definitions: number, samples: number, make = randomDefinition): ReadonlyMap<string, number> {
	const random = randomOf(seed)
	const seen = new Map<string, number>()
	const options = { samples: 40, limits: { maxCases: 100, maxWork: 100_000 } }
	for (let index = 0; index < definitions; index++) {
		const definition = make(random)
		const handle = defined(definition).data
		const inputs = Array.from({ length: samples }, () => randomInputs(random))
		/** 這組輸入求得出 `name` 時，走到的分支和落在的切換點。 */
		const met = (name: string, input: Written): ReadonlySet<string> => {
			const result = evaluateExpression(handle, input, { formulas: [name], predicates: [], branches: true, comparisons: true })
			if (!result.success || result.formulas[name]!.status !== 'value')
				return new Set()
			return new Set([
				...result.branches!.map(({ path, branch }) => JSON.stringify([path, branch])),
				...result.comparisons!.map(({ path, left, right }) => JSON.stringify([path, Number(left) - Number(right)])),
			])
		}
		const check = (path: readonly (string | number)[], what: string | number, verdict: { status: string, inputs?: ExpressionInputs }): void => {
			const key = JSON.stringify([path, what])
			const name = path[1] as string
			tally(seen, `${typeof what === 'string' ? 'branch' : 'boundary'} ${verdict.status}`)
			const wrong = verdict.inputs
				? met(name, completed(verdict.inputs))
					.has(key)
					? undefined
					: verdict.inputs
				: verdict.status === 'unreachable'
					? inputs.find(input => met(name, input)
							.has(key))
					: undefined
			if (wrong)
				throw new Error(`${key} is not ${verdict.status}\n${written(definition, wrong)}`)
		}
		const branches = analyzeExpressionBranches(handle, options)
		if (!branches.success)
			throw new Error(JSON.stringify(branches.diagnostics))
		branches.branches.forEach(verdict => check(verdict.path, verdict.branch, verdict))
		const points = getExpressionComparisons(handle)!.filter(({ path, operand }) => operand === 'number' && (path[1] === 'a' || path[1] === 'b'))
			.flatMap(({ path }) => ([-1, 0, 1] as const).map(step => ({ path, step })))
		const boundaries = findExpressionBoundaryInputs(handle, points, options)
		if (!boundaries.success)
			throw new Error(JSON.stringify(boundaries.diagnostics))
		boundaries.points.forEach((verdict, at) => check(points[at]!.path, points[at]!.step, verdict))
	}
	return seen
}

describe('list formulas and an evaluator that only knows the written definition', () => {
	it('evaluates to the same lists, for the same reasons when there is none', () => {
		const seen = compareEvaluation('evaluation', 120, 20)
		for (const outcome of ['list', 'empty', 'true', 'false', 'holds', 'violated', ...REASONS.filter(code => code !== 'DIVISION_BY_ZERO')]) {
			expect(seen.get(outcome), outcome)
				.toBeGreaterThan(50)
		}
	})

	it('is encoded for proofs as what it evaluates to', () => {
		const seen = compareEncoding('encoding', 100, 4)
		for (const outcome of ['true', 'false', 'list', 'VALUE_ABSENT', 'RESULT_OUT_OF_RANGE', 'ORDER_TIED']) {
			expect(seen.get(outcome), outcome)
				.toBeGreaterThan(5)
		}
		expect(seen.get('unknown') ?? 0)
			.toBeLessThan(5)
	})

	it('is not wrong in what it proves, finds and has checked up to a size', () => {
		const seen = compareClaims('claims', 10, 40)
		for (const outcome of ['proof proved', 'proof counterexample', 'sample counterexample', 'bounded bounded']) {
			expect(seen.get(outcome), outcome)
				.toBeGreaterThan(5)
		}
	})

	it('is not wrong about its mutants', () => {
		const seen = compareMutants('mutants', 16, 40)
		for (const change of ['orderKey', 'direction', 'where', 'limit']) {
			expect(seen.get(`${change} survived`), change)
				.toBeGreaterThan(0)
			expect(seen.get(`${change} equivalent`), change)
				.toBeGreaterThan(0)
		}
	})

	it('is not wrong about the branches and boundaries that inputs reach', () => {
		const seen = compareReaches('reaches', 16, 60)
		for (const outcome of ['branch reached', 'branch unreachable', 'boundary found', 'boundary unreachable']) {
			expect(seen.get(outcome), outcome)
				.toBeGreaterThan(0)
		}
	})

	/** 每種型別的欄位：並列的兩筆要比 `of` 一不一樣，每種都有自己的比法。 */
	it.each<[string, Written, readonly Written[]]>([
		['boolean', { type: 'boolean' }, [true, false]],
		['enum', { type: 'enum', values: ['a', 'b'] }, ['a', 'b']],
		['set', { type: 'set', values: ['x', 'y'] }, [[], ['x'], ['y'], ['x', 'y']]],
		['optional set', { type: 'set', values: ['x', 'y'], optional: true }, [null, [], ['x']]],
		['text', { type: 'text' }, ['a', 'b']],
		['integer', { type: 'integer' }, ['0', '1']],
		['money', { type: 'money', currency: 'TWD', scale: 2 }, ['0.50', '1.00']],
		['instant', { type: 'instant' }, ['2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z']],
		['duration', { type: 'duration' }, ['PT0S', 'PT1H']],
		['record', { type: 'record', optional: true, fields: { k: { type: 'set', values: ['x', 'y'] } } }, [null, { k: [] }, { k: ['x'] }]],
	])('compares a tied %s in the proof the way the evaluation does', (_, type, values) => {
		const formula = (more: object, ordered: object): Written => ({ type: { type: 'list', fields: { v: type }, ...ordered }, expression: { op: 'collect', list: 'rows', orderBy: [{ by: { field: 'p' } }], of: { record: { v: { field: 'v' } } }, ...more } })
		const one: Written = { op: 'gte', args: [{ op: 'count', list: { formula: 'top' } }, { literal: { type: 'integer', value: '0' } }] }
		for (const [more, ordered] of [[{ limit: { literal: { type: 'integer', value: '1' } } }, {}], [{}, { ordered: true }]] as const) {
			const defined = defineExpression({ nouns: { rows: { type: { type: 'list', maxItems: 2, fields: { p: { type: 'integer' }, v: type } } } }, formulas: { top: formula(more, ordered) }, predicates: { one: { predicate: one } } } as ExpressionDefinition)
			if (!defined.valid)
				throw new Error(JSON.stringify(defined.diagnostics))
			const written = getCompiled(defined.data)!
			const { compiled } = coreOf(defined.data, written)
			const encoding = encodeExpression(compiled, rangesOf(compiled, 'raw'), { formulas: [], predicates: ['one'] }, { maxVariables: 4_000, maxSize: 400_000 })
			const { ok } = encoding.predicates.get('one')!
			for (const a of values) {
				for (const b of values) {
					for (const p of ['0', '1']) {
						const inputs = { rows: [{ p: '0', v: a }, { p, v: b }].map(({ v, ...row }) => v === null ? row : { ...row, v }) } as ExpressionInputs
						const works = p === '1' || a === b
						const evaluated = evaluateExpression(defined.data, inputs)
						expect(evaluated.success && evaluated.formulas.top, JSON.stringify(inputs))
							.toMatchObject(works ? { status: 'value' } : { status: 'failed', diagnostic: { code: 'ORDER_TIED' } })
						const lowered = lowerInputs(written, inputs, written.dependencies.predicates.one!.transitiveNouns) as Written
						const outcome = satisfiableWith(encoding.variables, allOf(conjunction(encoding.constraints), ok), encoding.known(lowered.inputs), { nodes: 40_000, cases: 20_000, work: 20_000_000 })
						expect(outcome, JSON.stringify(inputs))
							.toBe(works ? 'sat' : 'unsat')
					}
				}
			}
		}
	})

	it('needs a value from tied items that limit leaves out, in the proof as well', () => {
		const plus = { op: 'add', args: [{ field: 't' }, { literal: { type: 'integer', value: '1' } }] }
		const definition: Written = {
			nouns: { rows: { type: { type: 'list', maxItems: 2, fields: { p: { type: 'integer' }, t: { type: 'integer', optional: true } } } } },
			formulas: { top: { type: { type: 'list', fields: { v: { type: 'integer' } } }, expression: { op: 'collect', list: 'rows', orderBy: [{ by: { field: 'p' } }], limit: { literal: { type: 'integer', value: '1' } }, of: { record: { v: plus } } } } },
			predicates: { one: { predicate: { op: 'gte', args: [{ op: 'count', list: { formula: 'top' } }, { literal: { type: 'integer', value: '0' } }] } } },
		}
		const defined = defineExpression(definition)
		if (!defined.valid)
			throw new Error(JSON.stringify(defined.diagnostics))
		const written = getCompiled(defined.data)!
		const { compiled } = coreOf(defined.data, written)
		const encoding = encodeExpression(compiled, rangesOf(compiled, 'raw'), { formulas: [], predicates: ['one'] }, { maxVariables: 4_000, maxSize: 400_000 })
		for (const [p, status] of [['0', 'failed'], ['1', 'value']] as const) {
			for (const t of ['-1', '0', '1']) {
				const inputs = { rows: [{ p: '0', t }, { p }] }
				expect(evaluateExpression(defined.data, inputs), t)
					.toMatchObject({ formulas: { top: { status } } })
				const lowered = lowerInputs(written, inputs, written.dependencies.predicates.one!.transitiveNouns) as Written
				expect(satisfiableWith(encoding.variables, allOf(conjunction(encoding.constraints), encoding.predicates.get('one')!.ok), encoding.known(lowered.inputs), { nodes: 40_000, cases: 20_000, work: 20_000_000 }), t)
					.toBe(status === 'value' ? 'sat' : 'unsat')
			}
		}
	})
})

describe('list formulas that concat several collects', () => {
	it('evaluate to the same lists, for the same reasons when there is none', () => {
		const seen = compareEvaluation('concat evaluation', 120, 20, randomConcats)
		for (const outcome of ['list', 'empty', 'true', 'false', 'holds', 'violated', ...REASONS.filter(code => code !== 'DIVISION_BY_ZERO')]) {
			expect(seen.get(outcome), outcome)
				.toBeGreaterThan(50)
		}
	})

	it('are encoded for proofs as what they evaluate to', () => {
		const seen = compareEncoding('concat encoding', 60, 4, randomConcats, 1_000_000)
		for (const outcome of ['true', 'false', 'list', 'VALUE_ABSENT', 'RESULT_OUT_OF_RANGE', 'ORDER_TIED']) {
			expect(seen.get(outcome), outcome)
				.toBeGreaterThan(5)
		}
		// 接起來的識別值兩筆兩筆比，少數幾次很慢；工作量的上限放小一點，那幾次就不比。
		expect(seen.get('unknown') ?? 0)
			.toBeLessThan(20)
	})

	it('are not wrong in what is proved, found and checked up to a size', () => {
		const seen = compareClaims('concat claims', 8, 40, randomConcats)
		for (const outcome of ['proof proved', 'proof counterexample', 'sample counterexample', 'bounded bounded']) {
			expect(seen.get(outcome), outcome)
				.toBeGreaterThan(5)
		}
	})

	it('are not wrong about their mutants', () => {
		const seen = compareMutants('concat mutants', 12, 40, randomConcats)
		for (const change of ['orderKey', 'direction', 'where', 'limit']) {
			expect(seen.get(`${change} survived`), change)
				.toBeGreaterThan(0)
		}
	})

	it('are not wrong about the branches and boundaries that inputs reach', () => {
		const seen = compareReaches('concat reaches', 12, 60, randomConcats)
		for (const outcome of ['branch reached', 'boundary found', 'boundary unreachable']) {
			expect(seen.get(outcome), outcome)
				.toBeGreaterThan(0)
		}
	})
})
