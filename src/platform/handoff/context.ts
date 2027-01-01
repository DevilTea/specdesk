import type { Diagnostic, JsonObject } from '../../domain/validation'
import { isRecord } from '../../domain/validation'
import type { DerivedIndex, IndexedResource } from '../derived-index/index'
import { preExistingIn } from '../derived-index/new-contradictions'
import { validateWith } from '../derived-index/validate'
import { FIXTURE_RESOURCE_KIND } from '../fixtures/fixture'
import { pinDigestOf, type ImpactPolicy } from '../impact/semantic-diff'
import { computeCoverage, necessaryAssertionPointers, type CoverageOptions, exampleTargetGaps, operationOutcomeGaps, operationOutcomeIncomplete, type CoverageDecision, type CoverageEvidence, type CoverageReport, type CoverageRowStatus, type EvidenceLevel } from '../semantic/coverage'
import type { CoverageGapKind } from '../workspace/settings'
import { summarizeNormalization, type NormalizationSummary } from '../semantic/normalization'
import { FragmentDisplay } from '../semantic/fragment-display'
import { anchorsOf, isOperationAnchor } from '../semantic/anchors'
import { ruleDecisionTableReport, type DecisionTableAnalysisView, type DecisionTableFinding } from '../semantic/decision-table-check'
import { claimGate, onlyClaims, type ClaimGate } from '../semantic/claim-plan'
import { claimsAffectedBy, type AffectedClaim } from '../semantic/claim-results'
import { indexGuardAbstraction, indexLifecycleResolver, indexSemanticSource, indexWorld } from '../semantic/index-contributors'
import { checkedStateModelViews } from '../semantic/state-model-views'
import { completeNodeRead, readNodeContentById, type SemanticNodeView } from '../semantic/reads'
import { ruleDataVersions, type DataVersions } from '../semantic/text-patterns'
import { LIFECYCLE_RESOURCE_KIND, RULE_PARENT_FIELD, SCENARIO_SECTIONS } from '../semantic/schema'
import { expandHandoffScope, type ExpandedRole, type HandoffExpansion, type HandoffScopeErrorCode, type HandoffScopeKind } from './expansion'
import { keepsItem, MATERIAL_FIELDS, normalizeMaterials, selects, type MaterialField, type SpecMaterial } from './materials'
import { handoffContextId, pinHandoff, selectPinned, trackedPins, type HandoffPinChanges, type HandoffPinned, type HandoffSource, type TrackedPins } from './pinned'
import { anchorId, computeHandoffReadiness, countsInHandoff, expandedDefinitionHolders, handoffAnchorIds, type HandoffDecision, type HandoffReadiness, type HandoffThread, type HandoffUnresolved } from './readiness'
import { HANDOFF_ANALYSIS_ASSUMPTIONS, handoffDefinitions, handoffLifecycleContent, handoffLifecycles, handoffNouns, nounDefinitionSlots, type HandoffDefinition, type HandoffLifecycle, type HandoffLifecycleViews, type HandoffNoun } from './structured'
import { knownContradictionsIn, waiverEvaluator } from './waivers'

/**
 * 交接（取用規格材料，D458；18 §2 的 Implementation Context）的組裝（W-03h1、P1-16；18 §2「輸出」）：範圍展開（`expansion.ts`）、`pinned`（`pinned.ts`）、`readiness`
 * （`readiness.ts`），加上每個項目的摘要、Rule 的證據、動機 Story 的摘要、範例資料、只列參照的節點和 `provenance`。
 *
 * - **來源**（18 §2「輸入」，D84）：長期分支或變更集，由呼叫端指定。變更集產生的是預覽，`provenance.approval` 是 `unapproved`。tag
 *   還沒有做，留到第 6 階段和 release 快照一起設計（D390）。
 * - **`items[]`**：`{ ref, kind, title, summary, uri }`，順序照 `expansion.ts`。Rule 另外帶 `parent`、覆蓋的狀態、`evidence[]`（每一項
 *   證據帶種類、層級、主張和假設，D264、D265、D312）和 `strongestLevel`（依據裡最強的層級，D451 第 (6) 點；沒有依據時沒有）。`detail` 是 `full` 時（{@link handoffItemContent}）帶讀取工具同一份內容。
 *   Lifecycle 當範圍時 `items[]` 只列它的摘要，內容在 `lifecycles[]`。
 * - **`lifecycles[]`、`nouns[]`、`definitions[]`**（W-03h3、P1-25；`structured.ts`）：整份帶進來的 Lifecycle，和沿依賴遞移展開的名詞、
 *   公式、Predicate、決策表（D362）。`assumptions` 是整份交接的假設說明（18 §2.1）。它們的內容（可用事件表、衍生路徑、key 檢視和分析
 *   結果）和項目一樣用 `detail: 'full'` 或 `uri` 讀（{@link handoffContentReader}）。
 * - **結構化內容是權威**（D261，{@link HANDOFF_AUTHORITY_STATEMENT}）。
 * - **只啟用的模組**（D46）：第 1 階段沒有 `widgets[]`、`i18n[]`、`apis[]`、`tests[]`、`pinned.designSystems`。
 * - **不留 bundle**（D78）：每次讀取都從來源目前的內容重算；`contextId`（`pinned.ts`）用來認出兩次讀到的是不是同一份。
 * - **`uri`**（{@link handoffUri}）：`specdesk://handoff?…`，帶來源、範圍、`contextId`、`ref` 和這個節點 pin 的 digest，拿它就能讀那一個
 *   節點的內容，並知道讀到的還是不是當初那一份〔推得：18 §2「內容透過 `uri` 按需讀取」、D78〕。給了 `materials` 時 `uri` 也帶材料清單：
 *   `contextId` 算進材料清單（D461 第 (3) 點），讀的時候要用同樣的材料重算，才認得出是不是同一份〔推得：D461〕。
 * - **只看範圍內的主張**（D499，11 §6「證明和抽樣在哪裡算」；{@link handoffClaims}）：範圍外的 Rule 的證明和抽樣有沒有結果，都不影響這份交接。範圍內的有一個還沒有結果，整份就
 *   不能交出去：{@link HandoffInput.gate} 的 `open` 不是空的時候，算出來的東西只能丟掉（`readiness` 會少列矛盾，證據的層級也不對），由呼叫端等完再算一次
 *   （`src/server/projects/handoff.ts`）。
 * - **只選部分材料**（18 §2「材料種類」〔共識：D458、D461〕，`materials.ts`）：{@link buildHandoffMaterials} 只帶表頭、範圍節點、
 *   `references`、動機 Story 和選到的材料；沒選的欄位不出現在回應裡〔判讀：D461 第 (2) 點列的是回應帶什麼〕。
 */

