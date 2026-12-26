import { evaluateExpression } from 'bedrock/expression'
import { rm } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { definedSource } from '../src/platform/semantic/definedness'
import { closureOf, compileDefinitions } from '../src/platform/semantic/expression-compile'
import { walkPredicate, type ExpressionReference } from '../src/platform/semantic/expression-format'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { lifecycleCompiledName } from '../src/platform/semantic/lifecycle-elements'
import { clearNameCache } from '../src/platform/semantic/names'
import { TRUE } from '../src/platform/semantic/stored-conditions'
import { expressionWorkspace, indexOf, stored, validate, write } from './support/expressions'

// 驗收依據（#304 review 的建議 1；11 §7.4、18 §2.1；D463 (3)、D495 (1)、D498 (1)）：合成的條件在一些輸入上求不出值（讀到沒有的值、除以 0、公式的值超出宣告的範圍）時，
// 那些輸入是求不出，不能默默不看：
// (1) 「求得出值」的條件和求值器說的一樣，而且自己在每一組輸入上都求得出。
// (2) 別的條件已經確定結果時，那裡的反例是已知矛盾；不確定時是檢查沒有完成。都不看 Rule 的順序。
// (3) 條件都求得出時，結果和原本一樣。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const n = (key: string) => ({ noun: key })
const field = (key: string, ...follow: string[]) => ({ field: key, ...(follow.length > 0 ? { follow } : {}) })
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const quotient = (a: unknown, b: unknown) => ({ op: 'div', args: [a, b], scale: 0, rounding: 'down' })
const given = (value: unknown) => op('isPresent', value)
const when = (condition: unknown, then: unknown, otherwise: unknown) => ({ op: 'if', condition, then, else: otherwise })
const ABSENT = { absent: true }
const noun = (key: string, type: unknown, rest: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type, ...rest } as JsonObject })
const small = (rest: object = {}) => ({ type: 'integer', min: '0', max: '2', ...rest })
const rule = (alias: string, data: object): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } as unknown as JsonObject })
const FEATURE: SemanticOperation = { op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '規則', summary: '規則。' } }

