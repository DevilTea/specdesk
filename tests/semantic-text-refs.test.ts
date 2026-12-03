import { describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import { validateSemanticData } from '../src/platform/semantic/schema'
import { replaceTextRefAliases, textRefIds, textRefIssues, textRefMarkers } from '../src/platform/semantic/text-refs'

// 驗收依據（P1-05，docs/plan/phase-1.md）：statement 裡的 `{{ref:<內部 ID>}}` 解析成結構性引用（21 §2〔共識：D243、D250〕）。
// 寫法：`{{ref:` 一律是標記的開頭，到第一個 `}}` 為止，中間是內部 ID（UUIDv7，D57）；寫錯是資源本身看得出來的錯誤，寫入時拒絕
// （11 §2〔推得：D57、D243、D250〕）。只有 Rule、Clause 的 statement 解析（21 §2 的表格）。

const newId = createUuidV7Generator()

describe('{{ref:<ID>}} in statements (21 §2, D243, D250)', () => {
	it('finds each reference once, in order of first appearance, and ignores text that is not a marker', () => {
		const [a, b] = [newId(), newId()]
		const text = `見 {{ref:${b}}} 和 {{ref:${a}}}，再看一次 {{ref:${b}}}；{ref:${a}} 和 {{ ref:${a} }} 不是標記`
		expect(textRefIds(text)).toEqual([b, a])
		expect(textRefIssues(text, '/rules/0/statement')).toEqual([])
		expect(textRefIds('沒有引用')).toEqual([])
		expect(textRefMarkers(`{{ref:${a}}}`)).toEqual([{ start: 0, end: 44, content: a }])
	})

	it('reports every marker that does not name an internal ID or is not closed, at the statement', () => {
		const id = newId()
		const cases = [`{{ref:${id.toUpperCase()}}}`, '{{ref:}}', '{{ref:tmp:r1}}', `{{ref:${id}`, `{{ref:${id} }}`, `{{ref:{{ref:${id}}}`, '{{ref:018f0000-0000-4000-8000-000000000000}}']
		for (const text of cases) {
			const issues = textRefIssues(`前文 ${text}`, '/clauses/2/statement')
			expect(issues, text).toEqual([expect.objectContaining({ code: 'semantic.invalid_text_ref', path: '/clauses/2/statement', message: expect.stringContaining('at character 3') })])
			expect(textRefIds(text), text).toEqual([])
		}
		// 一段文字裡有好幾個寫錯的，每個一筆；合法的照樣取出。
		expect(textRefIssues(`{{ref:x}} {{ref:${id}}} {{ref:y}}`, '/s')).toHaveLength(2)
		expect(textRefIds(`{{ref:x}} {{ref:${id}}} {{ref:y}}`)).toEqual([id])
		// 很長的錯誤標記在訊息裡截斷。
		expect(textRefIssues(`{{ref:${'z'.repeat(500)}`, '/s')[0]!.message.length).toBeLessThan(400)
	})

	it('replaces only the tmp: aliases it can resolve and leaves everything else as written', () => {
		const id = newId()
		const known = new Map([['tmp:r1', id]])
		const resolve = (alias: string) => known.get(alias)
		expect(replaceTextRefAliases('見 {{ref:tmp:r1}} 與 {{ref:tmp:r1}}', resolve)).toBe(`見 {{ref:${id}}} 與 {{ref:${id}}}`)
		expect(replaceTextRefAliases('{{ref:tmp:r1}}', resolve)).toBe(`{{ref:${id}}}`)
		expect(replaceTextRefAliases(`{{ref:tmp:nope}} {{ref:${id}}} tmp:r1 {{ref:tmp:r1`, resolve)).toBe(`{{ref:tmp:nope}} {{ref:${id}}} tmp:r1 {{ref:tmp:r1`)
		const asked: string[] = []
		replaceTextRefAliases(`{{ref:${id}}} {{ref:tmp:a}} {{ref:x}}`, (alias) => {
			asked.push(alias)
			return undefined
		})
		expect(asked).toEqual(['tmp:a'])
	})

	it('refuses a malformed marker in a Rule or Clause statement, and parses no other field (11 §2, 21 §2)', () => {
		const [featureId, ruleId, contractId, clauseId] = [newId(), newId(), newId(), newId()]
		expect(validateSemanticData('feature', featureId, { title: '變更集', summary: '{{ref:x}}', rules: [{ id: ruleId, statement: '見 {{ref:x}}', notes: '{{ref:y}}' }] }))
			.toEqual([expect.objectContaining({ code: 'semantic.invalid_text_ref', path: '/rules/0/statement' })])
		expect(validateSemanticData('contract', contractId, { title: 'CLI', summary: 's', constrains: [featureId], clauses: [{ id: clauseId, statement: `{{ref:${ruleId}}}` }, { id: newId(), statement: '{{ref:' }] }))
			.toEqual([expect.objectContaining({ code: 'semantic.invalid_text_ref', path: '/clauses/1/statement' })])
		expect(validateSemanticData('scenario', newId(), { title: '{{ref:x}}', steps: [{ keyword: 'when', text: '{{ref:x}}' }, { keyword: 'then', text: 'ok' }], demonstrates: [ruleId] })).toEqual([])
		expect(validateSemanticData('feature', featureId, { title: '變更集', summary: 's', rules: [{ id: ruleId, statement: `見 {{ref:${clauseId}}}` }] })).toEqual([])
	})
})
