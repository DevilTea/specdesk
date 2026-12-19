import { isUuidV7 } from '../../domain/uuid-v7'
import { isFullUuid, isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { CONTENT_CATEGORIES, type ContentCategory } from '../projects/permissions'
import { normalizeBranchName, RepositoryError } from '../repositories/store'
import { DEFAULT_REVIEW_ARCHIVE_HOUR, DEFAULT_REVIEW_ARCHIVE_WAIT_MS, REVIEW_ARCHIVE_COMMIT_MAX_BYTES } from '../reviews/threads'
import { matchesAnyBranchPattern } from './branch-patterns'

/**
 * Workspace 設定（P0-15）：`workspace.json` 的內容（20 §2：manifest、Workspace 設定、啟用的模組、Partition 和指派）。
 *
 * 檔案是內部格式（D54、D153），欄位名稱是實作的細節；欄位本身和預設值來自 RFC：
 *
 * | 欄位 | 依據 | 以哪個分支的版本為準（D166） |
 * | --- | --- | --- |
 * | `branches.longLived` 長期分支（分支或樣式） | D83、D189 | 專案預設分支 |
 * | `branches.changeSetTargets` 變更集可以 merge 到的分支或樣式 | D28、D83 | 目標分支（merge 方向） |
 * | `branches.branchMerges` 允許的分支合併 `{ from, to }` | D83 | 目標分支（merge 方向） |
 * | `branches.defaultTarget` 新變更集的預設目標分支 | D21、D83 | 專案預設分支 |
 * | `branches.archive` 歸檔分支 | D74、D83 | 專案預設分支 |
 * | `approvals.allowSelfApproval` 能否核准自己的變更，預設允許 | D23、D178 | 目標分支 |
 * | `approvals.distinctApprovers` 同一分類的多個條件要由不同的人滿足，預設關閉 | D177 | 目標分支 |
 * | `approvals.rules` 每個分類的核准條件；沒有列出的分類用預設 | D124、D143、D173 | 目標分支 |
 * | `personalTokenElevatedPermissions` 個人 token 能不能帶不能授予 Agent token 的權限，預設允許 | D85 | 專案預設分支 |
 * | `modules` 啟用的選配模組（`ui`、`i18n`、`api`、`test`）；核心一律啟用 | D46、D82，02 §2 的模組 ID〔推得〕 | 專案預設分支（23 §2〔推得：D166〕） |
 * | `partitions` Partition（內部 ID → 名稱），初始化時自動建立 `default`，至少一個、名稱不重複 | D51、D57、D213 | 專案預設分支（23 §2〔推得：D166〕） |
 * | `review.archive` Review 的歸檔設定（可以省略，省略的欄位用預設）：`waitHours` 等待時間 1–168 小時（預設 24）、`offPeakHour` 每天歸檔的 UTC 整點 0–23（預設 3）、`maxCommitBytes` 每個歸檔 commit 的上限 256 KiB–8 MiB（預設 1 MiB） | D99、D291 | 專案預設分支（D166：歸檔設定） |
 *
 * - 分支模型的規則（merge 方向的判斷、建立長期分支）在 `branch-model.ts` 和 `src/server/projects/branch-merges.ts`（P0-14）；這裡
 *   只檢查欄位的結構。同一份設定裡的分支不一致只是提醒（{@link workspaceSettingsWarnings}），不算不合法。
 * - G2 的阻擋設定（D90、D160）、Partition 的 Design System 和字典指派（D51，第 2 階段）、寫入它的
 *   specdesk 版本（D60）在之後的工作項目加上。
 * - 驗證是嚴格的：任何一層出現不認得的欄位都不通過。只有 specdesk 會寫這個檔案（D54），不認得的欄位只會來自繞過服務的
 *   修改（23 §4 第 4 點），那時照「標出無效內容」處理，不默默忽略（例如寫錯名稱的核准規則被當成預設）。
 * - 儲存引擎不檢查設定的內容（`src/domain/workspace/schema.ts` 只檢查 manifest 的外殼）；服務寫入前用
 *   {@link validateWorkspaceSettings} 檢查，P0-13 的合併前限制（22 §3「merge 之後的結果通過全部驗證」）也用它。
 */

/** 選配模組（D46），依 20 §6 第 2 步的順序。核心（`core`）一律啟用，不列在設定裡（D82）。 */
export const OPTIONAL_MODULES = Object.freeze(['ui', 'i18n', 'api', 'test'] as const)
export type OptionalModule = typeof OPTIONAL_MODULES[number]
export const CORE_MODULE = 'core'
export type WorkspaceModule = typeof CORE_MODULE | OptionalModule

export function isOptionalModule(value: unknown): value is OptionalModule {
	return typeof value === 'string' && (OPTIONAL_MODULES as readonly string[]).includes(value)
}

export type BranchMerge = Readonly<{ from: string; to: string }>

export type BranchSettings = Readonly<{
	longLived: readonly string[]
	changeSetTargets: readonly string[]
	branchMerges: readonly BranchMerge[]
	defaultTarget: string
	archive: string
}>

/**
 * 一個核准條件（D124）：「N 位有這個分類核准權限的人」（`permission`），或「有某個職責的 N 位」（`role`，用職責的內部
 * ID 引用，D124；解析不到時依 D173 改成 `permission`，由 P0-12 處理）。N 是 0 就是不需要核准。
 */
export type ApprovalCondition =
	| Readonly<{ kind: 'permission'; count: number }>
	| Readonly<{ kind: 'role'; roleId: string; count: number }>

export type ApprovalSettings = Readonly<{
	allowSelfApproval: boolean
	distinctApprovers: boolean
	rules: Readonly<Partial<Record<ContentCategory, readonly ApprovalCondition[]>>>
}>

export type PersonalTokenPolicy = 'allow' | 'deny'

export type PartitionEntry = Readonly<{ name: string }>

/** Review 的歸檔設定（D99、D291）：每個欄位都可以省略，省略時用 {@link REVIEW_ARCHIVE_SETTING_LIMITS} 的預設。 */
export type ReviewArchiveSettings = Readonly<{ waitHours?: number; offPeakHour?: number; maxCommitBytes?: number }>

export type WorkspaceSettings = Readonly<{
	schemaVersion: number
	branches: BranchSettings
	approvals: ApprovalSettings
	personalTokenElevatedPermissions: PersonalTokenPolicy
	modules: readonly OptionalModule[]
	partitions: Readonly<Record<string, PartitionEntry>>
	/** 可以省略（之前的 Workspace 沒有這一段）。 */
	review?: Readonly<{ archive?: ReviewArchiveSettings }>
}>

/**
 * 歸檔設定的範圍和預設（D99、D291）。`maxCommitBytes` 的下限 256 KiB 比使用者寫得出的最大一則訊息的檔案（約 120 KB，見
 * `REVIEW_MESSAGE_MAX_LENGTH`；使用者加的 mention 最多 50 個）大，所以這種訊息在任何設定值下都放得進一個 commit，拆 commit 一定拆得開。
 * 例外是系統自動加的 mention（P1-14：影響確認串的第一則訊息 mention 點亮定案權限的所有職責，記下的 mention 合起來最多 1000 個，
 * `REVIEW_MENTION_STORED_MAX`）：極端情況下（一個分類有幾百個定案職責）那個訊息檔案可能超過設定的上限，這時那個留言串不自動歸檔、留在
 * 資料庫，標成 `review_archive.too_large`（D290），資料不會遺失，管理者調高上限或處理之後下一次歸檔再試。
 */
export const REVIEW_ARCHIVE_SETTING_LIMITS = Object.freeze({
	waitHours: Object.freeze({ min: 1, max: 168, default: DEFAULT_REVIEW_ARCHIVE_WAIT_MS / 3_600_000 }),
	offPeakHour: Object.freeze({ min: 0, max: 23, default: DEFAULT_REVIEW_ARCHIVE_HOUR }),
	maxCommitBytes: Object.freeze({ min: 256 * 1024, max: 8 * 1024 * 1024, default: REVIEW_ARCHIVE_COMMIT_MAX_BYTES }),
})

/** 實際適用的歸檔設定：設定裡寫的值，省略的用預設。 */
export function reviewArchiveSettingsOf(settings: Pick<WorkspaceSettings, 'review'>): Readonly<{ waitHours: number; offPeakHour: number; maxCommitBytes: number }> {
	const archive = settings.review?.archive ?? {}
	return {
		waitHours: archive.waitHours ?? REVIEW_ARCHIVE_SETTING_LIMITS.waitHours.default,
		offPeakHour: archive.offPeakHour ?? REVIEW_ARCHIVE_SETTING_LIMITS.offPeakHour.default,
		maxCommitBytes: archive.maxCommitBytes ?? REVIEW_ARCHIVE_SETTING_LIMITS.maxCommitBytes.default,
	}
}

/** Partition 名稱最多幾個字元。 */
export const PARTITION_NAME_MAX_LENGTH = 100
/** 初始化時自動建立的 Partition 的名稱（D51）。 */
export const DEFAULT_PARTITION_NAME = 'default'
/** 分支樣式最多幾個字元（和分支名稱一樣）。 */
export const BRANCH_PATTERN_MAX_LENGTH = 255
/**
 * 一個分類最多幾個核准條件、條件的 N 最大是多少（避免明顯錯誤的設定；不是 RFC 的規則）。P0-12 讀規則時用同一組上限再檢查一次
 * （`src/platform/change-sets/approvals.ts`），條件數也決定核准計數（最大流）的規模上限。
 */
export const APPROVAL_CONDITIONS_MAX = 10
export const APPROVAL_COUNT_MAX = 100
/** 分支清單和 Partition 最多幾個。 */
const LIST_MAX = 200

/** 沒有 Workspace 設定時（未初始化的專案、目標分支還沒有 Workspace）用的核准設定：D124 的預設、D23 預設允許、D177 預設關閉。 */
export const DEFAULT_APPROVAL_SETTINGS: ApprovalSettings = Object.freeze({ allowSelfApproval: true, distinctApprovers: false, rules: Object.freeze({}) })

/** 預設不需要核准的分類（D143）。 */
const ZERO_APPROVAL_CATEGORIES: readonly ContentCategory[] = Object.freeze(['topic', 'sketch'])

/** 沒有列出規則的分類用的條件：每個分類 1 位有核准權限的人（D124），主題和草圖是 0（D143）。 */
export function defaultApprovalConditions(category: ContentCategory): readonly ApprovalCondition[] {
	return Object.freeze([Object.freeze({ kind: 'permission' as const, count: ZERO_APPROVAL_CATEGORIES.includes(category) ? 0 : 1 })])
}

/**
 * 一個分類實際適用的核准條件（P0-12 用）：Workspace 設定列出的條件，沒有列出時用預設。`approvals` 是目標分支上的版本
 * （D166）；目標分支還沒有 Workspace 時給 {@link DEFAULT_APPROVAL_SETTINGS}。
 */
export function approvalConditionsFor(approvals: ApprovalSettings, category: ContentCategory): readonly ApprovalCondition[] {
	return approvals.rules[category] ?? defaultApprovalConditions(category)
}

/** 模組是否啟用：核心一律啟用（D46、D82）。 */
export function isModuleEnabled(settings: Pick<WorkspaceSettings, 'modules'>, module: WorkspaceModule): boolean {
	return module === CORE_MODULE || settings.modules.includes(module)
}

/**
 * 需要幾個模組同時啟用才適用的規則（D82：模組之間沒有硬性依賴，只有部分規則要兩個模組同時啟用才適用，例如正式 View
 * 的 i18n 欄位必須用 key 需要 UI 加 i18n）。
 */
export function modulesEnabled(settings: Pick<WorkspaceSettings, 'modules'>, modules: readonly WorkspaceModule[]): boolean {
	return modules.every(module => isModuleEnabled(settings, module))
}

/** 選配模組依 {@link OPTIONAL_MODULES} 的順序排列（寫入時用，diff 比較穩定）。 */
export function sortModules(modules: readonly OptionalModule[]): OptionalModule[] {
	return OPTIONAL_MODULES.filter(module => modules.includes(module))
}

/**
 * 初始化變更集寫入的設定（20 §6 步驟 1–3、23 §2 第 1.6 點、D51、D56、D82、D83）：
 * - repo 的預設分支是預設目標分支和歸檔分支的初始值（23 §2 第 1.6 點、D83）；
 * - 長期分支和變更集能 merge 到的分支先只有預設分支，沒有分支合併：延續未初始化時「允許的目標分支只有預設分支」
 *   （23 §2〔推得：D83〕），團隊之後用設定變更集改成自己的分支模型；
 * - 核准規則不列出任何分類，全部用預設（D124、D143），能核准自己的變更（D23），不要求不同的人（D177）；
 * - 個人 token 政策預設允許（D85）；
 * - 只啟用核心（D82）；
 * - 自動建立 `default` Partition，ID 由工具配發（D51、D57、D134）。
 */
export function initialWorkspaceSettings(input: Readonly<{ schemaVersion: number; defaultBranch: string; generateId: () => string }>): WorkspaceSettings {
	const defaultBranch = branchNameOrThrow(input.defaultBranch, '/branches/defaultTarget')
	return {
		schemaVersion: input.schemaVersion,
		branches: { longLived: [defaultBranch], changeSetTargets: [defaultBranch], branchMerges: [], defaultTarget: defaultBranch, archive: defaultBranch },
		approvals: { allowSelfApproval: DEFAULT_APPROVAL_SETTINGS.allowSelfApproval, distinctApprovers: DEFAULT_APPROVAL_SETTINGS.distinctApprovers, rules: {} },
		personalTokenElevatedPermissions: 'allow',
		modules: [],
		partitions: { [input.generateId()]: { name: DEFAULT_PARTITION_NAME } },
	}
}

export type SettingsValidation =
	| Readonly<{ ok: true; settings: WorkspaceSettings }>
	| Readonly<{ ok: false; diagnostics: readonly Diagnostic[] }>

/**
 * 不擋下的提醒（P0-14）：同一份設定裡的分支不一致，例如新變更集的預設目標分支不是變更集可以 merge 到的長期分支（照預設開的變更集
 * 會 merge 不了），或歸檔分支不是長期分支。RFC 沒有把它們列成規則，所以不算不合法：直接 push 的設定這樣寫，專案預設分支上的設定
 * 照樣有效，其他長期分支照常可以用；Workbench 顯示提醒（`WorkspaceSettingsView.warnings`）。
 */
export function workspaceSettingsWarnings(settings: WorkspaceSettings): readonly Diagnostic[] {
	const found: Diagnostic[] = []
	const { longLived, changeSetTargets, defaultTarget, archive } = settings.branches
	if (!(matchesAnyBranchPattern(longLived, defaultTarget) && matchesAnyBranchPattern(changeSetTargets, defaultTarget)))
		found.push({ code: 'workspace.default_target_not_allowed', path: '/branches/defaultTarget', message: `The default target branch ${defaultTarget} is not a long-lived branch that change sets may be merged into (longLived and changeSetTargets; D83), so change sets opened on it by default cannot be merged.` })
	if (!matchesAnyBranchPattern(longLived, archive))
		found.push({ code: 'workspace.archive_not_long_lived', path: '/branches/archive', message: `The archive branch ${archive} is not a long-lived branch (longLived; D83).` })
	return found
}

/** 驗證 `workspace.json` 的內容（整份 manifest）。通過時回傳型別化的設定（同一個物件，沒有複製）。 */
export function validateWorkspaceSettings(input: unknown): SettingsValidation {
	const issues: Diagnostic[] = []
	const issue = (code: string, path: string, message: string) => { issues.push({ code, path, message }) }
	const root = objectWithKeys(input, '', ['schemaVersion', 'branches', 'approvals', 'personalTokenElevatedPermissions', 'modules', 'partitions'], issue, ['review'])
	if (!root) return { ok: false, diagnostics: issues.length > 0 ? issues : [{ code: 'schema.expected_object', path: '/', message: 'Expected an object.' }] }

	// 缺少的欄位已經報過 `workspace.missing_field`，下面不再對 undefined 報第二次（JSON 裡沒有 undefined，它只代表缺少）。
	if (root.schemaVersion !== undefined && (typeof root.schemaVersion !== 'number' || !Number.isInteger(root.schemaVersion) || root.schemaVersion < 1))
		issue('workspace.invalid_schema_version', '/schemaVersion', 'schemaVersion is a positive integer.')

	const branches = objectWithKeys(root.branches, '/branches', ['longLived', 'changeSetTargets', 'branchMerges', 'defaultTarget', 'archive'], issue)
	if (branches) {
		patternList(branches.longLived, '/branches/longLived', issue)
		patternList(branches.changeSetTargets, '/branches/changeSetTargets', issue)
		const merges = list(branches.branchMerges, '/branches/branchMerges', issue)
		if (merges) {
			const seen = new Set<string>()
			merges.forEach((entry, index) => {
				const path = jsonPointer('/branches/branchMerges', index)
				const merge = objectWithKeys(entry, path, ['from', 'to'], issue)
				if (!merge) return
				const from = branchPattern(merge.from, `${path}/from`, issue)
				const to = branchPattern(merge.to, `${path}/to`, issue)
				if (from === undefined || to === undefined) return
				const key = `${from}\0${to}`
				if (seen.has(key)) issue('workspace.duplicate_entry', path, `The branch merge ${from} → ${to} is listed twice.`)
				seen.add(key)
			})
		}
		branchName(branches.defaultTarget, '/branches/defaultTarget', issue)
		branchName(branches.archive, '/branches/archive', issue)
	}

	const approvals = objectWithKeys(root.approvals, '/approvals', ['allowSelfApproval', 'distinctApprovers', 'rules'], issue)
	if (approvals) {
		if (approvals.allowSelfApproval !== undefined && typeof approvals.allowSelfApproval !== 'boolean') issue('workspace.invalid_value', '/approvals/allowSelfApproval', 'allowSelfApproval is true or false.')
		if (approvals.distinctApprovers !== undefined && typeof approvals.distinctApprovers !== 'boolean') issue('workspace.invalid_value', '/approvals/distinctApprovers', 'distinctApprovers is true or false.')
		const rules = objectOf(approvals.rules, '/approvals/rules', issue)
		if (rules) {
			for (const [category, conditions] of Object.entries(rules)) {
				const path = jsonPointer('/approvals/rules', category)
				if (!(CONTENT_CATEGORIES as readonly string[]).includes(category)) {
					issue('workspace.unknown_category', path, `${JSON.stringify(category)} is not a content category (${CONTENT_CATEGORIES.join(', ')}; D130).`)
					continue
				}
				approvalConditions(conditions, path, issue)
			}
		}
	}

	if (root.personalTokenElevatedPermissions !== undefined && root.personalTokenElevatedPermissions !== 'allow' && root.personalTokenElevatedPermissions !== 'deny')
		issue('workspace.invalid_value', '/personalTokenElevatedPermissions', 'personalTokenElevatedPermissions is allow or deny.')

	const modules = list(root.modules, '/modules', issue)
	if (modules) {
		const seen = new Set<string>()
		modules.forEach((module, index) => {
			const path = jsonPointer('/modules', index)
			if (!isOptionalModule(module)) {
				issue('workspace.unknown_module', path, `${JSON.stringify(module)} is not an optional module (${OPTIONAL_MODULES.join(', ')}); the core is always enabled (D46, D82).`)
				return
			}
			if (seen.has(module)) issue('workspace.duplicate_entry', path, `The module ${module} is listed twice.`)
			seen.add(module)
		})
	}

	const partitions = objectOf(root.partitions, '/partitions', issue)
	if (partitions) {
		const ids = Object.keys(partitions)
		if (ids.length === 0) issue('workspace.no_partition', '/partitions', 'A Workspace has at least one Partition (D213).')
		if (ids.length > LIST_MAX) issue('workspace.too_many', '/partitions', `At most ${LIST_MAX} Partitions.`)
		const names = new Map<string, string>()
		for (const id of ids) {
			const path = jsonPointer('/partitions', id)
			if (!isUuidV7(id)) issue('workspace.invalid_partition_id', path, 'A Partition ID is a UUIDv7 the tool assigns (D57, D134).')
			const entry = objectWithKeys(partitions[id], path, ['name'], issue)
			if (!entry || !partitionName(entry.name, `${path}/name`, issue)) continue
			const key = partitionNameKey(entry.name as string)
			const other = names.get(key)
			if (other !== undefined) issue('workspace.duplicate_partition_name', `${path}/name`, `Another Partition is already named ${JSON.stringify(other)}; Partition names are unique in a Workspace (D213).`)
			else names.set(key, entry.name as string)
		}
	}

	// Review 的歸檔設定（D99、D291）：整段和每個欄位都可以省略；寫了就要是範圍內的整數。
	const review = objectWithKeys(root.review, '/review', [], issue, ['archive'])
	const archive = review ? objectWithKeys(review.archive, '/review/archive', [], issue, ['waitHours', 'offPeakHour', 'maxCommitBytes']) : undefined
	if (archive) {
		for (const field of ['waitHours', 'offPeakHour', 'maxCommitBytes'] as const) {
			const value = archive[field]
			const { min, max } = REVIEW_ARCHIVE_SETTING_LIMITS[field]
			if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max))
				issue('workspace.invalid_value', `/review/archive/${field}`, `${field} is an integer from ${min} to ${max}.`)
		}
	}

	return issues.length === 0 ? { ok: true, settings: input as WorkspaceSettings } : { ok: false, diagnostics: issues }
}

