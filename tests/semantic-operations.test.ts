import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { expandHandoffScope, OPERATION_ANCHOR_RELATION } from '../src/platform/handoff/expansion'
import { expandedDefinitionErrorScope } from '../src/platform/handoff/readiness'
import { pinHandoff } from '../src/platform/handoff/pinned'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById, readSemanticNodeByKey, searchSemanticNodes, semanticOutline } from '../src/platform/semantic/reads'
import { evaluateInIndex, listNames } from '../src/platform/semantic/expression-reads'
import { exampleRowResults } from '../src/platform/semantic/examples-check'
import { indexExamplesContext } from '../src/platform/semantic/index-contributors'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { ruleOutcomeLabels } from '../src/server/projects/semantic-views'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusal, revisionOf, stored, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'
import { restore, softDelete } from './support/semantic'

// 驗收依據（建模擴充第 4 步第一部分，docs/plan/phase-1.md；11 §2「操作」、§7.3「錨在操作上」〔共識：D463〕，D489；21 §2、§4、§5〔共識：D468、D472〕；
// 18 §2.1〔共識：D362〕，D486 (3)）：
// (1) 操作是新的語意節點：`semantic/operations/<id>.json`；`key` 進名稱空間；結果是帶 ID 的元素，`code` 在操作裡不重複（分大小寫）、`key` 不重複（ASCII 小寫），
//     至少一個結果；只有失敗的結果能寫 `source: "environment"`；違反都是 A 級。MCP 寫名詞、Lifecycle 事件、結果的 `key`，存 ID，讀回 `{ id, key }`。
// (2) digest 只排除 `notes`、`derivedFrom`；刪除、軟刪除、復原照名詞。
// (3) 錨點 `{ operationId, kind, outcome?, predicate? }`：condition、permission 寫 Predicate 或只有文字時 `outcome` 必填；effect、invariant 的 `outcome` 必填；
//     effect 不寫 Predicate；組合不對是 A 級。操作不存在、種類不對、結果不在操作裡、condition 指到成功的結果是 B 級；操作已軟刪除是 warning（D489 (1)）。
// (4) 效果 `expression.effects`：`outcome` 要是這條 Rule 某個 effect 錨點的結果（A 級）；改了結果的 `changes` 沒列的名詞、寫了有 `definedBy` 的名詞、型別錯是 B 級。
// (5) `events`、`creates` 只做結構檢查：Lifecycle、事件不存在是 B 級；`whenUnavailable` 不是這個操作的失敗結果是 A 級（D489 (3)）。
// (6) `{ state: { lifecycleId, member? }, in }`：MCP 寫狀態的 `key`；Lifecycle、狀態不存在是 B 級；例子列先用狀態欄、再用 eventPath 的最後快照；
//     condition、permission 讀自己操作觸發的 Lifecycle 的狀態是 B 級（11 §7.3〔推得：D463、D489〕）。
// (7) 依賴圖和 Impact：操作 → `params`、`changes` 的名詞，錨在操作上的 Rule → 操作（D468 (3)）；名詞的值改了沿操作遞移到 Rule（D330）。
// (8) 交接：操作當成定義遞移展開，別的 Feature 錨在同一個操作上的 Rule 只列參照；展開的操作上的 B 級問題擋 G2（D486 (3)）。
// (9) 只看幾個資源的驗證等於整個 Workspace 的驗證篩選到那個檔案。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

const noun = (key: string, type: unknown, extra: Readonly<Record<string, unknown>> = {}) => ({ key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type, ...extra })

/** 門：closed —open→ checking；checking —granted→ opened、—denied→ closed；opened —close→ closed。 */
const door = () => keyViewOf({ subject: { title: '門', summary: '刷卡開門' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'checking' } }, checking: { on: { granted: 'opened', denied: 'closed' } }, opened: { on: { close: 'closed' } } } }, events: { granted: { condition: true }, denied: { condition: true } } } as never)

/** 建立 token 的操作：成功改 `tokenCount`、開門；兩個失敗（被拒絕、環境的錯誤）。 */
const createToken = (extra: Readonly<Record<string, unknown>> = {}) => ({
	key: 'createToken',
	title: '建立 token',
	params: ['callerIsToken'],
	outcomes: [
		{ key: 'created', code: 'CREATED', title: '建立了', kind: 'success', changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'forbidden' }] },
		{ key: 'forbidden', code: 'FORBIDDEN', title: '不允許', kind: 'failure' },
		{ key: 'unavailable', code: 'UNAVAILABLE', title: '服務暫停', kind: 'failure', source: 'environment' },
	],
	...extra,
})

const BASE: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: door() },
	{ op: 'create', kind: 'noun', alias: 'tmp:caller', data: noun('callerIsToken', { type: 'boolean' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:count', data: noun('tokenCount', { type: 'integer', min: '0' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:limit', data: noun('tokenLimit', { type: 'integer', min: '0' }) },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'token', summary: '建立 token。' } },
	{ op: 'create', kind: 'operation', alias: 'tmp:op', data: createToken() },
]

// D489 的例子：Predicate 是通過的條件，不成立時回錨點的 `outcome`。
const permission = (extra: Readonly<Record<string, unknown>> = {}) => ({ parent: 'tmp:f', statement: '不能用 token 建立 token。', anchors: [{ operationId: 'createToken', kind: 'permission', outcome: 'forbidden', predicate: 'callerIsNotToken' }], expression: { predicates: { callerIsNotToken: { title: '呼叫者不是 token', predicate: { op: 'eq', args: [{ noun: 'callerIsToken' }, { literal: { type: 'boolean', value: false } }] } } } }, ...extra })
const effect = () => ({ parent: 'tmp:f', statement: '建立之後 token 數加一。', anchors: [{ operationId: 'createToken', kind: 'effect', outcome: 'created' }], expression: { effects: [{ outcome: 'created', set: { tokenCount: { op: 'add', args: [{ noun: 'tokenCount' }, { literal: { type: 'integer', value: '1' } }] } } }] } })

async function workspace(extra: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...BASE, ...extra])
	return { engine, ids: result.aliases }
}

const pick = (list: readonly ValidationDiagnostic[], prefixes: readonly string[] = ['operation.', 'anchor.', 'effect.', 'expression.', 'validation.', 'semantic.']) =>
	withoutLifecycleChecks(list).filter(item => prefixes.some(prefix => item.code.startsWith(prefix))).map(item => [item.level, item.code, item.file ?? '', item.path] as const)

/** BASE 的 createToken 會改 tokenCount，沒有寫 effect 時報這一筆（D530）。 */
const countNotComputed = (ids: Readonly<Record<string, string>>) => ['advisory', 'operation.change_not_computed', `semantic/operations/${ids['tmp:op']}.json`, '/outcomes/0/changes/0'] as const

