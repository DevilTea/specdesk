import { effectScope, nextTick, shallowRef } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PENDING_REFRESH_LIMIT, PENDING_REFRESH_MS, useWhilePending } from '../app/composables/useWhilePending'

/** 畫面上還有檢查在背景算時自己重新讀（D499），算完就停；分頁在背景、離開畫面時不讀，也不會一直讀下去。 */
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
			await vi.advanceTimersByTimeAsync(PENDING_REFRESH_MS)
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
		page.visibilityState = 'visible'
		await wait(1)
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

	it('gives up after a while, and starts over for another node', async () => {
		const { refresh, wait, reads, key } = screen(10_000)
		refresh()
		await nextTick()
		await wait(PENDING_REFRESH_LIMIT + 5)
		expect(reads()).toBe(1 + PENDING_REFRESH_LIMIT)
		key.value = 'b'
		await nextTick()
		refresh()
		await nextTick()
		await wait(1)
		expect(reads()).toBe(3 + PENDING_REFRESH_LIMIT)
	})
})
