import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { computeImpact } from '../src/platform/impact/impact'
import { semanticDiff } from '../src/platform/impact/semantic-diff'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { indexSemanticSource, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { ruleReadingExample } from '../src/platform/semantic/rule-reading'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { changedByChangeSet } from '../src/server/projects/impact'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, refusalOf, revisionOf, stored, write } from './support/expressions'

// 驗收依據：RFC 11 §8「決策表的例子」〔共識：D440〕。
// - Rule 的 `decisionTableExample` 選填，MCP 寫決策表裡一條規則的 `key`（或 ID），存那條規則的 ID，讀出寫 `key`；原樣寫回存檔不變。
// - 閱讀模式第 2 層的例子用它指的規則，沒有寫時用第一條（D439 (7)）。
// - 寫入時拒絕：Rule 沒有決策表；寫的不是這張表的規則（包括改寫表時拿掉了那條規則）；存檔的值不是這張表的規則 ID。
// - 不進 digest、不讓引用方受影響（像 notes 和 mainScenario）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const TABLE = { key: 'paymentDecision', inputs: ['paymentMethod'], outputs: [{ key: 'allowed', title: '接受', type: { type: 'boolean' } }], hitPolicy: 'first',
	rules: [
		{ key: 'card', when: { paymentMethod: 'card' }, then: { allowed: true }, why: '刷卡一律接受。' },
		{ key: 'cod', when: { paymentMethod: 'cashOnDelivery' }, then: { allowed: false }, why: '貨到付款要另外看金額。' },
	] }

const payment = (extra: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'rule', alias: 'tmp:payment', data: { parent: 'tmp:order', statement: '貨到付款 20000 元以下接受。', decisionTable: TABLE, ...extra } })

async function workspace(extra: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES, ...extra])
	return { engine, ids: Object.fromEntries(Object.entries(aliases).map(([alias, id]) => [alias.slice(4), id])) as Readonly<Record<string, string>> }
}

type Engine = Awaited<ReturnType<typeof workspace>>['engine']

const keyView = async (engine: Engine, id: string) => (await readSemanticNodeById(engine, id)).view!.node.data as JsonObject

async function example(engine: Engine, id: string) {
	const index = await indexOf(engine)
	const data = index.resources.find(resource => resource.kind === 'rule' && resource.id === id)!.data
	const source = indexSemanticSource(index)
	return ruleReadingExample(index, indexWorld(index), source, id, data, (await readSemanticNodeById(source, id)).view!.node.data)
}

async function update(engine: Engine, id: string, data: JsonObject) {
	return write(engine, [{ op: 'update', id, data }], { [id]: await revisionOf(engine, 'rule', id) })
}

describe('decision table example chosen by the author (11 §8, D440)', () => {
	it('stores the named rule\'s ID, reads back its key, and the reading view shows that rule instead of the first', async () => {
		const { engine, ids } = await workspace([payment({ decisionTableExample: 'cod' })])
		const rule = await stored(engine, 'rule', ids.payment!)
		const cod = ((rule.decisionTable as JsonObject).rules as JsonObject[]).find(entry => entry.key === 'cod')!
		expect(rule.decisionTableExample).toBe(cod.id)
		const view = await keyView(engine, ids.payment!)
		expect(view.decisionTableExample).toBe('cod')
		expect(await example(engine, ids.payment!)).toEqual({ kind: 'table', when: [{ label: '付款方式', value: '貨到付款' }], then: [{ label: '接受', value: false }], why: '貨到付款要另外看金額。' })

		// 讀出原樣寫回：存檔不變。寫 ID 也行，存的一樣。
		const before = JSON.stringify(await stored(engine, 'rule', ids.payment!))
		await update(engine, ids.payment!, view)
		expect(JSON.stringify(await stored(engine, 'rule', ids.payment!))).toBe(before)
		await update(engine, ids.payment!, { ...view, decisionTableExample: cod.id as string })
		expect(JSON.stringify(await stored(engine, 'rule', ids.payment!))).toBe(before)
	})

	it('uses the first rule when the field is left out, and matches the key ignoring ASCII case', async () => {
		const { engine, ids } = await workspace([payment()])
		expect(await example(engine, ids.payment!)).toMatchObject({ kind: 'table', when: [{ label: '付款方式', value: '信用卡' }] })
		await update(engine, ids.payment!, { ...await keyView(engine, ids.payment!), decisionTableExample: 'COD' })
		expect((await keyView(engine, ids.payment!)).decisionTableExample).toBe('cod')
	})

	it('keeps pointing at the same rule when the table is rewritten and the rule renamed by id', async () => {
		const { engine, ids } = await workspace([payment({ decisionTableExample: 'cod' })])
		const view = await keyView(engine, ids.payment!)
		const table = view.decisionTable as JsonObject
		const rules = (table.rules as JsonObject[]).map(entry => entry.key === 'cod' ? { ...entry, key: 'cashOnDelivery' } : entry)
		await update(engine, ids.payment!, { ...view, decisionTable: { ...table, rules }, decisionTableExample: (rules[1]!.id as string) })
		expect((await keyView(engine, ids.payment!)).decisionTableExample).toBe('cashOnDelivery')
	})

	it('refuses a key that is not a rule of the table, a Rule without a decision table, and a rewrite that drops the named rule', async () => {
		const { engine, ids } = await workspace([payment()])
		const view = await keyView(engine, ids.payment!)
		expect(await refusalOf(update(engine, ids.payment!, { ...view, decisionTableExample: 'wire' }))).toEqual([expect.objectContaining({ code: 'semantic.invalid_value', path: '/operations/0/data/decisionTableExample' })])
		const plain = Object.fromEntries(Object.entries(view).filter(([field]) => field !== 'decisionTable'))
		expect(await refusalOf(update(engine, ids.payment!, { ...plain, decisionTableExample: 'cod' }))).toEqual([expect.objectContaining({ code: 'semantic.invalid_value', path: '/operations/0/data/decisionTableExample' })])

		await update(engine, ids.payment!, { ...view, decisionTableExample: 'cod' })
		const named = await keyView(engine, ids.payment!)
		const table = named.decisionTable as JsonObject
		const dropped = { ...named, decisionTable: { ...table, rules: (table.rules as JsonObject[]).filter(entry => entry.key !== 'cod') } }
		expect(await refusalOf(update(engine, ids.payment!, dropped))).toEqual([expect.objectContaining({ code: 'semantic.invalid_value', path: '/operations/0/data/decisionTableExample' })])
	})

	it('is not part of the digest, makes no referrer affected, and is listed as a hint, not as notes (D440, D534)', async () => {
		const { engine, ids } = await workspace([payment()])
		const base = await indexOf(engine)
		await update(engine, ids.payment!, { ...await keyView(engine, ids.payment!), decisionTableExample: 'cod' })
		const head = await indexOf(engine)
		const diff = semanticDiff(base, head, PRODUCT_IMPACT_POLICY)
		expect(diff.nodes.map(node => [node.id, node.status, node.affectsReferrers, node.notesChanged, node.hintsChanged])).toEqual([[ids.payment!, 'unchanged', false, false, ['decisionTableExample']]])
		// D149 的「這個變更集也改到它」照舊算改到。
		expect([...changedByChangeSet(diff.nodes)]).toEqual([ids.payment])
		expect(computeImpact(head, [], PRODUCT_IMPACT_POLICY, new Set(diff.nodes.map(node => node.id)), base)).toEqual([])
	})
})
