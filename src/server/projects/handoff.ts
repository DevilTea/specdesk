import { revisionForBytes } from '../../persistence/file-native'
import type { ChangeSetStore } from '../../platform/change-sets/store'
import type { DerivedIndex, WorkspaceIndexConfig } from '../../platform/derived-index/index'
import { buildDerivedIndex } from '../../platform/derived-index/index'
import { gitTreeSnapshot, SnapshotReadError } from '../../platform/derived-index/snapshot'
import { ChangeSetGitError, isCommitId, resolveCommit } from '../../platform/git/change-sets'
import { FIXTURE_RESOURCE_KIND } from '../../platform/fixtures/fixture'
import type { GitSession, GitSessionOptions } from '../../platform/git/isolated-git'
import {
	buildHandoffMaterials,
	handoffContentReader,
	handoffFiles,
	HandoffRequestError,
	pageHandoffItems,
	parseHandoffUri,
	pinHandoffScope,
	type HandoffContext,
	type HandoffDetail,
	type HandoffInput,
	type HandoffItem,
	type HandoffItemContent,
	type HandoffMaterials,
	type HandoffStale,
} from '../../platform/handoff/context'
import { expandHandoffScope, HandoffScopeError, type HandoffExpansion } from '../../platform/handoff/expansion'
import { keepsItem, materialFilter, MATERIALS_INPUT_MESSAGE, normalizeMaterials, selects, type SpecMaterial } from '../../platform/handoff/materials'
import { compareHandoffPins, trackedPins, type HandoffSource, type TrackedPins } from '../../platform/handoff/pinned'
import type { ImpactPolicy } from '../../platform/impact/semantic-diff'
import { LIFECYCLE_RESOURCE_KIND } from '../../platform/semantic/schema'
import type { ProjectActor, ProjectService } from '../../platform/projects/service'
import type { TokenService } from '../../platform/projects/tokens'
import type { ProjectRepositoryStore } from '../../platform/repositories/store'
import { PRODUCT_IMPACT_POLICY } from '../../product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import type { ClaimGate } from '../../platform/semantic/claim-plan'
import { sourceOwner } from './claim-owners'
import { isCurrent, whenChecked } from './claim-wait'
import { releaseClaims } from '../../platform/semantic/claim-runner'
import { limited, unavailableDiagnostic } from './workspace-validation'
import type { ProjectGitLock } from './git-lock'
import type { ReviewService } from './reviews'
import { createSpecSourceReader, type SpecAt } from './spec-source'
import { blockingCoverageGapsOf, type CoverageGapKind } from '../../platform/workspace/settings'
import type { WorkspaceSettingsService } from './workspace-settings'

/**
 * 交接的讀取（W-03h1、P1-16；18 §2、24 §1 的 `get_spec_materials`、29 §8；D78、D84、D281、D461）。內容怎麼組在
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
 * - **材料種類**（18 §2「材料種類」，D461）：`materials` 選填，不給時全給。給了時只帶表頭、範圍節點、`references`、動機 Story 和選到的
 *   材料；`contextId`、過期和 `stale.changes` 只看選到的材料和一律回傳的節點。`uri` 帶著材料清單，用它讀一個節點時照同樣的材料重算，
 *   沒選的材料的節點照「不在交接裡」拒絕。HTTP 的整份輸出和 MCP 收同樣的 `materials`（D478）。
 */

export type HandoffAt = SpecAt

export type HandoffQuery = Readonly<{
	at: HandoffAt
	/** 範圍：一個 Feature、Rule、Scenario 或 Lifecycle 的 ID。 */
	scope: string
	/** 選到的材料種類（D461）；不給時全給。空陣列或不認得的值照 `handoff.invalid_input` 拒絕（HTTP 和 MCP 的 schema 先擋）。 */
	materials?: readonly string[]
	detail?: HandoffDetail
	/** 之前讀到的那一份（判斷過期）。 */
	contextId?: string
	/** 之前那一份的 `pinned.gitCommit`（列出過期的差別）。 */
	gitCommit?: string
}>

export type HandoffPageQuery = HandoffQuery & Readonly<{ cursor?: string; limit?: number }>

