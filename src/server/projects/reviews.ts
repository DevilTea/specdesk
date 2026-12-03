import { isUuidV7 } from '../../domain/uuid-v7'
import { diagnostics as log } from '../../logging/diagnostics'
import { ASSET_RESOURCE_KIND } from '../../persistence/assets'
import { ASSET_WRITE_SCOPE, categoryOfResource } from '../../platform/change-sets/categories'
import { UNKNOWN_CATEGORY, type ChangeSetStore } from '../../platform/change-sets/store'
import type { DerivedIndex, IndexedNode, WorkspaceIndexConfig } from '../../platform/derived-index/index'
import { buildDerivedIndex } from '../../platform/derived-index/index'
import { gitTreeSnapshot, SnapshotReadError } from '../../platform/derived-index/snapshot'
import { ChangeSetGitError, resolveCommit } from '../../platform/git/change-sets'
import { gitTemporaryDirectory, withGitSession, type GitSession, type GitSessionOptions } from '../../platform/git/isolated-git'
import { pinDigestOf, type ImpactPolicy } from '../../platform/impact/semantic-diff'
import { CONTENT_CATEGORIES, type ContentCategory } from '../../platform/projects/permissions'
import { ProjectError, type ProjectActor, type ProjectService } from '../../platform/projects/service'
import { projectRefusal, ProjectStateError, type ProjectOperation } from '../../platform/projects/state'
import type { TokenService } from '../../platform/projects/tokens'
import { normalizeBranchName, type ProjectRepositoryStore } from '../../platform/repositories/store'
import { REVIEW_MENTION_MAX, type MentionRecord, type MentionTarget } from '../../platform/reviews/mentions'
import type { ReviewAuthor, ReviewMessageRecord, ReviewSeen, ReviewThreadRecord, ReviewThreadStore } from '../../platform/reviews/store'
import {
	ACTIVE_REVIEW_STATES,
	anchorOf,
	CHANGE_SET_ANCHOR_NODE_KIND,
	isReviewThreadState,
	REVIEW_MESSAGE_MAX_LENGTH,
	REVIEW_THREAD_KIND,
	ReviewError,
	type ReviewAnchor,
	type ReviewAnchorKind,
	type ReviewThreadState,
	type SeenAnchor,
} from '../../platform/reviews/threads'
import { LIFECYCLE_RESOURCE_KIND, SEMANTIC_RESOURCE_KINDS } from '../../platform/semantic/schema'
import { TOPIC_RESOURCE_KIND } from '../../platform/topics/topic'
import { matchesAnyBranchPattern } from '../../platform/workspace/branch-patterns'
import { PRODUCT_IMPACT_POLICY } from '../../product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import type { ChangeSetService } from './change-sets'
import type { ProjectGitLock } from './git-lock'
import { projectDataLayout } from './layout'
import type { WorkspaceSettingsService } from './workspace-settings'