describe('the operation node (acceptance 1, 2)', () => {
	it('stores IDs, keeps outcome IDs by key and reads keys back', async () => {
		const { engine, ids } = await workspace()
		const op = ids['tmp:op']!
		const data = await stored(engine, 'operation', op)
		expect(data.params).toEqual([ids['tmp:caller']])
		const outcomes = data.outcomes as JsonObject[]
		expect(outcomes.map(outcome => outcome.key)).toEqual(['created', 'forbidden', 'unavailable'])
		expect(outcomes[0]!.changes).toEqual([ids['tmp:count']])
		// 省略的 `changes` 存成空的。
		expect(outcomes[1]!.changes).toEqual([])
		const events = outcomes[0]!.events as JsonObject[]
		expect(events[0]!.lifecycleId).toBe(ids['tmp:door'])
		expect(events[0]!.whenUnavailable).toBe(outcomes[1]!.id)
		expect(await validate(engine).then(list => pick(list))).toEqual([countNotComputed(ids)])

		// 讀取：名詞寫 `{ id, key }`，事件 `{ id, key }`，`whenUnavailable` 寫結果的 `key`；原樣寫回時存放的內容相同（結果 ID 照 `id` 沿用）。
		const view = (await readSemanticNodeById(engine, op)).view!
		expect(view.node.kind).toBe('operation')
		const shown = view.node.data as JsonObject
		expect(shown.params).toEqual([{ id: ids['tmp:caller'], key: 'callerIsToken' }])
		const shownEvent = ((shown.outcomes as JsonObject[])[0]!.events as JsonObject[])[0]!
		expect(shownEvent.event).toMatchObject({ key: 'open' })
		expect(shownEvent.whenUnavailable).toBe('forbidden')
		await write(engine, [{ op: 'update', id: op, data: shown }], { [op]: await revisionOf(engine, 'operation', op) })
		expect(await stored(engine, 'operation', op)).toEqual(data)

		// 整份取代時沒寫 `id` 的結果照 `key`（ASCII 小寫）沿用 ID。
		await write(engine, [{ op: 'update', id: op, data: createToken({ outcomes: [{ key: 'forBidden', code: 'FORBIDDEN', title: '不允許', kind: 'failure' }] }) }], { [op]: await revisionOf(engine, 'operation', op) })
		expect(((await stored(engine, 'operation', op)).outcomes as JsonObject[])[0]!.id).toBe(outcomes[1]!.id)
	})

	it('is in the namespace, the outline and search, and reads by key', async () => {
		const { engine, ids } = await workspace()
		expect((await readSemanticNodeByKey(engine, 'createtoken')).view.node.id).toBe(ids['tmp:op'])
		const outline = await semanticOutline(engine, { kinds: ['operation'] })
		expect(outline.entries).toEqual([expect.objectContaining({ kind: 'operation', id: ids['tmp:op'], key: 'createToken', title: '建立 token' })])
		const found = await searchSemanticNodes(engine, { query: '服務暫停' })
		expect(found.matches.map(match => [match.kind, match.fields])).toEqual([['operation', ['/outcomes/2/title']]])
		expect(listNames(await indexOf(engine), { kinds: ['operation'] }).names).toEqual([expect.objectContaining({ name: 'createToken', kind: 'operation', id: ids['tmp:op'], holder: { kind: 'operation', id: ids['tmp:op'] } })])
		// 新加的同名定義寫入拒絕（名稱空間，D324）。
		expect(await refusal(write(engine, [{ op: 'create', kind: 'noun', data: noun('createtoken', { type: 'boolean' }) }]))).toEqual([['semantic.name_duplicate', '/operations/0/data/key']])
	})

	it('refuses an operation that cannot be stored (A)', async () => {
		const { engine } = await workspace()
		const create = (data: unknown) => write(engine, [{ op: 'create', kind: 'operation', data: data as JsonObject }])
		expect(await refusal(create(createToken({ key: 'other', outcomes: [] })))).toEqual([['semantic.required', '/operations/0/data/outcomes']])
		expect(await refusal(create(createToken({ key: 'other', outcomes: [{ key: 'a', code: 'X', title: 'a', kind: 'failure' }, { key: 'b', code: 'X', title: 'b', kind: 'failure' }] })))).toEqual([['semantic.operation_outcome_duplicate', '/operations/0/data/outcomes/1/code']])
		// `code` 分大小寫。
		await create(createToken({ key: 'casing', params: ['callerIsToken'], outcomes: [{ key: 'a', code: 'x', title: 'a', kind: 'failure' }, { key: 'b', code: 'X', title: 'b', kind: 'failure' }] }))
		expect(await refusal(create(createToken({ key: 'other', outcomes: [{ key: 'ab', code: 'A', title: 'a', kind: 'failure' }, { key: 'aB', code: 'B', title: 'b', kind: 'failure' }] })))).toEqual([['semantic.operation_outcome_duplicate', '/operations/0/data/outcomes/1/key']])
		expect(await refusal(create(createToken({ key: 'other', outcomes: [{ key: 'a', code: 'A', title: 'a', kind: 'success', source: 'environment' }] })))).toEqual([['semantic.operation_source_on_success', '/operations/0/data/outcomes/0/source']])
		// `whenUnavailable` 要是這個操作的失敗結果（D489 (3)）：寫成功的結果是 A 級，寫不存在的 key 時解析不到。
		expect(await refusal(create(createToken({ key: 'other', outcomes: [{ key: 'ok', code: 'OK', title: 'ok', kind: 'success', events: [{ lifecycleId: '019a0000-0000-7000-8000-000000000001', event: '019a0000-0000-7000-8000-000000000002', whenUnavailable: 'ok' }] }] })))).toEqual([['semantic.operation_when_unavailable', '/operations/0/data/outcomes/0/events/0/whenUnavailable']])
		expect(await refusal(create(createToken({ key: 'other', outcomes: [{ key: 'ok', code: 'OK', title: 'ok', kind: 'success', events: [{ lifecycleId: '019a0000-0000-7000-8000-000000000001', event: '019a0000-0000-7000-8000-000000000002', whenUnavailable: 'nope' }] }] })))).toEqual([['semantic.operation_ref_unresolved', '/operations/0/data/outcomes/0/events/0/whenUnavailable']])
	})

	it('reports event and noun targets that do not resolve (B), and warns on deleted ones', async () => {
		const { engine, ids } = await workspace()
		const op = ids['tmp:op']!
		const data = await stored(engine, 'operation', op)
		const outcomes = data.outcomes as JsonObject[]
		const missing = '019a0000-0000-7000-8000-00000000abcd'
		await write(engine, [{ op: 'update', id: op, data: { ...data, params: [missing], outcomes: [{ ...outcomes[0]!, events: [{ lifecycleId: missing, event: missing }], creates: ids['tmp:caller'] }, outcomes[1]!, outcomes[2]!] } }], { [op]: await revisionOf(engine, 'operation', op) })
		const file = `semantic/operations/${op}.json`
		expect(pick(await validate(engine))).toEqual(expect.arrayContaining([
			['error', 'validation.target_missing', file, '/params/0'],
			['error', 'operation.event_lifecycle_missing', file, '/outcomes/0/events/0/lifecycleId'],
			['error', 'validation.target_kind', file, '/outcomes/0/creates'],
		]))
		// 事件不在那份 Lifecycle 裡（B 級）；Lifecycle 已軟刪除只警告。
		await write(engine, [{ op: 'update', id: op, data: { ...data, outcomes: [{ ...outcomes[0]!, events: [{ lifecycleId: ids['tmp:door'], event: missing }] }, outcomes[1]!, outcomes[2]!] } }], { [op]: await revisionOf(engine, 'operation', op) })
		expect(pick(await validate(engine), ['operation.event'])).toEqual([['error', 'operation.event_missing', file, '/outcomes/0/events/0/event']])
		await write(engine, [{ op: 'update', id: op, data }], { [op]: await revisionOf(engine, 'operation', op) })
		await write(engine, [{ op: 'delete', id: ids['tmp:door']! }], { [ids['tmp:door']!]: await revisionOf(engine, 'lifecycle', ids['tmp:door']!) })
		expect(pick(await validate(engine), ['operation.'])).toEqual([countNotComputed(ids), ['warning', 'operation.event_lifecycle_deleted', file, '/outcomes/0/events/0/lifecycleId']])
	})

	it('soft-deletes and restores like a noun, and its anchors warn while it is deleted', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'rule', alias: 'tmp:perm', data: permission() }])
		const op = ids['tmp:op']!
		await softDelete(engine, 'operation', op)
		// 已軟刪除的操作不佔名稱（D341）。
		await expect(readSemanticNodeByKey(engine, 'createToken')).rejects.toThrow(/not the name/u)
		expect(pick(await validate(engine), ['anchor.'])).toEqual([['warning', 'anchor.operation_deleted', `semantic/rules/${ids['tmp:perm']}.json`, '/anchors/0/operationId']])
		await restore(engine, 'operation', op)
		expect(pick(await validate(engine))).toEqual([countNotComputed(ids)])
	})
})

