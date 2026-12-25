import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge } from '../src/platform/derived-index/validate'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { expandHandoffScope } from '../src/platform/handoff/expansion'
import { pinHandoff } from '../src/platform/handoff/pinned'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { prepareEvaluation } from '../src/platform/semantic/expression-compile'
import { evaluateInIndex, ruleDefinitionViews, rulePropertyViews } from '../src/platform/semantic/expression-reads'
import { exportGherkin } from '../src/platform/semantic/gherkin'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { NOUN_TYPE_INVALID } from '../src/platform/semantic/noun-type'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { CHECK_LIMITS_DEFAULT, setCheckLimits } from '../src/platform/semantic/check-limits'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusal, stored, validate, write } from './support/expressions'
import { softDelete } from './support/semantic'

// 驗收依據（建模擴充第 3 步「ref 和量詞」，docs/plan/phase-1.md 第 3 項；11 §2「識別欄位和 ref」〔共識：D467、D487〕，19 §4，21 §4 的分級〔共識：D472〕，
// 21 §5 的依賴圖〔共識：D468〕）：
// (1) list 可以宣告識別欄位 `identity`（text、integer、enum）；欄位可以是 `{ type: "ref", list }`。形狀寫錯是 A 級（寫入拒絕）；`list` 指錯是 B 級
//     （validate 擋 merge），指到已刪除的 list 名詞只警告（D110）。MCP 寫 key、`tmp:` 代號或 ID，存 ID。
// (2) 運算 `forall`、`exists`、`count(list, where)`、`unionOver`、`intersectOver`，`{ field, follow }` 沿 ref 讀；存 ID，key 檢視寫 key（D466、D467）。
// (3) 範例資料單獨存在時只檢查識別值重複和指向自己的 ref；例子列對同一列給的目標 list 檢查 ref，沒有給目標時不檢查；錯誤是 B 級，訊息寫出是哪一種（D487 (1)）。
// (4) ref 到目標 list 是依賴圖的邊：Impact、交接展開沿著走，只看幾個資源的驗證和整個 Workspace 相同（D468 (3)、D362、D486）。
// (5) 證據層級：list 在證明上限內到 proved，沒有 maxItems 時是抽樣（D467 (3)）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	setCheckLimits(undefined)
})

const newId = createUuidV7Generator()
const noun = (key: string, type?: unknown) => ({ key, title: `${key} 的名稱`, definition: `${key} 的定義。`, ...(type === undefined ? {} : { type }) })
const integer = (value: string) => ({ literal: { type: 'integer', value } })

/** App（識別是 key）、View（識別是 id，ref 到 App）、Widget（ref 到 View），以及一條讀它們的 Rule。 */
const NOUNS: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'noun', alias: 'tmp:apps', data: noun('apps', { type: 'list', maxItems: 3, identity: 'key', fields: [
		{ key: 'key', type: { type: 'text' } },
		{ key: 'designSystem', type: { type: 'enum', values: ['MATERIAL', 'CUSTOM'] } },
		{ key: 'budget', type: { type: 'integer', min: '0', max: '100' } },
	] }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:views', data: noun('views', { type: 'list', maxItems: 3, identity: 'id', fields: [
		{ key: 'id', type: { type: 'integer', min: '1', max: '50' } },
		{ key: 'app', type: { type: 'ref', list: 'apps' } },
	] }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:widgets', data: noun('widgets', { type: 'list', maxItems: 3, fields: [
		{ key: 'view', type: { type: 'ref', list: 'tmp:views' } },
		{ key: 'size', type: { type: 'integer', min: '0', max: '9' } },
	] }) },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '畫面', summary: '畫面和元件。' } },
]

const RULE: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '元件都用 Material。', expression: {
	formulas: {
		bigWidgets: { title: '大的元件', type: { type: 'integer', min: '0' }, expression: { op: 'count', list: 'widgets', where: { op: 'gt', args: [{ field: 'size' }, integer('5')] } } },
		totalBudget: { title: '預算', type: { type: 'integer' }, expression: { op: 'sum', list: 'widgets', of: { field: 'view', follow: ['app', 'budget'] } } },
	},
	predicates: {
		allMaterial: { title: '都用 Material', predicate: { op: 'forall', list: 'widgets', holds: { op: 'eq', args: [{ field: 'view', follow: ['app', 'designSystem'] }, { literal: { type: 'enum', value: 'MATERIAL' } }] } } },
		anyBig: { title: '有大的', predicate: { op: 'exists', list: 'widgets', holds: { op: 'gt', args: [{ field: 'size' }, integer('5')] } } },
	},
} } }

async function workspace(extra: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...NOUNS, RULE, ...extra])
	return { engine, ids: result.aliases }
}

type StoredList = { identity?: string; fields: { id: string; key: string; type: { type: string; list?: string; values?: { id: string; value: string }[] } }[] }
const fieldId = (type: unknown, key: string) => (type as StoredList).fields.find(field => field.key === key)!.id
const codes = (list: readonly ValidationDiagnostic[], prefix: string) => list.filter(item => item.code.startsWith(prefix)).map(item => [item.level, item.code, item.path] as const)

const apps = [{ key: 'shop', designSystem: 'MATERIAL', budget: '10' }, { key: 'admin', designSystem: 'CUSTOM', budget: '20' }]
const views = [{ id: '1', app: 'shop' }, { id: '2', app: 'admin' }]

