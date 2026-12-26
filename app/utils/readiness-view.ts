import type { HandoffReadiness, ReadinessEntry, ReadinessEntryKind } from '../../src/platform/handoff/readiness'

/**
 * 變更集頁的交接準備度（`readiness`，P1-27；18 §2、§2.1，01 §3 的 G2，11 §7.4，D84、D265）：畫面要的純邏輯。
 *
 * - **範圍**：交接的範圍是 Feature、Rule、Scenario 或 Lifecycle（18 §2〔推得：D46、D250〕）。這個變更集改到的節點來自語意 diff
 *   （`…/changes` 的 `nodes`，`NodeChange`），名稱和所屬關係來自變更集版本的大綱（head，包括已軟刪除的節點，用來找已刪除的 Scenario 示範什麼）。規則見 {@link readinessScopes}。
 * - **按「檢查」才讀**（owner 2026-12-16 決定）：每個範圍各讀一次交接，一次最多 {@link READINESS_BATCH_SIZE} 個，依序讀。
 * - **過期**：每一份結果記下讀的時候變更集的版本；版本變了就是過期，不自動重讀。
 */

/** 一次按「檢查」最多讀幾個範圍的交接。 */
export const READINESS_BATCH_SIZE = 20

/** 語意 diff 最多讀幾頁、一頁幾個節點（一頁的上限和伺服器的 `MAX_IMPACT_LIMIT` 相同）；超過的節點不用來找範圍，畫面另外說明。 */
export const READINESS_CHANGES_PAGES = 10
export const READINESS_CHANGES_PAGE_SIZE = 500

/** 大綱最多讀幾頁、一頁幾個節點（和 Impact 面板讀節點名稱的上限相同；已軟刪除的節點也佔名額）；超過的節點對不到 Feature，自己當範圍，名稱只顯示 ID。 */
export const READINESS_OUTLINE_PAGES = 10
export const READINESS_OUTLINE_PAGE_SIZE = 500

/** 大綱裡要讀的種類：Feature（和它的 Rule）、Scenario、Lifecycle。 */
export const READINESS_OUTLINE_KINDS = ['feature', 'scenario', 'lifecycle'] as const

/** Scenario 例子列的節點種類（W-03f，D357；`src/product/workspace-impact.ts` 的 `EXAMPLE_ROW_KIND`）。 */
export const EXAMPLE_ROW_KIND = 'exampleRow'

export type ReadinessScopeKind = 'feature' | 'lifecycle' | 'rule' | 'scenario'

/** 語意 diff 的一筆（`NodeChange` 用到的部分）。 */
export type ChangedNode = Readonly<{
	id: string
	kind: string
	status: string
	/** head 裡實際上已軟刪除（Rule 包括所屬的 Feature 已軟刪除，例子列是持有它的 Scenario 已軟刪除）。 */
	deleted?: boolean
	/** Rule：所屬的 Feature（head 的；`removed` 是 base 的）。 */
	parent?: string
	/** 例子列：持有它的 Scenario（`removed` 是 base 的）。 */
	holder?: string
	/** 搬到另一個 Feature 的 Rule：原本的 Feature。搬到另一章的 Feature：原本的章，從未分章搬來是 `null`（D460、D477）。 */
	movedFrom?: string | null
	/** 章的清單那一筆（`kind: 'chapters'`）：加的、拿掉的、改名的章，和順序有沒有變（D477）。 */
	chapterChanges?: Readonly<{ added: readonly string[]; removed: readonly string[]; removedTitles?: Readonly<Record<string, string>>; renamed: readonly string[]; reordered: boolean }>
	notesChanged?: boolean
	/** 改了的顯示提示（D534）：Feature 的關鍵情境、Rule 的決策表例子。 */
	hintsChanged?: readonly string[]
	sourceChanged?: true
	reordered?: boolean
}>

