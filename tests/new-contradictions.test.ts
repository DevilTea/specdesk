import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { clearDerivedIndexCache, type DerivedIndex, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { checkMergeIndexes, sameClaim, type MergeValidation } from '../src/platform/derived-index/merge-check'
import { preExistingIn, replayedOn } from '../src/platform/derived-index/new-contradictions'
import { validateDerivedIndex, validateWith } from '../src/platform/derived-index/validate'
import type { JsonObject } from '../src/domain/validation'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimGate, claimsIn } from '../src/platform/semantic/claim-plan'
import { claimsSettled, requestClaims } from '../src/platform/semantic/claim-runner'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { lifecycleCompiledName } from '../src/platform/semantic/lifecycle-elements'
import { replayClaim } from '../src/platform/semantic/replay'
import { holdClaims, reads } from './support/claims'
import { expressionWorkspace, indexOf, revisionOf, stored, useSlicedClaims, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'
import { softDelete } from './support/semantic'

// 驗收依據（D472、D499、D505；research/logic-extension.md §1.5、state-model.md §5.4）：
// - 結果上的反例拿到目標分支重放：那裡也不成立就是本來就有的，不擋；那裡成立，或沒有這個主張，就是新造成的。重放不出來（輸入在那裡不合法、讀到別的名詞）時看目標分支自己查的
//   結果：查完了、沒有這個矛盾，就是新的；沒有查完就分不出來，不擋 merge（state-model.md §5.4、D483 (3)）。
// - 名詞、欄位和 enum 的值照 ID 對，改 `key` 不影響；目標分支沒有的欄位拿掉。決策表的輸出用目標分支的表決定的值。
// - 抽樣找到的反例和證明找到的一樣，新造成的擋 merge；例子表的規則不變。
// - `preExisting` 和 merge 一致；重放還沒算完時是還沒有結果，不說是新的。

const cleanup: string[] = []
afterEach(async () => {
	useSlicedClaims()
	setCheckLimits(undefined)
	clearDerivedIndexCache()
	for (const path of cleanup.splice(0)) await rm(path, { recursive: true, force: true })
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- 測試直接改存檔的 JSON。
type Data = Record<string, any>
type Engine = Awaited<ReturnType<typeof expressionWorkspace>>['engine']
const int = (value: string) => ({ literal: { type: 'integer', value } })
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const COUNT = { noun: 'count' }
const TOTAL = { noun: 'total' }
const noun = (key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type } })
const rule = (alias: string, data: Data): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: alias, ...data } })
const range = (max: string, min = '0') => ({ type: 'integer', min, max })
const formula = (max: string, expression: unknown) => ({ expression: { formulas: { next: { type: range(max), expression } } } })
const BASE: readonly SemanticOperation[] = [
	noun('count', range('9')),
	noun('total', range('9')),
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
]
const ADD: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:add', data: { key: 'add', title: '加', outcomes: [{ key: 'done', code: 'DONE', title: '好了', kind: 'success', changes: ['count', 'total'] }] } }
const effect = (alias: string, set: Data) => rule(alias, { anchors: [{ operationId: 'add', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set }] } })

type Change = Readonly<{ kind: 'rule' | 'noun' | 'operation' | 'lifecycle'; alias: string; data: (data: Data, ids: Readonly<Record<string, string>>) => Data }>
type Sides = Readonly<{ base: DerivedIndex; result: DerivedIndex; ids: Readonly<Record<string, string>>; engine: Engine }>

/** 改公式、Predicate 或性質的內容；照 `key` 寫回去，ID 才會是原來的（批次寫入照 `key` 對）。 */
const edited = (section: 'formulas' | 'predicates' | 'properties', edit: (item: Data) => Data) => (data: Data): Data => ({ ...data, expression: { ...data.expression, [section]: Object.fromEntries(Object.values(data.expression[section] as Data).map((item: Data) => {
	const { key, ...rest } = edit(item)
	return [key as string, rest]
})) } })

/** 目標分支和 merge 的結果：同一份 Workspace 改之前和改之後。 */
async function sides(operations: readonly SemanticOperation[], changes: readonly Change[], extra: readonly SemanticOperation[] = []): Promise<Sides> {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases: ids } = await write(engine, [...BASE, ...operations])
	const base = await indexOf(engine)
	for (const change of changes) {
		const id = ids[change.alias]!
		const data = structuredClone(await stored(engine, change.kind, id)) as Data
		await write(engine, [{ op: 'update', id, data: change.data(data, ids) as JsonObject }], { [id]: await revisionOf(engine, change.kind, id) })
	}
	const more = extra.length === 0 ? {} : (await write(engine, extra.map(item => ({ ...item, data: { ...(item as { data: Data }).data, parent: ids['tmp:f']! } }) as SemanticOperation))).aliases
	clearDerivedIndexCache()
	return { base, result: await indexOf(engine), ids: { ...ids, ...more }, engine }
}

const contradictions = async (index: DerivedIndex) => (await validateDerivedIndex(index)).filter(item => item.kind === 'knownContradiction')
/** 結果上帶輸入的已知矛盾，各自在目標分支上重放的結果。 */
async function origins({ base, result }: Pick<Sides, 'base' | 'result'>) {
	const found = (await contradictions(result)).filter(item => item.sampling?.inputs !== undefined)
	const said = await replayedOn(base, result, found, claimGate('wait'))
	return found.map((item, position) => [item.code, said[position]])
}

/** 算到沒有還在等的為止的 merge 檢查。 */
async function merged(indexes: Pick<Sides, 'base' | 'result'>): Promise<MergeValidation> {
	for (let round = 0; round < 6; round++) {
		const checked = await checkMergeIndexes(indexes)
		if (checked.open.length === 0) return checked
		await claimsSettled(await requestClaims(`merge-${round}`, checked.open), new Promise(() => {}))
	}
	throw new Error('the merge check never settled')
}

const plus = (value: string) => op('add', COUNT, int(value))

