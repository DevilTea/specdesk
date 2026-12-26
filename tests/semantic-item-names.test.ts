import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { definitionText } from '../src/platform/semantic/expression-compile'
import { evaluateInIndex, rulePropertyViews } from '../src/platform/semantic/expression-reads'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { ruleSpecMutation } from '../src/platform/semantic/spec-mutation'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusalOf, stored, validate, write } from './support/expressions'

// 驗收依據（補格式組 2a 的代號和巢狀，docs/plan/phase-1.md；設計 docs/rfc/research/logic-extension.md §3.1、§17.1；D487 (2)）：
// (1) 逐筆的運算寫 `as`、欄位寫 `of`，每一種都能放在別的裡面；存 ID、寫 `key`，讀回來原樣寫回存檔不變。
// (2) 代號重複、不存在、讀得到不只一筆卻沒寫是哪一筆，寫入就拒絕（A 級），指出位置。
// (3) 協作 59（每個有 owner 的檔案都要有任一位 owner 核准）、自家規格 94（和它一樣的只有一筆）、清單每一筆裡面的清單，求值、抽樣和證明都做得到；
//     協作 59 寫錯成「任何一位 owner 核准」找得到反例。
// (4) `effect` 的 `map` 可以取代號，幾個 `effect` 各取各的代號時照內容比。
// (5) 規格 mutation 換量詞；交接寫出代號；只看幾個資源的驗證和整份的相同。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const noun = (alias: string, key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias, data: { key, title: key, definition: `${key}。`, type } as JsonObject })
const rule = (alias: string, data: object): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } as JsonObject })
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const of = (item: string, field: string, ...follow: string[]) => ({ field, of: item, ...(follow.length > 0 ? { follow } : {}) })
const each = (kind: 'forall' | 'exists', list: unknown, as: string | undefined, holds: unknown) => ({ op: kind, list, ...(as === undefined ? {} : { as }), holds })
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const text = { type: 'text' }
const quantity = { type: 'integer', min: '0', max: '9' }
const LINES = { type: 'list', identity: 'sku', maxItems: 2, fields: [{ key: 'sku', type: text }, { key: 'qty', type: quantity }, { key: 'spare', type: { ...quantity, optional: true } }] }

const NOUNS: readonly SemanticOperation[] = [
	noun('tmp:files', 'files', { type: 'list', identity: 'path', maxItems: 2, fields: [{ key: 'path', type: text }] }),
	noun('tmp:owners', 'owners', { type: 'list', maxItems: 2, fields: [{ key: 'file', type: { type: 'ref', list: 'files' } }, { key: 'user', type: text }] }),
	noun('tmp:approvals', 'approvals', { type: 'list', identity: 'user', maxItems: 2, fields: [{ key: 'user', type: text }] }),
	noun('tmp:names', 'names', { type: 'list', identity: 'id', maxItems: 3, fields: [{ key: 'id', type: text }, { key: 'key', type: text }] }),
	noun('tmp:orders', 'orders', { type: 'list', identity: 'id', maxItems: 2, fields: [{ key: 'id', type: text }, { key: 'size', type: quantity }, { key: 'lines', type: LINES }] }),
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '合併', summary: '核准和訂單。' } },
]
const owns = op('eq', of('o', 'file'), of('file', 'path'))
const approved = each('exists', 'approvals', 'a', op('eq', of('a', 'user'), of('o', 'user')))
/** 協作 59：沒有 owner 的檔案不用核准。 */
const EVERY_OWNED = each('forall', 'files', 'file', op('any', op('not', each('exists', 'owners', 'o', owns)), each('exists', 'owners', 'o', op('all', owns, approved))))
/** 寫錯成只要有任何一位 owner 核准。 */
const ANY_OWNER = op('any', op('eq', { op: 'count', list: 'owners' }, int(0)), each('exists', 'owners', 'o', approved))
/** 自家規格 94：和它一樣的只有一筆。 */
const UNIQUE = each('forall', 'names', 'a', op('eq', { op: 'count', list: 'names', as: 'b', where: op('eq', { op: 'foldCase', arg: of('b', 'key'), letters: 'ascii' }, { op: 'foldCase', arg: of('a', 'key'), letters: 'ascii' }) }, int(1)))
const linesOf = (item: string) => of(item, 'lines')
/** 每張訂單的每筆明細數量都大於 0；訂單的大小是明細的筆數。 */
const FILLED = each('forall', 'orders', 'order', each('forall', linesOf('order'), 'line', op('gt', of('line', 'qty'), int(0))))
const SIZED = each('forall', 'orders', 'order', op('eq', { op: 'count', list: linesOf('order') }, of('order', 'size')))
const TOTAL = { op: 'sum', list: 'orders', as: 'order', of: { op: 'sum', list: linesOf('order'), as: 'line', of: of('line', 'qty') } }

