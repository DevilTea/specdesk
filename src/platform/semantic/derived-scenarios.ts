import { isUuidV7 } from '../../domain/uuid-v7'
import type { Diagnostic } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { StoredResource } from '../../persistence/file-native'
import type { DerivedCoverage, DerivedPath, DerivedPathsStatus } from './derived-paths'
import { replayEventPath, type EventPathReplay } from './event-path'
import type { GuardAbstraction } from './guard-abstraction'
import { ambiguousDerived, derivedRequest, derivedScenarios, gherkinLanguage, GherkinExportError, renderDerivedLifecycle, type GherkinFile, type GherkinSource } from './gherkin'
import { lifecycleElementIdOfName } from './lifecycle-elements'
import { lifecycleKeyViewPath } from './lifecycle-key-view'
import { elementRef, lifecycleModelOf, type LifecycleElementRef } from './lifecycle-model'
import { LIFECYCLE_RESOURCE_KIND } from './schema'

/**
 * 「衍生的 Scenario」的讀取（P1-22；24 §1 第 1 階段補充的工具：依 Lifecycle 和覆蓋方式回傳模型衍生的 Scenario 和測試路徑，不寫入
 * 任何資源；在模型上重放一條 `eventPath`，回傳走到的狀態或走不通的位置）。MCP 的 `get_derived_scenarios`、`replay_event_path`
 * 呼叫這裡（`src/server/projects/semantic.ts`），都在變更集的唯讀檢視上讀。24 §1：Gherkin 匯出只走 API，Agent 要看 Gherkin 時用
 * 這個工具，所以回應也帶衍生的 `.feature` 檔內容。
 *
 * - Lifecycle 不存在（包括 ID 的格式不對）→ `gherkin.node_not_found`（404）；已軟刪除的照樣讀，帶 `deleted: true`（和用 ID 讀節點
 *   相同）。檔案讀不懂、元素格式或模型不合法（繞過服務的修改）→ `gherkin.invalid_source`。
 * - 衍生：路徑、截斷和主張照 `derived-paths.ts`，Gherkin 照 `gherkin.ts` 的 {@link renderDerivedLifecycle}。
 * - 重放：`event-path.ts` 的 {@link replayEventPath}，和 Scenario 的 `eventPath` 同一套規則和預算；這裡不是 Scenario，所以沒有
 *   「經過檢查」（`checked`）。事件可以寫元素 ID 或 `key`（11 §7.3〔推得：D323〕），`key` 在這份 Lifecycle 的公開事件裡換成 ID，找不到的
 *   照樣交給重放，回報 `event_path.event_missing`。
 * - 輸出（11 §7.3〔推得：D323〕）：事件是 `{ id, key }`，狀態是顯示用的路徑字串（`outer.inner=state`）。`id` 是 `@spec:path:` 的摘要
 *   （D338、D348），改 `key` 不變。
 * - 回應大小（24 §1 的設計原則：考慮上下文大小和分頁）：`scenarios` 分頁（`limit`，預設 {@link DEFAULT_DERIVED_SCENARIOS_LIMIT}、
 *   最多 {@link MAX_DERIVED_SCENARIOS_LIMIT}；`cursor` 是上一頁的 `nextCursor`，綁定模型的 digest，模型改了就要從第一頁重來）。
 *   `.feature` 檔可能很大（試作最大的模型用 `global` 約 600 KB），`includeFile: false` 時不附。
 */

export const DEFAULT_DERIVED_SCENARIOS_LIMIT = 100
export const MAX_DERIVED_SCENARIOS_LIMIT = 1000

export type DerivedScenariosInput = Readonly<{ lifecycleId: string; coverage?: unknown; compact?: unknown; language?: unknown; includeFile?: boolean; cursor?: string; limit?: number }>

