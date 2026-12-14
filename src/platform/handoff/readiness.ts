import type { ChangeSetState } from '../change-sets/store'
import type { ValidationDiagnostic } from '../derived-index/index'
import type { DecisionBind, DecisionBinding, DecisionFinding, DecisionKind } from '../reviews/decision-binding'
import { ACTIVE_REVIEW_STATES, REVIEW_THREAD_KIND } from '../reviews/threads'
import type { CoverageReport } from '../semantic/coverage'
import type { HandoffExpansion } from './expansion'
import type { HandoffPinned, HandoffSource } from './pinned'
import type { KnownContradiction, WaiverEvaluator } from './waivers'

/**
 * 交接的 `readiness`、`unresolved` 和 `decisions[]`（W-03h1、P1-16；18 §2「輸出」，01 §3 的 G2 核心檢查，11 §7.4 的四種診斷，D265、
 * D276、D391、D393）。這裡只把已經算好的結果（`validate` 的診斷、覆蓋報告、留言串）依交接範圍分類，不重新檢查。正式交付的閘門在第 6 階段。
 *
 * | 來源 | 條件 | 列在 |
 * | --- | --- | --- |
 * | `validate` 的診斷，`kind` 是已知矛盾 | 在範圍內的 Feature、Rule、Scenario 上 | `blocking`（`knownContradiction`）；有效的豁免涵蓋時改列 `advisory`，帶 `waiver` |
 * | `validate` 的診斷，`kind` 是未完成、檢查沒有完成 | 同上 | `advisory` |
 * | `validate` 的診斷，`kind` 是資訊 | 同上 | 不列（D276、D296） |
 * | 失效的關聯（{@link DANGLING_LINK_CODES}，error 或 warning） | 同上 | `blocking`（`danglingLink`）和 `unresolved.danglingLinks`（01 §3，D58、D110） |
 * | 其他的 `validate` error（merge 本來就會擋的：引用的種類不對、內容不合 schema…） | 同上 | `blocking`（`validationError`）和 `unresolved.validation`（D393） |
 * | 覆蓋缺口（`coverage.no_evidence`） | 範圍內的 Rule | 預設 `advisory`；Workspace 設定成擋 G2 時（報告的 `blocking`）是 `blocking`（D90、D264） |
 * | 覆蓋報告的診斷（例如 invariant 錨點沒有例子列） | 範圍內的 Rule | 照它的 `kind`，和上面相同 |
 * | 還沒定案的留言串 | 錨定在 pin 的資源上（見下） | `unresolved.openThreads`；阻擋性的另外列在 `blocking`（`openBlockingThread`，D126） |
 *
 * - **範圍內的節點**：Lifecycle 當範圍時，Lifecycle 自己的診斷（`define()` 的 warning、必要 assertion 的 FAIL…）是 W-03h3（P1-25
 *   「`readiness` 的 Lifecycle 項目」），這裡只列 Feature、Rule、Scenario 上的。
 * - **留言串**（27 §3，D126；D387、D391、D394）：錨定在 `pinned.resources` 的資源上（例子列的錨點算它的 Scenario）。算進來的有三種
 *   （{@link countsInHandoff}）：在長期分支的內容上開的（`changeSetId` 是 null）、屬於已經 merge、來源的 commit 包含那次 merge 的變更集的（內容在來源上，
 *   D394），以及來源是變更集（預覽）時屬於那個變更集的。屬於被放棄的、或別的還開著的變更集的不算：談的內容不在長期分支上。只看一般的留言串
 *   （`review`），狀態 `open`、`ready`。
 * - **`decisions[]`**（18 §2，D76、D391、D394）：錨定在同一批資源上、照同一條規則算進來的留言串記錄的 Decision，不分資料庫或歸檔；標記刪除的
 *   （內容是空的）不列，有種類的例外（見下）。
 * - **豁免**（W-03h2；11 §7.4、18 §2〔共識：D265、D278、D329〕）：算進來的留言串記錄的 `waive` Decision 現在涵蓋某個已知矛盾時
 *   （`waivers.ts`：綁定的 digest 都沒變、矛盾牽涉的節點都在綁定裡、`finding` 相同），那一項不擋：從 `blocking` 改列 `advisory`，
 *   `waiver` 是那個 Decision 的留言串 ID〔判讀：18 §2 的 `waiver?` 欄位掛在被豁免的那一項上〕。好幾份都涵蓋時取留言串 ID 最小的。
 *   有種類的 Decision 在 `decisions[]` 另外帶 `kind`、`binds`、`finding` 和 `inEffect`（現在還有沒有效力）；說明被標記刪除時種類、綁定和
 *   效力不變（D298），所以照樣列，`text` 是空的。沒有給 {@link ReadinessInput.waivers} 時有種類的 Decision 一律當成沒有效力。
 * - **其他的 `validate` error**（D393）：範圍內節點上 `error` 等級、不屬於四種、也不是失效關聯的診斷，merge 時本來就會擋（22 §3），
 *   正常流程進不了長期分支，只有繞過 specdesk 直接改檔案才會出現；擋 G2。`warning` 不擋 merge，這裡也不列。
 */