describe('a counterexample replayed on the target branch (D505)', () => {
	it('was there before when the same inputs break the same formula there, and is new when they do not', async () => {
		// 寫法不同、意思相同：一樣超出範圍。
		expect(await origins(await sides([rule('tmp:r', formula('8', plus('1')))], [{ kind: 'rule', alias: 'tmp:r', data: edited('formulas', item => ({ ...item, expression: { op: 'add', args: [...item.expression.args].reverse() } })) }]))).toEqual([['formula.result_out_of_range', 'before']])
		expect(await origins(await sides([rule('tmp:r', formula('10', plus('1')))], [{ kind: 'rule', alias: 'tmp:r', data: edited('formulas', item => ({ ...item, type: range('8') })) }]))).toEqual([['formula.result_out_of_range', 'new']])
	})

	it('is new when the target branch does not have the claim, and cannot be replayed when the inputs are not allowed there', async () => {
		expect(await origins(await sides([], [], [rule('tmp:r', { expression: { formulas: { next: { type: range('8'), expression: plus('1') } } } })]))).toEqual([['formula.result_out_of_range', 'new']])
		// 目標分支的數量最多 9，加一還在範圍內；放寬之後才有超出的輸入，在那裡不合法。
		expect(await origins(await sides([rule('tmp:r', formula('10', plus('1')))], [{ kind: 'noun', alias: 'tmp:count', data: data => ({ ...data, type: { ...data.type, max: '20' } }) }]))).toEqual([['formula.result_out_of_range', 'unknown']])
	})

	it('compares the formula that is out of range, not only the one that was asked', async () => {
		// `asked` 用到的 `inner` 超出範圍；在目標分支上超出的是 `asked` 自己。
		const both = (inner: string, asked: string) => ({ expression: { formulas: { inner: { type: range(inner), expression: plus('1') }, asked: { type: range(asked), expression: op('add', { formula: 'inner' }, int('0')) } } } })
		const swap = (inner: string, asked: string): Change => ({ kind: 'rule', alias: 'tmp:r', data: edited('formulas', item => ({ ...item, type: range(item.key === 'inner' ? inner : asked) })) })
		const { base, result, ids } = await sides([rule('tmp:r', both('20', '8'))], [swap('8', '20')])
		const said = await origins({ base, result })
		expect(said.length).toBeGreaterThan(0)
		expect(new Set(said.map(item => item[1]))).toEqual(new Set(['new']))
		// 同一組輸入算 `asked`：結果上超出的是 `inner`，目標分支上是 `asked`。
		const id = (key: string) => indexWorld(base).definitionsOf(ids['tmp:r']!).find(item => item.element.key === key)!.id
		const count = { [lifecycleCompiledName(ids['tmp:count']!)]: '9' }
		const replayed = (index: DerivedIndex, owner: string) => replayClaim(indexWorld(index), { kind: 'replay', of: { kind: 'definition', id: id('asked'), owner: id(owner) }, inputs: count }, () => indexLifecycleResolver(index))
		expect([await replayed(result, 'inner'), await replayed(base, 'inner'), await replayed(base, 'asked')]).toEqual(['broken', 'holds', 'broken'])
	})

	it('follows nouns, fields and enum values by ID when their keys change, and leaves out fields the target branch does not have', async () => {
		const items = noun('items', { type: 'list', maxItems: 3, fields: [
			{ key: 'price', title: '單價', type: range('9') },
			{ key: 'kind', title: '種類', type: { type: 'enum', values: [{ value: 'big', title: '大' }, { value: 'small', title: '小' }] } },
		] })
		const sum = rule('tmp:r', formula('8', { op: 'sum', list: 'items', of: { op: 'if', condition: op('eq', { field: 'kind' }, { literal: { type: 'enum', value: 'big' } }), then: { field: 'price' }, else: int('0') } }))
		const renamed: Change = { kind: 'noun', alias: 'tmp:items', data: data => ({ ...data, key: 'lines', type: { ...data.type, fields: [
			{ ...data.type.fields[0], key: 'cost' },
			{ ...data.type.fields[1], key: 'size', type: { ...data.type.fields[1].type, values: data.type.fields[1].type.values.map((value: Data) => value.value === 'big' ? { ...value, value: 'huge' } : value) } },
			{ key: 'note', title: '備註', type: range('3') },
		] } }) }
		expect(await origins(await sides([items, sum], [renamed]))).toEqual([['formula.result_out_of_range', 'before']])
	})

	it('replays a property and an anchor with an assumption', async () => {
		const property = (alias: string, limit: string) => rule(alias, { expression: { properties: { small: { holds: op('lte', COUNT, int(limit)) } } } })
		const limitOf = (limit: string): Change => ({ kind: 'rule', alias: 'tmp:p', data: edited('properties', item => ({ ...item, holds: op('lte', item.holds.args[0], int(limit)) })) })
		expect(await origins(await sides([property('tmp:p', '7')], [limitOf('8')]))).toEqual([['property.counterexample', 'before']])
		expect(await origins(await sides([property('tmp:p', '9')], [limitOf('8')]))).toEqual([['property.counterexample', 'new']])

		const lamp: SemanticOperation = { op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never) }
		const lit = (limit: string) => rule('tmp:lit', { anchors: [{ lifecycleId: 'tmp:lamp', state: 'on', kind: 'invariant', predicate: 'few', assume: op('gte', COUNT, int('5')) }], expression: { predicates: { few: { predicate: op('lte', COUNT, int(limit)) } } } })
		const few = (limit: string): Change => ({ kind: 'rule', alias: 'tmp:lit', data: edited('predicates', item => ({ ...item, predicate: op('lte', item.predicate.args[0], int(limit)) })) })
		expect(await origins(await sides([lamp, lit('7')], [few('8')]))).toEqual([['anchor.assume_counterexample', 'before']])
		expect(await origins(await sides([lamp, lit('9')], [few('8')]))).toEqual([['anchor.assume_counterexample', 'new']])
	})

	it('replays what an operation concludes: effects that disagree and an invariant they break', async () => {
		const setTo = (alias: string, value: string): Change => ({ kind: 'rule', alias, data: data => ({ ...data, expression: { effects: data.expression.effects.map((item: Data) => ({ ...item, set: Object.fromEntries(Object.keys(item.set as Data).map(id => [id, int(value)])) })) } }) })
		const pair = (one: string, two: string) => [ADD, effect('tmp:one', { count: int(one) }), effect('tmp:two', { count: int(two) })]
		expect(await origins(await sides(pair('1', '2'), [setTo('tmp:two', '3')]))).toEqual([['effect.conflict', 'before']])
		expect(await origins(await sides(pair('1', '1'), [setTo('tmp:two', '3')]))).toEqual([['effect.conflict', 'new']])

		const five = rule('tmp:inv', { anchors: [{ operationId: 'add', kind: 'invariant', outcome: 'done', predicate: 'five' }], expression: { predicates: { five: { predicate: op('lte', TOTAL, int('5')) } } } })
		expect(await origins(await sides([ADD, effect('tmp:set', { total: int('7') }), five], [setTo('tmp:set', '8')]))).toEqual([['anchor.effect_breaks_invariant', 'before']])
		expect(await origins(await sides([ADD, effect('tmp:set', { total: int('4') }), five], [setTo('tmp:set', '8')]))).toEqual([['anchor.effect_breaks_invariant', 'new']])
	})

	it('is new when the state in the counterexample cannot be reached on the target branch', async () => {
		const model = (stuck: boolean) => keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: stuck ? 'off' : 'on' } }, on: { on: { turnOff: 'off' } } } } } as never)
		const lit = { op: 'if', condition: { state: { lifecycleId: 'tmp:lamp' }, in: ['on'] }, then: int('2'), else: int('1') }
		const both = await sides([{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: model(false) }, ADD, effect('tmp:one', { count: int('1') }), effect('tmp:two', { count: lit })], [{ kind: 'lifecycle', alias: 'tmp:lamp', data: () => model(true) }])
		// 改之後 on 走不到：那一份沒有矛盾。拿改之前的反例到改之後的內容上重放。
		expect(await contradictions(both.result)).toEqual([])
		expect(await origins({ base: both.result, result: both.base })).toEqual([['effect.conflict', 'new']])
		expect(await origins({ base: both.base, result: both.base })).toEqual([['effect.conflict', 'before']])
	})

	it('is new when the states in the counterexample are each reachable on the target branch, but not together (D355)', async () => {
		const pair = (together: boolean) => keyViewOf({ subject: { title: '一對', summary: '兩個' }, model: { kind: 'composition', id: 'both', defs: {
			side: { kind: 'fsm', id: 'side', initial: 'off', states: { off: { on: { go: 'on' } }, on: { on: { back: 'off' } } } },
		}, members: { left: 'side', right: 'side' }, events: together
			? { go: [{ member: 'left', event: 'go' }, { member: 'right', event: 'go' }], back: [{ member: 'left', event: 'back' }, { member: 'right', event: 'back' }] }
			: { goLeft: [{ member: 'left', event: 'go' }], goRight: [{ member: 'right', event: 'go' }], back: [{ member: 'left', event: 'back' }, { member: 'right', event: 'back' }] } } } as never)
		const at = (member: string, value: string) => ({ state: { lifecycleId: 'tmp:pair', member: [member] }, in: [value] })
		const only = { op: 'if', condition: { op: 'all', args: [at('left', 'on'), at('right', 'off')] }, then: int('2'), else: int('1') }
		const both = await sides([{ op: 'create', kind: 'lifecycle', alias: 'tmp:pair', data: pair(false) }, ADD, effect('tmp:one', { count: int('1') }), effect('tmp:two', { count: only })], [{ kind: 'lifecycle', alias: 'tmp:pair', data: () => pair(true) }])
		expect(await contradictions(both.result)).toEqual([])
		expect(await origins({ base: both.result, result: both.base })).toEqual([['effect.conflict', 'new']])
		expect(await origins({ base: both.base, result: both.base })).toEqual([['effect.conflict', 'before']])
	})

	it('cannot be replayed when the reachable states of the target branch cannot be listed', async () => {
		const states = Array.from({ length: 8 }, (_, at) => `s${at}`)
		const step = { kind: 'fsm', id: 'step', initial: 's0', states: Object.fromEntries(states.map((state, at) => [state, { on: { go: states[(at + 1) % 8] } }])) }
		const model = (names: readonly string[]) => keyViewOf({ subject: { title: '步驟', summary: '各走各的' }, model: { kind: 'composition', id: 'steps', defs: { step }, members: Object.fromEntries(names.map(name => [name, 'step'])), events: Object.fromEntries(names.map(name => [`go${name.toUpperCase()}`, [{ member: name, event: 'go' }]])) } } as never)
		const at = { op: 'if', condition: { state: { lifecycleId: 'tmp:steps', member: ['a'] }, in: ['s1'] }, then: int('2'), else: int('1') }
		const both = await sides([{ op: 'create', kind: 'lifecycle', alias: 'tmp:steps', data: model(['a', 'b', 'c']) }, ADD, effect('tmp:one', { count: int('1') }), effect('tmp:two', { count: at })], [{ kind: 'lifecycle', alias: 'tmp:steps', data: () => model(['a']) }])
		setCheckLimits({ lifecycleWork: 10_000, proofCases: 4096, claims: 5000 })
		expect(await origins(both)).toEqual([['effect.conflict', 'unknown']])
		expect((await merged(both)).contradictions).toEqual([])
	})

	it('is new when the Rule is deleted on the target branch', async () => {
		const both = await sides([rule('tmp:r', formula('8', plus('1')))], [])
		await softDelete(both.engine, 'rule', both.ids['tmp:r']!)
		clearDerivedIndexCache()
		expect(await origins({ base: await indexOf(both.engine), result: both.base })).toEqual([['formula.result_out_of_range', 'new']])
	})

	it('uses what the target branch decides for a decision table output, not the output in the counterexample', async () => {
		// `effect` 只在表的輸出是 true 時不一致；反例裡的輸出是結果的表決定的。
		const table = (yes: boolean) => ({ key: 'sizeTable', inputs: ['flag'], outputs: [{ key: 'big', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
			{ key: 'y', when: { flag: true }, then: { big: yes } }, { key: 'n', when: { flag: false }, then: { big: false } },
		] })
		const when = { op: 'if', condition: op('eq', { output: 'sizeTable.big' }, { literal: { type: 'boolean', value: true } }), then: int('2'), else: int('1') }
		const content = (yes: boolean) => [noun('flag', { type: 'boolean' }), rule('tmp:table', { decisionTable: table(yes) }), ADD, effect('tmp:one', { count: int('1') }), effect('tmp:two', { count: when })]
		expect(await origins(await sides(content(false), [{ kind: 'rule', alias: 'tmp:table', data: data => ({ ...data, decisionTable: table(true) }) }]))).toEqual([['effect.conflict', 'new']])
		// 表沒有改，改的是另一條 `effect` 的寫法：目標分支的表對同一組輸入也決定 true。
		const same: Change = { kind: 'rule', alias: 'tmp:one', data: data => ({ ...data, expression: { effects: data.expression.effects.map((item: Data) => ({ ...item, set: Object.fromEntries(Object.keys(item.set as Data).map(id => [id, op('add', int('1'), int('0'))])) })) } }) }
		expect(await origins(await sides(content(true), [same]))).toEqual([['effect.conflict', 'before']])
		// 目標分支的表決定 false，可是 false 時也不一致：反例裡寫的 true 不是那裡的值，照那裡的值看才知道本來就有。
		const either = { ...when, else: int('3') }
		const decided = [noun('flag', { type: 'boolean' }), rule('tmp:table', { decisionTable: table(false) }), ADD, effect('tmp:one', { count: int('1') }), effect('tmp:two', { count: either })]
		const found = await sides(decided, [{ kind: 'rule', alias: 'tmp:table', data: data => ({ ...data, decisionTable: { ...table(true), rules: [{ key: 'y', when: { flag: true }, then: { big: true } }, { key: 'n', when: { flag: false }, then: { big: true } }] } }) }])
		expect(await origins(found)).toEqual([['effect.conflict', 'before']])
	})
})

