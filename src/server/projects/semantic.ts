import { diagnostics as log } from '../../logging/diagnostics'
import type { FileNativePersistence } from '../../persistence/file-native'
import { validateResources } from '../../platform/derived-index/focused'
import type { ValidationDiagnostic } from '../../platform/derived-index/index'
import { engineSnapshot } from '../../platform/derived-index/snapshot'
import type { ProjectActor } from '../../platform/projects/service'
import { LIFECYCLE_DIRECTORY, SEMANTIC_DIRECTORIES } from '../../platform/semantic/collections'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import { applyLifecycleRename, applySemanticBatch, SemanticBatchError, type ConflictedOursReference, type LifecycleRenameInput, type LifecycleRenameResult, type SemanticBatchInput, type SemanticBatchResult } from '../../platform/semantic/batch'
import { referencesLifecycle } from '../../platform/semantic/lifecycle-rename'
import { readDerivedScenarios, replayLifecycleEvents, type DerivedScenariosInput, type DerivedScenariosView, type EventReplayInput, type EventReplayView } from '../../platform/semantic/derived-scenarios'
import {
	readSemanticNodeById,
	readSemanticNodeByKey,
	searchSemanticNodes,
	semanticOutline,
	SemanticReadError,
	type OutlineOptions,
	type SearchOptions,
	type SemanticNodeReadOptions,
	type SemanticNodeView,
	type SemanticOutline,
	type SemanticSearch,
} from '../../platform/semantic/reads'
import { isSemanticStoredKind } from '../../platform/semantic/schema'
import type { ChangeSetOverlap } from './change-set-overlaps'
import type { ChangeSetService, ChangeSetView, WriteContext } from './change-sets'
import { createImpactService, type ImpactService } from './impact'
import { createWorkspaceValidationService, type WorkspaceValidationReport } from './workspace-validation'

/**
 * 語意節點的服務（P1-03；24 §1、D9、D67、D223、D230）：批次寫入和聚焦的讀取，都在一個變更集裡。
 *
 * - **寫入只透過 MCP**（D9：規格內容由 Agent 撰寫）：{@link SemanticService.write} 只有 MCP 工具呼叫，沒有 HTTP 路由。寫入落在
 *   變更集裡（`ChangeSetService.write`，分類 `semantic`），所以權限（`semantic.write`，照實際寫到的資源判斷）、專案狀態
 *   （`content.write`）、作者紀錄、寫入序號和備份都照變更集的規則；整批失敗時 worktree 還原，什麼都不留下。
 * - 變更集服務交出衝突中的資源，批次寫入照 D230 要求它們帶目標版本的 revision（`batch.ts`）。
 * - **讀取**：所有成員都能讀（D122）；在變更集的唯讀檢視上讀，MCP 和 Workbench 的 HTTP 讀取（`semantic-http.ts`）共用。
 * - **驗證**（P1-04；24 §1 的 `validate`）：變更集內容的衍生索引驗證（`workspace-validation.ts`），包括 Asset 的一致性；每一筆帶等級，
 *   `error` 會擋 merge（D110），`warning` 只警告（D58），`advisory` 不擋（D241）。
 * - **寫入的回應帶診斷**（24 §1：寫入錯誤讓整批失敗，其他檢查結果附在回應的診斷裡）：寫入之後，對這一批寫到的資源做只看它們的驗證
 *   （`focused.ts` 的 `validateResources`：它們的 schema、持有的引用、決策表、牽涉到它們的重複 ID），放在 `validation`。例如目標
 *   不存在的引用照樣寫得進去，回應裡就有 `validation.target_missing`。這個檢查失敗時只記 log，不讓已經成功的寫入失敗。
 * - **原子改名**（P1-23；24 §1「通用的原子改名」、11 §7.6）：{@link SemanticService.rename} 和批次寫入一樣只有 MCP 工具呼叫
 *   （`rename_contract_names`），落在變更集裡、分類 `semantic`；Lifecycle 和所有改寫到的引用方在同一個交易裡寫入（`batch.ts` 的
 *   `applyLifecycleRename`），回應同樣帶寫到的資源的驗證。每次改名的紀錄（Lifecycle ID、`renames`、改名前後的模型 digest）和
 *   那次寫入一起記進變更集的資料庫紀錄（`ChangeSetStore.lifecycleRenames`，D287）。
 * - **語意 diff 和 Impact**（P1-13；24 §1 的 `get_changes`、`get_impact`）：`impact.ts`，變更集的 head 和 base 從 Git 物件讀。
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

/** 原子改名的回應（P1-23）：改名的結果加上和批次寫入相同的變更集資訊和驗證。 */
export type SemanticRenameOutcome = LifecycleRenameResult & Readonly<{
	written: boolean
	changeSet: ChangeSetView
	overlaps: readonly ChangeSetOverlap[]
	validation: readonly ValidationDiagnostic[]
}>

