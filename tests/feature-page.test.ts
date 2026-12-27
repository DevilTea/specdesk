import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { clearEventPathReplayCache } from '../src/platform/semantic/event-path'
import type { ExampleTarget, ExampleTargetResult, RuleExampleTargets } from '../src/platform/semantic/example-targets'
import { featurePage, ruleMark } from '../src/platform/semantic/feature-page'
import { indexSemanticSource } from '../src/platform/semantic/index-contributors'
import type { LegacyLifecycleInput } from '../src/platform/semantic/lifecycle-import'
import { clearNameCache } from '../src/platform/semantic/names'
import { featureRelation, scenarioChoices } from '../app/utils/feature-page'
import { expressionWorkspace, indexOf, revisionOf, stored, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據：RFC 11 §6「Feature 頁」〔共識：D457、D460〕、§2「Feature 的關鍵情境」〔共識：D457〕。
// (1) 切換器：關鍵情境照 `keyScenarios` 的順序，各一個分頁；失效的項目（不存在、刪除、不是 Scenario、不示範這個 Feature 或它的 Rule）跳過，作者模式看得到原因；
//     其他情境是示範這個 Feature 或它的 Rule 的 Scenario，扣掉關鍵情境（D460 (1)、(7)）。舊的 `mainScenario` 當成一項的 `keyScenarios`（D460 (2)）。
// (2) 有關的 Rule：自己的（照 rank），加上 `constrains` 指向這個 Feature 或它的 Rule 的其他 Feature 的 Rule，另列一組；示範那些 Rule 的 Scenario 不算進來（D460 (7)）。
// (3) 名詞：自己的 Rule（statement、公式、Predicate、決策表）和情境（步驟、例子欄）直接引用的，不遞移展開；Lifecycle：自己的 Rule 錨定或決策表條件指到的，
//     加上情境的 `eventPath` 和例子表狀態欄指到的（D460 (7)）。
// (4) 和情境有關：`demonstrates` 的 Rule 是強關聯；錨點落在情境 `eventPath` 上的 Rule 是弱關聯（D457 (3)、D460 (8)）；名詞取步驟和例子欄的引用；Lifecycle 的路徑上色。
// (5) 正確性（D457 (6)、D460 (10)）：每條 Rule 一個標記，看 D455 報告裡的全部結果：任何一列不符是「有不符」；扣掉經證實走不到的目標之後每個目標都通過是「已驗證」；
//     沒有可以定位的目標是「只有文字」；其他是「部分驗證」。作者模式切到情境時每條 Rule 旁是這個情境的列的結果；頁首摘要分這四類，覆蓋放次要。
// (7) 操作另外一組：自己的 Rule 說到的，加上情境的 `when` 呼叫到的（11 §6〔共識：D550 (3)〕）；和名詞一樣不算已經刪除的、只有別的 Feature 的 Rule 說到的。切到情境時，它的 `when` 引用的操作亮起。
// (6) 提示寫「為什麼檢查不了」：沒有 `eventPath` 的情境、只有文字的 Rule（D457 (5)）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
	clearDerivedPathsCache()
	clearEventPathReplayCache()
})

/** 付款：draft → awaitingPayment → paid／rejected。 */
const PAYMENT: LegacyLifecycleInput = {
	subject: { title: '付款', summary: '訂單的付款狀態。' },
	model: { kind: 'fsm', id: 'payment', initial: 'draft', states: { draft: { on: { submit: 'awaitingPayment' } }, awaitingPayment: { on: { paymentAccepted: 'paid', paymentRejected: 'rejected' } }, paid: {}, rejected: {} } },
	events: { paymentAccepted: { condition: true }, paymentRejected: { condition: true } },
}

const row = (values: JsonObject, expect: JsonObject = {}): JsonObject => ({ source: 'requirement', values, expect })
const scenario = (alias: string, demonstrates: readonly string[], data: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'scenario', alias, data: { title: alias.slice(4), when: ['顧客付款'], then: ['看到結果'], demonstrates: [...demonstrates], ...data } })

