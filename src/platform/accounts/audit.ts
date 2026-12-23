import type { Kysely } from 'kysely'

import { generateUuidV7 } from '../../domain/uuid-v7'
import type { PlatformSchema } from '../database/schema'
import { PROJECT_TOKEN_SCAN_PATTERN, SESSION_COOKIE_SCAN_PATTERN, SETUP_TOKEN_SCAN_PATTERN } from './secrets'

/**
 * 平台層級的 audit log 和專案的操作紀錄（P0-05、P0-16；22 §4、29 §2、§3、§7、§8；D72、D128、D187、D195、D206、D207）：
 * 同一個 `audit_log` 表格，和造成它的資料變更在同一個交易裡 commit。`scope` 是 `platform` 或 `project`。第一版不清理
 * （D207）：專案的紀錄留到專案刪除，平台的紀錄一直保留。
 *
 * **平台層級**（`scope` 是 `platform`；平台管理員在 `GET /api/platform/audit` 讀，CLI 的 `specdesk account audit`，
 * 22 §4〔推得：D117、D122〕）：
 * - 帳號（P0-05）：`account.created`（同時產生第一個設定連結）、`account.setup_link_regenerated`（舊連結、密碼和既有
 *   session 一起作廢，D187）、`account.password_set`（拿著設定連結的人）、`account.deactivated`、`account.restored`
 *   （D187）、`account.admin_granted`、`account.admin_revoked`、`account.updated`（顯示名稱或 email，只記改了哪些欄位）。
 * - 專案（P0-06，帶 `project_id`，29 §2、§7）：`project.created`、`project.admin_assigned`（平台管理員把自己或別人加成
 *   專案管理）、`project.archived`、`project.unarchived`、`project.delete_started`（刪除可能停在中途，開始時先記）、
 *   `project.deleted`。專案自己的操作紀錄在刪除時跟著刪掉，所以刪除記在這一層（29 §7）。
 * - 寫入和 merge 被拒的計數表（D283、D456 (3)、D480）：`project.rejection_backfill_applied`（CLI 把轉移紀錄回填進某個專案的計數；
 *   `details.backfill` 是回填的名稱，`rows`、`rejections` 是列數和被拒的次數）。
 *
 * **專案層級**（`scope` 是 `project`；所有成員和這個專案的 token 在 `GET /api/projects/:slug/audit` 讀，平台管理員要先
 * 加進專案，22 §4〔推得：D117、D122〕；刪除專案時跟著刪掉）：
 * - 成員和職責（22 §1.1、§4）：`project.member_added`、`project.member_removed`、`project.member_roles_changed`、
 *   `project.role_created`、`project.role_updated`、`project.role_deleted`。平台管理員指派專案管理（29 §2）在平台這一層
 *   記 `project.admin_assigned`，在專案這一層也記成員的變更（`details.adminAssignment`），專案的成員看得到誰
 *   加進了專案。停用和恢復帳號讓那個人在每個專案的成員關係失效、回來（29 §2）：`project.member_deactivated`、
 *   `project.member_reactivated`。
 * - 狀態（29 §8：每個狀態的轉換都記）：`project.created`（進入「設定中」）、`project.state_changed`（`details.from`、
 *   `details.to` 是 29 §8 的狀態名稱；因為認證失敗而進入「認證失效」時 `details.failure` 是失敗的分類，D202、D205）。
 *   封存和解除封存另外記在平台這一層。
 * - token（22 §1.2，P0-07）：`project.token_created`、`project.token_updated`（D198）、`project.token_revoked`
 *   （`details.reason`：`owner`、`project_admin`（D200）、`cli`、`max_lifetime`（D199）、`member_removed`、
 *   `account_deactivated`）。`details` 有 token 的內部 ID、當時的名稱（`name`；改名時另外有 `previousName`，22 §4
 *   〔推得：§1.2〕）、類型、擁有者、職責、範圍和到期時間，沒有 token 字串或雜湊。
 * - G0 和 fetch（23 §2、§6，P0-09）：`project.repository_configured`、`project.credential_set`（只有種類和指紋）、
 *   `project.repository_verified`；定期 fetch 讀到遠端換了預設分支（23 §2〔推得：D166〕）記
 *   `project.default_branch_changed`；資料目錄裡的 clone 遺失、重新 clone（23 §6）記 `project.recloned`。定期 fetch 的
 *   暫時性錯誤（D202）只記轉換：開始失敗記 `project.fetch_failing`（`details.failure` 是分類），恢復記
 *   `project.fetch_recovered`，不是每次重試都記（22 §4〔推得：D202〕）。
 *
 * **之後的工作項目要記的事件**：名稱由各工作項目自己定，加進 {@link AuditAction}，用 {@link recordProjectOperation} 在造成
 * 它的交易裡寫，錯誤用 {@link auditErrorSummary}。22 §4 和 23 要求的有：
 * - 變更集（P0-11）：開啟、每次內容寫入（D86；D178 要記得每個人寫過哪些分類）、改標題、標成可以審查（D145）、同步
 *   （D133）、衝突（D176）、改目標（D182）、放棄（23 §3）、從遠端備份還原（D184）、備份不在時內容丟失（D208）。
 * - 核准（P0-12）：核准和核准作廢（D124、D177、D182）。
 * - merge（P0-13）：merge 本身產生 commit，核准紀錄在 trailer（D128）。「退回」要記：push 被遠端拒絕，或合併前的限制
 *   擋下，變更集維持開啟（D206；只帶診斷碼和分類，D205）；以遠端 Git 為準的復原把變更集標成已 merge（D183）；認證失敗
 *   時用 `ProjectService.markCredentialsFailedIf` 進入「認證失效」（`details.failure`）。
 * - 封存流程的歸檔 merge（27 §4、D185）：commit 的 trailer 標明系統歸檔，操作紀錄也要記。
 * - 分支模型（P0-14）：建立長期分支（推一個 ref，不產生 commit，D180）、分支合併被擋下。
 * - P0-15 初始化變更集 merge 之後的「未初始化」→「正常」由 `ProjectService.markInitialized` 記成 `project.state_changed`。
 *
 * P0-11 記下的事件（專案層級，`target` 是變更集）：`change_set.opened`、`change_set.title_changed`、
 * `change_set.marked_ready`、`change_set.written`、`change_set.synced`、`change_set.retargeted`、`change_set.abandoned`、
 * `change_set.restored`、`change_set.recovered`、`change_set.content_lost`（D208）、`change_set.backup_diverged`（遠端的備份
 * 不是這次要推的 commit 的祖先，或重建時是外來的備份；停止備份）、`change_set.backup_overwritten`（由人決定用本機的內容重新
 * 備份）、`change_set.local_stale`（本機的資料比資料庫舊，改從遠端備份重建）、`change_set.worktree_kept`（舊的 worktree 或
 * 資料庫沒有的變更集搬到旁邊保留）（見 `src/platform/change-sets/store.ts`）。
 *
 * P0-12 記下的事件（專案層級，`target` 是變更集，見 `src/platform/change-sets/approvals.ts`）：`change_set.approved`（勾選的
 * 職責和當時的名稱、寫入序號和目標世代、這次核准算進的分類；`replaced` 是取代自己先前的核准）、`change_set.approval_withdrawn`
 * （核准人撤回自己的核准）、`change_set.approvals_invalidated`（寫入、解衝突、崩潰後補齊、重建或改目標讓核准全部作廢，
 * `details.reason` 是原因，`approvers` 是被作廢的核准人，D124、D182）。
 *
 * P0-13 記下的事件（專案層級，`target` 是變更集，見 `src/server/projects/merge.ts`）：`change_set.merged`（squash commit、目標
 * 分支、寫入序號；`recovered` 是崩潰或 push 結果不明之後照遠端 Git 補記的，D183）、`change_set.merge_refused`（「退回」，
 * D206：合併前的限制擋下或 push 被遠端拒絕，`details.reason` 和診斷碼）、`change_set.merge_unconfirmed`（push 的結果不明，
 * 帶失敗的分類）、`change_set.merge_pending_cleared`（之後確定那次 push 沒有進到目標分支）、`change_set.merge_claim_unverified`
 * （目標分支上自稱是這個變更集的 merge、簽章驗不過，不採用）、`change_set.merge_claim_dismissed`（人確認不是這個變更集的 merge 而解除，D218）、
 * `change_set.merge_wait_started`、`change_set.merge_wait_cancelled`、`change_set.merge_wait_stopped`（「算完後 merge」開始等、有人取消、沒有 merge 就停下來，D506）。
 *
 * P0-14 記下的事件（專案層級，見 `src/server/projects/branch-merges.ts`）：`branch_merge.merged`（分支合併的 merge commit、來源和
 * 目的、來源 commit；`recovered` 是崩潰或結果不明之後照遠端 Git 補記的，〔推得：D183〕）、`branch_merge.refused`（「退回」，D206：
 * 合併前的限制擋下或 push 被遠端拒絕）、`branch_merge.unconfirmed`（push 的結果不明）、`branch_merge.pending_cleared`（之後確定那次
 * push 沒有進到目的分支），`target` 是分支合併的紀錄；`branch.created`（建立長期分支，來源和 commit，`target` 是分支）。合併
 * 變更集的建立記成 `change_set.opened`（`details.kind` 是 `merge-change-set`）。
 *
 * P1-11 記下的事件（專案層級，`actor` 是 `system`，`target` 是歸檔分支，見 `src/server/projects/review-archive.ts`）：`review.archived`
 * （系統歸檔落地：commit、留言串和刪除標記的數量，27 §4 第 5 點）、`review.archive_held`（違反歸檔的條件、沒有自動 merge 的留言串和
 * 診斷碼，需要人處理）、`review.archive_failed`（這一次沒有歸檔：push 被拒絕、結果不明、fetch 失敗等，下一次再試）。管理者標記刪除別人的
 * 訊息時記 `review.message_deleted`（`actor` 是刪的人，`target` 是留言串，`details` 是位置和原本寫的人，D292），刪別人的 Decision 時記
 * `review.decision_deleted`（D298）。都不記內容。
 *
 * **不記的**：登入成功或失敗（D195，失敗交給頻率限制）；登出和 session 到期；平台設定的修改（29 §4：環境變數，改了
 * 要重新啟動，不進 audit log）；fetch 每一次的重試（只記失敗和恢復的轉換）。
 *
 * **身分**：`actor_kind` 是 `account`、`cli`（主機上的 CLI，`actor_label` 是作業系統的使用者名稱，D193）、`anonymous`
 * （拿著設定連結的人）或 `system`（服務自己，例如定期 fetch、最長效期的撤銷）。透過專案的 token 操作時是 token 的擁有者
 * （`actor_account_id`），另外記下 token 的 ID、類型和（專案層級的紀錄）當時的名稱（`actor_token_id`、
 * `actor_token_type`、`actor_token_name`；`actor_label` 照舊是 `token:<id>`），查詢時照 D129、22 §1.2 分成「某人的
 * Agent（token 名稱）」和「某人本人，透過 token 名稱」。
 *
 * **不放機密**：`details` 不放權杖、密碼、私鑰、雜湊、Git 認證，也不放 git 的原始輸出（D205；錯誤只記代碼和分類，見
 * {@link auditErrorSummary}）。寫入時另外把看起來像機密的字串遮掉（{@link sanitizeAuditDetails}），名稱這類使用者
 * 輸入的文字萬一貼了 token 也不會落地；欄位名稱是機密的（例如 `token`、`password`、`apiKey`）一律拒絕，那是程式的錯誤。
 */
