import { isUuidV7 } from '../../domain/uuid-v7'
import { diagnostics as log } from '../../logging/diagnostics'
import { revisionForBytes } from '../../persistence/file-native'
import type { ChangeSetState, ChangeSetStore } from '../../platform/change-sets/store'
import type { DerivedIndex, WorkspaceIndexConfig } from '../../platform/derived-index/index'
import { buildDerivedIndex } from '../../platform/derived-index/index'
import { gitTreeSnapshot, SnapshotReadError } from '../../platform/derived-index/snapshot'
import { ChangeSetGitError, isCommitId, resolveCommit } from '../../platform/git/change-sets'
import { FIXTURE_RESOURCE_KIND } from '../../platform/fixtures/fixture'
import { gitTemporaryDirectory, withGitSession, type GitResult, type GitSession, type GitSessionOptions } from '../../platform/git/isolated-git'
import {
	buildHandoffContext,
	handoffContentReader,
	handoffFiles,
	HandoffRequestError,
	pageHandoffItems,
	parseHandoffUri,
	pinHandoffScope,
	type HandoffContext,
	type HandoffDetail,
	type HandoffItem,
	type HandoffItemContent,
	type HandoffStale,
} from '../../platform/handoff/context'
import { expandHandoffScope, HandoffScopeError, type HandoffExpansion } from '../../platform/handoff/expansion'
import { compareHandoffPins, type HandoffPinned, type HandoffSource } from '../../platform/handoff/pinned'
import type { HandoffThread } from '../../platform/handoff/readiness'
import type { ImpactPolicy } from '../../platform/impact/semantic-diff'
import { LIFECYCLE_RESOURCE_KIND } from '../../platform/semantic/schema'
import { ProjectError, type ProjectActor, type ProjectService } from '../../platform/projects/service'
import { projectRefusal, ProjectStateError } from '../../platform/projects/state'
import type { TokenService } from '../../platform/projects/tokens'
import { normalizeBranchName, RepositoryError, type ProjectRepositoryStore } from '../../platform/repositories/store'
import { matchesAnyBranchPattern } from '../../platform/workspace/branch-patterns'
import { PRODUCT_IMPACT_POLICY } from '../../product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import type { ProjectGitLock } from './git-lock'
import { projectDataLayout } from './layout'
import type { ReviewService, ReviewThreadView } from './reviews'
import type { WorkspaceSettingsService } from './workspace-settings'

/**
 * 交接的讀取（W-03h1、P1-16；18 §2、24 §1 的 `get_implementation_context`、29 §8；D78、D84、D281）。內容怎麼組在
 * `src/platform/handoff/*`，這裡負責來源、權限、專案狀態和過期的標示。
 *
 * - **來源**（D84）：呼叫端指定，沒有預設值。`{ branch }` 是長期分支（專案預設分支上 Workspace 設定的長期分支清單，D166）在服務最近一次
 *   fetch 的位置；`{ changeSetId }` 是開啟中的變更集的 head，產生的是預覽，標明「未核准」（`provenance.approval: 'unapproved'`）。tag
 *   還沒有做（D390：第 6 階段和 release 快照一起設計）。內容一律從 Git 物件讀（和 Review 留言串、Impact 相同），不拿變更集的鎖。
 * - **誰能讀**：所有成員（D122）；不是成員、token 失效時當成找不到專案。專案狀態照讀取的規則（`content.read`，29 §8〔推得：D236〕）：
 *   設定中和未初始化時關閉，正常、認證失效、封存時開放。
 * - **不留 bundle**（D78）：每次讀取都從來源目前的內容重算。HTTP 一次輸出整份（{@link HandoffService.context}）；MCP 分頁
 *   （{@link HandoffService.page}：第一頁帶整份的表頭和第一批項目，之後每一頁只帶項目），內容用 `uri` 按需讀取
 *   （{@link HandoffService.read}）。
 * - **過期**（18 §2.1，D281）：呼叫端帶著之前讀到的 `contextId`（直接給、在 `cursor` 裡，或在 `uri` 裡）來讀，和現在的不同就標 `stale`。
 *   判斷只看 `pinned` 的 digest 和節點清單（`contextId` 就是它們的雜湊），不看 revision 和 commit。呼叫端另外給之前那份的
 *   `gitCommit` 時，從那個 commit 重算當時的 `pinned`，`stale.changes` 列出哪些節點、例子列的 digest 變了、節點清單多了或少了誰；
 *   那個 commit 讀不到、算出來的不是呼叫端說的那一份時只標 `stale`，不列差別〔推得：D281、D78〕。
 */

