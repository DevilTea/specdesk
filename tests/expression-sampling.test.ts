import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { blocksMerge } from '../src/platform/derived-index/validate'
import { CHECK_LIMITS_DEFAULT, setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimsIn, claimSkipped } from '../src/platform/semantic/claim-plan'
import { ruleDefinitionViews } from '../src/platform/semantic/expression-reads'
import { claimChecks, ruleSamplingFindings, sampleDefinition } from '../src/platform/semantic/expression-sampling'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, revisionOf, stored, validate, write } from './support/expressions'

// 驗收依據（W-03g2，docs/plan/phase-1.md 的 W-03g2 列；11 §6「公式的 property-based testing」、§7.4「診斷的種類」的歸屬）：
// (1) PBT 放進 validate；seed 是編譯後定義的 digest，改 `key` 不改變結果（D328、D337）。
// (2) 反例的歸類：結果超出宣告的範圍是已知矛盾；除以 0 是未完成；證明走不到的 if 分支、永遠檢查不到的性質是未完成；只是抽樣沒走到的分支是資訊；
//     宣告的主張證不出、抽樣也沒有反例時只有層級，不產生診斷（D360）。
// (3) 撰寫的性質的反例是已知矛盾（D361）；第二組輸入全部超出範圍、樣本全部捨棄是檢查沒有完成。
// (4) 反例附建議的例子列：輸入填好、預期留空（D347 第 3 點）。
// 這些都是建議性診斷，不擋 merge（D265）；已刪除的 Rule 不列；一次 validate 的抽樣有共用的預算，用完是檢查沒有完成。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

const money = (value: string) => ({ literal: { type: 'money', currency: 'TWD', value } })
const integer = (value: string) => ({ literal: { type: 'integer', value } })
const twd = (extra: JsonObject = {}) => ({ type: 'money', currency: 'TWD', scale: 0, ...extra })

type Sampled = readonly (readonly [string, string, string, string])[]
/** 抽樣的診斷：種類、診斷碼、所在定義或性質的 `key`、主張。 */
function sampled(list: readonly ValidationDiagnostic[], keyOf: (id: string) => string): Sampled {
	return list.filter(item => item.sampling).map(item => [item.kind ?? '', item.code, keyOf(item.path.split('/')[3]!), item.sampling!.claim] as const).sort((a, b) => a.join(' ').localeCompare(b.join(' ')))
}

async function workspace(expression: JsonObject, nouns: readonly Parameters<typeof write>[1][number][] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases: ids } = await write(engine, [
		...ORDER_NOUNS,
		...ORDER_RULES,
		{ op: 'create', kind: 'noun', alias: 'tmp:count', data: { key: 'count', title: '件數', definition: '件數。', type: { type: 'integer', min: '0', max: '100' } } },
		...nouns,
		{ op: 'create', kind: 'rule', alias: 'tmp:checked', data: { parent: 'tmp:order', statement: '要抽樣的公式。', expression } },
	])
	const rule = ids['tmp:checked']!
	const keys = async () => {
		const saved = (await stored(engine, 'rule', rule)).expression as Record<string, Record<string, { key: string }>>
		const table = new Map<string, string>()
		for (const group of Object.values(saved)) for (const [id, element] of Object.entries(group)) table.set(id, element.key)
		return (id: string) => table.get(id) ?? id
	}
	const world = async () => indexWorld(await indexOf(engine))
	const idOf = async (key: string) => {
		const saved = (await stored(engine, 'rule', rule)).expression as Record<string, Record<string, { key: string }>>
		for (const group of Object.values(saved)) for (const [id, element] of Object.entries(group)) if (element.key === key) return id
		throw new Error(`no element ${key}`)
	}
	return { engine, ids, rule, keys, world, idOf }
}

