import { isRecord, jsonPointer, type Diagnostic } from '../../domain/validation'
import type { FileNativePersistence } from '../../persistence/file-native'
import {
	DECISION_TABLE_MAX_COMBINATIONS,
	isLifecycleCondition,
	validateDecisionTable,
	type DecisionTable,
	type DecisionTableHitPolicy,
	type DecisionTableWhen,
} from './decision-table'
import { readSemanticNode } from './nodes'
import { EMBEDDED_FIELDS } from './schema'

/**
 * 決策表的檢查器（P1-20；11 §8，D235、D241、D250）。輸入是已經通過寫入檢查（`decision-table.ts`）的表格，在條件 domain 的
 * 笛卡兒積上逐一判斷每個組合：
 *
 * - **完整性**：宣告不可能（`infeasible[]`）以外的組合，每個都要有規則回答；沒有的是缺口（`decision_table.gap`）。
 * - **重疊和矛盾**，依 hit policy 的意思判斷（D235 的三種 hit policy）：
 *   - unique：一個組合最多一條規則命中。命中多條、輸出相同是重疊（`decision_table.overlap`），輸出不同是矛盾
 *     （`decision_table.contradiction`）。
 *   - first：依順序取第一條命中的規則，重疊本來就是這個 policy 的寫法，不算診斷。
 *   - deny-overrides：命中的規則裡有給 deny 值的，就由那些規則決定，否則由全部命中的規則決定；決定的那組規則輸出不一致時是矛盾。
 * - **到不了的規則**（`decision_table.unreachable_rule`）：沒有任何可能的組合命中它（例如只命中宣告不可能的組合）。
 * - **不會生效的規則**（`decision_table.ineffective_rule`）：有命中的組合，但在這個 hit policy 下從來不是決定結果的規則
 *   （first 下永遠排在別的規則後面；deny-overrides 下每次都被 deny 規則蓋過）。
 * - **condition Rule 的 guard**（11 §8、D232）：`guards[]` 的每一筆，至少一個組合產生條件事件（決定的輸出值在 `values` 裡），
 *   也至少一個組合不產生（`decision_table.guard_never_occurs`、`decision_table.guard_always_occurs`）。缺口和決定的規則
 *   輸出不一致的組合兩邊都不算。
 *
 * 上面的結果都是 D241 的建議性診斷（`level: 'advisory'`）：不擋寫入和 merge，在交接範圍內列進 `readiness.advisory`。
 *
 * **引用 Lifecycle 的條件**（21 §2 的兩層解析，11 §2 的例外）：domain 由 {@link LifecycleDomainResolver} 取得。Lifecycle
 * 或 member 不存在、`when` 用了不存在的狀態，算目標不存在（`level: 'missing_target'`，D110：之後擋 merge 和 G2）；Lifecycle
 * 已軟刪除是 `deleted_target`（D110：merge 只警告），domain 照樣使用。有條件的 domain 解析不到時沒有笛卡兒積可算，只回報
 * D110 的診斷。解析出來的組合數超過 {@link DECISION_TABLE_MAX_COMBINATIONS} 時不做檢查，回報「檢查沒有完成」
 * （`decision_table.check_incomplete`，照 11 §7.2 檢查預算的做法；寫入時只算得到表格本身的 domain）。
 *
 * **接下來要接上的地方**：
 * - Lifecycle 資源（P1-17）提供真正的 {@link LifecycleDomainResolver}（composite 的 member、單一 FSM 省略 member），
 *   之前一律是 {@link NO_LIFECYCLES}；改名（P1-23）依 `renameConfig` 的 `changes` 改寫條件和 `when` 的值。
 * - 錨點（P1-18）把 `guards[].event` 對到這條 Rule 錨定的條件事件，並在「條件事件沒有 condition Rule」的整合層檢查裡，
 *   把帶 guard 的決策表算成那個事件的 condition Rule。
 * - 衍生索引和 `validate`（P1-04）把 `missing_target` 接進合併前限制、`deleted_target` 當警告；決策表條件也是結構性引用
 *   （21 §2），要進衍生索引和 Impact。交接（P1-16）把 `advisory` 列進 `readiness.advisory`，表格和檢查結果跟著 `items[]`。
 */

