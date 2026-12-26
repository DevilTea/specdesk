/**
 * 一條 Rule 和例子有關的讀取，給 Workbench 的節點檢視（W-03i2；P1-26「公式……在例子上的值（D306）」「例子表（……邊界、建議的例子列）」）。
 *
 * 這裡不算新的東西，只把已經有的結果整理成一條 Rule 的樣子：
 *
 * - **在例子上的值**（D306）：例子表求值時算到這條 Rule 的 Scenario（`coverage.ts` 的 {@link workspaceExampleAnalyses} 的 `reached`，和覆蓋、
 *   validate 同一份判斷，D265），把每一列的輸入拿去試算這條 Rule 自己的每個公式和 Predicate（`expression-compile.ts` 的試算，D328 第 3 點，
 *   和 MCP 的試算同一份）。例子表求值時只留下預期欄、決策表的欄直接用到的定義的值，中間的公式（被別的公式讀的）沒有留，所以這裡用同一列的輸入
 *   再算一次，值和當時的相同。一列沒有給齊某個定義要讀的名詞時，那個定義在那一列沒有值；算得了但求不出值（例如超出宣告的範圍）時記下原因的
 *   代碼。一個定義都算不了的列不列。最多列 {@link RULE_EXAMPLE_ROW_LIMIT} 列，`total` 是實際的列數。
 * - **建議的例子列**（11 §6〔共識：D347 第 3 點〕：跟著診斷或讀取結果回傳，Workbench 顯示，不儲存）：輸入用名詞的 ID 寫，這裡換成畫面排得出來的
 *   樣子（名詞的 `key` 和標題）。
 */
import type { JsonValue } from '../../domain/validation'
import type { DerivedIndex, IndexedResource } from '../derived-index/index'
import type { RuleBoundaryCoverage } from './boundary-coverage'
import { workspaceExampleAnalyses, type CoverageFinding } from './coverage'
import { prepareEvaluation, type EvaluationPlainValue } from './expression-compile'
import type { SuggestedExampleRow } from './expression-sampling'
import type { ExpressionWorld } from './expression-world'
import type { SpecMutationReport } from './spec-mutation'

/** 「在例子上的值」最多列出幾列。 */
export const RULE_EXAMPLE_ROW_LIMIT = 100

/** 一個定義在一列上的值：公式是十進位字串（boolean 的公式是布林），Predicate 是布林；求不出值時是原因的代碼。 */
export type RuleExampleValue = Readonly<{ value: EvaluationPlainValue | null }> | Readonly<{ failed: string }>
/** 一列的值，以定義的 ID 為 key；沒有給齊輸入的定義不在裡面。 */
export type RuleExampleRow = Readonly<{ row: string; title?: string; values: Readonly<Record<string, RuleExampleValue>> }>

export type RuleExampleValues = Readonly<{
	/** 算到這條 Rule 的 Scenario，照索引的順序；每個 Scenario 底下是算到的列，照例子表的順序。 */
	scenarios: readonly Readonly<{ id: string; title: string; rows: readonly RuleExampleRow[] }>[]
	/** 實際上有幾列算得了這條 Rule 的定義（列出來的可能比較少）。 */
	total: number
}>

/** 建議的例子列的一個輸入：名詞（ID、`key`、標題）和建議的值（傳輸格式）。 */
export type SuggestedInput = Readonly<{ noun: string; key?: string; title?: string; value: JsonValue }>
export type SuggestedRowView = Readonly<{ inputs: readonly SuggestedInput[]; reason: SuggestedExampleRow['reason']; note: string }>

/** 覆蓋對這條 Rule 的其他診斷（`coverage.ts` 的 `CoverageFinding`），建議的例子列換成畫面的寫法。 */
export type RuleCoverageFindingView = Omit<CoverageFinding, 'suggestions'> & Readonly<{ suggestions?: readonly SuggestedRowView[] }>

/** 規格 mutation 的結果（`spec-mutation.ts`），建議的例子列換成畫面的寫法。 */
export type RuleSpecMutationView = Omit<SpecMutationReport, 'findings'> & Readonly<{
	findings: readonly (Omit<SpecMutationReport['findings'][number], 'suggestions'> & Readonly<{ suggestions?: readonly SuggestedRowView[] }>)[]
}>

