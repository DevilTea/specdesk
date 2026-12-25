import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { expandHandoffScope } from '../src/platform/handoff/expansion'
import { handoffDefinitions } from '../src/platform/handoff/structured'
import { computeImpact } from '../src/platform/impact/impact'
import { semanticDiff } from '../src/platform/impact/semantic-diff'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import type { StoredExamples } from '../src/platform/semantic/examples'
import { exampleInputTables } from '../src/platform/semantic/examples-check'
import { operationDependencies, operationValue } from '../src/platform/semantic/expression-impact'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { checkEffectConflict, checkOperationInvariant, effectConflictSubjects, invariantSubject, outcomePremise } from '../src/platform/semantic/operation-conclusions'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { replayClaim, replaySubject } from '../src/platform/semantic/replay'
import { EXAMPLE_ROW_KIND, PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusal, refusalOf, revisionOf, stored, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'
import { softDelete } from './support/semantic'

// 驗收依據（邏輯格式擴充 3a「操作交給呼叫端的結果」）：docs/rfc/research/logic-extension.md §4.1、§4.5、§9、§11、§17.1（自家規格 427 是主要的例子）；
// 沿用 D463（`changes`、`effect`）、D464（after、結論衝突）、D472（A／B 級）、D489、D490、D495、D498。D515 定案的兩點（有 `definedBy` 的回傳名詞操作前也有值、別的操作不能改回傳的名詞）另外在 `operation-returns-decided.test.ts`。
// (1) 結果可以寫 `returns`（至少一個、不重複），寫法和 `changes` 相同：`key`、`tmp:` 或 ID，讀回 `{ id, key }`，原樣寫回存的內容不變；沒有寫的內容不變。
// (2) A 級：同一個名詞在同一個操作裡同時是 `returns` 和任何一個結果的 `changes`，或 `returns` 和 `params`；訊息說出另一個位置和怎麼改。目標不存在、種類不對、已刪除比照 `changes`。
// (3) `effect.change_unlisted` 改成兩個清單都沒列才報；有 `definedBy` 的名詞可以回傳，值照定義算。
// (4) 操作前沒有回傳的、沒有 `definedBy` 的名詞的值（D515）：condition、permission（Predicate 或決定結果的決策表，遞移）和 `effect` 讀它是 B 級，當輸入欄也是；它不算被操作改了。
// (5) after 欄三種：有 `effect` 照算；沒有 `effect` 是「已表達、模型不可驗」；算出的結果沒有回傳它時是「沒有」，不是操作前的值；那一列可以不填這一欄。
// (6) 結論：同一個結果的兩個 `effect` 對回傳的名詞照樣比對；invariant 用 `effect` 之後的值，這個結果沒有回傳它時不證；不會因為「操作前就成立」的前提證出錯的成立。
//     讀到的全部只屬於這一次呼叫（`params` 和回傳的名詞）時，沒有「操作前不該有的資料」，反例直接是已知矛盾，也重放得出來；讀到存下來的資料，或判斷不了讀什麼時，維持檢查沒有完成。
// (7) 交接的展開和定義、依賴、Impact、只看幾個資源的驗證都看得到 `returns`；它是集合，換順序不算修改。
// (8) 手改 Git 寫壞的 `changes`、`returns` 只報 A 級，讀取、覆蓋、交接照常，不會證明成立。
// (9) 列在 `returns`、沒有寫怎麼算的名詞是未完成（§4.5）；list 名詞整份換成清單公式（3b），算不出來的裡面的清單照實說。回傳的名詞的 `effect` 是主張目標，列沒有斷言時看得出來（§9）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const noun = (key: string, type: unknown, extra: Readonly<Record<string, unknown>> = {}) => ({ key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type, ...extra })
const outcome = (key: string, kind: 'success' | 'failure', extra: Readonly<Record<string, unknown>> = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...extra })
const int = (value: string) => ({ literal: { type: 'integer', value } })
const textValue = (value: string) => ({ literal: { type: 'text', value } })
const isReplay = { op: 'eq', args: [{ noun: 'checkKind' }, { literal: { type: 'enum', value: 'REPLAY' } }] }
const reportSet = (currentValue: unknown = { noun: 'workLimit' }) => ({ record: {
	setting: textValue('SPECDESK_LIFECYCLE_WORK_LIMIT'),
	currentValue,
	share: { op: 'if', condition: isReplay, then: textValue('1/4'), else: { absent: true } },
} })
const checkOutcomes = [outcome('notFinished', 'failure', { returns: ['checkReport'] }), outcome('finished', 'success')]

/** 自家規格 427：檢查用完上限時，結果帶設定的名稱和現在的值；重放另外寫明用的是設定的 1/4。 */
const CHECK: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'noun', alias: 'tmp:kind', data: noun('checkKind', { type: 'enum', values: ['ASSERTION', 'REPLAY'] }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:limit', data: noun('workLimit', { type: 'integer', min: '10000' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:needed', data: noun('workNeeded', { type: 'integer', min: '0' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:report', data: noun('checkReport', { type: 'record', fields: [
		{ key: 'setting', type: { type: 'text' } }, { key: 'currentValue', type: { type: 'integer' } }, { key: 'share', type: { type: 'text', optional: true } },
	] }) },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '檢查', summary: '檢查的上限。' } },
	{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'runLifecycleCheck', title: '跑檢查', params: ['checkKind'], outcomes: checkOutcomes } },
]
const usable = { op: 'if', condition: isReplay, then: { op: 'div', args: [{ noun: 'workLimit' }, int('4')], scale: 0, rounding: 'floor' }, else: { noun: 'workLimit' } }
const checkRule = (set: Readonly<Record<string, unknown>> | undefined, predicate: unknown = { op: 'lte', args: [{ noun: 'workNeeded' }, { formula: 'usableWork' }] }) => ({
	parent: 'tmp:f',
	statement: '用完上限時，寫出設定的名稱和現在的值。',
	anchors: [{ operationId: 'runLifecycleCheck', kind: 'condition', outcome: 'notFinished', predicate: 'workWithinLimit' }, ...(set ? [{ operationId: 'runLifecycleCheck', kind: 'effect', outcome: 'notFinished' }] : [])],
	expression: { formulas: { usableWork: { type: { type: 'integer' }, expression: usable } }, predicates: { workWithinLimit: { predicate } }, ...(set ? { effects: [{ outcome: 'notFinished', set }] } : {}) },
})
const RULE: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:r', data: checkRule({ checkReport: reportSet() }) }

/** 燈：off -turnOn-> on -turnOff-> off。 */
const LAMP = keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never)

type Row = Readonly<{ title: string; values: Readonly<Record<string, unknown>>; expect: Readonly<Record<string, unknown>> }>
const REPLAY_REPORT = { setting: 'SPECDESK_LIFECYCLE_WORK_LIMIT', currentValue: '4000000', share: '1/4' }
const ASSERTION_REPORT = { setting: 'SPECDESK_LIFECYCLE_WORK_LIMIT', currentValue: '4000000' }
const ROWS: readonly Row[] = [
	{ title: '重放用完', values: { workLimit: '4000000', workNeeded: '1000001', checkKind: 'REPLAY' }, expect: { 'outcome': 'notFinished', 'after.checkReport': REPLAY_REPORT } },
	{ title: '判定用完', values: { workLimit: '4000000', workNeeded: '4000001', checkKind: 'ASSERTION' }, expect: { 'outcome': 'notFinished', 'after.checkReport': ASSERTION_REPORT } },
	// 沒有回傳的結果：不用填這一欄。
	{ title: '做完', values: { workLimit: '4000000', workNeeded: '4000000', checkKind: 'ASSERTION' }, expect: { outcome: 'finished' } },
]
const scenario = (rows: readonly Row[] = ROWS, extra: Readonly<{ inputs?: readonly string[]; expects?: readonly unknown[] }> = {}): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: {
	title: '用完上限',
	when: ['跑 {{ref:runLifecycleCheck}}'],
	then: ['結果是 {{value:outcome}}'],
	demonstrates: ['tmp:r'],
	examples: { inputs: extra.inputs ?? ['workLimit', 'workNeeded', 'checkKind'], expects: extra.expects ?? [{ outcome: true }, { after: 'checkReport' }], rows: rows.map(row => ({ ...row, source: 'requirement' })) },
} })

async function workspace(operations: readonly SemanticOperation[]) {
	const { engine, root } = await expressionWorkspace(cleanup)
	const result = await write(engine, operations)
	return { engine, root, ids: result.aliases }
}
type Engine = Awaited<ReturnType<typeof workspace>>['engine']

/** 例子列、錨點、效果和操作的診斷，不含資訊。 */
const pick = (list: readonly ValidationDiagnostic[], prefixes: readonly string[] = ['example.', 'anchor.', 'effect.', 'operation.', 'expression.', 'validation.']) =>
	withoutLifecycleChecks(list).filter(item => item.kind !== 'information' && prefixes.some(prefix => item.code.startsWith(prefix)))
const codes = (list: readonly ValidationDiagnostic[]) => list.map(item => [item.level, item.code, item.path])

async function rowStatuses(engine: Engine, scenarioId: string): Promise<readonly Readonly<Record<string, readonly [string, unknown]>>[]> {
	const view = (await readSemanticNodeById(engine, scenarioId)).view!
	return view.examples!.rows!.map(row => Object.fromEntries(row.expects.map(item => [item.display, [item.status, item.actual] as const])))
}
const withOutcomes = (outcomes: readonly unknown[], base: readonly SemanticOperation[] = CHECK) => base.map((item): SemanticOperation => item.op === 'create' && item.kind === 'operation' ? { ...item, data: { ...item.data as JsonObject, outcomes } as never } : item)