const SPEC: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'noun', alias: 'tmp:paymentMethod', data: { key: 'paymentMethod', title: '付款方式', definition: '信用卡或貨到付款。', type: { type: 'enum', values: [{ value: 'card', title: '信用卡' }, { value: 'cashOnDelivery', title: '貨到付款' }] } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:paymentAmount', data: { key: 'paymentAmount', title: '付款金額', definition: '顧客付款的金額。', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:receipt', data: { key: 'receipt', title: '收據', definition: '付款之後開的收據，記{{ref:paymentAmount}}。' } },
	{ op: 'create', kind: 'noun', alias: 'tmp:note', data: { key: 'note', title: '備註', definition: '只有別的功能用到。' } },
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:payment', data: keyViewOf(PAYMENT) },
	{ op: 'create', kind: 'feature', alias: 'tmp:order', data: { title: '訂單', summary: '結帳和付款。' } },
	{ op: 'create', kind: 'feature', alias: 'tmp:other', data: { title: '出貨', summary: '別的功能。' } },
	// 決策表（三個分支），錨在付款成功的條件事件上。
	{ op: 'create', kind: 'rule', alias: 'tmp:decision', data: { parent: 'tmp:order', statement: '信用卡付款都接受；貨到付款 20000 元以下接受，超過拒絕。',
		anchors: [{ lifecycleId: 'tmp:payment', event: 'paymentAccepted', kind: 'permission' }],
		decisionTable: { key: 'paymentDecision', inputs: ['paymentMethod', 'paymentAmount'], outputs: [{ key: 'allowed', type: { type: 'boolean' } }], hitPolicy: 'first',
			rules: [
				{ key: 'card', when: { paymentMethod: 'card' }, then: { allowed: true } },
				{ key: 'codSmall', when: { paymentMethod: 'cashOnDelivery', paymentAmount: { lte: '20000' } }, then: { allowed: true } },
				{ key: 'codLarge', when: { paymentMethod: 'cashOnDelivery', paymentAmount: { gt: '20000' } }, then: { allowed: false } },
			] } } },
	// 只有文字；statement 引用收據（名詞），收據的定義再引用付款金額（不遞移展開）。
	{ op: 'create', kind: 'rule', alias: 'tmp:text', data: { parent: 'tmp:order', statement: '付款成功要開{{ref:receipt}}。' } },
	// 錨在等待付款的狀態上：走過那個狀態的情境是弱關聯。
	{ op: 'create', kind: 'rule', alias: 'tmp:wait', data: { parent: 'tmp:order', statement: '等待付款時不能改訂單。', anchors: [{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant' }] } },
	// 錨在付款被拒上：付款成功的情境不經過。
	{ op: 'create', kind: 'rule', alias: 'tmp:far', data: { parent: 'tmp:order', statement: '付款被拒時通知顧客。', anchors: [{ lifecycleId: 'tmp:payment', event: 'paymentRejected', kind: 'permission' }] } },
	// 別的 Feature 的 Rule，約束訂單的決策表那條 Rule；statement 引用的名詞不算進來。
	{ op: 'create', kind: 'rule', alias: 'tmp:limit', data: { parent: 'tmp:other', statement: '出貨前要看{{ref:note}}。', constrains: ['tmp:decision'] } },
	{ op: 'create', kind: 'rule', alias: 'tmp:ship', data: { parent: 'tmp:other', statement: '出貨。' } },
	// 信用卡付款：一列通過、一列缺預期值；走到付款成功。
	scenario('tmp:card', ['tmp:decision'], { given: ['{{ref:paymentMethod}}是 {{value:paymentMethod}}'], eventPath: { lifecycleId: 'tmp:payment', events: ['submit', 'paymentAccepted'] },
		examples: { inputs: ['paymentMethod', 'paymentAmount'], expects: ['paymentDecision.allowed'], rows: [row({ paymentMethod: 'card', paymentAmount: '100' }, { 'paymentDecision.allowed': true }), row({ paymentMethod: 'cashOnDelivery', paymentAmount: '100' })] } }),
	// 示範 Feature 本身、沒有 eventPath。
	scenario('tmp:plain', ['tmp:order']),
	scenario('tmp:extra', ['tmp:text']),
	scenario('tmp:elsewhere', ['tmp:other']),
	// 只示範別的 Feature 的約束：不算進訂單的情境。
	scenario('tmp:limited', ['tmp:limit']),
	scenario('tmp:gone', ['tmp:order']),
]

async function spec(): Promise<Readonly<{ engine: FileNativePersistence; ids: Readonly<Record<string, string>> }>> {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, SPEC)
	const ids = Object.fromEntries(Object.entries(result.aliases).map(([alias, id]) => [alias.slice(4), id]))
	await write(engine, [{ op: 'delete', id: ids.gone! }], { [ids.gone!]: await revisionOf(engine, 'scenario', ids.gone!) })
	await write(engine, [{ op: 'create', kind: 'story', data: { title: '結帳', actor: '顧客', goal: '付款', value: '拿到商品', motivates: [ids.order!] } }])
	return { engine, ids }
}

async function keyScenarios(engine: FileNativePersistence, feature: string, list: readonly string[]): Promise<void> {
	const data = await stored(engine, 'feature', feature)
	await write(engine, [{ op: 'update', id: feature, data: { ...data, keyScenarios: [...list] } }], { [feature]: await revisionOf(engine, 'feature', feature) })
}

async function page(engine: FileNativePersistence, feature: string) {
	const index = await indexOf(engine)
	return featurePage(index, indexSemanticSource(index), feature, (await computeCoverage(index)).rows)
}

describe('Feature page (11 §6, D457, D460)', () => {
	it('makes a tab of every usable key scenario in order, skips the unusable ones with the reason, and puts the other scenarios in the menu', async () => {
		const { engine, ids } = await spec()
		// 沒有設定關鍵情境：只有「全部」，示範這個 Feature 或它的 Rule、沒有刪除的情境都在選單裡（依 ID）。
		let view = await page(engine, ids.order!)
		expect(view.keyScenarios).toEqual([])
		expect(view.otherScenarios).toEqual([ids.card, ids.plain, ids.extra].sort())
		expect(view.stories).toEqual([expect.objectContaining({ actor: '顧客', goal: '付款', value: '拿到商品' })])

		await keyScenarios(engine, ids.order!, [ids.plain!, ids.elsewhere!, ids.gone!, ids.decision!, ids.card!])
		view = await page(engine, ids.order!)
		expect(view.keyScenarios).toEqual([ids.plain, ids.card])
		expect(view.keyScenarioProblems).toEqual([{ id: ids.elsewhere, problem: 'not_demonstrating' }, { id: ids.gone, problem: 'deleted' }, { id: ids.decision, problem: 'not_scenario' }])
		expect(view.otherScenarios).toEqual([ids.extra])
		// 同一個情境可以是 A 的關鍵情境、不是 B 的：出貨沒有設定，它只在出貨的選單裡（只示範約束的那一個也是出貨的）。
		const other = await page(engine, ids.other!)
		expect(other.keyScenarios).toEqual([])
		expect(other.otherScenarios).toEqual([ids.elsewhere, ids.limited].sort())
	})

	it('reads a legacy mainScenario as a one-item keyScenarios', async () => {
		const { engine, ids } = await spec()
		const file = await stored(engine, 'feature', ids.order!)
		// 繞過寫入（寫入拒絕 mainScenario）：D460 之前寫的檔案。
		const { writeFile } = await import('node:fs/promises')
		const { join } = await import('node:path')
		await writeFile(join(engine.worktreeRoot, '.specdesk', `semantic/features/${ids.order}.json`), `${JSON.stringify({ id: ids.order, ...file, mainScenario: ids.card }, null, '\t')}\n`)
		clearDerivedIndexCache()
		const view = await page(engine, ids.order!)
		expect(view.keyScenarios).toEqual([ids.card])
		expect(view.otherScenarios).toEqual([ids.plain, ids.extra].sort())
	})

	it('lists the own Rules in rank, the constraints from other Features as their own group, and the nouns and Lifecycles they and the scenarios refer to directly', async () => {
		const { engine, ids } = await spec()
		const view = await page(engine, ids.order!)
		expect(view.rules.map(rule => rule.id)).toEqual([ids.decision, ids.text, ids.wait, ids.far])
		expect(view.rules[0]).toMatchObject({ statement: '信用卡付款都接受；貨到付款 20000 元以下接受，超過拒絕。' })
		expect(view.constraints).toEqual([expect.objectContaining({ id: ids.limit, feature: { id: ids.other, title: '出貨' } })])
		// 名詞：決策表的兩個輸入、statement 引用的收據；收據定義裡的付款金額不遞移（付款金額在這裡是因為決策表）；約束那條 Rule 引用的備註不算。
		expect(view.nouns.map(noun => noun.key).sort()).toEqual(['paymentAmount', 'paymentMethod', 'receipt'])
		expect(view.nouns.map(noun => noun.title)).toEqual([...view.nouns.map(noun => noun.title)].sort(new Intl.Collator('zh-TW').compare))
		expect(view.lifecycles).toEqual([{ id: ids.payment, title: '付款' }])
		// 只示範約束的情境不在訂單的情境裡。
		expect(Object.keys(view.scenarios)).not.toContain(ids.limited)
	})

	it('relates a scenario to the Rules it demonstrates (strong) and the Rules anchored on its path (weak), its step and column nouns and its Lifecycle path', async () => {
		const { engine, ids } = await spec()
		const view = await page(engine, ids.order!)
		const card = view.scenarios[ids.card!]!
		expect(card.strong).toEqual([ids.decision])
		// 錨在走過的狀態（等待付款）上的是弱關聯；錨在付款被拒（沒走到）的不是；決策表那條同時是強關聯，只算強。
		expect(card.weak).toEqual([ids.wait])
		expect([...card.nouns].sort()).toEqual([ids.paymentAmount, ids.paymentMethod].sort())
		expect(card.lifecycles).toEqual([ids.payment])
		expect(card.eventPath).toBe(true)
		expect(card.path).toMatchObject({ lifecycleId: ids.payment, status: 'walked' })
		expect(card.path!.steps!.map(step => step.states.map(state => state.key))).toEqual([['draft'], ['awaitingPayment'], ['paid']])
		expect(Object.keys(view.diagrams)).toEqual([ids.payment])
		// 示範 Feature 本身、沒有 eventPath：沒有強弱關聯的 Rule，作者模式提示狀態路徑沒有驗證。
		const plain = view.scenarios[ids.plain!]!
		expect(plain).toMatchObject({ eventPath: false, strong: [], weak: [], nouns: [], lifecycles: [] })
		expect(plain.path).toBeUndefined()
	})

	it('marks every Rule from the whole report, gives each scenario its own results, and sums the own Rules into the four classes before coverage', async () => {
		const { engine, ids } = await spec()
		const view = await page(engine, ids.order!)
		const marks = Object.fromEntries(view.rules.map(rule => [rule.id, rule.mark]))
		// 決策表：一個分支通過、一個缺預期值、一個沒命中，是「部分驗證」；只有文字的是「只有文字」。
		expect(marks[ids.decision!]).toBe('partial')
		expect(marks[ids.text!]).toBe('text_only')
		expect(view.rules.find(rule => rule.id === ids.decision)!.covered).toBe(true)
		// 信用卡付款的列對決策表：一個分支通過、一個缺預期值、一個沒命中；只有文字的 Rule 標 textOnly。
		// 以列為單位（D457 的例子「這個情境的兩列結果：一列通過、一列缺預期值」）：信用卡那列通過，貨到付款那列沒寫預期值。
		expect(view.scenarios[ids.card!]!.results[ids.decision!]).toEqual({ counts: { passed: 1, no_expected: 1 } })
		expect(view.scenarios[ids.card!]!.results[ids.text!]).toEqual({ counts: {}, textOnly: true })
		// 沒有例子表的情境：沒有列碰到決策表。
		expect(view.scenarios[ids.plain!]!.results[ids.decision!]).toEqual({ counts: {} })
		const counted = view.rules.filter(rule => rule.mark !== undefined)
		expect(view.summary).toMatchObject({ counted: counted.length, covered: view.rules.filter(rule => rule.covered).length })
		expect(view.summary.verified + view.summary.mismatch + view.summary.partial + view.summary.text_only).toBe(counted.length)
		expect(view.summary.partial).toBeGreaterThanOrEqual(1)
		expect(view.summary.text_only).toBeGreaterThanOrEqual(1)

		// 加一列寫錯的預期值：整條 Rule 變成「有不符」，不隨情境改變。
		const wrong = (await write(engine, [scenario('tmp:wrong', [ids.decision!], { examples: { inputs: ['paymentMethod', 'paymentAmount'], expects: ['paymentDecision.allowed'], rows: [row({ paymentMethod: 'cashOnDelivery', paymentAmount: '30000' }, { 'paymentDecision.allowed': true })] } })])).aliases['tmp:wrong']!
		clearCoverageCaches()
		const after = await page(engine, ids.order!)
		expect(after.rules.find(rule => rule.id === ids.decision)!.mark).toBe('mismatch')
		expect(after.scenarios[ids.card!]!.results[ids.decision!]).toEqual({ counts: { passed: 1, no_expected: 1 } })
		expect(after.scenarios[wrong]!.results[ids.decision!]).toEqual({ counts: { mismatch: 1 } })
	})

	it('lists the operations the own Rules speak about or the scenarios call as their own group, and lights up the one a scenario tests (D550 (3))', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const operation = (alias: string, title: string): SemanticOperation => ({ op: 'create', kind: 'operation', alias, data: { key: alias.slice(4), title, outcomes: [{ key: 'done', code: 'DONE', title: '完成', kind: 'success' }, { key: 'refused', code: 'REFUSED', title: '拒絕', kind: 'failure' }] } })
		const anchored = (alias: string, parent: string, operations: readonly string[], extra: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent, statement: alias.slice(4), anchors: operations.map(operationId => ({ operationId, kind: 'condition', outcome: 'refused' })), ...extra } })
		const { aliases } = await write(engine, [
			operation('tmp:submit', '送出訂單'), operation('tmp:cancel', '取消訂單'), operation('tmp:ship', '出貨'), operation('tmp:old', '舊的操作'), operation('tmp:untold', '沒有規則說到'), operation('tmp:unused', '沒有人用到'),
			{ op: 'create', kind: 'feature', alias: 'tmp:order', data: { title: '訂單', summary: '下單。' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:other', data: { title: '出貨', summary: '別的功能。' } },
			anchored('tmp:stock', 'tmp:order', ['tmp:submit', 'tmp:old']),
			anchored('tmp:hours', 'tmp:order', ['tmp:cancel', 'tmp:submit']),
			anchored('tmp:address', 'tmp:other', ['tmp:ship'], { constrains: ['tmp:stock'] }),
			scenario('tmp:submits', ['tmp:stock'], { when: ['呼叫 {{ref:submit}}'] }),
			scenario('tmp:plain', ['tmp:order']),
			scenario('tmp:calls', ['tmp:order'], { when: ['呼叫 {{ref:untold}}', '呼叫 {{ref:old}}'] }),
			// 不是這個 Feature 的情境：它呼叫的不算。
			scenario('tmp:elsewhere', ['tmp:other'], { when: ['呼叫 {{ref:unused}}'] }),
		])
		const id = (name: string) => aliases[`tmp:${name}`]!
		await write(engine, [{ op: 'delete', id: id('old') }], { [id('old')]: await revisionOf(engine, 'operation', id('old')) })
		const view = await page(engine, id('order'))
		const titles = view.operations.map(item => item.title)
		expect(titles).toEqual(['取消訂單', '送出訂單', '沒有規則說到'].sort(new Intl.Collator('zh-TW').compare))
		expect(view.operations).toContainEqual({ id: id('submit'), title: '送出訂單', key: 'submit' })
		expect(view.scenarios[id('submits')]!.operations).toEqual([id('submit')])
		expect(view.scenarios[id('plain')]!.operations).toEqual([])
		expect(view.scenarios[id('calls')]!.operations).toEqual([id('untold')])
		// 別的 Feature 的約束仍然在 Rule 那一組，它的操作列在它自己的 Feature。
		expect(view.constraints.map(rule => rule.id)).toEqual([id('address')])
		expect((await page(engine, id('other'))).operations.map(item => item.id).sort()).toEqual([id('ship'), id('unused')].sort())
	})

	// review 的 probe2：兩列命中同一個分支，一列通過、一列沒寫預期值，要是「通過 1 列、缺預期值 1 列」，不是各目標的結果。
	it('counts the rows of a scenario on a Rule, each row once with the strongest result of the targets it reaches', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const made = await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:m', data: { key: 'paymentMethod', title: '付款方式', definition: 'x', type: { type: 'enum', values: [{ value: 'card' }, { value: 'cod' }] } } },
			{ op: 'create', kind: 'noun', alias: 'tmp:a', data: { key: 'paymentAmount', title: '金額', definition: 'x', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'f' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:d', data: { parent: 'tmp:f', statement: 'approve', decisionTable: { key: 'approve', inputs: ['paymentMethod', 'paymentAmount'], outputs: [{ key: 'allowed', type: { type: 'boolean' } }], hitPolicy: 'first',
				rules: [{ key: 'card', when: { paymentMethod: 'card' }, then: { allowed: true } }, { key: 'cod', when: { paymentMethod: 'cod' }, then: { allowed: false } }] } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 's', when: ['pay'], then: ['ok'], demonstrates: ['tmp:d'],
				examples: { inputs: ['paymentMethod', 'paymentAmount'], expects: ['approve.allowed'], rows: [row({ paymentMethod: 'card', paymentAmount: '100' }, { 'approve.allowed': true }), row({ paymentMethod: 'card', paymentAmount: '200' })] } } },
		])
		const view = await page(engine, made.aliases['tmp:f']!)
		expect(view.scenarios[made.aliases['tmp:s']!]!.results[made.aliases['tmp:d']!]).toEqual({ counts: { passed: 1, no_expected: 1 } })
	})
})

