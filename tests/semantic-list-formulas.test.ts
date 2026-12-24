import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { blocksMerge } from '../src/platform/derived-index/validate'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { definitionText } from '../src/platform/semantic/expression-compile'
import { evaluateInIndex, rulePropertyViews } from '../src/platform/semantic/expression-reads'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { ruleSpecMutation } from '../src/platform/semantic/spec-mutation'
import { expressionWorkspace, indexOf, refusalOf, validate, write } from './support/expressions'

// 驗收依據（補格式組 2c-2 的清單公式，docs/plan/phase-1.md；設計 docs/rfc/research/logic-extension.md §3.2、§3.3、§3.4、§17.1 協作 84；D511、D512、D472）：
// (1) 公式的型別是清單時，運算式是一個 `collect`：挑、排、`limit` 取前幾筆、改寫每一筆。MCP 寫 `key`，存 ID，讀回來和寫的一樣；別的公式用 `{ formula }` 逐筆讀它，整份可以比 `eq`。
// (2) 寫了 `limit` 或宣告有順序、又沒有說怎麼排，是 B 級；整個運算式不是一個 `collect` 也是。
// (3) `limit` 切在並列的中間、並列的幾筆結果又不同時求不出值，有 D 級的提醒；結果相同時不算（D512）。清單有宣告順序時照原本的順序（D511）。
// (4) `limit` 是負的、識別值重複、超過 `maxItems` 時是超出宣告的範圍，提醒說是哪一種。
// (5) 協作 84：用筆數寫的「比它新的不到 N 個」有同分沒說清楚的提醒；說清楚了、或比的不是同一個值就沒有。
// (6) 例子列的預期值可以是整份清單；例子太弱的檢查也看清單公式。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const noun = (key: string, type: unknown, rest: object = {}): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type, ...rest } as JsonObject })
const rule = (alias: string, data: object): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } as unknown as JsonObject })
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const of = (item: string, field: string) => ({ field, of: item })
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const one = (value: string) => ({ literal: { type: 'enum', value } })
const integer = { type: 'integer' }
const blocks = (item: Parameters<typeof blocksMerge>[0][number]) => blocksMerge([item]).length > 0

const FIELDS = [{ key: 'id', type: { type: 'integer', min: '1', max: '9' } }, { key: 'savedAt', type: { type: 'integer', min: '0', max: '5' } }, { key: 'kind', type: { type: 'enum', values: ['auto', 'manual'] } }]
const NOUNS: readonly SemanticOperation[] = [
	noun('versions', { type: 'list', identity: 'id', maxItems: 4, fields: FIELDS }),
	noun('steps', { type: 'list', identity: 'id', ordered: true, maxItems: 4, fields: FIELDS }),
	noun('keep', { type: 'integer', min: '0', max: '3' }),
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '版本', summary: '保留版本。' } },
]
const AUTO = op('eq', of('v', 'kind'), one('auto'))
const NEWEST = { by: of('v', 'savedAt'), direction: 'desc' }
const BY_ID = { by: of('v', 'id') }
/** 協作 84：自動存的版本只留最新的 `keep` 個。 */
const KEPT = { op: 'collect', list: 'versions', as: 'v', where: AUTO, orderBy: [NEWEST, BY_ID], limit: { noun: 'keep' }, of: { record: { id: of('v', 'id'), reason: one('newest') } } }
const KEPT_TYPE = { type: 'list', identity: 'id', fields: [{ key: 'id', type: { type: 'integer', min: '1', max: '9' } }, { key: 'reason', type: { type: 'enum', values: ['newest', 'pinned'] } }] }
/** 清單公式 `kept`；值是 undefined 的部分拿掉。 */
const kept = (expression: object = {}, type: object = {}): JsonObject => JSON.parse(JSON.stringify({ type: { ...KEPT_TYPE, ...type }, expression: { ...KEPT, ...expression } })) as JsonObject
const formulas = (given: object, rest: object = {}) => rule('tmp:r', { expression: { formulas: given, ...rest } })

