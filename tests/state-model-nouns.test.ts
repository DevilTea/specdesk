import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { computeImpact } from '../src/platform/impact/impact'
import { semanticDiff } from '../src/platform/impact/semantic-diff'
import { lifecycleElementsDigest, type LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { clearNameCache } from '../src/platform/semantic/names'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { indexOf, revisionOf, stored, write } from './support/expressions'
import { cmp, failure, FEATURE, field, findings, lamp, int, listed, noun, operation, outcome, read, refusedState, rule, stateWorkspace, TEXT, update, type Json } from './support/state-model'

// 驗收依據：17 章 §1.1（`per`、存下來的名詞）、§1.2（`initial`）、§4（`outside`）、§5.4、§9.1、§9.2、§9.4；計畫 docs/plan/state-model.md §3.1〔共識：D503、D554、D560、D563〕。
// - `per`：`{ lifecycleId }`、`{ nounId }` 或 `"system"`；指到不存在的、已刪除的、存下來的名詞，和不能寫 `per` 的名詞是 B 級。
// - `initial`：和例子列的值同一種寫法；`null` 是沒有值，只限選填的；省略是不知道。自己的型別不合是 A 級，沿用的是 B 級。
// - `outside`：`fixed` 不能寫 `initial`，由定義算出的名詞兩個都不能寫（A 級）；有操作會改 `fixed` 是 B 級；`increasing` 先拒絕。
// - 三個欄位都沒寫時，存的、讀回的和 digest 都和以前相同。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})
const space = (...operations: Parameters<typeof stateWorkspace>[1]) => stateWorkspace(cleanup, operations)
const refused = async (...operations: Parameters<typeof stateWorkspace>[1]) => (await refusedState(cleanup, operations)).map(item => [item.code, item.path])
const STATE = ['noun.per', 'noun.initial', 'noun.outside', 'lifecycle.per'] as const

const INTEGER = { type: 'integer', min: '0', max: '9' }
const STATUS = { type: 'enum', values: [{ value: 'open', title: '開' }, { value: 'closed', title: '關' }] }
const ROWS = { type: 'list', identity: 'id', maxItems: 3, fields: [field('id', INTEGER), field('status', STATUS), field('note', { type: 'text', optional: true })] }
const changing = (...nouns: readonly string[]) => operation('go', [outcome('done', { changes: nouns })])

describe('名詞的 initial', () => {
	it('和例子列的值同一種寫法：存 ID，讀回 key；數值換成正規形式', async () => {
		const at = await space(noun('rows', ROWS, { initial: [{ id: '1.0', status: 'open' }, { id: '2', status: 'closed', note: '備' }] }), noun('count', INTEGER, { initial: '7.0' }), noun('none', { ...INTEGER, optional: true }, { initial: null }), noun('empty', ROWS, { initial: [] }), noun('plain', INTEGER))
		const data = await stored(at.engine, 'noun', at.ids['tmp:rows']!)
		const fields = (data.type as { fields: { id: string; key: string; type: { values?: { id: string; value: string }[] } }[] }).fields
		const id = (key: string) => fields.find(item => item.key === key)!.id
		const value = (key: string) => fields[1]!.type.values!.find(item => item.value === key)!.id
		expect(data.initial).toEqual([{ [id('id')]: '1', [id('status')]: value('open') }, { [id('id')]: '2', [id('status')]: value('closed'), [id('note')]: '備' }])
		expect((await read(at, at.ids['tmp:rows']!)).initial).toEqual([{ id: '1', status: 'open' }, { id: '2', status: 'closed', note: '備' }])
		expect((await read(at, at.ids['tmp:count']!)).initial).toBe('7')
		// `null` 是沒有值，省略是不知道：兩個讀得出不同。
		expect((await read(at, at.ids['tmp:none']!)).initial).toBeNull()
		expect(await read(at, at.ids['tmp:plain']!)).not.toHaveProperty('initial')
		expect(listed(await findings(at), 'noun.')).toEqual([])
		// 讀回的原樣送回，內容不變。
		await update(at, 'noun', at.ids['tmp:rows']!, await read(at, at.ids['tmp:rows']!))
		expect(await stored(at.engine, 'noun', at.ids['tmp:rows']!)).toEqual(data)
	})

	it('改了欄位的 key，initial 跟著走', async () => {
		const at = await space(noun('rows', ROWS, { initial: [{ id: '1', status: 'open' }] }))
		const id = at.ids['tmp:rows']!
		const before = (await stored(at.engine, 'noun', id)).initial
		const data = await read(at, id)
		const type = data.type as { fields: JsonObject[] }
		await update(at, 'noun', id, { ...data, initial: [{ code: '1', status: 'open' }], type: { ...type, identity: 'code', fields: type.fields.map(item => item.key === 'id' ? { ...item, key: 'code' } : item) } })
		expect((await stored(at.engine, 'noun', id)).initial).toEqual(before)
	})

	it.each<[string, unknown, unknown, string]>([
		['必填的寫 null', INTEGER, null, '/initial'],
		['清單寫 null', ROWS, null, '/initial'],
		['型別不同', INTEGER, 'abc', '/initial'],
		['超出範圍', INTEGER, '10', '/initial'],
		['不是 enum 的值', STATUS, 'other', '/initial'],
		['沒有這個欄位', ROWS, [{ id: '1', status: 'open', more: 'x' }], '/initial/0/more'],
		['少了必填的欄位', ROWS, [{ id: '1' }], '/initial/0'],
		['欄位的型別不同', ROWS, [{ id: '1', status: 'other' }], '/initial/0/status'],
		['選填的欄位寫 null', ROWS, [{ id: '1', status: 'open', note: null }], '/initial/0/note'],
		['超過 maxItems', ROWS, ['1', '2', '3', '4'].map(id => ({ id, status: 'open' })), '/initial'],
		['識別值重複', ROWS, [{ id: '1', status: 'open' }, { id: '1.0', status: 'open' }], '/initial/1/id'],
		['集合裡重複', { type: 'set', of: { type: 'text' } }, ['a', 'a'], '/initial'],
		['不是清單', ROWS, '1', '/initial'],
	])('不合自己的型別（%s）是 semantic.noun_initial_invalid', async (_, type, initial, path) => {
		expect(await refused(noun('n', type, { initial }))).toEqual([['semantic.noun_initial_invalid', `/operations/0/data${path}`]])
	})

	it('沒有型別的名詞不能寫 initial', async () => {
		expect(await refused(noun('n', undefined, { initial: '1' }))).toEqual([['semantic.noun_initial_invalid', '/operations/0/data/initial']])
	})

	it('不合沿用的型別是 noun.initial_type；合的不報', async () => {
		const base = [noun('status', STATUS), noun('rows', { type: 'list', identity: 'id', fields: [field('id', TEXT), field('status', { noun: 'status' })] }, { initial: [{ id: 'a', status: 'open' }] })]
		const at = await space(...base)
		expect(listed(await findings(at), 'noun.')).toEqual([])
		expect((await read(at, at.ids['tmp:rows']!)).initial).toEqual([{ id: 'a', status: 'open' }])
		// 沿用的名詞改掉這個值：有 initial 的這一份報，並指出在哪一格。
		const status = await read(at, at.ids['tmp:status']!)
		await update(at, 'noun', at.ids['tmp:status']!, { ...status, type: { type: 'enum', values: [{ value: 'closed', title: '關' }] } })
		const found = (await findings(at)).filter(item => item.code === 'noun.initial_type')
		expect(found.map(item => [item.level, item.path.replace(/[\da-f-]{36}/gu, '*')])).toEqual([['error', '/initial/0/*']])
		expect(found[0]!.message).toMatch(/field status of item 0/u)
	})

	it('沿用的型別是數值時，也換成正規形式', async () => {
		const at = await space(noun('count', INTEGER), noun('counts', { type: 'record', fields: [field('left', { noun: 'count' })] }, { initial: { left: '7.0' } }))
		expect((await read(at, at.ids['tmp:counts']!)).initial).toEqual({ left: '7' })
	})

	it('ref 指不到清單的 initial 裡的那一筆是 noun.initial_ref_missing；那份清單沒有寫 initial 時不報', async () => {
		const seats = (extra: Json = {}) => noun('seats', { type: 'list', identity: 'id', fields: [field('id', TEXT)] }, extra)
		const picked = (initial: string) => noun('picked', { type: 'list', fields: [field('seat', { type: 'ref', list: 'seats' })] }, { initial: [{ seat: initial }] })
		expect(listed(await findings(await space(seats({ initial: [{ id: 'a' }] }), picked('a'))), 'noun.')).toEqual([])
		expect(listed(await findings(await space(seats(), picked('b'))), 'noun.')).toEqual([])
		const found = (await findings(await space(seats({ initial: [{ id: 'a' }] }), picked('b')))).filter(item => item.code.startsWith('noun.'))
		expect(listed(found, 'noun.')).toEqual([['error', 'noun.initial_ref_missing', expect.stringMatching(/^\/initial\/0\/[\da-f-]{36}$/u)]])
		expect(found[0]!.message).toMatch(/Add the item to the initial of that list/u)
	})
})

describe('名詞的 outside', () => {
	it('fixed、free 存得進去、讀得回來', async () => {
		const at = await space(noun('limit', INTEGER, { outside: 'fixed' }), noun('stock', INTEGER, { outside: 'free', initial: '3' }), changing('stock'))
		expect(await read(at, at.ids['tmp:limit']!)).toMatchObject({ outside: 'fixed' })
		expect(await read(at, at.ids['tmp:stock']!)).toMatchObject({ outside: 'free', initial: '3' })
		expect(listed(await findings(at), ...STATE)).toEqual([])
	})

	it('increasing 還沒有做到檢查；不認得的值是格式錯', async () => {
		expect(await refused(noun('now', { type: 'instant' }, { outside: 'increasing' }))).toEqual([['semantic.not_supported_yet', '/operations/0/data/outside']])
		expect(await refused(noun('now', { type: 'instant' }, { outside: 'sometimes' }))).toEqual([['semantic.invalid_value', '/operations/0/data/outside']])
	})

	it('Git 裡已經有 increasing 的檔案，validate 報同一個錯', async () => {
		const at = await space(noun('now', { type: 'instant' }))
		const file = join(at.root, 'semantic/nouns', `${at.ids['tmp:now']}.json`)
		const content = JSON.parse(await readFile(file, 'utf8')) as JsonObject
		await writeFile(file, JSON.stringify({ ...content, outside: 'increasing' }))
		clearDerivedIndexCache()
		expect((await findings(at)).filter(item => item.code === 'semantic.not_supported_yet').map(item => [item.level, item.path])).toEqual([['error', '/outside']])
	})

	it('fixed 又寫 initial、由定義算出的名詞寫 initial 或 outside 是 semantic.noun_outside_conflict', async () => {
		expect(await refused(noun('n', INTEGER, { outside: 'fixed', initial: '1' }))).toEqual([['semantic.noun_outside_conflict', '/operations/0/data/initial']])
		const formula = [FEATURE, { op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '一。', expression: { formulas: { one: { type: INTEGER, expression: { literal: { type: 'integer', value: '1' } } } } } } } as never]
		const computed = (extra: Json) => noun('n', INTEGER, { definedBy: { formula: 'one' }, ...extra })
		expect(await refused(...formula, computed({ initial: '1' }))).toEqual([['semantic.noun_outside_conflict', '/operations/2/data/initial']])
		expect(await refused(...formula, computed({ outside: 'free' }))).toEqual([['semantic.noun_outside_conflict', '/operations/2/data/outside']])
		expect(listed(await findings(await space(...formula, computed({}))), ...STATE)).toEqual([])
	})

	it('有操作會改 fixed 的名詞是 noun.outside_changed，訊息寫出是哪個操作；free 的不報', async () => {
		const found = (await findings(await space(noun('limit', INTEGER, { outside: 'fixed' }), changing('limit')))).filter(item => item.code.startsWith('noun.'))
		expect(listed(found, 'noun.')).toEqual([['error', 'noun.outside_changed', '/outside']])
		expect(found[0]!.message).toMatch(/operation go .*Remove outside, or take the noun out of those changes/u)
	})
})

