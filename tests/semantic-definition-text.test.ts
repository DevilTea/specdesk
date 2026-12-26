import { rm } from 'node:fs/promises'

import type { ExpressionLiteral, ExpressionNode, ExpressionPredicate } from 'bedrock/expression'
import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { definitionText } from '../src/platform/semantic/expression-compile'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { expressionWorkspace, indexOf, validate, write } from './support/expressions'

// 驗收依據（D306「審查時從結構產生文字，和 statement 並排比對」；#347 第 51 項）：格式裡每一種運算子、字面值和引用都寫得出文字，沒有一個變成「?」。
// 下面的 `Record` 的 key 是 `bedrock/expression` 的型別裡全部的運算子：格式加了運算子而這裡沒有補時型別檢查失敗，補了而產生文字的地方沒有補時測試失敗。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
})

type OpOf<T> = T extends { op: infer O } ? O & string : never
/** `checked` 只在展開之後的定義裡，存放的格式沒有。 */
type NodeOp = Exclude<OpOf<ExpressionNode>, 'checked'>
type Sample = readonly [type: unknown, expression: unknown, text: string]
type LiteralType = ExpressionLiteral['type']

const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const n = (noun: string) => ({ noun })
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const set = (...values: string[]) => ({ literal: { type: 'set', values } })
const of = (field: string) => ({ field, of: 'i' })
const each = (name: string, rest: object) => ({ op: name, list: 'items', as: 'i', ...rest })
const integer = { type: 'integer' }
const days = { type: 'set', of: 'day' }
const itemList = { noun: 'items' }
const all = each('collect', {})

const NODES: Readonly<Record<NodeOp, readonly Sample[]>> = {
	add: [[integer, op('add', n('a'), int(1)), '(a + 1)']],
	sub: [[integer, op('sub', n('a'), int(1)), '(a − 1)']],
	mul: [[integer, op('mul', n('a'), int(2)), '(a × 2)']],
	div: [[integer, { ...op('div', n('a'), int(2)), scale: 0, rounding: 'floor' }, '(a ÷ 2)[scale 0, floor]']],
	round: [[integer, { op: 'round', arg: n('a'), scale: 0, rounding: 'floor' }, 'round(a, 0, floor)']],
	min: [[integer, op('min', n('a'), int(1)), 'min(a, 1)']],
	max: [[integer, op('max', n('a'), int(1)), 'max(a, 1)']],
	if: [[integer, { op: 'if', condition: op('gt', n('a'), int(1)), then: n('a'), else: int(1) }, 'if a > 1 then a else 1']],
	coalesce: [[integer, op('coalesce', n('maybe'), int(0)), 'coalesce(maybe, 0)']],
	foldCase: [[{ type: 'text' }, { op: 'foldCase', arg: n('name'), letters: 'unicode' }, 'name ignoring case']],
	sum: [[integer, each('sum', { of: of('size') }), 'sum of i.size over i in items']],
	count: [
		[integer, { op: 'count', arg: n('open') }, 'count(open)'],
		[integer, each('count', { where: op('contains', of('days'), n('day')) }), 'count of i in items where i.days contains day'],
	],
	union: [[days, op('union', n('open'), n('closed')), '(open union closed)']],
	intersect: [[days, op('intersect', n('open'), n('closed')), '(open intersect closed)']],
	// 兩層的差集看得出先算哪一個。
	difference: [
		[days, op('difference', n('open'), op('difference', n('closed'), set('MON'))), '(open except (closed except {MON}))'],
		[days, op('difference', op('difference', n('open'), n('closed')), set('MON')), '((open except closed) except {MON})'],
	],
	unionOver: [[days, each('unionOver', { of: of('days') }), 'union of i.days over i in items']],
	intersectOver: [[days, each('intersectOver', { of: of('days') }), 'intersection of i.days over i in items']],
	collect: [
		[{ type: 'integer', optional: true }, each('collect', { first: true, orderBy: [{ by: of('name') }], of: of('size') }), 'i.size of the first i in items ordered by i.name ascending'],
		[itemList, all, 'each i in items'],
	],
	concat: [[itemList, op('concat', all, all), 'each i in items, followed by each i in items']],
}

const PREDICATES: Readonly<Record<OpOf<ExpressionPredicate>, readonly (readonly [predicate: unknown, text: string])[]>> = {
	eq: [[op('eq', n('a'), int(1)), 'a = 1']],
	neq: [[op('neq', n('a'), int(1)), 'a ≠ 1']],
	gt: [[op('gt', n('a'), int(1)), 'a > 1']],
	gte: [[op('gte', n('a'), int(1)), 'a ≥ 1']],
	lt: [[op('lt', n('a'), int(1)), 'a < 1']],
	lte: [[op('lte', n('a'), int(1)), 'a ≤ 1']],
	in: [[op('in', n('a'), [int(1), int(2)]), 'a in {1, 2}']],
	all: [[op('all', op('gt', n('a'), int(1)), op('lt', n('a'), int(3))), '(a > 1 and a < 3)']],
	any: [[op('any', op('isEmpty', n('open')), op('lt', n('a'), int(3))), '(open is empty or a < 3)']],
	not: [[op('not', op('contains', n('open'), n('day'))), 'not open contains day']],
	isPresent: [[op('isPresent', n('maybe')), 'maybe has a value']],
	matches: [[{ op: 'matches', args: [n('name')], pattern: '[a-z]+' }, 'name matches the pattern /[a-z]+/']],
	contains: [[op('contains', n('open'), { literal: { type: 'enum', value: 'MON' } }), 'open contains MON']],
	subset: [[op('subset', op('union', n('open'), set('MON', 'TUE')), n('closed')), '(open union {MON, TUE}) is a subset of closed']],
	isEmpty: [[op('isEmpty', op('intersect', n('open'), n('closed'))), '(open intersect closed) is empty']],
	forall: [[each('forall', { holds: op('subset', of('days'), n('open')) }), 'every item i in items has i.days is a subset of open']],
	exists: [[each('exists', { holds: op('isEmpty', of('days')) }), 'some item i in items has i.days is empty']],
}