describe('what a merge blocks and what validate marks (D472, D505)', () => {
	const rewrite = (max: string, value: string): Change => ({ kind: 'rule', alias: 'tmp:r', data: edited('formulas', item => ({ ...item, type: range(max), expression: { op: 'add', args: [item.expression.args[0], int(value)] } })) })
	const codes = (list: readonly ValidationDiagnostic[]) => list.filter(item => item.sampling).map(item => item.code)

	/** 目標分支上讀到 `marker` 的主張每次都讓 worker 死掉，重放照算：那一邊有沒有矛盾只能靠重放知道。 */
	const blindTo = (marker: string) => holdClaims({ open: true, dies: job => job.subject.kind !== 'replay' && reads(marker)(job) })

	it('does not block a contradiction the target branch has but could not find, marks it as preExisting, and blocks one it does not have', async () => {
		const known = async (both: Sides) => {
			blindTo('"value":"4"')
			const checked = await merged(both)
			const [base, result] = await Promise.all([both.base, both.result].map(async index => ({ index, diagnostics: await validateWith(index, claimGate('now')) })))
			// 目標分支自己查不出這個矛盾。
			expect(base!.diagnostics.filter(item => item.kind === 'knownContradiction')).toEqual([])
			const marks = await preExistingIn(base!, result!, claimGate('wait'))
			// `preExisting` 和 merge 說的一致。
			expect(result!.diagnostics.filter((item, position) => item.kind === 'knownContradiction' && !marks[position])).toEqual(checked.contradictions)
			expect(codes(result!.diagnostics.filter(item => item.kind === 'knownContradiction'))).toEqual(['formula.result_out_of_range'])
			useSlicedClaims()
			return codes(checked.contradictions)
		}
		expect(await known(await sides([rule('tmp:r', formula('3', plus('4')))], [rewrite('3', '5')]))).toEqual([])
		expect(await known(await sides([rule('tmp:r', formula('13', plus('4')))], [rewrite('13', '5')]))).toEqual(['formula.result_out_of_range'])
	})

	it('does not say new while the replay is unfinished, and names it', async () => {
		const both = await sides([], [], [rule('tmp:r', { expression: { formulas: { next: { type: range('8'), expression: plus('1') } } } })])
		// 沒有這個主張：不用重放，馬上知道是新的。
		await validateDerivedIndex(both.result)
		await validateDerivedIndex(both.base)
		expect(codes((await checkMergeIndexes(both)).contradictions)).toEqual(['formula.result_out_of_range'])

		const changed = await sides([rule('tmp:r', formula('13', plus('4')))], [rewrite('13', '5')])
		const claims = holdClaims()
		const known = await requestClaims('x', (await checkMergeIndexes(changed)).open)
		claims.release()
		await claimsSettled(known, new Promise(() => {}))
		const first = await checkMergeIndexes(changed)
		expect(first.contradictions).toEqual([])
		expect(first.open.map(item => [item.subject.kind, item.node, item.path.startsWith('/expression/formulas/')])).toContainEqual(['replay', changed.ids['tmp:r'], true])
		// 目標分支自己已經算完、只剩重放時也一樣。
		const own = await requestClaims('y', claimsIn(indexWorld(changed.base)).map(item => ({ world: indexWorld(changed.base), subject: item.subject })))
		claims.release(job => job.subject.kind !== 'replay')
		await claimsSettled(own, new Promise(() => {}))
		expect(await checkMergeIndexes(changed)).toMatchObject({ contradictions: [], open: [{ subject: { kind: 'replay' } }] })
		claims.open()
		expect(codes((await merged(changed)).contradictions)).toEqual(['formula.result_out_of_range'])
	})

	it('does not block one it cannot replay where the target branch did not finish checking, but does where it did', async () => {
		// 數量的範圍從 9 放寬到 20：反例的數量在目標分支不合法。
		const wider: Change = { kind: 'noun', alias: 'tmp:count', data: data => ({ ...data, type: { ...data.type, max: '20' } }) }
		const both = await sides([rule('tmp:r', formula('10', plus('1')))], [wider])
		expect(codes((await merged(both)).contradictions)).toEqual(['formula.result_out_of_range'])
		// 目標分支上那個公式排在後面，超過主張數量的上限、沒有查；變更集刪掉前面的 Rule，它才進到上限以內。
		const overLimit = async (changes: readonly Change[], max: string) => {
			const limited = await sides([rule('tmp:first', { expression: { formulas: { first: { type: range('10'), expression: plus('0') } } } }), rule('tmp:r', formula(max, plus('1')))], changes)
			await softDelete(limited.engine, 'rule', limited.ids['tmp:first']!)
			clearDerivedIndexCache()
			const indexes = { base: limited.base, result: await indexOf(limited.engine) }
			setCheckLimits({ lifecycleWork: 4_000_000, proofCases: 4096, claims: 1 })
			const said = codes((await merged(indexes)).contradictions)
			expect((await validateWith(indexes.base, claimGate('now'))).filter(item => item.kind === 'checkIncomplete').map(item => [item.node, item.sampling?.budgetExhausted])).toEqual([[limited.ids['tmp:r'], true]])
			setCheckLimits(undefined)
			return said
		}
		// 重放不出來：分不出新舊，不擋。
		expect(await overLimit([wider], '10')).toEqual([])
		// 重放得出來：那裡成立的是新的，那裡也不成立的不是。
		expect(await overLimit([rewrite('10', '5')], '10')).toEqual(['formula.result_out_of_range'])
		expect(await overLimit([rewrite('8', '2')], '3')).toEqual([])
	})

	// 目標分支的操作有一部分求不出（表有缺口、條件讀可以不給的名詞）時，它自己的檢查是沒有完成；反例落在求得出的部分，照樣分得出新舊。
	describe('where part of the operation has no answer on the target branch (D495 (1))', () => {
		const TWO: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:add', data: { key: 'add', title: '加', outcomes: [{ key: 'done', code: 'DONE', title: '好了', kind: 'success', changes: ['count', 'total'] }, { key: 'no', code: 'NO', title: '不行', kind: 'failure' }] } }
		const gated = (predicate: unknown) => rule('tmp:gate', { anchors: [{ operationId: 'add', kind: 'condition', outcome: 'no', predicate: 'ok' }], expression: { predicates: { ok: { predicate } } } })
		const row = (key: string, flag: boolean, big: boolean) => ({ key, when: { flag }, then: { big } })
		const table = (...rules: unknown[]) => ({ key: 'sizeTable', inputs: ['flag'], outputs: [{ key: 'big', type: { type: 'boolean' } }], hitPolicy: 'unique', rules })
		const big = op('eq', { output: 'sizeTable.big' }, { literal: { type: 'boolean', value: true } })
		const setTo = (alias: string, value: string): Change => ({ kind: 'rule', alias, data: data => ({ ...data, expression: { effects: data.expression.effects.map((item: Data) => ({ ...item, set: Object.fromEntries(Object.keys(item.set as Data).map(id => [id, int(value)])) })) } }) })
		const pair = (one: string, two: string) => [effect('tmp:one', { count: int(one) }), effect('tmp:two', { count: int(two) })]
		const withGap = (predicate: unknown, ...rules: readonly SemanticOperation[]) => [noun('flag', { type: 'boolean' }), rule('tmp:table', { decisionTable: table(row('y', true, true)) }), TWO, gated(predicate), ...rules]
		const incomplete = async (index: DerivedIndex, code: string) => expect((await validateDerivedIndex(index)).map(item => item.code)).toContain(code)

		it('blocks effects made to disagree, and an invariant made to break', async () => {
			const effects = await sides(withGap(big, ...pair('1', '1')), [setTo('tmp:two', '3')])
			await incomplete(effects.base, 'effect.conflict_check_incomplete')
			expect(await origins(effects)).toEqual([['effect.conflict', 'new']])
			expect(codes((await merged(effects)).contradictions)).toEqual(['effect.conflict'])
			expect(await origins(await sides(withGap(big, ...pair('1', '2')), [setTo('tmp:two', '3')]))).toEqual([['effect.conflict', 'before']])

			const five = rule('tmp:inv', { anchors: [{ operationId: 'add', kind: 'invariant', outcome: 'done', predicate: 'five' }], expression: { predicates: { five: { predicate: op('lte', TOTAL, int('5')) } } } })
			const breaks = await sides(withGap(big, effect('tmp:set', { total: int('4') }), five), [setTo('tmp:set', '8')])
			await incomplete(breaks.base, 'anchor.invariant_proof_incomplete')
			expect(codes((await merged(breaks)).contradictions)).toEqual(['anchor.effect_breaks_invariant'])
		})

		it('blocks one the target branch certainly did not reach', async () => {
			// 兩個 `effect` 只在數量超過 3 時不同；條件原本不讓它發生，放寬之後才會。
			const differs = { op: 'if', condition: op('gt', COUNT, int('3')), then: int('2'), else: int('1') }
			const upTo = (limit: string) => op('all', big, op('lte', COUNT, int(limit)))
			const wider: Change = { kind: 'rule', alias: 'tmp:gate', data: edited('predicates', item => ({ ...item, predicate: op('all', item.predicate.args[0], op('lte', COUNT, int('9'))) })) }
			const both = await sides(withGap(upTo('3'), effect('tmp:one', { count: int('1') }), effect('tmp:two', { count: differs })), [{ ...wider, data: (data, ids) => {
				const next = wider.data(data, ids)
				const [, { predicate }] = Object.entries(next.expression.predicates as Data)[0] as [string, Data]
				predicate.args[1].args[0] = (Object.values(data.expression.predicates as Data)[0] as Data).predicate.args[1].args[0]
				return next
			} }])
			await incomplete(both.base, 'effect.conflict_check_incomplete')
			expect(await origins(both)).toEqual([['effect.conflict', 'new']])
			expect(codes((await merged(both)).contradictions)).toEqual(['effect.conflict'])
		})

		it('blocks one where the condition reads a value that may not be given', async () => {
			const both = await sides([noun('extra', { ...range('9'), optional: true }), TWO, gated(op('gte', { noun: 'extra' }, int('1'))), ...pair('1', '1')], [setTo('tmp:two', '3')])
			await incomplete(both.base, 'effect.conflict_check_incomplete')
			expect(codes((await merged(both)).contradictions)).toEqual(['effect.conflict'])
		})

		it('does not call it new when the counterexample falls in the part without an answer', async () => {
			// 目標分支的表沒有寫 false：那裡不知道會選到哪個結果。變更集補上那一列、拿掉 true 的。
			const both = await sides(withGap(big, ...pair('1', '2')), [{ kind: 'rule', alias: 'tmp:table', data: data => ({ ...data, decisionTable: table(row('y', true, false), row('n', false, true)) }) }])
			expect(await origins(both)).toEqual([['effect.conflict', 'unknown']])
		})
	})

	it('looks at whether the same claim was checked, not at another claim in the same place', async () => {
		// 目標分支上公式的範圍查完了、沒有完成的只是求不求得出值時，算查完了。
		const claimAt = (item: Partial<ValidationDiagnostic>): ValidationDiagnostic => ({ level: 'advisory', kind: 'checkIncomplete', code: 'formula.sampling_incomplete', path: '/x', node: 'n', message: 'm', ...item })
		const range = claimAt({ kind: 'knownContradiction', sampling: { claim: 'range' } })
		expect(sameClaim(range, claimAt({ sampling: { claim: 'defined' } }))).toBe(false)
		expect(sameClaim(range, claimAt({ sampling: { claim: 'range' } }))).toBe(true)
		expect(sameClaim(range, claimAt({ sampling: { claim: 'defined', budgetExhausted: true } }))).toBe(true)
		expect(sameClaim(claimAt({ sampling: { claim: 'defined' } }), claimAt({ sampling: { claim: 'range' } }))).toBe(true)

		// 數量最多 9 時不會超過 14；除以合計，合計是 0 時求不出值，所以「讀到沒給的值」沒有結論。數量放寬到 20 之後才超過。
		const divided = op('add', COUNT, { op: 'div', args: [op('coalesce', { noun: 'extra' }, int('0')), TOTAL], scale: 0, rounding: 'half-up' })
		const both = await sides([noun('extra', { type: 'integer', min: '0', max: '3', optional: true }), rule('tmp:r', formula('14', divided))], [{ kind: 'noun', alias: 'tmp:count', data: data => ({ ...data, type: { ...data.type, max: '20' } }) }])
		expect((await validateDerivedIndex(both.base)).filter(item => item.sampling && item.kind === 'checkIncomplete').map(item => item.sampling!.claim)).toEqual(['defined'])
		expect(await origins(both)).toEqual([['formula.result_out_of_range', 'unknown']])
		expect(codes((await merged(both)).contradictions)).toEqual(['formula.result_out_of_range'])
	})

	it('says that a replay has no result instead of calling it new, and tries it again', async () => {
		const both = await sides([rule('tmp:r', formula('10', plus('1')))], [rewrite('10', '5')])
		let dying = true
		holdClaims({ open: true, dies: job => dying && job.subject.kind === 'replay' })
		const round = async () => {
			const checked = await checkMergeIndexes(both)
			await claimsSettled(await requestClaims('merge', checked.open, { retry: true }), new Promise(() => {}))
			return { contradictions: codes(checked.contradictions), open: checked.open.map(item => [item.subject.kind, item.status.state]) }
		}
		await round()
		await round()
		await round()
		expect(await round()).toEqual({ contradictions: [], open: [['replay', 'unavailable']] })
		dying = false
		// 重放說那裡成立之後，再等目標分支自己的結果。
		await round()
		await round()
		expect(await round()).toEqual({ contradictions: ['formula.result_out_of_range'], open: [] })
	})

	it('does not wait forever when neither the replay nor the target branch has a result: it counts as new (D499)', async () => {
		const both = await sides([rule('tmp:r', formula('13', plus('4')))], [rewrite('13', '5')])
		// 凡是讀到目標分支那個公式的都讓 worker 死掉；只靠 merge 自己要的主張，也要走得到結論。
		holdClaims({ open: true, dies: reads('"value":"4"') })
		const rounds: MergeValidation[] = []
		for (let round = 0; round < 6; round++) {
			const checked = await checkMergeIndexes(both)
			rounds.push(checked)
			await claimsSettled(await requestClaims('merge', checked.open, { retry: true }), new Promise(() => {}))
		}
		expect(codes(rounds.at(-1)!.contradictions)).toEqual(['formula.result_out_of_range'])
		expect(rounds.at(-1)!.open).toEqual([])
	})

	it('blocks a new contradiction only sampling finds, like a proved one, and not one that was there', async () => {
		// 立方：證明層證不出，靠抽樣找到（`found` 是 `sample`）。
		const cube = (limit: string) => formula(limit, op('mul', op('mul', COUNT, COUNT), op('mul', TOTAL, op('add', COUNT, TOTAL))))
		const limit = (max: string): Change => ({ kind: 'rule', alias: 'tmp:r', data: edited('formulas', item => ({ ...item, type: range(max) })) })
		const fresh = await sides([rule('tmp:r', cube('99999'))], [limit('700')])
		const checked = await merged(fresh)
		expect(checked.contradictions.map(item => [item.code, item.sampling?.found])).toEqual([['formula.result_out_of_range', 'sample']])
		const old = await sides([rule('tmp:r', cube('700'))], [limit('701')])
		expect((await merged(old)).contradictions).toEqual([])
	})
})

