import { computed, ref, type ComputedRef } from 'vue'

/**
 * 語意規格節點檢視裡可收合區塊的開合（`SpecSection.vue`）。使用者按過的選擇記在瀏覽器，以區塊的名稱為準：同一種區塊在每個節點上、
 * 每次打開頁面都照這個選擇；沒按過的區塊用呼叫端給的預設（最常看的展開）。同一個名稱的區塊共用一份狀態，一起開合。
 */
export const SPEC_SECTIONS_STORAGE_KEY = 'specdesk.workbench.specSections'

const chosen = ref<Readonly<Record<string, boolean>> | undefined>(undefined)

function load(): Readonly<Record<string, boolean>> {
	if (chosen.value) return chosen.value
	let stored: Record<string, boolean> = {}
	try {
		const raw: unknown = JSON.parse(globalThis.localStorage?.getItem(SPEC_SECTIONS_STORAGE_KEY) ?? '{}')
		if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
			stored = Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'))
		}
	}
	catch { /* storage unavailable or unreadable: use the defaults */ }
	chosen.value = stored
	return stored
}

export function useSpecSectionOpen(name: () => string, defaultOpen: () => boolean): { open: ComputedRef<boolean>, toggle: () => void } {
	const open = computed(() => load()[name()] ?? defaultOpen())
	function toggle(): void {
		const next = { ...load(), [name()]: !open.value }
		chosen.value = next
		try { globalThis.localStorage?.setItem(SPEC_SECTIONS_STORAGE_KEY, JSON.stringify(next)) }
		catch { /* storage unavailable: the choice lasts until the page reloads */ }
	}
	return { open, toggle }
}
