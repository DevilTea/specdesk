import type { JsonObject } from '../../domain/validation'
import { isRecord } from '../../domain/validation'
import { anchorsOf, isLifecycleAnchor, isOperationAnchor } from './anchors'
import type { ShapeSamples } from './shape-evidence'
import { ruleBoundaries } from './boundary-coverage'
import { ruleEffects } from './expression-format'
import type { ExpressionWorld } from './expression-world'

/**
 * 範例的目標、命中和斷言（11 §6「範例的目標、命中和斷言」〔共識：D455〕，D460 第 (10) 點）：覆蓋的報告另外分開報每條 Rule 的每個主張目標有沒有例子列命中、
 * 有沒有斷言、結果如何。只是報告：覆蓋的定義（D264）、證據層級（D451 第 (6) 點）和診斷都不變，不擋 G2 和 merge（D455；D472 的 E 級，可以設定擋 G2 是建模擴充
 * 第 0 步的事，這裡沒有接）。
 *
 * **主張目標**用既有的元素 ID 和認得出的位置定位，不從自然語言猜（每個目標帶 `path`，是 Rule 檔案裡的 JSON pointer）：
 * - `formula`、`predicate`：Rule 自己的公式、Predicate（元素 ID）。
 * - `threshold`：Rule 自己的公式、Predicate 裡的數值比較（門檻；定義 ID 和比較的位置，和邊界覆蓋同一份，`boundary-coverage.ts`）。
 * - `decision_branch`：Rule 的決策表的每一條規則（分支；規則的元素 ID）。
 * - `guard`：決策表的 guard（路徑上的條件事件要由決策產生），只算這條 Rule 有那個事件的 condition 錨點的（沒有錨點的 guard 不在路徑上檢查）；同一個事件錨在
 *   好幾份 Lifecycle 上時，每份 Lifecycle 各是一個目標。
 * - `invariant_anchor`：invariant 錨點連到 Predicate 時（錨點的位置；狀態路徑上那個位置的結果）。錨在操作上的 invariant（D463）也是，帶 `operationId`、`outcome`。
 * - `outcome`：錨在操作上的 `condition`、`permission` 錨點（D464 (1)：每個結果都是主張目標；結果的合成經過的錨點，帶 `operationId`、`outcome`）。輸出結果的決策表
 *   的分支照舊是 `decision_branch`。
 * - `effect`：Rule 的每一筆 `expression.effects`（D464 (1)；`outcome` 是它的結果，`effect` 是它在 `effects` 的位置）。
 * 沒有任何目標的 Rule 是 `textOnly`：只有文字的義務，例子檢查不了（沒有建模，或要人工檢查）。
 * 操作的每個結果另外是一個目標（D491 (2)，不屬於任何 Rule；key 是 {@link exampleTargetKey.operationOutcome}，覆蓋報告的 `operations` 照它彙整，`coverage.ts`）：列的受測的操作是這個操作、
 * 算出的結果是它就命中，模型算不出的結果看列的結果欄；結果欄不符時預期和算出的結果都是直接的目標。
 *
 * **命中**：列實際算到的東西（例子表的一致性檢查，`examples-check.ts`）。公式、Predicate 是列的計算真的讀到它的值（`bedrock/expression` 的 `reads`：`if` 沒走到的
 * 一邊、短路沒算到的引用不算；缺輸入、編譯不過也不算）；門檻是讀到的定義裡實際算到那個比較；決策表分支是 match 時實際決定結果的規則（`bedrock/decision` 的
 * `deciding`），不看輸出碰巧相同；guard 是列的 `eventPath` 走過那個條件事件；invariant 錨點是列在它的範圍裡（依位置進來、求不出 Predicate 而被排除的列不算，D355）；
 * 結果的錨點是列的結果合成真的求出它的 Predicate；`effect` 是列的 after 真的套用它，這時它算每個名詞讀到的公式、Predicate 和門檻也命中（同一筆 `effect` 裡沒有寫預期值的名詞也算）。
 *
 * **斷言**（owner 2026-12-19 確認：預期值的計算經過它就算）：列有一個檢查，它的計算經過這個目標。預期欄的公式、Predicate 經過它實際讀到的定義和算到的比較；
 * 預期欄的決策表輸出經過決定結果的分支和表的公式、Predicate 欄；路徑上的 guard 經過 guard 本身和那一刻決定結果的分支；invariant 錨點的 Predicate 本身就是斷言（預期成立）。
 * 結果欄（D464）經過結果合成的每個錨點和決定結果的分支：預期或算出的結果的錨點（預期成功時是全部錨點）是直接的，其他錨點是上游；after 欄經過算它的 `effect`
 * （直接）、那筆 `effect` 算這個名詞時實際讀到的公式、Predicate 和門檻（上游），以及結果的合成（上游）；用操作後的值求的定義、表和 invariant 經過它們讀的名詞的 `effect`，連同那些
 * `effect` 讀到的（都是上游）。
 *
 * **結果的歸屬**（owner 2026-12-19 確認：通過傳給全部，不符只給直接目標）：檢查一致時，經過的每個目標都算通過。不符時，只有直接寫預期值的目標（預期欄的公式或
 * Predicate 和它自己的門檻、決定結果的分支、guard、invariant 錨點和它的 Predicate）算不符；上游經過的定義（被讀到的公式、Predicate 和它們的門檻，表的公式、
 * Predicate 欄）是 `inconclusive`：有關的列不符，無法判斷是不是它錯。
 *
 * **結果**（沿用既有的比對）：檢查一致是通過；`example.mismatch`、`example.invariant_violated` 是不符；其他（求不出值、缺輸入、缺口、規則意見不一、落在不可能的組合、
 * 公式超出範圍、超過上限或預算）是求不出值或分析沒有完成。計算沒有做完、不知道會經過哪個目標時（缺輸入、編譯不過、求值中途失敗或超過上限），那個檢查算進它可能
 * 經過的每個目標（定義的閉包和裡面的門檻、表的每個分支）的「求不出值」。一個目標的結果：任何一列不符就是不符（一列通過不會蓋掉另一列的不符），否則有一列通過就是
 * 通過，否則無法判斷、求不出值、命中了但缺預期值；沒有列命中時，經證實走不到（決策表檢查器證明的到不了、不會生效的規則）、還沒檢查（求值預算用完、沒有檢查的列
 * 可能碰到它）和沒命中分開。
 */

