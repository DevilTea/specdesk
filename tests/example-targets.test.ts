import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { clearCoverageCaches, computeCoverage, exampleTargetGaps, type CoverageReport, type CoverageRow } from '../src/platform/semantic/coverage'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { clearEventPathReplayCache } from '../src/platform/semantic/event-path'
import { NO_EXAMPLE_TARGETS, ruleExampleTargets, type ExampleTarget, type ExampleTargetKind } from '../src/platform/semantic/example-targets'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import type { LegacyLifecycleInput } from '../src/platform/semantic/lifecycle-import'
import { clearNameCache } from '../src/platform/semantic/names'
import { traceabilityView } from '../src/platform/semantic/traceability-view'
import type { CoverageGapKind } from '../src/platform/workspace/settings'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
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
// owner 2026-12-19 的決定（phase-1 那一項、11 §6 的現況）：
// (A) 預期值的計算經過它就算斷言（表的輸出欄算到決定結果的分支、guard 步驟、invariant 隱含 true 都算）。
// (B) 決策表分支沒命中時先不附建議的例子列，只指出目標。
// (C) 通過傳給經過的全部目標；不符只給直接寫預期值的目標（和它自己的分支、門檻），上游經過的定義是 `inconclusive`（有關的列不符，無法判斷）。
// 經過、命中只算實際讀到值的定義：`if` 沒走到的一邊不算（review 的 probe）。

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


/** 目標的有關 Scenario：`[Scenario ID, 每一種結果的列數]`。 */
const countsOf = (target: ExampleTarget) => target.scenarios.map(item => [item.scenarioId, item.counts] as const)

const money = (value: string): JsonObject => ({ literal: { type: 'money', currency: 'TWD', value } })
/**
 * review 的 probe：`codFee` 故意寫錯（折價券加 999；折價券至少 50 才加，裡面有一個門檻）；`fee` 折價券超過 100 是 0，否則讀 `codFee`。`codFee` 是 `fee` 的依賴，
 * 求值時照樣先算好（門檻的比較也算到），但沒有被讀到就不算經過。
 */
const FEE: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:fee', data: { parent: 'tmp:order', statement: '折價券超過 100 元時免手續費，否則收貨到付款手續費。', expression: { formulas: {
	codFee: { title: '貨到付款手續費', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' }, expression: { op: 'if', condition: { op: 'gte', args: [{ noun: 'coupon' }, money('50')] }, then: { op: 'add', args: [{ noun: 'coupon' }, money('999')] }, else: money('999') } },
	fee: { title: '手續費', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' }, expression: { op: 'if', condition: { op: 'gt', args: [{ noun: 'coupon' }, money('100')] }, then: money('0'), else: { formula: 'codFee' } } },
} } } }
const feeRows = (rows: readonly JsonObject[]): JsonObject => ({ inputs: ['coupon'], expects: ['fee'], rows: [...rows] })

