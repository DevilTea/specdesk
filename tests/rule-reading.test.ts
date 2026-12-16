import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type DerivedIndex } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { clearEventPathReplayCache } from '../src/platform/semantic/event-path'
import { indexSemanticSource, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { ruleReadingExample } from '../src/platform/semantic/rule-reading'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據：RFC 11 §6「節點檢視的分層和兩種模式」〔共識：D435 (4)〕〔推得：D439 (7)〕。Rule 在閱讀模式第 2 層的一個例子，依內容的種類：
// (1) 決策表：第一條規則的條件和結果，欄寫成名稱。
// (2) 公式或 Predicate：示範這條 Rule、有例子表的 Scenario 的第一列，給的名詞和算出的值。
// (3) 只有錨點：事件錨點是這個事件的轉換，狀態錨點是這個狀態和進出它的事件。
// (4) 都沒有：`none`。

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

const row = (title: string, values: JsonObject, expect: JsonObject = {}): JsonObject => ({ title, source: 'requirement', values, expect })
const DOOR = { subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } }

const PAYMENT: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:payment', data: { parent: 'tmp:order', statement: '貨到付款 20000 元以下接受。',
	decisionTable: { key: 'paymentDecision', inputs: ['paymentMethod'], outputs: [{ key: 'allowed', title: '接受', type: { type: 'boolean' } }], hitPolicy: 'first',
		rules: [
			{ key: 'card', when: { paymentMethod: 'card' }, then: { allowed: true }, why: '刷卡一律接受。' },
			{ key: 'cod', when: { paymentMethod: 'cashOnDelivery' }, then: { allowed: false } },
		] } } }

const FEES: SemanticOperation = { op: 'create', kind: 'scenario', alias: 'tmp:fees', data: { title: '運費的例子', when: ['顧客結帳'], then: ['看到運費'], demonstrates: ['tmp:shipping'], examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [
	row('剛好免運', { items: [{ unitPrice: '500', quantity: '2' }], coupon: '0' }, { shipping: '0' }),
	row('要運費', { items: [{ unitPrice: '500', quantity: '1' }], coupon: '100' }, { shipping: '80' }),
] } } }

const ANCHORED: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(DOOR as never) },
	{ op: 'create', kind: 'rule', alias: 'tmp:onlyResidents', data: { parent: 'tmp:order', statement: '只有住戶能開門。', anchors: [{ lifecycleId: 'tmp:door', event: 'open', kind: 'permission' }] } },
	{ op: 'create', kind: 'rule', alias: 'tmp:openReports', data: { parent: 'tmp:order', statement: '門開著時才回報可通過。', anchors: [{ lifecycleId: 'tmp:door', state: 'opened', kind: 'invariant' }] } },
	{ op: 'create', kind: 'rule', alias: 'tmp:plain', data: { parent: 'tmp:order', statement: '進出要留下紀錄。' } },
]

// 訂單的 Lifecycle 是合成：member `shipping` 的機器只有內部事件，公開事件 `ship` 帶 title、`deliver` 沒有。舊格式寫不出 member 和狀態的 title，
// 換成 key 檢視之後再加上（D437）。
const ORDER_LIFECYCLE = { subject: { title: '訂單', summary: '出貨' }, model: { kind: 'composition', id: 'order',
	defs: { parcel: { kind: 'fsm', id: 'parcel', initial: 'packing', states: { packing: { on: { send: 'shipped' } }, shipped: { on: { arrive: 'delivered' } }, delivered: { type: 'final' } } } },
	members: { shipping: 'parcel' }, events: { ship: [{ member: 'shipping', event: 'send' }], deliver: [{ member: 'shipping', event: 'arrive' }] } },
events: { ship: { title: '出貨' } } }

/** member `shipping` 和狀態 `shipped` 加上 title（key 檢視以 key 為 map 的 key）。 */
function orderKeyView(): JsonObject {
	const view = keyViewOf(ORDER_LIFECYCLE as never) as { machines: Record<string, { members?: Record<string, Record<string, unknown>>; states?: Record<string, Record<string, unknown>> }> }
	view.machines.order!.members!.shipping!.title = '物流狀態'
	view.machines.parcel!.states!.shipped!.title = '已出貨'
	return view as unknown as JsonObject
}
const ORDER_KEY_VIEW = orderKeyView()

const SHIPMENT: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:orderLife', data: ORDER_KEY_VIEW },
	{ op: 'create', kind: 'rule', alias: 'tmp:shipped', data: { parent: 'tmp:order', statement: '出貨後不能取消。', decisionTable: { key: 'cancel', inputs: [{ lifecycleId: 'tmp:orderLife', member: ['shipping'] }], outputs: [{ key: 'allowed', title: '可以取消', type: { type: 'boolean' } }], hitPolicy: 'first',
		rules: [{ key: 'sent', when: { shipping: ['shipped', 'delivered'] }, then: { allowed: false } }] } } },
	{ op: 'create', kind: 'rule', alias: 'tmp:inTransit', data: { parent: 'tmp:order', statement: '運送中要能查到位置。', anchors: [{ lifecycleId: 'tmp:orderLife', member: ['shipping'], state: 'shipped', kind: 'invariant' }] } },
]

