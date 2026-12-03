import { isUuidV7 } from '../../domain/uuid-v7'
import type { Diagnostic } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { StoredResource } from '../../persistence/file-native'
import type { DerivedCoverage, DerivedPath, DerivedPathsStatus } from './derived-paths'
import { replayEventPath, type EventPathReplay } from './event-path'
import { ambiguousDerived, derivedRequest, derivedScenarios, gherkinLanguage, GherkinExportError, renderDerivedLifecycle, type GherkinFile, type GherkinSource } from './gherkin'
import { lifecycleDigest, type LifecycleData } from './lifecycle'
import { LIFECYCLE_RESOURCE_KIND } from './schema'

/**
 * 「衍生的 Scenario」的讀取（P1-22；24 §1 第 1 階段補充的工具：依 Lifecycle 和覆蓋方式回傳模型衍生的 Scenario 和測試路徑，不寫入
 * 任何資源；在模型上重放一條 `eventPath`，回傳走到的狀態或走不通的位置）。MCP 的 `get_derived_scenarios`、`replay_event_path`
 * 呼叫這裡（`src/server/projects/semantic.ts`），都在變更集的唯讀檢視上讀。24 §1：Gherkin 匯出只走 API，Agent 要看 Gherkin 時用
 * 這個工具，所以回應也帶衍生的 `.feature` 檔內容。
 *
 * - Lifecycle 不存在（包括 ID 的格式不對）→ `gherkin.node_not_found`（404）；已軟刪除的照樣讀，帶 `deleted: true`（和用 ID 讀節點
 *   相同）。檔案讀不懂、外殼或模型不合法（繞過服務的修改）→ `gherkin.invalid_source`。
 * - 衍生：路徑、截斷和主張照 `derived-paths.ts`，Gherkin 照 `gherkin.ts` 的 {@link renderDerivedLifecycle}。
 * - 重放：`event-path.ts` 的 {@link replayEventPath}，和 Scenario 的 `eventPath` 同一套規則和預算；這裡不是 Scenario，所以沒有
 *   「經過檢查」（`checked`）。事件名稱的格式由輸入的 schema 檢查（`semantic-http.ts`）。
 */

export type DerivedScenariosInput = Readonly<{ lifecycleId: string; coverage?: unknown; compact?: unknown; language?: unknown }>

export type DerivedScenarioView = Readonly<{
	/** 穩定的路徑識別（`@spec:path:<id>`）。 */
	id: string
	tags: readonly string[]
	title: string
	events: readonly string[]
	/** Given 的狀態 key（e1…e(n-1) 走到的狀態）。 */
	given: readonly string[]
	/** Then 的狀態 key。 */
	then: readonly string[]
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
	cases: number
	scenarios: readonly DerivedScenarioView[]
	/** 衍生的 `.feature` 檔；`define()` 沒有完成（`unavailable`）時是 `null`。 */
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

/** 一個 Lifecycle 衍生的 Scenario 和測試路徑（24 §1「衍生的 Scenario」）。 */
export async function readDerivedScenarios(source: GherkinSource, input: DerivedScenariosInput): Promise<DerivedScenariosView> {
	const language = gherkinLanguage(input.language)
	const request = derivedRequest({ derived: true, coverage: input.coverage, compact: input.compact })!
	const stored = await readLifecycleResource(source, input.lifecycleId)
	const rendered = renderDerivedLifecycle(stored.id, stored.data, request, language)
	if (rendered.kind === 'invalid')
		throw new GherkinExportError('gherkin.invalid_source', `The Lifecycle ${stored.id} is not valid (changed outside specdesk?), so no Scenarios can be derived from it; run validate.`, rendered.issues)
	if (rendered.ambiguous.length > 0) throw ambiguousDerived(language, rendered.ambiguous)
	const lifecycle = stored.data as unknown as LifecycleData
	const { paths } = rendered
	const titles = new Map(derivedScenarios(stored.id, lifecycle, paths).scenarios.map(scenario => [scenario.pathId, scenario]))
	const view = (path: DerivedPath): DerivedScenarioView => ({ id: path.id, tags: titles.get(path.id)!.tags, title: titles.get(path.id)!.title, events: path.events, given: path.given, then: path.then })
	return {
		lifecycle: { id: stored.id, title: lifecycle.subject.title, deleted: stored.deleted, digest: lifecycleDigest(lifecycle.model) },
		language,
		coverage: paths.coverage,
		compact: paths.compact,
		status: paths.status,
		...(paths.reason === undefined ? {} : { reason: paths.reason }),
		claim: paths.claim,
		cases: paths.paths.length,
		scenarios: paths.paths.map(view),
		file: rendered.file ?? null,
		// 截斷和沒有路徑已經在 `derived.*` 裡，`gherkin.*` 只多了步驟文字退回識別名稱。
		diagnostics: [...paths.findings.map(item => ({ code: item.code, path: item.path, message: item.message })), ...rendered.diagnostics.filter(item => item.code === 'gherkin.derived_text_missing')],
	}
}

export type EventReplayInput = Readonly<{ lifecycleId: string; events: readonly string[] }>

export type EventReplayView = Readonly<{ lifecycle: Readonly<{ id: string; deleted: boolean; digest: string }> }> & Omit<EventPathReplay, 'checked' | 'lifecycleId' | 'lifecycleDeleted'>

/** 在 Lifecycle 的模型上從初始狀態重放一串事件（24 §1「在模型上重放一條 `eventPath`」）。 */
export async function replayLifecycleEvents(source: GherkinSource, input: EventReplayInput): Promise<EventReplayView> {
	const stored = await readLifecycleResource(source, input.lifecycleId)
	const model = (stored.data as Readonly<{ model?: unknown }>).model
	const replay = replayEventPath({ lifecycleId: stored.id, events: input.events }, { deleted: stored.deleted, model }, { at: '' })
	return {
		lifecycle: { id: stored.id, deleted: stored.deleted, digest: lifecycleDigest(model ?? null) },
		status: replay.status,
		...(replay.reached ? { reached: replay.reached } : {}),
		...(replay.blocked ? { blocked: replay.blocked } : {}),
		...(replay.reason ? { reason: replay.reason } : {}),
		findings: replay.findings,
	}
}
