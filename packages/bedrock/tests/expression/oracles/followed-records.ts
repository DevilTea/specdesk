// 裡面有集合的 record 沿 ref 讀、在好幾層逐筆的運算裡比，以及 record 裡面可以不給的 record：給 followed-records-comparison.unit.test.ts 用的隨機定義和輸入。值照 open-sets.ts 的 reference 算；
// 全部的輸入照型別列，和證明比。
import type { ExpressionDefinition } from '../../../src/expression/types'
import type { Inputs } from './open-sets'
import type { Random } from './optional-values'

type Written = any

const text = { type: 'text', pattern: '[ab]' }
const bit = { type: 'integer', min: '0', max: '1' }
const node = { type: 'ref', list: 'nodes' }
const setOf = (of: Written, rest: Written = {}): Written => ({ type: 'set', of, ...rest })

/** `small` 的值少到全部的輸入列得完；`wide` 的欄位多，只抽輸入。 */
export type Size = 'small' | 'wide'

/** `record` 的欄位：每一種都有集合，有的在可以不給的一層或兩層裡面，有的由別的欄位決定有沒有。 */
function fieldsOf(size: Size, random: Random): Written {
	const labels = setOf(text, { maxItems: 1 })
	const optional = { optional: true }
	const shapes: readonly (() => Written)[] = [
		() => ({ labels, n: bit }),
		() => ({ inner: { type: 'record', ...optional, fields: { marks: labels } } }),
		() => ({ inner: { type: 'record', ...optional, fields: { marks: { ...labels, ...optional } } } }),
		() => ({ kind: { type: 'enum', values: ['x', 'y'] }, labels: { ...labels, onlyIf: { kind: ['x'] } } }),
		() => ({ kind: { type: 'enum', values: ['x', 'y'] }, inner: { type: 'record', onlyIf: { kind: ['x'] }, fields: { marks: labels } } }),
		() => ({ outer: { type: 'record', ...optional, fields: { n: bit, inner: { type: 'record', ...optional, fields: { marks: setOf(bit, { maxItems: 1 }) } } } } }),
	]
	if (size === 'small')
		return random.pick(shapes)()
	const both = { ...random.pick(shapes)(), ...random.pick(shapes)() }
	return {
		// 決定別的欄位有沒有的排在前面：輸入照這個順序一個一個欄位給。
		...(both.kind ? { kind: both.kind } : {}),
		...both,
		n: bit,
		...(random.chance(50) ? { flags: { type: 'set', values: ['p', 'q'] } } : {}),
		...(random.chance(50) ? { deep: { type: 'record', ...optional, fields: { codes: setOf(bit), near: { type: 'record', fields: { marks: setOf(text, { maxItems: 2, ...optional }) } } } } } : {}),
	}
}

export function nounsOf(size: Size, random: Random): Written {
	const box = { type: 'record', fields: fieldsOf(size, random) }
	const small = size === 'small'
	const optional = (percent: number): Written => random.chance(percent) ? { optional: true } : {}
	const types: Written = {
		nodes: { type: 'list', identity: 'id', maxItems: small ? 2 : 3, fields: {
			id: small ? { type: 'enum', values: ['a', 'b'] } : { type: 'text' },
			next: { ...node, ...optional(small ? 20 : 40) },
			box,
			...(small ? {} : { spare: { ...box, optional: true }, place: { type: 'record', ...optional(50), fields: { to: node, box } } }),
		} },
		links: { type: 'list', maxItems: small ? 1 : 2, fields: { to: { ...node, ...optional(20) }, ...(small ? {} : { box }) } },
		one: box,
		two: box,
		...(small ? {} : { pocket: { ...box, optional: true } }),
	}
	return Object.fromEntries(Object.entries(types)
		.map(([name, type]) => [name, { type }]))
}

/** 由別的欄位決定、這一筆不該有的欄位。 */
function lacks(type: Written, row: Written): boolean {
	return type.onlyIf !== undefined && !Object.entries(type.onlyIf)
		.every(([key, values]) => (values as readonly string[]).includes(row[key]))
}

