import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { decisionTableLayout } from '../app/utils/spec-view'
import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { evaluateInIndex } from '../src/platform/semantic/expression-reads'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusal, refusalOf, revisionOf, stored, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'
import { softDelete } from './support/semantic'

// 驗收依據（建模擴充第 4 步第二部分，docs/plan/phase-1.md；11 §7.3「錨在操作上」、§7.4「操作的結果」「建模擴充的新檢查」〔共識：D463、D489、D472〕；
// 18 §2.1〔共識：D362〕；設計 research/modeling-extension §1.4、§13.3）：
// (1) 決策表的輸入欄 `{ operation: true }` 存操作 ID（MCP 寫 key），值只能是這條 Rule 的 condition、permission 錨點錨定的操作；輸出型別 `{ outcome: true }` 存結果 ID，
//     表錨在好幾個操作上時那一列的操作欄只對到一個操作，MCP 寫的結果 key 依那個操作解析（D489 (2)）。讀回寫 key，原樣寫回存放的內容相同。
// (2) 用輸出是結果的決策表時，condition、permission 錨點的 `predicate` 和 `outcome` 都不寫；沒有那種表時 `outcome` 照舊必填。組合不合是寫入拒絕（A 級，D489 (1)）。
// (3) 結果不是那一列的操作的結果是 B 級，和錨點的 `outcome` 一樣是失效的關聯（D489 (1) 的 B 級、01 §3）。
// (4) 合成（D463 (3)）：有 Rule 給出失敗的結果時取 `outcomes` 順序最前面的；全部通過時是唯一的 success；好幾個 success 由輸出它們的決策表決定。
// (5) 檢查（11 §7.4，設計 §13.3）：沒有 Rule 給出的失敗結果（`whenUnavailable` 引用的、`source: "environment"` 的除外）、被前面的結果完全蓋掉的失敗結果、
//     好幾個 success 卻沒有決策表是未完成；兩條 Rule 給出不同的失敗結果是資訊；預算用完是檢查沒有完成。
// (6) 合成後的表沿用交接的假設說明：每個 Predicate、每個只有文字的錨點是各自獨立的 boolean 欄，不推論公式之間的關聯（18 §2.1）。
// (7) 只看幾個資源的驗證等於整個 Workspace 的驗證篩選到那個檔案（合成要讀錨在操作上的 Rule 和它們的決策表讀到的定義）。
// (8) 試算可以給操作欄的值，輸出的結果寫 key。
// (9) `whenUnavailable` 引用的、`source: "environment"` 的結果由模型或外部系統給出，「被蓋掉」也不算它們（D489 (3)、設計 §1.4「實際永遠回不到它」）。
// (10)「給出」看結構（11 §7.4〔推得〕）：有結果的輸出的表有 B 級的 error 時，照存放的列算給出；只有被蓋掉和重疊因為讀不出區域而不檢查。
// (11) 交接展開的操作（範圍外的定義）上的合成檢查不列進 readiness：範圍外的定義只列已知矛盾（D411、D423），B 級和失效的引用另外照 D486 (3)。
// (12) 名詞也叫 `operation` 時照 D377 寫得進去：名詞用 ID 寫、`when` 寫欄的 ID。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

const noun = (key: string, type: unknown) => ({ key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type })
const outcome = (key: string, kind: 'success' | 'failure', extra: Readonly<Record<string, unknown>> = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...extra })

const BASE: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'noun', alias: 'tmp:caller', data: noun('callerIsToken', { type: 'boolean' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:archived', data: noun('projectArchived', { type: 'boolean' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:count', data: noun('tokenCount', { type: 'integer', min: '0' }) },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'token', summary: '建立和撤銷 token。' } },
	{ op: 'create', kind: 'operation', alias: 'tmp:create', data: { key: 'createToken', title: '建立 token', outcomes: [outcome('created', 'success'), outcome('forbidden', 'failure'), outcome('unavailable', 'failure', { source: 'environment' })] } },
	{ op: 'create', kind: 'operation', alias: 'tmp:revoke', data: { key: 'revokeToken', title: '撤銷 token', outcomes: [outcome('revoked', 'success'), outcome('forbidden', 'failure')] } },
]

async function workspace(extra: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...BASE, ...extra])
	return { engine, ids: result.aliases }
}

/** 之後的批次：`tmp:f` 換成已經建立的 Feature。 */
const later = (ids: Readonly<Record<string, string>>, operations: readonly SemanticOperation[]): readonly SemanticOperation[] => JSON.parse(JSON.stringify(operations).replaceAll('"tmp:f"', JSON.stringify(ids['tmp:f'])))

const pick = (list: readonly ValidationDiagnostic[], prefixes: readonly string[]) =>
	withoutLifecycleChecks(list).filter(item => prefixes.some(prefix => item.code.startsWith(prefix))).map(item => [item.level, item.code, item.file ?? '', item.path] as const)

/** 權限矩陣（D489 的例子）：封存中的專案不能建立、撤銷 token，錨在兩個操作上，同名的 `forbidden` 依那一列的操作解析。 */
const matrix = (extra: Readonly<Record<string, unknown>> = {}) => ({
	parent: 'tmp:f',
	statement: '封存中的專案不能建立或撤銷 token。',
	anchors: [{ operationId: 'createToken', kind: 'permission' }, { operationId: 'revokeToken', kind: 'permission' }],
	decisionTable: {
		key: 'tokenPermissions',
		inputs: [{ operation: true }, 'projectArchived'],
		outputs: [{ key: 'result', type: { outcome: true } }],
		hitPolicy: 'unique',
		rules: [
			{ key: 'archivedCreate', when: { operation: 'createToken', projectArchived: true }, then: { result: 'forbidden' } },
			{ key: 'openCreate', when: { operation: 'createtoken', projectArchived: false }, then: { result: 'created' } },
			{ key: 'archivedRevoke', when: { operation: 'revokeToken', projectArchived: true }, then: { result: 'forbidden' } },
			{ key: 'openRevoke', when: { operation: 'revokeToken', projectArchived: false }, then: { result: 'revoked' } },
		],
	},
	...extra,
})