/** 檢查結果的等級：表格本身不合法（只會出現在繞過服務的檔案）、D110 的目標不存在和已軟刪除、D241 的建議性診斷。 */
export type DecisionTableFindingLevel = 'invalid' | 'missing_target' | 'deleted_target' | 'advisory'
export type DecisionTableFinding = Diagnostic & Readonly<{ level: DecisionTableFindingLevel }>

/** 條件引用的 Lifecycle（單一 FSM 時沒有 `member`）。 */
export type LifecycleConditionRef = Readonly<{ lifecycleId: string; member?: string }>
/** 解析的結果：找到時是那個 member 目前的全部狀態；Lifecycle 不存在或 member 不存在（21 §2 的兩層解析）。 */
export type LifecycleDomainResolution =
	| Readonly<{ status: 'found'; deleted: boolean; states: readonly string[] }>
	| Readonly<{ status: 'lifecycle_missing' }>
	| Readonly<{ status: 'member_missing' }>
export type LifecycleDomainResolver = (ref: LifecycleConditionRef) => LifecycleDomainResolution | Promise<LifecycleDomainResolution>

/** Lifecycle 資源（P1-17）出現之前的解析：一律不存在。 */
export const NO_LIFECYCLES: LifecycleDomainResolver = () => ({ status: 'lifecycle_missing' })

/** 一個條件組合：條件名稱 → 值。 */
export type DecisionTableCombination = Readonly<Record<string, string>>
export type DecisionTableRuleGroup = Readonly<{ rules: readonly string[]; combinations: readonly DecisionTableCombination[] }>
export type DecisionTableGuardResult = Readonly<{ index: number; event: string; occurs: number; absent: number; undetermined: number }>

export type DecisionTableAnalysis = Readonly<{
	hitPolicy: DecisionTableHitPolicy
	/** 笛卡兒積的組合數、其中宣告不可能的、可能的。 */
	combinations: Readonly<{ total: number; infeasible: number; feasible: number }>
	gaps: readonly DecisionTableCombination[]
	/** 依命中的規則分組（同一組規則重疊的組合放在一起）。 */
	overlaps: readonly DecisionTableRuleGroup[]
	contradictions: readonly DecisionTableRuleGroup[]
	unreachable: readonly string[]
	ineffective: readonly string[]
	guards: readonly DecisionTableGuardResult[]
}>

/** 一個診斷種類最多列出幾筆，其餘合成一筆 `decision_table.more_findings`。 */
export const DECISION_TABLE_FINDING_LIST_LIMIT = 100

/**
 * 在給定的 domain 上分析一張表（純函式）。`domains` 給每個條件的 domain（一般條件就是自己的 `domain`）；呼叫端負責讓組合數
 * 不超過上限。複雜度是 組合數 ×（規則數 + 不可能的組合數）× 條件數。
 */
