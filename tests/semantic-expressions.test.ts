import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { canonicalJsonStringify } from '../src/domain/canonical-json'
import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge } from '../src/platform/derived-index/validate'
import { computeImpact } from '../src/platform/impact/impact'
import { semanticDiff } from '../src/platform/impact/semantic-diff'
import { definitionDependencies } from '../src/platform/semantic/expression-compile'
import { EVALUATION_CLAIM, evaluateInIndex, listNames } from '../src/platform/semantic/expression-reads'
import { clearNameCache } from '../src/platform/semantic/names'
import { createSemanticNode, readSemanticNode, updateSemanticNode } from '../src/platform/semantic/nodes'
import { readSemanticNodeById, readSemanticNodeByKey } from '../src/platform/semantic/reads'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { brief, expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, refusal, refusalOf, revisionOf, stored, validate, write } from './support/expressions'

// 驗收依據（W-03d，docs/plan/phase-1.md 的 W-03d 列；11 §2「`type` 的寫法」「名詞、公式和 Predicate」、§8 編譯名稱、21 §4、§5、19 §4）：
// (1) 名詞的 `type` 寫入時檢查形狀；欄位和 enum 值是帶 ID 的元素，key 檢視和整份取代照 11 §2（D358、D342）；單位存成指數物件，boolean、enum
//     寫了 `unit` 拒絕，MCP 接受物件和字串，輸出正規字串，文法不對或名稱不合法時拒絕（D359、D367）。
// (2) Rule 的 `expression` 引用存 ID，MCP 用名稱（D324、D343）。
// (3) 公式和 Predicate 的 `key` 進名稱空間，D341 的撞名、復原規則；Feature 的復原和 Rule 從已刪除的 Feature 搬出來都經過撞名檢查；寫入檢查、
//     validate 和名稱解析用同一個「實際上已刪除」。
// (4) 11 §2 的寫入時拒絕，包括閉包都在同一條 Rule 裡時的型別、幣別、單位、scale 和循環錯誤。
// (5) validate：引用不存在擋 merge、已刪除只警告（D110）；跨資源組合的錯誤（包括 UNIT_MISMATCH）擋 merge；同一個元素 ID 在兩個檔案擋 merge。
// (6) 編譯名稱用 ID 衍生的名稱，診斷對回 ID；任意改 `key` 不改變任何分析結果（性質測試在 semantic-expressions-properties.test.ts）。
// (7) 遞移的 Impact：值的語意改變（包括單位）遞移，只改說明只算直接引用（D330、D147）。
// (8) 查名稱、試算、讀取附上依賴和由結構產生的文字，單位照正規字串輸出，不含幣別（D328、D306、D367）。
// (9) 範例資料的 `noun`：值不符合擋 merge；名詞改型別時以它當型別的範例資料受影響（19 §4，D333、D147）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

const newId = createUuidV7Generator()
const noun = (key: string, type?: unknown) => ({ key, title: `${key} 的名稱`, definition: `${key} 的定義。`, ...(type === undefined ? {} : { type }) })
/** 單一寫入（存放的形式）的名詞：`definition` 是片段陣列。 */
const storedNoun = (key: string, type?: unknown) => ({ ...noun(key, type), definition: [{ text: `${key} 的定義。` }] })

/** 繞過服務寫一個資源檔（模擬同步或 merge 帶進來的內容）。 */
async function writeRaw(root: string, directory: string, id: string, value: JsonObject): Promise<void> {
	await mkdir(join(root, directory), { recursive: true })
	await writeFile(join(root, directory, `${id}.json`), resourceJsonBytes({ id, ...value }))
}

