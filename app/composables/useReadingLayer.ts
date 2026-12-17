import { computed, ref, type ComputedRef, type Ref } from 'vue'
import { useSpecMode } from './useSpecMode'

/**
 * 變更集頁一個區塊的分層（D449 (2)，和語意規格節點檢視共用閱讀模式和作者模式，D435 (2)）：
 * - 閱讀模式：第 1、2 層直接顯示，第 3 層按「看完整內容」才展開，第 4 層不顯示。
 * - 作者模式：全部顯示。
 * `full` 是第 3 層要不要顯示，`author` 是第 4 層要不要顯示。展開只記在這個區塊，換頁就收起來。
 */
export function useReadingLayer(): {
	reading: ComputedRef<boolean>
	expanded: Ref<boolean>
	full: ComputedRef<boolean>
	author: ComputedRef<boolean>
} {
	const { reading } = useSpecMode()
	const expanded = ref(false)
	return {
		reading,
		expanded,
		full: computed(() => !reading.value || expanded.value),
		author: computed(() => !reading.value),
	}
}