const outcomeId = async (engine: Awaited<ReturnType<typeof workspace>>['engine'], op: string, key: string) => ((await stored(engine, 'operation', op)).outcomes as JsonObject[]).find(item => item.key === key)!.id as string

describe('the operation column and the outcome output (acceptance 1, 8)', () => {
	it('stores operation and outcome IDs, resolves outcome keys by the row\'s operation and reads keys back', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'rule', alias: 'tmp:m', data: matrix() }])
		const create = ids['tmp:create']!
		const revoke = ids['tmp:revoke']!
		const rule = ids['tmp:m']!
		const data = await stored(engine, 'rule', rule)
		const table = data.decisionTable as JsonObject
		const inputs = table.inputs as JsonObject[]
		expect(inputs[0]!.source).toEqual({ operation: true })
		expect((table.outputs as JsonObject[])[0]!.type).toEqual({ outcome: true })
		const column = inputs[0]!.id as string
		const output = (table.outputs as JsonObject[])[0]!.id as string
		const rows = table.rules as JsonObject[]
		expect(rows.map(row => (row.when as JsonObject)[column])).toEqual([create, create, revoke, revoke])
		// 同名的 `forbidden` 依那一列的操作解析成不同的結果。
		expect(rows.map(row => (row.then as JsonObject)[output])).toEqual([await outcomeId(engine, create, 'forbidden'), await outcomeId(engine, create, 'created'), await outcomeId(engine, revoke, 'forbidden'), await outcomeId(engine, revoke, 'revoked')])
		expect(pick(await validate(engine), ['decision_table.', 'anchor.', 'operation.', 'semantic.'])).toEqual([])

		// 讀回寫 key；原樣寫回，存放的內容相同。
		const shown = (await readSemanticNodeById(engine, rule)).view!.node.data as JsonObject
		const shownTable = shown.decisionTable as JsonObject
		expect((shownTable.inputs as JsonObject[])[0]).toEqual({ id: column, source: { operation: true } })
		expect((shownTable.rules as JsonObject[]).map(row => [(row.when as JsonObject).operation, (row.then as JsonObject).result])).toEqual([['createToken', 'forbidden'], ['createToken', 'created'], ['revokeToken', 'forbidden'], ['revokeToken', 'revoked']])
		await write(engine, [{ op: 'update', id: rule, data: shown }], { [rule]: await revisionOf(engine, 'rule', rule) })
		expect(await stored(engine, 'rule', rule)).toEqual(data)
		// Workbench 的節點檢視：操作欄的表頭是 `operation`，格子和輸出寫 key。
		const view = (await readSemanticNodeById(engine, rule, { decisionTableColumns: true })).view!
		expect(view.decisionTableColumns?.[0]).toEqual({ id: column, key: 'operation', display: 'operation' })
		const layout = decisionTableLayout(shownTable, view.decisionTableColumns)!
		expect(layout.inputs.map(item => item.label)).toEqual(['operation', 'projectArchived'])
		expect(layout.rows[0]!.when[0]).toBe('createToken')
		expect(layout.rows[0]!.then).toEqual(['forbidden'])

		// 試算：操作欄的值寫操作的 key（不分大小寫），輸出的結果寫 key。
		const index = await indexOf(engine)
		const trial = async (operation?: string) => (await evaluateInIndex(index, { definitions: ['tokenPermissions'], inputs: { projectArchived: true }, ...(operation === undefined ? {} : { operation }) })).results[0] as Record<string, unknown>
		expect(await trial('revoketoken')).toMatchObject({ status: 'decided', outputs: { result: 'forbidden' }, deciding: ['archivedRevoke'] })
		expect(await trial(create)).toMatchObject({ status: 'decided', deciding: ['archivedCreate'] })
		expect(await trial()).toMatchObject({ status: 'failed', code: 'decision_table.input_missing' })
	})

	it('refuses combinations that one Rule cannot hold (A, D489)', async () => {
		const { engine, ids } = await workspace()
		const create = (data: unknown) => write(engine, later(ids, [{ op: 'create', kind: 'rule', data: data as JsonObject }]))
		const table = (matrix().decisionTable as JsonObject)
		// 有結果的輸出時，錨點不寫 `outcome`、`predicate`。
		expect(await refusal(create(matrix({ anchors: [{ operationId: 'createToken', kind: 'permission', outcome: 'forbidden' }, { operationId: 'revokeToken', kind: 'permission' }] })))).toEqual([['semantic.anchor_decided_by_table', '/operations/0/data/anchors/0/outcome']])
		// 沒有那種表時 `outcome` 照舊必填。
		expect(await refusal(create({ parent: 'tmp:f', statement: '只有文字。', anchors: [{ operationId: 'createToken', kind: 'condition' }] }))).toEqual([['semantic.anchor_outcome_required', '/operations/0/data/anchors/0/outcome']])
		// 操作欄的值只能是錨定的操作：key 寫錨定以外的操作解析不到，寫 ID 是寫入拒絕。
		const only = { anchors: [{ operationId: 'createToken', kind: 'permission' }] }
		expect(await refusal(create(matrix({ ...only, decisionTable: { ...table, rules: [{ key: 'a', when: { operation: 'revokeToken' }, then: { result: 'forbidden' } }] } })))).toEqual([['semantic.decision_table_ref_unresolved', '/operations/0/data/decisionTable/rules/0/when/operation']])
		const refused = await refusal(create(matrix({ ...only, decisionTable: { ...table, rules: [{ key: 'a', when: { operation: ids['tmp:revoke'] }, then: { result: 'created' } }] } })))
		expect(refused.map(([code, path]) => [code, path.replace(/when\/[^/]+$/u, 'when/<column>')])).toEqual([['semantic.decision_table_invalid', '/operations/0/data/decisionTable/rules/0/when/<column>']])
		// 錨在兩個操作上、有結果的輸出：每一列要只對到一個操作。
		expect(await refusal(create(matrix({ decisionTable: { ...table, rules: [{ key: 'a', when: { projectArchived: true }, then: { result: ids['tmp:create'] ? await outcomeId(engine, ids['tmp:create'], 'forbidden') : '' } }] } })))).toEqual([['semantic.decision_table_invalid', '/operations/0/data/decisionTable/rules/0/when']])
		// 操作欄、結果的輸出要有 condition、permission 錨點；結果的輸出最多一個。
		expect(await refusal(create(matrix({ anchors: undefined, decisionTable: { ...table, rules: [] } })))).toEqual([
			['semantic.decision_table_invalid', '/operations/0/data/decisionTable/inputs/0/source'],
			['semantic.decision_table_invalid', '/operations/0/data/decisionTable/outputs/0/type'],
		])
		expect(await refusal(create(matrix({ decisionTable: { ...table, outputs: [...table.outputs as JsonObject[], { key: 'again', type: { outcome: true } }], rules: [] } })))).toEqual([['semantic.decision_table_invalid', '/operations/0/data/decisionTable/outputs/1/type']])
	})

	it('reports an outcome of another operation (B) as a dangling link, and keeps it when the outcome is removed', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'rule', alias: 'tmp:m', data: matrix() }])
		const rule = ids['tmp:m']!
		const data = await stored(engine, 'rule', rule)
		const table = data.decisionTable as JsonObject
		const output = (table.outputs as JsonObject[])[0]!.id as string
		const rows = table.rules as JsonObject[]
		// createToken 的那一列寫 revokeToken 的 `revoked`（寫 ID）。
		const revoked = await outcomeId(engine, ids['tmp:revoke']!, 'revoked')
		await write(engine, [{ op: 'update', id: rule, data: { ...data, decisionTable: { ...table, rules: [{ ...rows[0]!, then: { [output]: revoked } }, ...rows.slice(1)] } } }], { [rule]: await revisionOf(engine, 'rule', rule) })
		const file = `semantic/rules/${rule}.json`
		expect(pick(await validate(engine), ['decision_table.'])).toEqual([['error', 'decision_table.outcome_missing', file, `/decisionTable/rules/0/then/${output}`]])
		const context = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:f']!, gitCommit: '0'.repeat(40), threads: async () => [] })
		expect(context.unresolved.danglingLinks.map(link => link.code)).toContain('decision_table.outcome_missing')
		// 改回來之後，把操作的結果拿掉：照樣是 B 級。
		await write(engine, [{ op: 'update', id: rule, data }], { [rule]: await revisionOf(engine, 'rule', rule) })
		const revokeData = await stored(engine, 'operation', ids['tmp:revoke']!)
		await write(engine, [{ op: 'update', id: ids['tmp:revoke']!, data: { ...revokeData, outcomes: (revokeData.outcomes as JsonObject[]).filter(item => item.key !== 'forbidden') } }], { [ids['tmp:revoke']!]: await revisionOf(engine, 'operation', ids['tmp:revoke']!) })
		expect(pick(await validate(engine), ['decision_table.outcome'])).toEqual([['error', 'decision_table.outcome_missing', file, `/decisionTable/rules/2/then/${output}`]])
	})
})