export type ReadinessEntryKind = 'knownContradiction' | 'unfinished' | 'checkIncomplete' | 'coverageGap' | 'openBlockingThread' | 'danglingLink' | 'validationError'

export type ReadinessFinding = Readonly<{ code: string; node: string; path: string }>

/** `readiness` 的一項（18 §2：`finding { code, node, path }`、`waiver?`）。`waiver`：豁免這個已知矛盾的 Decision（留言串 ID），只出現在 `advisory`。 */
export type ReadinessEntry = Readonly<{ kind: ReadinessEntryKind; finding: ReadinessFinding; message: string; target?: string; thread?: string; waiver?: string }>

export type HandoffReadiness = Readonly<{ blocking: readonly ReadinessEntry[]; advisory: readonly ReadinessEntry[] }>

export type HandoffThreadAnchor = Readonly<{ node: string; row?: string }> | Readonly<{ resourceId: string }>

/** 一個留言串在交接裡要看的部分（資料庫和歸檔的都換成這個形狀）。 */
export type HandoffThread = Readonly<{
	id: string
	kind: string
	anchor: HandoffThreadAnchor
	state: string
	blocking: boolean
	changeSetId: string | null
	/** 留言串所屬變更集現在的狀態（`changeSetId` 不是 null 時）；沒給的當成不在長期分支上（和被放棄的一樣不算，D391）。 */
	changeSetState?: ChangeSetState
	/** 已經 merge 的變更集：來源有沒有包含那次 merge 的 commit（D394）。沒給的當成沒有。 */
	mergeInSource?: boolean
	/** 記錄的 Decision；`text` 是空字串表示說明被標記刪除（只有有種類的 Decision 會這樣帶進來，D298）。 */
	decision?: Readonly<{ text: string; recordedAt: string; binding?: DecisionBinding }>
}>

export type HandoffOpenThread = Readonly<{ ref: string; anchor: HandoffThreadAnchor; state: string; blocking: boolean; changeSetId: string | null }>
export type HandoffDanglingLink = Readonly<{ code: string; node: string; path: string; target?: string; message: string }>
export type HandoffValidationFinding = Readonly<{ level: 'error'; code: string; node: string; path: string; target?: string; message: string }>
export type HandoffUnresolved = Readonly<{ openThreads: readonly HandoffOpenThread[]; danglingLinks: readonly HandoffDanglingLink[]; validation: readonly HandoffValidationFinding[] }>

export type HandoffDecision = Readonly<{
	ref: string
	anchor: HandoffThreadAnchor
	text: string
	recordedAt: string
	changeSetId: string | null
	/** 有種類的 Decision（W-03h2，11 §7.4）：種類、綁定的節點和 digest、豁免的那一個矛盾，以及現在還有沒有效力。 */
	kind?: DecisionKind
	binds?: readonly DecisionBind[]
	finding?: DecisionFinding
	inEffect?: boolean
}>

/**
 * 失效的關聯（01 §3：沒有失效的關聯，也沒有指向已軟刪除資源的關聯；也包括錨點、決策表條件、`eventPath` 和例子表的目標，D58、D110）：
 * 目標不存在或已經軟刪除。目標存在但種類不對的（`…_kind`）不是失效的關聯，照其他的 `validate` error 算（D393）。
 */
export const DANGLING_LINK_CODES: ReadonlySet<string> = new Set([
	'validation.target_missing',
	'validation.target_deleted',
	'anchor.lifecycle_missing',
	'anchor.lifecycle_deleted',
	'anchor.event_missing',
	'anchor.state_missing',
	'anchor.predicate_missing',
	'anchor.predicate_deleted',
	'decision_table.lifecycle_missing',
	'decision_table.lifecycle_deleted',
	'decision_table.member_missing',
	'decision_table.state_missing',
	'decision_table.source_missing',
	'decision_table.source_deleted',
	'event_path.lifecycle_missing',
	'event_path.lifecycle_deleted',
	'event_path.event_missing',
	'example.column_missing',
	'example.column_deleted',
	'example.lifecycle_missing',
	'example.lifecycle_deleted',
	'example.member_missing',
	'example.state_missing',
	'expression.reference_missing',
	'expression.reference_deleted',
])

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

const READINESS_NODE_KINDS: ReadonlySet<string> = new Set(['feature', 'rule', 'scenario'])

