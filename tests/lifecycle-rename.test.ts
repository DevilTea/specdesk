import { readFileSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { analyzeTestPlanImpact, assertValidLifecycle, compareLifecycleBehavior, defineLifecycle, generateTestPlan, renameLifecycleConfig, type LifecycleConfig } from 'bedrock/lifecycle'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { buildDerivedIndex, clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { clearSnapshotDigestCache, engineSnapshot, gitTreeSnapshot } from '../src/platform/derived-index/snapshot'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { withGitSession } from '../src/platform/git/isolated-git'
import { computeImpact } from '../src/platform/impact/impact'
import { semanticDiff } from '../src/platform/impact/semantic-diff'
import { applyLifecycleRename, applySemanticBatch, SemanticBatchError, type ConflictedOursReference, type LifecycleRenameInput } from '../src/platform/semantic/batch'
import { renameLifecycle, resolveMemberDeclarations } from '../src/platform/semantic/lifecycle-rename'
import { formatBackupMessage, parseBackupMessage } from '../src/platform/change-sets/trailers'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { contractRenameSchema } from '../src/server/semantic-http'
import { commitAll, git } from './support/git'
import { crashImage, listFiles, makeStorageProject } from './support/storage-project'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（P1-23，docs/plan/phase-1.md）：「Lifecycle 的原子改名：member、狀態、事件名稱；`renameLifecycleConfig` 改模型，依它回傳的 `changes`
// 在同一個交易更新外殼、錨點、決策表條件、`eventPath`；`renameLifecycleConfig` 失敗時整批拒絕」，驗收是結束條件 3 的改名（試作的 C2：改一個
// 狀態名稱，模型、錨點、決策表條件、`eventPath` 在同一個交易裡一起更新；改名後的舊模型和新模型比較是「相同」，160 個案例都沒變），
// 以及「改名中途崩潰時依交易日誌復原，不留下一半的引用」。其他行為照 RFC：
// - 11 §7.6（D234）：`renames` 是 `{ kind, path?, from, to }`，`path` 是宣告的位置；三個命名空間分開，可以互換；失敗時沒有任何部分
//   被套用。比較時先對舊的 Config 套用同樣的改名。
// - 11 §7.2、20 §3（D250、D256）：名稱是 camelCase；合成的狀態 key 是 `<member 路徑>=<state>`；member、同一個 member 的狀態、公開
//   事件三個範圍分開（試作的 member `merge` 和事件 `merge` 同名）。
// - 11 §7.3、§8：錨點的 `event` 只能是公開事件；決策表條件的 `member`、`when` 的狀態值；`guards[].event` 是 condition 錨點的事件。
// - 20 §7：跨資源寫入走交易日誌。D286：已軟刪除的引用方一起改寫（D252 的例外）、引用方不設上限、衝突中的資源（任一邊引用這份
//   Lifecycle、讀不出來，或 Lifecycle 本身衝突中）整批拒絕，不照 D230 以目標版本改寫。D287：改名紀錄（服務層）。
// 變更集、兩種資料庫和 MCP 的部分在 platform-projects-semantic.test.ts、platform-projects-mcp.test.ts。

// 「merifold 回報的 changes 一定包含宣告那一層的 key」的防護要能被測到：用旗標讓 renameLifecycleConfig 回傳拿掉 changes 的結果。
const merifold = vi.hoisted(() => ({ dropChanges: false }))
vi.mock('bedrock/lifecycle', async (importOriginal) => {
	const actual = await importOriginal<typeof import('bedrock/lifecycle')>()
	return {
		...actual,
		renameLifecycleConfig: (...args: Parameters<typeof actual.renameLifecycleConfig>) => {
			const result = actual.renameLifecycleConfig(...args)
			return merifold.dropChanges && result.ok ? { ...result, changes: [] } : result
		},
	}
})

const FIXTURES = join(import.meta.dirname, 'fixtures', 'lifecycles')
type Model = Record<string, unknown>
type LifecycleData = Record<string, unknown> & { model: Model }
const sliceA = (): LifecycleData => structuredClone((JSON.parse(readFileSync(join(FIXTURES, 'slice-a-final.json'), 'utf8')) as { data: LifecycleData }).data)

const cleanup: string[] = []
afterEach(async () => {
	merifold.dropChanges = false
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearSnapshotDigestCache()
})

async function setup() {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
	return { engine, project, repo: project.repo, root: join(project.repo, '.specdesk') }
}

async function refusal(promise: Promise<unknown>): Promise<SemanticBatchError> {
	try {
		await promise
	}
	catch (error) {
		if (error instanceof SemanticBatchError) return error
		throw error
	}
	throw new Error('expected a SemanticBatchError')
}

const codes = (diagnostics: readonly { code: string; path: string }[]) => diagnostics.map(item => [item.code, item.path])

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

/** 存在檔案裡的內容（包括已刪除的資源），測試直接取深層的欄位。 */
async function stored(engine: FileNativePersistence, kind: 'lifecycle' | 'feature' | 'rule' | 'scenario', id: string): Promise<Json> {
	return (await engine.collection(kind).read(id))!.data as Json
}

async function revision(engine: FileNativePersistence, kind: 'lifecycle' | 'feature' | 'rule' | 'scenario', id: string): Promise<string> {
	return (await engine.collection(kind).read(id))!.revision
}

async function validate(engine: FileNativePersistence): Promise<readonly ValidationDiagnostic[]> {
	return validateDerivedIndex(await engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX)))
}

/** 每個檔案的位元組，用來確認拒絕或復原之後什麼都沒變。 */
async function bytes(root: string): Promise<Map<string, Buffer>> {
	const result = new Map<string, Buffer>()
	for (const file of await listFiles(root)) result.set(file, await readFile(join(root, file)))
	return result
}

async function rename(engine: FileNativePersistence, lifecycleId: string, renames: LifecycleRenameInput['renames'], extra: Readonly<Record<string, string>> = {}, conflicted?: ReadonlySet<string>) {
	return applyLifecycleRename(engine, { lifecycleId, renames, expectedRevisions: { [lifecycleId]: await revision(engine, 'lifecycle', lifecycleId), ...extra } }, conflicted ? { conflicted } : {})
}

const STEPS = [{ keyword: 'when' as const, text: '推送' }, { keyword: 'then' as const, text: '結果不明' }]

/**
 * slice A 的最終模型，加上錨定它的 Rule（狀態和條件事件的錨點、引用 member `merge` 的決策表和 guard）、另一個 Feature 用 constrains
 * 連過來的政策 Rule（D336 之前是 Clause），以及帶 `eventPath` 的 Scenario。每條 Rule 是自己的檔案（D321）。
 */
async function sliceAGraph(engine: FileNativePersistence) {
	const written = await applySemanticBatch(engine, { operations: [
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: sliceA() },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'merge', summary: 'merge 的規則' } },
		{ op: 'create', kind: 'rule', alias: 'tmp:unknown', data: {
				parent: 'tmp:f',
				statement: '推送結果不明時要先確認',
				anchors: [{ lifecycleId: 'tmp:l', state: 'merge=unknown', kind: 'invariant' }, { lifecycleId: 'tmp:l', event: 'pushOutcomeUnknown', kind: 'condition' }],
				decisionTable: {
					conditions: [{ name: 'attempt', lifecycleId: 'tmp:l', member: 'merge' }, { name: 'remote', domain: ['reachable', 'unreachable'] }],
					outputs: [{ name: 'outcome', domain: ['occurs', 'absent'] }],
					hitPolicy: 'first',
					infeasible: [{ when: { attempt: 'unknown', remote: 'reachable' }, why: '結果不明時才會連不上遠端' }],
					rules: [
						{ id: 'lost', when: { attempt: 'pushing', remote: 'unreachable' }, then: { outcome: 'occurs' } },
						{ id: 'waiting', when: { attempt: ['unknown', 'repushing'] }, then: { outcome: 'absent' } },
						{ id: 'otherwise', then: { outcome: 'absent' } },
					],
					guards: [{ event: 'pushOutcomeUnknown', output: 'outcome', values: ['occurs'] }],
				},
		} },
		{ op: 'create', kind: 'rule', alias: 'tmp:open', data: { parent: 'tmp:f', statement: '開著的變更集才能 merge', anchors: [{ lifecycleId: 'tmp:l', state: 'lifecycle=open', kind: 'invariant' }, { lifecycleId: 'tmp:l', event: 'merge', kind: 'permission' }] } },
		{ op: 'create', kind: 'feature', alias: 'tmp:c', data: { title: 'merge API', summary: 'merge 的回應' } },
		{ op: 'create', kind: 'rule', alias: 'tmp:k', data: { parent: 'tmp:c', statement: '結果不明時回應 202', constrains: ['tmp:f'], anchors: [{ lifecycleId: 'tmp:l', state: 'merge=unknown', kind: 'invariant' }] } },
		{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '推送結果不明', steps: STEPS, demonstrates: ['tmp:unknown'], eventPath: { lifecycleId: 'tmp:l', events: ['markReviewable', 'approvalsSatisfied', 'merge', 'fetched', 'syncClean', 'checksPass', 'committed', 'pushOutcomeUnknown'] } } },
	] })
	const id = (alias: string) => written.aliases[alias]!
	return { lifecycle: id('tmp:l'), feature: id('tmp:f'), unknownRule: id('tmp:unknown'), openRule: id('tmp:open'), policy: id('tmp:c'), policyRule: id('tmp:k'), scenario: id('tmp:s') }
}