/** 交接寫明的規則（D261；18 §2.1「結構化內容是權威」，擴大到公式、Predicate、決策表和例子表〔推得：D261、D312〕）。 */
export const HANDOFF_AUTHORITY_STATEMENT = 'Structured content is authoritative: where a Rule has a decision table, formulas or Predicates, or is constrained by a Lifecycle, and where a Scenario has an examples table, the structured content decides and the statement and step text are a summary. Report any disagreement between them as a review finding (D261).'

export type HandoffDetail = 'summary' | 'full'

export type HandoffRequestErrorCode
	= | 'handoff.invalid_input'
		| 'handoff.invalid_uri'
		| 'handoff.invalid_cursor'
		| 'handoff.ref_not_in_context'
		/** 來源不存在：不是開啟中的變更集、不是長期分支，或分支不在遠端（D84）。 */
		| 'handoff.source_not_found'
		/** 來源暫時讀不到（Git 讀取失敗）。 */
		| 'handoff.source_unavailable'
		/** 範圍內的主張還在算（D499）：等過一段時間還沒有結果，不給半份材料；`checksPending` 是還剩幾個。 */
		| 'handoff.checks_pending'
		/** 範圍內的主張算過、沒有結果（檢查中途停了，D499）：`diagnostics` 是哪幾個。 */
		| 'handoff.checks_unavailable'

export class HandoffRequestError extends Error {
	readonly code: HandoffRequestErrorCode

	readonly checksPending: Readonly<{ remaining: number }> | undefined
	readonly diagnostics: readonly Diagnostic[] | undefined

	constructor(code: HandoffRequestErrorCode, message: string, options: Readonly<{ checksPending?: Readonly<{ remaining: number }>; diagnostics?: readonly Diagnostic[] }> = {}) {
		super(message)
		this.name = 'HandoffRequestError'
		this.code = code
		this.checksPending = options.checksPending
		this.diagnostics = options.diagnostics
	}
}

/** 交接的錯誤對應的 HTTP 狀態碼（`HandoffScopeError` 和 {@link HandoffRequestError}）。 */
export const HANDOFF_ERROR_HTTP_STATUS: Readonly<Record<HandoffScopeErrorCode | HandoffRequestErrorCode, number>> = Object.freeze({
	'handoff.scope_not_found': 404,
	'handoff.scope_deleted': 409,
	'handoff.scope_kind': 400,
	'handoff.invalid_input': 400,
	'handoff.invalid_uri': 400,
	'handoff.invalid_cursor': 400,
	'handoff.ref_not_in_context': 404,
	'handoff.source_not_found': 404,
	'handoff.source_unavailable': 409,
	'handoff.checks_pending': 409,
	'handoff.checks_unavailable': 409,
})

// ---- uri ----

export const HANDOFF_URI_PREFIX = 'specdesk://handoff?'

export type HandoffUriParts = Readonly<{ source: HandoffSource; scope: string; materials?: readonly SpecMaterial[]; contextId: string; ref: string; digest?: string }>

export function handoffUri(parts: HandoffUriParts): string {
	const params = new URLSearchParams()
	if ('branch' in parts.source) params.set('branch', parts.source.branch)
	else params.set('changeSet', parts.source.changeSetId)
	params.set('scope', parts.scope)
	if (parts.materials !== undefined) params.set('materials', parts.materials.join(','))
	params.set('context', parts.contextId)
	params.set('ref', parts.ref)
	if (parts.digest !== undefined) params.set('digest', parts.digest)
	return `${HANDOFF_URI_PREFIX}${params.toString()}`
}

export function parseHandoffUri(uri: string): HandoffUriParts {
	const invalid = () => new HandoffRequestError('handoff.invalid_uri', 'uri is the uri of an item, reference, Story, example dataset, Lifecycle, noun or definition that get_spec_materials or the handoff returned (specdesk://handoff?...); copy it as it was returned.')
	if (!uri.startsWith(HANDOFF_URI_PREFIX)) throw invalid()
	const params = new URLSearchParams(uri.slice(HANDOFF_URI_PREFIX.length))
	const known = new Set(['branch', 'changeSet', 'scope', 'materials', 'context', 'ref', 'digest'])
	for (const key of params.keys()) if (!known.has(key) || params.getAll(key).length !== 1) throw invalid()
	const branch = params.get('branch')
	const changeSetId = params.get('changeSet')
	const scope = params.get('scope')
	const contextId = params.get('context')
	const ref = params.get('ref')
	const digest = params.get('digest')
	const listed = params.get('materials')
	const materials = listed === null ? undefined : normalizeMaterials(listed.split(','))
	if ((branch === null) === (changeSetId === null) || !scope || !contextId || !ref || branch === '' || changeSetId === '' || digest === '' || (listed !== null && (materials === undefined || materials.join(',') !== listed))) throw invalid()
	return { source: branch !== null ? { branch } : { changeSetId: changeSetId! }, scope, ...(materials === undefined ? {} : { materials }), contextId, ref, ...(digest === null ? {} : { digest }) }
}

// ---- 內容 ----

export type HandoffItem = Readonly<{
	ref: string
	kind: HandoffScopeKind
	/** 範圍節點本身、第 1 步展開的節點，或用 `constrains` 加進來的 Rule（D336）。 */
	role: ExpandedRole
	title: string
	summary: string
	uri: string
	/** Rule：所屬的 Feature。 */
	parent?: string
	/** Rule：有沒有驗證依據（11 §6），和每一項證據（種類、層級、主張、假設）。 */
	coverage?: CoverageRowStatus
	evidence?: readonly CoverageEvidence[]
	/** Rule：依據裡最強的層級（D451 第 (6) 點）；沒有依據時沒有。 */
	strongestLevel?: EvidenceLevel
	/** Rule：它的公式、Predicate、性質、效果和決策表用到的 Unicode 資料的版本（D500）；沒有用到時沒有。 */
	dataVersions?: DataVersions
	/** `detail: 'full'` 才有（{@link handoffItemContent}）。 */
	content?: HandoffItemContent
}>