export class WorkspaceSettingsError extends Error {
	readonly code: WorkspaceSettingsErrorCode
	readonly diagnostics: readonly Diagnostic[]

	constructor(code: WorkspaceSettingsErrorCode, message: string, diagnostics: readonly Diagnostic[] = []) {
		super(message)
		this.name = 'WorkspaceSettingsError'
		this.code = code
		this.diagnostics = diagnostics
	}
}

export type WorkspaceSettingsErrorCode =
	| 'workspace.invalid_settings'
	| 'workspace.invalid_change'
	| 'workspace.not_initialized'
	| 'workspace.already_initialized'
	| 'workspace.partition_not_found'
	| 'workspace.last_partition'
	| 'workspace.revision_conflict'
	| 'workspace.settings_unreadable'
	| 'workspace.schema_unsupported'
	/** 讀變更集的設定時 `at` 只能是 `base`（不接受任意的 commit，P0-18）。 */
	| 'workspace.invalid_at'

export const WORKSPACE_SETTINGS_ERROR_HTTP_STATUS: Readonly<Record<WorkspaceSettingsErrorCode, number>> = Object.freeze({
	'workspace.invalid_settings': 422,
	'workspace.invalid_change': 400,
	'workspace.not_initialized': 409,
	'workspace.already_initialized': 409,
	'workspace.partition_not_found': 404,
	'workspace.last_partition': 409,
	'workspace.revision_conflict': 409,
	'workspace.settings_unreadable': 409,
	'workspace.schema_unsupported': 409,
	'workspace.invalid_at': 400,
})

