import { effectScope, nextTick, shallowRef } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PENDING_REFRESH_MAX_MS, PENDING_REFRESH_MS, useWhilePending } from '../app/composables/useWhilePending'

/** 畫面上還有檢查在背景算時自己重新讀（D499），一直讀到算完，越隔越久（D506）；分頁在背景、離開畫面時不讀。 */
const page = { visibilityState: 'visible' }
beforeEach(() => {
	vi.useFakeTimers()
	vi.stubGlobal('document', page)
	page.visibilityState = 'visible'
})
afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

function screen(pendingFor: number) {
	const data = shallowRef<Readonly<{ pending: boolean }>>()
	const key = shallowRef('a')
	let reads = 0
	const refresh = () => {
		reads += 1
		data.value = { pending: reads <= pendingFor }
	}
	const scope = effectScope()
	scope.run(() => useWhilePending(() => data.value, () => data.value?.pending === true, refresh, () => key.value))
	const wait = async (times: number) => {
		for (let turn = 0; turn < times; turn += 1) {
			await vi.advanceTimersByTimeAsync(PENDING_REFRESH_MAX_MS)
			await nextTick()
		}
	}
	return { data, key, refresh, scope, wait, reads: () => reads }
}

describe('reading again while checks run in the background (D499)', () => {
	it('reads until nothing is pending, and not after', async () => {
		const { refresh, wait, reads } = screen(3)
		refresh()
		await nextTick()
		await wait(10)
		expect(reads()).toBe(4)
	})

	it('does not read in a hidden tab or after the screen is gone', async () => {
		const { refresh, wait, reads, scope } = screen(100)
		refresh()
		await nextTick()
		page.visibilityState = 'hidden'
		await wait(3)
		expect(reads()).toBe(1)
		// 回到這一頁，不用等拉長的間隔。
		page.visibilityState = 'visible'
		await vi.advanceTimersByTimeAsync(PENDING_REFRESH_MS)
		expect(reads()).toBe(2)
		scope.stop()
		await wait(3)
		expect(reads()).toBe(2)
	})

	it('does not read when nothing on the screen waits for it any more by the time it is due', async () => {
		const data = shallowRef({})
		const pending = shallowRef(true)
		const refresh = vi.fn()
		const scope = effectScope()
		scope.run(() => useWhilePending(() => data.value, () => pending.value, refresh))
		await nextTick()
		// 等的時候載入了後面幾頁：重讀第一頁會把它們收回去。
		pending.value = false
		await nextTick()
		await vi.advanceTimersByTimeAsync(PENDING_REFRESH_MS * 3)
		expect(refresh).not.toHaveBeenCalled()
		scope.stop()
	})

	it('goes on for as long as it takes, ever more slowly, and starts over for another node (D506)', async () => {
		const { refresh, reads, key } = screen(10_000)
		refresh()
		await nextTick()
		const within = async (ms: number) => {
			const from = reads()
			await vi.advanceTimersByTimeAsync(ms)
			return reads() - from
		}
		expect(await within(PENDING_REFRESH_MS)).toBe(1)
		const first = await within(120_000)
		expect(first).toBeGreaterThan(8)
		expect(first).toBeLessThan(16)
		// 一小時之後還在讀，最久隔 30 秒。
		await within(3_600_000)
		expect(await within(PENDING_REFRESH_MAX_MS * 10)).toBe(10)
		key.value = 'b'
		await nextTick()
		expect(await within(PENDING_REFRESH_MS)).toBe(1)
	})

	it('starts from the shortest interval again when checks start again on the same screen', async () => {
		const pending = shallowRef(true)
		const refresh = vi.fn()
		const scope = effectScope()
		scope.run(() => useWhilePending(() => 1, () => pending.value, refresh))
		await vi.advanceTimersByTimeAsync(600_000)
		pending.value = false
		await nextTick()
		pending.value = true
		await nextTick()
		refresh.mockClear()
		await vi.advanceTimersByTimeAsync(PENDING_REFRESH_MS)
		expect(refresh).toHaveBeenCalledTimes(1)
		scope.stop()
	})

	it('tries again after a read that failed, which changes nothing on the screen', async () => {
		const refresh = vi.fn(async () => { throw new Error('offline') })
		const scope = effectScope()
		const unhandled = vi.fn()
		process.on('unhandledRejection', unhandled)
		scope.run(() => useWhilePending(() => 1, () => true, refresh))
		await vi.advanceTimersByTimeAsync(PENDING_REFRESH_MS * 4)
		expect(refresh.mock.calls.length).toBeGreaterThan(1)
		scope.stop()
		process.off('unhandledRejection', unhandled)
		expect(unhandled).not.toHaveBeenCalled()
	})
})
