<script setup lang="ts">
/**
 * A full-width Workbench page (Overview aside): one dashboard panel whose `main` landmark
 * scrolls inside the panel, never the document. An optional `toolbar` slot sits above it, for
 * an area's own sub-navigation (the Workspace pages).
 *
 * UDashboardPanel 的 `header` slot 直接放進直向的 flex 容器，沒有自己的外框。toolbar 包在一個不伸縮的橫向容器裡，
 * 只佔自己內容的高度；不然 toolbar 裡的 `flex-1`（本來是要撐滿寬度）會在直向上跟 body 平分高度，分頁列和內容被推到
 * 畫面中間。
 */
defineProps<{ id: string; title?: string }>()
</script>

<template>
  <UDashboardPanel
    :id="id"
    :ui="{ root: 'min-h-0 min-w-0', body: 'gap-0 p-0 sm:p-0 overflow-hidden' }"
  >
    <template
      v-if="$slots.toolbar"
      #header
    >
      <div
        class="flex min-w-0 shrink-0 items-center"
        data-workbench-toolbar
      >
        <slot name="toolbar" />
      </div>
    </template>
    <template #body>
      <main
        id="main"
        data-landmark="main"
        tabindex="-1"
        class="flex min-h-0 flex-1 flex-col overflow-hidden"
        :aria-label="title"
      >
        <slot />
      </main>
    </template>
  </UDashboardPanel>
</template>
