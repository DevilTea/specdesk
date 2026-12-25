import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { expandHandoffScope } from '../src/platform/handoff/expansion'
import { expandedDefinitionPositions } from '../src/platform/handoff/readiness'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { CHECK_LIMITS_DEFAULT, setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimInSlice, clearClaimWorlds } from '../src/platform/semantic/claim-job'
import { claimsIn } from '../src/platform/semantic/claim-plan'
import { claimJob } from '../src/platform/semantic/claim-slice'
import { contradictionScope } from '../src/platform/semantic/contradiction-scope'
import { checkEffectResult, effectResultSubject, effectResultSubjects } from '../src/platform/semantic/effect-results'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { checkOperationInvariant, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { replayClaim, replaySubject } from '../src/platform/semantic/replay'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, validate, write } from './support/expressions'

// 驗收依據：11 §7.4〔共識：D519〕（補充 D464 (2)、D472），沿用 D360、D455、D463、D495、D505、D515、D518。
// (1) 選到一個結果時，它的 `effect` 算出的值超出範圍、識別值重複、超過 `maxItems`、`onlyIf` 不成立卻有值，不靠例子列也找得到（C 級），反例重放得出來；加了條件就證得出來。
//     純量名詞、`record`、`map`、`edit`、整份換掉、`returns` 都算。
// (2) 別的清單的 ref 指到被移除的筆（D519 的例子：移除一個使用者，「權限」清單還有一筆指到他），也包括 `effect` 自己寫的 ref；同一個結果兩份一起改時一起看。
// (3) 只屬於這一次呼叫的參數不檢查 ref（D518 (3)）；只屬於別的操作的一次呼叫的也不檢查〔推得〕。
// (4) 查不完是檢查沒有完成（D 級），不說沒有問題；已經被別的診斷報過的輸入（兩個 `effect` 不一致、求不出值、改法寫錯）不重複報。
// (5) 只看幾個資源的驗證、切出來的內容，和整個 Workspace 的結果相同；超過主張數量的上限時先少掉這些主張，不擠掉 invariant。交接時展開的操作上的這兩種矛盾也算。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearClaimWorlds()
	setCheckLimits(undefined)
})

