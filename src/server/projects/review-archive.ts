import { generateUuidV7 } from '../../domain/uuid-v7'
import type { Diagnostic } from '../../domain/validation'
import { diagnostics as log } from '../../logging/diagnostics'
import { MERGE_PUSH_ATTEMPTS } from '../../platform/change-sets/merge'
import { signMergeMessage } from '../../platform/change-sets/signature'
import { formatArchiveMessage } from '../../platform/change-sets/trailers'
import { isSymbolicRef, resolveCommit, SERVICE_COMMIT_IDENTITY, updateRefs } from '../../platform/git/change-sets'
import { gitTemporaryDirectory, withGitSession, type GitCredentialMaterial, type GitSession, type GitSessionOptions } from '../../platform/git/isolated-git'
import { pushToBranch, remoteBranchCommit } from '../../platform/git/merge'
import type { GitFailure } from '../../platform/git/operations'
import type { ProjectService } from '../../platform/projects/service'
import { projectRefusal } from '../../platform/projects/state'
import { holdsConnectionStamp, type ProjectRepositoryStore, type RepositoryRecord } from '../../platform/repositories/store'
import { ARCHIVE_DIRECTORY, messageFile, threadFile, threadFilePath, tombstoneFile, validateArchiveFile, type ArchivedAuthor, type ArchivedSeen, type ArchiveFile } from '../../platform/reviews/archive-format'
import { archiveCommitViolations, createArchiveCommit, listTreeEntries, remoteHistoryBlobs, removeLooseObjects, writeArchiveBlobs } from '../../platform/reviews/archive-git'
import { DECISION_TOMBSTONE_POSITION, type ReviewAuthor, type ReviewDecisionRecord, type ReviewMessageRecord, type ReviewSeen, type ReviewThreadRecord, type ReviewThreadStore, type ReviewTombstoneRecord } from '../../platform/reviews/store'
import type { MentionRecord } from '../../platform/reviews/mentions'
import { DEFAULT_REVIEW_ARCHIVE_HOUR } from '../../platform/reviews/threads'
import type { BackupSigner } from '../../platform/secret-key'
import { matchesAnyBranchPattern } from '../../platform/workspace/branch-patterns'
import { REVIEW_ARCHIVE_SETTING_LIMITS, reviewArchiveSettingsOf } from '../../platform/workspace/settings'
import { CREDENTIAL_FAILURES, fetchFailureCategory, type FetchOutcome } from './fetcher'
import type { ProjectGitLock } from './git-lock'
import { projectDataLayout } from './layout'
import { explicitRejection, type MergeService } from './merge'
import { parseStoredRemote, type RemoteParseContext } from './setup'
import type { WorkspaceSettingsService } from './workspace-settings'
import type { ProjectWriteGate } from './write-gate'

/**
 * Review 的定期自動歸檔（P1-11；27 §4 第 3、5、6、9 點，22 §3「系統歸檔」那一欄、§4.1，23 §5 第 6 點，29 §7；D73–D75、D83、D99、D128、
 * D136、D166、D185、D216、D224）。這是 D22「merge 需要人核准」唯一的例外（D74）。
 *
 * **什麼時候**（D99、D291）：每天一次，在專案的離峰時段（Workspace 設定 `review.archive.offPeakHour`，UTC 的整點，預設 3 點，
 * {@link DEFAULT_ARCHIVE_HOUR}）；排程每個 UTC 整點看一次，只跑離峰時段是這個整點的專案。沒有東西要歸檔時跳過，不產生 commit。定案
 * （resolve、dismiss）之後要等 `review.archive.waitHours`（預設 24 小時，D75）：例如週一 10:00 resolve 的留言串，週二凌晨還不滿
 * 24 小時，週三凌晨才歸檔。每個 commit 的上限是 `review.archive.maxCommitBytes`（預設 1 MiB）。三個值都照專案預設分支上的設定（D166），
 * 每次歸檔重新讀。封存專案時立刻歸檔已經定案的留言串，不等等待時間（29 §7、D136、D185，{@link ReviewArchiver.archiveFinalizedThreads}）。
 *
 * **歸檔到哪裡**：Workspace 設定的歸檔分支（`branches.archive`，以專案預設分支上的版本為準，D83、D166）。設定讀不到或不合法時不歸檔
 * （不猜分支）；歸檔分支不是長期分支時也不歸檔（22 §3：merge 的方向只能是歸檔分支，長期分支的內容都經過人核准，D83）。
 *
 * **步驟**，每一次嘗試（和 P0-14 的分支合併同一個形狀）：
 * 1. 排進歸檔分支的 merge 佇列（和變更集的 merge、分支合併序列化，23 §5 第 6 點；封存中、關閉中的專案不接受，D185），fetch 一次；fetch
 *    失敗時這一次不歸檔。
 * 2. 寫入閘門裡：專案狀態正常（G0 完成、認證沒有失效、沒有封存，22 §3）；歸檔分支在遠端；它的 Workspace 是目前的 schema 版本（22 §3，D62）。
 * 3. 標上要歸檔的留言串和刪除標記（`claimArchive`）：之後到這一次結束，它們不能再修改或撤回，讀到的內容就是寫進 Git 的內容。
 * 4. 每個留言串產生檔案（`archive-format.ts`，內容只由資料庫決定）、寫成 blob，和歸檔分支上已經有的檔案比對：
 *    - 全部已經在、內容一樣 → 上一次其實已經歸檔（中斷或結果不明，23 §5 第 5 點的「以遠端 Git 為準」），只刪資料庫；
 *    - 有同一個路徑、內容不同的檔案（繞過服務的修改），或產生的檔案驗不過 schema → 這個留言串不自動歸檔（`held`，退回一般流程，27 §4
 *      第 5 點），留在資料庫，原因記在留言串上和操作紀錄；
 *    - 其他 → 新增缺少的檔案（已經在、內容一樣的不算修改）。
 *    刪除標記比照：它的留言串必須已經在歸檔分支上，或在這一次一起歸檔。
 * 5. 依大小上限（{@link REVIEW_ARCHIVE_COMMIT_MAX_BYTES}，D74、D99）分成好幾個 commit，接成一串：每個 commit 的 parent 是前一個，第一個的
 *    parent 是歸檔分支目前的 commit。同一個留言串的 `thread.json` 排在它的訊息後面。訊息帶 trailer（`Specdesk-Kind: archive`，22 §4.1、
 *    D128），最後一行是服務的簽章（`Specdesk-Signature`，和 merge 同一把子金鑰，分支合併時才認得出是服務產生的，〔推得：D180、D216〕）。
 *    author 和 committer 是 bot 的身分（D27）。
 * 6. **強制檢查**（27 §4 第 5 點，`archiveCommitViolations`）：照每個 commit 實際的內容檢查只新增 `<Workspace>/reviews/` 底下的一般檔案、
 *    每個檔案通過 schema 驗證。任何一項不符合時整串都不 merge，這一次的留言串全部退回一般流程（`held`）。
 * 7. 一次 push 整串（只在歸檔分支還是第 1 個 commit 的 parent 時更新，`--force-with-lease`）：
 *    - 落地 → 本機的遠端追蹤分支移過去，資料庫刪掉這些留言串、訊息、Decision 和刪除標記（D72），記 `review.archived`；
 *    - 歸檔分支換了別的 commit（non-fast-forward）→ 從步驟 1 再做一次，最多 {@link MERGE_PUSH_ATTEMPTS} 次；
 *    - 確定沒有落地（被拒絕、認證失敗、分支不見）→ 這一次不算歸檔，標記放開、記 `review.archive_failed`；
 *    - 可能已經落地（結果不明、分支被別人接著推、push 開始之後中斷）→ 標記留著，這些留言串不能再修改；下一次（不論 `closed_at`）一定
 *      重新歸檔它們，在步驟 4 照遠端的檔案確定，不會重複寫，也不會因為中間的修改變成「內容不同」。認證失敗照 fetch 的條件把專案標成
 *      認證失效（D119、D202）。
 * - 退回的原因記在留言串和刪除標記上，操作紀錄只在原因改變時記一次（不是每次重試、每天都記）。刪除標記各自驗證，一個壞掉只退回它自己。
 *
 * **「只限服務自己產生的歸檔變更集」**（27 §4 第 5 點）：這個流程只 push 它自己剛產生的那一串，沒有任何介面讓 Agent 或人交給它別的
 * commit；Agent 和人寫的內容一律走變更集。
 *
 * **退回一般流程**（D290，修改 D99 的寫法）：不 merge、留在資料庫、在留言串和刪除標記上標出原因（`archive.held`，列表可以用
 * `archiveHeld` 篩出來）並記進操作紀錄，每一次歸檔都重新判斷，原因排除後自動歸檔。不開成變更集：`reviews/` 不屬於任何內容分類，違反
 * 條件通常代表有人手動動過歸檔分支，由人查明。
 */