describe('renaming a state of slice A (結束條件 3, the spike\'s C2)', () => {
	it('renames the model, the envelope, the anchors and the decision table conditions in one write, and compares as the same behavior with 160 unchanged cases (acceptance)', async () => {
		const { engine } = await setup()
		const g = await sliceAGraph(engine)
		const before = await stored(engine, 'lifecycle', g.lifecycle)
		const diagnosticsBefore = await validate(engine)
		expect(diagnosticsBefore.filter(item => item.level === 'error')).toEqual([])
		const result = await rename(engine, g.lifecycle, [{ kind: 'state', path: ['defs', 'mergeAttempt'], from: 'unknown', to: 'outcomePending' }])

		// 一次寫入：Lifecycle 和兩條 Rule 的檔案；Feature 本身沒有錨點、不寫；另一條 Rule 和 Scenario 沒有用到改名的狀態，不寫。
		expect(result.resources.map(item => [item.kind, item.id, item.action]).sort()).toEqual([['lifecycle', g.lifecycle, 'update'], ['rule', g.policyRule, 'update'], ['rule', g.unknownRule, 'update']].sort())
		expect(result.references).toEqual(expect.arrayContaining([{ kind: 'rule', id: g.unknownRule }, { kind: 'rule', id: g.policyRule }]))
		expect(result.references).toHaveLength(2)
		expect(result.referrerFiles).toBe(2)
		expect(result.skipped).toEqual([])
		expect(result.changes).toContainEqual({ path: '/model/defs/mergeAttempt/states/outcomePending', before: 'unknown', after: 'outcomePending' })
		expect(result.changes).toContainEqual({ path: '/model/observables/outcomeUnknown/of/0/is', before: 'unknown', after: 'outcomePending' })

		const after = await stored(engine, 'lifecycle', g.lifecycle)
		// 檔案的 key 一律依字典序存放，所以比對集合。
		expect(Object.keys(after.model.defs.mergeAttempt.states).sort()).toEqual(Object.keys(before.model.defs.mergeAttempt.states).map((key: string) => key === 'unknown' ? 'outcomePending' : key).sort())
		// 外殼的 key 改名、內容不變；其他 member 的狀態不受影響。
		expect(Object.keys(after.states).sort()).toEqual(Object.keys(before.states).map((key: string) => key === 'merge=unknown' ? 'merge=outcomePending' : key).sort())
		expect(after.states['merge=outcomePending']).toEqual(before.states['merge=unknown'])
		expect(after.events).toEqual(before.events)
		expect(after.fold).toEqual(before.fold)
		expect(after.subject).toEqual(before.subject)

		const rule = await stored(engine, 'rule', g.unknownRule)
		expect(rule.anchors).toEqual([{ lifecycleId: g.lifecycle, state: 'merge=outcomePending', kind: 'invariant' }, { lifecycleId: g.lifecycle, event: 'pushOutcomeUnknown', kind: 'condition' }])
		expect(rule.decisionTable.conditions).toEqual([{ name: 'attempt', lifecycleId: g.lifecycle, member: 'merge' }, { name: 'remote', domain: ['reachable', 'unreachable'] }])
		expect(rule.decisionTable.rules.map((item: { when?: unknown }) => item.when)).toEqual([{ attempt: 'pushing', remote: 'unreachable' }, { attempt: ['outcomePending', 'repushing'] }, undefined])
		expect(rule.decisionTable.infeasible).toEqual([{ when: { attempt: 'outcomePending', remote: 'reachable' }, why: '結果不明時才會連不上遠端' }])
		expect(rule.decisionTable.guards).toEqual([{ event: 'pushOutcomeUnknown', output: 'outcome', values: ['occurs'] }])
		expect((await stored(engine, 'rule', g.openRule)).anchors).toEqual([{ lifecycleId: g.lifecycle, state: 'lifecycle=open', kind: 'invariant' }, { lifecycleId: g.lifecycle, event: 'merge', kind: 'permission' }])
		expect((await stored(engine, 'rule', g.policyRule)).anchors).toEqual([{ lifecycleId: g.lifecycle, state: 'merge=outcomePending', kind: 'invariant' }])

		// 沒有留下解析不到的名稱：驗證結果和改名之前一樣（只有建議性的診斷）。
		expect(codes(await validate(engine))).toEqual(codes(diagnosticsBefore))

		// 11 §7.6：先對舊的 Config 套用同樣的改名，再和新的比較，結果是「相同」，160 個案例都沒變。
		const renamedOld = renameLifecycleConfig(before.model, [{ kind: 'state', path: ['defs', 'mergeAttempt'], from: 'unknown', to: 'outcomePending' }])
		if (!renamedOld.ok) throw new Error('rename failed')
		const aligned = defineLifecycle(renamedOld.config as LifecycleConfig)
		const current = defineLifecycle(after.model as LifecycleConfig)
		assertValidLifecycle(aligned)
		assertValidLifecycle(current)
		expect(compareLifecycleBehavior(aligned, current).status).toBe('same')
		const original = defineLifecycle(before.model as LifecycleConfig)
		assertValidLifecycle(original)
		expect(compareLifecycleBehavior(original, current).status).toBe('different')
		// 試作的 160 個案例在 merifold 0.2.0 對應 `compact: true` 的全部可達邊（merifold 自己的 C2 fixture 測試也這樣量；不加 compact 是 188 個，
		// 一樣全部沒變）。
		const plan = generateTestPlan(aligned, { compact: true })
		const impact = analyzeTestPlanImpact(aligned, current, plan)
		expect({ status: impact.status, unchanged: impact.unchanged, changed: impact.changed.length, notAnalyzed: impact.notAnalyzed }).toEqual({ status: 'complete', unchanged: 160, changed: 0, notAnalyzed: 0 })
	})

	it('renames a public event in the envelope, condition anchors, guards and eventPath, leaving the same-named member event alone (11 §7.3, §7.5)', async () => {
		const { engine } = await setup()
		const g = await sliceAGraph(engine)
		const before = await stored(engine, 'lifecycle', g.lifecycle)
		const result = await rename(engine, g.lifecycle, [{ kind: 'event', from: 'pushOutcomeUnknown', to: 'pushResultUnknown' }])
		expect(result.references).toEqual(expect.arrayContaining([{ kind: 'rule', id: g.unknownRule }, { kind: 'scenario', id: g.scenario }]))
		expect(result.references).toHaveLength(2)
		const after = await stored(engine, 'lifecycle', g.lifecycle)
		expect(Object.keys(after.model.events).sort()).toEqual(Object.keys(before.model.events).map((key: string) => key === 'pushOutcomeUnknown' ? 'pushResultUnknown' : key).sort())
		// 公開事件的路由仍然指向 member 自己的事件（member 內部的事件名稱沒有改）。
		expect(after.model.events.pushResultUnknown).toEqual([{ member: 'merge', event: 'pushOutcomeUnknown' }])
		expect(after.model.defs.mergeAttempt).toEqual(before.model.defs.mergeAttempt)
		expect(after.events.pushResultUnknown).toEqual(before.events.pushOutcomeUnknown)
		expect(after.events.pushOutcomeUnknown).toBeUndefined()
		const rule = await stored(engine, 'rule', g.unknownRule)
		expect(rule.anchors[1]).toEqual({ lifecycleId: g.lifecycle, event: 'pushResultUnknown', kind: 'condition' })
		expect(rule.decisionTable.guards).toEqual([{ event: 'pushResultUnknown', output: 'outcome', values: ['occurs'] }])
		expect((await stored(engine, 'scenario', g.scenario)).eventPath.events.at(-1)).toBe('pushResultUnknown')
		expect((await validate(engine)).filter(item => item.level === 'error')).toEqual([])
	})

	it('keeps the member, state and event namespaces apart: renaming the member merge does not touch the event merge, and back (11 §7.2)', async () => {
		const { engine } = await setup()
		const g = await sliceAGraph(engine)
		await rename(engine, g.lifecycle, [{ kind: 'member', from: 'merge', to: 'mergeRun' }])
		let lifecycle = await stored(engine, 'lifecycle', g.lifecycle)
		expect(lifecycle.model.members.mergeRun).toBe('mergeAttempt')
		expect(Object.keys(lifecycle.model.events)).toContain('merge')
		expect(Object.keys(lifecycle.states).filter((key: string) => key.startsWith('merge'))).toEqual(expect.arrayContaining(['mergeRun=unknown', 'mergeRun=idle']))
		expect(Object.keys(lifecycle.states).some((key: string) => key.startsWith('merge='))).toBe(false)
		let unknownRule = await stored(engine, 'rule', g.unknownRule)
		expect(unknownRule.anchors[0]).toEqual({ lifecycleId: g.lifecycle, state: 'mergeRun=unknown', kind: 'invariant' })
		expect(unknownRule.decisionTable.conditions[0]).toEqual({ name: 'attempt', lifecycleId: g.lifecycle, member: 'mergeRun' })
		// 狀態值不受 member 改名影響。
		expect(unknownRule.decisionTable.rules[1].when).toEqual({ attempt: ['unknown', 'repushing'] })
		expect((await stored(engine, 'rule', g.openRule)).anchors[1]).toEqual({ lifecycleId: g.lifecycle, event: 'merge', kind: 'permission' })
		expect((await stored(engine, 'scenario', g.scenario)).eventPath.events[2]).toBe('merge')

		await rename(engine, g.lifecycle, [{ kind: 'event', from: 'merge', to: 'startMerge' }])
		lifecycle = await stored(engine, 'lifecycle', g.lifecycle)
		expect(lifecycle.model.members.mergeRun).toBe('mergeAttempt')
		unknownRule = await stored(engine, 'rule', g.unknownRule)
		expect((await stored(engine, 'rule', g.openRule)).anchors[1]).toEqual({ lifecycleId: g.lifecycle, event: 'startMerge', kind: 'permission' })
		expect(unknownRule.anchors[0]).toEqual({ lifecycleId: g.lifecycle, state: 'mergeRun=unknown', kind: 'invariant' })
		expect((await stored(engine, 'scenario', g.scenario)).eventPath.events[2]).toBe('startMerge')
		expect((await validate(engine)).filter(item => item.level === 'error')).toEqual([])
	})
})