/**
 * 留言串（和它記錄的 Decision）算不算進這份交接（D387、D391、D394）：在長期分支內容上開的、屬於已經 merge 而且來源包含那次 merge 的
 * 變更集的，以及來源變更集自己的。被放棄的、別的還開著的變更集的不算；merge 進別條長期分支、來源還沒有那些內容的也不算。
 */
export function countsInHandoff(thread: Pick<HandoffThread, 'changeSetId' | 'changeSetState' | 'mergeInSource'>, source: HandoffSource): boolean {
	if (thread.changeSetId === null || (thread.changeSetState === 'merged' && thread.mergeInSource === true)) return true
	return 'changeSetId' in source && thread.changeSetId === source.changeSetId
}

export function anchorId(anchor: HandoffThreadAnchor): string {
	return 'node' in anchor ? anchor.node : anchor.resourceId
}

/** 留言串可以錨定的 ID：`pinned.resources` 裡的資源（例子列算它的 Scenario，Scenario 本來就在裡面）。 */
export function handoffAnchorIds(pinned: Pick<HandoffPinned, 'resources'>): readonly string[] {
	return [...new Set(pinned.resources.filter(resource => resource.holder === undefined).map(resource => resource.ref))].sort(compareCodeUnits)
}

export type ReadinessInput = Readonly<{
	source: HandoffSource
	expansion: HandoffExpansion
	pinned: Pick<HandoffPinned, 'resources'>
	/** `validateDerivedIndex` 的結果。 */
	diagnostics: readonly ValidationDiagnostic[]
	coverage: Pick<CoverageReport, 'gaps' | 'findings'>
	/** 錨定在 {@link handoffAnchorIds} 上的留言串（多給的會略過）。 */
	threads: readonly HandoffThread[]
	/** 判斷豁免的效力（W-03h2，`waivers.ts`），和來源現在全部的已知矛盾（範圍外的也給：`inEffect` 要看那個矛盾還在不在）。 */
	waivers?: Readonly<{ evaluator: WaiverEvaluator; contradictions: readonly KnownContradiction[] }>
	/** 另外要列進 `decisions[]` 的錨點：範圍內 Rule 的 invariant 錨點所在的 Lifecycle，只列它們上面有種類的 Decision（覆蓋的主張會寫到，D265）。 */
	decisionAnchors?: readonly string[]
}>

export type HandoffReadinessResult = Readonly<{ readiness: HandoffReadiness; unresolved: HandoffUnresolved; decisions: readonly HandoffDecision[] }>