describe('writing and reading returns (acceptance 1)', () => {
	it('takes keys, tmp: aliases and IDs, stores IDs, reads back { id, key } and writes back unchanged', async () => {
		const { engine, ids } = await workspace(withOutcomes([outcome('notFinished', 'failure', { returns: ['checkReport', 'tmp:needed'] }), outcome('finished', 'success')]))
		const id = ids['tmp:op']!
		const data = await stored(engine, 'operation', id)
		const outcomes = data.outcomes as JsonObject[]
		expect(outcomes[0]!.returns).toEqual([ids['tmp:report'], ids['tmp:needed']])
		// 沒有寫的結果不多出欄位。
		expect(Object.hasOwn(outcomes[1]!, 'returns')).toBe(false)
		const shown = (await readSemanticNodeById(engine, id)).view!.node.data as JsonObject
		expect((shown.outcomes as JsonObject[])[0]!.returns).toEqual([{ id: ids['tmp:report'], key: 'checkReport' }, { id: ids['tmp:needed'], key: 'workNeeded' }])
		expect(Object.hasOwn((shown.outcomes as JsonObject[])[1]!, 'returns')).toBe(false)
		await write(engine, [{ op: 'update', id, data: { ...shown, title: '改標題' } }], { [id]: await revisionOf(engine, 'operation', id) })
		expect(await stored(engine, 'operation', id)).toEqual({ ...data, title: '改標題' })
		await write(engine, [{ op: 'update', id, data: { ...data, outcomes: [{ ...outcomes[0]!, returns: [ids['tmp:report']] }, outcomes[1]!] } as never }], { [id]: await revisionOf(engine, 'operation', id) })
		expect(((await stored(engine, 'operation', id)).outcomes as JsonObject[])[0]!.returns).toEqual([ids['tmp:report']])
	})

	it('refuses an empty list, a repeated noun and an unknown key', async () => {
		const attempt = (returns: unknown) => expressionWorkspace(cleanup).then(({ engine }) => refusal(write(engine, withOutcomes([outcome('notFinished', 'failure', { returns }), outcome('finished', 'success')]))))
		expect(await attempt([])).toEqual([['semantic.required', expect.stringMatching(/\/outcomes\/0\/returns$/u)]])
		// 一次寫 `key`、一次寫 `tmp:`：是同一個名詞。
		expect(await attempt(['checkReport', 'tmp:report'])).toEqual([['semantic.duplicate_relation', expect.stringMatching(/\/outcomes\/0\/returns\/1$/u)]])
		expect(await attempt(['noSuchNoun'])).toEqual([['semantic.ref_key_unresolved', expect.stringMatching(/\/outcomes\/0\/returns\/0$/u)]])
		expect(await attempt('checkReport')).toEqual([['semantic.invalid_value', expect.stringMatching(/\/outcomes\/0\/returns$/u)]])
	})

	it('reports a returned target of another kind and a deleted noun like changes', async () => {
		const { engine, ids } = await workspace([...CHECK, RULE])
		const id = ids['tmp:op']!
		const data = await stored(engine, 'operation', id)
		const outcomes = data.outcomes as JsonObject[]
		// `changes` 和 `returns` 同時指到 Feature：兩個位置報一樣的東西。
		await write(engine, [{ op: 'update', id, data: { ...data, outcomes: [{ ...outcomes[0]!, returns: [ids['tmp:f']] }, { ...outcomes[1]!, changes: [ids['tmp:r']] }] } as never }], { [id]: await revisionOf(engine, 'operation', id) })
		expect(codes((await validate(engine)).filter(item => item.code === 'validation.target_kind'))).toEqual([['error', 'validation.target_kind', '/outcomes/0/returns/0'], ['error', 'validation.target_kind', '/outcomes/1/changes/0']])
		await write(engine, [{ op: 'update', id, data }], { [id]: await revisionOf(engine, 'operation', id) })
		const report = ids['tmp:report']!
		await write(engine, [{ op: 'delete', id: report }] as never, { [report]: await revisionOf(engine, 'noun', report) })
		expect(codes((await validate(engine)).filter(item => item.node === id && item.code === 'validation.target_deleted'))).toEqual([['warning', 'validation.target_deleted', '/outcomes/0/returns/0']])
	})
})

describe('a returned noun is neither changed nor a param (acceptance 2)', () => {
	const refused = async (operations: readonly SemanticOperation[]) => {
		const { engine } = await expressionWorkspace(cleanup)
		return refusalOf(write(engine, operations))
	}

	it('refuses it in the changes of any outcome of the operation, saying where', async () => {
		const own = await refused(withOutcomes([outcome('notFinished', 'failure', { changes: ['checkReport'], returns: ['checkReport'] }), outcome('finished', 'success')]))
		expect(own.map(item => item.code)).toEqual(['semantic.operation_returns_changed'])
		const other = await refused(withOutcomes([outcome('notFinished', 'failure', { returns: ['workNeeded', 'checkReport'] }), outcome('finished', 'success', { changes: ['workLimit', 'checkReport'] })]))
		expect(other).toEqual([expect.objectContaining({ code: 'semantic.operation_returns_changed', path: expect.stringMatching(/\/outcomes\/0\/returns\/1$/u) })])
		expect(other[0]!.message).toContain('/outcomes/1/changes/1')
		expect(other[0]!.message).toContain('take it out of one of the two lists')
	})

	it('refuses it as a param, saying where', async () => {
		const found = await refused(withOutcomes([outcome('notFinished', 'failure', { returns: ['checkKind'] }), outcome('finished', 'success')]))
		expect(found).toEqual([expect.objectContaining({ code: 'semantic.operation_returns_param', path: expect.stringMatching(/\/outcomes\/0\/returns\/0$/u) })])
		expect(found[0]!.message).toContain('/params/0')
	})

	it('allows two outcomes to return the same noun, and another operation to change another one, not that one (D515)', async () => {
		const both = withOutcomes([outcome('notFinished', 'failure', { returns: ['checkReport'] }), outcome('finished', 'success', { returns: ['checkReport'] })])
		const save = (changed: string): SemanticOperation => ({ op: 'create', kind: 'operation', data: { key: 'saveReport', title: '存起來', outcomes: [outcome('saved', 'success', { changes: [changed] })] } })
		const errors = async (changed: string) => (await validate((await workspace([...both, save(changed)])).engine)).filter(item => item.level === 'error').map(item => [item.code, item.path])
		expect(await errors('workLimit')).toEqual([])
		// 改的那一項一筆，回傳它的每個結果各一筆。
		expect((await errors('checkReport')).sort()).toEqual(['/outcomes/0/changes/0', '/outcomes/0/returns/0', '/outcomes/1/returns/0'].map(path => ['operation.changes_returned_noun', path]))
	})
})

