<script setup lang="ts">
import { useId } from 'vue'
import { useSpecSectionOpen } from '../../composables/useSpecSections'

/**
 * 節點檢視裡一個可收合的區塊。標題是按鈕（`aria-expanded`），收起時內容只是不顯示（`v-show`）：裡面的元件照樣掛著、照樣讀資料，
 * 展開時不用重讀。預設展開與否由呼叫端決定（最常看的展開）；使用者按過之後照他的選擇（`useSpecSectionOpen`）。
 *
 * `summary` slot 放在標題旁邊，收起時也看得到，放這個區塊的結論或筆數，收起來的區塊也不會藏住問題。
 */
const props = withDefaults(defineProps<{
	/** 區塊的種類，記開合用；同一種區塊在每個節點上共用（不放節點 ID）。 */
	name: string
	title?: string
	defaultOpen?: boolean
	/** 標題的層級：節點檢視裡的區塊是 h4。 */
	level?: 4 | 5
	/** 內容的間距（原本區塊上的 `space-y-*`）。 */
	bodyClass?: string
}>(), { title: '', defaultOpen: true, level: 4, bodyClass: 'space-y-2' })

const { open, toggle } = useSpecSectionOpen(() => props.name, () => props.defaultOpen)
const bodyId = `spec-section-${useId()}`
</script>

<template>
  <section
    class="space-y-2"
    :data-spec-section="props.name"
    :data-spec-section-open="open ? 'true' : 'false'"
  >
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <component
        :is="`h${props.level}`"
        class="text-sm font-medium text-highlighted"
      >
        <button
          type="button"
          class="-ms-1 flex min-h-(--wb-target) items-center gap-1 rounded-sm px-1 text-start hover:bg-elevated/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          :aria-expanded="open"
          :aria-controls="bodyId"
          data-spec-section-toggle
          @click="toggle"
        >
          <UIcon
            name="i-lucide-chevron-right"
            class="size-4 shrink-0 text-dimmed transition-transform duration-150 motion-reduce:transition-none"
            :class="open ? 'rotate-90' : ''"
            aria-hidden="true"
          />
          <span>
            <slot name="title">{{ props.title }}</slot>
          </span>
        </button>
      </component>
      <div
        v-if="$slots.summary"
        class="text-xs text-muted"
        data-spec-section-summary
      >
        <slot name="summary" />
      </div>
    </div>
    <div
      v-show="open"
      :id="bodyId"
      :class="props.bodyClass"
    >
      <slot />
    </div>
  </section>
</template>
