import { jsonPointer, type Diagnostic } from '../../domain/validation'
import type { FileNativePersistence } from '../../persistence/file-native'
import {
	DECISION_TABLE_MAX_COMBINATIONS,
	exceedsCombinationCap,
	isLifecycleCondition,
	validateDecisionTable,
	type DecisionTable,
	type DecisionTableHitPolicy,
	type DecisionTableWhen,
} from './decision-table'
import { lifecycleDomainResolver } from './lifecycle-check'
import { readSemanticNode } from './nodes'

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
 * - **condition Rule 的 guard**（11 §8、D232）：`guards[]` 的每一筆，至少一個組合產生條件事件，也至少一個組合不產生
 *   （`decision_table.guard_never_occurs`、`decision_table.guard_always_occurs`）。只看 guard 指定的那個輸出：決定結果的
 *   規則在這個輸出上的值全部在 `values` 裡算產生，全部不在算不產生；一部分在、一部分不在（例如 unique 下兩條規則在這個
 *   輸出上給不同的值）和缺口兩邊都不算。其他輸出不一致不影響 guard。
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
 * - 真正的 {@link LifecycleDomainResolver} 是 Lifecycle 資源（P1-17）的 `lifecycleDomainResolver`（`lifecycle-check.ts`：member 路徑是
 *   member ID 陣列，根是 FSM 時省略；domain 是狀態元素的 ID，F-04b、D323），{@link readDecisionTableReport} 預設用它。
 * - 錨點（P1-18，`anchors.ts`）：`guards[].event` 要是同一條 Rule 的 condition 錨點的事件（寫入時拒絕，`validateGuardAnchors`），
 *   guard 的 Lifecycle 就是那個錨點的 Lifecycle；所以帶 guard 的決策表一定伴隨 condition 錨點，「條件事件沒有 condition Rule」
 *   的檢查只看錨點。
 * - 衍生索引和 `validate`（P1-04，`index-contributors.ts`）：`missing_target` 擋 merge、`deleted_target` 只警告、`advisory`
 *   不擋；決策表條件以結構性引用（`decisionTable.lifecycle`，21 §2）進衍生索引。交接（P1-16）把 `advisory` 列進
 *   `readiness.advisory`，表格和檢查結果跟著 `items[]`。
 */

/** 檢查結果的等級：表格本身不合法（只會出現在繞過服務的檔案）、D110 的目標不存在和已軟刪除、D241 的建議性診斷。 */
export type DecisionTableFindingLevel = 'invalid' | 'missing_target' | 'deleted_target' | 'advisory'
export type DecisionTableFinding = Diagnostic & Readonly<{ level: DecisionTableFindingLevel }>

/** 條件引用的 Lifecycle：`member` 是 member 路徑（member ID 陣列，根是 FSM 時沒有，11 §7.2）。 */
export type LifecycleConditionRef = Readonly<{ lifecycleId: string; member?: readonly string[] }>
/**
 * 解析的結果：找到時是那個 member 目前的全部狀態（狀態元素 ID，`label` 給訊息顯示狀態的 `key`）；Lifecycle 不存在或 member 不存在
 * （21 §2 的兩層解析，`member` 是顯示用的 member 路徑）。
 */
export type LifecycleDomainResolution =
	| Readonly<{ status: 'found'; deleted: boolean; states: readonly string[]; label?: (state: string) => string }>
	| Readonly<{ status: 'lifecycle_missing' }>
	/** `deleted`：Lifecycle 已軟刪除；這時 member、狀態不存在也只算「已軟刪除」（11 §7.4〔推得：D110〕）。 */
	| Readonly<{ status: 'member_missing'; deleted?: boolean; member?: string }>
export type LifecycleDomainResolver = (ref: LifecycleConditionRef) => LifecycleDomainResolution | Promise<LifecycleDomainResolution>

/** 一律不存在的解析（沒有 Lifecycle 可以讀時，例如只檢查表格本身的單元測試）。 */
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
 * 不超過 {@link DECISION_TABLE_MAX_COMBINATIONS}。
 *
 * 做法：先替每個條件的每個值算出一個位元遮罩（哪些規則、哪些不可能的組合在這個值上成立），再用里程表逐一列舉組合（不遞迴，
 * 條件再多也不會用完堆疊），每個組合把各條件的遮罩 AND 起來，就是命中的規則。成本的上限由寫入時的上限決定
 * （`decision-table.ts`）：組合數 × 條件數 ×（規則數 + 不可能的組合數）/ 32 次位元運算，加上每個組合列出命中的規則
 * （最多規則數）和每個 guard 的位元計數。上限全滿時大約是 10⁸ 次簡單運算，測試裡最大的表在一秒上下完成。
 */