export type HandoffReadQuery = Readonly<{ uri: string; gitCommit?: string }>

/** 整份交接（HTTP，D78），沒有給 `materials` 時：全部的材料（Workbench 讀的就是這一種）。 */
export type HandoffContextView = HandoffContext & Readonly<{ totalItems: number; stale?: HandoffStale }>

/** 整份交接（HTTP），給了 `materials` 時沒選的欄位不出現（D461）。 */
export type HandoffMaterialsView = HandoffMaterials & Readonly<{ totalItems: number; stale?: HandoffStale }>

/** 分頁的交接（MCP）：第一頁帶表頭，之後每一頁只帶 `contextId` 和項目。 */
export type HandoffPageView
	= | (Omit<HandoffMaterials, 'items'> & Readonly<{ items: readonly HandoffItem[]; totalItems: number; nextCursor?: string; stale?: HandoffStale }>)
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
	context(idOrSlug: string, actor: ProjectActor, query: HandoffQuery): Promise<HandoffMaterialsView>
	page(idOrSlug: string, actor: ProjectActor, query: HandoffPageQuery): Promise<HandoffPageView>
	read(idOrSlug: string, actor: ProjectActor, query: HandoffReadQuery): Promise<HandoffReadView>
}>

export type HandoffServiceOptions = Readonly<{
	projects: () => Promise<ProjectService>
	changeSets: () => Promise<ChangeSetStore>
	tokens?: () => Promise<TokenService>
	repositories: () => Promise<ProjectRepositoryStore>
	/** 長期分支的清單（以專案預設分支上的 Workspace 設定為準，D166）。呼叫時不持有 git 鎖。 */
	workspaceSettings: () => Pick<WorkspaceSettingsService, 'longLivedBranches'> & Partial<Pick<WorkspaceSettingsService, 'readAt'>>
	/** 錨定在交接內容上的留言串（資料庫和歸檔的）。 */
	reviews: () => Pick<ReviewService, 'anchoredThreads'>
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	gitLock: ProjectGitLock
	git?: GitSessionOptions
	/** 範圍內的主張還沒有結果時最多等多久（預設 {@link CLAIM_WAIT_MS}）。 */
	checksWaitMs?: number
	/** 衍生索引的設定；預設是產品的設定。 */
	workspaceIndex?: WorkspaceIndexConfig
	/** 節點 digest 的規則；預設是產品的設定（和語意 diff、Review 留言串相同，D247）。 */
	impactPolicy?: ImpactPolicy
}>

/** 一次讀取從 Git 拿到的東西：來源的 commit、索引、展開的範圍和交接會帶的檔案的 revision；`previous` 是呼叫端說的那個 commit 的 `pinned`。 */
type Loaded = Readonly<{
	source: HandoffSource
	/** 選到的材料（D461）；不給時全給。 */
	materials?: readonly SpecMaterial[]
	commit: string
	/** 來源的內容包含哪些 commit 的歷史（D394）：來源的 commit；合併變更集的預覽再加上它要 merge 進來的那個來源分支 commit。 */
	contains: readonly string[]
	index: DerivedIndex
	expansion: HandoffExpansion
	revisionOf: (file: string) => string | undefined
	previous?: Readonly<{ commit: string; tracked: TrackedPins; contextId: string }>
	/** 來源是變更集、要組整份交接時：base 的索引（D459），讀不到時是 null；長期分支、只讀一個節點時沒有。 */
	base?: Readonly<{ commit: string; index: DerivedIndex }> | null
}>

/** 一次讀取：誰讀的、讀到的內容。 */
type Reading = Readonly<{ idOrSlug: string; actor: ProjectActor; projectId: string; loaded: Loaded }>

