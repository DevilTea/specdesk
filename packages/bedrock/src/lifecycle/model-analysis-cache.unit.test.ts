import { describe, expect, it, vi } from 'vitest'
import { defineLifecycle, findLifecycleStatesUnableToFinish, foldLifecycle, getLifecycleEnabledEventTable, hasLifecycleStateChangingTransition } from './index'
import * as engine from './model-engine'

// 同一個 definition、同樣的上限只列舉一次可達圖：用 spy 數 macrostep 求值的次數。
vi.mock('./model-engine', async (importOriginal) => {
	const original = await importOriginal<typeof import('./model-engine')>()
	return { ...original, evaluateTransition: vi.fn(original.evaluateTransition) }
})

describe('the reachable graph behind the analyses', () => {
	it('is listed once per definition and limits, and shared by every analysis', () => {
		const definition = defineLifecycle({
			kind: 'fsm',
			id: 'door',
			initial: 'shut',
			states: { shut: { on: { open: 'ajar', lock: 'locked' } }, ajar: { on: { close: 'shut' } }, locked: { on: { unlock: 'shut' } } },
		})
		if (!definition.valid)
			throw new Error('expected a valid model')
		const evaluations = vi.mocked(engine.evaluateTransition)
		evaluations.mockClear()
		const first = getLifecycleEnabledEventTable(definition)
		// 四條可達的轉換。
		expect(evaluations)
			.toHaveBeenCalledTimes(4)
		expect(getLifecycleEnabledEventTable(definition))
			.toEqual(first)
		expect(hasLifecycleStateChangingTransition(definition))
			.toEqual({ status: 'complete', found: true })
		expect(findLifecycleStatesUnableToFinish(definition, { events: ['open'] }).status)
			.toBe('complete')
		expect(foldLifecycle(definition, {}).status)
			.toBe('complete')
		expect(evaluations)
			.toHaveBeenCalledTimes(4)
		// 另一組上限另外列舉；上限用完的結果也只算一次。
		expect(getLifecycleEnabledEventTable(definition, { analysis: { maxTransitions: 2 } }))
			.toEqual({ status: 'incomplete', reason: 'transitions' })
		expect(evaluations)
			.toHaveBeenCalledTimes(6)
		expect(hasLifecycleStateChangingTransition(definition, { analysis: { maxTransitions: 2 } }))
			.toEqual({ status: 'incomplete', reason: 'transitions' })
		expect(evaluations)
			.toHaveBeenCalledTimes(6)
		expect(getLifecycleEnabledEventTable(definition, { analysis: { maxWork: 9_999_999 } }).status)
			.toBe('complete')
		expect(evaluations)
			.toHaveBeenCalledTimes(10)
	})
})
