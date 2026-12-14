<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { navigateTo, useI18n } from '#imports'
import type { RelationEdge } from '../../../src/platform/semantic/local-relations'
import type { SemanticRelationsView } from '../../../src/server/projects/semantic-views'
import WbLoadError from '../workbench/WbLoadError.vue'
import { useProject } from '../../composables/useProject'
import { useResource } from '../../composables/useResource'
import { useSpecCommit } from '../../composables/useSpecCommit'
import { relationLayout, relationNodeKind, relationPairs, RELATION_GRAPH_HEIGHT, RELATION_GRAPH_WIDTH, RELATION_KIND_ICONS, shortLabel, type OutlineName, type SpecSource } from '../../utils/spec-view'

/**
 * 局部關聯圖（P1-26；11 §6〔共識：D142〕）：以一個節點為中心，一到兩層，和 Impact 共用伺服器的衍生索引；不做全域的圖。
 *
 * 圖是給眼睛看的輔助（`aria-hidden`，點節點會打開它）；同樣的內容在下面的清單裡完整列出，鍵盤和讀屏用清單。同一對節點之間的關係畫成
 * 一條線。節點太多時伺服器只給最近的那些（`truncated`），畫面寫出來。名稱先用伺服器給的，Rule 沒有 title，用大綱裡的 statement。
 *
 * 圖上不只有語意規格的節點：引用到的別的資源（fixture 這些）和不存在的目標也列出來（11 §6「牽動哪些資源」）。那兩種在這個畫面打不開，
 * 所以不做成連結，寫出它是什麼（別的資源寫種類的代碼，不存在的寫 ID）。
 */
const props = defineProps<{
	source: SpecSource
	nodeId: string
	names: ReadonlyMap<string, OutlineName>
	/** 頁面上寫的 commit（大綱那一次讀的）；和這裡顯示的不一樣時重讀（`useSpecCommit`）。 */
	commit?: string
	linkTo: (id: string) => RouteLocationRaw
}>()
const emit = defineEmits<{ commit: [gitCommit: string] }>()
const { t, te } = useI18n()
const context = useProject()

/** 圖上最多放幾個節點：再多標籤就疊在一起了。 */
const NODE_LIMIT = 30
const depth = shallowRef<1 | 2>(1)
const read = useResource(
	() => $fetch<SemanticRelationsView>(context.api(`/semantic/relations/${encodeURIComponent(props.nodeId)}`), { query: { ...props.source, depth: depth.value, limit: NODE_LIMIT }, cache: 'no-store' }),
	t('spec.relations.loadError'),
)
onMounted(() => { void read.refresh() })
watch(() => [props.nodeId, depth.value], () => { void read.refresh() })

const view = computed(() => read.data.value?.center === props.nodeId && read.data.value.depth === depth.value ? read.data.value : undefined)
/** 讀取失敗，而且沒有正在重讀（換節點時上一個節點的錯誤不留在畫面上）。 */
const failed = computed(() => read.error.value !== undefined && !read.loading.value)
useSpecCommit(() => view.value, () => props.commit, read.refresh, commit => emit('commit', commit))
const titleOf = (id: string): string => view.value?.nodes.find(node => node.id === id)?.title || props.names.get(id)?.title || ''
const nodes = computed(() => (view.value?.nodes ?? []).map((node) => {
	const kind = relationNodeKind(node)
	// 語意規格的節點才打得開；別的資源和不存在的目標只列出來。
	return { ...node, kind, resourceKind: node.kind, title: titleOf(node.id), opens: kind !== 'other' && kind !== 'missing' }
}))
const others = computed(() => nodes.value.filter(node => node.id !== props.nodeId))
const points = computed(() => view.value ? relationLayout(view.value.center, view.value.nodes, view.value.edges) : new Map())
const pairs = computed(() => relationPairs(view.value?.edges ?? []).filter(pair => points.value.has(pair.a) && points.value.has(pair.b)))

const relationLabel = (edge: RelationEdge): string => {
	const key = `spec.relations.names.${edge.relation.replaceAll('.', '_')}`
	return te(key) ? t(key) : t('spec.relations.names.other')
}
const open = (id: string): void => { void navigateTo(props.linkTo(id)) }
</script>