export type HandoffAt = Readonly<{ branch: string }> | Readonly<{ changeSetId: string }>

export type HandoffQuery = Readonly<{
	at: HandoffAt
	/** 範圍：一個 Feature、Rule、Scenario 或 Lifecycle 的 ID。 */
	scope: string
	detail?: HandoffDetail
	/** 之前讀到的那一份（判斷過期）。 */
	contextId?: string
	/** 之前那一份的 `pinned.gitCommit`（列出過期的差別）。 */
	gitCommit?: string
}>

export type HandoffPageQuery = HandoffQuery & Readonly<{ cursor?: string; limit?: number }>

export type HandoffReadQuery = Readonly<{ uri: string; gitCommit?: string }>

/** 整份交接（HTTP，D78）。 */
export type HandoffContextView = HandoffContext & Readonly<{ totalItems: number; stale?: HandoffStale }>

/** 分頁的交接（MCP）：第一頁帶表頭，之後每一頁只帶 `contextId` 和項目。 */
export type HandoffPageView
	= | (Omit<HandoffContext, 'items'> & Readonly<{ items: readonly HandoffItem[]; totalItems: number; nextCursor?: string; stale?: HandoffStale }>)
		| Readonly<{ contextId: string; items: readonly HandoffItem[]; totalItems: number; nextCursor?: string; stale?: HandoffStale }>

/**
 * 用 `uri` 讀一個節點、一份帶進來的 Lifecycle、一個展開的名詞或定義（`kind` 是 `formula`、`predicate`、`decisionTable` 時 `ref` 是那個元素的
 * ID，W-03h3）。`digest` 是它現在 pin 的 digest（只列參照的節點沒有）；`changed` 是它和 `uri` 記的 digest 不同（`uri` 沒有 digest 時不帶）。
 */
export type HandoffReadView = Readonly<{
	contextId: string
	gitCommit: string
	ref: string
	kind: string
	digest?: string
	changed?: boolean
	content: HandoffItemContent
	stale?: HandoffStale
}>

export type HandoffService = Readonly<{
	context(idOrSlug: string, actor: ProjectActor, query: HandoffQuery): Promise<HandoffContextView>
	page(idOrSlug: string, actor: ProjectActor, query: HandoffPageQuery): Promise<HandoffPageView>
	read(idOrSlug: string, actor: ProjectActor, query: HandoffReadQuery): Promise<HandoffReadView>
}>

export type HandoffServiceOptions = Readonly<{
	projects: () => Promise<ProjectService>
	changeSets: () => Promise<ChangeSetStore>
	tokens?: () => Promise<TokenService>
	repositories: () => Promise<ProjectRepositoryStore>
	/** 長期分支的清單（以專案預設分支上的 Workspace 設定為準，D166）。呼叫時不持有 git 鎖。 */
	workspaceSettings: () => Pick<WorkspaceSettingsService, 'longLivedBranches'>
	/** 錨定在交接內容上的留言串（資料庫和歸檔的）。 */
	reviews: () => Pick<ReviewService, 'anchoredThreads'>
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	gitLock: ProjectGitLock
	git?: GitSessionOptions
	/** 衍生索引的設定；預設是產品的設定。 */
	workspaceIndex?: WorkspaceIndexConfig
	/** 節點 digest 的規則；預設是產品的設定（和語意 diff、Review 留言串相同，D247）。 */
	impactPolicy?: ImpactPolicy
}>

/** 一次讀取從 Git 拿到的東西：來源的 commit、索引、展開的範圍和交接會帶的檔案的 revision；`previous` 是呼叫端說的那個 commit 的 `pinned`。 */
type Loaded = Readonly<{
	source: HandoffSource
	commit: string
	/** 來源的內容包含哪些 commit 的歷史（D394）：來源的 commit；合併變更集的預覽再加上它要 merge 進來的那個來源分支 commit。 */
	contains: readonly string[]
	index: DerivedIndex
	expansion: HandoffExpansion
	revisionOf: (file: string) => string | undefined
	previous?: Readonly<{ commit: string; pinned: HandoffPinned; contextId: string }>
}>