describe('a noun type (W-03d acceptance 1; 11 §2, D358, D359, D367, D369, D370)', () => {
	it('stores fields and enum values as elements with IDs and units as exponent objects, and reads units as normal text without the currency', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const result = await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:weight', data: noun('parcelWeight', { type: 'decimal', scale: 3, min: '0.000', max: '50.500', unit: 'kg' }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:fee', data: noun('feePerKg', { type: 'money', currency: 'TWD', scale: 0, unit: '1/kg' }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:force', data: noun('force', { type: 'integer', unit: { s: -2, m: 1, kg: 1, g: 0 } }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:ratio', data: noun('ratio', { type: 'decimal', scale: 2, unit: 'kg/kg' }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:plain', data: noun('plain', { type: 'integer', unit: {} }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:status', data: noun('orderStatus', { type: 'enum', values: ['IN_PROGRESS', { value: 'PAID', title: '已付款' }] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:items', data: noun('items', { type: 'list', maxItems: 10, fields: [{ key: 'unitPrice', type: { type: 'money', currency: 'TWD', scale: 0 } }, { key: 'state', title: '狀態', type: { type: 'enum', values: ['a', 'b'] } }] }) },
		])
		const id = (alias: string) => result.aliases[alias]!
		// 範圍寫成正規形式（D369），單位存成正規的指數物件（D359、D367）；無量綱不寫 `unit`。
		expect((await stored(engine, 'noun', id('tmp:weight'))).type).toEqual({ type: 'decimal', scale: 3, min: '0', max: '50.5', unit: { kg: 1 } })
		expect((await stored(engine, 'noun', id('tmp:fee'))).type).toEqual({ type: 'money', currency: 'TWD', scale: 0, unit: { kg: -1 } })
		expect((await stored(engine, 'noun', id('tmp:force'))).type).toEqual({ type: 'integer', unit: { kg: 1, m: 1, s: -2 } })
		expect((await stored(engine, 'noun', id('tmp:ratio'))).type).toEqual({ type: 'decimal', scale: 2 })
		expect((await stored(engine, 'noun', id('tmp:plain'))).type).toEqual({ type: 'integer' })
		// enum 的值和 list 的欄位是帶工具配發的 UUIDv7 的元素（D358）。
		const status = (await stored(engine, 'noun', id('tmp:status'))).type as { values: { id: string; value: string; title?: string }[] }
		expect(status.values.map(item => [item.value, item.title])).toEqual([['IN_PROGRESS', undefined], ['PAID', '已付款']])
		expect(status.values.every(item => /^[0-9a-f-]{36}$/u.test(item.id))).toBe(true)
		const items = (await stored(engine, 'noun', id('tmp:items'))).type as { fields: { id: string; key: string; type: { values?: { id: string }[] } }[] }
		expect(items.fields.map(field => field.key)).toEqual(['unitPrice', 'state'])
		expect(new Set([...items.fields.map(field => field.id), ...items.fields[1]!.type.values!.map(value => value.id)]).size).toBe(4)
		// 讀取：`unit` 寫正規字串，不含幣別（feePerKg 是 1/kg，幣別在 currency）；由名詞產生的 JSON Schema 有 x-bedrock-unit（D367）。
		const fee = (await readSemanticNodeById(engine, id('tmp:fee'))).view!
		expect(fee.node.data.type).toEqual({ type: 'money', currency: 'TWD', scale: 0, unit: '1/kg' })
		expect(fee.noun).toMatchObject({ type: 'money TWD(0) 1/kg', currency: 'TWD', unit: '1/kg', jsonSchema: { 'x-bedrock-unit': '1/kg' } })
		expect((await readSemanticNodeById(engine, id('tmp:force'))).view!.node.data.type).toEqual({ type: 'integer', unit: 'kg*m/s^2' })
		expect((await readSemanticNodeById(engine, id('tmp:weight'))).view!.noun!.jsonSchema).toMatchObject({ 'x-bedrock-unit': 'kg' })
		// 讀到的內容原樣寫回，存放的內容不變（字串的單位換回同一個物件、元素照 `id` 對應）。
		for (const alias of ['tmp:weight', 'tmp:fee', 'tmp:force', 'tmp:status', 'tmp:items']) {
			const before = await stored(engine, 'noun', id(alias))
			const view = (await readSemanticNodeById(engine, id(alias))).view!
			await write(engine, [{ op: 'update', id: id(alias), data: view.node.data }], { [id(alias)]: view.resource.revision })
			expect(canonicalJsonStringify(await stored(engine, 'noun', id(alias)))).toBe(canonicalJsonStringify(before))
		}
		expect(brief(await validate(engine), ['semantic.', 'expression.'])).toEqual([])
	})

	it('refuses a malformed type on write: shape, a unit on boolean or enum, a duplicate field key or enum value, bad element IDs; writes a type that contradicts itself and validate reports it (B, D472)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const cases: readonly (readonly [string, unknown, string])[] = [
			['an unknown field', { type: 'integer', precision: 2 }, '/type/precision'],
			['a unit on a boolean', { type: 'boolean', unit: { kg: 1 } }, '/type/unit'],
			['a unit on an enum', { type: 'enum', values: ['a'], unit: { kg: 1 } }, '/type/unit'],
			['a blank enum value', { type: 'enum', values: ['  '] }, '/type/values/0/value'],
			['a duplicate enum value', { type: 'enum', values: ['a', 'a'] }, '/type/values/1/value'],
			['a duplicate field key', { type: 'list', fields: [{ key: 'a', type: { type: 'boolean' } }, { key: 'a', type: { type: 'integer' } }] }, '/type/fields/1/key'],
			['a field key that is not camelCase', { type: 'list', fields: [{ key: 'Unit_price', type: { type: 'boolean' } }] }, '/type/fields/0/key'],
			['a list without fields inside an item', { type: 'list', fields: [{ key: 'a', type: { type: 'list', fields: [] } }] }, '/type/fields/0/type/fields'],
			['an optional list noun', { type: 'list', optional: true, fields: [{ key: 'a', type: { type: 'boolean' } }] }, '/type/optional'],
			['an unknown kind', { type: 'string' }, '/type/type'],
		]
		for (const [label, type, path] of cases) {
			const found = await refusal(write(engine, [{ op: 'create', kind: 'noun', data: noun('sample', type) }]))
			expect(found.map(item => item[1]), label).toContain(`/operations/0/data${path}`)
			expect(found.every(item => item[0] === 'semantic.noun_type_invalid'), label).toBe(true)
		}
		// 型別定義自己矛盾（min 大於 max、界限不在 scale 的格點上、enum 沒有值）是 B 級（21 §4，D472）：寫入不擋，validate 報 error、擋 merge。
		const contradictions: readonly (readonly [string, unknown, string])[] = [
			['min above max', { type: 'integer', min: '5', max: '1' }, '/type'],
			['a bound off the scale grid', { type: 'decimal', scale: 1, min: '0.55' }, '/type/min'],
			['an enum without values', { type: 'enum', values: [] }, '/type/values'],
		]
		for (const [position, [label, type, path]] of contradictions.entries()) {
			const written = await write(engine, [{ op: 'create', kind: 'noun', alias: 'tmp:n', data: noun(`contradiction${position}`, type) }])
			const found = (await validate(engine)).filter(item => item.node === written.aliases['tmp:n'])
			expect(found.map(item => [item.level, item.code, item.path]), label).toEqual([['error', 'semantic.noun_type_invalid', path]])
			expect(blocksMerge(found), label).toHaveLength(1)
		}
		// 存放的形式（單一寫入）：元素 ID 不是 UUIDv7、同一個名詞裡重複、單位不是正規形式都拒絕。
		const one = newId()
		expect(await refusal(createSemanticNode(engine, 'noun', storedNoun('a', { type: 'enum', values: [{ id: 'x', value: 'a' }] }) as never))).toEqual([['semantic.noun_type_invalid', '/type/values/0/id']])
		expect(await refusal(createSemanticNode(engine, 'noun', storedNoun('b', { type: 'list', fields: [{ id: one, key: 'a', type: { type: 'enum', values: [{ id: one, value: 'v' }] } }] }) as never))).toEqual([['semantic.noun_type_invalid', '/type/fields/0/type/values/0/id']])
		expect(await refusal(createSemanticNode(engine, 'noun', storedNoun('c', { type: 'integer', unit: 'kg' }) as never))).toEqual([['semantic.noun_type_invalid', '/type/unit']])
		expect(await refusal(createSemanticNode(engine, 'noun', storedNoun('d', { type: 'integer', unit: { kg: 0 } }) as never))).toEqual([['semantic.noun_type_invalid', '/type/unit']])
	})

	it('refuses unit text whose grammar is wrong, a unit name that is not allowed and an exponent that is not a nonzero integer (D367, D370)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		for (const unit of ['kg//g', 'kg/g/s', 'k g', '(kg)', 'kg^0', 'kg^1.5', '1kg', 'kg*', '', { 'k g': 1 }, { kg: 1.5 }, 'k×g']) {
			const found = await refusalOf(write(engine, [{ op: 'create', kind: 'noun', data: noun('sample', { type: 'integer', unit }) }]))
			expect(found.map(item => [item.code, item.path]), JSON.stringify(unit)).toEqual([['semantic.noun_type_invalid', '/operations/0/data/type/unit']])
		}
		// 負指數是非零整數，可以寫（11 §2〔推得：D367〕）。
		const ok = await write(engine, [{ op: 'create', kind: 'noun', alias: 'tmp:n', data: noun('perSecond', { type: 'integer', unit: 's^-1' }) }])
		expect((await stored(engine, 'noun', ok.aliases['tmp:n']!)).type).toEqual({ type: 'integer', unit: { s: -1 } })
	})

	it('maps fields and enum values to their IDs on a whole replacement: by id, else by the same key or value; adopts an unknown valid id and refuses one another element holds (D342, D352, D358)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const created = await write(engine, [{ op: 'create', kind: 'noun', alias: 'tmp:n', data: noun('state', { type: 'enum', values: ['a', 'b'] }) }])
		const id = created.aliases['tmp:n']!
		const before = (await stored(engine, 'noun', id)).type as { values: { id: string; value: string }[] }
		const [a, b] = before.values
		const adopted = newId()
		await write(engine, [{ op: 'update', id, data: noun('state', { type: 'enum', values: ['b', { id: a!.id, value: 'aa' }, 'c', { id: adopted, value: 'd' }] }) }], { [id]: await revisionOf(engine, 'noun', id) })
		const after = (await stored(engine, 'noun', id)).type as { values: { id: string; value: string }[] }
		expect(after.values.map(item => item.value)).toEqual(['b', 'aa', 'c', 'd'])
		expect(after.values[0]!.id).toBe(b!.id)
		expect(after.values[1]!.id).toBe(a!.id)
		expect([a!.id, b!.id, adopted]).not.toContain(after.values[2]!.id)
		expect(after.values[3]!.id).toBe(adopted)
		// 一個沒有 id 的值照 value 沿用的 ID 又被另一個值明寫，拒絕（D342 字面上的重複）；兩個值明寫同一個 ID 也拒絕。
		expect(await refusal(write(engine, [{ op: 'update', id, data: noun('state', { type: 'enum', values: ['b', { id: b!.id, value: 'x' }] }) }], { [id]: await revisionOf(engine, 'noun', id) }))).toEqual([['semantic.noun_type_invalid', '/operations/0/data/type/values/0']])
		expect(await refusal(write(engine, [{ op: 'update', id, data: noun('state', { type: 'enum', values: [{ id: adopted, value: 'p' }, { id: adopted, value: 'q' }] }) }], { [id]: await revisionOf(engine, 'noun', id) }))).toEqual([['semantic.noun_type_invalid', '/operations/0/data/type/values/1/id']])
		// 欄位：同 key 沿用 ID。
		const list = await write(engine, [{ op: 'create', kind: 'noun', alias: 'tmp:l', data: noun('lines', { type: 'list', fields: [{ key: 'qty', type: { type: 'integer' } }] }) }])
		const listId = list.aliases['tmp:l']!
		const field = ((await stored(engine, 'noun', listId)).type as { fields: { id: string }[] }).fields[0]!.id
		await write(engine, [{ op: 'update', id: listId, data: noun('lines', { type: 'list', fields: [{ key: 'price', type: { type: 'integer' } }, { key: 'qty', title: '數量', type: { type: 'integer', min: '1' } }] }) }], { [listId]: await revisionOf(engine, 'noun', listId) })
		expect(((await stored(engine, 'noun', listId)).type as { fields: { id: string; key: string }[] }).fields.find(item => item.key === 'qty')!.id).toBe(field)
	})
})

