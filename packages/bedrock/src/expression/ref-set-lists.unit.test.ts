// 指到不同清單的識別值不能一起算（D551 (12)）：兩個識別值的集合的聯集、交集、差集、包含，和拿一個識別值去問另一份清單的集合。
import type { ExpressionDefinition } from './types'
import { describe, expect, it } from 'vitest'
import { defineExpression, evaluateExpression } from './index'

type Written = any

const TEXT = { type: 'text' }
const TIER = { type: 'enum', values: ['a', 'b'] }
const ref = (list: string): Written => ({ type: 'ref', list })
const setOf = (of: Written, rest: Written = {}): Written => ({ type: 'set', of, ...rest })
const noun = (name: string, ...follow: string[]): Written => ({ noun: name, ...(follow.length > 0 ? { follow } : {}) })
const field = (name: string, of?: string, ...follow: string[]): Written => ({ field: name, ...(of ? { of } : {}), ...(follow.length > 0 ? { follow } : {}) })
const op = (name: string, ...args: Written[]): Written => ({ op: name, args })
const texts = (...values: string[]): Written => ({ literal: { type: 'set', of: 'text', values } })
const text = (value: string): Written => ({ literal: { type: 'text', value } })
const when = (then: Written, other: Written): Written => ({ op: 'if', condition: op('eq', noun('flag'), { literal: { type: 'boolean', value: true } }), then, else: other })
const each = (list: Written, as: string, holds: Written): Written => ({ op: 'forall', list, as, holds })
const first = (list: Written, of: Written): Written => ({ op: 'collect', list, first: true, as: 'one', orderBy: [{ by: of }], of })
const list = (fields: Written, rest: Written = {}): Written => ({ type: 'list', identity: 'id', maxItems: 2, fields: { id: TEXT, ...fields }, ...rest })

const NOUNS: Written = {
	flag: { type: { type: 'boolean' } },
	word: { type: TEXT },
	tags: { type: setOf(TEXT) },
	skills: { type: list({}) },
	projects: { type: list({ needs: setOf(ref('skills')), lead: { ...ref('people'), optional: true } }) },
	held: { type: setOf(ref('skills')) },
	wanted: { type: setOf(ref('skills'), { optional: true }) },
	joined: { type: setOf(ref('projects')) },
	people: { type: list({
		skills: setOf(ref('skills')),
		projects: setOf(ref('projects')),
		best: ref('skills'),
		main: ref('projects'),
		visits: { type: 'list', identity: 'id', maxItems: 2, fields: { id: TEXT, project: ref('projects'), used: setOf(ref('skills')) } },
		card: { type: 'record', fields: { skill: ref('skills'), project: ref('projects') } },
	}) },
	ports: { type: list({}, { fields: { id: { type: 'integer' } } }) },
	hosts: { type: list({}, { fields: { id: { type: 'integer' } } }) },
	opened: { type: setOf(ref('ports')) },
	used: { type: setOf(ref('hosts')) },
	prices: { type: list({}, { fields: { id: TIER } }) },
	limits: { type: list({}, { fields: { id: TIER } }) },
	priced: { type: setOf(ref('prices')) },
	limited: { type: setOf(ref('limits')) },
	tier: { type: TIER },
	tiers: { type: { type: 'set', values: ['a', 'b'] } },
}
function issues(rest: Written): string[] {
	return defineExpression({ nouns: NOUNS, ...rest } as ExpressionDefinition)
		.diagnostics
		.map(({ code, path, message }) => `${code} ${path.join('.')} ${message}`)
}
const predicate = (value: Written, more: Written = {}): string[] => issues({ predicates: { p: { predicate: value } }, ...more })

const SETS = 'Cannot combine identities of skills with identities of projects: they belong to different lists. To combine them as plain text, declare one of them as a set of text; a formula of that type takes its values'
const ASKED = 'Cannot look for an identity of projects in a set of identities of skills: they belong to different lists. To compare them as plain text, declare the set as a set of text; a formula of that type takes its values'

