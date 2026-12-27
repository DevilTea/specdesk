// 三值的求值（是、否、不知道）的對照：照 docs/rfc/domains/17-state-model.md §1.5 另外寫一份小的，不用 src 的任何程式。只收這裡的產生器寫得出來的運算。
// 「換成每一種可能值，結果都相同」抓不到太早說不知道、或已經決定了還往後看的錯，所以另外要這一份。
import type { ExpressionDefinition } from '../../../src/expression/types'
import type { Random } from './optional-values'

type Written = any
/** 不知道、求不出值；null 是沒有值。 */
export const [UNKNOWN, FAILED] = ['unknown', 'failed'] as const
type Result = number | boolean | null | typeof UNKNOWN | typeof FAILED

export function definition(predicate: Written): ExpressionDefinition {
	return {
		nouns: {
			a: { type: { type: 'integer', min: '0', max: '2' } },
			b: { type: { type: 'integer', min: '0', max: '2', optional: true } },
			p: { type: { type: 'boolean' } },
			q: { type: { type: 'boolean', optional: true } },
			rows: { type: { type: 'list', maxItems: 3, fields: { n: { type: 'integer', min: '0', max: '2' }, m: { type: 'integer', min: '0', max: '2', optional: true }, ok: { type: 'boolean' } } } },
		},
		predicates: { ask: { predicate } },
	}
}

const op = (name: string, ...args: Written[]): Written => ({ op: name, args })
const integer = (value: number): Written => ({ literal: { type: 'integer', value: String(value) } })
const YES = { literal: { type: 'boolean', value: true } }

function number(random: Random, depth: number, inside: boolean): Written {
	if (depth <= 0 || random.chance(25))
		return random.pick([integer(random.int(3)), { noun: 'a' }, { noun: 'b' }, ...(inside ? [{ field: 'n' }, { field: 'm' }] : [])])
	const next = (): Written => number(random, depth - 1, inside)
	switch (random.int(inside ? 5 : 8)) {
		case 0:
			return op('add', next(), next())
		case 1:
			return { op: 'div', args: [next(), next()], scale: 0, rounding: 'down' }
		case 2:
			return { op: 'if', condition: condition(random, depth - 1, inside), then: next(), else: next() }
		case 3:
			return op('coalesce', { noun: 'b' }, next())
		case 4:
			return op('max', next(), next())
		case 5:
			return { op: 'sum', list: 'rows', of: number(random, 1, true), where: condition(random, 1, true) }
		case 6:
			return { op: 'count', list: 'rows', where: condition(random, 1, true) }
		default:
			return { op: 'collect', list: 'rows', first: true, where: condition(random, 1, true), orderBy: [{ by: { field: 'n' } }], of: random.pick([{ field: 'n' }, { field: 'm' }, integer(1)]) }
	}
}
export function condition(random: Random, depth: number, inside = false): Written {
	const next = (): Written => condition(random, depth - 1, inside)
	if (depth > 0 && random.chance(60)) {
		switch (random.int(inside ? 4 : 6)) {
			case 0:
				return op('not', next())
			case 1:
			case 2:
			case 3:
				return op(random.pick(['all', 'any']), next(), next(), ...(random.chance(30) ? [next()] : []))
			default:
				return { op: random.pick(['forall', 'exists']), list: 'rows', holds: condition(random, depth - 1, true) }
		}
	}
	const value = (): Written => number(random, depth - 1, inside)
	switch (random.int(5)) {
		case 0:
			return op('eq', random.pick([{ noun: 'p' }, { noun: 'q' }, ...(inside ? [{ field: 'ok' }] : [])]), YES)
		case 1:
			return op('isPresent', random.pick([{ noun: 'b' }, { noun: 'q' }, value()]))
		case 2:
			return op('in', value(), [value(), value()])
		default:
			return op(random.pick(['eq', 'lt', 'lte']), value(), value())
	}
}

