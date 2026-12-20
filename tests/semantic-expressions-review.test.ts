import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { canonicalJsonStringify } from '../src/domain/canonical-json'
import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { computeImpact } from '../src/platform/impact/impact'
import { semanticDiff } from '../src/platform/impact/semantic-diff'
import { clearNameCache } from '../src/platform/semantic/names'
import { createSemanticNode } from '../src/platform/semantic/nodes'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { expressionWorkspace, indexOf, refusal, revisionOf, stored, validate, write } from './support/expressions'

// PR #136 review 之後的回歸測試（W-03d）。每一條在修正前（c8426168）會失敗：
// - B1、S2（11 §2〔推得：D324、D341〕）：讀到的 key 檢視原樣寫回，引用不會換成另一個同名的定義，也不會被拒絕。
// - S3（11 §2〔推得：D255、D341〕、D342）：只改公式 `key` 的大小寫沿用原本的 ID。
// - S4（11 §2〔推得：D352、D356〕）：明寫的 `id` 是別的資源或元素正在用的 ID 時拒絕。
// - S1（11 §2 的型別錯誤，bedrock 的型別檢查）：enum 字面值要是另一邊 enum 的值，兩個 enum 型別要有共同的值。
// - D374：同一個名詞裡欄位的 `key` 不分大小寫；只改大小寫是改名。
// - N3（21 §5、D330、D147）：欄位的 `key`、enum 的 `value` 是型別，改了沿依賴遞移；Feature 軟刪除時它底下 Rule 的定義是值改變的起點。
// - N1：很深的運算式是一般的寫入拒絕，不會用完堆疊。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

const newId = createUuidV7Generator()
const noun = (key: string, type?: unknown) => ({ key, title: `${key} 的名稱`, definition: `${key} 的定義。`, ...(type === undefined ? {} : { type }) })
const intFormula = (key: string) => ({ [key]: { type: { type: 'integer' }, expression: { literal: { type: 'integer', value: '1' } } } })
const lit = (value: string) => ({ literal: { type: 'enum', value } })
type Engine = Awaited<ReturnType<typeof expressionWorkspace>>['engine']

/** 讀一條 Rule 的 key 檢視、原樣寫回，回傳寫回前後的存檔。 */
async function writeBack(engine: Engine, rule: string): Promise<Readonly<{ before: JsonObject; after: JsonObject; view: JsonObject }>> {
	const before = await stored(engine, 'rule', rule)
	const view = (await readSemanticNodeById(engine, rule)).view!.node.data
	await write(engine, [{ op: 'update', id: rule, data: view }], { [rule]: await revisionOf(engine, 'rule', rule) })
	return { before, after: await stored(engine, 'rule', rule), view }
}

