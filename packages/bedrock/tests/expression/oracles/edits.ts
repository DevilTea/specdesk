// `edit` 和整份換成清單公式的對照：照 docs/expression/wire-format.md 的語意另外寫一份求值，不用 src 的任何程式。給 edits-comparison.unit.test.ts 拿隨機的定義和輸入，跟求值和證明的結果比。
// 只收這裡的產生器會寫出來的運算；整數用 number，沒有值用 null。
import type { ExpressionDefinition, ExpressionInputs } from '../../../src/expression/types'
import type { Random } from './optional-values'

type Written = any
type Cell = number | string | null
export type PlainRow = Readonly<Record<string, Cell>>
export type PlainInputs = Readonly<Record<string, number | readonly PlainRow[]>>
/** `next` 是第二組輸入。 */
export interface Result { readonly outcome: 'holds' | 'violated' | 'unmet' | 'discarded' | 'failed', readonly next?: PlainInputs }

/** 求不出值。 */
class Failed extends Error {}
/** 放不進名詞的型別。 */
class Discarded extends Error {}

interface World { readonly definition: Written, readonly inputs: PlainInputs, readonly next?: World }
interface Reading { readonly as?: string, readonly row: PlainRow, readonly at: number }

/** 每一筆都求；有一筆求不出值就整個求不出值，不管先後。 */
function each<T, R>(items: readonly T[], evaluate: (item: T, index: number) => R): R[] {
	let failed = false
	const results = items.map((item, index) => {
		try {
			return evaluate(item, index)
		}
		catch (error) {
			if (!(error instanceof Failed))
				throw error
			failed = true
			return undefined as R
		}
	})
	if (failed)
		throw new Failed()
	return results
}
function given(node: Written, world: World, rows: readonly Reading[]): number | string {
	const value = cell(node, world, rows)
	if (value === null)
		throw new Failed()
	return value
}
function numbers(node: Written, world: World, rows: readonly Reading[]): readonly [number, number] {
	return [given(node.args[0], world, rows) as number, given(node.args[1], world, rows) as number]
}
function entered(node: Written, world: World, rows: readonly Reading[]): readonly (readonly Reading[])[] {
	return listed(node.list, world)
		.map((row, at) => [...rows, { as: node.as, row, at }])
}
function cell(node: Written, world: World, rows: readonly Reading[]): Cell {
	if ('literal' in node)
		return node.literal.type === 'integer' ? Number(node.literal.value) : node.literal.value
	if ('absent' in node)
		return null
	if ('noun' in node)
		return world.inputs[node.noun] as number
	if ('position' in node)
		return rows.find(item => item.as === node.position)!.at + 1
	if ('field' in node) {
		const { row } = node.of === undefined ? rows.at(-1)! : rows.find(item => item.as === node.of)!
		if (!node.follow)
			return row[node.field]!
		// 只有 `links` 有 ref，指到 `items` 的一筆；找不到那一筆時求不出值。
		const target = (world.inputs.items as readonly PlainRow[]).find(item => item.id === row[node.field])
		if (!target)
			throw new Failed()
		return target[node.follow[0]]!
	}
	switch (node.op) {
		case 'add': {
			const [left, right] = numbers(node, world, rows)
			return left + right
		}
		case 'div': {
			const [left, right] = numbers(node, world, rows)
			if (right === 0)
				throw new Failed()
			return Math.trunc(left / right)
		}
		case 'if':
			return cell(predicate(node.condition, world, rows) ? node.then : node.else, world, rows)
		case 'count':
			return each(entered(node, world, rows), item => !node.where || predicate(node.where, world, item))
				.filter(Boolean).length
		case 'sum':
			return each(entered(node, world, rows), item => given(node.of, world, item) as number)
				.reduce((left, right) => left + right, 0)
	}
	throw new Error(`Unexpected expression ${JSON.stringify(node)}`)
}
function predicate(node: Written, world: World, rows: readonly Reading[]): boolean {
	if ('predicate' in node)
		return predicate(world.definition.predicates[node.predicate].predicate, node.run ? world.next! : world, [])
	switch (node.op) {
		case 'all':
			return node.args.every((item: Written) => predicate(item, world, rows))
		case 'any':
			return node.args.some((item: Written) => predicate(item, world, rows))
		case 'not':
			return !predicate(node.args[0], world, rows)
		case 'isPresent':
			return cell(node.args[0], world, rows) !== null
		case 'forall':
			return each(entered(node, world, rows), item => predicate(node.holds, world, item))
				.every(Boolean)
		case 'exists':
			return each(entered(node, world, rows), item => predicate(node.holds, world, item))
				.some(Boolean)
	}
	const [left, right]: readonly Written[] = node.args
	if (left.noun === 'items')
		return same(world.definition.nouns.items.type, (left.run ? world.next! : world).inputs.items as readonly PlainRow[], (right.run ? world.next! : world).inputs.items as readonly PlainRow[]) === (node.op === 'eq')
	const [a, b] = numbers(node, world, rows)
	return { eq: a === b, neq: a !== b, gt: a > b, gte: a >= b, lt: a < b, lte: a <= b }[node.op as 'eq']
}
function same(type: Written, left: readonly PlainRow[], right: readonly PlainRow[]): boolean {
	const keys = (rows: readonly PlainRow[]): string[] => {
		const written = rows.map(row => JSON.stringify(Object.keys(type.fields)
			.map(field => row[field])))
		return type.ordered ? written : written.sort()
	}
	return JSON.stringify(keys(left)) === JSON.stringify(keys(right))
}
function listed(source: Written, world: World): readonly PlainRow[] {
	if (typeof source === 'string')
		return world.inputs[source] as readonly PlainRow[]
	const { type, expression } = world.definition.formulas[source.formula]
	const rows = entered(expression, world, [])
	const kept = each(rows, item => predicate(expression.where, world, item))
	const items = each(rows.filter((_, index) => kept[index]), item => record(expression.of.record, type, world, item))
	try {
		return fitted(items, type)
	}
	catch (error) {
		// 公式自己放不進宣告的型別是求不出值。
		throw error instanceof Discarded ? new Failed() : error
	}
}
function record(fields: Written, type: Written, world: World, rows: readonly Reading[]): PlainRow {
	const names = Object.keys(type.fields)
	const cells = each(names, name => Object.hasOwn(fields, name) ? cell(fields[name], world, rows) : null)
	return Object.fromEntries(names.map((name, index) => [name, cells[index]!]))
}
/** 有 `onlyIf` 的欄位這一筆能不能有值。 */
function allowed(row: PlainRow, declared: Written): boolean {
	return Object.entries(declared.onlyIf as Record<string, readonly string[]>)
		.every(([field, values]) => values.includes(row[field] as string))
}
function fitted(rows: readonly PlainRow[], type: Written): readonly PlainRow[] {
	const fields = Object.entries(type.fields as Record<string, Written>)
	if (rows.some(row => fields.some(([field, declared]) => row[field] === null && !declared.optional && !(declared.onlyIf && !allowed(row, declared)))))
		throw new Failed()
	const misfit = rows.some(row => fields.some(([field, declared]) => row[field] !== null && ((declared.onlyIf && !allowed(row, declared))
		|| Number(row[field]) < Number(declared.min) || Number(row[field]) > Number(declared.max))))
	if (misfit || rows.length > (type.maxItems ?? rows.length) || (type.identity && new Set(rows.map(row => row[type.identity])).size < rows.length))
		throw new Discarded()
	return rows
}
function written(entry: Written, noun: string, world: World): number | readonly PlainRow[] {
	const { type: declared } = world.definition.nouns[noun]
	// ref 的值是對方識別欄位的型別。
	const type = declared.type !== 'list'
		? declared
		: { ...declared, fields: Object.fromEntries(Object.entries(declared.fields as Record<string, Written>)
				.map(([field, { list, ...own }]) => [field, list === undefined ? own : { ...world.definition.nouns[list].type.fields[world.definition.nouns[list].type.identity], ...own, type: 'integer' }])) }
	if (type.type !== 'list') {
		const value = given(entry, world, []) as number
		if (value < Number(type.min) || value > Number(type.max))
			throw new Discarded()
		return value
	}
	if ('formula' in entry)
		return fitted(listed(entry, world), type)
	const { remove, change, add = [] } = entry.op === 'map' ? { change: entry } as Written : entry.edit
	const rows = entered({ list: noun }, world, [])
		.map(([item]) => item!)
	const removed = remove ? each(rows, item => predicate(remove.where, world, [{ ...item, as: remove.as }])) : []
	const kept = each(rows.filter((_, index) => !removed[index]), (item): PlainRow => {
		const reading = [{ ...item, as: change?.as }]
		if (!change || (change.where && !predicate(change.where, world, reading)))
			return item.row
		const names = Object.keys(change.set)
		const cells = each(names, name => cell(change.set[name], world, reading))
		return { ...item.row, ...Object.fromEntries(names.map((name, index) => [name, cells[index]!])) }
	})
	return fitted([...kept, ...each(add, (item: Written) => record(item.record, type, world, []))], type)
}
/** 照語意算一個性質。 */
export function reference(definition: ExpressionDefinition, name: string, inputs: PlainInputs): Result {
	const world: World = { definition, inputs }
	const { assume, followUp, sourceOnly = [], holds } = definition.properties![name] as Written
	try {
		if (assume && !predicate(assume, world, []))
			return { outcome: 'unmet' }
		const next: Record<string, number | readonly PlainRow[]> = { ...inputs }
		for (const [noun, entry] of Object.entries(followUp))
			next[noun] = written(entry, noun, world)
		// 有 ref 指到被移除的筆；只屬於來源輸入的不看。
		const ids = (next.items as readonly PlainRow[]).map(row => row.id)
		if (!sourceOnly.includes('links') && (next.links as readonly PlainRow[] | undefined)?.some(row => !ids.includes(row.to!)))
			return { outcome: 'discarded' }
		return { outcome: predicate(holds, { ...world, next: { definition, inputs: next } }, []) ? 'holds' : 'violated', next }
	}
	catch (error) {
		if (error instanceof Failed)
			return { outcome: 'failed' }
		if (error instanceof Discarded)
			return { outcome: 'discarded' }
		throw error
	}
}

