/**
 * Review 留言串的資料型別、狀態和錯誤（P1-10；27 §2–§4，D73、D77、D125、D126、D153、D155、D165、D167、D247）。規則和介面在
 * `src/server/projects/reviews.ts`，存取在 `store.ts`。
 *
 * - **四種狀態**（27 §2，D165）：`open`、`ready`、`resolved`、`dismissed`。`resolved`、`dismissed` 是定案的狀態，之後不再改變
 *   （P1-11 歸檔；修改和撤回只在等待時間內，D75）。
 * - **錨點**（27 §3，D153）：第 1 階段有 `{ node }`（語意節點，內嵌的 Rule、Clause 以節點本身為單位，D247）、`{ topicId }`、
 *   `{ changeSetId }`（D77）、`{ resourceId }`（上面沒有專用寫法的資源，D76）。錨點一律用內部 ID（D57、D73）。
 *   `{viewId, widgetId}`、`{apiId, operationId}`、`{dictionaryId, key}`、`{scope: "workspace"}` 跟著各自的領域在之後的階段加。
 * - **種類**：第 1 階段只有一般的留言串（`review`）；P1-14 的影響確認串用另一個種類，有自己的規則（27 §3.1，D148）。
 */

export const REVIEW_THREAD_STATES = Object.freeze(['open', 'ready', 'resolved', 'dismissed'] as const)
export type ReviewThreadState = typeof REVIEW_THREAD_STATES[number]

/** 還沒定案的狀態（27 §3：`open`、`ready` 都擋 merge）。 */
export const ACTIVE_REVIEW_STATES: readonly ReviewThreadState[] = Object.freeze(['open', 'ready'])

export function isReviewThreadState(value: unknown): value is ReviewThreadState {
	return typeof value === 'string' && (REVIEW_THREAD_STATES as readonly string[]).includes(value)
}

/** 留言串的種類：第 1 階段只有一般的留言串（P1-14 的影響確認串之後加）。 */
export const REVIEW_THREAD_KIND = 'review'

/** 錨點的寫法（資料庫的 `anchor_kind`）。 */
export const REVIEW_ANCHOR_KINDS = Object.freeze(['node', 'topic', 'change_set', 'resource'] as const)
export type ReviewAnchorKind = typeof REVIEW_ANCHOR_KINDS[number]

/** 錨點（27 §3 的寫法）。 */
export type ReviewAnchor
	= | Readonly<{ node: string }>
		| Readonly<{ topicId: string }>
		| Readonly<{ changeSetId: string }>
		| Readonly<{ resourceId: string }>

/** 錨定在變更集上時記下的種類（`anchor_node_kind`）。 */
export const CHANGE_SET_ANCHOR_NODE_KIND = 'change-set'

export function anchorOf(kind: ReviewAnchorKind, id: string): ReviewAnchor {
	switch (kind) {
		case 'node': return { node: id }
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
 * 一則訊息的內容上限（字元）。27 §4 第 5 點（D74）的「單則訊息的大小上限」由 P1-11 和歸檔一起定；這裡先擋掉明顯不合理的大小，
 * P1-11 定下的上限不會比它大。
 */
export const REVIEW_MESSAGE_MAX_LENGTH = 20_000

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
})

export class ReviewError extends Error {
	readonly code: ReviewErrorCode

	constructor(code: ReviewErrorCode, message: string) {
		super(message)
		this.name = 'ReviewError'
		this.code = code
	}
}