describe('sets of refs to different lists', () => {
	it.each(['union', 'intersect', 'difference'])('are not combined with %s', (name) => {
		expect(predicate(op('isEmpty', op(name, noun('held'), noun('joined')))))
			.toEqual([`TYPE_MISMATCH predicates.p.predicate.args.0 ${SETS}`])
	})

	it('are not compared with subset, wherever they come from', () => {
		expect(predicate(op('subset', noun('held'), noun('joined'))))
			.toEqual([`TYPE_MISMATCH predicates.p.predicate ${SETS}`])
		expect(predicate(each('people', 'p', op('subset', field('skills', 'p'), field('projects', 'p')))))
			.toEqual([`TYPE_MISMATCH predicates.p.predicate.holds ${SETS}`])
		expect(predicate(op('subset', { op: 'unionOver', list: 'people', of: field('skills') }, noun('joined'))))
			.toEqual([`TYPE_MISMATCH predicates.p.predicate ${SETS}`])
		expect(predicate(op('subset', { formula: 'f' }, noun('joined')), { formulas: { f: { type: setOf(ref('skills')), expression: noun('held') } } }))
			.toEqual([`TYPE_MISMATCH predicates.p.predicate ${SETS}`])
		expect(predicate(op('eq', { record: { a: noun('held') } }, { record: { a: noun('joined') } })))
			.toEqual([`TYPE_MISMATCH predicates.p.predicate Field a: ${SETS}`])
	})

	it('stay sets of refs after an operator, so a longer expression is checked too', () => {
		expect(predicate(op('subset', op('union', noun('held'), noun('wanted')), noun('joined'))))
			.toEqual([`TYPE_MISMATCH predicates.p.predicate ${SETS}`])
		expect(predicate(op('subset', op('intersect', noun('tags'), noun('held')), noun('joined'))))
			.toEqual([`TYPE_MISMATCH predicates.p.predicate ${SETS}`])
		expect(predicate(op('subset', op('difference', noun('held'), noun('tags')), noun('joined'))))
			.toEqual([`TYPE_MISMATCH predicates.p.predicate ${SETS}`])
	})

	it('names the kind of plain values for integers and enum values', () => {
		expect(predicate(op('subset', noun('opened'), noun('used'))))
			.toEqual(['TYPE_MISMATCH predicates.p.predicate Cannot combine identities of ports with identities of hosts: they belong to different lists. To combine them as plain integers, declare one of them as a set of integers; a formula of that type takes its values'])
		expect(predicate(op('subset', noun('priced'), noun('limited'))))
			.toEqual(['TYPE_MISMATCH predicates.p.predicate Cannot combine identities of prices with identities of limits: they belong to different lists. To combine them as plain enum values, declare both as sets of enum values'])
		expect(predicate(each('limits', 'l', op('contains', noun('priced'), field('id', 'l')))))
			.toEqual(['TYPE_MISMATCH predicates.p.predicate.holds Cannot look for an identity of limits in a set of identities of prices: they belong to different lists. To compare them as plain enum values, declare the set as a set of enum values'])
	})

	it('are checked branch by branch when an if chooses the set', () => {
		// 選哪一份清單的集合不是一起算；拿去比時每一支各自要對得上。
		expect(predicate(op('isEmpty', when(noun('held'), noun('joined')))))
			.toEqual([])
		expect(predicate(op('subset', when(noun('held'), noun('joined')), when(noun('wanted'), noun('joined')))))
			.toEqual([])
		expect(predicate(op('subset', when(noun('held'), noun('joined')), noun('held'))))
			.toEqual([`TYPE_MISMATCH predicates.p.predicate ${SETS.replace('skills', '#')
				.replace('projects', 'skills')
				.replace('#', 'projects')}`])
		expect(predicate(op('subset', noun('joined'), op('coalesce', noun('wanted'), noun('held')))))
			.toEqual([`TYPE_MISMATCH predicates.p.predicate ${SETS.replace('skills', '#')
				.replace('projects', 'skills')
				.replace('#', 'projects')}`])
		// 沒有寫成一般文字的集合時，選出來的還是識別值，不能當成某一份清單的。
		expect(issues({ formulas: { f: { type: setOf(ref('skills')), expression: when(noun('held'), noun('joined')) } } }))
			.toEqual([expect.stringContaining('Each value of the formula is the identity of an item of skills')])
	})
})

