import { effectScope, nextTick, shallowRef } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TraceabilityRow } from '../src/platform/semantic/traceability-view'
import { useTraceabilityPages } from '../app/composables/useTraceabilityPages'
import { PENDING_REFRESH_MS } from '../app/composables/useWhilePending'

/** `useAction()` 的替身（真的那個要 Nuxt 的提示）：進行中標起來，失敗時吞掉。 */
function action() {
	const pending = shallowRef(false)
	return { pending, run: async (work: () => Promise<void>) => {
		pending.value = true
		try { await work() }
		catch { /* 真的那個顯示提示 */ }
		finally { pending.value = false }
	} }
}

/** 追溯矩陣的「載入更多」和自動重讀（D499）：人要看的那一頁不能因為剛好在重讀而不見，不管誰先回來。 */
beforeEach(() => {
	vi.useFakeTimers()
	vi.stubGlobal('document', { visibilityState: 'visible' })
})
afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

type View = Readonly<{ gitCommit: string; rows: readonly TraceabilityRow[]; nextOffset?: number; checksPending?: true }>
const row = (id: string) => ({ rule: { id } }) as unknown as TraceabilityRow

async function screen() {
	const asked: { offset: number; answer: (view: View) => void; fail: () => void }[] = []
	const feature = shallowRef<string>()
	const scope = effectScope()
	const pages = scope.run(() => useTraceabilityPages<View>((_, offset) => new Promise((resolve, reject) => { asked.push({ offset, answer: resolve, fail: () => reject(new Error('away')) }) }), () => feature.value, () => feature.value, action(), 'failed'))!
	const settle = async () => {
		await vi.advanceTimersByTimeAsync(0)
		await nextTick()
	}
	/** 回答最早還沒回答、從 `offset` 開始的那一次。 */
	const take = (offset: number) => asked.splice(asked.findIndex(item => item.offset === offset), 1)[0]!
	const firstPage = async (id = 'a') => {
		take(0).answer({ gitCommit: 'c', rows: [row(id)], nextOffset: 1, checksPending: true })
		await settle()
	}
	const nextPage = async () => {
		take(1).answer({ gitCommit: 'c', rows: [row('b')] })
		await settle()
	}
	const due = () => vi.advanceTimersByTimeAsync(PENDING_REFRESH_MS)
	void pages.first.refresh()
	await firstPage()
	return { pages, asked, take, firstPage, nextPage, due, settle, stop: () => scope.stop(), rows: () => pages.rows.value.map(item => item.rule.id) }
}

describe('loading more of the matrix while it reads itself again (D499)', () => {
	it('reads the first page again while checks run, and not once later pages are shown', async () => {
		const { pages, asked, firstPage, nextPage, due, rows, stop } = await screen()
		await due()
		await firstPage('a2')
		expect(rows()).toEqual(['a2'])
		void pages.more()
		await nextPage()
		await due()
		expect([asked.length, rows()]).toEqual([0, ['a2', 'b']])
		stop()
	})

	it('does not read again while the next page is on its way', async () => {
		const { pages, asked, nextPage, due, rows, stop } = await screen()
		void pages.more()
		await due()
		expect(asked.map(item => item.offset)).toEqual([1])
		await nextPage()
		expect(rows()).toEqual(['a', 'b'])
		stop()
	})

	it.each(['the first page', 'the next page'])('keeps the next page when it was asked for while the first was being read again (%s comes back first)', async (order) => {
		const { pages, firstPage, nextPage, due, rows, stop } = await screen()
		await due()
		void pages.more()
		for (const answer of order === 'the first page' ? [() => firstPage('a2'), nextPage] : [nextPage, () => firstPage('a2')]) await answer()
		expect(rows()).toEqual(['a', 'b'])
		stop()
	})

	it('reads itself again after the next page failed, and never drops a read someone asked for', async () => {
		const { pages, asked, take, firstPage, nextPage, due, settle, rows, stop } = await screen()
		void pages.more()
		take(1).fail()
		await settle()
		await due()
		expect(asked.map(item => item.offset)).toEqual([0])
		await firstPage('a2')
		// 人（或頁面換了 commit）要的重讀還沒回來：自己的那一次不插隊。
		void pages.first.refresh()
		await due()
		expect(asked).toHaveLength(1)
		void pages.more()
		await firstPage('a3')
		expect(rows()).toEqual(['a3'])
		await nextPage()
		expect(rows()).toEqual(['a3'])
		stop()
	})
})
