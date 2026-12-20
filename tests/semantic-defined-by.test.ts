import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { expandHandoffScope } from '../src/platform/handoff/expansion'
import { pinHandoff } from '../src/platform/handoff/pinned'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { evaluateInIndex } from '../src/platform/semantic/expression-reads'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusal, revisionOf, stored, validate, write } from './support/expressions'
import { softDelete } from './support/semantic'

// 驗收依據（建模擴充第 2 步「定義組合」，docs/plan/phase-1.md；11 §2「由定義算出的名詞」〔共識：D468、D485〕，11 §8、21 §4 的分級〔共識：D472〕，
// 21 §5「建模擴充的邊」〔共識：D468〕，18 §2.1〔共識：D362〕）：
// (1) 名詞可以有 `definedBy`：`{ formula }`、`{ predicate }`、`{ output }` 其中一個。MCP 寫名稱、存 ID、讀回名稱；形狀不對、名稱對不到是 A 級（寫入拒絕）。
// (2) 指到不存在的東西、種類不對、型別和定義不完全相同（名詞沒有型別也算）是 B 級（D485、D472）；定義所在的 Rule 已刪除是 warning；名詞已刪除時只警告。
// (3) 由定義算出的名詞不是自由的輸入：例子表只能把它當預期欄（拿算出來的值比），當輸入欄是 B 級；下游的公式、決策表和例子列用算出來的值。
// (4) 公式、Predicate 和決策表的輸入欄可以讀 `{ output }`；經過名詞或決策表的循環是 B 級（不論在不在同一條 Rule）。
// (5) Impact 沿 `definedBy`、`{ output }`、`set` 的 `of` 遞移（D330）；交接遞移展開，列在 `pinned`（D362）。
// (6) 只看幾個資源的驗證等於整個 Workspace 的驗證篩選到那個檔案。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

const newId = createUuidV7Generator()
const noun = (key: string, type?: unknown, extra: Readonly<Record<string, unknown>> = {}) => ({ key, title: `${key} 的名稱`, definition: `${key} 的定義。`, ...(type === undefined ? {} : { type }), ...extra })
const twd = { type: 'money', currency: 'TWD', scale: 0 }
const money = (value: string) => ({ literal: { type: 'money', currency: 'TWD', value } })

/**
 * 小計、運費（由公式算）、免運（由 Predicate 算）、等級（由決策表的輸出算）；四條 Rule：運費、等級表、讀運費和等級的下游、讀等級表輸出的權益表。
 * 等級表的輸出型別寫 `{ noun: grade }`，等級名詞的 `definedBy` 指回這個輸出，所以要分兩批寫（同一批新建的表的輸出還沒有名稱）。
 */