const RULE = rule('tmp:r', { expression: {
	formulas: { total: { type: { type: 'integer' }, expression: TOTAL } },
	predicates: Object.fromEntries(Object.entries({ everyOwned: EVERY_OWNED, anyOwner: ANY_OWNER, unique: UNIQUE, filled: FILLED, sized: SIZED }).map(([key, predicate]) => [key, { predicate }])),
} })

async function workspace(extra: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...NOUNS, RULE, ...extra])
	return { engine, ids: result.aliases }
}
type Workspace = Awaited<ReturnType<typeof workspace>>
const found = async ({ engine, ids }: Workspace, alias: string) => (await validate(engine)).filter(item => item.node === ids[alias])

const files = (...paths: string[]) => paths.map(path => ({ path }))
const owner = (file: string, user: string) => ({ file, user })
const users = (...names: string[]) => names.map(user => ({ user }))
const names = (...keys: string[]) => keys.map((key, index) => ({ id: `d${index}`, key }))
const order = (id: string, size: number, ...lines: [string, number][]) => ({ id, size: String(size), lines: lines.map(([sku, qty]) => ({ sku, qty: String(qty) })) })
const HALF = { files: files('web', 'pay'), owners: [owner('web', 'ann'), owner('pay', 'bo')], approvals: users('ann') }

