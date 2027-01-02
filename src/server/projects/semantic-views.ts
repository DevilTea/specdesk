import type { Diagnostic } from '../../domain/validation'
import { isRecord } from '../../domain/validation'
import type { Chapter } from '../../platform/semantic/chapters'
import type { DerivedIndex } from '../../platform/derived-index/index'
import { coverageWithDecisions } from '../../platform/handoff/context'
import type { HandoffSource } from '../../platform/handoff/pinned'
import type { ImpactPolicy } from '../../platform/impact/semantic-diff'
import { resourceDeleted } from '../../platform/semantic/anchors'
import type { OutOfRangeView } from '../../platform/semantic/claim-evidence'
import { operationEffectViews, ruleEffectViews, type EffectView } from '../../platform/semantic/effect-views'
import { indexSemanticSource, indexWorld } from '../../platform/semantic/index-contributors'
import { checkedStateModelViews } from '../../platform/semantic/state-model-views'
import { localRelations, type LocalRelations, type RelationNode, type RelationOptions } from '../../platform/semantic/local-relations'
import { nodeTitles, nounReferences } from '../../platform/semantic/node-extras'
import { operationOutcomes } from '../../platform/semantic/operation'
import type { SemanticSource } from '../../platform/semantic/nodes'
import { featurePage, type FeaturePageView } from '../../platform/semantic/feature-page'
import { ruleReadingExample, type RuleReadingExample } from '../../platform/semantic/rule-reading'
import { lifecycleScenarios, scenarioReading, type LifecycleScenarioView, type ScenarioReadingView } from '../../platform/semantic/scenario-reading'
import { nounHints, readingSegments, segmentNouns, stepSegments, type NounHint, type ReadingSegment } from '../../platform/semantic/reading-text'
import { firstExampleRowSteps } from '../../platform/semantic/gherkin'
import { SCENARIO_SECTIONS, type ScenarioSection } from '../../platform/semantic/schema'
import { coveredRanges, validateWith } from '../../platform/derived-index/validate'
import { waiverEvaluator } from '../../platform/handoff/waivers'
import { claimGate, claimsAbout, onlyClaims, type ClaimGate } from '../../platform/semantic/claim-plan'
import { sourceOwner } from './claim-owners'
import { isCurrent, requestOpen } from './claim-wait'
import { completeNodeRead, MAX_OUTLINE_VIEW_LIMIT, readNodeContentById, readSemanticNodeById, semanticOutline, SemanticReadError, type OutlineEntry, type OutlineOptions, type RuleSummary, type SemanticNodeReadOptions, type SemanticNodeView } from '../../platform/semantic/reads'
import { coverageFindingView, ruleExampleValues, specMutationView, type RuleExamplesView } from '../../platform/semantic/rule-examples-view'
import { LIFECYCLE_RESOURCE_KIND } from '../../platform/semantic/schema'
import { ruleSpecMutationOrReason } from '../../platform/semantic/spec-mutation'
import { traceabilityView, type TraceabilityOptions, type TraceabilityView } from '../../platform/semantic/traceability-view'
import type { ProjectActor } from '../../platform/projects/service'
import { PRODUCT_IMPACT_POLICY } from '../../product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import { createSpecSourceReader, type SpecAt, type SpecSourceOptions } from './spec-source'

