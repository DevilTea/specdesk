import type { HandoffReadiness, ReadinessEntry, ReadinessEntryKind } from '../../src/platform/handoff/readiness'

/**
 * 變更集頁的交接準備度（`readiness`，P1-27；18 §2、§2.1，01 §3 的 G2，11 §7.4，D84、D265）：畫面要的純邏輯。
 *
 * - **範圍**：交接的範圍是 Feature、Rule、Scenario 或 Lifecycle（18 §2〔推得：D46、D250〕）。這個變更集改到的節點來自語意 diff
 *   （`…/changes` 的 `nodes`，`NodeChange`），名稱和所屬關係來自變更集版本的大綱（head）。規則見 {@link readinessScopes}。
 * - **按「檢查」才讀**（owner 2026-12-16 決定）：每個範圍各讀一次交接，一次最多 {@link READINESS_BATCH_SIZE} 個，依序讀。
 * - **過期**：每一份結果記下讀的時候變更集的版本；版本變了就是過期，不自動重讀。
 */

/** 一次按「檢查」最多讀幾個範圍的交接。 */
export const READINESS_BATCH_SIZE = 20

/** 語意 diff 最多讀幾頁、一頁幾個節點（一頁的上限和伺服器的 `MAX_IMPACT_LIMIT` 相同）；超過的節點不用來找範圍，畫面另外說明。 */
export const READINESS_CHANGES_PAGES = 10
export const READINESS_CHANGES_PAGE_SIZE = 500

/** 大綱最多讀幾頁、一頁幾個節點（和 Impact 面板讀節點名稱的上限相同）；超過的節點對不到 Feature，自己當範圍，名稱只顯示 ID。 */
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
	/** 例子列：持有它的 Scenario（`removed` 是 base 的）。 */
	holder?: string
	/** 搬到另一個 Feature 的 Rule：原本的 Feature。 */
	movedFrom?: string
	notesChanged?: boolean
	sourceChanged?: true
	reordered?: boolean
}>

/** 大綱的一個節點（`OutlineEntryView` 用到的部分）。 */
export type OutlineNode = Readonly<{
	kind: string
	id: string
	title: string
	demonstrates?: readonly string[]
	rules?: readonly Readonly<{ id: string; statement: string }>[]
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
	/** 已刪除（軟刪除或移除）、所以沒有列的節點數。 */
	deleted: number
}>

/** 被改的節點已經不在 head 上（軟刪除或檔案移除），不能當交接的範圍。 */
const GONE = new Set(['deleted', 'removed'])
const SCOPE_ORDER: Readonly<Record<ReadinessScopeKind, number>> = { feature: 0, lifecycle: 1, rule: 2, scenario: 3 }

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 節點在 head 上已經不在：`deleted`、`removed`，或 `modified` 之類、但 head 裡實際上已軟刪除（`deleted: true`，例如所屬的 Feature
 * 已軟刪除的 Rule）。這種節點拿去讀交接只會得到 `handoff.scope_deleted`。
 */
function gone(node: ChangedNode): boolean {
	return GONE.has(node.status) || node.deleted === true
}

/**
 * 這筆差別會不會改變交接的 `readiness`。內容（`status` 不是 `unchanged`）、搬到另一個 Feature（`movedFrom`，兩個 Feature 的交接
 * 都變）和來源（`sourceChanged`：`derivedFrom` 是關聯，目標不存在或已刪除時是失效的關聯，會列進 `blocking`）都算。
 * 只改 `notes` 或只改順序（`reordered`）的不算：`notes` 和 Rule 的順序會出現在交接的內容裡，但 `readiness` 只看診斷、覆蓋和留言串，
 * 這兩種修改經過 specdesk 寫入時一定合法（寫入時檢查格式），不會多出或少掉任何一項；繞過服務寫出不合法的值時 merge 本來就擋（D393）。
 */
function affectsHandoff(node: ChangedNode): boolean {
	return node.status !== 'unchanged' || node.movedFrom !== undefined || node.sourceChanged === true
}

