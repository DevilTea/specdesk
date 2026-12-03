import { isUuidV7 } from '../../domain/uuid-v7'
import { jsonPointer, type Diagnostic } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { StoredResource } from '../../persistence/file-native'
import { anchorsOf } from './anchors'
import { LIFECYCLE_DIRECTORY, SEMANTIC_DIRECTORIES } from './collections'
import { isLifecycleCondition, type DecisionTable } from './decision-table'
import { DERIVED_COVERAGES, deriveLifecyclePaths, type DerivedCoverage, type DerivedPaths, type DerivedPathsStatus } from './derived-paths'
import { eventPathOf } from './event-path'
import { DEFAULT_GHERKIN_LANGUAGE, GHERKIN_KEYWORDS, isGherkinLanguage, type GherkinKeywords } from './gherkin-keywords'
import { validateLifecycleData, type LifecycleData } from './lifecycle'
import { embeddedNodes, LIFECYCLE_RESOURCE_KIND, validateSemanticData, type ScenarioData, type ScenarioStep, type SemanticResourceKind, type StepKeyword } from './schema'

/**
 * Gherkin 的最小匯出（P1-06；11 §2「第 1 階段的最小匯出」，D59、D66、D250、D252）。
 *
 * - 範圍是一個 Feature 或一個 Contract，產生一個 `.feature` 檔；`Feature:` 標頭用 Feature 或 Contract 的 title。
 * - 內容是 `demonstrates` 範圍內的手寫 Scenario：範圍是 Feature 本身和它沒有刪除的 Rule，或 Contract 本身和它沒有刪除的
 *   Clause（D252：匯出預設排除已刪除的節點）。只指向已刪除的 Rule、Clause 的 Scenario 不在範圍內；已軟刪除的 Scenario 不列出。
 * - 每個 Scenario 前面是 `@spec:id:<id>`，接著每個 `demonstrates` 目標一個 `@spec:demonstrates:<id>`，依 ID 排序；只有這兩種
 *   tag，寫法和 spec-tool 相同（`src/v1/scenario.ts` 的 `renderMetadata`）。已軟刪除的目標（Feature、Contract 和它們裡面的
 *   Rule、Clause）不列；範圍以外、沒有刪除的目標照列（11 §2〔推得：D252〕），不存在的目標也照列（之後由 validate 標出）。
 * - 版面照 spec-tool 產生的檔案：標頭後面直接接第一個 Scenario，Scenario 之間空一行；tag 和 `Scenario:` 縮排 2 格、步驟縮排
 *   4 格，結尾有換行。Scenario 依 ID（UUIDv7，建立的順序）排序，同樣的內容一律產生同樣的位元組。
 * - 關鍵字語言是參數，預設英文，只接受 Gherkin 官方支援的語言代碼（`gherkin-keywords.ts`）；英文以外的檔案第一行是
 *   `# language: <代碼>`（{@link renderFeatureFile}）。儲存的步驟關鍵字只有 `given`、
 *   `when`、`then`（D66）；連續同一種類的步驟從第二步起寫成 And（11 §2：And、But 是匯出時的呈現；spec-tool 匯出時每一步都寫
 *   自己的關鍵字，讀進來時才接受 And、But）。儲存的內容沒有 But，所以不會產生 But。
 * - title 和步驟文字去掉前後的空白（parser 讀的時候也會去掉），所以匯出的檔案讀回來的文字和寫出去的相同。
 * - 步驟寫出來會被讀成另一個更長的關鍵字時（例如 `ht` 的 When `Lè ` 接上以 `sa a ` 開頭的文字，會讀成 Then 的
 *   `Lè sa a `）拒絕匯出（`gherkin.ambiguous_step`，帶步驟的位置），不產生讀回來意思不同的檔案（{@link ambiguousSteps}）。
 *
 * 步驟順序在寫入時就檢查（D250），正常情況下匯出不會遇到不合法的內容。繞過服務修改的檔案：
 * - 範圍本身（Feature、Contract）讀不懂或不合法，或範圍內的 Scenario 讀得懂但不合法：整個匯出拒絕（`gherkin.invalid_source`），
 *   給測試工具的檔案不會少了 Scenario；
 * - 讀不懂的 Scenario、Feature、Contract 檔案不擋匯出（一個壞掉的檔案不擋其他資源，D110），但列在回應的 `diagnostics`
 *   （`gherkin.unreadable_source`），不默默略過。
 *
 * Feature、Contract 的 title 只能一行，寫入時就拒絕多行（D253），所以 `Feature:` 標頭一定是一行；繞過服務改成多行的檔案
 * 照上面的規則不通過內容檢查，回 `gherkin.invalid_source`。
 *
 * 長期分支上的內容等交接（P1-16）需要讀 Git 物件時一起做（11 §2〔推得：D250〕），第 1 階段只從變更集讀。
 *
 * **模型衍生的 Scenario**（P1-22；11 §2「由參數另外要求，輸出成另一個檔案」、§7.5，D231、D250）：`derived` 為 true 時，在手寫
 * Scenario 的檔案之後，範圍牽涉的每個 Lifecycle 各加一個檔案 `<Lifecycle ID>.derived.feature`（{@link renderDerivedFeatureFile}）。
 * - 範圍牽涉的 Lifecycle（**RFC 沒有寫，暫照 18 §2.1 交接的展開規則**，見 PR 的 RFC 缺口）：範圍內沒有刪除的 Rule、Clause 的錨點和
 *   決策表條件引用的 Lifecycle，加上這次匯出的手寫 Scenario 的 `eventPath` 引用的 Lifecycle；依 ID 排序。
 * - 不存在、已軟刪除（D252）的 Lifecycle 不輸出，列在 `diagnostics`（`gherkin.derived_skipped`）；讀不懂的檔案照上面的規則列
 *   `gherkin.unreadable_source`。外殼或模型不合法（繞過服務的修改）時整個匯出拒絕（`gherkin.invalid_source`），和手寫 Scenario
 *   一樣不產生少了 Scenario 的檔案。
 * - `define()` 沒有完成時沒有路徑（`gherkin.derived_unavailable`，不輸出檔案）；案例數或檢查預算超過上限時輸出已經衍生的案例，
 *   檔案裡和 `diagnostics` 都標明截斷（`gherkin.derived_truncated`，11 §7.5）。
 * - 覆蓋方式（`coverage`，預設 `effects`）和 `compact` 照 `derived-paths.ts`。只有 `derived` 為 true 時才接受這兩個參數。
 * - 步驟寫出來會被讀成另一個關鍵字時，和手寫 Scenario 一樣拒絕（`gherkin.ambiguous_step`）。
 */

