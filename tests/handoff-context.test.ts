import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { revisionForBytes } from '../src/persistence/file-native'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { clearSnapshotDigestCache } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext, DEFAULT_HANDOFF_LIMIT, HANDOFF_AUTHORITY_STATEMENT, handoffItemContent, HandoffRequestError, handoffUri, MAX_HANDOFF_LIMIT, pageHandoffItems, parseHandoffUri, pinHandoffScope, type HandoffContext, type HandoffItem } from '../src/platform/handoff/context'
import { expandHandoffScope, HandoffScopeError } from '../src/platform/handoff/expansion'
import { compareHandoffPins, handoffContextId, hasPinChanges, type HandoffSource } from '../src/platform/handoff/pinned'
import { computeHandoffReadiness, handoffAnchorIds, type HandoffThread, type ReadinessEntry } from '../src/platform/handoff/readiness'
import { bindDecision, knownContradictionsIn, validationOf, waiverEvaluator, type KnownContradiction } from '../src/platform/handoff/waivers'
import { pinDigestOf, pinDigests } from '../src/platform/impact/semantic-diff'
import type { DecisionBinding } from '../src/platform/reviews/decision-binding'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { clearNameCache } from '../src/platform/semantic/names'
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

type ContextOptions = Readonly<{ source?: HandoffSource; threads?: readonly HandoffThread[]; gapsBlock?: boolean; gitCommit?: string; asked?: (readonly string[])[] }>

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
	})
}

async function pins(workspace: Workspace, scope: string, source: HandoffSource = MAIN, gitCommit = 'commit-1') {
	return pinHandoffScope({ index: await indexOf(workspace.engine), policy: PRODUCT_IMPACT_POLICY, source, scope, gitCommit, revisionOf: fileRevision(workspace.root) })
}

