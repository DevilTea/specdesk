import type { ExpressionProofResult } from './proof'
import { describe, expect, it } from 'vitest'
import { getCompiled } from './definition'
import { analyzeExpressionBranches, analyzeExpressionRanges, checkExpression, defineExpression, evaluateExpression, evaluateExpressionProperty, generateExpressionMutants, getExpressionDependencies, proveExpression } from './index'

type Written = any

const int = (value: number): Written => ({ literal: { type: 'integer', value: String(value) } })
const word = (value: string): Written => ({ literal: { type: 'enum', value } })
const noun = (name: string, second = false): Written => ({ noun: name, ...(second ? { run: 'followUp' } : {}) })
const field = (name: string, of?: string): Written => ({ field: name, ...(of ? { of } : {}) })
const op = (name: string, ...args: Written[]): Written => ({ op: name, args })
const each = (list: Written, as: string, holds: Written): Written => ({ op: 'forall', list, as, holds })
const some = (list: Written, as: string, holds: Written): Written => ({ op: 'exists', list, as, holds })
const count = (list: Written, as?: string, where?: Written): Written => ({ op: 'count', list, ...(as ? { as, where } : {}) })
const again = (predicate: string): Written => ({ predicate, run: 'followUp' })
const between = (min: number, max?: number): Written => ({ type: 'integer', min: String(min), ...(max === undefined ? {} : { max: String(max) }) })
const TEXT = { type: 'text' }
const ALWAYS = op('eq', int(1), int(1))

const NOUNS: Written = {
	acl: { type: { type: 'list', identity: 'user', maxItems: 3, fields: {
		user: TEXT,
		role: { type: 'enum', values: ['OWNER', 'READER'] },
		level: between(0, 9),
		note: { type: 'text', optional: true },
		quota: { ...between(0, 5), onlyIf: { role: ['OWNER'] } },
	} } },
	links: { type: { type: 'list', maxItems: 3, fields: { to: { type: 'ref', list: 'acl' } } } },
	queue: { type: { type: 'list', ordered: true, maxItems: 4, fields: { n: between(0, 9) } } },
	orders: { type: { type: 'list', maxItems: 2, fields: { n: between(0, 9), tags: { type: 'set', of: TEXT } } } },
	who: { type: TEXT },
	x: { type: { type: 'integer' } },
	maybe: { type: { type: 'integer', optional: true } },
}
function define(followUp: Written, holds: Written = ALWAYS, { assume, ...more }: Written = {}): Written {
	return defineExpression({ nouns: NOUNS, ...more, properties: { p: { ...(assume ? { assume } : {}), followUp, holds } } })
}
function handleOf(followUp: Written, holds?: Written, more?: Written): Written {
	const result = define(followUp, holds, more)
	expect(result.diagnostics)
		.toEqual([])
	return result.data
}
function problems(followUp: Written, more?: Written): readonly (readonly [string, string, string])[] {
	return define(followUp, undefined, more).diagnostics.map((item: Written) => [item.code, item.path.slice(3)
		.join('/'), item.message])
}
const evaluate = (followUp: Written, inputs: Written, holds?: Written, more?: Written): Written => evaluateExpressionProperty(handleOf(followUp, holds, more), 'p', inputs)
const edit = (value: Written): Written => ({ acl: { edit: value } })
const row = (user: string, level = 1, more: Written = {}): Written => ({ user, role: 'READER', level: String(level), ...more })
const added = (more: Written = {}): Written => ({ record: { user: noun('who'), role: word('READER'), level: noun('x'), ...more } })

