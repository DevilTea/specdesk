import type { ResourceRevision } from '../../application/dto/revisions'
import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject, type JsonValue } from '../../domain/validation'
import { operationKeyView } from './operation'
import { PersistenceError } from '../../persistence/errors'
import { anchorPredicateKeyView } from './anchor-predicate-key-view'
import { shapeAnchorKeyView } from './shape-anchors'
import { LIFECYCLE_DIRECTORY, SEMANTIC_DIRECTORIES } from './collections'
import { eventPathOf, replayEventPath, type EventPathLifecycle, type EventPathReplay } from './event-path'
import { decisionTableReferences } from './decision-table'
import { ruleDecisionTableReport } from './decision-table-check'
import { decisionTableCheckView, type DecisionTableCheckView } from './decision-table-check-view'
import { decisionTableColumnNames, decisionTableKeyView, decisionTableRegionNaming, type DecisionTableColumnName, type LifecycleModelLookup } from './decision-table-key-view'
import { EXAMPLES_FIELD } from './examples'
import type { NounReferences, ScenarioBoundary } from './node-extras'
import { exampleColumnInfo, storedToKeyValue, type ExampleLifecycleLookup } from './examples-columns'
import { exampleRowResults, type ExampleFixture, type ExampleRowResult } from './examples-check'
import { examplesColumnInfos, examplesColumnNames, examplesColumnViews, examplesKeyView, type ExampleColumnName } from './examples-key-view'
import { ruleExpressionKeyView } from './expression-key-view'
import type { ClaimGate } from './claim-plan'
import { nounView, ruleDefinitionContents, rulePropertyContents, withClaimChecks, type DefinitionView, type NounView, type PropertyView } from './expression-reads'
import type { ClaimView } from './state-model-views'
import { ruleDataVersions, type DataVersions } from './text-patterns'
import { ExpressionWorld, worldFromSource, type WorldResource } from './expression-world'
import { FragmentDisplay } from './fragment-display'
import { defineLifecycleModel, lifecycleDomainResolver, readLifecycle, type LifecycleCheck, type LifecycleRead } from './lifecycle-check'
import { compileLifecycle } from './lifecycle-compile'
import { lifecycleKeyView, lifecycleKeyViewPath } from './lifecycle-key-view'
import { lifecycleViews, type LifecycleViewName, type LifecycleViews } from './lifecycle-lint'
import { lifecycleModelOf, type LifecycleModel } from './lifecycle-model'
import { decorateLifecycleRefs, decorateStateRefs, type LifecycleModelSource } from './lifecycle-refs'
import { readSemanticNode, type SemanticNodeRead, type SemanticSource } from './nodes'
import { statementUnmarkedNumbers, type UnmarkedNumbers } from './normalization'
import { resolveName, sourceNameTable } from './names'
import { INITIAL_FIELD } from './noun-state'
import { nounTypeKeyView, typeReferences } from './noun-type'
import { operationUnderTest } from './operation-under-test'
import { DEFINED_BY_FIELD, definedByOf } from './defined-by'
import { definedByKeyView } from './defined-by-key-view'
import { compareFeatureRanks, compareRules } from './rule-rank'
import { chaptersOf, type Chapter } from './chapters'
import {
	FEATURE_CHAPTER_FIELD,
	featureReadData,
	fragmentSlots,
	LIFECYCLE_RESOURCE_KIND,
	mapFragmentSlots,
	RULE_DECISION_TABLE_EXAMPLE_FIELD,
	RULE_PARENT_FIELD,
	SEMANTIC_RESOURCE_KINDS,
	type ScenarioSection,
	type SemanticResourceKind,
	type SemanticStoredKind,
} from './schema'

/**
 * 語意節點的聚焦讀取（P1-03、F-01；24 §1「另外提供幾個聚焦的讀取工具」，D67）：讀單一節點、大綱、搜尋。MCP 的讀取工具和 Workbench
 * 用的 HTTP 讀取（`src/server/semantic-http.ts`）共用這裡，都在變更集的唯讀檢視上讀（`ChangeSetReader`）。24 §1 的設計原則：
 * 從 Agent 的工作流程出發、考慮上下文大小和分頁，所以大綱只列出結構（ID、標題、關係、Rule 的 statement），完整內容用單一節點讀。
 *
 * - D321 之後 Rule 是自己的資源：用 ID 讀 Rule 時 `resource` 就是 Rule 本身（寫入時 `expectedRevisions` 用它的 revision）。Feature 的
 *   資料不帶 Rule；讀 Feature 時另外附上它的 Rule（`rules`，依 `rank` 再依 ID，11 §2），大綱的 Feature 也列出它的 Rule。
 * - **實際上已刪除**（11 §2〔推得：D58、D321〕）：所屬的 Feature 軟刪除時，它的 Rule 也算已刪除。讀取預設不列出已軟刪除的資源和
 *   這種 Rule（D58）；`includeDeleted` 時一起列出，帶 `deleted: true`。用 ID 讀單一節點時一律讀得到，帶 `deleted`，Rule 因為 Feature 而算
 *   已刪除時另外帶 `parentDeleted: true`（要復原的是 Feature）。
 * - 每個節點都附上它的資源和 revision。
 * - 讀不懂的檔案（繞過服務的修改）只略過那一個，列在回應的 `diagnostics`（`semantic.unreadable_resource`，`path` 是 Workspace
 *   裡的路徑），不讓一個壞掉的檔案擋住整個讀取（D110）。
 * - **Lifecycle**（P1-17、F-04b；24 §1 第 1 階段補充的讀取工具）：用 ID 讀到的 Lifecycle，`data` 是 key 檢視（`lifecycle-key-view.ts`：以
 *   `key` 為 key、`id` 放在裡面，引用寫 `key`，11 §7.2「MCP 的 key 檢視」〔推得：D323〕），附上 `lifecycle`（行為投影的 digest 和
 *   `lifecycle-check.ts` 的檢查結果，位置是存放格式裡的 JSON pointer）；檢視裡的名稱換成 `key`，另外可以要 `config`：以 `key` 為名稱編譯
 *   的 Config（給人看，D337）。內容不合法（繞過服務的修改）時 `data` 是存放的原樣。大綱在三種節點之後列出 Lifecycle（`kind: 'lifecycle'`，
 *   title 是主體的 title）；搜尋也找主體的 title、summary、機器、member、事件、observable、assertion 的 title、狀態的敘述和 notes。
 * - **Lifecycle 的引用**（F-04b；11 §7.3〔推得：D323〕）：Rule 的錨點、Scenario 的 `eventPath` 存元素 ID，讀取時換成 `{ id, key }`，錨點另外帶
 *   顯示用的路徑字串（`lifecycle-refs.ts` 的 `decorateLifecycleRefs`）；原樣寫回時批次寫入取 `id`。
 * - **決策表**（W-03e；11 §8，`decision-table-key-view.ts`）：用 ID 讀到的 Rule，`data.decisionTable` 是 key 檢視：欄寫來源的名稱、`when` 以欄的
 *   顯示名稱為 key、enum 寫傳輸值、Lifecycle 的 member 和狀態寫 `key`、輸出和規則帶 `id`；只在原樣寫回會解析回同一個 ID 時寫名稱，否則寫 ID，
 *   所以原樣寫回時得到同樣的存放內容。
 * - **Scenario 的 `eventPath`**（P1-21）：用 ID 讀到帶 `eventPath` 的 Scenario 時附上 `replay`（`event-path.ts` 的重放結果）。
 * - **片段陣列的顯示**（F-03；21 §2「顯示」「大綱和搜尋」〔推得：D258、D324〕，`fragment-display.ts`）：用 ID 讀到的 Rule、名詞，
 *   `data.statement`、`data.definition` 的引用片段另外帶 `kind`、`key`、`display`、`status`（寫回時忽略），節點另外帶顯示字串
 *   `statementText`、`definitionText`。大綱（Feature 底下的 Rule）、讀 Feature 時的 `rules` 和搜尋回傳顯示字串，不回傳片段陣列；
 *   搜尋比對顯示字串，所以文字片段和引用目標的顯示文字都比對得到（D324 修訂 D272）。Rule 的 title（`resource.title`）是它被引用時
 *   的顯示文字：顯示字串的第一行，截短。顯示只在讀取時算，不存檔。Scenario 的步驟（F-06）一樣：用 ID 讀到的 Scenario，每一步 `text`
 *   的引用片段帶顯示欄位，節點另外帶 `stepsText`（依段落的顯示字串）；搜尋比對每一步的顯示字串，位置是那一步的 `text`。
 * - **公式、Predicate 和名詞的型別**（W-03d；11 §2「MCP 的 key 檢視」〔推得：D323、D324、D342、D358、D367〕，D306）：用 ID 讀到的 Rule，
 *   `data.expression` 是 key 檢視（以 `key` 為 key、`id` 放在裡面、引用寫名稱，`expression-key-view.ts`），另外帶 `definitions`：每個公式和
 *   Predicate 的依賴、由結構產生的文字和型別（`expression-reads.ts`），以及每個自動推出的主張是「證明」還是「抽樣通過」（`checks`，W-03g2；
 *   11 §6〔共識：D312、D347、D360〕）；作者撰寫的性質在 `properties`。名詞的 `data.type` 的 `unit` 寫正規字串（不含幣別），另外帶 `noun`：
 *   型別摘要和由名詞產生的 JSON Schema。原樣寫回時得到同樣的存放內容。
 * - **名詞**（F-02；24 §1「基礎重構之後的批次寫入」〔推得：D321〕的資源種類）：用 ID 讀得到；也可以用 `key` 讀（{@link readSemanticNodeByKey}，
 *   24 §1「讀寫工具接受和回傳名稱」，只看沒有刪除的名詞，D341）。大綱在 Scenario 之後列出名詞（`key`、`title`）；搜尋也找 `key`、
 *   `title` 和 `definition` 的文字（不分大小寫）。
 * - **操作**（D463）：和名詞一樣用 ID 或 `key` 讀，大綱在名詞之後列出（`key`、`title`）；搜尋也找結果的 `key`、`title`。讀取時 `params`、結果的 `changes`、`returns` 寫
 *   `{ id, key }`（名詞的 `key`），結果觸發的事件寫 `{ id, key }`，`whenUnavailable`、`whenExists` 寫結果的 `key`（`operation.ts` 的 `operationKeyView`），原樣寫回時存放的內容相同。
 */

