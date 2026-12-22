import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { expandHandoffScope } from '../src/platform/handoff/expansion'
import { pinHandoff } from '../src/platform/handoff/pinned'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { ruleBoundaries } from '../src/platform/semantic/boundary-coverage'
import { evaluateInIndex, rulePropertyViews } from '../src/platform/semantic/expression-reads'
import { indexWorld } from '../src/platform/semantic/index-contributors'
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
// D486（review 之後 owner 的決定）：(1) 性質的 `followUp` 不能寫由定義算出的名詞（B 級）；(2) 同一批寫入裡 `{ output }` 照整批套用後的名稱解析；
// (3) 交接展開進來的定義上的 B 級 error 和指到已軟刪除定義的失效關聯擋 G2。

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
 * 分兩批寫：第二批把等級名詞改成由等級表的輸出算（改寫的路徑），也讓測試可以在任一批加東西。同一批新建的表的輸出也能用名稱讀（D486 (2)，下面另有測試）。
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
		// 訊息寫名詞的 key，不寫 ID。
		const input = (await validate(engine)).find(item => item.code === 'example.column_kind' && item.path === '/examples/inputs/1/source')!
		expect(input.message).toContain('the noun shippingFee,')
		expect(input.message).not.toContain(ids['tmp:fee']!)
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