export type GherkinScopeKind = 'feature' | 'contract'

/** 匯出要讀的內容：變更集的唯讀檢視（`ChangeSetReader`）或儲存引擎都符合。 */
export type GherkinSource = Readonly<{
	collection(kind: string): Readonly<{
		read(id: string): Promise<StoredResource | undefined>
		ids(): Promise<readonly string[]>
	}>
}>

/** 模型衍生的 Scenario 的檔案是從哪個 Lifecycle、用什麼覆蓋方式算的（P1-22）。 */
export type DerivedFileSource = Readonly<{
	lifecycleId: string
	/** `model` 的 digest（18 §2.1）。 */
	digest: string
	coverage: DerivedCoverage
	compact: boolean
	status: Exclude<DerivedPathsStatus, 'unavailable'>
	/** 檔案裡的 Scenario 數。 */
	cases: number
}>

export type GherkinFile = Readonly<{ name: string; content: string; derived?: DerivedFileSource }>

export type GherkinExport = Readonly<{
	language: string
	/** 第一個是手寫 Scenario 的檔案；要求模型衍生的 Scenario 時，之後每個 Lifecycle 一個檔案（帶 `derived`，11 §2、§7.5）。 */
	files: readonly GherkinFile[]
	/**
	 * 讀不懂、所以略過的檔案（`gherkin.unreadable_source`，`path` 是 Workspace 裡的路徑）：裡面的 Scenario 可能屬於這個範圍，
	 * 讀不懂的 Feature、Contract 裡可能有已刪除的目標。明確列出來，不默默少掉。衍生的 Scenario 另外有 `gherkin.derived_*`：
	 * 沒有輸出的 Lifecycle、截斷、步驟文字退回識別名稱。
	 */
	diagnostics: readonly Diagnostic[]
}>

