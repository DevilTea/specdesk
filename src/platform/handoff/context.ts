import type { Diagnostic, JsonObject } from '../../domain/validation'
import { isRecord } from '../../domain/validation'
import type { DerivedIndex, IndexedResource } from '../derived-index/index'
import { FIXTURE_RESOURCE_KIND } from '../fixtures/fixture'
import { pinDigestOf, type ImpactPolicy } from '../impact/semantic-diff'
import { anchorsOf } from '../semantic/anchors'
import { computeCoverage, type CoverageDecision, type CoverageEvidence, type CoverageRowStatus } from '../semantic/coverage'
import { FragmentDisplay } from '../semantic/fragment-display'
import { indexSemanticSource } from '../semantic/index-contributors'
import { readSemanticNodeById, type SemanticNodeView } from '../semantic/reads'
import { LIFECYCLE_RESOURCE_KIND, RULE_PARENT_FIELD, SCENARIO_SECTIONS } from '../semantic/schema'
import { expandHandoffScope, type ExpandedRole, type HandoffExpansion, type HandoffScopeErrorCode, type HandoffScopeKind } from './expansion'
import { handoffContextId, pinHandoff, type HandoffPinChanges, type HandoffPinned, type HandoffSource } from './pinned'
import { computeHandoffReadiness, countsInHandoff, handoffAnchorIds, type HandoffDecision, type HandoffReadiness, type HandoffThread, type HandoffUnresolved } from './readiness'
import { knownContradictionsIn, validationOf, waiverEvaluator } from './waivers'

/**
 * Implementation Context 的組裝（W-03h1、P1-16；18 §2「輸出」）：範圍展開（`expansion.ts`）、`pinned`（`pinned.ts`）、`readiness`
 * （`readiness.ts`），加上每個項目的摘要、Rule 的證據、動機 Story 的摘要、範例資料、只列參照的節點和 `provenance`。
 *
 * - **來源**（18 §2「輸入」，D84）：長期分支或變更集，由呼叫端指定。變更集產生的是預覽，`provenance.approval` 是 `unapproved`。tag
 *   還沒有做，留到第 6 階段和 release 快照一起設計（D390）。
 * - **`items[]`**：`{ ref, kind, title, summary, uri }`，順序照 `expansion.ts`。Rule 另外帶 `parent`、覆蓋的狀態和 `evidence[]`（每一項
 *   證據帶種類、層級、主張和假設，D264、D265、D312）。`detail` 是 `full` 時（{@link handoffItemContent}）帶讀取工具同一份內容。
 *   Lifecycle 當範圍時 Lifecycle 自己只列摘要；它的內容（`lifecycles[]`）在 W-03h3。
 * - **結構化內容是權威**（D261，{@link HANDOFF_AUTHORITY_STATEMENT}）。
 * - **只啟用的模組**（D46）：第 1 階段沒有 `widgets[]`、`i18n[]`、`apis[]`、`tests[]`、`pinned.designSystems`。
 * - **不留 bundle**（D78）：每次讀取都從來源目前的內容重算；`contextId`（`pinned.ts`）用來認出兩次讀到的是不是同一份。
 * - **`uri`**（{@link handoffUri}）：`specdesk://handoff?…`，帶來源、範圍、`contextId`、`ref` 和這個節點 pin 的 digest，拿它就能讀那一個
 *   節點的內容，並知道讀到的還是不是當初那一份〔推得：18 §2「內容透過 `uri` 按需讀取」、D78〕。
 */

/** 交接寫明的規則（D261；18 §2.1「結構化內容是權威」，擴大到公式、Predicate、決策表和例子表〔推得：D261、D312〕）。 */
export const HANDOFF_AUTHORITY_STATEMENT = 'Structured content is authoritative: where a Rule has a decision table, formulas or Predicates, or is constrained by a Lifecycle, and where a Scenario has an examples table, the structured content decides and the statement and step text are a summary. Report any disagreement between them as a review finding (D261).'

export type HandoffDetail = 'summary' | 'full'

export type HandoffRequestErrorCode
	= | 'handoff.invalid_input'
		| 'handoff.invalid_uri'
		| 'handoff.invalid_cursor'
		| 'handoff.ref_not_in_context'
		/** 來源不存在：不是開啟中的變更集、不是長期分支，或分支不在遠端（D84）。 */
		| 'handoff.source_not_found'
		/** 來源暫時讀不到（Git 讀取失敗）。 */
		| 'handoff.source_unavailable'