async function shop(extraFirst: readonly SemanticOperation[] = [], extraSecond: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const first = await write(engine, [
		{ op: 'create', kind: 'noun', alias: 'tmp:subtotal', data: noun('subtotal', { ...twd, min: '0' }) },
		{ op: 'create', kind: 'noun', alias: 'tmp:fee', data: noun('shippingFee', twd, { definedBy: { formula: 'fee' } }) },
		{ op: 'create', kind: 'noun', alias: 'tmp:free', data: noun('freeShipping', { type: 'boolean' }, { definedBy: { predicate: 'isFree' } }) },
		{ op: 'create', kind: 'noun', alias: 'tmp:grade', data: noun('grade', { type: 'enum', values: ['A', 'B'] }) },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '結帳', summary: '運費和等級。' } },
		{ op: 'create', kind: 'rule', alias: 'tmp:r1', data: { parent: 'tmp:f', statement: '滿千免運，否則運費 60 元。', expression: {
			formulas: { fee: { title: '運費', type: { noun: 'shippingFee' }, expression: { op: 'if', condition: { op: 'eq', args: [{ noun: 'freeShipping' }, { literal: { type: 'boolean', value: true } }] }, then: money('0'), else: money('60') } } },
			predicates: { isFree: { title: '免運', predicate: { op: 'gte', args: [{ noun: 'subtotal' }, money('1000')] } } },
		} } },
		{ op: 'create', kind: 'rule', alias: 'tmp:r2', data: { parent: 'tmp:f', statement: '滿千是 A 級。', decisionTable: { key: 'gradeTable', inputs: ['subtotal'], outputs: [{ key: 'grade', type: { noun: 'grade' } }], hitPolicy: 'first', rules: [
			{ key: 'big', when: { subtotal: { gte: '1000' } }, then: { grade: 'A' } },
			{ key: 'otherwise', then: { grade: 'B' } },
		] } } },
		...extraFirst,
	])
	const ids = first.aliases
	const second = await write(engine, [
		{ op: 'update', id: ids['tmp:grade']!, data: noun('grade', { type: 'enum', values: ['A', 'B'] }, { definedBy: { output: 'gradeTable.grade' } }) },
		{ op: 'create', kind: 'rule', alias: 'tmp:r3', data: { parent: ids['tmp:f']!, statement: '總額是小計加運費；A 級是貴賓。', expression: {
			formulas: { total: { title: '總額', type: twd, expression: { op: 'add', args: [{ noun: 'subtotal' }, { noun: 'shippingFee' }] } } },
			predicates: {
				premium: { title: '貴賓', predicate: { op: 'eq', args: [{ noun: 'grade' }, { literal: { type: 'enum', value: 'A' } }] } },
				gradeA: { title: '等級表說 A', predicate: { op: 'eq', args: [{ output: 'gradeTable.grade' }, { literal: { type: 'enum', value: 'A' } }] } },
			},
		} } },
		{ op: 'create', kind: 'rule', alias: 'tmp:r4', data: { parent: ids['tmp:f']!, statement: 'A 級有權益。', decisionTable: { key: 'perkTable', inputs: ['gradeTable.grade'], outputs: [{ key: 'perk', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [
			{ key: 'gold', when: { 'gradeTable.grade': 'A' }, then: { perk: true } },
			{ key: 'otherwise', then: { perk: false } },
		] } } },
		...extraSecond,
	], { [ids['tmp:grade']!]: await revisionOf(engine, 'noun', ids['tmp:grade']!) })
	return { engine, ids: { ...ids, ...second.aliases } }
}

const scenario = (rule: string, rows: readonly JsonObject[], inputs: readonly unknown[] = ['subtotal'], expects: readonly unknown[] = ['shippingFee', 'freeShipping', 'total', 'grade', 'premium', 'gradeA', 'perkTable.perk']): SemanticOperation =>
	({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '結帳', given: ['g'], when: ['w'], then: ['t'], demonstrates: [rule], examples: { inputs, expects, rows } } })

/** 存放的 Rule 裡一個公式或 Predicate 的 ID（`expression.formulas`、`predicates` 以 ID 為 key）。 */
const elementId = (rule: JsonObject, section: 'formulas' | 'predicates', key: string): string => Object.entries((rule.expression as Record<string, Record<string, { key: string }>>)[section]!).find(([, item]) => item.key === key)![0]

const brief = (list: readonly ValidationDiagnostic[], prefixes: readonly string[]) => list.filter(item => prefixes.some(prefix => item.code.startsWith(prefix))).map(item => [item.level, item.code, item.node ?? '', item.path] as const)

