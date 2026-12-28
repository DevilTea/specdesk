import { isAbsence, localDefinitionTypes, validateDecisionTable, type StoredAbsence, type StoredCell, type StoredCondition, type StoredDecisionTable, type StoredInterval, type ValueType } from './decision-table'
import { checkDecisionTable, type DecisionTableCheck, type LifecycleDomainResolver } from './decision-table-check'
import type { StoredRegion } from './decision-table-compile'
import { definedSource } from './definedness'
import { definitionGraph } from './definition-graph'
import type { Closure, StateVariable } from './expression-compile'
import type { ExpressionReference } from './expression-format'
import { worldOutputs, type ExpressionWorld, type WorldDecisionTable } from './expression-world'
import { lifecycleCompiledName } from './lifecycle-elements'
import { lifecycleReach, type LifecycleReach } from './operation-lifecycle'
import { outputName, outputsRead } from './output-reads'
import { allOf, anyOf, FALSE, notOf, TRUE } from './stored-conditions'

/**
 * 決策表的輸出在證明裡是什麼（D468、D495 (1)）：表的區域寫成條件、哪些輸入求不出，和讀到的 Lifecycle 狀態走不走得到（D355）。操作的結論（`operation-conclusions.ts`）和作者寫的性質、
 * 錨點的 `assume`（`table-outputs.ts`，D542）共用。
 */

/**
 * 求不出的輸入和原因。`alone` 是 `predicate` 裡只和這個原因有關的條件，`within` 是拿掉這個原因之後剩下的條件（可能是這個結果、又不確定是它）。兩個都包含 `predicate` 的每一個輸入，
 * 所以其中一個已經沒有輸入時，`predicate` 也沒有（{@link proveProperty}）。
 */
export type Undecided = Readonly<{ predicate: unknown; why: string; alone?: unknown; within?: unknown }>

/** 表的每一欄都求得出值的條件（可以不給的欄沒有值也算）：公式欄、Predicate 欄和由它們算出的名詞。 */
export function columnsDefined(world: ExpressionWorld, columns: Iterable<ColumnSource>): unknown {
	return allOf([...columns].flatMap(({ source }) => source.kind === 'noun' || source.kind === 'formula' || source.kind === 'predicate' ? [definedSource(world, { [source.kind]: source.target })] : []))
}

/** 加上求不出值的輸入（`defined` 不成立）：讀到沒有的值、除以 0、取第一筆時並列，或公式的值超出宣告的範圍（D495 (1)、D498 (1)、(2)）。 */
export function withoutValue(defined: unknown, what: string, read: Undecided | undefined): Undecided | undefined {
	if (defined === TRUE) return read
	return { predicate: anyOf([notOf(defined), ...(read === undefined ? [] : [read.predicate])]), why: [`${what} may have no answer for some inputs (it uses a value that is not given, divides by zero, takes the first of several items that come first together, or leaves its declared range)`, ...(read === undefined ? [] : [read.why])].join('; ') }
}

export const noSingleAnswer = (gaps: StoredRegion, contradictions: StoredRegion) => `has no single answer for some inputs (${[...(gaps.length > 0 ? ['no rule answers them'] : []), ...(contradictions.length > 0 ? ['its rules contradict each other'] : [])].join('; ')})`

/** 一欄讀什麼和它的型別（決定結果的表和讀到的表共用）。 */
export type ColumnSource = Readonly<{ source: Readonly<{ kind: string; target: string; member?: readonly string[] }>; type: ValueType }>

/** 區域（好幾個方塊）寫成 Predicate：不受限的方塊是永遠成立，沒有方塊時是永遠不成立。 */
export function regionPredicate(columns: ReadonlyMap<string, ColumnSource>, region: StoredRegion): unknown {
	return anyOf(region.map(box => allOf(Object.entries(box).map(([name, cell]) => cellPredicate(columns.get(name)!, cell)))))
}

