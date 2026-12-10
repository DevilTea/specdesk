import { compareDecisionTables, type DecisionTableOutcome } from 'bedrock/decision'

import { canonicalJsonStringify } from '../../domain/canonical-json'
import type { DerivedIndex } from '../derived-index/index'
import { localDefinitionTypes, validateDecisionTable, type StoredDecisionTable, type StoredValue } from './decision-table'
import { compileForCheck, describeBox, type CompiledDecisionTable } from './decision-table-check'
import { compiledName, storedRegion, storedValue } from './decision-table-compile'
import { indexLifecycleResolver, indexWorld } from './index-contributors'

/**
 * 決策表的行為差異（W-03e；21 §5「Impact 附上行為差異，不縮小範圍」〔推得：D243、D326〕，設計第三版 §4.2）：比較變更集前後同一條 Rule 的
 * 決策表（`bedrock/decision` 的 `compareDecisionTables`），列出結果不同的輸入區域。只是附加在 Impact 上的資訊：受影響的範圍照 D147、D330 算，
 * 不因為「行為沒有差異」而縮小（比照 D243 對 Lifecycle 行為差異的處理）。
 *
 * - 比較的對象：Impact 的出發點和受影響的 Rule 裡，base 或 head 有決策表的。兩邊都編譯得出來（`decision-table-check.ts` 的 `compileForCheck`，
 *   引用都解析得到、沒有 error）才比較；兩邊結果完全相同（`complete`、沒有差異）的不列。
 * - 欄或輸出不同（加減欄、來源的 enum 值或範圍改了）時 bedrock 不比較（`COMPARISON_INPUT_DOMAIN`、`COMPARISON_OUTPUT_DOMAIN`），列成
 *   `not_comparable`；其中一邊編譯不出來（新加、拿掉、有錯）時列成 `unavailable`。超過預算時 `incomplete`，差異只列出已經找到的。
 * - 區域和值照 head 的名稱顯示（欄的顯示名稱、enum 的傳輸值、狀態的 `key`），另外附上以 ID 寫的區域。
 * - 編譯出的 bedrock 表前後完全相同時不比較（行為一定相同），也不算進上限；真的改了的表每次最多比較 {@link MAX_BEHAVIOR_TABLES} 張
 *   （實作的上限：每張比較最壞約一秒），其餘列在 `truncated`。
 */

export const MAX_BEHAVIOR_TABLES = 50

export type DecisionTableOutcomeView = Readonly<{ status: 'outside' | 'gap' | 'contradiction' } | { status: 'decided'; outputs: Readonly<Record<string, StoredValue>>; shown: string }>

export type DecisionTableBehaviorDifference = Readonly<{
	kind: string
	before: DecisionTableOutcomeView
	after: DecisionTableOutcomeView
	/** 以欄 ID 寫的區域（`bedrock/decision` 的寫法，名稱換回 ID）。 */
	region: readonly Readonly<Record<string, unknown>>[]
	/** 給人看的區域。 */
	shown: readonly string[]
}>

export type DecisionTableBehaviorChange = Readonly<{
	rule: string
	file: string
	table: string
	status: 'complete' | 'incomplete' | 'not_comparable' | 'unavailable'
	differences: readonly DecisionTableBehaviorDifference[]
	reason?: string
}>

export type DecisionTableBehavior = Readonly<{ changes: readonly DecisionTableBehaviorChange[]; truncated: readonly string[] }>

async function compiledIn(index: DerivedIndex, ruleId: string): Promise<Readonly<{ compiled?: CompiledDecisionTable; file?: string; table?: string; reason?: string; raw?: unknown }>> {
	const world = indexWorld(index)
	const rule = world.rule(ruleId)
	const table = rule?.data.decisionTable
	if (!rule || table === undefined) return {}
	if (validateDecisionTable(table, '', localDefinitionTypes(rule.data.expression)).length > 0) return { ...(rule.file ? { file: rule.file } : {}), reason: 'the decision table is not valid', raw: table }
	const stored = table as unknown as StoredDecisionTable
	const check = await compileForCheck(stored, { world, lifecycles: indexLifecycleResolver(index), rule: ruleId })
	if (!check.compiled) return { ...(rule.file ? { file: rule.file } : {}), table: stored.id, reason: check.findings.find(finding => finding.level === 'error')?.message ?? 'the decision table does not compile', raw: table }
	return { compiled: check.compiled, ...(rule.file ? { file: rule.file } : {}), table: stored.id }
}

/** `rules` 是要比較的 Rule（Impact 的出發點和受影響的節點）；`base` 是比較的基準。 */
export async function decisionTableBehavior(base: DerivedIndex, head: DerivedIndex, rules: Iterable<string>): Promise<DecisionTableBehavior> {
	const changes: DecisionTableBehaviorChange[] = []
	const truncated: string[] = []
	let compared = 0
	for (const ruleId of [...new Set(rules)].sort()) {
		const before = await compiledIn(base, ruleId)
		const after = await compiledIn(head, ruleId)
		if (before.file === undefined && after.file === undefined) continue
		const file = after.file ?? before.file!
		const table = after.table ?? before.table ?? ''
		if (!before.compiled || !after.compiled) {
			// 兩邊都編譯不出來而且存放的內容相同（例如引用一直是壞的）時沒有新的資訊，不列。
			if (!before.compiled && !after.compiled && canonicalJsonStringify(before.raw ?? null) === canonicalJsonStringify(after.raw ?? null)) continue
			changes.push({ rule: ruleId, file, table, status: 'unavailable', differences: [], reason: `${before.compiled ? '' : `before: ${before.reason ?? 'no decision table'}`}${!before.compiled && !after.compiled ? '; ' : ''}${after.compiled ? '' : `after: ${after.reason ?? 'no decision table'}`}` })
			continue
		}
		// 編譯出的 bedrock 表完全相同：行為一定相同，不比較，也不算進比較的上限（只因為引用而受影響、內容沒變的表）。
		if (canonicalJsonStringify(before.compiled.bedrock as never) === canonicalJsonStringify(after.compiled.bedrock as never)) continue
		if (compared >= MAX_BEHAVIOR_TABLES) {
			truncated.push(ruleId)
			continue
		}
		compared += 1
		const result = compareDecisionTables(before.compiled.handle, after.compiled.handle)
		if (!result.success) {
			changes.push({ rule: ruleId, file, table, status: 'not_comparable', differences: [], reason: result.diagnostics.map(item => item.code).join(', ') })
			continue
		}
		if (result.status === 'complete' && result.differences.length === 0) continue
		const compiled = after.compiled
		changes.push({
			rule: ruleId,
			file,
			table,
			status: result.status,
			differences: result.differences.map((difference) => {
				const region = storedRegion(difference.region)
				return { kind: difference.kind, before: outcomeView(difference.before, before.compiled!), after: outcomeView(difference.after, compiled), region, shown: region.map(box => describeBox(box, compiled.columns)) }
			}),
		})
	}
	return { changes, truncated }
}

function outcomeView(outcome: DecisionTableOutcome, compiled: CompiledDecisionTable): DecisionTableOutcomeView {
	if (outcome.status !== 'decided') return { status: outcome.status }
	const outputs: Record<string, StoredValue> = {}
	const shown: string[] = []
	for (const output of compiled.outputs) {
		const literal = outcome.outputs[compiledName(output.id)]
		if (!literal) continue
		const value = storedValue(literal)
		outputs[output.id] = value
		shown.push(`${output.key}=${output.label(value)}`)
	}
	return { status: 'decided', outputs, shown: shown.join(', ') }
}
