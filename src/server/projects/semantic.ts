import { diagnostics as log } from '../../logging/diagnostics'
import { isRecord, type JsonObject } from '../../domain/validation'
import { CHAPTERS_PATH, CHAPTERS_RESOURCE_KIND, chaptersOf } from '../../platform/semantic/chapters'
import type { FileNativePersistence } from '../../persistence/file-native'
import { readForValidation, type ReadValidation } from '../../platform/derived-index/focused'
import { buildDerivedIndex, type ValidationDiagnostic } from '../../platform/derived-index/index'
import { engineSnapshot } from '../../platform/derived-index/snapshot'
import type { ProjectActor } from '../../platform/projects/service'
import { LIFECYCLE_DIRECTORY, SEMANTIC_DIRECTORIES } from '../../platform/semantic/collections'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import type { DerivedIndex } from '../../platform/derived-index/index'
import { coverageWithoutDecisions } from '../../platform/handoff/context'
import { EXAMPLES_FIELD } from '../../platform/semantic/examples'
import { nounReferences, scenarioBoundaries } from '../../platform/semantic/node-extras'
import { applySemanticBatch, type SemanticBatchInput, type SemanticBatchResult } from '../../platform/semantic/batch'
import { readDerivedScenarios, replayLifecycleEvents, type DerivedScenariosInput, type DerivedScenariosView, type EventReplayInput, type EventReplayView } from '../../platform/semantic/derived-scenarios'
import { claimGate, type ClaimGate, type OpenClaim } from '../../platform/semantic/claim-plan'
import { indexGuardAbstraction, indexSemanticSource } from '../../platform/semantic/index-contributors'
import { checkedStateModelViews } from '../../platform/semantic/state-model-views'
import { evaluateInIndex, listNames, type EvaluationInput, type EvaluationView, type NameKind, type NameListing } from '../../platform/semantic/expression-reads'
import { ruleClaims } from '../../platform/semantic/claim-format'
import { ruleDefinitions, ruleProperties } from '../../platform/semantic/expression-format'
import {
	completeNodeRead,
	readNodeContentById,
	readNodeContentByKey,
	searchSemanticNodes,
	semanticOutline,
	SemanticReadError,
	type NodeRead,
	type OutlineOptions,
	type SearchOptions,
	type SemanticNodeReadOptions,
	type SemanticNodeView,
	type SemanticOutline,
	type SemanticSearch,
} from '../../platform/semantic/reads'
import { lifecycleKeyViewPath } from '../../platform/semantic/lifecycle-key-view'
import { lifecycleModelOf } from '../../platform/semantic/lifecycle-model'
import { FEATURE_CHAPTER_FIELD, isSemanticStoredKind, LIFECYCLE_RESOURCE_KIND } from '../../platform/semantic/schema'
import type { ChangeSetOverlap } from './change-set-overlaps'
import { readContentAt, sourceLabel, type BranchContentReader, type ContentAt, type ContentReader } from './branch-reader'
import type { ChangeSetService, ChangeSetSnapshotSource, ChangeSetView } from './change-sets'
import { createImpactService, type ImpactService } from './impact'
import { sourceOwner } from './claim-owners'
import { isCurrent, requestOpen } from './claim-wait'
import { createWorkspaceValidationService, NOTHING_CHECKED, UNKNOWN_CHECKS, writtenChecks, type MergeContentChecks, type ValidationChecks, type WorkspaceValidationReport } from './workspace-validation'

