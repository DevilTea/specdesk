import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { buildDerivedIndex, clearDerivedIndexCache, type DerivedIndex, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { validateMergeResult } from '../src/platform/derived-index/merge-check'
import { clearSnapshotDigestCache, engineSnapshot, gitTreeSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge, validateDerivedIndex } from '../src/platform/derived-index/validate'
import { withGitSession } from '../src/platform/git/isolated-git'
import { computeImpact } from '../src/platform/impact/impact'
import { semanticDiff } from '../src/platform/impact/semantic-diff'
import { ANCHOR_KINDS, anchorsOnLifecycle, isDerivableAnchor, lifecycleAnchorTable, MAX_ANCHORS, validateAnchorsField, validateGuardAnchors, type Anchor } from '../src/platform/semantic/anchors'
import { applySemanticBatch, SemanticBatchError } from '../src/platform/semantic/batch'
import { createSemanticNode, deleteSemanticNode, readSemanticNode, updateSemanticNode, type SemanticInput } from '../src/platform/semantic/nodes'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { semanticBatchSchema } from '../src/server/semantic-http'
import { commitAll, git } from './support/git'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { makeStorageProject } from './support/storage-project'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（P1-18，docs/plan/phase-1.md）：「不允許的種類 × 目標在寫入時拒絕；Lifecycle 存在但事件名稱不存在時算『目標不存在』，擋
// merge；刪掉還被引用的名稱時寫入成功、merge 被擋；改 Lifecycle 時錨定它的 Rule 出現在 Impact 裡」。其他行為照 RFC：
// - 11 §7.3：`anchors[]` 是 `{ lifecycleId, event, kind }` 或 `{ lifecycleId, state, kind }`；`event` 只能是公開事件；`state` 在合成裡是
//   `<member 路徑>=<state>`（D256）；種類和目標的表；一條 Rule 可以錨定多個事件；每個條件事件都要有 condition Rule，沒有是診斷。
// - 11 §2：資源本身看得出來的錯誤寫入時拒絕；Lifecycle 的名稱不存在是 D110，不在寫入時拒絕。
// - 21 §2、§4（D110、D257）：兩層解析；Lifecycle 存在、名稱不存在算「目標不存在」（擋 merge），Lifecycle 已軟刪除算「已軟刪除」（只警告，
//   11 §7.4：裡面的名稱不存在也只算這個）；已軟刪除的來源只警告；結構性引用的目標種類不對擋 merge。
// - 21 §5（D147、D243）：改了 Lifecycle，錨定它的 Rule、Clause 受影響，只改外殼的用語也算。
// - 11 §8（D232、D235）：condition Rule 的錨點指向條件事件，決策表另外寫 `guards[]`。
// - D241：條件事件沒有 condition Rule 是建議性診斷。24 §1：批次寫入的 `anchors[].lifecycleId` 可以寫暫時代號。
// 兩種資料庫、變更集裡的寫入回應在 platform-projects-semantic.test.ts。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearSnapshotDigestCache()
	clearFocusedCache()
})

async function setup() {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
	return { engine, repo: project.repo, root: join(project.repo, '.specdesk') }
}

function indexOf(engine: FileNativePersistence): Promise<DerivedIndex> {
	return engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))
}

async function validate(engine: FileNativePersistence): Promise<readonly ValidationDiagnostic[]> {
	return withoutLifecycleChecks(await validateDerivedIndex(await indexOf(engine)))
}

const pick = (list: readonly ValidationDiagnostic[]) => list.map(item => [item.level, item.code, item.file, item.path])

function commit(repo: string, message: string): string {
	commitAll(repo, message)
	return git(repo, 'rev-parse', 'HEAD').trim()
}

async function refusal<T extends Error>(promise: Promise<unknown>, type: new (...args: never[]) => T): Promise<T> {
	try {
		await promise
	}
	catch (error) {
		if (error instanceof type) return error
		throw error
	}
	throw new Error('expected a refusal')
}

const codes = (diagnostics: readonly { code: string; path: string }[]) => diagnostics.map(item => [item.code, item.path])

type Model = Record<string, unknown>

/** 門：closed —open→ checking；checking —granted→ opened、—denied→ closed（兩個條件事件）；opened —close→ closed。 */
function doorModel(): Model {
	return { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'checking' } }, checking: { on: { granted: 'opened', denied: 'closed' } }, opened: { on: { close: 'closed' } } } }
}
const CONDITIONS = { granted: { condition: true }, denied: { condition: true } } as const
const lifecycle = (model: Model = doorModel(), events: Record<string, unknown> = CONDITIONS, title = '門') => ({ subject: { title, summary: '刷卡開門' }, model, events })

/** 兩層巢狀的合成（D256，和 event-paths.test.ts 相同）：`top`（切換）、`outer.inner`（門閂）；`flip` 是 member 內部的事件。 */
function nestedModel(): Model {
	return {
		kind: 'composition',
		id: 'nested',
		defs: {
			toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } },
			gate: { kind: 'fsm', id: 'gate', initial: 'shut', states: { shut: { on: { knock: 'open' } }, open: { on: { knock: 'shut' } } } },
			mid: { kind: 'composition', id: 'mid', members: { inner: 'gate' }, events: { knock: [{ member: 'inner', event: 'knock' }] } },
		},
		members: { top: 'toggle', outer: 'mid' },
		events: { switch: [{ member: 'top', event: 'flip' }], knock: [{ member: 'outer', event: 'knock' }] },
	}
}

const LIFECYCLE = '019a0000-0000-7000-8000-000000000001'

async function createLifecycle(engine: FileNativePersistence, data: ReturnType<typeof lifecycle> = lifecycle()): Promise<string> {
	const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data }] })
	return created.aliases['tmp:l']!
}

async function updateLifecycle(engine: FileNativePersistence, id: string, data: ReturnType<typeof lifecycle>): Promise<void> {
	const stored = (await engine.collection('lifecycle').read(id))!
	await applySemanticBatch(engine, { operations: [{ op: 'update', id, data }], expectedRevisions: { [id]: stored.revision } })
}

