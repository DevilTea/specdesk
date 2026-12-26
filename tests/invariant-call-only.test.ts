import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type DerivedIndex, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { checkMergeIndexes, newKnownContradictions } from '../src/platform/derived-index/merge-check'
import { replayedOn } from '../src/platform/derived-index/new-contradictions'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { buildHandoffContext } from '../src/platform/handoff/context'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { claimGate } from '../src/platform/semantic/claim-plan'
import { claimsSettled, requestClaims } from '../src/platform/semantic/claim-runner'
import { contradictionScope } from '../src/platform/semantic/contradiction-scope'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { checkOperationInvariant, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { replayClaim, replaySubject } from '../src/platform/semantic/replay'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, revisionOf, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據：D521（owner 2026-12-25 選定；補充 D464 (2)、D515），11 §7.4「結論衝突的比對」。
// (1) 錨在操作結果上的 invariant，讀到的值全部只屬於這一次呼叫時，要對每一次呼叫成立：「數量」是 1 到 10，「數量的兩倍不超過 5」有反例，是已知矛盾，擋 merge。
// (2) 讀到存著的資料的照舊假設操作前成立：一部分讀參數、一部分讀存著的也是；列在這個操作任何結果的 `changes` 的參數、Lifecycle 的狀態都是存著的資料。
// (3) 沿公式、Predicate、`definedBy`、決策表輸出讀到都算讀到。
// (4) 條件排除了反例，或型別就保證成立時是證明；沒有輸入選得到這個結果時是 `anchor.invariant_vacuous`。
// (5) 重放、merge 比對新矛盾、只看幾個資源的驗證、交接、覆蓋的結果一致。
// (6) 和逐一列舉輸入的參考答案相同（隨機）。
// (7) 讀回傳的名詞時，反例算不算已知矛盾只看算出 Predicate 的值用到什麼，不看條件讀什麼；同一個主張直接讀參數、讀由它算出的回傳名詞，結果相同（D525）。用到存著的資料時維持檢查沒有完成。
// (8) 目標分支算完了、只是分不出反例走不走得到時，merge 之後變成已知矛盾就是新造成的；真的沒算完時照舊分不出新舊，不擋（D527）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const noun = (key: string, type: unknown, extra: Readonly<Record<string, unknown>> = {}) => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type, ...extra } }) as unknown as SemanticOperation
const integer = (min: number, max: number) => ({ type: 'integer', min: String(min), max: String(max) })
const outcome = (key: string, kind: 'success' | 'failure', extra: Readonly<Record<string, unknown>> = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...extra })
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const cmp = (op: string, left: unknown, right: unknown) => ({ op, args: [left, right] })
const twice = (value: unknown) => ({ op: 'mul', args: [value, int(2)] })
const rule = (alias: string, data: Readonly<Record<string, unknown>>) => ({ op: 'create', kind: 'rule', alias: `tmp:${alias}`, data: { parent: 'tmp:f', statement: `${alias}。`, ...data } }) as unknown as SemanticOperation
const operation = (outcomes: readonly unknown[] = [outcome('ordered', 'success', { changes: ['stock'] }), outcome('refused', 'failure')], params: readonly string[] = ['quantity']): SemanticOperation => ({ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'order', title: '下單', ...(params.length === 0 ? {} : { params }), outcomes } }) as unknown as SemanticOperation
/** `quantity` 是這次呼叫的參數；`stock` 是存著的庫存。 */
const BASE: readonly SemanticOperation[] = [
	noun('quantity', integer(1, 10)),
	noun('stock', integer(0, 10)),
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '訂單', summary: '下單。' } },
]
const invariant = (predicate: unknown, expression: Readonly<Record<string, unknown>> = {}, at = 'ordered') => rule('inv', { anchors: [{ operationId: 'order', kind: 'invariant', outcome: at, predicate: 'holds' }], expression: { ...expression, predicates: { holds: { predicate }, ...expression.predicates as object } } })
const condition = (predicate?: unknown, kind = 'condition') => rule('cond', { anchors: [{ operationId: 'order', kind, outcome: 'refused', ...(predicate ? { predicate: 'allowed' } : {}) }], ...(predicate ? { expression: { predicates: { allowed: { predicate } } } } : {}) })
const LAMP = { op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never) } as unknown as SemanticOperation
/** 軟刪除 {@link LAMP}。 */
const deleteLamp = async (engine: Awaited<ReturnType<typeof expressionWorkspace>>['engine'], ids: Readonly<Record<string, string>>) => {
	const id = ids['tmp:lamp']!
	await write(engine, [{ op: 'delete', id }], { [id]: await revisionOf(engine, 'lifecycle', id) })
}
const isOn = { state: { lifecycleId: 'tmp:lamp' }, in: ['on'] }
/** 「數量的兩倍不超過 5」。 */
const small = (value: unknown = { noun: 'quantity' }) => cmp('lte', twice(value), int(5))

