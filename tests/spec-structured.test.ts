import { describe, expect, it } from 'vitest'
import { decisionBoxCells, decisionOutputNames, decisionRuleNames, exampleTableLayout, foldedDiagramInput, memberDiagramInput, nounElementNames, nounTypeLayout, scalarTypeText, transportValueText } from '../app/utils/spec-structured'
import { decisionTableLayout } from '../app/utils/spec-view'
import enUS from '../app/i18n/locales/en-US.json'
import zhTW from '../app/i18n/locales/zh-TW.json'
import { EVIDENCE_LEVELS } from '../src/platform/semantic/coverage'
import type { DecisionTableAnalysisView } from '../src/platform/semantic/decision-table-check'
import type { ExampleResultStatus } from '../src/platform/semantic/examples-check'
import type { ClaimCheck, SuggestedExampleRow } from '../src/platform/semantic/expression-sampling'
import { DECISION_TABLE_REF_RELATIONS, EXAMPLES_REF_RELATIONS, EXPRESSION_REF_RELATIONS } from '../src/platform/semantic/index-contributors'
import type { LifecycleCheck } from '../src/platform/semantic/lifecycle-check'
import type { Unavailable } from '../src/platform/semantic/lifecycle-lint'
import type { SpecMutationStatus } from '../src/platform/semantic/spec-mutation'

// 驗收依據（W-03i2，docs/plan/phase-1.md 的 W-03i2 列和 P1-26；11 §2、§6、§7.5、§8）。結構化內文畫面把伺服器的資料排成畫面的純函式；
// 畫面本身（瀏覽器）在 workbench-spec-browser.test.ts。這些函式只排版、不猜：對不上的東西照原樣列出來。
// (1) 決策表的區域：分析結果的方塊照伺服器給的欄名放進決策表的輸入欄，沒寫的欄是任何值，對不上的 key 另外列出；
// (2) 例子表：每一格對上它的欄，預期值照例子表寫的，求值結果（狀態、算出的值、位置）用列和欄的 ID 對；
// (3) 名詞的型別：種類、設定、清單的欄位、enum 的值；(4) Lifecycle 的圖：狀態用 member 裡的名稱，折疊圖一個公開事件一條轉換。
// (5) 伺服器回的每一種狀態、主張、理由，畫面都有自己的一句話（兩種語言都有）：P1-26「畫面上沒有籠統的『經過檢查』字樣」。

const TABLE = {
	id: 't1',
	key: 'access',
	hitPolicy: 'unique',
	inputs: [{ id: 'c1', source: { noun: 'role' } }, { id: 'c2', source: { lifecycleId: 'l1', member: [] } }],
	outputs: [{ id: 'o1', key: 'allowed', title: '可以進門', type: { type: 'boolean' } }, { id: 'o2', key: 'fee' }],
	rules: [
		{ id: 'r-a', key: 'admin', title: '管理員', when: { role: 'admin' }, then: { allowed: true } },
		{ id: 'r-b', key: 'guest', when: { role: 'guest', door: 'opened' }, then: { allowed: false } },
	],
}
const NAMES = [{ id: 'c1', key: 'role', display: '角色' }, { id: 'c2', key: 'door', display: '門' }]

describe('transport values on one line (11 §2)', () => {
	it('writes scalars as they are, lists and records with their keys, and nothing for no value', () => {
		expect(transportValueText('12.50')).toBe('12.50')
		expect(transportValueText(true)).toBe('true')
		expect(transportValueText(false)).toBe('false')
		expect(transportValueText(3)).toBe('3')
		expect(transportValueText(undefined)).toBe('')
		expect(transportValueText(null)).toBe('')
		// 沒有值（D498 (1)）：給了寫法就寫出來；沒有給的格照舊是空的。
		expect(transportValueText(null, '沒有值')).toBe('沒有值')
		expect(transportValueText(undefined, '沒有值')).toBe('')
		expect(transportValueText([{ price: '500', quantity: '2' }, { price: '80', quantity: '1' }])).toBe('[{price: 500, quantity: 2}; {price: 80, quantity: 1}]')
		expect(transportValueText([])).toBe('[]')
	})
})