/**
 * Workbench 的語意規格畫面（P1-26、W-03i1；11 §6〔共識：D116、D142、D264、D265、D312〕）讀的資料：大綱樹、節點檢視、追溯矩陣、局部關聯圖。
 *
 * - **來源**和交接相同（`spec-source.ts`，D84）：`{ branch }` 是長期分支在服務最近一次 fetch 的位置，`{ changeSetId }` 是開啟中的變更集的 head
 *   （預覽）。內容一律從 Git 物件讀，不拿變更集的鎖；每個回應帶 `source` 和 `gitCommit`，畫面寫得出看的是哪一份。變更集 worktree 上的讀取
 *   （`semantic.ts`，還沒有 commit 的寫入也看得到）照舊，給 MCP 的撰寫流程用〔推得：D84、D142〕。
 * - **誰能讀**：所有成員（D122）；不是成員的人當成找不到專案。專案狀態照讀取的規則（29 §8）。
 * - **唯讀**（D9：規格內容由 Agent 透過 MCP 撰寫，Workbench 不寫）：輸出不帶 `revision`（revision 是寫入時比對用的，這裡的內容來自 Git 物件，
 *   不是可以寫入的 worktree）。
 * - **追溯矩陣**和交接的 `readiness` 用同一份覆蓋（`coverageWithDecisions`，D84「同一份計算」）：留言串裡算數的「接受為驗證依據」和 Lifecycle
 *   的豁免照來源帶進去（D278、D391、D394）。覆蓋缺口擋不擋 G2 的 Workspace 設定（D90）還沒有接，和交接相同，一律不擋。
 * - **局部關聯圖**（`local-relations.ts`）：和 Impact 共用衍生索引，一到兩層，不做全域的圖。
 * - **結構化內文**（W-03i2）：節點檢視另外帶決策表的檢查結果和區域（`decisionTableCheck`，和 validate 同一份判斷）、名詞被誰引用
 *   （`referencedBy`，和局部關聯圖同一份引用）；一條 Rule 和例子有關的讀取在 `ruleExamples`（公式和 Predicate 在例子上的值、邊界覆蓋和
 *   建議的例子列，覆蓋和追溯矩陣同一份；規格 mutation 要求了才算，D345、D360「按需計算、不放 validate」的出口在這裡）。都只是把已經有的
 *   計算讀出來，不新增診斷〔推得：D265、D347、D360〕。
 */

export type SemanticViewAt = SpecAt

type Sourced = Readonly<{ source: HandoffSource; gitCommit: string }>

export type OutlineEntryView = Omit<OutlineEntry, 'revision' | 'rules'> & Readonly<{ rules?: readonly Omit<RuleSummary, 'revision'>[] }>

/** `chapters`：章的清單（D460），依章的順序；大綱照它分組。 */
export type SemanticOutlineView = Sourced & Readonly<{ entries: readonly OutlineEntryView[]; chapters: readonly Chapter[]; nextCursor?: string; diagnostics: readonly Diagnostic[] }>

export type { NounReference } from '../../platform/semantic/node-extras'

