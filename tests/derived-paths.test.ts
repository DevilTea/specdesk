import { readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { AstBuilder, compile, GherkinClassicTokenMatcher, Parser } from '@cucumber/gherkin'
import { IdGenerator, type GherkinDocument } from '@cucumber/messages'
import { generateTestPlan } from 'bedrock/lifecycle'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { generateUuidV7 } from '../src/domain/uuid-v7'
import type { FileNativePersistence } from '../src/persistence'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { CHECK_LIMITS_DEFAULT, setCheckLimits } from '../src/platform/semantic/check-limits'
import { applySemanticBatch } from '../src/platform/semantic/batch'
import { clearDerivedPathsCache, compareEventPaths, DERIVED_MAX_CASES, DERIVED_PATHS_CLAIM, deriveLifecyclePaths, derivedPathId, derivedPathsCacheSize } from '../src/platform/semantic/derived-paths'
import { readDerivedScenarios, replayLifecycleEvents } from '../src/platform/semantic/derived-scenarios'
import { clearEventPathReplayCache } from '../src/platform/semantic/event-path'
import { derivedScenarios, exportGherkin, GherkinExportError, renderDerivedFeatureFile } from '../src/platform/semantic/gherkin'
import { defineLifecycleModel } from '../src/platform/semantic/lifecycle-check'
import { lifecycleElementIdOfName, type LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { lifecycleKeyView } from '../src/platform/semantic/lifecycle-key-view'
import { lifecycleModelOf, type LifecycleModel } from '../src/platform/semantic/lifecycle-model'
import { lifecyclePathTag } from '../src/platform/semantic/lifecycle-path-tag'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { elementsOf, importCrossModel, keyViewOf, lifecycleIds, withoutIds } from './support/lifecycle-elements'
import { makeStorageProject } from './support/storage-project'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（P1-22，docs/plan/phase-1.md；結束條件 3）：「依事件效果的覆蓋對 slice A 的最終模型產生 52 個案例，加上 `compact` 是 40 個
// （merifold 的預設全部可達邊是 160 個）」；「衍生的 Scenario 能被 `@cucumber/gherkin` 解析，路徑相同時 tag 相同」。其他行為照 RFC：
// - 11 §7.5（D231、D234、D250）：衍生的 Scenario 不儲存，匯出和檢視時計算；預設覆蓋是 merifold 0.2.0 的 effects；一條路徑 e1…en 一個
//   案例，Given 是 e1…e(n-1) 走到的狀態的敘述，When 是 en 的 title，Then 是 en 改變的那些狀態的敘述；不帶 `@spec:id:`，改帶
//   `@spec:lifecycle:<ID>` 和 `@spec:path:<摘要>`（D338、D348：Lifecycle ID 和事件 ID 序列的摘要）；輸出到另一個檔案；數量有上限，超過時截斷並
//   附上診斷。F-04b 之後路徑在 ID 名稱模式編譯的 Config 上算（D337），測試裡的 Lifecycle 用舊格式寫、匯入成元素格式。
// - 11 §2（D250）：衍生的 Scenario 由匯出的參數另外要求；步驟順序 Given* → When+ → Then+。11 §7.2：事件 title、狀態敘述只能一行。
// - 11 §6、D264、D265：衍生路徑是一種依據，標示寫出實際檢查了什麼，不誇大成測試結果。
// - 24 §1：「衍生的 Scenario」工具回傳衍生的 Scenario 和測試路徑，不寫入；在模型上重放一條 `eventPath`。
// 試作的對照：`docs/research/2026-12-02-spikes/spike-lifecycle/slice-a/09-generated/generated.declared.feature`（52 個案例）。
// 經過 HTTP 的匯出在 semantic-gherkin-http.test.ts，MCP 工具在 platform-projects-mcp.test.ts。

const cleanup: string[] = []
// 這個檔案的「超過預算」模型（ring(12)）是照 1,000,000 工作量挑的：整個檔案把 Lifecycle 的工作量上限設回這個數字，預設值另外測（D421）。
beforeEach(() => { setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: 1_000_000 }) })
afterEach(() => { setCheckLimits(undefined) })

afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedPathsCache()
	clearEventPathReplayCache()
})

const FIXTURES = join(import.meta.dirname, 'fixtures', 'lifecycles')
const CROSS_MODEL = join(import.meta.dirname, '..', 'docs', 'research', '2026-12-02-spikes', 'spike-lifecycle', 'cross', 'project-with-change-set.model.json')
const SPIKE_FEATURE = join(import.meta.dirname, '..', 'docs', 'research', '2026-12-02-spikes', 'spike-lifecycle', 'slice-a', '09-generated', 'generated.declared.feature')

type Model = Record<string, unknown>
/** 測試裡可以修改的 Lifecycle 內容（外殼的型別在 `lifecycle.ts` 是唯讀的）。 */
type Data = { subject: { title: string; summary: string }; model: Model; events?: Record<string, { title?: string }>; states?: Record<string, { narrative?: string }> }

/** 舊格式寫的 Lifecycle 換成元素格式，再編譯：衍生路徑和 Gherkin 都在 ID 名稱模式的 Config 上算（D337）。 */
function modelOf(data: Data): LifecycleModel {
	return lifecycleModelOf(elementsOf(data as never))!
}
const pathsOf = (model: LifecycleModel, options?: Parameters<typeof deriveLifecyclePaths>[1]) => deriveLifecyclePaths(model.compiled.config, options)
const render = (lifecycleId: string, model: LifecycleModel, paths: ReturnType<typeof deriveLifecyclePaths>, language: string) => renderDerivedFeatureFile(lifecycleId, model, paths, language)
/** 一條路徑的 `@spec:path:`（D348）。 */
const tagOf = (lifecycleId: string, events: readonly string[]) => `@spec:path:${lifecyclePathTag(lifecycleId, events.map(name => lifecycleElementIdOfName(name) ?? name))}`

const sliceA = (): Data => structuredClone((JSON.parse(readFileSync(join(FIXTURES, 'slice-a-final.json'), 'utf8')) as { data: Data }).data)

/** 門：closed —open→ opened —close→ closed；closed —knock→ closed（自我迴圈）。 */
function door(): Data {
	return {
		subject: { title: '門', summary: '開、關、敲門' },
		model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened', knock: 'closed' } }, opened: { on: { close: 'closed' } } } },
		events: { open: { title: '開門' }, close: { title: '關門' }, knock: { title: '敲門' } },
		states: { closed: { narrative: '門是關的' }, opened: { narrative: '門是開的' } },
	}
}

/**
 * 兩層巢狀的合成（D256）：`top` 是切換；`outer` 是合成 mid，裡面的 `inner` 是門閂。`ping` 送到 `top` 的自我迴圈；`poke` 送到 `outer`，
 * 再送到 `inner` 的自我迴圈（收到事件的直接 member 是合成，Then 要列它底下的葉子）。
 */