/** 用 ID 讀得到的節點種類：五種語意節點和 Lifecycle。 */
export type SemanticReadKind = SemanticStoredKind

/** 大綱依這個順序列出種類（Story、Feature、Scenario、名詞、操作，再來是 Lifecycle）；Rule 列在所屬的 Feature 底下。 */
export const OUTLINE_KINDS = Object.freeze(['story', 'feature', 'scenario', 'noun', 'operation', LIFECYCLE_RESOURCE_KIND] as const)
export type OutlineKind = typeof OUTLINE_KINDS[number]

type StoredRead = Readonly<{ id: string; revision: ResourceRevision; deleted: boolean; data: JsonObject }>

/** 所有 Lifecycle，逐一讀（不做 merifold 的檢查，大綱和搜尋用不到）；讀不懂的檔案略過，記進 `skipped`。 */
async function readLifecycles(source: SemanticSource, options: Readonly<{ includeDeleted?: boolean }>, skipped: Diagnostic[]): Promise<readonly StoredRead[]> {
	const result: StoredRead[] = []
	for (const id of await source.collection(LIFECYCLE_RESOURCE_KIND).ids()) {
		let read: StoredRead | undefined
		try { read = await source.collection(LIFECYCLE_RESOURCE_KIND).read(id) }
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
			skipped.push(unreadableFile(`${LIFECYCLE_DIRECTORY}/${id}.json`, error))
			continue
		}
		if (read && (options.includeDeleted === true || !read.deleted)) result.push(read)
	}
	return result
}

function unreadableFile(path: string, error: PersistenceError): Diagnostic {
	return { code: 'semantic.unreadable_resource', path, message: `This file cannot be read (${error.code}), so it was left out; it was changed outside specdesk.` }
}

/** 一種集合裡的語意節點（包括已軟刪除的），逐一讀；讀不懂的檔案略過，記進 `skipped`。 */
async function readEach<Kind extends SemanticResourceKind>(source: SemanticSource, kind: Kind, skipped: Diagnostic[]): Promise<readonly SemanticNodeRead<Kind>[]> {
	const result: SemanticNodeRead<Kind>[] = []
	for (const id of await source.collection(kind).ids()) {
		let read: SemanticNodeRead<Kind> | undefined
		try { read = await readSemanticNode(source, kind, id) }
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
			skipped.push(unreadableFile(`${SEMANTIC_DIRECTORIES[kind]}/${id}.json`, error))
			continue
		}
		if (read) result.push(read)
	}
	return result
}

export const DEFAULT_OUTLINE_LIMIT = 100
export const MAX_OUTLINE_LIMIT = 500
export const DEFAULT_SEARCH_LIMIT = 50
export const MAX_SEARCH_LIMIT = 200

/** 節點的資源：寫入時 `expectedRevisions` 用它的 ID 和 revision。 */
export type SemanticResourceRef = Readonly<{ kind: SemanticStoredKind; id: string; revision: ResourceRevision; deleted: boolean; title: string }>

/** Feature 底下的一條 Rule（讀 Feature 和大綱用）。`deleted` 是 Rule 自己的刪除標記。 */
/** Scenario 每一步的顯示字串（F-06），依段落、照步驟的順序；格式不對的步驟（繞過服務的檔案）是空字串。 */
export type ScenarioStepsText = Readonly<Record<ScenarioSection, readonly string[]>>

/** Scenario 每一步的顯示字串（要先 `load` 它的步驟）。值的佔位寫成 `{{value:<欄的名稱>}}`（W-03f，`valueText` 給欄的名稱）。 */
function scenarioStepsText(data: JsonObject, display: FragmentDisplay, valueText?: (column: string) => string): ScenarioStepsText {
	const section = (name: ScenarioSection) => {
		const list = data[name]
		return Array.isArray(list) ? list.map(step => isRecord(step) ? display.show(step.text, valueText).text : '') : []
	}
	return { given: section('given'), when: section('when'), then: section('then') }
}

export type RuleSummary = Readonly<{ id: string; revision: ResourceRevision; rank: string; statement: string; deleted?: true; constrains?: readonly string[]; uiNotNeeded?: true; normalizationNotNeeded?: true }>