/**
 * Review 留言串（P1-10；27 §2–§4，22 §1.1、§1.2、§3，24 §1，29 §8；D32、D58、D73、D77、D85、D122、D125、D126、D153、D155、D165、
 * D167、D197、D247）。資料在平台資料庫（`src/platform/reviews/store.ts`，D73），留言串不綁分支（27 §1）。
 *
 * **開留言串**（{@link ReviewService.open}）：錨點照 27 §3 的寫法（`{ node }`、`{ topicId }`、`{ changeSetId }`、`{ resourceId }`），
 * 加上留言的人看的是哪個版本（`at`）：
 * - `{ changeSetId }`：開啟中的變更集的 head（寫入序號一起記下）；
 * - `{ branch }`：長期分支（Workspace 設定的 `branches.longLived`，以專案預設分支上的版本為準，D166）在服務最近一次 fetch 的位置。
 * 錨點必須在那個版本解析得到（軟刪除的也算，D58）：`{ node }` 是語意節點（Story、Feature、Contract、Scenario、Lifecycle，或內嵌的
 * Rule、Clause 本身，D247）；`{ topicId }` 是主題；`{ resourceId }` 是上面沒有專用寫法的資源（範例資料、Asset、Workspace 設定等，
 * 27 §3〔推得：D76〕），語意節點和主題要用自己的寫法。錨定在 `{ changeSetId }` 上時版本就是那個開啟中的變更集（`at` 不寫，或寫同
 * 一個變更集）。
 *
 * **每則訊息記下看到的版本**（27 §4 第 2 點、D73）：變更集或分支、commit，錨點是節點或資源時另外記它在那個版本是存在、已軟刪除
 * 還是不存在，以及 digest（D247；和交接的 pin 同一個 digest，`pinDigests`，所以 P1-11 的 Decision 和 P1-16 的豁免可以綁定它，
 * D265）。回覆的 `at` 必填（錨定在開啟中的變更集上時預設是那個變更集）；回覆時錨點不存在照樣接受，記成 `missing`（27 §4 第 7 點）。
 * 狀態和阻擋性的改變可以附說明和 `at`；沒寫 `at` 時不記版本（錨定在開啟中的變更集上時記那個變更集）。
 *
 * **狀態**（27 §2，D165）：
 * - `open → ready`：所有成員，包括 Agent token；Agent 只能做這個改變（D122）。
 * - `open | ready → resolved`：有錨點所屬分類定案權限的人（`<分類>.finalize`；「接受 `ready`」就是 resolve 一個 `ready` 的留言串，
 *   22 §1.1）；人開的留言串，發起人本人也可以（D125）。Agent 開的不適用。
 * - `open | ready → dismissed`：只有定案權限（D125）。
 * - 定案之後不再改變，也不能再回覆（修改和撤回在等待時間內，P1-11，D75）。
 * 錨點所屬的分類（D167）：`{ node }` 是 `semantic`；`{ topicId }` 是 `topic`；`{ resourceId }` 是那種資源的分類，Asset 是任一內容
 * 分類（D154）；`{ changeSetId }` 是變更集改到的任一分類，改到 Asset 時任一內容分類也算（D167 的 Asset 規則〔推得〕），還沒改到
 * 任何資源時是 `changeset.merge`。已經 merge 或放棄的變更集照資料庫記的寫入分類（作者，D178）判斷：base 到 head 的 commit 可能已經
 * 不在（例如重新 clone 之後）；分類不明（從備份還原的 `*`）或沒有寫入時是 `changeset.merge`。
 *
 * **阻擋性**（27 §3、D126）：人開的留言串預設是阻擋性，開的時候可以選「只是建議」（`blocking: false`）；之後由發起人本人改
 * （{@link ReviewService.setBlocking}，只在 `open`、`ready`）。Agent token 開的一律不是阻擋性（要求阻擋性時拒絕），也不能改。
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
 * `thread.finalize`。未初始化、封存、認證失效時留言和定案都關閉；封存和認證失效時照樣可以讀。
 *
 * **mention**（P1-12，27 §5、D150）：開留言串、回覆和改狀態、阻擋性時可以帶 `mentions`（`{ accountId }` 目前的成員、`{ roleId }`
 * 這個專案的職責，最多 {@link REVIEW_MENTION_MAX} 個，重複的只算一次），不從內容文字解析。和訊息在同一個交易記下、在送出的當下把
 * 職責展開成擁有它的成員，寫進他們的收件匣（`src/platform/reviews/mentions.ts`、`inbox.ts`）。對象不對時整則訊息拒絕
 * （`review.mention_not_found`），不會默默少通知一個人。回應的 `notified` 是收到通知的帳號。
 *
 * **接下來的工作項目接上的地方**：P1-11 在 resolve 時記錄 Decision、歸檔；P1-14 的影響確認串用另一個
 * `kind`（`ReviewThreadsTable.kind`），有自己的定案規則；P1-16 的 `readiness` 用 {@link ReviewService.list} 找範圍內開著的阻擋性留言串。
 */