/** 一個檢查對經過的目標給的結果（沿用既有的比對）。 */
export type ExampleCheckResult = 'passed' | 'mismatch' | 'not_evaluable'

/**
 * 一列的一個檢查（預期欄、路徑上的 guard、invariant 錨點）：`direct` 是直接寫預期值的目標，`upstream` 是計算經過的上游目標（{@link exampleTargetKey}）；
 * `attempted` 是計算沒有做完時它可能經過的東西（定義的 key、表的 key，或 guard、invariant 錨點本身）。
 */
export type ExampleTargetCheck = Readonly<{ result: ExampleCheckResult; direct: readonly string[]; upstream: readonly string[]; attempted: readonly string[] }>

/**
 * 一列命中的目標和它的檢查（`examples-check.ts` 收集，只在覆蓋要求時）。求值預算用完、沒有檢查的列沒有命中和檢查，`unchecked` 是它可能碰到的東西（預期欄、路徑上的
 * guard 和範圍裡的 invariant 錨點可能經過的定義、表、guard 和錨點的 key）。
 */
export type ExampleRowTargets = Readonly<{ row: string; hits: readonly string[]; checks: readonly ExampleTargetCheck[]; unchecked?: readonly string[] }>

/** 目標在內部的 key（只在計算裡用，不對外）。 */
export const exampleTargetKey = Object.freeze({
	definition: (id: string) => `definition\u0000${id}`,
	threshold: (definition: string, path: string) => `threshold\u0000${definition}\u0000${path}`,
	branch: (table: string, branch: string) => `branch\u0000${table}\u0000${branch}`,
	guard: (table: string, position: number, lifecycleId: string) => `guard\u0000${table}\u0000${position}\u0000${lifecycleId}`,
	invariant: (anchor: string) => `invariant\u0000${anchor}`,
	/** 錨在操作上的 `condition`、`permission` 錨點（結果的合成，D464）。 */
	outcomeAnchor: (rule: string, index: number) => `outcome\u0000${rule}\u0000${index}`,
	/** Rule 的一筆 `effect`（D464）。 */
	effect: (rule: string, index: number) => `effect\u0000${rule}\u0000${index}`,
	/** 操作的一個結果（D491 (2)：覆蓋報告另外列的操作的結果目標，不屬於任何 Rule）。 */
	operationOutcome: (operation: string, outcome: string) => `operationOutcome\u0000${operation}\u0000${outcome}`,
	/** 只用在 `attempted`、`unchecked`：表的每一個分支。 */
	table: (table: string) => `table\u0000${table}`,
})

