import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { applySemanticBatch, type SemanticOperation } from '../src/platform/semantic/batch'
import { refusal, refusalOf, revisionOf, stored } from './support/expressions'
import { claimsWorkspace, cmp, effect, failure, FEATURE, field, findings, int, type Json, lamp, listed, lit, noun, operation, outcome, read, refusedState, rule, type StateSpace, stateWorkspace, TEXT, update } from './support/state-model'

// 主張 `claims` 的格式、讀寫和寫得出來就看得到的錯（17 §2、§9.1、§9.2 標 4a (1) 的；D555、D560、D563）。答案照 17 章寫。

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const INTEGER = { type: 'integer', min: '0', max: '9' }

/** 人加入一個群組：人數存下來，上限是設定，`spare` 沒有人存。 */
const BASE: readonly SemanticOperation[] = [
	FEATURE,
	noun('person', TEXT),
	noun('nickname', TEXT),
	noun('who', TEXT),
	noun('count', INTEGER, { initial: '0' }),
	noun('cap', INTEGER, { initial: '3' }),
	noun('least', INTEGER, { outside: 'fixed' }),
	noun('weather', INTEGER, { outside: 'free' }),
	noun('spare', INTEGER),
	noun('list', { type: 'list', identity: 'id', fields: [field('id', TEXT)] }),
	noun('untyped', undefined),
	noun('pair', { type: 'record', fields: [field('a', TEXT), field('b', TEXT)] }),
	noun('group', { type: 'set', of: { type: 'text' }, maxItems: 3 }),
	rule('tmp:sum', { expression: { formulas: { sum: { type: INTEGER, expression: cmp('add', { noun: 'count' }, int(1)) } } } }),
	noun('computed', INTEGER, { definedBy: { formula: 'sum' } }),
	noun('members', { type: 'list', identity: 'id', fields: [field('id', TEXT)] }, { initial: [] }),
	lamp(),
	operation('enter', [outcome('entered', { changes: ['count', 'members'] }), failure('full')], ['person', 'nickname']),
	operation('leave', [outcome('left', { changes: ['count'] })]),
	effect('tmp:e', 'enter', 'entered', { count: cmp('add', { noun: 'count' }, int(1)), members: { edit: { add: [{ record: { id: { noun: 'person' } } }] } } }),
	effect('tmp:l', 'leave', 'left', { count: int(0) }),
]
const claimRule = (claims: Json, extra: Json = {}): SemanticOperation => rule('tmp:c', { expression: { ...extra, claims } })
const space = (claims: Json, extra: Json = {}) => claimsWorkspace(cleanup, [...BASE, claimRule(claims, extra)])
const UNDER_CAP = cmp('lte', { noun: 'count' }, { noun: 'cap' })
const happens = (operationId: string, more: Json = {}): Json => ({ happens: { operationId, ...more } })
const ON = { state: { lifecycleId: 'tmp:lamp' }, in: ['on'] }

/** 開放主張時的拒絕。 */
async function refusedClaims(claims: unknown, extra: Json = {}): Promise<readonly (readonly [string, string])[]> {
	const at = await claimsWorkspace(cleanup, BASE)
	const found = await refusal(applySemanticBatch(at.engine, { operations: [rule('tmp:c', { parent: at.ids['tmp:f'], expression: { ...extra, claims } })], expectedRevisions: {} }, { claims: true }))
	return found.map(([code, path]) => [code, path.replace('/operations/0/data/expression', '')])
}

/** 主張的診斷：`[等級, 代碼, 位置]`，位置裡的 ID 換成 `*`。 */
const claimed = async (at: StateSpace) => listed(await findings(at), 'claim.', 'expression.', 'validation.target', 'semantic.').map(([level, code, path]) => [level, code, path!.replace(/[\da-f]{8}-[\da-f-]{27}/gu, '*')])

/** 很多題要建好幾個 workspace，CI 或本機忙的時候會超過預設的 5 秒。 */
vi.setConfig({ testTimeout: 30_000 })

