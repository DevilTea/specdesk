import type { NodeContradictionView } from '../../src/server/projects/semantic-views'
import type { ReviewThreadView } from '../../src/server/projects/reviews'

/**
 * 解決留言串時記錄的 Decision 的種類（Issue #264，owner 2026-12-17 選定的 B2 a；11 §7.4〔共識：D265、D278、D329〕，27 §4）：
 *
 * - `plain`：純文字，一般的結論紀錄（D76），送出時 `decision` 是文字本身，沒有寫就不記錄 Decision。
 * - `accept_as_evidence`：接受為驗證依據（11 §6「人在 review 接受的其他依據」）。只在錨定 Rule 的留言串上（驗證依據屬於 Rule），不帶 `finding`。
 * - `waive`：豁免已知矛盾。挑要豁免的那一個（`finding`：診斷碼、節點和位置），只能挑留言串錨定的節點上的；錨定在例子列上的只能挑那一列的，
 *   錨定在整個 Scenario 上的可以挑其中任何一列的（11 §7.4）。
 *
 * 有種類的 Decision 綁定節點的 digest，只記在錨定語意節點或例子列的一般留言串上（影響確認串、錨定在變更集、主題、資源上的只有純文字）。
 * 這裡只決定畫面給哪些選項；伺服器照 11 §7.4 重新檢查，拒絕的原因用 {@link decisionRefusalReason} 換成介面語言的句子。
 */
export const DECISION_FORM_KINDS = ['plain', 'accept_as_evidence', 'waive'] as const
export type DecisionFormKind = typeof DECISION_FORM_KINDS[number]

type ThreadLike = Pick<ReviewThreadView, 'anchor' | 'anchorKind'> & Readonly<{ kind?: ReviewThreadView['kind'] }>

/** 這個留言串解決時可以選的種類（依 {@link DECISION_FORM_KINDS} 的順序）。只有 `plain` 時畫面不顯示選項。 */
export function decisionKindsFor(thread: ThreadLike): readonly DecisionFormKind[] {
	if (thread.kind !== undefined && thread.kind !== 'review') return ['plain']
	if (!('node' in thread.anchor)) return ['plain']
	const onRule = thread.anchorKind === 'rule' && thread.anchor.row === undefined
	return onRule ? ['plain', 'accept_as_evidence', 'waive'] : ['plain', 'waive']
}

/** 可以豁免的已知矛盾：錨定在例子列上時只有那一列的，其他是節點上的全部（11 §7.4）。 */
export function waivableContradictions(contradictions: readonly NodeContradictionView[] | undefined, row: string | undefined): readonly NodeContradictionView[] {
	const all = contradictions ?? []
	return row === undefined ? all : all.filter(item => item.row === row)
}

const ROW_POSITION = /^\/examples\/rows\/([^/]+)(?:\/|$)/u

/** 豁免的位置在例子列上時那一列的 ID（位置是 `finding.path` 的寫法：例子列寫列 ID，D357）；其他是 undefined。 */
export function findingRow(path: string): string | undefined {
	return ROW_POSITION.exec(path)?.[1]
}

/** 一項已知矛盾在畫面上的識別（挑選時的值）。 */
export function contradictionKey(item: Pick<NodeContradictionView, 'code' | 'path'>): string {
	return `${item.code} ${item.path}`
}

export type DecisionFormInput = Readonly<{ kind: DecisionFormKind; text: string; node: string; finding?: Pick<NodeContradictionView, 'code' | 'path'> }>

/**
 * resolve 請求的 `decision` 欄位：純文字是文字本身（沒寫時沒有 Decision，回傳 undefined）；有種類的是 `{ body, kind, finding? }`。
 * 有種類但說明空白，或豁免沒有挑矛盾時也回傳 undefined（畫面先擋，不送出）。
 */
export function decisionField(input: DecisionFormInput): string | Readonly<{ body: string; kind: Exclude<DecisionFormKind, 'plain'>; finding?: Readonly<{ code: string; node: string; path: string }> }> | undefined {
	const text = input.text.trim()
	if (input.kind === 'plain') return text === '' ? undefined : text
	if (text === '') return undefined
	if (input.kind === 'accept_as_evidence') return { body: text, kind: 'accept_as_evidence' }
	if (!input.finding) return undefined
	return { body: text, kind: 'waive', finding: { code: input.finding.code, node: input.node, path: input.finding.path } }
}

/**
 * 11 §7.4 列的記錄時拒絕（`review.invalid_input`）和記錄有種類的 Decision 時其他的拒絕原因。伺服器的訊息是英文、寫給 Agent 看的
 * （`src/platform/handoff/waivers.ts` 的 `bindDecision`、`src/server/projects/reviews.ts` 的 `transition`）；畫面照這張表換成介面語言的
 * 句子（`changeSet.threads.decision.refusal.<key>`），原句收在「詳細資料」。對不上的照 `review.invalid_input` 的通用句子顯示。
 * tests/workbench-decision-kinds.test.ts 用伺服器實際的拒絕訊息檢查每一項都對得上。
 */
const REFUSALS: readonly (readonly [RegExp, string])[] = [
	[/^A (?:waive|accept_as_evidence) Decision is recorded on a thread anchored on a semantic node or on a row of an examples table/u, 'notOnNode'],
	[/^The anchor of this thread is deleted in the version given by at/u, 'anchorDeleted'],
	[/^The anchor of this thread is not in the version given by at/u, 'anchorMissing'],
	[/^The anchor of this thread is not in that version/u, 'anchorMissing'],
	[/^The Rule is not in that version/u, 'anchorMissing'],
	[/^accept_as_evidence takes no finding/u, 'evidenceWithFinding'],
	[/^accept_as_evidence is recorded on a thread anchored on a Rule/u, 'evidenceNotOnRule'],
	[/^finding\.node must be the node this thread is anchored on/u, 'findingNotOnAnchor'],
	[/^This thread is anchored on an example row, so finding\.path must be on that row/u, 'findingNotOnRow'],
	[/^That version has no known contradiction on this node, so there is nothing to waive/u, 'nothingToWaive'],
	[/^That version has no known contradiction \S+ at /u, 'noSuchContradiction'],
	[/^The anchor of this thread is not part of that contradiction in that version/u, 'anchorNotInvolved'],
	[/^That contradiction involves \d+ nodes, more than a Decision can bind/u, 'tooManyNodes'],
	[/^Every known contradiction on this node in that version involves other nodes too/u, 'involvesOtherNodes'],
]

/** 伺服器拒絕訊息對應的原因（`changeSet.threads.decision.refusal.<key>`）；對不上時是 undefined。 */
export function decisionRefusalReason(message: string | undefined): string | undefined {
	if (!message) return undefined
	return REFUSALS.find(([pattern]) => pattern.test(message))?.[1]
}

/** 拒絕訊息的對照表（測試用）。 */
export const DECISION_REFUSAL_KEYS: readonly string[] = [...new Set(REFUSALS.map(([, key]) => key))]