describe('outcome values outside rows, and a noun named operation (acceptance 3, 12)', () => {
	it('reports deny and guard values that are not outcomes of the anchored operations (B)', async () => {
		const door = keyViewOf({ subject: { title: '門', summary: '刷卡開門' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } } as never)
		const { engine, ids } = await workspace([{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: door }])
		// 錨在 createToken 上，`deny`、guard 寫 revokeToken 的 `revoked`（寫 ID）。
		const revoked = await outcomeId(engine, ids['tmp:revoke']!, 'revoked')
		const rows = [{ key: 'archived', when: { projectArchived: true }, then: { result: 'forbidden' } }, { key: 'open', when: { projectArchived: false }, then: { result: 'created' } }]
		const result = await write(engine, later(ids, [
			{ op: 'create', kind: 'rule', alias: 'tmp:d', data: { parent: 'tmp:f', statement: '封存中不能建立。', anchors: [{ operationId: 'createToken', kind: 'permission' }], decisionTable: { key: 'denyTable', inputs: ['projectArchived'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'deny-overrides', deny: { output: 'result', values: [revoked] }, rules: rows } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:g', data: { parent: 'tmp:f', statement: '開門時才建立。', anchors: [{ operationId: 'createToken', kind: 'condition' }, { lifecycleId: ids['tmp:door'], event: 'open', kind: 'condition' }], decisionTable: { key: 'guardTable', inputs: ['projectArchived'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', guards: [{ event: 'open', output: 'result', values: [revoked] }], rules: rows } } },
		]))
		const found = pick(await validate(engine), ['decision_table.outcome'])
		expect(found).toEqual([
			['error', 'decision_table.outcome_missing', `semantic/rules/${result.aliases['tmp:d']}.json`, '/decisionTable/deny/values/0'],
			['error', 'decision_table.outcome_missing', `semantic/rules/${result.aliases['tmp:g']}.json`, '/decisionTable/guards/0/values/0'],
		])
	})

	it('writes a table with the operation column and a noun named operation by IDs (D377)', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'noun', alias: 'tmp:noun', data: noun('operation', { type: 'enum', values: [{ value: 'import' }, { value: 'export' }] }) }])
		const nounId = ids['tmp:noun']!
		const table = (inputs: unknown, when: unknown) => ({ op: 'create' as const, kind: 'rule' as const, alias: 'tmp:m', data: { parent: ids['tmp:f']!, statement: '匯入時不能建立 token。', anchors: [{ operationId: 'createToken', kind: 'permission' }], decisionTable: { key: 'byOperation', inputs, outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'first', rules: [{ key: 'importing', when, then: { result: 'forbidden' } }, { key: 'otherwise', then: { result: 'created' } }] } } })
		// 名詞用名稱寫：兩個欄的顯示名稱都是 `operation`，寫入拒絕，訊息指向 D377 的寫法。
		const refused = await refusalOf(write(engine, [table([{ operation: true }, 'operation'], {})]))
		expect(refused.map(item => [item.code, item.path])).toEqual([['semantic.decision_table_invalid', '/operations/0/data/decisionTable/inputs/1']])
		expect(refused[0]!.message).toContain('write this column\'s source by ID and the when keys by column ID (D377)')
		// 名詞用 ID 寫、`when` 寫欄的 ID：寫得進去，讀回也寫 ID，原樣寫回存放的內容相同。
		const operationColumn = '01a29800-0000-7000-8000-00000000000a'
		const nounColumn = '01a29800-0000-7000-8000-00000000000b'
		const rule = (await write(engine, [table([{ id: operationColumn, source: { operation: true } }, { id: nounColumn, source: { noun: nounId } }], { [operationColumn]: 'createToken', [nounColumn]: 'import' })])).aliases['tmp:m']!
		const data = await stored(engine, 'rule', rule)
		expect(((data.decisionTable as JsonObject).rules as JsonObject[])[0]!.when).toEqual({ [operationColumn]: ids['tmp:create'], [nounColumn]: expect.any(String) })
		const shown = (await readSemanticNodeById(engine, rule)).view!.node.data as JsonObject
		expect(((shown.decisionTable as JsonObject).rules as JsonObject[])[0]!.when).toEqual({ [operationColumn]: 'createToken', [nounColumn]: 'import' })
		await write(engine, [{ op: 'update', id: rule, data: shown }], { [rule]: await revisionOf(engine, 'rule', rule) })
		expect(await stored(engine, 'rule', rule)).toEqual(data)
		expect(pick(await validate(engine), ['decision_table.', 'operation.', 'semantic.']).filter(item => item[2] === `semantic/rules/${rule}.json`)).toEqual([])
	})
})