describe('a Rule expression stores IDs and is written and read by name (W-03d acceptance 2; 11 §2, D324, D343)', () => {
	it('stores references as IDs, reads the key view with names and writes it back unchanged', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const result = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES])
		const ids = result.aliases
		const rule = await stored(engine, 'rule', ids['tmp:subtotal']!)
		const formulas = (rule.expression as { formulas: Record<string, { key: string; expression: JsonObject }> }).formulas
		const subtotal = Object.entries(formulas).find(([, formula]) => formula.key === 'subtotal')!
		const discounted = Object.entries(formulas).find(([, formula]) => formula.key === 'discounted')!
		const itemsType = (await stored(engine, 'noun', ids['tmp:items']!)).type as { fields: { id: string; key: string }[] }
		// 引用存 ID：sum 的 list、欄位、名詞、公式（D324、D358）。
		expect(subtotal[1].expression).toEqual({ op: 'sum', list: ids['tmp:items'], of: { op: 'mul', args: [{ field: itemsType.fields[0]!.id }, { field: itemsType.fields[1]!.id }] } })
		expect(discounted[1].expression).toEqual({ op: 'sub', args: [{ formula: subtotal[0] }, { noun: ids['tmp:coupon'] }] })
		// 讀取的 key 檢視：以 key 為 key、id 放在元素裡、引用寫名稱。
		const view = (await readSemanticNodeById(engine, ids['tmp:subtotal']!)).view!
		expect(view.node.data.expression).toEqual({ formulas: {
			subtotal: { id: subtotal[0], title: '小計', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' }, expression: { op: 'sum', list: 'items', of: { op: 'mul', args: [{ field: 'unitPrice' }, { field: 'quantity' }] } } },
			discounted: { id: discounted[0], title: '折扣後金額', type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'sub', args: [{ formula: 'subtotal' }, { noun: 'coupon' }] } },
		} })
		// 原樣寫回：存放的內容逐字相同（ID 沿用）。不帶 id 寫回也一樣（同 key 沿用 ID，D342）。
		for (const data of [view.node.data, { ...view.node.data, expression: { formulas: Object.fromEntries(Object.entries((view.node.data.expression as { formulas: Record<string, JsonObject> }).formulas).map(([key, value]) => [key, Object.fromEntries(Object.entries(value).filter(([field]) => field !== 'id'))])) } }]) {
			await write(engine, [{ op: 'update', id: ids['tmp:subtotal']!, data }], { [ids['tmp:subtotal']!]: await revisionOf(engine, 'rule', ids['tmp:subtotal']!) })
			expect(canonicalJsonStringify(await stored(engine, 'rule', ids['tmp:subtotal']!))).toBe(canonicalJsonStringify(rule))
		}
		// 改 key 是改名：引用存 ID，別條 Rule 的引用方不用改，讀起來換成新的名稱。
		const shippingBefore = await stored(engine, 'rule', ids['tmp:shipping']!)
		const formulasView = (view.node.data.expression as { formulas: Record<string, JsonObject> }).formulas
		const renamed = { ...view.node.data, expression: { formulas: { subtotal: formulasView.subtotal!, afterCoupon: formulasView.discounted! } } }
		await write(engine, [{ op: 'update', id: ids['tmp:subtotal']!, data: renamed }], { [ids['tmp:subtotal']!]: await revisionOf(engine, 'rule', ids['tmp:subtotal']!) })
		expect(await stored(engine, 'rule', ids['tmp:shipping']!)).toEqual(shippingBefore)
		const shippingView = (await readSemanticNodeById(engine, ids['tmp:shipping']!)).view!.node.data.expression as { predicates: Record<string, { predicate: JsonObject }> }
		expect(shippingView.predicates.freeShipping!.predicate).toEqual({ op: 'gte', args: [{ formula: 'afterCoupon' }, { literal: { type: 'money', currency: 'TWD', value: '1000' } }] })
		expect(Object.keys(((await stored(engine, 'rule', ids['tmp:subtotal']!)).expression as { formulas: object }).formulas).sort()).toEqual([subtotal[0], discounted[0]].sort())
		expect(brief(await validate(engine), ['semantic.', 'expression.', 'validation.'])).toEqual([])
	})

	it('resolves names after the whole batch, refuses a name that does not resolve, names a definition of another kind or is ambiguous, and resolves an enum literal by its value', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		// 名稱解析看整批之後：Rule 寫在名詞之前也解析得到。
		const result = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '已付款', expression: { predicates: { isPaid: { predicate: { op: 'eq', args: [{ noun: 'orderStatus' }, { literal: { type: 'enum', value: 'PAID' } }] } } } } } },
			{ op: 'create', kind: 'noun', alias: 'tmp:s', data: noun('orderStatus', { type: 'enum', values: ['IN_PROGRESS', 'PAID'] }) },
		])
		const paid = ((await stored(engine, 'noun', result.aliases['tmp:s']!)).type as { values: { id: string; value: string }[] }).values.find(item => item.value === 'PAID')!.id
		const predicate = Object.values(((await stored(engine, 'rule', result.aliases['tmp:r']!)).expression as { predicates: Record<string, { predicate: JsonObject }> }).predicates)[0]!.predicate
		expect(predicate).toEqual({ op: 'eq', args: [{ noun: result.aliases['tmp:s'] }, { literal: { type: 'enum', value: paid } }] })
		const statusKey = (await readSemanticNodeById(engine, result.aliases['tmp:r']!)).view!.node.data.expression as { predicates: { isPaid: { predicate: JsonObject } } }
		expect(statusKey.predicates.isPaid.predicate).toEqual({ op: 'eq', args: [{ noun: 'orderStatus' }, { literal: { type: 'enum', value: 'PAID' } }] })
		const rule = (expression: unknown) => [{ op: 'create' as const, kind: 'rule' as const, data: { parent: result.aliases['tmp:f']!, statement: 'R', expression } }]
		expect(await refusal(write(engine, rule({ formulas: { f: { type: { type: 'integer' }, expression: { noun: 'missing' } } } })))).toEqual([['semantic.expression_ref_unresolved', '/operations/0/data/expression/formulas/f/expression/noun']])
		expect(await refusal(write(engine, rule({ formulas: { f: { type: { type: 'boolean' }, expression: { formula: 'isPaid' } } } })))).toEqual([['semantic.expression_ref_unresolved', '/operations/0/data/expression/formulas/f/expression/formula']])
		expect(await refusal(write(engine, rule({ predicates: { p: { predicate: { op: 'eq', args: [{ noun: 'orderStatus' }, { literal: { type: 'enum', value: 'SHIPPED' } }] } } } })))).toEqual([['semantic.expression_ref_unresolved', '/operations/0/data/expression/predicates/p/predicate/args/1/literal/value']])
		expect(await refusal(write(engine, rule({ formulas: { f: { type: { type: 'integer' }, expression: { op: 'sum', list: 'orderStatus', of: { field: 'qty' } } } } })))).toEqual([['semantic.expression_ref_unresolved', '/operations/0/data/expression/formulas/f/expression/of/field']])
		// 存放的形式（單一寫入）寫名稱不是 ID：拒絕。
		const feature = result.aliases['tmp:f']!
		expect(await refusal(createSemanticNode(engine, 'rule', { parent: feature, statement: [{ text: 'R' }], expression: { formulas: { [newId()]: { key: 'f', type: { type: 'integer' }, expression: { noun: 'orderStatus' } } } } } as never))).toEqual([['semantic.expression_invalid', expect.stringMatching(/^\/expression\/formulas\/[0-9a-f-]+\/expression\/noun$/u)]])
	})
})

