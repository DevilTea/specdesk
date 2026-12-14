import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { defineLifecycle, getReachableStateCount, getReachableStates, getReachableTransitions, verifyLifecycleAssertions } from 'bedrock/lifecycle'

import { canonicalJsonStringify } from '../../src/domain/canonical-json'
import { createUuidV7Generator } from '../../src/domain/uuid-v7'
import { clearDerivedPathsCache, deriveLifecyclePaths } from '../../src/platform/semantic/derived-paths'
import { LIFECYCLE_ASSERTION_LIMITS, LIFECYCLE_DEFINE_LIMITS } from '../../src/platform/semantic/lifecycle-check'
import type { CompiledLifecycle, LifecycleElementLeaf } from '../../src/platform/semantic/lifecycle-compile'
import type { LifecycleCompositionElement, LifecycleElements, LifecycleFsmElement } from '../../src/platform/semantic/lifecycle-elements'
import { lifecycleKeyView } from '../../src/platform/semantic/lifecycle-key-view'
import { importLegacyLifecycle, type LegacyLifecycleInput } from '../../src/platform/semantic/lifecycle-import'
import { LIFECYCLE_FINDING_LIST_LIMIT, lintLifecycle } from '../../src/platform/semantic/lifecycle-lint'

/** 四份舊格式 fixture（11 §7.2 劃掉的格式，結束條件 3）。 */
export const LEGACY_LIFECYCLE_FIXTURES = Object.freeze(['slice-a-final', 'slice-a-pre-d218', 'slice-a-pre-d219', 'slice-c-forced-empty'] as const)

export function readLegacyFixture(name: string): LegacyLifecycleInput & { model: Record<string, unknown> } {
	return JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'lifecycles', `${name}.json`), 'utf8')).data
}

/** 固定的 UUIDv7 產生器：同樣的呼叫順序一定得到同樣的 ID。 */
export function fixedIds(seed = 0): () => string {
	return createUuidV7Generator({ now: () => 1_765_000_000_000 + seed, random: bytes => bytes.fill(seed % 256) })
}

export function importFixture(name: string, seed = 0): LifecycleElements {
	const result = importLegacyLifecycle(readLegacyFixture(name), { newId: fixedIds(seed) })
	if (!result.ok) throw new Error(`${name}: ${JSON.stringify(result.diagnostics)}`)
	return result.value
}

const CROSS_MODEL = join(import.meta.dirname, '..', '..', 'docs', 'research', '2026-12-02-spikes', 'spike-lifecycle', 'cross', 'project-with-change-set.model.json')

/**
 * 試作最大的模型（`spike-lifecycle/cross/project-with-change-set.model.json`，專案 × 變更集，可達狀態 372）轉成元素格式。它是試作
 * 的格式：Config 上的 `title`、`transient` 拿掉，不符合 camelCase 的名稱（`project.archive`、`allow_read`）機械地改成 camelCase
 * （`projectArchive`、`allowRead`），再用匯入器轉換。
 */
export function importCrossModel(): LifecycleElements {
	const camel = (name: string) => /^[a-z][A-Za-z0-9]*$/u.test(name) ? name : name.replaceAll(/[._]([a-zA-Z0-9])/gu, (_, letter: string) => letter.toUpperCase())
	const clean = (value: unknown, parentKey?: string): unknown => {
		if (Array.isArray(value)) return value.map(item => clean(item))
		if (typeof value === 'string') return parentKey === 'kind' ? value : camel(value)
		if (value === null || typeof value !== 'object') return value
		return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'title' && key !== 'transient').map(([key, item]) => [camel(key), clean(item, key)]))
	}
	const model = clean(JSON.parse(readFileSync(CROSS_MODEL, 'utf8')))
	const result = importLegacyLifecycle({ subject: { title: '專案和變更集', summary: '試作最大的模型。' }, model }, { newId: fixedIds() })
	if (!result.ok) throw new Error(JSON.stringify(result.diagnostics.slice(0, 3)))
	return result.value
}

/** 拿掉物件的幾個欄位（比較時排除不在比較範圍內的項目）。 */
export function omit(value: object, fields: readonly string[]): Record<string, unknown> {
	return Object.fromEntries(Object.entries(value).filter(([field]) => !fields.includes(field)))
}

const BEHAVIORAL_ERRORS: ReadonlySet<string> = new Set(['ROUTE_EVENT_UNAVAILABLE', 'INPUT_CONFLICT', 'NONTERMINATING_MACROSTEP'])
const canonical = (value: unknown) => canonicalJsonStringify(value)
const sortCanonical = <T>(items: readonly T[]): T[] => [...items].sort((left, right) => canonical(left) < canonical(right) ? -1 : canonical(left) > canonical(right) ? 1 : 0)
const leafText = (leaves: readonly LifecycleElementLeaf[]) => leaves.map(leaf => `${leaf.member.join('.')}=${leaf.state}`).join(' ')

