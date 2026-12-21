import { createHash } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { buildDerivedIndex, clearDerivedIndexCache, type DerivedIndex, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { checkMergeResult, validateMergeResult } from '../src/platform/derived-index/merge-check'
import { validationOf } from '../src/platform/derived-index/validate'
import { clearSnapshotDigestCache, engineSnapshot, gitTreeSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge, validateDerivedIndex } from '../src/platform/derived-index/validate'
import { withGitSession } from '../src/platform/git/isolated-git'
import { computeImpact } from '../src/platform/impact/impact'
import { pinDigestOf, semanticDiff } from '../src/platform/impact/semantic-diff'
import { ANCHOR_KINDS, anchorsOnLifecycle, isDerivableAnchor, lifecycleAnchorTable, MAX_ANCHORS, validateAnchorsField, validateGuardAnchors, type LifecycleAnchor as Anchor } from '../src/platform/semantic/anchors'
import { applySemanticBatch, SemanticBatchError } from '../src/platform/semantic/batch'
import { createSemanticNode, readSemanticNode, type SemanticInput } from '../src/platform/semantic/nodes'
import type { LifecycleCompositionElement, LifecycleElements, LifecycleFsmElement } from '../src/platform/semantic/lifecycle-elements'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { semanticBatchSchema } from '../src/server/semantic-http'
import { createUuidV7Generator } from '../src/domain/uuid-v7'
import { localTableData } from './support/decision-tables'
import { commitAll, git } from './support/git'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'
import { featureWithRules, restore, ruleFile, softDelete, updateRule } from './support/semantic'
import { makeStorageProject } from './support/storage-project'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（P1-18，docs/plan/phase-1.md）：「不允許的種類 × 目標在寫入時拒絕；Lifecycle 存在但事件名稱不存在時算『目標不存在』，擋
// merge；刪掉還被引用的名稱時寫入成功、merge 被擋；改 Lifecycle 時錨定它的 Rule 出現在 Impact 裡」。其他行為照 RFC：
// - 11 §7.3（F-04b，D323）：`anchors[]` 是 `{ lifecycleId, event, kind }` 或 `{ lifecycleId, state, member?, kind }`，存元素 ID；`event` 只能是
//   公開事件；`state` 在合成裡帶 member 路徑（member ID 陣列，11 §7.2〔推得：D323〕）；種類和目標的表；一條 Rule 可以錨定多個事件；
//   每個條件事件都要有 condition Rule，沒有是診斷。測試裡用名稱寫錨點，`anchor()` 依那份 Lifecycle 換成元素 ID（找不到的名稱換成固定的
//   不存在的 ID）。
// - 11 §2：資源本身看得出來的錯誤寫入時拒絕；Lifecycle 的名稱不存在是 D110，不在寫入時拒絕。
// - 21 §2、§4（D110、D257）：兩層解析；Lifecycle 存在、名稱不存在算「目標不存在」（擋 merge），Lifecycle 已軟刪除算「已軟刪除」（只警告，
//   11 §7.4：裡面的名稱不存在也只算這個）；已軟刪除的來源只警告；結構性引用的目標種類不對擋 merge。
// - 21 §5（D147、D243）：改了 Lifecycle，錨定它的 Rule 受影響，只改外殼的用語也算。
// - F-01（D321）：每條 Rule 一個檔案，錨點的位置是 Rule 檔案裡的 `/anchors/<i>`；所屬的 Feature 軟刪除時 Rule 實際上算已刪除。
// - 11 §8（D232、D235）：condition Rule 的錨點指向條件事件，決策表另外寫 `guards[]`；guard 存事件 ID，D274 的同名歧義拒絕拿掉（D323）。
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

/** 寫過的 Lifecycle（存放的元素格式），`anchor()` 用它把名稱換成元素 ID。 */
const docs = new Map<string, LifecycleElements>()

/** 不存在的元素：依名稱固定的 UUIDv7。 */
function missingId(name: string): string {
	return `019a0000-0000-7000-8000-${createHash('sha256').update(name).digest('hex').slice(0, 12)}`
}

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

async function remember(engine: FileNativePersistence, id: string): Promise<void> {
	docs.set(id, (await engine.collection('lifecycle').read(id))!.data as unknown as LifecycleElements)
}

async function createLifecycle(engine: FileNativePersistence, data: ReturnType<typeof lifecycle> = lifecycle()): Promise<string> {
	const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: keyViewOf(data) }] })
	const id = created.aliases['tmp:l']!
	await remember(engine, id)
	return id
}

/** 整份取代（key 檢視不帶 id：照 D342 依 key 沿用既有元素的 ID）。 */
async function updateLifecycle(engine: FileNativePersistence, id: string, data: ReturnType<typeof lifecycle>): Promise<void> {
	const stored = (await engine.collection('lifecycle').read(id))!
	await applySemanticBatch(engine, { operations: [{ op: 'update', id, data: keyViewOf(data) }], expectedRevisions: { [id]: stored.revision } })
	await remember(engine, id)
}

/** 改寫一條 Rule 的錨點。 */
async function setAnchors(engine: FileNativePersistence, ruleId: string, anchors: readonly Anchor[] | undefined): Promise<void> {
	await updateRule(engine, ruleId, (data) => {
		const { anchors: _old, ...rest } = data
		void _old
		return anchors === undefined ? rest : { ...rest, anchors: anchors as unknown as JsonObject['anchors'] }
	})
}

/**
 * 用名稱寫錨點，換成存放的形狀：事件是公開事件的 ID；狀態寫 `<state>` 或 `<member 路徑>=<state>`（測試裡的寫法），換成狀態 ID 和 member 路徑。
 * 名稱在那份 Lifecycle 裡找不到時換成 {@link missingId}。
 */
