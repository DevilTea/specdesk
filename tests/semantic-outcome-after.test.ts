import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { expandHandoffScope } from '../src/platform/handoff/expansion'
import { HANDOFF_ANALYSIS_ASSUMPTIONS } from '../src/platform/handoff/structured'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { contradictionScope } from '../src/platform/semantic/contradiction-scope'
import { clearCoverageCaches, computeCoverage, INVARIANT_EXAMPLES_ASSUMPTIONS, OPERATION_INVARIANT_PROOF_ASSUMPTION, operationOutcomeGaps, operationOutcomeIncomplete, OUTCOME_TARGETS_INCOMPLETE_CODE, type CoverageReport } from '../src/platform/semantic/coverage'
import { examplesOf } from '../src/platform/semantic/examples'
import { exportGherkin } from '../src/platform/semantic/gherkin'
import { indexExamplesContext } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { traceabilityView } from '../src/platform/semantic/traceability-view'
import type { CoverageGapKind } from '../src/platform/workspace/settings'
import { EXAMPLE_ROW_KIND, PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusal, revisionOf, stored, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'
import { softDelete } from './support/semantic'

// 驗收依據（建模擴充第 5 步「例子表的結果和 after」，docs/plan/phase-1.md；11 §2「例子表」、§6、§7.4〔共識：D464 (1)、D490〕；D455、D463 (3)、D468、D472、D489 (1)、D355 (2)；
// 18 §2.1〔共識：D464〕）：
// (1) 受測的操作是 `when` 步驟的 ref 片段指到的操作（存操作 ID，MCP 寫 `{{ref:<操作 key>}}`），最多一個；`given`、`then` 指到操作是種類不對；
//     帶例子表、`when` 指到兩個以上操作是 B 級（D490 (1)）。
// (2) 新的預期欄 `{ outcome }`、`{ after: 名詞 }`，顯示名稱是 `outcome`、`after.<名詞 key>`，MCP 的 `expect` 和 `{{value:…}}` 用這些名稱；結果存結果 ID，MCP 寫結果 key，
//     依受測的操作解析（D490 (2)）。沒有受測的操作卻寫了結果欄、after 欄是 A 級。
// (3) 模型算 actual：結果照 D463 (3) 合成；不在 `changes` 的名詞維持原值；在 `changes`、有 `effect` 的照 `effect`；在 `changes`、沒有 `effect` 的是
//     「已表達、模型不可驗」（D 未完成）；手填的 after 只是預期值；不一致是已知矛盾（C）。actual 的 after 跟著 actual 的結果算。有 `definedBy` 的名詞用操作後的值重算（D468）。
//     list 名詞的 after 用 `map` 逐項算。
// (4) 接到 D455：每個結果、每個 `effect` 都是主張目標。三個情境：結果對、after 錯時矛盾指向 `effect`，結果的錨點不算錯；拿掉 `effect` 之後只剩「已表達、模型不可驗」；
//     正常的成功沒有誤報。
// (5) 決策表的操作欄的值是受測的操作，D380（給齊輸入的表）和預期輸出比對照用。
// (6) 錨在操作上的 invariant 算進測試依據：落在錨定處的列是 `when` 是這個操作、而且模型算出的結果等於錨點的 `outcome` 的列（D489 (1)、D455 (3)）；
//     求不出結果的列依位置排除，列成資訊（D355 (2)）。Predicate 用操作後的值求。
// (7) 改操作或錨在它上面的 Rule，列受影響；交接展開含受測的操作；只看幾個資源的驗證等於全量。
// (8) 18 §2.1 的假設改成「`eventPath` 上的值不變；受測的操作照 `effect` 改值」。
// (9) Gherkin 匯出、MCP 讀回原樣寫回。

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
const bool = (value: boolean) => ({ literal: { type: 'boolean', value } })

const BASE: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'noun', alias: 'tmp:caller', data: noun('callerIsToken', { type: 'boolean' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:count', data: noun('tokenCount', { type: 'integer', min: '0', max: '9' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:logged', data: noun('auditLogged', { type: 'boolean' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:tokens', data: noun('tokens', { type: 'list', maxItems: 3, fields: [{ key: 'active', type: { type: 'boolean' } }] }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:left', data: noun('tokensLeft', { type: 'integer' }, { definedBy: { formula: 'left' } }) },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'token', summary: '建立 token。' } },
	{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'createToken', title: '建立 token', params: ['callerIsToken'], outcomes: [
		outcome('created', 'success', { changes: ['tokenCount', 'tokens', 'auditLogged'] }),
		outcome('forbidden', 'failure'),
		outcome('full', 'failure'),
		outcome('unavailable', 'failure', { source: 'environment' }),
	] } },
	{ op: 'create', kind: 'operation', alias: 'tmp:other', data: { key: 'revokeToken', title: '撤銷 token', outcomes: [outcome('revoked', 'success')] } },
	{ op: 'create', kind: 'rule', alias: 'tmp:perm', data: { parent: 'tmp:f', statement: 'token 不能建立 token。', anchors: [{ operationId: 'createToken', kind: 'permission', outcome: 'forbidden', predicate: 'notToken' }], expression: { predicates: { notToken: { predicate: { op: 'eq', args: [{ noun: 'callerIsToken' }, bool(false)] } } } } } },
	{ op: 'create', kind: 'rule', alias: 'tmp:room', data: { parent: 'tmp:f', statement: '最多 5 個 token。', anchors: [{ operationId: 'createToken', kind: 'condition', outcome: 'full', predicate: 'hasRoom' }], expression: {
		formulas: { left: { type: { noun: 'tokensLeft' }, expression: { op: 'sub', args: [int('5'), { noun: 'tokenCount' }] } } },
		predicates: { hasRoom: { predicate: { op: 'lt', args: [{ noun: 'tokenCount' }, int('5')] } } },
	} } },
	{ op: 'create', kind: 'rule', alias: 'tmp:fx', data: { parent: 'tmp:f', statement: '建立之後 token 數加一，全部的 token 都啟用。', anchors: [{ operationId: 'createToken', kind: 'effect', outcome: 'created' }], expression: { effects: [{ outcome: 'created', set: {
		tokenCount: { op: 'add', args: [{ noun: 'tokenCount' }, int('1')] },
		tokens: { op: 'map', set: { active: bool(true) } },
	} }] } } },
	{ op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:f', statement: '建立之後最多 5 個 token。', anchors: [{ operationId: 'createToken', kind: 'invariant', outcome: 'created', predicate: 'withinLimit' }], expression: { predicates: { withinLimit: { predicate: { op: 'lte', args: [{ noun: 'tokenCount' }, int('5')] } } } } } },
]

type Row = Readonly<{ title: string; values: Readonly<Record<string, unknown>>; expect: Readonly<Record<string, unknown>> }>

const ROWS: readonly Row[] = [
	{ title: '第一個 token', values: { callerIsToken: false, tokenCount: '0', tokens: [{ active: false }] }, expect: { outcome: 'created', 'after.tokenCount': '1', 'after.tokensLeft': '4', 'after.tokens': [{ active: true }] } },
	{ title: 'token 建立 token', values: { callerIsToken: true, tokenCount: '0', tokens: [] }, expect: { outcome: 'forbidden', 'after.tokenCount': '0', 'after.tokensLeft': '5', 'after.tokens': [] } },
	{ title: '滿了', values: { callerIsToken: false, tokenCount: '5', tokens: [] }, expect: { outcome: 'full', 'after.tokenCount': '5' } },
]

const scenario = (rows: readonly Row[] = ROWS, extra: Readonly<Record<string, unknown>> = {}) => ({
	title: '建立 token',
	given: ['已經有 {{ref:tokenCount}} 個 token'],
	when: ['呼叫 {{ref:createToken}}'],
	then: ['結果是 {{value:outcome}}'],
	demonstrates: ['tmp:perm'],
	examples: { inputs: ['callerIsToken', 'tokenCount', 'tokens'], expects: [{ outcome: true }, { after: 'tokenCount' }, { after: 'tokensLeft' }, { after: 'tokens' }], rows: rows.map(row => ({ ...row, source: 'requirement' })) },
	...extra,
})

async function workspace(extra: readonly SemanticOperation[] = [{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario() }], base: readonly SemanticOperation[] = BASE) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...base, ...extra])
	return { engine, ids: result.aliases }
}

type Engine = Awaited<ReturnType<typeof workspace>>['engine']

const pick = (list: readonly ValidationDiagnostic[], prefixes: readonly string[]) =>
	withoutLifecycleChecks(list).filter(item => prefixes.some(prefix => item.code.startsWith(prefix))).map(item => [item.level, item.code, item.file ?? '', item.path] as const)

const outcomeId = async (engine: Engine, op: string, key: string) => ((await stored(engine, 'operation', op)).outcomes as JsonObject[]).find(item => item.key === key)!.id as string

/** 例子表每一列每個預期欄的狀態（以欄的顯示名稱為 key）。 */
async function rowStatuses(engine: Engine, scenarioId: string): Promise<readonly Readonly<Record<string, readonly [string, unknown]>>[]> {
	const view = (await readSemanticNodeById(engine, scenarioId)).view!
	return view.examples!.rows!.map(row => Object.fromEntries(row.expects.map(item => [item.display, [item.status, item.actual] as const])))
}

