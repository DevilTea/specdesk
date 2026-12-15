import { getLifecycleEnabledEventTable, verifyLifecycleAssertions, type LifecycleAssertionReport, type LifecycleAssertionResult, type LifecycleSnapshot } from 'bedrock/lifecycle'

import { canonicalJsonStringify } from '../../domain/canonical-json'
import { canonical, shift } from './boundary-coverage'
import { checkDecisionTable, type DecisionTableAnalysisView, type LifecycleDomainResolver, type ResolvedColumn } from './decision-table-check'
import type { StoredRegion } from './decision-table-compile'
import { compareDecimals, isDecimalString, latticeScale, localDefinitionTypes, validateDecisionTable, type StoredCell, type StoredCondition, type StoredDecisionTable, type StoredValue } from './decision-table'
import { guardsOfLifecycle } from './examples-check'
import type { ExpressionWorld, WorldDecisionTable } from './expression-world'
import { snapshotStateKeys } from './lifecycle'
import { assertionElement, assertionFailure, checkLifecycle, defineLifecycleModel, LIFECYCLE_ASSERTION_LIMITS, type LifecycleFinding } from './lifecycle-check'
import { lifecycleCompiledName } from './lifecycle-elements'
import { lifecycleModelOf, type LifecycleStateRef } from './lifecycle-model'

/**
 * guard 抽象（W-05，11 §7.4〔共識：D396、D405〕）：Lifecycle 原本的分析把條件事件當成環境的自由選擇（D263）；這一層在模型外面，照決策表的 guard
 * 判斷條件事件能不能發生，再重跑 assertion。Lifecycle 的撰寫格式和 `bedrock/lifecycle` 的模型不改，資料不進模型（D396）。
 *
 * **變數和值**〔推得：D405 的假設「用到的值在整條路徑上不變」〕：guard 所在的表的輸入欄依來源合成變數（同一個名詞、公式、Predicate，或另一份
 * Lifecycle 的同一個 member，在每張表都是同一個變數）。讀這份 Lifecycle 自己狀態的欄不是變數，在每個快照上讀那時的狀態。每個變數只取能分出差別的值：
 * 表的區域（可能的區域、每個 guard 產生和不產生事件的區域）在那個變數上的條件把值分成幾類，每一類取最小的代表值（數值的候選是每個端點和它前後一格、
 * 型別的上下限）。公式和 Predicate 當成獨立的值，不追它們讀的名詞〔推得：D405，實作細節〕。
 *
 * **一個組合**：每個變數取一類的代表值。不讀這份 Lifecycle 狀態的表，組合落在可能的區域之外（`infeasible` 排除的部分）時整個組合不可能，不算。
 * 在一個快照上，條件事件的某個 guard 落在「不產生」的區域時那條邊不存在；落在「產生」的區域、或表沒有決定（缺口、矛盾、不可能）時照原本的分析
 * 保留〔推得：D405，沒有決定時不推論〕。同一組被拿掉的邊只檢查一次。
 *
 * **結果**（D405）：
 * - assertion 的結論在所有組合上合起來看：invariant、transition、recoverability、response 在某個組合上不成立就是不成立（附上那個組合的值和
 *   witness）；reachability 在某個組合上成立就成立。巢狀宣告（`defs`）的 assertion 不在根的事件上，照原本的結果〔推得：D405〕。
 * - 原本 FAIL、加上 guard 之後每個組合都成立：改列資訊，寫明假設。
 * - 原本 FAIL、加上 guard 之後仍然不成立：照原本的種類（必要的是已知矛盾，D265），附上反例的值。
 * - 原本成立、加上 guard 之後不成立：一樣是 `lifecycle.assertion_failed`，必要的是已知矛盾、探索性的是資訊，附上反例的值。
 * - 原本走得到、每個組合都走不到的狀態：`lifecycle.state_unreachable_under_guards`，未完成。衍生路徑保留，{@link GuardAbstraction.pathUnreachable} 標出
 *   每個組合都走不完的路徑。
 * - 每一筆都附上假設 {@link GUARD_ABSTRACTION_ASSUMPTION}；交接的 Lifecycle 假設也加上這一句（`applied`）。
 * - 組合超過 {@link GUARD_COMBINATION_LIMIT}、guard 的表不能分析（編譯不過、分析沒有完成）、或用完 {@link GUARD_ABSTRACTION_MAX_WORK}：
 *   `lifecycle.guard_check_incomplete`，檢查沒有完成，寫出查了幾組、共幾組；原本的分析結果照舊。
 */

