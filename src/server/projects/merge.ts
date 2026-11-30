import { isUuidV7 } from '../../domain/uuid-v7'
import type { Diagnostic } from '../../domain/validation'
import { validateAccessPresetsFile } from '../../domain/access-presets/schema'
import { diagnostics as log } from '../../logging/diagnostics'
import { WORKSPACE_LAYOUT } from '../../persistence/paths'
import type { AuditActor } from '../../platform/accounts/audit'
import type { ApprovalEvaluation } from '../../platform/change-sets/approvals'
import { MERGE_PUSH_ATTEMPTS, MergeError, pushRejectedGuidance, type MergeRestrictionCode } from '../../platform/change-sets/merge'
import { ChangeSetError, type ChangeSetRecord, type ChangeSetStore } from '../../platform/change-sets/store'
import { signMergeMessage, verifyMergeMessage } from '../../platform/change-sets/signature'
import { formatMergeMessage, parseMergeMessage, type TrailerIdentity, type Via } from '../../platform/change-sets/trailers'
import { ChangeSetGitError, changedPaths, commitTreeParentsMessage, isCommitId, isSymbolicRef, readCommittedFile, resolveCommit, SERVICE_COMMIT_IDENTITY, updateRefs } from '../../platform/git/change-sets'
import { gitTemporaryDirectory, withGitSession, type GitCredentialMaterial, type GitSession, type GitSessionOptions } from '../../platform/git/isolated-git'
import { checkedOutBranch, commitsMentioning, createSquashCommit, pushToBranch, remoteBranchCommit, resetCheckoutKeep } from '../../platform/git/merge'
import type { GitFailure } from '../../platform/git/operations'
import { ProjectError, type ProjectActor, type ProjectService } from '../../platform/projects/service'
import { projectRefusal, ProjectStateError, type ProjectOperation } from '../../platform/projects/state'
import type { TokenService } from '../../platform/projects/tokens'
import type { BackupSigner } from '../../platform/secret-key'
import { holdsConnectionStamp, type ProjectRepositoryStore, type RepositoryRecord } from '../../platform/repositories/store'
import { matchesAnyBranchPattern } from '../../platform/workspace/branch-patterns'
import type { ApprovalService } from './approvals'
import { changeSetView, type ChangeSetService, type ChangeSetView } from './change-sets'
import { CREDENTIAL_FAILURES, type FetchOutcome } from './fetcher'
import type { ProjectGitLock } from './git-lock'
import { projectDataLayout } from './layout'
import { nextOrder } from './ordering'
import type { ProjectRuntimeRegistry } from './registry'
import { parseStoredRemote, type RemoteParseContext } from './setup'
import type { WorkspaceSettingsService } from './workspace-settings'
import type { ProjectWriteGate } from './write-gate'

/**
 * 變更集的 merge（P0-13；23 §5、§6，22 §2、§3、§4、§4.1，29 §7、§8；D22、D24、D86、D127、D128、D129、D182、D183、D185、D187、
 * D197、D202、D206）。
 *
 * **誰能 merge**（22 §1.1、§1.2、§2）：有 `changeset.merge` 的成員在 Workbench（session），或帶這個權限的個人 token 透過 API；
 * Agent token 一律不行（`merge.agent_token`），MCP 也不提供 merge 的工具。權限每次重新計算（token 用 `recheck`，政策禁止個人
 * token 帶不能授予 Agent token 的權限時它就沒有 `changeset.merge`），在變更集的鎖和寫入閘門裡再檢查一次。
 *
 * **鎖的順序**：變更集的鎖（D182：merge 期間寫入、改目標、放棄、核准一律等待）→ 目標分支的佇列（22 §3：同一個目標分支上的
 * merge 一律排隊；23 §5 第 6 點：之後的系統歸檔、分支合併也排進同一個佇列，{@link MergeService.withTargetQueue}）→ 寫入閘門
 * （封存之後沒有 merge 落地）→ 專案的 git 鎖（只在 git 操作的那一段）。merge 前的 fetch（`fetchNow`）在寫入閘門**外面**：fetch
 * 之後的同步要拿寫入閘門，排在等待中的封存後面，在閘門裡 fetch 會互相等待。fetch 之後的同步遇到被持有的變更集會跳過。
 *
 * **步驟**（23 §5 第 2 點），每一次嘗試：
 * 1. fetch（`fetchNow`，和定期的 fetch 排隊）；失敗時不 merge（`merge.fetch_failed`）。
 * 2. 照剛 fetch 的遠端確定（{@link settle}）：目標分支上已經有這個變更集簽章驗得過的 merge（D216；上一次結果不明，或資料庫比遠端
 *    舊）就標成已 merge、不再 push（不會 merge 兩次）。結果不明的紀錄還在（這次 fetch 判定不了）就不 merge（記下 commit 時拒絕，`change_set.merge_pending`）。
 * 3. 同步到最新的目標分支（`syncHeld`，D133、D176）；有衝突就停止（合併前的限制）。
 * 4. 合併前的限制（22 §3，第 0 階段生效的部分，D187；`src/platform/change-sets/merge.ts` 的表格），全部沒通過的項目一次回傳
 *    （`merge.restrictions`），記成「退回」（`change_set.merge_refused`，D206）。
 * 5. squash commit（D86）：樹是同步之後的變更集 head，唯一的 parent 是目標分支目前的 commit，author 和 committer 是 bot 的身分
 *    （G0 設定的 `botIdentity`，預設 `specdesk <specdesk@specdesk.invalid>`；D27、D128、D217），訊息帶 trailer（22 §4.1、D128、
 *    D129：寫入的人、merge 當下還有效的核准人、執行的人；用個人 token 時是 `via personal-token:<id>`），最後一行是服務的 HMAC 簽章
 *    （`Specdesk-Signature`，D216，`SecretKeyring.changeSetMerges`）。trailer 在關閉變更集之前寫，關閉會刪掉核准。
 * 6. push 之前在資料庫記下這個 commit（`merge_pending_commit`），再 push（只在目標分支還是 parent 時更新，`--force-with-lease`）。
 *    被拒絕時看遠端的目標分支（D183）：
 *    - 遠端已經是這個 commit：push 其實成功了；
 *    - 遠端換了別的 commit（non-fast-forward，例如同時有程式碼 PR merge 進來；也可能這次 push 其實落地了、之後又有人推）：紀錄
 *      留著，從步驟 1 再做一次，下一輪 fetch 之後照簽章確定；最多 push {@link MERGE_PUSH_ATTEMPTS} 次，之後回應 `merge.target_moving`；
 *    - 遠端沒有動、git 回報拒絕（`! [remote rejected]`，已經通過認證）：權限或分支保護（D24），不重試，回應 `merge.push_rejected`
 *      和設定指引（23 §2 第 2 點、§7.1）；
 *    - 認證失敗（D119、D202：認證、找不到 repo、主機金鑰改變；沒有連上 receive-pack）：照 fetch 的條件把專案標成認證失效，回應
 *      `project.credentials_invalid`；
 *    - 連線中斷這類：遠端沒有動就清掉紀錄、回應 `merge.push_failed`（可以再試）；連遠端都讀不到時結果不明，紀錄留著，下一次
 *      fetch 照遠端 Git 確定（`change_set.merge_unconfirmed`）。這段期間變更集不接受改變（`change_set.merge_pending`）。
 *    確定沒有 push 上去的拒絕都清掉紀錄、記成「退回」。
 * 7. push 成功：標成已 merge（`change_set.merged`，同一個交易刪掉衝突和核准）；本機的遠端追蹤分支移到新的 commit，Workspace 設定
 *    重新讀（`invalidate`）；目標是專案預設分支、專案還未初始化時轉成正常（初始化變更集，29 §8、D181）；clone 的主要 worktree
 *    跟上遠端（{@link resetCheckout}）。最後（離開目標分支的佇列之後）刪掉變更集在本機的 worktree 和 ref，以及遠端的備份（D87）。
 *
 * **崩潰和不一致**（23 §5 第 5 點，D183：以遠端 Git 為準）：服務啟動時（{@link MergeService.recoverOnStartup}）和每次 fetch 之後
 * （{@link MergeService.afterFetch}，在同步之前），每個開啟中的變更集照遠端確定：目標分支上有它簽章驗得過的 merge（D216，Kind、ID、
 * 目標分支都對得上）就標成已 merge、做步驟 7，資料庫比遠端舊、沒有任何紀錄時也一樣；結果不明的紀錄只在 fetch 是那次 push 結束
 * 之後才開始的時候，才用「目標分支上沒有」清掉（push 開始前或進行中讀到的遠端不能拿來判定沒有落地，23 §5 第 5 點〔推得：D183〕）。squash commit 不寫進本機的
 * 分支，push 成功之後才移動本機的遠端追蹤分支，所以「本機 commit 了但沒 push 成功的 merge」不會留在任何 ref 上。每次 fetch
 * 之後 clone 的主要 worktree 也跟上遠端（本機的目標分支重設成遠端的位置）。
 *
 * **自稱已 merge**（D216）：目標分支上自稱是某個開啟中變更集的 merge（Kind、ID、目標分支都對得上），簽章卻驗不過時，**不**把
 * 變更集標成已 merge（有 push 權限的人就能寫這種 commit，標成已 merge 會刪掉變更集在本機和遠端備份裡還沒 merge 的內容），記一筆
 * `change_set.merge_claim_unverified`、記在變更集上（`merge_claim_commit`）讓 Workbench 標出，並擋住這個變更集的 merge
 * （`merge.claimed`），交給人處理。目前人能做的是放棄變更集；「看過之後解除」的動作 RFC 沒有定義（P0-13 的回報）。
 *
 * **專案狀態**（29 §8、D197、D185）：`changeset.merge`（未初始化也開放，給初始化變更集；封存和認證失效時拒絕）。封存流程先
 * 停止接受新的 merge（{@link MergeService.stopMerges}，`merge.stopped`），再等佇列清空（{@link MergeService.drainMergeQueue}）。
 * 刪除中的專案找不到。
 */