export function analyzeDecisionTable(table: DecisionTable, domains: ReadonlyMap<string, readonly string[]>): DecisionTableAnalysis {
	const names = table.conditions.map(condition => condition.name)
	const values = names.map(name => domains.get(name) ?? [])
	const rules = table.rules
	const ruleWords = Math.ceil(rules.length / 32)
	const ruleMasks = conditionMasks(names, values, rules.map(rule => rule.when))
	const infeasibleList = table.infeasible ?? []
	const infeasibleWords = Math.ceil(infeasibleList.length / 32)
	const infeasibleMasks = conditionMasks(names, values, infeasibleList.map(item => item.when))

	const outputs = table.outputs.map(output => output.name)
	const signature = rules.map(rule => JSON.stringify(outputs.map(name => rule.then[name])))
	const deny = table.deny
	const isDeny = rules.map(rule => deny !== undefined && deny.values.includes(rule.then[deny.output]!))
	const denyMask = bitmask(ruleWords, isDeny)
	const guardList = table.guards ?? []
	const produces = guardList.map(guard => rules.map(rule => guard.values.includes(rule.then[guard.output]!)))
	const produceMasks = produces.map(flags => bitmask(ruleWords, flags))

	const hits = new Int32Array(rules.length)
	const effective = new Int32Array(rules.length)
	const guards = guardList.map((guard, index) => ({ index, event: guard.event, occurs: 0, absent: 0, undetermined: 0 }))
	const gaps: DecisionTableCombination[] = []
	const overlaps = new Map<string, { rules: string[]; combinations: DecisionTableCombination[] }>()
	const contradictions = new Map<string, { rules: string[]; combinations: DecisionTableCombination[] }>()
	let total = 0
	let infeasibleCount = 0

	const position = names.map(() => 0)
	const hitWords = new Uint32Array(ruleWords)
	const chosenWords = new Uint32Array(ruleWords)
	const infeasibleHit = new Uint32Array(infeasibleWords)
	const combination = (): DecisionTableCombination => Object.fromEntries(names.map((name, index) => [name, values[index]![position[index]!]!]))
	const group = (into: typeof overlaps, chosen: readonly number[]) => {
		const key = chosenWords.join(',')
		let entry = into.get(key)
		if (!entry) into.set(key, entry = { rules: chosen.map(index => rules[index]!.id), combinations: [] })
		entry.combinations.push(combination())
	}
	// 有條件的 domain 是空的就沒有任何組合；沒有條件時只有一個空的組合。
	let more = values.every(domain => domain.length > 0)
	while (more) {
		total += 1
		intersect(infeasibleHit, infeasibleMasks, position, infeasibleList.length)
		if (infeasibleHit.some(word => word !== 0)) infeasibleCount += 1
		else {
			intersect(hitWords, ruleMasks, position, rules.length)
			const hit = setBits(hitWords)
			for (const index of hit) hits[index]! += 1
			if (hit.length === 0) gaps.push(combination())
			else {
				let chosen = hit
				chosenWords.set(hitWords)
				if (table.hitPolicy === 'first') {
					chosen = [hit[0]!]
					chosenWords.fill(0)
					chosenWords[hit[0]! >>> 5] = (1 << (hit[0]! & 31)) >>> 0
				}
				else if (table.hitPolicy === 'deny-overrides') {
					const denying = hit.filter(index => isDeny[index])
					if (denying.length > 0) {
						chosen = denying
						for (let word = 0; word < ruleWords; word++) chosenWords[word] = (hitWords[word]! & denyMask[word]!) >>> 0
					}
				}
				if (chosen.length > 1) {
					if (chosen.some(index => signature[index] !== signature[chosen[0]!])) group(contradictions, chosen)
					else if (table.hitPolicy === 'unique') group(overlaps, chosen)
				}
				for (const index of chosen) effective[index]! += 1
				// guard 只看它指定的輸出：決定結果的規則在這個輸出上的值是否在 `values` 裡，用位元計數算有幾條。
				for (const [g, result] of guards.entries()) {
					let produced = 0
					for (let word = 0; word < ruleWords; word++) produced += popcount(chosenWords[word]! & produceMasks[g]![word]!)
					if (produced === chosen.length) result.occurs += 1
					else if (produced === 0) result.absent += 1
					else result.undetermined += 1
				}
			}
		}
		// 里程表：最後一個條件先進位。
		let depth = names.length - 1
		while (depth >= 0) {
			position[depth]! += 1
			if (position[depth]! < values[depth]!.length) break
			position[depth] = 0
			depth -= 1
		}
		more = depth >= 0
	}

	return {
		hitPolicy: table.hitPolicy,
		combinations: { total, infeasible: infeasibleCount, feasible: total - infeasibleCount },
		gaps,
		overlaps: [...overlaps.values()],
		contradictions: [...contradictions.values()],
		unreachable: rules.filter((_, index) => hits[index] === 0).map(rule => rule.id),
		ineffective: rules.filter((_, index) => hits[index]! > 0 && effective[index] === 0).map(rule => rule.id),
		guards,
	}
}

