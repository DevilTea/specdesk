import type { Diagnostic } from '../../domain/validation'
import type { DerivedIndex, IndexedResource } from '../derived-index/index'
import { anchorsOf, isLifecycleAnchor } from './anchors'
import type { RuleBoundaryCoverage } from './boundary-coverage'
import type { CoverageCheckMark, CoverageEvidence, CoverageFinding, CoverageLifecycleCell, CoverageOperationRow, CoverageReport, CoverageRowStatus, CoverageScenarioCell, CoverageSummary, EvidenceLevel, OperationOutcomeTarget } from './coverage'
import { summarizeCoverage, TRACEABILITY_COLUMNS } from './coverage'
import type { ExampleTarget, ExampleTargetScenario, RuleExampleTargets } from './example-targets'
import { FragmentDisplay } from './fragment-display'
import { indexSemanticSource } from './index-contributors'
import { lifecycleModelOf, type LifecycleModel } from './lifecycle-model'
import { decorateLifecycleRefs } from './lifecycle-refs'
import type { RuleNormalization } from './normalization'
import { SemanticReadError } from './reads'
import { compareRules } from './rule-rank'
import { LIFECYCLE_RESOURCE_KIND } from './schema'

/**
 * 追溯矩陣的畫面資料（P1-26、W-03i1；11 §6〔共識：D116、D142、D264、D265、D312〕）：覆蓋（`coverage.ts`）的每一列補上畫面要顯示的名稱，
 * 依 Feature 篩選、分頁。覆蓋怎麼算、依據算哪些不在這裡決定：這裡只讀 {@link CoverageReport}，所以矩陣的空格和 G2 的需求覆蓋是同一份計算（D84）。
 *
 * - **一列一條 Rule**（實際上沒有刪除的；D116：Lifecycle 不是列）。欄只有 Scenario 和 Lifecycle（{@link TRACEABILITY_COLUMNS}）；其他欄等
 *   對應的模組啟用（D46），第 1 階段沒有。
 * - **順序**：依 Feature 的 ID，同一個 Feature 裡照 Rule 的 `rank` 再依 ID（和大綱相同）。
 * - **名稱**：Rule 是 statement 的顯示字串，Feature、Scenario、Lifecycle 是 title；錨點帶 `display`（事件是 key，狀態是 D256 的
 *   `outer.inner=state`，和讀 Rule 時相同），連到 Predicate 的帶它的 key。目標不存在或讀不懂時 title 是空的，畫面顯示 ID。
 * - **依據的種類和證據層級分開**（D312）：`evidence` 每一筆各有 `kind` 和 `level`，原樣帶出；檢查標示帶 `source` 和 `claim`（實際檢查了什麼，
 *   D265），沒有籠統的「經過檢查」。
 * - **篩選**：`feature` 是一個 Feature 的 ID（不存在時丟出 `semantic.node_not_found`）。語意節點不分前後台，沒有其他篩選（11 §6、D475）。
 * - `summary` 是篩選之後的列數、有依據的列數、缺口數和依最強層級分別數的有依據的列（D451 第 (6) 點）；`workspace` 是整個 Workspace 的
 *   （和覆蓋回報的 `summary` 相同）。每一列另外帶 `strongestLevel`（依據裡最強的層級，缺口的列沒有）。
 * - **範例的目標、命中和斷言**（D455 第 (1) 點）：`exampleTargets` 照覆蓋原樣帶出，另外補上顯示用的名稱：有關的 Scenario 帶 title，guard 帶條件事件的 key
 *   （`eventKey`），invariant 錨點帶錨定位置的顯示字串（`display`，和 Lifecycle 欄相同）。
 * - **操作的結果目標**（D491 (2)）：`operations` 照覆蓋原樣帶出整個 Workspace 的（操作不屬於 Feature，不篩選、不分頁），有關的 Scenario 帶 title。
 */

export const DEFAULT_TRACEABILITY_LIMIT = 100
export const MAX_TRACEABILITY_LIMIT = 500

export type TraceabilityFeature = Readonly<{ id: string; title: string; deleted?: true; missing?: true }>

export type TraceabilityScenarioCell = CoverageScenarioCell & Readonly<{ title: string }>

export type TraceabilityLifecycleCell = CoverageLifecycleCell & Readonly<{
	/** Lifecycle 的 title（不存在或讀不懂時是空的）。 */
	title: string
	/** 錨定位置的顯示字串；錨點解析不到時沒有。 */
	display?: string
	/** 連到的 Predicate 的 key。 */
	predicateKey?: string
}>

/** 追溯矩陣的一個主張目標：覆蓋的 {@link ExampleTarget} 加上顯示用的名稱。 */
export type TraceabilityExampleTarget = Omit<ExampleTarget, 'scenarios'> & Readonly<{
	scenarios: readonly (ExampleTargetScenario & Readonly<{ title: string }>)[]
	/** guard 的條件事件的 key。 */
	eventKey?: string
	/** invariant 錨點的錨定位置的顯示字串；錨在操作上的目標（結果的錨點、`effect`、invariant，D464）是操作的 key。 */
	display?: string
}>