/** 離峰時段的預設：UTC 凌晨 3 點（D99、D291）。不看伺服器的時區。 */
export const DEFAULT_ARCHIVE_HOUR = DEFAULT_REVIEW_ARCHIVE_HOUR

export type ArchiveRunResult = Readonly<{
	/**
	 * `archived`：有東西落地或確定已經在歸檔分支上；`nothing`：沒有要歸檔的；`held`：要歸檔的全部違反條件、沒有 merge；`skipped`：這一次
	 * 不能歸檔（`reason`）；`failed`：push 沒有成功（`reason`、`failure`）。
	 */
	kind: 'archived' | 'nothing' | 'held' | 'skipped' | 'failed'
	branch: string | null
	commits: readonly string[]
	archivedThreads: readonly string[]
	archivedTombstones: readonly string[]
	held: readonly Readonly<{ threadId: string; codes: readonly string[] }>[]
	reason?: string
	failure?: string
}>

export type ReviewArchiver = Readonly<{
	/** 歸檔一個專案（`immediate`：不等等待時間，封存專案時用）。 */
	runProject(projectId: string, options?: Readonly<{ immediate?: boolean }>): Promise<ArchiveRunResult>
	/** 封存專案的第 3 步（D185）：立刻歸檔已經定案的留言串，回傳還沒歸檔的。歸檔沒有成功時丟出錯誤（封存照常完成）。 */
	archiveFinalizedThreads(projectId: string): Promise<Readonly<{ unarchived: readonly string[] }>>
	/** 排程到了：離峰時段剛過、還沒處理過的專案各處理一次（D291）。 */
	runDue(): Promise<void>
	/** 這個標記是不是一次正在進行的歸檔（D297：只有正在進行時才拒絕新增刪除標記，結果不明留下的標記不算）。 */
	isActiveClaim(claim: string): boolean
	/**
	 * 從這個專案的 clone 刪掉內容被清掉、修改或撤回的檔案寫進去過的 blob（D297，只刪那些 loose 物件）；刪不掉的之後再試。這個專案的歸檔正在
	 * 進行時跳過（`busy`），那一次歸檔結束時會刪。
	 */
	cleanupObjects(projectId: string): Promise<'done' | 'busy'>
	/** 實例守衛完成後開始排程。 */
	start(ready?: Promise<void>): void
	close(): Promise<void>
}>

export type ReviewArchiverOptions = Readonly<{
	projects: () => Promise<ProjectService>
	repositories: () => Promise<ProjectRepositoryStore>
	reviews: () => Promise<ReviewThreadStore>
	workspaceSettings: () => Pick<WorkspaceSettingsService, 'projectSettings' | 'longLivedBranches' | 'readAt' | 'recordLanded'>
	merges: () => Pick<MergeService, 'runTracked' | 'withTargetQueue'>
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	writeGate: ProjectWriteGate
	gitLock: ProjectGitLock
	allowLocalRemotes?: boolean
	git?: GitSessionOptions
	fetchNow: (projectId: string) => Promise<FetchOutcome>
	/** 簽歸檔 commit 的金鑰（和 merge 同一把子金鑰，D216）。 */
	mergeSigner: () => BackupSigner
	/** 測試用：蓋過 Workspace 設定的等待時間（`review.archive.waitHours`，D99、D291）。 */
	waitMs?: number
	/** 測試用：蓋過 Workspace 設定的每個 commit 上限（`review.archive.maxCommitBytes`，D74）。 */
	commitMaxBytes?: number
	/** 測試用：蓋過 Workspace 設定的離峰 UTC 整點（`review.archive.offPeakHour`）。 */
	hour?: number
	now?: () => number
	/** 測試用：排程看的專案（預設是所有還在的專案；共用資料庫的測試只看自己的專案）。 */
	listProjects?: () => Promise<readonly string[]>
	/** 測試用：每一次 push 之前（例如讓遠端在這時候前進）。 */
	beforePush?: (projectId: string, attempt: number) => Promise<void>
	/** 測試用：push 成功之後、刪資料庫之前（丟出錯誤模擬崩潰）。 */
	afterPush?: (projectId: string, commit: string) => Promise<void>
	/** 測試用：改動要寫進 commit 的檔案（驗證強制檢查擋得住產生錯的歸檔）。 */
	adjustEntries?: (entries: readonly Readonly<{ path: string; oid: string }>[], blobOf: (content: string) => Promise<string>) => Promise<readonly Readonly<{ path: string; oid: string }>[]>
}>

/** 歸檔沒有成功（封存專案時回報）。`code` 和 `failure` 進操作紀錄（`auditErrorSummary`）。 */
export class ReviewArchiveError extends Error {
	readonly code: string
	readonly failure: string | undefined

	constructor(code: string, message: string, failure?: string) {
		super(message)
		this.name = 'ReviewArchiveError'
		this.code = code
		this.failure = failure
	}
}

type Entry = Readonly<{ path: string; oid: string; size: number }>

/** 一個留言串或刪除標記要新增的檔案（照順序）。 */
type Unit = Readonly<{ owner: Readonly<{ kind: 'thread' | 'tombstone'; id: string }>; entries: readonly Entry[] }>

type Attempt =
	| Readonly<{ kind: 'done'; result: ArchiveRunResult }>
	| Readonly<{ kind: 'retry' }>

const iso = (value: number): string => new Date(value).toISOString()

function authorOf(author: ReviewAuthor): ArchivedAuthor {
	return { accountId: author.accountId, displayName: author.displayName, via: author.via, tokenName: author.tokenName, agent: author.agent }
}

function seenOf(seen: ReviewSeen | null): ArchivedSeen | null {
	return seen === null ? null : { ...seen }
}

/**
 * 一個定案的留言串要寫的檔案：訊息照位置（帶 mention，P1-12），`thread.json` 最後。`mentions` 必填（位置 → mention，`archiveContent` 給的）：
 * 歸檔落地之後資料庫裡的 mention 就刪掉了（`deleteThreadMentions`），漏傳等於永遠遺失。
 */
