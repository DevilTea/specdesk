import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord } from '../../domain/validation'
import type { DerivedIndex, IndexedResource } from '../derived-index/index'
import { anchorsOf, isDerivableAnchor, type Anchor, type AnchorKind } from './anchors'
import { validateDecisionTable, type DecisionTable } from './decision-table'
import { checkDecisionTable, type DecisionTableAnalysis, type LifecycleDomainResolver } from './decision-table-check'
import { deriveLifecyclePaths, type DerivedPathOptions, type DerivedPathsStatus } from './derived-paths'
import { checkedScenarioCells, indexLifecycleResolver } from './index-contributors'
import { lifecycleDigest, validateLifecycleData } from './lifecycle'
import { checkLifecycle, type LifecycleCheck } from './lifecycle-check'
import { LIFECYCLE_RESOURCE_KIND } from './schema'

/**
 * 測試依據覆蓋和追溯矩陣（P1-15；11 §6、§7.4、§7.5，18 §2.1，01 §3 的 G2 表，D84、D90、D142、D250、D264、D265、D267、D276、D278、
 * D279、D280）。追溯矩陣（P1-26）和 G2 的 `readiness`（P1-16）都用 {@link computeCoverage} 的同一份結果（11 §6「和 D84 的需求覆蓋、
 * 測試依據覆蓋用同一份計算」），不另外算。
 *
 * **列**：衍生索引裡每條沒有軟刪除的 Rule、Clause 一列（所在的 Feature、Contract 也沒有軟刪除；讀取和交接預設排除已刪除的節點，D252）。
 * 同一個 ID 出現在兩個檔案時（D255，validate 本來就擋 merge）只列一次，用依檔案排序的第一份。依檔案、位置排序。
 *
 * **驗證依據**（11 §6 的表〔共識：D264〕）：每一列至少要有一個被接受的驗證依據，列出全部的依據和種類（{@link CoverageEvidence}）：
 * - `scenario`：有沒有軟刪除的 Scenario 直接 `demonstrates` 這條 Rule、Clause（D84）。`demonstrates` Feature 或 Contract 不展開到它的
 *   Rule、Clause（和 11 §7.5 的檢查標示相同）。這是宣告的關係，和 Scenario 的 `eventPath` 能不能重放無關。
 * - `decision_table`：它的決策表通過檢查器（§8），見下方「通過檢查器」。
 * - `invariant_anchor`：錨定在事件或狀態上的 invariant 錨點，同時滿足 D279 的三個條件：錨定的事件或狀態出現在衍生路徑上（11 §7.5，
 *   依事件效果的覆蓋，`derived-paths.ts`）；那份 Lifecycle 的檢查有完成（`checkLifecycle` 的 `status: 'complete'`，不是檢查沒有完成）；
 *   沒有未豁免的必要 assertion FAIL。描述成「衍生路徑的證據」；不要求有對應的 assertion（D261 的時機）。
 * - `accepted`：人在 review 接受的其他依據（D278）：節點上的 Decision，種類是「接受為驗證依據」，綁定的 digest 和節點目前的 digest
 *   相同；內容改變就失效。
 * - 測試案例（`verifies`，D90）屬於測試案例模組（19），第 1 階段還沒有這種資源，所以沒有這個種類；模組做出來時在這裡加一種依據和
 *   追溯矩陣的一欄（01 §3：「測試案例模組啟用時也算入測試案例」）。
 * - permission 錨點不算覆蓋：錨定的事件出現在衍生路徑上時，Lifecycle 欄顯示「事件可達」（`event_reachable`），不是依據（D264）。
 *   condition、data 錨點只列在 Lifecycle 欄，不是依據。
 * - 標成領域定義（`definition: true`，只有 Rule 有）的 Rule 不算進覆蓋：狀態是 `excluded`，不是缺口（D267、D280）。依據照樣列出。
 *
 * **D279 的細節**〔推得〕：
 * - 錨點所在的 Lifecycle 已軟刪除時不算依據（和 11 §7.5「重放的檢查標示只在 Lifecycle 沒有軟刪除時標上」一致；錨點本身照 D110 只
 *   產生警告），Lifecycle 欄標 `lifecycle_deleted`。
 * - 衍生路徑被截斷（`truncated`，預算或案例數上限）時，已經列出的路徑仍然是模型上合法的路徑，所以路徑上出現的事件、狀態照樣算；
 *   沒出現的是預算用完、沒有查完，照 D276 標成檢查沒有完成（`check_incomplete`），不是 `not_on_derived_path`。permission 錨點相同。
 * - 必要 assertion 的標示在 Lifecycle 外殼的 `assertions`（11 §7.2〔共識：D277〕，P1-25 做寫入），以 assertion 名稱當 key，
 *   `necessary: true` 才算必要；對照的是 `verifyAssertions` 的最上層 assertion（結果的 `path` 是 `['assertions', <名稱>]`）。外殼還沒有
 *   這個欄位時，所有 assertion 都是探索性的（D277），這個條件一定成立。
 * - 豁免（D278）是 Lifecycle 上的 Decision，種類是「豁免」，綁定 `model` 的 digest（18 §2.1）：只改外殼的說明不會讓豁免失效。一份
 *   豁免涵蓋這個 digest 的全部必要 assertion FAIL；依據靠豁免成立時，主張寫出那個 Decision（D265）。
 *
 * **通過檢查器**（11 §6 的檢查標示：「決策表通過檢查器，沒有缺口和矛盾」）：表格本身合法；引用的 Lifecycle、member、狀態都解析得到，
 * 而且 Lifecycle 沒有軟刪除（`decision-table-check.ts` 沒有 `invalid`、`missing_target`、`deleted_target`）；組合數在檢查的上限內，有
 * 分析結果（不是檢查沒有完成）；分析沒有缺口，也沒有矛盾（依 hit policy）；至少有一個可能的組合（0 個可能的組合、沒有任何規則決定結果的
 * 表不算）。重疊、到不了或不會生效的規則、guard 的檢查不影響（11 §6
 * 只列缺口和矛盾）。第 1 階段的缺口是全部宣告的狀態的組合；只算可達的組合（D263）在 P1-33。
 *
 * **檢查標示**（11 §6〔共識：D250、D265〕；{@link CoverageCheckMark}）：和依據分開，標示本身不改變覆蓋算不算通過。每個標示的 `claim`
 * 寫出實際檢查了什麼，不寫籠統的「經過檢查」。三種來源：
 * - `event_path_replay`：Scenario 格。帶 `eventPath` 的 Scenario 在 Lifecycle 上重放成功（`index-contributors.ts` 的
 *   `checkedScenarioCells`：Lifecycle、Scenario 都沒有軟刪除）。
 * - `anchored_event_on_derived_path`：Lifecycle 格，只有 `event` 錨點（任何種類）。錨定的事件出現在衍生路徑上，而且錨定處沒有
 *   assertion FAIL。merifold 的 assertion 結果對不到單一事件，所以這裡用保守的讀法：那份 Lifecycle 的檢查有完成，而且沒有任何
 *   assertion FAIL（必要或探索性、豁免與否都算）；`claim` 照實寫出這一點（見回報）。Lifecycle 已軟刪除時不標。
 * - `decision_table_checker`：Rule 本身那一列（`marks`）。和 `decision_table` 依據同一個條件。
 *
 * **追溯矩陣的欄位**（11 §6〔共識：D142、D250〕）：「Scenario」欄（`scenarios`）列手寫的 Scenario；「Lifecycle」欄（`lifecycle`）列
 * 這條 Rule 的錨點，invariant 錨點標「衍生路徑的證據」、permission 錨點標「事件可達」。決策表和「其他」兩種依據沒有對應的欄，標在
 * Rule 本身那一列（`evidence`、`marks`）。`realizes`（UI）、`governedBy`（API）、`verifies`（測試案例）的欄屬於之後階段的模組，
 * 沒有啟用的模組不顯示欄位（D46），所以第 1 階段的欄位是 {@link TRACEABILITY_COLUMNS}。UI 需求覆蓋（D84，UI 模組）也在之後的階段，
 * 領域定義的 Rule 照 D280 同樣要排除（`definition` 已經在每一列）。
 *
 * **覆蓋缺口**（D265、D276 的第四種診斷）：沒有依據、也不是領域定義的列，各產生一筆 {@link CoverageGap}。是否阻擋 G2 由 Workspace
 * 設定決定，預設不擋（D90、11 §7.4）；Workspace 設定還沒有這個欄位，呼叫端用 {@link CoverageOptions.gapsBlock} 傳入，預設 `false`。
 * G2 的閘門本身在第 6 階段（D265），第 1 階段由 P1-16 的 `readiness` 呈現。
 *
 * **D278 的 Decision**：Decision 的種類（「豁免」「接受為驗證依據」）隨 P1-16 加上，P1-11 的 Decision 還沒有種類，所以預設的來源
 * {@link NO_COVERAGE_DECISIONS} 一律沒有 Decision（`accepted` 依據和豁免都不會出現）。P1-16 接上時，把範圍內節點上的 Decision 轉成
 * {@link CoverageDecision}，並用交接 pin 的 digest（`impact/semantic-diff.ts` 的 `pinDigestOf`）當 {@link CoverageOptions.nodeDigest}。
 */