/** 一格寫成 Predicate。 */
function cellPredicate(column: ColumnSource, cell: StoredCell): unknown {
	const source = column.source
	const conditions: readonly StoredCondition[] = Array.isArray(cell) ? cell : [cell as StoredCondition]
	if (source.kind === 'lifecycle') {
		const states = conditions.filter((item): item is string => typeof item === 'string')
		return { state: { lifecycleId: source.target, ...(source.member && source.member.length > 0 ? { member: source.member } : {}) }, in: states }
	}
	if (source.kind === 'predicate') {
		const options = conditions.filter((item): item is boolean => typeof item === 'boolean')
		if (options.includes(true) && options.includes(false)) return TRUE
		return options[0] === false ? { op: 'not', args: [{ predicate: source.target }] } : { predicate: source.target }
	}
	const node = source.kind === 'formula' ? { formula: source.target } : source.kind === 'output' ? { output: source.target } : { noun: source.target }
	// 可以不給的來源（D498 (1)）：沒有值時單一的值和區間都不成立，不是求不出值，所以先問有沒有。
	const optional = 'optional' in column.type && column.type.optional === true
	const given = { op: 'isPresent', args: [node] }
	const values = conditions.filter((item): item is Exclude<StoredCondition, StoredAbsence> => !isAbsence(item))
	return anyOf([
		...conditions.filter(isAbsence).map(item => optional ? item.absent ? notOf(given) : given : item.absent ? FALSE : TRUE),
		...(optional && values.length > 0 ? [allOf([given, anyOf(values.map(item => conditionPredicate(node, column.type, item)))])] : values.map(item => conditionPredicate(node, column.type, item))),
	])
}

function conditionPredicate(node: unknown, type: ValueType, condition: Exclude<StoredCondition, StoredAbsence>): unknown {
	if (typeof condition === 'boolean' || typeof condition === 'string') return { op: 'eq', args: [node, valueLiteral(type, condition)] }
	const interval: StoredInterval = condition
	const parts = (['gt', 'gte', 'lt', 'lte'] as const).flatMap(op => interval[op] === undefined ? [] : [{ op, args: [node, numericLiteral(type, interval[op]!)] }])
	return allOf(parts)
}

function valueLiteral(type: ValueType, value: string | boolean): unknown {
	if (typeof value === 'boolean') return { literal: { type: 'boolean', value } }
	return type.type === 'enum' ? { literal: { type: 'enum', value } } : numericLiteral(type, value)
}

function numericLiteral(type: ValueType, value: string): unknown {
	const numeric = type as Readonly<{ type: string; currency?: string; unit?: unknown }>
	return { literal: { type: numeric.type, value, ...(numeric.currency === undefined ? {} : { currency: numeric.currency }), ...(numeric.unit === undefined ? {} : { unit: numeric.unit }) } }
}

// ---- 決策表的輸出（D468）----

const tableChecks = new WeakMap<ExpressionWorld, WeakMap<LifecycleDomainResolver, Map<string, Promise<DecisionTableCheck | undefined>>>>()

/** 一張表的檢查（validate 通過、引用解析得到時；依世界、Lifecycle 解析器快取）。 */
function tableCheck(world: ExpressionWorld, table: WorldDecisionTable, lifecycles: LifecycleDomainResolver): Promise<DecisionTableCheck | undefined> {
	let byResolver = tableChecks.get(world)
	if (!byResolver) tableChecks.set(world, byResolver = new WeakMap())
	let byTable = byResolver.get(lifecycles)
	if (!byTable) byResolver.set(lifecycles, byTable = new Map())
	let found = byTable.get(table.id)
	if (!found) {
		const rule = world.rule(table.rule)
		found = !rule || table.deleted || validateDecisionTable(table.table, '', localDefinitionTypes(rule.data.expression)).length > 0
			? Promise.resolve(undefined)
			: checkDecisionTable(table.table as unknown as StoredDecisionTable, { world, lifecycles, rule: table.rule }, '/decisionTable')
		byTable.set(table.id, found)
	}
	return found
}