describe('naming the item that is read (1, 3; D487 (2))', () => {
	it('stores fields by ID and keeps the names; writes what it read back unchanged', async () => {
		const { engine, ids } = await workspace()
		const before = await stored(engine, 'rule', ids['tmp:r']!)
		const saved = JSON.stringify(before.expression)
		for (const key of ['path', 'user', 'qty', 'lines', 'orders']) expect(saved, key).not.toContain(`"${key}"`)
		expect(saved).toContain('"of":"order"')
		const view = (await readSemanticNodeById(engine, ids['tmp:r']!)).view!
		expect(view.node.data.expression).toMatchObject({ formulas: { total: { expression: TOTAL } }, predicates: { everyOwned: { predicate: EVERY_OWNED }, unique: { predicate: UNIQUE }, filled: { predicate: FILLED }, sized: { predicate: SIZED } } })
		await write(engine, [{ op: 'update', id: ids['tmp:r']!, data: view.node.data as JsonObject }], { [ids['tmp:r']!]: view.resource.revision })
		expect((await stored(engine, 'rule', ids['tmp:r']!)).expression).toEqual(before.expression)
		expect((await found({ engine, ids }, 'tmp:r')).filter(item => item.level === 'error')).toEqual([])
	})

	it('evaluates every pairing of the items', async () => {
		const index = await indexOf((await workspace()).engine)
		const run = async (definition: string, inputs: object) => {
			const [result] = (await evaluateInIndex(index, { definitions: [definition], inputs: inputs as JsonObject })).results
			return result && 'value' in result ? result.value : [definition, result]
		}
		expect(await run('everyOwned', HALF)).toBe(false)
		expect(await run('anyOwner', { owners: HALF.owners, approvals: HALF.approvals })).toBe(true)
		expect(await run('everyOwned', { ...HALF, approvals: users('ann', 'bo') })).toBe(true)
		expect(await run('everyOwned', { files: files('web', 'readme'), owners: [owner('web', 'cy'), owner('web', 'ann')], approvals: users('ann') })).toBe(true)
		expect(await run('unique', { names: names('orderId', 'total') })).toBe(true)
		expect(await run('unique', { names: names('orderId', 'orderID') })).toBe(false)
		const orders = [order('1', 2, ['a', 1], ['b', 3]), order('2', 0)]
		expect(await run('total', { orders })).toBe('4')
		expect(await run('filled', { orders })).toBe(true)
		expect(await run('sized', { orders })).toBe(true)
		expect(await run('filled', { orders: [orders[0], order('2', 1, ['a', 0])] })).toBe(false)
		expect(await run('sized', { orders: [orders[0], order('2', 0, ['a', 1])] })).toBe(false)
	})

	it('finds an input that the wrong rule accepts, and proves the right one against itself (3)', async () => {
		const property = (assume: unknown, holds: unknown) => ({ assume, holds })
		const space = await workspace([rule('tmp:p', { expression: { properties: {
			wrong: property({ predicate: 'anyOwner' }, { predicate: 'everyOwned' }),
			allApproved: property(each('forall', 'owners', 'o', approved), { predicate: 'everyOwned' }),
			unique: property({ predicate: 'unique' }, each('forall', 'names', 'x', each('forall', 'names', 'y', op('any', op('eq', of('x', 'id'), of('y', 'id')), op('neq', of('x', 'key'), of('y', 'key')))))),
			inner: property({ predicate: 'filled' }, op('not', each('exists', 'orders', 'p', each('exists', linesOf('p'), 'q', op('eq', of('q', 'qty'), int(0)))))),
		} } })])
		const checks = Object.fromEntries((await rulePropertyViews(indexWorld(await indexOf(space.engine)), space.ids['tmp:p']!)).map(item => [item.key, item.checks!.find(check => check.claim === 'property')!]))
		expect(checks.wrong).toMatchObject({ status: 'counterexample' })
		expect(checks.allApproved).toMatchObject({ level: 'proved' })
		expect(checks.unique!.status).not.toBe('counterexample')
		expect(checks.inner).toMatchObject({ level: 'proved' })
	}, 30_000)

	it('checks lists without a limit completely up to 4 items each (logic-extension §1.4)', async () => {
		const open = NOUNS.map(item => JSON.parse(JSON.stringify(item).replaceAll(/"maxItems":\d+,/gu, '')) as SemanticOperation)
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases } = await write(engine, [...open, rule('tmp:p', { expression: { properties: { allApproved: { assume: each('forall', 'owners', 'o', approved), holds: EVERY_OWNED } } } })])
		const check = (await rulePropertyViews(indexWorld(await indexOf(engine)), aliases['tmp:p']!))[0]!.checks!.find(item => item.claim === 'property')!
		expect(check).toMatchObject({ level: 'bounded' })
		expect(check.size).toBeGreaterThanOrEqual(4)
	}, 30_000)

	it('reads the lists inside the items of a loosened noun', async () => {
		const loose = noun('tmp:incoming', 'incoming', { noun: 'orders', loosen: ['size', 'lines.qty'] })
		const given = (item: string, field: string) => op('isPresent', of(item, field))
		const complete = each('forall', 'incoming', 'order', op('all', given('order', 'size'), each('forall', linesOf('order'), 'line', given('line', 'qty'))))
		const space = await workspace([loose, rule('tmp:n', { expression: { predicates: { complete: { predicate: complete } } } })])
		expect(await found(space, 'tmp:n')).toEqual([])
		const run = async (incoming: unknown) => (await evaluateInIndex(await indexOf(space.engine), { definitions: ['complete'], inputs: { incoming } as unknown as JsonObject })).results[0]
		expect(await run([order('1', 1, ['a', 1])])).toMatchObject({ value: true })
		expect(await run([{ id: '1', size: '1', lines: [{ sku: 'a' }] }])).toMatchObject({ value: false })
	})
})