/** 門：closed —open→ checking；checking —granted→ opened、—denied→ closed；opened —close→ closed。 */
function door(): LifecycleData {
	return {
		subject: { title: '門', summary: '刷卡開門' },
		model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'checking' } }, checking: { on: { granted: 'opened', denied: 'closed' } }, opened: { on: { close: 'closed' } } } },
		events: { granted: { title: '刷卡成功', condition: true }, denied: { title: '刷卡失敗', condition: true } },
		states: { closed: { narrative: '門關著' }, opened: { narrative: '門開著' } },
		fold: { merge: { checking: 'closed' } },
	}
}

async function doorGraph(engine: FileNativePersistence) {
	const written = await applySemanticBatch(engine, { operations: [
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: door() },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: '門的規則' } },
		{ op: 'create', kind: 'rule', alias: 'tmp:r', data: {
				parent: 'tmp:f',
				statement: '刷卡的結果',
				anchors: [{ lifecycleId: 'tmp:l', event: 'granted', kind: 'condition' }, { lifecycleId: 'tmp:l', event: 'denied', kind: 'condition' }, { lifecycleId: 'tmp:l', state: 'closed', kind: 'invariant' }],
				decisionTable: {
					conditions: [{ name: 'door', lifecycleId: 'tmp:l' }, { name: 'card', domain: ['valid', 'invalid'] }],
					outputs: [{ name: 'ok', domain: ['yes', 'no'] }],
					hitPolicy: 'first',
					rules: [{ id: 'pass', when: { door: 'closed', card: 'valid' }, then: { ok: 'yes' } }, { id: 'stop', when: { door: ['opened', 'checking'] }, then: { ok: 'no' } }, { id: 'rest', then: { ok: 'no' } }],
					guards: [{ event: 'granted', output: 'ok', values: ['yes'] }, { event: 'denied', output: 'ok', values: ['no'] }],
				},
		} },
		{ op: 'create', kind: 'rule', alias: 'tmp:gone', data: { parent: 'tmp:f', statement: '已刪除的規則', anchors: [{ lifecycleId: 'tmp:l', state: 'closed', kind: 'invariant' }] } },
		{ op: 'create', kind: 'rule', alias: 'tmp:o', data: { parent: 'tmp:f', statement: '只錨定在開門上', anchors: [{ lifecycleId: 'tmp:l', state: 'opened', kind: 'invariant' }] } },
		{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '刷卡', steps: STEPS, demonstrates: ['tmp:r'], eventPath: { lifecycleId: 'tmp:l', events: ['open', 'granted', 'close'] } } },
		{ op: 'create', kind: 'scenario', alias: 'tmp:old', data: { title: '已刪除的情境', steps: STEPS, demonstrates: ['tmp:r'], eventPath: { lifecycleId: 'tmp:l', events: ['open', 'denied'] } } },
	] })
	const id = (alias: string) => written.aliases[alias]!
	return { lifecycle: id('tmp:l'), feature: id('tmp:f'), rule: id('tmp:r'), gone: id('tmp:gone'), opened: id('tmp:o'), scenario: id('tmp:s'), oldScenario: id('tmp:old') }
}