describe('the condition for having an answer (1)', () => {
	const NOUNS = [
		noun('a', small({ optional: true })),
		noun('b', small()),
		noun('word', { type: 'text', optional: true }),
		noun('kinds', { type: 'enum', values: ['x', 'y'] }),
		noun('tags', { type: 'set', of: 'kinds', optional: true }),
		noun('rows', { type: 'list', identity: 'id', maxItems: 2, fields: [{ key: 'id', type: small() }, { key: 'up', type: { type: 'ref', list: 'rows', optional: true } }, { key: 'k', type: small({ optional: true }) }, { key: 'm', type: small() }] }),
		noun('queue', { type: 'list', identity: 'id', ordered: true, maxItems: 2, fields: [{ key: 'id', type: small() }, { key: 'k', type: small({ optional: true }) }, { key: 'm', type: small() }] }),
		noun('cells', { type: 'list', maxItems: 2, fields: [{ key: 'c', type: small() }] }),
		noun('computed', small({ max: '1' }), { definedBy: { formula: 'limited' } }),
		FEATURE,
	]
	const [r, by] = [(key: string) => ({ field: key, of: 'r' }), (key: string, direction?: string) => ({ by: { field: key, of: 'r' }, ...(direction ? { direction } : {}) })]
	const sameId = { record: { x: int(1), y: r('m') } }
	const LISTS: Readonly<Record<string, Readonly<{ type?: object; id?: object; [part: string]: unknown }>>> = {
		listAll: {},
		listOne: { orderBy: [by('m')], limit: int(1) },
		listSettled: { orderBy: [by('m'), by('id')], limit: int(1) },
		listByB: { orderBy: [by('m', 'desc')], limit: n('b') },
		listByA: { orderBy: [by('id')], limit: n('a') },
		listNegative: { orderBy: [by('id')], limit: op('sub', n('b'), int(1)) },
		listOrdered: { type: { ordered: true }, orderBy: [by('m')] },
		listOrderedSettled: { type: { ordered: true }, orderBy: [by('m'), by('id', 'desc')], limit: n('b') },
		listSame: { orderBy: [by('m')], limit: int(1), of: { record: { x: r('m') } } },
		listFull: { type: { maxItems: 1 } },
		listFullLimited: { type: { maxItems: 1 }, orderBy: [by('id')], limit: n('b') },
		listTwice: { of: sameId },
		listTwiceLimited: { orderBy: [by('id')], limit: n('b'), of: sameId },
		listNarrow: { id: small({ max: '1' }), orderBy: [by('id', 'desc')], limit: int(1) },
		listWhere: { where: op('gte', r('k'), int(1)) },
		listByMissing: { orderBy: [by('k'), by('id')], limit: int(1) },
		listDivides: { orderBy: [by('m', 'desc'), by('id')], limit: int(1), of: { record: { x: r('id'), y: quotient(int(2), r('m')) } } },
		listNeeds: { where: op('gte', r('m'), int(1)), of: { record: { x: r('k') } } },
		listHole: { of: when(op('gt', r('m'), int(0)), { record: { x: r('id') } }, ABSENT) },
		listQueue: { list: 'queue', type: { ordered: true }, orderBy: [by('m')], limit: n('b') },
		listQueueFirst: { list: 'queue', limit: int(1) },
	}
	const CONCATS: Readonly<Record<string, Readonly<{ type?: object; parts: readonly object[] }>>> = {
		joinSplit: { parts: [{ where: op('lt', r('m'), int(1)) }, { where: given(r('k')) }] },
		joinTwice: { parts: [{}, { where: op('gt', r('m'), int(0)) }] },
		joinLimited: { parts: [{ orderBy: [by('id')], limit: n('b') }, { orderBy: [by('id', 'desc')], limit: int(1) }] },
		joinTied: { parts: [{ orderBy: [by('m')], limit: int(1) }, { where: op('gt', r('id'), int(5)) }] },
		joinLater: { parts: [{ where: op('gt', r('id'), int(5)) }, { where: op('gte', r('k'), int(1)) }] },
		joinFull: { type: { maxItems: 2 }, parts: [{}, { orderBy: [by('id')], limit: n('b') }] },
		joinSame: { parts: [{ where: op('eq', r('m'), int(0)), of: sameId }, { where: op('eq', r('m'), int(1)), of: { record: { x: int(1) } } }, { where: op('eq', r('m'), int(2)), of: { record: { x: int(2) } } }] },
		joinQueue: { type: { ordered: true }, parts: [{ list: 'queue' }, { orderBy: [by('m')] }] },
	}
	const FORMULAS = {
		half: { type: { type: 'integer' }, expression: quotient(int(6), n('b')) },
		maybe: { type: { type: 'integer', optional: true }, expression: when(op('gt', n('b'), int(1)), n('a'), ABSENT) },
		must: { type: { type: 'integer' }, expression: n('a') },
		limited: { type: { type: 'integer', min: '0', max: '1' }, expression: n('b') },
		short: { type: { type: 'text', maxLength: 1, pattern: 'a*', optional: true }, expression: n('word') },
		total: { type: { type: 'integer' }, expression: { op: 'sum', list: 'rows', of: field('k') } },
		// 清單公式（11 §2「清單公式」；D511、D512）。
		...Object.fromEntries(Object.entries(LISTS).map(([key, { type = {}, id = small(), ...rest }]) => [key, { type: { type: 'list', ...(key === 'listSame' ? {} : { identity: 'x' }), fields: [{ key: 'x', type: id }, { key: 'y', type: small({ optional: true }) }], ...type }, expression: { op: 'collect', list: 'rows', as: 'r', of: { record: { x: { field: 'id', of: 'r' }, y: { field: 'k', of: 'r' } } }, ...rest } }])),
		// 接起幾份（補格式組 2c-3）：識別值跨份重複、合起來的筆數、每一份各自的並列和 `limit`。
		...Object.fromEntries(Object.entries(CONCATS).map(([key, { type = {}, parts }]) => [key, { type: { type: 'list', ...(key === 'joinFull' || key === 'joinQueue' ? {} : { identity: 'x' }), fields: [{ key: 'x', type: small() }, { key: 'y', type: small({ optional: true }) }], ...type }, expression: { op: 'concat', args: parts.map(part => ({ op: 'collect', list: 'rows', as: 'r', of: { record: { x: r('id') } }, ...part })) } }])),
		copiedFirst: { type: { noun: 'rows' }, expression: { op: 'collect', list: 'rows', orderBy: [{ by: field('m') }], limit: int(1) } },
		copied: { type: { noun: 'rows' }, expression: { op: 'collect', list: 'rows', where: given(field('k')) } },
	}
	const f = (key: string) => ({ formula: key })
	const list = (holds: unknown, name = 'forall') => ({ op: name, list: 'rows', holds })
	const of = (item: string, key: string) => ({ field: key, of: item })
	const each = (as: string, holds: unknown, name = 'forall') => ({ ...list(holds, name), as })
	const pick = (keys: readonly (readonly [unknown, string?])[], of_?: unknown, where?: unknown, as?: string) => ({ op: 'collect', list: 'rows', first: true, orderBy: keys.map(([by, direction]) => ({ by: typeof by === 'string' ? field(by) : by, ...(direction === undefined ? {} : { direction }) })), ...(of_ === undefined ? {} : { of: of_ }), ...(where === undefined ? {} : { where }), ...(as === undefined ? {} : { as }) })
	const PREDICATES: Readonly<Record<string, unknown>> = {
		direct: op('lt', n('a'), n('b')),
		asked: op('all', given(n('a')), op('lt', n('a'), n('b'))),
		askedLate: op('all', op('lt', n('a'), n('b')), given(n('a'))),
		// 前面問過有沒有值的，後面不用再問（D524）：同一筆才算問過，沒有值的那一支不算。
		askedNot: op('any', given(n('a')), op('lt', n('a'), n('b'))),
		askedRows: op('all', given(n('a')), list(op('gte', field('m'), n('a')))),
		askedBoth: each('r', op('any', op('not', given(of('r', 'k'))), each('s', op('any', op('not', given(of('s', 'k'))), op('gte', of('s', 'k'), of('r', 'k')))))),
		askedOne: each('r', op('any', op('not', given(of('r', 'k'))), each('s', op('gte', of('s', 'k'), of('r', 'k'))))),
		either: op('any', op('gt', n('b'), int(0)), op('lt', n('a'), int(1))),
		negated: op('not', op('gt', n('a'), int(1))),
		divided: op('gt', quotient(int(4), n('b')), int(3)),
		dividedByLess: op('gt', quotient(n('b'), op('sub', n('b'), int(1))), int(1)),
		throughFormula: op('gt', f('half'), int(3)),
		optionalFormula: op('gt', f('maybe'), int(0)),
		presentFormula: given(f('maybe')),
		requiredFormula: op('gt', f('must'), int(0)),
		outOfRange: op('gte', f('limited'), int(0)),
		computedNoun: op('gte', n('computed'), int(1)),
		textLimits: given(f('short')),
		nestedOuter: each('r', each('s', op('gt', of('s', 'm'), of('r', 'k')), 'exists')),
		nestedOuterAsked: each('r', op('any', op('not', given(of('r', 'k'))), each('s', op('gte', of('s', 'm'), of('r', 'k'))))),
		nestedInner: each('r', op('gt', { op: 'sum', list: 'rows', as: 's', of: of('s', 'k'), where: op('gte', of('s', 'm'), of('r', 'm')) }, int(0))),
		nestedOuterOnly: each('r', op('any', op('eq', of('r', 'm'), int(0)), { ...each('s', op('gte', of('r', 'k'), of('s', 'c')), 'exists'), list: 'cells' })),
		nested: op('all', { predicate: 'direct' }, { predicate: 'divided' }),
		defaulted: op('lt', op('coalesce', n('a'), quotient(int(2), n('b'))), int(2)),
		branch: op('lt', when(op('eq', n('b'), int(0)), int(1), quotient(int(2), n('b'))), int(2)),
		branchAbsent: op('lt', when(op('eq', n('b'), int(0)), n('a'), int(1)), int(2)),
		among: { op: 'in', args: [n('b'), [n('a'), int(1)]] },
		smallest: op('lt', op('min', n('a'), n('b')), int(2)),
		matched: { op: 'matches', args: [{ op: 'foldCase', arg: n('word'), letters: 'ascii' }], pattern: 'a*' },
		tagged: op('contains', n('tags'), { literal: { type: 'enum', value: 'x' } }),
		countTags: op('gt', { op: 'count', arg: n('tags') }, int(0)),
		noTags: op('isEmpty', op('union', n('tags'), n('tags'))),
		everyRow: list(op('gte', field('k'), int(1))),
		someRow: list(op('all', given(field('k')), op('gt', quotient(int(2), field('m')), int(1))), 'exists'),
		followed: list(op('gte', field('up', 'k'), int(1))),
		followedAsked: list(op('any', op('not', given(field('up'))), given(field('up', 'k')))),
		followedTwice: list(op('gte', field('up', 'up', 'm'), int(1))),
		sumWhere: op('gte', { op: 'sum', list: 'rows', of: quotient(int(2), field('m')), where: given(field('k')) }, int(1)),
		sumAll: op('gte', f('total'), int(1)),
		countWhere: op('gt', { op: 'count', list: 'rows', where: op('gt', field('k'), int(0)) }, int(0)),
		formulaInRow: list(op('gte', field('m'), f('half'))),
		// 取第一筆（D498 (2)）。
		firstTied: given(pick([['m']], field('id'))),
		firstTiedValue: op('gte', op('coalesce', pick([['m']], field('k')), int(0)), int(0)),
		firstNeeded: op('gte', pick([['m'], ['id']], field('id')), int(0)),
		firstOptional: op('gte', pick([['m'], ['id']], field('k')), int(0)),
		firstByMissing: given(pick([['k', 'desc'], ['id']], field('id'))),
		firstWhere: op('gte', pick([['k', 'desc']], field('id'), given(field('k'))), int(0)),
		firstWhereFails: given(pick([['id']], field('id'), op('gte', field('k'), int(1)))),
		firstDivides: given(pick([['m', 'desc'], ['id']], quotient(int(2), field('m')))),
		firstWhole: given(pick([['m']])),
		firstRecord: op('eq', pick([['m'], ['id']]), pick([['id']])),
		firstRef: given(pick([['m']], field('up', 'm'))),
		firstTags: op('isEmpty', op('coalesce', pick([['m']], n('tags')), { literal: { type: 'set', values: [] } })),
		firstKinds: op('isEmpty', op('coalesce', pick([['m']], when(op('gt', field('id'), int(0)), { literal: { type: 'set', values: ['x'] } }, n('tags'))), { literal: { type: 'set', values: [] } })),
		firstInRow: each('r', op('gte', pick([[of('s', 'm')]], of('s', 'k'), op('gte', of('s', 'm'), of('r', 'm')), 's'), int(0))),
		firstInUnnamedRow: { op: 'forall', list: 'rows', holds: op('gte', op('coalesce', pick([[of('s', 'm')]], of('s', 'id'), undefined, 's'), int(0)), int(0)) },
		// 清單有宣告順序：平手時照原本的順序，不看方向（D511）。
		queueTied: op('gte', { ...pick([['m', 'desc']], field('k')), list: 'queue' }, int(0)),
		queueLevels: op('gte', { ...pick([['m', 'desc'], ['k']], quotient(int(2), field('id')), given(field('k'))), list: 'queue' }, int(0)),
		...Object.fromEntries([...Object.keys(LISTS), ...Object.keys(CONCATS), 'copied', 'copiedFirst'].map(key => [`${key}Read`, op('gte', { op: 'count', list: f(key) }, int(1))])),
		listOfList: op('gte', op('coalesce', { op: 'collect', list: f('listOrderedSettled'), first: true, of: field('x') }, int(0)), int(1)),
		listEqual: op('eq', f('copied'), f('copiedFirst')),
		firstByFormula: op('gte', pick([['m'], ['id']], f('half')), int(0)),
	}
	const rowsOf = [
		[], [{ id: 0, m: 0 }], [{ id: 0, m: 0, k: 1 }], [{ id: 0, m: 1, k: 1 }], [{ id: 0, up: 0, m: 1, k: 1 }], [{ id: 0, m: 1, k: 0 }, { id: 1, up: 0, m: 2 }], [{ id: 0, m: 0 }, { id: 1, up: 0, m: 1, k: 2 }], [{ id: 1, up: 2, m: 1, k: 1 }, { id: 2, up: 1, m: 2, k: 2 }],
		// 並列，結果相同和不同。
		[{ id: 0, m: 1, k: 1 }, { id: 1, m: 1, k: 1 }], [{ id: 1, m: 1, k: 1 }, { id: 0, m: 1, k: 1 }], [{ id: 2, m: 1, k: 1 }, { id: 0, m: 1 }], [{ id: 1, m: 1 }, { id: 0, m: 1, k: 1 }], [{ id: 0, m: 1, k: 0 }, { id: 2, m: 1, k: 1 }], [{ id: 0, m: 1 }, { id: 2, m: 1, up: 2 }], [{ id: 0, m: 0 }, { id: 2, m: 0 }],
	]

	it('agrees with the evaluator on every input, and always has an answer itself', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases: ids } = await write(engine, [...NOUNS, rule('tmp:r', { expression: { formulas: FORMULAS, predicates: Object.fromEntries(Object.entries(PREDICATES).map(([key, predicate]) => [key, { predicate }])) } })])
		expect((await validate(engine)).filter(item => item.level === 'error')).toEqual([])
		const world = indexWorld(await indexOf(engine))
		const rule_ = await stored(engine, 'rule', ids['tmp:r']!) as unknown as { expression: { predicates: Record<string, { key: string }> } }
		const byKey = Object.fromEntries(Object.entries(rule_.expression.predicates).map(([id, item]) => [item.key, id]))
		const compiledRow = (row: Readonly<Record<string, number>>, list = 'rows') => {
			const { fields } = world.noun(ids[`tmp:${list}`]!)!.type as unknown as { fields: { id: string; key: string }[] }
			return Object.fromEntries(Object.entries(row).map(([key, value]) => [lifecycleCompiledName(fields.find(item => item.key === key)!.id), String(value)]))
		}
		const tag = world.setUniverse(ids['tmp:kinds']!)!.map(item => lifecycleCompiledName(item.id))
		const cell = (world.noun(ids['tmp:cells']!)!.type as unknown as { fields: { id: string }[] }).fields[0]!.id
		const inputs = (values: Readonly<Record<string, unknown>>) => Object.fromEntries(Object.entries({ ...values, cells: [{ [lifecycleCompiledName(cell)]: '1' }] }).map(([key, value]) => [lifecycleCompiledName(ids[`tmp:${key}`]!), value]))
		const scalars = [null, '0', '1', '2'].flatMap(a => ['0', '1', '2'].flatMap(b => ([[null, null], ['', []], ['A', [tag[0]]], ['aa', [tag[1]]], ['b', tag]] as const).map(([word, tags]) => ({ a, b, word, tags, rows: [] as unknown[], queue: [] as unknown[] }))))
		const lists = rowsOf.flatMap(rows => ['0', '1', '2'].map(b => ({ a: '1', b, word: 'a', tags: [], rows: rows.map(row => compiledRow(row as unknown as Record<string, number>)), queue: rows.map(row => compiledRow(Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'up')), 'queue')) })))
		const cases = [...scalars, ...lists]
		const seen = new Map<string, Set<boolean>>()
		for (const [key, id] of Object.entries(byKey)) {
			const condition = definedSource(world, { predicate: id })
			const references: ExpressionReference[] = []
			walkPredicate(condition, '', { definition: '', references })
			const compiled = compileDefinitions(world, closureOf(world, [id], references), undefined, { predicates: { condition } })
			if (!compiled.result.valid) throw new Error(`${key} ${JSON.stringify(compiled.result.diagnostics)}`)
			const handle = compiled.result.data
			const read = new Set(Object.keys(compiled.definition.nouns))
			for (const values of cases) {
				const at = Object.fromEntries(Object.entries(inputs(values)).filter(([name]) => read.has(name)))
				const name = lifecycleCompiledName(id)
				const result = evaluateExpression(handle, at, { formulas: [], predicates: [name, 'condition'] })
				if (!result.success) throw new Error(`${key} ${JSON.stringify([at, result.diagnostics])}`)
				const answered = result.predicates[name]!.status === 'value'
				// 逐筆讀的公式當成一定會求：空的清單時條件不成立，其實求得出。只有這種可以多說求不出。
				if (['formulaInRow', 'firstByFormula'].includes(key) && values.rows.length === 0 && answered) expect(result.predicates.condition!.status).toBe('value')
				else expect(result.predicates.condition, `${key} ${JSON.stringify(values)}`).toEqual({ status: 'value', value: answered })
				seen.set(key, (seen.get(key) ?? new Set()).add(answered))
			}
		}
		// 每一個都至少有一組輸入求得出；除了先問過的，都有一組求不出。
		const always = ['asked', 'askedRows', 'askedBoth', 'branch', 'firstTags', 'followedAsked', 'nestedOuterAsked', 'presentFormula', 'listAllRead', 'listSettledRead', 'listQueueFirstRead', 'copiedRead']
		// 一定求得出，條件沒有化簡成 TRUE（`limit` 讀名詞、並列的結果相同）。
		const settled = ['listOrderedSettledRead', 'listSameRead', 'listQueueRead', 'listOfList']
		for (const key of Object.keys(PREDICATES)) expect([...seen.get(key)!].sort(), key).toEqual([...always, ...settled].includes(key) ? [true] : [false, true])
		for (const key of always) expect(definedSource(world, { predicate: byKey[key]! }), key).toBe(TRUE)
	}, 60_000)

	it('agrees with the evaluator on the first item of a list inside an item, in any order and in the order of the list (D498 (2), D508)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const inner = (ordered: boolean) => ({ type: 'list', maxItems: 2, optional: true, ...(ordered ? { ordered } : {}), fields: [{ key: 'q', type: small() }, { key: 'w', type: small({ optional: true }) }] })
		const nouns = [noun('orders', { type: 'list', maxItems: 2, fields: [{ key: 'id', type: small() }, { key: 'lines', type: inner(false) }, { key: 'steps', type: inner(true) }] })]
		const first = (list: string, of_: unknown, orderBy?: unknown) => ({ op: 'collect', list: { field: list }, as: 'l', first: true, ...(orderBy === undefined ? {} : { orderBy }), of: of_ })
		const every = (holds: unknown) => ({ op: 'forall', list: 'orders', holds })
		const predicates = {
			// 外面那一筆沒有取代號。
			unnamed: every(op('gte', first('lines', of('l', 'w'), [{ by: of('l', 'q') }]), field('id'))),
			ordered: every(op('gte', first('steps', of('l', 'w')), field('id'))),
			// 有宣告順序的清單平手時照原本的順序（D511）：只有選到的那一筆要有值。
			orderedTied: every(op('gte', first('steps', of('l', 'w'), [{ by: of('l', 'q') }]), field('id'))),
			// 取了代號，但裡面的清單沒有寫是哪一筆的。
			bareList: { op: 'forall', list: 'orders', as: 'o', holds: op('gte', first('lines', of('l', 'w'), [{ by: of('l', 'q') }]), of('o', 'id')) },
			// 兩層都沒有取代號，裡面那一層才用到。
			twice: every({ op: 'exists', list: 'orders', holds: op('gte', { op: 'collect', list: 'orders', as: 'p', first: true, orderBy: [{ by: of('p', 'id') }], of: { op: 'count', list: { field: 'lines', of: 'p' } } }, int(0)) }),
			// 第一張訂單的第一筆明細：`of` 裡又取第一筆。
			nested: op('gte', { op: 'collect', list: 'orders', as: 'o', first: true, orderBy: [{ by: of('o', 'id') }], of: { op: 'collect', list: { field: 'lines', of: 'o' }, as: 'l', first: true, orderBy: [{ by: of('l', 'q') }], of: of('l', 'w') } }, int(0)),
			branch: op('gte', { op: 'collect', list: 'orders', as: 'o', first: true, orderBy: [{ by: of('o', 'id') }], of: when(op('gt', of('o', 'id'), int(0)), { op: 'collect', list: 'orders', as: 'p', first: true, orderBy: [{ by: of('p', 'id'), direction: 'desc' }], of: { op: 'count', list: { field: 'steps', of: 'p' } } }, int(0)) }, int(0)),
			outer: { op: 'forall', list: 'orders', as: 'o', holds: given({ op: 'collect', list: { field: 'lines', of: 'o' }, as: 'l', first: true, where: op('gte', of('l', 'q'), of('o', 'id')), orderBy: [{ by: of('l', 'w'), direction: 'desc' }], of: of('l', 'q') }) },
		}
		const { aliases: ids } = await write(engine, [...nouns, FEATURE, rule('tmp:r', { expression: { predicates: Object.fromEntries(Object.entries(predicates).map(([key, predicate]) => [key, { predicate }])) } })])
		expect((await validate(engine)).filter(item => item.level === 'error')).toEqual([])
		const world = indexWorld(await indexOf(engine))
		type Fields = readonly { id: string; key: string; type: { fields?: Fields } }[]
		const compiledItem = (fields: Fields, item: Readonly<Record<string, unknown>>): object => Object.fromEntries(Object.entries(item).map(([key, value]) => {
			const known = fields.find(entry => entry.key === key)!
			return [lifecycleCompiledName(known.id), Array.isArray(value) ? value.map(entry => compiledItem(known.type.fields!, entry as Record<string, unknown>)) : value]
		}))
		const lines = [undefined, [], [{ q: '1', w: '2' }], [{ q: '1' }], [{ q: '1', w: '2' }, { q: '1' }], [{ q: '1', w: '1' }, { q: '1', w: '1' }], [{ q: '2' }, { q: '1', w: '0' }], [{ q: '1', w: '1' }, { q: '1', w: '2' }]]
		const items = lines.map(list => list === undefined ? { id: '1' } : { id: '1', lines: list, steps: list })
		for (const definition of world.definitionsOf(ids['tmp:r']!)) {
			const condition = definedSource(world, { predicate: definition.id })
			const references: ExpressionReference[] = []
			walkPredicate(condition, '', { definition: '', references })
			const compiled = compileDefinitions(world, closureOf(world, [definition.id], references), undefined, { predicates: { condition } })
			if (!compiled.result.valid) throw new Error(JSON.stringify(compiled.result.diagnostics))
			const seen = new Set<boolean>()
			for (const orders of [[], ...items.map(item => [item]), ...items.map(item => [items[2]!, item])]) {
				const fields = (world.noun(ids['tmp:orders']!)!.type as unknown as { fields: Fields }).fields
				const name = lifecycleCompiledName(definition.id)
				const result = evaluateExpression(compiled.result.data, { [lifecycleCompiledName(ids['tmp:orders']!)]: orders.map(item => compiledItem(fields, item)) } as never, { formulas: [], predicates: [name, 'condition'] })
				if (!result.success) throw new Error(JSON.stringify(result.diagnostics))
				const answered = result.predicates[name]!.status === 'value'
				seen.add(answered)
				expect(result.predicates.condition, `${definition.element.key} ${JSON.stringify(orders)}`).toEqual({ status: 'value', value: answered })
			}
			expect([...seen].sort()).toEqual([false, true])
		}
	})

	it('agrees with the evaluator over records too (D498 (3))', async () => {
		const at = (...follow: string[]) => ({ noun: 'box', follow })
		const of = (key: string, ...follow: string[]) => ({ formula: key, follow })
		const box = { type: 'record', optional: true, fields: [{ key: 'size', type: small() }, { key: 'in', type: { type: 'record', optional: true, fields: [{ key: 'x', type: small() }, { key: 'y', type: small({ optional: true }) }] } }] }
		const tight = { type: 'record', fields: [{ key: 'low', type: small({ max: '1' }) }, { key: 'deep', type: { type: 'record', fields: [{ key: 'z', type: small({ max: '1' }) }] } }] }
		const formulas = {
			same: { type: { noun: 'box' }, expression: { noun: 'box' } },
			built: { type: { noun: 'box' }, expression: { record: { size: int(1), in: { record: { x: at('in', 'x') } } } } },
			tight: { type: tight, expression: { record: { low: n('b'), deep: { record: { z: int(1) } } } } },
			tightDeep: { type: tight, expression: { record: { low: int(0), deep: { record: { z: n('b') } } } } },
			chosen: { type: tight, expression: when(op('gt', n('b'), int(1)), { record: { low: int(1), deep: { record: { z: int(0) } } } }, { record: { low: n('b'), deep: { record: { z: n('b') } } } }) },
			partly: { type: { noun: 'box' }, expression: when(op('gt', n('b'), int(1)), ABSENT, { record: { size: n('b') } }) },
		}
		const predicates: Readonly<Record<string, unknown>> = {
			whole: given(n('box')),
			size: op('gt', at('size'), int(0)),
			inner: given(at('in')),
			innerField: op('gte', at('in', 'x'), int(1)),
			innerOptional: op('gte', at('in', 'y'), int(1)),
			askedInner: op('all', given(n('box')), given(at('in')), op('gte', at('in', 'x'), int(1))),
			throughFormula: op('gt', of('same', 'size'), int(0)),
			builtField: op('gt', of('built', 'size'), int(0)),
			tightField: op('gte', of('tight', 'deep', 'z'), int(0)),
			tightDeepField: op('gte', of('tightDeep', 'low'), int(0)),
			chosenField: op('gte', of('chosen', 'low'), int(0)),
			partlyField: op('gte', of('partly', 'size'), int(0)),
			equalFields: op('eq', n('box'), { record: { size: int(1), in: { record: { x: at('in', 'x') } } } }),
		}
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases: ids } = await write(engine, [noun('b', small()), noun('box', box), FEATURE, rule('tmp:r', { expression: { formulas, predicates: Object.fromEntries(Object.entries(predicates).map(([key, predicate]) => [key, { predicate }])) } })])
		expect((await validate(engine)).filter(item => item.level === 'error')).toEqual([])
		const world = indexWorld(await indexOf(engine))
		const { fields } = world.noun(ids['tmp:box']!)!.type as unknown as { fields: { id: string; key: string; type: { fields?: { id: string; key: string }[] } }[] }
		const name = (key: string, inside = fields as readonly { id: string; key: string }[]) => lifecycleCompiledName(inside.find(item => item.key === key)!.id)
		const inner = fields[1]!.type.fields!
		const boxes = [null, ...['0', '1'].flatMap(size => [{ [name('size')]: size }, ...['0', '1'].flatMap(x => [{}, { [name('y', inner)]: '1' }].map(y => ({ [name('size')]: size, [name('in')]: { [name('x', inner)]: x, ...y } })))])]
		const always = ['whole', 'askedInner', 'chosenField']
		for (const { id, element } of world.definitionsOf(ids['tmp:r']!).filter(item => item.kind === 'predicate')) {
			const key = element.predicate!.key
			const condition = definedSource(world, { predicate: id })
			const references: ExpressionReference[] = []
			walkPredicate(condition, '', { definition: '', references })
			const compiled = compileDefinitions(world, closureOf(world, [id], references), undefined, { predicates: { condition } })
			if (!compiled.result.valid) throw new Error(`${key} ${JSON.stringify(compiled.result.diagnostics)}`)
			const seen = new Set<boolean>()
			for (const value of boxes) for (const b of ['0', '1', '2']) {
				const inputs = Object.fromEntries([[ids['tmp:b']!, b] as const, [ids['tmp:box']!, value] as const].map(([noun_, item]) => [lifecycleCompiledName(noun_), item] as const).filter(([noun_]) => Object.hasOwn(compiled.definition.nouns, noun_)))
				const result = evaluateExpression(compiled.result.data, inputs, { formulas: [], predicates: [lifecycleCompiledName(id), 'condition'] })
				if (!result.success) throw new Error(`${key} ${JSON.stringify([inputs, result.diagnostics])}`)
				const answered = result.predicates[lifecycleCompiledName(id)]!.status === 'value'
				expect(result.predicates.condition, `${key} ${JSON.stringify(inputs)}`).toEqual({ status: 'value', value: answered })
				seen.add(answered)
			}
			expect([...seen].sort(), key).toEqual(always.includes(key) ? [true] : [false, true])
		}
	}, 60_000)
})