/** 一個節點的內容，和讀取工具（`reads.ts`）同一份：key 檢視的 `data`、顯示字串、定義、`eventPath` 的重放和例子列的結果。 */
export type HandoffItemContent = Readonly<{
	revision: string
	data: JsonObject
	statementText?: string
	stepsText?: SemanticNodeView['node']['stepsText']
	definitions?: SemanticNodeView['definitions']
	/** Rule：作者撰寫的性質檢查到哪裡（W-03g2）。 */
	properties?: SemanticNodeView['properties']
	/** Rule：主張說的是什麼，和檢查到哪裡、走法（17 §9.4，`state-model-views.ts`）。 */
	claims?: SemanticNodeView['claims']
	/** 名詞：存下來，但不知道一開始的值（17 §9.4）；`data.initial` 是 `null` 時是「沒有值」。 */
	initialUnknown?: true
	/** Rule：用到的 Unicode 資料的版本（D500）；例子列的在 `examples` 裡。 */
	dataVersions?: DataVersions
	replay?: SemanticNodeView['replay']
	examples?: SemanticNodeView['examples']
	/** 名詞：型別的摘要和 JSON Schema。 */
	noun?: SemanticNodeView['noun']
	/** Lifecycle：檢查的結果（診斷的位置是 key 檢視的）、可用事件表和衍生路徑（W-03h3）。 */
	lifecycle?: SemanticNodeView['lifecycle']
	lifecycleViews?: HandoffLifecycleViews
	/** 決策表的定義：檢查器的分析（可能的輸入、缺口、重疊、矛盾的區域）。 */
	analysis?: DecisionTableAnalysisView
	diagnostics: readonly Diagnostic[]
}>

/**
 * 只列參照的節點（18 §2.1：`ref`、`title`、`uri`，不展開）。`relations` 是帶到它的關係或結構性引用，`from` 是持有引用的範圍內節點。引用的是
 * 另一條 Rule 的公式、Predicate、決策表時列那條 Rule（定義本身在 `definitions[]`，D362）；整份帶進來的 Lifecycle 和展開的名詞不在這裡。
 */
export type HandoffReference = Readonly<{ ref: string; kind: string; title: string; uri: string; relations: readonly string[]; from: readonly string[] }>

/** 動機 Story 的摘要（18 §2 第 1 步：actor、goal、value）。 */
export type HandoffStory = Readonly<{ ref: string; title: string; actor: string; goal: string; value: string; motivates: readonly string[]; uri: string }>

/** 範圍內引用到的範例資料（D91、D93）：`noun` 是它的型別（第 1 階段的範例資料沒有另外的 `schema`，19 §4、D333）。 */
export type HandoffFixture = Readonly<{ ref: string; name: string; noun?: string; from: readonly string[]; uri: string }>

export type HandoffProvenance = Readonly<{
	source: HandoffSource
	gitCommit: string
	/** 變更集的內容還沒有 merge：這份交接是預覽，沒有核准（18 §2「輸入」）。 */
	preview: boolean
	approval: 'merged' | 'unapproved'
}>

export type HandoffContext = Readonly<{
	contextId: string
	scope: Readonly<{ ref: string; kind: HandoffScopeKind; title: string }>
	authority: string
	pinned: HandoffPinned
	items: readonly HandoffItem[]
	references: readonly HandoffReference[]
	stories: readonly HandoffStory[]
	fixtures: readonly HandoffFixture[]
	/** 整份帶進來的 Lifecycle（W-03h3，P1-25）；`detail: 'full'` 時附上內容。 */
	lifecycles: readonly (HandoffLifecycle & Readonly<{ content?: HandoffItemContent }>)[]
	/** 遞移展開的名詞（W-03h3，D362）。 */
	nouns: readonly HandoffNoun[]
	/** 遞移展開的公式、Predicate 和決策表（W-03h3，D362）；`detail: 'full'` 時附上內容。 */
	definitions: readonly (HandoffDefinition & Readonly<{ content?: HandoffItemContent }>)[]
	/**
	 * 會被範圍裡的操作影響的主張（17 §9.4〔共識：D563〕）：範圍裡的 Rule 錨定的操作，經由「哪些算相關」（17 §6）影響到的，不論寫在哪一條 Rule。只列參照、結論、每一項限定和沒有查完的原因。
	 * 沒有、或還沒有開放時沒有這個欄位。
	 */
	affectedClaims?: readonly AffectedClaim[]
	/** 整份交接的假設說明（18 §2.1）。 */
	assumptions: readonly string[]
	/** 範圍內的 Rule（`items` 裡的 Rule）的正規化覆蓋率（W-07，D402 第 5 點：交接只放一行比例）。 */
	normalization: NormalizationSummary
	decisions: readonly HandoffDecision[]
	readiness: HandoffReadiness
	unresolved: HandoffUnresolved
	provenance: HandoffProvenance
}>

export type HandoffInput = Readonly<{
	index: DerivedIndex
	policy: ImpactPolicy
	source: HandoffSource
	scope: string
	gitCommit: string
	/** 檔案在 `gitCommit` 的 revision（`pinned.resources[].revision` 和 `content.revision`）。 */
	revisionOf?: (file: string) => string | undefined
	/** 已經展開好的範圍（呼叫端為了先讀 {@link handoffFiles} 的 revision 展開過時給，不必再展開一次）。 */
	expansion?: HandoffExpansion
	/** 錨定在這些 ID 上的留言串（資料庫和歸檔的）。 */
	threads: (anchorIds: readonly string[]) => Promise<readonly HandoffThread[]>
	/** Workspace 設定「測試依據的覆蓋缺口是否擋 G2」（D90）；預設不擋。`blockingCoverageGaps` 列了 `testBasis` 時也擋。 */
	gapsBlock?: boolean
	/**
	 * Workspace 設定 `handoff.blockingCoverageGaps`（20 §2〔共識：D472〕）：擋 G2 的覆蓋缺口種類。`testBasis` 讓測試依據的缺口擋；`exampleTargets` 讓 D455 的目標缺口
	 * 列進 `readiness.blocking`（沒有列時它們只在覆蓋報告裡，不進 `readiness`）。其他種類之後的階段才有缺口。
	 */
	blockingCoverageGaps?: ReadonlySet<CoverageGapKind>
	/** 來源上的 Workspace 設定讀不到或不合法時，讀到的狀態（D483 (4)；`readiness` 多一項提醒，覆蓋缺口照預設）。 */
	settingsUnreadable?: string
	/**
	 * 來源是變更集時：變更集的 base（目標分支同步到的 commit）和它的索引，`readiness` 照它標出 base 上就有的項目（D459）；讀不到時是 null。
	 * 來源是長期分支時不給。
	 */
	base?: Readonly<{ commit: string; index: DerivedIndex }> | null
	/**
	 * 來源的主張怎麼看（預設等到有結果）。`now` 的閘門不等：`gate.open` 不是空的時候結果不完整，不能交出去。
	 */
	gate?: ClaimGate
	/** base 的主張怎麼看。算過沒有結果的不擋交接：那個位置當成 base 上沒有，`preExisting` 不標（比照 merge 的「新造成的」，D499）。 */
	baseGate?: ClaimGate
	/** 選到的材料（已經用 `normalizeMaterials` 整理過，D461）；不給時全給。只有 {@link buildHandoffMaterials} 看它。 */
	materials?: readonly SpecMaterial[]
}>