export const GHERKIN_EXPORT_ERROR_HTTP_STATUS = Object.freeze({
	'gherkin.unsupported_language': 400,
	'gherkin.invalid_option': 400,
	'gherkin.node_not_found': 404,
	'gherkin.node_deleted': 404,
	'gherkin.invalid_source': 422,
	'gherkin.ambiguous_step': 422,
} as const)

export type GherkinExportErrorCode = keyof typeof GHERKIN_EXPORT_ERROR_HTTP_STATUS

export class GherkinExportError extends Error {
	readonly code: GherkinExportErrorCode
	readonly diagnostics: readonly Diagnostic[]

	constructor(code: GherkinExportErrorCode, message: string, diagnostics: readonly Diagnostic[] = []) {
		super(message)
		this.name = 'GherkinExportError'
		this.code = code
		this.diagnostics = diagnostics
	}
}

const SCOPE_LABEL: Readonly<Record<GherkinScopeKind, string>> = Object.freeze({ feature: 'Feature', contract: 'Contract' })

export type GherkinExportInput = Readonly<{
	kind: GherkinScopeKind
	id: string
	language?: unknown
	/** 也輸出模型衍生的 Scenario（P1-22）：`true` 或 `'true'`；`false`、`'false'` 或省略時不輸出。 */
	derived?: unknown
	/** 衍生的覆蓋方式（`effects`、`global`），只有 `derived` 時才接受。 */
	coverage?: unknown
	/** 衍生時拿掉是其他案例前綴的案例（`true`、`'true'`、`false`、`'false'`），只有 `derived` 時才接受。 */
	compact?: unknown
}>

/** 衍生 Scenario 的選項（已經檢查過）；沒有要求衍生時是 `undefined`。 */
type DerivedRequest = Readonly<{ coverage: DerivedCoverage; compact: boolean }> | undefined

function booleanOption(name: string, value: unknown): boolean | undefined {
	if (value === undefined) return undefined
	if (value === true || value === 'true') return true
	if (value === false || value === 'false') return false
	throw new GherkinExportError('gherkin.invalid_option', `${name} is true or false.`)
}

/** 檢查衍生 Scenario 的參數（在讀變更集的權限檢查之後，和語言一樣）。 */
export function derivedRequest(input: Readonly<{ derived?: unknown; coverage?: unknown; compact?: unknown }>): DerivedRequest {
	const derived = booleanOption('derived', input.derived) === true
	const compact = booleanOption('compact', input.compact)
	if (input.coverage !== undefined && !(DERIVED_COVERAGES as readonly unknown[]).includes(input.coverage))
		throw new GherkinExportError('gherkin.invalid_option', `coverage is one of ${DERIVED_COVERAGES.join(', ')}.`)
	if (!derived && (input.coverage !== undefined || compact !== undefined))
		throw new GherkinExportError('gherkin.invalid_option', 'coverage and compact choose how model-derived Scenarios are computed; they need derived=true.')
	return derived ? { coverage: (input.coverage as DerivedCoverage | undefined) ?? 'effects', compact: compact === true } : undefined
}

/** `language` 參數：省略時是英文；不是官方的語言代碼時丟出 `gherkin.unsupported_language`。 */
export function gherkinLanguage(value: unknown): string {
	const language = value === undefined ? DEFAULT_GHERKIN_LANGUAGE : value
	if (!isGherkinLanguage(language))
		throw new GherkinExportError('gherkin.unsupported_language', `language is a Gherkin language code such as en or zh-TW (case-sensitive); ${typeof language === 'string' ? JSON.stringify(language) : 'the value'} is not one.`)
	return language
}

/**
 * 匯出一個 Feature 或 Contract 範圍內的手寫 Scenario；`derived` 時另外輸出範圍牽涉的 Lifecycle 衍生的 Scenario。`language` 不是
 * 官方的語言代碼時丟出 `gherkin.unsupported_language`，衍生的參數不對時丟出 `gherkin.invalid_option`。
 */