export type SemanticNodeView = Readonly<{
	/**
	 * `deleted` 是實際上已刪除；Rule 因為所屬的 Feature 已軟刪除而算已刪除時另外帶 `parentDeleted`。Rule 帶 `statementText`、名詞帶
	 * `definitionText`（片段陣列的顯示字串，F-03）；`data` 裡的引用片段帶顯示用的輸出欄位，原樣寫回時忽略。
	 */
	node: Readonly<{ kind: SemanticReadKind; id: string; deleted: boolean; parentDeleted?: true; data: JsonObject; statementText?: string; definitionText?: string; stepsText?: ScenarioStepsText }>
	resource: SemanticResourceRef
	/** 內容本身的檢查結果（只有繞過服務修改過的檔案才會有）；透過服務讀時也附上找的時候略過的、讀不懂的檔案（`semantic.unreadable_resource`）。 */
	diagnostics: readonly Diagnostic[]
	/** Feature 才有：它的 Rule，依 `rank` 再依 ID（11 §2）。預設不列出帶刪除標記的 Rule（`includeDeletedRules` 時一起列出）。 */
	rules?: readonly RuleSummary[]
	/** Lifecycle 才有：模型的 digest 和 merifold 的檢查結果（`lifecycle-check.ts`；D241 的建議性診斷在 `findings`）。 */
	lifecycle?: LifecycleCheck
	/**
	 * Lifecycle 才有、而且要求了檢視時才有（P1-19，`lifecycle-lint.ts`；11 §7.5、24 §1 讀取工具的檢視）：每個 member 的狀態圖、折疊後的
	 * 抽象圖、可用事件表。元素格式或模型本身不合法（繞過服務的檔案）時不算。
	 */
	lifecycleViews?: LifecycleViews
	/**
	 * Rule 才有、而且有 `expression` 時才有（W-03d）：每個公式和 Predicate 的依賴、由結構產生的文字和型別，以及每個主張檢查到哪裡（W-03g2：
	 * 證明或抽樣通過）。
	 */
	definitions?: readonly DefinitionView[]
	/**
	 * Rule 才有、而且有的時候才有（W-08，`normalization.ts`；11 §6「沒有標示的數字」〔共識：D413〕）：statement 文字片段裡沒有標示的數字，
	 * 和 validate 的 `semantic.text_number_unmarked` 同一份。實際上已刪除、標了「不需要正規化」的 Rule 沒有。Workbench 在 Rule 的檢視列出來。
	 */
	unmarkedNumbers?: readonly UnmarkedNumbers[]
	/** Rule 才有、而且有作者撰寫的性質時才有（W-03g2，D361）：每個性質檢查到哪裡。 */
	properties?: readonly PropertyView[]
	/** Rule 才有，而且有主張、讀取的人附上索引時才有（17 §9.4，`state-model-views.ts`）：每一條主張說的是什麼。 */
	claims?: readonly ClaimView[]
	/** 名詞才有，讀取的人附上索引時才有：存下來，但不知道一開始的值（17 §9.4〔推得：D563〕）；`data.initial` 是 `null` 時是「沒有值」，不是這個。 */
	initialUnknown?: true
	/** Rule 才有：它的公式、Predicate、性質、效果和決策表用到的 Unicode 資料的版本（D500）；沒有用到時沒有。 */
	dataVersions?: DataVersions
	/**
	 * 有決策表的 Rule、而且要求了才有（`decisionTableColumns`；W-03i1）：每個欄的稱呼，順序和 `data.decisionTable.inputs` 相同。`key` 是
	 * `data.decisionTable` 的 `when` 裡寫這個欄用的 key，`display` 是欄的顯示名稱。
	 */
	decisionTableColumns?: readonly DecisionTableColumnName[]
	/**
	 * 有決策表的 Rule、而且要求了才有（`decisionTableCheck`；W-03i2）：決策表的檢查結果和分析出來的區域（缺口、重疊、矛盾、每一列和每個輸出
	 * 值的區域、條件事件設定）。和 validate 的決策表檢查同一份判斷（`decision-table-check.ts`），區域換成 key 檢視的寫法
	 * （`decision-table-check-view.ts`）。已軟刪除的 Rule 照樣檢查，等級不降（整個 Workspace 的降級在 `validate`）。
	 */
	decisionTableCheck?: DecisionTableCheckView
	/** 有型別的名詞才有（W-03d）：型別摘要、幣別、單位字串和由名詞產生的 JSON Schema。 */
	noun?: NounView
	/**
	 * 帶 `eventPath` 的 Scenario 才有（P1-21，`event-path.ts`）：在目前的 Lifecycle 上從初始狀態重放的結果（走到的狀態、走不通的
	 * 位置或沒有重放的原因）、診斷（`findings`，位置是 `/eventPath/...`，等級和 `validate` 相同，已軟刪除的 Scenario 照 D257），以及
	 * 是否標「經過檢查」（`checked`）。
	 */
	replay?: EventPathReplay
	/**
	 * 有例子表的 Scenario 才有（W-03f；24 §1「Scenario 附上每一列的求值結果、位置」）：每一列的求值結果，和 validate 的一致性檢查同一份判斷
	 * （`examples-check.ts`）。例子表有 validate 的 error 或 Scenario 已刪除時沒有 `rows`。`dataVersions` 是這些結果用到的 Unicode 資料的版本（D500）。
	 */
	examples?: Readonly<{ rows?: readonly ExampleRowResult[]; dataVersions?: DataVersions }>
	/**
	 * 有例子表的 Scenario、而且要求了才有（`examplesColumns`；W-03i2）：每個欄的稱呼，輸入欄在前、預期欄在後。`key` 是 `data.examples` 的
	 * `values`、`expect` 裡寫這個欄用的 key，`display` 是欄的顯示名稱。
	 */
	examplesColumns?: readonly ExampleColumnName[]
	/**
	 * 名詞才有，讀取的服務另外加上（`node-extras.ts`，要整份衍生索引）：被誰引用。MCP 的 `get_semantic_node`（D425）和 Workbench 的節點檢視
	 * （W-03i2）都帶；這個檔案的讀取函式不算。
	 */
	referencedBy?: NounReferences
	/**
	 * MCP 的讀取才有，讀取的服務另外加上（`get_semantic_node`，24 §1「Scenario 附上……邊界和建議的例子列」〔推得：D425〕；`node-extras.ts`）：
	 * 沒有刪除、有例子表的 Scenario 示範的或例子列算到的每條 Rule 的邊界覆蓋和沒涵蓋的邊界（帶建議的例子列）。Workbench 在 Rule 檢視讀
	 * （`ruleExamples`）。
	 */
	boundaries?: readonly ScenarioBoundary[]
	/**
	 * 這次讀取裡要等證明的內容（`boundaries`、Workbench 的 `problems`、`contradictions` 和 Feature 頁的覆蓋）沒有結果，所以沒有列（D499）：不是沒有問題。再讀一次會重新算。
	 * 公式、Predicate 和性質各自標在自己的 `checksUnavailable`。
	 */
	checksUnavailable?: true
	/** 同上，但還在算（D499）：過一下再讀。公式、Predicate 和性質標在自己的 `checksPending`，沒涵蓋的邊界的建議列標在 `suggestionsPending`。 */
	checksPending?: true
}>

/**
 * Scenario 的 `eventPath` 在這個來源上的重放；Lifecycle 的檔案讀不懂時算不存在（D110）。已軟刪除的 Scenario 照 D257 降級、
 * 不標「經過檢查」，和 `validate` 的結果一致。
 */
async function scenarioReplay(source: SemanticSource, data: JsonObject, scenarioDeleted: boolean): Promise<EventPathReplay | undefined> {
	const eventPath = eventPathOf(data)
	if (!eventPath) return undefined
	let lifecycle: EventPathLifecycle
	try {
		const stored = await source.collection(LIFECYCLE_RESOURCE_KIND).read(eventPath.lifecycleId)
		lifecycle = stored && { deleted: stored.deleted, data: stored.data }
	}
	catch (error) {
		if (!(error instanceof PersistenceError)) throw error
		lifecycle = undefined
	}
	return replayEventPath(eventPath, lifecycle, { scenarioDeleted })
}

/**
 * Rule 所屬的 Feature 已軟刪除（Rule 實際上算已刪除，11 §2〔推得：D58、D321〕）。Feature 不存在、讀不懂或不是 Feature 時不算（那是
 * validate 的 error，D110）。
 */
async function parentDeleted(source: SemanticSource, data: JsonObject, skipped?: Diagnostic[]): Promise<boolean> {
	const parent = data[RULE_PARENT_FIELD]
	if (!isUuidV7(parent)) return false
	try { return (await source.collection('feature').read(parent))?.deleted === true }
	catch (error) {
		if (!(error instanceof PersistenceError)) throw error
		const path = `${SEMANTIC_DIRECTORIES.feature}/${parent}.json`
		if (skipped && !skipped.some(item => item.path === path)) skipped.push(unreadableFile(path, error))
		return false
	}
}

/** 讀一個節點的選項：`includeDeletedRules` 讀 Feature 時也列出帶刪除標記的 Rule；`lifecycleViews` 是 Lifecycle 要算的檢視。 */
export type SemanticNodeReadOptions = Readonly<{
	includeDeletedRules?: boolean
	lifecycleViews?: readonly LifecycleViewName[]
	/** 有決策表的 Rule 另外帶每個欄的稱呼（`decisionTableColumns`）：Workbench 的節點檢視排表用（W-03i1）；MCP 的讀取不帶。 */
	decisionTableColumns?: boolean
	/** 有例子表的 Scenario 另外帶每個欄的稱呼（`examplesColumns`）：Workbench 的節點檢視排表用（W-03i2）；MCP 的讀取不帶。 */
	examplesColumns?: boolean
	/** 有決策表的 Rule 另外帶檢查結果和分析出來的區域（`decisionTableCheck`）：Workbench 的節點檢視（W-03i2）和 MCP 的讀取（D425）都帶。 */
	decisionTableCheck?: boolean
}>

/**
 * 用 ID 讀一個節點；找不到時 `view` 是 undefined。`diagnostics` 是找的時候略過的、讀不懂的檔案。這個 ID 的資源檔案本身讀不懂時丟出
 * {@link SemanticReadError}（`semantic.unreadable_resource`）。
 */
export async function readSemanticNodeById(source: SemanticSource, id: string, options: SemanticNodeReadOptions = {}): Promise<Readonly<{ view?: SemanticNodeView; diagnostics: readonly Diagnostic[] }>> {
	return completeNodeRead(await findNodeById(source, id, options))
}

/** 讀好的節點，還沒有補上主張檢查到哪裡；`unchecked` 是要補時用的、同一次讀到的內容。 */
export type NodeRead = Readonly<{ view?: SemanticNodeView; diagnostics: readonly Diagnostic[]; unchecked?: ExpressionWorld }>

/** {@link readSemanticNodeById} 讀內容的部分：在鎖裡讀的呼叫端用它，放掉鎖之後再 {@link completeNodeRead}（D499：證明可能要算很久）。 */
export function readNodeContentById(source: SemanticSource, id: string, options: SemanticNodeReadOptions = {}): Promise<NodeRead> {
	return findNodeById(source, id, options)
}

/** 補上公式、Predicate 和性質檢查到哪裡（只用讀到的那一份內容，不再讀來源）；`gate` 是 `now` 時不等，沒有結果的標出來（{@link withClaimChecks}）。 */
export async function completeNodeRead<Read extends NodeRead>(read: Read, gate?: ClaimGate): Promise<Omit<Read, 'unchecked'>> {
	const { unchecked, ...rest } = read
	if (!unchecked || !rest.view) return rest
	const definitions = await withClaimChecks(unchecked, rest.view.node.id, rest.view.definitions ?? [], gate)
	const properties = await withClaimChecks(unchecked, rest.view.node.id, rest.view.properties ?? [], gate)
	return { ...rest, view: { ...rest.view, ...(rest.view.definitions ? { definitions } : {}), ...(rest.view.properties ? { properties } : {}) } }
}

