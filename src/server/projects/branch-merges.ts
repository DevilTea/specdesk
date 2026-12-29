import { randomBytes } from 'node:crypto'

import { generateUuidV7 } from '../../domain/uuid-v7'
import type { Diagnostic } from '../../domain/validation'
import { diagnostics as log } from '../../logging/diagnostics'
import { isPersistenceBusyError } from '../../persistence/busy'
import type { AuditActor } from '../../platform/accounts/audit'
import { BranchMergeError, type BranchMergeRecord, type BranchMergeStore } from '../../platform/change-sets/branch-merges'
import { MERGE_PUSH_ATTEMPTS, pushDeniedGuidance, pushRejectedGuidance } from '../../platform/change-sets/merge'
import { ChangeSetError, type ChangeSetStore } from '../../platform/change-sets/store'
import { formatBranchMergeMessage, type TrailerIdentity, type Via } from '../../platform/change-sets/trailers'
import { combineWorkspace, createMergeCommit, fetchRemoteTag, findExternalCommits, gitMergeTree, insideWorkspace, mergeBases, mergeWorkspace, planResourceMerge, pushNewBranch, workspacePathBlocked, type ExternalCommitFound } from '../../platform/git/branch-merge'
import { ChangeSetGitError, containsCommit, deleteRef, isAncestor, isCommitId, isSymbolicRef, listRefs, listRemoteRefsUnder, resolveCommit, SERVICE_COMMIT_IDENTITY, updateRefs } from '../../platform/git/change-sets'
import { gitTemporaryDirectory, withGitSession, type GitCredentialMaterial, type GitSession, type GitSessionOptions } from '../../platform/git/isolated-git'
import { pushToBranch, remoteBranchCommit } from '../../platform/git/merge'
import type { GitFailure } from '../../platform/git/operations'
import { ProjectError, type ProjectActor, type ProjectService } from '../../platform/projects/service'
import { projectRefusal, ProjectStateError, type ProjectOperation } from '../../platform/projects/state'
import type { TokenService } from '../../platform/projects/tokens'
import { holdsConnectionStamp, normalizeBranchName, RepositoryError, type ProjectRepositoryStore, type RepositoryRecord } from '../../platform/repositories/store'
import type { BackupSigner } from '../../platform/secret-key'
import { branchMergeDirection } from '../../platform/workspace/branch-model'
import { matchesAnyBranchPattern } from '../../platform/workspace/branch-patterns'
import type { ValidationDiagnostic, WorkspaceIndexConfig } from '../../platform/derived-index/index'
import { checkMergeCommits } from '../../platform/derived-index/merge-check'
import type { DecisionBinding } from '../../platform/reviews/decision-binding'
import { PRODUCT_IMPACT_POLICY } from '../../product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import { checksPendingText, checksUnavailableText, openCheckDiagnostics, contradictionNodes, waivedContradictions, workspaceValidationDiagnostics, type OpenChecks } from './workspace-validation'
import { releaseClaims } from '../../platform/semantic/claim-runner'
import type { ChangeSetService, ChangeSetView } from './change-sets'
import { CREDENTIAL_FAILURES, fetchFailureCategory, fetchFailureText, type FetchOutcome } from './fetcher'
import type { ProjectGitLock } from './git-lock'
import { projectDataLayout } from './layout'
import { explicitRejection, type MergeService } from './merge'
import { parseStoredRemote, type RemoteParseContext } from './setup'
import type { WorkspaceSettingsRead, WorkspaceSettingsService } from './workspace-settings'
import type { ProjectWriteGate } from './write-gate'

/**
 * 分支模型（P0-14；23 §5.1、§4、§5 第 5 點，22 §1.1、§2、§3、§4.1；D28、D83、D127、D128、D166、D180、D183、D189、D220–D222）：
 * 分支合併（長期分支 → 長期分支）和建立長期分支。合併變更集本身是變更集（`change-sets.ts`），merge 走 P0-13 的 `merge.ts`。
 *
 * **誰能執行**（22 §1.1、§1.2、§2）：分支合併要 `branch.merge`，建立長期分支要 `branch.create`；在 Workbench（session），或帶這個
 * 權限的個人 token 透過 API。Agent token 一律不行，MCP 也不提供這些工具。權限每次重新計算，在佇列和寫入閘門裡再檢查一次。分支
 * 合併沒有作者，D23 不適用，也不套用核准規則（22 §2）。
 *
 * **鎖的順序**：目的分支的佇列（和變更集的 merge 共用，23 §5 第 6 點；`MergeService.runTracked`，封存和關閉會等它）→ 寫入閘門 →
 * git 鎖（只在 git 操作的那一段）。要開合併變更集時先離開寫入閘門，再由變更集服務取得新變更集的鎖和寫入閘門（新的 ID 沒有人持有；
 * 寫入閘門和 git 鎖都不巢狀取得）。merge 前的 fetch 在寫入閘門外面。
 *
 * **分支合併的步驟**，每一次嘗試：
 * 1. fetch（`fetchNow`）；失敗時不 merge（`branch_merge.fetch_failed`）。這一組已經有結果不明的紀錄時紀錄留著，回應
 *    `branch_merge.result_unknown`（〔推得：D244〕）。
 * 2. 照剛 fetch 的遠端確定這一組上一次結果不明的 merge（{@link settle}，〔推得：D183〕）：記下的 commit 已經在目的分支上 → 已 merge；
 *    目的分支已經不是記下的 base → 確定沒有落地；還是 base → 推同一個 commit（不重建）。
 * 3. 固定這次的目的分支 commit D 和來源 commit S（請求帶 `expectedSourceCommit` 而來源已經不是它時 `branch_merge.source_moved`）。
 *    同一組來源和目的有開啟中的合併變更集時回傳指向它的錯誤（`branch_merge.merge_change_set_open`，23 §5.1〔推得：D83、D182〕）。
 * 4. 合併前的限制（`branch-merges.ts` 平台模組的表格）：方向讀 D 上的設定、長期分支清單讀專案預設分支上的設定（D166；讀不到或
 *    不合法時各自用那個分支最後一份有效設定，D225）；兩邊的
 *    schema 版本；共同祖先。S 已經在 D 裡時 `branch_merge.up_to_date`（不產生空的 merge commit）。
 * 5. 外部 commit（D180、23 §5.1〔推得：D180、D216〕）：`D..S` 裡不是 specdesk 產生（Kind 和簽章都對）、又有和每一個 parent 都不同的
 *    Workspace 路徑的 commit。
 * 6. 合併：Workspace 資料夾以資源為單位（D176；雙方改成相同的內容不算衝突，D221），Workspace 以外照 Git 的 merge（D220，有衝突時
 *    `branch_merge.outside_conflict`，拒絕）。
 * 7. 有外部 commit 或 Workspace 的衝突時開合併變更集（23 §5.1）：base 是 D，head 是以資源為單位合併的結果，衝突的資源保留 D 的版本；
 *    來源 commit 固定是 S；D222：沒有衝突時一開始就是「可以審查」。回傳 `{ kind: 'change_set' }`，之後照變更集的流程核准、merge。
 * 8. 否則驗證 merge 的結果（22 §3），做兩個 parent 的 merge commit（D、S；一律產生 merge commit、不 squash、不 fast-forward），trailer
 *    照 22 §4.1（`Specdesk-Kind: branch-merge`、來源、目的、執行的人），author 和 committer 是 bot 的身分。push 之前記下這個 commit
 *    （`branch_merges`），再帶租約 push（只在目的分支還是 D 時更新）。結果的判定照 P0-13（D183）：遠端已經是它 → 落地；目的分支
 *    換了別的 commit → 從步驟 1 再做一次（最多 {@link MERGE_PUSH_ATTEMPTS} 次，之後 `branch_merge.target_moving`）；遠端沒有動而明確
 *    拒絕 → 權限或分支保護（`branch_merge.push_rejected`，不重試）或暫時的拒絕（`branch_merge.push_failed`）；認證通過、但沒有寫入
 *    權限（D227）→ 同樣是 `branch_merge.push_rejected`，專案不進入認證失效；認證失敗 → 專案標成認證失效；沒有明確的拒絕 → 結果不明（`branch_merge.result_unknown`，紀錄留著）。重推時的明確拒絕只代表這一次沒有成功，結果不明。
 *
 * **崩潰和不一致**（〔推得：D183〕）：每次 fetch 之後（{@link BranchMergeService.afterFetch}）和服務啟動時，每一筆結果不明的紀錄照遠端
 * 確定：記下的 commit 在目的分支上 → 已 merge；目的分支不是記下的 base → 確定沒有落地；還是 base → 紀錄留著。正在這個服務的佇列裡
 * 進行的那一組由它自己確定。push 帶租約，所以同一個 base 最多只有一個 merge commit 落地，不會 merge 兩次。
 *
 * **建立長期分支**（23 §5.1 第 5 點〔推得：D83〕）：從某個長期分支或 tag 建立；新名稱要符合長期分支的樣式；tag 指到的 commit 要在某條
 * 長期分支的歷史裡；分支已經存在時拒絕（push 帶「必須不存在」的租約，檢查之後才被別人建立的也擋得住）。specdesk 不刪除長期分支。
 */

