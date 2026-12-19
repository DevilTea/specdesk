import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage, type CoverageReport, type CoverageRow } from '../src/platform/semantic/coverage'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { clearEventPathReplayCache } from '../src/platform/semantic/event-path'
import type { ExampleTarget, ExampleTargetKind } from '../src/platform/semantic/example-targets'
import type { LegacyLifecycleInput } from '../src/platform/semantic/lifecycle-import'
import { clearNameCache } from '../src/platform/semantic/names'
import { traceabilityView } from '../src/platform/semantic/traceability-view'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, stored, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據（docs/plan/phase-1.md「之後的工作」的「範例的目標、命中和斷言」；11 §6「範例的目標、命中和斷言」〔共識：D455〕、D460 第 (10) 點）：
// (1) 主張目標用既有的元素 ID 和認得出的位置定位（公式或 Predicate 的門檻、決策表分支的輸出、狀態路徑的結果）；命中看列實際命中的決策表分支，不看輸出碰巧相同。
//     兩列都命中同一個分支時，另一個走得到的分支仍顯示沒命中。
// (2) 每個目標分得出沒命中、命中了但缺預期值、有預期值但求不出值或分析沒有完成、不符、通過；經證實走不到和還沒檢查分開；文字義務標明沒有建模。同一組列依序不填預期值、
//     讓模型缺輸入、填錯、填對，結果分得出來；一列通過不會蓋掉另一列的不符；重放成功不會替沒檢查的效果加分。
// (3) 缺口放回覆蓋和追溯矩陣，指得出目標和有關的 Scenario 列；推得出候選輸入時沿用建議的例子列，預期值留空。完整的決策表照樣可以同時顯示「拒絕分支沒有例子」（依據照舊
//     是證明）；補了命中那個分支、有對應的預期值而且通過的列之後，缺口才消失。
// (4) 只加報告：覆蓋的定義（D264）、最強層級（D451 第 (6) 點）和覆蓋的診斷不變，不擋 G2（D455）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
	clearDerivedPathsCache()
	clearEventPathReplayCache()
})

/** 付款：draft → awaitingPayment → paid／rejected；付款成功、被拒是條件事件。 */
const PAYMENT: LegacyLifecycleInput = {
	subject: { title: '付款', summary: '訂單的付款狀態。' },
	model: { kind: 'fsm', id: 'payment', initial: 'draft', states: { draft: { on: { submit: 'awaitingPayment' } }, awaitingPayment: { on: { paymentAccepted: 'paid', paymentRejected: 'rejected' } }, paid: {}, rejected: {} } },
	events: { paymentAccepted: { condition: true }, paymentRejected: { condition: true } },
}

const BASE: readonly SemanticOperation[] = [
	...ORDER_NOUNS,
	{ op: 'create', kind: 'noun', alias: 'tmp:paymentAmount', data: { key: 'paymentAmount', title: '付款金額', definition: '顧客付款的金額。', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } } },
	...ORDER_RULES,
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:payment', data: keyViewOf(PAYMENT) },
]

/**
 * 付款決策表：信用卡接受；貨到付款 20000 元以下接受、超過拒絕（`first`，三個分支，沒有缺口和矛盾，通過檢查器）。`guarded` 時錨在付款成功、被拒兩個條件事件上，
 * 付款成功要允許、被拒要不允許（guard）。
 */
const decision = (guarded = false): SemanticOperation => ({ op: 'create', kind: 'rule', alias: 'tmp:decision', data: { parent: 'tmp:order', statement: '信用卡付款都接受；貨到付款 20000 元以下接受，超過拒絕。',
	...(guarded ? { anchors: [{ lifecycleId: 'tmp:payment', event: 'paymentAccepted', kind: 'condition' }, { lifecycleId: 'tmp:payment', event: 'paymentRejected', kind: 'condition' }] } : {}),
	decisionTable: { key: 'paymentDecision', inputs: ['paymentMethod', 'paymentAmount'], outputs: [{ key: 'allowed', type: { type: 'boolean' } }], hitPolicy: 'first',
		rules: [
			{ key: 'card', when: { paymentMethod: 'card' }, then: { allowed: true } },
			{ key: 'codSmall', when: { paymentMethod: 'cashOnDelivery', paymentAmount: { lte: '20000' } }, then: { allowed: true } },
			{ key: 'codLarge', when: { paymentMethod: 'cashOnDelivery', paymentAmount: { gt: '20000' } }, then: { allowed: false } },
		],
		...(guarded ? { guards: [{ event: 'paymentAccepted', output: 'allowed', values: [true] }, { event: 'paymentRejected', output: 'allowed', values: [false] }] } : {}) } } })