/**
 * 對設定的一次修改（MCP 的 `update_workspace_settings`、HTTP 和之後 Workbench 的寫入都轉成這個）。除了 `initialize`，都要變更集裡已經有
 * Workspace；修改後的整份設定要通過 {@link validateWorkspaceSettings}。
 *
 * - `replace`：整份設定換掉（`schemaVersion` 維持目前的版本；Partition 的 ID 只能沿用已經有的，新的 Partition 用
 *   `add_partition`，ID 由工具配發，D134）。也是修好繞過服務寫壞的設定的方法：目前的設定裡沒有任何可以沿用的 Partition
 *   時（例如繞過服務寫的 manifest 沒有 `partitions`），替換內容裡的 Partition 一律改用工具配發的新 ID，回傳在
 *   `assignedPartitionIds`（給的 key → 配發的 ID）。
 * - `update`：以區塊為單位修改：`branches`、`approvals` 只換掉給的欄位（`approvals.rules` 整個換掉），
 *   `personalTokenElevatedPermissions`、`modules` 直接換掉；`review` 的 `archive` 只換掉給的欄位（D291）。
 * - `enable_module`、`disable_module`：啟用或停用一個選配模組（D82：停用時資料保留，這裡只改設定）。
 * - `add_partition`：新增 Partition，回傳工具配發的 ID；`rename_partition`：改名稱（D57：名稱可以隨時修改）。
 * - `remove_partition`：刪除 Partition（D213：沒有內容引用時可以刪除；第 0 階段還沒有會引用 Partition 的內容，所以只擋最後
 *   一個）。之後的階段加上引用 Partition 的內容時，要在這裡加上引用檢查。
 * - Partition 至少一個、名稱不重複（D213）由 {@link validateWorkspaceSettings} 檢查，`replace` 也一樣。
 */