export type SemanticNodeSourceView = Sourced & Omit<SemanticNodeView, 'resource' | 'rules'> & Readonly<{
	resource: Omit<SemanticNodeView['resource'], 'revision'>
	rules?: readonly Omit<RuleSummary, 'revision'>[]
	/**
	 * Feature 才有：Feature 頁要的資料（11 §6「Feature 頁」〔共識：D457、D460〕，`feature-page.ts`）。閱讀和作者模式共用；每條 Rule 的標記和每個
	 * 情境的結果來自和追溯矩陣同一份覆蓋（D455 的 `exampleTargets`）。
	 */
	featurePage?: FeaturePageView
	/** Rule 和操作才有，而且有 `effect` 時才有：每個 `effect` 把名詞改成什麼（`effect-views.ts`）；操作的是錨在它上面的每條沒有刪除的 Rule 的。 */
	effects?: readonly EffectView[]
	/** Rule 才有：閱讀模式第 2 層的一個例子（11 §6〔共識：D435 (4)〕，`rule-reading.ts`）。 */
	example?: RuleReadingExample
	/**
	 * 這個節點自己的已知矛盾和覆蓋缺口有幾個（validate 的結果，位置在這個節點的；11 §6〔共識：D435 (2)〕〔推得：D439 (3)〕）：閱讀模式照樣用
	 * 一行寫出來。都沒有時沒有這個欄位。
	 */
	problems?: Readonly<{ knownContradiction: number; coverageGap: number }>
	/**
	 * 這個節點自己的已知矛盾（和 `problems` 同一份 validate 結果，位置在這個節點的）：Workbench 解決留言串、記錄豁免時挑要豁免哪一個
	 * （11 §7.4〔共識：D265、D278、D329〕；Issue #264）。沒有時沒有這個欄位。
	 */
	contradictions?: readonly NodeContradictionView[]
	/**
	 * 這個節點自己有主張還在算（D499）：`problems`、`contradictions` 可能少列，不是沒有問題，過一下再讀。公式、Predicate 和性質標在自己的 `checksPending`，Feature 頁的
	 * Rule 標在那條 Rule 上。
	 */
	checksPending?: true
	/** 同上，但算過沒有結果（檢查中途停了）：再讀一次會重新算。 */
	checksUnavailable?: true
	/** Scenario 才有：閱讀模式第 2 層的步驟（第一列例子的值）和狀態圖上的路徑（11 §6〔共識：D435 (5)〕，`scenario-reading.ts`）。 */
	scenarioReading?: ScenarioReadingView
	/** Lifecycle 才有：`eventPath` 經過它的 Scenario 和各自的路徑（D435 (5)）。 */
	scenarios?: readonly LifecycleScenarioView[]
	/** 分段的文字（名詞的引用標出來，11 §6〔共識：D435 (6)〕，`reading-text.ts`）；沒有可分段的文字時沒有。 */
	readingText?: ReadingTextView
	/** `readingText` 引用到的名詞滑過時顯示的定義和型別（以名詞 ID 為 key）。 */
	nounHints?: Readonly<Record<string, NounHint>>
	/**
	 * Rule 才有：錨點和效果寫的操作結果的名稱（以結果 ID 為 key；D463）。讀回的錨點和效果存結果的 ID，畫面用這裡寫 `key` 和 `title`；找不到的結果（操作
	 * 不存在、結果不在操作裡）不在裡面。沒有錨在操作上的錨點時沒有這個欄位。
	 */
	outcomes?: Readonly<Record<string, OutcomeLabel>>
}>

/** 節點檢視的 `effects`（{@link SemanticNodeSourceView}）。 */
function effectsOf(index: DerivedIndex, node: Readonly<{ kind: string; id: string }>): Readonly<{ effects?: readonly EffectView[] }> {
	const effects = node.kind === 'rule' ? ruleEffectViews(indexWorld(index), node.id) : node.kind === 'operation' ? operationEffectViews(indexWorld(index), node.id) : []
	return effects.length > 0 ? { effects } : {}
}

/** 操作的一個結果的名稱（{@link SemanticNodeSourceView.outcomes}）。 */
export type OutcomeLabel = Readonly<{ key: string; title: string; kind: string; code: string; operation: string }>

/** Rule 的錨點錨在哪些操作上，那些操作的結果的名稱（D463）。 */
export function ruleOutcomeLabels(index: DerivedIndex, data: Readonly<Record<string, unknown>>): Readonly<{ outcomes?: Readonly<Record<string, OutcomeLabel>> }> {
	const operations = new Set((Array.isArray(data.anchors) ? data.anchors : []).flatMap(anchor => isRecord(anchor) && typeof anchor.operationId === 'string' ? [anchor.operationId] : []))
	if (operations.size === 0) return {}
	const labels: Record<string, OutcomeLabel> = {}
	for (const resource of index.resources) {
		if (resource.kind !== 'operation' || !operations.has(resource.id)) continue
		for (const outcome of operationOutcomes(resource.data)) labels[outcome.id] = { key: outcome.key, title: outcome.title, kind: outcome.kind, code: outcome.code, operation: resource.id }
	}
	return { outcomes: labels }
}

/** 一個 Scenario 的步驟，依段落，每一步一串 {@link ReadingSegment}。 */
export type ReadingSteps = Readonly<Record<ScenarioSection, readonly (readonly ReadingSegment[])[]>>