describe('the operation under test and the outcome and after columns (acceptance 1, 2, 9)', () => {
	it('stores the operation in when, the outcome as an ID and after columns by noun, reads keys back and writes them back unchanged', async () => {
		const { engine, ids } = await workspace()
		const id = ids['tmp:s']!
		const data = await stored(engine, 'scenario', id)
		// `when` 的 ref 片段存操作 ID。
		expect(JSON.stringify(data.when)).toContain(ids['tmp:op'])
		const examples = examplesOf(data)!
		expect(examples.expects.map(column => column.source)).toEqual([{ outcome: true }, { after: ids['tmp:count'] }, { after: ids['tmp:left'] }, { after: ids['tmp:tokens'] }])
		const created = await outcomeId(engine, ids['tmp:op']!, 'created')
		expect(examples.rows[0]!.expect[examples.expects[0]!.id]).toBe(created)
		expect(examples.rows[0]!.expect[examples.expects[3]!.id]).toEqual([{ [((await stored(engine, 'noun', ids['tmp:tokens']!)).type as { fields: JsonObject[] }).fields[0]!.id as string]: true }])
		// 讀回寫名稱：`outcome`、`after.<名詞 key>`，結果寫 key；`{{value:outcome}}` 用欄的名稱。
		const view = (await readSemanticNodeById(engine, id)).view!
		const shown = view.node.data as JsonObject
		const shownExamples = shown.examples as JsonObject
		expect((shownExamples.expects as JsonObject[]).map(column => column.source)).toEqual([{ outcome: true }, { after: 'tokenCount' }, { after: 'tokensLeft' }, { after: 'tokens' }])
		expect(((shownExamples.rows as JsonObject[])[0]!.expect as JsonObject).outcome).toBe('created')
		expect((view.node as unknown as { stepsText: { then: readonly string[] } }).stepsText.then).toEqual(['結果是 {{value:outcome}}'])
		await write(engine, [{ op: 'update', id, data: shown }], { [id]: await revisionOf(engine, 'scenario', id) })
		expect(await stored(engine, 'scenario', id)).toEqual(data)
		// 正常的情況沒有誤報（D455 情境三）：例子表沒有發現，整個 Workspace 沒有 error。
		const found = await validate(engine)
		expect(pick(found, ['example.'])).toEqual([])
		expect(found.filter(item => item.level === 'error')).toEqual([])
	})

	it('refuses outcome and after columns without an operation under test (A)', async () => {
		const { engine, ids } = await workspace([])
		expect(await refusal(write(engine, [{ op: 'create', kind: 'scenario', data: scenario(ROWS, { when: ['呼叫 API'], demonstrates: [ids['tmp:perm']] }) }]))).toEqual([0, 1, 2, 3].map(index => ['semantic.examples_invalid', `/operations/0/data/examples/expects/${index}`]))
	})

	it('reports two operations in when as an error (B), and an operation in given or then as the wrong kind', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'scenario', alias: 'tmp:two', data: scenario([], { when: ['呼叫 {{ref:createToken}} 再呼叫 {{ref:revokeToken}}'], then: ['看到結果'], examples: { inputs: ['tokenCount'], expects: [], rows: [{ source: 'requirement', values: { tokenCount: '0' }, expect: {} }] } }) },
		])
		const found = pick(await validate(engine), ['example.operation'])
		expect(found).toEqual([['error', 'example.operation_multiple', `semantic/scenarios/${ids['tmp:two']}.json`, '/when']])
		// `given` 用名稱指到操作：寫入拒絕（用名稱寫的引用在 given、then 指名詞）；用 ID 寫得進去，validate 報種類不對。
		expect(await refusal(write(engine, [{ op: 'create', kind: 'scenario', data: scenario([], { given: ['先呼叫過 {{ref:revokeToken}}'], demonstrates: [ids['tmp:perm']], then: ['看到結果'], examples: { inputs: ['tokenCount'], expects: [], rows: [{ source: 'requirement', values: { tokenCount: '0' }, expect: {} }] } }) }]))).toEqual([['semantic.ref_key_unresolved', '/operations/0/data/given/0']])
		const written = await write(engine, [{ op: 'create', kind: 'scenario', alias: 'tmp:given', data: scenario([], { given: [`先呼叫過 {{ref:${ids['tmp:other']}}}`], demonstrates: [ids['tmp:perm']], then: ['看到結果'], examples: { inputs: ['tokenCount'], expects: [], rows: [{ source: 'requirement', values: { tokenCount: '0' }, expect: {} }] } }) }])
		const given = `semantic/scenarios/${written.aliases['tmp:given']}.json`
		expect((await validate(engine)).filter(item => item.file === given && item.level === 'error').map(item => [item.code, item.path])).toEqual([['validation.target_kind', '/given/0/text/1/ref']])
	})
})

describe('the model computes the actual outcome and after values (acceptance 3, 4)', () => {
	it('agrees on the requirement rows, item by item for a list and recomputing a definedBy noun', async () => {
		const { engine, ids } = await workspace()
		const statuses = await rowStatuses(engine, ids['tmp:s']!)
		expect(statuses[0]).toEqual({ 'outcome': ['consistent', 'created'], 'after.tokenCount': ['consistent', '1'], 'after.tokensLeft': ['consistent', '4'], 'after.tokens': ['consistent', [{ active: true }]] })
		expect(statuses[1]).toEqual({ 'outcome': ['consistent', 'forbidden'], 'after.tokenCount': ['consistent', '0'], 'after.tokensLeft': ['consistent', '5'], 'after.tokens': ['consistent', []] })
		expect(statuses[2]).toEqual({ 'outcome': ['consistent', 'full'], 'after.tokenCount': ['consistent', '5'] })
	})

	it('D455 scenario 1: the outcome matches and the after value differs, so the contradiction points at the effect', async () => {
		const rows = [{ ...ROWS[0]!, expect: { outcome: 'created', 'after.tokenCount': '2' } }, ROWS[1]!, ROWS[2]!]
		const { engine, ids } = await workspace([{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario(rows) }])
		const file = `semantic/scenarios/${ids['tmp:s']}.json`
		const found = pick(await validate(engine), ['example.'])
		expect(found.map(([level, code, at, path]) => [level, code, at, path.replace(/[^/]+$/u, '<column>')])).toEqual([['advisory', 'example.mismatch', file, '/examples/rows/0/expect/<column>']])
		const statuses = await rowStatuses(engine, ids['tmp:s']!)
		expect(statuses[0]).toEqual({ 'outcome': ['consistent', 'created'], 'after.tokenCount': ['mismatch', '1'] })
		const report = await computeCoverage(await indexOf(engine))
		const targets = (rule: string) => report.rows.find(row => row.nodeId === ids[rule])!.exampleTargets.targets.map(target => [target.kind, target.key, target.result])
		// `effect` 是直接的主張目標：不符；結果的錨點經過的列只有結果欄，它們通過。
		expect(targets('tmp:fx')).toEqual([['effect', 'created', 'mismatch']])
		expect(targets('tmp:perm')).toEqual(expect.arrayContaining([['outcome', 'forbidden', 'passed']]))
		expect(targets('tmp:room')).toEqual(expect.arrayContaining([['outcome', 'full', 'passed']]))
	})

	it('D455 scenario 2: with the effect deleted, a changed noun is expressed but not verified by the model', async () => {
		const { engine, ids } = await workspace()
		await softDelete(engine, 'rule', ids['tmp:fx']!)
		const found = pick(await validate(engine), ['example.'])
		// 改了、沒有 `effect` 的 `tokenCount`、`tokens`，和由 `tokenCount` 算出的 `tokensLeft` 各一筆；沒有矛盾。讀 `tokenCount` 的 invariant 求不出，
		// 依位置排除、列成資訊（D355 (2)）。
		expect(found.filter(item => item[1] !== 'example.invariant_out_of_scope').map(item => [item[0], item[1], item[3].split('/').slice(0, 4).join('/')])).toEqual([
			['advisory', 'example.model_unverifiable', '/examples/rows/0'],
			['advisory', 'example.model_unverifiable', '/examples/rows/0'],
			['advisory', 'example.model_unverifiable', '/examples/rows/0'],
		])
		expect(found.filter(item => item[1] === 'example.invariant_out_of_scope').map(item => item[3])).toEqual(['/examples/rows/0'])
		expect(found.some(item => item[1] === 'example.mismatch')).toBe(false)
		const statuses = await rowStatuses(engine, ids['tmp:s']!)
		expect(statuses[0]!['outcome']).toEqual(['consistent', 'created'])
		expect(statuses[0]!['after.tokenCount']![0]).toBe('unverifiable')
		expect(statuses[0]!['after.tokens']![0]).toBe('unverifiable')
		expect(statuses[0]!['after.tokensLeft']![0]).toBe('unverifiable')
	})

	it('treats an outcome decided outside the model as unverifiable, and an effect out of range as a contradiction', async () => {
		const rows = [
			{ title: '外部失敗', values: { callerIsToken: false, tokenCount: '0', tokens: [] }, expect: { outcome: 'unavailable', 'after.tokenCount': '0' } },
			{ title: '上限', values: { callerIsToken: false, tokenCount: '4', tokens: [] }, expect: { outcome: 'created', 'after.tokenCount': '5' } },
		]
		const { engine, ids } = await workspace([{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario(rows) }])
		const found = pick(await validate(engine), ['example.']).map(item => [item[1], item[3].split('/').slice(0, 4).join('/')])
		// 預期的結果由外部系統決定：結果和 after 都只是表達；模型算出的是 created，不報成矛盾。
		expect(found).toContainEqual(['example.model_unverifiable', '/examples/rows/0'])
		expect(found.filter(item => item[1] === '/examples/rows/0' && item[0] === 'example.mismatch')).toEqual([])
		expect(found.filter(item => item[1] === '/examples/rows/1')).toEqual([])
		// 條件放寬到 10 個：`tokenCount` 的上限是 9，從 9 再加一超出範圍是已知矛盾（`effect` 超出範圍）。
		const room = ids['tmp:room']!
		await write(engine, [{ op: 'update', id: room, data: { parent: ids['tmp:f'], statement: '最多十個 token。', anchors: [{ operationId: 'createToken', kind: 'condition', outcome: 'full', predicate: 'hasRoom' }], expression: {
			formulas: { left: { type: { noun: 'tokensLeft' }, expression: { op: 'sub', args: [int('5'), { noun: 'tokenCount' }] } } },
			predicates: { hasRoom: { predicate: { op: 'lt', args: [{ noun: 'tokenCount' }, int('10')] } } },
		} } }], { [room]: await revisionOf(engine, 'rule', room) })
		const id = ids['tmp:s']!
		const shown = (await readSemanticNodeById(engine, id)).view!.node.data as JsonObject
		const examples = shown.examples as JsonObject
		await write(engine, [{ op: 'update', id, data: { ...shown, examples: { ...examples, rows: [...(examples.rows as JsonObject[]), { title: '從 9 個', source: 'requirement', values: { callerIsToken: false, tokenCount: '9', tokens: [] }, expect: { outcome: 'created' } }] } } }], { [id]: await revisionOf(engine, 'scenario', id) })
		const after = pick(await validate(engine), ['example.']).map(item => [item[1], item[3].split('/').slice(0, 4).join('/')])
		expect(after.filter(item => item[1] === '/examples/rows/2')).toEqual([['example.effect_out_of_range', '/examples/rows/2']])
	})

	it('the actual after follows the actual outcome, not the expected one', async () => {
		const rows = [{ title: '寫錯結果', values: { callerIsToken: true, tokenCount: '0', tokens: [] }, expect: { outcome: 'created', 'after.tokenCount': '0' } }]
		const { engine, ids } = await workspace([{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario(rows) }])
		const statuses = await rowStatuses(engine, ids['tmp:s']!)
		expect(statuses[0]).toEqual({ 'outcome': ['mismatch', 'forbidden'], 'after.tokenCount': ['consistent', '0'] })
	})
})

