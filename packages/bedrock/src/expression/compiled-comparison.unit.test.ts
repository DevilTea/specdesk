// 編譯過的求值器（compiled.ts）的隨機對照：精確的一種和原本的求值器逐一比；三值的一種換成每一種可能值比，另外和照 docs/rfc/domains/17-state-model.md §1.5 獨立寫的一份比。種子固定；另外用沒用過的種子跑大量的一批時設 `COMPILED_SEEDS`。
import process from 'node:process'
import { describe, expect, it, vi } from 'vitest'
import { compareExact, compareLimits, compareUncertain, createTally, FOLLOWED_RECORDS } from '../../tests/expression/oracles/compiled-evaluations'
import { randomOf } from '../../tests/expression/oracles/optional-values'
import { condition, definition, threeValued, threeValuedInputs, written } from '../../tests/expression/oracles/three-values'
import { compileUncertainExpressionEvaluation, defineExpression, UNKNOWN_VALUE } from './index'

const [from, wanted] = (process.env.COMPILED_SEEDS ?? '1:').split(':')
const seeds = (usual: number): readonly number[] => Array.from({ length: Number(wanted) || usual }, (_, index) => Number(from) + index)
// 隨機比對算得多，CI 的機器上會超過預設的 5 秒。
vi.setConfig({ testTimeout: wanted ? 600_000 : 60_000 })

/** 產生器至少要各產生一次的寫法。 */
const PARTS = [
	...['add', 'sub', 'mul', 'div', 'round', 'min', 'max', 'if', 'coalesce', 'foldCase', 'sum', 'count of a list', 'count of a set', 'collect first', 'collect list', 'concat', 'union', 'intersect', 'difference', 'unionOver', 'intersectOver', 'map', 'edit'],
	...['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'all', 'any', 'not', 'isPresent', 'matches', 'contains', 'subset', 'isEmpty', 'forall', 'exists'],
	...['noun', 'formula', 'predicate', 'field', 'position', 'record', 'absent', 'follow', 'where', 'orderBy', 'limit', 'assume', 'sourceOnly', 'run noun', 'run predicate'],
	...['boolean', 'integer', 'decimal', 'money', 'enum', 'text', 'duration', 'instant', 'set'].map(type => `literal ${type}`),
	...['down', 'up', 'floor', 'ceiling', 'half-up', 'half-even'].map(mode => `rounding ${mode}`),
]
/** 至少要各遇到一次的結果。 */
const RESULTS = [
	...['value', 'VALUE_ABSENT', 'DIVISION_BY_ZERO', 'RESULT_OUT_OF_RANGE', 'ORDER_TIED', 'EVALUATION_LIMIT'].map(kind => `item ${kind}`),
	...['holds', 'violated', 'unmet', 'failed VALUE_ABSENT', 'discarded INPUT_OUT_OF_RANGE', 'discarded INPUT_INVALID'].map(kind => `property ${kind}`),
	...['INPUT_MISSING', 'INPUT_INVALID', 'INPUT_OUT_OF_RANGE', 'INPUT_UNEXPECTED'].map(code => `result ${code}`),
	...['inputs', 'limit', 'unsupported'].map(reason => `fallback ${reason}`),
]

function report(counts: ReadonlyMap<string, number>): void {
	if (wanted)
		process.stdout.write(`${JSON.stringify(Object.fromEntries([...counts].sort(([a], [b]) => a < b ? -1 : 1)))}\n`)
}

describe('compiled evaluation compared with the interpreter', () => {
	it('gives the same results, with the same reasons', () => {
		const tally = createTally()
		for (const seed of seeds(60))
			compareExact(tally, seed, 12)
		report(tally.counts)
		expect(tally.problems.slice(0, 3))
			.toEqual([])
		expect([...PARTS, ...RESULTS].filter(part => !tally.counts.has(part)))
			.toEqual([])
	})

	it('stops at the same limits, however little work is left', () => {
		const tally = createTally()
		for (const seed of seeds(60))
			compareLimits(tally, seed, 1)
		report(tally.counts)
		expect(tally.problems.slice(0, 3))
			.toEqual([])
		for (const [kind, least] of [['fallback limit', 200], ['work compared', 200], ['item EVALUATION_LIMIT', 50], ['property failed EVALUATION_LIMIT', 10]] as const) {
			expect(tally.counts.get(kind) ?? 0, kind)
				.toBeGreaterThan(least)
		}
	})

	it('knows a result only when every value the unknown ones can have gives it', () => {
		const tally = createTally()
		for (const seed of seeds(40))
			compareUncertain(tally, seed, 4)
		report(tally.counts)
		expect(tally.problems.slice(0, 3))
			.toEqual([])
		expect(tally.counts.get('known'))
			.toBeGreaterThan(100)
		expect(tally.counts.get('unknown, and it depends'))
			.toBeGreaterThan(20)
		for (const kind of ['followUp known', 'followUp outside']) {
			expect(tally.counts.get(kind), kind)
				.toBeGreaterThan(20)
		}
	})
})

describe('records with sets, read through refs and with layers left out', () => {
	it('gives the same results as the interpreter, also at the limits and with unknown values', () => {
		const tally = createTally()
		for (const seed of seeds(16)) {
			compareExact(tally, seed, 6, FOLLOWED_RECORDS)
			compareUncertain(tally, seed, 4, FOLLOWED_RECORDS)
		}
		for (const seed of seeds(6))
			compareLimits(tally, seed, 1, FOLLOWED_RECORDS)
		report(tally.counts)
		expect(tally.problems.slice(0, 3))
			.toEqual([])
		for (const kind of ['item value', 'item VALUE_ABSENT', 'property holds', 'property violated', 'known', 'unknown, and it depends', 'fallback limit']) {
			expect(tally.counts.get(kind) ?? 0, kind)
				.toBeGreaterThan(20)
		}
	})
})

describe('three values compared with an independent reference', () => {
	it('reads from the left, stops when decided, and needs every item', () => {
		const counts = new Map<string, number>()
		for (const seed of seeds(1500)) {
			const random = randomOf(seed)
			const predicate = condition(random, 3)
			const defined = defineExpression(definition(predicate))
			if (!defined.valid)
				throw new Error(`${seed} ${JSON.stringify(defined.diagnostics)}`)
			const evaluate = compileUncertainExpressionEvaluation(defined.data)
			for (let index = 0; index < 12; index++) {
				const inputs = threeValuedInputs(random, index % 3 === 0 ? 0 : 25)
				const want = threeValued(predicate, inputs)
				const result = evaluate(written(inputs, UNKNOWN_VALUE))
				if (!result.success)
					throw new Error(`${seed} ${JSON.stringify(result)}`)
				const item = result.predicates.ask!
				counts.set(String(want), (counts.get(String(want)) ?? 0) + 1)
				if ((item.status === 'value' ? item.value : item.status) !== want) {
					expect(item, `${seed} ${JSON.stringify({ predicate, inputs })}`)
						.toEqual(want)
				}
			}
		}
		report(counts)
		for (const kind of ['true', 'false', 'unknown', 'failed']) {
			expect(counts.get(kind), kind)
				.toBeGreaterThan(500)
		}
	})
})