describe('names that cannot be resolved are refused on write (2; D472)', () => {
	const BASE = '/operations/6/data/expression/predicates/x/predicate'
	const refused = async (predicate: unknown) => {
		const { engine } = await expressionWorkspace(cleanup)
		return refusalOf(write(engine, [...NOUNS, rule('tmp:x', { expression: { predicates: { x: { predicate } } } })]))
	}
	const inner = (as: string | undefined, holds: unknown) => each('forall', 'orders', 'order', each('forall', linesOf('order'), as, holds))

	it('names the place and the names that exist', async () => {
		const [unknown] = await refused(inner('line', op('gt', of('nobody', 'qty'), int(0))))
		expect(unknown).toMatchObject({ code: 'semantic.expression_invalid', path: `${BASE}/holds/holds/args/0/of` })
		expect(unknown!.message).toContain('the items here are order, line')
		const [list] = await refused(each('forall', 'orders', 'order', each('forall', linesOf('nobody'), 'line', op('gt', of('line', 'qty'), int(0)))))
		expect(list).toMatchObject({ code: 'semantic.expression_invalid', path: `${BASE}/holds/list/of` })
		const [none] = await refused(each('forall', 'orders', undefined, op('gt', of('order', 'size'), int(0))))
		expect(none!.message).toContain('name the item with as')
	})

	it('says that the list is wrong, not the field read from it', async () => {
		const over = (list: unknown) => refused(each('forall', 'orders', 'order', each('forall', list, 'line', op('gt', of('line', 'qty'), int(0)))))
		const [scalar, ...more] = await over(of('order', 'size'))
		expect(more).toEqual([])
		expect(scalar!.message).toContain('orders.size is not a list, so change the list')
		// 清單的名稱寫錯時只報清單。
		const list = `${BASE}/holds/list`
		expect((await over(of('order', 'linez'))).map(item => item.path)).toEqual([`${list}/field`])
		expect((await over({ ...linesOf('order'), run: 'followUp' })).map(item => [item.path, item.message.startsWith('list is the name of a list noun')])).toEqual([[`${list}`, true]])
		// 清單不能經過 ref。
		const [ref] = await refused(each('forall', 'owners', 'o', each('forall', of('o', 'file', 'path'), 'x', op('gt', of('x', 'qty'), int(0)))))
		expect(ref!.message).toContain('owners.file.path is not a list')
		// 不在任何一筆裡。
		for (const outside of [op('gt', of('order', 'size'), int(0)), op('gt', { field: 'size' }, int(0))]) expect((await refused(outside)).map(item => [item.path, item.message.startsWith('No item is read here')])).toEqual([[`${BASE}/args/0/field`, true]])
		expect((await refused(each('forall', linesOf('order'), 'line', op('gt', of('line', 'qty'), int(0))))).map(item => item.path)).toEqual([`${BASE}/list/field`])
	}, 30_000)

	it('refuses a name used twice, and a field that does not say which item it reads', async () => {
		expect((await refused(inner('order', op('gt', of('order', 'qty'), int(0))))).map(item => item.path)).toEqual([`${BASE}/holds/as`])
		expect((await refused(inner('line', op('gt', { field: 'qty' }, int(0))))).map(item => item.path)).toEqual([`${BASE}/holds/holds/args/0`])
		// 外面那一筆的欄位沒寫是哪一筆：說明要寫代號。
		const [outer] = await refused(inner('line', op('gt', { field: 'size' }, int(0))))
		expect(outer).toMatchObject({ code: 'semantic.expression_ref_unresolved', path: `${BASE}/holds/holds/args/0/field` })
		expect(outer!.message).toContain('say which one with of')
	})

	it('still refuses a predicate written by name where items are read (D487 (2))', async () => {
		const { engine } = await workspace()
		const { ids } = await workspace()
		expect(ids['tmp:r']).toBeDefined()
		const [named] = await refusalOf(write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'G', summary: 'S' } }, rule('tmp:x', { expression: { predicates: { x: { predicate: each('forall', 'orders', 'order', { predicate: 'unique' }) } } } })]))
		expect(named).toMatchObject({ code: 'semantic.expression_invalid', path: '/operations/1/data/expression/predicates/x/predicate/holds' })
	})
})