describe('proof and sampling of formulas in validate (W-03g2 acceptance 1, 2, 4; 11 §6, §7.4)', () => {
	it('classifies each counterexample and keeps provable or merely sampled claims silent', async () => {
		const { engine, ids, keys, world, idOf } = await workspace({
			formulas: {
				// 折價券比小計大時小於 0：超出宣告的範圍，已知矛盾。
				payable: { type: twd({ min: '0' }), expression: { op: 'sub', args: [{ formula: 'subtotal' }, { noun: 'coupon' }] } },
				// 件數可以是 0：除以 0，未完成。
				average: { type: twd(), expression: { op: 'div', args: [{ noun: 'coupon' }, { noun: 'count' }], scale: 0, rounding: 'half-up' } },
				// 折價券不會小於 0：then 分支證明走不到，未完成。
				fee: { type: twd({ min: '0' }), expression: { op: 'if', condition: { op: 'lt', args: [{ noun: 'coupon' }, money('0')] }, then: money('5'), else: money('0') } },
				// 件數的平方不會是 2，但證明層處理不了非線性：抽樣沒走到，資訊。
				rare: { type: { type: 'integer' }, expression: { op: 'if', condition: { op: 'eq', args: [{ op: 'mul', args: [{ noun: 'count' }, { noun: 'count' }] }, integer('2')] }, then: integer('1'), else: integer('0') } },
				// (件數 − 1) 的平方不會小於 0，但區間分析和線性算術都證不出：抽樣通過，只有層級，沒有診斷。
				square: { type: { type: 'integer', min: '0' }, expression: { op: 'add', args: [{ op: 'sub', args: [{ op: 'mul', args: [{ noun: 'count' }, { noun: 'count' }] }, { op: 'mul', args: [integer('2'), { noun: 'count' }] }] }, integer('1')] } },
				// 引用 payable：範圍的矛盾歸屬 payable，那裡已經報了，這裡不重複。
				viaPayable: { type: twd(), expression: { op: 'add', args: [{ formula: 'payable' }, money('1')] } },
			},
		})
		const found = await validate(engine)
		const keyOf = await keys()
		expect(sampled(found, keyOf)).toEqual([
			['information', 'formula.branch_not_sampled', 'rare', 'branch'],
			['knownContradiction', 'formula.result_out_of_range', 'payable', 'range'],
			['unfinished', 'formula.branch_unreachable', 'fee', 'branch'],
			['unfinished', 'formula.evaluation_failure', 'average', 'defined'],
		])
		// 都是建議性診斷，不擋 merge（D265）。
		expect(found.filter(item => item.sampling).every(item => item.level === 'advisory')).toBe(true)
		expect(blocksMerge(found)).toEqual([])
		// 反例縮到最小，寫法和試算的輸入相同（名詞 ID → 值），並附建議的例子列：輸入填好、沒有預期（D347 第 3 點）。
		const contradiction = found.find(item => item.code === 'formula.result_out_of_range' && item.sampling)!
		expect(contradiction.sampling).toMatchObject({ claim: 'range', definition: await idOf('payable'), minimal: true, inputs: { [ids['tmp:items']!]: [], [ids['tmp:coupon']!]: '1' } })
		expect(contradiction.sampling!.suggestion).toEqual({ values: contradiction.sampling!.inputs, reason: 'counterexample', note: expect.any(String) })
		const failure = found.find(item => item.code === 'formula.evaluation_failure')!
		expect(failure.sampling!.inputs).toEqual({ [ids['tmp:coupon']!]: '0', [ids['tmp:count']!]: '0' })
		expect(failure.message).toContain('DIVISION_BY_ZERO')
		// 層級（D347 第 4 點、D360）：證得出是證明；證不出、抽樣沒有反例是抽樣通過，帶證不出的原因。
		const all = await world()
		expect(sampleDefinition(all, await idOf('fee'))!.claims).toEqual({ range: { status: 'proved', method: 'interval' }, defined: { status: 'proved', method: 'interval' } })
		expect(sampleDefinition(all, await idOf('square'))!.claims.range).toMatchObject({ status: 'sampled', proof: 'nonlinear', counts: { samples: 200, checked: 200 } })
		expect(sampleDefinition(all, await idOf('viaPayable'))!.claims.defined).toMatchObject({ status: 'counterexample', cause: { code: 'RESULT_OUT_OF_RANGE', definition: await idOf('payable') } })
	})

	it('reports a range contradiction found through a dependent formula on the definition that found it, attributed to its owner (D314, D355)', async () => {
		const serial = { op: 'create', kind: 'noun', alias: 'tmp:serial', data: { key: 'serial', title: '序號', definition: '序號。', type: { type: 'integer', min: '0', max: '1000000' } } } as const
		const { engine, keys, world, idOf } = await workspace({
			formulas: {
				// 只有序號是 424242 時（3 倍是 1272726）是 −1，超出宣告的範圍；非線性，證不出。抽樣偏向定義裡的數字兩側，這個公式裡沒有 424242，直接抽它抽不到。
				narrow: { type: { type: 'integer', min: '0' }, expression: { op: 'sub', args: [{ op: 'mul', args: [{ op: 'sub', args: [{ op: 'mul', args: [{ noun: 'serial' }, integer('3')] }, integer('1272726')] }, { op: 'sub', args: [{ op: 'mul', args: [{ noun: 'serial' }, integer('3')] }, integer('1272726')] }] }, integer('1')] } },
				// 這個公式的比較門檻正好是那個值，從這裡找得到。
				gated: { type: { type: 'integer' }, expression: { op: 'if', condition: { op: 'eq', args: [{ noun: 'serial' }, integer('424242')] }, then: { formula: 'narrow' }, else: integer('0') } },
			},
		}, [serial])
		const found = await validate(engine)
		expect(sampled(found, await keys())).toEqual([
			// then 分支只有在求得出值時才算走到：那裡求值失敗，證明層也處理不了，所以是「抽樣沒走到」。
			['information', 'formula.branch_not_sampled', 'gated', 'branch'],
			['knownContradiction', 'formula.result_out_of_range', 'gated', 'defined'],
		])
		const all = await world()
		expect(sampleDefinition(all, await idOf('narrow'))!.claims.range).toMatchObject({ status: 'sampled', proof: 'nonlinear' })
		// 矛盾歸屬超出範圍的那個公式（D355 第 3 點），診斷報在發現它的定義上。
		const finding = found.find(item => item.code === 'formula.result_out_of_range')!
		expect(finding.sampling!.definition).toBe(await idOf('narrow'))
		expect(finding.path).toBe(`/expression/formulas/${await idOf('gated')}`)
		expect(finding.message).toContain(await idOf('narrow'))
	})

	it('gives the same findings after every key is renamed (D328, D337)', async () => {
		const { engine, ids, rule, keys } = await workspace({
			formulas: {
				payable: { type: twd({ min: '0' }), expression: { op: 'sub', args: [{ formula: 'subtotal' }, { noun: 'coupon' }] } },
				// 非線性：證明層處理不了，反例只能靠抽樣，結果要看種子。
				area: { type: { type: 'integer', max: '2500' }, expression: { op: 'mul', args: [{ noun: 'count' }, { noun: 'count' }] } },
			},
			properties: { capped: { holds: { op: 'lte', args: [{ op: 'mul', args: [{ noun: 'count' }, { noun: 'count' }] }, integer('8000')] } } },
		})
		const strip = (list: readonly ValidationDiagnostic[]) => list.filter(item => item.sampling).map(({ code, path, kind, sampling, message }) => ({ code, path, kind, sampling, message }))
		const before = strip(await validate(engine))
		expect(before.map(item => item.code).sort()).toEqual(['formula.result_out_of_range', 'formula.result_out_of_range', 'property.counterexample'])
		expect(before.find(item => item.sampling?.definition !== undefined && item.sampling.inputs?.[ids['tmp:count']!] !== undefined)?.sampling?.found).toBe('sample')
		// 名詞、公式、性質的 `key` 全部改掉（內容不變）。
		for (const [alias, key] of [['tmp:coupon', 'voucher'], ['tmp:count', 'pieces']] as const) {
			const data = (await readSemanticNodeById(engine, ids[alias]!)).view!.node.data
			await write(engine, [{ op: 'update', id: ids[alias]!, data: { ...data, key } as JsonObject }], { [ids[alias]!]: await revisionOf(engine, 'noun', ids[alias]!) })
		}
		const view = (await readSemanticNodeById(engine, rule)).view!.node.data as JsonObject & { expression: { formulas: Record<string, JsonObject>; properties: Record<string, JsonObject> } }
		const renamed = { formulas: { due: view.expression.formulas.payable!, surface: view.expression.formulas.area! }, properties: { bounded: view.expression.properties.capped! } }
		await write(engine, [{ op: 'update', id: rule, data: { ...view, expression: renamed } as JsonObject }], { [rule]: await revisionOf(engine, 'rule', rule) })
		const keyOf = await keys()
		expect([keyOf(before[0]!.path.split('/')[3]!), keyOf(before[1]!.path.split('/')[3]!), keyOf(before[2]!.path.split('/')[3]!)].sort()).toEqual(['bounded', 'due', 'surface'])
		expect(strip(await validate(engine))).toEqual(before)
	})

	it('skips deleted rules and definitions that do not compile', async () => {
		const { engine, ids, rule, keys } = await workspace({
			formulas: {
				payable: { type: twd({ min: '0' }), expression: { op: 'sub', args: [{ formula: 'subtotal' }, { noun: 'coupon' }] } },
				// 引用的名詞待會刪掉型別以外的東西不行；改成引用另一條 Rule 的公式、再讓那條公式型別對不上。
				shippingPlusCount: { type: twd(), expression: { op: 'add', args: [{ formula: 'shipping' }, money('1')] } },
			},
		})
		// shipping 改成整數：shippingPlusCount 的閉包編譯有錯（validate 的 error），不抽樣。
		const shipping = ids['tmp:shipping']!
		const data = (await readSemanticNodeById(engine, shipping)).view!.node.data as JsonObject & { expression: { formulas: Record<string, JsonObject>; predicates: Record<string, JsonObject> } }
		await write(engine, [{ op: 'update', id: shipping, data: { ...data, expression: { ...data.expression, formulas: { shipping: { ...data.expression.formulas.shipping!, type: { type: 'integer' }, expression: { op: 'if', condition: { predicate: 'freeShipping' }, then: integer('0'), else: integer('80') } } } } } as JsonObject }], { [shipping]: await revisionOf(engine, 'rule', shipping) })
		const found = await validate(engine)
		expect(found.filter(item => item.code === 'expression.composition_invalid').length).toBeGreaterThan(0)
		expect(sampled(found, await keys())).toEqual([['knownContradiction', 'formula.result_out_of_range', 'payable', 'range']])
		// Rule 軟刪除之後，建議性診斷不列（D252）。
		await write(engine, [{ op: 'delete', id: rule }], { [rule]: await revisionOf(engine, 'rule', rule) })
		expect((await validate(engine)).filter(item => item.sampling)).toEqual([])
	})

	it('stops when the sampling budget of one validation is used up', async () => {
		const { rule, world, idOf } = await workspace({
			formulas: {
				payable: { type: twd({ min: '0' }), expression: { op: 'sub', args: [{ formula: 'subtotal' }, { noun: 'coupon' }] } },
				square: { type: { type: 'integer', min: '0' }, expression: { op: 'mul', args: [{ noun: 'count' }, { noun: 'count' }] } },
				third: { type: { type: 'integer' }, expression: { op: 'add', args: [{ noun: 'count' }, integer('1')] } },
			},
		})
		const all = await world()
		// 預算照每個定義用掉的樣本和證明扣；有沒有快取結果都一樣。
		const full = { remaining: 200_000 }
		const complete = await ruleSamplingFindings(all, rule, full)
		const again = { remaining: 200_000 }
		expect(await ruleSamplingFindings(all, rule, again)).toEqual(complete)
		expect(again.remaining).toBe(full.remaining)
		expect(full.remaining).toBeLessThan(200_000)
		// 只夠第一個定義：剩下的列一筆檢查沒有完成，寫明還有幾個沒抽樣。
		const tight = { remaining: 1 }
		const partial = await ruleSamplingFindings(all, rule, tight)
		expect(partial.map(item => [item.kind, item.code, item.path])).toEqual([
			['knownContradiction', 'formula.result_out_of_range', `/expression/formulas/${await idOf('payable')}`],
			['checkIncomplete', 'formula.sampling_incomplete', `/expression/formulas/${await idOf('square')}`],
		])
		expect(partial[1]!.message).toContain('this and the 1 following')
	})
})