describe('anchors on an operation (acceptance 3)', () => {
	it('stores the operation and outcome IDs and validates clean', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:perm', data: permission() },
			{ op: 'create', kind: 'rule', alias: 'tmp:fx', data: effect() },
			// 建立之後至少一個 token：照 `effect`（加一）證得出（建模擴充第 7 步，D464 (2)）。「不超過上限」沒有擋住滿了的條件，會是已知矛盾。
			{ op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:f', statement: '建立之後至少有一個 token。', anchors: [{ operationId: 'createToken', kind: 'invariant', outcome: 'created', predicate: 'hasOne' }], expression: { predicates: { hasOne: { title: '至少一個', predicate: { op: 'gte', args: [{ noun: 'tokenCount' }, { literal: { type: 'integer', value: '1' } }] } } } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:text', data: { parent: 'tmp:f', statement: '帳號被停用時不能建立。', anchors: [{ operationId: 'createToken', kind: 'condition', outcome: 'forbidden' }] } },
		])
		const outcomes = (await stored(engine, 'operation', ids['tmp:op']!)).outcomes as JsonObject[]
		const anchor = ((await stored(engine, 'rule', ids['tmp:perm']!)).anchors as JsonObject[])[0]!
		expect(anchor).toMatchObject({ operationId: ids['tmp:op'], kind: 'permission', outcome: outcomes[1]!.id })
		const fx = await stored(engine, 'rule', ids['tmp:fx']!)
		expect(((fx.expression as JsonObject).effects as JsonObject[])[0]).toEqual({ outcome: outcomes[0]!.id, set: { [ids['tmp:count']!]: { op: 'add', args: [{ noun: ids['tmp:count'] }, { literal: { type: 'integer', value: '1' } }] } } })
		expect(pick(await validate(engine))).toEqual([])
		// Workbench 的錨點用結果的名稱（結果 ID → key、title）。
		expect(ruleOutcomeLabels(await indexOf(engine), await stored(engine, 'rule', ids['tmp:perm']!)).outcomes?.[outcomes[1]!.id as string]).toMatchObject({ key: 'forbidden', kind: 'failure', code: 'FORBIDDEN', operation: ids['tmp:op'] })
		// 讀回效果的 `set` 寫名詞的名稱。
		const shown = (await readSemanticNodeById(engine, ids['tmp:fx']!)).view!.node.data as JsonObject
		expect(((shown.expression as JsonObject).effects as JsonObject[])[0]!.set).toHaveProperty('tokenCount')
	})

	it('refuses wrong combinations (A)', async () => {
		const { engine } = await workspace()
		const ids = (await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: 'g', summary: 'g' } }])).aliases
		const create = (anchor: Readonly<Record<string, unknown>>, extra: Readonly<Record<string, unknown>> = {}) => write(engine, [{ op: 'create', kind: 'rule', data: { parent: ids['tmp:g'], statement: '規則。', anchors: [anchor], ...extra } as never }])
		const at = '/operations/0/data/anchors/0'
		// condition、permission 只有文字時 `outcome` 必填；effect、invariant 也是。
		expect(await refusal(create({ operationId: 'createToken', kind: 'condition' }))).toEqual([['semantic.anchor_outcome_required', `${at}/outcome`]])
		expect(await refusal(create({ operationId: 'createToken', kind: 'effect' }))).toEqual([['semantic.anchor_outcome_required', `${at}/outcome`]])
		// effect 不寫 Predicate。
		expect((await refusal(create({ operationId: 'createToken', kind: 'effect', outcome: 'created', predicate: 'p' }, { expression: { predicates: { p: { predicate: { op: 'eq', args: [{ noun: 'callerIsToken' }, { literal: { type: 'boolean', value: true } }] } } } } }))).map(([code]) => code)).toContain('semantic.anchor_predicate_kind')
		// 操作不能錨 `data`。
		expect((await refusal(create({ operationId: 'createToken', kind: 'data', outcome: 'created' }))).map(([code]) => code)).toContain('semantic.anchor_kind_target')
		// 結果的 key 對不到。
		expect(await refusal(create({ operationId: 'createToken', kind: 'condition', outcome: 'nope' }))).toEqual([['semantic.ref_key_unresolved', `${at}/outcome`]])
		// 效果的結果不是 effect 錨點的結果。
		expect(await refusal(create({ operationId: 'createToken', kind: 'effect', outcome: 'created' }, { expression: { effects: [{ outcome: 'forbidden', set: { tokenCount: { literal: { type: 'integer', value: '0' } } } }] } }))).toEqual([['semantic.ref_key_unresolved', '/operations/0/data/expression/effects/0/outcome']])
	})

	describe('operationId on an effect says whose outcome it is (D535)', () => {
		const done = (key: string, extra: readonly Readonly<Record<string, unknown>>[] = []) => ({ op: 'create', kind: 'operation', alias: `tmp:${key}`, data: { key, title: key, outcomes: [{ key: 'done', code: 'DONE', title: '好了', kind: 'success', changes: ['tokenCount'] }, ...extra] } }) as unknown as SemanticOperation
		const spare = { key: 'spare', code: 'SPARE', title: '沒有錨點的結果', kind: 'failure', changes: ['tokenCount'] }
		const OPERATIONS = [done('first', [spare]), done('second')]
		const zero = { literal: { type: 'integer', value: '0' } }
		const rule = (effects: readonly Readonly<Record<string, unknown>>[], parent = 'tmp:f') => ({ op: 'create', kind: 'rule', alias: 'tmp:reset', data: { parent, statement: 'token 數歸零。', anchors: ['first', 'second'].map(operationId => ({ operationId, kind: 'effect', outcome: 'done' })), expression: { effects: effects.map(effect => ({ set: { tokenCount: zero }, ...effect })) } } }) as unknown as SemanticOperation
		const effectsOf = async (engine: Awaited<ReturnType<typeof workspace>>['engine'], id: string) => ((await stored(engine, 'rule', id)).expression as JsonObject).effects as JsonObject[]
		const outcomeIds = async (engine: Awaited<ReturnType<typeof workspace>>['engine'], id: string) => ((await stored(engine, 'operation', id)).outcomes as JsonObject[]).map(outcome => outcome.id as string)

		it('resolves the same outcome key per operation by key, alias or ID, and stores and reads back only outcome IDs', async () => {
			// 同一批建立操作和規則：`key`（不分大小寫）和 `tmp:` 代號。
			const { engine, ids } = await workspace([...OPERATIONS, rule([{ operationId: 'FIRST', outcome: 'done' }, { operationId: 'tmp:second', outcome: 'done' }])])
			const [first] = await outcomeIds(engine, ids['tmp:first']!)
			const [second] = await outcomeIds(engine, ids['tmp:second']!)
			const stores = [first, second].map(outcome => ({ outcome, set: { [ids['tmp:count']!]: zero } }))
			expect(await effectsOf(engine, ids['tmp:reset']!)).toEqual(stores)
			const read = (await readSemanticNodeById(engine, ids['tmp:reset']!)).view!.node.data as JsonObject
			expect((read.expression as JsonObject).effects).toEqual([first, second].map(outcome => ({ outcome, set: { tokenCount: zero } })))
			// 操作的 ID，和結果的 ID 一起寫。
			const again = await write(engine, [rule([{ operationId: ids['tmp:first'], outcome: first }, { operationId: ids['tmp:second'], outcome: 'done' }], ids['tmp:f'])])
			expect(await effectsOf(engine, again.aliases['tmp:reset']!)).toEqual(stores)
		})

		it('refuses an outcome that is not one of that operation, and an operationId that names no operation', async () => {
			const { engine, ids } = await workspace(OPERATIONS)
			const [second] = await outcomeIds(engine, ids['tmp:second']!)
			const at = '/operations/0/data/expression/effects/0'
			const refused = (effect: Readonly<Record<string, unknown>>) => refusal(write(engine, [rule([effect], ids['tmp:f'])]))
			// 別的操作的結果 ID；這個操作沒有的 `key`；這個操作有、但是這條 Rule 沒有 effect 錨點的結果。
			expect(await refused({ operationId: 'first', outcome: second })).toEqual([['semantic.effect_invalid', `${at}/outcome`]])
			expect(await refused({ operationId: 'first', outcome: 'nope' })).toEqual([['semantic.ref_key_unresolved', `${at}/outcome`]])
			expect(await refused({ operationId: 'first', outcome: 'spare' })).toEqual([['semantic.ref_key_unresolved', `${at}/outcome`]])
			// 對不到操作的 `key`、代號和 ID，不是操作的 `key`，不是字串。
			expect(await refused({ operationId: 'third', outcome: 'done' })).toEqual([['semantic.ref_key_unresolved', `${at}/operationId`]])
			expect(await refused({ operationId: 'tmp:third', outcome: 'done' })).toEqual([['semantic.alias_undefined', `${at}/operationId`]])
			expect(await refused({ operationId: '019a0000-0000-7000-8000-00000000abcd', outcome: 'done' })).toEqual([['semantic.ref_key_unresolved', `${at}/operationId`]])
			expect(await refused({ operationId: 'tokenCount', outcome: 'done' })).toEqual([['semantic.ref_key_unresolved', `${at}/operationId`]])
			expect(await refused({ operationId: 7, outcome: 'done' })).toEqual([['semantic.ref_key_unresolved', `${at}/operationId`]])
		})

		it('names each operation and outcome when the key alone is ambiguous', async () => {
			const { engine, ids } = await workspace(OPERATIONS)
			const [first] = await outcomeIds(engine, ids['tmp:first']!)
			const [second] = await outcomeIds(engine, ids['tmp:second']!)
			const error = await write(engine, [rule([{ outcome: 'done' }], ids['tmp:f'])]).catch((failure: unknown) => failure as { diagnostics: readonly Readonly<{ code: string; path: string; message: string }>[] })
			expect(error).toMatchObject({ diagnostics: [{ code: 'semantic.ref_key_ambiguous', path: '/operations/0/data/expression/effects/0/outcome', message: expect.stringContaining(`first.done = ${first}, second.done = ${second}`) }] })
		})
	})

	it('reports what needs the operation to know (B)', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'operation', alias: 'tmp:other', data: { key: 'revokeToken', title: '撤銷', outcomes: [{ key: 'revoked', code: 'REVOKED', title: '撤銷了', kind: 'success' }] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:fx', data: effect() },
		])
		const outcomes = (await stored(engine, 'operation', ids['tmp:op']!)).outcomes as JsonObject[]
		const otherOutcome = ((await stored(engine, 'operation', ids['tmp:other']!)).outcomes as JsonObject[])[0]!.id as string
		const missing = '019a0000-0000-7000-8000-00000000abcd'
		const created = await write(engine, [
			// 結果是別的操作的、condition 指到成功的結果、操作不存在、操作 ID 指到名詞。
			{ op: 'create', kind: 'rule', alias: 'tmp:a', data: { parent: ids['tmp:f'], statement: 'a', anchors: [{ operationId: ids['tmp:op'], kind: 'condition', outcome: otherOutcome }] } as never },
			{ op: 'create', kind: 'rule', alias: 'tmp:b', data: { parent: ids['tmp:f'], statement: 'b', anchors: [{ operationId: ids['tmp:op'], kind: 'condition', outcome: outcomes[0]!.id }] } as never },
			{ op: 'create', kind: 'rule', alias: 'tmp:c', data: { parent: ids['tmp:f'], statement: 'c', anchors: [{ operationId: missing, kind: 'condition', outcome: missing }] } as never },
			{ op: 'create', kind: 'rule', alias: 'tmp:d', data: { parent: ids['tmp:f'], statement: 'd', anchors: [{ operationId: ids['tmp:caller'], kind: 'condition', outcome: missing }] } as never },
		])
		const file = (alias: string) => `semantic/rules/${created.aliases[alias]}.json`
		expect(pick(await validate(engine), ['anchor.'])).toEqual(expect.arrayContaining([
			['error', 'anchor.outcome_missing', file('tmp:a'), '/anchors/0/outcome'],
			['error', 'anchor.outcome_kind', file('tmp:b'), '/anchors/0/outcome'],
			['error', 'anchor.operation_missing', file('tmp:c'), '/anchors/0/operationId'],
			['error', 'anchor.operation_kind', file('tmp:d'), '/anchors/0/operationId'],
		]))
		// 效果改了 `changes` 沒列的名詞、寫了由定義算出的名詞、型別不對。
		const fx = ids['tmp:fx']!
		const fxData = await stored(engine, 'rule', fx)
		const effects = (fxData.expression as JsonObject).effects as JsonObject[]
		await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:computed', data: noun('computedCount', { type: 'integer' }, { definedBy: { formula: 'twice' } }) },
			{ op: 'create', kind: 'rule', data: { parent: ids['tmp:f'], statement: '兩倍。', expression: { formulas: { twice: { type: { type: 'integer' }, expression: { op: 'mul', args: [{ noun: 'tokenCount' }, { literal: { type: 'integer', value: '2' } }] } } } } } as never },
		])
		const computed = (await indexOf(engine)).resources.find(resource => resource.kind === 'noun' && resource.data.key === 'computedCount')!.id
		await write(engine, [{ op: 'update', id: fx, data: { ...fxData, expression: { effects: [{ outcome: effects[0]!.outcome, set: { [ids['tmp:count']!]: { literal: { type: 'boolean', value: true } }, [ids['tmp:limit']!]: { literal: { type: 'integer', value: '3' } }, [computed]: { literal: { type: 'integer', value: '1' } } } }] } } }], { [fx]: await revisionOf(engine, 'rule', fx) })
		const fxFile = `semantic/rules/${fx}.json`
		expect(pick(await validate(engine), ['effect.', 'expression.'])).toEqual(expect.arrayContaining([
			['error', 'effect.change_unlisted', fxFile, `/expression/effects/0/set/${ids['tmp:limit']}`],
			['error', 'effect.set_computed', fxFile, `/expression/effects/0/set/${computed}`],
		]))
		// `set_computed` 的那一筆不編譯；拿掉之後型別錯誤報在 `set` 底下。
		await write(engine, [{ op: 'update', id: fx, data: { ...fxData, expression: { effects: [{ outcome: effects[0]!.outcome, set: { [ids['tmp:count']!]: { literal: { type: 'boolean', value: true } } } }] } } }], { [fx]: await revisionOf(engine, 'rule', fx) })
		expect(pick(await validate(engine), ['effect.', 'expression.']).map(([level, code, , path]) => [level, code, path])).toEqual([['error', 'expression.composition_invalid', `/expression/effects/0/set/${ids['tmp:count']}`]])
	})
})

