import type { Diagnostic } from '../../domain/validation'

/**
 * merge 的錯誤和合併前限制的診斷碼（P0-13；22 §3、23 §5；D127、D183、D187）。流程在 `src/server/projects/merge.ts`。
 *
 * **合併前的限制**（22 §3「變更集 → 長期分支」那一欄，第 0 階段生效的部分，D187）：每一項沒通過的檢查都是一個診斷碼，
 * 一次全部回傳（`merge.restrictions`），Workbench 用清單顯示還沒達成的項目：
 *
 * | 診斷碼 | 檢查 |
 * | --- | --- |
 * | `merge.claimed` | 目標分支上有自稱是這個變更集 merge、簽章驗不過的 commit（D216）：擋住，交給人處理 |
 * | `merge.draft` | 變更集不是草稿，已標成「可以審查」（D132、D145） |
 * | `merge.conflicts` | 已同步到目標分支最新狀態，沒有未解決的衝突（D133、D176） |
 * | `merge.approvals` | 核准規則（22 §2.1，D124）；「核准之後沒有新的寫入」由核准帶的寫入序號和目標世代涵蓋（D182）。另外附上核准的診斷（`approval.*`） |
 * | `merge.direction` | merge 的方向在允許清單內（D28、D83、D189，以目標分支上的設定為準，D166；目標分支還沒有 Workspace 時只能是預設分支） |
 * | `merge.invalid_result` | merge 之後的結果通過驗證：Workspace 設定（`validateWorkspaceSettings`），加上衍生索引的驗證（P1-04：schema、圖完整性、目標不存在的引用、內嵌節點 ID、Asset 的一致性，`src/platform/derived-index/validate.ts`）；後面接每一筆 `error` 等級的診斷 |
 * | `merge.new_contradiction` | 沒有這個 merge 新造成、沒有豁免的已知矛盾（21 §4 C 級，D472）；後面接每一筆 |
 * | `merge.outside_workspace` | 只改到 Workspace 資料夾（D70） |
 * | `merge.empty` | 變更集不是空的 |
 * | `merge.target_schema` | 目標分支的 Workspace 是目前的 schema 版本（D62）；還沒有 Workspace 時（初始化變更集）視為通過（D181） |
 * | `merge.target_unreadable` | 讀不到目標分支上的 Workspace 設定（開不了、不合法），也沒有那個分支最後一份有效設定可以用（D225），無法判斷方向和規則 |
 * | `merge.not_long_lived` | 目標分支是長期分支（23 §5.1〔推得：D83〕，長期分支清單以專案預設分支上的版本為準，D166） |
 * | `merge.review_threads` | 沒有開著的阻擋性留言串（P1-10，27 §3、D126）：屬於這個變更集（錨定在 `{changeSetId}`，或在它的版本上開的）的阻擋性留言串（阻擋性只由人設定，D126），`open`、`ready` 都擋；每個留言串一筆，`path` 是 `/reviewThreads/<ID>` |
 * | `merge.impact_confirmations` | 影響確認（P1-14，27 §3.1、D148、D149、D151、D152）：開著的影響確認串一律擋（`path` 是 `/reviewThreads/<ID>`）；Impact 裡每個受影響的節點，要嘛這個變更集也改到它，要嘛列在涵蓋它的最新影響確認串裡、已經確認、確認之後上游沒有再被修改（`path` 是 `/impact/<節點 ID>`）。合併變更集只看重新撰寫的資源 |
 * | `merge.impact_finalizers` | 受影響的分類都有啟用中的成員擁有定案權限（D149，`path` 是 `/impact/categories/<分類>`；沒有分類的受影響節點是 `/impact/<節點 ID>`） |
 *
 * 目標分支上的設定讀不到或不合法時，方向、核准規則和長期分支清單用服務記下的最後一份有效設定判斷（D225），所以修正設定的變更集
 * 照常核准後可以 merge；`merge.invalid_result` 照樣檢查 merge 之後的結果本身。
 *
 * 合併變更集（P0-14，22 §3「合併變更集」那一欄）另外：方向是分支合併的方向（`merge.direction`，附上 `branch_merge.*` 的診斷）；
 * 不檢查「變更集不是空的」；
 *
 * | 診斷碼 | 檢查 |
 * | --- | --- |
 * | `merge.source_merged` | 目的分支還不含來源 commit（已經含有時沒有東西可以合併） |
 * | `merge.outside_conflict` | Workspace 以外的檔案照 Git 的 merge 沒有衝突（D220） |
 * | `merge.content_lost` | 內容沒有在資料目錄遺失時整個回到目的分支的版本（D208，沒有任何備份：head 已經沒有來源的 Workspace 變更；從比較舊的備份還原的照常可以 merge，23 §5.1） |
 *
 * 權限（`changeset.merge`）、專案狀態（G0 完成、認證沒有失效、沒有封存）各自丟出原本的錯誤（`auth.scope_denied`、
 * `project.*`）。G1（第 2 階段）還沒有（D187），目前視為通過；指向已軟刪除資源的
 * 引用只警告（P1-04：不擋 merge，merge 成功時放在回應的 `warnings`）。
 */

