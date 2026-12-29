import { readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { revisionForBytes } from '../src/persistence/file-native'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { clearSnapshotDigestCache } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext, buildHandoffMaterials, coverageWithDecisions, DEFAULT_HANDOFF_LIMIT, HANDOFF_AUTHORITY_STATEMENT, handoffItemContent, HandoffRequestError, handoffUri, MAX_HANDOFF_LIMIT, pageHandoffItems, parseHandoffUri, pinHandoffScope, type HandoffContext, type HandoffItem } from '../src/platform/handoff/context'
import { expandHandoffScope, HandoffScopeError } from '../src/platform/handoff/expansion'
import { normalizeMaterials, SPEC_MATERIALS, type SpecMaterial } from '../src/platform/handoff/materials'
import { compareHandoffPins, handoffContextId, hasPinChanges, type HandoffSource } from '../src/platform/handoff/pinned'
import { computeHandoffReadiness, expandedDefinitionHolders, handoffAnchorIds, type HandoffThread, type ReadinessEntry } from '../src/platform/handoff/readiness'
import { bindDecision, knownContradictionsIn, waiverEvaluator, type KnownContradiction } from '../src/platform/handoff/waivers'
import { pinDigestOf, pinDigests } from '../src/platform/impact/semantic-diff'
import type { DecisionBinding } from '../src/platform/reviews/decision-binding'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { CHECK_LIMITS_DEFAULT, setCheckLimits } from '../src/platform/semantic/check-limits'
import { clearCoverageCaches, type CoverageFinding, type CoverageGap } from '../src/platform/semantic/coverage'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { clearNameCache } from '../src/platform/semantic/names'
import type { CoverageGapKind } from '../src/platform/workspace/settings'
import { EXAMPLE_ROW_KIND, PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { expressionWorkspace, indexOf, revisionOf, stored, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'
import { softDelete, updateRule } from './support/semantic'

// 驗收依據（W-03h1，docs/plan/phase-1.md 的 W-03h1 列和 P1-16；18 §2、§2.1，01 §3，11 §7.4）。這個檔案是核心（`src/platform/handoff/`）
// 的單元測試；變更集的預覽、專案狀態的讀取規則、留言串從資料庫和歸檔讀出來、MCP 工具和 HTTP 路由在 platform-projects-handoff.test.ts。
// (1) 範圍展開：18 §2 第 0、1 步，§2.1「`constrains` 加進來的 Rule 和範圍內的 Rule 一樣展開，所屬的 Feature 只列參照」（D336）；
//     Rule、Scenario 當範圍往外一步（D389）；Lifecycle 當範圍（D262）。已軟刪除的不進交接（D58）。
// (2) `pinned` 和過期：範圍內每個節點一筆 revision 和 digest（D281）；例子表一列一個 digest、只有那一列過期（D357）；節點清單不同也算
//     過期（18 §2.1）；只改不算進 digest 的欄位、和交接無關的修改不過期。
// (3) `readiness`：範圍內有還沒定案的阻擋性留言串、unique 表有矛盾 → `blocking` 不是空的；未完成和檢查沒有完成只在 `advisory`
//     （D265、D276）；`eventPath` 走不通是已知矛盾（11 §7.5）；guard 永遠成立、永遠不成立的種類（D388）；失效的關聯（01 §3）；留言串
//     算哪些（D387）；覆蓋缺口預設不擋（D90）。
// (4) 輸出：`items[] { ref, kind, title, summary, uri }`、Rule 的證據帶種類、層級、主張和假設（D264、D312）、`decisions[]`（D76）、
//     結構化內容是權威（D261）、`provenance`、`uri` 和分頁（D78）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearSnapshotDigestCache()
	clearDerivedPathsCache()
	clearCoverageCaches()
	clearNameCache()
})

type Ids = Readonly<Record<string, string>>
type Workspace = Readonly<{ engine: FileNativePersistence; root: string; ids: Ids }>

/** 門：closed —open→ opened —close→ closed；opened —lock→ locked —unlock→ opened。`denied` 是條件事件（留在 closed）。 */
const DOOR = { subject: { title: '門', summary: '開、關、鎖' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened', denied: 'closed' } }, opened: { on: { close: 'closed', lock: 'locked' } }, locked: { on: { unlock: 'opened' } } } }, events: { denied: { condition: true } } }
const ALARM = { subject: { title: '警報', summary: '設定和解除' }, model: { kind: 'fsm', id: 'alarm', initial: 'off', states: { off: { on: { arm: 'armed' } }, armed: { on: { disarm: 'off' } } } } }

/** 超過 `define()` 預算的合成（和 event-paths.test.ts 的 ring 相同）。 */
function ringModel(size: number): Record<string, unknown> {
	const members: Record<string, string> = {}
	const events: Record<string, unknown> = {}
	for (let index = 0; index < size; index++) members[`m${index}`] = 'toggle'
	for (let index = 0; index < size; index++) events[`e${index}`] = [{ member: `m${index}`, event: 'flip' }, { member: `m${(index + 1) % size}`, event: 'flip' }]
	return { kind: 'composition', id: 'ring', defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } }, members, events }
}

/** 角色（名詞 role：admin、guest）× 允許的 unique 表。 */
const roleTable = (key: string, rules: JsonObject[], extra: JsonObject = {}): JsonObject => ({ key, inputs: ['role'], outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }], hitPolicy: 'unique', rules, ...extra })
const ADMIN = { key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }
const GUEST = { key: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }
const ADMIN_NO = { key: 'adminNo', when: { role: 'admin' }, then: { allowed: 'no' } }

const rule = (alias: string, parent: string, statement: string, extra: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent, statement, ...extra } })
const scenario = (alias: string, title: string, demonstrates: readonly string[], extra: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'scenario', alias, data: { title, when: ['使用者刷卡'], then: ['門打開'], demonstrates: [...demonstrates], ...extra } })

const ACCESS_ROWS: readonly JsonObject[] = [
	{ title: '管理員', source: 'requirement', values: { role: 'admin' }, expect: { 'access.allowed': 'yes' } },
	{ title: '訪客', source: 'requirement', values: { role: 'guest' }, expect: { 'access.allowed': 'no' } },
]
const accessExamples = (rows: readonly JsonObject[] = ACCESS_ROWS): JsonObject => ({ inputs: ['role'], expects: ['access.allowed'], rows: rows as JsonObject[] })

/**
 * 門禁（Feature f）：r1 錨定在門的 `locked`（invariant）、r2 是通過檢查的決策表、r3 只有文字。共用政策（Feature c）：c1 `constrains` 門禁並
 * 錨定在警報上、c2 `constrains` r2、c3 和門禁無關。另一個 Feature x：x1 是有矛盾的 unique 表。Scenario：s1 示範 r1（帶 `eventPath`）、
 * s2 示範門禁（步驟引用名詞、帶範例資料）、s3 示範 c1、s4 示範 r3 和 x1、s5 示範 r2（帶例子表）。Story：st 的動機是門禁，st2 是共用政策。
 */
async function doorWorkspace(extra: readonly SemanticOperation[] = []): Promise<Workspace> {
	const { engine, root } = await expressionWorkspace(cleanup)
	const fixture = await engine.collection('fixture').create({ name: '管理員', value: 'admin' })
	const result = await write(engine, [
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(DOOR as never) },
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:alarm', data: keyViewOf(ALARM as never) },
		{ op: 'create', kind: 'noun', alias: 'tmp:role', data: { key: 'role', title: '角色', definition: '使用者的角色。', type: { type: 'enum', values: ['admin', 'guest'] } } },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門禁', summary: '誰能開門。' } },
		rule('tmp:r1', 'tmp:f', '鎖上的門不能直接打開。', { anchors: [{ lifecycleId: 'tmp:door', state: 'locked', kind: 'invariant' }] }),
		rule('tmp:r2', 'tmp:f', '管理員可以開門，訪客不行。', { decisionTable: roleTable('access', [ADMIN, GUEST]) }),
		rule('tmp:r3', 'tmp:f', '刷卡要留下紀錄。'),
		{ op: 'create', kind: 'feature', alias: 'tmp:c', data: { title: '共用政策', summary: '每個功能都要遵守。' } },
		rule('tmp:c1', 'tmp:c', '警報設定時不能開門。', { constrains: ['tmp:f'], anchors: [{ lifecycleId: 'tmp:alarm', state: 'armed', kind: 'invariant' }] }),
		rule('tmp:c2', 'tmp:c', '權限的判斷要能稽核。', { constrains: ['tmp:r2'] }),
		rule('tmp:c3', 'tmp:c', '介面要有繁體中文。'),
		{ op: 'create', kind: 'feature', alias: 'tmp:x', data: { title: '訪客登記', summary: '訪客的資料。' } },
		rule('tmp:x1', 'tmp:x', '登記過的訪客才能進門。', { decisionTable: roleTable('visitor', [ADMIN, ADMIN_NO, GUEST]) }),
		scenario('tmp:s1', '開門再鎖上', ['tmp:r1'], { eventPath: { lifecycleId: 'tmp:door', events: ['open', 'lock'] } }),
		scenario('tmp:s2', '管理員開門', ['tmp:f'], { given: ['{{ref:role}}是管理員'], fixtures: [fixture.id] }),
		scenario('tmp:s3', '警報中刷卡', ['tmp:c1']),
		scenario('tmp:s4', '訪客刷卡', ['tmp:r3', 'tmp:x1']),
		scenario('tmp:s5', '依角色開門', ['tmp:r2'], { examples: accessExamples() }),
		{ op: 'create', kind: 'story', alias: 'tmp:st', data: { title: '管好出入口', actor: '管理員', goal: '控制誰能進門', value: '辦公室安全', motivates: ['tmp:f'] } },
		{ op: 'create', kind: 'story', alias: 'tmp:st2', data: { title: '一致的政策', actor: '法遵', goal: '每個功能遵守同一套規定', value: '稽核通過', motivates: ['tmp:c'] } },
		...extra,
	])
	return { engine, root, ids: { ...Object.fromEntries(Object.entries(result.aliases).map(([alias, id]) => [alias.slice(4), id])), fx: fixture.id } }
}

const MAIN: HandoffSource = { branch: 'main' }
const fileRevision = (root: string) => (file: string): string | undefined => {
	try {
		return revisionForBytes(readFileSync(join(root, file)))
	}
	catch {
		return undefined
	}
}

type ContextOptions = Readonly<{ source?: HandoffSource; threads?: readonly HandoffThread[]; gapsBlock?: boolean; blockingCoverageGaps?: readonly CoverageGapKind[]; gitCommit?: string; asked?: (readonly string[])[]; base?: Parameters<typeof buildHandoffContext>[0]['base']; settingsUnreadable?: string }>

async function context(workspace: Workspace, scope: string, options: ContextOptions = {}): Promise<HandoffContext> {
	return buildHandoffContext({
		index: await indexOf(workspace.engine),
		policy: PRODUCT_IMPACT_POLICY,
		source: options.source ?? MAIN,
		scope,
		gitCommit: options.gitCommit ?? 'commit-1',
		revisionOf: fileRevision(workspace.root),
		threads: async (anchorIds) => {
			options.asked?.push(anchorIds)
			return options.threads ?? []
		},
		...(options.gapsBlock === undefined ? {} : { gapsBlock: options.gapsBlock }),
		...(options.blockingCoverageGaps === undefined ? {} : { blockingCoverageGaps: new Set(options.blockingCoverageGaps) }),
		...(options.base === undefined ? {} : { base: options.base }),
		...(options.settingsUnreadable === undefined ? {} : { settingsUnreadable: options.settingsUnreadable }),
	})
}

async function pins(workspace: Workspace, scope: string, source: HandoffSource = MAIN, gitCommit = 'commit-1') {
	return pinHandoffScope({ index: await indexOf(workspace.engine), policy: PRODUCT_IMPACT_POLICY, source, scope, gitCommit, revisionOf: fileRevision(workspace.root) })
}

const sorted = (list: readonly string[]) => [...list].sort()
/** ID 換回測試裡的名字（看得懂的期望值）。 */
const namer = (ids: Ids) => {
	const names = new Map(Object.entries(ids).map(([name, id]) => [id, name]))
	// readiness 的項目可以不屬於節點（D483 (5)）：這些夾具的項目都有 `node`，沒有時寫成 `-`。
	return (id: string | undefined) => id === undefined ? '-' : names.get(id) ?? id
}
const brief = (entries: readonly ReadinessEntry[], name: (id: string | undefined) => string) => entries.map(entry => [entry.kind, entry.finding.code, name(entry.finding.node), entry.finding.path])
/** 不看帶進來的 Lifecycle 自己的診斷：門、警報的事件和狀態沒有寫敘述，W-03h3 起它們也在範圍裡（另有專門的測試）。 */
const besidesLifecycles = <Row extends readonly unknown[]>(rows: readonly Row[]): Row[] => rows.filter(row => !['door', 'alarm', 'ring'].includes(row[2] as string))
const exampleRows = async (engine: FileNativePersistence, id: string) => ((await stored(engine, 'scenario', id)).examples as JsonObject & { rows: (JsonObject & { id: string; title: string })[] }).rows

async function scopeError(run: () => unknown): Promise<string> {
	try {
		await run()
	}
	catch (error) {
		if (error instanceof HandoffScopeError) return error.code
		throw error
	}
	throw new Error('expected a HandoffScopeError')
}

function requestError(run: () => unknown): string {
	try {
		run()
	}
	catch (error) {
		if (error instanceof HandoffRequestError) return error.code
		throw error
	}
	throw new Error('expected a HandoffRequestError')
}

const thread = (id: string, anchor: HandoffThread['anchor'], patch: Partial<HandoffThread> = {}): HandoffThread => ({ id, kind: 'review', anchor, state: 'open', blocking: true, changeSetId: null, ...patch })

describe('scope expansion (W-03h1 acceptance 1; 18 §2 steps 0 and 1, §2.1; D336, D389)', () => {
	it('expands a Feature to its Rules, the Scenarios that demonstrate them, and the Rules that constrain them; the rest is listed by reference', async () => {
		const workspace = await doorWorkspace()
		const { ids } = workspace
		const name = namer(ids)
		const built = await context(workspace, ids.f!)
		expect(built.scope).toEqual({ ref: ids.f, kind: 'feature', title: '門禁' })
		// 順序：範圍節點、它的 Rule（照 rank）、`constrains` 加進來的 Rule（照 ID）、Scenario（照 ID）。
		const byId = (names: readonly string[]) => sorted(names.map(item => ids[item]!)).map(name)
		expect(built.items.map(item => [name(item.ref), item.kind, item.role])).toEqual([
			['f', 'feature', 'scope'],
			['r1', 'rule', 'expanded'],
			['r2', 'rule', 'expanded'],
			['r3', 'rule', 'expanded'],
			...byId(['c1', 'c2']).map(item => [item, 'rule', 'constraint']),
			...byId(['s1', 's2', 's4', 's5']).map(item => [item, 'scenario', 'expanded']),
		])
		// c1、c2 所屬的 Feature 只列參照，它的其他 Rule（c3）、它的 Story（st2）和只示範 c1 的 Scenario（s3）都不進來（18 §2.1、D336）。
		const listed = new Set([...built.items.map(item => item.ref), ...built.references.map(reference => reference.ref), ...built.stories.map(story => story.ref), ...built.fixtures.map(fixture => fixture.ref)])
		for (const outside of ['c3', 's3', 'st2', 'x']) expect(listed.has(ids[outside]!), outside).toBe(false)
		expect(built.items.filter(item => item.kind === 'rule').map(item => [name(item.ref), name(item.parent!)])).toEqual([['r1', 'f'], ['r2', 'f'], ['r3', 'f'], ...byId(['c1', 'c2']).map(item => [item, 'c'])])
		// 只列參照的節點：關係和結構性引用的目標（`constrains` 的 Rule 所屬的 Feature、範圍外的 Rule）。Lifecycle 整份帶進來、名詞展開
		// （W-03h3），不在這裡。
		const references = new Map(built.references.map(reference => [name(reference.ref), { kind: reference.kind, title: reference.title, relations: reference.relations, from: reference.from.map(name).sort() }]))
		expect([...references.keys()].sort()).toEqual(['c', 'x1'])
		expect(built.lifecycles.map(lifecycle => [name(lifecycle.ref), lifecycle.title, lifecycle.from.map(name).sort()])).toEqual([['door', '門', ['r1', 's1']], ['alarm', '警報', ['c1']]])
		expect(built.nouns.map(noun => [name(noun.ref), noun.title, noun.from.map(name).sort()])).toEqual([['role', '角色', ['r2', 's2', 's5']]])
		expect(references.get('c')).toEqual({ kind: 'feature', title: '共用政策', relations: ['parent'], from: ['c1', 'c2'] })
		expect(references.get('x1')).toEqual({ kind: 'rule', title: '登記過的訪客才能進門。', relations: ['demonstrates'], from: ['s4'] })
		// 動機 Story 的摘要（第 1 步）和引用到的範例資料（D91）。
		expect(built.stories).toEqual([{ ref: ids.st, title: '管好出入口', actor: '管理員', goal: '控制誰能進門', value: '辦公室安全', motivates: [ids.f], uri: expect.any(String) }])
		expect(built.fixtures).toEqual([{ ref: ids.fx, name: '管理員', from: [ids.s2], uri: expect.any(String) }])
	})

	it('lists the resource that holds a referenced formula, field or enum value, never the element itself (11 §2.1, D323)', async () => {
		const money = { type: 'money', currency: 'TWD', scale: 0, min: '0' }
		const workspace = await doorWorkspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:amount', data: { key: 'amount', title: '金額', definition: '門禁卡的押金。', type: money } },
			rule('tmp:x2', 'tmp:x', '手續費是 50 元。', { expression: { formulas: { fee: { title: '手續費', type: money, expression: { literal: { type: 'money', currency: 'TWD', value: '50' } } } } } }),
			rule('tmp:r4', 'tmp:f', '押金加手續費。', { expression: { formulas: { total: { title: '總額', type: money, expression: { op: 'add', args: [{ noun: 'amount' }, { formula: 'fee' }] } } } } }),
		])
		const { engine, ids } = workspace
		const built = await context(workspace, ids.f!)
		const index = await indexOf(engine)
		// 每個參照都是一份資源，用它的 uri 讀得到內容。
		for (const reference of built.references) expect(await handoffItemContent(index, reference.ref), reference.ref).toBeDefined()
		expect(built.references.find(reference => reference.ref === ids.x2)).toMatchObject({ kind: 'rule', title: '手續費是 50 元。', from: [ids.r4] })
		// 名詞展開進 `nouns[]`（W-03h3，D362），不再只列參照。
		expect(built.references.some(reference => reference.kind === 'noun')).toBe(false)
		expect(built.nouns.find(noun => noun.ref === ids.amount)).toMatchObject({ key: 'amount', title: '金額', from: [ids.r4] })
		// 例子表的值引用名詞的 enum 值：列的是名詞。
		expect(built.nouns.find(noun => noun.ref === ids.role)!.from).toContain(ids.s5)
	})

	it('leaves soft-deleted Rules and Scenarios out, and refuses a scope that is missing, deleted or of another kind (D58)', async () => {
		const workspace = await doorWorkspace()
		const { engine, ids } = workspace
		await softDelete(engine, 'rule', ids.r3!)
		await softDelete(engine, 'scenario', ids.s1!)
		await softDelete(engine, 'rule', ids.c2!)
		const index = await indexOf(engine)
		const expanded = new Set(expandHandoffScope(index, ids.f!).nodes.map(node => node.id))
		for (const gone of ['r3', 's1', 'c2']) expect(expanded.has(ids[gone]!), gone).toBe(false)
		// s4 示範的 r3 刪掉了，它還示範 x1（範圍外），所以不再屬於門禁。
		expect(expanded.has(ids.s4!)).toBe(false)
		expect(sorted([...expanded])).toEqual(sorted(['f', 'r1', 'r2', 'c1', 's2', 's5'].map(item => ids[item]!)))

		expect(await scopeError(() => expandHandoffScope(index, '019a0000-0000-7000-8000-000000000000'))).toBe('handoff.scope_not_found')
		expect(await scopeError(() => expandHandoffScope(index, ids.r3!))).toBe('handoff.scope_deleted')
		// 名詞、Story、範例資料不是交接的範圍（18 §2「輸入」：一個 Feature、Rule、Scenario 或一份 Lifecycle）。
		for (const other of ['role', 'st', 'fx']) expect(await scopeError(() => expandHandoffScope(index, ids[other]!)), other).toBe('handoff.scope_kind')
		// 所屬的 Feature 已軟刪除的 Rule 實際上也算已刪除（11 §2〔推得：D58、D321〕）。
		await softDelete(engine, 'feature', ids.x!)
		expect(await scopeError(async () => expandHandoffScope(await indexOf(engine), ids.x1!))).toBe('handoff.scope_deleted')
	})

	it('takes a Rule or a Scenario one step out (D389)', async () => {
		const workspace = await doorWorkspace()
		const { ids } = workspace
		const name = namer(ids)
		// Rule：示範它的 Scenario 和 `constrains` 它的 Rule；所屬的 Feature 只列參照，帶動機 Story 的摘要。
		const ofRule = await context(workspace, ids.r2!)
		expect(ofRule.items.map(item => [name(item.ref), item.role])).toEqual([['r2', 'scope'], ['c2', 'constraint'], ['s5', 'expanded']])
		expect(sorted(ofRule.references.map(reference => name(reference.ref)))).toEqual(['c', 'f'])
		expect(ofRule.nouns.map(noun => name(noun.ref))).toEqual(['role'])
		expect(ofRule.references.find(reference => reference.ref === ids.f)).toMatchObject({ kind: 'feature', relations: ['parent'], from: [ids.r2] })
		expect(ofRule.stories.map(story => name(story.ref))).toEqual(['st'])
		// 同一個 Feature 的其他 Rule 不進來。
		expect(ofRule.pinned.nodes).toEqual(sorted([ids.r2!, ids.c2!, ids.s5!]))

		// Scenario：它示範的 Rule；Rule 所屬的 Feature 只列參照。
		const ofScenario = await context(workspace, ids.s4!)
		expect(ofScenario.items.map(item => [name(item.ref), item.role])).toEqual([['s4', 'scope'], ...sorted([ids.r3!, ids.x1!]).map(id => [name(id), 'expanded'])])
		expect(sorted(ofScenario.references.map(reference => name(reference.ref)))).toEqual(['f', 'x'])
		expect(ofScenario.nouns.map(noun => name(noun.ref))).toEqual(['role'])
		// 直接示範 Feature 的 Scenario：Feature 只列參照，不把整個 Feature 展開。
		const ofFeatureScenario = await context(workspace, ids.s2!)
		expect(ofFeatureScenario.items.map(item => name(item.ref))).toEqual(['s2'])
		expect(ofFeatureScenario.references.find(reference => reference.ref === ids.f)).toMatchObject({ relations: ['demonstrates'] })
	})

	it('takes a Lifecycle to the Rules anchored on it and expands their Features (18 §2 step 0, D262)', async () => {
		const workspace = await doorWorkspace()
		const { ids } = workspace
		const name = namer(ids)
		const ofDoor = await context(workspace, ids.door!)
		expect(ofDoor.scope).toEqual({ ref: ids.door, kind: 'lifecycle', title: '門' })
		expect(ofDoor.items.slice(0, 5).map(item => [name(item.ref), item.kind, item.role])).toEqual([['door', 'lifecycle', 'scope'], ['f', 'feature', 'expanded'], ['r1', 'rule', 'expanded'], ['r2', 'rule', 'expanded'], ['r3', 'rule', 'expanded']])
		expect(sorted(ofDoor.items.map(item => item.ref))).toEqual(sorted(['door', 'f', 'r1', 'r2', 'r3', 'c1', 'c2', 's1', 's2', 's4', 's5'].map(item => ids[item]!)))
		// 警報：錨定在它上面的是共用政策的 c1，展開的是共用政策（c1 到 c3 和示範它們的 s3），不是門禁。
		const ofAlarm = await context(workspace, ids.alarm!)
		expect(sorted(ofAlarm.items.map(item => name(item.ref)))).toEqual(['alarm', 'c', 'c1', 'c2', 'c3', 's3'])
		expect(ofAlarm.stories.map(story => name(story.ref))).toEqual(['st2'])
	})
})