describe('reading the key view and writing it back keeps every reference (B1, S2; 11 §2〔推得：D324、D341〕)', () => {
	it('reads a reference to a deleted noun as its ID, so writing back does not re-point it at a new noun with the same key', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const base = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'noun', alias: 'tmp:a', data: noun('coupon', { type: 'integer' }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: 'R', expression: { formulas: { twice: { type: { type: 'integer' }, expression: { op: 'add', args: [{ noun: 'coupon' }, { noun: 'coupon' }] } } } } } },
		])
		const [a, r] = [base.aliases['tmp:a']!, base.aliases['tmp:r']!]
		await write(engine, [{ op: 'delete', id: a }], { [a]: await revisionOf(engine, 'noun', a) })
		await write(engine, [{ op: 'create', kind: 'noun', data: noun('coupon', { type: 'integer' }) }])
		const { before, after, view } = await writeBack(engine, r)
		expect(canonicalJsonStringify(after)).toBe(canonicalJsonStringify(before))
		expect(((view.expression as { formulas: { twice: { expression: JsonObject } } }).formulas.twice.expression)).toEqual({ op: 'add', args: [{ noun: a }, { noun: a }] })
	})

	it('writes back enum literals of two enums that share a value, and a reference to a formula of a Rule in a deleted Feature', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const base = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: 'G', summary: 'S' } },
			{ op: 'create', kind: 'noun', alias: 'tmp:s1', data: noun('orderStatus', { type: 'enum', values: ['OPEN', 'CLOSED'] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:s2', data: noun('ticketStatus', { type: 'enum', values: ['OPEN', 'DONE'] }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:r1', data: { parent: 'tmp:g', statement: 'R1', expression: { formulas: intFormula('base') } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r2', data: { parent: 'tmp:f', statement: 'R2', expression: {
				formulas: { plus: { type: { type: 'integer' }, expression: { op: 'add', args: [{ formula: 'base' }, { literal: { type: 'integer', value: '1' } }] } } },
				predicates: { bothOpen: { predicate: { op: 'all', args: [{ op: 'eq', args: [{ noun: 'orderStatus' }, lit('OPEN')] }, { op: 'eq', args: [{ noun: 'ticketStatus' }, lit('OPEN')] }] } } },
			} } },
		])
		const [g, r2] = [base.aliases['tmp:g']!, base.aliases['tmp:r2']!]
		// 比較的另一邊決定在哪個 enum 找：兩個 OPEN 各自解析到自己的 enum。
		const openOf = async (alias: string) => ((await stored(engine, 'noun', base.aliases[alias]!)).type as { values: { id: string; value: string }[] }).values[0]!.id
		const predicate = Object.values(((await stored(engine, 'rule', r2)).expression as { predicates: Record<string, { predicate: { args: { args: [unknown, { literal: { value: string } }] }[] } }> }).predicates)[0]!.predicate
		expect(predicate.args.map(item => item.args[1].literal.value)).toEqual([await openOf('tmp:s1'), await openOf('tmp:s2')])
		await write(engine, [{ op: 'delete', id: g }], { [g]: await revisionOf(engine, 'feature', g) })
		const { before, after, view } = await writeBack(engine, r2)
		expect(canonicalJsonStringify(after)).toBe(canonicalJsonStringify(before))
		const formulas = (view.expression as { formulas: { plus: { expression: { args: JsonObject[] } } } }).formulas
		expect(formulas.plus.expression.args[0]).toEqual({ formula: Object.keys(((await stored(engine, 'rule', base.aliases['tmp:r1']!)).expression as { formulas: object }).formulas)[0] })
		const view2 = (view.expression as { predicates: { bothOpen: { predicate: JsonObject } } }).predicates.bothOpen.predicate
		expect(view2).toEqual({ op: 'all', args: [{ op: 'eq', args: [{ noun: 'orderStatus' }, lit('OPEN')] }, { op: 'eq', args: [{ noun: 'ticketStatus' }, lit('OPEN')] }] })
	})

	it('reads a reference as its ID when the Rule has its own definition with the same name', async () => {
		const { engine, root } = await expressionWorkspace(cleanup)
		const base = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r1', data: { parent: 'tmp:f', statement: 'R1', expression: { formulas: intFormula('fee') } } },
		])
		const target = Object.keys(((await stored(engine, 'rule', base.aliases['tmp:r1']!)).expression as { formulas: object }).formulas)[0]!
		// 繞過服務帶進來：另一條 Rule 有自己的 fee，又引用第一條 Rule 的 fee（同步帶進來的重複）。
		const other = newId()
		const own = newId()
		await mkdir(join(root, 'semantic', 'rules'), { recursive: true })
		await writeFile(join(root, 'semantic', 'rules', `${other}.json`), resourceJsonBytes({ id: other, parent: base.aliases['tmp:f']!, rank: 'a5', statement: [{ text: 'R2' }], expression: { formulas: { [own]: { key: 'fee', type: { type: 'integer' }, expression: { op: 'add', args: [{ formula: target }, { literal: { type: 'integer', value: '1' } }] } } } } }))
		const { before, after, view } = await writeBack(engine, other)
		expect(canonicalJsonStringify(after)).toBe(canonicalJsonStringify(before))
		expect((view.expression as { formulas: { fee: { expression: { args: JsonObject[] } } } }).formulas.fee.expression.args[0]).toEqual({ formula: target })
	})
})