describe('the state predicate (acceptance 9)', () => {
	it('writes state keys, stores IDs, reads { id, key } and reports missing states (B)', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:s', data: { parent: 'tmp:f', statement: '門開著時才能關。', expression: { predicates: { isOpen: { title: '門開著', predicate: { state: { lifecycleId: 'tmp:door' }, in: ['opened'] } } } } } },
		])
		const rule = ids['tmp:s']!
		const data = await stored(engine, 'rule', rule)
		const predicate = Object.values(((data.expression as JsonObject).predicates as JsonObject))[0] as JsonObject
		const node = predicate.predicate as JsonObject
		expect((node.state as JsonObject).lifecycleId).toBe(ids['tmp:door'])
		expect((node.in as string[])[0]).toMatch(/^[0-9a-f-]{36}$/u)
		expect(pick(await validate(engine))).toEqual([countNotComputed(ids)])
		const shown = (await readSemanticNodeById(engine, rule)).view!.node.data as JsonObject
		const shownNode = ((shown.expression as JsonObject).predicates as Record<string, JsonObject>).isOpen!.predicate as JsonObject
		expect(shownNode.in).toEqual([{ id: (node.in as string[])[0], key: 'opened' }])
		// 原樣寫回，存放的內容相同。
		await write(engine, [{ op: 'update', id: rule, data: shown }], { [rule]: await revisionOf(engine, 'rule', rule) })
		expect(await stored(engine, 'rule', rule)).toEqual(data)
		// 寫不存在的狀態 key：寫入拒絕（引用寫成 key 解析不到）。
		expect((await refusal(write(engine, [{ op: 'update', id: rule, data: { ...shown, expression: { predicates: { isOpen: { predicate: { state: { lifecycleId: ids['tmp:door'] }, in: ['ajar'] } } } } } }], { [rule]: await revisionOf(engine, 'rule', rule) })))).toEqual([['semantic.lifecycle_ref_unresolved', '/operations/0/data/expression/predicates/isOpen/predicate/in/0']])
		// 寫 ID：狀態不在那台 FSM、Lifecycle 不存在是 B 級。
		const missing = '019a0000-0000-7000-8000-00000000abcd'
		await write(engine, [{ op: 'update', id: rule, data: { ...data, expression: { predicates: { [Object.keys((data.expression as JsonObject).predicates as JsonObject)[0]!]: { key: 'isOpen', predicate: { state: { lifecycleId: ids['tmp:door'] }, in: [missing] } } } } } }], { [rule]: await revisionOf(engine, 'rule', rule) })
		expect(pick(await validate(engine), ['expression.']).map(([level, code]) => [level, code])).toEqual([['error', 'expression.reference_missing']])
	})

	it('example rows read the state from a state column, else from where the eventPath ends (11 §7.3〔推得〕)', async () => {
		const isOpen = { parent: 'tmp:f', statement: '門開著。', expression: { predicates: { isOpen: { title: '門開著', predicate: { state: { lifecycleId: 'tmp:door' }, in: ['opened'] } } } } }
		const scenario = (alias: string, extra: Readonly<Record<string, unknown>>) => ({ op: 'create' as const, kind: 'scenario' as const, alias, data: { title: alias, when: ['刷卡'], then: ['門開了'], demonstrates: ['tmp:s'], ...extra } })
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:s', data: isOpen },
			// 狀態欄：第一列對、第二列錯。
			scenario('tmp:column', { examples: { inputs: [{ lifecycleId: 'tmp:door' }], expects: ['isOpen'], rows: [{ title: '開著', source: 'requirement', values: { door: 'opened' }, expect: { isOpen: true } }, { title: '關著', source: 'requirement', values: { door: 'closed' }, expect: { isOpen: true } }] } }),
			// 沒有狀態欄：用 eventPath 走完的狀態（opened）。預期錯的那一列不符。
			scenario('tmp:path', { eventPath: { lifecycleId: 'tmp:door', events: ['open', 'granted'] }, examples: { inputs: [], expects: ['isOpen'], rows: [{ title: '走到開著', source: 'requirement', values: {}, expect: { isOpen: false } }] } }),
		])
		const found = (await validate(engine)).filter(item => item.code.startsWith('example.'))
		// 預期欄的位置寫存放的欄 ID（Predicate 的 ID）。
		const at = (alias: string) => found.filter(item => item.file === `semantic/scenarios/${ids[alias]}.json`).map(item => [item.code, item.path.replace(/[^/]+$/u, '<column>')])
		expect(at('tmp:column')).toEqual([['example.mismatch', '/examples/rows/1/expect/<column>']])
		expect(at('tmp:path')).toEqual([['example.mismatch', '/examples/rows/0/expect/<column>']])
	})

	it('a condition must not read the state of the Lifecycle its operation triggers (B)', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:c', data: { parent: 'tmp:f', statement: '門關著時才能建立。', anchors: [{ operationId: 'createToken', kind: 'condition', outcome: 'forbidden', predicate: 'doorClosed' }], expression: { predicates: { doorClosed: { predicate: { op: 'all', args: [{ state: { lifecycleId: 'tmp:door' }, in: ['closed'] }] } } } } } },
		])
		expect(pick(await validate(engine), ['anchor.'])).toEqual([['error', 'anchor.operation_reads_triggered_state', `semantic/rules/${ids['tmp:c']}.json`, '/anchors/0/predicate']])
	})
})