async function workspace(...operations: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...NOUNS, ...operations])
	return { engine, ids: result.aliases }
}
const found = async (...operations: readonly SemanticOperation[]) => {
	const { engine, ids } = await workspace(...operations)
	return (await validate(engine)).filter(item => item.node === ids['tmp:r'])
}
const version = (id: number, savedAt: number, kind = 'auto') => ({ id: String(id), savedAt: String(savedAt), kind })

describe('a formula that gives a list (1)', () => {
	it('stores IDs, reads back what was written and shows it as text', async () => {
		const written = {
			kept: kept({}, { ordered: true }),
			keptCount: { type: integer, expression: { op: 'count', list: { formula: 'kept' }, as: 'k', where: op('eq', of('k', 'reason'), one('newest')) } },
			top: { type: { type: 'integer', optional: true }, expression: { op: 'collect', list: { formula: 'kept' }, first: true, of: { field: 'id' } } },
			autos: { type: { noun: 'versions' }, expression: { op: 'collect', list: 'versions', where: op('eq', { field: 'kind' }, one('auto')) } },
			again: { type: { noun: 'versions' }, expression: { op: 'collect', list: { formula: 'autos' }, as: 'v', orderBy: [NEWEST, BY_ID], limit: { op: 'count', list: { formula: 'kept' } } } },
		}
		const same = { predicate: op('eq', { formula: 'autos' }, { noun: 'versions' }) }
		const { engine, ids } = await workspace(formulas(written, { predicates: { allAuto: same } }))
		expect((await validate(engine)).filter(item => item.level === 'error')).toEqual([])
		const view = (await readSemanticNodeById(engine, ids['tmp:r']!)).view!
		expect(view.node.data.expression).toMatchObject({ formulas: Object.fromEntries(Object.entries(written).map(([key, item]) => [key, { expression: item.expression }])), predicates: { allAuto: same } })
		expect(view.node.data.expression).toMatchObject({ formulas: { autos: { type: { noun: 'versions' } }, kept: { type: { type: 'list', ordered: true, fields: [{ key: 'id' }, { key: 'reason' }] } } } })
		const world = indexWorld(await indexOf(engine))
		const definitions = world.definitionsOf(ids['tmp:r']!)
		for (const { id } of definitions) expect(JSON.stringify(world.definition(id)!.element)).not.toContain('savedAt')
		expect(definitions.map(({ id }) => definitionText(world, id))).toEqual([
			'kept = { id: v.id, reason: newest } of the first keep of v in versions where v.kind = auto ordered by v.savedAt descending, then v.id ascending',
			'keptCount = count of k in kept where k.reason = newest',
			'top = id of the first of kept',
			'autos = each of versions where kind = auto',
			'again = the first (count of kept) of v in autos ordered by v.savedAt descending, then v.id ascending',
			'allAuto ⇔ autos = versions',
		])
	})

	it('computes the list, and formulas that read it', async () => {
		const { engine } = await workspace(formulas({
			kept: kept({}, { ordered: true }),
			keptCount: { type: integer, expression: { op: 'count', list: { formula: 'kept' } } },
			top: { type: { type: 'integer', optional: true }, expression: { op: 'collect', list: { formula: 'kept' }, first: true, of: { field: 'id' } } },
			lastSteps: { type: { noun: 'steps' }, expression: { op: 'collect', list: 'steps', as: 'v', orderBy: [NEWEST], limit: int(2) } },
		}))
		const index = await indexOf(engine)
		const values = async (inputs: object, ...definitions: string[]) => {
			const evaluation = await evaluateInIndex(index, { definitions, inputs: inputs as JsonObject })
			return Object.fromEntries(evaluation.results.map(item => [item.name, item.status === 'value' ? item.value : item.status]))
		}
		const versions = [version(3, 1), version(4, 5, 'manual'), version(2, 5), version(1, 5)]
		const reason = 'newest'
		expect(await values({ versions, keep: '2' }, 'kept', 'keptCount', 'top')).toEqual({ kept: [{ id: '1', reason }, { id: '2', reason }], keptCount: '2', top: '1' })
		expect(await values({ versions, keep: '3' }, 'kept')).toEqual({ kept: [{ id: '1', reason }, { id: '2', reason }, { id: '3', reason }] })
		expect(await values({ versions, keep: '0' }, 'kept', 'keptCount')).toEqual({ kept: [], keptCount: '0' })
		// 有宣告順序的清單，平手照原本的順序（D511）。
		expect(await values({ steps: [version(3, 1), version(2, 5), version(1, 5)] }, 'lastSteps')).toEqual({ lastSteps: [version(2, 5), version(1, 5)] })
	})

	it('proves a property of the list, and finds one that does not hold', async () => {
		const few = (most: unknown) => ({ holds: op('lte', { op: 'count', list: { formula: 'kept' } }, most) })
		const { engine, ids } = await workspace(formulas({ kept: kept() }, { properties: { few: few({ noun: 'keep' }), fewer: few(int(1)) } }))
		expect((await validate(engine)).filter(item => item.node === ids['tmp:r']).map(item => item.code)).toEqual(['property.counterexample'])
		const views = (await rulePropertyViews(indexWorld(await indexOf(engine)), ids['tmp:r']!)).map(view => JSON.stringify(view))
		expect(views.filter(view => view.includes('"proved"'))).toHaveLength(1)
	}, 60_000)
})