describe('swaps and nested member paths (11 §7.6, D256)', () => {
	it('swaps two states and two events of a single FSM, with the envelope, fold, anchors, decision table values, guards and eventPath following', async () => {
		const { engine } = await setup()
		const g = await doorGraph(engine)
		await rename(engine, g.lifecycle, [
			{ kind: 'state', from: 'closed', to: 'opened' },
			{ kind: 'state', from: 'opened', to: 'closed' },
			{ kind: 'event', from: 'granted', to: 'denied' },
			{ kind: 'event', from: 'denied', to: 'granted' },
		])
		const lifecycle = await stored(engine, 'lifecycle', g.lifecycle)
		expect(lifecycle.model).toEqual({ kind: 'fsm', id: 'door', initial: 'opened', states: { opened: { on: { open: 'checking' } }, checking: { on: { denied: 'closed', granted: 'opened' } }, closed: { on: { close: 'opened' } } } })
		expect(lifecycle.events).toEqual({ denied: { title: '刷卡成功', condition: true }, granted: { title: '刷卡失敗', condition: true } })
		expect(lifecycle.states).toEqual({ opened: { narrative: '門關著' }, closed: { narrative: '門開著' } })
		expect(lifecycle.fold).toEqual({ merge: { checking: 'opened' } })
		const rule = await stored(engine, 'rule', g.rule)
		expect(rule.anchors).toEqual([{ lifecycleId: g.lifecycle, event: 'denied', kind: 'condition' }, { lifecycleId: g.lifecycle, event: 'granted', kind: 'condition' }, { lifecycleId: g.lifecycle, state: 'opened', kind: 'invariant' }])
		expect(rule.decisionTable.rules.map((item: { when?: unknown }) => item.when)).toEqual([{ door: 'opened', card: 'valid' }, { door: ['closed', 'checking'] }, undefined])
		expect(rule.decisionTable.guards).toEqual([{ event: 'denied', output: 'ok', values: ['yes'] }, { event: 'granted', output: 'ok', values: ['no'] }])
		expect((await stored(engine, 'rule', g.opened)).anchors).toEqual([{ lifecycleId: g.lifecycle, state: 'closed', kind: 'invariant' }])
		expect((await stored(engine, 'scenario', g.scenario)).eventPath).toEqual({ lifecycleId: g.lifecycle, events: ['open', 'denied', 'close'] })
		expect((await validate(engine)).filter(item => item.level !== 'advisory')).toEqual([])
	})

	it('renames a state of a declaration for every member path that uses it, a member of a nested composition inside member paths, and leaves a member event rename inside the model', async () => {
		const { engine } = await setup()
		const model = {
			kind: 'composition',
			id: 'nested',
			defs: {
				gate: { kind: 'fsm', id: 'gate', initial: 'shut', states: { shut: { on: { knock: 'open' } }, open: { on: { knock: 'shut' } } } },
				mid: { kind: 'composition', id: 'mid', members: { inner: 'gate' }, events: { knock: [{ member: 'inner', event: 'knock' }] } },
			},
			members: { outer: 'mid', side: 'gate' },
			events: { knock: [{ member: 'outer', event: 'knock' }], tap: [{ member: 'side', event: 'knock' }] },
		}
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: { subject: { title: '閘門', summary: '巢狀' }, model, states: { 'outer.inner=shut': { narrative: '內門關著' }, 'side=shut': { narrative: '側門關著' }, 'side=open': { narrative: '側門開著' } }, fold: { member: 'outer.inner', merge: { open: 'shut' } } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '閘門', summary: '規則' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: {
				parent: 'tmp:f',
				statement: '兩道門',
				anchors: [{ lifecycleId: 'tmp:l', state: 'outer.inner=shut', kind: 'invariant' }, { lifecycleId: 'tmp:l', state: 'side=open', kind: 'invariant' }, { lifecycleId: 'tmp:l', event: 'knock', kind: 'data' }],
				decisionTable: {
					conditions: [{ name: 'inner', lifecycleId: 'tmp:l', member: 'outer.inner' }, { name: 'side', lifecycleId: 'tmp:l', member: 'side' }],
					outputs: [{ name: 'pass', domain: ['yes', 'no'] }],
					hitPolicy: 'unique',
					rules: [{ id: 'both', when: { inner: 'open', side: 'open' }, then: { pass: 'yes' } }, { id: 'shut', when: { inner: 'shut' }, then: { pass: 'no' } }, { id: 'side', when: { inner: 'open', side: 'shut' }, then: { pass: 'no' } }],
				},
			} },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '敲門', steps: STEPS, demonstrates: ['tmp:r'], eventPath: { lifecycleId: 'tmp:l', events: ['knock', 'tap'] } } },
		] })
		const lifecycleId = written.aliases['tmp:l']!
		const ruleId = written.aliases['tmp:r']!
		const result = await rename(engine, lifecycleId, [
			{ kind: 'state', path: ['defs', 'gate'], from: 'shut', to: 'closed' },
			{ kind: 'member', path: ['defs', 'mid'], from: 'inner', to: 'latch' },
		])
		expect(result.references).toEqual([{ kind: 'rule', id: ruleId }])
		expect(result.referrerFiles).toBe(1)
		const lifecycle = await stored(engine, 'lifecycle', lifecycleId)
		expect(Object.keys(lifecycle.states)).toEqual(['outer.latch=closed', 'side=closed', 'side=open'])
		expect(lifecycle.fold).toEqual({ member: 'outer.latch', merge: { open: 'closed' } })
		const rule = await stored(engine, 'rule', ruleId)
		expect(rule.anchors).toEqual([{ lifecycleId, state: 'outer.latch=closed', kind: 'invariant' }, { lifecycleId, state: 'side=open', kind: 'invariant' }, { lifecycleId, event: 'knock', kind: 'data' }])
		expect(rule.decisionTable.conditions).toEqual([{ name: 'inner', lifecycleId, member: 'outer.latch' }, { name: 'side', lifecycleId, member: 'side' }])
		expect(rule.decisionTable.rules.map((item: { when?: unknown }) => item.when)).toEqual([{ inner: 'open', side: 'open' }, { inner: 'closed' }, { inner: 'open', side: 'closed' }])
		expect((await validate(engine)).filter(item => item.level !== 'advisory')).toEqual([])

		// member 內部的事件改名只改模型：公開事件 knock、tap 的名稱不變，沒有引用方要改。
		const internal = await rename(engine, lifecycleId, [{ kind: 'event', path: ['defs', 'gate'], from: 'knock', to: 'rap' }])
		expect(internal.references).toEqual([])
		expect(internal.referrerFiles).toBe(0)
		expect(internal.resources.map(item => item.kind)).toEqual(['lifecycle'])
		const renamed = await stored(engine, 'lifecycle', lifecycleId)
		expect(renamed.model.events).toEqual({ knock: [{ member: 'outer', event: 'knock' }], tap: [{ member: 'side', event: 'rap' }] })
		expect(renamed.model.defs.mid.events).toEqual({ knock: [{ member: 'latch', event: 'rap' }] })
		expect((await stored(engine, 'scenario', written.aliases['tmp:s']!)).eventPath.events).toEqual(['knock', 'tap'])
	})

	it('rewrites only references to the renamed Lifecycle, not the same names in another Lifecycle', async () => {
		const { engine } = await setup()
		const g = await doorGraph(engine)
		const other = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:other', data: door() },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '兩扇門', summary: '同名的狀態' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: {
				parent: 'tmp:f',
				statement: '兩扇門都關著',
				anchors: [{ lifecycleId: g.lifecycle, state: 'closed', kind: 'invariant' }, { lifecycleId: 'tmp:other', state: 'closed', kind: 'invariant' }, { lifecycleId: 'tmp:other', event: 'granted', kind: 'condition' }],
				decisionTable: {
					conditions: [{ name: 'front', lifecycleId: g.lifecycle }, { name: 'back', lifecycleId: 'tmp:other' }],
					outputs: [{ name: 'ok', domain: ['yes', 'no'] }],
					hitPolicy: 'first',
					rules: [{ id: 'both', when: { front: 'closed', back: 'closed' }, then: { ok: 'yes' } }, { id: 'rest', then: { ok: 'no' } }],
					guards: [{ event: 'granted', output: 'ok', values: ['yes'] }],
				},
			} },
			// notes 裡寫了被改名的 Lifecycle 的 ID：照樣只改指向它的 eventPath。
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '另一扇門', steps: STEPS, demonstrates: ['tmp:r'], eventPath: { lifecycleId: 'tmp:other', events: ['open', 'granted'] }, notes: `和 ${g.lifecycle} 是同一種門` } },
		] })
		const otherId = other.aliases['tmp:other']!
		const result = await rename(engine, g.lifecycle, [{ kind: 'state', from: 'closed', to: 'shut' }, { kind: 'event', from: 'granted', to: 'accepted' }])
		expect(result.references.map(item => item.id)).not.toContain(other.aliases['tmp:s'])
		const rule = await stored(engine, 'rule', other.aliases['tmp:r']!)
		expect(rule.anchors).toEqual([{ lifecycleId: g.lifecycle, state: 'shut', kind: 'invariant' }, { lifecycleId: otherId, state: 'closed', kind: 'invariant' }, { lifecycleId: otherId, event: 'granted', kind: 'condition' }])
		expect(rule.decisionTable.rules[0].when).toEqual({ front: 'shut', back: 'closed' })
		expect(rule.decisionTable.guards).toEqual([{ event: 'granted', output: 'ok', values: ['yes'] }])
		expect((await stored(engine, 'scenario', other.aliases['tmp:s']!)).eventPath.events).toEqual(['open', 'granted'])
		expect((await stored(engine, 'lifecycle', otherId)).model).toEqual(door().model)
	})

	it('resolves member paths to declarations with merifold\'s lexical lookup, including shadowing (D256)', () => {
		const model = {
			kind: 'composition',
			defs: {
				leaf: { kind: 'fsm' },
				group: { kind: 'composition', defs: { leaf: { kind: 'fsm' } }, members: { x: 'leaf' } },
				outerOnly: { kind: 'composition', members: { y: 'leaf' } },
			},
			members: { a: 'group', b: 'outerOnly', c: 'leaf' },
		}
		expect(resolveMemberDeclarations(model, 'a.x')).toEqual({ containers: ['[]', '["defs","group"]'], target: '["defs","group","defs","leaf"]' })
		expect(resolveMemberDeclarations(model, 'b.y')).toEqual({ containers: ['[]', '["defs","outerOnly"]'], target: '["defs","leaf"]' })
		expect(resolveMemberDeclarations(model, 'c')).toEqual({ containers: ['[]'], target: '["defs","leaf"]' })
		expect(resolveMemberDeclarations(model, 'a')).toEqual({ containers: ['[]'] })
		expect(resolveMemberDeclarations(model, 'a.nope')).toBeUndefined()
		expect(resolveMemberDeclarations(model, 'c.x')).toBeUndefined()
	})

	it('resolves a referenced composition\'s members where it is declared, not where it is used (lexical, not dynamic scope)', () => {
		// `group` 有自己的 `leaf`，而且用了最上層的 `outerOnly`；`outerOnly` 的 `y: 'leaf'` 照宣告的位置解析成最上層的 `leaf`，
		// 不是使用它的 `group` 裡的 `leaf`。
		const model = {
			kind: 'composition',
			defs: {
				leaf: { kind: 'fsm' },
				outerOnly: { kind: 'composition', members: { y: 'leaf' } },
				group: { kind: 'composition', defs: { leaf: { kind: 'fsm' } }, members: { o: 'outerOnly', own: 'leaf' } },
			},
			members: { g: 'group' },
		}
		expect(resolveMemberDeclarations(model, 'g.o.y')).toEqual({ containers: ['[]', '["defs","group"]', '["defs","outerOnly"]'], target: '["defs","leaf"]' })
		expect(resolveMemberDeclarations(model, 'g.own')).toEqual({ containers: ['[]', '["defs","group"]'], target: '["defs","group","defs","leaf"]' })
	})

	it('renames a state for a member path through a composition declared outside the one that uses it, as merifold resolves it', async () => {
		const { engine } = await setup()
		const leaf = (initial: string) => ({ kind: 'fsm', id: 'leaf', initial, states: { [initial]: { on: { go: initial } } } })
		const model = {
			kind: 'composition',
			id: 'root',
			defs: {
				leaf: leaf('idle'),
				outerOnly: { kind: 'composition', id: 'outerOnly', members: { y: 'leaf' }, events: { go: [{ member: 'y', event: 'go' }] } },
				group: { kind: 'composition', id: 'group', defs: { leaf: leaf('busy') }, members: { o: 'outerOnly', own: 'leaf' }, events: { go: [{ member: 'o', event: 'go' }, { member: 'own', event: 'go' }] } },
			},
			members: { g: 'group' },
			events: { go: [{ member: 'g', event: 'go' }] },
		}
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: { subject: { title: '範圍', summary: 'lexical' }, model, states: { 'g.o.y=idle': { narrative: '外層的 leaf' }, 'g.own=busy': { narrative: '內層的 leaf' } } } },
		] })
		const lifecycleId = written.aliases['tmp:l']!
		await rename(engine, lifecycleId, [{ kind: 'state', path: ['defs', 'leaf'], from: 'idle', to: 'resting' }])
		const lifecycle = await stored(engine, 'lifecycle', lifecycleId)
		expect(Object.keys(lifecycle.states).sort()).toEqual(['g.o.y=resting', 'g.own=busy'])
		expect(lifecycle.model.defs.group.defs.leaf).toEqual(leaf('busy'))
	})
})