/** 一列對一個目標的結果：命中了但缺預期值、求不出值或分析沒有完成、有關的列不符而無法判斷、不符、通過。 */
export type ExampleTargetRowResult = 'no_expected' | 'not_evaluable' | 'inconclusive' | 'mismatch' | 'passed'

/** 一個目標的結果：一列以上命中時照列的結果；沒有列命中時是沒命中、還沒檢查或經證實走不到。 */
export type ExampleTargetResult = 'not_hit' | 'unchecked' | 'unreachable' | ExampleTargetRowResult

/** 由弱到強（摘要的順序）。 */
export const EXAMPLE_TARGET_RESULTS: readonly ExampleTargetResult[] = Object.freeze(['not_hit', 'unchecked', 'unreachable', 'no_expected', 'not_evaluable', 'inconclusive', 'mismatch', 'passed'])

export type ExampleTargetKind = 'formula' | 'predicate' | 'threshold' | 'decision_branch' | 'guard' | 'invariant_anchor' | 'outcome' | 'effect' | 'shape'

/** 一個 Scenario 的列對目標的結果：每一種結果的列數（`unchecked` 是沒有檢查、可能碰到它的列），和最多 {@link TARGET_ROW_SAMPLE} 個得出目標結果的列 ID。 */
export type ExampleTargetScenario = Readonly<{
	scenarioId: string
	counts: Readonly<Partial<Record<ExampleTargetRowResult | 'unchecked', number>>>
	/** 這個 Scenario 裡結果和目標的結果相同的列（照列的順序，最多 {@link TARGET_ROW_SAMPLE} 個）：不符時就是不符的列。 */
	rows: readonly string[]
}>

/** 每個 Scenario 列出的列 ID 的上限：列數在 `counts`，不隨例子表的大小長大。 */
export const TARGET_ROW_SAMPLE = 3

/**
 * 一個主張目標（見檔頭）。`path` 是 Rule 檔案裡的 JSON pointer；`definition` 是公式、Predicate 或門檻所在的定義，`operator` 是門檻的比較；`table`、`branch` 是決策表
 * 和分支（規則）的元素 ID；`event` 是 guard 的條件事件，`lifecycleId` 是 guard 的 condition 錨點或 invariant 錨點的 Lifecycle；`anchor` 是 invariant 錨點在 `anchors`
 * 的位置，`predicate` 是它連到的 Predicate；`key` 是定義、分支或 Predicate 的名稱。`scenarios` 是有關的 Scenario（照檔案順序）。沒命中的門檻有邊界覆蓋的
 * `example.boundary_uncovered`（同一條 Rule 的 `findings` 裡同一個 `path` 和 `target`）時標 `boundaryFinding`：建議的例子列在那一筆，不另外複製一份（D347）。
 */
export type ExampleTarget = Readonly<{
	kind: ExampleTargetKind
	path: string
	key?: string
	definition?: string
	operator?: string
	table?: string
	branch?: string
	event?: string
	lifecycleId?: string
	anchor?: number
	predicate?: string
	/** 結果的錨點、`effect`、錨在操作上的 invariant：操作和結果（D464）。 */
	operationId?: string
	outcome?: string
	/** 形狀的錨點（`shape-anchors.ts`）：名詞，和欄位的名稱。 */
	nounId?: string
	fields?: readonly string[]
	/** `effect` 在 `expression.effects` 的位置。 */
	effect?: number
	result: ExampleTargetResult
	scenarios: readonly ExampleTargetScenario[]
	/** 通過的公式、Predicate：有列直接寫它的預期值（`direct`），或只是上游經過（`upstream`；文字不寫成它自己的預期值一致）。 */
	passedVia?: 'direct' | 'upstream'
	boundaryFinding?: true
}>

/** 每一種結果的目標數（每一種都列，沒有的是 0）。 */
export type ExampleTargetCounts = Readonly<Record<ExampleTargetResult, number>>

/**
 * 一個 Scenario 的列對一條 Rule 的結果（Feature 頁作者模式「這個情境的結果」，11 §6「Feature 頁」〔推得：D457、D476〕）：每一列算一次，結果是它碰到的這條
 * Rule 的目標裡最強的（和目標的結果同一個排序：不符 > 通過 > 無法判斷 > 求不出值 > 缺預期值）；只有沒檢查、可能碰到的列是 `unchecked`。
 */