export type DerivedScenarioView = Readonly<{
	/** 穩定的路徑識別：`@spec:path:` 的摘要（D338、D348）。 */
	id: string
	tags: readonly string[]
	title: string
	events: readonly LifecycleElementRef[]
	/** Given 的狀態（e1…e(n-1) 走到的狀態，顯示用的路徑字串）。 */
	given: readonly string[]
	/** Then 的狀態（顯示用的路徑字串）。 */
	then: readonly string[]
	/** 照決策表的 guard，每個值的組合都走不完這條路徑（11 §7.4〔共識：D405〕：路徑保留，標出來）。 */
	unreachableUnderGuards?: true
}>

export type DerivedScenariosView = Readonly<{
	lifecycle: Readonly<{ id: string; title: string; deleted: boolean; digest: string }>
	language: string
	coverage: DerivedCoverage
	compact: boolean
	status: DerivedPathsStatus
	reason?: 'cases' | 'budget' | 'invalid'
	/** 衍生路徑是什麼、不是什麼（D264、D265）。 */
	claim: string
	/** 全部的案例數；`scenarios` 是這一頁。 */
	cases: number
	scenarios: readonly DerivedScenarioView[]
	/** 還有下一頁時，傳給下一次呼叫的 `cursor`。 */
	nextCursor?: string
	/** 衍生的 `.feature` 檔（全部的案例）；`define()` 沒有完成（`unavailable`）或 `includeFile: false` 時是 `null`。 */
	file: GherkinFile | null
	/** `derived.*` 和 `gherkin.derived_*`；位置是 Lifecycle 內容裡的 JSON pointer。 */
	diagnostics: readonly Diagnostic[]
}>

async function readLifecycleResource(source: GherkinSource, id: string): Promise<StoredResource> {
	const notFound = () => new GherkinExportError('gherkin.node_not_found', `No Lifecycle ${id} in this change set.`)
	if (!isUuidV7(id)) throw notFound()
	let stored: StoredResource | undefined
	try { stored = await source.collection(LIFECYCLE_RESOURCE_KIND).read(id) }
	catch (error) {
		if (!(error instanceof PersistenceError)) throw error
		throw new GherkinExportError('gherkin.invalid_source', `The Lifecycle file cannot be read (changed outside specdesk?): ${error.message}`, error.diagnostics.length > 0 ? error.diagnostics : [{ code: error.code, path: '', message: error.message }])
	}
	if (!stored) throw notFound()
	return stored
}

/**
 * 一個 Lifecycle 衍生的 Scenario 和測試路徑（24 §1「衍生的 Scenario」）。`guardsOf` 給這份 Lifecycle 的 guard 抽象（W-05），用來標出 guard 之下
 * 走不完的路徑；沒有給時不標。
 */