describe('proof and sampling of authored properties in validate (W-03g2 acceptance 2, 3; 11 §6, D360, D361)', () => {
	it('reports a broken property as a known contradiction, with both sets of inputs', async () => {
		const { engine, ids, keys } = await workspace({
			formulas: { payable: { type: twd(), expression: { op: 'sub', args: [{ formula: 'subtotal' }, { noun: 'coupon' }] } } },
			properties: {
				// 折價券多 1 元，應付金額不會變少：寫反了。
				wrong: { followUp: { coupon: { op: 'add', args: [{ noun: 'coupon' }, money('1')] } }, holds: { op: 'gte', args: [{ formula: 'payable', run: 'followUp' }, { formula: 'payable' }] } },
				// 寫對的：證明或抽樣通過，沒有診斷。
				right: { followUp: { coupon: { op: 'add', args: [{ noun: 'coupon' }, money('1')] } }, holds: { op: 'lte', args: [{ formula: 'payable', run: 'followUp' }, { formula: 'payable' }] } },
			},
		})
		const found = await validate(engine)
		expect(sampled(found, await keys())).toEqual([['knownContradiction', 'property.counterexample', 'wrong', 'property']])
		const finding = found.find(item => item.code === 'property.counterexample')!
		expect(finding.sampling).toMatchObject({ claim: 'property', minimal: true, inputs: { [ids['tmp:coupon']!]: '0' }, followUp: { [ids['tmp:coupon']!]: '1' } })
		expect(finding.sampling!.suggestion).toMatchObject({ values: finding.sampling!.inputs, reason: 'counterexample' })
		expect(blocksMerge(found)).toEqual([])
	})

	it('reports a property nothing reaches as unfinished, and one whose samples are all discarded as check incomplete', async () => {
		const { engine, keys, world, idOf } = await workspace({
			properties: {
				// 折價券不會小於 0：`assume` 永遠不成立，證得出來，未完成（D360）。
				never: { assume: { op: 'lt', args: [{ noun: 'coupon' }, money('0')] }, holds: { op: 'lte', args: [{ noun: 'coupon' }, money('10')] } },
				// 第二組輸入的件數是 (件數 − 1)² + 101，一定超過上限 100，但證明層處理不了非線性：樣本全部捨棄，檢查沒有完成（11 §6〔共識：D361〕）。
				discarded: {
					followUp: { count: { op: 'add', args: [{ op: 'sub', args: [{ op: 'mul', args: [{ noun: 'count' }, { noun: 'count' }] }, { op: 'mul', args: [integer('2'), { noun: 'count' }] }] }, integer('102')] } },
					holds: { op: 'gte', args: [{ noun: 'count', run: 'followUp' }, { noun: 'count' }] },
				},
			},
		})
		const found = await validate(engine)
		expect(sampled(found, await keys())).toEqual([
			['checkIncomplete', 'property.sampling_incomplete', 'discarded', 'property'],
			['unfinished', 'property.vacuous', 'never', 'property'],
		])
		expect(found.find(item => item.code === 'property.sampling_incomplete')!.sampling!.counts).toMatchObject({ samples: 200, checked: 0, discarded: 200 })
		expect(sampleDefinition(await world(), await idOf('never'))!.claims.property).toEqual({ status: 'vacuous', method: 'interval' })
	})

	it('reports as unfinished only an assume that never holds: follow-up inputs proved always out of range are check incomplete (review of W-03g2; 11 §6 D361, §7.4 D360)', async () => {
		const { engine, keys, world, idOf, rule } = await workspace({
			properties: {
				// 第二組輸入的件數是件數 + 1000，一定超過上限 100，線性的、證得出來：樣本全部捨棄，檢查沒有完成，不是未完成。
				alwaysOut: { followUp: { count: { op: 'add', args: [{ noun: 'count' }, integer('1000')] } }, holds: { op: 'gte', args: [{ noun: 'count', run: 'followUp' }, { noun: 'count' }] } },
				// `assume` 成立得了，但第二組輸入一樣全部超出範圍：也是檢查沒有完成。
				outUnderAssume: { assume: { op: 'gte', args: [{ noun: 'count' }, integer('50')] }, followUp: { count: { op: 'add', args: [{ noun: 'count' }, integer('1000')] } }, holds: { op: 'gte', args: [{ noun: 'count', run: 'followUp' }, { noun: 'count' }] } },
				// `assume` 永遠不成立：未完成（D360）。
				neverAssume: { assume: { op: 'lt', args: [{ noun: 'count' }, integer('0')] }, holds: { op: 'gte', args: [{ noun: 'count' }, integer('0')] } },
				// `assume` 要件數大於 50 又小於 40，線性整數算術證得出永遠不成立；`holds` 是非線性的，bedrock 自己不會回報「檢查不到」，還把性質標成證明。
				// 也是未完成：什麼都沒檢查到的性質不能標成證明（review 第二輪）。
				// 同一個 `assume`，`holds` 證不出、也不是永遠成立（沒有樣本滿足 `assume`）：一樣是未完成。
				unsampled: { assume: { op: 'all', args: [{ op: 'gt', args: [{ noun: 'count' }, integer('50')] }, { op: 'lt', args: [{ noun: 'count' }, integer('40')] }] }, holds: { op: 'lte', args: [{ op: 'mul', args: [{ noun: 'count' }, { noun: 'count' }] }, integer('50')] } },
				contradictory: { assume: { op: 'all', args: [{ op: 'gt', args: [{ noun: 'count' }, integer('50')] }, { op: 'lt', args: [{ noun: 'count' }, integer('40')] }] }, holds: { op: 'gte', args: [{ op: 'mul', args: [{ noun: 'count' }, { noun: 'count' }] }, integer('0')] } },
			},
		})
		const found = await validate(engine)
		expect(sampled(found, await keys())).toEqual([
			['checkIncomplete', 'property.sampling_incomplete', 'alwaysOut', 'property'],
			['checkIncomplete', 'property.sampling_incomplete', 'outUnderAssume', 'property'],
			['unfinished', 'property.vacuous', 'contradictory', 'property'],
			['unfinished', 'property.vacuous', 'neverAssume', 'property'],
			['unfinished', 'property.vacuous', 'unsampled', 'property'],
		])
		expect(sampleDefinition(await world(), await idOf('contradictory'))!.claims.property).toEqual({ status: 'vacuous', method: 'linear' })
		expect(sampleDefinition(await world(), await idOf('unsampled'))!.claims.property).toEqual({ status: 'vacuous', method: 'linear' })
		expect(found.filter(item => item.code === 'property.vacuous').map(item => item.message)).toContain('The assume of this property never holds for a legal input, so the property checks nothing (proved by interval analysis; 11 §6, D360).')
		expect(found.filter(item => item.code === 'property.sampling_incomplete').map(item => item.message)).toEqual(Array.from({ length: 2 }, () => 'No legal input reaches the holds of this property: its follow-up inputs are always out of range, or evaluation always fails (proved by linear integer arithmetic), so every sample would be discarded and the check did not finish (11 §6, D361).'))
		expect(sampleDefinition(await world(), await idOf('alwaysOut'))!.claims.property).toEqual({ status: 'incomplete', reason: 'unreachable', method: 'linear' })
		expect(sampleDefinition(await world(), await idOf('outUnderAssume'))!.claims.property).toEqual({ status: 'incomplete', reason: 'unreachable', method: 'linear' })
		// 讀取的標示也分開說。
		const view = (await readSemanticNodeById(engine, rule)).view!
		const text = (key: string) => view.properties!.find(item => item.key === key)!.checks!.map(check => [check.status, check.text])
		expect(text('alwaysOut')).toEqual([['incomplete', 'Not finished: no valid input reaches the holds (its follow-up inputs are always out of range, or evaluation always fails; proved by linear integer arithmetic); validate reports it.']])
		expect(text('neverAssume')).toEqual([['vacuous', 'Not finished: the assume can never hold (proved by interval analysis), so nothing was checked; validate reports it.']])
	})
})

