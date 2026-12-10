import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearDerivedIndexCache, type DerivedIndex } from '../src/platform/derived-index/index'
import { computeImpact } from '../src/platform/impact/impact'
import { semanticDiff } from '../src/platform/impact/semantic-diff'
import { computeCoverage, passesDecisionTableChecker } from '../src/platform/semantic/coverage'
import type { StoredDecisionTable } from '../src/platform/semantic/decision-table'
import { decisionTableBehavior } from '../src/platform/semantic/decision-table-impact'
import { evaluateInIndex, listNames } from '../src/platform/semantic/expression-reads'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeByKey, readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { expressionWorkspace, indexOf, revisionOf, stored, write } from './support/expressions'
import { writeExitTables } from './support/decision-tables'

// 驗收依據（W-03e 第 7、8 點，docs/plan/phase-1.md；11 §6「通過檢查器」〔推得：D264、D257〕、21 §5〔推得：D243、D326〕、D330、D364）：
// (7) 覆蓋的「通過檢查器」改用 bedrock 的結果：沒有缺口、沒有矛盾、可能的值域不是空的；來源或 Lifecycle 已軟刪除時不算；重疊、到不了的規則和
//     guard 不影響。
// (8) Impact 附上決策表的行為差異，不縮小範圍；遞移的 Impact 加上決策表（值的語意改變沿依賴遞移到讀它的決策表）；試算加上決策表。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearNameCache()
})

const noun = (key: string, type?: unknown) => ({ key, title: key, definition: `${key}。`, ...(type === undefined ? {} : { type }) })

/** 角色 × 狀態的權限表（完整、沒有矛盾）和讀公式的運費表。 */
async function workspace() {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [
		{ op: 'create', kind: 'noun', alias: 'tmp:role', data: noun('role', { type: 'enum', values: ['admin', 'member', 'guest'] }) },
		{ op: 'create', kind: 'noun', alias: 'tmp:status', data: noun('status', { type: 'enum', values: ['open', 'closed'] }) },
		{ op: 'create', kind: 'noun', alias: 'tmp:weight', data: noun('weight', { type: 'decimal', scale: 1, min: '0', unit: 'kg' }) },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '存取', summary: 'S' } },
		{ op: 'create', kind: 'rule', alias: 'tmp:access', data: { parent: 'tmp:f', statement: '管理者可以，其他人只能看開著的。', decisionTable: {
			key: 'access', inputs: ['role', 'status'], outputs: [{ key: 'allowed', type: { type: 'boolean' } }], hitPolicy: 'first',
			rules: [{ key: 'admin', when: { role: 'admin' }, then: { allowed: true } }, { key: 'open', when: { status: 'open' }, then: { allowed: true } }, { key: 'rest', then: { allowed: false } }],
		} } },
		{ op: 'create', kind: 'rule', alias: 'tmp:volume', data: { parent: 'tmp:f', statement: '材積重是重量的兩倍。', expression: { formulas: { volumetric: { type: { type: 'decimal', scale: 1 }, expression: { op: 'mul', args: [{ noun: 'weight' }, { literal: { type: 'decimal', value: '2', unit: '1/kg' } }] } } } } } },
		{ op: 'create', kind: 'rule', alias: 'tmp:fee', data: { parent: 'tmp:f', statement: '材積重 10 以下 60 元，以上 120 元。', decisionTable: {
			key: 'fee', inputs: ['volumetric'], outputs: [{ key: 'amount', type: { type: 'integer' } }], hitPolicy: 'unique',
			rules: [{ key: 'small', when: { volumetric: { lte: '10' } }, then: { amount: '60' } }, { key: 'large', when: { volumetric: { gt: '10' } }, then: { amount: '120' } }],
		} } },
	])
	return { engine, ids: result.aliases }
}