describe('refusals: all of it or nothing (11 §7.6)', () => {
	it('refuses the whole rename when renameConfig fails and writes nothing', async () => {
		const { engine, root } = await setup()
		const g = await doorGraph(engine)
		const before = await bytes(root)
		const cases: [LifecycleRenameInput['renames'], [string, string][]][] = [
			[[{ kind: 'state', from: 'closed', to: 'opened' }], [['lifecycle.invalid_rename', '/renames/0/to']]],
			[[{ kind: 'state', from: 'ghost', to: 'spirit' }], [['lifecycle.invalid_rename', '/renames/0/from']]],
			[[{ kind: 'member', from: 'closed', to: 'shut' }], [['lifecycle.invalid_rename', '/renames/0/kind']]],
			[[{ kind: 'state', path: ['defs', 'nope'], from: 'closed', to: 'shut' }], [['lifecycle.invalid_rename', '/renames/0/path']]],
			// 第一筆可以套用，第二筆衝突：沒有任何部分被套用。
			[[{ kind: 'event', from: 'close', to: 'shut' }, { kind: 'state', from: 'opened', to: 'checking' }], [['lifecycle.invalid_rename', '/renames/1/to']]],
			[[{ kind: 'state', from: 'closed', to: 'Closed' }], [['lifecycle.invalid_name', '/renames/0/to']]],
		]
		for (const [renames, expected] of cases) {
			const refused = await refusal(rename(engine, g.lifecycle, renames))
			expect(refused.code, JSON.stringify(renames)).toBe('semantic.invalid_batch')
			expect(codes(refused.diagnostics), JSON.stringify(renames)).toEqual(expected)
		}
		expect(await bytes(root)).toEqual(before)
	})

	it('refuses a rename past the check budget as incomplete and writes nothing (11 §7.2, §7.6)', async () => {
		const { engine, root } = await setup()
		// merifold 把改名的資料也算進預算（README：`VALIDATION_BUDGET_EXCEEDED`）；MCP 的輸入另有長度上限，這裡直接呼叫平台層。
		const g = await doorGraph(engine)
		const before = await bytes(root)
		const refused = await refusal(rename(engine, g.lifecycle, [{ kind: 'state', path: Array.from({ length: 200_000 }, () => 'defs'), from: 'closed', to: 'shut' }]))
		expect(refused.code).toBe('semantic.invalid_batch')
		expect(codes(refused.diagnostics)).toEqual([['lifecycle.check_incomplete', '/renames/0/path']])
		expect(await bytes(root)).toEqual(before)
	})

	it('refuses a deleted Lifecycle, a target that is not a Lifecycle, and a rename without the Lifecycle\'s revision or with a stale referrer revision', async () => {
		const { engine, root } = await setup()
		const g = await doorGraph(engine)
		const swap = [{ kind: 'state' as const, from: 'closed', to: 'shut' }]
		const notLifecycle = await refusal(applyLifecycleRename(engine, { lifecycleId: g.feature, renames: swap, expectedRevisions: { [g.feature]: await revision(engine, 'feature', g.feature) } }))
		expect(codes(notLifecycle.diagnostics)).toEqual([['semantic.invalid_target', '/target/id']])
		const missing = await refusal(applyLifecycleRename(engine, { lifecycleId: g.lifecycle, renames: swap }))
		expect(missing.code).toBe('semantic.revision_conflict')
		expect(codes(missing.diagnostics)).toEqual([['semantic.expected_revision_required', '/expectedRevisions']])
		const stale = await refusal(rename(engine, g.lifecycle, swap, { [g.rule]: 'r_stale' }))
		expect(codes(stale.diagnostics)).toEqual([['semantic.revision_conflict', `/expectedRevisions/${g.rule}`]])
		const before = await bytes(root)
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: g.lifecycle }], expectedRevisions: { [g.lifecycle]: await revision(engine, 'lifecycle', g.lifecycle) } })
		const deleted = await refusal(rename(engine, g.lifecycle, swap))
		expect(deleted.code).toBe('semantic.resource_deleted')
		expect(codes(deleted.diagnostics)).toEqual([['semantic.resource_deleted', '/target/id']])
		expect((await bytes(root)).size).toBe(before.size)
	})

	it('refuses the whole rename while a conflicted resource references the Lifecycle on either side or cannot be read, or the Lifecycle itself is conflicted, even with the target version\'s revision (D286)', async () => {
		const { engine, root } = await setup()
		const g = await doorGraph(engine)
		const unrelated = (await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'feature', alias: 'tmp:uf', data: { title: '無關', summary: '沒有錨點' } }, { op: 'create', kind: 'rule', alias: 'tmp:u', data: { parent: 'tmp:uf', statement: '和門無關' } }] })).aliases['tmp:u']!
		const swap = [{ kind: 'state' as const, from: 'closed', to: 'shut' }]
		const before = await bytes(root)
		const refusedWith = async (conflicted: ReadonlySet<string>, ours: ReadonlyMap<string, ConflictedOursReference> = new Map(), extra: Readonly<Record<string, string>> = {}) => {
			const refused = await refusal(applyLifecycleRename(engine, { lifecycleId: g.lifecycle, renames: swap, expectedRevisions: { [g.lifecycle]: await revision(engine, 'lifecycle', g.lifecycle), ...extra } }, { conflicted, conflictedOurs: ours }))
			expect(refused.code).toBe('semantic.rename_conflicted')
			return refused.diagnostics
		}
		// 目標版本引用、會被改寫：帶不帶目標版本的 revision 都拒絕。
		for (const extra of [{}, { [g.rule]: await revision(engine, 'rule', g.rule) }])
			expect(await refusedWith(new Set([g.rule]), new Map(), extra)).toEqual([expect.objectContaining({ code: 'semantic.rename_conflicted', path: '/renames', message: expect.stringContaining('target branch\'s version') })])
		// 目標版本引用、但這次不會改寫（Scenario 的事件沒有改名）也拒絕：解決衝突時兩邊都可能留下來。
		expect(await refusedWith(new Set([g.scenario]))).toEqual([expect.objectContaining({ message: expect.stringContaining(g.scenario) })])
		// 目標版本沒有引用、我方版本引用或讀不出來。
		expect(await refusedWith(new Set([unrelated]), new Map([[unrelated, 'references']]))).toEqual([expect.objectContaining({ message: expect.stringContaining('this change set\'s version') })])
		expect(await refusedWith(new Set([unrelated]), new Map([[unrelated, 'unreadable']]))).toEqual([expect.objectContaining({ message: expect.stringContaining('cannot be read in this change set\'s version') })])
		// Lifecycle 本身。
		expect(codes(await refusedWith(new Set([g.lifecycle])))).toEqual([['semantic.rename_conflicted', '/target/id']])
		expect(await bytes(root)).toEqual(before)
		// 衝突中、兩邊都沒有引用的資源不擋。
		await applyLifecycleRename(engine, { lifecycleId: g.lifecycle, renames: swap, expectedRevisions: { [g.lifecycle]: await revision(engine, 'lifecycle', g.lifecycle) } }, { conflicted: new Set([unrelated]), conflictedOurs: new Map([[unrelated, 'none']]) })
		expect((await stored(engine, 'rule', g.rule)).anchors[2]).toEqual({ lifecycleId: g.lifecycle, state: 'shut', kind: 'invariant' })
	})

	it('refuses a rename while a conflicted resource cannot be read in the target branch\'s version (D286)', async () => {
		const { engine, root } = await setup()
		const g = await doorGraph(engine)
		const broken = '019a0000-0000-7000-8000-0000000000cc'
		await writeFile(join(root, 'semantic', 'rules', `${broken}.json`), '{ not json')
		const before = await bytes(root)
		const refused = await refusal(applyLifecycleRename(engine, { lifecycleId: g.lifecycle, renames: [{ kind: 'state', from: 'closed', to: 'shut' }], expectedRevisions: { [g.lifecycle]: await revision(engine, 'lifecycle', g.lifecycle) } }, { conflicted: new Set([broken]) }))
		expect(refused.code).toBe('semantic.rename_conflicted')
		expect(refused.diagnostics).toEqual([expect.objectContaining({ message: expect.stringContaining('cannot be read in the target branch\'s version') })])
		expect(await bytes(root)).toEqual(before)
	})

	it('refuses the whole rename when a rewritten Rule would break a write-time rule: a duplicate anchor or an ambiguous guard (11 §7.3, D274)', async () => {
		const { engine, root } = await setup()
		const g = await doorGraph(engine)
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:other', data: { ...door(), model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'checking' } }, checking: { on: { accepted: 'opened', rejected: 'closed' } }, opened: { on: { close: 'closed' } } } }, events: { accepted: { condition: true }, rejected: { condition: true } } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:edge', data: { title: '邊界', summary: '改名會撞到的規則' } },
			// `shut` 還解析不到（D110）；把 closed 改成 shut 之後兩筆錨點相同。
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:edge', statement: '關著的門', anchors: [{ lifecycleId: g.lifecycle, state: 'closed', kind: 'invariant' }, { lifecycleId: g.lifecycle, state: 'shut', kind: 'invariant' }] } },
			// guard 的 accepted 指另一份 Lifecycle；把這份的 granted 改成 accepted 之後，同名的條件事件在兩份 Lifecycle 上。
			{ op: 'create', kind: 'rule', data: {
					parent: 'tmp:edge',
					statement: '兩扇門',
					anchors: [{ lifecycleId: g.lifecycle, event: 'granted', kind: 'condition' }, { lifecycleId: 'tmp:other', event: 'accepted', kind: 'condition' }],
					decisionTable: { conditions: [{ name: 'card', domain: ['valid', 'invalid'] }], outputs: [{ name: 'ok', domain: ['yes', 'no'] }], hitPolicy: 'first', rules: [{ id: 'pass', when: { card: 'valid' }, then: { ok: 'yes' } }, { id: 'rest', then: { ok: 'no' } }], guards: [{ event: 'accepted', output: 'ok', values: ['yes'] }] },
			} },
		] })
		expect(written.aliases['tmp:other']).toBeDefined()
		const before = await bytes(root)
		const duplicate = await refusal(rename(engine, g.lifecycle, [{ kind: 'state', from: 'closed', to: 'shut' }]))
		expect(duplicate.code).toBe('semantic.invalid_node')
		expect(duplicate.diagnostics.map(item => item.code)).toContain('semantic.duplicate_anchor')
		const ambiguous = await refusal(rename(engine, g.lifecycle, [{ kind: 'event', from: 'granted', to: 'accepted' }]))
		expect(ambiguous.code).toBe('semantic.invalid_node')
		expect(ambiguous.diagnostics.map(item => item.code)).toContain('semantic.decision_table_guard_ambiguous')
		expect(await bytes(root)).toEqual(before)
	})

	it('says the node is deleted when rewriting a deleted referrer would break a write-time rule, and how to fix it (D286, review L3)', async () => {
		const { engine, root } = await setup()
		const g = await doorGraph(engine)
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'rule', alias: 'tmp:dup', data: { parent: g.feature, statement: '已刪除、而且會撞名', anchors: [{ lifecycleId: g.lifecycle, state: 'closed', kind: 'invariant' }, { lifecycleId: g.lifecycle, state: 'shut', kind: 'invariant' }] } },
		] })
		const dup = written.aliases['tmp:dup']!
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: dup }], expectedRevisions: { [dup]: await revision(engine, 'rule', dup) } })
		const before = await bytes(root)
		const refused = await refusal(rename(engine, g.lifecycle, [{ kind: 'state', from: 'closed', to: 'shut' }]))
		expect(refused.code).toBe('semantic.invalid_node')
		const duplicate = refused.diagnostics.find(item => item.code === 'semantic.duplicate_anchor')
		expect(duplicate?.message).toContain(`deleted nodes (rule ${dup}`)
		expect(duplicate?.message).toContain('restore the deleted node, fix it, delete it again')
		expect(await bytes(root)).toEqual(before)
	})

	it('stops before writing when merifold does not report the declaration it renamed, rather than guessing the references', async () => {
		const { engine, root } = await setup()
		const g = await doorGraph(engine)
		const before = await bytes(root)
		merifold.dropChanges = true
		await expect(rename(engine, g.lifecycle, [{ kind: 'state', from: 'closed', to: 'shut' }])).rejects.toThrow(/did not report the declaration/u)
		expect(await bytes(root)).toEqual(before)
	})

	it('validates the MCP input: at least one rename, a known kind, and only a Lifecycle target (24 §1)', () => {
		const target = { kind: 'lifecycle', id: '019a0000-0000-7000-8000-000000000001' }
		expect(contractRenameSchema.safeParse({ target, renames: [{ kind: 'state', from: 'a', to: 'b' }] }).success).toBe(true)
		expect(contractRenameSchema.safeParse({ target, renames: [] }).success).toBe(false)
		expect(contractRenameSchema.safeParse({ target, renames: [{ kind: 'def', from: 'a', to: 'b' }] }).success).toBe(false)
		expect(contractRenameSchema.safeParse({ target: { kind: 'feature', id: target.id }, renames: [{ kind: 'state', from: 'a', to: 'b' }] }).success).toBe(false)
	})
})