describe('evidence levels in the read of a Rule (W-03g2 acceptance 6; 11 §6, D312, D347 point 4, D360, D395)', () => {
	it('labels each claim of a formula and each authored property as proved or sampled, says why a claim is not proved, and what the proof covers', async () => {
		const { engine, rule } = await workspace({
			formulas: {
				fee: { type: twd({ min: '0' }), expression: { op: 'if', condition: { op: 'gt', args: [{ noun: 'coupon' }, money('100')] }, then: money('5'), else: money('0') } },
				square: { type: { type: 'integer', min: '0' }, expression: { op: 'add', args: [{ op: 'sub', args: [{ op: 'mul', args: [{ noun: 'count' }, { noun: 'count' }] }, { op: 'mul', args: [integer('2'), { noun: 'count' }] }] }, integer('1')] } },
				payable: { type: twd({ min: '0' }), expression: { op: 'sub', args: [{ formula: 'subtotal' }, { noun: 'coupon' }] } },
				average: { type: twd(), expression: { op: 'div', args: [{ noun: 'coupon' }, { noun: 'count' }], scale: 0, rounding: 'half-up' } },
			},
			predicates: { cheap: { predicate: { op: 'lte', args: [{ noun: 'coupon' }, money('10')] } } },
			properties: {
				right: { followUp: { coupon: { op: 'add', args: [{ noun: 'coupon' }, money('1')] } }, holds: { op: 'lte', args: [{ formula: 'payable', run: 'followUp' }, { formula: 'payable' }] } },
				squares: { assume: { op: 'gte', args: [{ noun: 'count' }, integer('50')] }, holds: { op: 'gte', args: [{ formula: 'square' }, integer('0')] } },
				never: { assume: { op: 'lt', args: [{ noun: 'coupon' }, money('0')] }, holds: { op: 'lte', args: [{ noun: 'coupon' }, money('10')] } },
			},
		})
		const view = (await readSemanticNodeById(engine, rule)).view!
		const of = (list: readonly { key: string; checks?: readonly { claim: string; status: string; level?: string; text: string }[] }[]) => Object.fromEntries(list.map(item => [item.key, item.checks!.map(check => [check.claim, check.status, check.level ?? ''])]))
		const text = (list: readonly { key: string; checks?: readonly { claim: string; text: string }[] }[], key: string, claim: string) => list.find(item => item.key === key)!.checks!.find(check => check.claim === claim)!.text
		// 公式有「結果在宣告範圍內」和「求值不失敗」兩個主張，Predicate 只有後者；通過的才有層級。
		expect(of(view.definitions!)).toEqual({
			fee: [['range', 'proved', 'proved'], ['defined', 'proved', 'proved']],
			square: [['range', 'sampled', 'sampled'], ['defined', 'sampled', 'sampled']],
			payable: [['range', 'counterexample', ''], ['defined', 'counterexample', '']],
			average: [['range', 'proved', 'proved'], ['defined', 'counterexample', '']],
			cheap: [['defined', 'proved', 'proved']],
		})
		expect(of(view.properties!)).toEqual({ right: [['property', 'sampled', 'sampled']], squares: [['property', 'proved', 'proved']], never: [['property', 'vacuous', '']] })
		// 證明：寫方法；「求值不失敗」寫明證明涵蓋的是什麼（D395）。
		expect(text(view.definitions!, 'fee', 'range')).toBe('Proved by interval analysis: the result is within the declared range for every valid input.')
		expect(text(view.definitions!, 'fee', 'defined')).toBe('Proved by interval analysis: for every valid input, evaluation does not divide by zero, does not use a value that is not given, and no value leaves its declared range. The proof covers only these failures; the digit limits of evaluation are not part of it (D395).')
		// 抽樣通過：寫為什麼沒有證明、檢查了幾個樣本（D360「抽樣通過；證明：處理不了（非線性）」）。
		expect(text(view.definitions!, 'square', 'range')).toBe('Sampled, not proved (the definition is nonlinear): the result was within the declared range on 200 of 200 random valid input(s).')
		expect(text(view.properties!, 'right', 'property')).toMatch(/^Sampled, not proved \(the definition is nonlinear\): the property held on \d+ of 200 random valid input\(s\)( \(.+\))?\.$/u)
		// 沒通過、沒做完：指到 validate，那裡有診斷。
		expect(text(view.definitions!, 'payable', 'range')).toBe('Not passed: sampling found a valid input that is a counterexample; validate reports it.')
		expect(text(view.properties!, 'never', 'property')).toBe('Not finished: the assume can never hold (proved by interval analysis), so nothing was checked; validate reports it.')
		// 讀取不產生診斷：層級只是顯示（D360）。
		expect(view.diagnostics).toEqual([])
	})

	it('leaves the checks out for a definition that does not compile, and marks the ones over the limit of claims as skipped', async () => {
		const { engine, rule, world, idOf } = await workspace({ formulas: {
			// 件數（整數）加金額：型別不相容，編譯不起來。
			broken: { type: twd(), expression: { op: 'add', args: [{ noun: 'count' }, money('1')] } },
			third: { type: { type: 'integer' }, expression: { op: 'add', args: [{ noun: 'count' }, integer('1')] } },
		} })
		const view = (await readSemanticNodeById(engine, rule)).view!
		expect(view.definitions!.map(item => [item.key, item.checks, item.checksSkipped])).toEqual([['broken', undefined, undefined], ['third', expect.arrayContaining([expect.objectContaining({ claim: 'defined' })]), undefined]])
		expect(view.properties).toBeUndefined()
		const all = await world()
		// 和 validate 同一個上限（`SPECDESK_CLAIM_LIMIT`）：超過的這裡也標沒有檢查。
		setCheckLimits({ lifecycleWork: 4_000_000, proofCases: 4096, claims: claimsIn(all).length - 1 })
		try { expect((await ruleDefinitionViews(all, rule)).filter(item => item.checksSkipped).map(item => [claimSkipped(all, { kind: 'definition', id: item.id }), item.checks])).toEqual([[true, undefined]]) }
		finally { setCheckLimits(undefined) }
		expect(await claimChecks(all, await idOf('broken'))).toBeUndefined()
	})
})