describe('example rows (acceptance 3, 5)', () => {
	it('checks 427: the returned record follows the effect, and a row whose outcome does not return it leaves the column out', async () => {
		const { engine, ids } = await workspace([...CHECK, RULE, scenario()])
		expect(await rowStatuses(engine, ids['tmp:s']!)).toEqual([
			{ 'outcome': ['consistent', 'notFinished'], 'after.checkReport': ['consistent', REPLAY_REPORT] },
			{ 'outcome': ['consistent', 'notFinished'], 'after.checkReport': ['consistent', ASSERTION_REPORT] },
			{ outcome: ['consistent', 'finished'] },
		])
		expect(pick(await validate(engine))).toEqual([])
		// 錯的值是已知矛盾。
		const wrong = await workspace([...CHECK, RULE, scenario([{ ...ROWS[0]!, expect: { ...ROWS[0]!.expect, 'after.checkReport': ASSERTION_REPORT } }])])
		expect(codes(pick(await validate(wrong.engine)))).toEqual([['advisory', 'example.mismatch', expect.stringMatching(/^\/examples\/rows\/0\/expect\//u)]])
	})

	it('says a returned noun without an effect is expressed but not verified by the model', async () => {
		const { engine } = await workspace([...CHECK, { op: 'create', kind: 'rule', alias: 'tmp:r', data: checkRule(undefined) }, scenario([ROWS[0]!])])
		const found = pick(await validate(engine), ['example.'])
		expect(found.map(item => [item.kind, item.code])).toEqual([['unfinished', 'example.model_unverifiable']])
		expect(found[0]!.message).toContain('in its returns')
	})

	it('has no value after an outcome that does not return it, never the value before', async () => {
		const { engine, ids } = await workspace([...CHECK, RULE, scenario([{ ...ROWS[2]!, expect: { 'outcome': 'finished', 'after.checkReport': ASSERTION_REPORT } }])])
		expect(await rowStatuses(engine, ids['tmp:s']!)).toEqual([{ 'outcome': ['consistent', 'finished'], 'after.checkReport': ['mismatch', null] }])
		const found = pick(await validate(engine))
		expect(found.map(item => [item.kind, item.code])).toEqual([['knownContradiction', 'example.mismatch']])
		expect(found[0]!.message).toContain('the outcome finished does not return checkReport')
	})

	it('takes null for an optional noun that is not returned, and tells how to write a required one', async () => {
		const optional = CHECK.map((item): SemanticOperation => 'alias' in item && item.alias === 'tmp:report' ? { ...item, data: noun('checkReport', { type: 'integer', optional: true }) } as never : item)
		const rule: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:r', data: checkRule({ checkReport: { noun: 'workLimit' } }) }
		const { engine, ids } = await workspace([...optional, rule, scenario([{ ...ROWS[0]!, expect: { 'outcome': 'notFinished', 'after.checkReport': '4000000' } }, { ...ROWS[2]!, expect: { 'outcome': 'finished', 'after.checkReport': null } }])])
		expect((await rowStatuses(engine, ids['tmp:s']!)).map(row => row['after.checkReport'])).toEqual([['consistent', '4000000'], ['consistent', null]])
		const required = await workspace([...CHECK, RULE, scenario([{ ...ROWS[2]!, expect: { 'outcome': 'finished', 'after.checkReport': null } }])])
		const found = pick(await validate(required.engine))
		expect(found.map(item => [item.level, item.code])).toEqual([['error', 'example.value_invalid']])
		expect(found[0]!.message).toContain('leave after.checkReport out of the row')
	})

	it('refuses a returned noun as an input column of a Scenario that tests the operation', async () => {
		const { engine, ids } = await workspace([...CHECK, RULE, scenario([{ ...ROWS[2]!, values: { ...ROWS[2]!.values, checkReport: ASSERTION_REPORT } }], { inputs: ['workLimit', 'workNeeded', 'checkKind', 'checkReport'] })])
		const found = pick(await validate(engine))
		expect(found.map(item => [item.level, item.code, item.path, item.target])).toEqual([['error', 'example.column_kind', '/examples/inputs/3/source', ids['tmp:report']]])
		expect(found[0]!.message).toContain('{ after: "checkReport" }')
	})

	it('reports two effects that compute different returned values for a row', async () => {
		const second: SemanticOperation = { op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '另一條。', anchors: [{ operationId: 'runLifecycleCheck', kind: 'effect', outcome: 'notFinished' }], expression: { effects: [{ outcome: 'notFinished', set: { checkReport: reportSet({ noun: 'workNeeded' }) } }] } } }
		const { engine, ids } = await workspace([...CHECK, RULE, second, scenario([ROWS[0]!])])
		const found = pick(await validate(engine))
		expect(found.map(item => [item.kind, item.code, item.node]).sort()).toEqual([['knownContradiction', 'effect.conflict', ids['tmp:op']], ['knownContradiction', 'example.effect_conflict', ids['tmp:s']]].sort())
	})
})

describe('a returned noun computed by its definition (acceptance 3, 5)', () => {
	/** `shownLimit` 由公式算出，只有 notFinished 回傳它。 */
	const computed = (rows: readonly Row[], extra: readonly SemanticOperation[] = []) => [
		...withOutcomes([outcome('notFinished', 'failure', { returns: ['shownLimit'] }), outcome('finished', 'success')]),
		{ op: 'create', kind: 'noun', alias: 'tmp:shown', data: noun('shownLimit', { type: 'integer' }, { definedBy: { formula: 'usableWork' } }) } as SemanticOperation,
		{ op: 'create', kind: 'rule', alias: 'tmp:r', data: checkRule(undefined) } as SemanticOperation,
		scenario(rows, { expects: [{ outcome: true }, { after: 'shownLimit' }] }),
		...extra,
	]

	it('recomputes it after every outcome, also one that does not return it (D515)', async () => {
		const { engine, ids } = await workspace(computed([
			{ ...ROWS[0]!, expect: { 'outcome': 'notFinished', 'after.shownLimit': '1000000' } },
			{ ...ROWS[2]!, expect: { 'outcome': 'finished', 'after.shownLimit': '4000000' } },
		]))
		expect((await rowStatuses(engine, ids['tmp:s']!)).map(row => row['after.shownLimit'])).toEqual([['consistent', '1000000'], ['consistent', '4000000']])
	})

	it('still refuses an effect that sets it', async () => {
		const operations = computed([]).filter(item => !('alias' in item && item.alias === 'tmp:s')).map((item): SemanticOperation => 'alias' in item && item.alias === 'tmp:r' ? { ...item, data: checkRule({ shownLimit: int('1') }) } as never : item)
		const { engine } = await workspace(operations)
		expect(pick(await validate(engine), ['effect.']).map(item => item.code)).toContain('effect.set_computed')
	})

	it('proves an invariant that reads it after every outcome, also one that does not return it (D515)', async () => {
		const invariant = (key: string): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${key}`, data: { parent: 'tmp:f', statement: `${key}。`, anchors: [{ operationId: 'runLifecycleCheck', kind: 'invariant', outcome: key, predicate: `${key}Positive` }], expression: { predicates: { [`${key}Positive`]: { predicate: { op: 'gte', args: [{ noun: 'shownLimit' }, int('0')] } } } } } })
		const { engine, ids } = await workspace(computed([{ ...ROWS[0]!, expect: { outcome: 'notFinished' } }, { ...ROWS[2]!, expect: { outcome: 'finished' } }], [invariant('notFinished'), invariant('finished')]))
		const index = await indexOf(engine)
		const verdict = async (rule: string) => (await checkOperationInvariant(indexWorld(index), invariantSubject(indexWorld(index), rule, 0)!, indexLifecycleResolver(index))).verdict
		expect(await verdict(ids['tmp:notFinished']!)).toMatchObject({ status: 'proved' })
		expect(await verdict(ids['tmp:finished']!)).toMatchObject({ status: 'proved' })
		const evidence = (await computeCoverage(index)).rows.flatMap(row => row.evidence.filter(item => item.kind === 'invariant_anchor').map(item => [row.nodeId, item.level]))
		expect(evidence.sort()).toEqual([[ids['tmp:notFinished'], 'proved'], [ids['tmp:finished'], 'proved']].sort())
	})
})

describe('nothing reads a returned noun before the operation (acceptance 4)', () => {
	it('blocks an effect on a noun in neither list, and accepts one in returns', async () => {
		const { engine, ids } = await workspace([...CHECK, { op: 'create', kind: 'rule', alias: 'tmp:r', data: checkRule({ checkReport: reportSet(), workNeeded: int('0') }) }])
		const found = pick(await validate(engine), ['effect.'])
		expect(codes(found)).toEqual([['error', 'effect.change_unlisted', `/expression/effects/0/set/${ids['tmp:needed']}`]])
		expect(found[0]!.message).toContain('neither that outcome\'s changes nor its returns')
	})

	it('keeps the message of an operation without returns', async () => {
		const { engine } = await workspace([...withOutcomes([outcome('notFinished', 'failure'), outcome('finished', 'success')]), { op: 'create', kind: 'rule', data: checkRule({ workNeeded: int('0') }) }])
		const [found] = pick(await validate(engine), ['effect.change_unlisted'])
		expect(found!.message).toContain('which is not in that outcome\'s changes; add it to the changes of notFinished')
		expect(found!.message).not.toContain('returns')
	})

	const reading = { op: 'eq', args: [{ noun: 'checkReport', follow: ['currentValue'] }, { noun: 'workLimit' }] }

	it('blocks a condition Predicate that reads it, directly or through a formula', async () => {
		const direct = await workspace([...CHECK, { op: 'create', kind: 'rule', alias: 'tmp:r', data: checkRule({ checkReport: reportSet() }, reading) }])
		const found = pick(await validate(direct.engine), ['anchor.operation', 'effect.reads'])
		expect(found.map(item => [item.level, item.code, item.path, item.target])).toEqual([['error', 'anchor.operation_reads_returned_noun', '/anchors/0/predicate', direct.ids['tmp:report']]])
		expect(found[0]!.message).toContain('Read what checkReport is computed from instead')
		const rule = checkRule({ checkReport: reportSet() }, { op: 'gte', args: [{ formula: 'seen' }, int('0')] })
		const through = await workspace([...CHECK, { op: 'create', kind: 'rule', data: { ...rule, expression: { ...rule.expression, formulas: { ...rule.expression.formulas, seen: { type: { type: 'integer' }, expression: { noun: 'checkReport', follow: ['currentValue'] } } } } } }])
		expect(codes(pick(await validate(through.engine), ['anchor.operation']))).toEqual([['error', 'anchor.operation_reads_returned_noun', '/anchors/0/predicate']])
	})

	it('blocks a permission whose Predicate reads it through a noun with definedBy, but not a computed noun it returns itself (D515)', async () => {
		const { engine, ids } = await workspace([
			...withOutcomes([outcome('notFinished', 'failure', { returns: ['checkReport', 'shownLimit'] }), outcome('finished', 'success')]),
			RULE,
			{ op: 'create', kind: 'noun', alias: 'tmp:shown', data: noun('shownLimit', { type: 'integer' }, { definedBy: { formula: 'usableWork' } }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:seen', data: noun('seenValue', { type: 'integer' }, { definedBy: { formula: 'seenFormula' } }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:p', data: { parent: 'tmp:f', statement: '權限。', anchors: [{ operationId: 'runLifecycleCheck', kind: 'permission', outcome: 'notFinished', predicate: 'allowed' }], expression: {
				formulas: { seenFormula: { type: { type: 'integer' }, expression: { noun: 'checkReport', follow: ['currentValue'] } } },
				predicates: { allowed: { predicate: { op: 'gte', args: [{ noun: 'seenValue' }, { noun: 'shownLimit' }] } } },
			} } },
		])
		const found = pick(await validate(engine), ['anchor.operation'])
		expect(found.map(item => [item.code, item.path, item.target])).toEqual([['anchor.operation_reads_returned_noun', '/anchors/0/predicate', ids['tmp:report']]])
	})

	it('blocks a decision table that decides the outcome from it', async () => {
		const { engine, ids } = await workspace([
			...withOutcomes([outcome('notFinished', 'failure', { returns: ['retry'] }), outcome('finished', 'success')]),
			{ op: 'create', kind: 'noun', alias: 'tmp:retry', data: noun('retry', { type: 'boolean' }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:t', data: { parent: 'tmp:f', statement: '表。', anchors: [{ operationId: 'runLifecycleCheck', kind: 'condition' }], decisionTable: { key: 'decides', inputs: ['retry'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
				{ key: 'again', when: { retry: true }, then: { result: 'notFinished' } }, { key: 'once', when: { retry: false }, then: { result: 'finished' } },
			] } } },
		])
		expect(pick(await validate(engine), ['anchor.operation']).map(item => [item.level, item.code, item.path, item.target])).toEqual([['error', 'anchor.operation_reads_returned_noun', '/anchors/0', ids['tmp:retry']]])
	})

	it('blocks a condition that reads it through a noun computed by a decision table output', async () => {
		const { engine, ids } = await workspace([
			...withOutcomes([outcome('notFinished', 'failure', { returns: ['retry'] }), outcome('finished', 'success')]),
			{ op: 'create', kind: 'noun', alias: 'tmp:retry', data: noun('retry', { type: 'boolean' }) },
			{ op: 'create', kind: 'noun', data: noun('allowed', { type: 'boolean' }, { definedBy: { output: 'allows.ok' } }) },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '表。', decisionTable: { key: 'allows', inputs: ['retry'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
				{ key: 'y', when: { retry: true }, then: { ok: true } }, { key: 'n', when: { retry: false }, then: { ok: false } },
			] } } },
			{ op: 'create', kind: 'rule', data: checkRule(undefined, { op: 'eq', args: [{ noun: 'allowed' }, { literal: { type: 'boolean', value: true } }] }) },
		])
		expect(pick(await validate(engine), ['anchor.operation']).map(item => [item.level, item.code, item.path, item.target])).toEqual([['error', 'anchor.operation_reads_returned_noun', '/anchors/0/predicate', ids['tmp:retry']]])
	})

	it('blocks an effect that reads it, but not one that only writes it; a list map reads its own items', async () => {
		const { engine, ids } = await workspace([
			...withOutcomes([outcome('notFinished', 'failure', { returns: ['checkReport', 'total', 'steps'] }), outcome('finished', 'success')]),
			{ op: 'create', kind: 'noun', alias: 'tmp:total', data: noun('total', { type: 'integer' }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:steps', data: noun('steps', { type: 'list', maxItems: 3, fields: [{ key: 'done', type: { type: 'boolean' } }] }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: checkRule({ checkReport: reportSet(), total: { noun: 'checkReport', follow: ['currentValue'] }, steps: { op: 'map', set: { done: { literal: { type: 'boolean', value: true } } } } }) },
		])
		const found = pick(await validate(engine), ['effect.reads'])
		expect(found.map(item => [item.level, item.code, item.target]).sort()).toEqual([ids['tmp:report'], ids['tmp:steps']].map(id => ['error', 'effect.reads_returned_noun', id]).sort())
		expect(found.every(item => item.path.startsWith('/expression/effects/0/set/'))).toBe(true)
		expect(found.find(item => item.target === ids['tmp:report'])!.path).toContain(ids['tmp:total'])
	})
})

describe('checking the conclusions on the model (acceptance 6)', () => {
	/** `receipt` 是回傳的收據金額；`credit` 是存下來的餘額，可以是負的。 */
	const PAY = (outcomes: readonly unknown[] = [outcome('paid', 'success', { returns: ['receipt'] }), outcome('refused', 'failure')], receiptType: unknown = { type: 'integer', min: '0', max: '100' }): readonly SemanticOperation[] => [
		{ op: 'create', kind: 'noun', alias: 'tmp:amount', data: noun('amount', { type: 'integer', min: '0', max: '100' }) },
		{ op: 'create', kind: 'noun', alias: 'tmp:credit', data: noun('credit', { type: 'integer', min: '-5', max: '100' }) },
		{ op: 'create', kind: 'noun', alias: 'tmp:receipt', data: noun('receipt', receiptType) },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '付款', summary: '付款。' } },
		{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'pay', title: '付款', params: ['amount'], outcomes } },
		{ op: 'create', kind: 'rule', alias: 'tmp:c', data: { parent: 'tmp:f', statement: '金額要在十以上。', anchors: [{ operationId: 'pay', kind: 'condition', outcome: 'refused', predicate: 'enough' }], expression: { predicates: { enough: { predicate: { op: 'gte', args: [{ noun: 'amount' }, int('10')] } } } } } },
	]
	const effect = (alias: string, set: unknown): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias}。`, anchors: [{ operationId: 'pay', kind: 'effect', outcome: 'paid' }], expression: { effects: [{ outcome: 'paid', set: { receipt: set } }] } } })
	const invariant = (predicate: unknown, at = 'paid'): SemanticOperation => ({ op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:f', statement: '之後成立。', anchors: [{ operationId: 'pay', kind: 'invariant', outcome: at, predicate: 'after' }], expression: { predicates: { after: { predicate } } } } })
	const conclusions = async (engine: Engine) => pick(await validate(engine), ['effect.conflict', 'anchor.effect_breaks', 'anchor.invariant_proof', 'anchor.invariant_vacuous'])
	const verdict = async (engine: Engine, ids: Readonly<Record<string, string>>) => {
		const index = await indexOf(engine)
		return (await checkOperationInvariant(indexWorld(index), invariantSubject(indexWorld(index), ids['tmp:inv']!, 0)!, indexLifecycleResolver(index))).verdict
	}

	it('compares two effects on a returned noun', async () => {
		const different = await workspace([...PAY(), effect('tmp:a', { noun: 'amount' }), effect('tmp:b', { op: 'add', args: [{ noun: 'amount' }, int('1')] })])
		expect((await conclusions(different.engine)).map(item => [item.kind, item.code, item.path, item.target])).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/0', different.ids['tmp:receipt']]])
		const same = await workspace([...PAY(), effect('tmp:a', { noun: 'amount' }), effect('tmp:b', { op: 'add', args: [int('0'), { noun: 'amount' }] })])
		expect(await conclusions(same.engine)).toEqual([])
	})

	it('proves an invariant from the returned value after the effect', async () => {
		const { engine, ids } = await workspace([...PAY(), effect('tmp:a', { noun: 'amount' }), invariant({ op: 'gte', args: [{ noun: 'receipt' }, int('10')] })])
		expect(await verdict(engine, ids)).toEqual({ status: 'proved' })
		expect(await conclusions(engine)).toEqual([])
	})

	it('finds an effect that breaks the invariant, without showing a value of the returned noun before the operation', async () => {
		const { engine, ids } = await workspace([...PAY(), effect('tmp:a', { noun: 'amount' }), invariant({ op: 'lte', args: [{ noun: 'receipt' }, int('50')] })])
		const found = await conclusions(engine)
		expect(found.map(item => [item.kind, item.code, item.path])).toEqual([['knownContradiction', 'anchor.effect_breaks_invariant', '/anchors/0']])
		const before = found[0]!.message.split(' become ')[0]!
		expect(before).toContain(ids['tmp:amount'])
		expect(before).not.toContain(ids['tmp:receipt'])
		expect(before).not.toContain('before the operation')
	})

	it('does not prove an invariant only because it is assumed to hold before the operation', async () => {
		// 收據是 0，餘額可以是負的：操作之後 `receipt <= credit` 在餘額是負的時不成立。把「操作前 receipt <= credit」當前提的話，收據不小於 0 會推出餘額不是負的，就會證出錯的成立。
		const { engine, ids } = await workspace([...PAY(), effect('tmp:a', int('0')), invariant({ op: 'lte', args: [{ noun: 'receipt' }, { noun: 'credit' }] })])
		expect(await verdict(engine, ids)).toMatchObject({ status: 'incomplete', reason: expect.stringContaining('receipt, which the operation returns and which belongs to that one call') })
		expect((await conclusions(engine)).map(item => [item.kind, item.code])).toEqual([['checkIncomplete', 'anchor.invariant_proof_incomplete']])
	})

	/** `receipt := 5`，金額可以是 0：`receipt <= amount` 在金額小於 5 時不成立。沒有前提條件。 */
	const CHARGE = (extra: readonly SemanticOperation[] = [], receipt = '5', holds: unknown = { op: 'lte', args: [{ noun: 'receipt' }, { noun: 'amount' }] }): readonly SemanticOperation[] => [
		...PAY(undefined, { type: 'integer', min: '5', max: '100' }).filter(item => (item as { alias?: string }).alias !== 'tmp:c'),
		effect('tmp:a', int(receipt)),
		invariant(holds),
		...extra,
	]
	const statusOf = async (operations: readonly SemanticOperation[]) => {
		const { engine, root, ids } = await workspace(operations)
		return { engine, root, ids, found: await conclusions(engine), verdict: await verdict(engine, ids) }
	}
	const onPay = (kind: string, extra: Readonly<Record<string, unknown>>, rest: Readonly<Record<string, unknown>> = {}) => ({ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: `${kind}。`, anchors: [{ operationId: 'pay', kind, ...extra }], ...rest } }) as unknown as SemanticOperation

	it('reports a known contradiction when everything it reads belongs to this one call', async () => {
		const below = await statusOf(CHARGE())
		expect(below.found.map(item => [item.kind, item.code, item.path])).toEqual([['knownContradiction', 'anchor.effect_breaks_invariant', '/anchors/0']])
		expect(below.verdict).toMatchObject({ status: 'counterexample' })
		// 收據最多 100：不管什麼輸入都不成立。以前加上「操作前就成立」的前提時沒有這種輸入，只報檢查沒有完成。
		const never = await statusOf(CHARGE([], '5', { op: 'gt', args: [{ noun: 'receipt' }, int('200')] }))
		expect(never.found.map(item => [item.kind, item.code])).toEqual([['knownContradiction', 'anchor.effect_breaks_invariant']])
		// 條件也只讀參數。
		const conditioned = await statusOf(CHARGE([onPay('condition', { outcome: 'refused', predicate: 'enough' }, { expression: { predicates: { enough: { predicate: { op: 'gte', args: [{ noun: 'amount' }, int('3')] } } } } })]))
		expect(conditioned.found.map(item => item.kind)).toEqual(['knownContradiction'])
		// 條件排除了反例時照樣證明成立。
		expect((await statusOf(CHARGE([onPay('condition', { outcome: 'refused', predicate: 'enough' }, { expression: { predicates: { enough: { predicate: { op: 'gte', args: [{ noun: 'amount' }, int('5')] } } } } })]))).verdict).toEqual({ status: 'proved' })
	})

	it('stays unfinished as soon as stored data is read, or what is read cannot be told', async () => {
		const reasons = { status: 'incomplete', reason: expect.stringContaining('nothing is assumed about the Predicate before the operation') }
		const low = { op: 'gte', args: [{ noun: 'credit' }, int('0')] }
		// 條件讀存下來的餘額。
		const condition = await statusOf(CHARGE([onPay('condition', { outcome: 'refused', predicate: 'covered' }, { expression: { predicates: { covered: { predicate: low } } } })]))
		expect(condition.verdict).toMatchObject(reasons)
		expect(condition.found.map(item => [item.kind, item.code])).toEqual([['checkIncomplete', 'anchor.invariant_proof_incomplete']])
		// `effect` 讀存下來的餘額。
		const read = await statusOf(CHARGE().map((item): SemanticOperation => (item as { alias?: string }).alias === 'tmp:a' ? effect('tmp:a', { op: 'if', condition: low, then: int('5'), else: int('5') }) : item))
		expect(read.verdict).toMatchObject(reasons)
		// 決定結果的表讀存下來的餘額，或讀 Lifecycle 的狀態。
		const table = (inputs: readonly unknown[], cells: readonly Readonly<Record<string, unknown>>[]) => onPay('condition', {}, { decisionTable: { key: 'decides', inputs, outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: cells.map((when, at) => ({ key: `r${at}`, when, then: { result: at === 0 ? 'paid' : 'refused' } })) } })
		expect((await statusOf(CHARGE([table(['credit'], [{ credit: { gte: '0' } }, { credit: { lt: '0' } }])]))).verdict).toMatchObject(reasons)
		expect((await statusOf(CHARGE([table(['amount'], [{ amount: { gte: '3' } }, { amount: { lt: '3' } }])]))).verdict).toMatchObject({ status: 'counterexample' })
		const lamp: SemanticOperation = { op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP }
		expect((await statusOf(CHARGE([lamp, onPay('condition', { outcome: 'refused', predicate: 'isOn' }, { expression: { predicates: { isOn: { predicate: { state: { lifecycleId: 'tmp:lamp' }, in: ['on'] } } } } })]))).verdict).toMatchObject(reasons)
		// 只有文字的條件：不知道它看什麼。
		expect((await statusOf(CHARGE([onPay('condition', { outcome: 'refused' })]))).verdict).toMatchObject(reasons)
		// 參數也列在 `changes`：是存下來的資料。
		expect((await statusOf(CHARGE().map((item): SemanticOperation => (item as { alias?: string }).alias === 'tmp:op' ? { ...item, data: { ...(item as { data: JsonObject }).data, outcomes: [outcome('paid', 'success', { returns: ['receipt'] }), outcome('refused', 'failure', { changes: ['amount'] })] } } as never : item))).verdict).toMatchObject(reasons)
	})

	it('stays unfinished when a condition reads the output of a table that reads a Lifecycle', async () => {
		const limited = (inputs: readonly unknown[], cells: readonly Readonly<Record<string, unknown>>[]) => CHARGE([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP },
			{ op: 'create', kind: 'noun', data: noun('limit', { type: 'integer', min: '0', max: '9' }, { definedBy: { output: 'limits.value' } }) },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '表。', decisionTable: { key: 'limits', inputs, outputs: [{ key: 'value', type: { type: 'integer', min: '0', max: '9' } }], hitPolicy: 'unique', rules: cells.map((when, at) => ({ key: `r${at}`, when, then: { value: String(at) } })) } } },
			onPay('condition', { outcome: 'refused', predicate: 'enough' }, { expression: { predicates: { enough: { predicate: { op: 'gte', args: [{ noun: 'amount' }, { noun: 'limit' }] } } } } }),
		] as unknown as readonly SemanticOperation[])
		expect((await statusOf(limited(['amount'], [{ amount: { lt: '50' } }, { amount: { gte: '50' } }]))).verdict).toMatchObject({ status: 'counterexample' })
		expect((await statusOf(limited([{ lifecycleId: 'tmp:lamp' }], [{ lamp: 'off' }, { lamp: 'on' }]))).verdict).toMatchObject({ status: 'incomplete', reason: expect.stringContaining('nothing is assumed about the Predicate before the operation') })
	})

	it('stays unfinished when it cannot be told whether another outcome is replaced by this one', async () => {
		// `refused` 的事件不可用時換成 `closed`。那份 Lifecycle 不存在時，不知道哪些呼叫換成 `closed`。
		const closed = (events: boolean) => CHARGE([onPay('condition', { outcome: 'refused', predicate: 'enough' }, { expression: { predicates: { enough: { predicate: { op: 'gte', args: [{ noun: 'amount' }, int('3')] } } } } })]).map((item): SemanticOperation => {
			const alias = (item as { alias?: string }).alias
			if (alias === 'tmp:op') return { ...item, data: { ...(item as { data: JsonObject }).data, outcomes: [outcome('refused', 'failure', events ? { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'closed' }] } : {}), outcome('closed', 'failure', { returns: ['receipt'] }), outcome('paid', 'success', { returns: ['receipt'] })] } } as never
			return item
		})
		const lamp: SemanticOperation = { op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP }
		const premise = async (engine: Engine, key: string, ids: Readonly<Record<string, string>>) => {
			const index = await indexOf(engine)
			const operation = indexWorld(index).operation(ids['tmp:op']!)!
			return outcomePremise(indexWorld(index), operation.id, operation.outcomes.find(item => item.key === key)!.id, indexLifecycleResolver(index))
		}
		const { engine, root, ids } = await workspace([lamp, ...closed(true)])
		expect(await premise(engine, 'closed', ids)).not.toHaveProperty('unread')
		await rm(join(root, 'semantic', 'lifecycles', `${ids['tmp:lamp']}.json`))
		clearDerivedIndexCache()
		expect(await premise(engine, 'closed', ids)).toMatchObject({ status: 'complete', unread: true })
		expect(await premise(engine, 'paid', ids)).not.toHaveProperty('unread')
	})

	it('stays unfinished when a param refers to a stored list: which identities exist is stored data', async () => {
		const holds = { op: 'any', args: [{ op: 'lte', args: [{ noun: 'receipt' }, { noun: 'amount' }] }, { op: 'subset', args: [{ noun: 'chosen' }, { noun: 'other' }] }] }
		const of = (type: unknown) => [
			{ op: 'create', kind: 'noun', data: noun('shops', { type: 'list', maxItems: 3, identity: 'code', fields: [{ key: 'code', type: { type: 'integer', min: '0', max: '9' } }] }) },
			...['chosen', 'other'].map(key => ({ op: 'create', kind: 'noun', data: noun(key, { type: 'set', of: type, maxItems: 2 }) })),
			...CHARGE([], '5', holds).map(item => (item as { alias?: string }).alias === 'tmp:op' ? { ...item, data: { ...(item as { data: JsonObject }).data, params: ['amount', 'chosen', 'other'] } } : item),
		] as unknown as readonly SemanticOperation[]
		expect((await statusOf(of({ type: 'integer', min: '0', max: '9' }))).verdict).toMatchObject({ status: 'counterexample' })
		expect((await statusOf(of({ type: 'ref', list: 'shops' }))).verdict).toMatchObject({ status: 'incomplete', reason: expect.stringContaining('nothing is assumed about the Predicate before the operation') })
	})

	it('follows definitions and table outputs to what they read', async () => {
		const reasons = { status: 'incomplete', reason: expect.stringContaining('nothing is assumed about the Predicate before the operation') }
		const limit = (of: string): readonly SemanticOperation[] => [
			{ op: 'create', kind: 'noun', data: noun('limit', { type: 'integer', min: '0', max: '9' }, { definedBy: { output: 'limits.value' } }) },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '表。', decisionTable: { key: 'limits', inputs: [of], outputs: [{ key: 'value', type: { type: 'integer', min: '0', max: '9' } }], hitPolicy: 'unique', rules: [
				{ key: 'low', when: { [of]: { lt: '10' } }, then: { value: '2' } }, { key: 'high', when: { [of]: { gte: '10' } }, then: { value: '9' } },
			] } } },
		]
		const holds = { op: 'lte', args: [{ noun: 'receipt' }, { noun: 'limit' }] }
		expect((await statusOf(CHARGE(limit('amount'), '5', holds))).verdict).toMatchObject({ status: 'counterexample' })
		expect((await statusOf(CHARGE(limit('credit'), '5', holds))).verdict).toMatchObject(reasons)
	})

	it('replays the counterexample on other content: broken where the same call breaks it, fine where it was fixed', async () => {
		// 收據可以是 0，改成回傳金額本身才不會超出它的範圍。
		const { engine, root, ids, found } = await statusOf(CHARGE().map((item): SemanticOperation => (item as { alias?: string }).alias === 'tmp:receipt' ? { op: 'create', kind: 'noun', alias: 'tmp:receipt', data: noun('receipt', { type: 'integer', min: '0', max: '100' }) } : item))
		const index = await indexOf(engine)
		const replayed = async (other: Awaited<ReturnType<typeof indexOf>>) => {
			const subject = replaySubject(found[0]!, indexWorld(index), indexWorld(other))
			return subject && replayClaim(indexWorld(other), subject, () => indexLifecycleResolver(other))
		}
		expect(found[0]!.sampling?.inputs).toHaveProperty(ids['tmp:amount']!)
		expect(await replayed(index)).toBe('broken')
		const file = join(root, 'semantic', 'rules', `${ids['tmp:a']}.json`)
		const set = async (value: unknown) => {
			const rule = JSON.parse(await readFile(file, 'utf8')) as { expression: { effects: JsonObject[] } }
			rule.expression.effects[0]!.set = { [ids['tmp:receipt']!]: value } as JsonObject
			await writeFile(file, JSON.stringify(rule))
			clearDerivedIndexCache()
			return replayed(await indexOf(engine))
		}
		// 另一種寫法、同樣的錯：同一組輸入照樣違反。回傳金額本身時，同一組輸入不再違反。
		expect(await set({ op: 'add', args: [int('5'), int('0')] })).toBe('broken')
		expect(await set({ noun: ids['tmp:amount']! })).toBe('holds')
	})

	it('does not compare two effects when one reads a noun the operation returns', async () => {
		// 兩個 `effect` 在任取的 receipt 上不同；操作前沒有 receipt，不能說是矛盾，也不能說一致。
		const { engine } = await workspace([...PAY(), effect('tmp:a', { noun: 'receipt' }), effect('tmp:b', { noun: 'amount' })])
		const index = await indexOf(engine)
		const [subject] = effectConflictSubjects(indexWorld(index), (await workspaceOperation(index)))
		expect((await checkEffectConflict(indexWorld(index), subject!, indexLifecycleResolver(index))).verdict).toMatchObject({ status: 'incomplete', reason: expect.stringContaining('has no value before it') })
		expect((await conclusions(engine)).map(item => item.code)).toEqual(['effect.conflict_check_incomplete'])
	})
	const workspaceOperation = async (index: Awaited<ReturnType<typeof indexOf>>) => index.resources.find(item => item.kind === 'operation')!.id

	it('does not prove an invariant that reads a noun this outcome does not return, or returns without an effect', async () => {
		const always = { op: 'gte', args: [{ noun: 'receipt' }, int('0')] }
		// `receipt` 的型別保證不小於 0：拿操作前的值來證一定成立。
		const absent = await workspace([...PAY(), effect('tmp:a', { noun: 'amount' }), invariant(always, 'refused')])
		expect(await verdict(absent.engine, absent.ids)).toMatchObject({ status: 'skipped', reason: 'unverifiable', detail: expect.stringContaining('the outcome refused does not return') })
		const uncomputed = await workspace([...PAY(), invariant(always)])
		expect(await verdict(uncomputed.engine, uncomputed.ids)).toMatchObject({ status: 'skipped', reason: 'unverifiable', detail: expect.stringContaining('in its returns and no effect computes') })
	})

	it('does not prove an invariant that reads it through a decision table output', async () => {
		const { engine, ids } = await workspace([
			...PAY([outcome('paid', 'success', { returns: ['receipt'] }), outcome('refused', 'failure')], { type: 'boolean' }),
			effect('tmp:a', { literal: { type: 'boolean', value: true } }),
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '表。', decisionTable: { key: 'level', inputs: ['receipt'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
				{ key: 'y', when: { receipt: true }, then: { ok: true } }, { key: 'n', when: { receipt: false }, then: { ok: true } },
			] } } },
			invariant({ op: 'eq', args: [{ output: 'level.ok' }, { literal: { type: 'boolean', value: true } }] }),
		])
		expect(await verdict(engine, ids)).toMatchObject({ status: 'skipped', reason: 'unverifiable' })
	})

	it('concludes nothing when a condition or an effect reads the returned noun before the operation', async () => {
		// 條件讀 receipt：把它當成操作前的值，才會推出 amount 至少是 60、證出成立。
		const condition = await workspace([
			...PAY(),
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '讀回傳的。', anchors: [{ operationId: 'pay', kind: 'condition', outcome: 'refused', predicate: 'big' }], expression: { predicates: { big: { predicate: { op: 'all', args: [{ op: 'gte', args: [{ noun: 'receipt' }, int('60')] }, { op: 'gte', args: [{ noun: 'amount' }, { noun: 'receipt' }] }] } } } } } },
			effect('tmp:a', { noun: 'amount' }),
			invariant({ op: 'gte', args: [{ noun: 'receipt' }, int('60')] }),
		] as unknown as readonly SemanticOperation[])
		expect(await verdict(condition.engine, condition.ids)).toMatchObject({ status: 'incomplete' })
		const reads = await workspace([...PAY(), effect('tmp:a', { noun: 'receipt' }), invariant({ op: 'gte', args: [{ noun: 'receipt' }, int('0')] })])
		expect(await verdict(reads.engine, reads.ids)).toMatchObject({ status: 'incomplete' })
	})

	it('keeps the invariant examples honest: a row whose outcome does not return the noun is left out', async () => {
		const row = (title: string, amount: string, expected: string) => ({ title, source: 'requirement', values: { amount }, expect: { outcome: expected } })
		const { engine, ids } = await workspace([...PAY(), effect('tmp:a', { noun: 'amount' }), invariant({ op: 'gte', args: [{ noun: 'receipt' }, int('0')] }, 'refused'), { op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '付款', when: ['呼叫 {{ref:pay}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:inv'], examples: { inputs: ['amount'], expects: [{ outcome: true }], rows: [row('付', '20', 'paid'), row('太少', '5', 'refused')] } } }])
		const report = await computeCoverage(await indexOf(engine))
		expect(report.rows.find(item => item.nodeId === ids['tmp:inv'])!.evidence.filter(item => item.kind === 'invariant_anchor')).toEqual([])
		expect((await validate(engine)).filter(item => item.code === 'example.invariant_out_of_scope').map(item => item.message)).toEqual([expect.stringContaining('the outcome refused does not return receipt')])
	})

	it('says in the evidence that nothing is assumed about the Predicate before the operation', async () => {
		const { engine, ids } = await workspace([...PAY(), effect('tmp:a', { noun: 'amount' }), invariant({ op: 'gte', args: [{ noun: 'receipt' }, int('10')] }), { op: 'create', kind: 'scenario', data: { title: '付款', when: ['呼叫 {{ref:pay}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:inv'], examples: { inputs: ['amount'], expects: [{ outcome: true }, { after: 'receipt' }], rows: [{ title: '付', source: 'requirement', values: { amount: '20' }, expect: { 'outcome': 'paid', 'after.receipt': '20' } }] } } }])
		const [evidence] = (await computeCoverage(await indexOf(engine))).rows.find(item => item.nodeId === ids['tmp:inv'])!.evidence.filter(item => item.kind === 'invariant_anchor')
		expect(evidence).toMatchObject({ level: 'proved' })
		expect(evidence!.claim).not.toContain('satisfies the Predicate before the operation')
		expect(evidence!.assumptions.join(' ')).toContain('nothing is assumed about the Predicate before the operation')
		expect(evidence!.assumptions.join(' ')).not.toContain('the Predicate holds before the operation')
	})
})