describe('evaluating edits', () => {
	it('removes, then changes what is left, then adds, all from the values before', () => {
		const followUp = edit({
			remove: { as: 'gone', where: op('eq', field('level', 'gone'), int(0)) },
			change: { as: 'kept', where: op('lte', field('level', 'kept'), int(2)), set: { level: op('add', field('level', 'kept'), count('acl')) } },
			add: [added({ level: count('acl') })],
		})
		expect(evaluate(followUp, { acl: [row('a', 0), row('b', 1), row('c', 5, { note: 'n' })], who: 'd', x: '0' }))
			// 改過之後是 0 的不會再被移除；筆數都是操作前的 3。
			.toMatchObject({ outcome: 'holds', followUp: { acl: [row('b', 4), row('c', 5, { note: 'n' }), row('d', 3)] } })
	})

	it('adds nothing from the changed values, and does not remove what change makes match', () => {
		const zero = op('eq', field('level'), int(0))
		expect(evaluate(edit({ remove: { where: zero }, change: { set: { level: int(0) } } }), { acl: [row('a', 0), row('b', 1)] }).followUp)
			.toEqual({ acl: [row('b', 0)] })
	})

	it('changes only the rows that match, and every row without where', () => {
		const inputs = { acl: [row('a'), row('b')], who: 'b' }
		const set = { level: int(7) }
		expect(evaluate(edit({ change: { as: 'e', where: op('eq', field('user', 'e'), noun('who')), set } }), inputs).followUp.acl)
			.toEqual([row('a'), row('b', 7)])
		expect(evaluate(edit({ change: { set } }), { acl: inputs.acl }))
			.toEqual(evaluate({ acl: { op: 'map', set } }, { acl: inputs.acl }))
	})

	it('keeps the order of an ordered list and adds at the end', () => {
		const queue = [3, 1, 2].map(n => ({ n: String(n) }))
		const add = [{ record: { n: int(0) } }, { record: { n: count('queue') } }]
		expect(evaluate({ queue: { edit: { remove: { where: op('eq', field('n'), int(1)) }, add } } }, { queue }).followUp.queue)
			.toEqual([3, 2, 0, 3].map(n => ({ n: String(n) })))
		// 改過的留在原本的位置。
		expect(evaluate({ queue: { edit: { change: { as: 'q', where: op('eq', { position: 'q' }, int(1)), set: { n: int(9) } }, add } } }, { queue: queue.slice(0, 2) }).followUp.queue)
			.toEqual([9, 1, 0, 2].map(n => ({ n: String(n) })))
	})

	it('replaces the whole list with a list formula', () => {
		const formulas = { kept: { type: { type: 'list', ordered: true, fields: { n: { type: 'integer' } } }, expression: { op: 'collect', list: 'queue', as: 'q', where: op('gt', field('n', 'q'), int(1)), of: { record: { n: op('add', field('n', 'q'), noun('x')) } } } } }
		const result = (x: number): Written => evaluate({ queue: { formula: 'kept' } }, { queue: [{ n: '3' }, { n: '1' }, { n: '2' }], x: String(x) }, undefined, { formulas })
		expect(result(4).followUp.queue)
			.toEqual([{ n: '7' }, { n: '6' }])
		expect(result(7))
			.toMatchObject({ outcome: 'discarded', diagnostic: { code: 'INPUT_OUT_OF_RANGE', path: ['properties', 'p', 'followUp', 'queue'], message: 'queue.n is outside 0..9' } })
	})

	it('discards inputs whose new list does not fit the noun', () => {
		const discarded = (followUp: Written, inputs: Written): string => {
			const { outcome, diagnostic } = evaluate(followUp, inputs)
			expect([outcome, diagnostic.code])
				.toEqual(['discarded', 'INPUT_OUT_OF_RANGE'])
			return diagnostic.message
		}
		const add = edit({ add: [added()] })
		expect(discarded(add, { acl: [row('a')], who: 'a', x: '1' }))
			.toBe('The identity user a is in acl more than once; identities are unique in a list')
		expect(discarded(add, { acl: [row('a'), row('b'), row('c')], who: 'd', x: '1' }))
			.toBe('acl has 4 items; its type allows at most 3')
		expect(discarded(add, { acl: [], who: 'a', x: '10' }))
			.toBe('acl.level is outside 0..9')
		expect(discarded(edit({ add: [added({ quota: int(1) })] }), { acl: [], who: 'a', x: '1' }))
			.toBe('acl.quota has a value, but it is given only when role is OWNER')
		// 只有 `change` 時和 `map` 相同，指得到哪一筆。
		expect(evaluate(edit({ change: { set: { level: noun('x') } } }), { acl: [row('a')], x: '10' }).diagnostic.path)
			.toEqual(['properties', 'p', 'followUp', 'acl', 0, 'level'])
	})

	it('discards inputs where a ref would point at a removed row', () => {
		const removed = edit({ remove: { as: 'e', where: op('eq', field('user', 'e'), noun('who')) } })
		const holds = op('gte', count('links'), int(0))
		const inputs = { acl: [row('a'), row('b')], links: [{ to: 'a' }] }
		expect(evaluate(removed, { ...inputs, who: 'a' }, holds))
			.toMatchObject({ outcome: 'discarded', diagnostic: { code: 'INPUT_INVALID', path: ['properties', 'p', 'followUp', 'links', 0, 'to'] } })
		expect(evaluate(removed, { ...inputs, who: 'b' }, holds).outcome)
			.toBe('holds')
		// 指到它的也一起移除就沒有問題。
		expect(evaluate({ ...removed, links: { edit: { remove: { as: 'l', where: op('eq', field('to', 'l'), noun('who')) } } } }, { ...inputs, who: 'a' }).followUp)
			.toMatchObject({ acl: [row('b')], links: [] })
	})

	it('has no value when a condition has none for one row, instead of treating it as false', () => {
		const failed = (value: Written, inputs: Written): readonly unknown[] => {
			const { outcome, diagnostic } = evaluate(edit(value), inputs)
			expect(outcome)
				.toBe('failed')
			return [diagnostic.code, diagnostic.path.slice(4)
				.join('/')]
		}
		const acl = [row('a', 1, { note: 'a' }), row('b', 0)]
		const [divided, noted] = [op('eq', { op: 'div', args: [int(1), field('level')], scale: 0, rounding: 'down' }, int(1)), op('eq', field('note'), field('user'))]
		expect(failed({ remove: { where: divided } }, { acl }))
			.toEqual(['DIVISION_BY_ZERO', 'edit/remove/where/args/0'])
		expect(failed({ remove: { where: noted } }, { acl }))
			.toEqual(['VALUE_ABSENT', 'edit/remove/where/args/0'])
		expect(failed({ change: { where: noted, set: { level: int(1) } } }, { acl }))
			.toEqual(['VALUE_ABSENT', 'edit/change/where/args/0'])
		expect(failed({ change: { where: noted, set: { level: int(1) } }, add: [added({ level: int(1) })] }, { acl, who: 'z' }))
			.toEqual(['VALUE_ABSENT', 'edit/change/where/args/0'])
		// 移除掉的那一筆不求 `change`。
		expect(evaluate(edit({ remove: { where: op('eq', field('level'), int(0)) }, change: { where: noted, set: { level: int(2) } } }), { acl }).followUp.acl)
			.toEqual([row('a', 2, { note: 'a' })])
	})

	it('gives optional and onlyIf fields of an added row no value unless it writes one', () => {
		const inputs = { acl: [], who: 'a', x: '1' }
		expect(evaluate(edit({ add: [added({ note: { absent: true } })] }), inputs).followUp.acl)
			.toEqual([row('a')])
		// 該有值卻沒有的是求不出值。
		expect(evaluate(edit({ add: [added({ role: word('OWNER') })] }), inputs))
			.toMatchObject({ outcome: 'failed', diagnostic: { code: 'VALUE_ABSENT', path: ['properties', 'p', 'followUp', 'acl', 'edit', 'add', 0] } })
		expect(evaluate(edit({ add: [added({ role: word('OWNER'), quota: int(2) })] }), inputs).followUp.acl)
			.toEqual([{ ...row('a'), role: 'OWNER', quota: '2' }])
		expect(evaluate(edit({ add: [added({ level: noun('maybe') })] }), { acl: [], who: 'a', maybe: null }).diagnostic)
			.toMatchObject({ code: 'VALUE_ABSENT', absent: { noun: 'maybe' } })
	})

	it('reads each part\'s own item, whatever the aliases are called', () => {
		// 三個代號互相撞名，或和節點的 key 同名，讀的還是各自的那一筆。
		const inside = (as: string, inner: string): Written => some('acl', inner, op('all', op('neq', field('user', inner), field('user', as)), op('eq', field('level', inner), field('level', as))))
		const followUp = edit({
			remove: { as: 'of', where: inside('of', 'record') },
			change: { as: 'record', where: op('not', inside('record', 'of')), set: { note: field('user', 'record') } },
		})
		expect(evaluate(followUp, { acl: [row('a', 1), row('b', 2), row('c', 1)] }).followUp.acl)
			.toEqual([row('b', 2, { note: 'b' })])
	})

	it('does not rename an alias inside literals, and does inside a record field called literal', () => {
		// 集合字面值的 `of: 'text'` 不是代號。
		const listed = op('contains', { literal: { type: 'set', of: 'text', values: ['a'] } }, field('user', 'text'))
		expect(evaluate(edit({ remove: { as: 'text', where: listed } }), { acl: [row('a'), row('b')] }).followUp.acl)
			.toEqual([row('b')])
		const nouns = { people: { type: { type: 'list', fields: { name: TEXT, tag: { type: 'record', optional: true, fields: { literal: TEXT, absent: TEXT } } } } }, who: { type: TEXT } }
		const followUp = { people: { edit: {
			remove: { as: 'gone', where: op('eq', field('name', 'gone'), noun('who')) },
			change: { as: 'p', set: { tag: { record: { literal: field('name', 'p'), absent: noun('who') } } } },
		} } }
		expect(evaluate(followUp, { people: [{ name: 'a' }, { name: 'b' }], who: 'a' }, undefined, { nouns }).followUp.people)
			.toEqual([{ name: 'b', tag: { literal: 'b', absent: 'a' } }])
	})

	it('names the field of the noun when a new row has no value, wherever the value came from', () => {
		const nouns = { ...NOUNS, hint: { type: { type: 'text', optional: true } } }
		const predicates = { noted: { predicate: each('acl', 'e', op('eq', field('note', 'e'), noun('who'))) } }
		expect(evaluate(edit({ add: [added({ note: noun('hint') })] }), { acl: [], who: 'a', x: '1', hint: null }, again('noted'), { nouns, predicates }))
			.toMatchObject({ outcome: 'failed', diagnostic: { code: 'VALUE_ABSENT', absent: { list: 'acl', field: 'note' } } })
	})

	it('stops at the first of two nouns, and at the first of two fields only without remove and add', () => {
		const [failing, outside] = [{ op: 'div', args: [int(1), noun('zero')], scale: 0, rounding: 'down' }, int(99)]
		const outcome = (followUp: Written): string => evaluate(followUp, { acl: [row('a')], queue: [{ n: '1' }], zero: '0' }, op('gte', op('add', count('acl'), op('add', count('queue'), noun('zero'))), int(0)), { nouns: { ...NOUNS, zero: { type: { type: 'integer' } } } }).outcome
		const [acl, queue] = [edit({ change: { set: { level: failing } } }), { queue: { edit: { remove: { where: op('eq', field('n'), int(5)) }, change: { set: { n: outside } } } } }]
		expect([outcome({ ...acl, ...queue }), outcome({ ...queue, ...acl })])
			.toEqual(['failed', 'discarded'])
		const set = { level: outside, quota: failing }
		expect([outcome(edit({ change: { set } })), outcome(edit({ change: { set: { quota: failing, level: outside } } }))])
			.toEqual(['discarded', 'failed'])
		expect(outcome(edit({ remove: { where: op('eq', field('level'), int(9)) }, change: { set } })))
			.toBe('failed')
	})

	it('edits lists whose items have sets with change only', () => {
		const change = { as: 'o', where: op('contains', { field: 'tags', of: 'o' }, noun('who')), set: { n: int(2) } }
		expect(evaluate({ orders: { edit: { change } } }, { orders: [{ n: '1', tags: ['a'] }, { n: '1', tags: [] }], who: 'a' }).followUp.orders)
			.toEqual([{ n: '2', tags: ['a'] }, { n: '1', tags: [] }])
	})
})