describe('a target branch that did not check an invariant at all (D530)', () => {
	// 目標分支上沒有證、也沒有抽樣（以前不出聲，現在是未完成的提醒）：merge 之後找到的反例重放不出來，照 D505 算新造成的，擋 merge。多了提醒不改變這個判斷。
	const five = (value: unknown) => ({ expression: { predicates: { five: { predicate: op('lte', value, int('5')) } } } })
	const anchored = (value: unknown) => rule('tmp:inv', { anchors: [{ operationId: 'add', kind: 'invariant', outcome: 'done', predicate: 'five' }], ...five(value) })
	const reported = async (index: DerivedIndex) => (await validateDerivedIndex(index)).map(item => item.code).filter(code => /^(?:anchor\.invariant|anchor\.effect|operation\.change)/.test(code)).sort()

	it('blocks the counterexample found once the effect is written', async () => {
		const indexes = await sides([ADD, effect('tmp:set', { count: int('1') }), anchored(TOTAL)], [{ kind: 'rule', alias: 'tmp:set', data: (data, ids) => ({ ...data, expression: { effects: [{ ...data.expression.effects[0], set: { ...data.expression.effects[0].set, [ids['tmp:total']!]: int('8') } }] } }) }])
		expect(await reported(indexes.base)).toEqual(['anchor.invariant_not_checked', 'operation.change_not_computed'])
		expect(await origins(indexes)).toEqual([['anchor.effect_breaks_invariant', 'unknown']])
		expect((await merged(indexes)).contradictions.map(item => item.code)).toEqual(['anchor.effect_breaks_invariant'])
	})

	it('blocks the counterexample found once the Predicate no longer reads the output of a table', async () => {
		const table = rule('tmp:table', { decisionTable: { key: 'size', inputs: ['total'], outputs: [{ key: 'level', type: range('9') }], hitPolicy: 'unique', rules: [{ key: 'low', when: { total: { lte: '5' } }, then: { level: '1' } }, { key: 'high', when: { total: { gt: '5' } }, then: { level: '9' } }] } })
		const indexes = await sides([ADD, table, effect('tmp:set', { count: int('1'), total: int('8') }), anchored({ output: 'size.level' })], [{ kind: 'rule', alias: 'tmp:inv', data: edited('predicates', item => ({ ...item, predicate: op('lte', TOTAL, int('5')) })) }])
		expect(await reported(indexes.base)).toEqual(['anchor.invariant_not_checked'])
		expect(await origins(indexes)).toEqual([['anchor.effect_breaks_invariant', 'unknown']])
		expect((await merged(indexes)).contradictions.map(item => item.code)).toEqual(['anchor.effect_breaks_invariant'])
	})
})