describe('per', () => {
	const ID = noun('lampId', TEXT)
	it('名詞和 Lifecycle 的 per：名詞寫 key，讀回 { id, key }；Lifecycle 寫代號，讀回 ID；"system" 照寫', async () => {
		const at = await space(ID, lamp('lamp', { per: { nounId: 'lampId' } }), noun('bright', INTEGER, { per: { lifecycleId: 'tmp:lamp' } }), noun('name', TEXT, { per: { nounId: 'lampId' } }), noun('total', INTEGER, { per: 'system' }), lamp('switch', { per: 'system' }), lamp('part', { per: { lifecycleId: 'tmp:lamp' } }), changing('bright', 'name', 'total'))
		const { ids } = at
		const named = { nounId: { id: ids['tmp:lampId'], key: 'lampId' } }
		expect((await read(at, ids['tmp:lamp']!)).per).toEqual(named)
		expect((await read(at, ids['tmp:bright']!)).per).toEqual({ lifecycleId: ids['tmp:lamp'] })
		expect((await read(at, ids['tmp:name']!)).per).toEqual(named)
		expect((await read(at, ids['tmp:total']!)).per).toBe('system')
		expect((await read(at, ids['tmp:switch']!)).per).toBe('system')
		expect((await stored(at.engine, 'lifecycle', ids['tmp:lamp']!)).per).toEqual({ nounId: ids['tmp:lampId'] })
		expect(listed(await findings(at), ...STATE)).toEqual([])
		for (const [kind, key] of [['lifecycle', 'lamp'], ['noun', 'name']] as const) {
			const before = await stored(at.engine, kind, ids[`tmp:${key}`]!)
			await update(at, kind, ids[`tmp:${key}`]!, await read(at, ids[`tmp:${key}`]!))
			expect(await stored(at.engine, kind, ids[`tmp:${key}`]!)).toEqual(before)
		}
		// 改了名詞的 key，讀回新的 key，存的 ID 不變。
		await update(at, 'noun', ids['tmp:lampId']!, { ...await read(at, ids['tmp:lampId']!), key: 'lampCode' })
		expect((await read(at, ids['tmp:lamp']!)).per).toEqual({ nounId: { id: ids['tmp:lampId'], key: 'lampCode' } })
	})

	it.each<[string, unknown, string, string]>([
		['簡寫', 'lampId', 'semantic.invalid_value', '/per'],
		['兩個都寫', { nounId: 'lampId', lifecycleId: '0199b0c0-0000-7000-8000-000000000001' }, 'semantic.invalid_value', '/per'],
		['空的', {}, 'semantic.invalid_value', '/per'],
		['不是 ID', { lifecycleId: 'lamp' }, 'semantic.invalid_id', '/per/lifecycleId'],
	])('形狀不對（%s）是 A 級', async (_, per, code, path) => {
		expect(await refused(ID, noun('n', INTEGER, { per }))).toEqual([[code, `/operations/1/data${path}`]])
		expect(await refused(ID, lamp('lamp', { per }))).toEqual([[code, `/operations/1/data${path}`]])
	})

	it('名詞的 key 對不到時整批拒絕，訊息說這裡要寫什麼', async () => {
		const found = await refusedState(cleanup, [lamp('lamp', { per: { nounId: 'nobody' } })])
		expect(found.map(item => item.path)).toEqual(['/operations/0/data/per/nounId'])
		expect(found[0]!.message).toMatch(/per\.nounId names the noun/u)
	})

	it('指到不存在的、種類不對的是 per_target_missing；已刪除的是 per_deleted', async () => {
		const missing = '0199b0c0-0000-7000-8000-000000000001'
		const at = await space(ID, FEATURE, lamp('lamp'), lamp('a', { per: { nounId: missing } }), lamp('b', { per: { lifecycleId: missing } }), noun('n', INTEGER, { per: { lifecycleId: 'tmp:f' } }), noun('m', INTEGER, { per: { lifecycleId: 'tmp:lamp' } }), lamp('c', { per: { nounId: 'lampId' } }), changing('n', 'm'))
		const of = async (key: string) => (await findings(at)).filter(item => item.node === at.ids[`tmp:${key}`] && /per_/u.test(item.code)).map(item => [item.level, item.code, item.path])
		expect(await of('a')).toEqual([['error', 'lifecycle.per_target_missing', '/per/nounId']])
		expect(await of('b')).toEqual([['error', 'lifecycle.per_target_missing', '/per/lifecycleId']])
		expect(await of('n')).toEqual([['error', 'noun.per_target_missing', '/per/lifecycleId']])
		expect(await of('m')).toEqual([])
		for (const [kind, key] of [['lifecycle', 'lamp'], ['noun', 'lampId']] as const) await write(at.engine, [{ op: 'delete', id: at.ids[`tmp:${key}`]! }], { [at.ids[`tmp:${key}`]!]: await revisionOf(at.engine, kind, at.ids[`tmp:${key}`]!) })
		expect(await of('m')).toEqual([['error', 'noun.per_deleted', '/per/lifecycleId']])
		expect(await of('c')).toEqual([['error', 'lifecycle.per_deleted', '/per/nounId']])
	})

	it.each<[string, Json, boolean]>([['有操作會改', {}, true], ['寫了 initial', { initial: 'a' }, false], ['寫了 outside', { outside: 'free' }, false]])('指到存下來的名詞（%s）是 per_target_stored', async (_, extra, changed) => {
		const at = await space(noun('lampId', TEXT, extra), lamp('lamp', { per: { nounId: 'lampId' } }), noun('n', INTEGER, { per: { nounId: 'lampId' } }), changing('n', ...(changed ? ['lampId'] : [])))
		expect(listed(await findings(at), ...STATE)).toEqual(expect.arrayContaining([['error', 'lifecycle.per_target_stored', '/per/nounId'], ['error', 'noun.per_target_stored', '/per/nounId']]))
		expect(listed(await findings(at), ...STATE)).toHaveLength(2)
	})

	it.each<[string, unknown, Json, string]>([
		['由定義算出的', INTEGER, { definedBy: { formula: 'twice' } }, 'is computed from other data'],
		['清單', { type: 'list', identity: 'id', maxItems: 3, fields: [field('id', TEXT)] }, {}, 'is a list'],
		['一筆資料', { type: 'record', fields: [field('id', TEXT)] }, {}, 'is a record'],
		['集合', { type: 'set', of: { type: 'text' }, maxItems: 3 }, {}, 'is a set'],
		['沒有型別的', undefined, {}, 'has no type'],
	])('指到%s名詞是 per_target_unsuitable，訊息說為什麼、可以指什麼', async (_, type, extra, why) => {
		const at = await space(FEATURE, rule('tmp:r', { expression: { formulas: { twice: { type: INTEGER, expression: cmp('add', int(1), int(1)) } } } }), noun('which', type, extra), lamp('lamp', { per: { nounId: 'which' } }), noun('n', INTEGER, { per: { nounId: 'which' } }), changing('n'))
		const found = (await findings(at)).filter(item => /\.per/u.test(item.code))
		expect(listed(found, '')).toEqual(expect.arrayContaining([['error', 'lifecycle.per_target_unsuitable', '/per/nounId'], ['error', 'noun.per_target_unsuitable', '/per/nounId']]))
		expect(found).toHaveLength(2)
		for (const item of found) expect(item.message).toMatch(new RegExp(`names which, but it ${why}.*Name a noun with one plain value`, 'u'))
	})

	it.each<[string, Json]>([['文字', TEXT], ['整數', INTEGER], ['選填的', { ...TEXT, optional: true }], ['enum', STATUS]])('指到%s的參數可以', async (_, type) => {
		const at = await space(noun('which', type), lamp('lamp', { per: { nounId: 'which' } }), noun('n', INTEGER, { per: { nounId: 'which' } }), changing('n'))
		expect(listed(await findings(at), ...STATE)).toEqual([])
	})

	// D569：同一個名詞指的主體，最多一份 Lifecycle 直接寫 `per: { nounId }`。
	it('兩份以上的 Lifecycle 指到同一個名詞，每一份都報 per_duplicate，訊息列出其他的和怎麼改；刪除的不算', async () => {
		const at = await space(noun('orderId', TEXT), noun('paymentId', TEXT), lamp('order', { per: { nounId: 'orderId' } }), lamp('pay', { per: { lifecycleId: 'tmp:order' } }), lamp('ship', { per: { lifecycleId: 'tmp:order' } }), noun('n', INTEGER, { per: { nounId: 'orderId' } }), noun('m', INTEGER, { per: { nounId: 'orderId' } }), changing('n', 'm'))
		const { ids } = at
		// 跟著同一個主體的 Lifecycle、屬於同一個名詞的好幾個名詞都沒有事。
		expect(listed(await findings(at), ...STATE)).toEqual([])
		const per = async (key: string, target: string) => update(at, 'lifecycle', ids[`tmp:${key}`]!, { ...await read(at, ids[`tmp:${key}`]!), per: { nounId: ids[`tmp:${target}`] } })
		const duplicates = async () => (await findings(at)).filter(item => /\.per/u.test(item.code))
		await per('pay', 'orderId')
		await per('ship', 'orderId')
		const three = await duplicates()
		expect(listed(three, '')).toEqual(Array.from({ length: 3 }, () => ['error', 'lifecycle.per_duplicate', '/per/nounId']))
		expect(new Set(three.map(item => item.node))).toEqual(new Set([ids['tmp:order'], ids['tmp:pay'], ids['tmp:ship']]))
		const { message } = three.find(item => item.node === ids['tmp:pay'])!
		expect(message).toMatch(/per names orderId, .*"order".*"ship".*per: \{ lifecycleId.*paymentId/u)
		expect(message).toContain(ids['tmp:order'])
		expect(message).not.toContain('"pay"')
		await write(at.engine, [{ op: 'delete', id: ids['tmp:ship']! }], { [ids['tmp:ship']!]: await revisionOf(at.engine, 'lifecycle', ids['tmp:ship']!) })
		expect(new Set((await duplicates()).map(item => item.node))).toEqual(new Set([ids['tmp:order'], ids['tmp:pay']]))
		// 真的是另一種主體：用自己的編號。
		await per('pay', 'paymentId')
		expect(await duplicates()).toEqual([])
	})

	it('指到自己、繞成圈的，圈裡的每一份都報 per_cycle，訊息寫出整圈；指進圈裡的不報', async () => {
		const at = await space(lamp('a'), lamp('b', { per: { lifecycleId: 'tmp:a' } }), lamp('c', { per: { lifecycleId: 'tmp:b' } }), lamp('into', { per: { lifecycleId: 'tmp:a' } }), noun('n', INTEGER, { per: { lifecycleId: 'tmp:c' } }), changing('n'))
		const { ids } = at
		// 一層一層指下去、沒有繞回來的可以：說的都是同一個主體。
		expect(listed(await findings(at), ...STATE)).toEqual([])
		const per = async (key: string, to: string) => update(at, 'lifecycle', ids[`tmp:${key}`]!, { ...await read(at, ids[`tmp:${key}`]!), per: { lifecycleId: ids[`tmp:${to}`] } })
		await per('a', 'c')
		const found = (await findings(at)).filter(item => /\.per/u.test(item.code))
		expect(listed(found, '')).toEqual(Array.from({ length: 3 }, () => ['error', 'lifecycle.per_cycle', '/per/lifecycleId']))
		expect(new Set(found.map(item => item.node))).toEqual(new Set([ids['tmp:a'], ids['tmp:b'], ids['tmp:c']]))
		expect(found.find(item => item.node === ids['tmp:a'])!.message).toContain('"a" → "c" → "b" → "a"')
		// 圈裡有一份刪除了就斷了：指到它的說已刪除，其他的不報。
		await write(at.engine, [{ op: 'delete', id: ids['tmp:c']! }], { [ids['tmp:c']!]: await revisionOf(at.engine, 'lifecycle', ids['tmp:c']!) })
		expect((await findings(at)).filter(item => item.code.startsWith('lifecycle.per')).map(item => [item.code, item.node])).toEqual([['lifecycle.per_deleted', ids['tmp:a']]])
		await per('a', 'a')
		const self = (await findings(at)).filter(item => item.code.startsWith('lifecycle.per'))
		expect(self.map(item => [item.code, item.node])).toEqual([['lifecycle.per_cycle', ids['tmp:a']]])
		expect(self[0]!.message).toContain('names itself')
	})

	it('名詞指到自己、經過好幾份名詞和 Lifecycle 繞回來也是', async () => {
		const at = await space(noun('own', INTEGER), noun('n', INTEGER), noun('m', INTEGER), lamp('lamp', { per: { nounId: 'n' } }), lamp('other', { per: { nounId: 'm' } }), changing('own', 'n', 'm'))
		const { ids } = at
		const per = async (key: string, to: Json) => update(at, 'noun', ids[`tmp:${key}`]!, { ...await read(at, ids[`tmp:${key}`]!), per: to })
		await per('own', { nounId: ids['tmp:own'] })
		await per('n', { lifecycleId: ids['tmp:other'] })
		await per('m', { lifecycleId: ids['tmp:lamp'] })
		const of = async () => (await findings(at)).filter(item => /\.per/u.test(item.code)).map(item => [item.code, item.node])
		expect(await of()).toEqual(expect.arrayContaining([['noun.per_cycle', ids['tmp:own']], ['noun.per_cycle', ids['tmp:n']], ['noun.per_cycle', ids['tmp:m']], ['lifecycle.per_cycle', ids['tmp:lamp']], ['lifecycle.per_cycle', ids['tmp:other']]]))
		expect(await of()).toHaveLength(5)
	})

	it('沒有操作會改、也不是 outside 的名詞不能寫 per；outside 的可以', async () => {
		const at = await space(ID, noun('a', INTEGER, { per: 'system' }), noun('b', INTEGER, { per: 'system', initial: '1' }), noun('c', INTEGER, { per: 'system', outside: 'fixed' }), noun('d', INTEGER, { per: 'system', outside: 'free' }))
		const found = (await findings(at)).filter(item => item.code.startsWith('noun.'))
		expect(listed(found, 'noun.')).toEqual([['error', 'noun.per_not_allowed', '/per'], ['error', 'noun.per_not_allowed', '/per']])
		expect(new Set(found.map(item => item.node))).toEqual(new Set([at.ids['tmp:a'], at.ids['tmp:b']]))
		expect(found[0]!.message).toMatch(/list the noun in the changes of the outcome that changes it, or write outside/u)
	})
})

describe('digest 和 Impact', () => {
	it('沒有寫新欄位時，存的、讀回的和 digest 都沒有這些欄位；改 per 算行為改變', async () => {
		const at = await space(noun('lampId', TEXT), lamp('lamp'), noun('n', INTEGER))
		for (const [kind, key] of [['lifecycle', 'lamp'], ['noun', 'n']] as const) {
			const id = at.ids[`tmp:${key}`]!
			for (const data of [await stored(at.engine, kind, id), await read(at, id)]) for (const name of ['per', 'initial', 'outside', 'initialUnknown']) expect(data).not.toHaveProperty(name)
		}
		const doc = await stored(at.engine, 'lifecycle', at.ids['tmp:lamp']!) as unknown as LifecycleElements
		expect(lifecycleElementsDigest({ ...doc, per: 'system' })).not.toBe(lifecycleElementsDigest(doc))
	})

	it('per 指到的名詞、Lifecycle 改了，寫 per 的列為受影響；改 initial 是修改', async () => {
		const at = await space(noun('lampId', TEXT), lamp('lamp', { per: { nounId: 'lampId' } }), noun('n', INTEGER, { per: { lifecycleId: 'tmp:lamp' } }), operation('go', [outcome('done', { changes: ['n'] }), failure('no')]))
		const base = await indexOf(at.engine)
		await update(at, 'noun', at.ids['tmp:lampId']!, { ...await read(at, at.ids['tmp:lampId']!), definition: '改了。' })
		await update(at, 'noun', at.ids['tmp:n']!, { ...await read(at, at.ids['tmp:n']!), initial: '1' })
		const head = await indexOf(at.engine)
		const { nodes } = semanticDiff(base, head, PRODUCT_IMPACT_POLICY)
		expect(new Set(nodes.map(node => node.id))).toEqual(new Set([at.ids['tmp:lampId'], at.ids['tmp:n']]))
		const affected = (key: string) => computeImpact(head, [at.ids[`tmp:${key}`]!], PRODUCT_IMPACT_POLICY, new Set(), base).map(item => item.id)
		expect(affected('lampId')).toContain(at.ids['tmp:lamp'])
		expect(affected('lamp')).toContain(at.ids['tmp:n'])
	})
})
