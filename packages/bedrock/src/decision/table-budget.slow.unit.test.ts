import { describe, expect, it } from 'vitest'
import { analyzeDecisionTable, assessDecisionTableMutants, compareDecisionTables, defineDecisionTable } from './index'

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

// 分析時 enum 的集合是位元遮罩：建立遮罩、列出值都是線性時間（W-03c2）。
describe('decision table analysis on a large enum', () => {
	it('analyzes and compares a table over an enum with 300,000 values in a few seconds', () => {
		const values = Array.from({ length: 300_000 }, (_, index) => `v${index}`)
		const table = {
			inputs: { level: { type: 'enum', values }, flag: { type: 'boolean' } },
			outputs: { ok: { type: 'boolean' } },
			hitPolicy: 'unique',
			rules: [
				{ id: 'most', when: { level: values.slice(0, 200_000)
					.toReversed() }, then: { ok: true } },
				{ id: 'flagged', when: { flag: true, level: values.slice(150_000) }, then: { ok: false } },
			],
			infeasible: [{ id: 'first', when: { level: values[0] } }],
		}
		const defined = defineDecisionTable(table)
		if (!defined.valid)
			throw new Error(JSON.stringify(defined.diagnostics))
		const start = performance.now()
		const analysis = analyzeDecisionTable(defined.data)
		const comparison = compareDecisionTables(defined.data, defined.data)
		const elapsed = performance.now() - start
		expect(analysis)
			.toMatchObject({ success: true, status: 'complete', gap: { exists: true, witness: { level: { value: 'v200000' }, flag: { value: false } } } })
		expect(analysis.success && analysis.status === 'complete' && analysis.contradictions.map(group => group.rules))
			.toEqual([['most', 'flagged']])
		expect(comparison)
			.toMatchObject({ success: true, status: 'complete', differences: [] })
		expect(elapsed)
			.toBeLessThan(5_000)
	}, 60_000)
})

