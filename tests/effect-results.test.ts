import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { replayedOn } from '../src/platform/derived-index/new-contradictions'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { expandHandoffScope } from '../src/platform/handoff/expansion'
import { expandedDefinitionPositions } from '../src/platform/handoff/readiness'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { CHECK_LIMITS_DEFAULT, setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimInSlice, clearClaimWorlds } from '../src/platform/semantic/claim-job'
import { claimGate, claimsIn } from '../src/platform/semantic/claim-plan'
import { setClaimExecutor } from '../src/platform/semantic/claim-runner'
import { claimJob } from '../src/platform/semantic/claim-slice'
import { contradictionScope } from '../src/platform/semantic/contradiction-scope'
import { checkEffectResult, effectResultSubject, effectResultSubjects } from '../src/platform/semantic/effect-results'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { typeOnlyNouns } from '../src/platform/semantic/noun-uses'
import { checkOperationInvariant, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { replayClaim, replaySubject } from '../src/platform/semantic/replay'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, useSlicedClaims, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'
import { softDelete } from './support/semantic'

// 驗收依據：11 §7.4〔共識：D519、D520〕（補充 D464 (2)、D472），沿用 D360、D455、D463、D495、D505、D515、D518。
// (1) 選到一個結果時，它的 `effect` 算出的值超出範圍、識別值重複、超過 `maxItems`、`onlyIf` 不成立卻有值，不靠例子列也找得到（C 級），反例重放得出來；加了條件就證得出來。
//     純量名詞、`record`、`map`、`edit`、整份換掉、`returns` 都算。
// (2) 別的清單的 ref 指到被移除的筆（D519 的例子：移除一個使用者，「權限」清單還有一筆指到他），也包括 `effect` 自己寫的 ref；同一個結果兩份一起改時一起看。
// (3) 只屬於這一次呼叫的參數不檢查 ref（D518 (3)）；只屬於別的操作的一次呼叫的也不檢查，除非這個操作自己讀得到它〔推得〕。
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

	it.each(cases)('finds %s without an example row, and replays it', async (_, key, operations, _predicate, message) => {
		const open = await workspace([...operations.filter(item => !('alias' in item && item.alias === 'tmp:go')), FEATURE, ...operations.filter(item => 'alias' in item && item.alias === 'tmp:go')])
		expect(await errors(open)).toEqual([])
		expect(await results(open)).toEqual([`effect.result_out_of_range ${key}`])
		const [item] = await only(open, 'effect.result_out_of_range')
		expect(item).toMatchObject({ level: 'advisory', kind: 'knownContradiction', path: '/outcomes/0', node: open.ids['tmp:go'], sampling: { claim: 'effect' } })
		expect(item!.message).toContain(message)
		// 先查效果和條件；需求真的允許這個值時才改型別（D523）。
		expect(item!.message).toContain('Check the effect and the conditions of the operation first')
		expect(item!.message).toContain('Change the type only if the requirement allows this value')
		expect(item!.message).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}[^"]*(?=: The| has )/u)
		expect(await replayed(open, 'effect.result_out_of_range')).toBe('broken')
	})

	it.each(cases)('proves that there is no %s once a condition rules it out', async (_, key, operations, predicate) => {
		const guarded = await workspace([...operations, FEATURE, condition('tmp:guard', predicate)].sort((a, b) => Number('kind' in a && a.kind === 'rule') - Number('kind' in b && b.kind === 'rule')))
		expect(await errors(guarded)).toEqual([])
		expect(await results(guarded)).toEqual([])
		expect((await verdicts(guarded, key)).fits).toEqual({ status: 'proved' })
	})

	const at = (alias: string, id: number) => effect(alias, { users: edit({ add: [{ record: { id: int(id), age: int(1) } }] }) })
	const room = condition('tmp:room', all(cmp('lt', { op: 'count', list: 'users' }, int(3)), { op: 'forall', list: 'users', as: 'u', holds: cmp('gt', of('u', 'id'), int(2)) }))

	it('has nothing to say about an effect that fits on its own', async () => {
		expect(await results(await workspace([USERS, go('users'), FEATURE, at('tmp:a', 1), room]))).toEqual([])
	})

	it('merges the effects of the outcome first: two that each fit on their own do not fit together', async () => {
		expect(await results(await workspace([USERS, go('users'), FEATURE, at('tmp:a', 1), at('tmp:b', 2), room]))).toEqual(['effect.result_out_of_range users'])
	})

	// 條件和清單無關，但是核對證明的幾組輸入碰不到它：漏看 `onlyIf` 時會變成「證明了」。
	const lines = noun('lines', { type: 'list', identity: 'sku', maxItems: 3, fields: [field('sku', ID), field('kind', { type: 'enum', values: ['PERCENT', 'NONE'] }), field('percent', { ...SMALL, onlyIf: { kind: ['PERCENT'] } })] })
	const amounts = ['subtotal', 'shipping', 'total'].map(key => noun(key, { type: 'integer', min: '0', max: '1000' }))
	const ordered = condition('tmp:ordered', all(cmp('lt', { noun: 'subtotal' }, { noun: 'shipping' }), cmp('lt', { noun: 'shipping' }, { noun: 'total' })))
	const change = (where: Json) => effect('tmp:r', { lines: edit({ remove: { as: 'x', where: eq(of('x', 'sku'), { noun: 'wanted' }) }, change: { as: 'x', ...where, set: { percent: int(5) } } }) })
	const discounted = (where: Json) => [lines, WANTED, ...amounts, FEATURE, go('lines', ['wanted', 'subtotal', 'shipping', 'total']), change(where), ordered]

	it('finds an item that gets a value where its onlyIf does not hold, also under a condition that few inputs meet', async () => {
		const open = await workspace(discounted({}))
		expect(await results(open)).toEqual(['effect.result_out_of_range lines'])
		expect(await replayed(open, 'effect.result_out_of_range')).toBe('broken')
	})

	it('proves that an item only gets a value where its onlyIf holds, also under a condition that few inputs meet', async () => {
		const guarded = await workspace(discounted({ where: eq(of('x', 'kind'), word('PERCENT')) }))
		expect(await errors(guarded)).toEqual([])
		expect((await verdicts(guarded, 'lines')).fits).toEqual({ status: 'proved' })
	})

	const over = outcome('over', ['count'], { kind: 'failure' })
	const bounded = (key: string) => [noun('count', SMALL), operation('go', [outcome('done', ['count']), over]), FEATURE, effect('tmp:r', { count: plus({ noun: 'count' }) }, {}, 'go', key), rule('tmp:room', { anchors: [{ operationId: 'go', kind: 'condition', outcome: 'over', predicate: 'room' }], expression: { predicates: { room: { predicate: cmp('lt', { noun: 'count' }, int(9)) } } } })]

	it('does not look at inputs that select another outcome', async () => {
		expect(await results(await workspace(bounded('done')))).toEqual([])
	})

	it('looks at the inputs that select a failure outcome', async () => {
		const failed = await workspace(bounded('over'))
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

	it('has nothing to say when the outcome also removes the grants', async () => {
		const both = await workspace([...LISTS, FEATURE, go(['users', 'grants']), effect('tmp:r', { users: removeWanted }), effect('tmp:q', { grants: revokeWanted })])
		expect(await results(both)).toEqual([])
		expect(await verdicts(both, 'grants')).toEqual({ fits: { status: 'proved' }, linked: { status: 'proved' } })
	})

	it('has nothing to say when a condition refuses the removal', async () => {
		const guarded = await workspace([...LISTS, FEATURE, go(['users']), effect('tmp:r', { users: removeWanted }), condition('tmp:unused', not(granted))])
		expect(await results(guarded)).toEqual([])
		expect((await verdicts(guarded, 'grants')).linked).toEqual({ status: 'proved' })
	})

	const grant = { grants: edit({ add: [{ record: { to: { noun: 'wanted' }, level: int(1) } }] }) }
	const room = condition('tmp:room', all(cmp('lt', { op: 'count', list: 'grants' }, int(3)), cmp('lt', { op: 'count', list: 'users' }, int(3)), not(known)))

	it('finds a ref the effect itself writes', async () => {
		expect(await results(await workspace([...LISTS, FEATURE, go(['grants']), effect('tmp:r', grant), room]))).toEqual(['effect.ref_target_missing grants'])
	})

	it('finds no ref the effect writes when the same outcome adds the item it points to', async () => {
		expect(await results(await workspace([...LISTS, FEATURE, go(['grants', 'users']), effect('tmp:r', { ...grant, users: addWanted }), room]))).toEqual([])
	})

	it('finds a changed identity', async () => {
		const renamed = await workspace([...LISTS, FEATURE, go(['users']), effect('tmp:r', { users: { op: 'map', as: 'x', set: { id: cmp('sub', int(9), of('x', 'id')) } } })])
		expect(await results(renamed)).toEqual(['effect.ref_target_missing grants', 'effect.result_out_of_range users'])
	})

	it('proves the refs when a written identity is the one it had', async () => {
		const shift = { op: 'map', as: 'x', set: { id: { op: 'if', condition: eq(of('x', 'id'), { noun: 'wanted' }), then: of('x', 'id'), else: of('x', 'id') } } }
		expect((await verdicts(await workspace([...LISTS, FEATURE, go(['users']), effect('tmp:r', { users: shift })]), 'grants')).linked).toEqual({ status: 'proved' })
	})

	it('asks nothing when only other fields or new items are written', async () => {
		const quiet = await workspace([...LISTS, FEATURE, go(['users', 'grants']), effect('tmp:r', { users: addWanted, grants: { op: 'map', as: 'g', set: { level: int(1) } } })])
		const world = indexWorld(await indexOf(quiet.engine))
		expect(effectResultSubjects(world, quiet.ids['tmp:go']!).map(item => [item.noun, item.fits, item.linked]).sort()).toEqual([[quiet.ids['tmp:grants'], true, false], [quiet.ids['tmp:users'], true, false]].sort())
	})

	// 清單公式的 ref 只能照抄（別的 ref，或那份清單的識別欄位），自己寫不出指不到的；一起移除那一筆時才會指不到。
	const everyone = { formulas: { everyone: { type: { noun: 'grants' }, expression: { op: 'collect', list: 'users', as: 'u', of: { record: { to: of('u', 'id'), level: int(1) } } } } } }

	it('finds a ref left behind when a list formula replaces the list', async () => {
		// 整份換掉：原本的筆可能不見，新的一份裡的 ref 也可能指不到。
		const kept = { formulas: { kept: { type: { noun: 'users' }, expression: { op: 'collect', list: 'users', as: 'x', where: cmp('neq', of('x', 'id'), { noun: 'wanted' }) } } } }
		const replaced = await workspace([...LISTS, FEATURE, go(['users']), effect('tmp:r', { users: { formula: 'kept' } }, kept)])
		expect(await errors(replaced)).toEqual([])
		expect(await results(replaced)).toEqual(['effect.ref_target_missing grants'])
		expect(await replayed(replaced, 'effect.ref_target_missing')).toBe('broken')
	})

	it('asks about the refs in a list that is replaced when the list they point to loses an item', async () => {
		const granting = await workspace([...LISTS, FEATURE, go(['users', 'grants']), effect('tmp:r', { users: removeWanted }), effect('tmp:q', { grants: { formula: 'everyone' } }, everyone)])
		expect(await errors(granting)).toEqual([])
		expect(await results(granting)).toEqual(['effect.ref_target_missing grants'])
	})

	it('proves the refs in a list that is replaced when the list they point to does not change', async () => {
		const alone = await workspace([...LISTS, FEATURE, go(['grants']), effect('tmp:q', { grants: { formula: 'everyone' } }, everyone)])
		expect(await results(alone)).toEqual([])
		expect((await verdicts(alone, 'grants')).linked).toEqual({ status: 'proved' })
	})

	it('does not know where the refs of a list that is replaced point when another list they point to has no effect', async () => {
		const shops = noun('shops', { type: 'list', identity: 'id', maxItems: 3, fields: [field('id', ID)] })
		const links = noun('links', { type: 'list', maxItems: 3, fields: [field('user', { type: 'ref', list: 'tmp:users' }), field('shop', { type: 'ref', list: 'tmp:shops' })] })
		const kept = { formulas: { kept: { type: { noun: 'links' }, expression: { op: 'collect', list: 'links', as: 'x', where: cmp('neq', of('x', 'user'), { noun: 'wanted' }) } } } }
		const space = await workspace([USERS, shops, links, WANTED, FEATURE, go(['links', 'shops']), effect('tmp:r', { links: { formula: 'kept' } }, kept)])
		expect(await errors(space)).toEqual([])
		expect(await results(space)).toEqual(['effect.result_check_incomplete links'])
	})

	it('leaves out a noun with refs that is deleted', async () => {
		const space = await workspace([...LISTS, FEATURE, go(['users']), effect('tmp:r', { users: removeWanted })])
		await softDelete(space.engine, 'noun', space.ids['tmp:grants']!)
		expect(await results(space)).toEqual([])
		expect(effectResultSubjects(indexWorld(await indexOf(space.engine)), space.ids['tmp:go']!).filter(item => item.linked)).toEqual([])
	})

	const teams = noun('teams', { type: 'list', maxItems: 2, fields: [field('n', SMALL), field('members', { type: 'list', maxItems: 2, optional: true, fields: [field('user', { type: 'ref', list: 'tmp:users' })] })] })

	it('reads refs in lists inside items', async () => {
		const space = await workspace([USERS, teams, WANTED, FEATURE, go(['users']), effect('tmp:r', { users: removeWanted })])
		expect(await results(space)).toEqual(['effect.ref_target_missing teams'])
		expect((await only(space, 'effect.ref_target_missing'))[0]!.message).toContain('teams[0].members[0].user: No item of users')
	})

	it('does not read refs in a list inside items that the effect takes away', async () => {
		const cleared = await workspace([USERS, teams, WANTED, FEATURE, go(['users', 'teams']), effect('tmp:r', { users: removeWanted, teams: { op: 'map', set: { members: absent } } })])
		expect(await results(cleared)).toEqual([])
		expect((await verdicts(cleared, 'teams')).linked).toEqual({ status: 'proved' })
	})

	it('says nothing when the outcome changes the list with the refs without an effect', async () => {
		const text = await workspace([...LISTS, FEATURE, go(['users', 'grants']), effect('tmp:r', { users: removeWanted })])
		// `grants` 操作後是什麼沒有寫成 `effect`（已表達、模型不可驗）。
		expect(await results(text)).toEqual([])
	})

	it('does not know when the outcome changes the other list without an effect, and does not call the rest checked', async () => {
		const rooms = noun('rooms', { type: 'list', identity: 'id', maxItems: 2, fields: [field('id', ID)] })
		const seats = noun('seats', { type: 'list', maxItems: 2, fields: [field('user', { type: 'ref', list: 'tmp:users' }), field('room', { type: 'ref', list: 'tmp:rooms' })] })
		const half = await workspace([USERS, rooms, seats, WANTED, FEATURE, go(['users', 'rooms', 'seats']), effect('tmp:r', { users: removeWanted, seats: edit({ change: { as: 's', set: { user: of('s', 'user'), room: of('s', 'room') } } }) })])
		expect(await results(half)).toEqual(['effect.result_check_incomplete seats'])
		expect((await only(half, 'effect.result_check_incomplete'))[0]!.message).toContain('the outcome also changes rooms, and no effect computes it')
	})
})

describe('lists that belong to one call (3)', () => {
	const go = (params: readonly string[], changes: readonly string[] = ['users']) => operation('go', [outcome('done', changes)], ['wanted', ...params])

	it('does not check the refs of a param after the operation (D518 (3))', async () => {
		const removed = await workspace([USERS, GRANTS, WANTED, FEATURE, go(['grants']), effect('tmp:r', { users: removeWanted })])
		expect(await results(removed)).toEqual([])
	})

	it('checks the refs of a param when the lists are only mapped (D518 (3))', async () => {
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

	it.each<readonly [string, readonly SemanticOperation[], readonly string[]]>([
		['does not check a list that only another operation takes', [operation('import', [outcome('ok', [])], ['grants'])], []],
		['does not check a list that only another operation returns', [operation('list', [outcome('ok', [], { returns: ['grants'] })])], []],
		['checks a list that another operation takes when some operation stores it', [operation('import', [outcome('ok', [])], ['grants']), operation('grant', [outcome('ok', ['grants'])])], ['effect.ref_target_missing grants']],
	])('%s', async (_, others, expected) => {
		expect(await results(await workspace([USERS, GRANTS, WANTED, FEATURE, go([]), effect('tmp:r', { users: removeWanted }), ...others]))).toEqual(expected)
	})
})

describe('a list that only another operation takes, but this operation reads (3)', () => {
	// 只列在 `import` 的參數、沒有操作存下來：`go` 自己讀得到它時有它的值，所以照樣檢查〔推得：D515、D518 (3)、D519〕。
	const count = { op: 'count', list: 'grants' }
	const few = cmp('lte', count, int(2))
	const held = { formulas: { held: { type: { type: 'integer', min: '0', max: '9' }, expression: count } } }
	const HELD = noun('total', { type: 'integer', min: '0', max: '9' }, { definedBy: { formula: 'held' } })
	const base = (params: readonly string[] = []) => [USERS, GRANTS, WANTED, noun('count', SMALL), FEATURE, operation('go', [outcome('done', ['users', 'count']), FULL], ['wanted', ...params]), operation('import', [outcome('ok', [])], ['grants']), effect('tmp:r', { users: removeWanted })]
	const table = (extra: Json = {}) => rule('tmp:t', { anchors: [{ operationId: 'go', kind: 'condition' }], ...extra, decisionTable: { key: 'decides', inputs: ['held'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'a', when: { held: { lte: '2' } }, then: { result: 'done' } }, { key: 'b', when: { held: { gte: '3' } }, then: { result: 'full' } }] } })
	const ways: readonly (readonly [string, readonly SemanticOperation[]])[] = [
		['a condition', [condition('tmp:few', few)]],
		['a permission', [rule('tmp:few', { anchors: [{ operationId: 'go', kind: 'permission', outcome: 'full', predicate: 'few' }], expression: { predicates: { few: { predicate: few } } } })]],
		['an effect', [effect('tmp:q', { count })]],
		['an invariant', [invariant('tmp:few', few)]],
		['a decision table, through a formula', [table({ expression: held })]],
		['a condition, through a noun with a definedBy', [HELD, rule('tmp:h', { expression: held }), condition('tmp:few', cmp('lte', { noun: 'total' }, int(2)))]],
	]

	it.each(ways)('is checked when it is read by %s, and gives the same answer when only the operation is validated', async (_, extra) => {
		const nouns = extra.filter(item => 'kind' in item && item.kind === 'noun')
		const space = await workspace([...nouns, ...base(), ...extra.filter(item => !nouns.includes(item))])
		expect(await errors(space)).toEqual([])
		expect(await results(space)).toEqual(['effect.ref_target_missing grants'])
		expect(await replayed(space, 'effect.ref_target_missing')).toBe('broken')
		const file = `semantic/operations/${space.ids['tmp:go']}.json`
		const full = await validate(space.engine)
		clearFocusedCache()
		expect(await space.engine.withReadLock(() => validateResources(engineSnapshot(space.engine), PRODUCT_WORKSPACE_INDEX, [file]))).toEqual(full.filter(item => item.file === file))
	})

	it('is not checked when it is only a type there', async () => {
		const left = { formulas: { left: { type: { noun: 'written' }, expression: { op: 'collect', list: 'grants', as: 'g', where: cmp('neq', of('g', 'to'), { noun: 'wanted' }) } } } }
		const typed = await workspace([USERS, GRANTS, WANTED, noun('written', { noun: 'grants', loosen: ['level'] }), noun('count', SMALL), FEATURE, operation('go', [outcome('done', ['users', 'grants', 'count'])], ['wanted']), operation('import', [outcome('ok', [])], ['written']), effect('tmp:r', { users: removeWanted, grants: revokeWanted }), effect('tmp:q', { count: { op: 'count', list: { formula: 'left' } } }, left)])
		expect(await errors(typed)).toEqual([])
		expect(await results(typed)).toEqual([])
	})

	it('is not checked when another operation reads it', async () => {
		expect(await results(await workspace([...base(), operation('check', [outcome('ok', []), FULL], ['grants']), condition('tmp:few', few, 'check')]))).toEqual([])
	})

	it('is not checked when it is a param of this operation too', async () => {
		expect(await results(await workspace([...base(['grants']), condition('tmp:few', few)]))).toEqual([])
	})

	const skills = { type: 'set', of: { type: 'ref', list: 'tmp:skills' } }
	const SKILLS = [
		noun('skills', { type: 'list', identity: 'id', fields: [field('id', ID)] }), noun('held', skills), WANTED,
		noun('jobs', { type: 'list', fields: [field('needs', skills), field('level', SMALL)] }),
	]
	const needed = { formulas: { needed: { type: { type: 'set', of: { type: 'ref', list: 'skills' } }, expression: { op: 'unionOver', list: 'jobs', of: { field: 'needs' } } } } }
	const learn = cmp('union', { noun: 'held' }, { formula: 'needed' })

	it('proves refs copied from other refs when the list they point to does not change, without a maxItems', async () => {
		const kept = await workspace([...SKILLS, FEATURE, operation('go', [outcome('done', ['held'])]), effect('tmp:r', { held: learn }, needed)])
		expect(await verdicts(kept, 'held')).toEqual({ fits: { status: 'proved' }, linked: { status: 'proved' } })
		expect(await results(kept)).toEqual([])
	})

	it('finds a copied ref that points to an item the outcome removes', async () => {
		// 同時移除一個技能時，學會的可能就是那一個。
		const lost = await workspace([...SKILLS, FEATURE, operation('go', [outcome('done', ['held', 'skills'])]), effect('tmp:r', { held: learn, skills: edit({ remove: { as: 'x', where: eq(of('x', 'id'), { noun: 'wanted' }) } }) }, needed)])
		expect((await verdicts(lost, 'held')).linked).toMatchObject({ status: 'counterexample' })
		expect(await results(lost)).toEqual(['effect.ref_target_missing held', 'effect.ref_target_missing jobs'])
	})
})

describe('what is not settled, and what is already reported (4)', () => {
	const COUNT = [noun('count', SMALL), noun('more', { ...SMALL, optional: true })]
	const go = operation('go', [outcome('done', ['count']), FULL])

	it('is settled only when neither the values nor the refs are left unchecked for another reason (D529)', async () => {
		const { engine, ids } = await workspace([USERS, GRANTS, WANTED, FEATURE, operation('go', [outcome('done', ['grants'])], ['wanted']), effect('tmp:r', { grants: edit({ add: [{ record: { to: { noun: 'wanted' }, level: int(1) } }] }) })])
		const [few, open] = [{ status: 'incomplete', reason: 'too few', settled: true }, { status: 'incomplete', reason: 'no result' }]
		const said = async (fits: Json, linked: Json) => {
			// 兩件事的結果由測試給，只看合起來怎麼報。
			setClaimExecutor(async job => job.subject.kind === 'effectResult' ? { verdict: fits, cost: 0, linked: { verdict: linked, cost: 0 } } : structuredClone(await claimInSlice(structuredClone(job))))
			clearDerivedIndexCache()
			return (await validate(engine)).filter(item => item.code === 'effect.result_check_incomplete' && item.target === ids['tmp:grants']).map(item => item.sampling)
		}
		try {
			expect(await said(few, few)).toEqual([{ claim: 'effect', settled: true }])
			expect(await said({ status: 'proved' }, few)).toEqual([{ claim: 'effect', settled: true }])
			expect(await said(few, open)).toEqual([{ claim: 'effect' }])
			expect(await said(open, few)).toEqual([{ claim: 'effect' }])
		}
		finally { useSlicedClaims() }
	})

	it('leaves out inputs where two effects disagree', async () => {
		const when = (then: unknown, other: unknown) => ({ op: 'if', condition: cmp('gt', { noun: 'count' }, int(7)), then, else: other })
		// 只有 8、9 時超出範圍，那時兩個 `effect` 也不一致。
		const apart = await workspace([...COUNT, FEATURE, go, effect('tmp:a', { count: when(plus({ noun: 'count' }, int(5)), int(1)) }), effect('tmp:b', { count: when(int(2), int(1)) })])
		expect((await only(apart, 'effect.conflict')).length).toBe(1)
		expect(await results(apart)).toEqual([])
	})

	it('keeps the inputs where two effects agree', async () => {
		// 9 時兩個一致，都超出範圍；0 時不一致。
		const same = await workspace([...COUNT, FEATURE, go, effect('tmp:a', { count: plus({ noun: 'count' }) }), effect('tmp:b', { count: { op: 'if', condition: eq({ noun: 'count' }, int(0)), then: int(3), else: plus({ noun: 'count' }) } })])
		expect((await only(same, 'effect.conflict')).length).toBe(1)
		expect(await results(same)).toEqual(['effect.result_out_of_range count'])
		expect(Object.values((await only(same, 'effect.result_out_of_range'))[0]!.sampling!.inputs!)).toEqual(['9'])
	})

	it('leaves out inputs where an effect has no value', async () => {
		const missing = await workspace([...COUNT, FEATURE, go, effect('tmp:r', { count: { noun: 'more' } })])
		expect((await only(missing, 'effect.value_absent')).length).toBe(1)
		expect(await results(missing)).toEqual([])
	})

	it('leaves out inputs where an effect has no value when that is all of them', async () => {
		const never = await workspace([...COUNT, FEATURE, go, effect('tmp:r', { count: { noun: 'more' } }), condition('tmp:none', not({ op: 'isPresent', args: [{ noun: 'more' }] }))])
		expect((await only(never, 'effect.value_absent')).length).toBe(1)
		expect(await results(never)).toEqual([])
	})

	it('leaves a formula that is outside its own type to the formula', async () => {
		const space = await workspace([USERS, FEATURE, operation('go', [outcome('done', ['users'])]), effect('tmp:r', { users: { formula: 'older' } }, older({ noun: 'users' }))])
		expect((await only(space, 'formula.result_out_of_range')).length).toBe(1)
		expect(await results(space)).toEqual([])
	})

	const outside = (expression: unknown, extra: Json = {}) => ({ formulas: { next: { type: SMALL, expression }, ...extra } })

	it('does not repeat that nothing can be checked when a formula it reads is outside its own type for those inputs', async () => {
		const always = await workspace([...COUNT, FEATURE, go, effect('tmp:r', { count: { formula: 'next' } }, outside(plus({ noun: 'count' }, int(10))))])
		expect((await only(always, 'formula.result_out_of_range')).length).toBe(1)
		expect(await results(always)).toEqual([])
		expect((await verdicts(always, 'count')).fits.status).toBe('skipped')
	})

	it('does not repeat that when another formula reads the one that is outside its type', async () => {
		// 另一個公式讀到它時也一樣。
		const through = await workspace([...COUNT, FEATURE, go, effect('tmp:r', { count: { formula: 'low' } }, outside(plus({ noun: 'count' }, int(10)), { low: { type: SMALL, expression: cmp('sub', { formula: 'next' }, int(10)) } }))])
		expect((await only(through, 'formula.result_out_of_range')).length).toBeGreaterThan(0)
		expect(await results(through)).toEqual([])
	})

	it('does not repeat that when it also reads a noun that may be left out', async () => {
		// 前提沒有讀的名詞，可以不給的也一樣。
		const given = { op: 'if', condition: { op: 'isPresent', args: [{ noun: 'more' }] }, then: { noun: 'more' }, else: int(1) }
		const optional = await workspace([...COUNT, FEATURE, go, effect('tmp:r', { count: { op: 'min', args: [given, { formula: 'next' }] } }, outside(plus({ noun: 'count' }, int(10))))])
		expect((await only(optional, 'formula.result_out_of_range')).length).toBe(1)
		expect(await results(optional)).toEqual([])
	})

	it('does not repeat that when the formula is outside its type only for the inputs that select the outcome', async () => {
		// 選到這個結果的輸入上公式都超出範圍，其他輸入沒有。
		const some = await workspace([...COUNT, FEATURE, go, condition('tmp:top', eq({ noun: 'count' }, int(9))), effect('tmp:r', { count: { formula: 'next' } }, outside(plus({ noun: 'count' })))])
		expect((await only(some, 'formula.result_out_of_range')).length).toBe(1)
		expect(await results(some)).toEqual([])
	})

	it('still says that nothing was checked when the formula is outside its type only for other inputs, or another part has no value', async () => {
		// 選到的是 0：公式在那裡沒有超出範圍，求不出值是因為除以 0；公式在 9 才超出範圍。
		const expression = { formulas: { next: { type: SMALL, expression: plus({ noun: 'count' }) } } }
		const zero = { op: 'div', args: [int(6), { noun: 'count' }], scale: 0, rounding: 'down' }
		const space = await workspace([...COUNT, FEATURE, go, condition('tmp:none', eq({ noun: 'count' }, int(0))), effect('tmp:r', { count: { op: 'min', args: [{ formula: 'next' }, zero] } }, expression)])
		expect((await only(space, 'formula.result_out_of_range')).length).toBe(1)
		expect(await results(space)).toEqual(['effect.result_check_incomplete count'])
	})

	const TEN = { type: SMALL, expression: plus({ noun: 'count' }, int(10)) }
	/** 除以 0，不是超出範圍。寫在公式裡，由公式自己報；直接寫在 `effect` 裡的見下面。 */
	const ZERO = { type: SMALL, expression: { op: 'div', args: [int(6), int(0)], scale: 0, rounding: 'down' } }
	const broken = { formula: 'zero' }
	const either = (then: unknown, other: unknown) => ({ op: 'if', condition: eq({ noun: 'b' }, int(0)), then, else: other })
	it.each<readonly [string, unknown, readonly string[]]>([
		// 有些輸入求不出值是因為除以 0，不是因為超出範圍。
		['not when the other branch divides by zero', either({ formula: 'next' }, broken), ['effect.result_check_incomplete count']],
		['not when the first branch divides by zero', either(broken, { formula: 'next' }), ['effect.result_check_incomplete count']],
		// 兩支都是超出範圍的公式：每一組輸入都已經說明了。
		['when both branches are outside their types', either({ formula: 'next' }, { formula: 'more10' }), []],
	])('leaves it to the formula only when that is why every input has no value: %s', async (_, value, expected) => {
		const formulas = { next: TEN, zero: ZERO, more10: { type: SMALL, expression: plus({ noun: 'b' }, int(10)) } }
		const space = await workspace([...COUNT, noun('b', SMALL), FEATURE, go, effect('tmp:r', { count: value }, { formulas })])
		expect((await only(space, 'formula.result_out_of_range')).length).toBeGreaterThan(0)
		expect(await results(space)).toEqual(expected)
	})

	it('is explained by the division that an effect writes itself, which is reported on its own (D540)', async () => {
		const space = await workspace([...COUNT, FEATURE, go, effect('tmp:r', { count: ZERO.expression })])
		expect((await only(space, 'effect.evaluation_failure')).length).toBe(1)
		expect(await results(space)).toEqual([])
	})

	const age = (value: unknown) => ({ op: 'map', as: 'x', set: { age: value } })
	const isOne = eq({ noun: 'wanted' }, int(1))
	const removing = (value: unknown) => edit({ remove: { as: 'x', where: { op: 'any', args: [isOne, cmp('gt', broken, int(0))] } }, add: [{ record: { id: { noun: 'wanted' }, age: value } }] })
	it.each<readonly [string, unknown, readonly string[]]>([
		['of every item', age({ formula: 'next' }), []],
		['of a new item', edit({ add: [{ record: { id: { noun: 'wanted' }, age: { formula: 'next' } } }] }), []],
		['of an item it changes', edit({ change: { as: 'x', where: cmp('gte', of('x', 'id'), int(1)), set: { age: { formula: 'next' } } } }), []],
		['of an item of the formula that replaces the list', { formula: 'aged' }, []],
		// 移除的條件求不出值時，那些輸入不是公式說明的。
		['but not when the condition to remove has no value for some inputs', removing({ op: 'if', condition: isOne, then: { formula: 'next' }, else: int(1) }), ['effect.result_check_incomplete users']],
		// 每一組輸入的公式都超出範圍時也一樣：修好公式之後，移除的條件還是求不出值。
		['but not when the condition to remove has no value, although the formula is outside its type for every input', removing({ formula: 'next' }), ['effect.result_check_incomplete users']],
		['but not when the other branch has no value', age({ op: 'if', condition: eq(of('x', 'age'), int(0)), then: { formula: 'next' }, else: broken }), ['effect.result_check_incomplete users']],
	])('leaves it to the formula also when the value goes into a field %s', async (name, entry, expected) => {
		const next = { type: SMALL, expression: plus({ noun: 'wanted' }, int(10)) }
		const aged = { type: { noun: 'users' }, expression: { op: 'collect', list: 'users', as: 'x', of: { record: { id: of('x', 'id'), age: { formula: 'next' } } } } }
		const some = condition('tmp:some', { op: 'exists', list: 'users', as: 'u', holds: cmp('gte', of('u', 'id'), int(1)) })
		const space = await workspace([USERS, WANTED, FEATURE, operation('go', [outcome('done', ['users']), FULL]), some, effect('tmp:r', { users: entry }, { formulas: name.includes('replaces') ? { next, zero: ZERO, aged } : { next, zero: ZERO } })])
		expect((await only(space, 'formula.result_out_of_range')).length).toBeGreaterThan(0)
		expect(await results(space)).toEqual(expected)
	})

	it('leaves it to the formula also when a field that only some kinds have is left out', async () => {
		const next = { formulas: { next: { type: SMALL, expression: plus({ noun: 'count' }, int(10)) } } }
		const kinds = { type: 'enum', values: ['A', 'B'] }
		const bill = noun('bill', { type: 'record', fields: [field('kind', kinds), field('n', SMALL), field('price', { ...SMALL, onlyIf: { kind: ['A'] } })] })
		const without = await workspace([noun('count', SMALL), bill, FEATURE, operation('go', [outcome('done', ['bill'])]), effect('tmp:r', { bill: { record: { kind: word('B'), n: { formula: 'next' }, price: absent } } }, next)])
		expect(await errors(without)).toEqual([])
		expect((await only(without, 'formula.result_out_of_range')).length).toBe(1)
		expect(await results(without)).toEqual([])
	})

	it('leaves it to the formula also when the formula gives too many items', async () => {
		// 清單公式超過自己宣告的筆數。
		const none = { formulas: { all: { type: { type: 'list', identity: 'id', maxItems: 0, fields: [{ key: 'id', type: ID }, { key: 'age', type: SMALL }] }, expression: { op: 'collect', list: 'users', as: 'x', of: { record: { id: of('x', 'id'), age: of('x', 'age') } } } } } }
		const some = condition('tmp:some', { op: 'exists', list: 'users', as: 'u', holds: cmp('gte', of('u', 'id'), int(1)) })
		const many = await workspace([USERS, noun('count', SMALL), FEATURE, operation('go', [outcome('done', ['count']), FULL]), some, effect('tmp:r', { count: { op: 'count', list: { formula: 'all' } } }, none)])
		expect(await errors(many)).toEqual([])
		expect((await only(many, 'formula.result_out_of_range')).length).toBe(1)
		expect(await results(many)).toEqual([])
	})

	it('does not name a formula that is outside its type only for other inputs when a value does not fit', async () => {
		// 選到的是 0：公式在 9 才超出範圍；新增的那一筆的年齡放不進型別，由 users 自己報。
		const next = { formulas: { next: { type: SMALL, expression: plus({ noun: 'count' }) } } }
		const change = edit({ remove: { as: 'x', where: eq(of('x', 'id'), { noun: 'wanted' }) }, add: [{ record: { id: { noun: 'wanted' }, age: plus({ formula: 'next' }, int(9)) } }] })
		const space = await workspace([USERS, GRANTS, WANTED, noun('count', SMALL), FEATURE, operation('go', [outcome('done', ['users']), FULL]), condition('tmp:none', eq({ noun: 'count' }, int(0))), effect('tmp:r', { users: change }, next)])
		expect((await only(space, 'formula.result_out_of_range')).length).toBe(1)
		expect(await results(space)).toEqual(['effect.result_out_of_range users'])
		expect((await verdicts(space, 'grants')).linked).toMatchObject({ status: 'skipped', detail: expect.stringContaining('a value that its type does not allow') })
	})

	const rest = { op: 'div', args: [int(6), cmp('sub', int(9), { noun: 'count' })], scale: 0, rounding: 'down' }
	const ends = { op: 'any', args: [eq({ noun: 'count' }, int(9)), eq({ noun: 'count' }, int(0))] }

	it('still says that the check did not finish when it only found no input to check', async () => {
		// 選到的是 0 和 9：0 時公式超出範圍，9 時除以 0。沒有一組檢查得到，也不全是公式造成的。
		const next = { formulas: { next: { type: SMALL, expression: cmp('sub', { noun: 'count' }, int(1)) } } }
		const space = await workspace([...COUNT, FEATURE, go, condition('tmp:ends', ends), effect('tmp:r', { count: { op: 'min', args: [{ formula: 'next' }, rest] } }, next)])
		expect((await only(space, 'formula.result_out_of_range')).length).toBe(1)
		expect(await results(space)).toEqual(['effect.result_check_incomplete count'])
	})

	it('still says that the check did not finish when a value left out explains only some of the inputs', async () => {
		// 0 時讀到沒給的值（另外報了），9 時除以 0：只是抽樣沒有碰到，不能拿 0 的診斷說明 9。
		const missing = { op: 'if', condition: eq({ noun: 'count' }, int(0)), then: { noun: 'more' }, else: int(1) }
		const absentToo = await workspace([...COUNT, FEATURE, go, condition('tmp:ends', all(ends, not({ op: 'isPresent', args: [{ noun: 'more' }] }))), effect('tmp:r', { count: { op: 'min', args: [missing, rest] } })])
		expect((await only(absentToo, 'effect.value_absent')).length).toBe(1)
		expect(await results(absentToo)).toEqual(['effect.result_check_incomplete count'])
	})

	const ratio = condition('tmp:ratio', cmp('gt', { op: 'div', args: [int(6), { noun: 'count' }], scale: 0, rounding: 'down' }, int(0)))

	it('is not settled when whether the outcome is selected has no answer', async () => {
		// 條件在 0 時求不出來；選到結果的 1–6 都放得進去，7–9 不會選到。
		const open = await workspace([...COUNT, FEATURE, go, ratio, effect('tmp:r', { count: { op: 'if', condition: eq({ noun: 'count' }, int(0)), then: int(12), else: plus({ noun: 'count' }) } })])
		expect(await results(open)).toEqual(['effect.result_check_incomplete count'])
		expect(await only(open, 'effect.result_check_incomplete')).toMatchObject([{ level: 'advisory', kind: 'checkIncomplete' }])
	})

	it('is settled when whether the outcome is selected has no answer but every input fits', async () => {
		const settled = await workspace([...COUNT, FEATURE, go, ratio, effect('tmp:r', { count: { op: 'if', condition: cmp('gt', { noun: 'count' }, int(6)), then: { noun: 'count' }, else: plus({ noun: 'count' }) } })])
		expect(await results(settled)).toEqual([])
	})

	it('is settled when every input fits that selects the outcome or has no answer', async () => {
		// `more` 是 0–3 時放不進去，但不會選到；選到的（4–9）和求不出的（沒給）都放得進去。
		const low = all({ op: 'isPresent', args: [{ noun: 'more' }] }, cmp('lte', { noun: 'more' }, int(3)))
		const apart = await workspace([...COUNT, FEATURE, go, condition('tmp:high', cmp('gt', { noun: 'more' }, int(3))), effect('tmp:r', { count: { op: 'if', condition: low, then: int(12), else: int(1) } })])
		expect(await results(apart)).toEqual([])
		expect((await verdicts(apart, 'count')).fits).toEqual({ status: 'proved' })
	})

	// 條件讀到這個操作回傳的名詞：操作前沒有它的值，哪些輸入選到這個結果不知道。
	const shared = [...COUNT, FEATURE, operation('go', [outcome('done', ['count'], { returns: ['more'] }), FULL]), condition('tmp:odd', eq({ noun: 'more' }, int(1))), effect('tmp:a', { count: plus({ noun: 'count' }) })]

	it('does not repeat that nothing can be settled when comparing the effects already says so', async () => {
		const both = await workspace([...shared, effect('tmp:b', { count: plus({ noun: 'count' }) })])
		expect((await only(both, 'effect.conflict_check_incomplete')).length).toBe(1)
		expect(await results(both)).toEqual([])
	})

	it('says that nothing can be settled when no comparison of the effects says so', async () => {
		expect(await results(await workspace(shared))).toEqual(['effect.result_check_incomplete count'])
	})

	it('says nothing when the values only passed sampling (D360)', async () => {
		// 差的平方不會是負的，但是變數相乘證不出來，只抽樣過。
		const wide = { type: 'integer', min: '0', max: '1000' }
		const apart = cmp('sub', { noun: 'a' }, { noun: 'b' })
		const space = await workspace([noun('a', wide), noun('b', wide), noun('square', { type: 'integer', min: '0', max: '1000000' }), FEATURE, operation('go', [outcome('done', ['square'])]), effect('tmp:r', { square: cmp('mul', apart, apart) })])
		expect(await errors(space)).toEqual([])
		expect((await verdicts(space, 'square')).fits.status).toBe('sampled')
		expect(await results(space)).toEqual([])
	})

	it('is not proved when no input that selects the outcome is checked, although every other input is fine', async () => {
		// 沒有使用者時新增的那一筆放得進去，但那時不會選到這個結果；選到時年齡都是 10。兩份清單都移除 `wanted`，所以 ref 本身不會錯。
		const add = [{ record: { id: { noun: 'wanted' }, age: { op: 'if', condition: eq({ op: 'count', list: 'users' }, int(0)), then: int(1), else: plus(int(9)) } } }]
		const space = await workspace([USERS, GRANTS, WANTED, FEATURE, operation('go', [outcome('done', ['users', 'grants']), FULL], ['wanted']), effect('tmp:r', { users: edit({ remove: { as: 'x', where: eq(of('x', 'id'), { noun: 'wanted' }) }, add }), grants: revokeWanted }), condition('tmp:some', cmp('gt', { op: 'count', list: 'users' }, int(0)))])
		// `users` 的矛盾已經說明為什麼沒有輸入檢查得到，`grants` 不另外報，但也不說證明了。
		expect(await results(space)).toEqual(['effect.result_out_of_range users'])
		expect((await verdicts(space, 'grants')).linked).toMatchObject({ status: 'skipped', detail: expect.stringContaining('the effects give users a value that its type does not allow') })
	})

	it('does not ask for more when every input fits and only the condition does not compile', async () => {
		const space = await workspace([...COUNT, FEATURE, go, effect('tmp:r', { count: int(1) }), condition('tmp:wrong', eq({ noun: 'count' }, { literal: { type: 'boolean', value: true } }))])
		expect((await errors(space)).length).toBeGreaterThan(0)
		expect(await results(space)).toEqual([])
	})

	it('says nothing more about an effect that is refused', async () => {
		const wrong = await workspace([...COUNT, USERS, FEATURE, operation('go', [outcome('done', ['count', 'users'])]), effect('tmp:r', { count: { literal: { type: 'boolean', value: true } } }), effect('tmp:a', { users: { formula: 'every' } }, { formulas: { every: { type: { noun: 'users' }, expression: { op: 'collect', list: 'users' } } } }), effect('tmp:b', { users: { op: 'map', set: { age: int(1) } } })])
		expect((await errors(wrong)).map(item => item.split(' ')[0])).toEqual(expect.arrayContaining(['effect.replace_and_edit', 'expression.composition_invalid']))
		expect(await results(wrong)).toEqual([])
	})

	it('says nothing more about an effect that does not compile', async () => {
		const guarded = await workspace([...COUNT, FEATURE, go, condition('tmp:low', cmp('lt', { noun: 'count' }, int(5))), effect('tmp:r', { count: { literal: { type: 'boolean', value: true } } })])
		expect((await errors(guarded)).length).toBeGreaterThan(0)
		expect(await results(guarded)).toEqual([])
	})
})

describe('a noun that only gives its type to others (6)', () => {
	// `members` 只用來定義 `team` 的一個欄位：不問它的 ref，改問 `team`〔共識：D520〕。
	const MEMBERS = noun('members', { type: 'list', maxItems: 2, fields: [field('user', { type: 'ref', list: 'tmp:users' })] })
	const TEAM = noun('team', { type: 'record', fields: [field('size', SMALL), field('people', { noun: 'members' })] })
	const base = [USERS, MEMBERS, TEAM, WANTED, FEATURE, operation('go', [outcome('done', ['users'])], ['wanted']), effect('tmp:r', { users: removeWanted })]
	const size = { op: 'count', list: 'members' }
	const held = { type: { type: 'integer', min: '0', max: '9' }, expression: size }
	const scenario = (examples: Json, demonstrates = 'tmp:e'): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '例子', given: ['成員'], when: ['看'], then: ['看到'], demonstrates: [demonstrates], examples } } as unknown as SemanticOperation)
	const TWO = rule('tmp:e', { expression: { formulas: { two: { type: SMALL, expression: int(2) } } } })
	const EXAMPLE = [TWO, scenario({ inputs: ['members'], expects: ['two'], rows: [{ source: 'requirement', values: { members: [] }, expect: { two: '2' } }] })]
	const fixture = async (space: Space, key: string, value: unknown) => (await space.engine.collection('fixture').create({ name: '範例', noun: space.ids[`tmp:${key}`]!, value } as never)).id

	/** 整份驗證的結果；只驗證操作時要一樣。 */
	async function both(space: Space): Promise<readonly string[]> {
		const full = await validate(space.engine)
		const file = `semantic/operations/${space.ids['tmp:go']}.json`
		clearFocusedCache()
		expect(await space.engine.withReadLock(() => validateResources(engineSnapshot(space.engine), PRODUCT_WORKSPACE_INDEX, [file]))).toEqual(full.filter(item => item.file === file))
		return results(space)
	}

	it('does not ask about its refs, but about those of the noun with its type', async () => {
		expect(await both(await workspace(base))).toEqual(['effect.ref_target_missing team'])
	})

	// 公式沿用它的型別也只是型別。
	const typed = rule('tmp:e', { expression: { formulas: { same: { type: { noun: 'members' }, expression: { op: 'collect', list: 'users', as: 'u', of: { record: { user: of('u', 'id') } } } } } } })

	it.each<readonly [string, readonly SemanticOperation[], readonly string[]]>([
		['and a noun', [...base, typed], ['effect.ref_target_missing team']],
		['only', [...base.filter(item => item !== TEAM), typed], []],
	])('does not ask about its refs when it gives its type to a formula %s', async (_, operations, expected) => {
		expect(await both(await workspace(operations))).toEqual(expected)
	})

	it('asks about a noun that nothing uses, not even its type', async () => {
		expect(await both(await workspace(base.filter(item => item !== TEAM)))).toEqual(['effect.ref_target_missing members'])
	})

	it.each<readonly [string, readonly SemanticOperation[]]>([
		['an operation changes it', [operation('join', [outcome('ok', ['members'])])]],
		['a Predicate', [rule('tmp:e', { expression: { predicates: { few: { predicate: cmp('lte', size, int(1)) } } } })]],
		['a formula', [rule('tmp:e', { expression: { formulas: { held } } })]],
		['a property', [rule('tmp:e', { expression: { properties: { p: { holds: cmp('gte', size, int(0)) } } } })]],
		['an effect of another operation', [noun('count', SMALL), operation('sum', [outcome('ok', ['count'])]), effect('tmp:e', { count: size }, {}, 'sum', 'ok')]],
		['a column of an examples table', EXAMPLE],
		['a ref of another noun', [noun('notes', { type: 'list', fields: [field('about', { type: 'ref', list: 'tmp:named' })] })]],
	])('asks about its refs when its value is used by %s', async (name, extra) => {
		const nouns = extra.filter(item => 'kind' in item && item.kind === 'noun')
		// 有識別欄位的名詞才能被 ref 指到。
		const NAMED = noun('named', { type: 'list', identity: 'no', maxItems: 2, fields: [field('no', ID), field('user', { type: 'ref', list: 'tmp:users' })] })
		const pointed = name.startsWith('a ref')
		const kinds = pointed ? [USERS, NAMED, noun('team', { type: 'record', fields: [field('people', { noun: 'named' })] })] : base.slice(0, 3)
		const found = await both(await workspace([...kinds, ...nouns, ...base.slice(3), ...extra.filter(item => !nouns.includes(item))]))
		expect(found).toEqual([`effect.ref_target_missing ${pointed ? 'named' : 'members'}`, 'effect.ref_target_missing team'])
	})

	// `staff` 有指到自己的 ref：沿用它的型別的地方，那個 ref 指到的還是 `staff` 的一筆。
	const STAFF = noun('staff', { type: 'list', identity: 'no', maxItems: 2, fields: [field('no', ID), field('boss', { type: 'ref', list: 'tmp:staff', optional: true }), field('user', { type: 'ref', list: 'tmp:users' })] })
	const DRAFTS = noun('drafts', { noun: 'staff', loosen: ['user'] })
	const CREW = noun('crew', { type: 'record', fields: [field('people', { noun: 'staff' })] })
	const same = rule('tmp:e', { expression: { formulas: { same: { type: { noun: 'staff' }, expression: { op: 'collect', list: 'users', as: 'u', of: { record: { no: of('u', 'id'), user: of('u', 'id') } } } } } } })
	it.each<readonly [string, readonly SemanticOperation[], readonly string[], readonly SemanticOperation[], readonly string[]]>([
		['a param with its type', [DRAFTS], ['wanted', 'drafts'], [], []],
		['a field with its type', [CREW], ['wanted'], [], ['effect.ref_target_missing crew']],
		['a formula with its type', [], ['wanted'], [same], []],
	])('asks about the refs of a list that points to itself when %s keeps that ref', async (_, nouns, params, rules, others) => {
		const found = await both(await workspace([USERS, STAFF, ...nouns, WANTED, FEATURE, operation('go', [outcome('done', ['users'])], params), effect('tmp:r', { users: removeWanted }), ...rules]))
		expect(found).toEqual([...others, 'effect.ref_target_missing staff'])
	})

	it('asks about its refs when there is example data of it, until that is deleted', async () => {
		const space = await workspace(base)
		const id = await fixture(space, 'members', [])
		expect(await both(space)).toEqual(['effect.ref_target_missing members', 'effect.ref_target_missing team'])
		const created = (await space.engine.collection('fixture').read(id))!
		expect((await space.engine.collection('fixture').delete({ id, expectedRevision: created.revision })).ok).toBe(true)
		expect(await both(space)).toEqual(['effect.ref_target_missing team'])
	})

	const G: SemanticOperation = { op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: 'G', summary: 'S' } }
	it.each<readonly [string, readonly SemanticOperation[], 'feature' | 'scenario' | 'operation' | 'noun', string, string]>([
		['a use in a Rule of a deleted Feature', [G, rule('tmp:e', { parent: 'tmp:g', expression: { formulas: { held } } })], 'feature', 'g', 'team'],
		['a use in a deleted Scenario', EXAMPLE, 'scenario', 's', 'team'],
		['a use in a deleted operation', [operation('join', [outcome('ok', ['members'])])], 'operation', 'join', 'team'],
		// 沿用它的名詞刪除之後，它不再是只當型別用的。
		['a deleted noun with its type', [], 'noun', 'team', 'members'],
	])('does not count %s', async (_, extra, kind, key, left) => {
		const space = await workspace([...base, ...extra])
		await softDelete(space.engine, kind, space.ids[`tmp:${key}`]!)
		expect(await both(space)).toEqual([`effect.ref_target_missing ${left}`])
	})

	const level = noun('level', SMALL)
	const sized = noun('sized', { type: 'record', fields: [field('level', { noun: 'level' })] })
	const table = rule('tmp:e', { decisionTable: { key: 'decides', inputs: ['level'], outputs: [{ key: 'big', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'a', when: { level: { lte: '2' } }, then: { big: false } }, { key: 'b', when: { level: { gte: '3' } }, then: { big: true } }] } })
	const other = noun('other', SMALL)
	const door: SemanticOperation = { op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf({ subject: { title: '門', summary: '門的狀態。' }, model: { kind: 'fsm', id: 'door', initial: 'open', states: { open: { on: { shut: 'closed' } }, closed: {} } }, events: {} }) }
	const invariantOf = rule('tmp:e', { anchors: [{ lifecycleId: 'tmp:door', state: 'open', kind: 'invariant', predicate: 'low', assume: cmp('lte', { noun: 'level' }, int(3)) }], expression: { predicates: { low: { predicate: cmp('lte', { noun: 'other' }, int(9)) } } } })
	it.each<readonly [string, readonly SemanticOperation[], boolean]>([
		['nothing', [], true],
		['params', [operation('ask', [outcome('ok', [])], ['level'])], false],
		['returns', [operation('ask', [outcome('ok', [], { returns: ['level'] })])], false],
		['choices', [operation('ask', [outcome('ok', [], { choices: [{ noun: 'level' }] })])], false],
		['a column of a decision table', [table], false],
		['the assume of an anchor', [other, door, invariantOf], false],
		['changes', [operation('set', [outcome('ok', ['level'])])], false],
	])('counts %s as a use, also for a noun without refs', async (_, extra, typeOnly) => {
		const space = await workspace([level, sized, ...extra.filter(item => 'kind' in item && item.kind === 'noun'), FEATURE, ...extra.filter(item => !('kind' in item && item.kind === 'noun'))])
		expect([...typeOnlyNouns(indexWorld(await indexOf(space.engine)))]).toEqual(typeOnly ? [space.ids['tmp:level']] : [])
	})
})