describe('checking edits', () => {
	it('reads the edit of a followUp strictly', () => {
		const shape = 'Expected { edit: { remove?: { as?, where }, change?: { as?, where?, set }, add?: [{ record }, ...] } } with at least one of them'
		expect(problems(edit({})))
			.toEqual([['SHAPE_INVALID', 'acl', shape]])
		expect(problems({ acl: { edit: { remove: { where: ALWAYS } }, op: 'map' } }))
			.toEqual([['SHAPE_INVALID', 'acl', shape]])
		expect(problems(edit({ replace: [] })))
			.toEqual([['SHAPE_INVALID', 'acl', shape]])
		expect(problems(edit({ add: [] })))
			.toEqual([['SHAPE_INVALID', 'acl/edit/add', 'Expected a list of at least one { record: { <field>: <expression> } }']])
		expect(problems(edit({ add: [noun('who')] })))
			.toEqual([['SHAPE_INVALID', 'acl/edit/add/0', 'Expected { record: { <field>: <expression> } }']])
		expect(problems(edit({ change: { set: {} } })))
			.toEqual([['SHAPE_INVALID', 'acl/edit/change', 'Expected { as?: <item>, where?: <predicate>, set: { <field>: <expression> } } with at least one field']])
		expect(problems(edit({ remove: {} })))
			.toMatchObject([['SHAPE_INVALID', expect.stringContaining('acl/edit/remove'), expect.any(String)]])
	})

	it('checks what an added row gives', () => {
		expect(problems(edit({ add: [{ record: { user: noun('who'), rank: int(1), level: noun('who') } }] })))
			.toEqual(expect.arrayContaining([
				['UNKNOWN_FIELD', 'acl/edit/add/0', 'Unknown field "rank": the item has user, role, level, note, quota'],
				['TYPE_MISMATCH', 'acl/edit/add/0', 'The record has no role, which the item requires'],
			]))
		// 新增的一筆沒有「這一筆」可以讀。
		expect(problems(edit({ add: [added({ level: field('level') })] })))
			.toMatchObject([['FIELD_OUTSIDE_LIST', 'acl/edit/add/0/record/level', expect.any(String)]])
	})

	it('only edits and replaces lists', () => {
		expect(problems({ x: { edit: { remove: { where: ALWAYS } } } }))
			.toEqual([['TYPE_MISMATCH', 'x', 'x is not a list']])
		const how = 'acl is a list; use map or edit, or { formula: <list formula> } to replace all of it'
		expect(problems({ acl: noun('links') }))
			.toEqual([['TYPE_MISMATCH', 'acl', how]])
		expect(problems({ acl: { formula: 'one' } }, { formulas: { one: { type: { type: 'integer' }, expression: int(1) } } }))
			.toEqual([['TYPE_MISMATCH', 'acl', how]])
	})

	it('needs an ordered formula for an ordered list', () => {
		const formulas = { all: { type: { type: 'list', fields: { n: { type: 'integer' } } }, expression: { op: 'collect', list: 'queue' } } }
		expect(problems({ queue: { formula: 'all' } }, { formulas }))
			.toEqual([['TYPE_MISMATCH', 'queue', 'The order of the items of queue is part of its value, but the order of the items of all is not; declare "ordered": true on the type of all']])
		expect(problems(edit({ change: { as: 'e', where: op('eq', { position: 'e' }, int(1)), set: { level: int(1) } } })))
			.toMatchObject([['TYPE_MISMATCH', 'acl/edit/change/where/args/0', expect.stringContaining('an item has no position')]])
	})

	it('does not remove or add items that hold sets yet', () => {
		const message = 'Items cannot be removed from or added to orders yet, because tags holds a list or a set of text, integers or refs inside each item; use change or map, which keep it as it is'
		expect(problems({ orders: { edit: { remove: { where: op('eq', field('n'), int(1)) } } } }))
			.toEqual([['TYPE_MISMATCH', 'orders/edit/remove', message]])
		expect(problems({ orders: { edit: { add: [{ record: { n: int(1), tags: { literal: { type: 'set', of: 'text', values: ['a'] } } } }] } } }))
			.toEqual([['TYPE_MISMATCH', 'orders/edit/add', message]])
		// 沒有集合的清單公式換掉裝集合的名詞。
		const formulas = { plain: { type: { type: 'list', fields: { n: { type: 'integer' } } }, expression: { op: 'collect', list: 'queue' } } }
		expect(problems({ orders: { formula: 'plain' } }, { formulas }))
			.toEqual([['TYPE_MISMATCH', 'orders', message]])
	})

	it('checks that the rows of the formula fit the noun', () => {
		const nouns = { rows: { type: { type: 'list', fields: { n: { type: 'decimal', scale: 1 }, note: { type: 'text', optional: true } } } } }
		const replaced = (fields: Written, record: Written): readonly unknown[] => problems({ rows: { formula: 'made' } }, { nouns, formulas: { made: { type: { type: 'list', fields }, expression: { op: 'collect', list: 'rows', as: 'r', of: { record } } } } })
		const [n, exact] = [field('n', 'r'), { type: 'decimal', scale: 1 }]
		expect(replaced({ n: exact }, { n }))
			.toEqual([])
		expect(replaced({ n: { type: 'decimal', scale: 2 } }, { n }))
			.toMatchObject([['SCALE_MISMATCH', 'rows', expect.any(String)]])
		expect(replaced({ n: { type: 'boolean' } }, { n: { literal: { type: 'boolean', value: true } } }))
			.toMatchObject([['TYPE_MISMATCH', 'rows', expect.any(String)]])
		expect(replaced({ note: { type: 'text' } }, { note: { literal: { type: 'text', value: 'a' } } }))
			.toEqual([['TYPE_MISMATCH', 'rows', 'The record has no n, which the item requires']])
		expect(replaced({ n: exact, more: exact }, { n, more: n }))
			.toEqual([['UNKNOWN_FIELD', 'rows', 'Unknown field "more": the item has n, note']])
	})

	it('says that edits, not only records, are written out when the definition grows too much', () => {
		const fields = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`f${index}`, between(0, 9)]))
		const where = op('any', ...Array.from({ length: 800 }, (_, index) => op('eq', field('f0', 'x'), int(index % 10))))
		const set = Object.fromEntries(Object.keys(fields)
			.map(name => [name, int(1)]))
		const definition = { nouns: { wide: { type: { type: 'list', fields } } }, properties: { p: { followUp: { wide: { edit: { change: { as: 'x', where, set } } } }, holds: ALWAYS } } }
		expect(defineExpression(definition as Written, { limits: { maxNodes: 5_000 } }).diagnostics)
			.toEqual([{ code: 'DEFINITION_LIMIT', severity: 'incomplete', path: [], message: 'The definition exceeds its node or depth limit once its edits are written out field by field; the where of a change is repeated for every field it sets' }])
	})

	it('does not list the nouns that only an edit reads as simplified away', () => {
		// 改寫集合時真的化簡掉的名詞會多一個讀它的條件；`queue` 還在 `remove` 裡用。
		const tags = { type: { type: 'set', of: TEXT } }
		const handle = handleOf({ ...edit({ remove: { as: 'e', where: some('queue', 'q', op('eq', field('n', 'q'), field('level', 'e'))) } }), tags: op('union', noun('tags'), noun('tags')) }, ALWAYS, { nouns: { ...NOUNS, tags } })
		const { properties } = getCompiled(handle)!.lowered!.definition as Written
		expect(JSON.stringify(properties.p.holds))
			.not
			.toContain('"reads":"queue"')
	})

	it('shows only authored names in dependencies, ranges, branches and mutants', () => {
		const definition = { nouns: NOUNS, predicates: { low: { predicate: each('acl', 'e', op('lte', field('level', 'e'), int(5))) } }, properties: { p: { assume: { predicate: 'low' }, followUp: edit({ remove: { as: 'e', where: op('eq', field('user', 'e'), noun('who')) }, add: [added()] }), holds: again('low') } } }
		const handle = (defineExpression(definition) as Written).data
		const results = [getExpressionDependencies(handle), analyzeExpressionRanges(handle), analyzeExpressionBranches(handle), generateExpressionMutants(handle)]
		expect(JSON.stringify(results))
			.not
			.toMatch(/#(?:next|row|one)/)
		expect(JSON.stringify(checkExpression(handle, { kind: 'property', property: 'p' })))
			.not
			.toContain('#')
	})
})