describe('a target branch where some inputs have no value (D539)', () => {
	/** 4 除以 `count`；`count` 是 0 時求不出值，merge 之後給它 9。 */
	const next = (whenZero?: string) => {
		const share = { op: 'div', args: [int('4'), COUNT], scale: 0, rounding: 'floor' }
		return whenZero === undefined ? share : { op: 'if', condition: op('gt', COUNT, int('0')), then: share, else: int(whenZero) }
	}
	const small = op('lte', { formula: 'next' }, int('8'))
	const filled: Change = { kind: 'rule', alias: 'tmp:r', data: edited('formulas', item => ({ ...item, expression: JSON.parse(JSON.stringify(next('9')).replaceAll('"count"', JSON.stringify(item.expression.args[1].noun))) as Data })) }

	it.each([
		['a property', 'property.sampling_incomplete', 'property.counterexample', [rule('tmp:p', { expression: { properties: { p: { holds: small } } } })]],
		['an invariant after an effect', 'anchor.invariant_proof_incomplete', 'anchor.effect_breaks_invariant', [ADD, effect('tmp:e', { count: TOTAL, total: TOTAL }), rule('tmp:inv', { anchors: [{ operationId: 'add', kind: 'invariant', outcome: 'done', predicate: 'small' }], expression: { predicates: { small: { predicate: small } } } })]],
	] as const)('blocks a value that breaks %s where it had none: the rest was checked there', async (_, unfinished, contradiction, extra) => {
		const indexes = await sides([rule('tmp:r', formula('9', next())), ...extra], [filled])
		const before = (await validateDerivedIndex(indexes.base)).filter(item => item.kind === 'checkIncomplete' && item.sampling)
		expect(before.map(item => [item.code, item.sampling!.settled])).toEqual([[unfinished, true]])
		expect(await origins(indexes)).toEqual([[contradiction, 'unknown']])
		// 沒有 `settled` 時會變成「分不出新舊」而放行，比標成已證明的時候少擋。
		expect((await merged(indexes)).contradictions.map(item => item.code)).toEqual([contradiction])
	}, 60_000)
})

describe('an assume whose own division was not settled on the target branch (D540)', () => {
	/** 次數很高、沒有整數解也證不出來：除數會不會是 0 沒有查完。 */
	const power = (() => {
		let value: unknown = { noun: 'amount' }
		for (let at = 0; at < 9; at++) value = op('mul', value, value)
		return value
	})()
	const assume = (key: string) => op('all', op('gte', { ...op('div', int('6'), op('sub', power, op('add', op('mul', int('3'), op('mul', { noun: key }, { noun: key })), int('2')))), scale: 0, rounding: 'floor' }, int('-6')), op('lte', { noun: key }, int('50000')))
	const nouns = [noun('amount', { type: 'integer' }), noun('limit', range('100000')), noun('limit2', range('100000'))]
	const lamp: SemanticOperation = { op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } }) as JsonObject }
	const property = (key: string, most: string): Data => ({ expression: { properties: { small: { assume: assume(key), holds: op('lte', { noun: key }, int(most)) } } } })
	const anchor = (key: string, most: string): Data => ({ anchors: [{ lifecycleId: 'tmp:lamp', state: 'on', kind: 'invariant', predicate: 'small', assume: assume(key) }], expression: { predicates: { small: { predicate: op('lte', { noun: key }, int(most)) } } } })

	it.each<readonly [string, string, (key: string, most: string) => Data, readonly SemanticOperation[]]>([
		['a property', 'property.counterexample', property, []],
		['an anchor with an assume', 'anchor.assume_counterexample', anchor, [lamp]],
	])('does not hide a new counterexample: %s', async (_, code, claim, more) => {
		const indexes = await sides([...nouns, ...more, rule('tmp:r', claim('limit', '60000'))], [{ kind: 'rule', alias: 'tmp:r', data: (data, ids) => {
			const { expression, anchors } = claim('limit2', '40000')
			return { ...data, expression, ...(anchors ? { anchors: (anchors as Data[]).map(item => ({ ...item, lifecycleId: ids['tmp:lamp'] })) } : {}) }
		} }])
		// 前提：目標分支沒有查完的只有除法，主張寫的是有沒有值。
		const before = (await validateDerivedIndex(indexes.base)).filter(item => item.kind === 'checkIncomplete' && item.sampling)
		expect(before.length).toBeGreaterThan(0)
		expect(before.map(item => item.sampling!.claim)).toEqual(before.map(() => 'defined'))
		expect((await merged(indexes)).contradictions.map(item => item.code)).toEqual([code])
	}, 120_000)
})