export type AuditActor
	= | Readonly<{
		kind: 'account'
		accountId: string
		/**
		 * 透過專案的 token 操作時（P0-07，22 §1.2 的〔推得：D123〕）：token 和它這次請求有效的權限。專案服務的授權用這組
		 * 權限（不是帳號的全部權限），audit log 記下 token 的 ID、類型和當時的名稱。
		 */
		via?: Readonly<{ tokenId: string; projectId: string; permissions: readonly string[] }>
	}>
		| Readonly<{ kind: 'cli'; label: string }>
		| Readonly<{ kind: 'anonymous' }>
		| Readonly<{ kind: 'system' }>

export type AuditAction
	= | 'account.created'
		| 'account.setup_link_regenerated'
		| 'account.password_set'
		| 'account.deactivated'
		| 'account.restored'
		| 'account.admin_granted'
		| 'account.admin_revoked'
		| 'account.updated'
		| 'project.created'
		| 'project.admin_assigned'
		| 'project.archived'
		| 'project.unarchived'
		| 'project.delete_started'
		| 'project.deleted'
		| 'project.rejection_backfill_applied'
		| 'project.member_added'
		| 'project.member_removed'
		| 'project.member_roles_changed'
		| 'project.member_deactivated'
		| 'project.member_reactivated'
		| 'project.role_created'
		| 'project.role_updated'
		| 'project.role_deleted'
		| 'project.state_changed'
		| 'project.token_created'
		| 'project.token_revoked'
		| 'project.token_updated'
		| 'project.repository_configured'
		| 'project.credential_set'
		| 'project.repository_verified'
		| 'project.default_branch_changed'
		| 'project.recloned'
		| 'project.fetch_failing'
		| 'project.fetch_recovered'
		| 'change_set.opened'
		| 'change_set.title_changed'
		| 'change_set.marked_ready'
		| 'change_set.written'
		| 'change_set.synced'
		| 'change_set.retargeted'
		| 'change_set.abandoned'
		| 'change_set.restored'
		| 'change_set.recovered'
		| 'change_set.content_lost'
		| 'change_set.backup_diverged'
		| 'change_set.backup_overwritten'
		| 'change_set.local_stale'
		| 'change_set.worktree_kept'
		| 'change_set.approved'
		| 'change_set.approval_withdrawn'
		| 'change_set.approvals_invalidated'
		| 'change_set.merged'
		| 'change_set.merge_refused'
		| 'change_set.merge_unconfirmed'
		| 'change_set.merge_pending_cleared'
		| 'change_set.merge_claim_unverified'
		| 'change_set.merge_claim_dismissed'
		| 'change_set.merge_wait_started'
		| 'change_set.merge_wait_cancelled'
		| 'change_set.merge_wait_stopped'
		| 'branch_merge.merged'
		| 'branch_merge.refused'
		| 'branch_merge.unconfirmed'
		| 'branch_merge.pending_cleared'
		| 'branch.created'
		| 'review.archived'
		| 'review.archive_held'
		| 'review.archive_failed'
		| 'review.message_deleted'
		| 'review.decision_deleted'

