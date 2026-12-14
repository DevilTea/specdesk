<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import { outlinePathsTo, type OutlineFeatureNode, type OutlineTree } from '../../utils/spec-view'
import SpecOutlineFeature from './SpecOutlineFeature.vue'
import SpecOutlineRow from './SpecOutlineRow.vue'

/**
 * 語意規格的大綱樹（P1-26；11 §6）：Story → Feature → Rule，Scenario 列在它示範的節點底下；沒有 Story 的 Feature、沒有掛在大綱上的
 * Scenario、名詞和 Lifecycle 各自一組。每個節點是一個連結（`linkTo`），打開的是節點檢視。
 *
 * 一開始 Story 都展開；Feature 在規格不大時也展開，規格大時先收合，免得一進來就是很長的一頁。目前打開的節點所在的那一支一定展開。
 */
const props = defineProps<{
	tree: OutlineTree
	selected?: string
	linkTo: (id: string) => RouteLocationRaw
}>()
const { t } = useI18n()

/** Feature 預設展開的上限：樹上的 Rule 不超過這個數量時全部展開。 */
const EXPAND_ALL_UNDER = 40

const featurePaths = computed(() => [
	...props.tree.stories.flatMap(story => story.features.map(feature => `${story.id}/${feature.id}`)),
	...props.tree.features.map(feature => feature.id),
])
const allPaths = computed(() => [...props.tree.stories.map(story => story.id), ...featurePaths.value])
const ruleCount = computed(() => [...props.tree.stories.flatMap(story => story.features), ...props.tree.features].reduce((sum, feature: OutlineFeatureNode) => sum + feature.rules.length, 0))

const open = shallowRef<ReadonlySet<string>>(new Set())
let initialized = false
watch(() => [props.tree, props.selected] as const, ([tree, selected], previous) => {
	const next = new Set(open.value)
	if (!initialized || previous?.[0] !== tree) {
		for (const story of tree.stories) next.add(story.id)
		if (!initialized && ruleCount.value <= EXPAND_ALL_UNDER) for (const path of featurePaths.value) next.add(path)
		initialized = true
	}
	if (selected) for (const path of outlinePathsTo(tree, selected)) next.add(path)
	open.value = next
}, { immediate: true })

function toggle(path: string): void {
	const next = new Set(open.value)
	if (!next.delete(path)) next.add(path)
	open.value = next
}
const expandAll = (): void => { open.value = new Set(allPaths.value) }
const collapseAll = (): void => { open.value = new Set() }

const empty = computed(() => props.tree.stories.length + props.tree.features.length + props.tree.scenarios.length + props.tree.nouns.length + props.tree.lifecycles.length === 0)
</script>

<template>
  <nav
    class="space-y-4"
    :aria-label="t('spec.outline.title')"
    data-spec-outline
  >
    <p
      v-if="empty"
      class="rounded-lg border border-default p-6 text-sm text-muted"
      data-spec-outline-empty
    >
      {{ t('spec.outline.empty') }}
    </p>
    <template v-else>
      <div
        v-if="allPaths.length"
        class="flex flex-wrap gap-2"
      >
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-unfold-vertical"
          :label="t('spec.outline.expandAll')"
          data-spec-outline-expand-all
          @click="expandAll"
        />
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-fold-vertical"
          :label="t('spec.outline.collapseAll')"
          data-spec-outline-collapse-all
          @click="collapseAll"
        />
      </div>

      <ul
        v-if="props.tree.stories.length"
        class="space-y-0.5"
        :aria-label="t('spec.outline.stories')"
      >
        <li
          v-for="story in props.tree.stories"
          :key="story.id"
          :data-spec-outline-story="story.id"
        >
          <SpecOutlineRow
            kind="story"
            :node-id="story.id"
            :title="story.title"
            :to="props.linkTo(story.id)"
            :current="props.selected === story.id"
            :open="open.has(story.id)"
            :deleted="story.deleted"
            @toggle="toggle(story.id)"
          />
          <ul
            v-if="open.has(story.id)"
            class="ms-4 border-s border-default ps-2"
          >
            <SpecOutlineFeature
              v-for="feature in story.features"
              :key="feature.id"
              :feature="feature"
              :path="`${story.id}/${feature.id}`"
              :open="open"
              :selected="props.selected"
              :link-to="props.linkTo"
              @toggle="toggle"
            />
            <li
              v-if="story.features.length === 0"
              class="px-2 py-1.5 text-xs text-muted"
            >
              {{ t('spec.outline.noFeatures') }}
            </li>
          </ul>
        </li>
      </ul>

      <section
        v-if="props.tree.features.length"
        class="space-y-1"
        data-spec-outline-group="features"
      >
        <h4 class="px-2 text-xs font-medium text-muted">
          {{ props.tree.stories.length ? t('spec.outline.featuresWithoutStory') : t('spec.outline.features') }}
        </h4>
        <ul class="space-y-0.5">
          <SpecOutlineFeature
            v-for="feature in props.tree.features"
            :key="feature.id"
            :feature="feature"
            :path="feature.id"
            :open="open"
            :selected="props.selected"
            :link-to="props.linkTo"
            @toggle="toggle"
          />
        </ul>
      </section>

      <section
        v-if="props.tree.scenarios.length"
        class="space-y-1"
        data-spec-outline-group="scenarios"
      >
        <h4 class="px-2 text-xs font-medium text-muted">
          {{ t('spec.outline.looseScenarios') }}
        </h4>
        <ul class="space-y-0.5">
          <li
            v-for="scenario in props.tree.scenarios"
            :key="scenario.id"
          >
            <SpecOutlineRow
              kind="scenario"
              :node-id="scenario.id"
              :title="scenario.title"
              :to="props.linkTo(scenario.id)"
              :current="props.selected === scenario.id"
              :deleted="scenario.deleted"
            />
          </li>
        </ul>
      </section>

      <section
        v-if="props.tree.nouns.length"
        class="space-y-1"
        data-spec-outline-group="nouns"
      >
        <h4 class="px-2 text-xs font-medium text-muted">
          {{ t('spec.outline.nouns') }}
        </h4>
        <ul class="space-y-0.5">
          <li
            v-for="noun in props.tree.nouns"
            :key="noun.id"
          >
            <SpecOutlineRow
              kind="noun"
              :node-id="noun.id"
              :title="noun.title"
              :detail="noun.key"
              :to="props.linkTo(noun.id)"
              :current="props.selected === noun.id"
              :deleted="noun.deleted"
            />
          </li>
        </ul>
      </section>

      <section
        v-if="props.tree.lifecycles.length"
        class="space-y-1"
        data-spec-outline-group="lifecycles"
      >
        <h4 class="px-2 text-xs font-medium text-muted">
          {{ t('spec.outline.lifecycles') }}
        </h4>
        <ul class="space-y-0.5">
          <li
            v-for="lifecycle in props.tree.lifecycles"
            :key="lifecycle.id"
          >
            <SpecOutlineRow
              kind="lifecycle"
              :node-id="lifecycle.id"
              :title="lifecycle.title"
              :to="props.linkTo(lifecycle.id)"
              :current="props.selected === lifecycle.id"
              :deleted="lifecycle.deleted"
            />
          </li>
        </ul>
      </section>
    </template>
  </nav>
</template>
