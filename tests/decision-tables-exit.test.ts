import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { StoredDecisionTable, StoredWhen } from '../src/platform/semantic/decision-table'
import type { DecisionTableCheck } from '../src/platform/semantic/decision-table-check'
import { expressionWorkspace, indexOf, stored } from './support/expressions'
import { baseline, checkRuleTable, combinations, comboSet, gitFixture, projectFixture, writeExitTables, type BaselineResult, type Combination } from './support/decision-tables'
import type { FileNativePersistence } from '../src/persistence'

// 驗收依據（W-03e 第 4 點，docs/plan/phase-1.md；D365）：結束條件 3 的兩張表照 D365 改寫（表格自己寫的 domain 改成名詞 projectOperation、
// gitOperation、gitSignal，規則 ID 改成 key，source 搬到 why）之後，用 bedrock 的檢查得到的缺口、矛盾、到不了的規則、guard 的結果和改寫前
// P1-20 的檢查器一致（涵蓋的組合相同）。P1-20 的結果在改寫之前用 P1-20 的檢查器跑出來，存在 tests/fixtures/decision-tables/p1-20-baseline.json。
// 重疊和不會生效的規則也一起比（P1-20 都有列）。guard 的「兩邊都不算」的組合是可能的組合扣掉缺口、產生和不產生的組合（11 §8〔推得：D250、D263、D365〕）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

/** 把新的檢查結果換成 P1-20 的寫法（條件名稱、值、規則 ID），和 baseline 比較。 */
async function asBaseline(engine: FileNativePersistence, ruleId: string, check: DecisionTableCheck, names: Readonly<Record<string, string>>, ruleKeys: Readonly<Record<string, string>>): Promise<BaselineResult> {
	const compiled = check.compiled!
	const analysis = check.analysis!
	expect(analysis.status).toBe('complete')
	const table = (await stored(engine, 'rule', ruleId)).decisionTable as unknown as StoredDecisionTable
	const oldRule = new Map(Object.entries(ruleKeys).map(([old, key]) => [key, old]))
	const ruleName = (id: string) => oldRule.get(table.rules.find(rule => rule.id === id)!.key)!
	// 欄的值域依欄的順序：enum 欄是 enum 值的 ID，Lifecycle 欄是狀態的 ID。
	const domains = new Map(compiled.columns.map(column => [column.id, column.type.type === 'states' ? column.type.states : column.type.type === 'enum' ? column.type.values.map(item => item.id) : []]))
	const name = (column: string, value: string) => {
		const found = compiled.columns.find(item => item.id === column)!
		return [names[found.display] ?? found.display, found.label(value)] as const
	}
	const expand = (region: readonly StoredWhen[]) => combinations(region, domains, name)
	const possible = expand(analysis.possible!)
	const gaps = expand(analysis.gaps!)
	return {
		combinations: { total: [...domains.values()].reduce((product, values) => product * values.length, 1), infeasible: [...domains.values()].reduce((product, values) => product * values.length, 1) - possible.length, feasible: possible.length },
		gaps,
		overlaps: analysis.overlaps!.map(group => ({ rules: group.rules.map(ruleName), combinations: expand(group.region) })),
		contradictions: analysis.contradictions!.map(group => ({ rules: group.rules.map(ruleName), combinations: expand(group.region) })),
		unreachable: analysis.unreachable!.map(ruleName),
		ineffective: analysis.ineffective!.map(ruleName),
		guards: analysis.guards!.map((guard) => {
			const occurs = expand(guard.occurs)
			const absent = expand(guard.absent)
			const decided = new Set([...comboSet(gaps), ...comboSet(occurs), ...comboSet(absent)])
			return { event: 'credentialsFailed', occurs, absent, undetermined: possible.filter(item => !decided.has(comboSet([item])[0]!)) }
		}),
	}
}

/** 兩邊的結果比較：組合當成集合比（bedrock 的區域切法和 P1-20 的列舉順序不同），規則依 P1-20 的順序。 */
function expectSame(actual: BaselineResult, expected: BaselineResult): void {
	expect(actual.combinations).toEqual(expected.combinations)
	expect(comboSet(actual.gaps)).toEqual(comboSet(expected.gaps))
	const groups = (list: BaselineResult['overlaps']) => list.flatMap(group => group.combinations.map(combination => `${group.rules.join('+')}@${comboSet([combination])[0]}`)).sort()
	expect(groups(actual.overlaps)).toEqual(groups(expected.overlaps))
	expect(groups(actual.contradictions)).toEqual(groups(expected.contradictions))
	expect(actual.unreachable).toEqual(expected.unreachable)
	expect(actual.ineffective).toEqual(expected.ineffective)
	expect(actual.guards.map(guard => ({ occurs: comboSet(guard.occurs), absent: comboSet(guard.absent), undetermined: comboSet(guard.undetermined) }))).toEqual(expected.guards.map(guard => ({ occurs: comboSet(guard.occurs), absent: comboSet(guard.absent), undetermined: comboSet(guard.undetermined) })))
}