/** 紀錄屬於平台還是某個專案（`audit_log.scope`）。 */
export type AuditScope = 'platform' | 'project'

export type AuditDetailValue = string | number | boolean | null | readonly string[]
export type AuditDetails = Readonly<Record<string, AuditDetailValue>>

export type AuditEventInput = Readonly<{
	actor: AuditActor
	action: AuditAction
	target?: Readonly<{ kind: string; id: string }>
	details?: AuditDetails
	/** 預設是 `platform`。`project` 時一定要有 `projectId`。 */
	scope?: AuditScope
	/** 相關的專案（平台層級的專案事件也帶）。 */
	projectId?: string
}>

export type AuditEventActor = Readonly<{
	kind: string
	accountId: string | null
	/** CLI 時是作業系統的使用者名稱；透過 token 時是 `token:<id>`。 */
	label: string | null
	/** 帳號目前的帳號名稱和顯示名稱（帳號還在時）。 */
	username: string | null
	displayName: string | null
	/**
	 * 透過專案的 token 操作時（D129、22 §1.2）：`type` 是 `agent`（「某人的 Agent（名稱）」）或 `personal`（「某人本人，
	 * 透過名稱」）；`name` 是 token 目前的名稱，只在專案的操作紀錄裡給（名稱是專案的資料，也可能透露用途，平台的
	 * audit log 不給），token 已經刪掉時是 null；`recordedName` 是這筆紀錄寫入當時的名稱（22 §4〔推得：§1.2〕），P0-16 之前的
	 * 紀錄是 null。
	 */
	token: Readonly<{ id: string; type: string | null; name?: string | null; recordedName?: string | null }> | null
}>

