import type { CompiledWhen } from './table-define'
import type { DecisionTable, DecisionTableAnalysis, DecisionTableCell, DecisionTableCondition, DecisionTableInputs, DecisionTableRegion, DecisionTableValue, DecisionTableWhen } from './table-types'
import type { DecisionLiteral } from './types'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { tableArbitrary, whenArbitrary } from '../../tests/decision/oracles/table-generators'
import { contradictionGraph, gapGraph } from '../../tests/decision/oracles/table-graph'
import { allInputs, inputKey, oracleAnalyze, oracleMatch, SCALE, scaled, shortest, valueKey, valueSetKey, whenHolds } from '../../tests/decision/oracles/table-oracle'
import { analyzeDecision, analyzeDecisionTable, defineDecision, defineDecisionTable, matchDecisionTable } from './index'
import { compiledTable } from './table'
import { analyzeTable, DEFAULT_TABLE_LIMITS } from './table-analysis'
import { compileExclusions } from './table-define'

// 分析的交叉驗證（W-03c2 驗收第 5 點）：
// 1. 小的有限值域上和暴力 oracle 比較每一項的區域（展開成輸入的集合），區域裡的方塊互不相交。
// 2. 沒有界的數值欄：在每個儲存格和區域的端點和前後一格取樣（涵蓋每一段），缺口和各規則決定的區域互斥、聯集等於可能的值域，
//    每一點的結果和 oracle 的 match 相同。
// 3. 轉成 First Match 的決策圖，既有的 solver 判斷缺口和矛盾存不存在和分析一致；超過預算改用 solver 時也一致，見證是真的。

type Complete = Extract<DecisionTableAnalysis, { status: 'complete' }>

function define(table: DecisionTable): ReturnType<typeof defineDecisionTable> & { valid: true } {
	const defined = defineDecisionTable(table)
	if (!defined.valid)
		throw new Error(JSON.stringify(defined.diagnostics))
	return defined
}

function complete(analysis: DecisionTableAnalysis): Complete {
	if (!analysis.success || analysis.status !== 'complete')
		throw new Error(JSON.stringify(analysis))
	return analysis
}

/** 區域展開成輸入的集合；每一組輸入最多落在一個方塊裡（方塊互不相交）。 */
function expand(table: DecisionTable, region: DecisionTableRegion, inputs: readonly Record<string, DecisionTableValue>[]): Set<string> {
	const result = new Set<string>()
	for (const item of inputs) {
		const count = region.filter(when => whenHolds(table, when, item)).length
		expect(count, JSON.stringify({ region, item }))
			.toBeLessThanOrEqual(1)
		if (count)
			result.add(inputKey(table, item))
	}
	return result
}

const sorted = (set: Set<string> | undefined): string[] => [...(set ?? [])].sort()

/** 見證的字面值換回決策表的值。 */
function plain(witness: DecisionTableInputs): Record<string, DecisionTableValue> {
	return Object.fromEntries(Object.entries(witness)
		.map(([name, literal]) => [name, (literal as DecisionLiteral).value]))
}

const withExclusions = tableArbitrary.chain(table => fc.tuple(fc.constant(table), fc.array(whenArbitrary(table.inputs, 1), { maxLength: 2 })))