/**
 * 節點檢視分段的文字（D435 (6)）：Rule 的 statement、名詞的定義、Scenario 的步驟（`steps` 留欄名的小標籤，`filledSteps` 填第一列例子的值），
 * Feature 頁每個情境的步驟（`scenarioSteps`，以 Scenario 的 ID 為 key，有例子表時填第一列的值）。Feature 頁的 Rule statement 整句是連到那條
 * Rule 的連結，不再分段。
 */
export type ReadingTextView = Readonly<{
	statement?: readonly ReadingSegment[]
	definition?: readonly ReadingSegment[]
	steps?: ReadingSteps
	filledSteps?: ReadingSteps
	scenarioSteps?: Readonly<Record<string, ReadingSteps>>
}>

/**
 * 節點自己的一個已知矛盾（{@link SemanticNodeSourceView.contradictions}）：診斷碼、位置和 validate 的訊息。位置用豁免的 `finding.path` 那種
 * 不隨順序改變的寫法（例子列寫列 ID，Rule 的錨點寫錨點內容的 digest；`decision-binding.ts` 的 `stableFindingPath`），照原樣當 `finding`
 * 送回去就對得上。`row`：位置在例子表的某一列時那一列的 ID。同一個位置、同一個診斷碼的好幾筆合成一項（一份寫了 `finding` 的豁免全部涵蓋，
 * 11 §7.4），`count` 是幾筆（只有一筆時沒有），`message` 是第一筆的；`reached` 是檢查主張時真的走到的那幾筆和怎麼走到（17 §9.2）。
 */
export type NodeContradictionView = Readonly<{ code: string; path: string; message: string; row?: string; count?: number; reached?: readonly OutOfRangeView[] }>

export type SemanticRuleExamplesView = Sourced & RuleExamplesView

export type SemanticTraceabilityView = Sourced & TraceabilityView

export type RelationNodeView = RelationNode & Readonly<{ title: string }>

export type SemanticRelationsView = Sourced & Omit<LocalRelations, 'nodes'> & Readonly<{ nodes: readonly RelationNodeView[] }>

export type SemanticViewService = Readonly<{
	outline(idOrSlug: string, actor: ProjectActor, at: SemanticViewAt, options?: Omit<OutlineOptions, 'maxLimit'>): Promise<SemanticOutlineView>
	node(idOrSlug: string, actor: ProjectActor, at: SemanticViewAt, id: string, options?: SemanticNodeReadOptions): Promise<SemanticNodeSourceView>
	traceability(idOrSlug: string, actor: ProjectActor, at: SemanticViewAt, options?: TraceabilityOptions): Promise<SemanticTraceabilityView>
	relations(idOrSlug: string, actor: ProjectActor, at: SemanticViewAt, id: string, options?: RelationOptions): Promise<SemanticRelationsView>
	/** 一條 Rule 和例子有關的讀取（W-03i2，`rule-examples-view.ts`）；`mutation` 是要不要算規格 mutation。 */
	ruleExamples(idOrSlug: string, actor: ProjectActor, at: SemanticViewAt, ruleId: string, options?: Readonly<{ mutation?: boolean }>): Promise<SemanticRuleExamplesView>
}>

export type SemanticViewServiceOptions = Omit<SpecSourceOptions, 'workspaceIndex'> & Readonly<{
	/** 衍生索引的設定；預設是產品的設定。 */
	workspaceIndex?: SpecSourceOptions['workspaceIndex']
	/** 節點 digest 的規則（Decision 綁定的 digest）；預設是產品的設定。 */
	impactPolicy?: ImpactPolicy
}>

export type SemanticViewErrorCode = 'semantic.invalid_source' | 'semantic.source_not_found' | 'semantic.source_unavailable'

/** 來源不對、找不到或暫時讀不到。 */
export class SemanticViewError extends Error {
	constructor(readonly code: SemanticViewErrorCode, message: string) {
		super(message)
		this.name = 'SemanticViewError'
	}
}

export const SEMANTIC_VIEW_ERROR_HTTP_STATUS: Readonly<Record<SemanticViewErrorCode, number>> = Object.freeze({
	'semantic.invalid_source': 400,
	'semantic.source_not_found': 404,
	'semantic.source_unavailable': 409,
})

