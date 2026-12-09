import { describe, expect, it } from 'vitest'
import { defineDecisionTable } from './index'

// 很大的 enum 在 define 時是線性時間：成員檢查用集合，不逐一比較。修正前 300,000 個值、一格列出全部的值（反過來的順序）
// 要 59 秒。資料量大，Stryker 插樁後太慢，所以這個檔案不在 decision 的 mutation 範圍，一般的測試和 CI 照常跑。
describe('decision table define on a large enum', () => {
	it('checks an enum with 300,000 values and a cell listing all of them in a few seconds', () => {
		const values = Array.from({ length: 300_000 }, (_, index) => `v${index}`)
		const table = {
			inputs: { level: { type: 'enum', values } },
			outputs: { level: { type: 'enum', values } },
			hitPolicy: 'unique',
			rules: [{ id: 'all', when: { level: values.toReversed() }, then: { level: values.at(-1) } }],
			infeasible: [{ id: 'first', when: { level: values[0] } }],
		}
		const start = performance.now()
		const result = defineDecisionTable(table)
		const elapsed = performance.now() - start
		expect(result)
			.toMatchObject({ valid: true, diagnostics: [] })
		expect(elapsed)
			.toBeLessThan(5_000)
	}, 30_000)
})