/**
 * 一個決策表輸出在證明裡怎麼寫（D468「下游用算出來的值」）：
 * - `constraint`：輸出是一個變數，它是 v 時輸入在表決定 v 的區域裡（每個 v 一個選項，任一成立），或在表沒有單一答案的區域（`undecided`）裡。宣告成 `infeasible` 的
 *   組合不會發生，兩邊都不在。區域是表的精確分析（方塊代數）；表讀的定義、Lifecycle 照同樣的寫法，讀另一張表的輸出時由呼叫端再加那個輸出的條件。
 * - `undecided`：表沒有單一答案的輸入（缺口，和互相矛盾的規則）和欄讀到的值求不出的輸入，那裡輸出求不出（D495 (1)）；`why` 是原因。表不合法、有操作欄（只在受測的操作裡有值）、在循環上，
 *   或分析沒有完成、有沒有缺口和矛盾不知道（或知道有、列不出在哪裡）時是全部的輸入，沒有 `constraint`。
 * - `free`：分析超過預算、但知道表沒有缺口也沒有矛盾：除了欄求不出值的輸入（`undecided`），每個輸入都有值，只是寫不出是哪個，輸出當成自由的值（證明成立照樣成立，反例可能不是真的）。
 * - `expression`：同一件事寫成由表的輸入算出的式子（{@link decidedValue}），性質用（D542）：`undecided` 的輸入也算得出一個值，用的一方要另外排除。寫不出來時沒有。
 * - `possible`：輸入在表決定得出值的區域或 `undecided` 裡；不成立的是宣告成 `infeasible` 的組合和走不到的狀態，不會發生。沒有寫的是每一組都可能。
 * - `impossible`：宣告成 `infeasible` 的組合。照給的值看表時（例子列）那裡也沒有答案；`free` 時也有，這個不靠分析。
 * - `options`：寫成 `expression` 的每個值和它的區域；式子太大時，拿來算一組輸入的答案（`table-outputs.ts`）。
 * - `values`：表決定得出的每一個值（編譯後的寫法），重放時逐一試（{@link replayOnce}）；寫不出來時沒有。
 */
export type OutputFacts = Readonly<{ constraint?: unknown; undecided?: unknown; why?: string; free?: string; expression?: unknown; possible?: unknown; impossible?: unknown; options?: readonly DecidedRegion[]; values?: readonly (string | boolean)[] }>
/** 表決定的一個值（輸入的寫法，enum 是編譯後的名稱）和決定它的輸入。 */
export type DecidedRegion = Readonly<{ value: string | boolean; region: unknown }>