export type WorkspaceSettingsChange =
	| Readonly<{ op: 'initialize' }>
	| Readonly<{ op: 'replace'; settings: unknown }>
	| Readonly<{ op: 'update'; branches?: unknown; approvals?: unknown; personalTokenElevatedPermissions?: unknown; modules?: unknown; review?: unknown }>
	| Readonly<{ op: 'enable_module' | 'disable_module'; module: unknown }>
	| Readonly<{ op: 'add_partition'; name: unknown }>
	| Readonly<{ op: 'rename_partition'; partitionId: unknown; name: unknown }>
	| Readonly<{ op: 'remove_partition'; partitionId: unknown }>

export const SETTINGS_CHANGE_OPS = Object.freeze(['initialize', 'replace', 'update', 'enable_module', 'disable_module', 'add_partition', 'rename_partition', 'remove_partition'] as const)

/**
 * 把一次修改套用到目前的設定，回傳新的設定（不改 `current`）和新增的 Partition ID。結果不合法時丟出
 * `workspace.invalid_settings`，輸入的形狀不對時丟出 `workspace.invalid_change`。`initialize` 不經過這裡。
 */
export function applySettingsChange(current: JsonObject, change: WorkspaceSettingsChange, generateId: () => string): Readonly<{ settings: WorkspaceSettings; partitionId?: string; assignedPartitionIds?: Readonly<Record<string, string>> }> {
	const next = structuredClone(current) as Record<string, unknown>
	let partitionId: string | undefined
	let assignedPartitionIds: Record<string, string> | undefined
	switch (change.op) {
		case 'replace': {
			if (!isRecord(change.settings)) throw invalidChange('`settings` is the whole settings object.')
			const replacement = structuredClone(change.settings) as Record<string, unknown>
			const kept = new Set(Object.keys(isRecord(current.partitions) ? current.partitions : {}).filter(id => isUuidV7(id)))
			const given = isRecord(replacement.partitions) ? replacement.partitions : undefined
			if (kept.size === 0 && given) {
				// 修好沒有任何 Partition 可以沿用的設定：ID 一律由工具配發（D134）。
				assignedPartitionIds = {}
				const rekeyed: Record<string, unknown> = {}
				for (const [key, entry] of Object.entries(given)) {
					const id = generateId()
					assignedPartitionIds[key] = id
					rekeyed[id] = entry
				}
				replacement.partitions = rekeyed
			}
			const unknownIds = Object.keys(isRecord(replacement.partitions) ? replacement.partitions : {}).filter(id => !kept.has(id) && !Object.values(assignedPartitionIds ?? {}).includes(id))
			if (unknownIds.length > 0) throw new WorkspaceSettingsError('workspace.invalid_change', 'A replacement keeps the IDs of existing Partitions; add new Partitions with add_partition, which assigns their IDs (D134).', unknownIds.map(id => ({ code: 'workspace.invalid_partition_id', path: jsonPointer('/partitions', id), message: 'Not an existing Partition.' })))
			for (const key of Object.keys(next)) delete next[key]
			Object.assign(next, replacement, { schemaVersion: current.schemaVersion })
			break
		}
		case 'update': {
			const sections = ['branches', 'approvals', 'personalTokenElevatedPermissions', 'modules', 'review'] as const
			const given = sections.filter(section => change[section] !== undefined)
			if (given.length === 0) throw invalidChange('Name at least one of branches, approvals, personalTokenElevatedPermissions, modules or review.')
			if (change.review !== undefined) {
				if (!isRecord(change.review)) throw invalidChange('`review` is an object of the fields to change, such as { archive: { waitHours } }.')
				const currentReview = isRecord(next.review) ? next.review : {}
				const archivePatch = change.review.archive
				next.review = { ...currentReview, ...structuredClone(change.review), ...(isRecord(archivePatch) ? { archive: { ...(isRecord(currentReview.archive) ? currentReview.archive : {}), ...structuredClone(archivePatch) } } : {}) }
			}
			for (const section of ['branches', 'approvals'] as const) {
				const patch = change[section]
				if (patch === undefined) continue
				if (!isRecord(patch)) throw invalidChange(`\`${section}\` is an object of the fields to change.`)
				next[section] = { ...(isRecord(next[section]) ? next[section] : {}), ...structuredClone(patch) }
			}
			if (change.personalTokenElevatedPermissions !== undefined) next.personalTokenElevatedPermissions = change.personalTokenElevatedPermissions
			if (change.modules !== undefined) {
				if (!Array.isArray(change.modules)) throw invalidChange('`modules` is a list of optional modules.')
				next.modules = change.modules.every(isOptionalModule) && new Set(change.modules).size === change.modules.length ? sortModules(change.modules) : [...change.modules]
			}
			break
		}
		case 'enable_module':
		case 'disable_module': {
			if (!isOptionalModule(change.module)) {
				const message = `${JSON.stringify(change.module)} is not an optional module (${OPTIONAL_MODULES.join(', ')}); the core is always enabled (D46, D82).`
				// 診斷碼和設定檢查的相同：寫入的內容不對（被拒的計數照它算，D480），不是輸入的形狀。
				throw new WorkspaceSettingsError('workspace.invalid_change', message, [{ code: 'workspace.unknown_module', path: '/change/module', message }])
			}
			const enabled = Array.isArray(next.modules) ? next.modules.filter(isOptionalModule) : []
			next.modules = sortModules(change.op === 'enable_module' ? [...new Set([...enabled, change.module])] : enabled.filter(module => module !== change.module))
			break
		}
		case 'add_partition': {
			const name = normalizePartitionName(change.name)
			partitionId = generateId()
			next.partitions = { ...(isRecord(next.partitions) ? next.partitions : {}), [partitionId]: { name } }
			break
		}
		case 'rename_partition': {
			const partitions = isRecord(next.partitions) ? next.partitions : {}
			if (typeof change.partitionId !== 'string' || !Object.hasOwn(partitions, change.partitionId))
				throw new WorkspaceSettingsError('workspace.partition_not_found', `No Partition ${JSON.stringify(change.partitionId)} in this Workspace.`)
			next.partitions = { ...partitions, [change.partitionId]: { ...(isRecord(partitions[change.partitionId]) ? partitions[change.partitionId] as Record<string, unknown> : {}), name: normalizePartitionName(change.name) } }
			break
		}
		case 'remove_partition': {
			const partitions = isRecord(next.partitions) ? { ...next.partitions } : {}
			if (typeof change.partitionId !== 'string' || !Object.hasOwn(partitions, change.partitionId))
				throw new WorkspaceSettingsError('workspace.partition_not_found', `No Partition ${JSON.stringify(change.partitionId)} in this Workspace.`)
			if (Object.keys(partitions).length === 1)
				throw new WorkspaceSettingsError('workspace.last_partition', 'A Workspace keeps at least one Partition (D213); add another before removing this one.')
			delete partitions[change.partitionId]
			next.partitions = partitions
			break
		}
		default:
			throw invalidChange(`The change is one of ${SETTINGS_CHANGE_OPS.join(', ')}.`)
	}
	const validation = validateWorkspaceSettings(next)
	if (!validation.ok) throw new WorkspaceSettingsError('workspace.invalid_settings', `The Workspace settings would not be valid: ${validation.diagnostics.map(item => `${item.path || '/'} ${item.message}`).join('; ')}`, validation.diagnostics)
	return { settings: validation.settings, ...(partitionId === undefined ? {} : { partitionId }), ...(assignedPartitionIds === undefined ? {} : { assignedPartitionIds }) }
}