const text = (value: unknown): string => typeof value === 'string' ? value : ''

/**
 * 一份交接讀到哪些主張（D499）：`readiness` 會列的每一個位置（`readiness.ts` 的 `inScope`、`expandedDefinitionPositions`）上的主張。
 *
 * - 範圍內的 Rule 的全部主張：公式、Predicate、性質，寫了 `assume` 的錨點，錨在操作上的 invariant（它自己讀錨在同一個操作上的範圍外 Rule 的 `effect`，那些內容切在主張裡）。
 * - 依賴展開帶進來的公式和 Predicate，和展開的操作的 `effect` 比對、操作後的值合不合型別（D519）（牽涉範圍外的 Rule 也算）。
 * - 展開的操作的結果有沒有輸入選得到（D531）只有現在有結果才看：它不產生已知矛盾，查不完時列成建議（D579 (3)），交接不等它也不要它，所以 `blocking` 和全部算完時相同，`advisory` 可能不同。
 *
 * 證據（覆蓋）另外讀範圍內的 invariant 錨點連到的 Predicate 的整個閉包：由 {@link computeCoverage} 的 `rules` 決定，不在這裡列。base 用同樣的節點和元素 ID。
 */
export function handoffClaims(expansion: Pick<HandoffExpansion, 'nodes' | 'definitions'>): Readonly<{ rules: ReadonlySet<string>; only: (gate: ClaimGate) => ClaimGate }> {
	const rules = new Set(expansion.nodes.filter(node => node.kind === 'rule').map(node => node.id))
	const definitions = new Set(expansion.definitions.filter(item => item.kind === 'formula' || item.kind === 'predicate').map(item => item.id))
	const operations = new Set(expansion.definitions.filter(item => item.kind === 'operation').map(item => item.id))
	return {
		rules,
		only: gate => onlyClaims(gate, (subject, place) => rules.has(place.node)
			|| (subject.kind === 'definition' && definitions.has(subject.id))
			|| ((subject.kind === 'effect' || subject.kind === 'effectResult' || subject.kind === 'choice') && operations.has(subject.operation)), subject => subject.kind === 'outcomeSelection' && operations.has(subject.operation)),
	}
}

/**
 * 交接會帶 revision 的檔案（Workspace 裡的路徑）：範圍內的節點、只列參照的節點、動機 Story、範例資料、整份帶進來的 Lifecycle、展開的
 * 名詞，和持有展開的定義的 Rule 所在的檔案。伺服器從 Git 物件讀這些檔案算 revision（`revisionOf`），不必讀整個 Workspace。
 */
export function handoffFiles(index: DerivedIndex, expansion: HandoffExpansion): readonly string[] {
	const ids = new Set([
		...expansion.nodes.map(node => node.id),
		...expansion.references.map(reference => reference.id),
		...expansion.stories.map(story => story.id),
		...expansion.fixtures.map(fixture => fixture.id),
		...expansion.lifecycles.map(lifecycle => lifecycle.id),
		...expansion.definitions.map(definition => definition.holder ?? definition.id),
	])
	return [...new Set(index.resources.filter(resource => ids.has(resource.id)).map(resource => resource.file))].sort()
}

/**
 * 只算 `pinned` 和 `contextId`（過期判斷用：比對之前那個 commit 的內容時不必組整份交接）。給了 `materials` 時 `pinned` 只記選到的材料，
 * `tracked` 是判斷過期時比對的部分（D461 第 (3) 點，`pinned.ts`）。`whole` 是沒有篩過的那一份：留言串、Decision、覆蓋和 `readiness`
 * 照它算，所以不隨 `materials` 改變（D387、D391、D394：算進交接的留言串錨定在範圍內的節點上，和這次選了哪些材料無關）。
 */
export function pinHandoffScope(input: Pick<HandoffInput, 'index' | 'policy' | 'source' | 'scope' | 'gitCommit' | 'revisionOf' | 'expansion' | 'materials'>): Readonly<{ expansion: HandoffExpansion; pinned: HandoffPinned; whole: HandoffPinned; tracked: TrackedPins; contextId: string }> {
	const expansion = input.expansion ?? expandHandoffScope(input.index, input.scope)
	const whole = pinHandoff(input.index, input.policy, expansion, { gitCommit: input.gitCommit, ...(input.revisionOf ? { revisionOf: input.revisionOf } : {}) })
	const pinned = selectPinned(expansion, whole, input.materials)
	const tracked = trackedPins(expansion, pinned, input.materials)
	return { expansion, pinned, whole, tracked, contextId: handoffContextId(input.source, input.scope, tracked, input.materials) }
}

// 同一個 tree 的索引是快取的（`buildDerivedIndex`），所以照索引記：分頁時每一頁都會重組整份交接，整個 Workspace 的驗證和覆蓋只算一次。
function perIndex<T>(compute: (index: DerivedIndex) => Promise<T>): (index: DerivedIndex) => Promise<T> {
	const cache = new WeakMap<DerivedIndex, Promise<T>>()
	return (index) => {
		const hit = cache.get(index)
		if (hit) return hit
		const pending = compute(index)
		cache.set(index, pending)
		// 失敗的不留著（下一次重算）。
		pending.catch(() => {
			if (cache.get(index) === pending) cache.delete(index)
		})
		return pending
	}
}

const coverageOf = {
	gapsBlock: perIndex(index => computeCoverage(index, { gapsBlock: true })),
	gapsAdvise: perIndex(index => computeCoverage(index, { gapsBlock: false })),
}

/**
 * 不帶留言串的 Decision 算的覆蓋（覆蓋缺口不擋，D90 的預設），每份索引算一次。給只讀和 Decision 無關的結果的地方用：Rule 的邊界覆蓋和建議的
 * 例子列不看 Decision（MCP 讀 Scenario 時附上的邊界，`node-extras.ts`，D425）。
 */
export function coverageWithoutDecisions(index: DerivedIndex, gate?: ClaimGate): Promise<CoverageReport> {
	return gate ? coverageNow(index, undefined, false, new Map(), gate) : coverageOf.gapsAdvise(index)
}

function computeWith(index: DerivedIndex, policy: ImpactPolicy | undefined, gapsBlock: boolean, decisions: ReadonlyMap<string, readonly CoverageDecision[]>, extra: Pick<CoverageOptions, 'rules' | 'gate'> = {}): Promise<CoverageReport> {
	return computeCoverage(index, { gapsBlock, ...(decisions.size === 0 || policy === undefined ? {} : { decisions: (id: string) => decisions.get(id) ?? [], nodeDigest: (id: string) => pinDigestOf(index, policy, id) }), ...extra })
}

