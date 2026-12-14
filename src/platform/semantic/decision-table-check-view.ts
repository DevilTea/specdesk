/**
 * 決策表的檢查結果給 Workbench 看的樣子（W-03i2；P1-26「決策表和檢查結果」、11 §8 的區域）。
 *
 * 檢查本身在 `decision-table-check.ts`，分析結果的區域用欄的 ID 寫。這裡只換寫法：每個方塊換成 key 檢視的 `when`（欄的 key 和
 * `decisionTableColumns` 相同、值照 key 檢視），畫面才能把區域排進和表格同一組欄底下。不新增檢查，也不改變檢查的結果。
 *
 * 一個區域的方塊可能很多，每個區域最多列 {@link DECISION_TABLE_REGION_BOX_LIMIT} 個，`total` 是實際的個數；重疊、矛盾和每個輸出值的
 * 分組最多列 {@link DECISION_TABLE_REGION_GROUP_LIMIT} 組，同樣帶 `total`。
 */
import type { JsonValue } from '../../domain/validation'
import type { DecisionTableAnalysisView, DecisionTableFinding, Existence } from './decision-table-check'
import type { StoredRegion } from './decision-table-compile'
import type { DecisionTableRegionNaming } from './decision-table-key-view'

/** 一個區域最多列出幾個方塊。 */
export const DECISION_TABLE_REGION_BOX_LIMIT = 20
/** 重疊、矛盾、一個輸出的值的分組最多列出幾組。 */
export const DECISION_TABLE_REGION_GROUP_LIMIT = 50

/** 一個區域：一串方塊（key 檢視的 `when`），合起來就是這個區域；`total` 是方塊實際的個數。 */
export type DecisionTableRegionView = Readonly<{ boxes: readonly JsonValue[]; total: number }>
/** 有沒有這樣的輸入組合；有的時候帶一個例子（key 檢視的 `when`，每個欄一個值）。 */
export type DecisionTableExistenceView = Readonly<{ exists: true; witness: JsonValue }> | Readonly<{ exists: false }> | Readonly<{ exists: 'unknown' }>
/** 一起命中的幾列（列的 ID）和它們一起命中的區域。 */
export type DecisionTableRuleGroupView = Readonly<{ rules: readonly string[]; region: DecisionTableRegionView }>

export type DecisionTableCheckView = Readonly<{
	/** 位置相對於 Rule（`/decisionTable/...`）；和 validate 的決策表檢查同一份判斷。 */
	findings: readonly DecisionTableFinding[]
	/** 引用都解析得到、編譯成功時才有。`fallback`、`incomplete` 時只有已經算完的部分（11 §8）。 */
	analysis?: Readonly<{
		status: DecisionTableAnalysisView['status']
		gap: DecisionTableExistenceView
		contradiction: DecisionTableExistenceView
		/** 沒有任何一列回答的區域。 */
		gaps?: DecisionTableRegionView
		overlaps?: Readonly<{ groups: readonly DecisionTableRuleGroupView[]; total: number }>
		contradictions?: Readonly<{ groups: readonly DecisionTableRuleGroupView[]; total: number }>
		/** 條件到不了的列、命中了但不會生效的列（列的 ID）。 */
		unreachable?: readonly string[]
		ineffective?: readonly string[]
		/** 每一列命中的區域，和它真的決定輸出的區域（只有 `complete` 時有 `decides`）。 */
		rules?: readonly Readonly<{ id: string; matches: DecisionTableRegionView; decides?: DecisionTableRegionView }>[]
		/** 每個輸出（輸出的 ID）會是哪些值、各在哪個區域。 */
		outputs?: readonly Readonly<{ output: string; groups: readonly Readonly<{ values: readonly JsonValue[]; region: DecisionTableRegionView }>[]; total: number }>[]
		/** 每個條件事件設定（`index` 是 `guards` 裡的位置）會產生、不會產生條件事件的區域。 */
		guards?: readonly Readonly<{ index: number; occurs: DecisionTableRegionView; absent: DecisionTableRegionView }>[]
	}>
}>

/** 檢查結果換成畫面的寫法（見檔頭）。 */
export function decisionTableCheckView(findings: readonly DecisionTableFinding[], analysis: DecisionTableAnalysisView | undefined, naming: DecisionTableRegionNaming): DecisionTableCheckView {
	if (!analysis) return { findings }
	const region = (stored: StoredRegion): DecisionTableRegionView => ({ boxes: stored.slice(0, DECISION_TABLE_REGION_BOX_LIMIT).map(box => naming.when(box)), total: stored.length })
	const existence = (value: Existence): DecisionTableExistenceView => value.exists === true ? { exists: true, witness: naming.when(value.witness) } : value
	const groups = (list: readonly Readonly<{ rules: readonly string[]; region: StoredRegion }>[]) => ({
		groups: list.slice(0, DECISION_TABLE_REGION_GROUP_LIMIT).map(group => ({ rules: group.rules, region: region(group.region) })),
		total: list.length,
	})
	return {
		findings,
		analysis: {
			status: analysis.status,
			gap: existence(analysis.gap),
			contradiction: existence(analysis.contradiction),
			...(analysis.gaps ? { gaps: region(analysis.gaps) } : {}),
			...(analysis.overlaps ? { overlaps: groups(analysis.overlaps) } : {}),
			...(analysis.contradictions ? { contradictions: groups(analysis.contradictions) } : {}),
			...(analysis.unreachable ? { unreachable: analysis.unreachable } : {}),
			...(analysis.ineffective ? { ineffective: analysis.ineffective } : {}),
			...(analysis.rules ? { rules: analysis.rules.map(rule => ({ id: rule.id, matches: region(rule.matches), ...(rule.decides ? { decides: region(rule.decides) } : {}) })) } : {}),
			...(analysis.outputs
				? {
						outputs: Object.entries(analysis.outputs).map(([output, list]) => ({
							output,
							groups: list.slice(0, DECISION_TABLE_REGION_GROUP_LIMIT).map(group => ({ values: group.values.map(value => naming.value(output, value)), region: region(group.region) })),
							total: list.length,
						})),
					}
				: {}),
			...(analysis.guards ? { guards: analysis.guards.map(guard => ({ index: guard.index, occurs: region(guard.occurs), absent: region(guard.absent) })) } : {}),
		},
	}
}