export type AuditEvent = Readonly<{
	id: string
	occurredAt: string
	scope: string
	projectId: string | null
	actor: AuditEventActor
	action: string
	target: Readonly<{ kind: string; id: string }> | null
	details: Readonly<Record<string, unknown>> | null
}>

// ---- 寫入 ----

/**
 * 欄位名稱本身就是機密的：這些名稱不能出現在 `details`（程式的錯誤）。比對前轉小寫、去掉 `_` 和 `-`，所以 `api_key`、
 * `apiKey`、`API-KEY` 一樣。`secret`、`credential`、`password` 開頭的一律算。
 */
const SECRET_DETAIL_KEY = /^(?:secret.*|credential.*|password.*|passwd|passphrase|privatekey|token|tokenvalue|apikey|accesstoken|refreshtoken|sessioncookie|setuptoken|sealedsecret|cookie|authorization)$/u

/** {@link SECRET_DETAIL_KEY} 比對用的欄位名稱。 */
const normalizedKey = (key: string) => key.toLowerCase().replace(/[_-]/gu, '')

/**
 * 看起來像機密的字串（{@link sanitizeAuditDetails}），換成 `<redacted>`。只遮「長得像憑證」或「出現在憑證的位置」的文字，
 * 一般的名稱和說明照樣記下（例如 `Bearer Analytics Platform` 這種名稱不遮）。
 */
