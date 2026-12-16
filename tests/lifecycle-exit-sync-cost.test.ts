import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { rm } from 'node:fs/promises'

import { analyzeTestPlanImpact, generateTestPlan } from 'bedrock/lifecycle'
import { afterEach, describe, expect, it } from 'vitest'

import { clearDerivedIndexCache, type DerivedIndex } from '../src/platform/derived-index/index'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { semanticDiff } from '../src/platform/impact/semantic-diff'
import { activeLifecycleLimits } from '../src/platform/semantic/check-limits'
import { clearDerivedPathsCache, deriveLifecyclePaths } from '../src/platform/semantic/derived-paths'
import { defineLifecycleModel } from '../src/platform/semantic/lifecycle-check'
import { compileLifecycle } from '../src/platform/semantic/lifecycle-compile'
import type { LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { lifecycleBehavior } from '../src/platform/semantic/lifecycle-impact'
import type { LegacyLifecycleInput } from '../src/platform/semantic/lifecycle-import'
import { lifecycleKeyView } from '../src/platform/semantic/lifecycle-key-view'
import { clearNameCache } from '../src/platform/semantic/names'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { expressionWorkspace, indexOf, revisionOf, stored, write } from './support/expressions'
import { elementsOf, keyViewOf, readLegacyFixture } from './support/lifecycle-elements'

// 驗收依據（P1-31，docs/plan/phase-1.md 結束條件 3 的第一點和最後兩點；試作的 slice A 和同步成本 `spike-lifecycle/sync-cost/`）：
// - 變更集的 Lifecycle（slice A 的最終模型）和它的 Rule：`define()` 有效，錨點沒有解析不到的，每個條件事件都有 condition Rule。
// - 改一個狀態名稱（試作的 C2）：D323 之後改名只改元素的 `key`，錨點、決策表條件、`eventPath` 存 ID、不需要改寫；改名後的舊模型和新模型
//   比較的結果是「相同」，全部可達邊覆蓋加上 `compact` 的 160 個案例都沒變。
// - 新增一個排序條件（試作的 C3）：用 `alignment: 'project'` 比較的結果是「相同」，68 個案例都沒變。
// 試作的兩組模型（before／after 的 model.json 和外殼 resource.json）照 tests/fixtures/lifecycles 的同一套轉換（見 slice-a-final.json 的
// `$comment`）轉成 11 §7.2 的格式，再寫進 Workspace：改名用元素 ID 改 `key`（D323），新增條件用不帶 ID 的整份取代（D342 依 key 沿用 ID）。
// 比較走產品的 Impact（`lifecycleBehavior`，P1-24）；案例數用 bedrock 的 `analyzeTestPlanImpact`，計畫和試作一樣是全部可達邊加上 compact。

const SYNC_COST = join(import.meta.dirname, '..', 'docs', 'research', '2026-12-02-spikes', 'spike-lifecycle', 'sync-cost')
const SLICE_A = join(import.meta.dirname, '..', 'docs', 'research', '2026-12-02-spikes', 'spike-lifecycle', 'slice-a')

type Json = Record<string, unknown>
const read = (path: string): Json => JSON.parse(readFileSync(path, 'utf8')) as Json
const record = (value: unknown): Json => value as Json

/** 拿掉 model 上的 `title`、`transient`（11 §7.2 劃掉的格式：狀態的說明在外殼的 narrative，transient 在外殼）。 */
function strip(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(strip)
	if (value === null || typeof value !== 'object') return value
	return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'title' && key !== 'transient').map(([key, item]) => [key, strip(item)]))
}

/**
 * 試作的 model 和外殼轉成舊格式的輸入（和 tests/fixtures/lifecycles 的轉換相同）：events 的 `phrase` 改叫 `title`、`actor` 改叫 `initiator`，
 * states 的字串改成 `{ narrative }`，model 上標 transient 的狀態搬到外殼，fold 的 `hide` 改叫 `merge`；`serviceCrashed` 標成中斷（D300）。
 */
function legacyOf(model: Json, resource: Json): LegacyLifecycleInput {
	const transient = new Set<string>()
	const defs = record(model.defs ?? {})
	for (const [member, def] of Object.entries(record(model.members ?? {}))) {
		for (const [state, body] of Object.entries(record(record(defs[def as string]).states ?? {})))
			if (record(body).transient === true) transient.add(`${member}=${state}`)
	}
	const events = Object.fromEntries(Object.entries(record(resource.events)).map(([name, raw]) => {
		const event = record(raw)
		return [name, { title: event.phrase, initiator: event.actor, ...(event.condition === true ? { condition: true } : {}), ...(name === 'serviceCrashed' ? { interrupt: true } : {}) }]
	}))
	const states = Object.fromEntries(Object.entries(record(resource.states)).map(([name, narrative]) => [name, { narrative, ...(transient.has(name) ? { transient: true } : {}) }]))
	const fold = record(resource.fold)
	return { subject: resource.subject, model: strip(model), events, states, fold: { member: fold.member, merge: fold.hide } } as unknown as LegacyLifecycleInput
}