// ---- 合成 ----

/** 一個 Predicate 讀 `tokenCount` 的 condition Rule：`tokenCount < limit` 才通過，不通過時回 `failure`。 */
const below = (alias: string, name: string, limit: string, failure: string) => ({ op: 'create' as const, kind: 'rule' as const, alias, data: { parent: 'tmp:f', statement: `token 數少於 ${limit}。`, anchors: [{ operationId: 'createToken', kind: 'condition', outcome: failure, predicate: name }], expression: { predicates: { [name]: { predicate: { op: 'lt', args: [{ noun: 'tokenCount' }, { literal: { type: 'integer', value: limit } }] } } } } } })
const permission = { op: 'create' as const, kind: 'rule' as const, alias: 'tmp:p', data: { parent: 'tmp:f', statement: '不能用 token 建立 token。', anchors: [{ operationId: 'createToken', kind: 'permission', outcome: 'forbidden', predicate: 'callerIsNotToken' }], expression: { predicates: { callerIsNotToken: { predicate: { op: 'eq', args: [{ noun: 'callerIsToken' }, { literal: { type: 'boolean', value: false } }] } } } } } }

/** createToken 的結果換成這些（順序就是合成的順序）。 */
async function setOutcomes(engine: Awaited<ReturnType<typeof workspace>>['engine'], ids: Readonly<Record<string, string>>, outcomes: readonly unknown[]) {
	const op = ids['tmp:create']!
	const data = await stored(engine, 'operation', op)
	await write(engine, [{ op: 'update', id: op, data: { ...data, outcomes } as unknown as JsonObject }], { [op]: await revisionOf(engine, 'operation', op) })
}

