import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { validateDerivedIndex, blocksMerge } from '../src/platform/derived-index/validate'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { bindDecision, knownContradictionsIn, waiverEvaluator } from '../src/platform/handoff/waivers'
import { pinDigestOf } from '../src/platform/impact/semantic-diff'
import { clearCoverageCaches, computeCoverage, INVARIANT_EXAMPLES_ASSUMPTIONS, INVARIANT_SAMPLED_ASSUMPTION, type CoverageRow } from '../src/platform/semantic/coverage'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { clearEventPathReplayCache } from '../src/platform/semantic/event-path'
import { checkAnchor } from '../src/platform/semantic/expression-sampling'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import type { LegacyLifecycleInput } from '../src/platform/semantic/lifecycle-import'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, revisionOf, stored, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'
import { softDelete } from './support/semantic'

// 驗收依據（W-03g2，docs/plan/phase-1.md 的 W-03g2 列第 7 點；11 §6「抽樣和 `assume`」〔共識：D368〕和它底下的推得）：
// - 寫了 `assume` 的 invariant 錨點只在滿足 `assume` 的樣本上抽樣，沒有反例時證據層級是抽樣通過；
// - 在 `assume` 下找到的反例是已知矛盾；
// - 不滿足 `assume` 的樣本捨棄並計數，全部捨棄、但沒有證明時證據維持例子一致，另外列一筆資訊；證明了 `assume` 永遠不成立時是未完成，不算依據（D579 (4)）；
// - 沒有 `assume` 的錨點不抽樣，證據最多是例子一致；
// - seed 是編譯後定義的 digest，改 `key` 不改變結果（D328、D337）；
// - `assume` 和 Predicate 組合起來的錯誤是 validate 的 error（D110）。
// 另外，「沒有已知矛盾」也看 Predicate 依賴的公式在抽樣和範圍檢查找到的矛盾（11 §6〔共識：D355〕第 3 點）。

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

/** 付款：draft → awaitingPayment → paid／rejected。 */
const PAYMENT: LegacyLifecycleInput = {
	subject: { title: '付款', summary: '訂單的付款狀態。' },
	model: { kind: 'fsm', id: 'payment', initial: 'draft', states: { draft: { on: { submit: 'awaitingPayment' } }, awaitingPayment: { on: { paymentAccepted: 'paid', paymentRejected: 'rejected' } }, paid: {}, rejected: {} } },
	events: { paymentAccepted: { condition: true }, paymentRejected: { condition: true } },
}

const money = (value: string) => ({ literal: { type: 'money', currency: 'TWD', value } })
const item = (unitPrice: string, quantity = '1') => ({ unitPrice, quantity })

/** 等待付款時折價券不超過小計：invariant 錨點連到 Predicate。一列落在錨定處、Predicate 成立（例子一致的條件成立）。 */
const BASE: readonly SemanticOperation[] = [
	...ORDER_NOUNS,
	{ op: 'create', kind: 'noun', alias: 'tmp:count', data: { key: 'count', title: '件數', definition: '件數。', type: { type: 'integer', min: '0', max: '100' } } },
	...ORDER_RULES,
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:payment', data: keyViewOf(PAYMENT) },
	{ op: 'create', kind: 'rule', alias: 'tmp:invariant', data: {
		parent: 'tmp:order',
		statement: '等待付款時，折價券不超過小計。',
		expression: { predicates: { couponWithinSubtotal: { title: '折價券不超過小計', predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'subtotal' }] } } } },
		anchors: [{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'couponWithinSubtotal' }],
	} },
	{ op: 'create', kind: 'scenario', alias: 'tmp:rows', data: { title: '等待付款', when: ['顧客結帳'], then: ['看到結果'], demonstrates: ['tmp:shipping'],
		examples: { inputs: ['items', 'coupon', { lifecycleId: 'tmp:payment' }], expects: [], rows: [{ source: 'requirement', values: { items: [item('500')], coupon: '0', payment: 'awaitingPayment' }, expect: {} }] } } },
]

type Ids = Readonly<Record<string, string>>

async function workspace(extra: readonly SemanticOperation[] = []): Promise<Readonly<{ engine: FileNativePersistence; ids: Ids }>> {
	const { engine } = await expressionWorkspace(cleanup)
	return { engine, ids: (await write(engine, [...BASE, ...extra])).aliases }
}