/** 這個型別的一個隨機的值；`ids` 是 `nodes` 每一筆的識別值。沒有值是 undefined。 */
export function randomValue(random: Random, type: Written, ids: readonly string[]): Written {
	if (type.optional && random.chance(35))
		return undefined
	switch (type.type) {
		case 'integer': return random.pick(['0', '1'])
		case 'enum': return random.pick(type.values)
		case 'ref': return random.pick(ids)
		case 'set': return ((type.values ?? (type.of.type === 'integer' ? ['0', '1'] : ['a', 'b'])) as string[]).filter(() => random.chance(45))
			.slice(0, type.maxItems ?? 2)
		case 'record': return randomRow(random, type.fields, ids)
		case 'list': return Array.from({ length: random.int(type.maxItems + 1) }, () => randomRow(random, type.fields, ids))
		default: return random.pick(['a', 'b'])
	}
}
function randomRow(random: Random, fields: Written, ids: readonly string[]): Written {
	const found: Written = {}
	for (const [key, type] of Object.entries(fields)) {
		const item = lacks(type, found) ? undefined : randomValue(random, type, ids)
		if (item !== undefined)
			found[key] = item
	}
	return found
}
/** 一組合法的隨機輸入。 */
export function randomInputs(nouns: Written, random: Random): Inputs {
	const ids = ['a', 'b', 'c'].slice(0, 1 + random.int(nouns.nodes.type.maxItems))
	return Object.fromEntries(Object.entries(nouns)
		.map(([name, { type }]: [string, Written]) => [name, name === 'nodes'
			? ids.map(id => ({ ...randomRow(random, type.fields, ids), id }))
			: randomValue(random, type, ids) ?? null]))
}

/** 這幾個名詞的每一組合法的輸入（`small`）；超過 `limit` 組時是 undefined。 */
export function everyInput(nouns: Written, used: readonly string[], limit: number): readonly Inputs[] | undefined {
	const all: Inputs[] = []
	for (const ids of [[], ['a'], ['b'], ['a', 'b']]) {
		function values(type: Written): readonly Written[] {
			const own = (): readonly Written[] => {
				switch (type.type) {
					case 'integer': return ['0', '1']
					case 'enum': return type.values
					case 'ref': return ids
					case 'set': return [[], ...(type.of.type === 'integer' ? ['0', '1'] : ['a', 'b']).map(item => [item])]
					default: return rows(type.fields)
				}
			}
			return type.optional ? [undefined, ...own()] : own()
		}
		function rows(fields: Written): readonly Written[] {
			return Object.entries(fields)
				.reduce<readonly Written[]>((found, [key, type]) => {
					const options = values(type)
					return found.flatMap(row => lacks(type, row) ? [row] : options.map(item => item === undefined ? row : { ...row, [key]: item }))
				}, [{}])
		}
		const { id: _, ...rest } = nouns.nodes.type.fields
		const options = used.map((name): readonly Written[] => {
			const { type } = nouns[name]
			if (name === 'nodes') {
				const others = rows(rest)
				return ids.reduce<readonly Written[]>((lists, id) => lists.flatMap(list => others.map(other => [...list, { id, ...other }])), [[]])
			}
			return type.type === 'list'
				? [[], ...rows(type.fields)
						.map(row => [row])]
				: values(type)
		})
		// 沒有用到清單時，每一次都相同。
		if (!used.includes('nodes') && ids.length > 0)
			break
		if (all.length + options.reduce((size, { length }) => size * length, 1) > limit)
			return undefined
		all.push(...options.reduce<readonly Inputs[]>((found, choices, index) => found.flatMap(inputs => choices.map(value => ({ ...inputs, [used[index]!]: value ?? null }))), [{}]))
	}
	return all
}

interface Around { readonly list: string, readonly as: string }