const CODES = ['anchor.effect_breaks_invariant', 'anchor.invariant_proof_incomplete', 'anchor.invariant_vacuous']
const conclusions = (list: readonly ValidationDiagnostic[]) => withoutLifecycleChecks(list).filter(item => CODES.includes(item.code))
const BROKEN = [['knownContradiction', 'anchor.effect_breaks_invariant', '/anchors/0']]

async function verdictOf(index: DerivedIndex, ruleId: string) {
	const world = indexWorld(index)
	return (await checkOperationInvariant(world, invariantSubject(world, ruleId, 0)!, indexLifecycleResolver(index))).verdict
}
async function check(operations: readonly SemanticOperation[]) {
	const { engine, root } = await expressionWorkspace(cleanup)
	const ids = (await write(engine, [...BASE, ...operations])).aliases
	const all = await validate(engine)
	// 只有要問的 invariant 有結論，規格本身沒有寫錯。
	expect(all.filter(item => item.level === 'error')).toEqual([])
	const found = conclusions(all)
	return { engine, root, ids, found, summary: found.map(item => [item.kind, item.code, item.path]), verdict: await verdictOf(await indexOf(engine), ids['tmp:inv']!) }
}

describe('an invariant that reads only values of this one call (D521)', { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
	it('finds the call that breaks it instead of assuming it', async () => {
		const { found, summary, ids } = await check([operation(), invariant(small())])
		expect(summary).toEqual(BROKEN)
		expect(Number(found[0]!.sampling!.inputs![ids['tmp:quantity']!])).toBeGreaterThan(2)
		expect(found[0]!.message).not.toContain('before the operation')
	})

	it('still proves one the type or a condition guarantees', async () => {
		expect((await check([operation(), invariant(cmp('lte', twice({ noun: 'quantity' }), int(20)))])).verdict).toEqual({ status: 'proved' })
		expect((await check([operation(), condition(cmp('lte', { noun: 'quantity' }, int(2))), invariant(small())])).verdict).toEqual({ status: 'proved' })
		// 條件少擋一個就有反例。
		const loose = await check([operation(), condition(cmp('lte', { noun: 'quantity' }, int(3))), invariant(small())])
		expect(loose.summary).toEqual(BROKEN)
		expect(loose.found[0]!.sampling!.inputs).toMatchObject({ [loose.ids['tmp:quantity']!]: '3' })
	})

	it('is vacuous when no input selects the outcome', async () => {
		const { summary, found } = await check([operation(), condition(cmp('gt', { noun: 'quantity' }, int(10))), invariant(small())])
		expect(summary).toEqual([['unfinished', 'anchor.invariant_vacuous', '/anchors/0']])
		expect(found[0]!.message).not.toContain('before the operation')
	})

	it('still assumes one that also reads stored data', async () => {
		// 沒有 `effect` 改庫存、也沒有列在 `changes`：操作前成立，操作後就成立。
		const unchanged = operation([outcome('ordered', 'success'), outcome('refused', 'failure')])
		expect((await check([unchanged, invariant(cmp('lte', { noun: 'stock' }, int(5)))])).verdict).toEqual({ status: 'proved' })
		expect((await check([unchanged, invariant(cmp('lte', { noun: 'quantity' }, { noun: 'stock' }))])).verdict).toEqual({ status: 'proved' })
		expect((await check([unchanged, invariant({ op: 'all', args: [small(), cmp('lte', { noun: 'stock' }, int(5))] })])).verdict).toEqual({ status: 'proved' })
	})

	describe('counts what definitions and tables read', () => {
		const table = (of: string) => rule('table', { decisionTable: { key: 'sizes', inputs: [of], outputs: [{ key: 'units', type: integer(0, 9) }], hitPolicy: 'unique', rules: [
			{ key: 'low', when: { [of]: { lt: '3' } }, then: { units: '2' } }, { key: 'high', when: { [of]: { gte: '3' } }, then: { units: '9' } },
		] } })
		const formula = (of: string) => ({ formulas: { units: { type: integer(0, 10), expression: { noun: of } } } })
		const unchanged = operation([outcome('ordered', 'success'), outcome('refused', 'failure')])
		const ways: Readonly<Record<string, (of: string) => readonly SemanticOperation[]>> = {
			formula: of => [invariant(small({ formula: 'units' }), formula(of))],
			predicate: of => [invariant({ predicate: 'inner' }, { predicates: { inner: { predicate: small({ noun: of }) } } })],
			definedBy: of => [rule('units', { expression: formula(of) }), noun('derived', integer(0, 10), { definedBy: { formula: 'units' } }), invariant(small({ noun: 'derived' }))],
			output: of => [table(of), invariant(small({ output: 'sizes.units' }))],
			definedByOutput: of => [table(of), noun('derived', integer(0, 9), { definedBy: { output: 'sizes.units' } }), invariant(small({ noun: 'derived' }))],
		}
		it.each(Object.keys(ways))('%s', async (way) => {
			expect((await check([unchanged, ...ways[way]!('quantity')])).summary).toEqual(BROKEN)
			expect((await check([unchanged, ...ways[way]!('stock')])).verdict).toEqual({ status: 'proved' })
		})
	})

	it('still assumes one that reads a Lifecycle state, also through a table', async () => {
		expect((await check([LAMP, operation(), invariant({ op: 'any', args: [isOn, small()] })])).verdict).toEqual({ status: 'proved' })
		const table = rule('table', { decisionTable: { key: 'sizes', inputs: [{ lifecycleId: 'tmp:lamp' }], outputs: [{ key: 'units', type: integer(0, 9) }], hitPolicy: 'unique', rules: [{ key: 'off', when: { lamp: 'off' }, then: { units: '2' } }, { key: 'on', when: { lamp: 'on' }, then: { units: '9' } }] } })
		expect((await check([LAMP, operation(), table, invariant(small({ output: 'sizes.units' }))])).verdict).toEqual({ status: 'proved' })
	})

	it('takes a param that an outcome of the operation changes as stored data', async () => {
		// 只有別的結果改它，也是存著的資料。
		const elsewhere = operation([outcome('ordered', 'success', { changes: ['stock'] }), outcome('refused', 'failure', { changes: ['quantity'] })])
		expect((await check([elsewhere, invariant(small())])).verdict).toEqual({ status: 'proved' })
		// 這個結果的 `effect` 改它：從滿足的值開始，照舊證明，照舊找得到反例。
		const here = operation([outcome('ordered', 'success', { changes: ['quantity'] }), outcome('refused', 'failure')])
		const effect = (value: unknown) => rule('fx', { anchors: [{ operationId: 'order', kind: 'effect', outcome: 'ordered' }], expression: { effects: [{ outcome: 'ordered', set: { quantity: value } }] } })
		expect((await check([here, effect({ noun: 'quantity' }), invariant(small())])).verdict).toEqual({ status: 'proved' })
		const broken = await check([here, effect({ op: 'if', condition: cmp('lt', { noun: 'quantity' }, int(3)), then: int(3), else: int(1) }), invariant(small())])
		expect(broken.summary).toEqual(BROKEN)
		expect(broken.found[0]!.message).toContain('before the operation')
	})

	it('assumes nothing when it reads nothing', async () => {
		expect((await check([operation(), invariant(cmp('eq', int(1), int(2)))])).summary).toEqual(BROKEN)
		expect((await check([operation(), invariant(cmp('eq', int(1), int(1)))])).verdict).toEqual({ status: 'proved' })
	})

	// 和其他 invariant 的反例一樣（D464 (2)、D495 (1)）：選得到這個結果就算；只有文字的條件任何值都可能。
	const enough = cmp('gte', { noun: 'stock' }, { noun: 'quantity' })
	it.each<[string, readonly SemanticOperation[]]>([
		['stored data', [condition(enough)]],
		['only text', [condition()]],
		['stored data, as a permission', [condition(enough, 'permission')]],
		['a Lifecycle state', [LAMP, condition(isOn)]],
	])('reports a known contradiction whatever the condition of the outcome reads: %s', async (_, extra) => {
		expect((await check([operation(), ...extra, invariant(small())])).summary).toEqual(BROKEN)
	})

	it('looks at the param itself when it refers to a stored list, and at the list when it reads along the ref', async () => {
		const operations = (predicate: unknown): readonly SemanticOperation[] => [
			noun('shops', { type: 'list', maxItems: 3, identity: 'code', fields: [{ key: 'code', type: integer(0, 9) }, { key: 'size', type: integer(0, 9) }] }),
			noun('chosen', { type: 'set', of: { type: 'ref', list: 'shops' }, maxItems: 2 }),
			noun('other', { type: 'set', of: { type: 'ref', list: 'shops' }, maxItems: 2 }),
			noun('lines', { type: 'list', maxItems: 2, fields: [{ key: 'shop', type: { type: 'ref', list: 'shops' } }] }),
			operation(undefined, ['chosen', 'other', 'lines']),
			invariant(predicate),
		]
		expect((await check(operations(cmp('subset', { noun: 'chosen' }, { noun: 'other' })))).summary).toEqual(BROKEN)
		expect((await check(operations({ op: 'forall', list: 'lines', holds: cmp('gte', { field: 'shop', follow: ['size'] }, int(5)) }))).summary).toEqual([])
	})
})