describe('what is written wrong (2; D472)', () => {
	const errors = async (...args: Parameters<typeof formulas>) => (await found(formulas(...args))).filter(item => item.level === 'error').map(item => [item.code, item.path.replace(/^\/expression\/formulas\/[^/]+/u, ''), blocks(item), item.message] as const)

	it.each([
		['limit without an order', kept({ orderBy: undefined }), '/expression/limit', 'limit has no first items to keep; write orderBy'],
		['an ordered result without an order', kept({ orderBy: undefined, limit: undefined }, { ordered: true }), '', 'declares "ordered": true'],
		['a negative limit', kept({ limit: int(-1) }), '/expression/limit', 'it cannot be negative'],
		['not a collect', { type: KEPT_TYPE, expression: int(1) }, '/expression', 'The expression of a list formula is one collect without first, or a concat of them'],
		['optional', { type: { noun: 'versions', optional: true }, expression: { op: 'collect', list: 'versions' } }, '/type/noun', 'which always has a value (it can be empty): leave out optional'],
	])('refuses %s in validate', async (_, formula, path, message) => {
		expect(await errors({ kept: formula })).toEqual([[expect.any(String), path, true, expect.stringContaining(message)]])
	})

	it('refuses reading it as one value, and reading the items of a formula that is not a list', async () => {
		expect(await errors({ kept: kept(), sum: { type: integer, expression: op('add', { formula: 'kept' }, int(1)) } })).toEqual([['expression.composition_invalid', '/expression/args/0', true, expect.stringContaining('is a list; read its items')]])
		expect(await errors({ single: { type: integer, expression: int(1) }, items: { type: integer, expression: { op: 'count', list: { formula: 'single' } } } })).toEqual([['semantic.expression_invalid', '/expression/list', true, expect.stringContaining('is not a list')]])
	})

	it('refuses first and limit together when writing', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		expect(JSON.stringify(await refusalOf(write(engine, [...NOUNS, formulas({ kept: kept({ first: true }) })])))).toContain('collect takes either first or limit, not both')
	})

	it('refuses setting a whole list noun to one, and a collect without first inside another expression', async () => {
		const save: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:o', data: { key: 'saveVersion', title: '存版本', outcomes: [{ key: 'saved', code: 'SAVED', title: '已存', kind: 'success', changes: ['versions'] }] } as unknown as JsonObject }
		const autos = { type: { noun: 'versions' }, expression: { op: 'collect', list: 'versions', as: 'v', where: AUTO } }
		const set = await found(save, rule('tmp:r', { anchors: [{ operationId: 'saveVersion', kind: 'effect', outcome: 'saved' }], expression: { formulas: { autos }, effects: [{ outcome: 'saved', set: { versions: { formula: 'autos' } } }] } }))
		expect(set.map(item => [item.level, item.path.replace(/[0-9a-f-]{36}/gu, '*'), item.message])).toEqual([['error', '/expression/effects/0/set/*', expect.stringContaining('an effect or a followUp changes it with map')]])
		const nested = refusalOf(workspace(formulas({ size: { type: integer, expression: op('add', autos.expression, int(1)) } })))
		expect((await nested).map(item => item.message)).toEqual([expect.stringContaining('collect')])
	})

	it('names optional, with and without a rewritten item', async () => {
		expect(await errors({ kept: { type: { noun: 'versions', optional: true }, expression: { op: 'collect', list: 'versions', as: 'v', of: { record: { id: of('v', 'id'), savedAt: of('v', 'savedAt'), kind: of('v', 'kind') } } } } })).toEqual([['expression.reference_kind', '/type/noun', true, expect.stringContaining('leave out optional')]])
		expect((await refusalOf(workspace(formulas({ kept: kept({}, { optional: true }) })))).map(item => [item.code, item.message])).toEqual([['semantic.expression_invalid', expect.stringContaining('optional')]])
	})

	it('says to read the formula instead of defining a list noun with it', async () => {
		const { engine, ids } = await workspace(noun('autos', { type: 'list', identity: 'id', fields: FIELDS }, { definedBy: { formula: 'kept' } }), formulas({ kept: { type: { noun: 'versions' }, expression: { op: 'collect', list: 'versions' } } }))
		const reported = (await validate(engine)).filter(item => item.node === ids['tmp:autos'])
		expect(reported.map(item => item.code)).toEqual(['noun.defined_by_type'])
		expect(reported[0]!.message).toContain('{ formula }')
	})
})