describe('a property or an assume that reads the output of a decision table (D542)', () => {
	/** `count` 到 4 是 name、不能改；5 以上是 plain、可以改。`both` 時 5 以上改成 name，兩個就會一起出現。 */
	const table = (kind: 'apart' | 'both' | 'gap') => ({ key: 'pick', inputs: ['count'], outputs: [{ key: 'by', type: { type: 'enum', values: ['name', 'plain'] } }, { key: 'edit', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
		{ key: 'low', when: { count: { lte: '4' } }, then: { by: 'name', edit: false } },
		...(kind === 'gap' ? [] : [{ key: 'high', when: { count: { gte: '5' } }, then: { by: kind === 'both' ? 'name' : 'plain', edit: true } }]),
	] })
	const isName = op('eq', { output: 'pick.by' }, { literal: { type: 'enum', value: 'name' } })
	const canEdit = op('eq', { output: 'pick.edit' }, { literal: { type: 'boolean', value: true } })
	const pick = (kind: 'apart' | 'both' | 'gap') => rule('tmp:pick', { decisionTable: table(kind) })
	const property = (holds: unknown) => rule('tmp:p', { expression: { properties: { never: { holds } } } })
	const NEVER = op('not', op('all', isName, canEdit))
	/** 改 5 以上的那一條；從缺口補上時整張表重寫。 */
	const to = (kind: 'both' | 'apart'): Change => ({ kind: 'rule', alias: 'tmp:pick', data: data => ({ ...data, decisionTable: table(kind) }) })
	const lamp: SemanticOperation = { op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never) }
	const lit = rule('tmp:lit', { anchors: [{ lifecycleId: 'tmp:lamp', state: 'on', kind: 'invariant', predicate: 'locked', assume: isName }], expression: { predicates: { locked: { predicate: op('not', canEdit) } } } })
	const CLAIMS = [
		['a property', 'property.counterexample', [property(NEVER)]],
		['an anchor with an assume', 'anchor.assume_counterexample', [lamp, lit]],
	] as const

	it.each(CLAIMS)('does not block outputs the table never gives together: %s', async (_, __, claim) => {
		const indexes = await sides([pick('apart'), ...claim], [{ kind: 'rule', alias: 'tmp:pick', data: data => ({ ...data, statement: '換過。' }) }])
		expect(await contradictions(indexes.result)).toEqual([])
		expect((await merged(indexes)).contradictions).toEqual([])
	}, 60_000)

	it.each(CLAIMS)('blocks when the table starts to give them, and not when it did on the target branch: %s', async (_, code, claim) => {
		const broken = await sides([pick('apart'), ...claim], [to('both')])
		expect(await origins(broken)).toEqual([[code, 'new']])
		expect((await merged(broken)).contradictions.map(item => item.code)).toEqual([code])
		// 目標分支的表同一組輸入也給這兩個值；改的是別的規則。
		const before = await sides([pick('both'), ...claim], [{ kind: 'rule', alias: 'tmp:pick', data: data => ({ ...data, statement: '換過。' }) }])
		expect(await origins(before)).toEqual([[code, 'before']])
		expect((await merged(before)).contradictions).toEqual([])
	}, 60_000)

	it.each<readonly [string, string, (most: string) => Data, readonly SemanticOperation[]]>([
		['a property', 'property.counterexample', most => ({ expression: { properties: { never: { holds: op('lt', { output: 'both.n' }, int(most)) } } } }), []],
		['an anchor with an assume', 'anchor.assume_counterexample', most => ({ anchors: [{ lifecycleId: 'tmp:lamp', state: 'on', kind: 'invariant', predicate: 'low', assume: op('gte', { output: 'both.n' }, int('0')) }], expression: { predicates: { low: { predicate: op('lt', { output: 'both.n' }, int(most)) } } } }), [lamp]],
	])('blocks a real one behind states that are never reached together (D355): %s', async (_, code, claim, more) => {
		// 兩個開關只能一起切換；5 走不到，一起開的時候是 2。
		const pair = { op: 'create', kind: 'lifecycle', alias: 'tmp:pair', data: keyViewOf({ subject: { title: '一對開關', summary: '一起切換。' }, model: { kind: 'composition', id: 'pair', defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } }, members: { left: 'toggle', right: 'toggle' }, events: { flipBoth: [{ member: 'left', event: 'flip' }, { member: 'right', event: 'flip' }] } } } as never) } as unknown as SemanticOperation
		const both = rule('tmp:both', { decisionTable: { key: 'both', inputs: ['left', 'right'].map(member => ({ lifecycleId: 'tmp:pair', member: [member] })), outputs: [{ key: 'n', type: range('9') }], hitPolicy: 'first', rules: [{ key: 'odd', when: { left: 'on', right: 'off' }, then: { n: '5' } }, { key: 'on', when: { left: 'on' }, then: { n: '2' } }, { key: 'rest', when: {}, then: { n: '0' } }] } })
		const change = (most: string): Change => ({ kind: 'rule', alias: 'tmp:p', data: (data, ids) => {
			const { anchors, ...rest } = claim(most)
			return { ...data, ...rest, ...(anchors ? { anchors: (anchors as Data[]).map(item => ({ ...item, lifecycleId: ids['tmp:lamp'] })) } : {}) }
		} })
		const broken = await sides([pair, both, ...more, rule('tmp:p', claim('9'))], [change('2')])
		expect((await merged(broken)).contradictions.map(item => item.code)).toEqual([code])
		const fine = await sides([pair, both, ...more, rule('tmp:p', claim('9'))], [change('5')])
		expect(await contradictions(fine.result)).toEqual([])
		expect((await merged(fine)).contradictions).toEqual([])
	}, 60_000)

	// 600 條時表本身寫得下，加上性質（排除宣告不會發生的那一筆）才超過。
	it.each<readonly [number, Data]>([[600, { infeasible: [{ when: { wide: '599' }, why: '不會發生。' }] }], [700, {}]])('replays on a table too large to write out: %i rules', async (rows, more) => {
		const large = (first: string) => rule('tmp:large', { decisionTable: { key: 'large', inputs: ['wide'], outputs: [{ key: 'n', type: range('999') }], hitPolicy: 'unique', rules: Array.from({ length: rows }, (_, at) => ({ key: `r${at}`, when: { wide: String(at) }, then: { n: at === 0 ? first : String(at) } })), ...more } })
		const claim = rule('tmp:p', { expression: { properties: { never: { holds: op('gte', { output: 'large.n' }, int('1')) } } } })
		const wide = noun('wide', range(String(rows - 1)))
		const said = { kind: 'rule', alias: 'tmp:large', data: (data: Data) => ({ ...data, statement: '換過。' }) } as const
		expect(await origins(await sides([wide, large('0'), claim], [said]))).toEqual([['property.counterexample', 'before']])
		expect(await origins(await sides([wide, large('1'), claim], [{ kind: 'rule', alias: 'tmp:large', data: data => ({ ...data, decisionTable: (large('0') as unknown as { data: Data }).data.decisionTable }) }]))).toEqual([['property.counterexample', 'new']])
	}, 60_000)

	it.each(CLAIMS)('blocks when a gap of the table is filled with them: the rest was checked there: %s', async (_, code, claim) => {
		const indexes = await sides([pick('gap'), ...claim], [to('both')])
		const before = (await validateDerivedIndex(indexes.base)).filter(item => item.kind === 'checkIncomplete' && item.sampling)
		expect(before.map(item => item.sampling!.settled)).toEqual([true])
		expect(await origins(indexes)).toEqual([[code, 'unknown']])
		expect((await merged(indexes)).contradictions.map(item => item.code)).toEqual([code])
	}, 60_000)

	it('replays the second inputs with the table of the target branch', async () => {
		const next = { count: op('min', op('add', COUNT, int('1')), int('9')) }
		const claim = rule('tmp:p', { expression: { properties: { stays: { followUp: next, holds: op('any', op('not', isName), op('eq', { output: 'pick.by', run: 'followUp' }, { literal: { type: 'enum', value: 'name' } })) } } } })
		// 目標分支每一個 `count` 都是 name；分開之後 4 的下一個是 plain。
		expect(await origins(await sides([pick('both'), claim], [to('apart')]))).toEqual([['property.counterexample', 'new']])
		expect(await origins(await sides([pick('apart'), claim], [{ kind: 'rule', alias: 'tmp:p', data: data => ({ ...edited('properties', item => item)(data), statement: '換過。' }) }]))).toEqual([['property.counterexample', 'before']])
	}, 60_000)
})