describe('writing and reading definedBy (acceptance 1; 11 §2, D468, D324, D341)', () => {
	it('writes definedBy by name, stores the ID and reads the name back', async () => {
		const { engine, ids } = await shop()
		const r1 = await stored(engine, 'rule', ids['tmp:r1']!)
		const r2 = await stored(engine, 'rule', ids['tmp:r2']!)
		const output = (r2.decisionTable as { outputs: { id: string }[] }).outputs[0]!.id
		expect((await stored(engine, 'noun', ids['tmp:fee']!)).definedBy).toEqual({ formula: elementId(r1, 'formulas', 'fee') })
		expect((await stored(engine, 'noun', ids['tmp:free']!)).definedBy).toEqual({ predicate: elementId(r1, 'predicates', 'isFree') })
		expect((await stored(engine, 'noun', ids['tmp:grade']!)).definedBy).toEqual({ output })
		// `{ output }` 在公式和決策表的欄裡也存 ID。
		const r3 = await stored(engine, 'rule', ids['tmp:r3']!)
		expect(JSON.stringify(r3.expression)).toContain(`{"output":"${output}"}`)
		const r4 = await stored(engine, 'rule', ids['tmp:r4']!)
		expect((r4.decisionTable as { inputs: { source: unknown }[] }).inputs[0]!.source).toEqual({ output })
		// 讀回名稱。
		const read = async (id: string) => (await readSemanticNodeById(engine, id)).view!.node.data
		expect((await read(ids['tmp:fee']!)).definedBy).toEqual({ formula: 'fee' })
		expect((await read(ids['tmp:free']!)).definedBy).toEqual({ predicate: 'isFree' })
		expect((await read(ids['tmp:grade']!)).definedBy).toEqual({ output: 'gradeTable.grade' })
		expect(JSON.stringify((await read(ids['tmp:r3']!)).expression)).toContain('{"output":"gradeTable.grade"}')
		expect(JSON.stringify((await read(ids['tmp:r4']!)).decisionTable)).toContain('gradeTable.grade')
		// 讀到的原樣寫回，存檔不變。
		const before = await stored(engine, 'noun', ids['tmp:grade']!)
		await write(engine, [{ op: 'update', id: ids['tmp:grade']!, data: await read(ids['tmp:grade']!) }], { [ids['tmp:grade']!]: await revisionOf(engine, 'noun', ids['tmp:grade']!) })
		expect(await stored(engine, 'noun', ids['tmp:grade']!)).toEqual(before)
	})

	it('refuses a malformed definedBy or a name that does not resolve (A)', async () => {
		const { engine } = await shop()
		const create = (definedBy: unknown): SemanticOperation[] => [{ op: 'create', kind: 'noun', data: noun('other', twd, { definedBy }) }]
		expect(await refusal(write(engine, create({ formula: 'fee', predicate: 'isFree' })))).toEqual([['semantic.defined_by_invalid', '/operations/0/data/definedBy']])
		expect(await refusal(write(engine, create({ table: 'gradeTable' })))).toEqual([['semantic.defined_by_invalid', '/operations/0/data/definedBy/table']])
		expect(await refusal(write(engine, create('fee')))).toEqual([['semantic.defined_by_invalid', '/operations/0/data/definedBy']])
		expect(await refusal(write(engine, create({ formula: 'nothing' })))).toEqual([['semantic.defined_by_unresolved', '/operations/0/data/definedBy/formula']])
		// 名稱對到別的種類：名詞 key 不是公式。
		expect(await refusal(write(engine, create({ formula: 'subtotal' })))).toEqual([['semantic.defined_by_unresolved', '/operations/0/data/definedBy/formula']])
		expect(await refusal(write(engine, create({ output: 'gradeTable.nothing' })))).toEqual([['semantic.defined_by_unresolved', '/operations/0/data/definedBy/output']])
	})
})