describe('the same claim read from a param or from what the operation returns (D525)', { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
	const returning = operation([outcome('ordered', 'success', { changes: ['stock'], returns: ['doubled'] }), outcome('refused', 'failure')])
	const doubled = (definedBy?: unknown) => noun('doubled', integer(0, 20), definedBy ? { definedBy } : {})
	const atMostFive = cmp('lte', { noun: 'doubled' }, int(5))
	/** 同一個主張的三種寫法：直接讀參數、讀 `effect` 算出的回傳名詞、讀 `definedBy` 算出的回傳名詞。`of` 是算出它的名詞。 */
	const ways: Readonly<Record<string, (of: string) => readonly SemanticOperation[]>> = {
		direct: of => [operation(), invariant(small({ noun: of }))],
		effect: of => [doubled(), returning, rule('fx', { anchors: [{ operationId: 'order', kind: 'effect', outcome: 'ordered' }], expression: { effects: [{ outcome: 'ordered', set: { doubled: twice({ noun: of }) } }] } }), invariant(atMostFive)],
		definedBy: of => [rule('twice', { expression: { formulas: { twiceOf: { type: integer(0, 20), expression: twice({ noun: of }) } } } }), doubled({ formula: 'twiceOf' }), returning, invariant(atMostFive)],
	}
	const conditions: Readonly<Record<string, readonly SemanticOperation[]>> = {
		'none': [],
		'stored data': [condition(cmp('gte', { noun: 'stock' }, { noun: 'quantity' }))],
		'a Lifecycle state': [LAMP, condition(isOn)],
		'only text': [condition()],
	}
	describe.each(Object.keys(conditions))('with a condition that reads: %s', (reads) => {
		it.each(Object.keys(ways))('%s', async (way) => {
			expect((await check([...conditions[reads]!, ...ways[way]!('quantity')])).summary).toEqual(BROKEN)
		})
	})

	it.each(Object.keys(ways))('proves it where a condition refuses every call that breaks it: %s', async (way) => {
		expect((await check([condition(cmp('lte', { noun: 'quantity' }, int(2))), ...ways[way]!('quantity')])).verdict).toEqual({ status: 'proved' })
	})

	it('is not finished when an event that replaces the outcome belongs to a deleted Lifecycle', async () => {
		const replaced = operation([outcome('ordered', 'success', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'refused' }] }), outcome('refused', 'failure')])
		const { engine, ids, summary } = await check([LAMP, replaced, invariant(small())])
		expect(summary).toEqual(BROKEN)
		await deleteLamp(engine, ids)
		clearDerivedIndexCache()
		// 事件可不可用不知道，選不選得到這個結果也不知道：是真的沒算完，不是 D527 的那一種。
		const [found, ...rest] = conclusions(await validate(engine))
		expect(rest).toEqual([])
		expect(found).toMatchObject({ kind: 'checkIncomplete', code: 'anchor.invariant_proof_incomplete', path: '/anchors/0' })
		expect(found!.sampling).not.toHaveProperty('settled')
	})

	const few = cmp('lte', { noun: 'derived' }, int(25))
	// 加上「操作前成立」再查一次時：抽樣通過算查完了；那一次自己沒算完時，那裡可能還有真的反例，不能說算完了（D527）。符合前提的樣本太少（0 到 5 六種）照樣寫沒有完成（D526），但是算查完了（D529）。
	it.each<readonly [string, string, unknown, boolean]>([
		['was only sampled', 'other', cmp('lte', { noun: 'derived' }, int(5000)), true],
		['did not finish', 'rare', cmp('eq', { noun: 'derived' }, int(15_241_383_936)), false],
		['reached only a few inputs', 'rare', few, true],
	])('says that it finished only when the check with the assumption did: it %s', async (_, by, predicate, settled) => {
		const million = integer(0, 1_000_000)
		const product = integer(0, 2_000_000_000_000)
		const { found, summary } = await check([
			noun('rare', million), noun('other', million),
			rule('product', { expression: { formulas: { product: { type: product, expression: { op: 'mul', args: [{ noun: 'rare' }, { noun: by }] } } } } }),
			noun('derived', product, { definedBy: { formula: 'product' } }),
			operation([outcome('ordered', 'success', { changes: ['rare'], returns: ['derived'] }), outcome('refused', 'failure')], []),
			rule('fx', { anchors: [{ operationId: 'order', kind: 'effect', outcome: 'ordered' }], expression: { effects: [{ outcome: 'ordered', set: { rare: { noun: 'rare' } } }] } }),
			invariant(predicate),
		])
		expect(summary).toEqual([['checkIncomplete', 'anchor.invariant_proof_incomplete', '/anchors/0']])
		expect(found[0]!.sampling?.settled === true).toBe(settled)
		expect(found[0]!.message.includes('that does assume it did not finish')).toBe(!settled || predicate === few)
		if (predicate === few) expect(found[0]!.message).toMatch(/only [1-9] different valid inputs that reach/)
	})

	it('stays unfinished when only dropping the assumption finds a value computed from stored data', async () => {
		const unchanged = operation([outcome('ordered', 'success', { returns: ['doubled'] }), outcome('refused', 'failure')])
		const fromStock = (way: string) => check(ways[way]!('stock').map(item => (item as { alias?: string }).alias === 'tmp:op' ? unchanged : item))
		const { summary, found } = await fromStock('definedBy')
		expect(summary).toEqual([['checkIncomplete', 'anchor.invariant_proof_incomplete', '/anchors/0']])
		expect(found[0]!.message).toContain('computed from stored data')
		expect(found[0]!.sampling).toMatchObject({ settled: true })
		// `effect` 算的名詞操作前沒有值，假設限制不到庫存：加上假設也有反例，照舊是已知矛盾（D515）。
		expect((await fromStock('effect')).summary).toEqual(BROKEN)
	})
})