describe('analyzeDecisionTable against the brute-force oracle', () => {
	it('lists exactly the oracle\'s inputs in every region of random tables over small finite domains', () => {
		const seen = new Set<string>()
		fc.assert(fc.property(withExclusions, ([table, exclude]) => {
			const defined = define(table)
			const analysis = complete(analyzeDecisionTable(defined.data, { exclude }))
			const oracle = oracleAnalyze(table, exclude)
			const inputs = allInputs(table)
			const set = (region: DecisionTableRegion): string[] => sorted(expand(table, region, inputs))
			const context = JSON.stringify({ table, exclude })
			expect(set(analysis.possible), context)
				.toEqual(sorted(oracle.possible))
			expect(set(analysis.gaps), context)
				.toEqual(sorted(oracle.gaps))
			for (const [kind, groups, expected] of [['overlaps', analysis.overlaps, oracle.overlaps], ['contradictions', analysis.contradictions, oracle.contradictions]] as const) {
				expect(Object.fromEntries(groups.map(group => [group.rules.join(','), set(group.region)])), `${kind} ${context}`)
					.toEqual(Object.fromEntries([...expected].map(([key, value]) => [key, sorted(value)])))
				// 分組照規則的順序：第一個不同的規則在前的先列，前面都相同時短的先列。
				const order = groups.map(group => group.rules.map(id => table.rules.findIndex(rule => rule.id === id)))
				expect(order, context)
					.toEqual(order.toSorted((a, b) => {
						const index = a.findIndex((value, position) => value !== b[position])
						return index < 0 ? a.length - b.length : index >= b.length ? 1 : a[index]! - b[index]!
					}))
				if (order.length > 1)
					seen.add(`${kind}:ordered`)
				if (groups.length)
					seen.add(`${table.hitPolicy}:${kind}`)
			}
			for (const rule of analysis.rules) {
				expect(set(rule.matches), context)
					.toEqual(sorted(oracle.matches.get(rule.id)))
				expect(set(rule.decides), context)
					.toEqual(sorted(oracle.decides.get(rule.id)))
			}
			expect(analysis.rules.map(rule => rule.id))
				.toEqual(table.rules.map(rule => rule.id))
			expect([analysis.unreachable, analysis.ineffective], context)
				.toEqual([oracle.unreachable, oracle.ineffective])
			for (const [name, type] of Object.entries(table.outputs)) {
				const listed = analysis.outputs[name]!
				expect(Object.fromEntries(listed.map(entry => [valueSetKey(entry.values.map(item => valueKey(type, item.value))), set(entry.region)])), context)
					.toEqual(Object.fromEntries([...(oracle.outputs.get(name) ?? [])].map(([key, value]) => [key, sorted(value)])))
				for (const entry of listed) {
					for (const value of entry.values) {
						expect(value, context)
							.toMatchObject(type.type === 'money' ? { type: 'money', currency: type.currency } : { type: type.type })
					}
					if (entry.values.length > 1)
						seen.add('several output values')
					expect(entry.region.length)
						.toBeGreaterThan(0)
				}
			}
			// 見證是真的：match 得到同樣的狀態。
			expect(analysis.gap.exists)
				.toBe(oracle.gaps.size > 0)
			expect(analysis.contradiction.exists)
				.toBe(oracle.contradictions.size > 0)
			for (const [existence, status] of [[analysis.gap, 'gap'], [analysis.contradiction, 'contradiction']] as const) {
				if (existence.exists === true) {
					expect(oracleMatch(table, plain(existence.witness)), context)
						.toMatchObject({ status })
					expect(matchDecisionTable(defined.data, existence.witness))
						.toMatchObject({ success: true, status })
				}
			}
			if (oracle.possible.size < oracleAnalyze(table).possible.size)
				seen.add('excluded')
			if (analysis.unreachable.length)
				seen.add('unreachable')
			if (analysis.ineffective.length)
				seen.add(`${table.hitPolicy}:ineffective`)
		}), { numRuns: 200, seed: 20261209 })
		for (const item of ['several output values', 'contradictions:ordered', 'unique:overlaps', 'unique:contradictions', 'deny-overrides:contradictions', 'first:ineffective', 'deny-overrides:ineffective', 'unreachable', 'excluded']) {
			expect(seen, item)
				.toContain(item)
		}
	}, 60_000)
})

/** 沒有界的版本：數值欄拿掉 min、max，條件照舊在原本的範圍附近。 */
function unbounded(table: DecisionTable): DecisionTable {
	return {
		...table,
		inputs: Object.fromEntries(Object.entries(table.inputs)
			.map(([name, type]) => {
				if (type.type === 'boolean' || type.type === 'enum')
					return [name, type]
				const { min: _min, max: _max, ...rest } = type
				return [name, rest]
			})),
	}
}