/**
 * 一份編譯結果的分析，全部對回元素（D337 的比較項目）：`define()` 的診斷（碼、等級、位置、訊息，dead end 的快照）、可達狀態數、
 * 可用事件表（每個可達狀態 × 事件 → 目標）、衍生案例數（依事件效果、全部可達邊；加上 compact 的另外放在 compactCases）、依事件效果的
 * 每個案例的最後事件和長度、每一條 assertion 的結果、整合層 lint 標出的項目。見證路徑本身不比（D337）。
 */
export function analyzeCompiled(compiled: CompiledLifecycle) {
	clearDerivedPathsCache()
	const definition = defineLifecycle(compiled.config, { validation: LIFECYCLE_DEFINE_LIMITS })
	// 行為的 error（探索可達狀態時遇到的失敗）：bedrock 照順序探索宣告和可達狀態，遇到第一個失敗就停，後面的宣告不再檢查。順序
	// 和名稱的排序有關，所以有好幾個失敗時回報哪一個、停下來之前已經列出哪些 warning，都會隨名稱改變（和見證路徑同一類，D337）。
	// 這種模型寫入時就被拒絕（11 §7.4）；名稱無關的是「有行為的 error、模型無效」這個判定，只比這一點（D351）。預算邊界上「行為的
	// error」和「檢查沒有完成」也可能因探索順序而不同（D351）。同一類：檢查沒有完成（`incomplete`）時，訊息寫的是先用完哪一種預算
	// （驗證的工作量或引擎的工作量），先用完哪一種由探索順序決定，所以這種診斷只比碼、等級和位置，不比訊息〔判讀〕。
	const behavioral = definition.diagnostics.some(item => BEHAVIORAL_ERRORS.has(item.code))
	const diagnostics = behavioral ? [{ code: 'behavioral', severity: 'error' }] : sortCanonical(definition.diagnostics.map((item) => {
		const location = compiled.locateDiagnostic(item)
		return {
			code: item.code,
			severity: item.severity,
			location,
			...(item.severity === 'incomplete' ? {} : { message: compiled.message(item.message) }),
			...(item.snapshot === undefined ? {} : { snapshot: leafText(compiled.snapshot(item.snapshot, location.machine)) }),
		}
	}))
	const lint = lintLifecycle(compiled.data, definition)
	// 同一種診斷超過上限時，lint 只列前面幾筆，其餘合成一筆 `lifecycle.more_findings`。列出哪幾筆照 member 路徑的走訪順序，順序和名稱的
	// 排序有關（和見證路徑、截斷的衍生路徑同一類，D337、D351〔判讀〕）；名稱無關的是那一種診斷總共幾筆。被截斷的那一種只比總數。
	const cut = new Map<string, number>()
	for (const item of lint.findings) {
		const more = item.code === 'lifecycle.more_findings' ? /^(\d+) more (\S+) findings are not listed\.$/u.exec(item.message) : null
		if (more) cut.set(more[2]!, LIFECYCLE_FINDING_LIST_LIMIT + Number(more[1]))
	}
	const lintItems = sortCanonical([
		...lint.findings.filter(item => !cut.has(item.code)).map(item => ({ code: item.code, kind: item.kind, location: compiled.locateDataPointer(item.path) })),
		...[...cut].map(([code, total]) => ({ code, total })),
	])
	const root = compiled.data.model.id as string
	const rootId = compiled.resolve('machine', undefined, root)!
	const stateKey = (key: string) => compiled.locateDataPointer(`/states/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`)
	const foldState = (name: string) => stateKey(compiled.data.fold?.member === undefined ? name : `${compiled.data.fold.member}=${name}`)
	const lintDetails = {
		singleOutcome: sortCanonical(lint.singleOutcome.map(step => ({ step: stateKey(step.key), at: compiled.locateDataPointer(step.path) }))),
		interruptOnly: sortCanonical(lint.interruptOnly.map(step => ({ step: stateKey(step.key), at: compiled.locateDataPointer(step.path) }))),
		empty: lint.empty,
		stuck: lint.userCannotFinish === undefined
			? undefined
			: { reachable: lint.userCannotFinish.reachable, stuck: lint.userCannotFinish.stuck, stable: sortCanonical(lint.userCannotFinish.stable.map(keys => sortCanonical(keys.map(stateKey)))) },
		nondeterministic: lint.nondeterministic && sortCanonical(lint.nondeterministic.map(item => ({ source: foldState(item.source), event: compiled.resolve('event', rootId, item.event), targets: sortCanonical(item.targets.map(foldState)) }))),
	}
	if (!definition.valid) return { valid: false as const, diagnostics, lintItems, lintDetails }
	const rows = new Map<string, string[]>()
	for (const snapshot of getReachableStates(definition)) rows.set(leafText(compiled.snapshot(snapshot)), [])
	for (const { transition } of getReachableTransitions(definition)) {
		rows.get(leafText(compiled.snapshot(transition.source)))!.push(`${compiled.resolve('event', rootId, transition.event)} -> ${leafText(compiled.snapshot(transition.target))}`)
	}
	const enabledTable = Object.fromEntries([...rows].map(([state, events]) => [state, events.sort()]).sort(([left], [right]) => left! < right! ? -1 : 1))
	const assertions = Object.fromEntries(verifyLifecycleAssertions(definition, { analysis: LIFECYCLE_ASSERTION_LIMITS }).results.map(result => [compiled.locateConfigPath(result.path).element!, result.status]).sort(([left], [right]) => left! < right! ? -1 : 1))
	const effects = deriveLifecyclePaths(compiled.config, { coverage: 'effects' })
	const global = deriveLifecyclePaths(compiled.config, { coverage: 'global' })
	// 衍生路徑在上限內完成時比案例數和每個效果案例的效果（最後事件、長度、Then，D351）；截斷時（案例數或預算的上限）列出哪些案例
	// 由探索順序決定，只比「截斷了」這件事（和「檢查沒有完成」同一類）。
	const count = (result: typeof effects) => result.status === 'complete' ? result.paths.length : result.status
	const effectCases = effects.status !== 'complete'
		? effects.status
		: sortCanonical(effects.paths.map(path => ({ last: compiled.resolve('event', rootId, path.events.at(-1)!), length: path.events.length, then: sortCanonical(path.then.map(stateKey)) })))
	return {
		valid: true as const,
		diagnostics,
		reachable: String(getReachableStateCount(definition)),
		enabledTable,
		assertions,
		cases: { effects: count(effects), global: count(global) },
		/**
		 * 加上 compact 的案例數。compact 只拿掉路徑是另一個保留案例嚴格前綴的案例；同一個效果有好幾條等長的最短路徑時選哪一條由名稱
		 * 順序決定，能併掉的數量就不同，所以兩種名稱不比，只在四份 fixture 上比對（結束條件 3 的 40、160，D351）。
		 */
		compactCases: {
			effects: deriveLifecyclePaths(compiled.config, { coverage: 'effects', compact: true }).paths.length,
			global: deriveLifecyclePaths(compiled.config, { coverage: 'global', compact: true }).paths.length,
		},
		effectCases,
		lintItems,
		lintDetails,
		/** 依事件效果的衍生路徑（編譯名稱），改 `key` 不變的比較用。 */
		paths: effects.paths.map(path => path.events),
	}
}