function anchor(lifecycleId: string, kind: Anchor['kind'], target: Readonly<{ event: string } | { state: string }>): Anchor {
	const doc = docs.get(lifecycleId)
	if ('event' in target) {
		const events = doc?.machines[doc.root]?.events ?? {}
		const id = Object.entries(events).find(([, event]) => event.key === target.event)?.[0]
		return { lifecycleId, kind, event: id ?? missingId(target.event) }
	}
	const at = target.state.indexOf('=')
	const memberKeys = at < 0 ? undefined : target.state.slice(0, at).split('.')
	const stateKey = at < 0 ? target.state : target.state.slice(at + 1)
	let machine: string | undefined = doc?.root
	const member = memberKeys?.map((key) => {
		const composition = machine === undefined ? undefined : doc!.machines[machine]
		const found = composition?.kind === 'composition' ? Object.entries((composition as LifecycleCompositionElement).members).find(([, item]) => item.key === key) : undefined
		machine = found?.[1].machine
		return found?.[0] ?? missingId(key)
	})
	const fsm = machine === undefined ? undefined : doc!.machines[machine]
	const state = fsm?.kind === 'fsm' ? Object.entries((fsm as LifecycleFsmElement).states).find(([, item]) => item.key === stateKey)?.[0] : undefined
	return { lifecycleId, kind, state: state ?? missingId(stateKey), ...(member ? { member } : {}) } as Anchor
}