describe('dependency graph, Impact and handoff (acceptance 11, 12)', () => {
	it('propagates value changes of nouns through the operation to anchored Rules', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:perm', data: permission() },
			{ op: 'create', kind: 'rule', alias: 'tmp:text', data: { parent: 'tmp:f', statement: '帳號被停用時不能建立。', anchors: [{ operationId: 'createToken', kind: 'condition', outcome: 'forbidden' }] } },
		])
		const index = await indexOf(engine)
		const affected = (sources: readonly string[]) => computeImpact(index, sources, PRODUCT_IMPACT_POLICY).map(item => item.id)
		// 操作改了：錨在它上面的 Rule 受影響（D147）。
		expect(affected([ids['tmp:op']!])).toEqual(expect.arrayContaining([ids['tmp:perm'], ids['tmp:text']]))
		// `changes` 的名詞改了：沿操作遞移到錨在它上面的 Rule（D330），只有文字的 Rule 也算。
		expect(affected([ids['tmp:count']!])).toEqual(expect.arrayContaining([ids['tmp:op'], ids['tmp:text']]))
	})

	it('expands the operation as a definition and lists other Features\' Rules on it as references', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: '別的', summary: '別的 Feature。' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:perm', data: permission() },
			{ op: 'create', kind: 'rule', alias: 'tmp:other', data: { parent: 'tmp:g', statement: '別的 Feature 的條件。', anchors: [{ operationId: 'createToken', kind: 'condition', outcome: 'forbidden' }] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:st', data: { parent: 'tmp:f', statement: '門開著。', expression: { predicates: { isOpen: { predicate: { state: { lifecycleId: 'tmp:door' }, in: ['opened'] } } } } } },
		])
		const index = await indexOf(engine)
		const expansion = expandHandoffScope(index, ids['tmp:f']!)
		expect(expansion.definitions).toEqual(expect.arrayContaining([
			expect.objectContaining({ id: ids['tmp:op'], kind: 'operation' }),
			expect.objectContaining({ id: ids['tmp:caller'], kind: 'noun' }),
			expect.objectContaining({ id: ids['tmp:count'], kind: 'noun' }),
		]))
		// `from` 是持有引用的範圍內節點（18 §2）：展開的操作，以及 `lifecycles[].anchors` 把它列在 open 上的門（操作觸發 open，D463 (4)）。
		expect(expansion.references).toEqual(expect.arrayContaining([expect.objectContaining({ id: ids['tmp:other'], relations: [OPERATION_ANCHOR_RELATION], from: [ids['tmp:door'], ids['tmp:op']].sort() })]))
		expect(expansion.references.map(reference => reference.id)).not.toContain(ids['tmp:op'])
		// 範圍內的 Rule 讀 Lifecycle 狀態：那份 Lifecycle 整份帶進來（比照決策表的 Lifecycle 欄）。
		expect(expansion.lifecycles).toEqual(expect.arrayContaining([expect.objectContaining({ id: ids['tmp:door'], relations: ['expression.state'] })]))
		const pinned = pinHandoff(index, PRODUCT_IMPACT_POLICY, expansion, { gitCommit: '0'.repeat(40) }).resources.map(item => item.ref)
		expect(pinned).toContain(ids['tmp:op'])
		// 展開的操作上的 B 級問題擋 G2（D486 (3)）：整個操作都算。
		expect(expandedDefinitionErrorScope(expansion).get(ids['tmp:op']!)).toBeNull()
	})
})

