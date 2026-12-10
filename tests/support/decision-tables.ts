import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { JsonObject } from '../../src/domain/validation'
import type { FileNativePersistence } from '../../src/persistence'
import type { DerivedIndex } from '../../src/platform/derived-index/index'
import type { SemanticOperation } from '../../src/platform/semantic/batch'
import type { StoredDecisionTable, StoredWhen } from '../../src/platform/semantic/decision-table'
import { checkDecisionTable, type DecisionTableCheck } from '../../src/platform/semantic/decision-table-check'
import { indexLifecycleResolver, indexWorld } from '../../src/platform/semantic/index-contributors'
import type { LegacyLifecycleInput } from '../../src/platform/semantic/lifecycle-import'
import { indexOf, stored, write } from './expressions'
import { keyViewOf } from './lifecycle-elements'

// 決策表（W-03e）測試共用的小工具：結束條件 3 的兩張表（照 D365 改寫的 key 檢視）、測試用的 Lifecycle project，以及把 bedrock 回傳的
// 區域展開成組合（和 P1-20 的檢查器以組合列出的結果比較）。

export const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'decision-tables')
export const json = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T

export type TableFixture = Readonly<{ ruleKeys: Readonly<Record<string, string>>; nouns: readonly JsonObject[]; decisionTable: JsonObject; deny?: JsonObject; anchors?: readonly JsonObject[]; d237RuleKeys?: readonly string[] }>

export const projectFixture = (): TableFixture => json<TableFixture>(join(FIXTURES, 'project-state-ops.json'))
export const gitFixture = (): TableFixture => json<TableFixture>(join(FIXTURES, 'git-failure.json'))
export const projectLifecycle = (): LegacyLifecycleInput => json<LegacyLifecycleInput>(join(FIXTURES, 'project-lifecycle.json'))

/** P1-20 的檢查器的 baseline（`p1-20-baseline.json`）。 */
export type Combination = Readonly<Record<string, string>>
export type BaselineResult = Readonly<{
	combinations: Readonly<{ total: number; infeasible: number; feasible: number }>
	gaps: readonly Combination[]
	overlaps: readonly Readonly<{ rules: readonly string[]; combinations: readonly Combination[] }>[]
	contradictions: readonly Readonly<{ rules: readonly string[]; combinations: readonly Combination[] }>[]
	unreachable: readonly string[]
	ineffective: readonly string[]
	guards: readonly Readonly<{ event: string; occurs: readonly Combination[]; absent: readonly Combination[]; undetermined: readonly Combination[] }>[]
}>
export const baseline = (): Readonly<Record<'gitFailure' | 'gitFailureWithoutD237' | 'projectUnique' | 'projectDenyOverrides', BaselineResult>> => json(join(FIXTURES, 'p1-20-baseline.json'))

/**
 * 寫進兩張表：名詞、Lifecycle project、一個 Feature 和兩條 Rule（各帶一張表；git 失敗分類表的 Rule 帶 credentialsFailed 的 condition 錨點）。
 * `change` 可以改寫表的 key 檢視（例如換 hit policy、拿掉規則）。回傳 Rule 和 Lifecycle 的 ID。
 */
export async function writeExitTables(engine: FileNativePersistence, change: Readonly<{ project?: (table: JsonObject) => JsonObject; git?: (table: JsonObject) => JsonObject }> = {}): Promise<Readonly<{ projectRule: string; gitRule: string; lifecycle: string }>> {
	const project = projectFixture()
	const git = gitFixture()
	const operations: SemanticOperation[] = [
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:project', data: keyViewOf(projectLifecycle()) },
		...[...project.nouns, ...git.nouns].map((noun): SemanticOperation => ({ op: 'create', kind: 'noun', data: noun })),
		{ op: 'create', kind: 'feature', alias: 'tmp:feature', data: { title: '結束條件 3', summary: '兩張決策表。' } },
		{ op: 'create', kind: 'rule', alias: 'tmp:projectRule', data: { parent: 'tmp:feature', statement: '專案狀態決定能做哪些操作。', decisionTable: (change.project ?? (table => table))(structuredClone(project.decisionTable)) } },
		{ op: 'create', kind: 'rule', alias: 'tmp:gitRule', data: { parent: 'tmp:feature', statement: 'fetch、push 失敗依訊號分類處理。', anchors: git.anchors, decisionTable: (change.git ?? (table => table))(structuredClone(git.decisionTable)) } },
	]
	const result = await write(engine, operations)
	return { projectRule: result.aliases['tmp:projectRule']!, gitRule: result.aliases['tmp:gitRule']!, lifecycle: result.aliases['tmp:project']! }
}