export function analyzeDecisionTable(table: DecisionTable, domains: ReadonlyMap<string, readonly string[]>): DecisionTableAnalysis {
	const names = table.conditions.map(condition => condition.name)
	const values = names.map(name => domains.get(name) ?? [])
	const matcher = (when: DecisionTableWhen | undefined) => names.map((name) => {
		const entry = when?.[name]
		return entry === undefined ? undefined : new Set(typeof entry === 'string' ? [entry] : entry)
	})
	const rules = table.rules.map(rule => ({ rule, match: matcher(rule.when) }))
	const infeasible = (table.infeasible ?? []).map(item => matcher(item.when))
	const outputs = table.outputs.map(output => output.name)
	const deny = table.deny
	const isDeny = (then: Readonly<Record<string, string>>) => deny !== undefined && deny.values.includes(then[deny.output]!)
	const sameOutputs = (group: readonly typeof rules[number][]) => group.every(item => outputs.every(name => item.rule.then[name] === group[0]!.rule.then[name]))

	const hits = new Map(table.rules.map(rule => [rule.id, 0]))
	const effective = new Map(table.rules.map(rule => [rule.id, 0]))
	const guards = (table.guards ?? []).map((guard, index) => ({ index, event: guard.event, occurs: 0, absent: 0, undetermined: 0 }))
	const gaps: DecisionTableCombination[] = []
	const overlaps = new Map<string, { rules: string[]; combinations: DecisionTableCombination[] }>()
	const contradictions = new Map<string, { rules: string[]; combinations: DecisionTableCombination[] }>()
	const group = (into: typeof overlaps, ids: string[], combination: DecisionTableCombination) => {
		const key = ids.join('\u0000')
		let entry = into.get(key)
		if (!entry) into.set(key, entry = { rules: ids, combinations: [] })
		entry.combinations.push(combination)
	}
	let total = 0
	let infeasibleCount = 0

	const current = names.map(() => '')
	const matches = (match: readonly (ReadonlySet<string> | undefined)[]) => match.every((set, index) => set === undefined || set.has(current[index]!))
	const combination = (): DecisionTableCombination => Object.fromEntries(names.map((name, index) => [name, current[index]!]))
	const visit = () => {
		total += 1
		if (infeasible.some(matches)) {
			infeasibleCount += 1
			return
		}
		const hit = rules.filter(item => matches(item.match))
		for (const item of hit) hits.set(item.rule.id, hits.get(item.rule.id)! + 1)
		if (hit.length === 0) {
			gaps.push(combination())
			return
		}
		let chosen = hit
		if (table.hitPolicy === 'first') chosen = [hit[0]!]
		else if (table.hitPolicy === 'deny-overrides') {
			const denying = hit.filter(item => isDeny(item.rule.then))
			if (denying.length > 0) chosen = denying
		}
		if (chosen.length > 1) {
			const ids = chosen.map(item => item.rule.id)
			if (!sameOutputs(chosen)) group(contradictions, ids, combination())
			else if (table.hitPolicy === 'unique') group(overlaps, ids, combination())
		}
		for (const item of chosen) effective.set(item.rule.id, effective.get(item.rule.id)! + 1)
		for (const result of guards) {
			const guard = table.guards![result.index]!
			const produced = chosen.map(item => guard.values.includes(item.rule.then[guard.output]!))
			if (produced.every(Boolean)) result.occurs += 1
			else if (produced.some(Boolean)) result.undetermined += 1
			else result.absent += 1
		}
	}
	// 依條件的順序逐一列舉組合（里程表）；沒有條件時只有一個空的組合。
	const walk = (depth: number) => {
		if (depth === names.length) return visit()
		for (const value of values[depth]!) {
			current[depth] = value
			walk(depth + 1)
		}
	}
	walk(0)

	return {
		hitPolicy: table.hitPolicy,
		combinations: { total, infeasible: infeasibleCount, feasible: total - infeasibleCount },
		gaps,
		overlaps: [...overlaps.values()],
		contradictions: [...contradictions.values()],
		unreachable: table.rules.filter(rule => hits.get(rule.id) === 0).map(rule => rule.id),
		ineffective: table.rules.filter(rule => hits.get(rule.id)! > 0 && effective.get(rule.id) === 0).map(rule => rule.id),
		guards,
	}
}

export type DecisionTableCheck = Readonly<{
	findings: readonly DecisionTableFinding[]
	/** 有條件的 domain 解析不到，或組合數超過上限時沒有分析。 */
	analysis?: DecisionTableAnalysis
}>

/**
 * 檢查一張（已經通過寫入檢查的）表：解析引用 Lifecycle 的條件、分析、轉成診斷。`at` 是表格的 JSON pointer（診斷的位置在它
 * 底下，預設是表格本身）。
 */