export type RuleScenarioRows = Readonly<{ scenarioId: string; counts: Readonly<Partial<Record<ExampleTargetRowResult | 'unchecked', number>>> }>

/**
 * 一條 Rule 的主張目標：`textOnly` 是沒有任何目標（只有文字的義務，D460 第 (10) 點的「只有文字」）。`scenarioRows` 是碰到這條 Rule 的目標的列依 Scenario 的結果
 * （{@link RuleScenarioRows}，照檔案順序；經證實走不到的目標沒有列）。它只給 Workbench 的 Feature 頁，追溯矩陣和 `get_coverage` 不帶（`traceability-view.ts`）。
 */
export type RuleExampleTargets = Readonly<{ targets: readonly ExampleTarget[]; counts: ExampleTargetCounts; textOnly?: true; scenarioRows?: readonly RuleScenarioRows[] }>

/** 摘要：每一種結果的目標數，和沒有任何目標的 Rule 數。 */
export type ExampleTargetSummary = Readonly<{ counts: ExampleTargetCounts; textOnly: number }>

export function emptyTargetCounts(): Record<ExampleTargetResult, number> {
	return { not_hit: 0, unchecked: 0, unreachable: 0, no_expected: 0, not_evaluable: 0, inconclusive: 0, mismatch: 0, passed: 0 }
}

/** 一組 Rule 的 {@link ExampleTargetSummary}。 */
export function summarizeExampleTargets(rules: readonly RuleExampleTargets[]): ExampleTargetSummary {
	const counts = emptyTargetCounts()
	let textOnly = 0
	for (const rule of rules) {
		if (rule.textOnly) textOnly += 1
		for (const result of EXAMPLE_TARGET_RESULTS) counts[result] += rule.counts[result]
	}
	return { counts, textOnly }
}

// ---- 彙整整個 Workspace 的列 ----

/**
 * 列的結果的強弱：不符 > 通過 > 無法判斷 > 求不出值 > 缺預期值（一列通過不會蓋掉另一列的不符；有通過的列時，另一列無法判斷或求不出值不會讓目標變回那樣；
 * 無法判斷的列算過了，只是有關的列不符，比求不出值多知道一點）。
 */
const RANK: Readonly<Record<ExampleTargetRowResult, number>> = { no_expected: 0, not_evaluable: 1, inconclusive: 2, passed: 3, mismatch: 4 }

const stronger = (current: ExampleTargetRowResult | undefined, next: ExampleTargetRowResult): ExampleTargetRowResult => current === undefined || RANK[next] > RANK[current] ? next : current

type RowRef = Readonly<{ scenarioId: string; row: string; order: number }>

/** 和一個目標有關的列：檢查過的列的結果，和沒有檢查、可能碰到它的列（照列的順序）。 */
export type ExampleTargetRows = Readonly<{ checked: readonly Readonly<{ ref: RowRef; result: ExampleTargetRowResult }>[]; unchecked: readonly RowRef[]; passedDirectly: boolean }>

/** 整個 Workspace 的列對目標的結果（{@link indexExampleTargets}）。 */
export type ExampleTargetIndex = Readonly<{
	/** `direct` 是目標自己的 key；`attempts` 是會算進這個目標的「計算沒有做完」的 key（定義、表）。 */
	rowsOf: (direct: string, attempts: readonly string[]) => ExampleTargetRows
	/** 一列在索引裡的位置；沒有這一列時是 undefined。 */
	refOf: (scenarioId: string, row: string) => RowRef | undefined
}>