describe('focused validation equals the whole Workspace (acceptance 13)', () => {
	it('for operations and Rules anchored on them', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:perm', data: permission() },
			{ op: 'create', kind: 'rule', alias: 'tmp:fx', data: effect() },
			{ op: 'create', kind: 'rule', alias: 'tmp:c', data: { parent: 'tmp:f', statement: '門關著時才能建立。', anchors: [{ operationId: 'createToken', kind: 'condition', outcome: 'forbidden', predicate: 'doorClosed' }], expression: { predicates: { doorClosed: { predicate: { state: { lifecycleId: 'tmp:door' }, in: ['closed'] } } } } } },
		])
		// 讓幾個檢查有東西可報：效果多改一個沒列的名詞。
		const fx = ids['tmp:fx']!
		const fxData = await stored(engine, 'rule', fx)
		const effects = (fxData.expression as JsonObject).effects as JsonObject[]
		await write(engine, [{ op: 'update', id: fx, data: { ...fxData, expression: { effects: [{ ...effects[0]!, set: { ...(effects[0]!.set as JsonObject), [ids['tmp:limit']!]: { literal: { type: 'integer', value: '1' } } } }] } } }], { [fx]: await revisionOf(engine, 'rule', fx) })
		const full = await validate(engine)
		expect(full.some(item => item.code === 'effect.change_unlisted')).toBe(true)
		expect(full.some(item => item.code === 'anchor.operation_reads_triggered_state')).toBe(true)
		for (const file of [`semantic/operations/${ids['tmp:op']}.json`, `semantic/rules/${ids['tmp:perm']}.json`, `semantic/rules/${fx}.json`, `semantic/rules/${ids['tmp:c']}.json`]) {
			clearFocusedCache()
			const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
			expect(focused, file).toEqual(full.filter(item => item.file === file))
		}
	})
})