/** 用衍生索引檢查一條 Rule 的決策表（validate 用的同一個 context）。 */
export async function checkRuleTable(engine: FileNativePersistence, ruleId: string, index?: DerivedIndex): Promise<DecisionTableCheck> {
	const derived = index ?? await indexOf(engine)
	const table = (await stored(engine, 'rule', ruleId)).decisionTable as unknown as StoredDecisionTable
	return checkDecisionTable(table, { world: indexWorld(derived), lifecycles: indexLifecycleResolver(derived), rule: ruleId }, '/decisionTable')
}

/**
 * 有限值域上的區域展開成組合（每個方塊是每一欄一個集合的直積；沒寫的欄是整欄）。`domains` 是每一欄（欄 ID）的全部值，依欄的順序；
 * `name` 把欄 ID 和值換成比較用的名稱。
 */
export function combinations(region: readonly StoredWhen[], domains: ReadonlyMap<string, readonly string[]>, name: (column: string, value: string) => readonly [string, string]): readonly Combination[] {
	const result: Combination[] = []
	for (const box of region) {
		let partial: Record<string, string>[] = [{}]
		for (const [column, values] of domains) {
			const cell = box[column]
			const allowed = cell === undefined ? values : (Array.isArray(cell) ? cell : [cell]).map(String)
			partial = partial.flatMap(prefix => allowed.map((value) => {
				const [key, shown] = name(column, value)
				return { ...prefix, [key]: shown }
			}))
		}
		result.push(...partial)
	}
	return result
}

/** 組合的集合比較用：排好序的字串。 */
export function comboSet(list: readonly Combination[]): readonly string[] {
	return list.map(item => JSON.stringify(Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)))).sort()
}

let localCounter = 0

/**
 * 只讀同一條 Rule 的 Predicate 的小表（不需要其他資源，validate 沒有決策表的 error）：一個 boolean 欄、一個 enum 輸出（`values` 的第一個值在
 * Predicate 成立時、第二個在不成立時），first、沒有缺口。每次呼叫的名稱不同（名稱空間）。回傳 Rule 要寫的 `expression`、`decisionTable` 和
 * 輸出、enum 值的 ID；`guards` 給了就照它寫（事件 ID，`value` 是產生那個事件的值的位置）。
 */
export function localTableData(newId: () => string, values: readonly [string, string] = ['yes', 'no'], guards: readonly Readonly<{ event: string; value?: 0 | 1 }>[] = []): Readonly<{ expression: JsonObject; decisionTable: JsonObject; output: string; valueIds: readonly [string, string]; column: string; rules: readonly [string, string] }> {
	localCounter += 1
	const predicate = newId()
	const column = newId()
	const output = newId()
	const valueIds = [newId(), newId()] as const
	const rules = [newId(), newId()] as const
	return {
		expression: { predicates: { [predicate]: { key: `localCheck${localCounter}`, predicate: { op: 'eq', args: [{ literal: { type: 'integer', value: '1' } }, { literal: { type: 'integer', value: '1' } }] } } } },
		decisionTable: {
			id: newId(),
			key: `localTable${localCounter}`,
			inputs: [{ id: column, source: { predicate } }],
			outputs: [{ id: output, key: 'result', type: { type: 'enum', values: [{ id: valueIds[0], value: values[0] }, { id: valueIds[1], value: values[1] }] } }],
			hitPolicy: 'first',
			rules: [{ id: rules[0], key: 'ok', when: { [column]: true }, then: { [output]: valueIds[0] } }, { id: rules[1], key: 'otherwise', then: { [output]: valueIds[1] } }],
			...(guards.length > 0 ? { guards: guards.map(guard => ({ event: guard.event, output, values: [valueIds[guard.value ?? 0]] })) } : {}),
		},
		output,
		valueIds,
		column,
		rules,
	}
}
