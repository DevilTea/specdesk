import { analyzeDecisionTable, defineDecisionTable, type DecisionTable, type DecisionTableInputType, type DecisionTableRule, type DecisionTableWhen } from 'bedrock/decision'

import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isRecord, type Diagnostic, type JsonObject } from '../../domain/validation'
import { anchorsOf, isOperationAnchor, type OperationAnchor } from './anchors'
import { columnSourceIdentity, validateDecisionTable, localDefinitionTypes, type StoredCell, type StoredColumnSource, type StoredCondition, type StoredDecisionTable, type StoredInput, type StoredWhen, type ValueType } from './decision-table'
import { analysisView, compileForCheck, type DecisionTableAnalysisView, type LifecycleDomainResolver, type ResolvedColumn } from './decision-table-check'
import { bedrockType, compileCell, compiledName, idOf, storedRegion, type StoredRegion } from './decision-table-compile'
import { returnedColumnsOfOthers, returnedOnlyAfter } from './examples-check'
import { alwaysHolds, definedSource } from './definedness'
import type { ExpressionWorld } from './expression-world'
import type { StoredOutcome } from './operation'
import { undecidedIn } from './output-facts'
import { referencesIn, type StatefulSource } from './state-values'
import { notOf, TRUE } from './stored-conditions'
import { decidingOperations, operationColumnOf, outcomeOutputsOf, rowOperations, validateOperationTable } from './operation-table'

/**
 * 一個操作的結果怎麼合成和它的檢查（建模擴充第 4 步第二部分；11 §7.4「操作的結果」、「建模擴充的新檢查」〔共識：D463、D472〕，D489 (2)，設計
 * research/modeling-extension §1.4）：
 *
 * - **合成**：錨在這個操作上的每條 `condition`、`permission` Rule 對一組輸入給出「通過」或某個失敗的結果。有任何一條給了失敗的結果時，操作的結果是其中在
 *   `outcomes` 順序最前面的；全部通過時是唯一的 `success`；好幾個 `success` 由輸出它們的決策表決定。事件不可用時換成 `whenUnavailable`（D463 (3)、D493 (2)）在 `operation-lifecycle.ts`；每個結果被選到的區域（{@link operationOutcomeRegions}）給推出的 guard 用（D463 (4)）。
 * - **每條 Rule 怎麼給**：連到 Predicate 的錨點在那個 Predicate 不成立時給錨點的 `outcome`；只有文字的錨點（沒有 Predicate、表也不決定結果）當成一個自己的
 *   boolean 欄，不成立時給 `outcome`；有結果的輸出（`{ outcome: true }`）的決策表照它的分析，輸出失敗的結果的區域給那個結果，輸出成功的結果就是通過（D489 (2)）。
 * - **合成後的表**沿用交接的假設說明（18 §2.1〔共識：D362〕）：每個 Predicate、每個只有文字的錨點是一個各自獨立取值的 boolean 欄，不推論公式之間的關聯；決策表的欄照
 *   它的來源（同一個來源是同一欄，Predicate 欄和錨點連到的同一個 Predicate 是同一欄）。依結果的順序合成一張 `first` 的表，用 bedrock 既有的分析（不改 bedrock）。
 *
 * **檢查**（診斷在操作上，位置是那個結果 `/outcomes/<i>`；級別照設計 §13.3〔共識：D472〕）：
 *
 * | 診斷 | 種類 | 什麼時候 |
 * | --- | --- | --- |
 * | `operation.outcome_not_given` | 未完成 | 沒有 Rule 給出的失敗結果；\`whenUnavailable\` 引用的和 \`source: "environment"\` 的不算 |
 * | `operation.outcome_shadowed` | 未完成 | 有 Rule 給出，但給出它的每一組輸入都有更前面的失敗結果（合成後的表裡給它的列都不會生效）；\`whenUnavailable\` 引用的和 \`source: "environment"\` 的不算 |
 * | `operation.success_undecided` | 未完成 | 好幾個 `success`，卻沒有一張決策表輸出其中兩個以上（位置是 `/outcomes`） |
 * | `operation.failures_overlap` | 資訊 | 不同的 Rule 對同一組輸入給出不同的失敗結果（照順序決定，不算矛盾；一個操作一筆，位置是 `/outcomes`，訊息列出每個結果排在哪些結果前面） |
 * | `operation.composition_check_incomplete` | 檢查沒有完成 | 決策表或合成後的表超過分析的預算（位置是 `/outcomes`）；這時不檢查被蓋掉的結果和重疊 |
 *
 * 「給出」看結構：實際上沒有刪除、錨點格式正確的 Rule 的錨點 `outcome`，或決策表適用這個操作的列輸出的結果。有結果的輸出的表照存放的列算，表有 validate 的
 * error 也一樣（11 §7.4〔推得〕看的是結構）；只有被蓋掉和重疊要用表的分析，表有 validate 的 error、編譯不出來時不檢查這兩項（那張表的 error 已經擋 merge）。
 * `whenUnavailable` 引用的和 `source: "environment"` 的結果由模型或外部系統給出，「沒有 Rule 給出」和「被蓋掉」都不算它們（D489 (3)、設計 §1.4「實際永遠回不到它」）。
 * 操作已軟刪除時不檢查（和已刪除的 Rule 上的決策表一樣，D252）。讀的範圍是錨在這個操作上的 `condition`、`permission` Rule 和它們的決策表讀到的定義（只看幾個
 * 資源的驗證照同一個範圍讀，`index-contributors.ts`）。
 *
 * 每份索引（`ExpressionWorld`）先建一次「操作 → 錨在上面的 Rule」的對照，每條 Rule 的決策表也只驗證、編譯、分析一次，錨在它上面的每個操作共用
 * （錨在 K 個操作上的權限矩陣不必編譯 K 次）。
 */

export type CompositionFinding = Diagnostic & Readonly<{ level: 'advisory'; kind: DiagnosticKind; target?: string }>