describe('the anchors format and write-time refusals (11 §2, §7.3)', () => {
	it('allows exactly the kind × target combinations of 11 §7.3 and refuses the others', () => {
		const allowed: string[] = []
		for (const kind of ANCHOR_KINDS) {
			for (const target of [{ event: missingId('granted') }, { state: missingId('opened') }]) {
				const found = validateAnchorsField({ anchors: [{ lifecycleId: LIFECYCLE, kind, ...target }] })
				if (found.length === 0) allowed.push(`${kind}×${Object.keys(target)[0]}`)
				else expect(codes(found)).toEqual([['semantic.anchor_kind_target', '/anchors/0/state']])
			}
		}
		expect(allowed).toEqual(['condition×event', 'data×event', 'permission×event', 'invariant×event', 'invariant×state'])
	})

	it('refuses format errors the Rule shows by itself, and only those', () => {
		const event = missingId('granted')
		const state = missingId('open')
		const member = [missingId('outer'), missingId('inner')]
		const ok = { lifecycleId: LIFECYCLE, kind: 'invariant', state, member }
		const check = (anchors: unknown) => codes(validateAnchorsField({ anchors }))
		expect(validateAnchorsField({})).toEqual([])
		expect(check([ok, { lifecycleId: LIFECYCLE, kind: 'condition', event }, { lifecycleId: LIFECYCLE, kind: 'invariant', state }])).toEqual([])
		expect(check('granted')).toEqual([['semantic.invalid_value', '/anchors']])
		expect(check([])).toEqual([['semantic.required', '/anchors']])
		expect(check(Array.from({ length: MAX_ANCHORS + 1 }, () => ok))).toEqual([['semantic.too_many_anchors', '/anchors']])
		expect(check(['granted'])).toEqual([['semantic.invalid_value', '/anchors/0']])
		expect(check([{ ...ok, title: '門' }])).toEqual([['semantic.unknown_field', '/anchors/0/title']])
		expect(check([{ kind: 'invariant', state }])).toEqual([['semantic.required', '/anchors/0/lifecycleId']])
		expect(check([{ ...ok, lifecycleId: 'tmp:door' }])).toEqual([['semantic.invalid_id', '/anchors/0/lifecycleId']])
		expect(check([{ lifecycleId: LIFECYCLE, state }])).toEqual([['semantic.required', '/anchors/0/kind']])
		expect(check([{ ...ok, kind: 'guard' }])).toEqual([['semantic.invalid_value', '/anchors/0/kind']])
		// 一筆錨點只有一個目標；member 只跟著狀態。
		expect(check([{ ...ok, event }])).toEqual([['semantic.invalid_value', '/anchors/0/state']])
		expect(check([{ lifecycleId: LIFECYCLE, kind: 'invariant' }])).toEqual([['semantic.required', '/anchors/0']])
		expect(check([{ lifecycleId: LIFECYCLE, kind: 'invariant', event, member }])).toEqual([['semantic.invalid_value', '/anchors/0/member']])
		// 存的是元素 ID（D323）：不是 UUIDv7 的值在任何 Lifecycle 裡都不存在（名稱要透過批次寫入換成 ID）；member 路徑是不空的 ID 陣列，
		// 不超過深度上限。
		for (const target of [{ event: 'granted' }, { event: 3 }, { state: 'opened' }, { state: 7 }])
			expect(check([{ lifecycleId: LIFECYCLE, kind: 'invariant', ...target }]), JSON.stringify(target)).toEqual([['semantic.invalid_id', `/anchors/0/${Object.keys(target)[0]}`]])
		for (const value of [[], 'outer', ['outer'], Array.from({ length: 129 }, () => member[0])])
			expect(check([{ ...ok, member: value }]), JSON.stringify(value).slice(0, 40)).toEqual([['semantic.invalid_value', '/anchors/0/member']])
		expect(check([{ ...ok, member: Array.from({ length: 128 }, () => member[0]) }])).toEqual([])
		// 重複的錨點（Lifecycle、目標、member 路徑、種類都相同）拒絕；同一個目標不同種類、不同 member 路徑不算重複。
		const other = '019a0000-0000-7000-8000-000000000002'
		expect(check([ok, { ...ok }])).toEqual([['semantic.duplicate_anchor', '/anchors/1']])
		expect(check([
			{ lifecycleId: LIFECYCLE, kind: 'permission', event }, { lifecycleId: LIFECYCLE, kind: 'invariant', event },
			{ lifecycleId: LIFECYCLE, kind: 'invariant', state, member: [member[0]] }, ok, { lifecycleId: other, kind: 'permission', event },
		])).toEqual([])
	})

	it('refuses a disallowed combination when a Rule is written, and does not refuse a missing Lifecycle or name (acceptance; D110)', async () => {
		const { engine } = await setup()
		const feature = await featureWithRules(engine, { title: '門', summary: '門的規則' }, [{ statement: [{ text: '刷卡成功才開門' }] }])
		const refused = await refusal(createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: '關著時沒有人能通過' }], anchors: [anchor(LIFECYCLE, 'condition', { state: 'closed' })] }), SemanticValidationError)
		expect(codes(refused.diagnostics)).toEqual([['semantic.anchor_kind_target', '/anchors/0/state']])
		// 批次操作也一樣（`create` rule、`update` rule）。
		const ruleId = feature.rules[0]!
		const created = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'rule', data: { parent: feature.id, statement: '共用政策', anchors: [anchor(LIFECYCLE, 'permission', { state: 'opened' })] } }] }), SemanticBatchError)
		expect(codes(created.diagnostics)).toEqual([['semantic.anchor_kind_target', '/operations/0/data/anchors/0/state']])
		const batch = await refusal(applySemanticBatch(engine, { operations: [{ op: 'update', id: ruleId, data: { statement: '刷卡成功才開門', anchors: [anchor(LIFECYCLE, 'data', { state: 'opened' })] } }] }), SemanticBatchError)
		expect(codes(batch.diagnostics)).toEqual([['semantic.anchor_kind_target', '/operations/0/data/anchors/0/state']])
		// 不存在的 Lifecycle、不存在的名稱：寫得進去，由 validate 回報（D110）。
		const written = await createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: 'CLI 回報門的狀態' }], anchors: [anchor(LIFECYCLE, 'invariant', { state: 'nowhere' }), anchor(LIFECYCLE, 'data', { event: 'teleport' })] })
		expect((await readSemanticNode(engine, 'rule', written.id))!.data.anchors).toEqual([anchor(LIFECYCLE, 'invariant', { state: 'nowhere' }), anchor(LIFECYCLE, 'data', { event: 'teleport' })])
		expect(pick(await validate(engine))).toEqual([
			['error', 'anchor.lifecycle_missing', ruleFile(written.id), '/anchors/0/lifecycleId'],
			['error', 'anchor.lifecycle_missing', ruleFile(written.id), '/anchors/1/lifecycleId'],
		])
	})

	it('resolves tmp: aliases in anchors[].lifecycleId and event and state keys within the batch, even before the Lifecycle is created (24 §1, 11 §7.3〔推得：D323〕)', async () => {
		const { engine } = await setup()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: '門的規則' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '刷卡的結果決定開不開門', anchors: [{ lifecycleId: 'tmp:door', event: 'granted', kind: 'condition' }, { lifecycleId: 'tmp:door', event: 'denied', kind: 'condition' }] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r2', data: { parent: 'tmp:f', statement: '只有住戶能開門', anchors: [{ lifecycleId: 'tmp:door', event: 'open', kind: 'permission' }] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:k', data: { parent: 'tmp:f', statement: 'CLI 只在開著時回報可通過', anchors: [{ lifecycleId: 'tmp:door', state: 'opened', kind: 'invariant' }] } },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(lifecycle()) },
		] })
		const doorId = written.aliases['tmp:door']!
		await remember(engine, doorId)
		const anchorsOf = async (alias: string) => (await readSemanticNode(engine, 'rule', written.aliases[alias]!))!.data.anchors
		expect(await anchorsOf('tmp:r')).toEqual([anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' })])
		expect(await anchorsOf('tmp:r2')).toEqual([anchor(doorId, 'permission', { event: 'open' })])
		expect(await anchorsOf('tmp:k')).toEqual([anchor(doorId, 'invariant', { state: 'opened' })])
		expect(await validate(engine)).toEqual([])
		const undefinedAlias = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'rule', data: { parent: written.aliases['tmp:f'], statement: 'r', anchors: [{ lifecycleId: 'tmp:nowhere', event: 'open', kind: 'data' }] } }] }), SemanticBatchError)
		expect(codes(undefinedAlias.diagnostics)).toEqual([['semantic.alias_undefined', '/operations/0/data/anchors/0/lifecycleId']])
		// 解析不到的 key 整批拒絕；寫 ID 照 D110 寫得進去。讀到的 `{ id, key }` 和 `display` 原樣寫回時取 `id`。
		const unresolved = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'rule', data: { parent: written.aliases['tmp:f'], statement: 'r', anchors: [{ lifecycleId: doorId, event: 'slam', kind: 'data' }, { lifecycleId: doorId, state: 'ajar', kind: 'invariant' }] } }] }), SemanticBatchError)
		expect(codes(unresolved.diagnostics)).toEqual([['semantic.lifecycle_ref_unresolved', '/operations/0/data/anchors/0/event'], ['semantic.lifecycle_ref_unresolved', '/operations/0/data/anchors/1/state']])
		const open = anchor(doorId, 'data', { event: 'open' })
		const roundTrip = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:rt', data: { parent: written.aliases['tmp:f'], statement: 'r', anchors: [{ lifecycleId: doorId, event: { id: open.event, key: 'renamedSince' }, kind: 'data', display: 'open' }] } }] })
		expect((await readSemanticNode(engine, 'rule', roundTrip.aliases['tmp:rt']!))!.data.anchors).toEqual([open])
		// MCP 的輸入格式接受 anchors（data 是內容本身）。
		expect(semanticBatchSchema.safeParse({ operations: [{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: 'r', anchors: [{ lifecycleId: 'tmp:door', event: 'open', kind: 'data' }] } }] }).success).toBe(true)
	})

	it('requires a guard event to be the event of one of the Rule\'s condition anchors (11 §8; B since D472: written, error in validate)', async () => {
		const granted = missingId('granted')
		const ids = createUuidV7Generator()
		// 決策表本身照 W-03e 的格式（只讀同一條 Rule 的 Predicate），guard 寫成 `{ event, output, values }`。
		const tableData = (event: string) => localTableData(ids, ['granted', 'denied'], [{ event }])
		const table = (event: string) => tableData(event).decisionTable as JsonObject & { guards: JsonObject[] }
		expect(validateGuardAnchors({ decisionTable: table(granted), anchors: [anchor(LIFECYCLE, 'condition', { event: 'granted' })] })).toEqual([])
		expect(validateGuardAnchors({ decisionTable: { ...table(granted), guards: undefined } })).toEqual([])
		expect(codes(validateGuardAnchors({ decisionTable: table(granted) }))).toEqual([['semantic.decision_table_guard_unanchored', '/decisionTable/guards/0/event']])
		// data 錨點不算：guard 產生的是條件事件，要錨定成 condition。
		expect(codes(validateGuardAnchors({ decisionTable: table(granted), anchors: [anchor(LIFECYCLE, 'data', { event: 'granted' })] }))).toEqual([['semantic.decision_table_guard_unanchored', '/decisionTable/guards/0/event']])
		expect(codes(validateGuardAnchors({ decisionTable: table(missingId('denied')), anchors: [anchor(LIFECYCLE, 'condition', { event: 'granted' })] }))).toEqual([['semantic.decision_table_guard_unanchored', '/decisionTable/guards/0/event']])
		// D274 的拒絕拿掉（D323）：guard 存事件元素的 ID，兩份 Lifecycle 的同名事件是不同的 ID，不會有歧義。
		const other = '019a0000-0000-7000-8000-000000000002'
		const otherGranted = { lifecycleId: other, kind: 'condition' as const, event: missingId('other granted') }
		expect(validateGuardAnchors({ decisionTable: table(granted), anchors: [anchor(LIFECYCLE, 'condition', { event: 'granted' }), otherGranted] })).toEqual([])
		expect(validateGuardAnchors({ decisionTable: { ...table(granted), guards: [...table(granted).guards, { ...table(granted).guards[0], event: otherGranted.event }] }, anchors: [anchor(LIFECYCLE, 'condition', { event: 'granted' }), otherGranted] })).toEqual([])

		const { engine } = await setup()
		const feature = await featureWithRules(engine, { title: '門', summary: '門的規則' })
		const rule = (data: Partial<SemanticInput['rule']>) => createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: '有效的卡才開門' }], ...data })
		const tableFields = (event: string) => {
			const data = tableData(event)
			return { expression: data.expression, decisionTable: data.decisionTable } as unknown as Partial<SemanticInput['rule']>
		}
		// 寫入不擋：guard 的事件不是 condition 錨點的事件是 B 級（21 §4，§13.4，D472），validate 報 error。
		const unanchored = await rule(tableFields(granted))
		await rule({ ...tableFields(granted), anchors: [anchor(LIFECYCLE, 'condition', { event: 'granted' })] })
		const invariant = await rule({ ...tableFields(granted), anchors: [anchor(LIFECYCLE, 'invariant', { event: 'granted' })] })
		await rule({ ...tableFields(granted), anchors: [anchor(LIFECYCLE, 'condition', { event: 'granted' }), otherGranted] })
		const found = (await validate(engine)).filter(item => item.code === 'semantic.decision_table_guard_unanchored').map(item => [item.level, item.node, item.path])
		expect(found.sort()).toEqual([['error', unanchored.id, '/decisionTable/guards/0/event'], ['error', invariant.id, '/decisionTable/guards/0/event']].sort())
	})
})