/** 把 Rule 的每筆錨點的 `assume` 換掉（`assume` 裡的引用寫 ID）。 */
async function setAssume(engine: FileNativePersistence, rule: string, assume: unknown): Promise<void> {
	const data = (await readSemanticNodeById(engine, rule)).view!.node.data
	const anchors = (data.anchors as JsonObject[]).map(anchor => ({ ...anchor, assume }))
	await write(engine, [{ op: 'update', id: rule, data: { ...data, anchors } as JsonObject }], { [rule]: await revisionOf(engine, 'rule', rule) })
}

/** 錨點的抽樣和 `assume` 的診斷，精簡成 `[level, kind, code, path]`。 */
const anchorFindings = (list: readonly ValidationDiagnostic[]) => list.filter(found => found.code.startsWith('anchor.assume') || found.code === 'anchor.sampling_incomplete' || found.path.includes('/assume')).map(found => [found.level, found.kind ?? '', found.code, found.path])

async function invariantRow(engine: FileNativePersistence, rule: string): Promise<CoverageRow> {
	return (await computeCoverage(await indexOf(engine))).rows.find(row => row.nodeId === rule)!
}

describe('sampling an invariant anchor under its assume (W-03g2 acceptance 7; 11 §6, D368)', () => {
	it('does not sample an anchor without assume; with an assume that the samples meet and no counterexample, the evidence is sampled-level', async () => {
		const { engine, ids } = await workspace()
		const rule = ids['tmp:invariant']!
		// 沒有 `assume`：不抽樣，例子一致。
		expect(anchorFindings(await validate(engine))).toEqual([])
		const plain = await invariantRow(engine, rule)
		expect(plain.lifecycle[0]!.status).toBe('examples_consistent')
		expect(plain.evidence.find(entry => entry.kind === 'invariant_anchor')).toMatchObject({ level: 'examples', assumptions: INVARIANT_EXAMPLES_ASSUMPTIONS })
		expect(plain.evidence.find(entry => entry.kind === 'invariant_anchor')!.claim).toMatch(/^Examples agree: .*\(D279\)\. Nothing was sampled or proved\.$/u)
		expect(await checkAnchor(indexWorld(await indexOf(engine)), rule, 0)).toBeUndefined()

		// 折價券是 0 時：0 不超過小計（小計的範圍從 0 起）。滿足 `assume` 的樣本上都成立，其餘捨棄並計數。
		await setAssume(engine, rule, { op: 'eq', args: [{ noun: ids['tmp:coupon'] }, money('0')] })
		expect(anchorFindings(await validate(engine))).toEqual([])
		const sampled = (await checkAnchor(indexWorld(await indexOf(engine)), rule, 0))!
		expect(sampled.verdict.status).toBe('passed')
		const counts = (sampled.verdict as { counts: { samples: number; checked: number; unmet: number } }).counts
		// 符合的不到一半時另外從符合的輸入出發再找，總數會超過 200（D526）。
		expect(counts.samples).toBeGreaterThan(200)
		expect(counts.checked).toBeGreaterThanOrEqual(100)
		expect(counts.unmet).toBeGreaterThan(0)
		expect(counts.checked + counts.unmet).toBe(counts.samples)
		const row = await invariantRow(engine, rule)
		expect(row.lifecycle[0]!.status).toBe('sampled_under_assume')
		const evidence = row.evidence.find(entry => entry.kind === 'invariant_anchor')!
		expect(evidence).toMatchObject({ level: 'sampled', assumptions: [INVARIANT_SAMPLED_ASSUMPTION, ...INVARIANT_EXAMPLES_ASSUMPTIONS] })
		expect(evidence.claim).toContain(`holds on ${counts.checked} of ${counts.samples} random valid input(s)`)
		expect(evidence.claim).toContain(`${counts.unmet} did not satisfy it and were discarded`)
		// 例子列的主張還在：抽樣是加在例子一致上面的。
		expect(evidence.claim).toMatch(/not a proof.*holds on 1 example row\(s\)/u)
		// 抽樣通過的主張不能又說「沒有抽樣」（review of W-03g2）。
		expect(evidence.claim).not.toContain('Nothing was sampled or proved')
	})

	// W-03h2 的 review：錨點的順序沒有意義、不算進 Rule 的 digest（11 §7.3），validate 卻用順序回報錨點的位置。豁免（11 §7.4，D329）要跟著
	// 它記錄時的那一筆錨點，不能因為換順序就失效，更不能換去涵蓋另一筆錨點的矛盾。
	it('keeps a waiver on the anchor it was recorded for when the anchors of the Rule change order (W-03h2; 11 §7.3, §7.4, D329)', async () => {
		const { engine, ids } = await workspace()
		const rule = ids['tmp:invariant']!
		// 兩筆錨點（等待付款、已付款）都帶永遠成立的假設：兩筆都找得到反例。
		const coupon = ids['tmp:coupon']!
		const assume: JsonObject = { op: 'gte', args: [{ noun: coupon }, money('0')] }
		const setAnchors = async (order: (anchors: JsonObject[]) => JsonObject[]) => {
			const data = (await readSemanticNodeById(engine, rule)).view!.node.data
			await write(engine, [{ op: 'update', id: rule, data: { ...data, anchors: order(data.anchors as JsonObject[]) } as JsonObject }], { [rule]: await revisionOf(engine, 'rule', rule) })
			clearDerivedIndexCache()
		}
		await setAnchors(([base]) => [{ ...base!, assume }, { ...base!, state: 'paid', assume }])
		const at = async () => {
			const index = await indexOf(engine)
			const found = knownContradictionsIn(await validateDerivedIndex(index)).filter(entry => entry.code === 'anchor.assume_counterexample')
			const states = ((await readSemanticNodeById(engine, rule)).view!.node.data.anchors as JsonObject[]).map(anchor => (anchor.state as JsonObject).key)
			return { index, found, states, evaluator: waiverEvaluator(index, PRODUCT_IMPACT_POLICY), digest: pinDigestOf(index, PRODUCT_IMPACT_POLICY, rule) }
		}
		const before = await at()
		expect(before.states).toEqual(['awaitingPayment', 'paid'])
		expect(before.found.map(entry => entry.path)).toEqual(['/anchors/0/assume', '/anchors/1/assume'])
		// 豁免等待付款那一筆（順序 0）。存下來的位置不是順序，是那筆錨點內容的 digest；兩種寫法指的是同一個矛盾。
		const recorded = bindDecision(before.evaluator, knownContradictionsIn(await validateDerivedIndex(before.index)), { node: rule, kind: 'rule' }, { kind: 'waive', finding: before.found[0]! })
		if (!recorded.ok) throw new Error(recorded.message)
		const waiver = recorded.binding
		expect(waiver.finding!.path).toMatch(/^\/anchors\/sha256:[0-9a-f]{64}\/assume$/u)
		expect(before.evaluator.stablePath(rule, waiver.finding!.path)).toBe(waiver.finding!.path)
		expect(bindDecision(before.evaluator, knownContradictionsIn(await validateDerivedIndex(before.index)), { node: rule, kind: 'rule' }, { kind: 'waive', finding: waiver.finding! })).toEqual(recorded)
		expect(before.found.map(entry => before.evaluator.covers(waiver, entry))).toEqual([true, false])

		// 只換順序：Rule 的 digest 不變，診斷的順序位置對調。豁免還是只涵蓋等待付款那一筆（現在在順序 1）。
		await setAnchors(anchors => [anchors[1]!, anchors[0]!])
		const after = await at()
		expect(after.states).toEqual(['paid', 'awaitingPayment'])
		expect(after.digest).toBe(before.digest)
		expect(after.found.map(entry => entry.path)).toEqual(['/anchors/0/assume', '/anchors/1/assume'])
		expect(after.evaluator.holds(waiver)).toBe(true)
		expect(after.found.map(entry => after.evaluator.covers(waiver, entry))).toEqual([false, true])
		expect(after.evaluator.inEffect(waiver, after.found)).toBe(true)

		// 那筆錨點的內容改了（假設換掉）：Rule 的 digest 變了，豁免失效。
		await setAnchors(anchors => [anchors[0]!, { ...anchors[1]!, assume: { op: 'gte', args: [{ noun: coupon }, money('1')] } }])
		const changed = await at()
		expect(changed.digest).not.toBe(before.digest)
		expect(changed.evaluator.inEffect(waiver, changed.found)).toBe(false)
	})

	it('reports a counterexample under the assume as a known contradiction and drops the evidence', async () => {
		const { engine, ids } = await workspace()
		const rule = ids['tmp:invariant']!
		// 折價券不小於 0（永遠成立的假設）：沒有明細、折價券 1 元時 Predicate 不成立。
		await setAssume(engine, rule, { op: 'gte', args: [{ noun: ids['tmp:coupon'] }, money('0')] })
		const found = await validate(engine)
		expect(anchorFindings(found)).toEqual([['advisory', 'knownContradiction', 'anchor.assume_counterexample', '/anchors/0/assume']])
		expect(blocksMerge(found)).toEqual([])
		const finding = found.find(entry => entry.code === 'anchor.assume_counterexample')!
		const predicate = Object.keys(((await stored(engine, 'rule', rule)).expression as { predicates: JsonObject }).predicates)[0]!
		expect(finding.node).toBe(rule)
		expect(finding.sampling).toMatchObject({ claim: 'invariant', definition: predicate, inputs: { [ids['tmp:items']!]: [], [ids['tmp:coupon']!]: '1' }, minimal: true, found: 'sample' })
		expect(finding.sampling!.suggestion).toMatchObject({ reason: 'counterexample', values: { [ids['tmp:items']!]: [], [ids['tmp:coupon']!]: '1' } })
		expect(finding.message).toContain(predicate)
		const row = await invariantRow(engine, rule)
		expect(row.lifecycle[0]!.status).toBe('assume_counterexample')
		expect(row.evidence.filter(entry => entry.kind === 'invariant_anchor')).toEqual([])
	})

	it('is unfinished and no evidence when the assume is proved never to hold, though every row agrees (D579 (4))', async () => {
		const { engine, ids } = await workspace()
		const rule = ids['tmp:invariant']!
		// 折價券小於 0：折價券的範圍從 0 起，證得出永遠不成立。
		await setAssume(engine, rule, { op: 'lt', args: [{ noun: ids['tmp:coupon'] }, money('0')] })
		const found = await validate(engine)
		expect(anchorFindings(found)).toEqual([['advisory', 'unfinished', 'anchor.assume_vacuous', '/anchors/0/assume']])
		expect(blocksMerge(found)).toEqual([])
		const finding = found.find(entry => entry.code === 'anchor.assume_vacuous')!
		expect(finding.node).toBe(rule)
		expect(finding.message).toMatch(/never holds for a legal input \(proved by .+\)/u)
		expect(finding.message).toContain('not verification evidence')
		const index = await indexOf(engine)
		const row = await invariantRow(engine, rule)
		expect(row.lifecycle[0]!.status).toBe('assume_vacuous')
		expect(row.evidence.filter(entry => entry.kind === 'invariant_anchor')).toEqual([])
		expect(row.status).toBe('gap')
		expect((await computeCoverage(index)).gaps.map(gap => gap.nodeId)).toContain(rule)
		// 改成會成立的假設之後，例子列又算依據。
		await setAssume(engine, rule, { op: 'eq', args: [{ noun: ids['tmp:coupon'] }, money('0')] })
		expect(anchorFindings(await validate(engine))).toEqual([])
		expect((await invariantRow(engine, rule)).lifecycle[0]!.status).toBe('sampled_under_assume')
	})

	it('counts as never holding when every legal input was tried and none meets the assume, though no proof covers it (D579 (4))', async () => {
		// 等級是 0 到 3，平方等於 2 的沒有：非線性證不出，但是四種都看過。
		const level = { op: 'mul', args: [{ noun: 'level' }, { noun: 'level' }] }
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:level', data: { key: 'level', title: '等級', definition: '等級。', type: { type: 'integer', min: '0', max: '3' } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:small', data: { parent: 'tmp:order', statement: '等級不大。', expression: { predicates: { levelSmall: { predicate: { op: 'lte', args: [{ noun: 'level' }, { literal: { type: 'integer', value: '3' } }] } } } }, anchors: [{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'levelSmall', assume: { op: 'eq', args: [level, { literal: { type: 'integer', value: '2' } }] } }] } },
		])
		const found = (await validate(engine)).filter(entry => entry.node === ids['tmp:small'])
		expect(anchorFindings(found)).toEqual([['advisory', 'unfinished', 'anchor.assume_vacuous', '/anchors/0/assume']])
		expect(found.find(entry => entry.code === 'anchor.assume_vacuous')!.message).toContain('every legal input was checked')
	})

	it('keeps the evidence at examples level and lists an information when no sample meets the assume but that is not proved', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'noun', alias: 'tmp:serial', data: { key: 'serial', title: '序號', definition: '序號。', type: { type: 'integer', min: '0', max: '1000000000' } } }])
		const rule = ids['tmp:invariant']!
		// 序號的平方是 123456789 的平方：只有一個序號成立，非線性證不出，抽樣也沒有碰到。
		const serial = { noun: ids['tmp:serial'] }
		await setAssume(engine, rule, { op: 'eq', args: [{ op: 'mul', args: [serial, serial] }, { literal: { type: 'integer', value: '15241578750190521' } }] })
		const found = await validate(engine)
		expect(anchorFindings(found)).toEqual([['advisory', 'information', 'anchor.assume_unmet', '/anchors/0/assume']])
		expect(found.find(entry => entry.code === 'anchor.assume_unmet')!.sampling).toMatchObject({ claim: 'invariant', counts: { samples: 200, checked: 0, unmet: 200 } })
		const row = await invariantRow(engine, rule)
		expect(row.lifecycle[0]!.status).toBe('examples_consistent')
		expect(row.evidence.find(entry => entry.kind === 'invariant_anchor')).toMatchObject({ level: 'examples' })
	})

	it('gives the same result after every key is renamed (D328, D337)', async () => {
		const { engine, ids } = await workspace()
		const rule = ids['tmp:invariant']!
		await setAssume(engine, rule, { op: 'gte', args: [{ noun: ids['tmp:coupon'] }, money('0')] })
		const pick = (list: readonly ValidationDiagnostic[]) => list.filter(entry => entry.code === 'anchor.assume_counterexample').map(entry => ({ path: entry.path, message: entry.message, sampling: entry.sampling }))
		const before = pick(await validate(engine))
		expect(before).toHaveLength(1)
		for (const [alias, key] of [['tmp:coupon', 'voucher'], ['tmp:count', 'pieces']] as const) {
			const data = await stored(engine, 'noun', ids[alias]!)
			await write(engine, [{ op: 'update', id: ids[alias]!, data: { ...data, key } }], { [ids[alias]!]: await revisionOf(engine, 'noun', ids[alias]!) })
		}
		const view = (await readSemanticNodeById(engine, rule)).view!.node.data
		const predicates = (view.expression as { predicates: Record<string, JsonObject> }).predicates
		const renamed = { ...view, expression: { predicates: { voucherWithinSubtotal: predicates.couponWithinSubtotal! } }, anchors: (view.anchors as JsonObject[]).map(anchor => ({ ...anchor, predicate: 'voucherWithinSubtotal' })) }
		await write(engine, [{ op: 'update', id: rule, data: renamed as JsonObject }], { [rule]: await revisionOf(engine, 'rule', rule) })
		expect(pick(await validate(engine))).toEqual(before)
	})

	it('reports an assume that does not compose with the nouns as an error and does not sample', async () => {
		const { engine, ids } = await workspace()
		const rule = ids['tmp:invariant']!
		const file = `semantic/rules/${rule}.json`
		// 件數（整數）和金額比較：型別不相容。
		await setAssume(engine, rule, { op: 'gte', args: [{ noun: ids['tmp:count'] }, money('0')] })
		const mismatch = await validate(engine)
		expect(anchorFindings(mismatch)).toEqual([['error', '', 'expression.composition_invalid', '/anchors/0/assume']])
		expect(blocksMerge(mismatch).map(entry => [entry.code, entry.file, entry.path])).toEqual([['expression.composition_invalid', file, '/anchors/0/assume']])
		expect(await checkAnchor(indexWorld(await indexOf(engine)), rule, 0)).toBeUndefined()
		expect((await invariantRow(engine, rule)).lifecycle[0]!.status).toBe('examples_consistent')
		// 明細是 list 名詞，不能當單一的值用。
		await setAssume(engine, rule, { op: 'gte', args: [{ noun: ids['tmp:items'] }, money('0')] })
		expect(anchorFindings(await validate(engine))).toEqual([['error', '', 'expression.reference_kind', '/anchors/0/assume/args/0/noun']])
	})

	it('reports sampling that cannot finish, and a used-up budget, as check incomplete', async () => {
		// 平均每件的折價不超過小計：件數是 0 時除以 0，求不出 Predicate。假設「件數是 0」讓滿足假設的樣本全部求不出。
		const { engine, ids } = await workspace([{ op: 'create', kind: 'rule', alias: 'tmp:average', data: {
			parent: 'tmp:order',
			statement: '等待付款時，平均每件的折價不超過小計。',
			expression: { predicates: { averageWithinSubtotal: { predicate: { op: 'lte', args: [{ op: 'div', args: [{ noun: 'coupon' }, { noun: 'count' }], scale: 0, rounding: 'half-up' }, { formula: 'subtotal' }] } } } },
			anchors: [{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'averageWithinSubtotal' }],
		} }])
		const rule = ids['tmp:average']!
		await setAssume(engine, rule, { op: 'eq', args: [{ noun: ids['tmp:count'] }, { literal: { type: 'integer', value: '0' } }] })
		const found = (await validate(engine)).filter(entry => entry.node === rule)
		expect(anchorFindings(found)).toEqual([['advisory', 'checkIncomplete', 'anchor.sampling_incomplete', '/anchors/0/assume']])
		expect(found.find(entry => entry.code === 'anchor.sampling_incomplete')!.sampling!.counts).toMatchObject({ checked: 0 })
	})

	it('does not sample an anchor whose Rule is deleted', async () => {
		const { engine, ids } = await workspace()
		const rule = ids['tmp:invariant']!
		await setAssume(engine, rule, { op: 'gte', args: [{ noun: ids['tmp:coupon'] }, money('0')] })
		expect(anchorFindings(await validate(engine)).map(entry => entry[2])).toEqual(['anchor.assume_counterexample'])
		// Rule 軟刪除：不抽樣。
		await softDelete(engine, 'rule', rule)
		expect(anchorFindings(await validate(engine))).toEqual([])
		expect(await checkAnchor(indexWorld(await indexOf(engine)), rule, 0)).toBeUndefined()
	})

	it('does not sample an anchor whose Lifecycle is deleted', async () => {
		const { engine, ids } = await workspace()
		const rule = ids['tmp:invariant']!
		await setAssume(engine, rule, { op: 'gte', args: [{ noun: ids['tmp:coupon'] }, money('0')] })
		await write(engine, [{ op: 'delete', id: ids['tmp:payment']! }], { [ids['tmp:payment']!]: await revisionOf(engine, 'lifecycle', ids['tmp:payment']!) })
		// 只剩「Lifecycle 已刪除」的 warning，沒有抽樣的診斷。
		expect((await validate(engine)).filter(entry => entry.code.startsWith('anchor.')).map(entry => entry.code)).toEqual(['anchor.lifecycle_deleted'])
	})
})

