import { diagnostics } from '../logging/diagnostics'
import { AuditQueryError } from '../platform/accounts/audit'
import { AccountError } from '../platform/accounts/service'
import { APPROVAL_ERROR_HTTP_STATUS, ApprovalError } from '../platform/change-sets/approvals'
import { BRANCH_MERGE_ERROR_HTTP_STATUS, BranchMergeError } from '../platform/change-sets/branch-merges'
import { MERGE_ERROR_HTTP_STATUS, MergeError } from '../platform/change-sets/merge'
import { CHANGE_SET_ERROR_HTTP_STATUS, ChangeSetError } from '../platform/change-sets/store'
import { HANDOFF_ERROR_HTTP_STATUS, HandoffRequestError } from '../platform/handoff/context'
import { HandoffScopeError } from '../platform/handoff/expansion'
import { PROJECT_ERROR_HTTP_STATUS, ProjectError } from '../platform/projects/service'
import { PROJECT_STATE_HTTP_STATUS, ProjectStateError } from '../platform/projects/state'
import { TOKEN_ERROR_HTTP_STATUS, TokenError } from '../platform/projects/tokens'
import { REPOSITORY_ERROR_HTTP_STATUS, RepositoryError } from '../platform/repositories/store'
import { REVIEW_ERROR_HTTP_STATUS, ReviewError } from '../platform/reviews/threads'
import { SEMANTIC_BATCH_ERROR_HTTP_STATUS, SemanticBatchError } from '../platform/semantic/batch'
import { SemanticReadError } from '../platform/semantic/reads'
import { GHERKIN_EXPORT_ERROR_HTTP_STATUS, GherkinExportError } from '../platform/semantic/gherkin'
import { WORKSPACE_SETTINGS_ERROR_HTTP_STATUS, WorkspaceSettingsError } from '../platform/workspace/settings'
import { auditQueryErrorBody } from './audit-http'
import { ASSET_ERROR_HTTP_STATUS, AssetError } from './projects/assets'
import { FIXTURE_ERROR_HTTP_STATUS, FixtureError } from './projects/fixtures'
import { SEMANTIC_VIEW_ERROR_HTTP_STATUS, SemanticViewError } from './projects/semantic-views'
import { TOPIC_ERROR_HTTP_STATUS, TopicError } from './projects/topics'

/**
 * 專案服務的錯誤轉成回應的 body（HTTP 的 `/api/projects/:slug/*` 和 P0-17 的 MCP 工具共用）：同一個錯誤在兩個介面得到同一個
 * `code`、`message` 和 `diagnostics`，HTTP 另外用 `status` 當狀態碼。不認得的錯誤回傳 undefined，由呼叫端處理（HTTP 往外丟）。
 */
export type ProjectErrorReply = Readonly<{ status: number; body: Readonly<Record<string, unknown>> }>

