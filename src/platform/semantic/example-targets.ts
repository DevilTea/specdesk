import type { JsonObject } from '../../domain/validation'
import { isRecord } from '../../domain/validation'
import { anchorsOf } from './anchors'
import { ruleBoundaries } from './boundary-coverage'
import type { SuggestedExampleRow } from './expression-sampling'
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
 * - `guard`：決策表的 guard（路徑上的條件事件要由決策產生），只算這條 Rule 有那個事件的 condition 錨點的（沒有錨點的 guard 不在路徑上檢查）。
 * - `invariant_anchor`：invariant 錨點連到 Predicate 時（錨點的位置；狀態路徑上那個位置的結果）。
 * 沒有任何目標的 Rule 是 `textOnly`：只有文字的義務，例子檢查不了（沒有建模，或要人工檢查）。
 *
 * **命中**：列實際算到的東西（例子表的一致性檢查，`examples-check.ts`）。公式、Predicate 是列真正求值到它（缺輸入、編譯不過不算，和證據層級的「求值到」相同）；
 * 門檻是求值時實際算到那個比較；決策表分支是 match 時實際決定結果的規則（`bedrock/decision` 的 `deciding`），不看輸出碰巧相同；guard 是列的 `eventPath` 走過那個
 * 條件事件；invariant 錨點是列在它的範圍裡（依位置進來、求不出 Predicate 而被排除的列不算，D355）。
 *
 * **斷言**（對應的預期值）：列有一個檢查，它的計算經過這個目標。預期欄的公式、Predicate 經過它的閉包和算到的比較；預期欄的決策表輸出經過決定結果的分支和表的
 * 公式、Predicate 欄；路徑上的 guard 經過 guard 本身和那一刻決定結果的分支；invariant 錨點的 Predicate 本身就是斷言（預期成立）。
 *
 * **結果**（沿用既有的比對）：檢查一致是通過；`example.mismatch`、`example.invariant_violated` 是不符；其他（求不出值、缺輸入、缺口、規則意見不一、落在不可能的組合、
 * 公式超出範圍、超過上限或預算）是求不出值或分析沒有完成。計算沒有做完、不知道會經過哪個目標時（缺輸入、編譯不過、預算用完），那個檢查算進它可能經過的每個目標
 * （定義的閉包和裡面的門檻、表的每個分支）的「求不出值」。一個目標的結果：任何一列不符就是不符（一列通過不會蓋掉另一列的不符），否則有一列通過就是通過，否則
 * 求不出值，否則命中了但缺預期值；沒有列命中時，經證實走不到（決策表檢查器證明的到不了、不會生效的規則）、還沒檢查（這次計算的求值預算用完，有列沒有檢查）和
 * 沒命中分開。
 */

/** 一個檢查對經過的目標給的結果（沿用既有的比對）。 */
export type ExampleCheckResult = 'passed' | 'mismatch' | 'not_evaluable'

/**
 * 一列的一個檢查（預期欄、路徑上的 guard、invariant 錨點）：`through` 是計算實際經過的目標（{@link exampleTargetKey}），`attempted` 是計算沒有做完時它可能經過的
 * 東西（定義的 key、表的 key，或 guard、invariant 錨點本身）。
 */
export type ExampleTargetCheck = Readonly<{ result: ExampleCheckResult; through: readonly string[]; attempted: readonly string[] }>

/** 一列命中的目標和它的檢查（`examples-check.ts` 收集，只在覆蓋要求時）。 */
export type ExampleRowTargets = Readonly<{ row: string; hits: readonly string[]; checks: readonly ExampleTargetCheck[] }>

/** 目標在內部的 key（只在計算裡用，不對外）。 */
export const exampleTargetKey = Object.freeze({
	definition: (id: string) => `definition\u0000${id}`,
	threshold: (definition: string, path: string) => `threshold\u0000${definition}\u0000${path}`,
	branch: (table: string, branch: string) => `branch\u0000${table}\u0000${branch}`,
	guard: (table: string, position: number) => `guard\u0000${table}\u0000${position}`,
	invariant: (anchor: string) => `invariant\u0000${anchor}`,
	/** 只用在 `attempted`：表的每一個分支。 */
	table: (table: string) => `table\u0000${table}`,
})

/** 一列對一個目標的結果：命中了但缺預期值、求不出值或分析沒有完成、不符、通過。 */
export type ExampleTargetRowResult = 'no_expected' | 'not_evaluable' | 'mismatch' | 'passed'

/** 一個目標的結果：一列以上命中時照列的結果；沒有列命中時是沒命中、還沒檢查或經證實走不到。 */
export type ExampleTargetResult = 'not_hit' | 'unchecked' | 'unreachable' | ExampleTargetRowResult