/**
 * Partition 名稱比對用的 key（D213：名稱在 Workspace 內不重複）。選比較保守的比法，寧可把看起來一樣的名稱當成重複：
 * Unicode NFKC 正規化（全形和半形、相容字元視為相同）、連續的空白當成一個、不分大小寫（先轉大寫再轉小寫，涵蓋
 * `ß` → `SS` 這類對應）。
 */
export function partitionNameKey(name: string): string {
	return name.normalize('NFKC').replace(/\s+/gu, ' ').trim().toUpperCase().toLowerCase()
}

/** Partition 名稱：去掉前後空白，一行、1–100 個字元。 */
export function normalizePartitionName(raw: unknown): string {
	const name = typeof raw === 'string' ? raw.trim() : ''
	if (!isPartitionName(name)) {
		const message = `A Partition name is one line of 1–${PARTITION_NAME_MAX_LENGTH} characters.`
		// 診斷碼和設定檢查的相同：寫入的內容不對（被拒的計數照它算，D480）。
		throw new WorkspaceSettingsError('workspace.invalid_change', message, [{ code: 'workspace.invalid_partition_name', path: '/change/name', message }])
	}
	return name
}

function invalidChange(message: string): WorkspaceSettingsError {
	return new WorkspaceSettingsError('workspace.invalid_change', message)
}