describe('pinned and staleness (W-03h1 acceptance 1 to 3; 18 §2.1, D281, D357)', () => {
	it('pins one revision and digest per node in scope, one digest per example row, and the Stories and example data it summarizes', async () => {
		const workspace = await doorWorkspace()
		const { engine, ids } = workspace
		const built = await context(workspace, ids.f!)
		const digests = pinDigests(await indexOf(engine), PRODUCT_IMPACT_POLICY)
		const rows = await exampleRows(engine, ids.s5!)
		expect(rows).toHaveLength(2)
		const nodes = ['f', 'r1', 'r2', 'r3', 'c1', 'c2', 's1', 's2', 's4', 's5'].map(item => ids[item]!)
		expect(built.pinned.nodes).toEqual(sorted(nodes))
		expect(built.pinned.gitCommit).toBe('commit-1')
		// 整份帶進來的 Lifecycle、展開的名詞和定義各一筆（W-03h3；另見「structured content」那一組）。
		const access = ((await stored(engine, 'rule', ids.r2!)).decisionTable as JsonObject).id as string
		expect(built.pinned.resources.map(resource => resource.ref)).toEqual(sorted([...nodes, ids.st!, ids.fx!, ...rows.map(row => row.id), ids.door!, ids.alarm!, ids.role!, access]))
		const kinds: Readonly<Record<string, string>> = { f: 'feature', r1: 'rule', c1: 'rule', s5: 'scenario', st: 'story', fx: 'fixture', door: 'lifecycle', role: 'noun' }
		for (const [item, kind] of Object.entries(kinds)) {
			const pinned = built.pinned.resources.find(resource => resource.ref === ids[item])!
			expect(pinned, item).toEqual({ ref: ids[item], kind, digest: digests.get(ids[item]!), revision: await revisionOf(engine, kind, ids[item]!) })
		}
		// 例子列：`holder` 是它的 Scenario，沒有自己的 revision（它在 Scenario 的檔案裡）。
		for (const row of rows) expect(built.pinned.resources.find(resource => resource.ref === row.id)).toEqual({ ref: row.id, kind: EXAMPLE_ROW_KIND, digest: digests.get(row.id), holder: ids.s5 })
		expect(new Set(built.pinned.resources.map(resource => resource.digest)).size).toBe(built.pinned.resources.length)
		// 只列參照的節點不 pin。
		for (const reference of built.references) expect(built.pinned.resources.some(resource => resource.ref === reference.ref)).toBe(false)
		expect(built.contextId).toBe(handoffContextId(MAIN, ids.f!, built.pinned))
		expect(built.contextId).toMatch(/^hc1-[0-9a-f]{32}$/u)
	})

	it('says what is wrong with a decision table that was broken outside specdesk instead of failing (18 §2)', async () => {
		const workspace = await doorWorkspace()
		const access = ((await stored(workspace.engine, 'rule', workspace.ids.r2!)).decisionTable as JsonObject).id as string
		const file = join(workspace.root, `semantic/rules/${workspace.ids.r2!}.json`)
		const rule = JSON.parse(readFileSync(file, 'utf8')) as { decisionTable: JsonObject }
		for (const broken of [{ ...rule.decisionTable, inputs: undefined }, { ...rule.decisionTable, inputs: [] }]) {
			writeFileSync(file, JSON.stringify({ ...rule, decisionTable: broken }))
			clearDerivedIndexCache()
			const content = await handoffItemContent(await indexOf(workspace.engine), access)
			expect(content!.diagnostics.map(item => (item as { level?: string }).level)).toContain('invalid')
			expect(content).not.toHaveProperty('analysis')
		}
	})

	it('goes stale when a pinned digest changes, and names what changed (D281)', async () => {
		const workspace = await doorWorkspace()
		const { engine, ids } = workspace
		const before = await pins(workspace, ids.f!)
		await updateRule(engine, ids.r3!, data => ({ ...data, statement: [{ text: '刷卡要留下紀錄，保存一年。' }] }))
		const after = await pins(workspace, ids.f!, MAIN, 'commit-2')
		expect(after.contextId).not.toBe(before.contextId)
		const changes = compareHandoffPins(before.pinned, after.pinned)
		expect(changes).toEqual({ nodes: { added: [], removed: [] }, resources: { changed: [{ ref: ids.r3, kind: 'rule' }], added: [], removed: [] } })
		expect(hasPinChanges(changes)).toBe(true)
	})

	it('stays current when only fields outside the digest change, when unrelated content changes, and across commits (D281, D321)', async () => {
		const workspace = await doorWorkspace()
		const { engine, ids } = workspace
		const before = await pins(workspace, ids.f!)
		// notes 不屬於規格（D69）：revision 變了，digest 沒有變。
		await updateRule(engine, ids.r3!, data => ({ ...data, notes: '和總務確認過。' }))
		// 範圍外的 Rule（c3 屬於只列參照的 Feature）和另一個 Feature。
		await updateRule(engine, ids.c3!, data => ({ ...data, statement: [{ text: '介面要有繁體中文和英文。' }] }))
		await write(engine, [{ op: 'create', kind: 'feature', data: { title: '停車場', summary: '車位。' } }])
		const after = await pins(workspace, ids.f!, MAIN, 'commit-2')
		expect(after.contextId).toBe(before.contextId)
		expect(hasPinChanges(compareHandoffPins(before.pinned, after.pinned))).toBe(false)
		const revision = (pinned: typeof before.pinned) => pinned.resources.find(resource => resource.ref === ids.r3)!.revision
		expect(revision(after.pinned)).not.toBe(revision(before.pinned))
		expect(after.pinned.gitCommit).toBe('commit-2')
		// 來源或範圍不同是另一份交接。
		expect((await pins(workspace, ids.f!, { changeSetId: 'cs-1' })).contextId).not.toBe(before.contextId)
		expect((await pins(workspace, ids.f!, { branch: 'release' })).contextId).not.toBe(before.contextId)
	})

	it('goes stale when the expanded node list differs, even though no pinned digest changed (acceptance 2; 18 §2.1)', async () => {
		const workspace = await doorWorkspace()
		const { engine, ids } = workspace
		const before = await pins(workspace, ids.f!)
		const added = (await write(engine, [scenario('tmp:new', '忘記帶卡', [ids.r3!])])).aliases['tmp:new']!
		const grown = await pins(workspace, ids.f!)
		expect(grown.contextId).not.toBe(before.contextId)
		expect(compareHandoffPins(before.pinned, grown.pinned)).toEqual({ nodes: { added: [added], removed: [] }, resources: { changed: [], added: [{ ref: added, kind: 'scenario' }], removed: [] } })
		// 一條 Rule 改成 `constrains` 門禁：清單多了它。
		await updateRule(engine, ids.c3!, data => ({ ...data, constrains: [ids.f!] }))
		const constrained = await pins(workspace, ids.f!)
		expect(compareHandoffPins(grown.pinned, constrained.pinned).nodes).toEqual({ added: [ids.c3], removed: [] })
		// 軟刪除：清單少了它。
		await softDelete(engine, 'scenario', ids.s1!)
		const shrunk = await pins(workspace, ids.f!)
		expect(compareHandoffPins(constrained.pinned, shrunk.pinned)).toEqual({ nodes: { added: [], removed: [ids.s1] }, resources: { changed: [], added: [], removed: [{ ref: ids.s1, kind: 'scenario' }] } })
	})

	it('keeps one digest per example row: changing a row makes only that row stale (acceptance 3; D357)', async () => {
		const workspace = await doorWorkspace()
		const { engine, ids } = workspace
		const before = await pins(workspace, ids.f!)
		const [admin, guest] = await exampleRows(engine, ids.s5!)
		const update = async (rows: readonly JsonObject[]) => write(engine, [{ op: 'update', id: ids.s5!, data: { title: '依角色開門', when: ['使用者刷卡'], then: ['門打開'], demonstrates: [ids.r2!], examples: accessExamples(rows) } }], { [ids.s5!]: await revisionOf(engine, 'scenario', ids.s5!) })
		// 訪客那一列的期望值改掉（整份取代，列依 `title` 對應，ID 不變）。
		await update([ACCESS_ROWS[0]!, { ...ACCESS_ROWS[1]!, expect: {} }])
		expect((await exampleRows(engine, ids.s5!)).map(row => row.id)).toEqual([admin!.id, guest!.id])
		const changed = await pins(workspace, ids.f!)
		expect(changed.contextId).not.toBe(before.contextId)
		expect(compareHandoffPins(before.pinned, changed.pinned)).toEqual({ nodes: { added: [], removed: [] }, resources: { changed: [{ ref: guest!.id, kind: EXAMPLE_ROW_KIND, holder: ids.s5 }], added: [], removed: [] } })
		// 加一列、拿掉一列：Scenario 自己和其他列的 digest 都不變。
		await update([ACCESS_ROWS[0]!, { title: '訪客第二次', source: 'requirement', values: { role: 'guest' }, expect: { 'access.allowed': 'no' } }])
		const replaced = await pins(workspace, ids.f!)
		const rows = await exampleRows(engine, ids.s5!)
		const fresh = rows.find(row => row.title === '訪客第二次')!
		expect(compareHandoffPins(changed.pinned, replaced.pinned)).toEqual({ nodes: { added: [], removed: [] }, resources: { changed: [], added: [{ ref: fresh.id, kind: EXAMPLE_ROW_KIND, holder: ids.s5 }], removed: [{ ref: guest!.id, kind: EXAMPLE_ROW_KIND, holder: ids.s5 }] } })
	})
})

describe('readiness (W-03h1 acceptance 1; 01 §3, 11 §7.4; D265, D276, D387, D388, D391 to D394)', () => {
	it('blocks on a contradictory unique table in scope, and not on one outside it', async () => {
		const workspace = await doorWorkspace()
		const { ids } = workspace
		const name = namer(ids)
		// 門禁：x1（有矛盾的表）只列參照，不在範圍內。
		const ofFeature = await context(workspace, ids.f!)
		expect(ofFeature.readiness.blocking).toEqual([])
		// s4 示範 x1：x1 在範圍內。
		const ofScenario = await context(workspace, ids.s4!)
		expect(brief(ofScenario.readiness.blocking, name)).toEqual([['knownContradiction', 'decision_table.contradiction', 'x1', '/decisionTable/rules/0']])
		expect(ofScenario.readiness.blocking[0]!.message).toMatch(/\S/u)
		expect(brief((await context(workspace, ids.x!)).readiness.blocking, name)).toEqual([['knownContradiction', 'decision_table.contradiction', 'x1', '/decisionTable/rules/0']])
	})

	it('lists unfinished and check-incomplete findings only under advisory (D265, D276)', async () => {
		// 這個環是照舊的 1,000,000 工作量上限做的「超過上限」的模型（D421 之後預設是 4,000,000）。
		setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: 1_000_000 })
		try {
			const workspace = await doorWorkspace([
				{ op: 'create', kind: 'lifecycle', alias: 'tmp:ring', data: keyViewOf({ subject: { title: '環', summary: '很大的合成' }, model: ringModel(12) } as never) },
				rule('tmp:gap', 'tmp:f', '只有管理員有答案。', { decisionTable: roleTable('partial', [ADMIN]) }),
				scenario('tmp:big', '很長的路', ['tmp:r3'], { eventPath: { lifecycleId: 'tmp:ring', events: ['e0'] } }),
			])
			const { ids } = workspace
			const name = namer(ids)
			const built = await context(workspace, ids.f!)
			expect(built.readiness.blocking).toEqual([])
			expect(besidesLifecycles(brief(built.readiness.advisory, name)).filter(entry => entry[0] !== 'coverageGap').sort()).toEqual([
				['checkIncomplete', 'event_path.replay_incomplete', 'big', '/eventPath'],
				['unfinished', 'decision_table.gap', 'gap', '/decisionTable/rules'],
			])
			// 資訊類的診斷（同樣輸出的重疊）不列。
			expect([...built.readiness.blocking, ...built.readiness.advisory].some(entry => entry.finding.code === 'decision_table.overlap')).toBe(false)
		
		}
		finally {
			setCheckLimits(undefined)
		}
	})

	it('blocks on a hand-written eventPath that cannot be walked (11 §7.5, D261, D276)', async () => {
		const workspace = await doorWorkspace([scenario('tmp:stuck', '關著就鎖', ['tmp:r1'], { eventPath: { lifecycleId: 'tmp:door', events: ['lock'] } })])
		const name = namer(workspace.ids)
		const built = await context(workspace, workspace.ids.f!)
		expect(brief(built.readiness.blocking, name)).toEqual([['knownContradiction', 'event_path.blocked', 'stuck', expect.stringMatching(/^\/eventPath/u)]])
	})

	it('treats a guard that always or never holds as a known contradiction on a complete table, and as unfinished on one with gaps (D263, D388)', async () => {
		const guarded = (key: string, rules: JsonObject[]) => ({ anchors: [{ lifecycleId: 'tmp:door', event: 'denied', kind: 'condition' }], decisionTable: roleTable(key, rules, { guards: [{ event: 'denied', output: 'allowed', values: ['no'] }] }) })
		const workspace = await doorWorkspace([
			// 完整、沒有矛盾：每個角色都允許，所以「被拒絕」永遠不會產生。
			rule('tmp:never', 'tmp:f', '誰都可以進。', guarded('everyone', [ADMIN, { key: 'guest', when: { role: 'guest' }, then: { allowed: 'yes' } }])),
			// 有缺口：只回答了管理員。
			rule('tmp:open', 'tmp:f', '管理員可以進。', guarded('adminOnly', [ADMIN])),
		])
		const name = namer(workspace.ids)
		const built = await context(workspace, workspace.ids.f!)
		expect(brief(built.readiness.blocking, name)).toEqual([['knownContradiction', 'decision_table.guard_never_occurs', 'never', expect.stringMatching(/^\/decisionTable\/guards/u)]])
		expect(brief(built.readiness.advisory, name).filter(entry => entry[2] === 'open' && entry[0] !== 'coverageGap').sort()).toEqual([
			['unfinished', 'decision_table.gap', 'open', '/decisionTable/rules'],
			['unfinished', 'decision_table.guard_never_occurs', 'open', expect.stringMatching(/^\/decisionTable\/guards/u)],
		])
	})

	it('lists every finding, also when several of one kind share a place: two gaps and two contradictions of one table', async () => {
		const workspace = await doorWorkspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:grade', data: { key: 'grade', title: '等級', definition: '使用者的等級。', type: { type: 'enum', values: ['admin', 'guest', 'member'] } } },
			{ op: 'create', kind: 'noun', alias: 'tmp:status', data: { key: 'status', title: '門的狀態', definition: '門現在的狀態。', type: { type: 'enum', values: ['open', 'closed', 'locked'] } } },
			// wide 和 closedNo、wide 和 lockedNo 各矛盾一次（都記在 wide 那一列）；guest 在 closed、locked 和 member 的全部沒有答案（兩個方塊）。
			rule('tmp:many', 'tmp:f', '依等級和門的狀態決定。', { decisionTable: {
				key: 'byGrade',
				inputs: ['grade', 'status'],
				outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }],
				hitPolicy: 'unique',
				rules: [
					{ key: 'wide', when: { grade: 'admin' }, then: { allowed: 'yes' } },
					{ key: 'closedNo', when: { grade: 'admin', status: 'closed' }, then: { allowed: 'no' } },
					{ key: 'lockedNo', when: { grade: 'admin', status: 'locked' }, then: { allowed: 'no' } },
					{ key: 'guestOpen', when: { grade: 'guest', status: 'open' }, then: { allowed: 'yes' } },
				],
			} }),
		])
		const name = namer(workspace.ids)
		const built = await context(workspace, workspace.ids.f!)
		const ofTable = (entries: readonly ReadinessEntry[]) => entries.filter(entry => entry.finding.node === workspace.ids.many && entry.kind !== 'coverageGap')
		expect(brief(ofTable(built.readiness.blocking), name)).toEqual([
			['knownContradiction', 'decision_table.contradiction', 'many', '/decisionTable/rules/0'],
			['knownContradiction', 'decision_table.contradiction', 'many', '/decisionTable/rules/0'],
		])
		expect(brief(ofTable(built.readiness.advisory), name)).toEqual([
			['unfinished', 'decision_table.gap', 'many', '/decisionTable/rules'],
			['unfinished', 'decision_table.gap', 'many', '/decisionTable/rules'],
		])
		// 同一個位置上的幾筆依訊息排，順序固定。
		const messages = [...ofTable(built.readiness.blocking), ...ofTable(built.readiness.advisory)].map(entry => entry.message)
		expect(new Set(messages).size).toBe(4)
		expect(messages).toEqual([...messages.slice(0, 2).sort(), ...messages.slice(2).sort()])
	})

	it('blocks on deny rules that disagree under deny-overrides, as it does on a contradiction under unique (D392)', async () => {
		const workspace = await doorWorkspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:grade', data: { key: 'grade', title: '等級', definition: '使用者的等級。', type: { type: 'enum', values: ['admin', 'guest'] } } },
			// 訪客的兩條 deny 規則給了不同的理由；everyone 在訪客被 deny 蓋過，不算矛盾，在管理員決定結果。
			rule('tmp:two', 'tmp:f', '拒絕時說明理由。', { decisionTable: {
				key: 'denyReasons',
				inputs: ['grade'],
				outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }, { key: 'reason', type: { type: 'enum', values: ['ok', 'closed', 'banned'] } }],
				hitPolicy: 'deny-overrides',
				deny: { output: 'allowed', values: ['no'] },
				rules: [
					{ key: 'everyone', then: { allowed: 'yes', reason: 'ok' } },
					{ key: 'guestClosed', when: { grade: 'guest' }, then: { allowed: 'no', reason: 'closed' } },
					{ key: 'guestBanned', when: { grade: 'guest' }, then: { allowed: 'no', reason: 'banned' } },
				],
			} }),
		])
		const name = namer(workspace.ids)
		const built = await context(workspace, workspace.ids.f!)
		const ofTable = (entries: readonly ReadinessEntry[]) => entries.filter(entry => entry.finding.node === workspace.ids.two && entry.kind !== 'coverageGap')
		expect(brief(ofTable(built.readiness.blocking), name)).toEqual([['knownContradiction', 'decision_table.contradiction', 'two', '/decisionTable/rules/1']])
		expect(ofTable(built.readiness.blocking)[0]!.message).toContain('under the deny-overrides hit policy')
		expect(ofTable(built.readiness.advisory)).toEqual([])
	})

	it('counts a rule that never takes effect as unfinished under first, and only as information under the other hit policies (D276)', async () => {
		const workspace = await doorWorkspace([
			rule('tmp:first', 'tmp:f', '先符合的先算。', { decisionTable: roleTable('firstMatch', [ADMIN, GUEST, { key: 'adminAgain', when: { role: 'admin' }, then: { allowed: 'no' } }], { hitPolicy: 'first' }) }),
			// 訪客的兩條規則裡 deny 的那條蓋過 guestYes：guestYes 不會生效，表沒有缺口也沒有矛盾。
			rule('tmp:deny', 'tmp:f', '拒絕的優先。', { decisionTable: roleTable('denyFirst', [ADMIN, GUEST, { key: 'guestYes', when: { role: 'guest' }, then: { allowed: 'yes' } }], { hitPolicy: 'deny-overrides', deny: { output: 'allowed', values: ['no'] } }) }),
		])
		const { ids } = workspace
		const name = namer(ids)
		const built = await context(workspace, ids.f!)
		const ofTables = (entries: readonly ReadinessEntry[]) => entries.filter(entry => (entry.finding.node === ids.first || entry.finding.node === ids.deny) && entry.kind !== 'coverageGap')
		expect(ofTables(built.readiness.blocking)).toEqual([])
		expect(brief(ofTables(built.readiness.advisory), name)).toEqual([['unfinished', 'decision_table.ineffective_rule', 'first', '/decisionTable/rules/2']])
	})

	it('blocks on a dangling link in scope and lists it under unresolved (01 §3, D58)', async () => {
		const workspace = await doorWorkspace()
		const { engine, ids } = workspace
		const name = namer(ids)
		await softDelete(engine, 'rule', ids.x1!)
		const built = await context(workspace, ids.f!)
		expect(brief(built.readiness.blocking, name)).toEqual([['danglingLink', 'validation.target_deleted', 's4', expect.stringMatching(/^\/demonstrates/u)]])
		expect(built.readiness.blocking[0]!.target).toBe(ids.x1)
		expect(built.unresolved.danglingLinks).toEqual([{ code: 'validation.target_deleted', node: ids.s4, path: built.readiness.blocking[0]!.finding.path, target: ids.x1, message: built.readiness.blocking[0]!.message }])
		// 已刪除的目標不再列成參照。
		expect(built.references.some(reference => reference.ref === ids.x1)).toBe(false)
	})

	it('blocks on a target that does not exist at all, and lists a table check that ran out of budget only under advisory (D110, D276)', async () => {
		// 這兩種診斷在測試的 Workspace 裡做不出來（目標不存在是資料損壞，表要大到超過預算），直接給 readiness 驗證的結果。
		const workspace = await doorWorkspace()
		const { ids } = workspace
		const { expansion, pinned } = await pins(workspace, ids.f!)
		const missing = '01936b3e-7d2a-7c4e-8f00-0000000000ff'
		const diagnostics = [
			{ level: 'error' as const, code: 'validation.target_missing', path: '/demonstrates/0', message: 'The target does not exist.', node: ids.s1!, target: missing },
			{ level: 'advisory' as const, kind: 'checkIncomplete' as const, code: 'decision_table.check_incomplete', path: '/decisionTable', message: 'The analysis ran out of budget.', node: ids.r2! },
			// 範圍外的節點（c3）上的不算。
			{ level: 'error' as const, code: 'validation.target_missing', path: '/constrains/0', message: 'The target does not exist.', node: ids.c3!, target: missing },
		]
		const result = computeHandoffReadiness({ source: MAIN, expansion, pinned, diagnostics, coverage: { gaps: [], findings: [] }, threads: [] })
		expect(result.readiness.blocking).toEqual([{ kind: 'danglingLink', finding: { code: 'validation.target_missing', node: ids.s1, path: '/demonstrates/0' }, message: 'The target does not exist.', target: missing }])
		expect(result.unresolved.danglingLinks).toEqual([{ code: 'validation.target_missing', node: ids.s1, path: '/demonstrates/0', target: missing, message: 'The target does not exist.' }])
		expect(result.readiness.advisory).toEqual([{ kind: 'checkIncomplete', finding: { code: 'decision_table.check_incomplete', node: ids.r2, path: '/decisionTable' }, message: 'The analysis ran out of budget.' }])
	})

	it('blocks on the other validate errors in scope, the ones a merge refuses anyway, as a kind of their own (D393)', async () => {
		// 這些診斷走 specdesk 寫入時進不了長期分支（寫入或 merge 會擋），只有繞過 specdesk 直接改檔案才會出現，直接給 readiness 驗證的結果。
		const workspace = await doorWorkspace()
		const { ids } = workspace
		const { expansion, pinned } = await pins(workspace, ids.f!)
		const diagnostics = [
			// 引用的目標存在，種類不對：不是失效的關聯。
			{ level: 'error' as const, code: 'validation.target_kind', path: '/demonstrates/0', message: 'demonstrates from a scenario names a noun.', node: ids.s1!, target: ids.door! },
			// 同一個位置、同一段訊息，目標不同：各算一筆，`validation[]` 裡靠 target 分得出來。
			{ level: 'error' as const, code: 'validation.target_kind', path: '/demonstrates/0', message: 'demonstrates from a scenario names a noun.', node: ids.s1!, target: ids.r2! },
			// 內容不合 schema。
			{ level: 'error' as const, code: 'semantic.required', path: '/statement', message: 'statement is required.', node: ids.r2! },
			// 同一筆從兩條路進來只算一次。
			{ level: 'error' as const, code: 'semantic.required', path: '/statement', message: 'statement is required.', node: ids.r2! },
			// 不算的：warning（不擋 merge）、範圍外的節點（c3）、沒有節點的（檔案層級）。
			{ level: 'warning' as const, code: 'validation.target_kind', path: '/demonstrates/1', message: 'A deleted source names a noun.', node: ids.s1!, target: ids.door! },
			{ level: 'error' as const, code: 'semantic.required', path: '/statement', message: 'statement is required.', node: ids.c3! },
			{ level: 'error' as const, code: 'validation.off_layout_file', path: '/', message: 'A file is not part of the layout.', file: 'notes.txt' },
		]
		const result = computeHandoffReadiness({ source: MAIN, expansion, pinned, diagnostics, coverage: { gaps: [], findings: [] }, threads: [] })
		const expected = [
			{ code: 'semantic.required', node: ids.r2!, path: '/statement', message: 'statement is required.' },
			{ code: 'validation.target_kind', node: ids.s1!, path: '/demonstrates/0', message: 'demonstrates from a scenario names a noun.', target: ids.door! },
			{ code: 'validation.target_kind', node: ids.s1!, path: '/demonstrates/0', message: 'demonstrates from a scenario names a noun.', target: ids.r2! },
		].sort((a, b) => a.node < b.node ? -1 : a.node > b.node ? 1 : (a.target ?? '') < (b.target ?? '') ? -1 : 1)
		expect(result.readiness.blocking).toEqual(expected.map(({ code, node, path, message, target }) => ({ kind: 'validationError', finding: { code, node, path }, message, ...(target === undefined ? {} : { target }) })))
		expect(result.unresolved.validation).toEqual(expected.map(({ code, node, path, message, target }) => ({ level: 'error', code, node, path, ...(target === undefined ? {} : { target }), message })))
		expect(result.unresolved.danglingLinks).toEqual([])
		expect(result.readiness.advisory).toEqual([])
	})

	it('counts open review threads anchored on what it pins: blocking ones block, the rest are only listed (27 §3, D126, D387, D391)', async () => {
		const workspace = await doorWorkspace()
		const { engine, ids } = workspace
		const [row] = await exampleRows(engine, ids.s5!)
		const threads = [
			thread('t01', { node: ids.r1! }),
			thread('t02', { node: ids.r2! }, { state: 'ready' }),
			thread('t03', { node: ids.r3! }, { blocking: false }),
			thread('t04', { node: ids.s5!, row: row!.id }),
			thread('t05', { resourceId: ids.fx! }),
			thread('t06', { node: ids.st! }),
			// 不算的：已定案、已駁回、屬於別的還開著的變更集、影響確認串、錨定在範圍外的節點（c3）和只列參照的節點（共用政策）。
			thread('t07', { node: ids.r1! }, { state: 'resolved' }),
			thread('t08', { node: ids.r1! }, { state: 'dismissed' }),
			thread('t09', { node: ids.r1! }, { changeSetId: 'cs-other', changeSetState: 'open' }),
			thread('t10', { node: ids.r1! }, { kind: 'impact' }),
			thread('t11', { node: ids.c3! }),
			thread('t11b', { node: ids.c! }),
			// 整份帶進來的 Lifecycle 列進 `pinned`（W-03h3），錨定在它上面的照算（18 §2.1「留言串錨定在 `pinned` 的資源上才算在範圍內」）。
			thread('t12', { node: ids.door! }),
			// 別的變更集的看它的結果（D391）：已經 merge、來源包含那次 merge 的照長期分支上的算；被放棄的、查不到狀態的不算。
			thread('t14', { node: ids.r3! }, { changeSetId: 'cs-merged', changeSetState: 'merged', mergeInSource: true }),
			thread('t15', { node: ids.r1! }, { changeSetId: 'cs-gone', changeSetState: 'abandoned' }),
			thread('t16', { node: ids.r1! }, { changeSetId: 'cs-unknown' }),
			// merge 進別條長期分支、來源還沒有那次 merge 的不算（D394）；沒說包不包含的也當成沒有。
			thread('t17', { node: ids.r1! }, { changeSetId: 'cs-elsewhere', changeSetState: 'merged', mergeInSource: false }),
			thread('t18', { node: ids.r1! }, { changeSetId: 'cs-unsure', changeSetState: 'merged' }),
		]
		const asked: (readonly string[])[] = []
		const built = await context(workspace, ids.f!, { threads, asked })
		// 向留言串服務問的是 pin 的資源：例子列和展開的公式、Predicate、決策表算持有它的節點，不另外問。
		expect(asked).toEqual([handoffAnchorIds(built.pinned)])
		expect(handoffAnchorIds(built.pinned)).toEqual(sorted(['f', 'r1', 'r2', 'r3', 'c1', 'c2', 's1', 's2', 's4', 's5', 'st', 'fx', 'door', 'alarm', 'role'].map(item => ids[item]!)))
		expect(built.unresolved.openThreads.map(item => item.ref)).toEqual(['t01', 't02', 't03', 't04', 't05', 't06', 't12', 't14'])
		expect(built.unresolved.openThreads.at(-1)).toEqual({ ref: 't14', anchor: { node: ids.r3 }, state: 'open', blocking: true, changeSetId: 'cs-merged' })
		expect(built.unresolved.openThreads[3]).toEqual({ ref: 't04', anchor: { node: ids.s5, row: row!.id }, state: 'open', blocking: true, changeSetId: null })
		const blocking = built.readiness.blocking.filter(entry => entry.kind === 'openBlockingThread')
		expect(blocking.map(entry => [entry.thread, entry.finding.code, entry.finding.node]).sort()).toEqual([
			['t01', 'review.open_blocking_thread', ids.r1],
			['t02', 'review.open_blocking_thread', ids.r2],
			['t04', 'review.open_blocking_thread', ids.s5],
			['t05', 'review.open_blocking_thread', ids.fx],
			['t06', 'review.open_blocking_thread', ids.st],
			['t12', 'review.open_blocking_thread', ids.door],
			['t14', 'review.open_blocking_thread', ids.r3],
		])
		expect(built.readiness.blocking).toHaveLength(7)
		// 變更集的預覽：再加上屬於那個變更集的留言串；別的還開著的、被放棄的變更集的還是不算。
		const preview = await context(workspace, ids.f!, { threads: [...threads, thread('t13', { node: ids.r1! }, { changeSetId: 'cs-1', changeSetState: 'open' })], source: { changeSetId: 'cs-1' } })
		expect(preview.unresolved.openThreads.map(item => item.ref)).toEqual(['t01', 't02', 't03', 't04', 't05', 't06', 't12', 't13', 't14'])
		expect(preview.unresolved.openThreads.find(item => item.ref === 't13')!.changeSetId).toBe('cs-1')
	})

	it('lists the Decisions recorded on threads anchored in scope: on long-lived branch content, from merged change sets the source contains, and the source change set\'s own (18 §2, D76, D391, D394)', async () => {
		const workspace = await doorWorkspace()
		const { ids } = workspace
		const threads = [
			thread('t1', { node: ids.r1! }, { state: 'resolved', decision: { text: '鎖上後一律要先解鎖。', recordedAt: '2026-12-01T00:00:00.000Z' } }),
			thread('t2', { node: ids.r2! }, { state: 'resolved', changeSetId: 'cs-old', changeSetState: 'merged', mergeInSource: true, decision: { text: '訪客不開放。', recordedAt: '2026-12-02T00:00:00.000Z' } }),
			// 標記刪除的 Decision（內容是空的）和範圍外的不列。
			thread('t3', { node: ids.r3! }, { state: 'resolved', decision: { text: '', recordedAt: '2026-12-03T00:00:00.000Z' } }),
			thread('t4', { node: ids.c3! }, { state: 'resolved', decision: { text: '範圍外。', recordedAt: '2026-12-04T00:00:00.000Z' } }),
			// 被放棄的、別的還開著的變更集裡記的 Decision 談的內容不在長期分支上，不列（D391）。
			thread('t5', { node: ids.r2! }, { state: 'resolved', changeSetId: 'cs-gone', changeSetState: 'abandoned', decision: { text: '訪客改成白天開放。', recordedAt: '2026-12-05T00:00:00.000Z' } }),
			thread('t6', { node: ids.r2! }, { state: 'resolved', changeSetId: 'cs-1', changeSetState: 'open', decision: { text: '訪客要先登記。', recordedAt: '2026-12-06T00:00:00.000Z' } }),
			// merge 進別條長期分支、來源還沒有那次 merge 的變更集記的 Decision 也不列（D394）。
			thread('t7', { node: ids.r2! }, { state: 'resolved', changeSetId: 'cs-elsewhere', changeSetState: 'merged', mergeInSource: false, decision: { text: '訪客只開放大廳。', recordedAt: '2026-12-07T00:00:00.000Z' } }),
		]
		const listed = [
			{ ref: 't1', anchor: { node: ids.r1 }, text: '鎖上後一律要先解鎖。', recordedAt: '2026-12-01T00:00:00.000Z', changeSetId: null },
			{ ref: 't2', anchor: { node: ids.r2 }, text: '訪客不開放。', recordedAt: '2026-12-02T00:00:00.000Z', changeSetId: 'cs-old' },
		]
		const built = await context(workspace, ids.f!, { threads })
		expect(built.decisions).toEqual(listed)
		expect(built.readiness.blocking).toEqual([])
		expect(built.unresolved.openThreads).toEqual([])
		// 來源是那個還開著的變更集（預覽）時，它自己的 Decision 也列。
		const preview = await context(workspace, ids.f!, { threads, source: { changeSetId: 'cs-1' } })
		expect(preview.decisions).toEqual([...listed, { ref: 't6', anchor: { node: ids.r2 }, text: '訪客要先登記。', recordedAt: '2026-12-06T00:00:00.000Z', changeSetId: 'cs-1' }])
	})

	it('lists a coverage gap under advisory by default, and under blocking when the caller says gaps block (D90, D264)', async () => {
		const workspace = await doorWorkspace()
		const { ids } = workspace
		const name = namer(ids)
		const byDefault = await context(workspace, ids.f!)
		expect(besidesLifecycles(brief(byDefault.readiness.advisory, name))).toEqual([['coverageGap', 'coverage.no_evidence', 'c2', '/']])
		expect(byDefault.readiness.blocking).toEqual([])
		const strict = await context(workspace, ids.f!, { gapsBlock: true })
		expect(brief(strict.readiness.blocking, name)).toEqual([['coverageGap', 'coverage.no_evidence', 'c2', '/']])
		expect(besidesLifecycles(brief(strict.readiness.advisory, name))).toEqual([])
		// readiness 不算進 `contextId`：同樣的內容是同一份交接。
		expect(strict.contextId).toBe(byDefault.contextId)
	})

	it('blocks G2 with the coverage gap kinds the Workspace settings name, and with none by default (E, 21 §4, 20 §2, D472)', async () => {
		const workspace = await doorWorkspace()
		const { ids } = workspace
		const name = namer(ids)
		const gaps = (list: HandoffContext['readiness']['blocking']) => brief(list, name).filter(item => item[0] === 'coverageGap')
		// 預設（沒有設定）：測試依據的缺口只列 advisory，D455 的目標缺口不進 readiness。
		const byDefault = await context(workspace, ids.f!)
		expect(gaps(byDefault.readiness.blocking)).toEqual([])
		expect(gaps(byDefault.readiness.advisory).map(item => item[1])).toEqual(['coverage.no_evidence'])
		// testBasis：測試依據的缺口擋 G2（和 gapsBlock 相同）。
		const testBasis = await context(workspace, ids.f!, { blockingCoverageGaps: ['testBasis'] })
		expect(gaps(testBasis.readiness.blocking)).toEqual([['coverageGap', 'coverage.no_evidence', 'c2', '/']])
		expect(gaps(testBasis.readiness.advisory)).toEqual([])
		// 只列 exampleTargets：測試依據的缺口照舊只是 advisory（D455 的目標缺口見 example-targets.test.ts）。
		const targets = await context(workspace, ids.f!, { blockingCoverageGaps: ['exampleTargets'] })
		expect(gaps(targets.readiness.advisory).map(item => item[1])).toEqual(['coverage.no_evidence'])
		// 之後階段才有的種類列了也沒有缺口可擋。
		const later = await context(workspace, ids.f!, { blockingCoverageGaps: ['uiRequirements', 'uiOutcomes', 'otherLocales', 'staleEvidence'] })
		expect(gaps(later.readiness.blocking)).toEqual([])
		expect(later.contextId).toBe(byDefault.contextId)
	})

	it('lists a normalization hint under advisory as information and gives the ratio of the Rules in items (W-07 acceptance (d), (e); 11 §6, D402)', async () => {
		const workspace = await doorWorkspace([
			rule('tmp:r4', 'tmp:f', '刷卡失敗 {{number:3 次}}要鎖卡。'),
			rule('tmp:r5', 'tmp:f', '開門要在 2 秒內反應。', { normalizationNotNeeded: true }),
		])
		const { ids } = workspace
		const name = namer(ids)
		const built = await context(workspace, ids.f!)
		expect(brief(built.readiness.advisory, name).filter(([, code]) => code === 'rule.normalization_hint')).toEqual([['information', 'rule.normalization_hint', 'r4', '/statement']])
		expect(built.readiness.blocking).toEqual([])
		// 範圍裡的 Rule：r1 到 r5 和用 constrains 加進來的 c1、c2；r5 標了不需要正規化，不進分母。
		expect(built.normalization).toEqual({ counted: 6, structured: 3, notNeeded: 1, hints: 1 })
	})
})