/** 照規格求值；`inputs` 的不知道是 {@link UNKNOWN}。 */
export function threeValued(node: Written, inputs: Written, row?: Written): Result {
	const go = (inner: Written, at = row): Result => threeValued(inner, inputs, at)
	const stopped = (value: Result): boolean => value === UNKNOWN || value === FAILED
	/** 由左往右，先停的算；沒有值拿來算是求不出值。 */
	const all = (nodes: readonly Written[], combine: (...values: (number | boolean)[]) => Result): Result => {
		const values: (number | boolean)[] = []
		for (const inner of nodes) {
			const value = go(inner)
			if (value === UNKNOWN || value === FAILED || value === null)
				return value ?? FAILED
			values.push(value)
		}
		return combine(...values)
	}
	/** 每一筆都看：任何一筆不知道，整個就不知道；不然有一筆求不出值，整個就求不出值。 */
	const each = (visit: (at: Written) => Result, combine: (values: readonly Result[]) => Result): Result => {
		if (inputs.rows === UNKNOWN)
			return UNKNOWN
		const values: readonly Result[] = inputs.rows.map(visit)
		return values.includes(UNKNOWN) ? UNKNOWN : values.includes(FAILED) ? FAILED : combine(values)
	}
	/** `where` 成立時 `then`；不成立是 false。 */
	const kept = (at: Written, then: () => Result): Result => {
		const holds = node.where ? go(node.where, at) : true
		return holds === true ? then() : holds
	}
	const must = (value: Result): Result => value ?? FAILED
	if (node.literal)
		return node.literal.type === 'integer' ? Number(node.literal.value) : node.literal.value
	if (node.noun)
		return inputs[node.noun]
	if (node.field)
		return row[node.field] ?? null
	const { args } = node
	switch (node.op) {
		case 'all':
		case 'any': {
			for (const arg of args) {
				const value = go(arg)
				if (value !== (node.op === 'all'))
					return value
			}
			return node.op === 'all'
		}
		case 'not':
			return all(args, value => !value)
		case 'isPresent': {
			const value = go(args[0])
			return stopped(value) ? value : value !== null
		}
		case 'if': {
			const holds = go(node.condition)
			return stopped(holds) ? holds : go(holds ? node.then : node.else)
		}
		case 'coalesce':
			return go(args[0]) ?? go(args[1])
		case 'in': {
			const value = must(go(args[0]))
			if (stopped(value))
				return value
			for (const option of args[1]) {
				const other = must(go(option))
				if (stopped(other))
					return other
				if (other === value)
					return true
			}
			return false
		}
		case 'eq':
			return all(args, (x, y) => x === y)
		case 'lt':
			return all(args, (x, y) => x < y)
		case 'lte':
			return all(args, (x, y) => x <= y)
		case 'add':
			return all(args, (x, y) => Number(x) + Number(y))
		case 'max':
			return all(args, (x, y) => Math.max(Number(x), Number(y)))
		case 'div':
			return all(args, (x, y) => y === 0 ? FAILED : Math.floor(Number(x) / Number(y)))
		case 'forall':
			return each(at => go(node.holds, at), values => values.every(value => value === true))
		case 'exists':
			return each(at => go(node.holds, at), values => values.includes(true))
		case 'count':
			return each(at => kept(at, () => 1), values => values.filter(value => value === 1).length)
		case 'sum':
			return each(at => kept(at, () => must(go(node.of, at))), values => values.reduce<number>((total, value) => total + Number(value), 0))
		case 'collect': {
			// 先看每一筆留不留，再看留下來的每一筆排序的值，最後看排在最前面的那幾筆的 `of`。
			const chosen = each(at => kept(at, () => true), () => true)
			if (chosen !== true)
				return chosen
			const rows = inputs.rows.filter((at: Written) => !node.where || go(node.where, at) === true)
			const keys: readonly Result[] = rows.map((at: Written) => go(node.orderBy[0].by, at))
			if (keys.includes(UNKNOWN))
				return UNKNOWN
			if (rows.length === 0)
				return null
			const least = Math.min(...keys.map(Number))
			const values: readonly Result[] = rows.filter((_: Written, index: number) => keys[index] === least)
				.map((at: Written) => go(node.of, at))
			return values.includes(UNKNOWN) ? UNKNOWN : values.every(value => value === values[0]) ? values[0]! : FAILED
		}
		default:
			throw new Error(`The oracle does not know ${JSON.stringify(node)}`)
	}
}

/** 一組輸入；每個值有 `chance`% 不知道。 */
export function threeValuedInputs(random: Random, chance: number): Written {
	const value = (known: () => Result): Result => random.chance(chance) ? UNKNOWN : known()
	const small = (): number => random.int(3)
	const optional = (known: () => Result) => (): Result => random.chance(30) ? null : known()
	const truth = (): boolean => random.chance(50)
	return {
		a: value(small),
		b: value(optional(small)),
		p: value(truth),
		q: value(optional(truth)),
		rows: random.chance(chance / 3) ? UNKNOWN : Array.from({ length: random.int(4) }, () => ({ n: value(small), m: value(optional(small)), ok: value(truth) })),
	}
}
/** 換成求值器的輸入寫法。 */
export function written(inputs: Written, unknown: unknown): Written {
	const value = (item: Written): unknown => item === UNKNOWN ? unknown : typeof item === 'number' ? String(item) : item
	return Object.fromEntries(Object.entries<Written>(inputs)
		.map(([name, item]) => [name, Array.isArray(item)
			? item.map(row => Object.fromEntries(Object.entries(row)
					.filter(([, cell]) => cell !== null)
					.map(([key, cell]) => [key, value(cell)])))
			: value(item)]))
}