/** 每個條件的每個值一個遮罩：第 r 位是 1 代表第 r 筆（規則或不可能的組合）在這個值上成立（沒寫這個條件就是任何值）。 */
function conditionMasks(names: readonly string[], values: readonly (readonly string[])[], entries: readonly (DecisionTableWhen | undefined)[]): Uint32Array[][] {
	const words = Math.ceil(entries.length / 32)
	return names.map((name, condition) => {
		const sets = entries.map((when) => {
			const entry = when?.[name]
			return entry === undefined ? undefined : new Set(typeof entry === 'string' ? [entry] : entry)
		})
		return values[condition]!.map(value => bitmask(words, sets.map(set => set === undefined || set.has(value))))
	})
}

function bitmask(words: number, flags: readonly boolean[]): Uint32Array {
	const mask = new Uint32Array(words)
	for (const [index, flag] of flags.entries()) {
		if (flag) mask[index >>> 5] = (mask[index >>> 5]! | (1 << (index & 31))) >>> 0
	}
	return mask
}

/** 把目前組合各條件的遮罩 AND 起來；沒有條件時是全部 `count` 筆。 */
function intersect(into: Uint32Array, masks: readonly Uint32Array[][], position: readonly number[], count: number): void {
	for (let word = 0; word < into.length; word++) {
		const remaining = count - word * 32
		into[word] = remaining >= 32 ? 0xFFFFFFFF : ((1 << remaining) - 1) >>> 0
	}
	for (const [condition, byValue] of masks.entries()) {
		const mask = byValue[position[condition]!]!
		for (let word = 0; word < into.length; word++) into[word] = (into[word]! & mask[word]!) >>> 0
	}
}

/** 遮罩裡為 1 的位置，由小到大（也就是規則的順序）。 */
function setBits(words: Uint32Array): number[] {
	const result: number[] = []
	for (let word = 0; word < words.length; word++) {
		let bits = words[word]!
		while (bits !== 0) {
			const lowest = bits & -bits
			result.push(word * 32 + 31 - Math.clz32(lowest))
			bits = (bits ^ lowest) >>> 0
		}
	}
	return result
}