describe('decision table regions (P1-26, 11 §8)', () => {
	const layout = decisionTableLayout(TABLE, NAMES)!

	it('puts each cell of a box under the column the server named, leaves unwritten columns as any value', () => {
		expect(decisionBoxCells(layout, NAMES, { door: 'closed' })).toEqual({ cells: [undefined, 'closed'], rest: [] })
		expect(decisionBoxCells(layout, NAMES, { role: { in: ['admin', 'guest'] }, door: 'opened' })).toEqual({ cells: [{ in: ['admin', 'guest'] }, 'opened'], rest: [] })
		// 欄的 ID 也認得；大小寫不分（key 的比對不分大小寫）。
		expect(decisionBoxCells(layout, NAMES, { c1: 'admin', DOOR: 'opened' })).toEqual({ cells: ['admin', 'opened'], rest: [] })
		expect(decisionBoxCells(layout, NAMES, {})).toEqual({ cells: [undefined, undefined], rest: [] })
	})

	it('lists a key it cannot match instead of guessing a column', () => {
		expect(decisionBoxCells(layout, NAMES, { role: 'admin', elsewhere: '1' })).toEqual({ cells: ['admin', undefined], rest: [{ key: 'elsewhere', value: '1' }] })
		expect(decisionBoxCells(layout, NAMES, 'not a box')).toEqual({ cells: [undefined, undefined], rest: [] })
		// 沒有伺服器的欄名時，根是 FSM 的 Lifecycle 欄讀不出名稱：它的 key 對不上，照原樣列出。
		const bare = decisionTableLayout({ ...TABLE, rules: [] })!
		expect(decisionBoxCells(bare, [], { role: 'admin', door: 'opened' })).toEqual({ cells: ['admin', undefined], rest: [{ key: 'door', value: 'opened' }] })
	})

	it('names the rows and outputs a check result mentions by ID', () => {
		expect([...decisionRuleNames(TABLE)]).toEqual([['r-a', { key: 'admin', title: '管理員' }], ['r-b', { key: 'guest' }]])
		expect([...decisionOutputNames(TABLE)]).toEqual([['o1', { key: 'allowed', title: '可以進門' }], ['o2', { key: 'fee' }]])
		// 沒有 key 的元素用 ID 稱呼；沒有 ID 的不列；格式不對的表沒有名稱。
		expect([...decisionRuleNames({ rules: [{ id: 'x' }, { key: 'no-id' }, 'broken'] })]).toEqual([['x', { key: 'x' }]])
		expect(decisionRuleNames(undefined).size).toBe(0)
		expect(decisionOutputNames({ outputs: 'broken' }).size).toBe(0)
	})
})

const EXAMPLES = {
	inputs: [{ id: 'i1', source: 'role' }, { id: 'i2', source: { lifecycleId: 'l1', member: [] } }],
	expects: [{ id: 'e1', source: 'access.allowed' }, { id: 'e2', source: 'fee' }],
	rows: [
		{ id: 'row1', title: '管理員', source: 'requirement', values: { role: 'admin', door: 'opened' }, expect: { 'access.allowed': 'yes', 'fee': '0' } },
		{ id: 'row2', source: 'derived', values: { role: 'guest' }, expect: { 'access.allowed': 'no' } },
	],
}
const COLUMNS = [
	{ id: 'i1', key: 'role', display: '角色', kind: 'noun', target: 'n1' },
	{ id: 'i2', key: 'door', display: '門', kind: 'lifecycle', target: 'l1' },
	{ id: 'e1', key: 'access.allowed', display: 'access.allowed', kind: 'output', target: 'o1' },
	{ id: 'e2', key: 'fee', display: '手續費', kind: 'formula', target: 'f1' },
]
const RESULTS = [
	{ row: 'row1', position: { reached: ['opened'], states: { door: 'opened' } }, expects: [{ column: 'e1', status: 'consistent', actual: 'yes' }, { column: 'e2', status: 'mismatch', actual: '30', code: 'example.mismatch' }], guards: [{ step: 0, event: 'open', table: 'access', produced: true, status: 'consistent' }], tables: [{ table: 'access', status: 'feasible' }] },
]