/** guard 抽象的假設（11 §7.4「條件照決策表判斷，用到的值在整條路徑上不變」〔共識：D405〕）。 */
export const GUARD_ABSTRACTION_ASSUMPTION = 'Condition events follow their decision-table guards, and the values the guards read stay the same along the whole path.'

/**
 * 組合的上限（D405 第 4 點、D414）：4096，owner 在 2026-12-15 看過量測後確認（數字在 11 §7.4）。超過時是檢查沒有完成；不同的「被拿掉的邊」
 * 很多時，先擋住的是 {@link GUARD_ABSTRACTION_MAX_WORK}。
 */
export const GUARD_COMBINATION_LIMIT = 4096

/** 一份 Lifecycle 的 guard 抽象共用的工作量（assertion 檢查的 work 加上區域的比對）。和 `verifyLifecycleAssertions` 的上限同一個數量級。 */
export const GUARD_ABSTRACTION_MAX_WORK = 2_000_000

export type GuardAbstraction = Readonly<{
	/** guard 抽象有沒有完成：沒有完成時 `findings` 是原本的結果加上「檢查沒有完成」。 */
	applied: boolean
	/** 取代 `checkLifecycle(data).findings` 的建議性結果（`advisory`）。 */
	findings: readonly LifecycleFinding[]
	/** 每個組合都走不完的事件序列（編譯名稱）。沒有完成時一律 false。 */
	pathUnreachable: (events: readonly string[]) => boolean
	/** 每個 assertion（編譯結果的路徑以 `/` 連接）在 guard 之下的結論。 */
	assertions: ReadonlyMap<string, 'pass' | 'fail'>
}>

export type GuardAbstractionContext = Readonly<{ world: ExpressionWorld; lifecycles: LifecycleDomainResolver }>

type Variable = { key: string; display: string; label: (value: StoredValue) => string; type: ResolvedColumn['type']; conditions: StoredCell[]; classes?: readonly StoredValue[] }
type GuardTable = Readonly<{ table: WorldDecisionTable; analysis: DecisionTableAnalysisView; columns: readonly ResolvedColumn[]; members: ReadonlyMap<string, readonly string[] | undefined>; readsSelf: boolean; variables: ReadonlyMap<string, string> }>
type Guard = Readonly<{ event: string; table: GuardTable; index: number }>
type Row = Readonly<{ snapshot: LifecycleSnapshot; states: readonly LifecycleStateRef[]; keys: readonly string[]; transitions: readonly Readonly<{ event: string; target: number }>[] }>
type Checked = { report: LifecycleAssertionReport; reachable: ReadonlySet<number>; disallowed: ReadonlySet<string>; values: readonly StoredValue[] }

const cache = new WeakMap<ExpressionWorld, Map<string, Promise<GuardAbstraction>>>()

/** 一份 Lifecycle 的 guard 抽象（每個世界、每份 Lifecycle 算一次）。 */
export function guardAbstraction(lifecycleId: string, data: unknown, context: GuardAbstractionContext): Promise<GuardAbstraction> {
	let perWorld = cache.get(context.world)
	if (!perWorld) cache.set(context.world, perWorld = new Map())
	let found = perWorld.get(lifecycleId)
	if (!found) perWorld.set(lifecycleId, found = compute(lifecycleId, data, context))
	return found
}

const unchanged = (findings: readonly LifecycleFinding[]): GuardAbstraction => ({ applied: false, findings, pathUnreachable: () => false, assertions: new Map() })

/** 沒有 guard 的 Lifecycle：原本的結果只在有人讀 `findings` 時才檢查（覆蓋只看 `applied`，不必再檢查一次，P1-15 的快取）。 */
function withoutGuards(data: unknown): GuardAbstraction {
	let findings: readonly LifecycleFinding[] | undefined
	return { applied: false, get findings() { return findings ??= advisoryOf(data) }, pathUnreachable: () => false, assertions: new Map() }
}

const advisoryOf = (data: unknown): readonly LifecycleFinding[] => checkLifecycle(data).findings.filter(finding => finding.level === 'advisory')