describe('a returned noun is not changed by the operation (acceptance 4)', () => {
	// 讀 `hasPower` 的 guard 由操作的結果推出（D463 (4)）。
	const lamp = (listed: 'returns' | 'changes') => workspace([
		{ op: 'create', kind: 'noun', alias: 'tmp:power', data: noun('hasPower', { type: 'boolean' }) },
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '燈', summary: '燈。' } },
		{ op: 'create', kind: 'operation', data: { key: 'turnOnLamp', title: '開燈', outcomes: [outcome('lit', 'success', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'refused' }] }), outcome('refused', 'failure')] } },
		{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '有電才能開。', anchors: [{ operationId: 'turnOnLamp', kind: 'condition', outcome: 'refused', predicate: 'powered' }], expression: { predicates: { powered: { predicate: { op: 'eq', args: [{ noun: 'hasPower' }, { literal: { type: 'boolean', value: true } }] } } } } } },
		{ op: 'create', kind: 'operation', data: { key: 'readMeter', title: '讀電表', outcomes: [outcome('read', 'success', { [listed]: ['hasPower'] })] } },
	] as unknown as readonly SemanticOperation[])

	it('is not listed as a value a guard reads and an operation changes', async () => {
		const mentions = async (listed: 'returns' | 'changes') => (await validate((await lamp(listed)).engine)).filter(item => item.code === 'lifecycle.guard_value_changed_by_operation').length
		// `changes` 的對照：同一份內容會提醒。
		expect(await mentions('changes')).toBe(1)
		expect(await mentions('returns')).toBe(0)
	})
})

