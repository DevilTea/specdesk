import { describe, expect, it, vi } from 'vitest'
import { defineLifecycle, findLifecycleStatesUnableToFinish, foldLifecycle, getLifecycleEnabledEventTable, hasLifecycleStateChangingTransition, replayLifecycleEvents } from './index'
import * as engine from './model-engine'

// 用 spy 包住唯一的 macrostep 求值器：數求值的次數（同一個 definition、同樣的上限只列舉一次可達圖），以及讓它回傳已驗證的邊
// 不該有的結果（分析不能把內部的錯誤當成上限用完）。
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

function door() {
	const definition = defineLifecycle({
		kind: 'fsm',
		id: 'door',
		initial: 'shut',
		states: { shut: { on: { open: 'ajar' } }, ajar: { on: { close: 'shut' } } },
	})
	if (!definition.valid)
		throw new Error('expected a valid model')
	return definition
}

describe('internal failures of the analyses', () => {
	it('are thrown, never reported as an incomplete analysis', () => {
		const evaluations = vi.mocked(engine.evaluateTransition)
		const broken = new Error('engine broke')
		let definition = door()
		evaluations.mockImplementationOnce(() => {
			throw broken
		})
		expect(() => getLifecycleEnabledEventTable(definition))
			.toThrow(broken)
		definition = door()
		evaluations.mockImplementationOnce(() => {
			throw broken
		})
		expect(() => replayLifecycleEvents(definition, ['open']))
			.toThrow(broken)
	})

	it('reject a verified edge that no longer evaluates, or that leads outside the verified snapshots', () => {
		const evaluations = vi.mocked(engine.evaluateTransition)
		let definition = door()
		evaluations.mockReturnValueOnce({ status: 'unavailable' })
		expect(() => getLifecycleEnabledEventTable(definition))
			.toThrow(new Error('Previously verified edge failed.'))
		definition = door()
		evaluations.mockReturnValueOnce({ status: 'unavailable' })
		expect(() => replayLifecycleEvents(definition, ['open']))
			.toThrow(new Error('Previously verified edge failed.'))
		definition = door()
		evaluations.mockReturnValueOnce({ status: 'success', result: { transition: { source: { door: 'shut' }, event: 'open', target: { door: 'gone' } }, signals: [], trace: [] } })
		expect(() => getLifecycleEnabledEventTable(definition))
			.toThrow(new Error('Expected verified target snapshot.'))
	})
})