export async function checkDecisionTable(table: DecisionTable, resolve: LifecycleDomainResolver = NO_LIFECYCLES, at = ''): Promise<DecisionTableCheck> {
	const findings: DecisionTableFinding[] = []
	const add = (level: DecisionTableFindingLevel, code: string, path: string, message: string) => findings.push({ level, code, path, message })
	const domains = new Map<string, readonly string[]>()
	let resolved = true
	for (const [index, condition] of table.conditions.entries()) {
		const path = jsonPointer(jsonPointer(at, 'conditions'), index)
		if (!isLifecycleCondition(condition)) {
			domains.set(condition.name, condition.domain)
			continue
		}
		const ref: LifecycleConditionRef = condition.member === undefined ? { lifecycleId: condition.lifecycleId } : { lifecycleId: condition.lifecycleId, member: condition.member }
		const result = await resolve(ref)
		if (result.status === 'lifecycle_missing') {
			add('missing_target', 'decision_table.lifecycle_missing', path, `The condition ${condition.name} names the Lifecycle ${condition.lifecycleId}, which does not exist (D110).`)
			resolved = false
		}
		else if (result.status === 'member_missing') {
			add('missing_target', 'decision_table.lifecycle_missing', path, condition.member === undefined
				? `The condition ${condition.name} names the Lifecycle ${condition.lifecycleId} without a member, but that Lifecycle has members; name one (11 §8, D110).`
				: `The condition ${condition.name} names the member ${condition.member}, which the Lifecycle ${condition.lifecycleId} does not have (D110).`)
			resolved = false
		}
		else {
			if (result.deleted) add('deleted_target', 'decision_table.lifecycle_deleted', path, `The condition ${condition.name} names the Lifecycle ${condition.lifecycleId}, which is deleted (D110).`)
			domains.set(condition.name, result.states)
		}
	}
	// `when` 裡引用 Lifecycle 的值要是那個 member 目前的狀態；不是的算目標不存在（21 §2、D110）。
	const lifecycleConditions = new Set(table.conditions.filter(isLifecycleCondition).map(condition => condition.name))
	const states = (when: DecisionTableWhen | undefined, path: string) => {
		for (const [name, entry] of Object.entries(when ?? {})) {
			const domain = lifecycleConditions.has(name) ? domains.get(name) : undefined
			if (!domain) continue
			for (const [index, value] of (typeof entry === 'string' ? [entry] : entry).entries()) {
				if (!domain.includes(value))
					add('missing_target', 'decision_table.state_missing', typeof entry === 'string' ? jsonPointer(path, name) : jsonPointer(jsonPointer(path, name), index), `${value} is not a state of the Lifecycle that the condition ${name} names (D110).`)
			}
		}
	}
	for (const [index, item] of (table.infeasible ?? []).entries()) states(item.when, jsonPointer(jsonPointer(jsonPointer(at, 'infeasible'), index), 'when'))
	for (const [index, rule] of table.rules.entries()) states(rule.when, jsonPointer(jsonPointer(jsonPointer(at, 'rules'), index), 'when'))
	if (!resolved) return { findings }

	const total = table.conditions.reduce((product, condition) => product * domains.get(condition.name)!.length, 1)
	if (total > DECISION_TABLE_MAX_COMBINATIONS) {
		add('advisory', 'decision_table.check_incomplete', jsonPointer(at, 'conditions'), `With the Lifecycle's current states the conditions make ${total} combinations, more than the ${DECISION_TABLE_MAX_COMBINATIONS} the checker examines; the table was not checked (11 §7.2, §8).`)
		return { findings }
	}
	const analysis = analyzeDecisionTable(table, domains)
	findings.push(...analysisFindings(table, analysis, at))
	return { findings, analysis }
}

