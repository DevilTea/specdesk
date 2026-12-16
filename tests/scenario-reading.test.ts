import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type DerivedIndex } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearEventPathReplayCache } from '../src/platform/semantic/event-path'
import { indexSemanticSource } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { lifecycleScenarios, scenarioReading } from '../src/platform/semantic/scenario-reading'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據：RFC 11 §6「節點檢視的分層和兩種模式」〔共識：D435 (5)〕〔推得：D439 (7)〕。Scenario 在閱讀模式的第 2 層：
// (1) 步驟裡的 `{{value:<欄>}}` 填第一列例子的值（寫法和 Gherkin 匯出那一列相同）；沒有例子表時沒有。
// (2) `eventPath` 在狀態圖上的路徑，和那份 Lifecycle 每個 member 的狀態圖。
// (3) Lifecycle 頁列出 `eventPath` 經過它的 Scenario，各帶路徑。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearEventPathReplayCache()
})

const row = (title: string, values: JsonObject, expect: JsonObject = {}): JsonObject => ({ title, source: 'requirement', values, expect })
const DOOR = { subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } }

const OPERATIONS: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(DOOR as never) },
	{ op: 'create', kind: 'scenario', alias: 'tmp:fees', data: { title: '運費的例子', given: ['折價券 {{value:coupon}} 元'], when: ['顧客結帳'], then: ['運費是 {{value:shipping}} 元'], demonstrates: ['tmp:shipping'], examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [
		row('剛好免運', { items: [{ unitPrice: '500', quantity: '2' }], coupon: '0' }, { shipping: '0' }),
		row('要運費', { items: [{ unitPrice: '500', quantity: '1' }], coupon: '100' }, { shipping: '80' }),
	] } } },
	{ op: 'create', kind: 'scenario', alias: 'tmp:walks', data: { title: '開門再關上', when: ['開門', '關門'], then: ['門關著'], demonstrates: ['tmp:shipping'], eventPath: { lifecycleId: 'tmp:door', events: ['open', 'close'] } } },
]

async function workspace(): Promise<Readonly<{ index: DerivedIndex; ids: Readonly<Record<string, string>> }>> {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES, ...OPERATIONS])
	return { index: await indexOf(engine), ids: Object.fromEntries(Object.entries(aliases).map(([alias, id]) => [alias.slice(4), id])) }
}

const stored = (index: DerivedIndex, id: string) => index.resources.find(resource => resource.kind === 'scenario' && resource.id === id)!.data

describe('a Scenario in reading mode (D435 (5))', () => {
	it('fills the value placeholders of the steps with the first example row', async () => {
		const { index, ids } = await workspace()
		const found = await scenarioReading(indexSemanticSource(index), ids.fees!, stored(index, ids.fees!))
		expect(found.firstRow?.row.title).toBe('剛好免運')
		expect(found.firstRow?.steps).toEqual({ given: ['折價券 0 元'], when: ['顧客結帳'], then: ['運費是 0 元'] })
		expect(found).not.toHaveProperty('path')
	})

	it('walks the event path on the state diagram and gives the diagram of each member', async () => {
		const { index, ids } = await workspace()
		const found = await scenarioReading(indexSemanticSource(index), ids.walks!, stored(index, ids.walks!))
		expect(found).not.toHaveProperty('firstRow')
		expect(found.path).toMatchObject({ lifecycleId: ids.door, lifecycleTitle: '門', status: 'walked' })
		expect(found.path?.steps?.map(step => [step.event?.key, step.states.map(state => state.key)])).toEqual([[undefined, ['closed']], ['open', ['opened']], ['close', ['closed']]])
		expect(found.diagrams?.map(diagram => diagram.states.map(state => state.key))).toEqual([['closed', 'opened']])
	})

	it('lists on a Lifecycle the Scenarios whose event path goes through it', async () => {
		const { index, ids } = await workspace()
		const found = await lifecycleScenarios(indexSemanticSource(index), ids.door!)
		expect(found.map(item => [item.id, item.title, item.path?.status])).toEqual([[ids.walks, '開門再關上', 'walked']])
	})
})
