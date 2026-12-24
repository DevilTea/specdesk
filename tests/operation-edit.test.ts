import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { expandHandoffScope } from '../src/platform/handoff/expansion'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { checkEffectConflict, checkEffectValues, checkOperationInvariant, effectConflictSubjects, effectValueSubjects, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { operationEffectViews, ruleEffectViews } from '../src/platform/semantic/effect-views'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { replayClaim, replaySubject } from '../src/platform/semantic/replay'
import { EXAMPLE_ROW_KIND, PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusal, revisionOf, stored, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { softDelete } from './support/semantic'

// 驗收依據（邏輯格式擴充 3b「整份清單的改法」的平台部分）：docs/rfc/research/logic-extension.md §4.2、§4.5、§9、§17（電商 11、12，協作 26、84）；
// 沿用 D361、D463、D464、D472、D495、D498、D505、D508、D509。寫法還是草案，等 owner 確認。
// (1) `effect`（和性質的 `followUp`）可以對 list 名詞寫 `edit`（`remove`、`change`、`add`，至少一個），或整份換成一個清單公式；欄位、enum 值、名詞、公式存 ID，讀回 key，原樣寫回不變。
//     空的 `edit` 是 A 級。`edit` 裡面引用的名詞，Impact、交接、已刪除的提醒、只看幾個資源的驗證都走得到；手改 Git 寫壞時照報、其他照常。
// (2) 例子列的 `{ after }` 照 `edit` 算：先移除、再改、最後新增，都讀操作前的值。識別值重複、超過 `maxItems`、超出範圍、別的清單的 ref 指到被移除的筆是 `example.effect_out_of_range`（C 級）。
// (3) 同一個結果的好幾個 `effect`：移除取聯集；新增都加，寫法相同時是兩筆，列成資訊；改的比共同的欄位；一個移除、另一個改同一筆是結論衝突（C 級）；
//     都往有順序的清單新增、一個整份換掉而另一個逐筆改是 B 級。例子列和模型的結論一致。
// (4) invariant 用 `edit` 之後的清單證；沒有任何輸入走得到檢查時（被移除的筆一定還被別的清單指到）不說證明了。`where`、`set`、`add` 讀到沒給的值報得出來（D498），反例重放得出來（D505）。
// (5) 回傳的 list 名詞可以整份換成清單公式；`edit`、`map` 讀它操作前的值，仍然是 `effect.reads_returned_noun`。
// (7) Workbench 顯示每個 `effect` 把名詞改成什麼；`edit` 分成移除、改、新增三段。
// (6) 設計 §17 用到 `edit` 的例子寫得出來，對的主張證得出來，放錯的主張有反例。還沒有的 `choices`（協作 84 的 newNumber）用 `params` 代替；操作的重檢（協作 26 的 recheck）不寫。
//     折疊檢視 `buildFoldedView` 要沿著 ref 一直走（`walk`，第 7 組），這裡只寫併一層的版本。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

type Json = Readonly<Record<string, unknown>>
const noun = (key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type } } as unknown as SemanticOperation)
const field = (key: string, type: unknown) => ({ key, type })
const FEATURE: SemanticOperation = { op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } }
/** 結果；`changes` 空的時不寫這個欄位。 */
const outcome = (key: string, changes: readonly string[], extra: Json = {}) => ({ key, code: key.toUpperCase(), title: key, kind: 'success', ...(changes.length === 0 ? {} : { changes }), ...extra })
const operation = (key: string, outcomes: readonly unknown[], params: readonly string[] = []): SemanticOperation => ({ op: 'create', kind: 'operation', alias: `tmp:${key}`, data: { key, title: key, ...(params.length === 0 ? {} : { params }), outcomes } } as unknown as SemanticOperation)
const rule = (alias: string, data: Json): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias}。`, ...data } } as unknown as SemanticOperation)
const effect = (alias: string, operationId: string, key: string, set: Json, expression: Json = {}) => rule(alias, { anchors: [{ operationId, kind: 'effect', outcome: key }], expression: { ...expression, effects: [{ outcome: key, set }] } })
const invariant = (alias: string, operationId: string, key: string, predicate: unknown) => rule(alias, { anchors: [{ operationId, kind: 'invariant', outcome: key, predicate: alias.slice(4) }], expression: { predicates: { [alias.slice(4)]: { predicate } } } })
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const eq = (left: unknown, right: unknown) => ({ op: 'eq', args: [left, right] })
const cmp = (op: string, left: unknown, right: unknown) => ({ op, args: [left, right] })
const add = (left: unknown, right: unknown) => ({ op: 'add', args: [left, right] })
const of = (name: string, key: string) => ({ field: key, of: name })
const edit = (parts: Json) => ({ edit: parts })

type Row = Readonly<{ values: Json; expect: Json }>
const scenario = (operationKey: string, inputs: readonly string[], after: readonly string[], rows: readonly Row[], outcomes = true): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: {
	title: '例子', when: [`跑 {{ref:${operationKey}}}`], then: [outcomes ? '結果是 {{value:outcome}}' : `清單是 {{value:after.${after[0]!}}}`], demonstrates: ['tmp:r'],
	examples: { inputs, expects: [...(outcomes ? [{ outcome: true }] : []), ...after.map(key => ({ after: key }))], rows: rows.map((row, index) => ({ title: `第 ${index + 1} 列`, source: 'requirement', ...row })) },
} } as unknown as SemanticOperation)

async function workspace(operations: readonly SemanticOperation[]) {
	const { engine, root } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, operations)
	return { engine, root, ids: aliases }
}
type Engine = Awaited<ReturnType<typeof workspace>>['engine']

const PREFIXES = ['example.', 'anchor.', 'effect.', 'operation.', 'expression.', 'property.', 'validation.', 'formula.', 'noun.']
const found = async (engine: Engine): Promise<readonly ValidationDiagnostic[]> => withoutLifecycleChecks(await validate(engine)).filter(item => PREFIXES.some(prefix => item.code.startsWith(prefix)))
const problems = async (engine: Engine) => (await found(engine)).filter(item => item.kind !== 'information').map(item => [item.kind ?? item.level, item.code])
const statuses = async (engine: Engine, id: string) => (await readSemanticNodeById(engine, id)).view!.examples!.rows!.map(row => Object.fromEntries(row.expects.map(item => [item.display, item.status])))
const actual = async (engine: Engine, id: string, column: string) => (await readSemanticNodeById(engine, id)).view!.examples!.rows!.map(row => row.expects.find(item => item.display === column)?.actual)

async function invariantVerdict(engine: Engine, ruleId: string) {
	const index = await indexOf(engine)
	const world = indexWorld(index)
	const subject = invariantSubject(world, ruleId, 0)!
	const { verdict } = await checkOperationInvariant(world, subject, indexLifecycleResolver(index))
	return { verdict }
}
/** 這個診斷的反例，在同一份內容上重放（D505）。 */
async function replayed(engine: Engine, code: string) {
	const index = await indexOf(engine)
	const world = indexWorld(index)
	const item = (await validate(engine)).find(entry => entry.code === code)!
	return replayClaim(world, replaySubject(item, world, world)!, () => indexLifecycleResolver(index))
}
async function conflictVerdict(engine: Engine, operationId: string) {
	const index = await indexOf(engine)
	const world = indexWorld(index)
	const [subject] = effectConflictSubjects(world, operationId)
	const { verdict } = await checkEffectConflict(world, subject!, indexLifecycleResolver(index))
	return { verdict }
}

// ---- 共用的小清單：項目（識別值 id、數量、可以不給的備註長度）和指到它的清單 ----

const ITEMS = { type: 'list', identity: 'id', maxItems: 3, fields: [field('id', { type: 'integer', min: '1', max: '9' }), field('size', { type: 'integer', min: '0', max: '9' }), field('level', { type: 'integer', min: '0', max: '9', optional: true })] }
const BASE: readonly SemanticOperation[] = [
	noun('items', ITEMS),
	noun('links', { type: 'list', maxItems: 3, fields: [field('to', { type: 'ref', list: 'tmp:items' })] }),
	noun('wanted', { type: 'integer', min: '1', max: '9' }),
	FEATURE,
	operation('go', [outcome('done', ['items'])], ['wanted']),
]
const isWanted = (name: string) => eq(of(name, 'id'), { noun: 'wanted' })
const removeWanted = edit({ remove: { as: 'x', where: isWanted('x') } })
const newItem = (id: unknown = { noun: 'wanted' }) => ({ record: { id, size: int(1), level: { absent: true } } })
const itemRows = (rows: readonly Row[], inputs: readonly string[] = ['items', 'wanted']) => scenario('go', inputs, ['items'], rows, false)
const item = (id: number, size = 0) => ({ id: String(id), size: String(size) })

describe('writing and reading edit (acceptance 1)', () => {
	const full = edit({
		remove: { as: 'gone', where: isWanted('gone') },
		change: { as: 'kept', where: cmp('gt', of('kept', 'size'), { formula: 'floor' }), set: { size: { formula: 'floor' } } },
		add: [{ record: { id: int(9), size: { noun: 'wanted' }, level: { absent: true } } }],
	})
	const FLOOR = { formulas: { floor: { type: { type: 'integer' }, expression: { noun: 'wanted' } } } }

	it('stores IDs, reads back keys and writes back unchanged', async () => {
		const { engine, ids } = await workspace([...BASE, effect('tmp:r', 'go', 'done', { items: full }, FLOOR)])
		const id = ids['tmp:r']!
		const data = await stored(engine, 'rule', id)
		const text = JSON.stringify((data.expression as JsonObject).effects)
		for (const key of ['"items"', '"size"', '"level"', '"wanted"', '"floor"']) expect(text).not.toContain(key)
		const shown = (await readSemanticNodeById(engine, id)).view!.node.data as JsonObject
		const [entry] = (shown.expression as { effects: { set: Json }[] }).effects
		expect(entry!.set).toEqual({ items: full })
		await write(engine, [{ op: 'update', id, data: shown }], { [id]: await revisionOf(engine, 'rule', id) })
		// 更新時公式重新給 ID，其他都一樣。
		const again = await stored(engine, 'rule', id)
		const named = (value: JsonObject) => JSON.stringify(value).replaceAll(Object.keys((value.expression as { formulas: Json }).formulas)[0]!, 'floor')
		expect(named(again)).toBe(named(data))
		expect(await problems(engine)).toEqual([])
	})

	it('refuses an empty edit and one with an unknown part (A level)', async () => {
		for (const wrong of [{}, { remove: {} }, { add: [] }, { change: { set: {} } }, { insert: [] }, { change: { set: { noSuch: int(1) } } }]) {
			const { engine } = await expressionWorkspace(cleanup)
			const refused = await refusal(write(engine, [...BASE, effect('tmp:r', 'go', 'done', { items: edit(wrong) })]))
			expect(refused.length, JSON.stringify(wrong)).toBeGreaterThan(0)
		}
	})

	it('replaces the whole list with a list formula, and refuses edit on a scalar noun', async () => {
		const kept = { formulas: { kept: { type: { noun: 'items' }, expression: { op: 'collect', list: 'items', as: 'x', where: { op: 'not', args: [isWanted('x')] } } } } }
		const { engine, ids } = await workspace([...BASE, effect('tmp:r', 'go', 'done', { items: { formula: 'kept' } }, kept), itemRows([{ values: { items: [item(1), item(2)], wanted: '1' }, expect: { 'after.items': [item(2)] } }])])
		expect(await problems(engine)).toEqual([])
		expect(await statuses(engine, ids['tmp:s']!)).toEqual([{ 'after.items': 'consistent' }])
		const scalar = expressionWorkspace(cleanup).then(async ({ engine: other }) => {
			await write(other, [...BASE.slice(0, 4), operation('go', [outcome('done', ['wanted'])]), effect('tmp:r', 'go', 'done', { wanted: removeWanted })])
			return problems(other)
		})
		expect(await scalar.catch(error => [['refused', String((error as Error).name)]])).not.toEqual([])
	})

	it('is accepted in the followUp of a property, and a property that is never reached is not proved', async () => {
		const one = cmp('lte', { op: 'count', list: 'items' }, int(3))
		const property = (assume: unknown) => rule('tmp:r', { expression: { predicates: { few: { predicate: one } }, properties: { shrinks: { title: '變少', assume, followUp: { items: removeWanted }, holds: { predicate: 'few', run: 'followUp' } } } } })
		const plain = await workspace([...BASE, property(one)])
		expect(await problems(plain.engine)).toEqual([])
		// 前提要 links 指到 wanted，移除之後一定指不到：每一組輸入都不算數。
		const linked = await workspace([...BASE, rule('tmp:r', { expression: { predicates: { linked: { predicate: { op: 'exists', list: 'links', as: 'l', holds: eq(of('l', 'to'), { noun: 'wanted' }) } }, gone: { predicate: { op: 'all', args: [{ predicate: 'linked' }, one] } } }, properties: { shrinks: { title: '變少', assume: { predicate: 'linked' }, followUp: { items: removeWanted }, holds: { predicate: 'gone', run: 'followUp' } } } } })])
		const reported = (await found(linked.engine)).filter(item => item.code.startsWith('property.'))
		expect(reported.map(item => [item.kind, item.code])).toEqual([['checkIncomplete', 'property.sampling_incomplete']])
		expect(reported[0]!.message).toContain('no input was found that the check applies to')
	})
})

describe('what an edit refers to (acceptance 1)', () => {
	it('reminds of a rank with no order for ties in the where of remove and change', async () => {
		const above = (extra: readonly unknown[] = []) => ({ op: 'count', list: 'items', as: 'y', where: { op: 'all', args: [cmp('gt', of('y', 'size'), of('x', 'size')), ...extra] } })
		const codes = async (parts: Json) => (await problems((await workspace([...BASE, effect('tmp:r', 'go', 'done', { items: edit(parts) })])).engine)).map(([, code]) => code)
		expect(await codes({ remove: { as: 'x', where: cmp('gte', above(), int(2)) } })).toContain('effect.rank_tied')
		expect(await codes({ change: { as: 'x', where: cmp('gte', above(), int(2)), set: { size: int(0) } } })).toContain('effect.rank_tied')
		expect(await codes({ remove: { as: 'x', where: eq(of('x', 'size'), int(2)) } })).not.toContain('effect.rank_tied')
	})

	const uses: readonly (readonly [string, Json])[] = [
		['remove.where', { remove: { as: 'x', where: eq(of('x', 'size'), { noun: 'extra' }) } }],
		['change.where', { change: { as: 'x', where: eq(of('x', 'size'), { noun: 'extra' }), set: { size: int(1) } } }],
		['change.set', { change: { as: 'x', set: { size: { noun: 'extra' } } } }],
		['add', { add: [{ record: { id: { noun: 'wanted' }, size: { noun: 'extra' }, level: { absent: true } } }] }],
	]
	const extra = noun('extra', { type: 'integer', min: '0', max: '9' })

	it.each(uses)('follows a noun read only in %s to Impact, the handoff and the warning about a deleted noun', async (_, parts) => {
		const { engine, ids } = await workspace([...BASE, extra, effect('tmp:r', 'go', 'done', { items: edit(parts) }), itemRows([{ values: { items: [item(2, 5)], wanted: '1', extra: '9' }, expect: { 'after.items': [item(2, 5)] } }], ['items', 'wanted', 'extra'])])
		const id = ids['tmp:extra']!
		const before = await indexOf(engine)
		expect(expandHandoffScope(before, ids['tmp:f']!).definitions.map(entry => entry.id)).toContain(id)
		const data = await stored(engine, 'noun', id)
		await write(engine, [{ op: 'update', id, data: { ...data, type: { type: 'integer', min: '0', max: '8' } } } as never], { [id]: await revisionOf(engine, 'noun', id) })
		const reached = computeImpact(await indexOf(engine), [id], PRODUCT_IMPACT_POLICY, new Set(), before)
		expect(reached.map(node => node.kind)).toEqual(expect.arrayContaining(['rule', EXAMPLE_ROW_KIND]))
		await softDelete(engine, 'noun', id)
		expect((await validate(engine)).filter(entry => entry.code === 'validation.target_deleted' && entry.node === ids['tmp:r'] && entry.path.startsWith(`/expression/effects/0/set/${ids['tmp:items']}/edit/`)).map(entry => entry.target)).toEqual([id])
	})

	it('finds the same problems when only one resource is validated', async () => {
		const ordered = BASE.map(entry => 'alias' in entry && entry.alias === 'tmp:items' ? noun('items', { ...ITEMS, ordered: true }) : entry)
		const { engine, ids } = await workspace([...ordered, effect('tmp:r', 'go', 'done', { items: edit({ add: [newItem()] }) }), effect('tmp:q', 'go', 'done', { items: edit({ add: [newItem()] }) }), itemRows([{ values: { items: [], wanted: '1' }, expect: { 'after.items': [item(1, 1)] } }])])
		const full = await validate(engine)
		expect(full.map(entry => entry.code)).toContain('effect.add_order_unknown')
		for (const file of [`semantic/rules/${ids['tmp:r']}.json`, `semantic/operations/${ids['tmp:go']}.json`, `semantic/scenarios/${ids['tmp:s']}.json`]) {
			clearFocusedCache()
			expect(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file])), file).toEqual(full.filter(entry => entry.file === file))
		}
	})

	it.each([5, {}, { remove: 5 }, { remove: {} }, { change: {} }, { change: { set: 5 } }, { add: 5 }, { add: [5] }, { add: [{ record: 5 }] }, { insert: 1 }])('reads everything else when an edit was changed by hand to %j', async (value) => {
		const { engine, root, ids } = await workspace([...BASE, effect('tmp:r', 'go', 'done', { items: removeWanted }), effect('tmp:q', 'go', 'done', { items: edit({ add: [newItem()] }) }), invariant('tmp:inv', 'go', 'done', cmp('lte', { op: 'count', list: 'items' }, int(3))), itemRows([{ values: { items: [item(1)], wanted: '1' }, expect: { 'after.items': [item(1, 1)] } }])])
		const file = join(root, 'semantic', 'rules', `${ids['tmp:r']}.json`)
		const content = JSON.parse(await readFile(file, 'utf8')) as { expression: { effects: { set: Record<string, unknown> }[] } }
		content.expression.effects[0]!.set[ids['tmp:items']!] = { edit: value }
		await writeFile(file, JSON.stringify(content))
		clearDerivedIndexCache()
		const list = await validate(engine)
		expect(list.filter(entry => entry.level === 'error').map(entry => entry.file)).toContain(`semantic/rules/${ids['tmp:r']}.json`)
		const index = await indexOf(engine)
		await computeCoverage(index)
		for (const id of ['tmp:r', 'tmp:go', 'tmp:s']) expect((await readSemanticNodeById(engine, ids[id]!)).view).toBeDefined()
		expect(operationEffectViews(indexWorld(index), ids['tmp:go']!).length).toBeGreaterThan(0)
		expect((await invariantVerdict(engine, ids['tmp:inv']!)).verdict.status).not.toBe('proved')
		const world = indexWorld(index)
		for (const subject of effectValueSubjects(world, ids['tmp:r']!)) expect((await checkEffectValues(world, subject, indexLifecycleResolver(index))).verdict.status).not.toBe('proved')
	})
})

describe('the value after an outcome (acceptance 2)', () => {
	it('removes, changes and adds, all from the values before', async () => {
		const set = edit({
			remove: { as: 'x', where: isWanted('x') },
			change: { as: 'x', where: cmp('gte', of('x', 'size'), int(2)), set: { size: { op: 'count', list: 'items' } } },
			add: [newItem()],
		})
		const { engine, ids } = await workspace([...BASE, effect('tmp:r', 'go', 'done', { items: set }), itemRows([
			{ values: { items: [item(1, 5), item(2, 2), item(3, 1)], wanted: '1' }, expect: { 'after.items': [item(2, 3), item(3, 1), item(1, 1)] } },
			{ values: { items: [], wanted: '4' }, expect: { 'after.items': [item(4, 1)] } },
		])])
		expect(await statuses(engine, ids['tmp:s']!)).toEqual([{ 'after.items': 'consistent' }, { 'after.items': 'consistent' }])
		expect(await problems(engine)).toEqual([])
	})

	it.each([
		['an identity used twice', edit({ add: [newItem()] }), { items: [item(4)], wanted: '4' }],
		['more than maxItems', edit({ add: [newItem()] }), { items: [item(1), item(2), item(3)], wanted: '4' }],
		['a field out of its range', edit({ change: { as: 'x', set: { size: add(of('x', 'size'), int(5)) } } }), { items: [item(1, 7)], wanted: '4' }],
	])('reports %s as out of range', async (_, set, values) => {
		const { engine } = await workspace([...BASE, effect('tmp:r', 'go', 'done', { items: set }), itemRows([{ values, expect: { 'after.items': [] } }])])
		expect(await problems(engine)).toContainEqual(['knownContradiction', 'example.effect_out_of_range'])
	})

	it('reports a removed item another list still points to, only when the row gives that list', async () => {
		const values = { items: [item(1), item(2)], wanted: '1' }
		const rows = (links: readonly Json[]): Row[] => [{ values: { ...values, links }, expect: { 'after.items': [item(2)] } }]
		const inputs = ['items', 'wanted', 'links']
		const broken = await workspace([...BASE, effect('tmp:r', 'go', 'done', { items: removeWanted }), itemRows(rows([{ to: '1' }]), inputs)])
		expect(await problems(broken.engine)).toContainEqual(['knownContradiction', 'example.effect_out_of_range'])
		const other = await workspace([...BASE, effect('tmp:r', 'go', 'done', { items: removeWanted }), itemRows(rows([{ to: '2' }]), inputs)])
		expect(await problems(other.engine)).toEqual([])
		const unsaid = await workspace([...BASE, effect('tmp:r', 'go', 'done', { items: removeWanted }), itemRows([{ values, expect: { 'after.items': [item(2)] } }])])
		expect(await problems(unsaid.engine)).toEqual([])
		// 同一個結果也把指到它的那一筆移除時沒有問題，寫在另一條 Rule 也一樣。
		const both = [...BASE.slice(0, 4), operation('go', [outcome('done', ['items', 'links'])], ['wanted'])]
		const cleared = await workspace([...both, effect('tmp:r', 'go', 'done', { items: removeWanted }), effect('tmp:q', 'go', 'done', { links: edit({ remove: { as: 'l', where: eq(of('l', 'to'), { noun: 'wanted' }) } }) }), itemRows(rows([{ to: '1' }, { to: '2' }]), inputs)])
		expect(await problems(cleared.engine)).toEqual([])
		// `links` 列在 changes、沒有 effect：操作後還有沒有指到那一筆不知道，不說是錯的。
		const silent = await workspace([...both, effect('tmp:r', 'go', 'done', { items: removeWanted }), itemRows(rows([{ to: '1' }]), inputs)])
		expect(await problems(silent.engine)).toEqual([])
		// 新增的 ref 指到 `items` 裡沒有的一筆，而 `items` 列在 changes、沒有 effect：說不出指不指得到。
		const unknown = await workspace([...both, effect('tmp:r', 'go', 'done', { links: edit({ add: [{ record: { to: { noun: 'wanted' } } }] }) }), scenario('go', inputs, ['links'], [{ values: { items: [item(2)], wanted: '1', links: [] }, expect: { 'after.links': [{ to: '1' }] } }], false)])
		expect((await problems(unknown.engine)).map(([, code]) => code)).toEqual(['example.model_unverifiable'])
	})
})

describe('two lists of one outcome connected by a ref (acceptance 2)', () => {
	const both = async (items: Json, links: Json, after: Json) => {
		const { engine, ids } = await workspace([
			...BASE.slice(0, 4), operation('go', [outcome('done', ['items', 'links'])], ['wanted']),
			effect('tmp:r', 'go', 'done', { items: edit(items) }), effect('tmp:q', 'go', 'done', { links: edit(links) }),
			scenario('go', ['items', 'links', 'wanted'], ['items', 'links'], [{ values: { items: [item(2)], links: [{ to: '2' }], wanted: '1' }, expect: after }], false),
		])
		return { statuses: await statuses(engine, ids['tmp:s']!), codes: (await problems(engine)).map(([, code]) => code) }
	}
	const addLink = { add: [{ record: { to: { noun: 'wanted' } } }] }

	it('computes both lists together: a new ref may point to an item the same outcome adds', async () => {
		const result = await both({ add: [newItem()] }, addLink, { 'after.items': [item(1, 1), item(2)], 'after.links': [{ to: '1' }, { to: '2' }] })
		expect(result.statuses).toEqual([{ 'after.items': 'consistent', 'after.links': 'consistent' }])
		expect(result.codes).toEqual([])
	})

	it('reports a ref the other effect leaves in place when its item is removed', async () => {
		const result = await both({ remove: { as: 'x', where: eq(of('x', 'id'), int(2)) } }, { remove: { as: 'l', where: eq(of('l', 'to'), { noun: 'wanted' }) } }, { 'after.items': [], 'after.links': [{ to: '2' }] })
		expect(result.codes).toContain('example.effect_out_of_range')
	})
})

describe('several effects of one outcome on the same list (acceptance 3)', () => {
	const two = (left: unknown, right: unknown, rows: readonly Row[] = [], base = BASE) => workspace([...base, effect('tmp:r', 'go', 'done', { items: left }), effect('tmp:q', 'go', 'done', { items: right }), ...(rows.length === 0 ? [] : [itemRows(rows)])])
	const removeSize = (size: number) => edit({ remove: { as: 'x', where: eq(of('x', 'size'), int(size)) } })
	const changeSize = (value: unknown, where?: unknown) => edit({ change: { as: 'x', ...(where === undefined ? {} : { where }), set: { size: value } } })
	const ordered = BASE.map(entry => 'alias' in entry && entry.alias === 'tmp:items' ? noun('items', { ...ITEMS, ordered: true }) : entry)

	it('removes the union and adds what each of them adds', async () => {
		const removes = await two(removeSize(1), removeSize(2), [{ values: { items: [item(1, 1), item(2, 2), item(3, 3)], wanted: '1' }, expect: { 'after.items': [item(3, 3)] } }])
		expect(await problems(removes.engine)).toEqual([])
		const adds = await two(edit({ add: [newItem(int(7))] }), edit({ add: [newItem(int(8))] }), [{ values: { items: [item(1)], wanted: '1' }, expect: { 'after.items': [item(1), item(7, 1), item(8, 1)] } }])
		expect(await problems(adds.engine)).toEqual([])
		expect((await found(adds.engine)).filter(entry => entry.code === 'effect.add_repeated')).toEqual([])
	})

	it('keeps two items when both add the same one, and says so', async () => {
		const plain = BASE.map(entry => 'alias' in entry && entry.alias === 'tmp:items' ? noun('items', { type: 'list', maxItems: 3, fields: ITEMS.fields }) : entry).filter(entry => !('alias' in entry && entry.alias === 'tmp:links'))
		const { engine, ids } = await two(edit({ add: [newItem()] }), edit({ add: [newItem()] }), [{ values: { items: [], wanted: '1' }, expect: { 'after.items': [item(1, 1), item(1, 1)] } }], plain)
		expect(await problems(engine)).toEqual([])
		const repeated = (await found(engine)).filter(entry => entry.code === 'effect.add_repeated')
		expect(repeated.map(entry => [entry.kind, entry.path, entry.target, entry.node])).toEqual([['information', '/outcomes/0', ids['tmp:items'], ids['tmp:go']]])
	})

	it('compares changes field by field, only where both conditions hold', async () => {
		const small = cmp('lt', of('x', 'size'), int(5))
		const big = cmp('gte', of('x', 'size'), int(5))
		const apart = await two(changeSize(int(0), small), changeSize(int(9), big), [{ values: { items: [item(1, 1), item(2, 6)], wanted: '1' }, expect: { 'after.items': [item(1, 0), item(2, 9)] } }])
		expect(await problems(apart.engine)).toEqual([])
		expect((await conflictVerdict(apart.engine, apart.ids['tmp:go']!)).verdict).toMatchObject({ status: 'proved' })
		const clash = await two(changeSize(int(0), small), changeSize(int(9)), [{ values: { items: [item(1, 1)], wanted: '1' }, expect: { 'after.items': [] } }])
		const codes = (await problems(clash.engine)).map(([, code]) => code)
		expect(codes).toEqual(expect.arrayContaining(['effect.conflict', 'example.effect_conflict']))
	})

	it('reports removing an item the other effect changes, on the row and on the model, and replays it', async () => {
		const { engine, ids } = await two(removeWanted, changeSize(int(0)), [
			{ values: { items: [item(1, 1)], wanted: '1' }, expect: { 'after.items': [] } },
			{ values: { items: [item(2, 1)], wanted: '1' }, expect: { 'after.items': [item(2, 0)] } },
		])
		expect((await problems(engine)).map(([, code]) => code)).toEqual(expect.arrayContaining(['effect.conflict', 'example.effect_conflict']))
		// 沒有移除到的那一列兩個 effect 不衝突。
		expect((await statuses(engine, ids['tmp:s']!))[1]).toEqual({ 'after.items': 'consistent' })
		const { verdict } = await conflictVerdict(engine, ids['tmp:go']!)
		expect(verdict.status).toBe('counterexample')
		expect(await replayed(engine, 'effect.conflict')).toBe('broken')
		// 移除和改的條件互斥時沒有衝突。
		const apart = await two(removeWanted, changeSize(int(0), { op: 'not', args: [isWanted('x')] }))
		expect((await conflictVerdict(apart.engine, apart.ids['tmp:go']!)).verdict).toMatchObject({ status: 'proved' })
		expect(await problems(apart.engine)).toEqual([])
	})

	it('is no conflict when the change of the removed item has no value; the missing value is reported on its own', async () => {
		const { engine, ids } = await workspace([...BASE,
			effect('tmp:r', 'go', 'done', { items: edit({ remove: { as: 'x', where: { op: 'isPresent', args: [of('x', 'level')] } }, change: { as: 'x', set: { size: of('x', 'level') } } }) }),
			effect('tmp:q', 'go', 'done', { items: removeWanted }),
			itemRows([{ values: { items: [item(1)], wanted: '1' }, expect: { 'after.items': [] } }]),
		])
		const codes = (await problems(engine)).map(([, code]) => code)
		expect(codes).toEqual(expect.arrayContaining(['effect.value_absent', 'example.not_evaluable']))
		expect(codes).not.toContain('effect.conflict')
		expect(codes).not.toContain('example.effect_conflict')
		expect((await conflictVerdict(engine, ids['tmp:go']!)).verdict.status).not.toBe('counterexample')
	})

	it('checks onlyIf on the item after all the effects (D509)', async () => {
		const KIND = { type: 'enum', values: ['TIMED', 'PLAIN'] }
		const kinds = { type: 'list', identity: 'id', maxItems: 3, fields: [field('id', { type: 'integer', min: '1', max: '9' }), field('kind', KIND), field('until', { type: 'integer', min: '0', max: '9', onlyIf: { kind: ['TIMED'] } })] }
		const kind = (value: string) => ({ literal: { type: 'enum', value } })
		const base = [noun('items', kinds), ...BASE.slice(2)]
		const byWanted = (set: Json) => edit({ change: { as: 'x', where: isWanted('x'), set } })
		const rows = [{ values: { items: [{ id: '1', kind: 'PLAIN' }, { id: '2', kind: 'PLAIN' }], wanted: '1' }, expect: { 'after.items': [{ id: '1', kind: 'TIMED', until: '5' }, { id: '2', kind: 'PLAIN' }] } }]
		const both = await workspace([...base, effect('tmp:r', 'go', 'done', { items: byWanted({ kind: kind('TIMED') }) }), effect('tmp:q', 'go', 'done', { items: byWanted({ until: int(5) }) }), itemRows(rows)])
		expect(await problems(both.engine)).toEqual([])
		// 只改了看的欄位：條件成立的那一筆沒有 until。
		const half = await workspace([...base, effect('tmp:r', 'go', 'done', { items: byWanted({ kind: kind('TIMED') }) }), itemRows(rows)])
		expect((await problems(half.engine)).map(([, code]) => code)).toEqual(expect.arrayContaining(['effect.value_absent', 'example.not_evaluable']))
		const added = await workspace([...base, effect('tmp:r', 'go', 'done', { items: edit({ add: [{ record: { id: { noun: 'wanted' }, kind: kind('PLAIN'), until: { absent: true } } }] }) })])
		expect(await problems(added.engine)).toEqual([])
	})

	it('blocks two effects that add to an ordered list, and one that replaces what another edits', async () => {
		const order = await two(edit({ add: [newItem(int(7))] }), edit({ add: [newItem(int(8))] }), [], ordered)
		expect(await problems(order.engine)).toContainEqual(['error', 'effect.add_order_unknown'])
		const whole = await workspace([...BASE, effect('tmp:r', 'go', 'done', { items: { formula: 'all' } }, { formulas: { all: { type: { noun: 'items' }, expression: { op: 'collect', list: 'items' } } } }), effect('tmp:q', 'go', 'done', { items: removeWanted })])
		expect(await problems(whole.engine)).toContainEqual(['error', 'effect.replace_and_edit'])
		// 只有一個新增時順序是知道的。
		const single = await two(edit({ add: [newItem(int(7))] }), removeWanted, [], ordered)
		expect((await problems(single.engine)).filter(([level]) => level === 'error')).toEqual([])
	})
})

describe('conclusions (acceptance 4)', () => {
	const noWanted = { op: 'not', args: [{ op: 'exists', list: 'items', as: 'x', holds: isWanted('x') }] }
	const hasWanted = { op: 'exists', list: 'items', as: 'x', holds: isWanted('x') }

	it('proves an invariant the edit keeps, and finds and replays a counterexample of one it breaks', async () => {
		const good = await workspace([...BASE, effect('tmp:r', 'go', 'done', { items: removeWanted }), invariant('tmp:good', 'go', 'done', { op: 'forall', list: 'items', as: 'x', holds: cmp('gte', of('x', 'size'), int(2)) })])
		expect((await invariantVerdict(good.engine, good.ids['tmp:good']!)).verdict).toMatchObject({ status: 'proved' })
		const bad = await workspace([...BASE, effect('tmp:r', 'go', 'done', { items: edit({ add: [newItem()] }) }), invariant('tmp:bad', 'go', 'done', { op: 'forall', list: 'items', as: 'x', holds: cmp('gte', of('x', 'size'), int(2)) })])
		const { verdict } = await invariantVerdict(bad.engine, bad.ids['tmp:bad']!)
		expect(verdict.status).toBe('counterexample')
		expect(await replayed(bad.engine, 'anchor.effect_breaks_invariant')).toBe('broken')
		expect(await problems(bad.engine)).toContainEqual(['knownContradiction', 'anchor.effect_breaks_invariant'])
	})

	it('merges the edits of two Rules before checking the invariant', async () => {
		const none = eq({ op: 'count', list: 'items', as: 'x', where: cmp('gte', of('x', 'size'), int(5)) }, int(0))
		const removeOver = edit({ remove: { as: 'x', where: cmp('gte', of('x', 'size'), int(5)) } })
		const { engine, ids } = await workspace([...BASE, effect('tmp:r', 'go', 'done', { items: removeOver }), effect('tmp:q', 'go', 'done', { items: edit({ add: [{ record: { id: { noun: 'wanted' }, size: int(7), level: { absent: true } } }] }) }), invariant('tmp:none', 'go', 'done', none)])
		expect((await invariantVerdict(engine, ids['tmp:none']!)).verdict.status).toBe('counterexample')
	})

	it('never says proved when no input reaches the check', async () => {
		// 操作前 wanted 一定在 items 裡，而且 links 一定指到它；移除之後每一組輸入都指不到，全部不算數。
		const linked = { op: 'exists', list: 'links', as: 'l', holds: eq(of('l', 'to'), { noun: 'wanted' }) }
		const both = { op: 'all', args: [linked, { op: 'any', args: [hasWanted, noWanted] }] }
		const always = await workspace([...BASE, effect('tmp:r', 'go', 'done', { items: removeWanted }), invariant('tmp:always', 'go', 'done', both)])
		const { verdict } = await invariantVerdict(always.engine, always.ids['tmp:always']!)
		expect(verdict).toMatchObject({ status: 'incomplete', reason: expect.stringContaining('no input was found that the check applies to') })
		expect(await problems(always.engine)).toContainEqual(['checkIncomplete', 'anchor.invariant_proof_incomplete'])
	})

	it('does not call an invariant checked when the inputs that break it are left out by a ref of another changed list', async () => {
		// 移除被指到的筆，同一個結果也清掉 links。Predicate 沒有讀 links，所以證的時候 links 照舊：每個會讓清單變空的輸入都因為 ref 指不到而被捨棄。
		const pointed = { op: 'exists', list: 'links', as: 'l', holds: eq(of('l', 'to'), of('x', 'id')) }
		const { engine, ids } = await workspace([
			...BASE.slice(0, 4), operation('go', [outcome('done', ['items', 'links'])], ['wanted']),
			effect('tmp:r', 'go', 'done', { items: edit({ remove: { as: 'x', where: pointed } }), links: edit({ remove: { as: 'l', where: cmp('gte', of('l', 'to'), of('l', 'to')) } }) }),
			invariant('tmp:some', 'go', 'done', cmp('gte', { op: 'count', list: 'items' }, int(1))),
		])
		const { verdict } = await invariantVerdict(engine, ids['tmp:some']!)
		expect(verdict).toMatchObject({ status: 'incomplete', reason: expect.stringContaining('the outcome also changes links') })
	})

	it('reports a value that is not given in where, set and add, and in the formula that replaces the list (D498)', async () => {
		const level = (name: string) => cmp('gt', of(name, 'level'), int(1))
		const values = async (set: unknown, expression: Json = {}) => {
			const { engine, ids } = await workspace([...BASE, noun('note', { type: 'integer', min: '0', max: '9', optional: true }), effect('tmp:r', 'go', 'done', { items: set }, expression)])
			const index = await indexOf(engine)
			const world = indexWorld(index)
			return (await checkEffectValues(world, effectValueSubjects(world, ids['tmp:r']!)[0]!, indexLifecycleResolver(index))).verdict.status
		}
		expect(await values(edit({ remove: { as: 'x', where: level('x') } }))).toBe('counterexample')
		expect(await values(edit({ change: { as: 'x', where: level('x'), set: { size: int(0) } } }))).toBe('counterexample')
		// `set` 沒有東西要問時，`where` 還是要問。
		expect(await values(edit({ change: { as: 'x', where: level('x'), set: { level: { absent: true } } } }))).toBe('counterexample')
		expect(await values(edit({ change: { as: 'x', set: { size: of('x', 'level') } } }))).toBe('counterexample')
		expect(await values(edit({ add: [{ record: { id: { noun: 'wanted' }, size: { noun: 'note' }, level: { absent: true } } }] }))).toBe('counterexample')
		expect(await values(edit({ add: [{ record: { id: { noun: 'wanted' }, size: int(1), level: { noun: 'note' } } }] }))).toBe('proved')
		const all = (size: unknown) => ({ formulas: { all: { type: { noun: 'items' }, expression: { op: 'collect', list: 'items', as: 'x', of: { record: { id: of('x', 'id'), size, level: of('x', 'level') } } } } } })
		expect(await values({ formula: 'all' }, all(of('x', 'level')))).toBe('counterexample')
		expect(await values({ formula: 'all' }, all(of('x', 'size')))).toBe('proved')
		// 移除之後才改：被移除的筆不求。
		const lacks = { op: 'not', args: [{ op: 'isPresent', args: [of('x', 'level')] }] }
		expect(await values(edit({ remove: { as: 'x', where: lacks }, change: { as: 'x', set: { size: of('x', 'level') } } }))).toBe('proved')
	})
})

describe('returned lists (acceptance 5)', () => {
	const REPORT = { type: 'list', maxItems: 3, fields: [field('id', { type: 'integer' })] }
	const returning = [...BASE.slice(0, 4), noun('report', REPORT), operation('go', [outcome('done', [], { returns: ['report'] })], ['wanted'])]
	const listed = { formulas: { listed: { type: { noun: 'report' }, expression: { op: 'collect', list: 'items', as: 'x', where: cmp('gt', of('x', 'size'), int(1)), of: { record: { id: of('x', 'id') } } } } } }

	it('returns a list computed by a list formula, and refuses edit on it', async () => {
		const { engine, ids } = await workspace([...returning, effect('tmp:r', 'go', 'done', { report: { formula: 'listed' } }, listed), scenario('go', ['items'], ['report'], [{ values: { items: [item(1, 5), item(2, 0)] }, expect: { 'after.report': [{ id: '1' }] } }], false)])
		expect(await problems(engine)).toEqual([])
		expect(await actual(engine, ids['tmp:s']!, 'after.report')).toEqual([[{ id: '1' }]])
		const edited = await workspace([...returning, effect('tmp:r', 'go', 'done', { report: edit({ add: [{ record: { id: { noun: 'wanted' } } }] }) })])
		const refused = (await found(edited.engine)).filter(entry => entry.code === 'effect.reads_returned_noun')
		expect(refused.map(entry => entry.level)).toEqual(['error'])
		expect(refused[0]!.message).toContain('Set the whole list to a list formula ({ formula: <name> }) instead')
	})
})

describe('showing the effects (acceptance 7)', () => {
	it('writes the three parts of an edit, a map, a whole list and a scalar as text', async () => {
		const all = { formulas: { rest: { title: '留下的', type: { noun: 'items' }, expression: { op: 'collect', list: 'items' } } } }
		const three = edit({ remove: { as: 'gone', where: isWanted('gone') }, change: { as: 'x', where: cmp('gt', of('x', 'size'), int(5)), set: { size: { noun: 'wanted' } } }, add: [newItem()] })
		const { engine, ids } = await workspace([
			...BASE.slice(0, 4),
			operation('go', [outcome('done', ['items', 'wanted']), outcome('reset', ['items']), outcome('lifted', ['items'])]),
			rule('tmp:r', {
				anchors: ['done', 'reset', 'lifted'].map(key => ({ operationId: 'go', kind: 'effect', outcome: key })),
				expression: { ...all, effects: [
					{ outcome: 'done', set: { items: three, wanted: add({ noun: 'wanted' }, int(1)) } },
					{ outcome: 'reset', set: { items: { formula: 'rest' } } },
					{ outcome: 'lifted', set: { items: { op: 'map', set: { size: int(0) } } } },
				] },
			}),
		])
		const world = indexWorld(await indexOf(engine))
		const views = ruleEffectViews(world, ids['tmp:r']!)
		const named = (key: string) => ({ id: ids[`tmp:${key}`], key, title: `${key} 的名稱` })
		expect(views.map(view => view.sets)).toEqual([
			[
				{ noun: named('items'), kind: 'items', remove: 'gone.id = wanted 的名稱', change: { where: 'x.size > 5', set: [{ field: 'size', text: 'wanted 的名稱' }] }, add: [[{ field: 'id', text: 'wanted 的名稱' }, { field: 'size', text: '1' }, { field: 'level', text: 'no value' }]] },
				{ noun: named('wanted'), kind: 'value', text: '(wanted 的名稱 + 1)' },
			],
			[{ noun: named('items'), kind: 'whole', text: '留下的' }],
			[{ noun: named('items'), kind: 'items', change: { set: [{ field: 'size', text: '0' }] } }],
		])
		expect(operationEffectViews(world, ids['tmp:go']!)).toEqual(views)
	})
})

describe('the examples of the design (acceptance 6; §17)', () => {
	const TEXT = { type: 'text' }

	it('shopping cart (e-commerce 11): changes the first matching line or adds one', async () => {
		const same = eq(of('line', 'sku'), { noun: 'updateSku' })
		const inCart = { op: 'exists', list: 'cart', as: 'line', holds: same }
		const operations = (extra: readonly SemanticOperation[]) => [
			noun('cart', { type: 'list', ordered: true, maxItems: 4, fields: [field('sku', TEXT), field('quantity', { type: 'integer', min: '1' })] }),
			noun('updateSku', TEXT),
			noun('updateQuantity', { type: 'integer', min: '1' }),
			FEATURE,
			operation('updateCart', [outcome('changed', ['cart']), outcome('added', ['cart'])], ['updateSku', 'updateQuantity']),
			rule('tmp:t', { anchors: [{ operationId: 'updateCart', kind: 'condition' }], expression: { predicates: { skuInCart: { predicate: inCart } } }, decisionTable: { key: 'updateOrAdd', inputs: ['skuInCart'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'inCart', when: { skuInCart: true }, then: { result: 'changed' } }, { key: 'notInCart', when: { skuInCart: false }, then: { result: 'added' } }] } }),
			rule('tmp:r', { anchors: [{ operationId: 'updateCart', kind: 'effect', outcome: 'changed' }, { operationId: 'updateCart', kind: 'effect', outcome: 'added' }], expression: {
				formulas: { firstMatch: { type: { type: 'integer', min: '1', optional: true }, expression: { op: 'collect', list: 'cart', as: 'line', where: same, first: true, of: { position: 'line' } } } },
				effects: [
					{ outcome: 'changed', set: { cart: edit({ change: { as: 'line', where: eq({ position: 'line' }, { formula: 'firstMatch' }), set: { quantity: { noun: 'updateQuantity' } } } }) } },
					{ outcome: 'added', set: { cart: edit({ add: [{ record: { sku: { noun: 'updateSku' }, quantity: { noun: 'updateQuantity' } } }] }) } },
				],
			} }),
			...extra,
		] as SemanticOperation[]
		const line = (sku: string, quantity: number) => ({ sku, quantity: String(quantity) })
		const { engine, ids } = await workspace(operations([
			scenario('updateCart', ['cart', 'updateSku', 'updateQuantity'], ['cart'], [
				{ values: { cart: [line('mug', 1), line('pen', 2), line('mug', 3)], updateSku: 'mug', updateQuantity: '5' }, expect: { 'outcome': 'changed', 'after.cart': [line('mug', 5), line('pen', 2), line('mug', 3)] } },
				{ values: { cart: [line('pen', 2)], updateSku: 'mug', updateQuantity: '1' }, expect: { 'outcome': 'added', 'after.cart': [line('pen', 2), line('mug', 1)] } },
			]),
			invariant('tmp:notEmpty', 'updateCart', 'added', cmp('gte', { op: 'count', list: 'cart' }, int(0))),
			invariant('tmp:noOther', 'updateCart', 'added', { op: 'forall', list: 'cart', as: 'line', holds: { op: 'not', args: [same] } }),
		]))
		expect(await statuses(engine, ids['tmp:s']!)).toEqual([{ 'outcome': 'consistent', 'after.cart': 'consistent' }, { 'outcome': 'consistent', 'after.cart': 'consistent' }])
		expect((await invariantVerdict(engine, ids['tmp:notEmpty']!)).verdict).toMatchObject({ status: 'proved' })
		// 放錯的主張：新增之後購物車一定有那個商品。
		expect((await invariantVerdict(engine, ids['tmp:noOther']!)).verdict.status).toBe('counterexample')
	})

	it('stock (e-commerce 12): gives back what the checkout held and removes the held lines', async () => {
		const mine = eq(of('held', 'checkout'), { noun: 'expiredCheckout' })
		const { engine, ids } = await workspace([
			noun('stock', { type: 'list', identity: 'sku', maxItems: 3, fields: [field('sku', TEXT), field('onHand', { type: 'integer', min: '0' })] }),
			noun('reserved', { type: 'list', maxItems: 3, fields: [field('checkout', TEXT), field('sku', { type: 'ref', list: 'tmp:stock' }), field('quantity', { type: 'integer', min: '1' })] }),
			noun('expiredCheckout', TEXT),
			FEATURE,
			operation('expireCheckout', [outcome('expired', ['stock', 'reserved'])], ['expiredCheckout']),
			effect('tmp:r', 'expireCheckout', 'expired', {
				stock: edit({ change: { as: 'item', set: { onHand: add(of('item', 'onHand'), { op: 'sum', list: 'reserved', as: 'held', where: { op: 'all', args: [mine, eq(of('held', 'sku'), of('item', 'sku'))] }, of: of('held', 'quantity') }) } } }),
				reserved: edit({ remove: { as: 'held', where: mine } }),
			}),
			scenario('expireCheckout', ['stock', 'reserved', 'expiredCheckout'], ['stock', 'reserved'], [{
				values: { stock: [{ sku: 'mug', onHand: '0' }, { sku: 'pen', onHand: '7' }], reserved: [{ checkout: 'c1', sku: 'mug', quantity: '2' }, { checkout: 'c1', sku: 'mug', quantity: '1' }, { checkout: 'c2', sku: 'mug', quantity: '9' }], expiredCheckout: 'c1' },
				expect: { 'outcome': 'expired', 'after.stock': [{ sku: 'mug', onHand: '3' }, { sku: 'pen', onHand: '7' }], 'after.reserved': [{ checkout: 'c2', sku: 'mug', quantity: '9' }] },
			}]),
			invariant('tmp:heldLeft', 'expireCheckout', 'expired', { op: 'forall', list: 'reserved', as: 'held', holds: cmp('gte', of('held', 'quantity'), int(2)) }),
			invariant('tmp:smallStock', 'expireCheckout', 'expired', { op: 'forall', list: 'stock', as: 'item', holds: cmp('lte', of('item', 'onHand'), int(5)) }),
		])
		expect(await statuses(engine, ids['tmp:s']!)).toEqual([{ 'outcome': 'consistent', 'after.stock': 'consistent', 'after.reserved': 'consistent' }])
		expect((await invariantVerdict(engine, ids['tmp:heldLeft']!)).verdict.status).toBe('proved')
		expect((await invariantVerdict(engine, ids['tmp:smallStock']!)).verdict.status).toBe('counterexample')
	})

	it('access list (collaboration 26): grants a new user, revokes one', async () => {
		const user = (name: string) => eq(of('e', 'user'), { noun: name })
		const isNew = { op: 'not', args: [{ op: 'exists', list: 'acl', as: 'e', holds: user('grantee') }] }
		const next = add({ noun: 'aclVersion' }, int(1))
		const { engine, ids } = await workspace([
			noun('acl', { type: 'list', identity: 'user', maxItems: 3, fields: [field('user', TEXT), field('role', { type: 'enum', values: ['READER', 'WRITER'] })] }),
			noun('aclVersion', { type: 'integer', min: '0' }),
			noun('grantee', TEXT),
			noun('revokee', TEXT),
			FEATURE,
			operation('grantAccess', [outcome('alreadyGranted', [], { kind: 'failure' }), outcome('granted', ['acl', 'aclVersion'])], ['grantee']),
			operation('revokeAccess', [outcome('revoked', ['acl', 'aclVersion'])], ['revokee']),
			rule('tmp:c', { anchors: [{ operationId: 'grantAccess', kind: 'condition', outcome: 'alreadyGranted', predicate: 'granteeIsNew' }], expression: { predicates: { granteeIsNew: { predicate: isNew } } } }),
			rule('tmp:r', { anchors: [{ operationId: 'grantAccess', kind: 'effect', outcome: 'granted' }, { operationId: 'revokeAccess', kind: 'effect', outcome: 'revoked' }], expression: { effects: [
				{ outcome: 'granted', set: { acl: edit({ add: [{ record: { user: { noun: 'grantee' }, role: { literal: { type: 'enum', value: 'READER' } } } }] }), aclVersion: next } },
				{ outcome: 'revoked', set: { acl: edit({ remove: { as: 'e', where: user('revokee') } }), aclVersion: next } },
			] } }),
			scenario('revokeAccess', ['acl', 'aclVersion', 'revokee'], ['acl', 'aclVersion'], [{ values: { acl: [{ user: 'ann', role: 'WRITER' }], aclVersion: '4', revokee: 'ann' }, expect: { 'outcome': 'revoked', 'after.acl': [], 'after.aclVersion': '5' } }]),
			// 對的：移除之後沒有人有寫入以外的權限變多；錯的：新增的人是 READER，所以不會全部都是 WRITER。
			invariant('tmp:revokedAllWriters', 'revokeAccess', 'revoked', { op: 'forall', list: 'acl', as: 'e', holds: eq(of('e', 'role'), { literal: { type: 'enum', value: 'WRITER' } }) }),
			invariant('tmp:grantedAllWriters', 'grantAccess', 'granted', { op: 'forall', list: 'acl', as: 'e', holds: eq(of('e', 'role'), { literal: { type: 'enum', value: 'WRITER' } }) }),
		])
		expect(await statuses(engine, ids['tmp:s']!)).toEqual([{ 'outcome': 'consistent', 'after.acl': 'consistent', 'after.aclVersion': 'consistent' }])
		expect((await invariantVerdict(engine, ids['tmp:revokedAllWriters']!)).verdict.status).toBe('proved')
		expect((await invariantVerdict(engine, ids['tmp:grantedAllWriters']!)).verdict.status).toBe('counterexample')
	})

	it('versions (collaboration 84): keeps the newest ones and adds the new one', async () => {
		const withinLimit = cmp('lte', { op: 'count', list: 'versions' }, { noun: 'versionLimit' })
		const newest = { op: 'forall', list: 'versions', as: 'v', holds: cmp('gt', { noun: 'newNumber' }, of('v', 'number')) }
		const at = '2026-01-03T00:00:00Z'
		const version = (number: number, savedAt = at) => ({ number: String(number), savedAt })
		const notKept = { op: 'not', args: [{ op: 'exists', list: { formula: 'keptVersions' }, as: 'kept', holds: eq(of('kept', 'number'), of('old', 'number')) }] }
		const { engine, ids } = await workspace([
			noun('versions', { type: 'list', identity: 'number', maxItems: 4, fields: [field('number', { type: 'integer', min: '1' }), field('savedAt', { type: 'instant' })] }),
			noun('versionLimit', { type: 'integer', min: '1' }),
			noun('versionLifetime', { type: 'duration' }),
			noun('newNumber', { type: 'integer', min: '1' }),
			noun('now', { type: 'instant' }),
			FEATURE,
			operation('saveVersion', [outcome('tooOld', [], { kind: 'failure' }), outcome('saved', ['versions'])], ['now', 'newNumber']),
			operation('purgeOldVersions', [outcome('purged', ['versions'])], ['now']),
			// `choices` 還沒有：`newNumber` 是 param，「比每一版都大」寫成條件。
			rule('tmp:c', { anchors: [{ operationId: 'saveVersion', kind: 'condition', outcome: 'tooOld', predicate: 'numberIsNewest' }], expression: { predicates: { numberIsNewest: { predicate: newest } } } }),
			effect('tmp:r', 'saveVersion', 'saved', { versions: edit({ remove: { as: 'old', where: notKept }, add: [{ record: { number: { noun: 'newNumber' }, savedAt: { noun: 'now' } } }] }) }, { formulas: { keptVersions: { type: { noun: 'versions' }, expression: { op: 'collect', list: 'versions', as: 'v', orderBy: [{ by: of('v', 'number'), direction: 'desc' }], limit: { op: 'sub', args: [{ noun: 'versionLimit' }, int(1)] } } } } }),
			effect('tmp:p', 'purgeOldVersions', 'purged', { versions: edit({ remove: { as: 'old', where: cmp('gt', { op: 'sub', args: [{ noun: 'now' }, of('old', 'savedAt')] }, { noun: 'versionLifetime' }) } }) }),
			scenario('saveVersion', ['versions', 'versionLimit', 'newNumber', 'now'], ['versions'], [{ values: { versions: [version(1), version(2), version(3)], versionLimit: '3', newNumber: '4', now: at }, expect: { 'outcome': 'saved', 'after.versions': [version(2), version(3), version(4)] } }]),
			rule('tmp:inv', { anchors: [{ operationId: 'saveVersion', kind: 'invariant', outcome: 'saved', predicate: 'versionsWithinLimit' }], expression: { predicates: { versionsWithinLimit: { predicate: withinLimit } } } }),
			invariant('tmp:below', 'saveVersion', 'saved', cmp('lt', { op: 'count', list: 'versions' }, { noun: 'versionLimit' })),
			invariant('tmp:purgedStays', 'purgeOldVersions', 'purged', withinLimit),
		])
		expect(await statuses(engine, ids['tmp:s']!)).toEqual([{ 'outcome': 'consistent', 'after.versions': 'consistent' }])
		expect((await invariantVerdict(engine, ids['tmp:purgedStays']!)).verdict.status).toBe('proved')
		// 取前幾筆的上限讀名詞，證不出來時是抽樣，不能是反例或證錯。
		expect(['proved', 'sampled']).toContain((await invariantVerdict(engine, ids['tmp:inv']!)).verdict.status)
		expect((await invariantVerdict(engine, ids['tmp:below']!)).verdict.status).toBe('counterexample')
	})

	it('folded view (buildFoldedView), one level only: returns one item for each state', async () => {
		const into = { op: 'coalesce', args: [of('s', 'foldsInto'), of('s', 'id')] }
		const view = { type: { noun: 'foldedView' }, expression: { op: 'collect', list: 'states', as: 's', of: { record: { state: of('s', 'id'), shownAs: into } } } }
		const state = (id: string, foldsInto?: string) => ({ id, ...(foldsInto === undefined ? {} : { foldsInto }) })
		const shown = (from: string, to: string) => ({ state: from, shownAs: to })
		const { engine, ids } = await workspace([
			noun('states', { type: 'list', identity: 'id', maxItems: 3, fields: [field('id', { type: 'text' }), field('foldsInto', { type: 'text', optional: true })] }),
			noun('foldedView', { type: 'list', identity: 'state', maxItems: 3, fields: [field('state', { type: 'text' }), field('shownAs', { type: 'text' })] }),
			FEATURE,
			operation('buildFoldedView', [outcome('built', [], { returns: ['foldedView'] })]),
			effect('tmp:r', 'buildFoldedView', 'built', { foldedView: { formula: 'folded' } }, { formulas: { folded: view } }),
			scenario('buildFoldedView', ['states'], ['foldedView'], [
				{ values: { states: [state('a', 'b'), state('b')] }, expect: { 'after.foldedView': [shown('a', 'b'), shown('b', 'b')] } },
				// 設計的例子要的是 a 顯示成 c；只併一層時是 b，所以這裡還要 `walk`。
				{ values: { states: [state('a', 'b'), state('b', 'c'), state('c')] }, expect: { 'after.foldedView': [shown('a', 'b'), shown('b', 'c'), shown('c', 'c')] } },
			], false),
			invariant('tmp:sameCount', 'buildFoldedView', 'built', eq({ op: 'count', list: 'foldedView' }, { op: 'count', list: 'states' })),
			invariant('tmp:neverEmpty', 'buildFoldedView', 'built', cmp('gt', { op: 'count', list: 'foldedView' }, int(0))),
		])
		expect(await statuses(engine, ids['tmp:s']!)).toEqual([{ 'after.foldedView': 'consistent' }, { 'after.foldedView': 'consistent' }])
		expect((await invariantVerdict(engine, ids['tmp:sameCount']!)).verdict.status).toBe('proved')
		expect((await invariantVerdict(engine, ids['tmp:neverEmpty']!)).verdict.status).toBe('counterexample')
	})
})