export async function exportGherkin(source: GherkinSource, input: GherkinExportInput): Promise<GherkinExport> {
	const language = gherkinLanguage(input.language)
	const derived = derivedRequest(input)
	const label = SCOPE_LABEL[input.kind]
	const notFound = () => new GherkinExportError('gherkin.node_not_found', `No ${label} ${input.id} in this change set.`)
	if (!isUuidV7(input.id)) throw notFound()
	const owner = await readable(() => source.collection(input.kind).read(input.id))
	if (!owner) throw notFound()
	if (owner.deleted) throw new GherkinExportError('gherkin.node_deleted', `The ${label} ${input.id} is deleted; deleted nodes are not exported (D252).`)
	const ownerIssues = validateSemanticData(input.kind, owner.id, owner.data)
	if (ownerIssues.length > 0) throw invalidSource([{ kind: input.kind, id: owner.id, issues: ownerIssues }])
	const title = (owner.data.title as string).trim()
	const scope = new Set([owner.id, ...embeddedNodes(input.kind, owner.data).filter(node => !node.deleted).map(node => node.id)])
	const skipped: Diagnostic[] = []
	const scenarios: (ScenarioData & Readonly<{ id: string }>)[] = []
	const broken: Readonly<{ kind: string; id: string; issues: readonly Diagnostic[] }>[] = []
	for (const stored of await readEach(source, 'scenario', skipped)) {
		if (stored.deleted) continue
		const targets = Array.isArray(stored.data.demonstrates) ? stored.data.demonstrates : []
		if (!targets.some(target => typeof target === 'string' && scope.has(target))) continue
		const issues = validateSemanticData('scenario', stored.id, stored.data)
		if (issues.length > 0) broken.push({ kind: 'scenario', id: stored.id, issues })
		else scenarios.push({ id: stored.id, ...(stored.data as unknown as ScenarioData) })
	}
	if (broken.length > 0) throw invalidSource(broken)
	const keywords = GHERKIN_KEYWORDS[language]!
	const ambiguous = scenarios.flatMap(scenario => ambiguousSteps(scenario.steps, keywords).map(index => ({ code: 'gherkin.ambiguous_step', path: `/steps/${index}/text`, message: `scenario ${scenario.id}: written in ${language}, this step reads back as a different keyword; reword its start or export in another language.` })))
	if (ambiguous.length > 0)
		throw new GherkinExportError('gherkin.ambiguous_step', `Some steps would read back as a different keyword in ${language} (the step text starts with the rest of a longer keyword), so the file would not mean what the Scenarios say.`, ambiguous)
	// tag 不列已軟刪除的目標（11 §2〔推得：D252〕）；範圍外、沒有刪除的目標和不存在的目標照列。
	const deleted = await deletedTargets(source, skipped)
	scenarios.sort((left, right) => compareCodeUnits(left.id, right.id))
	const tagged = scenarios.map(scenario => ({ ...scenario, demonstrates: scenario.demonstrates.filter(target => !deleted.has(target)) }))
	const files: GherkinFile[] = [{ name: `${owner.id}.feature`, content: renderFeatureFile(title, tagged, language) }]
	if (derived) files.push(...await derivedFiles(source, scopeLifecycles(input.kind, owner.data, scenarios), derived, language, skipped))
	return { language, files, diagnostics: skipped }
}

/**
 * 範圍牽涉的 Lifecycle（**RFC 沒有寫，暫照 18 §2.1 交接的展開規則**）：範圍內沒有刪除的 Rule、Clause 的錨點和決策表條件，加上
 * 這次匯出的手寫 Scenario 的 `eventPath`。依 ID 排序。
 */
function scopeLifecycles(kind: GherkinScopeKind, owner: Readonly<Record<string, unknown>>, scenarios: readonly ScenarioData[]): readonly string[] {
	const ids = new Set<string>()
	const nodes = owner[kind === 'feature' ? 'rules' : 'clauses']
	for (const node of Array.isArray(nodes) ? nodes as readonly Readonly<Record<string, unknown>>[] : []) {
		if (node.deleted === true) continue
		for (const anchor of anchorsOf(node)) ids.add(anchor.lifecycleId)
		const table = node.decisionTable as DecisionTable | undefined
		for (const condition of table?.conditions ?? []) if (isLifecycleCondition(condition)) ids.add(condition.lifecycleId)
	}
	for (const scenario of scenarios) {
		const path = eventPathOf(scenario)
		if (path) ids.add(path.lifecycleId)
	}
	return [...ids].sort(compareCodeUnits)
}