/** 第 1 階段追溯矩陣的欄（11 §6）：沒啟用的模組不顯示欄位（D46），UI、API、測試案例的欄在之後的階段。 */
export const TRACEABILITY_COLUMNS = Object.freeze(['scenario', 'lifecycle'] as const)

/**
 * Lifecycle 分析的固定假設（18 §2.1〔共識：D263〕）：條件事件是環境的自由選擇；不含資料；不算次數，也沒有時間。invariant 錨點的依據
 * 帶上這份說明（D265：每一項證據都帶種類、主張和假設）。
 */
export const LIFECYCLE_ANALYSIS_ASSUMPTIONS: readonly string[] = Object.freeze([
	'Condition events are a free choice of the environment.',
	'The model has no data.',
	'The model counts nothing and has no time.',
])

export type CoverageEvidenceKind = 'scenario' | 'decision_table' | 'invariant_anchor' | 'accepted'

type EvidenceBase = Readonly<{ claim: string; assumptions: readonly string[] }>

/** 一個被接受的驗證依據（11 §6 的表）：種類、主張和假設（D265）。 */
export type CoverageEvidence =
	| EvidenceBase & Readonly<{ kind: 'scenario'; scenarioId: string }>
	| EvidenceBase & Readonly<{ kind: 'decision_table' }>
	| EvidenceBase & Readonly<{ kind: 'invariant_anchor'; lifecycleId: string; event?: string; state?: string }>
	| EvidenceBase & Readonly<{ kind: 'accepted'; decisionId: string }>