/**
 * 每一筆 Lifecycle 的檢查結果在寫入回應裡只出現一次（24 §1：其他檢查結果附在回應的診斷裡）：已經在批次寫入的 `diagnostics`
 * （`checkLifecycle`）裡的同一筆（同一份 Lifecycle、診斷碼、位置），不再列在 `validation`（P1-19 review）。`validation` 只留
 * 其他的驗證結果，例如引用和「條件事件沒有 condition Rule」。
 */
function withoutBatchDiagnostics(validation: readonly ValidationDiagnostic[], diagnostics: SemanticBatchResult['diagnostics']): readonly ValidationDiagnostic[] {
	const reported = new Set(diagnostics.map(item => `${item.resource.id}\0${item.code}\0${item.path}`))
	return reported.size === 0 ? validation : validation.filter(item => !reported.has(`${item.node ?? ''}\0${item.code}\0${item.path}`))
}

export type SemanticService = Readonly<{
	write(projectId: string, changeSetId: string, input: SemanticBatchInput, actor: ProjectActor): Promise<SemanticWriteOutcome>
	/** Lifecycle 名稱的原子改名（P1-23，24 §1「通用的原子改名」）。 */
	rename(projectId: string, changeSetId: string, input: LifecycleRenameInput, actor: ProjectActor): Promise<SemanticRenameOutcome>
	node(idOrSlug: string, changeSetId: string, id: string, actor: ProjectActor, options?: SemanticNodeReadOptions): Promise<SemanticNodeView>
	/** 用名稱讀一個定義（F-02：名詞的 `key`；只看沒有刪除的定義，D341）。 */
	nodeByKey(idOrSlug: string, changeSetId: string, key: string, actor: ProjectActor, options?: SemanticNodeReadOptions): Promise<SemanticNodeView>
	outline(idOrSlug: string, changeSetId: string, actor: ProjectActor, options?: OutlineOptions): Promise<SemanticOutline>
	search(idOrSlug: string, changeSetId: string, actor: ProjectActor, options: SearchOptions): Promise<SemanticSearch>
	validate(idOrSlug: string, changeSetId: string, actor: ProjectActor): Promise<WorkspaceValidationReport>
	/** 語意 diff（P1-13，24 §1 的 `get_changes(base?)`）。 */
	changes: ImpactService['changes']
	/** Impact（P1-13，24 §1 的 `get_impact(refs | base)`）。 */
	impact: ImpactService['impact']
	/** 一個 Lifecycle 衍生的 Scenario 和測試路徑（P1-22，24 §1「衍生的 Scenario」）。 */
	derivedScenarios(idOrSlug: string, changeSetId: string, actor: ProjectActor, input: DerivedScenariosInput): Promise<DerivedScenariosView>
	/** 在 Lifecycle 的模型上重放一串事件（P1-22，24 §1「衍生的 Scenario」）。 */
	replayEvents(idOrSlug: string, changeSetId: string, actor: ProjectActor, input: EventReplayInput): Promise<EventReplayView>
}>

