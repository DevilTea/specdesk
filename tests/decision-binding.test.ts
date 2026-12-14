import { describe, expect, it } from 'vitest'

import { DECISION_BINDS_MAX, bindUnit, decisionBindingJson, decisionBindingOfColumn, normalizeDecisionBinding, parseDecisionBinding, stableFindingPath, type DecisionBinding } from '../src/platform/reviews/decision-binding'

// 驗收依據（W-03h2，docs/plan/phase-1.md 的 W-03h2 列第 1、2 點；11 §7.4〔共識：D278、D329〕〔推得：D353、D357〕，27 §4）：Decision 的種類
// 和綁定的資料形狀。這裡測形狀和驗證（資料庫的欄位和歸檔的 `thread.json` 共用）；記錄時怎麼算綁定、效力怎麼判斷在 handoff-context.test.ts，
// 接到 resolve、交接和歸檔在 platform-projects-handoff.test.ts。

const RULE = '01936b3e-7d2a-7c4e-8f00-0000000000a1'
const SCENARIO = '01936b3e-7d2a-7c4e-8f00-0000000000a2'
const ROW = '01936b3e-7d2a-7c4e-8f00-0000000000a3'
const digest = (fill: string) => `sha256:${fill.repeat(64)}`

function parse(value: Record<string, unknown>): Readonly<{ binding: DecisionBinding | undefined; issues: readonly string[] }> {
	const issues: string[] = []
	const binding = parseDecisionBinding(value, '/decision', path => issues.push(path))
	return { binding, issues }
}