describe('還沒有開放', () => {
	it('一般的寫入整個 claims 拒絕，只報一筆', async () => {
		const found = await refusedState(cleanup, [...BASE, claimRule({ ok: { kind: 'invariant', assert: UNDER_CAP }, wrong: { kind: 'nothing' } })])
		expect(found.map(item => [item.code, item.path])).toEqual([['semantic.not_supported_yet', `/operations/${BASE.length}/data/expression/claims`]])
		expect(found[0]!.message).toMatch(/Leave claims out/u)
	})

	it('錨點的 mustRun 拒絕，不管其他欄位', async () => {
		const at = `/operations/${BASE.length}/data/anchors/0/kind`
		for (const more of [{}, { within: 'PT15M', each: ['person'] }, { outcome: 'entered' }]) {
			const found = await refusedState(cleanup, [...BASE, rule('tmp:m', { anchors: [{ operationId: 'enter', kind: 'mustRun', ...more }] })])
			expect(found.map(item => [item.code, item.path])).toEqual([['semantic.not_supported_yet', at]])
		}
	})

	it('開放主張時，eventually 還是拒絕，而且不報成種類寫錯', async () => {
		expect(await refusedClaims({ done: { kind: 'eventually', when: UNDER_CAP, assert: UNDER_CAP } })).toEqual([['semantic.not_supported_yet', '/claims/done/kind']])
	})

	it('Git 裡已經有的檔案，validate 報同一個錯', async () => {
		const at = await space({ ok: { kind: 'invariant', assert: UNDER_CAP } })
		expect(await claimed(at)).toEqual([])
		expect(await claimed({ ...at, claims: undefined as unknown as true })).toEqual([['error', 'semantic.not_supported_yet', '/expression/claims']])
	})

	it('Git 裡已經有的 mustRun，validate 也報', async () => {
		const at = await stateWorkspace(cleanup, BASE)
		const file = join(at.root, 'semantic/rules', `${at.ids['tmp:l']}.json`)
		const content = JSON.parse(await readFile(file, 'utf8')) as JsonObject
		await writeFile(file, JSON.stringify({ ...content, anchors: [...content.anchors as JsonObject[], { operationId: at.ids['tmp:enter']!, kind: 'mustRun' }] }))
		clearDerivedIndexCache()
		expect((await findings(at)).filter(item => item.code === 'semantic.not_supported_yet').map(item => [item.level, item.path])).toEqual([['error', '/anchors/1/kind']])
	})
})