describe('identity and ref fields (acceptance 1; 11 §2, D467 (2), D472)', () => {
	it('stores the identity as a field ID and a ref list as a noun ID, written by key, alias or ID, and reads them back', async () => {
		const { engine, ids } = await workspace()
		const appsType = await stored(engine, 'noun', ids['tmp:apps']!)
		expect((appsType.type as StoredList).identity).toBe(fieldId(appsType.type, 'key'))
		const viewsType = (await stored(engine, 'noun', ids['tmp:views']!)).type as StoredList
		expect(viewsType.fields[1]!.type).toEqual({ type: 'ref', list: ids['tmp:apps'] })
		const widgetsType = (await stored(engine, 'noun', ids['tmp:widgets']!)).type as StoredList
		expect(widgetsType.fields[0]!.type).toEqual({ type: 'ref', list: ids['tmp:views'] })
		// 讀取寫 ID；寫回同樣的內容不變。
		const read = (await readSemanticNodeById(engine, ids['tmp:views']!)).view!
		expect(read.node.data.type).toEqual(viewsType)
		// 由名詞產生的 JSON Schema：識別欄位和 ref 的標注，ref 的值是對方識別欄位的寫法（D358）。
		expect((read.noun as unknown as { jsonSchema: JsonObject }).jsonSchema).toMatchObject({
			'type': 'array', 'x-bedrock-identity': 'id',
			'items': { properties: { app: { 'type': 'string', 'x-bedrock-ref': 'apps' }, id: { type: 'string' } } },
		})
	})

	it('refuses a malformed identity or ref (A) and a ref list key that names no live noun', async () => {
		const { engine, ids } = await workspace()
		const list = (type: unknown) => [{ op: 'create', kind: 'noun', data: noun('bad', type) }] as SemanticOperation[]
		expect(await refusal(write(engine, list({ type: 'list', identity: 'nope', fields: [{ key: 'a', type: { type: 'text' } }] })))).toEqual([[NOUN_TYPE_INVALID, '/operations/0/data/type/identity']])
		expect(await refusal(write(engine, list({ type: 'list', fields: [{ key: 'a', type: { type: 'ref', list: ids['tmp:apps'], extra: 1 } }] })))).toEqual([[NOUN_TYPE_INVALID, '/operations/0/data/type/fields/0/type/extra']])
		expect(await refusal(write(engine, list({ type: 'ref', list: ids['tmp:apps'] })))).toEqual([[NOUN_TYPE_INVALID, '/operations/0/data/type/type']])
		expect(await refusal(write(engine, list({ type: 'list', fields: [{ key: 'a', type: { type: 'ref', list: 'noSuchList' } }] })))).toEqual([['semantic.ref_key_unresolved', '/operations/0/data/type/fields/0/type/list']])
	})

	it('reports a ref list naming nothing or something other than a list noun with an identity (B), and warns when the list is deleted (D110)', async () => {
		const { engine, ids } = await workspace()
		const plain = await write(engine, [{ op: 'create', kind: 'noun', alias: 'tmp:plain', data: noun('plainList', { type: 'list', fields: [{ key: 'x', type: { type: 'text' } }] }) }])
		const refTo = (key: string, list: string): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: noun(key, { type: 'list', fields: [{ key: 'r', type: { type: 'ref', list } }] }) })
		const second = await write(engine, [refTo('toMissing', newId()), refTo('toScalar', ids['tmp:f']!), refTo('toPlain', plain.aliases['tmp:plain']!), refTo('toRule', ids['tmp:r']!)])
		const found = await validate(engine)
		const of = (alias: string) => codes(found.filter(item => item.node === second.aliases[alias]), 'noun.ref')
		expect(of('tmp:toMissing')).toEqual([['error', 'noun.ref_missing', '/type/fields/0/type/list']])
		expect(of('tmp:toScalar')).toEqual([['error', 'noun.ref_kind', '/type/fields/0/type/list']])
		expect(of('tmp:toPlain')).toEqual([['error', 'noun.ref_kind', '/type/fields/0/type/list']])
		expect(found.find(item => item.node === second.aliases['tmp:toPlain'] && item.code === 'noun.ref_kind')?.message).toContain('has no identity')
		expect(of('tmp:toRule')).toEqual([['error', 'noun.ref_kind', '/type/fields/0/type/list']])
		expect(blocksMerge(found.filter(item => item.code.startsWith('noun.ref'))).length).toBe(4)
		// 這樣的名詞在公式裡當成沒有型別；指對的照常有型別。
		const world = indexWorld(await indexOf(engine))
		expect(world.noun(second.aliases['tmp:toPlain']!)?.type).toBeUndefined()
		expect(world.noun(ids['tmp:widgets']!)?.type).toBeDefined()
		// list 名詞刪除：指到它的 ref 只警告，型別照舊。
		await softDelete(engine, 'noun', ids['tmp:apps']!)
		const after = await validate(engine)
		expect(codes(after.filter(item => item.node === ids['tmp:views']), 'noun.ref')).toEqual([['warning', 'noun.ref_deleted', '/type/fields/1/type/list']])
		expect(indexWorld(await indexOf(engine)).noun(ids['tmp:widgets']!)?.type).toBeDefined()
	})
})

