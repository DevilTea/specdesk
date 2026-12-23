import { computed, shallowRef, watch, type Ref } from 'vue'
import type { TraceabilityRow } from '../../src/platform/semantic/traceability-view'
import type { SemanticTraceabilityView } from '../../src/server/projects/semantic-views'
import { useResource } from './useResource'
import { useWhilePending } from './useWhilePending'

type Page = Pick<SemanticTraceabilityView, 'gitCommit' | 'rows' | 'nextOffset' | 'checksPending'>

/** 載入後面幾頁的動作（`useAction()`）：一次一個，失敗時自己告訴人。 */
type Action = Readonly<{ pending: Readonly<Ref<boolean>>; run: (work: () => Promise<void>, fallback: string) => Promise<unknown> }>

/**
 * 追溯矩陣的分頁：第一頁和接在後面的幾頁。
 *
 * - 只顯示現在這個篩選讀到的；第一頁重新讀到、或換了篩選，就是新的一輪，從頭來，上一輪還沒回來的那一頁不接。
 * - 還有主張在檢查時自己重讀第一頁（`useWhilePending`，D499）。人要看後面幾頁時讓給人：正在載入、或載入過後面幾頁時不重讀，已經送出的重讀回來也丟掉，不然那幾頁會被收回去。
 */
export function useTraceabilityPages<View extends Page>(fetchPage: (feature: string | undefined, offset: number) => Promise<View>, feature: () => string | undefined, key: () => unknown, loadingMore: Action, errorMessage: string) {
	/** 第一頁，連同它是用哪個篩選讀的。 */
	const first = useResource(async () => {
		const read = feature()
		return { feature: read, view: await fetchPage(read, 0) }
	}, errorMessage)
	watch(feature, () => { void first.refresh() })
	/** 重新讀取時 `useResource` 會留著上一份：只顯示現在這個篩選讀到的。 */
	const loaded = computed(() => first.data.value !== undefined && first.data.value.feature === feature() ? first.data.value : undefined)

	const extra = shallowRef<readonly TraceabilityRow[]>([])
	const nextOffset = shallowRef<number>()
	let round = 0
	watch([first.data, feature], () => {
		round += 1
		extra.value = []
		nextOffset.value = loaded.value?.view.nextOffset
	})
	async function more(): Promise<void> {
		const base = loaded.value
		const offset = nextOffset.value
		if (!base || offset === undefined) return
		const mine = round
		await loadingMore.run(async () => {
			const page = await fetchPage(base.feature, offset)
			if (mine !== round) return
			// 每一頁都是重新讀一次來源：來源在兩頁之間往前走了，列會重複或漏掉，所以整份從第一頁重讀。
			if (page.gitCommit !== base.view.gitCommit) return first.refresh()
			extra.value = [...extra.value, ...page.rows]
			nextOffset.value = page.nextOffset
		}, errorMessage)
	}

	// 別的重讀（換了 commit、按了重試）還沒回來時不插隊：這一次可能會丟掉，不能連那一次的結果一起蓋掉。
	const readAgain = () => { if (!first.loading.value) void first.refreshUnless(browsing) }
	const browsing = () => loadingMore.pending.value || extra.value.length > 0
	useWhilePending(() => first.data.value, () => !browsing() && loaded.value?.view.checksPending === true, readAgain, key)

	return { first, view: computed(() => loaded.value?.view), rows: computed(() => [...(loaded.value?.view.rows ?? []), ...extra.value]), nextOffset, more }
}