/** `operation.failures_overlap` 的訊息最多列出幾個排在前面的結果（其餘只寫數量）。 */
const MAX_LISTED = 100

/** 合成時一條 Rule 的一個來源給出的一個結果的區域（以合成後的欄的 key 寫的方塊）。 */
type Piece = Readonly<{ rule: string; outcome: string; boxes: readonly StoredWhen[] }>

/** 合成後的一個欄：key 是來源的識別，型別是 bedrock 的型別，`display` 給訊息；`source`、`value`、`label` 給推出的 guard（D463 (4)）。 */
type ComposedColumn = { name: string; type: DecisionTableInputType; display: string; source: ComposedSource; value: ValueType; label: (value: StoredInput) => string }

/**
 * 合成後的一個欄讀什麼：決策表的欄照它的來源（`kind` 是 `columnSourceKind`，Lifecycle 欄有 `member`），連到 Predicate 的錨點是那個 Predicate，只有文字的錨點是
 * `text`（`target` 是 `<Rule ID>:<錨點的位置>`）。
 */
export type ComposedSource = Readonly<{ kind: string; target: string; member?: readonly string[] }>

/** 決策表的一欄讀什麼。 */
function composedSource(info: ResolvedColumn, source: StoredColumnSource): ComposedSource {
	const { member } = source as Readonly<{ member?: readonly string[] }>
	return { kind: info.kind, target: info.target, ...(info.kind === 'lifecycle' && member ? { member } : {}) }
}

/** 錨在一個操作上的 Rule（實際上沒有刪除的）和它在這個操作上的 `condition`、`permission` 錨點。 */
type Contributor = Readonly<{ rule: string; data: JsonObject; anchors: readonly (OperationAnchor & Readonly<{ index: number }>)[] }>

/** 有結果的輸出的表存放的一列：適用的操作（{@link rowOperations}）和輸出的結果。 */
type StoredOutcomeRow = Readonly<{ operations: readonly string[]; outcome: unknown }>

/**
 * 一條 Rule 的決策表和合成有關、和是哪個操作無關的部分（每份索引每條 Rule 算一次）。表沒有結果的輸出時是空的（照錨點合成）。
 * - `rows`：存放的列（看結構，表不合法也照存放的讀）。
 * - `analysis`：表合法、編譯和分析都完成時的分析和換欄要的東西。
 * - `problem`：沒有 `analysis` 的原因：`invalid` 是表有 validate 的 error 或編譯不出來，`tooLarge` 是編譯超過預算，`budget` 是分析超過預算。
 */
type RuleTable = Readonly<{
	rows?: readonly StoredOutcomeRow[]
	analysis?: Readonly<{ table: StoredDecisionTable; view: DecisionTableAnalysisView; resolved: ReadonlyMap<string, ResolvedColumn>; source: ReadonlyMap<string, StoredColumnSource>; opColumn?: string; output: string }>
	problem?: 'invalid' | 'tooLarge' | 'budget'
}>

/** 每份索引的「操作 → 錨在上面的 Rule」。 */
const anchoredRules = new WeakMap<ExpressionWorld, ReadonlyMap<string, readonly Contributor[]>>()
/** 每份索引、每個 Lifecycle 解析器的每條 Rule 的 {@link RuleTable}。 */
const ruleTables = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<RuleTable>>>>()

/** 錨在這個操作上的 `condition`、`permission` Rule（依 `world.rules()` 的順序）。 */
function contributorsOf(world: ExpressionWorld, operationId: string): readonly Contributor[] {
	let byOperation = anchoredRules.get(world)
	if (!byOperation) {
		const built = new Map<string, Contributor[]>()
		for (const rule of world.rules()) {
			if (world.ruleDeleted(rule.id)) continue
			const anchors = new Map<string, (OperationAnchor & { index: number })[]>()
			for (const [index, anchor] of anchorsOf(rule.data).entries()) {
				if (!isOperationAnchor(anchor) || (anchor.kind !== 'condition' && anchor.kind !== 'permission')) continue
				anchors.set(anchor.operationId, [...anchors.get(anchor.operationId) ?? [], { ...anchor, index }])
			}
			for (const [operation, list] of anchors) built.set(operation, [...built.get(operation) ?? [], { rule: rule.id, data: rule.data, anchors: list }])
		}
		anchoredRules.set(world, byOperation = built)
	}
	return byOperation.get(operationId) ?? []
}

/** 一條 Rule 的 {@link RuleTable}（同一份索引、同一個 Lifecycle 解析器共用）。 */
function ruleTableOf(world: ExpressionWorld, lifecycles: LifecycleDomainResolver, contributor: Contributor): Promise<RuleTable> {
	let byResolver = ruleTables.get(world)
	if (!byResolver) ruleTables.set(world, byResolver = new WeakMap())
	let byRule = byResolver.get(lifecycles)
	if (!byRule) byResolver.set(lifecycles, byRule = new Map())
	let found = byRule.get(contributor.rule)
	if (!found) byRule.set(contributor.rule, found = analyzeRuleTable(world, lifecycles, contributor.rule, contributor.data))
	return found
}

async function analyzeRuleTable(world: ExpressionWorld, lifecycles: LifecycleDomainResolver, rule: string, data: JsonObject): Promise<RuleTable> {
	const table = data.decisionTable
	const output = outcomeOutputsOf(table)[0]
	if (output === undefined) return {}
	const rows = storedOutcomeRows(table, data.anchors, output)
	if (validateDecisionTable(table, '/decisionTable', localDefinitionTypes(data.expression)).length > 0 || validateOperationTable(data).length > 0) return { rows, problem: 'invalid' }
	const stored = table as unknown as StoredDecisionTable
	const check = await compileForCheck(stored, { world, lifecycles, rule }, '/decisionTable')
	if (!check.compiled) return { rows, problem: check.findings.some(finding => finding.code === 'decision_table.check_incomplete') ? 'tooLarge' : 'invalid' }
	const analyzed = analyzeDecisionTable(check.compiled.handle)
	if (!analyzed.success || analyzed.status !== 'complete') return { rows, problem: 'budget' }
	return {
		rows,
		analysis: {
			table: stored,
			view: analysisView(analyzed, stored),
			resolved: new Map(check.compiled.columns.map(item => [item.id, item])),
			source: new Map(stored.inputs.map(item => [item.id, item.source])),
			...(operationColumnOf(stored) === undefined ? {} : { opColumn: operationColumnOf(stored)! }),
			output,
		},
	}
}