describe('soft-deleted referrers (D286, D252, D257)', () => {
	it('rewrites deleted Rules and Scenarios in the same write, keeps them deleted, and they are valid once restored (D286)', async () => {
		const { engine } = await setup()
		const g = await doorGraph(engine)
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: g.gone }], expectedRevisions: { [g.gone]: await revision(engine, 'rule', g.gone) } })
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: g.oldScenario }], expectedRevisions: { [g.oldScenario]: await revision(engine, 'scenario', g.oldScenario) } })
		const deletedRule = await stored(engine, 'rule', g.gone)
		const deletedScenario = await stored(engine, 'scenario', g.oldScenario)
		const result = await rename(engine, g.lifecycle, [{ kind: 'state', from: 'closed', to: 'shut' }, { kind: 'event', from: 'denied', to: 'refused' }])
		expect(result.references).toEqual(expect.arrayContaining([
			{ kind: 'rule', id: g.gone, deleted: true },
			{ kind: 'scenario', id: g.oldScenario, deleted: true },
			{ kind: 'rule', id: g.rule },
		]))
		expect(result.skipped).toEqual([])
		// 兩條 Rule 各自的檔案（D321）和已刪除的 Scenario；另一個 Scenario 的事件沒有改名。
		expect(result.referrerFiles).toBe(3)
		// 刪除標記和其他內容不變，只有名稱改了。
		expect(await stored(engine, 'rule', g.gone)).toEqual({ ...deletedRule, anchors: [{ lifecycleId: g.lifecycle, state: 'shut', kind: 'invariant' }] })
		expect((await engine.collection('rule').read(g.gone))!.deleted).toBe(true)
		expect((await stored(engine, 'rule', g.rule)).anchors[2]).toEqual({ lifecycleId: g.lifecycle, state: 'shut', kind: 'invariant' })
		expect(await stored(engine, 'scenario', g.oldScenario)).toEqual({ ...deletedScenario, eventPath: { lifecycleId: g.lifecycle, events: ['open', 'refused'] } })
		expect((await engine.collection('scenario').read(g.oldScenario))!.deleted).toBe(true)
		expect((await validate(engine)).filter(item => item.level !== 'advisory')).toEqual([])
		// 復原之後仍然有效：沒有解析不到的名稱。
		await applySemanticBatch(engine, { operations: [{ op: 'restore', id: g.gone }], expectedRevisions: { [g.gone]: await revision(engine, 'rule', g.gone) } })
		await applySemanticBatch(engine, { operations: [{ op: 'restore', id: g.oldScenario }], expectedRevisions: { [g.oldScenario]: await revision(engine, 'scenario', g.oldScenario) } })
		expect((await validate(engine)).filter(item => item.level !== 'advisory')).toEqual([])
	})

	it('rewrites the Rules of a soft-deleted Feature, reports them as deleted and keeps the Feature deleted (D286; 11 §2: a deleted Feature\'s Rules count as deleted)', async () => {
		const { engine } = await setup()
		const g = await doorGraph(engine)
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:c', data: { title: '門的 API', summary: '回應' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:k', data: { parent: 'tmp:c', statement: '關著時回應 423', constrains: [g.feature], anchors: [{ lifecycleId: g.lifecycle, state: 'closed', kind: 'invariant' }] } },
		] })
		const featureId = written.aliases['tmp:c']!
		const ruleId = written.aliases['tmp:k']!
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: featureId }], expectedRevisions: { [featureId]: await revision(engine, 'feature', featureId) } })
		const featureBefore = await stored(engine, 'feature', featureId)
		const before = await stored(engine, 'rule', ruleId)
		const result = await rename(engine, g.lifecycle, [{ kind: 'state', from: 'closed', to: 'shut' }])
		expect(result.references).toContainEqual({ kind: 'rule', id: ruleId, deleted: true })
		// 只改寫 Rule 的檔案；Feature 的檔案沒有引用，不動，照樣是已刪除。
		expect(result.resources.map(item => item.id)).toContain(ruleId)
		expect(result.resources.map(item => item.id)).not.toContain(featureId)
		expect(await stored(engine, 'rule', ruleId)).toEqual({ ...before, anchors: [{ lifecycleId: g.lifecycle, state: 'shut', kind: 'invariant' }] })
		expect(await stored(engine, 'feature', featureId)).toEqual(featureBefore)
		expect((await engine.collection('feature').read(featureId))!.deleted).toBe(true)
		// 作者編輯已刪除的 Feature 照樣要先復原（D58）：改名的例外只在改名裡。
		await expect(applySemanticBatch(engine, { operations: [{ op: 'update', id: featureId, data: { ...featureBefore, title: '改標題' } }], expectedRevisions: { [featureId]: await revision(engine, 'feature', featureId) } })).rejects.toMatchObject({ code: 'semantic.resource_deleted' })
	})

	it('lets the storage engine keep a resource deleted while rewriting it only when it is deleted (keepDeleted, D286)', async () => {
		const { engine } = await setup()
		const g = await doorGraph(engine)
		const live = (await engine.collection('scenario').read(g.scenario))!
		await expect(engine.writeBatch([{ action: 'update', kind: 'scenario', id: g.scenario, expectedRevision: live.revision, data: live.data, keepDeleted: true }])).rejects.toMatchObject({ code: 'persistence.resource_not_deleted' })
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: g.scenario }], expectedRevisions: { [g.scenario]: live.revision } })
		const deleted = (await engine.collection('scenario').read(g.scenario))!
		await expect(engine.writeBatch([{ action: 'update', kind: 'scenario', id: g.scenario, expectedRevision: deleted.revision, data: { ...deleted.data, title: '改了' } }])).rejects.toMatchObject({ code: 'persistence.resource_deleted' })
		const kept = await engine.writeBatch([{ action: 'update', kind: 'scenario', id: g.scenario, expectedRevision: deleted.revision, data: { ...deleted.data, title: '改了' }, keepDeleted: true }])
		expect(kept.ok).toBe(true)
		expect(await engine.collection('scenario').read(g.scenario)).toMatchObject({ deleted: true, data: { title: '改了' } })
	})

	it('has no limit on the number of referrer files a rename rewrites (D286)', async () => {
		const { engine } = await setup()
		const g = await doorGraph(engine)
		for (let round = 0; round < 2; round++) {
			await applySemanticBatch(engine, { operations: Array.from({ length: 110 }, (_, index) => ({
				op: 'create' as const,
				kind: 'scenario' as const,
				data: { title: `情境 ${round}-${index}`, steps: STEPS, demonstrates: [g.rule], eventPath: { lifecycleId: g.lifecycle, events: ['open', 'denied'] } },
			})) })
		}
		const result = await rename(engine, g.lifecycle, [{ kind: 'event', from: 'denied', to: 'refused' }])
		// doorGraph 裡用到 denied 的 Rule 和一個 Scenario，加上這 220 個 Scenario（一般批次寫入一批最多 200 個操作）。
		expect(result.referrerFiles).toBe(222)
		expect(result.resources).toHaveLength(223)
	}, 120_000)

	it('lists referrer files it cannot read in skipped, since they may still hold old names', async () => {
		const { engine, root } = await setup()
		const g = await doorGraph(engine)
		const broken = '019a0000-0000-7000-8000-0000000000bb'
		await writeFile(join(root, 'semantic', 'rules', `${broken}.json`), '{ not json')
		const result = await rename(engine, g.lifecycle, [{ kind: 'state', from: 'closed', to: 'shut' }])
		expect(result.skipped).toEqual([{ kind: 'rule', id: broken, reason: 'unreadable' }])
		// 錨定 closed 的兩條 Rule（各自的檔案）。
		expect(result.referrerFiles).toBe(2)
		expect((await stored(engine, 'rule', g.rule)).anchors[2]).toEqual({ lifecycleId: g.lifecycle, state: 'shut', kind: 'invariant' })
	})
})