export type CoverageCheckMarkSource = 'event_path_replay' | 'anchored_event_on_derived_path' | 'decision_table_checker'

/** 檢查標示（11 §6）：`claim` 寫出實際檢查了什麼（D265）。不改變覆蓋算不算通過。 */
export type CoverageCheckMark = Readonly<{ source: CoverageCheckMarkSource; claim: string }>

export type CoverageScenarioCell = Readonly<{ scenarioId: string; mark?: CoverageCheckMark }>

/**
 * Lifecycle 欄的一格的狀態：
 * - `derived_path_evidence`：invariant 錨點，D279 的三個條件都成立（算依據）。
 * - `event_reachable`：permission 錨點，錨定的事件出現在衍生路徑上（只顯示，不算依據）。
 * - `not_on_derived_path`：invariant、permission 錨點，錨定的事件或狀態沒有出現在衍生路徑上。
 * - `check_incomplete`：Lifecycle 的檢查沒有完成（invariant），或沒有衍生路徑（`define()` 超過預算）。
 * - `necessary_assertion_failed`：invariant 錨點，那份 Lifecycle 有未豁免的必要 assertion FAIL。
 * - `lifecycle_deleted`、`lifecycle_missing`、`lifecycle_invalid`：Lifecycle 已軟刪除、不存在（包括讀不懂的檔案），或內容不合法（只會出現
 *   在繞過服務的檔案）。
 * - `listed`：condition、data 錨點，只列出（沒有衍生路徑的標示）。
 */
export type CoverageAnchorStatus =
	| 'derived_path_evidence'
	| 'event_reachable'
	| 'not_on_derived_path'
	| 'check_incomplete'
	| 'necessary_assertion_failed'
	| 'lifecycle_deleted'
	| 'lifecycle_missing'
	| 'lifecycle_invalid'
	| 'listed'