const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/u

function isPartitionName(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= PARTITION_NAME_MAX_LENGTH && value === value.trim() && !LINE_BREAKING.test(value)
}

type Issue = (code: string, path: string, message: string) => void

function objectOf(value: unknown, path: string, issue: Issue): Record<string, unknown> | undefined {
	if (value === undefined && path !== '') return undefined
	if (!isRecord(value)) {
		issue('schema.expected_object', path || '/', 'Expected an object.')
		return undefined
	}
	return value
}

/** 物件，而且只有 `keys` 這些欄位，每一個都要有。 */
/** `keys` 是必填的欄位，`optional` 是可以省略的欄位；其他欄位都不認得。 */
function objectWithKeys(value: unknown, path: string, keys: readonly string[], issue: Issue, optional: readonly string[] = []): Record<string, unknown> | undefined {
	const object = objectOf(value, path, issue)
	if (!object) return undefined
	for (const key of Object.keys(object)) {
		if (!keys.includes(key) && !optional.includes(key)) issue('workspace.unknown_field', jsonPointer(path, key), `${JSON.stringify(key)} is not a Workspace setting here.`)
	}
	for (const key of keys) {
		if (!Object.hasOwn(object, key)) issue('workspace.missing_field', jsonPointer(path, key), `${JSON.stringify(key)} is required.`)
	}
	return object
}