describe('element IDs of formulas and predicates (S3, S4; 11 §2〔推得：D255、D341、D352、D356〕、D342)', () => {
	it('keeps the ID when only the letter case of a key changes', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const base = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r1', data: { parent: 'tmp:f', statement: 'R1', expression: { formulas: intFormula('orderId') } } },
		])
		const r1 = base.aliases['tmp:r1']!
		const before = Object.keys(((await stored(engine, 'rule', r1)).expression as { formulas: object }).formulas)
		await write(engine, [{ op: 'update', id: r1, data: { parent: base.aliases['tmp:f']!, statement: 'R1', expression: { formulas: intFormula('orderID') } } }], { [r1]: await revisionOf(engine, 'rule', r1) })
		const after = (await stored(engine, 'rule', r1)).expression as { formulas: Record<string, { key: string }> }
		expect(Object.keys(after.formulas)).toEqual(before)
		expect(Object.values(after.formulas)[0]!.key).toBe('orderID')
	})

	it('refuses a written id that a Feature, an enum value or another formula already uses', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const base = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'noun', alias: 'tmp:s', data: noun('orderStatus', { type: 'enum', values: ['OPEN'] }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: 'R', expression: { formulas: intFormula('fee') } } },
		])
		const f = base.aliases['tmp:f']!
		const valueId = ((await stored(engine, 'noun', base.aliases['tmp:s']!)).type as { values: { id: string }[] }).values[0]!.id
		const formulaId = Object.keys(((await stored(engine, 'rule', base.aliases['tmp:r']!)).expression as { formulas: object }).formulas)[0]!
		for (const id of [f, valueId, formulaId, base.aliases['tmp:s']!]) {
			expect(await refusal(write(engine, [{ op: 'create', kind: 'rule', data: { parent: f, statement: 'R', expression: { formulas: { other: { id, type: { type: 'integer' }, expression: { literal: { type: 'integer', value: '1' } } } } } } }]))).toEqual([['semantic.expression_invalid', '/operations/0/data/expression/formulas/other/id']])
		}
		// 沒有人用的格式正確的 ID 照樣採用（D352）。
		const fresh = newId()
		const created = await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:n', data: { parent: f, statement: 'R', expression: { formulas: { other: { id: fresh, type: { type: 'integer' }, expression: { literal: { type: 'integer', value: '1' } } } } } } }])
		expect(Object.keys(((await stored(engine, 'rule', created.aliases['tmp:n']!)).expression as { formulas: object }).formulas)).toEqual([fresh])
	})
})

describe('enum comparisons are type checked (S1; 11 §2, bedrock/expression)', () => {
	it('refuses an unresolvable enum literal; reports an enum literal of another enum, two enum nouns with no common value, and a local inline enum mismatch', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const base = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'noun', alias: 'tmp:status', data: noun('orderStatus', { type: 'enum', values: ['a', 'b'] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:color', data: noun('color', { type: 'enum', values: ['c'] }) },
		])
		const f = base.aliases['tmp:f']!
		const colorC = ((await stored(engine, 'noun', base.aliases['tmp:color']!)).type as { values: { id: string }[] }).values[0]!.id
		const rule = (alias: string, predicates: unknown) => write(engine, [{ op: 'create', kind: 'rule', alias, data: { parent: f, statement: 'R', expression: { predicates } } }])
		// (b) 傳輸值依比較的另一邊找：c 不是 orderStatus 的值，就算同一個 Predicate 也讀 color。
		expect(await refusal(rule('tmp:b', { isC: { predicate: { op: 'all', args: [{ op: 'eq', args: [{ noun: 'color' }, lit('c')] }, { op: 'eq', args: [{ noun: 'orderStatus' }, lit('c')] }] } } }))).toEqual([['semantic.expression_ref_unresolved', '/operations/0/data/expression/predicates/isC/predicate/args/1/args/1/literal/value']])
		// (d) 閉包都在同一條 Rule 裡：B 級（D472），寫入不擋，validate 報 error。
		const local = await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:d', data: { parent: f, statement: 'R', expression: {
			formulas: { lvl: { type: { type: 'enum', values: ['x', 'y'] }, expression: lit('x') }, other: { type: { type: 'enum', values: ['z'] }, expression: lit('z') } },
			predicates: { odd: { predicate: { op: 'eq', args: [{ formula: 'lvl' }, { formula: 'other' }] } } },
		} } }])
		const localId = local.aliases['tmp:d']!
		const odd = Object.keys(((await stored(engine, 'rule', localId)).expression as { predicates: object }).predicates)[0]!
		expect((await validate(engine)).filter(item => item.node === localId).map(item => [item.level, item.code, item.path, item.message.split(':')[0]])).toEqual([['error', 'semantic.expression_invalid', `/expression/predicates/${odd}/predicate`, 'TYPE_MISMATCH']])
		await write(engine, [{ op: 'delete', id: localId }], { [localId]: await revisionOf(engine, 'rule', localId) })
		// (a) 直接寫別的 enum 的值的 ID、(c) 兩個不同的 enum 名詞比較：用到別的資源，validate 報 error。
		const a = await rule('tmp:a', { isC: { predicate: { op: 'eq', args: [{ noun: 'orderStatus' }, lit(colorC)] } } })
		const c = await rule('tmp:c', { same: { predicate: { op: 'eq', args: [{ noun: 'color' }, { noun: 'orderStatus' }] } } })
		const found = (await validate(engine)).filter(item => item.code === 'expression.composition_invalid').map(item => [item.level, item.file, item.message.split(':')[0]])
		expect(found.sort()).toEqual([['error', `semantic/rules/${a.aliases['tmp:a']}.json`, 'TYPE_MISMATCH'], ['error', `semantic/rules/${c.aliases['tmp:c']}.json`, 'TYPE_MISMATCH']].sort())
		// 字面值不是另一邊 enum 的值：讀取寫 ID（寫傳輸值的話寫回會被拒絕），原樣寫回存檔不變（S2）。
		const { before, after, view } = await writeBack(engine, a.aliases['tmp:a']!)
		expect(canonicalJsonStringify(after)).toBe(canonicalJsonStringify(before))
		expect((view.expression as { predicates: { isC: { predicate: JsonObject } } }).predicates.isC.predicate).toEqual({ op: 'eq', args: [{ noun: 'orderStatus' }, lit(colorC)] })
	})
})