export const DEFAULT_REVIEW_LIST_LIMIT = 100
export const MAX_REVIEW_LIST_LIMIT = 500

/** 錨點 `{ node }` 接受的種類（語意節點；Lifecycle 也屬於語意規格，D243）。 */
const NODE_KINDS: readonly string[] = Object.freeze([...SEMANTIC_RESOURCE_KINDS, 'rule', 'clause', LIFECYCLE_RESOURCE_KIND])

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

export type ReviewMessageView = Readonly<{
	id: string
	position: number
	kind: ReviewMessageRecord['kind']
	body: string
	state?: ReviewThreadState
	blocking?: boolean
	author: ReviewAuthorView
	seen: ReviewSeenView | null
	/** mention 的對象（P1-12），依 mention 的順序。 */
	mentions: readonly ReviewMentionView[]
	createdAt: string
}>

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
}>

/** 讀一個留言串：訊息依位置分頁（`nextCursor` 是這一頁最後一則的位置）。 */
export type ReviewThreadDetail = Readonly<{ thread: ReviewThreadView; messages: readonly ReviewMessageView[]; nextCursor?: string }>
export type ReviewMessagePage = Readonly<{ cursor?: string; limit?: number }>
/** 新增訊息的結果；`notified` 是因為這則訊息的 mention 收到通知的帳號（P1-12，依帳號 ID 排序）。 */
export type ReviewMessageOutcome = Readonly<{ thread: ReviewThreadView; message: ReviewMessageView; notified: readonly string[] }>

export type OpenThreadInput = Readonly<{ anchor?: unknown; at?: unknown; body?: unknown; blocking?: unknown; mentions?: unknown }>
export type ReplyInput = Readonly<{ at?: unknown; body?: unknown; mentions?: unknown }>
export type TransitionInput = Readonly<{ at?: unknown; body?: unknown; mentions?: unknown }>
export type BlockingInput = Readonly<{ blocking?: unknown; body?: unknown; mentions?: unknown }>
export type ReviewListQuery = Readonly<{
	states?: readonly string[]
	changeSetId?: string
	anchor?: unknown
	blocking?: boolean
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
	setBlocking(idOrSlug: string, threadId: string, input: BlockingInput, actor: ProjectActor): Promise<ReviewMessageOutcome>
	/**
	 * 擋這個變更集 merge 的留言串（22 §3「沒有開著的阻擋性留言串」、27 §3、D126）：屬於這個變更集、人開的阻擋性留言串，狀態是
	 * `open` 或 `ready`。給 merge 服務在合併前的限制裡呼叫（呼叫端已經檢查過權限），只讀資料庫。
	 */
	mergeBlockers(projectId: string, changeSetId: string): Promise<readonly ReviewThreadView[]>
}>