describe('formula and predicate keys are names in the Workspace namespace (W-03d acceptance 3; 11 §2, D324, D341)', () => {
	it('refuses a new name another live definition uses, in this batch or before, ignoring case, and frees the name of a deleted definition', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const base = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES])
		const feature = base.aliases['tmp:order']!
		const formula = (key: string) => ({ op: 'create' as const, kind: 'rule' as const, data: { parent: feature, statement: 'R', expression: { formulas: { [key]: { type: { type: 'integer' }, expression: { literal: { type: 'integer', value: '1' } } } } } } })
		// 和名詞同名、和別條 Rule 的公式同名（大小寫不同也算），寫入拒絕。
		for (const key of ['coupon', 'couPon', 'subTotal', 'freeshipping']) {
			const found = await refusal(write(engine, [formula(key)]))
			expect(found.map(item => item[0]), key).toEqual(['semantic.name_duplicate'])
		}
		// 名詞用了公式的名稱，也拒絕。
		expect((await refusal(write(engine, [{ op: 'create', kind: 'noun', data: noun('shipping') }]))).map(item => item[0])).toEqual(['semantic.name_duplicate'])
		// 同一批建立兩個只差大小寫的名稱：整批拒絕。
		expect((await refusal(write(engine, [formula('weightFee'), formula('weightfee')]))).map(item => item[0])).toContain('semantic.name_duplicate')
		// 已軟刪除的 Rule 的公式不佔名稱：刪掉運費那條 Rule 之後可以新建同名的公式。
		const shippingRule = base.aliases['tmp:shipping']!
		await write(engine, [{ op: 'delete', id: shippingRule }], { [shippingRule]: await revisionOf(engine, 'rule', shippingRule) })
		const reused = await write(engine, [{ ...formula('shipping'), alias: 'tmp:new' }])
		// 復原原本那條 Rule：名稱撞到沒刪除的公式，拒絕復原（D341）。
		expect((await refusal(write(engine, [{ op: 'restore', id: shippingRule }], { [shippingRule]: await revisionOf(engine, 'rule', shippingRule) }))).map(item => item[0])).toEqual(['semantic.name_duplicate'])
		// MCP 用名稱解析時只看沒刪除的定義：shipping 讀到的是新的 Rule。
		expect((await readSemanticNodeByKey(engine, 'shipping')).view.node.id).toBe(reused.aliases['tmp:new'])
	})

	it('checks the names of Rules that come back when a Feature is restored or a Rule moves out of a deleted Feature, and every check uses the same effective deletion', async () => {
		const { engine, root } = await expressionWorkspace(cleanup)
		const base = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:old', data: { title: 'Old', summary: 'S' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:live', data: { title: 'Live', summary: 'S' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:old', statement: 'R', expression: { formulas: { fee: { type: { type: 'integer' }, expression: { literal: { type: 'integer', value: '1' } } } } } } },
		])
		const [oldFeature, liveFeature, rule] = [base.aliases['tmp:old']!, base.aliases['tmp:live']!, base.aliases['tmp:r']!]
		await write(engine, [{ op: 'delete', id: oldFeature }], { [oldFeature]: await revisionOf(engine, 'feature', oldFeature) })
		// Feature 已軟刪除，它的 Rule 實際上算已刪除：名稱不佔，可以新建同名的名詞（寫入檢查）。
		const taken = await write(engine, [{ op: 'create', kind: 'noun', alias: 'tmp:n', data: noun('fee') }])
		// 名稱解析也只看到名詞；validate 不報重複（三處同一個「實際上已刪除」）。
		expect((await readSemanticNodeByKey(engine, 'fee')).view.node.id).toBe(taken.aliases['tmp:n'])
		expect(brief(await validate(engine), ['validation.name'])).toEqual([])
		// 復原 Feature 會讓那條 Rule 的名稱回來：撞名，拒絕復原。
		expect((await refusal(write(engine, [{ op: 'restore', id: oldFeature }], { [oldFeature]: await revisionOf(engine, 'feature', oldFeature) }))).map(item => item[0])).toEqual(['semantic.name_duplicate'])
		// 把 Rule 從已刪除的 Feature 搬到沒刪除的 Feature：名稱重新算數，撞名拒絕。
		expect((await refusal(write(engine, [{ op: 'move', id: rule, parent: liveFeature }], { [rule]: await revisionOf(engine, 'rule', rule) }))).map(item => item[0])).toEqual(['semantic.name_duplicate'])
		// 名詞改名之後兩條路徑都可以寫入。
		const nounId = taken.aliases['tmp:n']!
		await write(engine, [{ op: 'update', id: nounId, data: noun('fixedFee') }], { [nounId]: await revisionOf(engine, 'noun', nounId) })
		await write(engine, [{ op: 'restore', id: oldFeature }], { [oldFeature]: await revisionOf(engine, 'feature', oldFeature) })
		expect((await readSemanticNodeByKey(engine, 'fee')).view.node.id).toBe(rule)
		// 繞過服務帶進來的同名（兩個變更集各加）：validate 報 error 擋 merge，位置是公式的 key。
		const other = newId()
		const otherFormula = newId()
		await writeRaw(root, 'semantic/rules', other, { parent: liveFeature, rank: 'b0', statement: [{ text: 'R2' }], expression: { formulas: { [otherFormula]: { key: 'fEE', type: { type: 'integer' }, expression: { literal: { type: 'integer', value: '2' } } } } } })
		const duplicates = brief(await validate(engine), ['validation.name'])
		expect(duplicates).toEqual(expect.arrayContaining([['error', 'validation.name_duplicate', `semantic/rules/${other}.json`, `/expression/formulas/${otherFormula}/key`], ['error', 'validation.name_duplicate', `semantic/rules/${rule}.json`, expect.stringMatching(/^\/expression\/formulas\/.+\/key$/u)]]))
		expect(blocksMerge(await validate(engine)).some(item => item.code === 'validation.name_duplicate')).toBe(true)
	})
})