export async function outputFacts(world: ExpressionWorld, outputId: string, lifecycles: LifecycleDomainResolver): Promise<OutputFacts> {
	const output = worldOutputs(world).get(outputId)
	const shown = `the decision table of the output ${outputName(world, outputId)}`
	const check = output ? await tableCheck(world, output.table, lifecycles) : undefined
	const type = check?.compiled?.outputs.find(item => item.id === outputId)?.type
	const analysis = check?.analysis
	if (!output || !check?.compiled || !type || !analysis) return { undecided: TRUE, why: `${shown} is not valid or was deleted (validate reports it), so the output has no value` }
	if (definitionGraph(world).cycles.some(cycle => cycle.nodes.some(node => node.kind === 'table' && node.id === output.table.id))) return { undecided: TRUE, why: `${shown} depends on itself (validate reports it), so the output has no value` }
	if (check.compiled.columns.some(column => column.kind === 'operation')) return { undecided: TRUE, why: `${shown} has an operation column, which has a value only for the operation under test` }
	const inputs = new Map((check.compiled.table.inputs as readonly Readonly<{ id: string; source: Readonly<{ member?: readonly string[] }> }>[]).map(column => [column.id, column.source.member]))
	const columns = new Map<string, ColumnSource>(check.compiled.columns.map((column) => {
		const member = inputs.get(column.id)
		return [column.id, { source: { kind: column.kind, target: column.target, ...(member ? { member } : {}) }, type: column.type }]
	}))
	const region = (boxes: StoredRegion) => regionPredicate(columns, boxes)
	const infeasible = (check.compiled.table.infeasible ?? []) as readonly Readonly<{ when: StoredRegion[number] }>[]
	const impossible = infeasible.length === 0 ? {} : { impossible: region(infeasible.map(item => item.when)) }
	const defined = columnsDefined(world, columns.values())
	const groups = analysis.outputs?.[outputId]
	if (analysis.status !== 'complete' || !groups) {
		const reason = `the analysis of ${shown} did not finish`
		// 每一組欄的值都有答案，但欄自己可能求不出值：那些輸入照樣沒有答案。
		const missing = withoutValue(defined, `a value that ${shown} reads`, undefined)
		return analysis.gap.exists === false && analysis.contradiction.exists === false ? { free: reason, ...impossible, ...(missing === undefined ? {} : { undecided: missing.predicate, why: missing.why }) } : { undecided: TRUE, why: `${reason}, and it has or may have inputs without a single answer` }
	}
	const gaps = analysis.gaps ?? []
	const contradicted = (analysis.contradictions ?? []).flatMap(group => group.region)
	// 欄讀到的值求不出時先停在這裡，後面的區域才不會求到它。
	const unanswered = withoutValue(defined, `a value that ${shown} reads`, gaps.length + contradicted.length === 0 ? undefined : { predicate: region([...gaps, ...contradicted]), why: `${shown} ${noSingleAnswer(gaps, contradicted)}` })
	const undecided = unanswered?.predicate
	const decided = groups.filter(group => group.values.length === 1).map(group => ({ value: group.values[0]!, region: region(group.region) }))
	const either = (parts: readonly unknown[]) => anyOf([...(defined === TRUE ? [] : [notOf(defined)]), ...parts, ...(undecided === undefined ? [] : [undecided])])
	const given = (value: string | boolean) => type.type === 'enum' && typeof value === 'string' ? lifecycleCompiledName(value) : value
	const options = decided.map(item => ({ value: given(item.value as string | boolean), region: item.region }))
	const values = [...new Set(options.map(item => item.value))]
	// 缺口只算走得到的狀態，所以有 Lifecycle 欄時也可能有哪裡都不在的輸入。
	const total = infeasible.length === 0 && !check.compiled.columns.some(column => column.kind === 'lifecycle')
	return {
		constraint: either(decided.map(({ value, region: inside }) => allOf([conditionPredicate({ output: outputId }, type, value), inside]))),
		values,
		...(decided.length === 0 ? {} : { expression: decidedValue(defined, decided.map(item => ({ value: valueLiteral(type, item.value), region: item.region }))), options }),
		...(total ? {} : { possible: either(decided.map(item => item.region)) }),
		...impossible,
		...(unanswered === undefined ? {} : { undecided, why: unanswered.why }),
	}
}

/** 一層一層往下問的 `if` 最多幾個；更多時先對半分，式子才不會太深。 */
const MAX_CHAIN = 8

/**
 * 表決定的值寫成 `if`：依序問在不在每個值的區域，都不在時是最後一個。欄讀到的值求不出（`defined` 不成立）時先停下來，所以一定算得出一個值；表沒有單一答案的輸入算出來的值沒有意義。
 */
function decidedValue(defined: unknown, options: readonly Readonly<{ value: unknown; region: unknown }>[]): unknown {
	const pick = (items: typeof options): unknown => {
		if (items.length === 1) return items[0]!.value
		if (items.length <= MAX_CHAIN) return { op: 'if', condition: items[0]!.region, then: items[0]!.value, else: pick(items.slice(1)) }
		const half = items.slice(0, items.length >> 1)
		return { op: 'if', condition: anyOf(half.map(item => item.region)), then: pick(half), else: pick(items.slice(half.length)) }
	}
	return defined === TRUE ? pick(options) : { op: 'if', condition: defined, then: pick(options), else: options.at(-1)!.value }
}