describe('invariants anchored on an operation count as test basis (acceptance 6, 8)', () => {
	const invariantEvidence = (report: CoverageReport, rule: string) => report.rows.find(row => row.nodeId === rule)!.evidence.filter(item => item.kind === 'invariant_anchor')

	it('counts the rows whose computed outcome is the anchor\'s outcome and evaluates the Predicate after the operation', async () => {
		const { engine, ids } = await workspace()
		const report = await computeCoverage(await indexOf(engine))
		const evidence = invariantEvidence(report, ids['tmp:inv']!)
		// 照 `effect` 證得出（建模擴充第 7 步，D464 (2)、D495）：範圍裡有例子列，層級升到證明，假設多一條前提的說明。
		expect(evidence).toEqual([expect.objectContaining({ level: 'proved', operationId: ids['tmp:op'], outcome: await outcomeId(engine, ids['tmp:op']!, 'created') })])
		expect(evidence[0]!.claim).toContain('on 1 example row(s)')
		expect(evidence[0]!.assumptions).toEqual([INVARIANT_EXAMPLES_ASSUMPTIONS[0], OPERATION_INVARIANT_PROOF_ASSUMPTION])
		expect(report.findings.filter(item => item.nodeId === ids['tmp:inv'] && item.kind !== 'information')).toEqual([])
	})

	it('states the largest size it finished when the invariant reads a list without maxItems (D496 (2))', async () => {
		// 清單沒有 maxItems，證不完；操作把每一筆都改成啟用，所以操作之後啟用的筆數就是全部的筆數。
		const open = { op: 'create', kind: 'noun', alias: 'tmp:seen', data: noun('sessions', { type: 'list', fields: [{ key: 'active', type: { type: 'boolean' } }] }) } as const
		const active = { op: 'count', list: 'sessions', where: { op: 'eq', args: [{ field: 'active' }, bool(true)] } }
		const rows = [{ title: '一個工作階段', values: { callerIsToken: false, tokenCount: '0', tokens: [], sessions: [{ active: false }] }, expect: { outcome: 'created' } }]
		const { engine, ids } = await workspace([
			open,
			{ op: 'create', kind: 'rule', alias: 'tmp:fx2', data: { parent: 'tmp:f', statement: '建立之後工作階段都啟用。', anchors: [{ operationId: 'createToken', kind: 'effect', outcome: 'created' }], expression: { effects: [{ outcome: 'created', set: { sessions: { op: 'map', set: { active: bool(true) } } } }] } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:inv2', data: { parent: 'tmp:f', statement: '建立之後沒有停用的工作階段。', anchors: [{ operationId: 'createToken', kind: 'invariant', outcome: 'created', predicate: 'allActive' }], expression: { predicates: { allActive: { predicate: { op: 'eq', args: [active, { op: 'count', list: 'sessions' }] } } } } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario(rows), examples: { inputs: ['callerIsToken', 'tokenCount', 'tokens', 'sessions'], expects: [{ outcome: true }], rows: rows.map(row => ({ ...row, source: 'requirement' })) } } },
		] as unknown as readonly SemanticOperation[], JSON.parse(JSON.stringify(BASE).replace('"changes":["tokenCount",', '"changes":["sessions","tokenCount",')) as readonly SemanticOperation[])
		const report = await computeCoverage(await indexOf(engine))
		const [evidence] = invariantEvidence(report, ids['tmp:inv2']!)
		expect(evidence).toMatchObject({ level: 'bounded', operationId: ids['tmp:op'], size: expect.any(Number) })
		expect(evidence!.claim).toMatch(/With at most [1-9]\d* item\(s\) in each list, the Predicate still holds after the outcome's effects for every such input it can be evaluated for\. Longer lists were not finished\. The size is the one before the operation/u)
	})

	it('is unfinished when no row reaches the outcome, and a violated Predicate after the operation is a contradiction', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario([ROWS[1]!, ROWS[2]!]) }])
		const report = await computeCoverage(await indexOf(engine))
		expect(invariantEvidence(report, ids['tmp:inv']!)).toEqual([])
		expect(report.findings.filter(item => item.nodeId === ids['tmp:inv'] && item.kind !== 'information').map(item => [item.kind, item.code, item.path])).toEqual([['unfinished', 'anchor.invariant_examples_empty', '/anchors/0']])
		// 上限改成 0：建立之後 token 數是 1，不成立（Predicate 用操作後的值求）。
		const { engine: second, ids: secondIds } = await workspace()
		const inv = secondIds['tmp:inv']!
		await write(second, [{ op: 'update', id: inv, data: { parent: secondIds['tmp:f'], statement: '建立之後沒有 token。', anchors: [{ operationId: 'createToken', kind: 'invariant', outcome: 'created', predicate: 'withinLimit' }], expression: { predicates: { withinLimit: { predicate: { op: 'lte', args: [{ noun: 'tokenCount' }, int('0')] } } } } } }], { [inv]: await revisionOf(second, 'rule', inv) })
		expect(pick(await validate(second), ['example.invariant']).map(item => [item[1], item[3]])).toEqual([['example.invariant_violated', '/examples/rows/0']])
	})

	it('writes the new assumption into the evidence and the handoff', () => {
		const assumption = 'The example values are taken as unchanged along the eventPath; the operation under test changes them as its effects say (the model has no data).'
		expect(INVARIANT_EXAMPLES_ASSUMPTIONS[0]).toBe(assumption)
		expect(HANDOFF_ANALYSIS_ASSUMPTIONS).toContain(assumption)
	})
})

describe('the operation column of a decision table takes the operation under test (acceptance 5)', () => {
	it('decides a table with an operation column for the rows and compares its output', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:archived', data: noun('projectArchived', { type: 'boolean' }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:m', data: { parent: 'tmp:f', statement: '封存中的專案不能建立 token。', anchors: [{ operationId: 'createToken', kind: 'permission' }], decisionTable: {
				key: 'tokenPermissions', inputs: [{ operation: true }, 'projectArchived'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique',
				rules: [
					{ key: 'archived', when: { operation: 'createToken', projectArchived: true }, then: { result: 'forbidden' } },
					{ key: 'open', when: { operation: 'createToken', projectArchived: false }, then: { result: 'created' } },
				],
			} } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario(), examples: { inputs: ['callerIsToken', 'tokenCount', 'projectArchived'], expects: [{ outcome: true }], rows: [
				{ title: '封存中', source: 'requirement', values: { callerIsToken: false, tokenCount: '0', projectArchived: true }, expect: { outcome: 'forbidden' } },
				{ title: '開著', source: 'requirement', values: { callerIsToken: false, tokenCount: '0', projectArchived: false }, expect: { outcome: 'forbidden' } },
			] } } },
		])
		const statuses = await rowStatuses(engine, ids['tmp:s']!)
		expect(statuses[0]).toEqual({ outcome: ['consistent', 'forbidden'] })
		expect(statuses[1]).toEqual({ outcome: ['mismatch', 'created'] })
		// D380：列給齊了表的輸入（操作欄由受測的操作給），這張表在列的 `tables` 裡。
		const table = 'tokenPermissions'
		const view = (await readSemanticNodeById(engine, ids['tmp:s']!)).view!
		expect(view.examples!.rows!.map(row => row.tables.map(item => [item.table, item.status]))).toEqual([[[table, 'consistent']], [[table, 'consistent']]])
	})
})

describe('Impact, handoff and focused validation (acceptance 7)', () => {
	it('lists the rows when the effect Rule or the operation changes', async () => {
		const { engine, ids } = await workspace()
		const rows = examplesOf(await stored(engine, 'scenario', ids['tmp:s']!))!.rows
		const before = await indexOf(engine)
		const fx = ids['tmp:fx']!
		const data = await stored(engine, 'rule', fx)
		const expression = structuredClone(data.expression) as JsonObject
		const effect = (expression.effects as JsonObject[])[0]!
		const count = ids['tmp:count']!
		;(effect.set as JsonObject)[count] = { op: 'add', args: [{ noun: count }, int('2')] }
		await write(engine, [{ op: 'update', id: fx, data: { ...data, expression } }], { [fx]: await revisionOf(engine, 'rule', fx) })
		const affected = computeImpact(await indexOf(engine), [fx], PRODUCT_IMPACT_POLICY, new Set(), before).filter(node => node.kind === EXAMPLE_ROW_KIND)
		expect(affected.map(node => node.id).sort()).toEqual(rows.map(row => row.id).sort())
		// 操作本身改了（例如加一個結果）：每一列都受影響。
		const op = ids['tmp:op']!
		const opData = await stored(engine, 'operation', op)
		const base2 = await indexOf(engine)
		await write(engine, [{ op: 'update', id: op, data: { ...opData, outcomes: [...(opData.outcomes as JsonObject[]), outcome('throttled', 'failure', { source: 'environment' })] } }], { [op]: await revisionOf(engine, 'operation', op) })
		const second = computeImpact(await indexOf(engine), [op], PRODUCT_IMPACT_POLICY, new Set(), base2).filter(node => node.kind === EXAMPLE_ROW_KIND)
		expect(second.map(node => node.id).sort()).toEqual(rows.map(row => row.id).sort())
	})

	it('expands the operation under test in a handoff', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: '只有情境', summary: '只有情境的 Feature。' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:g', statement: '說明。' } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario(), demonstrates: ['tmp:r'] } },
		])
		const expansion = expandHandoffScope(await indexOf(engine), ids['tmp:g']!)
		expect(expansion.definitions).toEqual(expect.arrayContaining([expect.objectContaining({ id: ids['tmp:op'], kind: 'operation' })]))
	})

	it('focused validation of the Scenario equals the whole Workspace', async () => {
		const rows = [{ ...ROWS[0]!, expect: { outcome: 'created', 'after.tokenCount': '2' } }, { title: '外部失敗', values: { callerIsToken: false, tokenCount: '0', tokens: [] }, expect: { outcome: 'unavailable' } }]
		const { engine, ids } = await workspace([{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario(rows) }])
		const full = await validate(engine)
		const file = `semantic/scenarios/${ids['tmp:s']}.json`
		expect(full.filter(item => item.file === file && item.code.startsWith('example.')).length).toBeGreaterThan(1)
		clearFocusedCache()
		const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
		expect(focused).toEqual(full.filter(item => item.file === file))
	})
})

describe('Gherkin export (acceptance 9)', () => {
	it('writes the outcome code and the after values of each row', async () => {
		const { engine, ids } = await workspace()
		const content = (await exportGherkin(engine, { id: ids['tmp:f']! })).files[0]!.content
		expect(content).toContain('Then 結果是 CREATED')
		expect(content).toContain('Then 結果是 FORBIDDEN')
		// 受測的操作照引用的顯示（title）。
		expect(content).toContain('When 呼叫 建立 token')
	})
})