function popcount(value: number): number {
	let bits = value >>> 0
	bits -= (bits >>> 1) & 0x55555555
	bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333)
	return Math.imul((bits + (bits >>> 4)) & 0x0F0F0F0F, 0x01010101) >>> 24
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
	const deletedConditions = new Set<string>()
	/** 引用 Lifecycle 的條件的值怎麼顯示（狀態的 `key`）。 */
	const labels = new Map<string, (state: string) => string>()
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
		else if (result.status === 'member_missing' && result.deleted === true) {
			// 已軟刪除的 Lifecycle 裡找不到 member：整個 Lifecycle 已經刪除，只算「已軟刪除」（11 §7.4〔推得：D110〕）。
			add('deleted_target', 'decision_table.lifecycle_deleted', path, `The condition ${condition.name} names the Lifecycle ${condition.lifecycleId}, which is deleted${condition.member === undefined ? '' : ` (and has no member ${result.member ?? condition.member.join('.')})`} (D110).`)
			resolved = false
		}
		else if (result.status === 'member_missing') {
			add('missing_target', 'decision_table.member_missing', path, condition.member === undefined
				? `The condition ${condition.name} names the Lifecycle ${condition.lifecycleId} without a member path, but that Lifecycle's root is a composition; name the member path down to an FSM (11 §8, D110).`
				: `The condition ${condition.name} names the member path ${result.member ?? condition.member.join('.')}, which does not lead to an FSM of the Lifecycle ${condition.lifecycleId} (D110).`)
			resolved = false
		}
		else {
			if (result.deleted) {
				add('deleted_target', 'decision_table.lifecycle_deleted', path, `The condition ${condition.name} names the Lifecycle ${condition.lifecycleId}, which is deleted (D110).`)
				deletedConditions.add(condition.name)
			}
			domains.set(condition.name, result.states)
			if (result.label) labels.set(condition.name, result.label)
		}
	}
	// `when` 裡引用 Lifecycle 的值要是那個 member 目前的狀態；不是的算目標不存在（21 §2、D110）。Lifecycle 已軟刪除時只算「已軟刪除」
	// （11 §7.4〔推得：D110〕）。
	const lifecycleConditions = new Set(table.conditions.filter(isLifecycleCondition).map(condition => condition.name))
	const states = (when: DecisionTableWhen | undefined, path: string) => {
		for (const [name, entry] of Object.entries(when ?? {})) {
			const domain = lifecycleConditions.has(name) ? domains.get(name) : undefined
			if (!domain) continue
			const level = deletedConditions.has(name) ? 'deleted_target' : 'missing_target'
			for (const [index, value] of (typeof entry === 'string' ? [entry] : entry).entries()) {
				if (!domain.includes(value))
					add(level, 'decision_table.state_missing', typeof entry === 'string' ? jsonPointer(path, name) : jsonPointer(jsonPointer(path, name), index), `${labels.get(name)?.(value) ?? value} is not a state of the FSM that the condition ${name} names (D110).`)
			}
		}
	}
	for (const [index, item] of (table.infeasible ?? []).entries()) states(item.when, jsonPointer(jsonPointer(jsonPointer(at, 'infeasible'), index), 'when'))
	for (const [index, rule] of table.rules.entries()) states(rule.when, jsonPointer(jsonPointer(jsonPointer(at, 'rules'), index), 'when'))
	if (!resolved) return { findings }

	if (exceedsCombinationCap(table.conditions.map(condition => domains.get(condition.name)!.length))) {
		add('advisory', 'decision_table.check_incomplete', jsonPointer(at, 'conditions'), `With the Lifecycle's current states the conditions make more than the ${DECISION_TABLE_MAX_COMBINATIONS} combinations the checker examines; the table was not checked (11 §7.2, §8).`)
		return { findings }
	}
	const analysis = analyzeDecisionTable(table, domains)
	findings.push(...analysisFindings(table, analysis, at, (name, value) => labels.get(name)?.(value) ?? value))
	return { findings, analysis }
}

