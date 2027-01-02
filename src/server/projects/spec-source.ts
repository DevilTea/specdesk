import { isUuidV7 } from '../../domain/uuid-v7'
import { diagnostics as log } from '../../logging/diagnostics'
import type { ChangeSetState, ChangeSetStore } from '../../platform/change-sets/store'
import { buildDerivedIndex, type DerivedIndex, type WorkspaceIndexConfig } from '../../platform/derived-index/index'
import { gitTreeSnapshot, SnapshotReadError, type WorkspaceSnapshot } from '../../platform/derived-index/snapshot'
import { ChangeSetGitError, containedCommits, isCommitId, resolveCommit } from '../../platform/git/change-sets'
import { gitTemporaryDirectory, withGitSession, type GitSession, type GitSessionOptions } from '../../platform/git/isolated-git'
import type { HandoffSource } from '../../platform/handoff/pinned'
import type { HandoffThread } from '../../platform/handoff/readiness'
import { ProjectError, type ProjectActor, type ProjectService } from '../../platform/projects/service'
import { projectRefusal, ProjectStateError } from '../../platform/projects/state'
import type { TokenService } from '../../platform/projects/tokens'
import { normalizeBranchName, RepositoryError, type ProjectRepositoryStore } from '../../platform/repositories/store'
import { matchesAnyBranchPattern } from '../../platform/workspace/branch-patterns'
import type { ProjectGitLock } from './git-lock'
import { projectDataLayout } from './layout'
import type { ReviewService, ReviewThreadView } from './reviews'
import type { WorkspaceSettingsService } from './workspace-settings'

/**
 * 規格的來源（D84）：從長期分支或開啟中的變更集的 Git 物件讀整個 Workspace 的衍生索引。交接（`handoff.ts`，W-03h1）和 Workbench 的語意
 * 規格畫面（`semantic-views.ts`，W-03i1）共用這裡，所以兩邊對「來源是什麼、誰能讀、留言串算哪些」的判斷相同。
 *
 * - **來源**：呼叫端指定，沒有預設值。`{ branch }` 是長期分支（專案預設分支上 Workspace 設定的長期分支清單，D166）在服務最近一次 fetch 的
 *   位置；`{ changeSetId }` 是開啟中的變更集的 head（資料庫在這一刻記的 commit）。內容一律從 Git 物件讀，不拿變更集的鎖。
 * - **誰能讀**：所有成員（D122）；不是成員、token 失效時當成找不到專案。專案狀態照讀取的規則（`content.read`，29 §8〔推得：D236〕）。
 * - 錯誤的類別和訊息由呼叫端給（{@link SpecSourceWording}）：交接和畫面各有自己的錯誤碼，判斷是同一份。
 */

/** 來源：長期分支，或開啟中的變更集（預覽）。 */
export type SpecAt = Readonly<{ branch: string }> | Readonly<{ changeSetId: string }>

export type SpecSourceFailure = 'invalid_input' | 'source_not_found' | 'source_unavailable'

/** 呼叫端的錯誤和訊息。 */
export type SpecSourceWording = Readonly<{
	/** 記錄檔裡的用途，例如 `a handoff`（「reading main of project … for a handoff failed」）。 */
	purpose: string
	fail: (failure: SpecSourceFailure, message: string) => Error
	/** `at` 的格式不對。 */
	invalidAt: string
	/** 沒有這個開啟中的變更集。 */
	changeSetNotOpen: (changeSetId: string) => string
	/** 不是長期分支。 */
	notLongLived: (branch: string, longLived: readonly string[]) => string
}>

export type SpecSourceOptions = Readonly<{
	projects: () => Promise<ProjectService>
	changeSets: () => Promise<ChangeSetStore>
	tokens?: () => Promise<TokenService>
	repositories: () => Promise<ProjectRepositoryStore>
	/** 長期分支的清單（以專案預設分支上的 Workspace 設定為準，D166）。呼叫時不持有 git 鎖。 */
	workspaceSettings: () => Pick<WorkspaceSettingsService, 'longLivedBranches'>
	/** 錨定在內容上的留言串（資料庫和歸檔的）。 */
	reviews: () => Pick<ReviewService, 'anchoredThreads'>
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	gitLock: ProjectGitLock
	git?: GitSessionOptions
	/** 衍生索引的設定。 */
	workspaceIndex: WorkspaceIndexConfig
}>