const sorted = (list: readonly string[]) => [...list].sort()
/** ID 換回測試裡的名字（看得懂的期望值）。 */
const namer = (ids: Ids) => {
	const names = new Map(Object.entries(ids).map(([name, id]) => [id, name]))
	return (id: string) => names.get(id) ?? id
}
const brief = (entries: readonly ReadinessEntry[], name: (id: string) => string) => entries.map(entry => [entry.kind, entry.finding.code, name(entry.finding.node), entry.finding.path])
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
		// 只列參照的節點：關係和結構性引用的目標（Lifecycle、名詞、`constrains` 的 Rule 所屬的 Feature、範圍外的 Rule）。
		const references = new Map(built.references.map(reference => [name(reference.ref), { kind: reference.kind, title: reference.title, relations: reference.relations, from: reference.from.map(name).sort() }]))
		expect([...references.keys()].sort()).toEqual(['alarm', 'c', 'door', 'role', 'x1'])
		expect(references.get('door')).toMatchObject({ kind: 'lifecycle', title: '門', from: ['r1', 's1'] })
		expect(references.get('alarm')).toMatchObject({ kind: 'lifecycle', title: '警報', from: ['c1'] })
		expect(references.get('role')).toMatchObject({ kind: 'noun', title: '角色', from: ['r2', 's2', 's5'] })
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
		expect(built.references.find(reference => reference.ref === ids.amount)).toMatchObject({ kind: 'noun', title: '金額', from: [ids.r4] })
		// 例子表的值引用名詞的 enum 值：列的是名詞。
		expect(built.references.find(reference => reference.ref === ids.role)!.from).toContain(ids.s5)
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
		expect(sorted(ofRule.references.map(reference => name(reference.ref)))).toEqual(['c', 'f', 'role'])
		expect(ofRule.references.find(reference => reference.ref === ids.f)).toMatchObject({ kind: 'feature', relations: ['parent'], from: [ids.r2] })
		expect(ofRule.stories.map(story => name(story.ref))).toEqual(['st'])
		// 同一個 Feature 的其他 Rule 不進來。
		expect(ofRule.pinned.nodes).toEqual(sorted([ids.r2!, ids.c2!, ids.s5!]))

		// Scenario：它示範的 Rule；Rule 所屬的 Feature 只列參照。
		const ofScenario = await context(workspace, ids.s4!)
		expect(ofScenario.items.map(item => [name(item.ref), item.role])).toEqual([['s4', 'scope'], ...sorted([ids.r3!, ids.x1!]).map(id => [name(id), 'expanded'])])
		expect(sorted(ofScenario.references.map(reference => name(reference.ref)))).toEqual(['f', 'role', 'x'])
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
		expect(built.pinned.resources.map(resource => resource.ref)).toEqual(sorted([...nodes, ids.st!, ids.fx!, ...rows.map(row => row.id)]))
		const kinds: Readonly<Record<string, string>> = { f: 'feature', r1: 'rule', c1: 'rule', s5: 'scenario', st: 'story', fx: 'fixture' }
		for (const [item, kind] of Object.entries(kinds)) {
			const pinned = built.pinned.resources.find(resource => resource.ref === ids[item])!
			expect(pinned, item).toEqual({ ref: ids[item], kind, digest: digests.get(ids[item]!), revision: await revisionOf(engine, kind, ids[item]!) })
		}
		// 例子列：`holder` 是它的 Scenario，沒有自己的 revision（它在 Scenario 的檔案裡）。
		for (const row of rows) expect(built.pinned.resources.find(resource => resource.ref === row.id)).toEqual({ ref: row.id, kind: EXAMPLE_ROW_KIND, digest: digests.get(row.id), holder: ids.s5 })
		expect(new Set(built.pinned.resources.map(resource => resource.digest)).size).toBe(built.pinned.resources.length)
		// 只列參照的節點不 pin（Lifecycle 的內容在 W-03h3）。
		for (const reference of built.references) expect(built.pinned.resources.some(resource => resource.ref === reference.ref)).toBe(false)
		expect(built.contextId).toBe(handoffContextId(MAIN, ids.f!, built.pinned))
		expect(built.contextId).toMatch(/^hc1-[0-9a-f]{32}$/u)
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
		const workspace = await doorWorkspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:ring', data: keyViewOf({ subject: { title: '環', summary: '很大的合成' }, model: ringModel(12) } as never) },
			rule('tmp:gap', 'tmp:f', '只有管理員有答案。', { decisionTable: roleTable('partial', [ADMIN]) }),
			scenario('tmp:big', '很長的路', ['tmp:r3'], { eventPath: { lifecycleId: 'tmp:ring', events: ['e0'] } }),
		])
		const { ids } = workspace
		const name = namer(ids)
		const built = await context(workspace, ids.f!)
		expect(built.readiness.blocking).toEqual([])
		expect(brief(built.readiness.advisory, name).filter(entry => entry[0] !== 'coverageGap').sort()).toEqual([
			['checkIncomplete', 'event_path.replay_incomplete', 'big', '/eventPath'],
			['unfinished', 'decision_table.gap', 'gap', '/decisionTable/rules'],
		])
		// 資訊類的診斷（同樣輸出的重疊）不列。
		expect([...built.readiness.blocking, ...built.readiness.advisory].some(entry => entry.finding.code === 'decision_table.overlap')).toBe(false)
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
			// 不算的：已定案、已駁回、屬於別的還開著的變更集、影響確認串、錨定在範圍外的節點（c3）和只列參照的節點（門）。
			thread('t07', { node: ids.r1! }, { state: 'resolved' }),
			thread('t08', { node: ids.r1! }, { state: 'dismissed' }),
			thread('t09', { node: ids.r1! }, { changeSetId: 'cs-other', changeSetState: 'open' }),
			thread('t10', { node: ids.r1! }, { kind: 'impact' }),
			thread('t11', { node: ids.c3! }),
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
		// 向留言串服務問的是 pin 的資源（例子列算它的 Scenario），加上範圍內 Rule 的錨點所在的 Lifecycle（W-03h2：只看上面有種類的 Decision）。
		expect(asked).toEqual([sorted([...handoffAnchorIds(built.pinned), ids.door!, ids.alarm!])])
		expect(handoffAnchorIds(built.pinned)).toEqual(sorted(['f', 'r1', 'r2', 'r3', 'c1', 'c2', 's1', 's2', 's4', 's5', 'st', 'fx'].map(item => ids[item]!)))
		expect(built.unresolved.openThreads.map(item => item.ref)).toEqual(['t01', 't02', 't03', 't04', 't05', 't06', 't14'])
		expect(built.unresolved.openThreads.at(-1)).toEqual({ ref: 't14', anchor: { node: ids.r3 }, state: 'open', blocking: true, changeSetId: 'cs-merged' })
		expect(built.unresolved.openThreads[3]).toEqual({ ref: 't04', anchor: { node: ids.s5, row: row!.id }, state: 'open', blocking: true, changeSetId: null })
		const blocking = built.readiness.blocking.filter(entry => entry.kind === 'openBlockingThread')
		expect(blocking.map(entry => [entry.thread, entry.finding.code, entry.finding.node]).sort()).toEqual([
			['t01', 'review.open_blocking_thread', ids.r1],
			['t02', 'review.open_blocking_thread', ids.r2],
			['t04', 'review.open_blocking_thread', ids.s5],
			['t05', 'review.open_blocking_thread', ids.fx],
			['t06', 'review.open_blocking_thread', ids.st],
			['t14', 'review.open_blocking_thread', ids.r3],
		])
		expect(built.readiness.blocking).toHaveLength(6)
		// 變更集的預覽：再加上屬於那個變更集的留言串；別的還開著的、被放棄的變更集的還是不算。
		const preview = await context(workspace, ids.f!, { threads: [...threads, thread('t13', { node: ids.r1! }, { changeSetId: 'cs-1', changeSetState: 'open' })], source: { changeSetId: 'cs-1' } })
		expect(preview.unresolved.openThreads.map(item => item.ref)).toEqual(['t01', 't02', 't03', 't04', 't05', 't06', 't13', 't14'])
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
		expect(brief(byDefault.readiness.advisory, name)).toEqual([['coverageGap', 'coverage.no_evidence', 'c2', '/']])
		expect(byDefault.readiness.blocking).toEqual([])
		const strict = await context(workspace, ids.f!, { gapsBlock: true })
		expect(brief(strict.readiness.blocking, name)).toEqual([['coverageGap', 'coverage.no_evidence', 'c2', '/']])
		expect(strict.readiness.advisory).toEqual([])
		// readiness 不算進 `contextId`：同樣的內容是同一份交接。
		expect(strict.contextId).toBe(byDefault.contextId)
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
		const found = knownContradictionsIn(await validationOf(index))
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
		const bare = computeHandoffReadiness({ source: MAIN, expansion: expandHandoffScope(index, ids.f!), pinned: built.pinned, diagnostics: await validationOf(index), coverage: { gaps: [], findings: [] }, threads: [thread('t2', rowAnchor, decided(onRow))] })
		expect(contradictions(bare.readiness.blocking)).toHaveLength(2)
		expect(bare.decisions).toEqual([expect.objectContaining({ ref: 't2', inEffect: false })])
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

		// 沒有 Decision：c2 沒有依據（覆蓋缺口）；門有必要的 assertion 不成立，r1 在門上的錨點不算依據。
		const before = await context(workspace, ids.f!)
		expect(brief(before.readiness.advisory, name)).toContainEqual(['coverageGap', 'coverage.no_evidence', 'c2', '/'])
		expect(item(before, 'c2')).toMatchObject({ coverage: 'gap', evidence: [] })
		expect(kinds(before, 'r1')).toEqual(['scenario'])

		const asked: (readonly string[])[] = []
		const threads = [
			thread('t1', { node: ids.c2! }, decided(accepted, '人工驗過稽核紀錄。')),
			// 門只列參照，不是 pin 的節點：它上面有種類的 Decision 照樣算、照樣列；一般的 Decision 和還開著的留言串不算。
			thread('t2', { node: ids.door! }, decided(onDoor, '鎖是刻意保留的。')),
			thread('t3', { node: ids.door! }, { state: 'resolved', decision: { text: '門的命名照舊。', recordedAt: '2026-12-14T00:00:00.000Z' } }),
			thread('t4', { node: ids.door! }),
		]
		const built = await context(workspace, ids.f!, { threads, asked })
		expect(asked[0]).toContain(ids.door)
		expect(brief(built.readiness.advisory, name)).not.toContainEqual(['coverageGap', 'coverage.no_evidence', 'c2', '/'])
		expect(item(built, 'c2')).toMatchObject({ coverage: 'covered', evidence: [{ kind: 'accepted', decisionId: 't1' }] })
		expect(kinds(built, 'r1')).toEqual(['scenario', 'invariant_anchor'])
		expect(item(built, 'r1').evidence!.find(entry => entry.kind === 'invariant_anchor')!.claim).toMatch(/waived by Decision t2/u)
		expect(built.decisions.map(decision => [decision.ref, decision.kind, decision.inEffect, decision.binds?.map(bind => name(bind.node))])).toEqual([['t1', 'accept_as_evidence', true, ['c2']], ['t2', 'waive', true, ['door']]])
		expect(built.unresolved.openThreads).toEqual([])
		expect(built.readiness.blocking).toEqual([])
		expect(built.contextId).toBe(before.contextId)
		// 豁免不是驗證依據，接受為驗證依據也不是豁免：種類對調就都不算。
		const swapped = await context(workspace, ids.f!, { threads: [thread('t1', { node: ids.c2! }, decided({ ...accepted, kind: 'waive' })), thread('t2', { node: ids.door! }, decided({ ...onDoor, kind: 'accept_as_evidence' }))] })
		expect(item(swapped, 'c2').coverage).toBe('gap')
		expect(kinds(swapped, 'r1')).toEqual(['scenario'])
		// 指定了 finding 的 Lifecycle 豁免只涵蓋那一個矛盾，不當成整份 Lifecycle 的豁免。
		const narrow = await context(workspace, ids.f!, { threads: [thread('t2', { node: ids.door! }, decided({ ...onDoor, finding: first.one(ids.door!, 'lifecycle.assertion_failed') }))] })
		expect(kinds(narrow, 'r1')).toEqual(['scenario'])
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
		expect(changed.decisions.map(decision => [decision.ref, decision.inEffect])).toEqual([['t1', false], ['t2', true]])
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
		// Lifecycle 和範例資料回存放的內容（Lifecycle 的檢視在 W-03h3）。
		expect((await read(ids.door!))!.data).toEqual(await stored(engine, 'lifecycle', ids.door!))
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