// 驗收依據（W-03h2，docs/plan/phase-1.md 的 W-03h2 列；11 §6、§7.4〔共識：D76、D265、D278、D329〕〔推得：D353、D357〕，18 §2）：
// (1) 「多節點時任何一個 digest 改變、或 `finding` 不再出現，豁免失效（D329）；例子列寫 `row`（D357）；單一節點沒寫 `finding` 時照 11 §6
//     涵蓋那個 digest 下的全部已知矛盾」。(3) 「已知矛盾列進 `readiness.blocking`，有效的豁免除外（D265）」。
// 「牽涉哪些節點」和記錄時拒絕的情況是實作的判讀（`contradiction-scope.ts`、`waivers.ts` 的檔頭），不是 RFC 的原文。
describe('waivers and accepted evidence (W-03h2; 11 §6, §7.4, 18 §2; D265, D278, D329, D357)', () => {
	const NEVER_LOCKED = { neverLocked: { kind: 'invariant', assert: { kind: 'not', of: { kind: 'state', is: 'locked' } } } }

	/** 門禁再加兩個有矛盾的 Scenario：s6 的訪客那一列預期「可以」（決策表說不行）、s7 的 `eventPath` 走不通（關著的門不能直接鎖）。 */
	const contradictory = () => doorWorkspace([
		scenario('tmp:s6', '訪客也能開門', ['tmp:r2'], { examples: accessExamples([ACCESS_ROWS[0]!, { ...ACCESS_ROWS[1]!, expect: { 'access.allowed': 'yes' } }]) }),
		scenario('tmp:s7', '關著就鎖上', ['tmp:r1'], { eventPath: { lifecycleId: 'tmp:door', events: ['lock'] } }),
	])

	/** 門的 Lifecycle 加一條必要的 assertion「永遠不會鎖上」：它不成立（門鎖得上），是已知矛盾（11 §7.3，D265）。 */
	async function requireNeverLocked({ engine, ids }: Workspace): Promise<void> {
		const view = keyViewOf({ ...DOOR, model: { ...DOOR.model, assertions: NEVER_LOCKED } } as never) as unknown as JsonObject & { machines: Record<string, { assertions: Record<string, { necessary: boolean }> }> }
		view.machines.door!.assertions.neverLocked!.necessary = true
		await write(engine, [{ op: 'update', id: ids.door!, data: view }], { [ids.door!]: await revisionOf(engine, 'lifecycle', ids.door!) })
	}

	async function at(workspace: Workspace) {
		clearDerivedIndexCache()
		const index = await indexOf(workspace.engine)
		const found = knownContradictionsIn(await validateDerivedIndex(index))
		const evaluator = waiverEvaluator(index, PRODUCT_IMPACT_POLICY)
		const one = (node: string, code: string): KnownContradiction => {
			const matches = found.filter(item => item.node === node && item.code === code)
			expect(matches, `${code} on ${node}`).toHaveLength(1)
			return matches[0]!
		}
		return { index, found, evaluator, one }
	}

	const decided = (binding: DecisionBinding, text = '照現況交付。') => ({ state: 'resolved' as const, decision: { text, recordedAt: '2026-12-14T00:00:00.000Z', binding } })
	const bound = (result: ReturnType<typeof bindDecision>): DecisionBinding => {
		if (!result.ok) throw new Error(result.message)
		return result.binding
	}
	const refused = (result: ReturnType<typeof bindDecision>): string => {
		if (result.ok) throw new Error('expected a refusal')
		return result.message
	}

	it('binds every node a contradiction involves, with the digest the handoff pins (D329, D357)', async () => {
		const workspace = await contradictory()
		const { engine, ids } = workspace
		await requireNeverLocked(workspace)
		const name = namer(ids)
		const { index, found, evaluator, one } = await at(workspace)
		const [, guest] = await exampleRows(engine, ids.s6!)
		const units = (node: string, path: string) => evaluator.involved(node, path)?.map(unit => unit.row === undefined ? name(unit.node) : `${name(unit.node)}#${unit.row === guest!.id ? 'guest' : unit.row}`).sort()
		expect(found.map(item => [item.code, name(item.node)]).sort()).toEqual([['decision_table.contradiction', 'x1'], ['event_path.blocked', 's7'], ['example.mismatch', 's6'], ['lifecycle.assertion_failed', 'door']])

		// 決策表的矛盾：那條 Rule 和表讀的名詞。
		const table = one(ids.x1!, 'decision_table.contradiction')
		expect(units(table.node, table.path)).toEqual(['role', 'x1'])
		// 例子列的預期欄和決策表不一致：那一列、它的 Scenario、持有那張表的 Rule 和表讀的名詞。訪客登記的表（x1）也讀角色、也會拿這一列來算
		// （D380），但決定不了這一欄，不在裡面。validate 用列的順序回報，換成列 ID 是同一個位置。
		const mismatch = one(ids.s6!, 'example.mismatch')
		expect(mismatch.path).toMatch(/^\/examples\/rows\/1\/expect\//u)
		const stable = evaluator.stablePath(mismatch.node, mismatch.path)
		expect(stable).toBe(mismatch.path.replace('/rows/1/', `/rows/${guest!.id}/`))
		expect(units(mismatch.node, mismatch.path)).toEqual(['r2', 'role', 's6', 's6#guest'])
		expect(evaluator.involved(mismatch.node, stable)).toEqual(evaluator.involved(mismatch.node, mismatch.path))
		// 位置只到那一列（看不出是哪一張表）：整列的依賴，輸入給齊的表都算。
		expect(units(ids.s6!, `/examples/rows/${guest!.id}`)).toEqual(['r2', 'role', 's6', 's6#guest', 'x1'])
		// `eventPath` 走不通：Scenario 和那份 Lifecycle。Lifecycle 的必要 assertion 不成立：只有它自己。
		const blocked = one(ids.s7!, 'event_path.blocked')
		expect(units(blocked.node, blocked.path)).toEqual(['door', 's7'])
		const assertion = one(ids.door!, 'lifecycle.assertion_failed')
		expect(units(assertion.node, assertion.path)).toEqual(['door'])
		expect(evaluator.involved('01936b3e-7d2a-7c4e-8f00-00000000ffff', '')).toBeUndefined()
		// digest 和交接 pin 的同一種（例子列是那一列自己的 digest，Lifecycle 是行為投影）；依節點、列排序。
		const binds = evaluator.involved(mismatch.node, mismatch.path)!
		for (const bind of binds) expect(bind.digest, name(bind.node)).toBe(pinDigestOf(index, PRODUCT_IMPACT_POLICY, bind.row ?? bind.node))
		expect(binds.find(bind => bind.row !== undefined)).toEqual({ node: ids.s6, row: guest!.id, digest: pinDigestOf(index, PRODUCT_IMPACT_POLICY, guest!.id) })
		expect(binds.map(bind => bind.node)).toEqual([...binds.map(bind => bind.node)].sort())
		expect(new Set(binds.map(bind => bind.digest)).size).toBe(binds.length)
	})

	it('counts a waiver with a finding in the coverage for that one assertion only (11 §6, §7.4)', async () => {
		const workspace = await doorWorkspace([rule('tmp:inv', 'tmp:f', '開門之後的狀態要一致。', { anchors: [{ lifecycleId: 'tmp:door', event: 'open', kind: 'invariant' }] })])
		const { engine, ids } = workspace
		const never = (is: string) => ({ kind: 'invariant', assert: { kind: 'not', of: { kind: 'state', is } } })
		const view = keyViewOf({ ...DOOR, model: { ...DOOR.model, assertions: { neverLocked: never('locked'), neverOpened: never('opened') } } } as never) as unknown as JsonObject & { machines: Record<string, { assertions: Record<string, { necessary: boolean }> }> }
		for (const item of Object.values(view.machines.door!.assertions)) item.necessary = true
		await write(engine, [{ op: 'update', id: ids.door!, data: view }], { [ids.door!]: await revisionOf(engine, 'lifecycle', ids.door!) })
		const { index, found, evaluator } = await at(workspace)
		const [first, second] = found.filter(item => item.node === ids.door)
		const waive = (finding?: KnownContradiction) => bound(bindDecision(evaluator, found, { node: ids.door!, kind: 'lifecycle' }, { kind: 'waive', ...(finding ? { finding } : {}) }))
		const cell = async (...bindings: readonly DecisionBinding[]) => {
			const threads = bindings.map((binding, position) => thread(`t${position + 1}`, { node: ids.door! }, decided(binding)))
			const report = await coverageWithDecisions({ index, policy: PRODUCT_IMPACT_POLICY, source: MAIN, threads, lifecycles: new Set([ids.door!]) })
			const row = report.rows.find(item => item.nodeId === ids.inv)!
			return [row.lifecycle.map(item => item.status), row.evidence.map(item => /are waived by Decision ([^(]*) \(/u.exec(item.claim)?.[1])]
		}
		expect(await cell()).toEqual([['necessary_assertion_failed'], []])
		// 只豁免其中一個：另一個照樣不成立。
		expect(await cell(waive(first))).toEqual([['necessary_assertion_failed'], []])
		expect(await cell(waive(second))).toEqual([['necessary_assertion_failed'], []])
		// 每一個都有豁免，或一份沒寫 `finding` 的：主張寫出是哪幾份。
		expect(await cell(waive(first), waive(second))).toEqual([['derived_path_evidence'], ['t1, t2']])
		expect(await cell(waive())).toEqual([['derived_path_evidence'], ['t1']])
	})

	it('waives in the coverage exactly what it waives in the readiness, with a guard table on the Lifecycle or one added later (11 §6, §7.4; D329, D577)', async () => {
		const guard = rule('tmp:gate', 'tmp:f', '管理員進得去。', { anchors: [{ lifecycleId: 'tmp:door', event: 'denied', kind: 'condition' }], decisionTable: roleTable('gate', [ADMIN, GUEST], { guards: [{ event: 'denied', output: 'allowed', values: ['no'] }] }) })
		const cell = async (workspace: Workspace, binding: DecisionBinding) => {
			const { ids } = workspace
			const threads = [thread('t1', { node: ids.door! }, decided(binding))]
			const { index } = await at(workspace)
			const report = await coverageWithDecisions({ index, policy: PRODUCT_IMPACT_POLICY, source: MAIN, threads, lifecycles: new Set([ids.door!]) })
			const built = await context(workspace, ids.f!, { threads })
			return [report.rows.find(item => item.nodeId === ids.r1)!.lifecycle.map(item => item.status), built.readiness.blocking.filter(item => item.finding.code === 'lifecycle.assertion_failed').length]
		}
		const FAILED = ['necessary_assertion_failed'], PASSED = ['derived_path_evidence']
		// 記錄時就有 guard：矛盾牽涉那條 Rule 和它讀的名詞，豁免綁定三個節點，照樣算。
		const guarded = await doorWorkspace([guard])
		await requireNeverLocked(guarded)
		const before = await at(guarded)
		const named = bound(bindDecision(before.evaluator, before.found, { node: guarded.ids.door!, kind: 'lifecycle' }, { kind: 'waive', finding: before.one(guarded.ids.door!, 'lifecycle.assertion_failed') }))
		expect(named.binds.length).toBeGreaterThan(1)
		expect(await cell(guarded, named)).toEqual([PASSED, 0])
		// 記錄之後才加 guard：Lifecycle 自己沒有變，但是多牽涉了沒有看過的節點，寫不寫 `finding` 都不算。
		const later = await doorWorkspace()
		await requireNeverLocked(later)
		const plain = await at(later)
		const finding = plain.one(later.ids.door!, 'lifecycle.assertion_failed')
		const waivers = [undefined, finding].map(item => bound(bindDecision(plain.evaluator, plain.found, { node: later.ids.door!, kind: 'lifecycle' }, { kind: 'waive', ...(item ? { finding: item } : {}) })))
		for (const binding of waivers) expect(await cell(later, binding)).toEqual([PASSED, 0])
		await write(later.engine, [{ ...guard, data: { ...(guard as { data: JsonObject }).data, parent: later.ids.f!, anchors: [{ lifecycleId: later.ids.door!, event: 'denied', kind: 'condition' }] } } as SemanticOperation])
		for (const binding of waivers) expect(await cell(later, binding)).toEqual([FAILED, 1])
	})

	it('records a waiver on the node that reports the contradiction, and accepted evidence on a Rule; refuses what would bind nothing', async () => {
		const workspace = await contradictory()
		const { engine, ids } = workspace
		await requireNeverLocked(workspace)
		const { found, evaluator, one } = await at(workspace)
		const [adminRow, guest] = await exampleRows(engine, ids.s6!)
		const mismatch = one(ids.s6!, 'example.mismatch')
		const stable = evaluator.stablePath(mismatch.node, mismatch.path)
		const onRow = { node: ids.s6!, row: guest!.id, kind: 'scenario' }
		const record = (anchor: Parameters<typeof bindDecision>[2], request: Parameters<typeof bindDecision>[3]) => bindDecision(evaluator, found, anchor, request)

		// 多節點：寫明是哪一個矛盾，綁定它牽涉的每個節點；位置存成列 ID（給列的順序或列 ID 都可以）。
		const waiver = bound(record(onRow, { kind: 'waive', finding: mismatch }))
		expect(waiver).toEqual({ kind: 'waive', binds: evaluator.involved(mismatch.node, mismatch.path), finding: { code: 'example.mismatch', node: ids.s6, path: stable } })
		expect(waiver.binds).toHaveLength(4)
		expect(bound(record(onRow, { kind: 'waive', finding: { ...mismatch, path: stable } }))).toEqual(waiver)
		// 錨定在整個 Scenario 上的留言串也可以豁免它其中一列的矛盾。
		expect(bound(record({ node: ids.s6!, kind: 'scenario' }, { kind: 'waive', finding: mismatch }))).toEqual(waiver)
		// 單一節點、沒寫 finding：綁定那個節點，涵蓋那個 digest 下的全部已知矛盾（11 §6）。
		const door = bound(record({ node: ids.door!, kind: 'lifecycle' }, { kind: 'waive' }))
		expect(door).toEqual({ kind: 'waive', binds: [{ node: ids.door, digest: evaluator.involved(ids.door!, '')![0]!.digest }] })
		// 單一節點也可以寫 finding：只涵蓋那一個。
		const assertion = one(ids.door!, 'lifecycle.assertion_failed')
		expect(bound(record({ node: ids.door!, kind: 'lifecycle' }, { kind: 'waive', finding: assertion }))).toEqual({ ...door, finding: assertion })
		// 接受為驗證依據：記在 Rule 上，綁定那條 Rule，沒有 finding。
		expect(bound(record({ node: ids.c2!, kind: 'rule' }, { kind: 'accept_as_evidence' }))).toEqual({ kind: 'accept_as_evidence', binds: [{ node: ids.c2, digest: evaluator.involved(ids.c2!, '')!.find(bind => bind.node === ids.c2)!.digest }] })

		// 不記錄的情況：每一種都會留下一份沒有作用、或綁錯對象的 Decision。
		const table = one(ids.x1!, 'decision_table.contradiction')
		for (const [why, result, message] of [
			['finding on another node', record(onRow, { kind: 'waive', finding: table }), /finding\.node must be the node this thread is anchored on/u],
			['finding on another row', record({ ...onRow, row: adminRow!.id }, { kind: 'waive', finding: mismatch }), /finding\.path must be on that row/u],
			['no such contradiction (code)', record(onRow, { kind: 'waive', finding: { ...mismatch, code: 'example.infeasible' } }), /no known contradiction example\.infeasible/u],
			['no such contradiction (position)', record(onRow, { kind: 'waive', finding: { ...mismatch, path: `/examples/rows/${guest!.id}` } }), /no known contradiction example\.mismatch/u],
			['several nodes without finding', record({ node: ids.x1!, kind: 'rule' }, { kind: 'waive' }), /involves other nodes too.*pass finding/u],
			['a row without finding', record(onRow, { kind: 'waive' }), /involves other nodes too.*pass finding/u],
			['nothing to waive', record({ node: ids.r3!, kind: 'rule' }, { kind: 'waive' }), /nothing to waive/u],
			['accepted evidence with a finding', record({ node: ids.x1!, kind: 'rule' }, { kind: 'accept_as_evidence', finding: table }), /takes no finding/u],
			['accepted evidence on a Scenario', record({ node: ids.s6!, kind: 'scenario' }, { kind: 'accept_as_evidence' }), /anchored on a Rule/u],
			['accepted evidence on a row', record(onRow, { kind: 'accept_as_evidence' }), /anchored on a Rule/u],
			['accepted evidence on a Lifecycle', record({ node: ids.door!, kind: 'lifecycle' }, { kind: 'accept_as_evidence' }), /anchored on a Rule/u],
			['a node that is not there', record({ node: '01936b3e-7d2a-7c4e-8f00-00000000ffff', kind: 'rule' }, { kind: 'waive' }), /not in that version/u],
		] as const) expect(refused(result), why).toMatch(message)
		// 決策表的矛盾寫明 finding 就記得下來：綁定 Rule 和表讀的名詞。
		expect(bound(record({ node: ids.x1!, kind: 'rule' }, { kind: 'waive', finding: table })).binds.map(bind => bind.node).sort()).toEqual([ids.role!, ids.x1!].sort())
	})

	it('keeps a waiver in effect only while every bound digest is the same and the contradiction is still there (D329)', async () => {
		const workspace = await contradictory()
		const { engine, ids } = workspace
		await requireNeverLocked(workspace)
		const first = await at(workspace)
		const mismatch = first.one(ids.s6!, 'example.mismatch')
		const table = first.one(ids.x1!, 'decision_table.contradiction')
		const assertion = first.one(ids.door!, 'lifecycle.assertion_failed')
		const [, guest] = await exampleRows(engine, ids.s6!)
		const onRow = bound(bindDecision(first.evaluator, first.found, { node: ids.s6!, row: guest!.id, kind: 'scenario' }, { kind: 'waive', finding: mismatch }))
		const onTable = bound(bindDecision(first.evaluator, first.found, { node: ids.x1!, kind: 'rule' }, { kind: 'waive', finding: table }))
		const onDoor = bound(bindDecision(first.evaluator, first.found, { node: ids.door!, kind: 'lifecycle' }, { kind: 'waive' }))
		const accepted = bound(bindDecision(first.evaluator, first.found, { node: ids.c2!, kind: 'rule' }, { kind: 'accept_as_evidence' }))

		// 記錄當下：各自涵蓋自己的那一個，不涵蓋別的。
		expect([first.evaluator.covers(onRow, mismatch), first.evaluator.covers(onRow, table), first.evaluator.covers(onTable, table), first.evaluator.covers(onDoor, assertion), first.evaluator.covers(onDoor, table)]).toEqual([true, false, true, true, false])
		for (const binding of [onRow, onTable, onDoor, accepted]) expect(first.evaluator.inEffect(binding, first.found)).toBe(true)
		// 接受為驗證依據不是豁免，什麼矛盾都不涵蓋。
		expect(first.found.some(item => first.evaluator.covers(accepted, item))).toBe(false)
		expect(first.evaluator.covers({ ...onDoor, kind: 'accept_as_evidence' }, assertion)).toBe(false)
		// 寫了 finding 的只涵蓋那一個：同一個節點上別的位置、別的代碼的矛盾不算（牽涉的節點一樣也不算）。
		expect(first.evaluator.covers(onTable, { ...table, path: '/decisionTable/rules/9' })).toBe(false)
		expect(first.evaluator.covers(onTable, { ...table, code: 'decision_table.other' })).toBe(false)
		// 沒寫 finding 的豁免只有一筆綁定：人工拼出來綁兩個節點卻沒寫 finding 的不涵蓋任何矛盾（不管哪個節點排前面）。
		const tableFirst = [...onTable.binds].sort((a, b) => Number(b.node === ids.x1) - Number(a.node === ids.x1))
		expect(tableFirst[0]!.node).toBe(ids.x1)
		expect(first.evaluator.covers({ kind: 'waive', binds: tableFirst }, table)).toBe(false)
		expect(first.evaluator.covers({ kind: 'waive', binds: onTable.binds }, table)).toBe(false)
		// 綁定少了那個矛盾現在牽涉的節點（沒有人看過那個節點）：不涵蓋。
		expect(first.evaluator.covers({ ...onRow, binds: onRow.binds.filter(bind => bind.node !== ids.r2) }, mismatch)).toBe(false)
		// 寫了 finding 的豁免，那個矛盾不再出現就沒有效力（digest 都沒變也一樣）；沒寫的看 digest。
		expect(first.evaluator.inEffect(onRow, first.found.filter(item => item !== mismatch))).toBe(false)
		expect(first.evaluator.inEffect(onDoor, [])).toBe(true)

		// 和這個矛盾無關的修改（別的 Rule 的主張、訪客登記的表換一條規則的名稱以外的內容）：豁免還在。
		await updateRule(engine, ids.r3!, data => ({ ...data, statement: [{ text: '刷卡要留下紀錄，保存一年。' }] }))
		const unrelated = await at(workspace)
		expect(unrelated.evaluator.covers(onRow, unrelated.one(ids.s6!, 'example.mismatch'))).toBe(true)
		expect(unrelated.evaluator.inEffect(onTable, unrelated.found)).toBe(true)

		// 綁定的任何一個節點改了（這裡是持有決策表的 Rule 的主張）：那份豁免失效，矛盾本身還在；沒綁到它的豁免不受影響。
		await updateRule(engine, ids.r2!, data => ({ ...data, statement: [{ text: '管理員可以開門，訪客一律不行。' }] }))
		const changed = await at(workspace)
		const still = changed.one(ids.s6!, 'example.mismatch')
		expect(changed.evaluator.holds(onRow)).toBe(false)
		expect(changed.evaluator.covers(onRow, still)).toBe(false)
		expect(changed.evaluator.inEffect(onRow, changed.found)).toBe(false)
		expect(changed.evaluator.inEffect(onTable, changed.found)).toBe(true)
		expect(changed.evaluator.inEffect(onDoor, changed.found)).toBe(true)
		// 重新記錄一份就又涵蓋。
		const again = bound(bindDecision(changed.evaluator, changed.found, { node: ids.s6!, row: guest!.id, kind: 'scenario' }, { kind: 'waive', finding: still }))
		expect(again.binds).not.toEqual(onRow.binds)
		expect(changed.evaluator.covers(again, still)).toBe(true)

		// 列的順序換了，位置（列 ID）不變，豁免還在；那一列的值改了，它的 digest 就不同。
		const rows = await exampleRows(engine, ids.s6!)
		const rewrite = async (next: readonly JsonObject[]) => write(engine, [{ op: 'update', id: ids.s6!, data: { title: '訪客也能開門', when: ['使用者刷卡'], then: ['門打開'], demonstrates: [ids.r2!], examples: accessExamples(next) } }], { [ids.s6!]: await revisionOf(engine, 'scenario', ids.s6!) })
		const keyRow = (row: JsonObject & { id: string; title: string }, expect: string): JsonObject => ({ id: row.id, title: row.title, source: 'requirement', values: { role: row === rows[0] ? 'admin' : 'guest' }, expect: { 'access.allowed': expect } })
		await rewrite([keyRow(rows[1]!, 'yes'), keyRow(rows[0]!, 'yes')])
		const reordered = await at(workspace)
		const moved = reordered.one(ids.s6!, 'example.mismatch')
		expect(moved.path).toMatch(/^\/examples\/rows\/0\/expect\//u)
		expect((await exampleRows(engine, ids.s6!)).map(row => row.id)).toEqual([rows[1]!.id, rows[0]!.id])
		expect(reordered.evaluator.covers(again, moved)).toBe(true)
		await rewrite([keyRow(rows[1]!, 'no'), keyRow(rows[0]!, 'yes')])
		const fixed = await at(workspace)
		expect(fixed.found.some(item => item.node === ids.s6)).toBe(false)
		expect(fixed.evaluator.inEffect(again, fixed.found)).toBe(false)

		// Lifecycle 的豁免綁行為投影：模型改了（多一個狀態）就失效。
		const view = keyViewOf({ ...DOOR, model: { ...DOOR.model, states: { ...DOOR.model.states, broken: { on: { open: 'opened' } } }, assertions: NEVER_LOCKED } } as never) as unknown as JsonObject & { machines: Record<string, { assertions: Record<string, { necessary: boolean }> }> }
		view.machines.door!.assertions.neverLocked!.necessary = true
		await write(engine, [{ op: 'update', id: ids.door!, data: view }], { [ids.door!]: await revisionOf(engine, 'lifecycle', ids.door!) })
		const remodelled = await at(workspace)
		expect(remodelled.found.some(item => item.node === ids.door && item.code === 'lifecycle.assertion_failed')).toBe(true)
		expect(remodelled.evaluator.inEffect(onDoor, remodelled.found)).toBe(false)
	})

	it('moves a known contradiction from blocking to advisory while a counted waiver covers it, and lists the Decision with its kind and whether it is in effect (18 §2, D265)', async () => {
		const workspace = await contradictory()
		const { engine, ids } = workspace
		const name = namer(ids)
		const first = await at(workspace)
		const mismatch = first.one(ids.s6!, 'example.mismatch')
		const blocked = first.one(ids.s7!, 'event_path.blocked')
		const [, guest] = await exampleRows(engine, ids.s6!)
		const rowAnchor = { node: ids.s6!, row: guest!.id }
		const onRow = bound(bindDecision(first.evaluator, first.found, { ...rowAnchor, kind: 'scenario' }, { kind: 'waive', finding: mismatch }))
		const onPath = bound(bindDecision(first.evaluator, first.found, { node: ids.s7!, kind: 'scenario' }, { kind: 'waive', finding: blocked }))
		const contradictions = (entries: readonly ReadinessEntry[]) => entries.filter(entry => entry.kind === 'knownContradiction').map(entry => [entry.finding.code, name(entry.finding.node), entry.waiver ?? null])

		// 沒有豁免：兩個都擋。
		const before = await context(workspace, ids.f!)
		expect(contradictions(before.readiness.blocking)).toEqual([['example.mismatch', 's6', null], ['event_path.blocked', 's7', null]])
		expect(contradictions(before.readiness.advisory)).toEqual([])

		// 豁免了例子列的那一個：它改列 advisory、帶 `waiver`（那份 Decision 的留言串）；另一個照樣擋。
		const threads = [
			thread('t2', rowAnchor, decided(onRow)),
			// 不算的留言串記的豁免沒有作用：被放棄的變更集、別的還開著的變更集（D391）。
			thread('t1', { node: ids.s7! }, { ...decided(onPath), changeSetId: 'cs-gone', changeSetState: 'abandoned' }),
			thread('t0', { node: ids.s7! }, { ...decided(onPath), changeSetId: 'cs-other', changeSetState: 'open' }),
		]
		const waived = await context(workspace, ids.f!, { threads })
		expect(contradictions(waived.readiness.blocking)).toEqual([['event_path.blocked', 's7', null]])
		expect(contradictions(waived.readiness.advisory)).toEqual([['example.mismatch', 's6', 't2']])
		const entry = waived.readiness.advisory.find(item => item.waiver === 't2')!
		expect(entry).toEqual({ ...before.readiness.blocking.find(item => item.finding.code === 'example.mismatch'), waiver: 't2' })
		expect(waived.decisions).toEqual([{ ref: 't2', anchor: rowAnchor, text: '照現況交付。', recordedAt: '2026-12-14T00:00:00.000Z', changeSetId: null, kind: 'waive', binds: onRow.binds, finding: onRow.finding, inEffect: true }])
		// readiness 和 Decision 不算進 `contextId`：還是同一份交接。
		expect(waived.contextId).toBe(before.contextId)
		// 來源是那個還開著的變更集時，它自己記的豁免算。
		const preview = await context(workspace, ids.f!, { threads, source: { changeSetId: 'cs-other' } })
		expect(contradictions(preview.readiness.blocking)).toEqual([])
		expect(contradictions(preview.readiness.advisory)).toEqual([['example.mismatch', 's6', 't2'], ['event_path.blocked', 's7', 't0']])

		// 好幾份都涵蓋同一個矛盾：取留言串 ID 最小的。說明被標記刪除的（內容是空的）種類和綁定還在，照樣有效，也照樣列（D298）。
		const several = await context(workspace, ids.f!, { threads: [thread('t9', rowAnchor, decided(onRow)), thread('t3', { node: ids.s6! }, decided(onRow, '')), thread('t5', { node: ids.r3! }, { state: 'resolved', decision: { text: '', recordedAt: '2026-12-14T00:00:00.000Z' } })] })
		expect(contradictions(several.readiness.advisory)).toEqual([['example.mismatch', 's6', 't3']])
		expect(several.decisions.map(decision => [decision.ref, decision.text, decision.kind, decision.inEffect])).toEqual([['t3', '', 'waive', true], ['t9', '照現況交付。', 'waive', true]])
		// 一般的 Decision（沒有種類）不豁免任何東西，也沒有這些欄位。
		const plain = await context(workspace, ids.f!, { threads: [thread('t4', rowAnchor, { state: 'resolved', decision: { text: '先這樣。', recordedAt: '2026-12-14T00:00:00.000Z' } })] })
		expect(contradictions(plain.readiness.blocking)).toHaveLength(2)
		expect(plain.decisions).toEqual([{ ref: 't4', anchor: rowAnchor, text: '先這樣。', recordedAt: '2026-12-14T00:00:00.000Z', changeSetId: null }])

		// 綁定的節點改了：豁免失效，矛盾回到 blocking；Decision 還列著，標明沒有效力。
		await updateRule(engine, ids.r2!, data => ({ ...data, statement: [{ text: '管理員可以開門，訪客一律不行。' }] }))
		clearDerivedIndexCache()
		const lapsed = await context(workspace, ids.f!, { threads })
		expect(contradictions(lapsed.readiness.blocking)).toEqual([['example.mismatch', 's6', null], ['event_path.blocked', 's7', null]])
		expect(contradictions(lapsed.readiness.advisory)).toEqual([])
		expect(lapsed.decisions).toEqual([expect.objectContaining({ ref: 't2', kind: 'waive', inEffect: false })])
		// 沒有給判斷效力的工具時（只分類、不判斷），有種類的 Decision 一律當成沒有效力，矛盾照樣擋。
		const index = await indexOf(engine)
		const built = await pins(workspace, ids.f!)
		const bare = computeHandoffReadiness({ source: MAIN, expansion: expandHandoffScope(index, ids.f!), pinned: built.pinned, diagnostics: await validateDerivedIndex(index), coverage: { gaps: [], findings: [] }, threads: [thread('t2', rowAnchor, decided(onRow))] })
		expect(contradictions(bare.readiness.blocking)).toHaveLength(2)
		expect(bare.decisions).toEqual([expect.objectContaining({ ref: 't2', inEffect: false })])
	})

	it('blocks on a known contradiction of a decision table that only a dependency brings in from outside the scope, and counts the waivers recorded on the Rule that holds it (18 §2.1, D411)', async () => {
		const outputOf = (key: string, role: string, allowed: string): JsonObject => ({ inputs: ['role'], expects: [`${key}.allowed`], rows: [{ title: role, source: 'requirement', values: { role }, expect: { [`${key}.allowed`]: allowed } }] })
		// 門禁的 s9、s10 示範 r3（範圍內），例子表預期的是訪客登記的表的輸出：x1 的表有矛盾、x3 的表有缺口，兩條 Rule 都不在範圍內。
		const workspace = await doorWorkspace([
			rule('tmp:x3', 'tmp:x', '只有管理員登記過。', { decisionTable: roleTable('partial', [ADMIN]) }),
			scenario('tmp:s9', '訪客刷卡被擋', ['tmp:r3'], { examples: outputOf('visitor', 'guest', 'no') }),
			scenario('tmp:s10', '管理員刷卡', ['tmp:r3'], { examples: outputOf('partial', 'admin', 'yes') }),
		])
		const { ids } = workspace
		const name = namer(ids)
		const { evaluator, found, one } = await at(workspace)
		const contradiction = one(ids.x1!, 'decision_table.contradiction')
		const expected = [['knownContradiction', 'decision_table.contradiction', 'x1', '/decisionTable/rules/0']]
		const outside = (entries: readonly ReadinessEntry[]) => brief(entries, name).filter(row => ['x1', 'x3'].includes(row[2]!))

		// 兩張表都是沿依賴帶進來的定義，持有它們的 Rule 只列參照。
		const asked: (readonly string[])[] = []
		const before = await context(workspace, ids.f!, { asked })
		expect(before.definitions.filter(definition => ['visitor', 'partial'].includes(definition.key)).map(definition => [definition.key, definition.kind, name(definition.holder)])).toEqual([['visitor', 'decisionTable', 'x1'], ['partial', 'decisionTable', 'x3']])
		expect(before.items.some(item => [ids.x1, ids.x3].includes(item.ref))).toBe(false)
		expect(expandedDefinitionHolders(expandHandoffScope(await indexOf(workspace.engine), ids.f!)).map(name).sort()).toEqual(['x1', 'x3'])
		// x1 的表上的已知矛盾擋這份交接；x3 的表的缺口（未完成）不列。
		expect(outside(before.readiness.blocking)).toEqual(expected)
		expect(outside(before.readiness.advisory)).toEqual([])
		// 那兩條 Rule 上的留言串也要問，才讀得到記在上面的豁免。
		expect(asked).toHaveLength(1)
		expect(asked[0]).toEqual(expect.arrayContaining([ids.x1, ids.x3]))
		// 同一張表不在依賴鏈上時不擋：s4 只示範 x1，沒有引用它的表（上面的測試）；範圍是 Scenario s9 時一樣沿依賴帶進來，照擋。
		expect(outside((await context(workspace, ids.s9!)).readiness.blocking)).toEqual(expected)
		expect(outside((await context(workspace, ids.s10!)).readiness.blocking)).toEqual([])

		// x1 上記的豁免涵蓋那個矛盾：改列 advisory，Decision 列進 `decisions[]`。
		const waiver = bound(bindDecision(evaluator, found, { node: ids.x1!, kind: 'rule' }, { kind: 'waive', finding: contradiction }))
		const waived = await context(workspace, ids.f!, { threads: [thread('t1', { node: ids.x1! }, decided(waiver))] })
		expect(outside(waived.readiness.blocking)).toEqual([])
		expect(waived.readiness.advisory.filter(entry => entry.finding.node === ids.x1).map(entry => [entry.kind, entry.finding.code, entry.waiver])).toEqual([['knownContradiction', 'decision_table.contradiction', 't1']])
		expect(waived.decisions).toEqual([{ ref: 't1', anchor: { node: ids.x1 }, text: '照現況交付。', recordedAt: '2026-12-14T00:00:00.000Z', changeSetId: null, kind: 'waive', binds: waiver.binds, finding: waiver.finding, inEffect: true }])
		expect(waived.contextId).toBe(before.contextId)

		// x1 上其他的留言串不算：開著的阻擋性留言串、一般的 Decision、「接受為驗證依據」、豁免的不是表上的矛盾的。
		const elsewhere: DecisionBinding = { ...waiver, finding: { ...waiver.finding!, path: '/anchors/0' } }
		// 「接受為驗證依據」綁的是範圍內的 c2（沒有依據的 Rule），留言串卻錨定在 x1：不算進來，c2 的覆蓋不變。
		const accepted = bound(bindDecision(evaluator, found, { node: ids.c2!, kind: 'rule' }, { kind: 'accept_as_evidence' }))
		const others = await context(workspace, ids.f!, {
			threads: [
				thread('t2', { node: ids.x1! }),
				thread('t3', { node: ids.x1! }, { state: 'resolved', decision: { text: '先這樣。', recordedAt: '2026-12-14T00:00:00.000Z' } }),
				thread('t4', { node: ids.x1! }, decided(accepted)),
				thread('t5', { node: ids.x1! }, decided(elsewhere)),
				thread('t6', { node: ids.x3! }),
			],
		})
		expect(outside(others.readiness.blocking)).toEqual(expected)
		expect(others.readiness.blocking.filter(entry => entry.kind !== 'knownContradiction')).toEqual(before.readiness.blocking.filter(entry => entry.kind !== 'knownContradiction'))
		expect(others.readiness.advisory).toEqual(before.readiness.advisory)
		expect(others.decisions).toEqual([])
		expect(others.items.find(item => item.ref === ids.c2)).toEqual(before.items.find(item => item.ref === ids.c2))
		expect(before.items.find(item => item.ref === ids.c2)).toMatchObject({ coverage: 'gap', evidence: [] })

		// 表改好之後不擋。
		await updateRule(workspace.engine, ids.x1!, data => ({ ...data, decisionTable: { ...(data.decisionTable as JsonObject), rules: ((data.decisionTable as JsonObject).rules as JsonObject[]).filter(item => item.key !== 'adminNo') } }))
		clearDerivedIndexCache()
		const fixed = await context(workspace, ids.f!, { threads: [thread('t1', { node: ids.x1! }, decided(waiver))] })
		expect(outside(fixed.readiness.blocking)).toEqual([])
		expect(outside(fixed.readiness.advisory)).toEqual([])
		expect(fixed.decisions).toEqual([expect.objectContaining({ ref: 't1', kind: 'waive', inEffect: false })])
	})

	it('counts a guard contradiction of such a table too, a waiver that names no finding only while it covers a contradiction of the table, and none from a change set that does not count (D388, D391, D411)', async () => {
		// x4 的表只看它自己的一個 Predicate（只有字面值），有矛盾：這個矛盾只牽涉 x4 自己，沒有寫 `finding` 的豁免涵蓋得到。
		const always = { title: '一定成立', predicate: { op: 'lte', args: [{ literal: { type: 'integer', value: '1' } }, { literal: { type: 'integer', value: '2' } }] } }
		const deskTable: JsonObject = { key: 'desk', inputs: ['always'], outputs: [{ key: 'open', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'yes', when: { always: true }, then: { open: true } }, { key: 'yesAgain', when: { always: true }, then: { open: false } }, { key: 'no', when: { always: false }, then: { open: false } }] }
		// 都在訪客登記（範圍外）：x1 的表有矛盾（牽涉名詞「角色」）、x4 如上、x5 的表完整，「被拒絕」的 guard 永遠不會產生。
		const workspace = await doorWorkspace([
			rule('tmp:x4', 'tmp:x', '登記櫃台一律受理。', { expression: { predicates: { always } }, decisionTable: deskTable }),
			rule('tmp:x5', 'tmp:x', '誰都可以進。', { anchors: [{ lifecycleId: 'tmp:door', event: 'denied', kind: 'condition' }], decisionTable: roleTable('everyone', [ADMIN, { key: 'guest', when: { role: 'guest' }, then: { allowed: 'yes' } }], { guards: [{ event: 'denied', output: 'allowed', values: ['no'] }] }) }),
			scenario('tmp:s9', '訪客刷卡被擋', ['tmp:r3'], { examples: { inputs: ['role'], expects: ['visitor.allowed'], rows: [{ title: '訪客', source: 'requirement', values: { role: 'guest' }, expect: { 'visitor.allowed': 'no' } }] } }),
			scenario('tmp:s11', '櫃台不受理時刷卡', ['tmp:r3'], { examples: { inputs: ['role'], expects: ['desk.open'], rows: [{ title: '管理員', source: 'requirement', values: { role: 'admin' }, expect: { 'desk.open': false } }] } }),
			scenario('tmp:s12', '管理員刷卡', ['tmp:r3'], { examples: { inputs: ['role'], expects: ['everyone.allowed'], rows: [{ title: '管理員', source: 'requirement', values: { role: 'admin' }, expect: { 'everyone.allowed': 'yes' } }] } }),
		])
		const { ids } = workspace
		const name = namer(ids)
		const { evaluator, found, one } = await at(workspace)
		const outside = (entries: readonly ReadinessEntry[]) => brief(entries, name).filter(row => ['x1', 'x4', 'x5'].includes(row[2]!)).map(row => [row[0], row[1], row[2], (row[3] as string).split('/').slice(0, 3).join('/')]).sort()
		const all = [
			['knownContradiction', 'decision_table.contradiction', 'x1', '/decisionTable/rules'],
			['knownContradiction', 'decision_table.contradiction', 'x4', '/decisionTable/rules'],
			['knownContradiction', 'decision_table.guard_never_occurs', 'x5', '/decisionTable/guards'],
		]
		const before = await context(workspace, ids.f!)
		expect(outside(before.readiness.blocking)).toEqual(all)
		expect(outside(before.readiness.advisory)).toEqual([])

		// 沒有寫 `finding` 的豁免：x4 的矛盾只牽涉 x4，涵蓋得到，算；x1 的矛盾還牽涉名詞「角色」，涵蓋不到，不算、也不列。
		const whole = bound(bindDecision(evaluator, found, { node: ids.x4!, kind: 'rule' }, { kind: 'waive' }))
		expect(whole).toMatchObject({ kind: 'waive', binds: [{ node: ids.x4 }] })
		expect(whole.finding).toBeUndefined()
		expect(refused(bindDecision(evaluator, found, { node: ids.x1!, kind: 'rule' }, { kind: 'waive' }))).toMatch(/must name the one it waives/u)
		const ofX1 = bound(bindDecision(evaluator, found, { node: ids.x1!, kind: 'rule' }, { kind: 'waive', finding: one(ids.x1!, 'decision_table.contradiction') }))
		const bare: DecisionBinding = { kind: 'waive', binds: [ofX1.binds.find(bind => bind.node === ids.x1)!] }
		const ofGuard = bound(bindDecision(evaluator, found, { node: ids.x5!, kind: 'rule' }, { kind: 'waive', finding: one(ids.x5!, 'decision_table.guard_never_occurs') }))
		const threads = [
				thread('t1', { node: ids.x4! }, decided(whole)),
				thread('t2', { node: ids.x1! }, decided(bare)),
				// 記在被放棄的變更集、別的還開著的變更集裡的豁免不算（D391）。
				thread('t3', { node: ids.x1! }, { ...decided(ofX1), changeSetId: 'cs-gone', changeSetState: 'abandoned' }),
				thread('t4', { node: ids.x5! }, { ...decided(ofGuard), changeSetId: 'cs-other', changeSetState: 'open' }),
				// 豁免的矛盾在別條 Rule 的表上（留言串錨定在 x1，綁的是 x5、x4）：不算。
				thread('t6', { node: ids.x1! }, decided(ofGuard)),
				thread('t7', { node: ids.x1! }, decided(whole)),
		]
		const built = await context(workspace, ids.f!, { threads })
		expect(outside(built.readiness.blocking)).toEqual([all[0], all[2]])
		expect(built.readiness.advisory.filter(entry => entry.waiver !== undefined).map(entry => [entry.finding.code, name(entry.finding.node), entry.waiver])).toEqual([['decision_table.contradiction', 'x4', 't1']])
		expect(built.decisions.map(decision => [decision.ref, decision.kind, decision.inEffect])).toEqual([['t1', 'waive', true]])
		// 不屬於節點的項目（D483 (4)(5)）：帶 `file`、不帶 `node`，有豁免在生效時也不會被拿去查豁免、不會丟例外；其他項目不變。
		const reminded = await context(workspace, ids.f!, { threads, settingsUnreadable: 'invalid' })
		const reminder = reminded.readiness.advisory.filter(entry => entry.finding.code === 'handoff.settings_unreadable')
		expect(reminder).toEqual([{ kind: 'checkIncomplete', finding: { code: 'handoff.settings_unreadable', file: 'workspace.json', path: '/handoff/blockingCoverageGaps' }, message: expect.stringContaining('(invalid)') }])
		// 取用材料照舊只提醒，但要說清楚這個來源不能正式交付（D578 (1)），不能說成「沒有缺口會擋」。
		expect(reminder[0]!.message).toContain('a formal handoff from this source is refused')
		expect(reminder[0]!.message).not.toContain('no coverage gap blocks')
		expect(reminded.readiness.blocking).toEqual(built.readiness.blocking)
		expect(reminded.readiness.advisory.filter(entry => entry !== reminder[0])).toEqual(built.readiness.advisory)
		// 來源是那個還開著的變更集時，它記的豁免算。
		const preview = await context(workspace, ids.f!, { threads: [thread('t4', { node: ids.x5! }, { ...decided(ofGuard), changeSetId: 'cs-other', changeSetState: 'open' })], source: { changeSetId: 'cs-other' } })
		expect(outside(preview.readiness.blocking)).toEqual([all[0], all[1]])
		expect(preview.decisions.map(decision => [decision.ref, decision.inEffect])).toEqual([['t4', true]])
		// 沒有給判斷效力的工具時，沒有寫 `finding` 的豁免不算；寫了的照列、當成沒有效力。
		const index = await indexOf(workspace.engine)
		const pinned = (await pins(workspace, ids.f!)).pinned
		const bareOnly = computeHandoffReadiness({ source: MAIN, expansion: expandHandoffScope(index, ids.f!), pinned, diagnostics: await validateDerivedIndex(index), coverage: { gaps: [], findings: [] }, threads: [thread('t1', { node: ids.x4! }, decided(whole)), thread('t5', { node: ids.x1! }, decided(ofX1))] })
		expect(outside(bareOnly.readiness.blocking)).toEqual(all)
		expect(bareOnly.decisions.map(decision => [decision.ref, decision.inEffect])).toEqual([['t5', false]])

		// x4 改了（矛盾還在）：兩份豁免都失效，矛盾回到 blocking。沒有寫 `finding` 的認不出和表有關，不再列；寫了的照列、標明沒有效力。
		const ofX4 = bound(bindDecision(evaluator, found, { node: ids.x4!, kind: 'rule' }, { kind: 'waive', finding: one(ids.x4!, 'decision_table.contradiction') }))
		await updateRule(workspace.engine, ids.x4!, data => ({ ...data, statement: [{ text: '登記櫃台一律受理，假日也是。' }] }))
		clearDerivedIndexCache()
		const lapsed = await context(workspace, ids.f!, { threads: [thread('t1', { node: ids.x4! }, decided(whole)), thread('t8', { node: ids.x4! }, decided(ofX4))] })
		expect(outside(lapsed.readiness.blocking)).toEqual(all)
		expect(lapsed.decisions.map(decision => [decision.ref, decision.inEffect])).toEqual([['t8', false]])
	})

	it('blocks on a known contradiction at the position of a formula that only a dependency brings in from outside the scope, and counts the waivers recorded on the Rule that holds it (18 §2.1, D423)', async () => {
		const money = { type: 'money', currency: 'TWD', scale: 0, min: '0' }
		const formula = (title: string, expression: JsonObject, type: JsonObject = money): JsonObject => ({ title, type, expression })
		// 訪客登記（範圍外）的 x6：「折後金額」= 金額 − 折價券，宣告不小於 0，折價券比金額大時超出範圍（已知矛盾）；「倒扣」也一樣，但沒有人引用。
		// 門禁的 r7（範圍內）：「應付」= 折後金額 + 0，自己沒有宣告下限；它求值時的超出範圍歸屬「折後金額」，那裡已經報了，r7 不重複報（D314）。
		const x6 = { formulas: { discounted: formula('折後金額', { op: 'sub', args: [{ noun: 'amount' }, { noun: 'coupon' }] }), reverse: formula('倒扣', { op: 'sub', args: [{ noun: 'coupon' }, { noun: 'amount' }] }) } }
		const workspace = await doorWorkspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:amount', data: { key: 'amount', title: '金額', definition: '這次要付的錢。', type: money } },
			{ op: 'create', kind: 'noun', alias: 'tmp:coupon', data: { key: 'coupon', title: '折價券', definition: '折抵的金額。', type: money } },
			rule('tmp:x6', 'tmp:x', '折後金額是金額減折價券。', { expression: x6 }),
			rule('tmp:r7', 'tmp:f', '應付的是折後金額。', { expression: { formulas: { payable: formula('應付', { op: 'add', args: [{ formula: 'discounted' }, { literal: { type: 'money', currency: 'TWD', value: '0' } }] }, { type: 'money', currency: 'TWD', scale: 0 }) } } }),
		])
		const { engine, ids } = workspace
		const name = namer(ids)
		const { evaluator, found } = await at(workspace)
		const formulaId = async (key: string) => Object.entries(((await stored(engine, 'rule', ids.x6!)).expression as { formulas: Record<string, { key: string }> }).formulas).find(([, element]) => element.key === key)![0]
		const discounted = `/expression/formulas/${await formulaId('discounted')}`
		const reverse = `/expression/formulas/${await formulaId('reverse')}`
		// validate 在 x6 的兩個公式上各有一筆超出範圍；r7 上沒有（歸屬 x6，不重複報）。
		const onX6 = found.filter(item => item.node === ids.x6).map(item => [item.code, item.path]).sort()
		expect(onX6).toEqual([['formula.result_out_of_range', discounted], ['formula.result_out_of_range', reverse]].sort())
		expect(found.some(item => item.node === ids.r7)).toBe(false)
		const ofDiscounted = found.find(item => item.node === ids.x6 && item.path === discounted)!
		const ofReverse = found.find(item => item.node === ids.x6 && item.path === reverse)!
		const outside = (entries: readonly ReadinessEntry[]) => brief(entries, name).filter(row => row[2] === 'x6')
		const expected = [['knownContradiction', 'formula.result_out_of_range', 'x6', discounted]]

		// 「折後金額」沿依賴帶進來、x6 只列參照；它自己位置上的矛盾擋交接，x6 沒有人引用的「倒扣」上的不列（D423）。
		const asked: (readonly string[])[] = []
		const before = await context(workspace, ids.f!, { asked })
		expect(before.definitions.filter(definition => definition.holder === ids.x6).map(definition => [definition.key, definition.kind])).toEqual([['discounted', 'formula']])
		expect(before.items.some(item => item.ref === ids.x6)).toBe(false)
		expect(outside(before.readiness.blocking)).toEqual(expected)
		expect(outside(before.readiness.advisory)).toEqual([])
		expect(asked[0]).toContain(ids.x6)
		// 範圍是 r7 時一樣；範圍不經過這個公式時不列。
		expect(outside((await context(workspace, ids.r7!)).readiness.blocking)).toEqual(expected)
		expect(outside((await context(workspace, ids.r3!)).readiness.blocking)).toEqual([])

		// x6 上記的豁免涵蓋那個矛盾：改列 advisory，Decision 列進 `decisions[]`；豁免「倒扣」的不算。
		const waiver = bound(bindDecision(evaluator, found, { node: ids.x6!, kind: 'rule' }, { kind: 'waive', finding: ofDiscounted }))
		const other = bound(bindDecision(evaluator, found, { node: ids.x6!, kind: 'rule' }, { kind: 'waive', finding: ofReverse }))
		const waived = await context(workspace, ids.f!, { threads: [thread('t1', { node: ids.x6! }, decided(waiver)), thread('t2', { node: ids.x6! }, decided(other)), thread('t3', { node: ids.x6! })] })
		expect(outside(waived.readiness.blocking)).toEqual([])
		expect(waived.readiness.advisory.filter(entry => entry.finding.node === ids.x6).map(entry => [entry.kind, entry.finding.code, entry.finding.path, entry.waiver])).toEqual([['knownContradiction', 'formula.result_out_of_range', discounted, 't1']])
		expect(waived.decisions.map(decision => [decision.ref, decision.kind, decision.inEffect])).toEqual([['t1', 'waive', true]])
		expect(waived.unresolved.openThreads).toEqual([])
		expect(waived.contextId).toBe(before.contextId)

		// 公式改好之後不擋，寫了 `finding` 的豁免照列、標明沒有效力。
		await updateRule(engine, ids.x6!, data => {
			const expression = data.expression as { formulas: Record<string, JsonObject> }
			return { ...data, expression: { ...expression, formulas: Object.fromEntries(Object.entries(expression.formulas).map(([id, element]) => [id, element.key === 'discounted' ? { ...element, expression: { ...(element.expression as JsonObject), op: 'add' } } : element])) } }
		})
		clearDerivedIndexCache()
		const fixed = await context(workspace, ids.f!, { threads: [thread('t1', { node: ids.x6! }, decided(waiver))] })
		expect(outside(fixed.readiness.blocking)).toEqual([])
		expect(outside(fixed.readiness.advisory)).toEqual([])
		expect(fixed.decisions).toEqual([expect.objectContaining({ ref: 't1', kind: 'waive', inEffect: false })])
	})

	it('counts the positions of every definition a dependency brings in from outside the scope: the whole table and formula positions, and on a Predicate only an out-of-range result it reaches (D411, D423, D314)', () => {
		// 直接給 readiness 展開和診斷：x 持有展開的表、公式 F 和 Predicate P，沒有展開的公式 G 和性質 Q；y 只持有展開的 Predicate；z 什麼都沒展開。
		const definitions = [
			{ id: 'T', kind: 'decisionTable', holder: 'x', from: ['r'] },
			{ id: 'F', kind: 'formula', holder: 'x', from: ['r'] },
			{ id: 'P', kind: 'predicate', holder: 'x', from: ['r'] },
			{ id: 'Q', kind: 'predicate', holder: 'y', from: ['r'] },
			{ id: 'N', kind: 'noun', from: ['r'] },
			// 範圍內的 Rule 持有的定義不算這裡的位置（它的診斷照範圍內的規則算）。
			{ id: 'H', kind: 'formula', holder: 'r', from: ['r'] },
		] as const
		const expansion = { scope: { id: 'r', kind: 'rule' }, nodes: [{ id: 'r', kind: 'rule', role: 'scope' }], references: [], stories: [], fixtures: [], lifecycles: [], definitions } as never
		expect(expandedDefinitionHolders(expansion)).toEqual(['x', 'y'])
		const known = (node: string, code: string, path: string) => ({ level: 'advisory' as const, kind: 'knownContradiction' as const, code, node, path, message: `${code} at ${node}${path}` })
		const listed = [
			known('x', 'decision_table.contradiction', '/decisionTable/rules/1'),
			known('x', 'formula.result_out_of_range', '/expression/formulas/F'),
			// 公式自己的值域主張沒有抓到、展開的 Predicate 抽樣時碰到依賴的公式超出值域：報在 Predicate 的位置上，也算（D314）。
			known('x', 'formula.result_out_of_range', '/expression/predicates/P'),
			known('y', 'formula.result_out_of_range', '/expression/predicates/Q'),
		]
		const ignored = [
			// 沒有展開的公式、性質、錨點，名字以 F 開頭的別的公式，展開的公式底下的未完成。
			known('x', 'formula.result_out_of_range', '/expression/formulas/G'),
			known('x', 'formula.result_out_of_range', '/expression/formulas/FF'),
			known('x', 'property.counterexample', '/expression/properties/Q'),
			known('x', 'anchor.assume_counterexample', '/anchors/0/assume'),
			{ level: 'advisory' as const, kind: 'unfinished' as const, code: 'formula.branch_unreachable', node: 'x', path: '/expression/formulas/F/expression/branches/0', message: 'unreachable' },
			// Predicate 的位置上只算超出值域。
			known('x', 'predicate.some_other_contradiction', '/expression/predicates/P'),
			known('z', 'formula.result_out_of_range', '/expression/formulas/F'),
		]
		const result = computeHandoffReadiness({ source: MAIN, expansion, pinned: { resources: [] } as never, diagnostics: [...ignored, ...listed], coverage: { gaps: [], findings: [] }, threads: [] })
		expect(result.readiness.blocking.map(entry => [entry.kind, entry.finding.code, entry.finding.node, entry.finding.path])).toEqual(listed.map(item => ['knownContradiction', item.code, item.node, item.path]))
		expect(result.readiness.advisory).toEqual([])
	})

	it('lists a check that did not finish at the position of every definition a dependency brings in as advisory, and nothing unfinished (D579 (3), D411)', () => {
		const definitions = [
			{ id: 'T', kind: 'decisionTable', holder: 'x', from: ['r'] },
			{ id: 'F', kind: 'formula', holder: 'x', from: ['r'] },
			{ id: 'P', kind: 'predicate', holder: 'y', from: ['r'] },
			{ id: 'O', kind: 'operation', from: ['r'] },
		] as const
		const expansion = { scope: { id: 'r', kind: 'rule' }, nodes: [{ id: 'r', kind: 'rule', role: 'scope' }], references: [], stories: [], fixtures: [], lifecycles: [], definitions } as never
		const at = (kind: 'checkIncomplete' | 'unfinished', node: string, code: string, path: string) => ({ level: 'advisory' as const, kind, code, node, path, message: `${code} at ${node}${path}` })
		const listed = [
			at('checkIncomplete', 'O', 'operation.composition_check_incomplete', '/outcomes'),
			at('checkIncomplete', 'O', 'operation.selection_check_incomplete', '/outcomes/0'),
			at('checkIncomplete', 'O', 'operation.event_check_incomplete', '/outcomes/0/events/0'),
			at('checkIncomplete', 'x', 'decision_table.check_incomplete', '/decisionTable'),
			at('checkIncomplete', 'x', 'formula.sampling_incomplete', '/expression/formulas/F'),
			at('checkIncomplete', 'y', 'expression.limit', '/expression/predicates/P/predicate'),
		]
		const ignored = [
			// 同一條 Rule 的其他內容，和完全沒有帶進來的定義。
			at('checkIncomplete', 'x', 'formula.sampling_incomplete', '/expression/formulas/G'),
			at('checkIncomplete', 'x', 'property.sampling_incomplete', '/expression/properties/F'),
			at('checkIncomplete', 'x', 'anchor.sampling_incomplete', '/anchors/0/assume'),
			at('checkIncomplete', 'y', 'decision_table.check_incomplete', '/decisionTable'),
			at('checkIncomplete', 'z', 'operation.composition_check_incomplete', '/outcomes'),
			// 未完成的照 D411 不列。
			at('unfinished', 'x', 'decision_table.gap', '/decisionTable'),
			at('unfinished', 'x', 'formula.branch_unreachable', '/expression/formulas/F'),
			at('unfinished', 'O', 'operation.outcome_never_selected', '/outcomes/0'),
		]
		const result = computeHandoffReadiness({ source: MAIN, expansion, pinned: { resources: [] } as never, diagnostics: [...ignored, ...listed], coverage: { gaps: [], findings: [] }, threads: [] })
		expect(result.readiness.blocking).toEqual([])
		expect(result.readiness.advisory).toEqual(listed.map(item => ({ kind: 'checkIncomplete', finding: { code: item.code, node: item.node, path: item.path }, message: item.message })))
	})

	it('counts a waiver that names no finding on the Rule holding such a formula only while it covers the contradiction there (D411, D423)', async () => {
		// 只用字面值的公式：矛盾只牽涉 x8 自己，沒有寫 `finding` 的豁免綁得上（D329）。
		const money = { type: 'money', currency: 'TWD', scale: 0, min: '0' }
		const lit = (value: string) => ({ literal: { type: 'money', currency: 'TWD', value } })
		const workspace = await doorWorkspace([
			rule('tmp:x8', 'tmp:x', '手續費是一減二。', { expression: { formulas: { fee: { title: '手續費', type: money, expression: { op: 'sub', args: [lit('1'), lit('2')] } } } } }),
			rule('tmp:r8', 'tmp:f', '總費用是手續費。', { expression: { formulas: { total: { title: '總費用', type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'add', args: [{ formula: 'fee' }, lit('0')] } } } } }),
		])
		const { engine, ids } = workspace
		const name = namer(ids)
		const { evaluator, found } = await at(workspace)
		const fee = found.find(item => item.node === ids.x8 && item.code === 'formula.result_out_of_range')!
		expect(fee.path).toMatch(/^\/expression\/formulas\//u)
		const outside = (entries: readonly ReadinessEntry[]) => brief(entries, name).filter(row => row[2] === 'x8')
		const blocked = [['knownContradiction', 'formula.result_out_of_range', 'x8', fee.path]]
		expect(outside((await context(workspace, ids.f!)).readiness.blocking)).toEqual(blocked)

		const whole = bound(bindDecision(evaluator, found, { node: ids.x8!, kind: 'rule' }, { kind: 'waive' }))
		expect(whole.finding).toBeUndefined()
		const waived = await context(workspace, ids.f!, { threads: [thread('t1', { node: ids.x8! }, decided(whole))] })
		expect(outside(waived.readiness.blocking)).toEqual([])
		expect(waived.readiness.advisory.filter(entry => entry.finding.node === ids.x8).map(entry => [entry.finding.path, entry.waiver])).toEqual([[fee.path, 't1']])
		expect(waived.decisions.map(decision => [decision.ref, decision.inEffect])).toEqual([['t1', true]])

		// 公式改好之後這份豁免認不出和公式有關，不再列。
		await updateRule(engine, ids.x8!, data => {
			const expression = data.expression as { formulas: Record<string, JsonObject> }
			return { ...data, expression: { ...expression, formulas: Object.fromEntries(Object.entries(expression.formulas).map(([id, element]) => [id, { ...element, expression: { ...(element.expression as JsonObject), op: 'add' } }])) } }
		})
		clearDerivedIndexCache()
		const fixed = await context(workspace, ids.f!, { threads: [thread('t1', { node: ids.x8! }, decided(whole))] })
		expect(outside(fixed.readiness.blocking)).toEqual([])
		expect(fixed.decisions).toEqual([])
	})

	it('counts accepted evidence on a Rule and a waiver on the Lifecycle an anchor sits on, each while its digest holds (11 §6, D278)', async () => {
		const workspace = await doorWorkspace()
		const { engine, ids } = workspace
		await requireNeverLocked(workspace)
		const name = namer(ids)
		const first = await at(workspace)
		const accepted = bound(bindDecision(first.evaluator, first.found, { node: ids.c2!, kind: 'rule' }, { kind: 'accept_as_evidence' }))
		const onDoor = bound(bindDecision(first.evaluator, first.found, { node: ids.door!, kind: 'lifecycle' }, { kind: 'waive' }))
		const item = (built: HandoffContext, key: string) => built.items.find(candidate => candidate.ref === ids[key])!
		const kinds = (built: HandoffContext, key: string) => item(built, key).evidence!.map(entry => entry.kind)

		// 沒有 Decision：c2 沒有依據（覆蓋缺口）；門有必要的 assertion 不成立，r1 在門上的錨點不算依據。門整份帶進交接（W-03h3），
		// 必要 assertion 的 FAIL 是已知矛盾，列進 `blocking`（P1-25）。
		const before = await context(workspace, ids.f!)
		expect(brief(before.readiness.blocking, name)).toEqual([['knownContradiction', 'lifecycle.assertion_failed', 'door', expect.stringMatching(/^\/machines\//u)]])
		expect(brief(before.readiness.advisory, name)).toContainEqual(['coverageGap', 'coverage.no_evidence', 'c2', '/'])
		expect(item(before, 'c2')).toMatchObject({ coverage: 'gap', evidence: [] })
		expect(item(before, 'c2')).not.toHaveProperty('strongestLevel')
		expect(kinds(before, 'r1')).toEqual(['scenario'])

		const asked: (readonly string[])[] = []
		const threads = [
			thread('t1', { node: ids.c2! }, decided(accepted, '人工驗過稽核紀錄。')),
			// 門整份帶進來、列進 `pinned`（W-03h3）：錨定在它上面的 Decision 和留言串照一般的規則算，有沒有種類都列。
			thread('t2', { node: ids.door! }, decided(onDoor, '鎖是刻意保留的。')),
			thread('t3', { node: ids.door! }, { state: 'resolved', decision: { text: '門的命名照舊。', recordedAt: '2026-12-14T00:00:00.000Z' } }),
		]
		const built = await context(workspace, ids.f!, { threads, asked })
		expect(asked[0]).toContain(ids.door)
		expect(brief(built.readiness.advisory, name)).not.toContainEqual(['coverageGap', 'coverage.no_evidence', 'c2', '/'])
		expect(item(built, 'c2')).toMatchObject({ coverage: 'covered', strongestLevel: 'structure', evidence: [{ kind: 'accepted', decisionId: 't1' }] })
		expect(kinds(built, 'r1')).toEqual(['scenario', 'invariant_anchor'])
		expect(item(built, 'r1').evidence!.find(entry => entry.kind === 'invariant_anchor')!.claim).toMatch(/waived by Decision t2/u)
		expect(built.decisions.map(decision => [decision.ref, decision.kind, decision.inEffect, decision.binds?.map(bind => name(bind.node))])).toEqual([['t1', 'accept_as_evidence', true, ['c2']], ['t2', 'waive', true, ['door']], ['t3', undefined, undefined, undefined]])
		expect(built.unresolved.openThreads).toEqual([])
		// 門的必要 assertion 的 FAIL 有有效的豁免：從 `blocking` 移到 `advisory`，帶豁免的留言串。
		expect(built.readiness.blocking).toEqual([])
		expect(built.readiness.advisory.find(entry => entry.finding.code === 'lifecycle.assertion_failed')).toMatchObject({ kind: 'knownContradiction', waiver: 't2', finding: { node: ids.door } })
		// 門上還開著的阻擋性留言串照算。
		const open = await context(workspace, ids.f!, { threads: [...threads, thread('t4', { node: ids.door! })] })
		expect(open.unresolved.openThreads.map(item => item.ref)).toEqual(['t4'])
		expect(brief(open.readiness.blocking, name)).toEqual([['openBlockingThread', 'review.open_blocking_thread', 'door', '/']])
		expect(built.contextId).toBe(before.contextId)
		// 豁免不是驗證依據，接受為驗證依據也不是豁免：種類對調就都不算。
		const swapped = await context(workspace, ids.f!, { threads: [thread('t1', { node: ids.c2! }, decided({ ...accepted, kind: 'waive' })), thread('t2', { node: ids.door! }, decided({ ...onDoor, kind: 'accept_as_evidence' }))] })
		expect(item(swapped, 'c2').coverage).toBe('gap')
		expect(kinds(swapped, 'r1')).toEqual(['scenario'])
		// 指定了 finding 的 Lifecycle 豁免只涵蓋那一個矛盾；門只有這一個，涵蓋了就沒有未豁免的（好幾個時見上面「for that one assertion only」）。
		const narrow = await context(workspace, ids.f!, { threads: [thread('t2', { node: ids.door! }, decided({ ...onDoor, finding: first.one(ids.door!, 'lifecycle.assertion_failed') }))] })
		expect(kinds(narrow, 'r1')).toEqual(['scenario', 'invariant_anchor'])
		expect(narrow.decisions.map(decision => [decision.ref, decision.inEffect])).toEqual([['t2', true]])
		// 帶著 Decision 算的覆蓋照（索引、缺口擋不擋、Decision）記住：同一份索引上，缺口擋不擋各算各的、換一組 Decision 重算，
		// 再問一次原本那一組，結果和第一次相同（分頁和 `uri` 讀取每次都重組整份交接，共用同一份索引）。
		const index = await indexOf(engine)
		const on = (list: readonly HandoffThread[], gapsBlock?: boolean) => buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: MAIN, scope: ids.f!, gitCommit: 'commit-1', revisionOf: fileRevision(workspace.root), threads: async () => list, ...(gapsBlock === undefined ? {} : { gapsBlock }) })
		const doorOnly = [thread('t2', { node: ids.door! }, decided(onDoor))]
		const advised = await on(doorOnly)
		expect(brief(advised.readiness.advisory, name)).toContainEqual(['coverageGap', 'coverage.no_evidence', 'c2', '/'])
		expect(advised.readiness.blocking).toEqual([])
		expect(brief((await on(doorOnly, true)).readiness.blocking, name)).toEqual([['coverageGap', 'coverage.no_evidence', 'c2', '/']])
		const both = await on(threads)
		expect(both).toEqual(built)
		expect((await on(threads, true)).readiness.blocking).toEqual([])
		expect(await on(doorOnly)).toEqual(advised)
		expect(await on(threads)).toEqual(both)

		// c2 的內容改了：接受的依據失效，缺口回來；門沒有動，它的豁免還在。
		await updateRule(engine, ids.c2!, data => ({ ...data, statement: [{ text: '權限的判斷要能稽核，紀錄保存一年。' }] }))
		clearDerivedIndexCache()
		const changed = await context(workspace, ids.f!, { threads })
		expect(item(changed, 'c2')).toMatchObject({ coverage: 'gap', evidence: [] })
		expect(kinds(changed, 'r1')).toEqual(['scenario', 'invariant_anchor'])
		expect(changed.decisions.map(decision => [decision.ref, decision.inEffect])).toEqual([['t1', false], ['t2', true], ['t3', undefined]])
	})

	// Issue #269 review（D461、D387、D391、D394）：給了 `materials` 時，算進交接的留言串和 Decision 照樣從範圍內全部的節點找，不只從選到的
	// 材料找：同一條 Rule 的覆蓋和證據不隨選了哪些材料改變，`decisions` 也包含錨在沒選的種類上的 Decision。
	it('counts the same threads and Decisions whichever kinds of material are picked: coverage, evidence, decisions and readiness do not change (D461, D387, D458 example)', async () => {
		const workspace = await doorWorkspace()
		const { ids } = workspace
		await requireNeverLocked(workspace)
		const first = await at(workspace)
		// c2（Rule）接受為驗證依據；門（Lifecycle）的已知矛盾豁免掉；門上另外一串只有文字的 Decision。
		const accepted = bound(bindDecision(first.evaluator, first.found, { node: ids.c2!, kind: 'rule' }, { kind: 'accept_as_evidence' }))
		const onDoor = bound(bindDecision(first.evaluator, first.found, { node: ids.door!, kind: 'lifecycle' }, { kind: 'waive' }))
		const all = [
			thread('t1', { node: ids.c2! }, decided(accepted, '人工驗過稽核紀錄。')),
			thread('t2', { node: ids.door! }, decided(onDoor, '鎖是刻意保留的。')),
			thread('t3', { node: ids.door! }, { state: 'resolved', decision: { text: '門的命名照舊。', recordedAt: '2026-12-14T00:00:00.000Z' } }),
		]
		// 和服務一樣：只回錨定在要的 ID 上的留言串（`spec-source.ts` 的 `threadsOf`）。
		const build = async (materials?: readonly SpecMaterial[]) => buildHandoffMaterials({
			index: await indexOf(workspace.engine),
			policy: PRODUCT_IMPACT_POLICY,
			source: MAIN,
			scope: ids.f!,
			gitCommit: 'commit-1',
			revisionOf: fileRevision(workspace.root),
			threads: async anchorIds => all.filter(item => 'node' in item.anchor && anchorIds.includes(item.anchor.node)),
			...(materials === undefined ? {} : { materials: normalizeMaterials(materials)! }),
		})
		const whole = await build()
		const ruleOf = (built: Awaited<ReturnType<typeof build>>, key: string) => built.items.find(item => item.ref === ids[key])
		// 前提：三串都算進來；c2 靠 Decision 才有依據，r1 的 invariant 錨點靠門上的豁免成立（D278）。
		expect(whole.decisions!.map(decision => decision.ref)).toEqual(['t1', 't2', 't3'])
		expect(ruleOf(whole, 'c2')).toMatchObject({ coverage: 'covered', evidence: [expect.objectContaining({ kind: 'accepted' })] })
		expect(ruleOf(whole, 'r1')!.evidence!.map(entry => entry.kind)).toContain('invariant_anchor')
		for (const materials of [['decisions'], ['rules'], ['rules', 'decisions'], ['readiness'], ['definitions', 'decisions']] as const) {
			const picked = await build(materials)
			const label = materials.join()
			if (materials.includes('decisions' as never)) expect(picked.decisions, label).toEqual(whole.decisions)
			if (materials.includes('readiness' as never)) expect([picked.readiness, picked.unresolved], label).toEqual([whole.readiness, whole.unresolved])
			if (materials.includes('rules' as never)) for (const key of ['r1', 'r2', 'r3', 'c1', 'c2']) {
				const [got, want] = [ruleOf(picked, key)!, ruleOf(whole, key)!]
				expect([got.coverage, got.evidence, got.strongestLevel], `${label} ${key}`).toEqual([want.coverage, want.evidence, want.strongestLevel])
			}
		}
	})
})

// 驗收依據（W-03h3，docs/plan/phase-1.md 的 W-03h3 列和 P1-25；18 §2.1〔共識：D250、D357、D362、D363〕〔推得：D250、D354〕）：
// (1) P1-25：「Feature 範圍的交接包含它的 Rule、Clause 錨定的 Lifecycle 和 Scenario 的 `eventPath` 用到的 Lifecycle；digest 列進 `pinned`；
//     每一項 Lifecycle 分析結果都帶假設說明；必要 assertion 的 FAIL 列進 `blocking`，探索性 assertion 的 FAIL 列進 `advisory`」。
// (2) 結構化內文：「名詞和定義沿依賴遞移展開，digest 都列進 `pinned`，依賴鏈上的定義改了交接就過期（D362）」；決策表的區域、證據和
//     假設說明（D261、D265、D312）。(3) 例子表的狀態欄引用的 Lifecycle 加進 `lifecycles[]`。
// 定義的 digest 算哪些欄位、留言串算不算、探索性 assertion 的 FAIL 用哪一種列，是實作的判讀（`expansion.ts`、`pinned.ts`、
// `readiness.ts` 的檔頭），不是 RFC 的原文。
describe('Lifecycle content and structured content (W-03h3, P1-25; 18 §2.1; D250, D354, D357, D362, D363)', () => {
	const money = { type: 'money', currency: 'TWD', scale: 0, min: '0' }
	const twd = (value: string) => ({ literal: { type: 'money', currency: 'TWD', value } })
	const GATE = { subject: { title: '閘門', summary: '升起和放下' }, model: { kind: 'fsm', id: 'gate', initial: 'down', states: { down: { on: { raise: 'up' } }, up: { on: { lower: 'down' } } } } }
	const LAMP = { subject: { title: '燈', summary: '亮和暗' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { light: 'on' } }, on: { on: { dim: 'off' } } }, assertions: { neverOn: { kind: 'invariant', assert: { kind: 'not', of: { kind: 'state', is: 'on' } } } } } }
	const SPARE = { subject: { title: '備用', summary: '沒有人用' }, model: { kind: 'fsm', id: 'spare', initial: 'idle', states: { idle: { on: { wake: 'busy' } }, busy: { on: { rest: 'idle' } } } } }
	const formula = (title: string, expression: JsonObject): JsonObject => ({ title, type: money, expression })
	const Y1: JsonObject = { formulas: { base: formula('基本費', { op: 'add', args: [{ noun: 'deposit' }, twd('10')] }) }, predicates: { withinLimit: { title: '基本費不超過金額', predicate: { op: 'lte', args: [{ formula: 'base' }, { noun: 'amount' }] } } } }
	const X2 = { formulas: { fee: formula('手續費', { op: 'add', args: [{ formula: 'base' }, twd('50')] }), idle: formula('沒用到的公式', twd('1')) } }

	/**
	 * 門禁再加：r4 的公式「總額」= 名詞「金額」+ 公式「手續費」（訪客登記的 x2 持有）；「手續費」= 公式「基本費」+ 50（費率的 y1 持有）；
	 * 「基本費」= 名詞「押金」+ 10。r5 的決策表用閘門的狀態當條件；r6 錨定在門的 `opened`，帶 y1 的 Predicate「基本費不超過金額」。
	 * s8 的例子表有一欄是燈的狀態。沒有人用到的：Lifecycle「備用」、名詞「沒用到」、x2 的公式 `idle`、y2 的公式 `other`。
	 */
	const structured = (extra: readonly SemanticOperation[] = []) => doorWorkspace([
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: keyViewOf(GATE as never) },
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf(LAMP as never) },
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:spare', data: keyViewOf(SPARE as never) },
		{ op: 'create', kind: 'noun', alias: 'tmp:amount', data: { key: 'amount', title: '金額', definition: '這次要付的錢。', type: money } },
		{ op: 'create', kind: 'noun', alias: 'tmp:deposit', data: { key: 'deposit', title: '押金', definition: '門禁卡的押金。', type: money } },
		{ op: 'create', kind: 'noun', alias: 'tmp:unused', data: { key: 'unused', title: '沒用到', definition: '沒有人引用。', type: money } },
		{ op: 'create', kind: 'feature', alias: 'tmp:y', data: { title: '費率', summary: '各種費用怎麼算。' } },
		rule('tmp:y1', 'tmp:y', '基本費是押金加 10 元。', { expression: Y1 }),
		rule('tmp:y2', 'tmp:y', '另一種費用。', { expression: { formulas: { other: formula('另一種費用', twd('1')) } } }),
		rule('tmp:x2', 'tmp:x', '手續費是基本費加 50 元。', { expression: X2 }),
		rule('tmp:r4', 'tmp:f', '總額是金額加手續費。', { expression: { formulas: { total: formula('總額', { op: 'add', args: [{ noun: 'amount' }, { formula: 'fee' }] }) } } }),
		rule('tmp:r5', 'tmp:f', '閘門升起才放行。', { decisionTable: { key: 'gateOpen', inputs: [{ lifecycleId: 'tmp:gate' }], outputs: [{ key: 'pass', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'up', when: { gate: 'up' }, then: { pass: true } }, { key: 'otherwise', then: { pass: false } }] } }),
		rule('tmp:r6', 'tmp:f', '門開著時基本費不超過金額。', { anchors: [{ lifecycleId: 'tmp:door', state: 'opened', kind: 'invariant', predicate: 'withinLimit' }] }),
		scenario('tmp:s8', '燈亮時刷卡', ['tmp:r3'], { examples: { inputs: [{ lifecycleId: 'tmp:lamp' }], expects: [], rows: [{ title: '燈亮著', source: 'requirement', values: { lamp: 'on' }, expect: {} }] } }),
		...extra,
	])
	const byKey = (built: HandoffContext) => new Map(built.definitions.map(definition => [definition.key, definition]))
	const rewriteRule = async ({ engine, ids }: Workspace, key: string, parent: string, statement: string, expression: JsonObject) =>
		write(engine, [{ op: 'update', id: ids[key]!, data: { parent: ids[parent]!, statement, expression } }], { [ids[key]!]: await revisionOf(engine, 'rule', ids[key]!) })
	const rewriteLifecycle = async ({ engine, ids, root }: Workspace, key: string, change: (view: JsonObject) => JsonObject) => {
		const view = (await handoffItemContent(await indexOf(engine), ids[key]!, fileRevision(root)))!.data
		await write(engine, [{ op: 'update', id: ids[key]!, data: change(structuredClone(view) as JsonObject) }], { [ids[key]!]: await revisionOf(engine, 'lifecycle', ids[key]!) })
		clearDerivedIndexCache()
	}

	it('brings in whole the Lifecycles a Rule anchors on, a decision table conditions on, a Scenario walks or names in a state column (P1-25, D250, D354)', async () => {
		const workspace = await structured()
		const { ids } = workspace
		const name = namer(ids)
		const built = await context(workspace, ids.f!)
		expect(built.lifecycles.map(lifecycle => [name(lifecycle.ref), lifecycle.relations, lifecycle.from.map(name).sort()])).toEqual([
			['door', ['anchors.lifecycle', 'eventPath.lifecycle'], ['r1', 'r6', 's1']],
			['alarm', ['anchors.lifecycle'], ['c1']],
			['gate', ['decisionTable.lifecycle'], ['r5']],
			['lamp', ['examples.lifecycle'], ['s8']],
		])
		// 整份帶進來的不再只列參照；沒有人用到的不進來。
		expect(built.references.some(reference => reference.kind === 'lifecycle')).toBe(false)
		const door = built.lifecycles[0]!
		expect(door).toMatchObject({ title: '門', status: 'complete', digest: built.pinned.resources.find(resource => resource.ref === ids.door)!.digest, enabled: { status: 'complete', events: 5, states: 3 }, derivedPaths: { status: 'complete', coverage: 'effects', cases: 5 } })
		// 錨點：哪個事件、狀態上錨定了哪些 Rule（照 Lifecycle 自己的錨點表）。
		expect(door.anchors.map(anchor => [anchor.on, anchor.name, anchor.rules.map(item => [name(item.ref), item.kind])])).toEqual([['state', 'opened', [['r6', 'invariant']]], ['state', 'locked', [['r1', 'invariant']]]])
		// 每一項 Lifecycle 分析結果都帶假設說明（P1-25，D263）；衍生路徑帶「不是執行過的」的主張。
		for (const lifecycle of built.lifecycles) {
			expect(lifecycle.assumptions, lifecycle.title).toEqual(['Condition events are a free choice of the environment.', 'The model has no data.', 'The model does not count how many times something happened, unless the author wrote the count as states of the model; it has no time.'])
			expect(lifecycle.derivedPaths.claim, lifecycle.title).toMatch(/^Derived from the Lifecycle model, not executed/u)
			expect(parseHandoffUri(lifecycle.uri)).toMatchObject({ ref: lifecycle.ref, digest: lifecycle.digest })
		}
		// 整份交接的假設說明（18 §2.1）：決策表的欄各自獨立、抽樣通過不是證明、例子的值在整條事件序列上不變。
		expect(built.assumptions).toHaveLength(3)
		expect(built.assumptions.join('\n')).toMatch(/independently[\s\S]*not a proof[\s\S]*unchanged along the eventPath; the operation under test changes them/u)
		// assertion 的結果列在它的 Lifecycle 上。
		expect(built.lifecycles[3]!.assertions).toEqual([{ id: expect.any(String), key: 'neverOn', necessary: false, kind: 'invariant', status: 'fail' }])

		// Lifecycle 當範圍：它自己也在 `lifecycles[]`，關係多一個 `scope`。
		const ofDoor = await context(workspace, ids.door!)
		expect(ofDoor.lifecycles.map(lifecycle => [name(lifecycle.ref), lifecycle.relations])).toContainEqual(['door', ['anchors.lifecycle', 'eventPath.lifecycle', 'scope']])
		// 沒有 Rule 錨定在它上面的 Lifecycle（18 §2 第 0 步只看錨點）：只有它自己。
		const ofSpare = await context(workspace, ids.spare!)
		expect(ofSpare.lifecycles.map(lifecycle => [name(lifecycle.ref), lifecycle.relations, lifecycle.from])).toEqual([['spare', ['scope'], []]])
		expect(ofSpare.pinned.resources.map(resource => [name(resource.ref), resource.kind])).toEqual([['spare', 'lifecycle']])
	})

	// review 第一輪：帶進來的 Lifecycle 的錨點表列到範圍外的 Rule 時，那條 Rule 要列參照（不然 ref 讀不到）；名詞 `definition` 文字的
	// 引用照 18 §2.1 只列參照（原本整個漏掉）；用 `uri` 讀 Lifecycle 的分析結果也帶假設說明（P1-25、D263）。
	it('lists as references the out-of-scope Rules anchored on a Lifecycle it brings in, and what an expanded noun\'s definition text refers to (18 §2.1)', async () => {
		const workspace = await structured([
			rule('tmp:x9', 'tmp:x', '訪客不能鎖門。', { anchors: [{ lifecycleId: 'tmp:door', event: 'lock', kind: 'invariant' }] }),
			{ op: 'create', kind: 'noun', alias: 'tmp:bond', data: { key: 'bond', title: '保證金', definition: '另一筆錢。', type: money } },
			{ op: 'create', kind: 'noun', alias: 'tmp:pledge', data: { key: 'pledge', title: '質押', definition: '等同{{ref:bond}}，也參考{{ref:amount}}。', type: money } },
			rule('tmp:r7', 'tmp:f', '質押不能是負的。', { expression: { predicates: { pledged: { title: '有質押', predicate: { op: 'gte', args: [{ noun: 'pledge' }, twd('0')] } } } } }),
		])
		const { ids } = workspace
		const name = namer(ids)
		const built = await context(workspace, ids.f!)
		const door = built.lifecycles.find(lifecycle => lifecycle.ref === ids.door)!
		expect(door.anchors.map(anchor => [anchor.on, anchor.name, anchor.rules.map(item => name(item.ref))])).toEqual([['event', 'lock', ['x9']], ['state', 'opened', ['r6']], ['state', 'locked', ['r1']]])
		const references = new Map(built.references.map(reference => [name(reference.ref), reference]))
		expect(references.get('x9')).toMatchObject({ kind: 'rule', relations: ['lifecycle.anchor'], from: [ids.door] })
		const read = async (id: string) => (await handoffItemContent(await indexOf(workspace.engine), id, fileRevision(workspace.root)))!
		expect((await read(parseHandoffUri(references.get('x9')!.uri).ref)).statementText).toBe('訪客不能鎖門。')
		// 名詞「質押」展開了；它的 `definition` 文字引用的「保證金」只列參照、不展開，引用到已經展開的「金額」不重複列。
		expect(built.nouns.map(noun => noun.key)).toContain('pledge')
		expect(built.nouns.map(noun => noun.key)).not.toContain('bond')
		expect(references.get('bond')).toMatchObject({ kind: 'noun', relations: ['definition.ref'], from: [ids.pledge] })
		expect(references.has('amount')).toBe(false)
		expect(built.pinned.resources.some(resource => resource.ref === ids.bond || resource.ref === ids.x9)).toBe(false)

		// 用 `uri` 讀到的分析結果也帶假設說明。
		expect((await read(ids.door!)).lifecycleViews!.assumptions).toEqual(door.assumptions)
	})

	// review 第二輪：`definition` 文字引用到自己、範圍內的節點、已經刪除的目標都不列參照（拿掉「範圍內」或「已刪除」的過濾，這個測試會失敗；
	// 引用到自己的那一筆是跟著展開的名詞一起從參照拿掉的）。
	it('does not list a noun\'s own name, a node in scope or a deleted target that its definition text refers to', async () => {
		const workspace = await structured([
			{ op: 'create', kind: 'noun', alias: 'tmp:gone', data: { key: 'gone', title: '停用的', definition: '已經不用。', type: money } },
			{ op: 'create', kind: 'noun', alias: 'tmp:pledge', data: { key: 'pledge', title: '質押', definition: '{{ref:pledge}}照「{{ref:tmp:r3}}」算，以前叫{{ref:gone}}。', type: money } },
			rule('tmp:r7', 'tmp:f', '質押不能是負的。', { expression: { predicates: { pledged: { title: '有質押', predicate: { op: 'gte', args: [{ noun: 'pledge' }, twd('0')] } } } } }),
		])
		const { engine, ids } = workspace
		await softDelete(engine, 'noun', ids.gone!)
		clearDerivedIndexCache()
		const index = await indexOf(engine)
		// 索引裡這三個引用都在：下面沒有列，是展開濾掉的。
		expect(index.referencesFrom(ids.pledge!).filter(reference => reference.relation === 'definition.ref').map(reference => reference.target).sort()).toEqual([ids.gone, ids.pledge, ids.r3].sort())
		const built = await context(workspace, ids.f!)
		expect(built.nouns.map(noun => noun.key)).toContain('pledge')
		expect(built.references.filter(reference => reference.relations.includes('definition.ref'))).toEqual([])
		expect(built.references.some(reference => [ids.gone, ids.pledge, ids.r3].includes(reference.ref))).toBe(false)
	})

	it('pins each Lifecycle by its behaviour: a change of behaviour makes the handoff stale, a renamed key or an unused Lifecycle does not (P1-25, D281)', async () => {
		const workspace = await structured()
		const { ids } = workspace
		const before = await pins(workspace, ids.f!)
		for (const key of ['door', 'alarm', 'gate', 'lamp']) expect(before.pinned.resources.find(resource => resource.ref === ids[key]), key).toEqual({ ref: ids[key], kind: 'lifecycle', digest: expect.stringMatching(/^sha256:/u), revision: expect.any(String) })
		expect(before.pinned.resources.some(resource => resource.ref === ids.spare)).toBe(false)
		// 只改 key（事件 raise 改名成 lift）、改沒有人用到的 Lifecycle：不過期。
		await rewriteLifecycle(workspace, 'gate', (view) => {
			const machine = (view.machines as Record<string, { events: Record<string, JsonObject>; states: Record<string, { on: Record<string, string> }> }>).gate!
			machine.events = { lift: machine.events.raise!, lower: machine.events.lower! }
			machine.states.down!.on = { lift: 'up' }
			return view
		})
		await rewriteLifecycle(workspace, 'spare', (view) => {
			const machine = (view.machines as Record<string, { states: Record<string, { on: Record<string, string> }> }>).spare!
			machine.states.busy!.on = { rest: 'idle', wake: 'busy' }
			return view
		})
		const renamed = await pins(workspace, ids.f!, MAIN, 'commit-2')
		expect(renamed.contextId).toBe(before.contextId)
		// 行為改了（閘門升起後還能再升）：過期，指出是哪一份 Lifecycle。
		await rewriteLifecycle(workspace, 'gate', (view) => {
			const machine = (view.machines as Record<string, { states: Record<string, { on: Record<string, string> }> }>).gate!
			machine.states.up!.on = { lower: 'down', lift: 'up' }
			return view
		})
		const changed = await pins(workspace, ids.f!, MAIN, 'commit-3')
		expect(changed.contextId).not.toBe(before.contextId)
		expect(compareHandoffPins(before.pinned, changed.pinned)).toEqual({ nodes: { added: [], removed: [] }, resources: { changed: [{ ref: ids.gate, kind: 'lifecycle' }], added: [], removed: [] } })
	})

	it('lists a failed necessary assertion under blocking and a failed exploratory one under advisory, with the other findings of the Lifecycles brought in (P1-25, D265)', async () => {
		const workspace = await structured()
		const { ids } = workspace
		const name = namer(ids)
		// 燈的 assertion「永遠不亮」是探索性的：它不成立，只列進 `advisory`。
		const exploratory = await context(workspace, ids.f!)
		expect(exploratory.readiness.blocking).toEqual([])
		const failed = exploratory.readiness.advisory.filter(entry => entry.finding.code === 'lifecycle.assertion_failed')
		expect(failed.map(entry => [entry.kind, name(entry.finding.node)])).toEqual([['information', 'lamp']])
		// Lifecycle 自己的其他診斷照四種分類：還沒寫敘述是未完成，列進 `advisory`；沒有人用到的 Lifecycle（備用）的不列。
		const others = brief(exploratory.readiness.advisory, name).filter(entry => entry[1]!.startsWith('lifecycle.') && entry[1] !== 'lifecycle.assertion_failed')
		expect([...new Set(others.map(entry => entry[0]))]).toEqual(['unfinished'])
		expect(sorted([...new Set(others.map(entry => entry[2]!))])).toEqual(['alarm', 'door', 'gate', 'lamp'])
		// 同一份診斷也列在 `lifecycles[]` 上（`path` 是 key 檢視的）。
		const lamp = exploratory.lifecycles.find(lifecycle => lifecycle.ref === ids.lamp)!
		expect(lamp.diagnostics.find(item => item.code === 'lifecycle.assertion_failed')).toMatchObject({ kind: 'information', path: '/machines/lamp/assertions/neverOn' })
		// 標成必要之後是已知矛盾：列進 `blocking`。
		await rewriteLifecycle(workspace, 'lamp', (view) => {
			(view.machines as Record<string, { assertions: Record<string, { necessary: boolean }> }>).lamp!.assertions.neverOn!.necessary = true
			return view
		})
		const necessary = await context(workspace, ids.f!)
		expect(brief(necessary.readiness.blocking, name)).toEqual([['knownContradiction', 'lifecycle.assertion_failed', 'lamp', expect.stringMatching(/^\/machines\//u)]])
		expect(necessary.readiness.advisory.some(entry => entry.finding.code === 'lifecycle.assertion_failed')).toBe(false)
		expect(necessary.lifecycles.find(lifecycle => lifecycle.ref === ids.lamp)!.assertions).toMatchObject([{ key: 'neverOn', necessary: true, status: 'fail' }])
		// Lifecycle 當範圍時它自己的診斷也算（W-03h1 留到這裡的）。
		const ofLamp = await context(workspace, ids.lamp!)
		expect(brief(ofLamp.readiness.blocking, name)).toContainEqual(['knownContradiction', 'lifecycle.assertion_failed', 'lamp', expect.any(String)])
	})

	it('expands nouns and definitions transitively along their dependencies, across Rules and Features, and only the definitions (D362)', async () => {
		const workspace = await structured()
		const { ids } = workspace
		const name = namer(ids)
		const built = await context(workspace, ids.f!)
		const definitions = byKey(built)
		expect(sorted([...definitions.keys()])).toEqual(['access', 'base', 'fee', 'gateOpen', 'total', 'withinLimit'])
		const refOf = new Map([...built.definitions.map(definition => [definition.ref, definition.key] as const), ...built.nouns.map(noun => [noun.ref, noun.key] as const)])
		const shape = (key: string) => {
			const definition = definitions.get(key)!
			return { kind: definition.kind, holder: name(definition.holder), from: definition.from.map(name).sort(), dependencies: definition.dependencies.map(ref => refOf.get(ref)).sort() }
		}
		expect(shape('total')).toEqual({ kind: 'formula', holder: 'r4', from: ['r4'], dependencies: ['amount', 'fee'] })
		// 「手續費」在別的 Feature 的 Rule 上，「基本費」再遠一層：都展開（D362 修訂「再走一步，不遞迴」）。
		expect(shape('fee')).toEqual({ kind: 'formula', holder: 'x2', from: ['r4'], dependencies: ['base'] })
		expect(shape('base')).toEqual({ kind: 'formula', holder: 'y1', from: ['r4', 'r6'], dependencies: ['deposit'] })
		expect(shape('withinLimit')).toEqual({ kind: 'predicate', holder: 'y1', from: ['r6'], dependencies: ['amount', 'base'] })
		expect(shape('access')).toEqual({ kind: 'decisionTable', holder: 'r2', from: ['r2', 's5'], dependencies: ['role'] })
		expect(shape('gateOpen')).toEqual({ kind: 'decisionTable', holder: 'r5', from: ['r5'], dependencies: [] })
		expect(definitions.get('fee')).toMatchObject({ title: '手續費', text: '手續費 = (基本費 + 50 TWD)' })
		// 決策表帶檢查器的假設說明（D263、D312）。
		expect(definitions.get('access')!.assumptions).toEqual([expect.stringMatching(/independently/u)])
		// 名詞：定義文字、型別和 JSON Schema。
		expect(built.nouns.map(noun => [noun.key, noun.title, noun.definition, noun.from.map(name).sort()])).toEqual([['role', '角色', '使用者的角色。', ['r2', 's2', 's5']], ['amount', '金額', '這次要付的錢。', ['r4', 'r6']], ['deposit', '押金', '門禁卡的押金。', ['r4', 'r6']]])
		expect(built.nouns[1]).toMatchObject({ type: expect.stringMatching(/money/u), currency: 'TWD', jsonSchema: expect.any(Object) })
		// 只展開定義本身：持有它的 Rule 只列參照（它的其他公式、它的 Feature 和同一個 Feature 的其他 Rule 都不進來）。
		const references = new Map(built.references.map(reference => [name(reference.ref), reference]))
		expect(sorted([...references.keys()])).toEqual(['c', 'x1', 'x2', 'y1'])
		expect(references.get('y1')!.from.map(name).sort()).toEqual(['r4', 'r6'])
		expect(references.get('y1')!.relations).toContain('definition.dependency')
		expect(built.items.some(item => [ids.x2, ids.y1, ids.y2].includes(item.ref))).toBe(false)
		// 每個展開的定義和名詞都讀得到內容。
		const index = await indexOf(workspace.engine)
		for (const entry of [...built.definitions, ...built.nouns]) expect(await handoffItemContent(index, entry.ref), entry.key).toBeDefined()
	})

	it('pins every expanded noun and definition: a change anywhere on a dependency chain makes the handoff stale, the rest of the holding Rule does not (D362)', async () => {
		const workspace = await structured()
		const { engine, ids } = workspace
		const built = await context(workspace, ids.f!)
		const definitions = byKey(built)
		const before = await pins(workspace, ids.f!)
		const pinned = (ref: string) => before.pinned.resources.find(resource => resource.ref === ref)
		// 公式、Predicate、決策表：`holder` 是持有它的 Rule，沒有自己的 revision；名詞是節點。
		for (const [key, holder] of [['total', 'r4'], ['fee', 'x2'], ['base', 'y1'], ['withinLimit', 'y1'], ['access', 'r2'], ['gateOpen', 'r5']] as const)
			expect(pinned(definitions.get(key)!.ref), key).toEqual({ ref: definitions.get(key)!.ref, kind: definitions.get(key)!.kind, digest: expect.stringMatching(/^sha256:/u), holder: ids[holder] })
		for (const key of ['role', 'amount', 'deposit']) expect(pinned(ids[key]!), key).toEqual({ ref: ids[key], kind: 'noun', digest: expect.stringMatching(/^sha256:/u), revision: await revisionOf(engine, 'noun', ids[key]!) })
		for (const outside of ['x2', 'y1', 'y2', 'unused']) expect(pinned(ids[outside]!), outside).toBeUndefined()
		expect(new Set(before.pinned.resources.map(resource => resource.digest)).size).toBe(before.pinned.resources.length)
		expect(handoffAnchorIds(before.pinned)).not.toContain(definitions.get('fee')!.ref)

		// 持有定義的 Rule 的其他內容（文字、沒用到的公式）、同一個 Feature 的其他 Rule、沒有人引用的名詞：不過期。
		await rewriteRule(workspace, 'x2', 'x', '手續費是基本費加 50 元，四捨五入。', { formulas: { ...X2.formulas, idle: formula('沒用到的公式', twd('2')) } })
		await rewriteRule(workspace, 'y2', 'y', '另一種費用。', { formulas: { other: formula('另一種費用', twd('3')) } })
		await write(engine, [{ op: 'update', id: ids.unused!, data: { key: 'unused', title: '還是沒用到', definition: '沒有人引用。', type: money } }], { [ids.unused!]: await revisionOf(engine, 'noun', ids.unused!) })
		const unrelated = await pins(workspace, ids.f!, MAIN, 'commit-2')
		expect(unrelated.contextId).toBe(before.contextId)

		// 依賴鏈最遠的那個公式改了（另一個 Feature 的 y1 的「基本費」）：過期，指出是哪一個定義。
		await rewriteRule(workspace, 'y1', 'y', '基本費是押金加 10 元。', { ...Y1, formulas: { base: formula('基本費', { op: 'add', args: [{ noun: 'deposit' }, twd('20')] }) } })
		const changed = await pins(workspace, ids.f!, MAIN, 'commit-3')
		expect(changed.contextId).not.toBe(before.contextId)
		expect(compareHandoffPins(before.pinned, changed.pinned)).toEqual({ nodes: { added: [], removed: [] }, resources: { changed: [{ ref: definitions.get('base')!.ref, kind: 'formula', holder: ids.y1 }], added: [], removed: [] } })
		// 鏈上的名詞改了也過期。
		await write(engine, [{ op: 'update', id: ids.deposit!, data: { key: 'deposit', title: '押金', definition: '門禁卡的押金。', type: { ...money, min: '100' } } }], { [ids.deposit!]: await revisionOf(engine, 'noun', ids.deposit!) })
		const noun = await pins(workspace, ids.f!, MAIN, 'commit-4')
		expect(compareHandoffPins(changed.pinned, noun.pinned).resources.changed).toEqual([{ ref: ids.deposit, kind: 'noun' }])
		// 定義不再依賴它（「手續費」改成固定 50 元）：「基本費」還被 r6 的 Predicate 用到，留著；r4 不再是它的來源。
		await rewriteRule(workspace, 'x2', 'x', '手續費是 50 元。', { formulas: { fee: formula('手續費', twd('50')), idle: X2.formulas.idle } })
		clearDerivedIndexCache()
		const after = await context(workspace, ids.f!)
		const name = namer(ids)
		expect(byKey(after).get('base')!.from.map(name)).toEqual(['r6'])
		expect(byKey(after).get('fee')!.dependencies).toEqual([])
	})

	it('leaves soft-deleted definitions, nouns and Lifecycles out (D58)', async () => {
		const workspace = await structured()
		const { engine, ids } = workspace
		await softDelete(engine, 'rule', ids.x2!)
		await write(engine, [{ op: 'delete', id: ids.lamp! }], { [ids.lamp!]: await revisionOf(engine, 'lifecycle', ids.lamp!) })
		await softDelete(engine, 'noun', ids.role!)
		clearDerivedIndexCache()
		const built = await context(workspace, ids.f!)
		expect(sorted([...byKey(built).keys()])).toEqual(['access', 'base', 'gateOpen', 'total', 'withinLimit'])
		expect(built.lifecycles.some(lifecycle => lifecycle.ref === ids.lamp)).toBe(false)
		expect(built.nouns.some(noun => noun.ref === ids.role)).toBe(false)
		for (const gone of [ids.lamp!, ids.role!]) expect(built.pinned.resources.some(resource => resource.ref === gone)).toBe(false)
		// 失效的引用照舊是失效的關聯（01 §3）。
		expect(built.readiness.blocking.some(entry => entry.kind === 'danglingLink')).toBe(true)
	})

	it('reads a Lifecycle, a noun and each kind of definition through its uri (18 §2: content is read through the uri)', async () => {
		const workspace = await structured()
		const { engine, ids, root } = workspace
		const built = await context(workspace, ids.f!)
		const definitions = byKey(built)
		const index = await indexOf(engine)
		const read = async (id: string) => (await handoffItemContent(index, id, fileRevision(root)))!
		// Lifecycle：key 檢視、檢查的結果、可用事件表和衍生路徑。
		const door = await read(ids.door!)
		expect(door.revision).toBe(await revisionOf(engine, 'lifecycle', ids.door!))
		expect(door.lifecycle).toMatchObject({ status: 'complete', digest: built.lifecycles[0]!.digest })
		expect(door.lifecycleViews!.enabled).toMatchObject({ status: 'complete', events: ['open', 'denied', 'close', 'lock', 'unlock'], total: 3 })
		const enabled = door.lifecycleViews!.enabled!
		expect('rows' in enabled ? enabled.rows.map(row => [row.state, row.transitions.map(transition => transition.event)]) : enabled).toEqual([[['closed'], ['open', 'denied']], [['opened'], ['close', 'lock']], [['locked'], ['unlock']]])
		const paths = door.lifecycleViews!.derivedPaths
		expect(paths).toMatchObject({ status: 'complete', coverage: 'effects', claim: built.lifecycles[0]!.derivedPaths.claim })
		expect(paths.paths).toHaveLength(built.lifecycles[0]!.derivedPaths.cases)
		expect(paths.paths.map(path => path.events.map(event => event.key))).toContainEqual(['open', 'lock'])
		for (const path of paths.paths) expect(path.id).toMatch(/\S/u)
		// 名詞：讀取工具的那一份，帶型別。
		const amount = await read(ids.amount!)
		expect(amount.data).toMatchObject({ key: 'amount', title: '金額' })
		expect(amount.noun).toMatchObject({ type: 'money TWD(0)', currency: 'TWD' })
		// 公式和 Predicate：元素的 key 檢視和它自己那一筆定義（文字、依賴）；revision 是持有它的 Rule 的。
		const fee = await read(definitions.get('fee')!.ref)
		expect(fee.revision).toBe(await revisionOf(engine, 'rule', ids.x2!))
		expect(fee.data).toMatchObject({ id: definitions.get('fee')!.ref, title: '手續費', expression: { op: 'add', args: [{ formula: 'base' }, twd('50')] } })
		expect(fee.definitions).toHaveLength(1)
		expect(fee.definitions![0]).toMatchObject({ id: definitions.get('fee')!.ref, key: 'fee', kind: 'formula' })
		const within = await read(definitions.get('withinLimit')!.ref)
		expect(within.data).toMatchObject({ title: '基本費不超過金額', predicate: { op: 'lte' } })
		expect(within.definitions![0]).toMatchObject({ key: 'withinLimit', kind: 'predicate' })
		// 決策表：表的 key 檢視、檢查器的分析和表的診斷。
		const access = await read(definitions.get('access')!.ref)
		expect(access.revision).toBe(await revisionOf(engine, 'rule', ids.r2!))
		expect(access.data.decisionTable).toMatchObject({ key: 'access', hitPolicy: 'unique', rules: [{ key: 'admin' }, { key: 'guest' }] })
		expect(access.analysis).toBeDefined()
		expect(access.diagnostics).toEqual([])
		// x1 的表有矛盾：範圍是 s4 時它展開，讀它的內容看得到診斷。
		const ofScenario = await context(workspace, ids.s4!)
		const visitor = await read(byKey(ofScenario).get('visitor')!.ref)
		expect(visitor.diagnostics.map(item => item.code)).toContain('decision_table.contradiction')
	})
})

describe('the context, its uris and paging (18 §2 output; D78, D261, D264, D312)', () => {
	it('describes each item with a title, a summary and a uri, and each Rule with its evidence', async () => {
		const workspace = await doorWorkspace()
		const { ids } = workspace
		const built = await context(workspace, ids.f!)
		const item = (key: string) => built.items.find(candidate => candidate.ref === ids[key])!
		expect(item('f')).toEqual({ ref: ids.f, kind: 'feature', role: 'scope', title: '門禁', summary: '誰能開門。', uri: expect.any(String) })
		expect(item('r3')).toMatchObject({ kind: 'rule', title: '刷卡要留下紀錄。', summary: '刷卡要留下紀錄。', parent: ids.f, coverage: 'covered' })
		expect(item('s2')).toMatchObject({ kind: 'scenario', title: '管理員開門', summary: 'given: 角色是管理員\nwhen: 使用者刷卡\nthen: 門打開' })
		expect(item('s2')).not.toHaveProperty('coverage')
		// 每一項證據帶種類、層級、主張和假設（D264、D265、D312）。
		const evidence = (key: string) => item(key).evidence!.map(entry => [entry.kind, entry.level])
		expect(evidence('r1')).toEqual([['scenario', 'structure'], ['invariant_anchor', 'structure']])
		expect(evidence('r2')).toEqual([['scenario', 'examples'], ['decision_table', 'proved']])
		expect(evidence('r3')).toEqual([['scenario', 'structure']])
		// c1 的依據之一是只示範它的 s3，s3 不在項目裡（共用政策的 Scenario 不展開）；另一項是它在警報上的 invariant 錨點。
		expect(item('c1').evidence).toEqual([expect.objectContaining({ kind: 'scenario', scenarioId: ids.s3 }), expect.objectContaining({ kind: 'invariant_anchor', lifecycleId: ids.alarm })])
		expect(item('c2')).toMatchObject({ coverage: 'gap', evidence: [] })
		for (const entry of built.items.flatMap(candidate => candidate.evidence ?? [])) {
			expect(entry.claim).toMatch(/\S/u)
			expect(Array.isArray(entry.assumptions)).toBe(true)
		}
		expect(built.authority).toBe(HANDOFF_AUTHORITY_STATEMENT)
		expect(built.authority).toContain('Structured content is authoritative')
	})

	it('marks a change-set source as an unapproved preview (18 §2 input, D84)', async () => {
		const workspace = await doorWorkspace()
		const { ids } = workspace
		expect((await context(workspace, ids.f!, { gitCommit: 'abc' })).provenance).toEqual({ source: { branch: 'main' }, gitCommit: 'abc', preview: false, approval: 'merged' })
		expect((await context(workspace, ids.f!, { source: { changeSetId: 'cs-1' }, gitCommit: 'def' })).provenance).toEqual({ source: { changeSetId: 'cs-1' }, gitCommit: 'def', preview: true, approval: 'unapproved' })
	})

	it('gives every item, reference, Story and example data a uri that names the context, the node and its pinned digest', async () => {
		const workspace = await doorWorkspace()
		const { ids } = workspace
		const built = await context(workspace, ids.f!, { source: { changeSetId: 'cs-1' } })
		const digest = (ref: string) => built.pinned.resources.find(resource => resource.ref === ref)?.digest
		for (const entry of [...built.items, ...built.stories, ...built.fixtures]) expect(parseHandoffUri(entry.uri), entry.ref).toEqual({ source: { changeSetId: 'cs-1' }, scope: ids.f, contextId: built.contextId, ref: entry.ref, digest: digest(entry.ref) })
		// 只列參照的節點沒有 pin，uri 不帶 digest。
		for (const reference of built.references) expect(parseHandoffUri(reference.uri), reference.ref).toEqual({ source: { changeSetId: 'cs-1' }, scope: ids.f, contextId: built.contextId, ref: reference.ref })
	})

	it('round-trips a uri and refuses anything else', () => {
		const parts = { source: { branch: 'release/1.0 & β' }, scope: 'scope-1', contextId: 'hc1-abc', ref: 'ref-1', digest: 'sha256:xyz' } as const
		expect(handoffUri(parts)).toMatch(/^specdesk:\/\/handoff\?branch=release%2F1\.0\+%26\+/u)
		expect(parseHandoffUri(handoffUri(parts))).toEqual(parts)
		const withoutDigest = { scope: parts.scope, contextId: parts.contextId, ref: parts.ref }
		expect(parseHandoffUri(handoffUri({ ...withoutDigest, source: { changeSetId: 'cs 1' } }))).toEqual({ ...withoutDigest, source: { changeSetId: 'cs 1' } })
		const ok = 'specdesk://handoff?branch=main&scope=s&context=c&ref=r'
		expect(parseHandoffUri(ok)).toEqual({ source: { branch: 'main' }, scope: 's', contextId: 'c', ref: 'r' })
		for (const bad of [
			'',
			'https://example.test/handoff?branch=main&scope=s&context=c&ref=r',
			'specdesk://handoff',
			'specdesk://handoff?scope=s&context=c&ref=r',
			`${ok}&changeSet=cs`,
			`${ok}&branch=other`,
			`${ok}&extra=1`,
			`${ok}&digest=`,
			'specdesk://handoff?branch=&scope=s&context=c&ref=r',
			'specdesk://handoff?branch=main&context=c&ref=r',
			'specdesk://handoff?branch=main&scope=s&ref=r',
			'specdesk://handoff?branch=main&scope=s&context=c',
		]) expect(requestError(() => parseHandoffUri(bad)), bad).toBe('handoff.invalid_uri')
	})

	it('reads the content of one node as the read tools give it (18 §2: content is read through the uri)', async () => {
		const workspace = await doorWorkspace()
		const { engine, ids, root } = workspace
		const index = await indexOf(engine)
		const read = (id: string) => handoffItemContent(index, id, fileRevision(root))
		const ruleContent = (await read(ids.r2!))!
		expect(ruleContent.revision).toBe(await revisionOf(engine, 'rule', ids.r2!))
		expect(ruleContent.statementText).toBe('管理員可以開門，訪客不行。')
		// key 檢視：決策表用 key 讀。
		expect(ruleContent.data.decisionTable).toMatchObject({ key: 'access', inputs: [{ source: 'role' }], hitPolicy: 'unique', rules: [{ key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }, { key: 'guest' }] })
		const scenarioContent = (await read(ids.s5!))!
		expect(scenarioContent.examples).toBeDefined()
		expect(scenarioContent.stepsText).toBeDefined()
		expect((await read(ids.s1!))!.replay).toMatchObject({ status: 'walked' })
		// Lifecycle 是 key 檢視和檢查的結果，加上可用事件表和衍生路徑（W-03h3；細節在「structured content」那一組）；範例資料回存放的內容。
		expect((await read(ids.door!))!.data).toMatchObject({ root: 'door', machines: { door: { initial: 'closed', states: { locked: { on: { unlock: 'opened' } } } } } })
		expect((await read(ids.fx!))!).toEqual({ revision: await revisionOf(engine, 'fixture', ids.fx!), data: await stored(engine, 'fixture', ids.fx!), diagnostics: [] })
		expect(await read('019a0000-0000-7000-8000-000000000000')).toBeUndefined()
	})

	it('pages the items with a cursor that remembers which context it came from (D78)', () => {
		const items = Array.from({ length: 5 }, (_, index) => ({ ref: `n${index}` }) as HandoffItem)
		const first = pageHandoffItems(items, 'hc1-a', { limit: 2 })
		expect(first).toEqual({ items: items.slice(0, 2), nextCursor: '2:hc1-a' })
		const second = pageHandoffItems(items, 'hc1-b', { limit: 2, cursor: first.nextCursor! })
		// 翻頁中間內容改了：cursor 帶的是上一頁那份交接的 `contextId`。
		expect(second).toEqual({ items: items.slice(2, 4), nextCursor: '4:hc1-b', cursorContextId: 'hc1-a' })
		expect(pageHandoffItems(items, 'hc1-b', { limit: 2, cursor: second.nextCursor! })).toEqual({ items: items.slice(4), cursorContextId: 'hc1-b' })
		expect(pageHandoffItems(items, 'hc1-a', { cursor: '9:hc1-a' })).toEqual({ items: [], cursorContextId: 'hc1-a' })
		// 預設和上下限。
		const many = Array.from({ length: MAX_HANDOFF_LIMIT + 10 }, (_, index) => ({ ref: `n${index}` }) as HandoffItem)
		expect(pageHandoffItems(many, 'c').items).toHaveLength(DEFAULT_HANDOFF_LIMIT)
		expect(pageHandoffItems(many, 'c', { limit: 100_000 }).items).toHaveLength(MAX_HANDOFF_LIMIT)
		expect(pageHandoffItems(many, 'c', { limit: 0 }).items).toHaveLength(1)
		for (const bad of ['', 'x', '2', ':hc1-a', '2:', '-1:hc1-a', '1.5:hc1-a', '1e3:hc1-a']) expect(requestError(() => pageHandoffItems(items, 'hc1-a', { cursor: bad })), bad).toBe('handoff.invalid_cursor')
	})
})

// 驗收依據（Issue #263；18 §2「base 上就有的項目」〔共識：D459〕，比對規則同 handoff §1.2.20 的 `validate_change_set`）：
// (1) 來源是變更集時，`readiness` 裡由 validate 的診斷和覆蓋報告來的每一項和 base 上同一組檢查的結果比，相同的標 `preExisting: true`。
// (2) 診斷比等級、診斷碼、檔案、位置、節點和目標；覆蓋報告比診斷碼、節點、位置和目標；都不比訊息；base 上有幾筆就最多標幾筆。
// (3) `unresolved.danglingLinks`、`validation` 的對應項目一起標。(4) 阻擋和建議的分法、豁免不變；開著的阻擋性留言串不標。
// (5) `readiness.base` 是比對的 commit；讀不到時是 null、都不標；來源是長期分支時沒有 `base`、不標。
describe('items already on the change set\'s base (Issue #263; 18 §2, D459)', () => {
	const strip = (entries: readonly ReadinessEntry[]) => entries.map(entry => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'preExisting')))

	it('marks what base has under the same level, code, file, path, node and target, never comparing the message, at most as many as base has', async () => {
		const workspace = await doorWorkspace()
		const { ids } = workspace
		const name = namer(ids)
		const { expansion, pinned } = await pins(workspace, ids.f!, { changeSetId: 'cs-1' })
		const missing = '01936b3e-7d2a-7c4e-8f00-0000000000ff'
		const r1File = 'semantic/rules/r1.json'
		const r2File = 'semantic/rules/r2.json'
		const s1File = 'semantic/scenarios/s1.json'
		const head: ValidationDiagnostic[] = [
			// 訊息不同（例如反例的文字）照樣算同一筆。
			{ level: 'advisory', kind: 'knownContradiction', code: 'decision_table.contradiction', path: '/decisionTable/rules/0', message: 'admin and adminNo disagree (role = admin).', node: ids.r2!, file: r2File },
			// 同樣的兩筆（同一張表的兩個缺口），base 上只有一筆：只標第一筆。
			{ level: 'advisory', kind: 'unfinished', code: 'decision_table.gap', path: '/decisionTable', message: 'No rule covers role = guest.', node: ids.r2!, file: r2File },
			{ level: 'advisory', kind: 'unfinished', code: 'decision_table.gap', path: '/decisionTable', message: 'No rule covers role = visitor.', node: ids.r2!, file: r2File },
			{ level: 'error', code: 'validation.target_missing', path: '/demonstrates/0', message: 'The target does not exist.', node: ids.s1!, file: s1File, target: missing },
			{ level: 'error', code: 'semantic.required', path: '/statement', message: 'statement is required.', node: ids.r2!, file: r2File },
			{ level: 'error', code: 'validation.target_kind', path: '/demonstrates/1', message: 'demonstrates from a scenario names a noun.', node: ids.s1!, file: s1File, target: ids.door! },
			{ level: 'advisory', kind: 'checkIncomplete', code: 'decision_table.check_incomplete', path: '/decisionTable', message: 'The analysis ran out of budget.', node: ids.r1!, file: r1File },
		]
		const base: ValidationDiagnostic[] = [
			{ ...head[0]!, message: 'admin and adminNo disagree (role = admin, earlier wording).' },
			{ ...head[2]!, message: 'No rule covers role = guest.' },
			{ ...head[3]! },
			// 等級不同、目標不同、檔案不同：不是同一筆。
			{ ...head[4]!, level: 'warning' },
			{ ...head[5]!, target: ids.r2! },
			{ ...head[6]!, file: 'semantic/rules/elsewhere.json' },
		]
		const gap = (node: string, message: string): CoverageGap => ({ category: 'coverage_gap', code: 'coverage.no_evidence', nodeId: node, nodeKind: 'rule', file: 'semantic/rules/x.json', blocking: false, message })
		const anchorFinding = (node: string, target: string, message: string): CoverageFinding => ({ kind: 'unfinished', code: 'anchor.invariant_examples_empty', nodeId: node, nodeKind: 'rule', file: 'semantic/rules/x.json', path: '/anchors/0', message, target })
		const coverage = { gaps: [gap(ids.c2!, 'c2 has no evidence.'), gap(ids.r3!, 'r3 has no evidence.')], findings: [anchorFinding(ids.r1!, ids.door!, 'No example rows.'), anchorFinding(ids.c1!, ids.alarm!, 'No example rows.')] }
		const baseCoverage = { gaps: [gap(ids.c2!, 'c2 had no evidence then.')], findings: [anchorFinding(ids.r1!, ids.alarm!, 'No example rows.'), anchorFinding(ids.c1!, ids.alarm!, 'No rows yet.')] }
		const threads = [thread('t1', { node: ids.r1! })]
		const input = { source: { changeSetId: 'cs-1' }, expansion, pinned, diagnostics: head, coverage, threads }
		const result = computeHandoffReadiness({ ...input, base: { commit: 'base-commit', diagnostics: base, coverage: baseCoverage } })
		const without = computeHandoffReadiness(input)

		expect(result.readiness.base).toBe('base-commit')
		const marked = (entries: readonly ReadinessEntry[]) => entries.filter(entry => entry.preExisting === true).map(entry => [entry.kind, entry.finding.code, name(entry.finding.node), entry.message])
		expect(marked(result.readiness.blocking).sort()).toEqual([
			['danglingLink', 'validation.target_missing', 's1', 'The target does not exist.'],
			['knownContradiction', 'decision_table.contradiction', 'r2', 'admin and adminNo disagree (role = admin).'],
		].sort())
		expect(marked(result.readiness.advisory).sort()).toEqual([
			['coverageGap', 'coverage.no_evidence', 'c2', 'c2 has no evidence.'],
			['unfinished', 'anchor.invariant_examples_empty', 'c1', 'No example rows.'],
			['unfinished', 'decision_table.gap', 'r2', 'No rule covers role = guest.'],
		].sort())
		// 分法和沒有 base 時完全相同，只多了標記。
		expect(strip(result.readiness.blocking)).toEqual(without.readiness.blocking)
		expect(strip(result.readiness.advisory)).toEqual(without.readiness.advisory)
		expect(without.readiness).not.toHaveProperty('base')
		expect([...without.readiness.blocking, ...without.readiness.advisory].some(entry => 'preExisting' in entry)).toBe(false)
		// 開著的阻擋性留言串不標。
		expect(result.readiness.blocking.find(entry => entry.kind === 'openBlockingThread')).toEqual(without.readiness.blocking.find(entry => entry.kind === 'openBlockingThread'))
		expect(result.readiness.blocking.find(entry => entry.kind === 'openBlockingThread')).not.toHaveProperty('preExisting')
		// `unresolved` 的對應項目一起標。
		expect(result.unresolved.danglingLinks).toEqual([{ code: 'validation.target_missing', node: ids.s1, path: '/demonstrates/0', target: missing, message: 'The target does not exist.', preExisting: true }])
		expect(result.unresolved.validation.map(item => [item.code, 'preExisting' in item])).toEqual(without.unresolved.validation.map(item => [item.code, false]))

		// base 讀不到：`base` 是 null，都不標。
		const unreadable = computeHandoffReadiness({ ...input, base: null })
		expect(unreadable.readiness.base).toBeNull()
		expect(unreadable.readiness.blocking).toEqual(without.readiness.blocking)
		expect(unreadable.readiness.advisory).toEqual(without.readiness.advisory)
		expect(unreadable.unresolved).toEqual(without.unresolved)
	})

	it('marks every kind of entry that comes from validate or coverage: a validate error in blocking and in unresolved, a contradiction of a definition a dependency brings in, a failed exploratory assertion and a normalization hint; a coverage finding at another path is not the same', async () => {
		const workspace = await doorWorkspace()
		const { ids } = workspace
		const scoped = await pins(workspace, ids.f!, { changeSetId: 'cs-1' })
		// x1 在範圍外，持有一張只因依賴展開才帶進來的決策表（D411）。
		const expansion = { ...scoped.expansion, definitions: [...scoped.expansion.definitions, { id: 'T', kind: 'decisionTable', holder: ids.x1!, from: [ids.r2!] }] } as never
		const head: ValidationDiagnostic[] = [
			{ level: 'error', code: 'validation.target_kind', path: '/demonstrates/0', message: 'demonstrates from a scenario names a lifecycle.', node: ids.s1!, file: 'semantic/scenarios/s1.json', target: ids.door! },
			{ level: 'advisory', kind: 'knownContradiction', code: 'decision_table.contradiction', path: '/decisionTable/rules/1', message: 'Two rules disagree (role = admin).', node: ids.x1!, file: 'semantic/rules/x1.json' },
			{ level: 'advisory', kind: 'information', code: 'lifecycle.assertion_failed', path: '/assertions/0', message: 'Counterexample: open, lock.', node: ids.door!, file: 'semantic/lifecycles/door.json' },
		]
		const base = head.map(item => ({ ...item, message: `${item.message} (on base)` }))
		const finding = (code: string, kind: CoverageFinding['kind'], node: string, path: string, message: string, target?: string): CoverageFinding => ({ kind, code, nodeId: node, nodeKind: 'rule', file: 'semantic/rules/x.json', path, message, ...(target === undefined ? {} : { target }) })
		const coverage = { gaps: [], findings: [finding('rule.normalization_hint', 'information', ids.r3!, '/statement', 'A number nothing checks.'), finding('anchor.invariant_examples_empty', 'unfinished', ids.r1!, '/anchors/1', 'No example rows.', ids.door!)] }
		// 只有位置不同的覆蓋發現不是同一筆。
		const baseCoverage = { gaps: [], findings: [finding('rule.normalization_hint', 'information', ids.r3!, '/statement', 'A number nothing checks yet.'), finding('anchor.invariant_examples_empty', 'unfinished', ids.r1!, '/anchors/0', 'No example rows.', ids.door!)] }
		const result = computeHandoffReadiness({ source: { changeSetId: 'cs-1' }, expansion, pinned: scoped.pinned, diagnostics: head, coverage, threads: [], base: { commit: 'base-commit', diagnostics: base, coverage: baseCoverage } })
		const flags = (entries: readonly ReadinessEntry[], code: string) => entries.filter(entry => entry.finding.code === code).map(entry => [entry.kind, entry.finding.node, entry.preExisting === true])
		expect(flags(result.readiness.blocking, 'validation.target_kind')).toEqual([['validationError', ids.s1, true]])
		expect(result.unresolved.validation.map(item => [item.code, item.node, item.preExisting === true])).toEqual([['validation.target_kind', ids.s1, true]])
		expect(flags(result.readiness.blocking, 'decision_table.contradiction')).toEqual([['knownContradiction', ids.x1, true]])
		expect(flags(result.readiness.advisory, 'lifecycle.assertion_failed')).toEqual([['information', ids.door, true]])
		expect(flags(result.readiness.advisory, 'rule.normalization_hint')).toEqual([['information', ids.r3, true]])
		expect(flags(result.readiness.advisory, 'anchor.invariant_examples_empty')).toEqual([['unfinished', ids.r1, false]])
	})

	it('compares with the same checks run on the base index: what the change set broke is not marked, what base already had is (D459 example)', async () => {
		const workspace = await doorWorkspace()
		const { engine, ids } = workspace
		const name = namer(ids)
		const baseIndex = await indexOf(engine)
		// 變更集把 r2 的表寫成矛盾的；x1 的矛盾、c2 的覆蓋缺口和 Lifecycle 的未完成 base 上就有。
		await write(engine, [{ op: 'update', id: ids.r2!, data: { parent: ids.f!, statement: '管理員可以開門，訪客不行。', decisionTable: roleTable('access', [ADMIN, ADMIN_NO, GUEST]) } }], { [ids.r2!]: await revisionOf(engine, 'rule', ids.r2!) })
		const source = { changeSetId: 'cs-1' }
		const preview = await context(workspace, ids.f!, { source, base: { commit: 'base-commit', index: baseIndex } })
		expect(preview.readiness.base).toBe('base-commit')
		const rows = (entries: readonly ReadinessEntry[]) => entries.map(entry => [entry.kind, entry.finding.code, name(entry.finding.node), entry.preExisting === true])
		expect(rows(preview.readiness.blocking)).toEqual([['knownContradiction', 'decision_table.contradiction', 'r2', false]])
		// 表矛盾之後 s5 的例子列算不出來：也是這次造成的。
		expect(besidesLifecycles(rows(preview.readiness.advisory))).toEqual([['coverageGap', 'coverage.no_evidence', 'c2', true], ['unfinished', 'example.not_evaluable', 's5', false]])
		const lifecycleRows = rows(preview.readiness.advisory).filter(row => ['door', 'alarm'].includes(row[2] as string))
		expect(lifecycleRows.length).toBeGreaterThan(0)
		expect(lifecycleRows.every(row => row[3] === true)).toBe(true)
		const visitors = await context(workspace, ids.x!, { source, base: { commit: 'base-commit', index: baseIndex } })
		expect(rows(visitors.readiness.blocking)).toEqual([['knownContradiction', 'decision_table.contradiction', 'x1', true]])
		// 同樣的內容在長期分支上：沒有 `base`，不標。
		const onBranch = await context(workspace, ids.x!)
		expect(onBranch.readiness).not.toHaveProperty('base')
		expect(rows(onBranch.readiness.blocking)).toEqual([['knownContradiction', 'decision_table.contradiction', 'x1', false]])
		// `base` 不算進 `contextId`。
		expect(visitors.contextId).not.toBe(onBranch.contextId)
		expect((await context(workspace, ids.x!, { source })).contextId).toBe(visitors.contextId)
	})

	// D483 (2)：`preExisting` 比對時例子表的列索引換成列 ID：在 base 上就不符的列前面插一列通過的列，那筆不符照樣標成 base 上就有。
	it('matches example rows by row ID: a passing row inserted before a mismatch that base has keeps it pre-existing (D483 (2))', async () => {
		const workspace = await doorWorkspace()
		const { engine, ids } = workspace
		const update = async (rows: readonly JsonObject[]) => write(engine, [{ op: 'update', id: ids.s5!, data: { title: '依角色開門', when: ['使用者刷卡'], then: ['門打開'], demonstrates: [ids.r2!], examples: accessExamples(rows) } }], { [ids.s5!]: await revisionOf(engine, 'scenario', ids.s5!) })
		const wrongGuest = { ...ACCESS_ROWS[1]!, expect: { 'access.allowed': 'yes' } }
		await update([wrongGuest])
		const baseIndex = await indexOf(engine)
		await update([ACCESS_ROWS[0]!, wrongGuest])
		const preview = await context(workspace, ids.f!, { source: { changeSetId: 'cs-1' }, base: { commit: 'base-commit', index: baseIndex } })
		const mismatches = preview.readiness.blocking.filter(entry => entry.finding.code === 'example.mismatch')
		expect(mismatches.map(entry => [entry.finding.node, entry.finding.path.split('/').slice(0, 4).join('/'), entry.preExisting === true])).toEqual([[ids.s5, '/examples/rows/1', true]])
	})
})

// 驗收依據（Issue #269；18 §2「材料種類」〔共識：D458、D461〕）：
// (1) `materials` 選填，是白名單：`rules`、`scenarios`、`lifecycles`、`definitions`、`decisions`、`fixtures`、`readiness`（包括 `unresolved`、
//     `normalization`）。沒有給時全給，和 D461 之前相同；空陣列或不認得的值拒絕（`tests` 隨測試案例模組加上，現在沒有）。
// (2) 不論選了哪些，回應都帶表頭（`contextId`、`scope`、`pinned`、`provenance`、`authority`、`assumptions`）、範圍節點本身、`references` 和
//     動機 Story 的摘要；其他的只帶選到的。
// (3) `pinned`：`gitCommit` 和節點清單全記；digest 只記選到的材料、範圍節點和動機 Story；選了 `readiness` 時全記；全部都選時 `pinned` 和沒有
//     給時相同，`contextId` 因為算進材料清單而不同。
// (4) 過期只看選到的材料和一律回傳的節點：只改了範例資料、沒選 `fixtures` 時不過期；沒選的種類增減節點不過期（D461 的例子）。
describe('picking the kinds of material (Issue #269; 18 §2, D458, D461)', () => {
	const materialsOf = async (workspace: Workspace, scope: string, materials: readonly SpecMaterial[] | undefined, options: Readonly<{ source?: HandoffSource; gitCommit?: string; threads?: readonly HandoffThread[] }> = {}) => buildHandoffMaterials({
		index: await indexOf(workspace.engine),
		policy: PRODUCT_IMPACT_POLICY,
		source: options.source ?? MAIN,
		scope,
		gitCommit: options.gitCommit ?? 'commit-1',
		revisionOf: fileRevision(workspace.root),
		// 和服務一樣：只回錨定在要的 ID 上的留言串（`spec-source.ts` 的 `threadsOf`）。
		threads: async anchorIds => (options.threads ?? []).filter(item => 'node' in item.anchor && anchorIds.includes(item.anchor.node)),
		...(materials === undefined ? {} : { materials: normalizeMaterials(materials)! }),
	})
	const pinsOf = async (workspace: Workspace, scope: string, materials: readonly SpecMaterial[] | undefined) => pinHandoffScope({ index: await indexOf(workspace.engine), policy: PRODUCT_IMPACT_POLICY, source: MAIN, scope, gitCommit: 'commit-1', revisionOf: fileRevision(workspace.root), ...(materials === undefined ? {} : { materials: normalizeMaterials(materials)! }) })
	const HEADER = ['assumptions', 'authority', 'contextId', 'items', 'pinned', 'provenance', 'references', 'scope', 'stories']

	it('accepts a whitelist of kinds in any order, once each, and refuses an empty list or a kind it does not know (D461 (2))', () => {
		expect(normalizeMaterials(['scenarios', 'rules', 'scenarios'])).toEqual(['rules', 'scenarios'])
		expect(normalizeMaterials([...SPEC_MATERIALS].reverse())).toEqual(SPEC_MATERIALS)
		for (const bad of [[], ['tests'], ['rule'], ['Rules'], ['rules', 'bogus'], [1], [null]]) expect(normalizeMaterials(bad), JSON.stringify(bad)).toBeUndefined()
	})

	it('always gives the header, the scope node, references and the Stories, and only the kinds it was asked for (D461 (2))', async () => {
		const workspace = await doorWorkspace()
		const { ids } = workspace
		const name = namer(ids)
		// 留言串錨在各種材料上（Scenario、Lifecycle、範例資料、名詞、Rule），選哪幾種材料都照樣算（D461、D387）。
		const resolved = { state: 'resolved' as const, blocking: false, decision: { text: '照現況。', recordedAt: '2026-12-14T00:00:00.000Z' } }
		const threads = [
			thread('t1', { node: ids.s2! }),
			thread('t2', { node: ids.door! }, { blocking: false }),
			thread('t3', { node: ids.fx! }),
			thread('t4', { node: ids.role! }, resolved),
			thread('t5', { node: ids.r1! }, resolved),
		]
		const whole = await materialsOf(workspace, ids.f!, undefined, { threads }) as HandoffContext
		expect(whole.decisions.map(decision => decision.ref)).toEqual(['t4', 't5'])
		expect(whole.unresolved.openThreads.map(item => item.ref)).toEqual(['t1', 't2', 't3'])
		expect(sorted(whole.readiness.blocking.filter(entry => entry.kind === 'openBlockingThread').map(entry => entry.thread!))).toEqual(['t1', 't3'])
		const picked = await materialsOf(workspace, ids.f!, ['rules', 'scenarios'], { threads })
		expect(Object.keys(picked).sort()).toEqual(HEADER)
		expect(picked.items.map(item => name(item.ref))).toEqual(whole.items.map(item => name(item.ref)))
		expect(picked.references).toEqual(whole.references.map(reference => ({ ...reference, uri: expect.any(String) })))
		expect(picked.stories.map(story => name(story.ref))).toEqual(['st'])
		expect(picked).toMatchObject({ scope: whole.scope, authority: whole.authority, assumptions: whole.assumptions, provenance: whole.provenance })
		// 只要 Rule：範圍節點和 Rule，沒有 Scenario。
		expect((await materialsOf(workspace, ids.f!, ['rules'])).items.map(item => [name(item.ref), item.role])).toEqual([['f', 'scope'], ['r1', 'expanded'], ['r2', 'expanded'], ['r3', 'expanded'], ...sorted([ids.c1!, ids.c2!]).map(id => [name(id), 'constraint'])])
		// 每一種材料各自帶出哪些欄位；只要範例資料時 items 只有範圍節點。
		const fields: Readonly<Record<SpecMaterial, readonly string[]>> = { rules: [], scenarios: [], lifecycles: ['lifecycles'], definitions: ['definitions', 'nouns'], decisions: ['decisions'], fixtures: ['fixtures'], readiness: ['normalization', 'readiness', 'unresolved'] }
		for (const material of SPEC_MATERIALS) {
			const one = await materialsOf(workspace, ids.f!, [material], { threads })
			expect(Object.keys(one).sort(), material).toEqual(sorted([...HEADER, ...fields[material]]))
			for (const field of fields[material]) expect((one as Record<string, unknown>)[field], `${material} ${field}`).toEqual(field === 'readiness' || field === 'unresolved' || field === 'normalization' || field === 'decisions' ? (whole as Record<string, unknown>)[field] : expect.anything())
			if (material !== 'rules' && material !== 'scenarios') expect(one.items.map(item => name(item.ref)), material).toEqual(['f'])
		}
		const onlyFixtures = await materialsOf(workspace, ids.f!, ['fixtures'], { threads })
		expect(onlyFixtures.fixtures!.map(fixture => name(fixture.ref))).toEqual(['fx'])
		// 沒有給時和 D461 之前相同。
		expect(await materialsOf(workspace, ids.f!, undefined, { threads })).toEqual(await context(workspace, ids.f!, { threads }))
	})

	it('pins only the kinds it was asked for, the scope node and the Stories, and keeps the whole node list; with readiness it pins everything (D461 (3))', async () => {
		const workspace = await doorWorkspace()
		const { engine, ids } = workspace
		const name = namer(ids)
		const whole = await pinsOf(workspace, ids.f!, undefined)
		const rows = (await exampleRows(engine, ids.s5!)).map(row => row.id)
		const access = ((await stored(engine, 'rule', ids.r2!)).decisionTable as JsonObject).id as string
		const refs = async (materials: readonly SpecMaterial[]) => (await pinsOf(workspace, ids.f!, materials)).pinned.resources.map(resource => resource.ref)
		const rulesAndScenarios = await pinsOf(workspace, ids.f!, ['rules', 'scenarios'])
		expect(rulesAndScenarios.pinned.nodes).toEqual(whole.pinned.nodes)
		expect(rulesAndScenarios.pinned.gitCommit).toBe(whole.pinned.gitCommit)
		// 例子列跟著它的 Scenario；範例資料、Lifecycle、名詞和決策表沒選，不 pin。
		expect(rulesAndScenarios.pinned.resources.map(resource => resource.ref)).toEqual(sorted(['f', 'r1', 'r2', 'r3', 'c1', 'c2', 's1', 's2', 's4', 's5', 'st'].map(item => ids[item]!).concat(rows)))
		expect(rulesAndScenarios.pinned.resources).toEqual(whole.pinned.resources.filter(resource => rulesAndScenarios.pinned.resources.some(kept => kept.ref === resource.ref)))
		expect(sorted(await refs(['rules']))).toEqual(sorted(['f', 'r1', 'r2', 'r3', 'c1', 'c2', 'st'].map(item => ids[item]!)))
		expect(sorted(await refs(['fixtures']))).toEqual(sorted(['f', 'st', 'fx'].map(item => ids[item]!)))
		expect(sorted(await refs(['lifecycles']))).toEqual(sorted(['f', 'st', 'door', 'alarm'].map(item => ids[item]!)))
		// 名詞和定義：範圍內 Rule 自己的決策表也是 `definitions` 的材料，不跟著 Rule。
		expect(sorted(await refs(['definitions']))).toEqual(sorted([ids.f!, ids.st!, ids.role!, access]))
		expect(sorted(await refs(['decisions']))).toEqual(sorted([ids.f!, ids.st!]))
		// 判斷過期的節點清單只有範圍節點和選到的種類；`contextId` 算進材料清單。
		expect(rulesAndScenarios.tracked.nodes.map(name)).toEqual(sorted(['f', 'r1', 'r2', 'r3', 'c1', 'c2', 's1', 's2', 's4', 's5'].map(item => ids[item]!)).map(name))
		expect((await pinsOf(workspace, ids.f!, ['rules'])).tracked.nodes).toEqual(sorted(['f', 'r1', 'r2', 'r3', 'c1', 'c2'].map(item => ids[item]!)))
		expect(rulesAndScenarios.contextId).toBe(handoffContextId(MAIN, ids.f!, rulesAndScenarios.tracked, ['rules', 'scenarios']))
		expect(rulesAndScenarios.contextId).not.toBe(whole.contextId)
		// 選了 readiness 就全記；全部都選時和沒有給相同，只是 contextId 不同（D461 (3)）。
		for (const materials of [['readiness'], [...SPEC_MATERIALS]] as const) {
			const pinned = await pinsOf(workspace, ids.f!, materials)
			expect(pinned.pinned, materials.join()).toEqual(whole.pinned)
			expect(pinned.tracked, materials.join()).toEqual({ nodes: whole.pinned.nodes, resources: whole.pinned.resources })
			expect(pinned.contextId, materials.join()).not.toBe(whole.contextId)
		}
		expect((await pinsOf(workspace, ids.f!, ['readiness'])).contextId).not.toBe((await pinsOf(workspace, ids.f!, [...SPEC_MATERIALS])).contextId)
		// 沒有給時 contextId 和 D461 之前一樣算。
		expect(whole.contextId).toBe(handoffContextId(MAIN, ids.f!, whole.pinned))
	})

	it('goes stale only on the kinds it was asked for and what always comes back (D461 (3) and its example)', async () => {
		const workspace = await doorWorkspace()
		const { engine, ids } = workspace
		const before = { rulesAndScenarios: await pinsOf(workspace, ids.f!, ['rules', 'scenarios']), rules: await pinsOf(workspace, ids.f!, ['rules']), fixtures: await pinsOf(workspace, ids.f!, ['fixtures']), readiness: await pinsOf(workspace, ids.f!, ['readiness']) }
		// 只有範例資料改了：審查 Agent 拿的 Rule 和 Scenario 不過期；選了範例資料或 readiness 的過期。
		await engine.collection('fixture').update({ id: ids.fx!, expectedRevision: await revisionOf(engine, 'fixture', ids.fx!) as never, data: { name: '管理員', value: 'administrator' } })
		const afterFixture = { rulesAndScenarios: await pinsOf(workspace, ids.f!, ['rules', 'scenarios']), fixtures: await pinsOf(workspace, ids.f!, ['fixtures']), readiness: await pinsOf(workspace, ids.f!, ['readiness']) }
		expect(afterFixture.rulesAndScenarios.contextId).toBe(before.rulesAndScenarios.contextId)
		expect(afterFixture.fixtures.contextId).not.toBe(before.fixtures.contextId)
		expect(compareHandoffPins(before.fixtures.tracked, afterFixture.fixtures.tracked)).toEqual({ nodes: { added: [], removed: [] }, resources: { changed: [{ ref: ids.fx, kind: 'fixture' }], added: [], removed: [] } })
		expect(afterFixture.readiness.contextId).not.toBe(before.readiness.contextId)
		// 名詞的定義改了：沒選 definitions 的不過期。
		const noun = await stored(engine, 'noun', ids.role!)
		await write(engine, [{ op: 'update', id: ids.role!, data: { ...noun, definition: '使用者在系統裡的角色。' } }], { [ids.role!]: await revisionOf(engine, 'noun', ids.role!) })
		expect((await pinsOf(workspace, ids.f!, ['rules', 'scenarios'])).contextId).toBe(before.rulesAndScenarios.contextId)
		// 多了一個 Scenario：只要 Rule 的不過期（沒選的種類增減節點不算）；要 Scenario 的過期，差別只列 Scenario。
		const added = (await write(engine, [scenario('tmp:new', '忘記帶卡', [ids.r3!])])).aliases['tmp:new']!
		expect((await pinsOf(workspace, ids.f!, ['rules'])).contextId).toBe(before.rules.contextId)
		const grown = await pinsOf(workspace, ids.f!, ['rules', 'scenarios'])
		expect(grown.contextId).not.toBe(before.rulesAndScenarios.contextId)
		expect(compareHandoffPins(afterFixture.rulesAndScenarios.tracked, grown.tracked)).toEqual({ nodes: { added: [added], removed: [] }, resources: { changed: [], added: [{ ref: added, kind: 'scenario' }], removed: [] } })
		// 範圍內的 Rule 改了：要 Rule 的過期；只要範例資料的不過期（範圍節點和 Story 沒變）。
		const fixturesBefore = await pinsOf(workspace, ids.f!, ['fixtures'])
		await updateRule(engine, ids.r3!, data => ({ ...data, statement: [{ text: '刷卡要留下紀錄，保存一年。' }] }))
		expect((await pinsOf(workspace, ids.f!, ['rules'])).contextId).not.toBe(before.rules.contextId)
		expect((await pinsOf(workspace, ids.f!, ['fixtures'])).contextId).toBe(fixturesBefore.contextId)
		// 範圍節點和動機 Story 一律 pin：改了就過期。
		await write(engine, [{ op: 'update', id: ids.st!, data: { ...await stored(engine, 'story', ids.st!), value: '辦公室更安全' } }], { [ids.st!]: await revisionOf(engine, 'story', ids.st!) })
		expect((await pinsOf(workspace, ids.f!, ['fixtures'])).contextId).not.toBe(fixturesBefore.contextId)
	})

	it('gives uris that carry the materials, so reading one recomputes the same context (D461 (3))', async () => {
		const workspace = await doorWorkspace()
		const { ids } = workspace
		const picked = await materialsOf(workspace, ids.f!, ['scenarios', 'rules'])
		for (const entry of [...picked.items, ...picked.stories, ...picked.references]) expect(parseHandoffUri(entry.uri), entry.ref).toMatchObject({ scope: ids.f, materials: ['rules', 'scenarios'], contextId: picked.contextId, ref: entry.ref })
		const parts = { source: { branch: 'main' }, scope: 's', materials: ['rules', 'fixtures'] as SpecMaterial[], contextId: 'c', ref: 'r' }
		expect(parseHandoffUri(handoffUri(parts))).toEqual(parts)
		const ok = 'specdesk://handoff?branch=main&scope=s&context=c&ref=r'
		expect(parseHandoffUri(`${ok}&materials=readiness`)).toEqual({ source: { branch: 'main' }, scope: 's', materials: ['readiness'], contextId: 'c', ref: 'r' })
		// 只認得它自己寫出來的寫法：白名單的順序、不重複、不空。
		for (const bad of ['', 'tests', 'rules,', 'scenarios,rules', 'rules,rules', 'rules%2Cbogus']) expect(requestError(() => parseHandoffUri(`${ok}&materials=${bad}`)), bad).toBe('handoff.invalid_uri')
	})

	it('always gives and pins the Features a Lifecycle scope expands to, as part of the scope, so a Rule\'s parent can be read (D478)', async () => {
		const workspace = await doorWorkspace()
		const { engine, ids } = workspace
		const name = namer(ids)
		const picked = await materialsOf(workspace, ids.door!, ['rules'])
		expect(picked.items.map(item => name(item.ref))).toEqual(['door', 'f', 'r1', 'r2', 'r3', ...sorted([ids.c1!, ids.c2!]).map(name)])
		expect((await materialsOf(workspace, ids.door!, ['fixtures'])).items.map(item => name(item.ref))).toEqual(['door', 'f'])
		const pinnedRefs = picked.pinned.resources.map(resource => resource.ref)
		expect(pinnedRefs).toContain(ids.f)
		expect(pinnedRefs).toContain(ids.door)
		// Rule 的 `parent` 是一律帶的 Feature，它的 `uri` 在這份交接裡。
		const r1 = picked.items.find(item => item.ref === ids.r1)!
		const feature = picked.items.find(item => item.ref === r1.parent)!
		expect(parseHandoffUri(feature.uri)).toMatchObject({ materials: ['rules'], ref: ids.f, digest: expect.any(String) })
		expect(picked).not.toHaveProperty('lifecycles')
		// Feature 改了：只要範例資料的也過期（它和範圍節點一樣一律 pin）。
		const before = await pinsOf(workspace, ids.door!, ['fixtures'])
		expect(before.tracked.nodes).toEqual(sorted([ids.door!, ids.f!]))
		await write(engine, [{ op: 'update', id: ids.f!, data: { ...await stored(engine, 'feature', ids.f!), summary: '誰能開門、什麼時候。' } }], { [ids.f!]: await revisionOf(engine, 'feature', ids.f!) })
		const after = await pinsOf(workspace, ids.door!, ['fixtures'])
		expect(after.contextId).not.toBe(before.contextId)
		expect(compareHandoffPins(before.tracked, after.tracked).resources.changed).toEqual([{ ref: ids.f, kind: 'feature' }])
	})
})