const LITERALS: Readonly<Record<LiteralType, readonly Sample[]>> = {
	boolean: [[{ type: 'boolean' }, { literal: { type: 'boolean', value: true } }, 'true']],
	integer: [[integer, int(3), '3']],
	decimal: [[{ type: 'decimal', scale: 1, unit: 'kg' }, { literal: { type: 'decimal', value: '1.5', unit: 'kg' } }, '1.5 kg']],
	money: [[{ type: 'money', currency: 'TWD', scale: 0 }, { literal: { type: 'money', currency: 'TWD', value: '10' } }, '10 TWD']],
	enum: [[{ noun: 'day' }, { literal: { type: 'enum', value: 'MON' } }, 'MON']],
	duration: [[{ type: 'duration' }, { literal: { type: 'duration', value: 'PT2H' } }, 'PT2H']],
	instant: [[{ type: 'instant' }, { literal: { type: 'instant', value: '2026-01-01T00:00:00Z' } }, '2026-01-01T00:00:00Z']],
	text: [[{ type: 'text' }, { literal: { type: 'text', value: 'memo' } }, 'memo']],
	set: [
		[days, set('MON', 'TUE'), '{MON, TUE}'],
		[days, set(), '{}'],
		[{ type: 'set', of: { type: 'text' } }, { literal: { type: 'set', of: 'text', values: ['x'] } }, '{"x"}'],
		[{ type: 'set', of: integer }, { literal: { type: 'set', of: 'integer', values: ['1', '2'] } }, '{1, 2}'],
	],
}

/** 沒有 `op` 的寫法。 */
const OTHERS: readonly Sample[] = [
	[{ type: 'integer', optional: true }, { absent: true }, 'no value'],
	[integer, { noun: 'box', follow: ['size'] }, 'box.size'],
	[{ noun: 'box' }, { record: { size: n('a') } }, '{ size: a }'],
	[integer, each('sum', { of: { position: 'i' } }), 'sum of the position of i over i in items'],
	[integer, { op: 'count', list: { formula: 'listed' } }, 'count of listed'],
]

const noun = (key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type } as JsonObject })
const NOUNS: readonly SemanticOperation[] = [
	noun('a', { type: 'integer', min: '0', max: '9' }),
	noun('maybe', { type: 'integer', optional: true }),
	noun('name', { type: 'text' }),
	noun('day', { type: 'enum', values: [{ value: 'MON' }, { value: 'TUE' }] }),
	noun('open', { type: 'set', of: 'tmp:day' }),
	noun('closed', { type: 'set', of: 'tmp:day' }),
	noun('box', { type: 'record', fields: [{ key: 'size', type: integer }] }),
	noun('items', { type: 'list', maxItems: 2, ordered: true, fields: [{ key: 'name', type: { type: 'text' } }, { key: 'size', type: integer }, { key: 'days', type: { type: 'set', of: 'tmp:day' } }] }),
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '產生文字', summary: '每一種寫法。' } },
]

describe('text generated from the structure (D306)', () => {
	it('writes every operator, literal and reading of the format, and none as a question mark', async () => {
		const formulas = [NODES, LITERALS].flatMap(samples => Object.values(samples).flat()).concat(OTHERS)
		const predicates = Object.values(PREDICATES).flat()
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases } = await write(engine, [...NOUNS, { op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '每一種寫法。', expression: {
			formulas: { ...Object.fromEntries(formulas.map(([type, expression], index) => [`f${index}`, { type, expression }])), listed: { type: itemList, expression: each('collect', { where: op('gt', of('size'), int(1)) }) } },
			predicates: { ...Object.fromEntries(predicates.map(([predicate], index) => [`p${index}`, { predicate }])), named: { predicate: op('not', { predicate: 'p0' }) }, reads: { predicate: op('gt', { formula: 'f0' }, int(1)) } },
		} } as unknown as JsonObject }])
		const world = indexWorld(await indexOf(engine))
		const texts = Object.fromEntries(world.definitionsOf(aliases['tmp:r']!).map(({ id, element }) => [element.key, definitionText(world, id)]))
		expect(texts).toEqual({
			...Object.fromEntries(formulas.map(([,, text], index) => [`f${index}`, `f${index} = ${text}`])),
			...Object.fromEntries(predicates.map(([, text], index) => [`p${index}`, `p${index} ⇔ ${text}`])),
			listed: 'listed = each i in items where i.size > 1',
			named: 'named ⇔ not p0',
			reads: 'reads ⇔ f0 > 1',
		})
		// 例子本身是合法的定義，不是剛好寫得出文字的錯誤寫法。
		expect((await validate(engine)).filter(item => item.code.startsWith('expression.') && item.level === 'error').map(item => [item.code, item.path, item.message])).toEqual([])
	}, 60_000)
})