/** 有結果的輸出的表存放的列（格式不對的列略過；看結構，不看表合不合法）。 */
function storedOutcomeRows(table: unknown, anchors: unknown, output: string): readonly StoredOutcomeRow[] {
	if (!isRecord(table) || !Array.isArray(table.rules)) return []
	const deciding = decidingOperations(anchors)
	const column = operationColumnOf(table)
	return table.rules.flatMap(row => isRecord(row) && isRecord(row.then) && Object.hasOwn(row.then, output) ? [{ operations: rowOperations(row.when, column, deciding), outcome: row.then[output] }] : [])
}

const findingsCache = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<readonly CompositionFinding[]>>>>()

/** 一個操作的合成的診斷（依世界、Lifecycle 解析器快取：`outcome-selection.ts` 也要看，而合成後的表可能算到上限）。 */
export function operationCompositionFindings(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver): Promise<readonly CompositionFinding[]> {
	let byResolver = findingsCache.get(world)
	if (!byResolver) findingsCache.set(world, byResolver = new WeakMap())
	let byOperation = byResolver.get(lifecycles)
	if (!byOperation) byResolver.set(lifecycles, byOperation = new Map())
	let found = byOperation.get(operationId)
	if (!found) byOperation.set(operationId, found = computeCompositionFindings(world, operationId, lifecycles))
	return found
}

async function computeCompositionFindings(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver): Promise<readonly CompositionFinding[]> {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted) return []
	const outcomes = operation.outcomes
	if (outcomes.length === 0) return []
	const position = new Map(outcomes.map(outcome => [outcome.id, positionOf(operation.data, outcome.id)]))
	const order = new Map(outcomes.map((outcome, index) => [outcome.id, index]))
	const keyOf = (id: string) => outcomes.find(outcome => outcome.id === id)?.key ?? id
	const findings: CompositionFinding[] = []
	const add = (finding: Readonly<{ kind: DiagnosticKind; code: string; path: string; message: string; target?: string }>) => findings.push({ level: 'advisory', ...finding })

	// ---- 錨在這個操作上的 condition、permission Rule 和它們的表 ----
	const contributors = contributorsOf(world, operationId)
	const tables: RuleTable[] = []
	for (const contributor of contributors) tables.push(await ruleTableOf(world, lifecycles, contributor))

	// ---- 結構上給出的結果 ----
	const given = new Map<string, Set<string>>()
	const give = (outcome: string, rule: string) => given.set(outcome, new Set([...(given.get(outcome) ?? []), rule]))
	const decidingSuccesses = new Set<string>()
	for (const [index, contributor] of contributors.entries()) {
		const rows = tables[index]!.rows
		if (rows) {
			// 有結果的輸出的表：適用這個操作的列輸出的結果（錨在好幾個操作上時只看那一列的操作是這個操作的）。
			const own = rows.filter(row => row.operations.includes(operationId))
			for (const { outcome } of own) if (typeof outcome === 'string' && order.has(outcome)) give(outcome, contributor.rule)
			const successes = new Set(own.flatMap(({ outcome }) => outcomes.some(item => item.id === outcome && item.kind === 'success') ? [outcome as string] : []))
			if (successes.size >= 2) decidingSuccesses.add(contributor.rule)
			continue
		}
		for (const anchor of contributor.anchors) if (anchor.outcome !== undefined && order.has(anchor.outcome)) give(anchor.outcome, contributor.rule)
	}
	/** 由模型或外部系統給出的結果（`whenUnavailable`、`whenExists` 引用的（D557 (4)）、`source: "environment"` 的）：「沒有 Rule 給出」和「被蓋掉」都不算（D489 (3)、設計 §1.4）。 */
	const fromModel = new Set(outcomes.flatMap(outcome => [...(outcome.events ?? []).flatMap(event => event.whenUnavailable === undefined ? [] : [event.whenUnavailable]), ...(outcome.whenExists === undefined ? [] : [outcome.whenExists])]))
	const givenElsewhere = (id: string) => fromModel.has(id) || outcomes.find(outcome => outcome.id === id)?.source === 'environment'
	for (const outcome of outcomes) {
		if (outcome.kind !== 'failure' || givenElsewhere(outcome.id) || given.has(outcome.id)) continue
		add({ kind: 'unfinished', code: 'operation.outcome_not_given', path: `/outcomes/${position.get(outcome.id)}`, message: `No condition or permission Rule anchored on this operation gives the failure outcome ${outcome.key}, so the code ${outcome.code} is never returned; anchor a Rule with it, mark it source: "environment" when an outside system decides it, or remove it (11 §7.4, D463, D276).`, target: outcome.id })
	}
	const successes = outcomes.filter(outcome => outcome.kind === 'success')
	if (successes.length >= 2 && decidingSuccesses.size === 0)
		add({ kind: 'unfinished', code: 'operation.success_undecided', path: '/outcomes', message: `This operation has ${successes.length} success outcomes (${successes.map(outcome => outcome.key).join(', ')}), and no decision table decides which one: give a condition or permission Rule a decision table with an output of operation outcomes ({ outcome: true }) that outputs them (11 §7.3, §7.4, D463, D489).` })

	// ---- 合成後的表 ----
	const { columns, pieces, infeasible, unchecked, incomplete } = composedPieces(world, operationId, contributors, tables)
	if (incomplete !== undefined) {
		add({ kind: 'checkIncomplete', code: 'operation.composition_check_incomplete', path: '/outcomes', message: `The outcomes of this operation were not composed: ${incomplete}, so failure outcomes covered by earlier ones and Rules giving different failures were not checked (11 §7.4, D463).` })
		return findings
	}
	if (unchecked) return findings
	const failures = pieces.filter(piece => outcomes.find(item => item.id === piece.outcome)?.kind === 'failure').sort((left, right) => order.get(left.outcome)! - order.get(right.outcome)!)
	if (failures.length === 0) return findings
	const { rules, base, analyze } = composedTable(outcomes, columns, pieces, infeasible)
	const composed = analyze({ ...base, hitPolicy: 'first', rules: rules.map(item => item.rule) })
	// 只有失敗的列、unique：兩條 Rule 對同一組輸入給出不同的失敗結果就是 unique 下的矛盾。
	const failureRules = rules.filter(item => failures.includes(item.piece))
	const overlaps = composed ? analyze({ ...base, hitPolicy: 'unique', rules: failureRules.map(item => item.rule) }) : undefined
	if (!composed || !overlaps) {
		add({ kind: 'checkIncomplete', code: 'operation.composition_check_incomplete', path: '/outcomes', message: 'The composed table of this operation\'s outcomes is too large for the box algebra budget, so failure outcomes covered by earlier ones and Rules giving different failures were not checked (11 §7.4, D463).' })
		return findings
	}
	return [...findings, ...composedFindings(composed, overlaps, failureRules, outcomes, order, position, given, givenElsewhere, keyOf)]
}