describe('a target branch that could not tell whether the counterexample can occur (D527)', { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
	const returning = (refused: Readonly<Record<string, unknown>> = {}, ordered: Readonly<Record<string, unknown>> = {}) => operation([outcome('ordered', 'success', { returns: ['doubled'], ...ordered }), outcome('refused', 'failure', refused)])
	/** `doubled` 由 `of` × 2 用 `definedBy` 算出，交給呼叫端；主張它不超過 5。 */
	const computed = (of: string): readonly SemanticOperation[] => [
		rule('twice', { expression: { formulas: { twiceOf: { type: integer(0, 20), expression: twice({ noun: of }) } } } }),
		noun('doubled', integer(0, 20), { definedBy: { formula: 'twiceOf' } }),
		invariant(cmp('lte', { noun: 'doubled' }, int(5))),
	]
	/** 目標分支是 `operations`，變更集改一個檔；等主張都算完再比。 */
	async function merged(operations: readonly SemanticOperation[], file: (ids: Readonly<Record<string, string>>) => string, change: (data: JsonObject, ids: Readonly<Record<string, string>>) => JsonObject, prepare?: (engine: Awaited<ReturnType<typeof check>>['engine'], ids: Readonly<Record<string, string>>) => Promise<void>) {
		const { engine, root, ids } = await check(operations)
		await prepare?.(engine, ids)
		clearDerivedIndexCache()
		const base = await indexOf(engine)
		const path = join(root, 'semantic', file(ids))
		await writeFile(path, JSON.stringify(change(JSON.parse(await readFile(path, 'utf8')) as JsonObject, ids)))
		clearDerivedIndexCache()
		const result = await indexOf(engine)
		const own = async (index: DerivedIndex) => conclusions(await validateDerivedIndex(index)).map(item => [item.kind, item.sampling?.settled === true])
		const before = await own(base)
		const after = await own(result)
		const broken = conclusions(await validateDerivedIndex(result)).filter(item => item.kind === 'knownContradiction')
		const replayed = await replayedOn(base, result, broken, claimGate('wait'))
		for (let round = 0; round < 6; round += 1) {
			const checked = await checkMergeIndexes({ result, base })
			if (checked.open.length === 0) return { before, after, replayed, contradictions: checked.contradictions.map(item => [item.code, item.path]) }
			await claimsSettled(await requestClaims(`merge-${round}`, checked.open), new Promise(() => {}))
		}
		throw new Error('the merge check never settled')
	}
	const NEW = [['anchor.effect_breaks_invariant', '/anchors/0']]

	it('blocks the merge that makes the param belong to the call', async () => {
		const { before, after, replayed, contradictions } = await merged([returning({ changes: ['quantity'] }), ...computed('quantity')], ids => `operations/${ids['tmp:op']}.json`, (data) => {
			(data.outcomes as JsonObject[])[1]!.changes = []
			return data
		})
		expect({ before, after, replayed }).toEqual({ before: [['checkIncomplete', true]], after: [['knownContradiction', false]], replayed: ['new'] })
		expect(contradictions).toEqual(NEW)
	})

	it('blocks the merge that computes the value from the param instead of from stored data', async () => {
		// 反例只有數量，目標分支上算出它的是庫存：重放不出來，要看目標分支自己的檢查。
		const { before, after, replayed, contradictions } = await merged([returning(), ...computed('stock')], ids => `rules/${ids['tmp:twice']}.json`, (data, ids) => JSON.parse(JSON.stringify(data).replaceAll(ids['tmp:stock']!, ids['tmp:quantity']!)) as JsonObject)
		expect({ before, after, replayed }).toEqual({ before: [['checkIncomplete', true]], after: [['knownContradiction', false]], replayed: ['unknown'] })
		expect(contradictions).toEqual(NEW)
	})

	it('does not block where the target branch really did not finish checking', async () => {
		// 目標分支上換結果用的 Lifecycle 刪掉了，不知道選不選得到這個結果；變更集把事件拿掉。
		const { before, after, replayed, contradictions } = await merged([LAMP, returning({}, { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'refused' }] }), ...computed('quantity')], ids => `operations/${ids['tmp:op']}.json`, (data) => {
			delete (data.outcomes as JsonObject[])[0]!.events
			return data
		}, deleteLamp)
		expect({ before, after, replayed }).toEqual({ before: [['checkIncomplete', false]], after: [['knownContradiction', false]], replayed: ['unknown'] })
		expect(contradictions).toEqual([])
	})
})