/** 由弱到強（摘要的順序）。 */
export const EXAMPLE_TARGET_RESULTS: readonly ExampleTargetResult[] = Object.freeze(['not_hit', 'unchecked', 'unreachable', 'no_expected', 'not_evaluable', 'mismatch', 'passed'])

export type ExampleTargetKind = 'formula' | 'predicate' | 'threshold' | 'decision_branch' | 'guard' | 'invariant_anchor'

/** 和目標有關的一列：Scenario、列 ID 和這一列對這個目標的結果。 */
export type ExampleTargetRow = Readonly<{ scenarioId: string; row: string; result: ExampleTargetRowResult }>

/**
 * 一個主張目標（見檔頭）。`path` 是 Rule 檔案裡的 JSON pointer；`definition` 是公式、Predicate 或門檻所在的定義，`operator` 是門檻的比較；`table`、`branch` 是決策表
 * 和分支（規則）的元素 ID；`event` 是 guard 的條件事件，`lifecycleId` 是 guard 的 condition 錨點或 invariant 錨點的 Lifecycle；`anchor` 是 invariant 錨點在 `anchors`
 * 的位置，`predicate` 是它連到的 Predicate；`key` 是定義、分支或 Predicate 的名稱。`rows` 是有關的列（照 Scenario 檔案和列的順序）；沒命中的門檻帶建議的例子列
 * （`suggestions`，和邊界覆蓋同一份，預期值留給作者照規格填，D347）。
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
	result: ExampleTargetResult
	rows: readonly ExampleTargetRow[]
	suggestions?: readonly SuggestedExampleRow[]
	/** 這次的抽樣預算用完，沒有找建議的例子列。 */
	suggestionsSkipped?: true
}>

/** 每一種結果的目標數（七種都列，沒有的是 0）。 */
export type ExampleTargetCounts = Readonly<Record<ExampleTargetResult, number>>

/** 一條 Rule 的主張目標：`textOnly` 是沒有任何目標（只有文字的義務，D460 第 (10) 點的「只有文字」）。 */
export type RuleExampleTargets = Readonly<{ targets: readonly ExampleTarget[]; counts: ExampleTargetCounts; textOnly?: true }>

/** 摘要：每一種結果的目標數，和沒有任何目標的 Rule 數。 */
export type ExampleTargetSummary = Readonly<{ counts: ExampleTargetCounts; textOnly: number }>