export type MergeErrorCode
	/** Agent token 不能 merge（22 §1.1、§1.2）。 */
	= | 'merge.agent_token'
	/** 合併前的限制沒有通過（`diagnostics` 是每一項的診斷碼）。 */
		| 'merge.restrictions'
	/** push 因為權限或分支保護被拒絕（D183、D24）：不重試，回傳設定指引。 */
		| 'merge.push_rejected'
	/** 目標分支一直有人推新的 commit，重試到上限還是 non-fast-forward（D183）。 */
		| 'merge.target_moving'
	/** push 確定沒有落地、可以再試（例如 ref 暫時鎖住、unpacker 失敗）。 */
		| 'merge.push_failed'
	/**
	 * merge 的結果不明（例如連線中斷、重推被拒絕、本機找不到記下的 commit）：紀錄留著、變更集不能改，之後的 fetch 照遠端 Git
	 * 確定（23 §5 第 5 點）。
	 */
		| 'merge.result_unknown'
	/** merge 前的 fetch 失敗（23 §2 第 6 點：merge 前一定 fetch 一次）。 */
		| 'merge.fetch_failed'
	/** 專案正在封存，不再接受新的 merge（D185）。 */
		| 'merge.stopped'
	/** 這個 merge 影響到的主張還沒算完（D499）：沒有 merge，`checksPending` 是還剩幾個；算完再 merge 一次。 */
		| 'merge.checks_pending'
	/** 這個 merge 影響到的主張算過、沒有結果（檢查的 worker 中途死掉，D499）：`diagnostics` 是哪幾個；背景會再試一次。 */
		| 'merge.checks_unavailable'
	/** 內容或目標已經不是按的人看到的那個版本，或這次「算完後 merge」已經取消（D506）：沒有 merge，看過現在的內容再按一次。 */
		| 'merge.changed'
	/** 「算完後 merge」只給登入 Workbench 的人用（D506）；token 用 validate 等到算完再 merge。 */
		| 'merge.wait_needs_session'

export const MERGE_ERROR_HTTP_STATUS: Readonly<Record<MergeErrorCode, number>> = Object.freeze({
	'merge.agent_token': 403,
	'merge.restrictions': 409,
	'merge.push_rejected': 409,
	'merge.target_moving': 409,
	'merge.push_failed': 502,
	'merge.result_unknown': 409,
	'merge.fetch_failed': 502,
	'merge.stopped': 409,
	'merge.checks_pending': 409,
	'merge.checks_unavailable': 409,
	'merge.changed': 409,
	'merge.wait_needs_session': 403,
})

/**
 * 合併前限制的診斷碼（上面的表格），和它是不是看變更集的內容（22 §3「事先看 merge 會不會被內容擋下」〔推得：D472〕）。
 *
 * - `content`：只看變更集的內容和它的 base（合併變更集加上來源 commit）就知道。`validate_change_set` 也要列出來、算進 `mergeBlocked`，所以檢查寫在兩邊共用的
 *   地方（`merge.ts` 的 `contentRestrictions`、`workspace-validation.ts`），不能只寫在 merge。
 * - `other`：要有人做事，或看的是別的東西，內容不變時結果也會變。`validate_change_set` 不看。
 *
 * 新增診斷碼時要在這裡選一邊。
 */