/**
 * 語意節點的服務（P1-03；24 §1、D9、D67、D223、D230）：批次寫入和聚焦的讀取，都在一個變更集裡。
 *
 * - **寫入只透過 MCP**（D9：規格內容由 Agent 撰寫）：{@link SemanticService.write} 只有 MCP 工具呼叫，沒有 HTTP 路由。寫入落在
 *   變更集裡（`ChangeSetService.write`，分類 `semantic`），所以權限（`semantic.write`，照實際寫到的資源判斷）、專案狀態
 *   （`content.write`）、作者紀錄、寫入序號和備份都照變更集的規則；整批失敗時 worktree 還原，什麼都不留下。
 * - 變更集服務交出衝突中的資源，批次寫入照 D230 要求它們帶目標版本的 revision（`batch.ts`）。
 * - **讀取**：所有成員都能讀（D122）；在變更集的唯讀檢視上讀，MCP 和 Workbench 的 HTTP 讀取（`semantic-http.ts`）共用。MCP 的讀取工具另外
 *   可以在長期分支上讀（`at: { branch }`，Issue #265 的 B3 a'，`branch-reader.ts`）：給了 `branches` 時，來源可以是 {@link ContentAt}。
 * - **驗證**（P1-04；24 §1 的 `validate`）：變更集內容的衍生索引驗證（`workspace-validation.ts`），包括 Asset 的一致性；每一筆帶等級，
 *   `error` 會擋 merge（D110），`warning` 只警告（D58），`advisory` 不擋（D241）。
 * - **寫入的回應帶診斷**（24 §1：寫入錯誤讓整批失敗，其他檢查結果附在回應的診斷裡）：寫入之後，對這一批寫到的資源做只看它們的驗證
 *   （`focused.ts` 的 `validateResources`：它們的 schema、持有的引用、決策表、牽涉到它們的重複 ID），放在 `validation`。例如目標
 *   不存在的引用照樣寫得進去，回應裡就有 `validation.target_missing`。這個檢查失敗時只記 log，不讓已經成功的寫入失敗。
 * - **語意 diff 和 Impact**（P1-13；24 §1 的 `get_changes`、`get_impact`）：`impact.ts`，變更集的 head 和 base 從 Git 物件讀。
 * - **查名稱和試算**（W-03d；設計第三版 §5，D328 第 3 點、D341）：在變更集的衍生索引上列出名稱空間裡的定義、對給定的名詞值算公式和
 *   Predicate（`expression-reads.ts`），都不寫入；所有成員都能讀。
 * - **衍生的 Scenario**（P1-22；24 §1）：一個 Lifecycle 衍生的 Scenario 和測試路徑、在模型上重放一串事件，都不寫入任何資源
 *   （`derived-scenarios.ts`）；所有成員都能讀。
 */

export type SemanticWriteOutcome = SemanticBatchResult & Readonly<{
	/** false：整批的內容都和原本相同，沒有產生寫入。 */
	written: boolean
	changeSet: ChangeSetView
	/** 提早提示（23 §4 第 3 點）：同一個目標分支上其他開啟中的變更集也改到的檔案，只是提示。 */
	overlaps: readonly ChangeSetOverlap[]
	/**
	 * 這一批寫到的資源的驗證診斷（P1-04；24 §1「其他檢查結果附在回應的診斷裡」；等級的意思和 `validate` 相同），寫入之後的狀態。
	 * `diagnostics` 是批次寫入自己的檢查結果（Lifecycle 的 `define()` warning 等，P1-17）。
	 */
	validation: readonly ValidationDiagnostic[]
	/**
	 * 這次寫入影響到的主張（證明和抽樣）算到哪裡（D499）：寫到的資源自己的，加上讀到這次改的內容的別的 Rule。寫入不等它們；`complete` 是 false 時 `validation` 少了它們會找到的
	 * 矛盾，不能當成通過。`validation` 只列寫到的資源的診斷，別的 Rule 的矛盾要用 `validate` 看。
	 */
	checks: ValidationChecks
}>

/**
 * 診斷的目標是這一批的暫時代號配發的 ID 時，訊息補上呼叫端寫的代號（例如 Scenario 的 `fixtures` 寫了 `tmp:f`，換成的是這一批的
 * Feature，種類不對）：呼叫端看到的是自己寫的代號，不是剛配發的 ID。
 */
function withAliases(diagnostics: readonly ValidationDiagnostic[], aliases: Readonly<Record<string, string>>): readonly ValidationDiagnostic[] {
	const byId = new Map(Object.entries(aliases).map(([alias, id]) => [id, alias]))
	if (byId.size === 0) return diagnostics
	return diagnostics.map((item) => {
		const alias = item.target === undefined ? undefined : byId.get(item.target)
		return alias === undefined ? item : { ...item, message: `${item.message} ${item.target} is ${alias} of this batch.` }
	})
}

/**
 * 寫入回應裡的 `validation`：Lifecycle 檔案上的項目，位置換成 key 檢視的名稱位置（D353：MCP 和 HTTP 的回應一律用名稱位置，同一個回應不混兩種
 * 座標〔推得：D353〕），名稱照驗證時讀到的那一份內容（`read`）；key 檢視轉不出來（內容不合法）時維持檔案裡的位置。獨立的 validate（看檔案、擋 merge）維持元素 ID 位置。
 */
