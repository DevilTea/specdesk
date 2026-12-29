import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimsIn } from '../src/platform/semantic/claim-plan'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { operationCompositionFindings } from '../src/platform/semantic/operation-composition'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據（D531；11 §7.4；分級 D472）：
// - 證明沒有任何合法輸入選得到一個結果時是 `operation.outcome_never_selected`：未完成，不擋 merge 和交接，位置是 `/outcomes/<i>`。訊息只寫合起來不可能的條件，和怎麼改。
// - 同一個操作裡原因相同的結果合成一筆，位置是第一個結果，訊息列出全部；原因不同的分開。單獨就不可能的條件全部列出來。決策表宣告不可能的組合也算原因。
// - 不看結果有沒有 `effect` 或 invariant。合成已經報了 `operation.outcome_not_given`、`operation.outcome_shadowed` 的不重複。
// - `source: "environment"` 的不報；求不出值的輸入可能選到它時不報。
// - 同一個結果的 invariant 照樣報 `anchor.invariant_vacuous`（在 Rule 上）。
// - 證不出來也找不到輸入，或超過主張數量的上限時是 `operation.selection_check_incomplete`，不當成沒有問題。條件本身有錯時只報那個錯。

const cleanup: string[] = []
afterEach(async () => {
	setCheckLimits(undefined)
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

type Data = Readonly<Record<string, unknown>>
const int = (value: string) => ({ literal: { type: 'integer', value } })
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const STOCK = { noun: 'stock' }
const least = (value: string, of: unknown = STOCK) => op('gte', of, int(value))
const most = (value: string, of: unknown = STOCK) => op('lte', of, int(value))
const noun = (key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type } })
const rule = (alias: string, data: Data): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } })
const success = (key: string, extra: Data = {}) => ({ key, code: key.toUpperCase(), title: key, kind: 'success', ...extra })
const failure = (key: string, extra: Data = {}) => success(key, { kind: 'failure', ...extra })
const order = (outcomes: readonly unknown[]): SemanticOperation => ({ op: 'create', kind: 'operation', alias: 'tmp:order', data: { key: 'placeOrder', title: '下單', outcomes } })
/** 一個條件：不成立時給 `outcome`。 */
const condition = (key: string, predicate: unknown, outcome = 'refused', kind = 'condition') => rule(`tmp:${key}`, { anchors: [{ operationId: 'placeOrder', kind, outcome, predicate: key }], expression: { predicates: { [key]: { predicate } } } })
const effect = (set: Data, target = 'placed') => rule('tmp:fx', { anchors: [{ operationId: 'placeOrder', kind: 'effect', outcome: target }], expression: { effects: [{ outcome: target, set }] } })
const invariant = (predicate: unknown, target = 'placed') => rule('tmp:inv', { anchors: [{ operationId: 'placeOrder', kind: 'invariant', outcome: target, predicate: 'sellable' }], expression: { predicates: { sellable: { predicate } } } })
/** 決策表錨成條件：庫存照列給結果。 */
const table = (rules: readonly unknown[], extra: Data = {}) => rule('tmp:table', { anchors: [{ operationId: 'placeOrder', kind: 'condition' }], decisionTable: { key: 'entry', inputs: ['stock'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules, ...extra } })
const lamp = (on: Data): SemanticOperation => ({ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on } } } } as never) })
const LAMP = lamp({ turnOff: 'off' })
const inState = (...states: string[]) => ({ state: { lifecycleId: 'tmp:lamp' }, in: states })
const triggers = (event: string, whenUnavailable?: string) => ({ events: [{ lifecycleId: 'tmp:lamp', event, ...(whenUnavailable === undefined ? {} : { whenUnavailable }) }] })
const BASE: readonly SemanticOperation[] = [noun('stock', { type: 'integer', min: '0', max: '9' }), noun('price', { type: 'integer', min: '0', max: '9' }), { op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '下單', summary: '下單。' } }]