type Json = Readonly<Record<string, unknown>>
const noun = (key: string, type: unknown, extra: Json = {}): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type, ...extra } } as unknown as SemanticOperation)
const field = (key: string, type: unknown) => ({ key, type })
const FEATURE: SemanticOperation = { op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } }
const outcome = (key: string, changes: readonly string[], extra: Json = {}) => ({ key, code: key.toUpperCase(), title: key, kind: 'success', ...(changes.length === 0 ? {} : { changes }), ...extra })
const FULL = outcome('full', [], { kind: 'failure' })
const operation = (key: string, outcomes: readonly unknown[], params: readonly string[] = []): SemanticOperation => ({ op: 'create', kind: 'operation', alias: `tmp:${key}`, data: { key, title: key, ...(params.length === 0 ? {} : { params }), outcomes } } as unknown as SemanticOperation)
const rule = (alias: string, data: Json): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias}。`, ...data } } as unknown as SemanticOperation)
const effect = (alias: string, set: Json, expression: Json = {}, operationId = 'go', key = 'done') => rule(alias, { anchors: [{ operationId, kind: 'effect', outcome: key }], expression: { ...expression, effects: [{ outcome: key, set }] } })
const condition = (alias: string, predicate: unknown, operationId = 'go') => rule(alias, { anchors: [{ operationId, kind: 'condition', outcome: 'full', predicate: alias.slice(4) }], expression: { predicates: { [alias.slice(4)]: { predicate } } } })
const invariant = (alias: string, predicate: unknown) => rule(alias, { anchors: [{ operationId: 'go', kind: 'invariant', outcome: 'done', predicate: alias.slice(4) }], expression: { predicates: { [alias.slice(4)]: { predicate } } } })
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const word = (value: string) => ({ literal: { type: 'enum', value } })
const cmp = (op: string, left: unknown, right: unknown) => ({ op, args: [left, right] })
const eq = (left: unknown, right: unknown) => cmp('eq', left, right)
const plus = (left: unknown, right: unknown = int(1)) => cmp('add', left, right)
const not = (value: unknown) => ({ op: 'not', args: [value] })
const all = (...args: readonly unknown[]) => ({ op: 'all', args })
const of = (name: string, key: string) => ({ field: key, of: name })
const edit = (parts: Json) => ({ edit: parts })
const absent = { absent: true }

const SMALL = { type: 'integer', min: '0', max: '9' }
const ID = { type: 'integer', min: '1', max: '9' }
const USERS = noun('users', { type: 'list', identity: 'id', maxItems: 3, fields: [field('id', ID), field('age', SMALL)] })
const GRANTS = noun('grants', { type: 'list', maxItems: 3, fields: [field('to', { type: 'ref', list: 'tmp:users' }), field('level', SMALL)] })
const WANTED = noun('wanted', ID)
const removeWanted = edit({ remove: { as: 'x', where: eq(of('x', 'id'), { noun: 'wanted' }) } })
const addWanted = edit({ add: [{ record: { id: { noun: 'wanted' }, age: int(1) } }] })
const revokeWanted = edit({ remove: { as: 'g', where: eq(of('g', 'to'), { noun: 'wanted' }) } })
/** 每個使用者加一歲的清單公式。 */
const older = (type: unknown) => ({ formulas: { older: { type, expression: { op: 'collect', list: 'users', as: 'x', of: { record: { id: of('x', 'id'), age: plus(of('x', 'age')) } } } } } })
/** 和 `users` 同樣的型別，但年齡不檢查範圍。 */
const ROUGH = noun('rough', { noun: 'users', loosen: ['age'] })
const granted = { op: 'exists', list: 'grants', as: 'g', holds: eq(of('g', 'to'), { noun: 'wanted' }) }
const known = { op: 'exists', list: 'users', as: 'u', holds: eq(of('u', 'id'), { noun: 'wanted' }) }

async function workspace(operations: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	return { engine, ids: (await write(engine, operations)).aliases }
}
type Space = Awaited<ReturnType<typeof workspace>>

const isResult = (item: ValidationDiagnostic): boolean => item.code.startsWith('effect.result_') || item.code === 'effect.ref_target_missing'
/** 操作後的值的診斷：代碼和名詞的 `key`。 */
async function results({ engine, ids }: Space): Promise<readonly string[]> {
	const keys = new Map(Object.entries(ids).map(([alias, id]) => [id, alias.slice(4)]))
	return (await validate(engine)).filter(isResult).map(item => `${item.code} ${keys.get(item.target!)}`).sort()
}
const errors = async ({ engine }: Space) => (await validate(engine)).filter(item => item.level === 'error').map(item => `${item.code} ${item.path} ${item.message}`)
const only = async ({ engine }: Space, code: string) => (await validate(engine)).filter(item => item.code === code)
async function verdicts({ engine, ids }: Space, key: string, operationKey = 'go') {
	const index = await indexOf(engine)
	const world = indexWorld(index)
	const operationId = ids[`tmp:${operationKey}`]!
	const { linked, ...fits } = await checkEffectResult(world, effectResultSubject(world, operationId, world.operation(operationId)!.outcomes[0]!.id, ids[`tmp:${key}`]!)!, indexLifecycleResolver(index))
	return { fits: fits.verdict, linked: linked?.verdict }
}
async function replayed({ engine }: Space, code: string) {
	const index = await indexOf(engine)
	const world = indexWorld(index)
	const item = (await validate(engine)).find(entry => entry.code === code)!
	return replayClaim(world, replaySubject(item, world, world)!, () => indexLifecycleResolver(index))
}

describe('values the types do not allow (1)', () => {
	const go = (key: string, params: readonly string[] = []) => operation('go', [outcome('done', [key]), FULL], params)
	const record = noun('bill', { type: 'record', fields: [field('kind', { type: 'enum', values: ['FREE', 'PAID'] }), field('price', { ...SMALL, onlyIf: { kind: ['PAID'] } })] })
	const bill = (key: string) => ({ noun: 'bill', follow: [key] })
	const cases: readonly (readonly [string, string, readonly SemanticOperation[], unknown, string])[] = [
		['a scalar noun out of range', 'count', [noun('count', SMALL), go('count'), effect('tmp:r', { count: plus({ noun: 'count' }) })], cmp('lt', { noun: 'count' }, int(9)), 'outside the range of its type'],
		['a text that is too long', 'name', [noun('name', { type: 'text', maxLength: 2 }), noun('given', { type: 'text', maxLength: 3 }), go('name', ['given']), effect('tmp:r', { name: { noun: 'given' } })], eq({ noun: 'given' }, { literal: { type: 'text', value: 'ab' } }), 'outside the range of its type'],
		['a field of a map', 'users', [USERS, go('users'), effect('tmp:r', { users: { op: 'map', as: 'x', set: { age: plus(of('x', 'age')) } } })], { op: 'forall', list: 'users', as: 'u', holds: cmp('lt', of('u', 'age'), int(9)) }, 'users[0].age: '],
		['an identity that repeats', 'users', [USERS, WANTED, go('users', ['wanted']), effect('tmp:r', { users: addWanted })], all(not(known), cmp('lt', { op: 'count', list: 'users' }, int(3))), 'more than once'],
		['more items than maxItems', 'users', [USERS, WANTED, go('users', ['wanted']), effect('tmp:r', { users: addWanted }), condition('tmp:fresh', not(known))], cmp('lt', { op: 'count', list: 'users' }, int(3)), 'its type allows at most 3'],
		['a list formula that replaces the list', 'users', [USERS, go('users'), effect('tmp:r', { users: { formula: 'older' } }, older({ noun: 'rough' })), ROUGH], { op: 'forall', list: 'users', as: 'u', holds: cmp('lt', of('u', 'age'), int(9)) }, 'outside'],
		['a value left where onlyIf does not hold', 'bill', [record, go('bill'), effect('tmp:r', { bill: { record: { kind: word('FREE'), price: bill('price') } } })], eq(bill('kind'), word('FREE')), 'bill.price: '],
		['a noun the operation returns', 'count', [noun('count', SMALL), noun('given', SMALL), operation('go', [outcome('done', [], { returns: ['count'] }), FULL], ['given']), effect('tmp:r', { count: plus({ noun: 'given' }) })], cmp('lt', { noun: 'given' }, int(9)), 'outside the range of its type'],
	]

	it.each(cases)('finds %s without an example row, replays it, and proves it once a condition rules it out', async (_, key, operations, predicate, message) => {
		const open = await workspace([...operations.filter(item => !('alias' in item && item.alias === 'tmp:go')), FEATURE, ...operations.filter(item => 'alias' in item && item.alias === 'tmp:go')])
		expect(await errors(open)).toEqual([])
		expect(await results(open)).toEqual([`effect.result_out_of_range ${key}`])
		const [item] = await only(open, 'effect.result_out_of_range')
		expect(item).toMatchObject({ level: 'advisory', kind: 'knownContradiction', path: '/outcomes/0', node: open.ids['tmp:go'], sampling: { claim: 'effect' } })
		expect(item!.message).toContain(message)
		expect(item!.message).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}[^"]*(?=: The| has )/u)
		expect(await replayed(open, 'effect.result_out_of_range')).toBe('broken')
		const guarded = await workspace([...operations, FEATURE, condition('tmp:guard', predicate)].sort((a, b) => Number('kind' in a && a.kind === 'rule') - Number('kind' in b && b.kind === 'rule')))
		expect(await errors(guarded)).toEqual([])
		expect(await results(guarded)).toEqual([])
		expect((await verdicts(guarded, key)).fits).toEqual({ status: 'proved' })
	})

	it('merges the effects of the outcome first: each fits on its own, both together do not', async () => {
		const at = (alias: string, id: number) => effect(alias, { users: edit({ add: [{ record: { id: int(id), age: int(1) } }] }) })
		const room = condition('tmp:room', all(cmp('lt', { op: 'count', list: 'users' }, int(3)), { op: 'forall', list: 'users', as: 'u', holds: cmp('gt', of('u', 'id'), int(2)) }))
		expect(await results(await workspace([USERS, go('users'), FEATURE, at('tmp:a', 1), room]))).toEqual([])
		expect(await results(await workspace([USERS, go('users'), FEATURE, at('tmp:a', 1), at('tmp:b', 2), room]))).toEqual(['effect.result_out_of_range users'])
	})

	it('only looks at inputs that select the outcome', async () => {
		const over = outcome('over', ['count'], { kind: 'failure' })
		const operations = (key: string) => [noun('count', SMALL), operation('go', [outcome('done', ['count']), over]), FEATURE, effect('tmp:r', { count: plus({ noun: 'count' }) }, {}, 'go', key), rule('tmp:room', { anchors: [{ operationId: 'go', kind: 'condition', outcome: 'over', predicate: 'room' }], expression: { predicates: { room: { predicate: cmp('lt', { noun: 'count' }, int(9)) } } } })]
		expect(await results(await workspace(operations('done')))).toEqual([])
		const failed = await workspace(operations('over'))
		expect(await results(failed)).toEqual(['effect.result_out_of_range count'])
		expect(Object.values((await only(failed, 'effect.result_out_of_range'))[0]!.sampling!.inputs!)).toEqual(['9'])
	})
})

describe('refs that point to no item afterwards (2)', () => {
	const go = (changes: readonly string[]) => operation('go', [outcome('done', changes), FULL], ['wanted'])
	const LISTS = [USERS, GRANTS, WANTED]

	it('finds a grant that still points to a removed user, although nothing in the operation names the grants', async () => {
		const space = await workspace([...LISTS, FEATURE, go(['users']), effect('tmp:r', { users: removeWanted })])
		expect(await errors(space)).toEqual([])
		expect(await results(space)).toEqual(['effect.ref_target_missing grants'])
		const [item] = await only(space, 'effect.ref_target_missing')
		expect(item).toMatchObject({ level: 'advisory', kind: 'knownContradiction', path: '/outcomes/0', node: space.ids['tmp:go'], target: space.ids['tmp:grants'] })
		expect(item!.message).toContain('grants[0].to: No item of users has the identity')
		expect(await replayed(space, 'effect.ref_target_missing')).toBe('broken')
	})

	it('has nothing to say when the outcome also removes the grants, or a condition refuses the removal', async () => {
		const both = await workspace([...LISTS, FEATURE, go(['users', 'grants']), effect('tmp:r', { users: removeWanted }), effect('tmp:q', { grants: revokeWanted })])
		expect(await results(both)).toEqual([])
		expect(await verdicts(both, 'grants')).toEqual({ fits: { status: 'proved' }, linked: { status: 'proved' } })
		const guarded = await workspace([...LISTS, FEATURE, go(['users']), effect('tmp:r', { users: removeWanted }), condition('tmp:unused', not(granted))])
		expect(await results(guarded)).toEqual([])
		expect((await verdicts(guarded, 'grants')).linked).toEqual({ status: 'proved' })
	})

	it('finds a ref the effect itself writes, and none when the same outcome adds the item it points to', async () => {
		const grant = { grants: edit({ add: [{ record: { to: { noun: 'wanted' }, level: int(1) } }] }) }
		const room = condition('tmp:room', all(cmp('lt', { op: 'count', list: 'grants' }, int(3)), cmp('lt', { op: 'count', list: 'users' }, int(3)), not(known)))
		expect(await results(await workspace([...LISTS, FEATURE, go(['grants']), effect('tmp:r', grant), room]))).toEqual(['effect.ref_target_missing grants'])
		expect(await results(await workspace([...LISTS, FEATURE, go(['grants', 'users']), effect('tmp:r', { ...grant, users: addWanted }), room]))).toEqual([])
	})

	it('finds a changed identity, and asks nothing when only other fields or new items are written', async () => {
		const shift = { op: 'map', as: 'x', set: { id: { op: 'if', condition: eq(of('x', 'id'), { noun: 'wanted' }), then: of('x', 'id'), else: of('x', 'id') } } }
		const renamed = await workspace([...LISTS, FEATURE, go(['users']), effect('tmp:r', { users: { op: 'map', as: 'x', set: { id: cmp('sub', int(9), of('x', 'id')) } } })])
		expect(await results(renamed)).toEqual(['effect.ref_target_missing grants', 'effect.result_out_of_range users'])
		expect((await verdicts(await workspace([...LISTS, FEATURE, go(['users']), effect('tmp:r', { users: shift })]), 'grants')).linked).toEqual({ status: 'proved' })
		const quiet = await workspace([...LISTS, FEATURE, go(['users', 'grants']), effect('tmp:r', { users: addWanted, grants: { op: 'map', as: 'g', set: { level: int(1) } } })])
		const world = indexWorld(await indexOf(quiet.engine))
		expect(effectResultSubjects(world, quiet.ids['tmp:go']!).map(item => [item.noun, item.fits, item.linked]).sort()).toEqual([[quiet.ids['tmp:grants'], true, false], [quiet.ids['tmp:users'], true, false]].sort())
	})

	it('reads refs in lists inside items, and not those in a list the effect takes away', async () => {
		const teams = noun('teams', { type: 'list', maxItems: 2, fields: [field('n', SMALL), field('members', { type: 'list', maxItems: 2, optional: true, fields: [field('user', { type: 'ref', list: 'tmp:users' })] })] })
		const space = await workspace([USERS, teams, WANTED, FEATURE, go(['users']), effect('tmp:r', { users: removeWanted })])
		expect(await results(space)).toEqual(['effect.ref_target_missing teams'])
		expect((await only(space, 'effect.ref_target_missing'))[0]!.message).toContain('teams[0].members[0].user: No item of users')
		const cleared = await workspace([USERS, teams, WANTED, FEATURE, go(['users', 'teams']), effect('tmp:r', { users: removeWanted, teams: { op: 'map', set: { members: absent } } })])
		expect(await results(cleared)).toEqual([])
		expect((await verdicts(cleared, 'teams')).linked).toEqual({ status: 'proved' })
	})

	it('does not know when the outcome changes the other list without an effect, and does not call the rest checked', async () => {
		const text = await workspace([...LISTS, FEATURE, go(['users', 'grants']), effect('tmp:r', { users: removeWanted })])
		// `grants` 操作後是什麼沒有寫成 `effect`（已表達、模型不可驗）。
		expect(await results(text)).toEqual([])
		const rooms = noun('rooms', { type: 'list', identity: 'id', maxItems: 2, fields: [field('id', ID)] })
		const seats = noun('seats', { type: 'list', maxItems: 2, fields: [field('user', { type: 'ref', list: 'tmp:users' }), field('room', { type: 'ref', list: 'tmp:rooms' })] })
		const half = await workspace([USERS, rooms, seats, WANTED, FEATURE, go(['users', 'rooms', 'seats']), effect('tmp:r', { users: removeWanted, seats: edit({ change: { as: 's', set: { user: of('s', 'user'), room: of('s', 'room') } } }) })])
		expect(await results(half)).toEqual(['effect.result_check_incomplete seats'])
		expect((await only(half, 'effect.result_check_incomplete'))[0]!.message).toContain('the outcome also changes rooms, and no effect computes it')
	})
})

describe('lists that belong to one call (3)', () => {
	const go = (params: readonly string[], changes: readonly string[] = ['users']) => operation('go', [outcome('done', changes)], ['wanted', ...params])

	it('does not check the refs of a param after the operation, except when the lists are only mapped (D518 (3))', async () => {
		const removed = await workspace([USERS, GRANTS, WANTED, FEATURE, go(['grants']), effect('tmp:r', { users: removeWanted })])
		expect(await results(removed)).toEqual([])
		const mapped = await workspace([USERS, GRANTS, WANTED, FEATURE, go(['grants']), effect('tmp:r', { users: { op: 'map', as: 'x', set: { id: { noun: 'wanted' } } } }), invariant('tmp:any', cmp('gte', { op: 'count', list: 'users' }, int(0)))])
		expect(await results(mapped)).toEqual(['effect.ref_target_missing grants', 'effect.result_out_of_range users'])
	})

	it('decides that from every effect of the outcome, also one on a list no ref connects (D518 (3))', async () => {
		const other = noun('other', { type: 'list', maxItems: 2, fields: [field('no', { type: 'integer', min: '0', max: '9' })] })
		const kept = { formulas: { kept: { type: { noun: 'other' }, expression: { op: 'collect', list: 'other', as: 'o', where: cmp('gt', of('o', 'no'), int(5)) } } } }
		const space = await workspace([USERS, GRANTS, WANTED, other, FEATURE, go(['grants'], ['users', 'other']), effect('tmp:r', { users: { op: 'map', as: 'x', set: { id: { noun: 'wanted' } } } }), effect('tmp:q', { other: { formula: 'kept' } }, kept)])
		expect(await results(space)).toEqual(['effect.result_out_of_range users'])
	})

	it('still finds the refs of a stored list when a param chooses the items to remove', async () => {
		// 參數 `chosen` 指到要移除的筆：操作後它自己指不到不算錯，那些輸入照樣要查。
		const chosen = noun('chosen', { type: 'list', maxItems: 2, fields: [field('to', { type: 'ref', list: 'tmp:users' })] })
		const removeChosen = edit({ remove: { as: 'x', where: { op: 'exists', list: 'chosen', as: 'c', holds: eq(of('c', 'to'), of('x', 'id')) } } })
		const space = await workspace([USERS, GRANTS, WANTED, chosen, FEATURE, go(['chosen']), effect('tmp:r', { users: removeChosen })])
		expect(await results(space)).toEqual(['effect.ref_target_missing grants'])
		expect(await replayed(space, 'effect.ref_target_missing')).toBe('broken')
	})

	it('does not check a list that only another operation takes or returns, but does when some operation stores it', async () => {
		const base = [USERS, GRANTS, WANTED, FEATURE, go([]), effect('tmp:r', { users: removeWanted })]
		expect(await results(await workspace([...base, operation('import', [outcome('ok', [])], ['grants'])]))).toEqual([])
		expect(await results(await workspace([...base, operation('list', [outcome('ok', [], { returns: ['grants'] })])]))).toEqual([])
		expect(await results(await workspace([...base, operation('import', [outcome('ok', [])], ['grants']), operation('grant', [outcome('ok', ['grants'])])]))).toEqual(['effect.ref_target_missing grants'])
	})
})

describe('what is not settled, and what is already reported (4)', () => {
	const COUNT = [noun('count', SMALL), noun('more', { ...SMALL, optional: true })]
	const go = operation('go', [outcome('done', ['count']), FULL])

	it('leaves out inputs where two effects disagree, and keeps the others', async () => {
		const when = (then: unknown, other: unknown) => ({ op: 'if', condition: cmp('gt', { noun: 'count' }, int(7)), then, else: other })
		// 只有 8、9 時超出範圍，那時兩個 `effect` 也不一致。
		const apart = await workspace([...COUNT, FEATURE, go, effect('tmp:a', { count: when(plus({ noun: 'count' }, int(5)), int(1)) }), effect('tmp:b', { count: when(int(2), int(1)) })])
		expect((await only(apart, 'effect.conflict')).length).toBe(1)
		expect(await results(apart)).toEqual([])
		// 9 時兩個一致，都超出範圍；0 時不一致。
		const same = await workspace([...COUNT, FEATURE, go, effect('tmp:a', { count: plus({ noun: 'count' }) }), effect('tmp:b', { count: { op: 'if', condition: eq({ noun: 'count' }, int(0)), then: int(3), else: plus({ noun: 'count' }) } })])
		expect((await only(same, 'effect.conflict')).length).toBe(1)
		expect(await results(same)).toEqual(['effect.result_out_of_range count'])
		expect(Object.values((await only(same, 'effect.result_out_of_range'))[0]!.sampling!.inputs!)).toEqual(['9'])
	})

	it('leaves out inputs where an effect has no value, also when that is all of them', async () => {
		const missing = await workspace([...COUNT, FEATURE, go, effect('tmp:r', { count: { noun: 'more' } })])
		expect((await only(missing, 'effect.value_absent')).length).toBe(1)
		expect(await results(missing)).toEqual([])
		const never = await workspace([...COUNT, FEATURE, go, effect('tmp:r', { count: { noun: 'more' } }), condition('tmp:none', not({ op: 'isPresent', args: [{ noun: 'more' }] }))])
		expect((await only(never, 'effect.value_absent')).length).toBe(1)
		expect(await results(never)).toEqual([])
	})

	it('leaves a formula that is outside its own type to the formula', async () => {
		const space = await workspace([USERS, FEATURE, operation('go', [outcome('done', ['users'])]), effect('tmp:r', { users: { formula: 'older' } }, older({ noun: 'users' }))])
		expect((await only(space, 'formula.result_out_of_range')).length).toBe(1)
		expect(await results(space)).toEqual([])
	})

	it('is not settled when whether the outcome is selected has no answer, unless every input fits', async () => {
		const ratio = condition('tmp:ratio', cmp('gt', { op: 'div', args: [int(6), { noun: 'count' }], scale: 0, rounding: 'down' }, int(0)))
		// 條件在 0 時求不出來；選到結果的 1–6 都放得進去，7–9 不會選到。
		const open = await workspace([...COUNT, FEATURE, go, ratio, effect('tmp:r', { count: { op: 'if', condition: eq({ noun: 'count' }, int(0)), then: int(12), else: plus({ noun: 'count' }) } })])
		expect(await results(open)).toEqual(['effect.result_check_incomplete count'])
		expect(await only(open, 'effect.result_check_incomplete')).toMatchObject([{ level: 'advisory', kind: 'checkIncomplete' }])
		const settled = await workspace([...COUNT, FEATURE, go, ratio, effect('tmp:r', { count: { op: 'if', condition: cmp('gt', { noun: 'count' }, int(6)), then: { noun: 'count' }, else: plus({ noun: 'count' }) } })])
		expect(await results(settled)).toEqual([])
		// `more` 是 0–3 時放不進去，但不會選到；選到的（4–9）和求不出的（沒給）都放得進去。
		const low = all({ op: 'isPresent', args: [{ noun: 'more' }] }, cmp('lte', { noun: 'more' }, int(3)))
		const apart = await workspace([...COUNT, FEATURE, go, condition('tmp:high', cmp('gt', { noun: 'more' }, int(3))), effect('tmp:r', { count: { op: 'if', condition: low, then: int(12), else: int(1) } })])
		expect(await results(apart)).toEqual([])
		expect((await verdicts(apart, 'count')).fits).toEqual({ status: 'proved' })
	})

	it('does not repeat that nothing can be settled when comparing the effects already says so', async () => {
		// 條件讀到這個操作回傳的名詞：操作前沒有它的值，哪些輸入選到這個結果不知道。
		const shared = [...COUNT, FEATURE, operation('go', [outcome('done', ['count'], { returns: ['more'] }), FULL]), condition('tmp:odd', eq({ noun: 'more' }, int(1))), effect('tmp:a', { count: plus({ noun: 'count' }) })]
		const both = await workspace([...shared, effect('tmp:b', { count: plus({ noun: 'count' }) })])
		expect((await only(both, 'effect.conflict_check_incomplete')).length).toBe(1)
		expect(await results(both)).toEqual([])
		expect(await results(await workspace(shared))).toEqual(['effect.result_check_incomplete count'])
	})

	it('is not proved when no input that selects the outcome is checked, although every other input is fine', async () => {
		// 沒有使用者時新增的那一筆放得進去，但那時不會選到這個結果；選到時年齡都是 10。兩份清單都移除 `wanted`，所以 ref 本身不會錯。
		const add = [{ record: { id: { noun: 'wanted' }, age: { op: 'if', condition: eq({ op: 'count', list: 'users' }, int(0)), then: int(1), else: plus(int(9)) } } }]
		const space = await workspace([USERS, GRANTS, WANTED, FEATURE, operation('go', [outcome('done', ['users', 'grants']), FULL], ['wanted']), effect('tmp:r', { users: edit({ remove: { as: 'x', where: eq(of('x', 'id'), { noun: 'wanted' }) }, add }), grants: revokeWanted }), condition('tmp:some', cmp('gt', { op: 'count', list: 'users' }, int(0)))])
		expect(await results(space)).toEqual(['effect.result_check_incomplete grants', 'effect.result_out_of_range users'])
		expect((await verdicts(space, 'grants')).linked).toMatchObject({ status: 'incomplete', reason: expect.stringContaining('no valid input reaches the claim') })
	})

	it('does not ask for more when every input fits and only the condition does not compile', async () => {
		const space = await workspace([...COUNT, FEATURE, go, effect('tmp:r', { count: int(1) }), condition('tmp:wrong', eq({ noun: 'count' }, { literal: { type: 'boolean', value: true } }))])
		expect((await errors(space)).length).toBeGreaterThan(0)
		expect(await results(space)).toEqual([])
	})

	it('says nothing more about an effect that is refused or does not compile', async () => {
		const wrong = await workspace([...COUNT, USERS, FEATURE, operation('go', [outcome('done', ['count', 'users'])]), effect('tmp:r', { count: { literal: { type: 'boolean', value: true } } }), effect('tmp:a', { users: { formula: 'every' } }, { formulas: { every: { type: { noun: 'users' }, expression: { op: 'collect', list: 'users' } } } }), effect('tmp:b', { users: { op: 'map', set: { age: int(1) } } })])
		const guarded = await workspace([...COUNT, FEATURE, go, condition('tmp:low', cmp('lt', { noun: 'count' }, int(5))), effect('tmp:r', { count: { literal: { type: 'boolean', value: true } } })])
		expect((await errors(guarded)).length).toBeGreaterThan(0)
		expect(await results(guarded)).toEqual([])
		expect((await errors(wrong)).map(item => item.split(' ')[0])).toEqual(expect.arrayContaining(['effect.replace_and_edit', 'expression.composition_invalid']))
		expect(await results(wrong)).toEqual([])
	})
})

describe('the same answer everywhere (5)', () => {
	const go = operation('go', [outcome('done', ['users'])], ['wanted'])
	// `teams` 經由另一個名詞的型別指到 `users`；`import` 的參數不算。
	const MEMBERS = noun('members', { type: 'list', maxItems: 2, fields: [field('user', { type: 'ref', list: 'tmp:users' })] })
	const TEAM = noun('team', { type: 'record', fields: [field('size', SMALL), field('people', { noun: 'members' })] })
	const operations = [USERS, GRANTS, MEMBERS, TEAM, WANTED, FEATURE, go, operation('import', [outcome('ok', [])], ['grants']), effect('tmp:r', { users: removeWanted }), invariant('tmp:few', cmp('lte', { op: 'count', list: 'users' }, int(2)))]

	it('is the same when only the operation is validated, and in the slice of the claim', async () => {
		const { engine, ids } = await workspace(operations)
		const full = await validate(engine)
		expect(full.filter(isResult).map(item => item.target).sort()).toEqual([ids['tmp:members'], ids['tmp:team']].sort())
		const file = `semantic/operations/${ids['tmp:go']}.json`
		clearFocusedCache()
		expect(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))).toEqual(full.filter(item => item.file === file))
		const index = await indexOf(engine)
		const world = indexWorld(index)
		for (const { noun: id, outcome: at } of effectResultSubjects(world, ids['tmp:go']!)) {
			const job = claimJob(world, { kind: 'effectResult', operation: ids['tmp:go']!, outcome: at, noun: id })
			const alone = await claimInSlice(structuredClone(job))
			expect(alone).toEqual(await checkEffectResult(world, effectResultSubject(world, ids['tmp:go']!, at, id)!, indexLifecycleResolver(index)))
		}
	})

	it('is left out before the other claims when there are more claims than the limit', async () => {
		const { engine } = await workspace(operations)
		const world = indexWorld(await indexOf(engine))
		const kinds = claimsIn(world).map(item => item.subject.kind)
		const others = kinds.filter(kind => kind !== 'effectResult').length
		expect(kinds.slice(others)).toEqual(kinds.slice(others).map(() => 'effectResult'))
		expect(kinds.length - others).toBe(2)
		setCheckLimits({ ...CHECK_LIMITS_DEFAULT, claims: others })
		clearDerivedIndexCache()
		const left = (await validateDerivedIndex(await indexOf(engine))).filter(item => item.sampling?.budgetExhausted === true)
		expect(left.map(item => item.code)).toEqual(['effect.result_check_incomplete', 'effect.result_check_incomplete'])
	})

	it('counts for the handoff of an operation that was only expanded, and binds a waiver to the noun with the ref', async () => {
		const { engine, ids } = await workspace([...operations, { op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: 'G', summary: 'S' } }, { op: 'create', kind: 'rule', alias: 'tmp:other', data: { parent: 'tmp:g', statement: '另一條', anchors: [{ operationId: 'go', kind: 'invariant', outcome: 'done', predicate: 'none' }], expression: { predicates: { none: { predicate: cmp('gte', { op: 'count', list: 'users' }, int(0)) } } } } } as unknown as SemanticOperation])
		const index = await indexOf(engine)
		const positions = expandedDefinitionPositions(expandHandoffScope(index, ids['tmp:g']!))
		expect(positions.get(ids['tmp:go']!)).toEqual([{ path: '/outcomes', codes: ['effect.conflict', 'effect.result_out_of_range', 'effect.ref_target_missing'] }])
		expect(contradictionScope(index).of(ids['tmp:go']!, '/outcomes/0')!.map(unit => unit.node)).toEqual(expect.arrayContaining([ids['tmp:members'], ids['tmp:team'], ids['tmp:users']]))
	})
})

describe('an invariant when the lists it does not read leave no input to check', () => {
	it('is not proved when a ref the outcome adds always points to the item it removes', async () => {
		const users = invariant('tmp:any', cmp('gte', { op: 'count', list: 'users' }, int(0)))
		const add = effect('tmp:q', { grants: edit({ add: [{ record: { to: { noun: 'wanted' }, level: int(1) } }] }) })
		const space = await workspace([USERS, GRANTS, WANTED, FEATURE, operation('go', [outcome('done', ['users', 'grants'])], ['wanted']), effect('tmp:r', { users: removeWanted }), add, users])
		const index = await indexOf(space.engine)
		const world = indexWorld(index)
		const { verdict } = await checkOperationInvariant(world, invariantSubject(world, space.ids['tmp:any']!, 0)!, indexLifecycleResolver(index))
		expect(verdict).toMatchObject({ status: 'incomplete' })
		expect(await results(space)).toContain('effect.ref_target_missing grants')
	})
})