describe('coverage: a decision table that passes the checker (W-03e acceptance 7; 11 §6, D264)', () => {
	it('counts a complete table without contradictions, with the claim and assumption, and not the exit tables with gaps or contradictions', async () => {
		const { engine, ids } = await workspace()
		const exit = await writeExitTables(engine)
		const report = await computeCoverage(await indexOf(engine))
		const evidence = (id: string) => report.rows.find(row => row.nodeId === id)!.evidence.filter(item => item.kind === 'decision_table')
		expect(evidence(ids['tmp:access']!)).toEqual([expect.objectContaining({ kind: 'decision_table', claim: expect.stringContaining('found no gap and no contradiction under the first hit policy'), assumptions: [expect.stringContaining('independently')] })])
		expect(evidence(ids['tmp:fee']!)).toHaveLength(1)
		// 專案表有缺口，git 失敗分類表有矛盾：不算（11 §6 只看缺口和矛盾）。
		expect(evidence(exit.projectRule)).toEqual([])
		expect(evidence(exit.gitRule)).toEqual([])
		// 讀的名詞已軟刪除：只警告，但不算通過檢查器（11 §6：所在的 Lifecycle 已軟刪除時不算，來源一樣）。
		await write(engine, [{ op: 'delete', id: ids['tmp:status']! }], { [ids['tmp:status']!]: await revisionOf(engine, 'noun', ids['tmp:status']!) })
		expect((await computeCoverage(await indexOf(engine))).rows.find(row => row.nodeId === ids['tmp:access'])!.evidence.filter(item => item.kind === 'decision_table')).toEqual([])
	})

	it('decides from bedrock\'s existence answers: the solver fallback counts, an incomplete check or an empty domain does not', () => {
		const base = { boxes: 1, gap: { exists: false }, contradiction: { exists: false }, possible: [{}] } as const
		expect(passesDecisionTableChecker({ ...base, status: 'complete' })).toBe(true)
		expect(passesDecisionTableChecker({ ...base, status: 'fallback' })).toBe(true)
		expect(passesDecisionTableChecker({ ...base, status: 'incomplete', gap: { exists: 'unknown' } })).toBe(false)
		expect(passesDecisionTableChecker({ ...base, status: 'complete', possible: [] })).toBe(false)
		expect(passesDecisionTableChecker({ ...base, status: 'complete', gap: { exists: true, witness: {} } })).toBe(false)
		expect(passesDecisionTableChecker({ ...base, status: 'complete', contradiction: { exists: true, witness: {} } })).toBe(false)
		expect(passesDecisionTableChecker({ ...base, status: 'fallback', possible: undefined })).toBe(false)
	})
})

describe('impact: dependencies and behavior differences (W-03e acceptance 8; 21 §5, D330, D243)', () => {
	async function change(engine: Awaited<ReturnType<typeof workspace>>['engine'], edit: () => Promise<void>): Promise<Readonly<{ base: DerivedIndex; head: DerivedIndex; affected: ReturnType<typeof computeImpact>; sources: readonly string[] }>> {
		const base = await indexOf(engine)
		await edit()
		const head = await indexOf(engine)
		const diff = semanticDiff(base, head, PRODUCT_IMPACT_POLICY)
		const sources = diff.nodes.filter(node => node.affectsReferrers).map(node => node.id)
		return { base, head, sources, affected: computeImpact(head, sources, PRODUCT_IMPACT_POLICY, new Set(diff.nodes.map(node => node.id)), base) }
	}

	it('a noun type change reaches the table through the formula it reads; a table reading the noun directly is affected by the reference', async () => {
		const { engine, ids } = await workspace()
		const weight = ids['tmp:weight']!
		const { affected } = await change(engine, async () => {
			await write(engine, [{ op: 'update', id: weight, data: noun('weight', { type: 'decimal', scale: 1, min: '0', max: '500', unit: 'kg' }) }], { [weight]: await revisionOf(engine, 'noun', weight) })
		})
		const relations = (id: string) => [...new Set(affected.find(item => item.id === id)?.via.map(via => via.relation) ?? [])].sort()
		expect(relations(ids['tmp:volume']!)).toEqual(['expression.noun'])
		expect(relations(ids['tmp:fee']!)).toEqual(['decisionTable.dependency'])
		expect(affected.find(item => item.id === ids['tmp:fee'])!.via[0]).toMatchObject({ changed: weight, path: '/decisionTable' })
		// 只改說明（名詞的 title）不沿依賴遞移（D147）：讀公式的表不受影響。
		const wording = await change(engine, async () => {
			await write(engine, [{ op: 'update', id: weight, data: { ...noun('weight', { type: 'decimal', scale: 1, min: '0', max: '500', unit: 'kg' }), title: '包裹重量' } }], { [weight]: await revisionOf(engine, 'noun', weight) })
		})
		expect(wording.affected.map(item => item.id)).toEqual([ids['tmp:volume']])
	})

	it('attaches the decision table behavior difference without narrowing the impact', async () => {
		const { engine, ids } = await workspace()
		const fee = ids['tmp:fee']!
		const { base, head, sources } = await change(engine, async () => {
			const view = (await readSemanticNodeById(engine, fee)).view!.node.data as JsonObject
			const table = view.decisionTable as JsonObject
			const rules = (table.rules as JsonObject[]).map(rule => rule.key === 'large' ? { ...rule, then: { amount: '150' } } : rule)
			await write(engine, [{ op: 'update', id: fee, data: { ...view, decisionTable: { ...table, rules } } }], { [fee]: await revisionOf(engine, 'rule', fee) })
		})
		expect(sources).toEqual([fee])
		const behavior = await decisionTableBehavior(base, head, sources)
		expect(behavior.changes).toEqual([expect.objectContaining({ rule: fee, status: 'complete', differences: [expect.objectContaining({ kind: 'output-changed', before: expect.objectContaining({ status: 'decided', shown: 'amount=120' }), after: expect.objectContaining({ status: 'decided', shown: 'amount=150' }), shown: ['volumetric in [10.1, ∞)'] })] })])
		// 只改理由：行為沒有差異，不列；Impact 照樣算（不縮小範圍）。
		const wording = await change(engine, async () => {
			const view = (await readSemanticNodeById(engine, fee)).view!.node.data as JsonObject
			const table = view.decisionTable as JsonObject
			await write(engine, [{ op: 'update', id: fee, data: { ...view, decisionTable: { ...table, rules: (table.rules as JsonObject[]).map(rule => ({ ...rule, why: '運費表（2026）' })) } } }], { [fee]: await revisionOf(engine, 'rule', fee) })
		})
		expect((await decisionTableBehavior(wording.base, wording.head, wording.sources)).changes).toEqual([])
		expect(wording.sources).toEqual([fee])
	})

	it('reports a table whose columns changed as not comparable, and one that disappeared as unavailable', async () => {
		const { engine, ids } = await workspace()
		const access = ids['tmp:access']!
		const added = await change(engine, async () => {
			const view = (await readSemanticNodeById(engine, access)).view!.node.data as JsonObject
			const table = view.decisionTable as JsonObject
			await write(engine, [{ op: 'update', id: access, data: { ...view, decisionTable: { ...table, inputs: [...(table.inputs as unknown[]), 'weight'] } } }], { [access]: await revisionOf(engine, 'rule', access) })
		})
		expect((await decisionTableBehavior(added.base, added.head, added.sources)).changes).toEqual([expect.objectContaining({ rule: access, status: 'not_comparable', reason: 'COMPARISON_INPUT_DOMAIN' })])
		const removed = await change(engine, async () => {
			const view = (await readSemanticNodeById(engine, access)).view!.node.data as JsonObject
			const { decisionTable: _table, ...rest } = view
			void _table
			await write(engine, [{ op: 'update', id: access, data: rest }], { [access]: await revisionOf(engine, 'rule', access) })
		})
		expect((await decisionTableBehavior(removed.base, removed.head, removed.sources)).changes).toEqual([expect.objectContaining({ rule: access, status: 'unavailable', reason: 'after: no decision table' })])
	})
})