/** 把分析結果轉成 D241 的建議性診斷；同一種類超過 {@link DECISION_TABLE_FINDING_LIST_LIMIT} 筆時，其餘合成一筆。 */
export function analysisFindings(table: DecisionTable, analysis: DecisionTableAnalysis, at = ''): readonly DecisionTableFinding[] {
	const findings: DecisionTableFinding[] = []
	const rulePath = (id: string) => jsonPointer(jsonPointer(at, 'rules'), table.rules.findIndex(rule => rule.id === id))
	const limited = <Item>(code: string, items: readonly Item[], make: (item: Item) => Readonly<{ path: string; message: string }>) => {
		for (const item of items.slice(0, DECISION_TABLE_FINDING_LIST_LIMIT)) findings.push({ level: 'advisory', code, ...make(item) })
		if (items.length > DECISION_TABLE_FINDING_LIST_LIMIT)
			findings.push({ level: 'advisory', code: 'decision_table.more_findings', path: jsonPointer(at, 'rules'), message: `${items.length - DECISION_TABLE_FINDING_LIST_LIMIT} more ${code} findings are not listed.` })
	}
	limited('decision_table.gap', analysis.gaps, combination => ({ path: jsonPointer(at, 'rules'), message: `No rule answers ${describe(combination)} (11 §8).` }))
	limited('decision_table.overlap', analysis.overlaps, group => ({ path: rulePath(group.rules[0]!), message: `The rules ${group.rules.join(', ')} all answer ${count(group.combinations)} with the same outputs; a unique table answers each combination with one rule.` }))
	limited('decision_table.contradiction', analysis.contradictions, group => ({ path: rulePath(group.rules[0]!), message: `The rules ${group.rules.join(', ')} give different outputs for ${count(group.combinations)} under the ${analysis.hitPolicy} hit policy.` }))
	for (const id of analysis.unreachable) findings.push({ level: 'advisory', code: 'decision_table.unreachable_rule', path: rulePath(id), message: `The rule ${id} matches no possible combination (11 §8).` })
	for (const id of analysis.ineffective) findings.push({ level: 'advisory', code: 'decision_table.ineffective_rule', path: rulePath(id), message: `The rule ${id} matches combinations but never decides the result under the ${analysis.hitPolicy} hit policy (11 §8).` })
	for (const guard of analysis.guards) {
		const path = jsonPointer(jsonPointer(at, 'guards'), guard.index)
		if (guard.occurs === 0) findings.push({ level: 'advisory', code: 'decision_table.guard_never_occurs', path, message: `No combination produces the conditional event ${guard.event}; the table must have combinations where it happens and where it does not (11 §8, D235).` })
		if (guard.absent === 0) findings.push({ level: 'advisory', code: 'decision_table.guard_always_occurs', path, message: `Every decided combination produces the conditional event ${guard.event}; the table must have combinations where it happens and where it does not (11 §8, D235).` })
	}
	return findings
}

function describe(combination: DecisionTableCombination): string {
	const parts = Object.entries(combination).map(([name, value]) => `${name}=${value}`)
	return parts.length > 0 ? parts.join(', ') : 'the only combination'
}

function count(combinations: readonly DecisionTableCombination[]): string {
	const shown = combinations.slice(0, 3).map(describe).join('; ')
	return combinations.length > 3 ? `${combinations.length} combinations (${shown}; …)` : shown
}

// ---- 節點的讀取路徑 ----

export type NodeDecisionTableReport = Readonly<{
	nodeId: string
	nodeKind: 'rule' | 'clause'
	/** 位置相對於 Rule 或 Clause（`/decisionTable/...`）。 */
	findings: readonly DecisionTableFinding[]
	analysis?: DecisionTableAnalysis
}>

/**
 * 讀一個 Feature 或 Contract，檢查它的 Rule、Clause 裡的決策表（依節點分開回報，D247 的節點粒度）。不存在時是 `undefined`；
 * 已軟刪除的 Rule、Clause 預設不檢查（D252，和讀取一致）。檔案被繞過服務改壞時，那張表回報 `invalid`，不做分析。
 * 第 1 階段還沒有衍生索引和 `readiness`（P1-04、P1-16），這是它們之前取得檢查結果的地方。
 */
export async function readDecisionTableReports(engine: FileNativePersistence, kind: 'feature' | 'contract', id: string, options: Readonly<{ lifecycles?: LifecycleDomainResolver; includeDeletedNodes?: boolean }> = {}): Promise<readonly NodeDecisionTableReport[] | undefined> {
	const node = await readSemanticNode(engine, kind, id, { includeDeletedNodes: options.includeDeletedNodes === true })
	if (!node) return undefined
	const field = EMBEDDED_FIELDS[kind]!
	const nodeKind = kind === 'feature' ? 'rule' : 'clause'
	const reports: NodeDecisionTableReport[] = []
	const items = (node.data as Record<string, unknown>)[field]
	for (const item of Array.isArray(items) ? items : []) {
		if (!isRecord(item) || typeof item.id !== 'string' || !Object.hasOwn(item, 'decisionTable')) continue
		const invalid = validateDecisionTable(item.decisionTable, '/decisionTable')
		if (invalid.length > 0) {
			reports.push({ nodeId: item.id, nodeKind, findings: invalid.map(diagnostic => ({ ...diagnostic, level: 'invalid' as const })) })
			continue
		}
		const check = await checkDecisionTable(item.decisionTable as DecisionTable, options.lifecycles ?? NO_LIFECYCLES, '/decisionTable')
		reports.push({ nodeId: item.id, nodeKind, ...check })
	}
	return reports
}