type Ids = Readonly<Record<string, string>>

async function workspace(extra: readonly SemanticOperation[]): Promise<Readonly<{ index: DerivedIndex; ids: Ids }>> {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES, ...extra])
	return { index: await indexOf(engine), ids: Object.fromEntries(Object.entries(aliases).map(([alias, id]) => [alias.slice(4), id])) }
}

async function example(index: DerivedIndex, id: string) {
	const stored = index.resources.find(resource => resource.kind === 'rule' && resource.id === id)!
	const source = indexSemanticSource(index)
	const keyView = (await readSemanticNodeById(source, id)).view!.node.data
	return ruleReadingExample(index, indexWorld(index), source, id, stored.data, keyView)
}

describe('one example for a Rule in reading mode (D435 (4), D439 (7))', () => {
	it('takes the first rule of a decision table, its columns and enum values by the titles people read, and its reason', async () => {
		const { index, ids } = await workspace([PAYMENT])
		expect(await example(index, ids.payment!)).toEqual({ kind: 'table', when: [{ label: '付款方式', value: '信用卡' }], then: [{ label: '接受', value: true }], why: '刷卡一律接受。' })
	})

	it('names a formula or Predicate column by its title', async () => {
		const free: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:freeTable', data: { parent: 'tmp:order', statement: '免運時不收運費。',
			decisionTable: { key: 'freeTable', inputs: ['freeShipping'], outputs: [{ key: 'charge', title: '收運費', type: { type: 'boolean' } }], hitPolicy: 'first',
				rules: [{ key: 'free', when: { freeShipping: true }, then: { charge: false } }, { key: 'paid', then: { charge: true } }] } } }
		const { index, ids } = await workspace([free])
		expect(await example(index, ids.freeTable!)).toEqual({ kind: 'table', when: [{ label: '免運', value: true }], then: [{ label: '收運費', value: false }] })
	})

	it('names a Lifecycle column by its member and its values by the state titles, and member events by the public event they come from', async () => {
		const { index, ids } = await workspace(SHIPMENT)
		expect(await example(index, ids.shipped!)).toEqual({ kind: 'table', when: [{ label: '物流狀態', value: ['已出貨', 'delivered'] }], then: [{ label: '可以取消', value: false }] })
		const state = await example(index, ids.inTransit!)
		if (state.kind !== 'anchor') throw new Error('expected an anchor example')
		const [at] = state.fragments
		if (at?.at !== 'state') throw new Error('expected a state anchor')
		expect(at.incoming.map(item => item.title ?? item.key)).toEqual(['出貨'])
		expect(at.outgoing.map(item => item.title ?? item.key)).toEqual(['deliver'])
	})

	it('computes the formulas and Predicates on the first row of a Scenario that demonstrates the Rule', async () => {
		const { index, ids } = await workspace([FEES])
		const found = await example(index, ids.shipping!)
		expect(found.kind).toBe('values')
		if (found.kind !== 'values') return
		expect(found.scenario).toEqual({ id: ids.fees, title: '運費的例子' })
		expect(found.row.title).toBe('剛好免運')
		expect(found.inputs.map(input => input.label).sort()).toEqual(['折價券金額', '訂單明細'])
		expect(found.results.map(result => [result.label, 'value' in result ? result.value : result.failed])).toEqual([['運費', '0'], ['免運', true]])
	})

	it('shows where an anchor sits on the state diagram when the Rule has only anchors', async () => {
		const { index, ids } = await workspace(ANCHORED)
		const event = await example(index, ids.onlyResidents!)
		expect(event.kind).toBe('anchor')
		if (event.kind !== 'anchor') return
		expect(event.fragments).toHaveLength(1)
		const [fragment] = event.fragments
		expect(fragment).toMatchObject({ lifecycleId: ids.door, lifecycleTitle: '門', anchorKind: 'permission', at: 'event', event: { key: 'open' } })
		if (fragment?.at !== 'event') return
		expect(fragment.transitions.map(item => [item.from.key, item.to.key])).toEqual([['closed', 'opened']])

		const state = await example(index, ids.openReports!)
		if (state.kind !== 'anchor') throw new Error('expected an anchor example')
		const [at] = state.fragments
		expect(at).toMatchObject({ at: 'state', state: { key: 'opened' } })
		if (at?.at !== 'state') return
		expect(at.incoming.map(item => item.key)).toEqual(['open'])
		expect(at.outgoing.map(item => item.key)).toEqual(['close'])
	})

	it('has no example for a Rule with only text', async () => {
		const { index, ids } = await workspace(ANCHORED)
		expect(await example(index, ids.plain!)).toEqual({ kind: 'none' })
	})
})