describe('known contradictions found by sampling count against a linked invariant anchor (11 §6, D355 point 3)', () => {
	it('is not evidence when a formula the Predicate reads goes out of its declared range on sampled inputs, though every example row agrees', async () => {
		// 上限 1000 的小計：例子列是 500，沒有超過；抽樣找得到超過的輸入。
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:cap', data: { parent: 'tmp:order', statement: '上限 1000。', expression: { formulas: { capped: { type: { type: 'money', currency: 'TWD', scale: 0, max: '1000' }, expression: { formula: 'subtotal' } } } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:p', data: { parent: 'tmp:order', statement: 'P', expression: { predicates: { withinCapped: { predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'capped' }] } } } }, anchors: [{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'withinCapped' }] } },
		])
		const found = await validate(engine)
		expect(found.filter(entry => entry.kind === 'knownContradiction').map(entry => [entry.code, entry.node])).toEqual([['formula.result_out_of_range', ids['tmp:cap']]])
		expect((await invariantRow(engine, ids['tmp:p']!)).lifecycle[0]!.status).toBe('predicate_contradiction')
		// 同一份 Workspace 裡不讀那個公式的錨點不受影響。
		expect((await invariantRow(engine, ids['tmp:invariant']!)).lifecycle[0]!.status).toBe('examples_consistent')
	})
})