export class HandoffRequestError extends Error {
	readonly code: HandoffRequestErrorCode

	constructor(code: HandoffRequestErrorCode, message: string) {
		super(message)
		this.name = 'HandoffRequestError'
		this.code = code
	}
}

/** 交接的錯誤對應的 HTTP 狀態碼（`HandoffScopeError` 和 {@link HandoffRequestError}）。 */
export const HANDOFF_ERROR_HTTP_STATUS: Readonly<Record<HandoffScopeErrorCode | HandoffRequestErrorCode, number>> = Object.freeze({
	'handoff.scope_not_found': 404,
	'handoff.scope_deleted': 409,
	'handoff.scope_kind': 400,
	'handoff.invalid_input': 400,
	'handoff.invalid_uri': 400,
	'handoff.invalid_cursor': 400,
	'handoff.ref_not_in_context': 404,
	'handoff.source_not_found': 404,
	'handoff.source_unavailable': 409,
})

// ---- uri ----

export const HANDOFF_URI_PREFIX = 'specdesk://handoff?'

export type HandoffUriParts = Readonly<{ source: HandoffSource; scope: string; contextId: string; ref: string; digest?: string }>

export function handoffUri(parts: HandoffUriParts): string {
	const params = new URLSearchParams()
	if ('branch' in parts.source) params.set('branch', parts.source.branch)
	else params.set('changeSet', parts.source.changeSetId)
	params.set('scope', parts.scope)
	params.set('context', parts.contextId)
	params.set('ref', parts.ref)
	if (parts.digest !== undefined) params.set('digest', parts.digest)
	return `${HANDOFF_URI_PREFIX}${params.toString()}`
}

export function parseHandoffUri(uri: string): HandoffUriParts {
	const invalid = () => new HandoffRequestError('handoff.invalid_uri', 'uri is the uri of an item, reference, Story or example data of an Implementation Context (specdesk://handoff?...); copy it as it was returned.')
	if (!uri.startsWith(HANDOFF_URI_PREFIX)) throw invalid()
	const params = new URLSearchParams(uri.slice(HANDOFF_URI_PREFIX.length))
	const known = new Set(['branch', 'changeSet', 'scope', 'context', 'ref', 'digest'])
	for (const key of params.keys()) if (!known.has(key) || params.getAll(key).length !== 1) throw invalid()
	const branch = params.get('branch')
	const changeSetId = params.get('changeSet')
	const scope = params.get('scope')
	const contextId = params.get('context')
	const ref = params.get('ref')
	const digest = params.get('digest')
	if ((branch === null) === (changeSetId === null) || !scope || !contextId || !ref || branch === '' || changeSetId === '' || digest === '') throw invalid()
	return { source: branch !== null ? { branch } : { changeSetId: changeSetId! }, scope, contextId, ref, ...(digest === null ? {} : { digest }) }
}

// ---- 內容 ----

export type HandoffItem = Readonly<{
	ref: string
	kind: HandoffScopeKind
	/** 範圍節點本身、第 1 步展開的節點，或用 `constrains` 加進來的 Rule（D336）。 */
	role: ExpandedRole
	title: string
	summary: string
	uri: string
	/** Rule：所屬的 Feature。 */
	parent?: string
	/** Rule：有沒有驗證依據（11 §6），和每一項證據（種類、層級、主張、假設）。 */
	coverage?: CoverageRowStatus
	evidence?: readonly CoverageEvidence[]
	/** `detail: 'full'` 才有（{@link handoffItemContent}）。 */
	content?: HandoffItemContent
}>

/** 一個節點的內容，和讀取工具（`reads.ts`）同一份：key 檢視的 `data`、顯示字串、定義、`eventPath` 的重放和例子列的結果。 */
export type HandoffItemContent = Readonly<{
	revision: string
	data: JsonObject
	statementText?: string
	stepsText?: SemanticNodeView['node']['stepsText']
	definitions?: SemanticNodeView['definitions']
	replay?: SemanticNodeView['replay']
	examples?: SemanticNodeView['examples']
	diagnostics: readonly Diagnostic[]
}>

/**
 * 只列參照的節點（18 §2.1：`ref`、`title`、`uri`，不展開）。`relations` 是帶到它的關係或結構性引用，`from` 是持有引用的範圍內節點。引用的是
 * 內嵌元素（另一條 Rule 的公式、Predicate，名詞的欄位、enum 值）時列持有它的資源。
 */