/** 主張都有結果時的整份覆蓋（{@link coverageNow} 用；等結果的那一種在下面）。 */
const checkedCoverage = new WeakMap<object, WeakMap<DerivedIndex, Map<string, CoverageReport>>>()

/** 不等主張的整份覆蓋（Workbench 的檢視和 `get_coverage`，D499）：全部有結果的留著，有一個沒有結果就不留，下一次重算。 */
async function coverageNow(index: DerivedIndex, policy: ImpactPolicy | undefined, gapsBlock: boolean, decisions: ReadonlyMap<string, readonly CoverageDecision[]>, gate: ClaimGate): Promise<CoverageReport> {
	// 沒有 Decision 時結果和 `policy` 無關，不分開記。
	const owner = decisions.size === 0 || policy === undefined ? checkedCoverage : policy
	let byIndex = checkedCoverage.get(owner)
	if (!byIndex) checkedCoverage.set(owner, byIndex = new WeakMap())
	let cache = byIndex.get(index)
	if (!cache) byIndex.set(index, cache = new Map())
	const key = decisionsKey(gapsBlock, decisions)
	const hit = cache.get(key)
	if (hit) return hit
	const before = gate.open.length
	const report = await computeWith(index, policy, gapsBlock, decisions, { gate })
	if (gate.open.length > before) return report
	if (cache.size >= DECIDED_COVERAGE_MAX) cache.clear()
	cache.set(key, report)
	return report
}

const decisionsKey = (gapsBlock: boolean, decisions: ReadonlyMap<string, readonly CoverageDecision[]>) => JSON.stringify([gapsBlock, [...decisions].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)])

/** 帶著 Decision 算的覆蓋，一份索引最多記幾組（不同的來源算進來的留言串不同；超過就清掉重記）。 */
const DECIDED_COVERAGE_MAX = 16
const decidedCoverage = new WeakMap<ImpactPolicy, WeakMap<DerivedIndex, Map<string, ReturnType<typeof computeCoverage>>>>()

/** 帶著「接受為驗證依據」和 Lifecycle 的豁免算覆蓋；同一份索引、同一組 Decision 只算一次（分頁和 `uri` 讀取每次都會重組整份交接）。 */
function coverageWith(index: DerivedIndex, policy: ImpactPolicy, gapsBlock: boolean, decisions: ReadonlyMap<string, readonly CoverageDecision[]>): ReturnType<typeof computeCoverage> {
	let byIndex = decidedCoverage.get(policy)
	if (!byIndex) decidedCoverage.set(policy, byIndex = new WeakMap())
	let cache = byIndex.get(index)
	if (!cache) byIndex.set(index, cache = new Map())
	const key = decisionsKey(gapsBlock, decisions)
	const hit = cache.get(key)
	if (hit) return hit
	if (cache.size >= DECIDED_COVERAGE_MAX) cache.clear()
	const pending = computeWith(index, policy, gapsBlock, decisions)
	cache.set(key, pending)
	const settled = cache
	pending.catch(() => {
		if (settled.get(key) === pending) settled.delete(key)
	})
	return pending
}

/**
 * 覆蓋（11 §6），帶著算數的 Decision：留言串裡有「接受為驗證依據」或 Lifecycle 整個節點的豁免時帶進去算（D278），沒有時用每份索引算一次的
 * 結果。交接和 Workbench 的追溯矩陣（W-03i1）用同一份，所以矩陣上的依據和交接的 `readiness` 一致。
 *
 * - 覆蓋只用這兩種（Rule 或 Scenario 上的豁免和覆蓋無關，不帶）。豁免涵蓋哪些必要 assertion
 *   和 `readiness` 用同一套判斷（`waivers.ts` 的 `covers`，D329、D577），所以交接不擋的，覆蓋也算豁免了。
 * - `lifecycles`：豁免只在這些 Lifecycle 上算（交接是整份帶進來的 Lifecycle，矩陣是全部的 Lifecycle）。
 * - `skipAnchors`：錨定在這些節點上的留言串不算（交接裡持有依賴鏈上決策表或公式的範圍外 Rule，D411、D423：那條 Rule 的覆蓋不在這份交接裡）。
 */
export function coverageWithDecisions(input: Readonly<{
	index: DerivedIndex
	policy: ImpactPolicy
	source: HandoffSource
	threads: readonly HandoffThread[]
	lifecycles: ReadonlySet<string>
	skipAnchors?: ReadonlySet<string>
	gapsBlock?: boolean
	/** 只算這幾條 Rule（交接的範圍），不找建議的例子列。 */
	rules?: ReadonlySet<string>
	/** 主張怎麼看；給了、而且算完還有沒結果的，不快取。 */
	gate?: ClaimGate
}>): Promise<CoverageReport> {
	const coverageDecisions = new Map<string, CoverageDecision[]>()
	for (const thread of [...input.threads].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
		const binding = thread.decision?.binding
		if (input.skipAnchors?.has(anchorId(thread.anchor))) continue
		if (!binding || !countsInHandoff(thread, input.source)) continue
		// 豁免記在回報矛盾的 Lifecycle 上；它涵蓋哪些必要的 assertion 和 readiness 用同一套判斷，牽涉好幾個節點（有 guard 的決策表、觸發事件的操作）的也算。
		if (binding.kind === 'waive') {
			const node = binding.finding?.node ?? binding.binds[0]!.node
			const own = binding.binds.find(bind => bind.node === node && bind.row === undefined)
			if (!own || !input.lifecycles.has(node)) continue
			const evaluator = waiverEvaluator(input.index, input.policy)
			const covers = necessaryAssertionPointers(input.index.resources.find(resource => resource.id === node)?.data).filter(path => evaluator.covers(binding, { code: 'lifecycle.assertion_failed', node, path }))
			if (covers.length > 0) coverageDecisions.set(node, [...(coverageDecisions.get(node) ?? []), { id: thread.id, kind: 'waive', digest: own.digest, covers }])
			continue
		}
		const bind = binding.binds[0]!
		if (binding.binds.length !== 1 || bind.row !== undefined) continue
		coverageDecisions.set(bind.node, [...(coverageDecisions.get(bind.node) ?? []), { id: thread.id, kind: binding.kind, digest: bind.digest }])
	}
	if (input.rules !== undefined) return computeWith(input.index, input.policy, input.gapsBlock === true, coverageDecisions, { rules: input.rules, ...(input.gate ? { gate: input.gate } : {}) })
	if (input.gate !== undefined) return coverageNow(input.index, input.policy, input.gapsBlock === true, coverageDecisions, input.gate)
	return coverageDecisions.size === 0
		? (input.gapsBlock === true ? coverageOf.gapsBlock : coverageOf.gapsAdvise)(input.index)
		: coverageWith(input.index, input.policy, input.gapsBlock === true, coverageDecisions)
}