describe('evaluate and look up decision tables (W-03e acceptance 8; D328, D364, D324)', () => {
	it('evaluates a table on noun values, computing its formula columns and taking Lifecycle states', async () => {
		const { engine } = await workspace()
		await writeExitTables(engine)
		const index = await indexOf(engine)
		const fee = await evaluateInIndex(index, { definitions: ['fee', 'volumetric'], inputs: { weight: '6' } })
		expect(fee.diagnostics).toEqual([])
		expect(fee.results).toEqual([
			expect.objectContaining({ name: 'volumetric', kind: 'formula', status: 'value', value: '12.0' }),
			expect.objectContaining({ name: 'fee', kind: 'decisionTable', status: 'decided', matched: ['large'], deciding: ['large'], outputs: { amount: '120' } }),
		])
		const project = await evaluateInIndex(index, { definitions: ['projectStateOperations'], inputs: { projectOperation: 'read' }, states: { setup: 'normal', cred: 'valid', arch: 'active' } })
		expect(project.results[0]).toMatchObject({ status: 'decided', matched: ['readNormal'], outputs: { allowed: 'yes' } })
		// 宣告不可能的組合是值域之外（D371）。
		const infeasible = await evaluateInIndex(index, { definitions: ['projectStateOperations'], inputs: { projectOperation: 'read' }, states: { setup: 'configuring', cred: 'failed', arch: 'active' } })
		expect(infeasible.results[0]).toMatchObject({ status: 'failed', code: 'INPUT_DOMAIN' })
		const gap = await evaluateInIndex(index, { definitions: ['gitFailureHandling'], inputs: { gitOperation: 'push', gitSignal: 'transientNetwork' } })
		expect(gap.results[0]).toMatchObject({ status: 'contradiction', matched: ['r8Transient', 'r9PushUnknown'] })
		const missing = await evaluateInIndex(index, { definitions: ['projectStateOperations'], inputs: { projectOperation: 'read' } })
		expect(missing.results[0]).toMatchObject({ status: 'failed', code: 'decision_table.input_missing' })
	})

	it('lists decision tables in the namespace and reads the Rule that holds one by its key', async () => {
		const { engine, ids } = await workspace()
		const index = await indexOf(engine)
		expect(listNames(index, { kinds: ['decisionTable'] }).names.map(item => [item.name, item.holder.id])).toEqual([['access', ids['tmp:access']], ['fee', ids['tmp:fee']]])
		expect((await readSemanticNodeByKey(engine, 'ACCESS')).view.node.id).toBe(ids['tmp:access'])
		const table = (await stored(engine, 'rule', ids['tmp:access']!)).decisionTable as unknown as StoredDecisionTable
		expect(table.key).toBe('access')
	})
})