describe('an identity looked for in a set of refs to another list', () => {
	it.each([
		['a ref field', each('people', 'p', op('contains', noun('held'), field('main', 'p'))), '.holds'],
		['the identity of an item', each('projects', 'p', op('contains', noun('held'), field('id', 'p'))), '.holds'],
		['a ref inside a record', each('people', 'p', op('contains', noun('held'), field('card', 'p', 'project'))), '.holds'],
		['an identity read along a ref', each('people', 'p', op('contains', noun('held'), field('main', 'p', 'id'))), '.holds'],
		['a ref inside a list inside an item', each('people', 'p', each({ field: 'visits', of: 'p' }, 'v', op('contains', field('used', 'v'), field('project', 'v')))), '.holds.holds'],
		['one side of an if', each('people', 'p', op('contains', noun('held'), when(field('best', 'p'), field('main', 'p')))), '.holds'],
		['the first item', op('contains', noun('held'), first('projects', field('id', 'one'))), ''],
	])('is a type error: %s', (_, value, at) => {
		expect(predicate(value))
			.toEqual([`TYPE_MISMATCH predicates.p.predicate${at} ${ASKED}`])
	})
})

describe('what stays allowed', () => {
	it('comparing two single identities of different lists with eq', () => {
		expect(predicate(each('people', 'p', op('eq', field('best', 'p'), field('main', 'p')))))
			.toEqual([])
	})

	it.each([
		['the same list', op('subset', noun('held'), noun('wanted'))],
		['the same list, read from items', each('people', 'p', each('projects', 'j', op('subset', field('needs', 'j'), field('skills', 'p'))))],
		['the same list, inside a list inside an item', each('people', 'p', each({ field: 'visits', of: 'p' }, 'v', op('subset', field('used', 'v'), field('skills', 'p'))))],
		['both branches of an if from one list', op('subset', when(noun('held'), noun('wanted')), noun('held'))],
		['an identity of the same list', each('skills', 's', op('contains', noun('held'), field('id', 's')))],
		['a ref to the same list', each('people', 'p', op('contains', noun('held'), field('best', 'p')))],
		['a ref along another ref', each('people', 'p', op('contains', noun('held'), field('best', 'p', 'id')))],
		['the identity of a list inside an item, which no ref points to', each('people', 'p', each({ field: 'visits', of: 'p' }, 'v', op('contains', noun('held'), field('id', 'v'))))],
		['a set of text', op('subset', noun('held'), noun('tags'))],
		['a set of text built from both', op('subset', op('union', op('union', noun('held'), noun('tags')), noun('joined')), noun('tags'))],
		['literals', op('subset', op('union', noun('held'), texts('x')), texts('x', 'y'))],
		['the empty set', op('subset', op('union', texts(), noun('held')), { literal: { type: 'set', values: [] } })],
		['a text noun', op('contains', noun('held'), noun('word'))],
		['a text literal', op('contains', noun('held'), text('x'))],
		['an identity folded to lower case, which is plain text', each('projects', 'p', op('contains', noun('held'), { op: 'foldCase', letters: 'ascii', arg: field('id', 'p') }))],
		['a sum of identities, which is a plain integer', op('contains', noun('opened'), { op: 'sum', list: 'hosts', of: field('id') })],
		['identities of two lists compared with eq', each('people', 'p', op('eq', field('best', 'p'), field('main', 'p')))],
		['sets of enum values', op('subset', op('union', noun('tiers'), { literal: { type: 'set', values: ['a'] } }), noun('tiers'))],
		['an enum value in a set of enum values', op('contains', noun('tiers'), noun('tier'))],
		['an enum identity in a set of enum values', each('limits', 'l', op('contains', noun('tiers'), field('id', 'l')))],
		['an enum value in a set of refs', op('contains', noun('priced'), noun('tier'))],
		['enum literals with a set of refs', op('subset', noun('priced'), { literal: { type: 'set', values: ['a'] } })],
	])('%s', (_, value) => {
		expect(predicate(value))
			.toEqual([])
	})

	it('a formula that declares a set of text takes the refs, and then they compare as text', () => {
		const definition = { nouns: NOUNS, formulas: { plain: { type: setOf(TEXT), expression: noun('held') } }, predicates: { p: { predicate: op('subset', { formula: 'plain' }, noun('joined')) }, q: { predicate: each('projects', 'p', op('contains', { formula: 'plain' }, field('id', 'p'))) } } }
		const defined = defineExpression(definition as ExpressionDefinition)
		expect(defined.diagnostics)
			.toEqual([])
		const inputs = { skills: [{ id: 'x' }], projects: [{ id: 'x', needs: [] }], held: ['x'], joined: ['x'], people: [] }
		expect(evaluateExpression((defined as Written).data, inputs))
			.toMatchObject({ predicates: { p: { value: true }, q: { value: true } } })
	})
})