/** 一份隨機的定義。每一個比較都在一到三層逐筆的運算裡，兩邊各從任何一層讀。 */
export function randomDefinition(size: Size, random: Random): ExpressionDefinition {
	const nouns = nounsOf(size, random)
	const box = nouns.one.type
	const small = size === 'small'
	const formulas: Written = {}
	const predicates: Written = {}
	const properties: Written = {}
	let names = 0
	let running = false

	/** 從一筆走到 `record`：最多經過三個 ref。 */
	function walk({ list, as }: Around, last: readonly string[] = ['box']): Written {
		const chain = list === 'links' ? ['to'] : []
		const most = random.int(3)
		for (let step = 0; step < most; step++)
			chain.push(...(!small && random.chance(30) ? ['place', 'to'] : ['next']))
		const ends = small || last[0] !== 'box' ? [last] : [['box'], ['spare'], ['place', 'box']]
		const own = !small && list === 'links' && last[0] === 'box' && random.chance(30)
		const [field, ...follow] = own ? ['box'] : [...chain, ...random.pick(ends)]
		return { field, of: as, ...(follow.length > 0 ? { follow } : {}) }
	}
	const plain = (): Written => {
		const picked = random.pick([{ noun: 'one' }, { noun: 'two' }, ...(small ? [] : [{ noun: 'pocket' }]), ...Object.keys(formulas)
			.map(formula => ({ formula }))])
		return running && random.chance(60) ? { ...picked, run: 'followUp' } : picked
	}
	/** 一個 `record` 的運算式。 */
	function record(around: readonly Around[], left: number): Written {
		if (left <= 0 || random.chance(40))
			return around.length > 0 && random.chance(80) ? walk(random.pick(around)) : plain()
		switch (random.int(4)) {
			case 0:
			case 1: return { op: 'if', condition: condition(around, left - 1), then: record(around, left - 1), else: record(around, left - 1) }
			case 2: return { op: 'coalesce', args: [record(around, left - 1), record(around, left - 1)] }
			default: {
				// 寫出來的 `record`：每個欄位從別的 `record` 讀，可以不給的一層整層讀。
				const from = record(around, 0)
				return { record: Object.fromEntries(Object.entries(box.fields)
					.map(([key, type]: [string, Written]) => {
						if (type.optional && random.chance(20))
							return [key, { absent: true }]
						// 有條件的欄位要和決定它的欄位讀同一筆。
						const source = type.onlyIf || key === 'kind' ? from : random.pick([from, record(around, 0)])
						return [key, { ...source, follow: [...source.follow ?? [], key] }]
					})) }
			}
		}
	}
	function condition(around: readonly Around[], left: number): Written {
		if (left > 0 && random.chance(25))
			return random.chance(50) ? { op: random.pick(['all', 'any']), args: [condition(around, left - 1), condition(around, left - 1)] } : { op: 'not', args: [condition(around, left - 1)] }
		const nested = Object.entries(box.fields)
			.filter(([, type]: [string, Written]) => type.type === 'record')
			.map(([key]) => key)
		switch (random.int(6)) {
			case 0: {
				const from = record(around, 0)
				return { op: 'isPresent', args: [nested.length > 0 && random.chance(70) ? { ...from, follow: [...from.follow ?? [], random.pick(nested)] } : from] }
			}
			case 1: {
				const ids = around.filter(scope => scope.list === 'nodes')
				if (ids.length > 0)
					return { op: random.pick(['eq', 'neq']), args: [{ field: 'id', of: random.pick(ids).as }, random.chance(50) ? { field: 'id', of: random.pick(ids).as } : walk(random.pick(around), ['id'])] }
				break
			}
			default:
		}
		return { op: random.pick(['eq', 'eq', 'neq']), args: [record(around, left), record(around, left)] }
	}
	/** `levels` 層逐筆的運算。 */
	function nested(levels: number, around: readonly Around[], left: number): Written {
		if (levels === 0)
			return condition(around, left)
		const scope = { list: random.pick(['nodes', 'nodes', 'links']), as: `x${names++}` }
		return { op: random.pick(['forall', 'exists']), list: scope.list, as: scope.as, holds: nested(levels - 1, [...around, scope], left) }
	}

	for (let index = 0; index < 2; index++)
		formulas[`f${index}`] = { type: { ...box, ...(random.chance(50) ? { optional: true } : {}) }, expression: record([], 2) }
	for (let index = 0; index < 4; index++)
		predicates[`p${index}`] = { predicate: nested(small ? index % 3 : 1 + index % 3, [], small || index > 1 ? 1 : 2) }
	for (let index = 0; index < 2; index++) {
		const targets = [...new Set([random.pick(['one', 'two', 'nodes', 'one']), random.pick(['two', 'one'])])]
		const next = random.chance(50) ? { field: 'next', of: 'me' } : { op: 'if', condition: condition([{ list: 'nodes', as: 'me' }], 1), then: { field: 'next', of: 'me' }, else: { field: 'id', of: 'me' } }
		const followUp = Object.fromEntries(targets.map(noun => [noun, noun === 'nodes' ? { op: 'map', as: 'me', set: { next } } : record([], 1)]))
		const assume = random.chance(30) ? { assume: condition([], 1) } : {}
		running = true
		const parts = [condition([], 1), { predicate: `p${random.int(4)}`, run: 'followUp' }, condition([], 0)]
		running = false
		properties[`q${index}`] = { ...assume, followUp, holds: { op: random.pick(['any', 'all']), args: parts.slice(0, 1 + random.int(3)) } }
	}
	return { nouns, formulas, predicates, properties }
}
