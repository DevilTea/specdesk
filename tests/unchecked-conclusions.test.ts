import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'
import { softDelete } from './support/semantic'

// 驗收依據（D530；11 §7.4「結論衝突的比對」不證的情況、§2；分級 D472）：
// - 錨在操作上的 invariant 沒有證、也沒有抽樣時是 `anchor.invariant_not_checked`：未完成，位置是錨點，`target` 是 Predicate，訊息寫哪個結果、為什麼、怎麼改。
// - 不報的只有原因已經由別的診斷報了的：結果的內容形狀不對（A 級）、讀到兩個 `effect` 不一致的名詞（`effect.conflict`）。
// - `changes` 列了、沒有 `effect` 也沒有 `definedBy` 的名詞是 `operation.change_not_computed`：未完成，每個名詞一筆，位置是 `/outcomes/<i>/changes/<j>`。
// - 兩種都不擋 merge 和交接；補上寫法之後消失，換成真的檢查。訊息用名稱，不露出 ID。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

type Data = Readonly<Record<string, unknown>>
const int = (value: string) => ({ literal: { type: 'integer', value } })
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const STOCK = { noun: 'stock' }
const take = op('sub', STOCK, int('1'))
const noun = (key: string, type: unknown, extra: Data = {}): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: `${key} 的名稱`, definition: `${key} 的定義。`, ...(type === undefined ? {} : { type }), ...extra } })
const rule = (alias: string, data: Data): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } })
const outcome = (key: string, extra: Data = {}) => ({ key, code: key.toUpperCase(), title: key, kind: 'success', ...extra })
const order = (outcomes: readonly unknown[]): SemanticOperation => ({ op: 'create', kind: 'operation', alias: 'tmp:order', data: { key: 'placeOrder', title: '下單', outcomes } })
const effect = (set: Data, target = 'placed', alias = 'tmp:fx') => rule(alias, { anchors: [{ operationId: 'placeOrder', kind: 'effect', outcome: target }], expression: { effects: [{ outcome: target, set }] } })
const invariant = (predicate: unknown, target = 'placed') => rule('tmp:inv', { anchors: [{ operationId: 'placeOrder', kind: 'invariant', outcome: target, predicate: 'sellable' }], expression: { predicates: { sellable: { predicate } } } })
/** 庫存大於 0 時可以賣。 */
const TABLE = rule('tmp:table', { decisionTable: { key: 'stockTable', inputs: ['stock'], outputs: [{ key: 'canSell', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
	{ key: 'some', when: { stock: { gte: '1' } }, then: { canSell: true } }, { key: 'none', when: { stock: '0' }, then: { canSell: false } },
] } })
const isTrue = (value: unknown) => op('eq', value, { literal: { type: 'boolean', value: true } })
const CAN_SELL = isTrue({ output: 'stockTable.canSell' })
const LAMP = keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never)
const lights = outcome('placed', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'already' }] })
const BASE: readonly SemanticOperation[] = [noun('stock', { type: 'integer', min: '0', max: '9' }), { op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '下單', summary: '下單。' } }]

async function workspace(extra: readonly SemanticOperation[]) {
	const { engine, root } = await expressionWorkspace(cleanup)
	const { aliases: ids } = await write(engine, [...BASE, ...extra])
	return { engine, root, ids }
}
type Engine = Awaited<ReturnType<typeof workspace>>['engine']

const PREFIXES = ['anchor.', 'effect.', 'operation.', 'expression.', 'decision_table.', 'noun.']
const pick = (list: readonly ValidationDiagnostic[]) => withoutLifecycleChecks(list).filter(item => item.kind !== 'information' && PREFIXES.some(prefix => item.code.startsWith(prefix)))
const found = async (engine: Engine) => pick(await validate(engine))
const places = (list: readonly ValidationDiagnostic[]) => list.map(item => [item.code, item.path])
const UUID = /[\da-f]{8}-[\da-f]{4}-/

const NOT_CHECKED = ['anchor.invariant_not_checked', '/anchors/0']
const changed = (at = 0, position = 0) => ['operation.change_not_computed', `/outcomes/${position}/changes/${at}`]