describe('a contradiction that needs a value which only the other effect reads (#355)', () => {
	const RANGE = range('40000')
	const [NEXT, LIM] = [{ noun: 'next' }, { noun: 'lim' }]
	const square = (value: unknown) => op('mul', value, value)
	it.each([
		['the same value', op('eq', LIM, NEXT)],
		['at least the value', op('gte', LIM, NEXT)],
		['the same value, in a way that cannot be proved', op('eq', square(LIM), square(NEXT))],
	])('still blocks: %s', async (_, holds) => {
		// 3 × big + 7 × other 不會是 999,999，會是 99,999。第二個 `effect` 和第一個相同，`holds` 不成立時除以 0。
		const nouns = [noun('big', RANGE), noun('next', RANGE), noun('lim', RANGE), noun('other', range('20000'))]
		const go: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: '換', outcomes: [{ key: 'done', code: 'DONE', title: '好了', kind: 'success', changes: ['big'] }] } }
		const sets = (alias: string, value: unknown) => rule(alias, { anchors: [{ operationId: 'go', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { big: value } }] } })
		const divided = { op: 'div', args: [int('6'), { op: 'if', condition: holds, then: int('1'), else: int('0') }], scale: 0, rounding: 'floor' }
		const not = (value: string) => op('neq', op('add', op('mul', int('3'), { noun: 'big' }), op('mul', int('7'), { noun: 'other' })), int(value))
		const invariant = rule('tmp:inv', { anchors: [{ operationId: 'go', kind: 'invariant', outcome: 'done', predicate: 'holds' }], expression: { predicates: { holds: { predicate: not('999999') } } } })
		const blocked: (readonly string[])[] = []
		// 用哪一個 `effect` 去證看內容，取到有除法的那一個證不了：第一個寫成幾種一樣的，看取到它的。
		for (const same of ['50001', '50002', '50003', '50004', '50005']) {
		const indexes = await sides([...nouns, go, sets('tmp:one', op('min', NEXT, int(same))), sets('tmp:two', op('max', NEXT, op('mul', int('0'), divided))), invariant], [{ kind: 'rule', alias: 'tmp:inv', data: edited('predicates', item => JSON.parse(JSON.stringify(item).replace('"999999"', '"99999"')) as Data) }])
		expect(await contradictions(indexes.base)).toEqual([])
		blocked.push((await merged(indexes)).contradictions.map(item => item.code))
		}
		expect(blocked).toContainEqual(['anchor.effect_breaks_invariant'])
	}, 60_000)
})