function nested(): Data {
	return {
		subject: { title: '巢狀', summary: '兩層' },
		model: {
			kind: 'composition',
			id: 'nested',
			defs: {
				toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on', ping: 'off' } }, on: { on: { flip: 'off' } } } },
				gate: { kind: 'fsm', id: 'gate', initial: 'shut', states: { shut: { on: { knock: 'open', poke: 'shut' } }, open: { on: { knock: 'shut' } } } },
				mid: { kind: 'composition', id: 'mid', members: { inner: 'gate' }, events: { knock: [{ member: 'inner', event: 'knock' }], poke: [{ member: 'inner', event: 'poke' }] } },
			},
			members: { top: 'toggle', outer: 'mid' },
			events: { switch: [{ member: 'top', event: 'flip' }], knock: [{ member: 'outer', event: 'knock' }], ping: [{ member: 'top', event: 'ping' }], poke: [{ member: 'outer', event: 'poke' }] },
		},
	}
}

/** 超過 `defineLifecycle()` 預算的合成（和 lifecycles.test.ts 的 ring 相同：12 個耦合的切換）。 */
function ring(size: number): Data {
	const members: Record<string, string> = {}
	const events: Record<string, unknown> = {}
	for (let index = 0; index < size; index++) members[`m${index}`] = 'toggle'
	for (let index = 0; index < size; index++) events[`e${index}`] = [{ member: `m${index}`, event: 'flip' }, { member: `m${(index + 1) % size}`, event: 'flip' }]
	return { subject: { title: '環', summary: '耦合的切換' }, model: { kind: 'composition', id: 'ring', defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } }, members, events } }
}

/** 試作的 52 個案例的事件序列：Given 之後的 And 和 When 是事件的用語（試作的寫法），換回事件名稱。 */
function spikePaths(data: Data): readonly string[] {
	const byTitle = new Map(Object.entries(data.events ?? {}).map(([event, entry]) => [entry.title, event]))
	const paths: string[][] = []
	let current: string[] | undefined
	for (const line of readFileSync(SPIKE_FEATURE, 'utf8').split('\n').map(text => text.trim())) {
		if (line.startsWith('Scenario:')) {
			current = []
			paths.push(current)
			continue
		}
		const step = /^(And|When) (.*)$/u.exec(line)
		if (!current || !step) continue
		if (current.at(-1) === '\0') continue
		const event = byTitle.get(step[2]!)
		if (event) current.push(event)
		if (step[1] === 'When') current.push('\0')
	}
	return paths.map(path => path.filter(event => event !== '\0').join('.'))
}

function parse(content: string): Readonly<{ document: GherkinDocument; pickles: ReturnType<typeof compile> }> {
	const document = new Parser(new AstBuilder(IdGenerator.incrementing()), new GherkinClassicTokenMatcher()).parse(content)
	return { document, pickles: compile(document, 'derived.feature', IdGenerator.incrementing()) }
}

async function refusal(promise: Promise<unknown>): Promise<GherkinExportError> {
	try {
		await promise
	}
	catch (error) {
		if (error instanceof GherkinExportError) return error
		throw error
	}
	throw new Error('expected a GherkinExportError')
}

async function openEngine(): Promise<Readonly<{ engine: FileNativePersistence; root: string }>> {
	const project = await makeStorageProject(cleanup)
	return { engine: project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS }), root: join(project.repo, '.specdesk') }
}