describe('against the same definitions with a different type for each identity', () => {
	// 不看新規則的判斷：三份清單的識別欄位換成三種不能一起算的型別時，混在一起本來就是型別錯誤。同一個定義的識別欄位都是文字時，結論要一樣。
	const LISTS = ['skills', 'projects', 'people']
	const nounsWith = (ids: readonly Written[]): Written => Object.fromEntries([
		['flag', { type: { type: 'boolean' } }],
		...LISTS.flatMap((name, index) => [
			[name, { type: { type: 'list', identity: 'id', maxItems: 2, fields: { id: ids[index], ...Object.fromEntries(LISTS.flatMap(other => [[`${other}One`, ref(other)], [`${other}Set`, setOf(ref(other))]])) } } }],
			[`${name}Set`, { type: setOf(ref(name)) }],
		]),
	])
	const SAME = nounsWith([TEXT, TEXT, TEXT])
	const DIFFERENT = nounsWith([TEXT, { type: 'integer' }, { type: 'integer', unit: { kg: 1 } }])
	let seed = 20_261_227
	const random = (count: number): number => {
		seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7FFF_FFFF
		return Math.floor(seed / 0x8000_0000 * count)
	}
	const pick = <T>(values: readonly T[]): T => values[random(values.length)]!
	/** 大多從同一份清單來，偶爾換一份。 */
	const other = (name: string): string => random(9) === 0 ? pick(LISTS) : name
	const set = (name: string, items: readonly string[], depth: number): Written => {
		if (depth === 0 || random(3) === 0)
			return items.length > 0 && random(2) === 0 ? field(`${name}Set`, pick(items)) : noun(`${name}Set`)
		const kind = random(6)
		if (kind === 0)
			// 條件的兩邊都要來自同一份：兩種不能一起算的型別連選其中一個都不行，識別值可以。
			return when(set(name, items, 0), set(name, items, 0))
		if (kind === 1) {
			const as = `u${items.length}`
			return { op: 'unionOver', list: pick(LISTS), as, of: set(name, [...items, as], depth - 1) }
		}
		return op(pick(['union', 'intersect', 'difference']), set(name, items, depth - 1), set(other(name), items, depth - 1))
	}
	const value = (depth: number, items: readonly (readonly [string, string])[]): Written => {
		const names = items.map(([as]) => as)
		const name = pick(LISTS)
		if (depth > 0 && random(2) === 0) {
			const as = `i${items.length}`
			const list = pick(LISTS)
			return each(list, as, value(depth - 1, [...items, [as, list]]))
		}
		if (items.length > 0 && random(2) === 0) {
			const [as, list] = pick(items)
			return random(2) === 0
				? op('contains', set(other(list), names, 1), field('id', as))
				: op('contains', set(name, names, 1), field(`${other(name)}One`, as, ...(random(2) === 0 ? ['id'] : [])))
		}
		return op('subset', set(name, names, 2), set(other(name), names, 2))
	}

	it('gives the same verdict', () => {
		const counts = { valid: 0, refused: 0 }
		for (let index = 0; index < 1_500; index++) {
			const predicates = { p: { predicate: value(2, []) } }
			const [same, different] = [SAME, DIFFERENT].map(nouns => defineExpression({ nouns, predicates } as ExpressionDefinition))
			expect(same!.valid, JSON.stringify(predicates))
				.toBe(different!.valid)
			if (!same!.valid) {
				expect(same!.diagnostics.every(({ code, message }) => code === 'TYPE_MISMATCH' && message.includes('they belong to different lists')), JSON.stringify(predicates))
					.toBe(true)
			}
			counts[same!.valid ? 'valid' : 'refused']++
		}
		expect(counts.valid)
			.toBeGreaterThan(200)
		expect(counts.refused)
			.toBeGreaterThan(200)
	})
})