const withoutRevision = <T extends Readonly<{ revision: unknown }>>(value: T): Omit<T, 'revision'> => {
	return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'revision')) as Omit<T, 'revision'>
}

const storedData = (index: DerivedIndex, id: string, kind = 'rule') => index.resources.find(resource => resource.kind === kind && resource.id === id)?.data

/** 讀取輸出的 Scenario（key 檢視的 `data` 和顯示字串）的步驟分段；`values` 是第一列例子的值（以欄 ID 為 key）。 */
function readingSteps(data: Readonly<Record<string, unknown>>, stepsText: Readonly<Record<ScenarioSection, readonly string[]>> | undefined, values?: Readonly<Record<string, string>>, flags?: Readonly<Record<string, boolean | null>>): ReadingSteps {
	const section = (name: ScenarioSection) => {
		const list = Array.isArray(data[name]) ? data[name] as readonly unknown[] : []
		return list.map((step, index) => stepSegments(typeof step === 'object' && step !== null ? (step as Readonly<{ text?: unknown }>).text : undefined, stepsText?.[name][index] ?? '', values, flags))
	}
	return Object.fromEntries(SCENARIO_SECTIONS.map(name => [name, section(name)])) as unknown as ReadingSteps
}

/** 節點檢視分段的文字和名詞的提示（D435 (6)）。 */
async function readingTextOf(index: DerivedIndex, source: SemanticSource, view: SemanticNodeView, extra: Readonly<{ scenario?: ScenarioReadingView; feature?: FeaturePageView }>): Promise<Readonly<{ readingText?: ReadingTextView; nounHints?: Readonly<Record<string, NounHint>> }>> {
	const { kind, data, stepsText } = view.node
	let text: ReadingTextView = {}
	if (kind === 'rule') text = { statement: readingSegments(data.statement) }
	else if (kind === 'noun') text = { definition: readingSegments(data.definition) }
	else if (kind === 'scenario') text = { steps: readingSteps(data, stepsText), ...(extra.scenario?.firstRow ? { filledSteps: readingSteps(data, stepsText, extra.scenario.firstRow.values, extra.scenario.firstRow.flags) } : {}) }
	else if (kind === 'feature' && extra.feature) {
		const scenarioSteps: Record<string, ReadingSteps> = {}
		for (const id of [...extra.feature.keyScenarios, ...extra.feature.otherScenarios]) {
			const scenarioView = (await readSemanticNodeById(source, id)).view
			const filled = await firstExampleRowSteps(source, { id, data: storedData(index, id, 'scenario') ?? {} })
			if (scenarioView) scenarioSteps[id] = readingSteps(scenarioView.node.data, scenarioView.node.stepsText, filled?.values, filled?.flags)
		}
		text = Object.keys(scenarioSteps).length > 0 ? { scenarioSteps } : {}
	}
	const lists = [text.statement, text.definition, ...[text.steps, text.filledSteps, ...Object.values(text.scenarioSteps ?? {})].flatMap(steps => steps ? SCENARIO_SECTIONS.flatMap(name => steps[name]) : [])].filter((list): list is readonly ReadingSegment[] => list !== undefined)
	if (lists.length === 0) return {}
	const hints = await nounHints(source, segmentNouns(lists))
	return { readingText: text, ...(Object.keys(hints).length > 0 ? { nounHints: hints } : {}) }
}

/** 一個節點自己的已知矛盾和覆蓋缺口（和 validate 同一份檢查，只看位置在這個節點的主張），以及已知矛盾的清單（挑要豁免的那一個）。沒有結果的主張記在 `gate`。 */
async function problemsOf(index: DerivedIndex, policy: ImpactPolicy, id: string, gate: ClaimGate): Promise<Readonly<{ problems?: Readonly<{ knownContradiction: number; coverageGap: number }>; contradictions?: readonly NodeContradictionView[] }>> {
	const diagnostics = await validateWith(index, onlyClaims(gate, claimsAbout(indexWorld(index), id)))
	const contradictions = nodeContradictions(diagnostics, id, waiverEvaluator(index, policy).stablePath)
	return { ...problemCounts(diagnostics, id), ...(contradictions.length > 0 ? { contradictions } : {}) }
}