/**
 * 用名稱讀一個定義（F-02 是名詞的 `key`；24 §1「讀寫工具接受和回傳名稱」〔共識：D323、D324〕）：只看沒有刪除的定義（D341），比對
 * 不分大小寫（`names.ts`）。找不到時丟出 {@link SemanticReadError}（`semantic.node_not_found`；有已軟刪除的定義用這個名稱時，訊息
 * 寫出它的 ID，要用 ID 讀或復原）；同名的沒有刪除的定義超過一個（同步帶進來的重複）時丟出 `semantic.name_ambiguous`，列出它們的 ID，
 * 不替呼叫端挑一個。
 */
export async function readSemanticNodeByKey(source: SemanticSource, key: string, options: SemanticNodeReadOptions = {}): Promise<Readonly<{ view: SemanticNodeView; diagnostics: readonly Diagnostic[] }>> {
	const read = await completeNodeRead(await readNodeContentByKey(source, key, options))
	return { ...read, view: read.view }
}

/** {@link readSemanticNodeByKey} 讀內容的部分（{@link readNodeContentById}）。 */
export async function readNodeContentByKey(source: SemanticSource, key: string, options: SemanticNodeReadOptions = {}): Promise<NodeRead & Readonly<{ view: SemanticNodeView }>> {
	const unreadable: Readonly<{ kind: string; id: string }>[] = []
	const resolved = await resolveName(source, key, unreadable)
	const skipped = unreadable.map(item => ({ code: 'semantic.unreadable_resource', path: `${SEMANTIC_DIRECTORIES[item.kind as SemanticResourceKind] ?? item.kind}/${item.id}.json`, message: 'This file cannot be read, so it was left out when looking up the name; it was changed outside specdesk.' }))
	if (resolved.status === 'ambiguous')
		throw new SemanticReadError('semantic.name_ambiguous', `${key} is the name of more than one definition in this change set (${resolved.matches.map(item => `${item.kind} ${item.id} (${item.key})`).join(', ')}); names are unique ignoring case, and validate reports this as an error (D324, D341). Read them by ID, and rename all but one.`)
	if (resolved.status === 'missing') {
		const deleted = resolved.deleted.length > 0 ? ` Deleted definitions do not hold a name (D341); ${resolved.deleted.map(item => `the ${item.kind} ${item.id} (${item.key})`).join(', ')} ${resolved.deleted.length === 1 ? 'is' : 'are'} deleted: read by ID, or restore it.` : ''
		const files = skipped.length > 0 ? ` ${skipped.length} file(s) could not be read and were skipped: ${skipped.map(item => item.path).join(', ')}.` : ''
		throw new SemanticReadError('semantic.node_not_found', `${key} is not the name of a definition in this change set.${deleted}${files}`)
	}
	// 公式和 Predicate 的名稱讀到持有它的 Rule（W-03d）。
	const found = await findNodeById(source, resolved.resource, options)
	if (!found.view) throw new SemanticReadError('semantic.node_not_found', `${key} is not the name of a definition in this change set.`)
	return { ...found, view: found.view, diagnostics: [...skipped, ...found.diagnostics] }
}

/** 名詞的 ID 換成 `{ id, key }`；`key` 讀不到（不存在、讀不懂）時只有 `id`。 */
function nounRefs(source: SemanticSource): (value: unknown) => Promise<JsonValue> {
	const keys = new Map<string, string | undefined>()
	return async (value) => {
		if (typeof value !== 'string' || !isUuidV7(value)) return value as JsonValue
		if (!keys.has(value)) {
			const stored = await source.collection('noun').read(value).catch((error: unknown) => {
				if (error instanceof PersistenceError) return undefined
				throw error
			})
			keys.set(value, stored && typeof stored.data.key === 'string' ? stored.data.key : undefined)
		}
		const key = keys.get(value)
		return key === undefined ? { id: value } : { id: value, key }
	}
}

/** 名詞、Lifecycle 的 `per`（17 §9.1）：`nounId` 寫 `{ id, key }`，其他照存放的。 */
async function perReadView(source: SemanticSource, per: JsonValue): Promise<JsonValue> {
	return isRecord(per) && Object.hasOwn(per, 'nounId') ? { ...per, nounId: await nounRefs(source)(per.nounId) } as JsonObject : per
}

/** 操作的讀取檢視（見檔頭）。 */
async function operationReadView(source: SemanticSource, data: JsonObject): Promise<JsonObject> {
	const ref = nounRefs(source)
	const list = async (value: unknown): Promise<JsonValue> => Array.isArray(value) ? Promise.all(value.map(ref)) : value as JsonValue
	const out: Record<string, JsonValue> = { ...data }
	if (Object.hasOwn(data, 'params')) out.params = await list(data.params)
	if (Array.isArray(data.outcomes)) out.outcomes = await Promise.all(data.outcomes.map(async outcome => isRecord(outcome) ? { ...outcome, ...(Object.hasOwn(outcome, 'changes') ? { changes: await list(outcome.changes) } : {}), ...(Object.hasOwn(outcome, 'returns') ? { returns: await list(outcome.returns) } : {}), ...(Array.isArray(outcome.choices) ? { choices: await Promise.all(outcome.choices.map(async choice => isRecord(choice) ? { ...choice, noun: await ref(choice.noun) } as JsonObject : choice)) } : {}) } as JsonObject : outcome))
	return operationKeyView(out as JsonObject)
}

function ruleSummary(read: SemanticNodeRead<'rule'>, display: FragmentDisplay): RuleSummary {
	const data = read.data as Record<string, unknown>
	const ids = (value: unknown): readonly string[] | undefined => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined
	return {
		id: read.id,
		revision: read.revision,
		rank: typeof data.rank === 'string' ? data.rank : '',
		statement: display.show(data.statement).text,
		...(read.deleted ? { deleted: true as const } : {}),
		...(ids(data.constrains) ? { constrains: ids(data.constrains)! } : {}),
		...(data.uiNotNeeded === true ? { uiNotNeeded: true as const } : {}),
		...(data.normalizationNotNeeded === true ? { normalizationNotNeeded: true as const } : {}),
	}
}