describe('example table layout (P1-26, 11 §6)', () => {
	it('lays out one column per input and expectation with the names the server gave, one row per example', () => {
		const layout = exampleTableLayout(EXAMPLES, COLUMNS, RESULTS)!
		expect(layout.inputs).toEqual([{ id: 'i1', label: '角色', kind: 'noun', target: 'n1' }, { id: 'i2', label: '門', kind: 'lifecycle', target: 'l1' }])
		expect(layout.expects).toEqual([{ id: 'e1', label: 'access.allowed', kind: 'output', target: 'o1' }, { id: 'e2', label: '手續費', kind: 'formula', target: 'f1' }])
		expect(layout.rows.map(row => [row.id, row.title, row.source, row.inputs])).toEqual([['row1', '管理員', 'requirement', ['admin', 'opened']], ['row2', undefined, 'derived', ['guest', undefined]]])
	})

	it('shows the expectation as written and the evaluation of each cell beside it, matched by row and column ID', () => {
		const [first, second] = exampleTableLayout(EXAMPLES, COLUMNS, RESULTS)!.rows
		expect(first!.expects).toEqual([{ expected: 'yes', status: 'consistent', actual: 'yes' }, { expected: '0', status: 'mismatch', actual: '30', code: 'example.mismatch' }])
		expect(first).toMatchObject({ evaluated: true, reached: ['opened'], states: [{ key: 'door', state: 'opened' }], guards: RESULTS[0]!.guards, tables: RESULTS[0]!.tables })
		// 沒有求值結果的列只有例子表寫的內容，不補狀態。
		expect(second!.expects).toEqual([{ expected: 'no' }, { expected: undefined }])
		expect(second).toMatchObject({ evaluated: false, reached: [], states: [], guards: [], tables: [] })
	})

	it('falls back to column IDs and source names without the server\'s names, and does not guess the rest', () => {
		const layout = exampleTableLayout(EXAMPLES)!
		// 來源是字串的欄讀得出名稱；根是 FSM 的 Lifecycle 欄讀不出來，它的格留空（不猜是哪個 key）。
		expect(layout.inputs).toEqual([{ id: 'i1', label: 'role', kind: '' }, { id: 'i2', label: '', kind: '' }])
		expect(layout.rows[0]!.inputs).toEqual(['admin', undefined])
		expect(layout.rows[0]!.expects).toEqual([{ expected: 'yes' }, { expected: '0' }])
		expect(layout.rows.every(row => !row.evaluated)).toBe(true)
		// 用欄的 ID 當 key 寫的格也認得。
		expect(exampleTableLayout({ ...EXAMPLES, rows: [{ id: 'r', values: { i2: 'closed' }, expect: { e2: '5' } }] })!.rows[0]).toMatchObject({ inputs: [undefined, 'closed'], expects: [{ expected: undefined }, { expected: '5' }] })
	})

	it('returns nothing for a table that is not shaped like one', () => {
		expect(exampleTableLayout(undefined)).toBeUndefined()
		expect(exampleTableLayout({ inputs: [], expects: [] })).toBeUndefined()
		expect(exampleTableLayout({ inputs: [], expects: [], rows: [] })).toEqual({ inputs: [], expects: [], rows: [] })
	})
})