function withKeyViewPaths(read: ReadValidation, validation: readonly ValidationDiagnostic[]): readonly ValidationDiagnostic[] {
	const places = new Map<string, ((path: string) => string) | undefined>()
	const result: ValidationDiagnostic[] = []
	const ruleKeys = new Map<string, ReadonlyMap<string, string>>()
	for (const item of validation) {
		// Rule 的公式、Predicate（W-03d）和作者撰寫的性質（W-03g2，D361）、主張（17 §9.1）：`/expression/<formulas|predicates|properties|claims>/<元素 ID>` 換成 key 檢視的 `key`，和寫入的格式一致。
		const ruleId = item.file?.startsWith(`${SEMANTIC_DIRECTORIES.rule}/`) && item.path.startsWith('/expression/') ? item.file.slice(SEMANTIC_DIRECTORIES.rule.length + 1, -'.json'.length) : undefined
		if (ruleId !== undefined) {
			if (!ruleKeys.has(ruleId)) {
				const expression = read.resource(item.file!)?.data.expression
				ruleKeys.set(ruleId, new Map([...ruleDefinitions(expression), ...ruleProperties(expression), ...ruleClaims(expression)].map(element => [element.id, element.key])))
			}
			const segments = item.path.split('/')
			const key = segments[3] === undefined ? undefined : ruleKeys.get(ruleId)!.get(segments[3])
			result.push(key === undefined ? item : { ...item, path: [...segments.slice(0, 3), key, ...segments.slice(4)].join('/') })
			continue
		}
		const id = item.file?.startsWith(`${LIFECYCLE_DIRECTORY}/`) ? item.file.slice(LIFECYCLE_DIRECTORY.length + 1, -'.json'.length) : undefined
		if (id === undefined) {
			result.push(item)
			continue
		}
		if (!places.has(id)) {
			const doc = lifecycleModelOf(read.resource(item.file!)?.data)?.doc
			places.set(id, doc ? lifecycleKeyViewPath(doc) : undefined)
		}
		const place = places.get(id)
		result.push(place ? { ...item, path: place(item.path) } : item)
	}
	return result
}

/**
 * 每一筆 Lifecycle 的檢查結果在寫入回應裡只出現一次（24 §1：其他檢查結果附在回應的診斷裡）：已經在批次寫入的 `diagnostics`
 * （`checkLifecycle`）裡的同一筆（同一份 Lifecycle、診斷碼、位置），不再列在 `validation`（P1-19 review）。`validation` 只留
 * 其他的驗證結果，例如引用和「條件事件沒有 condition Rule」。兩邊都已經是名稱位置（D353，{@link withKeyViewPaths}）。
 */
function withoutBatchDiagnostics(validation: readonly ValidationDiagnostic[], diagnostics: SemanticBatchResult['diagnostics']): readonly ValidationDiagnostic[] {
	const reported = new Set(diagnostics.map(item => `${item.resource.id}\0${item.code}\0${item.path}`))
	return reported.size === 0 ? validation : validation.filter(item => !reported.has(`${item.node ?? ''}\0${item.code}\0${item.path}`))
}

