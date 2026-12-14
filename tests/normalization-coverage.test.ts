import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { FileNativePersistence } from '../src/persistence'
import { buildDerivedIndex, clearDerivedIndexCache, type DerivedIndex } from '../src/platform/derived-index/index'
import { clearSnapshotDigestCache, engineSnapshot } from '../src/platform/derived-index/snapshot'
import { computeHandoffReadiness } from '../src/platform/handoff/readiness'
import { applySemanticBatch, SemanticBatchError, type SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage, type CoverageReport, type CoverageRow } from '../src/platform/semantic/coverage'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { NORMALIZATION_HINT_CODE, ruleNormalization, statementHasNumber, summarizeNormalization } from '../src/platform/semantic/normalization'
import { createSemanticNode, readSemanticNode } from '../src/platform/semantic/nodes'
import { traceabilityView } from '../src/platform/semantic/traceability-view'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { keyViewOf } from './support/lifecycle-elements'
import { softDelete } from './support/semantic'
import { makeStorageProject } from './support/storage-project'

// 驗收依據（W-07，docs/plan/phase-1.md；11 §6「正規化覆蓋率」〔共識：D398、D402〕）：
// (a) 比例是帶決策表、公式、Predicate 或 Lifecycle 錨點的 Rule 數，除以全部的 Rule 扣掉標了「不需要正規化」的；
// (b) Rule 上有「不需要正規化」的標示，標了不進分母、也不提示；
// (c) statement 有阿拉伯數字（全形、百分比也算）、卻沒有決策表、公式或 Predicate 的 Rule 有一筆資訊提示，只有錨點的 Rule 也提示；
// (d) 提示不擋 merge、不擋交付；
// (e) Workbench 顯示比例和每一筆提示，`readiness` 列在資訊，交接文件有一行比例。
// 其他照 RFC：例子表不算結構化內文（D402 第 1 點）；中文數字第一版不提示（D402 第 3 點）；已軟刪除的 Rule 不算（D58，和測試依據覆蓋相同）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearSnapshotDigestCache()
	clearDerivedPathsCache()
	clearCoverageCaches()
})

async function setup() {
	const project = await makeStorageProject(cleanup)
	return project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
}

function indexOf(engine: FileNativePersistence): Promise<DerivedIndex> {
	return engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))
}

const DOOR = { subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } }
const COUNT = { key: 'count', title: '件數', definition: [{ text: '件數。' }], type: { type: 'integer', min: '0', max: '100' } }
const LIMIT = { key: 'limit', title: '上限', definition: [{ text: '上限。' }], type: { type: 'integer', min: '0', max: '100' } }
const ROLE_TABLE = {
	key: 'roleTable',
	inputs: ['role'],
	outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }],
	hitPolicy: 'unique',
	rules: [{ key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }, { key: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }],
}
const ROLE = { key: 'role', title: '角色', definition: [{ text: '使用者的角色。' }], type: { type: 'enum', values: ['admin', 'guest'] } }