describe('noun type layout (P1-26, 11 §2)', () => {
	it('lists the kind and the settings of a scalar type as written', () => {
		expect(nounTypeLayout({ type: 'money', currency: 'TWD', scale: 0, min: '0', max: '100000' })).toEqual({ kind: 'money', settings: [{ name: 'currency', value: 'TWD' }, { name: 'scale', value: '0' }, { name: 'min', value: '0' }, { name: 'max', value: '100000' }], fields: [], values: [] })
		expect(nounTypeLayout({ type: 'quantity', unit: { m: 1, s: -2 }, min: '0' })!.settings).toEqual([{ name: 'min', value: '0' }, { name: 'unit', value: 'm·s^-2' }])
	})

	it('lists enum values and the fields of a list with their types', () => {
		const role = nounTypeLayout({ type: 'enum', values: [{ id: 'v1', value: 'admin', title: '管理員' }, { id: 'v2', value: 'guest' }] })!
		expect(role).toEqual({ kind: 'enum', settings: [], fields: [], values: [{ id: 'v1', value: 'admin', title: '管理員' }, { id: 'v2', value: 'guest' }] })
		const items = nounTypeLayout({ type: 'list', maxItems: 20, fields: [{ id: 'f1', key: 'price', title: '單價', type: { type: 'money', currency: 'TWD', min: '0', max: '9999' } }, { id: 'f2', key: 'quantity', type: { type: 'integer', min: '1' } }] })!
		expect(items).toEqual({ kind: 'list', settings: [{ name: 'maxItems', value: '20' }], fields: [{ id: 'f1', key: 'price', title: '單價', type: 'money TWD [0, 9999]' }, { id: 'f2', key: 'quantity', type: 'integer ≥ 1' }], values: [] })
		// 順序有意義的清單（11 §2「順序和相同」）：名詞的設定和裡面的清單的型別都看得到。
		const steps = { type: 'list', ordered: true, fields: [] }
		expect(nounTypeLayout(steps)!.settings).toEqual([{ name: 'ordered', value: 'true' }])
		expect(scalarTypeText(steps)).toContain('ordered')
		expect(scalarTypeText({ type: 'list', fields: [] })).not.toContain('ordered')
		expect([...nounElementNames(role)]).toEqual([['v1', 'admin'], ['v2', 'guest']])
		expect([...nounElementNames(items)]).toEqual([['f1', 'price'], ['f2', 'quantity']])
		expect(nounElementNames(undefined).size).toBe(0)
	})

	it('lists the fields inside records with their whole path (D498 (3))', () => {
		const integer = { type: 'integer', min: '100', max: '599' }
		const body = { type: 'record', optional: true, fields: [{ id: 'f3', key: 'code', type: { type: 'text' } }, { id: 'f4', key: 'price', title: '金額', type: { noun: 'n-price' } }] }
		const type = { type: 'record', fields: [{ id: 'f1', key: 'status', type: integer }, { id: 'f2', key: 'body', type: body }] }
		// key 檢視裡沿用的名詞是 ID：寫名詞的名稱，查不到時寫 ID。
		expect(nounTypeLayout(type)!.fields[3]!.type).toBe('= n-price')
		const layout = nounTypeLayout(type, undefined, id => id === 'n-price' ? '單價' : undefined)!
		expect(layout.fields).toEqual([
			{ id: 'f1', key: 'status', type: 'integer [100, 599]' },
			{ id: 'f2', key: 'body', type: 'record', optional: true },
			{ id: 'f3', key: 'body.code', type: 'text' },
			{ id: 'f4', key: 'body.price', title: '金額', type: '= 單價' },
		])
		expect(nounElementNames(layout).get('f4')).toBe('body.price')
		// 沿用的名詞可以不給：型別只寫名稱，從產生的 JSON Schema 看得出來；整筆可以不給的名詞也一樣。
		const schema = { type: 'object', required: ['status'], properties: { status: {}, body: { required: ['code'], properties: { code: {}, price: {} } } } }
		for (const shown of [schema, { anyOf: [schema, { type: 'null' }] }]) expect(nounTypeLayout(type, shown)!.fields.map(field => field.optional ?? false)).toEqual([false, true, false, true])
		// 清單每一筆裡的 `record` 裡的 ref。
		const rows = { type: 'list', fields: [{ id: 'f1', key: 'place', type: { type: 'record', fields: [{ id: 'f2', key: 'view', type: { type: 'ref', list: 'n-views' } }] } }] }
		expect(nounTypeLayout(rows, { items: { properties: { place: { properties: { view: { 'x-bedrock-ref': 'views' } } } } } })!.fields.map(field => [field.key, field.type])).toEqual([['place', 'record'], ['place.view', 'ref → views']])
	})

	it('lists the fields of a list inside a record or an item with their whole path (D508)', () => {
		const lines = { type: 'list', maxItems: 5, optional: true, fields: [{ id: 'f2', key: 'sku', type: { type: 'text' } }, { id: 'f3', key: 'gift', type: { noun: 'n-gift' } }, { id: 'f4', key: 'view', type: { type: 'ref', list: 'n-views' } }] }
		const schema = { type: 'array', items: { required: ['sku'], properties: { sku: {}, gift: {}, view: { 'x-bedrock-ref': 'views' } } } }
		const shown = [['lines', 'list maxItems 5', true], ['lines.sku', 'text', false], ['lines.gift', '= n-gift', true], ['lines.view', 'ref → views', false]]
		const fields = (type: unknown, jsonSchema: unknown) => nounTypeLayout(type, jsonSchema)!.fields.map(field => [field.key, field.type, field.optional ?? false])
		const record = { type: 'object', required: [], properties: { lines: schema } }
		expect(fields({ type: 'record', fields: [{ id: 'f1', key: 'lines', type: lines }] }, record)).toEqual(shown)
		expect(fields({ type: 'record', optional: true, fields: [{ id: 'f1', key: 'lines', type: lines }] }, { anyOf: [record, { type: 'null' }] })).toEqual(shown)
		expect(fields({ type: 'list', fields: [{ id: 'f1', key: 'lines', type: lines }] }, { type: 'array', items: record })).toEqual(shown)
	})

	it('writes the identity of a list as its field key and a ref field with its list (D467)', () => {
		const widgets = nounTypeLayout({ type: 'list', identity: 'f1', fields: [{ id: 'f1', key: 'code', type: { type: 'text' } }, { id: 'f2', key: 'view', type: { type: 'ref', list: 'n-views' } }] })!
		expect(widgets.settings).toEqual([{ name: 'identity', value: 'code' }])
		expect(widgets.fields.map(field => field.type)).toEqual(['text', 'ref → n-views'])
		// 有由名詞產生的 JSON Schema 時，ref 寫指到的 list 名詞的 key（`x-bedrock-ref`）。
		const schema = { type: 'array', items: { properties: { code: { type: 'string' }, view: { 'type': 'string', 'x-bedrock-ref': 'views' } } } }
		expect(nounTypeLayout({ type: 'list', fields: [{ id: 'f1', key: 'code', type: { type: 'text' } }, { id: 'f2', key: 'view', type: { type: 'ref', list: 'n-views' } }] }, schema)!.fields.map(field => field.type)).toEqual(['text', 'ref → views'])
		// 識別欄位對不到欄位時照寫的 ID。
		expect(nounTypeLayout({ type: 'list', identity: 'gone', fields: [{ id: 'f1', key: 'code', type: { type: 'text' } }] })!.settings).toEqual([{ name: 'identity', value: 'gone' }])
	})

	it('writes a field type on one line and returns nothing for a missing type', () => {
		expect(scalarTypeText({ type: 'decimal', max: '1' })).toBe('decimal ≤ 1')
		expect(scalarTypeText({ type: 'boolean' })).toBe('boolean')
		expect(scalarTypeText('broken')).toBe('')
		expect(nounTypeLayout(undefined)).toBeUndefined()
		expect(nounTypeLayout({ values: [] })).toBeUndefined()
	})
})