describe('the same answer everywhere (5)', () => {
	const go = operation('go', [outcome('done', ['users'])], ['wanted'])
	// `team` 經由另一個名詞的型別指到 `users`，那個名詞只當型別用（D520）；`import` 的參數不算。
	const MEMBERS = noun('members', { type: 'list', maxItems: 2, fields: [field('user', { type: 'ref', list: 'tmp:users' })] })
	const TEAM = noun('team', { type: 'record', fields: [field('size', SMALL), field('people', { noun: 'members' })] })
	const operations = [USERS, GRANTS, MEMBERS, TEAM, WANTED, FEATURE, go, operation('import', [outcome('ok', [])], ['grants']), effect('tmp:r', { users: removeWanted }), invariant('tmp:few', cmp('lte', { op: 'count', list: 'users' }, int(2)))]

	it('is the same when only the operation is validated', async () => {
		const { engine, ids } = await workspace(operations)
		const full = await validate(engine)
		expect(full.filter(isResult).map(item => item.target).sort()).toEqual([ids['tmp:team']])
		const file = `semantic/operations/${ids['tmp:go']}.json`
		clearFocusedCache()
		expect(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))).toEqual(full.filter(item => item.file === file))
	})

	it('is the same in the slice of the claim', async () => {
		const { engine, ids } = await workspace(operations)
		const index = await indexOf(engine)
		const world = indexWorld(index)
		for (const { noun: id, outcome: at } of effectResultSubjects(world, ids['tmp:go']!)) {
			const { job, labels } = claimJob(world, { kind: 'effectResult', operation: ids['tmp:go']!, outcome: at, noun: id })
			const alone = await claimInSlice(structuredClone(job))
			expect(labels.revert(alone)).toEqual(await checkEffectResult(world, effectResultSubject(world, ids['tmp:go']!, at, id)!, indexLifecycleResolver(index)))
		}
	})

	it('is the same when a noun on the way to the last one is written with the operation', async () => {
		// `team` → `members` → `users`：`members` 和操作一起寫時，也要從它再往回找到 `team`。
		const { engine, ids } = await workspace(operations)
		const full = await validate(engine)
		const files = [`semantic/operations/${ids['tmp:go']}.json`, `semantic/nouns/${ids['tmp:members']}.json`]
		clearFocusedCache()
		const found = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, files))
		expect(found.filter(isResult).map(item => item.target).sort()).toEqual([ids['tmp:team']])
		expect(found).toEqual(full.filter(item => item.file !== undefined && files.includes(item.file)))
	})

	it('is new when the other content does not ask about the refs of that noun', async () => {
		const lists = [USERS, GRANTS, WANTED, FEATURE]
		const { engine } = await workspace([...lists, operation('go', [outcome('done', ['users', 'grants'])], ['wanted']), effect('tmp:q', { grants: { op: 'map', set: { level: int(1) } } })])
		const base = await indexOf(engine)
		await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: base.resources.find(item => item.kind === 'feature')!.id, statement: '移除。', anchors: [{ operationId: 'go', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { users: removeWanted } }] } } } as unknown as SemanticOperation])
		const found = (await validate(engine)).filter(item => item.code === 'effect.ref_target_missing')
		expect(found.length).toBe(1)
		// 只看值的那個主張在兩邊都有；ref 的沒有，所以是新的，不是不知道。
		expect(await replayedOn(base, await indexOf(engine), found, claimGate('wait'))).toEqual(['new'])
	})

	it('is left out before the other claims when there are more claims than the limit', async () => {
		const { engine } = await workspace(operations)
		const world = indexWorld(await indexOf(engine))
		const kinds = claimsIn(world).map(item => item.subject.kind)
		const others = kinds.filter(kind => kind !== 'effectResult').length
		expect(kinds.slice(others)).toEqual(kinds.slice(others).map(() => 'effectResult'))
		expect(kinds.length - others).toBe(1)
		setCheckLimits({ ...CHECK_LIMITS_DEFAULT, claims: others })
		clearDerivedIndexCache()
		const left = (await validateDerivedIndex(await indexOf(engine))).filter(item => item.sampling?.budgetExhausted === true)
		expect(left.map(item => item.code)).toEqual(['effect.result_check_incomplete'])
	})

	it('counts for the handoff of an operation that was only expanded, and binds a waiver to the noun with the ref', async () => {
		const { engine, ids } = await workspace([...operations, { op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: 'G', summary: 'S' } }, { op: 'create', kind: 'rule', alias: 'tmp:other', data: { parent: 'tmp:g', statement: '另一條', anchors: [{ operationId: 'go', kind: 'invariant', outcome: 'done', predicate: 'none' }], expression: { predicates: { none: { predicate: cmp('gte', { op: 'count', list: 'users' }, int(0)) } } } } } as unknown as SemanticOperation])
		const index = await indexOf(engine)
		const positions = expandedDefinitionPositions(expandHandoffScope(index, ids['tmp:g']!))
		expect(positions.get(ids['tmp:go']!)).toEqual([{ path: '/outcomes', codes: ['effect.conflict', 'effect.result_out_of_range', 'effect.ref_target_missing', 'operation.choice_impossible', 'claim.out_of_range_reached'] }])
		expect(contradictionScope(index).of(ids['tmp:go']!, '/outcomes/0')!.map(unit => unit.node)).toEqual(expect.arrayContaining([ids['tmp:team'], ids['tmp:users']]))
		const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:g']!, gitCommit: 'commit-1', threads: async () => [] })
		expect(context.readiness.blocking.filter(item => item.finding.code === 'effect.ref_target_missing').map(item => [item.kind, item.finding.node, item.finding.path])).toEqual([['knownContradiction', ids['tmp:go'], '/outcomes/0']])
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