export type ReviewServiceOptions = Readonly<{
	projects: () => Promise<ProjectService>
	changeSets: () => Promise<ChangeSetStore>
	changeSetService: () => ChangeSetService
	reviews: () => Promise<ReviewThreadStore>
	tokens?: () => Promise<TokenService>
	repositories: () => Promise<ProjectRepositoryStore>
	/** 長期分支的清單（以專案預設分支上的 Workspace 設定為準，D166）。呼叫時不持有 git 鎖。 */
	workspaceSettings: () => Pick<WorkspaceSettingsService, 'longLivedBranches'>
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	gitLock: ProjectGitLock
	git?: GitSessionOptions
	/** 衍生索引的設定；預設是產品的設定。 */
	workspaceIndex?: WorkspaceIndexConfig
	/** 節點 digest 的規則；預設是產品的設定（和交接的 pin 相同，D247）。 */
	impactPolicy?: ImpactPolicy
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

const iso = (value: number | null): string | null => value === null ? null : new Date(value).toISOString()

function authorOf(who: Who): ReviewAuthor {
	return { accountId: who.accountId, via: who.via, displayName: who.displayName, tokenName: who.tokenName, agent: who.agent }
}

export function reviewThreadView(record: ReviewThreadRecord): ReviewThreadView {
	return Object.freeze({
		id: record.id,
		kind: record.kind,
		anchor: anchorOf(record.anchorKind, record.anchorId),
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
	})
}

function mentionView(record: MentionRecord): ReviewMentionView {
	return Object.freeze(record.kind === 'account' ? { accountId: record.id, name: record.name } : { roleId: record.id, name: record.name })
}

export function reviewMessageView(record: ReviewMessageRecord, mentions: readonly MentionRecord[] = []): ReviewMessageView {
	return Object.freeze({
		id: record.id,
		position: record.position,
		kind: record.kind,
		body: record.body,
		...(record.state !== null ? { state: record.state } : {}),
		...(record.blocking !== null ? { blocking: record.blocking } : {}),
		author: { ...record.author },
		seen: record.seen === null ? null : { ...record.seen },
		mentions: Object.freeze(mentions.map(mentionView)),
		createdAt: iso(record.createdAt)!,
	})
}

function invalid(message: string): ReviewError {
	return new ReviewError('review.invalid_input', message)
}

function requireId(raw: unknown, what: string): string {
	if (typeof raw !== 'string' || raw === '' || raw.length > 100) throw invalid(`${what} is an internal ID.`)
	return raw
}

/** 錨點的寫法（27 §3）：剛好一個欄位。 */
function normalizeAnchor(raw: unknown): Readonly<{ kind: ReviewAnchorKind; id: string }> {
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('anchor is one of { node }, { topicId }, { changeSetId } or { resourceId } (27 §3).')
	const entries = Object.entries(raw as Record<string, unknown>)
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
 * {@link REVIEW_MENTION_MAX} 個。是不是目前的成員、這個專案的職責，在寫入的交易裡檢查。
 */
function normalizeMentions(raw: unknown): readonly MentionTarget[] {
	if (raw === undefined || raw === null) return []
	const shape = 'mentions is a list of { accountId } (a current member) or { roleId } (a role of this project) (27 §5, D150).'
	if (!Array.isArray(raw)) throw invalid(shape)
	const targets: MentionTarget[] = []
	const seen = new Set<string>()
	for (const item of raw as unknown[]) {
		if (item === null || typeof item !== 'object' || Array.isArray(item)) throw invalid(shape)
		const entries = Object.entries(item as Record<string, unknown>)
		if (entries.length !== 1 || (entries[0]![0] !== 'accountId' && entries[0]![0] !== 'roleId')) throw invalid(shape)
		const [field, value] = entries[0]!
		const target: MentionTarget = { kind: field === 'accountId' ? 'account' : 'role', id: requireId(value, `mentions[].${field}`) }
		const key = `${target.kind}:${target.id}`
		if (seen.has(key)) continue
		seen.add(key)
		targets.push(target)
	}
	if (targets.length > REVIEW_MENTION_MAX) throw invalid(`A message mentions at most ${REVIEW_MENTION_MAX} members or roles.`)
	return targets
}

export function createReviewService(options: ReviewServiceOptions): ReviewService {
	const config = options.workspaceIndex ?? PRODUCT_WORKSPACE_INDEX
	const policy = options.impactPolicy ?? PRODUCT_IMPACT_POLICY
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
		return { projectId, who }
	}

	async function requireThread(projectId: string, threadId: string): Promise<ReviewThreadRecord> {
		const thread = isUuidV7(threadId) ? await (await options.reviews()).get(projectId, threadId) : undefined
		if (!thread) throw threadNotFound(threadId)
		return thread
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

	/**
	 * 開啟中的變更集的 head（資料庫記的 head commit 和寫入序號）和它的衍生索引，只建 head 的索引。呼叫端已經確認是成員（所有成員都能讀
	 * 變更集，D122）。
	 */
	async function changeSetVersion(projectId: string, changeSetId: string): Promise<Version> {
		const record = isUuidV7(changeSetId) ? await (await options.changeSets()).get(projectId, changeSetId) : undefined
		if (!record || record.state !== 'open')
			throw new ReviewError('review.version_not_found', `No open change set ${JSON.stringify(changeSetId)} in this project to comment on; comment on the long-lived branch it was merged into with at: { branch } instead.`)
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
	 * 錨點在這個版本的節點（語意節點、主題或資源）；種類不合這種錨點時是 undefined。同一個 ID 有好幾份時（D255 的重複，merge 前的驗證
	 * 會擋）優先取沒有軟刪除的那一份，和 P1-05 的文字引用一樣。
	 */
	function anchorNode(index: DerivedIndex, kind: Exclude<ReviewAnchorKind, 'change_set'>, id: string): IndexedNode | undefined {
		const matches = (node: IndexedNode) => kind === 'node'
			? NODE_KINDS.includes(node.kind)
			: kind === 'topic' ? node.kind === TOPIC_RESOURCE_KIND : !node.embedded && !NODE_KINDS.includes(node.kind) && node.kind !== TOPIC_RESOURCE_KIND
		const nodes = index.resolve(id).filter(matches)
		return nodes.find(node => !node.deleted) ?? nodes[0]
	}

	/** 錨點在這個版本的狀態和 digest（D58、D247）。 */
	function seenOf(version: Version, kind: ReviewAnchorKind, id: string): ReviewSeen {
		const base = { changeSetId: version.changeSetId, branch: version.branch, commit: version.commit, writeSequence: version.writeSequence }
		if (kind === 'change_set') return { ...base, anchor: null, digest: null }
		const node = anchorNode(version.index, kind, id)
		if (!node) return { ...base, anchor: 'missing', digest: null }
		return { ...base, anchor: node.deleted ? 'deleted' : 'present', digest: pinDigestOf(version.index, policy, id) ?? null }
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

	/** 能定案這個錨點的權限 key，有其中任何一個就可以（22 §1.1、27 §2、D167）；空的是沒有人能定案。 */
	async function finalizeKeys(projectId: string, thread: ReviewThreadRecord): Promise<readonly string[]> {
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
				const store = await options.changeSets()
				const record = await store.get(projectId, thread.anchorId)
				if (!record) return ['changeset.merge']
				if (record.state !== 'open') {
					// 已經 merge 或放棄的變更集：base 到 head 的 commit 可能已經不在（例如重新 clone 之後），改用資料庫記的寫入分類（作者，D178）。
					// 還原時不知道分類的（`*`）照「不知道改到什麼」處理，和沒有寫入一樣看 `changeset.merge`（D167）。
					const written = new Set((await store.authors(record.id)).map(author => author.category))
					if (written.has(UNKNOWN_CATEGORY)) return ['changeset.merge']
					const keys = new Set([...written].filter((category): category is ContentCategory => (CONTENT_CATEGORIES as readonly string[]).includes(category)).map(category => `${category}.finalize`))
					if (written.has(ASSET_WRITE_SCOPE)) for (const key of anyContentFinalize()) keys.add(key)
					return keys.size > 0 ? [...keys] : ['changeset.merge']
				}
				let touched: Awaited<ReturnType<ChangeSetService['changedCategories']>>
				try { touched = await options.changeSetService().changedCategories(projectId, record) }
				catch (error) {
					log.warn(`specdesk: reading what change set ${record.id} of project ${projectId} changes failed: ${error instanceof Error ? error.message : String(error)}`)
					throw new ReviewError('review.version_unavailable', 'What this change set changes cannot be read right now, so who may finalize the thread is unknown; try again.')
				}
				const keys = new Set(touched.categories.map(category => `${category}.finalize`))
				// 改到 Asset：比照錨定在 Asset 上的規則（D167〔推得〕）。
				if (touched.assets === true) for (const key of anyContentFinalize()) keys.add(key)
				// 還沒改到任何資源：有「merge 變更集」權限的人（D167）。
				return keys.size > 0 ? [...keys] : ['changeset.merge']
			}
		}
	}

	function refuseAgent(who: Who, what: string): void {
		if (who.agent) throw new ReviewError('review.agent_not_allowed', `Agent tokens cannot ${what} a review thread; an Agent may only mark it ready (27 §2, D122). A person does this in the Workbench, or with a personal token through the API.`)
	}

	async function requireFinalize(projectId: string, thread: ReviewThreadRecord, who: Who, what: string): Promise<void> {
		const keys = await finalizeKeys(projectId, thread)
		if (who.permissions.some(key => keys.includes(key))) return
		throw new ProjectError('auth.scope_denied', keys.length === 0
			? `Nobody can ${what} a thread anchored on a ${thread.anchorNodeKind}: it belongs to no content category (22 §1.1).`
			: `To ${what} this thread you need ${keys.length === 1 ? keys[0] : `one of ${keys.join(', ')}`} (27 §2, D125, D167).`, { requiredKeys: keys })
	}

	// ---- 寫入 ----

	async function appendTo(projectId: string, thread: ReviewThreadRecord, message: Parameters<ReviewThreadStore['append']>[2], change?: Parameters<ReviewThreadStore['append']>[3]): Promise<ReviewMessageOutcome> {
		const result = await (await options.reviews()).append(projectId, thread.id, message, change)
		if (result.ok) return { thread: reviewThreadView(result.thread), message: reviewMessageView(result.message, result.mentions), notified: result.notified }
		if (!result.thread) throw threadNotFound(thread.id)
		throw transitionRefused(result.thread, change?.state ?? (change?.blocking === undefined ? undefined : 'blocking'))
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
		if (at) return seenOf(await versionAt(projectId, at), thread.anchorKind, thread.anchorId)
		if (thread.anchorKind === 'change_set') {
			const record = await (await options.changeSets()).get(projectId, thread.anchorId)
			if (record?.state === 'open') return seenOf(await changeSetVersion(projectId, thread.anchorId), thread.anchorKind, thread.anchorId)
		}
		return null
	}

	async function transition(idOrSlug: string, threadId: string, input: TransitionInput, actor: ProjectActor, target: 'ready' | 'resolved' | 'dismissed'): Promise<ReviewMessageOutcome> {
		const { projectId, who } = await begin(idOrSlug, actor, target === 'ready' ? 'content.comment' : 'thread.finalize')
		requireTokenCanAct(who)
		const body = normalizeBody(input.body, false)
		const mentions = normalizeMentions(input.mentions)
		const thread = await requireThread(projectId, threadId)
		if (target !== 'ready') {
			refuseAgent(who, target === 'resolved' ? 'resolve' : 'dismiss')
			if (!ACTIVE_REVIEW_STATES.includes(thread.state)) throw transitionRefused(thread, target)
			// 人開的留言串，發起人本人可以 resolve（D125）；dismiss 和 Agent 開的留言串不適用。
			const ownResolve = target === 'resolved' && !thread.openedByAgent && thread.openedBy === who.accountId
			if (!ownResolve) await requireFinalize(projectId, thread, who, target === 'resolved' ? 'resolve' : 'dismiss')
		}
		else if (thread.state !== 'open') throw transitionRefused(thread, 'ready')
		const seen = await optionalSeen(projectId, thread, input.at)
		return appendTo(projectId, thread, { kind: 'state', body, author: authorOf(who), seen, state: target, mentions }, {
			from: target === 'ready' ? ['open'] : ACTIVE_REVIEW_STATES,
			state: target,
			...(target === 'ready' ? {} : { closedBy: who.accountId }),
		})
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
			const found = await (await options.reviews()).list(projectId, {
				...(states ? { states } : {}),
				...(query.changeSetId !== undefined ? { changeSetId: query.changeSetId } : {}),
				...(anchor ? { anchor } : {}),
				...(query.blocking !== undefined ? { blocking: query.blocking } : {}),
				...(query.cursor !== undefined ? { after: query.cursor } : {}),
				limit: limit + 1,
			})
			const shown = found.slice(0, limit)
			return { threads: shown.map(reviewThreadView), ...(found.length > limit ? { nextCursor: shown.at(-1)!.id } : {}) }
		},

		async get(idOrSlug: string, threadId: string, actor: ProjectActor, page: ReviewMessagePage = {}) {
			const { projectId } = await begin(idOrSlug, actor, 'content.read')
			const thread = await requireThread(projectId, threadId)
			const limit = Math.min(Math.max(page.limit ?? DEFAULT_REVIEW_LIST_LIMIT, 1), MAX_REVIEW_LIST_LIMIT)
			if (page.cursor !== undefined && !/^(?:0|[1-9]\d{0,8})$/u.test(page.cursor)) throw invalid('cursor is the nextCursor of the previous page.')
			const store = await options.reviews()
			const found = await store.messages(projectId, thread.id, { ...(page.cursor !== undefined ? { after: Number(page.cursor) } : {}), limit: limit + 1 })
			const shown = found.slice(0, limit)
			const mentions = await store.mentionsOf(projectId, shown.map(message => message.id))
			return { thread: reviewThreadView(thread), messages: shown.map(message => reviewMessageView(message, mentions.get(message.id))), ...(found.length > limit ? { nextCursor: String(shown.at(-1)!.position) } : {}) }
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
					anchorNodeKind = node.kind
				}
				return (await options.reviews()).open({
					projectId,
					anchorKind: anchor.kind,
					anchorId: anchor.id,
					anchorNodeKind,
					blocking,
					// 屬於哪個變更集（D126）：錨定的變更集，或開的時候看的變更集；在長期分支上開的不屬於任何變更集。
					changeSetId: version.changeSetId,
					openedBranch: version.branch,
					opener: authorOf(who),
					body,
					seen: seenOf(version, anchor.kind, anchor.id),
					mentions,
				})
			}
			// 屬於變更集的留言串在變更集的鎖裡開（和 merge 同一把鎖，順序也是變更集的鎖 → git 鎖）：merge 檢查合併前的限制到 push 完成之間
			// 不會冒出新的阻擋性留言串；merge 之後變更集已經關閉，`changeSetVersion` 在鎖裡重新檢查時拒絕。
			const opened = 'changeSetId' in chosen ? await options.changeSetService().withChangeSetLock(projectId, chosen.changeSetId, write) : await write()
			if (!opened) throw notFound()
			return { thread: reviewThreadView(opened.thread), message: reviewMessageView(opened.message, opened.mentions), notified: opened.notified }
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

		async setBlocking(idOrSlug: string, threadId: string, input: BlockingInput, actor: ProjectActor) {
			const { projectId, who } = await begin(idOrSlug, actor, 'content.comment')
			requireTokenCanAct(who)
			if (typeof input.blocking !== 'boolean') throw invalid('blocking is true (blocking) or false (only a suggestion).')
			const body = normalizeBody(input.body, false)
			const mentions = normalizeMentions(input.mentions)
			refuseAgent(who, 'change whether it blocks')
			const thread = await requireThread(projectId, threadId)
			// 阻擋性由人設定（D126）：Agent 開的留言串不是阻擋性；人開的由發起人本人改。
			if (thread.openedByAgent) throw new ReviewError('review.blocking_not_allowed', 'Threads opened by an Agent are never blocking (D126).')
			if (thread.openedBy !== who.accountId) throw new ReviewError('review.blocking_not_allowed', 'Only the person who opened the thread changes whether it blocks (D126).')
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
			return (await (await options.reviews()).mergeBlockers(projectId, changeSetId)).filter(thread => thread.kind === REVIEW_THREAD_KIND).map(reviewThreadView)
		},
	})
}