describe('讀寫', () => {
	const WRITTEN: Json = {
		underCap: { title: '不會超過上限', kind: 'invariant', assume: cmp('lte', { noun: 'least' }, { noun: 'cap' }), assert: UNDER_CAP },
		canEnter: { kind: 'reachability', for: ['who'], assert: happens('enter', { outcome: 'entered', with: { person: { noun: 'who' } } }) },
		canTurnOff: { kind: 'recoverability', when: ON, assert: { state: { lifecycleId: 'tmp:lamp' }, in: ['off'] } },
		notTwice: { kind: 'absence', after: happens('enter'), until: happens('leave'), never: { op: 'all', args: [happens('enter', { outcome: 'full' }), UNDER_CAP] } },
	}

	it('四種都存得進去；引用存 ID，讀回來寫名稱，原樣寫回存的內容不變', async () => {
		const at = await space(WRITTEN)
		const id = at.ids['tmp:c']!
		const before = await stored(at.engine, 'rule', id)
		const claims = Object.values((before.expression as { claims: Record<string, Json> }).claims)
		expect(claims.map(claim => [claim.key, claim.title, claim.kind])).toEqual([['underCap', '不會超過上限', 'invariant'], ['canEnter', undefined, 'reachability'], ['canTurnOff', undefined, 'recoverability'], ['notTwice', undefined, 'absence']])
		const entered = ((await stored(at.engine, 'operation', at.ids['tmp:enter']!)).outcomes as JsonObject[])[0]!.id
		expect(claims[1]).toMatchObject({ for: [at.ids['tmp:who']], assert: { happens: { operationId: at.ids['tmp:enter'], outcome: entered, with: { [at.ids['tmp:person']!]: { noun: at.ids['tmp:who'] } } } } })
		const data = await read(at, id)
		const view = (data.expression as { claims: Record<string, Json> }).claims
		expect(view.canEnter).toMatchObject({ for: ['who'], assert: { happens: { outcome: entered, with: { person: { noun: 'who' } } } } })
		expect(view.underCap).toMatchObject({ assert: UNDER_CAP, assume: cmp('lte', { noun: 'least' }, { noun: 'cap' }) })
		await update(at, 'rule', id, data)
		expect(await stored(at.engine, 'rule', id)).toEqual(before)
		expect(await claimed(at)).toEqual([])
	})

	it('主張改名沿用 ID，移除就不見；引用的東西改名不影響存的內容', async () => {
		const at = await space(WRITTEN)
		const id = at.ids['tmp:c']!
		const before = (await stored(at.engine, 'rule', id)).expression as { claims: Record<string, Json> }
		await update(at, 'noun', at.ids['tmp:who']!, { ...await read(at, at.ids['tmp:who']!), key: 'somebody' })
		expect((await stored(at.engine, 'rule', id)).expression).toEqual(before)
		const data = await read(at, id)
		const { underCap, canEnter } = (data.expression as { claims: Record<string, Json> }).claims
		expect(canEnter).toMatchObject({ for: ['somebody'] })
		await update(at, 'rule', id, { ...data, expression: { claims: { below: underCap } } })
		const after = (await stored(at.engine, 'rule', id)).expression as { claims: Record<string, Json> }
		expect(Object.keys(after.claims)).toEqual([Object.keys(before.claims).find(key => before.claims[key]!.key === 'underCap')])
		expect(Object.values(after.claims)[0]).toMatchObject({ key: 'below' })
	})

	it('同一批建立的操作可以寫代號；數值寫成正規形式；enum 值照參數的型別找', async () => {
		const at = await claimsWorkspace(cleanup, [
			FEATURE,
			noun('size', { type: 'enum', values: [{ value: 'big', title: '大' }, { value: 'small', title: '小' }] }),
			noun('total', INTEGER, { initial: '0' }),
			claimRule({ big: { kind: 'absence', after: happens('tmp:pick', { with: { size: lit('enum', 'big') } }), never: cmp('gt', { noun: 'total' }, lit('integer', '-0')) } }),
			operation('pick', [outcome('picked', { changes: ['total'] })], ['size']),
			effect('tmp:e', 'pick', 'picked', { total: int(1) }),
		])
		const [claim] = Object.values(((await stored(at.engine, 'rule', at.ids['tmp:c']!)).expression as { claims: Record<string, Json> }).claims)
		const size = (await stored(at.engine, 'noun', at.ids['tmp:size']!)).type as { values: { id: string }[] }
		expect(claim).toMatchObject({ after: { happens: { operationId: at.ids['tmp:pick'], with: { [at.ids['tmp:size']!]: lit('enum', size.values[0]!.id) } } }, never: { args: [{}, lit('integer', '0')] } })
		expect(await claimed(at)).toEqual([])
	})

	it('名稱找不到時指到寫的位置', async () => {
		const at = await claimsWorkspace(cleanup, BASE)
		const found = await refusalOf(applySemanticBatch(at.engine, { operations: [rule('tmp:c', { parent: at.ids['tmp:f'], expression: { claims: { bad: { kind: 'absence', for: ['nobody'], after: happens('nothing', { with: { nope: int(1) } }), never: happens('person') } } } })], expectedRevisions: {} }, { claims: true }))
		const base = '/operations/0/data/expression/claims/bad'
		expect(found.map(item => [item.code, item.path])).toEqual([
			['semantic.expression_ref_unresolved', `${base}/for/0`],
			['semantic.expression_ref_unresolved', `${base}/after/happens/operationId`],
			['semantic.expression_ref_unresolved', `${base}/after/happens/with/nope`],
			['semantic.expression_ref_unresolved', `${base}/never/happens/operationId`],
		])
		expect(await refusedClaims({ bad: { kind: 'reachability', assert: happens('enter', { outcome: 'gone' }) } })).toEqual([['semantic.ref_key_unresolved', '/claims/bad/assert/happens/outcome']])
		expect(await refusedClaims({ bad: { kind: 'reachability', assert: happens('enter', { with: { person: { op: 'oops' } } }) } })).toEqual([['semantic.claim_invalid', '/claims/bad/assert/happens/with/person']])
	})
})