// review 之後的回歸測試（W-03c2）：預算要照實際的工作量計，很多段的聯集、很大的 enum、很多方塊的比較和 mutant 的判斷都要在
// 預算內結束（算完，或改用 solver、incomplete、unknown），不能花上幾十秒。修正前的時間寫在每一項的註解。
function defined(table: unknown): Parameters<typeof analyzeDecisionTable>[0] {
	const result = defineDecisionTable(table)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

function timed<T>(run: () => T): { result: T, elapsed: number } {
	const start = performance.now()
	const result = run()
	return { result, elapsed: performance.now() - start }
}

describe('budgets that follow the actual work', () => {
	it('stops a table whose cells are unions of many points within its budget (before the fix: 62 s, 125 s and 21 s)', () => {
		// 第 r 條規則是 300 個點 p * 300 + r 的聯集，輸出都相同。
		const data = defined({
			inputs: { n: { type: 'integer' } },
			outputs: { o: { type: 'boolean' } },
			hitPolicy: 'unique',
			rules: Array.from({ length: 300 }, (_, rule) => ({ id: `r${rule}`, when: { n: Array.from({ length: 300 }, (_, point) => String(point * 300 + rule)) }, then: { o: true } })),
		})
		const analysis = timed(() => analyzeDecisionTable(data))
		expect(analysis.result)
			.toMatchObject({ success: true, contradiction: { exists: false } })
		expect(analysis.elapsed)
			.toBeLessThan(30_000)
		const comparison = timed(() => compareDecisionTables(data, data))
		expect(comparison.result)
			.toMatchObject({ success: true, differences: [] })
		expect(comparison.elapsed)
			.toBeLessThan(30_000)
		// mutant 只產生到上限為止（全部有 180,000 個候選），判斷共用一份預算。
		const assessment = timed(() => assessDecisionTableMutants(data, []))
		expect(assessment.result)
			.toMatchObject({ success: true, truncated: true })
		expect(assessment.elapsed)
			.toBeLessThan(30_000)
	}, 120_000)

	it('charges for the size of large enum masks and does not turn them into strings (40 + 40 rules; before the fix: see the record)', () => {
		const values = Array.from({ length: 300_000 }, (_, index) => `v${index}`)
		const data = defined({
			inputs: { e: { type: 'enum', values }, n: { type: 'integer' } },
			outputs: { o: { type: 'integer' } },
			hitPolicy: 'unique',
			rules: [
				...Array.from({ length: 40 }, (_, index) => ({ id: `n${index}`, when: { n: String(index) }, then: { o: '1' } })),
				...Array.from({ length: 40 }, (_, index) => ({ id: `e${index}`, when: { e: `v${299_999 - index}` }, then: { o: '2' } })),
			],
		})
		const analysis = timed(() => analyzeDecisionTable(data))
		expect(analysis.result)
			.toMatchObject({ success: true, gap: { exists: true }, contradiction: { exists: true } })
		// 本機修正後約 2 秒；CI 的 coverage 插樁會慢好幾倍，所以上限留得寬（修正前會失敗的證據在不靠時間的測試）。
		expect(analysis.elapsed)
			.toBeLessThan(60_000)
	}, 120_000)

	it('compares only groups with different outcomes (before the fix: 108 s)', () => {
		const values = Array.from({ length: 44 }, (_, index) => `v${index}`)
		const data = defined({
			inputs: { a: { type: 'enum', values }, b: { type: 'enum', values }, c: { type: 'enum', values } },
			outputs: { o: { type: 'boolean' } },
			hitPolicy: 'unique',
			rules: ['a', 'b', 'c'].flatMap(column => values.map(value => ({ id: `${column}${value}`, when: { [column]: value }, then: { o: true } }))),
		})
		const comparison = timed(() => compareDecisionTables(data, data))
		expect(comparison.result)
			.toEqual({ success: true, status: 'complete', boxes: expect.any(Number) as unknown, differences: [] })
		expect(comparison.elapsed)
			.toBeLessThan(30_000)
	}, 120_000)

	it('assesses 200 mutants of large tables within one shared budget (before the fix: about 25 s and 116 s)', () => {
		const tiers = defined({
			inputs: { amount: { type: 'decimal', scale: 2, min: '0' }, region: { type: 'enum', values: ['north', 'south', 'east', 'west'] } },
			outputs: { rate: { type: 'decimal', scale: 2 } },
			hitPolicy: 'unique',
			rules: Array.from({ length: 1000 }, (_, index) => ({
				id: `t${index}`,
				when: { amount: index === 999 ? { gte: String(index * 100) } : { gte: String(index * 100), lt: String((index + 1) * 100) }, ...(index % 7 === 0 ? { region: ['north', 'south'] } : {}) },
				then: { rate: `${index % 10}.5` },
			})),
		})
		const tiered = timed(() => assessDecisionTableMutants(tiers, []))
		expect(tiered.result)
			.toMatchObject({ success: true, truncated: true })
		expect(tiered.elapsed)
			.toBeLessThan(30_000)
		let seed = 20261209
		const random = (max: number): number => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
			return Math.floor(seed / 2 ** 32 * max)
		}
		const overlapping = defined({
			inputs: { n0: { type: 'integer' }, n1: { type: 'integer' }, e0: { type: 'enum', values: Array.from({ length: 10 }, (_, index) => `v${index}`) } },
			outputs: { result: { type: 'enum', values: ['a', 'b', 'c', 'd'] } },
			hitPolicy: 'unique',
			rules: Array.from({ length: 100 }, (_, index) => {
				const lower = random(1000)
				return { id: `r${index}`, when: { n0: { gte: String(lower), lt: String(lower + 1 + random(250)) }, n1: { gte: String(random(1000)) }, e0: `v${random(10)}` }, then: { result: ['a', 'b', 'c', 'd'][random(4)]! } }
			}),
		})
		const random100 = timed(() => assessDecisionTableMutants(overlapping, []))
		expect(random100.result)
			.toMatchObject({ success: true })
		expect(random100.elapsed)
			.toBeLessThan(30_000)
	}, 300_000)
})