describe('write-time refusals of a Rule expression (W-03d acceptance 4; 11 §2〔推得：D250〕)', () => {
	it('refuses malformed shapes, a duplicate key in the Rule and an expression with nothing in it', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const base = await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } }])
		const rule = (expression: unknown) => write(engine, [{ op: 'create', kind: 'rule', data: { parent: base.aliases['tmp:f']!, statement: 'R', expression } }])
		expect(await refusal(rule({ formulas: { f: { type: { type: 'integer' }, expression: { op: 'add', args: [{ literal: { type: 'integer', value: '1' } }] } } } }))).toEqual([['semantic.expression_invalid', '/operations/0/data/expression/formulas/f/expression']])
		expect(await refusal(rule({ formulas: { f: { type: { type: 'integer' } } } }))).toEqual([['semantic.expression_invalid', '/operations/0/data/expression/formulas/f/expression']])
		expect(await refusal(rule({ formulas: { amount: { type: { type: 'integer' }, expression: { literal: { type: 'integer', value: '1' } } } }, predicates: { Amount: { predicate: { op: 'eq', args: [{ literal: { type: 'integer', value: '1' } }, { literal: { type: 'integer', value: '1' } }] } } } }))).toEqual([['semantic.expression_invalid', '/operations/0/data/expression/predicates/Amount/key']])
		// 性質（`properties`，W-03g2）的格式測試在 semantic-properties-format.test.ts；空的 `properties` 和空的 `expression` 一樣。
		expect(await refusal(rule({ properties: {} }))).toEqual([['semantic.expression_invalid', '/operations/0/data/expression']])
		expect(await refusal(rule({}))).toEqual([['semantic.expression_invalid', '/operations/0/data/expression']])
		expect(await refusal(rule({ formulas: { f: { type: { type: 'list', fields: [] }, expression: { literal: { type: 'integer', value: '1' } } } } }))).toEqual([['semantic.expression_invalid', '/operations/0/data/expression/formulas/f/type/fields']])
	})

	it('writes type, currency, unit, scale and cycle errors whether the closure is in the Rule or reaches other resources, and validate reports both as errors (B, D472)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const base = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'noun', alias: 'tmp:kg', data: noun('parcelWeight', { type: 'decimal', scale: 3, unit: 'kg' }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:g', data: noun('packagingWeight', { type: 'integer', unit: 'g' }) },
		])
		const rule = (expression: unknown) => write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: base.aliases['tmp:f']!, statement: 'R', expression } }])
		const money = (currency: string, value: string) => ({ literal: { type: 'money', currency, value } })
		const cases: readonly (readonly [string, unknown, string, string])[] = [
			['currency', { formulas: { f: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'add', args: [money('TWD', '1'), money('USD', '1')] } } } }, 'CURRENCY_MISMATCH', '/operations/0/data/expression/formulas/f/expression'],
			['unit', { formulas: { f: { type: { type: 'integer', unit: 'kg' }, expression: { op: 'add', args: [{ literal: { type: 'integer', value: '1', unit: 'kg' } }, { literal: { type: 'integer', value: '1', unit: 'g' } }] } } } }, 'UNIT_MISMATCH', '/operations/0/data/expression/formulas/f/expression'],
			['declared unit', { formulas: { f: { type: { type: 'integer', unit: 'kg' }, expression: { literal: { type: 'integer', value: '1' } } } } }, 'UNIT_MISMATCH', '/operations/0/data/expression/formulas/f'],
			['scale', { formulas: { f: { type: { type: 'integer' }, expression: { literal: { type: 'decimal', value: '1.5' } } } } }, 'TYPE_MISMATCH', '/operations/0/data/expression/formulas/f'],
			['type', { predicates: { p: { predicate: { op: 'gt', args: [{ literal: { type: 'boolean', value: true } }, { literal: { type: 'integer', value: '1' } }] } } } }, 'TYPE_MISMATCH', '/operations/0/data/expression/predicates/p/predicate'],
			['cycle', { formulas: { a: { type: { type: 'integer' }, expression: { formula: 'b' } }, b: { type: { type: 'integer' }, expression: { formula: 'a' } } } }, 'REFERENCE_CYCLE', '/operations/0/data/expression/formulas/a'],
		]
		// 閉包在這條 Rule 裡：D472 之前寫入拒絕，現在和跨資源的一樣是 B 級，寫入不擋，validate 報 error（擋 merge），位置是存放的元素 ID。
		for (const [label, expression, code, path] of cases) {
			const written = await rule(expression)
			const id = written.aliases['tmp:r']!
			const elements = (await stored(engine, 'rule', id)).expression as Record<string, Record<string, { key: string }>>
			const at = path.replace('/operations/0/data', '').replace(/\/(formulas|predicates)\/([^/]+)/u, (_, group: string, key: string) => `/${group}/${Object.entries(elements[group]!).find(([, item]) => item.key === key)![0]}`)
			const found = (await validate(engine)).filter(item => item.node === id)
			expect(found.some(item => item.level === 'error' && item.code === 'semantic.expression_invalid' && item.path === at && item.message.startsWith(`${code}:`)), `${label}: ${JSON.stringify(found)}`).toBe(true)
			await write(engine, [{ op: 'delete', id }], { [id]: await revisionOf(engine, 'rule', id) })
		}
		// 用到別的資源（名詞）的同一種錯誤：寫入成功，validate 報 error（擋 merge），位置是公式。
		const written = await rule({ formulas: { total: { type: { type: 'decimal', scale: 3, unit: 'kg' }, expression: { op: 'add', args: [{ noun: 'parcelWeight' }, { noun: 'packagingWeight' }] } } } })
		const ruleId = written.aliases['tmp:r']!
		const formulaId = Object.keys(((await stored(engine, 'rule', ruleId)).expression as { formulas: object }).formulas)[0]!
		const found = (await validate(engine)).filter(item => item.code === 'expression.composition_invalid')
		expect(found.map(item => [item.level, item.file, item.path, item.message.split(':')[0]])).toEqual([['error', `semantic/rules/${ruleId}.json`, `/expression/formulas/${formulaId}/expression`, 'UNIT_MISMATCH']])
		// 換算寫成帶單位的字面值（÷ 1000 g/kg）就沒有錯誤（D359）。
		await write(engine, [{ op: 'update', id: ruleId, data: { parent: base.aliases['tmp:f']!, statement: 'R', expression: { formulas: { total: { type: { type: 'decimal', scale: 3, unit: 'kg' }, expression: { op: 'add', args: [{ noun: 'parcelWeight' }, { op: 'div', args: [{ noun: 'packagingWeight' }, { literal: { type: 'decimal', value: '1000', unit: 'g/kg' } }], scale: 3, rounding: 'half-up' }] } } } } } }], { [ruleId]: await revisionOf(engine, 'rule', ruleId) })
		expect((await validate(engine)).filter(item => item.code.startsWith('expression.'))).toEqual([])
	})
})