const SECRET_TEXT_PATTERNS: readonly (readonly [RegExp, string])[] = Object.freeze([
	[PROJECT_TOKEN_SCAN_PATTERN, '<redacted>'],
	[SETUP_TOKEN_SCAN_PATTERN, '<redacted>'],
	[SESSION_COOKIE_SCAN_PATTERN, '<redacted>'],
	// PEM 和 OpenSSH 的私鑰：從開頭到結尾（沒有結尾時到字串結束）。
	[/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu, '<redacted>'],
	// URL 裡的帳號密碼（`https://user:token@host`）。
	[/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]*@/giu, '$1<redacted>@'],
	// `Authorization:` 後面的值，不論是哪一種 scheme（`Bearer`、`Basic`、`token`）。
	[/\b(authorization["']?\s*[:=]\s*["']?(?:(?:bearer|basic|token)\s+)?)[^\s"',;}]+/giu, '$1<redacted>'],
	// 憑證的位置：`password=`、`token:`、URL 查詢的 `access_token=` 這類 key 後面的值（包括 Gitea 的 40 個十六進位字元）。
	[/\b((?:access[_-]?token|refresh[_-]?token|private[_-]?token|id[_-]?token|api[_-]?key|client[_-]?secret|secret|token|password|passwd|pwd)["']?\s*[=:]\s*["']?)[^\s&"',;}<]+/giu, '$1<redacted>'],
	// 單獨出現的 `Bearer <值>`：只有值長得像憑證（20 個字元以上、沒有空白、同時有數字和字母）才遮。
	[/\b(bearer\s+)(?=[\w.~+/=-]*\d)(?=[\w.~+/=-]*[A-Za-z])[\w.~+/=-]{20,}/giu, '$1<redacted>'],
	// 常見平台 token 的形狀（GitHub、GitLab）。
	[/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{20,})/gu, '<redacted>'],
])

function redactSecretText(text: string): string {
	let redacted = text
	for (const [pattern, replacement] of SECRET_TEXT_PATTERNS) redacted = redacted.replace(pattern, replacement)
	return redacted
}

/**
 * 寫入前檢查 `details`：欄位名稱是機密的（{@link SECRET_DETAIL_KEY}）而且值是文字時丟出錯誤，字串裡看起來像機密的部分換成
 * `<redacted>`。名稱、標題這類使用者輸入的文字照樣記下，只有像機密的那一段被遮掉。
 */