function scaleOf(table: DecisionTable, name: string): number {
	const type = table.inputs[name]!
	return type.type === 'integer' ? 0 : (type as { scale: number }).scale
}

/** 條件和區域裡出現的端點。 */
function endpoints(cell: DecisionTableCell): string[] {
	return (Array.isArray(cell) ? cell as readonly DecisionTableCondition[] : [cell as DecisionTableCondition]).flatMap(item => typeof item === 'string' ? [item] : typeof item === 'object' ? Object.values(item) as string[] : [])
}

/** 每一欄要取樣的值：端點和前後一格，再加上離所有端點都很遠的兩點。 */
function samplePoints(table: DecisionTable, whens: readonly (DecisionTableWhen | undefined)[]): Record<string, DecisionTableValue[]> {
	const result: Record<string, DecisionTableValue[]> = {}
	for (const [name, type] of Object.entries(table.inputs)) {
		if (type.type === 'boolean') {
			result[name] = [true, false]
			continue
		}
		if (type.type === 'enum') {
			result[name] = [...type.values]
			continue
		}
		const scale = scaleOf(table, name)
		const step = 10n ** BigInt(SCALE - scale)
		const units = new Set<bigint>([-1000n, 1000n].map(value => value * 10n ** BigInt(scale)))
		for (const when of whens) {
			for (const value of endpoints(when?.[name] ?? [])) {
				const point = scaled(value) / step
				units.add(point - 1n)
					.add(point)
					.add(point + 1n)
			}
		}
		result[name] = [...units].map(point => shortest(point, scale))
	}
	return result
}

function grid(points: Record<string, DecisionTableValue[]>): Record<string, DecisionTableValue>[] {
	let combinations: Record<string, DecisionTableValue>[] = [{}]
	for (const [name, values] of Object.entries(points))
		combinations = combinations.flatMap(item => values.map(value => ({ ...item, [name]: value })))
	return combinations
}

describe('analyzeDecisionTable on unbounded numeric columns', () => {
	it('partitions the possible domain into the gaps and the regions the rules decide, and agrees with the oracle at every boundary', () => {
		let points = 0
		fc.assert(fc.property(withExclusions, ([bounded, exclude]) => {
			const table = unbounded(bounded)
			const analysis = complete(analyzeDecisionTable(define(table).data, { exclude }))
			const regions = [analysis.possible, analysis.gaps, ...analysis.rules.flatMap(rule => [rule.matches, rule.decides]), ...analysis.contradictions.map(group => group.region)]
			const whens = [...table.rules.map(rule => rule.when), ...(table.infeasible ?? []).map(entry => entry.when), ...exclude, ...regions.flat()]
			const holds = (region: DecisionTableRegion, item: Record<string, DecisionTableValue>): boolean => {
				const count = region.filter(when => whenHolds(table, when, item)).length
				expect(count)
					.toBeLessThanOrEqual(1)
				return count === 1
			}
			for (const item of grid(samplePoints(table, whens))) {
				points++
				const outside = exclude.some(when => whenHolds(table, when, item))
				const outcome = oracleMatch(table, item)
				const decides = analysis.rules.filter(rule => holds(rule.decides, item))
					.map(rule => rule.id)
				const gap = holds(analysis.gaps, item)
				if (outside || outcome.status === 'infeasible') {
					expect([holds(analysis.possible, item), gap, decides])
						.toEqual([false, false, []])
					continue
				}
				// 互斥：缺口和規則決定的區域沒有交集；聯集：可能的值域裡每一點不是缺口就是某條規則決定。
				expect(holds(analysis.possible, item))
					.toBe(true)
				expect(gap)
					.toBe(decides.length === 0)
				expect(decides)
					.toEqual(outcome.deciding)
				expect(analysis.rules.filter(rule => holds(rule.matches, item))
					.map(rule => rule.id))
					.toEqual(outcome.matched)
				expect(analysis.contradictions.filter(group => holds(group.region, item))
					.map(group => group.rules))
					.toEqual(outcome.status === 'contradiction' ? [outcome.deciding] : [])
			}
		}), { numRuns: 120, seed: 20261210 })
		expect(points)
			.toBeGreaterThan(5_000)
	}, 60_000)
})