// review（PR #292）之後補的回歸測試。

/** 交接的 G2（readiness）：`blocking` 的種類和診斷碼，以及 `unresolved.danglingLinks` 的診斷碼。 */
async function g2(engine: Parameters<typeof indexOf>[0], scope: string) {
	const context = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope, gitCommit: '0'.repeat(40), threads: async () => [] })
	return { blocking: context.readiness.blocking.map(entry => [entry.kind, entry.finding.code] as const), dangling: context.unresolved.danglingLinks.map(link => link.code) }
}

describe('handoff G2 on operations (D472 (F), D110, 18 §2)', () => {
	it('blocks a Rule in scope anchored on a soft-deleted operation', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'rule', alias: 'tmp:perm', data: permission() }])
		expect((await g2(engine, ids['tmp:f']!)).blocking).toEqual([])
		await softDelete(engine, 'operation', ids['tmp:op']!)
		const found = await g2(engine, ids['tmp:f']!)
		expect(found.blocking).toContainEqual(['danglingLink', 'anchor.operation_deleted'])
		expect(found.dangling).toContain('anchor.operation_deleted')
	})

	it('blocks an expanded operation whose events name a soft-deleted Lifecycle, like creates', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'rule', alias: 'tmp:perm', data: permission() }])
		await write(engine, [{ op: 'delete', id: ids['tmp:door']! }], { [ids['tmp:door']!]: await revisionOf(engine, 'lifecycle', ids['tmp:door']!) })
		const found = await g2(engine, ids['tmp:f']!)
		expect(found.blocking).toContainEqual(['danglingLink', 'operation.event_lifecycle_deleted'])
		expect(found.dangling).toContain('operation.event_lifecycle_deleted')
	})

	it('lists missing operations, outcomes, Lifecycles and events as dangling links', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'rule', alias: 'tmp:perm', data: permission() }])
		const missing = '019a0000-0000-7000-8000-00000000abcd'
		const op = ids['tmp:op']!
		const data = await stored(engine, 'operation', op)
		const outcomes = data.outcomes as JsonObject[]
		// 錨點的結果不在操作裡；操作的事件指到不存在的事件。
		const perm = ids['tmp:perm']!
		const rule = await stored(engine, 'rule', perm)
		await write(engine, [
			{ op: 'update', id: perm, data: { ...rule, anchors: [{ ...(rule.anchors as JsonObject[])[0]!, outcome: missing }] } },
			{ op: 'update', id: op, data: { ...data, outcomes: [{ ...outcomes[0]!, events: [{ lifecycleId: ids['tmp:door'], event: missing }] }, outcomes[1]!, outcomes[2]!] } },
		], { [perm]: await revisionOf(engine, 'rule', perm), [op]: await revisionOf(engine, 'operation', op) })
		expect((await g2(engine, ids['tmp:f']!)).dangling).toEqual(expect.arrayContaining(['anchor.outcome_missing', 'operation.event_missing']))
		// 操作不存在；事件的 Lifecycle 不存在。
		await write(engine, [
			{ op: 'update', id: perm, data: { ...rule, anchors: [{ ...(rule.anchors as JsonObject[])[0]!, operationId: missing, outcome: missing }] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:other', data: { parent: ids['tmp:f'], statement: 'o', anchors: [{ operationId: op, kind: 'condition', outcome: outcomes[1]!.id }] } as never },
			{ op: 'update', id: op, data: { ...data, outcomes: [{ ...outcomes[0]!, events: [{ lifecycleId: missing, event: missing }] }, outcomes[1]!, outcomes[2]!] } },
		], { [perm]: await revisionOf(engine, 'rule', perm), [op]: await revisionOf(engine, 'operation', op) })
		expect((await g2(engine, ids['tmp:f']!)).dangling).toEqual(expect.arrayContaining(['anchor.operation_missing', 'operation.event_lifecycle_missing']))
	})
})

describe('reading the triggered Lifecycle in any form (D463 (2))', () => {
	const doorTable = { op: 'create' as const, kind: 'rule' as const, alias: 'tmp:t', data: { parent: 'tmp:f', statement: '表', decisionTable: { key: 'doorTable', inputs: [{ lifecycleId: 'tmp:door' }], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'r1', when: { door: 'closed' }, then: { ok: true } }, { key: 'r2', then: { ok: false } }] } } }
	const condition = (predicate: unknown) => ({ op: 'create' as const, kind: 'rule' as const, alias: 'tmp:c', data: { parent: 'tmp:f', statement: 'c', anchors: [{ operationId: 'createToken', kind: 'condition', outcome: 'forbidden', predicate: 'via' }], expression: { predicates: { via: { predicate } } } } })

	it('through a decision table output with a Lifecycle column', async () => {
		const { engine, ids } = await workspace([doorTable, condition({ op: 'eq', args: [{ output: 'doorTable.ok' }, { literal: { type: 'boolean', value: true } }] })])
		const file = `semantic/rules/${ids['tmp:c']}.json`
		const full = await validate(engine)
		expect(full.filter(item => item.file === file && item.code.startsWith('anchor.')).map(item => [item.level, item.code, item.path])).toEqual([['error', 'anchor.operation_reads_triggered_state', '/anchors/0/predicate']])
		clearFocusedCache()
		expect(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))).toEqual(full.filter(item => item.file === file))
	})

	it('through a noun computed from a predicate that reads the state', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:s', data: { parent: 'tmp:f', statement: 's', expression: { predicates: { doorIsClosed: { predicate: { state: { lifecycleId: 'tmp:door' }, in: ['closed'] } } } } } },
			{ op: 'create', kind: 'noun', alias: 'tmp:closed', data: noun('closedFlag', { type: 'boolean' }, { definedBy: { predicate: 'doorIsClosed' } }) },
			condition({ op: 'eq', args: [{ noun: 'closedFlag' }, { literal: { type: 'boolean', value: true } }] }),
		])
		const file = `semantic/rules/${ids['tmp:c']}.json`
		const full = await validate(engine)
		expect(full.filter(item => item.file === file && item.code.startsWith('anchor.')).map(item => item.code)).toEqual(['anchor.operation_reads_triggered_state'])
		clearFocusedCache()
		expect(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))).toEqual(full.filter(item => item.file === file))
	})
})