export function sanitizeAuditDetails(details: AuditDetails): AuditDetails {
	const sanitized: Record<string, AuditDetailValue> = {}
	for (const [key, value] of Object.entries(details)) {
		// 只看文字的值：布林和數字（例如 `passwordCleared: true`）帶不了機密。
		if ((typeof value === 'string' || Array.isArray(value)) && SECRET_DETAIL_KEY.test(normalizedKey(key))) throw new Error(`The audit detail ${JSON.stringify(key)} names a secret; audit details never carry secrets.`)
		sanitized[key] = typeof value === 'string' ? redactSecretText(value) : Array.isArray(value) ? (value as readonly string[]).map(item => redactSecretText(item)) : value
	}
	return sanitized
}

/**
 * 錯誤在 audit log 和回應裡的樣子（D205）：錯誤代碼和失敗的分類，例如 `repository.write_failed (auth)`。代碼是錯誤的
 * `code`（沒有的話是自訂錯誤類別的名稱），分類是 `failure`（git 的失敗分類）或 `reason`（git 執行結果的原因）；兩者都
 * 沒有時記成 `unexpected_error`。錯誤訊息可能帶 git 的原始輸出（主機、路徑、內網的資訊），只寫進伺服器的 log。
 */
export function auditErrorSummary(error: unknown): string {
	if (typeof error !== 'object' || error === null) return 'unexpected_error'
	const { code, failure, reason, name } = error as { code?: unknown; failure?: unknown; reason?: unknown; name?: unknown }
	// 代碼：錯誤的 `code`（例如 `repository.write_failed`、Node 的 `ENOENT`）；沒有的話用自訂錯誤類別的名稱。
	const label = typeof code === 'string' && /^[\w.-]{1,80}$/u.test(code)
		? code
		: typeof name === 'string' && name !== 'Error' && /^[A-Z]\w{0,60}Error$/u.test(name) ? name : undefined
	// 分類：git 的失敗分類（`failure`，例如 `auth`、`network`），或 git 執行結果的原因（`reason`，例如 `timeout`）。
	const classValue = typeof failure === 'string' ? failure : typeof reason === 'string' ? reason : undefined
	const kind = classValue !== undefined && /^\w{1,40}$/u.test(classValue) ? classValue : undefined
	const summary = label ?? 'unexpected_error'
	return kind !== undefined ? `${summary} (${kind})` : summary
}

/** 在 `executor`（通常是一個交易）裡記一筆事件。 */
export async function recordAudit(executor: Kysely<PlatformSchema>, event: AuditEventInput, now: number): Promise<void> {
	if (event.scope === 'project' && event.projectId === undefined) throw new Error('A project-scoped audit event needs a project ID.')
	const details = event.details ? sanitizeAuditDetails(event.details) : undefined
	const via = event.actor.kind === 'account' ? event.actor.via : undefined
	// token 的類型建立後不能改，寫入當時記下（D129）：專案刪掉、token 那一列不在之後，平台層級的紀錄照樣分得出來。
	// 專案層級的紀錄另外記下當時的名稱（22 §4〔推得：§1.2〕）；名稱是專案的資料，平台層級的紀錄不記。
	const token = via ? await executor.selectFrom('project_tokens').select(['type', 'name']).where('id', '=', via.tokenId).executeTakeFirst() : undefined
	const scope = event.scope ?? 'platform'
	await executor.insertInto('audit_log').values({
		id: generateUuidV7(),
		occurred_at: now,
		scope,
		project_id: event.projectId ?? null,
		actor_kind: event.actor.kind,
		actor_account_id: event.actor.kind === 'account' ? event.actor.accountId : null,
		actor_label: event.actor.kind === 'cli' ? event.actor.label : via ? `token:${via.tokenId}` : null,
		// 只有透過 token 時才寫這幾欄（沒寫的就是 null）。
		...(via ? { actor_token_id: via.tokenId, actor_token_type: token?.type ?? null, actor_token_name: scope === 'project' && token ? redactSecretText(token.name) : null } : {}),
		action: event.action,
		target_kind: event.target?.kind ?? null,
		target_id: event.target?.id ?? null,
		details: details ? JSON.stringify(details) : null,
	}).execute()
}

