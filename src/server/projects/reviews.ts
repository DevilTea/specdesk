import { isUuidV7 } from '../../domain/uuid-v7'
import type { AuditActor } from '../../platform/accounts/audit'
import { diagnostics as log } from '../../logging/diagnostics'
import { ASSET_RESOURCE_KIND } from '../../persistence/assets'
import { isRecord } from '../../domain/validation'
import { ASSET_WRITE_SCOPE, categoryOfResource } from '../../platform/change-sets/categories'
import { UNKNOWN_CATEGORY, type ChangeSetRecord, type ChangeSetStore, type ClosedCategories } from '../../platform/change-sets/store'
import type { DerivedIndex, IndexedNode, WorkspaceIndexConfig } from '../../platform/derived-index/index'
import { buildDerivedIndex } from '../../platform/derived-index/index'
import { gitTreeSnapshot, SnapshotReadError } from '../../platform/derived-index/snapshot'
import { ChangeSetGitError, resolveCommit } from '../../platform/git/change-sets'
import { bindDecision, knownContradictionsIn, waiverEvaluator, type DecisionAnchor, type DecisionRequest } from '../../platform/handoff/waivers'
import { gitTemporaryDirectory, withGitSession, type GitSession, type GitSessionOptions } from '../../platform/git/isolated-git'
import { pinDigestOf, semanticDiff, type ImpactPolicy, type NodeChange } from '../../platform/impact/semantic-diff'
import { CONTENT_CATEGORIES, PROJECT_ADMIN_KEY } from '../../platform/projects/permissions'
import { ProjectError, type ProjectActor, type ProjectService } from '../../platform/projects/service'
import { assertProjectAllows, projectAllows, projectRefusal, ProjectStateError, type ProjectOperation } from '../../platform/projects/state'
import type { TokenService } from '../../platform/projects/tokens'
import { normalizeBranchName, type ProjectRepositoryStore } from '../../platform/repositories/store'
import { ARCHIVE_THREAD_MAX_MESSAGES, type ArchivedAuthor, type ArchivedDecision, type ArchivedMessage, type ArchivedThread, type ArchivedTombstone } from '../../platform/reviews/archive-format'
import { DECISION_KINDS, type DecisionBind, type DecisionBinding, type DecisionFinding, type DecisionKind } from '../../platform/reviews/decision-binding'
import { impactThreadBudget, latestImpactThread, latestImpactThreadFor, splitImpactListing, supersededImpactNodes, type ImpactConfirmation, type ImpactListedNode, type ImpactModified, type ImpactPrevious, type ImpactThreadData, type ImpactThreadEntry, type ImpactUpstream } from '../../platform/reviews/impact-threads'
import { mentionKey, uniqueMentionTargets, type MentionRecord, type MentionTarget, type MessageRef } from '../../platform/reviews/mentions'
import { DECISION_TOMBSTONE_POSITION, type ReviewAuthor, type ReviewDecisionRecord, type ReviewMessageRecord, type ReviewSeen, type ReviewThreadRecord, type ReviewThreadStore, type ReviewTombstoneRecord } from '../../platform/reviews/store'
import {
	ACTIVE_REVIEW_STATES,
	anchorOf,
	CHANGE_SET_ANCHOR_NODE_KIND,
	DEFAULT_REVIEW_ARCHIVE_WAIT_MS,
	IMPACT_THREAD_KIND,
	isReviewThreadState,
	REVIEW_MESSAGE_MAX_LENGTH,
	REVIEW_THREAD_KIND,
	ReviewError,
	type ReviewAnchor,
	type ReviewAnchorKind,
	type ReviewThreadState,
	type SeenAnchor,
} from '../../platform/reviews/threads'
import { exampleRowsIn } from '../../platform/semantic/examples'
import { LIFECYCLE_RESOURCE_KIND, SEMANTIC_RESOURCE_KINDS } from '../../platform/semantic/schema'
import { TOPIC_RESOURCE_KIND } from '../../platform/topics/topic'
import { matchesAnyBranchPattern } from '../../platform/workspace/branch-patterns'
import { REVIEW_ARCHIVE_SETTING_LIMITS, reviewArchiveSettingsOf } from '../../platform/workspace/settings'
import { PRODUCT_IMPACT_POLICY } from '../../product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import type { Diagnostic } from '../../domain/validation'
import type { AffectedNode } from '../../platform/impact/impact'
import { ApprovalRulesError } from '../../platform/change-sets/approvals'
import { approvalRulesFromWorkspace } from './approvals'
import type { ChangeSetComparison, ChangeSetService } from './change-sets'
import type { LifecycleBehavior } from '../../platform/semantic/lifecycle-impact'
import { comparisonDiff, fullImpact, lifecycleBehaviorOf, type FullImpact } from './impact'
import { claimGate, claimsAbout, onlyClaims, type ClaimGate } from '../../platform/semantic/claim-plan'
import { indexWorld } from '../../platform/semantic/index-contributors'
import { validateWith } from '../../platform/derived-index/validate'
import { sourceOwner } from './claim-owners'
import { isCurrent, whenChecked } from './claim-wait'
import { releaseClaims } from '../../platform/semantic/claim-runner'
import type { ProjectGitLock } from './git-lock'
import { projectDataLayout } from './layout'
import type { ArchiveReader, ArchiveSnapshot } from './review-archive-reader'
import type { WorkspaceSettingsService } from './workspace-settings'

/**
 * Review 留言串（P1-10；27 §2–§4，22 §1.1、§1.2、§3，24 §1，29 §8；D32、D58、D73、D77、D85、D122、D125、D126、D153、D155、D165、
 * D167、D197、D247）。資料在平台資料庫（`src/platform/reviews/store.ts`，D73），留言串不綁分支（27 §1）。
 *
 * **開留言串**（{@link ReviewService.open}）：錨點照 27 §3 的寫法（`{ node }`、`{ topicId }`、`{ changeSetId }`、`{ resourceId }`），
 * 加上留言的人看的是哪個版本（`at`）：
 * - `{ changeSetId }`：開啟中的變更集的 head（寫入序號一起記下）；
 * - `{ branch }`：長期分支（Workspace 設定的 `branches.longLived`，以專案預設分支上的版本為準，D166）在服務最近一次 fetch 的位置。
 * 錨點必須在那個版本解析得到（軟刪除的也算，D58）：`{ node }` 是語意節點（Story、Feature、Rule、Scenario、Lifecycle；D321 之後
 * Rule 是自己的資源）；`{ topicId }` 是主題；`{ resourceId }` 是上面沒有專用寫法的資源（範例資料、Asset 等，
 * 27 §3〔推得：D76〕），語意節點和主題要用自己的寫法。Workspace 設定不在衍生索引裡，`{ resourceId }` 錨不到；
 * `{scope:"workspace"}` 還沒做（docs/plan/handoff.md §1.3）。錨定在 `{ changeSetId }` 上時版本就是那個開啟中的變更集（`at` 不寫，或寫同
 * 一個變更集）。
 *
 * **每則訊息記下看到的版本**（27 §4 第 2 點、D73）：變更集或分支、commit，錨點是節點或資源時另外記它在那個版本是存在、已軟刪除
 * 還是不存在，以及 digest（D247；和交接的 pin 同一個 digest，`pinDigests`，所以 P1-11 的 Decision 和 P1-16 的豁免可以綁定它，
 * D265）。回覆的 `at` 必填（錨定在開啟中的變更集上時預設是那個變更集）；回覆時錨點不存在照樣接受，記成 `missing`（27 §4 第 7 點）。
 * 狀態和阻擋性的改變可以附說明和 `at`；沒寫 `at` 時不記版本（錨定在開啟中的變更集上時記那個變更集）。
 *
 * **狀態**（27 §2，D165）：
 * - `open → ready`：所有成員，包括 Agent token；Agent 只能做這個改變，和退回 Agent 標的 ready（D122、D288）。
 * - `open | ready → resolved`：有錨點所屬分類定案權限的人（`<分類>.finalize`；「接受 `ready`」就是 resolve 一個 `ready` 的留言串，
 *   22 §1.1）；人開的留言串，發起人本人也可以（D125）。Agent 開的不適用。
 * - `open | ready → dismissed`：只有定案權限（D125）。
 * - `ready → open`：所有成員，要附說明；Agent 只能退回 Agent 標的 ready（D288）。阻擋性的留言串在 `ready` 時照樣擋 merge。
 * - 定案之後不再改變，也不能再回覆（修改和撤回在等待時間內，P1-11，D75）。
 * 錨點所屬的分類（D167）：`{ node }` 是 `semantic`；`{ topicId }` 是 `topic`；`{ resourceId }` 是那種資源的分類，Asset 是任一內容
 * 分類（D154）；`{ changeSetId }` 是變更集改到的任一分類，Asset 不算（D289），只改了 Asset 或
 * 還沒改到任何資源時是 `changeset.merge`（D167）。已經 merge 或放棄的變更集用關閉時記下的分類（`ChangeSetRecord.closedCategories`，和開啟中同一個
 * 判斷，`closingCategories`）：base 到 head 的 commit 可能已經不在（例如重新 clone 之後）；沒有這份紀錄時是 `changeset.merge`。
 *
 * **阻擋性**（27 §3、D126）：人開的留言串預設是阻擋性，開的時候可以選「只是建議」（`blocking: false`）；Agent token 開的不是阻擋性
 * （要求阻擋性時拒絕）。之後由人改（{@link ReviewService.setBlocking}，只在 `open`、`ready`）：人開的留言串的發起人本人，或有這個留言串
 * 分類定案權限的人（D288）；每次改變都是一則 `blocking` 訊息，留在留言串的歷程裡。Agent token 不能改。
 * 擋 merge 的是屬於這個變更集的阻擋性留言串（{@link ReviewService.mergeBlockers}）：錨定在 `{ changeSetId }` 上，或在這個變更集的
 * 版本上開的；`open`、`ready` 都擋。在長期分支的內容上開的不擋 merge（它們擋 G2，P1-16）。
 * 在變更集的版本上開留言串、把屬於變更集的留言串改成阻擋性，都在變更集的鎖裡（和 merge 同一把鎖，順序是變更集的鎖 → git 鎖），
 * 並在鎖裡重新確認變更集還開著：merge 檢查合併前的限制到 push 完成之間，不會冒出它沒看到的阻擋性留言串。
 *
 * **讀取**：列表依 ID 分頁；一個留言串的訊息依位置分頁（`cursor`、`limit`）。
 *
 * **誰能留言**：所有成員（22 §1.1）。透過 token 時，token 目前有效的權限不能是空的（22 §1.2：權限是空的 token 只能讀〔推得：
 * D198〕）。不是成員的人一律得到 `project.not_found`。Agent token 不能定案（核准和定案不能授予 Agent token，22 §1.2；MCP 也不提供
 * 這些工具，24 §1），即使它的權限裡不知為何有定案權限。
 *
 * **專案狀態**（29 §8、D197、D236）：讀 `content.read`；留言、標成 `ready`、改阻擋性 `content.comment`；resolve、dismiss
 * `thread.finalize`。未初始化、封存、認證失效時留言和定案都關閉；封存和認證失效時照樣可以讀，也可以標記刪除（`thread.mark_deleted`，D583）。
 *
 * **mention**（P1-12，27 §5、D150）：開留言串、回覆和改狀態、阻擋性時可以帶 `mentions`（`{ accountId }` 目前的成員、`{ roleId }`
 * 這個專案的職責，最多 50 個（`REVIEW_MENTION_MAX`），重複的只算一次），不從內容文字解析。和訊息在同一個交易記下、在送出的當下把
 * 職責展開成擁有它的成員，寫進他們的收件匣（`src/platform/reviews/mentions.ts`、`inbox.ts`）。對象不對時整則訊息拒絕
 * （`review.mention_not_found`），不會默默少通知一個人。回應的 `notified` 是收到通知的帳號。mention 是訊息內容的一部分：跟著訊息歸檔
 * （含送出當時的名稱），撤回時一起清掉（通知也刪掉），標記刪除之後不顯示（通知留著，指向已刪除的訊息）；修改訊息不改 mention。
 *
 * **Decision**（P1-11；27 §4 第 4 點，D76、D125、D265）：resolve 時可以附上 Decision（`decision`）。記錄 Decision 要有定案權限（D125：
 * 發起人自己 resolve 不算）；dismiss 不能附 Decision（Decision 是 resolve 時的紀錄，D76）。Decision 帶記錄當下看到的版本和錨點的 digest
 * （和每則訊息相同，D247），所以錨點不是變更集時 `at` 必填：P1-16 的豁免綁定這個 digest，內容改變時失效（D265）。
 *
 * **修改和撤回**（P1-11；27 §4 第 6 點，D75）：歸檔前，訊息可以修改或撤回（{@link ReviewService.editMessage}、
 * {@link ReviewService.removeMessage}），Decision 也是（{@link ReviewService.editDecision}、{@link ReviewService.removeDecision}）。
 * 「歸檔前」是：還開著的留言串一直可以；定案之後只在等待時間內（`closedAt` 之後 `archiveWaitMs`，預設 24 小時，D99），而且這個留言串
 * 不在進行中的歸檔裡。撤回的訊息只留位置、作者和時間；撤回 Decision 就是刪掉它。等待時間過了、或已經歸檔之後，只能標記刪除
 * （`removeMessage`、`removeDecision` 改成新增一筆刪除標記，下一次歸檔寫進 Git，D75）：讀取時那則訊息或 Decision 標成已刪除、不顯示
 * 內容，Git 歷史裡的內容照舊在。
 * - **歸檔前標記刪除**（D297、D298）：留言串還在資料庫時，標記刪除同時清掉那則訊息的內容或 Decision 的說明，歸檔時不寫進 Git；寫的人
 *   之後不能再修改那則訊息（沒有內容可以改，也不在刪除標記底下寫回內容），撤回照舊可以。Decision 被標記刪除只拿掉說明，記錄的人、版本和
 *   綁定的 digest 照舊。留言串正在歸檔時不新增刪除標記（那一次已經讀了內容），歸檔結束後再刪就是歸檔後的標記刪除（D292：只是不顯示）。
 * - 誰能改：修改和撤回只有寫的人（同一個帳號；人可以改自己的 Agent 寫的訊息〔推得：D85、D178〕，Agent token 只能改同一個 token
 *   寫的）；Decision 只有記錄的人，而且現在還有定案權限（D125）。專案管理（`project.admin`，不是透過 Agent token）和平台管理員（在
 *   Workbench 登入操作）可以標記刪除任何訊息和 Decision，包括別人的、還在等待時間內的（D292、D298，例如誤貼機密），記進操作紀錄
 *   （`review.message_deleted`，誰刪的、原本是誰寫的）；管理者不能修改別人的內容。撤回之後能不能重新記錄 Decision，RFC 沒有寫，先不開放。
 * - 專案狀態：修改和撤回，訊息照留言（`content.comment`），Decision 照定案（`thread.finalize`）；標記刪除是 `thread.mark_deleted`，封存和
 *   認證失效時也可以（D583）。這兩種狀態下，寫的人刪自己的訊息或 Decision 不論期限都是標記刪除，不是撤回：撤回 Decision 會拿掉它的效力。
 *
 * **已經歸檔的留言串**（P1-11；27 §4 第 3、8 點，D72、D83）：歸檔落地之後從資料庫刪掉，讀取時從歸檔分支讀（`review-archive-reader.ts`）。
 * {@link ReviewService.list} 合併資料庫和歸檔分支（依 ID 排序，同一個 ID 以資料庫為準），{@link ReviewService.get} 先找資料庫再找歸檔。
 * 每個留言串帶 `archive`：`pending`（還在資料庫；`editableUntil` 是修改和撤回的期限，還開著時是 null；`held` 是上一次沒有自動歸檔的
 * 原因）或 `archived`。歸檔本身見 `review-archive.ts`。
 *
 * **影響確認串**（P1-14；27 §3.1、22 §3，D148、D149、D151、D152、D247、D275、D302、D303）：`kind` 是 `impact` 的留言串，資料在 `impact`
 * 欄位（`src/platform/reviews/impact-threads.ts`）。確認以「下游節點 × 上游」為單位（D302）：一串的清單列出節點和造成影響的上游（`via`），
 * 確認只涵蓋清單上列給確認的人看的這些對（D151：確認的人看過清單後送出），之後才出現、沒有列在任何清單上的原因不算。
 * - **開**（{@link ReviewService.openImpact}）：人和 Agent 都能開（權限和留言相同），錨定在開啟中的變更集上（`{ changeSetId }`），一個受影響
 *   的分類一批。系統依變更集現在的 Impact（`impact.ts` 的 {@link fullImpact}；合併變更集只看重新撰寫的資源，22 §3）帶入這個分類還要確認的
 *   「節點 × 上游」：沒有列在任何一串裡的，加上最新列了它的確認已經不涵蓋的（見下面的涵蓋規則）；開著的串已經列了的、還有效的確認涵蓋的
 *   不再列。沒有可以列的時候拒絕（`review.impact_nothing_to_confirm`）。清單照歸檔 commit 的上限拆成需要的幾串，一次全部開好
 *   （`splitImpactListing`：每一串確認之後的 `thread.json` 放得進 `review.archive.maxCommitBytes` 並留餘裕，清單、上游和每個節點的原因都在
 *   schema 的上限裡；原因太多的節點拆到好幾串，不截斷）。第一則訊息是開的人寫的說明，自動 mention 點亮這個分類「定案」權限的職責，開的人
 *   可以再加（27 §5）；系統自動加的不算進使用者最多 50 個的上限。一律是阻擋性（D148：不受 D126「Agent 開的不是阻擋性」限制），不能改
 *   （{@link ReviewService.setBlocking} 拒絕）。在變更集的鎖裡開（和 merge 同一把鎖）。
 * - **確認**（{@link ReviewService.resolve}）：有這個分類定案權限的人（`<分類>.finalize`），一位 resolve 就算確認；發起人自己 resolve（D125）
 *   不適用，不能 dismiss（D151）。resolve 要帶看到的寫入序號（`writeSequence`），和變更集現在的不同時拒絕（`review.impact_stale`）。結果不讓人
 *   選：在變更集的鎖裡依 Impact 判斷，清單裡這個變更集改過的（D149「這個變更集也改到它」，照核准規則）記為 `adjusted`，其餘記為
 *   `unaffected`，連同確認的時間點（base、head、寫入序號、目標世代）和清單上的原因（`causes`）和狀態改變在同一個交易記下（D151）。Workspace
 *   設定成「核准人必須不是作者」時（D23），在這串涵蓋的上游（清單上的原因，和 D152 記下的被修改的上游）所屬分類寫過資源的人（D178）不能確認
 *   （`review.impact_self_confirm`）。
 * - **涵蓋規則**：每一對「節點 × 上游」看最新列了它的影響確認串（27 §3.1：merge 前只看最新的確認）。那串還開著是 `pending`；已確認、確認之後
 *   這個上游沒有再被這個變更集自己修改（`comparisonDiff` 的 `since`：同步帶進來的不算，只改 notes、順序、`derivedFrom` 不算，D275）、目標沒有
 *   改（比照核准，D182）、確認的人現在不是涵蓋的上游所屬分類的作者（D303：不論確認和寫入的先後）是 `confirmed`；否則是 `stale`（原因
 *   `modified`、`retargeted`、`author`；讀不到確認時的 commit 是 `unreadable`，resolve 了卻沒有確認紀錄是 `unconfirmed`，都 fail closed）。
 *   之前的串對這一對的確認就是「已被之後的修改取代」，{@link ReviewService.get} 和 {@link ReviewService.impactConfirmations} 的 `superseded`
 *   標出來；舊留言串的紀錄不變。
 * - **再寫入**（D152、D302，{@link ReviewService.reconcileImpact}）：每次寫入之後（變更集服務的 `afterWrite`），已經列在某一串裡的節點，
 *   有一對 `stale`（`modified`）或多了一個沒有列在任何清單上的原因時，系統為這些節點自動開新的串：同一個分類、`via` 只留這些上游（只列出
 *   這次的修改造成的影響），有上次的確認時 `reopened` 記下舊確認串和自上次確認以來的差異，第一則訊息寫明哪個上游又被修改或開始影響；
 *   mention 這個分類的定案職責和上次確認的人（還是成員的）。開的人記成那次寫入的人。最新的一串還開著時，它沒有列的新原因或被修改的原因
 *   照樣開新的一串。從來沒列過的節點照「新出現的要補確認」由人開；`unreadable`、`unconfirmed`、`retargeted`、`author` 不自動開，由人開。
 *   同步、改目標和採用目標分支的版本之後也完整檢查一次（目標分支帶進來的新原因；沒有執行的人時記成變更集的建立者開的）。
 *   快速判斷：這次寫入改到的節點和任何一串都沒有關係（不是列過的上游或節點、引用它的一方沒有列在任何一串、沒有用 `governedBy` 指向列過的
 *   節點）時，不重新計算整個 Impact；合併變更集不用快速判斷。自動開沒有成功時，merge 前的檢查照樣擋下，手動開的串會把這些節點列進去。
 * - **merge 前**（{@link ReviewService.impactMergeDiagnostics}，22 §3「影響確認」那一列）：開著的影響確認串一律擋（阻擋性，D148）；Impact 裡
 *   每個受影響節點，這個變更集也改到它，或它的每一對都是 `confirmed`；受影響的每個分類都要有啟用中的成員擁有定案權限（D149）。資料庫裡的和
 *   已經歸檔的影響確認串都算（27 §4 第 8 點）。merge 前自己完整計算，不用快速判斷。
 *
 * **接下來的工作項目接上的地方**：P1-16 的 `readiness` 用 {@link ReviewService.list} 找範圍內開著的阻擋性留言串，豁免讀 Decision 的 `seen.digest`；
 * Lifecycle 的行為差異（P1-24）附在影響確認的讀取上（{@link ReviewService.impactConfirmations} 的 `lifecycles`，讀的時候算，不存進留言串）；P1-27 的 Workbench 顯示影響確認（兩組清單、`superseded`）。
 */