export type HandoffReference = Readonly<{ ref: string; kind: string; title: string; uri: string; relations: readonly string[]; from: readonly string[] }>

/** 動機 Story 的摘要（18 §2 第 1 步：actor、goal、value）。 */
export type HandoffStory = Readonly<{ ref: string; title: string; actor: string; goal: string; value: string; motivates: readonly string[]; uri: string }>

/** 範圍內引用到的範例資料（D91、D93）：`noun` 是它的型別（第 1 階段的範例資料沒有另外的 `schema`，19 §4、D333）。 */
export type HandoffFixture = Readonly<{ ref: string; name: string; noun?: string; from: readonly string[]; uri: string }>

export type HandoffProvenance = Readonly<{
	source: HandoffSource
	gitCommit: string
	/** 變更集的內容還沒有 merge：這份交接是預覽，沒有核准（18 §2「輸入」）。 */
	preview: boolean
	approval: 'merged' | 'unapproved'
}>

export type HandoffContext = Readonly<{
	contextId: string
	scope: Readonly<{ ref: string; kind: HandoffScopeKind; title: string }>
	authority: string
	pinned: HandoffPinned
	items: readonly HandoffItem[]
	references: readonly HandoffReference[]
	stories: readonly HandoffStory[]
	fixtures: readonly HandoffFixture[]
	decisions: readonly HandoffDecision[]
	readiness: HandoffReadiness
	unresolved: HandoffUnresolved
	provenance: HandoffProvenance
}>

export type HandoffInput = Readonly<{
	index: DerivedIndex
	policy: ImpactPolicy
	source: HandoffSource
	scope: string
	gitCommit: string
	/** 檔案在 `gitCommit` 的 revision（`pinned.resources[].revision` 和 `content.revision`）。 */
	revisionOf?: (file: string) => string | undefined
	/** 已經展開好的範圍（呼叫端為了先讀 {@link handoffFiles} 的 revision 展開過時給，不必再展開一次）。 */
	expansion?: HandoffExpansion
	/** 錨定在這些 ID 上的留言串（資料庫和歸檔的）。 */
	threads: (anchorIds: readonly string[]) => Promise<readonly HandoffThread[]>
	/** Workspace 設定「覆蓋缺口是否擋 G2」（D90）；預設不擋。 */
	gapsBlock?: boolean
}>

const text = (value: unknown): string => typeof value === 'string' ? value : ''

/**
 * 交接會帶 revision 的檔案（Workspace 裡的路徑）：範圍內的節點、只列參照的節點、動機 Story 和範例資料所在的檔案。伺服器從 Git 物件讀
 * 這些檔案算 revision（`revisionOf`），不必讀整個 Workspace。
 */
export function handoffFiles(index: DerivedIndex, expansion: HandoffExpansion): readonly string[] {
	const ids = new Set([...expansion.nodes.map(node => node.id), ...expansion.references.map(reference => reference.id), ...expansion.stories.map(story => story.id), ...expansion.fixtures.map(fixture => fixture.id)])
	return [...new Set(index.resources.filter(resource => ids.has(resource.id)).map(resource => resource.file))].sort()
}

/** 只算 `pinned` 和 `contextId`（過期判斷用：比對之前那個 commit 的內容時不必組整份交接）。 */
export function pinHandoffScope(input: Pick<HandoffInput, 'index' | 'policy' | 'source' | 'scope' | 'gitCommit' | 'revisionOf' | 'expansion'>): Readonly<{ expansion: HandoffExpansion; pinned: HandoffPinned; contextId: string }> {
	const expansion = input.expansion ?? expandHandoffScope(input.index, input.scope)
	const pinned = pinHandoff(input.index, input.policy, expansion, { gitCommit: input.gitCommit, ...(input.revisionOf ? { revisionOf: input.revisionOf } : {}) })
	return { expansion, pinned, contextId: handoffContextId(input.source, input.scope, pinned) }
}

// 同一個 tree 的索引是快取的（`buildDerivedIndex`），所以照索引記：分頁時每一頁都會重組整份交接，整個 Workspace 的驗證和覆蓋只算一次。
function perIndex<T>(compute: (index: DerivedIndex) => Promise<T>): (index: DerivedIndex) => Promise<T> {
	const cache = new WeakMap<DerivedIndex, Promise<T>>()
	return (index) => {
		const hit = cache.get(index)
		if (hit) return hit
		const pending = compute(index)
		cache.set(index, pending)
		// 失敗的不留著（下一次重算）。
		pending.catch(() => {
			if (cache.get(index) === pending) cache.delete(index)
		})
		return pending
	}
}

