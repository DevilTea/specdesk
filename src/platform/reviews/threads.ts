/**
 * Review 留言串的資料型別、狀態和錯誤（P1-10；27 §2–§4，D73、D77、D125、D126、D153、D155、D165、D167、D247）。規則和介面在
 * `src/server/projects/reviews.ts`，存取在 `store.ts`。
 *
 * - **四種狀態**（27 §2，D165）：`open`、`ready`、`resolved`、`dismissed`。`resolved`、`dismissed` 是定案的狀態，之後不再改變
 *   （P1-11 歸檔，見 `archive-format.ts`；修改和撤回只在等待時間內，D75）。
 * - **錨點**（27 §3，D153）：第 1 階段有 `{ node }`（語意節點，Rule 以自己為單位，D247、D321；例子表的列寫 `{ node: <Scenario ID>, row: <列 ID> }`，
 *   W-03f，27 §3〔推得：D155、D329、D357〕）、`{ topicId }`、
 *   `{ changeSetId }`（D77）、`{ resourceId }`（上面沒有專用寫法的資源，D76）。錨點一律用內部 ID（D57、D73）。
 *   `{viewId, widgetId}`、`{apiId, operationId}`、`{dictionaryId, key}`、`{scope: "workspace"}` 跟著各自的領域在之後的階段加。
 * - **種類**：一般的留言串（`review`）和 P1-14 的影響確認串（`impact`，27 §3.1，D148、D149、D151、D152）。影響確認串一律錨定在
 *   `{ changeSetId }` 上，帶系統填的受影響資源清單（`impact-threads.ts`），規則在 `src/server/projects/reviews.ts`。
 */

export const REVIEW_THREAD_STATES = Object.freeze(['open', 'ready', 'resolved', 'dismissed'] as const)
export type ReviewThreadState = typeof REVIEW_THREAD_STATES[number]

/** 還沒定案的狀態（27 §3：`open`、`ready` 都擋 merge）。 */
export const ACTIVE_REVIEW_STATES: readonly ReviewThreadState[] = Object.freeze(['open', 'ready'])

export function isReviewThreadState(value: unknown): value is ReviewThreadState {
	return typeof value === 'string' && (REVIEW_THREAD_STATES as readonly string[]).includes(value)
}

/** 一般的留言串的種類。 */
export const REVIEW_THREAD_KIND = 'review'

/** 影響確認串的種類（P1-14，27 §3.1）。 */
export const IMPACT_THREAD_KIND = 'impact'

/** 錨點的寫法（資料庫的 `anchor_kind`）。 */
export const REVIEW_ANCHOR_KINDS = Object.freeze(['node', 'topic', 'change_set', 'resource'] as const)
export type ReviewAnchorKind = typeof REVIEW_ANCHOR_KINDS[number]

/** 錨點（27 §3 的寫法）。 */
export type ReviewAnchor
	= | Readonly<{ node: string; row?: string }>
		| Readonly<{ topicId: string }>
		| Readonly<{ changeSetId: string }>
		| Readonly<{ resourceId: string }>

/** 錨定在變更集上時記下的種類（`anchor_node_kind`）。 */
export const CHANGE_SET_ANCHOR_NODE_KIND = 'change-set'

export function anchorOf(kind: ReviewAnchorKind, id: string, row?: string | null): ReviewAnchor {
	switch (kind) {
		case 'node': return row === undefined || row === null ? { node: id } : { node: id, row }
		case 'topic': return { topicId: id }
		case 'change_set': return { changeSetId: id }
		case 'resource': return { resourceId: id }
	}
}

/** 訊息的種類：留言、狀態改變、阻擋性改變。 */
export type ReviewMessageKind = 'comment' | 'state' | 'blocking'

/** 錨點在訊息看到的版本裡的狀態（D58：軟刪除的錨點仍然解析得到）。 */
export type SeenAnchor = 'present' | 'deleted' | 'missing'

/**
 * 單則訊息的大小上限（27 §4 第 5 點、D74，數值在 P1-11 決定）：內容最多 20,000 個字元（UTF-16 code unit），Decision 的內容也一樣。
 *
 * - 20,000 個字元大約是十頁的文字；比這更長的內容應該寫成主題或規格本身，不是留言。
 * - 歸檔時一則訊息一個檔案（`archive-format.ts`）：最壞的情況（每個字元都要寫成 `\u00XX`）檔案也只有約 120 KB，遠小於每次歸檔
 *   commit 的上限 {@link REVIEW_ARCHIVE_COMMIT_MAX_BYTES}，所以超過上限時一定拆得成多個 commit（D99），不會有單一檔案放不進 commit。
 */
export const REVIEW_MESSAGE_MAX_LENGTH = 20_000

/**
 * 每次歸檔的大小上限（27 §4 第 5 點、D74、D99，數值在 P1-11 決定）：一個歸檔 commit 新增的檔案內容加起來最多 1 MiB，超過就拆成好幾個
 * commit，一次 push。
 *
 * - 1 MiB 大約是兩千則一般長度的訊息；Git 主機處理這個大小的 commit 沒有負擔，出問題時在 Git 歷史裡也看得完。
 * - 至少放得下八則最大的訊息（見 {@link REVIEW_MESSAGE_MAX_LENGTH}；帶滿使用者能加的 50 個 mention 時至少四則，P1-12），所以使用者寫的檔案
 *   永遠放得進一個 commit。系統自動加很多 mention 的訊息（P1-14，最多 1000 個）是例外，見 `REVIEW_ARCHIVE_SETTING_LIMITS`。
 */
