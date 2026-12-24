import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { expandHandoffScope } from '../src/platform/handoff/expansion'
import { handoffDefinitions } from '../src/platform/handoff/structured'
import { computeImpact } from '../src/platform/impact/impact'
import { semanticDiff } from '../src/platform/impact/semantic-diff'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { operationDependencies, operationValue } from '../src/platform/semantic/expression-impact'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { checkOperationInvariant, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { EXAMPLE_ROW_KIND, PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusal, refusalOf, revisionOf, stored, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據（邏輯格式擴充 3a「操作交給呼叫端的結果」）：docs/rfc/research/logic-extension.md §4.1、§4.5、§9、§11、§17.1（自家規格 427 是主要的例子）；
// 沿用 D463（`changes`、`effect`）、D464（after、結論衝突）、D472（A／B 級）、D489、D490、D495、D498。寫法還是草案，等 owner 確認。
// (1) 結果可以寫 `returns`（至少一個、不重複），寫法和 `changes` 相同：`key`、`tmp:` 或 ID，讀回 `{ id, key }`，原樣寫回存的內容不變；沒有寫的內容不變。
// (2) A 級：同一個名詞在同一個操作裡同時是 `returns` 和任何一個結果的 `changes`，或 `returns` 和 `params`；訊息說出另一個位置和怎麼改。目標不存在、種類不對、已刪除比照 `changes`。
// (3) `effect.change_unlisted` 改成兩個清單都沒列才報；有 `definedBy` 的名詞可以回傳，值照定義算。
// (4) 操作前沒有回傳的名詞的值：condition、permission（Predicate 或決定結果的決策表，遞移）和 `effect` 讀它是 B 級，當輸入欄也是；它不算被操作改了。
// (5) after 欄三種：有 `effect` 照算；沒有 `effect` 是「已表達、模型不可驗」；算出的結果沒有回傳它時是「沒有」，不是操作前的值；那一列可以不填這一欄。
// (6) 結論：同一個結果的兩個 `effect` 對回傳的名詞照樣比對；invariant 用 `effect` 之後的值，這個結果沒有回傳它時不證；不會因為「操作前就成立」的前提證出錯的成立。
// (7) 交接的展開和定義、依賴、Impact、只看幾個資源的驗證都看得到 `returns`；它是集合，換順序不算修改。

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

	it('allows two outcomes to return the same noun, and another operation to change it', async () => {
		const { engine } = await workspace([
			...withOutcomes([outcome('notFinished', 'failure', { returns: ['checkReport'] }), outcome('finished', 'success', { returns: ['checkReport'] })]),
			{ op: 'create', kind: 'operation', data: { key: 'saveReport', title: '存起來', outcomes: [outcome('saved', 'success', { changes: ['checkReport'] })] } },
		])
		expect(pick(await validate(engine), ['validation.', 'semantic.'])).toEqual([])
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
		const found = pick(await validate(engine))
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

	it('recomputes it after an outcome that returns it, and has no value after one that does not', async () => {
		const { engine, ids } = await workspace(computed([
			{ ...ROWS[0]!, expect: { 'outcome': 'notFinished', 'after.shownLimit': '1000000' } },
			{ ...ROWS[2]!, expect: { 'outcome': 'finished', 'after.shownLimit': '4000000' } },
		]))
		expect((await rowStatuses(engine, ids['tmp:s']!)).map(row => row['after.shownLimit'])).toEqual([['consistent', '1000000'], ['mismatch', null]])
	})

	it('still refuses an effect that sets it', async () => {
		const operations = computed([]).filter(item => !('alias' in item && item.alias === 'tmp:s')).map((item): SemanticOperation => 'alias' in item && item.alias === 'tmp:r' ? { ...item, data: checkRule({ shownLimit: int('1') }) } as never : item)
		const { engine } = await workspace(operations)
		expect(pick(await validate(engine), ['effect.']).map(item => item.code)).toContain('effect.set_computed')
	})

	it('does not evaluate or prove an invariant that reads it after an outcome that does not return it', async () => {
		const invariant = (key: string): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${key}`, data: { parent: 'tmp:f', statement: `${key}。`, anchors: [{ operationId: 'runLifecycleCheck', kind: 'invariant', outcome: key, predicate: `${key}Positive` }], expression: { predicates: { [`${key}Positive`]: { predicate: { op: 'gte', args: [{ noun: 'shownLimit' }, int('0')] } } } } } })
		const { engine, ids } = await workspace(computed([{ ...ROWS[0]!, expect: { outcome: 'notFinished' } }, { ...ROWS[2]!, expect: { outcome: 'finished' } }], [invariant('notFinished'), invariant('finished')]))
		const index = await indexOf(engine)
		const verdict = async (rule: string) => (await checkOperationInvariant(indexWorld(index), invariantSubject(indexWorld(index), rule, 0)!, indexLifecycleResolver(index))).verdict
		expect(await verdict(ids['tmp:notFinished']!)).toMatchObject({ status: 'proved' })
		expect(await verdict(ids['tmp:finished']!)).toMatchObject({ status: 'skipped', reason: 'unverifiable' })
		const evidence = (await computeCoverage(index)).rows.flatMap(row => row.evidence.filter(item => item.kind === 'invariant_anchor').map(item => [row.nodeId, item.level]))
		expect(evidence).toEqual([[ids['tmp:notFinished'], 'proved']])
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

	it('blocks a permission whose Predicate reads it through a noun with definedBy, and a computed noun it returns itself', async () => {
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
		expect(found.map(item => [item.code, item.path, item.target]).sort()).toEqual([ids['tmp:report'], ids['tmp:shown']].map(id => ['anchor.operation_reads_returned_noun', '/anchors/0/predicate', id]).sort())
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
		expect(await verdict(engine, ids)).toMatchObject({ status: 'incomplete', reason: expect.stringContaining('receipt, which has no value before the operation') })
		expect((await conclusions(engine)).map(item => [item.kind, item.code])).toEqual([['checkIncomplete', 'anchor.invariant_proof_incomplete']])
	})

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
			...withOutcomes([outcome('notFinished', 'failure', { returns: ['checkReport', 'seenLimit'] }), outcome('finished', 'success')]),
			{ op: 'create', kind: 'noun', alias: 'tmp:seen', data: noun('seenLimit', { type: 'integer' }, { definedBy: { formula: 'limitFormula' } }) },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '看到的上限。', expression: { formulas: { limitFormula: { type: { type: 'integer' }, expression: { noun: 'workLimit' } } } } } },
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