export type SemanticService = Readonly<{
	write(projectId: string, changeSetId: string, input: SemanticBatchInput, actor: ProjectActor): Promise<SemanticWriteOutcome>
	node(idOrSlug: string, at: ContentAt, id: string, actor: ProjectActor, options?: SemanticNodeReadOptions): Promise<SemanticNodeView>
	/**
	 * 讀一個節點在變更集 base 的樣子（Workbench 變更集頁「改了哪裡」用：和 head 的內容並排比較；只有 HTTP 的 `?at=base`，MCP 不提供）。
	 * `at` 只接受 `base`，檢查在權限檢查之後（不能拿這個參數探測專案或變更集），和 Workspace 設定的 `?at=base` 相同。base 沒有這個節點時
	 * 是 `semantic.node_not_found`。只讀節點本身，不附加要整份索引才算得出來的內容。
	 */
	nodeAt(idOrSlug: string, changeSetId: string, id: string, at: unknown, actor: ProjectActor, options?: SemanticNodeReadOptions): Promise<SemanticNodeView>
	/** 用名稱讀一個定義（F-02：名詞的 `key`；只看沒有刪除的定義，D341）。 */
	nodeByKey(idOrSlug: string, at: ContentAt, key: string, actor: ProjectActor, options?: SemanticNodeReadOptions): Promise<SemanticNodeView>
	outline(idOrSlug: string, at: ContentAt, actor: ProjectActor, options?: OutlineOptions): Promise<SemanticOutline>
	search(idOrSlug: string, at: ContentAt, actor: ProjectActor, options: SearchOptions): Promise<SemanticSearch>
	validate(idOrSlug: string, changeSetId: string, actor: ProjectActor, input?: Readonly<{ wait?: boolean; recheck?: boolean }>): Promise<WorkspaceValidationReport>
	/** 語意 diff（P1-13，24 §1 的 `get_changes(base?)`）。 */
	changes: ImpactService['changes']
	/** Impact（P1-13，24 §1 的 `get_impact(refs | base)`）。 */
	impact: ImpactService['impact']
	/** 一個 Lifecycle 衍生的 Scenario 和測試路徑（P1-22，24 §1「衍生的 Scenario」）。 */
	derivedScenarios(idOrSlug: string, at: ContentAt, actor: ProjectActor, input: DerivedScenariosInput): Promise<DerivedScenariosView>
	/** 在 Lifecycle 的模型上重放一串事件（P1-22，24 §1「衍生的 Scenario」）。 */
	replayEvents(idOrSlug: string, at: ContentAt, actor: ProjectActor, input: EventReplayInput): Promise<EventReplayView>
	/** 查名稱（W-03d）：名稱空間裡沒有刪除的定義。 */
	names(idOrSlug: string, at: ContentAt, actor: ProjectActor, input?: Readonly<{ prefix?: string; kinds?: readonly NameKind[]; limit?: number }>): Promise<NameListing>
	/** 試算（W-03d，D328 第 3 點）：不寫入。 */
	evaluate(idOrSlug: string, at: ContentAt, actor: ProjectActor, input: EvaluationInput): Promise<EvaluationView>
}>