describe('an identity field of the wrong type (B; 11 §2, D467 (2), D472)', () => {
	it('accepts it on write, reports noun.identity_type, treats the list as having no identity and reports the refs to it', async () => {
		const { engine, ids } = await workspace()
		const viewsType = (await stored(engine, 'noun', ids['tmp:views']!)).type as StoredList
		const revision = (await engine.collection('noun').read(ids['tmp:views']!))!.revision
		// 識別欄位改指 ref 欄位 app（不是 text、integer、enum）：寫得進去。
		await write(engine, [{ op: 'update', id: ids['tmp:views']!, data: { ...noun('views'), type: { ...viewsType, identity: fieldId(viewsType, 'app') } } } as SemanticOperation], { [ids['tmp:views']!]: revision })
		expect(((await stored(engine, 'noun', ids['tmp:views']!)).type as StoredList).identity).toBe(fieldId(viewsType, 'app'))
		const found = await validate(engine)
		const views = found.filter(item => item.node === ids['tmp:views'])
		expect(views.filter(item => item.code === 'noun.identity_type').map(item => [item.level, item.path])).toEqual([['error', '/type/identity']])
		expect(blocksMerge(views.filter(item => item.code === 'noun.identity_type')).length).toBe(1)
		// 指向它的 ref 照既有規則報 noun.ref_kind（沒有識別欄位）。
		const ref = found.filter(item => item.node === ids['tmp:widgets'] && item.code.startsWith('noun.ref'))
		expect(ref.map(item => [item.level, item.code, item.path])).toEqual([['error', 'noun.ref_kind', '/type/fields/0/type/list']])
		expect(ref[0]!.message).toContain('has no identity')
		// views 本身照樣有型別，只是沒有識別欄位；widgets 的 ref 解析不到，當成沒有型別。
		const world = indexWorld(await indexOf(engine))
		expect(world.noun(ids['tmp:views']!)?.type).toBeDefined()
		expect(world.noun(ids['tmp:widgets']!)?.type).toBeUndefined()
		// 讀 widgets 的公式、例子表、範例資料報「沒有型別」時指回根因（ref 指的 list 有問題）。
		const note = 'a ref list or set of in it names a noun with a problem'
		expect(found.filter(item => item.node === ids['tmp:r'] && item.code === 'expression.reference_kind').every(item => item.message.includes(note))).toBe(true)
		expect(found.some(item => item.node === ids['tmp:r'] && item.code === 'expression.reference_kind')).toBe(true)
		const fixture = (await engine.collection('fixture').create({ name: '元件', noun: ids['tmp:widgets']!, value: [{ view: '1', size: '1' }] })).id
		const more = await write(engine, [{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 's', given: ['元件'], when: ['檢查'], then: ['結果'], demonstrates: [ids['tmp:r']!], examples: { inputs: ['widgets'], expects: ['anyBig'], rows: [{ title: 'a', source: 'requirement', values: { widgets: [] }, expect: { anyBig: false } }] } } }])
		const after = await validate(engine)
		expect(after.filter(item => item.file === `fixtures/${fixture}.json`).map(item => [item.code, item.message.includes(note)])).toEqual([['fixture.noun_kind', true]])
		expect(after.filter(item => item.node === more.aliases['tmp:s'] && item.code === 'example.column_kind').map(item => item.message.includes(note))).toEqual([true])
		// 識別欄位指到不存在的欄位照舊是 A 級。
		expect(await refusal(write(engine, [{ op: 'create', kind: 'noun', data: noun('bad', { type: 'list', identity: 'nope', fields: [{ key: 'a', type: { type: 'decimal', scale: 2 } }] }) }]))).toEqual([[NOUN_TYPE_INVALID, '/operations/0/data/type/identity']])
	})
})