// PR #296 review（2026-12-21）：驗收依據 11 §2「受測的操作和結果」的判讀和現況、§6 的 D491、21 §5 的 Scenario 共用部分；
// D463 (1)(3)、D464 (2)、D377、D490 (2)、D455 (3)、D489 (1)、D491 (1)(2)、D476 (C)、D314、D487。
describe('PR #296 review: effects, names, Impact and diagnostics', () => {
	it('computes the after value of a constant effect without the noun\'s value before (D455 "merge conflict keeps the draft")', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:conflict', data: noun('hasConflict', { type: 'boolean' }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:draft', data: noun('draftKept', { type: 'boolean' }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:quota', data: noun('quota', { type: 'integer', min: '0', max: '9' }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:step', data: noun('lastStep', { type: 'integer', min: '0', max: '9' }) },
			{ op: 'create', kind: 'operation', alias: 'tmp:merge', data: { key: 'mergeChangeSet', title: '合併變更集', outcomes: [outcome('merged', 'success', { changes: ['draftKept', 'lastStep'] }), outcome('conflict', 'failure', { changes: ['draftKept'] })] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:noConflict', data: { parent: 'tmp:f', statement: '有衝突時不能合併。', anchors: [{ operationId: 'mergeChangeSet', kind: 'condition', outcome: 'conflict', predicate: 'clean' }], expression: { predicates: { clean: { predicate: { op: 'eq', args: [{ noun: 'hasConflict' }, bool(false)] } } } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:keep', data: { parent: 'tmp:f', statement: '合併遇到衝突時草稿保留；合併之後草稿不留，記下配額。', anchors: [{ operationId: 'mergeChangeSet', kind: 'effect', outcome: 'conflict' }, { operationId: 'mergeChangeSet', kind: 'effect', outcome: 'merged' }], expression: { effects: [
				{ outcome: 'conflict', set: { draftKept: bool(true) } },
				{ outcome: 'merged', set: { draftKept: bool(false), lastStep: { op: 'add', args: [{ noun: 'quota' }, int('0')] } } },
			] } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:m', data: { title: '合併遇到衝突', given: ['有 {{ref:hasConflict}}'], when: ['使用者 {{ref:mergeChangeSet}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:noConflict'], examples: { inputs: ['hasConflict', 'quota'], expects: [{ outcome: true }, { after: 'draftKept' }, { after: 'lastStep' }], rows: [
				{ title: '衝突', source: 'requirement', values: { hasConflict: true, quota: '3' }, expect: { outcome: 'conflict', 'after.draftKept': true } },
				{ title: '沒有衝突', source: 'requirement', values: { hasConflict: false, quota: '3' }, expect: { outcome: 'merged', 'after.draftKept': false, 'after.lastStep': '3' } },
			] } } },
		])
		// `draftKept`、`lastStep` 都不是輸入欄：`effect` 只寫不讀，不需要它們操作前的值。
		expect(await rowStatuses(engine, ids['tmp:m']!)).toEqual([
			{ 'outcome': ['consistent', 'conflict'], 'after.draftKept': ['consistent', true] },
			{ 'outcome': ['consistent', 'merged'], 'after.draftKept': ['consistent', false], 'after.lastStep': ['consistent', '3'] },
		])
		expect(pick(await validate(engine), ['example.'])).toEqual([])
	})

	it('reads an after column back by ID when its display name collides, and writes it back unchanged (D377, D490 (2))', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:t', data: { parent: 'tmp:f', statement: '表。', decisionTable: { key: 'after', inputs: ['callerIsToken'], outputs: [{ key: 'tokenCount', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
				{ key: 'y', when: { callerIsToken: true }, then: { tokenCount: true } }, { key: 'n', when: { callerIsToken: false }, then: { tokenCount: false } },
			] } } },
		])
		const base = { ...scenario([]), demonstrates: [ids['tmp:perm']] }
		// 兩欄都用名稱寫：都是 `after.tokenCount`，兩欄都拒絕。
		const byName = await refusal(write(engine, [{ op: 'create', kind: 'scenario', data: { ...base, examples: { inputs: ['callerIsToken', 'tokenCount', 'tokens'], expects: [{ outcome: true }, { after: 'tokenCount' }, { output: 'after.tokenCount' }], rows: [
			{ title: 'a', source: 'requirement', values: { callerIsToken: false, tokenCount: '0', tokens: [] }, expect: { outcome: 'created' } },
		] } } }]))
		expect(byName).toEqual([['semantic.examples_invalid', '/operations/0/data/examples/expects/1'], ['semantic.examples_invalid', '/operations/0/data/examples/expects/2']])
		const outputId = (((await stored(engine, 'rule', ids['tmp:t']!)).decisionTable as JsonObject).outputs as JsonObject[])[0]!.id as string
		const [A, B, C] = ['019b0000-0000-7000-8000-000000000001', '019b0000-0000-7000-8000-000000000002', '019b0000-0000-7000-8000-000000000003']
		const written = await write(engine, [{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...base, examples: { inputs: ['callerIsToken', 'tokenCount', 'tokens'], expects: [{ id: A, source: { outcome: true } }, { id: B, source: { after: ids['tmp:count'] } }, { id: C, source: { output: outputId } }], rows: [
			{ title: 'a', source: 'requirement', values: { callerIsToken: false, tokenCount: '0', tokens: [] }, expect: { outcome: 'created', [B]: '1', [C]: false } },
		] } } }])
		const id = written.aliases['tmp:s']!
		const data = await stored(engine, 'scenario', id)
		const shown = (await readSemanticNodeById(engine, id)).view!.node.data as JsonObject
		expect(((shown.examples as JsonObject).expects as JsonObject[]).map(column => column.source)).toEqual([{ outcome: true }, { after: ids['tmp:count'] }, { output: outputId }])
		await write(engine, [{ op: 'update', id, data: shown }], { [id]: await revisionOf(engine, 'scenario', id) })
		expect(await stored(engine, 'scenario', id)).toEqual(data)
		expect(pick(await validate(engine), ['example.'])).toEqual([])
	})

	it('refuses only the other column written by name when a noun is also named outcome; by ID it writes, reads back by ID, and survives a rename (11 §7.3 precedent)', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'noun', alias: 'tmp:o', data: noun('outcome', { type: 'boolean' }) }])
		const base = { ...scenario([]), demonstrates: [ids['tmp:perm']] }
		const byName = await refusal(write(engine, [{ op: 'create', kind: 'scenario', data: { ...base, examples: { inputs: ['callerIsToken', 'tokenCount', 'tokens', 'outcome'], expects: [{ outcome: true }], rows: [
			{ title: 'a', source: 'requirement', values: { callerIsToken: false, tokenCount: '0', tokens: [], outcome: true }, expect: { outcome: 'created' } },
		] } } }]))
		// 結果欄沒有 ID 寫法，不在拒絕裡；用名稱寫的名詞欄拒絕（格子寫顯示名稱分不出是哪一欄，另外報）。
		expect(byName.filter(([code]) => code === 'semantic.examples_invalid')).toEqual([['semantic.examples_invalid', '/operations/0/data/examples/inputs/3']])
		const [A, B] = ['019b0000-0000-7000-8000-00000000000a', '019b0000-0000-7000-8000-00000000000b']
		const written = await write(engine, [{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...base, then: [`結果是 {{value:${B}}}`], examples: { inputs: ['callerIsToken', 'tokenCount', 'tokens', { id: A, source: { noun: ids['tmp:o'] } }], expects: [{ id: B, source: { outcome: true } }], rows: [
			{ title: 'a', source: 'requirement', values: { callerIsToken: false, tokenCount: '0', tokens: [], [A]: true }, expect: { [B]: 'created' } },
		] } } }])
		const id = written.aliases['tmp:s']!
		const data = await stored(engine, 'scenario', id)
		const shown = (await readSemanticNodeById(engine, id)).view!.node.data as JsonObject
		const examples = shown.examples as JsonObject
		expect((examples.rows as JsonObject[])[0]!.expect).toEqual({ [B]: 'created' })
		expect(((examples.rows as JsonObject[])[0]!.values as JsonObject)[A]).toBe(true)
		await write(engine, [{ op: 'update', id, data: shown }], { [id]: await revisionOf(engine, 'scenario', id) })
		expect(await stored(engine, 'scenario', id)).toEqual(data)
		expect(pick(await validate(engine), ['example.'])).toEqual([])

		// 名詞之後才改名成 `outcome`：讀回改寫 ID，原樣寫回存的內容不變。
		const { engine: second, ids: secondIds } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:o', data: noun('outcomeFlag', { type: 'boolean' }) },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario([]), examples: { inputs: ['callerIsToken', 'tokenCount', 'outcomeFlag'], expects: [{ outcome: true }], rows: [
				{ title: 'a', source: 'requirement', values: { callerIsToken: false, tokenCount: '0', outcomeFlag: true }, expect: { outcome: 'created' } },
			] } } },
		])
		const flag = secondIds['tmp:o']!
		const flagData = await stored(second, 'noun', flag)
		await write(second, [{ op: 'update', id: flag, data: { ...flagData, key: 'outcome' } }], { [flag]: await revisionOf(second, 'noun', flag) })
		const sid = secondIds['tmp:s']!
		const before = await stored(second, 'scenario', sid)
		const view = (await readSemanticNodeById(second, sid)).view!.node.data as JsonObject
		const viewExamples = view.examples as JsonObject
		const stepsAndExamples = examplesOf(before)!
		expect((viewExamples.inputs as JsonObject[])[2]).toEqual({ id: stepsAndExamples.inputs[2]!.id, source: { noun: flag } })
		expect(Object.keys((viewExamples.rows as JsonObject[])[0]!.expect as JsonObject)).toEqual([stepsAndExamples.expects[0]!.id])
		await write(second, [{ op: 'update', id: sid, data: view }], { [sid]: await revisionOf(second, 'scenario', sid) })
		expect(await stored(second, 'scenario', sid)).toEqual(before)
	})

	it('lists every row when when names a different operation (21 §5, D490)', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario(ROWS, { then: ['看到結果'], examples: { inputs: ['callerIsToken', 'tokenCount', 'tokens'], expects: [], rows: ROWS.map(row => ({ title: row.title, source: 'requirement', values: row.values, expect: {} })) } }) }])
		const id = ids['tmp:s']!
		const before = await indexOf(engine)
		const data = await stored(engine, 'scenario', id)
		const when = JSON.parse(JSON.stringify(data.when).replaceAll(ids['tmp:op']!, ids['tmp:other']!))
		await write(engine, [{ op: 'update', id, data: { ...data, when } }], { [id]: await revisionOf(engine, 'scenario', id) })
		const affected = computeImpact(await indexOf(engine), [id], PRODUCT_IMPACT_POLICY, new Set(), before).filter(node => node.kind === EXAMPLE_ROW_KIND)
		expect(affected.map(node => node.id).sort()).toEqual(examplesOf(data)!.rows.map(row => row.id).sort())
		// 只改步驟的文字、指到的操作不變：列不受影響。
		const base2 = await indexOf(engine)
		const again = await stored(engine, 'scenario', id)
		const reworded = JSON.parse(JSON.stringify(again.when).replace('呼叫 ', '再呼叫 '))
		await write(engine, [{ op: 'update', id, data: { ...again, when: reworded } }], { [id]: await revisionOf(engine, 'scenario', id) })
		expect(computeImpact(await indexOf(engine), [id], PRODUCT_IMPACT_POLICY, new Set(), base2).filter(node => node.kind === EXAMPLE_ROW_KIND)).toEqual([])
	})

	it('lists the rows of an anchored Rule when Impact has no base', async () => {
		const { engine, ids } = await workspace()
		const rows = examplesOf(await stored(engine, 'scenario', ids['tmp:s']!))!.rows.map(row => row.id).sort()
		const head = await indexOf(engine)
		for (const rule of ['tmp:fx', 'tmp:room']) expect(computeImpact(head, [ids[rule]!], PRODUCT_IMPACT_POLICY).filter(node => node.kind === EXAMPLE_ROW_KIND).map(node => node.id).sort()).toEqual(rows)
	})

	it('reports two effects of an outcome that disagree as a known contradiction (D464 (2))', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:fx2', data: { parent: 'tmp:f', statement: '另一個效果。', anchors: [{ operationId: 'createToken', kind: 'effect', outcome: 'created' }], expression: { effects: [{ outcome: 'created', set: { tokenCount: { op: 'add', args: [{ noun: 'tokenCount' }, int('2')] } } }] } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario([{ ...ROWS[0]!, expect: { outcome: 'created', 'after.tokenCount': '1' } }]) },
		])
		const file = `semantic/scenarios/${ids['tmp:s']}.json`
		const found = pick(await validate(engine), ['example.']).filter(item => item[1] !== 'example.invariant_out_of_scope')
		expect(found.map(([level, code, at, path]) => [level, code, at, path.split('/').slice(0, 4).join('/')])).toEqual([['advisory', 'example.effect_conflict', file, '/examples/rows/0']])
		expect(withoutLifecycleChecks(await validate(engine)).find(item => item.code === 'example.effect_conflict')).toMatchObject({ kind: 'knownContradiction' })
		expect((await rowStatuses(engine, ids['tmp:s']!))[0]!['after.tokenCount']![0]).toBe('conflict')
	})

	it('merges the effects on a list noun field by field and compares only the fields both change (D495 (2))', async () => {
		const map = (set: Readonly<Record<string, unknown>>) => ({ op: 'map', set })
		const setup = (second: Readonly<Record<string, unknown>>, expected: unknown) => workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:badges', data: noun('badges', { type: 'list', maxItems: 3, fields: [{ key: 'active', type: { type: 'boolean' } }, { key: 'seen', type: { type: 'boolean' } }] }) },
			{ op: 'create', kind: 'operation', alias: 'tmp:mark', data: { key: 'markBadges', title: '標記徽章', outcomes: [outcome('marked', 'success', { changes: ['badges'] })] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:fa', data: { parent: 'tmp:f', statement: '標記之後徽章都啟用。', anchors: [{ operationId: 'markBadges', kind: 'effect', outcome: 'marked' }], expression: { effects: [{ outcome: 'marked', set: { badges: map({ active: bool(true) }) } }] } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:fb', data: { parent: 'tmp:f', statement: '標記之後徽章的另一個欄位。', anchors: [{ operationId: 'markBadges', kind: 'effect', outcome: 'marked' }], expression: { effects: [{ outcome: 'marked', set: { badges: map(second) } }] } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '標記', given: ['有 {{ref:badges}}'], when: ['呼叫 {{ref:markBadges}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:fa'], examples: { inputs: ['badges'], expects: [{ outcome: true }, { after: 'badges' }], rows: [
				{ title: '一個徽章', source: 'requirement', values: { badges: [{ active: false, seen: false }] }, expect: { outcome: 'marked', 'after.badges': expected } },
			] } } },
		])
		// 兩個 `effect` 改不同的欄位：不比，after 每個欄位取改它的 `effect`。
		const { engine, ids } = await setup({ seen: bool(true) }, [{ active: true, seen: true }])
		const codes = ['example.', 'effect.conflict']
		expect(pick(await validate(engine), codes).filter(item => item[1] !== 'example.invariant_out_of_scope')).toEqual([])
		expect((await rowStatuses(engine, ids['tmp:s']!))[0]!['after.badges']).toEqual(['consistent', [{ active: true, seen: true }]])
		// 兩個都改 `active`、值不同：例子列和模型兩邊都報（D482 (2)）。
		const shared = await setup({ active: bool(false), seen: bool(true) }, [{ active: true, seen: true }])
		const found = pick(await validate(shared.engine), codes).filter(item => item[1] !== 'example.invariant_out_of_scope')
		expect(found.map(([, code, file, path]) => [code, file, path.split('/').slice(0, 4).join('/')])).toEqual([
			['effect.conflict', `semantic/operations/${shared.ids['tmp:mark']}.json`, '/outcomes/0'],
			['example.effect_conflict', `semantic/scenarios/${shared.ids['tmp:s']}.json`, '/examples/rows/0'],
		])
		expect((await rowStatuses(shared.engine, shared.ids['tmp:s']!))[0]!['after.badges']![0]).toBe('conflict')
	})

	it('keeps the value of a noun no outcome changes even when the outcome cannot be computed (D463 (1))', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:region', data: noun('region', { type: 'text' }) },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario([]), examples: { inputs: ['tokenCount', 'region'], expects: [{ outcome: true }, { after: 'region' }], rows: [
				{ title: '不知道呼叫者', source: 'requirement', values: { tokenCount: '0', region: 'tw' }, expect: { outcome: 'created', 'after.region': 'tw' } },
			] } } },
		])
		const statuses = await rowStatuses(engine, ids['tmp:s']!)
		// 沒給 `callerIsToken`，結果求不出；`region` 沒有任何結果改它，after 照樣是操作前的值。
		expect(statuses[0]!['outcome']![0]).toBe('notEvaluable')
		expect(statuses[0]!['after.region']).toEqual(['consistent', 'tw'])
	})

	it('treats an outcome left open by a text-only anchor as expressed, not verified by the model (D455 (3), D489 (1))', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:text', data: { parent: 'tmp:f', statement: '停權的呼叫者不能建立 token。', anchors: [{ operationId: 'createToken', kind: 'permission', outcome: 'forbidden' }] } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario([{ title: '第一個 token', values: { callerIsToken: false, tokenCount: '0', tokens: [] }, expect: { outcome: 'created', 'after.tokenCount': '1' } }]) },
		])
		const found = pick(await validate(engine), ['example.']).filter(item => item[1] !== 'example.invariant_out_of_scope')
		expect(found.map(item => [item[0], item[1]])).toEqual([['advisory', 'example.model_unverifiable'], ['advisory', 'example.model_unverifiable']])
		expect(await rowStatuses(engine, ids['tmp:s']!)).toEqual([{ 'outcome': ['unverifiable', undefined], 'after.tokenCount': ['unverifiable', undefined] }])
	})

	it('reports a list an effect computes with duplicate identities as an effect out of range (D314, D487)', async () => {
		const { engine } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:views', data: noun('views', { type: 'list', maxItems: 3, identity: 'code', fields: [{ key: 'code', type: { type: 'integer', min: '0', max: '9' } }] }) },
			{ op: 'create', kind: 'operation', alias: 'tmp:reset', data: { key: 'resetViews', title: '重設檢視', outcomes: [outcome('reset', 'success', { changes: ['views'] })] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:fx3', data: { parent: 'tmp:f', statement: '重設之後每個檢視的代碼都是 0。', anchors: [{ operationId: 'resetViews', kind: 'effect', outcome: 'reset' }], expression: { effects: [{ outcome: 'reset', set: { views: { op: 'map', set: { code: int('0') } } } }] } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '重設', given: ['有 {{ref:views}}'], when: ['重設 {{ref:resetViews}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:fx3'], examples: { inputs: ['views'], expects: [{ outcome: true }, { after: 'views' }], rows: [
				{ title: '兩個', source: 'requirement', values: { views: [{ code: '1' }, { code: '2' }] }, expect: { outcome: 'reset', 'after.views': [{ code: '0' }, { code: '0' }] } },
			] } } },
		])
		const found = pick(await validate(engine), ['example.'])
		expect(found.map(item => [item[0], item[1], item[3].split('/').slice(0, 4).join('/')])).toEqual([['advisory', 'example.effect_out_of_range', '/examples/rows/0']])
	})

	it('refuses assume on an invariant anchored on an operation (A, D491 (1))', async () => {
		const { engine, ids } = await workspace([])
		expect(await refusal(write(engine, [{ op: 'create', kind: 'rule', data: { parent: ids['tmp:f'], statement: '建立之後最多 5 個 token。', anchors: [{ operationId: 'createToken', kind: 'invariant', outcome: 'created', predicate: 'withinLimit', assume: { op: 'eq', args: [{ noun: 'callerIsToken' }, bool(false)] } }], expression: { predicates: { withinLimit: { predicate: { op: 'lte', args: [{ noun: 'tokenCount' }, int('5')] } } } } } }]))).toEqual([['semantic.anchor_assume_misplaced', '/operations/0/data/anchors/0/assume']])
	})

	it('reports outcome and after columns whose when names a noun but no operation as errors (B, example.operation_missing)', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario(ROWS, { when: ['改 {{ref:tokenCount}}'] }) }])
		const file = `semantic/scenarios/${ids['tmp:s']}.json`
		expect(pick(await validate(engine), ['example.operation'])).toEqual([0, 1, 2, 3].map(index => ['error', 'example.operation_missing', file, `/examples/expects/${index}/source`]))
	})
})