describe('handoff, Impact and focused validation (acceptance 7)', () => {
	it('expands the returned nouns and lists them as dependencies of the operation', async () => {
		const { engine, ids } = await workspace([...CHECK, { op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '只有文字。', anchors: [{ operationId: 'runLifecycleCheck', kind: 'condition', outcome: 'notFinished' }] } }])
		const index = await indexOf(engine)
		const expansion = expandHandoffScope(index, ids['tmp:f']!)
		expect(expansion.definitions.map(item => item.id)).toEqual(expect.arrayContaining([ids['tmp:op'], ids['tmp:kind'], ids['tmp:report']]))
		const definition = handoffDefinitions(index, expansion, id => id).find(item => item.ref === ids['tmp:op'])!
		expect([...definition.dependencies].sort()).toEqual([ids['tmp:kind']!, ids['tmp:report']!].sort())
	})

	it('reaches the example rows from a change of the returned noun and of returns; reordering returns is no change', async () => {
		const outcomes = [outcome('notFinished', 'failure', { returns: ['checkReport', 'extra'] }), outcome('finished', 'success')]
		const { engine, ids } = await workspace([
			...withOutcomes(outcomes),
			{ op: 'create', kind: 'noun', alias: 'tmp:extra', data: noun('extra', { type: 'boolean' }) },
			RULE,
			scenario([{ ...ROWS[2]!, expect: { outcome: 'finished' } }], { expects: [{ outcome: true }] }),
		])
		const op = ids['tmp:op']!
		const extra = ids['tmp:extra']!
		const base = await indexOf(engine)
		expect(operationDependencies(await stored(engine, 'operation', op))).toEqual([ids['tmp:kind']!, ids['tmp:report']!, extra].sort())
		const affectedRows = async (changed: string, before: typeof base) => computeImpact(await indexOf(engine), [changed], PRODUCT_IMPACT_POLICY, new Set(), before).filter(node => node.kind === EXAMPLE_ROW_KIND).length
		// `extra` 只出現在 `returns`：改它的型別，沿操作讓例子列受影響。
		const nounData = await stored(engine, 'noun', extra)
		await write(engine, [{ op: 'update', id: extra, data: { ...nounData, type: { type: 'integer' } } }], { [extra]: await revisionOf(engine, 'noun', extra) })
		expect(await affectedRows(extra, base)).toBe(1)
		// 換順序：操作的值不變。
		const second = await indexOf(engine)
		const data = await stored(engine, 'operation', op)
		const list = data.outcomes as JsonObject[]
		const update = async (returns: readonly string[]) => write(engine, [{ op: 'update', id: op, data: { ...data, outcomes: [{ ...list[0]!, returns }, list[1]!] } as never }], { [op]: await revisionOf(engine, 'operation', op) })
		await update([...list[0]!.returns as string[]].reverse())
		const reordered = await indexOf(engine)
		expect(((await stored(engine, 'operation', op)).outcomes as JsonObject[])[0]!.returns).toEqual([extra, ids['tmp:report']])
		expect(operationValue(reordered, op)).toBe(operationValue(second, op))
		expect(semanticDiff(second, reordered, PRODUCT_IMPACT_POLICY).nodes).toEqual([])
		// 拿掉一個：操作的值改變，例子列受影響。
		await update([ids['tmp:report']!])
		expect(operationValue(await indexOf(engine), op)).not.toBe(operationValue(second, op))
		expect(await affectedRows(op, second)).toBe(1)
		expect(semanticDiff(second, await indexOf(engine), PRODUCT_IMPACT_POLICY).nodes.map(node => [node.id, node.status])).toEqual([[op, 'modified']])
	})

	it('finds the same problems when only the Rule or the Scenario is validated', async () => {
		const { engine, ids } = await workspace([
			...withOutcomes([outcome('notFinished', 'failure', { returns: ['checkReport', 'baseLimit'] }), outcome('finished', 'success')]),
			{ op: 'create', kind: 'noun', data: noun('baseLimit', { type: 'integer' }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:seen', data: noun('seenLimit', { type: 'integer' }, { definedBy: { formula: 'limitFormula' } }) },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '看到的上限。', expression: { formulas: { limitFormula: { type: { type: 'integer' }, expression: { noun: 'baseLimit' } } } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: checkRule({ checkReport: reportSet({ noun: 'seenLimit' }) }, { op: 'lte', args: [{ noun: 'workNeeded' }, { noun: 'seenLimit' }] }) },
			scenario([{ ...ROWS[2]!, expect: { 'outcome': 'finished', 'after.checkReport': ASSERTION_REPORT } }]),
		])
		const full = await validate(engine)
		expect(pick(full, ['anchor.operation_reads', 'effect.reads']).map(item => item.code).sort()).toEqual(['anchor.operation_reads_returned_noun', 'effect.reads_returned_noun'])
		for (const file of [`semantic/rules/${ids['tmp:r']}.json`, `semantic/scenarios/${ids['tmp:s']}.json`, `semantic/operations/${ids['tmp:op']}.json`]) {
			clearFocusedCache()
			const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
			expect(focused, file).toEqual(full.filter(item => item.file === file))
		}
	})

	/** 手改檔案：把第一個結果的欄位換成 `fields`。 */
	async function byHand(root: string, id: string, fields: Readonly<Record<string, unknown>>) {
		const file = join(root, 'semantic', 'operations', `${id}.json`)
		const content = JSON.parse(await readFile(file, 'utf8')) as { outcomes: Record<string, unknown>[] }
		Object.assign(content.outcomes[0]!, fields)
		await writeFile(file, JSON.stringify(content))
		clearDerivedIndexCache()
		clearCoverageCaches()
	}

	it.each([
		['returns', 5], ['returns', {}], ['returns', true], ['returns', [5, null]],
		['changes', 5], ['changes', {}], ['changes', true], ['changes', 'x'], ['changes', [{}]],
		['events', 5], ['events', [null]], ['creates', 5],
	] as const)('reads everything else when %s was edited by hand to %j, and only refuses the content', async (field, value) => {
		const { engine, root, ids } = await workspace([...CHECK, RULE, scenario(), { op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:f', statement: '之後成立。', anchors: [{ operationId: 'runLifecycleCheck', kind: 'invariant', outcome: 'notFinished', predicate: 'limited' }], expression: { predicates: { limited: { predicate: { op: 'gte', args: [{ noun: 'workLimit' }, int('10000')] } } } } } }])
		await byHand(root, ids['tmp:op']!, { [field]: value })
		const found = await validate(engine)
		const own = found.filter(item => item.file === `semantic/operations/${ids['tmp:op']}.json` && item.level === 'error')
		expect(own.length).toBeGreaterThan(0)
		expect(own.every(item => ['semantic.invalid_value', 'semantic.invalid_id'].includes(item.code) && item.path.startsWith(`/outcomes/0/${field}`)), JSON.stringify(own)).toBe(true)
		// 清單讀不懂時，不另外說 `effect` 改了沒列的名詞，也不說例子列不符。
		expect(pick(found).filter(item => item.level === 'error' || item.kind === 'knownContradiction')).toEqual([])
		const index = await indexOf(engine)
		const world = indexWorld(index)
		const report = await computeCoverage(index)
		expect(report.rows.map(row => row.nodeId)).toContain(ids['tmp:r'])
		// 形狀不對的內容不拿來證明。
		expect((await checkOperationInvariant(world, invariantSubject(world, ids['tmp:inv']!, 0)!, indexLifecycleResolver(index))).verdict).toMatchObject({ status: 'skipped', reason: 'unverifiable' })
		expect((await readSemanticNodeById(engine, ids['tmp:s']!)).view!.examples!.rows).toHaveLength(ROWS.length)
		await readSemanticNodeById(engine, ids['tmp:op']!)
		await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:f']!, gitCommit: 'c', threads: async () => [] })
	})

	it('does not take a changed noun as unchanged when changes cannot be read', async () => {
		const { engine, root, ids } = await workspace([
			{ op: 'create', kind: 'noun', data: noun('total', { type: 'integer' }) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'go', title: '做', outcomes: [outcome('done', 'success', { changes: ['total'] })] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '效果。', anchors: [{ operationId: 'go', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { total: int('1') } }] } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '做', when: ['做 {{ref:go}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:r'], examples: { inputs: ['total'], expects: [{ outcome: true }, { after: 'total' }], rows: [{ title: '一', source: 'requirement', values: { total: '5' }, expect: { 'outcome': 'done', 'after.total': '1' } }] } } },
		] as unknown as readonly SemanticOperation[])
		expect(pick(await validate(engine))).toEqual([])
		await byHand(root, ids['tmp:op']!, { changes: 5 })
		expect(pick(await validate(engine)).map(item => [item.kind, item.code])).toEqual([['unfinished', 'example.not_evaluable']])
	})

	/** 燈由 `go` 打開：金額小於 5 是 `low`，其他是 `done`；`lowEvents` 是 `low` 的事件。 */
	const lighting = (rule: Readonly<Record<string, unknown>>, scenarioData: Readonly<Record<string, unknown>>, low: Readonly<Record<string, unknown>>, done: Readonly<Record<string, unknown>>) => workspace([
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP },
		{ op: 'create', kind: 'noun', data: noun('amount', { type: 'integer', min: '0', max: '9' }) },
		{ op: 'create', kind: 'noun', data: noun('total', { type: 'integer', min: '0', max: '9' }) },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
		{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'go', title: '做', outcomes: [outcome('low', 'failure', low), outcome('taken', 'failure', { changes: ['total'] }), outcome('done', 'success', done)] } },
		{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '金額。', anchors: [{ operationId: 'go', kind: 'condition', outcome: 'low', predicate: 'enough' }], expression: { predicates: { enough: { predicate: { op: 'gte', args: [{ noun: 'amount' }, int('5')] } } } } } },
		...(Object.keys(rule).length > 0 ? [1, 2].map(at => ({ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: `效果${at}。`, anchors: [{ operationId: 'go', kind: 'effect', outcome: 'taken' }], expression: { effects: [{ outcome: 'taken', set: { total: int(String(at)) } }] } } })) : []),
		{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '做', when: ['做'], then: ['看結果'], demonstrates: ['tmp:r'], ...scenarioData } },
	] as unknown as readonly SemanticOperation[])
	const turnOn = { lifecycleId: 'tmp:lamp', event: 'turnOn' }

	it.each([[5], [{}], [[null]], ['bad whenUnavailable']] as const)('does not say an event of the eventPath cannot happen when the events of an outcome were edited by hand to %j', async (value) => {
		const { engine, root, ids } = await lighting({}, { eventPath: { lifecycleId: 'tmp:lamp', events: ['turnOn'] }, examples: { inputs: ['amount'], expects: [], rows: [{ title: '一', source: 'requirement', values: { amount: '2' }, expect: {} }, { title: '二', source: 'requirement', values: { amount: '7' }, expect: {} }] } }, { events: [turnOn] }, { events: [turnOn] })
		const lifecycleFindings = async () => (await validate(engine)).filter(item => item.code === 'lifecycle.guard_check_incomplete')
		expect(pick(await validate(engine), ['example.'])).toEqual([])
		expect(await lifecycleFindings()).toEqual([])
		const world = indexWorld(await indexOf(engine))
		const event = world.operation(ids['tmp:op']!)!.outcomes[0]!.events![0]!
		await byHand(root, ids['tmp:op']!, { events: value === 'bad whenUnavailable' ? [{ ...event, whenUnavailable: 5 }] : value })
		const found = await validate(engine)
		// 只有落在讀得懂的區域外的那一列不知道；A 級照報。
		expect(pick(found, ['example.']).map(item => [item.kind, item.code, item.path])).toEqual([['unfinished', 'example.not_evaluable', '/examples/rows/0']])
		expect(found.filter(item => item.level === 'error').map(item => item.path.startsWith('/outcomes/0/events'))).toEqual([true])
		// Lifecycle 的 guard 檢查用同一份推出的 guard。
		expect(await lifecycleFindings()).toHaveLength(1)
	})

	it.each([['events', 5], ['creates', 5]] as const)('does not say which outcome a row gives, or compare effects, when %s of an outcome it may give cannot be read', async (field, value) => {
		const { engine, root, ids } = await lighting({ effects: true }, { when: ['做 {{ref:go}}'], then: ['結果是 {{value:outcome}}'], examples: { inputs: ['amount', { lifecycleId: 'tmp:lamp' }], expects: [{ outcome: true }], rows: [{ title: '一', source: 'requirement', values: { amount: '2', lamp: 'on' }, expect: { outcome: 'taken' } }, { title: '二', source: 'requirement', values: { amount: '7', lamp: 'on' }, expect: { outcome: 'done' } }] } }, { events: [{ ...turnOn, whenUnavailable: 'taken' }] }, {})
		expect(pick(await validate(engine), ['example.', 'effect.conflict']).map(item => item.code)).toEqual(['effect.conflict'])
		await byHand(root, ids['tmp:op']!, { [field]: value })
		expect(pick(await validate(engine), ['example.', 'effect.conflict']).map(item => [item.kind, item.code, item.path])).toEqual([['unfinished', 'example.not_evaluable', expect.stringContaining('/examples/rows/0/')]])
		// 內容不合法的操作 validate 不比；直接比也不下結論。
		const index = await indexOf(engine)
		const world = indexWorld(index)
		const subject = effectConflictSubjects(world, ids['tmp:op']!).find(item => item.effects.length === 2)!
		expect((await checkEffectConflict(world, subject, indexLifecycleResolver(index))).verdict).toMatchObject({ status: 'incomplete', reason: expect.stringContaining('cannot be read') })
	})

	it('reports a returned noun that is also changed when the file was edited by hand', async () => {
		const { engine, root, ids } = await workspace(CHECK)
		const file = join(root, 'semantic', 'operations', `${ids['tmp:op']}.json`)
		const content = JSON.parse(await readFile(file, 'utf8')) as JsonObject & { outcomes: JsonObject[] }
		content.outcomes[1]!.changes = [ids['tmp:report']!]
		await writeFile(file, JSON.stringify(content))
		clearDerivedIndexCache()
		expect((await validate(engine)).filter(item => item.code === 'semantic.operation_returns_changed').map(item => [item.level, item.path])).toEqual([['error', '/outcomes/0/returns/0']])
	})
})