/** 組出整份交接（全部的材料；項目只有摘要，內容用 {@link handoffItemContent} 另外讀）。範圍不對時丟出 `HandoffScopeError`。 */
export function buildHandoffContext(input: Omit<HandoffInput, 'materials'>): Promise<HandoffContext> {
	return assemble(input)
}

/** 取用規格材料（D461）的回應：沒選的材料的欄位不出現。 */
export type HandoffMaterials = Omit<HandoffContext, MaterialField> & Partial<Pick<HandoffContext, MaterialField>>

/**
 * 取用規格材料（18 §2「材料種類」，D458、D461）：`input.materials` 沒有給時和 {@link buildHandoffContext} 相同；給了時只帶表頭、範圍節點、
 * `references`、動機 Story 和選到的材料，`pinned`、`contextId` 和 `uri` 照 `materials.ts` 的規則。
 */
export async function buildHandoffMaterials(input: HandoffInput): Promise<HandoffMaterials> {
	const built = await assemble(input)
	const { materials } = input
	if (materials === undefined) return built
	const dropped = new Set(Object.entries(MATERIAL_FIELDS).filter(([, material]) => !materials.includes(material)).map(([field]) => field))
	return Object.freeze(Object.fromEntries(Object.entries(built).filter(([field]) => !dropped.has(field)))) as HandoffMaterials
}

