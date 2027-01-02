<script setup lang="ts">
import { useI18n } from '#imports'
import { SPEC_KIND_ICONS, type SpecNodeKind } from '../../utils/spec-view'

/**
 * 大綱樹的一列（P1-26）：展開或收合的按鈕（有下一層時）和打開節點的連結。名稱是資料，只用插值顯示（`<bdi>`）。
 * 種類用圖示加上給讀屏的文字；目前打開的節點用 `aria-current` 標出來。
 *
 * 連結是普通的 `<a>`，不用 `ULink`：`ULink` 每次換網址都重算，詞彙表有上千列時點一個節點就會卡住。
 */
// `open` 預設是 `undefined`：Vue 會把沒給的 boolean prop 轉成 `false`，沒有下一層的列就會多出一個沒有作用的展開按鈕。
withDefaults(defineProps<{
	kind: SpecNodeKind
	nodeId: string
	title: string
	href: string
	current: boolean
	/** 有下一層時：目前是不是展開的；沒有下一層時不給。 */
	open?: boolean
	deleted?: boolean
	/** 名詞的 key 之類的補充（等寬字）。 */
	detail?: string
}>(), { open: undefined, detail: undefined })
const emit = defineEmits<{ toggle: [], open: [] }>()
const { t } = useI18n()

/** 一般的點擊在頁面裡換節點；開新分頁之類的點法交給瀏覽器（和 Vue Router 的連結相同）。 */
function onClick(event: MouseEvent): void {
	if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return
	event.preventDefault()
	emit('open')
}
</script>

<template>
  <div class="flex items-start gap-1">
    <button
      v-if="open !== undefined"
      type="button"
      class="inline-flex size-(--wb-target) shrink-0 items-center justify-center rounded-md text-dimmed hover:bg-elevated/50 hover:text-default focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      :aria-expanded="open"
      :aria-label="open ? t('spec.outline.collapse', { name: title || nodeId }) : t('spec.outline.expand', { name: title || nodeId })"
      :data-spec-outline-toggle="nodeId"
      @click="emit('toggle')"
    >
      <UIcon
        :name="open ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
        class="size-4"
        aria-hidden="true"
      />
    </button>
    <span
      v-else
      class="size-(--wb-target) shrink-0"
      aria-hidden="true"
    />
    <a
      :href="href"
      class="flex min-h-(--wb-target) min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-1.5 text-sm outline-primary/25 transition-colors hover:bg-elevated/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      :class="current ? 'bg-primary/10 font-medium text-highlighted' : 'text-default'"
      :aria-current="current ? 'true' : undefined"
      :data-spec-outline-node="nodeId"
      :data-spec-outline-kind="kind"
      @click="onClick"
    >
      <UIcon
        :name="SPEC_KIND_ICONS[kind]"
        class="mt-0.5 size-4 shrink-0"
        :class="current ? 'text-primary' : 'text-dimmed'"
        aria-hidden="true"
      />
      <span class="sr-only">{{ t(`spec.kind.${kind}`) }}</span>
      <span class="min-w-0 flex-1">
        <bdi
          v-if="title"
          class="line-clamp-2"
        >{{ title }}</bdi>
        <code
          v-else
          class="font-mono text-xs text-muted"
          translate="no"
        >{{ nodeId }}</code>
        <code
          v-if="detail"
          class="block truncate font-mono text-xs text-muted"
          translate="no"
        >{{ detail }}</code>
      </span>
      <UBadge
        v-if="deleted"
        color="neutral"
        variant="subtle"
        size="sm"
        icon="i-lucide-trash-2"
        :label="t('spec.deleted')"
      />
    </a>
  </div>
</template>