async function findNodeById(source: SemanticSource, id: string, options: SemanticNodeReadOptions): Promise<NodeRead> {
	const skipped: Diagnostic[] = []
	if (!isUuidV7(id)) return { diagnostics: skipped }
	for (const kind of SEMANTIC_RESOURCE_KINDS) {
		let read: SemanticNodeRead<typeof kind> | undefined
		try { read = await readSemanticNode(source, kind, id) }
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
			throw new SemanticReadError('semantic.unreadable_resource', `The ${kind} ${id} cannot be read (${error.code}); it was changed outside specdesk.`)
		}
		if (!read) continue
		const replay = kind === 'scenario' ? await scenarioReplay(source, read.data, read.deleted) : undefined
		// 讀 Rule 時讀不懂的 Feature 檔案、讀 Feature 時讀不懂的 Rule 檔案（可能屬於它）記進 `skipped`。
		const viaParent = kind === 'rule' && !read.deleted && await parentDeleted(source, read.data, skipped)
		const display = new FragmentDisplay(source, skipped)
		const featureRules = kind === 'feature' ? (await readEach(source, 'rule', skipped)).filter(rule => rule.data[RULE_PARENT_FIELD] === id) : []
		const field = kind === 'rule' ? 'statement' : kind === 'noun' ? 'definition' : undefined
		await display.load([...fragmentSlots(kind, read.data).map(slot => slot.value), ...featureRules.map(rule => rule.data.statement)])
		const rules = kind === 'feature' ? groupRules(featureRules, options.includeDeletedRules === true, display).get(id) ?? [] : undefined
		const shown = field ? display.show(read.data[field]) : undefined
		// 片段陣列換成帶顯示欄位的片段（F-03、F-06）；Scenario 另外帶每一步的顯示字串（`stepsText`，依段落）。
		const decorated = mapFragmentSlots(kind, read.data, value => display.show(value).fragments) as JsonObject
		const data = await decorateLifecycleRefs(kind, decorated, lifecycleModels(source)) as Record<string, unknown>
		// 例子表的 key 檢視（W-03f，`examples-key-view.ts`）：欄、`values` 和 `expect` 的 key、值寫名稱，原樣寫回時存檔逐字相同；步驟的顯示字串裡值的佔位寫
		// 欄的名稱。
		let valueText: ((column: string) => string) | undefined
		let exampleResults: SemanticNodeView['examples']
		let examplesColumns: readonly ExampleColumnName[] | undefined
		if (kind === 'scenario' && Object.hasOwn(read.data, EXAMPLES_FIELD)) {
			const unreadable: string[] = []
			const world = await worldFromSource(source, unreadable)
			for (const path of unreadable) if (!skipped.some(item => item.path === path)) skipped.push({ code: 'semantic.unreadable_resource', path, message: 'This file cannot be read, so it was left out when resolving the examples table; it was changed outside specdesk.' })
			const lifecycles = await exampleLifecycles(source, read.data)
			const rows = await exampleRowResults(read.data, read.deleted, { world, lifecycles, lifecycleDomains: lifecycleDomainResolver(source), fixture: await exampleFixtures(source, read.data) })
			exampleResults = 'rows' in rows ? rows : {}
			// 受測的操作（D464、D490）：結果欄和 after 欄的稱呼靠它解析。
			const operation = operationUnderTest(read.data, id => world.operation(id)).id
			data[EXAMPLES_FIELD] = examplesKeyView(read.data[EXAMPLES_FIELD], world, lifecycles, operation)
			if (options.examplesColumns) examplesColumns = examplesColumnViews(read.data[EXAMPLES_FIELD], world, lifecycles, operation)
			const names = examplesColumnNames(read.data[EXAMPLES_FIELD], examplesColumnInfos(read.data[EXAMPLES_FIELD], world, lifecycles, operation))
			valueText = column => `{{value:${names.get(column) ?? column}}}`
		}
		const stepsText = kind === 'scenario' ? scenarioStepsText(read.data, display, valueText) : undefined
		// 公式和 Predicate、名詞的型別（W-03d）：key 檢視，以及依賴、由結構產生的文字和 JSON Schema。
		let definitions: readonly DefinitionView[] | undefined
		let properties: readonly PropertyView[] | undefined
		let dataVersions: DataVersions | undefined
		let typed: NounView | undefined
		let unchecked: ExpressionWorld | undefined
		let decisionTableColumns: readonly DecisionTableColumnName[] | undefined
		let decisionTableCheck: DecisionTableCheckView | undefined
		const linksPredicate = Array.isArray(read.data.anchors) && read.data.anchors.some(anchor => isRecord(anchor) && typeof anchor.predicate === 'string')
		const onNoun = Array.isArray(read.data.anchors) && read.data.anchors.some(anchor => isRecord(anchor) && typeof anchor.nounId === 'string')
		if (kind === 'rule' && (Object.hasOwn(read.data, 'expression') || Object.hasOwn(read.data, 'decisionTable') || linksPredicate || onNoun)) {
			const unreadable: string[] = []
			const world = await worldFromSource(source, unreadable)
			for (const path of unreadable) if (!skipped.some(item => item.path === path)) skipped.push({ code: 'semantic.unreadable_resource', path, message: 'This file cannot be read, so it was left out when resolving the formulas, predicates and decision table; it was changed outside specdesk.' })
			dataVersions = ruleDataVersions(world, id)
			if (Object.hasOwn(read.data, 'expression')) {
				data.expression = ruleExpressionKeyView(read.data.expression, world)
				// 主張檢查到哪裡（W-03g2）由 {@link completeNodeRead} 補上：要等證明，不在讀內容的鎖裡算（D499）。
				definitions = ruleDefinitionContents(world, id)
				const views = rulePropertyContents(world, id)
				if (views.length > 0) properties = views
				unchecked = world
			}
			// 決策表的 key 檢視（W-03e，`decision-table-key-view.ts`）：欄、值和輸出寫名稱，原樣寫回時存檔逐字相同。
			if (Object.hasOwn(read.data, 'decisionTable')) {
				const lifecycles = await loadedLifecycles(source, read.data)
				data.decisionTable = decisionTableKeyView(read.data.decisionTable, world, lifecycles, id, read.data.anchors)
				// 決策表的例子（D440）存規則的 ID，讀出寫那條規則的 `key`；找不到時照存檔原樣。
				const example = read.data[RULE_DECISION_TABLE_EXAMPLE_FIELD]
				const exampleRule = isRecord(read.data.decisionTable) && Array.isArray(read.data.decisionTable.rules) ? read.data.decisionTable.rules.find(rule => isRecord(rule) && rule.id === example) : undefined
				if (isRecord(exampleRule) && typeof exampleRule.key === 'string') data[RULE_DECISION_TABLE_EXAMPLE_FIELD] = exampleRule.key
				if (options.decisionTableColumns) decisionTableColumns = decisionTableColumnNames(read.data.decisionTable, world, lifecycles, read.data.anchors)
				if (options.decisionTableCheck) {
					const report = await ruleDecisionTableReport(read.data, { world, lifecycles: lifecycleDomainResolver(source), rule: id })
					decisionTableCheck = decisionTableCheckView(report.findings, report.analysis, decisionTableRegionNaming(read.data.decisionTable, world, lifecycles, read.data.anchors))
				}
			}
			// invariant 錨點連到的 Predicate（W-03g1，`anchor-predicate-key-view.ts`）：寫回會解析回同一個 ID 時寫名稱。
			if (linksPredicate) data.anchors = anchorPredicateKeyView(data.anchors, id, world) as JsonValue
			// 形狀的錨點（`shape-anchors.ts`）：欄位寫 `key` 的路徑。
			if (onNoun) data.anchors = shapeAnchorKeyView(data.anchors, world) as JsonValue
			// `{ state, in }`（D463 (2)）：key 檢視之後，`member`、`in` 換成 `{ id, key }`。
			if (Object.hasOwn(read.data, 'expression')) Object.assign(data, { expression: (await decorateStateRefs({ expression: data.expression }, lifecycleModels(source))).expression })
		}
		if (kind === 'noun' && Object.hasOwn(read.data, 'type')) {
			// 集合（D466）的值域要讀 `of` 指到的 enum 名詞，ref（D467）要讀 `list` 指到的 list 名詞（遞移：它的 ref 和集合也要解析得到），欄位沿用的名詞（`{ noun }`，D498 (3)）要讀那個名詞的型別：只多讀那幾個名詞
			// （讀不懂或不存在時這個名詞當成沒有型別，和公式裡相同）。
			const resources: WorldResource[] = [{ kind: 'noun', id, deleted: read.deleted, data: read.data }]
			const seen = new Set([id])
			const pending = typeReferences(read.data.type).map(reference => reference.target)
			while (pending.length > 0) {
				const target = pending.shift()!
				if (seen.has(target)) continue
				seen.add(target)
				const stored = await source.collection('noun').read(target).catch((error: unknown) => {
					if (error instanceof PersistenceError) return undefined
					throw error
				})
				if (!stored || !isRecord(stored.data)) continue
				resources.push({ kind: 'noun', id: target, deleted: stored.deleted, data: stored.data as JsonObject })
				pending.push(...typeReferences(stored.data.type).map(reference => reference.target))
			}
			data.type = nounTypeKeyView(read.data.type, noun => resources.find(resource => resource.id === noun)?.data.type)
			const world = new ExpressionWorld(resources)
			typed = nounView(world, id)
			// 一開始的值（17 §9.1）和例子列的一格同一種寫法。
			if (Object.hasOwn(read.data, INITIAL_FIELD)) data.initial = storedToKeyValue(read.data.initial, exampleColumnInfo({ noun: id }, world, () => undefined)) as JsonValue
		}
		if (kind === 'noun' && read.data.per !== undefined) data.per = await perReadView(source, read.data.per)
		// 操作（D463）：`params`、`changes`、`returns` 寫 `{ id, key }`，`whenUnavailable`、`whenExists` 寫結果的 `key`。
		if (kind === 'operation') Object.assign(data, await operationReadView(source, data as JsonObject))
		// 由定義算出的名詞（D468，`defined-by-key-view.ts`）：`definedBy` 寫回會解析回同一個 ID 時寫名稱（輸出寫 `<表>.<輸出>`）。
		if (kind === 'noun' && Object.hasOwn(read.data, DEFINED_BY_FIELD)) data.definedBy = await definedByReadView(source, id, read, skipped)
		const unmarked = kind === 'rule' && !read.deleted && !viaParent ? statementUnmarkedNumbers(read.data) : []
		return {
			view: {
				// Feature 舊的 `mainScenario` 讀成一項的 `keyScenarios`（D460 第 (2) 點），讀到的內容可以原樣寫回。暫時的相容（D460 第 (2) 點；owner 2026-12-19 要求記下來、不要殘留，D477）：`specdesk-spec` 的 Feature 都改成 `keyScenarios` 之後移除（docs/plan/spec-migration-record.md §4.8 的相容清單）。
				node: { kind, id, deleted: read.deleted || viaParent, ...(viaParent ? { parentDeleted: true as const } : {}), data: kind === 'feature' ? featureReadData(data as JsonObject) : data as JsonObject, ...(shown ? { [`${field}Text`]: shown.text } : {}), ...(stepsText ? { stepsText } : {}) },
				resource: refOf(kind, read, display),
				diagnostics: read.diagnostics,
				...(rules ? { rules } : {}),
				...(replay ? { replay } : {}),
				...(exampleResults ? { examples: exampleResults } : {}),
				...(examplesColumns ? { examplesColumns } : {}),
				...(definitions ? { definitions } : {}),
				...(properties ? { properties } : {}),
				...(dataVersions ? { dataVersions } : {}),
				...(unmarked.length > 0 ? { unmarkedNumbers: unmarked } : {}),
				...(decisionTableColumns ? { decisionTableColumns } : {}),
				...(decisionTableCheck ? { decisionTableCheck } : {}),
				...(typed ? { noun: typed } : {}),
			},
			diagnostics: skipped,
			...(unchecked ? { unchecked } : {}),
		}
	}
	let lifecycle: LifecycleRead | undefined
	try { lifecycle = await readLifecycle(source, id) }
	catch (error) {
		if (!(error instanceof PersistenceError)) throw error
		throw new SemanticReadError('semantic.unreadable_resource', `The lifecycle ${id} cannot be read (${error.code}); it was changed outside specdesk.`)
	}
	if (lifecycle) {
		// 內容本身不合法（繞過服務的修改）時，和其他節點一樣列在 `diagnostics`；建議性診斷只在 `lifecycle.findings`。
		const model = lifecycleModelOf(lifecycle.data)
		// 檢查結果的位置換成 key 檢視的名稱位置（D353）；內容不合法時沒有 key 檢視，維持檔案裡的位置。
		const place = model ? lifecycleKeyViewPath(model.doc) : (path: string) => path
		const check = { ...lifecycle.check, findings: lifecycle.check.findings.map(item => ({ ...item, path: place(item.path) })) }
		const invalid = check.findings.filter(item => item.level === 'invalid').map(item => ({ code: item.code, path: item.path, message: item.message }))
		const views = model && options.lifecycleViews !== undefined && options.lifecycleViews.length > 0 && lifecycle.check.status !== 'invalid'
			? keyedLifecycleViews(model, options.lifecycleViews)
			: undefined
		const data = model ? lifecycleKeyView(model.doc) : lifecycle.data
		return { view: { node: { kind: LIFECYCLE_RESOURCE_KIND, id, deleted: lifecycle.deleted, data: data.per === undefined ? data : { ...data, per: await perReadView(source, data.per) } }, resource: refOf(LIFECYCLE_RESOURCE_KIND, lifecycle), diagnostics: invalid, lifecycle: check, ...(views ? { lifecycleViews: views } : {}) }, diagnostics: skipped }
	}
	return { diagnostics: skipped }
}