/** 大綱的一個節點（`OutlineEntryView` 用到的部分）。 */
export type OutlineNode = Readonly<{
	kind: string
	id: string
	title: string
	/** 已軟刪除（`includeDeleted=true` 時才會列出）。 */
	deleted?: boolean
	demonstrates?: readonly string[]
	/** 帶 `deleted` 的是帶刪除標記的 Rule（`includeDeleted=true` 時才會列出）；已軟刪除的 Feature 底下的 Rule 不帶。 */
	rules?: readonly Readonly<{ id: string; statement: string; deleted?: boolean }>[]
}>

export type ReadinessScope = Readonly<{
	id: string
	kind: ReadinessScopeKind
	/** 大綱裡的名稱（Rule 是 statement 的顯示字串）；大綱裡沒有時是 undefined，畫面顯示 ID。 */
	title?: string
	/** 這個範圍本身被改了。 */
	changed: boolean
	/** 算進這個範圍的、被改的 Rule 和 Scenario 的數量（不含範圍本身）。 */
	rules: number
	scenarios: number
}>

export type ReadinessScopeListing = Readonly<{
	scopes: readonly ReadinessScope[]
	/** 已刪除（軟刪除或移除）、所以沒有自己列成範圍的節點數（所屬的 Feature 也在這個 diff 裡刪除的 Rule 不數）。 */
	deleted: number
}>

/** 這個變更集讓節點離開 head（軟刪除或檔案移除）。 */
const LEFT = new Set(['deleted', 'removed'])
const SCOPE_ORDER: Readonly<Record<ReadinessScopeKind, number>> = { feature: 0, lifecycle: 1, rule: 2, scenario: 3 }

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 節點在 head 上已經不在：`deleted`、`removed`，或 `modified` 之類、但 head 裡實際上已軟刪除（`deleted: true`，例如所屬的 Feature
 * 已軟刪除的 Rule）。這種節點拿去讀交接只會得到 `handoff.scope_deleted`，不能當範圍。
 */
function gone(node: ChangedNode): boolean {
	return LEFT.has(node.status) || node.deleted === true
}

/**
 * 這筆差別會不會改變交接的 `readiness`。內容（`status` 不是 `unchanged`）、Rule 搬到另一個 Feature（`movedFrom`，兩個 Feature 的交接
 * 都變）和來源（`sourceChanged`：`derivedFrom` 是關聯，目標不存在或已刪除時是失效的關聯，會列進 `blocking`）都算。Feature 搬章（也是 `movedFrom`）
 * 不改變交接的內容和診斷，不算。
 * 只改 `notes` 或只改順序（`reordered`）的不算：`notes` 和 Rule 的順序會出現在交接的內容裡，但 `readiness` 只看診斷、覆蓋和留言串，
 * 這兩種修改經過 specdesk 寫入時一定合法（寫入時檢查格式），不會多出或少掉任何一項；繞過服務寫出不合法的值時 merge 本來就擋（D393）。
 */
function affectsHandoff(node: ChangedNode): boolean {
	return node.status !== 'unchanged' || (node.kind === 'rule' && node.movedFrom !== undefined) || node.sourceChanged === true
}

/**
 * 大綱裡還在的部分：拿掉已軟刪除的節點（`deleted`）和帶刪除標記的 Rule。已軟刪除的 Feature 整個拿掉，它的 Rule 也跟著不在。
 * 範圍、Rule 所屬的 Feature 和名稱只從這部分來；畫面上節點的名稱（`outlineNames`）也只用這部分，已刪除的節點照樣只顯示 ID。
 */
export function liveOutline<T extends OutlineNode>(entries: readonly T[]): T[] {
	return entries.filter(entry => entry.deleted !== true).map(entry => entry.rules?.some(rule => rule.deleted === true) ? { ...entry, rules: entry.rules.filter(rule => rule.deleted !== true) } as T : entry)
}