/**
 * 記一筆專案的操作紀錄（P0-11 之後的工作項目用，事件名稱加進 {@link AuditAction}）：在造成它的交易裡呼叫，和資料
 * 變更一起 commit。等於 `scope: 'project'` 的 {@link recordAudit}。
 */
export function recordProjectOperation(executor: Kysely<PlatformSchema>, event: Omit<AuditEventInput, 'scope' | 'projectId'> & Readonly<{ projectId: string }>, now: number): Promise<void> {
	return recordAudit(executor, { ...event, scope: 'project' }, now)
}

// ---- 查詢 ----

export const AUDIT_DEFAULT_LIMIT = 100
export const AUDIT_MAX_LIMIT = 1000
/** 一次查詢最多指定幾個事件名稱。 */
export const AUDIT_MAX_ACTIONS = 32

export type AuditQuery = Readonly<{
	/** 預設是 `platform`。 */
	scope?: AuditScope
	projectId?: string
	/** 只列這些事件（完全相符）。 */
	actions?: readonly string[]
	/** 只列這個帳號做的（包括透過它的 token）。 */
	actorAccountId?: string
	/** 只列透過這個 token 做的。 */
	actorTokenId?: string
	targetKind?: string
	targetId?: string
	/** 這個時間（毫秒）之後，包含。 */
	since?: number
	/** 這個時間（毫秒）之前，不包含。 */
	until?: number
	/** 上一頁的 `nextCursor`。 */
	cursor?: string
	/** 1 到 {@link AUDIT_MAX_LIMIT}，預設 {@link AUDIT_DEFAULT_LIMIT}。 */
	limit?: number
	/** 給 token 目前的名稱（專案的操作紀錄）。 */
	includeTokenNames?: boolean
}>

export type AuditPage = Readonly<{
	/** 新的在前。 */
	events: readonly AuditEvent[]
	/** 還有更舊的紀錄時，下一頁的游標；沒有時是 null。 */
	nextCursor: string | null
}>

/** 查詢條件不合法（HTTP 400）：`audit.invalid_cursor` 是不認得的游標，`audit.invalid_query` 是其他條件（`parameter` 指出哪一個）。 */
export class AuditQueryError extends Error {
	readonly code: 'audit.invalid_cursor' | 'audit.invalid_query'
	readonly parameter: string

	constructor(code: 'audit.invalid_cursor' | 'audit.invalid_query', parameter: string, message: string) {
		super(message)
		this.name = 'AuditQueryError'
		this.code = code
		this.parameter = parameter
	}
}

/** 游標：最後一筆的時間和 ID（依時間、再依 ID 倒序），base64url。內容不是介面的一部分。 */
function encodeCursor(occurredAt: number, id: string): string {
	return Buffer.from(`${occurredAt}.${id}`, 'utf8').toString('base64url')
}

function decodeCursor(cursor: string): Readonly<{ occurredAt: number; id: string }> {
	const match = cursor.length <= 200 && /^[\w-]+$/u.test(cursor) ? /^(\d{1,16})\.([0-9a-z-]{1,64})$/u.exec(Buffer.from(cursor, 'base64url').toString('utf8')) : null
	if (!match) throw new AuditQueryError('audit.invalid_cursor', 'cursor', 'The cursor is not one this server returned; start from the first page.')
	return { occurredAt: Number(match[1]), id: match[2]! }
}

/**
 * `audit_log as l` 的欄位。寫成常數，查詢裡的 `where(…)` 不會帶 `'表格.欄位'` 這種長得像診斷碼的字串
 * （`tests/workbench-i18n-guard.test.ts` 掃描伺服器送出的代碼）。
 */
const L = Object.freeze({
	id: 'l.id',
	occurredAt: 'l.occurred_at',
	scope: 'l.scope',
	projectId: 'l.project_id',
	action: 'l.action',
	actorAccountId: 'l.actor_account_id',
	actorTokenId: 'l.actor_token_id',
	targetKind: 'l.target_kind',
	targetId: 'l.target_id',
} as const)

