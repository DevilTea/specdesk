import { isUuidV7 } from '../../domain/uuid-v7'
import { jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { StoredResource } from '../../persistence/file-native'
import { anchorsOf, isLifecycleAnchor } from './anchors'
import { LIFECYCLE_DIRECTORY, SEMANTIC_DIRECTORIES } from './collections'
import { decisionTableReferences } from './decision-table'
import { DERIVED_COVERAGES, deriveLifecyclePaths, type DerivedCoverage, type DerivedPaths, type DerivedPathsStatus } from './derived-paths'
import { eventPathOf } from './event-path'
import type { StoredExamples } from './examples'
import { exampleColumnInfo, storedToSchemaValue, type ExampleColumnInfo, type ExampleLifecycleLookup } from './examples-columns'
import { ExpressionWorld } from './expression-world'
import { operationUnderTest } from './operation-under-test'
import { DEFAULT_GHERKIN_LANGUAGE, GHERKIN_KEYWORDS, isGherkinLanguage, type GherkinKeywords } from './gherkin-keywords'
import { lifecycleElementIdOfName, validateLifecycleElements } from './lifecycle-elements'
import { lifecycleKeyViewPath } from './lifecycle-key-view'
import { lifecycleModelOf, type LifecycleModel } from './lifecycle-model'
import type { StoredScalarType } from './noun-type'
import { lifecyclePathTag } from './lifecycle-path-tag'
import { FragmentDisplay } from './fragment-display'
import type { Fragment } from './fragments'
import { fragmentSlots, LIFECYCLE_RESOURCE_KIND, RULE_PARENT_FIELD, SCENARIO_SECTIONS, validateSemanticData, type ScenarioData, type ScenarioSection, type SemanticResourceKind } from './schema'

/**
 * Gherkin 的最小匯出（P1-06、F-01；11 §2「第 1 階段的最小匯出」，D59、D66、D250、D336）。
 *
 * - 範圍是一個 Feature（D336 之後沒有 Contract），產生一個 `.feature` 檔；`Feature:` 標頭用 Feature 的 title。
 * - 內容是 `demonstrates` 範圍內的手寫 Scenario：範圍是 Feature 本身和它沒有刪除的 Rule（`parent` 是這個 Feature 的 Rule，D321；
 *   匯出預設排除已刪除的節點）。只指向已刪除的 Rule 的 Scenario 不在範圍內；已軟刪除的 Scenario 不列出。
 * - 每個 Scenario 前面是 `@spec:id:<id>`，接著每個 `demonstrates` 目標一個 `@spec:demonstrates:<id>`，依 ID 排序；只有這兩種
 *   tag，寫法和 spec-tool 相同（`src/v1/scenario.ts` 的 `renderMetadata`）。已軟刪除的目標（Feature 和實際上已刪除的 Rule：自己帶
 *   刪除標記，或所屬的 Feature 已軟刪除）不列；範圍以外、沒有刪除的目標照列（11 §2〔推得：D252〕），不存在的目標也照列（之後由 validate 標出）。
 * - 版面照 spec-tool 產生的檔案：標頭後面直接接第一個 Scenario，Scenario 之間空一行；tag 和 `Scenario:` 縮排 2 格、步驟縮排
 *   4 格，結尾有換行。Scenario 依 ID（UUIDv7，建立的順序）排序，同樣的內容一律產生同樣的位元組。
 * - 關鍵字語言是參數，預設英文，只接受 Gherkin 官方支援的語言代碼（`gherkin-keywords.ts`）；英文以外的檔案第一行是
 *   `# language: <代碼>`（{@link renderFeatureFile}）。Scenario 的步驟存在 `given`、`when`、`then` 三段（11 §2〔推得：D331〕），段落
 *   不帶語言（D66）：每一段的第一步用那一段的關鍵字，其餘用 And（11 §2〔推得：D66、D331〕；spec-tool 匯出時每一步都寫自己的關鍵字，
 *   讀進來時才接受 And、But）。沒有前提時不寫 Given。不會產生 But。
 * - **步驟的文字**（F-06）：片段陣列照讀取的顯示（`fragment-display.ts`，D258）接成一行：文字片段原樣，名詞的引用換成名詞的 `title`。
 *   名詞已軟刪除時照樣用它的 `title`（已刪除的目標只警告，D110）；不存在時寫 ID，和不存在的 `demonstrates` 目標照列一樣由 validate
 *   標出；種類不對時是它的顯示文字（11 §2〔推得：D110、D250、D258〕）。讀不懂的名詞檔寫 ID，照 P1-06 讀不懂的檔案的處理列在
 *   `diagnostics`（`gherkin.unreadable_source`）。接起來的步驟不是一行時（引用目標的顯示文字有換行：步驟引用了 title 可以多行的
 *   Story 這種種類不對的目標，或繞過服務改成多行的名詞 `title`）整個匯出拒絕（`gherkin.invalid_source`），和範圍內的 Scenario 不合法
 *   一樣，不產生讀回來不同的檔案（11 §2「一行」〔推得：D165、D250、D331〕）。
 * - title 和步驟文字去掉前後的空白（parser 讀的時候也會去掉），所以匯出的檔案讀回來的文字和寫出去的相同。
 * - **例子表**（W-03f；11 §2「例子表的列是例外」〔共識：D321〕、「值的佔位」〔推得：D250、D328〕，D312）：有例子表的 Scenario 不匯出自己，每一列匯出成一個
 *   Scenario：tag 是 `@spec:id:<列 ID>`、`@spec:examples:<Scenario ID>` 和 Scenario 的 `@spec:demonstrates:`；標題是 `<Scenario 的 title>（<列的 title>）`，
 *   沒有 `title` 時是 `<Scenario 的 title>（k/n）`（照列的順序）；步驟裡的值佔位換成這一列的值。值的寫法是實作細節（設計第三版 §2.5）：數值照存放的
 *   十進位字串，boolean 是 `true`、`false`，enum 寫傳輸值，狀態寫 `key`，list 和範例資料寫成一行的 JSON（list 的欄位用 `key`，D333、D358）。仍然沒有
 *   Outline 和表格（D312 第 1 點）。
 * - 步驟寫出來會被讀成另一個更長的關鍵字時（例如 `ht` 的 When `Lè ` 接上以 `sa a ` 開頭的文字，會讀成 Then 的
 *   `Lè sa a `）拒絕匯出（`gherkin.ambiguous_step`，帶步驟的位置），不產生讀回來意思不同的檔案（{@link ambiguousSteps}）。
 *
 * 步驟的三段在結構上就是合法的順序（D331），正常情況下匯出不會遇到不合法的內容。繞過服務修改的檔案：
 * - 範圍本身（Feature 和它的 Rule）讀不懂或不合法，或範圍內的 Scenario 讀得懂但不合法：整個匯出拒絕（`gherkin.invalid_source`），
 *   給測試工具的檔案不會少了 Scenario；
 * - 讀不懂的 Scenario、Feature、Rule 檔案不擋匯出（一個壞掉的檔案不擋其他資源，D110），但列在回應的 `diagnostics`
 *   （`gherkin.unreadable_source`），不默默略過。
 *
 * Feature 的 title 只能一行，寫入時就拒絕多行（D253），所以 `Feature:` 標頭一定是一行；繞過服務改成多行的檔案
 * 照上面的規則不通過內容檢查，回 `gherkin.invalid_source`。
 *
 * 長期分支上的內容等交接（P1-16）需要讀 Git 物件時一起做（11 §2〔推得：D250〕），第 1 階段只從變更集讀。
 *
 * **模型衍生的 Scenario**（P1-22；11 §2「由參數另外要求，輸出成另一個檔案」、§7.5，D231、D250）：`derived` 為 true 時，在手寫
 * Scenario 的檔案之後，範圍牽涉的每個 Lifecycle 各加一個檔案 `<Lifecycle ID>.derived.feature`（{@link renderDerivedFeatureFile}）。
 * - 範圍牽涉的 Lifecycle（照 18 §2.1 交接的展開規則〔共識：D285〕）：範圍內沒有刪除的 Rule 的錨點和
 *   決策表條件引用的 Lifecycle，加上這次匯出的手寫 Scenario 的 `eventPath` 引用的 Lifecycle；依 ID 排序。
 * - 不存在、已軟刪除（D252）的 Lifecycle 不輸出，列在 `diagnostics`（`gherkin.derived_skipped`）；讀不懂的檔案照上面的規則列
 *   `gherkin.unreadable_source`。內容不合法（繞過服務的修改）時整個匯出拒絕（`gherkin.invalid_source`），和手寫 Scenario
 *   一樣不產生少了 Scenario 的檔案。
 * - `define()` 沒有完成時沒有路徑（`gherkin.derived_unavailable`，不輸出檔案）；案例數或檢查預算超過上限時輸出已經衍生的案例，
 *   檔案裡和 `diagnostics` 都標明截斷（`gherkin.derived_truncated`，11 §7.5）。
 * - 覆蓋方式（`coverage`，預設 `effects`）和 `compact` 照 `derived-paths.ts`。只有 `derived` 為 true 時才接受這兩個參數。
 * - 步驟寫出來會被讀成另一個關鍵字時，和手寫 Scenario 一樣拒絕（`gherkin.ambiguous_step`）。
 */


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
	 * 讀不懂的 Feature、Rule 可能是已刪除的目標。明確列出來，不默默少掉。衍生的 Scenario 另外有 `gherkin.derived_*`：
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

export type GherkinExportInput = Readonly<{
	/** 範圍的 Feature。 */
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
 * 匯出一個 Feature 範圍內的手寫 Scenario；`derived` 時另外輸出範圍牽涉的 Lifecycle 衍生的 Scenario。`language` 不是
 * 官方的語言代碼時丟出 `gherkin.unsupported_language`，衍生的參數不對時丟出 `gherkin.invalid_option`。
 */
export async function exportGherkin(source: GherkinSource, input: GherkinExportInput): Promise<GherkinExport> {
	const language = gherkinLanguage(input.language)
	const derived = derivedRequest(input)
	const notFound = () => new GherkinExportError('gherkin.node_not_found', `No Feature ${input.id} in this change set.`)
	if (!isUuidV7(input.id)) throw notFound()
	const owner = await readable(() => source.collection('feature').read(input.id))
	if (!owner) throw notFound()
	if (owner.deleted) throw new GherkinExportError('gherkin.node_deleted', `The Feature ${input.id} is deleted; deleted nodes are not exported (D252).`)
	// 只因 A 級和 11 §2 寫明匯出要擋的例子列缺值拒絕（`grades.ts` 的 `'export'`，21 §4〔共識：D472〕）；其他 B 級（例如單位錯誤）由 validate 擋 merge，
	// 不擋匯出。
	const ownerIssues = validateSemanticData('feature', owner.data, { scope: 'export' })
	if (ownerIssues.length > 0) throw invalidSource([{ kind: 'feature', id: owner.id, issues: ownerIssues }])
	const title = (owner.data.title as string).trim()
	const skipped: Diagnostic[] = []
	const rules = await readEach(source, 'rule', skipped)
	const own = rules.filter(rule => !rule.deleted && rule.data[RULE_PARENT_FIELD] === owner.id).sort((left, right) => compareCodeUnits(left.id, right.id))
	const broken: Readonly<{ kind: string; id: string; issues: readonly Diagnostic[] }>[] = []
	for (const rule of own) {
		const issues = validateSemanticData('rule', rule.data, { scope: 'export' })
		if (issues.length > 0) broken.push({ kind: 'rule', id: rule.id, issues })
	}
	if (broken.length > 0) throw invalidSource(broken)
	const scope = new Set([owner.id, ...own.map(rule => rule.id)])
	const scenarios: (ScenarioData & Readonly<{ id: string }>)[] = []
	for (const stored of await readEach(source, 'scenario', skipped)) {
		if (stored.deleted) continue
		const targets = Array.isArray(stored.data.demonstrates) ? stored.data.demonstrates : []
		if (!targets.some(target => typeof target === 'string' && scope.has(target))) continue
		const issues = validateSemanticData('scenario', stored.data, { scope: 'export' })
		if (issues.length > 0) broken.push({ kind: 'scenario', id: stored.id, issues })
		else scenarios.push({ id: stored.id, ...(stored.data as unknown as ScenarioData) })
	}
	if (broken.length > 0) throw invalidSource(broken)
	const rendered = await renderScenarioSteps(source, scenarios, skipped, await exampleValues(source, scenarios, rules, skipped))
	const keywords = GHERKIN_KEYWORDS[language]!
	const ambiguous = rendered.flatMap(scenario => ambiguousSteps(scenario.steps, keywords).map(index => ({ code: 'gherkin.ambiguous_step', path: scenario.steps[index]!.path, message: `scenario ${scenario.id}: written in ${language}, this step reads back as a different keyword; reword its start or export in another language.` })))
	if (ambiguous.length > 0)
		throw new GherkinExportError('gherkin.ambiguous_step', `Some steps would read back as a different keyword in ${language} (the step text starts with the rest of a longer keyword), so the file would not mean what the Scenarios say.`, ambiguous)
	// tag 不列已軟刪除的目標（11 §2〔推得：D252〕）；範圍外、沒有刪除的目標和不存在的目標照列。
	const deleted = await deletedTargets(source, rules, skipped)
	rendered.sort((left, right) => compareCodeUnits(left.id, right.id))
	const tagged = rendered.map(scenario => ({ ...scenario, demonstrates: scenario.demonstrates.filter(target => !deleted.has(target)) }))
	const files: GherkinFile[] = [{ name: `${owner.id}.feature`, content: renderFeatureFile(title, tagged, language) }]
	if (derived) files.push(...await derivedFiles(source, scopeLifecycles(own.map(rule => rule.data), scenarios), derived, language, skipped))
	return { language, files, diagnostics: skipped }
}

/** 匯出的一步：段落（匯出時的關鍵字種類）和接成一行之前的文字；手寫 Scenario 另外帶它在 Scenario 裡的位置。 */
export type RenderedStep = Readonly<{ keyword: ScenarioSection; text: string }>

/**
 * 準備寫成 Gherkin 的手寫 Scenario：步驟照 `given`、`when`、`then` 排好、文字已經接好（{@link renderScenarioSteps}）。例子表的一列（W-03f）的 `id` 是
 * 列 ID，`examples` 是它的 Scenario ID。
 */
export type RenderedScenario = Readonly<{ id: string; examples?: string; title: string; demonstrates: readonly string[]; steps: readonly (RenderedStep & Readonly<{ path: string }>)[] }>

/** 例子表的值怎麼寫成步驟文字（W-03f，見檔頭）：欄 ID → 這一列的值 → 文字。 */
type ExampleValueText = (scenario: string, column: string, value: unknown) => string

/**
 * 例子表的值寫成文字要讀的內容（W-03f）：名詞、Rule、Feature（欄的型別）、Lifecycle（狀態的 `key`）和範例資料（值）。讀不懂的檔案記進 `skipped`
 * （`gherkin.unreadable_source`），那些欄的值照存放的寫法（ID）。
 */
async function exampleValues(source: GherkinSource, scenarios: readonly (ScenarioData & Readonly<{ id: string }>)[], rules: readonly StoredResource[], skipped: Diagnostic[]): Promise<ExampleValueText> {
	const withExamples = scenarios.filter(scenario => scenario.examples !== undefined)
	if (withExamples.length === 0) return (_scenario, _column, value) => String(value)
	const resources = [
		...(await readEach(source, 'noun', skipped)).map(item => ({ kind: 'noun', id: item.id, deleted: item.deleted, data: item.data })),
		...rules.map(item => ({ kind: 'rule', id: item.id, deleted: item.deleted, data: item.data })),
		...(await readEach(source, 'feature', skipped)).map(item => ({ kind: 'feature', id: item.id, deleted: item.deleted, data: item.data })),
		// 受測的操作（D464）：結果欄的值寫結果的 `code`（比照 enum 寫傳輸值），after 欄的型別是名詞的型別。
		...(await readEach(source, 'operation', skipped)).map(item => ({ kind: 'operation', id: item.id, deleted: item.deleted, data: item.data })),
	]
	const world = new ExpressionWorld(resources)
	const lifecycles = new Map<string, Readonly<{ deleted: boolean; model?: LifecycleModel }>>()
	const fixtures = new Map<string, unknown>()
	for (const scenario of withExamples) {
		const examples = scenario.examples as StoredExamples
		for (const column of examples.inputs) {
			const id = (column.source as Readonly<{ lifecycleId?: string }>).lifecycleId
			if (id === undefined || lifecycles.has(id)) continue
			try {
				const stored = await source.collection(LIFECYCLE_RESOURCE_KIND).read(id)
				const model = stored ? lifecycleModelOf(stored.data) : undefined
				if (stored) lifecycles.set(id, { deleted: stored.deleted, ...(model ? { model } : {}) })
			}
			catch (error) {
				if (!(error instanceof PersistenceError)) throw error
				skipped.push({ code: 'gherkin.unreadable_source', path: `${LIFECYCLE_DIRECTORY}/${id}.json`, message: 'This Lifecycle file cannot be read, so the state values of an examples table show their IDs; it was changed outside specdesk.' })
			}
		}
		for (const row of examples.rows) {
			for (const value of Object.values(row.values)) {
				const fixture = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Readonly<{ fixture?: string }>).fixture : undefined
				if (fixture === undefined || fixtures.has(fixture)) continue
				try { fixtures.set(fixture, (await source.collection('fixture').read(fixture))?.data.value) }
				catch (error) {
					if (!(error instanceof PersistenceError)) throw error
					skipped.push({ code: 'gherkin.unreadable_source', path: `fixtures/${fixture}.json`, message: 'This example data file cannot be read, so the rows that use it show its ID; it was changed outside specdesk.' })
				}
			}
		}
	}
	const lookup: ExampleLifecycleLookup = id => lifecycles.get(id)
	const infos = new Map<string, ExampleColumnInfo>()
	for (const scenario of withExamples) {
		const examples = scenario.examples as StoredExamples
		const operation = operationUnderTest(scenario as unknown as JsonObject, id => world.operation(id)).id
		for (const column of [...examples.inputs, ...examples.expects]) infos.set(`${scenario.id}\u0000${column.id}`, exampleColumnInfo(column.source, world, lookup, operation))
	}
	return (scenario, column, value) => {
		const info = infos.get(`${scenario}\u0000${column}`)
		if (typeof value === 'object' && value !== null && !Array.isArray(value) && typeof (value as Readonly<{ fixture?: unknown }>).fixture === 'string') {
			const id = (value as Readonly<{ fixture: string }>).fixture
			return fixtures.get(id) === undefined ? id : JSON.stringify(fixtures.get(id))
		}
		const type = info?.type
		// 沒給（D498 (1)）：和資料契約的寫法相同。
		if (value === null) return 'null'
		if (info?.kind === 'outcome' && typeof value === 'string') return world.outcome(value)?.outcome.code ?? value
		// list、`record` 和集合（D466）寫成 JSON：欄位用 `key`，enum 和集合的值用傳輸值。
		if (type?.type === 'list' || type?.type === 'record' || type?.type === 'set') return JSON.stringify(storedToSchemaValue(value, type, world.universe, world.lists))
		if (type?.type === 'states') return typeof value === 'string' ? info?.model?.keyOf(value) ?? value : String(value)
		if (typeof value === 'string' && isUuidV7(value)) return type?.type === 'enum' ? String(storedToSchemaValue(value, type as StoredScalarType, world.universe)) : world.enumValue(value)?.value ?? value
		return typeof value === 'string' || typeof value === 'boolean' ? String(value) : JSON.stringify(value)
	}
}

const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/u

/**
 * Scenario 第一列例子填好值的步驟（Workbench 的閱讀模式，11 §6〔共識：D435 (5)〕）：值的寫法和匯出那一列相同。沒有例子表、沒有列、
 * 格式不對或接起來不是一行時是 `undefined`（畫面改用欄名的步驟）。
 */
export async function firstExampleRowSteps(source: GherkinSource, scenario: Readonly<{ id: string; data: JsonObject }>): Promise<Readonly<{ row: Readonly<{ id: string; title?: string }>; steps: Readonly<Record<ScenarioSection, readonly string[]>>; values: Readonly<Record<string, string>>; flags: Readonly<Record<string, boolean | null>> }> | undefined> {
	if (validateSemanticData('scenario', scenario.data).length > 0) return undefined
	const stored = scenario.data as unknown as ScenarioData
	const first = stored.examples?.rows[0]
	if (!stored.examples || !first) return undefined
	const data = { ...stored, id: scenario.id, examples: { ...stored.examples, rows: [first] } }
	const skipped: Diagnostic[] = []
	let rendered: readonly RenderedScenario[]
	const exampleText = await exampleValues(source, [data], await readEach(source, 'rule', skipped), skipped)
	try {
		rendered = await renderScenarioSteps(source, [data], skipped, exampleText)
	}
	catch (error) {
		if (error instanceof GherkinExportError) return undefined
		throw error
	}
	const steps = rendered[0]?.steps ?? []
	const section = (name: ScenarioSection) => steps.filter(step => step.keyword === name).map(step => step.text)
	// 步驟裡每個值的佔位在這一列的值（以欄 ID 為 key），畫面把步驟分段時用（D435 (6)）。
	// 值是 boolean 的佔位另外記在 `flags`，畫面寫成「是／否」（匯出照樣是 `true`、`false`）；沒給（D498 (1)）是 null，畫面寫成「沒有值」（匯出是 `null`）。
	const values: Record<string, string> = {}
	const flags: Record<string, boolean | null> = {}
	for (const name of SCENARIO_SECTIONS) {
		for (const step of stored[name]) {
			for (const fragment of step.text) {
				if (!('value' in fragment)) continue
				const raw: unknown = Object.hasOwn(first.values, fragment.value) ? first.values[fragment.value] : first.expect[fragment.value]
				values[fragment.value] = exampleText(scenario.id, fragment.value, raw)
				if (typeof raw === 'boolean' || raw === null) flags[fragment.value] = raw
			}
		}
	}
	return { row: { id: first.id, ...(first.title === undefined ? {} : { title: first.title }) }, steps: { given: section('given'), when: section('when'), then: section('then') }, values, flags }
}

/**
 * 手寫 Scenario 的步驟接成文字（見檔頭「步驟的文字」）：引用的名詞一次讀完（`FragmentDisplay`），讀不懂的檔案記進 `skipped`
 * （`gherkin.unreadable_source`）。接起來不是一行的步驟讓整個匯出拒絕（`gherkin.invalid_source`）。
 */
async function renderScenarioSteps(source: GherkinSource, scenarios: readonly (ScenarioData & Readonly<{ id: string }>)[], skipped: Diagnostic[], exampleText: ExampleValueText): Promise<RenderedScenario[]> {
	const unreadable: Diagnostic[] = []
	const display = new FragmentDisplay(source, unreadable)
	await display.load(scenarios.flatMap(scenario => fragmentSlots('scenario', scenario).map(slot => slot.value)))
	for (const item of unreadable) {
		if (!skipped.some(entry => entry.path === item.path)) skipped.push({ code: 'gherkin.unreadable_source', path: item.path, message: 'This file cannot be read, so the steps that refer to it show its ID instead of its title; it was changed outside specdesk.' })
	}
	const multiline: Diagnostic[] = []
	const render = (scenario: ScenarioData & Readonly<{ id: string }>, valueText?: (column: string) => string, row?: string) => SCENARIO_SECTIONS.flatMap(section => scenario[section].map((step, index) => {
		const rendered = { keyword: section, text: display.show(step.text, valueText).text, path: `/${section}/${index}/text` }
		if (LINE_BREAK.test(rendered.text)) {
			// 例子列的值有換行字元（例如 text 欄的值寫了 U+2028，或列用的範例資料的字串）：指出是哪一列、哪個欄的值，不說成步驟的文字（W-03f）。
			const culprits = valueText ? step.text.flatMap(fragment => 'value' in fragment && LINE_BREAK.test(valueText(fragment.value)) ? [fragment.value] : []) : []
			const reason = culprits.length > 0
				? `in the row ${row}, the value of the column ${[...new Set(culprits)].join(', ')} has a line break, so the step would not be one line; fix the value in that examples row (or the string in the example data the row uses).`
				: `${multilineReason(step.text, display)} Run validate (11 §2).`
			multiline.push({ code: 'semantic.invalid_value', path: rendered.path, message: `scenario ${scenario.id}: ${reason}` })
		}
		return rendered
	}))
	const rendered = scenarios.flatMap((scenario): RenderedScenario[] => {
		const examples = scenario.examples
		if (!examples) return [{ id: scenario.id, title: scenario.title, demonstrates: scenario.demonstrates, steps: render(scenario) }]
		// 例子表的每一列一個 Scenario（W-03f，見檔頭）：值的佔位換成這一列的值。
		const total = examples.rows.length
		return examples.rows.map((row, index) => {
			const cell = (column: string) => Object.hasOwn(row.values, column) ? row.values[column] : row.expect[column]
			const steps = render(scenario, column => exampleText(scenario.id, column, cell(column)), row.id)
			return { id: row.id, examples: scenario.id, title: `${scenario.title.trim()}（${row.title?.trim() ?? `${index + 1}/${total}`}）`, demonstrates: scenario.demonstrates, steps }
		})
	})
	if (multiline.length > 0) throw new GherkinExportError('gherkin.invalid_source', 'Some steps would not be a single line, so the file would not read back as written; run validate.', multiline)
	return rendered
}

/**
 * 接起來不是一行的原因：文字片段在寫入時就不能有換行，所以是引用目標的顯示文字有換行。目標是名詞時 title 被繞過服務改成多行；
 * 目標不是名詞（例如 title 可以多行的 Story）時是種類不對，validate 報 error（11 §2「一行」〔推得：D165、D250、D331〕）。
 */
function multilineReason(fragments: readonly Fragment[], display: FragmentDisplay): string {
	const culprits = fragments.flatMap(fragment => 'ref' in fragment ? [{ id: fragment.ref, shown: display.resolve(fragment.ref) }] : []).filter(item => LINE_BREAK.test(item.shown.display))
	const named = [...new Map(culprits.map(item => [item.id, item])).values()]
	if (named.length === 0) return 'this step has a line break in its text (changed outside specdesk?).'
	const parts = named.map(item => item.shown.kind === 'noun' ? `the noun ${item.id}, whose title has a line break (changed outside specdesk?)` : `the ${item.shown.kind ?? 'node'} ${item.id}, whose display text has a line break; a step refers only to nouns, so validate reports this reference as an error`)
	return `this step is more than one line once its references are filled in: it refers to ${parts.join(', and ')}.`
}

/**
 * 範圍牽涉的 Lifecycle（照 18 §2.1 交接的展開規則，D285）：範圍內沒有刪除的 Rule 的錨點和決策表的 Lifecycle 欄，加上
 * 這次匯出的手寫 Scenario 的 `eventPath`。依 ID 排序。
 */
function scopeLifecycles(rules: readonly Readonly<Record<string, unknown>>[], scenarios: readonly ScenarioData[]): readonly string[] {
	const ids = new Set<string>()
	for (const node of rules) {
		for (const anchor of anchorsOf(node)) if (isLifecycleAnchor(anchor)) ids.add(anchor.lifecycleId)
		for (const reference of decisionTableReferences(node.decisionTable)) if (reference.kind === 'lifecycle') ids.add(reference.target)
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

/**
 * 衍生一個 Lifecycle 的路徑並寫成 Gherkin（公開事件的 title 和狀態的敘述當步驟文字，11 §7.5）。`data` 是存放的元素格式；路徑在 ID 名稱
 * 模式編譯的 Config 上算（D337），改 `key` 不改變路徑和 `@spec:path:`（D338）。
 */
export function renderDerivedLifecycle(lifecycleId: string, data: unknown, request: NonNullable<DerivedRequest>, language: string): DerivedLifecycleRender {
	const model = lifecycleModelOf(data)
	if (!model) return { kind: 'invalid', issues: validateLifecycleElements(data) }
	const paths = deriveLifecyclePaths(model.compiled.config, request)
	if (paths.status === 'unavailable' && paths.reason === 'invalid')
		return { kind: 'invalid', issues: paths.findings.map(item => ({ code: 'lifecycle.model_invalid', path: lifecycleKeyViewPath(model.doc)(model.compiled.locateDataPointer(item.path).pointer), message: item.message })) }
	const diagnostics: Diagnostic[] = []
	if (paths.status === 'unavailable') {
		diagnostics.push({ code: 'gherkin.derived_unavailable', path: '', message: `The Lifecycle ${lifecycleId} has no derived Scenarios: ${paths.findings[0]?.message ?? 'its model was not checked.'}` })
		return { kind: 'rendered', paths, file: undefined, ambiguous: [], diagnostics }
	}
	if (paths.status === 'truncated')
		diagnostics.push({ code: 'gherkin.derived_truncated', path: '', message: `The derived Scenarios of the Lifecycle ${lifecycleId} are truncated: ${paths.findings[0]?.message ?? ''}` })
	const { content, ambiguous, missing } = renderDerivedFeatureFile(lifecycleId, model, paths, language)
	if (missing.events.length > 0 || missing.states.length > 0)
		diagnostics.push({ code: 'gherkin.derived_text_missing', path: '', message: `Some steps of the derived Scenarios of the Lifecycle ${lifecycleId} use the key because the Lifecycle has no text for it (11 §7.4): ${[...missing.events.map(event => `event ${event} (title)`), ...missing.states.map(state => `state ${state} (narrative)`)].join(', ')}.` })
	const file: GherkinFile = { name: `${lifecycleId}.derived.feature`, content, derived: { lifecycleId, digest: paths.digest, coverage: paths.coverage, compact: paths.compact, status: paths.status, cases: paths.paths.length } }
	return { kind: 'rendered', paths, file, ambiguous, diagnostics }
}

/**
 * 一條衍生路徑寫成的 Scenario（語言無關）：tag、title 和步驟。`pathId` 是 `@spec:path:` 的摘要（D338、D348）。`sources` 和 `steps` 一一
 * 對應，是每一步的文字在存放格式裡的來源（公開事件元素的 `title`、狀態元素的 `narrative`，JSON pointer）。
 */
export type DerivedScenario = Readonly<{ pathId: string; tags: readonly string[]; title: string; steps: readonly RenderedStep[]; sources: readonly string[] }>

/**
 * 衍生路徑對應的 Scenario（11 §7.5〔共識：D250〕）：Given 是 e1…e(n-1) 走到的狀態的敘述，When 是 en 的 title，Then 是 en 改變的
 * 那些狀態的敘述（自我迴圈見 `derived-paths.ts`）。tag 是 `@spec:lifecycle:<Lifecycle ID>` 和 `@spec:path:<摘要>`（D338、D348：
 * `lifecycleId` 和事件 ID 序列的摘要，`lifecycle-path-tag.ts`），不帶 `@spec:id:`。
 * - title 是 en 的 title；同一個事件有好幾個案例時加上「(k/n)」〔共識：D284〕。
 * - 同一台 FSM 被好幾個 member 使用時，狀態的敘述共用，前面加上 member 的 title（沒有 title 時用 `key`），例如「第二段：已完成」
 *   （11 §7.2〔推得：D323〕）。「好幾個」照 member 路徑算：一台 FSM 只被一個合成使用、那個合成又被兩個 member 使用時，FSM 也出現在兩條
 *   路徑上；前綴寫整條 member 路徑的 title，以「／」連接（例如「第一段／審核：已完成」），只看最內層的 member 會分不出來〔推得：D323〕。
 * - 沒有事件 title 或狀態敘述時（整合層的診斷，11 §7.4），步驟用元素的 `key` 代替（狀態寫成 D256 的路徑），記進 `missing`。
 * `paths` 是在 ID 名稱模式編譯的 Config 上算的（D337），名稱是編譯名稱。
 */
export function derivedScenarios(lifecycleId: string, model: LifecycleModel, paths: DerivedPaths): Readonly<{ scenarios: readonly DerivedScenario[]; missing: Readonly<{ events: readonly string[]; states: readonly string[] }> }> {
	const missingEvents = new Set<string>()
	const missingStates = new Set<string>()
	const data = model.compiled.data
	const pathCounts = memberPathCounts(model)
	const eventText = (event: string) => {
		const title = data.events?.[event]?.title?.trim()
		if (title) return title
		const shown = model.displayName(event)
		missingEvents.add(shown)
		return shown
	}
	const stateText = (key: string) => {
		const narrative = data.states?.[key]?.narrative?.trim()
		if (!narrative) {
			const shown = model.displayCompiledState(key)
			missingStates.add(shown)
			return shown
		}
		const member = model.leafOfCompiledKey(key)?.member
		const leaf = member?.at(-1) === undefined ? undefined : memberElement(model, member.at(-1)!)
		if (!leaf || (pathCounts.get(leaf.machine) ?? 0) < 2) return narrative
		return `${member!.map(id => memberElement(model, id)).map(item => item?.title?.trim() || item?.key || '').join('／')}：${narrative}`
	}
	const eventSource = (event: string) => model.compiled.locateDataPointer(jsonPointer(jsonPointer('/events', event), 'title')).pointer
	const stateSource = (key: string) => model.compiled.locateDataPointer(jsonPointer(jsonPointer('/states', key), 'narrative')).pointer
	const counts = new Map<string, number>()
	for (const path of paths.paths) counts.set(path.events.at(-1)!, (counts.get(path.events.at(-1)!) ?? 0) + 1)
	const seen = new Map<string, number>()
	const scenarios = paths.paths.map((path): DerivedScenario => {
		const last = path.events.at(-1)!
		const index = (seen.get(last) ?? 0) + 1
		seen.set(last, index)
		const total = counts.get(last)!
		const when = eventText(last)
		const tag = lifecyclePathTag(lifecycleId, path.events.map(event => lifecycleElementIdOfName(event) ?? event))
		return {
			pathId: tag,
			tags: [`@spec:lifecycle:${lifecycleId}`, `@spec:path:${tag}`],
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
 * 每台機器出現在幾條 member 路徑上（從根往下數；只需要分出 0、1、2 以上，所以數到 2 為止）。合成之間是沒有循環的圖（11 §7.2 的檢查），
 * 先排出拓撲順序再往下加，重用很多層也不會展開成指數個路徑。
 */
function memberPathCounts(model: LifecycleModel): ReadonlyMap<string, number> {
	const order: string[] = []
	const seen = new Set<string>()
	const visit = (machineId: string) => {
		if (seen.has(machineId)) return
		seen.add(machineId)
		const machine = model.doc.machines[machineId]
		if (machine?.kind === 'composition') for (const member of Object.values(machine.members)) visit(member.machine)
		order.push(machineId)
	}
	visit(model.doc.root)
	const counts = new Map<string, number>([[model.doc.root, 1]])
	for (const machineId of order.reverse()) {
		const machine = model.doc.machines[machineId]
		if (machine?.kind !== 'composition') continue
		const here = counts.get(machineId) ?? 0
		for (const member of Object.values(machine.members)) counts.set(member.machine, Math.min(2, (counts.get(member.machine) ?? 0) + here))
	}
	return counts
}

function memberElement(model: LifecycleModel, member: string): Readonly<{ key: string; machine: string; title?: string }> | undefined {
	for (const machine of Object.values(model.doc.machines)) {
		if (machine.kind === 'composition' && machine.members[member]) return machine.members[member]
	}
	return undefined
}

/**
 * 衍生 Scenario 的 `.feature` 檔（P1-22）：版面和手寫 Scenario 的檔案相同（{@link renderFeatureFile}），`Feature:` 標頭用 Lifecycle
 * 主體的 title（一行，D253）。截斷時標頭下面多一行註解，讓只拿到檔案的測試工具也看得到。`ambiguous` 是寫出來會被讀成另一個關鍵字
 * 的步驟文字，每個來源一筆：`path` 指向要改寫的事件 title 或狀態敘述，寫成 key 檢視的名稱位置（D353），訊息寫出 Lifecycle 和一條用到它的路徑。
 */
export function renderDerivedFeatureFile(lifecycleId: string, model: LifecycleModel, paths: DerivedPaths, language: string): Readonly<{ content: string; ambiguous: readonly Diagnostic[]; missing: Readonly<{ events: readonly string[]; states: readonly string[] }> }> {
	const keywords: GherkinKeywords = GHERKIN_KEYWORDS[language]!
	const { scenarios, missing } = derivedScenarios(lifecycleId, model, paths)
	const ambiguousBySource = new Map<string, Diagnostic>()
	const place = lifecycleKeyViewPath(model.doc)
	for (const scenario of scenarios) {
		for (const index of ambiguousSteps(scenario.steps, keywords)) {
			const source = scenario.sources[index]!
			if (ambiguousBySource.has(source)) continue
			const what = source.endsWith('/title') ? 'event title' : 'state narrative'
			const on = scenario.pathId
			const at = place(source)
			ambiguousBySource.set(source, { code: 'gherkin.ambiguous_step', path: at, message: `Lifecycle ${lifecycleId} (${LIFECYCLE_DIRECTORY}/${lifecycleId}.json): written in ${language}, the ${what} "${scenario.steps[index]!.text}" at ${at} reads back as a different keyword in derived steps (for example on the path @spec:path:${on}); reword it in the Lifecycle or export in another language.` })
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
	const content = `${[...header, `${keywords.feature}: ${model.doc.subject.title.trim()}`, ...notice, blocks.join('\n\n')].filter(part => part !== '').join('\n')}\n`
	return { content, ambiguous, missing }
}

/**
 * 寫出來會被讀成別的關鍵字的步驟位置：關鍵字加上步驟文字開頭剛好是另一個更長的步驟關鍵字（`GherkinKeywords.longer`）時，
 * parser 用最長的關鍵字比對，步驟種類和文字都會變。
 */
export function ambiguousSteps(steps: readonly RenderedStep[], keywords: GherkinKeywords): readonly number[] {
	const result: number[] = []
	let previous: ScenarioSection | undefined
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

/** 已軟刪除的 Feature 和實際上已刪除的 Rule（自己帶刪除標記，或所屬的 Feature 已軟刪除，11 §2〔推得：D58、D321〕）。 */
async function deletedTargets(source: GherkinSource, rules: readonly StoredResource[], skipped: Diagnostic[]): Promise<ReadonlySet<string>> {
	const deleted = new Set<string>()
	for (const stored of await readEach(source, 'feature', skipped)) {
		if (stored.deleted) deleted.add(stored.id)
	}
	for (const rule of rules) {
		if (rule.deleted || deleted.has(String(rule.data[RULE_PARENT_FIELD]))) deleted.add(rule.id)
	}
	return deleted
}

/**
 * 產生 `.feature` 檔的內容（Scenario 已經排好順序、內容已經檢查過）。英文以外的語言第一行是 `# language: <代碼>`：Gherkin
 * 的 parser 和測試工具照這一行選關鍵字的語言，沒有這一行就當成英文。英文不寫這一行（parser 的預設，也和 spec-tool 相同）。
 */
export function renderFeatureFile(title: string, scenarios: readonly Readonly<{ id: string; examples?: string; title: string; demonstrates: readonly string[]; steps: readonly RenderedStep[] }>[], language: string): string {
	const keywords: GherkinKeywords = GHERKIN_KEYWORDS[language]!
	const header = language === DEFAULT_GHERKIN_LANGUAGE ? [] : [`# language: ${language}`]
	const blocks = scenarios.map(scenario => [
		`  @spec:id:${scenario.id}`,
		...(scenario.examples === undefined ? [] : [`  @spec:examples:${scenario.examples}`]),
		...[...scenario.demonstrates].sort(compareCodeUnits).map(target => `  @spec:demonstrates:${target}`),
		`  ${keywords.scenario}: ${scenario.title.trim()}`,
		...renderSteps(scenario.steps, keywords),
	].join('\n'))
	return `${[...header, `${keywords.feature}: ${title.trim()}`, blocks.join('\n\n')].filter(part => part !== '').join('\n')}\n`
}

function renderSteps(steps: readonly RenderedStep[], keywords: GherkinKeywords): string[] {
	let previous: ScenarioSection | undefined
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