const spike = (change: string, side: 'before' | 'after') => legacyOf(read(join(SYNC_COST, change, `${side}.model.json`)), read(join(SYNC_COST, change, `${side}.resource.json`)))

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearDerivedPathsCache()
	clearNameCache()
})

/**
 * 試作的 Rule（`08-rules.json` 的格式）寫成一個 Feature 底下的 Rule，照 11 §7.3 轉換：錨點用 `key` 寫（批次寫入換成元素 ID），狀態的
 * `member=state` 拆成 `member` 和 `state`，`also` 列的事件或狀態是同一種錨點的其他位置。試作的 permission 可以錨定狀態（「誰能開變更集」錨在
 * `lifecycle=open`），11 §7.3 的 permission 只錨定事件，而開變更集不是模型裡的事件：這條轉成沒有錨點的 Rule。
 */
function rulesOf(file: string, lifecycle: string): SemanticOperation[] {
	const spec = read(file)
	const stateAnchor = (kind: unknown, at: string) => {
		const [member, state] = at.split('=')
		return { lifecycleId: lifecycle, kind, member: [member!], state: state! }
	}
	return [
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: String(spec.feature), summary: '試作 slice A 的 Rule。' } },
		...(spec.rules as Json[]).map((rule, index): SemanticOperation => {
			const anchor = record(rule.anchor)
			const places = [(anchor.event ?? anchor.state) as string, ...((rule.also ?? []) as string[])]
			const anchors = typeof anchor.event === 'string'
				? places.map(event => ({ lifecycleId: lifecycle, kind: rule.kind, event }))
				: rule.kind === 'permission' ? [] : places.map(at => stateAnchor(rule.kind, at))
			return { op: 'create', kind: 'rule', alias: `tmp:r${index}`, data: { parent: 'tmp:f', statement: String(rule.statement), ...(anchors.length ? { anchors } : {}) } as never }
		}),
	]
}

/** 錨點和 condition Rule 的診斷（解析不到的錨點、沒有 condition Rule 的條件事件），加上所有 error。 */
async function anchorProblems(index: DerivedIndex) {
	return (await validateDerivedIndex(index)).filter(item => item.level === 'error' || item.code.startsWith('anchor.') || item.code === 'lifecycle.condition_event_unanchored').map(item => [item.level, item.code, item.path])
}

/** 把一份 Lifecycle（可以連同它的 Rule）寫進新的 Workspace。 */
async function setup(before: LegacyLifecycleInput, rules?: string) {
	const { engine } = await expressionWorkspace(cleanup)
	const created = await write(engine, [{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: keyViewOf(before) }, ...(rules ? rulesOf(rules, 'tmp:l') : [])])
	const id = created.aliases['tmp:l']!
	const ruleIds = Object.entries(created.aliases).filter(([alias]) => alias.startsWith('tmp:r')).map(([, node]) => node)
	const ruleData = async () => Promise.all(ruleIds.map(rule => stored(engine, 'rule', rule)))
	return { engine, id, ruleIds, ruleData }
}

/** {@link setup}，再套用 `edit`，前後各建一次衍生索引。 */
async function changed(before: LegacyLifecycleInput, edit: (doc: LifecycleElements) => Json, rules?: string) {
	const { engine, id, ruleData } = await setup(before, rules)
	const rulesBefore = await ruleData()
	const base = await indexOf(engine)
	const doc = await stored(engine, 'lifecycle', id) as unknown as LifecycleElements
	await write(engine, [{ op: 'update', id, data: edit(doc) as never }], { [id]: await revisionOf(engine, 'lifecycle', id) })
	const head = await indexOf(engine)
	const after = await stored(engine, 'lifecycle', id) as unknown as LifecycleElements
	// Impact 的出發點：這份 Lifecycle 是有變化、會影響引用者的節點。
	const sources = semanticDiff(base, head, PRODUCT_IMPACT_POLICY).nodes.filter(node => node.affectsReferrers).map(node => node.id)
	expect(sources).toEqual([id])
	return { id, base, head, before: doc, after, rulesBefore, rulesAfter: await ruleData() }
}

const definitionOf = (doc: LifecycleElements) => {
	const definition = defineLifecycleModel(compileLifecycle(doc, 'id').config)
	if (!definition.valid) throw new Error(JSON.stringify(definition.diagnostics.slice(0, 3)))
	return definition
}

/** 試作的比較基準：全部可達邊加上 compact 的計畫，在新版本上有幾個案例沒變。 */
function globalCompactImpact(before: LifecycleElements, after: LifecycleElements, alignment: 'exact' | 'project') {
	const analysis = activeLifecycleLimits()
	const old = definitionOf(before)
	const plan = generateTestPlan(old, { coverage: { kind: 'global' }, compact: true, analysis })
	return analyzeTestPlanImpact(old, definitionOf(after), plan, { alignment, analysis })
}

const behaviorOf = (base: DerivedIndex, head: DerivedIndex, id: string) => {
	const result = lifecycleBehavior(base, head, [id])
	expect(result.truncated).toEqual([])
	expect(result.changes).toHaveLength(1)
	return result.changes[0]!
}