describe('an invariant that was neither proved nor sampled (D530)', () => {
	it('reports the case that found this: the table reads the noun the outcome changes', async () => {
		// 庫存 1 時下單，之後是 0，不能賣；以前 validate 什麼都沒有說。
		const { engine, ids } = await workspace([TABLE, order([outcome('placed', { changes: ['stock'] })]), effect({ stock: take }), invariant(CAN_SELL)])
		const items = (await found(engine)).filter(item => item.code.startsWith('anchor.'))
		const predicate = indexWorld(await indexOf(engine)).definitionsOf(ids['tmp:inv']!)[0]!.id
		expect(items.map(item => [item.level, item.kind, item.code, item.file, item.path, item.target])).toEqual([['advisory', 'unfinished', 'anchor.invariant_not_checked', `semantic/rules/${ids['tmp:inv']}.json`, '/anchors/0', predicate]])
		expect(items[0]!.sampling).toEqual({ claim: 'invariant', definition: predicate })
		for (const text of ['sellable', 'placed', 'stockTable.canSell', 'reads stock', 'a formula', 'D530']) expect(items[0]!.message).toContain(text)
		// 照訊息改成公式之後，反例找得到。
		const fixed = await workspace([order([outcome('placed', { changes: ['stock'] })]), effect({ stock: take }), rule('tmp:c', { expression: { formulas: { canSell: { type: { type: 'boolean' }, expression: { op: 'if', condition: op('gte', STOCK, int('1')), then: { literal: { type: 'boolean', value: true } }, else: { literal: { type: 'boolean', value: false } } } } } } }), invariant(isTrue({ formula: 'canSell' }))])
		expect((await found(fixed.engine)).filter(item => item.code.startsWith('anchor.')).map(item => [item.kind, item.code])).toEqual([['knownContradiction', 'anchor.effect_breaks_invariant']])
	})

	const RECEIPT = noun('receiptNo', { type: 'integer', min: '0', max: '9' })
	const readsReceipt = op('gte', { noun: 'receiptNo' }, int('1'))
	it.each<readonly [string, readonly SemanticOperation[], readonly (readonly string[])[], readonly string[]]>([
		['a changed noun no effect sets', [order([outcome('placed', { changes: ['stock'] })]), invariant(op('gte', STOCK, int('1')))], [NOT_CHECKED, changed()], ['stock', 'its changes', 'expression.effects']],
		['a returned noun no effect sets', [RECEIPT, order([outcome('placed', { returns: ['receiptNo'] })]), invariant(readsReceipt)], [NOT_CHECKED, ['operation.return_not_computed', '/outcomes/0/returns/0']], ['receiptNo', 'its returns', 'expression.effects']],
		['a noun only another outcome returns', [RECEIPT, order([outcome('placed'), outcome('queued', { returns: ['receiptNo'] })]), effect({ receiptNo: int('1') }, 'queued'), invariant(readsReceipt)], [NOT_CHECKED], ['receiptNo', 'does not return', 'Anchor the invariant on the outcomes that return']],
		['the state of a Lifecycle the outcome changes', [{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP }, order([lights, outcome('already', { kind: 'failure' })]), invariant({ state: { lifecycleId: 'tmp:lamp' }, in: ['on'] })], [NOT_CHECKED], ['Lifecycle 燈', 'anchored on the state']],
		['a table that reads that state', [{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP }, rule('tmp:table', { decisionTable: { key: 'litTable', inputs: [{ lifecycleId: 'tmp:lamp' }], outputs: [{ key: 'bright', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'on', when: { lamp: 'on' }, then: { bright: true } }, { key: 'off', when: { lamp: 'off' }, then: { bright: false } }] } }), order([lights, outcome('already', { kind: 'failure' })]), invariant(isTrue({ output: 'litTable.bright' }))], [NOT_CHECKED], ['litTable.bright', 'Lifecycle 燈']],
	])('says why and what to change: %s', async (_name, operations, expected, texts) => {
		const { engine } = await workspace(operations)
		const items = (await found(engine)).filter(item => ['anchor.invariant_not_checked', 'operation.change_not_computed', 'operation.return_not_computed'].includes(item.code))
		expect(places(items).sort()).toEqual([...expected].sort())
		const message = items.find(item => item.code === NOT_CHECKED[0])!.message
		for (const text of ['the outcome placed', ...texts]) expect(message).toContain(text)
		for (const item of items) {
			expect(item.message).not.toMatch(UUID)
			expect(item.kind).toBe('unfinished')
		}
	})

	it('leaves the reasons other diagnostics give to them, and reports nothing once the check ran', async () => {
		// 兩個 effect 不一致：矛盾已經報了。
		const conflict = await workspace([order([outcome('placed', { changes: ['stock'] })]), effect({ stock: int('1') }), effect({ stock: int('2') }, 'placed', 'tmp:fx2'), invariant(op('gte', STOCK, int('1')))])
		expect(places(await found(conflict.engine)).map(([code]) => code)).toEqual(['effect.conflict'])
		const proved = await workspace([order([outcome('placed', { changes: ['stock'] })]), effect({ stock: int('3') }), invariant(op('gte', STOCK, int('1')))])
		expect(places(await found(proved.engine))).toEqual([])
	})

	it('a state: the fix needs an assume, and with it the contradiction is found', async () => {
		// 燈一開，庫存就變成 0；開著的時候庫存至少要有 1。
		const lamp: SemanticOperation = { op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP }
		const rest = [lamp, order([{ ...lights, changes: ['stock'] }, outcome('already', { kind: 'failure' })]), effect({ stock: int('0') })]
		const atLeastOne = op('gte', STOCK, int('1'))
		const before = await workspace([...rest, invariant(op('any', op('not', { state: { lifecycleId: 'tmp:lamp' }, in: ['on'] }), atLeastOne))])
		const [item] = (await found(before.engine)).filter(entry => entry.code === NOT_CHECKED[0])
		expect(item!.message).toContain('give that anchor an assume')
		expect(item!.message).toContain('without an assume it is not sampled either')
		const anchored = (assume?: unknown) => workspace([...rest, rule('tmp:inv', { anchors: [{ lifecycleId: 'tmp:lamp', state: 'on', kind: 'invariant', predicate: 'sellable', ...(assume === undefined ? {} : { assume }) }], expression: { predicates: { sellable: { predicate: atLeastOne } } } })])
		expect(places(await found((await anchored(op('gte', STOCK, int('0')))).engine)).map(([code]) => code)).toEqual(['anchor.assume_counterexample'])
		// 沒有 `assume` 時真的什麼都不說，訊息說的是對的（`docs/plan/strictness.md`）。
		expect(places(await found((await anchored()).engine))).toEqual([])
	})

	it('a table that reads what the operation returns, and a returned noun there is no way to write yet', async () => {
		const table = rule('tmp:table', { decisionTable: { key: 'receiptTable', inputs: ['receiptNo'], outputs: [{ key: 'valid', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'some', when: { receiptNo: { gte: '1' } }, then: { valid: true } }, { key: 'none', when: { receiptNo: '0' }, then: { valid: false } }] } })
		const returned = await workspace([RECEIPT, table, order([outcome('placed', { returns: ['receiptNo'] })]), effect({ receiptNo: int('0') }), invariant(isTrue({ output: 'receiptTable.valid' }))])
		const [item] = (await found(returned.engine)).filter(entry => entry.code === NOT_CHECKED[0])
		for (const text of ['receiptTable.valid', 'which the operation returns', 'a formula']) expect(item!.message).toContain(text)
		// 每一筆裡面還有清單：兩筆訊息都說目前沒有寫法。
		const report = noun('report', { type: 'list', maxItems: 3, fields: [{ key: 'name', type: { type: 'text' } }, { key: 'parts', type: { type: 'list', maxItems: 3, fields: [{ key: 'size', type: { type: 'integer', min: '0', max: '9' } }] } }] })
		const nested = await workspace([report, order([outcome('placed', { returns: ['report'] })]), invariant(op('lte', { op: 'count', list: 'report' }, int('2')))])
		const items = (await found(nested.engine)).filter(entry => [NOT_CHECKED[0], 'operation.return_not_computed'].includes(entry.code))
		expect(items.map(entry => entry.code).sort()).toEqual(['anchor.invariant_not_checked', 'operation.return_not_computed'])
		expect(items.find(entry => entry.code === NOT_CHECKED[0])!.message).toContain('There is no way yet to write how report is computed')
		for (const entry of items) expect(entry.message).not.toContain('Set report in expression.effects')
	})

	type Stored = { definedBy?: unknown; decisionTable: { inputs: { source: unknown }[] }; outcomes: { changes: unknown }[] }
	/** 手改 Git 的內容（繞過寫入的檢查）。 */
	const byHand = async (root: string, file: string, change: (content: Stored) => void) => {
		const path = join(root, 'semantic', file)
		const content = JSON.parse(await readFile(path, 'utf8')) as Stored
		change(content)
		await writeFile(path, JSON.stringify(content))
		clearDerivedIndexCache()
	}

	it('content that does not resolve: says so when nothing about the outcome itself is refused', async () => {
		const NOWHERE = '01900000-0000-7000-8000-000000000001'
		const notChecked = async (engine: Engine) => (await found(engine)).filter(item => item.code === NOT_CHECKED[0]).map(item => item.message)
		// 名詞的定義指不到。
		const lost = await workspace([noun('ready', { type: 'boolean' }, { definedBy: { output: 'stockTable.canSell' } }), TABLE, order([outcome('placed')]), invariant(isTrue({ noun: 'ready' }))])
		await byHand(lost.root, `nouns/${lost.ids['tmp:ready']}.json`, content => { content.definedBy = { output: NOWHERE } })
		expect(await notChecked(lost.engine)).toEqual([expect.stringMatching(/definition of the noun ready does not resolve.*Correct that definition/u)])
		// 表的欄讀不出來。
		const broken = await workspace([TABLE, order([outcome('placed')]), invariant(CAN_SELL)])
		await byHand(broken.root, `rules/${broken.ids['tmp:table']}.json`, content => { content.decisionTable.inputs[0]!.source = null })
		expect(await notChecked(broken.engine)).toEqual([expect.stringMatching(/a column of the decision table of stockTable.canSell cannot be read.*Correct that decision table/u)])
		// 結果的內容形狀不對：A 級已經報了，這裡不報。
		const refused = await workspace([order([outcome('placed', { changes: ['stock'] })]), invariant(op('gte', STOCK, int('1')))])
		await byHand(refused.root, `operations/${refused.ids['tmp:order']}.json`, content => { content.outcomes[0]!.changes = 5 })
		expect(await notChecked(refused.engine)).toEqual([])
		expect((await validate(refused.engine)).map(item => [item.level, item.code])).toContainEqual(['error', 'semantic.invalid_value'])
	})

	/** 庫存 `stock` 時下單的例子列。 */
	const row = (stock: string): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '下單一次', when: ['下單 {{ref:placeOrder}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:inv'], examples: { inputs: ['stock'], expects: [{ outcome: true }], rows: [{ title: '一列', values: { stock }, expect: { outcome: 'placed' }, source: 'requirement' }] } } })

	it('leaves the example rows as the only check until then, and the coverage claim says why', async () => {
		const reading = (stock: string) => workspace([TABLE, order([outcome('placed', { changes: ['stock'] })]), effect({ stock: take }), invariant(CAN_SELL), row(stock)])
		const holds = await reading('3')
		const claims = JSON.stringify(await computeCoverage(await indexOf(holds.engine)))
		expect(claims).toContain('Nothing was sampled or proved: the Predicate reads the output stockTable.canSell')
		expect(claims).toContain('validate reports it (D530)')
		// 例子列照操作後的值重算表：1 變 0 時抓得到。
		expect((await validate((await reading('1')).engine)).map(item => item.code)).toContain('example.invariant_violated')
	})

	it('is an advisory finding of a handoff, and never blocks it', async () => {
		const { engine, ids } = await workspace([order([outcome('placed', { changes: ['stock'] })]), invariant(op('gte', STOCK, int('1')))])
		const readinessOf = async (scope: string) => (await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope, gitCommit: 'commit-1', threads: async () => [] })).readiness
		const { blocking, advisory } = await readinessOf(ids['tmp:f']!)
		const codes = (list: readonly { finding: { code: string } }[]) => list.map(item => item.finding.code)
		expect(codes(blocking).filter(code => code.startsWith('anchor.') || code.startsWith('operation.'))).toEqual([])
		expect(codes(advisory)).toContain('anchor.invariant_not_checked')
		// 操作只因依賴展開進來：和 `operation.return_not_computed` 一樣不列。
		expect(codes(advisory)).not.toContain('operation.change_not_computed')
	})
})