describe('the D455 target gaps are E-level coverage gaps the Workspace settings can make block G2 (21 §4, 20 §2, D455 (1) revised by D472)', () => {
	it('counts a target without a passing row as a gap, and lists those gaps under readiness.blocking only when exampleTargets is set', async () => {
		const both = await workspace([decision(), scenario('tmp:cards', 'tmp:decision', { examples: pay([row({ paymentMethod: 'card', paymentAmount: '100' }, { 'paymentDecision.allowed': true })]) })])
		const rule = both.ids['tmp:decision']!
		const report = await coverageOf(both.engine)
		// 通過的 card 不是缺口；沒命中的兩個貨到付款分支是，位置是目標在 Rule 檔案裡的位置。
		const gaps = exampleTargetGaps(report.rows.filter(item => item.nodeId === rule), true)
		expect(gaps.map(gap => [gap.code, gap.nodeId, gap.path, gap.blocking])).toEqual(['codSmall', 'codLarge'].map(key => ['coverage.example_target', rule, target(report, rule, 'decision_branch', key).path, true]))
		// 覆蓋報告本身的 gaps 不變（只有測試依據的缺口，D455 (4)）。
		expect(report.gaps.every(gap => gap.code === 'coverage.no_evidence')).toBe(true)
		const index = await indexOf(both.engine)
		const handoff = (blockingCoverageGaps?: readonly CoverageGapKind[]) => buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: rule, gitCommit: 'commit-1', threads: async () => [], ...(blockingCoverageGaps ? { blockingCoverageGaps: new Set(blockingCoverageGaps) } : {}) })
		const targetGaps = (list: readonly { kind: string; finding: { code: string; node?: string; path: string } }[]) => list.filter(item => item.finding.code === 'coverage.example_target').map(item => [item.finding.node, item.finding.path])
		const expected = ['codSmall', 'codLarge'].map(key => [rule, target(report, rule, 'decision_branch', key).path])
		// 預設不擋，也不列進 readiness（只在覆蓋報告裡，D455 (4)）。
		const byDefault = await handoff()
		expect(targetGaps(byDefault.readiness.blocking)).toEqual([])
		expect(targetGaps(byDefault.readiness.advisory)).toEqual([])
		const strict = await handoff(['exampleTargets'])
		expect(targetGaps(strict.readiness.blocking)).toEqual(expected)
		expect(strict.readiness.blocking.filter(item => item.finding.code === 'coverage.example_target').every(item => item.kind === 'coverageGap')).toBe(true)
		// 只列 testBasis 時 D455 的目標缺口照樣不列。
		expect(targetGaps((await handoff(['testBasis'])).readiness.blocking)).toEqual([])
	})
})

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
		// 分支用元素 ID 和規則的位置定位；有關的 Scenario 帶每一種結果的列數和得出結果的列。
		const table = (await stored(both.engine, 'rule', rule)).decisionTable as { id: string; rules: { id: string }[] }
		const card = target(report, rule, 'decision_branch', 'card')
		expect(card).toMatchObject({ path: '/decisionTable/rules/0', table: table.id, branch: table.rules[0]!.id })
		expect(card.scenarios).toEqual([{ scenarioId: both.ids['tmp:cards'], counts: { passed: 2 }, rows: await rowIds(both.engine, both.ids['tmp:cards']!) }])
		expect(target(report, rule, 'decision_branch', 'codLarge').scenarios).toEqual([])
		// 決策表分支不指向建議的例子列（owner 2026-12-19：先不附，只指出目標）。
		expect(target(report, rule, 'decision_branch', 'codSmall')).not.toHaveProperty('boundaryFinding')

		// 補一列命中拒絕的分支（codLarge）、預期值正確：那個缺口才消失，codSmall 仍然沒命中。
		const more = await workspace([decision(), scenario('tmp:cards', 'tmp:decision', { examples: pay([row({ paymentMethod: 'card', paymentAmount: '100' }, { 'paymentDecision.allowed': true }), row({ paymentMethod: 'card', paymentAmount: '25000' }, { 'paymentDecision.allowed': true }), row({ paymentMethod: 'cashOnDelivery', paymentAmount: '30000' }, { 'paymentDecision.allowed': false })]) })])
		const after = await coverageOf(more.engine)
		expect(results(after, more.ids['tmp:decision']!, 'decision_branch')).toEqual([['card', 'passed'], ['codSmall', 'not_hit'], ['codLarge', 'passed']])
	})

	it('tells apart no expected value, a model that lacks an input, a wrong expected value and a right one on the same rows; a mismatch goes only to the direct target', async () => {
		// 同一列：信用卡 100 元；運費的列：明細 999、折價券 0（運費 80，沒有免運）。運費讀免運（Predicate，門檻在裡面），免運讀折扣後金額，折扣後金額讀小計（另一條 Rule）。
		const card = { paymentMethod: 'card', paymentAmount: '100' }
		const lines = { items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' }
		const fee = (examples: JsonObject) => scenario('tmp:fee', 'tmp:shipping', { examples })
		const cases = [
			// 不填預期值：命中了（列給齊了表的輸入，求值到這個分支），沒有斷言。運費沒有預期欄，列不會求值到它：沒命中。
			{ name: 'no expected', table: pay([row(card)], []), shipping: { inputs: ['items', 'coupon'], expects: [], rows: [row(lines)] }, branch: 'no_expected', formula: 'not_hit', threshold: 'not_hit', subtotal: 'not_hit' },
			// 讓模型缺輸入：例子表沒有付款金額、折價券的欄，求不出值（閉包裡的每個定義和門檻都是）。
			{ name: 'lacks an input', table: pay([row({ paymentMethod: 'card' }, { 'paymentDecision.allowed': true })], undefined, ['paymentMethod']), shipping: { inputs: ['items'], expects: ['shipping'], rows: [row({ items: lines.items }, { shipping: '80' })] }, branch: 'not_evaluable', formula: 'not_evaluable', threshold: 'not_evaluable', subtotal: 'not_evaluable' },
			// 填錯：直接寫預期值的運費是不符；它讀到的免運（和裡面的門檻）、上游的小計無法判斷（owner 2026-12-19 的 C）。
			{ name: 'wrong', table: pay([row(card, { 'paymentDecision.allowed': false })]), shipping: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [row(lines, { shipping: '0' })] }, branch: 'mismatch', formula: 'mismatch', threshold: 'inconclusive', subtotal: 'inconclusive' },
			// 填對：通過傳給經過的全部目標。
			{ name: 'right', table: pay([row(card, { 'paymentDecision.allowed': true })]), shipping: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [row(lines, { shipping: '80' })] }, branch: 'passed', formula: 'passed', threshold: 'passed', subtotal: 'passed' },
		] as const
		const seen: string[] = []
		for (const item of cases) {
			const { engine, ids } = await workspace([decision(), scenario('tmp:pay', 'tmp:decision', { examples: item.table }), fee(item.shipping as unknown as JsonObject)])
			const report = await coverageOf(engine)
			const card = target(report, ids['tmp:decision']!, 'decision_branch', 'card')
			const shipping = target(report, ids['tmp:shipping']!, 'formula', 'shipping')
			const threshold = rowOf(report, ids['tmp:shipping']!).exampleTargets.targets.find(found => found.kind === 'threshold')!
			const subtotal = target(report, ids['tmp:subtotal']!, 'formula', 'subtotal')
			expect([item.name, card.result, shipping.result, threshold.result, subtotal.result]).toEqual([item.name, item.branch, item.formula, item.threshold, item.subtotal])
			expect(countsOf(card)).toEqual([[ids['tmp:pay'], { [item.branch]: 1 }]])
			// Feature 頁用的 `scenarioRows`：一列只算一次，取它碰到的這條 Rule 的目標裡最強的結果（D457、D476）；填錯時運費不符、門檻無法判斷，那一列算不符。
			const strongest = { 'no expected': undefined, 'lacks an input': 'not_evaluable', 'wrong': 'mismatch', 'right': 'passed' }[item.name]
			expect(rowOf(report, ids['tmp:shipping']!).exampleTargets.scenarioRows).toEqual(strongest === undefined ? undefined : [{ scenarioId: ids['tmp:fee'], counts: { [strongest]: 1 } }])
			expect(rowOf(report, ids['tmp:decision']!).exampleTargets.scenarioRows).toEqual([{ scenarioId: ids['tmp:pay'], counts: { [item.branch]: 1 } }])
			// 通過時分得出直接寫預期值的（運費）和只是上游經過的（小計）：文字不把上游寫成它自己的預期值一致。
			if (item.name === 'right') expect([shipping.passedVia, subtotal.passedVia]).toEqual(['direct', 'upstream'])
			else expect([shipping, subtotal].some(found => 'passedVia' in found)).toBe(false)
			seen.push(card.result)
			clearCoverageCaches()
		}
		expect(new Set(seen).size).toBe(4)
	})

	it('counts only the definitions a row actually reads: the side an if does not take is neither hit nor asserted (review probe)', async () => {
		// 折價券 200：fee 走 then（0），沒有讀 codFee。預期 fee = 0 通過，codFee 照樣沒命中，不算通過。
		const taken = await workspace([FEE, scenario('tmp:big', 'tmp:fee', { examples: feeRows([row({ coupon: '200' }, { fee: '0' })]) })])
		const report = await coverageOf(taken.engine)
		const rule = taken.ids['tmp:fee']!
		expect(results(report, rule, 'formula')).toEqual([['codFee', 'not_hit'], ['fee', 'passed']])
		// fee 的門檻算到了；codFee 的門檻只在沒有被讀到的計算裡算到，照樣沒命中。
		expect([...results(report, rule, 'threshold')].sort()).toEqual([['codFee', 'not_hit'], ['fee', 'passed']])

		// 折價券 50：fee 走 else，讀 codFee。需求是 80，codFee 寫錯算出 1049：fee 直接寫預期值，是不符；codFee 是上游，無法判斷（不算不符）。
		const other = await workspace([FEE, scenario('tmp:small', 'tmp:fee', { examples: feeRows([row({ coupon: '50' }, { fee: '80' })]) })])
		const wrong = await coverageOf(other.engine)
		expect(results(wrong, other.ids['tmp:fee']!, 'formula')).toEqual([['codFee', 'inconclusive'], ['fee', 'mismatch']])
		// fee 自己的門檻跟著 fee 是不符；codFee 的門檻是上游，無法判斷。
		expect([...results(wrong, other.ids['tmp:fee']!, 'threshold')].sort()).toEqual([['codFee', 'inconclusive'], ['fee', 'mismatch']])
		expect(wrong.summary.exampleTargets.counts).toMatchObject({ inconclusive: 2, mismatch: 2 })
	})

	it('keeps a mismatch when another row passes, and does not let a walked eventPath stand for an effect nothing checks', async () => {
		const mixed = await workspace([decision(), scenario('tmp:pay', 'tmp:decision', { examples: pay([row({ paymentMethod: 'card', paymentAmount: '100' }, { 'paymentDecision.allowed': true }), row({ paymentMethod: 'card', paymentAmount: '200' }, { 'paymentDecision.allowed': false })]) })])
		const report = await coverageOf(mixed.engine)
		const card = target(report, mixed.ids['tmp:decision']!, 'decision_branch', 'card')
		expect(card.result).toBe('mismatch')
		// 得出結果的列是不符的那一列。
		expect(card.scenarios).toEqual([{ scenarioId: mixed.ids['tmp:pay'], counts: { passed: 1, mismatch: 1 }, rows: [(await rowIds(mixed.engine, mixed.ids['tmp:pay']!))[1]] }])

		// 帶 eventPath 的 Scenario 重放成功（Scenario 格有重放的標示），列只給輸入：運費的公式沒有任何列求值到，不算通過。
		const walked = await workspace([scenario('tmp:walk', 'tmp:shipping', { eventPath: { lifecycleId: 'tmp:payment', events: ['submit', 'paymentAccepted'] }, examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' })] } })])
		const walkedReport = await coverageOf(walked.engine)
		const shipping = rowOf(walkedReport, walked.ids['tmp:shipping']!)
		expect(shipping.scenarios.map(cell => cell.mark?.source)).toEqual(['event_path_replay'])
		expect(shipping.exampleTargets.counts.passed).toBe(0)
		expect(shipping.exampleTargets.targets.map(item => item.result)).toEqual(shipping.exampleTargets.targets.map(() => 'not_hit'))
		// 沒命中的門檻指向邊界覆蓋的 `example.boundary_uncovered`（建議的例子列在那一筆，輸入填好、預期留空，D347），不另外複製一份。
		const threshold = shipping.exampleTargets.targets.find(item => item.kind === 'threshold')!
		expect(threshold).toMatchObject({ boundaryFinding: true })
		expect(threshold).not.toHaveProperty('suggestions')
		const boundary = walkedReport.findings.filter(item => item.nodeId === walked.ids['tmp:shipping'])
		const suggested = boundary.find(item => item.code === 'example.boundary_uncovered' && item.path === threshold.path && item.target === threshold.definition)!
		expect(suggested.suggestions!.length).toBeGreaterThan(0)
		expect(suggested.suggestions!.every(item => item.reason === 'boundary' && !('expect' in item))).toBe(true)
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
		expect(guards.map(item => [item.path, item.lifecycleId, item.result, countsOf(item)])).toEqual([['/decisionTable/guards/0', ids['tmp:payment'], 'mismatch', [[ids['tmp:paid'], { passed: 1, mismatch: 1 }]]], ['/decisionTable/guards/1', ids['tmp:payment'], 'not_hit', []]])
		// guard 的檢查經過那一刻決定結果的分支：card 通過、codLarge 不符；codSmall 沒有列命中。
		expect(results(report, rule, 'decision_branch')).toEqual([['card', 'passed'], ['codSmall', 'not_hit'], ['codLarge', 'mismatch']])
		// invariant 錨點和它的 Predicate 是直接目標（隱含預期成立）：第二列不符。Predicate 讀的小計是上游：第一列通過，第二列無法判斷，通過蓋過無法判斷。
		const anchor = rowOf(report, ids['tmp:invariant']!).exampleTargets.targets.find(item => item.kind === 'invariant_anchor')!
		expect(anchor).toMatchObject({ path: '/anchors/0', anchor: 0, key: 'couponWithinSubtotal', lifecycleId: ids['tmp:payment'], result: 'mismatch' })
		expect(countsOf(anchor)).toEqual([[ids['tmp:paid'], { passed: 1, mismatch: 1 }]])
		expect(target(report, ids['tmp:invariant']!, 'predicate', 'couponWithinSubtotal').result).toBe('mismatch')
		expect(countsOf(target(report, ids['tmp:subtotal']!, 'formula', 'subtotal'))).toEqual([[ids['tmp:paid'], { passed: 1, inconclusive: 1 }]])
		expect(target(report, ids['tmp:subtotal']!, 'formula', 'subtotal').result).toBe('passed')

		// 同一個 guard 的事件錨在兩份 Lifecycle 上時，每份 Lifecycle 各是一個目標，不只取第一個錨點。
		const index = await indexOf(engine)
		const data = (await stored(engine, 'rule', rule)) as JsonObject & { anchors: JsonObject[] }
		const another = '01a2755a-0000-7000-8000-000000000001'
		const twice = { ...data, anchors: [...data.anchors, { ...data.anchors[0]!, lifecycleId: another }] }
		const split = ruleExampleTargets(indexWorld(index), rule, twice, NO_EXAMPLE_TARGETS).targets.filter(item => item.kind === 'guard')
		expect(split.map(item => [item.path, item.lifecycleId])).toEqual([['/decisionTable/guards/0', ids['tmp:payment']], ['/decisionTable/guards/0', another], ['/decisionTable/guards/1', ids['tmp:payment']]])
	})

	it('marks a proved unreachable branch, a Rule without targets as text only, and as not checked yet only what the rows the budget skipped could reach', async () => {
		// `first`：信用卡的第二條規則永遠被第一條蓋過，不會決定結果（檢查器證明的）。
		const shadowed: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:shadowed', data: { parent: 'tmp:order', statement: '信用卡接受，其他拒絕。',
			decisionTable: { key: 'shadowed', inputs: ['paymentMethod'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first',
				rules: [{ key: 'card', when: { paymentMethod: 'card' }, then: { ok: true } }, { key: 'cardAgain', when: { paymentMethod: 'card' }, then: { ok: false } }, { key: 'other', then: { ok: false } }] } } }
		const text: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:text', data: { parent: 'tmp:order', statement: '客服會在一天內回覆。' } }
		const lines = { items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' }
		const { engine, ids } = await workspace([decision(), shadowed, text,
			scenario('tmp:pay', 'tmp:shadowed', { examples: { inputs: ['paymentMethod'], expects: ['shadowed.ok'], rows: [row({ paymentMethod: 'card' }, { 'shadowed.ok': true }), row({ paymentMethod: 'card' }, { 'shadowed.ok': true })] } }),
			scenario('tmp:ship', 'tmp:shipping', { examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [row(lines, { shipping: '80' })] } })])
		const report = await coverageOf(engine)
		expect(results(report, ids['tmp:shadowed']!, 'decision_branch')).toEqual([['card', 'passed'], ['cardAgain', 'unreachable'], ['other', 'not_hit']])
		expect(rowOf(report, ids['tmp:text']!).exampleTargets).toEqual({ targets: [], counts: { not_hit: 0, unchecked: 0, unreachable: 0, no_expected: 0, not_evaluable: 0, inconclusive: 0, mismatch: 0, passed: 0 }, textOnly: true })
		expect(rowOf(report, ids['tmp:shadowed']!).exampleTargets.textOnly).toBeUndefined()
		expect(results(report, ids['tmp:shipping']!, 'formula')).toEqual([['shipping', 'passed']])

		// 預算只夠第一列：pay 的第二列和 ship 的列沒有檢查。它們可能碰到的目標（shadowed 表的分支、運費的閉包）沒有別的列時是還沒檢查；
		// 沒有檢查的列碰不到的目標（付款決策表的分支）照舊是沒命中；證明走不到的照舊。
		const tight = await coverageOf(engine, 1)
		const branches = rowOf(tight, ids['tmp:shadowed']!).exampleTargets.targets.filter(item => item.kind === 'decision_branch')
		expect(branches.map(item => [item.key, item.result, countsOf(item)])).toEqual([['card', 'passed', [[ids['tmp:pay'], { passed: 1, unchecked: 1 }]]], ['cardAgain', 'unreachable', []], ['other', 'unchecked', [[ids['tmp:pay'], { unchecked: 1 }]]]])
		expect(results(tight, ids['tmp:shipping']!, 'formula')).toEqual([['shipping', 'unchecked']])
		expect(results(tight, ids['tmp:subtotal']!, 'formula')).toEqual([['subtotal', 'unchecked'], ['discounted', 'unchecked']])
		expect(results(tight, ids['tmp:decision']!, 'decision_branch')).toEqual([['card', 'not_hit'], ['codSmall', 'not_hit'], ['codLarge', 'not_hit']])
	})

	it('counts as not checked yet the branches a skipped row reaches only through a table it gives every input of (D380)', async () => {
		// 兩列只給輸入、沒有預期欄：每一列給齊了付款決策表的輸入，求這張表（D380）。預算只夠第一列：第二列（貨到付款 30000，會走 codLarge）沒有檢查。
		const { engine, ids } = await workspace([decision(), scenario('tmp:inputs', 'tmp:decision', { examples: pay([row({ paymentMethod: 'card', paymentAmount: '1' }), row({ paymentMethod: 'cashOnDelivery', paymentAmount: '30000' })], []) })])
		expect(results(await coverageOf(engine), ids['tmp:decision']!, 'decision_branch')).toEqual([['card', 'no_expected'], ['codSmall', 'not_hit'], ['codLarge', 'no_expected']])
		clearCoverageCaches()
		const tight = await coverageOf(engine, 1)
		expect(results(tight, ids['tmp:decision']!, 'decision_branch')).toEqual([['card', 'no_expected'], ['codSmall', 'unchecked'], ['codLarge', 'unchecked']])
		expect(countsOf(target(tight, ids['tmp:decision']!, 'decision_branch', 'codLarge'))).toEqual([[ids['tmp:inputs'], { unchecked: 1 }]])
	})

	it('counts the thresholds a computation stopped before as not computable, not as not hit (evaluation limit)', async () => {
		// 四次方超過位數的上限（bedrock 的 `maxDigits`，EVALUATION_LIMIT）：Predicate 的比較還沒算到就停了。門檻和公式一樣是求不出值，不是沒命中、也不指向建議的例子列。
		const power: SemanticOperation[] = [
			{ op: 'create', kind: 'noun', alias: 'tmp:base', data: { key: 'base', title: '底數', definition: '一個整數。', type: { type: 'integer' } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:power', data: { parent: 'tmp:order', statement: '底數的四次方至少 10 時算大。', expression: {
				formulas: { fourth: { title: '四次方', type: { type: 'integer' }, expression: { op: 'mul', args: [{ op: 'mul', args: [{ noun: 'base' }, { noun: 'base' }] }, { op: 'mul', args: [{ noun: 'base' }, { noun: 'base' }] }] } } },
				predicates: { large: { title: '大', predicate: { op: 'gte', args: [{ formula: 'fourth' }, { literal: { type: 'integer', value: '10' } }] } } },
			} } },
		]
		const { engine, ids } = await workspace([...power, scenario('tmp:huge', 'tmp:power', { examples: { inputs: ['base'], expects: ['large'], rows: [row({ base: `1${'0'.repeat(300)}` }, { large: true })] } })])
		const report = await coverageOf(engine)
		const rule = ids['tmp:power']!
		expect(results(report, rule, 'predicate')).toEqual([['large', 'not_evaluable']])
		const thresholds = rowOf(report, rule).exampleTargets.targets.filter(item => item.kind === 'threshold')
		expect(thresholds.map(item => item.result)).toEqual(['not_evaluable'])
		expect(thresholds[0]).not.toHaveProperty('boundaryFinding')
	})

	it('adds the report without changing what coverage counts, and the traceability matrix carries it with display names', async () => {
		const { engine, ids } = await workspace([decision(), scenario('tmp:cards', 'tmp:decision', { examples: pay([row({ paymentMethod: 'card', paymentAmount: '100' }, { 'paymentDecision.allowed': true })]) })])
		const index = await indexOf(engine)
		const report = await computeCoverage(index)
		expect(report.gaps.every(gap => gap.code === 'coverage.no_evidence')).toBe(true)
		const counts = report.summary.exampleTargets.counts
		expect(Object.values(counts).reduce((sum, count) => sum + count, 0)).toBe(report.rows.reduce((sum, item) => sum + item.exampleTargets.targets.length, 0))
		expect(report.summary.exampleTargets.textOnly).toBe(report.rows.filter(item => item.exampleTargets.textOnly).length)

		const view = await traceabilityView(index, report)
		const matrixRow = view.rows.find(item => item.rule.id === ids['tmp:decision'])!
		const card = matrixRow.exampleTargets.targets.find(item => item.key === 'card')!
		expect(card.scenarios.map(item => [item.title, item.counts])).toEqual([['cards', { passed: 1 }]])
		expect(view.summary.exampleTargets).toEqual(report.summary.exampleTargets)
		// Feature 頁用的 `scenarioRows` 不進追溯矩陣和 `get_coverage`（回應的形狀不變）。
		expect(report.rows.find(item => item.nodeId === ids['tmp:decision'])!.exampleTargets.scenarioRows).toBeDefined()
		expect(view.rows.some(item => 'scenarioRows' in item.exampleTargets)).toBe(false)
	})
})