/** 每一種情況一條 Rule（tmp 代號 → ID）。 */
async function fixture(engine: FileNativePersistence): Promise<Record<string, string>> {
	const L = 'tmp:door'
	const rule = (alias: string, statement: unknown, extra: Record<string, unknown> = {}): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement, ...extra } })
	const operations: SemanticOperation[] = [
		{ op: 'create', kind: 'lifecycle', alias: L, data: keyViewOf(DOOR) },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '訂單', summary: '訂單的規則' } },
		{ op: 'create', kind: 'noun', alias: 'tmp:count', data: COUNT },
		{ op: 'create', kind: 'noun', alias: 'tmp:limit', data: LIMIT },
		{ op: 'create', kind: 'noun', alias: 'tmp:role', data: ROLE },
		// 有數字、沒有任何結構化內文：不在分子裡，有提示。
		rule('tmp:textNumber', '訂單總額超過 10,000 要人工審核。'),
		// 全形數字、百分比也算。
		rule('tmp:fullWidth', '折扣最多５折。'),
		rule('tmp:percent', '手續費是百分之 three%。'),
		// 中文數字第一版不認。
		rule('tmp:chineseNumber', '訂單總額超過一萬要人工審核。'),
		// 沒有數字、沒有內文：不在分子裡，也沒有提示。
		rule('tmp:plain', '管理員可以看全部的訂單。'),
		// 只有錨點：在分子裡，statement 有數字照樣提示（錨點記不住數字）。
		rule('tmp:anchorNumber', '開門之後 5 分鐘要關上。', { anchors: [{ lifecycleId: L, kind: 'data', event: 'open' }] }),
		rule('tmp:anchorPlain', '門可以打開。', { anchors: [{ lifecycleId: L, kind: 'data', event: 'open' }] }),
		// 決策表、公式、Predicate：在分子裡，有數字也不提示。
		rule('tmp:table', '只有 1 種角色可以通過。', { decisionTable: ROLE_TABLE }),
		rule('tmp:formula', '件數最多 100。', { expression: { formulas: { countCopy: { type: { type: 'integer', min: '0', max: '100' }, expression: { noun: 'count' } } } } }),
		rule('tmp:predicate', '件數超過上限 2 倍時拒絕。', { expression: { predicates: { overLimit: { predicate: { op: 'gt', args: [{ noun: 'count' }, { noun: 'limit' }] } } } } }),
		// 標了「不需要正規化」：不進分母、也不提示。
		rule('tmp:notNeeded', '回應時間在 2 秒內。', { normalizationNotNeeded: true }),
		// 數字只在引用片段之外的文字裡算：引用片段是 ID，不看。
		rule('tmp:refOnly', [{ text: '件數看 ' }, { ref: 'tmp:count' }]),
		// 例子表不算結構化內文：Scenario 示範的 Rule 照樣不在分子裡、照樣提示。
		rule('tmp:examplesOnly', '件數超過 3 件免運。'),
		{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '免運', when: [{ text: [{ text: '下單' }] }], then: [{ text: [{ text: '免運' }] }], demonstrates: ['tmp:examplesOnly'] } },
	]
	return (await applySemanticBatch(engine, { operations })).aliases
}

const rowOf = (report: CoverageReport, id: string): CoverageRow => {
	const row = report.rows.find(item => item.nodeId === id)
	if (!row) throw new Error(`no row ${id}`)
	return row
}

