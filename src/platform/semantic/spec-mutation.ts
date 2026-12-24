import { defineDecisionTable, generateDecisionTableMutants, type DecisionTableMutant } from 'bedrock/decision'
import { evaluateExpression, type ExpressionExpectedValue, type ExpressionMutant, type ExpressionMutantVector, type ExpressionOutputValue } from 'bedrock/expression'

import { isRecord, jsonPointer } from '../../domain/validation'
import type { DerivedIndex, IndexedResource } from '../derived-index/index'
import { ClaimRunError } from './claim-runner'
import { workspaceExampleAnalyses } from './coverage'
import type { DecisionTableCheck, ResolvedColumn } from './decision-table-check'
import { idOf } from './decision-table-compile'
import { EXAMPLES_FIELD } from './examples'
import { analyzeExamples, EXAMPLES_VALIDATE_BUDGET, type ExampleRowFacts, type ExamplesAnalysis, type ExamplesContext } from './examples-check'
import { closureOf, compiledInputs, compileDefinitions, type CompiledReplacement } from './expression-compile'
import { inputsBack, type SuggestedExampleRow } from './expression-sampling'
import type { ExpressionWorld } from './expression-world'
import { indexExamplesContext } from './index-contributors'
import { lifecycleCompiledName } from './lifecycle-elements'
import { checkConditionInputs, checkExpressionMutants, checkTableMutants } from './spec-mutants'

/**
 * 規格 mutation（W-03g2；11 §6「規格 mutation」〔推得：D345〕、歸屬〔共識：D360〕、設計第三版 §3.6）：把一條 Rule 的規格微調一處（運算式裡的數值字面值 ±格點、
 * 比較子互換；決策表規則的數值儲存格的端點 ±格點、開閉互換），看例子列抓不抓得到。抓不到、又不是等價的 mutant 是「例子太弱」：列成資訊（`example.weak`，不屬於
 * 四種診斷），附上能分辨兩者的建議的例子列（輸入填好、預期留空、不儲存，D347 第 3 點）。
 *
 * 分工照 11 §6：產生 mutant、對一組通用的測試向量判斷存活（連同「區間分析證明改了也不影響任何可能輸入」的排除和分得出兩邊的見證）在 bedrock；把列轉成測試向量和
 * 提示在這裡。
 *
 * - **按需計算、不放 validate**（設計第三版 §3.11）：一條 Rule 算一次，結果依索引快取；不儲存，也不產生擋 merge 的診斷。
 * - **預算**：一條 Rule 最多 200 個 mutant（運算式先、決策表用剩下的），超過時標沒有跑完（`truncated`，`status` 是 `incomplete`）。
 * - **看哪些列**：例子表實際算到這條 Rule 的 Scenario（`analyzeExamples` 的 `reached`）裡，沒有已知矛盾、未完成、檢查沒有完成的列（原本一致的列）。一列都沒有時
 *   沒有東西可以量，`status` 是 `noExamples`，不列 mutant（缺例子由覆蓋回報）。
 * - **抓到**的判斷分兩段。「至少有一列在改過的規格上從一致變成矛盾，就算抓到」（11 §6）是以列為單位，而一列的預期可以隔著一層：公式的值餵給決策表的欄、路徑上的
 *   guard、invariant 錨點的 Predicate、超出宣告範圍。
 *   1. 直接的預期轉成 bedrock 的測試向量：預期欄和算出的值一致的公式、Predicate（值用原本的定義算出來的，不經過例子表的寫法），預期欄和決策一致的決策表輸出。
 *      bedrock 判斷抓到、等價、存活（附見證）或不知道。
 *   2. 向量沒抓到、也不是等價的 mutant，把改過的那一個定義（或那張表）換進去，對那些 Scenario 重新跑一次例子表的一致性檢查（和 validate 同一份判斷）：原本一致的
 *      列出現已知矛盾或未完成就算抓到。這一段共用一份求值預算，用完之後的 mutant 是不知道。未完成也算（11 §6〔推得：D345、D360〕）：改過的規格
 *      讓原本算得出來的列算不出來（例如除以 0），例子一樣分辨得出這個改動，列成「例子太弱」會誤導。
 * - **運算式的單位**：這條 Rule 自己的公式和 Predicate，加上讀到它們、而且列有預期值的下游定義，一起編譯一次；只改這條 Rule 自己的定義（bedrock 的 `within`）。
 *   編譯用 ID 衍生的名稱，改 `key` 不改變結果（D337）。
 * - **決策表**的 mutant 只改規則的儲存格，不改不可能的組合（D372，bedrock 的做法）。
 * - **建議的例子列**：運算式用 bedrock 的見證（被改的定義讀到的名詞）；決策表的見證是每一欄的值，組成「每一欄等於那個值」的條件找一組名詞的值
 *   （`boundary-suggestions.ts` 的 `conditionInputs`），找不到時不附。Lifecycle 的狀態欄不填。
 */