describe('validate the formulas and predicates across resources (W-03d acceptance 5; 21 §4, D110, D257, D359, 11 §2)', () => {
	it('blocks the merge for a missing target, a wrong kind, a missing field or enum value and a duplicate element ID; only warns for a deleted target', async () => {
		const { engine, root } = await expressionWorkspace(cleanup)
		const base = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES, { op: 'create', kind: 'noun', alias: 'tmp:untyped', data: noun('note') }])
		const ids = base.aliases
		const missing = newId()
		const rule = await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: ids['tmp:order']!, statement: 'R', expression: { formulas: {
			a: { type: { type: 'integer' }, expression: { noun: missing } },
			b: { type: { type: 'integer' }, expression: { noun: 'note' } },
			c: { type: { type: 'integer' }, expression: { op: 'sum', list: 'items', of: { field: newId() } } },
			d: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { formula: 'subtotal' } },
		}, predicates: { e: { predicate: { op: 'eq', args: [{ noun: 'paymentMethod' }, { literal: { type: 'enum', value: newId() } }] } } } } } }])
		const ruleId = rule.aliases['tmp:r']!
		const file = `semantic/rules/${ruleId}.json`
		const stored_ = (await stored(engine, 'rule', ruleId)).expression as { formulas: Record<string, { key: string }>; predicates: Record<string, { key: string }> }
		const at = (key: string) => {
			const entry = Object.entries({ ...stored_.formulas, ...stored_.predicates }).find(([, item]) => item.key === key)!
			return `/expression/${stored_.formulas[entry[0]] ? 'formulas' : 'predicates'}/${entry[0]}`
		}
		const list = await validate(engine)
		expect(brief(list).filter(item => item[2] === file)).toEqual(expect.arrayContaining([
			['error', 'validation.target_missing', file, `${at('a')}/expression/noun`],
			['error', 'expression.reference_kind', file, `${at('b')}/expression/noun`],
			['error', 'expression.reference_missing', file, `${at('c')}/expression/of/field`],
			['error', 'expression.reference_missing', file, `${at('e')}/predicate/args/1/literal/value`],
		]))
		// 已軟刪除：只警告。刪掉小計那條 Rule，引用它的公式 d 只警告。
		const subtotalRule = ids['tmp:subtotal']!
		await write(engine, [{ op: 'delete', id: subtotalRule }], { [subtotalRule]: await revisionOf(engine, 'rule', subtotalRule) })
		const afterDelete = brief(await validate(engine)).filter(item => item[2] === file && item[3] === `${at('d')}/expression/formula`)
		expect(afterDelete).toEqual([['warning', 'validation.target_deleted', file, `${at('d')}/expression/formula`]])
		// 同一個元素 ID 出現在兩個檔案（例如兩個變更集各自帶進來）：兩份都報 error，擋 merge。
		const shippingRule = ids['tmp:shipping']!
		const shippingData = await stored(engine, 'rule', shippingRule)
		const copy = newId()
		await writeRaw(root, 'semantic/rules', copy, { ...shippingData, rank: 'z0', expression: { formulas: Object.fromEntries(Object.entries((shippingData.expression as { formulas: Record<string, JsonObject> }).formulas).map(([id, formula]) => [id, { ...formula, key: 'shippingCopy' }])) } })
		const duplicates = (await validate(engine)).filter(item => item.code === 'semantic.element_id_duplicate')
		expect(duplicates.map(item => [item.level, item.file]).sort()).toEqual([['error', `semantic/rules/${copy}.json`], ['error', `semantic/rules/${shippingRule}.json`]].sort())
	})

	it('reports composition errors only on the definition that has them, downgrades them for a deleted Rule, and the write response matches the whole-Workspace validation for the written files', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const base = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES, { op: 'create', kind: 'noun', alias: 'tmp:w', data: noun('weight', { type: 'integer', unit: 'kg' }) }])
		const ids = base.aliases
		const bad = await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:bad', data: { parent: ids['tmp:order']!, statement: 'R', expression: { predicates: { heavy: { predicate: { op: 'gt', args: [{ noun: 'weight' }, { formula: 'shipping' }] } } } } } }])
		const badRule = bad.aliases['tmp:bad']!
		const file = `semantic/rules/${badRule}.json`
		const full = (await validate(engine)).filter(item => item.file === file)
		expect(full.map(item => [item.level, item.code, item.message.split(':')[0]])).toEqual([['error', 'expression.composition_invalid', 'CURRENCY_MISMATCH']])
		// 寫入回應用的只看幾個資源的驗證：和整個 Workspace 的驗證篩選到寫到的檔案相同（公式的閉包跨三條 Rule 和兩個名詞）。
		clearFocusedCache()
		const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
		expect(focused).toEqual(full)
		// Rule 所屬的 Feature 刪掉之後，組合錯誤只警告（D257）。
		const feature = ids['tmp:order']!
		await write(engine, [{ op: 'delete', id: feature }], { [feature]: await revisionOf(engine, 'feature', feature) })
		expect((await validate(engine)).filter(item => item.file === file && item.code === 'expression.composition_invalid').map(item => item.level)).toEqual(['warning'])
	})
})

describe('the compiler uses ID names and maps diagnostics back to IDs (W-03d acceptance 6; 11 §2, §8, D337, D343)', () => {
	it('names nouns, formulas, predicates, fields and enum values by ID in what it hands to bedrock, and messages name IDs, not keys', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const base = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES, { op: 'create', kind: 'noun', alias: 'tmp:w', data: noun('weight', { type: 'integer', unit: 'kg' }) }])
		const bad = await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:bad', data: { parent: base.aliases['tmp:order']!, statement: 'R', expression: { predicates: { heavy: { predicate: { op: 'gt', args: [{ noun: 'weight' }, { noun: 'coupon' }] } } } } } }])
		const finding = (await validate(engine)).find(item => item.code === 'expression.composition_invalid')!
		expect(finding.message).not.toMatch(/\bweight\b|\bcoupon\b|heavy/u)
		expect(finding.file).toBe(`semantic/rules/${bad.aliases['tmp:bad']}.json`)
		expect(finding.path).toMatch(/^\/expression\/predicates\/[0-9a-f-]{36}\/predicate$/u)
	})
})