function reachable(graph: unknown): boolean | 'unknown' {
	const defined = defineDecision(graph)
	// constraints 沒有任何輸入滿足時 define 不接受：可能的值域是空的，缺口和矛盾都不存在。
	if (!defined.valid && defined.diagnostics.every(item => item.code === 'INPUT_DOMAIN_EMPTY'))
		return false
	// 決策圖的強制驗證有自己的預算，用完時這一筆不能比較。
	if (!defined.valid && defined.diagnostics.every(item => item.code === 'VERIFICATION_LIMIT'))
		return 'unknown'
	if (!defined.valid)
		throw new Error(JSON.stringify(defined.diagnostics))
	const [item] = analyzeDecision(defined.data, { kind: 'reachability', targets: [{ path: ['nodes', 'hit'], invocationPath: [] }] }).results
	return item!.verdict === 'reachable' ? true : item!.verdict === 'unreachable' ? false : 'unknown'
}

describe('analyzeDecisionTable against the First Match solver', () => {
	it('agrees on whether gaps and contradictions exist, with the box algebra and with the solver fallback', () => {
		const counts = { gap: 0, contradiction: 0, fallback: 0, skipped: 0 }
		fc.assert(fc.property(withExclusions, fc.boolean(), ([bounded, exclude], open) => {
			const table = open ? unbounded(bounded) : bounded
			const defined = define(table)
			const boxes = complete(analyzeDecisionTable(defined.data, { exclude }))
			const solver = analyzeTable(compiledTable(defined.data)!, compiledExclusions(table, exclude), { ...DEFAULT_TABLE_LIMITS, maxWork: 0 })
			expect(solver.success)
				.toBe(true)
			if (!solver.success)
				return
			if (solver.status !== 'complete')
				counts.fallback++
			const context = JSON.stringify({ table, exclude })
			const gap = reachable(gapGraph(table, exclude))
			const contradiction = reachable(contradictionGraph(table, exclude))
			if (gap === 'unknown' || contradiction === 'unknown') {
				counts.skipped++
				return
			}
			expect([boxes.gap.exists, boxes.contradiction.exists], context)
				.toEqual([gap, contradiction])
			expect([solver.gap.exists, solver.contradiction.exists], context)
				.toEqual([gap, contradiction])
			for (const [existence, status] of [[solver.gap, 'gap'], [solver.contradiction, 'contradiction']] as const) {
				if (existence.exists === true) {
					expect(matchDecisionTable(defined.data, existence.witness), context)
						.toMatchObject({ success: true, status })
					expect(exclude.some(when => whenHolds(table, when, plain(existence.witness))))
						.toBe(false)
				}
			}
			counts.gap += Number(gap === true)
			counts.contradiction += Number(contradiction === true)
		}), { numRuns: 150, seed: 20261211 })
		expect(counts.gap)
			.toBeGreaterThan(20)
		expect(counts.contradiction)
			.toBeGreaterThan(20)
		expect(counts.fallback)
			.toBeGreaterThan(100)
		expect(counts.skipped)
			.toBeLessThan(15)
	}, 60_000)
})

function compiledExclusions(table: DecisionTable, exclude: readonly DecisionTableWhen[]): readonly CompiledWhen[] {
	const compiled = compileExclusions(exclude, table.inputs)
	if (!('regions' in compiled))
		throw new Error(JSON.stringify(compiled))
	return compiled.regions
}