describe('proving claims about edits', () => {
	const prove = (followUp: Written, holds: Written, more?: Written, kind: Written = 'property'): ExpressionProofResult => proveExpression(handleOf(followUp, holds, more), { kind, property: 'p' })
	const isNew = op('not', some('acl', 'e', op('eq', field('user', 'e'), noun('who'))))
	const predicates = {
		low: { predicate: each('acl', 'e', op('lte', field('level', 'e'), int(5))) },
		gone: { predicate: each('acl', 'e', op('neq', field('user', 'e'), noun('who'))) },
		oneOwner: { predicate: op('eq', count('acl', 'e', op('eq', field('role', 'e'), word('OWNER'))), int(1)) },
	}
	const remove = { as: 'e', where: op('eq', field('user', 'e'), noun('who')) }

	it('proves that every row still fits, and what remove leaves', () => {
		const change = { as: 'e', where: op('eq', field('user', 'e'), noun('who')), set: { level: noun('x') } }
		expect(prove(edit({ change }), again('low'), { predicates, assume: op('all', { predicate: 'low' }, op('lte', noun('x'), int(5))) }))
			.toMatchObject({ status: 'proved' })
		expect(prove(edit({ change }), again('low'), { predicates, assume: { predicate: 'low' } }))
			.toMatchObject({ status: 'counterexample' })
		expect(prove(edit({ remove }), again('gone'), { predicates }))
			.toMatchObject({ status: 'proved' })
		expect(prove(edit({ remove, change }), again('low'), { predicates, assume: { predicate: 'low' } }))
			// 要改的那一筆已經移除了。
			.toMatchObject({ status: 'proved' })
	})

	it('proves counts after adding, and finds what breaks them', () => {
		const more = { predicates, formulas: { size: { type: { type: 'integer' }, expression: count('acl') } } }
		const size = (difference: number): Written => op('eq', { formula: 'size', run: 'followUp' }, op('add', { formula: 'size' }, int(difference)))
		expect(prove(edit({ add: [added()] }), size(1), more))
			// 已經有的識別值不算數，所以不用寫前提。
			.toMatchObject({ status: 'proved' })
		expect(prove(edit({ add: [added()] }), size(2), more))
			.toMatchObject({ status: 'counterexample' })
		expect(prove(edit({ add: [added()] }), again('oneOwner'), { predicates, assume: op('all', { predicate: 'oneOwner' }, isNew) }))
			.toMatchObject({ status: 'proved' })
		expect(prove(edit({ remove }), again('oneOwner'), { predicates, assume: { predicate: 'oneOwner' } }))
			.toMatchObject({ status: 'counterexample' })
	})

	it('asks whether every condition and added value can be computed', () => {
		const noted = op('eq', field('note', 'e'), noun('who'))
		expect(prove(edit({ remove: { as: 'e', where: noted } }), ALWAYS, undefined, 'given'))
			.toMatchObject({ status: 'counterexample' })
		expect(prove(edit({ remove: { as: 'e', where: op('all', op('isPresent', field('note', 'e')), noted) } }), ALWAYS, undefined, 'given'))
			.toMatchObject({ status: 'proved' })
		expect(prove(edit({ add: [added({ level: noun('maybe') })] }), ALWAYS, undefined, 'given'))
			.toMatchObject({ status: 'counterexample', inputs: { maybe: null } })
		// 放不進範圍的不是求不出值。
		expect(prove(edit({ add: [added()] }), ALWAYS, undefined, 'given'))
			.toMatchObject({ status: 'proved' })
	})

	it('does not follow a ref that the edit wrote', () => {
		// 沿清單公式的 ref 讀，每一筆各自去對；兩份清單各 2 筆在預設的上限內證得完。
		const small = (name: string): Written => ({ type: { ...NOUNS[name].type, maxItems: 2 } })
		const follows = { nouns: { ...NOUNS, acl: small('acl'), links: small('links') }, predicates: { low: { predicate: each('links', 'l', op('lte', { field: 'to', of: 'l', follow: ['level'] }, int(5))) } }, assume: { predicate: 'low' } }
		const add = { links: { edit: { add: [{ record: { to: noun('who') } }] } } }
		// 新增的 ref 可能指不到任何一筆：不能當成不存在，也不能證明。
		expect(prove(add, again('low'), follows))
			.toMatchObject({ status: 'incomplete', reason: 'unsupported' })
		expect(prove({ links: { edit: { remove: { as: 'l', where: op('eq', field('to', 'l'), noun('who')) } } } }, again('low'), follows))
			.toMatchObject({ status: 'proved' })
		// 前提用區間就知道不會成立，不用解；核對證明時會算到指不到的 ref，不能出錯。
		expect(prove(add, again('low'), { ...follows, assume: op('lt', count('links'), int(0)) }, 'vacuous').status)
			.toBe('proved')
	})

	it('does not follow a ref that the edit wrote through a list formula either, and still follows the copied ones', () => {
		const small = (name: string, fields: Written = {}): Written => ({ type: { ...NOUNS[name].type, maxItems: 2, fields: { ...NOUNS[name].type.fields, ...fields } } })
		const more = {
			nouns: { ...NOUNS, acl: small('acl'), links: small('links', { n: between(0, 9) }) },
			formulas: { targets: { type: { type: 'list', fields: { to: { type: 'ref', list: 'acl' } } }, expression: { op: 'collect', list: 'links', as: 'l', of: { record: { to: field('to', 'l') } } } } },
			predicates: { low: { predicate: each({ formula: 'targets' }, 't', op('lte', { field: 'to', of: 't', follow: ['level'] }, int(5))) } },
			assume: { predicate: 'low' },
		}
		expect(prove({ links: { edit: { add: [{ record: { to: noun('who'), n: int(1) } }] } } }, again('low'), more))
			.toMatchObject({ status: 'incomplete', reason: 'unsupported' })
		// 改的是別的欄位，ref 還是原本的那一個。
		expect(prove({ links: { edit: { remove: { as: 'l', where: op('eq', field('n', 'l'), int(0)) }, change: { set: { n: int(1) } } } } }, again('low'), more))
			.toMatchObject({ status: 'proved' })
	})

	it('proves a claim that every input discards, which only vacuous shows', () => {
		// docs/expression/README.md 的例子：移除之後 `access` 的 ref 一定指不到，每一組都不算數。
		const nouns = { users: { type: { type: 'list', identity: 'id', maxItems: 2, fields: { id: TEXT } } }, access: { type: { type: 'list', maxItems: 2, fields: { user: { type: 'ref', list: 'users' } } } }, who: { type: TEXT } }
		const predicates = { hasWho: { predicate: some('access', 'a', op('eq', field('user', 'a'), noun('who'))) } }
		const handle = handleOf({ users: { edit: { remove: { as: 'u', where: op('eq', field('id', 'u'), noun('who')) } } } }, again('hasWho'), { nouns, predicates, assume: { predicate: 'hasWho' } })
		expect(checkExpression(handle, { kind: 'property', property: 'p' }))
			.toMatchObject({ status: 'proved' })
		expect(proveExpression(handle, { kind: 'vacuous', property: 'p' }))
			.toMatchObject({ status: 'incomplete', reason: 'unconfirmed' })
		expect(evaluateExpressionProperty(handle, 'p', { users: [{ id: 'a' }], access: [{ user: 'a' }], who: 'a' }))
			.toMatchObject({ outcome: 'discarded', diagnostic: { code: 'INPUT_INVALID' } })
	})

	it('does not use the referential integrity of the new lists, and says so', () => {
		const holds = op('eq', count('links'), int(0))
		const all = edit({ remove: { where: ALWAYS } })
		// 全部移除之後，還有 ref 的輸入都不算數，所以成立；證明不知道，不會證，也不會給假的反例。
		expect(prove(all, holds))
			.toMatchObject({ status: 'incomplete', reason: 'unconfirmed' })
	})

	it('needs maxItems, like map', () => {
		const { maxItems: _, ...open } = NOUNS.acl.type
		const more = { nouns: { ...NOUNS, acl: { type: open } }, predicates, assume: { predicate: 'oneOwner' } }
		const kept = edit({ add: [added()] })
		expect(prove(kept, again('oneOwner'), more))
			.toMatchObject({ status: 'incomplete', reason: 'unbounded-list' })
		expect(checkExpression(handleOf(kept, again('oneOwner'), more), { kind: 'property', property: 'p' }, { samples: 50 }))
			.toMatchObject({ status: 'sampled', bounded: { size: expect.any(Number) } })
	})
})