function list(value: unknown, path: string, issue: Issue): unknown[] | undefined {
	if (value === undefined) return undefined
	if (!Array.isArray(value)) {
		issue('schema.expected_array', path, 'Expected a list.')
		return undefined
	}
	if (value.length > LIST_MAX) issue('workspace.too_many', path, `At most ${LIST_MAX} entries.`)
	return value
}

function patternList(value: unknown, path: string, issue: Issue): void {
	const items = list(value, path, issue)
	if (!items) return
	const seen = new Set<string>()
	items.forEach((item, index) => {
		const pattern = branchPattern(item, jsonPointer(path, index), issue)
		if (pattern === undefined) return
		if (seen.has(pattern)) issue('workspace.duplicate_entry', jsonPointer(path, index), `${pattern} is listed twice.`)
		seen.add(pattern)
	})
}

/** 變更集遠端備份用的分支（D87），不能當目標分支或歸檔分支（和變更集的目標分支同一條規則，`change-sets.ts`）。 */
const BACKUP_BRANCH = /^specdesk\/[0-9a-f-]{36}$/u

/** git 接受的分支名稱（`normalizeBranchName` 的規則），而且原樣就是正規化後的寫法。 */
function isGitBranchName(value: string): boolean {
	if (value.startsWith('refs/')) return false
	try { return normalizeBranchName(value) === value }
	catch (error) {
		if (error instanceof RepositoryError) return false
		throw error
	}
}

