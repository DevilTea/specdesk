import type { PersonalTokenPolicyDetail } from '../../platform/projects/tokens'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { WorkspaceManifest } from '../../domain/workspace/schema'
import { generateUuidV7 } from '../../domain/uuid-v7'
import { isRecord, type Diagnostic, type JsonObject } from '../../domain/validation'
import { diagnostics as log } from '../../logging/diagnostics'
import { PersistenceError } from '../../persistence/errors'
import type { FileNativePersistence } from '../../persistence/file-native'
import { isMalformedManifest } from '../../persistence/schema-policy'
import { isAncestor, isCommitId, isSymbolicRef, listRefs, resolveCommit } from '../../platform/git/change-sets'
import { gitTemporaryDirectory, withGitSession, type GitSessionOptions } from '../../platform/git/isolated-git'
import { readWorkspaceManifestInTree, type WorkspaceManifestInTree } from '../../platform/git/operations'
import { ProjectError, type ProjectActor, type ProjectService } from '../../platform/projects/service'
import { projectRefusal, ProjectStateError } from '../../platform/projects/state'
import { normalizeBranchName, RepositoryError, type ProjectRepositoryStore, type RepositoryRecord } from '../../platform/repositories/store'
import { matchesAnyBranchPattern } from '../../platform/workspace/branch-patterns'
import type { LastValidSettingsStore } from '../../platform/workspace/last-valid-settings'
import {
	applySettingsChange,
	initialWorkspaceSettings,
	validateWorkspaceSettings,
	workspaceSettingsWarnings,
	WorkspaceSettingsError,
	type PersonalTokenPolicy,
	type WorkspaceSettings,
	type WorkspaceSettingsChange,
} from '../../platform/workspace/settings'
import { CURRENT_WORKSPACE_SCHEMA_VERSION } from '../../product/workspace-schema'
import type { ChangeSetOverlap } from './change-set-overlaps'
import type { ChangeSetService, ChangeSetView } from './change-sets'
import type { ProjectGitLock } from './git-lock'
import { projectDataLayout } from './layout'
import { createProjectWriteGate } from './write-gate'

/**
 * Workspace 設定的服務（P0-15；20 §2、§5、§6，23 §2 第 1.6、4 點，22 §1.2，29 §6、§8；D46、D51、D56、D82、D83、D85、
 * D131、D166、D181）。設定的模型和驗證在 `src/platform/workspace/settings.ts`。
 *
 * **讀取某個分支或 commit 上的設定**（{@link WorkspaceSettingsService.readAt}，給 P0-12、P0-13、P0-14、P0-17）：從專案
 * clone 的 Git 物件讀（分支是最近一次 fetch 的 `refs/remotes/origin/<分支>`），不讀任何 worktree，所以讀到的是那個分支上
 * 已經 merge 的版本，不是變更集裡改到一半的內容。符號連結、超過大小上限的 manifest 一律不讀
 * （`readWorkspaceManifestInTree`）。D166 依設定分兩種：
 * - 跟著變更集判斷的（核准規則、能否核准自己的變更、merge 方向）以**目標分支**上的版本為準：
 *   `readAt(projectId, { branch: targetBranch })`；目標分支還沒有 Workspace（`absent`，初始化變更集）時用預設
 *   （`DEFAULT_APPROVAL_SETTINGS`，D131、D23）。
 * - 整個專案共用的（長期分支清單、預設目標分支、歸檔分支、個人 token 政策）以**專案預設分支**上的版本為準：
 *   {@link WorkspaceSettingsService.projectSettings}。預設分支是資料庫的「預設分支的覆寫」，沒有覆寫時是遠端 HEAD（每次
 *   fetch 重新讀取，23 §2〔推得：D166〕）。
 * - 模組和 Partition 這類整個專案共用的判斷（例如 MCP 依模組列出工具，P0-17 的 `src/server/mcp-http.ts`）也以專案預設分支為準
 *   （{@link WorkspaceSettingsService.projectSettings}）；merge 前的驗證用 merge 結果本身的設定（23 §2〔推得：D166〕）。
 *
 * 呼叫端**不能**持有專案的 git 鎖（讀取會拿共用區段；git 鎖不巢狀取得，`git-lock.ts`）。
 *
 * **快取**：專案預設分支上的設定記在記憶體裡。只有 fetch 和重新 clone 會移動 `refs/remotes/origin/*`，所以
 * {@link WorkspaceSettingsService.afterFetch} 在任何鎖外面重新讀（重新 clone 之後 `fetcher.ts` 也會呼叫 `onFetched`）；
 * {@link WorkspaceSettingsService.invalidate} 在背景重新讀、不等它（P0-13 merge 之後如果自己移動遠端追蹤分支就呼叫它，
 * 持有 git 鎖時也可以）。重新讀的期間照舊用上一次的結果；讀不到（git 失敗、clone 不見）時清掉。
 *
 * **個人 token 政策**（D85、D166，{@link WorkspaceSettingsService.personalTokenPolicy}）：讀專案預設分支上的版本，每個 token
 * 請求都會問，所以**只看快取、不讀 Git、不拿 git 鎖**（呼叫端可能已經持有 git 鎖，在請求裡讀會和排隊中的重新 clone 互相
 * 等待）。快取還沒有結果時在背景讀，這次照禁止回答。設定中和未初始化（還沒有 Workspace）時 Workspace 這一邊沒有禁止；
 * 正常的專案預設分支上 Workspace 不見、讀不到、開不了、設定不合法或 schemaVersion 不支援時一律禁止（fail closed，23 §2
 * 〔推得：D166、D181〕）。實際的政策改變時呼叫 `onPolicyChange`，伺服器讓 token 服務馬上重新檢查開著的事件串流和編輯
 * 租約。政策重新允許時，個人 token 上明確選過的權限會回來：政策只是篩掉這些權限，不改 token 選定的權限（D198）。
 *
 * **新變更集的預設目標分支**（D21、D83，{@link WorkspaceSettingsService.defaultTargetBranch}）：專案預設分支上設定的
 * `branches.defaultTarget`；還沒有 Workspace 或設定讀不到、不合法時，用 repo 的預設分支（它本來就是預設目標分支的初始值，
 * 23 §2 第 1.6 點）。這只是方便，merge 方向由 P0-14 在 merge 時檢查。
 *
 * **未初始化 → 正常**（29 §8、D181，{@link WorkspaceSettingsService.detectInitialized}）：專案預設分支上有 Workspace 就進入
 * 正常。判斷和 G0 一樣（`setup.ts` 的 `assertWorkspaceOpenable`）：manifest 讀得到、schemaVersion 是目前的版本；設定的內容
 * 不合法時照樣進入正常，由讀取設定的地方標出（23 §4 第 4 點：繞過服務的修改，fetch 之後重新驗證、標出來）。每次 fetch
 * 之後檢查（{@link WorkspaceSettingsService.afterFetch}），所以初始化變更集 merge 之後（P0-13 merge 完會 fetch，或直接呼叫
 * `detectInitialized`）和有人直接 push Workspace 都會被發現。轉換記進操作紀錄（`project.state_changed`，帶分支和 commit）。
 *
 * **寫入 Workspace 配置**（D56、D122，{@link WorkspaceSettingsService.configure}，給 P0-17 的 MCP 工具和之後 Workbench 的
 * 寫入）：一律落在變更集裡（`ChangeSetService.write`，分類 `config`），所以權限（`config.write`）、專案狀態（未初始化也開放
 * `config.write`，29 §8）、作者紀錄、寫入序號和備份都照變更集的規則。寫入前驗證整份設定，不合法就整個寫入不算。
 * 初始化（`initialize`）建立整份設定（20 §6 步驟 1–3，見 `initialWorkspaceSettings`）；之後的步驟（啟用模組、新增
 * Partition、改設定）可以在同一個變更集裡繼續寫（20 §6：步驟 1–5 合起來是第一個變更集）。
 *
 * **最後一份有效設定**（D225，23 §2；紀錄在 `src/platform/workspace/last-valid-settings.ts`）：
 * - **什麼時候記**：讀某個分支（`readAt({ branch })`、{@link WorkspaceSettingsService.rulesAt}、專案預設分支的重新讀）讀到
 *   有效設定、而且讀的就是那個分支在遠端追蹤分支上的最新 commit 時，記下這份設定和 commit。每次 fetch 之後也讀一次每條長期分支
 *   （最新 commit 不是紀錄裡那個 commit 的才讀，{@link WorkspaceSettingsService.afterFetch}）。服務自己 merge 落地之後，merge 時
 *   驗證過的結果（merge commit M 上的設定）也算讀到（{@link WorkspaceSettingsService.recordLanded}，23 §2〔推得：D225〕）。變更集的
 *   內容、還沒落地的 merge 結果、指定 commit 的讀取一律不記。
 * - **「最後」是最新讀到的那一份，不是最嚴格的那一份**：同一個分支的讀取和寫入紀錄依序執行（`branchQueue`，以專案和分支為單位；
 *   不同分支的紀錄互不影響，不必排在一起），讀的時候也確認就是那個分支目前的最新 commit，所以紀錄的順序跟著遠端追蹤分支移動的
 *   順序，較早開始的讀取不會蓋掉較新的紀錄。直接 push 一份**合法但比較寬鬆**的設定不在 D225 的範圍（那是直接 push 的問題），它會被
 *   當成新的最後一份有效設定；D225 只處理讀不到或不合法的設定：這時一律用紀錄裡的那一份，不會退回預設值、`absent` 的初始化規則或
 *   壞掉的內容本身，所以壞掉的設定不能讓規則比最後一份有效設定寬鬆。
 * - **什麼時候用**：分支上的設定不合法（`invalid`，包括 manifest 沒有 schemaVersion 或 schemaVersion 不是整數，23 §2〔推得：D62、
 *   D225〕）、開不了（`unopenable`，包括 manifest 不是 JSON object），或曾經有有效設定的分支上 Workspace 不見了（`absent`，23 §2
 *   〔推得：D225〕）時，核准規則、合併前的限制、merge 方向（{@link WorkspaceSettingsService.rulesAt}）和長期分支清單
 *   （{@link WorkspaceSettingsService.longLivedBranches}）改用紀錄裡的那一份，回傳 `state: 'valid'` 加上 `fallback`（分支上目前的
 *   版本和記下的時間）。從來沒有讀到有效設定的分支沒有紀錄，照舊擋下；「正常」專案的預設分支上 Workspace 不見、又沒有紀錄時也擋下
 *   （`invalid`、`workspace.missing_blocked`），不走初始化（23 §2〔推得：D181、D225〕；看專案狀態，不從「沒有 Workspace」推斷）。schemaVersion
 *   是別的整數（`unsupported`，D62：先升級）和分支不存在（`missing_ref`）照舊。個人 token 政策、預設目標分支、MCP 依模組列出工具照舊
 *   只看分支上目前的版本（政策照禁止處理）。
 * - **檢視**：{@link WorkspaceSettingsService.view} 帶 `lastValid`（commit、時間、設定）和提醒 `workspace.last_valid_settings`；
 *   核准的計算帶 `rules.lastValid` 和提醒 `approval.rules_from_last_valid`。
 * - **清理**：刪除專案時刪掉（`deleteProjectLastValidSettingsRows`）。fetch 時看到遠端已經沒有的分支，它的紀錄也刪掉，所以之後重新
 *   建立的同名分支從頭開始；不過兩次 fetch 之間刪掉又重新建立的分支，服務分不出它和強制 push 的差別，會沿用原本的紀錄（和強制
 *   push 一樣）。分支不存在時本來就不用紀錄。
 */