/**
 * 從語意 diff 和大綱（head，包括已軟刪除的節點：`includeDeleted=true`）推出要檢查的範圍。依種類（Feature、Lifecycle、Rule、
 * Scenario）、名稱（沒有名稱的在後）、ID 排序。只有還在的 Feature、Lifecycle、Rule、Scenario 能當範圍；Feature 要還在才算得進去
 * （{@link liveOutline}）。
 *
 * - 改到的 Feature、Lifecycle 本身是範圍。
 * - 改到的 Rule 算進大綱裡 `rules` 含它的 Feature；對不到時自己當範圍。搬到另一個 Feature 的 Rule（`movedFrom`）原本的 Feature 也算。
 * - 改到的 Scenario 算進它直接示範的 Feature，和它示範的 Rule 所屬的 Feature（Feature 範圍的交接本來就帶示範它或它的 Rule 的 Scenario，
 *   18 §2 第 1 步）；都對不到時自己當範圍。
 * - 例子列（`exampleRow`）是自己的 diff 節點（W-03f，D357），算成持有它的 Scenario（`holder`）被改，再照上一點對應。從還在的 Scenario
 *   拿掉的列（`removed`，`holder` 是 base 的）也算那個 Scenario 被改；Scenario 不在大綱還在的部分時不算（Scenario 已刪除時自己會算）。
 * - **已刪除的節點**（{@link gone}）不能當範圍，但這個變更集刪掉（`deleted`、`removed`）的 Rule 和 Scenario 會改變還在的 Feature 的交接
 *   （少了一條 Rule、少了示範的 Scenario 而出現覆蓋缺口）：
 *   - Rule 算進 `parent`（head 的；`removed` 是 base 的）和 `movedFrom` 的 Feature。搬進已軟刪除的 Feature 的 Rule 是 `deleted`，
 *     算進它離開的 Feature。
 *   - 已軟刪除的 Scenario 照大綱裡它的 `demonstrates` 算進還在的 Feature。檔案移除（`removed`）的 Scenario 不在 head 的大綱裡，
 *     對不到 Feature（已知的限制）。
 *   - 在 base 就已經刪除的節點（`modified` 但 `deleted: true`）不在兩邊的交接裡，不算進任何 Feature。
 * - 已刪除、種類是範圍種類的節點另外數有幾個（`deleted`），說明它們為什麼沒有自己列出。所屬的 Feature 也在這個 diff 裡刪除的 Rule 不數
 *   （跟著 Feature，只數 Feature）。其他種類（名詞、Story、主題…）不是交接的範圍，不列也不數；只因為用到被改的名詞、決策表或其他定義，
 *   或 Rule 錨定被改的 Lifecycle 而受影響的 Feature 也不列（Lifecycle 自己是範圍）。
 * - 不會改變 `readiness` 的差別（只改 `notes`、只改順序）不列（{@link affectsHandoff}）。
 * - 已知的限制：Scenario 的 `demonstrates` 從 Feature A 改成 B 時，只照 head 的大綱對應，A 不會列出（diff 不帶 base 的 `demonstrates`）。
 *   例子列從一個 Scenario 搬到另一個時也只算 head 的那個。
 */