/** 依時間倒序列出事件，可以篩選、分頁（`nextCursor`）。 */
export async function queryAudit(db: Kysely<PlatformSchema>, query: AuditQuery = {}): Promise<AuditPage> {
	const limit = Math.min(Math.max(Math.trunc(query.limit ?? AUDIT_DEFAULT_LIMIT), 1), AUDIT_MAX_LIMIT)
	let select = db.selectFrom('audit_log as l')
		.leftJoin('accounts as a', 'a.id', 'l.actor_account_id')
		.leftJoin('project_tokens as t', 't.id', 'l.actor_token_id')
		.select([
			'l.id', 'l.occurred_at', 'l.scope', 'l.project_id', 'l.actor_kind', 'l.actor_account_id', 'l.actor_label', 'l.actor_token_id', 'l.actor_token_type', 'l.actor_token_name as actor_token_recorded_name',
			'l.action', 'l.target_kind', 'l.target_id', 'l.details', 'a.username as actor_username', 'a.display_name as actor_display_name', 't.name as actor_token_name',
		])
		.where(L.scope, '=', query.scope ?? 'platform')
	if (query.projectId !== undefined) select = select.where(L.projectId, '=', query.projectId)
	if (query.actions !== undefined) select = query.actions.length === 0 ? select.where(L.id, 'is', null) : select.where(L.action, 'in', [...query.actions])
	if (query.actorAccountId !== undefined) select = select.where(L.actorAccountId, '=', query.actorAccountId)
	if (query.actorTokenId !== undefined) select = select.where(L.actorTokenId, '=', query.actorTokenId)
	if (query.targetKind !== undefined) select = select.where(L.targetKind, '=', query.targetKind)
	if (query.targetId !== undefined) select = select.where(L.targetId, '=', query.targetId)
	if (query.since !== undefined) select = select.where(L.occurredAt, '>=', query.since)
	if (query.until !== undefined) select = select.where(L.occurredAt, '<', query.until)
	if (query.cursor !== undefined) {
		const after = decodeCursor(query.cursor)
		select = select.where(eb => eb.or([eb(L.occurredAt, '<', after.occurredAt), eb.and([eb(L.occurredAt, '=', after.occurredAt), eb(L.id, '<', after.id)])]))
	}
	const rows = await select.orderBy(L.occurredAt, 'desc').orderBy(L.id, 'desc').limit(limit + 1).execute()
	const page = rows.slice(0, limit)
	const last = page.at(-1)
	return Object.freeze({
		events: Object.freeze(page.map(row => Object.freeze({
			id: row.id,
			occurredAt: new Date(Number(row.occurred_at)).toISOString(),
			scope: row.scope,
			projectId: row.project_id,
			actor: Object.freeze({
				kind: row.actor_kind,
				accountId: row.actor_account_id,
				label: row.actor_label,
				username: row.actor_username ?? null,
				displayName: row.actor_display_name ?? null,
				token: row.actor_token_id === null
					? null
					: Object.freeze({ id: row.actor_token_id, type: row.actor_token_type, ...(query.includeTokenNames ? { name: row.actor_token_name ?? null, recordedName: row.actor_token_recorded_name } : {}) }),
			}),
			action: row.action,
			target: row.target_kind !== null && row.target_id !== null ? Object.freeze({ kind: row.target_kind, id: row.target_id }) : null,
			details: row.details === null ? null : JSON.parse(row.details) as Record<string, unknown>,
		}))),
		nextCursor: rows.length > limit && last ? encodeCursor(Number(last.occurred_at), last.id) : null,
	})
}

/**
 * 最近的事件，新的在前；預設只列平台層級的事件（{@link queryAudit} 的第一頁）。`targetId` 只列某個對象的事件，
 * `projectId` 只列某個專案的事件，`scope` 選平台或專案層級。
 */
export async function listAudit(db: Kysely<PlatformSchema>, options: Readonly<{ limit?: number; targetId?: string; projectId?: string; scope?: AuditScope }> = {}): Promise<readonly AuditEvent[]> {
	return (await queryAudit(db, options)).events
}