export type SpecMutationStatus = 'complete' | 'incomplete' | 'noExamples' | 'unavailable'

export type SpecMutationChange = Readonly<{ layer: 'expression' | 'decisionTable'; change: ExpressionMutant['change']; before: string; after: string }>

/** 一個存活的 mutant（「例子太弱」）。位置是 Rule 裡被改的字面值、比較、`matches`、`foldCase`（D497）、量詞（D487 (2)）或決策表的儲存格；`target` 是被改的公式、Predicate 或決策表。 */
export type SpecMutationFinding = Readonly<{
	kind: 'information'
	code: 'example.weak'
	nodeId: string
	nodeKind: 'rule'
	file: string
	path: string
	target?: string
	message: string
	mutant: SpecMutationChange
	suggestions?: readonly SuggestedExampleRow[]
}>

export type SpecMutationCounts = Readonly<{ mutants: number; killed: number; equivalent: number; survived: number; unknown: number }>

/**
 * 一條 Rule 的規格 mutation 的結果。`status`：`complete` 是每個 mutant 都有結果；`incomplete` 是沒有跑完（超過 mutant 的上限，或有 mutant 不知道是不是存活）；
 * `noExamples` 是沒有原本一致的列算到這條 Rule；`unavailable` 是算不了（`reason`：Rule 不存在或已刪除、公式和 Predicate 編譯不過）。
 */
export type SpecMutationReport = Readonly<{
	rule: string
	status: SpecMutationStatus
	reason?: string
	counts: SpecMutationCounts
	/** 超過 mutant 的上限，還有 mutant 沒有產生。 */
	truncated: boolean
	findings: readonly SpecMutationFinding[]
}>

export type SpecMutationOptions = Readonly<{
	/** 一條 Rule 最多幾個 mutant（預設 200，設計第三版 §3.11）。 */
	limit?: number
	/** 重新檢查例子列的求值預算（預設和一次 validate 的相同）。 */
	budget?: number
}>

/** 一條 Rule 最多幾個 mutant（設計第三版 §3.11 的預算表）。 */
export const SPEC_MUTATION_LIMIT = 200

const NO_COUNTS: SpecMutationCounts = Object.freeze({ mutants: 0, killed: 0, equivalent: 0, survived: 0, unknown: 0 })

const cache = new WeakMap<DerivedIndex, Map<string, Promise<SpecMutationReport>>>()

/** {@link ruleSpecMutation}，算到一半檢查停了時（`ClaimRunError`，D499）說清楚沒有結果，不當成錯誤；不快取，再要一次會重新算。 */
export async function ruleSpecMutationOrReason(index: DerivedIndex, ruleId: string): Promise<SpecMutationReport> {
	try { return await ruleSpecMutation(index, ruleId) }
	catch (error) {
		if (!(error instanceof ClaimRunError)) throw error
		return { rule: ruleId, status: 'unavailable', reason: 'The check stopped before it gave a result; ask again to run it once more (D499).', counts: NO_COUNTS, truncated: false, findings: [] }
	}
}