export const REVIEW_ARCHIVE_COMMIT_MAX_BYTES = 1024 * 1024

/** resolve、dismiss 之後到歸檔前的等待時間（D75、D99 的預設值：24 小時）。這段時間內留言和 Decision 可以修改或撤回。 */
export const DEFAULT_REVIEW_ARCHIVE_WAIT_MS = 24 * 60 * 60 * 1000

/** 每天歸檔的鐘點（UTC 的整點，D99 的「離峰時段」，D291 的預設值）。 */
export const DEFAULT_REVIEW_ARCHIVE_HOUR = 3

/** 定案的狀態（歸檔的對象）。 */
export const FINALIZED_REVIEW_STATES: readonly ReviewThreadState[] = Object.freeze(['resolved', 'dismissed'])

export type ReviewErrorCode
	/** 輸入不合法（內容是空的、太長，錨點或版本的寫法不對）。 */
	= | 'review.invalid_input'
	/** 這個專案沒有這個留言串。 */
		| 'review.not_found'
	/** 錨點在留言的版本裡解析不到（不存在，或不是這種錨點的資源）。 */
		| 'review.anchor_not_found'
	/** 留言的版本解析不到：沒有這個開啟中的變更集，或分支不是長期分支、不在遠端。 */
		| 'review.version_not_found'
	/** 讀不到留言的版本（Git 的資料暫時讀不到）。 */
		| 'review.version_unavailable'
	/** 這個狀態不能這樣改（例如已經定案、已經是 `ready`）。 */
		| 'review.invalid_transition'
	/** Agent token 不能做這件事：resolve、dismiss、接受 `ready`、設定阻擋性（27 §2、§3，D122、D126）。 */
		| 'review.agent_not_allowed'
	/** 只有人開的留言串可以是阻擋性（D126）；阻擋性只能由發起人改。 */
		| 'review.blocking_not_allowed'
	/** mention 的對象不是這個專案目前的成員，或不是這個專案的職責（P1-12，D150）。 */
		| 'review.mention_not_found'
	/** Agent token 不能把收件匣的通知標成已讀或未讀：通知是給擁有者本人的（P1-12）。 */
		| 'review.inbox_agent_not_allowed'
	/** 已經不能修改或撤回（D75）：等待時間已過、正在歸檔，或已經歸檔（歸檔之後只能標記刪除）。 */
		| 'review.not_editable'
	/** 只有寫的人能修改、撤回自己的訊息和 Decision；標記刪除另外開放給管理者（D292）。 */
		| 'review.not_author'
	/** 留言串的訊息數到上限（和歸檔的上限相同，D74）；最後一個位置留給定案。 */
		| 'review.too_many_messages'
	/** 這個分類沒有要確認的受影響資源：都已經列在開著的、或還有效的已確認的影響確認串裡（P1-14，27 §3.1）。 */
		| 'review.impact_nothing_to_confirm'
	/** 確認的人看到的寫入序號不是變更集現在的寫入序號：看過清單之後又有寫入，重新讀過再確認（P1-14，27 §3.1）。 */
		| 'review.impact_stale'
	/** Workspace 設定成「核准人必須不是作者」時，改動者本人不能確認（27 §3.1、D23、D178）。 */
		| 'review.impact_self_confirm'
	/** 要豁免的節點有主張還在算（D499），還不知道有沒有這個矛盾；`checksPending` 是還剩幾個。 */
		| 'review.checks_pending'
	/** 要豁免的節點有主張算過、沒有結果（檢查中途停了，D499），所以不知道有沒有這個矛盾。 */
		| 'review.checks_unavailable'

export const REVIEW_ERROR_HTTP_STATUS: Readonly<Record<ReviewErrorCode, number>> = Object.freeze({
	'review.invalid_input': 400,
	'review.not_found': 404,
	'review.anchor_not_found': 404,
	'review.version_not_found': 404,
	'review.version_unavailable': 409,
	'review.invalid_transition': 409,
	'review.agent_not_allowed': 403,
	'review.blocking_not_allowed': 403,
	'review.mention_not_found': 404,
	'review.inbox_agent_not_allowed': 403,
	'review.not_editable': 409,
	'review.not_author': 403,
	'review.too_many_messages': 409,
	'review.impact_nothing_to_confirm': 409,
	'review.impact_stale': 409,
	'review.impact_self_confirm': 403,
	'review.checks_pending': 409,
	'review.checks_unavailable': 409,
})

export class ReviewError extends Error {
	readonly code: ReviewErrorCode
	readonly checksPending: Readonly<{ remaining: number }> | undefined

	constructor(code: ReviewErrorCode, message: string, options: Readonly<{ checksPending?: Readonly<{ remaining: number }> }> = {}) {
		super(message)
		this.name = 'ReviewError'
		this.code = code
		this.checksPending = options.checksPending
	}
}