describe('returned nouns nobody computes (acceptance 9)', () => {
	const LIST = { type: 'list', maxItems: 3, fields: [{ key: 'done', type: { type: 'boolean' } }] }
	const OPTIONAL_LIST = { ...LIST, optional: true }
	const give = (key: string, title: string, outcomes: readonly unknown[], extra: readonly SemanticOperation[] = []) => workspace([
		{ op: 'create', kind: 'noun', alias: 'tmp:n', data: noun('total', { type: 'integer' }) },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
		...extra,
		{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key, title, outcomes } } as never,
	])
	const reported = async (engine: Engine) => pick(await validate(engine), ['operation.return_not_computed'])
	const setting = (ids: Readonly<Record<string, string>>, set: Readonly<Record<string, unknown>>, at = 'done'): SemanticOperation => ({ op: 'create', kind: 'rule', alias: 'tmp:e', data: { parent: ids['tmp:f']!, statement: '效果。', anchors: [{ operationId: 'go', kind: 'effect', outcome: at }], expression: { effects: [{ outcome: at, set }] } } })

	it('reports each one as unfinished until an effect of that outcome or a definedBy says its value', async () => {
		const two = [outcome('done', 'success', { returns: ['tmp:n'] }), outcome('other', 'failure', { source: 'environment', returns: ['tmp:extra', 'tmp:n'] })]
		const extra: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:extra', data: noun('extra', { type: 'integer' }) }
		const { engine, ids } = await give('go', '做', two, [extra])
		const found = await reported(engine)
		// 外部決定的結果也算：發生之後回傳什麼還是規格的內容。
		expect(found.map(item => [item.level, item.kind, item.path, item.target, item.node])).toEqual([
			['advisory', 'unfinished', '/outcomes/0/returns/0', ids['tmp:n'], ids['tmp:op']],
			['advisory', 'unfinished', '/outcomes/1/returns/0', ids['tmp:extra'], ids['tmp:op']],
			['advisory', 'unfinished', '/outcomes/1/returns/1', ids['tmp:n'], ids['tmp:op']],
		])
		expect(found[0]!.message).toContain('Set it in expression.effects of a Rule anchored on this outcome as effect, or give the noun a definedBy')
		// 只算那個結果的 `effect`：同一條 Rule 也錨在別的結果上不算。
		const one = setting(ids, { total: int('1') }) as unknown as { data: { anchors: unknown[] } }
		await write(engine, [{ ...one, data: { ...one.data, anchors: [...one.data.anchors, { operationId: 'go', kind: 'effect', outcome: 'other' }], expression: { effects: [{ outcome: 'done', set: { total: int('1') } }, { outcome: 'other', set: { extra: int('1') } }] } } } as unknown as SemanticOperation])
		expect((await reported(engine)).map(item => item.path)).toEqual(['/outcomes/1/returns/1'])
		const defined = await give('go', '做', [outcome('done', 'success', { returns: ['shown'] })], [
			{ op: 'create', kind: 'noun', data: noun('shown', { type: 'integer' }, { definedBy: { formula: 'twice' } }) },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '兩倍。', expression: { formulas: { twice: { type: { type: 'integer' }, expression: { op: 'mul', args: [{ noun: 'total' }, int('2')] } } } } } },
		])
		expect(await reported(defined.engine)).toEqual([])
	})

	it('counts it again when the Rule that sets it is deleted, and says nothing about a missing or deleted noun', async () => {
		const { engine, ids } = await give('go', '做', [outcome('done', 'success', { returns: ['tmp:n'] })])
		const { aliases } = await write(engine, [setting(ids, { total: int('1') })])
		expect(await reported(engine)).toEqual([])
		await softDelete(engine, 'rule', aliases['tmp:e']!)
		expect((await reported(engine)).map(item => item.path)).toEqual(['/outcomes/0/returns/0'])
		await softDelete(engine, 'noun', ids['tmp:n']!)
		expect(await reported(engine)).toEqual([])
	})

	it('tells the author to set a returned list to a list formula, and says when a list has no way to be written yet', async () => {
		const record = (list: unknown) => ({ type: 'record', fields: [{ key: 'size', type: { type: 'integer' } }, { key: 'items', type: list }] })
		const nouns = [['steps', LIST], ['page', record(LIST)], ['brief', record(OPTIONAL_LIST)], ['groups', { type: 'list', maxItems: 3, fields: [{ key: 'steps', type: LIST }] }]] as const
		const { engine, ids } = await give('go', '做', [outcome('done', 'success', { returns: nouns.map(([key]) => key) })], nouns.map(([key, type]) => ({ op: 'create', kind: 'noun', data: noun(key, type) }) as SemanticOperation))
		const [steps, page, brief, groups] = (await reported(engine)).map(item => item.message)
		// list 名詞不能有 `definedBy`，所以不叫人寫。
		expect(steps).toContain('Set it to a list formula ({ formula: <name> }) in expression.effects')
		expect(steps).not.toContain('give the noun a definedBy')
		expect(page).toContain('there is no way yet to write how a list inside a returned record or list item is computed')
		expect(groups).toContain('a list with such items cannot be replaced by a formula yet')
		for (const message of [page!, groups!]) expect(message).not.toContain('Set it')
		expect(brief).toContain('Set it in expression.effects')
		expect(brief).toContain('its list can only be left out ({ absent: true })')
		// 照訊息寫得出來。
		await write(engine, [setting(ids, { brief: { record: { size: int('0'), items: { absent: true } } } })])
		expect(pick(await validate(engine), ['effect.', 'expression.'])).toEqual([])
		expect(await reported(engine)).toHaveLength(3)
	})

	it('says to replace the whole list instead of a map on a returned list', async () => {
		const { engine, ids } = await give('go', '做', [outcome('done', 'success', { returns: ['steps'] })], [{ op: 'create', kind: 'noun', data: noun('steps', LIST) }])
		await write(engine, [setting(ids, { steps: { op: 'map', set: { done: { literal: { type: 'boolean', value: true } } } } })])
		const [found] = pick(await validate(engine), ['effect.reads_returned_noun'])
		expect(found!.message).toContain('Set the whole list to a list formula ({ formula: <name> }) instead')
	})

	it('is a claim target of the examples: a row that does not fill the after column asserts nothing about it', async () => {
		const target = async (rows: readonly Row[]) => {
			const { engine, ids } = await workspace([...CHECK, RULE, scenario(rows, rows.some(row => Object.hasOwn(row.expect, 'after.checkReport')) ? {} : { expects: [{ outcome: true }] })])
			const row = (await computeCoverage(await indexOf(engine))).rows.find(item => item.nodeId === ids['tmp:r'])!
			return row.exampleTargets.targets.filter(item => item.kind === 'effect').map(item => [item.path, item.result])
		}
		expect(await target([ROWS[0]!])).toEqual([['/expression/effects/0', 'passed']])
		expect(await target([{ ...ROWS[0]!, expect: { outcome: 'notFinished' } }])).toEqual([['/expression/effects/0', 'not_hit']])
		expect(await target([ROWS[2]!, { ...ROWS[0]!, expect: { ...ROWS[0]!.expect, 'after.checkReport': ASSERTION_REPORT } }])).toEqual([['/expression/effects/0', 'mismatch']])
	})
})