/** 一條 Rule 的規格 mutation（見檔頭）。按需計算，結果依索引快取。 */
export function ruleSpecMutation(index: DerivedIndex, ruleId: string, options: SpecMutationOptions = {}): Promise<SpecMutationReport> {
	const limit = options.limit ?? SPEC_MUTATION_LIMIT
	const budget = options.budget ?? EXAMPLES_VALIDATE_BUDGET
	let known = cache.get(index)
	if (!known) cache.set(index, known = new Map())
	const key = `${ruleId}\0${limit}\0${budget}`
	const found = known.get(key)
	if (found) return found
	const pending = compute(index, ruleId, limit, budget)
	known.set(key, pending)
	// 失敗的不留著（下一次重算）。
	const kept = known
	pending.catch(() => {
		if (kept.get(key) === pending) kept.delete(key)
	})
	return pending
}

type Verdict = 'killed' | 'equivalent' | 'survived' | 'unknown'

/** 算到這條 Rule 的一個 Scenario：它的資料、原本一致的列，和那些列算到的東西。 */
type Relevant = Readonly<{ resource: IndexedResource; consistent: ReadonlySet<string>; facts: readonly ExampleRowFacts[] }>

const BAD = new Set(['knownContradiction', 'unfinished', 'checkIncomplete'])

function rowsOf(finding: ExamplesAnalysis['findings'][number]): readonly string[] {
	return [...(finding.example?.row === undefined ? [] : [finding.example.row]), ...(finding.example?.rows ?? [])]
}

async function relevantScenarios(index: DerivedIndex, ruleId: string): Promise<readonly Relevant[]> {
	const analyses = await workspaceExampleAnalyses(index)
	const relevant: Relevant[] = []
	const seen = new Set<string>()
	for (const resource of index.resources) {
		if (resource.kind !== 'scenario' || resource.deleted || !Object.hasOwn(resource.data, EXAMPLES_FIELD) || seen.has(resource.id)) continue
		seen.add(resource.id)
		const analysis = analyses.get(resource.id)
		if (!analysis?.usable || !analysis.reached.has(ruleId)) continue
		const bad = new Set<string>()
		for (const finding of analysis.findings) if (finding.kind !== undefined && BAD.has(finding.kind)) for (const row of rowsOf(finding)) bad.add(row)
		// 預算用完、沒有檢查的列沒有 `facts`，不算原本一致。
		const facts = analysis.facts.filter(item => !bad.has(item.row))
		if (facts.length > 0) relevant.push({ resource, consistent: new Set(facts.map(item => item.row)), facts })
	}
	return relevant
}

/** 把 mutant 換進去之後，原本一致的列有沒有出現已知矛盾或未完成（第二段）。預算用完、沒有抓到時是 `unknown`。 */
async function recheck(relevant: readonly Relevant[], context: ExamplesContext, budget: { remaining: number }): Promise<'killed' | 'survived' | 'unknown'> {
	let exhausted = false
	for (const scenario of relevant) {
		if (budget.remaining <= 0) return 'unknown'
		const analysis = await analyzeExamples(scenario.resource.data, false, context)
		for (const finding of analysis.findings) {
			if ((finding.kind === 'knownContradiction' || finding.kind === 'unfinished') && rowsOf(finding).some(row => scenario.consistent.has(row))) return 'killed'
		}
		exhausted ||= analysis.budgetExhausted
	}
	return exhausted ? 'unknown' : 'survived'
}

function literalText(value: unknown): string {
	if (!isRecord(value)) return String(value)
	return `${String(value.value)}${typeof value.currency === 'string' && value.currency !== '' ? ` ${value.currency}` : ''}`
}

function boundText(bound: DecisionTableMutant['before']): string {
	return bound.bound === 'value' ? bound.value : `${bound.bound} ${bound.value}`
}