<template>
  <section
    class="space-y-3"
    aria-labelledby="spec-relations-heading"
    data-spec-relations
  >
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div class="space-y-1">
        <h4
          id="spec-relations-heading"
          class="text-sm font-medium text-highlighted"
        >
          {{ t('spec.relations.title') }}
        </h4>
        <p class="text-xs text-muted">
          {{ t('spec.relations.subtitle') }}
        </p>
      </div>
      <div
        class="flex gap-1"
        role="group"
        :aria-label="t('spec.relations.depth.label')"
      >
        <UButton
          v-for="value in ([1, 2] as const)"
          :key="value"
          size="sm"
          color="neutral"
          :variant="depth === value ? 'solid' : 'outline'"
          :aria-pressed="depth === value"
          :label="t(`spec.relations.depth.${value}`)"
          :data-spec-relations-depth="value"
          @click="depth = value"
        />
      </div>
    </div>

    <WbLoadError
      v-if="failed && read.error.value"
      :title="t('spec.relations.loadError')"
      :error="read.error.value"
      @retry="read.refresh()"
    />
    <p
      v-else-if="!view"
      class="text-sm text-muted"
      role="status"
    >
      {{ t('common.loading') }}
    </p>

    <template v-if="view && !failed">
      <p
        v-if="others.length === 0"
        class="rounded-lg border border-default p-4 text-sm text-muted"
        data-spec-relations-empty
      >
        {{ t('spec.relations.empty') }}
      </p>
      <template v-else>
        <div class="overflow-x-auto rounded-lg border border-default">
          <svg
            :viewBox="`0 0 ${RELATION_GRAPH_WIDTH} ${RELATION_GRAPH_HEIGHT}`"
            :width="RELATION_GRAPH_WIDTH"
            :height="RELATION_GRAPH_HEIGHT"
            class="mx-auto block"
            aria-hidden="true"
            data-spec-relations-graph
          >
            <line
              v-for="pair in pairs"
              :key="pair.key"
              :x1="points.get(pair.a)!.x"
              :y1="points.get(pair.a)!.y"
              :x2="points.get(pair.b)!.x"
              :y2="points.get(pair.b)!.y"
              class="text-dimmed"
              stroke="currentColor"
              stroke-width="1"
              data-spec-relations-line
            />
            <g
              v-for="node in nodes"
              :key="node.id"
              :transform="`translate(${points.get(node.id)?.x ?? 0} ${points.get(node.id)?.y ?? 0})`"
              :class="[node.id === props.nodeId ? 'text-primary' : node.missing ? 'text-warning' : 'text-muted', node.opens ? 'cursor-pointer' : '']"
              :data-spec-relations-point="node.id"
              @click="node.opens && open(node.id)"
            >
              <circle
                :r="node.id === props.nodeId ? 9 : 6"
                fill="currentColor"
              />
              <text
                y="22"
                text-anchor="middle"
                font-size="12"
                class="text-default"
                fill="currentColor"
              >{{ shortLabel(node.title || t(`spec.kind.${node.kind}`)) }}</text>
            </g>
          </svg>
        </div>
        <p
          v-if="view.truncated"
          class="text-xs text-muted"
          data-spec-relations-truncated
        >
          {{ t('spec.relations.truncated', { n: nodes.length }) }}
        </p>

        <ul
          class="divide-y divide-default rounded-lg border border-default"
          :aria-label="t('spec.relations.list')"
          data-spec-relations-list
        >
          <li
            v-for="node in others"
            :key="node.id"
            class="flex flex-wrap items-start gap-x-3 gap-y-1 px-3 py-2 text-sm"
            :data-spec-relations-node="node.id"
            :data-spec-relations-distance="node.distance"
          >
            <ULink
              v-if="node.opens"
              :to="props.linkTo(node.id)"
              class="flex min-w-0 flex-1 items-start gap-2 text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              data-spec-relations-link
            >
              <UIcon
                :name="RELATION_KIND_ICONS[node.kind]"
                class="mt-0.5 size-4 shrink-0 text-dimmed"
                aria-hidden="true"
              />
              <span class="sr-only">{{ t(`spec.kind.${node.kind}`) }}</span>
              <bdi v-if="node.title">{{ node.title }}</bdi>
              <code
                v-else
                class="font-mono text-xs"
                translate="no"
              >{{ node.id }}</code>
            </ULink>
            <span
              v-else
              class="flex min-w-0 flex-1 flex-wrap items-start gap-2 text-default"
            >
              <UIcon
                :name="RELATION_KIND_ICONS[node.kind]"
                class="mt-0.5 size-4 shrink-0 text-dimmed"
                aria-hidden="true"
              />
              <span class="text-xs text-muted">{{ t(`spec.kind.${node.kind}`) }}</span>
              <code
                v-if="node.kind === 'other'"
                class="font-mono text-xs text-muted"
                translate="no"
              >{{ node.resourceKind }}</code>
              <bdi v-if="node.title">{{ node.title }}</bdi>
              <code
                v-else
                class="font-mono text-xs"
                translate="no"
              >{{ node.id }}</code>
            </span>
            <span class="text-xs text-muted">
              {{ node.deleted ? t('spec.deleted') : t(`spec.relations.distance.${node.distance > 1 ? 2 : 1}`) }}
            </span>
            <ul class="w-full space-y-0.5 ps-6 text-xs text-muted">
              <li
                v-for="(edge, index) in view.edges.filter(found => found.from === node.id || found.to === node.id)"
                :key="index"
                data-spec-relations-edge
                :data-spec-relations-relation="edge.relation"
              >
                <bdi v-if="titleOf(edge.from)">{{ titleOf(edge.from) }}</bdi>
                <code
                  v-else
                  class="font-mono"
                  translate="no"
                >{{ edge.from }}</code>
                <span aria-hidden="true"> → </span>
                <span class="sr-only">{{ t('spec.relations.to') }}</span>
                <bdi v-if="titleOf(edge.to)">{{ titleOf(edge.to) }}</bdi>
                <code
                  v-else
                  class="font-mono"
                  translate="no"
                >{{ edge.to }}</code>
                · {{ relationLabel(edge) }}
                <code
                  class="font-mono"
                  translate="no"
                >{{ edge.relation }}</code>
              </li>
            </ul>
          </li>
        </ul>
      </template>
    </template>
  </section>
</template>