export type CoverageLifecycleCell = Readonly<{ lifecycleId: string; kind: AnchorKind; event?: string; state?: string; status: CoverageAnchorStatus; mark?: CoverageCheckMark }>

export type CoverageRowStatus = 'covered' | 'gap' | 'excluded'

export type CoverageRow = Readonly<{
	nodeId: string
	nodeKind: 'rule' | 'clause'
	/** 所在的 Feature、Contract。 */
	owner: Readonly<{ kind: 'feature' | 'contract'; id: string }>
	file: string
	/** 節點在檔案裡的位置（`/rules/2`）。 */
	path: string
	/** 標成領域定義（D280，只有 Rule）。 */
	definition: boolean
	/** `covered`：至少一個依據；`gap`：沒有依據（覆蓋缺口）；`excluded`：領域定義，不算進覆蓋。 */
	status: CoverageRowStatus
	/** 被接受的驗證依據，依 Scenario、決策表、invariant 錨點、其他的順序。 */
	evidence: readonly CoverageEvidence[]
	/** 「Scenario」欄：直接 `demonstrates` 它的手寫 Scenario（依檔案排序）。 */
	scenarios: readonly CoverageScenarioCell[]
	/** 「Lifecycle」欄：它的錨點（照錨點的順序）。 */
	lifecycle: readonly CoverageLifecycleCell[]
	/** Rule 本身那一列的檢查標示（決策表）。 */
	marks: readonly CoverageCheckMark[]
}>

/** 覆蓋缺口（D265、D276 的第四種診斷）。`blocking` 照 Workspace 設定（{@link CoverageOptions.gapsBlock}），預設不擋。 */
export type CoverageGap = Readonly<{
	category: 'coverage_gap'
	code: 'coverage.no_evidence'
	nodeId: string
	nodeKind: 'rule' | 'clause'
	file: string
	path: string
	blocking: boolean
	message: string
}>

export type CoverageReport = Readonly<{
	columns: typeof TRACEABILITY_COLUMNS
	rows: readonly CoverageRow[]
	/** `counted` 是算進覆蓋的列（不含領域定義）。 */
	summary: Readonly<{ counted: number; covered: number; gaps: number; excluded: number }>
	gaps: readonly CoverageGap[]
}>

/** D278 的 Decision（綁定節點當時的 digest）：`accept_as_evidence` 是「接受為驗證依據」，`waive` 是「豁免」。 */
export type CoverageDecision = Readonly<{ id: string; kind: 'accept_as_evidence' | 'waive'; digest: string }>

/** 一個節點（Rule、Clause 或 Lifecycle）上記錄的 Decision。呼叫端先載入，這裡同步查。 */
export type CoverageDecisionSource = (nodeId: string) => readonly CoverageDecision[]

/** 還沒有 Decision 的種類（P1-11 之前、P1-16 之前）：一律沒有。 */
export const NO_COVERAGE_DECISIONS: CoverageDecisionSource = () => []

export type CoverageOptions = Readonly<{
	/** Workspace 設定「覆蓋缺口是否擋 G2」（D90）；預設 `false`。 */
	gapsBlock?: boolean
	/** D278 的 Decision；預設 {@link NO_COVERAGE_DECISIONS}。 */
	decisions?: CoverageDecisionSource
	/** Rule、Clause 目前的 digest（交接 pin 的 digest，D247），比對「接受為驗證依據」綁定的 digest；沒有給時這種 Decision 一律不算。 */
	nodeDigest?: (nodeId: string) => string | undefined
}>

// ---- Lifecycle ----

/**
 * 一份 Lifecycle 的模型在覆蓋計算裡要看的結果（{@link lifecycleFacts}）：只留小的摘要，不留 merifold 的 definition 和全部路徑，所以可以
 * 依 `model` 的 digest 快取很多份（{@link FACTS_CACHE_SIZE}），Lifecycle 超過 `lifecycle-check.ts`、`derived-paths.ts` 的 64 份快取時，
 * 新的索引也不必重算每一份。
 */
