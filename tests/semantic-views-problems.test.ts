import { describe, expect, it } from 'vitest'

import { nodeContradictions, problemCounts } from '../src/server/projects/semantic-views'

// 驗收依據：RFC 11 §6「節點檢視的分層和兩種模式」〔共識：D435 (2)〕〔推得：D439 (3)〕。閱讀模式照樣用一行寫出已知矛盾和缺口，只算位置在這個節點
// 自己的；其他種類的結果和別的節點的不算。

describe('the one-line problems of a node in reading mode (D435 (2), D439 (3))', () => {
	it('counts only the known contradictions and coverage gaps on the node itself', () => {
		const found = [
			{ node: 'r1', kind: 'knownContradiction' },
			{ node: 'r1', kind: 'knownContradiction' },
			{ node: 'r1', kind: 'coverageGap' },
			{ node: 'r1', kind: 'advisory' },
			{ node: 'r2', kind: 'coverageGap' },
			{ kind: 'knownContradiction' },
		]
		expect(problemCounts(found, 'r1')).toEqual({ problems: { knownContradiction: 2, coverageGap: 1 } })
		expect(problemCounts(found, 'r2')).toEqual({ problems: { knownContradiction: 0, coverageGap: 1 } })
		expect(problemCounts(found, 'r3')).toEqual({})
	})
})

// 驗收依據：Issue #264（解決留言串時挑要豁免的已知矛盾，B2 a）、11 §7.4（`finding` 是診斷碼加位置；例子列寫列 ID、Rule 的錨點寫錨點內容的
// digest，D353、D357；同一個位置、同一個診斷碼的好幾筆，一份寫了 `finding` 的豁免全部涵蓋）。
describe('the known contradictions a waiver can name on a node (Issue #264; 11 §7.4)', () => {
	const ROW = '01900000-0000-7000-8000-000000000003'
	const stable = (_node: string, path: string) => path.replace(/^\/examples\/rows\/0(?=\/|$)/u, `/examples/rows/${ROW}`).replace(/^\/anchors\/0(?=\/|$)/u, '/anchors/sha256:aa')
	const diagnostic = (change: Partial<{ node: string; kind: string; code: string; path: string; message: string }>) => ({ node: 's1', kind: 'knownContradiction', code: 'example.mismatch', path: '/examples/rows/0/expect/a', message: 'first', ...change })

	it('lists only the known contradictions on the node itself, at the position a waiver names, with the row they are on', () => {
		const found = [
			diagnostic({}),
			diagnostic({ kind: 'coverageGap', code: 'coverage.no_evidence', path: '' }),
			diagnostic({ node: 's2' }),
			diagnostic({ code: 'event_path.blocked', path: '/eventPath/events/1', message: 'blocked' }),
			diagnostic({ code: 'example.invariant_violated', path: '/anchors/0', message: 'anchor' }),
		]
		expect(nodeContradictions(found, 's1', stable)).toEqual([
			{ code: 'example.mismatch', path: `/examples/rows/${ROW}/expect/a`, message: 'first', row: ROW },
			{ code: 'event_path.blocked', path: '/eventPath/events/1', message: 'blocked' },
			{ code: 'example.invariant_violated', path: '/anchors/sha256:aa', message: 'anchor' },
		])
		expect(nodeContradictions(found, 's3', stable)).toEqual([])
	})

	it('lists several findings with the same code at the same position once, with how many there are', () => {
		const found = [diagnostic({ code: 'decision_table.contradiction', path: '/decisionTable/rules/2', message: 'one' }), diagnostic({ code: 'decision_table.contradiction', path: '/decisionTable/rules/2', message: 'two' })]
		expect(nodeContradictions(found, 's1', stable)).toEqual([{ code: 'decision_table.contradiction', path: '/decisionTable/rules/2', message: 'one', count: 2 }])
	})

	it('keeps every way the check reached a value that is not allowed, so whoever waives it sees that it is reachable (17 §9.2)', () => {
		const at = { code: 'effect.result_out_of_range', path: '/outcomes/0' }
		const reached = (key: string) => ({ operation: { id: 'o', key: 'sell' }, outcome: { id: 'd', key: 'done' }, noun: { id: key, key } })
		const found = [{ ...diagnostic(at), reached: reached('stock') }, diagnostic(at), { ...diagnostic(at), reached: reached('held') }]
		expect(nodeContradictions(found, 's1', stable)).toEqual([{ ...at, message: 'first', count: 3, reached: [reached('stock'), reached('held')] }])
	})
})