describe('格式（A 級 semantic.claim_invalid）', () => {
	it.each<[string, Json, readonly string[]]>([
		['少了 assert', { kind: 'invariant' }, ['/assert']],
		['invariant 寫了 when', { kind: 'invariant', when: UNDER_CAP, assert: UNDER_CAP }, ['/when']],
		['reachability 寫了 never', { kind: 'reachability', assert: UNDER_CAP, never: UNDER_CAP }, ['/never']],
		['absence 少了 never', { kind: 'absence', after: UNDER_CAP }, ['/never']],
		['absence 寫了 assert', { kind: 'absence', after: UNDER_CAP, never: UNDER_CAP, assert: UNDER_CAP }, ['/assert']],
		['不認得的種類', { kind: 'always', assert: UNDER_CAP }, ['/kind']],
		['沒有種類', { assert: UNDER_CAP }, ['/kind']],
		['不認得的欄位', { kind: 'invariant', assert: UNDER_CAP, note: 'x' }, ['/note']],
		['空的標題', { kind: 'invariant', title: ' ', assert: UNDER_CAP }, ['/title']],
		['空的 for', { kind: 'invariant', for: [], assert: UNDER_CAP }, ['/for']],
		['重複的 for', { kind: 'invariant', for: ['who', 'who'], assert: UNDER_CAP }, ['/for/1']],
		['條件不是 Predicate', { kind: 'invariant', assert: { noun: 'count' } }, ['/assert']],
		['happens 沒有操作', { kind: 'reachability', assert: { happens: {} } }, ['/assert/happens/operationId']],
		['happens 有別的欄位', { kind: 'reachability', assert: happens('enter', { times: 1 }) }, ['/assert/happens/times']],
		['空的 with', { kind: 'reachability', assert: happens('enter', { with: {} }) }, ['/assert/happens/with']],
	])('%s', async (_, claim, paths) => {
		expect(await refusedClaims({ bad: claim })).toEqual(paths.map(path => ['semantic.claim_invalid', `/claims/bad${path}`]))
	})

	it('key 在一條 Rule 的主張之間不重複，和公式、性質可以相同', async () => {
		expect(await refusedClaims({ same: { kind: 'invariant', assert: UNDER_CAP }, Same: { kind: 'invariant', assert: UNDER_CAP } })).toEqual([['semantic.claim_invalid', '/claims/Same/key']])
		const at = await space({ same: { kind: 'invariant', assert: { predicate: 'same' } } }, { predicates: { same: { predicate: UNDER_CAP } } })
		expect(await claimed(at)).toEqual([])
	})

	it('happens 寫在 claims 以外的地方', async () => {
		const written = happens('enter')
		const elsewhere: readonly [Json, string][] = [
			[{ predicates: { p: { predicate: { op: 'not', args: [written] } } } }, '/predicates/p/predicate/args/0'],
			[{ properties: { p: { holds: written } } }, '/properties/p/holds'],
			[{ formulas: { p: { type: INTEGER, expression: { op: 'if', condition: written, then: int(1), else: int(2) } } } }, '/formulas/p/expression/condition'],
		]
		for (const [expression, path] of elsewhere) {
			// 主張沒有開放時也是同一個錯。
			const found = await refusedState(cleanup, [...BASE, rule('tmp:x', { expression })])
			expect(found.map(item => [item.code, item.path])).toEqual([['semantic.claim_invalid', `/operations/${BASE.length}/data/expression${path}`]])
		}
	})
})