// ---- F-04b：測試裡內嵌的 Lifecycle ----

/** 舊格式（Config 加外殼）換成存放的元素格式（固定 ID）：測試裡內嵌的 Lifecycle 照舊用好讀的 Config 寫，再用匯入器轉換。 */
export function elementsOf(legacy: LegacyLifecycleInput, seed = 0): LifecycleElements {
	const result = importLegacyLifecycle(legacy, { newId: fixedIds(seed) })
	if (!result.ok) throw new Error(JSON.stringify(result.diagnostics.slice(0, 3)))
	return result.value
}

/** 拿掉 key 檢視裡每個元素的 `id`（新建 Lifecycle 時批次寫入的 `data`）。 */
export function withoutIds(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutIds)
	if (value === null || typeof value !== 'object') return value
	return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'id').map(([key, item]) => [key, withoutIds(item)]))
}

/** 舊格式換成批次寫入用的 key 檢視（不帶 `id`）。 */
export function keyViewOf(legacy: LegacyLifecycleInput): Record<string, unknown> {
	return withoutIds(lifecycleKeyView(elementsOf(legacy))) as Record<string, unknown>
}

/**
 * 依 `key` 查元素 ID：`event` 是根的公開事件，`state` 是狀態（合成時寫 member 的 key 路徑，回傳 `{ state, member }`），`member` 是 member 路徑，
 * `machine` 是機器，`assertion` 是 assertion（預設在根上）。
 */
export function lifecycleIds(doc: LifecycleElements) {
	const root = doc.machines[doc.root]!
	const find = (map: Readonly<Record<string, { key: string }>> | undefined, key: string, what: string): string => {
		const found = Object.entries(map ?? {}).find(([, item]) => item.key === key)?.[0]
		if (found === undefined) throw new Error(`no ${what} ${key}`)
		return found
	}
	const member = (keys: readonly string[]): { ids: string[]; machine: string } => {
		let machine = doc.root
		const ids: string[] = []
		for (const key of keys) {
			const composition = doc.machines[machine] as LifecycleCompositionElement
			const id = find(composition.members, key, 'member')
			ids.push(id)
			machine = composition.members[id]!.machine
		}
		return { ids, machine }
	}
	return {
		machine: (key: string) => find(doc.machines, key, 'machine'),
		event: (key: string) => find(root.events, key, 'event'),
		member: (keys: readonly string[]) => member(keys).ids,
		state: (key: string, memberKeys?: readonly string[]): { state: string; member?: string[] } => {
			if (memberKeys === undefined) return { state: find((root as LifecycleFsmElement).states, key, 'state') }
			const path = member(memberKeys)
			return { state: find((doc.machines[path.machine] as LifecycleFsmElement).states, key, 'state'), member: path.ids }
		},
		assertion: (key: string, machineKey?: string) => find(doc.machines[machineKey === undefined ? doc.root : find(doc.machines, machineKey, 'machine')]!.assertions, key, 'assertion'),
	}
}