/** 每個 Lifecycle 一個衍生 Scenario 的檔案；沒有輸出的 Lifecycle 和截斷記進 `diagnostics`。 */
async function derivedFiles(source: GherkinSource, lifecycleIds: readonly string[], request: NonNullable<DerivedRequest>, language: string, diagnostics: Diagnostic[]): Promise<readonly GherkinFile[]> {
	const files: GherkinFile[] = []
	const broken: Readonly<{ kind: string; id: string; issues: readonly Diagnostic[] }>[] = []
	const ambiguous: Diagnostic[] = []
	for (const id of lifecycleIds) {
		const path = `${LIFECYCLE_DIRECTORY}/${id}.json`
		let stored: StoredResource | undefined
		try { stored = isUuidV7(id) ? await source.collection(LIFECYCLE_RESOURCE_KIND).read(id) : undefined }
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
			diagnostics.push({ code: 'gherkin.unreadable_source', path, message: `This Lifecycle file cannot be read, so its derived Scenarios were left out of the export: ${error.message}` })
			continue
		}
		if (!stored) {
			diagnostics.push({ code: 'gherkin.derived_skipped', path, message: `The Lifecycle ${id} referenced in this scope does not exist, so it has no derived Scenarios (validate reports the reference, D110).` })
			continue
		}
		if (stored.deleted) {
			diagnostics.push({ code: 'gherkin.derived_skipped', path, message: `The Lifecycle ${id} is deleted; deleted nodes are not exported (D252).` })
			continue
		}
		const rendered = renderDerivedLifecycle(id, stored.data, request, language)
		if (rendered.kind === 'invalid') {
			broken.push({ kind: LIFECYCLE_RESOURCE_KIND, id, issues: rendered.issues })
			continue
		}
		ambiguous.push(...rendered.ambiguous)
		diagnostics.push(...rendered.diagnostics.map(item => ({ ...item, path })))
		if (rendered.file) files.push(rendered.file)
	}
	if (broken.length > 0) throw invalidSource(broken)
	if (ambiguous.length > 0) throw ambiguousDerived(language, ambiguous)
	return files
}

export function ambiguousDerived(language: string, diagnostics: readonly Diagnostic[]): GherkinExportError {
	return new GherkinExportError('gherkin.ambiguous_step', `Some derived steps would read back as a different keyword in ${language} (the event title or state narrative starts with the rest of a longer keyword); reword it in the Lifecycle or export in another language.`, diagnostics)
}

/** 一個 Lifecycle 衍生 Scenario 的結果：不合法（繞過服務的檔案）、或檔案（`define()` 沒有完成時沒有檔案）加上診斷。 */
export type DerivedLifecycleRender =
	| Readonly<{ kind: 'invalid'; issues: readonly Diagnostic[] }>
	| Readonly<{
		kind: 'rendered'
		paths: DerivedPaths
		file: GherkinFile | undefined
		/** 步驟寫出來會被讀成另一個關鍵字（`gherkin.ambiguous_step`）。 */
		ambiguous: readonly Diagnostic[]
		/** `gherkin.derived_unavailable`、`gherkin.derived_truncated`、`gherkin.derived_text_missing`（位置由呼叫端補上）。 */
		diagnostics: readonly Diagnostic[]
	}>

