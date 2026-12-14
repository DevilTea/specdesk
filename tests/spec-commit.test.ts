import { computed, effectScope, nextTick, shallowRef } from 'vue'
import { describe, expect, it } from 'vitest'
import { useSpecCommit } from '../app/composables/useSpecCommit'

/**
 * 語意規格畫面上寫的 commit 和每一塊顯示的 commit 對齊（W-03i1；D84「畫面寫出讀的是哪個 commit」）。這裡用和畫面一樣的接法：頁面的大綱
 * 是一份讀取，每一塊（節點、關聯圖、矩陣）各自一份，只認最後一次讀取的結果（`useResource` 的規則）；頁面收到回報時重讀大綱，同一個
 * commit 只追一次（`spec.vue` 的 `onShownCommit`）。
 */

/** 和 `useResource` 一樣：只認最後一次讀取的結果。`reads` 是讀了幾次。 */
function resource<T>(fetcher: () => Promise<T>) {
	const data = shallowRef<T>()
	let sequence = 0
	let reads = 0
	async function refresh(): Promise<void> {
		const mine = ++sequence
		reads += 1
		const value = await fetcher()
		if (mine === sequence) data.value = value
	}
	return { data, refresh, reads: () => reads }
}
const settle = async (): Promise<void> => {
	for (let turn = 0; turn < 20; turn += 1) {
		await nextTick()
		await Promise.resolve()
	}
}
type Read = Readonly<{ gitCommit: string }>

/** 頁面：大綱的讀取，加上 `onShownCommit`。`head` 是來源現在的 commit。 */
function page(source: { head: string }) {
	const outline = resource<Read>(async () => ({ gitCommit: source.head }))
	const current = computed(() => outline.data.value)
	let chased: string | undefined
	function onShownCommit(gitCommit: string): void {
		if (!current.value || current.value.gitCommit === gitCommit || chased === gitCommit) return
		chased = gitCommit
		void outline.refresh()
	}
	return { outline, current, onShownCommit, expected: () => current.value?.gitCommit }
}

describe('the commit written on the spec screens and the commit each panel shows (W-03i1, D84)', () => {
	it('re-reads the outline when a panel shows a newer commit, and stops once both show it', async () => {
		const source = { head: 'C1' }
		const { outline, current, onShownCommit, expected } = page(source)
		await outline.refresh()
		const node = resource<Read>(async () => ({ gitCommit: source.head }))
		const scope = effectScope()
		scope.run(() => useSpecCommit(() => node.data.value, expected, node.refresh, onShownCommit))
		// 來源往前走了之後才打開節點：節點讀到 C2，頁面還寫著 C1。
		source.head = 'C2'
		await node.refresh()
		await settle()
		expect({ page: current.value?.gitCommit, node: node.data.value?.gitCommit }).toEqual({ page: 'C2', node: 'C2' })
		// 節點為了對齊多讀一次（它不知道是自己舊還是頁面舊），之後不再讀。
		expect(node.reads()).toBe(2)
		expect(outline.reads()).toBe(2)
		await settle()
		expect(node.reads()).toBe(2)
		scope.stop()
	})

	it('re-reads a panel whose read was served before the source moved and came back after the outline had caught up', async () => {
		const source = { head: 'C1' }
		const { outline, current, onShownCommit, expected } = page(source)
		await outline.refresh()
		// 關聯圖的第一次讀取在來源往前走之前就被服務了（C1），但很晚才回來。
		let release = (): void => {}
		let first = true
		const graph = resource<Read>(async () => {
			if (!first) return { gitCommit: source.head }
			first = false
			await new Promise<void>((resolve) => { release = resolve })
			return { gitCommit: 'C1' }
		})
		const node = resource<Read>(async () => ({ gitCommit: source.head }))
		const scope = effectScope()
		scope.run(() => {
			useSpecCommit(() => node.data.value, expected, node.refresh, onShownCommit)
			useSpecCommit(() => graph.data.value, expected, graph.refresh, onShownCommit)
		})
		void graph.refresh()
		source.head = 'C2'
		void node.refresh()
		await settle()
		// 節點讀到 C2，頁面跟上 C2；關聯圖還沒回來。
		expect(current.value?.gitCommit).toBe('C2')
		expect(graph.data.value).toBeUndefined()
		release()
		await settle()
		// 關聯圖回來的是 C1：它自己重讀，跟上頁面寫的 C2（頁面重讀大綱還是 C2，光靠頁面對不齊）。
		expect({ page: current.value?.gitCommit, node: node.data.value?.gitCommit, graph: graph.data.value?.gitCommit }).toEqual({ page: 'C2', node: 'C2', graph: 'C2' })
		scope.stop()
	})

	it('reads the outline once per move when one of two aligned panels sees the source move', async () => {
		const source = { head: 'C1' }
		const { outline, current, onShownCommit, expected } = page(source)
		await outline.refresh()
		const node = resource<Read>(async () => ({ gitCommit: source.head }))
		const graph = resource<Read>(async () => ({ gitCommit: source.head }))
		const scope = effectScope()
		scope.run(() => {
			useSpecCommit(() => node.data.value, expected, node.refresh, onShownCommit)
			useSpecCommit(() => graph.data.value, expected, graph.refresh, onShownCommit)
		})
		await node.refresh()
		await graph.refresh()
		await settle()
		expect([outline.reads(), node.reads(), graph.reads()]).toEqual([1, 1, 1])
		// 來源往前走了，關聯圖重讀（例如換了層數）：頁面重讀大綱一次，節點跟著重讀一次；節點還顯示 C1 的那一刻不會讓頁面再讀一次大綱。
		source.head = 'C2'
		await graph.refresh()
		await settle()
		expect({ page: current.value?.gitCommit, node: node.data.value?.gitCommit, graph: graph.data.value?.gitCommit }).toEqual({ page: 'C2', node: 'C2', graph: 'C2' })
		expect(outline.reads()).toBe(2)
		expect(node.reads()).toBe(2)
		scope.stop()
	})

	it('stops after one re-read of each side when they cannot be brought to the same commit', async () => {
		// 這一塊每次讀到的都是 C1（實際上不會發生，來源只往前走）：不會一直重讀下去。
		const source = { head: 'C2' }
		const { outline, current, onShownCommit, expected } = page(source)
		await outline.refresh()
		const stuck = resource<Read>(async () => ({ gitCommit: 'C1' }))
		const scope = effectScope()
		scope.run(() => useSpecCommit(() => stuck.data.value, expected, stuck.refresh, onShownCommit))
		await stuck.refresh()
		await settle()
		expect(current.value?.gitCommit).toBe('C2')
		expect(stuck.reads()).toBe(2)
		expect(outline.reads()).toBe(2)
		scope.stop()
	})

	it('does nothing while the panel shows the commit the page writes', async () => {
		const source = { head: 'C1' }
		const { outline, onShownCommit, expected } = page(source)
		await outline.refresh()
		const node = resource<Read>(async () => ({ gitCommit: source.head }))
		const scope = effectScope()
		scope.run(() => useSpecCommit(() => node.data.value, expected, node.refresh, onShownCommit))
		await node.refresh()
		await settle()
		expect(node.reads()).toBe(1)
		expect(outline.reads()).toBe(1)
		scope.stop()
	})
})