async function assemble(input: HandoffInput): Promise<HandoffContext> {
	const { index, source, materials } = input
	const { expansion, pinned, whole, contextId } = pinHandoffScope(input)
	const digests = new Map(pinned.resources.map(resource => [resource.ref, resource.digest]))
	const uriOf = (ref: string) => handoffUri({ source, scope: input.scope, ...(materials === undefined ? {} : { materials }), contextId, ref, ...(digests.has(ref) ? { digest: digests.get(ref)! } : {}) })

	const resources = new Map<string, IndexedResource>()
	for (const resource of index.resources) if (!resources.has(resource.id)) resources.set(resource.id, resource)
	const dataOf = (id: string): JsonObject => resources.get(id)?.data ?? {}

	// 顯示字串（Rule 的 statement、Scenario 的步驟）：一次讀完要用到的引用目標。
	const skipped: Diagnostic[] = []
	const display = new FragmentDisplay(indexSemanticSource(index, input.revisionOf), skipped)
	const referencedRules = expansion.references.filter(reference => reference.kind === 'rule').map(reference => reference.id)
	const slots: unknown[] = []
	for (const node of expansion.nodes) {
		const data = dataOf(node.id)
		if (node.kind === 'rule') slots.push(data.statement)
		if (node.kind === 'scenario') for (const section of SCENARIO_SECTIONS) for (const step of Array.isArray(data[section]) ? data[section] : []) if (isRecord(step)) slots.push(step.text)
	}
	for (const id of referencedRules) slots.push(dataOf(id).statement)
	slots.push(...nounDefinitionSlots(index, expansion))
	await display.load(slots)

	// 留言串（W-03h1）和它們記錄的 Decision（W-03h2）：錨定在 pin 的資源上的。整份帶進來的 Lifecycle 和展開的名詞也在 pin 裡
	// （W-03h3：交接帶它們的內容，上面還沒定案的留言串和 Decision 一樣算，18 §2.1〔推得：D126、D387〕），所以 Lifecycle 上的豁免
	// （決定錨點的依據成不成立，11 §6、D278）也讀得到。
	// 只因依賴展開才帶進來、由範圍外的 Rule 持有的決策表和公式：記在那條 Rule 上的豁免也要讀（D411、D423；哪些算進來由 `readiness.ts` 決定）。
	const definitionHolders = new Set(expandedDefinitionHolders(expansion))
	// 給了 `materials` 時也照沒有篩過的 `pinned` 找：同一條 Rule 的覆蓋、`decisions` 和 `readiness` 不隨選了哪些材料改變（D461）。
	const threads = await input.threads([...new Set([...handoffAnchorIds(whole), ...definitionHolders])].sort())

	const claims = handoffClaims(expansion)
	const coverageInput = { policy: input.policy, source, threads, lifecycles: new Set(expansion.lifecycles.map(lifecycle => lifecycle.id)), skipAnchors: definitionHolders, rules: claims.rules, gapsBlock: input.gapsBlock === true || input.blockingCoverageGaps?.has('testBasis') === true }
	const gate = input.gate ?? claimGate('wait')
	const coverage = await coverageWithDecisions({ index, ...coverageInput, gate })
	// D455 的目標缺口設定成擋 G2 時（D472）才列進 `readiness`；base 上也照同樣的規則算，`preExisting` 才比得出來（D459）。操作的結果目標的缺口一樣（D492 (2)）：
	// 範圍內的 Rule 錨定的操作。交接以 API operation 為範圍（D463 (5)）還沒有實作，實作時加上它找到的語意操作。
	const scopeOperations: ReadonlySet<string> = new Set(expansion.nodes.filter(node => node.kind === 'rule').flatMap(node => anchorsOf(dataOf(node.id)).filter(isOperationAnchor).map(anchor => anchor.operationId)))
	const withTargetGaps = (report: Awaited<ReturnType<typeof coverageWithDecisions>>): Pick<CoverageReport, 'gaps' | 'findings'> => input.blockingCoverageGaps?.has('exampleTargets') === true
		? { gaps: [...report.gaps, ...exampleTargetGaps(report.rows, true), ...operationOutcomeGaps(report.operations.filter(operation => scopeOperations.has(operation.nodeId)), true)], findings: [...report.findings, ...operationOutcomeIncomplete(report.operations.filter(operation => scopeOperations.has(operation.nodeId)))] }
		: report
	const rows = new Map(coverage.rows.map(row => [row.nodeId, row]))

	const titleOf = (kind: string, id: string): string => {
		const data = dataOf(id)
		if (kind === 'rule') return display.ruleTitle(data)
		if (kind === LIFECYCLE_RESOURCE_KIND) return isRecord(data.subject) ? text(data.subject.title) : ''
		if (kind === FIXTURE_RESOURCE_KIND) return text(data.name)
		return text(data.title)
	}
	const summaryOf = (kind: HandoffScopeKind, id: string): string => {
		const data = dataOf(id)
		switch (kind) {
			case 'feature': return text(data.summary)
			case 'rule': return display.show(data.statement).text
			case 'scenario': return SCENARIO_SECTIONS
				.map((section) => {
					const steps = (Array.isArray(data[section]) ? data[section] : []).map(step => isRecord(step) ? display.show(step.text).text : '').filter(line => line !== '')
					return steps.length > 0 ? `${section}: ${steps.join('; ')}` : ''
				})
				.filter(line => line !== '')
				.join('\n')
			default: return isRecord(data.subject) ? text(data.subject.summary) : ''
		}
	}

	const items = expansion.nodes.filter(node => materials === undefined || keepsItem(materials, node)).map((node): HandoffItem => {
		const row = node.kind === 'rule' ? rows.get(node.id) : undefined
		const parent = node.kind === 'rule' ? dataOf(node.id)[RULE_PARENT_FIELD] : undefined
		const dataVersions = node.kind === 'rule' ? ruleDataVersions(indexWorld(index), node.id) : undefined
		return Object.freeze({
			ref: node.id,
			kind: node.kind,
			role: node.role,
			title: titleOf(node.kind, node.id),
			summary: summaryOf(node.kind, node.id),
			uri: uriOf(node.id),
			...(typeof parent === 'string' ? { parent } : {}),
			...(dataVersions ? { dataVersions } : {}),
			...(row ? { coverage: row.status, evidence: row.evidence, ...(row.strongestLevel !== undefined ? { strongestLevel: row.strongestLevel } : {}) } : {}),
		})
	})

	const references = expansion.references.map((reference): HandoffReference => Object.freeze({
		ref: reference.id,
		kind: reference.kind,
		title: titleOf(reference.kind, reference.id),
		uri: uriOf(reference.id),
		relations: reference.relations,
		from: reference.from,
	}))
	const stories = expansion.stories.map((story): HandoffStory => {
		const data = dataOf(story.id)
		return Object.freeze({ ref: story.id, title: text(data.title), actor: text(data.actor), goal: text(data.goal), value: text(data.value), motivates: story.motivates, uri: uriOf(story.id) })
	})
	const fixtures = expansion.fixtures.map((fixture): HandoffFixture => {
		const data = dataOf(fixture.id)
		return Object.freeze({ ref: fixture.id, name: text(data.name), ...(typeof data.noun === 'string' ? { noun: data.noun } : {}), from: fixture.from, uri: uriOf(fixture.id) })
	})

	const diagnostics = await validateWith(index, claims.only(gate))
	// guard 抽象（W-05）：validate 已經算過，依世界快取，這裡取回來給 `lifecycles[]` 的假設和 assertion 結論。
	const guards = new Map(await Promise.all(expansion.lifecycles.flatMap(entry => {
		const resource = index.resources.find(item => item.id === entry.id)
		return resource ? [indexGuardAbstraction(index, resource).then(found => [entry.id, found] as const)] : []
	})))
	// base 上同一組檢查（D459）：驗證和覆蓋都照索引快取（base 的索引照 tree 快取），覆蓋用同樣的留言串和設定算。
	// 沒選 `readiness` 時不比 base：`preExisting` 只在 `readiness` 和 `unresolved` 裡。
	const baseGate = input.baseGate ?? claimGate('wait')
	const base = input.base === undefined || !selects(materials, 'readiness')
		? undefined
		: input.base === null
			? null
			: await Promise.all([validateWith(input.base.index, claims.only(baseGate)), coverageWithDecisions({ index: input.base.index, ...coverageInput, gate: baseGate })]).then(async ([baseDiagnostics, baseCoverage]) => ({ commit: input.base!.commit, diagnostics: baseDiagnostics, coverage: withTargetGaps(baseCoverage), preExisting: await preExistingIn({ index: input.base!.index, diagnostics: baseDiagnostics }, { index, diagnostics }, baseGate) }))
	const { readiness, unresolved, decisions } = computeHandoffReadiness({
		source,
		expansion,
		pinned: whole,
		diagnostics,
		...(input.settingsUnreadable === undefined ? {} : { settingsUnreadable: input.settingsUnreadable }),
		coverage: withTargetGaps(coverage),
		scopeOperations,
		threads,
		waivers: { evaluator: waiverEvaluator(index, input.policy), contradictions: knownContradictionsIn(diagnostics) },
		...(base === undefined ? {} : { base }),
	})
	const preview = 'changeSetId' in source
	const affectedClaims = selects(materials, 'readiness') ? await claimsAffectedBy(index, scopeOperations, gate, claims.rules) : []
	return Object.freeze({
		contextId,
		scope: Object.freeze({ ref: expansion.scope.id, kind: expansion.scope.kind, title: titleOf(expansion.scope.kind, expansion.scope.id) }),
		authority: HANDOFF_AUTHORITY_STATEMENT,
		pinned,
		items: Object.freeze(items),
		references: Object.freeze(references),
		stories: Object.freeze(stories),
		fixtures: Object.freeze(fixtures),
		lifecycles: Object.freeze(handoffLifecycles(index, expansion, diagnostics, id => digests.get(id), uriOf, id => guards.get(id))),
		nouns: Object.freeze(handoffNouns(index, expansion, display, uriOf)),
		definitions: Object.freeze(handoffDefinitions(index, expansion, uriOf)),
		...(affectedClaims.length > 0 ? { affectedClaims: Object.freeze(affectedClaims) } : {}),
		assumptions: HANDOFF_ANALYSIS_ASSUMPTIONS,
		normalization: Object.freeze(summarizeNormalization(expansion.nodes.flatMap(node => node.kind === 'rule' && rows.has(node.id) ? [rows.get(node.id)!.normalization] : []))),
		decisions,
		readiness,
		unresolved,
		provenance: Object.freeze({ source, gitCommit: input.gitCommit, preview, approval: preview ? 'unapproved' as const : 'merged' as const }),
	})
}

/**
 * 一個節點的內容（`detail: 'full'` 和用 `uri` 讀一個節點）：和讀取工具同一份（`readSemanticNodeById`）。索引裡沒有時是 undefined。一次讀
 * 很多個節點時共用同一個讀取來源。
 *
 * - Lifecycle（W-03h3）：key 檢視、檢查的結果，加上可用事件表和衍生路徑（`lifecycleViews`）。
 * - 範例資料回原始的 `data`。
 * - 展開的定義（W-03h3，D362；`id` 是公式、Predicate、決策表的元素 ID）：從持有它的 Rule 的讀取結果取那一個定義。公式和 Predicate 是它的
 *   key 檢視和 `definitions` 裡它自己那一筆（文字、依賴、值域、證明和抽樣的結果）；決策表是表的 key 檢視（`data.decisionTable`）、檢查器的
 *   分析（`analysis`）和表的診斷。`revision` 是那條 Rule 的檔案的。
 */