describe('a guard in the middle of an eventPath reads the state at that step (11 §7.3〔推得：D354、D486〕)', () => {
	it('evaluates a guard whose table reads the state through a Predicate at the guarded step, like a Lifecycle column', async () => {
		const guarded = (inputs: unknown, when: unknown) => [
			{ op: 'create' as const, kind: 'rule' as const, alias: 'tmp:s', data: { parent: 'tmp:f', statement: 's', expression: { predicates: { isChecking: { predicate: { state: { lifecycleId: 'tmp:door' }, in: ['checking'] } } } } } },
			{ op: 'create' as const, kind: 'rule' as const, alias: 'tmp:g', data: { parent: 'tmp:f', statement: 'g', anchors: [{ lifecycleId: 'tmp:door', event: 'granted', kind: 'condition' }], decisionTable: { key: 'grantTable', inputs, outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'r1', when, then: { ok: true } }, { key: 'r2', then: { ok: false } }], guards: [{ event: 'granted', output: 'ok', values: [true] }] } } },
			{ op: 'create' as const, kind: 'rule' as const, alias: 'tmp:d', data: { parent: 'tmp:f', statement: 'd', anchors: [{ lifecycleId: 'tmp:door', event: 'denied', kind: 'condition' }] } },
			// 走到 opened：granted 在 checking 時可用；最後一步不在 checking。
			{ op: 'create' as const, kind: 'scenario' as const, alias: 'tmp:sc', data: { title: 'sc', when: ['刷卡'], then: ['門開了'], demonstrates: ['tmp:g'], eventPath: { lifecycleId: 'tmp:door', events: ['open', 'granted'] }, examples: { inputs: [], expects: ['isChecking'], rows: [{ title: 'r', source: 'requirement', values: {}, expect: { isChecking: false } }] } } },
		]
		for (const variant of [guarded([{ lifecycleId: 'tmp:door' }], { door: 'checking' }), guarded(['isChecking'], { isChecking: true })]) {
			const { engine, ids } = await workspace(variant)
			const file = `semantic/scenarios/${ids['tmp:sc']}.json`
			expect((await validate(engine)).filter(item => item.file === file && item.kind === 'knownContradiction').map(item => item.code)).toEqual([])
			clearDerivedIndexCache()
			clearFocusedCache()
			clearNameCache()
		}
	})
})

describe('decision tables whose Predicate column reads a state count as given by the eventPath (D380, like a Lifecycle column)', () => {
	it('checks such a table on a row whose eventPath walks that Lifecycle', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:s', data: { parent: 'tmp:f', statement: 's', expression: { predicates: { isChecking: { predicate: { state: { lifecycleId: 'tmp:door' }, in: ['checking'] } } } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:t', data: { parent: 'tmp:f', statement: 't', decisionTable: { key: 'stateTable', inputs: ['isChecking'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'r1', when: { isChecking: true }, then: { ok: true } }, { key: 'r2', then: { ok: false } }] } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:sc', data: { title: 'sc', when: ['刷卡'], then: ['檢查中'], demonstrates: ['tmp:s'], eventPath: { lifecycleId: 'tmp:door', events: ['open'] }, examples: { inputs: [], expects: ['isChecking'], rows: [{ title: 'r', source: 'requirement', values: {}, expect: { isChecking: true } }] } } },
		])
		const index = await indexOf(engine)
		const results = await exampleRowResults(index.resources.find(item => item.id === ids['tmp:sc'])!.data, false, indexExamplesContext(index))
		expect('rows' in results ? results.rows.map(row => row.tables) : results).toEqual([[{ table: 'stateTable', status: 'consistent' }]])
	})
})

describe('trying out a Predicate that reads a state (evaluate_expressions)', () => {
	it('takes the state in states keyed like a Lifecycle column, and names the Lifecycle when it is missing', async () => {
		const { engine } = await workspace([{ op: 'create', kind: 'rule', alias: 'tmp:s', data: { parent: 'tmp:f', statement: 's', expression: { predicates: { isOpen: { predicate: { state: { lifecycleId: 'tmp:door' }, in: ['opened'] } } } } } }])
		const index = await indexOf(engine)
		const value = async (states: Record<string, string>) => (await evaluateInIndex(index, { definitions: ['isOpen'], inputs: {}, states })).results[0]
		expect(await value({ door: 'opened' })).toMatchObject({ name: 'isOpen', status: 'value', value: true })
		expect(await value({ DOOR: 'closed' })).toMatchObject({ status: 'value', value: false })
		const missing = await evaluateInIndex(index, { definitions: ['isOpen'], inputs: {} })
		expect(missing.diagnostics).toEqual([expect.objectContaining({ code: 'expression.input_missing', path: '/states/door' })])
		expect(JSON.stringify(missing.diagnostics)).not.toContain('lifecycleState')
		expect(missing.diagnostics[0]!.message).toContain('door')
	})

	it('refuses a key that names two Lifecycles of the same name, or a state two keys name, like a decision table (decision_table.input_ambiguous)', async () => {
		const door2 = keyViewOf({ subject: { title: '門二', summary: '第二扇門' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } } as never)
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door2', data: door2 },
			{ op: 'create', kind: 'rule', alias: 'tmp:s', data: { parent: 'tmp:f', statement: 's', expression: { predicates: { both: { predicate: { op: 'all', args: [{ state: { lifecycleId: 'tmp:door' }, in: ['opened'] }, { state: { lifecycleId: 'tmp:door2' }, in: ['closed'] }] } }, firstOpen: { predicate: { state: { lifecycleId: 'tmp:door' }, in: ['opened'] } } } } } },
		])
		const [first, second] = [ids['tmp:door']!, ids['tmp:door2']!]
		const index = await indexOf(engine)
		const run = (states?: Record<string, string>, definitions = ['both']) => evaluateInIndex(index, { definitions, inputs: {}, ...(states ? { states } : {}) })
		// 顯示名稱 door 對到兩份 Lifecycle：拒絕，不同時填給兩個。
		const shared = await run({ door: 'opened' })
		expect(shared.results).toEqual([])
		expect(shared.diagnostics).toEqual([expect.objectContaining({ code: 'expression.input_ambiguous', path: '/states/door' })])
		expect(shared.diagnostics[0]!.message).toContain(first)
		expect(shared.diagnostics[0]!.message).toContain(second)
		// 同一份 Lifecycle 被 ID 和顯示名稱的 key 同時指到（只讀一份，顯示名稱沒有重複）：拒絕，不取排在前面的。
		expect((await run({ [first]: 'opened', DOOR: 'closed' }, ['firstOpen'])).diagnostics.map(item => [item.code, item.path])).toEqual([['expression.input_ambiguous', '/states/DOOR']])
		expect((await run({ DOOR: 'opened' }, ['firstOpen'])).results).toEqual([expect.objectContaining({ name: 'firstOpen', value: true })])
		// 用 Lifecycle ID 分開。
		expect((await run({ [first]: 'opened', [second]: 'closed' })).results).toEqual([expect.objectContaining({ name: 'both', status: 'value', value: true })])
		// 缺值：兩筆的位置和訊息分得出是哪一份 Lifecycle，並指出用 Lifecycle ID 給值。
		const missing = (await run()).diagnostics
		expect(missing.map(item => [item.code, item.path]).sort()).toEqual([['expression.input_missing', `/states/${first}`], ['expression.input_missing', `/states/${second}`]].sort())
		for (const item of missing) expect(item.message).toMatch(new RegExp(`keyed by (${first}|${second})`, 'u'))
	})
})