describe('normalization coverage (W-07; 11 §6, D398, D402)', () => {
	it('counts Rules with a decision table, formula, Predicate or Lifecycle anchor over the Rules not marked normalizationNotNeeded (a, b)', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const report = await computeCoverage(await indexOf(engine))
		const structured = (alias: string) => rowOf(report, ids[alias]!).normalization.structured
		expect(structured('tmp:table')).toEqual(['decisionTable'])
		expect(structured('tmp:formula')).toEqual(['formula'])
		expect(structured('tmp:predicate')).toEqual(['predicate'])
		expect(structured('tmp:anchorNumber')).toEqual(['anchor'])
		expect(structured('tmp:anchorPlain')).toEqual(['anchor'])
		for (const alias of ['tmp:textNumber', 'tmp:fullWidth', 'tmp:percent', 'tmp:chineseNumber', 'tmp:plain', 'tmp:refOnly', 'tmp:examplesOnly']) expect(structured(alias), alias).toEqual([])
		expect(rowOf(report, ids['tmp:notNeeded']!).normalization).toEqual({ structured: [], notNeeded: true })
		// 13 條 Rule，1 條標了不需要正規化：分母 12；分子是決策表、公式、Predicate 和兩條只有錨點的，共 5 條。
		expect(report.summary.normalization).toEqual({ counted: 12, structured: 5, notNeeded: 1, hints: 5 })
		// 和測試依據覆蓋是兩件事：分母照舊是全部的 Rule（D264 的算法不變）。
		expect(report.summary.counted).toBe(13)
	})

	it('gives an information hint for a Rule whose statement has a digit but no decision table, formula or Predicate, an anchor alone included (c, d)', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const report = await computeCoverage(await indexOf(engine))
		const hints = report.findings.filter(finding => finding.code === NORMALIZATION_HINT_CODE)
		expect(hints.map(finding => finding.nodeId).sort()).toEqual(['tmp:textNumber', 'tmp:fullWidth', 'tmp:percent', 'tmp:anchorNumber', 'tmp:examplesOnly'].map(alias => ids[alias]!).sort())
		for (const hint of hints) {
			expect(hint).toMatchObject({ kind: 'information', nodeKind: 'rule', path: '/statement', file: `semantic/rules/${hint.nodeId}.json` })
			expect(rowOf(report, hint.nodeId).normalization.hint).toBe(true)
		}
		for (const alias of ['tmp:chineseNumber', 'tmp:plain', 'tmp:anchorPlain', 'tmp:table', 'tmp:formula', 'tmp:predicate', 'tmp:notNeeded', 'tmp:refOnly']) expect(rowOf(report, ids[alias]!).normalization.hint, alias).toBeUndefined()
		// (d) 只是資訊：不改變測試依據覆蓋，也不是覆蓋缺口。
		expect(report.gaps.every(gap => gap.code === 'coverage.no_evidence')).toBe(true)
	})

	it('lists the hints in readiness.advisory as information and never in blocking (d, e)', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const index = await indexOf(engine)
		const report = await computeCoverage(index)
		const rules = report.rows.map(row => row.nodeId)
		const { readiness } = computeHandoffReadiness({
			source: { branch: 'main' },
			expansion: { scope: { id: ids['tmp:f']!, kind: 'feature' }, nodes: rules.map(id => ({ id, kind: 'rule', role: 'scope' })), references: [], stories: [], fixtures: [], lifecycles: [], nouns: [], definitions: [] } as never,
			pinned: { gitCommit: 'x', nodes: [], resources: [] } as never,
			diagnostics: [],
			coverage: report,
			threads: [],
		})
		const listed = readiness.advisory.filter(entry => entry.finding.code === NORMALIZATION_HINT_CODE)
		expect(listed.map(entry => entry.finding.node).sort()).toEqual(['tmp:textNumber', 'tmp:fullWidth', 'tmp:percent', 'tmp:anchorNumber', 'tmp:examplesOnly'].map(alias => ids[alias]!).sort())
		for (const entry of listed) expect(entry).toMatchObject({ kind: 'information', finding: { path: '/statement' } })
		expect(readiness.blocking.some(entry => entry.finding.code === NORMALIZATION_HINT_CODE)).toBe(false)
		// 覆蓋的其他資訊（沒涵蓋的邊界）照舊不列。
		expect(readiness.advisory.every(entry => entry.kind !== 'information' || entry.finding.code === NORMALIZATION_HINT_CODE)).toBe(true)
	})

	it('shows the ratio and each Rule\'s normalization in the traceability view, per Feature filter (e)', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const other = await createSemanticNode(engine, 'feature', { title: '其他', summary: 'x' })
		await createSemanticNode(engine, 'rule', { parent: other.id, statement: [{ text: '最多 3 次。' }] })
		const index = await indexOf(engine)
		const report = await computeCoverage(index)
		const all = await traceabilityView(index, report)
		expect(all.summary.normalization).toEqual({ counted: 13, structured: 5, notNeeded: 1, hints: 6 })
		const filtered = await traceabilityView(index, report, { feature: ids['tmp:f']! })
		expect(filtered.summary.normalization).toEqual({ counted: 12, structured: 5, notNeeded: 1, hints: 5 })
		expect(filtered.workspace.normalization).toEqual(report.summary.normalization)
		const row = filtered.rows.find(item => item.rule.id === ids['tmp:textNumber'])!
		expect(row.normalization).toEqual({ structured: [], hint: true })
		expect(row.findings.map(finding => finding.code)).toContain(NORMALIZATION_HINT_CODE)
	})

	it('leaves soft-deleted Rules out of both the ratio and the hints', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		await softDelete(engine, 'rule', ids['tmp:textNumber']!)
		const report = await computeCoverage(await indexOf(engine))
		expect(report.summary.normalization).toEqual({ counted: 11, structured: 5, notNeeded: 1, hints: 4 })
		expect(report.findings.some(finding => finding.nodeId === ids['tmp:textNumber'])).toBe(false)
	})
})