export type RuleExamplesView = Readonly<{
	rule: string
	values: RuleExampleValues
	/** 邊界覆蓋（`boundary-coverage.ts`）：和追溯矩陣同一份覆蓋。已軟刪除的 Rule、沒有門檻也沒有值域端點的 Rule 沒有。 */
	boundaries?: RuleBoundaryCoverage
	findings: readonly RuleCoverageFindingView[]
	/** 要求了才有：規格 mutation（按需計算，不放 validate，D345、D360）。 */
	mutation?: RuleSpecMutationView
}>

function titleOf(resource: IndexedResource | undefined): string {
	const title = resource?.data.title
	return typeof title === 'string' ? title : ''
}

/**
 * 這條 Rule 的公式和 Predicate 在例子列上的值（見檔頭）。`limit` 是最多列出幾列。
 */
export async function ruleExampleValues(index: DerivedIndex, world: ExpressionWorld, ruleId: string, limit = RULE_EXAMPLE_ROW_LIMIT): Promise<RuleExampleValues> {
	// 每個定義編譯一次；編譯不過（引用解析不到、定義本身有錯）的定義沒有值，原因在 validate。
	const prepared = world.definitionsOf(ruleId).flatMap((definition) => {
		const ready = prepareEvaluation(world, [definition.id])
		// 讀決策表輸出的定義（D468）要先決策，這裡只用列給的名詞，不列它。
		return ready.ok && ready.outputs.size === 0 ? [{ id: definition.id, nouns: [...ready.nouns], evaluate: ready.evaluate }] : []
	})
	if (prepared.length === 0) return { scenarios: [], total: 0 }
	const resources = new Map<string, IndexedResource>()
	for (const resource of index.resources) if (resource.kind === 'scenario' && !resources.has(resource.id)) resources.set(resource.id, resource)
	const scenarios: { id: string; title: string; rows: RuleExampleRow[] }[] = []
	let total = 0
	for (const [scenario, analysis] of await workspaceExampleAnalyses(index)) {
		if (!analysis.usable || !analysis.reached.has(ruleId)) continue
		const titles = new Map(analysis.rows.map(row => [row.row, row.title]))
		const rows: RuleExampleRow[] = []
		for (const facts of analysis.facts) {
			// 這一列給齊了輸入的定義才算得出來。
			const ready = prepared.filter(item => item.nouns.every(noun => facts.nouns.get(noun) !== undefined))
			if (ready.length === 0) continue
			total += 1
			if (total > limit) continue
			const values: Record<string, RuleExampleValue> = {}
			for (const item of ready) {
				const outcome = item.evaluate(Object.fromEntries(item.nouns.map(noun => [noun, facts.nouns.get(noun)])))
				const result = outcome.ok ? outcome.results.get(item.id) : undefined
				if (result?.status === 'value') values[item.id] = { value: result.value }
				else values[item.id] = { failed: result?.code ?? (outcome.ok ? 'expression.evaluation_failed' : outcome.diagnostics[0]?.code ?? 'expression.evaluation_failed') }
			}
			const title = titles.get(facts.row)
			rows.push({ row: facts.row, ...(title === undefined ? {} : { title }), values })
		}
		if (rows.length > 0) scenarios.push({ id: scenario, title: titleOf(resources.get(scenario)), rows })
	}
	return { scenarios, total }
}

/** 建議的例子列換成畫面的寫法：每個輸入帶名詞的 `key` 和標題（名詞找不到時只有 ID）。 */
export function suggestedRowView(world: ExpressionWorld, row: SuggestedExampleRow): SuggestedRowView {
	const inputs = Object.entries(row.values).map(([noun, value]): SuggestedInput => {
		const found = world.noun(noun)
		const key = world.keyOf(noun)
		const title = found?.data.title
		return { noun, ...(key === undefined ? {} : { key }), ...(typeof title === 'string' ? { title } : {}), value: value as JsonValue }
	})
	return { inputs, reason: row.reason, note: row.note }
}

export function coverageFindingView(world: ExpressionWorld, finding: CoverageFinding): RuleCoverageFindingView {
	const { suggestions, ...rest } = finding
	return { ...rest, ...(suggestions ? { suggestions: suggestions.map(row => suggestedRowView(world, row)) } : {}) }
}

export function specMutationView(world: ExpressionWorld, report: SpecMutationReport): RuleSpecMutationView {
	return {
		...report,
		findings: report.findings.map(({ suggestions, ...rest }) => ({ ...rest, ...(suggestions ? { suggestions: suggestions.map(row => suggestedRowView(world, row)) } : {}) })),
	}
}