describe('quantifiers, list counts and reading along refs (acceptance 2; 11 §2, D466, D467 (3))', () => {
	it('stores fields read along refs as IDs, reads them back by key and writes the generated text', async () => {
		const { engine, ids } = await workspace()
		const widgets = (await stored(engine, 'noun', ids['tmp:widgets']!)).type
		const viewsType = (await stored(engine, 'noun', ids['tmp:views']!)).type
		const appsType = (await stored(engine, 'noun', ids['tmp:apps']!)).type
		const rule = await stored(engine, 'rule', ids['tmp:r']!)
		const predicates = (rule.expression as { predicates: Record<string, { key: string; predicate: { list: string; holds: { args: unknown[] } } }> }).predicates
		const allMaterial = Object.values(predicates).find(item => item.key === 'allMaterial')!
		expect(allMaterial.predicate.list).toBe(ids['tmp:widgets'])
		expect(allMaterial.predicate.holds.args[0]).toEqual({ field: fieldId(widgets, 'view'), follow: [fieldId(viewsType, 'app'), fieldId(appsType, 'designSystem')] })
		const read = (await readSemanticNodeById(engine, ids['tmp:r']!)).view!
		const view = (read.node.data.expression as { predicates: Record<string, { predicate: { list: string; holds: { args: unknown[] } } }> }).predicates.allMaterial!.predicate
		expect(view.list).toBe('widgets')
		expect(view.holds.args).toEqual([{ field: 'view', follow: ['app', 'designSystem'] }, { literal: { type: 'enum', value: 'MATERIAL' } }])
		const texts = (await ruleDefinitionViews(indexWorld(await indexOf(engine)), ids['tmp:r']!)).map(item => [item.key, item.text])
		expect(texts).toEqual(expect.arrayContaining([
			['allMaterial', '都用 Material ⇔ every item of widgets 的名稱 has view.app.designSystem = MATERIAL'],
			['bigWidgets', '大的元件 = count of widgets 的名稱 where size > 5'],
		]))
		// 依賴列出沿 ref 讀到的 list（D330）。
		const dependencies = read.definitions!.find(item => item.key === 'allMaterial')!.dependencies
		expect(dependencies.transitive.map(item => item.key).sort()).toEqual(['apps', 'views', 'widgets'])
		// follow 的欄位寫錯時拒絕，位置指到那一步。
		expect(await refusal(write(engine, [{ op: 'create', kind: 'rule', data: { parent: ids['tmp:f']!, statement: 'x。', expression: { predicates: { bad: { predicate: { op: 'forall', list: 'widgets', holds: { op: 'eq', args: [{ field: 'view', follow: ['app', 'color'] }, integer('1')] } } } } } } }]))).toEqual([['semantic.expression_ref_unresolved', '/operations/0/data/expression/predicates/bad/predicate/holds/args/0/follow/1']])
	})

	it('evaluates the quantifiers and follows refs on inputs written like the JSON Schema of the nouns', async () => {
		const { engine, ids } = await workspace()
		const index = await indexOf(engine)
		const widgets = [{ view: '1', size: '7' }, { view: '2', size: '1' }]
		const evaluated = await evaluateInIndex(index, { definitions: ['allMaterial', 'anyBig', 'bigWidgets', 'totalBudget'], inputs: { apps, views, widgets } })
		expect(evaluated.diagnostics ?? []).toEqual([])
		expect(evaluated.results.map(item => [item.name, 'value' in item ? item.value : undefined])).toEqual([['allMaterial', false], ['anyBig', true], ['bigWidgets', '1'], ['totalBudget', '30']])
		// 指不到的那一筆、重複的識別值：輸入不合法（試算的診斷照既有的寫法用名詞 ID）。
		const dangling = await evaluateInIndex(index, { definitions: ['allMaterial'], inputs: { apps, views, widgets: [{ view: '9', size: '1' }] } })
		expect(dangling.results).toEqual([])
		expect(dangling.diagnostics?.map(item => [item.code, item.path, item.message])).toEqual([['expression.input_invalid', `/${ids['tmp:widgets']}/0/view`, `No item of ${ids['tmp:views']} has the identity 9; a ref holds the identity of an item of its list`]])
		const duplicate = await evaluateInIndex(index, { definitions: ['allMaterial'], inputs: { apps, views: [{ id: '1', app: 'shop' }, { id: '1', app: 'admin' }], widgets: [] } })
		expect(duplicate.results).toEqual([])
		expect(duplicate.diagnostics?.length).toBe(1)
	})

	it('proves a property over bounded lists and checks it up to a size over a list without maxItems (D467 (3), D360, D496 (2))', async () => {
		// 性質：每個元件都不大時，沒有大的元件（forall 和 exists 互相否定）；要逐一列舉才證得出，不是值域推得出的。
		const property = (list: string) => ({ assume: { op: 'forall', list, holds: { op: 'lte', args: [{ field: 'size' }, integer('5')] } }, holds: { op: 'not', args: [{ op: 'exists', list, holds: { op: 'gt', args: [{ field: 'size' }, integer('5')] } }] } })
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:open', data: noun('openWidgets', { type: 'list', fields: [{ key: 'view', type: { type: 'ref', list: 'views' } }, { key: 'size', type: { type: 'integer', min: '0', max: '9' } }] }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:bounded', data: { parent: 'tmp:f', statement: '大小。', expression: { properties: { none: property('widgets') } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:unbounded', data: { parent: 'tmp:f', statement: '大小。', expression: { properties: { none: property('openWidgets') } } } },
		])
		const world = indexWorld(await indexOf(engine))
		const check = async (rule: string) => (await rulePropertyViews(world, ids[rule]!))[0]!.checks!.find(item => item.claim === 'property')!
		expect(await check('tmp:bounded')).toMatchObject({ status: 'proved', level: 'proved' })
		const unbounded = await check('tmp:unbounded')
		expect(unbounded).toMatchObject({ status: 'bounded', level: 'bounded' })
		expect(unbounded.size).toBeGreaterThan(3)
		expect(unbounded.text).toContain(`With at most ${unbounded.size} item(s) in each list, the property holds for every valid input that satisfies its assume. Longer lists were not finished. Not proved for longer lists (a list it reads has no maxItems, so no proof limit covers it). Random sampling, which takes mostly short lists, found no counterexample either: the property held on`)
	})

	it('does not count a size that cannot reach the limit the claim compares with, and says so (D496 (2), logic-extension §1.3)', async () => {
		// 名額至少 60：查得完的筆數碰不到，不能說查過了。
		const full = (min: string) => ({ holds: { op: 'any', args: [{ op: 'lte', args: [{ op: 'count', list: 'openWidgets', where: { op: 'gt', args: [{ field: 'size' }, integer('5')] } }, { noun: `seats${min}` }] }, { op: 'gt', args: [{ op: 'count', list: 'openWidgets' }, { noun: `seats${min}` }] }] } })
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:open', data: noun('openWidgets', { type: 'list', fields: [{ key: 'size', type: { type: 'integer', min: '0', max: '9' } }] }) },
			...['1', '60'].flatMap((min): SemanticOperation[] => [
				{ op: 'create', kind: 'noun', alias: `tmp:seats${min}`, data: noun(`seats${min}`, { type: 'integer', min, max: '99' }) },
				{ op: 'create', kind: 'rule', alias: `tmp:full${min}`, data: { parent: 'tmp:f', statement: '名額。', expression: { properties: { fits: full(min) } } } as unknown as JsonObject },
			]),
		])
		const world = indexWorld(await indexOf(engine))
		const check = async (rule: string) => (await rulePropertyViews(world, ids[rule]!))[0]!.checks!.find(item => item.claim === 'property')!
		expect(await check('tmp:full1')).toMatchObject({ status: 'bounded', level: 'bounded' })
		const far = await check('tmp:full60')
		expect(far).toMatchObject({ status: 'sampled', level: 'sampled', unreached: 'threshold' })
		expect(far.size).toBeGreaterThan(0)
		expect(far.text).toMatch(/Inputs with at most \d+ item\(s\) in each list were all checked, but none of them was found to reach one of the limits the claim compares with, so this does not count/u)
	})

	it('adds the sentence about lists to a proof over its limits only when the claim reads a list', async () => {
		// 前提說每一筆的大小不超過 5，加起來就不超過筆數的 5 倍：每一筆有沒有都要分開看，情況上限 1 時超過上限。
		const property = { assume: { op: 'forall', list: 'widgets', holds: { op: 'lte', args: [{ field: 'size' }, integer('5')] } }, holds: { op: 'lte', args: [{ op: 'sum', list: 'widgets', of: { op: 'max', args: [{ field: 'size' }, integer('3')] } }, { op: 'mul', args: [{ op: 'count', list: 'widgets' }, integer('5')] }] } }
		// 差的絕對值不是負的：要分兩個情況才證得出，情況上限 1 時超過上限。
		const low = { noun: 'low' }
		const high = { noun: 'high' }
		const scalar = { assume: { op: 'lte', args: [low, integer('100')] }, holds: { op: 'gte', args: [{ op: 'if', condition: { op: 'lte', args: [low, high] }, then: { op: 'sub', args: [high, low] }, else: { op: 'sub', args: [low, high] } }, integer('0')] } }
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:low', data: noun('low', { type: 'integer', min: '0', max: '100' }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:high', data: noun('high', { type: 'integer', min: '0', max: '100' }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:lists', data: { parent: 'tmp:f', statement: '大小。', expression: { properties: { none: property } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:scalars', data: { parent: 'tmp:f', statement: '高低。', expression: { properties: { ordered: scalar } } } },
		])
		setCheckLimits({ ...CHECK_LIMITS_DEFAULT, proofCases: 1 })
		const world = indexWorld(await indexOf(engine))
		const check = async (rule: string) => (await rulePropertyViews(world, ids[rule]!))[0]!.checks!.find(item => item.claim === 'property')!.text
		expect(await check('tmp:lists')).toContain('(the proof went over its limits; with lists, only a few items per list are within them)')
		expect(await check('tmp:scalars')).toContain('Sampled, not proved (the proof went over its limits):')
	})
})

