<script setup lang="ts">
import { computed, useId } from 'vue'
import { diagramEdgeKey, type DiagramHighlight } from '../../utils/spec-structured'
import { shortLabel } from '../../utils/spec-view'
import { EDGE_LABEL_LINE, EDGE_LABEL_MAX, fitStateDiagram, STATE_NODE_HEIGHT, STATE_NODE_WIDTH, type DiagramState, type DiagramTransition } from '../../utils/state-diagram'

/**
 * 一張狀態圖（P1-26、W-03i2；11 §7.5）。圖是給眼睛看的輔助（`aria-hidden`）：同樣的狀態和轉換由用它的畫面另外用表格完整列出，鍵盤和讀屏
 * 讀表格。位置由 `fitStateDiagram` 算（太寬時改成由上到下），這裡只畫。名稱是資料，只當文字畫出來；由上到下排時分行寫（`lines`），太長的截短，完整的名稱在表格裡。
 */
const props = defineProps<{
	states: readonly DiagramState[]
	transitions: readonly DiagramTransition[]
	initial?: string
	/**
	 * 一個 Scenario 的路徑（11 §6〔共識：D435 (5)〕）：走過的狀態和轉換上色，轉換的標籤前面寫第幾步；不在路徑上的淡一點。圖照樣是輔助，
	 * 路徑由用它的畫面另外用文字列出。
	 */
	highlight?: DiagramHighlight
}>()
const layout = computed(() => fitStateDiagram(props.states, props.transitions, props.initial))
/** 箭頭的 marker 要有整頁唯一的 ID（一個節點可能有好幾張圖）。 */
const marker = `spec-state-arrow-${useId()}`
const steps = (edge: Readonly<{ source: string; target: string }>) => props.highlight?.edges.get(diagramEdgeKey(edge.source, edge.target))
const edgeClass = (edge: Readonly<{ source: string; target: string }>) => !props.highlight ? 'text-muted' : steps(edge) ? 'text-primary' : 'text-dimmed opacity-60'
const edgeLabel = (edge: Readonly<{ source: string; target: string; labels: readonly string[] }>) => {
	const numbers = steps(edge)
	return shortLabel(`${numbers ? `${numbers.join(', ')}. ` : ''}${edge.labels.join(', ')}`, EDGE_LABEL_MAX)
}
/** 分行寫的名稱（由上到下排時）：第幾步寫在第一行前面。 */
const edgeLines = (edge: Readonly<{ source: string; target: string; lines: readonly string[] }>) => {
	const numbers = steps(edge)
	return numbers ? [`${numbers.join(', ')}. ${edge.lines[0]}`, ...edge.lines.slice(1)] : edge.lines
}
const nodeClass = (node: Readonly<{ id: string; initial?: boolean }>) => {
	if (!props.highlight) return node.initial ? 'text-primary' : 'text-muted'
	return props.highlight.states.has(node.id) ? 'text-primary' : 'text-dimmed opacity-60'
}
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
      :data-spec-state-diagram-direction="layout.direction"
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
      <!-- 線先全部畫完，事件名稱再畫在上面：名稱的底色蓋住從字上穿過的線。 -->
      <path
        v-for="edge in layout.edges"
        :key="`line-${edge.key}`"
        :class="edgeClass(edge)"
        :d="edge.path"
        fill="none"
        stroke="currentColor"
        :stroke-width="steps(edge) ? 2.25 : 1.25"
        :marker-end="`url(#${marker})`"
        data-spec-state-edge-line
      />
      <g
        v-for="edge in layout.edges"
        :key="edge.key"
        :class="edgeClass(edge)"
        data-spec-state-edge
        :data-spec-state-edge-steps="steps(edge)?.join(',')"
      >
        <text
          :x="edge.labelX"
          :y="edge.labelY"
          :text-anchor="edge.labelAnchor"
          dominant-baseline="middle"
          font-size="11"
          class="text-default"
          fill="currentColor"
          stroke="var(--ui-bg)"
          stroke-width="4"
          paint-order="stroke"
        >
          <template v-if="edge.lines.length > 1">
            <tspan
              v-for="(line, index) in edgeLines(edge)"
              :key="index"
              :x="edge.labelX"
              :dy="index === 0 ? -((edge.lines.length - 1) * EDGE_LABEL_LINE) / 2 : EDGE_LABEL_LINE"
            >{{ line }}</tspan>
          </template>
          <template v-else>{{ edgeLabel(edge) }}</template>
        </text>
      </g>
      <g
        v-for="node in layout.nodes"
        :key="node.id"
        :transform="`translate(${node.x - STATE_NODE_WIDTH / 2} ${node.y - STATE_NODE_HEIGHT / 2})`"
        :class="nodeClass(node)"
        data-spec-state-node
        :data-spec-state-node-on-path="props.highlight?.states.has(node.id) ? 'true' : undefined"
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
