import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { AstBuilder, compile, GherkinClassicTokenMatcher, Parser } from '@cucumber/gherkin'
import { IdGenerator } from '@cucumber/messages'
import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { newKnownContradictions } from '../src/platform/derived-index/merge-check'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge } from '../src/platform/derived-index/validate'
import { computeImpact } from '../src/platform/impact/impact'
import { ownChangesSince, pinDigests, semanticDiff } from '../src/platform/impact/semantic-diff'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { EXAMPLES_MAX_COLUMNS, EXAMPLES_MAX_ROWS, validateExamplesField } from '../src/platform/semantic/examples'
import { checkExamples } from '../src/platform/semantic/examples-check'
import { evaluateInIndex } from '../src/platform/semantic/expression-reads'
import { exportGherkin } from '../src/platform/semantic/gherkin'
import { exampleRowDependencies } from '../src/platform/semantic/expression-impact'
import { indexExamplesContext, indexWorld } from '../src/platform/semantic/index-contributors'
import type { LegacyLifecycleInput } from '../src/platform/semantic/lifecycle-import'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { EXAMPLE_ROW_KIND, PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { changedByChangeSet } from '../src/server/projects/impact'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, refusal, refusalOf, revisionOf, stored, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（W-03f，docs/plan/phase-1.md 的 W-03f 列；11 §2「例子表」「值的佔位」、§6「例子列的來源標示」、§7.4「各診斷的歸屬」，21 §2、§5，27 §3、§4）：
// (1) 例子表照 11 §2；呼叫端可以帶回列的 ID、整份取代依 `title` 對應、拿掉就是刪除、`source` 必填（D356）。
// (2) 那一節的寫入時拒絕；值的佔位照 11 §2，`semantic.step_value_not_supported` 拿掉（另見 semantic-fragments.test.ts）。
// (3) validate：欄的來源、值的型別和範圍、範例資料的引用（D318、D314、D333、D110）。
// (4) 一致性檢查的診斷和歸屬照 11 §7.4（D312 第 5 點、D314、D371）。
// (5) Lifecycle 上的位置：`eventPath` 加上狀態欄，同一份 Lifecycle 只能用其中一種（D354）；路徑上有 guard 的條件事件用那一刻的快照和這一列的值求決策，
//     決策產生的條件事件和路徑不同是已知矛盾（11 §7.4 的推得）。
// (6) 矛盾附上 `source` 的提示（D345 第 5 點、D356）。
// (7) Gherkin：每一列一個 Scenario，`@spec:id:<列 ID>`、`@spec:examples:<Scenario ID>`、`@spec:demonstrates:`，佔位換成值，能被 `@cucumber/gherkin` 解析
//     （D321、D250）。
// (8) Impact、D149、D152 以列為單位，Scenario 的 digest 不含 `examples.rows`；遞移的 Impact 加上例子列（D357、D356、D330）。Review 錨定在列上和影響確認串的
//     「Scenario 加列」在 platform-projects-reviews.test.ts、review-archive-format.test.ts、platform-database-migrations.test.ts。
// (9) 結束條件 3 的 fixture：decision-tables-exit.test.ts 等照舊通過（這個 PR 沒有改它們）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

const newId = createUuidV7Generator()

/** 付款的 Lifecycle（根是 FSM）：draft → awaitingPayment → paid／rejected；付款被接受、被拒絕是條件事件。 */
const PAYMENT: LegacyLifecycleInput = {
	subject: { title: '付款', summary: '訂單的付款狀態。' },
	model: { kind: 'fsm', id: 'payment', initial: 'draft', states: { draft: { on: { submit: 'awaitingPayment' } }, awaitingPayment: { on: { paymentAccepted: 'paid', paymentRejected: 'rejected' } }, paid: {}, rejected: {} } },
	events: { paymentAccepted: { condition: true }, paymentRejected: { condition: true } },
}

/** 訂單的名詞和公式（設計第三版 §2.10），加上付款金額、付款的 Lifecycle、付款決策表（帶 guard）和依付款狀態決定能不能改的表。 */
const BASE: readonly SemanticOperation[] = [
	...ORDER_NOUNS,
	{ op: 'create', kind: 'noun', alias: 'tmp:paymentAmount', data: { key: 'paymentAmount', title: '付款金額', definition: '顧客付款的金額。', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:note', data: { key: 'note', title: '備註', definition: '只有文字定義的名詞。' } },
	...ORDER_RULES,
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:payment', data: keyViewOf(PAYMENT) },
	{ op: 'create', kind: 'rule', alias: 'tmp:decision', data: { parent: 'tmp:order', statement: '信用卡付款都接受；貨到付款 20000 元以下接受，超過拒絕。',
		anchors: [{ lifecycleId: 'tmp:payment', event: 'paymentAccepted', kind: 'condition' }, { lifecycleId: 'tmp:payment', event: 'paymentRejected', kind: 'condition' }],
		decisionTable: { key: 'paymentDecision', inputs: ['paymentMethod', 'paymentAmount'], outputs: [{ key: 'allowed', type: { type: 'boolean' } }, { key: 'reason', type: { type: 'enum', values: ['none', 'cashOnDeliveryLimit'] } }], hitPolicy: 'first',
			rules: [
				{ key: 'card', when: { paymentMethod: 'card' }, then: { allowed: true, reason: 'none' } },
				{ key: 'codSmall', when: { paymentMethod: 'cashOnDelivery', paymentAmount: { lte: '20000' } }, then: { allowed: true, reason: 'none' } },
				{ key: 'codLarge', when: { paymentMethod: 'cashOnDelivery' }, then: { allowed: false, reason: 'cashOnDeliveryLimit' } },
			],
			guards: [{ event: 'paymentAccepted', output: 'allowed', values: [true] }, { event: 'paymentRejected', output: 'allowed', values: [false] }] } } },
	{ op: 'create', kind: 'rule', alias: 'tmp:edit', data: { parent: 'tmp:order', statement: '只有草稿能改。',
		decisionTable: { key: 'canEdit', inputs: [{ lifecycleId: 'tmp:payment' }], outputs: [{ key: 'editable', type: { type: 'boolean' } }], hitPolicy: 'first',
			rules: [{ key: 'draft', when: { payment: 'draft' }, then: { editable: true } }, { key: 'otherwise', then: { editable: false } }] } } },
]

type Ids = Readonly<Record<string, string>>

async function workspace(extra: readonly SemanticOperation[] = []): Promise<Readonly<{ engine: FileNativePersistence; root: string; ids: Ids; later: (operations: readonly SemanticOperation[], revisions?: Readonly<Record<string, string>>) => ReturnType<typeof write> }>> {
	const { engine, root } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...BASE, ...extra])
	const ids = result.aliases
	// 之後的批次：BASE 的代號（例如 `scenario()` 預設的 `tmp:shipping`）換成配發的 ID；`alias` 欄位本身不換。
	const swap = (value: unknown, key?: string): unknown => {
		if (typeof value === 'string') return key !== 'alias' && Object.hasOwn(ids, value) ? ids[value] : value
		if (Array.isArray(value)) return value.map(item => swap(item))
		if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, swap(item, field)]))
		return value
	}
	const later = (operations: readonly SemanticOperation[], revisions: Readonly<Record<string, string>> = {}) => write(engine, swap(operations) as SemanticOperation[], revisions)
	return { engine, root, ids, later }
}

const scenario = (data: JsonObject, alias = 'tmp:s'): SemanticOperation => ({ op: 'create', kind: 'scenario', alias, data: { title: '運費', when: ['顧客結帳'], then: ['看到運費'], demonstrates: ['tmp:shipping'], ...data } })