describe('validate: definedBy targets and types (acceptance 2; D468, D485, D472, D110)', () => {
	it('has no errors in a consistent Workspace', async () => {
		const { engine } = await shop()
		const errors = (await validate(engine)).filter(item => item.level === 'error')
		expect(errors.map(item => [item.code, item.path, item.message])).toEqual([])
	})

	it('reports a missing target, a wrong kind and a type that is not exactly the same as errors (B)', async () => {
		const { engine, ids } = await shop()
		const r1 = await stored(engine, 'rule', ids['tmp:r1']!)
		const isFree = elementId(r1, 'predicates', 'isFree')
		const result = await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:missing', data: noun('missingDef', twd, { definedBy: { formula: newId() } }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:kind', data: noun('wrongKind', { type: 'boolean' }, { definedBy: { formula: isFree } }) },
			// 小數位數不同、幣別不同、範圍不同、沒有型別：都算不同（D485）。
			{ op: 'create', kind: 'noun', alias: 'tmp:scale', data: noun('feeScale', { ...twd, scale: 2 }, { definedBy: { formula: 'fee' } }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:currency', data: noun('feeUsd', { ...twd, currency: 'USD' }, { definedBy: { formula: 'fee' } }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:range', data: noun('feeRange', { ...twd, max: '100' }, { definedBy: { formula: 'fee' } }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:untyped', data: noun('feeUntyped', undefined, { definedBy: { formula: 'fee' } }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:enum', data: noun('gradeCopy', { type: 'enum', values: ['A', 'B'] }, { definedBy: { output: 'gradeTable.grade' } }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:bool', data: noun('freeInt', { type: 'integer' }, { definedBy: { predicate: 'isFree' } }) },
		])
		const found = brief(await validate(engine), ['noun.defined_by'])
		const at = (alias: string, code: string, kind: string) => ['error', code, result.aliases[alias]!, `/definedBy/${kind}`] as const
		expect([...found].sort()).toEqual([
			at('tmp:missing', 'noun.defined_by_missing', 'formula'),
			at('tmp:kind', 'noun.defined_by_kind', 'formula'),
			at('tmp:scale', 'noun.defined_by_type', 'formula'),
			at('tmp:currency', 'noun.defined_by_type', 'formula'),
			at('tmp:range', 'noun.defined_by_type', 'formula'),
			at('tmp:untyped', 'noun.defined_by_type', 'formula'),
			// 另一個 enum 名詞的值 ID 不同：值相同也不算相同。
			at('tmp:enum', 'noun.defined_by_type', 'output'),
			at('tmp:bool', 'noun.defined_by_type', 'predicate'),
		].sort())
	})

	it('warns when the definition\'s Rule is deleted, and only warns when the noun itself is deleted', async () => {
		const { engine, ids } = await shop()
		await softDelete(engine, 'rule', ids['tmp:r1']!)
		const found = brief(await validate(engine), ['noun.defined_by'])
		expect([...found].sort()).toEqual([
			['warning', 'noun.defined_by_deleted', ids['tmp:fee']!, '/definedBy/formula'],
			['warning', 'noun.defined_by_deleted', ids['tmp:free']!, '/definedBy/predicate'],
		].sort())
		const more = await write(engine, [{ op: 'create', kind: 'noun', alias: 'tmp:bad', data: noun('bad', twd, { definedBy: { formula: newId() } }) }])
		await softDelete(engine, 'noun', more.aliases['tmp:bad']!)
		expect(brief(await validate(engine), ['noun.defined_by']).filter(item => item[2] === more.aliases['tmp:bad'])).toEqual([['warning', 'noun.defined_by_missing', more.aliases['tmp:bad']!, '/definedBy/formula']])
	})
})

describe('examples tables read computed nouns as expected values (acceptance 3; D468)', () => {
	it('compares computed nouns, outputs and downstream definitions with the computed values', async () => {
		const { engine, ids } = await shop([], [scenario('tmp:r3', [
			{ title: '滿千', source: 'requirement', values: { subtotal: '1200' }, expect: { 'shippingFee': '0', 'freeShipping': true, 'total': '1200', 'grade': 'A', 'premium': true, 'gradeA': true, 'perkTable.perk': true } },
			{ title: '未滿', source: 'requirement', values: { subtotal: '500' }, expect: { 'shippingFee': '60', 'freeShipping': false, 'total': '560', 'grade': 'B', 'premium': false, 'gradeA': false, 'perkTable.perk': false } },
			{ title: '算錯', source: 'requirement', values: { subtotal: '500' }, expect: { shippingFee: '0', total: '500', grade: 'A' } },
		])])
		const read = (await readSemanticNodeById(engine, ids['tmp:s']!)).view!
		const rows = read.examples!.rows!
		expect(rows.map(row => row.expects.map(item => [item.display, item.actual, item.status]))).toEqual([
			[['shippingFee', '0', 'consistent'], ['freeShipping', true, 'consistent'], ['total', '1200', 'consistent'], ['grade', 'A', 'consistent'], ['premium', true, 'consistent'], ['gradeA', true, 'consistent'], ['perkTable.perk', true, 'consistent']],
			[['shippingFee', '60', 'consistent'], ['freeShipping', false, 'consistent'], ['total', '560', 'consistent'], ['grade', 'B', 'consistent'], ['premium', false, 'consistent'], ['gradeA', false, 'consistent'], ['perkTable.perk', false, 'consistent']],
			[['shippingFee', '60', 'mismatch'], ['total', '560', 'mismatch'], ['grade', 'B', 'mismatch']],
		])
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:s'])
		expect(found.filter(item => item.level === 'error')).toEqual([])
		expect(found.filter(item => item.code === 'example.mismatch').length).toBe(3)
	})

	it('reports a computed noun as an input column and a noun without definedBy as an expected column (B)', async () => {
		const { engine, ids } = await shop([{ op: 'create', kind: 'noun', data: noun('discount', twd) }], [scenario('tmp:r3', [
			{ title: 'a', source: 'requirement', values: { subtotal: '1200', shippingFee: '0' }, expect: {} },
		], ['subtotal', 'shippingFee'], ['discount'])])
		const found = brief(await validate(engine), ['example.column_kind'])
		expect([...found].sort()).toEqual([
			['error', 'example.column_kind', ids['tmp:s']!, '/examples/expects/0/source'],
			['error', 'example.column_kind', ids['tmp:s']!, '/examples/inputs/1/source'],
		])
	})
})

describe('evaluate_expressions takes decision table outputs (D468)', () => {
	it('computes a predicate that reads an output from the output value given by name', async () => {
		const { engine } = await shop()
		const index = await indexOf(engine)
		const values = async (inputs: Readonly<Record<string, unknown>>) => (await evaluateInIndex(index, { definitions: ['gradeA', 'fee'], inputs })).results.map(item => [item.name, 'value' in item ? item.value : item.status])
		expect(await values({ 'gradeTable.grade': 'A', 'subtotal': '1200' })).toEqual([['gradeA', true], ['fee', '0']])
		expect(await values({ 'gradeTable.grade': 'B', 'subtotal': '999' })).toEqual([['gradeA', false], ['fee', '60']])
	})
})

describe('cycles through computed nouns and decision tables (acceptance 4; D468, D472)', () => {
	it('reports a cycle through a computed noun on the noun and on the Rule, even inside one Rule', async () => {
		const { engine, ids } = await shop([
			{ op: 'create', kind: 'noun', alias: 'tmp:loop', data: noun('loopValue', twd, { definedBy: { formula: 'loopFormula' } }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:loopRule', data: { parent: 'tmp:f', statement: '循環。', expression: {
				formulas: { loopFormula: { type: { noun: 'loopValue' }, expression: { op: 'add', args: [{ noun: 'loopValue' }, money('1')] } } },
			} } },
		])
		const found = brief(await validate(engine), ['semantic.dependency_cycle'])
		expect(found).toEqual(expect.arrayContaining([
			['error', 'semantic.dependency_cycle', ids['tmp:loop']!, '/definedBy/formula'],
		]))
		expect(found.some(item => item[2] === ids['tmp:loopRule'] && item[0] === 'error')).toBe(true)
		// 循環外的定義照常沒有錯誤。
		expect(found.filter(item => item[2] === ids['tmp:r1'] || item[2] === ids['tmp:r3'])).toEqual([])
	})

	it('reports two decision tables that read each other\'s outputs', async () => {
		const { engine, ids } = await shop()
		const first = await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:x', data: noun('xFlag', { type: 'boolean' }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:t1', data: { parent: ids['tmp:f']!, statement: 'T1。', decisionTable: { key: 'tableOne', inputs: ['xFlag'], outputs: [{ key: 'one', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'all', then: { one: true } }] } } },
		])
		const second = await write(engine, [
			{ op: 'create', kind: 'rule', alias: 'tmp:t2', data: { parent: ids['tmp:f']!, statement: 'T2。', decisionTable: { key: 'tableTwo', inputs: ['tableOne.one'], outputs: [{ key: 'two', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'all', then: { two: true } }] } } },
		])
		const t1 = first.aliases['tmp:t1']!
		const data = (await readSemanticNodeById(engine, t1)).view!.node.data
		await write(engine, [{ op: 'update', id: t1, data: { ...data, decisionTable: { ...(data.decisionTable as JsonObject), inputs: ['xFlag', 'tableTwo.two'] } } }], { [t1]: await revisionOf(engine, 'rule', t1) })
		const found = brief(await validate(engine), ['semantic.dependency_cycle'])
		expect([...found].sort()).toEqual([
			['error', 'semantic.dependency_cycle', t1, '/decisionTable/inputs/1/source/output'],
			['error', 'semantic.dependency_cycle', second.aliases['tmp:t2']!, '/decisionTable/inputs/0/source/output'],
		].sort())
	})
})