describe('nouns that belong to the source inputs only', () => {
	const ref = { type: 'ref', list: 'acl' }
	const user = field('user', 'e')
	/** 一次呼叫的參數指到要移除的筆：名詞的型別、指到 `a` 的值、`where`，和操作後沿著它的 ref 讀 `level` 的 Predicate（集合沒有）。 */
	const PICKS: readonly (readonly [string, Written, Written, Written, Written?])[] = [
		['a set of refs', { type: 'set', of: ref }, ['a'], op('contains', noun('picked'), user)],
		['an optional set of refs', { type: 'set', of: ref, optional: true }, ['a'], op('contains', { op: 'coalesce', args: [noun('picked'), { literal: { type: 'set', values: [] } }] }, user)],
		['a list with a ref', { type: 'list', fields: { to: ref } }, [{ to: 'a' }], some('picked', 's', op('eq', field('to', 's'), user)), { field: 'to', of: 's', follow: ['level'] }],
		['a ref in a record', { type: 'list', fields: { at: { type: 'record', fields: { to: ref } } } }, [{ at: { to: 'a' } }], some('picked', 's', op('eq', { field: 'at', of: 's', follow: ['to'] }, user)), { field: 'at', of: 's', follow: ['to', 'level'] }],
		['a ref in an inner list', { type: 'list', fields: { lines: { type: 'list', maxItems: 2, fields: { to: ref } } } }, [{ lines: [{ to: 'a' }] }], some('picked', 'o', some(field('lines', 'o'), 's', op('eq', field('to', 's'), user)))],
	]
	const sized = (type: Written, maxItems?: number): Written => maxItems === undefined || type.type === 'set' ? type : { ...type, maxItems }
	const build = (type: Written, where: Written, holds: Written, more: Written = { sourceOnly: ['picked'] }, size: number | undefined = 3): Written => {
		const { maxItems: _, ...acl } = NOUNS.acl.type
		return defineExpression({ nouns: { ...NOUNS, acl: { type: sized(acl, size) }, picked: { type: sized(type, size) } }, predicates: { after: { predicate: holds } }, properties: { p: { followUp: edit({ remove: { as: 'e', where } }), ...more, holds: again('after') } } })
	}
	const handle = (...args: Parameters<typeof build>): Written => {
		const result = build(...args)
		expect(result.diagnostics)
			.toEqual([])
		return result.data
	}
	const inputs = (picked: Written): Written => ({ acl: [row('a'), row('b')], picked })
	const property = { kind: 'property', property: 'p' } as const
	const gone = (where: Written): Written => ({ op: 'forall', list: 'acl', as: 'e', holds: op('not', where) })

	it.each(PICKS)('does not check the refs of %s after the change, and still checks them before', (_, type, picked, where) => {
		const defined = handle(type, where, gone(where))
		expect(evaluateExpressionProperty(defined, 'p', inputs(picked)))
			.toMatchObject({ outcome: 'holds', followUp: { acl: [row('b')], picked } })
		expect(evaluateExpressionProperty(defined, 'p', inputs(JSON.parse(JSON.stringify(picked)
			.replace('"a"', '"z"')))))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_INVALID' }] })
		// 沒有寫的時候和以前相同。
		expect(evaluateExpressionProperty(handle(type, where, gone(where), {}), 'p', inputs(picked)))
			.toMatchObject({ outcome: 'discarded', diagnostic: { code: 'INPUT_INVALID' } })
	})

	it.each(PICKS)('proves and refutes claims after removing what %s points to', (_, type, _picked, where) => {
		expect(checkExpression(handle(type, where, gone(where)), property))
			.toMatchObject({ status: 'proved' })
		expect(proveExpression(handle(type, where, gone(where)), { kind: 'vacuous', property: 'p' }))
			.toMatchObject({ status: 'counterexample' })
		for (const size of [3, undefined]) {
			const refuted = checkExpression(handle(type, where, op('gte', count('acl'), int(1)), { sourceOnly: ['picked'], assume: op('gte', count('acl'), int(1)) }, size), property) as Written
			expect(refuted.status, String(size))
				.toBe('counterexample')
			expect(refuted.inputs.acl.length, String(size))
				.toBeGreaterThan(0)
			expect(refuted.followUp.acl)
				.toEqual([])
		}
	})

	it.each(PICKS.filter(([, , , , level]) => level))('has no value along %s to a removed item, and never proves a claim there', (_, type, picked, where, level) => {
		// 走得到的筆一定成立，所以抽樣也找不到反例；移除的筆求不出值，不能說證明了。
		const defined = handle(type, where, each('picked', 's', op('gte', level, int(0))))
		expect(evaluateExpressionProperty(defined, 'p', inputs(picked)))
			.toMatchObject({ outcome: 'failed', diagnostic: { code: 'INPUT_INVALID' } })
		expect(proveExpression(defined, property))
			.toMatchObject({ status: 'incomplete', reason: 'unsupported' })
		expect(checkExpression(defined, property).status)
			.not.toBe('proved')
		// 問求不求得出值時，指到移除的筆的那組輸入就是反例。
		expect(checkExpression(defined, { kind: 'defined', property: 'p' }))
			.toMatchObject({ status: 'counterexample', diagnostic: { code: 'INPUT_INVALID' } })
		expect(proveExpression(defined, { kind: 'defined', property: 'p' }).status)
			.not.toBe('proved')
	})

	it('still checks the refs of the other nouns, and identities', () => {
		const [, , , where] = PICKS[0]!
		const defined = handle(PICKS[0]![1], where, each('links', 'l', op('gte', field('to', 'l'), field('to', 'l'))))
		expect(evaluateExpressionProperty(defined, 'p', { ...inputs(['a']), links: [{ to: 'a' }] }))
			.toMatchObject({ outcome: 'discarded', diagnostic: { path: ['properties', 'p', 'followUp', 'links', 0, 'to'] } })
	})

	it('is written next to a followUp that does not change the noun', () => {
		const [, type, , where] = PICKS[0]!
		const problem = (more: Written): Written => build(type, where, ALWAYS, more).diagnostics.map((item: Written) => [item.code, item.path.slice(2)
			.join('/')])
		for (const sourceOnly of [[], 'picked', ['picked', 'picked'], [1]]) {
			expect(problem({ sourceOnly }), JSON.stringify(sourceOnly))
				.toEqual([['SHAPE_INVALID', 'sourceOnly']])
		}
		expect(problem({ sourceOnly: ['acl'] }))
			.toEqual([['SHAPE_INVALID', 'sourceOnly/0']])
		expect(problem({ sourceOnly: ['picked', 'nothing'] }))
			.toEqual([['UNKNOWN_NOUN', 'sourceOnly/1']])
		expect((defineExpression({ nouns: NOUNS, properties: { p: { sourceOnly: ['links'], holds: ALWAYS } } }) as Written).diagnostics)
			.toMatchObject([{ code: 'SHAPE_INVALID', path: ['properties', 'p', 'sourceOnly'] }])
	})

	it.each(PICKS)('evaluates definitions on values after the change, with %s from before it', (_, type, picked, where, level) => {
		const defined = handle(type, where, level ? op('any', gone(where), each('picked', 's', op('gte', level, int(0)))) : gone(where))
		const after = { acl: [row('b')], picked }
		expect(evaluateExpression(defined, after))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_INVALID' }] })
		expect(evaluateExpression(defined, after, { sourceOnly: ['picked'] }))
			.toMatchObject({ success: true, predicates: { after: { status: 'value', value: true } } })
		if (level) {
			expect(evaluateExpression(handle(type, where, each('picked', 's', op('gte', level, int(0)))), after, { sourceOnly: ['picked'] }))
				.toMatchObject({ success: true, predicates: { after: { status: 'failed', diagnostic: { code: 'INPUT_INVALID' } } } })
		}
		expect(evaluateExpression(defined, after, { sourceOnly: ['nothing'] }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID', path: ['sourceOnly', 'nothing'] }] })
		// 識別值重複照樣報。
		expect(evaluateExpression(defined, { acl: [row('b'), row('b')], picked: ['set'].includes(type.type) ? [] : picked }, { sourceOnly: ['picked', 'acl'] }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_INVALID', path: ['acl', 1, 'user'] }] })
	})
})