/** `merges`：merge 服務（`validate` 的 `mergeBlocked` 用它的檢查）；沒給（只測語意層的測試）時 `mergeBlocked` 不會是 false，伺服器一定給。 */
export function createSemanticService(options: Readonly<{ changeSets: () => ChangeSetService; branches?: () => BranchContentReader; merges?: () => MergeContentChecks }>): SemanticService {
	const readAt = <T>(idOrSlug: string, at: ContentAt, actor: ProjectActor, run: (reader: ContentReader) => Promise<T>) => readContentAt(options.changeSets(), options.branches, idOrSlug, at, actor, run)

	async function write(projectId: string, changeSetId: string, input: SemanticBatchInput, actor: ProjectActor): Promise<SemanticWriteOutcome> {
		const outcome = await options.changeSets().write(projectId, changeSetId, actor, {
			categories: ['semantic'],
			run: async (engine, { conflicts }) => {
				const result = await applySemanticBatch(engine, input, {
					conflicted: new Set(conflicts.filter(conflict => isSemanticStoredKind(conflict.kind)).map(conflict => conflict.key)),
				})
				// 在變更集的鎖裡讀（還沒有別的寫入），整批寫入已經提交。
				const written = result.resources.map(resource => resource.kind === CHAPTERS_RESOURCE_KIND ? CHAPTERS_PATH : `${resource.kind === 'lifecycle' ? LIFECYCLE_DIRECTORY : SEMANTIC_DIRECTORIES[resource.kind]}/${resource.id}.json`)
				const orphaned = await orphanedFeatureFiles(engine, result, new Set(written))
				return {
					result,
					diagnostics: await withGuardConclusions(engine, result),
					// 內容在這裡（變更集的鎖和引擎的讀鎖裡）讀好；證明可能要算很久，放掉全部的鎖之後才算（D499）。
					written: await readWritten(engine, written),
					// 章的清單拿掉了還有 Feature 的章：那些 Feature 這一批沒有寫，一樣在回應裡帶 `semantic.chapter_missing`（11 §6「章」〔共識：D460〕）。
					orphaned: orphaned.length === 0 ? undefined : await readWritten(engine, orphaned),
				}
			},
		})
		const { result, diagnostics, written, orphaned } = outcome.result
		// 先看哪些主張有結果，再列診斷：中間算完的會列出來、又寫成還沒有結果，不會反過來少列（D499）。
		const affected = await affectedClaims(projectId, changeSetId, actor, outcome.commits, new Set(result.resources.map(resource => resource.id)))
		const gate = claimGate('now')
		const validation = [...await checkedDiagnostics(written, gate), ...(await checkedDiagnostics(orphaned, gate)).filter(item => item.code === 'semantic.chapter_missing')]
		return {
			...result,
			diagnostics,
			validation: withAliases(withoutBatchDiagnostics(validation, result.diagnostics), result.aliases),
			checks: await affected(gate.open),
			written: outcome.written,
			changeSet: outcome.changeSet,
			overlaps: await options.changeSets().overlaps(projectId, changeSetId),
		}
	}

	/**
	 * 這次寫入影響到的主張算到哪裡（{@link writtenChecks}），包括讀到這次改的內容的別的 Rule。寫入之後已經在背景排隊（`claim-tracker.ts`），這裡不等。讀不到兩邊的索引時說不知道
	 * （`complete` 是 false），不讓已經成功的寫入失敗。
	 */
	async function affectedClaims(projectId: string, changeSetId: string, actor: ProjectActor, commits: Readonly<{ before: string; after: string }> | undefined, written: ReadonlySet<string>): Promise<(also: readonly OpenClaim[]) => Promise<ValidationChecks>> {
		if (!commits) return async also => also.length === 0 ? NOTHING_CHECKED : UNKNOWN_CHECKS
		try {
			const { since } = await options.changeSets().compareIndexes(projectId, changeSetId, actor, PRODUCT_WORKSPACE_INDEX, { since: { base: commits.before, head: commits.after } })
			return (await writtenChecks(since!.base.index, since!.head.index, written)).view
		}
		catch (error) {
			checkFailed(error)
			return async () => UNKNOWN_CHECKS
		}
	}

	/** 這一批改了章的清單時，`chapter` 指到清單裡沒有的章、這一批沒有寫到的 Feature 檔案（沒有帶刪除標記的）。 */
	async function orphanedFeatureFiles(engine: FileNativePersistence, result: SemanticBatchResult, written: ReadonlySet<string>): Promise<readonly string[]> {
		if (!result.resources.some(resource => resource.kind === CHAPTERS_RESOURCE_KIND)) return []
		try {
			const listed = new Set(chaptersOf((await engine.readDocument('chapters'))?.data).map(chapter => chapter.id))
			return (await engine.collection('feature').list())
				.filter(stored => typeof stored.data[FEATURE_CHAPTER_FIELD] === 'string' && !listed.has(stored.data[FEATURE_CHAPTER_FIELD]))
				.map(stored => `${SEMANTIC_DIRECTORIES.feature}/${stored.id}.json`)
				.filter(file => !written.has(file))
		}
		catch (error) {
			log.warn(`specdesk: listing the Features of a removed chapter failed; the write itself succeeded: ${error instanceof Error ? error.message : String(error)}`)
			return []
		}
	}

	/**
	 * 這一批建立或改寫的 Lifecycle 的檢查結果改用和 validate 相同的結論（11 §7.4 guard 抽象「其他地方」，2026-12-18 D472 修訂；設計 §13.4）：同一筆問題
	 * 只有一個級別，例如必要 assertion 的反例在 guard 之下不成立時是資訊，不是已知矛盾。guard 抽象要看表讀的名詞，所以在整個 Workspace 的索引上算
	 * （`indexGuardAbstraction`，和 validate 共用）；沒有 guard 的 Lifecycle 結果和原本的分析相同，所以只有在某條沒刪除的 Rule 有 condition 錨點在這批的
	 * Lifecycle 上、決策表又帶 `guards` 時才建索引（建的時候 Asset 的內容不比對，`deferAssetContent`：這裡用不到）。位置換成 key 檢視的名稱位置（D353）。
	 * 算不出來時（例如讀取失敗）只記 log，回應維持批次寫入原本的分析，不讓已經成功的寫入失敗。
	 */
	async function withGuardConclusions(engine: FileNativePersistence, result: SemanticBatchResult): Promise<SemanticBatchResult['diagnostics']> {
		const written = new Set(result.resources.filter(resource => resource.kind === LIFECYCLE_RESOURCE_KIND).map(resource => resource.id))
		if (written.size === 0) return result.diagnostics
		try {
			const replaced = await engine.withReadLock(async () => {
				await engine.assertWritableUnlocked()
				const ids = guardedLifecycles(await engine.collection('rule').list(), written)
				if (ids.size === 0) return new Map<string, SemanticBatchResult['diagnostics']>()
				const index = await buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, { deferAssetContent: true })
				const found = new Map<string, SemanticBatchResult['diagnostics']>()
				for (const resource of index.resources) {
					if (resource.kind !== LIFECYCLE_RESOURCE_KIND || resource.deleted || !ids.has(resource.id) || found.has(resource.id)) continue
					const doc = lifecycleModelOf(resource.data)?.doc
					const place = doc ? lifecycleKeyViewPath(doc) : (path: string) => path
					found.set(resource.id, (await indexGuardAbstraction(index, resource)).findings.map(finding => ({ ...finding, path: place(finding.path), resource: { kind: LIFECYCLE_RESOURCE_KIND, id: resource.id } })))
				}
				return found
			})
			return [...result.diagnostics.filter(item => !(item.resource.kind === LIFECYCLE_RESOURCE_KIND && item.level === 'advisory' && replaced.has(item.resource.id))), ...[...replaced.values()].flat()]
		}
		catch (error) {
			log.warn(`specdesk: checking the Lifecycles a semantic write changed under the decision-table guards failed; the write itself succeeded: ${error instanceof Error ? error.message : String(error)}`)
			return result.diagnostics
		}
	}

	const checkFailed = (error: unknown) => log.warn(`specdesk: checking the resources a semantic write changed failed; the write itself succeeded: ${error instanceof Error ? error.message : String(error)}`)

	/** 讀這幾個檔案的驗證要的內容（在引擎的讀鎖裡）；{@link checkedDiagnostics} 之後用讀到的這一份算，不混到後來的寫入。 */
	async function readWritten(engine: FileNativePersistence, files: readonly string[]): Promise<ReadValidation | undefined> {
		try {
			return await engine.withReadLock(async () => {
				await engine.assertWritableUnlocked()
				return readForValidation(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, files)
			})
		}
		catch (error) {
			checkFailed(error)
			return undefined
		}
	}

	async function checkedDiagnostics(read: ReadValidation | undefined, gate: ClaimGate): Promise<readonly ValidationDiagnostic[]> {
		if (!read) return []
		try { return withKeyViewPaths(read, await read.validate(gate)) }
		catch (error) {
			checkFailed(error)
			return []
		}
	}

	/**
	 * 讀取另外附上、要整份衍生索引才算得出來的內容（24 §1 結構化內容「讀取」那一條，和 Workbench 的節點檢視同一份計算，`node-extras.ts`
	 * 〔推得：D250、D425〕）：有決策表的 Rule 的檢查結果和區域（`decisionTableCheck`）；名詞被誰引用（`referencedBy`）；沒有刪除、有例子表的
	 * Scenario 的邊界和建議的例子列（`boundaries`）；狀態模型的（`state-model-views.ts`：名詞不知道一開始的值、Rule 的主張）。索引是變更集 head 的（`ChangeSetReader.headIndex`，從 Git 物件讀、照 tree 快取，
	 * 不拿變更集的鎖），只在要用時建；和節點本身的讀取是兩次分開的讀取，中間有寫入時這些內容可能來自較新的 head。
	 */
	async function withIndexReads(content: SemanticNodeView, index: DerivedIndex | undefined, gate: ClaimGate): Promise<SemanticNodeView> {
		if (!index) return content
		const view = { ...content, ...await checkedStateModelViews(index, content.node, gate) }
		if (view.node.kind === 'rule' && Object.hasOwn(view.node.data, 'decisionTable')) {
			const check = (await readNodeContentById(indexSemanticSource(index), view.node.id, { decisionTableCheck: true })).view?.decisionTableCheck
			return check ? { ...view, decisionTableCheck: check } : view
		}
		if (view.node.kind === 'noun') return { ...view, referencedBy: await nounReferences(index, view.node.id) }
		if (view.node.kind === 'scenario' && !view.node.deleted && Object.hasOwn(view.node.data, EXAMPLES_FIELD)) {
			// 邊界覆蓋馬上有；建議的例子列要證明，還沒有結果的標在那一筆上（D499）。
			return { ...view, boundaries: await scenarioBoundaries(index, await coverageWithoutDecisions(index, gate), view.node.id) }
		}
		return view
	}

	/** {@link withIndexReads} 要不要索引。 */
	const needsIndex = (view: SemanticNodeView): boolean => (view.node.kind === 'rule' && (Object.hasOwn(view.node.data, 'decisionTable') || (isRecord(view.node.data.expression) && Object.hasOwn(view.node.data.expression, 'claims')))) || view.node.kind === 'noun' || (view.node.kind === 'scenario' && !view.node.deleted && Object.hasOwn(view.node.data, EXAMPLES_FIELD))

	/** 讀取不等主張（D499）：內容馬上回，沒有結果的標出來，在背景算，下一次讀就有。讀完時變更集已經關閉或又寫入的不留在背景。 */
	async function withoutWaiting<T>(idOrSlug: string, { projectId, source, commit }: ContentReader['origin'], actor: ProjectActor, node: string | undefined, use: (gate: ClaimGate) => Promise<T>): Promise<T> {
		const gate = claimGate('now')
		const found = await use(gate)
		const changeSets = async () => ({ get: (_: string, id: string) => options.changeSets().view(idOrSlug, id, actor) })
		await requestOpen(`${sourceOwner(projectId, source, commit)}read:${node ?? ''}`, gate.open, () => isCurrent(changeSets, projectId, source, commit))
		return found
	}

	/**
	 * 讀一個節點：內容和要用的索引在 `readAt` 裡讀好（引擎的讀鎖、分支的 git 鎖），主張檢查到哪裡在放掉鎖之後用讀到的那一份看（D499）。
	 */
	async function readNode<Read extends NodeRead>(idOrSlug: string, at: ContentAt, actor: ProjectActor, read: (source: ChangeSetSnapshotSource) => Promise<Read>): Promise<Omit<Read, 'unchecked'>> {
		const found = await readAt(idOrSlug, at, actor, async (reader) => {
			const content = await reader.snapshot(read)
			return { origin: reader.origin, content, index: content.view && needsIndex(content.view) ? await reader.headIndex(PRODUCT_WORKSPACE_INDEX) : undefined }
		})
		return withoutWaiting(idOrSlug, found.origin, actor, found.content.view?.node.id, async (gate) => {
			const complete = await completeNodeRead(found.content, gate)
			return complete.view ? { ...complete, view: await withIndexReads(complete.view, found.index, gate) } : complete
		})
	}

	async function node(idOrSlug: string, at: ContentAt, id: string, actor: ProjectActor, readOptions: SemanticNodeReadOptions = {}): Promise<SemanticNodeView> {
		const found = await readNode(idOrSlug, at, actor, source => readNodeContentById(source, id, readOptions))
		if (!found.view) {
			const skipped = found.diagnostics.length > 0 ? ` ${found.diagnostics.length} semantic file(s) could not be read and were skipped: ${found.diagnostics.map(item => item.path).join(', ')}.` : ''
			throw new SemanticReadError('semantic.node_not_found', `${id} is not a semantic node in ${sourceLabel(at)}.${skipped}`)
		}
		// 找的時候略過的、讀不懂的檔案也附在診斷裡（`semantic.unreadable_resource`，`path` 是 Workspace 裡的路徑）。
		return found.diagnostics.length > 0 ? { ...found.view, diagnostics: [...found.view.diagnostics, ...found.diagnostics] } : found.view
	}

	async function nodeAt(idOrSlug: string, changeSetId: string, id: string, at: unknown, actor: ProjectActor, readOptions: SemanticNodeReadOptions = {}): Promise<SemanticNodeView> {
		// compareIndexes 先照讀變更集的規則檢查（不是成員、變更集不存在都在這裡擋下），再看 at。
		const comparison = await options.changeSets().compareIndexes(idOrSlug, changeSetId, actor, PRODUCT_WORKSPACE_INDEX)
		if (at !== 'base') throw new SemanticReadError('semantic.invalid_query', 'A change set\'s node can be read at its base (at=base). Leave at out to read the change set itself.')
		const content = await readNodeContentById(indexSemanticSource(comparison.base.index), id, readOptions)
		const read = await withoutWaiting(idOrSlug, { projectId: idOrSlug, source: { changeSetId }, commit: comparison.changeSet.headCommit }, actor, `base:${id}`, async (gate) => {
			const complete = await completeNodeRead(content, gate)
			return complete.view ? { ...complete, view: { ...complete.view, ...await checkedStateModelViews(comparison.base.index, complete.view.node, gate) } } : complete
		})
		if (!read.view) throw new SemanticReadError('semantic.node_not_found', `${id} is not a semantic node at this change set's base.`)
		return read.view
	}

	/** 用名稱讀一個定義（F-02 是名詞的 `key`；24 §1、D341：只看沒有刪除的定義，同名超過一個時不替呼叫端挑）。 */
	async function nodeByKey(idOrSlug: string, at: ContentAt, key: string, actor: ProjectActor, readOptions: SemanticNodeReadOptions = {}): Promise<SemanticNodeView> {
		const found = await readNode(idOrSlug, at, actor, source => readNodeContentByKey(source, key, readOptions))
		return found.diagnostics.length > 0 ? { ...found.view, diagnostics: [...found.view.diagnostics, ...found.diagnostics] } : found.view
	}

	return Object.freeze({
		write,
		node,
		nodeAt,
		nodeByKey,
		// 好幾個集合的讀取在同一把共用鎖裡（`snapshot`），並行的搬移不會讓同一個節點出現兩次或找不到。
		outline: (idOrSlug: string, at: ContentAt, actor: ProjectActor, readOptions: OutlineOptions = {}) => readAt(idOrSlug, at, actor, reader => reader.snapshot(source => semanticOutline(source, readOptions))),
		search: (idOrSlug: string, at: ContentAt, actor: ProjectActor, readOptions: SearchOptions) => readAt(idOrSlug, at, actor, reader => reader.snapshot(source => searchSemanticNodes(source, readOptions))),
		validate: createWorkspaceValidationService({ changeSets: options.changeSets, ...(options.merges ? { merges: options.merges } : {}) }).validate,
		...createImpactService({ changeSets: options.changeSets }),
		derivedScenarios: (idOrSlug: string, at: ContentAt, actor: ProjectActor, input: DerivedScenariosInput) => readAt(idOrSlug, at, actor, reader => readDerivedScenarios(reader, input, async (id) => {
			// guard 抽象（W-05）要整份索引（決策表、名詞）：只在讀衍生路徑時建。
			const index = await reader.derivedIndex(PRODUCT_WORKSPACE_INDEX)
			const resource = index.resources.find(item => item.id === id)
			return resource ? indexGuardAbstraction(index, resource) : undefined
		})),
		replayEvents: (idOrSlug: string, at: ContentAt, actor: ProjectActor, input: EventReplayInput) => readAt(idOrSlug, at, actor, reader => replayLifecycleEvents(reader, input)),
		names: (idOrSlug: string, at: ContentAt, actor: ProjectActor, input = {}) => readAt(idOrSlug, at, actor, async reader => listNames(await reader.derivedIndex(PRODUCT_WORKSPACE_INDEX), input)),
		evaluate: (idOrSlug: string, at: ContentAt, actor: ProjectActor, input: EvaluationInput) => readAt(idOrSlug, at, actor, async reader => evaluateInIndex(await reader.derivedIndex(PRODUCT_WORKSPACE_INDEX), input)),
	})
}

/** `lifecycles` 裡有 guard 的那幾份：某條沒刪除的 Rule 有 condition 錨點在它上面，決策表又帶 `guards`（11 §8）。 */
export function guardedLifecycles(rules: readonly Readonly<{ deleted: boolean; data: JsonObject }>[], lifecycles: ReadonlySet<string>): ReadonlySet<string> {
	const found = new Set<string>()
	for (const rule of rules) {
		if (rule.deleted) continue
		const table = rule.data.decisionTable
		if (!isRecord(table) || !Array.isArray(table.guards) || table.guards.length === 0 || !Array.isArray(rule.data.anchors)) continue
		for (const anchor of rule.data.anchors) {
			if (isRecord(anchor) && anchor.kind === 'condition' && typeof anchor.lifecycleId === 'string' && lifecycles.has(anchor.lifecycleId)) found.add(anchor.lifecycleId)
		}
	}
	return found
}