describe('transitive Impact of formulas and predicates (W-03d acceptance 7; 21 §5, D330, D147, D359)', () => {
	async function impactOf(engine: Awaited<ReturnType<typeof expressionWorkspace>>['engine'], change: () => Promise<unknown>) {
		const base = await indexOf(engine)
		await change()
		const head = await indexOf(engine)
		const diff = semanticDiff(base, head, PRODUCT_IMPACT_POLICY)
		const sources = diff.nodes.filter(node => node.affectsReferrers).map(node => node.id)
		return computeImpact(head, sources, PRODUCT_IMPACT_POLICY, new Set(diff.nodes.map(node => node.id)), base)
	}

	it('follows dependencies for a value change of a noun type (including its unit), but only direct referrers for a wording change', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const created = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES, { op: 'create', kind: 'rule', alias: 'tmp:total', data: { parent: 'tmp:order', statement: '總額是折扣後金額加運費。', expression: { formulas: { total: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'add', args: [{ formula: 'discounted' }, { formula: 'shipping' }] } } } } } }])
		const ids = created.aliases
		const coupon = ids['tmp:coupon']!
		const affected = (list: Awaited<ReturnType<typeof impactOf>>) => list.map(item => [item.id, [...new Set(item.via.map(via => via.relation))].sort()])
		// 值的語意改變：名詞的範圍。直接引用它的 subtotal Rule，加上沿依賴遞移的 shipping Rule（freeShipping 依賴 discounted）和 total Rule。
		const range = await impactOf(engine, async () => write(engine, [{ op: 'update', id: coupon, data: noun('coupon', { type: 'money', currency: 'TWD', scale: 0, min: '0', max: '5000' }) }], { [coupon]: await revisionOf(engine, 'noun', coupon) }))
		expect(affected(range)).toEqual(expect.arrayContaining([[ids['tmp:subtotal'], ['expression.noun']], [ids['tmp:shipping'], ['expression.dependency']], [ids['tmp:total'], ['expression.dependency']]]))
		expect(range.find(item => item.id === ids['tmp:shipping'])!.via[0]).toMatchObject({ changed: coupon, relation: 'expression.dependency' })
		// 改單位也是改型別（D359）：照樣遞移。
		const unit = await impactOf(engine, async () => write(engine, [{ op: 'update', id: coupon, data: noun('coupon', { type: 'money', currency: 'TWD', scale: 0, min: '0', max: '5000', unit: 'kg' }) }], { [coupon]: await revisionOf(engine, 'noun', coupon) }))
		expect(unit.map(item => item.id).sort()).toEqual([ids['tmp:subtotal'], ids['tmp:shipping'], ids['tmp:total']].sort())
		// 只改說明（名詞的 title）：只有直接引用的一方。
		const wording = await impactOf(engine, async () => write(engine, [{ op: 'update', id: coupon, data: { ...noun('coupon', { type: 'money', currency: 'TWD', scale: 0, min: '0', max: '5000', unit: 'kg' }), title: '折價券' } }], { [coupon]: await revisionOf(engine, 'noun', coupon) }))
		expect(wording.map(item => item.id)).toEqual([ids['tmp:subtotal']])
		// list 欄位的 title 也是說明文字（D358：引用存 ID）：只有直接引用 items 的一方。
		const items = ids['tmp:items']!
		const itemsData = (await readSemanticNodeById(engine, items)).view!.node.data as { type: { fields: JsonObject[] } }
		const fieldTitle = await impactOf(engine, async () => write(engine, [{ op: 'update', id: items, data: { ...itemsData, type: { ...itemsData.type, fields: itemsData.type.fields.map(field => ({ ...field, title: `${String(field.title)}（改）` })) } } }], { [items]: await revisionOf(engine, 'noun', items) }))
		expect(fieldTitle.map(item => item.id)).toEqual([ids['tmp:subtotal']])
	})

	it('treats a formula title change as wording (direct referrers only) and a formula expression change as a value change that reaches the Rules depending on it', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const created = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES,
			{ op: 'create', kind: 'rule', alias: 'tmp:total', data: { parent: 'tmp:order', statement: '總額', expression: { formulas: { total: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'add', args: [{ formula: 'discounted' }, { formula: 'shipping' }] } } } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:big', data: { parent: 'tmp:order', statement: '大額訂單', expression: { predicates: { bigOrder: { predicate: { op: 'gt', args: [{ formula: 'total' }, { literal: { type: 'money', currency: 'TWD', value: '20000' } }] } } } } } },
		])
		const ids = created.aliases
		const subtotalRule = ids['tmp:subtotal']!
		const viewData = async () => (await readSemanticNodeById(engine, subtotalRule)).view!.node.data
		const edit = async (change: (data: JsonObject) => JsonObject) => write(engine, [{ op: 'update', id: subtotalRule, data: change(await viewData()) }], { [subtotalRule]: await revisionOf(engine, 'rule', subtotalRule) })
		const title = await impactOf(engine, () => edit(data => ({ ...data, expression: { formulas: { ...(data.expression as { formulas: Record<string, JsonObject> }).formulas, discounted: { ...(data.expression as { formulas: Record<string, JsonObject> }).formulas.discounted!, title: '折扣後' } } } })))
		// shipping Rule 和 total Rule 直接引用 discounted：受影響；沒有遞移（只改說明）。
		expect(title.map(item => [item.id, item.via.map(via => via.relation)]).sort()).toEqual([[ids['tmp:shipping'], ['expression.formula']], [ids['tmp:total'], ['expression.formula']]].sort())
		// 只改 subtotal 的運算式：引用 subtotal 的只有同一條 Rule 的 discounted；遞移到 shipping、total。
		const value = await impactOf(engine, () => edit(data => ({ ...data, expression: { formulas: { ...(data.expression as { formulas: Record<string, JsonObject> }).formulas, subtotal: { ...(data.expression as { formulas: Record<string, JsonObject> }).formulas.subtotal!, expression: { op: 'sum', list: 'items', of: { field: 'unitPrice' } } } } } })))
		// 只引用 total 的大額訂單 Rule：只改說明時不受影響，改運算式時沿依賴受影響。
		expect(value.map(item => item.id).sort()).toEqual([ids['tmp:shipping'], ids['tmp:total'], ids['tmp:big']].sort())
		expect(value.find(item => item.id === ids['tmp:big'])!.via).toEqual([expect.objectContaining({ changed: subtotalRule, relation: 'expression.dependency' })])
	})
})

