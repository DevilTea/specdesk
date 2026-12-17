<script setup lang="ts">
import type { DiffLine } from '../../utils/line-diff'
import { visibleSegments } from '../../utils/line-diff'

/**
 * 逐行的差異（`utils/line-diff.ts`）：加的、刪的和沒變的行，看不見的字元換成看得見的記號；收起的沒變的行（`folded`）是一行說明，用介面的語言寫。內容是資料，純文字顯示。
 */
defineProps<{ lines: readonly DiffLine[] }>()
</script>

<template>
  <pre
    class="max-h-96 overflow-auto rounded-md bg-elevated p-2 font-mono text-xs"
    translate="no"
  ><template
    v-for="(line, index) in lines"
    :key="index"
  ><span
    v-if="line.folded"
    class="block whitespace-pre-wrap text-dimmed italic"
    data-diff-line="folded"
    translate="yes"
  >{{ '  ' }}{{ line.text }}</span><span
    v-else
    class="block whitespace-pre-wrap"
    :class="line.kind === 'added' ? 'bg-success/15 text-success' : line.kind === 'removed' ? 'bg-error/15 text-error' : 'text-muted'"
    :data-diff-line="line.kind"
  >{{ line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  ' }}<template
    v-for="(segment, part) in visibleSegments(line.text)"
    :key="part"
  ><mark
    v-if="segment.invisible"
    class="rounded-sm bg-warning/30 px-0.5 text-warning"
    data-invisible-char
  >{{ segment.text }}</mark><template v-else>{{ segment.text }}</template></template></span></template></pre>
</template>