/** 追溯矩陣和 `get_coverage` 的一個操作的結果目標：有關的 Scenario 帶 title。 */
export type TraceabilityOperationRow = Omit<CoverageOperationRow, 'outcomes'> & Readonly<{ outcomes: readonly (Omit<OperationOutcomeTarget, 'scenarios'> & Readonly<{ scenarios: readonly (ExampleTargetScenario & Readonly<{ title: string }>)[] }>)[] }>

/** 追溯矩陣和 `get_coverage` 的 `exampleTargets`：不帶 Feature 頁用的 `scenarioRows`（`example-targets.ts`）。 */
export type TraceabilityExampleTargets = Omit<RuleExampleTargets, 'targets' | 'scenarioRows'> & Readonly<{ targets: readonly TraceabilityExampleTarget[] }>

export type TraceabilityRow = Readonly<{
	rule: Readonly<{ id: string; statement: string }>
	feature: TraceabilityFeature
	status: CoverageRowStatus
	evidence: readonly CoverageEvidence[]
	/** 依據裡最強的層級（D451 第 (6) 點）；缺口的列沒有。 */
	strongestLevel?: EvidenceLevel
	/** 有依據的主張還在算、或算過沒有結果（D499，{@link CoverageRow}）：`evidence` 可能少列，`strongestLevel` 可能更高。 */
	checksPending?: true
	checksUnavailable?: true
	scenarios: readonly TraceabilityScenarioCell[]
	lifecycle: readonly TraceabilityLifecycleCell[]
	/** Rule 本身那一列的檢查標示（決策表）。 */
	marks: readonly CoverageCheckMark[]
	/** 邊界覆蓋（W-03g1）：只是資訊，不改變這一列算不算有依據（D328）。 */
	boundaries?: RuleBoundaryCoverage
	/** 正規化覆蓋率（W-07，D402）：有哪些結構化內文、有沒有標「不需要正規化」、有沒有提示。 */
	normalization: RuleNormalization
	/** 覆蓋算出來、落在這條 Rule 上的其他診斷（沒涵蓋的邊界和建議的例子列、範圍是空的 invariant 錨點、正規化的提示）。 */
	findings: readonly CoverageFinding[]
	/** 範例的目標、命中和斷言（D455 第 (1) 點）：只是報告，不改變這一列算不算有依據。 */
	exampleTargets: TraceabilityExampleTargets
	/** 狀態模型的主張，每一條是一個目標（`coverage.ts`）；沒有時沒有這個欄位。 */
	claims?: CoverageReport['rows'][number]['claims']
}>

export type TraceabilityView = Readonly<{
	columns: typeof TRACEABILITY_COLUMNS
	/** 有列的 Feature（篩選用），依 ID。 */
	features: readonly TraceabilityFeature[]
	summary: CoverageSummary
	workspace: CoverageSummary
	rows: readonly TraceabilityRow[]
	/** 操作的結果目標（D491 (2)，整個 Workspace 的）。 */
	operations: readonly TraceabilityOperationRow[]
	/** 篩選之後的列（不只這一頁）有主張還在檢查（D499）：過一下再讀。 */
	checksPending?: true
	/** 篩選之後的列數。 */
	total: number
	/** 還有下一頁時：下一頁的 `offset`。 */
	nextOffset?: number
}>

export type TraceabilityOptions = Readonly<{ feature?: string; offset?: number; limit?: number }>

const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0
const titleOf = (value: unknown): string => typeof value === 'object' && value !== null && typeof (value as { title?: unknown }).title === 'string' ? (value as { title: string }).title : ''