/** 例子表的範例資料（W-03f），先讀好、同步查詢；讀不懂的檔案算不存在。 */
async function exampleFixtures(source: SemanticSource, data: JsonObject): Promise<(id: string) => ExampleFixture | undefined> {
	const loaded = new Map<string, ExampleFixture>()
	const examples = data[EXAMPLES_FIELD]
	const rows = isRecord(examples) && Array.isArray(examples.rows) ? examples.rows : []
	for (const row of rows) {
		for (const value of isRecord(row) && isRecord(row.values) ? Object.values(row.values) : []) {
			const id = isRecord(value) ? value.fixture : undefined
			if (typeof id !== 'string' || !isUuidV7(id) || loaded.has(id)) continue
			try {
				const stored = await source.collection('fixture').read(id)
				if (stored) loaded.set(id, { deleted: stored.deleted, value: stored.data.value, ...(typeof stored.data.noun === 'string' ? { noun: stored.data.noun } : {}) })
			}
			catch (error) {
				if (!(error instanceof PersistenceError)) throw error
			}
		}
	}
	return id => loaded.get(id)
}

/** 例子表的狀態欄和 `eventPath` 要的 Lifecycle（W-03f），先讀好、同步查詢；讀不懂的檔案算不存在。 */
async function exampleLifecycles(source: SemanticSource, data: JsonObject): Promise<ExampleLifecycleLookup> {
	const loaded = new Map<string, Readonly<{ deleted: boolean; model?: LifecycleModel }>>()
	const examples = data[EXAMPLES_FIELD]
	const inputs = isRecord(examples) && Array.isArray(examples.inputs) ? examples.inputs : []
	const eventPath = isRecord(data.eventPath) ? data.eventPath.lifecycleId : undefined
	for (const column of [...inputs, { source: { lifecycleId: eventPath } }]) {
		const id = isRecord(column) && isRecord(column.source) ? column.source.lifecycleId : undefined
		if (typeof id !== 'string' || !isUuidV7(id) || loaded.has(id)) continue
		try {
			const stored = await source.collection(LIFECYCLE_RESOURCE_KIND).read(id)
			const model = stored ? lifecycleModelOf(stored.data) : undefined
			if (stored) loaded.set(id, { deleted: stored.deleted, ...(model ? { model } : {}) })
		}
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
		}
	}
	return id => loaded.get(id)
}

/** 決策表的 key 檢視要的 Lifecycle（Lifecycle 欄和 condition 錨點的），先讀好、同步查詢。 */
export async function loadedLifecycles(source: SemanticSource, data: JsonObject): Promise<LifecycleModelLookup> {
	const ids = new Set<string>()
	for (const reference of decisionTableReferences(data.decisionTable)) if (reference.kind === 'lifecycle') ids.add(reference.target)
	if (Array.isArray(data.anchors)) for (const anchor of data.anchors) if (isRecord(anchor) && typeof anchor.lifecycleId === 'string') ids.add(anchor.lifecycleId)
	const models = lifecycleModels(source)
	const loaded = new Map<string, LifecycleModel | undefined>()
	for (const id of ids) loaded.set(id, await models(id))
	return id => loaded.get(id)
}

/** 讀 Lifecycle 的模型（給引用換成 `{ id, key }`）：不存在、讀不懂或內容不合法時是 `undefined`；同一次讀取裡每份只讀一次。 */
function lifecycleModels(source: SemanticSource): LifecycleModelSource {
	const seen = new Map<string, Promise<LifecycleModel | undefined>>()
	return (id: string) => {
		let found = seen.get(id)
		if (!found) {
			found = (async () => {
				if (!isUuidV7(id)) return undefined
				try {
					const stored = await source.collection(LIFECYCLE_RESOURCE_KIND).read(id)
					return stored ? lifecycleModelOf(stored.data) : undefined
				}
				catch (error) {
					if (error instanceof PersistenceError) return undefined
					throw error
				}
			})()
			seen.set(id, found)
		}
		return found
	}
}

/**
 * Lifecycle 的檢視（11 §7.5）：在 ID 名稱模式的編譯結果上算（D337），結果裡的編譯名稱換成元素的 `key`（狀態寫成 D256 的路徑），給人看。
 * `config` 是以 `key` 為名稱編譯的 Config（D337：只給人看的 Config 檢視）。
 */
export function keyedLifecycleViews(model: LifecycleModel, which: readonly LifecycleViewName[]): LifecycleViews {
	const computed = lifecycleViews(model.compiled.data, defineLifecycleModel(model.compiled.config), which)
	const rename = (value: unknown): unknown => {
		if (typeof value === 'string') return value.replaceAll(/x[0-9a-f]{32}/gu, name => model.displayName(name))
		if (Array.isArray(value)) return value.map(rename)
		if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [rename(key) as string, rename(item)]))
		return value
	}
	return {
		...rename(computed) as LifecycleViews,
		...(which.includes('config') ? { config: compileLifecycle(model.doc, 'key').config as unknown as JsonValue } : {}),
	}
}

export type OutlineEntry = Readonly<{
	kind: OutlineKind
	id: string
	revision: ResourceRevision
	deleted?: true
	title: string
	/** 名詞和操作才有：它的 `key`（名稱空間裡的名稱，D340、D463）。 */
	key?: string
	motivates?: readonly string[]
	demonstrates?: readonly string[]
	/** Feature 才有：它的 Rule，依 `rank` 再依 ID。 */
	rules?: readonly RuleSummary[]
	/** Feature 才有：所屬的章（章清單裡有的才算；沒有分章或指到清單裡沒有的章時沒有，排在「未分章」，D460）。 */
	chapter?: string
	/** Feature 才有：工具配發的排序鍵（D460 之前寫的 Feature 沒有）。 */
	rank?: string
}>

/** 大綱的章清單（`semantic/chapters.json`，D460）：依章的順序；`revision` 是 `chapters` 操作要帶的 `expectedRevision`，檔案還不存在時沒有。 */
export type OutlineChapters = Readonly<{ revision?: ResourceRevision; list: readonly Chapter[] }>

/** `diagnostics`：讀不懂、所以略過的檔案。 */
export type SemanticOutline = Readonly<{ entries: readonly OutlineEntry[]; chapters: OutlineChapters; nextCursor?: string; diagnostics: readonly Diagnostic[] }>

export type OutlineOptions = Readonly<{ kinds?: readonly OutlineKind[]; includeDeleted?: boolean; cursor?: string; limit?: number }>

/**
 * 大綱：依種類（Story、Feature、Scenario、名詞、Lifecycle）再依 ID 排列，Rule 列在所屬的 Feature 底下（`rules`，依 `rank` 再依 ID）。Feature 照章的順序
 * 排，每章裡依 `rank` 再依 ID，最後是「未分章」（沒有分章或 `chapter` 指到清單裡沒有的章，D460 第 (4)、(5) 點）；回應附上章的清單（`chapters`）。`parent`
 * 不存在或不是 Feature 的 Rule 不在大綱裡（validate 會報 error，D110），用搜尋或 ID 讀得到。`cursor` 是上一頁的 `nextCursor`
 * （`<種類>:<ID>`），從它之後接著列；頁和頁之間不保證是同一個版本（每一筆都帶 revision，寫入時照樣比對）。
 */