/** 一次讀取從 Git 拿到的東西；`session`、`snapshot` 只在 {@link SpecSourceReader.read} 的 callback 裡有效。 */
export type SpecSourceContent = Readonly<{
	source: HandoffSource
	commit: string
	/** 來源的內容包含哪些 commit 的歷史（D394）：來源的 commit；合併變更集的預覽再加上它要 merge 進來的那個來源分支 commit。 */
	contains: readonly string[]
	/** 來源是變更集時：它的 base（目標分支同步到的 commit，資料庫在這一刻記的）。長期分支沒有。 */
	baseCommit?: string
	index: DerivedIndex
	snapshot: WorkspaceSnapshot
	session: GitSession
	clone: string
	workspacePath: string
}>

export type SpecSourceReader = Readonly<{
	/** 專案、成員身分和專案狀態（每次讀資料庫；token 重新計算，22 §1.2）。回傳專案 ID。 */
	begin(idOrSlug: string, actor: ProjectActor): Promise<string>
	sourceOf(at: SpecAt): HandoffSource
	/** 等過一段時間之後再確認一次：還讀得到這個專案，來源也還能讀（變更集沒有關閉、分支還是長期分支）。 */
	recheck(idOrSlug: string, actor: ProjectActor, source: HandoffSource): Promise<void>
	/**
	 * 來源目前的內容。只拿 git 鎖的共用（重新 clone 時等待）：commit 不會變，變更集讀的是資料庫在這一刻記的 head。同一個 tree 的索引是
	 * 快取的。
	 */
	read<T>(projectId: string, source: HandoffSource, use: (content: SpecSourceContent) => Promise<T>): Promise<T>
	/**
	 * 錨定在這些 ID 上的留言串，連同所屬變更集現在的狀態（D391：已經 merge 的照長期分支上的算，被放棄的和別的還開著的不算）。查不到
	 * 紀錄的變更集不帶狀態。已經 merge 的另外標出來源（`sourceCommits`，{@link SpecSourceContent.contains}）有沒有包含那次 merge 的 commit
	 * （D394）：merge 進別條長期分支、來源還沒有那個 commit 的不算。紀錄上沒有 commit，或 commit 不在這個 clone 裡，當成沒有包含；git 答不
	 * 出來（不是「是」也不是「不是」）時不猜，照來源讀不到回報，免得阻擋性的留言串被漏掉。
	 */
	threadsOf(projectId: string, anchorIds: readonly string[], sourceCommits: readonly string[]): Promise<readonly HandoffThread[]>
	gitOptions(): Promise<GitSessionOptions>
}>

/**
 * 留言串在交接和覆蓋裡要看的部分；錨定在主題或變更集上的不算。標記刪除的 Decision 內容是空的，不帶；有種類的例外（W-03h2）：說明被標記
 * 刪除時種類、綁定和效力不變（D298），照樣帶，`text` 是空的。所屬變更集的狀態由 {@link SpecSourceReader.threadsOf} 補上。
 */
function handoffThreadOf(thread: ReviewThreadView): HandoffThread | undefined {
	const anchor = thread.anchor
	if (!('node' in anchor) && !('resourceId' in anchor)) return undefined
	const binding = thread.decision?.kind === undefined ? undefined : { kind: thread.decision.kind, binds: thread.decision.binds ?? [], ...(thread.decision.finding ? { finding: thread.decision.finding } : {}) }
	const text = thread.decision && !thread.decision.deleted ? thread.decision.body : ''
	const decision = thread.decision && (text !== '' || binding) ? { text, recordedAt: thread.decision.recordedAt, ...(binding ? { binding } : {}) } : undefined
	return { id: thread.id, kind: thread.kind, anchor, state: thread.state, blocking: thread.blocking, changeSetId: thread.changeSetId, ...(decision ? { decision } : {}) }
}

/** 記住幾個來源的答案（{@link createSpecSourceReader} 的 `mergesIn`）。 */
const CONTAINMENT_SOURCES = 32