describe('an order that is not settled (3; D511, D512)', () => {
	const codes = async (...args: Parameters<typeof kept>) => (await found(formulas({ kept: kept(...args) }))).map(item => [item.level, item.kind, item.code, blocks(item)])
	const TIED = [['advisory', 'unfinished', 'formula.order_tied', false]]

	it('reports limit cutting between items that tie, with inputs that do it', async () => {
		const reported = await found(formulas({ kept: kept({ orderBy: [NEWEST] }) }))
		expect(reported.map(item => [item.level, item.kind, item.code, blocks(item)])).toEqual(TIED)
		expect(reported[0]!.message).toContain('has items that tie where their order changes the result')
		const inputs = Object.values((reported[0] as unknown as { sampling: { inputs: Record<string, unknown> } }).sampling.inputs)
		const autos = (inputs.find(Array.isArray) as ReturnType<typeof version>[]).filter(item => item.kind === 'auto')
		const keep = Number(inputs.find(item => !Array.isArray(item)))
		const newest = autos.map(item => Number(item.savedAt)).sort((a, b) => b - a)
		expect(newest[keep - 1]).toBe(newest[keep])
	}, 60_000)

	it('does not when the order settles it, or the items that tie give the same result', async () => {
		expect(await codes()).toEqual([])
		const same = { of: { record: { reason: one('newest') } } }
		expect(await codes({ orderBy: [NEWEST], ...same }, { identity: undefined, fields: [KEPT_TYPE.fields[1]] })).toEqual([])
		expect(await codes({ orderBy: [NEWEST], list: 'steps' })).toEqual([])
		// 沒有 `limit`、結果又沒有順序：怎麼排都一樣。
		expect(await codes({ orderBy: [NEWEST], limit: undefined })).toEqual([])
	}, 60_000)

	it('reports a result that is ordered', async () => {
		expect(await codes({ orderBy: [NEWEST], limit: undefined }, { ordered: true })).toEqual(TIED)
	}, 60_000)
})

