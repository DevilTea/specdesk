import type { Diagnostic } from '../../domain/validation'
import type { ValidationDiagnostic, WorkspaceIndexConfig } from '../../platform/derived-index/index'
import { SnapshotReadError } from '../../platform/derived-index/snapshot'
import { blocksMerge, summarizeValidation, validateDerivedIndex, type ValidationSummary } from '../../platform/derived-index/validate'
import type { ProjectActor } from '../../platform/projects/service'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import type { ChangeSetService } from './change-sets'

/**
 * 衍生索引的驗證接到合併前限制和讀取的地方（P1-04）。
 *
 * - **合併前限制**（22 §3「merge 之後的結果通過全部驗證」；變更集的 merge 和合併變更集在 `merge.ts`，分支合併在
 *   `branch-merges.ts`）：{@link workspaceValidationDiagnostics} 把 `error` 等級的診斷變成合併前限制的一項（`merge.invalid_result`
 *   或 `branch_merge.invalid_result`，後面接每一筆診斷，Workbench 的清單照診斷碼顯示）；`warning` 不擋，merge 成功時放在回應裡；
 *   `advisory` 不回傳（P1-16 的 `readiness.advisory` 從讀取的地方拿）。Git 讀不到 merge 的結果時 fail closed。
 * - **讀取**（24 §1 的 `validate`；MCP 的 `validate_change_set`、Workbench 的 HTTP）：{@link WorkspaceValidationService.validate} 在
 *   變更集的 worktree 上建索引、驗證，回傳全部的診斷和每個等級的數量。這裡沒有和目標分支比對內嵌節點 ID（那是 merge 前的檢查，
 *   merge 時一定會做）。之後的交接和 `readiness`（P1-16）從這裡取。
 */

export type MergeValidationOutcome = Readonly<{ blocking: readonly Diagnostic[]; warnings: readonly ValidationDiagnostic[] }>

/** merge 的回應最多列出幾筆 error、幾筆 warning；其餘合成一筆 `validation.more_diagnostics`（帶總數），完整的清單用 `validate` 讀。 */
export const MERGE_DIAGNOSTIC_LIST_LIMIT = 100

function limited(list: readonly ValidationDiagnostic[], level: 'error' | 'warning'): readonly ValidationDiagnostic[] {
	if (list.length <= MERGE_DIAGNOSTIC_LIST_LIMIT) return list
	return [...list.slice(0, MERGE_DIAGNOSTIC_LIST_LIMIT), { level, code: 'validation.more_diagnostics', path: '/', message: `${list.length - MERGE_DIAGNOSTIC_LIST_LIMIT} more ${level === 'error' ? 'errors' : 'warnings'} are not listed (${list.length} in all); read them with validate.` }]
}

export async function workspaceValidationDiagnostics(input: Readonly<{ code: string; config: WorkspaceIndexConfig; read: (config: WorkspaceIndexConfig) => Promise<readonly ValidationDiagnostic[]> }>): Promise<MergeValidationOutcome> {
	let diagnostics: readonly ValidationDiagnostic[]
	try { diagnostics = await input.read(input.config) }
	catch (error) {
		if (!(error instanceof SnapshotReadError)) throw error
		return { blocking: [{ code: input.code, path: '/', message: `The result of the merge could not be read from Git to validate it (${error.message}).` }], warnings: [] }
	}
	const errors = blocksMerge(diagnostics)
	const warnings = limited(diagnostics.filter(item => item.level === 'warning'), 'warning')
	if (errors.length === 0) return { blocking: [], warnings }
	const shown = errors.slice(0, 3).map(item => `${item.code} ${item.file ?? ''}${item.path === '/' ? '' : item.path}`.trim()).join('; ')
	return {
		blocking: [{ code: input.code, path: '/', message: `The result of the merge does not pass validation: ${errors.length} problem(s) (${shown}${errors.length > 3 ? '; …' : ''}); fix them in a change set first (22 §3, D110).` }, ...limited(errors, 'error')],
		warnings,
	}
}

export type WorkspaceValidationReport = Readonly<{
	diagnostics: readonly ValidationDiagnostic[]
	summary: ValidationSummary
	/** 有 `error` 等級的診斷：merge 會被擋（merge 時另外和目標分支比對內嵌節點 ID）。 */
	mergeBlocked: boolean
}>

export type WorkspaceValidationService = Readonly<{
	validate(idOrSlug: string, changeSetId: string, actor: ProjectActor): Promise<WorkspaceValidationReport>
}>

export function createWorkspaceValidationService(options: Readonly<{ changeSets: () => ChangeSetService; config?: WorkspaceIndexConfig }>): WorkspaceValidationService {
	return Object.freeze({
		async validate(idOrSlug: string, changeSetId: string, actor: ProjectActor): Promise<WorkspaceValidationReport> {
			const index = await options.changeSets().read(idOrSlug, changeSetId, actor, reader => reader.derivedIndex(options.config ?? PRODUCT_WORKSPACE_INDEX))
			const diagnostics = await validateDerivedIndex(index)
			const summary = summarizeValidation(diagnostics)
			return { diagnostics, summary, mergeBlocked: summary.errors > 0 }
		},
	})
}