const PROJECT_NAMES = { projectOperation: 'op', setup: 'setup', cred: 'cred', arch: 'arch' }
const GIT_NAMES = { gitOperation: 'gitOp', gitSignal: 'signal' }

describe('exit condition 3 tables rewritten per D365 give the P1-20 results (W-03e acceptance 4)', () => {
	it('project state × operation, unique: the same 19 gaps, overlaps and contradictions on the same combinations', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const ids = await writeExitTables(engine)
		const check = await checkRuleTable(engine, ids.projectRule)
		expect(check.findings.filter(item => item.level !== 'advisory')).toEqual([])
		const actual = await asBaseline(engine, ids.projectRule, check, PROJECT_NAMES, projectFixture().ruleKeys)
		expect(actual.gaps).toHaveLength(19)
		expectSame(actual, baseline().projectUnique)
	})

	it('project state × operation, deny-overrides: the same gaps, no contradictions', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const ids = await writeExitTables(engine, { project: table => ({ ...table, hitPolicy: 'deny-overrides', deny: projectFixture().deny! }) })
		const check = await checkRuleTable(engine, ids.projectRule)
		expect(check.findings.filter(item => item.level !== 'advisory')).toEqual([])
		const actual = await asBaseline(engine, ids.projectRule, check, PROJECT_NAMES, projectFixture().ruleKeys)
		expectSame(actual, baseline().projectDenyOverrides)
	})

	it('git failure handling: one R8/R9 contradiction, no gaps, and the credentialsFailed guard on the same combinations', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const ids = await writeExitTables(engine)
		const check = await checkRuleTable(engine, ids.gitRule)
		expect(check.findings.map(item => item.code)).toEqual(['decision_table.contradiction'])
		const actual = await asBaseline(engine, ids.gitRule, check, GIT_NAMES, gitFixture().ruleKeys)
		expect(actual.guards[0]!.occurs).toHaveLength(8)
		expect(actual.guards[0]!.absent).toHaveLength(9)
		expectSame(actual, baseline().gitFailure)
	})

	it('git failure handling without the D237 rules: the push staleLease and refLocked gaps come back', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const d237 = new Set(gitFixture().d237RuleKeys)
		const ids = await writeExitTables(engine, { git: table => ({ ...table, rules: (table.rules as JsonObject[]).filter(rule => !d237.has(rule.key as string)) }) })
		const check = await checkRuleTable(engine, ids.gitRule)
		expect(check.findings.filter(item => item.level !== 'advisory')).toEqual([])
		const actual = await asBaseline(engine, ids.gitRule, check, GIT_NAMES, gitFixture().ruleKeys)
		expect(comboSet(actual.gaps)).toEqual(comboSet([{ gitOp: 'push', signal: 'staleLease' }, { gitOp: 'push', signal: 'refLocked' }] as Combination[]))
		expectSame(actual, baseline().gitFailureWithoutD237)
	})

	it('stores the rewritten tables in the SpecDesk format: sources and cells by ID, keys and why kept, no domains of their own', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const ids = await writeExitTables(engine)
		const table = (await stored(engine, 'rule', ids.gitRule)).decisionTable as unknown as StoredDecisionTable
		const index = await indexOf(engine)
		expect(table.inputs.map(column => Object.keys(column.source))).toEqual([['noun'], ['noun']])
		expect(table.key).toBe('gitFailureHandling')
		expect(table.rules[0]).toMatchObject({ key: 'r1NonFastForward', why: [{ text: '23 §5 第 2.5 點（D183）：重新 fetch、從步驟 2 再做，有次數上限' }] })
		// 儲存格存 enum 值的 ID（D358），不是傳輸值。
		expect(Object.values(table.rules[0]!.when!).every(cell => typeof cell === 'string' && /^[0-9a-f-]{36}$/u.test(cell))).toBe(true)
		expect(JSON.stringify(table)).not.toContain('"domain"')
		expect(index.resolve(ids.projectRule)).toHaveLength(1)
	})
})