/**
 * 分支樣式（D189 的 fnmatch 寫法）：把樣式用的 `*`、`?`、`[`、`]` 換掉之後，要是 git 接受的分支名稱（不能以 `-` 開頭，
 * 不能有 `:`、`..`、`@{`、`~`、`^`、`\`、空白和控制字元，不能以 `.lock` 結尾，每一段不能以 `.` 開頭，不是 `HEAD`）。
 * 比對的語意由 P0-14 負責。
 */
function branchPattern(value: unknown, path: string, issue: Issue): string | undefined {
	const literal = typeof value === 'string' ? value.replace(/[*?[\]]/gu, 'x') : ''
	if (typeof value !== 'string' || value.length === 0 || value.length > BRANCH_PATTERN_MAX_LENGTH || value === 'HEAD' || !isGitBranchName(literal)) {
		issue('workspace.invalid_branch_pattern', path, `A branch or branch pattern is a short branch name such as main or release/* that Git accepts once its *, ?, [ and ] are set aside (1–${BRANCH_PATTERN_MAX_LENGTH} characters, not refs/…, not HEAD; D189).`)
		return undefined
	}
	return value
}

/** 預設目標分支和歸檔分支：git 接受的分支名稱，不是 `HEAD`（symbolic ref），也不是變更集備份用的 `specdesk/<id>`。 */
function branchName(value: unknown, path: string, issue: Issue): void {
	if (value === undefined) return
	if (typeof value !== 'string' || !isGitBranchName(value) || value === 'HEAD' || BACKUP_BRANCH.test(value))
		issue('workspace.invalid_branch', path, 'A branch name, such as main: a valid Git branch name without refs/heads/, not HEAD and not a specdesk/<id> backup branch.')
}

function branchNameOrThrow(value: string, path: string): string {
	const issues: Diagnostic[] = []
	branchName(value, path, (code, at, message) => issues.push({ code, path: at, message }))
	if (issues.length > 0) throw new WorkspaceSettingsError('workspace.invalid_settings', issues[0]!.message, issues)
	return value
}

function approvalConditions(value: unknown, path: string, issue: Issue): void {
	if (!Array.isArray(value) || value.length === 0 || value.length > APPROVAL_CONDITIONS_MAX) {
		issue('workspace.invalid_approval_rule', path, `A category's approval rule is a list of 1–${APPROVAL_CONDITIONS_MAX} conditions; a count of 0 means no approval is needed (D124).`)
		return
	}
	value.forEach((entry, index) => {
		const at = jsonPointer(path, index)
		const kind = isRecord(entry) ? entry.kind : undefined
		if (kind !== 'permission' && kind !== 'role') {
			issue('workspace.invalid_approval_rule', at, 'A condition is { kind: "permission", count } (N people with the category\'s approval permission) or { kind: "role", roleId, count } (N people with that role; D124).')
			return
		}
		const condition = objectWithKeys(entry, at, kind === 'role' ? ['kind', 'roleId', 'count'] : ['kind', 'count'], issue)
		if (!condition) return
		if (typeof condition.count !== 'number' || !Number.isInteger(condition.count) || condition.count < 0 || condition.count > APPROVAL_COUNT_MAX)
			issue('workspace.invalid_approval_rule', `${at}/count`, `count is a whole number from 0 to ${APPROVAL_COUNT_MAX}.`)
		if (kind === 'role' && !isFullUuid(condition.roleId))
			issue('workspace.invalid_approval_rule', `${at}/roleId`, 'roleId is the internal ID of a role (D124).')
	})
}

function partitionName(value: unknown, path: string, issue: Issue): boolean {
	if (isPartitionName(value)) return true
	issue('workspace.invalid_partition_name', path, `A Partition name is one line of 1–${PARTITION_NAME_MAX_LENGTH} characters without surrounding spaces.`)
	return false
}