export function handoffContentReader(index: DerivedIndex, revisionOf?: (file: string) => string | undefined, gate: ClaimGate = claimGate('wait')): (id: string) => Promise<HandoffItemContent | undefined> {
	const source = indexSemanticSource(index, revisionOf)
	const resources = new Map<string, IndexedResource>()
	for (const resource of index.resources) if (!resources.has(resource.id)) resources.set(resource.id, resource)
	const world = indexWorld(index)
	// 一個節點的檢視在這個讀取器裡只算一次：一條 Rule 的每個公式、Predicate、決策表都從它的檢視取，不各讀一次（`detail: 'full'` 時一條 Rule
	// 有 K 個定義就會讀 K 次）。
	const views = new Map<string, ReturnType<typeof readNodeContentById>>()
	const contentOf = (id: string) => {
		let found = views.get(id)
		if (!found) views.set(id, found = readNodeContentById(source, id))
		return found
	}
	const viewOf = async (id: string) => completeNodeRead(await contentOf(id), gate)
	// 只取一個定義時只看它自己的主張：同一條 Rule 的別的定義不在交接裡（D499）。
	const definitionViewOf = async (holder: string, id: string) => completeNodeRead(await contentOf(holder), onlyClaims(gate, subject => subject.kind === 'definition' && subject.id === id))
	const definitionContent = async (id: string): Promise<HandoffItemContent | undefined> => {
		const definition = world.definition(id)
		const table = definition ? undefined : world.decisionTable(id)
		const holder = definition?.rule ?? table?.rule
		if (holder === undefined || (definition ?? table)!.deleted) return undefined
		const found = await definitionViewOf(holder, id)
		if (!found.view) return undefined
		const revision = revisionOf?.((definition ?? table)!.file ?? '') ?? ''
		const data = found.view.node.data
		if (table) {
			// 檔案被繞過服務改壞的表不分析，回報哪裡不合法。
			const check = await ruleDecisionTableReport(world.rule(holder)!.data, { world, lifecycles: indexLifecycleResolver(index), rule: holder })
			const diagnostics: readonly DecisionTableFinding[] = check.findings
			return { revision, data: { decisionTable: data.decisionTable ?? null }, ...(check.analysis ? { analysis: check.analysis } : {}), diagnostics }
		}
		const section = isRecord(data.expression) ? data.expression[definition!.kind === 'formula' ? 'formulas' : 'predicates'] : undefined
		const element = isRecord(section) ? Object.values(section).find(item => isRecord(item) && item.id === id) : undefined
		const view = found.view.definitions?.find(item => item.id === id)
		return { revision, data: isRecord(element) ? element as JsonObject : {}, ...(view ? { definitions: [view] } : {}), diagnostics: [] }
	}
	return async (id) => {
		const resource = resources.get(id)
		if (!resource) return definitionContent(id)
		const revision = revisionOf?.(resource.file) ?? ''
		if (resource.kind === FIXTURE_RESOURCE_KIND) return { revision, data: resource.data, diagnostics: [] }
		const found = await viewOf(id)
		if (!found.view) return undefined
		const view = found.view
		const lifecycleViews = resource.kind === LIFECYCLE_RESOURCE_KIND ? handoffLifecycleContent(index, id, await indexGuardAbstraction(index, resource)) : undefined
		return {
			revision,
			data: view.node.data,
			...(view.node.statementText === undefined ? {} : { statementText: view.node.statementText }),
			...(view.node.stepsText === undefined ? {} : { stepsText: view.node.stepsText }),
			...(view.definitions === undefined ? {} : { definitions: view.definitions }),
			...(view.properties === undefined ? {} : { properties: view.properties }),
			...await checkedStateModelViews(index, { kind: resource.kind, id }, gate),
			...(view.dataVersions === undefined ? {} : { dataVersions: view.dataVersions }),
			...(view.replay === undefined ? {} : { replay: view.replay }),
			...(view.examples === undefined ? {} : { examples: view.examples }),
			...(view.noun === undefined ? {} : { noun: view.noun }),
			...(view.lifecycle === undefined ? {} : { lifecycle: view.lifecycle }),
			...(lifecycleViews === undefined ? {} : { lifecycleViews }),
			diagnostics: [...view.diagnostics, ...found.diagnostics],
		}
	}
}

export function handoffItemContent(index: DerivedIndex, id: string, revisionOf?: (file: string) => string | undefined, gate?: ClaimGate): Promise<HandoffItemContent | undefined> {
	return handoffContentReader(index, revisionOf, gate)(id)
}

// ---- 分頁 ----

export const DEFAULT_HANDOFF_LIMIT = 50
export const MAX_HANDOFF_LIMIT = 200

export type HandoffPage = Readonly<{
	items: readonly HandoffItem[]
	nextCursor?: string
	/** `cursor` 帶的 `contextId`（上一頁那份交接）；和目前的不同就是翻頁中間內容改了。 */
	cursorContextId?: string
}>

/** `cursor` 是上一頁的 `nextCursor`（`<位置>:<contextId>`）。 */
export function pageHandoffItems(items: readonly HandoffItem[], contextId: string, options: Readonly<{ cursor?: string; limit?: number }> = {}): HandoffPage {
	const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_HANDOFF_LIMIT), 1), MAX_HANDOFF_LIMIT)
	let offset = 0
	let cursorContextId: string | undefined
	if (options.cursor !== undefined) {
		const at = options.cursor.indexOf(':')
		const position = at > 0 ? Number(options.cursor.slice(0, at)) : Number.NaN
		if (!Number.isSafeInteger(position) || position < 0 || !/^\d+$/.test(options.cursor.slice(0, at)) || at === options.cursor.length - 1) throw new HandoffRequestError('handoff.invalid_cursor', 'cursor is the nextCursor of the previous page.')
		offset = position
		cursorContextId = options.cursor.slice(at + 1)
	}
	const page = items.slice(offset, offset + limit)
	const next = offset + limit < items.length ? `${offset + limit}:${contextId}` : undefined
	return { items: page, ...(next === undefined ? {} : { nextCursor: next }), ...(cursorContextId === undefined ? {} : { cursorContextId }) }
}

/** 過期的標示（18 §2.1、D281）：之前讀到的 `contextId` 和現在的不同。`changes` 在呼叫端給了之前的 `gitCommit`、那個 commit 還讀得到時才有。 */
export type HandoffStale = Readonly<{ contextId: string; pinnedAt?: string; changes?: HandoffPinChanges }>