describe('PR #296 review: outcomes decided elsewhere or by a table', () => {
	const door = keyViewOf({ subject: { title: '門', summary: '刷卡開門' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } } as never)

	// 第 6 步（D493 (2)）之後 `whenUnavailable` 的結果算得出：事件在列的狀態不可用時換成它（原本是「已表達、模型不可驗」）。
	it('computes the outcome a whenUnavailable names from the state before the operation, and counts it through the outcome column (D463 (3), D491 (2), D493 (2))', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: door }])
		const written = await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:card', data: noun('cardValid', { type: 'boolean' }) },
			{ op: 'create', kind: 'operation', alias: 'tmp:open', data: { key: 'openDoor', title: '開門', outcomes: [outcome('opened', 'success', { events: [{ lifecycleId: ids['tmp:door'], event: 'open', whenUnavailable: 'jammed' }] }), outcome('rejected', 'failure'), outcome('jammed', 'failure')] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:cardRule', data: { parent: ids['tmp:f'], statement: '卡片無效不開門。', anchors: [{ operationId: 'openDoor', kind: 'condition', outcome: 'rejected', predicate: 'valid' }], expression: { predicates: { valid: { predicate: { op: 'eq', args: [{ noun: 'cardValid' }, bool(true)] } } } } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '刷卡', given: ['有一張卡'], when: ['刷卡 {{ref:openDoor}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:cardRule'], examples: { inputs: ['cardValid', { lifecycleId: ids['tmp:door'] }], expects: [{ outcome: true }], rows: [
				{ title: '卡住', source: 'requirement', values: { cardValid: true, door: 'opened' }, expect: { outcome: 'jammed' } },
				{ title: '開了', source: 'requirement', values: { cardValid: true, door: 'closed' }, expect: { outcome: 'opened' } },
			] } } },
		])
		expect(pick(await validate(engine), ['example.'])).toEqual([])
		expect(await rowStatuses(engine, written.aliases['tmp:s']!)).toEqual([{ outcome: ['consistent', 'jammed'] }, { outcome: ['consistent', 'opened'] }])
		const report = await computeCoverage(await indexOf(engine))
		const open = report.operations.find(row => row.nodeId === written.aliases['tmp:open'])!
		expect(open.outcomes.map(item => [item.key, item.result])).toEqual([['opened', 'passed'], ['rejected', 'not_hit'], ['jammed', 'passed']])
	})

	it('composes one of several success outcomes from a decision table (D463 (3), D489 (2))', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:fast', data: noun('fastLane', { type: 'boolean' }) },
			{ op: 'create', kind: 'operation', alias: 'tmp:ship', data: { key: 'shipOrder', title: '出貨', outcomes: [outcome('shippedFast', 'success'), outcome('shippedSlow', 'success'), outcome('held', 'failure')] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:lane', data: { parent: 'tmp:f', statement: '快速通道走快遞。', anchors: [{ operationId: 'shipOrder', kind: 'condition' }], decisionTable: {
				key: 'laneTable', inputs: ['fastLane'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique',
				rules: [{ key: 'fast', when: { fastLane: true }, then: { result: 'shippedFast' } }, { key: 'slow', when: { fastLane: false }, then: { result: 'shippedSlow' } }],
			} } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '出貨', given: ['有訂單'], when: ['出貨 {{ref:shipOrder}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:lane'], examples: { inputs: ['fastLane'], expects: [{ outcome: true }], rows: [
				{ title: '快', source: 'requirement', values: { fastLane: true }, expect: { outcome: 'shippedFast' } },
				{ title: '慢', source: 'requirement', values: { fastLane: false }, expect: { outcome: 'shippedFast' } },
			] } } },
		])
		expect(await rowStatuses(engine, ids['tmp:s']!)).toEqual([{ outcome: ['consistent', 'shippedFast'] }, { outcome: ['mismatch', 'shippedSlow'] }])
		const report = await computeCoverage(await indexOf(engine))
		const ship = report.operations.find(row => row.nodeId === ids['tmp:ship'])!
		// 結果欄不符時，預期的 shippedFast 和算出的 shippedSlow 都是直接的目標（比照 D476 (C)）。
		expect(ship.outcomes.map(item => [item.key, item.result])).toEqual([['shippedFast', 'mismatch'], ['shippedSlow', 'mismatch'], ['held', 'not_hit']])
	})
})