const STABLE_ROW_POSITION = /^\/examples\/rows\/([^/]+)(?:\/|$)/u

/**
 * 位置在 `id` 這個節點的已知矛盾（{@link NodeContradictionView}）。`stablePath` 把 validate 用順序寫的位置換成不隨順序改變的寫法（和記錄豁免時
 * 同一個換法，`handoff/waivers.ts`）。依 validate 的順序，同一個診斷碼和位置只列一次。沒有列出來的走得到的不合型別（`coveredRanges`）排在最後：merge 可能單獨擋它（17 §9.2，D594 (4)），
 * 這裡只看一個版本，分不出來，所以一律列，才選得到。
 */
export function nodeContradictions(diagnostics: readonly Readonly<{ node?: string; kind?: string; code: string; path: string; message: string; reached?: OutOfRangeView }>[], id: string, stablePath: (node: string, path: string) => string): readonly NodeContradictionView[] {
	const found = new Map<string, { code: string; path: string; message: string; row?: string; count: number; reached: OutOfRangeView[] }>()
	for (const diagnostic of [...diagnostics, ...coveredRanges(diagnostics).map(({ item }) => item)]) {
		if (diagnostic.node !== id || diagnostic.kind !== 'knownContradiction') continue
		const path = stablePath(id, diagnostic.path)
		const key = `${diagnostic.code}\u0000${path}`
		const same = found.get(key)
		if (same) {
			same.count += 1
			if (diagnostic.reached) same.reached.push(diagnostic.reached)
			continue
		}
		const row = STABLE_ROW_POSITION.exec(path)?.[1]
		found.set(key, { code: diagnostic.code, path, message: diagnostic.message, ...(row === undefined ? {} : { row }), count: 1, reached: diagnostic.reached ? [diagnostic.reached] : [] })
	}
	return [...found.values()].map(({ count, reached, ...item }) => ({ ...item, ...(count > 1 ? { count } : {}), ...(reached.length > 0 ? { reached } : {}) }))
}

/** 位置在 `id` 這個節點的已知矛盾和覆蓋缺口有幾個（D439 (3)：只算這個節點自己的）；都沒有時是空物件。 */
export function problemCounts(diagnostics: readonly Readonly<{ node?: string; kind?: string }>[], id: string): Readonly<{ problems?: Readonly<{ knownContradiction: number; coverageGap: number }> }> {
	let knownContradiction = 0
	let coverageGap = 0
	for (const diagnostic of diagnostics) {
		if (diagnostic.node !== id) continue
		if (diagnostic.kind === 'knownContradiction') knownContradiction += 1
		else if (diagnostic.kind === 'coverageGap') coverageGap += 1
	}
	return knownContradiction + coverageGap > 0 ? { problems: { knownContradiction, coverageGap } } : {}
}

/** `gate` 是這次讀取的閘門；`part` 另外開一個，分得出哪一部分還不完整，沒有結果的一樣在背景要。 */
type ReadContext = Readonly<{ projectId: string; source: HandoffSource; contains: readonly string[]; gate: ClaimGate; part: () => ClaimGate }>

/** 節點自己有主張沒有結果時的標示：`problems`、`contradictions` 可能少列。還在算的優先寫。 */
function openMarks(gate: ClaimGate): Readonly<{ checksPending?: true; checksUnavailable?: true }> {
	if (gate.open.length === 0) return {}
	return gate.open.some(claim => claim.status.state !== 'unavailable') ? { checksPending: true } : { checksUnavailable: true }
}