describe('field keys are unique in a noun ignoring case (D374)', () => {
	it('refuses two fields that differ only in case, keeps the ID when only the case changes, and validate reports such a file', async () => {
		const { engine, root } = await expressionWorkspace(cleanup)
		const field = (key: string) => ({ key, type: { type: 'integer' } })
		expect(await refusal(write(engine, [{ op: 'create', kind: 'noun', data: noun('lines', { type: 'list', fields: [field('orderId'), field('orderID')] }) }]))).toEqual([['semantic.noun_type_invalid', '/operations/0/data/type/fields/1/key']])
		const created = await write(engine, [{ op: 'create', kind: 'noun', alias: 'tmp:n', data: noun('lines', { type: 'list', fields: [field('orderId')] }) }])
		const id = created.aliases['tmp:n']!
		const before = ((await stored(engine, 'noun', id)).type as { fields: { id: string }[] }).fields[0]!.id
		await write(engine, [{ op: 'update', id, data: noun('lines', { type: 'list', fields: [field('orderID')] }) }], { [id]: await revisionOf(engine, 'noun', id) })
		const after = ((await stored(engine, 'noun', id)).type as { fields: { id: string; key: string }[] }).fields[0]!
		expect([after.id, after.key]).toEqual([before, 'orderID'])
		// enum 的 value 是資料，分大小寫：OPEN 和 open 是兩個值。
		await write(engine, [{ op: 'create', kind: 'noun', data: noun('state', { type: 'enum', values: ['OPEN', 'open'] }) }])
		// 繞過服務帶進來的只差大小寫的欄位（例如兩個變更集各加一個）：validate 報 error，擋 merge。
		const bypass = newId()
		await writeFile(join(root, 'semantic', 'nouns', `${bypass}.json`), resourceJsonBytes({ id: bypass, ...noun('rows', { type: 'list', fields: [{ id: newId(), ...field('qty') }, { id: newId(), ...field('qTY') }] }), definition: [{ text: 'rows' }] }))
		const found = (await validate(engine)).filter(item => item.file === `semantic/nouns/${bypass}.json`)
		expect(found.map(item => [item.level, item.code, item.path])).toEqual([['error', 'semantic.noun_type_invalid', '/type/fields/1/key']])
		expect(found[0]!.message).toContain('ignoring letter case')
	})
})