/**
 * 留言串在交接裡要看的部分；錨定在主題或變更集上的不算。標記刪除的 Decision 內容是空的，不帶；有種類的例外（W-03h2）：說明被標記刪除時
 * 種類、綁定和效力不變（D298），照樣帶，`text` 是空的。所屬變更集的狀態由呼叫端補上。
 */
function handoffThreadOf(thread: ReviewThreadView): HandoffThread | undefined {
	const anchor = thread.anchor
	if (!('node' in anchor) && !('resourceId' in anchor)) return undefined
	const binding = thread.decision?.kind === undefined ? undefined : { kind: thread.decision.kind, binds: thread.decision.binds ?? [], ...(thread.decision.finding ? { finding: thread.decision.finding } : {}) }
	const text = thread.decision && !thread.decision.deleted ? thread.decision.body : ''
	const decision = thread.decision && (text !== '' || binding) ? { text, recordedAt: thread.decision.recordedAt, ...(binding ? { binding } : {}) } : undefined
	return { id: thread.id, kind: thread.kind, anchor, state: thread.state, blocking: thread.blocking, changeSetId: thread.changeSetId, ...(decision ? { decision } : {}) }
}

export function createHandoffService(options: HandoffServiceOptions): HandoffService {
	const config = options.workspaceIndex ?? PRODUCT_WORKSPACE_INDEX
	const policy = options.impactPolicy ?? PRODUCT_IMPACT_POLICY
	const notFound = () => new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
	const invalid = (message: string) => new HandoffRequestError('handoff.invalid_input', message)

	/** 專案、成員身分和專案狀態（每次讀資料庫；token 重新計算，22 §1.2）。不是成員、token 失效時當成找不到專案。 */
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

	function sourceOf(at: HandoffAt): HandoffSource {
		const branch = (at as { branch?: unknown }).branch
		const changeSetId = (at as { changeSetId?: unknown }).changeSetId
		if ((branch === undefined) === (changeSetId === undefined) || (branch !== undefined && (typeof branch !== 'string' || branch === '')) || (changeSetId !== undefined && (typeof changeSetId !== 'string' || changeSetId === '')))
			throw invalid('at names the source of the handoff (D84, no default): { branch } for a long-lived branch, or { changeSetId } for a preview of an open change set.')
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

	function previousCommitOf(value: string | undefined): string | undefined {
		if (value === undefined) return undefined
		if (!isCommitId(value)) throw invalid('gitCommit is pinned.gitCommit of the context you read before: a full commit ID.')
		return value
	}

	async function gitOptions(): Promise<GitSessionOptions> {
		return { ...options.git, temporaryDirectory: options.git?.temporaryDirectory ?? await gitTemporaryDirectory(options.dataDirectory) }
	}

	/**
	 * 來源目前的內容。只拿 git 鎖的共用（重新 clone 時等待）：commit 不會變，變更集讀的是資料庫在這一刻記的 head。只讀交接會帶的檔案算
	 * revision（{@link handoffFiles}），不讀整個 Workspace；同一個 tree 的索引是快取的。
	 */
	async function load(projectId: string, source: HandoffSource, scope: string, previousCommit?: string): Promise<Loaded> {
		const repository = await (await options.repositories()).repository(projectId)
		if (!repository) throw notFound()
		const clone = projectDataLayout(options.dataDirectory, projectId).clone
		let commitOf: (session: GitSession) => Promise<string>
		let what: string
		// 合併變更集的 head 只有目標分支一個 parent，來源分支的 commit 要到 merge 時才成為 parent；它的內容卻已經在預覽裡。
		let alsoContains: readonly string[] = []
		if ('changeSetId' in source) {
			const record = isUuidV7(source.changeSetId) ? await (await options.changeSets()).get(projectId, source.changeSetId) : undefined
			if (!record || record.state !== 'open')
				throw new HandoffRequestError('handoff.source_not_found', `No open change set ${JSON.stringify(source.changeSetId)} in this project to preview a handoff from; read the long-lived branch it was merged into with at: { branch } instead (D84).`)
			commitOf = async () => record.headCommit
			if (record.source) alsoContains = [record.source.commit]
			what = `change set ${source.changeSetId}`
		}
		else {
			const branch = source.branch
			const longLived = await options.workspaceSettings().longLivedBranches(projectId)
			// 分支要是一個分支名稱本身：`release/1~1` 符合 `release/*`，交給 git 卻會解析成另一個 commit。
			if (!isPlainBranchName(branch) || !matchesAnyBranchPattern(longLived, branch))
				throw new HandoffRequestError('handoff.source_not_found', `${branch} is not a long-lived branch (${longLived.join(', ')}; D83, D84); a handoff reads a long-lived branch, or previews an open change set with at: { changeSetId }.`)
			commitOf = async (session) => {
				const found = await resolveCommit(session, clone, `refs/remotes/origin/${branch}`)
				if (found === undefined) throw new HandoffRequestError('handoff.source_not_found', `${branch} is not on the remote (as of the last fetch).`)
				return found
			}
			what = branch
		}
		const git = await gitOptions()
		try {
			return await options.gitLock.shared(projectId, () => withGitSession({ kind: 'none' }, async (session) => {
				const commit = await commitOf(session)
				const snapshot = await gitTreeSnapshot(session, clone, { commit, workspacePath: repository.workspacePath })
				const index = await buildDerivedIndex(snapshot, config)
				const expansion = expandHandoffScope(index, scope)
				const revisions = new Map<string, string>()
				for (const [file, bytes] of await snapshot.read(handoffFiles(index, expansion))) revisions.set(file, revisionForBytes(bytes))
				const previous = previousCommit === undefined ? undefined : await pinnedAt(session, clone, repository.workspacePath, source, scope, previousCommit)
				return { source, commit, contains: [commit, ...alsoContains], index, expansion, revisionOf: (file: string) => revisions.get(file), ...(previous ? { previous } : {}) }
			}, git))
		}
		catch (error) {
			if (error instanceof SnapshotReadError || error instanceof ChangeSetGitError) {
				log.warn(`specdesk: reading ${what} of project ${projectId} for a handoff failed: ${error.message}`)
				throw new HandoffRequestError('handoff.source_unavailable', `${what} cannot be read right now; try again.`)
			}
			throw error
		}
	}

	/** 之前那個 commit 的 `pinned`（過期時列差別用）。commit 不在這個 clone、讀不到，或範圍在那裡不存在時是 undefined。 */
	async function pinnedAt(session: GitSession, clone: string, workspacePath: string, source: HandoffSource, scope: string, value: string): Promise<Loaded['previous']> {
		try {
			const commit = await resolveCommit(session, clone, value)
			if (commit === undefined) return undefined
			const index = await buildDerivedIndex(await gitTreeSnapshot(session, clone, { commit, workspacePath }), config)
			const { pinned, contextId } = pinHandoffScope({ index, policy, source, scope, gitCommit: commit })
			return { commit, pinned, contextId }
		}
		catch (error) {
			if (error instanceof SnapshotReadError || error instanceof ChangeSetGitError || error instanceof HandoffScopeError) return undefined
			throw error
		}
	}

	/**
	 * 錨定在交接內容上的留言串，連同所屬變更集現在的狀態（D391：已經 merge 的照長期分支上的算，被放棄的和別的還開著的不算）。查不到
	 * 紀錄的變更集不帶狀態，交接不算它的留言串。已經 merge 的另外標出來源（`sourceCommits`，{@link Loaded.contains}）有沒有包含那次 merge 的 commit（D394）：
	 * merge 進別條長期分支、來源還沒有那個 commit 的不算。紀錄上沒有 commit，或 commit 不在這個 clone 裡，當成沒有包含；git 答不出來
	 * （不是「是」也不是「不是」）時不猜，照來源讀不到回報，免得阻擋性的留言串被漏掉。
	 */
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
		const contained = new Set<string>()
		if (merges.size > 0) {
			const clone = projectDataLayout(options.dataDirectory, projectId).clone
			const git = await gitOptions()
			const unavailable = (detail: string) => {
				log.warn(`specdesk: checking which merged change sets are in ${sourceCommits.join(', ')} of project ${projectId} for a handoff failed: ${detail}`)
				return new HandoffRequestError('handoff.source_unavailable', 'The source cannot be read right now; try again.')
			}
			try {
				await options.gitLock.shared(projectId, () => withGitSession({ kind: 'none' }, async (session) => {
					// git 只有乾淨地回答「沒有」（exit 1，沒有逾時）才算沒有；其他失敗不當成答案。
					const saysNo = (result: Extract<GitResult, { ok: false }>) => result.exitCode === 1 && !result.timedOut
					for (const [id, merged] of merges) {
						if (!isCommitId(merged)) continue
						const known = await session.run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${merged}^{commit}`], { cwd: clone })
						if (!known.ok) {
							if (saysNo(known)) continue
							throw unavailable(known.stderr.trim() || `git rev-parse exited with ${known.exitCode}`)
						}
						for (const commit of sourceCommits) {
							const result = await session.run(['merge-base', '--is-ancestor', merged, commit], { cwd: clone })
							if (result.ok) {
								contained.add(id)
								break
							}
							if (!saysNo(result)) throw unavailable(result.stderr.trim() || `git merge-base exited with ${result.exitCode}`)
						}
					}
				}, git))
			}
			catch (error) {
				if (!(error instanceof ChangeSetGitError)) throw error
				throw unavailable(error.message)
			}
		}
		return threads.map((thread) => {
			const state = thread.changeSetId === null ? undefined : states.get(thread.changeSetId)
			if (state === undefined) return thread
			return state === 'merged' ? { ...thread, changeSetState: state, mergeInSource: contained.has(thread.changeSetId!) } : { ...thread, changeSetState: state }
		})
	}

	function build(projectId: string, loaded: Loaded, scope: string): Promise<HandoffContext> {
		return buildHandoffContext({
			index: loaded.index,
			policy,
			source: loaded.source,
			scope,
			gitCommit: loaded.commit,
			revisionOf: loaded.revisionOf,
			expansion: loaded.expansion,
			threads: anchorIds => threadsOf(projectId, anchorIds, loaded.contains),
		})
	}

	/** 過期的標示：`presented` 是呼叫端之前讀到的 `contextId`。 */
	function staleOf(presented: string | undefined, current: Readonly<{ contextId: string; pinned: HandoffPinned }>, previous: Loaded['previous']): HandoffStale | undefined {
		if (presented === undefined || presented === current.contextId) return undefined
		if (!previous || previous.contextId !== presented) return { contextId: presented }
		return { contextId: presented, pinnedAt: previous.commit, changes: compareHandoffPins(previous.pinned, current.pinned) }
	}

	// 一次讀取（一個 `Loaded`）共用一個內容讀取器：項目、Lifecycle、定義從同一條 Rule 取內容時，那條 Rule 的檢視只算一次。
	const readers = new WeakMap<Loaded, ReturnType<typeof handoffContentReader>>()
	function readerOf(loaded: Loaded): ReturnType<typeof handoffContentReader> {
		let read = readers.get(loaded)
		if (!read) readers.set(loaded, read = handoffContentReader(loaded.index, loaded.revisionOf))
		return read
	}

	async function withContent<Entry extends Readonly<{ ref: string }>>(loaded: Loaded, items: readonly Entry[], detail: HandoffDetail | undefined): Promise<readonly (Entry & Readonly<{ content?: HandoffItemContent }>)[]> {
		if (detail !== 'full') return items
		const read = readerOf(loaded)
		const full: (Entry & Readonly<{ content?: HandoffItemContent }>)[] = []
		for (const item of items) {
			const content = await read(item.ref)
			full.push(content ? { ...item, content } : item)
		}
		return full
	}

	/** `detail: 'full'`：帶進來的 Lifecycle 和展開的定義也附上內容（名詞的摘要已經是全部）。 */
	async function structured(loaded: Loaded, context: HandoffContext, detail: HandoffDetail | undefined): Promise<Pick<HandoffContext, 'lifecycles' | 'definitions'>> {
		return { lifecycles: await withContent(loaded, context.lifecycles, detail), definitions: await withContent(loaded, context.definitions, detail) }
	}

	return Object.freeze({
		async context(idOrSlug: string, actor: ProjectActor, query: HandoffQuery): Promise<HandoffContextView> {
			const projectId = await begin(idOrSlug, actor)
			const loaded = await load(projectId, sourceOf(query.at), query.scope, previousCommitOf(query.gitCommit))
			const context = await build(projectId, loaded, query.scope)
			const stale = staleOf(query.contextId, context, loaded.previous)
			return { ...context, ...await structured(loaded, context, query.detail), items: await withContent(loaded, context.items, query.detail), totalItems: context.items.length, ...(stale ? { stale } : {}) }
		},

		async page(idOrSlug: string, actor: ProjectActor, query: HandoffPageQuery): Promise<HandoffPageView> {
			const projectId = await begin(idOrSlug, actor)
			const loaded = await load(projectId, sourceOf(query.at), query.scope, previousCommitOf(query.gitCommit))
			const context = await build(projectId, loaded, query.scope)
			const page = pageHandoffItems(context.items, context.contextId, { ...(query.cursor === undefined ? {} : { cursor: query.cursor }), ...(query.limit === undefined ? {} : { limit: query.limit }) })
			const stale = staleOf(page.cursorContextId ?? query.contextId, context, loaded.previous)
			const rest = {
				items: await withContent(loaded, page.items, query.detail),
				totalItems: context.items.length,
				...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
				...(stale ? { stale } : {}),
			}
			// 之後的頁只帶項目：表頭在第一頁（24 §1「考慮上下文大小和分頁」）。
			if (query.cursor !== undefined) return { contextId: context.contextId, ...rest }
			return { ...context, ...await structured(loaded, context, query.detail), ...rest }
		},

		async read(idOrSlug: string, actor: ProjectActor, query: HandoffReadQuery): Promise<HandoffReadView> {
			const projectId = await begin(idOrSlug, actor)
			const parts = parseHandoffUri(query.uri)
			const loaded = await load(projectId, sourceOf(parts.source), parts.scope, previousCommitOf(query.gitCommit))
			const { pinned, contextId } = pinHandoffScope({ index: loaded.index, policy, source: loaded.source, scope: parts.scope, gitCommit: loaded.commit, revisionOf: loaded.revisionOf, expansion: loaded.expansion })
			const { expansion } = loaded
			const listed = expansion.nodes.find(node => node.id === parts.ref) ?? expansion.references.find(reference => reference.id === parts.ref)
			// 整份帶進來的 Lifecycle、展開的名詞和定義（W-03h3）：定義的 `ref` 是公式、Predicate、決策表的元素 ID。
			const kind = listed?.kind
				?? (expansion.lifecycles.some(lifecycle => lifecycle.id === parts.ref) ? LIFECYCLE_RESOURCE_KIND : undefined)
				?? expansion.definitions.find(definition => definition.id === parts.ref)?.kind
				?? (expansion.stories.some(story => story.id === parts.ref) ? 'story' : expansion.fixtures.some(fixture => fixture.id === parts.ref) ? FIXTURE_RESOURCE_KIND : undefined)
			const content = kind === undefined ? undefined : await handoffContentReader(loaded.index, loaded.revisionOf)(parts.ref)
			if (kind === undefined || !content)
				throw new HandoffRequestError('handoff.ref_not_in_context', `${parts.ref} is not part of the Implementation Context of ${parts.scope} as it is now${contextId === parts.contextId ? '' : ' (the context changed since this uri was returned)'}; read the context again.`)
			const digest = pinned.resources.find(resource => resource.ref === parts.ref)?.digest
			const stale = staleOf(parts.contextId, { contextId, pinned }, loaded.previous)
			return {
				contextId,
				gitCommit: loaded.commit,
				ref: parts.ref,
				kind,
				...(digest === undefined ? {} : { digest }),
				...(parts.digest === undefined || digest === undefined ? {} : { changed: parts.digest !== digest }),
				content,
				...(stale ? { stale } : {}),
			}
		},
	})
}