export function computeHandoffReadiness(input: ReadinessInput): HandoffReadinessResult {
	const inScope = new Set(input.expansion.nodes.filter(node => READINESS_NODE_KINDS.has(node.kind)).map(node => node.id))
	const blocking: ReadinessEntry[] = []
	const advisory: ReadinessEntry[] = []
	const danglingLinks: HandoffDanglingLink[] = []
	const validation: HandoffValidationFinding[] = []
	const seen = new Set<string>()
	// 只合併完全一樣的（同一筆診斷從兩條路進來）：同一個位置上的兩筆不同發現（一張表的兩個缺口）訊息不同，各算一筆。
	const once = (kind: string, code: string, node: string, path: string, target: string | undefined, message: string) => {
		const key = JSON.stringify([kind, code, node, path, target ?? null, message])
		if (seen.has(key)) return false
		seen.add(key)
		return true
	}
	const anchors = new Set(handoffAnchorIds(input.pinned))
	const extraAnchors = new Set(input.decisionAnchors ?? [])
	const counted = [...input.threads]
		.sort((a, b) => compareCodeUnits(a.id, b.id))
		.filter(thread => (anchors.has(anchorId(thread.anchor)) || (extraAnchors.has(anchorId(thread.anchor)) && thread.decision?.binding !== undefined)) && countsInHandoff(thread, input.source))
	// 豁免（W-03h2）：算進來的留言串記錄的 `waive` Decision，依留言串 ID。
	const waives = input.waivers ? counted.flatMap(thread => thread.decision?.binding?.kind === 'waive' ? [{ id: thread.id, binding: thread.decision.binding }] : []) : []
	const waiverOf = (finding: ReadinessFinding): string | undefined => waives.find(waive => input.waivers!.evaluator.covers(waive.binding, finding))?.id
	const classify = (kind: string | undefined, entry: Omit<ReadinessEntry, 'kind'>) => {
		if (kind !== 'knownContradiction' && kind !== 'unfinished' && kind !== 'checkIncomplete') return
		if (!once(kind, entry.finding.code, entry.finding.node, entry.finding.path, entry.target, entry.message)) return
		const waiver = kind === 'knownContradiction' ? waiverOf(entry.finding) : undefined
		if (waiver !== undefined) advisory.push({ kind, ...entry, waiver })
		else (kind === 'knownContradiction' ? blocking : advisory).push({ kind, ...entry })
	}

	for (const diagnostic of input.diagnostics) {
		if (diagnostic.node === undefined || !inScope.has(diagnostic.node)) continue
		const finding = { code: diagnostic.code, node: diagnostic.node, path: diagnostic.path }
		const target = diagnostic.target === undefined ? {} : { target: diagnostic.target }
		if (DANGLING_LINK_CODES.has(diagnostic.code) && diagnostic.level !== 'advisory') {
			if (!once('danglingLink', diagnostic.code, diagnostic.node, diagnostic.path, diagnostic.target, diagnostic.message)) continue
			blocking.push({ kind: 'danglingLink', finding, message: diagnostic.message, ...target })
			danglingLinks.push({ ...finding, ...target, message: diagnostic.message })
			continue
		}
		if (diagnostic.kind !== undefined) {
			classify(diagnostic.kind, { finding, message: diagnostic.message, ...target })
			continue
		}
		if (diagnostic.level !== 'error' || !once('validationError', diagnostic.code, diagnostic.node, diagnostic.path, diagnostic.target, diagnostic.message)) continue
		blocking.push({ kind: 'validationError', finding, message: diagnostic.message, ...target })
		validation.push({ level: 'error', ...finding, ...target, message: diagnostic.message })
	}

	for (const gap of input.coverage.gaps) {
		if (!inScope.has(gap.nodeId) || !once('coverageGap', gap.code, gap.nodeId, '/', undefined, gap.message)) continue
		;(gap.blocking ? blocking : advisory).push({ kind: 'coverageGap', finding: { code: gap.code, node: gap.nodeId, path: '/' }, message: gap.message })
	}
	for (const finding of input.coverage.findings) {
		if (!inScope.has(finding.nodeId)) continue
		classify(finding.kind, { finding: { code: finding.code, node: finding.nodeId, path: finding.path }, message: finding.message, ...(finding.target === undefined ? {} : { target: finding.target }) })
	}

	const openThreads: HandoffOpenThread[] = []
	const decisions: HandoffDecision[] = []
	for (const thread of counted) {
		const anchored = anchorId(thread.anchor)
		const binding = thread.decision?.binding
		if (thread.decision && (thread.decision.text !== '' || binding)) {
			decisions.push({
				ref: thread.id,
				anchor: thread.anchor,
				text: thread.decision.text,
				recordedAt: thread.decision.recordedAt,
				changeSetId: thread.changeSetId,
				...(binding ? { kind: binding.kind, binds: binding.binds, ...(binding.finding ? { finding: binding.finding } : {}), inEffect: input.waivers ? input.waivers.evaluator.inEffect(binding, input.waivers.contradictions) : false } : {}),
			})
		}
		if (!anchors.has(anchored)) continue
		if (thread.kind !== REVIEW_THREAD_KIND || !(ACTIVE_REVIEW_STATES as readonly string[]).includes(thread.state)) continue
		openThreads.push({ ref: thread.id, anchor: thread.anchor, state: thread.state, blocking: thread.blocking, changeSetId: thread.changeSetId })
		if (thread.blocking) {
			const row = 'node' in thread.anchor && thread.anchor.row !== undefined ? ` (example row ${thread.anchor.row})` : ''
			blocking.push({ kind: 'openBlockingThread', finding: { code: 'review.open_blocking_thread', node: anchored, path: '/' }, thread: thread.id, message: `A blocking review thread on ${anchored}${row} is still ${thread.state}; resolve or dismiss it before the formal handoff (G2; 27 §3, D126).` })
		}
	}

	const order = (a: ReadinessEntry, b: ReadinessEntry) => compareCodeUnits(a.finding.node, b.finding.node) || compareCodeUnits(a.finding.path, b.finding.path) || compareCodeUnits(a.finding.code, b.finding.code) || compareCodeUnits(a.thread ?? '', b.thread ?? '') || compareCodeUnits(a.message, b.message) || compareCodeUnits(a.target ?? '', b.target ?? '')
	return Object.freeze({
		readiness: Object.freeze({ blocking: Object.freeze(blocking.sort(order)), advisory: Object.freeze(advisory.sort(order)) }),
		unresolved: Object.freeze({
			openThreads: Object.freeze(openThreads),
			danglingLinks: Object.freeze(danglingLinks.sort((a, b) => compareCodeUnits(a.node, b.node) || compareCodeUnits(a.path, b.path) || compareCodeUnits(a.code, b.code) || compareCodeUnits(a.message, b.message) || compareCodeUnits(a.target ?? '', b.target ?? ''))),
			validation: Object.freeze(validation.sort((a, b) => compareCodeUnits(a.node, b.node) || compareCodeUnits(a.path, b.path) || compareCodeUnits(a.code, b.code) || compareCodeUnits(a.message, b.message) || compareCodeUnits(a.target ?? '', b.target ?? ''))),
		}),
		decisions: Object.freeze(decisions),
	})
}