/** 可以改用最後一份有效設定的讀取結果（D225：讀不到或不合法）。 */
export type LastValidFallbackState = 'invalid' | 'unopenable' | 'absent'

/** 改用最後一份有效設定時，分支上目前的版本（D225）。 */
export type LastValidFallback = Readonly<{
	/** 分支上目前讀到、不能用的版本。 */
	current: Readonly<{ state: LastValidFallbackState; commit: string; diagnostics: readonly Diagnostic[] }>
	/** 服務第一次讀到這份有效設定的時間（Unix 毫秒）。 */
	recordedAt: number
}>

export type WorkspaceSettingsRead =
	/** 分支（最近一次 fetch 時）或 commit 不存在。 */
	| Readonly<{ state: 'missing_ref'; branch?: string; commit?: string }>
	/** 這個 commit 上沒有 Workspace（例如未初始化的專案）。 */
	| Readonly<{ state: 'absent'; branch?: string; commit: string }>
	/** manifest 不能當成 Workspace 讀：符號連結、子模組、超過大小上限、不是 JSON 物件。 */
	| Readonly<{ state: 'unopenable'; branch?: string; commit: string; diagnostics: readonly Diagnostic[] }>
	/** schemaVersion 不是這個版本讀寫的版本（D62）。 */
	| Readonly<{ state: 'unsupported'; branch?: string; commit: string; schemaVersion: unknown; diagnostics: readonly Diagnostic[] }>
	/** schemaVersion 是目前的版本，但設定不合法。 */
	| Readonly<{ state: 'invalid'; branch?: string; commit: string; diagnostics: readonly Diagnostic[] }>
	/**
	 * 設定合法。`fallback` 只出現在 {@link WorkspaceSettingsService.rulesAt}：分支上目前的版本不能用，這是服務記下的最後一份有效
	 * 設定（D225），`commit` 是讀到它的 commit。
	 */
	| Readonly<{ state: 'valid'; branch?: string; commit: string; settings: WorkspaceSettings; fallback?: LastValidFallback }>

export type WorkspaceSettingsAt = Readonly<{ branch: string }> | Readonly<{ commit: string }>

/** 在變更集的 worktree 讀到的設定（`revision` 是儲存引擎的 revision，寫入時可以當 `expectedRevision`）。 */
export type ChangeSetWorkspaceSettings =
	| Readonly<{ state: 'absent' }>
	| Readonly<{ state: 'unsupported'; revision: string; schemaVersion: unknown; diagnostics: readonly Diagnostic[] }>
	| Readonly<{ state: 'invalid'; revision: string; diagnostics: readonly Diagnostic[] }>
	| Readonly<{ state: 'valid'; revision: string; settings: WorkspaceSettings }>

export type ConfigureOutcome = Readonly<{
	/** false：設定沒有改變（例如啟用已經啟用的模組），沒有產生寫入。 */
	written: boolean
	changeSet: ChangeSetView
	/** 提早提示（23 §4 第 3 點）：同一個目標分支上其他開啟中的變更集也改到的檔案，只是提示。 */
	overlaps: readonly ChangeSetOverlap[]
	settings: WorkspaceSettings
	revision: string
	/** `add_partition` 和 `initialize` 建立的 Partition 的 ID（工具配發，D134）。 */
	partitionId?: string
	/** `replace` 修好沒有任何 Partition 可以沿用的設定時，替換內容裡的 key 對應到工具配發的 ID。 */
	assignedPartitionIds?: Readonly<Record<string, string>>
}>