/** 一欄的來源求不求得出值：`maybe` 是證不出一定求得出，`always` 是證得出怎麼給值都求不出；一定求得出時沒有。 */
export type Unanswered = 'maybe' | 'always'
export async function unansweredSource(world: ExpressionWorld, { kind, target }: StatefulSource, lifecycles: LifecycleDomainResolver): Promise<Unanswered | undefined> {
	const source = { [kind]: target }
	const defined = definedSource(world, source)
	if (defined !== TRUE && alwaysHolds(world, notOf(defined))) return 'always'
	return defined !== TRUE || await undecidedIn(world, referencesIn(kind === 'predicate' ? source : { op: 'isPresent', args: [source] }), lifecycles) !== undefined ? 'maybe' : undefined
}

/** 讀定義、決策表的輸出或名詞的欄（不是狀態、操作或只有文字的錨點）。 */
export const isStatefulKind = (kind: string) => kind !== 'text' && kind !== 'lifecycle' && kind !== 'operation'

/** 可能沒有答案的表合成時多的一欄（D565）：`0` 是有答案，照它的列；其他的值是沒有答案時操作可能的結果，一個值一個。`others` 是那些值。 */
type AnswerColumn = Readonly<{ name: string; others: readonly string[] }>
/** `unansweredBy`：第幾條 Rule 的表沒有規則處理的輸入（缺口），以合成後的欄寫；讀到的欄合成時沒有用到的話，呼叫時才加進 `columns`。 */
type ComposedPieces = Readonly<{ columns: ReadonlyMap<string, ComposedColumn>; pieces: readonly Piece[]; infeasible: readonly StoredWhen[]; unchecked: boolean; incomplete?: string; answers: ReadonlyMap<number, AnswerColumn>; unansweredBy: (index: number) => readonly StoredWhen[] }>

/**
 * 合成後的表的欄、每條 Rule 給出的結果的區域和不可能的組合（`operationCompositionFindings` 和 {@link operationOutcomeRegions} 共用）。
 *
 * `unsure` 是有一欄可能求不出值的表（第幾條 Rule）：求不出時整張表沒有答案，不看它的其他欄（D565 (2)），所以要在合成之前分開，合成之後另一條 Rule 讀同一欄時就分不出是哪一條要求的。
 * 這種表多一欄（{@link AnswerColumn}）：它的列都要求有答案；沒有答案時可能是它給得出的每一個結果，有缺口或矛盾、又沒有給成功的結果時也可能通過。
 */