/** 決策表的見證（每一欄的值）組成的條件：名詞、公式欄等於那個值，Predicate 欄成立或不成立。Lifecycle 的狀態欄和操作欄（D489）不是名詞，不進條件。 */
function witnessCondition(columns: readonly ResolvedColumn[], inputs: Readonly<Record<string, unknown>>): unknown {
	const parts: unknown[] = []
	for (const column of columns) {
		const literal = inputs[lifecycleCompiledName(column.id)]
		if (column.kind === 'lifecycle' || column.kind === 'operation' || !isRecord(literal)) continue
		if (column.kind === 'predicate') {
			parts.push(literal.value === true ? { predicate: column.target } : { op: 'not', args: [{ predicate: column.target }] })
			continue
		}
		const source = column.kind === 'noun' ? { noun: column.target } : { formula: column.target }
		// 沒給的欄（D498 (1)）。
		if (literal.absent === true) {
			parts.push({ op: 'not', args: [{ op: 'isPresent', args: [source] }] })
			continue
		}
		const type = column.type
		let value: unknown
		if (type.type === 'boolean') value = { type: 'boolean', value: literal.value }
		else if (type.type === 'enum') value = { type: 'enum', value: typeof literal.value === 'string' ? idOf(literal.value) : literal.value }
		else if (type.type === 'states') continue
		else value = { type: type.type, value: literal.value, ...(type.type === 'money' ? { currency: type.currency } : {}), ...(type.unit === undefined ? {} : { unit: type.unit }) }
		parts.push({ op: 'eq', args: [source, { literal: value }] })
	}
	if (parts.length === 0) return undefined
	return parts.length === 1 ? parts[0] : { op: 'all', args: parts }
}