export function threadArchiveFiles(thread: ReviewThreadRecord, messages: readonly ReviewMessageRecord[], decision: ReviewDecisionRecord | null, mentions: ReadonlyMap<number, readonly MentionRecord[]>): readonly ArchiveFile[] {
	const files = messages.map(message => messageFile({
		format: 1,
		thread: thread.id,
		position: message.position,
		id: message.id,
		kind: message.kind,
		body: message.withdrawnAt !== null || message.redactedAt !== null ? null : message.body,
		state: message.state,
		blocking: message.blocking,
		author: authorOf(message.author),
		seen: seenOf(message.seen),
		createdAt: iso(message.createdAt),
		editedAt: message.editedAt === null ? null : iso(message.editedAt),
		withdrawnAt: message.withdrawnAt === null ? null : iso(message.withdrawnAt),
		redactedAt: message.redactedAt === null ? null : iso(message.redactedAt),
		mentions: mentions.get(message.position) ?? [],
	}))
	files.push(threadFile({
		format: 1,
		id: thread.id,
		kind: thread.kind,
		anchorKind: thread.anchorKind,
		anchorId: thread.anchorId,
		...(thread.anchorRow === null ? {} : { anchorRow: thread.anchorRow }),
		anchorNodeKind: thread.anchorNodeKind,
		state: thread.state,
		blocking: thread.blocking,
		changeSetId: thread.changeSetId,
		openedBranch: thread.openedBranch,
		openedBy: { accountId: thread.openedBy, via: thread.openedVia, agent: thread.openedByAgent },
		messageCount: thread.messageCount,
		createdAt: iso(thread.createdAt),
		updatedAt: iso(thread.updatedAt),
		closedAt: iso(thread.closedAt ?? thread.updatedAt),
		closedBy: thread.closedBy ?? '',
		decision: decision === null
			? null
			: { body: decision.body, author: authorOf(decision.author), seen: seenOf(decision.seen), recordedAt: iso(decision.createdAt), editedAt: decision.editedAt === null ? null : iso(decision.editedAt), redactedAt: decision.redactedAt === null ? null : iso(decision.redactedAt), ...(decision.binding ? { binding: decision.binding } : {}) },
		// 影響確認串的資料（P1-14）跟著歸檔：merge 前的檢查之後從歸檔分支讀（27 §4 第 8 點）。
		...(thread.impact ? { impact: thread.impact } : {}),
	}))
	return files
}

export function tombstoneArchiveFile(tombstone: ReviewTombstoneRecord): ArchiveFile {
	return tombstoneFile({
		format: 1,
		id: tombstone.id,
		thread: tombstone.threadId,
		target: tombstone.targetPosition === DECISION_TOMBSTONE_POSITION ? { decision: true } : { message: tombstone.targetPosition },
		author: authorOf(tombstone.author),
		createdAt: iso(tombstone.createdAt),
	})
}

const DAY_MS = 24 * 3_600_000

/** `at` 當下或之前最近的一個 UTC `hour` 點整（不看伺服器的時區）：這個專案最近一次該歸檔的時間。 */
export function latestArchiveSlot(at: number, hour: number): number {
	const slot = Math.floor(at / DAY_MS) * DAY_MS + hour * 3_600_000
	return slot <= at ? slot : slot - DAY_MS
}

/**
 * 該不該歸檔（D99、D291〔推得：第一版每天在離峰時段跑一次〕）：最近一次離峰時段落在（上一次處理過的時段, 現在］裡。離峰時段過了就算用掉，
 * 不論當時有沒有東西要歸檔；前一批跑太久、程序暫停或重新啟動而錯過的時段在下一次排程補跑，但不會補一個已經處理過的時段。沒有紀錄時
 * （第一次看到這個專案）只算最近一小時內的時段。
 */
export function archiveDue(now: number, hour: number, lastSlot: number | undefined): boolean {
	return latestArchiveSlot(now, hour) > (lastSlot ?? now - 3_600_000)
}

/** 依大小上限把檔案分成好幾個 commit（D74、D99）：照順序裝，裝不下就開新的一個；一個檔案永遠自己放得下（呼叫端先確認）。 */
export function packArchiveCommits(units: readonly Unit[], maxBytes: number): readonly (readonly Entry[])[] {
	const groups: Entry[][] = []
	let current: Entry[] = []
	let size = 0
	for (const unit of units) {
		for (const entry of unit.entries) {
			if (current.length > 0 && size + entry.size > maxBytes) {
				groups.push(current)
				current = []
				size = 0
			}
			current.push(entry)
			size += entry.size
		}
	}
	if (current.length > 0) groups.push(current)
	return groups
}

/** push 的結果不確定（可能已經落地）：這時候不刪 clone 裡的 blob，等下一次 fetch 之後再判斷。 */
const UNCERTAIN_PUSH = new Set(['result_unknown', 'target_moving'])