/**
 * 一組引用在哪些輸入上求不出（D495 (1)）：讀到的決策表輸出（遞移：上游的表、由輸出算出的名詞）有任何一個沒有單一答案，或讀到定義算不出來的名詞。都求得出時是
 * undefined。照求值的規則（`examples-check.ts`）：讀到的值有一個求不出，整個 Predicate 或運算式就求不出，不看 `if`、`any` 會不會用到它。
 * `impossible`：宣告成 `infeasible` 的組合也算（證明不看那些輸入，例子列照給的值求值）。
 */
export async function undecidedIn(world: ExpressionWorld, references: readonly ExpressionReference[], lifecycles: LifecycleDomainResolver, options: Readonly<{ impossible?: true }> = {}): Promise<Undecided | undefined> {
	const reads = outputsRead(world, references)
	if ('reason' in reads) return { predicate: TRUE, why: reads.reason }
	const parts: unknown[] = []
	let why: string | undefined
	for (const id of [...reads.outputs].sort()) {
		const facts = await outputFacts(world, id, lifecycles)
		if (options.impossible && facts.impossible !== undefined) {
			parts.push(facts.impossible)
			why ??= `the decision table of the output ${outputName(world, id)} declares some inputs impossible`
		}
		if (facts.undecided === undefined) continue
		parts.push(facts.undecided)
		why ??= facts.why
	}
	return why === undefined ? undefined : { predicate: anyOf(parts), why }
}

// ---- 走得到的狀態（D355）----

/** 可達快照（或好幾份 Lifecycle 的快照類別組合起來）寫成條件時最多幾種；超過時寫不出來，檢查沒有完成。 */
export const MAX_SNAPSHOT_COMBINATIONS = 256

export type CompleteReach = Extract<LifecycleReach, { status: 'complete' }>

/** 讀到的 Lifecycle 狀態變數只取可達的狀態（D355）：每個變數一個 `{ state, in }`；可達快照列不出來、或那個 member 在某些快照沒有狀態時不限制。 */
export function reachableRestrictions(world: ExpressionWorld, closure: Closure): readonly unknown[] {
	const found: unknown[] = []
	for (const variable of [...closure.states.values()].sort((a, b) => a.input < b.input ? -1 : a.input > b.input ? 1 : 0)) {
		const model = world.lifecycle(variable.lifecycleId)?.model
		if (!model) continue
		const reach: LifecycleReach = lifecycleReach(model)
		if (reach.status !== 'complete') continue
		const states = new Set<string>()
		let partial = false
		for (const row of reach.rows) {
			const state = row.states.find(item => sameMember(item.member, variable.member))?.state
			if (state === undefined) partial = true
			else states.add(state)
		}
		if (partial || states.size === 0 || states.size === variable.states.length) continue
		found.push({ state: { lifecycleId: variable.lifecycleId, ...(variable.member ? { member: variable.member } : {}) }, in: variable.states.filter(state => states.has(state)) })
	}
	return found
}

/**
 * 讀到同一份 Lifecycle 好幾個 member 的狀態時，限制在可達快照的組合（D355）：{@link reachableRestrictions} 逐個 member 限制，會留下單獨走得到、一起走不到的組合。每一種組合都走得到、列不出來或太多時不限制，
 * 找到的反例再用 {@link unreachableStates} 看。
 */
export function jointRestrictions(world: ExpressionWorld, closure: Closure): readonly unknown[] {
	return [...statesByLifecycle(closure)].flatMap(([lifecycleId, variables]) => {
		const model = world.lifecycle(lifecycleId)?.model
		const reach: LifecycleReach | undefined = variables.length > 1 && model ? lifecycleReach(model) : undefined
		if (reach?.status !== 'complete') return []
		const options = combinationsOf(lifecycleId, variables, reach)
		const every = variables.map(variable => new Set(reach.rows.map(row => stateIn(row.states, variable))).size).reduce((left, right) => left * right)
		return options.length > MAX_SNAPSHOT_COMBINATIONS || options.length === every ? [] : [anyOf(options)]
	})
}