async function compute(lifecycleId: string, data: unknown, context: GuardAbstractionContext): Promise<GuardAbstraction> {
	const model = lifecycleModelOf(data)
	const entries = model ? guardsOfLifecycle(lifecycleId, context.world).filter(entry => model.publicEvents.has(entry.event)) : []
	if (!model || entries.length === 0) return withoutGuards(data)
	const check = checkLifecycle(data)
	const advisory = check.findings.filter(finding => finding.level === 'advisory')
	if (check.status !== 'complete' || !check.assertions) return unchanged(advisory)
	const root = model.compiled.locateConfigPath([]).pointer
	const incomplete = (message: string): GuardAbstraction => unchanged([...advisory, { code: 'lifecycle.guard_check_incomplete', path: root, message: model.compiled.message(`${message}; the analysis without guards stands (11 §7.4, D405).`), level: 'advisory', kind: 'checkIncomplete' }])

	// guard 所在的表：分析不了時整個抽象不做。
	const tables = new Map<string, GuardTable>()
	const variables = new Map<string, Variable>()
	for (const entry of entries) {
		if (tables.has(entry.table.id)) continue
		const analyzed = await analyzeTable(entry.table, context)
		if (!analyzed) return incomplete(`The guard check under decision-table guards did not run: the decision table ${entry.table.key} that guards a condition event cannot be analyzed (validate reports why)`)
		const inputs = (Array.isArray(entry.table.table.inputs) ? entry.table.table.inputs : []) as unknown as readonly Readonly<{ id: string; source: Readonly<{ member?: readonly string[] }> }>[]
		const sources = new Map(inputs.map(column => [column.id, column.source]))
		const members = new Map<string, readonly string[] | undefined>()
		const tableVariables = new Map<string, string>()
		const regions = [analyzed.analysis.possible ?? [], ...(analyzed.analysis.guards ?? []).flatMap(guard => [guard.occurs, guard.absent])]
		for (const column of analyzed.columns) {
			const member = sources.get(column.id)?.member
			if (column.kind === 'lifecycle' && column.target === lifecycleId) {
				members.set(column.id, member)
				continue
			}
			const key = `${column.kind}\u0000${column.target}${column.kind === 'lifecycle' ? `\u0000${(member ?? []).join('.')}` : ''}`
			tableVariables.set(column.id, key)
			let variable = variables.get(key)
			if (!variable) variables.set(key, variable = { key, display: column.display, label: column.label, type: column.type, conditions: [] })
			for (const region of regions) for (const box of region) if (Object.hasOwn(box, column.id)) variable.conditions.push(box[column.id]!)
		}
		tables.set(entry.table.id, { table: entry.table, analysis: analyzed.analysis, columns: analyzed.columns, members, readsSelf: members.size > 0, variables: tableVariables })
	}
	const guards: Guard[] = []
	for (const entry of entries) {
		const table = tables.get(entry.table.id)!
		const index = (Array.isArray(entry.table.table.guards) ? entry.table.table.guards : []).findIndex(item => isGuard(item, entry.event, entry.guard.output))
		if (index >= 0) guards.push({ event: lifecycleCompiledName(entry.event), table, index })
	}

	const ordered = [...variables.values()].sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
	let total = 1
	for (const variable of ordered) {
		variable.classes = classesOf(variable)
		total *= variable.classes.length
	}
	if (total > GUARD_COMBINATION_LIMIT) return incomplete(`The guard check under decision-table guards did not run: the guards read ${ordered.length} value(s) with ${total} combinations, over the limit of ${GUARD_COMBINATION_LIMIT} (checked 0 of ${total})`)

	// 可用事件表：快照的索引、葉子狀態和邊。
	const definition = defineLifecycleModel(model.compiled.config)
	if (!definition.valid) return unchanged(advisory)
	const table = getLifecycleEnabledEventTable(definition, { analysis: LIFECYCLE_ASSERTION_LIMITS })
	if (table.status !== 'complete') return incomplete('The guard check under decision-table guards did not run: listing the reachable snapshots went over the check budget (checked 0 of ' + total + ')')
	const fsm = (definition.data as Readonly<{ kind?: unknown }>).kind === 'fsm'
	const index = new Map<string, number>()
	table.rows.forEach((row, at) => index.set(canonicalJsonStringify(row.snapshot), at))
	const rows: Row[] = table.rows.map((row) => {
		const keys = snapshotStateKeys(row.snapshot, fsm)
		return { snapshot: row.snapshot, keys, states: keys.flatMap(key => model.leafOfCompiledKey(key) ?? []), transitions: row.transitions.map(item => ({ event: item.event, target: index.get(canonicalJsonStringify(item.target))! })) }
	})
	const guarded = new Map<string, Guard[]>()
	for (const guard of guards) guarded.set(guard.event, [...(guarded.get(guard.event) ?? []), guard])

	let work = 0
	const checked = new Map<string, Checked>()
	const combinations: Checked[] = []
	const counts = ordered.map(variable => variable.classes!.length)
	const position = counts.map(() => 0)
	let done = 0
	for (let n = 0; n < total; n++) {
		// 每一組都先看工作量：掃過每個快照的邊也算工作量，只在遇到新的「被拿掉的邊」時才看會讓大模型跑過頭（D414）。
		if (work >= GUARD_ABSTRACTION_MAX_WORK) break
		if (n > 0) {
			for (let at = position.length - 1; at >= 0; at--) {
				if (++position[at]! < counts[at]!) break
				position[at] = 0
			}
		}
		const values = ordered.map((variable, at) => variable.classes![position[at]!]!)
		const point = new Map(ordered.map((variable, at) => [variable.key, values[at]!]))
		let feasible = true
		for (const guardTable of tables.values()) {
			if (guardTable.readsSelf) continue
			work += guardTable.analysis.possible?.length ?? 0
			if (!inRegion(guardTable.analysis.possible ?? [], tablePoint(guardTable, point, undefined))) feasible = false
		}
		if (!feasible) {
			done++
			continue
		}
		const disallowed = new Set<string>()
		rows.forEach((row, at) => {
			for (const transition of row.transitions) {
				for (const guard of guarded.get(transition.event) ?? []) {
					const result = guard.table.analysis.guards![guard.index]!
					work += Math.max(1, result.absent.length)
					if (inRegion(result.absent, tablePoint(guard.table, point, row.states))) {
						disallowed.add(edgeKey(at, transition.event))
						break
					}
				}
			}
		})
		const signature = [...disallowed].sort().join('\u0001')
		let found = checked.get(signature)
		if (!found) {
			if (work >= GUARD_ABSTRACTION_MAX_WORK) break
			const report = verifyLifecycleAssertions(definition, {
				analysis: { ...LIFECYCLE_ASSERTION_LIMITS, maxWork: GUARD_ABSTRACTION_MAX_WORK - work },
				allowTransition: ({ declaration, snapshot, event }) => declaration.length > 0 || !disallowed.has(edgeKey(index.get(canonicalJsonStringify(snapshot))!, event)),
			})
			work += report.statistics.work
			if (report.results.some(result => result.status === 'incomplete')) break
			found = { report, reachable: reachableRows(rows, disallowed), disallowed, values }
			checked.set(signature, found)
		}
		combinations.push({ ...found, values })
		done++
	}
	if (done < total) return incomplete(`The guard check under decision-table guards did not finish within its budget (checked ${done} of ${total} combinations)`)
	if (combinations.length === 0) return incomplete(`The guard check under decision-table guards did not run: no combination of values is possible in the decision tables that guard condition events (checked ${done} of ${total} combinations)`)

	const describeValues = (values: readonly StoredValue[]) => ordered.map((variable, at) => `${variable.display} = ${variable.label(values[at]!)}`).join(', ')
	const assumption = `Assumption: ${GUARD_ABSTRACTION_ASSUMPTION}`
	const findings = advisory.filter(finding => finding.code !== 'lifecycle.assertion_failed')
	const statuses = new Map<string, 'pass' | 'fail'>()
	const original = check.assertions.results
	for (const [at, result] of original.entries()) {
		if (result.status === 'incomplete') continue
		const nested = result.path[0] === 'defs'
		const under = nested ? undefined : underGuards(result, combinations.map(item => item.report.results[at]!), combinations)
		if (under) statuses.set(result.path.join('/'), under.status)
		const location = model.compiled.locateConfigPath(result.path)
		const element = location.element === undefined ? undefined : assertionElement(model, location.element)
		const necessary = element?.necessary === true
		const base = { path: location.pointer, level: 'advisory' as const, ...(location.element === undefined ? {} : { assertion: location.element }) }
		if (result.status === 'fail') {
			const message = assertionFailure(result)
			if (!under) findings.push({ ...base, code: 'lifecycle.assertion_failed', message: model.compiled.message(message), kind: necessary ? 'knownContradiction' : 'information' })
			else if (under.status === 'pass') findings.push({ ...base, code: 'lifecycle.assertion_failed', message: model.compiled.message(`${message} Under the decision-table guards no combination of values reaches this counterexample, so it is information. ${assumption} (11 §7.4, D405)`), kind: 'information' })
			else findings.push({ ...base, code: 'lifecycle.assertion_failed', message: model.compiled.message(`${message} Under the decision-table guards it still fails${under.values && ordered.length > 0 ? ` with ${describeValues(under.values)}` : ''}${under.witness ? `: ${under.witness}` : ''}. ${assumption} (11 §7.4, D405)`), kind: necessary ? 'knownContradiction' : 'information' })
		}
		else if (under?.status === 'fail') {
			findings.push({ ...base, code: 'lifecycle.assertion_failed', message: model.compiled.message(`The ${result.kind} assertion ${result.path.at(-1)} holds in the model but fails under the decision-table guards${under.values && ordered.length > 0 ? ` with ${describeValues(under.values)}` : ''}${under.witness ? `: ${under.witness}` : ''}. ${assumption} (11 §7.4, D405)`), kind: necessary ? 'knownContradiction' : 'information' })
		}
	}
	// 原本走得到、每個組合都走不到的狀態（D405：未完成）。
	const reached = new Set<string>()
	for (const item of combinations) for (const at of item.reachable) for (const key of rows[at]!.keys) reached.add(key)
	const states = new Set(rows.flatMap(row => row.keys))
	for (const key of [...states].sort()) {
		if (reached.has(key)) continue
		const ref = model.leafOfCompiledKey(key)
		findings.push({ code: 'lifecycle.state_unreachable_under_guards', path: (ref ? model.pointerOf(ref.state) : undefined) ?? root, message: model.compiled.message(`The state ${model.displayCompiledState(key)} is reachable in the model, but under the decision-table guards no combination of values reaches it. ${assumption} (11 §7.4, D405)`), level: 'advisory', kind: 'unfinished' })
	}
	const signatures = [...checked.values()]
	return {
		applied: true,
		findings,
		assertions: statuses,
		pathUnreachable: (events) => {
			const walk = (disallowed: ReadonlySet<string>) => {
				let at = 0
				for (const event of events) {
					const next = rows[at]!.transitions.find(item => item.event === event)
					if (!next || disallowed.has(edgeKey(at, event))) return false
					at = next.target
				}
				return true
			}
			return !signatures.some(item => walk(item.disallowed))
		},
	}
}