export async function readDerivedScenarios(source: GherkinSource, input: DerivedScenariosInput, guardsOf?: (id: string) => Promise<GuardAbstraction | undefined>): Promise<DerivedScenariosView> {
	const language = gherkinLanguage(input.language)
	const request = derivedRequest({ derived: true, coverage: input.coverage, compact: input.compact })!
	const stored = await readLifecycleResource(source, input.lifecycleId)
	const rendered = renderDerivedLifecycle(stored.id, stored.data, request, language)
	if (rendered.kind === 'invalid')
		throw new GherkinExportError('gherkin.invalid_source', `The Lifecycle ${stored.id} is not valid (changed outside specdesk?), so no Scenarios can be derived from it; run validate.`, rendered.issues)
	if (rendered.ambiguous.length > 0) throw ambiguousDerived(language, rendered.ambiguous)
	const model = lifecycleModelOf(stored.data)!
	const { paths } = rendered
	const guards = await guardsOf?.(stored.id)
	const scenarios = derivedScenarios(stored.id, model, paths).scenarios
	const limit = Math.min(Math.max(input.limit ?? DEFAULT_DERIVED_SCENARIOS_LIMIT, 1), MAX_DERIVED_SCENARIOS_LIMIT)
	const offset = pageOffset(input.cursor, paths.digest, paths.paths.length)
	const next = offset + limit < paths.paths.length ? `${offset + limit}.${cursorTag(paths.digest)}` : undefined
	const view = (path: DerivedPath, index: number): DerivedScenarioView => {
		const scenario = scenarios[offset + index]!
		return { id: scenario.pathId, tags: scenario.tags, title: scenario.title, events: path.events.map(event => elementRef(model, lifecycleElementIdOfName(event) ?? event)), given: path.given.map(model.displayCompiledState), then: path.then.map(model.displayCompiledState), ...(guards?.pathUnreachable(path.events) ? { unreachableUnderGuards: true as const } : {}) }
	}
	return {
		lifecycle: { id: stored.id, title: model.doc.subject.title, deleted: stored.deleted, digest: model.digest },
		language,
		coverage: paths.coverage,
		compact: paths.compact,
		status: paths.status,
		...(paths.reason === undefined ? {} : { reason: paths.reason }),
		claim: paths.claim,
		cases: paths.paths.length,
		scenarios: paths.paths.slice(offset, offset + limit).map(view),
		...(next === undefined ? {} : { nextCursor: next }),
		file: input.includeFile === false ? null : rendered.file ?? null,
		// 截斷和沒有路徑已經在 `derived.*` 裡，`gherkin.*` 只多了步驟文字退回識別名稱。
		// `derived.*` 的位置是編譯結果裡的位置（例如 `/model`）：對回元素，再寫成 key 檢視的名稱位置（D353）。
		diagnostics: [...paths.findings.map(item => ({ code: item.code, path: lifecycleKeyViewPath(model.doc)(model.compiled.locateDataPointer(item.path).pointer), message: item.message })), ...rendered.diagnostics.filter(item => item.code === 'gherkin.derived_text_missing')],
	}
}

/** cursor 綁定的模型：digest 的一段，模型改了就認得出來。 */
function cursorTag(digest: string): string {
	return digest.replace(/^sha256:/u, '').slice(0, 16)
}

/** cursor 是 `<位置>.<digest 的一段>`；不認得、或模型已經改了時丟出 `gherkin.invalid_option`。 */
function pageOffset(cursor: string | undefined, digest: string, total: number): number {
	if (cursor === undefined) return 0
	const match = /^(\d{1,6})\.([0-9a-f]{16})$/u.exec(cursor)
	if (!match || Number(match[1]) >= total) throw new GherkinExportError('gherkin.invalid_option', 'cursor is the nextCursor of the previous page.')
	if (match[2] !== cursorTag(digest)) throw new GherkinExportError('gherkin.invalid_option', 'The Lifecycle model changed since the previous page; start again without cursor.')
	return Number(match[1])
}

export type EventReplayInput = Readonly<{ lifecycleId: string; events: readonly string[] }>

export type EventReplayView = Readonly<{ lifecycle: Readonly<{ id: string; deleted: boolean; digest: string | null }> }> & Omit<EventPathReplay, 'checked' | 'lifecycleId' | 'lifecycleDeleted'>

/** 在 Lifecycle 的模型上從初始狀態重放一串事件（24 §1「在模型上重放一條 `eventPath`」）。 */
export async function replayLifecycleEvents(source: GherkinSource, input: EventReplayInput): Promise<EventReplayView> {
	const stored = await readLifecycleResource(source, input.lifecycleId)
	const model = lifecycleModelOf(stored.data)
	const byKey = new Map([...model?.publicEvents ?? []].map(([id, event]) => [event.key, id]))
	const events = input.events.map(event => byKey.get(event) ?? event)
	const replay = replayEventPath({ lifecycleId: stored.id, events }, { deleted: stored.deleted, data: stored.data }, { at: '' })
	return {
		lifecycle: { id: stored.id, deleted: stored.deleted, digest: model?.digest ?? null },
		status: replay.status,
		...(replay.reached ? { reached: replay.reached } : {}),
		...(replay.blocked ? { blocked: replay.blocked } : {}),
		...(replay.reason ? { reason: replay.reason } : {}),
		findings: replay.findings,
	}
}