describe('deriving test paths from a Lifecycle model (11 §7.5)', () => {
	it('derives the 52 effects-coverage cases of the slice A final model, the same event paths as the spike, and 40 with compact (acceptance)', () => {
		const data = sliceA()
		const effects = deriveLifecyclePaths(data.model)
		expect(effects).toMatchObject({ status: 'complete', coverage: 'effects', compact: false, findings: [], claim: DERIVED_PATHS_CLAIM })
		expect(effects.paths).toHaveLength(52)
		const spike = spikePaths(data)
		expect(spike).toHaveLength(52)
		expect(new Set(effects.paths.map(path => path.id))).toEqual(new Set(spike))

		const compact = deriveLifecyclePaths(data.model, { compact: true })
		expect(compact).toMatchObject({ status: 'complete', compact: true })
		expect(compact.paths).toHaveLength(40)
		// compact 只拿掉是另一個保留案例嚴格前綴的案例（merifold 的定義）。
		const kept = new Set(compact.paths.map(path => path.id))
		for (const path of effects.paths) {
			if (kept.has(path.id)) continue
			expect(compact.paths.some(other => other.events.length > path.events.length && path.events.every((event, index) => other.events[index] === event)), path.id).toBe(true)
		}
		// merifold 預設的全部可達邊（11 §7.5 的比較基準）：compact 之後 160 個；沒有 compact 時 188 個減掉沒有事件的初始案例。
		expect(deriveLifecyclePaths(data.model, { coverage: 'global', compact: true }).paths).toHaveLength(160)
		expect(deriveLifecyclePaths(data.model, { coverage: 'global' }).paths).toHaveLength(187)
		// 11 §7.5：依事件效果的覆蓋涵蓋每個可達的公開事件。
		expect(effects.visited.events).toEqual(Object.keys(data.model.events as object).sort())
	})

	it('maps each path to the states before the last event, the event and the states it changes; a self-loop lists the receiving members (11 §7.5)', () => {
		const effects = deriveLifecyclePaths(sliceA().model)
		const initial = ['approval=unsatisfied', 'claim=clear', 'lifecycle=open', 'merge=idle', 'review=draft', 'sync=inSync']
		expect(effects.paths.find(path => path.id === 'markReviewable')).toEqual({
			id: 'markReviewable',
			events: ['markReviewable'],
			given: initial,
			then: ['review=reviewable'],
			steps: [{ event: 'markReviewable', source: initial, target: initial.map(key => key === 'review=draft' ? 'review=reviewable' : key) }],
		})
		const approval = effects.paths.find(path => path.id === 'markReviewable.approvalsSatisfied.approvalWithdrawn')!
		expect(approval.given).toEqual(initial.map(key => key === 'review=draft' ? 'review=reviewable' : key === 'approval=unsatisfied' ? 'approval=satisfied' : key))
		expect(approval.then).toEqual(['approval=unsatisfied'])
		// `write` 在初始狀態不改變任何狀態：Then 改列收到它的 member（lifecycle、approval、merge）的狀態。
		expect(effects.paths.find(path => path.id === 'write')).toMatchObject({ given: initial, then: ['approval=unsatisfied', 'lifecycle=open', 'merge=idle'] })
		// 每條路徑的 Then 都不是空的（11 §2 的步驟順序要至少一個 Then）。
		for (const path of effects.paths) expect(path.then.length, path.id).toBeGreaterThan(0)
	})

	it('names a path by its event sequence: the same path always gets the same id, and every case has its own (11 §7.5)', () => {
		const first = deriveLifecyclePaths(sliceA().model)
		clearDerivedPathsCache()
		const again = deriveLifecyclePaths(sliceA().model)
		expect(again).not.toBe(first)
		expect(again.paths.map(path => path.id)).toEqual(first.paths.map(path => path.id))
		expect(new Set(first.paths.map(path => path.id)).size).toBe(first.paths.length)
		expect(derivedPathId(['markReviewable', 'approvalsSatisfied'])).toBe('markReviewable.approvalsSatisfied')
		// 同一條路徑在其他覆蓋方式、compact、截斷之下，id 和事件序列一一對應（不是依位置編號）。
		const byId = new Map(first.paths.map(path => [path.id, path.events]))
		const variants = [{ compact: true }, { coverage: 'global' as const }, { coverage: 'global' as const, compact: true }, { maxCases: 7 }]
		let shared = 0
		for (const options of variants) {
			for (const path of deriveLifecyclePaths(sliceA().model, options).paths) {
				if (!byId.has(path.id)) continue
				shared++
				expect(path.events, JSON.stringify(options)).toEqual(byId.get(path.id))
			}
		}
		expect(shared).toBeGreaterThan(52)
		// 和模型無關的修改（加一個事件）不改既有路徑的 id 和事件。
		const before = new Map(deriveLifecyclePaths(door().model).paths.map(path => [path.id, path]))
		const edited = door()
		;(edited.model.states as Record<string, { on: Record<string, string> }>).opened!.on.slam = 'closed'
		const after = new Map(deriveLifecyclePaths(edited.model).paths.map(path => [path.id, path]))
		expect(after.size).toBe(before.size + 1)
		for (const [id, path] of before) expect(after.get(id), id).toMatchObject({ events: path.events, given: path.given, then: path.then })
		// 排序：最後一個事件、再整條路徑。
		expect([...first.paths].sort((left, right) => compareEventPaths(left.events, right.events))).toEqual(first.paths)
		expect(compareEventPaths(['b', 'a'], ['a'])).toBeGreaterThan(0)
		expect(compareEventPaths(['a'], ['b', 'a'])).toBeLessThan(0)
	})

	it('derives from a single FSM and from a nested composition with member-path state keys (D256)', () => {
		const fsm = deriveLifecyclePaths(door().model)
		expect(fsm.paths.map(path => [path.id, path.given, path.then])).toEqual([
			['open.close', ['opened'], ['closed']],
			['knock', ['closed'], ['closed']],
			['open', ['closed'], ['opened']],
		])
		const composition = deriveLifecyclePaths(nested().model)
		expect(composition.paths.find(path => path.id === 'knock')).toMatchObject({ given: ['outer.inner=shut', 'top=off'], then: ['outer.inner=open'] })
		// `ping` 是 `top` 的自我迴圈：Then 是收到它的 member 的狀態。
		expect(composition.paths.find(path => path.id === 'ping')).toMatchObject({ then: ['top=off'] })
		// `poke` 送到合成 `outer`（再到 `inner` 的自我迴圈）：Then 是 `outer` 底下的葉子，不含沒收到事件的 `top`。
		expect(composition.paths.find(path => path.id === 'poke')).toMatchObject({ given: ['outer.inner=shut', 'top=off'], then: ['outer.inner=shut'] })
		expect(composition.visited.states).toEqual(['outer.inner=open', 'outer.inner=shut', 'top=off', 'top=on'])
	})

	it('truncates at the case limit or the check budget and says so; derives nothing when define() did not finish (11 §7.2, §7.5)', () => {
		const model = sliceA().model
		const byCases = deriveLifecyclePaths(model, { maxCases: 10 })
		expect(byCases).toMatchObject({ status: 'truncated', reason: 'cases', findings: [{ level: 'advisory', code: 'derived.truncated', path: '/model' }] })
		expect(byCases.paths).toHaveLength(10)
		expect(byCases.findings[0]!.message).toContain('more than 10 derived cases')
		// 剛好在上限時是完整的。
		expect(deriveLifecyclePaths(model, { maxCases: 52 })).toMatchObject({ status: 'complete', findings: [] })
		// global：merifold 的上限也算沒有事件的初始案例，這裡多要一個，列出的剛好是上限；187 個時剛好完整。
		const global = deriveLifecyclePaths(model, { coverage: 'global', maxCases: 10 })
		expect(global).toMatchObject({ status: 'truncated', reason: 'cases' })
		expect(global.paths).toHaveLength(10)
		expect(global.findings[0]!.message).toBe('The global coverage needs more than 10 derived cases, so only 10 are listed (11 §7.5).')
		expect(deriveLifecyclePaths(model, { coverage: 'global', maxCases: 187 })).toMatchObject({ status: 'complete' })
		// compact：上限算的是 compact 之前的候選案例，訊息照實寫出來（完整的 compact 結果是 40 個，上限 40 時沒有算完）。
		const compact = deriveLifecyclePaths(model, { compact: true, maxCases: 40 })
		expect(compact).toMatchObject({ status: 'truncated', reason: 'cases' })
		expect(compact.paths.length).toBeLessThan(40)
		expect(compact.findings[0]!.message).toBe(`The case limit of 40 applies before compaction: the effects coverage needs more than 40 candidate cases, so derivation stopped there and ${compact.paths.length} remain after compaction; the full compacted set was not computed (11 §7.5).`)
		expect(deriveLifecyclePaths(model, { compact: true, maxCases: 52 })).toMatchObject({ status: 'complete' })
		expect(deriveLifecyclePaths(model, { compact: true, maxCases: 52 }).paths).toHaveLength(40)
		const byWork = deriveLifecyclePaths(model, { limits: { maxWork: 5_000 } })
		expect(byWork).toMatchObject({ status: 'truncated', reason: 'budget', findings: [{ code: 'derived.truncated' }] })
		expect(byWork.paths.length).toBeGreaterThan(0)
		expect(byWork.paths.length).toBeLessThan(52)
		expect(byWork.findings[0]!.message).toMatch(/^Deriving test paths did not finish within the check budget \(work\)/u)

		const huge = ring(12).model
		expect(defineLifecycleModel(huge).valid).toBe(false)
		expect(deriveLifecyclePaths(huge)).toMatchObject({ status: 'unavailable', reason: 'budget', paths: [], findings: [{ code: 'derived.unavailable' }] })
		expect(deriveLifecyclePaths({ kind: 'fsm', id: 'x', initial: 'a', states: { a: { on: { go: 'nowhere' } } } })).toMatchObject({ status: 'unavailable', reason: 'invalid' })
	})

	it('fits the effects coverage of the largest spike model with margin; global, for comparison only, may truncate (11 §7.5)', () => {
		const cross = JSON.parse(readFileSync(CROSS_MODEL, 'utf8')) as Model
		expect(deriveLifecyclePaths(cross)).toMatchObject({ status: 'complete' })
		expect(deriveLifecyclePaths(cross).paths).toHaveLength(217)
		expect(deriveLifecyclePaths(cross, { compact: true }).paths).toHaveLength(180)
		expect(DERIVED_MAX_CASES).toBeGreaterThanOrEqual(4 * 217)
		// 全部可達邊是 1193 個，超過上限：列出剛好上限的數量並標明截斷。
		const global = deriveLifecyclePaths(cross, { coverage: 'global' })
		expect(global).toMatchObject({ status: 'truncated', reason: 'cases' })
		expect(global.paths).toHaveLength(DERIVED_MAX_CASES)
		expect(deriveLifecyclePaths(cross, { coverage: 'global', maxCases: 1193 })).toMatchObject({ status: 'complete' })
	})

	it('caches by model digest and options, sharing one state-key array per state and bounding the cached steps (11 §7.2)', { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
		const model = sliceA().model
		const first = deriveLifecyclePaths(model)
		expect(deriveLifecyclePaths(structuredClone(model))).toBe(first)
		expect(deriveLifecyclePaths(model, { compact: true })).not.toBe(first)
		// 同一個狀態共用同一個陣列：初始狀態出現在每條路徑的第一步。
		const initial = first.paths[0]!.steps[0]!.source
		for (const path of first.paths) expect(path.steps[0]!.source).toBe(initial)
		expect(first.paths.find(path => path.id === 'write')!.given).toBe(initial)
		expect(Object.isFrozen(initial)).toBe(true)
		// 快取記下的步驟數有上限：塞進很多份之後合計不超過上限，最舊的先丟。
		clearDerivedPathsCache()
		const cross = JSON.parse(readFileSync(CROSS_MODEL, 'utf8')) as Model
		const big = deriveLifecyclePaths(cross, { coverage: 'global' })
		const bigSteps = big.paths.reduce((sum, path) => sum + path.steps.length, 0)
		expect(derivedPathsCacheSize()).toEqual({ entries: 1, steps: bigSteps })
		for (let maxCases = 900; maxCases < 1000; maxCases += 6) deriveLifecyclePaths(cross, { coverage: 'global', maxCases })
		expect(derivedPathsCacheSize().steps).toBeLessThanOrEqual(100_000)
		expect(derivedPathsCacheSize().entries).toBeLessThan(18)
		// 最舊的那份已經被丟掉：再要一次是新算的。
		expect(deriveLifecyclePaths(cross, { coverage: 'global' })).not.toBe(big)
	})

	it('uses merifold effects coverage itself: the paths are exactly the merifold plan cases (D234)', () => {
		const model = sliceA().model
		const plan = generateTestPlan(defineLifecycleModel(model) as Parameters<typeof generateTestPlan>[0], { coverage: { kind: 'effects' } })
		expect(deriveLifecyclePaths(model).paths.map(path => path.id).sort()).toEqual(plan.scopes[0]!.cases.map(item => item.events.join('.')).sort())
	})
})