describe('conditions made from a list formula', () => {
	it('finds the conflict when limit asks a predicate by name or reads a list itself', async () => {
		const target = noun('target', { type: 'integer', min: '0', max: '9' })
		const go: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:o', data: { key: 'go', title: '去', outcomes: [{ key: 'refused', code: 'REFUSED', title: '不能', kind: 'failure' }, { key: 'done', code: 'DONE', title: '好了', kind: 'success', changes: ['target'] }] } as unknown as JsonObject }
		const more = op('gt', { noun: 'keep' }, int(1))
		const effect = (alias: string, value: number) => rule(alias, { anchors: [{ operationId: 'go', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { target: int(value) } }] } })
		const choose = (condition: unknown) => ({ op: 'if', condition, then: int(1), else: int(2) })
		const early = (as?: string) => ({ op: 'exists', list: 'versions', ...(as ? { as } : {}), holds: op('gt', { field: 'savedAt', ...(as ? { of: as } : {}) }, int(3)) })
		const some = { op: 'count', list: 'versions', where: op('gt', { field: 'savedAt' }, int(3)) }
		for (const [large, limit] of [[more, choose(more)], [more, choose({ predicate: 'large' })], [more, some], [early(), choose({ predicate: 'large' })], [early('first0'), choose({ predicate: 'large' })], [early('v'), choose({ predicate: 'large' })]] as const) {
			const limited = kept({ orderBy: [NEWEST], limit })
			const refused = rule('tmp:r', { anchors: [{ operationId: 'go', kind: 'condition', outcome: 'refused', predicate: 'some' }], expression: { formulas: { kept: limited }, predicates: { large: { predicate: large }, some: { predicate: op('gt', { op: 'count', list: { formula: 'kept' } }, int(0)) } } } })
			const { engine, ids } = await workspace(target, go, refused, effect('tmp:a', 1), effect('tmp:b', 2))
			expect((await validate(engine)).filter(item => item.node === ids['tmp:o']).map(item => item.code)).toEqual(['effect.conflict'])
		}
	}, 60_000)
})

describe('a result outside the declared list (4)', () => {
	it.each([
		['a negative limit', kept({ limit: op('sub', { noun: 'keep' }, int(1)) }), 'limit is -1; it is how many items to keep, so it cannot be negative'],
		['too many items', kept({}, { maxItems: 2 }), 'kept has 3 items; its type allows at most 2'],
		['an identity that is not unique', kept({ of: { record: { id: int(1), reason: one('newest') } } }), 'id'],
		['a field outside its range', kept({ of: { record: { id: of('v', 'savedAt'), reason: one('newest') } } }), 'kept.id is outside 1..9'],
	])('says that it is %s', async (_, formula, message) => {
		const reported = (await found(formulas({ kept: formula }))).filter(item => item.code === 'formula.result_out_of_range')
		expect(reported).toHaveLength(1)
		expect(reported[0]).toMatchObject({ level: 'advisory', kind: 'knownContradiction' })
		expect(reported[0]!.message).toContain(message)
	}, 60_000)
})