const coverageOf = {
	gapsBlock: perIndex(index => computeCoverage(index, { gapsBlock: true })),
	gapsAdvise: perIndex(index => computeCoverage(index, { gapsBlock: false })),
}

/** 帶著 Decision 算的覆蓋，一份索引最多記幾組（不同的來源算進來的留言串不同；超過就清掉重記）。 */
const DECIDED_COVERAGE_MAX = 16
const decidedCoverage = new WeakMap<ImpactPolicy, WeakMap<DerivedIndex, Map<string, ReturnType<typeof computeCoverage>>>>()

/** 帶著「接受為驗證依據」和 Lifecycle 的豁免算覆蓋；同一份索引、同一組 Decision 只算一次（分頁和 `uri` 讀取每次都會重組整份交接）。 */
function coverageWith(index: DerivedIndex, policy: ImpactPolicy, gapsBlock: boolean, decisions: ReadonlyMap<string, readonly CoverageDecision[]>): ReturnType<typeof computeCoverage> {
	let byIndex = decidedCoverage.get(policy)
	if (!byIndex) decidedCoverage.set(policy, byIndex = new WeakMap())
	let cache = byIndex.get(index)
	if (!cache) byIndex.set(index, cache = new Map())
	const key = JSON.stringify([gapsBlock, [...decisions].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)])
	const hit = cache.get(key)
	if (hit) return hit
	if (cache.size >= DECIDED_COVERAGE_MAX) cache.clear()
	const pending = computeCoverage(index, { gapsBlock, decisions: id => decisions.get(id) ?? [], nodeDigest: id => pinDigestOf(index, policy, id) })
	cache.set(key, pending)
	const settled = cache
	pending.catch(() => {
		if (settled.get(key) === pending) settled.delete(key)
	})
	return pending
}

