<script setup lang="ts">
import { useI18n } from '#imports'

/**
 * 導覽列開頭的平台標誌（P0-18）：一個 specdesk 服務管理多個專案（D117），所以它只代表平台本身，連到專案清單；
 * 專案在麵包屑和頁面裡選，不在這裡切換。
 */
const { t } = useI18n()
</script>

<template>
  <ULink
    to="/"
    class="inline-flex min-h-(--wb-target) items-center gap-2 rounded-md px-1.5 text-sm font-semibold text-highlighted pointer-coarse:min-h-11 pointer-coarse:min-w-11"
    :aria-label="t('nav.projects')"
    data-platform-mark
  >
    <!-- The favicon mark keeps its near-black square; the hairline keeps it visible on dark chrome. -->
    <svg
      viewBox="0 0 32 32"
      class="size-5 shrink-0 rounded-[0.275rem] ring-1 ring-(--ui-border-accented)"
      aria-hidden="true"
    >
      <rect
        width="32"
        height="32"
        rx="7"
        fill="#171717"
      />
      <path
        d="M8 10h16v4H8zm0 8h10v4H8z"
        fill="#a78bfa"
      />
    </svg>
    <span class="hidden sm:inline">{{ t('app.title') }}</span>
  </ULink>
</template>