describe('ranking by counting (5; collaboration 84)', () => {
	const newer = (where: unknown, list = 'versions') => ({ op: 'collect', list, as: 'v', where: op('lt', { op: 'count', list, as: 'o', where }, { noun: 'keep' }), of: KEPT.of })
	const later = op('gt', of('o', 'savedAt'), of('v', 'savedAt'))
	const same = op('eq', of('o', 'savedAt'), of('v', 'savedAt'))
	const ranks = async (expression: object) => (await found(formulas({ kept: { type: KEPT_TYPE, expression } }))).filter(item => item.code.endsWith('rank_tied'))

	it('reports items with the same value, in formulas, predicates and effects', async () => {
		const [reported, ...more] = await ranks(newer(later))
		expect(more).toEqual([])
		expect(reported).toMatchObject({ level: 'advisory', kind: 'unfinished', code: 'formula.rank_tied' })
		expect(blocks(reported!)).toBe(false)
		expect(reported!.message).toContain('ranks an item of versions by counting the items whose savedAt is larger or smaller')
		expect(reported!.message).toContain('also compare id (the identity) when savedAt is equal')
		// 排除自己不算說清楚。
		expect(await ranks(newer(op('all', later, op('neq', of('o', 'id'), of('v', 'id')))))).toHaveLength(1)
		const rank = op('lt', { op: 'count', list: 'versions', as: 'o', where: op('lt', of('v', 'savedAt'), of('o', 'savedAt')) }, int(2))
		expect((await found(rule('tmp:r', { expression: { predicates: { recent: { predicate: { op: 'exists', list: 'versions', as: 'v', holds: rank } } } } }))).map(item => item.code)).toEqual(['formula.rank_tied'])
		const save: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:o', data: { key: 'saveVersion', title: '存版本', outcomes: [{ key: 'saved', code: 'SAVED', title: '已存', kind: 'success', changes: ['versions'] }] } as unknown as JsonObject }
		const effect = { anchors: [{ operationId: 'saveVersion', kind: 'effect', outcome: 'saved' }], expression: { effects: [{ outcome: 'saved', set: { versions: { op: 'map', as: 'v', set: { kind: { op: 'if', condition: rank, then: one('auto'), else: one('manual') } } } } }] } }
		expect((await found(save, rule('tmp:r', effect))).map(item => item.code)).toEqual(['effect.rank_tied'])
	}, 60_000)

	it('does not when equal values are settled, or something else is counted', async () => {
		expect(await ranks(newer(op('any', later, op('all', same, op('gt', of('o', 'id'), of('v', 'id'))))))).toEqual([])
		expect(await ranks(newer(op('any', later, op('all', same, op('lt', { position: 'o' }, { position: 'v' }))), 'steps'))).toEqual([])
		expect(await ranks(newer(op('gt', of('o', 'id'), of('v', 'id'))))).toEqual([])
		expect(await ranks(newer(op('gt', of('o', 'savedAt'), of('v', 'id'))))).toEqual([])
		expect(await ranks(newer(same))).toEqual([])
		// 數的是另一份清單：不是在這份清單裡排名，即使欄位相同。
		const autos = { type: { noun: 'versions' }, expression: { op: 'collect', list: 'versions', where: op('eq', { field: 'kind' }, one('auto')) } }
		const among = (list: unknown, count: unknown) => ({ op: 'collect', list, as: 'v', where: op('lt', { op: 'count', list: count, as: 'o', where: later }, { noun: 'keep' }), of: KEPT.of })
		const rankedIn = async (list: unknown, count: unknown) => (await found(formulas({ autos, kept: { type: KEPT_TYPE, expression: among(list, count) } }))).filter(item => item.code === 'formula.rank_tied')
		expect(await rankedIn('versions', { formula: 'autos' })).toEqual([])
		expect(await rankedIn({ formula: 'autos' }, { formula: 'autos' })).toHaveLength(1)
		// 兩邊各混了別的一筆，不是兩筆的同一個值。
		const mixed = { op: 'forall', list: 'versions', as: 'w', holds: { op: 'exists', list: 'versions', as: 'v', holds: op('eq', { op: 'count', list: 'versions', as: 'o', where: op('gt', op('add', of('o', 'savedAt'), of('w', 'savedAt')), op('add', of('v', 'savedAt'), of('v', 'savedAt'))) }, int(0)) } }
		expect((await found(rule('tmp:r', { expression: { predicates: { mixed: { predicate: mixed } } } }))).map(item => item.code)).toEqual([])
		// 一段範圍裡的筆數：前兩個單位內的、兩筆之間的。
		const window = op('all', op('lte', of('o', 'savedAt'), of('v', 'savedAt')), op('gte', of('o', 'savedAt'), op('sub', of('v', 'savedAt'), int(2))))
		expect(await ranks(newer(window))).toEqual([])
		const between = { op: 'count', list: 'versions', as: 'o', where: op('all', op('gt', of('o', 'savedAt'), of('v', 'savedAt')), op('lt', of('o', 'savedAt'), of('w', 'savedAt'))) }
		expect((await found(rule('tmp:r', { expression: { predicates: { next: { predicate: { op: 'exists', list: 'versions', as: 'v', holds: { op: 'exists', list: 'versions', as: 'w', holds: op('eq', between, int(0)) } } } } } }))).map(item => item.code)).toEqual([])
		// 另一個條件只是篩選誰算進去、方向相同，或在 `any` 的另一個分支，都還是排名。
		expect(await ranks(newer(op('all', later, op('lte', of('o', 'savedAt'), of('o', 'id')))))).toHaveLength(1)
		expect(await ranks(newer(op('all', later, op('gt', of('o', 'savedAt'), op('sub', of('v', 'savedAt'), int(1))))))).toHaveLength(1)
		expect(await ranks(newer(op('any', later, op('lt', of('o', 'savedAt'), op('sub', of('v', 'savedAt'), int(1))))))).toHaveLength(1)
		// 一段範圍裡另外比了別的值：那個值才是排名，和條件的順序無關。
		const score = (item: string) => op('add', of(item, 'savedAt'), of(item, 'id'))
		for (const args of [[window, op('gt', score('o'), score('v'))], [op('gt', score('o'), score('v')), window]]) expect(await ranks(newer(op('all', ...args)))).toHaveLength(1)
		// `not` 裡面的方向相反。
		expect(await ranks(newer(op('all', op('not', op('gt', of('o', 'savedAt'), of('v', 'savedAt'))), op('gte', of('o', 'savedAt'), op('sub', of('v', 'savedAt'), int(2))))))).toEqual([])
		// 只多一個固定的界限，還是排名。
		for (const bound of ['gte', 'lte']) expect(await ranks(newer(op('all', later, op(bound, of('o', 'savedAt'), int(4)))))).toHaveLength(1)
		expect(await ranks({ ...newer(op('gt', of('o', 'savedAt'), of('v', 'savedAt'))), where: op('lt', { op: 'count', list: 'steps', as: 'o', where: later }, { noun: 'keep' }) })).toEqual([])
	}, 60_000)
})