describe('crash recovery (20 §7)', () => {
	it.each([
		['after the first file is applied: rolled back to before the rename', 'transaction.after_apply', 'before'],
		['after the commit mark: the whole rename', 'transaction.after_commit', 'after'],
	] as const)('recovers a rename interrupted %s, never with half-updated references', async (_label, point, expected) => {
		const { engine, project, root } = await setup()
		const g = await doorGraph(engine)
		const before = await bytes(root)
		const revisionBefore = await revision(engine, 'lifecycle', g.lifecycle)
		const image = crashImage(project.base, point)
		const crashing: FileNativePersistence = project.open(project.repo, {
			collections: PRODUCT_RESOURCE_COLLECTIONS,
			async fault(at) {
				if (at !== point || image.captured) return
				await image.capture(root, crashing.stateDirectory)
				throw new Error('simulated crash')
			},
		})
		await applyLifecycleRename(crashing, { lifecycleId: g.lifecycle, renames: [{ kind: 'state', from: 'closed', to: 'shut' }, { kind: 'event', from: 'granted', to: 'accepted' }], expectedRevisions: { [g.lifecycle]: revisionBefore } }).catch(() => undefined)
		expect(image.captured).toBe(true)
		await image.restore()
		const reopened = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
		await reopened.recover()
		if (expected === 'before') {
			expect(await bytes(root)).toEqual(before)
			return
		}
		expect((await stored(reopened, 'lifecycle', g.lifecycle)).model.initial).toBe('shut')
		const rule = await stored(reopened, 'rule', g.rule)
		expect(rule.anchors).toEqual([{ lifecycleId: g.lifecycle, event: 'accepted', kind: 'condition' }, { lifecycleId: g.lifecycle, event: 'denied', kind: 'condition' }, { lifecycleId: g.lifecycle, state: 'shut', kind: 'invariant' }])
		expect((await stored(reopened, 'scenario', g.scenario)).eventPath.events).toEqual(['open', 'accepted', 'close'])
		expect((await validate(reopened)).filter(item => item.level !== 'advisory')).toEqual([])
	})
})