/** 給 HTTP 的檢視：專案目前的階段，加上讀到的設定。 */
export type WorkspaceSettingsView = Readonly<{
	phase: string
	branch: string | null
	read: WorkspaceSettingsRead
	/**
	 * 不擋下的提醒：設定合法時是 P0-14 的 `workspaceSettingsWarnings`；設定不能用、改用最後一份有效設定時是
	 * `workspace.last_valid_settings`（D225）。
	 */
	warnings: readonly Diagnostic[]
	/** 分支上的設定不能用時，規則改用的最後一份有效設定（D225）：讀到它的 commit、第一次讀到的時間（ISO 8601）和設定。 */
	lastValid?: Readonly<{ commit: string; recordedAt: string; settings: WorkspaceSettings }>
}>

export type WorkspaceSettingsServiceOptions = Readonly<{
	projects: () => Promise<ProjectService>
	repositories: () => Promise<ProjectRepositoryStore>
	/** 變更集服務（寫入 Workspace 配置）；變更集服務也反過來向這裡讀預設目標分支，所以用函式延後取得。 */
	changeSets: () => ChangeSetService
	/** 每個分支最後一份有效設定的紀錄（D225）。 */
	lastValidSettings: () => Promise<LastValidSettingsStore>
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	gitLock: ProjectGitLock
	git?: GitSessionOptions
	/** 實際生效的個人 token 政策改變時（伺服器通知 token 服務，重新檢查開著的事件串流和編輯租約）。 */
	onPolicyChange?: (projectId: string) => void
	/** 測試用：重新讀完、寫進快取之前（讓較早開始的一次比較晚結束）。 */
	afterRefreshRead?: (projectId: string, read: WorkspaceSettingsRead) => Promise<void>
	/** 測試用：要把專案標成正常、寫入之前（讓 P0-13 的 merge 這類並行的轉換先發生）。 */
	beforeMarkInitialized?: (projectId: string) => Promise<void>
}>

export type WorkspaceSettingsService = Readonly<{
	readAt(projectId: string, at: WorkspaceSettingsAt): Promise<WorkspaceSettingsRead>
	/**
	 * 判斷規則用的設定（D166、D225）：`branch` 上的設定（給了 `commit` 時讀那個 commit，例如同步之後的 base），不能用時改用這個分支
	 * 最後一份有效設定（`fallback`）。核准規則、合併前的限制和 merge 方向都用它。呼叫端**不能**持有 git 鎖。
	 */
	rulesAt(projectId: string, branch: string, options?: Readonly<{ commit?: string }>): Promise<WorkspaceSettingsRead>
	projectSettings(projectId: string): Promise<WorkspaceSettingsRead>
	personalTokenPolicy(projectId: string, options?: Readonly<{ wait?: boolean }>): Promise<PersonalTokenPolicy>
	/** 同 {@link personalTokenPolicy}，另外說明是照設定（`readable`），還是讀不到設定而照禁止處理（23 §2：Workbench 標出來）。 */
	personalTokenPolicyDetail(projectId: string, options?: Readonly<{ wait?: boolean }>): Promise<PersonalTokenPolicyDetail>
	defaultTargetBranch(projectId: string): Promise<string | undefined>
	/**
	 * 長期分支的樣式（D83、D189）：專案預設分支上設定的 `branches.longLived`（D166）。設定讀不到或不合法時用專案預設分支最後一份
	 * 有效設定裡的清單（D225）；還沒有 Workspace、或從來沒有讀到有效設定時只有專案預設分支算長期分支：修正設定的變更集以預設分支
	 * 為目標，照樣開得了、merge 得了。呼叫端**不能**持有 git 鎖。
	 */
	longLivedBranches(projectId: string): Promise<readonly string[]>
	detectInitialized(projectId: string): Promise<boolean>
	afterFetch(projectId: string): Promise<void>
	invalidate(projectId: string): void
	/**
	 * 服務自己 merge 落地之後（P0-13、P0-14，包括崩潰之後照遠端確定已 merge）：merge commit `commit` 上驗證過的設定算讀到
	 * （23 §2〔推得：D225〕）。目標分支的最新 commit 是 `commit` 或它的後代時，把 `commit` 上的設定記成最後一份有效設定，不必等
	 * 讀到最新 commit：之後被直接 push 壞掉的 commit 蓋過去也一樣（紀錄已經是 `commit` 之後的有效 commit 時不動）；接著照常讀一次
	 * 最新 commit，有效就再蓋過去。失敗只記 log。呼叫端**不能**持有 git 鎖。
	 */
	recordLanded(projectId: string, branch: string, commit: string): Promise<void>
	view(idOrSlug: string, actor: ProjectActor, options?: Readonly<{ branch?: unknown }>): Promise<WorkspaceSettingsView>
	readInChangeSet(idOrSlug: string, changeSetId: string, actor: ProjectActor): Promise<ChangeSetWorkspaceSettings>
	/**
	 * 變更集記下的某個點上的設定，Workbench 顯示要核准的內容用（D182）：`base` 是它記下的 `baseCommit`（比較的基準，目標分支之後的新
	 * 修改不會被看成這個變更集改回去）；`source` 是合併變更集固定的來源 commit（看得到 merge 會不會捨棄來源的修改，D127、D180）。
	 * 權限和讀變更集相同，先檢查權限再看 `at`；只讀這個變更集記下的 commit，不接受任意的 commit。其他值、或一般的變更集要
	 * `source` 時是 `workspace.invalid_at`（已經關閉的變更集也一樣）。
	 */
	readAtChangeSetPoint(idOrSlug: string, changeSetId: string, at: unknown, actor: ProjectActor): Promise<WorkspaceSettingsRead>
	configure(idOrSlug: string, changeSetId: string, change: WorkspaceSettingsChange, actor: ProjectActor, options?: Readonly<{ expectedRevision?: unknown }>): Promise<ConfigureOutcome>
}>

function effectiveDefaultBranch(record: RepositoryRecord | undefined): string | null {
	return record ? record.defaultBranchOverride ?? record.defaultBranch : null
}

function unreadable(message: string): WorkspaceSettingsError {
	return new WorkspaceSettingsError('workspace.settings_unreadable', message)
}

/**
 * 從 Git 物件讀到的 manifest 分類成設定的讀取結果。schemaVersion 是別的整數時是 `unsupported`（D62：先升級）；沒有 schemaVersion
 * 或 schemaVersion 不是整數時是格式錯誤的 manifest，算 `invalid`（23 §2〔推得：D62、D225〕），可以改用最後一份有效設定，也可以用
 * 變更集整份換掉。
 */
export function classifyManifest(read: WorkspaceManifestInTree, commit: string, branch?: string): WorkspaceSettingsRead {
	const at = branch === undefined ? { commit } : { branch, commit }
	if (read.state === 'absent') return { state: 'absent', ...at }
	if (read.state === 'invalid') {
		// manifest 或 Workspace 資料夾是符號連結或子模組：變更集寫不了它（只寫一般的檔案），只能直接在分支上換掉（`workspace.unopenable_path`）。
		const path = /\(a symbolic link or a submodule\)$/u.test(read.reason)
		return { state: 'unopenable', ...at, diagnostics: [{ code: path ? 'workspace.unopenable_path' : 'workspace.unopenable', path: '/', message: `The Workspace manifest cannot be read: ${read.reason}.${path ? ' A change set cannot replace it; fix it on the branch directly.' : ''}` }] }
	}
	const schemaVersion = read.manifest.schemaVersion
	if (Number.isInteger(schemaVersion) && schemaVersion !== CURRENT_WORKSPACE_SCHEMA_VERSION)
		return { state: 'unsupported', ...at, schemaVersion, diagnostics: [{ code: 'workspace.schema_unsupported', path: '/schemaVersion', message: `The Workspace is at schemaVersion ${JSON.stringify(schemaVersion)}; this specdesk reads only schemaVersion ${CURRENT_WORKSPACE_SCHEMA_VERSION} (D62).` }] }
	const validation = validateWorkspaceSettings(read.manifest)
	return validation.ok ? { state: 'valid', ...at, settings: validation.settings } : { state: 'invalid', ...at, diagnostics: validation.diagnostics }
}