function composedPieces(world: ExpressionWorld, operationId: string, contributors: readonly Contributor[], tables: readonly RuleTable[], unsure: ReadonlySet<number> = new Set()): ComposedPieces {
	const outcomes = world.operation(operationId)?.outcomes ?? []
	const order = new Map(outcomes.map((outcome, index) => [outcome.id, index]))
	const successes = outcomes.filter(outcome => outcome.kind === 'success')
	const columns = new Map<string, ComposedColumn>()
	const column = (key: string, type: ValueType, display: string, source: ComposedSource, label: (value: StoredInput) => string = String) => {
		const found = columns.get(key)
		if (found) return found.name
		const made = { name: `c${columns.size}`, type: bedrockType(type), display, source, value: type, label }
		columns.set(key, made)
		return made.name
	}
	const pieces: Piece[] = []
	const infeasible: StoredWhen[] = []
	const unanswered = new Map<number, () => readonly StoredWhen[]>()
	/** 表有 validate 的 error 或編譯不出來（繞過服務寫的檔案，或 B 級的 error）：讀不出它給的結果的區域，不檢查被蓋掉和重疊。 */
	let unchecked = false
	let incomplete: string | undefined
	const answers = new Map<number, AnswerColumn>()
	for (const [index, contributor] of contributors.entries()) {
		const table = tables[index]!
		if (!table.rows) {
			for (const anchor of contributor.anchors) {
				if (anchor.outcome === undefined || !order.has(anchor.outcome)) continue
				// Predicate 是通過的條件（D489）：不成立時給 `outcome`；只有文字的錨點是自己的 boolean 欄（18 §2.1：各自獨立取值）。
				const name = anchor.predicate !== undefined
					? column(`predicate:${anchor.predicate}`, { type: 'boolean' }, world.definition(anchor.predicate)?.element.key ?? anchor.predicate, { kind: 'predicate', target: anchor.predicate })
					: column(`text:${contributor.rule}:${anchor.index}`, { type: 'boolean' }, `the text of the Rule ${contributor.rule}`, { kind: 'text', target: `${contributor.rule}:${anchor.index}` })
				pieces.push({ rule: contributor.rule, outcome: anchor.outcome, boxes: [{ [name]: false }] })
			}
			continue
		}
		if (!table.analysis) {
			if (table.problem === 'tooLarge') incomplete ??= `the decision table of the Rule ${contributor.rule} is too large to check`
			else if (table.problem === 'budget') incomplete ??= `the decision table of the Rule ${contributor.rule} is too large for the box algebra budget`
			else unchecked = true
			continue
		}
		const { table: stored, view, resolved, source, opColumn, output } = table.analysis
		/** 表的方塊換成合成後的欄：只留適用這個操作的（操作欄拿掉）。 */
		const mapBox = (box: StoredWhen): StoredWhen | undefined => {
			const out: Record<string, StoredCell> = {}
			for (const [id, cell] of Object.entries(box)) {
				if (id === opColumn) {
					if (!(Array.isArray(cell) ? cell : [cell]).includes(operationId)) return undefined
					continue
				}
				const info = resolved.get(id) as ResolvedColumn
				out[column(columnSourceIdentity(source.get(id)!), info.type, info.display, composedSource(info, source.get(id)!), info.label)] = cell as StoredCell
			}
			return out
		}
		let answered: Readonly<Record<string, StoredCell>> = {}
		if (unsure.has(index)) {
			const applies = (box: StoredWhen) => opColumn === undefined || !Object.hasOwn(box, opColumn) || [box[opColumn]!].flat().includes(operationId)
			// 看分析出的區域，不看列：被前面的列完全蓋掉的列給不出結果。
			const given = outcomes.map(outcome => outcome.id).filter(id => (view.outputs?.[output] ?? []).some(group => group.values.includes(id) && group.region.some(applies)))
			const open = [...view.gaps ?? [], ...(view.contradictions ?? []).flatMap(group => group.region)].some(applies)
			const passes = given.some(id => successes.some(outcome => outcome.id === id))
			const others = [...given.map(id => id as string | undefined), ...(open && !passes ? [undefined] : [])]
			const type = { type: 'integer', min: '0', max: String(others.length) } as const
			const name = column(`answer:${contributor.rule}`, type, `the answer of the decision table ${world.decisionTableOf(contributor.rule)?.key ?? contributor.rule}`, { kind: 'answer', target: contributor.rule })
			answers.set(index, { name, others: others.map((_, at) => String(at + 1)) })
			answered = { [name]: '0' }
			for (const [at, id] of others.entries()) {
				if (id === undefined || (successes.length < 2 && successes[0]?.id === id)) continue
				pieces.push({ rule: contributor.rule, outcome: id, boxes: [{ [name]: String(at + 1) }] })
			}
		}
		unanswered.set(index, () => [...view.gaps ?? []].map(mapBox).filter((box): box is StoredWhen => box !== undefined).map(box => ({ ...box, ...answered })))
		for (const group of view.outputs?.[output] ?? []) {
			const boxes = group.region.map(mapBox).filter((box): box is StoredWhen => box !== undefined).map(box => ({ ...box, ...answered }))
			if (boxes.length === 0) continue
			for (const value of group.values) {
				const outcome = outcomes.find(item => item.id === value)
				if (!outcome) continue
				// 輸出成功的結果就是通過（D489 (2)）；只有好幾個 `success` 時才由表決定是哪一個。
				if (outcome.kind === 'success' && successes.length < 2) continue
				pieces.push({ rule: contributor.rule, outcome: outcome.id, boxes })
			}
		}
		for (const item of stored.infeasible ?? []) {
			const box = mapBox(item.when)
			if (box) infeasible.push({ ...box, ...answered })
		}
	}
	return { columns, pieces, infeasible, unchecked, answers, ...(incomplete === undefined ? {} : { incomplete }), unansweredBy: index => unanswered.get(index)?.() ?? [] }
}

/** 合成後的 `first` 表的列（失敗的結果在前、依 `outcomes` 的順序；唯一的 `success` 是最後的預設列）、欄和分析。 */
function composedTable(outcomes: readonly StoredOutcome[], columns: ReadonlyMap<string, ComposedColumn>, pieces: readonly Piece[], infeasible: readonly StoredWhen[]) {
	const order = new Map(outcomes.map((outcome, index) => [outcome.id, index]))
	const successes = outcomes.filter(outcome => outcome.kind === 'success')
	const failures = pieces.filter(piece => outcomes.find(item => item.id === piece.outcome)?.kind === 'failure').sort((left, right) => order.get(left.outcome)! - order.get(right.outcome)!)
	const deciding = pieces.filter(piece => !failures.includes(piece)).sort((left, right) => order.get(left.outcome)! - order.get(right.outcome)!)
	const rules: { piece: Piece; rule: DecisionTableRule }[] = []
	const compileBox = (box: StoredWhen): DecisionTableWhen => Object.fromEntries(Object.entries(box).map(([name, cell]) => [name, compileCell(cell as StoredCell)]))
	for (const piece of [...failures, ...deciding]) for (const box of piece.boxes) rules.push({ piece, rule: { id: `r${rules.length}`, when: compileBox(box), then: { o: compiledName(piece.outcome) } } })
	if (successes.length === 1) rules.push({ piece: { rule: '', outcome: successes[0]!.id, boxes: [{}] }, rule: { id: `r${rules.length}`, then: { o: compiledName(successes[0]!.id) } } })
	const inputs: Record<string, DecisionTableInputType> = Object.fromEntries([...columns.values()].map(item => [item.name, item.type]))
	if (Object.keys(inputs).length === 0) inputs.c = { type: 'boolean' }
	const base: Omit<DecisionTable, 'rules' | 'hitPolicy'> = {
		inputs,
		outputs: { o: { type: 'enum', values: outcomes.map(outcome => compiledName(outcome.id)) } },
		...(infeasible.length > 0 ? { infeasible: infeasible.map((box, index) => ({ id: `i${index}`, when: compileBox(box) })) } : {}),
	}
	const analyze = (table: DecisionTable) => {
		const defined = defineDecisionTable(table)
		if (!defined.valid) return undefined
		const result = analyzeDecisionTable(defined.data)
		return result.success && result.status === 'complete' ? result : undefined
	}
	return { rules, base, analyze }
}