/** 把分析結果轉成 D241 的建議性診斷；同一種類超過 {@link DECISION_TABLE_FINDING_LIST_LIMIT} 筆時，其餘合成一筆。 */
export function analysisFindings(table: DecisionTable, analysis: DecisionTableAnalysis, at = '', label: (condition: string, value: string) => string = (_, value) => value): readonly DecisionTableFinding[] {
	const describe = (combination: DecisionTableCombination) => describeCombination(combination, label)
	const count = (combinations: readonly DecisionTableCombination[]) => countCombinations(combinations, label)
	const findings: DecisionTableFinding[] = []
	const ruleIndex = new Map(table.rules.map((rule, index) => [rule.id, index]))
	const rulePath = (id: string) => jsonPointer(jsonPointer(at, 'rules'), ruleIndex.get(id)!)
	const limited = <Item>(code: string, items: readonly Item[], make: (item: Item) => Readonly<{ path: string; message: string }>) => {
		for (const item of items.slice(0, DECISION_TABLE_FINDING_LIST_LIMIT)) findings.push({ level: 'advisory', code, ...make(item) })
		if (items.length > DECISION_TABLE_FINDING_LIST_LIMIT)
			findings.push({ level: 'advisory', code: 'decision_table.more_findings', path: jsonPointer(at, 'rules'), message: `${items.length - DECISION_TABLE_FINDING_LIST_LIMIT} more ${code} findings are not listed.` })
	}
	limited('decision_table.gap', analysis.gaps, combination => ({ path: jsonPointer(at, 'rules'), message: `No rule answers ${describe(combination)} (11 §8).` }))
	limited('decision_table.overlap', analysis.overlaps, group => ({ path: rulePath(group.rules[0]!), message: `The rules ${group.rules.join(', ')} all answer ${count(group.combinations)} with the same outputs; a unique table answers each combination with one rule.` }))
	limited('decision_table.contradiction', analysis.contradictions, group => ({ path: rulePath(group.rules[0]!), message: `The rules ${group.rules.join(', ')} give different outputs for ${count(group.combinations)} under the ${analysis.hitPolicy} hit policy.` }))
	limited('decision_table.unreachable_rule', analysis.unreachable, id => ({ path: rulePath(id), message: `The rule ${id} matches no possible combination (11 §8).` }))
	limited('decision_table.ineffective_rule', analysis.ineffective, id => ({ path: rulePath(id), message: `The rule ${id} matches combinations but never decides the result under the ${analysis.hitPolicy} hit policy (11 §8).` }))
	for (const guard of analysis.guards) {
		const path = jsonPointer(jsonPointer(at, 'guards'), guard.index)
		if (guard.occurs === 0) findings.push({ level: 'advisory', code: 'decision_table.guard_never_occurs', path, message: `No combination produces the conditional event ${guard.event}; the table must have combinations where it happens and where it does not (11 §8, D235).` })
		if (guard.absent === 0) findings.push({ level: 'advisory', code: 'decision_table.guard_always_occurs', path, message: `Every decided combination produces the conditional event ${guard.event}; the table must have combinations where it happens and where it does not (11 §8, D235).` })
	}
	return findings
}

/** 一個組合的顯示：引用 Lifecycle 的條件的值（狀態元素 ID）換成狀態的 `key`。 */
function describeCombination(combination: DecisionTableCombination, label: (condition: string, value: string) => string): string {
	const parts = Object.entries(combination).map(([name, value]) => `${name}=${label(name, value)}`)
	return parts.length > 0 ? parts.join(', ') : 'the only combination'
}

function countCombinations(combinations: readonly DecisionTableCombination[], label: (condition: string, value: string) => string): string {
	const shown = combinations.slice(0, 3).map(item => describeCombination(item, label)).join('; ')
	return combinations.length > 3 ? `${combinations.length} combinations (${shown}; …)` : shown
}

// ---- 節點的讀取路徑 ----

export type NodeDecisionTableReport = Readonly<{
	nodeId: string
	nodeKind: 'rule'
	/** 位置相對於 Rule（`/decisionTable/...`）。 */
	findings: readonly DecisionTableFinding[]
	analysis?: DecisionTableAnalysis
}>

/**
 * 讀一條 Rule，檢查它的決策表（D321 之後每條 Rule 一個檔案）。Rule 不存在時是 `undefined`，沒有決策表時是 `null`；已軟刪除的
 * Rule 照樣檢查（讀單一節點一律讀得到）。檔案被繞過服務改壞時回報 `invalid`，不做分析。整個 Workspace 的檢查結果（包括 D110 的
 * 等級、已刪除的 Rule 的降級）在 `validate`（P1-04，`index-contributors.ts`）；這裡是讀單一節點時附上的結果。
 */
export async function readDecisionTableReport(engine: FileNativePersistence, id: string, options: Readonly<{ lifecycles?: LifecycleDomainResolver }> = {}): Promise<NodeDecisionTableReport | null | undefined> {
	const node = await readSemanticNode(engine, 'rule', id)
	if (!node) return undefined
	if (!Object.hasOwn(node.data, 'decisionTable')) return null
	const table = (node.data as Record<string, unknown>).decisionTable
	const invalid = validateDecisionTable(table, '/decisionTable')
	if (invalid.length > 0) return { nodeId: id, nodeKind: 'rule', findings: invalid.map(diagnostic => ({ ...diagnostic, level: 'invalid' as const })) }
	const check = await checkDecisionTable(table as DecisionTable, options.lifecycles ?? lifecycleDomainResolver(engine), '/decisionTable')
	return { nodeId: id, nodeKind: 'rule', ...check }
}