describe('Lifecycle diagrams (P1-26, 11 §7.5)', () => {
	it('draws a member with the names its transitions use; the full path stays in the table', () => {
		expect(memberDiagramInput({ initial: 'closed', states: [{ name: 'closed', key: 'door.closed', final: false }, { name: 'opened', key: 'door.opened', final: true }], transitions: [{ source: 'closed', event: 'open', target: 'opened' }] })).toEqual({
			initial: 'closed',
			states: [{ id: 'closed', label: 'closed', final: false }, { id: 'opened', label: 'opened', final: true }],
			transitions: [{ source: 'closed', target: 'opened', label: 'open' }],
		})
	})

	it('writes the public event names on a member diagram in reading mode (D435 (5))', () => {
		const member = { initial: 'closed', states: [{ name: 'closed', key: 'door.closed', final: false }, { name: 'opened', key: 'door.opened', final: true }], transitions: [{ source: 'closed', event: 'open', target: 'opened', titles: ['開門', '強制開門'] }, { source: 'opened', event: 'close', target: 'closed' }] }
		expect(memberDiagramInput(member, { eventTitles: true }).transitions).toEqual([{ source: 'closed', target: 'opened', label: '開門' }, { source: 'closed', target: 'opened', label: '強制開門' }, { source: 'opened', target: 'closed', label: 'close' }])
		// 作者模式照樣寫 member 內部的事件名稱。
		expect(memberDiagramInput(member).transitions).toEqual([{ source: 'closed', target: 'opened', label: 'open' }, { source: 'opened', target: 'closed', label: 'close' }])
	})

	it('draws one transition per public event of a folded edge', () => {
		expect(foldedDiagramInput({ initial: 'open', states: ['open', 'closed'], edges: [{ source: 'open', target: 'closed', events: ['finish', 'cancel'] }, { source: 'closed', target: 'closed', events: [] }] })).toEqual({
			initial: 'open',
			states: [{ id: 'open', label: 'open' }, { id: 'closed', label: 'closed' }],
			transitions: [{ source: 'open', target: 'closed', label: 'finish' }, { source: 'open', target: 'closed', label: 'cancel' }],
		})
	})
})