describe('a decision table shared by two operations (acceptance 4)', () => {
	/** 表決定 `opA`、`opB` 的結果；`retry` 由 `opA` 回傳。 */
	const shared = (rules: readonly unknown[], extra: Readonly<Record<string, unknown>> = {}, inputs: readonly unknown[] = [{ operation: true }, 'retry', 'amount']) => workspace([
		{ op: 'create', kind: 'noun', alias: 'tmp:retry', data: noun('retry', { type: 'boolean' }) },
		{ op: 'create', kind: 'noun', alias: 'tmp:amount', data: noun('amount', { type: 'integer', min: '0', max: '9' }) },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
		{ op: 'create', kind: 'operation', alias: 'tmp:a', data: { key: 'opA', title: 'A', outcomes: [outcome('okA', 'success', { returns: ['retry'] }), outcome('noA', 'failure')] } },
		{ op: 'create', kind: 'operation', alias: 'tmp:b', data: { key: 'opB', title: 'B', outcomes: [outcome('okB', 'success'), outcome('noB', 'failure')] } },
		{ op: 'create', kind: 'rule', alias: 'tmp:e', data: { parent: 'tmp:f', statement: '回傳。', anchors: [{ operationId: 'opA', kind: 'effect', outcome: 'okA' }], expression: { effects: [{ outcome: 'okA', set: { retry: { op: 'if', condition: { op: 'gt', args: [{ noun: 'amount' }, int('6')] }, then: { literal: { type: 'boolean', value: true } }, else: { literal: { type: 'boolean', value: false } } } } }] } } },
		{ op: 'create', kind: 'rule', alias: 'tmp:t', data: { parent: 'tmp:f', statement: '表。', anchors: [{ operationId: 'opA', kind: 'condition' }, { operationId: 'opB', kind: 'condition' }], decisionTable: { key: 'decides', inputs, outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules, ...extra } } },
		{ op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:f', statement: '之後成立。', anchors: [{ operationId: 'opA', kind: 'invariant', outcome: 'okA', predicate: 'after' }], expression: { predicates: { after: { predicate: { op: 'any', args: [{ op: 'not', args: [{ op: 'eq', args: [{ noun: 'retry' }, { literal: { type: 'boolean', value: true } }] }] }, { op: 'gt', args: [{ noun: 'amount' }, int('6')] }] } } } } } },
		{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 'A', when: ['做 {{ref:opA}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:t'], examples: { inputs: ['amount'], expects: [{ outcome: true }, { after: 'retry' }], rows: [
			{ title: '好', source: 'requirement', values: { amount: '7' }, expect: { 'outcome': 'okA', 'after.retry': true } }, { title: '不好', source: 'requirement', values: { amount: '2' }, expect: { outcome: 'noA' } },
		] } } },
	] as unknown as readonly SemanticOperation[])
	const A = [{ key: 'a1', when: { operation: 'opA', amount: { gte: '5' } }, then: { result: 'okA' } }, { key: 'a2', when: { operation: 'opA', amount: { lt: '5' } }, then: { result: 'noA' } }]
	const B = [{ key: 'b1', when: { operation: 'opB', retry: true }, then: { result: 'okB' } }, { key: 'b2', when: { operation: 'opB', retry: false }, then: { result: 'noB' } }]
	const reads = async (engine: Engine) => pick(await validate(engine), ['anchor.operation_reads']).map(item => [item.code, item.path])
	const refused = [['anchor.operation_reads_returned_noun', '/anchors/0']]

	it('does not count a column only the rows of the other operation look at, and still decides, proves and checks rows', async () => {
		const { engine, ids } = await shared([...A, ...B])
		expect(await reads(engine)).toEqual([])
		expect(await rowStatuses(engine, ids['tmp:s']!)).toEqual([{ 'outcome': ['consistent', 'okA'], 'after.retry': ['consistent', true] }, { outcome: ['consistent', 'noA'] }])
		const index = await indexOf(engine)
		expect((await checkOperationInvariant(indexWorld(index), invariantSubject(indexWorld(index), ids['tmp:inv']!, 0)!, indexLifecycleResolver(index))).verdict).toEqual({ status: 'proved' })
	})

	it('does not need a value of that column to say when this operation gets its outcome', async () => {
		// `share` 是 60 ÷ `total`，`total` 是 0 時求不出；只有 `opB` 的列看它。留在 `opA` 的前提裡的話，會變成檢查沒有完成。
		const share = { op: 'div', args: [int('60'), { noun: 'total' }], scale: 0, rounding: 'floor' }
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', data: noun('total', { type: 'integer', min: '0', max: '9' }) },
			{ op: 'create', kind: 'noun', data: noun('amount', { type: 'integer', min: '0', max: '9' }) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'operation', data: { key: 'opA', title: 'A', outcomes: [outcome('okA', 'success', { returns: ['total'] }), outcome('noA', 'failure')] } },
			{ op: 'create', kind: 'operation', data: { key: 'opB', title: 'B', outcomes: [outcome('okB', 'success'), outcome('noB', 'failure')] } },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '回傳。', anchors: [{ operationId: 'opA', kind: 'effect', outcome: 'okA' }], expression: { effects: [{ outcome: 'okA', set: { total: { noun: 'amount' } } }] } } },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '表。', anchors: [{ operationId: 'opA', kind: 'condition' }, { operationId: 'opB', kind: 'condition' }], expression: { formulas: { share: { type: { type: 'integer' }, expression: share } } }, decisionTable: { key: 'decides', inputs: [{ operation: true }, 'share', 'amount'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
				...A, { key: 'b1', when: { operation: 'opB', share: { gte: '10' } }, then: { result: 'okB' } }, { key: 'b2', when: { operation: 'opB', share: { lt: '10' } }, then: { result: 'noB' } },
			] } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:f', statement: '之後成立。', anchors: [{ operationId: 'opA', kind: 'invariant', outcome: 'okA', predicate: 'after' }], expression: { predicates: { after: { predicate: { op: 'gte', args: [{ noun: 'total' }, int('5')] } } } } } },
		] as unknown as readonly SemanticOperation[])
		expect(await reads(engine)).toEqual([])
		const index = await indexOf(engine)
		expect((await checkOperationInvariant(indexWorld(index), invariantSubject(indexWorld(index), ids['tmp:inv']!, 0)!, indexLifecycleResolver(index))).verdict).toEqual({ status: 'proved' })
	})

	it.each([
		['the result column', true, false], ['no result column', false, false],
		['the result column, and a failure', true, true], ['no result column, and a failure', false, true],
	] as const)('still reports a row in an infeasible combination: %s', async (_, expects, fails) => {
		const found = async (reads: boolean) => {
			const { engine, root, ids } = await workspace([
				...['p', 'r'].map(key => ({ op: 'create', kind: 'noun', data: noun(key, { type: 'integer', min: '0', max: '9' }) })),
				{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
				{ op: 'create', kind: 'operation', data: { key: 'go', title: 'A', outcomes: [outcome('ok', 'success', { returns: ['r'] }), outcome('no', 'failure')] } },
				{ op: 'create', kind: 'operation', data: { key: 'other', title: 'B', outcomes: [outcome('done', 'success'), outcome('bad', 'failure')] } },
				{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '回傳。', anchors: [{ operationId: 'go', kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set: { r: int('1') } }] } } },
				{ op: 'create', kind: 'rule', alias: 'tmp:t', data: { parent: 'tmp:f', statement: '表。', anchors: [{ operationId: 'go', kind: 'condition' }, { operationId: 'other', kind: 'condition' }], decisionTable: { key: 'decides', inputs: [{ operation: true }, 'p', ...(reads ? ['r'] : [])], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', infeasible: [{ when: { operation: 'go', p: { lt: '2' } }, why: '不會發生。' }], rules: [
					{ key: 'a1', when: { operation: 'go', p: { gte: '5' } }, then: { result: 'ok' } },
					...(fails ? [{ key: 'a2', when: { operation: 'go', p: { gte: '2', lt: '5' } }, then: { result: 'no' } }] : []),
					...(reads ? [{ key: 'b1', when: { operation: 'other', r: { gte: '5' } }, then: { result: 'done' } }, { key: 'b2', when: { operation: 'other', r: { lt: '5' } }, then: { result: 'bad' } }] : [{ key: 'b1', when: { operation: 'other' }, then: { result: 'done' } }]),
				] } } },
				{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 'A', when: ['做 {{ref:go}}'], then: ['看結果'], demonstrates: ['tmp:t'], examples: { inputs: ['p'], expects: expects ? [{ outcome: true }] : [], rows: [{ title: '一', source: 'requirement', values: { p: '1' }, expect: expects ? { outcome: 'ok' } : {} }] } } },
			] as unknown as readonly SemanticOperation[])
			// Impact 用同一份：這一列依賴這張表。
			const world = indexWorld(await indexOf(engine))
			const scenarioData = JSON.parse(await readFile(join(root, 'semantic', 'scenarios', `${ids['tmp:s']}.json`), 'utf8')) as { examples: StoredExamples }
			expect(exampleInputTables(scenarioData.examples, world, undefined, world.operations().find(item => item.data.key === 'go')!.id).map(table => table.key)).toEqual(['decides'])
			return pick(await validate(engine), ['example.', 'anchor.operation_reads']).map(item => [item.kind, item.code])
		}
		const with_ = await found(true)
		expect(with_).toContainEqual(['knownContradiction', 'example.infeasible'])
		expect(with_).toEqual(await found(false))
	})

	it('still blocks when a row of this operation looks at it, or an infeasible combination may apply to it', async () => {
		const own = await shared([{ key: 'a1', when: { operation: 'opA', retry: true }, then: { result: 'okA' } }, { key: 'a2', when: { operation: 'opA', retry: false }, then: { result: 'noA' } }, ...B])
		expect(await reads(own.engine)).toEqual(refused)
		const any = await shared([...A, ...B], { infeasible: [{ when: { retry: true, amount: '0' }, why: '不會發生。' }] })
		expect(await reads(any.engine)).toEqual(refused)
		const others = await shared([...A, ...B], { infeasible: [{ when: { operation: 'opB', retry: true, amount: '0' }, why: '不會發生。' }] })
		expect(await reads(others.engine)).toEqual([])
		const both = await shared([...A, ...B], { infeasible: [{ when: { operation: ['opA', 'opB'], retry: true, amount: '0' }, why: '不會發生。' }] })
		expect(await reads(both.engine)).toEqual(refused)
	})

	it('still blocks a table without an operation column', async () => {
		const { engine } = await workspace([
			...withOutcomes([outcome('notFinished', 'failure', { returns: ['retry'] }), outcome('finished', 'success')]),
			{ op: 'create', kind: 'noun', data: noun('retry', { type: 'boolean' }) },
			// 沒有一列看 `retry`，但沒有操作欄，分不出來。
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '表。', anchors: [{ operationId: 'runLifecycleCheck', kind: 'condition' }], decisionTable: { key: 'decides', inputs: ['retry', 'checkKind'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
				{ key: 'a', when: { checkKind: 'REPLAY' }, then: { result: 'notFinished' } }, { key: 'b', when: { checkKind: 'ASSERTION' }, then: { result: 'finished' } },
			] } } },
		])
		expect(await reads(engine)).toEqual(refused)
	})
})