export const DEFAULT_REVIEW_LIST_LIMIT = 100
export const MAX_REVIEW_LIST_LIMIT = 500

/** 錨點 `{ node }` 接受的種類（語意節點；Lifecycle 也屬於語意規格，D243）。 */
const NODE_KINDS: readonly string[] = Object.freeze([...SEMANTIC_RESOURCE_KINDS, LIFECYCLE_RESOURCE_KIND])

/** 留言的人看的版本。 */
export type ReviewAt = Readonly<{ changeSetId: string }> | Readonly<{ branch: string }>

export type ReviewAuthorView = Readonly<{
	accountId: string
	displayName: string
	/** `''`、`agent-token:<id>` 或 `personal-token:<id>`。 */
	via: string
	/** token 的名稱（22 §1.2：它在留言裡的顯示名稱，和擁有者一起顯示）。 */
	tokenName: string | null
	agent: boolean
}>

export type ReviewSeenView = Readonly<{
	changeSetId: string | null
	branch: string | null
	commit: string
	writeSequence: number | null
	anchor: SeenAnchor | null
	digest: string | null
}>

/** 訊息 mention 的對象（P1-12）和送出當時的名稱。 */
export type ReviewMentionView = Readonly<{ accountId: string; name: string }> | Readonly<{ roleId: string; name: string }>

/** 歸檔之後的刪除標記（D75）：誰、什麼時候。 */
export type ReviewDeletionView = Readonly<{ by: string; at: string }>

export type ReviewMessageView = Readonly<{
	id: string
	position: number
	kind: ReviewMessageRecord['kind']
	/** 撤回或標記刪除的訊息是空字串。 */
	body: string
	state?: ReviewThreadState
	blocking?: boolean
	author: ReviewAuthorView
	seen: ReviewSeenView | null
	/** mention 的對象（P1-12），依 mention 的順序；撤回或標記刪除的訊息是空的。 */
	mentions: readonly ReviewMentionView[]
	createdAt: string
	/** 歸檔前最後一次修改的時間（D75）。 */
	editedAt?: string
	/** 歸檔前撤回（D75）。 */
	withdrawn?: true
	/** 歸檔之後標記刪除（D75）。 */
	deleted?: ReviewDeletionView
}>

/** resolve 時記錄的 Decision（D76、D265）：`seen.digest` 是記錄當下錨點的 digest。 */
export type ReviewDecisionView = Readonly<{
	/** 標記刪除的 Decision 是空字串。 */
	body: string
	author: ReviewAuthorView
	seen: ReviewSeenView | null
	recordedAt: string
	editedAt: string | null
	deleted?: ReviewDeletionView
	/**
	 * 有種類的 Decision（W-03h2；11 §7.4，D278、D329）：`waive`（豁免已知矛盾）或 `accept_as_evidence`（接受為驗證依據），記錄當下綁定的
	 * 節點（例子列帶 `row`）和 digest，以及豁免的那一個矛盾。說明被標記刪除時照舊（D298）。一般的 Decision 沒有這三個欄位。
	 */
	kind?: DecisionKind
	binds?: readonly DecisionBind[]
	finding?: DecisionFinding
}>

/** 留言串在歸檔流程裡的位置（P1-11）。 */
export type ReviewArchiveView =
	/**
	 * 還在資料庫。`editableUntil`：修改和撤回的期限（還開著時是 null，D75）；`held`：上一次沒有自動歸檔的原因（27 §4 第 5 點）；
	 * `inGitHistory`：內容已經在遠端的 Git 歷史裡（結果不明的歸檔其實落地了，之後歸檔分支上的檔案又被改掉；D292、D297），算已經歸檔：
	 * 不能修改、撤回，標記刪除只是不顯示，內容裡的秘密要換掉。
	 */
	| Readonly<{ state: 'pending'; editableUntil: string | null; held?: readonly string[]; inGitHistory?: true }>
	/** 已經歸檔進歸檔分支（D73）：只能標記刪除。`held`：還沒寫進 Git 的刪除標記上一次沒有寫進去的原因（D290）。 */
	| Readonly<{ state: 'archived'; held?: readonly string[] }>

export type ReviewThreadView = Readonly<{
	id: string
	kind: string
	anchor: ReviewAnchor
	/** 開的時候解析到的種類（例如 `rule`、`topic`、`fixture`；變更集是 `change-set`）。 */
	anchorKind: string
	state: ReviewThreadState
	blocking: boolean
	/** 屬於哪個變更集（D126）；在長期分支的內容上開的是 null。 */
	changeSetId: string | null
	/** 開的時候看的版本。 */
	openedOn: ReviewAt
	openedBy: Readonly<{ accountId: string; via: string; agent: boolean }>
	messageCount: number
	createdAt: string
	updatedAt: string
	closedAt: string | null
	closedBy: string | null
	/** resolve 時記錄的 Decision（P1-11）。 */
	decision: ReviewDecisionView | null
	archive: ReviewArchiveView
	/** 影響確認串的資料（P1-14）；一般的留言串沒有。 */
	impact?: ReviewImpactView
}>

/**
 * 影響確認串的資料（`impact-threads.ts`）。`superseded`：清單上被之後的影響確認串取代的節點（D152：「已被之後的修改取代」）；只有讀一個
 * 留言串（{@link ReviewService.get}）時算。
 */
export type ReviewImpactView = ImpactThreadData & Readonly<{ superseded?: readonly Readonly<{ id: string; upstream: string; by: string }>[] }>

/** 一個受影響節點的確認狀態（P1-14）。 */
export type ImpactResourceStatus
	/** 沒有列在任何影響確認串裡。 */
	= | 'unlisted'
	/** 涵蓋它的最新影響確認串還開著。 */
		| 'pending'
	/** 涵蓋它的最新影響確認串已經確認，確認之後上游沒有再被修改。 */
		| 'confirmed'
	/** 涵蓋它的最新影響確認串已經確認，但記下的上游在確認之後又被這個變更集修改（D152）。 */
		| 'stale'

export type ImpactConfirmationResource = Readonly<{
	id: string
	kind: string
	file: string
	category: string | null
	deleted: boolean
	/** 這個變更集也改到它（D149，照核准規則）：不需要確認也能 merge。 */
	changed: boolean
	status: ImpactResourceStatus
	/** 內嵌元素（例子列，D357）：持有它的資源，畫面用來寫出它屬於哪個 Scenario。 */
	holder?: string
	/** 只有間接的原因（17 §9.3：沒有讀到改了的東西，但是會影響主張的結論）；畫面預設收起來，要不要確認照舊。 */
	indirect?: true
	/** 涵蓋它的最新影響確認串。 */
	thread: string | null
	/** `stale` 時：確認之後又被修改的上游節點。 */
	modifiedUpstream?: readonly string[]
	/**
	 * 每一對「節點 × 上游」的狀態（D302：確認以這一對為單位）。`reason` 是 `stale` 的原因：`modified`（確認之後又被修改）、`unreadable`
	 * （讀不到確認時的 commit）、`unconfirmed`（resolve 了卻沒有確認紀錄）、`retargeted`（確認之後改了目標）、`author`（確認的人後來成了
	 * 涵蓋的上游所屬分類的作者，D303）。
	 */
	causes: readonly Readonly<{ upstream: string; status: ImpactResourceStatus; reason?: string; thread: string | null }>[]
}>

export type ImpactConfirmationThread = Readonly<{
	id: string
	state: ReviewThreadState
	category: string
	closedBy: string | null
	/** 清單上被之後的影響確認串取代的節點（D152）。 */
	superseded: readonly Readonly<{ id: string; upstream: string; by: string }>[]
	/** 還開著時：現在 resolve 會記下的兩組結果（D151：這個變更集改過的記為已調整，其餘記為沒有影響）。 */
	outcome?: Readonly<{ adjusted: readonly string[]; unaffected: readonly string[] }>
}>

/** 變更集的影響確認（P1-14；Workbench 的變更集頁、MCP 的 `get_impact_confirmations`）。 */
export type ImpactConfirmations = Readonly<{
	changeSet: Readonly<{ id: string; writeSequence: number; baseCommit: string; headCommit: string }>
	/** 受影響的分類：有沒有啟用中的成員擁有定案權限（D149），以及點亮定案權限的職責（自動 mention 的對象）。 */
	categories: readonly Readonly<{ category: string; finalizers: boolean; roles: readonly string[] }>[]
	resources: readonly ImpactConfirmationResource[]
	threads: readonly ImpactConfirmationThread[]
	/**
	 * 這個變更集改到的 Lifecycle 的行為差異（P1-24；21 §5〔共識：D250〕），和 `get_impact` 的 `lifecycles` 同一份：確認的人看得到行為相不相同、
	 * 見證路徑和落在變化上的錨點。每次讀的時候照變更集現在的內容算，不存在留言串裡；只是附加資訊，不改變哪些節點要確認（D243）。
	 */
	lifecycles: LifecycleBehavior
}>

/** 讀一個留言串：訊息依位置分頁（`nextCursor` 是這一頁最後一則的位置）。 */
export type ReviewThreadDetail = Readonly<{ thread: ReviewThreadView; messages: readonly ReviewMessageView[]; nextCursor?: string }>
export type ReviewMessagePage = Readonly<{ cursor?: string; limit?: number }>
/** 新增訊息的結果；`notified` 是因為這則訊息的 mention 收到通知的帳號（P1-12，依帳號 ID 排序）。 */
export type ReviewMessageOutcome = Readonly<{ thread: ReviewThreadView; message: ReviewMessageView; notified: readonly string[] }>
/** 修改訊息的結果（不改 mention，也不通知）。 */
export type ReviewMessageEdit = Readonly<{ thread: ReviewThreadView; message: ReviewMessageView }>
/** 移除一則訊息：歸檔前是撤回（`withdrawn`），之後是標記刪除（`tombstone`，D75）。 */
export type ReviewRemoval = 'withdrawn' | 'tombstone'
/**
 * 標記刪除時 `contentInGitHistory`：true 是內容已經在 Git 的歷史裡（已經歸檔，或結果不明的歸檔其實落地了），標記只是不顯示（D292），內容
 * 裡的秘密要換掉；false 是內容在歸檔之前清掉了（D297）。
 */
export type ReviewMessageRemoval = Readonly<{ thread: ReviewThreadView; message: ReviewMessageView; removal: ReviewRemoval; contentInGitHistory?: boolean }>
export type ReviewDecisionOutcome = Readonly<{ thread: ReviewThreadView; removal?: ReviewRemoval; contentInGitHistory?: boolean }>
/** 收件匣讀到的訊息（P1-12）：還在資料庫的，或已經歸檔、從歸檔分支讀到的。 */
export type ReviewMessageAt = Readonly<{ thread: ReviewThreadView; message: ReviewMessageView }>

export type OpenThreadInput = Readonly<{ anchor?: unknown; at?: unknown; body?: unknown; blocking?: unknown; mentions?: unknown }>
export type ReplyInput = Readonly<{ at?: unknown; body?: unknown; mentions?: unknown }>
/**
 * `decision`：resolve 時記錄的 Decision（D76）；只有 resolve 接受。`writeSequence`：resolve 影響確認串時必填，確認的人看過清單時變更集的
 * 寫入序號（P1-14）。
 */
export type TransitionInput = Readonly<{ at?: unknown; body?: unknown; decision?: unknown; mentions?: unknown; writeSequence?: unknown }>
/**
 * resolve 時的 `decision`（D76；W-03h2，11 §7.4）：文字是一般的結論紀錄；物件 `{ body, kind, finding? }` 是有種類的 Decision，`kind` 是
 * `waive` 或 `accept_as_evidence`，`finding`（`{ code, node, path }`）指出豁免哪一個已知矛盾。綁定的節點和 digest 由系統在 `at` 的版本上算
 * （`platform/handoff/waivers.ts`）。
 */
type DecisionInput = Readonly<{ body: string; request?: DecisionRequest }>
/** 開影響確認串（P1-14）：受影響的分類、說明和另外要 mention 的對象。 */
export type OpenImpactInput = Readonly<{ category?: unknown; body?: unknown; mentions?: unknown }>
export type EditInput = Readonly<{ body?: unknown }>
export type BlockingInput = Readonly<{ blocking?: unknown; body?: unknown; mentions?: unknown }>
export type ReviewListQuery = Readonly<{
	states?: readonly string[]
	changeSetId?: string
	anchor?: unknown
	blocking?: boolean
	/** true：只列沒有自動歸檔的（留言串或它的刪除標記有退回的原因，D290）；false：只列沒有的。 */
	archiveHeld?: boolean
	cursor?: string
	limit?: number
}>

export type ReviewService = Readonly<{
	list(idOrSlug: string, actor: ProjectActor, query?: ReviewListQuery): Promise<Readonly<{ threads: readonly ReviewThreadView[]; nextCursor?: string }>>
	get(idOrSlug: string, threadId: string, actor: ProjectActor, page?: ReviewMessagePage): Promise<ReviewThreadDetail>
	open(idOrSlug: string, input: OpenThreadInput, actor: ProjectActor): Promise<ReviewMessageOutcome>
	reply(idOrSlug: string, threadId: string, input: ReplyInput, actor: ProjectActor): Promise<ReviewMessageOutcome>
	markReady(idOrSlug: string, threadId: string, input: TransitionInput, actor: ProjectActor): Promise<ReviewMessageOutcome>
	resolve(idOrSlug: string, threadId: string, input: TransitionInput, actor: ProjectActor): Promise<ReviewMessageOutcome>
	dismiss(idOrSlug: string, threadId: string, input: TransitionInput, actor: ProjectActor): Promise<ReviewMessageOutcome>
	/** `ready → open`，要附說明（D288）。 */
	reopen(idOrSlug: string, threadId: string, input: TransitionInput, actor: ProjectActor): Promise<ReviewMessageOutcome>
	setBlocking(idOrSlug: string, threadId: string, input: BlockingInput, actor: ProjectActor): Promise<ReviewMessageOutcome>
	/** 歸檔前修改自己的訊息（D75）。 */
	editMessage(idOrSlug: string, threadId: string, position: number, input: EditInput, actor: ProjectActor): Promise<ReviewMessageEdit>
	/** 歸檔前撤回自己的訊息，之後標記刪除（D75）。 */
	removeMessage(idOrSlug: string, threadId: string, position: number, actor: ProjectActor): Promise<ReviewMessageRemoval>
	/** 歸檔前修改自己記錄的 Decision（D75、D76）。 */
	editDecision(idOrSlug: string, threadId: string, input: EditInput, actor: ProjectActor): Promise<ReviewDecisionOutcome>
	/** 歸檔前撤回自己記錄的 Decision，之後標記刪除（D75、D76）。 */
	removeDecision(idOrSlug: string, threadId: string, actor: ProjectActor): Promise<ReviewDecisionOutcome>
	/**
	 * 擋這個變更集 merge 的留言串（22 §3「沒有開著的阻擋性留言串」、27 §3、D126）：屬於這個變更集的阻擋性留言串（阻擋性只由人設定，D126），狀態是
	 * `open` 或 `ready`。給 merge 服務在合併前的限制裡呼叫（呼叫端已經檢查過權限），只讀資料庫。
	 */
	mergeBlockers(projectId: string, changeSetId: string): Promise<readonly ReviewThreadView[]>
	/**
	 * 這些訊息和它們的留言串（給收件匣，P1-12；呼叫端已經檢查過權限）：還在資料庫的從資料庫讀，已經歸檔的從歸檔分支讀（27 §4 第 8 點）。
	 * 找不到的（例如歸檔分支暫時讀不到、或歸檔檔案驗不過）不在結果裡。鍵是 {@link mentionKey}。
	 */
	messagesAt(projectId: string, refs: readonly MessageRef[]): Promise<ReadonlyMap<string, ReviewMessageAt>>
	/** 開影響確認串（P1-14，27 §3.1）。 */
	openImpact(idOrSlug: string, changeSetId: string, input: OpenImpactInput, actor: ProjectActor): Promise<ReviewMessageOutcome & Readonly<{ threads: readonly ReviewThreadView[] }>>
	/** 變更集的影響確認：受影響的節點和它們的確認狀態、影響確認串、分類的定案權限（P1-14）。 */
	impactConfirmations(idOrSlug: string, changeSetId: string, actor: ProjectActor): Promise<ImpactConfirmations>
	/**
	 * 合併前限制的「影響確認」那一列（22 §3、27 §3.1、D148、D149、D151、D152）：沒通過的項目（`merge.impact_confirmations`、
	 * `merge.impact_finalizers`）。給 merge 服務在變更集的鎖裡呼叫（呼叫端已經檢查過權限，不能持有 git 鎖）。
	 */
	impactMergeDiagnostics(projectId: string, changeSetId: string): Promise<readonly Diagnostic[]>
	/**
	 * D152：寫入之後，確認過的上游又被修改時自動開新的影響確認串，回傳新開的留言串。給變更集服務的 `afterWrite` 呼叫（`actor` 是寫入的人，
	 * 記成開的人）；自己拿變更集的鎖。
	 */
	reconcileImpact(projectId: string, changeSetId: string, actor: ProjectActor | undefined, previousHead?: string): Promise<readonly ReviewThreadView[]>
	/**
	 * 錨定在這些節點或資源上的留言串（資料庫裡的和已經歸檔的；同一個 ID 以資料庫為準），不分狀態、種類和變更集，依 ID 排序。給交接服務
	 * （W-03h1，18 §2 的 `readiness`、`unresolved.openThreads` 和 `decisions[]`）呼叫：呼叫端已經檢查過成員身分和專案狀態。
	 */
	anchoredThreads(projectId: string, anchorIds: readonly string[]): Promise<readonly ReviewThreadView[]>
	/**
	 * 合併前限制「沒有這個 merge 新造成的已知矛盾」的豁免（22 §3、11 §7.4，D472）：錨定在這些節點上的留言串記錄的 `waive` Decision 綁定。算進來的留言串
	 * 〔推得：D391、D394、D482 (4)〕：在長期分支內容上開的、屬於這個變更集的（`changeSetId`；分支合併是 null），以及屬於已經 merge、而且這次 merge 的結果包含
	 * 那次 merge 的 commit 的變更集的（`contains`，由 merge 服務照 merge 的結果回答）；被放棄的、別的還開著的、merge 進別條分支而這次的結果還沒有的變更集的
	 * 不算。效力（digest、涵蓋）由呼叫端在 merge 的結果上判斷。給 merge 服務呼叫（呼叫端已經檢查過權限）。
	 */
	mergeWaivers(projectId: string, changeSetId: string | null, anchorIds: readonly string[], contains: (mergedCommit: string) => Promise<boolean>): Promise<readonly DecisionBinding[]>
}>