describe('the same answer everywhere (D521)', { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
	it('replays the counterexample: broken on the same content, fine where a condition refuses the call', async () => {
		const { engine, root, ids, found } = await check([operation(), condition(cmp('lte', { noun: 'quantity' }, int(9))), invariant(small())])
		const index = await indexOf(engine)
		const replayed = async (other: DerivedIndex) => {
			const subject = replaySubject(found[0]!, indexWorld(index), indexWorld(other))
			return subject && replayClaim(indexWorld(other), subject, () => indexLifecycleResolver(other))
		}
		expect(await replayed(index)).toBe('broken')
		const file = join(root, 'semantic', 'rules', `${ids['tmp:cond']}.json`)
		await writeFile(file, (await readFile(file, 'utf8')).replace('"9"', '"2"'))
		clearDerivedIndexCache()
		expect(await replayed(await indexOf(engine))).toBe('holds')
	})

	it('is a new contradiction when a merge makes the value belong to the call, and not when it was there', async () => {
		const { engine, root, ids } = await check([operation([outcome('ordered', 'success', { changes: ['stock'] }), outcome('refused', 'failure', { changes: ['quantity'] })]), invariant(small())])
		const known = async (index: DerivedIndex) => (await validateDerivedIndex(index)).filter(item => item.kind === 'knownContradiction' && CODES.includes(item.code))
		const base = await indexOf(engine)
		expect(await known(base)).toEqual([])
		// 從 `changes` 拿掉：值只屬於這一次呼叫。
		const file = join(root, 'semantic', 'operations', `${ids['tmp:op']}.json`)
		const data = JSON.parse(await readFile(file, 'utf8')) as { outcomes: JsonObject[] }
		data.outcomes[1]!.changes = []
		await writeFile(file, JSON.stringify(data))
		clearDerivedIndexCache()
		const result = await indexOf(engine)
		const after = await known(result)
		expect(newKnownContradictions(after, await known(base), { result, base }).map(item => [item.code, item.path])).toEqual([['anchor.effect_breaks_invariant', '/anchors/0']])
		expect(newKnownContradictions(after, after, { result, base: result })).toEqual([])
		// 牽涉的節點有決定它是不是參數的操作，和讀到的名詞。
		const nodes = contradictionScope(result).of(ids['tmp:inv']!, '/anchors/0')!.map(unit => unit.node)
		for (const alias of ['tmp:inv', 'tmp:op', 'tmp:quantity']) expect(nodes).toContain(ids[alias])
	})

	it('finds it when only the Rule is validated, and blocks the handoff', async () => {
		const { engine, ids, found } = await check([operation(), invariant(small())])
		const file = `semantic/rules/${ids['tmp:inv']}.json`
		clearFocusedCache()
		expect(conclusions(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file])))).toEqual(found)
		const context = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:f']!, gitCommit: 'commit-1', threads: async () => [] })
		expect(context.readiness.blocking.filter(item => item.finding.code === 'anchor.effect_breaks_invariant').map(item => [item.kind, item.finding.node, item.finding.path])).toEqual([['knownContradiction', ids['tmp:inv'], '/anchors/0']])
	})

	it('says in the evidence that nothing is assumed, and gives none when a call breaks it', async () => {
		const row: SemanticOperation = { op: 'create', kind: 'scenario', data: { title: '下單', when: ['呼叫 {{ref:order}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:inv'], examples: { inputs: ['quantity'], expects: [{ outcome: true }], rows: [{ title: '兩個', source: 'requirement', values: { quantity: '2' }, expect: { outcome: 'ordered' } }] } } } as unknown as SemanticOperation
		const evidenceOf = async (operations: readonly SemanticOperation[]) => {
			const { engine, ids } = await check([...operations, row])
			return (await computeCoverage(await indexOf(engine))).rows.find(item => item.nodeId === ids['tmp:inv'])!.evidence.filter(item => item.kind === 'invariant_anchor')
		}
		const [evidence] = await evidenceOf([operation(), condition(cmp('lte', { noun: 'quantity' }, int(2))), invariant(small())])
		expect(evidence).toMatchObject({ level: 'proved' })
		expect(evidence!.claim).not.toContain('before the operation')
		expect(evidence!.assumptions.join(' ')).toContain('nothing but values that belong to this one call')
		expect(evidence!.assumptions.join(' ')).not.toContain('the Predicate holds before the operation')
		expect(await evidenceOf([operation(), invariant(small())])).toEqual([])
	})

	it('does not call it proved when an input leaves out the value the Predicate needs, and says in the evidence of a proof that it always has a value (D539)', async () => {
		const evidenceOf = async (predicate: unknown) => {
		const { engine, ids } = await check([
			noun('extra', { ...integer(1, 5), optional: true }), operation(undefined, ['quantity', 'extra']), invariant(predicate),
			{ op: 'create', kind: 'scenario', data: { title: '下單', when: ['呼叫 {{ref:order}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:inv'], examples: { inputs: ['extra'], expects: [{ outcome: true }], rows: [{ title: '一', source: 'requirement', values: { extra: '1' }, expect: { outcome: 'ordered' } }] } } } as unknown as SemanticOperation,
		])
			return (await computeCoverage(await indexOf(engine))).rows.find(item => item.nodeId === ids['tmp:inv'])!.evidence.filter(item => item.kind === 'invariant_anchor')
		}
		const small = cmp('lte', { noun: 'extra' }, int(5))
		const [unproved] = await evidenceOf(small)
		expect(unproved).toMatchObject({ level: 'examples', claim: expect.stringContaining('Nothing was sampled or proved.') })
		const guarded = { op: 'any', args: [{ op: 'not', args: [{ op: 'isPresent', args: [{ noun: 'extra' }] }] }, small] }
		expect(await evidenceOf(guarded)).toMatchObject([{ level: 'proved', claim: expect.stringContaining('and it has a value for each of them') }])
	})
})