describe('values that may not be given, and effects (4; D463, D495, D498 (1))', () => {
	it('names the field of the inner item that is read without a value', async () => {
		const missing = async (holds: unknown) => (await found(await workspace([rule('tmp:n', { expression: { predicates: { x: { predicate: each('forall', 'orders', 'order', each('forall', linesOf('order'), 'line', holds)) } } } })]), 'tmp:n')).map(item => [item.code, item.missing])
		const more = op('gt', of('line', 'spare'), int(1))
		expect(await missing(more)).toEqual([['formula.value_absent', 'orders.lines.spare']])
		expect(await missing(op('all', op('isPresent', of('line', 'spare')), more))).toEqual([])
	}, 30_000)

	const OPERATION: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'recount', title: '重算', outcomes: [{ key: 'done', code: 'DONE', title: '完成', kind: 'success', changes: ['orders'] }] } as unknown as JsonObject }
	const effect = (alias: string, map: object) => rule(alias, { anchors: [{ operationId: 'recount', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { orders: { op: 'map', ...map } } }] } })
	const count = (item: string | undefined, line: string, min: number) => ({ op: 'count', list: item === undefined ? { field: 'lines' } : linesOf(item), as: line, where: op('gte', of(line, 'qty'), int(min)) })
	const conclusions = async (space: Workspace) => (await validate(space.engine)).filter(item => /^(?:effect|anchor)\./u.test(item.code)).map(item => item.code)

	it('compares effects by what they do, whatever each calls its items', async () => {
		const compare = async (...maps: object[]) => conclusions(await workspace([OPERATION, ...maps.map((map, index) => effect(`tmp:e${index}`, map))]))
		const first = { as: 'order', set: { size: count('order', 'line', 1) } }
		expect(await compare(first, { as: 'line', set: { size: count('line', 'order', 1) } })).toEqual([])
		expect(await compare(first, { set: { size: count(undefined, 'x', 1) } })).toEqual([])
		expect(await compare(first, { as: 'o', set: { size: count('o', 'l', 2) } })).toEqual(['effect.conflict'])
		// 裡面讀外面那一筆。
		const outer = (item: string, line: string) => ({ as: item, set: { size: { op: 'count', list: linesOf(item), as: line, where: op('gte', of(line, 'qty'), of(item, 'size')) } } })
		expect(await compare(outer('order', 'line'), outer('line', 'order'))).toEqual([])
		expect(await compare(outer('order', 'line'), first)).toEqual(['effect.conflict'])
	}, 60_000)

	it('joins effects that name their items differently: the after column, the invariant and onlyIf', async () => {
		// 三個 effect 各改一個欄位，代號互相對調；`percent` 只有 `kind` 是 PERCENT 時才有。
		const parts = noun('tmp:parts', 'parts', { type: 'list', identity: 'id', maxItems: 2, fields: [{ key: 'id', type: text }, { key: 'kind', type: { type: 'enum', values: [{ value: 'PERCENT' }, { value: 'NONE' }] } }, { key: 'percent', type: { ...quantity, onlyIf: { kind: ['PERCENT'] } } }, { key: 'size', type: quantity }, { key: 'lines', type: LINES }] })
		const operation: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'recount', title: '重算', outcomes: [{ key: 'done', code: 'DONE', title: '完成', kind: 'success', changes: ['parts'] }] } as unknown as JsonObject }
		const change = (alias: string, map: object) => rule(alias, { anchors: [{ operationId: 'recount', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { parts: { op: 'map', ...map } } }] } })
		const big = (item: string, line: string) => ({ op: 'count', list: linesOf(item), as: line, where: op('gte', of(line, 'qty'), of(item, 'size')) })
		const some = (item: string, line: string) => each('exists', linesOf(item), line, op('gte', of(line, 'qty'), of(item, 'size')))
		const code = (value: string) => ({ literal: { type: 'enum', value } })
		const model = (percentWhen: (item: string, line: string) => unknown, percent = '1') => workspace([
			parts,
			operation,
			change('tmp:kind', { as: 'item1', set: { kind: { op: 'if', condition: some('item1', 'item0'), then: code('PERCENT'), else: code('NONE') } } }),
			change('tmp:percent', { as: 'item0', set: { percent: { op: 'if', condition: percentWhen('item0', 'item1'), then: big('item0', 'item1'), else: { absent: true } } } }),
			change('tmp:size', { as: 'p', set: { size: { op: 'count', list: linesOf('p'), as: 'q', where: op('gte', of('q', 'qty'), int(0)) } } }),
			rule('tmp:i', { anchors: [{ operationId: 'recount', kind: 'invariant', outcome: 'done', predicate: 'counted' }], expression: { predicates: { counted: { predicate: each('forall', 'parts', 'p', op('all', op('eq', of('p', 'size'), { op: 'count', list: linesOf('p') }), op('any', op('eq', of('p', 'kind'), code('NONE')), op('gte', of('p', 'percent'), int(1))))) } } } }),
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '重算', given: ['有 {{value:parts}}'], when: ['執行 {{ref:recount}}'], then: ['算好'], demonstrates: ['tmp:kind'], examples: { inputs: ['parts'], expects: [{ after: 'parts' }], rows: [{ source: 'requirement', values: { parts: [{ ...order('1', 3, ['a', 1], ['b', 4]), kind: 'NONE' }] }, expect: { 'after.parts': [{ ...order('1', 2, ['a', 1], ['b', 4]), kind: 'PERCENT', percent }] } }] } } as unknown as JsonObject },
		])
		const problems = async (space: Workspace) => (await validate(space.engine)).filter(item => /^(?:effect|anchor|example)\./u.test(item.code) && !/uncovered|boundary/u.test(item.code)).map(item => [item.code, Object.keys(space.ids).find(alias => space.ids[alias] === item.node)])
		expect(await problems(await model(some))).toEqual([])
		expect(await problems(await model(some, '2'))).toEqual([['example.mismatch', 'tmp:s']])
		// 條件不同：有的時候 kind 是 PERCENT 卻沒有 percent。
		expect((await problems(await model(() => op('gt', { field: 'size' }, int(5))))).map(item => item[0])).toContain('effect.value_absent')
	}, 60_000)

	it('reads a nested map back by key, and shows whose field it reads', async () => {
		const kinds = noun('tmp:kinds', 'kinds', { type: 'enum', values: [{ value: 'BIG' }, { value: 'SMALL' }] })
		const boxes = noun('tmp:boxes', 'boxes', { type: 'list', maxItems: 2, fields: [{ key: 'kind', type: { noun: 'kinds' } }, { key: 'size', type: quantity }, { key: 'items', type: { type: 'list', maxItems: 2, fields: [{ key: 'want', type: { noun: 'kinds' } }] } }] })
		const both = (box: string, item: string) => op('all', op('eq', of(item, 'want'), of(box, 'kind')), op('eq', of(box, 'kind'), { literal: { type: 'enum', value: 'BIG' } }))
		const set = { boxes: { op: 'map', as: 'b', set: { size: { op: 'count', list: of('b', 'items'), as: 'i', where: both('b', 'i') } } } }
		const holds = each('forall', 'boxes', 'b', each('forall', of('b', 'items'), 'i', both('b', 'i')))
		const { engine, ids } = await workspace([kinds, boxes, rule('tmp:n', { expression: { predicates: { same: { predicate: holds } }, properties: { counted: { followUp: set, holds: { predicate: 'same' } } } } })])
		const view = (await readSemanticNodeById(engine, ids['tmp:n']!)).view!
		expect(view.node.data.expression).toMatchObject({ predicates: { same: { predicate: holds } }, properties: { counted: { followUp: set } } })
		const world = indexWorld(await indexOf(engine))
		expect(definitionText(world, world.definitionsOf(ids['tmp:n']!)[0]!.id)).toContain('every item b in boxes has every item i in b.items has (i.want = b.kind and b.kind = ')
	})

	it('checks an invariant after the effect, and the after column of an example', async () => {
		const invariant = rule('tmp:i', { anchors: [{ operationId: 'recount', kind: 'invariant', outcome: 'done', predicate: 'sized' }] })
		const row = (size: number) => ({ source: 'requirement', values: { orders: [order('1', 7, ['a', 0], ['b', 2])] }, expect: { 'after.orders': [order('1', size, ['a', 0], ['b', 2])] } })
		const scenario = (size: number): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '重算', given: ['有 {{value:orders}}'], when: ['執行 {{ref:recount}}'], then: ['算好'], demonstrates: ['tmp:e'], examples: { inputs: ['orders'], expects: [{ after: 'orders' }], rows: [row(size)] } } as unknown as JsonObject })
		const good = await workspace([OPERATION, effect('tmp:e', { as: 'o', set: { size: count('o', 'l', 0) } }), invariant, scenario(2)])
		expect(await conclusions(good)).toEqual([])
		expect((await found(good, 'tmp:s')).filter(item => item.code.startsWith('example.')).map(item => item.code)).toEqual([])
		const bad = await workspace([OPERATION, effect('tmp:e', { as: 'o', set: { size: count('o', 'l', 1) } }), invariant, scenario(2)])
		expect(await conclusions(bad)).toEqual(['anchor.effect_breaks_invariant'])
		expect((await found(bad, 'tmp:s')).map(item => item.code)).toContain('example.mismatch')
	}, 60_000)
})