export async function semanticOutline(source: SemanticSource, options: OutlineOptions = {}): Promise<SemanticOutline> {
	const kinds = OUTLINE_KINDS.filter(kind => !options.kinds || options.kinds.includes(kind))
	const limit = Math.min(Math.max(options.limit ?? DEFAULT_OUTLINE_LIMIT, 1), MAX_OUTLINE_LIMIT)
	const after = parseCursor(options.cursor)
	const includeDeleted = options.includeDeleted === true
	const entries: OutlineEntry[] = []
	const skipped: Diagnostic[] = []
	let rulesByParent: ReadonlyMap<string, readonly RuleSummary[]> | undefined
	const chapters = await outlineChapters(source)
	const chapterOrder = new Map(chapters.list.map((chapter, index) => [chapter.id, index]))
	for (const kind of kinds) {
		if (after && OUTLINE_KINDS.indexOf(kind) < OUTLINE_KINDS.indexOf(after.kind)) continue
		let reads = kind === LIFECYCLE_RESOURCE_KIND ? await readLifecycles(source, { includeDeleted }, skipped) : (await readEach(source, kind, skipped)).filter(read => includeDeleted || !read.deleted)
		if (kind === 'feature') reads = [...reads].sort((a, b) => compareFeatures(a.data, a.id, b.data, b.id, chapterOrder))
		// 從游標之後接著列：Feature 照上面的順序找游標的位置（找不到時游標失效），其他種類照 ID。
		let start = 0
		if (after && kind === after.kind) {
			start = kind === 'feature' ? reads.findIndex(read => read.id === after.id) + 1 : reads.findIndex(read => read.id > after.id)
			if (kind === 'feature' && start === 0) throw new SemanticReadError('semantic.invalid_cursor', 'The Feature the cursor points at is no longer in the outline; read the outline again from the start.')
			if (start < 0) start = reads.length
		}
		if (kind === 'feature' && !rulesByParent) {
			// Feature 底下的 Rule 列出 statement 的顯示字串（21 §2「大綱和搜尋」〔推得：D324〕）。
			const rules = await readEach(source, 'rule', skipped)
			const display = new FragmentDisplay(source, skipped)
			display.prime('rule', rules)
			display.prime('feature', reads)
			await display.load(rules.filter(rule => includeDeleted || !rule.deleted).map(rule => rule.data.statement))
			rulesByParent = groupRules(rules, includeDeleted, display)
		}
		for (const read of reads.slice(start)) {
			if (entries.length === limit) return { entries, chapters, nextCursor: `${entries.at(-1)!.kind}:${entries.at(-1)!.id}`, diagnostics: skipped }
			entries.push(outlineEntry(kind, read, rulesByParent, chapterOrder))
		}
	}
	return { entries, chapters, diagnostics: skipped }
}

/** 章的清單（D460）：檔案不存在、讀不懂或內容不合法時沒有章（讀不懂的由 validate 報）；`revision` 照讀到的檔案。 */
async function outlineChapters(source: SemanticSource): Promise<OutlineChapters> {
	const document = await source.chapters?.()
	if (!document) return { list: [] }
	return { ...(document.revision ? { revision: document.revision } : {}), list: chaptersOf(document.data) }
}

/** Feature 所屬、章清單裡有的章；沒有時是 `undefined`（「未分章」）。 */
export function effectiveChapter(data: JsonObject, chapterOrder: ReadonlyMap<string, number>): string | undefined {
	const chapter = data[FEATURE_CHAPTER_FIELD]
	return typeof chapter === 'string' && chapterOrder.has(chapter) ? chapter : undefined
}

/**
 * Feature 的順序（D460）：章的順序（未分章最後），同一章裡依 `rank`、再依 ID；沒有 `rank` 的在最前面（{@link compareFeatureRanks}，D477）。
 * 沒有 `rank` 的部分是暫時的相容（D477）：移除條件見 docs/plan/spec-migration-record.md §4.8 的相容清單。
 */
export function compareFeatures(a: JsonObject, aId: string, b: JsonObject, bId: string, chapterOrder: ReadonlyMap<string, number>): number {
	const group = (data: JsonObject) => {
		const chapter = effectiveChapter(data, chapterOrder)
		return chapter === undefined ? chapterOrder.size : chapterOrder.get(chapter)!
	}
	return group(a) - group(b) || compareFeatureRanks({ id: aId, rank: a.rank }, { id: bId, rank: b.rank })
}

/** Rule 依 `parent` 分組，每組依 `rank` 再依 ID 排序；`includeDeleted` 時包括帶刪除標記的 Rule。statement 是顯示字串（要先 `load`）。 */
function groupRules(rules: readonly SemanticNodeRead<'rule'>[], includeDeleted: boolean, display: FragmentDisplay): ReadonlyMap<string, readonly RuleSummary[]> {
	const groups = new Map<string, SemanticNodeRead<'rule'>[]>()
	for (const rule of rules) {
		const parent = rule.data[RULE_PARENT_FIELD]
		if ((!includeDeleted && rule.deleted) || typeof parent !== 'string') continue
		const list = groups.get(parent)
		if (list) list.push(rule)
		else groups.set(parent, [rule])
	}
	return new Map([...groups].map(([parent, list]) => [parent, list.sort((a, b) => compareRules({ id: a.id, rank: a.data.rank }, { id: b.id, rank: b.data.rank })).map(rule => ruleSummary(rule, display))]))
}

/** 游標格式不對時丟出 {@link SemanticReadError}。 */
function parseCursor(cursor: string | undefined): Readonly<{ kind: OutlineKind; id: string }> | undefined {
	if (cursor === undefined) return undefined
	const [kind, id, ...rest] = cursor.split(':')
	if (rest.length > 0 || !(OUTLINE_KINDS as readonly string[]).includes(kind ?? '') || !isUuidV7(id))
		throw new SemanticReadError('semantic.invalid_cursor', 'cursor is the nextCursor of the previous page.')
	return { kind: kind as OutlineKind, id: id! }
}

function outlineEntry(kind: OutlineKind, read: StoredRead, rulesByParent: ReadonlyMap<string, readonly RuleSummary[]> | undefined, chapterOrder: ReadonlyMap<string, number>): OutlineEntry {
	const chapter = kind === 'feature' ? effectiveChapter(read.data, chapterOrder) : undefined
	const data = read.data as Record<string, unknown>
	const ids = (value: unknown): readonly string[] | undefined => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined
	return {
		kind,
		id: read.id,
		revision: read.revision,
		...(read.deleted ? { deleted: true as const } : {}),
		title: titleOf(kind, read.data),
		...(kind === 'story' ? { motivates: ids(data.motivates) ?? [] } : {}),
		...(kind === 'scenario' ? { demonstrates: ids(data.demonstrates) ?? [] } : {}),
		...(kind === 'feature' ? { rules: rulesByParent?.get(read.id) ?? [], ...(chapter === undefined ? {} : { chapter }), ...(typeof data.rank === 'string' ? { rank: data.rank } : {}) } : {}),
		...((kind === 'noun' || kind === 'operation') && typeof data.key === 'string' ? { key: data.key } : {}),
	}
}

export type SearchMatch = Readonly<{
	kind: SemanticReadKind
	id: string
	/** 資源的 title（Lifecycle 是主體的 title），或 Rule statement 的顯示字串。 */
	label: string
	/** 符合的欄位（JSON pointer，相對於節點）。 */
	fields: readonly string[]
	resource: SemanticResourceRef
}>

/** `diagnostics`：讀不懂、所以略過的檔案。 */
export type SemanticSearch = Readonly<{ matches: readonly SearchMatch[]; truncated: boolean; diagnostics: readonly Diagnostic[] }>

export type SearchOptions = Readonly<{ query: string; kinds?: readonly SemanticReadKind[]; limit?: number }>

/**
 * 在節點的文字欄位裡找子字串（不分大小寫）：title、summary、actor、goal、value、步驟文字、notes，名詞的 `key`（F-02）；Rule 的
 * statement 和名詞的 `definition` 比對顯示字串，文字片段和引用目標的顯示文字都算（F-03，21 §2〔推得：D324〕）；Lifecycle 是主體的 title、summary、元素的 title、狀態的敘述和 notes（`fields` 是 key 檢視的名稱位置，
 * 例如 `/subject/title`、`/machines/<機器 key>/events/<事件 key>/title`，D353）。不列出實際上已軟刪除的資源（D58；Rule 包括所屬的 Feature 已軟刪除）。
 * 結果依種類（Story、Feature、Rule、Scenario、名詞、Lifecycle）、ID 排列，超過 `limit` 時 `truncated`。
 */