export type LifecycleFacts = Readonly<{
	/** `checkLifecycle` 的 `status`。 */
	status: LifecycleCheck['status']
	/** 衍生路徑的 `status`（`complete`、`truncated`、`unavailable`）。 */
	derived: DerivedPathsStatus
	/** 衍生路徑上出現的公開事件、狀態 key。 */
	events: ReadonlySet<string>
	states: ReadonlySet<string>
	/** `verifyAssertions` FAIL 的 assertion 的 `path`。 */
	failing: readonly (readonly string[])[]
}>

/** 一份 Lifecycle 在覆蓋計算裡要看的東西（{@link lifecycleView}）。 */
export type LifecycleView = Readonly<{
	deleted: boolean
	facts: LifecycleFacts
	/** 必要、而且 FAIL 的 assertion 名稱。 */
	necessaryFailures: readonly string[]
	/** 綁定目前 `model` digest 的豁免 Decision 的 ID（D278）；沒有時是 `undefined`。一份豁免涵蓋這個 digest 的全部必要 assertion FAIL。 */
	waiver?: string
}>

/** {@link lifecycleFacts} 依 digest 快取幾份（摘要很小，遠多於 Lifecycle 檢查本身的快取）。 */
const FACTS_CACHE_SIZE = 4096
const factsCache = new Map<string, LifecycleFacts>()

/** 測試用：清掉 {@link lifecycleFacts} 的快取。 */
export function clearCoverageCaches(): void {
	factsCache.clear()
}

/**
 * 一份 Lifecycle 內容（外殼加模型）的 {@link LifecycleFacts}。外殼不合法時是 `invalid`（只會出現在繞過服務的檔案），不快取；否則依
 * `model` 的 digest 快取。`derivedOptions` 只給測試調整衍生路徑的上限（給了就不快取）。
 */
export function lifecycleFacts(data: unknown, derivedOptions?: DerivedPathOptions): LifecycleFacts {
	const model = isRecord(data) ? data.model : undefined
	if (validateLifecycleData(data).length > 0 || !isRecord(model)) return { status: 'invalid', derived: 'unavailable', events: new Set(), states: new Set(), failing: [] }
	const digest = lifecycleDigest(model)
	const hit = derivedOptions === undefined ? factsCache.get(digest) : undefined
	if (hit) {
		factsCache.delete(digest)
		factsCache.set(digest, hit)
		return hit
	}
	const check = checkLifecycle(data)
	const derived = deriveLifecyclePaths(model, derivedOptions)
	const facts: LifecycleFacts = {
		status: check.status,
		derived: derived.status,
		events: new Set(derived.visited.events),
		states: new Set(derived.visited.states),
		failing: (check.assertions?.results ?? []).filter(result => result.status === 'fail').map(result => [...result.path]),
	}
	if (derivedOptions === undefined) {
		factsCache.set(digest, facts)
		while (factsCache.size > FACTS_CACHE_SIZE) factsCache.delete(factsCache.keys().next().value!)
	}
	return facts
}

/**
 * 外殼標成必要（`assertions[<key>].necessary === true`，11 §7.2、D277）而且 FAIL 的 assertion（排序）。11 §7.2 的 key 是 assertion 的
 * 完整路徑（巢狀 `defs` 的路徑加上名稱）；巢狀的寫法由 P1-25 決定，這裡只對照最上層的 assertion（`path` 是 `['assertions', <名稱>]`，
 * key 就是名稱）。外殼沒有 `assertions` 時是空的。
 */
export function necessaryAssertionFailures(data: unknown, facts: LifecycleFacts): readonly string[] {
	const marks = isRecord(data) && isRecord(data.assertions) ? data.assertions : undefined
	if (!marks) return []
	const names = new Set<string>()
	for (const path of facts.failing) {
		if (path.length !== 2 || path[0] !== 'assertions') continue
		const name = path[1]!
		const mark = Object.hasOwn(marks, name) ? marks[name] : undefined
		if (isRecord(mark) && mark.necessary === true) names.add(name)
	}
	return [...names].sort()
}

/** 一份 Lifecycle 資源的 {@link LifecycleView}。 */
export function lifecycleView(resource: IndexedResource, decisions: CoverageDecisionSource = NO_COVERAGE_DECISIONS): LifecycleView {
	return viewWith(resource, lifecycleFacts(resource.data), decisions)
}