export function createSemanticService(options: Readonly<{ changeSets: () => ChangeSetService }>): SemanticService {
	async function write(projectId: string, changeSetId: string, input: SemanticBatchInput, actor: ProjectActor): Promise<SemanticWriteOutcome> {
		const outcome = await options.changeSets().write(projectId, changeSetId, actor, {
			categories: ['semantic'],
			run: async (engine, { conflicts }) => {
				const result = await applySemanticBatch(engine, input, {
					conflicted: new Set(conflicts.filter(conflict => isSemanticStoredKind(conflict.kind)).map(conflict => conflict.key)),
				})
				// 在變更集的鎖裡讀（還沒有別的寫入），整批寫入已經提交。
				const validation = await writtenDiagnostics(engine, result.resources.map(resource => `${resource.kind === 'lifecycle' ? LIFECYCLE_DIRECTORY : SEMANTIC_DIRECTORIES[resource.kind]}/${resource.id}.json`))
				return { ...result, validation: withAliases(withoutBatchDiagnostics(validation, result.diagnostics), result.aliases) }
			},
		})
		return { ...outcome.result, written: outcome.written, changeSet: outcome.changeSet, overlaps: await options.changeSets().overlaps(projectId, changeSetId) }
	}

	async function rename(projectId: string, changeSetId: string, input: LifecycleRenameInput, actor: ProjectActor): Promise<SemanticRenameOutcome> {
		const outcome = await options.changeSets().write(projectId, changeSetId, actor, {
			categories: ['semantic'],
			run: async (engine, context) => {
				const semanticConflicts = context.conflicts.filter(conflict => isSemanticStoredKind(conflict.kind))
				const result = await applyLifecycleRename(engine, input, {
					conflicted: new Set(semanticConflicts.map(conflict => conflict.key)),
					conflictedOurs: await conflictedOursReferences(context, semanticConflicts, input.lifecycleId),
				})
				// 改名紀錄跟著變更集的備份（D287）：加上這一筆之後備份讀不回來（超過大小上限，D208 的內容丟失）時拒絕，什麼都不寫
				// （丟出錯誤讓變更集的寫入還原）。
				if (result.resources.length > 0) {
					const size = await context.backupMessageSize([{ lifecycleId: result.lifecycleId, renames: input.renames, digestBefore: result.digestBefore, digestAfter: result.digestAfter }])
					if (size.bytes > size.limit)
						throw new SemanticBatchError('semantic.rename_backup_too_large', 'The change set\'s rename records would no longer fit in its backup; nothing was written.', [{ code: 'semantic.rename_backup_too_large', path: '/renames', message: `With this rename, the backup of the change set would hold ${size.bytes} bytes of records, more than the ${size.limit} a backup can hold, so it could not be restored (D287, D208). Merge this change set first, or do further renames in another change set.` }])
				}
				const validation = await writtenDiagnostics(engine, result.resources.map(resource => `${resource.kind === 'lifecycle' ? LIFECYCLE_DIRECTORY : SEMANTIC_DIRECTORIES[resource.kind]}/${resource.id}.json`))
				// 和批次寫入一樣，Lifecycle 的檢查結果只出現在 `diagnostics`，不在 `validation` 重複（P1-19 review）。
				return { ...result, validation: withoutBatchDiagnostics(validation, result.diagnostics) }
			},
			// 改名紀錄（D287）：和寫入在同一個資料庫交易裡記下，P1-24 依序對舊模型套用。
			lifecycleRenames: result => [{ lifecycleId: result.lifecycleId, renames: input.renames, digestBefore: result.digestBefore, digestAfter: result.digestAfter }],
		})
		return { ...outcome.result, written: outcome.written, changeSet: outcome.changeSet, overlaps: await options.changeSets().overlaps(projectId, changeSetId) }
	}

	/**
	 * 衝突中的語意資源在這個變更集那一邊的版本有沒有引用要改名的 Lifecycle（D286〔推得〕）：那一邊沒有這個檔案算沒有引用；不是一般
	 * 檔案、太大或不是 JSON 算讀不出來。Lifecycle 本身不用讀（衝突中就拒絕）。
	 */
	async function conflictedOursReferences(context: WriteContext, conflicts: WriteContext['conflicts'], lifecycleId: string): Promise<ReadonlyMap<string, ConflictedOursReference>> {
		const result = new Map<string, ConflictedOursReference>()
		for (const conflict of conflicts) {
			if (conflict.kind === 'lifecycle') continue
			const content = await context.readConflictOurs(conflict.path)
			if (content === null) {
				result.set(conflict.key, 'none')
				continue
			}
			let data: unknown
			try { data = content === undefined ? undefined : JSON.parse(content) }
			catch { data = undefined }
			result.set(conflict.key, data === undefined ? 'unreadable' : referencesLifecycle(data, lifecycleId) ? 'references' : 'none')
		}
		return result
	}

	async function writtenDiagnostics(engine: FileNativePersistence, files: readonly string[]): Promise<readonly ValidationDiagnostic[]> {
		try {
			return await engine.withReadLock(async () => {
				await engine.assertWritableUnlocked()
				return validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, files)
			})
		}
		catch (error) {
			log.warn(`specdesk: checking the resources a semantic write changed failed; the write itself succeeded: ${error instanceof Error ? error.message : String(error)}`)
			return []
		}
	}

	async function node(idOrSlug: string, changeSetId: string, id: string, actor: ProjectActor, readOptions: SemanticNodeReadOptions = {}): Promise<SemanticNodeView> {
		const found = await options.changeSets().read(idOrSlug, changeSetId, actor, reader => reader.snapshot(source => readSemanticNodeById(source, id, readOptions)))
		if (!found.view) {
			const skipped = found.diagnostics.length > 0 ? ` ${found.diagnostics.length} semantic file(s) could not be read and were skipped: ${found.diagnostics.map(item => item.path).join(', ')}.` : ''
			throw new SemanticReadError('semantic.node_not_found', `${id} is not a semantic node in this change set.${skipped}`)
		}
		// 找的時候略過的、讀不懂的檔案也附在診斷裡（`semantic.unreadable_resource`，`path` 是 Workspace 裡的路徑）。
		return found.diagnostics.length > 0 ? { ...found.view, diagnostics: [...found.view.diagnostics, ...found.diagnostics] } : found.view
	}

	/** 用名稱讀一個定義（F-02 是名詞的 `key`；24 §1、D341：只看沒有刪除的定義，同名超過一個時不替呼叫端挑）。 */
	async function nodeByKey(idOrSlug: string, changeSetId: string, key: string, actor: ProjectActor, readOptions: SemanticNodeReadOptions = {}): Promise<SemanticNodeView> {
		const found = await options.changeSets().read(idOrSlug, changeSetId, actor, reader => reader.snapshot(source => readSemanticNodeByKey(source, key, readOptions)))
		return found.diagnostics.length > 0 ? { ...found.view, diagnostics: [...found.view.diagnostics, ...found.diagnostics] } : found.view
	}

	return Object.freeze({
		write,
		rename,
		node,
		nodeByKey,
		// 好幾個集合的讀取在同一把共用鎖裡（`snapshot`），並行的搬移不會讓同一個節點出現兩次或找不到。
		outline: (idOrSlug: string, changeSetId: string, actor: ProjectActor, readOptions: OutlineOptions = {}) => options.changeSets().read(idOrSlug, changeSetId, actor, reader => reader.snapshot(source => semanticOutline(source, readOptions))),
		search: (idOrSlug: string, changeSetId: string, actor: ProjectActor, readOptions: SearchOptions) => options.changeSets().read(idOrSlug, changeSetId, actor, reader => reader.snapshot(source => searchSemanticNodes(source, readOptions))),
		validate: createWorkspaceValidationService({ changeSets: options.changeSets }).validate,
		...createImpactService({ changeSets: options.changeSets }),
		derivedScenarios: (idOrSlug: string, changeSetId: string, actor: ProjectActor, input: DerivedScenariosInput) => options.changeSets().read(idOrSlug, changeSetId, actor, reader => readDerivedScenarios(reader, input)),
		replayEvents: (idOrSlug: string, changeSetId: string, actor: ProjectActor, input: EventReplayInput) => options.changeSets().read(idOrSlug, changeSetId, actor, reader => replayLifecycleEvents(reader, input)),
	})
}