describe('against every input, listed one by one (D521, D464 (2))', () => {
	type Values = Readonly<Record<string, number>>
	/** 一個比較，或兩個比較的 `all`、`any`；值是名詞或常數。 */
	type Side = string | number
	type Test = Readonly<{ op: 'lte' | 'gte' | 'eq'; left: Side; right: Side }> | Readonly<{ op: 'all' | 'any'; args: readonly Test[] }>
	const RANGES: Readonly<Record<string, readonly [number, number]>> = { asked: [1, 4], extra: [0, 3], stored: [0, 4], kept: [0, 3] }
	const NAMES = Object.keys(RANGES)
	/** 回傳的名詞，操作前沒有值。 */
	const GIVEN = 'given'

	const random = (seed: number) => () => {
		seed = (seed * 1103515245 + 12345) % 2147483648
		return seed / 2147483648
	}
	const inputs: readonly Values[] = NAMES.reduce<readonly Values[]>((all, name) => all.flatMap(values => Array.from({ length: RANGES[name]![1] - RANGES[name]![0] + 1 }, (_, at) => ({ ...values, [name]: RANGES[name]![0] + at }))), [{}])
	const valueOf = (side: Side, values: Values) => typeof side === 'number' ? side : values[side]!
	const holds = (test: Test, values: Values): boolean => {
		if (test.op === 'all') return test.args.every(item => holds(item, values))
		if (test.op === 'any') return test.args.some(item => holds(item, values))
		if (!('left' in test)) throw new Error('unreachable')
		const [left, right] = [valueOf(test.left, values), valueOf(test.right, values)]
		return test.op === 'lte' ? left <= right : test.op === 'gte' ? left >= right : left === right
	}
	const readsOf = (test: Test): readonly string[] => 'args' in test ? test.args.flatMap(readsOf) : [test.left, test.right].filter((side): side is string => typeof side === 'string')
	const written = (test: Test, key: string): unknown => 'args' in test
		? { op: test.op, args: test.args.map(item => written(item, key)) }
		: cmp(test.op, ...[test.left, test.right].map(side => typeof side === 'number' ? int(side) : { noun: `${side}${key}` }) as [unknown, unknown])

	const seen = new Map<string, number>()
	const ROUNDS = 8
	for (let round = 0; round < ROUNDS; round += 1) {
		it(`gives the reference answer for random operations, conditions, effects and invariants (${round})`, async () => {
			const next = random(5210 + round)
			const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!
			const compare = (from: readonly string[]): Test => ({ op: pick(['lte', 'gte', 'eq'] as const), left: pick(from), right: next() < 0.6 ? Math.floor(next() * 5) : pick(from) })
			const test = (from: readonly string[]): Test => next() < 0.6 ? compare(from) : { op: pick(['all', 'any'] as const), args: [compare(from), compare(from)] }
			const cases = Array.from({ length: 9 }, (_, at) => {
				// `stored`、`kept` 是存著的；`asked` 有時列在失敗結果的 `changes`，變成存著的資料。
				const askedStored = next() < 0.25
				const only = pick([['asked', 'extra'], ['asked'], NAMES, ['stored', 'kept'], [GIVEN], [GIVEN, 'extra'], [GIVEN, 'stored']])
				return { given: pick<Side>(['asked', 'extra', 'asked', 'stored', 2]), key: `X${at}`, askedStored, condition: test(NAMES), invariant: test(only), set: next() < 0.5 ? pick<Side>(['asked', 'stored', 2, 4]) : undefined }
			})
			const operations: SemanticOperation[] = [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '隨機', summary: '隨機。' } }]
			for (const { key, given, askedStored, condition: allowed, invariant: predicate, set } of cases) {
				const on = (kind: string, at: string, rest: object = {}) => [{ operationId: `run${key}`, kind, outcome: at, ...rest }]
				operations.push(
					...NAMES.map(name => noun(`${name}${key}`, integer(...RANGES[name] as [number, number]))),
					noun(`${GIVEN}${key}`, integer(0, 4)),
					{ op: 'create', kind: 'operation', data: { key: `run${key}`, title: key, params: [`asked${key}`, `extra${key}`], outcomes: [
						outcome('done', 'success', { returns: [`${GIVEN}${key}`], ...(set === undefined ? {} : { changes: [`stored${key}`] }) }),
						outcome('refused', 'failure', askedStored ? { changes: [`asked${key}`] } : {}),
					] } } as unknown as SemanticOperation,
					rule(`cond${key}`, { anchors: on('condition', 'refused', { predicate: `allowed${key}` }), expression: { predicates: { [`allowed${key}`]: { predicate: written(allowed, key) } } } }),
					rule(`inv${key}`, { anchors: on('invariant', 'done', { predicate: `after${key}` }), expression: { predicates: { [`after${key}`]: { predicate: written(predicate, key) } } } }),
					rule(`gives${key}`, { anchors: on('effect', 'done'), expression: { effects: [{ outcome: 'done', set: { [`${GIVEN}${key}`]: typeof given === 'number' ? int(given) : { noun: `${given}${key}` } } }] } }),
					...(set === undefined ? [] : [rule(`fx${key}`, { anchors: on('effect', 'done'), expression: { effects: [{ outcome: 'done', set: { [`stored${key}`]: typeof set === 'number' ? int(set) : { noun: `${set}${key}` } } }] } })]),
				)
			}
			const { engine } = await expressionWorkspace(cleanup)
			const ids = (await write(engine, operations)).aliases
			const index = await indexOf(engine)
			for (const item of cases) {
				const ofCall = (name: Side) => typeof name === 'number' || name === 'extra' || (name === 'asked' && !item.askedStored)
				const reads = readsOf(item.invariant)
				const readsGiven = reads.includes(GIVEN)
				const callOnly = reads.every(name => ofCall(name === GIVEN ? item.given : name)) && (item.set === undefined || !reads.includes('stored'))
				const after = (values: Values): Values => ({ ...values, ...(item.set === undefined ? {} : { stored: valueOf(item.set, values) }), [GIVEN]: valueOf(item.given, values) })
				/** 選到這個結果的輸入上的答案；`assumed` 時只算操作前成立的，操作前沒有值的回傳名詞任取一個值。 */
				const answer = (assumed: boolean) => {
					const considered = inputs.filter(values => holds(item.condition, values) && (!assumed || (readsGiven ? [0, 1, 2, 3, 4] : [0]).some(value => holds(item.invariant, { ...values, [GIVEN]: value }))))
					return considered.length === 0 ? 'vacuous' : considered.some(values => !holds(item.invariant, after(values))) ? 'counterexample' : 'proved'
				}
				const free = answer(false)
				// 讀到回傳的名詞、值又用到存著的資料時，要連操作前成立的輸入上也有反例才算（D515、D525）。
				const expected = !readsGiven ? answer(!callOnly) : free !== 'counterexample' || callOnly || answer(true) === 'counterexample' ? free : 'incomplete'
				expect([round, item, (await verdictOf(index, ids[`tmp:inv${item.key}`]!)).status]).toEqual([round, item, expected])
				const kind = `${readsGiven ? 'returned, ' : ''}${callOnly ? 'call' : 'stored'} ${expected}`
				seen.set(kind, (seen.get(kind) ?? 0) + 1)
			}
		}, HEAVY_TEST_TIMEOUT_MS)
	}

	it('has drawn every kind of case', () => {
		for (const kind of ['call proved', 'call counterexample', 'call vacuous', 'stored proved', 'stored counterexample', 'stored vacuous', 'returned, call proved', 'returned, call counterexample', 'returned, stored proved', 'returned, stored counterexample', 'returned, stored incomplete']) expect([kind, (seen.get(kind) ?? 0) > 0]).toEqual([kind, true])
	})
})