/**
 * schemaVersion 是目前的版本（設定合法，或不合法但 schemaVersion 本身沒問題）。G0 和「未初始化 → 正常」只認這種 Workspace
 * （`setup.ts` 的 `assertWorkspaceOpenable`）：schemaVersion 格式錯誤的 manifest 雖然算 `invalid`，專案也不會因此轉成正常。
 */
export function hasCurrentSchemaVersion(read: WorkspaceSettingsRead): read is Extract<WorkspaceSettingsRead, { state: 'valid' | 'invalid' }> {
	return read.state === 'valid' || (read.state === 'invalid' && !read.diagnostics.some(item => item.path === '/schemaVersion'))
}

/** 讀取結果是「讀不到或不合法」，可以改用最後一份有效設定（D225）。 */
function fallbackState(read: WorkspaceSettingsRead): read is Extract<WorkspaceSettingsRead, { state: LastValidFallbackState }> {
	return read.state === 'invalid' || read.state === 'unopenable' || read.state === 'absent'
}

/** 改用最後一份有效設定時，分支上目前的版本（Workspace 不見時補一個 `workspace.missing`）。 */
function currentOf(read: Extract<WorkspaceSettingsRead, { state: LastValidFallbackState }>, branch: string): LastValidFallback['current'] {
	const diagnostics = read.state === 'absent'
		? [{ code: 'workspace.missing', path: '/', message: `${branch} had valid Workspace settings before, but has no Workspace any more; restore it through a change set.` }]
		: read.diagnostics
	return { state: read.state, commit: read.commit, diagnostics }
}

/**
 * 「正常」專案的預設分支上 Workspace 不見、又沒有最後一份有效設定（23 §2〔推得：D181、D225〕）：擋下，變更集修不了（沒有規則可以
 * 核准它），只能直接在分支上還原。
 */
function missingBlocked(branch: string): Diagnostic {
	return { code: 'workspace.missing_blocked', path: '/', message: `The project is ready, but its default branch ${branch} has no Workspace and the service has no last valid settings for it, so approvals and merges into it stay blocked instead of going back to initialization (23 §2); restore the Workspace on the branch directly.` }
}

/** 提醒：規則改用最後一份有效設定（D225）。 */
function lastValidDiagnostic(branch: string, current: LastValidFallback['current'], commit: string, recordedAt: number): Diagnostic {
	// 符號連結或子模組：變更集換不掉，只能直接在分支上修正（`workspace.last_valid_settings_direct`）。
	const direct = current.diagnostics.some(item => item.code === 'workspace.unopenable_path')
	const fix = direct ? 'A change set cannot replace a symbolic link or submodule, so fix it on the branch directly.' : 'Fix them through a change set.'
	return { code: direct ? 'workspace.last_valid_settings_direct' : 'workspace.last_valid_settings', path: '/', message: `The Workspace settings on ${branch} cannot be used (${current.state} at ${current.commit}), so approval rules, merge restrictions, long-lived branches and merge directions use the last valid settings the service read there, from commit ${commit} (${new Date(recordedAt).toISOString()}; D225). ${fix}` }
}

