import { analyzeDecisionTable, defineDecisionTable, type DecisionTable, type DecisionTableRule, type DecisionTableType, type DecisionTableWhen } from 'bedrock/decision'

import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isRecord, type Diagnostic, type JsonObject } from '../../domain/validation'
import { anchorsOf, isOperationAnchor, type OperationAnchor } from './anchors'
import { columnSourceIdentity, validateDecisionTable, localDefinitionTypes, type StoredCell, type StoredDecisionTable, type StoredWhen } from './decision-table'
import { analysisView, compileForCheck, type LifecycleDomainResolver, type ResolvedColumn } from './decision-table-check'
import { bedrockType, compileCell, compiledName } from './decision-table-compile'
import type { ExpressionWorld } from './expression-world'
import type { StoredOutcome } from './operation'
import { decidingOperations, operationColumnOf, outcomeOutputsOf, rowOperations, validateOperationTable } from './operation-table'

/**
 * 一個操作的結果怎麼合成和它的檢查（建模擴充第 4 步第二部分；11 §7.4「操作的結果」、「建模擴充的新檢查」〔共識：D463、D472〕，D489 (2)，設計
 * research/modeling-extension §1.4）：
 *
 * - **合成**：錨在這個操作上的每條 `condition`、`permission` Rule 對一組輸入給出「通過」或某個失敗的結果。有任何一條給了失敗的結果時，操作的結果是其中在
 *   `outcomes` 順序最前面的；全部通過時是唯一的 `success`；好幾個 `success` 由輸出它們的決策表決定。事件不可用時改成 `whenUnavailable`（D463 (4)）在第 6 步。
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
 * | `operation.outcome_shadowed` | 未完成 | 有 Rule 給出，但給出它的每一組輸入都有更前面的失敗結果（合成後的表裡給它的列都不會生效） |
 * | `operation.success_undecided` | 未完成 | 好幾個 `success`，卻沒有一張決策表輸出其中兩個以上（位置是 `/outcomes`） |
 * | `operation.failures_overlap` | 資訊 | 兩條 Rule 對同一組輸入給出不同的失敗結果（照順序決定，不算矛盾；位置是後面的那個結果） |
 * | `operation.composition_check_incomplete` | 檢查沒有完成 | 決策表或合成後的表超過分析的預算（位置是 `/outcomes`）；這時不檢查被蓋掉的結果和重疊 |
 *
 * 「給出」看結構：實際上沒有刪除、錨點格式正確的 Rule 的錨點 `outcome`，或決策表適用這個操作的列輸出的結果。決策表有 validate 的 error、編譯不出來時，被蓋掉和
 * 重疊不檢查（那張表的 error 已經擋 merge）。操作已軟刪除時不檢查（和已刪除的 Rule 上的決策表一樣，D252）。讀的範圍是錨在這個操作上的 `condition`、
 * `permission` Rule 和它們的決策表讀到的定義（只看幾個資源的驗證照同一個範圍讀，`index-contributors.ts`）。
 */

export type CompositionFinding = Diagnostic & Readonly<{ level: 'advisory'; kind: DiagnosticKind; target?: string }>

/** 一種診斷最多列出幾筆（其餘不列；和決策表的上限相同的量級）。 */
const MAX_LISTED = 100

/** 合成時一條 Rule 的一個來源給出的一個結果的區域（以合成後的欄的 key 寫的方塊）。 */
type Piece = Readonly<{ rule: string; outcome: string; boxes: readonly StoredWhen[] }>

/** 合成後的一個欄：key 是來源的識別，型別是 bedrock 的型別，`display` 給訊息。 */
type ComposedColumn = { name: string; type: DecisionTableType; display: string }