export function readinessScopes(changed: readonly ChangedNode[], outline: readonly OutlineNode[]): ReadinessScopeListing {
	const titles = new Map<string, string>()
	const features = new Set<string>()
	const ruleFeature = new Map<string, string>()
	const liveScenarios = new Set<string>()
	for (const entry of liveOutline(outline)) {
		titles.set(entry.id, entry.title)
		if (entry.kind === 'feature') {
			features.add(entry.id)
			for (const rule of entry.rules ?? []) {
				titles.set(rule.id, rule.statement)
				ruleFeature.set(rule.id, entry.id)
			}
		}
		else if (entry.kind === 'scenario') liveScenarios.add(entry.id)
	}
	// 已軟刪除的 Scenario 也要讀得到它示範什麼。
	const demonstrates = new Map<string, readonly string[]>()
	for (const entry of outline) if (entry.kind === 'scenario') demonstrates.set(entry.id, entry.demonstrates ?? [])

	// 先把 diff 整理成「哪些範圍種類的節點被改了」：例子列換成它的 Scenario，同一個節點只算一次。
	const relevant = changed.filter(affectsHandoff)
	const goneFeatures = new Set(relevant.filter(node => node.kind === 'feature' && gone(node)).map(node => node.id))
	const deleted = new Set<string>()
	type Effective = Readonly<{ kind: ReadinessScopeKind; gone: boolean; parent?: string; movedFrom?: string }>
	const effective = new Map<string, Effective>()
	for (const node of relevant) {
		if (node.kind === EXAMPLE_ROW_KIND) {
			const holder = node.holder
			if (holder === undefined) continue
			// 拿掉的列：`holder` 是 base 的，Scenario 要還在才算它被改。其他的列跟著 Scenario 刪除（`deleted: true`）時不算。
			if (node.status === 'removed' ? !liveScenarios.has(holder) : gone(node)) continue
			if (!effective.has(holder)) effective.set(holder, { kind: 'scenario', gone: false })
			continue
		}
		if (!(node.kind in SCOPE_ORDER)) continue
		const kind = node.kind as ReadinessScopeKind
		if (gone(node)) {
			if (!(kind === 'rule' && node.parent !== undefined && goneFeatures.has(node.parent))) deleted.add(node.id)
			// 在 base 就已經刪除的節點不影響任何還在的 Feature；Feature 和 Lifecycle 刪除了就沒有範圍。
			if (!LEFT.has(node.status) || kind === 'feature' || kind === 'lifecycle') continue
		}
		effective.set(node.id, { kind, gone: gone(node), ...(node.parent === undefined ? {} : { parent: node.parent }), ...(typeof node.movedFrom === 'string' ? { movedFrom: node.movedFrom } : {}) })
	}

	type Draft = { id: string; kind: ReadinessScopeKind; changed: boolean; rules: number; scenarios: number }
	const drafts = new Map<string, Draft>()
	const scopeOf = (id: string, kind: ReadinessScopeKind): Draft => {
		let draft = drafts.get(id)
		if (!draft) drafts.set(id, draft = { id, kind, changed: false, rules: 0, scenarios: 0 })
		return draft
	}
	for (const [id, node] of effective) {
		if (node.kind === 'feature' || node.kind === 'lifecycle') {
			scopeOf(id, node.kind).changed = true
			continue
		}
		const targets = new Set<string>()
		if (node.kind === 'rule') {
			// 還在的 Rule 照大綱；已刪除的照 diff 的 `parent`。搬走的另外算原本的 Feature。
			for (const feature of [node.gone ? node.parent : ruleFeature.get(id), node.movedFrom]) if (feature !== undefined && features.has(feature)) targets.add(feature)
			if (!node.gone && !ruleFeature.has(id)) scopeOf(id, 'rule').changed = true
			for (const feature of targets) scopeOf(feature, 'feature').rules++
			continue
		}
		for (const target of demonstrates.get(id) ?? []) {
			const feature = features.has(target) ? target : ruleFeature.get(target)
			if (feature !== undefined) targets.add(feature)
		}
		if (targets.size === 0) {
			if (!node.gone) scopeOf(id, 'scenario').changed = true
		}
		else for (const feature of targets) scopeOf(feature, 'feature').scenarios++
	}
	const scopes = [...drafts.values()].map((draft): ReadinessScope => {
		const title = titles.get(draft.id)
		return { ...draft, ...(title === undefined ? {} : { title }) }
	})
	// 沒有名稱（大綱裡找不到）的排在同種類的最後。
	scopes.sort((a, b) => SCOPE_ORDER[a.kind] - SCOPE_ORDER[b.kind] || Number(a.title === undefined) - Number(b.title === undefined) || compareCodeUnits(a.title ?? '', b.title ?? '') || compareCodeUnits(a.id, b.id))
	return { scopes, deleted: deleted.size }
}

/** 一個範圍讀交接的結果：`version` 是讀的時候變更集的版本。 */
export type ReadinessResult<E> = Readonly<{ version: string }> & (Readonly<{ readiness: HandoffReadiness }> | Readonly<{ error: E }>)