describe('transitive Impact for field keys, enum values and a deleted Feature (N3; 21 §5, D330, D147)', () => {
	async function impactOf(engine: Engine, change: () => Promise<unknown>) {
		const base = await indexOf(engine)
		await change()
		const head = await indexOf(engine)
		const diff = semanticDiff(base, head, PRODUCT_IMPACT_POLICY)
		return computeImpact(head, diff.nodes.filter(node => node.affectsReferrers).map(node => node.id), PRODUCT_IMPACT_POLICY, new Set(), base)
	}

	it('treats a field key or an enum value change as a value change and seeds the definitions of a deleted Feature', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const created = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: 'G', summary: 'S' } },
			{ op: 'create', kind: 'noun', alias: 'tmp:lines', data: noun('lines', { type: 'list', fields: [{ key: 'qty', type: { type: 'integer' } }] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:state', data: noun('state', { type: 'enum', values: ['OPEN', 'DONE'] }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:count', data: { parent: 'tmp:g', statement: '件數', expression: { formulas: { count: { type: { type: 'integer' }, expression: { op: 'sum', list: 'lines', of: { field: 'qty' } } } }, predicates: { open: { predicate: { op: 'eq', args: [{ noun: 'state' }, lit('OPEN')] } } } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:double', data: { parent: 'tmp:f', statement: '兩倍', expression: { formulas: { double: { type: { type: 'integer' }, expression: { op: 'mul', args: [{ formula: 'count' }, { literal: { type: 'integer', value: '2' } }] } } }, predicates: { stillOpen: { predicate: { predicate: 'open' } } } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:big', data: { parent: 'tmp:f', statement: '很多', expression: { predicates: { many: { predicate: { op: 'gt', args: [{ formula: 'double' }, { literal: { type: 'integer', value: '10' } }] } }, alsoOpen: { predicate: { predicate: 'stillOpen' } } } } } },
		])
		const ids = created.aliases
		const lines = ids['tmp:lines']!
		const data = async (id: string) => (await readSemanticNodeById(engine, id)).view!.node.data as { type: { fields?: JsonObject[]; values?: JsonObject[] } }
		// 欄位的 key 是型別：count（直接引用 lines）受影響，double、many 沿依賴受影響。
		const linesData = await data(lines)
		const fieldKey = await impactOf(engine, async () => write(engine, [{ op: 'update', id: lines, data: { ...linesData, type: { ...linesData.type, fields: linesData.type.fields!.map(field => ({ ...field, key: 'quantity' })) } } }], { [lines]: await revisionOf(engine, 'noun', lines) }))
		expect(fieldKey.map(item => item.id).sort()).toEqual([ids['tmp:count'], ids['tmp:double'], ids['tmp:big']].sort())
		// enum 的 value 是型別：同樣遞移。
		const state = ids['tmp:state']!
		const stateData = await data(state)
		const enumValue = await impactOf(engine, async () => write(engine, [{ op: 'update', id: state, data: { ...stateData, type: { ...stateData.type, values: stateData.type.values!.map(value => ({ ...value, value: `${String(value.value)}_` })) } } }], { [state]: await revisionOf(engine, 'noun', state) }))
		expect(enumValue.map(item => item.id).sort()).toEqual([ids['tmp:count'], ids['tmp:double'], ids['tmp:big']].sort())
		// 刪掉 count 所在的 Feature：count、open 實際上已刪除，引用它們的 double 和沿依賴的 big 都受影響。
		const g = ids['tmp:g']!
		const deleted = await impactOf(engine, async () => write(engine, [{ op: 'delete', id: g }], { [g]: await revisionOf(engine, 'feature', g) }))
		expect(deleted.find(item => item.id === ids['tmp:big'])?.via.map(via => via.relation)).toContain('expression.dependency')
		// 改之前先查（get_impact(refs)）只給 Feature：它底下 Rule 的定義是起點，依賴它們的 Rule 都列出來。
		const head = await indexOf(engine)
		const before = computeImpact(head, [g], PRODUCT_IMPACT_POLICY)
		expect(before.filter(item => item.via.some(via => via.relation === 'expression.dependency')).map(item => item.id).sort()).toEqual([ids['tmp:double'], ids['tmp:big']].sort())
	})
})

describe('a very deep expression is refused, not a crash (N1)', () => {
	it('refuses a 20000-level expression in the batch write and the single write with a normal diagnostic', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const base = await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } }])
		let expression: unknown = { literal: { type: 'integer', value: '1' } }
		for (let i = 0; i < 20000; i++) expression = { op: 'round', arg: expression, scale: 0, rounding: 'half-up' }
		expect(await refusal(write(engine, [{ op: 'create', kind: 'rule', data: { parent: base.aliases['tmp:f']!, statement: 'R', expression: { formulas: { deep: { type: { type: 'integer' }, expression } } } } }]))).toEqual([['semantic.expression_invalid', '/operations/0/data/expression/formulas/deep/expression']])
		expect(await refusal(createSemanticNode(engine, 'rule', { parent: base.aliases['tmp:f']!, statement: [{ text: 'R' }], expression: { formulas: { [newId()]: { key: 'deep', type: { type: 'integer' }, expression } } } } as never))).toEqual([['semantic.expression_invalid', expect.stringMatching(/\/expression$/u)]])
	})
})