type Ids = Readonly<Record<string, string>>

async function workspace(extra: readonly SemanticOperation[]): Promise<Readonly<{ engine: FileNativePersistence; ids: Ids }>> {
	const { engine } = await expressionWorkspace(cleanup)
	return { engine, ids: (await write(engine, [...BASE, ...extra])).aliases }
}

const row = (values: JsonObject, expect: JsonObject = {}): JsonObject => ({ source: 'requirement', values, expect })
const scenario = (alias: string, demonstrates: string, data: JsonObject): SemanticOperation => ({ op: 'create', kind: 'scenario', alias, data: { title: alias.slice(4), when: ['顧客付款'], then: ['看到結果'], demonstrates: [demonstrates], ...data } })
/** 付款決策的例子表：`expects` 是空的時只給輸入。 */
const pay = (rows: readonly JsonObject[], expects: readonly string[] = ['paymentDecision.allowed'], inputs: readonly string[] = ['paymentMethod', 'paymentAmount']): JsonObject => ({ inputs: [...inputs], expects: [...expects], rows: [...rows] })

async function coverageOf(engine: FileNativePersistence, budget?: number): Promise<CoverageReport> {
	return computeCoverage(await indexOf(engine), budget === undefined ? {} : { examplesBudget: budget })
}

const rowOf = (report: CoverageReport, id: string): CoverageRow => report.rows.find(item => item.nodeId === id)!

/** 一條 Rule 的某一種目標：`[名稱, 結果]`，照目標的順序。 */
const results = (report: CoverageReport, rule: string, kind: ExampleTargetKind): readonly (readonly [string, string])[] =>
	rowOf(report, rule).exampleTargets.targets.filter(target => target.kind === kind).map(target => [target.key ?? target.event ?? target.path, target.result] as const)

const target = (report: CoverageReport, rule: string, kind: ExampleTargetKind, key: string): ExampleTarget =>
	rowOf(report, rule).exampleTargets.targets.find(item => item.kind === kind && item.key === key)!

/** Scenario 的例子列 ID，照順序。 */
async function rowIds(engine: FileNativePersistence, scenario: string): Promise<readonly string[]> {
	return ((await stored(engine, 'scenario', scenario)).examples as { rows: { id: string }[] }).rows.map(item => item.id)
}