export function createReviewArchiver(options: ReviewArchiverOptions): ReviewArchiver {
	const remoteContext: RemoteParseContext = { allowInsecureHttp: options.git?.allowInsecureHttp === true, allowLocal: options.allowLocalRemotes === true, dataDirectory: options.dataDirectory }
	const HOUR_MS = 3_600_000
	const now = options.now ?? Date.now
	const layoutOf = (projectId: string) => projectDataLayout(options.dataDirectory, projectId)
	let timer: ReturnType<typeof setTimeout> | undefined
	/** 正在進行的歸檔的標記（D297）。 */
	const activeClaims = new Set<string>()
	/** 每個專案的歸檔和刪 blob 的鎖（D297）。 */
	const objectLocks = new Map<string, Promise<unknown>>()
	/** 正在歸檔（含排隊等鎖）的專案：這時候請求的路徑不等鎖，由歸檔自己刪。 */
	const archiving = new Map<string, number>()
	/** 設定讀不到而跳過、已經記過 log 的那一天（UTC 的日序）。 */
	const skipLogged = new Map<string, number>()
	let closed = false
	let running: Promise<void> | undefined

	async function gitOptions(): Promise<GitSessionOptions> {
		return { ...options.git, temporaryDirectory: options.git?.temporaryDirectory ?? await gitTemporaryDirectory(options.dataDirectory) }
	}

	function session<T>(material: GitCredentialMaterial, work: (session: GitSession) => Promise<T>): Promise<T> {
		return gitOptions().then(git => withGitSession(material, work, git))
	}

	function local<T>(projectId: string, work: (session: GitSession) => Promise<T>): Promise<T> {
		return options.gitLock.shared(projectId, () => session({ kind: 'none' }, work))
	}

	const result = (kind: ArchiveRunResult['kind'], branch: string | null, extra: Partial<ArchiveRunResult> = {}): ArchiveRunResult => ({ kind, branch, commits: [], archivedThreads: [], archivedTombstones: [], held: [], ...extra })

	/** 專案狀態正常（22 §3：G0 完成、認證沒有失效、沒有封存）；回傳不能歸檔的原因。 */
	async function stateRefusal(projectId: string): Promise<string | undefined> {
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted) return 'project_missing'
		const refusal = projectRefusal(state, 'changeset.merge')
		return refusal ? refusal.code : undefined
	}

	/**
	 * 這個專案的歸檔設定（D83、D99、D166、D291）：專案預設分支上有效的設定裡的歸檔分支（要是長期分支）、等待時間、離峰的 UTC
	 * 整點和每個 commit 的上限（`review.archive`，省略的用預設）。服務的選項（測試用）蓋過設定。設定讀不到或不合法時不歸檔。
	 */
	async function archiveSettings(projectId: string): Promise<Readonly<{ branch: string; waitMs: number; hour: number; maxBytes: number }> | Readonly<{ reason: string }>> {
		const settings = options.workspaceSettings()
		const read = await settings.projectSettings(projectId)
		if (read.state !== 'valid') return { reason: 'settings_unreadable' }
		const branch = read.settings.branches.archive
		if (!matchesAnyBranchPattern(await settings.longLivedBranches(projectId), branch)) return { reason: 'archive_not_long_lived' }
		const configured = reviewArchiveSettingsOf(read.settings)
		return {
			branch,
			waitMs: options.waitMs ?? configured.waitHours * HOUR_MS,
			hour: options.hour ?? configured.offPeakHour,
			maxBytes: options.commitMaxBytes ?? configured.maxCommitBytes,
		}
	}

	async function remoteOf(projectId: string, repository: RepositoryRecord) {
		const repositories = await options.repositories()
		const stamp = await repositories.connectionStamp(projectId)
		const remote = parseStoredRemote(repository, remoteContext)
		const material = await repositories.credentialMaterial(projectId, repository)
		return { stamp, material, target: { url: remote.gitUrl, local: remote.local } }
	}

	async function markCredentials(projectId: string, failed: GitFailure, stamp: Awaited<ReturnType<ProjectRepositoryStore['connectionStamp']>>): Promise<void> {
		if (!(CREDENTIAL_FAILURES as readonly string[]).includes(failed.failure) || !stamp) return
		try {
			await (await options.projects()).markCredentialsFailedIf(projectId, { kind: 'system' }, (trx, projectRow) => holdsConnectionStamp(trx, projectRow, stamp), failed.failure)
		}
		catch (error) {
			log.warn(`specdesk: could not mark the credentials of project ${projectId} as failed: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	async function moveTrackingRef(projectId: string, branch: string, parent: string, commit: string): Promise<void> {
		try {
			await local(projectId, async (s) => {
				const clone = layoutOf(projectId).clone
				const ref = `refs/remotes/origin/${branch}`
				const current = await resolveCommit(s, clone, ref)
				if (current === commit || (current !== undefined && current !== parent)) return
				await updateRefs(s, clone, [{ ref, commit, expected: current ?? null }])
			})
		}
		catch (error) {
			log.info(`specdesk: refs/remotes/origin/${branch} of project ${projectId} moved during the archive; the next fetch brings it up to date: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	async function audit(projectId: string, action: 'review.archived' | 'review.archive_held' | 'review.archive_failed', branch: string, details: Readonly<Record<string, string | number | boolean | readonly string[]>>): Promise<void> {
		try {
			await (await options.reviews()).audit(projectId, { action, target: { kind: 'branch', id: branch }, details })
		}
		catch (error) {
			log.warn(`specdesk: recording ${action} for project ${projectId} failed: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	async function attemptOnce(projectId: string, branch: string, immediate: boolean, attempt: number, limits: Readonly<{ waitMs: number; maxBytes: number }>): Promise<Attempt> {
		const { waitMs, maxBytes } = limits
		const refused = await stateRefusal(projectId)
		if (refused) return { kind: 'done', result: result('skipped', branch, { reason: refused }) }
		const repository = await (await options.repositories()).repository(projectId)
		if (!repository) return { kind: 'done', result: result('skipped', branch, { reason: 'project_not_configured' }) }
		const clone = layoutOf(projectId).clone
		const workspacePath = repository.workspacePath
		const tip = await local(projectId, async s => await isSymbolicRef(s, clone, `refs/remotes/origin/${branch}`) ? undefined : resolveCommit(s, clone, `refs/remotes/origin/${branch}`))
		if (tip === undefined) return { kind: 'done', result: result('skipped', branch, { reason: 'branch_missing' }) }
		// 目標分支的 Workspace 是目前的 schema 版本（22 §3「系統歸檔」也要，D62）；設定的內容不合法不影響歸檔（只驗證歸檔檔案的 schema）。
		const read = await options.workspaceSettings().readAt(projectId, { commit: tip })
		if (read.state !== 'valid' && read.state !== 'invalid') return { kind: 'done', result: result('skipped', branch, { reason: read.state === 'unsupported' ? 'target_schema' : 'target_unreadable' }) }

		const store = await options.reviews()
		const claim = generateUuidV7()
		// 標上之前先登記：新增刪除標記時看到這個標記就知道歸檔正在進行（D297）。
		activeClaims.add(claim)
		const claimed = await store.claimArchive(projectId, { claim, closedBefore: immediate ? null : now() - waitMs })
		const held = new Map<string, readonly string[]>()
		const heldTombstones = new Map<string, readonly string[]>()
		/** 上一次記下的退回原因（只在原因改變時記操作紀錄）。 */
		const previousHeld = new Map<string, readonly string[] | null>()
		const previousHeldTombstones = new Map(claimed.tombstones.map(tombstone => [tombstone.id, tombstone.archiveHeld]))
		let finished = false
		/** push 已經開始、還沒確定沒有落地：這時候中斷（例外）不放開標記，留給下一次照遠端確定。 */
		let pushInFlight = false
		/** 結束這一次：`keepClaims` 時（push 的結果不明）標記留著，下一次一定重新歸檔這些留言串、照遠端確定，期間不能修改。 */
		const finish = async (archived: readonly string[], archivedTombstones: readonly string[], evaluated: boolean, keepClaims = false) => {
			finished = true
			await store.finishArchive(projectId, { claim, archived, archivedTombstones, held, heldTombstones, evaluated, keepClaims, landed: [...landedInHistory] })
		}
		/** 內容已經在遠端的 Git 歷史裡、但這一次沒有歸檔的留言串（D292、D297）：結束時記下來。 */
		const landedInHistory = new Set<string>()
		/** 退回的留言串或刪除標記的原因和上一次不同時才記操作紀錄（不是每次重試、每天都記）。 */
		const auditHeld = async (reason: string) => {
			const same = (a: readonly string[] | null | undefined, b: readonly string[]) => a !== null && a !== undefined && a.length === b.length && [...a].sort().join() === [...b].sort().join()
			const threads = [...held].filter(([id, codes]) => !same(previousHeld.get(id), codes))
			const tombstones = [...heldTombstones].filter(([id, codes]) => !same(previousHeldTombstones.get(id), codes))
			if (threads.length === 0 && tombstones.length === 0) return
			await audit(projectId, 'review.archive_held', branch, { reason, codes: [...new Set([...threads, ...tombstones].flatMap(([, codes]) => codes))], threads: threads.map(([id]) => id), tombstones: tombstones.map(([id]) => id) })
		}
		try {
			if (claimed.threads.length === 0 && claimed.tombstones.length === 0) {
				await finish([], [], true)
				return { kind: 'done', result: result('nothing', branch) }
			}
			// 產生檔案（內容只由資料庫決定），先各自驗證 schema：驗不過的留言串退回一般流程，其他照常。
			const threadFiles = new Map<string, readonly ArchiveFile[]>()
			for (const threadId of claimed.threads) {
				const content = await store.archiveContent(projectId, threadId)
				if (!content) continue
				previousHeld.set(threadId, content.thread.archiveHeld)
				const files = threadArchiveFiles(content.thread, content.messages, content.decision, content.mentions)
				const invalid = files.flatMap(file => { const checked = validateArchiveFile(file.path, file.bytes); return checked.ok ? [] : checked.diagnostics })
				const oversize = files.some(file => file.bytes.length > maxBytes)
				if (invalid.length > 0 || oversize) {
					held.set(threadId, [...(invalid.length > 0 ? ['review_archive.invalid_schema'] : []), ...(oversize ? ['review_archive.too_large'] : [])])
					log.warn(`specdesk: review thread ${threadId} of project ${projectId} is not archived automatically: ${invalid.slice(0, 3).map(item => `${item.path} ${item.message}`).join('; ') || 'a file is larger than the archive limit'}`)
					continue
				}
				threadFiles.set(threadId, files)
			}
			const tombstoneFiles = new Map(claimed.tombstones.map(tombstone => [tombstone.id, { tombstone, file: tombstoneArchiveFile(tombstone) }]))
			// 前一次結果不明之後新增、還沒清掉內容的刪除標記（D297）：那些留言串的內容先只算 ID，不寫進 clone，照遠端確定之後再決定。
			const pendingThreads = new Set<string>()
			for (const threadId of threadFiles.keys()) if (await store.pendingRedactions(projectId, threadId) > 0) pendingThreads.add(threadId)
			const ordered = [...threadFiles].filter(([id]) => !pendingThreads.has(id)).flatMap(([, files]) => files).concat([...tombstoneFiles.values()].map(item => item.file))
			const pendingFiles = [...threadFiles].filter(([id]) => pendingThreads.has(id)).flatMap(([, files]) => files)
			const repoPath = (file: ArchiveFile) => `${workspacePath}/${file.path}`
			// 帶留言內容的 blob：先算 ID、記進資料庫，再寫進 clone（D297：崩潰也不會留下沒有紀錄的內容）。
			const contentOf = (ids: Iterable<string>) => [...ids].flatMap(id => (threadFiles.get(id) ?? []).map(file => ({ threadId: id, file })))
			const recordThenWrite = async (entries: readonly Readonly<{ threadId: string; file: ArchiveFile }>[]): Promise<readonly string[]> => {
				const hashed = await local(projectId, s => writeArchiveBlobs(s, clone, entries.map(entry => entry.file), { write: false }))
				await store.recordArchiveObjects(projectId, entries.map((entry, index) => ({ threadId: entry.threadId, path: entry.file.path, oid: hashed[index]! })))
				return local(projectId, s => writeArchiveBlobs(s, clone, entries.map(entry => entry.file)))
			}
			await recordThenWrite(contentOf([...threadFiles.keys()].filter(id => !pendingThreads.has(id))))
			const { oids, pendingOids, existing } = await local(projectId, async s => ({
				oids: await writeArchiveBlobs(s, clone, ordered),
				pendingOids: await writeArchiveBlobs(s, clone, pendingFiles, { write: false }),
				existing: await listTreeEntries(s, clone, tip, [...new Set([...threadFiles.keys(), ...claimed.tombstones.map(item => item.threadId)])].map(id => `${workspacePath}/${ARCHIVE_DIRECTORY}/${id}`)),
			}))
			const oidOf = new Map([...ordered.map((file, index) => [repoPath(file), oids[index]!] as const), ...pendingFiles.map((file, index) => [repoPath(file), pendingOids[index]!] as const)])
			/** 和歸檔分支上已經有的比：`landed` 全部已經在；`differs` 有內容不同的；其他回傳要新增的。 */
			const compare = (files: readonly ArchiveFile[]): Readonly<{ kind: 'landed' }> | Readonly<{ kind: 'differs' }> | Readonly<{ kind: 'add'; entries: readonly Entry[] }> => {
				const entries: Entry[] = []
				for (const file of files) {
					const path = repoPath(file)
					const present = existing.get(path)
					if (present === undefined) entries.push({ path, oid: oidOf.get(path)!, size: file.bytes.length })
					else if (present.type !== 'blob' || present.mode !== '100644' || present.oid !== oidOf.get(path)) return { kind: 'differs' }
				}
				return entries.length === 0 ? { kind: 'landed' } : { kind: 'add', entries }
			}
			// 等著清掉內容的留言串：前一次已經落地就是歸檔後的刪除（D292，只是不顯示）；沒有落地時先清掉內容，照清掉之後的狀態重新產生（D297）。
			// 落地與否看遠端歷史：清掉之前的每個檔案都在歷史裡出現過就是落地了（落地之後檔案可能又被別人改掉，這時候分支上的檔案不同，但內容
			// 已經在 Git 裡，不清、也不刪 clone 裡的 blob）。
			const history = pendingFiles.length === 0 ? new Map<string, ReadonlySet<string>>() : await local(projectId, s => remoteHistoryBlobs(s, clone, pendingFiles.map(repoPath)))
			const landedBefore = (files: readonly ArchiveFile[]) => compare(files).kind === 'landed' || files.every(file => history.get(repoPath(file))?.has(oidOf.get(repoPath(file))!) === true)
			for (const threadId of pendingThreads) {
				if (compare(threadFiles.get(threadId)!).kind === 'landed') continue
				if (landedBefore(threadFiles.get(threadId)!)) {
					landedInHistory.add(threadId)
					continue
				}
				await store.applyRedactions(projectId, threadId)
				const content = await store.archiveContent(projectId, threadId)
				if (!content) {
					threadFiles.delete(threadId)
					continue
				}
				const files = threadArchiveFiles(content.thread, content.messages, content.decision, content.mentions)
				if (files.some(file => !validateArchiveFile(file.path, file.bytes).ok)) {
					threadFiles.delete(threadId)
					held.set(threadId, ['review_archive.invalid_schema'])
					continue
				}
				threadFiles.set(threadId, files)
				const written = await recordThenWrite(files.map(file => ({ threadId, file })))
				files.forEach((file, index) => oidOf.set(repoPath(file), written[index]!))
			}
			const landedThreads: string[] = []
			const units: Unit[] = []
			for (const [threadId, files] of threadFiles) {
				const compared = compare(files)
				if (compared.kind === 'landed') landedThreads.push(threadId)
				else if (compared.kind === 'differs') held.set(threadId, ['review_archive.existing_differs'])
				else units.push({ owner: { kind: 'thread', id: threadId }, entries: compared.entries })
			}
			// 照分支上的檔案不同而退回的：內容可能已經在歷史裡（結果不明的歸檔其實落地了，之後檔案又被改掉）。是的話記下來（D292、D297）。
			const differing = [...held].filter(([, codes]) => codes.includes('review_archive.existing_differs')).map(([threadId]) => threadId).filter(threadId => threadFiles.has(threadId) && !landedInHistory.has(threadId))
			if (differing.length > 0) {
				const files = differing.flatMap(threadId => threadFiles.get(threadId)!)
				const seen = await local(projectId, s => remoteHistoryBlobs(s, clone, files.map(repoPath)))
				for (const threadId of differing) if (threadFiles.get(threadId)!.every(file => seen.get(repoPath(file))?.has(oidOf.get(repoPath(file))!) === true)) landedInHistory.add(threadId)
			}
			const archivedThreadIds = new Set([...landedThreads, ...units.map(unit => unit.owner.id)])
			const landedTombstones: string[] = []
			for (const { tombstone, file } of tombstoneFiles.values()) {
				// 每個刪除標記各自驗證：驗不過的只退回它自己。
				if (!validateArchiveFile(file.path, file.bytes).ok) {
					heldTombstones.set(tombstone.id, ['review_archive.invalid_schema'])
					continue
				}
				// 留言串這一次被退回（還在資料庫）：標記留在資料庫等它一起處理，資料庫裡的內容才照舊隱藏（D292）。
				if (held.has(tombstone.threadId)) continue
				// 刪除標記的留言串要已經在歸檔分支上，或這一次一起歸檔。
				const threadOnBranch = existing.has(`${workspacePath}/${threadFilePath(tombstone.threadId)}`)
				if (!threadOnBranch && !archivedThreadIds.has(tombstone.threadId)) {
					// 留言串還在資料庫（還開著、還在等待時間內，或自己被退回）：標記等它一起歸檔，不算退回（D292：管理者可以刪還沒歸檔的訊息）。
					if (!await store.get(projectId, tombstone.threadId)) heldTombstones.set(tombstone.id, ['review_archive.thread_not_archived'])
					continue
				}
				const compared = compare([file])
				if (compared.kind === 'landed') landedTombstones.push(tombstone.id)
				else if (compared.kind === 'differs') heldTombstones.set(tombstone.id, ['review_archive.existing_differs'])
				else units.push({ owner: { kind: 'tombstone', id: tombstone.id }, entries: compared.entries })
			}
			const archivedTombstoneIds = [...landedTombstones, ...units.filter(unit => unit.owner.kind === 'tombstone').map(unit => unit.owner.id)]
			const heldList = () => [...held].map(([threadId, codes]) => ({ threadId, codes }))
			await auditHeld('conditions')
			const groups = packArchiveCommits(units, maxBytes)
			if (groups.length === 0) {
				await finish(landedThreads, landedTombstones, true)
				if (landedThreads.length > 0 || landedTombstones.length > 0)
					await audit(projectId, 'review.archived', branch, { commits: [], threads: landedThreads.length, tombstones: landedTombstones.length, recovered: true })
				return { kind: 'done', result: result(landedThreads.length > 0 || landedTombstones.length > 0 ? 'archived' : 'held', branch, { archivedThreads: landedThreads, archivedTombstones: landedTombstones, held: heldList() }) }
			}
			// 一串 commit（D99：超過上限就拆成好幾個）。
			const project = await (await options.projects()).findProject(projectId)
			if (!project) return { kind: 'done', result: result('skipped', branch, { reason: 'project_missing' }) }
			const signer = { signer: options.mergeSigner(), project: project.slug }
			const identity = repository.botIdentity ?? SERVICE_COMMIT_IDENTITY
			const chain = await local(projectId, async (s) => {
				const commits: string[] = []
				let parent = tip
				for (const [index, group] of groups.entries()) {
					let entries: readonly Readonly<{ path: string; oid: string }>[] = group.map(entry => ({ path: entry.path, oid: entry.oid }))
					if (options.adjustEntries) entries = await options.adjustEntries(entries, async content => (await writeArchiveBlobs(s, clone, [{ path: 'x', bytes: Buffer.from(content, 'utf8') }]))[0]!)
					const commit = await createArchiveCommit(s, clone, {
						parent,
						entries,
						message: (tree, parents) => signMergeMessage(signer, formatArchiveMessage({ target: branch, part: index + 1, parts: groups.length }), tree, parents),
						identity,
					})
					commits.push(commit)
					parent = commit
				}
				return commits
			})
			// 強制檢查（27 §4 第 5 點）：照 commit 實際的內容；任何一項不符合時整串都不 merge，這一次的留言串全部退回一般流程。
			const violations: Diagnostic[] = await local(projectId, async (s) => {
				const found: Diagnostic[] = []
				let parent = tip
				for (const commit of chain) {
					found.push(...await archiveCommitViolations(s, clone, { parent, commit, workspacePath }))
					parent = commit
				}
				return found
			})
			if (violations.length > 0) {
				const codes = [...new Set(violations.map(item => item.code))]
				for (const unit of units) if (unit.owner.kind === 'thread') held.set(unit.owner.id, codes)
				log.warn(`specdesk: the review archive of project ${projectId} breaks the archive conditions and is not merged: ${violations.slice(0, 5).map(item => `${item.code} ${item.path}`).join('; ')}`)
				for (const unit of units) if (unit.owner.kind === 'tombstone') heldTombstones.set(unit.owner.id, codes)
				await auditHeld('violations')
				await finish([], [], true)
				return { kind: 'done', result: result('held', branch, { held: heldList() }) }
			}
			const head = chain.at(-1)!
			const { stamp, material, target } = await remoteOf(projectId, repository)
			await options.beforePush?.(projectId, attempt)
			pushInFlight = true
			const pushed = await options.gitLock.shared(projectId, () => session(material, async (s) => {
				const outcome = await pushToBranch(s, clone, target, head, branch, tip)
				if (outcome.ok) return { landed: true as const }
				if ((CREDENTIAL_FAILURES as readonly string[]).includes(outcome.failure)) return { landed: false as const, failure: outcome, remote: undefined }
				return { landed: false as const, failure: outcome, remote: await remoteBranchCommit(s, clone, target, branch) }
			}))
			if (pushed.landed || (pushed.remote?.ok === true && pushed.remote.commit === head)) {
				await moveTrackingRef(projectId, branch, tip, head)
				await options.afterPush?.(projectId, head)
				const archivedThreads = [...archivedThreadIds]
				await finish(archivedThreads, archivedTombstoneIds, true)
				await audit(projectId, 'review.archived', branch, { commits: chain, threads: archivedThreads.length, tombstones: archivedTombstoneIds.length, recovered: false })
				await options.workspaceSettings().recordLanded(projectId, branch, head).catch(() => undefined)
				return { kind: 'done', result: result('archived', branch, { commits: chain, archivedThreads, archivedTombstones: archivedTombstoneIds, held: heldList() }) }
			}
			const failure = pushed.failure
			log.warn(`specdesk: pushing the review archive of project ${projectId} to ${branch} failed (${failure.failure}): ${failure.detail}`)
			// 歸檔分支換了別的 commit：從 fetch 開始再做一次。這一串可能已經落地、之後又被別人接上，所以標記留著，下一次照遠端確定。
			if (pushed.remote?.ok === true && pushed.remote.commit !== null && pushed.remote.commit !== tip) {
				await finish([], [], true, true)
				if (attempt < MERGE_PUSH_ATTEMPTS) return { kind: 'retry' }
				await audit(projectId, 'review.archive_failed', branch, { reason: 'target_moving', attempt })
				return { kind: 'done', result: result('failed', branch, { reason: 'target_moving', failure: failure.failure }) }
			}
			if (pushed.remote === undefined || (pushed.remote.ok === false)) await markCredentials(projectId, pushed.remote === undefined ? failure : pushed.remote, stamp)
			const reason = pushed.remote === undefined
				? 'credentials'
				: !pushed.remote.ok
					? 'result_unknown'
					: pushed.remote.commit === null
						? 'branch_missing'
						: explicitRejection(failure.detail) === 'transient' ? 'push_failed' : explicitRejection(failure.detail) === 'refused' || failure.failure === 'push_denied' ? 'push_rejected' : 'result_unknown'
			// 結果不明：可能已經落地，標記留著（下一次照遠端確定，期間不能修改）；確定沒有落地時放開。
			await finish([], [], true, reason === 'result_unknown')
			await audit(projectId, 'review.archive_failed', branch, { reason, failure: failure.failure, attempt })
			return { kind: 'done', result: result('failed', branch, { reason, failure: failure.failure }) }
		}
		finally {
			// 丟出錯誤：push 還沒開始時標記放開，下一次再歸檔；push 已經開始時可能已經落地，標記留著，下一次照遠端確定。
			if (!finished) await store.finishArchive(projectId, { claim, archived: [], archivedTombstones: [], held: new Map(), heldTombstones: new Map(), evaluated: false, keepClaims: pushInFlight }).catch((error: unknown) => log.warn(`specdesk: releasing the review archive claim of project ${projectId} failed: ${error instanceof Error ? error.message : String(error)}`))
			activeClaims.delete(claim)
		}
	}

	async function runQueued(projectId: string, branch: string, immediate: boolean): Promise<ArchiveRunResult> {
		// 歸檔和刪 blob 依序執行（同一個專案）：歸檔要用到的 blob 不會在中途被刪（D297）。
		archiving.set(projectId, (archiving.get(projectId) ?? 0) + 1)
		let settled = false
		try {
			const outcome = await exclusiveObjects(projectId, () => runQueuedLocked(projectId, branch, immediate))
			settled = !(outcome.kind === 'failed' && (outcome.reason === 'fetch_failed' || UNCERTAIN_PUSH.has(outcome.reason ?? '')))
			return outcome
		}
		finally {
			const left = (archiving.get(projectId) ?? 1) - 1
			if (left > 0) archiving.set(projectId, left)
			else archiving.delete(projectId)
			// 歸檔期間跳過（busy）的刪除：放開之後再刪，直到沒有能處理的紀錄。fetch 失敗、push 結果不明或中途丟出錯誤時不刪（遠端的狀態
			// 不確定），留給之後的歸檔（有要刪的紀錄就算有工作，`projectsWithArchiveWork`）。
			if (settled && left <= 0) await drainCleanup(projectId)
		}
	}

	/** 反覆刪到沒有能處理的紀錄（剩下的是被打包的，或又開始歸檔了）。 */
	async function drainCleanup(projectId: string): Promise<void> {
		try {
			const store = await options.reviews()
			for (let pass = 0; pass < 5; pass++) {
				const before = (await store.doomedArchiveObjects(projectId)).length
				if (before === 0 || await cleanupObjects(projectId) === 'busy') return
				if ((await store.doomedArchiveObjects(projectId)).length >= before) return
			}
		}
		catch (error) {
			log.warn(`specdesk: removing review archive objects from the clone of project ${projectId} failed; it is retried at the next archive run: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	async function runQueuedLocked(projectId: string, branch: string, immediate: boolean): Promise<ArchiveRunResult> {
		for (let attempt = 1; ; attempt++) {
			const fetched = await options.fetchNow(projectId)
			if (!fetched.fetched) {
				const failure = fetchFailureCategory(fetched)
				await audit(projectId, 'review.archive_failed', branch, { reason: 'fetch_failed', failure })
				return result('failed', branch, { reason: 'fetch_failed', failure })
			}
			// 之前刪不掉的（例如中途失敗、結果不明）先再試一次：fetch 之後，遠端的狀態（落地的不刪）是最新的。
			await cleanupQuietly(projectId, true)
			// fetch 之後重新讀設定（D291）：等待時間和 commit 上限照剛 fetch 的專案預設分支；讀不到、或歸檔分支換了時這一次不歸檔。
			const limits = await archiveSettings(projectId)
			if ('reason' in limits) return result('skipped', branch, { reason: limits.reason })
			if (limits.branch !== branch) return result('skipped', branch, { reason: 'archive_branch_changed' })
			const outcome = await options.writeGate.shared(projectId, () => attemptOnce(projectId, branch, immediate, attempt, limits))
			// 這一次清掉了內容（結果不明之後新增的刪除標記）：刪掉之前寫進 clone 的那些 blob（D297）。push 的結果不明時先不刪：遠端追蹤分支
			// 還沒反映可能已經落地的 commit，留到下一次歸檔 fetch 之後再判斷。
			// 歸檔分支在 push 時換了 commit（重試，或重試到最後放棄的 `target_moving`）也一樣：可能已經落地又被別人接上，fetch 之後再刪。
			if (outcome.kind !== 'done') continue
			if (!(outcome.result.kind === 'failed' && UNCERTAIN_PUSH.has(outcome.result.reason ?? ''))) await cleanupQuietly(projectId, true)
			return outcome.result
		}
	}

	/**
	 * 刪 blob 的對外入口（請求的路徑、啟動時）：這個專案正在歸檔時不等鎖、跳過（回傳 `busy`），那一次歸檔放開之後會再刪（fetch 失敗、push
	 * 結果不明或丟出錯誤時留到下一次歸檔）；只有別的刪除在跑時排在後面。
	 */
	async function cleanupObjects(projectId: string): Promise<'done' | 'busy'> {
		if (archiving.has(projectId)) return 'busy'
		await exclusiveObjects(projectId, () => cleanupLocked(projectId))
		return 'done'
	}

	/** 同一個專案的歸檔和刪 blob 依序執行（程序內的鎖）。 */
	async function exclusiveObjects<T>(projectId: string, work: () => Promise<T>): Promise<T> {
		const previous = objectLocks.get(projectId) ?? Promise.resolve()
		const current = previous.catch(() => undefined).then(work)
		objectLocks.set(projectId, current)
		try {
			return await current
		}
		finally {
			if (objectLocks.get(projectId) === current) objectLocks.delete(projectId)
		}
	}

	/**
	 * 刪掉標成要刪的 blob（D297）：只刪 loose 物件、只在 git 鎖的共用區段，不做整個 clone 的 prune。在遠端追蹤分支的歷史裡出現過的（已經
	 * 落地，D292 只是不顯示）不刪。被打包的刪不掉：記 log、留著紀錄，之後的歸檔和啟動時再試。呼叫端要拿著這個專案的鎖。
	 */
	async function cleanupLocked(projectId: string): Promise<void> {
		const store = await options.reviews()
		const doomed = await store.doomedArchiveObjects(projectId)
		if (doomed.length === 0) return
		const repository = await (await options.repositories()).repository(projectId)
		if (!repository) return
		const clone = layoutOf(projectId).clone
		const { onBranch, outcome } = await local(projectId, async (s) => {
			// 落地的不刪：看所有遠端追蹤分支的歷史（專案用過的歸檔分支都在裡面；落地之後又被改掉的檔案，舊的 blob 仍然被歷史引用）。
			const pathOf = (item: (typeof doomed)[number]) => `${repository.workspacePath}/${item.path}`
			const history = await remoteHistoryBlobs(s, clone, [...new Set(doomed.map(pathOf))])
			const onBranch = new Set(doomed.filter(item => history.get(pathOf(item))?.has(item.oid) === true).map(item => item.oid))
			return { onBranch, outcome: await removeLooseObjects(s, clone, doomed.map(item => item.oid).filter(oid => !onBranch.has(oid))) }
		})
		const packed = [...outcome].filter(([, state]) => state === 'packed').map(([oid]) => oid)
		// 被打包的：標成終止狀態（不再每次編輯都走一遍歷史，也不算歸檔的工作）；要清掉只能在 clone 裡手動 gc。
		if (packed.length > 0) await store.markPackedArchiveObjects(projectId, packed)
		if (packed.length > 0) log.warn(`specdesk: ${packed.length} review archive object(s) of project ${projectId} whose content was removed are packed in the clone and cannot be deleted one by one (D297); they are no longer retried, and only a manual git gc in the clone removes them: ${packed.slice(0, 5).join(', ')}`)
		await store.forgetArchiveObjects(projectId, doomed.map(item => item.oid).filter(oid => onBranch.has(oid) || (outcome.get(oid) !== undefined && outcome.get(oid) !== 'packed')))
	}

	/** `locked`：呼叫端已經在這個專案的鎖裡（歸檔進行中）。 */
	async function cleanupQuietly(projectId: string, locked = false): Promise<void> {
		await (locked ? cleanupLocked(projectId) : cleanupObjects(projectId)).catch((error: unknown) => log.warn(`specdesk: removing review archive objects from the clone of project ${projectId} failed; it is retried at the next archive run: ${error instanceof Error ? error.message : String(error)}`))
	}

	async function runProject(projectId: string, runOptions: Readonly<{ immediate?: boolean }> = {}): Promise<ArchiveRunResult> {
		const refused = await stateRefusal(projectId)
		if (refused) return result('skipped', null, { reason: refused })
		const located = await archiveSettings(projectId)
		if ('reason' in located) return result('skipped', null, { reason: located.reason })
		return runLocated(projectId, located.branch, runOptions)
	}

	/** 排進歸檔分支的佇列（設定已經讀過，決定了分支）。 */
	async function runLocated(projectId: string, branch: string, runOptions: Readonly<{ immediate?: boolean }>): Promise<ArchiveRunResult> {
		const merges = options.merges()
		const run = () => runQueued(projectId, branch, runOptions.immediate === true)
		// 封存流程（D185）已經停止 merge、等佇列清空，所以直接排進佇列（不檢查停止）；定期歸檔照 merge 的規則（封存中、關閉中不接受）。
		if (runOptions.immediate === true) return merges.withTargetQueue(projectId, branch, run)
		return merges.runTracked(projectId, branch, () => new ReviewArchiveError('review_archive.stopped', 'The project is being archived or the server is shutting down, so it accepts no new merges (D185).'), run)
	}

	async function archiveFinalizedThreads(projectId: string): Promise<Readonly<{ unarchived: readonly string[] }>> {
		const outcome = await runProject(projectId, { immediate: true })
		const unarchived = await (await options.reviews()).finalizedThreadIds(projectId)
		if ((outcome.kind === 'failed' || outcome.kind === 'skipped') && unarchived.length > 0)
			throw new ReviewArchiveError(`review_archive.${outcome.reason ?? 'failed'}`, `The archive merge did not run (${outcome.reason ?? 'failed'}); the finalized threads stay in the database.`, outcome.failure)
		return { unarchived }
	}

	/**
	 * 排程到了：每個專案的離峰時段（`review.archive.offPeakHour`）落在（上一次處理過的時段, 現在］裡時，記下這個時段（用掉了），有東西要
	 * 歸檔就歸檔一次（{@link archiveDue}）。處理過的時段記在資料庫，重新啟動之後同一個時段不會再跑。一律照現在的時間判斷（計時器晚到也
	 * 一樣）。設定讀不到、又有東西要歸檔的專案跳過，同一天只記一次 log。
	 */
	async function runDue(): Promise<void> {
		const store = await options.reviews()
		let projects: readonly string[]
		let work: ReadonlySet<string>
		try {
			projects = options.listProjects ? await options.listProjects() : await store.liveProjectIds()
			work = new Set(await store.projectsWithArchiveWork(now() - (options.waitMs ?? REVIEW_ARCHIVE_SETTING_LIMITS.waitHours.min * HOUR_MS)))
		}
		catch (error) {
			log.warn(`specdesk: listing the projects to archive review threads for failed: ${error instanceof Error ? error.message : String(error)}`)
			return
		}
		for (const projectId of projects) {
			if (closed) return
			try {
				const located = await archiveSettings(projectId)
				if ('reason' in located) {
					const today = Math.floor(now() / DAY_MS)
					if (work.has(projectId) && skipLogged.get(projectId) !== today) log.info(`specdesk: the review archive of project ${projectId} is skipped (${located.reason}); it is checked again every hour.`)
					skipLogged.set(projectId, today)
					continue
				}
				const at = now()
				const slot = latestArchiveSlot(at, located.hour)
				const last = await store.lastArchiveSlot(projectId)
				if (!archiveDue(at, located.hour, last)) {
					// 第一次看到這個專案：記下最近的時段當作起點。
					if (last === undefined) await store.recordArchiveSlot(projectId, slot)
					continue
				}
				// 時段用掉了：先記下（跑到一半中斷也不會在同一個時段再跑），有東西要歸檔才跑。
				await store.recordArchiveSlot(projectId, slot)
				if (!work.has(projectId)) continue
				const refused = await stateRefusal(projectId)
				const outcome = refused ? result('skipped', null, { reason: refused }) : await runLocated(projectId, located.branch, {})
				if (outcome.kind === 'failed' || outcome.kind === 'skipped') log.info(`specdesk: the review archive of project ${projectId} did not run (${outcome.reason ?? outcome.kind}); it runs again at its next off-peak hour.`)
			}
			catch (error) {
				log.warn(`specdesk: archiving the review threads of project ${projectId} failed; it runs again at its next off-peak hour: ${error instanceof Error ? error.message : String(error)}`)
			}
		}
	}

	/** 每個 UTC 整點看一次（每個專案的離峰時段不同，D291）。 */
	function schedule(): void {
		if (closed) return
		const next = Math.floor(now() / HOUR_MS) * HOUR_MS + HOUR_MS
		const delay = Math.min(Math.max(next - now(), 1000), 2 ** 31 - 1)
		timer = setTimeout(() => {
			timer = undefined
			running = runDue().finally(() => {
				running = undefined
				schedule()
			})
		}, delay)
		timer.unref?.()
	}

	return Object.freeze({
		runProject,
		archiveFinalizedThreads,
		runDue,
		isActiveClaim: (claim: string) => activeClaims.has(claim),
		cleanupObjects,
		start(ready?: Promise<void>) {
			if (timer !== undefined || closed) return
			void (ready ?? Promise.resolve()).then(async () => {
				// 啟動時把之前沒刪完的 blob 再刪一次（D297）：先 fetch，遠端的狀態（落地的不刪）是最新的；fetch 失敗時留給之後的歸檔。
				try {
					for (const projectId of new Set((await (await options.reviews()).doomedArchiveObjects()).map(item => item.projectId))) {
						if ((await options.fetchNow(projectId).catch(() => ({ fetched: false }))).fetched) await cleanupQuietly(projectId)
					}
				}
				catch (error) {
					log.warn(`specdesk: listing the review archive objects to remove at startup failed: ${error instanceof Error ? error.message : String(error)}`)
				}
				schedule()
			}, () => {})
		},
		async close() {
			closed = true
			if (timer !== undefined) clearTimeout(timer)
			timer = undefined
			await running
		},
	})
}