describe('derived Scenarios in Gherkin (11 §7.5)', () => {
	it('writes Given, When and Then from the envelope texts with the two derived tags only; the file parses with @cucumber/gherkin (acceptance)', () => {
		const data = sliceA()
		const model = modelOf(data)
		const compiled = model.compiled.data
		const lifecycleId = '0193b2c4-1111-7000-8000-000000000001'
		const paths = pathsOf(model)
		for (const language of ['en', 'zh-TW', 'fr']) {
			const { content, ambiguous, missing } = render(lifecycleId, model, paths, language)
			expect(ambiguous, language).toEqual([])
			expect(missing).toEqual({ events: [], states: [] })
			const { document, pickles } = parse(content)
			expect(document.feature?.name).toBe(data.subject.title)
			const scenarios = document.feature!.children.map(child => child.scenario!)
			expect(scenarios).toHaveLength(52)
			expect(pickles).toHaveLength(52)
			for (const [index, scenario] of scenarios.entries()) {
				const path = paths.paths[index]!
				expect(scenario.tags.map(tag => tag.name)).toEqual([`@spec:lifecycle:${lifecycleId}`, tagOf(lifecycleId, path.events)])
				expect(scenario.steps.map(step => step.text)).toEqual([
					...path.given.map(key => compiled.states![key]!.narrative),
					compiled.events![path.events.at(-1)!]!.title,
					...path.then.map(key => compiled.states![key]!.narrative),
				])
				// Given* → When → Then+（And 接在同一種之後）。
				expect(scenario.steps.map(step => step.keywordType)).toEqual([
					'Context',
					...path.given.slice(1).map(() => 'Conjunction'),
					'Action',
					'Outcome',
					...path.then.slice(1).map(() => 'Conjunction'),
				])
			}
			expect(content).not.toContain('@spec:id:')
		}
		// 同一個事件有好幾個案例時，title 加上 (k/n)。
		const titles = parse(render(lifecycleId, model, paths, 'en').content).document.feature!.children.map(child => child.scenario!.name)
		expect(titles).toContain(`${data.events!.changeTargetClean!.title} (1/4)`)
		expect(titles).toContain(data.events!.abandon!.title)
	})

	it('produces the same tags for the same path, whatever else changes in the model, and keeps them when keys are renamed (11 §7.5, D338)', () => {
		const lifecycleId = '0193b2c4-1111-7000-8000-000000000001'
		const tagsOfModel = (model: LifecycleModel) => new Map(parse(render(lifecycleId, model, pathsOf(model), 'en').content).document.feature!.children.map(child => [child.scenario!.tags[1]!.name, child.scenario!.tags.map(tag => tag.name)]))
		const tagsOf = (data: Data) => new Map(parse(render(lifecycleId, modelOf(data), pathsOf(modelOf(data)), 'en').content).document.feature!.children.map(child => [child.scenario!.tags[1]!.name, child.scenario!.tags.map(tag => tag.name)]))
		const before = tagsOf(door())
		const changed = door()
		;(changed.model.states as Record<string, { on: Record<string, string> }>).opened!.on.slam = 'closed'
		changed.events!.slam = { title: '甩門' }
		const after = tagsOf(changed)
		expect(after.size).toBe(before.size + 1)
		for (const [path, tags] of before) expect(after.get(path)).toEqual(tags)
		// 改每個元素的 key：路徑和 tag 都不變（D337、D338）。
		const renamed = structuredClone(elementsOf(door() as never)) as unknown as { machines: Record<string, Record<string, unknown> & { states: Record<string, { key: string }>; events: Record<string, { key: string }> }> }
		for (const machine of Object.values(renamed.machines)) {
			machine.key = `${machine.key as string}Renamed`
			for (const state of Object.values(machine.states)) state.key = `${state.key}Renamed`
			for (const event of Object.values(machine.events)) event.key = `${event.key}Renamed`
		}
		expect([...tagsOfModel(lifecycleModelOf(renamed)!).keys()]).toEqual([...before.keys()])
	})

	it('falls back to the identifier when the envelope has no text, and reports it (11 §7.4)', () => {
		const data = door()
		delete data.states!.opened
		delete data.events!.knock
		const model = modelOf(data)
		const { content, missing } = render('0193b2c4-1111-7000-8000-000000000001', model, pathsOf(model), 'en')
		expect(missing).toEqual({ events: ['knock'], states: ['opened'] })
		expect(content).toContain('  Scenario: knock\n    Given 門是關的\n    When knock\n    Then 門是關的\n')
		expect(content).toContain('    Then opened\n')
		expect(parse(content).pickles).toHaveLength(3)
	})

	it('marks a truncated file with a comment that the parser ignores (11 §7.5)', () => {
		const data = sliceA()
		const model = modelOf(data)
		const { content } = render('0193b2c4-1111-7000-8000-000000000001', model, pathsOf(model, { maxCases: 3 }), 'zh-TW')
		expect(content).toMatch(/^# language: zh-TW\n功能: 變更集\n {2}# Truncated: only 3 derived case\(s\) are listed;/u)
		expect(parse(content).pickles).toHaveLength(3)
	})

	it('refuses steps that would read back as another keyword (the P1-06 guard, applied to derived steps)', () => {
		const data = door()
		// `ht` 的 When 是 `Lè `，`Lè sa a ` 是 Then：以 `sa a ` 開頭的事件 title 寫出來會被讀成 Then。
		data.events!.open = { title: 'sa a louvri pòt la' }
		const model = modelOf(data)
		const ids = lifecycleIds(model.doc)
		const root = `/machines/${model.doc.root}`
		const { ambiguous } = render('0193b2c4-1111-7000-8000-000000000001', model, pathsOf(model), 'ht')
		// 位置是那個公開事件的 title，寫成 key 檢視的名稱位置（D353）。
		expect(ambiguous.map(item => [item.code, item.path])).toEqual([['gherkin.ambiguous_step', '/machines/door/events/open/title']])
		expect(ambiguous[0]!.message).toContain('at /machines/door/events/open/title')
		expect(ambiguous[0]!.message).toContain('Lifecycle 0193b2c4-1111-7000-8000-000000000001 (semantic/lifecycles/0193b2c4-1111-7000-8000-000000000001.json)')
		// 每個來源只有一筆：slice A 的 changeTargetClean 有 4 個案例，title 只回報一次。
		const slice = sliceA()
		slice.events!.changeTargetClean = { title: 'sa a chanje sib la' }
		const sliceModel = modelOf(slice)
		expect(render('0193b2c4-1111-7000-8000-000000000001', sliceModel, pathsOf(sliceModel), 'ht').ambiguous.map(item => item.path)).toEqual([`/machines/${sliceModel.doc.machines[sliceModel.doc.root]!.key}/events/changeTargetClean/title`])
		// 每一步文字的來源：Given、Then 是狀態敘述，When 是事件 title（目前只有 ht 的 When 會被讀成別的關鍵字，所以狀態敘述用來源對照驗證）。
		const plain = modelOf(door())
		const open = derivedScenarios('0193b2c4-1111-7000-8000-000000000001', plain, pathsOf(plain)).scenarios.find(item => item.title === '開門')!
		expect(open.sources).toEqual([`${root}/states/${ids.state('closed').state}/narrative`, `${root}/events/${ids.event('open')}/title`, `${root}/states/${ids.state('opened').state}/narrative`])
		expect(render('0193b2c4-1111-7000-8000-000000000001', model, pathsOf(model), 'en').ambiguous).toEqual([])
	})
})

describe('exporting derived Scenarios with the Gherkin export (11 §2, §7.5)', () => {
	/** 一份 Lifecycle（門）、一個 Feature（一條錨定在 open 的 Rule、一條錨定後刪掉的 Rule），和一個 Scenario。 */
	async function spec(engine: FileNativePersistence, data: Data = door(), anchored = 'open') {
		const created = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: keyViewOf(data as never) },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:other', data: keyViewOf({ ...door(), subject: { title: '另一扇門', summary: 'S' } } as never) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: 'S' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '關著的門可以開', anchors: [{ lifecycleId: 'tmp:l', event: anchored, kind: 'invariant' }] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:gone', data: { parent: 'tmp:f', statement: '之後刪掉', anchors: [{ lifecycleId: 'tmp:other', event: 'open', kind: 'invariant' }] } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '開門', when: [{ text: [{ text: '開門' }] }], then: [{ text: [{ text: '門是開的' }] }], demonstrates: ['tmp:r'] } },
		] })
		const featureId = created.aliases['tmp:f']!
		const goneId = created.aliases['tmp:gone']!
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: goneId }], expectedRevisions: { [goneId]: (await engine.collection('rule').read(goneId))!.revision } })
		return { lifecycleId: created.aliases['tmp:l']!, otherId: created.aliases['tmp:other']!, featureId, ruleId: created.aliases['tmp:r']!, scenarioId: created.aliases['tmp:s']! }
	}

	it('adds one derived file per Lifecycle the scope anchors, after the hand-written file, only when asked (acceptance)', async () => {
		const { engine } = await openEngine()
		const { lifecycleId, featureId } = await spec(engine)
		const plain = await exportGherkin(engine, { id: featureId })
		expect(plain.files.map(file => file.name)).toEqual([`${featureId}.feature`])
		const both = await exportGherkin(engine, { id: featureId, derived: 'true' })
		expect(both.files.map(file => file.name)).toEqual([`${featureId}.feature`, `${lifecycleId}.derived.feature`])
		expect(both.files[0]).toEqual(plain.files[0])
		expect(both.files[1]!.derived).toEqual({ lifecycleId, digest: expect.stringMatching(/^sha256:/u), coverage: 'effects', compact: false, status: 'complete', cases: 3 })
		expect(both.diagnostics).toEqual([])
		const document = parse(both.files[1]!.content).document
		expect(document.feature?.name).toBe('門')
		const stored = (await engine.collection('lifecycle').read(lifecycleId))!.data as unknown as LifecycleElements
		const event = (key: string) => lifecycleIds(stored).event(key)
		// 案例的順序依編譯名稱排（D337），這裡只比集合。
		expect(document.feature!.children.map(child => child.scenario!.tags.map(tag => tag.name)).sort()).toEqual([[event('open'), event('close')], [event('knock')], [event('open')]].map(path => [`@spec:lifecycle:${lifecycleId}`, `@spec:path:${lifecyclePathTag(lifecycleId, path)}`]).sort())
		// 手寫 Scenario 的檔案維持兩種 tag（11 §7.5）。
		expect(both.files[0]!.content).toContain('@spec:id:')
		expect(both.files[0]!.content).not.toContain('@spec:lifecycle:')
		// 覆蓋方式和 compact。
		const compact = await exportGherkin(engine, { id: featureId, derived: true, compact: 'true' })
		expect(compact.files[1]!.derived).toMatchObject({ compact: true, cases: 2 })
		expect((await exportGherkin(engine, { id: featureId, derived: true, coverage: 'global' })).files[1]!.derived).toMatchObject({ coverage: 'global' })
		// 11 §7.5：不儲存。匯出前後 Workspace 裡沒有新的檔案。
		expect(await engine.collection('scenario').ids()).toHaveLength(1)
	})

	it('refuses derived options it does not know, and coverage or compact without derived (gherkin.invalid_option)', async () => {
		const { engine } = await openEngine()
		const { featureId } = await spec(engine)
		for (const input of [{ derived: 'yes' }, { derived: true, coverage: 'edges' }, { derived: true, compact: 'nope' }, { coverage: 'effects' }, { compact: true }, { derived: 'false', compact: 'false' }, { derived: ['true', 'true'] }]) {
			const error = await refusal(exportGherkin(engine, { id: featureId, ...input }))
			expect(error.code, JSON.stringify(input)).toBe('gherkin.invalid_option')
		}
		expect((await exportGherkin(engine, { id: featureId, derived: 'false' })).files).toHaveLength(1)
	})

	it('finds the Lifecycles of the scope through anchors, decision table conditions and the exported Scenarios\' eventPath, skipping deleted Rules (18 §2.1 expansion)', async () => {
		const { engine } = await openEngine()
		const { lifecycleId, otherId, featureId, ruleId, scenarioId } = await spec(engine)
		// 刪掉的 Rule 錨定的另一份 Lifecycle 不在範圍內。
		expect((await exportGherkin(engine, { id: featureId, derived: true })).files.map(file => file.derived?.lifecycleId)).toEqual([undefined, lifecycleId])
		// Scenario 的 eventPath。
		const scenario = (await engine.collection('scenario').read(scenarioId))!
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: scenarioId, data: { title: '開門', when: [{ text: [{ text: '開門' }] }], then: [{ text: [{ text: '門是開的' }] }], demonstrates: [ruleId], eventPath: { lifecycleId: otherId, events: ['open'] } } }], expectedRevisions: { [scenarioId]: scenario.revision } })
		expect((await exportGherkin(engine, { id: featureId, derived: true })).files.map(file => file.derived?.lifecycleId)).toEqual([undefined, ...[lifecycleId, otherId].sort()])
		// 決策表的條件（另一個 Feature 的 Rule；D336 之前是 Contract 的 Clause）。
		const third = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:third', data: keyViewOf(door() as never) },
			{ op: 'create', kind: 'feature', alias: 'tmp:c', data: { title: 'CLI', summary: 'S' } },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:c', statement: '門關著才能鎖', constrains: [featureId], decisionTable: { key: 'lockable', inputs: [{ lifecycleId: 'tmp:third' }], outputs: [{ key: 'lockable', type: { type: 'enum', values: ['yes', 'no'] } }], hitPolicy: 'unique', rules: [{ key: 'closed', when: { door: 'closed' }, then: { lockable: 'yes' } }, { key: 'opened', when: { door: 'opened' }, then: { lockable: 'no' } }] } } },
		] })
		const policy = await exportGherkin(engine, { id: third.aliases['tmp:c']!, derived: true })
		expect(policy.files.map(file => file.derived?.lifecycleId)).toEqual([undefined, third.aliases['tmp:third']])
		// 只看這次匯出的手寫 Scenario（D285）：範圍外的 Scenario、已刪除的 Scenario 的 eventPath 不算。
		const fourthId = third.aliases['tmp:third']!
		const outside = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:elsewhere', data: { title: '別的', summary: 'S' } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:out', data: { title: '範圍外', when: [{ text: [{ text: '開門' }] }], then: [{ text: [{ text: '門是開的' }] }], demonstrates: ['tmp:elsewhere'], eventPath: { lifecycleId: fourthId, events: ['open'] } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:gone', data: { title: '刪掉的', when: [{ text: [{ text: '開門' }] }], then: [{ text: [{ text: '門是開的' }] }], demonstrates: [ruleId], eventPath: { lifecycleId: fourthId, events: ['open'] } } },
		] })
		const goneId = outside.aliases['tmp:gone']!
		const gone = (await engine.collection('scenario').read(goneId))!
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: goneId }], expectedRevisions: { [goneId]: gone.revision } })
		expect((await exportGherkin(engine, { id: featureId, derived: true })).files.map(file => file.derived?.lifecycleId)).toEqual([undefined, ...[lifecycleId, otherId].sort()])
	})

	it('leaves out missing and deleted Lifecycles with a diagnostic, and refuses a Lifecycle changed into an invalid one outside specdesk (D110, D252)', async () => {
		const { engine, root } = await openEngine()
		const { lifecycleId, featureId } = await spec(engine)
		const stored = (await engine.collection('lifecycle').read(lifecycleId))!
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: lifecycleId }], expectedRevisions: { [lifecycleId]: stored.revision } })
		const deleted = await exportGherkin(engine, { id: featureId, derived: true })
		expect(deleted.files).toHaveLength(1)
		expect(deleted.diagnostics).toEqual([{ code: 'gherkin.derived_skipped', path: `semantic/lifecycles/${lifecycleId}.json`, message: expect.stringContaining('deleted') }])

		const file = join(root, 'semantic', 'lifecycles', `${lifecycleId}.json`)
		await rm(file)
		const missing = await exportGherkin(engine, { id: featureId, derived: true })
		expect(missing.diagnostics).toEqual([{ code: 'gherkin.derived_skipped', path: `semantic/lifecycles/${lifecycleId}.json`, message: expect.stringContaining('does not exist') }])

		// 繞過服務寫成不合法的內容：整個匯出拒絕，不產生少了 Scenario 的檔案。
		const broken = structuredClone(elementsOf(door() as never)) as unknown as { root: string; machines: Record<string, { initial: string }> }
		broken.machines[broken.root]!.initial = '0193b2c4-1111-7000-8000-00000000dead'
		await writeFile(file, resourceJsonBytes({ id: lifecycleId, ...broken }))
		const error = await refusal(exportGherkin(engine, { id: featureId, derived: true }))
		expect(error.code).toBe('gherkin.invalid_source')
		expect(error.diagnostics[0]).toMatchObject({ code: 'lifecycle.unknown_state' })
		// 舊格式（Config 加外殼）的檔案也一樣（F-00 設計提案 §8：新程式當成讀不懂的內容）。
		await writeFile(file, resourceJsonBytes({ id: lifecycleId, ...door() }))
		expect((await refusal(exportGherkin(engine, { id: featureId, derived: true }))).code).toBe('gherkin.invalid_source')
		// 讀不懂的檔案只略過。
		await writeFile(file, '{ not json')
		expect((await exportGherkin(engine, { id: featureId, derived: true })).diagnostics).toEqual([expect.objectContaining({ code: 'gherkin.unreadable_source', path: `semantic/lifecycles/${lifecycleId}.json` })])
	})

	it('writes no file when define() did not finish, and a truncated note when the cases are cut (11 §7.2, §7.5)', async () => {
		const { engine } = await openEngine()
		const { lifecycleId, featureId } = await spec(engine, ring(12), 'e0')
		const unavailable = await exportGherkin(engine, { id: featureId, derived: true })
		expect(unavailable.files).toHaveLength(1)
		expect(unavailable.diagnostics).toEqual([{ code: 'gherkin.derived_unavailable', path: `semantic/lifecycles/${lifecycleId}.json`, message: expect.stringContaining('check budget') }])
	})

	it('refuses the export when a derived step would read back as another keyword', async () => {
		const { engine } = await openEngine()
		const data = door()
		data.events!.open = { title: 'sa a louvri pòt la' }
		const { featureId, lifecycleId } = await spec(engine, data)
		const error = await refusal(exportGherkin(engine, { id: featureId, derived: true, language: 'ht' }))
		expect(error.code).toBe('gherkin.ambiguous_step')
		const stored = (await engine.collection('lifecycle').read(lifecycleId))!.data as unknown as LifecycleElements
		expect(error.diagnostics.map(item => item.path)).toEqual([`/machines/${stored.machines[stored.root]!.key}/events/open/title`])
		expect((await exportGherkin(engine, { id: featureId, derived: true, language: 'en' })).files).toHaveLength(2)
	})
})