export function projectErrorReply(error: unknown): ProjectErrorReply | undefined {
	if (error instanceof RepositoryError) {
		// G0 的錯誤（P0-09）：連線失敗時只帶分類，不帶 git 的原始輸出（D205：減少能拿來探測內網的資訊）；已經遮掉機密的
		// 輸出只寫進伺服器的 log。
		const status = REPOSITORY_ERROR_HTTP_STATUS[error.code] ?? 400
		if (error.detail !== undefined) diagnostics.warn(`specdesk: ${error.code} (${error.failure ?? 'unknown'}): ${error.detail}`)
		return {
			status,
			body: {
				status: status === 409 ? 'blocked' : 'invalid',
				code: error.code,
				message: error.message,
				...(error.failure !== undefined ? { failure: error.failure } : {}),
				diagnostics: [{ code: error.code, path: '/', message: error.message }],
			},
		}
	}
	if (error instanceof ProjectStateError) {
		const status = PROJECT_STATE_HTTP_STATUS[error.code]
		return { status, body: { status: 'blocked', code: error.code, message: error.message, diagnostics: [{ code: error.code, path: '/', message: error.message }] } }
	}
	if (error instanceof AuditQueryError) return { status: 400, body: auditQueryErrorBody(error) }
	if (error instanceof AccountError && error.code === 'account.not_found')
		return { status: 404, body: { status: 'invalid', code: 'project.account_not_found', message: error.message, diagnostics: [{ code: 'project.account_not_found', path: '/account', message: error.message }] } }
	if (error instanceof ChangeSetError) {
		// 變更集（P0-11）的錯誤：git 的輸出已經寫進 log，不進回應。
		const status = CHANGE_SET_ERROR_HTTP_STATUS[error.code]
		return { status, body: { status: status === 404 ? 'not_found' : status === 409 ? 'blocked' : 'invalid', code: error.code, message: error.message, diagnostics: [{ code: error.code, path: '/', message: error.message }] } }
	}
	if (error instanceof WorkspaceSettingsError) {
		// Workspace 設定（P0-15）：不合法的設定帶每一項的診斷。
		const status = WORKSPACE_SETTINGS_ERROR_HTTP_STATUS[error.code]
		return { status, body: { status: status === 404 ? 'not_found' : status === 409 ? 'blocked' : 'invalid', code: error.code, message: error.message, diagnostics: error.diagnostics.length > 0 ? error.diagnostics : [{ code: error.code, path: '/', message: error.message }] } }
	}
	if (error instanceof ApprovalError) {
		// 核准（P0-12）的錯誤。
		const status = APPROVAL_ERROR_HTTP_STATUS[error.code]
		return { status, body: { status: status === 404 ? 'not_found' : status === 403 || status === 409 ? 'blocked' : 'invalid', code: error.code, message: error.message, diagnostics: [{ code: error.code, path: '/', message: error.message }] } }
	}
	if (error instanceof MergeError) {
		// merge（P0-13）的錯誤：限制沒有通過時帶每一項的診斷；push、fetch 失敗只帶分類（D205），git 的輸出已經寫進 log。
		const status = MERGE_ERROR_HTTP_STATUS[error.code]
		return {
			status,
			body: {
				status: status === 403 || status === 409 ? 'blocked' : 'invalid',
				code: error.code,
				message: error.message,
				...(error.failure !== undefined ? { failure: error.failure } : {}),
				...(error.checksPending !== undefined ? { checksPending: error.checksPending } : {}),
				diagnostics: error.diagnostics.length > 0 ? error.diagnostics : [{ code: error.code, path: '/', message: error.message }],
			},
		}
	}
	if (error instanceof BranchMergeError) {
		// 分支模型（P0-14）的錯誤：限制沒有通過時帶每一項的診斷；同一組有開啟中的合併變更集時帶它的 ID；結果不明時帶記下的來源 commit；
		// push、fetch 失敗只帶分類（D205）。
		const status = BRANCH_MERGE_ERROR_HTTP_STATUS[error.code]
		return {
			status,
			body: {
				status: status === 403 || status === 409 ? 'blocked' : 'invalid',
				code: error.code,
				message: error.message,
				...(error.failure !== undefined ? { failure: error.failure } : {}),
				...(error.checksPending !== undefined ? { checksPending: error.checksPending } : {}),
				...(error.changeSetId !== undefined ? { changeSetId: error.changeSetId } : {}),
				...(error.recordedSourceCommit !== undefined ? { recordedSourceCommit: error.recordedSourceCommit } : {}),
				diagnostics: error.diagnostics.length > 0 ? error.diagnostics : [{ code: error.code, path: '/', message: error.message }],
			},
		}
	}
	if (error instanceof SemanticBatchError) {
		// 語意節點的批次寫入（P1-03）：每個問題一個診斷，位置對應請求（`/operations/<i>/…`、`/expectedRevisions/<id>`）。
		const status = SEMANTIC_BATCH_ERROR_HTTP_STATUS[error.code]
		return { status, body: { status: status === 404 ? 'not_found' : status === 409 ? 'blocked' : 'invalid', code: error.code, message: error.message, diagnostics: error.diagnostics } }
	}
	if (error instanceof SemanticReadError) {
		const status = error.code === 'semantic.node_not_found' ? 404 : error.code === 'semantic.unreadable_resource' || error.code === 'semantic.name_ambiguous' ? 409 : 400
		return { status, body: { status: status === 404 ? 'not_found' : status === 409 ? 'blocked' : 'invalid', code: error.code, message: error.message, diagnostics: [{ code: error.code, path: '/', message: error.message }] } }
	}
	if (error instanceof GherkinExportError) {
		// Gherkin 匯出（P1-06）：內容不合法時帶每一項的診斷。
		const status = GHERKIN_EXPORT_ERROR_HTTP_STATUS[error.code]
		return { status, body: { status: status === 404 ? 'not_found' : 'invalid', code: error.code, message: error.message, diagnostics: error.diagnostics.length > 0 ? error.diagnostics : [{ code: error.code, path: '/', message: error.message }] } }
	}
	if (error instanceof AssetError) {
		// Asset（P1-07）的錯誤。
		const status = ASSET_ERROR_HTTP_STATUS[error.code]
		return { status, body: { status: status === 404 ? 'not_found' : status === 409 ? 'blocked' : 'invalid', code: error.code, message: error.message, diagnostics: [{ code: error.code, path: '/', message: error.message }] } }
	}
	if (error instanceof FixtureError) {
		// 範例資料（P1-08）：內容不合法時帶每一項的診斷（位置相對於範例資料的內容）。
		const status = FIXTURE_ERROR_HTTP_STATUS[error.code]
		return { status, body: { status: status === 404 ? 'not_found' : status === 409 ? 'blocked' : 'invalid', code: error.code, message: error.message, diagnostics: error.diagnostics } }
	}
	if (error instanceof TopicError) {
		// 主題（P1-09）：內容不合法時帶每一項的診斷（位置相對於主題的內容）。
		const status = TOPIC_ERROR_HTTP_STATUS[error.code]
		return { status, body: { status: status === 404 ? 'not_found' : status === 409 ? 'blocked' : 'invalid', code: error.code, message: error.message, diagnostics: error.diagnostics } }
	}
	if (error instanceof ReviewError) {
		// Review 留言串（P1-10）的錯誤。
		const status = REVIEW_ERROR_HTTP_STATUS[error.code]
		return { status, body: { status: status === 404 ? 'not_found' : status === 403 || status === 409 ? 'blocked' : 'invalid', code: error.code, message: error.message, diagnostics: [{ code: error.code, path: '/', message: error.message }], ...(error.checksPending !== undefined ? { checksPending: error.checksPending } : {}) } }
	}
	if (error instanceof HandoffScopeError || error instanceof HandoffRequestError) {
		// 交接（W-03h1）的錯誤：範圍、來源、`uri` 和 `cursor`。
		const status = HANDOFF_ERROR_HTTP_STATUS[error.code]
		return { status, body: { status: status === 404 ? 'not_found' : status === 409 ? 'blocked' : 'invalid', code: error.code, message: error.message, diagnostics: [{ code: error.code, path: '/', message: error.message }, ...(error instanceof HandoffRequestError ? error.diagnostics ?? [] : [])], ...(error instanceof HandoffRequestError && error.checksPending !== undefined ? { checksPending: error.checksPending } : {}) } }
	}
	if (error instanceof SemanticViewError) {
		// Workbench 的語意規格畫面（W-03i1）：來源不對、找不到或暫時讀不到。
		const status = SEMANTIC_VIEW_ERROR_HTTP_STATUS[error.code]
		return { status, body: { status: status === 404 ? 'not_found' : status === 409 ? 'blocked' : 'invalid', code: error.code, message: error.message, diagnostics: [{ code: error.code, path: '/', message: error.message }] } }
	}
	if (error instanceof TokenError) {
		const status = TOKEN_ERROR_HTTP_STATUS[error.code] ?? 400
		return { status, body: { status: status === 403 ? 'blocked' : status === 404 ? 'not_found' : 'invalid', code: error.code, message: error.message, diagnostics: [{ code: error.code, path: '/', message: error.message }] } }
	}
	if (!(error instanceof ProjectError)) return undefined
	const status = PROJECT_ERROR_HTTP_STATUS[error.code] ?? 400
	return {
		status,
		body: {
			status: status === 403 || status === 409 ? 'blocked' : status === 404 ? 'not_found' : 'invalid',
			code: error.code,
			...(error.code === 'auth.scope_denied' ? { requiredKeys: error.requiredKeys } : {}),
			message: error.message,
			diagnostics: [{ code: error.code, path: '/', message: error.message }],
		},
	}
}