describe('a target branch that checked too few inputs (D529)', () => {
	const WIDE = range('100000')
	const [AMOUNT, LIMIT] = [{ noun: 'amount' }, { noun: 'limit' }]
	const square = (value: unknown) => op('mul', value, value)
	const NOUNS = ['amount', 'limit', 'limit2'].map(key => noun(key, WIDE))
	/** 乘積是 0、平方都小於 4：找得到三種，證明不了沒有別種。 */
	const few = op('all', op('eq', op('mul', AMOUNT, LIMIT), int('0')), op('lt', square(AMOUNT), int('4')), op('lt', square(LIMIT), int('4')))
	const fine = op('lt', op('mul', AMOUNT, LIMIT), int('9'))
	/** 三種裡有兩種不成立。 */
	const wrong = op('eq', op('add', AMOUNT, { noun: 'limit2' }), int('0'))
	const property = (assume: unknown, holds: unknown) => rule('tmp:p', { expression: { properties: { p: { assume, holds } } } })
	const calls = (extra: Data = {}): SemanticOperation => ({ op: 'create', kind: 'operation', alias: 'tmp:order', data: { key: 'order', title: '下單', params: ['amount', 'limit', 'limit2'], outcomes: [{ key: 'ordered', code: 'ORDERED', title: '好了', kind: 'success', ...extra }, { key: 'refused', code: 'REFUSED', title: '不行', kind: 'failure' }] } }) as SemanticOperation
	const condition = (predicate: unknown) => rule('tmp:cond', { anchors: [{ operationId: 'order', kind: 'condition', outcome: 'refused', predicate: 'ok' }], expression: { predicates: { ok: { predicate } } } })
	const invariant = (predicate: unknown) => rule('tmp:inv', { anchors: [{ operationId: 'order', kind: 'invariant', outcome: 'ordered', predicate: 'holds' }], expression: { predicates: { holds: { predicate } } } })
	/** 讀 `limit` 的地方改讀 `limit2`。 */
	const reread = (alias: string, edit: (data: Data) => Data): Change => ({ kind: 'rule', alias, data: (data, ids) => edit(JSON.parse(JSON.stringify(data).replaceAll(ids['tmp:limit']!, ids['tmp:limit2']!)) as Data) })
	const conclude = (section: 'properties' | 'predicates', of: 'holds' | 'predicate') => edited(section, item => ({ ...item, [of]: wrong }))
	const incompleteOn = async (index: DerivedIndex) => (await validateDerivedIndex(index)).filter(item => item.kind === 'checkIncomplete' && item.sampling).map(item => [item.code, item.sampling!.settled === true])
	const outcomeOf = async (indexes: Sides) => ({ base: await incompleteOn(indexes.base), origins: await origins(indexes), blocked: (await merged(indexes)).contradictions.map(item => item.code) })

	it('blocks a property made wrong while it reads another noun', async () => {
		expect(await outcomeOf(await sides([...NOUNS, property(few, fine)], [reread('tmp:p', conclude('properties', 'holds'))]))).toEqual({ base: [['property.sampling_incomplete', true]], origins: [['property.counterexample', 'unknown']], blocked: ['property.counterexample'] })
	}, 60_000)

	it('blocks what a wider noun lets in', async () => {
		const low = { noun: 'low' }
		const assume = op('all', op('eq', op('mul', low, LIMIT), low), op('lt', square(LIMIT), int('4')))
		const indexes = await sides([...NOUNS, noun('low', range('1')), property(assume, op('lte', op('mul', low, LIMIT), int('1')))], [{ kind: 'noun', alias: 'tmp:low', data: data => ({ ...data, type: range('9') }) }])
		expect(await outcomeOf(indexes)).toEqual({ base: [['property.sampling_incomplete', true]], origins: [['property.counterexample', 'unknown']], blocked: ['property.counterexample'] })
	}, 60_000)

	it('blocks an invariant made wrong while it and the condition read another noun', async () => {
		const indexes = await sides([...NOUNS, calls(), condition(few), invariant(fine)], [reread('tmp:cond', edited('predicates', item => item)), reread('tmp:inv', conclude('predicates', 'predicate'))])
		expect(await outcomeOf(indexes)).toEqual({ base: [['anchor.invariant_proof_incomplete', true]], origins: [['anchor.effect_breaks_invariant', 'unknown']], blocked: ['anchor.effect_breaks_invariant'] })
	}, 60_000)

	it('blocks an invariant made wrong where it was proved, but only too few inputs show that it has a value (D539)', async () => {
		// 證明只靠公式宣告的範圍；求不求得出值要看條件，只檢查得到三種。
		const of = rule('tmp:of', { expression: { formulas: { product: { type: range('9'), expression: op('mul', AMOUNT, LIMIT) } } } })
		const indexes = await sides([...NOUNS, of, calls(), condition(few), invariant(op('lte', { formula: 'product' }, int('9')))], [reread('tmp:cond', edited('predicates', item => item)), reread('tmp:inv', conclude('predicates', 'predicate'))])
		const unfinished = (await validateDerivedIndex(indexes.base)).find(item => item.code === 'anchor.invariant_proof_incomplete')!
		expect(unfinished.message).toContain('whether it always has one after the outcome was not settled')
		const { base, origins: found, blocked } = await outcomeOf(indexes)
		expect(base).toEqual([['anchor.invariant_proof_incomplete', true]])
		expect(found).toContainEqual(['anchor.effect_breaks_invariant', 'unknown'])
		expect(blocked).toEqual(['anchor.effect_breaks_invariant'])
	}, 60_000)

	it('blocks an invariant on a returned noun whose formula is made to read a param (D527)', async () => {
		const returned = [
			rule('tmp:of', { expression: { formulas: { product: { type: range('100000'), expression: op('min', op('mul', AMOUNT, LIMIT), int('100000')) } } } }),
			{ op: 'create', kind: 'noun', alias: 'tmp:shown', data: { key: 'shown', title: '結果', definition: '結果。', type: WIDE, definedBy: { formula: 'product' } } } as unknown as SemanticOperation,
		]
		const sum = edited('formulas', item => ({ ...item, expression: op('min', op('add', AMOUNT, { noun: 'limit2' }), int('100000')) }))
		const stored = calls({ returns: ['shown'] }) as unknown as { data: Data }
		stored.data.params = ['amount', 'limit2']
		const indexes = await sides([...NOUNS, ...returned, stored as unknown as SemanticOperation, condition(few), invariant(op('lt', { noun: 'shown' }, int('1')))], [reread('tmp:cond', edited('predicates', item => item)), reread('tmp:of', sum)])
		const { base, blocked } = await outcomeOf(indexes)
		expect(base).toContainEqual(['anchor.invariant_proof_incomplete', true])
		expect(blocked).toEqual(['anchor.effect_breaks_invariant'])
	}, 60_000)

	it('blocks a pick made impossible while the limit and the condition read another noun (D524)', async () => {
		const pick = { noun: 'pick' }
		const kept = rule('tmp:kept', { anchors: [{ operationId: 'order', kind: 'choice', outcome: 'ordered', predicate: 'kept' }], expression: { predicates: { kept: { predicate: op('eq', square(pick), op('mul', AMOUNT, LIMIT)) } } } })
		const indexes = await sides([...NOUNS, noun('pick', range('3')), calls({ choices: ['pick'] }), condition(few), kept], [
			reread('tmp:cond', edited('predicates', item => item)),
			// 沒有平方是 2 的整數。
			reread('tmp:kept', edited('predicates', item => ({ ...item, predicate: op('eq', square(pick), op('add', op('mul', AMOUNT, { noun: 'limit2' }), int('2'))) }))),
		])
		expect(await outcomeOf(indexes)).toEqual({ base: [['operation.choice_check_incomplete', true]], origins: [['operation.choice_impossible', 'unknown']], blocked: ['operation.choice_impossible'] })
	}, 60_000)

	it('does not block where the target branch did not check a single input', async () => {
		// 立方等於 2 的整數沒有，證明層說不出來：一個都沒檢查到。
		const none = op('eq', op('mul', square(AMOUNT), LIMIT), op('add', square(LIMIT), int('2')))
		const indexes = await sides([...NOUNS, property(op('all', none, few), fine)], [{ kind: 'rule', alias: 'tmp:p', data: (data, ids) => edited('properties', item => ({ ...item, holds: wrong, assume: JSON.parse(JSON.stringify(item.assume.args[1]).replaceAll(ids['tmp:limit']!, ids['tmp:limit2']!)) as unknown }))(data) }])
		expect(await outcomeOf(indexes)).toEqual({ base: [['property.sampling_incomplete', false]], origins: [['property.counterexample', 'unknown']], blocked: [] })
	}, 60_000)

	it('still checks what two effects lead to when comparing them reached too few inputs, and does not call it checked', async () => {
		// 條件成立時都是 0，證明不了，只比得到三種。
		const effects = [
			rule('tmp:one', { anchors: [{ operationId: 'order', kind: 'effect', outcome: 'ordered' }], expression: { effects: [{ outcome: 'ordered', set: { total: op('mul', square(AMOUNT), LIMIT) } }] } }),
			rule('tmp:two', { anchors: [{ operationId: 'order', kind: 'effect', outcome: 'ordered' }], expression: { effects: [{ outcome: 'ordered', set: { total: int('0') } }] } }),
		]
		const found = async (total: unknown, predicate: unknown) => {
			const { engine } = await expressionWorkspace(cleanup)
			await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } }, ...NOUNS, noun('total', total), calls({ changes: ['total'] }), condition(few), ...effects, invariant(predicate)])
			return (await validateDerivedIndex(await indexOf(engine))).filter(item => item.sampling && (item.kind === 'knownContradiction' || item.kind === 'checkIncomplete'))
		}
		const total = { noun: 'total' }
		const codes = (items: readonly ValidationDiagnostic[]) => items.map(item => [item.code, item.sampling!.settled === true]).sort()
		expect(codes(await found(range('9'), op('gte', total, int('1'))))).toEqual([['anchor.effect_breaks_invariant', false], ['effect.conflict_check_incomplete', true]])
		expect(codes(await found(range('9', '1'), op('gte', total, int('0'))))).toContainEqual(['effect.result_out_of_range', false])
		const kept = await found(range('9'), op('lte', total, int('9')))
		expect(codes(kept)).toContainEqual(['anchor.invariant_proof_incomplete', true])
		expect(kept.find(item => item.code === 'anchor.invariant_proof_incomplete')!.message).toContain('comparing the effects on total did not finish')
	}, 60_000)

	const LOW = { noun: 'low' }
	/** `low` 是 0 到 1：三種，`low` 是 1 時 `limit` 也是 1。 */
	const narrow = op('all', op('eq', op('mul', LOW, LIMIT), LOW), op('lt', square(LIMIT), int('4')))
	const wide = (): Change => ({ kind: 'noun', alias: 'tmp:low', data: data => ({ ...data, type: range('9') }) })
	const effectOf = (alias: string, total: unknown) => rule(alias, { anchors: [{ operationId: 'order', kind: 'effect', outcome: 'ordered' }], expression: { effects: [{ outcome: 'ordered', set: { total } }] } })

	it('blocks an anchor with an assumption, and the value of an effect', async () => {
		const lamp: SemanticOperation = { op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never) }
		const lit = rule('tmp:lit', { anchors: [{ lifecycleId: 'tmp:lamp', state: 'on', kind: 'invariant', predicate: 'small', assume: narrow }], expression: { predicates: { small: { predicate: op('lte', op('mul', LOW, LIMIT), int('1')) } } } })
		expect(await outcomeOf(await sides([...NOUNS, noun('low', range('1')), lamp, lit], [wide()]))).toEqual({ base: [['anchor.sampling_incomplete', true]], origins: [['anchor.assume_counterexample', 'unknown']], blocked: ['anchor.assume_counterexample'] })

		const value = [...NOUNS, noun('low', range('1')), noun('sum', range('1')), calls({ changes: ['sum'] }), condition(narrow), rule('tmp:one', { anchors: [{ operationId: 'order', kind: 'effect', outcome: 'ordered' }], expression: { effects: [{ outcome: 'ordered', set: { sum: op('mul', LOW, square(LIMIT)) } }] } })]
		expect(await outcomeOf(await sides(value, [wide()]))).toEqual({ base: [['effect.result_check_incomplete', true]], origins: [['effect.result_out_of_range', 'unknown']], blocked: ['effect.result_out_of_range'] })
	}, 60_000)

	const conclusionsOf = async (...operations: readonly SemanticOperation[]) => {
		const { engine } = await expressionWorkspace(cleanup)
		await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } }, ...NOUNS, ...operations])
		return (await validateDerivedIndex(await indexOf(engine))).filter(item => item.sampling && (item.kind === 'knownContradiction' || item.kind === 'checkIncomplete'))
	}

	it('is not finished when a part has no answer, or when a list the effects do not compute matters', async () => {
		const row = { key: 'y', when: { flag: true }, then: { big: true } }
		const table = rule('tmp:table', { decisionTable: { key: 'sizeTable', inputs: ['flag'], outputs: [{ key: 'big', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [row] } })
		const big = op('eq', { output: 'sizeTable.big' }, { literal: { type: 'boolean', value: true } })
		const gap = [noun('flag', { type: 'boolean' }), table]
		const settled = (items: readonly ValidationDiagnostic[]) => items.filter(item => item.kind === 'checkIncomplete').map(item => [item.code, item.sampling!.settled === true]).sort()
		const cube = op('mul', square(AMOUNT), LIMIT)
		// 條件有一部分求不出：確定的部分照樣往下查，但是不能說算完了。
		const open = await conclusionsOf(...gap, noun('total', range('9', '1')), calls({ changes: ['total'] }), condition(op('all', big, few)), effectOf('tmp:one', cube), effectOf('tmp:two', int('0')))
		expect(settled(open)).toContainEqual(['effect.conflict_check_incomplete', false])
		expect(open.map(item => item.code)).toContain('effect.result_out_of_range')
		// 三個 `effect`：一對只是太少，另外兩對有一部分求不出。
		const three = await conclusionsOf(...gap, noun('total', range('9')), calls({ changes: ['total'] }), condition(few), effectOf('tmp:one', cube), effectOf('tmp:two', int('0')), effectOf('tmp:three', { op: 'if', condition: big, then: int('0'), else: int('0') }))
		expect(settled(three)).toContainEqual(['effect.conflict_check_incomplete', false])
		// 移除哪幾筆要看另一份清單，它指到那份清單，而這個結果也改那份、卻沒有寫改成什麼。
		const lists = await conclusionsOf(
			noun('places', { type: 'list', maxItems: 1, identity: 'code', fields: [{ key: 'code', type: range('1') }] }),
			noun('visits', { type: 'list', maxItems: 1, fields: [{ key: 'place', type: { type: 'ref', list: 'places' } }] }),
			calls({ changes: ['places', 'visits'] }), condition(op('all', few, op('eq', { op: 'count', list: 'places' }, int('0')))),
			rule('tmp:one', { anchors: [{ operationId: 'order', kind: 'effect', outcome: 'ordered' }], expression: { effects: [{ outcome: 'ordered', set: { visits: { edit: { remove: { where: op('gt', { op: 'count', list: 'places' }, int('1')) } } } } }] } }),
			invariant(op('lte', op('add', { op: 'count', list: 'visits' }, cube), int('1'))),
		)
		const [item] = lists.filter(item => item.code === 'anchor.invariant_proof_incomplete')
		expect(item!.message).toContain('which a ref connects to a list the effects change')
		expect(item!.sampling!.settled).toBe(undefined)
	}, 60_000)
})