export async function searchSemanticNodes(source: SemanticSource, options: SearchOptions): Promise<SemanticSearch> {
	const needle = options.query.toLowerCase()
	const limit = Math.min(Math.max(options.limit ?? DEFAULT_SEARCH_LIMIT, 1), MAX_SEARCH_LIMIT)
	const wanted = (kind: SemanticReadKind) => !options.kinds || options.kinds.includes(kind)
	const matches: SearchMatch[] = []
	const skipped: Diagnostic[] = []
	let truncated = false
	const push = (match: SearchMatch): boolean => {
		if (matches.length === limit) {
			truncated = true
			return false
		}
		matches.push(match)
		return true
	}
	let deletedFeatures: ReadonlySet<string> | undefined
	const display = new FragmentDisplay(source, skipped)
	const reads = new Map<SemanticResourceKind, readonly SemanticNodeRead<SemanticResourceKind>[]>()
	for (const kind of SEMANTIC_RESOURCE_KINDS) {
		if (wanted(kind) || (kind === 'feature' && wanted('rule'))) reads.set(kind, await readEach(source, kind, skipped))
	}
	// 顯示要用的 Rule、名詞、Feature 已經讀過的放進快取，再讀引用的目標（F-03）。
	display.prime('rule', reads.get('rule') ?? [])
	display.prime('noun', reads.get('noun') ?? [])
	display.prime('feature', reads.get('feature') ?? [])
	await display.load([...(reads.get('rule') ?? []).map(read => read.data.statement), ...(reads.get('noun') ?? []).map(read => read.data.definition), ...(reads.get('scenario') ?? []).filter(read => !read.deleted).flatMap(read => fragmentSlots('scenario', read.data).map(slot => slot.value))])
	for (const kind of SEMANTIC_RESOURCE_KINDS) {
		if (!wanted(kind)) continue
		if (kind === 'rule') deletedFeatures ??= new Set((reads.get('feature') ?? []).filter(read => read.deleted).map(read => read.id))
		for (const read of reads.get(kind) ?? []) {
			if (read.deleted || (kind === 'rule' && deletedFeatures!.has(String(read.data[RULE_PARENT_FIELD])))) continue
			const data = read.data as Record<string, unknown>
			const fields = textFields(data, needle, ['key', 'title', 'summary', 'actor', 'goal', 'value', 'notes'])
			const statementText = kind === 'rule' ? display.show(data.statement).text : undefined
			if (statementText?.toLowerCase().includes(needle)) fields.push('/statement')
			// Scenario 的步驟（片段陣列，F-06）：和 statement 一樣比對顯示字串，位置是那一步的 `text`。
			if (kind === 'scenario') {
				for (const slot of fragmentSlots(kind, data)) {
					if (display.show(slot.value).text.toLowerCase().includes(needle)) fields.push(slot.path)
				}
			}
			// 名詞的 `definition`（片段陣列）：比對顯示字串，符合時位置是整個欄位（跨片段的符合也找得到）。
			if (kind === 'noun' && display.show(data.definition).text.toLowerCase().includes(needle)) fields.push('/definition')
			// 操作的結果（D463）：`key`、`code`、`title`。
			if (kind === 'operation' && Array.isArray(data.outcomes)) {
				for (const [index, outcome] of data.outcomes.entries()) if (isRecord(outcome)) fields.push(...textFields(outcome, needle, ['key', 'code', 'title']).map(field => `/outcomes/${index}${field}`))
			}
			const resource = refOf(kind, read, display)
			if (fields.length > 0 && !push({ kind, id: read.id, label: statementText ?? resource.title, fields, resource })) return { matches, truncated, diagnostics: skipped }
		}
	}
	if (wanted(LIFECYCLE_RESOURCE_KIND)) {
		for (const read of await readLifecycles(source, {}, skipped)) {
			const fields = lifecycleTextFields(read.data, needle)
			const resource = refOf(LIFECYCLE_RESOURCE_KIND, read)
			if (fields.length > 0 && !push({ kind: LIFECYCLE_RESOURCE_KIND, id: read.id, label: resource.title, fields, resource })) return { matches, truncated, diagnostics: skipped }
		}
	}
	return { matches, truncated, diagnostics: skipped }
}

/** Lifecycle 裡符合的文字欄位（key 檢視裡的名稱位置，D353；內容不合法時是檔案裡的位置）：主體的 title、summary，各元素的 title、狀態的敘述，notes。 */
function lifecycleTextFields(data: JsonObject, needle: string): string[] {
	const fields: string[] = []
	const hit = (value: unknown) => typeof value === 'string' && value.toLowerCase().includes(needle)
	if (isRecord(data.subject)) {
		for (const key of ['title', 'summary']) if (hit(data.subject[key])) fields.push(`/subject/${key}`)
	}
	for (const [machineId, machine] of Object.entries(isRecord(data.machines) ? data.machines : {})) {
		if (!isRecord(machine)) continue
		const keyOf = (id: string, element: Record<string, unknown>) => typeof element.key === 'string' ? element.key : id
		const at = jsonPointer('/machines', keyOf(machineId, machine))
		if (hit(machine.title)) fields.push(jsonPointer(at, 'title'))
		for (const field of ['members', 'events', 'observables', 'assertions', 'states']) {
			for (const [id, element] of Object.entries(isRecord(machine[field]) ? machine[field] : {})) {
				if (!isRecord(element)) continue
				for (const text of ['title', 'narrative']) if (hit(element[text])) fields.push(jsonPointer(jsonPointer(jsonPointer(at, field), keyOf(id, element)), text))
			}
		}
	}
	if (hit(data.notes)) fields.push('/notes')
	return fields
}

/**
 * 資源的 title：語意節點的 `title`（Rule 沒有 title，用它被引用時的顯示文字：statement 顯示字串的第一行，D258；`display` 要先 `load`
 * 它的 statement），Lifecycle 的 `subject.title`。
 */
function titleOf(kind: SemanticStoredKind, data: JsonObject, display?: FragmentDisplay): string {
	if (kind === 'rule') return display ? display.ruleTitle(data) : ''
	const holder = kind === LIFECYCLE_RESOURCE_KIND ? data.subject : data
	return isRecord(holder) && typeof holder.title === 'string' ? holder.title : ''
}

function textFields(value: Readonly<Record<string, unknown>>, needle: string, keys: readonly string[]): string[] {
	return keys.filter(key => typeof value[key] === 'string' && (value[key] as string).toLowerCase().includes(needle)).map(key => `/${key}`)
}

function refOf(kind: SemanticStoredKind, read: Readonly<{ id: string; revision: ResourceRevision; deleted: boolean; data: JsonObject }>, display?: FragmentDisplay): SemanticResourceRef {
	return { kind, id: read.id, revision: read.revision, deleted: read.deleted, title: titleOf(kind, read.data, display) }
}

/** 讀取的參數不對。 */
export class SemanticReadError extends Error {
	readonly code: 'semantic.invalid_cursor' | 'semantic.node_not_found' | 'semantic.unreadable_resource' | 'semantic.name_ambiguous' | 'semantic.invalid_query'

	constructor(code: SemanticReadError['code'], message: string) {
		super(message)
		this.name = 'SemanticReadError'
		this.code = code
	}
}

/**
 * 讀名詞的 `definedBy`（D468，`defined-by-key-view.ts`）：只多讀它指到的定義所在的 Rule（公式、Predicate 照名稱表找到持有的 Rule；輸出逐一讀 Rule，
 * 找到持有它的表就停），名稱照整個來源的名稱表（依內容戳記快取，`names.ts`）解析，所以寫名稱還是 ID 的判斷和讀整個 Workspace 相同。
 */
async function definedByReadView(source: SemanticSource, id: string, read: Readonly<{ deleted: boolean; data: JsonObject }>, skipped: Diagnostic[]): Promise<JsonValue> {
	const names = await sourceNameTable(source)
	for (const item of names.unreadable) {
		const path = `semantic/${item.kind}s/${item.id}.json`
		if (!skipped.some(entry => entry.path === path)) skipped.push({ code: 'semantic.unreadable_resource', path, message: 'This file cannot be read, so it was left out when resolving definedBy; it was changed outside specdesk.' })
	}
	const resources: WorldResource[] = [{ kind: 'noun', id, deleted: read.deleted, data: read.data }]
	const readRule = async (rule: string): Promise<WorldResource | undefined> => {
		const stored = await source.collection('rule').read(rule).catch((error: unknown) => {
			if (error instanceof PersistenceError) return undefined
			throw error
		})
		return stored && isRecord(stored.data) ? { kind: 'rule', id: rule, deleted: stored.deleted, data: stored.data as JsonObject } : undefined
	}
	const target = definedByOf(read.data)
	if (target && target.kind !== 'output') {
		const holder = names.byId(target.target)?.resource
		const rule = holder === undefined ? undefined : await readRule(holder)
		if (rule) resources.push(rule)
	}
	else if (target) {
		for (const rule of await source.collection('rule').ids()) {
			const found = await readRule(rule)
			const table = found?.data.decisionTable
			if (!found || !isRecord(table) || !Array.isArray(table.outputs) || !table.outputs.some(output => isRecord(output) && output.id === target.target)) continue
			resources.push(found)
			break
		}
	}
	return definedByKeyView(read.data.definedBy, new ExpressionWorld(resources, names))
}