export async function traceabilityView(index: DerivedIndex, report: CoverageReport, options: TraceabilityOptions = {}): Promise<TraceabilityView> {
	const first = <T extends IndexedResource>(kind: string) => {
		const found = new Map<string, T>()
		for (const resource of index.resources) if (resource.kind === kind && !found.has(resource.id)) found.set(resource.id, resource as T)
		return found
	}
	const features = first('feature')
	const rules = first('rule')
	const scenarios = first('scenario')
	const lifecycles = first(LIFECYCLE_RESOURCE_KIND)
	const featureOf = (id: string): TraceabilityFeature => {
		const found = features.get(id)
		return found ? { id, title: titleOf(found.data), ...(found.deleted ? { deleted: true as const } : {}) } : { id, title: '', missing: true }
	}
	if (options.feature !== undefined && !features.has(options.feature))
		throw new SemanticReadError('semantic.node_not_found', `${options.feature} is not a Feature in this source; the traceability matrix filters by the ID of a Feature.`)

	const ordered = [...report.rows].sort((a, b) => compare(a.parent, b.parent) || compareRules({ id: a.nodeId, rank: rules.get(a.nodeId)?.data.rank }, { id: b.nodeId, rank: rules.get(b.nodeId)?.data.rank }))
	const listed = [...new Set(ordered.map(row => row.parent))].map(featureOf)
	const filtered = options.feature === undefined ? ordered : ordered.filter(row => row.parent === options.feature)
	const offset = Math.max(Math.trunc(options.offset ?? 0), 0)
	const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_TRACEABILITY_LIMIT), 1), MAX_TRACEABILITY_LIMIT)
	const page = filtered.slice(offset, offset + limit)

	// 這一頁的 Rule 的 statement 顯示字串（引用的名詞、Rule 的 title）。
	const skipped: Diagnostic[] = []
	const display = new FragmentDisplay(indexSemanticSource(index), skipped)
	await display.load(page.map(row => rules.get(row.nodeId)?.data.statement))

	const models = new Map<string, LifecycleModel | undefined>()
	const modelOf = (id: string): LifecycleModel | undefined => {
		if (!models.has(id)) {
			const found = lifecycles.get(id)
			models.set(id, found && lifecycleModelOf(found.data))
		}
		return models.get(id)
	}
	const keys = new Map<string, string>()
	for (const names of index.names.values()) for (const name of names) if (!keys.has(name.id)) keys.set(name.id, name.key)
	const findings = new Map<string, CoverageFinding[]>()
	for (const finding of report.findings) {
		const list = findings.get(finding.nodeId)
		if (list) list.push(finding)
		else findings.set(finding.nodeId, [finding])
	}

	const rows: TraceabilityRow[] = []
	for (const row of page) {
		const data = rules.get(row.nodeId)?.data ?? {}
		// 覆蓋的 Lifecycle 格照錨點的順序，一個錨在 Lifecycle 上的錨點一格（錨點欄位不合法時沒有格）。
		const anchors = anchorsOf(data)
		const onLifecycle = anchors.flatMap((anchor, position) => isLifecycleAnchor(anchor) ? [position] : [])
		const decorated = onLifecycle.length === row.lifecycle.length && onLifecycle.length > 0
			? (await decorateLifecycleRefs('rule', { anchors: anchors as never }, modelOf)).anchors as readonly Readonly<{ display?: unknown }>[]
			: []
		rows.push({
			rule: { id: row.nodeId, statement: display.show(data.statement).text },
			feature: featureOf(row.parent),
			status: row.status,
			evidence: row.evidence,
			...(row.strongestLevel !== undefined ? { strongestLevel: row.strongestLevel } : {}),
			...(row.checksPending ? { checksPending: true as const } : {}),
			...(row.checksUnavailable ? { checksUnavailable: true as const } : {}),
			scenarios: row.scenarios.map(cell => ({ ...cell, title: titleOf(scenarios.get(cell.scenarioId)?.data) })),
			lifecycle: row.lifecycle.map((cell, position) => {
				const shown = decorated[onLifecycle[position]!]?.display
				const predicateKey = cell.predicate === undefined ? undefined : keys.get(cell.predicate)
				return {
					...cell,
					title: titleOf((lifecycles.get(cell.lifecycleId)?.data as { subject?: unknown } | undefined)?.subject),
					...(typeof shown === 'string' ? { display: shown } : {}),
					...(predicateKey !== undefined ? { predicateKey } : {}),
				}
			}),
			marks: row.marks,
			...(row.boundaries ? { boundaries: row.boundaries } : {}),
			normalization: row.normalization,
			...(row.claims ? { claims: row.claims } : {}),
			findings: findings.get(row.nodeId) ?? [],
			exampleTargets: {
				...withoutScenarioRows(row.exampleTargets),
				targets: row.exampleTargets.targets.map((target) => {
					const eventKey = target.kind === 'guard' && target.lifecycleId !== undefined ? modelOf(target.lifecycleId)?.eventKey(target.event!) : undefined
					const shown = target.operationId !== undefined ? keys.get(target.operationId) ?? target.operationId : target.kind === 'invariant_anchor' ? decorated[target.anchor!]?.display : target.fields?.join(', ')
					return {
						...target,
						scenarios: target.scenarios.map(item => ({ ...item, title: titleOf(scenarios.get(item.scenarioId)?.data) })),
						...(eventKey !== undefined ? { eventKey } : {}),
						...(typeof shown === 'string' ? { display: shown } : {}),
					}
				}),
			},
		})
	}
	return {
		columns: TRACEABILITY_COLUMNS,
		features: listed.sort((a, b) => compare(a.id, b.id)),
		summary: summarizeCoverage(filtered, report.operations),
		workspace: report.summary,
		rows,
		operations: report.operations.map(operation => ({ ...operation, outcomes: operation.outcomes.map(outcome => ({ ...outcome, scenarios: outcome.scenarios.map(item => ({ ...item, title: titleOf(scenarios.get(item.scenarioId)?.data) })) })) })),
		...(filtered.some(row => row.checksPending) ? { checksPending: true as const } : {}),
		total: filtered.length,
		...(offset + limit < filtered.length ? { nextOffset: offset + limit } : {}),
	}
}

function withoutScenarioRows(targets: RuleExampleTargets): Omit<RuleExampleTargets, 'scenarioRows'> {
	const { scenarioRows, ...rest } = targets
	void scenarioRows
	return rest
}