export type MergeServiceOptions = Readonly<{
	projects: () => Promise<ProjectService>
	repositories: () => Promise<ProjectRepositoryStore>
	changeSets: () => Promise<ChangeSetStore>
	tokens?: () => Promise<TokenService>
	changeSetService: () => ChangeSetService
	approvals: () => ApprovalService
	workspaceSettings: () => WorkspaceSettingsService
	registry: () => ProjectRuntimeRegistry
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	writeGate: ProjectWriteGate
	gitLock: ProjectGitLock
	allowLocalRemotes?: boolean
	git?: GitSessionOptions
	/** merge 前的 fetch（`fetcher.fetchNow`；它之後會呼叫 {@link MergeService.afterFetch} 和變更集的同步）。 */
	fetchNow: (projectId: string) => Promise<FetchOutcome>
	/** 最近一次成功的 fetch 開始時的先後順序（`fetcher.fetchOrder`）。 */
	fetchOrder: (projectId: string) => number | undefined
	/** 簽 squash commit、驗證目標分支上的 merge 的金鑰（`SPECDESK_SECRET_KEY` 導出的子金鑰，D216；驗證接受目前和舊的金鑰）。 */
	mergeSigner: () => BackupSigner
	/** 測試用：在資料庫記下要 push 的 commit 之後、push 之前（丟出錯誤模擬崩潰）。 */
	afterRecordPending?: (changeSetId: string, commit: string) => Promise<void>
	/** 測試用：每一次 push 之前（例如讓遠端在這時候前進）。 */
	beforePush?: (changeSetId: string, attempt: number) => Promise<void>
	/** 測試用：push 成功之後、標成已 merge 之前（丟出錯誤模擬崩潰）。 */
	afterPush?: (changeSetId: string, commit: string) => Promise<void>
}>

export type MergeResult = Readonly<{
	changeSet: ChangeSetView
	/** 目標分支上的 squash commit。 */
	commit: string
	/** true：這次沒有 push，是照遠端 Git 確認了上一次結果不明的 merge（23 §5 第 5 點）。 */
	recovered: boolean
}>