export function emptyTargetCounts(): Record<ExampleTargetResult, number> {
	return { not_hit: 0, unchecked: 0, unreachable: 0, no_expected: 0, not_evaluable: 0, mismatch: 0, passed: 0 }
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

/** 列的結果的強弱：不符 > 通過 > 求不出值 > 缺預期值（一列通過不會蓋掉另一列的不符；有通過的列時，另一列求不出值不會讓目標變回求不出值）。 */
const RANK: Readonly<Record<ExampleTargetRowResult, number>> = { no_expected: 0, not_evaluable: 1, passed: 2, mismatch: 3 }

const stronger = (current: ExampleTargetRowResult | undefined, next: ExampleTargetRowResult): ExampleTargetRowResult => current === undefined || RANK[next] > RANK[current] ? next : current

/** 整個 Workspace 的列對目標的結果（{@link indexExampleTargets}）。 */
export type ExampleTargetIndex = Readonly<{
	/** `direct` 是目標自己的 key；`attempts` 是會算進這個目標的「計算沒有做完」的 key（定義、表）。照列的順序。 */
	rowsOf: (direct: string, attempts: readonly string[]) => readonly ExampleTargetRow[]
	/** 這次計算的求值預算用完，有列沒有檢查：沒有列命中的目標是「還沒檢查」，不是「沒命中」。 */
	unchecked: boolean
}>

type RowRef = Readonly<{ scenarioId: string; row: string; order: number }>

/** 依 Scenario（檔案順序）和列的順序彙整每一列的目標；`unchecked` 是有 Scenario 的列因為預算用完沒有檢查。 */
export function indexExampleTargets(scenarios: Iterable<readonly [string, Readonly<{ targets: readonly ExampleRowTargets[] }>]>, unchecked: boolean): ExampleTargetIndex {
	const refs = new Map<string, RowRef>()
	const direct = new Map<string, Map<string, ExampleTargetRowResult>>()
	const attempts = new Map<string, Set<string>>()
	const put = (key: string, ref: string, result: ExampleTargetRowResult) => {
		let rows = direct.get(key)
		if (!rows) direct.set(key, rows = new Map())
		rows.set(ref, stronger(rows.get(ref), result))
	}
	for (const [scenarioId, analysis] of scenarios) {
		for (const row of analysis.targets) {
			const ref = `${scenarioId}\u0000${row.row}`
			if (!refs.has(ref)) refs.set(ref, { scenarioId, row: row.row, order: refs.size })
			for (const hit of row.hits) put(hit, ref, 'no_expected')
			for (const check of row.checks) {
				for (const key of check.through) put(key, ref, check.result)
				for (const key of check.attempted) {
					let rows = attempts.get(key)
					if (!rows) attempts.set(key, rows = new Set())
					rows.add(ref)
				}
			}
		}
	}
	return {
		unchecked,
		rowsOf: (key, attempted) => {
			const merged = new Map(direct.get(key))
			for (const attempt of attempted) for (const ref of attempts.get(attempt) ?? []) merged.set(ref, stronger(merged.get(ref), 'not_evaluable'))
			return [...merged].map(([ref, result]) => ({ ref: refs.get(ref)!, result })).sort((a, b) => a.ref.order - b.ref.order).map(({ ref, result }) => ({ scenarioId: ref.scenarioId, row: ref.row, result }))
		},
	}
}

/** 沒有任何列時（測試或沒有例子表的 Workspace）。 */
export const NO_EXAMPLE_TARGETS: ExampleTargetIndex = indexExampleTargets([], false)

// ---- 一條 Rule 的目標 ----

type Located = Omit<ExampleTarget, 'result' | 'rows'> & Readonly<{ direct: string; attempts: readonly string[] }>

/** 目標的結果（見檔頭）。 */
export function targetResult(rows: readonly ExampleTargetRow[], unreachable: boolean, unchecked: boolean): ExampleTargetResult {
	let best: ExampleTargetRowResult | undefined
	for (const row of rows) best = stronger(best, row.result)
	if (best !== undefined) return best
	return unreachable ? 'unreachable' : unchecked ? 'unchecked' : 'not_hit'
}

export type RuleTargetOptions = Readonly<{
	/** 決策表檢查器證明到不了、不會生效的分支（規則的元素 ID）；沒有分析或分析沒有完成時是空的。 */
	unreachableBranches?: ReadonlySet<string>
	/** invariant 錨點（`<Rule ID>/<位置>`）有沒有進範圍的計算（Predicate 解析得到）。 */
	invariantIndexed?: (key: string) => boolean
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
			located.push({ kind: 'decision_branch', path: `/decisionTable/rules/${index}`, ...(typeof rule.key === 'string' ? { key: rule.key } : {}), table: table.id, branch: rule.id, direct: exampleTargetKey.branch(table.id, rule.id), attempts: [exampleTargetKey.table(table.id)] })
		}
		for (const [index, guard] of (Array.isArray(table.table.guards) ? table.table.guards : []).entries()) {
			if (!isRecord(guard) || typeof guard.event !== 'string') continue
			const condition = anchors.find(anchor => anchor.kind === 'condition' && anchor.event === guard.event)
			if (!condition) continue
			const key = exampleTargetKey.guard(table.id, index)
			located.push({ kind: 'guard', path: `/decisionTable/guards/${index}`, table: table.id, event: guard.event, lifecycleId: condition.lifecycleId, direct: key, attempts: [key] })
		}
	}
	for (const [index, anchor] of anchors.entries()) {
		if (anchor.kind !== 'invariant' || anchor.predicate === undefined) continue
		const anchorKey = `${ruleId}/${index}`
		if (options.invariantIndexed && !options.invariantIndexed(anchorKey)) continue
		const key = exampleTargetKey.invariant(anchorKey)
		const predicateKey = world.keyOf(anchor.predicate)
		located.push({ kind: 'invariant_anchor', path: `/anchors/${index}`, ...(predicateKey === undefined ? {} : { key: predicateKey }), lifecycleId: anchor.lifecycleId, anchor: index, predicate: anchor.predicate, direct: key, attempts: [key] })
	}
	const counts = emptyTargetCounts()
	const targets = located.map(({ direct, attempts, ...target }): ExampleTarget => {
		// 證明走不到的分支沒有列命中得了：沒有做完的計算不算進它。
		const unreachable = target.kind === 'decision_branch' && options.unreachableBranches?.has(target.branch!) === true
		const related = rows.rowsOf(direct, unreachable ? [] : attempts)
		const result = targetResult(related, unreachable, rows.unchecked)
		counts[result] += 1
		return { ...target, result, rows: related }
	})
	return { targets, counts, ...(targets.length === 0 ? { textOnly: true as const } : {}) }
}