export function createSpecSourceReader(options: SpecSourceOptions, wording: SpecSourceWording): SpecSourceReader {
	const config = options.workspaceIndex
	/** clone 和來源的 commit → 已 merge 的 commit 在不在它的歷史裡。commit 的歷史不會變，所以不會過期；不在 clone 裡的不記。 */
	const containment = new Map<string, Map<string, boolean>>()
	const notFound = () => new ProjectError('project.not_found', 'No such project, or you are not a member of it.')

	async function begin(idOrSlug: string, actor: ProjectActor): Promise<string> {
		const projects = await options.projects()
		const project = await projects.findProject(idOrSlug)
		if (!project) throw notFound()
		if (actor.kind !== 'account') throw notFound()
		if (actor.via) {
			if (actor.via.projectId !== project.id || !options.tokens) throw notFound()
			if (!(await (await options.tokens()).recheck(actor.via.tokenId, project.id)).ok) throw notFound()
		}
		else if (!await projects.membership(project.id, actor.accountId)) throw notFound()
		const state = await projects.projectState(project.id)
		if (!state || state.deleted) throw notFound()
		const refusal = projectRefusal(state, 'content.read')
		if (refusal) throw new ProjectStateError(refusal)
		return project.id
	}

	function sourceOf(at: SpecAt): HandoffSource {
		const branch = (at as { branch?: unknown }).branch
		const changeSetId = (at as { changeSetId?: unknown }).changeSetId
		if ((branch === undefined) === (changeSetId === undefined) || (branch !== undefined && (typeof branch !== 'string' || branch === '')) || (changeSetId !== undefined && (typeof changeSetId !== 'string' || changeSetId === '')))
			throw wording.fail('invalid_input', wording.invalidAt)
		return branch !== undefined ? { branch: branch as string } : { changeSetId: changeSetId as string }
	}

	function isPlainBranchName(branch: string): boolean {
		try {
			return normalizeBranchName(branch) === branch
		}
		catch (error) {
			if (error instanceof RepositoryError) return false
			throw error
		}
	}

	async function gitOptions(): Promise<GitSessionOptions> {
		return { ...options.git, temporaryDirectory: options.git?.temporaryDirectory ?? await gitTemporaryDirectory(options.dataDirectory) }
	}

	/** 來源能不能讀；能讀時怎麼取得它的 commit。 */
	async function locate(projectId: string, source: HandoffSource) {
		const clone = projectDataLayout(options.dataDirectory, projectId).clone
		let commitOf: (session: GitSession) => Promise<string>
		let what: string
		// 合併變更集的 head 只有目標分支一個 parent，來源分支的 commit 要到 merge 時才成為 parent；它的內容卻已經在預覽裡。
		let alsoContains: readonly string[] = []
		let baseCommit: string | undefined
		if ('changeSetId' in source) {
			const record = isUuidV7(source.changeSetId) ? await (await options.changeSets()).get(projectId, source.changeSetId) : undefined
			if (!record || record.state !== 'open') throw wording.fail('source_not_found', wording.changeSetNotOpen(source.changeSetId))
			commitOf = async () => record.headCommit
			baseCommit = record.baseCommit
			if (record.source) alsoContains = [record.source.commit]
			what = `change set ${source.changeSetId}`
		}
		else {
			const branch = source.branch
			const longLived = await options.workspaceSettings().longLivedBranches(projectId)
			// 分支要是一個分支名稱本身：`release/1~1` 符合 `release/*`，交給 git 卻會解析成另一個 commit。
			if (!isPlainBranchName(branch) || !matchesAnyBranchPattern(longLived, branch)) throw wording.fail('source_not_found', wording.notLongLived(branch, longLived))
			commitOf = async (session) => {
				const found = await resolveCommit(session, clone, `refs/remotes/origin/${branch}`)
				if (found === undefined) throw wording.fail('source_not_found', `${branch} is not on the remote (as of the last fetch).`)
				return found
			}
			what = branch
		}
		return { commitOf, what, alsoContains, baseCommit }
	}

	async function recheck(idOrSlug: string, actor: ProjectActor, source: HandoffSource): Promise<void> {
		await locate(await begin(idOrSlug, actor), source)
	}

	async function read<T>(projectId: string, source: HandoffSource, use: (content: SpecSourceContent) => Promise<T>): Promise<T> {
		const repository = await (await options.repositories()).repository(projectId)
		if (!repository) throw notFound()
		const clone = projectDataLayout(options.dataDirectory, projectId).clone
		const { commitOf, what, alsoContains, baseCommit } = await locate(projectId, source)
		const git = await gitOptions()
		try {
			return await options.gitLock.shared(projectId, () => withGitSession({ kind: 'none' }, async (session) => {
				const commit = await commitOf(session)
				const snapshot = await gitTreeSnapshot(session, clone, { commit, workspacePath: repository.workspacePath })
				const index = await buildDerivedIndex(snapshot, config)
				return use({ source, commit, contains: [commit, ...alsoContains], ...(baseCommit === undefined ? {} : { baseCommit }), index, snapshot, session, clone, workspacePath: repository.workspacePath })
			}, git))
		}
		catch (error) {
			if (error instanceof SnapshotReadError || error instanceof ChangeSetGitError) {
				log.warn(`specdesk: reading ${what} of project ${projectId} for ${wording.purpose} failed: ${error.message}`)
				throw wording.fail('source_unavailable', `${what} cannot be read right now; try again.`)
			}
			throw error
		}
	}

	/** `commits` 裡哪些在來源的歷史裡（D394）；git 答不出來時不猜，當成來源讀不到。 */
	async function mergesIn(projectId: string, commits: readonly string[], sourceCommits: readonly string[]): Promise<ReadonlySet<string>> {
		const clone = projectDataLayout(options.dataDirectory, projectId).clone
		const key = [clone, ...sourceCommits].join('\0')
		const answers = containment.get(key) ?? new Map<string, boolean>()
		containment.delete(key)
		containment.set(key, answers)
		if (containment.size > CONTAINMENT_SOURCES) containment.delete(containment.keys().next().value!)
		const open = commits.filter(commit => isCommitId(commit) && !answers.has(commit))
		if (open.length > 0) {
			try {
				const { known, contained } = await options.gitLock.shared(projectId, async () => withGitSession({ kind: 'none' }, session => containedCommits(session, clone, open, sourceCommits), await gitOptions()))
				for (const commit of known) answers.set(commit, contained.has(commit))
			}
			catch (error) {
				if (!(error instanceof ChangeSetGitError)) throw error
				log.warn(`specdesk: checking which merged change sets are in ${sourceCommits.join(', ')} of project ${projectId} for ${wording.purpose} failed: ${error.message}`)
				throw wording.fail('source_unavailable', 'The source cannot be read right now; try again.')
			}
		}
		return new Set(commits.filter(commit => answers.get(commit) === true))
	}

	async function threadsOf(projectId: string, anchorIds: readonly string[], sourceCommits: readonly string[]): Promise<readonly HandoffThread[]> {
		const threads = (await options.reviews().anchoredThreads(projectId, anchorIds)).flatMap((thread) => {
			const found = handoffThreadOf(thread)
			return found ? [found] : []
		})
		const owners = [...new Set(threads.flatMap(thread => thread.changeSetId !== null && isUuidV7(thread.changeSetId) ? [thread.changeSetId] : []))]
		if (owners.length === 0) return threads
		const changeSets = await options.changeSets()
		const states = new Map<string, ChangeSetState>()
		const merges = new Map<string, string>()
		for (const id of owners) {
			const record = await changeSets.get(projectId, id)
			if (!record) continue
			states.set(id, record.state)
			if (record.state === 'merged' && record.mergedCommit !== null) merges.set(id, record.mergedCommit)
		}
		const contained = merges.size > 0 ? await mergesIn(projectId, [...merges.values()], sourceCommits) : new Set<string>()
		return threads.map((thread) => {
			const state = thread.changeSetId === null ? undefined : states.get(thread.changeSetId)
			if (state === undefined) return thread
			return state === 'merged' ? { ...thread, changeSetState: state, mergeInSource: contained.has(merges.get(thread.changeSetId!) ?? '') } : { ...thread, changeSetState: state }
		})
	}

	return Object.freeze({ begin, sourceOf, recheck, read, threadsOf, gitOptions })
}