// 伺服器的型別多一個值，這裡少列就過不了型別檢查（`Record<型別, true>` 要每個值都有）。
const all = <T extends string>(values: Record<T, true>): readonly string[] => Object.keys(values)
const EXAMPLE_STATUSES = all<ExampleResultStatus>({ consistent: true, mismatch: true, infeasible: true, outOfRange: true, conflict: true, notEvaluable: true, gap: true, incomplete: true, unverifiable: true, notCompared: true })
const CLAIMS = all<ClaimCheck['claim']>({ range: true, defined: true, property: true })
const CLAIM_STATUSES = all<ClaimCheck['status']>({ proved: true, bounded: true, sampled: true, counterexample: true, vacuous: true, incomplete: true })
const ANALYSIS_STATUSES = all<DecisionTableAnalysisView['status']>({ complete: true, fallback: true, incomplete: true })
const LIFECYCLE_STATUSES = all<LifecycleCheck['status']>({ complete: true, incomplete: true, invalid: true })
const UNAVAILABLE_REASONS = all<Unavailable['reason']>({ budget: true, invalid: true, fold_cycle: true })
const SUGGESTION_REASONS = all<SuggestedExampleRow['reason']>({ counterexample: true, boundary: true, mutant: true })
const MUTATION_STATUSES = all<SpecMutationStatus>({ complete: true, incomplete: true, noExamples: true, unavailable: true })
// 能指到名詞的關係（名詞的「被誰引用」會出現的）：決策表、例子表、公式和 Predicate 裡指到名詞、名詞的欄位、名詞的 enum 值的那些。
const NOUN_RELATIONS = [
	DECISION_TABLE_REF_RELATIONS.noun, DECISION_TABLE_REF_RELATIONS.typeNoun,
	EXAMPLES_REF_RELATIONS.noun, EXAMPLES_REF_RELATIONS.enumValue, EXAMPLES_REF_RELATIONS.field, EXAMPLES_REF_RELATIONS.after,
	EXPRESSION_REF_RELATIONS.noun, EXPRESSION_REF_RELATIONS.list, EXPRESSION_REF_RELATIONS.typeNoun, EXPRESSION_REF_RELATIONS.field, EXPRESSION_REF_RELATIONS.enumValue,
]

describe('every value the server reports has its own sentence in both languages (P1-26)', () => {
	const sentence = (catalog: unknown, key: string): unknown => key.split('.').reduce<unknown>((at, part) => typeof at === 'object' && at !== null ? (at as Record<string, unknown>)[part] : undefined, catalog)
	const keys = [
		...EXAMPLE_STATUSES.map(status => `spec.examples.status.${status}`),
		...CLAIMS.map(claim => `spec.definitions.claim.${claim}`),
		...EVIDENCE_LEVELS.map(level => `spec.level.${level}`),
		...['premise', 'threshold'].map(place => `spec.definitions.unreached.${place}`),
		...CLAIM_STATUSES.map(status => `spec.definitions.status.${status}`),
		...ANALYSIS_STATUSES.map(status => `spec.tableCheck.status.${status}`),
		...LIFECYCLE_STATUSES.map(status => `spec.lifecycle.check.status.${status}`),
		...UNAVAILABLE_REASONS.map(reason => `spec.lifecycle.unavailable.${reason}`),
		...SUGGESTION_REASONS.map(reason => `spec.ruleExamples.reason.${reason}`),
		...MUTATION_STATUSES.map(status => `spec.ruleExamples.mutation.status.${status}`),
		...NOUN_RELATIONS.map(relation => `spec.noun.usedIn.${relation.replaceAll('.', '_')}`),
		...['gap', 'contradiction'].flatMap(kind => ['exists', 'none', 'unknown'].map(state => `spec.tableCheck.${kind}.${state}`)),
		...['formula', 'predicate'].map(kind => `spec.definitions.kind.${kind}`),
		...['noun', 'formula', 'predicate'].map(kind => `spec.definitions.dependencyKind.${kind}`),
		...['requirement', 'derived'].map(source => `spec.examples.source.${source}`),
	]
	it.each([['en-US', enUS], ['zh-TW', zhTW]])('%s', (_locale, catalog) => {
		for (const key of keys) expect(sentence(catalog, key), key).toEqual(expect.stringMatching(/\S/u))
	})
})