export function createHandoffService(options: HandoffServiceOptions): HandoffService {
	const config = options.workspaceIndex ?? PRODUCT_WORKSPACE_INDEX
	const policy = options.impactPolicy ?? PRODUCT_IMPACT_POLICY
	const invalid = (message: string) => new HandoffRequestError('handoff.invalid_input', message)

	// 來源、權限、專案狀態和留言串的判斷和 Workbench 的語意規格畫面共用（`spec-source.ts`）。
	const sources = createSpecSourceReader({ ...options, workspaceIndex: config }, {
		purpose: 'a handoff',
		fail: (failure, message) => new HandoffRequestError(`handoff.${failure}`, message),
		invalidAt: 'at names the source of the handoff (D84, no default): { branch } for a long-lived branch, or { changeSetId } for a preview of an open change set.',
		changeSetNotOpen: changeSetId => `No open change set ${JSON.stringify(changeSetId)} in this project to preview a handoff from; read the long-lived branch it was merged into with at: { branch } instead (D84).`,
		notLongLived: (branch, longLived) => `${branch} is not a long-lived branch (${longLived.join(', ')}; D83, D84); a handoff reads a long-lived branch, or previews an open change set with at: { changeSetId }.`,
	})
	const { begin, sourceOf } = sources

	function materialsOf(value: readonly string[] | undefined): readonly SpecMaterial[] | undefined {
		if (value === undefined) return undefined
		const materials = normalizeMaterials(value)
		if (!materials) throw invalid(MATERIALS_INPUT_MESSAGE)
		return materials
	}

	function previousCommitOf(value: string | undefined): string | undefined {
		if (value === undefined) return undefined
		if (!isCommitId(value)) throw invalid('gitCommit is pinned.gitCommit of the context you read before: a full commit ID.')
		return value
	}

	/**
	 * 來源目前的內容（`spec-source.ts`）。只讀交接會帶的檔案算 revision（{@link handoffFiles}），不讀整個 Workspace；同一個 tree 的索引是快取的。
	 * `withBase`：來源是變更集時另外讀它的 base 的索引（`readiness` 的 `preExisting`，D459）；沒選 `readiness` 時不讀。
	 */
	function load(projectId: string, source: HandoffSource, scope: string, materials: readonly SpecMaterial[] | undefined, previousCommit: string | undefined, withBase: boolean): Promise<Loaded> {
		return sources.read(projectId, source, async ({ session, clone, workspacePath, commit, contains, baseCommit, snapshot, index }) => {
			const expansion = expandHandoffScope(index, scope)
			const revisions = new Map<string, string>()
			for (const [file, bytes] of await snapshot.read(handoffFiles(index, expansion))) revisions.set(file, revisionForBytes(bytes))
			const previous = previousCommit === undefined ? undefined : await pinnedAt(session, clone, workspacePath, source, scope, materials, previousCommit)
			const base = withBase && selects(materials, 'readiness') && baseCommit !== undefined ? await baseAt(session, clone, workspacePath, baseCommit) : undefined
			return { source, ...(materials === undefined ? {} : { materials }), commit, contains, index, expansion, revisionOf: (file: string) => revisions.get(file), ...(previous ? { previous } : {}), ...(base === undefined ? {} : { base }) }
		})
	}

	/** 變更集的 base 的索引（D459）。Git 資料遺失、讀不到時是 null：照樣回傳交接，只是不標 `preExisting`（和 `validate_change_set` 相同）。 */
	async function baseAt(session: GitSession, clone: string, workspacePath: string, commit: string): Promise<Readonly<{ commit: string; index: DerivedIndex }> | null> {
		try {
			return { commit, index: await buildDerivedIndex(await gitTreeSnapshot(session, clone, { commit, workspacePath }), config) }
		}
		catch (error) {
			if (error instanceof SnapshotReadError) return null
			throw error
		}
	}

	/** 之前那個 commit 的 `pinned`（過期時列差別用）。commit 不在這個 clone、讀不到，或範圍在那裡不存在時是 undefined。 */
	async function pinnedAt(session: GitSession, clone: string, workspacePath: string, source: HandoffSource, scope: string, materials: readonly SpecMaterial[] | undefined, value: string): Promise<Loaded['previous']> {
		try {
			const commit = await resolveCommit(session, clone, value)
			if (commit === undefined) return undefined
			const index = await buildDerivedIndex(await gitTreeSnapshot(session, clone, { commit, workspacePath }), config)
			const { tracked, contextId } = pinHandoffScope({ index, policy, source, scope, gitCommit: commit, ...(materials === undefined ? {} : { materials }) })
			return { commit, tracked, contextId }
		}
		catch (error) {
			if (error instanceof SnapshotReadError || error instanceof ChangeSetGitError || error instanceof HandoffScopeError) return undefined
			throw error
		}
	}

	/**
	 * 交接的來源上的 Workspace 設定「擋 G2 的覆蓋缺口」（`handoff.blockingCoverageGaps`，20 §2〔共識：D472〕）。以來源的內容為準〔判讀：D166 沒有列這個設定〕；讀不到、
	 * 沒有 Workspace 或設定不合法時當成都不擋（預設），`unreadable` 帶讀到的狀態，`readiness` 多一項提醒（D483 (4)）：這裡是取用材料，正式交付（第 6 階段）要拒絕（D578 (1)）。沒有提供 `readAt` 的設定服務
	 * （測試的替身）當成預設，不提醒。在 `load` 之外讀（不持有 git 鎖）。
	 */
	async function blockingGapsOf(projectId: string, loaded: Loaded): Promise<Readonly<{ gaps: ReadonlySet<CoverageGapKind>; unreadable?: string }>> {
		const service = options.workspaceSettings()
		if (service.readAt === undefined) return { gaps: new Set() }
		const read = await service.readAt(projectId, { commit: loaded.commit })
		return read.state === 'valid' ? { gaps: blockingCoverageGapsOf(read.settings) } : { gaps: new Set(), unreadable: read.state }
	}

	/**
	 * 範圍內的主張全部有結果才有交接（18 §2.1、11 §6，D499）：`readiness`、證據的層級和 `preExisting` 都讀它們，少一個就會少列矛盾。等不到時丟出 `handoff.checks_pending`，算過沒有
	 * 結果時丟出 `handoff.checks_unavailable`，不給半份材料。內容在 `load` 讀好，等的時候不佔 git 鎖；等過之後再確認一次還讀得到這個來源。`part` 是這次讀的是哪一部分：要的主張不同的讀取
	 * 用不同的名稱，才不會互相取消。
	 */
	async function checked<T>({ idOrSlug, actor, projectId, loaded }: Reading, scope: string, part: string, compute: (gate: ClaimGate, baseGate: ClaimGate) => Promise<T>): Promise<T> {
		const owner = `${sourceOwner(projectId, loaded.source, loaded.commit)}handoff:${scope}:${part}`
		const found = await whenChecked(owner, compute, options.checksWaitMs)
		if (found.state !== 'complete' && !await isCurrent(options.changeSets, projectId, loaded.source, loaded.commit)) releaseClaims(owner)
		if (found.state !== 'complete' || found.waited) await sources.recheck(idOrSlug, actor, loaded.source)
		if (found.state === 'complete') return found.value
		if (found.state === 'pending')
			throw new HandoffRequestError('handoff.checks_pending', `${found.remaining} claim(s) in the scope of this handoff are still being checked, so whether they bring a known contradiction and how strong the evidence is are not known yet (D499). Nothing is handed over until they are done; ask again in a moment, the check goes on in the background.`, { checksPending: { remaining: found.remaining } })
		throw new HandoffRequestError('handoff.checks_unavailable', `${found.claims.length} claim(s) in the scope of this handoff have no result, because the check worker stopped while checking them (D499), so nothing is handed over. Asking again tries them once more; if they keep failing, simplify or remove them in a change set.`, { diagnostics: limited(found.claims.map(claim => unavailableDiagnostic(loaded.index, claim)), 'advisory', 'claims without a result', 'changeSetId' in loaded.source ? undefined : '') })
	}

	/** 整份交接要哪些主張：選的材料、帶不帶內容、有沒有和 base 比。 */
	const partOf = (query: HandoffQuery, withBase: boolean) => JSON.stringify([query.materials ?? null, query.detail ?? null, withBase])

	async function inputOf(projectId: string, loaded: Loaded, scope: string): Promise<HandoffInput> {
		const { gaps: blockingCoverageGaps, unreadable } = await blockingGapsOf(projectId, loaded)
		return {
			...(blockingCoverageGaps.size > 0 ? { blockingCoverageGaps } : {}),
			...(unreadable === undefined ? {} : { settingsUnreadable: unreadable }),
			index: loaded.index,
			policy,
			source: loaded.source,
			scope,
			gitCommit: loaded.commit,
			revisionOf: loaded.revisionOf,
			expansion: loaded.expansion,
			threads: anchorIds => sources.threadsOf(projectId, anchorIds, loaded.contains),
			...(loaded.base === undefined ? {} : { base: loaded.base }),
			...(loaded.materials === undefined ? {} : { materials: loaded.materials }),
		}
	}

	/** 過期的標示：`presented` 是呼叫端之前讀到的 `contextId`。差別只比判斷過期的部分（選到的材料和一律回傳的節點，D461）。 */
	function staleOf(presented: string | undefined, current: Readonly<{ contextId: string; tracked: TrackedPins }>, previous: Loaded['previous']): HandoffStale | undefined {
		if (presented === undefined || presented === current.contextId) return undefined
		if (!previous || previous.contextId !== presented) return { contextId: presented }
		return { contextId: presented, pinnedAt: previous.commit, changes: compareHandoffPins(previous.tracked, current.tracked) }
	}

	// 一次計算（一個閘門）共用一個內容讀取器：項目、Lifecycle、定義從同一條 Rule 取內容時，那條 Rule 的檢視只算一次。
	const readers = new WeakMap<ClaimGate, ReturnType<typeof handoffContentReader>>()
	function readerOf(loaded: Loaded, gate: ClaimGate): ReturnType<typeof handoffContentReader> {
		let read = readers.get(gate)
		if (!read) readers.set(gate, read = handoffContentReader(loaded.index, loaded.revisionOf, gate))
		return read
	}

	async function withContent<Entry extends Readonly<{ ref: string }>>(loaded: Loaded, items: readonly Entry[], detail: HandoffDetail | undefined, gate: ClaimGate): Promise<readonly (Entry & Readonly<{ content?: HandoffItemContent }>)[]> {
		if (detail !== 'full') return items
		const read = readerOf(loaded, gate)
		const full: (Entry & Readonly<{ content?: HandoffItemContent }>)[] = []
		for (const item of items) {
			const content = await read(item.ref)
			full.push(content ? { ...item, content } : item)
		}
		return full
	}

	/** `detail: 'full'`：帶進來的 Lifecycle 和展開的定義也附上內容（名詞的摘要已經是全部）。沒選的材料照樣不帶。 */
	async function structured<Context extends HandoffMaterials>(loaded: Loaded, context: Context, detail: HandoffDetail | undefined, gate: ClaimGate): Promise<Pick<Context, 'lifecycles' | 'definitions'>> {
		return {
			...(context.lifecycles === undefined ? {} : { lifecycles: await withContent(loaded, context.lifecycles, detail, gate) }),
			...(context.definitions === undefined ? {} : { definitions: await withContent(loaded, context.definitions, detail, gate) }),
		} as Pick<Context, 'lifecycles' | 'definitions'>
	}

	/** 這一份判斷過期時比對的部分（D461）。 */
	function currentOf(loaded: Loaded, context: HandoffMaterials): Readonly<{ contextId: string; tracked: TrackedPins }> {
		return { contextId: context.contextId, tracked: trackedPins(loaded.expansion, context.pinned, loaded.materials) }
	}

	return Object.freeze({
		async context(idOrSlug: string, actor: ProjectActor, query: HandoffQuery): Promise<HandoffMaterialsView> {
			const projectId = await begin(idOrSlug, actor)
			const loaded = await load(projectId, sourceOf(query.at), query.scope, materialsOf(query.materials), previousCommitOf(query.gitCommit), true)
			const input = await inputOf(projectId, loaded, query.scope)
			return checked({ idOrSlug, actor, projectId, loaded }, query.scope, partOf(query, true), async (gate, baseGate) => {
				const context = await buildHandoffMaterials({ ...input, gate, baseGate })
				const stale = staleOf(query.contextId, currentOf(loaded, context), loaded.previous)
				return { ...context, ...await structured(loaded, context, query.detail, gate), items: await withContent(loaded, context.items, query.detail, gate), totalItems: context.items.length, ...(stale ? { stale } : {}) }
			})
		},

		async page(idOrSlug: string, actor: ProjectActor, query: HandoffPageQuery): Promise<HandoffPageView> {
			const projectId = await begin(idOrSlug, actor)
			const loaded = await load(projectId, sourceOf(query.at), query.scope, materialsOf(query.materials), previousCommitOf(query.gitCommit), query.cursor === undefined)
			const input = await inputOf(projectId, loaded, query.scope)
			return checked({ idOrSlug, actor, projectId, loaded }, query.scope, partOf(query, query.cursor === undefined), async (gate, baseGate) => {
			const context = await buildHandoffMaterials({ ...input, gate, baseGate })
			const page = pageHandoffItems(context.items, context.contextId, { ...(query.cursor === undefined ? {} : { cursor: query.cursor }), ...(query.limit === undefined ? {} : { limit: query.limit }) })
			const stale = staleOf(page.cursorContextId ?? query.contextId, currentOf(loaded, context), loaded.previous)
			const rest = {
				items: await withContent(loaded, page.items, query.detail, gate),
				totalItems: context.items.length,
				...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
				...(stale ? { stale } : {}),
			}
			// 之後的頁只帶項目：表頭在第一頁（24 §1「考慮上下文大小和分頁」）。
			if (query.cursor !== undefined) return { contextId: context.contextId, ...rest }
			return { ...context, ...await structured(loaded, context, query.detail, gate), ...rest }
			})
		},

		async read(idOrSlug: string, actor: ProjectActor, query: HandoffReadQuery): Promise<HandoffReadView> {
			const projectId = await begin(idOrSlug, actor)
			const parts = parseHandoffUri(query.uri)
			const loaded = await load(projectId, sourceOf(parts.source), parts.scope, parts.materials, previousCommitOf(query.gitCommit), false)
			const { pinned, tracked, contextId } = pinHandoffScope({ index: loaded.index, policy, source: loaded.source, scope: parts.scope, gitCommit: loaded.commit, revisionOf: loaded.revisionOf, expansion: loaded.expansion, ...(parts.materials === undefined ? {} : { materials: parts.materials }) })
			const { expansion } = loaded
			// 給了 `materials` 時，沒選的材料不在這份交接裡（D461）：只列參照的節點一律在。
			const inMaterials = parts.materials === undefined ? () => true : materialFilter(expansion, parts.materials)
			const node = expansion.nodes.find(entry => entry.id === parts.ref)
			const listed = (node && (parts.materials === undefined || keepsItem(parts.materials, node)) ? node : undefined) ?? expansion.references.find(reference => reference.id === parts.ref)
			// 整份帶進來的 Lifecycle、展開的名詞和定義（W-03h3）：定義的 `ref` 是公式、Predicate、決策表的元素 ID。
			const kind = listed?.kind ?? (inMaterials({ ref: parts.ref })
				? (expansion.lifecycles.some(lifecycle => lifecycle.id === parts.ref) ? LIFECYCLE_RESOURCE_KIND : undefined)
				?? expansion.definitions.find(definition => definition.id === parts.ref)?.kind
				?? (expansion.stories.some(story => story.id === parts.ref) ? 'story' : expansion.fixtures.some(fixture => fixture.id === parts.ref) ? FIXTURE_RESOURCE_KIND : undefined)
				: undefined)
			const content = kind === undefined ? undefined : await checked({ idOrSlug, actor, projectId, loaded }, parts.scope, parts.ref, gate => handoffContentReader(loaded.index, loaded.revisionOf, gate)(parts.ref))
			if (kind === undefined || !content)
				throw new HandoffRequestError('handoff.ref_not_in_context', `${parts.ref} is not part of the spec materials of ${parts.scope} as they are now${contextId === parts.contextId ? '' : ' (they changed since this uri was returned)'}; read them again.`)
			const digest = pinned.resources.find(resource => resource.ref === parts.ref)?.digest
			const stale = staleOf(parts.contextId, { contextId, tracked }, loaded.previous)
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