type ComposedAnalysis = NonNullable<ReturnType<ReturnType<typeof composedTable>['analyze']>>

/** 被蓋掉和重疊的檢查（見檔頭）。 */
function composedFindings(composed: ComposedAnalysis, overlaps: ComposedAnalysis, failureRules: readonly Readonly<{ piece: Piece; rule: DecisionTableRule }>[], outcomes: readonly StoredOutcome[], order: ReadonlyMap<string, number>, position: ReadonlyMap<string, number>, given: ReadonlyMap<string, ReadonlySet<string>>, givenElsewhere: (id: string) => boolean, keyOf: (id: string) => string): readonly CompositionFinding[] {
	const findings: CompositionFinding[] = []
	const add = (finding: Readonly<{ kind: DiagnosticKind; code: string; path: string; message: string; target?: string }>) => findings.push({ level: 'advisory', ...finding })
	// 被前面的結果完全蓋掉：給它的列有可能的輸入，但都不會生效（first 下前面的列先決定）。
	const regions = new Map(composed.rules.map(rule => [rule.id, rule]))
	const byOutcome = new Map<string, { matches: boolean; decides: boolean }>()
	for (const item of failureRules) {
		const region = regions.get(item.rule.id)
		const entry = byOutcome.get(item.piece.outcome) ?? { matches: false, decides: false }
		entry.matches ||= (region?.matches.length ?? 0) > 0
		entry.decides ||= (region?.decides.length ?? 0) > 0
		byOutcome.set(item.piece.outcome, entry)
	}
	for (const [outcome, entry] of byOutcome) {
		if (!entry.matches || entry.decides || givenElsewhere(outcome)) continue
		add({ kind: 'unfinished', code: 'operation.outcome_shadowed', path: `/outcomes/${position.get(outcome)}`, message: `The failure outcome ${keyOf(outcome)} is given by ${[...given.get(outcome) ?? []].join(', ')}, but every input that gives it gives a failure outcome listed before it, so ${keyOf(outcome)} is never returned; the earliest failure in outcomes wins (11 §7.4, D463). Each predicate and text-only anchor counts as an independent condition (18 §2.1).`, target: outcome })
	}

	// 兩條 Rule 給出不同的失敗結果：每個操作一筆，照順序列出每個結果排在哪些結果前面。
	const pieceOf = new Map(failureRules.map(item => [item.rule.id, item.piece]))
	const later = new Map<string, Set<string>>()
	for (const group of overlaps.contradictions) {
		const involved = group.rules.flatMap(id => pieceOf.get(id) ?? [])
		for (const left of involved) {
			for (const right of involved) {
				if (left.rule === right.rule || order.get(left.outcome)! >= order.get(right.outcome)!) continue
				later.set(left.outcome, (later.get(left.outcome) ?? new Set()).add(right.outcome))
			}
		}
	}
	if (later.size > 0) {
		const inOrder = (ids: Iterable<string>) => [...ids].sort((left, right) => order.get(left)! - order.get(right)!)
		const chains = inOrder(later.keys()).map(first => `${keyOf(first)} before ${inOrder(later.get(first)!).map(keyOf).join(', ')}`)
		const more = chains.length > MAX_LISTED ? `; and ${chains.length - MAX_LISTED} more` : ''
		add({ kind: 'information', code: 'operation.failures_overlap', path: '/outcomes', message: `Different Rules can give different failure outcomes for the same inputs, and the operation returns the one listed first in outcomes: ${chains.slice(0, MAX_LISTED).join('; ')}${more}. This is not a contradiction; check that this is the order the caller should see (11 §7.4, D463).` })
	}
	return findings
}

/** 結果在 `outcomes` 裡的位置（格式不對的筆也算位置）。 */
function positionOf(data: JsonObject, id: string): number {
	const list = Array.isArray(data.outcomes) ? data.outcomes : []
	const found = list.findIndex(item => isRecord(item) && item.id === id)
	return found < 0 ? 0 : found
}

type OutcomeColumn = Readonly<{ display: string; source: ComposedSource; type: ValueType; label: (value: StoredInput) => string }>

/**
 * 合成後選到一個結果的區域（推出的 guard 用，D463 (4)）：欄的名稱 → 它讀什麼；區域以欄的名稱寫。
 * `tables` 是決定結果的表裡，有一欄可能求不出值的（D565）：`columns` 是可能求不出的欄（沒有規則看的也算），求不出時整張表沒有答案。區域裡名稱是 `answer` 的欄說那張表有沒有答案：`0` 是有，
 * `others` 的每一個值是沒有答案時的一種可能；區域裡沒有這一欄時，那張表有沒有答案都一樣。
 * `possible` 是觸發事件的失敗結果在表有缺口時的區域：那張表給得出這個結果，前面又沒有別的失敗結果時，操作的結果可能是它，也可能不是（D568）。
 * 成功的結果沒有：缺口本來就在它的區域裡。矛盾的輸入也沒有：互相矛盾的每一列都算給出它的結果，照原本的規則由排在前面的失敗決定。
 */
export type OutcomeRegions = Readonly<{ status: 'complete'; columns: ReadonlyMap<string, OutcomeColumn>; regions: ReadonlyMap<string, StoredRegion>; possible: ReadonlyMap<string, readonly Readonly<{ table: string; region: StoredRegion }>[]>; tables: readonly Readonly<{ table: string; answer: string; others: readonly string[]; columns: readonly OutcomeColumn[] }>[] }> | Readonly<{ status: 'incomplete'; reason: string }>

const outcomeRegionCache = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<OutcomeRegions>>>>()