describe('a changed noun nothing says how to compute (D530)', () => {
	it('reports each noun at its place, names the outcome and the ways to write it, and goes away with an effect', async () => {
		const items = noun('items', { type: 'list', maxItems: 3, identity: 'code', fields: [{ key: 'code', type: { type: 'text' } }, { key: 'price', type: { type: 'integer', min: '0', max: '9' } }] })
		const operations = [items, noun('memo', undefined), noun('double', { type: 'integer' }, { definedBy: { formula: 'twice' } }), rule('tmp:d', { expression: { formulas: { twice: { type: { type: 'integer' }, expression: op('add', STOCK, STOCK) } } } }), order([outcome('refused', { kind: 'failure' }), outcome('placed', { changes: ['items', 'stock', 'memo', 'double'] })])]
		const { engine, ids } = await workspace(operations)
		const reported = (await found(engine)).filter(item => item.code === 'operation.change_not_computed')
		expect(reported.map(item => [item.level, item.kind, item.file, item.path, item.target])).toEqual((['items', 'stock', 'memo'] as const).map((key, at) => ['advisory', 'unfinished', `semantic/operations/${ids['tmp:order']}.json`, `/outcomes/1/changes/${at}`, ids[`tmp:${key}`]]))
		expect(reported[0]!.message).toContain('Say how the list changes')
		expect(reported[1]!.message).toContain('Set it in expression.effects')
		expect(reported[2]!.message).toContain('Give memo a type')
		for (const item of reported) {
			expect(item.message).toContain('The outcome placed changes')
			expect(item.message).not.toMatch(UUID)
		}
		const sets = effect({ stock: take, items: { edit: { remove: { where: op('eq', { field: 'price' }, int('0')) } } } }) as SemanticOperation & { data: Data }
		await write(engine, [{ ...sets, data: { ...sets.data, parent: ids['tmp:f']! } } as SemanticOperation])
		expect((await found(engine)).filter(item => item.code === 'operation.change_not_computed').map(item => item.path)).toEqual(['/outcomes/1/changes/2'])
	})

	it('counts only the effects of the same outcome, reports an environment outcome, and skips deleted nouns', async () => {
		const { engine, ids } = await workspace([order([outcome('placed', { changes: ['stock'] }), outcome('timedOut', { kind: 'failure', source: 'environment', changes: ['stock'] })]), effect({ stock: take })])
		const paths = async () => (await found(engine)).filter(item => item.code === 'operation.change_not_computed').map(item => item.path)
		expect(await paths()).toEqual(['/outcomes/1/changes/0'])
		// 同一條 Rule 寫兩個結果的效果，各設一個名詞：每個結果只看自己的。
		const both = await workspace([noun('sold', { type: 'integer', min: '0', max: '9' }), order([outcome('placed', { changes: ['stock', 'sold'] }), outcome('queued', { changes: ['stock', 'sold'] })]), rule('tmp:fx', { anchors: ['placed', 'queued'].map(target => ({ operationId: 'placeOrder', kind: 'effect', outcome: target })), expression: { effects: [{ outcome: 'placed', set: { stock: int('1') } }, { outcome: 'queued', set: { sold: int('1') } }] } })])
		expect((await found(both.engine)).filter(item => item.code === 'operation.change_not_computed').map(item => item.path)).toEqual(['/outcomes/0/changes/1', '/outcomes/1/changes/0'])
		await softDelete(engine, 'noun', ids['tmp:stock']!)
		expect(await paths()).toEqual([])
	})

	it('does not count an effect whose Rule is not anchored on that outcome as effect', async () => {
		const outcomes = order([outcome('placed', { changes: ['stock'] }), outcome('queued', { changes: ['stock'] })])
		const { engine, root, ids } = await workspace([outcomes, effect({ stock: int('1') })])
		const paths = async () => (await found(engine)).filter(item => item.code === 'operation.change_not_computed').map(item => item.path)
		expect(await paths()).toEqual(['/outcomes/1/changes/0'])
		const path = join(root, 'semantic', 'rules', `${ids['tmp:fx']}.json`)
		const original = await readFile(path, 'utf8')
		const by = async (change: (anchor: Record<string, unknown>, queued: string) => void) => {
			const content = JSON.parse(original) as { anchors: Record<string, unknown>[] }
			change(content.anchors[0]!, indexWorld(await indexOf(engine)).operation(ids['tmp:order']!)!.outcomes[1]!.id)
			await writeFile(path, JSON.stringify(content))
			clearDerivedIndexCache()
			return await paths()
		}
		// 錨點錨在另一個結果，或種類不是 effect：`effect` 不會用到。
		expect(await by((anchor, queued) => { anchor.outcome = queued })).toEqual(['/outcomes/0/changes/0', '/outcomes/1/changes/0'])
		expect(await by((anchor) => { anchor.kind = 'permission' })).toEqual(['/outcomes/0/changes/0', '/outcomes/1/changes/0'])
	})

	it('sees the same when only the operation or only the invariant Rule is validated', async () => {
		const { engine, ids } = await workspace([order([outcome('placed', { changes: ['stock'] })]), invariant(op('gte', STOCK, int('1')))])
		const full = await validate(engine)
		for (const file of [`semantic/operations/${ids['tmp:order']}.json`, `semantic/rules/${ids['tmp:inv']}.json`]) {
			clearFocusedCache()
			const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
			expect(pick(focused), file).toEqual(pick(full).filter(item => item.file === file))
			expect(pick(focused), file).toHaveLength(1)
		}
	})
})