/** 依 Scenario（檔案順序）和列的順序彙整每一列的目標。 */
export function indexExampleTargets(scenarios: Iterable<readonly [string, Readonly<{ targets: readonly ExampleRowTargets[] }>]>): ExampleTargetIndex {
	const refs = new Map<string, RowRef>()
	const direct = new Map<string, Map<string, ExampleTargetRowResult>>()
	const attempts = new Map<string, Set<string>>()
	const unchecked = new Map<string, Set<string>>()
	/** 有列直接寫預期值而且通過的目標。 */
	const passedDirectly = new Set<string>()
	const put = (key: string, ref: string, result: ExampleTargetRowResult) => {
		let rows = direct.get(key)
		if (!rows) direct.set(key, rows = new Map())
		rows.set(ref, stronger(rows.get(ref), result))
	}
	const add = (into: Map<string, Set<string>>, key: string, ref: string) => {
		let rows = into.get(key)
		if (!rows) into.set(key, rows = new Set())
		rows.add(ref)
	}
	for (const [scenarioId, analysis] of scenarios) {
		for (const row of analysis.targets) {
			const ref = `${scenarioId}\u0000${row.row}`
			if (!refs.has(ref)) refs.set(ref, { scenarioId, row: row.row, order: refs.size })
			for (const hit of row.hits) put(hit, ref, 'no_expected')
			for (const check of row.checks) {
				for (const key of check.direct) {
					put(key, ref, check.result)
					if (check.result === 'passed') passedDirectly.add(key)
				}
				// 不符只給直接目標；上游經過的定義無法判斷（owner 2026-12-19 確認）。
				for (const key of check.upstream) put(key, ref, check.result === 'mismatch' ? 'inconclusive' : check.result)
				for (const key of check.attempted) add(attempts, key, ref)
			}
			for (const key of row.unchecked ?? []) add(unchecked, key, ref)
		}
	}
	const byOrder = (a: RowRef, b: RowRef) => a.order - b.order
	return {
		refOf: (scenarioId, row) => refs.get(`${scenarioId}\u0000${row}`),
		rowsOf: (key, attempted) => {
			const merged = new Map(direct.get(key))
			for (const attempt of attempted) for (const ref of attempts.get(attempt) ?? []) merged.set(ref, stronger(merged.get(ref), 'not_evaluable'))
			const skipped = new Set<string>()
			for (const item of [key, ...attempted]) for (const ref of unchecked.get(item) ?? []) skipped.add(ref)
			return {
				checked: [...merged].map(([ref, result]) => ({ ref: refs.get(ref)!, result })).sort((a, b) => byOrder(a.ref, b.ref)),
				unchecked: [...skipped].map(ref => refs.get(ref)!).sort(byOrder),
				passedDirectly: passedDirectly.has(key),
			}
		},
	}
}

/** 沒有任何列時（測試或沒有例子表的 Workspace）。 */
export const NO_EXAMPLE_TARGETS: ExampleTargetIndex = indexExampleTargets([])

// ---- 一條 Rule 的目標 ----

/** `shape`：形狀的目標不看列算出的結果，看範例有沒有用到它的欄位。 */
type Located = Omit<ExampleTarget, 'result' | 'scenarios'> & Readonly<{ direct: string; attempts: readonly string[]; shape?: ShapeSamples }>

/** 目標的結果（見檔頭）。 */
export function targetResult(rows: ExampleTargetRows, unreachable: boolean): ExampleTargetResult {
	let best: ExampleTargetRowResult | undefined
	for (const row of rows.checked) best = stronger(best, row.result)
	if (best !== undefined) return best
	return unreachable ? 'unreachable' : rows.unchecked.length > 0 ? 'unchecked' : 'not_hit'
}

/** 依 Scenario 彙整有關的列（照檔案和列的順序）：每一種結果的列數，和結果與目標相同的前幾列。 */
export function scenariosOf(rows: ExampleTargetRows, result: ExampleTargetResult): readonly ExampleTargetScenario[] {
	const found = new Map<string, { counts: Partial<Record<ExampleTargetRowResult | 'unchecked', number>>; rows: string[]; order: number }>()
	const add = (ref: RowRef, value: ExampleTargetRowResult | 'unchecked') => {
		let entry = found.get(ref.scenarioId)
		if (!entry) found.set(ref.scenarioId, entry = { counts: {}, rows: [], order: ref.order })
		entry.counts[value] = (entry.counts[value] ?? 0) + 1
		if (value === result && entry.rows.length < TARGET_ROW_SAMPLE) entry.rows.push(ref.row)
	}
	for (const { ref, result: value } of rows.checked) add(ref, value)
	for (const ref of rows.unchecked) add(ref, 'unchecked')
	return [...found].sort((a, b) => a[1].order - b[1].order).map(([scenarioId, entry]) => ({ scenarioId, counts: entry.counts, rows: entry.rows }))
}