describe('fields that do not say which item they read, and nouns computed by a definition in the per-item parts (D487 (2), D468)', () => {
	const rule = (alias: string, expression: unknown): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: 'x。', expression } as JsonObject })

	it('refuses a field that does not say which of two items it reads, and a named predicate in a per-item part, on write', async () => {
		const { engine, ids } = await workspace()
		const at = (expression: unknown) => refusal(write(engine, [{ op: 'create', kind: 'rule', data: { parent: ids['tmp:f']!, statement: 'x。', expression } as JsonObject }]))
		const size = { op: 'eq', args: [{ field: 'size' }, integer('1')] }
		// forall 裡放 exists：`size` 沒寫是哪一筆的。
		expect(await at({ predicates: { p: { predicate: { op: 'forall', list: 'views', holds: { op: 'exists', list: 'widgets', holds: size } } } } })).toEqual([['semantic.expression_invalid', '/operations/0/data/expression/predicates/p/predicate/holds/holds/args/0']])
		// 每一筆裡直接寫具名的 Predicate。
		expect(await at({ predicates: { q: { predicate: { op: 'gt', args: [{ op: 'count', list: 'widgets' }, integer('0')] } }, p: { predicate: { op: 'forall', list: 'views', holds: { predicate: 'q' } } } } })).toEqual([['semantic.expression_invalid', '/operations/0/data/expression/predicates/p/predicate/holds']])
	})

	it('records a read of the predicate itself when a per-item part reads a noun it computes (D455 trace)', async () => {
		const { engine, ids } = await workspace([rule('tmp:d', { predicates: { manyWidgets: { predicate: { op: 'gt', args: [{ op: 'count', list: 'widgets' }, integer('1')] } } } })])
		await write(engine, [{ op: 'create', kind: 'noun', data: { ...noun('many', { type: 'boolean' }), definedBy: { predicate: 'manyWidgets' } } }])
		const many = { op: 'eq', args: [{ noun: 'many' }, { literal: { type: 'boolean', value: true } }] }
		const more = await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:c', data: { parent: ids['tmp:f']!, statement: 'x。', expression: { formulas: { countedWhenMany: { type: { type: 'integer', min: '0', max: '3' }, expression: { op: 'count', list: 'widgets', where: many } } } } as unknown as JsonObject } }])
		const world = indexWorld(await indexOf(engine))
		const counted = world.definitionsOf(more.aliases['tmp:c']!)[0]!.id
		const predicate = world.definitionsOf(ids['tmp:d']!)[0]!.id
		const prepared = prepareEvaluation(world, [counted], { reads: true })
		if (!prepared.ok) throw new Error(JSON.stringify(prepared.diagnostics))
		const outcome = prepared.evaluate({ [ids['tmp:widgets']!]: [{ view: '1', size: '7' }, { view: '2', size: '1' }] })
		if (!outcome.ok) throw new Error(JSON.stringify(outcome.diagnostics))
		// 每一筆裡讀的名詞編譯成隱藏公式；讀它記成讀它換成的 Predicate，隱藏公式的名稱不出現。兩邊各自讀到的清單也列。
		const widgets = { kind: 'noun', id: ids['tmp:widgets']! }
		expect(new Set(outcome.reads)).toEqual(new Set([{ from: counted, to: { kind: 'definition', id: predicate } }, { from: counted, to: widgets }, { from: predicate, to: widgets }]))
		expect(JSON.stringify(outcome)).not.toContain('predicateNoun')
	})

	it('reads a noun computed by a predicate in every per-item part, like a noun computed by a formula', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:perm', data: noun('perm', { type: 'enum', values: ['READ', 'WRITE'] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:roles', data: noun('roles', { type: 'list', maxItems: 2, fields: [{ key: 'perms', type: { type: 'set', of: 'perm' } }] }) },
			rule('tmp:d', { formulas: { widgetCount: { type: { type: 'integer', min: '0', max: '3' }, expression: { op: 'count', list: 'widgets' } } }, predicates: { hasWidgets: { predicate: { op: 'gt', args: [{ op: 'count', list: 'widgets' }, integer('0')] } } } }),
		])
		await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:wc', data: { ...noun('wc', { type: 'integer', min: '0', max: '3' }), definedBy: { formula: 'widgetCount' } } },
			{ op: 'create', kind: 'noun', alias: 'tmp:hw', data: { ...noun('hw', { type: 'boolean' }), definedBy: { predicate: 'hasWidgets' } } },
		])
		const hw = { op: 'eq', args: [{ noun: 'hw' }, { literal: { type: 'boolean', value: true } }] }
		const wc = { op: 'gte', args: [{ noun: 'wc' }, integer('1')] }
		const perms = (condition: unknown) => ({ op: 'if', condition, then: { field: 'perms' }, else: { literal: { type: 'set', values: [] } } })
		const each = (condition: unknown, p: string) => ({
			formulas: {
				[`${p}Counted`]: { type: { type: 'integer', min: '0', max: '3' }, expression: { op: 'count', list: 'widgets', where: condition } },
				[`${p}Summed`]: { type: { type: 'integer', min: '0', max: '27' }, expression: { op: 'sum', list: 'widgets', of: { op: 'if', condition, then: { field: 'size' }, else: integer('0') } } },
				[`${p}Unioned`]: { type: { type: 'set', of: 'perm' }, expression: { op: 'unionOver', list: 'roles', of: perms(condition) } },
				[`${p}Intersected`]: { type: { type: 'set', of: 'perm' }, expression: { op: 'intersectOver', list: 'roles', of: perms(condition) } },
			},
			predicates: {
				[`${p}Every`]: { predicate: { op: 'forall', list: 'views', holds: condition } },
				[`${p}Some`]: { predicate: { op: 'exists', list: 'widgets', holds: condition } },
			},
		})
		const more = await write(engine, [rule('tmp:byPredicate', each(hw, 'byPredicate')), rule('tmp:byFormula', each(wc, 'byFormula'))].map(item => ({ ...item, data: { ...(item as { data: JsonObject }).data, parent: ids['tmp:f']! } }) as SemanticOperation))
		const found = await validate(engine)
		const errors = (alias: string) => found.filter(item => item.node === more.aliases[alias] && item.level === 'error').map(item => [item.code, item.path, item.message])
		expect(errors('tmp:byFormula')).toEqual([])
		expect(errors('tmp:byPredicate')).toEqual([])
		// 求值：widgets 有兩筆（hasWidgets 成立），每一筆都讀到 hw = true。
		const index = await indexOf(engine)
		const roles = [{ perms: ['READ'] }, { perms: ['READ', 'WRITE'] }]
		const definitions = ['Counted', 'Summed', 'Unioned', 'Intersected', 'Every', 'Some'].map(name => `byPredicate${name}`)
		const results = async (widgets: unknown) => {
			const evaluated = await evaluateInIndex(index, { definitions, inputs: { views, widgets, roles } })
			expect(evaluated.diagnostics ?? []).toEqual([])
			return Object.fromEntries(evaluated.results.map(item => [item.name, 'value' in item ? item.value : undefined]))
		}
		expect(await results([{ view: '1', size: '7' }, { view: '2', size: '1' }])).toEqual({ byPredicateCounted: '2', byPredicateSummed: '8', byPredicateUnioned: ['READ', 'WRITE'], byPredicateIntersected: ['READ'], byPredicateEvery: true, byPredicateSome: true })
		expect(await results([])).toEqual({ byPredicateCounted: '0', byPredicateSummed: '0', byPredicateUnioned: [], byPredicateIntersected: [], byPredicateEvery: false, byPredicateSome: false })
	})
})