describe('examples (6)', () => {
	const row = (versions: readonly object[], keep: string, expected: unknown) => ({ source: 'requirement', values: { versions, keep }, expect: { kept: expected } })
	const scenario = (rows: readonly object[]): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '留版本', given: ['有版本'], when: ['存檔'], then: ['看到留下的'], demonstrates: ['tmp:r'], examples: { inputs: ['versions', 'keep'], expects: ['kept'], rows } } as unknown as JsonObject })
	const item = (id: number) => ({ id: String(id), reason: 'newest' })
	const reported = async (type: object, ...rows: readonly object[]) => {
		const { engine, ids } = await workspace(formulas({ kept: kept({}, type) }), scenario(rows))
		return (await validate(engine)).filter(entry => entry.node === ids['tmp:s']).map(entry => entry.code)
	}
	const versions = [version(3, 1), version(2, 5), version(1, 5)]

	it('compares the whole list, by position only when the formula declares an order', async () => {
		expect(await reported({ ordered: true }, row(versions, '2', [item(1), item(2)]))).toEqual([])
		expect(await reported({ ordered: true }, row(versions, '2', [item(2), item(1)]))).toEqual(['example.mismatch'])
		expect(await reported({}, row(versions, '2', [item(2), item(1)]))).toEqual(['example.list_order'])
		expect(await reported({}, row(versions, '2', [item(1), item(3)]))).toEqual(['example.mismatch'])
		expect(await reported({}, row(versions, '0', []))).toEqual([])
	}, 60_000)

	it('reports a value that is not such a list', async () => {
		expect(await reported({}, row(versions, '2', '1'))).toEqual(['example.value_invalid'])
		expect(await reported({}, row(versions, '2', [{ id: '1' }]))).toHaveLength(1)
	})

	it('reports examples that cannot tell the order, the filter or the limit', async () => {
		const weak = async (...rows: readonly object[]) => {
			const { engine, ids } = await workspace(formulas({ kept: kept({ limit: int(2) }) }), scenario(rows))
			return (await ruleSpecMutation(await indexOf(engine), ids['tmp:r']!)).findings.map(finding => finding.mutant.change as string).sort()
		}
		expect(await weak(row([version(1, 1)], '2', [item(1)]))).toEqual(['decrease', 'direction', 'direction', 'increase', 'orderKey', 'orderKey', 'where'])
		expect(await weak(row([version(1, 5), version(2, 5), version(3, 5), version(4, 5, 'manual')], '2', [item(1), item(2)]), row([version(4, 5), version(3, 4), version(2, 1), version(1, 5, 'manual')], '2', [item(4), item(3)]))).toEqual([])
	}, 60_000)
})