async function compute(index: DerivedIndex, ruleId: string, limit: number, budgetSize: number): Promise<SpecMutationReport> {
	const unavailable = (reason: string): SpecMutationReport => ({ rule: ruleId, status: 'unavailable', reason, counts: NO_COUNTS, truncated: false, findings: [] })
	const base = indexExamplesContext(index, {}, { invariants: true })
	const world = base.world
	const rule = world.rule(ruleId)
	if (!rule || rule.deleted) return unavailable('The Rule does not exist or is deleted.')
	const file = rule.file ?? index.resolve(ruleId).find(item => item.kind === 'rule')?.file ?? ''
	const name = (id: string) => world.keyOf(id) ?? id

	const relevant = await relevantScenarios(index, ruleId)
	if (relevant.length === 0) return { rule: ruleId, status: 'noExamples', counts: NO_COUNTS, truncated: false, findings: [] }

	const budget = { remaining: budgetSize }
	const counts = { mutants: 0, killed: 0, equivalent: 0, survived: 0, unknown: 0 }
	const findings: SpecMutationFinding[] = []
	let truncated = false
	const count = (verdict: Verdict) => {
		counts.mutants += 1
		counts[verdict] += 1
	}

	// ---- 運算式 ----
	const own = world.definitionsOf(ruleId).filter(definition => !definition.deleted)
	if (own.length > 0) {
		const ownIds = new Set(own.map(definition => definition.id))
		// 讀到這條 Rule 的定義、列有預期值的下游定義，一起編譯：它們的預期值也抓得到這條 Rule 的 mutant。
		const downstream = new Set<string>()
		for (const scenario of relevant) {
			for (const facts of scenario.facts) {
				for (const id of facts.expected) {
					if (ownIds.has(id) || downstream.has(id)) continue
					if ([...closureOf(world, [id]).definitions].some(item => ownIds.has(item))) downstream.add(id)
				}
			}
		}
		const closure = closureOf(world, [...ownIds, ...downstream])
		if (closure.problems.length > 0) return unavailable('A reference in the Rule\'s formulas and predicates does not resolve, or the type of a formula they read is not valid; validate reports it.')
		const compiled = compileDefinitions(world, closure)
		if (!compiled.result.valid) return unavailable('The Rule\'s formulas and predicates do not compile; validate reports why.')
		const handle = compiled.result.data
		const vectors: ExpressionMutantVector[] = []
		for (const scenario of relevant) {
			for (const facts of scenario.facts) {
				const expected = facts.expected.filter(id => closure.definitions.has(id))
				if (expected.length === 0) continue
				const formulas = expected.filter(id => world.definition(id)?.kind === 'formula').map(lifecycleCompiledName)
				const predicates = expected.filter(id => world.definition(id)?.kind === 'predicate').map(lifecycleCompiledName)
				const inputs = compiledInputs(world, closure.nouns, facts.nouns)
				// 預期值用原本的定義算出來的值（列和它一致），不經過例子表的寫法。
				const evaluated = evaluateExpression(handle, inputs as never, { formulas, predicates })
				if (!evaluated.success) continue
				const vector: { inputs: ExpressionMutantVector['inputs']; formulas: Record<string, ExpressionExpectedValue | null>; predicates: Record<string, boolean> } = { inputs: inputs as never, formulas: {}, predicates: {} }
				for (const [formula, item] of Object.entries(evaluated.formulas)) if (item.status === 'value') vector.formulas[formula] = expectedOf(item.value)
				for (const [predicate, item] of Object.entries(evaluated.predicates)) if (item.status === 'value') vector.predicates[predicate] = item.value
				if (Object.keys(vector.formulas).length + Object.keys(vector.predicates).length > 0) vectors.push(vector)
			}
		}
		const assessed = await checkExpressionMutants(world, ruleId, [...ownIds, ...downstream], vectors, limit)
		if (!assessed) return unavailable('The Rule\'s formulas and predicates cannot be mutated (bedrock refused the query).')
		truncated ||= assessed.truncated
		for (const [position, mutant] of assessed.mutants.entries()) {
			const result = assessed.results[position]!
			if (result.verdict === 'killed' || result.verdict === 'equivalent') {
				count(result.verdict)
				continue
			}
			const [section, owner] = mutant.path as readonly ['formulas' | 'predicates', string]
			const replace: CompiledReplacement = section === 'formulas' ? { formulas: { [owner]: mutant.definition.formulas![owner]! } } : { predicates: { [owner]: mutant.definition.predicates![owner]! } }
			const again = await recheck(relevant, { ...base, budget, replace }, budget)
			const verdict: Verdict = again === 'killed' ? 'killed' : result.verdict === 'unknown' ? 'unknown' : again
			count(verdict)
			if (verdict !== 'survived' || result.verdict !== 'survived') continue
			findings.push(expressionFinding(world, ruleId, file, mutant, compiled.locate(mutant.path), inputsBack(world, result.witness.inputs), name))
		}
	}

	// ---- 決策表 ----
	const table = world.decisionTableOf(ruleId)
	const check = table && !table.deleted ? await base.compiledTable!(table.id) : undefined
	if (table && check?.compiled) {
		const remaining = limit - counts.mutants
		const compiled = check.compiled
		if (remaining <= 0) {
			const any = generateDecisionTableMutants(compiled.handle, { limit: 1 })
			truncated ||= any.success && any.mutants.length > 0
		}
		else {
			const vectors = relevant.flatMap(scenario => scenario.facts.flatMap(facts => facts.decided.filter(item => item.table === table.id).map(item => ({ inputs: item.inputs, outputs: item.outputs }))))
			const assessed = await checkTableMutants(world, ruleId, vectors, remaining, base.lifecycleDomains)
			if (!assessed) return unavailable('The Rule\'s decision table cannot be mutated (bedrock refused the query).')
			truncated ||= assessed.truncated
			for (const [position, mutant] of assessed.mutants.entries()) {
				const result = assessed.results[position]!
				if (result.verdict === 'killed' || result.verdict === 'equivalent') {
					count(result.verdict)
					continue
				}
				const defined = defineDecisionTable(mutant.table)
				if (!defined.valid) {
					count('unknown')
					continue
				}
				const mutated: DecisionTableCheck = { ...check, compiled: { ...compiled, bedrock: mutant.table, handle: defined.data } }
				const again = await recheck(relevant, { ...base, budget, compiledTable: async id => id === table.id ? mutated : base.compiledTable!(id) }, budget)
				const verdict: Verdict = again === 'killed' ? 'killed' : result.verdict === 'unknown' ? 'unknown' : again
				count(verdict)
				if (verdict !== 'survived' || result.verdict !== 'survived') continue
				const condition = witnessCondition(compiled.columns, result.witness.inputs)
				const inputs = condition === undefined ? undefined : (await checkConditionInputs(world, ruleId, condition)).inputs
				findings.push(tableFinding(ruleId, file, table.id, name(table.id), mutant, inputs))
			}
		}
	}

	return { rule: ruleId, status: truncated || counts.unknown > 0 ? 'incomplete' : 'complete', counts, truncated, findings }
}