describe('referential integrity of example data and examples rows (acceptance 3; 19 §4, D487 (1))', () => {
	it('checks only duplicate identities and refs to its own list in example data on its own', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:tree', data: noun('tree', { type: 'list', identity: 'id', fields: [{ key: 'id', type: { type: 'integer' } }, { key: 'parent', type: { type: 'ref', list: 'tree' } }] }) },
		])
		const fixture = async (name: string, nounAlias: string, value: unknown) => (await engine.collection('fixture').create({ name, noun: ids[nounAlias]!, value: value as JsonObject })).id
		const good = await fixture('好的', 'tmp:views', views)
		const duplicate = await fixture('重複', 'tmp:views', [{ id: '1', app: 'shop' }, { id: '1.0', app: 'admin' }])
		// 指向別的 list（apps）的 ref 單獨存在時不檢查。
		const otherList = await fixture('別的 list', 'tmp:views', [{ id: '1', app: 'nowhere' }])
		const selfDangling = await fixture('自己', 'tmp:tree', [{ id: '1', parent: '1' }, { id: '2', parent: '3' }])
		const found = (await validate(engine)).filter(item => item.file?.startsWith('fixtures/'))
		const of = (id: string) => found.filter(item => item.file === `fixtures/${id}.json`).map(item => [item.level, item.code, item.path, item.message])
		expect(of(good)).toEqual([])
		expect(of(otherList)).toEqual([])
		expect(of(duplicate)).toEqual([['error', 'fixture.value_mismatch', '/value/1/id', 'The identity id "1.0" of item 1 is also the identity of item 0 of views; identities are unique in a list (11 §2, D467, D487).']])
		expect(of(selfDangling)).toEqual([['error', 'fixture.value_mismatch', '/value/1/parent', 'The ref parent of item 1 of tree is "3", but no item of tree has that identity; a ref holds the identity of an item of its list (11 §2, D467, D487).']])
	})

	it('checks a ref against the target list the row gives, not when the row does not give it, and reports duplicates (B)', async () => {
		const scenario = (alias: string, inputs: readonly string[], rows: readonly JsonObject[], expects: readonly string[] = ['anyBig']): SemanticOperation => ({ op: 'create', kind: 'scenario', alias, data: {
			title: alias, given: ['元件'], when: ['檢查'], then: ['結果'], demonstrates: [rule], examples: { inputs: [...inputs], expects: [...expects], rows: rows as JsonObject[] },
		} })
		const { engine, ids } = await workspace()
		const rule = ids['tmp:r']!
		const fixture = (await engine.collection('fixture').create({ name: '元件', noun: ids['tmp:widgets']!, value: [{ view: '9', size: '1' }] })).id
		const viewFixture = (await engine.collection('fixture').create({ name: '畫面', noun: ids['tmp:views']!, value: views })).id
		const more = await write(engine, [
			// 目標沒有給：不檢查 ref。
			scenario('tmp:alone', ['widgets'], [{ title: 'a', source: 'requirement', values: { widgets: [{ view: '9', size: '7' }] }, expect: { anyBig: true } }]),
			// 目標給了：指不到的那一筆、重複的識別值都報。
			scenario('tmp:both', ['apps', 'views', 'widgets'], [
				{ title: 'ok', source: 'requirement', values: { apps, views, widgets: [{ view: '1', size: '7' }] }, expect: { anyBig: true } },
				{ title: 'dangling', source: 'requirement', values: { apps, views, widgets: [{ view: '9', size: '7' }] }, expect: { anyBig: true } },
				{ title: 'duplicate', source: 'requirement', values: { apps, views: [{ id: '1', app: 'shop' }, { id: '1', app: 'admin' }], widgets: [] }, expect: { anyBig: false } },
				{ title: 'fixture', source: 'requirement', values: { apps, views, widgets: { fixture } }, expect: { anyBig: false } },
				{ title: 'viewFixture', source: 'requirement', values: { apps, views: { fixture: viewFixture }, widgets: [{ view: '2', size: '1' }] }, expect: { anyBig: false } },
			]),
			// 沿 ref 讀時目標是要的輸入：沒給時和其他缺的輸入欄一樣算不出來（D312 第 5 點）。
			scenario('tmp:follow', ['widgets'], [{ title: 'f', source: 'requirement', values: { widgets: [{ view: '1', size: '1' }] }, expect: { allMaterial: true } }], ['allMaterial']),
			// 目標是輸入欄、這一列沒給：既有的「例子列缺欄位要的值」（B 級）。
			scenario('tmp:rowMissing', ['apps', 'views', 'widgets'], [{ title: 'm', source: 'requirement', values: { apps, widgets: [{ view: '1', size: '1' }] }, expect: { allMaterial: true } }], ['allMaterial']),
		])
		const found = await validate(engine)
		const of = (alias: string) => found.filter(item => item.node === more.aliases[alias] && item.level === 'error').map(item => [item.code, item.path.replace(/\/values\/[^/]+/u, '/values/<column>'), item.message])
		expect(of('tmp:alone')).toEqual([])
		const both = of('tmp:both')
		expect(both).toEqual([
			['example.value_invalid', '/examples/rows/1/values/<column>/0/' + fieldId((await stored(engine, 'noun', ids['tmp:widgets']!)).type, 'view'), 'The ref view of item 0 of widgets is "9", but no item of views has that identity; a ref holds the identity of an item of its list (11 §2, D467, D487).'],
			['example.value_invalid', '/examples/rows/2/values/<column>/1/' + fieldId((await stored(engine, 'noun', ids['tmp:views']!)).type, 'id'), 'The identity id "1" of item 1 is also the identity of item 0 of views; identities are unique in a list (11 §2, D467, D487).'],
			['example.value_invalid', '/examples/rows/3/values/<column>/fixture', 'The ref view of item 0 of widgets is "9", but no item of views has that identity; a ref holds the identity of an item of its list (11 §2, D467, D487).'],
		])
		expect(blocksMerge(found.filter(item => item.node === more.aliases['tmp:both'])).length).toBe(3)
		const rowMissing = found.filter(item => item.node === more.aliases['tmp:rowMissing'])
		expect(rowMissing.map(item => [item.level, item.code, item.message.split(';')[0]])).toEqual([['error', 'semantic.examples_invalid', expect.stringMatching(/^The row has no value for the input column /u)]])
		expect(blocksMerge(rowMissing).length).toBe(1)
		// 目標不是這個表的輸入欄：和閉包裡其他不是輸入欄的名詞一樣，預期算不出來（D 級的未完成，D312 第 5 點）。
		expect(found.filter(item => item.node === more.aliases['tmp:follow']).map(item => [item.code, item.message])).toEqual([['example.not_evaluable', 'The expected allMaterial cannot be computed: it reads views, apps, which are not an input column of this examples table (D312 point 5).']])
	})
})