export type BranchMergeServiceOptions = Readonly<{
	projects: () => Promise<ProjectService>
	repositories: () => Promise<ProjectRepositoryStore>
	changeSets: () => Promise<ChangeSetStore>
	branchMerges: () => Promise<BranchMergeStore>
	tokens?: () => Promise<TokenService>
	changeSetService: () => ChangeSetService
	workspaceSettings: () => WorkspaceSettingsService
	merges: () => MergeService
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	writeGate: ProjectWriteGate
	gitLock: ProjectGitLock
	allowLocalRemotes?: boolean
	git?: GitSessionOptions
	/** 影響到的主張還沒算完時，放掉鎖之後最多等多久再試（和 `MergeServiceOptions.checksGraceMs` 相同）。 */
	checksGraceMs?: number
	/** merge 前的 fetch（`fetcher.fetchFirst`；之後會呼叫 {@link BranchMergeService.afterFetch}）。 */
	fetchNow: (projectId: string) => Promise<FetchOutcome>
	/** 驗證來源分支上 commit 的簽章（D216，23 §5.1〔推得：D180、D216〕）。 */
	mergeSigner: () => BackupSigner
	/** 測試用：記下要推的 commit 之後、push 之前（丟出錯誤模擬崩潰）。 */
	afterRecordPending?: (commit: string) => Promise<void>
	/** 測試用：每一次 push 之前（例如讓遠端在這時候前進）。 */
	beforePush?: (attempt: number) => Promise<void>
	/** 測試用：push 成功之後、記成已 merge 之前（丟出錯誤模擬崩潰）。 */
	afterPush?: (commit: string) => Promise<void>
	/** 測試用：建立長期分支的檢查之後、push 之前（例如讓別人先建立同名的分支）。 */
	beforeCreatePush?: (branch: string) => Promise<void>
	/** 衍生索引和 `validate` 的設定（P1-04）；預設是產品的設定（`src/product/workspace-index.ts`）。 */
	workspaceIndex?: WorkspaceIndexConfig
	/**
	 * 合併前限制「沒有這個 merge 新造成的已知矛盾」的豁免（22 §3、11 §7.4，D472；`reviews.ts` 的 `mergeWaivers`，分支合併不屬於任何變更集，`changeSetId` 是
	 * null）。沒給（只測分支合併本身的測試）時沒有豁免；伺服器一定給。
	 */
	contradictionWaivers?: (projectId: string, changeSetId: string | null, anchorIds: readonly string[], contains: (mergedCommit: string) => Promise<boolean>) => Promise<readonly DecisionBinding[]>
}>

export type BranchMergeResult =
	/** `warnings`：merge 結果的驗證裡只警告的診斷（指向已軟刪除資源的引用，22 §3、D110；P1-04）；照遠端確認的（`recovered`）是空的。 */
	| Readonly<{ kind: 'merged'; commit: string; sourceCommit: string; recovered: boolean; warnings: readonly ValidationDiagnostic[] }>
	| Readonly<{ kind: 'change_set'; changeSet: ChangeSetView; externalCommits: readonly ExternalCommitFound[]; conflicts: readonly string[] }>

/**
 * Workbench 的分支頁要的資料（P0-18）：遠端的分支（最近一次 fetch 的 `refs/remotes/origin/*`，不含 `HEAD` 和變更集備份用的
 * `specdesk/<id>`）、哪些是長期分支（專案預設分支上的設定，讀不到時用最後一份有效設定，D166、D225），以及結果還不明的分支合併
 * （23 §5 第 5 點〔推得：D183〕：再 merge 一次推同一個 commit，或等下一次 fetch 確定）。`defaultTarget` 是新變更集的預設目標分支（D83；
 * 讀不到時沒有這一欄），語意規格畫面沒指定來源時先看它（W-03i1）。
 */
export type BranchOverview = Readonly<{
	longLived: readonly string[]
	defaultTarget?: string
	branches: readonly Readonly<{ name: string; commit: string; longLived: boolean }>[]
	pendingMerges: readonly Readonly<{ id: string; source: string; target: string; sourceCommit: string; mergeCommit: string; since: string }>[]
}>

export type BranchMergeService = Readonly<{
	/** 分支頁的資料（{@link BranchOverview}）：專案的成員（或這個專案的 token），專案完成 G0 之後；只讀。 */
	overview(idOrSlug: string, actor: ProjectActor): Promise<BranchOverview>
	merge(idOrSlug: string, input: Readonly<{ source: unknown; target: unknown; expectedSourceCommit?: unknown }>, actor: ProjectActor): Promise<BranchMergeResult>
	createBranch(idOrSlug: string, input: Readonly<{ name: unknown; from: Readonly<{ branch?: unknown; tag?: unknown }> }>, actor: ProjectActor): Promise<Readonly<{ branch: string; commit: string }>>
	/** 每次 fetch 之後：照遠端 Git 確定結果不明的分支合併。 */
	afterFetch(projectId: string): Promise<void>
	/** 服務啟動時：有結果不明的分支合併的專案各 fetch 一次（fetch 之後確定）。 */
	recoverOnStartup(): Promise<void>
}>

type Actor = Readonly<{ identity: TrailerIdentity; tokenType: 'agent' | 'personal' | null; permissions: readonly string[]; audit: AuditActor }>

type Plan = Readonly<{ base: string; head: string; source: string; mergeBase: string | null; conflicts: readonly string[]; externalCommits: readonly ExternalCommitFound[] }>

type Attempt =
	| Readonly<{ kind: 'merged'; commit: string; sourceCommit: string; recovered: boolean; warnings: readonly ValidationDiagnostic[] }>
	| Readonly<{ kind: 'open'; plan: Plan }>
	| Readonly<{ kind: 'retry' }>

const BACKUP_BRANCH = /^specdesk\/[0-9a-f-]{36}$/u