describe('mutation, handoff and focused validation (5)', () => {
	const examples = (rows: readonly object[]): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '核准', given: ['改了檔案'], when: ['合併'], then: ['看有沒有核准'], demonstrates: ['tmp:one'], examples: { inputs: ['files', 'owners', 'approvals'], expects: ['owned'], rows } } as unknown as JsonObject })
	const row = (values: object, owned: boolean) => ({ source: 'requirement', values, expect: { owned } })

	it('reports examples that would not notice every for at least one', async () => {
		const swapped = async (rows: readonly object[]) => {
			const space = await workspace([rule('tmp:one', { expression: { predicates: { owned: { predicate: EVERY_OWNED } } } }), examples(rows)])
			const result = await ruleSpecMutation(await indexOf(space.engine), space.ids['tmp:one']!)
			return result.findings.filter(item => item.mutant.change === 'quantifier' && item.mutant.before === 'forall')
		}
		const all = row({ ...HALF, approvals: users('ann', 'bo') }, true)
		const [weak] = await swapped([all])
		expect(weak).toMatchObject({ code: 'example.weak', mutant: { layer: 'expression', before: 'forall', after: 'exists' } })
		expect(weak!.message).toContain('with forall changed to exists')
		expect(await swapped([all, row(HALF, false)])).toEqual([])
	}, 30_000)

	it('writes the names in a handoff, and says the same when only one file is checked', async () => {
		const { engine, ids } = await workspace()
		const index = await indexOf(engine)
		const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { kind: 'branch', name: 'main' }, scope: ids['tmp:r']!, gitCommit: 'commit-1', revisionOf: () => undefined, threads: async () => [] } as unknown as Parameters<typeof buildHandoffContext>[0])
		const written = Object.fromEntries(context.definitions.map(item => [item.key, item.text]))
		expect(written.filled).toBe('filled ⇔ every item order in orders has every item line in order.lines has line.qty > 0')
		expect(written.total).toBe('total = sum of sum of line.qty over line in order.lines over order in orders')
		clearFocusedCache()
		const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [`semantic/rules/${ids['tmp:r']}.json`]))
		expect(focused).toEqual(await found({ engine, ids }, 'tmp:r'))
	})
})