const MERGE_RESTRICTION_SCOPE = {
	'merge.invalid_result': 'content',
	'merge.new_contradiction': 'content',
	'merge.outside_workspace': 'content',
	'merge.empty': 'content',
	'merge.source_merged': 'content',
	'merge.outside_conflict': 'content',
	'merge.content_lost': 'content',
	// 目標分支上別人的 commit，由人處理。
	'merge.claimed': 'other',
	// 作者標記。
	'merge.draft': 'other',
	// 記錄的是還沒有人選要用哪一邊；內容一樣，採用目標分支的版本之後就沒有了。`get_change_set` 列出每一個。
	'merge.conflicts': 'other',
	// 看目標分支上的設定，不是這個變更集的內容；內容再怎麼改也不會通過。
	'merge.direction': 'other',
	'merge.not_long_lived': 'other',
	'merge.target_schema': 'other',
	'merge.target_unreadable': 'other',
	// 人的核准、留言和確認。`approval.unknown_resource` 附在核准底下，但只看內容，所以 `validate_change_set` 照樣列出來。
	'merge.approvals': 'other',
	'merge.review_threads': 'other',
	'merge.impact_confirmations': 'other',
	'merge.impact_finalizers': 'other',
} as const satisfies Record<`merge.${string}`, 'content' | 'other'>

export type MergeRestrictionCode = keyof typeof MERGE_RESTRICTION_SCOPE
type CodeIn<Scope extends 'content' | 'other'> = { [Code in MergeRestrictionCode]: typeof MERGE_RESTRICTION_SCOPE[Code] extends Scope ? Code : never }[MergeRestrictionCode]
export type ContentRestrictionCode = CodeIn<'content'>
export type OtherRestrictionCode = CodeIn<'other'>

/** 看內容的那幾個（{@link MERGE_RESTRICTION_SCOPE}）。 */
export const CONTENT_RESTRICTION_CODES = Object.freeze((Object.keys(MERGE_RESTRICTION_SCOPE) as MergeRestrictionCode[]).filter((code): code is ContentRestrictionCode => MERGE_RESTRICTION_SCOPE[code] === 'content'))

export class MergeError extends Error {
	readonly code: MergeErrorCode
	readonly diagnostics: readonly Diagnostic[]
	/** push 或 fetch 失敗的分類（D205：只帶分類，不帶 git 的輸出）。 */
	readonly failure: string | undefined
	/** `merge.checks_pending`：這個 merge 影響到的主張還剩幾個沒算完（D499）。 */
	readonly checksPending: Readonly<{ remaining: number }> | undefined
	/** 沒算完的主張（只在服務裡用，不回傳）：很快就會算完時等一下再試，不必讓人再按一次。 */
	readonly waitFor: readonly string[]

	constructor(code: MergeErrorCode, message: string, options: Readonly<{ diagnostics?: readonly Diagnostic[]; failure?: string; checksPending?: Readonly<{ remaining: number }>; waitFor?: readonly string[] }> = {}) {
		super(message)
		this.name = 'MergeError'
		this.code = code
		this.diagnostics = options.diagnostics ?? []
		this.failure = options.failure
		this.checksPending = options.checksPending
		this.waitFor = options.waitFor ?? []
	}
}

/** push 被 non-fast-forward 拒絕時，從 fetch 開始重做幾次（23 §5 第 2.5 點：有次數上限）。 */
export const MERGE_PUSH_ATTEMPTS = 3

/**
 * push 被權限或分支保護拒絕時的設定指引（23 §2 第 2 點、§7.1，25 §2；D24）：bot 必須能 push 到目標分支，包括繞過分支保護。
 */
export function pushRejectedGuidance(branch: string): string {
	return `The Git host refused the push to ${branch}, and the branch did not move, so this is a permission or branch protection refusal; it is not retried (D183). The service's key or token must be allowed to push to ${branch}, including past its branch protection (D24): on GitHub add the deploy key (write) to the bypass list of the ruleset that protects the branch; on GitLab allow the deploy key or the project access token (Maintainer) to push to the protected branch. Then merge again.`
}

/**
 * push 時認證通過、但這份認證沒有寫入權限（HTTPS 的 403、唯讀的 deploy key）時的設定指引（23 §5 第 2 點〔共識：D227〕）：
 * 算權限造成的拒絕，不重試；專案的認證沒有失效。
 */
export function pushDeniedGuidance(branch: string): string {
	return `The Git host accepted the service's credentials but refused the push to ${branch} because they cannot push to this repository, so this is a permission refusal; it is not retried, and the project's credentials stay valid (D227). Give the service write access: on GitHub allow write access for the deploy key, or use a token that can write the repository contents; on GitLab grant write permissions to the deploy key, or use a project access token with write_repository. Pushing to a protected ${branch} also needs its branch protection to allow the service (D24). Then try again.`
}