describe('the normalizationNotNeeded mark (W-07; 11 §2, §6, D402)', () => {
	it('stores the mark only as true: false is left out, anything else is refused', async () => {
		const engine = await setup()
		const feature = await createSemanticNode(engine, 'feature', { title: 'F', summary: 'f' })
		const marked = await createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: '2 秒內回應。' }], normalizationNotNeeded: true })
		const unmarked = await createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: 'B' }], normalizationNotNeeded: false })
		expect((await readSemanticNode(engine, 'rule', marked.id))!.data.normalizationNotNeeded).toBe(true)
		expect(Object.hasOwn((await readSemanticNode(engine, 'rule', unmarked.id))!.data, 'normalizationNotNeeded')).toBe(false)
		const refused = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:x', data: { parent: feature.id, statement: 'x', normalizationNotNeeded: 'yes' } }] }).catch((error: unknown) => error)
		expect(refused).toBeInstanceOf(SemanticBatchError)
		expect(JSON.stringify((refused as SemanticBatchError).diagnostics ?? refused)).toContain('/normalizationNotNeeded')
	})
})

describe('statementHasNumber and ruleNormalization (D402 points 1–3)', () => {
	it('recognizes half-width and full-width digits and percent signs in text and value fragments, not Chinese numerals or references', () => {
		expect(statementHasNumber([{ text: '超過 10,000' }])).toBe(true)
		expect(statementHasNumber([{ text: '５折' }])).toBe(true)
		expect(statementHasNumber([{ text: '百分之五十％' }])).toBe(true)
		expect(statementHasNumber([{ text: 'x%' }])).toBe(true)
		// Rule 的 statement 沒有值的片段（只在 Scenario 的步驟裡，值是欄的 ID）：不看。
		expect(statementHasNumber([{ value: '019b0000-0000-7000-8000-000000000001' }])).toBe(false)
		expect(statementHasNumber([{ text: '超過一萬' }])).toBe(false)
		expect(statementHasNumber([{ ref: '019b0000-0000-7000-8000-000000000001' }])).toBe(false)
		expect(statementHasNumber('2 秒')).toBe(true)
		expect(statementHasNumber(undefined)).toBe(false)
	})

	it('counts an empty formulas or predicates object as no structured content', () => {
		expect(ruleNormalization({ statement: [{ text: '3 件' }], expression: { formulas: {}, predicates: {} } })).toEqual({ structured: [], hint: true })
		expect(ruleNormalization({ statement: [{ text: '3 件' }], expression: { properties: { p: {} } } })).toEqual({ structured: [], hint: true })
	})

	it('counts a Predicate linked by an invariant anchor as the anchor only, and still hints the Rule (a reading of the implementation, not in D402)', () => {
		const anchors = [{ lifecycleId: '019b0000-0000-7000-8000-0000000000aa', state: '019b0000-0000-7000-8000-0000000000ab', kind: 'invariant', predicate: '019b0000-0000-7000-8000-0000000000ac' }]
		expect(ruleNormalization({ statement: '折價券最多 1 張。', anchors })).toEqual({ structured: ['anchor'], hint: true })
	})

	it('leaves a marked Rule out of the numerator too, even with structured content', () => {
		expect(ruleNormalization({ statement: '3 件', normalizationNotNeeded: true, expression: { formulas: { a: {} } } })).toEqual({ structured: ['formula'], notNeeded: true })
		expect(summarizeNormalization([{ structured: ['formula'], notNeeded: true }, { structured: [] }])).toEqual({ counted: 1, structured: 0, notNeeded: 1, hints: 0 })
	})

	it('summarizes without a denominator when every Rule is marked', () => {
		expect(summarizeNormalization([{ structured: [], notNeeded: true }])).toEqual({ counted: 0, structured: 0, notNeeded: 1, hints: 0 })
	})
})