describe('要讀別的資源才知道的錯', () => {
	const invariant = (assert: unknown, more: Json = {}): Json => ({ c: { kind: 'invariant', assert, ...more } })
	const at = (path: string) => `/expression/claims/*/${path}`

	it.each<[string, Json, readonly (readonly [string, string, string])[]]>([
		['for 列了存下來的名詞', invariant(UNDER_CAP, { for: ['count'] }), [['error', 'claim.for_stored', at('for/0')]]],
		['for 列了 outside 的名詞', invariant(UNDER_CAP, { for: ['least'] }), [['error', 'claim.for_stored', at('for/0')]]],
		['for 列了清單', invariant(UNDER_CAP, { for: ['list'] }), [['error', 'claim.for_unsuitable', at('for/0')]]],
		['for 列了由定義算出的名詞', invariant(UNDER_CAP, { for: ['computed'] }), [['error', 'claim.for_unsuitable', at('for/0')]]],
		['for 列了沒有型別的名詞', invariant(UNDER_CAP, { for: ['untyped'] }), [['error', 'claim.for_unsuitable', at('for/0')]]],
		['for 列一筆資料、集合可以：一個值就是一組', invariant(UNDER_CAP, { for: ['pair', 'group'] }), []],
		['讀到不知道怎麼變的名詞', invariant(cmp('lte', { noun: 'spare' }, { noun: 'cap' })), [['error', 'claim.reads_unknown_noun', at('assert/args/0/noun')]]],
		['參數不在 for 裡也是不知道', invariant(cmp('eq', { noun: 'person' }, lit('text', 'a'))), [['error', 'claim.reads_unknown_noun', at('assert/args/0/noun')]]],
		['列在 for 裡就可以讀', invariant(cmp('lte', { noun: 'spare' }, { noun: 'cap' }), { for: ['spare'] }), []],
		['outside 的名詞可以讀', invariant(cmp('lte', { noun: 'weather' }, { noun: 'least' })), []],
		['assume 讀了操作會改的', invariant(UNDER_CAP, { assume: UNDER_CAP }), [['error', 'claim.assume_changes', at('assume/args/0/noun')]]],
		['assume 讀了隨時會變的', invariant(UNDER_CAP, { assume: cmp('lte', { noun: 'weather' }, { noun: 'cap' }) }), [['error', 'claim.assume_changes', at('assume/args/0/noun')]]],
		['assume 寫了 state', invariant(UNDER_CAP, { assume: ON }), [['error', 'claim.assume_changes', at('assume/state/lifecycleId')]]],
		['assume 寫了 happens', invariant(UNDER_CAP, { assume: happens('leave') }), [['error', 'claim.assume_changes', at('assume/happens/operationId')]]],
		['assume 讀 fixed、設定和 for', invariant(UNDER_CAP, { for: ['spare'], assume: { op: 'all', args: [cmp('lte', { noun: 'least' }, { noun: 'cap' }), cmp('lte', { noun: 'spare' }, { noun: 'cap' })] } }), []],
		['assume 讀了不知道怎麼變的，只報那一個', invariant(UNDER_CAP, { assume: cmp('lte', { noun: 'spare' }, { noun: 'cap' }) }), [['error', 'claim.reads_unknown_noun', at('assume/args/0/noun')]]],
		['with 列的不是參數', invariant({ op: 'not', args: [happens('leave', { with: { person: lit('text', 'a') } })] }), [['error', 'claim.with_not_param', at('assert/args/0/happens/with/*')]]],
		['with 的值型別不同', invariant({ op: 'not', args: [happens('enter', { with: { person: int(1) } })] }), [['error', 'expression.composition_invalid', at('assert/args/0/happens/with/*')]]],
		['with 的運算式裡面型別不同', invariant({ op: 'not', args: [happens('enter', { with: { person: { op: 'coalesce', args: [{ op: 'add', args: [lit('text', 'a'), int(1)] }, lit('text', 'b')] } } })] }), [['error', 'expression.composition_invalid', at('assert/args/0/happens/with/*/args/0/args/0')]]],
		['條件的型別不同', invariant(cmp('eq', { noun: 'count' }, lit('text', 'a'))), [['error', 'expression.composition_invalid', at('assert')]]],
		['有 for、操作有同一種參數，卻沒有寫 with', { c: { kind: 'reachability', for: ['who'], assert: happens('enter') } }, [['advisory', 'claim.happens_without_with', at('assert/happens')]]],
		['沒有 for 就不提醒', { c: { kind: 'reachability', assert: happens('enter') } }, []],
		['參數和 for 的型別不同就不提醒', { c: { kind: 'reachability', for: ['spare'], assert: happens('enter') } }, []],
		['操作沒有同一種參數就不提醒', { c: { kind: 'reachability', for: ['who'], assert: happens('leave') } }, []],
	])('%s', async (_, claims, expected) => {
		expect(await claimed(await space(claims))).toEqual(expected)
	})

	it('經過 Predicate、由定義算出的名詞讀到的也算；assume 沿 Predicate 讀到狀態也算', async () => {
		const place = [
			noun('left', INTEGER, { definedBy: { formula: 'rest' } }),
			rule('tmp:d', { expression: { formulas: { rest: { type: INTEGER, expression: { noun: 'spare' } } }, predicates: { lit: { predicate: ON } } } }),
		]
		const run = async (claim: Json) => claimed(await claimsWorkspace(cleanup, [...BASE, ...place, claimRule({ c: { kind: 'invariant', assert: UNDER_CAP, ...claim } })]))
		expect(await run({ assert: cmp('lte', { noun: 'left' }, { noun: 'cap' }) })).toEqual([['error', 'claim.reads_unknown_noun', at('assert/args/0/noun')]])
		expect(await run({ assume: { predicate: 'lit' } })).toEqual([['error', 'claim.assume_changes', at('assume/predicate')]])
		expect(await run({ assert: { predicate: 'lit' } })).toEqual([])
	})

	it('ID 指到不存在的東西（Git 裡改的）', async () => {
		const gone = '01900000-0000-7000-8000-000000000001'
		const point = async (change: (claim: Record<string, unknown>) => void) => {
			const spaceAt = await space({ c: { kind: 'absence', for: ['who'], after: happens('enter', { outcome: 'full', with: { person: { noun: 'who' } } }), never: { op: 'any', args: [ON, UNDER_CAP] } } })
			const file = join(spaceAt.root, 'semantic/rules', `${spaceAt.ids['tmp:c']}.json`)
			const content = JSON.parse(await readFile(file, 'utf8')) as { expression: { claims: Record<string, Record<string, unknown>> } }
			change(Object.values(content.expression.claims)[0]!)
			await writeFile(file, JSON.stringify(content))
			clearDerivedIndexCache()
			return claimed(spaceAt)
		}
		type Happens = { happens: Record<string, unknown> }
		type Any = { args: [{ state: Record<string, unknown>; in: string[] }, { args: { noun: string }[] }] }
		expect(await point((claim) => { claim.for = [gone] })).toEqual([['error', 'claim.reads_unknown_noun', at('after/happens/with/*/noun')], ['error', 'expression.reference_missing', at('for/0')]])
		expect(await point((claim) => { (claim.after as Happens).happens.operationId = gone })).toEqual([['error', 'claim.happens_missing', at('after/happens/operationId')]])
		expect(await point((claim) => { (claim.after as Happens).happens.outcome = gone })).toEqual([['error', 'claim.happens_outcome_missing', at('after/happens/outcome')]])
		expect(await point((claim) => { (claim.never as Any).args[0].state.lifecycleId = gone })).toEqual([['error', 'expression.reference_missing', at('never/args/0/state/lifecycleId')]])
		expect(await point((claim) => { (claim.never as Any).args[0].in = [gone] })).toEqual([['error', 'expression.reference_missing', at('never/args/0/in')]])
		expect(await point((claim) => { (claim.never as Any).args[1].args[0]!.noun = gone })).toEqual([['error', 'expression.reference_missing', at('never/args/1/args/0/noun')]])
	})

	it('引用的東西已刪除是 error，復原就沒有了；Rule 自己刪除時只警告', async () => {
		const full = { c: { kind: 'absence', for: ['who'], after: happens('enter', { with: { nickname: { noun: 'who' } } }), never: { op: 'any', args: [ON, cmp('gt', { noun: 'weather' }, int(1))] } } }
		const cases: readonly [string, string, readonly (readonly string[])[]][] = [
			['noun', 'tmp:who', [['claim.reads_deleted', at('after/happens/with/*/noun')], ['claim.for_deleted', at('for/0')]]],
			['operation', 'tmp:enter', [['claim.happens_deleted', at('after/happens/operationId')]]],
			['noun', 'tmp:nickname', [['claim.with_deleted', at('after/happens/with/*')]]],
			['noun', 'tmp:weather', [['claim.reads_deleted', at('never/args/1/args/0/noun')]]],
			['lifecycle', 'tmp:lamp', [['claim.reads_deleted', at('never/args/0/state/lifecycleId')]]],
		]
		const spaceAt = await space(full)
		const change = async (op: 'delete' | 'restore', kind: string, alias: string) => {
			const id = spaceAt.ids[alias]!
			await applySemanticBatch(spaceAt.engine, { operations: [{ op, id }], expectedRevisions: { [id]: await revisionOf(spaceAt.engine, kind, id) } }, { claims: true })
		}
		const claimsOnly = async () => (await claimed(spaceAt)).filter(([, code]) => code!.startsWith('claim.'))
		expect(await claimsOnly()).toEqual([])
		for (const [kind, alias, expected] of cases) {
			await change('delete', kind, alias)
			expect(await claimsOnly(), alias).toEqual(expected.map(item => ['error', ...item]))
			if (alias !== 'tmp:lamp') await change('restore', kind, alias)
		}
		await change('delete', 'rule', 'tmp:c')
		expect(await claimsOnly()).toEqual([['warning', 'claim.reads_deleted', at('never/args/0/state/lifecycleId')]])
	})

	it('沒有人改的操作結果拿掉之後，名詞變成不知道怎麼變；各自驗證和整個驗證相同', async () => {
		const spaceAt = await claimsWorkspace(cleanup, [FEATURE, noun('n', INTEGER), operation('set', [outcome('done', { changes: ['n'] })]), effect('tmp:e', 'set', 'done', { n: int(1) }), claimRule(invariant(cmp('lte', { noun: 'n' }, int(5))))])
		expect(await claimed(spaceAt)).toEqual([])
		const id = spaceAt.ids['tmp:e']!
		await applySemanticBatch(spaceAt.engine, { operations: [{ op: 'delete', id }], expectedRevisions: { [id]: await revisionOf(spaceAt.engine, 'rule', id) } }, { claims: true })
		const op = await read(spaceAt, spaceAt.ids['tmp:set']!)
		await update(spaceAt, 'operation', spaceAt.ids['tmp:set']!, { ...op, outcomes: (op.outcomes as JsonObject[]).map(item => ({ ...item, changes: [] })) })
		expect((await claimed(spaceAt)).filter(([, code]) => code!.startsWith('claim.'))).toEqual([['error', 'claim.reads_unknown_noun', at('assert/args/0/noun')]])
	})

	it('訊息說要改什麼', async () => {
		const [found] = (await findings(await space(invariant(cmp('lte', { noun: 'spare' }, { noun: 'cap' }))))).filter(item => item.code.startsWith('claim.'))
		expect(found!.message).toMatch(/The claim c reads spare.*List it in for.*changes of the outcome.*initial or outside/u)
		const [assumed] = (await findings(await space(invariant(UNDER_CAP, { assume: UNDER_CAP })))).filter(item => item.code.startsWith('claim.'))
		expect(assumed!.message).toMatch(/assume reads count, but the operations enter, leave change it/u)
		const [free] = (await findings(await space(invariant(UNDER_CAP, { assume: cmp('lte', { noun: 'weather' }, { noun: 'cap' }) })))).filter(item => item.code.startsWith('claim.'))
		expect(free!.message).toMatch(/assume reads weather, but it has outside: "free", so it can change at any time/u)
	})
})