describe('a ref to an enum identity (D358, D467 (2))', () => {
	it('stores the enum value ID in examples rows, reads it back by value and evaluates it', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:tiers', data: noun('tiers', { type: 'list', maxItems: 3, identity: 'name', fields: [{ key: 'name', type: { type: 'enum', values: ['GOLD', 'SILVER'] } }, { key: 'rate', type: { type: 'integer', min: '0', max: '9' } }] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:members', data: noun('members', { type: 'list', maxItems: 3, fields: [{ key: 'tier', type: { type: 'ref', list: 'tiers' } }] }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:rates', data: { parent: 'tmp:f', statement: '費率。', expression: { formulas: { rates: { type: { type: 'integer' }, expression: { op: 'sum', list: 'members', of: { field: 'tier', follow: ['rate'] } } } } } } },
		])
		const tiers = [{ name: 'GOLD', rate: '5' }, { name: 'SILVER', rate: '2' }]
		const scenario = (alias: string, rows: readonly JsonObject[]): SemanticOperation => ({ op: 'create', kind: 'scenario', alias, data: {
			title: '費率', given: ['會員 {{value:members}}'], when: ['計算'], then: ['費率'], demonstrates: [ids['tmp:rates']!],
			examples: { inputs: ['tiers', 'members'], expects: ['rates'], rows: rows as JsonObject[] },
		} })
		const more = await write(engine, [
			scenario('tmp:s', [{ title: 'ok', source: 'requirement', values: { tiers, members: [{ tier: 'GOLD' }, { tier: 'SILVER' }, { tier: 'GOLD' }] }, expect: { rates: '12' } }]),
			// 例子表有 error 時不做一致性檢查，所以指不到的那一列放在另一個 Scenario。
			scenario('tmp:dangling', [{ title: 'dangling', source: 'requirement', values: { tiers: [tiers[0]!], members: [{ tier: 'SILVER' }] }, expect: { rates: '2' } }]),
		])
		const tierType = (await stored(engine, 'noun', ids['tmp:tiers']!)).type as StoredList
		const enumIds = tierType.fields[0]!.type.values!
		const examples = (await stored(engine, 'scenario', more.aliases['tmp:s']!)).examples as { inputs: { id: string }[]; rows: { values: Record<string, { [key: string]: string }[]> }[] }
		const membersColumn = examples.inputs[1]!.id
		const memberField = fieldId((await stored(engine, 'noun', ids['tmp:members']!)).type, 'tier')
		expect(examples.rows[0]!.values[membersColumn]!.map(item => item[memberField])).toEqual(['GOLD', 'SILVER', 'GOLD'].map(value => enumIds.find(item => item.value === value)!.id))
		const read = (await readSemanticNodeById(engine, more.aliases['tmp:s']!)).view!
		expect((read.node.data.examples as { rows: { values: { members: unknown } }[] }).rows[0]!.values.members).toEqual([{ tier: 'GOLD' }, { tier: 'SILVER' }, { tier: 'GOLD' }])
		expect(read.examples!.rows![0]!.expects.map(item => [item.actual, item.status])).toEqual([['12', 'consistent']])
		// Gherkin 匯出：ref 寫對方識別欄位的傳輸值。
		const content = (await exportGherkin(engine, { id: ids['tmp:f']! })).files[0]!.content
		expect(content).toContain('[{"tier":"GOLD"},{"tier":"SILVER"},{"tier":"GOLD"}]')
		const found = await validate(engine)
		expect(found.filter(item => item.node === more.aliases['tmp:s'] && item.level === 'error')).toEqual([])
		expect(found.filter(item => item.node === more.aliases['tmp:dangling'] && item.level === 'error').map(item => [item.code, item.message])).toEqual([['example.value_invalid', 'The ref tier of item 0 of members is "SILVER", but no item of tiers has that identity; a ref holds the identity of an item of its list (11 §2, D467, D487).']])
	})
})