/** 結果是不是照現在的版本讀的。 */
export function isFresh(result: Readonly<{ version: string }> | undefined, version: string): boolean {
	return result !== undefined && result.version === version
}

/** 還要讀的範圍（沒讀過、讀到的已經過期，或讀失敗的），照列表的順序。 */
export function pendingScopes<S extends Readonly<{ id: string }>, E>(scopes: readonly S[], results: ReadonlyMap<string, ReadinessResult<E>>, version: string): readonly S[] {
	return scopes.filter((scope) => {
		const result = results.get(scope.id)
		return !isFresh(result, version) || (result !== undefined && 'error' in result)
	})
}

/** 下一次按「檢查」要讀的範圍：還要讀的前 {@link READINESS_BATCH_SIZE} 個。 */
export function nextBatch<S extends Readonly<{ id: string }>, E>(scopes: readonly S[], results: ReadonlyMap<string, ReadinessResult<E>>, version: string, size = READINESS_BATCH_SIZE): readonly S[] {
	return pendingScopes(scopes, results, version).slice(0, size)
}

export type ReadinessProgress = Readonly<{
	/** 照現在的版本讀到的範圍數（讀失敗的不算）。 */
	fresh: number
	/** 有結果、但已經過期的範圍數。 */
	stale: number
	/** 還要讀的範圍數。 */
	remaining: number
}>

export function readinessProgress<E>(scopes: readonly Readonly<{ id: string }>[], results: ReadonlyMap<string, ReadinessResult<E>>, version: string): ReadinessProgress {
	let fresh = 0
	let stale = 0
	for (const scope of scopes) {
		const result = results.get(scope.id)
		if (result === undefined) continue
		if (!isFresh(result, version)) stale++
		else if (!('error' in result)) fresh++
	}
	return { fresh, stale, remaining: pendingScopes(scopes, results, version).length }
}

export type ReadinessSummary = Readonly<{ blocking: number; advisory: number; waived: number }>

/** `waived`：`advisory` 裡被 Decision 豁免的已知矛盾（11 §7.4，D265）。 */
export function summariseReadiness(readiness: HandoffReadiness): ReadinessSummary {
	return { blocking: readiness.blocking.length, advisory: readiness.advisory.length, waived: readiness.advisory.filter(entry => entry.waiver !== undefined).length }
}

export type ReadinessSeverity = 'blocking' | 'advisory'

/** 畫面上的分組：先 `blocking`，後 `advisory`，各自照伺服器的順序；沒有項目的組不列。 */
export function readinessGroups(readiness: HandoffReadiness): readonly Readonly<{ severity: ReadinessSeverity; entries: readonly ReadinessEntry[] }>[] {
	return (['blocking', 'advisory'] as const).map(severity => ({ severity, entries: readiness[severity] })).filter(group => group.entries.length > 0)
}

const ENTRY_KINDS: ReadonlySet<string> = new Set<ReadinessEntryKind>(['knownContradiction', 'unfinished', 'checkIncomplete', 'coverageGap', 'openBlockingThread', 'danglingLink', 'validationError', 'information'])

/**
 * 一項顯示在哪裡（18 §2，D483 (5)）：屬於節點的項目顯示節點（`node`）；不屬於節點的（例如 Workspace 設定讀不到的提醒）帶 `file`、不帶 `node`，
 * 顯示檔名。兩個都沒有時是 undefined（不顯示位置）。
 */
export function entryLocation(entry: Pick<ReadinessEntry, 'finding'>): Readonly<{ node: string }> | Readonly<{ file: string }> | undefined {
	if (entry.finding.node !== undefined) return { node: entry.finding.node }
	return entry.finding.file === undefined ? undefined : { file: entry.finding.file }
}

/** 介面字串 `changeSet.readiness.kind.<key>` 的 key；伺服器之後多了種類時顯示 `other`。 */
export function entryKindKey(kind: string): ReadinessEntryKind | 'other' {
	return ENTRY_KINDS.has(kind) ? kind as ReadinessEntryKind : 'other'
}