describe('the derived-Scenarios read and event replay (24 §1)', () => {
	it('returns the derived Scenarios, test paths, file and claim of one Lifecycle, without writing anything', async () => {
		const { engine } = await openEngine()
		const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: keyViewOf(sliceA() as never) }] })
		const lifecycleId = created.aliases['tmp:l']!
		const view = await readDerivedScenarios(engine, { lifecycleId })
		expect(view).toMatchObject({ lifecycle: { id: lifecycleId, title: '變更集', deleted: false, digest: expect.stringMatching(/^sha256:/u) }, language: 'en', coverage: 'effects', compact: false, status: 'complete', claim: DERIVED_PATHS_CLAIM, cases: 52, diagnostics: [] })
		const sliceDoc = (await engine.collection('lifecycle').read(lifecycleId))!.data as unknown as LifecycleElements
		const write = lifecycleIds(sliceDoc).event('write')
		const single = view.scenarios.find(scenario => scenario.events.length === 1 && scenario.events[0]!.id === write)!
		// 路徑的識別是 Lifecycle ID 和事件 ID 序列的摘要（D338、D348）；事件輸出 `{ id, key }`，狀態輸出顯示用的路徑字串。
		expect(single).toMatchObject({ id: lifecyclePathTag(lifecycleId, [write]), tags: [`@spec:lifecycle:${lifecycleId}`, `@spec:path:${lifecyclePathTag(lifecycleId, [write])}`], title: expect.stringMatching(new RegExp(`^${sliceA().events!.write!.title} \\([12]/2\\)$`, 'u')), events: [{ id: write, key: 'write' }], given: expect.any(Array) })
		expect([...single.then].sort()).toEqual(['approval=unsatisfied', 'lifecycle=open', 'merge=idle'])
		expect(view.file).toMatchObject({ name: `${lifecycleId}.derived.feature`, derived: { lifecycleId, cases: 52 } })
		expect(parse(view.file!.content).pickles).toHaveLength(52)
		const compact = await readDerivedScenarios(engine, { lifecycleId, compact: true, language: 'zh-TW' })
		expect(compact).toMatchObject({ compact: true, cases: 40, language: 'zh-TW' })
		expect(compact.file!.content).toMatch(/^# language: zh-TW\n/u)
		expect(await engine.collection('scenario').ids()).toEqual([])

		// 回應大小（24 §1）：scenarios 分頁，.feature 檔可以不附。
		expect(view.nextCursor).toBeUndefined()
		const pages: string[] = []
		let cursor: string | undefined
		let calls = 0
		do {
			const page = await readDerivedScenarios(engine, { lifecycleId, limit: 20, includeFile: false, ...(cursor === undefined ? {} : { cursor }) })
			expect(page).toMatchObject({ cases: 52, file: null })
			pages.push(...page.scenarios.map(scenario => scenario.id))
			cursor = page.nextCursor
			calls++
		} while (cursor !== undefined)
		expect(calls).toBe(3)
		expect(pages).toEqual(view.scenarios.map(scenario => scenario.id))
		// 最後一頁剛好收完時沒有下一頁。
		const half = await readDerivedScenarios(engine, { lifecycleId, limit: 26 })
		expect((await readDerivedScenarios(engine, { lifecycleId, limit: 26, cursor: half.nextCursor! })).nextCursor).toBeUndefined()
		const second = await readDerivedScenarios(engine, { lifecycleId, limit: 20 })
		for (const bad of ['nope', `99.${second.nextCursor!.split('.')[1]}`, '20.0000000000000000'])
			expect((await refusal(readDerivedScenarios(engine, { lifecycleId, cursor: bad }))).code, bad).toBe('gherkin.invalid_option')

		const global = await readDerivedScenarios(engine, { lifecycleId, coverage: 'global' })
		expect(global).toMatchObject({ coverage: 'global', status: 'complete', cases: 187 })

		for (const id of [generateUuidV7(), 'nope']) expect((await refusal(readDerivedScenarios(engine, { lifecycleId: id }))).code).toBe('gherkin.node_not_found')
		expect((await refusal(readDerivedScenarios(engine, { lifecycleId, language: 'zh-tw' }))).code).toBe('gherkin.unsupported_language')
		expect((await refusal(readDerivedScenarios(engine, { lifecycleId, coverage: 'edges' }))).code).toBe('gherkin.invalid_option')

		const stored = (await engine.collection('lifecycle').read(lifecycleId))!
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: lifecycleId }], expectedRevisions: { [lifecycleId]: stored.revision } })
		expect(await readDerivedScenarios(engine, { lifecycleId })).toMatchObject({ lifecycle: { deleted: true }, cases: 52 })
		// 模型改了之後，舊的 cursor 不能用。
		const current = (await engine.collection('lifecycle').read(lifecycleId))!
		await applySemanticBatch(engine, { operations: [{ op: 'restore', id: lifecycleId }], expectedRevisions: { [lifecycleId]: current.revision } })
		const restored = (await engine.collection('lifecycle').read(lifecycleId))!
		const changed = sliceA()
		;(changed.model.events as Record<string, unknown>).write = [{ member: 'lifecycle', event: 'touch' }]
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: lifecycleId, data: keyViewOf(changed as never) }], expectedRevisions: { [lifecycleId]: restored.revision } })
		const stale = await refusal(readDerivedScenarios(engine, { lifecycleId, cursor: second.nextCursor! }))
		expect([stale.code, stale.message]).toEqual(['gherkin.invalid_option', 'The Lifecycle model changed since the previous page; start again without cursor.'])
	})

	it('reports unavailable paths with no file when define() did not finish', async () => {
		const { engine } = await openEngine()
		const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: keyViewOf(ring(12) as never) }] })
		expect(await readDerivedScenarios(engine, { lifecycleId: created.aliases['tmp:l']! })).toMatchObject({ status: 'unavailable', reason: 'budget', cases: 0, scenarios: [], file: null, diagnostics: [{ code: 'derived.unavailable' }] })
	})

	it('replays events from the initial state: walked, blocked, or unresolved names (11 §7.5, 24 §1)', async () => {
		const { engine } = await openEngine()
		const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: keyViewOf(door() as never) }] })
		const lifecycleId = created.aliases['tmp:l']!
		expect(await replayLifecycleEvents(engine, { lifecycleId, events: ['open', 'close'] })).toEqual({ lifecycle: { id: lifecycleId, deleted: false, digest: expect.stringMatching(/^sha256:/u) }, status: 'walked', reached: ['closed'], findings: [] })
		expect(await replayLifecycleEvents(engine, { lifecycleId, events: ['open', 'open'] })).toMatchObject({ status: 'blocked', blocked: { step: 1, event: { key: 'open' }, at: ['opened'], enabled: [{ key: 'close' }] }, findings: [{ level: 'advisory', code: 'event_path.blocked', path: '/events/1' }] })
		expect(await replayLifecycleEvents(engine, { lifecycleId, events: ['open', 'lock'] })).toMatchObject({ status: 'unresolved', findings: [{ level: 'error', code: 'event_path.event_missing', path: '/events/1' }] })
		expect((await refusal(replayLifecycleEvents(engine, { lifecycleId: generateUuidV7(), events: ['open'] }))).code).toBe('gherkin.node_not_found')
	})
})