describe('the dependency graph follows refs (acceptance 4; 21 §5, D468 (3), D362, D486)', () => {
	it('affects a Rule that reads only widgets when apps changes, and validates the written files the same way as the whole Workspace', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const first = await write(engine, NOUNS)
		const second = await write(engine, [{ ...RULE, data: { ...(RULE as { data: JsonObject }).data, parent: first.aliases['tmp:f']! } } as SemanticOperation])
		// 只讀 widgets、不沿 ref 讀的公式：apps 改了也受影響（公式的依賴沿 widgets → views → apps 的型別走）；名詞之間的 `type.ref` 和 `set.of` 一樣只列直接引用的一層。
		const third = await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:sizes', data: { parent: first.aliases['tmp:f']!, statement: '大小。', expression: { formulas: { sizes: { type: { type: 'integer' }, expression: { op: 'sum', list: 'widgets', of: { field: 'size' } } } } } } }])
		const affected = computeImpact(await indexOf(engine), [first.aliases['tmp:apps']!], PRODUCT_IMPACT_POLICY).map(item => item.id)
		expect(affected).toEqual(expect.arrayContaining([first.aliases['tmp:views'], second.aliases['tmp:r'], third.aliases['tmp:sizes']]))
		const via = computeImpact(await indexOf(engine), [first.aliases['tmp:apps']!], PRODUCT_IMPACT_POLICY).find(item => item.id === third.aliases['tmp:sizes'])!.via
		expect(via.map(item => item.relation)).toEqual(['expression.dependency'])
		const files = [`semantic/nouns/${first.aliases['tmp:widgets']}.json`, `semantic/nouns/${first.aliases['tmp:views']}.json`, `semantic/rules/${second.aliases['tmp:r']}.json`, `semantic/rules/${third.aliases['tmp:sizes']}.json`]
		const full = await validate(engine)
		expect(full.filter(item => files.includes(item.file ?? '') && item.level === 'error')).toEqual([])
		for (const file of files) {
			clearFocusedCache()
			const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
			expect(focused, file).toEqual(full.filter(item => item.file === file))
		}
	})

	it('affects the example data and rows of a noun whose ref or set of reaches a changed type, as if its own type changed (D330, D333)', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:tier', data: noun('tier', { type: 'enum', values: ['GOLD', 'SILVER'] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:held', data: noun('heldTiers', { type: 'set', of: 'tier' }) },
		])
		const widgetsData = (await engine.collection('fixture').create({ name: '元件', noun: ids['tmp:widgets']!, value: [{ view: '1', size: '1' }] })).id
		const heldData = (await engine.collection('fixture').create({ name: '等級', noun: ids['tmp:held']!, value: ['GOLD'] })).id
		const more = await write(engine, [{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 's', given: ['元件'], when: ['檢查'], then: ['結果'], demonstrates: [ids['tmp:r']!], examples: { inputs: ['widgets'], expects: ['anyBig'], rows: [{ title: 'a', source: 'requirement', values: { widgets: { fixture: widgetsData } }, expect: { anyBig: false } }] } } }])
		const row = ((await stored(engine, 'scenario', more.aliases['tmp:s']!)).examples as { rows: { id: string }[] }).rows[0]!.id
		/** 改一個名詞（`change` 改它的型別或標題），回傳 Impact 列出的 [ID, relation]。 */
		const impactOf = async (id: string, change: (data: JsonObject) => JsonObject) => {
			const before = await indexOf(engine)
			const read = (await engine.collection('noun').read(id))!
			await write(engine, [{ op: 'update', id, data: change(read.data) } as SemanticOperation], { [id]: read.revision })
			const head = await indexOf(engine)
			return computeImpact(head, [id], PRODUCT_IMPACT_POLICY, new Set([id]), before).flatMap(item => item.via.map(via => [item.id, via.relation] as const))
		}
		// views 的識別欄位型別改了（integer → text）：widgets 的 ref 的值跟著變，它的範例資料和讀它的列受影響。
		const viewsChanged = await impactOf(ids['tmp:views']!, (data) => {
			const type = data.type as StoredList
			return { ...data, type: { ...type, fields: type.fields.map(field => field.key === 'id' ? { ...field, type: { type: 'text' } } : field) } } as unknown as JsonObject
		})
		expect(viewsChanged).toContainEqual([widgetsData, 'fixture.dependency'])
		expect(viewsChanged).toContainEqual([row, 'examples.dependency'])
		// 集合走同一條路徑：enum 的值改了，以集合名詞為型別的範例資料受影響。
		const tierChanged = await impactOf(ids['tmp:tier']!, data => ({ ...data, type: { ...(data.type as JsonObject), values: [...((data.type as JsonObject).values as JsonObject[]), { value: 'BRONZE' }] } }) as JsonObject)
		expect(tierChanged).toContainEqual([heldData, 'fixture.dependency'])
		// 只改說明文字不算（D330）。
		const retitled = await impactOf(ids['tmp:views']!, data => ({ ...data, title: '畫面的新名稱' }))
		expect(retitled.filter(([id]) => id === widgetsData || id === row)).toEqual([])
	})

	it('expands the lists a ref reaches into a handoff and blocks it when one is soft-deleted (D362, D486 (3))', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'rule', alias: 'tmp:scope', data: { parent: 'tmp:f', statement: '大小。', expression: { formulas: { sizes: { type: { type: 'integer' }, expression: { op: 'sum', list: 'widgets', of: { field: 'size' } } } } } } }])
		const context = async () => buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:scope']!, gitCommit: 'c', threads: async () => [] })
		const expansion = expandHandoffScope(await indexOf(engine), ids['tmp:scope']!)
		expect(expansion.definitions.map(entry => entry.id)).toEqual(expect.arrayContaining([ids['tmp:widgets'], ids['tmp:views'], ids['tmp:apps']]))
		const pinned = pinHandoff(await indexOf(engine), PRODUCT_IMPACT_POLICY, expansion, { gitCommit: '0'.repeat(40) }).resources.map(item => item.ref)
		expect(pinned).toEqual(expect.arrayContaining([ids['tmp:widgets'], ids['tmp:views'], ids['tmp:apps']]))
		await softDelete(engine, 'noun', ids['tmp:apps']!)
		const blocking = (await context()).readiness.blocking
		expect(blocking.map(entry => [entry.kind, entry.finding.code, entry.finding.node])).toContainEqual(['danglingLink', 'noun.ref_deleted', ids['tmp:views']])
	})
})