describe('Impact and handoff follow definedBy, { output } and set of (acceptance 5; 21 §5, D330, D362, D468)', () => {
	it('affects the Rules downstream of a computed noun and of an output', async () => {
		const { engine, ids } = await shop([], [scenario('tmp:r3', [{ title: 'a', source: 'requirement', values: { subtotal: '500' }, expect: { total: '560' } }], ['subtotal'], ['total'])])
		const index = await indexOf(engine)
		const affected = (sources: readonly string[]) => computeImpact(index, sources, PRODUCT_IMPACT_POLICY).map(item => item.id)
		// 運費公式改了 → 運費名詞 → 讀它的總額（另一條 Rule）和預期總額的例子列。
		const fromFee = affected([ids['tmp:r1']!])
		expect(fromFee).toContain(ids['tmp:r3'])
		const row = ((await stored(engine, 'scenario', ids['tmp:s']!)).examples as { rows: { id: string }[] }).rows[0]!.id
		expect(fromFee).toContain(row)
		// 等級表改了 → 讀它的輸出的 Predicate（`{ output }`、由輸出算出的名詞）和權益表。
		const fromTable = affected([ids['tmp:r2']!])
		expect(fromTable).toEqual(expect.arrayContaining([ids['tmp:r3'], ids['tmp:r4']]))
	})

	it('follows set of transitively: an enum noun change affects a formula that reads only the set noun', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const result = await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:tier', data: noun('memberTier', { type: 'enum', values: ['gold', 'silver'] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:held', data: noun('heldTiers', { type: 'set', of: 'tmp:tier' }) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S。' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: 'R。', expression: { predicates: { noTier: { predicate: { op: 'isEmpty', args: [{ noun: 'heldTiers' }] } } } } } },
		])
		const affected = computeImpact(await indexOf(engine), [result.aliases['tmp:tier']!], PRODUCT_IMPACT_POLICY)
		expect(affected.find(item => item.id === result.aliases['tmp:r'])?.via.map(via => via.relation)).toContain('expression.dependency')
	})

	it('expands the definitions behind a computed noun in a handoff and pins them', async () => {
		const { engine, ids } = await shop()
		const index = await indexOf(engine)
		const expansion = expandHandoffScope(index, ids['tmp:r3']!)
		const r1 = await stored(engine, 'rule', ids['tmp:r1']!)
		const fee = elementId(r1, 'formulas', 'fee')
		const isFree = elementId(r1, 'predicates', 'isFree')
		const table = (await stored(engine, 'rule', ids['tmp:r2']!)).decisionTable as { id: string }
		const expanded = expansion.definitions.map(entry => entry.id)
		expect(expanded).toEqual(expect.arrayContaining([ids['tmp:fee'], ids['tmp:free'], ids['tmp:grade'], fee, isFree, table.id]))
		const pinned = pinHandoff(index, PRODUCT_IMPACT_POLICY, expansion, { gitCommit: '0'.repeat(40) }).resources.map(item => item.ref)
		expect(pinned).toEqual(expect.arrayContaining([ids['tmp:fee'], fee, isFree, table.id]))
	})
})