const shippingExamples = (rows: readonly JsonObject[] = [
	{ title: '折扣後 999', source: 'requirement', values: { items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' }, expect: { shipping: '80' } },
	{ title: '剛好 1000', source: 'requirement', values: { items: [{ unitPrice: '500', quantity: '2' }], coupon: '0' }, expect: { shipping: '0' } },
]): JsonObject => ({ inputs: ['items', 'coupon'], expects: ['shipping'], rows: rows as JsonObject[] })

type StoredTable = JsonObject & { inputs: JsonObject[]; expects: JsonObject[]; rows: (JsonObject & { id: string; values: JsonObject; expect: JsonObject })[] }
const examplesOf = (data: JsonObject) => data.examples as StoredTable

/** 只留例子表的診斷，精簡成 `[level, kind, code, path]`。 */
function brief(list: readonly ValidationDiagnostic[]): readonly (readonly [string, string, string, string])[] {
	return list.filter(item => item.code.startsWith('example.') || item.code === 'formula.result_out_of_range').map(item => [item.level, item.kind ?? '', item.code, item.path] as const)
}

function parse(content: string) {
	const document = new Parser(new AstBuilder(IdGenerator.incrementing()), new GherkinClassicTokenMatcher()).parse(content)
	return { document, pickles: compile(document, 'export.feature', IdGenerator.incrementing()) }
}

describe('examples table format and row identity (W-03f acceptance 1; 11 §2, D356)', () => {
	it('stores columns and rows by element ID, values by IDs and canonical decimals, and reads back a key view that writes back byte for byte', async () => {
		const { engine, root, ids } = await workspace([scenario({ given: ['購物車明細 {{value:items}}，折價券 {{value:coupon}} 元'], then: ['運費是 {{value:shipping}} 元'], examples: shippingExamples([
			{ title: '折扣後 999', source: 'requirement', values: { items: [{ unitPrice: '999.00', quantity: '1' }], coupon: '0' }, expect: { shipping: '80.0' } },
		]) })])
		const id = ids['tmp:s']!
		const data = await stored(engine, 'scenario', id)
		const examples = examplesOf(data)
		const items = await stored(engine, 'noun', ids['tmp:items']!)
		const fields = ((items.type as JsonObject).fields as JsonObject[]).map(field => field.id as string)
		expect(examples.inputs.map(column => column.source)).toEqual([{ noun: ids['tmp:items'] }, { noun: ids['tmp:coupon'] }])
		const shipping = Object.entries(((await stored(engine, 'rule', ids['tmp:shipping']!)).expression as JsonObject).formulas as JsonObject).find(([, formula]) => (formula as JsonObject).key === 'shipping')![0]
		expect(examples.expects.map(column => column.source)).toEqual([{ formula: shipping }])
		const [itemsColumn, couponColumn] = examples.inputs.map(column => column.id as string)
		const shippingColumn = examples.expects[0]!.id as string
		// 值存 ID（list 的欄位 ID），數值轉成正規形式（D369）。
		expect(examples.rows[0]).toEqual({ id: examples.rows[0]!.id, title: '折扣後 999', source: 'requirement', values: { [itemsColumn!]: [{ [fields[0]!]: '999', [fields[1]!]: '1' }], [couponColumn!]: '0' }, expect: { [shippingColumn]: '80' } })
		// 步驟的值佔位存欄 ID。
		expect(data.given).toEqual([{ text: [{ text: '購物車明細 ' }, { value: itemsColumn }, { text: '，折價券 ' }, { value: couponColumn }, { text: ' 元' }] }])
		// 讀取的 key 檢視：欄寫名稱、列以顯示名稱為 key；stepsText 裡的佔位寫欄的名稱。原樣寫回，存檔逐字相同。
		const before = await readFile(join(root, 'semantic', 'scenarios', `${id}.json`), 'utf8')
		const read = (await readSemanticNodeById(engine, id)).view!
		expect(read.node.data.examples).toEqual({
			inputs: [{ id: itemsColumn, source: 'items' }, { id: couponColumn, source: 'coupon' }],
			expects: [{ id: shippingColumn, source: 'shipping' }],
			rows: [{ id: examples.rows[0]!.id, title: '折扣後 999', source: 'requirement', values: { items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' }, expect: { shipping: '80' } }],
		})
		expect(read.node.stepsText?.given).toEqual(['購物車明細 {{value:items}}，折價券 {{value:coupon}} 元'])
		const { title, given, when, then, demonstrates, examples: keyView } = read.node.data
		await write(engine, [{ op: 'update', id, data: { title, given, when, then, demonstrates, examples: keyView } as JsonObject }], { [id]: read.resource.revision })
		expect(await readFile(join(root, 'semantic', 'scenarios', `${id}.json`), 'utf8')).toBe(before)
	})

	it('keeps a row\'s ID by its title on a rewrite without ids, takes back a written id, refuses an id something else uses, and deletes a row left out (D356)', async () => {
		const { engine, ids } = await workspace([scenario({ examples: shippingExamples() }), scenario({ examples: shippingExamples() }, 'tmp:other')])
		const id = ids['tmp:s']!
		const first = examplesOf(await stored(engine, 'scenario', id)).rows
		const other = examplesOf(await stored(engine, 'scenario', ids['tmp:other']!)).rows
		const update = (rows: readonly JsonObject[]) => ({ op: 'update' as const, id, data: { title: '運費', when: ['顧客結帳'], then: ['看到運費'], demonstrates: [ids['tmp:shipping']!], examples: shippingExamples(rows) } })
		// 整份取代、沒帶 id：同 title 的列沿用 ID，沒有 title 的是新列；拿掉的列不留。
		await write(engine, [update([
			{ title: '剛好 1000', source: 'derived', values: { items: [{ unitPrice: '500', quantity: '2' }], coupon: '0' }, expect: { shipping: '0' } },
			{ source: 'requirement', values: { items: [{ unitPrice: '1', quantity: '1' }], coupon: '0' }, expect: {} },
		])], { [id]: await revisionOf(engine, 'scenario', id) })
		const rewritten = examplesOf(await stored(engine, 'scenario', id)).rows
		expect(rewritten[0]!.id).toBe(first[1]!.id)
		expect([first[0]!.id, first[1]!.id, ...other.map(row => row.id)]).not.toContain(rewritten[1]!.id)
		// 帶回原本的 ID 就是復原；新的、沒有人用的 UUIDv7 也可以；別處正在用的、格式不對的拒絕。
		const fresh = newId()
		const row = (extra: JsonObject) => ({ source: 'requirement', values: { items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' }, expect: {}, ...extra })
		expect(await refusal(write(engine, [update([row({ id: other[0]!.id })])], { [id]: await revisionOf(engine, 'scenario', id) }))).toEqual([['semantic.examples_invalid', '/operations/0/data/examples/rows/0/id']])
		expect(await refusal(write(engine, [update([row({ id: ids['tmp:coupon']! })])], { [id]: await revisionOf(engine, 'scenario', id) }))).toEqual([['semantic.examples_invalid', '/operations/0/data/examples/rows/0/id']])
		expect(await refusal(write(engine, [update([row({ id: 'not-an-id' })])], { [id]: await revisionOf(engine, 'scenario', id) }))).toEqual([['semantic.examples_invalid', '/operations/0/data/examples/rows/0/id']])
		await write(engine, [update([row({ id: first[0]!.id, title: '折扣後 999' }), row({ id: fresh })])], { [id]: await revisionOf(engine, 'scenario', id) })
		expect(examplesOf(await stored(engine, 'scenario', id)).rows.map(item => item.id)).toEqual([first[0]!.id, fresh])
		// 同一批裡兩個 Scenario 明寫同一個新 ID：兩處都拒絕（不取決於操作的順序）。
		const twice = newId()
		const otherId = ids['tmp:other']!
		expect((await refusal(write(engine, [update([row({ id: twice })]), { op: 'update', id: otherId, data: { title: '運費', when: ['顧客結帳'], then: ['看到運費'], demonstrates: [ids['tmp:shipping']!], examples: shippingExamples([row({ id: twice })]) } }], { [id]: await revisionOf(engine, 'scenario', id), [otherId]: await revisionOf(engine, 'scenario', otherId) })))).toEqual([['semantic.examples_invalid', '/operations/0/data/examples/rows/0/id'], ['semantic.examples_invalid', '/operations/1/data/examples/rows/0/id']])
	})

	it('requires source on every row, with no default (D356)', async () => {
		const { later } = await workspace()
		const rows = (row: JsonObject) => [scenario({ examples: shippingExamples([{ values: { items: [{ unitPrice: '1', quantity: '1' }], coupon: '0' }, expect: {}, ...row }]) })]
		expect(await refusal(later(rows({})))).toEqual([['semantic.examples_invalid', '/operations/0/data/examples/rows/0/source']])
		expect(await refusal(later(rows({ source: 'guess' })))).toEqual([['semantic.examples_invalid', '/operations/0/data/examples/rows/0/source']])
	})
})

describe('write-time refusals of an examples table and value placeholders (W-03f acceptance 2; 11 §2)', () => {
	const column = (source: JsonObject) => ({ id: newId(), source })
	const codes = (holder: JsonObject) => validateExamplesField(holder).map(item => [item.code, item.path])

	it('refuses each shape error in the Scenario itself', () => {
		const noun = newId()
		const formula = newId()
		const lifecycle = newId()
		const input = column({ noun })
		const expected = column({ formula })
		const row = (extra: JsonObject = {}) => ({ id: newId(), source: 'requirement', values: { [input.id]: '1' }, expect: {}, ...extra })
		const table = (extra: JsonObject) => ({ examples: { inputs: [input], expects: [expected], rows: [row()], ...extra } })
		expect(codes(table({}))).toEqual([])
		// 欄重複、來源種類不對。
		const duplicate = column({ noun })
		expect(codes(table({ inputs: [input, duplicate], rows: [row({ values: { [input.id]: '1', [duplicate.id]: '1' } })] }))).toEqual([['semantic.examples_invalid', '/examples/inputs/1/source']])
		expect(codes(table({ inputs: [input, column({ formula: newId() })] }))).toEqual([['semantic.examples_invalid', '/examples/inputs/1/source']])
		// 預期欄可以讀由定義算出的名詞（D468，名詞有沒有 `definedBy` 由 validate 看）；Lifecycle 的 member 還是只能當輸入欄。
		expect(codes(table({ expects: [column({ noun: newId() })] }))).toEqual([])
		expect(codes(table({ expects: [column({ lifecycleId: newId() })] }))).toEqual([['semantic.examples_invalid', '/examples/expects/0/source']])
		// rows 是空的；列缺少輸入欄的值；values、expect 的 key 不是欄。
		expect(codes(table({ rows: [] }))).toEqual([['semantic.examples_invalid', '/examples/rows']])
		expect(codes(table({ rows: [row({ values: {} })] }))).toEqual([['semantic.examples_invalid', `/examples/rows/0/values/${input.id}`]])
		const stranger = newId()
		expect(codes(table({ rows: [row({ values: { [input.id]: '1', [stranger]: '2' } })] }))).toEqual([['semantic.examples_invalid', `/examples/rows/0/values/${stranger}`]])
		expect(codes(table({ rows: [row({ expect: { [input.id]: '1' } })] }))).toEqual([['semantic.examples_invalid', `/examples/rows/0/expect/${input.id}`]])
		// 元素 ID 重複或格式不對；有 title 的列重複。
		expect(codes(table({ rows: [row({ id: input.id })] }))).toEqual([['semantic.examples_invalid', '/examples/rows/0/id']])
		expect(codes(table({ rows: [row({ id: 'x' })] }))).toEqual([['semantic.examples_invalid', '/examples/rows/0/id']])
		expect(codes(table({ rows: [row({ title: 'A' }), row({ title: 'A' })] }))).toEqual([['semantic.examples_invalid', '/examples/rows/1/title']])
		// 同一份 Lifecycle 的 eventPath 和狀態欄（D354）。
		const state = column({ lifecycleId: lifecycle })
		const both = { eventPath: { lifecycleId: lifecycle, events: [newId()] }, examples: { inputs: [state], expects: [], rows: [{ id: newId(), source: 'requirement', values: { [state.id]: newId() }, expect: {} }] } }
		expect(codes(both)).toEqual([['semantic.examples_invalid', '/examples/inputs']])
		expect(codes({ ...both, eventPath: { lifecycleId: newId(), events: [newId()] } })).toEqual([])
		// 上限：欄 64 個、列 200 列（實作的上限）。
		const many = Array.from({ length: EXAMPLES_MAX_COLUMNS }, () => column({ noun: newId() }))
		expect(codes({ examples: { inputs: many, expects: [expected], rows: [{ id: newId(), source: 'derived', values: Object.fromEntries(many.map(item => [item.id, '1'])), expect: {} }] } })).toEqual([['semantic.examples_too_large', '/examples']])
		expect(codes(table({ rows: Array.from({ length: EXAMPLES_MAX_ROWS + 1 }, () => row()) }))).toEqual([['semantic.examples_too_large', '/examples/rows']])
	})

	it('refuses an eventPath and a state column of the same Lifecycle through the batch write (D354)', async () => {
		const { later } = await workspace()
		expect(await refusal(later([scenario({ eventPath: { lifecycleId: 'tmp:payment', events: ['submit'] }, examples: { inputs: [{ lifecycleId: 'tmp:payment' }], expects: [], rows: [{ source: 'requirement', values: { payment: 'draft' }, expect: {} }] } })]))).toEqual([['semantic.examples_invalid', '/operations/0/data/examples/inputs']])
	})

	it('refuses a placeholder for a column that is not in the table; writes one for an expected column a row does not give and validate reports it (B, D472); the batch resolves {{value:<column name>}}', async () => {
		const { engine, later } = await workspace()
		const make = (data: JsonObject) => later([scenario(data)])
		expect(await refusal(make({ then: ['運費 {{value:total}}'], examples: shippingExamples() }))).toEqual([['semantic.step_value_invalid', '/operations/0/data/then/0/text']])
		// 列沒寫步驟引用的預期欄的值：B 級（11 §2、D453 (3) 由 D472 修訂），寫入不擋，validate 報 error、擋 merge。
		const missing = await make({ then: ['運費 {{value:shipping}}'], examples: shippingExamples([{ source: 'requirement', values: { items: [{ unitPrice: '1', quantity: '1' }], coupon: '0' }, expect: {} }]) })
		const missingId = missing.aliases['tmp:s']!
		const found = (await validate(engine)).filter(item => item.node === missingId && item.code === 'semantic.step_value_invalid')
		expect(found.map(item => [item.level, item.path])).toEqual([['error', '/then/0/text/1/value']])
		await write(engine, [{ op: 'delete', id: missingId }], { [missingId]: await revisionOf(engine, 'scenario', missingId) })
		// 名稱比對不分大小寫。
		const written = await make({ then: ['運費 {{value:SHIPPING}}'], examples: shippingExamples() })
		const data = await stored(engine, 'scenario', written.aliases['tmp:s']!)
		expect(data.then).toEqual([{ text: [{ text: '運費 ' }, { value: examplesOf(data).expects[0]!.id }] }])
	})

	it('refuses names and values that do not resolve (D341, D358)', async () => {
		const { later } = await workspace()
		const refused = await refusalOf(later([scenario({ examples: { inputs: ['items', 'nothing'], expects: ['shipping', 'paymentDecision.nope'], rows: [{ source: 'requirement', values: { items: [{ unitPrice: '1', quantity: '1', size: 'L' }], coupon: '0' }, expect: {} }] } })]))
		expect(refused.map(item => [item.code, item.path])).toEqual([
			['semantic.examples_ref_unresolved', '/operations/0/data/examples/inputs/1'],
			['semantic.examples_ref_unresolved', '/operations/0/data/examples/expects/1'],
			['semantic.examples_ref_unresolved', '/operations/0/data/examples/rows/0/values/items/0/size'],
			['semantic.examples_ref_unresolved', '/operations/0/data/examples/rows/0/values/coupon'],
		])
		expect(await refusal(later([scenario({ examples: { inputs: ['paymentMethod'], expects: [], rows: [{ source: 'requirement', values: { paymentMethod: 'bitcoin' }, expect: {} }] } })]))).toEqual([['semantic.examples_ref_unresolved', '/operations/0/data/examples/rows/0/values/paymentMethod']])
	})
})

describe('validate of an examples table (W-03f acceptance 3; D110, D314, D318, D333)', () => {
	it('reports missing and wrong-kind sources, values that do not fit, inputs out of range, and example data of another noun', async () => {
		const { engine, ids } = await workspace()
		const fixtureOfItems = await engine.collection('fixture').create({ name: '一筆明細', noun: ids['tmp:items']!, value: [{ unitPrice: '10', quantity: '1' }] })
		const fixtureOfCoupon = await engine.collection('fixture').create({ name: '折價券', noun: ids['tmp:coupon']!, value: '0' })
		const missing = newId()
		const col = { items: newId(), coupon: newId(), note: newId(), method: newId(), ghost: newId(), shipping: newId() }
		const methods = ((await stored(engine, 'noun', ids['tmp:paymentMethod']!)).type as JsonObject).values as JsonObject[]
		const shipping = Object.entries(((await stored(engine, 'rule', ids['tmp:shipping']!)).expression as JsonObject).formulas as JsonObject).find(([, formula]) => (formula as JsonObject).key === 'shipping')![0]
		const result = await write(engine, [{ op: 'create', kind: 'scenario', alias: 'tmp:v', data: { title: 'V', when: ['w'], then: ['t'], demonstrates: [ids['tmp:shipping']!], examples: {
			inputs: [{ id: col.items, source: { noun: ids['tmp:items'] } }, { id: col.coupon, source: { noun: ids['tmp:coupon'] } }, { id: col.method, source: { noun: ids['tmp:paymentMethod'] } }],
			expects: [{ id: col.shipping, source: { formula: shipping } }],
			rows: [
				{ id: newId(), source: 'requirement', values: { [col.items]: { fixture: fixtureOfItems.id }, [col.coupon]: '-1', [col.method]: methods[0]!.id as string }, expect: {} },
				{ id: newId(), source: 'requirement', values: { [col.items]: { fixture: fixtureOfCoupon.id }, [col.coupon]: '1.5', [col.method]: ids['tmp:coupon']! }, expect: { [col.shipping]: true } },
				{ id: newId(), source: 'requirement', values: { [col.items]: { fixture: missing }, [col.coupon]: '0', [col.method]: methods[1]!.id as string }, expect: {} },
			],
		} } }, { op: 'create', kind: 'scenario', alias: 'tmp:w', data: { title: 'W', when: ['w'], then: ['t'], demonstrates: [ids['tmp:shipping']!], examples: {
			inputs: [{ id: col.note, source: { noun: ids['tmp:note'] } }, { id: col.ghost, source: { noun: missing } }],
			expects: [{ id: newId(), source: { formula: ids['tmp:coupon'] } }],
			rows: [{ id: newId(), source: 'derived', values: { [col.note]: '1', [col.ghost]: '1' }, expect: {} }],
		} } }])
		const file = (alias: string) => `semantic/scenarios/${result.aliases[alias]}.json`
		const diagnostics = await validate(engine)
		const of = (alias: string) => diagnostics.filter(item => item.file === file(alias) && (item.code.startsWith('example.') || item.code.startsWith('validation.')))
		expect(of('tmp:v').map(item => [item.level, item.code, item.path]).sort()).toEqual([
			['error', 'example.input_out_of_range', `/examples/rows/0/values/${col.coupon}`],
			['error', 'example.fixture_type', `/examples/rows/1/values/${col.items}/fixture`],
			['error', 'example.value_invalid', `/examples/rows/1/values/${col.coupon}`],
			['error', 'example.value_invalid', `/examples/rows/1/values/${col.method}`],
			['error', 'example.value_invalid', `/examples/rows/1/expect/${col.shipping}`],
			['error', 'validation.target_missing', `/examples/rows/2/values/${col.items}/fixture`],
		].sort())
		expect(of('tmp:w').map(item => [item.level, item.code, item.path]).sort()).toEqual([
			['error', 'example.column_kind', '/examples/inputs/0/source'],
			['error', 'example.column_missing', '/examples/inputs/1/source'],
			['error', 'example.column_kind', '/examples/expects/0/source'],
		].sort())
		// 輸入超出名詞的範圍是 validate 的 error，擋 merge（D318）；有 error 的例子表不做一致性檢查。
		expect(blocksMerge(of('tmp:v')).map(item => item.code)).toContain('example.input_out_of_range')
		expect(diagnostics.some(item => item.level === 'advisory' && item.file === file('tmp:v') && item.code.startsWith('example.'))).toBe(false)
	})

	it('reports a deleted source and a deleted Lifecycle only as warnings, and a deleted Scenario\'s errors as warnings (D110, D257)', async () => {
		const { engine, ids } = await workspace([scenario({ examples: { inputs: ['coupon', { lifecycleId: 'tmp:payment' }], expects: [], rows: [{ source: 'requirement', values: { coupon: '0', payment: 'draft' }, expect: {} }] } })])
		const id = ids['tmp:s']!
		await write(engine, [{ op: 'delete', id: ids['tmp:coupon']! }, { op: 'delete', id: ids['tmp:payment']! }], { [ids['tmp:coupon']!]: await revisionOf(engine, 'noun', ids['tmp:coupon']!), [ids['tmp:payment']!]: await revisionOf(engine, 'lifecycle', ids['tmp:payment']!) })
		const mine = (await validate(engine)).filter(item => item.node === id && item.code.startsWith('example.'))
		expect(mine.map(item => [item.level, item.code])).toEqual([['warning', 'example.column_deleted'], ['warning', 'example.lifecycle_deleted']])
		const broken = newId()
		const brokenColumn = newId()
		await write(engine, [{ op: 'update', id, data: { title: '運費', when: ['顧客結帳'], then: ['看到運費'], demonstrates: [ids['tmp:shipping']!], examples: { inputs: [{ id: brokenColumn, source: { noun: broken } }], expects: [], rows: [{ source: 'requirement', values: { [brokenColumn]: '0' }, expect: {} }] } } }], { [id]: await revisionOf(engine, 'scenario', id) })
		expect((await validate(engine)).filter(item => item.node === id && item.code.startsWith('example.')).map(item => [item.level, item.code])).toEqual([['error', 'example.column_missing']])
		await write(engine, [{ op: 'delete', id }], { [id]: await revisionOf(engine, 'scenario', id) })
		expect((await validate(engine)).filter(item => item.node === id && item.code.startsWith('example.')).map(item => [item.level, item.code])).toEqual([['warning', 'example.column_missing']])
	})
})

describe('the consistency check of rows (W-03f acceptance 4, 6; 11 §7.4, D312, D314, D345, D356, D371)', () => {
	it('reports a formula mismatch as a known contradiction with the row\'s source and hint, and a consistent row not at all', async () => {
		const { engine, ids } = await workspace([scenario({ examples: shippingExamples([
			{ title: '對', source: 'requirement', values: { items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' }, expect: { shipping: '80' } },
			{ title: '照需求寫錯', source: 'requirement', values: { items: [{ unitPrice: '500', quantity: '2' }], coupon: '0' }, expect: { shipping: '80' } },
			{ title: '推導錯', source: 'derived', values: { items: [{ unitPrice: '500', quantity: '2' }], coupon: '0' }, expect: { shipping: '80' } },
		]) })])
		const examples = examplesOf(await stored(engine, 'scenario', ids['tmp:s']!))
		const column = examples.expects[0]!.id as string
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:s'] && item.code.startsWith('example.'))
		expect(brief(found)).toEqual([
			['advisory', 'knownContradiction', 'example.mismatch', `/examples/rows/1/expect/${column}`],
			['advisory', 'knownContradiction', 'example.mismatch', `/examples/rows/2/expect/${column}`],
		])
		expect(found[0]!.example).toEqual({ row: examples.rows[1]!.id, column, layer: 'formula', definition: (examples.expects[0]!.source as { formula: string }).formula, source: 'requirement', hint: expect.stringContaining('check the formula or the requirement first') })
		expect(found[1]!.example).toMatchObject({ row: examples.rows[2]!.id, source: 'derived', hint: expect.stringContaining('check the example first') })
		expect(found[0]!.message).toContain('expects 80, the formula computes 0')
		expect(found[0]!.message).toContain(found[0]!.example!.hint!)
		// 有已知矛盾的例子表不擋 merge（D265）。
		expect(blocksMerge(found)).toEqual([])
	})

	it('classifies predicate and decision mismatches, gaps, infeasible combinations, uncomputable expectations and out-of-range results', async () => {
		const expects = ['freeShipping', 'paymentDecision.allowed', 'tier.level', 'strict.ok', 'net', 'canEdit.editable']
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:tiers', data: { parent: 'tmp:order', statement: '只有信用卡有等級。', decisionTable: { key: 'tier', inputs: ['paymentMethod'], outputs: [{ key: 'level', type: { type: 'integer' } }], hitPolicy: 'unique', rules: [{ key: 'card', when: { paymentMethod: 'card' }, then: { level: '1' } }] } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:strict', data: { parent: 'tmp:order', statement: '貨到付款不可能。', decisionTable: { key: 'strict', inputs: ['paymentMethod'], outputs: [{ key: 'ok', type: { type: 'boolean' } }, { key: 'manual', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'card', when: { paymentMethod: 'card' }, then: { ok: true, manual: false } }], infeasible: [{ when: { paymentMethod: 'cashOnDelivery' }, why: '不收貨到付款。' }] } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:net', data: { parent: 'tmp:order', statement: '淨額是折價券減 100，不能是負的。', expression: { formulas: { net: { type: { type: 'money', currency: 'TWD', scale: 0, min: '0' }, expression: { op: 'sub', args: [{ noun: 'coupon' }, { literal: { type: 'money', currency: 'TWD', value: '100' } }] } } } } } },
			scenario({ examples: {
				inputs: ['items', 'coupon', 'paymentMethod', 'paymentAmount'],
				expects,
				rows: [
					{ title: '全對', source: 'requirement', values: { items: [{ unitPrice: '999', quantity: '1' }], coupon: '100', paymentMethod: 'card', paymentAmount: '899' }, expect: { 'freeShipping': false, 'paymentDecision.allowed': true, 'tier.level': '1', 'strict.ok': true, 'net': '0' } },
					{ title: '各種', source: 'requirement', values: { items: [{ unitPrice: '999', quantity: '1' }], coupon: '50', paymentMethod: 'cashOnDelivery', paymentAmount: '30000' }, expect: { 'freeShipping': true, 'paymentDecision.allowed': true, 'tier.level': '1', 'strict.ok': true, 'net': '0', 'canEdit.editable': true } },
				],
			} }),
		])
		const examples = examplesOf(await stored(engine, 'scenario', ids['tmp:s']!))
		const column = (name: string) => examples.expects[expects.indexOf(name)]!.id as string
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:s'] && (item.code.startsWith('example.') || item.code.startsWith('formula.')))
		expect(brief(found)).toEqual([
			['advisory', 'knownContradiction', 'example.mismatch', `/examples/rows/1/expect/${column('freeShipping')}`],
			['advisory', 'knownContradiction', 'example.mismatch', `/examples/rows/1/expect/${column('paymentDecision.allowed')}`],
			['advisory', 'unfinished', 'example.decision_gap', `/examples/rows/1/expect/${column('tier.level')}`],
			['advisory', 'knownContradiction', 'example.infeasible', `/examples/rows/1/expect/${column('strict.ok')}`],
			['advisory', 'knownContradiction', 'formula.result_out_of_range', `/examples/rows/1/expect/${column('net')}`],
			['advisory', 'unfinished', 'example.not_evaluable', `/examples/rows/1/expect/${column('canEdit.editable')}`],
		])
		expect(found.map(item => item.example?.layer)).toEqual(['predicate', 'decision', 'decision', 'decision', 'formula', 'decision'])
		// 未完成的不附來源的提示（只有矛盾附，D345 第 5 點）。
		expect(found[2]!.example?.hint).toBeUndefined()
		expect(found[3]!.message).toContain('declares infeasible')
	})

	it('reports an expectation whose formula reads a noun that is not an input column as unfinished', async () => {
		const { engine, ids } = await workspace([scenario({ examples: { inputs: ['items'], expects: ['shipping'], rows: [{ source: 'requirement', values: { items: [{ unitPrice: '1', quantity: '1' }] }, expect: { shipping: '80' } }] } })])
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:s'] && item.code.startsWith('example.'))
		expect(found.map(item => [item.kind, item.code])).toEqual([['unfinished', 'example.not_evaluable']])
		expect(found[0]!.message).toContain('coupon')
	})
})

describe('positions on a Lifecycle (W-03f acceptance 5; 11 §2, §7.4, D354)', () => {
	it('feeds a state column to a decision table\'s Lifecycle column, and the eventPath\'s last snapshot to the outputs it expects', async () => {
		const { engine, ids } = await workspace([
			scenario({ title: '狀態欄', examples: { inputs: [{ lifecycleId: 'tmp:payment' }], expects: ['canEdit.editable'], rows: [
				{ source: 'requirement', values: { payment: 'draft' }, expect: { 'canEdit.editable': true } },
				{ source: 'requirement', values: { payment: 'paid' }, expect: { 'canEdit.editable': true } },
			] } }),
			scenario({ title: '路徑', eventPath: { lifecycleId: 'tmp:payment', events: ['submit'] }, examples: { inputs: ['coupon'], expects: ['canEdit.editable'], rows: [
				{ source: 'requirement', values: { coupon: '0' }, expect: { 'canEdit.editable': false } },
				{ source: 'derived', values: { coupon: '1' }, expect: { 'canEdit.editable': true } },
			] } }, 'tmp:p'),
		])
		const diagnostics = await validate(engine)
		const of = (id: string) => brief(diagnostics.filter(item => item.node === id))
		const stateColumn = examplesOf(await stored(engine, 'scenario', ids['tmp:s']!)).expects[0]!.id as string
		const pathColumn = examplesOf(await stored(engine, 'scenario', ids['tmp:p']!)).expects[0]!.id as string
		expect(of(ids['tmp:s']!)).toEqual([['advisory', 'knownContradiction', 'example.mismatch', `/examples/rows/1/expect/${stateColumn}`]])
		expect(of(ids['tmp:p']!)).toEqual([['advisory', 'knownContradiction', 'example.mismatch', `/examples/rows/1/expect/${pathColumn}`]])
		// 狀態欄存狀態 ID，讀取的 key 檢視寫狀態的 key。
		const read = (await readSemanticNodeById(engine, ids['tmp:s']!)).view!
		expect((read.node.data.examples as JsonObject).rows).toMatchObject([{ values: { payment: 'draft' } }, { values: { payment: 'paid' } }])
	})

	it('evaluates the guard of each conditional event on the path with the state there and the row\'s values: a decision that does not produce the event is a known contradiction', async () => {
		const { engine, ids } = await workspace([scenario({ title: '付款被接受', eventPath: { lifecycleId: 'tmp:payment', events: ['submit', 'paymentAccepted'] }, demonstrates: ['tmp:decision'], examples: { inputs: ['paymentMethod', 'paymentAmount'], expects: ['paymentDecision.allowed'], rows: [
			{ title: '信用卡', source: 'requirement', values: { paymentMethod: 'card', paymentAmount: '30000' }, expect: { 'paymentDecision.allowed': true } },
			{ title: '貨到付款太大', source: 'requirement', values: { paymentMethod: 'cashOnDelivery', paymentAmount: '30000' }, expect: {} },
		] } })])
		const examples = examplesOf(await stored(engine, 'scenario', ids['tmp:s']!))
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:s'] && item.code.startsWith('example.'))
		expect(brief(found)).toEqual([['advisory', 'knownContradiction', 'example.mismatch', '/examples/rows/1']])
		const lifecycle = await stored(engine, 'lifecycle', ids['tmp:payment']!)
		const accepted = Object.entries(((lifecycle.machines as JsonObject)[lifecycle.root as string] as JsonObject).events as JsonObject).find(([, event]) => (event as JsonObject).key === 'paymentAccepted')![0]
		expect(found[0]!.example).toMatchObject({ row: examples.rows[1]!.id, layer: 'lifecycle', event: accepted, source: 'requirement' })
		expect(found[0]!.message).toContain('does not produce paymentAccepted')
	})

	it('reads the condition Rules anchored on the eventPath\'s Lifecycle in the focused validation of a write too, though the Scenario does not reference them', async () => {
		// 這個 Scenario 不引用決策表（沒有它的輸出欄、demonstrates 別的 Rule），只看幾個資源的驗證（寫入的回應）要另外讀錨定在那份 Lifecycle 上的 condition Rule，
		// 結果才和整個 Workspace 的驗證篩選到這個檔案相同。
		const { engine, ids } = await workspace([scenario({ title: '只走路徑', eventPath: { lifecycleId: 'tmp:payment', events: ['submit', 'paymentAccepted'] }, examples: { inputs: ['paymentMethod', 'paymentAmount'], expects: [], rows: [
			{ source: 'requirement', values: { paymentMethod: 'cashOnDelivery', paymentAmount: '30000' }, expect: {} },
		] } })])
		const file = `semantic/scenarios/${ids['tmp:s']}.json`
		const full = (await validate(engine)).filter(item => item.file === file)
		expect(brief(full)).toEqual([['advisory', 'knownContradiction', 'example.mismatch', '/examples/rows/0']])
		clearFocusedCache()
		expect(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))).toEqual(full)
	})
})

describe('the Gherkin export of rows (W-03f acceptance 7; 11 §2, D321, D250)', () => {
	it('writes one Scenario per row with the row and Scenario tags, the row title or k/n, and the values filled in; @cucumber/gherkin parses it', async () => {
		const { engine, ids } = await workspace([scenario({
			given: ['明細 {{value:items}}，付款方式 {{value:paymentMethod}}，狀態 {{value:payment}}'],
			then: ['可以改 {{value:canEdit.editable}}'],
			demonstrates: ['tmp:edit'],
			examples: { inputs: ['items', 'paymentMethod', { lifecycleId: 'tmp:payment' }], expects: ['canEdit.editable'], rows: [
				{ title: '草稿', source: 'requirement', values: { items: [{ unitPrice: '999', quantity: '1' }], paymentMethod: 'card', payment: 'draft' }, expect: { 'canEdit.editable': true } },
				{ source: 'requirement', values: { items: [], paymentMethod: 'cashOnDelivery', payment: 'paid' }, expect: { 'canEdit.editable': false } },
			] },
		})])
		const rows = examplesOf(await stored(engine, 'scenario', ids['tmp:s']!)).rows
		const exported = await exportGherkin(engine, { id: ids['tmp:order']! })
		const content = exported.files[0]!.content
		const blocks = content.split('\n\n')
		expect(blocks[0]).toBe([
			'Feature: 訂單',
			`  @spec:id:${rows[0]!.id}`,
			`  @spec:examples:${ids['tmp:s']}`,
			`  @spec:demonstrates:${ids['tmp:edit']}`,
			'  Scenario: 運費（草稿）',
			'    Given 明細 [{"unitPrice":"999","quantity":"1"}]，付款方式 card，狀態 draft',
			'    When 顧客結帳',
			'    Then 可以改 true',
		].join('\n'))
		expect(blocks[1]).toContain('Scenario: 運費（2/2）')
		expect(blocks[1]).toContain('Given 明細 []，付款方式 cashOnDelivery，狀態 paid')
		const { pickles } = parse(content)
		expect(pickles.map(pickle => [pickle.name, pickle.tags.map(tag => tag.name)])).toEqual([
			['運費（草稿）', [`@spec:id:${rows[0]!.id}`, `@spec:examples:${ids['tmp:s']}`, `@spec:demonstrates:${ids['tmp:edit']}`]],
			['運費（2/2）', [`@spec:id:${rows[1]!.id}`, `@spec:examples:${ids['tmp:s']}`, `@spec:demonstrates:${ids['tmp:edit']}`]],
		])
		expect(pickles[0]!.steps.map(step => step.text)).toEqual(['明細 [{"unitPrice":"999","quantity":"1"}]，付款方式 card，狀態 draft', '顧客結帳', '可以改 true'])
	})

	it('fills a row value given as example data with that data', async () => {
		const { engine, ids } = await workspace()
		const fixture = await engine.collection('fixture').create({ name: '兩筆', noun: ids['tmp:items']!, value: [{ unitPrice: '1', quantity: '2' }] })
		await write(engine, [{ op: 'create', kind: 'scenario', data: { title: 'F', given: ['明細 {{value:items}}'], when: ['w'], then: ['t'], demonstrates: [ids['tmp:shipping']!], examples: { inputs: ['items'], expects: [], rows: [{ source: 'derived', values: { items: { fixture: fixture.id } }, expect: {} }] } } }])
		const content = (await exportGherkin(engine, { id: ids['tmp:order']! })).files[0]!.content
		// 範例資料的值照存檔的寫法（欄位依名稱排序）。
		expect(content).toContain('Given 明細 [{"quantity":"2","unitPrice":"1"}]')
	})
})

describe('Impact by row (W-03f acceptance 8; 21 §5, D149, D152, D330, D357)', () => {
	it('leaves rows out of the Scenario\'s digest and diffs each row as its own node', async () => {
		const { engine, ids } = await workspace([scenario({ examples: shippingExamples() })])
		const id = ids['tmp:s']!
		const before = await indexOf(engine)
		const rows = examplesOf(await stored(engine, 'scenario', id)).rows
		await write(engine, [{ op: 'update', id, data: { title: '運費', when: ['顧客結帳'], then: ['看到運費'], demonstrates: [ids['tmp:shipping']!], examples: shippingExamples([
			{ title: '折扣後 999', source: 'requirement', values: { items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' }, expect: { shipping: '80' } },
			{ title: '剛好 1000', source: 'derived', values: { items: [{ unitPrice: '500', quantity: '2' }], coupon: '0' }, expect: { shipping: '0' } },
			{ title: '新的', source: 'requirement', values: { items: [{ unitPrice: '1', quantity: '1' }], coupon: '0' }, expect: {} },
		]) } }], { [id]: await revisionOf(engine, 'scenario', id) })
		const after = await indexOf(engine)
		const added = examplesOf(await stored(engine, 'scenario', id)).rows[2]!.id
		const diff = semanticDiff(before, after, PRODUCT_IMPACT_POLICY).nodes
		expect(diff.map(node => [node.id, node.kind, node.status, node.holder]).sort()).toEqual([[rows[1]!.id, EXAMPLE_ROW_KIND, 'modified', id], [added, EXAMPLE_ROW_KIND, 'added', id]].sort())
		// D149：這個變更集改到的是那兩列，不是 Scenario 本身，也不是沒改的那一列。
		expect([...changedByChangeSet(diff)].sort()).toEqual([rows[1]!.id, added].sort())
		// 交接的 pin 每一列一筆 digest。
		const pins = pinDigests(after, PRODUCT_IMPACT_POLICY)
		expect(pins.get(rows[0]!.id)).toBe(pinDigests(before, PRODUCT_IMPACT_POLICY).get(rows[0]!.id))
		expect(pins.get(rows[1]!.id)).not.toBe(pinDigests(before, PRODUCT_IMPACT_POLICY).get(rows[1]!.id))
		// 拿掉列、改欄：拿掉的列 removed；欄改了才讓 Scenario 本身 modified（Scenario 的 digest 含欄的清單）。
		await write(engine, [{ op: 'update', id, data: { title: '運費', when: ['顧客結帳'], then: ['看到運費'], demonstrates: [ids['tmp:shipping']!], examples: { inputs: ['items', 'coupon'], expects: [], rows: [{ title: '折扣後 999', source: 'requirement', values: { items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' }, expect: {} }] } } }], { [id]: await revisionOf(engine, 'scenario', id) })
		const third = semanticDiff(after, await indexOf(engine), PRODUCT_IMPACT_POLICY).nodes
		expect(third.map(node => [node.id, node.status]).sort()).toEqual([[id, 'modified'], [rows[0]!.id, 'modified'], [rows[1]!.id, 'removed'], [added, 'removed']].sort())
		// D152：自上次確認以來只看這個變更集自己的修改，列也以列為單位。
		expect(ownChangesSince({ base: before, head: after }, { base: before, head: after }, PRODUCT_IMPACT_POLICY).nodes).toEqual([])
	})

	it('reaches rows through the dependency graph when a value changes, lists the row and its Scenario, and the Scenario alone for a wording change', async () => {
		const { engine, ids } = await workspace([scenario({ examples: shippingExamples() }), scenario({ title: '只有輸入', examples: { inputs: ['paymentMethod'], expects: [], rows: [{ source: 'requirement', values: { paymentMethod: 'card' }, expect: {} }] } }, 'tmp:q')])
		const id = ids['tmp:s']!
		const rows = examplesOf(await stored(engine, 'scenario', id)).rows
		const rule = ids['tmp:shipping']!
		const before = await indexOf(engine)
		const data = await stored(engine, 'rule', rule)
		const expression = structuredClone(data.expression) as JsonObject
		const formula = Object.values(expression.formulas as JsonObject).find(item => (item as JsonObject).key === 'shipping') as JsonObject
		;((formula.expression as JsonObject).else as JsonObject).literal = { type: 'money', currency: 'TWD', value: '90' }
		await write(engine, [{ op: 'update', id: rule, data: { ...data, expression } }], { [rule]: await revisionOf(engine, 'rule', rule) })
		const after = await indexOf(engine)
		const affected = computeImpact(after, [rule], PRODUCT_IMPACT_POLICY, new Set(), before)
		const rowsAffected = affected.filter(node => node.kind === EXAMPLE_ROW_KIND)
		expect(rowsAffected.map(node => [node.id, node.holder, node.category, node.via.map(via => via.relation)])).toEqual(rows.map(row => [row.id, id, 'semantic', ['examples.dependency']]))
		// 例子表的欄直接引用公式：Scenario 本身也受影響（D147）。
		expect(affected.some(node => node.id === id)).toBe(true)
		// 只改名詞的 title（說明文字）：不沿依賴遞移（D330），只有直接引用的一方受影響（D147）：欄引用名詞的 Scenario，以及值寫了這個名詞的 enum 值的列
		// （`examples.enumValue`，21 §2「例子列的值 → enum 值」）；沒有用到這個名詞的列（tmp:s）不受影響。
		const methodId = ids['tmp:paymentMethod']!
		const noun = await stored(engine, 'noun', methodId)
		const base2 = await indexOf(engine)
		await write(engine, [{ op: 'update', id: methodId, data: { ...noun, title: '付款的方式' } }], { [methodId]: await revisionOf(engine, 'noun', methodId) })
		const wording = computeImpact(await indexOf(engine), [methodId], PRODUCT_IMPACT_POLICY, new Set(), base2)
		const qRow = examplesOf(await stored(engine, 'scenario', ids['tmp:q']!)).rows[0]!.id
		expect(wording.filter(node => node.id === ids['tmp:q'] || node.holder === ids['tmp:q']).map(node => [node.kind, node.id, node.via.map(via => via.relation)]).sort()).toEqual([['exampleRow', qRow, ['examples.enumValue']], ['scenario', ids['tmp:q'], ['examples.noun']]].sort())
		expect(wording.some(node => node.holder === id)).toBe(false)
	})

	it('lists every row of a Scenario given before changing it, without a base, and no row of another Scenario (D404)', async () => {
		const { engine, ids } = await workspace([scenario({ examples: shippingExamples() }), scenario({ title: '只有輸入', examples: { inputs: ['paymentMethod'], expects: [], rows: [{ source: 'requirement', values: { paymentMethod: 'card' }, expect: {} }] } }, 'tmp:q'), scenario({ title: '沒有例子表' }, 'tmp:plain')])
		const id = ids['tmp:s']!
		const rows = examplesOf(await stored(engine, 'scenario', id)).rows
		const index = await indexOf(engine)
		// 改之前先查：和給 Rule 時把定義全部當成改了對稱，給 Scenario 時把它的內容當成改了，每一列都列出來。
		const impact = computeImpact(index, [id], PRODUCT_IMPACT_POLICY)
		expect(impact.filter(node => node.kind === EXAMPLE_ROW_KIND).map(node => [node.id, node.holder, node.category, node.via.map(via => [via.relation, via.changed])])).toEqual(rows.map(row => [row.id, id, 'semantic', [['examples.dependency', id]]]))
		// 一次給兩個 Scenario：各自的列都列出來。
		const qRow = examplesOf(await stored(engine, 'scenario', ids['tmp:q']!)).rows[0]!.id
		expect(computeImpact(index, [id, ids['tmp:q']!], PRODUCT_IMPACT_POLICY).filter(node => node.kind === EXAMPLE_ROW_KIND).map(node => node.id).sort()).toEqual([...rows.map(row => row.id), qRow].sort())
		// 和 Rule 一起給：兩個原因都列在 `via`，不會只剩 Scenario 這一個（review）。別的 Scenario 的列照舊只因為 Rule 才列。
		const rule = ids['tmp:shipping']!
		const both = computeImpact(index, [id, rule], PRODUCT_IMPACT_POLICY).filter(node => node.kind === EXAMPLE_ROW_KIND)
		expect(both.map(node => [node.id, node.via.map(via => via.changed).sort()])).toEqual(rows.map(row => [row.id, [id, rule].sort()]))
		expect(computeImpact(index, [rule], PRODUCT_IMPACT_POLICY).filter(node => node.kind === EXAMPLE_ROW_KIND).map(node => [node.id, node.via.map(via => via.changed)])).toEqual(rows.map(row => [row.id, [rule]]))
		// 沒有例子表的 Scenario：沒有列可以列。
		expect(computeImpact(index, [ids['tmp:plain']!], PRODUCT_IMPACT_POLICY).filter(node => node.kind === EXAMPLE_ROW_KIND)).toEqual([])
		// 有 base 而且 Scenario 沒有改時照舊：不因為給了它就列出每一列。
		expect(computeImpact(index, [id], PRODUCT_IMPACT_POLICY, new Set(), index).filter(node => node.kind === EXAMPLE_ROW_KIND)).toEqual([])
	})

	it('makes the row affected when the example data it uses changes (D147 at row granularity, D357)', async () => {
		const { engine, ids } = await workspace()
		const fixture = await engine.collection('fixture').create({ name: '兩筆', noun: ids['tmp:items']!, value: [{ unitPrice: '1', quantity: '2' }] })
		const result = await write(engine, [{ op: 'create', kind: 'scenario', alias: 'tmp:f', data: { title: 'F', when: ['w'], then: ['t'], demonstrates: [ids['tmp:shipping']!], examples: { inputs: ['items'], expects: [], rows: [{ source: 'derived', values: { items: [{ unitPrice: '1', quantity: '1' }] }, expect: {} }, { source: 'derived', values: { items: { fixture: fixture.id } }, expect: {} }] } } }])
		const rows = examplesOf(await stored(engine, 'scenario', result.aliases['tmp:f']!)).rows
		const affected = computeImpact(await indexOf(engine), [fixture.id], PRODUCT_IMPACT_POLICY)
		expect(affected.map(node => [node.kind, node.id, node.holder])).toEqual([[EXAMPLE_ROW_KIND, rows[1]!.id, result.aliases['tmp:f']]])
	})
})

// ---- 獨立 review 之後的修正（W-03f 第一批） ----

/** 根是合成的 Lifecycle：member `pay`（unpaid → paid），給 member 路徑的狀態欄用。 */
const ORDER_FLOW: LegacyLifecycleInput = {
	subject: { title: '訂單流程', summary: '訂單的付款段。' },
	model: { kind: 'composition', id: 'orderFlow', members: { pay: 'payMachine' }, events: { pay: [{ member: 'pay', event: 'pay' }] }, defs: { payMachine: { kind: 'fsm', id: 'payMachine', initial: 'unpaid', states: { unpaid: { on: { pay: 'paid' } }, paid: {} } } } },
}

describe('row IDs across one batch do not depend on the order of the operations (D356; review fix 1, 2)', () => {
	const two = () => workspace([scenario({ title: 'A', examples: shippingExamples([{ title: 'x', source: 'requirement', values: { items: [], coupon: '0' }, expect: {} }]) }, 'tmp:a'), scenario({ title: 'B', examples: shippingExamples([{ title: 'y', source: 'requirement', values: { items: [], coupon: '0' }, expect: {} }]) }, 'tmp:b')])
	const row = (extra: JsonObject = {}) => ({ source: 'requirement', values: { items: [], coupon: '0' }, expect: {}, ...extra })
	const update = (id: string, rows: readonly JsonObject[]) => ({ op: 'update' as const, id, data: { title: 'S', when: ['w'], then: ['t'], demonstrates: ['tmp:shipping'], examples: shippingExamples(rows) } })

	it('refuses two Scenarios holding the same row ID after the batch, in either order, explicit or kept by title; a move between them is fine', async () => {
		const { engine, ids, later } = await two()
		const a = ids['tmp:a']!
		const b = ids['tmp:b']!
		const x = examplesOf(await stored(engine, 'scenario', a)).rows[0]!.id
		const revisions = async () => ({ [a]: await revisionOf(engine, 'scenario', a), [b]: await revisionOf(engine, 'scenario', b) })
		const codes = (list: readonly (readonly [string, string])[]) => list.map(item => item[0])
		// P1：B 先明寫 A 的列 ID，A 再照舊明寫；P1b：順序反過來；P2：A 依 title 沿用，B 明寫。三種都拒絕，每一處都報。
		expect(codes(await refusal(later([update(b, [row({ id: x })]), update(a, [row({ id: x, title: 'x' })])], await revisions())))).toEqual(['semantic.examples_invalid', 'semantic.examples_invalid'])
		expect(codes(await refusal(later([update(a, [row({ id: x, title: 'x' })]), update(b, [row({ id: x })])], await revisions())))).toEqual(['semantic.examples_invalid', 'semantic.examples_invalid'])
		const p2 = await refusalOf(later([update(a, [row({ title: 'x' })]), update(b, [row({ id: x })])], await revisions()))
		expect(p2.map(item => [item.code, item.path])).toEqual([['semantic.examples_invalid', '/operations/0/data/examples/rows/0'], ['semantic.examples_invalid', '/operations/1/data/examples/rows/0/id']])
		expect(p2[0]!.message).toContain(`also the ID of a row of the Scenario ${b}`)
		// 合法的搬移：同一批 A 拿掉 X、B 帶走 X。
		await later([update(a, [row({ title: 'z' })]), update(b, [row({ id: x })])], await revisions())
		expect(examplesOf(await stored(engine, 'scenario', b)).rows.map(item => item.id)).toEqual([x])
		expect(examplesOf(await stored(engine, 'scenario', a)).rows.map(item => item.id)).not.toContain(x)
	})

	// 11 §2「列的身分」（D356）和「其他帶 ID 的內嵌元素」的「同一次寫入重複明寫……拒絕」（D342、D352、D356）：依 title 沿用的 ID 又被另一列明寫時拒絕。
	it('refuses keeping an ID by title when another row of the same Scenario writes that ID explicitly, in either order', async () => {
		const { engine, ids, later } = await two()
		const a = ids['tmp:a']!
		const x = examplesOf(await stored(engine, 'scenario', a)).rows[0]!.id
		for (const rows of [[row({ title: 'x' }), row({ id: x })], [row({ id: x }), row({ title: 'x' })]]) {
			const refused = await refusalOf(later([update(a, rows)], { [a]: await revisionOf(engine, 'scenario', a) }))
			const titled = rows.findIndex(item => (item as JsonObject).title === 'x')
			expect(refused.map(item => [item.code, item.path])).toEqual([['semantic.examples_invalid', `/operations/0/data/examples/rows/${titled}`]])
			expect(refused[0]!.message).toContain('by its title')
			expect(refused[0]!.message).toContain('writes that ID explicitly')
		}
	})
})

describe('Impact, budgets and limits of the consistency check (review fix 3–6)', () => {
	it('reaches rows whose eventPath passes a guarded event when the guard\'s decision table changes (D330, D357)', async () => {
		const { engine, ids } = await workspace([scenario({ title: '路徑', eventPath: { lifecycleId: 'tmp:payment', events: ['submit', 'paymentAccepted'] }, examples: { inputs: ['paymentMethod', 'paymentAmount'], expects: [], rows: [{ source: 'requirement', values: { paymentMethod: 'card', paymentAmount: '1' }, expect: {} }] } })])
		const rule = ids['tmp:decision']!
		const before = await indexOf(engine)
		const data = await stored(engine, 'rule', rule)
		const table = structuredClone(data.decisionTable) as JsonObject & { rules: { then: JsonObject }[]; outputs: { id: string; key: string }[] }
		const allowed = table.outputs.find(output => output.key === 'allowed')!.id
		table.rules[0]!.then = { ...table.rules[0]!.then, [allowed]: false }
		await write(engine, [{ op: 'update', id: rule, data: { ...data, decisionTable: table } }], { [rule]: await revisionOf(engine, 'rule', rule) })
		expect(brief((await validate(engine)).filter(item => item.node === ids['tmp:s']))).toEqual([['advisory', 'knownContradiction', 'example.mismatch', '/examples/rows/0']])
		const row = examplesOf(await stored(engine, 'scenario', ids['tmp:s']!)).rows[0]!.id
		const affected = computeImpact(await indexOf(engine), [rule], PRODUCT_IMPACT_POLICY, new Set(), before)
		expect(affected.filter(node => node.holder === ids['tmp:s']).map(node => [node.id, node.via.map(via => via.relation)])).toEqual([[row, ['examples.dependency']]])
	})

	it('makes a row affected when only an enum value it uses changes (21 §2 row values → enum values, D357)', async () => {
		const { engine, ids } = await workspace([scenario({ title: 'enum', examples: { inputs: ['paymentMethod'], expects: [], rows: [{ source: 'requirement', values: { paymentMethod: 'card' }, expect: {} }, { source: 'requirement', values: { paymentMethod: 'cashOnDelivery' }, expect: {} }] } })])
		const noun = ids['tmp:paymentMethod']!
		const data = await stored(engine, 'noun', noun)
		const type = structuredClone(data.type) as JsonObject & { values: JsonObject[] }
		type.values[0]!.title = '信用卡（新）'
		const before = await indexOf(engine)
		await write(engine, [{ op: 'update', id: noun, data: { ...data, type } }], { [noun]: await revisionOf(engine, 'noun', noun) })
		const rows = examplesOf(await stored(engine, 'scenario', ids['tmp:s']!)).rows
		const affected = computeImpact(await indexOf(engine), [noun], PRODUCT_IMPACT_POLICY, new Set(), before)
		expect(affected.filter(node => node.kind === EXAMPLE_ROW_KIND).map(node => node.id).sort()).toEqual(rows.map(item => item.id).sort())
	})

	it('reports a definition over the compile limits as a check that did not finish, not as unfinished (11 §7.4)', async () => {
		const { engine, ids } = await workspace([scenario({ examples: shippingExamples() })])
		const index = await indexOf(engine)
		const resource = index.resources.find(item => item.id === ids['tmp:s'])!
		const found = await checkExamples(resource.data, false, { ...indexExamplesContext(index), limits: { maxNodes: 2 } })
		expect(found.map(item => [item.kind, item.code])).toEqual([['checkIncomplete', 'example.evaluation_incomplete'], ['checkIncomplete', 'example.evaluation_incomplete']])
	})

	it('shares one evaluation budget in a validation and reports the rows it did not reach; matches a table once per row for all its outputs', async () => {
		const { engine, ids } = await workspace([scenario({ examples: shippingExamples() }), scenario({ title: '兩個輸出', examples: { inputs: ['paymentMethod', 'paymentAmount'], expects: ['paymentDecision.allowed', 'paymentDecision.reason'], rows: [{ source: 'requirement', values: { paymentMethod: 'card', paymentAmount: '1' }, expect: { 'paymentDecision.allowed': true, 'paymentDecision.reason': 'none' } }] } }, 'tmp:two')])
		const index = await indexOf(engine)
		const of = (id: string) => index.resources.find(item => item.id === id)!.data
		const budget = { remaining: 1 }
		const found = await checkExamples(of(ids['tmp:s']!), false, { ...indexExamplesContext(index), budget })
		expect(found.map(item => [item.kind, item.code, item.path])).toEqual([['checkIncomplete', 'example.evaluation_incomplete', '/examples/rows/1']])
		const shared = { remaining: 10 }
		expect(await checkExamples(of(ids['tmp:two']!), false, { ...indexExamplesContext(index), budget: shared })).toEqual([])
		expect(shared.remaining).toBe(9)
	})
})

describe('row results in the Scenario read and the trial computation (24 §1, D364)', () => {
	it('attaches each row\'s expected and computed values, status and position to the Scenario read, and computes them in evaluate_expressions', async () => {
		const { engine, ids } = await workspace([scenario({ title: '路徑', eventPath: { lifecycleId: 'tmp:payment', events: ['submit'] }, examples: { inputs: ['items', 'coupon'], expects: ['shipping', 'canEdit.editable'], rows: [
			{ title: '對', source: 'requirement', values: { items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' }, expect: { 'shipping': '80', 'canEdit.editable': false } },
			{ title: '錯', source: 'derived', values: { items: [{ unitPrice: '500', quantity: '2' }], coupon: '0' }, expect: { shipping: '80' } },
		] } })])
		const read = (await readSemanticNodeById(engine, ids['tmp:s']!)).view!
		const rows = read.examples!.rows!
		expect(rows.map(row => [row.title, row.position, row.expects.map(item => [item.display, item.expected, item.actual, item.status])])).toEqual([
			['對', { reached: ['awaitingPayment'] }, [['shipping', '80', '80', 'consistent'], ['canEdit.editable', false, false, 'consistent']]],
			['錯', { reached: ['awaitingPayment'] }, [['shipping', '80', '0', 'mismatch']]],
		])
		const evaluated = await evaluateInIndex(await indexOf(engine), { scenario: ids['tmp:s']! })
		expect(evaluated.scenario).toEqual({ id: ids['tmp:s'], rows })
		await expect(evaluateInIndex(await indexOf(engine), {})).rejects.toMatchObject({ code: 'semantic.invalid_query' })
	})
})

describe('key views, display name clashes and the remaining validate codes (review fix 9)', () => {
	it('reads back output, state (with a member path) and enum columns and writes them back byte for byte', async () => {
		const { engine, root, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:flow', data: keyViewOf(ORDER_FLOW) },
			scenario({ title: '鍵', examples: { inputs: ['paymentMethod', 'paymentAmount', { lifecycleId: 'tmp:flow', member: ['pay'] }], expects: ['paymentDecision.reason'], rows: [{ source: 'requirement', values: { paymentMethod: 'cashOnDelivery', paymentAmount: '30000', pay: 'paid' }, expect: { 'paymentDecision.reason': 'cashOnDeliveryLimit' } }] } }),
		])
		const id = ids['tmp:s']!
		const before = await readFile(join(root, 'semantic', 'scenarios', `${id}.json`), 'utf8')
		const read = (await readSemanticNodeById(engine, id)).view!
		const view = read.node.data.examples as JsonObject & { inputs: JsonObject[]; expects: JsonObject[]; rows: JsonObject[] }
		expect(view.inputs.map(column => column.source)).toEqual(['paymentMethod', 'paymentAmount', { lifecycleId: ids['tmp:flow'], member: ['pay'] }])
		expect(view.expects.map(column => column.source)).toEqual(['paymentDecision.reason'])
		expect(view.rows[0]).toMatchObject({ values: { paymentMethod: 'cashOnDelivery', paymentAmount: '30000', pay: 'paid' }, expect: { 'paymentDecision.reason': 'cashOnDeliveryLimit' } })
		const { title, given, when, then, demonstrates } = read.node.data
		await write(engine, [{ op: 'update', id, data: { title, given, when, then, demonstrates, examples: view } as JsonObject }], { [id]: read.resource.revision })
		expect(await readFile(join(root, 'semantic', 'scenarios', `${id}.json`), 'utf8')).toBe(before)
	})

	it('refuses two columns named alike when one is written by name, takes them by ID, and reads them back by ID (D377 by analogy)', async () => {
		const { engine, root, ids, later } = await workspace([{ op: 'create', kind: 'noun', alias: 'tmp:pnoun', data: { key: 'payment', title: '付款', definition: '和 Lifecycle 的根同名。', type: { type: 'boolean' } } }])
		expect(await refusal(later([scenario({ examples: { inputs: ['payment', { lifecycleId: 'tmp:payment' }], expects: [], rows: [{ source: 'requirement', values: { [ids['tmp:pnoun']!]: true }, expect: {} }] } })]))).toContainEqual(['semantic.examples_invalid', '/operations/0/data/examples/inputs/0'])
		const nounColumn = newId()
		const stateColumn = newId()
		const lifecycle = await stored(engine, 'lifecycle', ids['tmp:payment']!)
		const draft = Object.entries(((lifecycle.machines as Record<string, JsonObject>)[lifecycle.root as string]!).states as JsonObject).find(([, state]) => (state as JsonObject).key === 'draft')![0]
		const written = await later([scenario({ examples: { inputs: [{ id: nounColumn, source: { noun: ids['tmp:pnoun']! } }, { id: stateColumn, source: { lifecycleId: ids['tmp:payment']! } }], expects: [], rows: [{ source: 'requirement', values: { [nounColumn]: true, [stateColumn]: draft }, expect: {} }] } })])
		const id = written.aliases['tmp:s']!
		const before = await readFile(join(root, 'semantic', 'scenarios', `${id}.json`), 'utf8')
		const read = (await readSemanticNodeById(engine, id)).view!
		const view = read.node.data.examples as JsonObject & { inputs: JsonObject[]; rows: JsonObject[] }
		expect(Object.keys(view.rows[0]!.values as JsonObject).sort()).toEqual([nounColumn, stateColumn].sort())
		const { title, given, when, then, demonstrates } = read.node.data
		await write(engine, [{ op: 'update', id, data: { title, given, when, then, demonstrates, examples: view } as JsonObject }], { [id]: read.resource.revision })
		expect(await readFile(join(root, 'semantic', 'scenarios', `${id}.json`), 'utf8')).toBe(before)
	})

	it('reports a state that is not the member\'s, a member path and a Lifecycle that do not resolve', async () => {
		const { engine, ids, later } = await workspace([{ op: 'create', kind: 'lifecycle', alias: 'tmp:flow', data: keyViewOf(ORDER_FLOW) }])
		// 欄 ID 是 Workspace 唯一的元素 ID：每個 Scenario 各自一個。
		const scenarioWith = (source: JsonObject, state: string, alias: string) => {
			const column = newId()
			return scenario({ examples: { inputs: [{ id: column, source }], expects: [], rows: [{ source: 'requirement', values: { [column]: state }, expect: {} }] } }, alias)
		}
		const written = await later([
			scenarioWith({ lifecycleId: ids['tmp:payment']! }, newId(), 'tmp:st'),
			scenarioWith({ lifecycleId: ids['tmp:flow']!, member: [newId()] }, newId(), 'tmp:m'),
			scenarioWith({ lifecycleId: newId() }, newId(), 'tmp:l'),
		])
		const diagnostics = await validate(engine)
		const codesOf = (alias: string) => diagnostics.filter(item => item.node === written.aliases[alias] && item.code.startsWith('example.')).map(item => [item.level, item.code])
		expect(codesOf('tmp:st')).toEqual([['error', 'example.state_missing']])
		expect(codesOf('tmp:m')).toEqual([['error', 'example.member_missing']])
		expect(codesOf('tmp:l')).toEqual([['error', 'example.lifecycle_missing']])
	})

	it('refuses a name that two live nouns hold (changed outside specdesk) as ambiguous', async () => {
		const { root, ids, later } = await workspace()
		const copy = newId()
		const noun = JSON.parse(await readFile(join(root, 'semantic', 'nouns', `${ids['tmp:coupon']}.json`), 'utf8')) as JsonObject
		await writeFile(join(root, 'semantic', 'nouns', `${copy}.json`), resourceJsonBytes({ ...noun, id: copy }))
		expect(await refusal(later([scenario({ examples: { inputs: ['coupon'], expects: [], rows: [{ source: 'requirement', values: { coupon: '0' }, expect: {} }] } })]))).toContainEqual(['semantic.examples_ref_ambiguous', '/operations/0/data/examples/inputs/0'])
	})

	it('names the example data, not the step text, when a value in it would break the step line', async () => {
		const { engine, ids } = await workspace()
		const fixture = await engine.collection('fixture').create({ name: '怪', noun: ids['tmp:items']!, value: [{ unitPrice: '1 ', quantity: '1' }] })
		await write(engine, [{ op: 'create', kind: 'scenario', data: { title: 'F', given: ['明細 {{value:items}}'], when: ['w'], then: ['t'], demonstrates: [ids['tmp:shipping']!], examples: { inputs: ['items'], expects: [], rows: [{ source: 'derived', values: { items: { fixture: fixture.id } }, expect: {} }] } } }])
		const error = await exportGherkin(engine, { id: ids['tmp:order']! }).then(() => undefined, (caught: unknown) => caught as { code: string; diagnostics: readonly { message: string }[] })
		expect(error?.code).toBe('gherkin.invalid_source')
		expect(error?.diagnostics[0]!.message).toContain('example data')
		expect(error?.diagnostics[0]!.message).not.toContain('this step has a line break')
	})
	// 匯出照分級（21 §4〔共識：D472〕、11 §2）：只因 A 級和例子列缺值拒絕。同一條 Rule 內的單位錯誤是 B 級，validate 報 error、擋 merge，不擋匯出；
	// 列缺少輸入欄的值（匯出會缺值）照樣拒絕。
	it('exports past a B-level problem such as a unit error inside a Rule, but refuses an examples row missing an input value (11 §2, D472)', async () => {
		const { engine, ids, later } = await workspace()
		const written = await later([
			{ op: 'create', kind: 'rule', alias: 'tmp:bad', data: { parent: 'tmp:order', statement: '單位寫錯。', expression: { formulas: { badUnit: { type: { type: 'decimal', scale: 1 }, expression: { op: 'add', args: [{ literal: { type: 'decimal', value: '1.0', unit: 'kg' } }, { literal: { type: 'decimal', value: '1.0' } }] } } } } } },
			scenario({ examples: shippingExamples() }),
		])
		const bad = written.aliases['tmp:bad']!
		expect((await validate(engine)).filter(item => item.node === bad && item.level === 'error').map(item => item.code)).toContain('semantic.expression_invalid')
		const exported = await exportGherkin(engine, { id: ids['tmp:order']! })
		expect(exported.files[0]!.content).toContain(`@spec:examples:${written.aliases['tmp:s']!}`)
		const missing = await later([scenario({ examples: shippingExamples([{ title: '少了折價券', source: 'requirement', values: { items: [{ unitPrice: '999', quantity: '1' }] }, expect: { shipping: '80' } }]) }, 'tmp:missing')])
		const stored = examplesOf((await engine.collection('scenario').read(missing.aliases['tmp:missing']!))!.data)
		const error = await exportGherkin(engine, { id: ids['tmp:order']! }).then(() => undefined, (caught: unknown) => caught as { code: string; diagnostics: readonly { code: string; path: string }[] })
		expect(error?.code).toBe('gherkin.invalid_source')
		expect(error?.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.examples_invalid', `/examples/rows/0/values/${stored.inputs[1]!.id as string}`]])
	})
})

// ---- owner 的決定 D379–D381 ----

describe('rows in infeasible combinations and guards missing inputs (D379, D380, D381)', () => {
	const tables: readonly SemanticOperation[] = [
		{ op: 'create', kind: 'rule', alias: 'tmp:strict', data: { parent: 'tmp:order', statement: '貨到付款不可能。', decisionTable: { key: 'strict', inputs: ['paymentMethod'], outputs: [{ key: 'ok', type: { type: 'boolean' } }, { key: 'manual', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'card', when: { paymentMethod: 'card' }, then: { ok: true, manual: false } }], infeasible: [{ when: { paymentMethod: 'cashOnDelivery' }, why: '不收貨到付款。' }] } } },
		{ op: 'create', kind: 'rule', alias: 'tmp:pair', data: { parent: 'tmp:order', statement: '有折價券時不能貨到付款。', decisionTable: { key: 'pair', inputs: ['paymentMethod', 'coupon'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'any', then: { ok: true } }], infeasible: [{ when: { paymentMethod: 'cashOnDelivery', coupon: { gt: '0' } }, why: '折價券只給信用卡。' }] } } },
		{ op: 'create', kind: 'rule', alias: 'tmp:draftCod', data: { parent: 'tmp:order', statement: '草稿不能選貨到付款。', decisionTable: { key: 'draftCod', inputs: [{ lifecycleId: 'tmp:payment' }, 'paymentMethod'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'any', then: { ok: true } }], infeasible: [{ when: { payment: 'draft', paymentMethod: 'cashOnDelivery' }, why: '草稿階段還沒選付款方式。' }] } } },
	]

	it('reports a row whose inputs fall in an infeasible combination as a known contradiction with the source hint (D379)', async () => {
		const { engine, ids } = await workspace([...tables, scenario({ examples: { inputs: ['paymentMethod'], expects: ['strict.ok'], rows: [{ source: 'requirement', values: { paymentMethod: 'cashOnDelivery' }, expect: { 'strict.ok': true } }] } })])
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:s'] && item.code === 'example.infeasible')
		expect(found.map(item => [item.level, item.kind])).toEqual([['advisory', 'knownContradiction']])
		expect(found[0]!.example).toMatchObject({ source: 'requirement', hint: expect.stringContaining('check the formula or the requirement first') })
		// 指得出是哪一個組合，不寫編譯後的名稱。
		expect(found[0]!.message).toContain('declares infeasible (/decisionTable/infeasible/0)')
		// 已知矛盾不擋 merge（D265）。
		expect(blocksMerge(found)).toEqual([])
	})

	it('checks every table whose inputs a row gives, without an expected column or a guard; not the tables it gives only some inputs of; once per row and table (D380)', async () => {
		const { engine, ids } = await workspace([...tables,
			scenario({ title: '只有付款方式', examples: { inputs: ['paymentMethod'], expects: [], rows: [{ source: 'requirement', values: { paymentMethod: 'card' }, expect: {} }, { source: 'derived', values: { paymentMethod: 'cashOnDelivery' }, expect: {} }] } }),
			scenario({ title: '有預期', examples: { inputs: ['paymentMethod'], expects: ['strict.ok', 'strict.manual'], rows: [{ source: 'requirement', values: { paymentMethod: 'cashOnDelivery' }, expect: { 'strict.ok': true, 'strict.manual': false } }] } }, 'tmp:e'),
			scenario({ title: '路徑', eventPath: { lifecycleId: 'tmp:payment', events: ['submit'] }, examples: { inputs: ['paymentMethod'], expects: [], rows: [{ source: 'requirement', values: { paymentMethod: 'cashOnDelivery' }, expect: {} }] } }, 'tmp:p'),
		])
		const diagnostics = await validate(engine)
		const infeasible = (alias: string) => diagnostics.filter(item => item.node === ids[alias] && item.code === 'example.infeasible').map(item => [item.path, item.example?.table])
		const table = async (alias: string) => ((await stored(engine, 'rule', ids[alias]!)).decisionTable as { id: string }).id
		const strict = await table('tmp:strict')
		// 沒有預期欄也沒有 guard：給齊輸入的 strict 報出；pair 只給了付款方式，不報；draftCod 要 Lifecycle 的狀態，這個 Scenario 沒有。
		expect(infeasible('tmp:s')).toEqual([['/examples/rows/1', strict]])
		// 有預期欄：同一張表的兩個預期欄和給齊輸入的檢查合起來只報一次，報在第一個預期欄。
		const expected = examplesOf(await stored(engine, 'scenario', ids['tmp:e']!)).expects[0]!.id
		expect(infeasible('tmp:e')).toEqual([[`/examples/rows/0/expect/${expected}`, strict]])
		// Lifecycle 欄來自 eventPath 經過的快照：draft（走 submit 之前）× 貨到付款落在不可能的組合。
		expect(infeasible('tmp:p').map(item => item[1]).sort()).toEqual([await table('tmp:draftCod'), strict].sort())
	})

	it('merges a guard whose table the rows do not give the inputs of into one unfinished diagnostic per event, listing rows and inputs; rows that give them are checked as usual (D381)', async () => {
		const { engine, ids } = await workspace([
			scenario({ title: '缺金額', eventPath: { lifecycleId: 'tmp:payment', events: ['submit', 'paymentAccepted'] }, examples: { inputs: ['paymentMethod'], expects: [], rows: [{ source: 'requirement', values: { paymentMethod: 'card' }, expect: {} }, { source: 'requirement', values: { paymentMethod: 'cashOnDelivery' }, expect: {} }] } }),
			scenario({ title: '齊全', eventPath: { lifecycleId: 'tmp:payment', events: ['submit', 'paymentAccepted'] }, examples: { inputs: ['paymentMethod', 'paymentAmount'], expects: [], rows: [{ source: 'requirement', values: { paymentMethod: 'cashOnDelivery', paymentAmount: '30000' }, expect: {} }] } }, 'tmp:full'),
		])
		const diagnostics = await validate(engine)
		const rows = examplesOf(await stored(engine, 'scenario', ids['tmp:s']!)).rows.map(row => row.id)
		const missing = diagnostics.filter(item => item.node === ids['tmp:s'] && item.code.startsWith('example.'))
		expect(missing.map(item => [item.kind, item.code, item.path])).toEqual([['unfinished', 'example.not_evaluable', '/eventPath/events/1']])
		expect(missing[0]!.example).toMatchObject({ rows, layer: 'lifecycle' })
		expect(missing[0]!.message).toContain('paymentAmount')
		expect(brief(diagnostics.filter(item => item.node === ids['tmp:full']))).toEqual([['advisory', 'knownContradiction', 'example.mismatch', '/examples/rows/0']])
	})
})

// ---- 第二輪 review 的修正（W-03f） ----

/** 讀付款方式、宣告貨到付款不可能的表（沒有 guard）。 */
const STRICT: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:strict', data: { parent: 'tmp:order', statement: '貨到付款不可能。', decisionTable: { key: 'strict', inputs: ['paymentMethod'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'any', then: { ok: true } }], infeasible: [{ when: { paymentMethod: 'cashOnDelivery' }, why: '不收貨到付款。' }] } } }

/** 一份 Lifecycle 上連續兩個條件事件（first、second），給「同一張表在路徑上有兩個 guard」用。 */
const TWICE: LegacyLifecycleInput = {
	subject: { title: '兩次確認', summary: '兩個條件事件。' },
	model: { kind: 'fsm', id: 'twice', initial: 'start', states: { start: { on: { first: 'middle' } }, middle: { on: { second: 'done' } }, done: {} } },
	events: { first: { condition: true }, second: { condition: true } },
}

const impactOn = async (engine: FileNativePersistence, sources: readonly string[], before: Awaited<ReturnType<typeof indexOf>>) => computeImpact(await indexOf(engine), sources, PRODUCT_IMPACT_POLICY, new Set(), before)
const rowIdsOf = async (engine: FileNativePersistence, id: string) => examplesOf(await stored(engine, 'scenario', id)).rows.map(row => row.id)
const rowsAffected = (affected: ReturnType<typeof computeImpact>, holder: string) => affected.filter(node => node.kind === EXAMPLE_ROW_KIND && node.holder === holder).map(node => [node.id, node.via.map(via => via.relation)])

describe('Impact of the tables a row gives every input of, of guards and of Lifecycles (review round 2: 1, 3, 11; D330, D357, D380)', () => {
	const onlyMethod = (alias = 'tmp:s', extra: JsonObject = {}) => scenario({ title: `只有付款方式 ${alias}`, ...extra, examples: { inputs: ['paymentMethod'], expects: [], rows: [{ source: 'requirement', values: { paymentMethod: 'cashOnDelivery' }, expect: {} }] } }, alias)

	it('reaches the rows when a table they give every input of changes, is created or is deleted', async () => {
		const plain: SemanticOperation = { ...STRICT, data: { ...STRICT.data as JsonObject, decisionTable: { ...(STRICT.data as JsonObject).decisionTable as JsonObject, infeasible: [] } } }
		const { engine, ids, later } = await workspace([plain, onlyMethod()])
		const scenarioId = ids['tmp:s']!
		const rows = await rowIdsOf(engine, scenarioId)
		const expected = rows.map(row => [row, ['examples.dependency']])
		// 改表：加上不可能的組合。validate 的結果變了，Impact 也要列出這一列。
		const rule = ids['tmp:strict']!
		let before = await indexOf(engine)
		const data = await stored(engine, 'rule', rule)
		const table = structuredClone(data.decisionTable) as JsonObject & { inputs: { id: string }[] }
		const cod = ((await stored(engine, 'noun', ids['tmp:paymentMethod']!)).type as JsonObject & { values: { id: string; value: string }[] }).values.find(value => value.value === 'cashOnDelivery')!.id
		table.infeasible = [{ id: newId(), when: { [table.inputs[0]!.id]: cod }, why: 'x' }]
		await write(engine, [{ op: 'update', id: rule, data: { ...data, decisionTable: table } }], { [rule]: await revisionOf(engine, 'rule', rule) })
		expect(brief((await validate(engine)).filter(item => item.node === scenarioId))).toEqual([['advisory', 'knownContradiction', 'example.infeasible', '/examples/rows/0']])
		expect(rowsAffected(await impactOn(engine, [rule], before), scenarioId)).toEqual(expected)
		// 新建一張這一列給齊輸入的表。
		before = await indexOf(engine)
		const created = await later([{ ...STRICT, alias: 'tmp:new', data: { ...STRICT.data as JsonObject, decisionTable: { ...(STRICT.data as JsonObject).decisionTable as JsonObject, key: 'another' } } }])
		expect(rowsAffected(await impactOn(engine, [created.aliases['tmp:new']!], before), scenarioId)).toEqual(expected)
		// 刪除那條 Rule：表不在了，這一列的結果跟著變。
		before = await indexOf(engine)
		await later([{ op: 'delete', id: rule }], { [rule]: await revisionOf(engine, 'rule', rule) })
		expect(rowsAffected(await impactOn(engine, [rule], before), scenarioId)).toEqual(expected)
	})

	it('reaches the rows when the guard of a table on the path is removed, with or without its condition anchor', async () => {
		// 這一列沒給金額：付款決策表不是「給齊輸入」的表，只靠路徑上的 guard 進依賴。
		const path = { eventPath: { lifecycleId: 'tmp:payment', events: ['submit', 'paymentAccepted'] } }
		for (const keepAnchor of [true, false]) {
			const { engine, ids } = await workspace([onlyMethod('tmp:s', path)])
			const scenarioId = ids['tmp:s']!
			const rule = ids['tmp:decision']!
			const before = await indexOf(engine)
			const data = await stored(engine, 'rule', rule)
			const table = structuredClone(data.decisionTable) as JsonObject & { guards: JsonObject[] }
			// 拿掉 paymentAccepted 的 guard（第一個）；不留錨點時連 condition 錨點一起拿掉。
			table.guards = table.guards.slice(1)
			const anchors = keepAnchor ? data.anchors : (data.anchors as JsonObject[]).slice(1)
			await write(engine, [{ op: 'update', id: rule, data: { ...data, anchors, decisionTable: table } }], { [rule]: await revisionOf(engine, 'rule', rule) })
			expect(rowsAffected(await impactOn(engine, [rule], before), scenarioId)).toEqual((await rowIdsOf(engine, scenarioId)).map(row => [row, ['examples.dependency']]))
		}
	})

	it('reaches every row of a Scenario whose eventPath or state column reads a Lifecycle whose behavior changes; a wording change reaches only the Scenario (D147)', async () => {
		const { engine, ids } = await workspace([
			onlyMethod('tmp:p', { eventPath: { lifecycleId: 'tmp:payment', events: ['submit'] } }),
			scenario({ title: '狀態欄', examples: { inputs: [{ lifecycleId: 'tmp:payment' }], expects: ['canEdit.editable'], rows: [{ source: 'requirement', values: { payment: 'draft' }, expect: { 'canEdit.editable': true } }, { source: 'requirement', values: { payment: 'paid' }, expect: { 'canEdit.editable': false } }] } }, 'tmp:st'),
			onlyMethod('tmp:other'),
		])
		const lifecycle = ids['tmp:payment']!
		// 行為改變：paid 多一個退款事件。
		const refundable: LegacyLifecycleInput = { ...PAYMENT, model: { kind: 'fsm', id: 'payment', initial: 'draft', states: { draft: { on: { submit: 'awaitingPayment' } }, awaitingPayment: { on: { paymentAccepted: 'paid', paymentRejected: 'rejected' } }, paid: { on: { refund: 'rejected' } }, rejected: {} } } }
		const update = async (input: LegacyLifecycleInput) => write(engine, [{ op: 'update', id: lifecycle, data: keyViewOf(input) }], { [lifecycle]: await revisionOf(engine, 'lifecycle', lifecycle) })
		let before = await indexOf(engine)
		await update(refundable)
		let affected = await impactOn(engine, [lifecycle], before)
		for (const alias of ['tmp:p', 'tmp:st']) expect(rowsAffected(affected, ids[alias]!)).toEqual((await rowIdsOf(engine, ids[alias]!)).map(row => [row, ['examples.dependency']]))
		expect(rowsAffected(affected, ids['tmp:other']!)).toEqual([])
		// 只改說明文字：Scenario 照 D147 受影響，列不受影響。
		before = await indexOf(engine)
		await update({ ...refundable, subject: { title: '付款', summary: '訂單付款的狀態（改寫說明）。' } })
		affected = await impactOn(engine, [lifecycle], before)
		expect(affected.filter(node => node.kind === EXAMPLE_ROW_KIND)).toEqual([])
		expect(affected.some(node => node.id === ids['tmp:p'])).toBe(true)
	})
})

describe('row results for the tables a row gives every input of (review round 2: 2, 6, 9)', () => {
	it('lists each such table with its status in the read and in evaluate_expressions, the same judgment as validate', async () => {
		const { engine, ids } = await workspace([STRICT, scenario({ examples: { inputs: ['paymentMethod'], expects: [], rows: [{ source: 'requirement', values: { paymentMethod: 'cashOnDelivery' }, expect: {} }, { source: 'requirement', values: { paymentMethod: 'card' }, expect: {} }] } })])
		const read = (await readSemanticNodeById(engine, ids['tmp:s']!)).view!
		expect(read.examples!.rows!.map(row => row.tables)).toEqual([[{ table: 'strict', status: 'infeasible', code: 'example.infeasible' }], [{ table: 'strict', status: 'consistent' }]])
		const evaluated = await evaluateInIndex(await indexOf(engine), { scenario: ids['tmp:s']! })
		expect(evaluated.scenario).toEqual({ id: ids['tmp:s'], rows: read.examples!.rows })
	})

	it('marks the second guard of a table on the path as infeasible when the first already reported it, without a second diagnostic', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:twice', data: keyViewOf(TWICE) },
			{ op: 'create', kind: 'rule', alias: 'tmp:gate', data: { parent: 'tmp:order', statement: '兩次都看付款方式。', anchors: [{ lifecycleId: 'tmp:twice', event: 'first', kind: 'condition' }, { lifecycleId: 'tmp:twice', event: 'second', kind: 'condition' }],
				decisionTable: { key: 'gate', inputs: ['paymentMethod'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'any', then: { ok: true } }], infeasible: [{ when: { paymentMethod: 'cashOnDelivery' }, why: 'x' }],
					guards: [{ event: 'first', output: 'ok', values: [true] }, { event: 'second', output: 'ok', values: [true] }] } } },
			scenario({ eventPath: { lifecycleId: 'tmp:twice', events: ['first', 'second'] }, examples: { inputs: ['paymentMethod'], expects: [], rows: [{ source: 'requirement', values: { paymentMethod: 'cashOnDelivery' }, expect: {} }] } }),
		])
		expect(brief((await validate(engine)).filter(item => item.node === ids['tmp:s']))).toEqual([['advisory', 'knownContradiction', 'example.infeasible', '/examples/rows/0']])
		const row = (await readSemanticNodeById(engine, ids['tmp:s']!)).view!.examples!.rows![0]!
		expect(row.guards.map(guard => [guard.event, guard.status])).toEqual([['first', 'infeasible'], ['second', 'infeasible']])
		expect(row.tables).toEqual([{ table: 'gate', status: 'infeasible', code: 'example.infeasible' }])
	})

	it('reads an upstream table output at the guard\'s step: the guard on a path sees the output decided from the state at that step, not at the end (D468)', async () => {
		// stage 讀 twice 的狀態；gate 讀 stage 的輸出，guard 在 first 上。路徑只走 first：那一步之前在 start，stage 說還沒開始，gate 產生 first。
		// 用路徑走完的狀態（middle）算 stage 的話，gate 不產生 first，會報錯的 example.mismatch。
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:twice', data: keyViewOf(TWICE) },
			{ op: 'create', kind: 'rule', alias: 'tmp:stage', data: { parent: 'tmp:order', statement: '看走到哪裡。', decisionTable: { key: 'stage', inputs: [{ lifecycleId: 'tmp:twice' }], outputs: [{ key: 'started', type: { type: 'boolean' } }], hitPolicy: 'first',
				rules: [{ key: 'notYet', when: { twice: 'start' }, then: { started: false } }, { key: 'otherwise', then: { started: true } }] } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:gate', data: { parent: 'tmp:order', statement: '還沒開始才能走第一步。', anchors: [{ lifecycleId: 'tmp:twice', event: 'first', kind: 'condition' }],
				decisionTable: { key: 'gate', inputs: ['stage.started'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'fresh', when: { 'stage.started': false }, then: { ok: true } }, { key: 'otherwise', then: { ok: false } }],
					guards: [{ event: 'first', output: 'ok', values: [true] }] } } },
			scenario({ eventPath: { lifecycleId: 'tmp:twice', events: ['first'] }, demonstrates: ['tmp:gate'], examples: { inputs: ['paymentMethod'], expects: ['stage.started'], rows: [{ source: 'requirement', values: { paymentMethod: 'card' }, expect: { 'stage.started': true } }] } }),
		])
		expect(brief((await validate(engine)).filter(item => item.node === ids['tmp:s']))).toEqual([])
		const row = (await readSemanticNodeById(engine, ids['tmp:s']!)).view!.examples!.rows![0]!
		expect(row.guards.map(guard => [guard.event, guard.status])).toEqual([['first', 'consistent']])
		// 預期欄照路徑走完的狀態（middle）：stage 說已經開始。
		expect(row.expects.map(item => [item.display, item.actual, item.status])).toEqual([['stage.started', true, 'consistent']])
	})

	describe('through a noun computed by the upstream output (D468)', () => {
		// stage 讀 twice 的狀態；startedFlag 由 stage.started 算；fresh 是 startedFlag 為 false。路徑只走 first：那一步之前在 start。
		const operations = (gate: JsonObject, extra: readonly SemanticOperation[] = []): SemanticOperation[] => [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:twice', data: keyViewOf(TWICE) },
			{ op: 'create', kind: 'rule', alias: 'tmp:stage', data: { parent: 'tmp:order', statement: '看走到哪裡。', decisionTable: { key: 'stage', inputs: [{ lifecycleId: 'tmp:twice' }], outputs: [{ key: 'started', type: { type: 'boolean' } }], hitPolicy: 'first',
				rules: [{ key: 'notYet', when: { twice: 'start' }, then: { started: false } }, { key: 'otherwise', then: { started: true } }] } } },
			{ op: 'create', kind: 'noun', alias: 'tmp:startedFlag', data: { key: 'startedFlag', title: '已開始', definition: '由 stage 算。', type: { type: 'boolean' }, definedBy: { output: 'stage.started' } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:fresh', data: { parent: 'tmp:order', statement: '還沒開始。', expression: { predicates: { fresh: { predicate: { op: 'eq', args: [{ noun: 'startedFlag' }, { literal: { type: 'boolean', value: false } }] } } } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:gate', data: { parent: 'tmp:order', statement: '還沒開始才能走第一步。', anchors: [{ lifecycleId: 'tmp:twice', event: 'first', kind: 'condition' }], decisionTable: gate } },
			...extra,
		]
		const gateOn = (column: string, fresh: boolean): JsonObject => ({ key: 'gate', inputs: [column], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'fresh', when: { [column]: fresh }, then: { ok: true } }, { key: 'otherwise', then: { ok: false } }], guards: [{ event: 'first', output: 'ok', values: [true] }] })
		const path = (expects: readonly string[], expect: JsonObject) => scenario({ eventPath: { lifecycleId: 'tmp:twice', events: ['first'] }, demonstrates: ['tmp:gate'], examples: { inputs: ['paymentMethod'], expects: [...expects], rows: [{ source: 'requirement', values: { paymentMethod: 'card' }, expect }] } })
		const rowOf = async (engine: FileNativePersistence, id: string) => (await readSemanticNodeById(engine, id)).view!.examples!.rows![0]!

		it('the guard reads the computed noun directly at its step; the expected column at the end', async () => {
			const { engine, ids } = await workspace([...operations(gateOn('startedFlag', false)), path(['startedFlag'], { startedFlag: true })])
			expect(brief((await validate(engine)).filter(item => item.node === ids['tmp:s']))).toEqual([])
			const row = await rowOf(engine, ids['tmp:s']!)
			expect(row.guards.map(guard => [guard.event, guard.status])).toEqual([['first', 'consistent']])
			expect(row.expects.map(item => [item.display, item.actual, item.status])).toEqual([['startedFlag', true, 'consistent']])
		})

		it('the guard reads a predicate column over the computed noun at its step', async () => {
			const { engine, ids } = await workspace([...operations(gateOn('fresh', true)), path(['fresh'], { fresh: false })])
			expect(brief((await validate(engine)).filter(item => item.node === ids['tmp:s']))).toEqual([])
			const row = await rowOf(engine, ids['tmp:s']!)
			expect(row.guards.map(guard => [guard.event, guard.status])).toEqual([['first', 'consistent']])
			expect(row.expects.map(item => [item.display, item.actual, item.status])).toEqual([['fresh', false, 'consistent']])
		})

		it('checks every step of a table that reaches the Lifecycle only through the computed noun: an infeasible combination at step 0 is reported (D380)', async () => {
			const late: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:late', data: { parent: 'tmp:order', statement: '一定已開始。', decisionTable: { key: 'late', inputs: ['startedFlag'], outputs: [{ key: 'z', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'a', then: { z: true } }], infeasible: [{ when: { startedFlag: false }, why: '不會還沒開始。' }] } } }
			const always: JsonObject = { key: 'gate', inputs: ['paymentMethod'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'otherwise', then: { ok: true } }], guards: [{ event: 'first', output: 'ok', values: [true] }] }
			const { engine, ids } = await workspace([...operations(always, [late]), path([], {})])
			expect(brief((await validate(engine)).filter(item => item.node === ids['tmp:s']))).toEqual([['advisory', 'knownContradiction', 'example.infeasible', '/examples/rows/0']])
			expect((await rowOf(engine, ids['tmp:s']!)).tables).toContainEqual({ table: 'late', status: 'infeasible', code: 'example.infeasible' })
		})
	})

	it('gives no rows, and the reason, when a value check fails validate, the Scenario is deleted or has no examples (the same checks as validate)', async () => {
		const { engine, ids, later } = await workspace([scenario({ examples: { inputs: ['paymentAmount'], expects: [], rows: [{ source: 'requirement', values: { paymentAmount: '30000' }, expect: {} }] } }), scenario({ title: '沒有例子表' }, 'tmp:plain')])
		const noun = ids['tmp:paymentAmount']!
		const data = await stored(engine, 'noun', noun)
		await write(engine, [{ op: 'update', id: noun, data: { ...data, type: { ...(data.type as JsonObject), max: '100' } } }], { [noun]: await revisionOf(engine, 'noun', noun) })
		expect((await validate(engine)).filter(item => item.node === ids['tmp:s']).map(item => [item.level, item.code])).toEqual([['error', 'example.input_out_of_range']])
		expect((await readSemanticNodeById(engine, ids['tmp:s']!)).view!.examples).toEqual({})
		expect((await evaluateInIndex(await indexOf(engine), { scenario: ids['tmp:s']! })).scenario).toMatchObject({ id: ids['tmp:s'], unavailable: 'invalid', reason: expect.stringContaining('example.input_out_of_range') })
		expect((await evaluateInIndex(await indexOf(engine), { scenario: ids['tmp:plain']! })).scenario).toMatchObject({ unavailable: 'noExamples' })
		await later([{ op: 'delete', id: ids['tmp:s']! }], { [ids['tmp:s']!]: await revisionOf(engine, 'scenario', ids['tmp:s']!) })
		expect((await evaluateInIndex(await indexOf(engine), { scenario: ids['tmp:s']! })).scenario).toMatchObject({ unavailable: 'deleted' })
	})

	it('keeps the position of the rows the budget did not reach', async () => {
		const { engine, ids } = await workspace([scenario({ examples: { inputs: [{ lifecycleId: 'tmp:payment' }], expects: ['canEdit.editable'], rows: [{ source: 'requirement', values: { payment: 'draft' }, expect: { 'canEdit.editable': true } }] } })])
		const index = await indexOf(engine)
		const { exampleRowResults } = await import('../src/platform/semantic/examples-check')
		const results = await exampleRowResults(index.resources.find(item => item.id === ids['tmp:s'])!.data, false, { ...indexExamplesContext(index), budget: { remaining: 0 } })
		expect('rows' in results && results.rows.map(row => [row.position, row.expects.map(item => item.status)])).toEqual([[{ states: { payment: 'draft' } }, ['incomplete']]])
	})

	it('loads the example data a row uses in the read', async () => {
		const { engine, ids } = await workspace()
		const fixture = await engine.collection('fixture').create({ name: '兩件', noun: ids['tmp:items']!, value: [{ unitPrice: '500', quantity: '2' }] })
		const result = await write(engine, [{ op: 'create', kind: 'scenario', alias: 'tmp:f', data: { title: 'F', when: ['w'], then: ['t'], demonstrates: [ids['tmp:shipping']!], examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [{ source: 'requirement', values: { items: { fixture: fixture.id }, coupon: '0' }, expect: { shipping: '0' } }] } } }])
		const rows = (await readSemanticNodeById(engine, result.aliases['tmp:f']!)).view!.examples!.rows!
		expect(rows[0]!.expects.map(item => [item.actual, item.status])).toEqual([['0', 'consistent']])
	})
})

describe('consistency details (review round 2: 4, 5, 10)', () => {
	it('merges a guard event two tables guard into one finding, naming both tables, each row once', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:g2', data: { parent: 'tmp:order', statement: 'g2', anchors: [{ lifecycleId: 'tmp:payment', event: 'paymentAccepted', kind: 'condition' }], decisionTable: { key: 'second', inputs: ['coupon'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'any', then: { ok: true } }], guards: [{ event: 'paymentAccepted', output: 'ok', values: [true] }] } } },
			scenario({ eventPath: { lifecycleId: 'tmp:payment', events: ['submit', 'paymentAccepted'] }, examples: { inputs: ['items'], expects: [], rows: [{ source: 'requirement', values: { items: [] }, expect: {} }, { source: 'requirement', values: { items: [{ unitPrice: '1', quantity: '1' }] }, expect: {} }] } }),
		])
		const rows = await rowIdsOf(engine, ids['tmp:s']!)
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:s'] && item.code.startsWith('example.'))
		expect(found.map(item => [item.code, item.path, item.example?.rows])).toEqual([['example.not_evaluable', '/eventPath/events/1', rows]])
		expect(found[0]!.message).toContain('paymentDecision, second')
		expect(found[0]!.message).toContain('coupon')
	})

	// D483 (3)：merge 只在預算用完（`example.budgetExhausted`）時不把那張表的矛盾算成新造成的；同一個診斷碼來自每一列決定性的上限（這裡是
	// maxListItems）時兩邊算出來相同，同一張表上新的不符照樣擋 merge。
	it('leaves out of the new known contradictions only a table whose check ran out of the shared budget, not one over a per-row limit (D483 (3))', async () => {
		const over = { source: 'requirement', values: { items: [{ unitPrice: '1', quantity: '1' }, { unitPrice: '1', quantity: '1' }], coupon: '0' }, expect: { shipping: '80' } }
		const wrong = { title: '寫錯', source: 'requirement', values: { items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' }, expect: { shipping: '0' } }
		const { engine, ids, later } = await workspace([scenario({ examples: shippingExamples([over]) })])
		const s = ids['tmp:s']!
		const findings = async (options: Readonly<{ budget?: { remaining: number } }> = {}): Promise<readonly ValidationDiagnostic[]> => {
			clearDerivedIndexCache()
			const index = await indexOf(engine)
			const found = await checkExamples(index.resources.find(item => item.id === s)!.data, false, { ...indexExamplesContext(index), limits: { maxListItems: 1 }, ...options })
			return found.map(item => ({ ...item, node: s }))
		}
		const base = await findings()
		expect(base.map(item => [item.code, item.example?.budgetExhausted ?? false])).toEqual([['example.evaluation_incomplete', false]])
		await later([{ op: 'update', id: s, data: { title: '運費', when: ['顧客結帳'], then: ['看到運費'], demonstrates: ['tmp:shipping'], examples: shippingExamples([over, wrong]) } }], { [s]: await revisionOf(engine, 'scenario', s) })
		const result = await findings()
		const mismatch = result.filter(item => item.code === 'example.mismatch')
		expect(mismatch).toHaveLength(1)
		expect(newKnownContradictions(result, base)).toEqual(mismatch)
		// 同樣的內容，base 那一次的預算在第一列就用完：比不出是不是這次造成的，不算新的。
		const exhausted = await findings({ budget: { remaining: 0 } })
		expect(exhausted.map(item => [item.code, item.example?.budgetExhausted ?? false])).toEqual([['example.evaluation_incomplete', true]])
		expect(newKnownContradictions(result, exhausted)).toEqual([])
		expect(newKnownContradictions([...result, ...exhausted], [])).toEqual([])
	})

	it('reports an evaluation over bedrock\'s limits (more list items than maxListItems) as a check that did not finish (11 §7.4)', async () => {
		const { engine, ids } = await workspace([scenario({ examples: shippingExamples([{ source: 'requirement', values: { items: [{ unitPrice: '1', quantity: '1' }, { unitPrice: '1', quantity: '1' }], coupon: '0' }, expect: { shipping: '80' } }]) })])
		const index = await indexOf(engine)
		const found = await checkExamples(index.resources.find(item => item.id === ids['tmp:s'])!.data, false, { ...indexExamplesContext(index), limits: { maxListItems: 1 } })
		expect(found.map(item => [item.kind, item.code])).toEqual([['checkIncomplete', 'example.evaluation_incomplete']])
	})

	it('finds tables through formula columns and state columns, not deleted ones, and not those the row gives only some inputs of', async () => {
		const { engine, ids, later } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:big', data: { parent: 'tmp:order', statement: 'big', decisionTable: { key: 'big', inputs: ['discounted'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'any', then: { ok: true } }], infeasible: [{ when: { discounted: { gt: '100' } }, why: 'x' }] } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:st', data: { parent: 'tmp:order', statement: 'st', decisionTable: { key: 'st', inputs: [{ lifecycleId: 'tmp:payment' }], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'any', then: { ok: true } }], infeasible: [{ when: { payment: 'paid' }, why: 'x' }] } } },
			STRICT,
			scenario({ title: 'f', examples: { inputs: ['items', 'coupon'], expects: [], rows: [{ source: 'requirement', values: { items: [{ unitPrice: '999', quantity: '1' }], coupon: '0' }, expect: {} }] } }, 'tmp:f'),
			scenario({ title: 'partial', examples: { inputs: ['items'], expects: [], rows: [{ source: 'requirement', values: { items: [{ unitPrice: '999', quantity: '1' }] }, expect: {} }] } }, 'tmp:p'),
			scenario({ title: 'state', examples: { inputs: [{ lifecycleId: 'tmp:payment' }], expects: [], rows: [{ source: 'requirement', values: { payment: 'paid' }, expect: {} }] } }, 'tmp:state'),
			scenario({ title: 'method', examples: { inputs: ['paymentMethod'], expects: [], rows: [{ source: 'requirement', values: { paymentMethod: 'cashOnDelivery' }, expect: {} }] } }, 'tmp:m'),
		])
		const infeasible = async (alias: string) => (await validate(engine)).filter(item => item.node === ids[alias] && item.code === 'example.infeasible').length
		expect([await infeasible('tmp:f'), await infeasible('tmp:p'), await infeasible('tmp:state'), await infeasible('tmp:m')]).toEqual([1, 0, 1, 1])
		// 公式欄的閉包要只讀列給的名詞：只給 items 的列沒給齊 big 的輸入（discounted 也讀 coupon），big 不在列的 `tables`，也不是這一列的依賴。
		const tablesOf = async (alias: string) => (await readSemanticNodeById(engine, ids[alias]!)).view!.examples!.rows![0]!.tables.map(item => item.table)
		expect(await tablesOf('tmp:f')).toContain('big')
		expect(await tablesOf('tmp:p')).not.toContain('big')
		const index = await indexOf(engine)
		const world = indexWorld(index)
		const dependencies = (alias: string) => exampleRowDependencies(examplesOf(index.resources.find(item => item.id === ids[alias])!.data) as unknown as Parameters<typeof exampleRowDependencies>[0], [world])
		const big = world.decisionTableOf(ids['tmp:big']!)!.id
		expect(dependencies('tmp:f')).toContain(big)
		expect(dependencies('tmp:p')).not.toContain(big)
		// 那條 Rule 刪除之後，它的表不算（實際上已刪除）。
		await later([{ op: 'delete', id: ids['tmp:strict']! }], { [ids['tmp:strict']!]: await revisionOf(engine, 'rule', ids['tmp:strict']!) })
		expect(await infeasible('tmp:m')).toBe(0)
	})

	it('indexes enum values in expected cells and list fields once per row (21 §2)', async () => {
		const { engine, ids } = await workspace([scenario({ examples: { inputs: ['items', 'coupon', 'paymentMethod', 'paymentAmount'], expects: ['paymentDecision.reason'], rows: [{ source: 'requirement', values: { items: [{ unitPrice: '1', quantity: '1' }, { unitPrice: '2', quantity: '3' }], coupon: '0', paymentMethod: 'card', paymentAmount: '1' }, expect: { 'paymentDecision.reason': 'none' } }] } })])
		const references = (await indexOf(engine)).references.filter(reference => reference.source.id === ids['tmp:s'])
		const expected = examplesOf(await stored(engine, 'scenario', ids['tmp:s']!)).expects[0]!.id
		expect(references.filter(reference => reference.relation === 'examples.enumValue').map(reference => reference.path).sort()).toEqual([`/examples/rows/0/expect/${expected}`, expect.stringMatching(/^\/examples\/rows\/0\/values\//u)].sort())
		expect(references.filter(reference => reference.relation === 'examples.field').map(reference => reference.path.split('/').slice(0, 7).join('/'))).toEqual(expect.arrayContaining([expect.stringMatching(/\/0$/u)]))
		expect(references.filter(reference => reference.relation === 'examples.field')).toHaveLength(2)
	})

	it('gives every check of one validation the same budget run, and a new one to the next validation', async () => {
		const { engine } = await workspace([scenario({ examples: shippingExamples() }), scenario({ title: '第二個', examples: shippingExamples() }, 'tmp:second')])
		const index = await indexOf(engine)
		const runs: unknown[] = []
		const contributors = index.config.contributors.map(contributor => contributor.kind === 'scenario' && contributor.check
			? { ...contributor, check: (...args: Parameters<NonNullable<typeof contributor.check>>) => {
					runs.push(args[2].run)
					return contributor.check!(...args)
				} }
			: contributor)
		const spied = Object.assign(Object.create(Object.getPrototypeOf(index) as object) as typeof index, index, { config: { ...index.config, contributors } })
		const { validateDerivedIndex } = await import('../src/platform/derived-index/validate')
		await validateDerivedIndex(spied)
		const first = runs.splice(0)
		await validateDerivedIndex(spied)
		expect(first.length).toBeGreaterThanOrEqual(2)
		expect(new Set(first).size).toBe(1)
		expect(first[0]).toBeTypeOf('object')
		expect(runs[0]).not.toBe(first[0])
	})
})

describe('element IDs written in one batch follow their uniqueness scope (review rounds 2–3; 11 §2, D57, D352, D356)', () => {
	const two = () => workspace([scenario({ title: 'A', examples: shippingExamples() }, 'tmp:a'), scenario({ title: 'B', examples: shippingExamples() }, 'tmp:b')])
	const update = (id: string, rows: readonly JsonObject[], inputs?: readonly JsonObject[]) => ({ op: 'update' as const, id, data: { title: 'S', when: ['w'], then: ['t'], demonstrates: ['tmp:shipping'], examples: { ...shippingExamples(rows), ...(inputs ? { inputs: inputs as JsonObject[] } : {}) } } })
	const row = (extra: JsonObject = {}) => ({ source: 'requirement', values: { items: [], coupon: '0' }, expect: {}, ...extra })
	const duplicates = async (engine: FileNativePersistence) => (await validate(engine)).filter(item => item.code === 'semantic.element_id_duplicate').length

	it('refuses a written row (Workspace scope) that another element uses, whether that element\'s resource is rewritten in the batch, only touched by it, or not in it', async () => {
		for (const how of ['pending', 'touched', 'absent'] as const) {
			const { engine, ids, later } = await two()
			const [a, b] = [ids['tmp:a']!, ids['tmp:b']!]
			const column = examplesOf(await stored(engine, 'scenario', a)).inputs[0]!.id as string
			const operations: SemanticOperation[] = [update(b, [row({ id: column })])]
			const revisions: Record<string, string> = { [b]: await revisionOf(engine, 'scenario', b) }
			if (how !== 'absent') {
				operations.unshift(how === 'pending' ? update(a, [row({ title: 'x' })]) : { op: 'relate', id: a, relation: 'demonstrates', add: [ids['tmp:edit']!] } as SemanticOperation)
				revisions[a] = await revisionOf(engine, 'scenario', a)
			}
			const refused = await refusalOf(later(operations, revisions))
			// 拒絕的是明寫的列，位置在寫它的操作；A 的欄是持有者範圍，不另外報。
			expect(refused.map(item => item.path), how).toEqual([`/operations/${operations.length - 1}/data/examples/rows/0/id`])
		}
		// 公式（Workspace 範圍）和例子列：同一批裡 Rule 照讀到的 key 檢視原樣寫回（公式保留 ID），Scenario 明寫那個 ID。
		const { engine, ids, later } = await two()
		const b = ids['tmp:b']!
		const rule = ids['tmp:shipping']!
		const formulas = ((await stored(engine, 'rule', rule)).expression as JsonObject).formulas as Record<string, JsonObject>
		const formulaId = Object.entries(formulas).find(([, item]) => item.key === 'shipping')![0]
		const keyView = (await readSemanticNodeById(engine, rule)).view!.node.data
		const crossed = await refusalOf(later([{ op: 'update', id: rule, data: keyView as JsonObject }, update(b, [row({ id: formulaId })])], { [b]: await revisionOf(engine, 'scenario', b), [rule]: await revisionOf(engine, 'rule', rule) }))
		expect(crossed.map(item => [item.code, item.path])).toEqual([['semantic.element_id_duplicate', '/operations/1/data/examples/rows/0/id']])
		// 反過來：同一批裡 Scenario 改寫例子表、Rule 把公式的 ID 明寫成那個 Scenario 的欄 ID（公式是 Workspace 範圍，對照所有其他元素）。
		const a = ids['tmp:a']!
		const column = examplesOf(await stored(engine, 'scenario', a)).inputs[0]!.id as string
		const renamed = structuredClone((await readSemanticNodeById(engine, rule)).view!.node.data) as JsonObject & { expression: { formulas: Record<string, JsonObject> } }
		renamed.expression.formulas.shipping!.id = column
		const formula = await refusalOf(later([update(a, [row({ title: 'kept' })]), { op: 'update', id: rule, data: renamed }], { [a]: await revisionOf(engine, 'scenario', a), [rule]: await revisionOf(engine, 'rule', rule) }))
		expect(formula.map(item => [item.code, item.path])).toEqual([['semantic.element_id_duplicate', '/operations/1/data/expression/formulas/shipping']])
	})

	it('takes a holder-scope element (a column, a decision table rule) that another holder uses, whatever else the batch touches; validate reports it (20 §7)', { timeout: HEAVY_TEST_TIMEOUT_MS }, async () => {
		// E1、E2：B 的輸入欄用 A 的欄 ID；A 不在這一批、同一批只 relate A，或同一批也改寫 A 的例子表。
		for (const touch of [false, 'relate', 'rewrite'] as const) {
			const { engine, ids, later } = await two()
			const [a, b] = [ids['tmp:a']!, ids['tmp:b']!]
			const column = examplesOf(await stored(engine, 'scenario', a)).inputs[0]!.id as string
			const operations: SemanticOperation[] = [update(b, [row()], [{ id: column, source: { noun: ids['tmp:items']! } }, { source: { noun: ids['tmp:coupon']! } }])]
			const revisions: Record<string, string> = { [b]: await revisionOf(engine, 'scenario', b) }
			if (touch) {
				operations.unshift(touch === 'relate' ? { op: 'relate', id: a, relation: 'demonstrates', add: [ids['tmp:edit']!] } as SemanticOperation : update(a, [row({ title: 'kept' })], [{ id: column, source: { noun: ids['tmp:items']! } }, { source: { noun: ids['tmp:coupon']! } }]))
				revisions[a] = await revisionOf(engine, 'scenario', a)
			}
			await later(operations, revisions)
			expect(examplesOf(await stored(engine, 'scenario', b)).inputs[0]!.id).toBe(column)
			expect(await duplicates(engine)).toBe(2)
			// E4：之後把 A、B 照讀到的原樣一起寫回，結果相同（原本就有的 ID 不在寫入時拒絕）。
			const asRead = async (id: string) => (await readSemanticNodeById(engine, id)).view!.node.data as JsonObject
			await later([{ op: 'update', id: a, data: await asRead(a) }, { op: 'update', id: b, data: await asRead(b) }], { [a]: await revisionOf(engine, 'scenario', a), [b]: await revisionOf(engine, 'scenario', b) })
			expect(await duplicates(engine)).toBe(2)
		}
		// E3：兩張決策表共用一個規則 ID；另一張表所在的 Rule 這一批有沒有被碰到（`move` 讓 rank 重新配發）都一樣。
		const T2: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:t2', data: { parent: 'tmp:order', statement: 't2', decisionTable: { key: 't2', inputs: ['paymentMethod'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'any', then: { ok: true } }] } } }
		for (const touch of [false, true]) {
			const { engine, ids, later } = await workspace([T2])
			const [edit, t2] = [ids['tmp:edit']!, ids['tmp:t2']!]
			const ruleId = ((await stored(engine, 'rule', edit)).decisionTable as JsonObject & { rules: JsonObject[] }).rules[0]!.id as string
			const data = await stored(engine, 'rule', t2)
			const table = structuredClone(data.decisionTable) as JsonObject & { rules: JsonObject[] }
			table.rules[0]!.id = ruleId
			const operations: SemanticOperation[] = [{ op: 'update', id: t2, data: { ...data, decisionTable: table } }]
			const revisions: Record<string, string> = { [t2]: await revisionOf(engine, 'rule', t2) }
			if (touch) {
				operations.push({ op: 'move', id: edit, place: { first: true } } as SemanticOperation)
				revisions[edit] = await revisionOf(engine, 'rule', edit)
			}
			await later(operations, revisions)
			expect(await duplicates(engine)).toBe(2)
		}
	})

	it('still refuses a duplicate inside one holder', async () => {
		const { engine, ids, later } = await two()
		const b = ids['tmp:b']!
		const column = newId()
		expect((await refusal(later([update(b, [row()], [{ id: column, source: { noun: ids['tmp:items']! } }, { id: column, source: { noun: ids['tmp:coupon']! } }])], { [b]: await revisionOf(engine, 'scenario', b) }))).map(item => item[0])).toContain('semantic.examples_invalid')
	})

	it('writes back elements that already hold a duplicate ID, alone or together, as read (E4; validate reports the duplicate)', async () => {
		const { engine, root, ids, later } = await two()
		const [a, b] = [ids['tmp:a']!, ids['tmp:b']!]
		// 兩個變更集各自帶進同一個列 ID（只有 validate 擋）：直接在磁碟上把 A 的第一列 ID 寫進 B。
		const shared = examplesOf(await stored(engine, 'scenario', a)).rows[0]!.id
		const file = join(root, 'semantic', 'scenarios', `${b}.json`)
		const data = JSON.parse(await readFile(file, 'utf8')) as JsonObject & { examples: { rows: JsonObject[] } }
		data.examples.rows[0]!.id = shared
		await writeFile(file, resourceJsonBytes(data))
		clearDerivedIndexCache()
		expect(await duplicates(engine)).toBe(2)
		const asRead = async (id: string) => (await readSemanticNodeById(engine, id)).view!.node.data as JsonObject
		await later([{ op: 'update', id: a, data: await asRead(a) }], { [a]: await revisionOf(engine, 'scenario', a) })
		await later([{ op: 'update', id: a, data: await asRead(a) }, { op: 'update', id: b, data: await asRead(b) }], { [a]: await revisionOf(engine, 'scenario', a), [b]: await revisionOf(engine, 'scenario', b) })
		expect(examplesOf(await stored(engine, 'scenario', b)).rows[0]!.id).toBe(shared)
		expect(await duplicates(engine)).toBe(2)
	})
})