describe('composing the outcomes of an operation (acceptance 4, 5, 6)', () => {
	it('lists failure outcomes no Rule gives, except environment ones and those a whenUnavailable names', async () => {
		const door = keyViewOf({ subject: { title: '門', summary: '刷卡開門' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } } as never)
		const { engine, ids } = await workspace([{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: door }, permission])
		const file = `semantic/operations/${ids['tmp:create']}.json`
		const created = await stored(engine, 'operation', ids['tmp:create']!)
		const [success, forbidden, unavailable] = created.outcomes as JsonObject[]
		expect(pick(await validate(engine), ['operation.']).filter(item => item[2] === file)).toEqual([])
		await setOutcomes(engine, ids, [success, forbidden, outcome('quotaExceeded', 'failure'), unavailable])
		expect(pick(await validate(engine), ['operation.']).filter(item => item[2] === file)).toEqual([['advisory', 'operation.outcome_not_given', file, '/outcomes/2']])
		// 被 `whenUnavailable` 引用的結果由模型給出，不算。
		const quota = ((await stored(engine, 'operation', ids['tmp:create']!)).outcomes as JsonObject[])[2]!
		await setOutcomes(engine, ids, [{ ...success, events: [{ lifecycleId: ids['tmp:door'], event: 'open', whenUnavailable: 'quotaExceeded' }] }, forbidden, quota, unavailable])
		expect(pick(await validate(engine), ['operation.']).filter(item => item[2] === file)).toEqual([])
		// 實際上已刪除的 Rule 不算給出。
		await softDelete(engine, 'rule', ids['tmp:p']!)
		expect(pick(await validate(engine), ['operation.outcome']).filter(item => item[2] === file)).toEqual([['advisory', 'operation.outcome_not_given', file, '/outcomes/1']])
	})

	it('reports a failure covered by an earlier one, and Rules giving different failures as information', async () => {
		// 同一個 Predicate：決策表的 Predicate 欄和錨點連到的是同一欄，quotaExceeded 永遠被前面的 forbidden 蓋掉。
		const shadowing = { op: 'create' as const, kind: 'rule' as const, alias: 'tmp:t', data: { parent: 'tmp:f', statement: '呼叫者是 token 時超過額度。', anchors: [{ operationId: 'createToken', kind: 'condition' }], decisionTable: { key: 'quota', inputs: ['callerIsNotToken'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'token', when: { callerIsNotToken: false }, then: { result: 'quotaExceeded' } }, { key: 'person', when: { callerIsNotToken: true }, then: { result: 'created' } }] } } }
		const { engine, ids } = await workspace([permission])
		const created = await stored(engine, 'operation', ids['tmp:create']!)
		const [success, forbidden, unavailable] = created.outcomes as JsonObject[]
		await setOutcomes(engine, ids, [success, forbidden, outcome('quotaExceeded', 'failure'), unavailable])
		await write(engine, later(ids, [shadowing]))
		const file = `semantic/operations/${ids['tmp:create']}.json`
		expect(pick(await validate(engine), ['operation.']).filter(item => item[2] === file)).toEqual([
			['advisory', 'operation.failures_overlap', file, '/outcomes'],
			['advisory', 'operation.outcome_shadowed', file, '/outcomes/2'],
		])
		const found = (await validate(engine)).filter(item => item.code.startsWith('operation.') && item.file === file)
		expect(found.map(item => item.kind)).toEqual(['information', 'unfinished'])
		// 已軟刪除的操作不檢查。
		await softDelete(engine, 'operation', ids['tmp:create']!)
		expect(pick(await validate(engine), ['operation.']).filter(item => item[2] === file)).toEqual([])
	})

	it('composes a table over several operations by the row\'s operation', async () => {
		// 權限矩陣讀 Predicate `notArchived`；另一條 Rule 用同一個 Predicate 給排在前面的 `locked`（只錨在 createToken）。
		// createToken 的 `forbidden` 被蓋掉，revokeToken 的不受影響。
		const archived = { op: 'create' as const, kind: 'rule' as const, alias: 'tmp:a', data: { parent: 'tmp:f', statement: '封存中的專案鎖定。', anchors: [{ operationId: 'createToken', kind: 'permission', outcome: 'locked', predicate: 'notArchived' }], expression: { predicates: { notArchived: { predicate: { op: 'eq', args: [{ noun: 'projectArchived' }, { literal: { type: 'boolean', value: false } }] } } } } } }
		const table = matrix().decisionTable as JsonObject
		const byPredicate = { op: 'create' as const, kind: 'rule' as const, alias: 'tmp:m', data: matrix({ decisionTable: { ...table, inputs: [{ operation: true }, 'notArchived'], rules: (table.rules as JsonObject[]).map(row => ({ ...row, when: { operation: (row.when as JsonObject).operation, notArchived: !(row.when as JsonObject).projectArchived } })) } }) }
		const { engine, ids } = await workspace()
		const created = await stored(engine, 'operation', ids['tmp:create']!)
		const [success, forbidden, unavailable] = created.outcomes as JsonObject[]
		await setOutcomes(engine, ids, [success, outcome('locked', 'failure'), forbidden, unavailable])
		await write(engine, later(ids, [archived, byPredicate]))
		const found = pick(await validate(engine), ['operation.'])
		const create = `semantic/operations/${ids['tmp:create']}.json`
		expect(found.filter(item => item[2] === create)).toEqual([
			['advisory', 'operation.failures_overlap', create, '/outcomes'],
			['advisory', 'operation.outcome_shadowed', create, '/outcomes/2'],
		])
		expect(found.filter(item => item[2] !== create)).toEqual([])
	})

	it('does not report an outcome a whenUnavailable names or an environment outcome as covered (acceptance 9)', async () => {
		// quotaExceeded 由表給出，但永遠被前面的 forbidden 蓋掉；被 `whenUnavailable` 引用時由模型給出，不算被蓋掉，重疊照舊是資訊。
		const shadowing = (failure: string) => ({ op: 'create' as const, kind: 'rule' as const, alias: 'tmp:t', data: { parent: 'tmp:f', statement: '呼叫者是 token 時失敗。', anchors: [{ operationId: 'createToken', kind: 'condition' }], decisionTable: { key: 'quota', inputs: ['callerIsNotToken'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'token', when: { callerIsNotToken: false }, then: { result: failure } }, { key: 'person', when: { callerIsNotToken: true }, then: { result: 'created' } }] } } })
		const door = keyViewOf({ subject: { title: '門', summary: '刷卡開門' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } } as never)
		const { engine, ids } = await workspace([{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: door }, permission])
		const created = await stored(engine, 'operation', ids['tmp:create']!)
		const [success, forbidden, unavailable] = created.outcomes as JsonObject[]
		await setOutcomes(engine, ids, [success, forbidden, outcome('quotaExceeded', 'failure'), unavailable])
		await write(engine, later(ids, [shadowing('quotaExceeded')]))
		const file = `semantic/operations/${ids['tmp:create']}.json`
		const operationFindings = async () => pick(await validate(engine), ['operation.']).filter(item => item[2] === file)
		expect(await operationFindings()).toEqual([['advisory', 'operation.failures_overlap', file, '/outcomes'], ['advisory', 'operation.outcome_shadowed', file, '/outcomes/2']])
		const quota = ((await stored(engine, 'operation', ids['tmp:create']!)).outcomes as JsonObject[])[2]!
		await setOutcomes(engine, ids, [{ ...success, events: [{ lifecycleId: ids['tmp:door'], event: 'open', whenUnavailable: 'quotaExceeded' }] }, forbidden, quota, unavailable])
		expect(await operationFindings()).toEqual([['advisory', 'operation.failures_overlap', file, '/outcomes']])

		// `source: "environment"` 的 unavailable 由表給出、被 forbidden 蓋掉：由外部系統給出，也不算被蓋掉。
		const other = await workspace([permission])
		const otherCreated = await stored(other.engine, 'operation', other.ids['tmp:create']!)
		const [, , otherUnavailable] = otherCreated.outcomes as JsonObject[]
		await write(other.engine, later(other.ids, [shadowing('unavailable')]))
		const otherFile = `semantic/operations/${other.ids['tmp:create']}.json`
		expect(pick(await validate(other.engine), ['operation.']).filter(item => item[2] === otherFile)).toEqual([['advisory', 'operation.failures_overlap', otherFile, '/outcomes']])
		expect(otherUnavailable!.source).toBe('environment')
	})

	it('counts the stored rows of a table with a B-level error as giving outcomes, and skips only the covered and overlap checks (acceptance 10)', async () => {
		// 公式 `size` 是整數，儲存格寫 `gt: 5.5` 不在格點上（B 級，寫得進去）：表編譯不出來，但存放的列照樣給出 quotaExceeded。
		const quota = { op: 'create' as const, kind: 'rule' as const, alias: 'tmp:q', data: { parent: 'tmp:f', statement: 'token 太多時超過額度。', anchors: [{ operationId: 'createToken', kind: 'condition' }], expression: { formulas: { size: { type: { type: 'integer' }, expression: { noun: 'tokenCount' } } } }, decisionTable: { key: 'quota', inputs: ['size'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'first', rules: [{ key: 'many', when: { size: { gt: '5.5' } }, then: { result: 'quotaExceeded' } }, { key: 'few', then: { result: 'created' } }] } } }
		const { engine, ids } = await workspace([permission])
		const created = await stored(engine, 'operation', ids['tmp:create']!)
		const [success, forbidden, unavailable] = created.outcomes as JsonObject[]
		await setOutcomes(engine, ids, [success, forbidden, outcome('quotaExceeded', 'failure'), unavailable])
		const rule = (await write(engine, later(ids, [quota]))).aliases['tmp:q']!
		const found = pick(await validate(engine), ['operation.', 'semantic.decision_table'])
		expect(found.filter(item => item[2] === `semantic/rules/${rule}.json`).map(item => [item[0], item[1]])).toEqual([['error', 'semantic.decision_table_invalid']])
		expect(found.filter(item => item[2] === `semantic/operations/${ids['tmp:create']}.json`)).toEqual([])
	})

	it('maps the infeasible combinations of a table into the composition', async () => {
		// forbidden 排在 quotaExceeded 後面：forbidden 在 callerIsNotToken 不成立時給出，quotaExceeded 在封存中給出。表宣告「不是封存中、呼叫者是 token」
		// 不可能，所以 forbidden 只剩封存中的輸入，全被前面的 quotaExceeded 蓋掉。
		const rows = [{ key: 'archived', when: { projectArchived: true }, then: { result: 'quotaExceeded' } }, { key: 'open', when: { projectArchived: false }, then: { result: 'created' } }]
		const quota = (infeasible?: unknown) => ({ op: 'create' as const, kind: 'rule' as const, alias: 'tmp:q', data: { parent: 'tmp:f', statement: '封存中超過額度。', anchors: [{ operationId: 'createToken', kind: 'condition' }], decisionTable: { key: 'quota', inputs: ['callerIsNotToken', 'projectArchived'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: rows, ...(infeasible ? { infeasible } : {}) } } })
		for (const infeasible of [undefined, [{ when: { callerIsNotToken: false, projectArchived: false }, why: '只有封存中的專案有 token 呼叫者。' }]]) {
			const { engine, ids } = await workspace([permission])
			const created = await stored(engine, 'operation', ids['tmp:create']!)
			const [success, forbidden, unavailable] = created.outcomes as JsonObject[]
			await setOutcomes(engine, ids, [success, outcome('quotaExceeded', 'failure'), forbidden, unavailable])
			await write(engine, later(ids, [quota(infeasible)]))
			const file = `semantic/operations/${ids['tmp:create']}.json`
			const found = pick(await validate(engine), ['operation.']).filter(item => item[2] === file)
			expect(found, infeasible ? 'with infeasible' : 'without infeasible').toEqual(infeasible
				? [['advisory', 'operation.failures_overlap', file, '/outcomes'], ['advisory', 'operation.outcome_shadowed', file, '/outcomes/2']]
				: [['advisory', 'operation.failures_overlap', file, '/outcomes']])
			clearDerivedIndexCache()
			clearNameCache()
		}
	})

	it('decides several success outcomes only by the rows of that operation', async () => {
		// 權限矩陣錨在兩個操作上；revokeToken 的那一列寫了 createToken 的 `updated`（B 級的 outcome_missing）。createToken 自己的列只輸出 created，
		// 所以 createToken 照樣沒有決定兩個 success 的表。
		const { engine, ids } = await workspace()
		const created = await stored(engine, 'operation', ids['tmp:create']!)
		const [success, forbidden, unavailable] = created.outcomes as JsonObject[]
		await setOutcomes(engine, ids, [success, outcome('updated', 'success'), forbidden, unavailable])
		const updated = await outcomeId(engine, ids['tmp:create']!, 'updated')
		const table = matrix().decisionTable as JsonObject
		const rows = table.rules as JsonObject[]
		await write(engine, later(ids, [{ op: 'create', kind: 'rule', alias: 'tmp:m', data: matrix({ decisionTable: { ...table, rules: [...rows.slice(0, 3), { ...rows[3]!, then: { result: updated } }] } }) }]))
		const found = pick(await validate(engine), ['operation.', 'decision_table.outcome'])
		expect(found.filter(item => item[1] === 'decision_table.outcome_missing').map(item => item[3])).toEqual([expect.stringMatching(/^\/decisionTable\/rules\/3\/then\//u)])
		expect(found.filter(item => item[2] === `semantic/operations/${ids['tmp:create']}.json`)).toEqual([['advisory', 'operation.success_undecided', `semantic/operations/${ids['tmp:create']}.json`, '/outcomes']])
	})

	it('takes each predicate as an independent condition (18 §2.1)', async () => {
		// tokenCount ≥ 10 一定 ≥ 5，但兩個 Predicate 各自獨立取值：quotaExceeded 不算被蓋掉，合成只列重疊的資訊；看了內容才知道選不到，另外報（D531）。
		const { engine, ids } = await workspace([below('tmp:five', 'belowFive', '5', 'forbidden')])
		const created = await stored(engine, 'operation', ids['tmp:create']!)
		const [success, forbidden, unavailable] = created.outcomes as JsonObject[]
		await setOutcomes(engine, ids, [success, forbidden, outcome('quotaExceeded', 'failure'), unavailable])
		await write(engine, later(ids, [below('tmp:ten', 'belowTen', '10', 'quotaExceeded')]))
		const file = `semantic/operations/${ids['tmp:create']}.json`
		expect(pick(await validate(engine), ['operation.']).filter(item => item[2] === file)).toEqual([['advisory', 'operation.failures_overlap', file, '/outcomes'], ['advisory', 'operation.outcome_never_selected', file, '/outcomes/2']])
	})

	it('lists every overlap of an operation in one finding, in the order of the outcomes', async () => {
		const { engine, ids } = await workspace()
		const created = await stored(engine, 'operation', ids['tmp:create']!)
		const [success, forbidden, unavailable] = created.outcomes as JsonObject[]
		await setOutcomes(engine, ids, [success, forbidden, outcome('quotaExceeded', 'failure'), outcome('locked', 'failure'), unavailable])
		const file = `semantic/operations/${ids['tmp:create']}.json`
		const overlaps = async () => (await validate(engine)).filter(item => item.file === file && item.code === 'operation.failures_overlap')
		// 只有一條 Rule 給失敗結果時沒有重疊。
		await write(engine, later(ids, [below('tmp:five', 'belowFive', '5', 'forbidden')]))
		expect(await overlaps()).toEqual([])
		await write(engine, later(ids, [below('tmp:ten', 'belowTen', '10', 'quotaExceeded'), below('tmp:twenty', 'belowTwenty', '20', 'locked')]))
		const found = await overlaps()
		expect(found.map(item => [item.level, item.kind, item.path])).toEqual([['advisory', 'information', '/outcomes']])
		expect(found[0]!.message).toContain('listed first in outcomes: forbidden before quotaExceeded, locked; quotaExceeded before locked. This is not a contradiction')
	})

	it('needs a decision table for several success outcomes', async () => {
		const { engine, ids } = await workspace([permission])
		const created = await stored(engine, 'operation', ids['tmp:create']!)
		const [success, forbidden, unavailable] = created.outcomes as JsonObject[]
		await setOutcomes(engine, ids, [success, outcome('updated', 'success'), forbidden, unavailable])
		const file = `semantic/operations/${ids['tmp:create']}.json`
		expect(pick(await validate(engine), ['operation.']).filter(item => item[2] === file)).toEqual([['advisory', 'operation.success_undecided', file, '/outcomes']])
		// 輸出兩個成功結果的表決定是哪一個。
		await write(engine, later(ids, [{ op: 'create', kind: 'rule', alias: 'tmp:d', data: { parent: 'tmp:f', statement: '已經有 token 時更新。', anchors: [{ operationId: 'createToken', kind: 'condition' }], decisionTable: { key: 'createOrUpdate', inputs: ['tokenCount'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'none', when: { tokenCount: '0' }, then: { result: 'created' } }, { key: 'some', when: { tokenCount: { gt: '0' } }, then: { result: 'updated' } }] } } }]))
		expect(pick(await validate(engine), ['operation.', 'decision_table.']).filter(item => item[2] === file || item[2].startsWith('semantic/rules/'))).toEqual([])
	})

	it('reports a composition over the budget as check incomplete', async () => {
		// 30 條只有文字的 Rule 各給一個失敗結果：各自獨立的欄兩兩重疊，超過方塊代數的預算。
		const failures = Array.from({ length: 30 }, (_, index) => outcome(`failure${index}`, 'failure'))
		const { engine, ids } = await workspace()
		await setOutcomes(engine, ids, [outcome('created', 'success'), ...failures])
		await write(engine, failures.map((failure, index) => ({ op: 'create' as const, kind: 'rule' as const, data: { parent: ids['tmp:f']!, statement: `文字的條件 ${index}。`, anchors: [{ operationId: 'createToken', kind: 'condition', outcome: failure.key }] } })))
		const found = pick(await validate(engine), ['operation.'])
		expect(found).toContainEqual(['advisory', 'operation.composition_check_incomplete', `semantic/operations/${ids['tmp:create']}.json`, '/outcomes'])
		// 交接只因依賴帶進這個操作：沒查完的列成建議，不擋（D579 (3)）。
		const { readiness } = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:f']!, gitCommit: '0'.repeat(40), threads: async () => [] })
		expect(readiness.advisory).toContainEqual(expect.objectContaining({ kind: 'checkIncomplete', finding: { code: 'operation.composition_check_incomplete', node: ids['tmp:create'], path: '/outcomes' } }))
		expect(readiness.blocking.filter(entry => entry.finding.node === ids['tmp:create'])).toEqual([])
	}, 120_000)
})

describe('handoff G2 on the composition (D411, D423, D486, 11 §7.4)', () => {
	it('does not list the composition findings of an operation the handoff only expands', async () => {
		const shadowing = { op: 'create' as const, kind: 'rule' as const, alias: 'tmp:t', data: { parent: 'tmp:f', statement: '呼叫者是 token 時超過額度。', anchors: [{ operationId: 'createToken', kind: 'condition' }], decisionTable: { key: 'quota', inputs: ['callerIsNotToken'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'token', when: { callerIsNotToken: false }, then: { result: 'quotaExceeded' } }, { key: 'person', when: { callerIsNotToken: true }, then: { result: 'created' } }] } } }
		const { engine, ids } = await workspace([permission])
		const created = await stored(engine, 'operation', ids['tmp:create']!)
		const [success, forbidden, unavailable] = created.outcomes as JsonObject[]
		await setOutcomes(engine, ids, [success, outcome('updated', 'success'), forbidden, outcome('quotaExceeded', 'failure'), outcome('invalidName', 'failure'), unavailable])
		await write(engine, later(ids, [shadowing]))
		const create = `semantic/operations/${ids['tmp:create']}.json`
		// 操作上有未完成和資訊（validate 照樣報）。
		expect(pick(await validate(engine), ['operation.']).filter(item => item[2] === create).map(item => item[1])).toEqual(['operation.failures_overlap', 'operation.success_undecided', 'operation.outcome_never_selected', 'operation.outcome_shadowed', 'operation.outcome_not_given'])
		// 交接的範圍是 Feature：操作是依賴展開進來的定義，上面的未完成照 D411、D423 不列，資訊也不列。
		const context = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:f']!, gitCommit: '0'.repeat(40), threads: async () => [] })
		const operationEntries = (list: typeof context.readiness.advisory) => list.filter(entry => entry.finding.code.startsWith('operation.'))
		expect(operationEntries(context.readiness.blocking)).toEqual([])
		expect(operationEntries(context.readiness.advisory)).toEqual([])
	})
})

describe('focused validation equals the whole Workspace for the composition (acceptance 7)', () => {
	it('reads the Rules anchored on the operation and what their tables read', async () => {
		// 決策表的欄讀另一條 Rule 的 Predicate：只看操作的驗證也要讀到它，才編譯得出那張表、算得出被蓋掉的結果。
		const elsewhere = { op: 'create' as const, kind: 'rule' as const, alias: 'tmp:e', data: { parent: 'tmp:f', statement: '呼叫者不是 token。', expression: { predicates: { callerIsPerson: { predicate: { op: 'eq', args: [{ noun: 'callerIsToken' }, { literal: { type: 'boolean', value: false } }] } } } } } }
		const shadowed = { op: 'create' as const, kind: 'rule' as const, alias: 'tmp:t', data: { parent: 'tmp:f', statement: '呼叫者是 token 時超過額度。', anchors: [{ operationId: 'createToken', kind: 'condition' }], decisionTable: { key: 'quota', inputs: ['callerIsPerson'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'token', when: { callerIsPerson: false }, then: { result: 'quotaExceeded' } }, { key: 'person', when: { callerIsPerson: true }, then: { result: 'created' } }] } } }
		const linked = { op: 'create' as const, kind: 'rule' as const, alias: 'tmp:p', data: { parent: 'tmp:f', statement: '不能用 token 建立 token。', anchors: [{ operationId: 'createToken', kind: 'permission', outcome: 'forbidden', predicate: 'callerIsPerson' }] } }
		const { engine, ids } = await workspace([elsewhere])
		const created = await stored(engine, 'operation', ids['tmp:create']!)
		const [success, forbidden, unavailable] = created.outcomes as JsonObject[]
		await setOutcomes(engine, ids, [success, forbidden, outcome('quotaExceeded', 'failure'), outcome('invalidName', 'failure'), unavailable])
		await write(engine, later(ids, [linked, shadowed]))
		const full = await validate(engine)
		const file = `semantic/operations/${ids['tmp:create']}.json`
		expect(pick(full, ['operation.']).filter(item => item[2] === file).map(item => item[1])).toEqual(['operation.failures_overlap', 'operation.outcome_shadowed', 'operation.outcome_not_given'])
		for (const path of [file, `semantic/rules/${ids['tmp:t']}.json`, `semantic/rules/${ids['tmp:p']}.json`, `semantic/rules/${ids['tmp:e']}.json`]) {
			clearFocusedCache()
			const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [path]))
			expect(focused, path).toEqual(full.filter(item => item.file === path))
		}
	})
})