/**
 * 只看第二組輸入合不合法：給 `noun` 時問它的 ref 指不指得到（`links`，或沒有 ref 的），沒給時問每個值放不放得進型別。每個名詞都算完才看，有一個求不出值就是 `failed`。
 */
export function followUpReference(definition: ExpressionDefinition, name: string, inputs: PlainInputs, noun?: 'links'): Result['outcome'] {
	const world: World = { definition, inputs }
	const { assume, followUp } = definition.properties![name] as Written
	const next: Record<string, number | readonly PlainRow[]> = { ...inputs }
	let misfit = false
	let failed = false
	try {
		if (assume && !predicate(assume, world, []))
			return 'unmet'
	}
	catch (error) {
		if (!(error instanceof Failed))
			throw error
		return 'failed'
	}
	for (const [target, entry] of Object.entries(followUp)) {
		try {
			next[target] = written(entry, target, world)
		}
		catch (error) {
			if (!(error instanceof Failed || error instanceof Discarded))
				throw error
			failed ||= error instanceof Failed
			misfit ||= error instanceof Discarded
		}
	}
	if (failed)
		return 'failed'
	if (misfit)
		return noun ? 'discarded' : 'violated'
	const ids = (next.items as readonly PlainRow[]).map(row => row.id)
	return noun && (next.links as readonly PlainRow[]).some(row => row.to !== null && !ids.includes(row.to!)) ? 'violated' : 'holds'
}