function isGuard(item: unknown, event: string, output: string): boolean {
	return typeof item === 'object' && item !== null && (item as { event?: unknown }).event === event && (item as { output?: unknown }).output === output
}

async function analyzeTable(table: WorldDecisionTable, context: GuardAbstractionContext): Promise<Readonly<{ analysis: DecisionTableAnalysisView; columns: readonly ResolvedColumn[] }> | undefined> {
	const rule = context.world.rule(table.rule)
	if (!rule || validateDecisionTable(table.table, '', localDefinitionTypes(rule.data.expression)).length > 0) return undefined
	const checked = await checkDecisionTable(table.table as unknown as StoredDecisionTable, { world: context.world, lifecycles: context.lifecycles, rule: table.rule }, '/decisionTable')
	if (!checked.compiled || checked.analysis?.status !== 'complete' || !checked.analysis.guards) return undefined
	return { analysis: checked.analysis, columns: checked.compiled.columns }
}

const edgeKey = (row: number, event: string) => `${row}\u0000${event}`

function tablePoint(table: GuardTable, point: ReadonlyMap<string, StoredValue>, states: readonly LifecycleStateRef[] | undefined): Readonly<{ values: ReadonlyMap<string, StoredValue | undefined>; numeric: ReadonlySet<string> }> {
	const values = new Map<string, StoredValue | undefined>()
	const numeric = new Set<string>()
	for (const column of table.columns) {
		if (isNumeric(column.type)) numeric.add(column.id)
		const variable = table.variables.get(column.id)
		if (variable !== undefined) values.set(column.id, point.get(variable))
		else if (states) values.set(column.id, states.find(state => sameMember(state.member, table.members.get(column.id)))?.state)
	}
	return { values, numeric }
}