/** 一個 Feature 的 Rule 改寫錨點（其他 Rule 照舊）。 */
async function setAnchors(engine: FileNativePersistence, featureId: string, ruleId: string, anchors: readonly Anchor[] | undefined): Promise<void> {
	const stored = (await readSemanticNode(engine, 'feature', featureId))!
	const rules = stored.data.rules.map((rule) => {
		if (rule.id !== ruleId) return rule
		const { anchors: _old, ...rest } = rule
		void _old
		return anchors === undefined ? rest : { ...rest, anchors }
	})
	const result = await updateSemanticNode(engine, 'feature', { id: featureId, expectedRevision: stored.revision, data: { ...stored.data, rules } })
	expect(result.ok).toBe(true)
}

const anchor = (lifecycleId: string, kind: Anchor['kind'], target: Readonly<{ event: string } | { state: string }>): Anchor => ({ lifecycleId, kind, ...target }) as Anchor

describe('the anchors format and write-time refusals (11 §2, §7.3)', () => {
	it('allows exactly the kind × target combinations of 11 §7.3 and refuses the others', () => {
		const allowed: string[] = []
		for (const kind of ANCHOR_KINDS) {
			for (const target of [{ event: 'granted' }, { state: 'opened' }]) {
				const found = validateAnchorsField({ anchors: [{ lifecycleId: LIFECYCLE, kind, ...target }] })
				if (found.length === 0) allowed.push(`${kind}×${Object.keys(target)[0]}`)
				else expect(codes(found)).toEqual([['semantic.anchor_kind_target', '/anchors/0/state']])
			}
		}
		expect(allowed).toEqual(['condition×event', 'data×event', 'permission×event', 'invariant×event', 'invariant×state'])
	})

	it('refuses format errors the Rule shows by itself, and only those', () => {
		const ok = { lifecycleId: LIFECYCLE, kind: 'invariant', state: 'outer.inner=open' }
		const check = (anchors: unknown) => codes(validateAnchorsField({ anchors }))
		expect(validateAnchorsField({})).toEqual([])
		expect(check([ok, { lifecycleId: LIFECYCLE, kind: 'condition', event: 'granted' }, { lifecycleId: LIFECYCLE, kind: 'invariant', state: 'opened' }])).toEqual([])
		expect(check('granted')).toEqual([['semantic.invalid_value', '/anchors']])
		// 有寫就至少一個錨點。
		expect(check([])).toEqual([['semantic.required', '/anchors']])
		expect(check(Array.from({ length: MAX_ANCHORS + 1 }, () => ok))).toEqual([['semantic.too_many_anchors', '/anchors']])
		expect(check(['granted'])).toEqual([['semantic.invalid_value', '/anchors/0']])
		expect(check([{ ...ok, title: '門' }])).toEqual([['semantic.unknown_field', '/anchors/0/title']])
		expect(check([{ kind: 'invariant', state: 'opened' }])).toEqual([['semantic.required', '/anchors/0/lifecycleId']])
		expect(check([{ ...ok, lifecycleId: 'tmp:door' }])).toEqual([['semantic.invalid_id', '/anchors/0/lifecycleId']])
		expect(check([{ lifecycleId: LIFECYCLE, state: 'opened' }])).toEqual([['semantic.required', '/anchors/0/kind']])
		expect(check([{ ...ok, kind: 'guard' }])).toEqual([['semantic.invalid_value', '/anchors/0/kind']])
		// 一筆錨點只有一個目標。
		expect(check([{ ...ok, event: 'granted' }])).toEqual([['semantic.invalid_value', '/anchors/0/state']])
		expect(check([{ lifecycleId: LIFECYCLE, kind: 'invariant' }])).toEqual([['semantic.required', '/anchors/0']])
		// 名稱的寫法：不是 camelCase 的名稱在任何模型裡都不可能存在（11 §7.2）；超過深度上限的 member 路徑也是。
		const names = [
			{ event: 'allow_push' }, { event: 'Granted' }, { event: 3 }, { state: 'Opened' }, { state: 'outer.Inner=open' }, { state: 'outer..inner=open' },
			{ state: '=open' }, { state: 'outer=' }, { state: 'a=b=c' }, { state: 7 }, { state: `${Array.from({ length: 129 }, () => 'm').join('.')}=s` },
		]
		for (const target of names) expect(check([{ lifecycleId: LIFECYCLE, kind: 'invariant', ...target }]), JSON.stringify(target)).toEqual([['semantic.invalid_value', `/anchors/0/${Object.keys(target)[0]}`]])
		expect(check([{ ...ok, state: `${Array.from({ length: 128 }, () => 'm').join('.')}=s` }])).toEqual([])
		// 重複的錨點（Lifecycle、目標、種類都相同）拒絕；同一個目標不同種類、不同目標種類同名不算重複。
		const other = '019a0000-0000-7000-8000-000000000002'
		expect(check([ok, { ...ok }])).toEqual([['semantic.duplicate_anchor', '/anchors/1']])
		expect(check([
			{ lifecycleId: LIFECYCLE, kind: 'permission', event: 'open' }, { lifecycleId: LIFECYCLE, kind: 'invariant', event: 'open' },
			{ lifecycleId: LIFECYCLE, kind: 'invariant', state: 'open' }, { lifecycleId: other, kind: 'permission', event: 'open' },
		])).toEqual([])
	})

	it('refuses a disallowed combination when a Rule or Clause is written, and does not refuse a missing Lifecycle or name (acceptance; D110)', async () => {
		const { engine } = await setup()
		const refused = await refusal(createSemanticNode(engine, 'feature', { title: '門', summary: '門的規則', rules: [{ statement: '刷卡成功才開門' }, { statement: '關著時沒有人能通過', anchors: [anchor(LIFECYCLE, 'condition', { state: 'closed' })] }] }), SemanticValidationError)
		expect(codes(refused.diagnostics)).toEqual([['semantic.anchor_kind_target', '/rules/1/anchors/0/state']])
		const feature = await createSemanticNode(engine, 'feature', { title: '門', summary: '門的規則', rules: [{ statement: '刷卡成功才開門' }] })
		const clause = await refusal(createSemanticNode(engine, 'contract', { title: 'CLI', summary: 'door CLI', constrains: [feature.id], clauses: [{ statement: 'CLI 回報門的狀態', anchors: [anchor(LIFECYCLE, 'permission', { state: 'opened' })] }] }), SemanticValidationError)
		expect(codes(clause.diagnostics)).toEqual([['semantic.anchor_kind_target', '/clauses/0/anchors/0/state']])
		// 單一 Rule 的批次操作也一樣（`create` rule、`update` rule）。
		const ruleId = feature.data.rules[0]!.id
		const batch = await refusal(applySemanticBatch(engine, { operations: [{ op: 'update', id: ruleId, owner: feature.id, data: { statement: '刷卡成功才開門', anchors: [anchor(LIFECYCLE, 'data', { state: 'opened' })] } }] }), SemanticBatchError)
		expect(codes(batch.diagnostics)).toEqual([['semantic.anchor_kind_target', '/operations/0/data/anchors/0/state']])
		// 不存在的 Lifecycle、不存在的名稱：寫得進去，由 validate 回報（D110）。
		const created = await createSemanticNode(engine, 'contract', { title: 'CLI', summary: 'door CLI', constrains: [feature.id], clauses: [{ statement: 'CLI 回報門的狀態', anchors: [anchor(LIFECYCLE, 'invariant', { state: 'nowhere' }), anchor(LIFECYCLE, 'data', { event: 'teleport' })] }] })
		expect((await readSemanticNode(engine, 'contract', created.id))!.data.clauses[0]!.anchors).toEqual([anchor(LIFECYCLE, 'invariant', { state: 'nowhere' }), anchor(LIFECYCLE, 'data', { event: 'teleport' })])
		expect(pick(await validate(engine))).toEqual([
			['error', 'anchor.lifecycle_missing', `semantic/contracts/${created.id}.json`, '/clauses/0/anchors/0/lifecycleId'],
			['error', 'anchor.lifecycle_missing', `semantic/contracts/${created.id}.json`, '/clauses/0/anchors/1/lifecycleId'],
		])
	})

	it('resolves tmp: aliases in anchors[].lifecycleId within the batch, even before the Lifecycle is created (24 §1)', async () => {
		const { engine } = await setup()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: '門的規則', rules: [{ statement: '刷卡的結果決定開不開門', alias: 'tmp:r', anchors: [{ lifecycleId: 'tmp:door', event: 'granted', kind: 'condition' }, { lifecycleId: 'tmp:door', event: 'denied', kind: 'condition' }] }] } },
			{ op: 'create', kind: 'contract', alias: 'tmp:c', data: { title: 'CLI', summary: 'door CLI', constrains: ['tmp:f'], clauses: [{ statement: 'CLI 只在開著時回報可通過', alias: 'tmp:k', anchors: [{ lifecycleId: 'tmp:door', state: 'opened', kind: 'invariant' }] }] } },
			{ op: 'create', kind: 'rule', owner: 'tmp:f', alias: 'tmp:r2', data: { statement: '只有住戶能開門', anchors: [{ lifecycleId: 'tmp:door', event: 'open', kind: 'permission' }] } },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: lifecycle() },
		] })
		const doorId = written.aliases['tmp:door']!
		const feature = (await readSemanticNode(engine, 'feature', written.aliases['tmp:f']!))!
		expect(feature.data.rules.map(rule => rule.anchors)).toEqual([
			[anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' })],
			[anchor(doorId, 'permission', { event: 'open' })],
		])
		expect((await readSemanticNode(engine, 'contract', written.aliases['tmp:c']!))!.data.clauses[0]!.anchors).toEqual([anchor(doorId, 'invariant', { state: 'opened' })])
		expect(await validate(engine)).toEqual([])
		const undefinedAlias = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'feature', data: { title: 'F', summary: 's', rules: [{ statement: 'r', anchors: [{ lifecycleId: 'tmp:nowhere', event: 'open', kind: 'data' }] }] } }] }), SemanticBatchError)
		expect(codes(undefinedAlias.diagnostics)).toEqual([['semantic.alias_undefined', '/operations/0/data/rules/0/anchors/0/lifecycleId']])
		// MCP 的輸入格式接受 anchors（data 是內容本身）。
		expect(semanticBatchSchema.safeParse({ operations: [{ op: 'create', kind: 'rule', owner: 'tmp:f', data: { statement: 'r', anchors: [{ lifecycleId: 'tmp:door', event: 'open', kind: 'data' }] } }] }).success).toBe(true)
	})

	it('requires a guard event to be the event of one of the Rule\'s condition anchors (11 §8; refused at write)', async () => {
		const table = (event: string) => ({
			conditions: [{ name: 'card', domain: ['valid', 'expired'] }],
			outputs: [{ name: 'result', domain: ['granted', 'denied'] }],
			hitPolicy: 'first' as const,
			rules: [{ id: 'ok', when: { card: 'valid' }, then: { result: 'granted' } }, { id: 'no', then: { result: 'denied' } }],
			guards: [{ event, output: 'result', values: ['granted'] }],
		})
		expect(validateGuardAnchors({ decisionTable: table('granted'), anchors: [anchor(LIFECYCLE, 'condition', { event: 'granted' })] })).toEqual([])
		expect(validateGuardAnchors({ decisionTable: { ...table('granted'), guards: undefined } })).toEqual([])
		expect(codes(validateGuardAnchors({ decisionTable: table('granted') }))).toEqual([['semantic.decision_table_guard_unanchored', '/decisionTable/guards/0/event']])
		// data 錨點不算：guard 產生的是條件事件，要錨定成 condition。
		expect(codes(validateGuardAnchors({ decisionTable: table('granted'), anchors: [anchor(LIFECYCLE, 'data', { event: 'granted' })] }))).toEqual([['semantic.decision_table_guard_unanchored', '/decisionTable/guards/0/event']])
		expect(codes(validateGuardAnchors({ decisionTable: table('denied'), anchors: [anchor(LIFECYCLE, 'condition', { event: 'granted' })] }))).toEqual([['semantic.decision_table_guard_unanchored', '/decisionTable/guards/0/event']])
		// 同一個事件名稱錨定在兩個 Lifecycle 上：guard 分不出指的是哪一個，拒絕（11 §8〔推得〕）。別的事件同名不影響。
		const other = '019a0000-0000-7000-8000-000000000002'
		const ambiguous = validateGuardAnchors({ decisionTable: table('granted'), anchors: [anchor(LIFECYCLE, 'condition', { event: 'granted' }), anchor(other, 'condition', { event: 'granted' })] })
		expect(codes(ambiguous)).toEqual([['semantic.decision_table_guard_ambiguous', '/decisionTable/guards/0/event']])
		expect(ambiguous[0]!.message).toContain(other)
		expect(validateGuardAnchors({ decisionTable: table('granted'), anchors: [anchor(LIFECYCLE, 'condition', { event: 'granted' }), anchor(other, 'condition', { event: 'denied' }), anchor(other, 'data', { event: 'granted' })] })).toEqual([])

		const { engine } = await setup()
		const refused = await refusal(createSemanticNode(engine, 'feature', { title: '門', summary: '門的規則', rules: [{ statement: '有效的卡才開門', decisionTable: table('granted') }] }), SemanticValidationError)
		expect(codes(refused.diagnostics)).toEqual([['semantic.decision_table_guard_unanchored', '/rules/0/decisionTable/guards/0/event']])
		const feature = await createSemanticNode(engine, 'feature', { title: '門', summary: '門的規則', rules: [{ statement: '有效的卡才開門', decisionTable: table('granted'), anchors: [anchor(LIFECYCLE, 'condition', { event: 'granted' })] }] })
		const clause = await refusal(createSemanticNode(engine, 'contract', { title: 'CLI', summary: 'door CLI', constrains: [feature.id], clauses: [{ statement: 'CLI 用卡片狀態決定', decisionTable: table('granted'), anchors: [anchor(LIFECYCLE, 'invariant', { event: 'granted' })] }] }), SemanticValidationError)
		expect(codes(clause.diagnostics)).toEqual([['semantic.decision_table_guard_unanchored', '/clauses/0/decisionTable/guards/0/event']])
		const twoLifecycles = await refusal(createSemanticNode(engine, 'feature', { title: '門', summary: '門的規則', rules: [{ statement: '有效的卡才開門', decisionTable: table('granted'), anchors: [anchor(LIFECYCLE, 'condition', { event: 'granted' }), anchor(other, 'condition', { event: 'granted' })] }] }), SemanticValidationError)
		expect(codes(twoLifecycles.diagnostics)).toEqual([['semantic.decision_table_guard_ambiguous', '/rules/0/decisionTable/guards/0/event']])
	})
})

