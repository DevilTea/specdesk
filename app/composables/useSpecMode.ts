import { computed, ref, type ComputedRef } from 'vue'

/**
 * 語意規格節點檢視的閱讀模式和作者模式（11 §6「節點檢視的分層和兩種模式」〔共識：D435〕〔推得：D439 (1)〕）。模式只有一個，所有節點共用，
 * 記在瀏覽器的 `localStorage`，不進伺服器；第一次打開（沒有記過、讀不到）是閱讀模式。
 * - 閱讀模式：第 1、2 層（一句話、一個例子），第 3 層（完整內容）按了才展開，第 4 層（檢查結果和作者用的資訊）不顯示。
 * - 作者模式：全部顯示，和原本的節點檢視相同。
 */
export const SPEC_MODE_STORAGE_KEY = 'specdesk.workbench.specMode'

export type SpecMode = 'reading' | 'author'

const chosen = ref<SpecMode | undefined>(undefined)

function load(): SpecMode {
	if (chosen.value) return chosen.value
	let stored: SpecMode = 'reading'
	try {
		if (globalThis.localStorage?.getItem(SPEC_MODE_STORAGE_KEY) === 'author') stored = 'author'
	}
	catch { /* storage unavailable: reading mode */ }
	chosen.value = stored
	return stored
}

export function useSpecMode(): { mode: ComputedRef<SpecMode>, reading: ComputedRef<boolean>, setMode: (mode: SpecMode) => void } {
	const mode = computed(() => chosen.value ?? load())
	function setMode(next: SpecMode): void {
		chosen.value = next
		try { globalThis.localStorage?.setItem(SPEC_MODE_STORAGE_KEY, next) }
		catch { /* storage unavailable: the choice lasts until the page reloads */ }
	}
	return { mode, reading: computed(() => mode.value === 'reading'), setMode }
}
