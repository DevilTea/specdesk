import type { ExpressionNode, ExpressionPredicate } from './index'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { analyzeExpressionBranches, defineExpression, findExpressionBoundaryInputs, getExpressionComparisons } from './index'
import { solveGoal } from './proof'

vi.mock('./proof', async (original) => {
	const proof = await original<typeof import('./proof')>()
	return { ...proof, solveGoal: vi.fn(proof.solveGoal) }
})

const integer = (value: number): ExpressionNode => ({ literal: { type: 'integer', value: String(value) } })
const type = { type: 'integer', min: '0', max: '1000' } as const
const x: ExpressionNode = { noun: 'x' }
const keysOf = (count: number): string[] => Array.from({ length: count }, (_, index) => `k${index}`)
function define(count: number, predicates: Record<string, ExpressionPredicate>) {
	const result = defineExpression({
		nouns: { x: { type }, r: { type: { type: 'record', fields: Object.fromEntries(keysOf(count)
			.map(key => [key, type])) } } },
		predicates: Object.fromEntries(Object.entries(predicates)
			.map(([name, predicate]) => [name, { predicate }])),
	})
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

// 整筆比較展開成逐欄比較，選一整筆的 `if` 每個欄位各有一份。
describe('one branch written out once per field', () => {
	const pick = (count: number, condition: ExpressionPredicate): ExpressionPredicate => ({ op: 'eq', args: [{ noun: 'r' }, { op: 'if', condition, then: { noun: 'r' }, else: { record: Object.fromEntries(keysOf(count)
		.map(key => [key, integer(1)])) } }] })

	beforeEach(() => void vi.mocked(solveGoal)
		.mockClear())

	it.each([2, 8, 9, 14])('answers the same with %i copies, and asks a bounded number of goals', (count) => {
		const handle = define(count, { rare: pick(count, { op: 'eq', args: [x, integer(777)] }), never: pick(count, { op: 'gt', args: [x, integer(1000)] }) })
		const result = analyzeExpressionBranches(handle, { samples: 5 })
		if (!result.success)
			throw new Error('not analyzed')
		expect(result.branches.map(item => [item.path[1], item.branch, item.status, item.status === 'reached' && item.found === 'proof' ? item.inputs!.x : undefined]))
			.toEqual([['rare', 'then', 'reached', '777'], ['rare', 'else', 'reached', undefined], ['never', 'then', 'unreachable', undefined], ['never', 'else', 'reached', undefined]])
		// 問證明層的只有兩個分支，每個最多 8 次。
		expect(vi.mocked(solveGoal).mock.calls.length)
			.toBeLessThanOrEqual(16)

		const points = getExpressionComparisons(handle)!
			.filter(item => item.operand === 'number')
			.flatMap(({ path }) => ([-1, 0, 1] as const).map(step => ({ path, step })))
		vi.mocked(solveGoal)
			.mockClear()
		const found = findExpressionBoundaryInputs(handle, points, { samples: 5 })
		if (!found.success)
			throw new Error('not searched')
		expect(found.points.map(item => item.status))
			.toEqual(['found', 'found', 'unreachable', 'found', 'found', 'found'])
		expect(vi.mocked(solveGoal).mock.calls.length)
			.toBeLessThanOrEqual(points.length * 8)
	})

	it('does not ask once per copy when nested comparisons multiply them', () => {
		const count = 6
		const keys = keysOf(count)
		const nest = (level: number): ExpressionPredicate => ({ op: 'eq', args: [{ noun: 'r' }, { record: Object.fromEntries(keys.map((key, index) => [key, index < count - 1
			? { noun: 'r', follow: [keys[(index + level) % count]!] }
			: { op: 'if', condition: level === 0 ? { op: 'gt', args: [x, integer(1000)] } : nest(level - 1), then: integer(level), else: { noun: 'r', follow: [keys[level % count]!] } }])) }] })
		const handle = define(count, { p: { op: 'eq', args: [{ noun: 'r' }, { op: 'if', condition: nest(2), then: { noun: 'r' }, else: { record: Object.fromEntries(keys.map(key => [key, x])) } }] } })
		const result = analyzeExpressionBranches(handle, { samples: 0, limits: { maxWork: 1_000 } })
		if (!result.success)
			throw new Error('not analyzed')
		expect(result.branches)
			.toHaveLength(8)
		expect(vi.mocked(solveGoal).mock.calls.length)
			.toBeLessThanOrEqual(8 * 8)
	}, 30_000)
})