describe('reading-mode marks (D460 (10))', () => {
	const target = (result: ExampleTargetResult, scenarios: ExampleTarget['scenarios'] = []): ExampleTarget => ({ kind: 'decision_branch', path: '/x', result, scenarios })
	const of = (...results: ExampleTargetResult[]): RuleExampleTargets => ({ targets: results.map(result => target(result)), counts: {} as RuleExampleTargets['counts'] })
	it('classifies a Rule by all its targets', () => {
		expect(ruleMark({ targets: [], counts: {} as RuleExampleTargets['counts'], textOnly: true })).toBe('text_only')
		expect(ruleMark(of('passed', 'passed'))).toBe('verified')
		// 經證實走不到的目標不算缺口。
		expect(ruleMark(of('passed', 'unreachable'))).toBe('verified')
		expect(ruleMark(of('passed', 'mismatch', 'not_hit'))).toBe('mismatch')
		for (const open of ['not_hit', 'no_expected', 'not_evaluable', 'unchecked', 'inconclusive'] as const) expect(ruleMark(of('passed', open))).toBe('partial')
		expect(ruleMark(of('unreachable'))).toBe('partial')
	})

})

describe('Feature page screen helpers (D457 (3), D460 (8))', () => {
	const scenarioView = { id: 's', title: 's', eventPath: true, strong: ['r1'], weak: ['r2'], nouns: ['n1'], lifecycles: ['l1'], operations: ['o1'], results: {} }
	it('tabs the key scenarios in order and puts the others in the menu', () => {
		expect(scenarioChoices({ keyScenarios: ['b', 'a'], otherScenarios: ['c'] })).toEqual({ tabs: ['b', 'a'], menu: ['c'] })
		expect(scenarioChoices({ keyScenarios: [], otherScenarios: [] })).toEqual({ tabs: [], menu: [] })
	})

	it('lights up a Rule as strong or weak, a noun, Lifecycle or operation as used, and nothing on "All"', () => {
		expect(['r1', 'r2', 'r3'].map(id => featureRelation(scenarioView, 'rule', id))).toEqual(['strong', 'weak', 'none'])
		expect(featureRelation(scenarioView, 'noun', 'n1')).toBe('used')
		expect(featureRelation(scenarioView, 'noun', 'r1')).toBe('none')
		expect(featureRelation(scenarioView, 'lifecycle', 'l1')).toBe('used')
		expect(['o1', 'l1'].map(id => featureRelation(scenarioView, 'operation', id))).toEqual(['used', 'none'])
		expect(featureRelation(undefined, 'rule', 'r1')).toBe('off')
	})
})