export async function operationCompositionFindings(world: ExpressionWorld, operationId: string, lifecycles: LifecycleDomainResolver): Promise<readonly CompositionFinding[]> {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted) return []
	const outcomes = operation.outcomes
	if (outcomes.length === 0) return []
	const position = new Map(outcomes.map(outcome => [outcome.id, positionOf(operation.data, outcome.id)]))
	const order = new Map(outcomes.map((outcome, index) => [outcome.id, index]))
	const keyOf = (id: string) => outcomes.find(outcome => outcome.id === id)?.key ?? id
	const findings: CompositionFinding[] = []
	const add = (finding: Readonly<{ kind: DiagnosticKind; code: string; path: string; message: string; target?: string }>) => findings.push({ level: 'advisory', ...finding })

	// ---- 錨在這個操作上的 condition、permission Rule（實際上沒有刪除的）----
	const contributors: { rule: string; data: JsonObject; anchors: readonly (OperationAnchor & Readonly<{ index: number }>)[]; table?: StoredDecisionTable }[] = []
	/** 有結果的輸出、但表本身不合法的 Rule（繞過服務寫的檔案）：讀不出它給的結果，不檢查被蓋掉和重疊。 */
	let unchecked = false
	for (const rule of world.rules()) {
		if (world.ruleDeleted(rule.id)) continue
		const anchors = anchorsOf(rule.data).map((anchor, index) => ({ ...anchor, index })).filter((anchor): anchor is OperationAnchor & { index: number } => isOperationAnchor(anchor) && anchor.operationId === operationId && (anchor.kind === 'condition' || anchor.kind === 'permission'))
		if (anchors.length === 0) continue
		const table = rule.data.decisionTable
		const decides = outcomeOutputsOf(table).length > 0 && validateDecisionTable(table, '/decisionTable', localDefinitionTypes(rule.data.expression)).length === 0 && validateOperationTable(rule.data).length === 0
		if (!decides && outcomeOutputsOf(table).length > 0) unchecked = true
		contributors.push({ rule: rule.id, data: rule.data, anchors, ...(decides ? { table: table as unknown as StoredDecisionTable } : {}) })
	}

	// ---- 結構上給出的結果 ----
	const given = new Map<string, Set<string>>()
	const give = (outcome: string, rule: string) => given.set(outcome, new Set([...(given.get(outcome) ?? []), rule]))
	/** 一張決策表在這個操作上的列（規則）和輸出的結果。 */
	const tableRows = (table: StoredDecisionTable, anchors: unknown) => {
		const deciding = decidingOperations(anchors)
		const column = operationColumnOf(table)
		const output = outcomeOutputsOf(table)[0]!
		return table.rules.filter(row => rowOperations(row.when, column, deciding).includes(operationId)).map(row => ({ row, outcome: row.then[output] }))
	}
	const decidingSuccesses = new Set<string>()
	for (const contributor of contributors) {
		if (contributor.table) {
			const rows = tableRows(contributor.table, contributor.data.anchors)
			for (const { outcome } of rows) if (typeof outcome === 'string' && order.has(outcome)) give(outcome, contributor.rule)
			const successes = new Set(rows.flatMap(({ outcome }) => outcomes.some(item => item.id === outcome && item.kind === 'success') ? [outcome as string] : []))
			if (successes.size >= 2) decidingSuccesses.add(contributor.rule)
			continue
		}
		for (const anchor of contributor.anchors) if (anchor.outcome !== undefined && order.has(anchor.outcome)) give(anchor.outcome, contributor.rule)
	}
	const fromModel = new Set(outcomes.flatMap(outcome => (outcome.events ?? []).flatMap(event => event.whenUnavailable === undefined ? [] : [event.whenUnavailable])))
	for (const outcome of outcomes) {
		if (outcome.kind !== 'failure' || outcome.source === 'environment' || fromModel.has(outcome.id) || given.has(outcome.id)) continue
		add({ kind: 'unfinished', code: 'operation.outcome_not_given', path: `/outcomes/${position.get(outcome.id)}`, message: `No condition or permission Rule anchored on this operation gives the failure outcome ${outcome.key}, so the code ${outcome.code} is never returned; anchor a Rule with it, mark it source: "environment" when an outside system decides it, or remove it (11 §7.4, D463, D276).`, target: outcome.id })
	}
	const successes = outcomes.filter(outcome => outcome.kind === 'success')
	if (successes.length >= 2 && decidingSuccesses.size === 0)
		add({ kind: 'unfinished', code: 'operation.success_undecided', path: '/outcomes', message: `This operation has ${successes.length} success outcomes (${successes.map(outcome => outcome.key).join(', ')}), and no decision table decides which one: give a condition or permission Rule a decision table with an output of operation outcomes ({ outcome: true }) that outputs them (11 §7.3, §7.4, D463, D489).` })

	// ---- 合成後的表 ----
	const columns = new Map<string, ComposedColumn>()
	const column = (key: string, type: DecisionTableType, display: string) => {
		const found = columns.get(key)
		if (found) return found.name
		const made = { name: `c${columns.size}`, type, display }
		columns.set(key, made)
		return made.name
	}
	const pieces: Piece[] = []
	const infeasible: StoredWhen[] = []
	let incomplete: string | undefined
	for (const contributor of contributors) {
		if (!contributor.table) {
			for (const anchor of contributor.anchors) {
				if (anchor.outcome === undefined || !order.has(anchor.outcome)) continue
				// Predicate 是通過的條件（D489）：不成立時給 `outcome`；只有文字的錨點是自己的 boolean 欄（18 §2.1：各自獨立取值）。
				const name = anchor.predicate !== undefined
					? column(`predicate:${anchor.predicate}`, { type: 'boolean' }, world.definition(anchor.predicate)?.element.key ?? anchor.predicate)
					: column(`text:${contributor.rule}:${anchor.index}`, { type: 'boolean' }, `the text of the Rule ${contributor.rule}`)
				pieces.push({ rule: contributor.rule, outcome: anchor.outcome, boxes: [{ [name]: false }] })
			}
			continue
		}
		const check = await compileForCheck(contributor.table, { world, lifecycles, rule: contributor.rule }, '/decisionTable')
		if (!check.compiled) {
			if (check.findings.some(finding => finding.code === 'decision_table.check_incomplete')) incomplete ??= `the decision table of the Rule ${contributor.rule} is too large to check`
			else unchecked = true
			continue
		}
		const analyzed = analyzeDecisionTable(check.compiled.handle)
		if (!analyzed.success || analyzed.status !== 'complete') {
			incomplete ??= `the decision table of the Rule ${contributor.rule} is too large for the box algebra budget`
			continue
		}
		const view = analysisView(analyzed, contributor.table)
		const opColumn = operationColumnOf(contributor.table)
		const resolved = new Map(check.compiled.columns.map(item => [item.id, item]))
		const source = new Map(contributor.table.inputs.map(item => [item.id, item.source]))
		/** 表的方塊換成合成後的欄：只留適用這個操作的（操作欄拿掉）。 */
		const mapBox = (box: StoredWhen): StoredWhen | undefined => {
			const out: Record<string, StoredCell> = {}
			for (const [id, cell] of Object.entries(box)) {
				if (id === opColumn) {
					if (!(Array.isArray(cell) ? cell : [cell]).includes(operationId)) return undefined
					continue
				}
				const info = resolved.get(id) as ResolvedColumn
				out[column(columnSourceIdentity(source.get(id)!), bedrockType(info.type), info.display)] = cell as StoredCell
			}
			return out
		}
		const output = outcomeOutputsOf(contributor.table)[0]!
		for (const group of view.outputs?.[output] ?? []) {
			const boxes = group.region.map(mapBox).filter((box): box is StoredWhen => box !== undefined)
			if (boxes.length === 0) continue
			for (const value of group.values) {
				const outcome = outcomes.find(item => item.id === value)
				if (!outcome) continue
				// 輸出成功的結果就是通過（D489 (2)）；只有好幾個 `success` 時才由表決定是哪一個。
				if (outcome.kind === 'success' && successes.length < 2) continue
				pieces.push({ rule: contributor.rule, outcome: outcome.id, boxes })
			}
		}
		for (const item of contributor.table.infeasible ?? []) {
			const box = mapBox(item.when)
			if (box) infeasible.push(box)
		}
	}
	if (incomplete !== undefined) {
		add({ kind: 'checkIncomplete', code: 'operation.composition_check_incomplete', path: '/outcomes', message: `The outcomes of this operation were not composed: ${incomplete}, so failure outcomes covered by earlier ones and Rules giving different failures were not checked (11 §7.4, D463).` })
		return findings
	}
	if (unchecked) return findings
	const failures = pieces.filter(piece => outcomes.find(item => item.id === piece.outcome)?.kind === 'failure').sort((left, right) => order.get(left.outcome)! - order.get(right.outcome)!)
	if (failures.length === 0) return findings
	const deciding = pieces.filter(piece => !failures.includes(piece)).sort((left, right) => order.get(left.outcome)! - order.get(right.outcome)!)
	const rules: { piece: Piece; rule: DecisionTableRule }[] = []
	const compileBox = (box: StoredWhen): DecisionTableWhen => Object.fromEntries(Object.entries(box).map(([name, cell]) => [name, compileCell(cell as StoredCell)]))
	for (const piece of [...failures, ...deciding]) for (const box of piece.boxes) rules.push({ piece, rule: { id: `r${rules.length}`, when: compileBox(box), then: { o: compiledName(piece.outcome) } } })
	if (successes.length === 1) rules.push({ piece: { rule: '', outcome: successes[0]!.id, boxes: [{}] }, rule: { id: `r${rules.length}`, then: { o: compiledName(successes[0]!.id) } } })
	const inputs: Record<string, DecisionTableType> = Object.fromEntries([...columns.values()].map(item => [item.name, item.type]))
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
	const composed = analyze({ ...base, hitPolicy: 'first', rules: rules.map(item => item.rule) })
	// 只有失敗的列、unique：兩條 Rule 對同一組輸入給出不同的失敗結果就是 unique 下的矛盾。
	const failureRules = rules.filter(item => failures.includes(item.piece))
	const overlaps = composed ? analyze({ ...base, hitPolicy: 'unique', rules: failureRules.map(item => item.rule) }) : undefined
	if (!composed || !overlaps) {
		add({ kind: 'checkIncomplete', code: 'operation.composition_check_incomplete', path: '/outcomes', message: 'The composed table of this operation\'s outcomes is too large for the box algebra budget, so failure outcomes covered by earlier ones and Rules giving different failures were not checked (11 §7.4, D463).' })
		return findings
	}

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
		if (!entry.matches || entry.decides) continue
		add({ kind: 'unfinished', code: 'operation.outcome_shadowed', path: `/outcomes/${position.get(outcome)}`, message: `The failure outcome ${keyOf(outcome)} is given by ${[...given.get(outcome) ?? []].join(', ')}, but every input that gives it gives a failure outcome listed before it, so ${keyOf(outcome)} is never returned; the earliest failure in outcomes wins (11 §7.4, D463). Each predicate and text-only anchor counts as an independent condition (18 §2.1).`, target: outcome })
	}

	// 兩條 Rule 給出不同的失敗結果：依結果的組合列一筆，位置是後面的那個結果。
	const pieceOf = new Map(failureRules.map(item => [item.rule.id, item.piece]))
	const pairs = new Map<string, { first: StoredOutcome; second: StoredOutcome; rules: Set<string> }>()
	for (const group of overlaps.contradictions) {
		const involved = group.rules.flatMap(id => pieceOf.get(id) ?? [])
		for (const left of involved) {
			for (const right of involved) {
				if (left.rule === right.rule || order.get(left.outcome)! >= order.get(right.outcome)!) continue
				const key = `${left.outcome}\u0000${right.outcome}`
				const entry = pairs.get(key) ?? { first: outcomes[order.get(left.outcome)!]!, second: outcomes[order.get(right.outcome)!]!, rules: new Set<string>() }
				entry.rules.add(left.rule).add(right.rule)
				pairs.set(key, entry)
			}
		}
	}
	for (const entry of [...pairs.values()].slice(0, MAX_LISTED)) {
		add({ kind: 'information', code: 'operation.failures_overlap', path: `/outcomes/${position.get(entry.second.id)}`, message: `The Rules ${[...entry.rules].sort().join(', ')} give the failure outcomes ${entry.first.key} and ${entry.second.key} for the same inputs; the operation returns ${entry.first.key}, the one listed first in outcomes. This is not a contradiction (11 §7.4, D463).`, target: entry.second.id })
	}
	return findings
}

/** 結果在 `outcomes` 裡的位置（格式不對的筆也算位置）。 */
function positionOf(data: JsonObject, id: string): number {
	const list = Array.isArray(data.outcomes) ? data.outcomes : []
	const found = list.findIndex(item => isRecord(item) && item.id === id)
	return found < 0 ? 0 : found
}