describe('the kind and binding of a Decision (W-03h2; 11 §7.4, D278, D329, D357)', () => {
	it('writes a binding one way only: binds sorted by node then row, finding left out when there is none', () => {
		const binding: DecisionBinding = { kind: 'waive', binds: [{ node: SCENARIO, row: ROW, digest: digest('b') }, { node: SCENARIO, digest: digest('c') }, { node: RULE, digest: digest('a') }], finding: { code: 'example.mismatch', node: SCENARIO, path: `/examples/rows/${ROW}/expect/x` } }
		const written = decisionBindingJson(binding)
		expect(written).toEqual({
			kind: 'waive',
			binds: [{ node: RULE, digest: digest('a') }, { node: SCENARIO, digest: digest('c') }, { node: SCENARIO, row: ROW, digest: digest('b') }],
			finding: { code: 'example.mismatch', node: SCENARIO, path: `/examples/rows/${ROW}/expect/x` },
		})
		expect(Object.keys(written)).toEqual(['kind', 'binds', 'finding'])
		expect(normalizeDecisionBinding(binding)).toEqual(written)
		// 寫出來的讀得回來；資料庫的欄位是同一份 JSON。
		expect(parse(written)).toEqual({ binding: written, issues: [] })
		expect(decisionBindingOfColumn(JSON.stringify(written))).toEqual(written)
		expect(decisionBindingOfColumn(null)).toBeNull()
		expect(() => decisionBindingOfColumn('{"kind":"other","binds":[]}')).toThrow(/binding/u)
		expect(() => decisionBindingOfColumn('[]')).toThrow(/binding/u)
		const single = { kind: 'accept_as_evidence' as const, binds: [{ node: RULE, digest: digest('a') }] }
		expect(decisionBindingJson(single)).toEqual(single)
		expect(decisionBindingJson(single)).not.toHaveProperty('finding')
		// 綁定的單位：例子列是列 ID，其他是節點 ID。
		expect([bindUnit({ node: SCENARIO, row: ROW }), bindUnit({ node: RULE })]).toEqual([ROW, RULE])
	})

	it('requires finding when more than one node is bound, takes it or not on a single node, and never with accept_as_evidence (11 §7.4, D329)', () => {
		const one = [{ node: RULE, digest: digest('a') }]
		const two = [{ node: RULE, digest: digest('a') }, { node: SCENARIO, digest: digest('b') }]
		const finding = { code: 'decision_table.contradiction', node: RULE, path: '/decisionTable/rules' }
		expect(parse({ kind: 'waive', binds: one }).issues).toEqual([])
		expect(parse({ kind: 'waive', binds: one, finding }).binding).toEqual({ kind: 'waive', binds: one, finding })
		expect(parse({ kind: 'waive', binds: two, finding }).issues).toEqual([])
		expect(parse({ kind: 'waive', binds: two })).toEqual({ binding: undefined, issues: ['/decision/finding'] })
		expect(parse({ kind: 'accept_as_evidence', binds: one }).issues).toEqual([])
		expect(parse({ kind: 'accept_as_evidence', binds: one, finding })).toEqual({ binding: undefined, issues: ['/decision/finding'] })
		// 位置可以是空的（整個節點），其他要是 JSON Pointer。
		expect(parse({ kind: 'waive', binds: one, finding: { ...finding, path: '' } }).issues).toEqual([])
		expect(parse({ kind: 'waive', binds: one, finding: { ...finding, path: 'decisionTable' } }).issues).toEqual(['/decision/finding/path'])
	})

	it('refuses anything else, naming where', () => {
		const good = { node: RULE, digest: digest('a') }
		const finding = { code: 'c', node: RULE, path: '/x' }
		const cases: readonly (readonly [Record<string, unknown>, readonly string[]])[] = [
			[{ binds: [good] }, ['/decision/kind']],
			[{ kind: 'reject', binds: [good] }, ['/decision/kind']],
			[{ kind: 'waive' }, ['/decision/binds']],
			[{ kind: 'waive', binds: [] }, ['/decision/binds']],
			[{ kind: 'waive', binds: Array.from({ length: DECISION_BINDS_MAX + 1 }, () => good), finding }, ['/decision/binds']],
			[{ kind: 'waive', binds: ['x'] }, ['/decision/binds/0']],
			[{ kind: 'waive', binds: [{ ...good, extra: 1 }] }, ['/decision/binds/0/extra']],
			[{ kind: 'waive', binds: [{ node: '', digest: digest('a') }] }, ['/decision/binds/0/node']],
			[{ kind: 'waive', binds: [{ node: 'x'.repeat(101), digest: digest('a') }] }, ['/decision/binds/0/node']],
			[{ kind: 'waive', binds: [{ node: RULE, digest: 'sha256:abc' }] }, ['/decision/binds/0/digest']],
			[{ kind: 'waive', binds: [{ ...good, row: 'row-1' }] }, ['/decision/binds/0/row']],
			// 重複、沒照順序。
			[{ kind: 'waive', binds: [good, good], finding }, ['/decision/binds/1']],
			[{ kind: 'waive', binds: [{ node: SCENARIO, digest: digest('b') }, good], finding }, ['/decision/binds/1']],
			[{ kind: 'waive', binds: [{ node: SCENARIO, row: ROW, digest: digest('b') }, { node: SCENARIO, digest: digest('b') }], finding }, ['/decision/binds/1']],
			[{ kind: 'waive', binds: [good], finding: 'x' }, ['/decision/finding']],
			[{ kind: 'waive', binds: [good], finding: { ...finding, extra: 1 } }, ['/decision/finding/extra']],
			[{ kind: 'waive', binds: [good], finding: { code: '', node: RULE, path: '/x' } }, ['/decision/finding/code']],
			[{ kind: 'waive', binds: [good], finding: { code: 'c', node: 7, path: '/x' } }, ['/decision/finding/node']],
			[{ kind: 'waive', binds: [good], finding: { code: 'c', node: RULE, path: `/${'x'.repeat(2000)}` } }, ['/decision/finding/path']],
		]
		for (const [value, issues] of cases) expect(parse(value), JSON.stringify(value).slice(0, 120)).toEqual({ binding: undefined, issues })
		// 上限剛好的那麼多筆驗得過。
		const most = Array.from({ length: DECISION_BINDS_MAX }, (_, index) => ({ node: `n${String(index).padStart(5, '0')}`, digest: digest('a') }))
		expect(parse({ kind: 'waive', binds: most, finding }).issues).toEqual([])
	})

	it('rewrites the position of an example row finding from the row\'s order to its ID, and leaves every other position alone (D353, D357)', () => {
		const rows = [ROW, undefined]
		const at = (index: number) => rows[index]
		expect(stableFindingPath('/examples/rows/0/expect/col', at)).toBe(`/examples/rows/${ROW}/expect/col`)
		expect(stableFindingPath('/examples/rows/0', at)).toBe(`/examples/rows/${ROW}`)
		// 查不到那一列、已經是列 ID、不是例子列的位置：不變。
		for (const path of ['/examples/rows/1/expect/col', '/examples/rows/7', `/examples/rows/${ROW}/expect/col`, '/decisionTable/rules/0', '/examples/rows', '']) expect(stableFindingPath(path, at), path).toBe(path)
	})

	// Rule 的錨點沒有元素 ID，順序沒有意義（11 §7.3）：位置換成呼叫端給的那筆錨點的識別（`waivers.ts` 給內容的 digest〔判讀〕）。
	it('rewrites an anchor position to the identity of that anchor, and leaves other positions alone (11 §7.3)', () => {
		const keys = [digest('a'), undefined]
		const noRow = () => undefined
		const anchorAt = (index: number) => keys[index]
		expect(stableFindingPath('/anchors/0/assume', noRow, anchorAt)).toBe(`/anchors/${digest('a')}/assume`)
		expect(stableFindingPath('/anchors/0', noRow, anchorAt)).toBe(`/anchors/${digest('a')}`)
		expect(stableFindingPath('/anchors/0/assume/args/0/noun', noRow, anchorAt)).toBe(`/anchors/${digest('a')}/assume/args/0/noun`)
		// 查不到那筆錨點、已經換過、沒給錨點的識別、不是錨點的位置：不變。
		for (const path of ['/anchors/1/assume', '/anchors/9/assume', `/anchors/${digest('a')}/assume`, '/anchors', '/expression/anchors/0', '/examples/rows/0']) expect(stableFindingPath(path, noRow, anchorAt), path).toBe(path)
		expect(stableFindingPath('/anchors/0/assume', noRow)).toBe('/anchors/0/assume')
		// 換過的位置存得進去、讀得回來（資料庫的欄位和歸檔共用的形狀）。
		const waiver: DecisionBinding = { kind: 'waive', binds: [{ node: RULE, digest: digest('b') }], finding: { code: 'anchor.assume_counterexample', node: RULE, path: `/anchors/${digest('a')}/assume` } }
		expect(decisionBindingOfColumn(JSON.stringify(decisionBindingJson(waiver)))).toEqual(waiver)
	})
})