export type RuleTargetOptions = Readonly<{
	/** 決策表檢查器證明到不了、不會生效的分支（規則的元素 ID）；沒有分析或分析沒有完成時是空的。 */
	unreachableBranches?: ReadonlySet<string>
	/** invariant 錨點（`<Rule ID>/<位置>`）有沒有進範圍的計算（Predicate 解析得到）。 */
	invariantIndexed?: (key: string) => boolean
	/** 這條 Rule 的形狀錨點和用到它們的範例（`shape-evidence.ts`）；欄位不存在的不在裡面。 */
	shapes?: readonly ShapeSamples[]
}>

/** 一條 Rule 的主張目標和結果（見檔頭）。`data` 是 Rule 的內容。 */
export function ruleExampleTargets(world: ExpressionWorld, ruleId: string, data: JsonObject, rows: ExampleTargetIndex, options: RuleTargetOptions = {}): RuleExampleTargets {
	const located: Located[] = []
	for (const definition of world.definitionsOf(ruleId)) {
		const key = exampleTargetKey.definition(definition.id)
		located.push({ kind: definition.kind, path: definition.element.path, key: definition.element.key, definition: definition.id, direct: key, attempts: [key] })
	}
	for (const site of ruleBoundaries(world, ruleId).sites) {
		if (site.kind !== 'comparison') continue
		const key = world.keyOf(site.definition)
		located.push({ kind: 'threshold', path: site.path, ...(key === undefined ? {} : { key }), definition: site.definition, operator: site.operator, direct: exampleTargetKey.threshold(site.definition, site.path), attempts: [exampleTargetKey.definition(site.definition)] })
	}
	const anchors = anchorsOf(data)
	const table = world.decisionTableOf(ruleId)
	if (table) {
		for (const [index, rule] of (Array.isArray(table.table.rules) ? table.table.rules : []).entries()) {
			if (!isRecord(rule) || typeof rule.id !== 'string') continue
			located.push({ kind: 'decision_branch', path: `/decisionTable/rules/${index}`, ...(typeof rule.key === 'string' ? { key: rule.key } : {}), table: table.id, branch: rule.id, direct: exampleTargetKey.branch(table.id, rule.id), attempts: [exampleTargetKey.table(table.id), exampleTargetKey.branch(table.id, rule.id)] })
		}
		for (const [index, guard] of (Array.isArray(table.table.guards) ? table.table.guards : []).entries()) {
			if (!isRecord(guard) || typeof guard.event !== 'string') continue
			// 同一個事件錨在好幾份 Lifecycle 上時，每份 Lifecycle 各是一個目標（和路徑上的 guard 索引相同，`examples-check.ts`）。
			const lifecycles = new Set(anchors.filter(isLifecycleAnchor).filter(anchor => anchor.kind === 'condition' && anchor.event === guard.event).map(anchor => anchor.lifecycleId))
			for (const lifecycleId of lifecycles) {
				const key = exampleTargetKey.guard(table.id, index, lifecycleId)
				located.push({ kind: 'guard', path: `/decisionTable/guards/${index}`, table: table.id, event: guard.event, lifecycleId, direct: key, attempts: [key] })
			}
		}
	}
	for (const [index, anchor] of anchors.entries()) {
		// 結果的錨點（D464）：錨在操作上、有 `outcome` 的 condition、permission 錨點。
		if (isOperationAnchor(anchor) && (anchor.kind === 'condition' || anchor.kind === 'permission') && anchor.outcome !== undefined) {
			const key = exampleTargetKey.outcomeAnchor(ruleId, index)
			const outcomeKey = world.outcome(anchor.outcome)?.outcome.key
			located.push({ kind: 'outcome', path: `/anchors/${index}`, ...(outcomeKey === undefined ? {} : { key: outcomeKey }), anchor: index, operationId: anchor.operationId, outcome: anchor.outcome, ...(anchor.predicate === undefined ? {} : { predicate: anchor.predicate }), direct: key, attempts: [key] })
			continue
		}
		if (anchor.kind !== 'invariant' || anchor.predicate === undefined) continue
		const anchorKey = `${ruleId}/${index}`
		if (options.invariantIndexed && !options.invariantIndexed(anchorKey)) continue
		const key = exampleTargetKey.invariant(anchorKey)
		const predicateKey = world.keyOf(anchor.predicate)
		const place = isLifecycleAnchor(anchor) ? { lifecycleId: anchor.lifecycleId } : { operationId: anchor.operationId, ...(anchor.outcome === undefined ? {} : { outcome: anchor.outcome }) }
		located.push({ kind: 'invariant_anchor', path: `/anchors/${index}`, ...(predicateKey === undefined ? {} : { key: predicateKey }), ...place, anchor: index, predicate: anchor.predicate, direct: key, attempts: [key] })
	}
	// `effect`（D464）：Rule 的每一筆效果。
	for (const effect of ruleEffects(data.expression)) {
		const key = exampleTargetKey.effect(ruleId, effect.index)
		const found = world.outcome(effect.outcome)
		located.push({ kind: 'effect', path: effect.path, ...(found ? { key: found.outcome.key, operationId: found.operation } : {}), outcome: effect.outcome, effect: effect.index, direct: key, attempts: [key] })
	}
	// 形狀：指到的欄位都有合形狀的範例用到就算通過（範例資料也算，沒有列時不列 Scenario），否則是沒命中。
	for (const shape of options.shapes ?? []) {
		const key = world.keyOf(shape.anchor.nounId)
		located.push({ kind: 'shape', path: `/anchors/${shape.index}`, ...(key === undefined ? {} : { key }), anchor: shape.index, nounId: shape.anchor.nounId, fields: shape.fields.map(field => field.name), direct: '', attempts: [], shape })
	}
	const counts = emptyTargetCounts()
	const perRow = new Map<number, { ref: RowRef; best?: ExampleTargetRowResult }>()
	const targets = located.map(({ direct, attempts, shape, ...target }): ExampleTarget => {
		// 證明走不到的分支沒有列命中得了：沒有做完、沒有檢查的計算不算進它。
		const unreachable = target.kind === 'decision_branch' && options.unreachableBranches?.has(target.branch!) === true
		const related = shape ? shapeRows(shape, rows) : rows.rowsOf(direct, unreachable ? [] : attempts)
		const shown = unreachable ? { ...related, unchecked: [] } : related
		const result = shape ? (shapeUsed(shape) ? 'passed' as const : 'not_hit' as const) : targetResult(shown, unreachable)
		counts[result] += 1
		for (const { ref, result: value } of shown.checked) {
			const entry = perRowEntry(perRow, ref)
			entry.best = stronger(entry.best, value)
		}
		for (const ref of shown.unchecked) perRowEntry(perRow, ref)
		const via = result === 'passed' && (target.kind === 'formula' || target.kind === 'predicate') ? { passedVia: shown.passedDirectly ? 'direct' as const : 'upstream' as const } : {}
		return { ...target, result, scenarios: scenariosOf(shown, result), ...via }
	})
	const scenarioRows = new Map<string, { counts: Partial<Record<ExampleTargetRowResult | 'unchecked', number>>; order: number }>()
	for (const { ref, best } of [...perRow.values()].sort((a, b) => a.ref.order - b.ref.order)) {
		let entry = scenarioRows.get(ref.scenarioId)
		if (!entry) scenarioRows.set(ref.scenarioId, entry = { counts: {}, order: ref.order })
		const value = best ?? 'unchecked'
		entry.counts[value] = (entry.counts[value] ?? 0) + 1
	}
	return {
		targets,
		counts,
		...(targets.length === 0 ? { textOnly: true as const } : {}),
		...(scenarioRows.size > 0 ? { scenarioRows: [...scenarioRows].map(([scenarioId, entry]) => ({ scenarioId, counts: entry.counts })) } : {}),
	}
}

/** 指到的欄位是不是都有範例用到。 */
export function shapeUsed(shape: ShapeSamples): boolean {
	return shape.fields.every(field => field.used)
}

/** 用到形狀的列；還有欄位沒有範例用到時不列。 */
function shapeRows(shape: ShapeSamples, rows: ExampleTargetIndex): ExampleTargetRows {
	const refs = shapeUsed(shape) ? shape.rows.flatMap(row => rows.refOf(row.scenarioId, row.row) ?? []) : []
	return { checked: refs.map(ref => ({ ref, result: 'passed' as const })), unchecked: [], passedDirectly: false }
}

/** 列依 `order` 認（每一列在索引裡只有一個 `order`）。 */
function perRowEntry(perRow: Map<number, { ref: RowRef; best?: ExampleTargetRowResult }>, ref: RowRef): { ref: RowRef; best?: ExampleTargetRowResult } {
	let entry = perRow.get(ref.order)
	if (!entry) perRow.set(ref.order, entry = { ref })
	return entry
}