describe('narratives of a state machine used on several member paths (11 §7.2〔推得：D323〕)', () => {
	const toggle = { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } }
	const narratives = (paths: readonly string[]) => Object.fromEntries(paths.flatMap(path => [[`${path}=off`, { narrative: '關著' }], [`${path}=on`, { narrative: '開著' }]]))
	/** 匯入之後替 member 加上 title（舊格式沒有 member 的 title）。 */
	function titled(data: Data, titles: Readonly<Record<string, string>>): LifecycleModel {
		const doc = structuredClone(elementsOf(data as never)) as unknown as { machines: Record<string, { kind: string; members?: Record<string, { key: string; title?: string }> }> }
		for (const machine of Object.values(doc.machines)) for (const member of Object.values(machine.members ?? {})) if (titles[member.key]) member.title = titles[member.key]
		return lifecycleModelOf(doc as unknown as LifecycleElements)!
	}
	const stepTexts = (model: LifecycleModel) => new Set(derivedScenarios('0193b2c4-1111-7000-8000-000000000001', model, pathsOf(model)).scenarios.flatMap(scenario => scenario.steps.filter(step => step.keyword !== 'when').map(step => step.text)))

	it('prefixes the member title when one FSM is used by two members', () => {
		const model = titled({
			subject: { title: '兩段', summary: 's' },
			model: { kind: 'composition', id: 'pair', defs: { toggle }, members: { first: 'toggle', second: 'toggle' }, events: { flipFirst: [{ member: 'first', event: 'flip' }], flipSecond: [{ member: 'second', event: 'flip' }] } },
			events: { flipFirst: { title: '切第一段' }, flipSecond: { title: '切第二段' } },
			states: narratives(['first', 'second']),
		}, { first: '第一段', second: '第二段' })
		const texts = stepTexts(model)
		expect(texts).toEqual(new Set(['第一段：關著', '第一段：開著', '第二段：關著', '第二段：開著']))
	})

	it('counts member paths, not direct uses: an FSM used once inside a composition that two members use gets the whole path as its prefix', () => {
		const model = titled({
			subject: { title: '兩組', summary: 's' },
			model: {
				kind: 'composition',
				id: 'groups',
				defs: { toggle, group: { kind: 'composition', id: 'group', members: { inner: 'toggle' }, events: { flip: [{ member: 'inner', event: 'flip' }] } } },
				members: { a: 'group', b: 'group' },
				events: { flipA: [{ member: 'a', event: 'flip' }], flipB: [{ member: 'b', event: 'flip' }] },
			},
			events: { flipA: { title: '切 A 組' }, flipB: { title: '切 B 組' } },
			states: narratives(['a.inner', 'b.inner']),
		}, { a: 'A 組', b: 'B 組', inner: '開關' })
		// 只看最內層的 member（inner 只被使用一次）會讓兩組的步驟都是「開著」，分不出來。
		expect(stepTexts(model)).toEqual(new Set(['A 組／開關：關著', 'A 組／開關：開著', 'B 組／開關：關著', 'B 組／開關：開著']))
	})
})

describe('derived-Scenario diagnostics name the root machine in the key view (D353)', () => {
	it('points truncated and unavailable derivations at the root machine by its key, not at the old /model', async () => {
		const { engine } = await openEngine()
		const crossDoc = importCrossModel()
		const created = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:cross', data: withoutIds(lifecycleKeyView(crossDoc)) as never },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:ring', data: keyViewOf(ring(12) as never) },
		] })
		const truncated = await readDerivedScenarios(engine, { lifecycleId: created.aliases['tmp:cross']!, coverage: 'global', includeFile: false, limit: 1 })
		expect(truncated.status).toBe('truncated')
		expect(truncated.diagnostics.filter(item => item.code === 'derived.truncated').map(item => item.path)).toEqual([`/machines/${crossDoc.machines[crossDoc.root]!.key}`])
		const unavailable = await readDerivedScenarios(engine, { lifecycleId: created.aliases['tmp:ring']!, includeFile: false })
		expect(unavailable.status).toBe('unavailable')
		expect(unavailable.diagnostics.filter(item => item.code === 'derived.unavailable').map(item => item.path)).toEqual(['/machines/ring'])
	}, 60_000)
})
