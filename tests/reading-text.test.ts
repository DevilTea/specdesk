import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { firstExampleRowSteps } from '../src/platform/semantic/gherkin'
import { indexSemanticSource } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { nounHints, readingSegments, segmentNouns, stepSegments } from '../src/platform/semantic/reading-text'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, write } from './support/expressions'

// 驗收依據：RFC 11 §6「節點檢視的分層和兩種模式」〔共識：D435 (6)〕。statement、定義和步驟裡名詞的引用滑過或點一下顯示定義和型別：
// (1) 文字分段，名詞的引用標出名詞的 ID，其他引用、數值和純文字只是文字，相鄰的文字併成一段。
// (2) 步驟裡值的佔位帶欄的名稱；有第一列例子的值時填進去。
// (3) 名詞的提示是 title、key、定義的顯示字串和型別。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

const OPERATIONS: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'scenario', alias: 'tmp:fees', data: { title: '運費的例子', given: ['{{ref:coupon}}是 {{value:coupon}} 元'], when: ['顧客結帳'], then: ['運費是 {{value:shipping}} 元'], demonstrates: ['tmp:shipping'], examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [
		{ title: '剛好免運', source: 'requirement', values: { items: [{ unitPrice: '500', quantity: '2' }], coupon: '0' }, expect: { shipping: '0' } },
	] } } },
]

describe('reading text with noun references (D435 (6))', () => {
	it('splits text into segments and marks only live noun references', () => {
		expect(readingSegments([{ text: '有 ' }, { number: '3' }, { plain: ' 件，' }, { ref: 'n1', kind: 'noun', display: '折價券' }, { text: '和' }, { ref: 'r1', kind: 'rule', display: '另一條' }, { ref: 'n2', kind: 'noun', display: '舊的', status: 'deleted' }])).toEqual([
			{ text: '有 3 件，' }, { text: '折價券', noun: 'n1' }, { text: '和另一條舊的' },
		])
		expect(readingSegments('不是陣列')).toEqual([])
		expect(segmentNouns([[{ text: 'a', noun: 'n1' }], [{ text: 'b', noun: 'n1' }, { text: 'c', noun: 'n2' }]])).toEqual(['n1', 'n2'])
	})

	it('marks a filled boolean value so the screen writes yes or no', () => {
		const fragments = [{ text: '核准規則滿足是 ' }, { value: 'c1' }]
		expect(readingSegments(fragments, () => 'false', () => 'satisfied', () => false)).toEqual([{ text: '核准規則滿足是 ' }, { text: 'false', value: 'satisfied', flag: false }])
		// 沒填值時不帶 flag。
		expect(readingSegments(fragments, () => undefined, () => 'satisfied', () => false)).toEqual([{ text: '核准規則滿足是 ' }, { text: '', value: 'satisfied' }])
		expect(stepSegments(fragments, '核准規則滿足是 {{value:satisfied}}', { c1: 'true' }, { c1: true })).toEqual([{ text: '核准規則滿足是 ' }, { text: 'true', value: 'satisfied', flag: true }])
	})

	it('names the value placeholders of a step and fills them with the first example row', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases } = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES, ...OPERATIONS])
		const index = await indexOf(engine)
		const source = indexSemanticSource(index)
		const view = (await readSemanticNodeById(source, aliases['tmp:fees']!)).view!
		const given = (view.node.data.given as unknown as readonly Readonly<{ text: unknown }>[])[0]!.text
		const coupon = aliases['coupon'] ?? segmentNouns([readingSegments(given)])[0]!
		expect(stepSegments(given, view.node.stepsText!.given[0]!)).toEqual([{ text: expect.any(String), noun: coupon }, { text: '是 ' }, { text: '', value: 'coupon' }, { text: ' 元' }])
		const stored = index.resources.find(resource => resource.kind === 'scenario' && resource.id === aliases['tmp:fees'])!.data
		const filled = await firstExampleRowSteps(source, { id: aliases['tmp:fees']!, data: stored })
		expect(stepSegments(given, view.node.stepsText!.given[0]!, filled!.values)).toEqual([{ text: expect.any(String), noun: coupon }, { text: '是 ' }, { text: '0', value: 'coupon' }, { text: ' 元' }])
		const then = (view.node.data.then as unknown as readonly Readonly<{ text: unknown }>[])[0]!.text
		expect(stepSegments(then, view.node.stepsText!.then[0]!, filled!.values)).toEqual([{ text: '運費是 ' }, { text: '0', value: 'shipping' }, { text: ' 元' }])
		// 這一列沒有 boolean 的值。
		expect(filled!.flags).toEqual({})
		// 名詞的提示：title、key、定義和型別。
		const hints = await nounHints(source, [coupon, aliases['tmp:fees']!])
		expect(Object.keys(hints)).toEqual([coupon])
		expect(hints[coupon]).toMatchObject({ key: 'coupon', title: expect.any(String), definition: expect.any(String), type: expect.objectContaining({ type: expect.any(String) }) })
	})
})