export type ReviewServiceOptions = Readonly<{
	/** 記錄豁免時，要的主張還沒有結果最多等多久（預設 `CLAIM_WAIT_MS`）。 */
	checksWaitMs?: number
	projects: () => Promise<ProjectService>
	changeSets: () => Promise<ChangeSetStore>
	changeSetService: () => ChangeSetService
	reviews: () => Promise<ReviewThreadStore>
	tokens?: () => Promise<TokenService>
	repositories: () => Promise<ProjectRepositoryStore>
	/** 長期分支的清單（以專案預設分支上的 Workspace 設定為準，D166）。呼叫時不持有 git 鎖。 */
	workspaceSettings: () => Pick<WorkspaceSettingsService, 'longLivedBranches' | 'projectSettings' | 'rulesAt'>
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	gitLock: ProjectGitLock
	git?: GitSessionOptions
	/** 衍生索引的設定；預設是產品的設定。 */
	workspaceIndex?: WorkspaceIndexConfig
	/** 節點 digest 的規則；預設是產品的設定（和交接的 pin 相同，D247）。 */
	impactPolicy?: ImpactPolicy
	/** 已經歸檔的留言串（P1-11）；沒給時只讀資料庫（只測留言串本身的測試）。伺服器一定給。 */
	archive?: ArchiveReader
	/**
	 * 歸檔的標記和 clone 的清理（D297，伺服器接到 `review-archive.ts`）：`isActive` 判斷留言串上的標記是不是正在進行的歸檔（只有那時拒絕
	 * 新增刪除標記）；`cleanup` 在清掉內容、修改或撤回訊息和 Decision 之後，刪掉舊內容之前寫進 clone 的 blob（只刪那些 loose 物件）。沒給時
	 * 有標記一律當成正在進行，也不清。
	 */
	archiveClaims?: Readonly<{ isActive: (claim: string) => boolean; cleanup: (projectId: string) => Promise<unknown> }>
	/**
	 * 測試用：蓋過 Workspace 設定的等待時間。沒給時照專案預設分支上的 `review.archive.waitHours`（D99、D291，和歸檔用同一個值），設定讀不到時
	 * 用預設的 24 小時。
	 */
	archiveWaitMs?: number
	/** 現在的時間（測試用；判斷修改期限，資料庫的交易裡用留言串的資料存取自己的時鐘再判斷一次）。 */
	now?: () => number
	/** 測試用：寫入之後的影響確認檢查走了快速判斷（`skipped`）或完整計算（`full`）。 */
	onImpactReconcile?: (kind: 'skipped' | 'full') => void
}>

type Who = Readonly<{
	accountId: string
	via: string
	displayName: string
	tokenName: string | null
	agent: boolean
	/** 透過 token。 */
	token: boolean
	permissions: readonly string[]
}>

/** 解析好的版本：變更集或分支、commit 和那個 commit 的衍生索引。 */
type Version = Readonly<{ changeSetId: string | null; branch: string | null; commit: string; writeSequence: number | null; index: DerivedIndex }>

/** 判斷定案權限要的錨點（資料庫或歸檔裡的留言串都有）；影響確認串照它的分類（P1-14）。 */
type FinalizeTarget = Pick<ReviewThreadRecord, 'anchorKind' | 'anchorId' | 'anchorNodeKind'> & Readonly<{ kind?: string; impact?: ImpactThreadData | null }>

const iso = (value: number | null): string | null => value === null ? null : new Date(value).toISOString()

function authorOf(who: Who): ReviewAuthor {
	return { accountId: who.accountId, via: who.via, displayName: who.displayName, tokenName: who.tokenName, agent: who.agent }
}

function authorView(author: ReviewAuthor | ArchivedAuthor): ReviewAuthorView {
	return { accountId: author.accountId, displayName: author.displayName, via: author.via, tokenName: author.tokenName, agent: author.agent }
}

function deletionOf(tombstone: Pick<ReviewTombstoneRecord, 'author' | 'createdAt'> | ArchivedTombstone | undefined): ReviewDeletionView | undefined {
	if (!tombstone) return undefined
	return { by: tombstone.author.accountId, at: typeof tombstone.createdAt === 'number' ? iso(tombstone.createdAt)! : tombstone.createdAt }
}

function decisionView(decision: ReviewDecisionRecord | ArchivedDecision, deleted?: ReviewDeletionView): ReviewDecisionView {
	const recorded = 'recordedAt' in decision ? decision.recordedAt : iso(decision.createdAt)!
	const edited = typeof decision.editedAt === 'number' ? iso(decision.editedAt) : decision.editedAt
	return Object.freeze({
		body: deleted ? '' : decision.body ?? '',
		author: authorView(decision.author),
		seen: decision.seen === null ? null : { ...decision.seen },
		recordedAt: recorded,
		editedAt: edited,
		...(deleted ? { deleted } : {}),
		...(decision.binding ? { kind: decision.binding.kind, binds: decision.binding.binds, ...(decision.binding.finding ? { finding: decision.binding.finding } : {}) } : {}),
	})
}

/** 刪除標記（資料庫裡還沒寫進 Git 的，加上歸檔分支上的）：位置 → 標記；Decision 是 {@link DECISION_TOMBSTONE_POSITION}。 */
type Deletions = ReadonlyMap<number, ReviewDeletionView>

/** 還沒寫進 Git 的刪除標記上記的退回原因（D290），合在一起。 */
function tombstonesHeld(pending: readonly ReviewTombstoneRecord[]): readonly string[] {
	return [...new Set(pending.flatMap(tombstone => tombstone.archiveHeld ?? []))]
}

function deletionsOf(archived: readonly ArchivedTombstone[], pending: readonly ReviewTombstoneRecord[]): Deletions {
	const found = new Map<number, ReviewDeletionView>()
	for (const tombstone of archived) {
		const position = 'message' in tombstone.target ? tombstone.target.message : DECISION_TOMBSTONE_POSITION
		if (!found.has(position)) found.set(position, deletionOf(tombstone)!)
	}
	for (const tombstone of pending) if (!found.has(tombstone.targetPosition)) found.set(tombstone.targetPosition, deletionOf(tombstone)!)
	return found
}

/** 已經歸檔的留言串（D73）。 */
export function archivedThreadView(thread: ArchivedThread, deletions: Deletions, held: readonly string[] = []): ReviewThreadView {
	return Object.freeze({
		id: thread.id,
		kind: thread.kind,
		anchor: anchorOf(thread.anchorKind, thread.anchorId, thread.anchorRow),
		anchorKind: thread.anchorNodeKind,
		state: thread.state,
		blocking: thread.blocking,
		changeSetId: thread.changeSetId,
		openedOn: thread.openedBranch !== null ? { branch: thread.openedBranch } : { changeSetId: thread.changeSetId ?? '' },
		openedBy: { ...thread.openedBy },
		messageCount: thread.messageCount,
		createdAt: thread.createdAt,
		updatedAt: thread.updatedAt,
		closedAt: thread.closedAt,
		closedBy: thread.closedBy,
		decision: thread.decision === null ? null : decisionView(thread.decision, deletions.get(DECISION_TOMBSTONE_POSITION)),
		archive: { state: 'archived' as const, ...(held.length > 0 ? { held } : {}) },
		...(thread.impact ? { impact: thread.impact } : {}),
	})
}

function mentionView(record: MentionRecord): ReviewMentionView {
	return Object.freeze(record.kind === 'account' ? { accountId: record.id, name: record.name } : { roleId: record.id, name: record.name })
}

/** 已經歸檔的訊息；mention 照歸檔檔案（撤回的沒有），標記刪除時不顯示。 */
export function archivedMessageView(message: ArchivedMessage, deleted?: ReviewDeletionView): ReviewMessageView {
	return Object.freeze({
		id: message.id,
		position: message.position,
		kind: message.kind,
		body: deleted || message.body === null ? '' : message.body,
		...(message.state !== null ? { state: message.state } : {}),
		...(message.blocking !== null ? { blocking: message.blocking } : {}),
		author: authorView(message.author),
		seen: message.seen === null ? null : { ...message.seen },
		mentions: deleted ? Object.freeze([]) : Object.freeze(message.mentions.map(mentionView)),
		createdAt: message.createdAt,
		...(message.editedAt !== null ? { editedAt: message.editedAt } : {}),
		...(message.withdrawnAt !== null ? { withdrawn: true as const } : {}),
		...(deleted ? { deleted } : {}),
	})
}

export function reviewThreadView(record: ReviewThreadRecord, extra: Readonly<{ decision?: ReviewDecisionRecord | null; waitMs?: number; deletions?: Deletions; held?: readonly string[] }> = {}): ReviewThreadView {
	const waitMs = extra.waitMs ?? DEFAULT_REVIEW_ARCHIVE_WAIT_MS
	const held = [...new Set([...(record.archiveHeld ?? []), ...(extra.held ?? [])])]
	return Object.freeze({
		id: record.id,
		kind: record.kind,
		anchor: anchorOf(record.anchorKind, record.anchorId, record.anchorRow),
		anchorKind: record.anchorNodeKind,
		state: record.state,
		blocking: record.blocking,
		changeSetId: record.changeSetId,
		openedOn: record.openedBranch !== null ? { branch: record.openedBranch } : { changeSetId: record.changeSetId ?? '' },
		openedBy: { accountId: record.openedBy, via: record.openedVia, agent: record.openedByAgent },
		messageCount: record.messageCount,
		createdAt: iso(record.createdAt)!,
		updatedAt: iso(record.updatedAt)!,
		closedAt: iso(record.closedAt),
		closedBy: record.closedBy,
		decision: extra.decision ? decisionView(extra.decision, extra.deletions?.get(DECISION_TOMBSTONE_POSITION)) : null,
		archive: {
			state: 'pending' as const,
			editableUntil: record.closedAt === null ? null : iso(record.closedAt + waitMs),
			...(held.length > 0 ? { held } : {}),
			...(record.archiveLanded !== null ? { inGitHistory: true as const } : {}),
		},
		...(record.impact ? { impact: record.impact } : {}),
	})
}

/** 資料庫裡的訊息。`mentions` 是它的 mention（P1-12）；標記刪除時和內容一起不顯示（撤回的訊息資料庫裡已經沒有 mention）。 */
export function reviewMessageView(record: ReviewMessageRecord, deleted?: ReviewDeletionView, mentions: readonly MentionRecord[] = []): ReviewMessageView {
	return Object.freeze({
		id: record.id,
		position: record.position,
		kind: record.kind,
		body: deleted ? '' : record.body,
		...(record.state !== null ? { state: record.state } : {}),
		...(record.blocking !== null ? { blocking: record.blocking } : {}),
		author: authorView(record.author),
		seen: record.seen === null ? null : { ...record.seen },
		mentions: deleted ? Object.freeze([]) : Object.freeze(mentions.map(mentionView)),
		createdAt: iso(record.createdAt)!,
		...(record.editedAt !== null ? { editedAt: iso(record.editedAt)! } : {}),
		...(record.withdrawnAt !== null ? { withdrawn: true as const } : {}),
		...(deleted ? { deleted } : {}),
	})
}

function invalid(message: string): ReviewError {
	return new ReviewError('review.invalid_input', message)
}

function requireId(raw: unknown, what: string): string {
	if (typeof raw !== 'string' || raw === '' || raw.length > 100) throw invalid(`${what} is an internal ID.`)
	return raw
}

/** 錨點的寫法（27 §3）：剛好一個欄位；例子表的列是 `{ node: <Scenario ID>, row: <列 ID> }`（W-03f，27 §3〔推得：D155、D329、D357〕）。 */
function normalizeAnchor(raw: unknown): Readonly<{ kind: ReviewAnchorKind; id: string; row?: string }> {
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('anchor is one of { node }, { node, row }, { topicId }, { changeSetId } or { resourceId } (27 §3).')
	const record = raw as Record<string, unknown>
	if (Object.hasOwn(record, 'row')) {
		if (Object.keys(record).length !== 2 || !Object.hasOwn(record, 'node')) throw invalid('anchor.row goes only with node: { node: <Scenario ID>, row: <row ID> } names a row of the Scenario\'s examples table (27 §3, D357).')
		return { kind: 'node', id: requireId(record.node, 'anchor.node'), row: requireId(record.row, 'anchor.row') }
	}
	const entries = Object.entries(record)
	const fields: Readonly<Record<string, ReviewAnchorKind>> = { node: 'node', topicId: 'topic', changeSetId: 'change_set', resourceId: 'resource' }
	if (entries.length !== 1 || !Object.hasOwn(fields, entries[0]![0])) throw invalid('anchor is one of { node }, { topicId }, { changeSetId } or { resourceId } (27 §3), with exactly one field.')
	const [field, value] = entries[0]!
	return { kind: fields[field]!, id: requireId(value, `anchor.${field}`) }
}

function normalizeAt(raw: unknown): ReviewAt | undefined {
	if (raw === undefined || raw === null) return undefined
	if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid('at is { changeSetId } (the change set version you read) or { branch } (a long-lived branch).')
	const entries = Object.entries(raw as Record<string, unknown>)
	if (entries.length !== 1) throw invalid('at is { changeSetId } or { branch }, with exactly one field.')
	const [field, value] = entries[0]!
	if (field === 'changeSetId') return { changeSetId: requireId(value, 'at.changeSetId') }
	if (field === 'branch') {
		let branch: string | null
		try { branch = normalizeBranchName(value) }
		catch { branch = null }
		if (branch === null) throw invalid(`at.branch ${JSON.stringify(value)} is not a valid branch name.`)
		return { branch }
	}
	throw invalid('at is { changeSetId } or { branch }.')
}

/** 留言的內容：去掉前後空白之後不能是空的（`required`），最多 {@link REVIEW_MESSAGE_MAX_LENGTH} 個字元。 */
function normalizeDecision(raw: unknown): DecisionInput | undefined {
	if (raw === undefined || raw === null) return undefined
	if (typeof raw === 'string') return { body: normalizeBody(raw, true) }
	const shape = 'decision is the text of the Decision, or { body, kind, finding? } with kind waive or accept_as_evidence (11 §7.4).'
	if (!isRecord(raw)) throw invalid(shape)
	for (const key of Object.keys(raw)) if (key !== 'body' && key !== 'kind' && key !== 'finding') throw invalid(`decision.${key} is not a known field. ${shape}`)
	const kind = (DECISION_KINDS as readonly unknown[]).includes(raw.kind) ? raw.kind as DecisionKind : undefined
	if (kind === undefined) throw invalid(`decision.kind must be waive or accept_as_evidence; for a plain Decision pass the text itself. ${shape}`)
	const body = normalizeBody(raw.body, true)
	if (raw.finding === undefined || raw.finding === null) return { body, request: { kind } }
	const finding = raw.finding
	if (!isRecord(finding) || Object.keys(finding).some(key => key !== 'code' && key !== 'node' && key !== 'path') || typeof finding.code !== 'string' || finding.code === '' || typeof finding.node !== 'string' || finding.node === '' || typeof finding.path !== 'string')
		throw invalid('decision.finding is { code, node, path }: the diagnostic code and position of the known contradiction to waive, copied from validate or the handoff readiness (11 §7.4).')
	return { body, request: { kind, finding: { code: finding.code, node: finding.node, path: finding.path } } }
}

function normalizeBody(raw: unknown, required: boolean): string {
	if (raw === undefined || raw === null) {
		if (required) throw invalid('body is the message text; it cannot be empty.')
		return ''
	}
	if (typeof raw !== 'string') throw invalid('body is text.')
	const body = raw.trim()
	if (required && body === '') throw invalid('body is the message text; it cannot be empty.')
	if (body.length > REVIEW_MESSAGE_MAX_LENGTH) throw invalid(`body is at most ${REVIEW_MESSAGE_MAX_LENGTH} characters.`)
	// PostgreSQL 的 text 存不了 NUL（比照職責的撰寫指引）；換行照常保留。
	if (body.includes('\u0000')) throw invalid('body cannot contain the NUL character (U+0000).')
	return body
}

/**
 * mention 的對象（P1-12，27 §5）：`{ accountId }` 或 `{ roleId }` 的陣列，各剛好一個欄位；重複的只留第一個，去掉重複之後最多
 * `REVIEW_MENTION_MAX` 個。是不是目前的成員、這個專案的職責，在寫入的交易裡檢查。
 */
function normalizeMentions(raw: unknown): readonly MentionTarget[] {
	if (raw === undefined || raw === null) return []
	const shape = 'mentions is a list of { accountId } (a current member) or { roleId } (a role of this project) (27 §5, D150).'
	if (!Array.isArray(raw)) throw invalid(shape)
	const targets = (raw as unknown[]).map((item): MentionTarget => {
		if (item === null || typeof item !== 'object' || Array.isArray(item)) throw invalid(shape)
		const entries = Object.entries(item as Record<string, unknown>)
		if (entries.length !== 1 || (entries[0]![0] !== 'accountId' && entries[0]![0] !== 'roleId')) throw invalid(shape)
		const [field, value] = entries[0]!
		return { kind: field === 'accountId' ? 'account' : 'role', id: requireId(value, `mentions[].${field}`) }
	})
	// 先去重複再算上限（和資料庫的寫入同一份規則，`uniqueMentionTargets`）。
	return uniqueMentionTargets(targets)
}