describe('Impact after a rename (21 §5, D147)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	it('lists the renamed Lifecycle and the rewritten nodes as modified, and their referrers as affected', async () => {
		const { engine, repo } = await setup()
		const g = await doorGraph(engine)
		commitAll(repo, 'base')
		const base = git(repo, 'rev-parse', 'HEAD').trim()
		await rename(engine, g.lifecycle, [{ kind: 'state', from: 'closed', to: 'shut' }])
		commitAll(repo, 'rename')
		const head = git(repo, 'rev-parse', 'HEAD').trim()
		const indexAt = (at: string) => withGitSession({ kind: 'none' }, async session => buildDerivedIndex(await gitTreeSnapshot(session, repo, { commit: at, workspacePath: '.specdesk' }), PRODUCT_WORKSPACE_INDEX))
		const [before, after] = [await indexAt(base), await indexAt(head)]
		const diff = semanticDiff(before, after, PRODUCT_IMPACT_POLICY)
		expect(diff.nodes.filter(node => node.status !== 'unchanged').map(node => [node.id, node.status]).sort()).toEqual([[g.lifecycle, 'modified'], [g.rule, 'modified'], [g.gone, 'modified']].sort())
		const changed = new Set(diff.nodes.filter(node => node.affectsReferrers).map(node => node.id))
		const affected = computeImpact(after, changed, PRODUCT_IMPACT_POLICY, new Set(diff.nodes.map(node => node.id)), before)
		// 錨定 Lifecycle 的 Rule、引用被改的 Rule 的 Scenario 都受影響（行為差異是 P1-24 的附加資訊）。
		expect(affected.map(item => item.id)).toEqual(expect.arrayContaining([g.rule, g.opened, g.scenario]))
	})
})

describe('rename records in the backup trailers (D287, D184)', () => {
	const metadata = {
		changeSetId: '019a0000-0000-7000-8000-0000000000ee',
		targetBranch: 'main',
		baseCommit: 'a'.repeat(40),
		createdBy: { displayName: 'PM', accountId: '019a0000-0000-7000-8000-0000000000ef', via: '' as const },
		title: '改名',
		authors: [],
		conflicts: [],
		sequence: 3,
	}
	const record = { lifecycleId: '019a0000-0000-7000-8000-0000000000dd', renames: [{ kind: 'state', path: ['defs', 'gate'], from: 'closed', to: 'shut' }], digestBefore: 'sha256:a', digestAfter: 'sha256:b', writeSequence: 2 }

	it('round-trips the rename records in order and leaves them out when there are none', () => {
		const message = formatBackupMessage({ ...metadata, lifecycleRenames: [record, { ...record, writeSequence: 3 }] })
		expect(message.split('\n').filter(line => line.startsWith('Specdesk-Lifecycle-Rename: '))).toHaveLength(2)
		expect(parseBackupMessage(message)?.lifecycleRenames).toEqual([record, { ...record, writeSequence: 3 }])
		expect(parseBackupMessage(formatBackupMessage(metadata))).not.toHaveProperty('lifecycleRenames')
	})

	it('does not read a backup whose rename record is malformed', () => {
		const good = formatBackupMessage({ ...metadata, lifecycleRenames: [record] })
		const malformed = [
			'not json',
			JSON.stringify({ ...record, extra: 1 }),
			JSON.stringify({ ...record, writeSequence: -1 }),
			JSON.stringify({ ...record, renames: 'x' }),
			'[]',
			// renames 每一筆的形狀（review 第 3 點）。
			JSON.stringify({ ...record, renames: [{ kind: 'def', from: 'a', to: 'b' }] }),
			JSON.stringify({ ...record, renames: [{ kind: 'state', from: 'a' }] }),
			JSON.stringify({ ...record, renames: [{ kind: 'state', from: 'a', to: 'b', extra: true }] }),
			JSON.stringify({ ...record, renames: [{ kind: 'state', path: 'defs', from: 'a', to: 'b' }] }),
			JSON.stringify({ ...record, renames: ['state'] }),
			// 寫入序號超過備份的寫入序號。
			JSON.stringify({ ...record, writeSequence: 4 }),
		]
		for (const bad of malformed)
			expect(parseBackupMessage(good.replace(/Specdesk-Lifecycle-Rename: .*/u, `Specdesk-Lifecycle-Rename: ${bad}`)), bad).toBeUndefined()
		// 寫入序號要照順序嚴格遞增；備份沒有寫入序號時紀錄無從比對，也不讀。
		expect(parseBackupMessage(formatBackupMessage({ ...metadata, lifecycleRenames: [{ ...record, writeSequence: 3 }, record] }))).toBeUndefined()
		expect(parseBackupMessage(formatBackupMessage({ ...metadata, lifecycleRenames: [record, record] }))).toBeUndefined()
		const { sequence: _sequence, ...unsequenced } = metadata
		void _sequence
		expect(parseBackupMessage(formatBackupMessage({ ...unsequenced, lifecycleRenames: [record] }))).toBeUndefined()
	})
})

describe('envelope flags and fold chains (D300, D301)', () => {
	it('keeps interrupt: true on a renamed event (D300)', async () => {
		const { engine } = await setup()
		const data = { ...door(), events: { granted: { condition: true }, denied: { condition: true }, close: { title: '關門', interrupt: true } } }
		const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data }] })
		const lifecycleId = created.aliases['tmp:l']!
		await rename(engine, lifecycleId, [{ kind: 'event', from: 'close', to: 'slam' }])
		const after = await stored(engine, 'lifecycle', lifecycleId)
		expect(after.events).toEqual({ granted: { condition: true }, denied: { condition: true }, slam: { title: '關門', interrupt: true } })
	})

	it('renames the middle state of a fold.merge chain in both the key and the value, so the chain stays intact (D301)', async () => {
		const { engine } = await setup()
		// a → b、b → c：checking 併進 opened，opened 又併進 closed。
		const data = { ...door(), fold: { merge: { checking: 'opened', opened: 'closed' } } }
		const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data }] })
		const lifecycleId = created.aliases['tmp:l']!
		await rename(engine, lifecycleId, [{ kind: 'state', from: 'opened', to: 'ajar' }])
		expect((await stored(engine, 'lifecycle', lifecycleId)).fold).toEqual({ merge: { checking: 'ajar', ajar: 'closed' } })
	})
})

describe('the rename map (pure)', () => {
	it('maps the envelope, fold and state keys of a composition and leaves unresolved names as they are', () => {
		const data = {
			subject: { title: 't', summary: 's' },
			model: { kind: 'composition', id: 'pair', defs: { bit: { kind: 'fsm', id: 'bit', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } }, members: { a: 'bit', b: 'bit' }, events: { flip: [{ member: 'a', event: 'flip' }], both: [{ member: 'a', event: 'flip' }, { member: 'b', event: 'flip' }] } },
			states: { 'a=on': { narrative: 'A 亮' }, 'b=off': { narrative: 'B 暗' } },
			events: { both: { title: '一起切換' } },
			fold: { member: 'b', merge: { on: 'off' } },
			derivedFrom: ['019a0000-0000-7000-8000-0000000000aa'],
		} as unknown as JsonObject
		const outcome = renameLifecycle(data, [{ kind: 'state', path: ['defs', 'bit'], from: 'on', to: 'lit' }, { kind: 'member', from: 'a', to: 'left' }, { kind: 'event', from: 'both', to: 'all' }])
		if (!outcome.ok) throw new Error(JSON.stringify(outcome.diagnostics))
		expect(outcome.data.states).toEqual({ 'left=lit': { narrative: 'A 亮' }, 'b=off': { narrative: 'B 暗' } })
		expect(outcome.data.events).toEqual({ all: { title: '一起切換' } })
		expect(outcome.data.fold).toEqual({ member: 'b', merge: { lit: 'off' } })
		// 外殼的其他欄位（主體、主題的 derivedFrom，P1-09）原樣保留。
		expect(outcome.data.derivedFrom).toEqual(['019a0000-0000-7000-8000-0000000000aa'])
		expect(outcome.data.subject).toEqual({ title: 't', summary: 's' })
		expect(outcome.map.stateKey('a=on')).toBe('left=lit')
		expect(outcome.map.stateKey('b=on')).toBe('b=lit')
		expect(outcome.map.stateKey('ghost=on')).toBe('ghost=on')
		expect(outcome.map.stateKey('a=ghost')).toBe('left=ghost')
		expect(outcome.map.stateKey('noSeparator')).toBe('noSeparator')
		expect(outcome.map.event('flip')).toBe('flip')
		expect(outcome.map.memberPath('a')).toBe('left')
		expect(outcome.map.memberState('b', 'on')).toBe('lit')
		// 輸入不被修改（`lifecycle-check.ts` 依物件快取 defineLifecycle() 的結果）。
		expect((data.model as Model).members).toEqual({ a: 'bit', b: 'bit' })
	})
})