function sameMember(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
	return (left ?? []).length === (right ?? []).length && (left ?? []).every((item, at) => item === right![at])
}

/** 點在不在區域裡；沒有值的欄（快照上找不到那個 member）不算在裡面。 */
function inRegion(region: StoredRegion, point: ReturnType<typeof tablePoint>): boolean {
	return region.some(box => Object.entries(box).every(([column, cell]) => {
		const value = point.values.get(column)
		return value !== undefined && cellHas(cell, value, point.numeric.has(column))
	}))
}

function cellHas(cell: StoredCell, value: StoredValue, numeric: boolean): boolean {
	return Array.isArray(cell) ? cell.some(item => conditionHas(item as StoredCondition, value, numeric)) : conditionHas(cell as StoredCondition, value, numeric)
}

function conditionHas(condition: StoredCondition, value: StoredValue, numeric: boolean): boolean {
	if (typeof condition === 'boolean') return condition === value
	if (typeof condition === 'string') return numeric && typeof value === 'string' && isDecimalString(condition) && isDecimalString(value) ? compareDecimals(value, condition) === 0 : condition === value
	if (typeof value !== 'string' || !isDecimalString(value)) return false
	return (condition.gt === undefined || compareDecimals(value, condition.gt) > 0)
		&& (condition.gte === undefined || compareDecimals(value, condition.gte) >= 0)
		&& (condition.lt === undefined || compareDecimals(value, condition.lt) < 0)
		&& (condition.lte === undefined || compareDecimals(value, condition.lte) <= 0)
}