export function createWorkspaceSettingsService(options: WorkspaceSettingsServiceOptions): WorkspaceSettingsService {
	/** 專案預設分支上最近一次讀到的設定（{@link projectSettings}）：專案 → 分支和結果。讀不到時清掉。 */
	const cache = new Map<string, Readonly<{ branch: string; settled: WorkspaceSettingsRead }>>()
	/**
	 * 最新一次重新讀（{@link refresh}）：開始時同步登記，所以 `invalidate` 之後的 {@link projectSettings} 一定等到新的結果。
	 * 同時有好幾次時只有最新的那一次寫進快取（較早開始的可能讀到移動之前的 ref）。
	 */
	const latest = new Map<string, Readonly<{ generation: number; promise: Promise<WorkspaceSettingsRead> }>>()
	let generation = 0
	/** 上一次通知過的實際政策（{@link notePolicy}）。 */
	const lastPolicy = new Map<string, PersonalTokenPolicy>()
	/** 已經警告過的「預設分支上的 Workspace 開不了」（專案和 commit），同一個 commit 不重複警告。 */
	const warned = new Set<string>()
	/**
	 * 同一個分支的讀取和最後一份有效設定的寫入依序執行（D225），以「專案＋分支」為單位：讀取在這裡面確認讀的是分支目前的最新 commit，
	 * 寫入也在這裡面，所以紀錄的順序跟著遠端追蹤分支移動的順序（「最後」是最新讀到的那一份）。紀錄一個分支一列，不同分支互不影響，
	 * 不必排在一起。只當互斥鎖用（`exclusive`）；取得之後才拿 git 鎖，一次只持有一個分支的。
	 */
	const branchQueue = createProjectWriteGate()
	const branchKey = (projectId: string, branch: string) => `${projectId}\u0000${branch}`

	async function gitOptions(): Promise<GitSessionOptions> {
		return { ...options.git, temporaryDirectory: options.git?.temporaryDirectory ?? await gitTemporaryDirectory(options.dataDirectory) }
	}

	/** 讀之前的檢查：專案已經接上 repo、clone 還在。 */
	async function readable(projectId: string): Promise<Readonly<{ record: RepositoryRecord; clone: string }>> {
		const record = await (await options.repositories()).repository(projectId)
		if (!record) throw unreadable('The project is not set up yet: its repository is not connected (G0).')
		const clone = projectDataLayout(options.dataDirectory, projectId).clone
		if (!existsSync(join(clone, '.git'))) throw unreadable('The project\'s clone is missing; it is cloned again at the next fetch (23 §6).')
		return { record, clone }
	}

	function branchOf(raw: unknown): string | undefined {
		try { return normalizeBranchName(raw) ?? undefined }
		catch (error) {
			if (!(error instanceof RepositoryError)) throw error
			return undefined
		}
	}

	/** 遠端追蹤分支的最新 commit（`refs/remotes/origin/HEAD` 這種 symbolic ref 不是分支）。 */
	async function tipOf(session: Parameters<typeof resolveCommit>[0], clone: string, branch: string): Promise<string | undefined> {
		const ref = `refs/remotes/origin/${branch}`
		return await isSymbolicRef(session, clone, ref) ? undefined : resolveCommit(session, clone, ref)
	}

	/**
	 * 讀 `branch` 上的設定（給了 `pinned` 時讀那個 commit），有效、而且讀的就是分支目前的最新 commit 時記成最後一份有效設定（D225）。
	 * 在 {@link branchQueue} 裡執行；寫入紀錄失敗時丟出錯誤（呼叫端 fail closed），不留下比較舊的紀錄當成「最後」。
	 */
	async function readBranch(projectId: string, branch: string, pinned?: string): Promise<WorkspaceSettingsRead> {
		const { record, clone } = await readable(projectId)
		if (pinned !== undefined && !isCommitId(pinned)) return { state: 'missing_ref', commit: String(pinned) }
		return branchQueue.exclusive(branchKey(projectId, branch), async () => {
			const { read, tip } = await options.gitLock.shared(projectId, async () => withGitSession({ kind: 'none' }, async (session) => {
				const tip = await tipOf(session, clone, branch)
				const commit = pinned === undefined ? tip : await resolveCommit(session, clone, pinned)
				if (commit === undefined) return { read: pinned === undefined ? { state: 'missing_ref' as const, branch } : { state: 'missing_ref' as const, commit: pinned }, tip }
				const manifest = await readWorkspaceManifestInTree(session, { gitArgs: [], cwd: clone, revision: commit, workspacePath: record.workspacePath })
				return { read: classifyManifest(manifest, commit, branch), tip }
			}, await gitOptions()))
			if (read.state === 'valid' && tip !== undefined && read.commit === tip) await (await options.lastValidSettings()).record(projectId, branch, tip, read.settings)
			return read
		})
	}

	async function readAt(projectId: string, at: WorkspaceSettingsAt): Promise<WorkspaceSettingsRead> {
		if ('branch' in at) {
			const branch = branchOf(at.branch)
			if (branch === undefined) {
				await readable(projectId)
				return { state: 'missing_ref', ...(typeof at.branch === 'string' ? { branch: at.branch } : {}) }
			}
			return readBranch(projectId, branch)
		}
		const { record, clone } = await readable(projectId)
		if (!isCommitId(at.commit)) return { state: 'missing_ref', commit: String(at.commit) }
		return options.gitLock.shared(projectId, async () => withGitSession({ kind: 'none' }, async (session) => {
			const commit = await resolveCommit(session, clone, at.commit)
			if (commit === undefined) return { state: 'missing_ref' as const, commit: at.commit }
			const manifest = await readWorkspaceManifestInTree(session, { gitArgs: [], cwd: clone, revision: commit, workspacePath: record.workspacePath })
			return classifyManifest(manifest, commit)
		}, await gitOptions()))
	}

	/**
	 * 這個分支最後一份有效設定（D225）。存進去的設定重新驗證一次（之後的版本可能改了驗證規則），不合法或 schemaVersion 不是目前的
	 * 版本時當成沒有紀錄（fail closed）。
	 */
	async function lastValidOf(projectId: string, branch: string): Promise<Readonly<{ commit: string; recordedAt: number; settings: WorkspaceSettings }> | undefined> {
		const stored = await (await options.lastValidSettings()).get(projectId, branch)
		if (!stored) return undefined
		const validation = validateWorkspaceSettings(stored.settings)
		if (!validation.ok || validation.settings.schemaVersion !== CURRENT_WORKSPACE_SCHEMA_VERSION) {
			log.warn(`specdesk: the last valid Workspace settings recorded for ${branch} of project ${projectId} no longer pass validation; they are not used (D225).`)
			return undefined
		}
		return { commit: stored.commit, recordedAt: stored.recordedAt, settings: validation.settings }
	}

	/**
	 * 分支上的設定讀不到或不合法時改用最後一份有效設定（D225）。這裡只會換成**紀錄裡**的那一份：沒有紀錄時原樣回傳（呼叫端照舊擋下），
	 * 不會退回預設值或壞掉的內容，所以壞掉的設定不能讓規則比最後一份有效設定寬鬆。
	 */
	async function withLastValid(projectId: string, branch: string, read: WorkspaceSettingsRead): Promise<WorkspaceSettingsRead> {
		if (!fallbackState(read)) return read
		const last = await lastValidOf(projectId, branch)
		if (!last) return read
		return { state: 'valid', branch, commit: last.commit, settings: last.settings, fallback: { current: currentOf(read, branch), recordedAt: last.recordedAt } }
	}

	async function rulesAt(projectId: string, branch: string, rulesOptions: Readonly<{ commit?: string }> = {}): Promise<WorkspaceSettingsRead> {
		const name = branchOf(branch)
		if (name === undefined) return { state: 'missing_ref', branch }
		const read = await withLastValid(projectId, name, await readBranch(projectId, name, rulesOptions.commit))
		if (read.state !== 'absent') return read
		// 「正常」專案的預設分支上 Workspace 不見、又沒有最後一份有效設定：擋下，不走初始化（23 §2〔推得：D181、D225〕）。看專案狀態
		// （29 §8），不從「沒有 Workspace」推斷是不是初始化變更集；只有未初始化的專案走初始化（預設的核准規則、只能以預設分支為目標）。
		if (name !== effectiveDefaultBranch(await (await options.repositories()).repository(projectId))) return read
		const state = await (await options.projects()).projectState(projectId)
		if (state?.phase === 'uninitialized') return read
		return { state: 'invalid', branch: name, commit: read.commit, diagnostics: [missingBlocked(name)] }
	}

	async function recordLanded(projectId: string, branch: string, commit: string): Promise<void> {
		const name = branchOf(branch)
		if (name === undefined || !isCommitId(commit)) return
		try {
			const { record, clone } = await readable(projectId)
			const store = await options.lastValidSettings()
			await branchQueue.exclusive(branchKey(projectId, name), async () => {
				const existing = await store.get(projectId, name)
				const found = await options.gitLock.shared(projectId, async () => withGitSession({ kind: 'none' }, async (session) => {
					const tip = await tipOf(session, clone, name)
					// 分支不見了，或已經被強制推到別的歷史（不含這個 merge）：不記。
					if (tip === undefined || (tip !== commit && !await isAncestor(session, clone, commit, tip))) return undefined
					// 紀錄已經是這個 merge 之後的有效 commit（較新的讀取先寫了）：不蓋回去。
					const superseded = existing !== undefined && existing.commit !== commit && await isAncestor(session, clone, commit, existing.commit)
					const read = async (at: string) => classifyManifest(await readWorkspaceManifestInTree(session, { gitArgs: [], cwd: clone, revision: at, workspacePath: record.workspacePath }), at, name)
					return { tip, superseded, landed: await read(commit), latest: tip === commit ? undefined : await read(tip) }
				}, await gitOptions()))
				if (!found) return
				if (found.landed.state === 'valid' && !found.superseded) await store.record(projectId, name, commit, found.landed.settings)
				// 之後照常讀一次最新 commit：有效就再蓋過去（較晚的讀取優先）。
				if (found.latest?.state === 'valid') await store.record(projectId, name, found.tip, found.latest.settings)
			})
		}
		catch (error) {
			log.warn(`specdesk: could not record the merged Workspace settings on ${name} of project ${projectId}; the next fetch reads the branch again: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	/**
	 * fetch 之後（D225）：遠端已經沒有的分支，紀錄刪掉（在那個分支的鎖裡再確認一次不在了才刪）；最新 commit 不是紀錄裡那個 commit
	 * 的長期分支各讀一次（{@link readBranch}，有效就記下）。比的是資料庫裡的紀錄，不是記憶體裡讀過的 commit：分支被強制推回之前的
	 * commit 時也會重新讀，不會留著比較新的紀錄。
	 */
	async function sweep(projectId: string): Promise<void> {
		const longLived = await longLivedBranches(projectId)
		const { clone } = await readable(projectId)
		const store = await options.lastValidSettings()
		const branchTip = async (branch: string) => options.gitLock.shared(projectId, async () => withGitSession({ kind: 'none' }, session => tipOf(session, clone, branch), await gitOptions()))
		const tips = await options.gitLock.shared(projectId, async () => withGitSession({ kind: 'none' }, async (session) => {
			const found = new Map<string, string>()
			for (const ref of await listRefs(session, clone, 'refs/remotes/origin/')) {
				// `refs/remotes/origin/HEAD` 是 symbolic ref，不是分支。
				const branch = ref.ref.slice('refs/remotes/origin/'.length)
				if (branch !== 'HEAD') found.set(branch, ref.commit)
			}
			return found
		}, await gitOptions()))
		const recorded = await store.branches(projectId)
		for (const row of recorded) {
			if (tips.has(row.branch)) continue
			await branchQueue.exclusive(branchKey(projectId, row.branch), async () => {
				if (await branchTip(row.branch) === undefined) await store.forget(projectId, row.branch)
			})
		}
		const known = new Map(recorded.map(row => [row.branch, row.commit]))
		for (const [branch, commit] of tips) {
			if (matchesAnyBranchPattern(longLived, branch) && known.get(branch) !== commit) await readBranch(projectId, branch)
		}
	}

	/** 重新讀專案預設分支上的設定，更新快取。讀完之後看個人 token 政策有沒有改變。 */
	function refresh(projectId: string): Promise<WorkspaceSettingsRead> {
		const mine = ++generation
		const isLatest = () => latest.get(projectId)?.generation === mine
		const promise = (async (): Promise<WorkspaceSettingsRead> => {
			try {
				const branch = effectiveDefaultBranch(await (await options.repositories()).repository(projectId))
				if (branch === null) {
					if (isLatest()) cache.delete(projectId)
					return { state: 'missing_ref' }
				}
				const read = await readAt(projectId, { branch })
				await options.afterRefreshRead?.(projectId, read)
				if (isLatest()) cache.set(projectId, { branch, settled: read })
				return read
			}
			catch (error) {
				// 讀不到時不留舊的結果：之後的請求當成不知道（禁止），下一次 fetch 或請求再讀。
				if (isLatest()) cache.delete(projectId)
				throw error
			}
			finally {
				if (isLatest()) latest.delete(projectId)
				await notePolicy(projectId)
			}
		})()
		latest.set(projectId, { generation: mine, promise })
		return promise
	}

	async function projectSettings(projectId: string): Promise<WorkspaceSettingsRead> {
		// 正在重新讀（例如 `invalidate` 之後）：等新的結果。請求路徑的政策照舊用上一次的結果（`currentPolicy`）。
		const inflight = latest.get(projectId)
		if (inflight) return inflight.promise
		const branch = effectiveDefaultBranch(await (await options.repositories()).repository(projectId))
		if (branch === null) return { state: 'missing_ref' }
		const entry = cache.get(projectId)
		if (entry?.branch === branch) return entry.settled
		return refresh(projectId)
	}

	/**
	 * 遠端追蹤分支可能移動了（P0-13 merge 之後這類情況）：在背景重新讀，讀完之前照舊用上一次的結果。不等它讀完，所以持有
	 * 專案 git 鎖的呼叫端也可以呼叫。
	 */
	function invalidate(projectId: string): void {
		refresh(projectId).catch((error: unknown) => log.warn(`specdesk: could not re-read the Workspace settings of project ${projectId}: ${error instanceof Error ? error.message : String(error)}`))
	}

	/**
	 * 個人 token 政策，從專案階段和快取的讀取結果算出來（不讀 Git，見 {@link personalTokenPolicy}）：
	 * - 設定中：還沒有 clone，也就沒有 Workspace 設定，Workspace 這一邊沒有禁止；
	 * - 還沒讀到（`undefined`）：禁止；
	 * - 沒有 Workspace：未初始化時沒有禁止；正常的專案預設分支上 Workspace 不見了，當成設定無效、禁止（23 §2〔推得：D166、D181〕）；
	 * - 設定合法：照設定；其他（不合法、開不了、schemaVersion 不支援、分支不見）一律禁止。
	 */
	function policyOf(phase: string, read: WorkspaceSettingsRead | undefined): PersonalTokenPolicyDetail {
		if (phase === 'setup') return { policy: 'allow', readable: true }
		if (!read) return { policy: 'deny', readable: false }
		if (read.state === 'absent') return phase === 'uninitialized' ? { policy: 'allow', readable: true } : { policy: 'deny', readable: false }
		if (read.state === 'valid') return { policy: read.settings.personalTokenElevatedPermissions, readable: true }
		return { policy: 'deny', readable: false }
	}

	async function currentPolicy(projectId: string): Promise<PersonalTokenPolicyDetail & Readonly<{ known: boolean }>> {
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted) return { policy: 'deny', readable: true, known: true }
		if (state.phase === 'setup') return { policy: 'allow', readable: true, known: true }
		const branch = effectiveDefaultBranch(await (await options.repositories()).repository(projectId))
		const entry = cache.get(projectId)
		const read = branch !== null && entry?.branch === branch ? entry.settled : undefined
		return { ...policyOf(state.phase, read), known: read !== undefined }
	}

	/** 實際生效的政策改變時通知（token 服務重新檢查開著的事件串流和編輯租約）。還沒讀到時算成禁止。 */
	async function notePolicy(projectId: string): Promise<void> {
		try {
			const { policy } = await currentPolicy(projectId)
			const previous = lastPolicy.get(projectId) ?? 'deny'
			lastPolicy.set(projectId, policy)
			if (previous !== policy) options.onPolicyChange?.(projectId)
		}
		catch (error) {
			log.warn(`specdesk: could not check the Workspace personal token policy of project ${projectId}: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	/**
	 * 個人 token 政策（每個 token 請求都會問）：只看資料庫和快取，**不讀 Git、不拿專案的 git 鎖**。呼叫端可能已經持有 git 鎖
	 * （例如變更集補齊時重新檢查寫入者的 token）；在請求裡讀 Git 的話，排在中間的重新 clone 會讓兩邊互相等待。快取還沒有結果
	 * 時在背景讀，這一次照禁止回答（fail closed）。`wait: true`（建立和調整 token，呼叫端不持有任何鎖）時等讀完再回答。
	 */
	async function personalTokenPolicyDetail(projectId: string, policyOptions: Readonly<{ wait?: boolean }> = {}): Promise<PersonalTokenPolicyDetail> {
		const first = await currentPolicy(projectId)
		if (first.known) return { policy: first.policy, readable: first.readable }
		if (!policyOptions.wait) {
			invalidate(projectId)
			return { policy: first.policy, readable: first.readable }
		}
		try { await projectSettings(projectId) }
		catch (error) {
			log.warn(`specdesk: could not read the Workspace settings of project ${projectId}; personal tokens lose the permissions an Agent token cannot have until they can be read: ${error instanceof Error ? error.message : String(error)}`)
			return { policy: 'deny', readable: false }
		}
		const current = await currentPolicy(projectId)
		return { policy: current.policy, readable: current.readable }
	}

	async function personalTokenPolicy(projectId: string, policyOptions: Readonly<{ wait?: boolean }> = {}): Promise<PersonalTokenPolicy> {
		return (await personalTokenPolicyDetail(projectId, policyOptions)).policy
	}

	async function defaultTargetBranch(projectId: string): Promise<string | undefined> {
		const fallback = effectiveDefaultBranch(await (await options.repositories()).repository(projectId)) ?? undefined
		try {
			const read = await projectSettings(projectId)
			return read.state === 'valid' ? read.settings.branches.defaultTarget : fallback
		}
		catch (error) {
			log.warn(`specdesk: could not read the default target branch of project ${projectId}; using the repository's default branch: ${error instanceof Error ? error.message : String(error)}`)
			return fallback
		}
	}

	async function longLivedBranches(projectId: string): Promise<readonly string[]> {
		const defaultBranch = effectiveDefaultBranch(await (await options.repositories()).repository(projectId))
		let read: WorkspaceSettingsRead | undefined
		try {
			read = await projectSettings(projectId)
			if (read.state === 'valid') return read.settings.branches.longLived
		}
		catch (error) {
			log.warn(`specdesk: could not read the long-lived branches of project ${projectId}; using the last valid settings of its default branch if there are any: ${error instanceof Error ? error.message : String(error)}`)
		}
		// 讀不到或不合法：用專案預設分支最後一份有效設定裡的清單（D225）；從來沒有讀到有效設定時只有預設分支（23 §5.1）。
		if (defaultBranch !== null && (read === undefined || fallbackState(read))) {
			try {
				const last = await lastValidOf(projectId, defaultBranch)
				if (last) return last.settings.branches.longLived
			}
			catch (error) {
				log.warn(`specdesk: could not read the last valid Workspace settings of project ${projectId}; only the default branch counts as a long-lived branch: ${error instanceof Error ? error.message : String(error)}`)
			}
		}
		return defaultBranch === null ? [] : [defaultBranch]
	}

	/** 專案預設分支上出現 Workspace 時轉成正常。一律重新讀（不用快取），遠端追蹤分支被移動過也看得到。 */
	async function detectInitialized(projectId: string): Promise<boolean> {
		const projects = await options.projects()
		const state = await projects.projectState(projectId)
		if (!state || state.deleted || state.phase !== 'uninitialized') return false
		const read = await refresh(projectId)
		if (read.state === 'unopenable' || read.state === 'unsupported') {
			const key = `${projectId}:${read.commit}`
			if (!warned.has(key)) {
				warned.add(key)
				log.warn(`specdesk: the default branch of project ${projectId} has a Workspace this specdesk cannot open (${read.diagnostics.map(item => item.message).join(' ')}); the project stays uninitialized.`)
			}
		}
		// 和 G0 一樣：manifest 讀得到、schemaVersion 是目前的版本才算有 Workspace（設定不合法也算）。
		if (!hasCurrentSchemaVersion(read)) return false
		await options.beforeMarkInitialized?.(projectId)
		try {
			await projects.markInitialized(projectId, { kind: 'system' }, { branch: read.branch ?? null, commit: read.commit })
			return true
		}
		catch (error) {
			// 同時有另一次檢查（或 P0-13 的 merge）先轉換了。
			if (error instanceof ProjectError && error.code === 'project.invalid_transition') return false
			throw error
		}
		finally {
			// 階段改變也可能改變政策（沒有 Workspace 時）。
			await notePolicy(projectId)
		}
	}

	/**
	 * 每次 fetch 之後：重新讀專案預設分支上的設定（在任何鎖外面），未初始化的專案再看要不要轉成正常；再整理每個分支最後一份有效設定
	 * （{@link sweep}，失敗只記 log）。
	 */
	async function afterFetch(projectId: string): Promise<void> {
		const state = await (await options.projects()).projectState(projectId)
		try {
			if (state?.phase === 'uninitialized') await detectInitialized(projectId)
			else await refresh(projectId)
		}
		finally {
			if (state && !state.deleted && state.phase !== 'setup') {
				await sweep(projectId).catch((error: unknown) => log.warn(`specdesk: could not record the last valid Workspace settings of project ${projectId} after a fetch; the next fetch tries again: ${error instanceof Error ? error.message : String(error)}`))
			}
		}
	}

	/** 操作的人是這個專案的成員（平台管理員也要先加進專案，和其他專案內容一樣）；不是時當成找不到專案。 */
	async function requireMember(idOrSlug: string, actor: ProjectActor): Promise<Readonly<{ projectId: string; phase: string }>> {
		const projects = await options.projects()
		const notFound = () => new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
		if (actor.kind !== 'account') throw notFound()
		const { project, membership } = await projects.getProject(idOrSlug, actor)
		if (!membership) throw notFound()
		const state = await projects.projectState(project.id)
		if (!state || state.deleted) throw notFound()
		const refusal = projectRefusal(state, 'config.read')
		if (refusal) throw new ProjectStateError(refusal)
		return { projectId: project.id, phase: state.phase }
	}

	/**
	 * 檢視的提醒和最後一份有效設定：設定合法時是 P0-14 的提醒；讀不到或不合法、這個分支有最後一份有效設定時，帶上那一份和
	 * `workspace.last_valid_settings`（D225），讓人看得出規則為什麼照舊。
	 */
	async function viewOf(projectId: string, phase: string, branch: string | null, read: WorkspaceSettingsRead, shown: WorkspaceSettingsRead = read): Promise<WorkspaceSettingsView> {
		if (read.state === 'valid') return { phase, branch, read: shown, warnings: workspaceSettingsWarnings(read.settings) }
		const name = branch === null ? undefined : branchOf(branch)
		const effective = name === undefined ? read : await withLastValid(projectId, name, read)
		if (effective.state !== 'valid' || !effective.fallback) return { phase, branch, read: shown, warnings: [] }
		const { fallback } = effective
		return {
			phase,
			branch,
			read: shown,
			warnings: [lastValidDiagnostic(name!, fallback.current, effective.commit, fallback.recordedAt)],
			lastValid: { commit: effective.commit, recordedAt: new Date(fallback.recordedAt).toISOString(), settings: effective.settings },
		}
	}

	async function view(idOrSlug: string, actor: ProjectActor, viewOptions: Readonly<{ branch?: unknown }> = {}): Promise<WorkspaceSettingsView> {
		const { projectId, phase } = await requireMember(idOrSlug, actor)
		if (viewOptions.branch !== undefined && viewOptions.branch !== '') {
			if (typeof viewOptions.branch !== 'string') throw new WorkspaceSettingsError('workspace.invalid_change', 'branch is a branch name.')
			const read = await readAt(projectId, { branch: viewOptions.branch })
			return viewOf(projectId, phase, viewOptions.branch, read)
		}
		const branch = effectiveDefaultBranch(await (await options.repositories()).repository(projectId))
		const read = await projectSettings(projectId)
		// 正常的專案預設分支上 Workspace 不見了：當成設定無效，標出來（23 §2〔推得：D166、D181〕）。有最後一份有效設定時，修正的變更集
		// 照常核准、merge（`workspace.missing`）；沒有時擋下，只能直接在分支上還原（`workspace.missing_blocked`，23 §2〔推得：D181、D225〕）。
		if (phase !== 'uninitialized' && read.state === 'absent') {
			const diagnostic = branch !== null && await lastValidOf(projectId, branch) !== undefined
				? { code: 'workspace.missing', path: '/', message: 'The project is ready, but its default branch has no Workspace any more; restore it through a change set (the rules use the last valid settings meanwhile, D225).' }
				: missingBlocked(branch ?? 'the default branch')
			return viewOf(projectId, phase, branch, read, { state: 'invalid', ...(read.branch === undefined ? {} : { branch: read.branch }), commit: read.commit, diagnostics: [diagnostic] })
		}
		return viewOf(projectId, phase, branch, read)
	}

	async function inspectEngine(engine: Readonly<{ workspace: Pick<FileNativePersistence['workspace'], 'readInspected'> }>): Promise<ChangeSetWorkspaceSettings & { resource?: JsonObject }> {
		let inspected
		try { inspected = await engine.workspace.readInspected() }
		catch (error) {
			if (error instanceof PersistenceError) throw new WorkspaceSettingsError('workspace.settings_unreadable', `The Workspace manifest in the change set cannot be read: ${error.message}`, error.diagnostics)
			throw error
		}
		// 格式錯誤的 manifest（不是 JSON、不是 object、沒有 schemaVersion 或不是整數）算不合法：可以整份換掉（23 §2〔推得：D62、D225〕）。
		// 修改照目前的版本寫（`replace` 保留原本的 schemaVersion，這裡先補上目前的版本）。
		if (isMalformedManifest(inspected.inspection) && inspected.revision) {
			const resource = isRecord(inspected.resource) ? inspected.resource as unknown as JsonObject : {}
			return { state: 'invalid', revision: inspected.revision, diagnostics: inspected.diagnostics, resource: { ...resource, schemaVersion: CURRENT_WORKSPACE_SCHEMA_VERSION } }
		}
		if (inspected.inspection.state === 'missing_manifest' || !inspected.resource || !inspected.revision) return { state: 'absent' }
		if (inspected.inspection.state === 'unsupported')
			return { state: 'unsupported', revision: inspected.revision, schemaVersion: inspected.resource.schemaVersion, diagnostics: inspected.inspection.diagnostics }
		const validation = validateWorkspaceSettings(inspected.resource)
		return validation.ok
			? { state: 'valid', revision: inspected.revision, settings: validation.settings, resource: inspected.resource }
			: { state: 'invalid', revision: inspected.revision, diagnostics: validation.diagnostics, resource: inspected.resource }
	}

	async function readAtChangeSetPoint(idOrSlug: string, changeSetId: string, at: unknown, actor: ProjectActor): Promise<WorkspaceSettingsRead> {
		// 先照讀變更集的規則檢查（不是成員、變更集不存在都在這裡擋下），再看 at：不能拿 at 探測專案或變更集。
		const changeSet = await options.changeSets().view(idOrSlug, changeSetId, actor)
		const commit = at === 'base' ? changeSet.baseCommit : at === 'source' ? changeSet.source?.commit : undefined
		if (commit === undefined) throw new WorkspaceSettingsError('workspace.invalid_at', 'A change set can be read at its base (at=base); a merge change set also at its source (at=source). Leave at out to read the change set itself.')
		const project = await (await options.projects()).findProject(idOrSlug)
		if (!project) throw new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
		return readAt(project.id, { commit })
	}

	async function readInChangeSet(idOrSlug: string, changeSetId: string, actor: ProjectActor): Promise<ChangeSetWorkspaceSettings> {
		return options.changeSets().read(idOrSlug, changeSetId, actor, async (reader) => {
			const { resource: _resource, ...result } = await inspectEngine(reader)
			void _resource
			return result
		})
	}

	async function configure(idOrSlug: string, changeSetId: string, change: WorkspaceSettingsChange, actor: ProjectActor, configureOptions: Readonly<{ expectedRevision?: unknown }> = {}): Promise<ConfigureOutcome> {
		const expected = configureOptions.expectedRevision
		if (expected !== undefined && typeof expected !== 'string') throw new WorkspaceSettingsError('workspace.invalid_change', 'expectedRevision is the revision read before the change.')
		if (!isRecord(change) || typeof change.op !== 'string') throw new WorkspaceSettingsError('workspace.invalid_change', 'Name the change (op).')
		const projects = await options.projects()
		const project = await projects.findProject(idOrSlug)
		// 預設分支只用來初始化（23 §2 第 1.6 點）；在寫入之外讀，寫入裡持有專案的 git 鎖，不能再讀 Git。
		const defaultBranch = project ? effectiveDefaultBranch(await (await options.repositories()).repository(project.id)) : null
		let partitionId: string | undefined
		let assignedPartitionIds: Readonly<Record<string, string>> | undefined
		let settings: WorkspaceSettings | undefined
		let revision: string | undefined
		const outcome = await options.changeSets().write(idOrSlug, changeSetId, actor, {
			categories: ['config'],
			run: async (engine, { conflicts }) => {
				const current = await inspectEngine(engine)
				// 衝突中的設定一律要帶目標分支版本的 revision（D230，23 §4 第 1 點）：worktree 裡就是目標分支的版本，沒帶或帶我方的舊
				// revision 都拒絕，確定寫的人讀過目標分支的版本。拒絕時不附上目標的 revision，要寫的人自己讀。目標分支刪掉了設定時沒有
				// revision 可以帶，只能先採用目標的版本（accept_target_version）解決衝突，再照一般的寫入重新建立。
				if (conflicts.some(conflict => conflict.kind === 'workspace' && conflict.key === 'workspace')) {
					if (current.state === 'absent') throw new WorkspaceSettingsError('workspace.revision_conflict', 'The Workspace settings conflict with the target branch, which deleted them, so there is no target revision to write on. Accept the target version first (MCP accept_target_version, HTTP POST …/change-sets/:changeSetId/conflicts/accept-target), then initialize the Workspace again if the change set keeps one (D230, 23 §4).')
					if (expected !== current.revision) throw new WorkspaceSettingsError('workspace.revision_conflict', 'The Workspace settings conflict with the target branch. Read the target version in the change set (MCP get_change_set_workspace_settings, HTTP GET …/change-sets/:changeSetId/workspace) and pass its revision as expectedRevision; the change set\'s own version is in its conflicts (D230, 23 §4).')
				}
				if (change.op === 'initialize') {
					if (current.state !== 'absent') throw new WorkspaceSettingsError('workspace.already_initialized', 'The change set already has a Workspace; change its settings instead of initializing it.')
					if (defaultBranch === null) throw unreadable('The project has no default branch yet.')
					const initial = initialWorkspaceSettings({ schemaVersion: CURRENT_WORKSPACE_SCHEMA_VERSION, defaultBranch, generateId: generateUuidV7 })
					revision = await engine.workspace.create(initial as unknown as WorkspaceManifest)
					settings = initial
					partitionId = Object.keys(initial.partitions)[0]
					return
				}
				if (current.state === 'absent') throw new WorkspaceSettingsError('workspace.not_initialized', 'The change set has no Workspace yet; initialize it first (op: initialize).')
				if (current.state === 'unsupported') throw new WorkspaceSettingsError('workspace.schema_unsupported', 'The Workspace in the change set is at another schemaVersion; this specdesk only writes the current one (D62).', current.diagnostics)
				if (expected !== undefined && expected !== current.revision) throw new WorkspaceSettingsError('workspace.revision_conflict', 'The Workspace settings changed since they were read; read them again.')
				const applied = applySettingsChange(current.resource!, change, generateUuidV7)
				partitionId = applied.partitionId
				assignedPartitionIds = applied.assignedPartitionIds
				settings = applied.settings
				// 內容沒有改變時，變更集的寫入不會產生 commit（`written: false`），寫入序號也不變。
				const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision as never, resource: applied.settings as unknown as WorkspaceManifest })
				if (!result.ok) throw new WorkspaceSettingsError('workspace.revision_conflict', 'The Workspace settings changed during the write; read them again.')
				revision = result.revision
			},
		})
		return {
			written: outcome.written,
			changeSet: outcome.changeSet,
			overlaps: project ? await options.changeSets().overlaps(project.id, changeSetId) : [],
			settings: settings!,
			revision: revision!,
			...(partitionId !== undefined ? { partitionId } : {}),
			...(assignedPartitionIds !== undefined ? { assignedPartitionIds } : {}),
		}
	}

	return Object.freeze({ readAt, rulesAt, projectSettings, personalTokenPolicy, personalTokenPolicyDetail, defaultTargetBranch, longLivedBranches, detectInitialized, afterFetch, invalidate, recordLanded, view, readInChangeSet, readAtChangeSetPoint, configure })
}