describe('two-level resolution of anchors (21 §2, §4, D110, D257)', () => {
	it('blocks the merge when the Lifecycle exists but the event does not, and lets a model change delete a referenced name with the write succeeding and the merge blocked (acceptance)', async () => {
		const { engine, repo } = await setup()
		const doorId = await createLifecycle(engine)
		const feature = await createSemanticNode(engine, 'feature', { title: '門', summary: '門的規則', rules: [
			{ statement: '刷卡的結果決定開不開門', anchors: [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' })] },
			{ statement: '只有住戶能關門；開著時一定亮綠燈', anchors: [anchor(doorId, 'permission', { event: 'close' }), anchor(doorId, 'invariant', { state: 'opened' })] },
		] })
		const [r0, r1] = feature.data.rules.map(rule => rule.id) as [string, string]
		const file = `semantic/features/${feature.id}.json`
		expect(await validate(engine)).toEqual([])
		const base = commit(repo, 'anchored')

		// 事件名稱不存在：寫得進去（D110），validate 報「目標不存在」，擋 merge。
		await setAnchors(engine, feature.id, r1, [anchor(doorId, 'permission', { event: 'slam' }), anchor(doorId, 'invariant', { state: 'opened' })])
		const missing = await validate(engine)
		expect(pick(missing)).toEqual([['error', 'anchor.event_missing', file, '/rules/1/anchors/0/event']])
		expect(missing[0]).toMatchObject({ node: r1, target: doorId, message: expect.stringContaining('slam') })
		expect(pick(blocksMerge(missing))).toEqual(pick(missing))
		const named = commit(repo, 'a missing event')
		const merge = await withGitSession({ kind: 'none' }, session => validateMergeResult(session, repo, { result: named, base, workspacePath: '.specdesk', config: PRODUCT_WORKSPACE_INDEX }))
		expect(pick(blocksMerge(merge))).toEqual([['error', 'anchor.event_missing', file, '/rules/1/anchors/0/event']])

		// 刪掉還被引用的名稱：改模型拿掉 close（opened 變成終點）和 checking 的 denied（外殼一起改）。寫入成功、merge 被擋。
		await setAnchors(engine, feature.id, r1, [anchor(doorId, 'permission', { event: 'close' }), anchor(doorId, 'invariant', { state: 'opened' })])
		expect(await validate(engine)).toEqual([])
		const smaller = { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'checking' } }, checking: { on: { granted: 'opened' } }, opened: { type: 'final' } } }
		await updateLifecycle(engine, doorId, lifecycle(smaller, { granted: { condition: true } }))
		const deleted = await validate(engine)
		expect(pick(deleted)).toEqual([
			['error', 'anchor.event_missing', file, '/rules/0/anchors/1/event'],
			['error', 'anchor.event_missing', file, '/rules/1/anchors/0/event'],
		])
		expect(deleted.map(item => item.node)).toEqual([r0, r1])
		const result = commit(repo, 'drop close and denied')
		const blocked = await withGitSession({ kind: 'none' }, session => validateMergeResult(session, repo, { result, base, workspacePath: '.specdesk', config: PRODUCT_WORKSPACE_INDEX }))
		expect(pick(blocksMerge(blocked))).toEqual(pick(deleted))
	})

	it('resolves state anchors on a single FSM and on nested compositions with member paths; member events cannot be anchored (11 §7.3, D256)', async () => {
		const { engine } = await setup()
		const doorId = await createLifecycle(engine)
		const nestedId = await createLifecycle(engine, lifecycle(nestedModel(), {}, '巢狀'))
		const feature = await createSemanticNode(engine, 'feature', { title: '門', summary: '門的規則', rules: [{ statement: '狀態上的規則', anchors: [
			anchor(doorId, 'invariant', { state: 'opened' }),
			anchor(doorId, 'invariant', { state: 'door=opened' }),
			anchor(nestedId, 'invariant', { state: 'outer.inner=open' }),
			anchor(nestedId, 'invariant', { state: 'top=on' }),
			anchor(nestedId, 'invariant', { state: 'outer=open' }),
			anchor(nestedId, 'invariant', { state: 'top=nowhere' }),
			anchor(nestedId, 'invariant', { state: 'ghost=on' }),
			anchor(nestedId, 'invariant', { state: 'on' }),
			anchor(nestedId, 'data', { event: 'knock' }),
			anchor(nestedId, 'data', { event: 'flip' }),
		] }] })
		const file = `semantic/features/${feature.id}.json`
		// 門的條件事件沒有 condition Rule 的建議性診斷在 Lifecycle 檔案上，這裡只看 Feature。
		const found = (await validate(engine)).filter(item => item.file === file)
		expect(pick(found)).toEqual([
			['error', 'anchor.state_missing', file, '/rules/0/anchors/1/state'],
			['error', 'anchor.state_missing', file, '/rules/0/anchors/4/state'],
			['error', 'anchor.state_missing', file, '/rules/0/anchors/5/state'],
			['error', 'anchor.state_missing', file, '/rules/0/anchors/6/state'],
			['error', 'anchor.state_missing', file, '/rules/0/anchors/7/state'],
			['error', 'anchor.event_missing', file, '/rules/0/anchors/9/event'],
		])
		const message = (index: number) => found.find(item => item.path === `/rules/0/anchors/${index}/${index === 9 ? 'event' : 'state'}`)!.message
		expect(message(1)).toContain('single FSM')
		expect(message(4)).toContain('is a composition')
		expect(message(5)).toContain('not a state of the member top')
		expect(message(6)).toContain('ghost is not a member path')
		expect(message(7)).toContain('<member path>=<state>')
		expect(message(9)).toContain('member events cannot be anchored')
	})

	it('reports a condition anchor on an event that is not a condition event as an error that blocks merge (11 §7.3, 21 §4)', async () => {
		const { engine } = await setup()
		const doorId = await createLifecycle(engine)
		const feature = await createSemanticNode(engine, 'feature', { title: '門', summary: '門的規則', rules: [{ statement: '刷卡的結果', anchors: [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' }), anchor(doorId, 'condition', { event: 'open' })] }] })
		const found = await validate(engine)
		expect(pick(found)).toEqual([['error', 'anchor.not_condition_event', `semantic/features/${feature.id}.json`, '/rules/0/anchors/2/event']])
		expect(blocksMerge(found)).toHaveLength(1)
		// 外殼把 open 標成條件事件之後就通過（同時它也要有 condition Rule，這條就是）。
		await updateLifecycle(engine, doorId, lifecycle(doorModel(), { ...CONDITIONS, open: { condition: true } }))
		expect(await validate(engine)).toEqual([])
	})

	it('only warns about a deleted Lifecycle, including the names it lacks, and treats an unreadable one as missing (D110, 11 §7.4)', async () => {
		const { engine, root } = await setup()
		const doorId = await createLifecycle(engine)
		const feature = await createSemanticNode(engine, 'feature', { title: '門', summary: '門的規則', rules: [{ statement: '刷卡的結果', anchors: [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' }), anchor(doorId, 'invariant', { state: 'ajar' }), anchor(doorId, 'condition', { event: 'open' })] }] })
		const file = `semantic/features/${feature.id}.json`
		expect(pick(await validate(engine))).toEqual([
			['error', 'anchor.state_missing', file, '/rules/0/anchors/2/state'],
			['error', 'anchor.not_condition_event', file, '/rules/0/anchors/3/event'],
		])
		const stored = (await engine.collection('lifecycle').read(doorId))!
		expect((await engine.collection('lifecycle').delete({ id: doorId, expectedRevision: stored.revision })).ok).toBe(true)
		const deleted = await validate(engine)
		expect(pick(deleted)).toEqual([0, 1, 2, 3].map(index => ['warning', 'anchor.lifecycle_deleted', file, `/rules/0/anchors/${index}/lifecycleId`]))
		expect(blocksMerge(deleted)).toEqual([])
		expect(deleted[2]!.message).toContain('has no state ajar')
		expect(deleted[3]!.message).toContain('open is not a condition event')
		// 讀不懂的 Lifecycle 檔案算不存在（D110），它自己另有 error。
		await writeFile(join(root, 'semantic', 'lifecycles', `${doorId}.json`), '{ not json')
		clearDerivedIndexCache()
		expect(pick((await validate(engine)).filter(item => item.file === file))).toEqual([0, 1, 2, 3].map(index => ['error', 'anchor.lifecycle_missing', file, `/rules/0/anchors/${index}/lifecycleId`]))
	})

	it('only warns about the anchors of a deleted Rule, or of a Rule in a deleted Feature, and blocks again once restored (D257)', async () => {
		const { engine } = await setup()
		const feature = await createSemanticNode(engine, 'feature', { title: '門', summary: '門的規則', rules: [{ statement: '刷卡', anchors: [anchor(LIFECYCLE, 'data', { event: 'open' })] }, { statement: '其他' }] })
		const ruleId = feature.data.rules[0]!.id
		const file = `semantic/features/${feature.id}.json`
		expect(pick(await validate(engine))).toEqual([['error', 'anchor.lifecycle_missing', file, '/rules/0/anchors/0/lifecycleId']])
		const stored = (await readSemanticNode(engine, 'feature', feature.id))!
		expect((await updateSemanticNode(engine, 'feature', { id: feature.id, expectedRevision: stored.revision, data: { ...stored.data, rules: [{ id: ruleId, deleted: true }, stored.data.rules[1]!] } })).ok).toBe(true)
		// 已刪除的節點排在最後（D252）。
		expect(pick(await validate(engine))).toEqual([['warning', 'anchor.lifecycle_missing', file, '/rules/1/anchors/0/lifecycleId']])
		const deletedRule = (await readSemanticNode(engine, 'feature', feature.id, { includeDeletedNodes: true }))!
		const restored = deletedRule.data.rules.map(rule => rule.id === ruleId ? { id: ruleId, statement: '刷卡', anchors: [anchor(LIFECYCLE, 'data', { event: 'open' })] } : rule)
		expect((await updateSemanticNode(engine, 'feature', { id: feature.id, expectedRevision: deletedRule.revision, data: { ...deletedRule.data, rules: restored } })).ok).toBe(true)
		expect(pick(await validate(engine))).toEqual([['error', 'anchor.lifecycle_missing', file, '/rules/1/anchors/0/lifecycleId']])
		const current = (await readSemanticNode(engine, 'feature', feature.id))!
		expect((await deleteSemanticNode(engine, 'feature', { id: feature.id, expectedRevision: current.revision })).ok).toBe(true)
		expect(pick(await validate(engine))).toEqual([['warning', 'anchor.lifecycle_missing', file, '/rules/1/anchors/0/lifecycleId']])
	})

	it('indexes anchors as structural references whose two-level resolution is the contributor\'s (21 §2)', async () => {
		const { engine } = await setup()
		const doorId = await createLifecycle(engine)
		const feature = await createSemanticNode(engine, 'feature', { title: '門', summary: '門的規則', rules: [{ statement: '刷卡的結果', anchors: [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' })] }] })
		const contract = await createSemanticNode(engine, 'contract', { title: 'CLI', summary: 'door CLI', constrains: [feature.id], clauses: [{ statement: 'CLI 回報', anchors: [anchor(doorId, 'invariant', { state: 'opened' })] }] })
		// 依檔案（semantic/contracts 在 semantic/features 之前）、位置排序。
		const references = (await indexOf(engine)).referencesTo(doorId).map(item => [item.relation, item.category, item.source.id, item.path, item.resolvedBy])
		expect(references).toEqual([
			['anchors.lifecycle', 'structural', contract.data.clauses[0]!.id, '/clauses/0/anchors/0/lifecycleId', 'contributor'],
			['anchors.lifecycle', 'structural', feature.data.rules[0]!.id, '/rules/0/anchors/0/lifecycleId', 'contributor'],
			['anchors.lifecycle', 'structural', feature.data.rules[0]!.id, '/rules/0/anchors/1/lifecycleId', 'contributor'],
		])
		// 兩層解析由 contributor 做：沒有另外的 validation.target_missing。
		expect(await validate(engine)).toEqual([])
	})
})

describe('condition events without a condition Rule (11 §7.3, §7.4, D232, D241)', () => {
	it('reports an advisory per condition event no live Rule or Clause anchors as condition, and never blocks', async () => {
		const { engine } = await setup()
		const doorId = await createLifecycle(engine)
		const lifecycleFile = `semantic/lifecycles/${doorId}.json`
		const found = await validate(engine)
		expect(pick(found)).toEqual([
			['advisory', 'lifecycle.condition_event_unanchored', lifecycleFile, '/events/denied/condition'],
			['advisory', 'lifecycle.condition_event_unanchored', lifecycleFile, '/events/granted/condition'],
		])
		// 種類是未完成（D276，P1-19）。
		expect(found[0]).toMatchObject({ node: doorId, kind: 'unfinished', message: expect.stringContaining('denied') })
		expect(blocksMerge(found)).toEqual([])
		// data 錨點不算 condition Rule。
		const feature = await createSemanticNode(engine, 'feature', { title: '門', summary: '門的規則', rules: [{ statement: '刷卡成功', anchors: [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'data', { event: 'denied' })] }, { statement: '刷卡失敗' }] })
		expect(pick(await validate(engine))).toEqual([['advisory', 'lifecycle.condition_event_unanchored', lifecycleFile, '/events/denied/condition']])
		// Clause 也可以是 condition Rule。
		const contract = await createSemanticNode(engine, 'contract', { title: 'CLI', summary: 'door CLI', constrains: [feature.id], clauses: [{ statement: 'CLI 回報刷卡失敗', anchors: [anchor(doorId, 'condition', { event: 'denied' })] }] })
		expect(await validate(engine)).toEqual([])
		// 軟刪除錨定它的 Clause：不算。
		const stored = (await readSemanticNode(engine, 'contract', contract.id))!
		expect((await updateSemanticNode(engine, 'contract', { id: contract.id, expectedRevision: stored.revision, data: { ...stored.data, clauses: [{ id: stored.data.clauses[0]!.id, deleted: true }] } })).ok).toBe(true)
		expect(pick(await validate(engine))).toEqual([['advisory', 'lifecycle.condition_event_unanchored', lifecycleFile, '/events/denied/condition']])
		// 所在的 Contract 整個軟刪除（Clause 本身沒有刪除標記）：也不算。
		const another = await createSemanticNode(engine, 'contract', { title: 'API', summary: 'door API', constrains: [feature.id], clauses: [{ statement: 'API 回報刷卡失敗', anchors: [anchor(doorId, 'condition', { event: 'denied' })] }] })
		expect(await validate(engine)).toEqual([])
		const anotherStored = (await readSemanticNode(engine, 'contract', another.id))!
		expect((await deleteSemanticNode(engine, 'contract', { id: another.id, expectedRevision: anotherStored.revision })).ok).toBe(true)
		expect(pick((await validate(engine)).filter(item => item.file === lifecycleFile))).toEqual([['advisory', 'lifecycle.condition_event_unanchored', lifecycleFile, '/events/denied/condition']])
		const anotherDeleted = (await engine.collection('contract').read(another.id))!
		expect((await engine.collection('contract').restore({ id: another.id, expectedRevision: anotherDeleted.revision })).ok).toBe(true)
		expect(await validate(engine)).toEqual([])
		const restored = (await readSemanticNode(engine, 'contract', another.id))!
		expect((await deleteSemanticNode(engine, 'contract', { id: another.id, expectedRevision: restored.revision })).ok).toBe(true)
		// 已軟刪除的 Lifecycle 不檢查（建議性診斷只看沒有刪除的內容，D252）；錨定它的 Rule 和已刪除的 Clause 照 D110 只警告。
		const door = (await engine.collection('lifecycle').read(doorId))!
		expect((await engine.collection('lifecycle').delete({ id: doorId, expectedRevision: door.revision })).ok).toBe(true)
		expect(pick(await validate(engine)).map(row => [row[0], row[1], row[2]])).toEqual([
			['warning', 'anchor.lifecycle_deleted', `semantic/contracts/${another.id}.json`],
			['warning', 'anchor.lifecycle_deleted', `semantic/contracts/${contract.id}.json`],
			['warning', 'anchor.lifecycle_deleted', `semantic/features/${feature.id}.json`],
			['warning', 'anchor.lifecycle_deleted', `semantic/features/${feature.id}.json`],
		].sort((a, b) => a[2]! < b[2]! ? -1 : a[2]! > b[2]! ? 1 : 0))
	})

	it('reports it in the focused validation of a written Lifecycle, reading the Rules that anchor to it, the same as the whole Workspace (24 §1)', async () => {
		const { engine } = await setup()
		const doorId = await createLifecycle(engine)
		const lifecycleFile = `semantic/lifecycles/${doorId}.json`
		const feature = await createSemanticNode(engine, 'feature', { title: '門', summary: '門的規則', rules: [{ statement: '刷卡成功', anchors: [anchor(doorId, 'condition', { event: 'granted' })] }] })
		// 不相關的 Feature：不讀進索引的內容（只取節點）。
		await createSemanticNode(engine, 'feature', { title: '窗', summary: '窗的規則', rules: [{ statement: '窗可以開' }] })
		const focused = async (files: readonly string[]) => withoutLifecycleChecks(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, files)))
		const full = await validate(engine)
		const written = await focused([lifecycleFile])
		expect(pick(written)).toEqual([['advisory', 'lifecycle.condition_event_unanchored', lifecycleFile, '/events/denied/condition']])
		expect(written).toEqual(full.filter(item => item.file === lifecycleFile))
		// 第二次用快取（引用的目標也在快取裡），結果相同。
		expect(await focused([lifecycleFile])).toEqual(written)
		// 加上 denied 的 condition 錨點之後，寫 Lifecycle 的回應沒有診斷。
		await setAnchors(engine, feature.id, feature.data.rules[0]!.id, [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' })])
		expect(await focused([lifecycleFile])).toEqual([])
		expect(await validate(engine)).toEqual([])
		// 寫 Feature 的回應只列 Feature 自己的診斷。
		await setAnchors(engine, feature.id, feature.data.rules[0]!.id, [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'slam' })])
		const featureFile = `semantic/features/${feature.id}.json`
		expect(pick(await focused([featureFile]))).toEqual([['error', 'anchor.event_missing', featureFile, '/rules/0/anchors/1/event']])
		expect(pick(await focused([featureFile, lifecycleFile]))).toEqual(pick((await validate(engine)).filter(item => item.file === featureFile || item.file === lifecycleFile)))
	})
})

describe('Impact through anchors (21 §5, D147, D243)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	function indexAt(repo: string, at: string): Promise<DerivedIndex> {
		return withGitSession({ kind: 'none' }, async session => buildDerivedIndex(await gitTreeSnapshot(session, repo, { commit: at, workspacePath: '.specdesk' }), PRODUCT_WORKSPACE_INDEX))
	}
	async function compare(repo: string, from: string, to: string) {
		const base = await indexAt(repo, from)
		const head = await indexAt(repo, to)
		const diff = semanticDiff(base, head, PRODUCT_IMPACT_POLICY)
		const changed = new Set(diff.nodes.filter(node => node.affectsReferrers).map(node => node.id))
		return { diff: diff.nodes, affected: computeImpact(head, changed, PRODUCT_IMPACT_POLICY, new Set(diff.nodes.map(node => node.id)), base) }
	}

	it('affects the Rules and Clauses anchored to a changed Lifecycle, also when only the envelope wording changes (acceptance)', async () => {
		const { engine, repo } = await setup()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: lifecycle() },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: '門的規則', rules: [
				{ statement: '刷卡的結果', alias: 'tmp:r', anchors: [{ lifecycleId: 'tmp:door', event: 'granted', kind: 'condition' }, { lifecycleId: 'tmp:door', event: 'denied', kind: 'condition' }] },
				{ statement: '不相關', alias: 'tmp:other' },
			] } },
			{ op: 'create', kind: 'contract', data: { title: 'CLI', summary: 'door CLI', constrains: ['tmp:f'], clauses: [{ statement: 'CLI 只在開著時回報可通過', alias: 'tmp:k', anchors: [{ lifecycleId: 'tmp:door', state: 'opened', kind: 'invariant' }] }] } },
		] })
		const doorId = written.aliases['tmp:door']!
		const base = commit(repo, 'base')
		// 只改外殼的用語（主體的 title）：21 §5 照 D147 只排除 notes，錨定的 Rule、Clause 仍然受影響。
		await updateLifecycle(engine, doorId, lifecycle(doorModel(), CONDITIONS, '大門'))
		const wording = commit(repo, 'rename the door')
		const renamed = await compare(repo, base, wording)
		expect(renamed.diff.map(node => [node.id, node.status, node.affectsReferrers])).toEqual([[doorId, 'modified', true]])
		expect(renamed.affected.map(item => [item.id, item.kind, item.via.map(via => [via.relation, via.category, via.path])]).sort()).toEqual([
			[written.aliases['tmp:k']!, 'clause', [['anchors.lifecycle', 'structural', '/clauses/0/anchors/0/lifecycleId']]],
			[written.aliases['tmp:r']!, 'rule', [['anchors.lifecycle', 'structural', '/rules/0/anchors/0/lifecycleId'], ['anchors.lifecycle', 'structural', '/rules/0/anchors/1/lifecycleId']]],
		].sort())
		// 改模型也一樣；不相關的 Rule 不受影響。
		await updateLifecycle(engine, doorId, lifecycle({ ...doorModel(), initial: 'opened' }, CONDITIONS, '大門'))
		const model = await compare(repo, wording, commit(repo, 'start opened'))
		expect(model.affected.map(item => item.id).sort()).toEqual([written.aliases['tmp:k']!, written.aliases['tmp:r']!].sort())
	})

	it('treats the anchor list as a set: reordering anchors does not modify the Rule, adding or changing one does', async () => {
		const { engine, repo, root } = await setup()
		const doorId = await createLifecycle(engine)
		const feature = await createSemanticNode(engine, 'feature', { title: '門', summary: '門的規則', rules: [{ statement: '刷卡的結果', anchors: [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' })] }] })
		const scenario = await createSemanticNode(engine, 'scenario', { title: '刷卡', steps: [{ keyword: 'when', text: '刷卡' }, { keyword: 'then', text: '開門' }], demonstrates: [feature.data.rules[0]!.id] } as SemanticInput['scenario'])
		const path = join(root, `semantic/features/${feature.id}.json`)
		const rewrite = async (change: (anchors: Anchor[]) => Anchor[]) => {
			const data = JSON.parse(await readFile(path, 'utf8')) as JsonObject & { rules: { anchors: Anchor[] }[] }
			data.rules[0]!.anchors = change(data.rules[0]!.anchors)
			await writeFile(path, resourceJsonBytes(data))
		}
		const base = commit(repo, 'base')
		await rewrite(anchors => [...anchors].reverse())
		const reordered = commit(repo, 'reorder anchors')
		expect((await compare(repo, base, reordered)).diff).toEqual([])
		await rewrite(anchors => [...anchors, anchor(doorId, 'invariant', { state: 'opened' })])
		const added = await compare(repo, reordered, commit(repo, 'add an anchor'))
		expect(added.diff.map(node => [node.id, node.status])).toEqual([[feature.data.rules[0]!.id, 'modified']])
		// Rule 改了：`demonstrates` 它的 Scenario 受影響（D147）。
		expect(added.affected.map(item => item.id)).toEqual([scenario.id])
	})
})

describe('anchor data for coverage, reading and handoff (P1-15, P1-22, P1-25 seams; D242, D248, 18 §2.1)', () => {
	it('lists the anchors on a Lifecycle by event and state, and tells which ones a derived path can demonstrate', async () => {
		const { engine } = await setup()
		const doorId = await createLifecycle(engine)
		const feature = await createSemanticNode(engine, 'feature', { title: '門', summary: '門的規則', rules: [
			{ statement: '刷卡的結果', anchors: [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' })] },
			{ statement: '只有住戶能開門；開門之後一定記錄', anchors: [anchor(doorId, 'permission', { event: 'open' }), anchor(doorId, 'invariant', { event: 'open' })] },
			{ statement: '開著時一定亮綠燈', anchors: [anchor(doorId, 'invariant', { state: 'opened' })] },
			{ statement: '刷卡帶卡號', anchors: [anchor(doorId, 'data', { event: 'open' })] },
		] })
		const [r0, r1, r2, r3] = feature.data.rules.map(rule => rule.id) as [string, string, string, string]
		const index = await indexOf(engine)
		expect(lifecycleAnchorTable(index, doorId)).toEqual({
			events: {
				denied: [{ nodeId: r0, nodeKind: 'rule', kind: 'condition' }],
				granted: [{ nodeId: r0, nodeKind: 'rule', kind: 'condition' }],
				open: [{ nodeId: r1, nodeKind: 'rule', kind: 'permission' }, { nodeId: r1, nodeKind: 'rule', kind: 'invariant' }, { nodeId: r3, nodeKind: 'rule', kind: 'data' }],
			},
			states: { opened: [{ nodeId: r2, nodeKind: 'rule', kind: 'invariant' }] },
		})
		// D242、D248：event 錨點的 permission、invariant，state 錨點的 invariant；condition、data 不行。
		expect(anchorsOnLifecycle(index, doorId).filter(entry => isDerivableAnchor(entry.anchor)).map(entry => [entry.nodeId, entry.anchor.kind, entry.anchor.event ?? entry.anchor.state])).toEqual([
			[r1, 'permission', 'open'], [r1, 'invariant', 'open'], [r2, 'invariant', 'opened'],
		])
		// 已軟刪除的 Rule 照樣列在 anchorsOnLifecycle（標 deleted），不列在錨點對照。
		const stored = (await readSemanticNode(engine, 'feature', feature.id))!
		expect((await updateSemanticNode(engine, 'feature', { id: feature.id, expectedRevision: stored.revision, data: { ...stored.data, rules: [stored.data.rules[0]!, stored.data.rules[1]!, stored.data.rules[2]!, { id: r3, deleted: true }] } })).ok).toBe(true)
		const after = await indexOf(engine)
		expect(lifecycleAnchorTable(after, doorId).events.open).toEqual([{ nodeId: r1, nodeKind: 'rule', kind: 'permission' }, { nodeId: r1, nodeKind: 'rule', kind: 'invariant' }])
		expect(anchorsOnLifecycle(after, doorId).filter(entry => entry.deleted).map(entry => entry.nodeId)).toEqual([r3])
	})

	it('handles event and state names that Object.prototype also has (constructor, toString, hasOwnProperty, valueOf)', async () => {
		const { engine } = await setup()
		const model = { kind: 'fsm', id: 'proto', initial: 'valueOf', states: { valueOf: { on: { constructor: 'toString' } }, toString: { on: { hasOwnProperty: 'valueOf' } } } }
		const protoId = await createLifecycle(engine, lifecycle(model, { constructor: { condition: true } }, '原型'))
		const lifecycleFile = `semantic/lifecycles/${protoId}.json`
		expect(pick(await validate(engine))).toEqual([['advisory', 'lifecycle.condition_event_unanchored', lifecycleFile, '/events/constructor/condition']])
		const feature = await createSemanticNode(engine, 'feature', { title: '原型', summary: '名稱和 prototype 同名', rules: [
			{ statement: '條件', anchors: [anchor(protoId, 'condition', { event: 'constructor' })], decisionTable: {
				conditions: [{ name: 'ok', domain: ['yes', 'no'] }],
				outputs: [{ name: 'go', domain: ['yes', 'no'] }],
				hitPolicy: 'first',
				rules: [{ id: 'yes', when: { ok: 'yes' }, then: { go: 'yes' } }, { id: 'no', then: { go: 'no' } }],
				guards: [{ event: 'constructor', output: 'go', values: ['yes'] }],
			} },
			{ statement: '狀態和權限', anchors: [anchor(protoId, 'invariant', { state: 'toString' }), anchor(protoId, 'permission', { event: 'hasOwnProperty' }), anchor(protoId, 'condition', { event: 'hasOwnProperty' })] },
		] })
		const [r0, r1] = feature.data.rules.map(rule => rule.id) as [string, string]
		// hasOwnProperty 沒有標成條件事件；constructor 有。
		expect(pick(await validate(engine))).toEqual([['error', 'anchor.not_condition_event', `semantic/features/${feature.id}.json`, '/rules/1/anchors/2/event']])
		const table = lifecycleAnchorTable(await indexOf(engine), protoId)
		expect(table.events.constructor).toEqual([{ nodeId: r0, nodeKind: 'rule', kind: 'condition' }])
		expect(table.events.hasOwnProperty).toEqual([{ nodeId: r1, nodeKind: 'rule', kind: 'permission' }, { nodeId: r1, nodeKind: 'rule', kind: 'condition' }])
		expect(table.states.toString).toEqual([{ nodeId: r1, nodeKind: 'rule', kind: 'invariant' }])
		// 沒有錨點的名稱查不到繼承來的東西。
		expect(table.events.toString).toBeUndefined()
		expect(table.states.valueOf).toBeUndefined()
		expect(Object.keys(table.events)).toEqual(['constructor', 'hasOwnProperty'])
	})
})