/** 組出整份 Implementation Context（項目只有摘要；內容用 {@link handoffItemContent} 另外讀）。範圍不對時丟出 `HandoffScopeError`。 */
export async function buildHandoffContext(input: HandoffInput): Promise<HandoffContext> {
	const { index, source } = input
	const { expansion, pinned, contextId } = pinHandoffScope(input)
	const digests = new Map(pinned.resources.map(resource => [resource.ref, resource.digest]))
	const uriOf = (ref: string) => handoffUri({ source, scope: input.scope, contextId, ref, ...(digests.has(ref) ? { digest: digests.get(ref)! } : {}) })

	const resources = new Map<string, IndexedResource>()
	for (const resource of index.resources) if (!resources.has(resource.id)) resources.set(resource.id, resource)
	const dataOf = (id: string): JsonObject => resources.get(id)?.data ?? {}

	// 顯示字串（Rule 的 statement、Scenario 的步驟）：一次讀完要用到的引用目標。
	const skipped: Diagnostic[] = []
	const display = new FragmentDisplay(indexSemanticSource(index, input.revisionOf), skipped)
	const referencedRules = expansion.references.filter(reference => reference.kind === 'rule').map(reference => reference.id)
	const slots: unknown[] = []
	for (const node of expansion.nodes) {
		const data = dataOf(node.id)
		if (node.kind === 'rule') slots.push(data.statement)
		if (node.kind === 'scenario') for (const section of SCENARIO_SECTIONS) for (const step of Array.isArray(data[section]) ? data[section] : []) if (isRecord(step)) slots.push(step.text)
	}
	for (const id of referencedRules) slots.push(dataOf(id).statement)
	await display.load(slots)

	// 留言串（W-03h1）和它們記錄的 Decision（W-03h2）：錨定在 pin 的資源上的，加上範圍內 Rule 的 invariant 錨點所在的 Lifecycle 上的
	// （Lifecycle 的豁免決定錨點的依據成不成立，11 §6、D278）。
	const anchorLifecycles = [...new Set(expansion.nodes.filter(node => node.kind === 'rule').flatMap(node => anchorsOf(dataOf(node.id)).map(anchor => anchor.lifecycleId)))].sort()
	const threads = await input.threads([...new Set([...handoffAnchorIds(pinned), ...anchorLifecycles])].sort())

	// 覆蓋（11 §6）：算進來的留言串有「接受為驗證依據」或 Lifecycle 整個節點的豁免時帶進去算（D278），沒有時用每份索引算一次的結果。
	// 覆蓋只用這兩種（Rule 或 Scenario 上的豁免和覆蓋無關，不帶）。指定 `finding` 的豁免只涵蓋那一個矛盾，不當成「涵蓋那個 digest 下
	// 全部必要 assertion FAIL」的豁免〔判讀：保守，Lifecycle 的項目在 W-03h3〕。
	const lifecycleAnchors = new Set(anchorLifecycles)
	const coverageDecisions = new Map<string, CoverageDecision[]>()
	for (const thread of [...threads].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
		const binding = thread.decision?.binding
		if (!binding || binding.finding || binding.binds.length !== 1 || binding.binds[0]!.row !== undefined || !countsInHandoff(thread, source)) continue
		const bind = binding.binds[0]!
		if (binding.kind === 'waive' && !lifecycleAnchors.has(bind.node)) continue
		coverageDecisions.set(bind.node, [...(coverageDecisions.get(bind.node) ?? []), { id: thread.id, kind: binding.kind, digest: bind.digest }])
	}
	const coverage = coverageDecisions.size === 0
		? await (input.gapsBlock === true ? coverageOf.gapsBlock : coverageOf.gapsAdvise)(index)
		: await coverageWith(index, input.policy, input.gapsBlock === true, coverageDecisions)
	const rows = new Map(coverage.rows.map(row => [row.nodeId, row]))

	const titleOf = (kind: string, id: string): string => {
		const data = dataOf(id)
		if (kind === 'rule') return display.ruleTitle(data)
		if (kind === LIFECYCLE_RESOURCE_KIND) return isRecord(data.subject) ? text(data.subject.title) : ''
		if (kind === FIXTURE_RESOURCE_KIND) return text(data.name)
		return text(data.title)
	}
	const summaryOf = (kind: HandoffScopeKind, id: string): string => {
		const data = dataOf(id)
		switch (kind) {
			case 'feature': return text(data.summary)
			case 'rule': return display.show(data.statement).text
			case 'scenario': return SCENARIO_SECTIONS
				.map((section) => {
					const steps = (Array.isArray(data[section]) ? data[section] : []).map(step => isRecord(step) ? display.show(step.text).text : '').filter(line => line !== '')
					return steps.length > 0 ? `${section}: ${steps.join('; ')}` : ''
				})
				.filter(line => line !== '')
				.join('\n')
			default: return isRecord(data.subject) ? text(data.subject.summary) : ''
		}
	}

	const items = expansion.nodes.map((node): HandoffItem => {
		const row = node.kind === 'rule' ? rows.get(node.id) : undefined
		const parent = node.kind === 'rule' ? dataOf(node.id)[RULE_PARENT_FIELD] : undefined
		return Object.freeze({
			ref: node.id,
			kind: node.kind,
			role: node.role,
			title: titleOf(node.kind, node.id),
			summary: summaryOf(node.kind, node.id),
			uri: uriOf(node.id),
			...(typeof parent === 'string' ? { parent } : {}),
			...(row ? { coverage: row.status, evidence: row.evidence } : {}),
		})
	})

	const references = expansion.references.map((reference): HandoffReference => Object.freeze({
		ref: reference.id,
		kind: reference.kind,
		title: titleOf(reference.kind, reference.id),
		uri: uriOf(reference.id),
		relations: reference.relations,
		from: reference.from,
	}))
	const stories = expansion.stories.map((story): HandoffStory => {
		const data = dataOf(story.id)
		return Object.freeze({ ref: story.id, title: text(data.title), actor: text(data.actor), goal: text(data.goal), value: text(data.value), motivates: story.motivates, uri: uriOf(story.id) })
	})
	const fixtures = expansion.fixtures.map((fixture): HandoffFixture => {
		const data = dataOf(fixture.id)
		return Object.freeze({ ref: fixture.id, name: text(data.name), ...(typeof data.noun === 'string' ? { noun: data.noun } : {}), from: fixture.from, uri: uriOf(fixture.id) })
	})

	const diagnostics = await validationOf(index)
	const { readiness, unresolved, decisions } = computeHandoffReadiness({
		source,
		expansion,
		pinned,
		diagnostics,
		coverage,
		threads,
		waivers: { evaluator: waiverEvaluator(index, input.policy), contradictions: knownContradictionsIn(diagnostics) },
		decisionAnchors: anchorLifecycles,
	})
	const preview = 'changeSetId' in source
	return Object.freeze({
		contextId,
		scope: Object.freeze({ ref: expansion.scope.id, kind: expansion.scope.kind, title: titleOf(expansion.scope.kind, expansion.scope.id) }),
		authority: HANDOFF_AUTHORITY_STATEMENT,
		pinned,
		items: Object.freeze(items),
		references: Object.freeze(references),
		stories: Object.freeze(stories),
		fixtures: Object.freeze(fixtures),
		decisions,
		readiness,
		unresolved,
		provenance: Object.freeze({ source, gitCommit: input.gitCommit, preview, approval: preview ? 'unapproved' as const : 'merged' as const }),
	})
}

