<script setup lang="ts">
import { computed, useId } from 'vue'
import { shortLabel } from '../../utils/spec-view'
import { EDGE_LABEL_MAX, stateDiagramLayout, STATE_NODE_HEIGHT, STATE_NODE_WIDTH, type DiagramState, type DiagramTransition } from '../../utils/state-diagram'

/**
 * 一張狀態圖（P1-26、W-03i2；11 §7.5）。圖是給眼睛看的輔助（`aria-hidden`）：同樣的狀態和轉換由用它的畫面另外用表格完整列出，鍵盤和讀屏
 * 讀表格。位置由 `stateDiagramLayout` 算，這裡只畫。名稱是資料，只當文字畫出來；太長的截短，完整的名稱在表格裡。
 */
const props = defineProps<{
	states: readonly DiagramState[]
	transitions: readonly DiagramTransition[]
	initial?: string
}>()
const layout = computed(() => stateDiagramLayout(props.states, props.transitions, props.initial))
/** 箭頭的 marker 要有整頁唯一的 ID（一個節點可能有好幾張圖）。 */
const marker = `spec-state-arrow-${useId()}`
</script>

<template>
  <div class="overflow-x-auto rounded-lg border border-default">
    <svg
      :viewBox="`0 0 ${layout.width} ${layout.height}`"
      :width="layout.width"
      :height="layout.height"
      class="mx-auto block"
      aria-hidden="true"
      data-spec-state-diagram
    >
      <defs>
        <marker
          :id="marker"
          viewBox="0 0 10 10"
          refX="9"
          refY="5"
          markerWidth="7"
          markerHeight="7"
          orient="auto-start-reverse"
        >
          <path
            d="M 0 0 L 10 5 L 0 10 z"
            fill="context-stroke"
          />
        </marker>
      </defs>
      <line
        v-if="layout.start"
        :x1="layout.start.x1"
        :y1="layout.start.y1"
        :x2="layout.start.x2"
        :y2="layout.start.y2"
        class="text-muted"
        stroke="currentColor"
        stroke-width="1.5"
        :marker-end="`url(#${marker})`"
        data-spec-state-start
      />
      <g
        v-for="edge in layout.edges"
        :key="edge.key"
        class="text-muted"
        data-spec-state-edge
      >
        <path
          :d="edge.path"
          fill="none"
          stroke="currentColor"
          stroke-width="1.25"
          :marker-end="`url(#${marker})`"
        />
        <text
          :x="edge.labelX"
          :y="edge.labelY"
          :text-anchor="edge.labelAnchor"
          dominant-baseline="middle"
          font-size="11"
          class="text-default"
          fill="currentColor"
          stroke="var(--ui-bg)"
          stroke-width="3"
          paint-order="stroke"
        >{{ shortLabel(edge.labels.join(', '), EDGE_LABEL_MAX) }}</text>
      </g>
      <g
        v-for="node in layout.nodes"
        :key="node.id"
        :transform="`translate(${node.x - STATE_NODE_WIDTH / 2} ${node.y - STATE_NODE_HEIGHT / 2})`"
        :class="node.initial ? 'text-primary' : 'text-muted'"
        data-spec-state-node
      >
        <rect
          :width="STATE_NODE_WIDTH"
          :height="STATE_NODE_HEIGHT"
          rx="8"
          fill="var(--ui-bg)"
          stroke="currentColor"
          stroke-width="1.5"
        />
        <rect
          v-if="node.final"
          x="3"
          y="3"
          :width="STATE_NODE_WIDTH - 6"
          :height="STATE_NODE_HEIGHT - 6"
          rx="6"
          fill="none"
          stroke="currentColor"
          stroke-width="1"
        />
        <text
          :x="STATE_NODE_WIDTH / 2"
          :y="STATE_NODE_HEIGHT / 2"
          text-anchor="middle"
          dominant-baseline="middle"
          font-size="12"
          class="text-default"
          fill="currentColor"
        >{{ shortLabel(node.label, 16) }}</text>
      </g>
    </svg>
  </div>
</template>