describe('PR #296 review: operation outcome targets in the coverage report (D491 (2))', () => {
	it('lists each outcome of each operation that is not deleted, with the results and gaps counted in the summary', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'operation', alias: 'tmp:gone', data: { key: 'archiveToken', title: '封存 token', outcomes: [outcome('archived', 'success')] } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario() },
			{ op: 'create', kind: 'scenario', alias: 'tmp:n', data: { ...scenario([{ title: '只看 after', values: { callerIsToken: false, tokenCount: '1', tokens: [] }, expect: { 'after.tokenCount': '2' } }]), then: ['看到數量'], examples: { inputs: ['callerIsToken', 'tokenCount', 'tokens'], expects: [{ after: 'tokenCount' }], rows: [{ title: '只看 after', source: 'requirement', values: { callerIsToken: false, tokenCount: '1', tokens: [] }, expect: { 'after.tokenCount': '2' } }] } } },
		])
		await softDelete(engine, 'operation', ids['tmp:gone']!)
		const report = await computeCoverage(await indexOf(engine))
		expect(report.operations.map(row => row.nodeId).sort()).toEqual([ids['tmp:op']!, ids['tmp:other']!].sort())
		const create = report.operations.find(row => row.nodeId === ids['tmp:op'])!
		expect(create).toMatchObject({ nodeKind: 'operation', key: 'createToken', file: `semantic/operations/${ids['tmp:op']}.json` })
		// created 有結果欄一致的列（也有只缺結果欄的列，通過比較強）；unavailable 沒有列命中，是缺口。
		expect(create.outcomes.map(item => [item.key, item.path, item.result])).toEqual([['created', '/outcomes/0', 'passed'], ['forbidden', '/outcomes/1', 'passed'], ['full', '/outcomes/2', 'passed'], ['unavailable', '/outcomes/3', 'not_hit']])
		expect(create.outcomes[0]!.scenarios.map(item => [item.scenarioId, item.counts])).toEqual(expect.arrayContaining([[ids['tmp:s'], { passed: 1 }], [ids['tmp:n'], { no_expected: 1 }]]))
		expect(create.outcomes[3]).toMatchObject({ kind: 'failure', source: 'environment' })
		const revoke = report.operations.find(row => row.nodeId === ids['tmp:other'])!
		expect(revoke.outcomes.map(item => [item.key, item.result])).toEqual([['revoked', 'not_hit']])
		expect(report.summary.operationOutcomes).toEqual({ operations: 2, counts: { not_hit: 2, unchecked: 0, unreachable: 0, no_expected: 0, not_evaluable: 0, inconclusive: 0, mismatch: 0, passed: 3 }, gaps: 2 })
		// Rule 上的結果錨點和 `effect` 目標照舊。
		expect(report.rows.find(row => row.nodeId === ids['tmp:fx'])!.exampleTargets.targets.map(target => target.kind)).toEqual(['effect'])
	})

	it('counts a row with only an after column as a hit without an outcome column', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'scenario', alias: 'tmp:n', data: { ...scenario([]), then: ['看到數量'], examples: { inputs: ['callerIsToken', 'tokenCount', 'tokens'], expects: [{ after: 'tokenCount' }], rows: [{ title: '只看 after', source: 'requirement', values: { callerIsToken: false, tokenCount: '1', tokens: [] }, expect: { 'after.tokenCount': '2' } }] } } },
		])
		const report = await computeCoverage(await indexOf(engine))
		const create = report.operations.find(row => row.nodeId === ids['tmp:op'])!
		expect(create.outcomes.map(item => [item.key, item.result])).toEqual([['created', 'no_expected'], ['forbidden', 'not_hit'], ['full', 'not_hit'], ['unavailable', 'not_hit']])
	})

	it('binds the waiver of an outcome or after contradiction to the operation and the Rules anchored on it', async () => {
		const rows = [{ ...ROWS[0]!, expect: { outcome: 'created', 'after.tokenCount': '2' } }]
		const { engine, ids } = await workspace([{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario(rows) }])
		const index = await indexOf(engine)
		const examples = examplesOf(await stored(engine, 'scenario', ids['tmp:s']!))!
		const row = examples.rows[0]!.id
		const scope = contradictionScope(index)
		const nodes = (column: number) => scope.of(ids['tmp:s']!, `/examples/rows/${row}/expect/${examples.expects[column]!.id}`)!.map(unit => unit.row ?? unit.node)
		const after = nodes(1)
		expect(after).toEqual(expect.arrayContaining([ids['tmp:s'], row, ids['tmp:op'], ids['tmp:fx'], ids['tmp:perm'], ids['tmp:room'], ids['tmp:count']]))
		const outcomeNodes = nodes(0)
		expect(outcomeNodes).toEqual(expect.arrayContaining([ids['tmp:op'], ids['tmp:perm'], ids['tmp:room']]))
		// 結果欄不是 after 欄：不帶 after 的名詞以外的其他欄。
		expect(outcomeNodes).not.toContain(ids['tmp:left'])
	})
})

describe('PR #296 review round 2: gaps, handoff, rows without an outcome column (D492, D491 (2))', () => {
	it('counts an outcome a row expects but the model does not give as a mismatch and a gap, like the Rule targets (D492 (1))', async () => {
		// 唯一的一列預期 forbidden，模型算出 created；沒有別的列算出 forbidden。
		const { engine, ids } = await workspace([{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario([{ title: '寫錯的結果', values: { callerIsToken: false, tokenCount: '0', tokens: [] }, expect: { outcome: 'forbidden' } }]) }])
		const report = await computeCoverage(await indexOf(engine))
		const create = report.operations.find(row => row.nodeId === ids['tmp:op'])!
		expect(create.outcomes.map(item => [item.key, item.result, item.gap])).toEqual([['created', 'mismatch', true], ['forbidden', 'mismatch', true], ['full', 'not_hit', true], ['unavailable', 'not_hit', true]])
		// 缺口是結果沒有「預期相符而且通過」的列：兩個不符和三個沒命中（revokeToken 的 revoked）都算。
		expect(report.summary.operationOutcomes).toEqual({ operations: 2, counts: { not_hit: 3, unchecked: 0, unreachable: 0, no_expected: 0, not_evaluable: 0, inconclusive: 0, mismatch: 2, passed: 0 }, gaps: 5 })
		expect(operationOutcomeGaps(report.operations.filter(row => row.nodeId === ids['tmp:op']), true).map(gap => [gap.code, gap.nodeId, gap.nodeKind, gap.path, gap.blocking])).toEqual(['/outcomes/0', '/outcomes/1', '/outcomes/2', '/outcomes/3'].map(path => ['coverage.example_target', ids['tmp:op'], 'operation', path, true]))
	})

	it('lists the outcome gaps of the operations the scope\'s Rules anchor on in readiness when exampleTargets blocks, and nothing otherwise (D492 (2))', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: '撤銷', summary: '撤銷 token。' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:revokeRule', data: { parent: 'tmp:g', statement: '只能撤銷自己的 token。', anchors: [{ operationId: 'revokeToken', kind: 'permission', outcome: 'revoked' }] } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario() },
		])
		const index = await indexOf(engine)
		const handoff = (scope: string, blockingCoverageGaps?: readonly CoverageGapKind[]) => buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope, gitCommit: 'commit-1', threads: async () => [], ...(blockingCoverageGaps ? { blockingCoverageGaps: new Set(blockingCoverageGaps) } : {}) })
		const operationGaps = (list: readonly { kind: string; finding: { code: string; node?: string; path: string } }[]) => list.filter(item => item.finding.code === 'coverage.example_target' && (item.finding.node === ids['tmp:op'] || item.finding.node === ids['tmp:other'])).map(item => [item.kind, item.finding.node, item.finding.path])
		// Feature f 的 Rule 錨定 createToken：只有 unavailable 沒有通過的列。revokeToken 不是 f 的 Rule 錨定的，不列。
		const strict = await handoff(ids['tmp:f']!, ['exampleTargets'])
		expect(operationGaps(strict.readiness.blocking)).toEqual([['coverageGap', ids['tmp:op'], '/outcomes/3']])
		// 沒列 `exampleTargets`（預設、只列 testBasis）時照 Rule 的目標缺口的既有做法：不出現。
		for (const loose of [await handoff(ids['tmp:f']!), await handoff(ids['tmp:f']!, ['testBasis'])]) {
			expect(operationGaps(loose.readiness.blocking)).toEqual([])
			expect(operationGaps(loose.readiness.advisory)).toEqual([])
		}
		// Feature g 的 Rule 錨定 revokeToken：它的 revoked 沒有列，是缺口。
		expect(operationGaps((await handoff(ids['tmp:g']!, ['exampleTargets'])).readiness.blocking)).toEqual([['coverageGap', ids['tmp:other'], '/outcomes/0']])
	})

	it('hits the outcome targets with a row that has no outcome column, without counting it as evaluating the Rule (D455, D491 (2), D265)', async () => {
		// 例子表只比對公式 left；受測的操作是 createToken，沒有結果欄、after 欄。Scenario 示範 perm。錨在操作上的 invariant 拿掉：它會讓 validate 也合成結果。
		const { engine, ids } = await workspace([{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario([]), then: ['看到剩下的數量'], examples: { inputs: ['callerIsToken', 'tokenCount'], expects: ['left'], rows: [
			{ title: 'token 建立 token', source: 'requirement', values: { callerIsToken: true, tokenCount: '0' }, expect: { left: '5' } },
		] } } }])
		await softDelete(engine, 'rule', ids['tmp:inv']!)
		const report = await computeCoverage(await indexOf(engine))
		const perm = report.rows.find(row => row.nodeId === ids['tmp:perm'])!
		// 列算出 forbidden：結果的錨點和它的 Predicate 從沒命中變成命中了但缺預期值。
		expect(perm.exampleTargets.targets.map(target => [target.kind, target.result])).toEqual([['predicate', 'no_expected'], ['outcome', 'no_expected']])
		expect(report.operations.find(row => row.nodeId === ids['tmp:op'])!.outcomes.map(item => [item.key, item.result])).toEqual([['created', 'not_hit'], ['forbidden', 'no_expected'], ['full', 'not_hit'], ['unavailable', 'not_hit']])
		// 只為目標合成的求值不算「列求值到這條 Rule」：perm 的 Scenario 依據照舊是宣告的關係（validate 也不合成這一列）。
		expect(perm.evidence.filter(item => item.kind === 'scenario').map(item => item.level)).toEqual(['structure'])
	})

	it('marks the outcome targets of the rows after the composition budget runs out as unchecked, without using the validate budget', async () => {
		// a：沒有預期欄的三列，validate 不求值；覆蓋為目標合成，每列兩次求值（perm、room 的 Predicate）。b：比對公式 left 的一列，示範 room。
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'scenario', alias: 'tmp:a', data: { ...scenario([]), then: ['看結果'], examples: { inputs: ['callerIsToken', 'tokenCount'], expects: [], rows: [
				{ title: 'token 建立 token', source: 'requirement', values: { callerIsToken: true, tokenCount: '0' }, expect: {} },
				{ title: '一般', source: 'requirement', values: { callerIsToken: false, tokenCount: '0' }, expect: {} },
				{ title: '滿了', source: 'requirement', values: { callerIsToken: false, tokenCount: '5' }, expect: {} },
			] } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:b', data: { ...scenario([]), then: ['看到剩下的數量'], demonstrates: ['tmp:room'], examples: { inputs: ['callerIsToken', 'tokenCount'], expects: ['left'], rows: [
				{ title: '剩下', source: 'requirement', values: { callerIsToken: false, tokenCount: '1' }, expect: { left: '4' } },
			] } } },
		])
		await softDelete(engine, 'rule', ids['tmp:inv']!)
		const report = await computeCoverage(await indexOf(engine), { examplesBudget: 2 })
		// a 的第一列合成用完那份預算：forbidden 命中；之後的列可能給任何結果。
		expect(report.operations.find(row => row.nodeId === ids['tmp:op'])!.outcomes.map(item => [item.key, item.result])).toEqual([['created', 'unchecked'], ['forbidden', 'no_expected'], ['full', 'unchecked'], ['unavailable', 'unchecked']])
		// 結果目標沒有查完的操作標出來（D276、D472 (D)）。
		expect(report.operations.find(row => row.nodeId === ids['tmp:op'])!.incomplete).toBe(true)
		// validate 的預算沒有被合成用掉：b 的列照樣檢查，room 的依據是例子一致。
		expect(report.rows.find(row => row.nodeId === ids['tmp:room'])!.evidence.filter(item => item.kind === 'scenario').map(item => item.level)).toEqual(['examples'])
		const full = await computeCoverage(await indexOf(engine))
		expect(full.operations.find(row => row.nodeId === ids['tmp:op'])!.outcomes.map(item => [item.key, item.result])).toEqual([['created', 'no_expected'], ['forbidden', 'no_expected'], ['full', 'no_expected'], ['unavailable', 'not_hit']])
		expect(full.operations.find(row => row.nodeId === ids['tmp:op'])!.incomplete).toBeUndefined()
	})

	it('shows two effects that disagree as a known contradiction in the row and on the operation invariant, like an effect out of range', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:fx2', data: { parent: 'tmp:f', statement: '另一個效果。', anchors: [{ operationId: 'createToken', kind: 'effect', outcome: 'created' }], expression: { effects: [{ outcome: 'created', set: { tokenCount: { op: 'add', args: [{ noun: 'tokenCount' }, int('2')] } } }] } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario([{ ...ROWS[0]!, expect: { outcome: 'created', 'after.tokenCount': '1' } }]) },
		])
		expect((await rowStatuses(engine, ids['tmp:s']!))[0]!['after.tokenCount']![0]).toBe('conflict')
		// invariant 錨點：讀到矛盾的值的列在範圍裡（不是求不出而排除），錨點不算依據。
		const report = await computeCoverage(await indexOf(engine))
		const inv = report.rows.find(row => row.nodeId === ids['tmp:inv'])!
		expect(inv.evidence.some(item => item.kind === 'invariant_anchor')).toBe(false)
		expect(report.findings.filter(item => item.nodeId === ids['tmp:inv'] && item.code === 'anchor.invariant_examples_empty')).toEqual([])
	})

	it('keeps the operation outcome summary of the whole Workspace when the matrix filters a Feature', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: '其他', summary: '別的。' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:otherRule', data: { parent: 'tmp:g', statement: '別的規則。' } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario() },
		])
		const index = await indexOf(engine)
		const report = await computeCoverage(index)
		const all = await traceabilityView(index, report)
		const filtered = await traceabilityView(index, report, { feature: ids['tmp:g']! })
		expect(filtered.summary.counted).toBe(1)
		expect(report.summary.operationOutcomes.counts.passed).toBe(3)
		expect(filtered.summary.operationOutcomes).toEqual(report.summary.operationOutcomes)
		expect(filtered.operations).toEqual(all.operations)
	})
})