/** 衍生一個 Lifecycle 的路徑並寫成 Gherkin（外殼的 title 和敘述當步驟文字，11 §7.5）。 */
export function renderDerivedLifecycle(lifecycleId: string, data: unknown, request: NonNullable<DerivedRequest>, language: string): DerivedLifecycleRender {
	const issues = validateLifecycleData(data)
	if (issues.length > 0) return { kind: 'invalid', issues }
	const lifecycle = data as LifecycleData
	const paths = deriveLifecyclePaths(lifecycle.model, request)
	if (paths.status === 'unavailable' && paths.reason === 'invalid')
		return { kind: 'invalid', issues: paths.findings.map(item => ({ code: 'lifecycle.model_invalid', path: item.path, message: item.message })) }
	const diagnostics: Diagnostic[] = []
	if (paths.status === 'unavailable') {
		diagnostics.push({ code: 'gherkin.derived_unavailable', path: '', message: `The Lifecycle ${lifecycleId} has no derived Scenarios: ${paths.findings[0]?.message ?? 'its model was not checked.'}` })
		return { kind: 'rendered', paths, file: undefined, ambiguous: [], diagnostics }
	}
	if (paths.status === 'truncated')
		diagnostics.push({ code: 'gherkin.derived_truncated', path: '', message: `The derived Scenarios of the Lifecycle ${lifecycleId} are truncated: ${paths.findings[0]?.message ?? ''}` })
	const { content, ambiguous, missing } = renderDerivedFeatureFile(lifecycleId, lifecycle, paths, language)
	if (missing.events.length > 0 || missing.states.length > 0)
		diagnostics.push({ code: 'gherkin.derived_text_missing', path: '', message: `Some steps of the derived Scenarios of the Lifecycle ${lifecycleId} use the identifier because the envelope has no text for it (11 §7.4): ${[...missing.events.map(event => `event ${event} (title)`), ...missing.states.map(state => `state ${state} (narrative)`)].join(', ')}.` })
	const file: GherkinFile = { name: `${lifecycleId}.derived.feature`, content, derived: { lifecycleId, digest: paths.digest, coverage: paths.coverage, compact: paths.compact, status: paths.status, cases: paths.paths.length } }
	return { kind: 'rendered', paths, file, ambiguous, diagnostics }
}

/**
 * 一條衍生路徑寫成的 Scenario（語言無關）：tag、title 和步驟。`sources` 和 `steps` 一一對應，是每一步的文字在 Lifecycle 內容裡的來源
 * （`/events/<事件>/title` 或 `/states/<狀態 key>/narrative`，JSON pointer）。
 */
export type DerivedScenario = Readonly<{ pathId: string; tags: readonly string[]; title: string; steps: readonly ScenarioStep[]; sources: readonly string[] }>

/**
 * 衍生路徑對應的 Scenario（11 §7.5〔共識：D250〕）：Given 是 e1…e(n-1) 走到的狀態的敘述，When 是 en 的 title，Then 是 en 改變的
 * 那些狀態的敘述（自我迴圈見 `derived-paths.ts`）。tag 是 `@spec:lifecycle:<Lifecycle ID>` 和 `@spec:path:<事件序列>`，不帶
 * `@spec:id:`。
 * - title 是 en 的 title；同一個事件有好幾個案例時加上「(k/n)」（**RFC 沒有寫 title**，照試作的寫法）。
 * - 外殼沒有事件 title 或狀態敘述時（整合層的診斷，11 §7.4），步驟用識別名稱代替，記進 `missing`。
 */
export function derivedScenarios(lifecycleId: string, lifecycle: LifecycleData, paths: DerivedPaths): Readonly<{ scenarios: readonly DerivedScenario[]; missing: Readonly<{ events: readonly string[]; states: readonly string[] }> }> {
	const missingEvents = new Set<string>()
	const missingStates = new Set<string>()
	const eventText = (event: string) => {
		const title = lifecycle.events?.[event]?.title?.trim()
		if (title) return title
		missingEvents.add(event)
		return event
	}
	const stateText = (key: string) => {
		const narrative = lifecycle.states?.[key]?.narrative?.trim()
		if (narrative) return narrative
		missingStates.add(key)
		return key
	}
	const eventSource = (event: string) => jsonPointer(jsonPointer('/events', event), 'title')
	const stateSource = (key: string) => jsonPointer(jsonPointer('/states', key), 'narrative')
	const counts = new Map<string, number>()
	for (const path of paths.paths) counts.set(path.events.at(-1)!, (counts.get(path.events.at(-1)!) ?? 0) + 1)
	const seen = new Map<string, number>()
	const scenarios = paths.paths.map((path): DerivedScenario => {
		const last = path.events.at(-1)!
		const index = (seen.get(last) ?? 0) + 1
		seen.set(last, index)
		const total = counts.get(last)!
		const when = eventText(last)
		return {
			pathId: path.id,
			tags: [`@spec:lifecycle:${lifecycleId}`, `@spec:path:${path.id}`],
			title: total > 1 ? `${when} (${index}/${total})` : when,
			steps: [
				...path.given.map(key => ({ keyword: 'given' as const, text: stateText(key) })),
				{ keyword: 'when' as const, text: when },
				...path.then.map(key => ({ keyword: 'then' as const, text: stateText(key) })),
			],
			sources: [...path.given.map(stateSource), eventSource(last), ...path.then.map(stateSource)],
		}
	})
	return { scenarios, missing: { events: [...missingEvents].sort(compareCodeUnits), states: [...missingStates].sort(compareCodeUnits) } }
}

