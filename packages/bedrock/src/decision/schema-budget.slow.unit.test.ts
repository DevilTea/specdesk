import type { DecisionDefinition } from './types'
import { describe, expect, it } from 'vitest'
import { inspectDecision } from './index'

// 只用既有型別的定義花的 schema 預算要和加上 decimal、money 之前完全相同（D310）。資料量要大到用完預算，Stryker 插樁後
// 一次要幾十秒，所以這個檔案不在 decision 的 mutation 範圍（vitest.mutation.decision.config.ts），一般的測試和 CI 照常跑。
describe('schema budget of pre-existing definitions (D310)', () => {
	it('runs out of schema budget at exactly the same size as main', () => {
		// main（17e047c9）在 52,627 個 integer 字面值時還是 structurally-valid，52,628 個時用完預算。decimal、money 的變體不能
		// 讓這個門檻變小（review 量到加上變體之後是 45,451）。
		const definition = (count: number): DecisionDefinition => ({ inputs: { x: { type: 'integer' } }, output: { type: 'boolean' }, entry: 'a', constraints: [{ op: 'in', args: [{ input: 'x' }, Array.from({ length: count }, (_, index) => ({ type: 'integer', value: String(index) }))] }], nodes: { a: { kind: 'result', value: { type: 'boolean', value: true } } } })
		expect(inspectDecision(definition(52_627)).status)
			.toBe('structurally-valid')
		expect(inspectDecision(definition(52_628)))
			.toMatchObject({ status: 'incomplete', diagnostics: [{ code: 'INSPECTION_LIMIT' }] })
	}, 30_000)
})