/**
 * 一個節點的內容（`detail: 'full'` 和用 `uri` 讀一個節點）：和讀取工具同一份（`readSemanticNodeById`）。Lifecycle 和範例資料回原始的
 * `data`（Lifecycle 的檢視、可用事件表和分析結果是 W-03h3 的 `lifecycles[]`）。索引裡沒有這個節點時是 undefined。一次讀很多個節點時共用
 * 同一個讀取來源。
 */
export function handoffContentReader(index: DerivedIndex, revisionOf?: (file: string) => string | undefined): (id: string) => Promise<HandoffItemContent | undefined> {
	const source = indexSemanticSource(index, revisionOf)
	const resources = new Map<string, IndexedResource>()
	for (const resource of index.resources) if (!resources.has(resource.id)) resources.set(resource.id, resource)
	return async (id) => {
		const resource = resources.get(id)
		if (!resource) return undefined
		const revision = revisionOf?.(resource.file) ?? ''
		if (resource.kind === LIFECYCLE_RESOURCE_KIND || resource.kind === FIXTURE_RESOURCE_KIND) return { revision, data: resource.data, diagnostics: [] }
		const found = await readSemanticNodeById(source, id)
		if (!found.view) return undefined
		const view = found.view
		return {
			revision,
			data: view.node.data,
			...(view.node.statementText === undefined ? {} : { statementText: view.node.statementText }),
			...(view.node.stepsText === undefined ? {} : { stepsText: view.node.stepsText }),
			...(view.definitions === undefined ? {} : { definitions: view.definitions }),
			...(view.replay === undefined ? {} : { replay: view.replay }),
			...(view.examples === undefined ? {} : { examples: view.examples }),
			diagnostics: [...view.diagnostics, ...found.diagnostics],
		}
	}
}

export function handoffItemContent(index: DerivedIndex, id: string, revisionOf?: (file: string) => string | undefined): Promise<HandoffItemContent | undefined> {
	return handoffContentReader(index, revisionOf)(id)
}

// ---- 分頁 ----

export const DEFAULT_HANDOFF_LIMIT = 50
export const MAX_HANDOFF_LIMIT = 200

export type HandoffPage = Readonly<{
	items: readonly HandoffItem[]
	nextCursor?: string
	/** `cursor` 帶的 `contextId`（上一頁那份交接）；和目前的不同就是翻頁中間內容改了。 */
	cursorContextId?: string
}>

/** `cursor` 是上一頁的 `nextCursor`（`<位置>:<contextId>`）。 */
export function pageHandoffItems(items: readonly HandoffItem[], contextId: string, options: Readonly<{ cursor?: string; limit?: number }> = {}): HandoffPage {
	const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_HANDOFF_LIMIT), 1), MAX_HANDOFF_LIMIT)
	let offset = 0
	let cursorContextId: string | undefined
	if (options.cursor !== undefined) {
		const at = options.cursor.indexOf(':')
		const position = at > 0 ? Number(options.cursor.slice(0, at)) : Number.NaN
		if (!Number.isSafeInteger(position) || position < 0 || !/^\d+$/.test(options.cursor.slice(0, at)) || at === options.cursor.length - 1) throw new HandoffRequestError('handoff.invalid_cursor', 'cursor is the nextCursor of the previous page.')
		offset = position
		cursorContextId = options.cursor.slice(at + 1)
	}
	const page = items.slice(offset, offset + limit)
	const next = offset + limit < items.length ? `${offset + limit}:${contextId}` : undefined
	return { items: page, ...(next === undefined ? {} : { nextCursor: next }), ...(cursorContextId === undefined ? {} : { cursorContextId }) }
}

/** 過期的標示（18 §2.1、D281）：之前讀到的 `contextId` 和現在的不同。`changes` 在呼叫端給了之前的 `gitCommit`、那個 commit 還讀得到時才有。 */
export type HandoffStale = Readonly<{ contextId: string; pinnedAt?: string; changes?: HandoffPinChanges }>