/**
 * 衍生 Scenario 的 `.feature` 檔（P1-22）：版面和手寫 Scenario 的檔案相同（{@link renderFeatureFile}），`Feature:` 標頭用 Lifecycle
 * 主體的 title（一行，D253）。截斷時標頭下面多一行註解，讓只拿到檔案的測試工具也看得到。`ambiguous` 是寫出來會被讀成另一個關鍵字
 * 的步驟文字，每個來源一筆：`path` 指向 Lifecycle 外殼裡要改寫的事件 title 或狀態敘述，訊息寫出 Lifecycle 和一條用到它的路徑。
 */
export function renderDerivedFeatureFile(lifecycleId: string, lifecycle: LifecycleData, paths: DerivedPaths, language: string): Readonly<{ content: string; ambiguous: readonly Diagnostic[]; missing: Readonly<{ events: readonly string[]; states: readonly string[] }> }> {
	const keywords: GherkinKeywords = GHERKIN_KEYWORDS[language]!
	const { scenarios, missing } = derivedScenarios(lifecycleId, lifecycle, paths)
	const ambiguousBySource = new Map<string, Diagnostic>()
	for (const scenario of scenarios) {
		for (const index of ambiguousSteps(scenario.steps, keywords)) {
			const source = scenario.sources[index]!
			if (ambiguousBySource.has(source)) continue
			const what = source.endsWith('/title') ? 'event title' : 'state narrative'
			ambiguousBySource.set(source, { code: 'gherkin.ambiguous_step', path: source, message: `Lifecycle ${lifecycleId} (${LIFECYCLE_DIRECTORY}/${lifecycleId}.json): written in ${language}, the ${what} "${scenario.steps[index]!.text}" at ${source} reads back as a different keyword in derived steps (for example on the path ${scenario.pathId}); reword it in the Lifecycle or export in another language.` })
		}
	}
	const ambiguous = [...ambiguousBySource.values()]
	const header = language === DEFAULT_GHERKIN_LANGUAGE ? [] : [`# language: ${language}`]
	const notice = paths.status === 'truncated' ? [`  # Truncated: only ${paths.paths.length} derived case(s) are listed; ${paths.reason === 'cases' ? (paths.compact ? 'the case limit was reached before compaction' : 'the coverage needs more than the case limit') : 'deriving did not finish within the check budget'} (11 §7.5).`] : []
	const blocks = scenarios.map(scenario => [
		...scenario.tags.map(tag => `  ${tag}`),
		`  ${keywords.scenario}: ${scenario.title}`,
		...renderSteps(scenario.steps, keywords),
	].join('\n'))
	const content = `${[...header, `${keywords.feature}: ${lifecycle.subject.title.trim()}`, ...notice, blocks.join('\n\n')].filter(part => part !== '').join('\n')}\n`
	return { content, ambiguous, missing }
}

/**
 * 寫出來會被讀成別的關鍵字的步驟位置：關鍵字加上步驟文字開頭剛好是另一個更長的步驟關鍵字（`GherkinKeywords.longer`）時，
 * parser 用最長的關鍵字比對，步驟種類和文字都會變。
 */
export function ambiguousSteps(steps: ScenarioData['steps'], keywords: GherkinKeywords): readonly number[] {
	const result: number[] = []
	let previous: StepKeyword | undefined
	steps.forEach((step, index) => {
		const type = step.keyword === previous ? 'and' : step.keyword
		previous = step.keyword
		const line = `${keywords[type]}${step.text.trim()}`
		if ((keywords.longer?.[type] ?? []).some(longer => line.startsWith(longer))) result.push(index)
	})
	return result
}