describe('the proof case limit is a platform setting (11 §6, D421)', () => {
	afterEach(() => { setCheckLimits(undefined) })

	// 驗收依據（D421）：validate 裡主張的證明用平台設定的案例上限，預設 4,096（bedrock 的預設是 1,024）。量測（11 §6「證明的上限」）：一份最多 4 筆的 list 上
	// 帶篩選的加總，1,024 個案例證不出、4,096 個證得出。主張是「每張訂單的退款不超過已付、每筆退款都指得到訂單時，退款合計不超過已付合計」。
	it('proves a filtered-sum property over four items under the default and only samples it under the old limit', async () => {
		const present = { op: 'eq', args: [{ noun: 'present' }, { literal: { type: 'boolean', value: true } }] }
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases: ids } = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:refund', data: { title: '退款', summary: '退款不超過已付。' } },
			{ op: 'create', kind: 'noun', alias: 'tmp:refunds', data: { key: 'refunds', title: '退款', definition: '退款清單，最多 4 筆。', type: { type: 'list', maxItems: 4, fields: [
				{ key: 'amount', title: '金額', type: twd({ min: '0', max: '100000' }) },
				{ key: 'orderId', title: '訂單', type: { type: 'integer', min: '1', max: '999' } },
			] } } },
			{ op: 'create', kind: 'noun', alias: 'tmp:orderId', data: { key: 'orderId', title: '訂單編號', definition: '這張訂單的編號。', type: { type: 'integer', min: '1', max: '999' } } },
			{ op: 'create', kind: 'noun', alias: 'tmp:paid', data: { key: 'paid', title: '已付金額', definition: '這張訂單已付的金額。', type: twd({ min: '0', max: '100000' }) } },
			{ op: 'create', kind: 'noun', alias: 'tmp:present', data: { key: 'present', title: '有訂單', definition: '有沒有這張訂單。', type: { type: 'boolean' } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:within', data: { parent: 'tmp:refund', statement: '退款合計不超過已付合計。', expression: {
				formulas: {
					refunded: { type: twd({ min: '0', max: '400000' }), expression: { op: 'sum', list: 'refunds', of: { field: 'amount' }, where: { op: 'eq', args: [{ field: 'orderId' }, { noun: 'orderId' }] } } },
					dangling: { type: { type: 'integer', min: '0', max: '4' }, expression: { op: 'sum', list: 'refunds', of: integer('1'), where: { op: 'not', args: [{ op: 'all', args: [present, { op: 'eq', args: [{ field: 'orderId' }, { noun: 'orderId' }] }] }] } } },
					total: { type: twd({ min: '0', max: '400000' }), expression: { op: 'sum', list: 'refunds', of: { field: 'amount' } } },
					totalPaid: { type: twd({ min: '0', max: '100000' }), expression: { op: 'if', condition: present, then: { noun: 'paid' }, else: money('0') } },
				},
				properties: { totalWithinPaid: {
					assume: { op: 'all', args: [{ op: 'any', args: [{ op: 'not', args: [present] }, { op: 'lte', args: [{ formula: 'refunded' }, { noun: 'paid' }] }] }, { op: 'eq', args: [{ formula: 'dangling' }, integer('0')] }] },
					holds: { op: 'lte', args: [{ formula: 'total' }, { formula: 'totalPaid' }] },
				} },
			} } },
		])
		const saved = (await stored(engine, 'rule', ids['tmp:within']!)).expression as Record<string, Record<string, unknown>>
		const property = Object.keys(saved.properties!)[0]!
		const verdict = async () => {
			clearDerivedIndexCache()
			return sampleDefinition(indexWorld(await indexOf(engine)), property)!.claims.property
		}
		expect(await verdict()).toEqual({ status: 'proved', method: 'linear' })
		setCheckLimits({ ...CHECK_LIMITS_DEFAULT, proofCases: 1024 })
		expect(await verdict()).toMatchObject({ status: 'sampled', proof: 'budget' })
	})
})