export function createReviewService(options: ReviewServiceOptions): ReviewService {
	const config = options.workspaceIndex ?? PRODUCT_WORKSPACE_INDEX
	const policy = options.impactPolicy ?? PRODUCT_IMPACT_POLICY
	/** 每個專案的等待時間（每次請求開始時重新讀，{@link begin}）。 */
	const waits = new Map<string, number>()
	const waitOf = (projectId: string): number => options.archiveWaitMs ?? waits.get(projectId) ?? DEFAULT_REVIEW_ARCHIVE_WAIT_MS

	/** 這個專案的等待時間（D291）：專案預設分支上的設定；讀不到或不合法時用預設。 */
	async function loadWait(projectId: string): Promise<void> {
		if (options.archiveWaitMs !== undefined) return
		try {
			const read = await options.workspaceSettings().projectSettings(projectId)
			waits.set(projectId, read.state === 'valid' ? reviewArchiveSettingsOf(read.settings).waitHours * 3_600_000 : DEFAULT_REVIEW_ARCHIVE_WAIT_MS)
		}
		catch (error) {
			log.warn(`specdesk: reading the review archive settings of project ${projectId} failed; using the default waiting period: ${error instanceof Error ? error.message : String(error)}`)
			waits.set(projectId, DEFAULT_REVIEW_ARCHIVE_WAIT_MS)
		}
	}
	const now = options.now ?? Date.now
	const notFound = () => new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
	const threadNotFound = (id: string) => new ReviewError('review.not_found', `No review thread ${JSON.stringify(id)} in this project.`)

	async function requireProjectId(idOrSlug: string): Promise<string> {
		const project = await (await options.projects()).findProject(idOrSlug)
		if (!project) throw notFound()
		return project.id
	}

	async function assertState(projectId: string, operation: ProjectOperation): Promise<void> {
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted) throw notFound()
		const refusal = projectRefusal(state, operation)
		if (refusal) throw new ProjectStateError(refusal)
	}

	/** 專案現在的狀態開不開放這個介面（不丟錯誤）。 */
	async function stateAllows(projectId: string, operation: ProjectOperation): Promise<boolean> {
		const state = await (await options.projects()).projectState(projectId)
		return state !== undefined && projectAllows(state, operation)
	}

	/** 操作的人現在在這個專案的身分和權限（每次讀資料庫；token 重新計算，22 §1.2）。不是成員、token 失效時當成找不到專案。 */
	async function resolveWho(projectId: string, actor: ProjectActor): Promise<Who> {
		if (actor.kind !== 'account') throw notFound()
		if (actor.via) {
			if (actor.via.projectId !== projectId || !options.tokens) throw notFound()
			const checked = await (await options.tokens()).recheck(actor.via.tokenId, projectId)
			if (!checked.ok) throw notFound()
			const identity = checked.identity
			return { accountId: identity.account.id, via: `${identity.type}-token:${identity.tokenId}`, displayName: identity.account.displayName, tokenName: identity.name, agent: identity.type === 'agent', token: true, permissions: identity.permissions }
		}
		const membership = await (await options.projects()).membership(projectId, actor.accountId)
		if (!membership) throw notFound()
		const displayName = await (await options.changeSets()).accountDisplayName(actor.accountId) ?? actor.accountId
		return { accountId: actor.accountId, via: '', displayName, tokenName: null, agent: false, token: false, permissions: membership.permissions }
	}

	/** 透過 token 留言、改狀態：token 目前有效的權限不能是空的（22 §1.2：權限是空的 token 只能讀〔推得：D198〕）。 */
	function requireTokenCanAct(who: Who): void {
		if (who.token && who.permissions.length === 0)
			throw new ProjectError('auth.scope_denied', 'This token has no permission in effect, so it only reads (22 §1.2); commenting needs a token with at least one permission.', { requiredKeys: [] })
	}

	async function begin(idOrSlug: string, actor: ProjectActor, operation: ProjectOperation): Promise<Readonly<{ projectId: string; who: Who }>> {
		const projectId = await requireProjectId(idOrSlug)
		const who = await resolveWho(projectId, actor)
		await assertState(projectId, operation)
		await loadWait(projectId)
		return { projectId, who }
	}

	/** 資料庫裡的留言串。已經歸檔的（不在資料庫）是 `review.invalid_transition`：定案的留言串不再改變（27 §2）。 */
	async function requireThread(projectId: string, threadId: string): Promise<ReviewThreadRecord> {
		const thread = isUuidV7(threadId) ? await (await options.reviews()).get(projectId, threadId) : undefined
		if (thread) return thread
		const archived = isUuidV7(threadId) ? await archivedThread(projectId, threadId) : undefined
		if (archived) throw new ReviewError('review.invalid_transition', `The thread is ${archived.thread.state} and archived; a finalized thread does not change (27 §2, D73).`)
		throw threadNotFound(threadId)
	}

	// ---- 版本 ----

	async function gitOptions(): Promise<GitSessionOptions> {
		return { ...options.git, temporaryDirectory: options.git?.temporaryDirectory ?? await gitTemporaryDirectory(options.dataDirectory) }
	}

	/** 這個 commit 的衍生索引（從 Git 物件讀，同一個 tree 的索引快取起來）。讀不到時是 `review.version_unavailable`。 */
	async function indexAt(projectId: string, what: string, commitOf: (session: GitSession, clone: string) => Promise<string>): Promise<Readonly<{ commit: string; index: DerivedIndex }>> {
		const repository = await (await options.repositories()).repository(projectId)
		if (!repository) throw notFound()
		const clone = projectDataLayout(options.dataDirectory, projectId).clone
		const git = await gitOptions()
		try {
			return await options.gitLock.shared(projectId, () => withGitSession({ kind: 'none' }, async (session) => {
				const commit = await commitOf(session, clone)
				return { commit, index: await buildDerivedIndex(await gitTreeSnapshot(session, clone, { commit, workspacePath: repository.workspacePath }), config) }
			}, git))
		}
		catch (error) {
			if (error instanceof SnapshotReadError || error instanceof ChangeSetGitError) {
				log.warn(`specdesk: reading ${what} of project ${projectId} for a review thread failed: ${error.message}`)
				throw new ReviewError('review.version_unavailable', `${what} cannot be read right now; try again.`)
			}
			throw error
		}
	}

	async function commentableChangeSet(projectId: string, changeSetId: string): Promise<ChangeSetRecord> {
		const record = isUuidV7(changeSetId) ? await (await options.changeSets()).get(projectId, changeSetId) : undefined
		if (!record || record.state !== 'open')
			throw new ReviewError('review.version_not_found', `No open change set ${JSON.stringify(changeSetId)} in this project to comment on; comment on the long-lived branch it was merged into with at: { branch } instead.`)
		return record
	}

	/**
	 * 開啟中的變更集的 head（資料庫記的 head commit 和寫入序號）和它的衍生索引，只建 head 的索引。呼叫端已經確認是成員（所有成員都能讀
	 * 變更集，D122）。
	 */
	async function changeSetVersion(projectId: string, changeSetId: string): Promise<Version> {
		const record = await commentableChangeSet(projectId, changeSetId)
		const { commit, index } = await indexAt(projectId, `change set ${changeSetId}`, async () => record.headCommit)
		return { changeSetId, branch: null, commit, writeSequence: record.writeSequence, index }
	}

	/** 長期分支在服務最近一次 fetch 的位置，和那個 commit 的衍生索引。 */
	async function branchVersion(projectId: string, branch: string): Promise<Version> {
		const longLived = await options.workspaceSettings().longLivedBranches(projectId)
		if (!matchesAnyBranchPattern(longLived, branch))
			throw new ReviewError('review.version_not_found', `${branch} is not a long-lived branch (${longLived.join(', ')}; D83); comment on the change set version with at: { changeSetId } instead.`)
		const { commit, index } = await indexAt(projectId, branch, async (session, clone) => {
			const found = await resolveCommit(session, clone, `refs/remotes/origin/${branch}`)
			if (found === undefined) throw new ReviewError('review.version_not_found', `${branch} is not on the remote (as of the last fetch).`)
			return found
		})
		return { changeSetId: null, branch, commit, writeSequence: null, index }
	}

	function versionAt(projectId: string, at: ReviewAt): Promise<Version> {
		return 'changeSetId' in at ? changeSetVersion(projectId, at.changeSetId) : branchVersion(projectId, at.branch)
	}

	/**
	 * 錨點在這個版本的節點（語意節點、主題或資源）；種類不合這種錨點時是 undefined。同一個 ID 有好幾份時（繞過服務的檔案，merge 前的驗證
	 * 會擋）優先取沒有軟刪除的那一份。
	 */
	function anchorNode(index: DerivedIndex, kind: Exclude<ReviewAnchorKind, 'change_set'>, id: string): IndexedNode | undefined {
		const matches = (node: IndexedNode) => kind === 'node'
			? NODE_KINDS.includes(node.kind)
			: kind === 'topic' ? node.kind === TOPIC_RESOURCE_KIND : !NODE_KINDS.includes(node.kind) && node.kind !== TOPIC_RESOURCE_KIND
		const nodes = index.resolve(id).filter(matches)
		return nodes.find(node => !node.deleted) ?? nodes[0]
	}

	/**
	 * 錨點在這個版本的狀態和 digest（D58、D247）。例子表的列（W-03f，`row`）：Scenario 裡有那一列時跟著 Scenario 的刪除狀態、digest 是列的 digest（D357）；
	 * 拿掉的列就是刪除，不留刪除標記，所以是 `missing`（27 §3〔共識：D356〕：比照軟刪除歸檔）。
	 */
	function seenOf(version: Version, kind: ReviewAnchorKind, id: string, row?: string | null): ReviewSeen {
		const base = { changeSetId: version.changeSetId, branch: version.branch, commit: version.commit, writeSequence: version.writeSequence }
		if (kind === 'change_set') return { ...base, anchor: null, digest: null }
		const node = anchorNode(version.index, kind, id)
		if (!node) return { ...base, anchor: 'missing', digest: null }
		if (row !== undefined && row !== null) {
			if (!rowOf(version.index, node, row)) return { ...base, anchor: 'missing', digest: null }
			return { ...base, anchor: node.deleted ? 'deleted' : 'present', digest: pinDigestOf(version.index, policy, row) ?? null }
		}
		return { ...base, anchor: node.deleted ? 'deleted' : 'present', digest: pinDigestOf(version.index, policy, id) ?? null }
	}

	/** 這個 Scenario 在這個版本裡有沒有這一列（W-03f）。 */
	function rowOf(index: DerivedIndex, node: IndexedNode, row: string): boolean {
		if (node.kind !== 'scenario') return false
		const data = index.resources.find(resource => resource.file === node.file)?.data
		return data !== undefined && exampleRowsIn(data).some(item => item.id === row)
	}

	/** 錨點解析不到時的說明：指出應該用哪一種寫法。 */
	function anchorMissing(index: DerivedIndex, kind: Exclude<ReviewAnchorKind, 'change_set'>, id: string): ReviewError {
		const found = index.resolve(id)[0]
		const where = 'in the version you read'
		if (found) {
			const hint = NODE_KINDS.includes(found.kind) ? '{ node }' : found.kind === TOPIC_RESOURCE_KIND ? '{ topicId }' : '{ resourceId }'
			return new ReviewError('review.anchor_not_found', `${id} is a ${found.kind}; anchor it with ${hint} (27 §3).`)
		}
		const what = kind === 'node' ? 'semantic node' : kind === 'topic' ? 'topic' : 'resource'
		return new ReviewError('review.anchor_not_found', `No ${what} ${id} ${where}.`)
	}

	// ---- 定案權限 ----

	const anyContentFinalize = (): string[] => CONTENT_CATEGORIES.map(category => `${category}.finalize`)

	/** `{changeSetId}` 錨點的定案權限（D167，D289 修訂）：開啟中和關閉之後都用這一個判斷，差別只在改到的分類從哪裡來。 */
	function changeSetFinalizeKeys(touched: ClosedCategories): readonly string[] {
		// Asset 不算定案用的分類（D289，和 D249「Asset 不需要核准」一致）：`touched.assets` 不看，否則加一個 Asset 就放寬了能定案的人。
		const keys = touched.categories.map(category => `${category}.finalize`)
		// 沒有改到任何分類（只改了 Asset，或什麼都沒改）：有「merge 變更集」權限的人（D167）。
		return keys.length > 0 ? keys : ['changeset.merge']
	}

	/** 能定案這個錨點的權限 key，有其中任何一個就可以（22 §1.1、27 §2、D167）；空的是沒有人能定案。 */
	async function finalizeKeys(projectId: string, thread: FinalizeTarget): Promise<readonly string[]> {
		// 影響確認串：有受影響分類「定案」權限的成員（27 §3.1、D148），不是錨點（變更集）的規則。
		if (thread.kind === IMPACT_THREAD_KIND && thread.impact) return [`${thread.impact.category}.finalize`]
		switch (thread.anchorKind) {
			case 'node': return ['semantic.finalize']
			case 'topic': return ['topic.finalize']
			case 'resource': {
				// Asset 不另外設分類：任一內容分類的定案權限（D167、D154）。
				if (thread.anchorNodeKind === ASSET_RESOURCE_KIND) return anyContentFinalize()
				const category = categoryOfResource(thread.anchorNodeKind)
				return category === undefined ? [] : [`${category}.finalize`]
			}
			case 'change_set': {
				const record = await (await options.changeSets()).get(projectId, thread.anchorId)
				if (!record) return ['changeset.merge']
				// 已經 merge 或放棄的變更集：base 到 head 的 commit 可能已經不在（例如重新 clone 之後），用關閉時記下的分類（同一個判斷，
				// `closingCategories`）；沒有這份紀錄時看 `changeset.merge`。
				if (record.state !== 'open') return record.closedCategories === null ? ['changeset.merge'] : changeSetFinalizeKeys(record.closedCategories)
				let touched: Awaited<ReturnType<ChangeSetService['changedCategories']>>
				try { touched = await options.changeSetService().changedCategories(projectId, record) }
				catch (error) {
					log.warn(`specdesk: reading what change set ${record.id} of project ${projectId} changes failed: ${error instanceof Error ? error.message : String(error)}`)
					throw new ReviewError('review.version_unavailable', 'What this change set changes cannot be read right now, so who may finalize the thread is unknown; try again.')
				}
				return changeSetFinalizeKeys({ categories: touched.categories, assets: touched.assets === true })
			}
		}
	}

	function refuseAgent(who: Who, what: string): void {
		if (who.agent) throw new ReviewError('review.agent_not_allowed', `Agent tokens cannot ${what} a review thread; an Agent may only mark it ready (27 §2, D122). A person does this in the Workbench, or with a personal token through the API.`)
	}

	async function requireFinalize(projectId: string, thread: FinalizeTarget, who: Who, what: string): Promise<void> {
		const keys = await finalizeKeys(projectId, thread)
		if (who.permissions.some(key => keys.includes(key))) return
		throw new ProjectError('auth.scope_denied', keys.length === 0
			? `Nobody can ${what} a thread anchored on a ${thread.anchorNodeKind}: it belongs to no content category (22 §1.1).`
			: `To ${what} this thread you need ${keys.length === 1 ? keys[0] : `one of ${keys.join(', ')}`} (27 §2, D125, D167).`, { requiredKeys: keys })
	}

	// ---- 寫入 ----

	async function appendTo(projectId: string, thread: ReviewThreadRecord, message: Parameters<ReviewThreadStore['append']>[2], change?: Parameters<ReviewThreadStore['append']>[3], decision?: Parameters<ReviewThreadStore['append']>[4]): Promise<ReviewMessageOutcome> {
		const store = await options.reviews()
		const result = await store.append(projectId, thread.id, message, change, decision)
		if (result.ok) return { thread: reviewThreadView(result.thread, { decision: result.decision ?? await store.decision(projectId, thread.id) ?? null, waitMs: waitOf(projectId) }), message: reviewMessageView(result.message, undefined, result.mentions), notified: result.notified }
		if (!result.thread) throw threadNotFound(thread.id)
		if (result.full) throw new ReviewError('review.too_many_messages', `The thread has reached ${ARCHIVE_THREAD_MAX_MESSAGES} messages, the most an archived thread holds (D74); the last one is kept for resolving or dismissing it. Open a new thread to continue.`)
		throw transitionRefused(result.thread, change?.state ?? (change?.blocking === undefined ? undefined : 'blocking'))
	}

	/** 資料庫裡的留言串的檢視（帶 Decision 和還沒寫進 Git 的刪除標記）。 */
	async function dbThreadView(projectId: string, thread: ReviewThreadRecord): Promise<ReviewThreadView> {
		const store = await options.reviews()
		const pending = await store.tombstones(projectId, thread.id)
		return reviewThreadView(thread, { decision: await store.decision(projectId, thread.id) ?? null, waitMs: waitOf(projectId), deletions: deletionsOf([], pending), held: tombstonesHeld(pending) })
	}

	async function archiveSnapshot(projectId: string): Promise<ArchiveSnapshot | undefined> {
		return options.archive ? options.archive.snapshot(projectId) : undefined
	}

	/** 已經歸檔的留言串和它的刪除標記（歸檔分支上的，加上資料庫裡還沒寫進 Git 的）。不在歸檔裡時是 undefined。 */
	async function archivedThread(projectId: string, threadId: string, snapshot?: ArchiveSnapshot): Promise<Readonly<{ thread: ArchivedThread; deletions: Deletions; held: readonly string[]; snapshot: ArchiveSnapshot }> | undefined> {
		const current = snapshot ?? await archiveSnapshot(projectId)
		const thread = current?.threads.get(threadId)
		if (!current || !thread) return undefined
		const pending = await (await options.reviews()).tombstones(projectId, threadId)
		return { thread, deletions: deletionsOf(current.tombstones.get(threadId) ?? [], pending), held: tombstonesHeld(pending), snapshot: current }
	}

	/** 修改和撤回的期限已過，或這個留言串正在歸檔，或內容已經在 Git 的歷史裡（D75、D292）。 */
	function editWindowClosed(thread: ReviewThreadRecord, now: number): boolean {
		return thread.archiveClaim !== null || thread.archiveLanded !== null || (thread.closedAt !== null && now >= thread.closedAt + waitOf(thread.projectId))
	}

	/** 留言串正在歸檔（那一次已經讀了內容）：這時候不新增刪除標記，等歸檔結束再刪（D297）。 */
	function beingArchived(what: string): ReviewError {
		return new ReviewError('review.not_editable', `The thread is being archived right now, so ${what} cannot be marked deleted at this moment; try again in a moment. If that archive run succeeds, the content is already in the Git history, so rotate any secret it contained (D297).`)
	}

	/** 修改、撤回或清掉內容之後：刪掉舊內容寫進 clone 的 blob（D297、D75：舊版本不保留）。 */
	async function cleanupClone(projectId: string): Promise<void> {
		if (!options.archiveClaims) return
		await options.archiveClaims.cleanup(projectId).catch((error: unknown) => log.warn(`specdesk: removing review archive objects from the clone of project ${projectId} failed; it is retried at the next archive run: ${error instanceof Error ? error.message : String(error)}`))
	}

	/** 新增刪除標記；清掉了內容時，刪掉那個檔案之前寫進 clone 的 blob（D297）。 */
	async function addTombstone(projectId: string, input: Omit<Parameters<ReviewThreadStore['addTombstone']>[1], 'claimActive'>): ReturnType<ReviewThreadStore['addTombstone']> {
		const added = await (await options.reviews()).addTombstone(projectId, { ...input, ...(options.archiveClaims ? { claimActive: options.archiveClaims.isActive } : {}) })
		if (typeof added === 'object' && added.cleanup) await cleanupClone(projectId)
		return added
	}

	/** 這個人現在有沒有這個錨點的定案權限。 */
	async function holdsFinalize(projectId: string, target: FinalizeTarget, who: Who): Promise<boolean> {
		const keys = await finalizeKeys(projectId, target)
		return who.permissions.some(key => keys.includes(key))
	}

	function notEditable(thread: ReviewThreadRecord, what: string): ReviewError {
		return new ReviewError('review.not_editable', thread.archiveClaim !== null
			? `The thread is being archived right now, so ${what} can no longer change; once it is archived you can mark it deleted (D75).`
			: `The waiting period after the thread was ${thread.state} has passed, so ${what} can no longer change; you can only mark it deleted, and the content stays in the Git history (D75).`)
	}

	/** 這則訊息是這個人寫的：同一個帳號；Agent token 只算同一個 token 寫的〔推得：D85、D178〕。 */
	function isMessageAuthor(who: Who, author: Readonly<{ accountId: string; via: string }>): boolean {
		return author.accountId === who.accountId && (!who.agent || author.via === who.via)
	}

	function requireMessageAuthor(who: Who, author: Readonly<{ accountId: string; via: string }>): void {
		if (!isMessageAuthor(who, author))
			throw new ReviewError('review.not_author', 'Only the person who wrote a message changes, withdraws or marks it deleted (D75); an Agent token only its own messages. Project administrators and platform administrators may mark any message deleted.')
	}

	/**
	 * 可以標記刪除別人的訊息的管理者（D292）：有 `project.admin` 的專案管理（不是 Agent token），或在 Workbench 登入操作的平台管理員
	 * （透過 token 時不算，平台的身分不跟著 token）。
	 */
	async function isMessageAdmin(who: Who, actor: ProjectActor): Promise<boolean> {
		if (who.agent) return false
		if (who.permissions.includes(PROJECT_ADMIN_KEY)) return true
		return !who.token && await (await options.projects()).actorIsPlatformAdmin(actor)
	}

	/** Decision 只有記錄的人改（D75、D76），而且現在還要有定案權限（D125）。Agent token 不能定案，也不能改 Decision。 */
	async function requireDecisionAuthor(projectId: string, who: Who, author: Readonly<{ accountId: string }>, target: FinalizeTarget, what: string): Promise<void> {
		refuseAgent(who, what)
		if (author.accountId !== who.accountId) throw new ReviewError('review.not_author', 'Only the person who recorded a Decision changes, withdraws or marks it deleted (D75, D76).')
		await requireFinalize(projectId, target, who, what)
	}

	function requirePosition(position: number): number {
		if (!Number.isSafeInteger(position) || position < 0) throw invalid('position is the position of a message in the thread (0, 1, …).')
		return position
	}

	function messageNotFound(threadId: string, position: number): ReviewError {
		return new ReviewError('review.not_found', `The review thread ${JSON.stringify(threadId)} has no message at position ${position}.`)
	}

	/** 修改：資料庫裡的留言串；已經歸檔的只能標記刪除（D75）。 */
	async function requireEditableThread(projectId: string, threadId: string, what: string): Promise<ReviewThreadRecord> {
		const thread = isUuidV7(threadId) ? await (await options.reviews()).get(projectId, threadId) : undefined
		if (thread) return thread
		if (isUuidV7(threadId) && await archivedThread(projectId, threadId)) throw new ReviewError('review.not_editable', `The thread is archived, so ${what} can no longer change; you can only mark it deleted, and the content stays in the Git history (D75).`)
		throw threadNotFound(threadId)
	}

	/**
	 * 標記刪除的對象：已經歸檔的留言串，或還在資料庫的，連同已經有的刪除標記。還在資料庫的有三種：過了修改期限的定案留言串（D75）、管理者刪
	 * 別人寫的（D292、D298），和專案封存或認證失效時（D583）；後兩種的留言串可能還開著。
	 */
	async function tombstoneTarget(projectId: string, threadId: string): Promise<
		| Readonly<{ kind: 'db'; thread: ReviewThreadRecord; anchor: FinalizeTarget; deletions: Deletions }>
		| Readonly<{ kind: 'archived'; thread: ArchivedThread; anchor: FinalizeTarget; deletions: Deletions; snapshot: ArchiveSnapshot }>
	> {
		const store = await options.reviews()
		const thread = isUuidV7(threadId) ? await store.get(projectId, threadId) : undefined
		if (thread) return { kind: 'db', thread, anchor: thread, deletions: deletionsOf([], await store.tombstones(projectId, threadId)) }
		const archived = isUuidV7(threadId) ? await archivedThread(projectId, threadId) : undefined
		if (!archived) throw threadNotFound(threadId)
		return { kind: 'archived', thread: archived.thread, anchor: archived.thread, deletions: archived.deletions, snapshot: archived.snapshot }
	}

	async function threadViewAfterTombstone(projectId: string, threadId: string): Promise<ReviewThreadView> {
		const store = await options.reviews()
		const thread = await store.get(projectId, threadId)
		if (thread) return dbThreadView(projectId, thread)
		const archived = await archivedThread(projectId, threadId)
		if (!archived) throw threadNotFound(threadId)
		return archivedThreadView(archived.thread, archived.deletions, archived.held)
	}

	function transitionRefused(thread: ReviewThreadRecord, target: string | undefined): ReviewError {
		if (!ACTIVE_REVIEW_STATES.includes(thread.state)) return new ReviewError('review.invalid_transition', `The thread is already ${thread.state}; a finalized thread does not change (27 §2).`)
		if (target === 'ready') return new ReviewError('review.invalid_transition', `The thread is ${thread.state}; only an open thread can be marked ready.`)
		if (target === 'blocking') return new ReviewError('review.invalid_transition', `The thread is already ${thread.blocking ? 'blocking' : 'advisory'}.`)
		return new ReviewError('review.invalid_transition', `The thread is ${thread.state}, so it cannot become ${target ?? 'that'}.`)
	}

	/** 狀態或阻擋性改變時的版本：有寫 `at` 就照它；錨定在開啟中的變更集上時是那個變更集；其他不記。 */
	async function optionalSeen(projectId: string, thread: ReviewThreadRecord, rawAt: unknown): Promise<ReviewSeen | null> {
		const at = normalizeAt(rawAt)
		if (at) return seenOf(await versionAt(projectId, at), thread.anchorKind, thread.anchorId, thread.anchorRow)
		if (thread.anchorKind === 'change_set') {
			const record = await (await options.changeSets()).get(projectId, thread.anchorId)
			if (record?.state === 'open') return seenOf(await changeSetVersion(projectId, thread.anchorId), thread.anchorKind, thread.anchorId, thread.anchorRow)
		}
		return null
	}

	/**
	 * 記錄有種類的 Decision 的綁定（11 §7.4）。豁免要那個版本真的有這個矛盾：現在的結果裡已經有就馬上記，不等別的主張；沒有而錨點的節點還有主張沒算完時等一段時間，才能說「沒有
	 * 這個矛盾」（D499）；請求本身不成立時不等。還是不知道時不記，說清楚為什麼。
	 */
	async function bindChecked(projectId: string, threadId: string, at: ReviewAt, { index, commit }: Version, anchor: DecisionAnchor, request: DecisionRequest): Promise<Readonly<{ found: ReturnType<typeof bindDecision>; waited: boolean }>> {
		const bind = async (gate: ClaimGate) => bindDecision(waiverEvaluator(index, policy), knownContradictionsIn(await validateWith(index, onlyClaims(gate, claimsAbout(indexWorld(index), anchor.node)))), anchor, request)
		if (request.kind === 'accept_as_evidence') return { found: bindDecision(waiverEvaluator(index, policy), [], anchor, request), waited: false }
		const now = claimGate('now')
		const found = await bind(now)
		if (found.ok || !found.mayAppear || now.open.length === 0) return { found, waited: false }
		const owner = `${sourceOwner(projectId, at, commit)}waiver:${threadId}`
		const checked = await whenChecked(owner, bind, options.checksWaitMs)
		if (checked.state !== 'complete' && !await isCurrent(options.changeSets, projectId, at, commit)) releaseClaims(owner)
		// 等的時候變更集關閉了：和關閉之後才送來的一樣拒絕。
		if ('changeSetId' in at && (checked.state !== 'complete' || checked.waited)) await commentableChangeSet(projectId, at.changeSetId)
		if (checked.state === 'complete') return { found: checked.value, waited: checked.waited }
		if (checked.state === 'pending') throw new ReviewError('review.checks_pending', `${checked.remaining} claim(s) on this node are still being checked, so whether it has the contradiction to waive is not known yet (D499). Nothing was recorded; resolve the thread again in a moment.`, { checksPending: { remaining: checked.remaining } })
		throw new ReviewError('review.checks_unavailable', `${checked.claims.length} claim(s) on this node have no result, because the check worker stopped while checking them (D499), so whether it has the contradiction to waive is not known. Nothing was recorded; resolving again tries them once more, and if they keep failing, simplify or remove them in a change set.`)
	}

	async function transition(idOrSlug: string, threadId: string, input: TransitionInput, actor: ProjectActor, target: 'ready' | 'resolved' | 'dismissed'): Promise<ReviewMessageOutcome> {
		const { projectId, who } = await begin(idOrSlug, actor, target === 'ready' ? 'content.comment' : 'thread.finalize')
		requireTokenCanAct(who)
		const body = normalizeBody(input.body, false)
		const mentions = normalizeMentions(input.mentions)
		// Decision 只在 resolve 時記錄（D76）。
		if (input.decision !== undefined && input.decision !== null && target !== 'resolved') throw invalid('A Decision is recorded when a thread is resolved (D76); leave out decision.')
		const decision = normalizeDecision(input.decision)
		const decisionBody = decision?.body
		const thread = await requireThread(projectId, threadId)
		// 有種類的 Decision（W-03h2，11 §7.4）：綁定節點的 digest，所以只記在錨定節點或例子列的留言串上。
		if (decision?.request && (thread.kind === IMPACT_THREAD_KIND || thread.anchorKind !== 'node'))
			throw invalid(`A ${decision.request.kind} Decision is recorded on a thread anchored on a semantic node or on a row of an examples table: it binds the digest of that node (11 §7.4).`)
		if (target !== 'ready') {
			refuseAgent(who, target === 'resolved' ? 'resolve' : 'dismiss')
			if (!ACTIVE_REVIEW_STATES.includes(thread.state)) throw transitionRefused(thread, target)
			// 影響確認串（27 §3.1）：不能 dismiss（D151）；確認有自己的規則（發起人自己 resolve 不適用，D148）。
			if (thread.kind === IMPACT_THREAD_KIND) {
				if (target === 'dismissed') throw new ReviewError('review.invalid_transition', 'An impact confirmation thread cannot be dismissed: someone who may finalize its category confirms it, and the result is decided from what this change set changes (27 §3.1, D151).')
				return resolveImpact(projectId, who, thread, input, { body, mentions, decision: decisionBody })
			}
			// 人開的留言串，發起人本人可以 resolve（D125）；dismiss、記錄 Decision 和 Agent 開的留言串不適用。
			const ownResolve = target === 'resolved' && !thread.openedByAgent && thread.openedBy === who.accountId && decisionBody === undefined
			if (!ownResolve) await requireFinalize(projectId, thread, who, decisionBody !== undefined ? 'record a Decision on' : target === 'resolved' ? 'resolve' : 'dismiss')
		}
		else if (thread.state !== 'open') throw transitionRefused(thread, 'ready')
		const at = decision?.request ? normalizeAt(input.at) : undefined
		const version = at ? await versionAt(projectId, at) : undefined
		const seen = version ? seenOf(version, thread.anchorKind, thread.anchorId, thread.anchorRow) : await optionalSeen(projectId, thread, input.at)
		// Decision 綁定記錄當下錨點的 digest（D265）：錨點不是變更集時要寫看的版本。
		if (decisionBody !== undefined && seen === null && thread.anchorKind !== 'change_set')
			throw invalid('at is required with a decision: the Decision records the version you decided on and the anchor\'s digest in it (D265).')
		let binding: DecisionBinding | undefined
		if (decision?.request) {
			// 綁定在 `at` 的版本上算：那個版本的已知矛盾和它牽涉的節點（D329）。
			const node = version ? anchorNode(version.index, 'node', thread.anchorId) : undefined
			if (!at || !version || !node || seen?.anchor !== 'present') throw invalid(`The anchor of this thread is ${seen?.anchor === 'deleted' ? 'deleted' : 'not'} in the version given by at, so a ${decision.request.kind} Decision cannot bind its digest (11 §7.4).`)
			const bound = await bindChecked(projectId, threadId, at, version, { node: thread.anchorId, ...(thread.anchorRow === null ? {} : { row: thread.anchorRow }), kind: node.kind }, decision.request)
			// 等了一段時間：期間權限、專案狀態可能變了，留言串的狀態寫入時會再比。
			if (bound.waited) await requireFinalize(projectId, thread, (await begin(idOrSlug, actor, 'thread.finalize')).who, 'record a Decision on')
			if (!bound.found.ok) throw invalid(bound.found.message)
			binding = bound.found.binding
		}
		return appendTo(projectId, thread, { kind: 'state', body, author: authorOf(who), seen, state: target, mentions }, {
			from: target === 'ready' ? ['open'] : ACTIVE_REVIEW_STATES,
			state: target,
			...(target === 'ready' ? {} : { closedBy: who.accountId }),
		}, decisionBody === undefined ? undefined : { body: decisionBody, author: authorOf(who), seen, ...(binding ? { binding } : {}) })
	}

	// ---- 影響確認串（P1-14；27 §3.1、22 §3） ----

	/** 影響確認串（資料庫或歸檔裡的）。 */
	type ImpactThreadItem = ImpactThreadEntry & Readonly<{ state: ReviewThreadState }>

	/** 這個變更集的影響確認串：資料庫裡的加上已經歸檔的（27 §4 第 8 點），依 ID（建立的順序）排列。 */
	async function impactThreadsOf(projectId: string, changeSetId: string): Promise<readonly ImpactThreadItem[]> {
		const fromDatabase = (await (await options.reviews()).impactThreads(projectId, changeSetId)).flatMap(thread => thread.impact ? [{ id: thread.id, state: thread.state, closedBy: thread.closedBy, impact: thread.impact }] : [])
		const inDatabase = new Set(fromDatabase.map(thread => thread.id))
		const snapshot = await archiveSnapshot(projectId)
		const archived = [...(snapshot?.threads.values() ?? [])]
			.filter(thread => thread.kind === IMPACT_THREAD_KIND && thread.changeSetId === changeSetId && thread.impact !== undefined && !inDatabase.has(thread.id))
			.map(thread => ({ id: thread.id, state: thread.state, closedBy: thread.closedBy, impact: thread.impact! }))
		return [...fromDatabase, ...archived].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
	}

	/** 讀一個影響確認串時，標出清單上被之後的影響確認串取代的「節點 × 上游」（D152）。其他留言串原樣回傳。 */
	async function withSuperseded(projectId: string, view: ReviewThreadView): Promise<ReviewThreadView> {
		if (!view.impact || view.changeSetId === null) return view
		const threads = await impactThreadsOf(projectId, view.changeSetId)
		const self = threads.find(thread => thread.id === view.id)
		return self ? Object.freeze({ ...view, impact: { ...view.impact, superseded: supersededImpactNodes(threads, self) } }) : view
	}

	/** 變更集現在的 Impact（P1-14）：比較的兩份索引和整個 Impact（合併變更集只看重新撰寫的資源，22 §3）。 */
	type ImpactNow = Readonly<{ record: ChangeSetRecord; comparison: ChangeSetComparison; impact: FullImpact }>

	async function impactNow(projectId: string, record: ChangeSetRecord): Promise<ImpactNow> {
		const service = options.changeSetService()
		const comparison = await service.compareIndexesHeld(projectId, record.id, config)
		const reviewed = await service.reviewedPaths(projectId, record)
		return { record, comparison, impact: fullImpact(comparison, reviewed === undefined ? undefined : new Set(reviewed)) }
	}

	/** 確認之後這個變更集自己修改過的節點（D152、D275；讀不到確認時的 commit 時 `readable` 是 false）。 */
	type ModifiedSince = Readonly<{ readable: boolean; nodes: readonly NodeChange[] }>

	function modifiedSinceReader(projectId: string, changeSetId: string): (confirmation: ImpactConfirmation) => Promise<ModifiedSince> {
		const memo = new Map<string, Promise<ModifiedSince>>()
		return (confirmation) => {
			const key = `${confirmation.base}:${confirmation.head}`
			let found = memo.get(key)
			if (!found) {
				found = options.changeSetService().compareIndexesHeld(projectId, changeSetId, config, { since: { base: confirmation.base, head: confirmation.head } })
					.then(comparison => ({ readable: true, nodes: comparisonDiff(comparison).nodes.filter(node => node.affectsReferrers) }))
					.catch((error: unknown) => {
						// 確認時的 commit 讀不到（例如同步之後舊的 commit 被 Git 清掉）：分不出上游有沒有又被修改，merge 前當成已經被修改（fail closed）。
						log.warn(`specdesk: reading change set ${changeSetId} at the impact confirmation ${key} failed; treating its upstream as changed since: ${error instanceof Error ? error.message : String(error)}`)
						return { readable: false, nodes: [] }
					})
				memo.set(key, found)
			}
			return found
		}
	}

	/** 確認不再涵蓋一對「節點 × 上游」的原因。 */
	type StaleReason
		/** 確認之後這個上游又被修改（D152、D302）。 */
		= | 'modified'
		/** 讀不到確認時的 commit（fail closed）。 */
		| 'unreadable'
		/** 留言串已經 resolve，卻沒有確認的紀錄（例如被改過的歸檔檔案；fail closed）。 */
		| 'unconfirmed'
		/** 確認之後改了目標分支（比照核准，D182）。 */
		| 'retargeted'
		/** 確認的人後來成了涵蓋的上游所屬分類的作者（D23、D178、D303）。 */
		| 'author'

	/** 一對「節點 × 上游」的確認狀態。 */
	type PairCoverage = Readonly<{ upstream: string; status: ImpactResourceStatus; reason?: StaleReason; thread: ImpactThreadItem | undefined }>

	type Coverage = Readonly<{
		node: AffectedNode
		/** 節點的狀態：有一對 `stale` 就是 `stale`，否則有一對 `unlisted` 就是 `unlisted`，否則有一對 `pending` 就是 `pending`。 */
		status: ImpactResourceStatus
		pairs: readonly PairCoverage[]
	}>

	/** D23、D303：Workspace 設定成「核准人必須不是作者」時，每個人在這個變更集寫過的分類（D178）；允許時是 undefined。 */
	type SelfRule = ReadonlyMap<string, ReadonlySet<string>> | undefined

	async function selfRuleOf(projectId: string, record: ChangeSetRecord): Promise<SelfRule> {
		let selfApproval: 'allow' | 'deny'
		try {
			selfApproval = approvalRulesFromWorkspace(await options.workspaceSettings().rulesAt(projectId, record.targetBranch))?.selfApproval ?? 'allow'
		}
		catch (error) {
			if (!(error instanceof ApprovalRulesError)) throw error
			throw new ReviewError('review.version_unavailable', `Whether the person who changed the upstream may confirm cannot be read right now (${error.message}); try again (D23).`)
		}
		if (selfApproval === 'allow') return undefined
		const authored = new Map<string, Set<string>>()
		for (const author of await (await options.changeSets()).authors(record.id)) authored.set(author.accountId, new Set([...(authored.get(author.accountId) ?? []), author.category]))
		return authored
	}

	/**
	 * 一串確認涵蓋的上游所屬的分類（D23、D303）：清單上的原因（`upstream`），加上 D152 記下的被修改的上游（`reopened.modified`）。Asset 的上游
	 * 看 Asset 的寫入。
	 */
	function coveredCategories(data: ImpactThreadData): readonly string[] {
		const scope = (category: string | null, kind: string) => category ?? (kind === ASSET_RESOURCE_KIND ? ASSET_WRITE_SCOPE : null)
		return [...new Set([...data.upstream.map(item => scope(item.category, item.kind)), ...(data.reopened?.modified ?? []).map(item => scope(item.category, item.kind))].filter((item): item is string => item !== null))]
	}

	/** 這個人是不是涵蓋的上游所屬分類的作者（D23、D178；不知道分類的寫入 `*` 算作每個分類的作者）。 */
	function authorOfCovered(rule: SelfRule, accountId: string | null, data: ImpactThreadData): boolean {
		if (!rule || accountId === null) return false
		const authored = rule.get(accountId)
		if (!authored) return false
		return authored.has(UNKNOWN_CATEGORY) || coveredCategories(data).some(category => authored.has(category))
	}

	/**
	 * 每個受影響節點的確認狀態，以「節點 × 上游」為單位（27 §3.1、D302）：每一對看最新列了它的影響確認串。那串還開著是 `pending`；已經確認、
	 * 確認之後這個上游沒有再被修改、目標沒有改、確認的人不是涵蓋的上游的作者（D303）是 `confirmed`，否則是 `stale`。沒有任何一串列過這一對是
	 * `unlisted`：確認只涵蓋清單上列給確認的人看的原因（D151），之後才出現的原因不算。
	 */
	async function coverageOf(now: ImpactNow, threads: readonly ImpactThreadItem[], modifiedSince: (confirmation: ImpactConfirmation) => Promise<ModifiedSince>, self: SelfRule): Promise<readonly Coverage[]> {
		const result: Coverage[] = []
		const pairOf = async (node: AffectedNode, upstream: string): Promise<PairCoverage> => {
			const thread = latestImpactThreadFor(threads, node.id, upstream)
			if (!thread || thread.state === 'dismissed') return { upstream, status: 'unlisted', thread }
			if (ACTIVE_REVIEW_STATES.includes(thread.state)) return { upstream, status: 'pending', thread }
			const confirmation = thread.impact.confirmation
			if (!confirmation) return { upstream, status: 'stale', reason: 'unconfirmed', thread }
			if (confirmation.targetGeneration !== now.record.targetGeneration) return { upstream, status: 'stale', reason: 'retargeted', thread }
			const since = await modifiedSince(confirmation)
			if (!since.readable) return { upstream, status: 'stale', reason: 'unreadable', thread }
			if (since.nodes.some(changed => changed.id === upstream)) return { upstream, status: 'stale', reason: 'modified', thread }
			if (authorOfCovered(self, thread.closedBy, thread.impact)) return { upstream, status: 'stale', reason: 'author', thread }
			return { upstream, status: 'confirmed', thread }
		}
		for (const node of now.impact.affected) {
			const pairs: PairCoverage[] = []
			for (const upstream of [...new Set(node.via.map(via => via.changed))].sort()) pairs.push(await pairOf(node, upstream))
			const status: ImpactResourceStatus = pairs.some(pair => pair.status === 'stale') ? 'stale' : pairs.some(pair => pair.status === 'unlisted') ? 'unlisted' : pairs.some(pair => pair.status === 'pending') ? 'pending' : 'confirmed'
			result.push({ node, status, pairs })
		}
		return result
	}

	/** 還要確認的「節點 × 上游」（`unlisted`、`stale`）：開影響確認串時列進清單的就是這些（`via` 只留這些上游）。 */
	function uncoveredOf(item: Coverage, accept: (pair: PairCoverage) => boolean = pair => pair.status === 'unlisted' || pair.status === 'stale'): AffectedNode | undefined {
		const upstream = new Set(item.pairs.filter(accept).map(pair => pair.upstream))
		if (upstream.size === 0) return undefined
		return { ...item.node, via: item.node.via.filter(via => upstream.has(via.changed)) }
	}

	/** 清單上的一個節點（`via` 去掉重複；太多的由 {@link splitImpactListing} 拆到好幾串）。 */
	function listedOf(node: AffectedNode): ImpactListedNode {
		const via = new Map<string, ImpactListedNode['via'][number]>()
		for (const item of node.via) via.set(`${item.changed}\u0000${item.relation}\u0000${item.direction}`, { changed: item.changed, relation: item.relation, direction: item.direction })
		return { id: node.id, kind: node.kind, file: node.file, deleted: node.deleted, ...(node.holder === undefined ? {} : { holder: node.holder }), via: [...via.values()] }
	}

	/** 上游節點的種類和分類（head 沒有時看 base）。 */
	function upstreamFor(now: ImpactNow, ids: readonly string[]): readonly ImpactUpstream[] {
		return ids.map((id) => {
			for (const index of [now.comparison.head.index, now.comparison.base.index]) {
				const found = index.resolve(id)[0]
				if (!found) continue
				return { id, kind: found.kind, category: policy.categoryOf(found.kind) }
			}
			return { id, kind: 'unknown', category: null }
		})
	}

	/** 開好的變更集（開影響確認串、確認時要是開啟中的）。 */
	async function openChangeSet(projectId: string, changeSetId: string): Promise<ChangeSetRecord> {
		const record = isUuidV7(changeSetId) ? await (await options.changeSets()).get(projectId, changeSetId) : undefined
		if (!record || record.state !== 'open')
			throw new ReviewError('review.version_not_found', `No open change set ${JSON.stringify(changeSetId)} in this project; impact confirmation threads are opened and confirmed on an open change set (27 §3.1).`)
		return record
	}

	/** 這個專案的歸檔 commit 上限（D291）；讀不到設定時用最小值，拆得比較細也不會放不進去。 */
	async function maxCommitBytesOf(projectId: string): Promise<number> {
		try {
			const read = await options.workspaceSettings().projectSettings(projectId)
			if (read.state === 'valid') return reviewArchiveSettingsOf(read.settings).maxCommitBytes
		}
		catch (error) {
			log.warn(`specdesk: reading the review archive settings of project ${projectId} failed; sizing impact confirmation threads for the smallest archive commit: ${error instanceof Error ? error.message : String(error)}`)
		}
		return REVIEW_ARCHIVE_SETTING_LIMITS.maxCommitBytes.min
	}

	/**
	 * 開影響確認串（呼叫端持有變更集的鎖）：照歸檔的大小上限拆成需要的幾串，一次全部開好（{@link splitImpactListing}）。每一串自動 mention
	 * 點亮這個分類定案權限的職責（27 §3.1），加上系統要通知的成員（`notify`），都不算進使用者加的 `mentions` 的上限。
	 */
	async function openImpactThreads(projectId: string, now: ImpactNow, input: Readonly<{ category: string; listed: readonly AffectedNode[]; who: Who; body: string; mentions: readonly MentionTarget[]; notify?: readonly string[]; reopened?: ImpactThreadData['reopened'] }>) {
		const roles = await (await options.projects()).rolesWithPermission(projectId, `${input.category}.finalize`)
		const system: MentionTarget[] = [...roles.map(id => ({ kind: 'role' as const, id })), ...(input.notify ?? []).map(id => ({ kind: 'account' as const, id }))]
		const build = (listed: readonly ImpactListedNode[]): ImpactThreadData => ({ category: input.category, affected: listed, upstream: upstreamFor(now, [...new Set(listed.flatMap(node => node.via.map(via => via.changed)))]), ...(input.reopened ? { reopened: input.reopened } : {}) })
		const chunks = splitImpactListing(input.listed.map(listedOf), impactThreadBudget(await maxCommitBytesOf(projectId)), build)
		const changeSet = now.comparison.changeSet
		const opened = []
		for (const chunk of chunks) {
			const thread = await (await options.reviews()).open({
				projectId,
				anchorKind: 'change_set',
				anchorId: changeSet.id,
				anchorNodeKind: CHANGE_SET_ANCHOR_NODE_KIND,
				// 一律是阻擋性（D148）。
				blocking: true,
				changeSetId: changeSet.id,
				openedBranch: null,
				opener: authorOf(input.who),
				body: chunks.length > 1 ? `${input.body}\n\n（清單太長，拆成 ${chunks.length} 串，這是第 ${opened.length + 1} 串。）` : input.body,
				seen: { changeSetId: changeSet.id, branch: null, commit: now.comparison.head.commit, writeSequence: changeSet.writeSequence, anchor: null, digest: null },
				mentions: input.mentions,
				systemMentions: system,
				impact: build(chunk),
			})
			if (!thread) throw notFound()
			opened.push(thread)
		}
		return opened
	}

	function normalizeCategory(raw: unknown): string {
		if (typeof raw !== 'string' || !(CONTENT_CATEGORIES as readonly string[]).includes(raw)) throw invalid(`category is the affected content category: one of ${CONTENT_CATEGORIES.join(', ')} (D130).`)
		return raw
	}

	/**
	 * resolve 一串影響確認串（D151）：結果由系統依這個變更集改過什麼判斷，和確認的時間點一起記下。確認只涵蓋清單上列的原因（`causes` 就是
	 * 清單的 `via`，D151、D302）。Workspace 設定成「核准人必須不是作者」時（D23），涵蓋的上游（清單上的原因和 D152 記下的被修改的上游）所屬
	 * 分類的作者不能確認（D178）。
	 */
	async function resolveImpact(projectId: string, who: Who, thread: ReviewThreadRecord, input: TransitionInput, message: Readonly<{ body: string; mentions: readonly MentionTarget[]; decision: string | undefined }>): Promise<ReviewMessageOutcome> {
		const data = thread.impact!
		await requireFinalize(projectId, thread, who, message.decision !== undefined ? 'record a Decision on' : 'confirm')
		const raw = input.writeSequence
		if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) throw invalid('writeSequence is the write sequence of the change set when you read the list (27 §3.1: the person who confirms reads the list, then submits).')
		const changeSetId = thread.changeSetId!
		return options.changeSetService().withChangeSetLock(projectId, changeSetId, async () => {
			const record = isUuidV7(changeSetId) ? await (await options.changeSets()).get(projectId, changeSetId) : undefined
			if (!record || record.state !== 'open') throw new ReviewError('review.invalid_transition', `The change set of this impact confirmation thread is ${record?.state ?? 'gone'}, so it can no longer be confirmed.`)
			if (record.writeSequence !== raw) throw new ReviewError('review.impact_stale', `The change set is at write ${record.writeSequence}, not ${raw}: it was written to after you read the list. Read it again, then confirm (27 §3.1).`)
			if (authorOfCovered(await selfRuleOf(projectId, record), who.accountId, data))
				throw new ReviewError('review.impact_self_confirm', 'This project requires approvers who are not authors (D23), and you wrote in the category of an upstream this confirmation covers in this change set, so someone else who may finalize the category confirms it (27 §3.1, D178).')
			const now = await impactNow(projectId, record)
			// D151：這個變更集裡改過的（D149，照核准規則）記為已調整，其餘記為沒有影響。
			const confirmation: ImpactConfirmation = {
				base: now.comparison.base.commit,
				head: now.comparison.head.commit,
				writeSequence: record.writeSequence,
				targetGeneration: record.targetGeneration,
				adjusted: data.affected.filter(node => now.impact.changed.has(node.id)).map(node => node.id),
				unaffected: data.affected.filter(node => !now.impact.changed.has(node.id)).map(node => node.id),
				causes: data.affected.map(node => ({ node: node.id, upstream: [...new Set(node.via.map(via => via.changed))] })),
			}
			const seen: ReviewSeen = { changeSetId, branch: null, commit: now.comparison.head.commit, writeSequence: record.writeSequence, anchor: null, digest: null }
			return appendTo(projectId, thread, { kind: 'state', body: message.body, author: authorOf(who), seen, state: 'resolved', mentions: message.mentions }, {
				from: ACTIVE_REVIEW_STATES,
				state: 'resolved',
				closedBy: who.accountId,
				impact: { ...data, confirmation },
			}, message.decision === undefined ? undefined : { body: message.decision, author: authorOf(who), seen })
		})
	}

	/**
	 * 寫入之後的快速判斷（{@link ReviewService.reconcileImpact}）：這次寫入改到的節點（`previousHead` 到現在的 head，不算只改 notes、順序和
	 * `derivedFrom` 的）和影響確認串沒有任何關係時，不必重新算整個 Impact。有關係的是：任何一串列過的上游原因或節點本身；引用它的一方
	 * 列在某一串裡（D302：會讓列過的節點多一個原因）；它用兩個方向都算的關係（`governedBy`）指向列在某一串裡的節點。merge 前的檢查照樣
	 * 自己完整計算。讀不到的時候當成有關係。
	 */
	async function writeTouchesImpact(projectId: string, changeSetId: string, previousHead: string, threads: readonly ImpactThreadItem[]): Promise<boolean> {
		try {
			const comparison = await options.changeSetService().compareIndexesHeld(projectId, changeSetId, config, { base: previousHead })
			const changed = semanticDiff(comparison.base.index, comparison.head.index, policy).nodes.filter(node => node.affectsReferrers).map(node => node.id)
			if (changed.length === 0) return false
			// 例子列（W-03f，D357）也列持有它的 Scenario：列的值的引用存在 Scenario 上，引用它的修改從 Scenario 找得到。
			const listed = new Set(threads.flatMap(thread => thread.impact.affected.flatMap(node => node.holder === undefined ? [node.id] : [node.id, node.holder])))
			const causes = new Set(threads.flatMap(thread => [...thread.impact.affected.flatMap(node => node.via.map(via => via.changed)), ...thread.impact.upstream.map(item => item.id), ...(thread.impact.reopened?.modified ?? []).map(item => item.id)]))
			const indexes = [comparison.base.index, comparison.head.index]
			return changed.some(id => causes.has(id) || listed.has(id)
				|| indexes.some(index => index.referencesTo(id).some(reference => listed.has(reference.source.id)))
				|| indexes.some(index => index.referencesFrom(id).some(reference => policy.bidirectionalRelations.includes(reference.relation) && listed.has(reference.target))))
		}
		catch (error) {
			log.warn(`specdesk: comparing change set ${changeSetId} with ${previousHead} failed; checking its impact confirmations in full: ${error instanceof Error ? error.message : String(error)}`)
			return true
		}
	}

	return Object.freeze({
		async list(idOrSlug: string, actor: ProjectActor, query: ReviewListQuery = {}) {
			const { projectId } = await begin(idOrSlug, actor, 'content.read')
			const states = query.states?.map((state) => {
				if (!isReviewThreadState(state)) throw invalid(`states lists open, ready, resolved or dismissed, not ${JSON.stringify(state)}.`)
				return state
			})
			const anchor = query.anchor === undefined ? undefined : normalizeAnchor(query.anchor)
			const limit = Math.min(Math.max(query.limit ?? DEFAULT_REVIEW_LIST_LIMIT, 1), MAX_REVIEW_LIST_LIMIT)
			if (query.cursor !== undefined && !isUuidV7(query.cursor)) throw invalid('cursor is the nextCursor of the previous page.')
			const store = await options.reviews()
			const fromDatabase = await store.list(projectId, {
				...(states ? { states } : {}),
				...(query.changeSetId !== undefined ? { changeSetId: query.changeSetId } : {}),
				...(anchor ? { anchor } : {}),
				...(query.blocking !== undefined ? { blocking: query.blocking } : {}),
				...(query.archiveHeld !== undefined ? { archiveHeld: query.archiveHeld } : {}),
				...(query.cursor !== undefined ? { after: query.cursor } : {}),
				limit: limit + 1,
			})
			// 還沒寫進 Git 的刪除標記（數量很少：下一次歸檔就寫進 Git）。
			const pending = await store.tombstones(projectId)
			const pendingOf = (id: string) => pending.filter(tombstone => tombstone.threadId === id)
			// 已經歸檔的（27 §4 第 8 點）：同樣的條件，依 ID 排序合併；同一個 ID 以資料庫為準（歸檔剛落地、資料庫還沒刪的那一下）。
			const snapshot = await archiveSnapshot(projectId)
			const inDatabase = new Set(fromDatabase.map(thread => thread.id))
			const archived = [...(snapshot?.threads.values() ?? [])].filter(thread => !inDatabase.has(thread.id)
				&& (query.cursor === undefined || thread.id > query.cursor)
				&& (states === undefined || states.includes(thread.state))
				&& (query.changeSetId === undefined || thread.changeSetId === query.changeSetId)
				&& (anchor === undefined || (thread.anchorKind === anchor.kind && thread.anchorId === anchor.id && (anchor.row === undefined || thread.anchorRow === anchor.row)))
				&& (query.blocking === undefined || thread.blocking === query.blocking)
				// 已經歸檔的留言串本身不會退回；它還沒寫進 Git 的刪除標記可能有（D290）。
				&& (query.archiveHeld === undefined || (tombstonesHeld(pendingOf(thread.id)).length > 0) === query.archiveHeld))
			const merged: { id: string; db?: ReviewThreadRecord; archived?: ArchivedThread }[] = [...fromDatabase.map(thread => ({ id: thread.id, db: thread })), ...archived.map(thread => ({ id: thread.id, archived: thread }))]
				.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
				.slice(0, limit + 1)
			const shown = merged.slice(0, limit)
			const decisions = await store.decisions(projectId, shown.flatMap(item => item.db ? [item.id] : []))
			const threads = shown.map(item => item.db
				? reviewThreadView(item.db, { decision: decisions.get(item.id) ?? null, waitMs: waitOf(projectId), deletions: deletionsOf([], pendingOf(item.id)), held: tombstonesHeld(pendingOf(item.id)) })
				: archivedThreadView(item.archived!, deletionsOf(snapshot?.tombstones.get(item.id) ?? [], pendingOf(item.id)), tombstonesHeld(pendingOf(item.id))))
			return { threads, ...(merged.length > limit ? { nextCursor: shown.at(-1)!.id } : {}) }
		},

		async mergeWaivers(projectId: string, changeSetId: string | null, anchorIds: readonly string[], contains: (mergedCommit: string) => Promise<boolean>) {
			const threads = (await this.anchoredThreads(projectId, anchorIds)).filter(thread => thread.decision?.kind === 'waive')
			if (threads.length === 0) return []
			const store = await options.changeSets()
			// 別的變更集算不算：已經 merge，而且這次 merge 的結果包含那次 merge 的 commit（D394、D482 (4)）。紀錄上沒有 commit 的不算。
			const counts = new Map<string, boolean>()
			const bindings: DecisionBinding[] = []
			for (const thread of threads) {
				const owner = thread.changeSetId
				if (owner !== null && owner !== changeSetId) {
					if (!counts.has(owner)) {
						const record = await store.get(projectId, owner)
						counts.set(owner, record?.state === 'merged' && record.mergedCommit !== null && await contains(record.mergedCommit))
					}
					if (!counts.get(owner)) continue
				}
				bindings.push({ kind: 'waive', binds: thread.decision!.binds ?? [], ...(thread.decision!.finding ? { finding: thread.decision!.finding } : {}) })
			}
			return bindings
		},

		async anchoredThreads(projectId: string, anchorIds: readonly string[]) {
			if (anchorIds.length === 0) return []
			await loadWait(projectId)
			const store = await options.reviews()
			const fromDatabase = await store.anchoredOn(projectId, anchorIds)
			const pending = await store.tombstones(projectId)
			const pendingOf = (id: string) => pending.filter(tombstone => tombstone.threadId === id)
			const decisions = await store.decisions(projectId, fromDatabase.map(thread => thread.id))
			const snapshot = await archiveSnapshot(projectId)
			const inDatabase = new Set(fromDatabase.map(thread => thread.id))
			const wanted = new Set(anchorIds)
			const archived = [...(snapshot?.threads.values() ?? [])].filter(thread => !inDatabase.has(thread.id) && (thread.anchorKind === 'node' || thread.anchorKind === 'resource') && wanted.has(thread.anchorId))
			return [
				...fromDatabase.map(thread => reviewThreadView(thread, { decision: decisions.get(thread.id) ?? null, waitMs: waitOf(projectId), deletions: deletionsOf([], pendingOf(thread.id)), held: tombstonesHeld(pendingOf(thread.id)) })),
				...archived.map(thread => archivedThreadView(thread, deletionsOf(snapshot?.tombstones.get(thread.id) ?? [], pendingOf(thread.id)), tombstonesHeld(pendingOf(thread.id)))),
			].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
		},

		async get(idOrSlug: string, threadId: string, actor: ProjectActor, page: ReviewMessagePage = {}) {
			const { projectId } = await begin(idOrSlug, actor, 'content.read')
			const limit = Math.min(Math.max(page.limit ?? DEFAULT_REVIEW_LIST_LIMIT, 1), MAX_REVIEW_LIST_LIMIT)
			if (page.cursor !== undefined && !/^(?:0|[1-9]\d{0,8})$/u.test(page.cursor)) throw invalid('cursor is the nextCursor of the previous page.')
			const after = page.cursor !== undefined ? Number(page.cursor) : -1
			const store = await options.reviews()
			const thread = isUuidV7(threadId) ? await store.get(projectId, threadId) : undefined
			if (thread) {
				const found = await store.messages(projectId, thread.id, { ...(page.cursor !== undefined ? { after } : {}), limit: limit + 1 })
				const shown = found.slice(0, limit)
				// 等待時間過了、還沒歸檔的留言串也可能有刪除標記（還沒寫進 Git）。
				const deletions = deletionsOf([], await store.tombstones(projectId, thread.id))
				const mentions = await store.mentionsOf(projectId, shown.map(message => ({ threadId: thread.id, position: message.position })))
				return { thread: await withSuperseded(projectId, await dbThreadView(projectId, thread)), messages: shown.map(message => reviewMessageView(message, deletions.get(message.position), mentions.get(mentionKey(thread.id, message.position)))), ...(found.length > limit ? { nextCursor: String(shown.at(-1)!.position) } : {}) }
			}
			// 已經歸檔的：從歸檔分支讀（27 §4 第 8 點）。
			const archived = isUuidV7(threadId) ? await archivedThread(projectId, threadId) : undefined
			if (!archived) throw threadNotFound(threadId)
			const found = (await options.archive!.messages(projectId, archived.snapshot, threadId)).filter(message => message.position > after).slice(0, limit + 1)
			const shown = found.slice(0, limit)
			return {
				thread: await withSuperseded(projectId, archivedThreadView(archived.thread, archived.deletions, archived.held)),
				messages: shown.map(message => archivedMessageView(message, archived.deletions.get(message.position))),
				...(found.length > limit ? { nextCursor: String(shown.at(-1)!.position) } : {}),
			}
		},

		async editMessage(idOrSlug: string, threadId: string, position: number, input: EditInput, actor: ProjectActor) {
			const { projectId, who } = await begin(idOrSlug, actor, 'content.comment')
			requireTokenCanAct(who)
			const body = normalizeBody(input.body, false)
			const thread = await requireEditableThread(projectId, threadId, 'the message')
			const changed = await (await options.reviews()).mutateMessage(projectId, thread.id, requirePosition(position), (current, message, now, state) => {
				assertProjectAllows(state, 'content.comment')
				if (editWindowClosed(current, now)) throw notEditable(current, 'the message')
				requireMessageAuthor(who, message.author)
				if (message.withdrawnAt !== null) throw new ReviewError('review.not_editable', 'The message was withdrawn, so it cannot be edited.')
				// 標記刪除時內容已經清掉（D297）：沒有東西可以改，也不能在刪除標記底下寫回新的內容。
				if (message.redactedAt !== null) throw new ReviewError('review.not_editable', 'The message was marked deleted and its content removed (D297), so it cannot be edited. Write a new message instead.')
				if (message.kind === 'comment' && body === '') throw invalid('body is the message text; it cannot be empty.')
				return { body }
			})
			if (!changed) throw messageNotFound(threadId, position)
			await cleanupClone(projectId)
			// 修改不改 mention，也不再通知（P1-12）。
			const mentions = await (await options.reviews()).mentionsOf(projectId, [{ threadId: thread.id, position: changed.message.position }])
			return { thread: await dbThreadView(projectId, changed.thread), message: reviewMessageView(changed.message, undefined, mentions.get(mentionKey(thread.id, changed.message.position))) }
		},

		async removeMessage(idOrSlug: string, threadId: string, position: number, actor: ProjectActor) {
			const { projectId, who } = await begin(idOrSlug, actor, 'thread.mark_deleted')
			const withdrawable = await stateAllows(projectId, 'content.comment')
			requireTokenCanAct(who)
			requirePosition(position)
			const store = await options.reviews()
			const thread = isUuidV7(threadId) ? await store.get(projectId, threadId) : undefined
			// 管理者移除別人的訊息一律是標記刪除（D292）：撤回只有寫的人能做，管理者不改別人的內容。
			const ownedHere = thread ? (await store.messages(projectId, thread.id, { after: position - 1, limit: 1 })).find(item => item.position === position) : undefined
			const adminOnOthers = ownedHere !== undefined && !isMessageAuthor(who, ownedHere.author) && await isMessageAdmin(who, actor)
			if (thread && withdrawable && !adminOnOthers && !editWindowClosed(thread, now())) {
				// 歸檔前：撤回（D75），內容清掉。期限和專案狀態在交易裡（拿到鎖之後）再判斷一次。
				const changed = await store.mutateMessage(projectId, thread.id, position, (current, message, now, state) => {
					if (editWindowClosed(current, now) || !projectAllows(state, 'content.comment')) throw new RetryAsTombstone()
					requireMessageAuthor(who, message.author)
					if (message.withdrawnAt !== null) throw new ReviewError('review.not_editable', 'The message was already withdrawn.')
					return { withdraw: true }
				}).catch((error: unknown) => {
					if (error instanceof RetryAsTombstone) return 'tombstone' as const
					throw error
				})
				if (changed === undefined) throw messageNotFound(threadId, position)
				if (changed !== 'tombstone') {
					// 撤回時 mention 和它的通知在同一個交易刪掉（`mutateMessage`）。
					await cleanupClone(projectId)
					return { thread: await dbThreadView(projectId, changed.thread), message: reviewMessageView(changed.message), removal: 'withdrawn' as const }
				}
			}
			// 期限過了或已經歸檔（D75），或專案狀態不能撤回（封存、認證失效，D583）：標記刪除。
			const target = await tombstoneTarget(projectId, threadId)
			const message = target.kind === 'db'
				? (await store.messages(projectId, threadId, { after: position - 1, limit: 1 })).find(item => item.position === position)
				: (await options.archive!.messages(projectId, target.snapshot, threadId)).find(item => item.position === position)
			if (!message) throw messageNotFound(threadId, position)
			const byAdmin = !isMessageAuthor(who, message.author)
			if (byAdmin && !await isMessageAdmin(who, actor)) requireMessageAuthor(who, message.author)
			if (message.withdrawnAt !== null) throw new ReviewError('review.not_editable', 'The message was already withdrawn; there is nothing to mark deleted.')
			if (target.deletions.has(position)) throw new ReviewError('review.invalid_transition', 'The message is already marked deleted.')
			const added = await addTombstone(projectId, {
				threadId,
				targetPosition: position,
				author: authorOf(who),
				// 刪的不是自己的訊息：記進操作紀錄，誰刪的、原本是誰寫的（D292），不記內容。
				...(byAdmin ? { audit: { action: 'review.message_deleted' as const, actor: actor as AuditActor, details: { position, messageAuthor: message.author.accountId, messageVia: message.author.via } } } : {}),
			})
			if (added === undefined) throw notFound()
			if (added === 'duplicate') throw new ReviewError('review.invalid_transition', 'The message is already marked deleted.')
			if (added === 'claimed') throw beingArchived('the message')
			const deleted = deletionOf(added.tombstone)
			const view = target.kind === 'db' ? reviewMessageView(message as ReviewMessageRecord, deleted) : archivedMessageView(message as ArchivedMessage, deleted)
			return { thread: await threadViewAfterTombstone(projectId, threadId), message: view, removal: 'tombstone' as const, contentInGitHistory: added.inGitHistory }
		},

		async editDecision(idOrSlug: string, threadId: string, input: EditInput, actor: ProjectActor) {
			const { projectId, who } = await begin(idOrSlug, actor, 'thread.finalize')
			requireTokenCanAct(who)
			const body = normalizeBody(input.body, true)
			const thread = await requireEditableThread(projectId, threadId, 'the Decision')
			const decision = await (await options.reviews()).decision(projectId, thread.id)
			if (!decision) throw new ReviewError('review.invalid_transition', 'The thread has no Decision to edit.')
			await requireDecisionAuthor(projectId, who, decision.author, thread, 'edit the Decision of')
			const changed = await (await options.reviews()).mutateDecision(projectId, thread.id, (current, recorded, now, state) => {
				assertProjectAllows(state, 'thread.finalize')
				if (editWindowClosed(current, now)) throw notEditable(current, 'the Decision')
				if (recorded.redactedAt !== null) throw new ReviewError('review.not_editable', 'The Decision was marked deleted and its explanation removed (D298), so it cannot be edited.')
				return { body }
			})
			if (!changed) throw new ReviewError('review.invalid_transition', 'The thread has no Decision to edit.')
			await cleanupClone(projectId)
			return { thread: reviewThreadView(changed.thread, { decision: changed.decision, waitMs: waitOf(projectId) }) }
		},

		async removeDecision(idOrSlug: string, threadId: string, actor: ProjectActor) {
			const { projectId, who } = await begin(idOrSlug, actor, 'thread.mark_deleted')
			const withdrawable = await stateAllows(projectId, 'thread.finalize')
			requireTokenCanAct(who)
			const store = await options.reviews()
			const thread = isUuidV7(threadId) ? await store.get(projectId, threadId) : undefined
			// 管理者標記刪除別人的 Decision 一律是標記刪除（D298）：撤回只有記錄的人能做，而且要還有定案權限（D125）；記錄的人沒有定案權限了
			// 時也改成標記刪除（自己的 Decision 一律可以標記刪除，和訊息一樣）。
			const recordedHere = thread ? await store.decision(projectId, thread.id) : undefined
			const adminOnOthers = recordedHere !== undefined && recordedHere.author.accountId !== who.accountId && await isMessageAdmin(who, actor)
			// 封存或認證失效時一定是標記刪除（D583），不用算定案權限：算的時候可能要讀 clone，讀不到就刪不掉了。
			const recorderWithoutFinalize = withdrawable && thread !== undefined && recordedHere !== undefined && !who.agent && recordedHere.author.accountId === who.accountId && !await holdsFinalize(projectId, thread, who)
			if (thread && withdrawable && !adminOnOthers && !recorderWithoutFinalize && !editWindowClosed(thread, now())) {
				const decision = await store.decision(projectId, thread.id)
				if (!decision) throw new ReviewError('review.invalid_transition', 'The thread has no Decision to withdraw.')
				await requireDecisionAuthor(projectId, who, decision.author, thread, 'withdraw the Decision of')
				const changed = await store.mutateDecision(projectId, thread.id, (current, _recorded, now, state) => {
					if (editWindowClosed(current, now) || !projectAllows(state, 'thread.finalize')) throw new RetryAsTombstone()
					return { withdraw: true }
				}).catch((error: unknown) => {
					if (error instanceof RetryAsTombstone) return 'tombstone' as const
					throw error
				})
				if (changed === undefined) throw new ReviewError('review.invalid_transition', 'The thread has no Decision to withdraw.')
				if (changed !== 'tombstone') {
					await cleanupClone(projectId)
					return { thread: reviewThreadView(changed.thread, { decision: null, waitMs: waitOf(projectId) }), removal: 'withdrawn' as const }
				}
			}
			const target = await tombstoneTarget(projectId, threadId)
			const decision = target.kind === 'db' ? await store.decision(projectId, threadId) : target.thread.decision
			if (!decision) throw new ReviewError('review.invalid_transition', 'The thread has no Decision to mark deleted.')
			// 記錄的人（自己的 Decision 一律可以標記刪除，和訊息一樣），或管理者（D298：只拿掉說明，Decision 本身、綁定的 digest 和效力不變）。
			const byAdmin = decision.author.accountId !== who.accountId && await isMessageAdmin(who, actor)
			if (!byAdmin) {
				refuseAgent(who, 'mark the Decision deleted on')
				if (decision.author.accountId !== who.accountId) throw new ReviewError('review.not_author', 'Only the person who recorded a Decision, or a project or platform administrator, marks it deleted (D75, D298).')
			}
			if (target.deletions.has(DECISION_TOMBSTONE_POSITION)) throw new ReviewError('review.invalid_transition', 'The Decision is already marked deleted.')
			const added = await addTombstone(projectId, {
				threadId,
				targetPosition: DECISION_TOMBSTONE_POSITION,
				author: authorOf(who),
				...(byAdmin ? { audit: { action: 'review.decision_deleted' as const, actor: actor as AuditActor, details: { decisionAuthor: decision.author.accountId } } } : {}),
			})
			if (added === undefined) throw notFound()
			if (added === 'duplicate') throw new ReviewError('review.invalid_transition', 'The Decision is already marked deleted.')
			if (added === 'claimed') throw beingArchived('the Decision')
			return { thread: await threadViewAfterTombstone(projectId, threadId), removal: 'tombstone' as const, contentInGitHistory: added.inGitHistory }
		},

		async open(idOrSlug: string, input: OpenThreadInput, actor: ProjectActor) {
			const { projectId, who } = await begin(idOrSlug, actor, 'content.comment')
			requireTokenCanAct(who)
			const anchor = normalizeAnchor(input.anchor)
			let at = normalizeAt(input.at)
			const body = normalizeBody(input.body, true)
			const mentions = normalizeMentions(input.mentions)
			if (input.blocking !== undefined && typeof input.blocking !== 'boolean') throw invalid('blocking is true or false.')
			// 阻擋性（D126）：人開的預設是阻擋性，可以選「只是建議」；Agent 開的不是阻擋性。
			if (who.agent && input.blocking === true) throw new ReviewError('review.blocking_not_allowed', 'Threads opened by an Agent are never blocking (D126); a person decides what blocks a merge.')
			const blocking = !who.agent && input.blocking !== false
			if (anchor.kind === 'change_set') {
				if (at && !('changeSetId' in at && at.changeSetId === anchor.id)) throw invalid('A thread anchored on a change set is about that change set\'s version: leave out at, or give the same change set.')
				at = { changeSetId: anchor.id }
			}
			if (!at) throw invalid('at is the version you read: { changeSetId } for an open change set, or { branch } for a long-lived branch (27 §4, D73).')
			const chosen = at
			const write = async () => {
				const version = await versionAt(projectId, chosen)
				let anchorNodeKind = CHANGE_SET_ANCHOR_NODE_KIND
				if (anchor.kind !== 'change_set') {
					const node = anchorNode(version.index, anchor.kind, anchor.id)
					if (!node) throw anchorMissing(version.index, anchor.kind, anchor.id)
					// 例子表的列（W-03f，27 §3、D357）：先找到 Scenario，再找列。
					if (anchor.row !== undefined && !rowOf(version.index, node, anchor.row))
						throw new ReviewError('review.anchor_not_found', node.kind === 'scenario' ? `The Scenario ${anchor.id} has no row ${anchor.row} in its examples table in the version you read (27 §3, D357).` : `${anchor.id} is a ${node.kind}; only a Scenario has rows (27 §3, D357).`)
					anchorNodeKind = node.kind
				}
				return (await options.reviews()).open({
					projectId,
					anchorKind: anchor.kind,
					anchorId: anchor.id,
					...(anchor.row === undefined ? {} : { anchorRow: anchor.row }),
					anchorNodeKind,
					blocking,
					// 屬於哪個變更集（D126）：錨定的變更集，或開的時候看的變更集；在長期分支上開的不屬於任何變更集。
					changeSetId: version.changeSetId,
					openedBranch: version.branch,
					opener: authorOf(who),
					body,
					seen: seenOf(version, anchor.kind, anchor.id, anchor.row),
					mentions,
				})
			}
			// 屬於變更集的留言串在變更集的鎖裡開（和 merge 同一把鎖，順序也是變更集的鎖 → git 鎖）：merge 檢查合併前的限制到 push 完成之間
			// 不會冒出新的阻擋性留言串；merge 之後變更集已經關閉，`changeSetVersion` 在鎖裡重新檢查時拒絕。
			const opened = 'changeSetId' in chosen ? await options.changeSetService().withChangeSetLock(projectId, chosen.changeSetId, write) : await write()
			if (!opened) throw notFound()
			return { thread: reviewThreadView(opened.thread, { waitMs: waitOf(projectId) }), message: reviewMessageView(opened.message, undefined, opened.mentions), notified: opened.notified }
		},

		async reply(idOrSlug: string, threadId: string, input: ReplyInput, actor: ProjectActor) {
			const { projectId, who } = await begin(idOrSlug, actor, 'content.comment')
			requireTokenCanAct(who)
			const body = normalizeBody(input.body, true)
			const mentions = normalizeMentions(input.mentions)
			const thread = await requireThread(projectId, threadId)
			if (!ACTIVE_REVIEW_STATES.includes(thread.state)) throw new ReviewError('review.invalid_transition', `The thread is ${thread.state}; a finalized thread takes no more replies (27 §2).`)
			const seen = await optionalSeen(projectId, thread, input.at)
			if (seen === null) throw invalid('at is the version you read: { changeSetId } for an open change set, or { branch } for a long-lived branch (27 §4, D73).')
			return appendTo(projectId, thread, { kind: 'comment', body, author: authorOf(who), seen, mentions }, { from: ACTIVE_REVIEW_STATES })
		},

		markReady: (idOrSlug: string, threadId: string, input: TransitionInput, actor: ProjectActor) => transition(idOrSlug, threadId, input, actor, 'ready'),
		resolve: (idOrSlug: string, threadId: string, input: TransitionInput, actor: ProjectActor) => transition(idOrSlug, threadId, input, actor, 'resolved'),
		dismiss: (idOrSlug: string, threadId: string, input: TransitionInput, actor: ProjectActor) => transition(idOrSlug, threadId, input, actor, 'dismissed'),

		async reopen(idOrSlug: string, threadId: string, input: TransitionInput, actor: ProjectActor) {
			// ready 退回 open（D288）：權限和留言相同（成員都可以），一定要附說明；Agent 不能退回人標的 ready。
			const { projectId, who } = await begin(idOrSlug, actor, 'content.comment')
			requireTokenCanAct(who)
			const body = normalizeBody(input.body, true)
			const mentions = normalizeMentions(input.mentions)
			const thread = await requireThread(projectId, threadId)
			if (thread.state !== 'ready') throw new ReviewError('review.invalid_transition', `The thread is ${thread.state}; only a ready thread goes back to open.`)
			let lastReady: number | undefined
			if (who.agent) {
				const marked = await (await options.reviews()).lastStateChange(projectId, thread.id, 'ready')
				if (marked === undefined || !marked.author.agent) throw new ReviewError('review.agent_not_allowed', 'A person marked this thread ready; an Agent cannot take that back. Reply instead, and a person decides (27 §2, D288).')
				// 寫入時在交易裡再確認最後一次標成 ready 的還是這一則：檢查之後有人退回再標成 ready 時拒絕（D288）。
				lastReady = marked.position
			}
			const seen = await optionalSeen(projectId, thread, input.at)
			const result = await (await options.reviews()).append(projectId, thread.id, { kind: 'state', body, author: authorOf(who), seen, state: 'open', mentions }, { from: ['ready'], state: 'open', ...(lastReady !== undefined ? { lastReady } : {}) })
			if (result.ok) return { thread: reviewThreadView(result.thread, { waitMs: waitOf(projectId) }), message: reviewMessageView(result.message, undefined, result.mentions), notified: result.notified }
			if (!result.thread) throw threadNotFound(thread.id)
			if (result.thread.state === 'ready') throw new ReviewError('review.invalid_transition', 'The thread was marked ready again after you read it; read it again before taking it back (D288).')
			throw transitionRefused(result.thread, 'open')
		},

		async setBlocking(idOrSlug: string, threadId: string, input: BlockingInput, actor: ProjectActor) {
			const { projectId, who } = await begin(idOrSlug, actor, 'content.comment')
			requireTokenCanAct(who)
			if (typeof input.blocking !== 'boolean') throw invalid('blocking is true (blocking) or false (only a suggestion).')
			const body = normalizeBody(input.body, false)
			const mentions = normalizeMentions(input.mentions)
			refuseAgent(who, 'change whether it blocks')
			const thread = await requireThread(projectId, threadId)
			if (thread.kind === IMPACT_THREAD_KIND) throw new ReviewError('review.blocking_not_allowed', 'An impact confirmation thread always blocks the merge of its change set until it is confirmed (27 §3.1, D148).')
			// 阻擋性由人設定（D126）：人開的留言串的發起人本人，或有這個留言串分類定案權限的人（能 resolve、dismiss 它的人，D288）。
			// Agent 開的留言串開的時候不是阻擋性，之後只有定案權限能改。每次改變都是一則 `blocking` 訊息，留在留言串的歷程裡。
			const opener = !thread.openedByAgent && thread.openedBy === who.accountId
			if (!opener) {
				const keys = await finalizeKeys(projectId, thread)
				if (!who.permissions.some(key => keys.includes(key)))
					throw new ReviewError('review.blocking_not_allowed', `Only the person who opened the thread, or someone who may finalize it (${keys.join(', ') || 'nobody'}), changes whether it blocks (D126).`)
			}
			const blocking = input.blocking
			const write = () => appendTo(projectId, thread, { kind: 'blocking', body, author: authorOf(who), seen: null, blocking, mentions }, { from: ACTIVE_REVIEW_STATES, blocking })
			const changeSetId = thread.changeSetId
			if (!blocking || changeSetId === null) return write()
			// 改成阻擋性會影響那個變更集的 merge：和開留言串一樣在變更集的鎖裡，重新確認變更集還開著（已經 merge 或放棄時阻擋性沒有作用）。
			return options.changeSetService().withChangeSetLock(projectId, changeSetId, async () => {
				const record = await (await options.changeSets()).get(projectId, changeSetId)
				if (record?.state !== 'open') throw new ReviewError('review.invalid_transition', `The change set this thread belongs to is ${record?.state ?? 'gone'}, so the thread can no longer block its merge.`)
				return write()
			})
		},

		async mergeBlockers(projectId: string, changeSetId: string) {
			// 擋 merge 的都還開著（`open`、`ready`），一定在資料庫裡，也沒有 Decision。
			return (await (await options.reviews()).mergeBlockers(projectId, changeSetId)).filter(thread => thread.kind === REVIEW_THREAD_KIND).map(thread => reviewThreadView(thread, { waitMs: waitOf(projectId) }))
		},

		async messagesAt(projectId: string, refs: readonly MessageRef[]) {
			const found = new Map<string, ReviewMessageAt>()
			if (refs.length === 0) return found
			const store = await options.reviews()
			const threadIds = [...new Set(refs.map(ref => ref.threadId))]
			// 還在資料庫的。
			const dbThreads = new Map((await store.threadsByIds(projectId, threadIds)).map(thread => [thread.id, thread]))
			// 一頁的查詢次數固定：留言串、刪除標記、Decision、訊息、mention 各一次，歸檔分支上的訊息一次讀完。
			const pending = await store.tombstonesOf(projectId, threadIds)
			const dbRefs = refs.filter(ref => dbThreads.has(ref.threadId))
			if (dbRefs.length > 0) {
				const messages = await store.messagesAt(projectId, dbRefs)
				const mentions = await store.mentionsOf(projectId, dbRefs)
				const decisions = await store.decisions(projectId, [...new Set(dbRefs.map(ref => ref.threadId))])
				const views = new Map<string, Readonly<{ view: ReviewThreadView; deletions: Deletions }>>()
				for (const ref of dbRefs) {
					const message = messages.get(mentionKey(ref.threadId, ref.position))
					if (!message) continue
					let thread = views.get(ref.threadId)
					if (!thread) {
						const deletions = deletionsOf([], pending.get(ref.threadId) ?? [])
						thread = { view: reviewThreadView(dbThreads.get(ref.threadId)!, { decision: decisions.get(ref.threadId) ?? null, waitMs: waitOf(projectId), deletions, held: tombstonesHeld(pending.get(ref.threadId) ?? []) }), deletions }
						views.set(ref.threadId, thread)
					}
					found.set(mentionKey(ref.threadId, ref.position), { thread: thread.view, message: reviewMessageView(message, thread.deletions.get(ref.position), mentions.get(mentionKey(ref.threadId, ref.position))) })
				}
			}
			// 已經歸檔的：從歸檔分支讀（27 §4 第 8 點），只讀列在這一頁的訊息。讀不到的不列，收件匣標成 `unavailable`。
			const archivedRefs = refs.filter(ref => !dbThreads.has(ref.threadId))
			if (archivedRefs.length > 0 && options.archive) {
				const snapshot = await options.archive.snapshot(projectId)
				const messages = await options.archive.messagesAt(projectId, snapshot, archivedRefs)
				const views = new Map<string, Readonly<{ view: ReviewThreadView; deletions: Deletions }>>()
				for (const ref of archivedRefs) {
					const message = messages.get(mentionKey(ref.threadId, ref.position))
					if (!message) continue
					let thread = views.get(ref.threadId)
					if (!thread) {
						const deletions = deletionsOf(snapshot.tombstones.get(ref.threadId) ?? [], pending.get(ref.threadId) ?? [])
						thread = { view: archivedThreadView(snapshot.threads.get(ref.threadId)!, deletions, tombstonesHeld(pending.get(ref.threadId) ?? [])), deletions }
						views.set(ref.threadId, thread)
					}
					found.set(mentionKey(ref.threadId, ref.position), { thread: thread.view, message: archivedMessageView(message, thread.deletions.get(ref.position)) })
				}
			}
			return found
		},

		async openImpact(idOrSlug: string, changeSetId: string, input: OpenImpactInput, actor: ProjectActor) {
			const { projectId, who } = await begin(idOrSlug, actor, 'content.comment')
			requireTokenCanAct(who)
			const category = normalizeCategory(input.category)
			const body = normalizeBody(input.body, true)
			const mentions = normalizeMentions(input.mentions)
			requireId(changeSetId, 'changeSetId')
			// 在變更集的鎖裡開（和 merge 同一把鎖）：merge 檢查合併前的限制到 push 完成之間不會冒出新的影響確認串。
			const opened = await options.changeSetService().withChangeSetLock(projectId, changeSetId, async () => {
				const record = await openChangeSet(projectId, changeSetId)
				const now = await impactNow(projectId, record)
				const threads = await impactThreadsOf(projectId, record.id)
				const coverage = await coverageOf(now, threads, modifiedSinceReader(projectId, record.id), await selfRuleOf(projectId, record))
				// 還沒被涵蓋的「節點 × 上游」（27 §3.1：新出現、還沒被任何確認串涵蓋的要補確認；D152、D302、D303）；開著的串已經列了的、還有效的
				// 確認涵蓋的不再列。
				const listed = coverage.filter(item => item.node.category === category).flatMap(item => uncoveredOf(item) ?? [])
				if (listed.length === 0) {
					const any = now.impact.affected.some(node => node.category === category)
					throw new ReviewError('review.impact_nothing_to_confirm', any
						? `Every affected resource of ${category} is already listed in an open impact confirmation thread, or in a confirmation that still holds (27 §3.1).`
						: `Nothing of ${category} is affected by this change set right now (21 §5, D147).`)
				}
				return openImpactThreads(projectId, now, { category, listed, who, body, mentions })
			})
			const threads = opened.map(item => reviewThreadView(item.thread, { waitMs: waitOf(projectId) }))
			return { thread: threads[0]!, message: reviewMessageView(opened[0]!.message, undefined, opened[0]!.mentions), notified: opened[0]!.notified, threads }
		},

		async impactConfirmations(idOrSlug: string, changeSetId: string, actor: ProjectActor): Promise<ImpactConfirmations> {
			const { projectId } = await begin(idOrSlug, actor, 'content.read')
			const record = await openChangeSet(projectId, changeSetId)
			const now = await impactNow(projectId, record)
			const threads = await impactThreadsOf(projectId, record.id)
			const coverage = await coverageOf(now, threads, modifiedSinceReader(projectId, record.id), await selfRuleOf(projectId, record))
			const categories = CONTENT_CATEGORIES.filter(category => now.impact.affected.some(node => node.category === category) || threads.some(thread => thread.impact.category === category))
			const projects = await options.projects()
			const held = await projects.keysHeldByMembers(projectId, categories.map(category => `${category}.finalize`))
			return {
				changeSet: { id: record.id, writeSequence: now.comparison.changeSet.writeSequence, baseCommit: now.comparison.base.commit, headCommit: now.comparison.head.commit },
				categories: await Promise.all(categories.map(async category => ({ category, finalizers: held.has(`${category}.finalize`), roles: await projects.rolesWithPermission(projectId, `${category}.finalize`) }))),
				resources: coverage.map((item) => {
					const modified = item.pairs.filter(pair => pair.reason === 'modified').map(pair => pair.upstream)
					return {
						id: item.node.id,
						kind: item.node.kind,
						file: item.node.file,
						category: item.node.category,
						deleted: item.node.deleted,
						changed: item.node.changed,
						status: item.status,
						...(item.node.holder === undefined ? {} : { holder: item.node.holder }),
						...(item.node.indirect ? { indirect: true as const } : {}),
						thread: latestImpactThread(threads, item.node.id)?.id ?? null,
						causes: item.pairs.map(pair => ({ upstream: pair.upstream, status: pair.status, ...(pair.reason ? { reason: pair.reason } : {}), thread: pair.thread?.id ?? null })),
						...(modified.length > 0 ? { modifiedUpstream: modified } : {}),
					}
				}),
				threads: threads.map(thread => ({
					id: thread.id,
					state: thread.state,
					category: thread.impact.category,
					closedBy: thread.closedBy,
					superseded: supersededImpactNodes(threads, thread),
					...(ACTIVE_REVIEW_STATES.includes(thread.state)
						? { outcome: { adjusted: thread.impact.affected.filter(node => now.impact.changed.has(node.id)).map(node => node.id), unaffected: thread.impact.affected.filter(node => !now.impact.changed.has(node.id)).map(node => node.id) } }
						: {}),
				})),
				lifecycles: lifecycleBehaviorOf(now.comparison.base.index, now.comparison.head.index, now.impact.sources),
			}
		},

		async impactMergeDiagnostics(projectId: string, changeSetId: string) {
			const record = await (await options.changeSets()).get(projectId, changeSetId)
			if (!record) return []
			const found: Diagnostic[] = []
			const threads = await impactThreadsOf(projectId, changeSetId)
			// 開著的影響確認串一律是阻擋性（D148），`open`、`ready` 都擋，即使清單上的資源都已經調整了。
			for (const thread of threads.filter(item => ACTIVE_REVIEW_STATES.includes(item.state)))
				found.push({ code: 'merge.impact_confirmations', path: `/reviewThreads/${thread.id}`, message: `Impact confirmation thread ${thread.id} for ${thread.impact.category} is still ${thread.state}; someone with ${thread.impact.category}.finalize confirms it first (27 §3.1, D148, D151).` })
			let now: ImpactNow
			let coverage: readonly Coverage[]
			try {
				now = await impactNow(projectId, record)
				coverage = await coverageOf(now, threads, modifiedSinceReader(projectId, changeSetId), await selfRuleOf(projectId, record))
			}
			catch (error) {
				log.warn(`specdesk: computing the impact of change set ${changeSetId} of project ${projectId} for the merge failed: ${error instanceof Error ? error.message : String(error)}`)
				found.push({ code: 'merge.impact_confirmations', path: '/impact', message: 'The impact of this change set cannot be computed right now, so its confirmations cannot be checked; try again (22 §3).' })
				return found
			}
			const why: Readonly<Record<StaleReason, string>> = {
				modified: 'it changed again in this change set after that confirmation (D152, D302)',
				unreadable: 'the change set at that confirmation cannot be read any more, so whether it changed since is unknown',
				unconfirmed: 'that thread is resolved but holds no confirmation record',
				retargeted: 'the change set was retargeted after that confirmation (D182)',
				author: 'the person who confirmed it has since written in the category of an upstream it covers, and this project requires approvers who are not authors (D23, D303)',
			}
			for (const item of coverage) {
				const { node } = item
				// 這個變更集也改到它：照核准規則處理（D149）。
				if (node.changed) continue
				const problems = item.pairs.flatMap(pair => pair.status === 'unlisted'
					? [`${pair.upstream} is not listed in any impact confirmation thread`]
					: pair.status === 'stale' ? [`${pair.upstream} was confirmed in impact confirmation thread ${pair.thread!.id}, but ${why[pair.reason!]}`] : [])
				if (problems.length > 0)
					found.push({ code: 'merge.impact_confirmations', path: `/impact/${node.id}`, message: `${node.kind} ${node.id} (${node.file}) is affected by this change set and is not changed by it, so each upstream affecting it needs a confirmation that still holds: ${problems.join('; ')}. Open an impact confirmation thread for ${node.category ?? 'its category'} and have someone else confirm it (27 §3.1, D149).` })
			}
			// 受影響的分類都要有成員擁有定案權限（D149）；沒有分類的節點沒有人能確認。
			for (const node of now.impact.affected.filter(item => item.category === null))
				found.push({ code: 'merge.impact_finalizers', path: `/impact/${node.id}`, message: `${node.kind} ${node.id} is affected but belongs to no content category, so nobody can confirm the impact on it (22 §1.1, D149).` })
			const categories = CONTENT_CATEGORIES.filter(category => now.impact.affected.some(node => node.category === category))
			const held = await (await options.projects()).keysHeldByMembers(projectId, categories.map(category => `${category}.finalize`))
			for (const category of categories.filter(item => !held.has(`${item}.finalize`)))
				found.push({ code: 'merge.impact_finalizers', path: `/impact/categories/${category}`, message: `${category} is affected by this change set, but no member of this project holds ${category}.finalize, so nobody can confirm the impact; a project administrator gives a member a role with it first (27 §3.1, D149).` })
			return found
		},

		async reconcileImpact(projectId: string, changeSetId: string, actor: ProjectActor | undefined, previousHead?: string) {
			// 這個變更集還沒有任何影響確認串時，沒有列過的節點要重新確認（每次寫入都會呼叫，先只查資料庫和歸檔）。
			const known = await impactThreadsOf(projectId, changeSetId)
			if (known.length === 0) return []
			const current = await (await options.changeSets()).get(projectId, changeSetId)
			if (!current || current.state !== 'open') return []
			// 快速判斷：這次寫入改到的節點和任何一串都沒有關係時不重新計算。合併變更集不用：它的 Impact 以檔案為單位只看重新撰寫的資源，
			// 寫到一個檔案就讓那個檔案裡所有和目標分支不同的節點變成上游，從寫入前後的差別看不出來。
			if (previousHead !== undefined && current.kind !== 'merge-change-set' && !await writeTouchesImpact(projectId, changeSetId, previousHead, known)) {
				options.onImpactReconcile?.('skipped')
				return []
			}
			options.onImpactReconcile?.('full')
			let who: Who
			// 沒有執行的人（fetch 之後的自動同步）：記成變更集的建立者開的。
			try { who = await resolveWho(projectId, actor ?? { kind: 'account', accountId: current.createdBy.accountId }) }
			catch (error) {
				log.warn(`specdesk: the writer of change set ${changeSetId} is no longer a member, so no impact confirmation thread is reopened on their behalf; the merge check still asks for one: ${error instanceof Error ? error.message : String(error)}`)
				return []
			}
			return options.changeSetService().withChangeSetLock(projectId, changeSetId, async () => {
				const record = await (await options.changeSets()).get(projectId, changeSetId)
				if (!record || record.state !== 'open') return []
				const threads = await impactThreadsOf(projectId, changeSetId)
				const now = await impactNow(projectId, record)
				const modifiedSince = modifiedSinceReader(projectId, changeSetId)
				const coverage = await coverageOf(now, threads, modifiedSince, await selfRuleOf(projectId, record))
				// 自動開的（D152、D302）：已經列在某一串裡的節點，確認之後它的上游又被修改，或多了一個沒有列在任何清單上的原因。讀不到確認時的
				// commit、沒有確認紀錄、改了目標、確認的人成了作者的不自動開：merge 前的檢查照樣擋下，由人開。從來沒列過的節點照「新出現的要補
				// 確認」由人開。
				const auto = (pair: PairCoverage) => pair.status === 'unlisted' || (pair.status === 'stale' && pair.reason === 'modified')
				const items = coverage.filter(item => latestImpactThread(threads, item.node.id) !== undefined).flatMap((item) => {
					const node = uncoveredOf(item, auto)
					return node ? [{ item, node }] : []
				})
				const byCategory = new Map<string, typeof items>()
				for (const entry of items) {
					if (entry.node.category === null) continue
					byCategory.set(entry.node.category, [...(byCategory.get(entry.node.category) ?? []), entry])
				}
				const opened: ReviewThreadView[] = []
				for (const [category, entries] of byCategory) {
					const sources = [...new Set(entries.flatMap(entry => entry.node.via.map(via => via.changed)))].sort()
					// 上次的確認：被修改的那一對最新列在的串，或這個節點最新的已確認的串（D152：附上舊確認串的連結和差異）。
					const earlier = new Map<string, ImpactThreadItem>()
					for (const { item } of entries) {
						for (const pair of item.pairs.filter(auto)) {
							const thread = pair.status === 'stale' ? pair.thread : [...threads].reverse().find(candidate => candidate.state === 'resolved' && candidate.impact.confirmation && candidate.impact.affected.some(node => node.id === item.node.id))
							if (thread?.impact.confirmation) earlier.set(thread.id, thread)
						}
					}
					const previous: ImpactPrevious[] = [...earlier.values()].map(thread => ({ thread: thread.id, base: thread.impact.confirmation!.base, head: thread.impact.confirmation!.head }))
					const modified = new Map<string, ImpactModified>()
					const categories = new Map(upstreamFor(now, sources).map(item => [item.id, item.category]))
					for (const thread of earlier.values()) {
						for (const node of (await modifiedSince(thread.impact.confirmation!)).nodes) {
							if (sources.includes(node.id) && !modified.has(node.id)) modified.set(node.id, { id: node.id, kind: node.kind, category: categories.get(node.id) ?? null, status: node.status, before: node.digests.base, after: node.digests.head })
						}
					}
					// 通知上次確認的人（還是成員的；mention 的對象要是目前的成員，27 §5）。
					const projects = await options.projects()
					const confirmers = [...new Set([...earlier.values()].flatMap(thread => thread.closedBy === null ? [] : [thread.closedBy]))]
					const members = (await Promise.all(confirmers.map(async accountId => await projects.membership(projectId, accountId) ? accountId : undefined))).filter((id): id is string => id !== undefined)
					const body = previous.length > 0
						? `上游的 ${sources.join('、')} 在上次確認（影響確認串 ${previous.map(item => item.thread).join('、')}）之後又被修改，或開始影響已經列過的資源，以下要確認（D152、D302）。`
						: `上游的 ${sources.join('、')} 開始影響已經列在影響確認串裡的資源，這些原因還沒有列在任何清單上，以下要確認（D302）。`
					const threadsOpened = await openImpactThreads(projectId, now, { category, listed: entries.map(entry => entry.node), who, body, mentions: [], notify: members, ...(previous.length > 0 ? { reopened: { previous, modified: [...modified.values()] } } : {}) })
					for (const thread of threadsOpened) opened.push(reviewThreadView(thread.thread, { waitMs: waitOf(projectId) }))
				}
				return opened
			})
		},
	})
}

/** 撤回時發現期限已經過了，或專案已經封存、認證失效（在交易裡判斷）：改成標記刪除。 */
class RetryAsTombstone extends Error {
	constructor() {
		super('It can no longer be withdrawn; mark it deleted instead.')
	}
}