function viewWith(resource: IndexedResource, facts: LifecycleFacts, decisions: CoverageDecisionSource): LifecycleView {
	const digest = lifecycleDigest(resource.data.model ?? null)
	const waiver = decisions(resource.id).find(decision => decision.kind === 'waive' && decision.digest === digest)
	return { deleted: resource.deleted, facts, necessaryFailures: necessaryAssertionFailures(resource.data, facts), ...(waiver ? { waiver: waiver.id } : {}) }
}

const INVARIANT_CLAIM = (target: string) => `The anchored ${target} is on a path derived from the Lifecycle model (11 §7.5), the Lifecycle check (define() and verifyAssertions) finished, and no necessary assertion fails unless waived (D279). This is derived-path evidence: no assertion is linked to this Rule (D261) and no product test has run.`
const ANCHORED_EVENT_MARK = 'The anchored event is on a path derived from the Lifecycle model, and verifyAssertions finished with no failing assertion in this Lifecycle.'
const REPLAY_MARK = 'The Scenario\'s eventPath replayed on the Lifecycle model from its initial state.'

/**
 * 一個錨點在 Lifecycle 欄的格子，和它是不是依據（invariant 錨點，D279）。`view` 是錨點所在的 Lifecycle（不存在時是 `undefined`）。
 * 純函式。
 */
export function anchorCell(anchor: Anchor, view: LifecycleView | undefined): Readonly<{ cell: CoverageLifecycleCell; evidence?: CoverageEvidence }> {
	const target = typeof anchor.event === 'string' ? { event: anchor.event } : { state: anchor.state! }
	const base = { lifecycleId: anchor.lifecycleId, kind: anchor.kind, ...target }
	const visited = view !== undefined && (typeof anchor.event === 'string' ? view.facts.events.has(anchor.event) : view.facts.states.has(anchor.state!))
	// 檢查標示（只有 event 錨點）：錨定的事件在衍生路徑上，檢查完成，沒有任何 assertion FAIL；Lifecycle 已軟刪除時不標。
	const marked = view !== undefined && !view.deleted && typeof anchor.event === 'string' && visited && view.facts.status === 'complete' && view.facts.failing.length === 0
	const cell = (status: CoverageAnchorStatus): CoverageLifecycleCell => ({ ...base, status, ...(marked ? { mark: { source: 'anchored_event_on_derived_path', claim: ANCHORED_EVENT_MARK } } : {}) })
	if (!isDerivableAnchor(anchor)) return { cell: cell(view === undefined ? 'lifecycle_missing' : view.deleted ? 'lifecycle_deleted' : 'listed') }
	if (view === undefined) return { cell: cell('lifecycle_missing') }
	if (view.deleted) return { cell: cell('lifecycle_deleted') }
	if (view.facts.status === 'invalid') return { cell: cell('lifecycle_invalid') }
	// 不在列出的路徑上：衍生路徑完整時是真的不在；被截斷（預算或案例數上限）或沒有衍生時，是預算用完、沒有查完，照 D276 算檢查沒有完成。
	const missed: CoverageAnchorStatus = view.facts.derived === 'complete' ? 'not_on_derived_path' : 'check_incomplete'
	if (anchor.kind === 'permission') return { cell: cell(visited ? 'event_reachable' : missed) }
	if (view.facts.status !== 'complete') return { cell: cell('check_incomplete') }
	if (!visited) return { cell: cell(missed) }
	if (view.necessaryFailures.length > 0 && view.waiver === undefined) return { cell: cell('necessary_assertion_failed') }
	const waived = view.necessaryFailures.length > 0 ? ` The failing necessary assertion(s) ${view.necessaryFailures.join(', ')} are waived by Decision ${view.waiver} (D278).` : ''
	return {
		cell: cell('derived_path_evidence'),
		evidence: { kind: 'invariant_anchor', lifecycleId: anchor.lifecycleId, ...target, claim: INVARIANT_CLAIM(typeof anchor.event === 'string' ? `event ${anchor.event}` : `state ${anchor.state}`) + waived, assumptions: LIFECYCLE_ANALYSIS_ASSUMPTIONS },
	}
}

// ---- 決策表 ----

/**
 * 決策表通過檢查器（見檔頭「通過檢查器」）時回傳主張，否則 `undefined`。`table` 是 Rule、Clause 的 `decisionTable`（可能是繞過服務的
 * 不合法內容）。
 */