function isNumeric(type: ResolvedColumn['type']): type is Extract<ResolvedColumn['type'], { type: 'integer' | 'decimal' | 'money' }> {
	return type.type === 'integer' || type.type === 'decimal' || type.type === 'money'
}

/** 一個變數能分出差別的值：候選值依它在每個條件裡的成立與否分類，每一類取最小的代表值。 */
function classesOf(variable: Variable): readonly StoredValue[] {
	const { type } = variable
	let candidates: StoredValue[]
	if (type.type === 'boolean') candidates = [false, true]
	else if (type.type === 'enum') candidates = type.values.map(item => item.id)
	else if (type.type === 'states') candidates = [...type.states]
	else {
		const scale = latticeScale(type)
		const points = new Set<string>()
		for (const cell of variable.conditions) {
			for (const condition of (Array.isArray(cell) ? cell : [cell]) as StoredCondition[]) {
				const ends = typeof condition === 'string' ? [condition] : typeof condition === 'object' ? [condition.gt, condition.gte, condition.lt, condition.lte].filter((end): end is string => end !== undefined) : []
				for (const end of ends) for (const step of [-1, 0, 1] as const) points.add(canonical(shift(end, step, scale)))
			}
		}
		if (type.min !== undefined) points.add(canonical(type.min))
		if (type.max !== undefined) points.add(canonical(type.max))
		if (points.size === 0) points.add(canonical(type.min ?? '0'))
		candidates = [...points]
			.filter(value => (type.min === undefined || compareDecimals(value, type.min) >= 0) && (type.max === undefined || compareDecimals(value, type.max) <= 0))
			.sort(compareDecimals)
	}
	const numeric = isNumeric(type)
	const seen = new Set<string>()
	const classes: StoredValue[] = []
	for (const value of candidates) {
		const signature = variable.conditions.map(cell => cellHas(cell, value, numeric) ? '1' : '0').join('')
		if (seen.has(signature)) continue
		seen.add(signature)
		classes.push(value)
	}
	return classes
}

function reachableRows(rows: readonly Row[], disallowed: ReadonlySet<string>): ReadonlySet<number> {
	const seen = new Set<number>([0])
	const queue = [0]
	for (const at of queue) {
		for (const transition of rows[at]!.transitions) {
			if (disallowed.has(edgeKey(at, transition.event)) || seen.has(transition.target)) continue
			seen.add(transition.target)
			queue.push(transition.target)
		}
	}
	return seen
}

/** 一個 assertion 在每個組合上的結果合起來（見檔頭）。 */
function underGuards(result: LifecycleAssertionResult, results: readonly LifecycleAssertionResult[], combinations: readonly Checked[]): Readonly<{ status: 'pass' | 'fail'; values?: readonly StoredValue[]; witness?: string }> {
	if (result.kind === 'reachability') {
		return results.some(item => item.status === 'pass') ? { status: 'pass' } : { status: 'fail' }
	}
	const at = results.findIndex(item => item.status === 'fail')
	if (at < 0) return { status: 'pass' }
	const failed = results[at]!
	const witness = failed.status === 'fail' && failed.witness ? `witness events [${failed.witness.events.join(', ')}]` : undefined
	return { status: 'fail', values: combinations[at]!.values, ...(witness ? { witness } : {}) }
}