describe('PR #296 review round 3: dangling references, budgets, base comparison and memo lifetime', () => {
	it('treats the rows as not evaluable when an anchor\'s Predicate no longer exists, without throwing (B, anchor.predicate_missing)', async () => {
		// 例子表不讀 tokensLeft：它的 definedBy 懸空時例子表本身有 error，不算列。
		const { engine, ids } = await workspace([{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario(ROWS.map(row => ({ ...row, values: { callerIsToken: row.values.callerIsToken, tokenCount: row.values.tokenCount }, expect: { outcome: row.expect.outcome } }))), examples: { inputs: ['callerIsToken', 'tokenCount'], expects: [{ outcome: true }], rows: ROWS.map(row => ({ title: row.title, source: 'requirement', values: { callerIsToken: row.values.callerIsToken, tokenCount: row.values.tokenCount }, expect: { outcome: row.expect.outcome } })) } } }])
		// 改寫 room 的運算式時定義換了新的 ID：錨點的 predicate、名詞 tokensLeft 的 definedBy 都指到不存在的 ID（B 級）。
		const room = ids['tmp:room']!
		const data = await stored(engine, 'rule', room)
		await write(engine, [{ op: 'update', id: room, data: { ...data, expression: JSON.parse(JSON.stringify(data.expression).replace('"value":"5"', '"value":"6"')) } }], { [room]: await revisionOf(engine, 'rule', room) })
		const diagnostics = await validate(engine)
		expect(pick(diagnostics, ['anchor.predicate_missing']).map(item => item[1])).toEqual(['anchor.predicate_missing'])
		// room 的錨點求不出，可能給 full：排在它前面的失敗 forbidden 照常勝出（D463 (3)），其他列求不出結果，不能當成通過。
		const rows = await rowStatuses(engine, ids['tmp:s']!)
		expect(rows.map(row => row.outcome![0])).toEqual(['notEvaluable', 'consistent', 'notEvaluable'])
		const report = await computeCoverage(await indexOf(engine))
		expect(report.operations.find(row => row.nodeId === ids['tmp:op'])!.outcomes.map(item => [item.key, item.result, item.gap])).toEqual([['created', 'not_evaluable', true], ['forbidden', 'passed', false], ['full', 'not_evaluable', true], ['unavailable', 'not_hit', true]])
	})

	it('treats a row as not evaluable when an anchor that does not pass, or a decision table, gives an outcome the operation does not have (B)', async () => {
		const ghost = '019b0000-0000-7000-8000-0000000000aa'
		for (const [name, rule] of [
			['anchor', { op: 'create', kind: 'rule', alias: 'tmp:ghost', data: { parent: 'tmp:f', statement: '不存在的結果。', anchors: [{ operationId: 'createToken', kind: 'condition', outcome: ghost, predicate: 'isToken' }], expression: { predicates: { isToken: { predicate: { op: 'eq', args: [{ noun: 'callerIsToken' }, bool(true)] } } } } } }],
			['table', { op: 'create', kind: 'rule', alias: 'tmp:ghost', data: { parent: 'tmp:f', statement: '不存在的結果。', anchors: [{ operationId: 'createToken', kind: 'permission' }], decisionTable: { key: 'ghostTable', inputs: [{ operation: true }, 'callerIsToken'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
				{ key: 'token', when: { operation: 'createToken', callerIsToken: true }, then: { result: 'created' } },
				{ key: 'user', when: { operation: 'createToken', callerIsToken: false }, then: { result: ghost } },
			] } } }],
		] as const) {
			const { engine, ids } = await workspace([rule as SemanticOperation, { op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario() }])
			const diagnostics = await validate(engine)
			expect(pick(diagnostics, ['anchor.outcome_missing', 'decision_table.outcome_missing']).map(item => item[1]), name).toEqual([name === 'anchor' ? 'anchor.outcome_missing' : 'decision_table.outcome_missing'])
			// 錨點：第一、三列（不是 token 呼叫）錨點不成立，給的結果不存在，求不出；第二列錨點成立，照常算出 forbidden。表：整張表求不出，它可能給的結果有一個不存在，
			// 每一列都求不出（只看存在的結果時，表可能給的只有成功，會把第一列當成 created）。
			expect((await rowStatuses(engine, ids['tmp:s']!)).map(row => row.outcome![0]), name).toEqual(name === 'anchor' ? ['notEvaluable', 'consistent', 'notEvaluable'] : ['notEvaluable', 'notEvaluable', 'notEvaluable'])
		}
	})

	it('reports the operations whose outcome targets the composition budget left unchecked as check incomplete in a handoff that blocks exampleTargets (D276, D472 (D), D492 (2))', async () => {
		// 110 條 condition Rule、10 個 Scenario 各 200 列沒有預期欄：validate 不求值，只為目標合成的預算在中途用完。pass 的三列讓 created、forbidden、full 通過。
		const K = 110
		const conditions = Array.from({ length: K }, (_, i): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:c${i}`, data: { parent: 'tmp:f', statement: `條件 ${i}。`, anchors: [{ operationId: 'createToken', kind: 'condition', outcome: 'full', predicate: `p${i}` }], expression: { predicates: { [`p${i}`]: { predicate: { op: 'lt', args: [{ noun: 'tokenCount' }, int(String(6 + i % 3))] } } } } } }))
		const rows = Array.from({ length: 200 }, (_, i) => ({ title: `r${i}`, source: 'requirement', values: { callerIsToken: i % 2 === 0, tokenCount: String(i % 9) }, expect: {} }))
		const many = Array.from({ length: 10 }, (_, k): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: `tmp:s${k}`, data: { ...scenario([]), then: ['看結果'], examples: { inputs: ['callerIsToken', 'tokenCount'], expects: [], rows } } }))
		const pass = { op: 'create', kind: 'scenario', alias: 'tmp:pass', data: { ...scenario([]), examples: { inputs: ['callerIsToken', 'tokenCount'], expects: [{ outcome: true }], rows: ROWS.map(row => ({ title: row.title, source: 'requirement', values: { callerIsToken: row.values.callerIsToken, tokenCount: row.values.tokenCount }, expect: { outcome: row.expect.outcome } })) } } } as SemanticOperation
		const { engine, ids } = await workspace([...conditions, ...many, pass])
		await softDelete(engine, 'rule', ids['tmp:inv']!)
		const index = await indexOf(engine)
		const report = await computeCoverage(index)
		const op = report.operations.find(row => row.nodeId === ids['tmp:op'])!
		// 通過和還沒檢查都不是缺口（伺服器給 `gap`，Workbench 照它標）。
		expect(op.outcomes.map(item => [item.key, item.result, item.gap])).toEqual([['created', 'passed', false], ['forbidden', 'passed', false], ['full', 'passed', false], ['unavailable', 'unchecked', false]])
		expect(op.incomplete).toBe(true)
		// 這份預算只影響操作的結果目標：Rule 上的目標照 validate 那一側算。沒有列有 after 欄，fx 的 effect 沒命中，照樣是缺口，不是還沒檢查（PR #296 第四輪 review）。
		const fx = report.rows.find(row => row.nodeId === ids['tmp:fx'])!
		expect(fx.exampleTargets.targets.filter(target => target.kind === 'effect').map(target => target.result)).toEqual(['not_hit'])
		expect(report.rows.some(row => row.exampleTargets.targets.some(target => target.result === 'unchecked'))).toBe(false)
		expect(operationOutcomeIncomplete([op]).map(item => [item.kind, item.code, item.nodeId, item.nodeKind, item.path])).toEqual([['checkIncomplete', OUTCOME_TARGETS_INCOMPLETE_CODE, ids['tmp:op'], 'operation', '/outcomes']])
		// validate 的預算沒有用完。
		expect(pick(await validateDerivedIndex(index), ['example.evaluation_incomplete'])).toEqual([])
		const handoff = (blockingCoverageGaps: readonly CoverageGapKind[]) => buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:f']!, gitCommit: 'commit-1', threads: async () => [], blockingCoverageGaps: new Set(blockingCoverageGaps) })
		const incomplete = (context: Awaited<ReturnType<typeof handoff>>) => [...context.readiness.blocking, ...context.readiness.advisory].filter(item => item.finding.code === OUTCOME_TARGETS_INCOMPLETE_CODE).map(item => [item.kind, item.finding.node, item.finding.path])
		const strict = await handoff(['exampleTargets'])
		expect(incomplete(strict)).toEqual([['checkIncomplete', ids['tmp:op'], '/outcomes']])
		expect(strict.readiness.blocking.filter(item => item.finding.node === ids['tmp:fx'] && item.finding.code === 'coverage.example_target').map(item => item.kind)).toEqual(['coverageGap'])
		// 沒列 exampleTargets 時照 Rule 的目標缺口的既有做法：不列。
		expect(incomplete(await handoff(['testBasis']))).toEqual([])
	}, 300_000)

	it('keeps the composition for outcome targets out of the boundary facts: no comparisons, no formula values (D265, D328)', async () => {
		// spare 讀 tokensLeft（definedBy 公式 left）：只為目標合成時會算到比較。gate 的表有結果輸出，輸入欄是公式 twice 和列沒有給的 projectArchived：
		// validate 不檢查這張表（D380 要給齊輸入），合成時會算到 twice 的值。這些都不算列算到的東西。
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:archived', data: noun('projectArchived', { type: 'boolean' }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:spare', data: { parent: 'tmp:f', statement: '還有剩下的名額。', anchors: [{ operationId: 'createToken', kind: 'condition', outcome: 'full', predicate: 'spare' }], expression: { predicates: { spare: { predicate: { op: 'gt', args: [{ noun: 'tokensLeft' }, int('0')] } } } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:gate', data: { parent: 'tmp:f', statement: '兩倍的數量太多時不能建立。', anchors: [{ operationId: 'createToken', kind: 'condition' }],
				expression: { formulas: { twice: { type: { type: 'integer', min: '0', max: '18' }, expression: { op: 'mul', args: [{ noun: 'tokenCount' }, int('2')] } } } },
				decisionTable: { key: 'gateTable', inputs: [{ operation: true }, 'twice', 'projectArchived'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
					{ key: 'few', when: { operation: 'createToken', twice: { lte: '8' }, projectArchived: false }, then: { result: 'created' } },
					{ key: 'many', when: { operation: 'createToken', twice: { gt: '8' }, projectArchived: false }, then: { result: 'full' } },
					{ key: 'archived', when: { operation: 'createToken', projectArchived: true }, then: { result: 'forbidden' } },
				] } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario([]), then: ['看結果'], examples: { inputs: ['callerIsToken', 'tokenCount'], expects: [], rows: [
				{ title: '剩一個', source: 'requirement', values: { callerIsToken: false, tokenCount: '4' }, expect: {} },
				{ title: '沒有剩', source: 'requirement', values: { callerIsToken: false, tokenCount: '5' }, expect: {} },
			] } } },
		])
		await softDelete(engine, 'rule', ids['tmp:inv']!)
		const report = await computeCoverage(await indexOf(engine))
		// gate 的表缺 projectArchived，結果求不出；合成照樣經過 spare、room 的 Predicate，命中它們的目標。
		expect(report.operations.find(row => row.nodeId === ids['tmp:op'])!.outcomes.map(item => [item.key, item.result, item.gap])).toEqual([['created', 'not_hit', true], ['forbidden', 'not_hit', true], ['full', 'not_hit', true], ['unavailable', 'not_hit', true]])
		const gate = report.rows.find(item => item.nodeId === ids['tmp:gate'])!
		expect(gate.exampleTargets.targets.filter(target => target.kind === 'decision_branch').map(target => target.result)).toEqual(['not_hit', 'not_hit', 'not_hit'])
		expect(gate.boundaries?.rows).toBe(0)
		for (const name of ['tmp:spare', 'tmp:room']) {
			const row = report.rows.find(item => item.nodeId === ids[name])!
			expect(row.exampleTargets.targets.some(target => target.result === 'no_expected'), name).toBe(true)
			expect({ rows: row.boundaries?.rows, thresholds: row.boundaries?.thresholds }, name).toEqual({ rows: 0, thresholds: { covered: 0, total: 1 } })
			expect(report.findings.some(item => item.nodeId === ids[name] && item.code === 'example.boundary_uncovered' && item.path.includes('/predicate')), name).toBe(true)
		}
	})

	it('gives the same coverage after a validate of the same index as without it (shared compiled expressions, D265)', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario([]), then: ['看到剩下的數量'], demonstrates: ['tmp:room'], examples: { inputs: ['callerIsToken', 'tokenCount'], expects: ['hasRoom'], rows: [
			{ title: '還有', source: 'requirement', values: { callerIsToken: false, tokenCount: '4' }, expect: { hasRoom: true } },
			{ title: '滿了', source: 'requirement', values: { callerIsToken: false, tokenCount: '5' }, expect: { hasRoom: false } },
		] } } }])
		const show = (report: CoverageReport) => {
			const row = report.rows.find(item => item.nodeId === ids['tmp:room'])!
			return { targets: row.exampleTargets.targets.map(target => [target.kind, target.result]), boundaries: row.boundaries }
		}
		const fresh = show(await computeCoverage(await indexOf(engine)))
		expect(fresh.boundaries?.thresholds).toEqual({ covered: 1, total: 1 })
		clearDerivedIndexCache()
		clearCoverageCaches()
		const index = await indexOf(engine)
		await validateDerivedIndex(index)
		expect(show(await computeCoverage(index))).toEqual(fresh)
	})

	it('marks the outcome gaps the base already has as preExisting, comparing outcomes by ID when the change set inserts one (D459, D483 (2), D492 (2))', async () => {
		const handoff = (index: Awaited<ReturnType<typeof indexOf>>, scope: string, base: Awaited<ReturnType<typeof indexOf>>) => buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { changeSetId: 'cs-1' }, scope, gitCommit: 'commit-2', threads: async () => [], blockingCoverageGaps: new Set<CoverageGapKind>(['exampleTargets']), base: { commit: 'commit-1', index: base } })
		const gaps = (context: Awaited<ReturnType<typeof handoff>>, op: string) => context.readiness.blocking.filter(item => item.finding.node === op && item.finding.code === 'coverage.example_target').map(item => [item.finding.path, item.preExisting === true])
		const insert = async (engine: Engine, op: string, at: number) => {
			const data = await stored(engine, 'operation', op)
			const outcomes = [...data.outcomes as JsonObject[]]
			outcomes.splice(at, 0, outcome('rateLimited', 'failure', { source: 'environment' }))
			await write(engine, [{ op: 'update', id: op, data: { ...data, outcomes } }], { [op]: await revisionOf(engine, 'operation', op) })
		}
		// base：只有 unavailable（/outcomes/3）沒有通過的列。
		for (const [name, change, expected] of [
			// 刪掉預期 full 的列：full 是新的缺口，unavailable 是 base 上就有的。
			['row removed', async (engine: Engine, ids: Record<string, string>) => {
				const id = ids['tmp:s']!
				const data = await stored(engine, 'scenario', id)
				const examples = data.examples as JsonObject
				await write(engine, [{ op: 'update', id, data: { ...data, examples: { ...examples, rows: (examples.rows as JsonObject[]).slice(0, 2) } } }], { [id]: await revisionOf(engine, 'scenario', id) })
			}, [['/outcomes/2', false], ['/outcomes/3', true]]],
			// 在最前面的失敗前插入新的結果：位置都往後移，照結果 ID 比。
			['inserted before', (engine: Engine, ids: Record<string, string>) => insert(engine, ids['tmp:op']!, 1), [['/outcomes/1', false], ['/outcomes/4', true]]],
			// 新的結果插在 base 的缺口原本的位置：位置相同的不是同一個缺口。
			['inserted at the gap', (engine: Engine, ids: Record<string, string>) => insert(engine, ids['tmp:op']!, 3), [['/outcomes/3', false], ['/outcomes/4', true]]],
		] as const) {
			const { engine, ids } = await workspace()
			const base = await indexOf(engine)
			expect(gaps(await buildHandoffContext({ index: base, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:f']!, gitCommit: 'commit-1', threads: async () => [], blockingCoverageGaps: new Set<CoverageGapKind>(['exampleTargets']) }), ids['tmp:op']!), name).toEqual([['/outcomes/3', false]])
			await change(engine, ids)
			expect(gaps(await handoff(await indexOf(engine), ids['tmp:f']!, base), ids['tmp:op']!), name).toEqual(expected)
		}
	})

	it('treats a row as not evaluable when an anchor gives an outcome the operation does not have and the model cannot tell whether it passes (B)', async () => {
		const ghost = '019b0000-0000-7000-8000-0000000000aa'
		const ghostPredicate = '019b0000-0000-7000-8000-0000000000bb'
		for (const [name, anchor] of [
			// Predicate 也不存在（求不出），outcome 不是這個操作的結果。
			['uncomputable', { operationId: 'createToken', kind: 'condition', outcome: ghost, predicate: ghostPredicate }],
			// 只有文字的錨點，outcome 不是這個操作的結果。
			['text only', { operationId: 'createToken', kind: 'condition', outcome: ghost }],
		] as const) {
			const { engine, ids } = await workspace([
				{ op: 'create', kind: 'rule', alias: 'tmp:ghost', data: { parent: 'tmp:f', statement: '不存在的結果。', anchors: [anchor] } },
				{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario() },
			])
			expect(pick(await validate(engine), ['anchor.outcome_missing']).map(item => item[1]), name).toEqual(['anchor.outcome_missing'])
			// 不知道錨點通不通過，它可能給的結果又不在操作裡：每一列都求不出，不當成通過（第二列 forbidden 排在前面也一樣：不知道它給的結果排在哪裡）。
			expect((await rowStatuses(engine, ids['tmp:s']!)).map(row => row.outcome![0]), name).toEqual(['notEvaluable', 'notEvaluable', 'notEvaluable'])
		}
	})

	it('keeps the evaluation results for one validate run or one computation only, not on the index (PR #296 review)', async () => {
		const { engine } = await workspace()
		const index = await indexOf(engine)
		const run = {}
		// 同一次 validate（同一個 `run`）的每個 Scenario 共用；另一次 validate、覆蓋、試算各自一份，算完和 context 一起丟掉。
		expect(indexExamplesContext(index, { run }).evaluations).toBe(indexExamplesContext(index, { run }).evaluations)
		expect(indexExamplesContext(index, { run: {} }).evaluations).not.toBe(indexExamplesContext(index, { run }).evaluations)
		expect(indexExamplesContext(index).evaluations).not.toBe(indexExamplesContext(index).evaluations)
	})
})