describe('second review round (PR #136)', () => {
	const one = { literal: { type: 'integer', value: '1' } }

	it('reads references to two definitions of the Rule that share a name ignoring case as IDs, so renaming one does not re-point a reference (P1)', async () => {
		const { engine, root } = await expressionWorkspace(cleanup)
		const base = await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } }])
		const [rule, x, y, p] = [newId(), newId(), newId(), newId()]
		await mkdir(join(root, 'semantic', 'rules'), { recursive: true })
		await writeFile(join(root, 'semantic', 'rules', `${rule}.json`), resourceJsonBytes({ id: rule, parent: base.aliases['tmp:f']!, rank: 'a5', statement: [{ text: 'R' }], expression: {
			formulas: { [x]: { key: 'fee', type: { type: 'integer' }, expression: one }, [y]: { key: 'Fee', type: { type: 'integer' }, expression: one } },
			predicates: { [p]: { key: 'usesY', predicate: { op: 'gt', args: [{ formula: y }, one] } } },
		} }))
		const view = (await readSemanticNodeById(engine, rule)).view!.node.data as { expression: { formulas: Record<string, JsonObject>; predicates: Record<string, { predicate: JsonObject }> } }
		expect(view.expression.predicates.usesY!.predicate).toEqual({ op: 'gt', args: [{ formula: y }, one] })
		// 照 validate 的提示把 Fee 改名，其他照讀到的寫回：引用還是 Fee 那一個。
		await write(engine, [{ op: 'update', id: rule, data: { ...view, expression: { ...view.expression, formulas: { fee: view.expression.formulas.fee!, feeB: view.expression.formulas.Fee! } } } }], { [rule]: await revisionOf(engine, 'rule', rule) })
		const after = (await stored(engine, 'rule', rule)).expression as { predicates: Record<string, { predicate: { args: [{ formula: string }] } }> }
		expect(after.predicates[p]!.predicate.args[0].formula).toBe(y)
	})

	it('refuses a written formula id that is an inline enum value of another Rule written in the same batch, as it does alone (P2)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const base = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r2', data: { parent: 'tmp:f', statement: 'R2', expression: { formulas: { level: { type: { type: 'enum', values: ['low', 'high'] }, expression: lit('low') } } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r1', data: { parent: 'tmp:f', statement: 'R1', expression: { formulas: { a: { type: { type: 'integer' }, expression: one } } } } },
		])
		const [f, r1, r2] = [base.aliases['tmp:f']!, base.aliases['tmp:r1']!, base.aliases['tmp:r2']!]
		const enumId = Object.values(((await stored(engine, 'rule', r2)).expression as { formulas: Record<string, { type: { values: { id: string }[] } }> }).formulas)[0]!.type.values[0]!.id
		const r1Data = { parent: f, statement: 'R1', expression: { formulas: { b: { id: enumId, type: { type: 'integer' }, expression: one } } } }
		expect(await refusal(write(engine, [{ op: 'update', id: r1, data: r1Data }], { [r1]: await revisionOf(engine, 'rule', r1) }))).toEqual([['semantic.expression_invalid', '/operations/0/data/expression/formulas/b/id']])
		const view2 = (await readSemanticNodeById(engine, r2)).view!.node.data
		expect(await refusal(write(engine, [{ op: 'update', id: r2, data: view2 }, { op: 'update', id: r1, data: r1Data }], { [r1]: await revisionOf(engine, 'rule', r1), [r2]: await revisionOf(engine, 'rule', r2) }))).toEqual([['semantic.expression_invalid', '/operations/1/data/expression/formulas/b/id']])
	})

	it('checks each branch of an if in a comparison against the other side, and unites the branches of an if in a formula (P4; D375)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const base = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'noun', alias: 'tmp:s', data: noun('orderStatus', { type: 'enum', values: ['a', 'b'] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:c', data: noun('color', { type: 'enum', values: ['red'] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:flag', data: noun('flag', { type: 'boolean' }) },
		])
		const f = base.aliases['tmp:f']!
		const red = ((await stored(engine, 'noun', base.aliases['tmp:c']!)).type as { values: { id: string }[] }).values[0]!.id
		const cond = { op: 'eq', args: [{ noun: 'flag' }, { literal: { type: 'boolean', value: true } }] }
		const rule = (alias: string, expression: unknown) => write(engine, [{ op: 'create', kind: 'rule', alias, data: { parent: f, statement: 'R', expression } }])
		// (a) 用 ID 寫顏色.紅：用到別的資源，validate 報 TYPE_MISMATCH；用傳輸值寫：key 檢視依另一邊的訂單狀態找，寫入時就拒絕。
		const byId = await rule('tmp:a', { predicates: { odd: { predicate: { op: 'eq', args: [{ op: 'if', condition: cond, then: { noun: 'orderStatus' }, else: lit(red) }, { noun: 'orderStatus' }] } } } })
		expect(await refusal(rule('tmp:t', { predicates: { odd2: { predicate: { op: 'eq', args: [{ op: 'if', condition: cond, then: { noun: 'orderStatus' }, else: lit('red') }, { noun: 'orderStatus' }] } } } }))).toEqual([['semantic.expression_ref_unresolved', '/operations/0/data/expression/predicates/odd2/predicate/args/0/else/literal/value']])
		// 閉包都在同一條 Rule 裡的同一種錯誤：B 級（D472），寫入不擋，validate 報 error。
		const local = await rule('tmp:l', {
			formulas: { lvl: { type: { type: 'enum', values: ['x', 'y'] }, expression: lit('x') }, other: { type: { type: 'enum', values: ['z'] }, expression: lit('z') } },
			predicates: { mixed: { predicate: { op: 'eq', args: [{ op: 'if', condition: { op: 'eq', args: [{ formula: 'lvl' }, lit('x')] }, then: { formula: 'lvl' }, else: { formula: 'other' } }, { formula: 'lvl' }] } } },
		})
		expect((await validate(engine)).filter(item => item.node === local.aliases['tmp:l']).map(item => [item.level, item.code, item.message.split(':')[0]])).toEqual([['error', 'semantic.expression_invalid', 'TYPE_MISMATCH']])
		// (b) if 的兩支一律取聯集，不在 if 報錯，由公式宣告的型別檢查：SpecDesk 裡直接寫的 enum 的值是公式自己的元素，宣告不出兩個名詞的
		// 聯集，所以錯誤是「不在宣告的 enum 裡」，不是 if 的兩支沒有交集（宣告型別是聯集時可以，見 bedrock 的 diagnostics.unit.test.ts）。
		const union = await rule('tmp:u', { formulas: { either: { type: { noun: 'orderStatus' }, expression: { op: 'if', condition: cond, then: { noun: 'orderStatus' }, else: { noun: 'color' } } } } })
		const found = (await validate(engine)).filter(item => item.code === 'expression.composition_invalid').map(item => [item.file, item.message.split(':')[0], item.message.includes('Values not in the declared enum')])
		expect(found.sort()).toEqual([[`semantic/rules/${byId.aliases['tmp:a']}.json`, 'TYPE_MISMATCH', false], [`semantic/rules/${union.aliases['tmp:u']}.json`, 'TYPE_MISMATCH', true]].sort())
	})

	it('reads a reference to a definition of the Rule of another kind (written outside specdesk) as its ID, so it writes back unchanged', async () => {
		const { engine, root } = await expressionWorkspace(cleanup)
		const base = await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } }])
		const [rule, f, p] = [newId(), newId(), newId()]
		await mkdir(join(root, 'semantic', 'rules'), { recursive: true })
		await writeFile(join(root, 'semantic', 'rules', `${rule}.json`), resourceJsonBytes({ id: rule, parent: base.aliases['tmp:f']!, rank: 'a5', statement: [{ text: 'R' }], expression: {
			formulas: { [f]: { key: 'total', type: { type: 'integer' }, expression: { op: 'add', args: [{ formula: p }, one] } } },
			predicates: { [p]: { key: 'ready', predicate: { op: 'eq', args: [one, one] } } },
		} }))
		const { before, after, view } = await writeBack(engine, rule)
		expect(canonicalJsonStringify(after)).toBe(canonicalJsonStringify(before))
		expect((view.expression as { formulas: { total: { expression: { args: JsonObject[] } } } }).formulas.total.expression.args[0]).toEqual({ formula: p })
	})
})