const statesByLifecycle = (closure: Closure): readonly (readonly [string, readonly StateVariable[]])[] => {
	const found = new Map<string, StateVariable[]>()
	for (const variable of [...closure.states.values()].sort((a, b) => a.input < b.input ? -1 : a.input > b.input ? 1 : 0)) found.set(variable.lifecycleId, [...found.get(variable.lifecycleId) ?? [], variable])
	return [...found].sort(([a], [b]) => a < b ? -1 : 1)
}

const stateIn = (states: CompleteReach['rows'][number]['states'], variable: StateVariable): string | undefined => states.find(item => sameMember(item.member, variable.member))?.state

/** 這些狀態變數在可達的快照裡的每一種組合，各寫成一個條件；在那個快照沒有狀態的不限制。 */
function combinationsOf(lifecycleId: string, variables: readonly StateVariable[], reach: CompleteReach): readonly unknown[] {
	const tuples = new Map<string, unknown>()
	for (const row of reach.rows) {
		const states = variables.map(variable => stateIn(row.states, variable))
		tuples.set(JSON.stringify(states), allOf(variables.flatMap((variable, at) => states[at] === undefined ? [] : [{ state: { lifecycleId, ...(variable.member ? { member: variable.member } : {}) }, in: [states[at]] }])))
	}
	return [...tuples.values()]
}

export const sameMember = (left: readonly string[] | undefined, right: readonly string[] | undefined) => (left ?? []).length === (right ?? []).length && (left ?? []).every((item, at) => item === right![at])

/**
 * 反例裡的 Lifecycle 狀態是不是真的走得到（D355）：同一份 Lifecycle 讀到的每個 member 的狀態要在同一個可達的快照裡。{@link reachableRestrictions} 逐個 member 限制，
 * 好幾個 member 時會留下走不到的組合。走得到時是 undefined；走不到時 `joint` 是把那份 Lifecycle 限制在可達組合的條件（組合太多時沒有）；可達快照列不出來時
 * 不知道是不是真的（`unlisted`），也沒有 `joint`。
 */
export function unreachableStates(world: ExpressionWorld, closure: Closure, inputs: Readonly<Record<string, unknown>>): Readonly<{ reason: string; joint?: unknown; unlisted?: true }> | undefined {
	for (const [lifecycleId, variables] of statesByLifecycle(closure)) {
		const model = world.lifecycle(lifecycleId)?.model
		const reach: LifecycleReach = model ? lifecycleReach(model) : { status: 'invalid' }
		const shown = world.keyOf(lifecycleId) ?? lifecycleId
		if (reach.status !== 'complete') return { unlisted: true, reason: `the reachable states of the Lifecycle ${shown} ${reach.status === 'incomplete' ? 'go over the check budget' : 'cannot be listed (the model does not compile)'}, so the counterexample found may be in a state the Lifecycle never reaches (D355)` }
		if (reach.rows.some(row => variables.every(variable => stateIn(row.states, variable) !== undefined && lifecycleCompiledName(stateIn(row.states, variable)!) === inputs[variable.name]))) continue
		const options = combinationsOf(lifecycleId, variables, reach)
		const reason = `the counterexample found is in a combination of states the Lifecycle ${shown} never reaches`
		return options.length > MAX_SNAPSHOT_COMBINATIONS ? { reason: `${reason}, and it has more than ${MAX_SNAPSHOT_COMBINATIONS} reachable combinations (D355)` } : { reason: `${reason} (D355)`, joint: options.length === 1 ? options[0] : { op: 'any', args: options } }
	}
	return undefined
}