export async function passingDecisionTableClaim(table: unknown, resolve: LifecycleDomainResolver): Promise<string | undefined> {
	if (validateDecisionTable(table, '').length > 0) return undefined
	const check = await checkDecisionTable(table as DecisionTable, resolve)
	if (!check.analysis || check.findings.some(finding => finding.level !== 'advisory')) return undefined
	return passes(check.analysis) ? decisionTableClaim(check.analysis) : undefined
}

/**
 * 沒有缺口、沒有矛盾，而且至少有一個可能的組合由規則決定〔推得：D264，PR #111 review〕：可能的組合是 0 個（例如全部宣告成不可能）、
 * 或沒有任何規則決定結果的表什麼都沒說，不算依據。沒有缺口時每個可能的組合都有規則回答，所以「至少一個組合由規則決定」等於「可能的
 * 組合不是 0 個」。
 */
function passes(analysis: DecisionTableAnalysis): boolean {
	return analysis.combinations.feasible > 0 && analysis.gaps.length === 0 && analysis.contradictions.length === 0
}

function decisionTableClaim(analysis: DecisionTableAnalysis): string {
	const { feasible, infeasible } = analysis.combinations
	return `The decision table checker examined all ${feasible} feasible combination(s)${infeasible > 0 ? ` (${infeasible} declared infeasible)` : ''} of the declared condition values under the ${analysis.hitPolicy} hit policy: each is answered and none is contradictory (11 §8).`
}

// ---- 計算 ----

const SCENARIO_CLAIM = 'A Scenario demonstrates this node (a declared relation, D84); the Scenario has not been executed.'
const ACCEPTED_CLAIM = (id: string) => `A person with the finalize permission accepted other verification evidence in review (Decision ${id}), bound to this node's current content (D278).`

/**
 * 一份索引上和 Decision、選項無關的結果（{@link indexCacheOf}）：Lifecycle 的摘要、每張決策表的檢查結果、重放成功的 Scenario 格。索引照
 * Git tree 快取（P1-04），同一份索引反覆算覆蓋（矩陣和 `readiness`）時不重跑檢查器；索引不再被引用時一起回收（和 `nodeDigests` 相同）。
 */
type IndexCache = Readonly<{
	lifecycles: ReadonlyMap<string, IndexedResource>
	facts: Map<string, LifecycleFacts>
	tables: Map<string, Promise<string | undefined>>
	replayed: ReadonlySet<string>
}>
const indexCaches = new WeakMap<DerivedIndex, IndexCache>()

function indexCacheOf(index: DerivedIndex): IndexCache {
	let found = indexCaches.get(index)
	if (!found) {
		found = {
			lifecycles: new Map(index.resources.filter(item => item.kind === LIFECYCLE_RESOURCE_KIND).map(item => [item.id, item])),
			facts: new Map(),
			tables: new Map(),
			replayed: new Set(checkedScenarioCells(index).map(cell => `${cell.scenarioId}\0${cell.nodeId}`)),
		}
		indexCaches.set(index, found)
	}
	return found
}