describe('premises that have no answer for some inputs (2, 3)', () => {
	const outcome = (key: string, kind: string, rest: JsonObject = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...rest })
	const NOUNS = [noun('a', { type: 'integer', min: '0', max: '1000', optional: true }), noun('b', { type: 'integer', min: '0', max: '1000' }), noun('c', { type: 'integer', min: '0', max: '1000' }), FEATURE]
	const OPERATION: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: '去', outcomes: [outcome('done', 'success', { changes: ['c'] }), outcome('no', 'failure', { changes: ['c'] })] } as unknown as JsonObject }
	const condition = (key: string, predicate: unknown): SemanticOperation => rule(`tmp:${key}`, { anchors: [{ operationId: 'go', kind: 'condition', outcome: 'no', predicate: key }], expression: { predicates: { [key]: { predicate } } } })
	const effect = (alias: string, target: string, value: unknown): SemanticOperation => rule(alias, { anchors: [{ operationId: 'go', kind: 'effect', outcome: target }], expression: { effects: [{ outcome: target, set: { c: value } }] } })
	/** 只在 `differs` 成立時不同的兩個 `effect`。 */
	const pair = (target: string, differs: unknown) => [effect('tmp:e1', target, int(1)), effect('tmp:e2', target, when(differs, int(2), int(1)))]
	const conclusions = async (operations: readonly SemanticOperation[]) => {
		const { engine } = await expressionWorkspace(cleanup)
		await write(engine, [...NOUNS, OPERATION, ...operations])
		const list = await validate(engine)
		expect(list.filter(item => item.level === 'error')).toEqual([])
		return list.filter(item => item.code.startsWith('effect.')).map(item => [item.kind, item.code, item.message] as const)
	}
	const codes = async (operations: readonly SemanticOperation[]) => (await conclusions(operations)).map(([kind, code]) => [kind, code])
	const CONFLICT = ['knownContradiction', 'effect.conflict']
	const UNFINISHED = ['checkIncomplete', 'effect.conflict_check_incomplete']
	/** 沒有值、除以 0：條件求不出值的那些輸入。 */
	const CAUSES = [
		['a value that is not given', op('gt', n('a'), int(0)), op('not', given(n('a')))],
		['a division by zero', op('gt', { op: 'div', args: [int(10), n('b')], scale: 0, rounding: 'up' }, int(0)), op('eq', n('b'), int(0))],
	] as const

	it.each(CAUSES)('reports a conflict there when another condition settles the outcome, whatever the order: %s', async (_name, unanswered, there) => {
		const first = condition('first', unanswered)
		// `c` 是 0 時確定不行，不管另一個條件求不求得出。
		const second = condition('second', op('gt', n('c'), int(0)))
		const effects = pair('no', op('all', there, op('eq', n('c'), int(0))))
		for (const order of [[first, second], [second, first]]) expect(await codes([...order, ...effects])).toEqual([CONFLICT])
		// 只在別的條件都通過、只剩求不出的那個時不同：不知道選不選得到。
		const unsettled = pair('no', op('all', there, op('gt', n('c'), int(0))))
		for (const order of [[first, second], [second, first]]) expect(await codes([...order, ...unsettled])).toEqual([UNFINISHED])
	}, 60_000)

	it.each(CAUSES)('says the check did not finish when only such a condition decides: %s', async (_name, unanswered, there) => {
		const found = await conclusions([condition('first', unanswered), ...pair('done', there)])
		expect(found.map(([kind, code]) => [kind, code])).toEqual([UNFINISHED])
		expect(found[0]![2]).toContain('the Predicate first')
		expect(found[0]![2]).toContain('may have no answer for some inputs')
		// 求得出的輸入上不同，照樣是已知矛盾。
		expect(await codes([condition('first', unanswered), ...pair('done', op('eq', n('c'), int(5)))])).toEqual([CONFLICT])
		// 兩個永遠相同，但求不出的輸入可能發生：檢查沒有完成，不是證明。
		expect(await codes([condition('first', unanswered), ...pair('done', op('gt', n('c'), int(2_000)))])).toEqual([UNFINISHED])
	}, 60_000)

	it('changes nothing for conditions that always have an answer', async () => {
		const asked = condition('first', op('all', given(n('a')), op('gt', n('a'), int(0))))
		expect(await codes([asked, ...pair('done', op('not', given(n('a'))))])).toEqual([])
		expect(await codes([asked, ...pair('no', op('not', given(n('a'))))])).toEqual([CONFLICT])
		const guarded = condition('first', op('all', op('gt', n('b'), int(0)), op('gt', { op: 'div', args: [int(10), n('b')], scale: 0, rounding: 'up' }, int(1))))
		expect(await codes([guarded, ...pair('done', op('eq', n('b'), int(0)))])).toEqual([])
	}, 60_000)

	it('treats a table column without an answer the same way, in the table that decides and in one that is read', async () => {
		const share = rule('tmp:share', { expression: { formulas: { share: { type: { type: 'integer' }, expression: { op: 'div', args: [int(10), n('b')], scale: 0, rounding: 'up' } } } } })
		const zero = op('eq', n('b'), int(0))
		const decides = rule('tmp:table', { anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'may', inputs: [{ formula: 'share' }], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'few', when: { share: { lt: '5' } }, then: { result: 'done' } }, { key: 'many', when: { share: { gte: '5' } }, then: { result: 'no' } }] } })
		expect(await codes([share, decides, ...pair('done', zero)])).toEqual([UNFINISHED])
		expect(await codes([share, decides, ...pair('done', op('eq', n('b'), int(1)))])).toEqual([UNFINISHED])
		expect(await codes([share, decides, ...pair('done', op('eq', n('b'), int(10)))])).toEqual([CONFLICT])
		// 條件讀一張表的輸出，那張表的欄求不出。
		const level = rule('tmp:table', { decisionTable: { key: 'level', inputs: [{ formula: 'share' }], outputs: [{ key: 'high', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'few', when: { share: { lt: '5' } }, then: { high: false } }, { key: 'many', when: { share: { gte: '5' } }, then: { high: true } }] } })
		const reads = condition('first', op('eq', { output: 'level.high' }, { literal: { type: 'boolean', value: false } }))
		expect(await codes([share, level, reads, ...pair('done', zero)])).toEqual([UNFINISHED])
		expect(await codes([share, level, reads, ...pair('done', op('eq', n('b'), int(10)))])).toEqual([CONFLICT])
	}, 60_000)
})