describe('targets, hits and assertions of the examples (D455 point 1; 11 §6)', () => {
	it('counts the branch a row actually hits, not an equal output; a complete table still shows the branch no row hits, until a passing row hits it', async () => {
		// 兩列都是信用卡：都命中 card；兩個貨到付款的分支沒有列命中。codSmall 的輸出和 card 相同（允許），照樣不算命中。
		const both = await workspace([decision(), scenario('tmp:cards', 'tmp:decision', { examples: pay([row({ paymentMethod: 'card', paymentAmount: '100' }, { 'paymentDecision.allowed': true }), row({ paymentMethod: 'card', paymentAmount: '25000' }, { 'paymentDecision.allowed': true })]) })])
		const report = await coverageOf(both.engine)
		const rule = both.ids['tmp:decision']!
		expect(results(report, rule, 'decision_branch')).toEqual([['card', 'passed'], ['codSmall', 'not_hit'], ['codLarge', 'not_hit']])
		// 完整的表通過檢查器，依據照舊是證明（D455 只加報告，D264、D451 第 (6) 點不變）。
		expect(rowOf(report, rule).evidence.map(item => [item.kind, item.level])).toEqual([['scenario', 'examples'], ['decision_table', 'proved']])
		expect(rowOf(report, rule).strongestLevel).toBe('proved')
		// 分支用元素 ID 和規則的位置定位；有關的列指得出 Scenario 和列。
		const table = (await stored(both.engine, 'rule', rule)).decisionTable as { id: string; rules: { id: string }[] }
		const card = target(report, rule, 'decision_branch', 'card')
		expect(card).toMatchObject({ path: '/decisionTable/rules/0', table: table.id, branch: table.rules[0]!.id })
		const rows = await rowIds(both.engine, both.ids['tmp:cards']!)
		expect(card.rows).toEqual(rows.map(id => ({ scenarioId: both.ids['tmp:cards'], row: id, result: 'passed' })))
		expect(target(report, rule, 'decision_branch', 'codLarge').rows).toEqual([])
		// 決策表分支不附邊界覆蓋的建議：儲存格切換點的建議其他欄是抽樣填的，不一定命中這個分支。
		expect(target(report, rule, 'decision_branch', 'codSmall').suggestions).toBeUndefined()

		// 補一列命中拒絕的分支（codLarge）、預期值正確：那個缺口才消失，codSmall 仍然沒命中。
		const more = await workspace([decision(), scenario('tmp:cards', 'tmp:decision', { examples: pay([row({ paymentMethod: 'card', paymentAmount: '100' }, { 'paymentDecision.allowed': true }), row({ paymentMethod: 'card', paymentAmount: '25000' }, { 'paymentDecision.allowed': true }), row({ paymentMethod: 'cashOnDelivery', paymentAmount: '30000' }, { 'paymentDecision.allowed': false })]) })])
		const after = await coverageOf(more.engine)
		expect(results(after, more.ids['tmp:decision']!, 'decision_branch')).toEqual([['card', 'passed'], ['codSmall', 'not_hit'], ['codLarge', 'passed']])
		expect(target(after, more.ids['tmp:decision']!, 'decision_branch', 'codLarge').suggestions).toBeUndefined()
	})

	it('tells apart no expected value, a model that lacks an input, a wrong expected value and a right one on the same rows', async () => {
		const rule = (ids: Ids) => ids['tmp:decision']!
		const shippingRule = (ids: Ids) => ids['tmp:shipping']!
		// 同一列：信用卡 100 元；運費的列：明細 999、折價券 0（運費 80，沒有免運）。
		const card = { paymentMethod: 'card', paymentAmount: '100' }
		const lines = { items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' }
		const fee = (examples: JsonObject) => scenario('tmp:fee', 'tmp:shipping', { examples })
		const cases = [
			// 不填預期值：命中了（列給齊了表的輸入，求值到這個分支），沒有斷言。運費沒有預期欄，列不會求值到它：沒命中。
			{ name: 'no expected', table: pay([row(card)], []), shipping: { inputs: ['items', 'coupon'], expects: [], rows: [row(lines)] }, branch: 'no_expected', formula: 'not_hit' },
			// 讓模型缺輸入：例子表沒有付款金額、折價券的欄，求不出值。
			{ name: 'lacks an input', table: pay([row({ paymentMethod: 'card' }, { 'paymentDecision.allowed': true })], undefined, ['paymentMethod']), shipping: { inputs: ['items'], expects: ['shipping'], rows: [row({ items: lines.items }, { shipping: '80' })] }, branch: 'not_evaluable', formula: 'not_evaluable' },
			{ name: 'wrong', table: pay([row(card, { 'paymentDecision.allowed': false })]), shipping: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [row(lines, { shipping: '0' })] }, branch: 'mismatch', formula: 'mismatch' },
			{ name: 'right', table: pay([row(card, { 'paymentDecision.allowed': true })]), shipping: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [row(lines, { shipping: '80' })] }, branch: 'passed', formula: 'passed' },
		] as const
		const seen: string[] = []
		for (const item of cases) {
			const { engine, ids } = await workspace([decision(), scenario('tmp:pay', 'tmp:decision', { examples: item.table }), fee(item.shipping as unknown as JsonObject)])
			const report = await coverageOf(engine)
			const card = target(report, rule(ids), 'decision_branch', 'card')
			const shipping = target(report, shippingRule(ids), 'formula', 'shipping')
			// 門檻在 Predicate freeShipping 裡（運費讀它）：和運費一起經過，結果相同。
			const threshold = rowOf(report, shippingRule(ids)).exampleTargets.targets.find(found => found.kind === 'threshold')!
			expect([item.name, card.result, shipping.result, threshold.result]).toEqual([item.name, item.branch, item.formula, item.formula])
			if (item.branch !== 'not_evaluable') expect(card.rows.map(found => found.result)).toEqual([item.branch])
			seen.push(card.result)
			clearCoverageCaches()
		}
		expect(new Set(seen).size).toBe(4)
	})

	it('keeps a mismatch when another row passes, and does not let a walked eventPath stand for an effect nothing checks', async () => {
		const mixed = await workspace([decision(), scenario('tmp:pay', 'tmp:decision', { examples: pay([row({ paymentMethod: 'card', paymentAmount: '100' }, { 'paymentDecision.allowed': true }), row({ paymentMethod: 'card', paymentAmount: '200' }, { 'paymentDecision.allowed': false })]) })])
		const report = await coverageOf(mixed.engine)
		const card = target(report, mixed.ids['tmp:decision']!, 'decision_branch', 'card')
		expect(card.result).toBe('mismatch')
		expect(card.rows.map(item => item.result)).toEqual(['passed', 'mismatch'])

		// 帶 eventPath 的 Scenario 重放成功（Scenario 格有重放的標示），列只給輸入：運費的公式沒有任何列求值到，不算通過。
		const walked = await workspace([scenario('tmp:walk', 'tmp:shipping', { eventPath: { lifecycleId: 'tmp:payment', events: ['submit', 'paymentAccepted'] }, examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' })] } })])
		const walkedReport = await coverageOf(walked.engine)
		const shipping = rowOf(walkedReport, walked.ids['tmp:shipping']!)
		expect(shipping.scenarios.map(cell => cell.mark?.source)).toEqual(['event_path_replay'])
		expect(shipping.exampleTargets.counts.passed).toBe(0)
		expect(shipping.exampleTargets.targets.map(item => item.result)).toEqual(shipping.exampleTargets.targets.map(() => 'not_hit'))
		// 沒命中的門檻附上邊界覆蓋的建議的例子列（D347）：輸入填好，預期留空；和覆蓋的 `example.boundary_uncovered` 是同一份。
		const threshold = shipping.exampleTargets.targets.find(item => item.kind === 'threshold')!
		const boundary = walkedReport.findings.find(item => item.code === 'example.boundary_uncovered' && item.path === threshold.path)!
		expect(threshold.suggestions).toEqual(boundary.suggestions)
		expect(threshold.suggestions!.length).toBeGreaterThan(0)
		expect(threshold.suggestions!.every(item => item.reason === 'boundary' && !('expect' in item))).toBe(true)
	})

	it('reports guards and invariant anchors as the results on a state path', async () => {
		const invariant: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:invariant', data: { parent: 'tmp:order', statement: '等待付款時，折價券不超過小計。',
			expression: { predicates: { couponWithinSubtotal: { title: '折價券不超過小計', predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'subtotal' }] } } } },
			anchors: [{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'couponWithinSubtotal' }] } }
		const path = { lifecycleId: 'tmp:payment', events: ['submit', 'paymentAccepted'] }
		const order = (coupon: string, method: string, amount: string) => row({ items: [{ unitPrice: '500', quantity: '1' }], coupon, paymentMethod: method, paymentAmount: amount })
		// 第一列：折價券 100 ≤ 小計 500，信用卡付款成功（guard 成立）；第二列：折價券 600 > 小計 500，貨到付款 30000 元卻走了付款成功（決策不允許）。
		const { engine, ids } = await workspace([decision(true), invariant, scenario('tmp:paid', 'tmp:decision', { eventPath: path, examples: { inputs: ['items', 'coupon', 'paymentMethod', 'paymentAmount'], expects: [], rows: [order('100', 'card', '100'), order('600', 'cashOnDelivery', '30000')] } })])
		const report = await coverageOf(engine)
		const rule = ids['tmp:decision']!
		const guards = rowOf(report, rule).exampleTargets.targets.filter(item => item.kind === 'guard')
		expect(guards.map(item => [item.path, item.result, item.rows.map(found => found.result)])).toEqual([['/decisionTable/guards/0', 'mismatch', ['passed', 'mismatch']], ['/decisionTable/guards/1', 'not_hit', []]])
		expect(guards[0]!.lifecycleId).toBe(ids['tmp:payment'])
		// guard 的檢查經過那一刻決定結果的分支：card 通過、codLarge 不符；codSmall 沒有列命中。
		expect(results(report, rule, 'decision_branch')).toEqual([['card', 'passed'], ['codSmall', 'not_hit'], ['codLarge', 'mismatch']])
		const anchor = rowOf(report, ids['tmp:invariant']!).exampleTargets.targets.find(item => item.kind === 'invariant_anchor')!
		expect(anchor).toMatchObject({ path: '/anchors/0', anchor: 0, key: 'couponWithinSubtotal', lifecycleId: ids['tmp:payment'], result: 'mismatch' })
		expect(anchor.rows.map(item => item.result)).toEqual(['passed', 'mismatch'])
	})

	it('marks a proved unreachable branch apart from one no row hits, a Rule without targets as text only, and targets the budget left unchecked', async () => {
		// `first`：信用卡的第二條規則永遠被第一條蓋過，不會決定結果（檢查器證明的）。
		const shadowed: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:shadowed', data: { parent: 'tmp:order', statement: '信用卡接受，其他拒絕。',
			decisionTable: { key: 'shadowed', inputs: ['paymentMethod'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first',
				rules: [{ key: 'card', when: { paymentMethod: 'card' }, then: { ok: true } }, { key: 'cardAgain', when: { paymentMethod: 'card' }, then: { ok: false } }, { key: 'other', then: { ok: false } }] } } }
		const text: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:text', data: { parent: 'tmp:order', statement: '客服會在一天內回覆。' } }
		const { engine, ids } = await workspace([shadowed, text, scenario('tmp:pay', 'tmp:shadowed', { examples: { inputs: ['paymentMethod'], expects: ['shadowed.ok'], rows: [row({ paymentMethod: 'card' }, { 'shadowed.ok': true }), row({ paymentMethod: 'card' }, { 'shadowed.ok': true })] } })])
		const report = await coverageOf(engine)
		expect(results(report, ids['tmp:shadowed']!, 'decision_branch')).toEqual([['card', 'passed'], ['cardAgain', 'unreachable'], ['other', 'not_hit']])
		expect(rowOf(report, ids['tmp:text']!).exampleTargets).toEqual({ targets: [], counts: { not_hit: 0, unchecked: 0, unreachable: 0, no_expected: 0, not_evaluable: 0, mismatch: 0, passed: 0 }, textOnly: true })
		expect(rowOf(report, ids['tmp:shadowed']!).exampleTargets.textOnly).toBeUndefined()

		// 預算只夠第一列：第二列沒有檢查，它的預期欄可能經過的分支算求不出值；沒有列命中的分支是還沒檢查，不是沒命中；證明走不到的照舊。
		const tight = await coverageOf(engine, 1)
		const branches = rowOf(tight, ids['tmp:shadowed']!).exampleTargets.targets.filter(item => item.kind === 'decision_branch')
		expect(branches.map(item => [item.key, item.result, item.rows.map(found => found.result)])).toEqual([['card', 'passed', ['passed', 'not_evaluable']], ['cardAgain', 'unreachable', []], ['other', 'not_evaluable', ['not_evaluable']]])
		// 沒有任何列碰到的 Rule 的公式：還沒檢查。
		expect(results(tight, ids['tmp:shipping']!, 'formula')).toEqual([['shipping', 'unchecked']])
	})

	it('adds the report without changing what coverage counts, and the traceability matrix carries it with display names', async () => {
		const { engine, ids } = await workspace([decision(), scenario('tmp:cards', 'tmp:decision', { examples: pay([row({ paymentMethod: 'card', paymentAmount: '100' }, { 'paymentDecision.allowed': true })]) })])
		const index = await indexOf(engine)
		const report = await computeCoverage(index)
		// 覆蓋的診斷沒有新的種類（缺口只是報告，不進 readiness）。
		expect(new Set(report.findings.map(item => item.code))).toEqual(new Set(['example.boundary_uncovered', 'rule.normalization_hint'].filter(code => report.findings.some(item => item.code === code))))
		expect(report.gaps.every(gap => gap.code === 'coverage.no_evidence')).toBe(true)
		const counts = report.summary.exampleTargets.counts
		expect(Object.values(counts).reduce((sum, count) => sum + count, 0)).toBe(report.rows.reduce((sum, item) => sum + item.exampleTargets.targets.length, 0))
		expect(report.summary.exampleTargets.textOnly).toBe(report.rows.filter(item => item.exampleTargets.textOnly).length)

		const view = await traceabilityView(index, report)
		const matrixRow = view.rows.find(item => item.rule.id === ids['tmp:decision'])!
		const card = matrixRow.exampleTargets.targets.find(item => item.key === 'card')!
		expect(card.rows.map(item => [item.title, item.result])).toEqual([['cards', 'passed']])
		expect(view.summary.exampleTargets).toEqual(report.summary.exampleTargets)
	})
})