/** 一種集合裡的資源，逐一讀；讀不懂的檔案略過，記進 `skipped`（只有列不出集合時整個匯出拒絕）。 */
async function readEach(source: GherkinSource, kind: SemanticResourceKind, skipped: Diagnostic[]): Promise<readonly StoredResource[]> {
	const collection = source.collection(kind)
	const result: StoredResource[] = []
	for (const id of await readable(() => collection.ids())) {
		try {
			const stored = await collection.read(id)
			if (stored) result.push(stored)
		}
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
			skipped.push({ code: 'gherkin.unreadable_source', path: `${SEMANTIC_DIRECTORIES[kind]}/${id}.json`, message: `This file cannot be read, so it was left out of the export: ${error.message}` })
		}
	}
	return result
}

/** 已軟刪除的 Feature、Contract，和它們裡面的 Rule、Clause；沒有刪除的 Feature、Contract 裡已刪除的 Rule、Clause（D58、D252）。 */
async function deletedTargets(source: GherkinSource, skipped: Diagnostic[]): Promise<ReadonlySet<string>> {
	const deleted = new Set<string>()
	for (const kind of ['feature', 'contract'] as const) {
		for (const stored of await readEach(source, kind, skipped)) {
			if (stored.deleted) deleted.add(stored.id)
			for (const node of embeddedNodes(kind, stored.data)) {
				if (stored.deleted || node.deleted) deleted.add(node.id)
			}
		}
	}
	return deleted
}

/**
 * 產生 `.feature` 檔的內容（Scenario 已經排好順序、內容已經檢查過）。英文以外的語言第一行是 `# language: <代碼>`：Gherkin
 * 的 parser 和測試工具照這一行選關鍵字的語言，沒有這一行就當成英文。英文不寫這一行（parser 的預設，也和 spec-tool 相同）。
 */
export function renderFeatureFile(title: string, scenarios: readonly (ScenarioData & Readonly<{ id: string }>)[], language: string): string {
	const keywords: GherkinKeywords = GHERKIN_KEYWORDS[language]!
	const header = language === DEFAULT_GHERKIN_LANGUAGE ? [] : [`# language: ${language}`]
	const blocks = scenarios.map(scenario => [
		`  @spec:id:${scenario.id}`,
		...[...scenario.demonstrates].sort(compareCodeUnits).map(target => `  @spec:demonstrates:${target}`),
		`  ${keywords.scenario}: ${scenario.title.trim()}`,
		...renderSteps(scenario.steps, keywords),
	].join('\n'))
	return `${[...header, `${keywords.feature}: ${title.trim()}`, blocks.join('\n\n')].filter(part => part !== '').join('\n')}\n`
}

function renderSteps(steps: ScenarioData['steps'], keywords: GherkinKeywords): string[] {
	let previous: StepKeyword | undefined
	return steps.map((step) => {
		const keyword = step.keyword === previous ? keywords.and : keywords[step.keyword]
		previous = step.keyword
		return `    ${keyword}${step.text.trim()}`
	})
}

function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0
}

/** 範圍本身讀不懂、或集合列不出來時匯出拒絕，帶儲存引擎的診斷。 */
async function readable<T>(read: () => Promise<T>): Promise<T> {
	try { return await read() }
	catch (error) {
		if (!(error instanceof PersistenceError)) throw error
		throw new GherkinExportError('gherkin.invalid_source', `A semantic file cannot be read, so the export would be incomplete: ${error.message}`, error.diagnostics.length > 0 ? error.diagnostics : [{ code: error.code, path: '', message: error.message }])
	}
}

function invalidSource(nodes: readonly Readonly<{ kind: string; id: string; issues: readonly Diagnostic[] }>[]): GherkinExportError {
	const diagnostics = nodes.flatMap(node => node.issues.map(issue => ({ ...issue, message: `${node.kind} ${node.id}: ${issue.message}` })))
	return new GherkinExportError('gherkin.invalid_source', `${nodes.map(node => `The ${node.kind} ${node.id}`).join(', ')} ${nodes.length > 1 ? 'are' : 'is'} not valid (changed outside specdesk?), so the export would be incomplete; run validate.`, diagnostics)
}