describe('focused validation equals the whole Workspace (acceptance 6)', () => {
	it('gives the same diagnostics for each file, with errors from definedBy, cycles and columns', async () => {
		const { engine, ids } = await shop([
			{ op: 'create', kind: 'noun', alias: 'tmp:loop', data: noun('loopValue', twd, { definedBy: { formula: 'loopFormula' } }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:loopRule', data: { parent: 'tmp:f', statement: '循環。', expression: {
				formulas: { loopFormula: { type: { noun: 'loopValue' }, expression: { op: 'add', args: [{ noun: 'loopValue' }, money('1')] } } },
			} } },
			{ op: 'create', kind: 'noun', alias: 'tmp:scale', data: noun('feeScale', { ...twd, scale: 2 }, { definedBy: { formula: 'fee' } }) },
		], [scenario('tmp:r3', [
			{ title: 'a', source: 'requirement', values: { subtotal: '500' }, expect: { 'total': '500', 'grade': 'B', 'perkTable.perk': false } },
		], ['subtotal'], ['total', 'grade', 'perkTable.perk'])])
		const full = await validate(engine)
		expect(full.some(item => item.code === 'semantic.dependency_cycle')).toBe(true)
		expect(full.some(item => item.code === 'noun.defined_by_type')).toBe(true)
		expect(full.some(item => item.code === 'example.mismatch')).toBe(true)
		const files = [
			...['tmp:subtotal', 'tmp:fee', 'tmp:free', 'tmp:grade', 'tmp:loop', 'tmp:scale'].map(alias => `semantic/nouns/${ids[alias]}.json`),
			...['tmp:r1', 'tmp:r2', 'tmp:r3', 'tmp:r4', 'tmp:loopRule'].map(alias => `semantic/rules/${ids[alias]}.json`),
			`semantic/scenarios/${ids['tmp:s']}.json`,
		]
		for (const file of files) {
			clearFocusedCache()
			const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
			expect(focused, file).toEqual(full.filter(item => item.file === file))
		}
	})
})