/** 計算整份衍生索引的測試依據覆蓋和追溯矩陣（見檔頭）。 */
export async function computeCoverage(index: DerivedIndex, options: CoverageOptions = {}): Promise<CoverageReport> {
	const decisions = options.decisions ?? NO_COVERAGE_DECISIONS
	const resolver = indexLifecycleResolver(index)
	const cache = indexCacheOf(index)
	const views = new Map<string, LifecycleView | undefined>()
	const viewOf = (id: string): LifecycleView | undefined => {
		if (!views.has(id)) {
			const resource = cache.lifecycles.get(id)
			let facts = resource && cache.facts.get(id)
			if (resource && !facts) cache.facts.set(id, facts = lifecycleFacts(resource.data))
			views.set(id, resource && viewWith(resource, facts!, decisions))
		}
		return views.get(id)
	}
	const tableClaim = (key: string, table: unknown): Promise<string | undefined> => {
		let found = cache.tables.get(key)
		if (!found) cache.tables.set(key, found = passingDecisionTableClaim(table, resolver))
		return found
	}
	const replayed = cache.replayed
	const rows: CoverageRow[] = []
	const seen = new Set<string>()
	for (const resource of index.resources) {
		const field = resource.kind === 'feature' ? 'rules' : resource.kind === 'contract' ? 'clauses' : undefined
		if (!field || resource.deleted || !Array.isArray(resource.data[field])) continue
		for (const [position, item] of (resource.data[field] as unknown[]).entries()) {
			if (!isRecord(item) || !isUuidV7(item.id) || item.deleted === true || seen.has(item.id)) continue
			seen.add(item.id)
			const nodeId = item.id
			const nodeKind = field === 'rules' ? 'rule' : 'clause'
			const evidence: CoverageEvidence[] = []
			const marks: CoverageCheckMark[] = []

			const scenarios = scenarioCells(index, nodeId, replayed)
			for (const cell of scenarios) evidence.push({ kind: 'scenario', scenarioId: cell.scenarioId, claim: SCENARIO_CLAIM, assumptions: [] })

			if (Object.hasOwn(item, 'decisionTable')) {
				const claim = await tableClaim(`${resource.file}\0${position}`, item.decisionTable)
				if (claim !== undefined) {
					evidence.push({ kind: 'decision_table', claim, assumptions: [] })
					marks.push({ source: 'decision_table_checker', claim })
				}
			}

			const lifecycle: CoverageLifecycleCell[] = []
			for (const anchor of anchorsOf(item)) {
				const result = anchorCell(anchor, viewOf(anchor.lifecycleId))
				lifecycle.push(result.cell)
				if (result.evidence) evidence.push(result.evidence)
			}

			const digest = options.nodeDigest?.(nodeId)
			for (const decision of decisions(nodeId)) {
				if (decision.kind === 'accept_as_evidence' && digest !== undefined && decision.digest === digest)
					evidence.push({ kind: 'accepted', decisionId: decision.id, claim: ACCEPTED_CLAIM(decision.id), assumptions: [] })
			}

			const definition = nodeKind === 'rule' && item.definition === true
			rows.push({
				nodeId,
				nodeKind,
				owner: { kind: resource.kind as 'feature' | 'contract', id: resource.id },
				file: resource.file,
				path: `/${field}/${position}`,
				definition,
				status: definition ? 'excluded' : evidence.length > 0 ? 'covered' : 'gap',
				evidence,
				scenarios,
				lifecycle,
				marks,
			})
		}
	}
	const blocking = options.gapsBlock === true
	const gaps: CoverageGap[] = rows.filter(row => row.status === 'gap').map(row => ({
		category: 'coverage_gap',
		code: 'coverage.no_evidence',
		nodeId: row.nodeId,
		nodeKind: row.nodeKind,
		file: row.file,
		path: row.path,
		blocking,
		message: `The ${row.nodeKind === 'rule' ? 'Rule' : 'Clause'} ${row.nodeId} has no accepted verification evidence: no Scenario demonstrates it, it has no decision table that passes the checker, no invariant anchor gives derived-path evidence, and no Decision accepts other evidence (11 §6, D264).${row.lifecycle.some(cell => cell.status === 'event_reachable') ? ' Its permission anchor only shows that the event is reachable, which is not evidence.' : ''}`,
	}))
	const excluded = rows.filter(row => row.status === 'excluded').length
	return {
		columns: TRACEABILITY_COLUMNS,
		rows,
		summary: { counted: rows.length - excluded, covered: rows.filter(row => row.status === 'covered').length, gaps: gaps.length, excluded },
		gaps,
	}
}

/** 直接 `demonstrates` 這個節點、沒有軟刪除的 Scenario（依檔案排序，每個 Scenario 一格），重放成功的加上檢查標示。 */
function scenarioCells(index: DerivedIndex, nodeId: string, replayed: ReadonlySet<string>): readonly CoverageScenarioCell[] {
	const cells: CoverageScenarioCell[] = []
	const seen = new Set<string>()
	for (const reference of index.referencesTo(nodeId)) {
		if (reference.relation !== 'demonstrates' || reference.source.kind !== 'scenario' || reference.source.deleted || seen.has(reference.source.id)) continue
		seen.add(reference.source.id)
		cells.push({ scenarioId: reference.source.id, ...(replayed.has(`${reference.source.id}\0${nodeId}`) ? { mark: { source: 'event_path_replay' as const, claim: REPLAY_MARK } } : {}) })
	}
	return cells
}