describe('names, trial evaluation and reads (W-03d acceptance 8; D328, D306, D341, D367)', () => {
	it('lists live names with their kind, holder, type summary and referrers; evaluates on given values; reads dependencies and generated text; units are normal text without the currency', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const created = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES,
			{ op: 'create', kind: 'noun', alias: 'tmp:w', data: noun('parcelWeight', { type: 'decimal', scale: 1, min: '0', unit: 'kg' }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:fee', data: noun('feePerKg', { type: 'money', currency: 'TWD', scale: 0, unit: '1/kg' }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:weightFee', data: { parent: 'tmp:order', statement: '重量運費是重量乘每公斤運費，無條件進位到元。', expression: { formulas: { weightFee: { title: '重量運費', type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'mul', args: [{ noun: 'parcelWeight' }, { noun: 'feePerKg' }], scale: 0, rounding: 'ceiling' } }, perKg: { type: { noun: 'feePerKg' }, expression: { literal: { type: 'money', currency: 'TWD', value: '30', unit: '1/kg' } } } } } } },
		])
		const ids = created.aliases
		const index = await indexOf(engine)
		const listing = listNames(index, { prefix: 'f' })
		expect(listing.names.map(item => [item.name, item.kind, item.holder.kind, item.type, item.currency, item.unit])).toEqual([
			['feePerKg', 'noun', 'noun', 'money TWD(0) 1/kg', 'TWD', '1/kg'],
			['freeShipping', 'predicate', 'rule', 'boolean', undefined, undefined],
		])
		expect(listNames(index, { kinds: ['formula'] }).names.map(item => item.name)).toEqual(['discounted', 'perKg', 'shipping', 'subtotal', 'weightFee'])
		expect(listNames(index, { prefix: 'coupon' }).names[0]).toMatchObject({ name: 'coupon', referencedBy: 1 })
		// 試算：不寫入；單位寫正規字串、不含幣別（D367）；回應帶「預期值要從需求寫」的提醒（D328 第 3 點）。
		const evaluated = await evaluateInIndex(index, { definitions: ['weightFee', 'perKg', 'shipping', 'freeShipping'], inputs: { parcelWeight: '2.5', feePerKg: '30', items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' }, comparisons: true })
		expect(evaluated.results.map(item => [item.name, item.status, 'value' in item ? item.value : undefined, 'unit' in item ? item.unit : undefined, 'currency' in item ? item.currency : undefined])).toEqual([
			['weightFee', 'value', '75', undefined, 'TWD'],
			['perKg', 'value', '30', '1/kg', 'TWD'],
			['shipping', 'value', '80', undefined, 'TWD'],
			['freeShipping', 'value', false, undefined, undefined],
		])
		expect(evaluated.claim).toBe(EVALUATION_CLAIM)
		expect(evaluated.comparisons).toEqual([expect.objectContaining({ operator: 'gte', left: '999', right: '1000', result: false })])
		// 輸入不合法：結果是空的，原因在診斷裡（位置是名詞 ID 和欄位的 key）。
		const invalid = await evaluateInIndex(index, { definitions: ['subtotal'], inputs: { items: [{ unitPrice: '1.5', quantity: '1' }] } })
		expect(invalid.results).toEqual([])
		expect(invalid.diagnostics.map(item => item.path)).toEqual([`/${ids['tmp:items']}/0/unitPrice`])
		// 讀取 Rule：每個公式的依賴和由結構產生的文字；帶單位的字面值顯示幣別在前（TWD/kg 只在顯示和文字裡）。
		const view = (await readSemanticNodeById(engine, ids['tmp:weightFee']!)).view!
		const byKey = Object.fromEntries((view.definitions ?? []).map(item => [item.key, item]))
		expect(byKey.weightFee).toMatchObject({ text: '重量運費 = (parcelWeight 的名稱 × feePerKg 的名稱)[scale 0, ceiling]', type: 'money TWD(0)', currency: 'TWD' })
		expect(byKey.weightFee!.dependencies.direct.map(item => item.key)).toEqual(['parcelWeight', 'feePerKg'])
		expect(byKey.perKg).toMatchObject({ text: 'perKg = 30 TWD/kg', unit: '1/kg', currency: 'TWD' })
		expect((view.node.data.expression as { formulas: { perKg: { type: unknown; expression: unknown } } }).formulas.perKg).toMatchObject({ type: { noun: 'feePerKg' }, expression: { literal: { type: 'money', currency: 'TWD', value: '30', unit: '1/kg' } } })
		// 依賴和 bedrock 的 getExpressionDependencies 相同（D330 的依賴圖，閉包裡的遞移依賴）。
		const shippingView = (await readSemanticNodeById(engine, ids['tmp:shipping']!)).view!
		const shipping = shippingView.definitions!.find(item => item.key === 'shipping')!
		expect(shipping.dependencies.transitive.map(item => item.key).sort()).toEqual(['coupon', 'discounted', 'freeShipping', 'items', 'subtotal'])
		expect(definitionDependencies).toBeTypeOf('function')
	})
})

describe('example data typed by a noun (W-03d acceptance 9; 19 §4, D333, D147, D358)', () => {
	it('blocks the merge when the value does not fit the noun, only warns for a deleted noun, and the example data is affected when the noun type changes', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const created = await write(engine, [...ORDER_NOUNS, { op: 'create', kind: 'noun', alias: 'tmp:note', data: noun('note') }])
		const items = created.aliases['tmp:items']!
		const good = await engine.collection('fixture').create({ name: '大額訂單的明細', noun: items, value: [{ unitPrice: '20001', quantity: '1' }] })
		const bad = await engine.collection('fixture').create({ name: '錯的明細', noun: items, value: [{ unitPrice: '1.5', quantity: '0', extra: 'x' }] })
		const untyped = await engine.collection('fixture').create({ name: '沒有型別', noun: created.aliases['tmp:note']!, value: 'x' })
		const fixtures = (await validate(engine)).filter(item => item.file?.startsWith('fixtures/'))
		expect(fixtures.filter(item => item.file === `fixtures/${good.id}.json`)).toEqual([])
		expect(fixtures.filter(item => item.file === `fixtures/${bad.id}.json`).map(item => [item.level, item.code, item.path])).toEqual(expect.arrayContaining([['error', 'fixture.value_mismatch', '/value/0/unitPrice'], ['error', 'fixture.value_mismatch', '/value/0/quantity'], ['error', 'fixture.value_mismatch', '/value/0/extra']]))
		expect(fixtures.filter(item => item.file === `fixtures/${untyped.id}.json`).map(item => [item.level, item.code])).toEqual([['error', 'fixture.noun_kind']])
		// 名詞不存在擋 merge；已刪除只警告。
		const orphan = await engine.collection('fixture').create({ name: '孤兒', noun: newId(), value: 1 })
		expect(brief(await validate(engine)).filter(item => item[2] === `fixtures/${orphan.id}.json`)).toEqual([['error', 'validation.target_missing', `fixtures/${orphan.id}.json`, '/noun']])
		const base = await indexOf(engine)
		// 名詞改型別：以它當型別的範例資料受影響，影響確認串的分類是 fixture。
		await write(engine, [{ op: 'update', id: items, data: noun('items', { type: 'list', maxItems: 100, fields: [{ key: 'unitPrice', type: { type: 'money', currency: 'TWD', scale: 2, min: '0' } }, { key: 'quantity', type: { type: 'integer', min: '1' } }] }) }], { [items]: await revisionOf(engine, 'noun', items) })
		const head = await indexOf(engine)
		const diff = semanticDiff(base, head, PRODUCT_IMPACT_POLICY)
		const affected = computeImpact(head, diff.nodes.filter(node => node.affectsReferrers).map(node => node.id), PRODUCT_IMPACT_POLICY, new Set(), base)
		expect(affected.filter(item => item.kind === 'fixture').map(item => [item.id, item.category]).sort()).toEqual([[bad.id, 'fixture'], [good.id, 'fixture']].sort())
		await write(engine, [{ op: 'delete', id: items }], { [items]: await revisionOf(engine, 'noun', items) })
		expect(brief(await validate(engine)).filter(item => item[2] === `fixtures/${good.id}.json`)).toEqual([['warning', 'validation.target_deleted', `fixtures/${good.id}.json`, '/noun']])
		// 讀取用的單一寫入也照樣檢查 noun 的格式。
		await expect(engine.collection('fixture').create({ name: 'x', noun: 'items', value: 1 })).rejects.toMatchObject({ diagnostics: [expect.objectContaining({ code: 'fixture.invalid_noun', path: '/noun' })] })
		expect(readSemanticNode).toBeTypeOf('function')
		expect(updateSemanticNode).toBeTypeOf('function')
	})
})
