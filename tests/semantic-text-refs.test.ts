import { describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import { validateSemanticData } from '../src/platform/semantic/schema'
import { MAX_TEXT_REFS, renderTextRefs, replaceTextRefAliases, statementLabel, textRefCount, textRefIds, textRefIssues, textRefMarkers, type TextRefTarget } from '../src/platform/semantic/text-refs'

// 驗收依據（P1-05，docs/plan/phase-1.md）：statement 裡的 `{{ref:<內部 ID>}}` 解析成結構性引用（21 §2〔共識：D243、D250〕）。
// 寫法：`{{ref:` 一律是標記的開頭，到第一個 `}}` 為止，中間是內部 ID（UUIDv7，D57）；寫錯是資源本身看得出來的錯誤，寫入時拒絕
// （11 §2〔推得：D57、D243、D250〕）。只有 Rule、Clause 的 statement 解析（21 §2 的表格）。

const newId = createUuidV7Generator()

describe('{{ref:<ID>}} in statements (21 §2, D243, D250)', () => {
	it('finds each reference once, in order of first appearance, and ignores text that is not a marker', () => {
		const [a, b] = [newId(), newId()]
		const text = `見 {{ref:${b}}} 和 {{ref:${a}}}，再看一次 {{ref:${b}}}；{ref:${a}} 和 {{ref-${a}}}、{{refs:${a}}} 不是標記`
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

	// 21 §2〔推得：D259〕：很像標記的寫法（大小寫、空白、零寬字元、全形的冒號、大括號和 ref）也在寫入時拒絕，跳脫規則相同。
	it('refuses lookalike markers: other cases, spaces or zero-width characters inside, full-width colon, braces or letters (D259)', () => {
		const id = newId()
		const zw = (code: number) => String.fromCharCode(code)
		const cases = [
			`{{REF:${id}}}`, `{{Ref:${id}}}`, `{{ ref:${id}}}`, `{ {ref:${id}}}`, `{{ref :${id}}}`, `{{r e f:${id}}}`, `{{ref：${id}}}`, `｛｛ref:${id}}}`, `{｛ref:${id}}}`, `{{ｒｅｆ:${id}}}`, `{{ＲＥＦ:${id}}}`,
			`{{${zw(0x200B)}ref:${id}}}`, `{${zw(0x2060)}{ref:${id}}}`, `{{r${zw(0xFEFF)}ef:${id}}}`, `{{ref${zw(0x200D)}:${id}}}`, `{{${zw(0x3000)}ref:${id}}}`, `{{\nref:${id}}}`,
		]
		for (const text of cases) {
			expect(textRefIssues(`前文 ${text}`, '/s'), JSON.stringify(text)).toEqual([expect.objectContaining({ code: 'semantic.invalid_text_ref', message: expect.stringContaining('looks like a reference') })])
			expect(textRefIds(text), JSON.stringify(text)).toEqual([])
			// 跳脫之後是字面文字：不拒絕，顯示時去掉跳脫的反斜線。
			expect(textRefIssues(`\\${text}`, '/s'), JSON.stringify(text)).toEqual([])
			expect(renderTextRefs(`\\${text}`, () => undefined)).toEqual({ text, references: [] })
		}
		// 很像標記的寫法前面是偶數個反斜線：照樣拒絕。
		expect(textRefIssues(`\\\\{{REF:${id}}}`, '/s')).toHaveLength(1)
		// 這些不像標記：照樣只是文字。
		for (const text of [`{ref:${id}}`, `{{refs:${id}}}`, `{{ref-${id}}}`, `{{re:${id}}}`, 'reference: {{ x }}']) expect(textRefIssues(text, '/s'), text).toEqual([])
	})

	it('refuses more than 100 different references in one statement, and counts repeats once (MAX_TEXT_REFS)', () => {
		const ids = Array.from({ length: MAX_TEXT_REFS + 1 }, () => newId())
		const marked = (list: readonly string[]) => list.map(item => `{{ref:${item}}}`).join(' ')
		expect(textRefIssues(marked(ids.slice(0, MAX_TEXT_REFS)), '/s')).toEqual([])
		expect(textRefIssues(marked([...ids.slice(0, MAX_TEXT_REFS), ...ids.slice(0, MAX_TEXT_REFS)]), '/s')).toEqual([])
		expect(textRefIssues(marked(ids), '/rules/0/statement')).toEqual([expect.objectContaining({ code: 'semantic.too_many_text_refs', path: '/rules/0/statement' })])
		expect(textRefCount(`${marked(ids.slice(0, 3))} {{ref:tmp:a}} {{ref:tmp:a}} {{ref:${ids[0]}}}`)).toBe(4)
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

	it('treats \\{{ref: as literal text: an odd run of backslashes escapes it, an even run is backslashes before a reference (D259)', () => {
		const id = newId()
		// 跳脫的 `{{ref:` 不是標記：中間不是 ID 也不拒絕、不取出引用。
		for (const text of ['寫法是 \\{{ref:<內部 ID>}}', '\\{{ref:', `\\{{ref:${id}}}`, '\\\\\\{{ref:x}}']) {
			expect(textRefIssues(text, '/s'), text).toEqual([])
			expect(textRefIds(text), text).toEqual([])
		}
		// 偶數個反斜線：後面是標記。
		expect(textRefIds(`\\\\{{ref:${id}}}`)).toEqual([id])
		expect(textRefIssues('\\\\{{ref:x}}', '/s')).toHaveLength(1)
		// 跳脫之後緊接著的真正標記照樣取出；暫時代號只換沒有跳脫的。
		expect(textRefIds(`\\{{ref:{{ref:${id}}}`)).toEqual([id])
		expect(replaceTextRefAliases('\\{{ref:tmp:a}} {{ref:tmp:a}}', () => id)).toBe(`\\{{ref:tmp:a}} {{ref:${id}}}`)
	})

	it('renders references as the first line of the target statement, marks deleted and missing targets, and unescapes literal text (D258, D259)', () => {
		const [live, gone, nowhere] = [newId(), newId(), newId()]
		const targets = new Map<string, TextRefTarget>([[live, { kind: 'rule', label: '標題必填', deleted: false }], [gone, { kind: 'clause', label: '舊規則', deleted: true }]])
		const asked: string[] = []
		const rendered = renderTextRefs(`見 {{ref:${live}}}、{{ref:${gone}}}、{{ref:${nowhere}}}，再見 {{ref:${live}}}；寫法 \\{{ref:<ID>}}、\\\\{{ref:${live}}}、\\\\\\{{ref:、a\\b`, (target) => {
			asked.push(target)
			return targets.get(target)
		})
		expect(rendered.text).toBe(`見 標題必填、舊規則 (deleted)、${nowhere} (missing)，再見 標題必填；寫法 {{ref:<ID>}}、\\標題必填、\\{{ref:、a\\b`)
		expect(rendered.references).toEqual([
			{ id: live, kind: 'rule', label: '標題必填', deleted: false, missing: false },
			{ id: gone, kind: 'clause', label: '舊規則', deleted: true, missing: false },
			{ id: nowhere, label: nowhere, deleted: false, missing: true },
		])
		// 每個目標只查一次。
		expect(asked).toEqual([live, gone, nowhere])
		// 寫錯的標記（繞過服務的檔案）照原樣留著。
		expect(renderTextRefs('{{ref:x}} 和 {{ref:', () => undefined)).toEqual({ text: '{{ref:x}} 和 {{ref:', references: [] })
		expect(renderTextRefs('沒有引用', () => undefined)).toEqual({ text: '沒有引用', references: [] })
	})

	it('labels a target by the first line of its statement, cut to 80 characters, without expanding its own references (D258)', () => {
		const id = newId()
		expect(statementLabel(`  第一行 {{ref:${id}}}\n第二行`)).toBe(`第一行 {{ref:${id}}}`)
		expect(statementLabel('a\u2028b')).toBe('a')
		expect(statementLabel('字'.repeat(81))).toBe(`${'字'.repeat(80)}…`)
		expect(statementLabel('字'.repeat(80))).toBe('字'.repeat(80))
		expect(statementLabel('😀'.repeat(81))).toBe(`${'😀'.repeat(80)}…`)
		// 以字素叢集計算，不切開一個家庭 emoji（ZWJ 序列）或帶附加符號的字。
		const family = String.fromCodePoint(0x1F468, 0x200D, 0x1F469, 0x200D, 0x1F467)
		expect(statementLabel(family.repeat(81))).toBe(`${family.repeat(80)}…`)
		const accented = `e${String.fromCharCode(0x0301)}`
		expect(statementLabel(accented.repeat(81))).toBe(`${accented.repeat(80)}…`)
		// 截斷點落在標記中間時，改在標記前面截斷，不留下半個標記；跳脫的寫法連同反斜線一起。
		expect(statementLabel(`${'字'.repeat(75)}{{ref:${id}}}`)).toBe(`${'字'.repeat(75)}…`)
		expect(statementLabel(`${'字'.repeat(75)} \\{{ref:${'x'.repeat(10)}`)).toBe(`${'字'.repeat(75)}…`)
		expect(statementLabel(`${'字'.repeat(70)}{{ref:${id}}}${'字'.repeat(20)}`)).toBe(`${'字'.repeat(70)}…`)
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