// D476 (A)：預期值的計算經過一個目標就算斷言；after 欄的值由 `effect` 算出來，`effect` 讀到的公式和門檻也在路上（(C)：不符時它們無法判斷）。
describe('the definitions an effect reads count for the expected values that go through the effect (D476 (A), D464)', () => {
	const integer = (value: string): JsonObject => ({ literal: { type: 'integer', value } })
	const number = { type: 'integer', min: '0', max: '999' }
	const noun = (key: string, type: JsonObject, extra: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key} 的說明。`, type, ...extra } })
	/** 買票：`points` 扣掉 `price`（超過 3 張是 `bulk`，否則是 `single`），`visits` 加 `visit`，`log` 用 `edit` 加一筆 `fee`。 */
	const BUY = (set: JsonObject, choices: readonly string[] = []): readonly SemanticOperation[] => [
		noun('count', number), noun('points', number), noun('visits', number),
		noun('log', { type: 'list', maxItems: 3, fields: [{ key: 'paid', type: number }] }),
		noun('rest', number, { definedBy: { formula: 'restOf' } }),
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '買票', summary: '用點數買票。' } },
		{ op: 'create', kind: 'operation', alias: 'tmp:buy', data: { key: 'buy', title: '買票', params: ['count'], outcomes: [{ key: 'bought', code: 'BOUGHT', title: '買到', kind: 'success', changes: Object.keys(set), ...(choices.length === 0 ? {} : { choices: [...choices] }) }] } },
		{ op: 'create', kind: 'rule', alias: 'tmp:price', data: { parent: 'tmp:f', statement: '票價。', expression: { formulas: {
			single: { type: number, expression: { op: 'mul', args: [{ noun: 'count' }, integer('10')] } },
			bulk: { type: number, expression: integer('35') },
			price: { type: number, expression: { op: 'if', condition: { op: 'gt', args: [{ noun: 'count' }, integer('3')] }, then: { formula: 'bulk' }, else: { formula: 'single' } } },
			visit: { type: number, expression: integer('1') },
		} } } },
		{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '剩下的點數和上限。', expression: {
			formulas: { restOf: { type: { noun: 'rest' }, expression: { op: 'add', args: [{ noun: 'points' }, integer('1')] } } },
			predicates: { capped: { predicate: { op: 'lte', args: [{ noun: 'points' }, integer('900')] } } },
		} } },
		{ op: 'create', kind: 'rule', alias: 'tmp:fx', data: { parent: 'tmp:f', statement: '買票之後。', anchors: [{ operationId: 'buy', kind: 'effect', outcome: 'bought' }], expression: { effects: [{ outcome: 'bought', set }] } } },
	]
	const POINTS: JsonObject = { op: 'sub', args: [{ noun: 'points' }, { formula: 'price' }] }
	const VISITS: JsonObject = { op: 'add', args: [{ noun: 'visits' }, { formula: 'visit' }] }

	async function buy(set: JsonObject, expects: readonly (JsonObject | string)[], rows: readonly JsonObject[], options: Readonly<{ inputs?: readonly string[]; more?: readonly SemanticOperation[]; budget?: number; choices?: readonly string[] }> = {}) {
		const { engine } = await expressionWorkspace(cleanup)
		const ids = (await write(engine, [...BUY(set, options.choices), ...options.more ?? [], { op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '買票', when: ['顧客 {{ref:buy}}'], then: ['看到結果'], demonstrates: ['tmp:fx'], examples: { inputs: [...options.inputs ?? ['count', 'points', 'visits']], expects: [...expects], rows: [...rows] } } }])).aliases
		const report = await coverageOf(engine, options.budget)
		return {
			report, ids,
			formulas: Object.fromEntries(results(report, ids['tmp:price']!, 'formula')),
			thresholds: rowOf(report, ids['tmp:price']!).exampleTargets.targets.filter(item => item.kind === 'threshold').map(item => item.result),
			effects: rowOf(report, ids['tmp:fx']!).exampleTargets.targets.filter(item => item.kind === 'effect').map(item => item.result),
		}
	}
	const values = { count: '2', points: '100', visits: '5' }

	it('asserts the formulas and thresholds the value of an after column went through, not the side an if does not take', async () => {
		const found = await buy({ points: POINTS }, [{ after: 'points' }], [row(values, { 'after.points': '80' })])
		expect(found).toMatchObject({ formulas: { price: 'passed', single: 'passed', bulk: 'not_hit' }, thresholds: ['passed'], effects: ['passed'] })
		// 沒有直接寫它的預期值，只是經過。
		expect(target(found.report, found.ids['tmp:price']!, 'formula', 'price').passedVia).toBe('upstream')
	})

	it('gives a mismatch only to the effect, and leaves what it read inconclusive (C)', async () => {
		expect(await buy({ points: POINTS }, [{ after: 'points' }], [row(values, { 'after.points': '81' })]))
			.toMatchObject({ formulas: { price: 'inconclusive', single: 'inconclusive', bulk: 'not_hit' }, thresholds: ['inconclusive'], effects: ['mismatch'] })
	})

	it('only counts a hit for what the effect computes and the row expects no value of, and nothing when the row does not apply the effect', async () => {
		// 同一筆 `effect` 也算了 `visits`，但是這一列沒有寫它的預期值。
		expect((await buy({ points: POINTS, visits: VISITS }, [{ after: 'points' }, { after: 'visits' }], [row(values, { 'after.points': '80' })])).formulas)
			.toEqual({ price: 'passed', single: 'passed', bulk: 'not_hit', visit: 'no_expected' })
		// 只有結果欄的列不套用 `effect`（11 §6：沒命中的照樣是 `not_hit`）。
		expect(await buy({ points: POINTS }, [{ outcome: true }], [row(values, { outcome: 'bought' })]))
			.toMatchObject({ formulas: { price: 'not_hit', single: 'not_hit', bulk: 'not_hit', visit: 'not_hit' }, thresholds: ['not_hit'], effects: ['not_hit'] })
	})

	it('counts them as not computable when the row lacks an input the effect reads', async () => {
		expect((await buy({ points: POINTS }, [{ after: 'points' }], [row({ points: '100' }, { 'after.points': '80' })], { inputs: ['points'] })))
			.toMatchObject({ formulas: { price: 'not_evaluable', single: 'not_evaluable', bulk: 'not_evaluable', visit: 'not_hit' }, thresholds: ['not_evaluable'], effects: ['not_evaluable'] })
	})

	it('follows the effect from a noun computed after the operation and from an invariant, only through the nouns they read', async () => {
		const set = { points: POINTS, visits: VISITS }
		// `rest` 由定義算出，讀操作後的 `points`，不讀 `visits`。
		expect(await buy(set, [{ after: 'rest' }], [row(values, { 'after.rest': '81' })]))
			.toMatchObject({ formulas: { price: 'passed', single: 'passed', bulk: 'not_hit', visit: 'no_expected' }, thresholds: ['passed'], effects: ['passed'] })
		const invariant: SemanticOperation = { op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '點數有上限。', anchors: [{ operationId: 'buy', kind: 'invariant', outcome: 'bought', predicate: 'capped' }] } }
		expect(await buy(set, [{ outcome: true }], [row(values, { outcome: 'bought' })], { more: [invariant] }))
			.toMatchObject({ formulas: { price: 'passed', single: 'passed', bulk: 'not_hit', visit: 'no_expected' }, thresholds: ['passed'], effects: ['passed'] })
	})

	it('works the same when an edit changes the number of items', async () => {
		const set = { log: { edit: { add: [{ record: { paid: { formula: 'price' } } }] } }, visits: VISITS }
		const inputs = ['count', 'log', 'visits']
		const given = { count: '4', log: [], visits: '5' }
		expect(await buy(set, [{ after: 'log' }], [row(given, { 'after.log': [{ paid: '35' }] })], { inputs }))
			.toMatchObject({ formulas: { price: 'passed', single: 'not_hit', bulk: 'passed' }, thresholds: ['passed'], effects: ['passed'] })
	})

	/** 一條只有公式的 Rule。 */
	const formulas = (alias: string, given: JsonObject): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias.slice(4)} 的算法。`, expression: { formulas: given } } })
	const over = (limit: string, then: JsonObject, otherwise: JsonObject): JsonObject => ({ type: number, expression: { op: 'if', condition: { op: 'gt', args: [{ noun: 'count' }, integer(limit)] }, then, else: otherwise } })
	const boundariesOf = (found: Awaited<ReturnType<typeof buy>>, alias: string) => {
		const { rows, thresholds } = rowOf(found.report, found.ids[alias]!).boundaries!
		const missing = found.report.findings.filter(item => item.nodeId === found.ids[alias] && item.code === 'example.boundary_uncovered' && item.path.includes('/condition')).length
		return { rows, covered: thresholds.covered, total: thresholds.total, missing }
	}

	describe('boundary coverage counts the comparisons an effect reads (11 §6, D328)', () => {
		const bought = (count: string, left: string) => row({ ...values, count }, { 'after.points': left })

		it('needs a row on each side of the threshold, one apart', async () => {
			// `count > 3` 的切換點是 3 和 4。
			expect(boundariesOf(await buy({ points: POINTS }, [{ after: 'points' }], [bought('3', '70'), bought('4', '65')]), 'tmp:price')).toEqual({ rows: 2, covered: 1, total: 1, missing: 0 })
			expect(boundariesOf(await buy({ points: POINTS }, [{ after: 'points' }], [bought('3', '70'), bought('5', '65')]), 'tmp:price')).toEqual({ rows: 2, covered: 0, total: 1, missing: 1 })
		})

		it('counts a row that reads a Predicate without any comparison in it', async () => {
			const more: SemanticOperation[] = [{ op: 'create', kind: 'noun', alias: 'tmp:coupon', data: { key: 'coupon', title: '折價券', definition: '這次用的折價券。', type: { type: 'text', optional: true } } as JsonObject },
				{ op: 'create', kind: 'rule', alias: 'tmp:used', data: { parent: 'tmp:f', statement: '有沒有用折價券。', expression: { predicates: { couponUsed: { predicate: { op: 'isPresent', args: [{ noun: 'coupon' }] } } } } } as JsonObject }]
			const set: JsonObject = { points: { op: 'if', condition: { predicate: 'couponUsed' }, then: { noun: 'points' }, else: { op: 'sub', args: [{ noun: 'points' }, integer('1')] } } }
			const found = await buy(set, [{ after: 'points' }], [row({ ...values, coupon: null }, { 'after.points': '99' }), row({ ...values, coupon: 'A' }, { 'after.points': '100' })], { more, inputs: ['count', 'points', 'visits', 'coupon'] })
			expect(rowOf(found.report, found.ids['tmp:used']!).boundaries).toMatchObject({ rows: 2, domainEnds: { covered: 1, total: 1 } })
		})

		it('does not count a comparison on the side an if does not take', async () => {
			// `late` 的切換點是 2 和 3，但是 `count` 超過 3 才讀 `late`。
			const more = [formulas('tmp:late', { late: over('2', integer('8'), integer('9')) }), formulas('tmp:tiered', { tiered: over('3', { formula: 'late' }, integer('1')) })]
			const set: JsonObject = { points: { op: 'sub', args: [{ noun: 'points' }, { formula: 'tiered' }] } }
			const found = await buy(set, [{ after: 'points' }], [bought('2', '99'), bought('3', '99'), bought('4', '92')], { more })
			expect(boundariesOf(found, 'tmp:tiered')).toEqual({ rows: 3, covered: 1, total: 1, missing: 0 })
			expect(boundariesOf(found, 'tmp:late')).toEqual({ rows: 1, covered: 0, total: 1, missing: 1 })
		})

		it('counts rows whose expected value does not match or is out of range the same way as for an expected formula', async () => {
			const wrong = await buy({ points: POINTS }, [{ after: 'points' }], [bought('3', '1'), bought('4', '1')])
			const plain = await buy({ points: POINTS }, ['price'], [row({ ...values, count: '3' }, { price: '1' }), row({ ...values, count: '4' }, { price: '1' })])
			expect(boundariesOf(wrong, 'tmp:price')).toEqual({ rows: 2, covered: 1, total: 1, missing: 0 })
			expect(boundariesOf(plain, 'tmp:price')).toEqual(boundariesOf(wrong, 'tmp:price'))
			// 算出的值超出名詞、公式宣告的範圍：比較一樣算到了。
			const few = { ...values, points: '10' }
			const outside = await buy({ points: POINTS }, [{ after: 'points' }], [row({ ...few, count: '3' }, { 'after.points': '0' }), row({ ...few, count: '4' }, { 'after.points': '0' })])
			expect(outside.report.findings.length).toBeGreaterThan(0)
			const more = [formulas('tmp:short', { short: over('3', integer('-1'), integer('-2')) })]
			const formula = await buy({ points: POINTS }, ['short'], [row({ ...few, count: '3' }, { short: '0' }), row({ ...few, count: '4' }, { short: '0' })], { more })
			expect(boundariesOf(formula, 'tmp:short')).toEqual({ rows: 2, covered: 1, total: 1, missing: 0 })
			expect(boundariesOf(outside, 'tmp:price')).toEqual(boundariesOf(formula, 'tmp:short'))
			// 門檻的目標照舊是求不出（D455），不因為算到了比較就變成斷言到。
			expect(outside.thresholds).toEqual(['not_evaluable'])
		})

		it('leaves out what only a noun without an expected value reads, and rows that do not apply the effect', async () => {
			const more = [formulas('tmp:tiered', { tiered: over('3', integer('2'), integer('1')) })]
			const set: JsonObject = { points: POINTS, visits: { op: 'add', args: [{ noun: 'visits' }, { formula: 'tiered' }] } }
			const found = await buy(set, [{ after: 'points' }, { after: 'visits' }], [bought('3', '70'), bought('4', '65')], { more })
			expect(boundariesOf(found, 'tmp:price')).toEqual({ rows: 2, covered: 1, total: 1, missing: 0 })
			expect(boundariesOf(found, 'tmp:tiered')).toEqual({ rows: 0, covered: 0, total: 1, missing: 1 })
			const outcome = await buy({ points: POINTS }, [{ outcome: true }], ['3', '4'].map(count => row({ ...values, count }, { outcome: 'bought' })))
			expect(boundariesOf(outcome, 'tmp:price')).toEqual({ rows: 0, covered: 0, total: 1, missing: 1 })
		})

		it('counts them for a noun computed after the operation, and when an edit changes the number of items', async () => {
			const rest = await buy({ points: POINTS }, [{ after: 'rest' }], [row({ ...values, count: '3' }, { 'after.rest': '71' }), row({ ...values, count: '4' }, { 'after.rest': '66' })])
			expect(boundariesOf(rest, 'tmp:price')).toEqual({ rows: 2, covered: 1, total: 1, missing: 0 })
			const log = await buy({ log: { edit: { add: [{ record: { paid: { formula: 'price' } } }] } } }, [{ after: 'log' }], [['3', '30'], ['4', '35']].map(([count, paid]) => row({ count: count!, log: [] }, { 'after.log': [{ paid: paid! }] })), { inputs: ['count', 'log'] })
			expect(boundariesOf(log, 'tmp:price')).toEqual({ rows: 2, covered: 1, total: 1, missing: 0 })
		})
	})

	describe('two effects of the same outcome that compute the same noun both count', () => {
		const APPEND: JsonObject = { edit: { add: [{ record: { paid: integer('1') } }] } }
		/** 第二筆 `effect`，讀 `again`（算法和 `price` 相同，`wrong` 時不同）。 */
		const second = (set: JsonObject, wrong = false): readonly SemanticOperation[] => [
			formulas('tmp:again', { again: over('3', integer(wrong ? '34' : '35'), { op: 'mul', args: [{ noun: 'count' }, integer('10')] }) }),
			{ op: 'create', kind: 'rule', alias: 'tmp:fx2', data: { parent: 'tmp:f', statement: '買票之後，另一條。', anchors: [{ operationId: 'buy', kind: 'effect', outcome: 'bought' }], expression: { effects: [{ outcome: 'bought', set }] } } },
		]
		const AGAIN: JsonObject = { op: 'sub', args: [{ noun: 'points' }, { formula: 'again' }] }
		const seen = (found: Awaited<ReturnType<typeof buy>>) => ({
			price: found.formulas.price,
			again: results(found.report, found.ids['tmp:again']!, 'formula'),
			thresholds: [...found.thresholds, ...rowOf(found.report, found.ids['tmp:again']!).exampleTargets.targets.filter(item => item.kind === 'threshold').map(item => item.result)],
			effects: [...found.effects, ...rowOf(found.report, found.ids['tmp:fx2']!).exampleTargets.targets.filter(item => item.kind === 'effect').map(item => item.result)],
			boundaries: [boundariesOf(found, 'tmp:price'), boundariesOf(found, 'tmp:again')],
		})
		const both = { rows: 2, covered: 1, total: 1, missing: 0 }

		// 結果另外改清單的筆數時，全部的 `effect` 合成一份算（`afterTogether`）。
		for (const [name, extra] of [['one by one', {}], ['put together, when the outcome also changes the number of items', { log: APPEND }]] as const) {
			it(`a scalar noun, ${name}`, async () => {
				const inputs = ['count', 'points', 'log']
				const rows = (three: string, four: string) => [row({ count: '3', points: '100', log: [] }, { 'after.points': three }), row({ count: '4', points: '100', log: [] }, { 'after.points': four })]
				const set = { points: POINTS, ...extra }
				expect(seen(await buy(set, [{ after: 'points' }], rows('70', '65'), { inputs, more: second({ points: AGAIN }) })))
					.toEqual({ price: 'passed', again: [['again', 'passed']], thresholds: ['passed', 'passed'], effects: ['passed', 'passed'], boundaries: [both, both] })
				expect(seen(await buy(set, [{ after: 'points' }], rows('71', '66'), { inputs, more: second({ points: AGAIN }) })))
					.toMatchObject({ price: 'inconclusive', again: [['again', 'inconclusive']], thresholds: ['inconclusive', 'inconclusive'], effects: ['mismatch', 'mismatch'], boundaries: [both, both] })
				// 兩筆算得不同：值求不出來，讀到的一樣算不出結論；比較都算到了。
				expect(seen(await buy(set, [{ after: 'points' }], rows('70', '65').slice(1), { inputs, more: second({ points: AGAIN }, true) })))
					.toMatchObject({ price: 'not_evaluable', again: [['again', 'not_evaluable']], effects: ['not_evaluable', 'not_evaluable'], boundaries: [{ rows: 1 }, { rows: 1 }] })
			})
		}

		it('the same field of the items of a list', async () => {
			const change = (formula: string): JsonObject => ({ log: { edit: { change: { set: { paid: { formula } } } } } })
			const rows = [['3', '30'], ['4', '35']].map(([count, paid]) => row({ count: count!, log: [{ paid: '1' }] }, { 'after.log': [{ paid: paid! }] }))
			expect(seen(await buy(change('price'), [{ after: 'log' }], rows, { inputs: ['count', 'log'], more: second(change('again')) })))
				.toEqual({ price: 'passed', again: [['again', 'passed']], thresholds: ['passed', 'passed'], effects: ['passed', 'passed'], boundaries: [both, both] })
		})
	})

	describe('only what the row really reads counts, also through nouns, decision tables and the values before and after (D476 (A), D328)', () => {
		const flagged: JsonObject = { op: 'gt', args: [{ noun: 'count' }, integer('0')] }
		/** `points` 讀 `price`，`visits` 讀 `tiered`；兩個公式的切換點都是 3 和 4。 */
		const BOTH: JsonObject = { points: POINTS, visits: { op: 'add', args: [{ noun: 'visits' }, { formula: 'tiered' }] } }
		const tiered = formulas('tmp:tiered', { tiered: over('3', integer('2'), integer('1')) })
		const rule = (alias: string, data: JsonObject): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias.slice(4)} 的規則。`, ...data } })
		/** 由定義算出的 `picked`：`count` 超過 0 讀 `then`，否則讀 `otherwise`。 */
		const picked = (then: JsonObject = { noun: 'points' }, otherwise: JsonObject = { noun: 'visits' }): readonly SemanticOperation[] => [
			noun('picked', number, { definedBy: { formula: 'pickedOf' } }),
			formulas('tmp:picking', { pickedOf: { type: number, expression: { op: 'if', condition: flagged, then, else: otherwise } } }),
		]
		const table = (key: string, inputs: readonly JsonObject[], when: JsonObject): SemanticOperation => rule(`tmp:${key}`, { decisionTable: { key, inputs: [...inputs], outputs: [{ key: 'fee', type: { type: 'integer', min: '0', max: '9' } }], hitPolicy: 'first', rules: [{ key: 'high', when, then: { fee: '3' } }, { key: 'low', when: {}, then: { fee: '4' } }] } })
		const seen = (found: Awaited<ReturnType<typeof buy>>, alias: string) => ({ formulas: results(found.report, found.ids[alias]!, 'formula').map(([, result]) => result), thresholds: results(found.report, found.ids[alias]!, 'threshold').map(([, result]) => result), rows: rowOf(found.report, found.ids[alias]!).boundaries!.rows })
		const branches = (found: Awaited<ReturnType<typeof buy>>, alias: string) => Object.fromEntries(results(found.report, found.ids[alias]!, 'decision_branch'))
		const HIT_ONLY = { formulas: ['no_expected'], thresholds: ['no_expected'], rows: 0 }
		const PASSED = { formulas: ['passed'], thresholds: ['passed'], rows: 1 }

		it('a noun on the side an if does not take', async () => {
			const found = await buy(BOTH, [{ after: 'picked' }], [row(values, { 'after.picked': '80' })], { more: [tiered, ...picked()] })
			expect(found).toMatchObject({ formulas: { price: 'passed', single: 'passed', bulk: 'not_hit' }, thresholds: ['passed'], effects: ['passed'] })
			expect(boundariesOf(found, 'tmp:price').rows).toBe(1)
			expect(seen(found, 'tmp:tiered')).toEqual(HIT_ONLY)
			// 兩個名詞都有 after 欄，這一列只寫了 `picked` 的預期值。
			const columns = await buy(BOTH, [{ after: 'picked' }, { after: 'points' }, { after: 'visits' }], [row(values, { 'after.picked': '80' })], { more: [tiered, ...picked()] })
			expect(seen(columns, 'tmp:tiered')).toEqual(HIT_ONLY)
			// 寫了 `visits` 的預期值就算。
			const written = await buy(BOTH, [{ after: 'picked' }, { after: 'visits' }], [row(values, { 'after.picked': '80', 'after.visits': '6' })], { more: [tiered, ...picked()] })
			expect(seen(written, 'tmp:tiered')).toEqual(PASSED)
		})

		it('a noun that an any of an invariant does not get to', async () => {
			const within = (id: string, limit: string): JsonObject => ({ op: 'lte', args: [{ noun: id }, integer(limit)] })
			const invariant = (first: string) => rule('tmp:either', { anchors: [{ operationId: 'buy', kind: 'invariant', outcome: 'bought', predicate: 'either' }], expression: { predicates: { either: { predicate: { op: 'any', args: [within('points', first), within('visits', '900')] } } } } })
			const check = (first: string) => buy(BOTH, [{ outcome: true }], [row(values, { outcome: 'bought' })], { more: [tiered, invariant(first)] })
			const short = await check('900')
			expect(short).toMatchObject({ formulas: { price: 'passed', single: 'passed' }, thresholds: ['passed'] })
			expect(seen(short, 'tmp:tiered')).toEqual(HIT_ONLY)
			expect(seen(await check('0'), 'tmp:tiered')).toEqual(PASSED)
		})

		it('the limits on a value the system picks count only what they read, and all of it for a row the budget skipped (D524)', async () => {
			const gift = noun('gift', { type: 'integer', min: '0', max: '900' })
			const within = (value: JsonObject): JsonObject => ({ op: 'lte', args: [{ noun: 'gift' }, value] })
			const near = rule('tmp:near', { anchors: [{ operationId: 'buy', kind: 'choice', outcome: 'bought', predicate: 'near' }], expression: { predicates: { near: { predicate: { op: 'any', args: [within({ formula: 'price' }), within({ formula: 'tiered' }), within({ output: 'grade.fee' })] } } } } })
			const more = [gift, tiered, table('grade', [{ noun: 'visits' }], { visits: '9' }), near]
			const check = (gifts: readonly string[], budget?: number, inputs = ['count', 'points', 'visits']) => buy({ points: POINTS }, [{ outcome: true }], gifts.map(given => row({ ...Object.fromEntries(Object.entries(values).filter(([key]) => inputs.includes(key))), gift: given }, { outcome: 'bought' })), { inputs: [...inputs, 'gift'], more, choices: ['gift'], ...(budget === undefined ? {} : { budget }) })
			const short = await check(['20'])
			expect(short).toMatchObject({ formulas: { price: 'passed', single: 'passed', bulk: 'not_hit' }, thresholds: ['passed'] })
			expect(results(short.report, short.ids['tmp:near']!, 'predicate')).toEqual([['near', 'passed']])
			expect(seen(short, 'tmp:tiered')).toEqual({ formulas: ['not_hit'], thresholds: ['not_hit'], rows: 0 })
			expect(branches(short, 'tmp:grade')).toEqual({ high: 'not_hit', low: 'no_expected' })
			// 不合限制的值：前兩個都不成立，讀到最後一個。
			const wrong = await check(['21'])
			expect(results(wrong.report, wrong.ids['tmp:near']!, 'predicate')).toEqual([['near', 'mismatch']])
			expect(seen(wrong, 'tmp:tiered')).toMatchObject({ formulas: ['inconclusive'], thresholds: ['inconclusive'] })
			expect(branches(wrong, 'tmp:grade')).toEqual({ high: 'not_hit', low: 'inconclusive' })
			// 沒有檢查的列：可能讀到的都是還沒檢查，包括讀到的表（這一列沒有給它的輸入，只有限制會讀到）。
			const tight = await check(['20'], 0, ['count', 'points'])
			expect(seen(tight, 'tmp:tiered')).toMatchObject({ formulas: ['unchecked'] })
			expect(branches(tight, 'tmp:grade')).toEqual({ high: 'unchecked', low: 'unchecked' })
		})

		it('a noun that the column of a decision table does not read', async () => {
			const got = noun('got', { type: 'integer', min: '0', max: '9' }, { definedBy: { output: 'grade.fee' } })
			const check = (inputs: readonly JsonObject[], when: JsonObject) => buy(BOTH, [{ after: 'got' }], [row(values, { 'after.got': '3' })], { more: [tiered, ...picked(), got, table('grade', inputs, when)] })
			// 欄是公式、是由定義算出的名詞都一樣。
			for (const [input, key] of [[{ formula: 'pickedOf' }, 'pickedOf'], [{ noun: 'picked' }, 'picked']] as const) {
				const found = await check([input], { [key]: '80' })
				expect(branches(found, 'tmp:grade')).toEqual({ high: 'passed', low: 'no_expected' })
				expect(found).toMatchObject({ formulas: { price: 'passed', single: 'passed' }, thresholds: ['passed'], effects: ['passed'] })
				expect(boundariesOf(found, 'tmp:price').rows).toBe(1)
				expect(results(found.report, found.ids['tmp:picking']!, 'formula')).toEqual([['pickedOf', 'passed']])
				expect(seen(found, 'tmp:tiered')).toEqual(HIT_ONLY)
			}
			// 欄直接讀名詞：每一欄都讀了。
			const direct = await check([{ noun: 'points' }, { noun: 'visits' }], { points: '80' })
			expect(direct).toMatchObject({ formulas: { price: 'passed' }, thresholds: ['passed'] })
			expect(boundariesOf(direct, 'tmp:price').rows).toBe(1)
			expect(seen(direct, 'tmp:tiered')).toEqual(PASSED)
		})

		it('a decision table output an effect reads counts the deciding branch and what its columns read, only for the nouns that read it', async () => {
			const charge: JsonObject = { op: 'sub', args: [{ noun: 'points' }, { output: 'grade.fee' }] }
			const set = { points: charge, visits: VISITS }
			const grade = table('grade', [{ formula: 'price' }], { price: { gt: '20' } })
			const asserted = await buy(set, [{ after: 'points' }, { after: 'visits' }], [row(values, { 'after.points': '96' })], { more: [grade] })
			expect(branches(asserted, 'tmp:grade')).toEqual({ high: 'not_hit', low: 'passed' })
			expect(asserted).toMatchObject({ formulas: { price: 'passed', single: 'passed', bulk: 'not_hit', visit: 'no_expected' }, thresholds: ['passed'], effects: ['passed'] })
			const wrong = await buy(set, [{ after: 'points' }], [row(values, { 'after.points': '97' })], { more: [grade] })
			expect(branches(wrong, 'tmp:grade')).toEqual({ high: 'not_hit', low: 'inconclusive' })
			expect(wrong).toMatchObject({ formulas: { price: 'inconclusive' }, effects: ['mismatch'] })
			// 只寫了沒讀那張表的名詞的預期值。
			const other = await buy(set, [{ after: 'points' }, { after: 'visits' }], [row(values, { 'after.visits': '6' })], { more: [grade] })
			expect(branches(other, 'tmp:grade')).toEqual({ high: 'not_hit', low: 'no_expected' })
			expect(other.formulas).toMatchObject({ price: 'no_expected', visit: 'passed' })
			// 經過公式讀、那張表又讀另一張表的輸出。
			const chain = await buy({ points: { op: 'sub', args: [{ noun: 'points' }, { formula: 'charged' }] } }, [{ after: 'points' }], [row(values, { 'after.points': '97' })], { more: [grade, table('final', [{ output: 'grade.fee' }], { 'grade.fee': '4' }), formulas('tmp:charged', { charged: { type: number, expression: { output: 'final.fee' } } })] })
			expect(chain.report.findings.filter(item => item.code === 'example.mismatch')).toEqual([])
			expect([branches(chain, 'tmp:final'), branches(chain, 'tmp:grade')]).toEqual([{ high: 'passed', low: 'not_hit' }, { high: 'not_hit', low: 'passed' }])
			expect(chain).toMatchObject({ formulas: { price: 'passed', single: 'passed' }, thresholds: ['passed'] })
			// 表缺輸入：分支和欄都是求不出。
			const missing = await buy(set, [{ after: 'points' }], [row({ points: '100', visits: '5' }, { 'after.points': '96' })], { inputs: ['points', 'visits'], more: [grade] })
			expect(branches(missing, 'tmp:grade')).toEqual({ high: 'not_evaluable', low: 'not_evaluable' })
			expect(missing).toMatchObject({ formulas: { price: 'not_evaluable' }, effects: ['not_evaluable'] })
		})

		it('a formula that reads a decision table output counts it only when it reads it', async () => {
			const grade = table('grade', [{ formula: 'price' }], { price: { gt: '20' } })
			const check = async (then: JsonObject, otherwise: JsonObject, expected: string) => {
				const found = await buy({ points: POINTS }, ['fee'], [row(values, { fee: expected })], { more: [grade, formulas('tmp:fees', { fee: { type: number, expression: { op: 'if', condition: flagged, then, else: otherwise } } })] })
				return [branches(found, 'tmp:grade').low, found.formulas.price]
			}
			expect(await check({ output: 'grade.fee' }, integer('1'), '4')).toEqual(['passed', 'passed'])
			expect(await check(integer('1'), { output: 'grade.fee' }, '1')).toEqual(['no_expected', 'no_expected'])
			// 表決定了，但公式另外讀的名詞這一列沒給：決定的那個分支有預期值、求不出，沒有決定的分支照舊沒命中。
			const lacking = await buy({ points: POINTS }, ['fee'], [row({ count: '2' }, { fee: '4' })], { inputs: ['count'], more: [grade, formulas('tmp:fees', { fee: { type: number, expression: { op: 'add', args: [{ output: 'grade.fee' }, { noun: 'visits' }] } } })] })
			expect(branches(lacking, 'tmp:grade')).toEqual({ high: 'not_hit', low: 'not_evaluable' })
		})

		it('a comparison of a formula on the side an if does not take is not covered (11 §6)', async () => {
			const pick = formulas('tmp:pick', { pick: { type: number, expression: { op: 'if', condition: flagged, then: { formula: 'price' }, else: { formula: 'tiered' } } } })
			const found = await buy({ points: POINTS }, ['pick'], [row({ ...values, count: '3' }, { pick: '30' }), row({ ...values, count: '4' }, { pick: '35' })], { more: [tiered, pick] })
			expect(boundariesOf(found, 'tmp:price')).toEqual({ rows: 2, covered: 1, total: 1, missing: 0 })
			expect(boundariesOf(found, 'tmp:tiered')).toEqual({ rows: 0, covered: 0, total: 1, missing: 1 })
		})

		it('keeps apart what the same definition reads before and after the operation', async () => {
			// `level` 操作前 `points` 是 100，走 `high`；操作後是 80，走 `low`。
			const level = [noun('level', number, { definedBy: { formula: 'levelOf' } }), formulas('tmp:levels', {
				high: { type: number, expression: integer('2') }, low: { type: number, expression: integer('1') },
				levelOf: { type: number, expression: { op: 'if', condition: { op: 'gt', args: [{ noun: 'points' }, integer('90')] }, then: { formula: 'high' }, else: { formula: 'low' } } },
			})]
			const check = async (expect: JsonObject) => {
				const found = await buy({ points: POINTS }, ['levelOf', { after: 'level' }], [row(values, expect)], { more: level })
				return { ...Object.fromEntries(results(found.report, found.ids['tmp:levels']!, 'formula')), price: found.formulas.price }
			}
			expect(await check({ levelOf: '2' })).toEqual({ high: 'passed', low: 'not_hit', levelOf: 'passed', price: 'not_hit' })
			expect(await check({ 'after.level': '1' })).toEqual({ high: 'not_hit', low: 'passed', levelOf: 'passed', price: 'passed' })
			expect(await check({ levelOf: '2', 'after.level': '9' })).toEqual({ high: 'passed', low: 'inconclusive', levelOf: 'mismatch', price: 'inconclusive' })
		})

		it('when a value cannot be computed, only the effects that compute that noun may have been read', async () => {
			// `visits` 由另一條 Rule 的 `effect` 算，這一列沒有要求它；`points` 缺 `count`。
			const more = [formulas('tmp:extra', { extra: { type: number, expression: integer('1') } }), rule('tmp:fx2', { anchors: [{ operationId: 'buy', kind: 'effect', outcome: 'bought' }], expression: { effects: [{ outcome: 'bought', set: { log: { edit: { change: { set: { paid: { formula: 'extra' } } } } } } }] } })]
			const set = { points: POINTS, log: { edit: { change: { set: { paid: integer('1') } } } } }
			for (const expects of [[{ after: 'points' }], [{ after: 'rest' }]]) {
				const found = await buy(set, expects, [row({ points: '100', log: [] }, { [`after.${expects[0]!.after}`]: '80' })], { inputs: ['points', 'log'], more })
				expect(found).toMatchObject({ formulas: { price: 'not_evaluable', single: 'not_evaluable' }, thresholds: ['not_evaluable'], effects: ['not_evaluable'] })
				expect(results(found.report, found.ids['tmp:extra']!, 'formula')).toEqual([['extra', 'not_hit']])
				expect(results(found.report, found.ids['tmp:fx2']!, 'effect').map(([, result]) => result)).toEqual(['not_hit'])
			}
		})

		it('what the comparison of two effects reads is a hit even when nothing reads the noun', async () => {
			// 結果另外改清單的筆數，兩筆 `effect` 各自和合起來的那一份比對；`picked` 只讀 `visits`。
			const set = { points: POINTS, visits: VISITS, log: { edit: { add: [{ record: { paid: integer('1') } }] } } }
			const more = [
				formulas('tmp:again', { again: over('3', integer('35'), { op: 'mul', args: [{ noun: 'count' }, integer('10')] }) }),
				rule('tmp:fx2', { anchors: [{ operationId: 'buy', kind: 'effect', outcome: 'bought' }], expression: { effects: [{ outcome: 'bought', set: { points: { op: 'sub', args: [{ noun: 'points' }, { formula: 'again' }] } } }] } }),
				...picked({ noun: 'visits' }, { noun: 'points' }),
			]
			const found = await buy(set, [{ after: 'picked' }], [row({ ...values, log: [] }, { 'after.picked': '6' })], { inputs: ['count', 'points', 'visits', 'log'], more })
			expect(found.formulas).toMatchObject({ price: 'no_expected', visit: 'passed' })
			expect(seen(found, 'tmp:again')).toEqual(HIT_ONLY)
		})

		it('rows the budget skipped may read whatever the effects read, and the decision tables they give the inputs of', async () => {
			const set: JsonObject = { points: { op: 'sub', args: [{ noun: 'points' }, { op: 'add', args: [{ formula: 'price' }, { output: 'grade.fee' }] }] } }
			const more = [tiered, table('grade', [{ formula: 'tiered' }], { tiered: '9' })]
			const rows = [row(values, { 'after.points': '76' }), row({ ...values, count: '4' }, { 'after.points': '61' })]
			const tight = await buy(set, [{ after: 'points' }], rows, { more, budget: 1 })
			expect(tight.report.findings.map(item => item.code)).not.toContain('example.mismatch')
			expect(tight.formulas).toEqual({ price: 'passed', single: 'passed', bulk: 'unchecked', visit: 'not_hit' })
			expect(branches(tight, 'tmp:grade')).toEqual({ high: 'unchecked', low: 'passed' })
			const full = await buy(set, [{ after: 'points' }], rows, { more })
			expect(full.formulas).toMatchObject({ bulk: 'passed' })
			expect(branches(full, 'tmp:grade')).toEqual({ high: 'not_hit', low: 'passed' })
		})

		it('rows the budget skipped may read the definition of a noun computed after the operation, and what its table reads', async () => {
			const digit = { type: 'integer', min: '0', max: '9' }
			const more = [
				noun('half', number, { definedBy: { formula: 'halfOf' } }), noun('got', digit, { definedBy: { output: 'grade.fee' } }), noun('last', digit, { definedBy: { output: 'final.fee' } }),
				formulas('tmp:halves', { halfOf: { type: number, expression: { op: 'add', args: [{ noun: 'points' }, integer('1')] } } }),
				// `visits` 這一列沒給，所以第一列不會順便算到這兩張表（D380）。
				table('grade', [{ noun: 'half' }, { noun: 'visits' }], { half: { gt: '90' } }), table('final', [{ noun: 'got' }], { got: '3' }),
			]
			const check = async (column: string, value: string) => {
				const found = await buy({ points: POINTS }, [{ after: 'points' }, { after: column }], [row({ count: '2', points: '100' }, { 'after.points': '80' }), row({ count: '2', points: '100' }, { [`after.${column}`]: value })], { inputs: ['count', 'points'], more, budget: 1 })
				return [results(found.report, found.ids['tmp:halves']!, 'formula')[0]![1], branches(found, 'tmp:grade').low, branches(found, 'tmp:final').high]
			}
			expect(await check('half', '81')).toEqual(['unchecked', 'not_hit', 'not_hit'])
			expect(await check('got', '4')).toEqual(['unchecked', 'unchecked', 'not_hit'])
			expect(await check('last', '4')).toEqual(['unchecked', 'unchecked', 'unchecked'])
		})

		it('a definition before the operation does not pass for what the effect on a noun it reads went through', async () => {
			// `after.points` 寫錯；`levelOf` 是操作前的，讀的是這一列給的 `points`，和 `effect` 無關。
			const level = formulas('tmp:levels', { levelOf: { type: number, expression: { op: 'if', condition: { op: 'gt', args: [{ noun: 'points' }, integer('90')] }, then: integer('2'), else: integer('1') } } })
			const found = await buy({ points: POINTS }, [{ after: 'points' }, 'levelOf'], [row(values, { 'after.points': '999', levelOf: '2' })], { more: [level] })
			expect(found).toMatchObject({ formulas: { price: 'inconclusive', single: 'inconclusive' }, effects: ['mismatch'] })
			expect(results(found.report, found.ids['tmp:levels']!, 'formula')).toEqual([['levelOf', 'passed']])
		})

		it('keeps apart the branches the same decision table takes before and after the operation', async () => {
			const more = [table('grade', [{ noun: 'points' }], { points: { gt: '90' } }), noun('charged', number, { definedBy: { formula: 'chargedOf' } }), formulas('tmp:charges', { chargedOf: { type: number, expression: { output: 'grade.fee' } } })]
			const found = await buy({ points: POINTS }, ['grade.fee', { after: 'charged' }], [row(values, { 'grade.fee': '9', 'after.charged': '4' })], { more })
			expect(branches(found, 'tmp:grade')).toEqual({ high: 'mismatch', low: 'passed' })
		})

		it('a table column that is a noun computed by another table counts the branch that decided it', async () => {
			const got = noun('got', { type: 'integer', min: '0', max: '9' }, { definedBy: { output: 'grade.fee' } })
			const found = await buy({ points: POINTS }, ['final.fee'], [row(values, { 'final.fee': '3' })], { more: [got, table('grade', [{ noun: 'points' }], { points: { gt: '90' } }), table('final', [{ noun: 'got' }], { got: '3' })] })
			expect([branches(found, 'tmp:final'), branches(found, 'tmp:grade')]).toEqual([{ high: 'passed', low: 'not_hit' }, { high: 'passed', low: 'not_hit' }])
		})
	})
})