/**
 * 一個操作的每個結果被合成選到的區域（D463 (4)「由操作的 condition、permission Rule 推出的 guard」，D493 (4)）：合成後的 `first` 表在每個結果上的區域；
 * `source: "environment"` 的結果由外部系統決定，區域是整個值域。`whenUnavailable` 引用的結果另外由呼叫端併上換成它的結果的區域（D493 之後的推得）。表有
 * validate 的 error、編譯不出來或超過預算時沒有區域（`incomplete`）。每份索引、每個 Lifecycle 解析器、每個操作算一次。
 */
export function operationOutcomeRegions(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver): Promise<OutcomeRegions> {
	let byResolver = outcomeRegionCache.get(world)
	if (!byResolver) outcomeRegionCache.set(world, byResolver = new WeakMap())
	let byOperation = byResolver.get(lifecycles)
	if (!byOperation) byResolver.set(lifecycles, byOperation = new Map())
	let found = byOperation.get(operationId)
	if (!found) byOperation.set(operationId, found = computeOutcomeRegions(world, operationId, lifecycles))
	return found
}

async function computeOutcomeRegions(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver): Promise<OutcomeRegions> {
	const operation = world.operation(operationId)
	if (!operation) return { status: 'incomplete', reason: `the operation ${operationId} does not resolve` }
	const outcomes = operation.outcomes
	const contributors = contributorsOf(world, operationId)
	const tables: RuleTable[] = []
	for (const contributor of contributors) tables.push(await ruleTableOf(world, lifecycles, contributor))
	/** 每張表可能求不出值的欄；讀到這個操作回傳的名詞、只有別的操作的列看的欄不算。 */
	const unsure = new Map<number, readonly OutcomeColumn[]>()
	for (const [index, contributor] of contributors.entries()) {
		const { analysis } = tables[index]!
		if (!analysis) continue
		const decisionTable = world.decisionTableOf(contributor.rule)
		const dropped = decisionTable ? returnedColumnsOfOthers(world, decisionTable, operationId, returnedOnlyAfter(world, operationId)) : new Set<string>()
		const failing: OutcomeColumn[] = []
		for (const [id, info] of analysis.resolved) {
			if (id === analysis.opColumn || dropped.has(id) || !isStatefulKind(info.kind)) continue
			const source = composedSource(info, analysis.source.get(id)!)
			if (await unansweredSource(world, source as StatefulSource, lifecycles) !== undefined) failing.push({ display: info.display, source, type: info.type, label: info.label })
		}
		if (failing.length > 0) unsure.set(index, failing)
	}
	const { columns, pieces, infeasible, unchecked, incomplete, answers, unansweredBy } = composedPieces(world, operationId, contributors, tables, new Set(unsure.keys()))
	const key = typeof operation.data.key === 'string' ? operation.data.key : operationId
	if (incomplete !== undefined) return { status: 'incomplete', reason: `the outcomes of the operation ${key} cannot be composed (${incomplete})` }
	if (unchecked) return { status: 'incomplete', reason: `a decision table anchored on the operation ${key} is not valid or does not compile (validate reports why)` }
	const { rules, base, analyze } = composedTable(outcomes, columns, pieces, infeasible)
	const regions = new Map<string, StoredRegion>()
	const successes = outcomes.filter(outcome => outcome.kind === 'success')
	/** 好幾個 `success` 時沒有表決定的輸入（缺口）：可能是任何一個 `success`（`operation.success_undecided`），每個都併上（推出的 guard 只能放寬）。 */
	let undecided: StoredRegion = successes.length >= 2 ? [{}] : []
	if (rules.length > 0) {
		const composed = analyze({ ...base, hitPolicy: 'first', rules: rules.map(item => item.rule) })
		if (!composed) return { status: 'incomplete', reason: `the composed table of the operation ${key} is too large for the box algebra budget` }
		for (const group of composed.outputs.o ?? []) {
			const literal = group.values[0] as Readonly<{ value?: unknown }> | undefined
			if (group.values.length !== 1 || typeof literal?.value !== 'string') continue
			const outcome = idOf(literal.value)
			regions.set(outcome, [...regions.get(outcome) ?? [], ...storedRegion(group.region)])
		}
		if (successes.length >= 2) undecided = storedRegion(composed.gaps)
	}
	for (const outcome of successes) if (undecided.length > 0) regions.set(outcome.id, [...regions.get(outcome.id) ?? [], ...undecided])
	for (const outcome of outcomes) if (outcome.source === 'environment') regions.set(outcome.id, [{}])
	const tableOf = (index: number) => world.decisionTableOf(contributors[index]!.rule)?.key ?? contributors[index]!.rule
	const possible = new Map<string, { table: string; region: StoredRegion }[]>()
	for (const outcome of outcomes) {
		if (outcome.kind !== 'failure' || outcome.source === 'environment' || (outcome.events ?? []).length === 0) continue
		for (const [index, { rule }] of contributors.entries()) {
			if (!pieces.some(piece => piece.rule === rule && piece.outcome === outcome.id)) continue
			const boxes = unansweredBy(index)
			if (boxes.length === 0) continue
			// 排在這個結果自己的列後面、比它後面的結果前面：剩下的就是只有表沒有答案時才可能是它的輸入。
			const silent: Piece = { rule, outcome: outcome.id, boxes }
			const widened = composedTable(outcomes, columns, [...pieces, silent], infeasible)
			const composed = widened.analyze({ ...widened.base, hitPolicy: 'first', rules: widened.rules.map(item => item.rule) })
			const own = new Set(widened.rules.flatMap(item => item.piece === silent ? [item.rule.id] : []))
			// 超過預算時不排除前面的結果，只會放寬。
			const region = composed ? composed.rules.flatMap(item => own.has(item.id) ? storedRegion(item.decides) : []) : boxes
			if (region.length > 0) possible.set(outcome.id, [...possible.get(outcome.id) ?? [], { table: tableOf(index), region }])
		}
	}
	return {
		status: 'complete',
		columns: new Map([...columns.values()].filter(item => item.source.kind !== 'answer').map(item => [item.name, { display: item.display, source: item.source, type: item.value, label: item.label }])),
		regions,
		possible,
		tables: [...answers].map(([index, { name, others }]) => ({ table: tableOf(index), answer: name, others, columns: unsure.get(index)! })),
	}
}

