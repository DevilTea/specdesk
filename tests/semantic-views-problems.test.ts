import { describe, expect, it } from 'vitest'

import { problemCounts } from '../src/server/projects/semantic-views'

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