export type MergeService = Readonly<{
	merge(idOrSlug: string, id: string, actor: ProjectActor): Promise<MergeResult>
	/** 每次 fetch 之後（在變更集的同步之前）：照遠端 Git 確定還沒確定的 merge，找出自稱的 merge，主要 worktree 跟上遠端。 */
	afterFetch(projectId: string, info?: Readonly<{ order: number }>): Promise<void>
	/** 服務啟動時：照本機最近一次 fetch 的結果確定還沒確定的 merge，再各 fetch 一次確定剩下的。 */
	recoverOnStartup(): Promise<void>
	/**
	 * 解除自稱的 merge（D218）：建立者或有 `changeset.merge` 的人（session 或個人 token，Agent token 一律不行）看過 `commit`、確認不是
	 * 這個變更集的 merge 之後，清掉標記、恢復可以 merge，記進操作紀錄。`commit` 要是目前標記的那一個（CAS）。
	 */
	dismissClaim(idOrSlug: string, id: string, input: Readonly<{ commit: unknown }>, actor: ProjectActor): Promise<ChangeSetView>
	/** 封存流程（D185）：停止接受新的 merge。 */
	stopMerges(projectId: string): void
	resumeMerges(projectId: string): void
	/** 封存流程（D185）：等這個專案進行中和排隊中的 merge 結束。 */
	drainMergeQueue(projectId: string): Promise<void>
	/**
	 * 在目標分支的佇列裡執行（22 §3、23 §5 第 6 點）：之後 Review 歸檔的系統 merge（D74，第 1 階段）和分支合併（P0-14）用它，
	 * 和變更集的 merge 依序執行。呼叫端照「變更集的鎖 → 這個佇列 → 寫入閘門 → git 鎖」的順序取得。
	 */
	withTargetQueue<T>(projectId: string, branch: string, run: () => Promise<T>): Promise<T>
}>

/** 崩潰復原時，目標分支上最多看幾個提到變更集 ID 的 commit（每一個都驗簽章）。 */
const CLAIM_SCAN_LIMIT = 200

type Merger = Readonly<{ identity: TrailerIdentity; tokenType: 'agent' | 'personal' | null; permissions: readonly string[]; audit: AuditActor }>

type AttemptOutcome =
	| Readonly<{ kind: 'done'; result: MergeResult; target: string }>
	| Readonly<{ kind: 'retry' }>

class Queue {
	readonly #chains = new Map<string, Promise<unknown>>()