describe('review fixes (D486)', () => {
	const feeTable = (parent: string): SemanticOperation => ({ op: 'create', kind: 'rule', alias: 'tmp:feeTable', data: { parent, statement: '運費高就提醒。', decisionTable: { key: 'feeTable', inputs: ['shippingFee'], outputs: [{ key: 'warn', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [
		{ key: 'high', when: { shippingFee: { gte: '50' } }, then: { warn: true } },
		{ key: 'otherwise', then: { warn: false } },
	] } } })

	it('checks examples when a table column reads a computed noun whose formula is typed { noun: <that noun> }, without recursing (review 1)', async () => {
		// 運費公式的型別寫 `{ noun: shippingFee }`（D485 教的寫法）：運費名詞只當型別讀，不是公式讀值的名詞，找「給齊輸入的表」時不能繞回自己。
		const { engine, ids } = await shop([feeTable('tmp:f')])
		const { aliases } = await write(engine, [scenario(ids['tmp:r1']!, [
			{ title: '未滿', source: 'requirement', values: { subtotal: '500' }, expect: { 'shippingFee': '60', 'feeTable.warn': true } },
		], ['subtotal'], ['shippingFee', 'feeTable.warn'])])
		const read = (await readSemanticNodeById(engine, aliases['tmp:s']!)).view!
		expect(read.examples!.rows!.map(row => row.expects.map(item => [item.display, item.actual, item.status]))).toEqual([[['shippingFee', '60', 'consistent'], ['feeTable.warn', true, 'consistent']]])
		// 這一列給了運費表要的全部輸入（小計算出運費，D380）：只當型別讀的運費名詞不算運費公式要的輸入。
		expect(read.examples!.rows![0]!.tables).toContainEqual({ table: 'feeTable', status: 'consistent' })
		expect((await validate(engine)).filter(item => item.level === 'error')).toEqual([])
		expect(computeImpact(await indexOf(engine), [ids['tmp:r1']!], PRODUCT_IMPACT_POLICY).map(item => item.id)).toContain(ids['tmp:feeTable'])
	})

	it('reports a property followUp on a computed noun (B) and does not prove a claim that ignores the followUp value (review 2, D486 (1))', async () => {
		const { engine, ids } = await shop([{ op: 'create', kind: 'rule', alias: 'tmp:p', data: { parent: 'tmp:f', statement: '改運費。', expression: { properties: {
			wrong: { followUp: { shippingFee: money('5') }, holds: { op: 'neq', args: [{ noun: 'shippingFee', run: 'followUp' }, money('5')] } },
		} } } }])
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:p'])
		const property = Object.keys(((await stored(engine, 'rule', ids['tmp:p']!)).expression as JsonObject).properties as JsonObject)[0]!
		expect(found.map(item => [item.level, item.code, item.path])).toEqual([['error', 'property.follow_up_computed', `/expression/properties/${property}/followUp/${ids['tmp:fee']}`]])
		// 不證、不抽樣：沒有任何結果說它成立。
		expect((await rulePropertyViews(indexWorld(await indexOf(engine)), ids['tmp:p']!)).flatMap(view => view.checks ?? [])).toEqual([])
	})

	it('resolves { output } names in one batch after the whole batch applies: new tables, renamed outputs and a new output taking the old name (review 4, D486 (2))', async () => {
		const { engine, ids } = await shop()
		const r2 = ids['tmp:r2']!
		const before = (await stored(engine, 'rule', r2)).decisionTable as { outputs: { id: string }[] }
		const data = (await readSemanticNodeById(engine, r2)).view!.node.data as JsonObject & { decisionTable: JsonObject & { outputs: JsonObject[]; rules: (JsonObject & { then: JsonObject })[] } }
		const table = data.decisionTable
		const result = await write(engine, [
			// 同一批把 grade 改名成 level、再新增 grade：`gradeTable.grade` 指到新增的那個。
			{ op: 'update', id: r2, data: { ...data, decisionTable: { ...table, outputs: [{ ...table.outputs[0]!, key: 'level' }, { key: 'grade', type: { type: 'boolean' } }], rules: table.rules.map(rule => ({ ...rule, then: { level: rule.then.grade, grade: true } })) } } },
			{ op: 'create', kind: 'noun', alias: 'tmp:flag', data: noun('gradeFlag', { type: 'boolean' }, { definedBy: { output: 'gradeTable.grade' } }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:reader', data: { parent: ids['tmp:f']!, statement: '讀新的輸出。', expression: { predicates: { flagged: { predicate: { op: 'eq', args: [{ output: 'gradeTable.grade' }, { literal: { type: 'boolean', value: true } }] } } } } } },
			// 同一批新建的表，和讀它的輸出的公式、決策表。
			{ op: 'create', kind: 'rule', alias: 'tmp:newTable', data: { parent: ids['tmp:f']!, statement: '大單。', decisionTable: { key: 'bigTable', inputs: ['subtotal'], outputs: [{ key: 'big', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'a', when: { subtotal: { gte: '10' } }, then: { big: true } }, { key: 'b', then: { big: false } }] } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:down', data: { parent: ids['tmp:f']!, statement: '讀大單。', expression: { predicates: { isBig: { predicate: { op: 'eq', args: [{ output: 'bigTable.big' }, { literal: { type: 'boolean', value: true } }] } } } }, decisionTable: { key: 'downTable', inputs: ['bigTable.big'], outputs: [{ key: 'z', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'a', then: { z: true } }] } } },
		], { [r2]: await revisionOf(engine, 'rule', r2) })
		const after = ((await stored(engine, 'rule', r2)).decisionTable as { outputs: { id: string; key: string }[] }).outputs
		expect(after.map(output => output.key)).toEqual(['level', 'grade'])
		expect(after[0]!.id).toBe(before.outputs[0]!.id)
		const added = after[1]!.id
		expect((await stored(engine, 'noun', result.aliases['tmp:flag']!)).definedBy).toEqual({ output: added })
		expect(JSON.stringify((await stored(engine, 'rule', result.aliases['tmp:reader']!)).expression)).toContain(`{"output":"${added}"}`)
		const big = ((await stored(engine, 'rule', result.aliases['tmp:newTable']!)).decisionTable as { outputs: { id: string }[] }).outputs[0]!.id
		const down = await stored(engine, 'rule', result.aliases['tmp:down']!)
		expect(JSON.stringify(down.expression)).toContain(`{"output":"${big}"}`)
		expect((down.decisionTable as { inputs: { source: unknown }[] }).inputs[0]!.source).toEqual({ output: big })
		// 讀等級的名詞照舊指到原本的輸出（改名之後是 level）。
		expect((await readSemanticNodeById(engine, ids['tmp:grade']!)).view!.node.data.definedBy).toEqual({ output: 'gradeTable.level' })
	})

	it('checks a written element ID against the content before the batch in both rounds (review 4)', async () => {
		// 同一批有決策表時名稱換兩輪；第二輪沿用第一輪配發的 ID，但明寫的 ID 是不是這條 Rule 自己的，照寫入前的內容判斷：拿掉 Predicate、把它的 ID 給新的公式照樣拒絕。
		const { engine, ids } = await shop()
		const r1 = ids['tmp:r1']!
		const isFree = elementId(await stored(engine, 'rule', r1), 'predicates', 'isFree')
		const data = (await readSemanticNodeById(engine, r1)).view!.node.data as JsonObject & { expression: JsonObject & { formulas: JsonObject } }
		const codes = await refusal(write(engine, [
			{ op: 'update', id: r1, data: { ...data, expression: { formulas: { ...data.expression.formulas, stolen: { id: isFree, type: twd, expression: money('1') } } } } },
			{ op: 'create', kind: 'rule', data: { parent: ids['tmp:f']!, statement: '另一張表。', decisionTable: { key: 'otherTable', inputs: ['subtotal'], outputs: [{ key: 'o', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'a', then: { o: true } }] } } },
		], { [r1]: await revisionOf(engine, 'rule', r1) }))
		expect(codes).toContainEqual(['semantic.expression_invalid', expect.stringContaining('/stolen/id')])
	})

	it('blocks the handoff on B errors and dangling links of expanded nouns and definitions (review 6, D486 (3))', async () => {
		const { engine, ids } = await shop([
			// 型別和定義不同的名詞（B 級），由範圍內的 Rule 讀。
			{ op: 'create', kind: 'noun', alias: 'tmp:bad', data: noun('freeCount', { type: 'integer' }, { definedBy: { predicate: 'isFree' } }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:scope', data: { parent: 'tmp:f', statement: '讀 freeCount。', expression: { formulas: { twice: { type: { type: 'integer' }, expression: { op: 'mul', args: [{ noun: 'freeCount' }, { literal: { type: 'integer', value: '2' } }] } } } } } },
		])
		const readiness = async (scope: string) => (await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope, gitCommit: 'c', threads: async () => [] })).readiness.blocking.map(entry => [entry.kind, entry.finding.code, entry.finding.node])
		expect(await readiness(ids['tmp:scope']!)).toEqual([['validationError', 'noun.defined_by_type', ids['tmp:bad']]])
		// 權益表讀等級表的輸出；小計軟刪除之後，範圍外的等級表上的失效關聯擋交接（D110）。範圍外 Rule 上沒展開的內容不列。
		await softDelete(engine, 'noun', ids['tmp:subtotal']!)
		const blocking = await readiness(ids['tmp:r4']!)
		expect(blocking).toContainEqual(['danglingLink', 'decision_table.source_deleted', ids['tmp:r2']])
		expect(blocking.every(entry => entry[2] !== ids['tmp:r3'])).toBe(true)
		// 運費公式所在的 Rule 軟刪除：讀運費的範圍裡，展開的運費名詞上的 noun.defined_by_deleted 擋交接。
		await softDelete(engine, 'rule', ids['tmp:r1']!)
		expect(await readiness(ids['tmp:r3']!)).toContainEqual(['danglingLink', 'noun.defined_by_deleted', ids['tmp:fee']])
	})

	it('blocks the handoff when the of of an expanded set noun is soft-deleted (D486 (3))', async () => {
		const { engine, ids } = await shop([
			{ op: 'create', kind: 'noun', alias: 'tmp:colour', data: noun('colour', { type: 'enum', values: ['R', 'G'] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:colours', data: noun('colours', { type: 'set', of: 'colour' }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:scope', data: { parent: 'tmp:f', statement: '幾個顏色。', expression: { formulas: { many: { type: { type: 'integer' }, expression: { op: 'count', arg: { noun: 'colours' } } } } } } },
		])
		await softDelete(engine, 'noun', ids['tmp:colour']!)
		const blocking = (await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:scope']!, gitCommit: 'c', threads: async () => [] })).readiness.blocking
		expect(blocking.map(entry => [entry.kind, entry.finding.code, entry.finding.node])).toContainEqual(['danglingLink', 'noun.set_of_deleted', ids['tmp:colours']])
	})

	it('does not block on references in the definition text of an expanded noun (D486 (4))', async () => {
		const { engine, ids } = await shop([
			{ op: 'create', kind: 'rule', alias: 'tmp:other', data: { parent: 'tmp:f', statement: '另一條。' } },
			{ op: 'create', kind: 'noun', alias: 'tmp:linked', data: { key: 'linked', title: '有引用', definition: '見 {{ref:tmp:other}}。', type: twd } },
			{ op: 'create', kind: 'rule', alias: 'tmp:scope', data: { parent: 'tmp:f', statement: '讀 linked。', expression: { formulas: { useIt: { type: twd, expression: { noun: 'linked' } } } } } },
		])
		await softDelete(engine, 'rule', ids['tmp:other']!)
		// 名詞本身照 D110 有失效關聯的診斷（merge 時警告），但交接只列參照、不擋。
		expect((await validate(engine)).some(item => item.node === ids['tmp:linked'] && item.path.startsWith('/definition/'))).toBe(true)
		const blocking = (await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:scope']!, gitCommit: 'c', threads: async () => [] })).readiness.blocking
		expect(blocking.filter(entry => entry.finding.node === ids['tmp:linked'])).toEqual([])
	})

	it('does not make a table over a noun computed from a constant a candidate of every Scenario: the row gives it no value (D380)', async () => {
		const { engine, ids } = await shop([
			{ op: 'create', kind: 'noun', alias: 'tmp:floor', data: noun('feeFloor', twd, { definedBy: { formula: 'floorFee' } }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:floorRule', data: { parent: 'tmp:f', statement: '底價。', expression: { formulas: { floorFee: { type: { noun: 'feeFloor' }, expression: money('10') } } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:viaNoun', data: { parent: 'tmp:f', statement: '讀底價。', decisionTable: { key: 'viaNoun', inputs: ['feeFloor'], outputs: [{ key: 'h', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'a', then: { h: true } }] } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:mixed', data: { parent: 'tmp:f', statement: '讀底價和小計。', decisionTable: { key: 'mixed', inputs: ['feeFloor', 'subtotal'], outputs: [{ key: 'h', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'a', then: { h: true } }] } } },
			{ op: 'create', kind: 'noun', data: noun('unrelated', { type: 'boolean' }) },
		])
		const tablesOf = async (inputs: readonly string[], values: JsonObject) => {
			const { aliases } = await write(engine, [{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 'x', given: ['g'], when: ['w'], then: ['t'], demonstrates: [ids['tmp:r1']!], examples: { inputs: [...inputs], expects: [], rows: [{ source: 'requirement', values, expect: {} }] } } }])
			return (await readSemanticNodeById(engine, aliases['tmp:s']!)).view!.examples!.rows![0]!.tables.map(item => item.table)
		}
		expect(await tablesOf(['unrelated'], { unrelated: true })).toEqual([])
		// 給了小計：讀小計的表（也讀常數算出的底價）照舊是候選，只讀底價的不是。
		const withSubtotal = await tablesOf(['subtotal'], { subtotal: '500' })
		expect(withSubtotal).toContain('mixed')
		expect(withSubtotal).not.toContain('viaNoun')
	})

	it('proves and samples through the substituted definition: a range claim holds only because the noun is computed (review 7)', async () => {
		// 運費名詞的型別沒有上限；運費公式只算得出 0 或 60。代換之後 0..60 的主張成立、0..59 有反例；沒有代換時兩個都會報。
		const { engine, ids } = await shop([{ op: 'create', kind: 'rule', alias: 'tmp:c', data: { parent: 'tmp:f', statement: '運費的範圍。', expression: { formulas: {
			capped: { type: { ...twd, min: '0', max: '60' }, expression: { noun: 'shippingFee' } },
			tight: { type: { ...twd, min: '0', max: '59' }, expression: { noun: 'shippingFee' } },
		} } } }])
		const rule = await stored(engine, 'rule', ids['tmp:c']!)
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:c'] && item.code === 'formula.result_out_of_range')
		expect(found.map(item => item.path)).toEqual([`/expression/formulas/${elementId(rule, 'formulas', 'tight')}`])
		expect(found[0]!.message).toContain('"0"')
	})

	it('refuses a value for a noun read only as a formula type, like a substituted noun (review suggestion)', async () => {
		const { engine, ids } = await shop()
		const index = await indexOf(engine)
		const result = await evaluateInIndex(index, { definitions: ['fee'], inputs: { subtotal: '1200', shippingFee: '0' } })
		expect(result.diagnostics?.map(item => item.code)).toEqual(['expression.input_unexpected'])
		expect((await evaluateInIndex(index, { definitions: ['fee'], inputs: { subtotal: '1200' } })).results.map(item => 'value' in item ? item.value : item.status)).toEqual(['0'])
		// 和決策表一起試算時也一樣。
		const withTable = await evaluateInIndex(index, { definitions: ['fee', 'gradeTable'], inputs: { subtotal: '1200', shippingFee: '0' } })
		expect(withTable.diagnostics?.map(item => [item.code, item.path])).toEqual([['expression.input_unexpected', `/${ids['tmp:fee']}`]])
	})

	it('does not count the range ends of computed nouns or nouns read only as a type as boundaries to cover (review suggestion)', async () => {
		const { engine, ids } = await shop([
			{ op: 'create', kind: 'noun', alias: 'tmp:floor', data: noun('feeFloor', { ...twd, min: '0', max: '100' }, { definedBy: { formula: 'floorFee' } }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:floorRule', data: { parent: 'tmp:f', statement: '底價。', expression: { formulas: { floorFee: { type: { noun: 'feeFloor' }, expression: money('10') } } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:useFloor', data: { parent: 'tmp:f', statement: '底價加小計；底價高就提醒。', expression: { formulas: { doubled: { type: twd, expression: { op: 'add', args: [{ noun: 'feeFloor' }, { noun: 'subtotal' }] } } } },
				decisionTable: { key: 'floorTable', inputs: ['feeFloor'], outputs: [{ key: 'high', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'high', when: { feeFloor: { gte: '50' } }, then: { high: true } }, { key: 'otherwise', then: { high: false } }] } } },
		])
		const world = indexWorld(await indexOf(engine))
		const nounEnds = (rule: string) => ruleBoundaries(world, rule).ends.filter(end => end.kind === 'noun').map(end => [end.target, end.bound])
		expect(nounEnds(ids['tmp:useFloor']!)).toEqual([[ids['tmp:subtotal'], 'min']])
		expect(nounEnds(ids['tmp:floorRule']!)).toEqual([])
	})

	it('does not count the range ends of an ordinary noun read only as a formula type', async () => {
		const { engine, ids } = await shop([
			{ op: 'create', kind: 'noun', alias: 'tmp:cap', data: noun('feeCap', { ...twd, min: '0', max: '100' }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:capRule', data: { parent: 'tmp:f', statement: '上限型別。', expression: { formulas: { capped: { type: { noun: 'feeCap' }, expression: money('10') } } } } },
		])
		const ends = ruleBoundaries(indexWorld(await indexOf(engine)), ids['tmp:capRule']!).ends
		expect(ends.filter(end => end.kind === 'noun')).toEqual([])
		// 公式自己宣告的值域照算（型別是 feeCap 的值域）。
		expect(ends.filter(end => end.kind === 'formula').map(end => end.bound)).toEqual(['min', 'max'])
	})

	it('points a row at the dependency cycle instead of calling the cyclic noun a missing input column (review suggestion)', async () => {
		const { engine, ids } = await shop([
			{ op: 'create', kind: 'noun', alias: 'tmp:loop', data: noun('loopValue', twd, { definedBy: { formula: 'loopFormula' } }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:loopRule', data: { parent: 'tmp:f', statement: '循環。', expression: {
				formulas: { loopFormula: { type: { noun: 'loopValue' }, expression: { op: 'add', args: [{ noun: 'loopValue' }, money('1')] } } },
				predicates: { loopBig: { predicate: { op: 'gte', args: [{ noun: 'loopValue' }, { noun: 'subtotal' }] } } },
			} } },
		])
		const { aliases } = await write(engine, [scenario(ids['tmp:loopRule']!, [{ title: 'a', source: 'requirement', values: { subtotal: '1' }, expect: { loopBig: true } }], ['subtotal'], ['loopBig'])])
		const messages = (await validate(engine)).filter(item => item.node === aliases['tmp:s'] && item.code.startsWith('example.')).map(item => item.message)
		expect(messages.some(message => message.includes('is on a dependency cycle'))).toBe(true)
		expect(messages.some(message => message.includes('not an input column'))).toBe(false)
	})
})