describe('two-level resolution of anchors (21 §2, §4, D110, D257)', () => {
	it('blocks the merge when the Lifecycle exists but the event does not, and lets a model change delete a referenced name with the write succeeding and the merge blocked (acceptance)', async () => {
		const { engine, repo } = await setup()
		const doorId = await createLifecycle(engine)
		const feature = await featureWithRules(engine, { title: '門', summary: '門的規則' }, [
			{ statement: [{ text: '刷卡的結果決定開不開門' }], anchors: [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' })] },
			{ statement: [{ text: '只有住戶能關門；開著時一定亮綠燈' }], anchors: [anchor(doorId, 'permission', { event: 'close' }), anchor(doorId, 'invariant', { state: 'opened' })] },
		])
		const [r0, r1] = feature.rules as [string, string]
		expect(await validate(engine)).toEqual([])
		const base = commit(repo, 'anchored')

		// 事件名稱不存在：寫得進去（D110），validate 報「目標不存在」，擋 merge。
		await setAnchors(engine, r1, [anchor(doorId, 'permission', { event: 'slam' }), anchor(doorId, 'invariant', { state: 'opened' })])
		const missing = await validate(engine)
		expect(pick(missing)).toEqual([['error', 'anchor.event_missing', ruleFile(r1), '/anchors/0/event']])
		expect(missing[0]).toMatchObject({ node: r1, target: doorId, message: expect.stringContaining(missingId('slam')) })
		expect(pick(blocksMerge(missing))).toEqual(pick(missing))
		const named = commit(repo, 'a missing event')
		const merge = await withGitSession({ kind: 'none' }, session => validateMergeResult(session, repo, { result: named, base, workspacePath: '.specdesk', config: PRODUCT_WORKSPACE_INDEX }))
		expect(pick(blocksMerge(merge))).toEqual([['error', 'anchor.event_missing', ruleFile(r1), '/anchors/0/event']])
		// merge 的驗證結果依索引快取（22 §3「結果由衍生索引快取」；`validationOf`）：交接和豁免讀同一份索引時拿到同一份結果，不重算。
		const checked = await withGitSession({ kind: 'none' }, session => checkMergeResult(session, repo, { result: named, base, workspacePath: '.specdesk', config: PRODUCT_WORKSPACE_INDEX }))
		expect((await validationOf(checked.result))[0]).toBe(checked.diagnostics[0])

		// 刪掉還被引用的元素：整份取代時拿掉 close（opened 變成終點）和 checking 的 denied。寫入成功、merge 被擋（11 §7.3「元素被刪掉時」）。
		await setAnchors(engine, r1, [anchor(doorId, 'permission', { event: 'close' }), anchor(doorId, 'invariant', { state: 'opened' })])
		expect(await validate(engine)).toEqual([])
		const smaller = { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'checking' } }, checking: { on: { granted: 'opened' } }, opened: { type: 'final' } } }
		await updateLifecycle(engine, doorId, lifecycle(smaller, { granted: { condition: true } }))
		const deleted = await validate(engine)
		expect(pick(deleted)).toEqual([
			['error', 'anchor.event_missing', ruleFile(r0), '/anchors/1/event'],
			['error', 'anchor.event_missing', ruleFile(r1), '/anchors/0/event'],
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
		const feature = await featureWithRules(engine, { title: '門', summary: '門的規則' }, [{ statement: [{ text: '狀態上的規則' }], anchors: [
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
		] }])
		const file = ruleFile(feature.rules[0]!)
		// 門的條件事件沒有 condition Rule 的建議性診斷在 Lifecycle 檔案上，這裡只看 Rule。
		const found = (await validate(engine)).filter(item => item.file === file)
		// 根是 FSM 時不寫 member 路徑；根是合成時要寫到 FSM 為止；member 內部的事件不能錨定（訊息裡的元素顯示 key）。
		expect(pick(found)).toEqual([
			['error', 'anchor.state_missing', file, '/anchors/1/member'],
			['error', 'anchor.state_missing', file, '/anchors/4/member'],
			['error', 'anchor.state_missing', file, '/anchors/5/state'],
			['error', 'anchor.state_missing', file, '/anchors/6/member'],
			['error', 'anchor.state_missing', file, '/anchors/7/state'],
			['error', 'anchor.event_missing', file, '/anchors/9/event'],
		])
		const message = (index: number) => found.find(item => item.path.startsWith(`/anchors/${index}/`))!.message
		expect(message(1)).toContain('root is an FSM')
		expect(message(4)).toContain('ends at a composition')
		expect(message(5)).toContain('not a state of the FSM')
		expect(message(6)).toContain('not a direct member')
		expect(message(7)).toContain('needs its member path')
		expect(message(9)).toContain('is not a public event')
	})

	it('reports a condition anchor on an event that is not a condition event as an error that blocks merge (11 §7.3, 21 §4)', async () => {
		const { engine } = await setup()
		const doorId = await createLifecycle(engine)
		const feature = await featureWithRules(engine, { title: '門', summary: '門的規則' }, [{ statement: [{ text: '刷卡的結果' }], anchors: [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' }), anchor(doorId, 'condition', { event: 'open' })] }])
		const found = await validate(engine)
		expect(pick(found)).toEqual([['error', 'anchor.not_condition_event', ruleFile(feature.rules[0]!), '/anchors/2/event']])
		expect(blocksMerge(found)).toHaveLength(1)
		// 外殼把 open 標成條件事件之後就通過（同時它也要有 condition Rule，這條就是）。
		await updateLifecycle(engine, doorId, lifecycle(doorModel(), { ...CONDITIONS, open: { condition: true } }))
		expect(await validate(engine)).toEqual([])
	})

	it('only warns about a deleted Lifecycle, including the names it lacks, and treats an unreadable one as missing (D110, 11 §7.4)', async () => {
		const { engine, root } = await setup()
		const doorId = await createLifecycle(engine)
		const feature = await featureWithRules(engine, { title: '門', summary: '門的規則' }, [{ statement: [{ text: '刷卡的結果' }], anchors: [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' }), anchor(doorId, 'invariant', { state: 'ajar' }), anchor(doorId, 'condition', { event: 'open' })] }])
		const file = ruleFile(feature.rules[0]!)
		expect(pick(await validate(engine))).toEqual([
			['error', 'anchor.state_missing', file, '/anchors/2/state'],
			['error', 'anchor.not_condition_event', file, '/anchors/3/event'],
		])
		const stored = (await engine.collection('lifecycle').read(doorId))!
		expect((await engine.collection('lifecycle').delete({ id: doorId, expectedRevision: stored.revision })).ok).toBe(true)
		const deleted = await validate(engine)
		expect(pick(deleted)).toEqual([0, 1, 2, 3].map(index => ['warning', 'anchor.lifecycle_deleted', file, `/anchors/${index}/lifecycleId`]))
		expect(blocksMerge(deleted)).toEqual([])
		expect(deleted[2]!.message).toContain('has no state')
		expect(deleted[3]!.message).toContain('open is not a condition event')
		// 讀不懂的 Lifecycle 檔案算不存在（D110），它自己另有 error。
		await writeFile(join(root, 'semantic', 'lifecycles', `${doorId}.json`), '{ not json')
		clearDerivedIndexCache()
		expect(pick((await validate(engine)).filter(item => item.file === file))).toEqual([0, 1, 2, 3].map(index => ['error', 'anchor.lifecycle_missing', file, `/anchors/${index}/lifecycleId`]))
	})

	it('only warns about the anchors of a deleted Rule, or of a Rule in a deleted Feature, and blocks again once restored (D257; 11 §2〔推得：D58、D321〕)', async () => {
		const { engine } = await setup()
		const feature = await featureWithRules(engine, { title: '門', summary: '門的規則' }, [{ statement: [{ text: '刷卡' }], anchors: [anchor(LIFECYCLE, 'data', { event: 'open' })] }, { statement: [{ text: '其他' }] }])
		const ruleId = feature.rules[0]!
		const file = ruleFile(ruleId)
		expect(pick(await validate(engine))).toEqual([['error', 'anchor.lifecycle_missing', file, '/anchors/0/lifecycleId']])
		await softDelete(engine, 'rule', ruleId)
		expect(pick(await validate(engine))).toEqual([['warning', 'anchor.lifecycle_missing', file, '/anchors/0/lifecycleId']])
		await restore(engine, 'rule', ruleId)
		expect(pick(await validate(engine))).toEqual([['error', 'anchor.lifecycle_missing', file, '/anchors/0/lifecycleId']])
		// 所屬的 Feature 軟刪除：Rule 實際上算已刪除，只警告（Rule 的 parent 指向已刪除的 Feature 也是警告）。
		await softDelete(engine, 'feature', feature.id)
		expect(pick((await validate(engine)).filter(item => item.code.startsWith('anchor.')))).toEqual([['warning', 'anchor.lifecycle_missing', file, '/anchors/0/lifecycleId']])
	})

	it('indexes anchors as structural references whose two-level resolution is the contributor\'s (21 §2)', async () => {
		const { engine } = await setup()
		const doorId = await createLifecycle(engine)
		const feature = await featureWithRules(engine, { title: '門', summary: '門的規則' }, [
			{ statement: [{ text: '刷卡的結果' }], anchors: [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' })] },
			{ statement: [{ text: 'CLI 回報' }], anchors: [anchor(doorId, 'invariant', { state: 'opened' })] },
		])
		const [r0, r1] = feature.rules as [string, string]
		// 依檔案（Rule 的 ID）、位置排序。
		const references = (await indexOf(engine)).referencesTo(doorId).map(item => [item.relation, item.category, item.source.id, item.path, item.resolvedBy])
		expect(references).toEqual([
			['anchors.lifecycle', 'structural', r0, '/anchors/0/lifecycleId', 'contributor'],
			['anchors.lifecycle', 'structural', r0, '/anchors/1/lifecycleId', 'contributor'],
			['anchors.lifecycle', 'structural', r1, '/anchors/0/lifecycleId', 'contributor'],
		])
		// 兩層解析由 contributor 做：沒有另外的 validation.target_missing。
		expect(await validate(engine)).toEqual([])
	})
})

describe('condition events without a condition Rule (11 §7.3, §7.4, D232, D241)', () => {
	it('reports an advisory per condition event no live Rule anchors as condition, and never blocks', async () => {
		const { engine } = await setup()
		const doorId = await createLifecycle(engine)
		const lifecycleFile = `semantic/lifecycles/${doorId}.json`
		const conditionPath = (key: string) => `/machines/${docs.get(doorId)!.root}/events/${anchor(doorId, 'data', { event: key }).event}/condition`
		const found = await validate(engine)
		expect(pick(found).sort()).toEqual([
			['advisory', 'lifecycle.condition_event_unanchored', lifecycleFile, conditionPath('denied')],
			['advisory', 'lifecycle.condition_event_unanchored', lifecycleFile, conditionPath('granted')],
		].sort())
		// 種類是未完成（D276，P1-19）。
		expect(found.find(item => item.path === conditionPath('denied'))).toMatchObject({ node: doorId, kind: 'unfinished', message: expect.stringContaining('denied') })
		expect(blocksMerge(found)).toEqual([])
		// data 錨點不算 condition Rule。
		const feature = await featureWithRules(engine, { title: '門', summary: '門的規則' }, [{ statement: [{ text: '刷卡成功' }], anchors: [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'data', { event: 'denied' })] }, { statement: [{ text: '刷卡失敗' }] }])
		expect(pick(await validate(engine))).toEqual([['advisory', 'lifecycle.condition_event_unanchored', lifecycleFile, conditionPath('denied')]])
		// 另一個 Feature（共用政策）的 Rule 也可以是 condition Rule。
		const policy = await featureWithRules(engine, { title: 'CLI', summary: 'door CLI' }, [{ statement: [{ text: 'CLI 回報刷卡失敗' }], anchors: [anchor(doorId, 'condition', { event: 'denied' })], constrains: [feature.id] }])
		expect(await validate(engine)).toEqual([])
		// 軟刪除錨定它的 Rule：不算。
		await softDelete(engine, 'rule', policy.rules[0]!)
		expect(pick(await validate(engine))).toEqual([['advisory', 'lifecycle.condition_event_unanchored', lifecycleFile, conditionPath('denied')]])
		// 所屬的 Feature 整個軟刪除（Rule 本身沒有刪除標記）：也不算（11 §2〔推得：D58、D321〕）。
		const another = await featureWithRules(engine, { title: 'API', summary: 'door API' }, [{ statement: [{ text: 'API 回報刷卡失敗' }], anchors: [anchor(doorId, 'condition', { event: 'denied' })] }])
		expect(await validate(engine)).toEqual([])
		await softDelete(engine, 'feature', another.id)
		expect(pick((await validate(engine)).filter(item => item.file === lifecycleFile))).toEqual([['advisory', 'lifecycle.condition_event_unanchored', lifecycleFile, conditionPath('denied')]])
		await restore(engine, 'feature', another.id)
		expect(await validate(engine)).toEqual([])
		await softDelete(engine, 'feature', another.id)
		// 已軟刪除的 Lifecycle 不檢查（建議性診斷只看沒有刪除的內容）；錨定它的 Rule 照 D110 只警告。
		const door = (await engine.collection('lifecycle').read(doorId))!
		expect((await engine.collection('lifecycle').delete({ id: doorId, expectedRevision: door.revision })).ok).toBe(true)
		expect(pick((await validate(engine)).filter(item => item.code.startsWith('anchor.'))).map(row => [row[0], row[1], row[2]])).toEqual([
			['warning', 'anchor.lifecycle_deleted', ruleFile(another.rules[0]!)],
			['warning', 'anchor.lifecycle_deleted', ruleFile(policy.rules[0]!)],
			['warning', 'anchor.lifecycle_deleted', ruleFile(feature.rules[0]!)],
			['warning', 'anchor.lifecycle_deleted', ruleFile(feature.rules[0]!)],
		].sort((a, b) => a[2]! < b[2]! ? -1 : a[2]! > b[2]! ? 1 : 0))
	})

	it('reports it in the focused validation of a written Lifecycle, reading the Rules that anchor to it, the same as the whole Workspace (24 §1)', async () => {
		const { engine } = await setup()
		const doorId = await createLifecycle(engine)
		const lifecycleFile = `semantic/lifecycles/${doorId}.json`
		const conditionPath = (key: string) => `/machines/${docs.get(doorId)!.root}/events/${anchor(doorId, 'data', { event: key }).event}/condition`
		const feature = await featureWithRules(engine, { title: '門', summary: '門的規則' }, [{ statement: [{ text: '刷卡成功' }], anchors: [anchor(doorId, 'condition', { event: 'granted' })] }])
		const ruleId = feature.rules[0]!
		// 不相關的 Feature 和 Rule：只取節點、比對引用的目標。
		await featureWithRules(engine, { title: '窗', summary: '窗的規則' }, [{ statement: [{ text: '窗可以開' }] }])
		const focused = async (files: readonly string[]) => withoutLifecycleChecks(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, files)))
		const full = await validate(engine)
		const written = await focused([lifecycleFile])
		expect(pick(written)).toEqual([['advisory', 'lifecycle.condition_event_unanchored', lifecycleFile, conditionPath('denied')]])
		expect(written).toEqual(full.filter(item => item.file === lifecycleFile))
		// 第二次用快取（引用的目標也在快取裡），結果相同。
		expect(await focused([lifecycleFile])).toEqual(written)
		// 加上 denied 的 condition 錨點之後，寫 Lifecycle 的回應沒有診斷。
		await setAnchors(engine, ruleId, [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' })])
		expect(await focused([lifecycleFile])).toEqual([])
		expect(await validate(engine)).toEqual([])
		// 所屬的 Feature 軟刪除：錨定它的 Rule 實際上已刪除，不算 condition Rule（focused 也讀 Rule 的 parent）。
		await softDelete(engine, 'feature', feature.id)
		expect(pick(await focused([lifecycleFile]))).toEqual(pick((await validate(engine)).filter(item => item.file === lifecycleFile)))
		expect((await focused([lifecycleFile])).map(item => item.code)).toEqual(['lifecycle.condition_event_unanchored', 'lifecycle.condition_event_unanchored'])
		await restore(engine, 'feature', feature.id)
		// 寫 Rule 的回應只列 Rule 自己的診斷。
		await setAnchors(engine, ruleId, [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'slam' })])
		expect(pick(await focused([ruleFile(ruleId)]))).toEqual([['error', 'anchor.event_missing', ruleFile(ruleId), '/anchors/1/event']])
		expect(pick(await focused([ruleFile(ruleId), lifecycleFile]))).toEqual(pick((await validate(engine)).filter(item => item.file === ruleFile(ruleId) || item.file === lifecycleFile)))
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

	it('affects the Rules anchored to a changed Lifecycle, also when only the wording or a key changes (acceptance; D147, F-04b)', async () => {
		const { engine, repo } = await setup()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(lifecycle()) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: '門的規則' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '刷卡的結果', anchors: [{ lifecycleId: 'tmp:door', event: 'granted', kind: 'condition' }, { lifecycleId: 'tmp:door', event: 'denied', kind: 'condition' }] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:other', data: { parent: 'tmp:f', statement: '不相關' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:cli', data: { title: 'CLI', summary: 'door CLI' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:k', data: { parent: 'tmp:cli', statement: 'CLI 只在開著時回報可通過', constrains: ['tmp:f'], anchors: [{ lifecycleId: 'tmp:door', state: 'opened', kind: 'invariant' }] } },
		] })
		const doorId = written.aliases['tmp:door']!
		const base = commit(repo, 'base')
		// 只改用語（主體的 title）：21 §5 照 D147 只排除 notes，錨定的 Rule 仍然受影響；交接的 pin（行為投影）不變（D323、D339）。
		await updateLifecycle(engine, doorId, lifecycle(doorModel(), CONDITIONS, '大門'))
		const wording = commit(repo, 'rename the door')
		const renamed = await compare(repo, base, wording)
		expect(renamed.diff.map(node => [node.id, node.status, node.affectsReferrers])).toEqual([[doorId, 'modified', true]])
		expect(pinDigestOf(await indexAt(repo, wording), PRODUCT_IMPACT_POLICY, doorId)).toBe(pinDigestOf(await indexAt(repo, base), PRODUCT_IMPACT_POLICY, doorId))
		expect(renamed.affected.map(item => [item.id, item.kind, item.via.map(via => [via.relation, via.category, via.path])]).sort()).toEqual([
			[written.aliases['tmp:k']!, 'rule', [['anchors.lifecycle', 'structural', '/anchors/0/lifecycleId']]],
			[written.aliases['tmp:r']!, 'rule', [['anchors.lifecycle', 'structural', '/anchors/0/lifecycleId'], ['anchors.lifecycle', 'structural', '/anchors/1/lifecycleId']]],
		].sort())
		// 改模型也一樣；不相關的 Rule 不受影響。
		await updateLifecycle(engine, doorId, lifecycle({ ...doorModel(), initial: 'opened' }, CONDITIONS, '大門'))
		const model = await compare(repo, wording, commit(repo, 'start opened'))
		expect(model.affected.map(item => item.id).sort()).toEqual([written.aliases['tmp:k']!, written.aliases['tmp:r']!].sort())
	})

	it('treats the anchor list as a set: reordering anchors does not modify the Rule, adding or changing one does', async () => {
		const { engine, repo, root } = await setup()
		const doorId = await createLifecycle(engine)
		const feature = await featureWithRules(engine, { title: '門', summary: '門的規則' }, [{ statement: [{ text: '刷卡的結果' }], anchors: [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' })] }])
		const ruleId = feature.rules[0]!
		const scenario = await createSemanticNode(engine, 'scenario', { title: '刷卡', when: [{ text: [{ text: '刷卡' }] }], then: [{ text: [{ text: '開門' }] }], demonstrates: [ruleId] } as SemanticInput['scenario'])
		const path = join(root, ruleFile(ruleId))
		const rewrite = async (change: (anchors: Anchor[]) => Anchor[]) => {
			const data = JSON.parse(await readFile(path, 'utf8')) as JsonObject & { anchors: Anchor[] }
			data.anchors = change(data.anchors)
			await writeFile(path, resourceJsonBytes(data))
		}
		const base = commit(repo, 'base')
		await rewrite(anchors => [...anchors].reverse())
		const reordered = commit(repo, 'reorder anchors')
		expect((await compare(repo, base, reordered)).diff).toEqual([])
		await rewrite(anchors => [...anchors, anchor(doorId, 'invariant', { state: 'opened' })])
		const added = await compare(repo, reordered, commit(repo, 'add an anchor'))
		expect(added.diff.map(node => [node.id, node.status])).toEqual([[ruleId, 'modified']])
		// Rule 改了：`demonstrates` 它的 Scenario 受影響（D147）。
		expect(added.affected.map(item => item.id)).toEqual([scenario.id])
	})
})

describe('anchor data for coverage, reading and handoff (P1-15, P1-22, P1-25 seams; D242, D248, 18 §2.1)', () => {
	it('lists the anchors on a Lifecycle by event and state, and tells which ones a derived path can demonstrate', async () => {
		const { engine } = await setup()
		const doorId = await createLifecycle(engine)
		const feature = await featureWithRules(engine, { title: '門', summary: '門的規則' }, [
			{ statement: [{ text: '刷卡的結果' }], anchors: [anchor(doorId, 'condition', { event: 'granted' }), anchor(doorId, 'condition', { event: 'denied' })] },
			{ statement: [{ text: '只有住戶能開門；開門之後一定記錄' }], anchors: [anchor(doorId, 'permission', { event: 'open' }), anchor(doorId, 'invariant', { event: 'open' })] },
			{ statement: [{ text: '開著時一定亮綠燈' }], anchors: [anchor(doorId, 'invariant', { state: 'opened' })] },
			{ statement: [{ text: '刷卡帶卡號' }], anchors: [anchor(doorId, 'data', { event: 'open' })] },
		])
		const [r0, r1, r2, r3] = feature.rules as [string, string, string, string]
		const index = await indexOf(engine)
		const eventId = (key: string) => anchor(doorId, 'data', { event: key }).event!
		// key 是元素 ID（D323）：改 key 不改變對照。
		expect(lifecycleAnchorTable(index, doorId)).toEqual({
			events: Object.fromEntries([
				[eventId('denied'), [{ nodeId: r0, nodeKind: 'rule', kind: 'condition' }]],
				[eventId('granted'), [{ nodeId: r0, nodeKind: 'rule', kind: 'condition' }]],
				[eventId('open'), [{ nodeId: r1, nodeKind: 'rule', kind: 'permission' }, { nodeId: r1, nodeKind: 'rule', kind: 'invariant' }, { nodeId: r3, nodeKind: 'rule', kind: 'data' }]],
			].sort(([a], [b]) => a! < b! ? -1 : 1)),
			states: { [anchor(doorId, 'invariant', { state: 'opened' }).state!]: [{ nodeId: r2, nodeKind: 'rule', kind: 'invariant' }] },
		})
		// D242、D248：event 錨點的 permission、invariant，state 錨點的 invariant；condition、data 不行。
		expect(anchorsOnLifecycle(index, doorId).filter(entry => isDerivableAnchor(entry.anchor)).map(entry => [entry.nodeId, entry.anchor.kind, entry.anchor.event ?? entry.anchor.state])).toEqual([
			[r1, 'permission', eventId('open')], [r1, 'invariant', eventId('open')], [r2, 'invariant', anchor(doorId, 'invariant', { state: 'opened' }).state],
		])
		// 已軟刪除的 Rule 照樣列在 anchorsOnLifecycle（標 deleted），不列在錨點對照。
		await softDelete(engine, 'rule', r3)
		const after = await indexOf(engine)
		expect(lifecycleAnchorTable(after, doorId).events[eventId('open')]).toEqual([{ nodeId: r1, nodeKind: 'rule', kind: 'permission' }, { nodeId: r1, nodeKind: 'rule', kind: 'invariant' }])
		expect(anchorsOnLifecycle(after, doorId).filter(entry => entry.deleted).map(entry => entry.nodeId)).toEqual([r3])
	})

	it('handles event and state names that Object.prototype also has (constructor, toString, hasOwnProperty, valueOf)', async () => {
		const { engine } = await setup()
		const model = { kind: 'fsm', id: 'proto', initial: 'valueOf', states: { valueOf: { on: { constructor: 'toString' } }, toString: { on: { hasOwnProperty: 'valueOf' } } } }
		const protoId = await createLifecycle(engine, lifecycle(model, { constructor: { condition: true } }, '原型'))
		const lifecycleFile = `semantic/lifecycles/${protoId}.json`
		const constructorId = anchor(protoId, 'data', { event: 'constructor' }).event!
		expect(pick(await validate(engine))).toEqual([['advisory', 'lifecycle.condition_event_unanchored', lifecycleFile, `/machines/${docs.get(protoId)!.root}/events/${constructorId}/condition`]])
		const feature = await featureWithRules(engine, { title: '原型', summary: '名稱和 prototype 同名' }, [
			{ statement: [{ text: '條件' }], anchors: [anchor(protoId, 'condition', { event: 'constructor' })], ...(() => {
				const data = localTableData(createUuidV7Generator(), ['yes', 'no'], [{ event: constructorId }])
				return { expression: data.expression, decisionTable: data.decisionTable } as Record<string, unknown>
			})() } as never,
			{ statement: [{ text: '狀態和權限' }], anchors: [anchor(protoId, 'invariant', { state: 'toString' }), anchor(protoId, 'permission', { event: 'hasOwnProperty' }), anchor(protoId, 'condition', { event: 'hasOwnProperty' })] },
		])
		const [r0, r1] = feature.rules as [string, string]
		// hasOwnProperty 沒有標成條件事件；constructor 有。
		expect(pick(await validate(engine))).toEqual([['error', 'anchor.not_condition_event', ruleFile(r1), '/anchors/2/event']])
		const table = lifecycleAnchorTable(await indexOf(engine), protoId)
		const hasOwn = anchor(protoId, 'data', { event: 'hasOwnProperty' }).event!
		expect(table.events[constructorId]).toEqual([{ nodeId: r0, nodeKind: 'rule', kind: 'condition' }])
		expect(table.events[hasOwn]).toEqual([{ nodeId: r1, nodeKind: 'rule', kind: 'permission' }, { nodeId: r1, nodeKind: 'rule', kind: 'condition' }])
		expect(table.states[anchor(protoId, 'invariant', { state: 'toString' }).state!]).toEqual([{ nodeId: r1, nodeKind: 'rule', kind: 'invariant' }])
		// 沒有錨點的 key 查不到繼承來的東西。
		expect(table.events.toString).toBeUndefined()
		expect(table.states.valueOf).toBeUndefined()
		expect(Object.keys(table.events).sort()).toEqual([constructorId, hasOwn].sort())
	})
})