	run<T>(key: string, work: () => Promise<T>): Promise<T> {
		const previous = this.#chains.get(key) ?? Promise.resolve()
		const current = previous.catch(() => undefined).then(work)
		this.#chains.set(key, current)
		void current.finally(() => { if (this.#chains.get(key) === current) this.#chains.delete(key) }).catch(() => {})
		return current
	}
}

export function createMergeService(options: MergeServiceOptions): MergeService {
	const remoteContext: RemoteParseContext = { allowInsecureHttp: options.git?.allowInsecureHttp === true, allowLocal: options.allowLocalRemotes === true, dataDirectory: options.dataDirectory }
	const queue = new Queue()
	/** 封存流程停止了 merge 的專案（次數：同一個專案同時有兩個封存請求時，各自結束不會清掉對方的）。 */
	const stopped = new Map<string, number>()
	/** 進行中和排隊中的 merge（封存等它們結束）。 */
	const inflight = new Map<string, Set<Promise<unknown>>>()
	const notFound = () => new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
	const layoutOf = (projectId: string) => projectDataLayout(options.dataDirectory, projectId)
	/** 這個程序裡每個變更集最近一次 push 結束（包括失敗、崩潰前丟出錯誤）時取的先後順序：之後才開始的 fetch 才能判定沒有落地。 */
	const pushEnded = new Map<string, number>()
	/** 這個程序記下的 squash commit（沒有在這裡面的結果不明紀錄是之前的程序留下的）。 */
	const recordedHere = new Set<string>()
	const queueKey = (projectId: string, branch: string) => `${projectId}\u0000${branch}`

	async function gitOptions(): Promise<GitSessionOptions> {
		return { ...options.git, temporaryDirectory: options.git?.temporaryDirectory ?? await gitTemporaryDirectory(options.dataDirectory) }
	}

	/** git session；本機的 git 失敗變成 `change_set.git_failed`（輸出只寫進 log）。 */
	async function session<T>(material: GitCredentialMaterial, work: (session: GitSession) => Promise<T>): Promise<T> {
		try {
			return await withGitSession(material, work, await gitOptions())
		}
		catch (error) {
			if (error instanceof ChangeSetGitError) {
				log.warn(`specdesk: a merge git operation failed (${error.failure}): ${error.detail}`)
				throw new ChangeSetError('change_set.git_failed', `${error.message} Nothing was merged; try again.`)
			}
			throw error
		}
	}

	/** 只讀本機 clone 的 git 操作（在 git 鎖的共用區段，和重新 clone 協調）。 */
	function local<T>(projectId: string, work: (session: GitSession) => Promise<T>): Promise<T> {
		return options.gitLock.shared(projectId, () => session({ kind: 'none' }, work))
	}

	async function assertState(projectId: string, operation: ProjectOperation): Promise<void> {
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted) throw notFound()
		const refusal = projectRefusal(state, operation)
		if (refusal) throw new ProjectStateError(refusal)
	}

	async function requireRepository(projectId: string): Promise<RepositoryRecord> {
		const record = await (await options.repositories()).repository(projectId)
		if (!record) throw new ProjectStateError({ code: 'project.not_configured', operation: 'changeset.merge', message: 'The project is not set up yet: its repository is not connected (G0).' })
		return record
	}

	async function requireOpen(projectId: string, id: string): Promise<ChangeSetRecord> {
		const record = isUuidV7(id) ? await (await options.changeSets()).get(projectId, id) : undefined
		if (!record) throw new ChangeSetError('change_set.not_found', `No change set ${JSON.stringify(id)} in this project.`)
		if (record.state !== 'open') throw new ChangeSetError('change_set.closed', `The change set is ${record.state}; only an open change set can be merged.`)
		return record
	}

	/**
	 * 執行 merge 的人和他現在的權限（每次讀資料庫；token 重新計算，22 §1.2）。不是成員、token 不屬於這個專案或已經失效時當成
	 * 找不到專案。Agent token 一律拒絕；沒有 `changeset.merge` 時 `auth.scope_denied`。
	 */
	async function resolveMerger(projectId: string, actor: ProjectActor): Promise<Merger> {
		const merger = await resolveActor(projectId, actor)
		if (merger.tokenType === 'agent') throw new MergeError('merge.agent_token', 'Agent tokens cannot merge change sets (22 §1.2). Merge in the Workbench, or with a personal token through the API.')
		if (!merger.permissions.includes('changeset.merge'))
			throw new ProjectError('auth.scope_denied', 'Merging a change set needs `changeset.merge` in this project (22 §1.1).', { requiredKeys: ['changeset.merge'] })
		return merger
	}

	/** 操作的人和他現在在這個專案的權限（每次讀資料庫；token 重新計算）；不是成員或 token 失效時當成找不到專案。 */
	async function resolveActor(projectId: string, actor: ProjectActor): Promise<Merger> {
		if (actor.kind !== 'account') throw notFound()
		let merger: Merger
		if (actor.via) {
			if (actor.via.projectId !== projectId || !options.tokens) throw notFound()
			const checked = await (await options.tokens()).recheck(actor.via.tokenId, projectId)
			if (!checked.ok) throw notFound()
			const identity = checked.identity
			const via: Via = `${identity.type}-token:${identity.tokenId}`
			merger = { identity: { accountId: identity.account.id, displayName: identity.account.displayName, via }, tokenType: identity.type, permissions: identity.permissions, audit: actor }
		}
		else {
			const membership = await (await options.projects()).membership(projectId, actor.accountId)
			if (!membership) throw notFound()
			const displayName = await (await options.changeSets()).accountDisplayName(actor.accountId) ?? actor.accountId
			merger = { identity: { accountId: actor.accountId, displayName, via: '' }, tokenType: null, permissions: membership.permissions, audit: actor }
		}
		return merger
	}

	function track<T>(projectId: string, work: Promise<T>): Promise<T> {
		let set = inflight.get(projectId)
		if (!set) {
			set = new Set()
			inflight.set(projectId, set)
		}
		const entry = work.then(() => undefined, () => undefined)
		set.add(entry)
		void entry.finally(() => {
			set.delete(entry)
			if (set.size === 0 && inflight.get(projectId) === set) inflight.delete(projectId)
		})
		return work
	}

	// ---- merge ----

	async function merge(idOrSlug: string, id: string, actor: ProjectActor): Promise<MergeResult> {
		const project = await (await options.projects()).findProject(idOrSlug)
		if (!project) throw notFound()
		const projectId = project.id
		await resolveMerger(projectId, actor)
		await assertState(projectId, 'changeset.merge')
		if (!isUuidV7(id)) throw new ChangeSetError('change_set.not_found', `No change set ${JSON.stringify(id)} in this project.`)
		if ((stopped.get(projectId) ?? 0) > 0) throw new MergeError('merge.stopped', 'The project is being archived, so it accepts no new merges (D185).')
		const changeSets = options.changeSetService()
		return track(projectId, changeSets.withChangeSetLock(projectId, id, async () => {
			const record = await requireOpen(projectId, id)
			const outcome = await queue.run(queueKey(projectId, record.targetBranch), () => mergeQueued(projectId, id, actor))
			// 清理在離開目標分支的佇列之後（刪遠端的備份要連線，不讓下一個 merge 等它），仍然持有變更集的鎖。
			await changeSets.cleanupMergedHeld(projectId, id)
			return outcome
		}))
	}

	/** 在變更集的鎖和目標分支的佇列裡：fetch、確定上一次的結果、同步、檢查、push，non-fast-forward 時重做（有上限）。 */
	async function mergeQueued(projectId: string, id: string, actor: ProjectActor): Promise<MergeResult> {
		for (let attempt = 1; ; attempt++) {
			await assertState(projectId, 'changeset.merge')
			const fetched = await options.fetchNow(projectId)
			if (!fetched.fetched) {
				// 例如認證剛失效、專案剛封存：先回應狀態的拒絕。
				await assertState(projectId, 'changeset.merge')
				throw new MergeError('merge.fetch_failed', 'Fetching the repository before the merge failed, so nothing was merged (23 §2: a merge always fetches first); try again later.', { failure: fetched.reason })
			}
			const outcome = await options.writeGate.shared(projectId, () => attemptOnce(projectId, id, actor, attempt, options.fetchOrder(projectId)))
			if (outcome.kind === 'done') {
				await afterLanded(projectId, outcome.target)
				return outcome.result
			}
		}
	}

	async function attemptOnce(projectId: string, id: string, actor: ProjectActor, attempt: number, fetchOrder: number | undefined): Promise<AttemptOutcome> {
		await assertState(projectId, 'changeset.merge')
		const merger = await resolveMerger(projectId, actor)
		const store = await options.changeSets()
		let record = await requireOpen(projectId, id)
		// 先照剛 fetch 的遠端確定：目標分支上已經有這個變更集簽章驗得過的 merge（上一次結果不明、或資料庫比遠端舊）就不再 push
		// （D216）；結果不明的紀錄只用這次 fetch（在上一次 push 結束之後才開始）確定沒有落地時清掉。
		const settled = await settle(projectId, record, fetchOrder)
		if (settled.merged) return { kind: 'done', result: { changeSet: await viewOf(settled.merged), commit: settled.merged.mergedCommit!, recovered: true }, target: settled.merged.targetBranch }
		record = await requireOpen(projectId, id)
		if (attempt > MERGE_PUSH_ATTEMPTS) {
			// non-fast-forward 重試到上限（這一輪只用來確定上一次 push 的結果）。
			await store.recordMergeRefused(projectId, id, { reason: 'non_fast_forward', attempts: MERGE_PUSH_ATTEMPTS, sequence: record.writeSequence }, merger.audit)
			throw new MergeError('merge.target_moving', `${record.targetBranch} kept moving while the merge was pushed (${MERGE_PUSH_ATTEMPTS} attempts), so nothing was merged; try again.`)
		}
		await options.changeSetService().syncHeld(projectId, id, merger.audit)
		record = await requireOpen(projectId, id)
		const repository = await requireRepository(projectId)
		const checked = await restrictions(projectId, record, repository)
		if (checked.diagnostics.length > 0) {
			await store.recordMergeRefused(projectId, id, { reason: 'restrictions', codes: [...new Set(checked.diagnostics.map(item => item.code))], sequence: record.writeSequence }, merger.audit)
			throw new MergeError('merge.restrictions', `The change set cannot be merged yet: ${checked.diagnostics.filter(item => item.code.startsWith('merge.')).map(item => item.message).join(' ')}`, { diagnostics: checked.diagnostics })
		}
		// 遠端的連線在記下 commit 之前準備好：解析不了遠端或認證時什麼都不記。
		const repositories = await options.repositories()
		const stamp = await repositories.connectionStamp(projectId)
		const remote = parseStoredRemote(repository, remoteContext)
		const material = await repositories.credentialMaterial(projectId, repository)
		const target = { url: remote.gitUrl, local: remote.local }
		const authors = await store.authors(id)
		const message = formatMergeMessage({
			title: record.title,
			changeSetId: id,
			targetBranch: record.targetBranch,
			authors: authors.map(author => ({ accountId: author.accountId, displayName: author.displayName, via: author.via })),
			approvedBy: checked.evaluation.approvedBy,
			mergedBy: merger.identity,
		})
		const clone = layoutOf(projectId).clone
		const signer = options.mergeSigner()
		const commit = await local(projectId, s => createSquashCommit(s, clone, { treeOf: record.headCommit, parent: record.baseCommit, message: (tree, parents) => signMergeMessage(signer, message, tree, parents), identity: repository.botIdentity ?? SERVICE_COMMIT_IDENTITY }))
		recordedHere.add(commit)
		await store.setMergePending(projectId, id, { commit, target: record.targetBranch, expected: { writeSequence: record.writeSequence, targetGeneration: record.targetGeneration, headCommit: record.headCommit, baseCommit: record.baseCommit } })
		// 從這裡到這次嘗試結束之前讀到的遠端狀態，都不能拿來判定這次 push 沒有落地（23 §5 第 5 點〔推得：D183〕）。
		try {
			return await pushRecorded(projectId, record, commit, { checked, merger, stamp, material, target, attempt })
		}
		finally {
			pushEnded.set(id, nextOrder())
		}
	}

	/** 記下 commit 之後：push，照結果標成已 merge 或判斷是哪一種拒絕。 */
	async function pushRecorded(projectId: string, record: ChangeSetRecord, commit: string, context: Readonly<{ checked: Readonly<{ evaluation: ApprovalEvaluation }>; merger: Merger; stamp: Awaited<ReturnType<ProjectRepositoryStore['connectionStamp']>>; material: GitCredentialMaterial; target: Readonly<{ url: string; local: boolean }>; attempt: number }>): Promise<AttemptOutcome> {
		const { checked, merger, stamp, material, target, attempt } = context
		const id = record.id
		const store = await options.changeSets()
		const clone = layoutOf(projectId).clone
		await options.afterRecordPending?.(id, commit)
		await options.beforePush?.(id, attempt)
		const pushed = await options.gitLock.shared(projectId, () => session(material, async (s) => {
			const result = await pushToBranch(s, clone, target, commit, record.targetBranch, record.baseCommit)
			if (result.ok) return { landed: true as const }
			if ((CREDENTIAL_FAILURES as readonly string[]).includes(result.failure)) return { landed: false as const, failure: result, remote: undefined }
			return { landed: false as const, failure: result, remote: await remoteBranchCommit(s, clone, target, record.targetBranch) }
		}))
		const approvers = [...new Set(checked.evaluation.approvedBy.map(entry => entry.identity.accountId))]
		const landed = pushed.landed || (pushed.remote?.ok === true && pushed.remote.commit === commit)
		if (landed) {
			await options.afterPush?.(id, commit)
			const merged = await store.markMerged(projectId, id, { commit, recovered: false, details: { approvers, mergedBy: merger.identity.accountId, attempt } }, merger.audit)
			await moveTrackingRef(projectId, record.targetBranch, record.baseCommit, commit)
			return { kind: 'done', result: { changeSet: await viewOf(merged), commit, recovered: false }, target: record.targetBranch }
		}
		return refused(projectId, record, commit, pushed.failure, pushed.remote, { stamp, attempt, actor: merger.audit })
	}

	/** push 沒有成功時，照遠端的目標分支判斷是哪一種拒絕（D183）。 */
	async function refused(projectId: string, record: ChangeSetRecord, commit: string, failure: GitFailure, remote: Awaited<ReturnType<typeof remoteBranchCommit>> | undefined, context: Readonly<{ stamp: Awaited<ReturnType<ProjectRepositoryStore['connectionStamp']>>; attempt: number; actor: AuditActor }>): Promise<AttemptOutcome> {
		const store = await options.changeSets()
		const id = record.id
		const branch = record.targetBranch
		log.warn(`specdesk: pushing the merge of change set ${id} to ${branch} failed (${failure.failure}): ${failure.detail}`)
		const credentials = async (failed: GitFailure): Promise<boolean> => {
			if (!(CREDENTIAL_FAILURES as readonly string[]).includes(failed.failure) || !context.stamp) return false
			try {
				return await (await options.projects()).markCredentialsFailedIf(projectId, { kind: 'system' }, (trx, projectRow) => holdsConnectionStamp(trx, projectRow, context.stamp!), failed.failure) !== undefined
			}
			catch (error) {
				log.warn(`specdesk: could not mark the credentials of project ${projectId} as failed: ${error instanceof Error ? error.message : String(error)}`)
				return true
			}
		}
		const refuse = async (reason: string, details: Record<string, string | number> = {}) => {
			await store.clearMergePending(projectId, id, commit)
			await store.recordMergeRefused(projectId, id, { reason, failure: failure.failure, sequence: record.writeSequence, ...details }, context.actor)
		}
		// 認證失敗（D119、D202）：沒有連上就被拒絕，沒有 push 上去。
		if (remote === undefined) {
			await refuse('credentials')
			const marked = await credentials(failure)
			throw new ProjectStateError({ code: 'project.credentials_invalid', operation: 'changeset.merge', message: marked ? 'The Git host refused the project\'s credentials, so the project is marked as having failed credentials and nothing was merged; a project administrator updates them to resume.' : 'The Git host refused the project\'s credentials, so nothing was merged.' })
		}
		if (!remote.ok) {
			// 連遠端都讀不到：不知道 push 有沒有進去，紀錄留著，下一次 fetch 確定（23 §5 第 5 點）。
			await store.recordMergeUnconfirmed(projectId, id, { failure: failure.failure, commit, target: branch }, context.actor)
			if (await credentials(remote)) throw new ProjectStateError({ code: 'project.credentials_invalid', operation: 'changeset.merge', message: 'The Git host refused the project\'s credentials after the push, so the merge result is settled once the credentials are updated and the repository is fetched again.' })
			throw new MergeError('merge.push_failed', `Pushing the merge to ${branch} failed and the Git host could not be read afterwards, so whether it landed is settled from the remote after the next fetch; the change set cannot change until then.`, { failure: failure.failure })
		}
		if (remote.commit === null) {
			await refuse('target_missing')
			throw new ChangeSetError('change_set.target_missing', `The branch ${branch} no longer exists on the remote, so nothing was merged.`)
		}
		if (remote.commit !== record.baseCommit) {
			// 遠端換了別的 commit：可能是 non-fast-forward，也可能這次 push 其實落地了、之後又有人推（遠端是它的後代）。紀錄留著，
			// 從 fetch 開始重做：下一輪 fetch 之後照簽章確定（落地了就標成已 merge），確定沒有才清掉、再試（有上限）。
			return { kind: 'retry' }
		}
		// 遠端沒有動：git 回報拒絕就是權限或分支保護（D24），不重試。
		if (failure.failure === 'rejected') {
			await refuse('push_rejected')
			throw new MergeError('merge.push_rejected', pushRejectedGuidance(branch), { failure: failure.failure })
		}
		await store.clearMergePending(projectId, id, commit)
		throw new MergeError('merge.push_failed', `Pushing the merge to ${branch} failed (${failure.failure}) and the branch did not move, so nothing was merged; try again.`, { failure: failure.failure })
	}

	async function viewOf(record: ChangeSetRecord): Promise<ChangeSetView> {
		return changeSetView(record, await (await options.changeSets()).conflicts(record.id))
	}

	// ---- 合併前的限制 ----

	function diagnostic(code: MergeRestrictionCode, message: string, path = '/'): Diagnostic {
		return { code, path, message }
	}

	/**
	 * 合併前的限制（22 §3「變更集 → 長期分支」，第 0 階段生效的部分，D187）。呼叫端持有變更集的鎖、在寫入閘門裡、已經同步，
	 * **不能**持有 git 鎖（讀 Workspace 設定和核准規則會拿共用區段）。回傳沒有通過的項目（空的就是全部通過）和核准的計算結果
	 * （trailer 的 `Approved-By`）。
	 */
	async function restrictions(projectId: string, record: ChangeSetRecord, repository: RepositoryRecord): Promise<Readonly<{ diagnostics: readonly Diagnostic[]; evaluation: ApprovalEvaluation }>> {
		const found: Diagnostic[] = []
		const store = await options.changeSets()
		const settings = options.workspaceSettings()
		if (record.mergeClaimCommit !== null) found.push(diagnostic('merge.claimed', `${record.targetBranch} has a commit ${record.mergeClaimCommit} that claims to be this change set's merge without a valid signature; someone has to look at it before this change set can be merged (D216).`))
		if (record.draft) found.push(diagnostic('merge.draft', 'The change set is still a draft; its author marks it ready for review first (D132, D145).'))
		const conflicts = await store.conflicts(record.id)
		for (const conflict of conflicts) found.push(diagnostic('merge.conflicts', `${conflict.path} has a conflict with the target branch; rewrite it on the target version or accept the target version first (D133, D176).`, `/conflicts/${conflict.path}`))
		// 方向和 schema 版本照目標分支上的版本（D166）；同步之後 base 就是目標分支目前的 commit。
		const defaultBranch = repository.defaultBranchOverride ?? repository.defaultBranch
		const targetRead = await settings.readAt(projectId, { commit: record.baseCommit })
		if (targetRead.state === 'absent') {
			// 目標分支還沒有 Workspace（初始化變更集）：允許的目標分支只有預設分支（23 §2 第 6 點），schema 檢查視為通過（D181）。
			if (record.targetBranch !== defaultBranch) found.push(diagnostic('merge.direction', `${record.targetBranch} has no Workspace yet, and before the Workspace exists the only allowed target is the default branch ${defaultBranch ?? '(unknown)'} (23 §2).`))
		}
		else if (targetRead.state === 'unsupported') {
			found.push(diagnostic('merge.target_schema', `The Workspace on ${record.targetBranch} is at another schema version; upgrade it first (D62).`))
		}
		else if (targetRead.state === 'valid') {
			if (!matchesAnyBranchPattern(targetRead.settings.branches.changeSetTargets, record.targetBranch))
				found.push(diagnostic('merge.direction', `${record.targetBranch} is not a branch change sets may be merged into on that branch's Workspace settings (${targetRead.settings.branches.changeSetTargets.join(', ')}; D28, D83).`))
		}
		else {
			found.push(diagnostic('merge.target_unreadable', `The Workspace settings on ${record.targetBranch} cannot be read (${targetRead.state.replace('_', ' ')}), so the merge direction and rules cannot be checked; fix them through a change set first.`))
		}
		// 核准規則（22 §2.1）：merge 當下的職責和權限；核准之後又寫入的核准不算（D182）。
		const evaluation = await options.approvals().evaluateForMerge(projectId, record.id)
		if (!evaluation.satisfied) {
			found.push(diagnostic('merge.approvals', 'The approval rules are not met yet (D124).'))
			for (const item of evaluation.diagnostics.filter(entry => entry.severity === 'error')) found.push({ code: item.code, path: item.path ?? (item.category ? `/categories/${item.category}` : '/'), message: item.message })
		}
		const workspacePath = repository.workspacePath
		const clone = layoutOf(projectId).clone
		const diff = await local(projectId, async s => ({
			all: await changedPaths(s, clone, record.baseCommit, record.headCommit, undefined),
			presets: await readCommittedFile(s, clone, record.headCommit, `${workspacePath}/${WORKSPACE_LAYOUT.accessPresetsPath}`, 1024 * 1024),
		}))
		const outside = diff.all.filter(path => !path.startsWith(`${workspacePath}/`))
		const inside = diff.all.filter(path => path.startsWith(`${workspacePath}/`))
		if (outside.length > 0) found.push(diagnostic('merge.outside_workspace', `The change set changes files outside the Workspace folder (${outside.slice(0, 5).join(', ')}), which specdesk never merges (D70).`))
		if (inside.length === 0) found.push(diagnostic('merge.empty', 'The change set changes nothing in the Workspace, so there is nothing to merge.'))
		// merge 之後的結果（樹和同步之後的 head 相同）全部通過驗證（22 §3）：Workspace 設定和 Access presets 檔案，不論變更集有沒有改到
		// （目標分支上原本就壞掉的檔案也擋下，修正它的變更集照樣能 merge）。Access presets 檔案不在是正常的狀態（所有成員標成「自訂」），
		// 不算不合法。
		const resultRead = await settings.readAt(projectId, { commit: record.headCommit })
		if (resultRead.state === 'absent') found.push(diagnostic('merge.invalid_result', 'The result of the merge would have no Workspace.'))
		else if (resultRead.state !== 'valid') {
			const nested = 'diagnostics' in resultRead ? resultRead.diagnostics : []
			found.push(diagnostic('merge.invalid_result', `The Workspace settings in the result of the merge are not valid (${nested.slice(0, 3).map(item => `${item.code} ${item.path}`).join('; ') || resultRead.state}).`))
			for (const item of nested) found.push(item)
		}
		if (diff.presets !== null) {
			let parsed: unknown
			try { parsed = diff.presets.content === null ? undefined : JSON.parse(diff.presets.content) as unknown }
			catch { parsed = undefined }
			const validation = parsed === undefined ? undefined : validateAccessPresetsFile(parsed)
			if (!validation?.ok) {
				found.push(diagnostic('merge.invalid_result', `${WORKSPACE_LAYOUT.accessPresetsPath} in the result of the merge is not valid.`, `/${WORKSPACE_LAYOUT.accessPresetsPath}`))
				for (const item of validation && !validation.ok ? validation.diagnostics : []) found.push(item)
			}
		}
		return { diagnostics: found, evaluation }
	}

	// ---- push 之後 ----

	/** 本機的遠端追蹤分支移到剛推上去的 commit（只在它還是 parent 時；fetch 已經把它移到更新的位置時不動）。 */
	async function moveTrackingRef(projectId: string, branch: string, parent: string, commit: string): Promise<void> {
		try {
			await local(projectId, s => updateRefs(s, layoutOf(projectId).clone, [{ ref: `refs/remotes/origin/${branch}`, commit, expected: parent }]))
		}
		catch (error) {
			log.info(`specdesk: refs/remotes/origin/${branch} of project ${projectId} moved during the merge; the next fetch brings it up to date: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	/**
	 * merge 進目標分支之後（不持有 git 鎖）：Workspace 設定重新讀；目標是專案預設分支、專案還未初始化時轉成正常（29 §8、D181）；
	 * clone 的主要 worktree 跟上遠端。失敗只記 log（下一次 fetch 會再做）。
	 */
	async function afterLanded(projectId: string, branch: string): Promise<void> {
		const settings = options.workspaceSettings()
		settings.invalidate(projectId)
		try {
			const state = await (await options.projects()).projectState(projectId)
			const repository = await (await options.repositories()).repository(projectId)
			const defaultBranch = repository ? repository.defaultBranchOverride ?? repository.defaultBranch : null
			if (state?.phase === 'uninitialized' && branch === defaultBranch) await settings.detectInitialized(projectId)
		}
		catch (error) {
			log.warn(`specdesk: checking whether project ${projectId} became ready after a merge failed; the next fetch checks again: ${error instanceof Error ? error.message : String(error)}`)
		}
		await resetCheckout(projectId)
	}

	/**
	 * clone 的主要 worktree（還沒有依專案區分的路由讀的那一份）跟上遠端：checkout 的分支重設成遠端追蹤分支的位置（23 §5 第 5 點）。
	 * `reset --keep` 不丟掉沒有 commit 的修改；主要 worktree 的儲存引擎開著時在它的鎖裡做。失敗只記 log。
	 */
	async function resetCheckout(projectId: string): Promise<void> {
		const clone = layoutOf(projectId).clone
		try {
			await local(projectId, async (s) => {
				const branch = await checkedOutBranch(s, clone)
				if (branch === undefined) return
				const ref = `refs/remotes/origin/${branch}`
				if (await isSymbolicRef(s, clone, ref)) return
				const remote = await resolveCommit(s, clone, ref)
				if (remote === undefined || remote === await resolveCommit(s, clone, 'HEAD')) return
				const context = options.registry().peek(projectId)
				const reset = () => resetCheckoutKeep(s, clone, remote)
				const result = context ? await context.persistence.withLock(reset) : await reset()
				if (!result.ok) log.warn(`specdesk: the checkout of project ${projectId} could not follow ${ref} (${result.failure}); it keeps its local changes: ${result.detail}`)
			})
		}
		catch (error) {
			log.warn(`specdesk: could not bring the checkout of project ${projectId} up to date: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	// ---- 崩潰復原（23 §5 第 5 點、D216） ----

	/**
	 * 目標分支（最近一次 fetch 的遠端追蹤分支）整段歷史裡自稱是這個變更集 merge 的 commit，新的優先，最多看 {@link CLAIM_SCAN_LIMIT}
	 * 個：trailer 是 `Specdesk-Kind: change-set`、這個 ID、這個目標分支。不只看 `base..目標分支`：同步之後 base 會移到這些 commit
	 * 後面，還沒處理的自稱 merge 不能因此消失。簽章驗得過的是服務自己的 merge（`signed`，D216）；其他的是自稱已 merge（`claim`，
	 * 人還沒解除的最新那一個，D218）。
	 */
	async function findMerges(projectId: string, record: ChangeSetRecord): Promise<Readonly<{ signed?: string; claim?: string }>> {
		const clone = layoutOf(projectId).clone
		const signer = options.mergeSigner()
		return local(projectId, async (s) => {
			const ref = `refs/remotes/origin/${record.targetBranch}`
			const tip = await isSymbolicRef(s, clone, ref) ? undefined : await resolveCommit(s, clone, ref)
			if (tip === undefined) return {}
			const candidates = await commitsMentioning(s, clone, { to: tip, text: `Specdesk-Change-Set: ${record.id}`, limit: CLAIM_SCAN_LIMIT })
			let claim: string | undefined
			for (const candidate of candidates) {
				const parsed = parseMergeMessage(candidate.message)
				if (parsed?.changeSetId !== record.id || parsed.targetBranch !== record.targetBranch) continue
				const read = await commitTreeParentsMessage(s, clone, candidate.commit)
				if (verifyMergeMessage(signer, read.message, read.tree, read.parents)) return { signed: candidate.commit }
				// 人確認過不是這個變更集 merge 的（D218）不再算；新的自稱 merge 照樣算。
				if (!record.mergeClaimsDismissed.includes(candidate.commit)) claim ??= candidate.commit
			}
			return claim === undefined ? {} : { claim }
		})
	}

	/**
	 * 結果不明的 merge 可以用這次 fetch 判定「沒有落地」嗎：fetch 要在那次 push 結束之後才開始（23 §5 第 5 點〔推得：D183〕：push
	 * 開始前、或進行中讀到的遠端狀態不能拿來判定）。push 是這個程序做的，就看它結束的時間；之前的程序留下的（崩潰），這個服務
	 * 啟動之後開始的 fetch 都在它之後。
	 */
	function fetchSettles(record: ChangeSetRecord, fetchOrder: number | undefined): boolean {
		if (fetchOrder === undefined || record.mergePending === null) return false
		// 之前的程序（崩潰）留下的紀錄：這個程序裡的 fetch 都在它之後。
		if (!recordedHere.has(record.mergePending.commit)) return true
		const ended = pushEnded.get(record.id)
		return ended !== undefined && fetchOrder > ended
	}

	/**
	 * 照遠端 Git 確定一個開啟中的變更集的 merge 狀態（呼叫端持有變更集的鎖）：
	 * - 目標分支上有這個變更集簽章驗得過的 merge（D216）：標成已 merge（`recovered`），不論資料庫有沒有結果不明的紀錄（資料庫比
	 *   遠端舊時也認得出來）；
	 * - 只有自稱的 merge（簽章驗不過）：不關掉變更集，記下來（`merge_claim_commit`），擋住它的 merge，交給人處理；
	 * - 有結果不明的紀錄、目標分支上沒有它的 merge，而且這次 fetch 在那次 push 結束之後才開始（{@link fetchSettles}）：確定沒有落地，
	 *   清掉紀錄。
	 */
	async function settle(projectId: string, record: ChangeSetRecord, fetchOrder: number | undefined): Promise<Readonly<{ merged?: ChangeSetRecord; cleared?: boolean }>> {
		if (record.state !== 'open') return {}
		const found = await findMerges(projectId, record)
		const store = await options.changeSets()
		if (found.signed !== undefined) {
			const merged = await store.markMerged(projectId, record.id, { commit: found.signed, recovered: true }, { kind: 'system' })
			log.info(`specdesk: change set ${record.id} of project ${projectId} was already merged into ${record.targetBranch} as ${found.signed}; it is marked as merged (23 §5, D216).`)
			return { merged }
		}
		if (found.claim !== undefined && await store.recordMergeClaim(projectId, record.id, found.claim))
			log.warn(`specdesk: ${record.targetBranch} of project ${projectId} has a commit ${found.claim} that claims to be the merge of open change set ${record.id} without a valid signature; the change set stays open and cannot be merged until someone decides (D216).`)
		if (record.mergePending !== null && fetchSettles(record, fetchOrder)) {
			const cleared = await store.clearMergePending(projectId, record.id, record.mergePending.commit, 'not_on_target')
			if (cleared) log.info(`specdesk: the merge ${record.mergePending.commit} of change set ${record.id} never reached ${record.mergePending.target}; the change set stays open (23 §5).`)
			return { cleared }
		}
		return {}
	}

	/** 每次 fetch 之後（`fetchOrder` 是那次 fetch 開始時取的先後順序）和服務啟動時（沒有 fetch）：確定每個開啟中變更集的 merge 狀態。 */
	async function recover(projectId: string, fetchOrder: number | undefined): Promise<void> {
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted) return
		const store = await options.changeSets()
		const changeSets = options.changeSetService()
		for (const record of await store.list(projectId, ['open'])) {
			if (record.mergePending === null && fetchOrder === undefined) continue
			try {
				// 進行中的 merge 持有鎖：由它自己確定，這裡跳過。
				await changeSets.tryWithChangeSetLock(projectId, record.id, async () => {
					const current = await store.get(projectId, record.id)
					if (!current || current.state !== 'open') return
					const settled = await settle(projectId, current, fetchOrder)
					if (settled.merged) {
						await afterLanded(projectId, settled.merged.targetBranch)
						await changeSets.cleanupMergedHeld(projectId, record.id)
					}
				})
			}
			catch (error) {
				log.warn(`specdesk: settling the merge state of change set ${record.id} of project ${projectId} failed; it is retried after the next fetch: ${error instanceof Error ? error.message : String(error)}`)
			}
		}
		if (fetchOrder !== undefined) await resetCheckout(projectId)
	}

	/** 解除自稱的 merge（D218，{@link MergeService.dismissClaim}）。 */
	async function dismissClaim(idOrSlug: string, id: string, input: Readonly<{ commit: unknown }>, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await (await options.projects()).findProject(idOrSlug)
		if (!project) throw notFound()
		const projectId = project.id
		const authorize = async () => {
			const who = await resolveActor(projectId, actor)
			if (who.tokenType === 'agent') throw new MergeError('merge.agent_token', 'Agent tokens cannot dismiss a claimed merge (22 §1.2). Dismiss it in the Workbench, or with a personal token through the API.')
			return who
		}
		await authorize()
		const commit = typeof input.commit === 'string' ? input.commit : ''
		if (!isCommitId(commit)) throw new ChangeSetError('change_set.merge_claim_changed', 'Name the commit of the claimed merge you looked at (the full commit ID).')
		if (!isUuidV7(id)) throw new ChangeSetError('change_set.not_found', `No change set ${JSON.stringify(id)} in this project.`)
		const changeSets = options.changeSetService()
		return changeSets.withChangeSetLock(projectId, id, () => options.writeGate.shared(projectId, async () => {
			await assertState(projectId, 'changeset.manage')
			const who = await authorize()
			const record = await requireOpen(projectId, id)
			if (record.createdBy.accountId !== who.identity.accountId && !who.permissions.includes('changeset.merge'))
				throw new ProjectError('auth.scope_denied', 'Only the change set\'s creator or someone with `changeset.merge` dismisses a claimed merge (D218).', { requiredKeys: ['changeset.merge'] })
			const updated = await (await options.changeSets()).dismissMergeClaim(projectId, id, commit, who.audit)
			return viewOf(updated)
		}))
	}

	async function recoverOnStartup(): Promise<void> {
		let projects: readonly string[]
		try { projects = await (await options.changeSets()).projectsWithPendingMerges() }
		catch (error) {
			log.warn(`specdesk: could not list the merges to settle at startup: ${error instanceof Error ? error.message : String(error)}`)
			return
		}
		for (const projectId of projects) {
			await recover(projectId, undefined).catch((error: unknown) => log.warn(`specdesk: settling the merges of project ${projectId} at startup failed: ${error instanceof Error ? error.message : String(error)}`))
			// 剩下的照遠端確定：fetch 之後會呼叫 afterFetch。
			await options.fetchNow(projectId).catch((error: unknown) => log.warn(`specdesk: fetching project ${projectId} to settle its merges failed: ${error instanceof Error ? error.message : String(error)}`))
		}
	}

	return Object.freeze({
		merge,
		dismissClaim,
		afterFetch: (projectId: string, info?: Readonly<{ order: number }>) => recover(projectId, info?.order),
		recoverOnStartup,
		stopMerges(projectId: string) {
			stopped.set(projectId, (stopped.get(projectId) ?? 0) + 1)
		},
		resumeMerges(projectId: string) {
			const count = (stopped.get(projectId) ?? 0) - 1
			if (count > 0) stopped.set(projectId, count)
			else stopped.delete(projectId)
		},
		async drainMergeQueue(projectId: string) {
			for (;;) {
				const set = inflight.get(projectId)
				if (!set || set.size === 0) return
				await Promise.allSettled([...set])
			}
		},
		withTargetQueue: <T>(projectId: string, branch: string, run: () => Promise<T>) => queue.run(queueKey(projectId, branch), run),
	})
}