const integer = (value: number): Written => ({ literal: { type: 'integer', value: String(value) } })
const range = (max: number): Written => ({ type: 'integer', min: '0', max: String(max) })

/** 隨機的定義：`items` 是被改的清單，`links`（不一定有）的 ref 指到它，`k` 是純量。名詞的值域都很小，全部的輸入列得完。 */
export function randomDefinition(random: Random): ExpressionDefinition {
	const { chance, int, pick } = random
	const linked = chance(35)
	const [identity, ordered, shape] = [linked || chance(40), chance(35), pick(['plain', 'optional', 'onlyIf'])]
	const fields: Record<string, Written> = {
		id: range(identity ? 2 : 1),
		a: range(2),
		...(shape === 'optional' ? { note: { ...range(1), optional: true } } : {}),
		...(shape === 'onlyIf' ? { kind: { type: 'enum', values: ['x', 'y'] }, note: { ...range(1), onlyIf: { kind: ['x'] } } } : {}),
	}
	const items = { type: 'list', maxItems: 2, ...(identity ? { identity: 'id' } : {}), ...(ordered ? { ordered: true } : {}), fields }
	let aliases = 0

	function amount(rows: readonly string[], depth: number): Written {
		const choice = int(100)
		if (rows.length > 0 && choice < 50)
			return ordered && chance(20) ? { position: pick(rows) } : { field: pick(shape === 'plain' ? ['id', 'a'] : ['id', 'a', 'a', 'note']), of: pick(rows) }
		if (choice < 70 || depth === 0)
			return chance(50) ? { noun: 'k' } : integer(int(3))
		if (choice < 80)
			return { op: 'add', args: [amount(rows, 0), amount(rows, 0)] }
		if (choice < 88)
			return { op: 'div', args: [amount(rows, 0), amount(rows, 0)], scale: 0, rounding: 'down' }
		if (choice < 94)
			return { op: 'if', condition: condition(rows, 0), then: amount(rows, 0), else: amount(rows, 0) }
		const as = `inner${++aliases}`
		return { op: 'count', list: 'items', as, where: condition([...rows, as], 0) }
	}
	function condition(rows: readonly string[], depth: number): Written {
		const choice = int(100)
		if (shape !== 'plain' && rows.length > 0 && choice < 12)
			return { op: 'isPresent', args: [{ field: 'note', of: pick(rows) }] }
		if (depth === 0 || choice < 55)
			return { op: pick(['eq', 'neq', 'gt', 'gte', 'lt', 'lte']), args: [amount(rows, 0), amount(rows, depth)] }
		if (choice < 70)
			return { op: pick(['all', 'any']), args: [condition(rows, depth - 1), condition(rows, depth - 1)] }
		if (choice < 78)
			return { op: 'not', args: [condition(rows, depth - 1)] }
		const as = `inner${++aliases}`
		return { op: pick(['exists', 'forall']), list: chance(30) ? { formula: 'some' } : 'items', as, holds: { op: pick(['eq', 'neq', 'lte']), args: [{ field: pick(['id', 'a']), of: as }, amount(rows, 0)] } }
	}
	const literalOrAmount = (field: string, rows: readonly string[]): Written => field === 'kind' ? { literal: { type: 'enum', value: pick(['x', 'y']) } } : field === 'note' && shape === 'optional' && chance(30) ? { absent: true } : amount(rows, 1)
	const added = (): Written => {
		const names = Object.keys(fields)
			.filter(field => field !== 'note' || chance(60))
		return { record: Object.fromEntries(names.map(field => [field, literalOrAmount(field, [])])) }
	}
	const edit = (): Written => {
		const [remove, change, add] = pick([[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [1, 0, 1], [0, 1, 1], [1, 1, 1]])
		const set = Object.keys(fields)
			.filter(() => chance(40))
		// 只有 `change` 時一次改一個欄位：同一筆有的超出範圍、有的求不出值時，結果看寫的順序。
		const names = set.length === 0 ? ['a'] : remove || add ? set : set.slice(0, 1)
		return { edit: {
			...(remove ? { remove: { as: 'gone', where: condition(['gone'], 1) } } : {}),
			...(change ? { change: { as: 'item', ...(chance(80) ? { where: condition(['item'], 1) } : {}), set: Object.fromEntries(names.map(field => [field, literalOrAmount(field, ['item'])])) } } : {}),
			...(add ? { add: Array.from({ length: pick([1, 1, 2]) }, added) } : {}),
		} }
	}
	const some = Object.fromEntries(Object.entries(fields)
		.filter(([field]) => field !== 'note'))
	const again = (name: string): Written => ({ predicate: name, run: 'followUp' })
	return {
		nouns: {
			items: { type: items },
			k: { type: range(2) },
			...(linked ? { links: { type: { type: 'list', maxItems: 1, fields: { to: { type: 'ref', list: 'items' } } } } } : {}),
		},
		formulas: {
			some: { type: { type: 'list', ...(ordered ? { ordered: true } : {}), fields: { ...some, a: { type: 'integer' }, ...(shape === 'plain' ? {} : { note: fields.note.onlyIf ? fields.note : { ...range(1), optional: true } }) } }, expression: { op: 'collect', list: 'items', as: 'from', where: condition(['from'], 0), of: { record: { ...Object.fromEntries(Object.keys(fields)
				.map(field => [field, { field, of: 'from' }])), a: chance(40) ? amount(['from'], 1) : { field: 'a', of: 'from' } } } } },
		},
		predicates: {
			each: { predicate: { op: 'forall', list: 'items', as: 'one', holds: condition(['one'], 1) } },
			whole: { predicate: condition([], 1) },
			known: { predicate: linked ? { op: 'forall', list: 'links', as: 'link', holds: { op: 'lte', args: [{ field: 'to', of: 'link' }, amount([], 0)] } } : { op: 'lte', args: [{ op: 'sum', list: 'items', as: 'summed', of: { field: 'a', of: 'summed' } }, { op: 'add', args: [{ noun: 'k' }, integer(1)] }] } },
		},
		properties: Object.fromEntries(['p0', 'p1', 'p2'].map((name) => {
			const kept = pick(['each', 'each', 'whole', 'known'])
			return [name, {
				...(chance(70) ? { assume: chance(70) ? { predicate: kept } : { op: 'all', args: [{ predicate: kept }, condition([], 1)] } } : {}),
				followUp: { items: chance(12) ? { formula: 'some' } : edit(), ...(chance(20) ? { k: { op: 'add', args: [{ noun: 'k' }, integer(1)] } } : {}), ...(linked && chance(20) ? { links: { edit: { remove: { where: { op: 'gte', args: [{ field: 'to' }, { noun: 'k' }] } } } } } : {}) },
				holds: chance(80) ? again(kept) : { op: pick(['eq', 'neq']), args: [{ noun: 'items', run: 'followUp' }, { noun: 'items' }] },
			}]
		})),
	} as ExpressionDefinition
}

/**
 * {@link randomDefinition}，`links` 只屬於來源輸入（`sourceOnly`），前提和主張常常讀它，有的還沿它的 ref 讀 `items`。沒有 `links` 的種子換下一個。
 */
export function randomSourceOnly(random: Random): ExpressionDefinition {
	const { chance, int, pick } = random
	let definition = randomDefinition(random) as Written
	while (!definition.nouns.links)
		definition = randomDefinition(random)
	const field = chance(60) ? { field: 'to', of: 'link', follow: ['a'] } : { field: 'to', of: 'link' }
	const compared = { op: pick(['lte', 'gte', 'neq']), args: [field, pick([{ noun: 'k' }, integer(int(3))])] }
	// 這些性質自己不改 `links`；指到的筆還在不在另外問，移除之後的答案才不會都一樣。
	const known = { op: pick(['forall', 'exists']), list: 'links', as: 'link', holds: chance(40) ? { op: pick(['exists', 'forall']), list: 'items', as: 'one', holds: { op: pick(['eq', 'neq']), args: [{ field: 'id', of: 'one' }, { field: 'to', of: 'link' }] } } : compared }
	return { ...definition, predicates: { ...definition.predicates, known: { predicate: known } }, properties: Object.fromEntries(Object.entries(definition.properties as Record<string, Written>)
		.map(([name, { assume, followUp: { links: _links, ...followUp }, holds }]) => [name, { ...(assume && chance(50) ? { assume } : {}), followUp, sourceOnly: ['links'], holds: chance(70) ? { predicate: 'known', run: 'followUp' } : holds }])) } as ExpressionDefinition
}

/**
 * {@link randomDefinition}，一定有 `links`，而且 `followUp` 常常也改它（改 ref、多一筆、少一筆），`items` 有時寫成 `map`，`k` 加了之後常常超出範圍；`to` 有時可以沒有值。
 * 前提常常是「有沒有識別值是 `k` 的一筆」「有沒有 ref 指到它」，移除和新增也常常是那一筆：成立的主張才夠多。
 */
export function randomFollowUp(random: Random): ExpressionDefinition {
	const { chance, int, pick } = random
	let definition = randomDefinition(random) as Written
	while (!definition.nouns.links)
		definition = randomDefinition(random)
	const optional = chance(40)
	const target = (own: boolean): Written => pick([...(own ? [{ field: 'to', of: 'item' }] : []), ...(optional ? [{ absent: true }] : []), { noun: 'k' }, integer(int(3)), { op: 'add', args: [{ noun: 'k' }, integer(1)] }, { op: 'count', list: 'items', as: 'counted', where: { op: 'eq', args: [{ field: 'a', of: 'counted' }, { noun: 'k' }] } }])
	const links = (): Written => pick([
		{ edit: { remove: { where: { op: 'eq', args: [{ field: 'a' }, { noun: 'k' }] } } } },
		{ edit: { change: { as: 'item', set: { to: target(true) } } } },
		{ op: 'map', as: 'item', set: { to: target(true) } },
		{ edit: { add: [{ record: { to: target(false), a: { noun: 'k' } } }] } },
		{ edit: { remove: { where: { op: 'gt', args: [{ field: 'a' }, { noun: 'k' }] } }, add: [{ record: { to: target(false), a: integer(int(3)) } }] } },
	])
	const field = (name: string, of: string): Written => ({ field: name, of })
	/** 一份清單裡沒有（或有）欄位等於 `k` 的一筆，寫法有好幾種。 */
	const about = (list: string, name: string, there: boolean): Written => {
		const same: Written = { op: 'eq', args: [field(name, 'fact'), { noun: 'k' }] }
		const exists = { op: 'exists', list, as: 'fact', holds: same }
		const count = { op: 'count', list, as: 'fact', where: same }
		return pick(there
			? [exists, { op: 'gt', args: [count, integer(0)] }, { op: 'not', args: [{ op: 'lt', args: [count, integer(1)] }] }]
			: [{ op: 'not', args: [exists] }, { op: 'forall', list, as: 'fact', holds: { op: 'not', args: [same] } }, { op: 'eq', args: [count, integer(0)] }])
	}
	const properties = Object.fromEntries(Object.entries(definition.properties as Record<string, Written>)
		.map(([name, { followUp: { links: _links, ...followUp }, ...property }]) => {
			if (chance(50)) {
				const known = [about('items', 'id', chance(50)), ...(optional ? [] : [about('links', 'to', chance(30))]), ...(chance(40) ? [{ op: 'lt', args: [{ op: 'count', list: 'items', as: 'counted' }, integer(2)] }, { op: 'eq', args: [{ op: 'count', list: 'links', as: 'counted' }, integer(0)] }] : [])]
				const added = { record: Object.fromEntries(Object.keys(definition.nouns.items.type.fields)
					.filter(item => item !== 'note' || chance(70))
					.map(item => [item, item === 'id' ? { noun: 'k' } : item === 'kind' ? { literal: { type: 'enum', value: pick(['x', 'y']) } } : integer(int(2))])) }
				const items = pick([{ remove: { as: 'gone', where: { op: 'eq', args: [field('id', 'gone'), { noun: 'k' }] } } }, { add: [added] }, { remove: { as: 'gone', where: { op: 'eq', args: [field('id', 'gone'), { noun: 'k' }] } }, add: [added] }])
				const ownLinks = pick([{ remove: { as: 'gone', where: { op: 'eq', args: [field('a', 'gone'), { noun: 'k' }] } } }, { add: [{ record: { to: { noun: 'k' }, a: integer(0) } }] }, { change: { as: 'item', ...(chance(50) ? { where: { op: 'eq', args: [field('a', 'item'), integer(1)] } } : {}), set: { to: { noun: 'k' } } } }])
				return [name, { ...property, ...(chance(90) ? { assume: chance(60) ? { op: 'all', args: known } : pick(known) } : {}), followUp: { ...(chance(70) ? { items: { edit: items } } : {}), ...(chance(50) ? { links: { edit: ownLinks } } : {}) } }]
			}
			const change = followUp.items.edit?.change
			const items = change && !followUp.items.edit.remove && !followUp.items.edit.add && !change.where ? { op: 'map', ...change } : followUp.items
			return [name, { ...property, followUp: { ...(chance(80) ? { ...followUp, items } : {}), ...(chance(60) ? { links: links() } : {}), ...(chance(30) ? { k: { op: 'add', args: [{ noun: 'k' }, integer(int(2))] } } : {}) } }]
		}))
	for (const property of Object.values(properties) as Written[]) {
		if (Object.keys(property.followUp).length === 0)
			property.followUp = { k: { noun: 'k' } }
	}
	return { ...definition, nouns: { ...definition.nouns, links: { type: { type: 'list', maxItems: 1, fields: { to: { type: 'ref', list: 'items', ...(optional ? { optional: true } : {}) }, a: range(1) } } } }, properties } as ExpressionDefinition
}
/**
 * 前提是一件和 `items` 的筆有關的事（每一筆、至少一筆、符合的有幾筆），`followUp` 一次改一筆的好幾個欄位：一筆一筆證的寫法（follow-up-rows.ts）看錯前提、少看一個欄位時會證錯。只有一個性質，
 * 定義裡沒有別的東西。同一筆有的欄位放不進範圍、有的求不出值也寫得出來：只問合不合法時和欄位的順序無關。
 */
export function randomFact(random: Random): ExpressionDefinition {
	const { chance, int, pick } = random
	const fields: Written = { id: range(2), a: range(2), kind: { type: 'enum', values: ['x', 'y'] }, note: { ...range(1), onlyIf: { kind: ['x'] } } }
	const kind = (): Written => ({ literal: { type: 'enum', value: pick(['x', 'y']) } })
	const about = (): Written => chance(75)
		? { op: pick(['lt', 'gte', 'eq', 'neq']), args: [{ field: 'a' }, pick([integer(1), integer(2), integer(2), { noun: 'k' }])] }
		: { op: 'eq', args: [{ field: 'kind' }, kind()] }
	const fact = (): Written => pick([
		() => ({ op: pick(['forall', 'exists']), list: 'items', holds: about() }),
		() => ({ op: 'not', args: [{ op: 'exists', list: 'items', holds: about() }] }),
		() => ({ op: pick(['eq', 'neq', 'gt', 'gte', 'lt', 'lte']), args: [{ op: 'count', list: 'items', where: about() }, integer(int(3))] }),
	])()
	const next: Record<string, () => Written> = {
		id: () => pick([{ noun: 'k' }, integer(1)]),
		a: () => pick([{ op: 'add', args: [{ field: 'a' }, integer(1)] }, { op: 'add', args: [{ field: 'a' }, integer(1)] }, { noun: 'k' }, { op: 'div', args: [{ field: 'a' }, { noun: 'k' }], scale: 0, rounding: 'down' }]),
		kind,
		note: () => pick([integer(1), integer(1), { noun: 'k' }, { absent: true }]),
	}
	const names = pick([['a'], ['a'], ['note'], ['note'], ['a', 'note'], ['note', 'a'], ['kind', 'note'], ['id'], ['a', 'id']])
	const set = Object.fromEntries(names.map(name => [name, next[name]!()]))
	const where = (): Written => chance(40) ? { where: about() } : {}
	const entry = pick([
		{ op: 'map', set },
		{ edit: { remove: { where: about() }, change: { ...where(), set } } },
		{ edit: { change: { ...where(), set } } },
		{ formula: 'same' },
	])
	const copied = Object.fromEntries(Object.keys(fields)
		.map(field => [field, { field }]))
	const same = { type: { type: 'list', fields: { ...fields, a: { type: 'integer' } } }, expression: { op: 'collect', list: 'items', where: about(), of: { record: { ...copied, ...set } } } }
	return {
		nouns: { items: { type: { type: 'list', maxItems: 2, identity: 'id', fields } }, k: { type: range(2) } },
		...(entry.formula ? { formulas: { same } } : {}),
		properties: { p: { ...(chance(85) ? { assume: chance(70) ? fact() : { op: pick(['all', 'any']), args: [fact(), fact()] } } : {}), followUp: { items: entry }, holds: { op: 'eq', args: [integer(1), integer(1)] } } },
	} as ExpressionDefinition
}
/**
 * `followUp` 改一個有 ref 的名詞：識別值的集合（`held`），或有兩個 ref 欄位的清單（`links`），值從 ref、識別欄位、沿 ref 讀到的 ref 照抄，或是可能指不到的 `k`；中間可能經過公式。
 * `items` 多半不改：這時照抄的 ref 不用搜尋就知道指得到（follow-up-rows.ts 的 `copiesRefs`）。
 */
export function randomRefs(random: Random): ExpressionDefinition {
	const { chance, pick } = random
	const ref: Written = { type: 'ref', list: 'items' }
	const some: Written = { type: 'set', of: ref }
	const key = { op: 'eq', args: [{ noun: 'k' }, integer(1)] }
	const formulas: Written = {}
	const named = (type: Written, expression: Written): Written => {
		const name = `f${Object.keys(formulas).length}`
		formulas[name] = { type, expression }
		return { formula: name }
	}
	const setOf = (depth: number): Written => {
		if (depth === 0)
			return pick([{ noun: 'held' }, { noun: 'held' }, { noun: 'other' }, { op: 'unionOver', list: 'jobs', of: { field: 'needs' } }])
		const made = chance(20)
			? { op: 'if', condition: key, then: setOf(depth - 1), else: setOf(depth - 1) }
			: { op: pick(['union', 'intersect', 'difference']), args: [setOf(depth - 1), setOf(depth - 1)] }
		return chance(40) ? named(some, made) : made
	}
	const items = chance(25) ? { items: { edit: pick([{ remove: { where: { op: 'eq', args: [{ field: 'id' }, { noun: 'k' }] } } }, { change: { set: { id: { noun: 'k' } } } }]) } } : {}
	const holds = { op: 'eq', args: [integer(1), integer(1)] }
	const listed = { type: 'list', maxItems: 2, identity: 'id', fields: { id: range(2) } }
	const jobs = { type: 'list', maxItems: 1, fields: { needs: some, to: ref } }
	if (chance(40)) {
		const held = setOf(pick([1, 2]))
		return { nouns: { items: { type: listed }, k: { type: range(2) }, held: { type: some }, other: { type: some }, jobs: { type: jobs } }, formulas, properties: { p: { followUp: { held, ...items }, holds } } } as ExpressionDefinition
	}
	const links = { type: 'list', maxItems: 1, fields: { a: { ...ref, optional: true }, b: ref } }
	const plain = { type: 'list', fields: { a: { ...range(2), optional: true }, b: range(2) } }
	const cell = (of: string, safe: boolean): Written => {
		const one = (): Written => pick([{ field: 'b', of }, { field: 'b', of }, ...(safe ? [] : [{ noun: 'k' }])])
		return pick([one, one, () => ({ op: 'if', condition: key, then: one(), else: one() }), () => ({ op: 'coalesce', args: [{ field: 'a', of }, one()] })])()
	}
	const maybe = (of: string, safe: boolean): Written => pick([() => ({ field: 'a', of }), () => ({ absent: true }), () => cell(of, safe)])()
	const unsafe = chance(50)
	const set = { a: maybe('x', !unsafe), b: cell('x', !unsafe) }
	const collect = (list: Written, record: Written): Written => ({ op: 'collect', list, as: 'x', ...(chance(30) ? { where: key } : {}), of: { record } })
	const entry = pick([
		() => ({ op: 'map', as: 'x', set }),
		() => ({ edit: { change: { as: 'x', ...(chance(50) ? { where: key } : {}), set } } }),
		() => ({ edit: { remove: { where: key }, add: [{ record: { b: unsafe ? { noun: 'k' } : { op: 'coalesce', args: [{ op: 'collect', list: 'links', as: 'y', first: true, orderBy: [{ by: { field: 'b', of: 'y' } }], of: { field: 'b', of: 'y' } }, { noun: 'k' }] } } }] } }),
		// 欄位宣告成識別欄位的型別，看不出是 ref。
		() => named(plain, { op: 'concat', args: [collect(named(plain, collect('links', set)), { a: { field: 'b', of: 'x' }, b: { field: 'b', of: 'x' } }), collect('items', { b: { field: 'id', of: 'x' } })] }),
		() => named(links, collect('links', { a: maybe('x', true), b: cell('x', true) })),
	])()
	return { nouns: { items: { type: listed }, k: { type: range(2) }, links: { type: links } }, formulas, properties: { p: { followUp: { links: entry, ...items }, holds } } } as ExpressionDefinition
}
/** {@link randomRefs} 的全部輸入。 */
export function everyRefInput({ nouns }: ExpressionDefinition): ExpressionInputs[] {
	const subsets = (values: readonly string[]): string[][] => values.reduce<string[][]>((all, value) => [...all, ...all.map(item => [...item, value])], [[]])
	return subsets(['0', '1', '2'])
		.filter(ids => ids.length <= 2)
		.flatMap((ids) => {
			const sets = subsets(ids)
			const rest: ExpressionInputs[] = 'links' in nouns
				? [[], ...ids.flatMap(b => [undefined, ...ids].map(a => [{ b, ...(a === undefined ? {} : { a }) }]))].map(links => ({ links }))
				: sets.flatMap(held => sets.flatMap(other => [[], ...sets.flatMap(needs => ids.slice(0, 1)
						.map(to => [{ needs, to }]))].map(jobs => ({ held, other, jobs }))))
			return rest.flatMap(values => ['0', '1', '2'].map((k): ExpressionInputs => ({ items: ids.map(id => ({ id })), k, ...values })))
		})
}
/**
 * 每個性質的前提多一個隨機輸入碰不到的條件（一百萬個值裡只有一個成立），和前提原本的內容無關，所以每個主張的答案不變：照原本的定義算就好。核對證明的幾組輸入（proof-audit.ts）讓這種前提成立不了，
 * 證明寫錯時會直接變成「證明了」，不會被核對擋下來。
 */
export function withRarePremise(definition: ExpressionDefinition): ExpressionDefinition {
	const rare = { op: 'eq', args: [{ op: 'mul', args: [{ noun: 'rare' }, integer(2)] }, integer(246_914)] }
	return {
		...definition,
		nouns: { ...definition.nouns, rare: { type: range(1_000_000) } },
		properties: Object.fromEntries(Object.entries(definition.properties as Record<string, Written>)
			.map(([name, property]) => [name, { ...property, assume: property.assume ? { op: 'all', args: [rare, property.assume] } : rare }])),
	} as ExpressionDefinition
}
/** {@link randomFollowUp} 的全部輸入。 */
export function everyLinkedInput(definition: ExpressionDefinition): PlainInputs[] {
	const { optional } = (definition.nouns.links as Written).type.fields.to
	return everyInput(definition, new Set())
		.flatMap(inputs => [[], ...[...(inputs.items as readonly PlainRow[]).map(row => row.id!), ...(optional ? [null] : [])].flatMap(to => [0, 1].map(a => [{ to, a }]))].map(links => ({ ...inputs, links })))
}

/** 名詞的全部輸入；`links` 只在性質用得到時才列。 */
export function everyInput(definition: ExpressionDefinition, names: ReadonlySet<string>): PlainInputs[] {
	const { type } = definition.nouns.items as Written
	const values = (declared: Written): Cell[] => [
		...(declared.type === 'enum' ? declared.values : Array.from({ length: Number(declared.max) + 1 }, (_, index) => index)),
		...(declared.optional || declared.onlyIf ? [null] : []),
	]
	const rows = Object.entries(type.fields as Record<string, Written>)
		.reduce<PlainRow[]>((known, [field, declared]) => known.flatMap(row => values(declared)
			.filter(value => !declared.onlyIf || allowed(row, declared) === (value !== null))
			.map(value => ({ ...row, [field]: value }))), [{}])
	const pairs = rows.flatMap(first => rows.filter(second => !type.identity || first[type.identity] !== second[type.identity])
		.map(second => [first, second]))
	return [[], ...rows.map(row => [row]), ...pairs].flatMap(items => [0, 1, 2].flatMap(k => names.has('links')
		? [[], ...items.map(row => [{ to: row.id! }])].map(links => ({ items, k, links }))
		: [{ items, k }]))
}