async function workspace(extra: readonly SemanticOperation[]) {
	const { engine, root } = await expressionWorkspace(cleanup)
	const { aliases: ids } = await write(engine, [...BASE, ...extra])
	return { engine, root, ids }
}
const NEVER = 'operation.outcome_never_selected'
const codes = (list: readonly ValidationDiagnostic[]) => withoutLifecycleChecks(list).filter(item => /^(?:anchor|effect|operation|decision_table|expression)\./.test(item.code) && item.kind !== 'information').map(item => [item.code, item.path])
const never = (list: readonly ValidationDiagnostic[]) => list.filter(item => item.code === NEVER)

describe('an outcome no valid input selects (D531)', () => {
	it('reports the case that found this: the conditions exclude each other, so nothing checked the effect', async () => {
		const { engine, ids } = await workspace([order([success('placed', { changes: ['stock'] }), failure('refused')]), condition('between', op('all', least('5'), most('3'))), effect({ stock: int('20') })])
		const items = await validate(engine)
		const target = indexWorld(await indexOf(engine)).operation(ids['tmp:order']!)!.outcomes[0]!.id
		expect(codes(items)).toEqual([[NEVER, '/outcomes/0']])
		expect(never(items)).toMatchObject([{ level: 'advisory', kind: 'unfinished', file: `semantic/operations/${ids['tmp:order']}.json`, target }])
		expect(never(items)[0]!.message).toBe('No valid input selects the outcome placed (proved): no valid input passes the Predicate between, so its effects and invariants are checked for no input. Change it, or remove the outcome (11 §7.4, D531).')
		// 修好條件之後，換成真的檢查。
		const fixed = await workspace([order([success('placed', { changes: ['stock'] }), failure('refused')]), condition('between', op('all', least('3'), most('5'))), effect({ stock: int('20') })])
		expect(codes(await validate(fixed.engine)).map(([code]) => code)).toEqual(['effect.result_out_of_range'])
	})

	const LOW = condition('low', most('3'))
	const HIGH = condition('high', least('5'))
	const CHEAP = condition('cheap', most('5', { noun: 'price' }))
	const BOTH = 'no valid input passes all of the Predicate high, the Predicate low at the same time, so'
	const YES_NO = [{ key: 'yes', when: { stock: { gte: '5' } }, then: { result: 'placed' } }, { key: 'no', when: { stock: { lt: '5' } }, then: { result: 'few' } }]
	const infeasible = (when: Data) => ({ infeasible: [{ when, why: [{ text: '不會發生。' }] }] })
	const UNCHECKED = 'effects and invariants are checked for no input. '
	const EXCEPT = 'outside the combinations that the decision table entry declares infeasible'
	it.each<readonly [name: string, operations: readonly SemanticOperation[], expected: readonly (readonly [place: string, text: string])[]]>([
		['several conditions together', [order([success('placed'), failure('refused')]), LOW, HIGH, CHEAP], [['/outcomes/0', BOTH]]],
		['a permission with a condition', [order([success('placed'), failure('refused')]), LOW, condition('high', least('5'), 'refused', 'permission')], [['/outcomes/0', BOTH]]],
		['conditions that give different failures', [order([success('placed'), failure('few'), failure('many'), failure('refused')]), condition('high', least('5'), 'few'), condition('low', most('3'), 'many'), CHEAP], [['/outcomes/0', BOTH]]],
		['a failure whose Predicate always holds', [order([success('placed'), failure('few')]), condition('anyStock', least('0'), 'few')], [['/outcomes/1', 'the Predicate anyStock never gives it. Change what gives it']]],
		['a failure that never comes out by itself, with other conditions before it', [order([success('placed'), failure('refused'), failure('few')]), CHEAP, condition('high', least('5')), condition('anyStock', least('0'), 'few')], [['/outcomes/2', 'the Predicate anyStock never gives it. Change what gives it']]],
		['a failure an earlier one takes', [order([success('placed'), failure('few'), failure('fewer')]), condition('five', least('5'), 'few'), condition('three', least('3'), 'fewer')], [['/outcomes/2', 'the Predicate three never gives it when the input also passes the Predicate five, which would give an earlier failure.']]],
		['a failure only a Rule with text gives, after one every input gets', [order([success('placed'), failure('refused'), failure('odd')]), condition('between', op('all', least('5'), most('3'))), rule('tmp:text', { anchors: [{ operationId: 'placeOrder', kind: 'condition', outcome: 'odd' }] })], [['/outcomes/0', 'no valid input passes the Predicate between, so']]],
		['a success the table never gives, when it gives another', [order([success('placed'), success('queued'), failure('few')]), table([{ key: 'yes', when: { stock: { gte: '5' } }, then: { result: 'placed' } }, { key: 'no', when: { stock: { lt: '5' } }, then: { result: 'few' } }])], [['/outcomes/1', 'with the decision table entry, no valid input leads to it, so its effects and invariants are checked for no input. Change what gives it, or remove']]],
		['an outcome whose event is available in every state', [lamp({ turnOn: 'off' }), order([success('placed', triggers('turnOn', 'already')), failure('already')])], [['/outcomes/1', 'no condition or permission Rule gives it directly, and there is no input in a state the Lifecycle reaches where it replaces an outcome whose event is unavailable, so its effects and invariants are checked for no input. Check the events']]],
		['one outcome, when the composition reports another', [order([success('placed'), failure('refused'), failure('nobody')]), LOW, HIGH], [['/outcomes/0', BOTH]]],
		['a table that declares the only inputs of an outcome infeasible', [order([success('placed'), failure('few')]), table([{ key: 'yes', when: { stock: { gte: '5' } }, then: { result: 'placed' } }, { key: 'no', when: { stock: { lt: '5' } }, then: { result: 'few' } }], { infeasible: [{ when: { stock: { gte: '5' } }, why: [{ text: '最多四個。' }] }] })], [['/outcomes/0', `no valid input passes the decision table entry ${EXCEPT}, so`]]],
		['a condition only met where a table declares it infeasible', [order([success('placed'), failure('few')]), table(YES_NO, infeasible({ stock: { gte: '7' } })), condition('top', least('7'), 'few')], [['/outcomes/0', `no valid input passes the Predicate top ${EXCEPT}, so its ${UNCHECKED}Change one of them`]]],
		['a failure only given where a table declares it infeasible', [order([success('placed'), failure('few'), failure('high')]), table(YES_NO, infeasible({ stock: { gte: '7' } })), condition('top', op('not', least('7')), 'high')], [['/outcomes/2', `the Predicate top never gives it ${EXCEPT}. Change one of them`]]],
		['a table that declares every combination infeasible', [order([success('placed'), failure('few')]), table(YES_NO, infeasible({ stock: { gte: '0' } }))], [['/outcomes/0', `the decision table entry declares every combination infeasible, so their ${UNCHECKED}Change it, or remove the outcomes`]]],
		['conditions that leave no input by themselves, all of them', [order([success('placed'), failure('refused')]), condition('bad', op('all', least('5'), most('3'))), condition('worse', op('all', least('9'), most('1'))), CHEAP], [['/outcomes/0', `each of these leaves no valid input by itself: the Predicate bad, the Predicate worse, so its ${UNCHECKED}Change every one of them`]]],
		['the state in which the events of the outcome are available', [LAMP, order([success('placed', triggers('turnOn', 'refused')), failure('refused')]), condition('isOn', inState('on'))], [['/outcomes/0', `no valid input passes the Predicate isOn in a state the Lifecycle reaches where its events are available, so its ${UNCHECKED}`]]],
		['a replaced outcome that nothing gives', [LAMP, order([success('placed'), failure('refused', triggers('turnOn', 'already')), failure('already')]), condition('high', least('0'))], [['/outcomes/1', 'the Predicate high never gives it. Change what gives it'], ['/outcomes/2', 'with the Predicate high, no valid input leads to it, so']]],
		['an operation with only a permission', [order([success('placed'), failure('refused')]), condition('between', op('all', least('5'), most('3')), 'refused', 'permission')], [['/outcomes/0', 'no valid input passes the Predicate between, so']]],
		['a table that excludes a condition', [order([success('placed'), failure('few')]), table([{ key: 'yes', when: { stock: { gte: '5' } }, then: { result: 'placed' } }, { key: 'no', when: { stock: { lt: '5' } }, then: { result: 'few' } }]), condition('low', most('3'), 'few')], [['/outcomes/0', 'no valid input passes all of the Predicate low, the decision table entry at the same time, so']]],
		['a success with neither effects nor invariants', [order([success('placed'), failure('refused')]), condition('between', op('all', least('5'), most('3')))], [['/outcomes/0', 'no valid input passes the Predicate between, so']]],
		['a success with an invariant', [order([success('placed'), failure('refused')]), LOW, HIGH, invariant(least('1'))], [['/outcomes/0', BOTH]]],
	])('names only what excludes it: %s', async (_name, operations, expected) => {
		const { engine } = await workspace(operations)
		const items = await validate(engine)
		expect(never(items).map(item => item.path)).toEqual(expected.map(([place]) => place))
		for (const [at, [, text]] of expected.entries()) expect(never(items)[at]!.message).toContain(`(proved): ${text}`)
	})

	it('reports outcomes with the same reason once, and others on their own', async () => {
		const { engine, ids } = await workspace([order([success('placed'), failure('few'), failure('many'), failure('refused'), failure('odd')]), condition('high', least('5'), 'few'), condition('low', most('3'), 'many'), CHEAP, condition('always', least('0', { noun: 'price' }), 'few'), condition('late', least('4'), 'odd')])
		const items = never(await validate(engine))
		const { outcomes } = indexWorld(await indexOf(engine)).operation(ids['tmp:order']!)!
		expect(items.map(item => [item.path, item.target, item.message])).toEqual([
			['/outcomes/0', outcomes[0]!.id, `No valid input selects the outcomes placed, refused, odd (proved): ${BOTH} their effects and invariants are checked for no input. Change one of them, or reorder the failures, or remove the outcomes (11 §7.4, D531).`],
		])
		// 「庫存 ≥ 3」排在「庫存 ≥ 5」後面，只有它自己選不到；成功的結果是另一個原因。
		const apart = await workspace([order([success('placed'), failure('few'), failure('fewer'), failure('refused')]), condition('five', least('5'), 'few'), condition('three', least('3'), 'fewer'), condition('low', most('4'), 'refused')])
		expect(never(await validate(apart.engine)).map(item => [item.path, item.message.slice(0, item.message.indexOf(','))])).toEqual([
			['/outcomes/0', 'No valid input selects the outcome placed (proved): no valid input passes all of the Predicate five'],
			['/outcomes/2', 'No valid input selects the outcome fewer (proved): the Predicate three never gives it when the input also passes the Predicate five'],
		])
	})

	it('does not list an outcome the composition already reports in a merged finding', async () => {
		const { engine } = await workspace([order([success('placed'), failure('refused'), failure('nobody')]), condition('between', op('all', least('5'), most('3')))])
		const items = await validate(engine)
		expect(items.filter(item => item.code === 'operation.outcome_not_given').map(item => item.path)).toEqual(['/outcomes/2'])
		expect(never(items).map(item => item.message)).toEqual([expect.stringContaining('selects the outcome placed (proved)')])
	})

	it('does not report an environment outcome, even when no input is left for it', async () => {
		const { engine } = await workspace([order([success('placed'), failure('down', { source: 'environment' }), failure('few')]), table(YES_NO, infeasible({ stock: { gte: '0' } }))])
		expect(never(await validate(engine)).map(item => item.message)).toEqual([expect.stringContaining('selects the outcomes placed, few (proved)')])
	})

	it('says when it is not settled: a condition that divides by an input', async () => {
		const share = { op: 'div', args: [int('7'), { noun: 'price' }], scale: 0, rounding: 'down' }
		const { engine, ids } = await workspace([order([success('placed'), failure('refused')]), condition('odd', op('all', least('1', { noun: 'price' }), op('eq', { op: 'mul', args: [share, share] }, int('5'))))])
		const items = (await validate(engine)).filter(item => item.code.startsWith('operation.'))
		expect(items.map(item => [item.code, item.level, item.kind, item.path])).toEqual([['operation.selection_check_incomplete', 'advisory', 'checkIncomplete', '/outcomes/0']])
		expect(items[0]!.message).toMatch(/^Whether any valid input selects the outcome placed was not settled: .+ \(11 §7\.4, D531\)\.$/)
		// 交接只因依賴帶進這個操作：沒查完的列成建議（D579 (3)）。
		const { readiness } = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:f']!, gitCommit: 'commit-1', threads: async () => [] })
		expect(readiness.advisory.filter(entry => entry.finding.node === ids['tmp:order']).map(entry => [entry.kind, entry.finding.code, entry.finding.path])).toEqual([['checkIncomplete', 'operation.selection_check_incomplete', '/outcomes/0']])
	})

	/** 數量乘金額：證明做不完。 */
	const TOTAL = condition('total', op('gte', op('mul', STOCK, { noun: 'price' }), int('40')), 'low')
	it.each<readonly [name: string, conditions: readonly SemanticOperation[], named: readonly string[]]>([
		['one that never passes', [TOTAL, condition('bad', op('all', least('5'), most('3')))], ['the Predicate bad']],
		['one that never passes, before it', [condition('bad', op('all', least('5'), most('3'))), TOTAL], ['the Predicate bad']],
		['two that exclude each other', [LOW, TOTAL, HIGH], ['the Predicate high', 'the Predicate low']],
	])('a condition that cannot be settled does not hide the others: %s', async (_name, conditions, named) => {
		const { engine } = await workspace([order([success('placed'), failure('low'), failure('refused')]), ...conditions])
		const items = (await validate(engine)).filter(item => item.code.startsWith('operation.outcome_never') || item.code.startsWith('operation.selection'))
		expect(items.map(item => [item.code, item.path])).toEqual([[NEVER, '/outcomes/0']])
		for (const text of named) expect(items[0]!.message).toContain(text)
		expect(items[0]!.message).not.toContain('total')
	})

	it('says when the conditions together are too large to check, though each of them is not', async () => {
		const long = (key: string) => condition(key, op('any', ...Array.from({ length: 1_800 }, () => least('0'))))
		const { engine } = await workspace([order([success('placed'), failure('refused')]), long('one'), long('two')])
		const items = (await validate(engine)).filter(item => item.code.startsWith('operation.'))
		expect(items.map(item => [item.code, item.path])).toContainEqual(['operation.selection_check_incomplete', '/outcomes/0'])
	}, 30_000)

	it('is silent about a condition whose types do not fit, which is reported on its own', async () => {
		const { engine, root, ids } = await workspace([order([success('placed'), failure('refused')]), condition('high', least('5'))])
		// 工具不收這種寫法，只有手改 Git 才會有。
		const file = join(root, 'semantic', 'rules', `${ids['tmp:high']}.json`)
		const text = await readFile(file, 'utf8')
		const wrong = text.replace(/"type": "integer",\s*"value": "5"/, '"type": "boolean", "value": true')
		expect(wrong).not.toBe(text)
		await writeFile(file, wrong)
		clearDerivedIndexCache()
		const items = await validate(engine)
		expect(items.map(item => item.code)).toContain('expression.composition_invalid')
		expect(items.filter(item => item.code.startsWith('operation.'))).toEqual([])
	})

	it('leaves the invariant of the same outcome its own finding, on the Rule', async () => {
		const { engine } = await workspace([order([success('placed'), failure('refused')]), LOW, HIGH, invariant(least('1'))])
		expect(codes(await validate(engine))).toEqual([[NEVER, '/outcomes/0'], ['anchor.invariant_vacuous', '/anchors/0']])
	})

	const DIV = op('gte', { op: 'div', args: [int('1'), op('sub', STOCK, STOCK)], scale: 0, rounding: 'down' }, int('1'))
	it.each<readonly [name: string, operations: readonly SemanticOperation[], others: readonly string[]]>([
		['possible conditions', [order([success('placed'), failure('few')]), condition('high', least('5'), 'few')], []],
		['no conditions', [order([success('placed'), failure('refused')]), effect({ stock: int('1') })], []],
		['an environment outcome', [order([success('placed'), failure('few'), failure('down', { source: 'environment' })]), condition('high', least('5'), 'few')], []],
		['a condition with no value for any input', [order([success('placed'), failure('refused')]), condition('odd', DIV)], []],
		['a table with a gap', [order([success('placed'), failure('few')]), table([{ key: 'no', when: { stock: { lt: '5' } }, then: { result: 'few' } }])], []],
		['several successes nothing chooses between', [order([success('placed'), success('queued'), failure('refused')]), condition('high', least('5'))], ['operation.success_undecided']],
		['a condition that reads what the operation returns', [noun('receiptNo', { type: 'integer', min: '0', max: '9' }), order([success('placed', { returns: ['receiptNo'] }), failure('refused')]), condition('odd', op('all', least('5', { noun: 'receiptNo' }), most('3', { noun: 'receiptNo' })))], ['anchor.operation_reads_returned_noun']],
		['an outcome whose event is unavailable, with nothing that replaces it', [LAMP, order([success('placed', triggers('turnOff')), failure('refused')]), condition('isOff', inState('off'))], ['operation.event_unavailable_unhandled']],
		['a failure nothing gives', [order([success('placed'), failure('few'), failure('refused')]), condition('high', least('5'))], ['operation.outcome_not_given']],
		['a failure the composition already reports as shadowed', [order([success('placed'), failure('few'), failure('again')]), rule('tmp:both', { anchors: [{ operationId: 'placeOrder', kind: 'condition', outcome: 'few', predicate: 'high' }, { operationId: 'placeOrder', kind: 'condition', outcome: 'again', predicate: 'high' }], expression: { predicates: { high: { predicate: least('5') } } } })], ['operation.outcome_shadowed']],
	])('is silent for %s', async (_name, operations, others) => {
		const { engine } = await workspace(operations)
		const items = await validate(engine)
		expect(never(items)).toEqual([])
		expect(items.map(item => item.code)).not.toContain('operation.selection_check_incomplete')
		for (const code of others) expect(items.map(item => item.code)).toContain(code)
	})

	it.each([[true, 1], [false, 0]] as const)('follows the outcome an unavailable event gives (guarded by a condition: %s)', async (guarded, count) => {
		const { engine } = await workspace([LAMP, order([success('placed', triggers('turnOn', 'already')), failure('already'), failure('lit')]), condition('isOff', guarded ? inState('off') : inState('off', 'on'), 'lit')])
		const items = await validate(engine)
		const already = never(items).filter(item => item.path === '/outcomes/1')
		expect(already).toHaveLength(count)
		for (const item of already) expect(item.message).toContain('no valid input passes the Predicate isOff in a state the Lifecycle reaches where it replaces an outcome whose event is unavailable, so')
	})

	it('says when it was not checked because of the limit on the number of claims', async () => {
		const { engine } = await workspace([order([success('placed'), failure('refused')]), LOW, HIGH])
		const claims = claimsIn(indexWorld(await indexOf(engine)))
		expect(claims.at(-1)!.subject.kind).toBe('outcomeSelection')
		setCheckLimits({ lifecycleWork: 4_000_000, proofCases: 4096, claims: claims.length - 1 })
		clearDerivedIndexCache()
		expect((await validate(engine)).filter(item => item.code.startsWith('operation.')).map(item => [item.code, item.kind, item.path])).toEqual([['operation.selection_check_incomplete', 'checkIncomplete', '/outcomes']])
	})

	it('composes the operation once for a content: the findings of the composition and this one share it', async () => {
		const { engine, ids } = await workspace([order([success('placed'), failure('refused')]), LOW, HIGH])
		const index = await indexOf(engine)
		const lifecycles = indexLifecycleResolver(index)
		const composed = () => operationCompositionFindings(indexWorld(index), ids['tmp:order']!, lifecycles)
		expect(composed()).toBe(composed())
	})

	it('is the same when only the operation is validated, and is not listed in a handoff', async () => {
		const { engine, ids } = await workspace([order([success('placed'), failure('refused')]), LOW, HIGH])
		const whole = never(await validate(engine))
		clearDerivedIndexCache()
		expect(whole).toHaveLength(1)
		expect(never(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [`semantic/operations/${ids['tmp:order']}.json`])))).toEqual(whole)
		const { readiness } = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:f']!, gitCommit: 'commit-1', threads: async () => [] })
		expect(JSON.stringify(readiness)).not.toContain(NEVER)
	})
})