/** 背景的主張記在誰身上：一組來源和目的分支的合併（Git 的分支名稱不能有空白）；{@link branchMergeOwnersOf} 是一個專案全部的。 */
const checksOwner = (projectId: string, source: string, target: string) => `branch-merge:${projectId}:${source} ${target}`
export const branchMergeOwnersOf = (projectId: string) => (owner: string) => owner.startsWith(`branch-merge:${projectId}:`)

export function createBranchMergeService(options: BranchMergeServiceOptions): BranchMergeService {
	const remoteContext: RemoteParseContext = { allowInsecureHttp: options.git?.allowInsecureHttp === true, allowLocal: options.allowLocalRemotes === true, dataDirectory: options.dataDirectory }
	const notFound = () => new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
	const layoutOf = (projectId: string) => projectDataLayout(options.dataDirectory, projectId)
	/** 正在這個服務的佇列裡進行的分支合併（專案、目的分支）：fetch 之後的確定跳過它們，由進行中的那一次自己確定。 */
	const active = new Map<string, number>()
	const activeKey = (projectId: string, target: string) => `${projectId}\u0000${target}`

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
				log.warn(`specdesk: a branch merge git operation failed (${error.failure}): ${error.detail}`)
				throw new ChangeSetError('change_set.git_failed', `${error.message} Nothing was merged; try again.`)
			}
			throw error
		}
	}

	/** 只讀本機 clone 的 git 操作（在 git 鎖的共用區段）。 */
	function local<T>(projectId: string, work: (session: GitSession) => Promise<T>): Promise<T> {
		return options.gitLock.shared(projectId, () => session({ kind: 'none' }, work))
	}

	async function assertState(projectId: string, operation: ProjectOperation): Promise<void> {
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted) throw notFound()
		const refusal = projectRefusal(state, operation)
		if (refusal) throw new ProjectStateError(refusal)
	}

	async function requireRepository(projectId: string, operation: ProjectOperation): Promise<RepositoryRecord> {
		const record = await (await options.repositories()).repository(projectId)
		if (!record) throw new ProjectStateError({ code: 'project.not_configured', operation, message: 'The project is not set up yet: its repository is not connected (G0).' })
		return record
	}

	/** 操作的人和他現在在這個專案的權限（每次讀資料庫；token 重新計算，22 §1.2）；不是成員或 token 失效時當成找不到專案。 */
	async function resolveActor(projectId: string, actor: ProjectActor): Promise<Actor> {
		if (actor.kind !== 'account') throw notFound()
		if (actor.via) {
			if (actor.via.projectId !== projectId || !options.tokens) throw notFound()
			const checked = await (await options.tokens()).recheck(actor.via.tokenId, projectId)
			if (!checked.ok) throw notFound()
			const identity = checked.identity
			const via: Via = `${identity.type}-token:${identity.tokenId}`
			return { identity: { accountId: identity.account.id, displayName: identity.account.displayName, via }, tokenType: identity.type, permissions: identity.permissions, audit: actor }
		}
		const membership = await (await options.projects()).membership(projectId, actor.accountId)
		if (!membership) throw notFound()
		const displayName = await (await options.changeSets()).accountDisplayName(actor.accountId) ?? actor.accountId
		return { identity: { accountId: actor.accountId, displayName, via: '' }, tokenType: null, permissions: membership.permissions, audit: actor }
	}

	/** 有 `key` 權限的人（Agent token 一律拒絕，22 §1.2）。 */
	async function authorize(projectId: string, actor: ProjectActor, key: 'branch.merge' | 'branch.create'): Promise<Actor> {
		const who = await resolveActor(projectId, actor)
		const what = key === 'branch.merge' ? 'run branch merges' : 'create long-lived branches'
		if (who.tokenType === 'agent') throw new BranchMergeError('branch_merge.agent_token', `Agent tokens cannot ${what} (22 §1.2). Do it in the Workbench, or with a personal token through the API.`)
		if (!who.permissions.includes(key)) throw new ProjectError('auth.scope_denied', `To ${what} needs \`${key}\` in this project (22 §1.1).`, { requiredKeys: [key] })
		return who
	}

	/** 遠端的連線（每次照目前的平台設定重新解析遠端 URL 和認證）。 */
	async function remoteOf(projectId: string, repository: RepositoryRecord) {
		const repositories = await options.repositories()
		const stamp = await repositories.connectionStamp(projectId)
		const remote = parseStoredRemote(repository, remoteContext)
		const material = await repositories.credentialMaterial(projectId, repository)
		return { stamp, material, target: { url: remote.gitUrl, local: remote.local } }
	}

	/** 認證失敗時照 fetch 的條件把專案標成認證失效（D119、D202）。標了回傳 true。 */
	async function markCredentials(projectId: string, failed: GitFailure, stamp: Awaited<ReturnType<ProjectRepositoryStore['connectionStamp']>>): Promise<boolean> {
		if (!(CREDENTIAL_FAILURES as readonly string[]).includes(failed.failure) || !stamp) return false
		try {
			return await (await options.projects()).markCredentialsFailedIf(projectId, { kind: 'system' }, (trx, projectRow) => holdsConnectionStamp(trx, projectRow, stamp), failed.failure) !== undefined
		}
		catch (error) {
			log.warn(`specdesk: could not mark the credentials of project ${projectId} as failed: ${error instanceof Error ? error.message : String(error)}`)
			return true
		}
	}

	/** 遠端追蹤分支（最近一次 fetch）的 commit；不存在或是 symbolic ref 時是 undefined。 */
	async function tracked(s: GitSession, clone: string, branch: string): Promise<string | undefined> {
		const ref = `refs/remotes/origin/${branch}`
		return await isSymbolicRef(s, clone, ref) ? undefined : resolveCommit(s, clone, ref)
	}

	function branchName(raw: unknown, field: string, code: 'branch_merge.invalid_input' | 'branch.invalid_input'): string {
		let name: string | null
		try { name = normalizeBranchName(raw) }
		catch (error) {
			if (error instanceof RepositoryError) throw new BranchMergeError(code, `${field} is not a valid branch name.`)
			throw error
		}
		if (name === null || name === 'HEAD' || name.startsWith('refs/') || BACKUP_BRANCH.test(name)) throw new BranchMergeError(code, `${field} is a branch name such as main or release/2.0 (not HEAD, refs/…, or a specdesk/<id> backup branch).`)
		return name
	}

	// ---- 分支合併 ----

	/** 這一組來源和目的結果不明的分支合併。 */
	async function pendingMerge(projectId: string, source: string, target: string): Promise<BranchMergeRecord | undefined> {
		return (await (await options.branchMerges()).pending(projectId)).find(record => record.sourceBranch === source && record.targetBranch === target)
	}

	/** 等不到鎖或本機的 git 失敗，而這一組來源和目的結果不明時，回結果不明，不說「沒有開始」「沒有 merge」（和 `merge.ts` 相同，D244）。 */
	async function unknownWhenPending<T>(projectId: string, source: string, target: string, run: () => Promise<T>): Promise<T> {
		try { return await run() }
		catch (error) {
			const busy = isPersistenceBusyError(error)
			if (!busy && !(error instanceof ChangeSetError && error.code === 'change_set.git_failed')) throw error
			const pending = await pendingMerge(projectId, source, target)
			if (!pending) throw error
			throw new BranchMergeError('branch_merge.result_unknown', `${busy ? 'Another operation kept this one waiting for too long' : 'A local Git operation failed'}, and a branch merge of ${source} into ${target} has an unknown result, so whether it lands is still not known (D244); a later fetch settles it, and merging again pushes the same commit.`, { recordedSourceCommit: pending.sourceCommit })
		}
	}

	async function overview(idOrSlug: string, actor: ProjectActor): Promise<BranchOverview> {
		const project = await (await options.projects()).findProject(idOrSlug)
		if (!project) throw notFound()
		const projectId = project.id
		// 先確認是成員，再看專案狀態：不是成員的人不能從錯誤分辨專案的狀態。
		await resolveActor(projectId, actor)
		await assertState(projectId, 'changeset.read')
		await requireRepository(projectId, 'changeset.read')
		const longLived = await options.workspaceSettings().longLivedBranches(projectId)
		const defaultTarget = await options.workspaceSettings().defaultTargetBranch(projectId)
		const refs = await local(projectId, s => listRefs(s, layoutOf(projectId).clone, 'refs/remotes/origin/'))
		const branches = refs
			.map(ref => ({ name: ref.ref.slice('refs/remotes/origin/'.length), commit: ref.commit }))
			.filter(branch => branch.name !== 'HEAD' && !BACKUP_BRANCH.test(branch.name))
			.sort((a, b) => a.name.localeCompare(b.name))
			.map(branch => Object.freeze({ ...branch, longLived: matchesAnyBranchPattern(longLived, branch.name) }))
		// 這個程序正在 push 的分支合併還在進行，不算結果不明（和 fetch 之後的確定一樣跳過）。
		const pending = (await (await options.branchMerges()).pending(projectId)).filter(record => !active.has(activeKey(projectId, record.targetBranch)))
		return Object.freeze({
			longLived,
			...(defaultTarget === undefined ? {} : { defaultTarget }),
			branches,
			pendingMerges: pending.map(record => Object.freeze({ id: record.id, source: record.sourceBranch, target: record.targetBranch, sourceCommit: record.sourceCommit, mergeCommit: record.mergeCommit, since: new Date(record.createdAt).toISOString() })),
		})
	}

	async function merge(idOrSlug: string, input: Readonly<{ source: unknown; target: unknown; expectedSourceCommit?: unknown }>, actor: ProjectActor): Promise<BranchMergeResult> {
		const project = await (await options.projects()).findProject(idOrSlug)
		if (!project) throw notFound()
		const projectId = project.id
		await authorize(projectId, actor, 'branch.merge')
		const source = branchName(input.source, 'source', 'branch_merge.invalid_input')
		const target = branchName(input.target, 'target', 'branch_merge.invalid_input')
		const expected = input.expectedSourceCommit === undefined || input.expectedSourceCommit === null ? undefined : input.expectedSourceCommit
		if (expected !== undefined && !isCommitId(expected)) throw new BranchMergeError('branch_merge.invalid_input', 'expectedSourceCommit is a full commit ID.')
		await assertState(projectId, 'branch.merge')
		const key = activeKey(projectId, target)
		// 這一組來源和目的有結果不明的分支合併時照實說，不說「已經停止」（和 `merge.ts` 相同，D544 (4)、D244）。
		const stopError = async () => {
			const why = 'The project is being archived or the server is shutting down'
			const pending = await pendingMerge(projectId, source, target)
			return pending
				? new BranchMergeError('branch_merge.result_unknown', `${why}, and an earlier branch merge of ${source} into ${target} has an unknown result, so whether it lands is still not known (D244); a later fetch settles it, and merging again once merges are accepted again pushes the same commit.`, { recordedSourceCommit: pending.sourceCommit })
				: new BranchMergeError('branch_merge.stopped', `${why}, so it accepts no new merges (D185).`)
		}
		return options.merges().whenChecked(projectId, stopError, () => unknownWhenPending(projectId, source, target, () => options.merges().runTracked(projectId, target, stopError, async () => {
			active.set(key, (active.get(key) ?? 0) + 1)
			try {
				for (let attempt = 1; ; attempt++) {
					await assertState(projectId, 'branch.merge')
					const fetched = await options.fetchNow(projectId)
					if (!fetched.fetched) {
						await assertState(projectId, 'branch.merge')
						// 這一組來源和目的已經有結果不明的紀錄：紀錄留著，回應結果不明，不說「沒有 merge」（〔推得：D244〕）。
						const pending = await pendingMerge(projectId, source, target)
						if (pending)
							throw new BranchMergeError('branch_merge.result_unknown', `Fetching the repository before the branch merge ${fetchFailureText(fetched)}, and an earlier branch merge of ${source} into ${target} has an unknown result, so whether it lands is still not known (D244); a later fetch settles it, and merging again pushes the same commit.`, { failure: fetchFailureCategory(fetched), recordedSourceCommit: pending.sourceCommit })
						throw new BranchMergeError('branch_merge.fetch_failed', `Fetching the repository before the branch merge ${fetchFailureText(fetched)}, so nothing was merged (23 §2); try again later.`, { failure: fetchFailureCategory(fetched) })
					}
					const outcome = await options.writeGate.shared(projectId, () => attemptOnce(projectId, { source, target, expected }, actor, attempt))
					if (outcome.kind === 'retry') continue
					releaseClaims(checksOwner(projectId, source, target))
					if (outcome.kind === 'merged') {
						// 目的分支可能是專案預設分支：照剛推上去的遠端追蹤分支重新讀設定（不在寫入閘門和 git 鎖裡；失敗只記 log，下一次 fetch 再讀）。
						await options.workspaceSettings().afterFetch(projectId).catch((error: unknown) => log.warn(`specdesk: re-reading the Workspace settings of project ${projectId} after a branch merge failed: ${error instanceof Error ? error.message : String(error)}`))
						return outcome
					}
					// 合併變更集：離開寫入閘門之後由變更集服務建立（它自己取得新變更集的鎖和寫入閘門，重新檢查專案狀態）。
					const who = await authorize(projectId, actor, 'branch.merge')
					const plan = outcome.plan
					const changeSet = await options.changeSetService().openMergeChangeSet(projectId, {
						title: `Merge branch '${source}' into ${target}`,
						targetBranch: target,
						source: { branch: source, commit: plan.source },
						base: plan.base,
						head: plan.head,
						mergeBase: plan.mergeBase,
						conflicts: plan.conflicts,
						externalCommits: plan.externalCommits,
						createdBy: who.identity,
						audit: who.audit,
					})
					return { kind: 'change_set', changeSet, externalCommits: plan.externalCommits, conflicts: plan.conflicts.map(path => path) }
				}
			}
			finally {
				const count = (active.get(key) ?? 1) - 1
				if (count > 0) active.set(key, count)
				else active.delete(key)
			}
		})), error => error instanceof BranchMergeError ? error.waitFor : [], options.checksGraceMs)
	}

	async function attemptOnce(projectId: string, request: Readonly<{ source: string; target: string; expected: string | undefined }>, actor: ProjectActor, attempt: number): Promise<Attempt> {
		await assertState(projectId, 'branch.merge')
		const who = await authorize(projectId, actor, 'branch.merge')
		const repository = await requireRepository(projectId, 'branch.merge')
		const store = await options.branchMerges()
		const clone = layoutOf(projectId).clone
		const { source, target } = request
		// 先照剛 fetch 的遠端確定這個目的分支上結果不明的分支合併（〔推得：D183〕）。
		for (const pending of (await store.pending(projectId)).filter(item => item.targetBranch === target)) {
			const settled = await settle(projectId, pending, true)
			if (settled === 'base' && pending.sourceBranch === source) {
				// 呼叫端看到的來源不是記下的那一個：不能默默推另一個來源 commit，回應結果不明並附上記下的來源（〔推得：D183〕）。
				if (request.expected !== undefined && request.expected !== pending.sourceCommit)
					throw new BranchMergeError('branch_merge.result_unknown', `An earlier branch merge of ${source} into ${target} with source ${pending.sourceCommit} has an unknown result and ${target} is still at the commit it was built on; it cannot merge ${request.expected} until that is settled. Merge again with that source, or wait for a fetch to settle it.`, { recordedSourceCommit: pending.sourceCommit })
				return repush(projectId, pending, who, attempt, repository)
			}
			if (settled === 'merged' && pending.sourceBranch === source && (request.expected === undefined || request.expected === pending.sourceCommit))
				return { kind: 'merged', commit: pending.mergeCommit, sourceCommit: pending.sourceCommit, recovered: true, warnings: [] }
		}
		if (attempt > MERGE_PUSH_ATTEMPTS)
			throw new BranchMergeError('branch_merge.target_moving', `${target} kept moving while the branch merge was pushed (${MERGE_PUSH_ATTEMPTS} attempts), so nothing was merged; try again.`)
		const tips = await local(projectId, async s => ({ source: await tracked(s, clone, source), target: await tracked(s, clone, target) }))
		const found: Diagnostic[] = []
		if (tips.source === undefined) found.push({ code: 'branch_merge.source_missing', path: '/source', message: `The branch ${source} does not exist in the repository (as of the last fetch).` })
		if (tips.target === undefined) found.push({ code: 'branch_merge.target_missing', path: '/target', message: `The branch ${target} does not exist in the repository (as of the last fetch).` })
		if (request.expected !== undefined && tips.source !== undefined && tips.source !== request.expected)
			throw new BranchMergeError('branch_merge.source_moved', `${source} is now at ${tips.source}, not at ${request.expected}; look at it again and merge again.`)
		// 同一組來源和目的有開啟中的合併變更集（23 §5.1〔推得：D83、D182〕）。
		const open = (await (await options.changeSets()).list(projectId, ['open'])).find(record => record.kind === 'merge-change-set' && record.source?.branch === source && record.targetBranch === target)
		if (open) throw new BranchMergeError('branch_merge.merge_change_set_open', `The merge change set ${open.id} for ${source} → ${target} is still open; finish or abandon it first (23 §5.1).`, { changeSetId: open.id })
		const settings = options.workspaceSettings()
		const longLived = await settings.longLivedBranches(projectId)
		const sourceRead: WorkspaceSettingsRead | undefined = tips.source === undefined ? undefined : await settings.readAt(projectId, { commit: tips.source })
		// 方向讀目的分支上的設定；讀不到或不合法時用目的分支最後一份有效設定（D225）。
		const targetRead: WorkspaceSettingsRead | undefined = tips.target === undefined ? undefined : await settings.rulesAt(projectId, target, { commit: tips.target })
		if (targetRead?.state === 'valid') found.push(...branchMergeDirection({ source, target, longLived, targetBranches: targetRead.settings.branches }))
		else if (source === target || !matchesAnyBranchPattern(longLived, source) || !matchesAnyBranchPattern(longLived, target)) found.push(...branchMergeDirection({ source, target, longLived, targetBranches: { branchMerges: [] } }).filter(item => item.code !== 'branch_merge.direction'))
		for (const [side, read, branch] of [['source', sourceRead, source], ['target', targetRead, target]] as const) {
			if (read === undefined) continue
			if (read.state === 'unsupported') found.push({ code: `branch_merge.${side}_schema`, path: `/${side}`, message: `The Workspace on ${branch} is at another schema version; upgrade it first (D62).` })
			else if (read.state === 'absent' || read.state === 'unopenable' || read.state === 'missing_ref' || (side === 'target' && read.state === 'invalid'))
				found.push({ code: `branch_merge.${side}_unreadable`, path: `/${side}`, message: `The Workspace settings on ${branch} cannot be read (${read.state.replace('_', ' ')}), so the branch merge cannot be checked.` })
		}
		let bases: readonly string[] = []
		if (tips.source !== undefined && tips.target !== undefined) {
			const [s, t] = [tips.source, tips.target]
			bases = await local(projectId, g => mergeBases(g, clone, t, s))
			if (bases.length === 0) found.push({ code: 'branch_merge.unrelated', path: '/', message: `${source} and ${target} have no common history, so they cannot be merged.` })
		}
		if (found.length > 0) return refuseRestrictions(projectId, request, found, who)
		const D = tips.target!
		const S = tips.source!
		if (await local(projectId, g => isAncestor(g, clone, S, D)))
			throw new BranchMergeError('branch_merge.up_to_date', `${target} already contains ${source} (${S}); there is nothing to merge.`)
		const workspacePath = repository.workspacePath
		const project = await (await options.projects()).findProject(projectId)
		if (!project) throw notFound()
		// 簽章綁定專案（D224）：別的專案簽的 commit 在這裡算外部 commit。
		const signer = { signer: options.mergeSigner(), project: project.slug }
		const computed = await local(projectId, async (g) => {
			const externalCommits = await findExternalCommits(g, clone, { target: D, source: S, workspacePath, signer })
			const plan = await planResourceMerge(g, clone, { target: D, source: S, bases, workspacePath })
			const outer = await gitMergeTree(g, clone, D, S)
			const blocked = await workspacePathBlocked(g, clone, outer.tree, workspacePath)
			const head = await mergeWorkspace(g, clone, { target: D, source: S, apply: plan.apply })
			return { externalCommits, plan, outer, head, blocked }
		})
		// Workspace 以外的檔案有衝突時拒絕分支合併（D220），也不開合併變更集（specdesk 不寫 Workspace 以外的檔案）。
		const outsideConflicts = computed.outer.conflicted.filter(path => !insideWorkspace(path, workspacePath))
		// Workspace 資料夾（或它上層的資料夾）在 Git 的 merge 結果裡變成了檔案或符號連結：Workspace 放不回去，當成衝突拒絕（D220）。
		if (computed.blocked !== undefined) outsideConflicts.push(computed.blocked)
		if (outsideConflicts.length > 0)
			return refuseRestrictions(projectId, request, [{ code: 'branch_merge.outside_conflict', path: '/', message: `Files outside the Workspace conflict between ${target} and ${source} (${outsideConflicts.slice(0, 5).join(', ')}); resolve them with the usual Git flow first (D220).` }], who)
		if (computed.externalCommits.length > 0 || computed.plan.conflicts.length > 0)
			return { kind: 'open', plan: { base: D, head: computed.head, source: S, mergeBase: bases[0] ?? null, conflicts: computed.plan.conflicts, externalCommits: computed.externalCommits } }
		const checked = await resultDiagnostics(projectId, computed.head, D, S, workspacePath, checksOwner(projectId, source, target))
		if (checked.blocking.length > 0) return refuseRestrictions(projectId, request, [...checked.blocking, ...openCheckDiagnostics(checked.checks, 'branch_merge')], who)
		// 還沒有結果的主張（D499）：和變更集的 merge 相同，不合併、不記成「退回」。
		if (checked.checks.unavailable.length > 0) throw new BranchMergeError('branch_merge.checks_unavailable', checksUnavailableText(checked.checks), { diagnostics: openCheckDiagnostics(checked.checks, 'branch_merge') })
		if (checked.checks.remaining > 0) throw new BranchMergeError('branch_merge.checks_pending', checksPendingText(checked.checks), { checksPending: { remaining: checked.checks.remaining }, waitFor: checked.checks.keys })
		// 遠端的連線在記下 commit 之前準備好：解析不了遠端或認證時什麼都不記。
		await remoteOf(projectId, repository)
		const commit = await local(projectId, async g => createMergeCommit(g, clone, {
			tree: await combineWorkspace(g, clone, { outer: computed.outer.tree, workspaceFrom: computed.head, workspacePath }),
			parents: [D, S],
			message: () => formatBranchMergeMessage({ source, target, mergedBy: who.identity }),
			identity: repository.botIdentity ?? SERVICE_COMMIT_IDENTITY,
		}))
		const pending = await store.recordPending({ id: generateUuidV7(), projectId, sourceBranch: source, targetBranch: target, sourceCommit: S, baseCommit: D, mergeCommit: commit, mergedBy: who.identity.accountId })
		const pushed = await pushRecorded(projectId, pending, who, attempt, repository, false)
		return pushed.kind === 'merged' ? { ...pushed, warnings: checked.warnings } : pushed
	}

	async function refuseRestrictions(projectId: string, request: Readonly<{ source: string; target: string }>, found: readonly Diagnostic[], who: Actor): Promise<never> {
		await (await options.branchMerges()).audit(projectId, { action: 'branch_merge.refused', target: { kind: 'branch', id: request.target }, details: { reason: 'restrictions', sourceBranch: request.source, targetBranch: request.target, codes: [...new Set(found.map(item => item.code))] } }, who.audit)
		throw new BranchMergeError('branch_merge.restrictions', `The branch merge cannot run: ${found.map(item => item.message).join(' ')}`, { diagnostics: found })
	}

	/**
	 * merge 結果的驗證（22 §3「merge 之後的結果通過全部驗證」）：Workspace 設定，加上衍生索引的驗證（P1-04：schema、圖完整性、
	 * 沒有目標不存在的引用，D110；目的分支 `base` 上的內嵌節點 ID 仍然存在，11 §2〔推得：D252、D255〕；Asset 的一致性，20 §8）。
	 * 已軟刪除的目標只警告（`warnings`）。不屬於任何資源的檔案（例如 uiux 留下的 `access-presets.json`，D122）不驗證。
	 */
	async function resultDiagnostics(projectId: string, commit: string, base: string, source: string, workspacePath: string, owner: string): Promise<Readonly<{ blocking: readonly Diagnostic[]; warnings: readonly ValidationDiagnostic[]; checks: OpenChecks }>> {
		const found: Diagnostic[] = []
		const read = await options.workspaceSettings().readAt(projectId, { commit })
		if (read.state !== 'valid') {
			const nested = 'diagnostics' in read ? read.diagnostics : []
			found.push({ code: 'branch_merge.invalid_result', path: '/', message: `The Workspace settings in the result of the branch merge are not valid (${nested.slice(0, 3).map(item => `${item.code} ${item.path}`).join('; ') || read.state}).` }, ...nested)
		}
		const clone = layoutOf(projectId).clone
		const validation = await workspaceValidationDiagnostics({
			code: 'branch_merge.invalid_result',
			read: config => checkMergeCommits(work => local(projectId, work), clone, { result: commit, base, workspacePath, config }),
			config: options.workspaceIndex ?? PRODUCT_WORKSPACE_INDEX,
			owner,
			// 這個 merge 新造成的已知矛盾（22 §3，21 §4 C 級，D472）：來源分支上已經有、目的分支沒有的也算新的；有效的豁免涵蓋的不算。已經 merge 的變更集的豁免
			// 要 merge 的結果包含那次 merge：目的分支或來源分支的歷史裡有那個 commit（D394、D482 (4)）。
			contradictions: { code: 'branch_merge.new_contradiction', waived: async merge => waivedContradictions(merge, options.contradictionWaivers ? await options.contradictionWaivers(projectId, null, contradictionNodes(merge), mergedCommit => local(projectId, g => containsCommit(g, clone, mergedCommit, [base, source]))) : [], PRODUCT_IMPACT_POLICY) },
		})
		return { blocking: [...found, ...validation.blocking], warnings: validation.warnings, checks: validation.checks }
	}

	/** 結果不明之後再按：推同一個 commit（〔推得：D183〕）。本機找不到那個 commit 時推不出同一個 commit，回應結果不明。 */
	async function repush(projectId: string, pending: BranchMergeRecord, who: Actor, attempt: number, repository: RepositoryRecord): Promise<Attempt> {
		const known = await local(projectId, g => resolveCommit(g, layoutOf(projectId).clone, pending.mergeCommit))
		if (known === undefined)
			throw new BranchMergeError('branch_merge.result_unknown', `The branch merge commit recorded for ${pending.sourceBranch} → ${pending.targetBranch} is no longer in the local clone, and ${pending.targetBranch} is still at the commit it was built on, so whether it lands is not known; a later fetch settles it.`)
		return pushRecorded(projectId, pending, who, attempt, repository, true)
	}

	/** 推記下的 commit（只在目的分支還是 base 時更新），照結果記成已 merge 或判斷是哪一種失敗（比照 P0-13，D183）。 */
	async function pushRecorded(projectId: string, pending: BranchMergeRecord, who: Actor, attempt: number, repository: RepositoryRecord, repushed: boolean): Promise<Attempt> {
		const store = await options.branchMerges()
		const clone = layoutOf(projectId).clone
		const target = pending.targetBranch
		await options.afterRecordPending?.(pending.mergeCommit)
		const { stamp, material, target: remote } = await remoteOf(projectId, repository)
		await options.beforePush?.(attempt)
		const pushed = await options.gitLock.shared(projectId, () => session(material, async (s) => {
			const result = await pushToBranch(s, clone, remote, pending.mergeCommit, target, pending.baseCommit)
			if (result.ok) return { landed: true as const }
			if ((CREDENTIAL_FAILURES as readonly string[]).includes(result.failure)) return { landed: false as const, failure: result, remote: undefined }
			return { landed: false as const, failure: result, remote: await remoteBranchCommit(s, clone, remote, target) }
		})).catch((error: unknown) => {
			// 等不到 git 鎖：這次沒有 push，但 commit 已經記下，照結果不明處理（和 `merge.ts` 相同）。
			if (!isPersistenceBusyError(error)) throw error
			throw new BranchMergeError('branch_merge.result_unknown', 'The local clone was busy for too long, so the recorded branch merge commit was not pushed this time (D244); a later fetch settles it, and merging again pushes the same commit.')
		})
		const details = { attempt, ...(repushed ? { repushed: true, pressedBy: who.identity.accountId } : {}) }
		if (pushed.landed || (pushed.remote?.ok === true && pushed.remote.commit === pending.mergeCommit)) {
			await moveTrackingRef(projectId, target, pending.baseCommit, pending.mergeCommit)
			await options.afterPush?.(pending.mergeCommit)
			await store.settle(projectId, pending.id, 'merged', 'branch_merge.merged', { ...details, recovered: repushed }, who.audit)
			// merge commit 上驗證過的設定記成目的分支最後一份有效設定（23 §2〔推得：D225〕），不必等讀到最新 commit。
			await options.workspaceSettings().recordLanded(projectId, target, pending.mergeCommit)
			return { kind: 'merged', commit: pending.mergeCommit, sourceCommit: pending.sourceCommit, recovered: repushed, warnings: [] }
		}
		const failure = pushed.failure
		log.warn(`specdesk: pushing the branch merge ${pending.sourceBranch} → ${target} failed (${failure.failure}): ${failure.detail}`)
		const refuse = (reason: string) => store.settle(projectId, pending.id, 'refused', 'branch_merge.refused', { reason, failure: failure.failure, ...details }, who.audit)
		const unknown = async (why: string): Promise<never> => {
			await store.audit(projectId, { action: 'branch_merge.unconfirmed', target: { kind: 'branch_merge', id: pending.id }, details: { failure: failure.failure, mergeCommit: pending.mergeCommit, ...details } }, who.audit)
			throw new BranchMergeError('branch_merge.result_unknown', `${why} Whether the branch merge lands is not known; a later fetch settles it, and merging again pushes the same commit.`, { failure: failure.failure })
		}
		if (pushed.remote === undefined) {
			// 認證失敗（D119、D202）：沒有連上就被拒絕。重推時前一次 push 可能還在進行，紀錄留著。
			if (!repushed) await refuse('credentials')
			else await store.audit(projectId, { action: 'branch_merge.unconfirmed', target: { kind: 'branch_merge', id: pending.id }, details: { failure: failure.failure, mergeCommit: pending.mergeCommit, ...details } }, who.audit)
			await markCredentials(projectId, failure, stamp)
			throw new ProjectStateError({ code: 'project.credentials_invalid', operation: 'branch.merge', message: 'The Git host refused the project\'s credentials, so the branch merge was not pushed; a project administrator updates them to resume.' })
		}
		// 認證通過、但沒有寫入權限（D227）：權限造成的拒絕，不重試，專案不進入認證失效。第一次 push 確定沒有落地；重推時照下面
		// 明確拒絕的規則（結果不明，等 fetch 確定）。
		if (failure.failure === 'push_denied' && !repushed) {
			await refuse('push_rejected')
			throw new BranchMergeError('branch_merge.push_rejected', pushDeniedGuidance(target), { failure: failure.failure })
		}
		if (!pushed.remote.ok) {
			if (await markCredentials(projectId, pushed.remote, stamp)) {
				await store.audit(projectId, { action: 'branch_merge.unconfirmed', target: { kind: 'branch_merge', id: pending.id }, details: { failure: failure.failure, mergeCommit: pending.mergeCommit, ...details } }, who.audit)
				throw new ProjectStateError({ code: 'project.credentials_invalid', operation: 'branch.merge', message: 'The Git host refused the project\'s credentials after the push, so the branch merge result is settled once the credentials are updated and the repository is fetched again.' })
			}
			return unknown(`Pushing the branch merge to ${target} failed and the Git host could not be read afterwards.`)
		}
		if (pushed.remote.commit === null) {
			// 目的分支被刪除：push 帶租約（只在目的分支還是 base 時更新），重推時前一次 push 也不可能再落地，確定沒有落地（23 §5 第 5 點）。
			await refuse('target_missing')
			throw new BranchMergeError('branch_merge.restrictions', `The branch ${target} no longer exists on the remote, so nothing was merged.`, { diagnostics: [{ code: 'branch_merge.target_missing', path: '/target', message: `The branch ${target} does not exist on the remote.` }] })
		}
		if (pushed.remote.commit !== pending.baseCommit) return { kind: 'retry' }
		const rejection = failure.failure === 'push_denied' ? 'refused' : explicitRejection(failure.detail)
		if (rejection !== undefined && repushed) return unknown(`The Git host refused pushing the branch merge to ${target} again (${failure.failure}), but the earlier push may still be in progress.${failure.failure === 'push_denied' ? ` ${pushDeniedGuidance(target)}` : ''}`)
		if (rejection === 'transient') {
			await refuse('push_failed')
			throw new BranchMergeError('branch_merge.push_failed', `The Git host could not update ${target} this time (${failure.failure}), so nothing was merged; try again.`, { failure: failure.failure })
		}
		if (rejection === 'refused') {
			await refuse('push_rejected')
			throw new BranchMergeError('branch_merge.push_rejected', pushRejectedGuidance(target), { failure: failure.failure })
		}
		return unknown(`Pushing the branch merge to ${target} broke off (${failure.failure}) while the branch was still at the commit it was built on.`)
	}

	/** 本機的遠端追蹤分支移到剛推上去的 commit（只在它還是 parent 時）。 */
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
			log.info(`specdesk: refs/remotes/origin/${branch} of project ${projectId} moved during the branch merge; the next fetch brings it up to date: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	/**
	 * 照遠端 Git 確定一筆結果不明的分支合併（〔推得：D183〕）：記下的 commit 在目的分支上 → 已 merge（`merged`）；`fetched` 而目的分支
	 * 不是記下的 base（移到不含它的地方，或不見了）→ 確定沒有落地（`cleared`）；還是 base → 紀錄留著（`base`）。
	 */
	async function settle(projectId: string, pending: BranchMergeRecord, fetched: boolean): Promise<'merged' | 'cleared' | 'base' | 'unknown'> {
		const store = await options.branchMerges()
		const clone = layoutOf(projectId).clone
		const view = await local(projectId, async (s) => {
			const tip = await tracked(s, clone, pending.targetBranch)
			const known = await resolveCommit(s, clone, pending.mergeCommit) !== undefined
			return { tip, landed: known && tip !== undefined && await isAncestor(s, clone, pending.mergeCommit, tip) }
		})
		if (view.landed) {
			await store.settle(projectId, pending.id, 'merged', 'branch_merge.merged', { recovered: true }, { kind: 'system' })
			// 崩潰之後照遠端確定已 merge：merge commit 上驗證過的設定也算讀到（23 §2〔推得：D225〕）。
			await options.workspaceSettings().recordLanded(projectId, pending.targetBranch, pending.mergeCommit)
			return 'merged'
		}
		if (view.tip === pending.baseCommit) return 'base'
		if (!fetched) return 'unknown'
		await store.settle(projectId, pending.id, 'refused', 'branch_merge.pending_cleared', { reason: 'not_on_target' }, { kind: 'system' })
		return 'cleared'
	}

	async function afterFetch(projectId: string): Promise<void> {
		const store = await options.branchMerges()
		for (const pending of await store.pending(projectId)) {
			if (active.has(activeKey(projectId, pending.targetBranch))) continue
			try { await settle(projectId, pending, true) }
			catch (error) { log.warn(`specdesk: settling the branch merge ${pending.id} of project ${projectId} failed; it is retried after the next fetch: ${error instanceof Error ? error.message : String(error)}`) }
		}
	}

	async function recoverOnStartup(): Promise<void> {
		let projects: readonly string[]
		try { projects = await (await options.branchMerges()).projectsWithPending() }
		catch (error) {
			log.warn(`specdesk: could not list the branch merges to settle at startup: ${error instanceof Error ? error.message : String(error)}`)
			return
		}
		for (const projectId of projects) await options.fetchNow(projectId).catch((error: unknown) => log.warn(`specdesk: fetching project ${projectId} to settle its branch merges failed: ${error instanceof Error ? error.message : String(error)}`))
	}

	// ---- 建立長期分支 ----

	async function createBranch(idOrSlug: string, input: Readonly<{ name: unknown; from: Readonly<{ branch?: unknown; tag?: unknown }> }>, actor: ProjectActor): Promise<Readonly<{ branch: string; commit: string }>> {
		const project = await (await options.projects()).findProject(idOrSlug)
		if (!project) throw notFound()
		const projectId = project.id
		await authorize(projectId, actor, 'branch.create')
		const name = branchName(input.name, 'name', 'branch.invalid_input')
		const hasBranch = input.from.branch !== undefined && input.from.branch !== null
		const hasTag = input.from.tag !== undefined && input.from.tag !== null
		if (hasBranch === hasTag) throw new BranchMergeError('branch.invalid_input', 'Create the branch from exactly one long-lived branch (from.branch) or tag (from.tag).')
		const fromBranch = hasBranch ? branchName(input.from.branch, 'from.branch', 'branch.invalid_input') : undefined
		const fromTag = hasTag ? tagName(input.from.tag) : undefined
		await assertState(projectId, 'branch.create')
		const fetched = await options.fetchNow(projectId)
		if (!fetched.fetched) {
			await assertState(projectId, 'branch.create')
			throw new BranchMergeError('branch.push_failed', 'Fetching the repository failed, so the branch was not created; try again later.', { failure: fetchFailureCategory(fetched) })
		}
		const created = await options.writeGate.shared(projectId, async () => {
			await assertState(projectId, 'branch.create')
			const who = await authorize(projectId, actor, 'branch.create')
			const repository = await requireRepository(projectId, 'branch.create')
			const clone = layoutOf(projectId).clone
			const longLived = await options.workspaceSettings().longLivedBranches(projectId)
			if (!matchesAnyBranchPattern(longLived, name))
				throw new BranchMergeError('branch.not_long_lived', `${name} does not match the long-lived branches in the Workspace settings on the project's default branch (${longLived.join(', ') || 'none'}; D83).`)
			const { stamp, material, target } = await remoteOf(projectId, repository)
			return options.gitLock.shared(projectId, () => session(material, async (s) => {
				if (await tracked(s, clone, name) !== undefined) throw new BranchMergeError('branch.exists', `The branch ${name} already exists.`)
				const clash = nameConflict(name, (await listRefs(s, clone, 'refs/remotes/origin/')).map(ref => ref.ref.slice('refs/remotes/origin/'.length)))
				if (clash !== undefined) throw nameConflictError(name, clash)
				let commit: string
				if (fromBranch !== undefined) {
					if (!matchesAnyBranchPattern(longLived, fromBranch)) throw new BranchMergeError('branch.source_not_long_lived', `${fromBranch} is not a long-lived branch (D83); create the branch from a long-lived branch or a tag.`)
					const tip = await tracked(s, clone, fromBranch)
					if (tip === undefined) throw new BranchMergeError('branch.source_missing', `The branch ${fromBranch} does not exist in the repository (as of the last fetch).`)
					commit = tip
				}
				else {
					const scratch = `refs/specdesk/tag-scratch/${randomBytes(6).toString('hex')}`
					try {
						const tag = await fetchRemoteTag(s, clone, target, fromTag!, scratch)
						if (!tag.ok) {
							await markCredentials(projectId, tag, stamp)
							throw new BranchMergeError('branch.push_failed', `Reading the tag ${fromTag} from the Git host failed (${tag.failure}); try again later.`, { failure: tag.failure })
						}
						if (tag.commit === null) throw new BranchMergeError('branch.source_missing', `The tag ${fromTag} does not exist on the remote, or does not point at a commit.`)
						commit = tag.commit
					}
					finally {
						await deleteRef(s, clone, scratch).catch(() => {})
					}
					// tag 指到的 commit 要在某條長期分支的歷史裡（23 §5.1〔推得：D83〕）。
					let reachable = false
					for (const ref of await listRefs(s, clone, 'refs/remotes/origin/')) {
						const branch = ref.ref.slice('refs/remotes/origin/'.length)
						// 變更集備份用的 `specdesk/<id>` 分支不是長期分支，即使樣式（例如 `**`）符合（D87）。
						if (branch === 'HEAD' || BACKUP_BRANCH.test(branch) || !matchesAnyBranchPattern(longLived, branch)) continue
						if (await isAncestor(s, clone, commit, ref.commit)) {
							reachable = true
							break
						}
					}
					if (!reachable) throw new BranchMergeError('branch.tag_unreachable', `The tag ${fromTag} points at ${commit}, which is not in the history of any long-lived branch, so a long-lived branch cannot start there (23 §5.1).`)
				}
				await options.beforeCreatePush?.(name)
				const pushed = await pushNewBranch(s, clone, target, commit, name)
				if (!pushed.ok) {
					log.warn(`specdesk: creating the branch ${name} failed (${pushed.failure}): ${pushed.detail}`)
					if ((CREDENTIAL_FAILURES as readonly string[]).includes(pushed.failure)) {
						await markCredentials(projectId, pushed, stamp)
						throw new ProjectStateError({ code: 'project.credentials_invalid', operation: 'branch.create', message: 'The Git host refused the project\'s credentials, so the branch was not created.' })
					}
					const now = await remoteBranchCommit(s, clone, target, name)
					if (now.ok && now.commit !== null) throw new BranchMergeError('branch.exists', `The branch ${name} already exists on the remote.`)
					const heads = await listRemoteRefsUnder(s, clone, target, 'refs/heads/')
					const raced = heads.ok ? nameConflict(name, heads.refs.map(ref => ref.ref.slice('refs/heads/'.length))) : undefined
					if (raced !== undefined) throw nameConflictError(name, raced)
					// 認證通過、但沒有寫入權限（D227）也是權限造成的拒絕，專案不進入認證失效。
					if (pushed.failure === 'push_denied') throw new BranchMergeError('branch.push_rejected', `The Git host accepted the service's credentials but refused creating ${name} because they cannot push to this repository; the project's credentials stay valid (D227). Give the deploy key write access, or use a token that can push, and allow it to push new branches matching ${name} (D24).`, { failure: pushed.failure })
					if (explicitRejection(pushed.detail) === 'refused') throw new BranchMergeError('branch.push_rejected', `The Git host refused creating ${name} (${pushed.failure}); the service's key or token must be allowed to push new branches matching it (D24).`, { failure: pushed.failure })
					throw new BranchMergeError('branch.push_failed', `Creating ${name} on the Git host failed (${pushed.failure}); try again.`, { failure: pushed.failure })
				}
				if (!pushed.created) throw new BranchMergeError('branch.exists', `The branch ${name} already exists on the remote.`)
				await updateRefs(s, clone, [{ ref: `refs/remotes/origin/${name}`, commit, expected: null }]).catch(() => {})
				return { commit, who }
			}))
		})
		await (await options.branchMerges()).audit(projectId, { action: 'branch.created', target: { kind: 'branch', id: name }, details: { branch: name, commit: created.commit, ...(fromBranch !== undefined ? { fromBranch } : { fromTag: fromTag! }) } }, created.who.audit)
		return { branch: name, commit: created.commit }
	}

	/**
	 * Git 不能同時有 `a` 和 `a/b` 兩條分支（ref 的檔案和資料夾衝突）：建立 `release` 時已經有 `release/2.0`，或反過來。回傳衝突的
	 * 那一條。
	 */
	function nameConflict(name: string, branches: readonly string[]): string | undefined {
		return branches.find(branch => branch !== name && branch !== 'HEAD' && (branch.startsWith(`${name}/`) || name.startsWith(`${branch}/`)))
	}

	function nameConflictError(name: string, clash: string): BranchMergeError {
		return new BranchMergeError('branch.name_conflict', `${name} cannot be created because the branch ${clash} exists: Git cannot have both a branch and branches under it with the same name.`)
	}

	function tagName(raw: unknown): string {
		let name: string | null
		try { name = typeof raw === 'string' ? normalizeBranchName(raw.replace(/^refs\/tags\//u, '')) : null }
		catch (error) {
			if (error instanceof RepositoryError) throw new BranchMergeError('branch.invalid_input', 'from.tag is not a valid tag name.')
			throw error
		}
		if (name === null) throw new BranchMergeError('branch.invalid_input', 'from.tag is not a valid tag name.')
		return name
	}

	return Object.freeze({ overview, merge, createBranch, afterFetch, recoverOnStartup })
}