export function createSemanticViewService(options: SemanticViewServiceOptions): SemanticViewService {
	const policy = options.impactPolicy ?? PRODUCT_IMPACT_POLICY
	const sources = createSpecSourceReader({ ...options, workspaceIndex: options.workspaceIndex ?? PRODUCT_WORKSPACE_INDEX }, {
		purpose: 'the specification screens',
		// 代碼逐個寫出來（不用樣板字串拼）：Workbench 文案的守門測試照字面找伺服器會送的代碼。
		fail: (failure, message) => failure === 'invalid_input'
			? new SemanticViewError('semantic.invalid_source', message)
			: failure === 'source_not_found' ? new SemanticViewError('semantic.source_not_found', message) : new SemanticViewError('semantic.source_unavailable', message),
		invalidAt: 'Name the source to read (D84, no default): branch for a long-lived branch, or changeSetId for an open change set.',
		changeSetNotOpen: changeSetId => `No open change set ${JSON.stringify(changeSetId)} in this project; read the long-lived branch it was merged into instead (D84).`,
		notLongLived: (branch, longLived) => `${branch} is not a long-lived branch (${longLived.join(', ')}; D83, D84); the specification screens read a long-lived branch or an open change set.`,
	})

	async function reading<T>(idOrSlug: string, actor: ProjectActor, at: SemanticViewAt, view: string, use: (index: DerivedIndex, context: ReadContext) => Promise<T>): Promise<Sourced & T> {
		const projectId = await sources.begin(idOrSlug, actor)
		const source = sources.sourceOf(at)
		// 索引不會變：git session 裡只拿索引，其餘在外面算（留言串的讀取自己拿鎖）。
		const loaded = await sources.read(projectId, source, async ({ index, commit, contains }) => ({ index, commit, contains }))
		// 還沒有結果的主張不等（D499）：內容馬上回，標出哪裡還不知道，在背景算，下一次讀就有。
		const gates: ClaimGate[] = []
		const part = () => {
			const gate = claimGate('now')
			gates.push(gate)
			return gate
		}
		const found = await use(loaded.index, { projectId, source, contains: loaded.contains, gate: part(), part })
		await requestOpen(`${sourceOwner(projectId, source, loaded.commit)}${view}`, gates.flatMap(gate => gate.open), () => isCurrent(options.changeSets, projectId, source, loaded.commit))
		return { source, gitCommit: loaded.commit, ...found }
	}

	/** 追溯矩陣和 Rule 的邊界覆蓋共用的覆蓋（和交接的 `readiness` 同一份計算，D84）。 */
	async function coverageOf(index: DerivedIndex, context: ReadContext) {
		// Decision 錨定在 Rule（接受為驗證依據）或 Lifecycle（豁免）上：只查實際上沒有刪除的。
		const anchors = new Set<string>()
		const lifecycles = new Set<string>()
		for (const resource of index.resources) {
			if (resource.kind === LIFECYCLE_RESOURCE_KIND) lifecycles.add(resource.id)
			if ((resource.kind === 'rule' || resource.kind === LIFECYCLE_RESOURCE_KIND) && !resourceDeleted(index, resource)) anchors.add(resource.id)
		}
		const threads = anchors.size === 0 ? [] : await sources.threadsOf(context.projectId, [...anchors].sort(), context.contains)
		return coverageWithDecisions({ index, policy, source: context.source, threads, lifecycles, gate: context.gate })
	}

	return Object.freeze({
		outline(idOrSlug, actor, at, outlineOptions = {}) {
			return reading(idOrSlug, actor, at, 'outline', async (index) => {
				const outline = await semanticOutline(indexSemanticSource(index), { ...outlineOptions, maxLimit: MAX_OUTLINE_VIEW_LIMIT })
				return {
					entries: outline.entries.map(entry => ({ ...withoutRevision(entry), ...(entry.rules ? { rules: entry.rules.map(withoutRevision) } : {}) })),
					chapters: outline.chapters.list,
					...(outline.nextCursor === undefined ? {} : { nextCursor: outline.nextCursor }),
					diagnostics: outline.diagnostics,
				}
			})
		},

		node(idOrSlug, actor, at, id, nodeOptions = {}) {
			return reading(idOrSlug, actor, at, `node:${id}`, async (index, context) => {
				const source = indexSemanticSource(index)
				const { view, diagnostics } = await completeNodeRead(await readNodeContentById(source, id, { ...nodeOptions, decisionTableColumns: true, decisionTableCheck: true, examplesColumns: true }), context.gate)
				if (!view) throw new SemanticReadError('semantic.node_not_found', `${id} is not a Story, Feature, Rule, Scenario, noun, operation or Lifecycle in this source.`)
				const coverage = view.node.kind === 'feature' ? await coverageOf(index, context) : undefined
				const feature = view.node.kind === 'feature' ? await featurePage(index, source, view.node.id, coverage?.rows ?? []) : undefined
				// 節點自己的主張另外用一個閘門，才知道 `problems` 和 `contradictions` 完不完整。
				const own = context.part()
				const problems = await problemsOf(index, policy, view.node.id, own)
				const scenario = view.node.kind === 'scenario' ? await scenarioReading(source, view.node.id, storedData(index, view.node.id, 'scenario') ?? {}) : undefined
				return {
					...view,
					resource: withoutRevision(view.resource),
					...(view.rules ? { rules: view.rules.map(withoutRevision) } : {}),
					...(view.node.kind === 'noun' ? { referencedBy: await nounReferences(index, id) } : {}),
					...(feature ? { featurePage: feature } : {}),
					...(view.node.kind === 'rule' ? { example: await ruleReadingExample(index, indexWorld(index), source, view.node.id, storedData(index, view.node.id) ?? {}, view.node.data), ...ruleOutcomeLabels(index, storedData(index, view.node.id) ?? {}) } : {}),
					...effectsOf(index, view.node),
					...await checkedStateModelViews(index, view.node, own),
					...(scenario ? { scenarioReading: scenario } : {}),
					...await readingTextOf(index, source, view, { ...(scenario ? { scenario } : {}), ...(feature ? { feature } : {}) }),
					...(view.node.kind === LIFECYCLE_RESOURCE_KIND ? { scenarios: await lifecycleScenarios(source, view.node.id) } : {}),
					...problems,
					...openMarks(own),
					diagnostics: [...view.diagnostics, ...diagnostics.filter(item => !view.diagnostics.includes(item))],
				}
			})
		},

		traceability(idOrSlug, actor, at, traceabilityOptions = {}) {
			return reading(idOrSlug, actor, at, 'traceability', async (index, context) => traceabilityView(index, await coverageOf(index, context), traceabilityOptions))
		},

		relations(idOrSlug, actor, at, id, relationOptions = {}) {
			return reading(idOrSlug, actor, at, 'relations', async (index) => {
				const found = localRelations(index, id, relationOptions)
				if (!found) throw new SemanticReadError('semantic.node_not_found', `${id} is not a node in this source.`)
				const title = await nodeTitles(index, found.nodes)
				return { ...found, nodes: found.nodes.map(node => ({ ...node, title: title(node) })) }
			})
		},

		ruleExamples(idOrSlug, actor, at, ruleId, exampleOptions = {}) {
			return reading(idOrSlug, actor, at, `examples:${ruleId}`, async (index, context) => {
				if (index.resolve(ruleId)[0]?.kind !== 'rule') throw new SemanticReadError('semantic.node_not_found', `${ruleId} is not a Rule in this source.`)
				const world = indexWorld(index)
				const report = await coverageOf(index, context)
				const boundaries = report.rows.find(row => row.nodeId === ruleId)?.boundaries
				return {
					rule: ruleId,
					values: await ruleExampleValues(index, world, ruleId),
					...(boundaries ? { boundaries } : {}),
					findings: report.findings.filter(finding => finding.nodeId === ruleId).map(finding => coverageFindingView(world, finding)),
					...(exampleOptions.mutation ? { mutation: specMutationView(world, await ruleSpecMutationOrReason(index, ruleId)) } : {}),
				}
			})
		},
	})
}