describe('slice A with its Rules and the sync-cost changes of the spike (exit condition 3)', () => {
	it('converts the spike files the same way as the fixtures: slice A final gives slice-a-final.json', () => {
		expect(legacyOf(read(join(SLICE_A, '07-final.model.json')), read(join(SLICE_A, '08-lifecycle.resource.json')))).toEqual(readLegacyFixture('slice-a-final'))
	})

	it('slice A final with its 26 Rules: define() is valid, every anchor resolves, every condition event has a condition Rule', async () => {
		const { engine, id, ruleIds } = await setup(readLegacyFixture('slice-a-final'), join(SLICE_A, '08-rules.json'))
		expect(definitionOf(await stored(engine, 'lifecycle', id) as unknown as LifecycleElements).valid).toBe(true)
		expect(ruleIds).toHaveLength(26)
		expect(await anchorProblems(await indexOf(engine))).toEqual([])
		// 對照：沒有 Rule 時，試作的 20 個條件事件各報一筆沒有 condition Rule，所以上面的空結果不是檢查沒有跑。
		const bare = await setup(readLegacyFixture('slice-a-final'))
		const unanchored = (await anchorProblems(await indexOf(bare.engine))).filter(([, code]) => code === 'lifecycle.condition_event_unanchored')
		expect(new Set(unanchored.map(([, , path]) => path)).size).toBe(20)
	})

	it('C2: renaming a state changes only its key; the old and new models compare the same and the 160 cases do not change (D323)', async () => {
		const target = spike('C2-rename-state', 'after')
		const { id, base, head, before, after, rulesBefore, rulesAfter } = await changed(spike('C2-rename-state', 'before'), (doc) => {
			// 改名只改元素的 `key`（和試作改的外殼說明），引用都是 ID，不改寫。
			const copy = structuredClone(doc) as unknown as Json
			let renamed = 0
			for (const machine of Object.values(record(copy.machines))) {
				for (const state of Object.values(record(record(machine).states ?? {}))) {
					if (record(state).key !== 'unknown') continue
					record(state).key = 'outcomePending'
					renamed++
				}
			}
			expect(renamed).toBe(1)
			return lifecycleKeyView(copy as unknown as LifecycleElements) as Json
		}, join(SYNC_COST, 'C2-rename-state', 'before.rules.json'))
		// 改出來的模型就是試作的 C2 after：用 `key` 當名稱編譯，Config 相同（試作另外改的外殼用語不在比較範圍）。
		expect(compileLifecycle(after, 'key').config).toEqual(compileLifecycle(elementsOf(target), 'key').config)
		// 編譯出的 Config 不變：比較結果是「相同」，不用先套用改名。
		expect(compileLifecycle(after, 'id').config).toEqual(compileLifecycle(before, 'id').config)
		expect(behaviorOf(base, head, id)).toMatchObject({ status: 'same', alignment: 'exact' })
		// 錨點存 ID：Rule 一個字都沒改，改名之後照樣全部解析得到。
		expect(rulesAfter).toEqual(rulesBefore)
		expect(rulesBefore).toHaveLength(26)
		expect(await anchorProblems(base)).toEqual([])
		expect(await anchorProblems(head)).toEqual([])
		// 全部可達邊加上 compact：160 個案例都沒變，衍生路徑逐條相同。
		const impact = globalCompactImpact(before, after, 'exact')
		expect(impact).toMatchObject({ status: 'complete', unchanged: 160, notAnalyzed: 0, changed: [] })
		const paths = (doc: LifecycleElements) => deriveLifecyclePaths(compileLifecycle(doc, 'id').config, { coverage: 'global', compact: true })
		expect(paths(after).paths.map(path => path.id)).toEqual(paths(before).paths.map(path => path.id))
		expect(paths(after).paths).toHaveLength(160)
	})

	it('C3: adding an ordering condition compares the same with alignment project, and the 68 cases do not change (D234)', async () => {
		const { id, base, head, before, after } = await changed(spike('C3-add-ordering-condition', 'before'), () => keyViewOf(spike('C3-add-ordering-condition', 'after')))
		// 整份取代沿用既有元素的 ID（D342），新版本只多了元素。
		const oldEvents = Object.keys(before.machines[before.root]!.events)
		expect(Object.keys(after.machines[after.root]!.events)).toEqual(expect.arrayContaining(oldEvents))
		const change = behaviorOf(base, head, id)
		expect(change).toMatchObject({ status: 'same', alignment: 'project' })
		// 新增的是一個 member（`claim`）和它的狀態、事件、轉換；什麼都沒有拿掉或改目標（保守擴充）。
		const elements = change.elements!
		expect(elements.members.added.map(member => member.key)).toEqual(['claim'])
		for (const removed of [elements.machines.removed, elements.members.removed, elements.states.removed, elements.events.removed, elements.transitions.removed, elements.transitions.retargeted]) expect(removed).toEqual([])
		const impact = globalCompactImpact(before, after, 'project')
		expect(impact).toMatchObject({ status: 'complete', unchanged: 68, notAnalyzed: 0, changed: [] })
	})
})