/** 「這張表的答案」那一欄（{@link AnswerColumn}）的條件包不包含一個值。 */
export function answerHas(cell: StoredCell, value: string): boolean {
	const number = Number(value)
	return [cell as StoredCondition | readonly StoredCondition[]].flat().some(condition => typeof condition === 'string' ? Number(condition) === number : isRecord(condition)
		&& Object.entries(condition).every(([op, limit]) => op === 'gt' ? number > Number(limit) : op === 'gte' ? number >= Number(limit) : op === 'lt' ? number < Number(limit) : op === 'lte' && number <= Number(limit)))
}

/**
 * 錨在一個操作上的一個來源（一個錨點或一張決定結果的表）對一組輸入給什麼（結論衝突的比對用，D495 (1)）。和例子列的合成同一套規則（`examples-check.ts` 的 `composeOutcome`）：
 * 來源沒有答案時不算通過；它可能給的失敗結果（`possible`，`any` 是不知道）排在已知的失敗前面時，操作的結果求不出。
 * - `anchor`：連到 Predicate 的錨點在 Predicate 不成立時給 `outcome`；沒有 `predicate` 的只有文字。`outcome` 不是這個操作的結果（`anchor.outcome_missing`）時沒有 `outcome`。
 * - `table`：`rows` 是表決定每個結果的方塊，`gaps` 是沒有規則處理的，`contradictions` 是規則互相矛盾的，`infeasible` 是宣告不可能的；都以欄 ID 寫，只留適用這個操作的
 *   （操作欄拿掉；讀到這個操作回傳的名詞、只有別的操作的列看的欄也拿掉，操作前沒有它的值，也不影響這個操作的結果）。缺口照宣告的狀態算，走不到的組合由讀的一方排除。`problem` 是表不合法或分析沒有完成，每一組輸入都沒有答案；這時表有宣告不可能的組合、但讀不出來的話是 `unlisted`。
 */
export type OutcomeSource = Readonly<{ rule: string; possible: ReadonlySet<string> | 'any' }> & (
	| Readonly<{ kind: 'anchor'; outcome?: string; predicate?: string }>
	| Readonly<{ kind: 'table'; table: string; columns: ReadonlyMap<string, Readonly<{ source: ComposedSource; type: ValueType }>>; rows: readonly Readonly<{ outcome: string; boxes: StoredRegion }>[]; gaps: StoredRegion; contradictions: StoredRegion; infeasible: StoredRegion; problem?: string; unlisted?: true }>
)

/** 一個操作的每個來源（{@link OutcomeSource}，依 `world.rules()` 和錨點的順序）。 */
export async function operationOutcomeSources(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver): Promise<readonly OutcomeSource[]> {
	const outcomes = new Set((world.operation(operationId)?.outcomes ?? []).map(outcome => outcome.id))
	const sources: OutcomeSource[] = []
	for (const contributor of contributorsOf(world, operationId)) {
		const { rule } = contributor
		const { rows, analysis, problem } = await ruleTableOf(world, lifecycles, contributor)
		if (!rows) {
			for (const { outcome, predicate } of contributor.anchors) {
				if (outcome === undefined) continue
				const known = outcomes.has(outcome)
				sources.push({ kind: 'anchor', rule, possible: known ? new Set([outcome]) : 'any', ...(known ? { outcome } : {}), ...(predicate === undefined ? {} : { predicate }) })
			}
			continue
		}
		const given = rows.filter(row => row.operations.includes(operationId)).flatMap(row => typeof row.outcome === 'string' ? [row.outcome] : [])
		const base = { kind: 'table' as const, rule, table: world.decisionTableOf(rule)?.key ?? rule, possible: given.every(outcome => outcomes.has(outcome)) ? new Set(given) : 'any' as const }
		if (!analysis) {
			const declared = world.decisionTableOf(rule)?.table.infeasible
			sources.push({ ...base, columns: new Map(), rows: [], gaps: [], contradictions: [], infeasible: [], ...(declared === undefined || (Array.isArray(declared) && declared.length === 0) ? {} : { unlisted: true as const }), problem: problem === 'invalid' ? 'is not valid or does not compile (validate reports why)' : 'is too large to analyze' })
			continue
		}
		const { table, view, resolved, source, opColumn, output } = analysis
		const decisionTable = world.decisionTableOf(rule)
		const dropped = new Set([...(decisionTable ? returnedColumnsOfOthers(world, decisionTable, operationId, returnedOnlyAfter(world, operationId)) : []), ...(opColumn === undefined ? [] : [opColumn])])
		const without = (box: StoredRegion[number]): StoredRegion[number] => dropped.size === 0 ? box : Object.fromEntries(Object.entries(box).filter(([id]) => !dropped.has(id)))
		const own = (region: StoredRegion): StoredRegion => region.flatMap((box) => {
			if (opColumn === undefined || !Object.hasOwn(box, opColumn)) return [without(box)]
			const cell = box[opColumn]!
			return (Array.isArray(cell) ? cell : [cell]).includes(operationId) ? [without(box)] : []
		})
		sources.push({
			...base,
			columns: new Map([...resolved].filter(([id]) => !dropped.has(id)).map(([id, column]) => {
				const { member } = source.get(id) as Readonly<{ member?: readonly string[] }>
				return [id, { source: { kind: column.kind, target: column.target, ...(member ? { member } : {}) }, type: column.type }]
			})),
			rows: (view.outputs?.[output] ?? []).flatMap(group => group.values.length === 1 && outcomes.has(String(group.values[0])) ? [{ outcome: String(group.values[0]), boxes: own(group.region) }] : []),
			gaps: own(view.gaps ?? []),
			contradictions: own((view.contradictions ?? []).flatMap(group => group.region)),
			infeasible: own((table.infeasible ?? []).map(item => item.when)),
		})
	}
	return sources
}