/** 公式算出的值寫成測試向量的預期值：沒有值是 null，`record`（D498 (3)）是物件，沒有值的欄位省略，裡面的清單（D508）是陣列。 */
function expectedOf(value: ExpressionOutputValue): ExpressionExpectedValue | null {
	if (value.type === 'absent') return null
	if (value.type === 'record') return Object.fromEntries(Object.entries(value.fields).flatMap(([field, item]) => item.type === 'absent' ? [] : [[field, expectedOf(item)!]]))
	if (value.type === 'list') return value.items.map(item => expectedOf(item)!) as unknown as ExpressionExpectedValue
	return value.type === 'set' ? value.values : value.value
}

/** 取第一筆和清單公式的三種改法（D498 (2)）；`path` 指到那一層排序或 `where`。 */
const COLLECT_CHANGES: Readonly<Record<string, string>> = Object.freeze({ orderKey: 'this orderBy entry left out', direction: 'the direction of this orderBy entry reversed', where: 'the where of this collect left out' })

function expressionFinding(world: ExpressionWorld, ruleId: string, file: string, mutant: ExpressionMutant, place: ReturnType<ReturnType<typeof compileDefinitions>['locate']>, inputs: SuggestedExampleRow['values'], name: (id: string) => string): SpecMutationFinding {
	const before = typeof mutant.before === 'string' ? mutant.before : literalText(mutant.before)
	const after = typeof mutant.after === 'string' ? mutant.after : literalText(mutant.after)
	const what = COLLECT_CHANGES[mutant.change] ?? (mutant.change === 'toggle'
		? `the comparison ${before} changed to ${after}`
		: mutant.change === 'pattern'
			? `the pattern ${before} changed to ${after}`
			: mutant.change === 'quantifier' ? `${before} changed to ${after}` : mutant.change === 'caseSensitive' ? `foldCase (${before}) removed, so that letter case counts` : `the value ${before} changed to ${after}`)
	const owner = place?.definition === undefined ? 'the definition' : name(place.definition)
	const kind = place?.definition === undefined ? 'definition' : world.definition(place.definition)?.kind ?? 'definition'
	return {
		kind: 'information',
		code: 'example.weak',
		nodeId: ruleId,
		nodeKind: 'rule',
		file,
		path: place?.pointer ?? '/expression',
		...(place?.definition === undefined ? {} : { target: place.definition }),
		message: `No example row tells the ${kind} ${owner} from the same ${kind} with ${what}: the examples are too weak here (11 §6, D360).`,
		mutant: { layer: 'expression', change: mutant.change, before, after },
		suggestions: [{ values: inputs, reason: 'mutant', note: `${owner} gives a different result with ${what} on these inputs; fill in the expected values from the requirement.` }],
	}
}

function tableFinding(ruleId: string, file: string, tableId: string, tableName: string, mutant: DecisionTableMutant, inputs: SuggestedExampleRow['values'] | undefined): SpecMutationFinding {
	const before = boundText(mutant.before)
	const after = boundText(mutant.after)
	// bedrock 的位置和存放格式同形：欄的名稱換回 ID。
	const path = mutant.path.reduce<string>((at, segment, position) => jsonPointer(at, position === 3 && typeof segment === 'string' ? idOf(segment) : segment), '/decisionTable')
	return {
		kind: 'information',
		code: 'example.weak',
		nodeId: ruleId,
		nodeKind: 'rule',
		file,
		path,
		target: tableId,
		message: `No example row tells the decision table ${tableName} from the same table with the cell at ${path} changed from ${before} to ${after}: the examples are too weak here (11 §6, D360).`,
		mutant: { layer: 'decisionTable', change: mutant.change, before, after },
		...(inputs === undefined ? {} : { suggestions: [{ values: inputs, reason: 'mutant' as const, note: `The decision table ${tableName} decides differently with the cell changed from ${before} to ${after} on these inputs; fill in the expected values from the requirement.` }] }),
	}
}