/**
 * 從語意 diff 和大綱（head）推出要檢查的範圍。依種類（Feature、Lifecycle、Rule、Scenario）、名稱（沒有名稱的在後）、ID 排序。
 *
 * - 改到的 Feature、Lifecycle 本身是範圍。
 * - 改到的 Rule 算進大綱裡 `rules` 含它的 Feature；對不到時自己當範圍。搬到另一個 Feature 的 Rule（`movedFrom`）兩個 Feature 都算，
 *   原本的 Feature 要還在大綱裡（沒有刪除）。
 * - 改到的 Scenario 算進它直接示範的 Feature，和它示範的 Rule 所屬的 Feature（Feature 範圍的交接本來就帶示範它或它的 Rule 的 Scenario，
 *   18 §2 第 1 步）；都對不到時自己當範圍。
 * - 例子列（`exampleRow`）是自己的 diff 節點（W-03f，D357），算成持有它的 Scenario（`holder`）被改，再照上一點對應。從還在的 Scenario
 *   拿掉的列（`removed`，`holder` 是 base 的）也算那個 Scenario 被改；Scenario 本身已刪除或不在大綱裡時不算（Scenario 自己會以已刪除列出）。
 * - 已刪除的節點（{@link gone}）不能當範圍：不列，種類是範圍的種類時數有幾個。其他種類（名詞、Story、主題…）不是交接的範圍，不列；
 *   只因為用到被改的名詞或其他定義而受影響的 Feature 也不列。
 * - 不會改變 `readiness` 的差別（只改 `notes`、只改順序）不列（{@link affectsHandoff}）。
 * - 已知的限制：Scenario 的 `demonstrates` 從 Feature A 改成 B 時，只照 head 的大綱對應，A 不會列出（diff 不帶 base 的 `demonstrates`）。
 *   例子列從一個 Scenario 搬到另一個時也只算 head 的那個。
 */
export function readinessScopes(changed: readonly ChangedNode[], outline: readonly OutlineNode[]): ReadinessScopeListing {
	const titles = new Map<string, string>()
	const features = new Set<string>()
	const ruleFeature = new Map<string, string>()
	const scenarios = new Map<string, OutlineNode>()
	for (const entry of outline) {
		titles.set(entry.id, entry.title)
		if (entry.kind === 'feature') {
			features.add(entry.id)
			for (const rule of entry.rules ?? []) {
				titles.set(rule.id, rule.statement)
				ruleFeature.set(rule.id, entry.id)
			}
		}
		else if (entry.kind === 'scenario') scenarios.set(entry.id, entry)
	}

	// 先把 diff 整理成「哪些範圍種類的節點被改了」：例子列換成它的 Scenario，同一個節點只算一次。
	const relevant = changed.filter(affectsHandoff)
	const goneIds = new Set(relevant.filter(gone).map(node => node.id))
	const deleted = new Set<string>()
	const effective = new Map<string, Readonly<{ kind: ReadinessScopeKind; movedFrom?: string }>>()
	for (const node of relevant) {
		if (node.kind === EXAMPLE_ROW_KIND) {
			const holder = node.holder
			if (holder === undefined || goneIds.has(holder)) continue
			// 拿掉的列：`holder` 是 base 的，Scenario 要還在 head 的大綱裡才算它被改。其他的列跟著 Scenario 刪除（`deleted: true`）時不算。
			if (node.status === 'removed' ? !scenarios.has(holder) : gone(node)) continue
			if (!effective.has(holder)) effective.set(holder, { kind: 'scenario' })
			continue
		}
		if (!(node.kind in SCOPE_ORDER)) continue
		if (gone(node)) {
			deleted.add(node.id)
			continue
		}
		const kind = node.kind as ReadinessScopeKind
		effective.set(node.id, node.movedFrom === undefined ? { kind } : { kind, movedFrom: node.movedFrom })
	}

	type Draft = { id: string; kind: ReadinessScopeKind; changed: boolean; rules: number; scenarios: number }
	const drafts = new Map<string, Draft>()
	const scopeOf = (id: string, kind: ReadinessScopeKind): Draft => {
		let draft = drafts.get(id)
		if (!draft) drafts.set(id, draft = { id, kind, changed: false, rules: 0, scenarios: 0 })
		return draft
	}
	for (const [id, node] of effective) {
		if (node.kind === 'feature' || node.kind === 'lifecycle') scopeOf(id, node.kind).changed = true
		else if (node.kind === 'rule') {
			const feature = ruleFeature.get(id)
			if (feature === undefined) scopeOf(id, 'rule').changed = true
			else scopeOf(feature, 'feature').rules++
			if (node.movedFrom !== undefined && node.movedFrom !== feature && features.has(node.movedFrom)) scopeOf(node.movedFrom, 'feature').rules++
		}
		else {
			const targets = new Set<string>()
			for (const target of scenarios.get(id)?.demonstrates ?? []) {
				if (features.has(target)) targets.add(target)
				else {
					const feature = ruleFeature.get(target)
					if (feature !== undefined) targets.add(feature)
				}
			}
			if (targets.size === 0) scopeOf(id, 'scenario').changed = true
			else for (const feature of targets) scopeOf(feature, 'feature').scenarios++
		}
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

/** 介面字串 `changeSet.readiness.kind.<key>` 的 key；伺服器之後多了種類時顯示 `other`。 */
export function entryKindKey(kind: string): ReadinessEntryKind | 'other' {
	return ENTRY_KINDS.has(kind) ? kind as ReadinessEntryKind : 'other'
}
