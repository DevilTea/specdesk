import type { HandoffReadiness, ReadinessEntry, ReadinessEntryKind } from '../../src/platform/handoff/readiness'

/**
 * 變更集頁的交接準備度（`readiness`，P1-27；18 §2、§2.1，01 §3 的 G2，11 §7.4，D84、D265）：畫面要的純邏輯。
 *
 * - **範圍**：交接的範圍是 Feature、Rule、Scenario 或 Lifecycle（18 §2〔推得：D46、D250〕）。這個變更集改到的節點來自 Impact 的出發點
 *   （`sources`），名稱和所屬關係來自變更集版本的大綱。改到的 Feature、Lifecycle 本身是範圍；改到的 Rule 算進它所屬的 Feature
 *   （大綱裡 Feature 底下的 `rules`）；改到的 Scenario 算進它示範的 Feature，或它示範的 Rule 所屬的 Feature（Feature 範圍的交接
 *   本來就帶示範它或它的 Rule 的 Scenario，18 §2 第 1 步）。大綱對不到 Feature 的 Rule、Scenario 自己當範圍。已刪除的節點不能當範圍
 *   （head 上不存在），不列，只數有幾個；其他種類（名詞、Story、主題…）不是交接的範圍，不列。
 * - **按「檢查」才讀**（owner 2026-12-16 決定）：每個範圍各讀一次交接，一次最多 {@link READINESS_BATCH_SIZE} 個，依序讀。
 * - **過期**：每一份結果記下讀的時候變更集的版本；版本變了就是過期，不自動重讀。
 */

/** 一次按「檢查」最多讀幾個範圍的交接。 */
export const READINESS_BATCH_SIZE = 20

/** 大綱最多讀幾頁、一頁幾個節點（和 Impact 面板讀節點名稱的上限相同）；超過的節點對不到 Feature，自己當範圍，名稱只顯示 ID。 */
export const READINESS_OUTLINE_PAGES = 10
export const READINESS_OUTLINE_PAGE_SIZE = 500

/** 大綱裡要讀的種類：Feature（和它的 Rule）、Scenario、Lifecycle。 */
export const READINESS_OUTLINE_KINDS = ['feature', 'scenario', 'lifecycle'] as const

export type ReadinessScopeKind = 'feature' | 'lifecycle' | 'rule' | 'scenario'

/** Impact 的一個出發點（`ImpactSource` 用到的部分）。 */
export type ChangedNode = Readonly<{ id: string; kind: string; status: string }>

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

/** 從被改的節點和大綱推出要檢查的範圍（規則見檔頭）。依種類（Feature、Lifecycle、Rule、Scenario）、名稱（沒有名稱的在後）、ID 排序。 */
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

	type Draft = { id: string; kind: ReadinessScopeKind; changed: boolean; rules: number; scenarios: number }
	const drafts = new Map<string, Draft>()
	const scopeOf = (id: string, kind: ReadinessScopeKind): Draft => {
		let draft = drafts.get(id)
		if (!draft) drafts.set(id, draft = { id, kind, changed: false, rules: 0, scenarios: 0 })
		return draft
	}
	let deleted = 0
	const seen = new Set<string>()
	for (const node of changed) {
		if (seen.has(node.id)) continue
		seen.add(node.id)
		if (GONE.has(node.status)) {
			if (node.kind in SCOPE_ORDER) deleted++
			continue
		}
		if (node.kind === 'feature' || node.kind === 'lifecycle') scopeOf(node.id, node.kind).changed = true
		else if (node.kind === 'rule') {
			const feature = ruleFeature.get(node.id)
			if (feature === undefined) scopeOf(node.id, 'rule').changed = true
			else scopeOf(feature, 'feature').rules++
		}
		else if (node.kind === 'scenario') {
			const targets = new Set<string>()
			for (const id of scenarios.get(node.id)?.demonstrates ?? []) {
				if (features.has(id)) targets.add(id)
				else {
					const feature = ruleFeature.get(id)
					if (feature !== undefined) targets.add(feature)
				}
			}
			if (targets.size === 0) scopeOf(node.id, 'scenario').changed = true
			else for (const feature of targets) scopeOf(feature, 'feature').scenarios++
		}
	}
	const scopes = [...drafts.values()].map((draft): ReadinessScope => {
		const title = titles.get(draft.id)
		return { ...draft, ...(title === undefined ? {} : { title }) }
	})
	// 沒有名稱（大綱裡找不到）的排在同種類的最後。
	scopes.sort((a, b) => SCOPE_ORDER[a.kind] - SCOPE_ORDER[b.kind] || Number(a.title === undefined) - Number(b.title === undefined) || compareCodeUnits(a.title ?? '', b.title ?? '') || compareCodeUnits(a.id, b.id))
	return { scopes, deleted }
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
