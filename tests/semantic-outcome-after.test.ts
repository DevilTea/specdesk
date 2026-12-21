import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { expandHandoffScope } from '../src/platform/handoff/expansion'
import { HANDOFF_ANALYSIS_ASSUMPTIONS } from '../src/platform/handoff/structured'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage, INVARIANT_EXAMPLES_ASSUMPTIONS, type CoverageReport } from '../src/platform/semantic/coverage'
import { examplesOf } from '../src/platform/semantic/examples'
import { exportGherkin } from '../src/platform/semantic/gherkin'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { EXAMPLE_ROW_KIND, PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusal, revisionOf, stored, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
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

async function workspace(extra: readonly SemanticOperation[] = [{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario() }]) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...BASE, ...extra])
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
		expect(evidence).toEqual([expect.objectContaining({ level: 'examples', operationId: ids['tmp:op'], outcome: await outcomeId(engine, ids['tmp:op']!, 'created') })])
		expect(evidence[0]!.claim).toContain('on 1 example row(s)')
		expect(evidence[0]!.assumptions).toEqual([INVARIANT_EXAMPLES_ASSUMPTIONS[0]])
		expect(report.findings.filter(item => item.nodeId === ids['tmp:inv'] && item.kind !== 'information')).toEqual([])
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
