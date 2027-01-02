<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { navigateTo, useI18n, useRouter } from '#imports'
import { filterGlossary, outlineFeatures, outlinePathsTo, type OutlineTree } from '../../utils/spec-view'
import SpecOutlineFeature from './SpecOutlineFeature.vue'
import SpecOutlineRow from './SpecOutlineRow.vue'

/**
 * 規格大綱（P1-26；11 §6「規格大綱」〔共識：D457〕）：最前面是「使用者目標」區（Story 和它推動的 Feature 的連結），正文是章 → Feature → Rule，
 * 正文最後是「未分章」；附錄 A 是詞彙表（全部的名詞，可以篩選），附錄 B 是狀態模型（Lifecycle）。Scenario 不在大綱裡，從 Feature 頁看。每個節點
 * 是一個連結（`linkTo`），打開的是節點檢視。
 *
 * Feature 在規格不大時一開始就展開，規格大時先收合，免得一進來就是很長的一頁。目前打開的 Rule 所在的 Feature 一定展開。
 */
const props = defineProps<{
	tree: OutlineTree
	selected?: string
	linkTo: (id: string) => RouteLocationRaw
}>()
const { t } = useI18n()
const router = useRouter()

/** 每個節點的網址，來源（branch、變更集）沒變就沿用：值不變的列不會重畫。 */
const sourceHref = computed(() => router.resolve(props.linkTo('')).href)
const hrefs = computed(() => {
	void sourceHref.value
	return new Map<string, string>()
})
function hrefOf(id: string): string {
	const known = hrefs.value.get(id)
	if (known !== undefined) return known
	const href = router.resolve(props.linkTo(id)).href
	hrefs.value.set(id, href)
	return href
}
const openNode = (id: string): void => { void navigateTo(props.linkTo(id)) }

/** Feature 預設展開的上限：樹上的 Rule 不超過這個數量時全部展開。 */
const EXPAND_ALL_UNDER = 40

const features = computed(() => outlineFeatures(props.tree))
const featurePaths = computed(() => features.value.map(feature => feature.id))
const ruleCount = computed(() => features.value.reduce((sum, feature) => sum + feature.rules.length, 0))

const open = shallowRef<ReadonlySet<string>>(new Set())
let initialized = false
watch(() => [props.tree, props.selected] as const, ([tree, selected]) => {
	const next = new Set(open.value)
	if (!initialized) {
		if (ruleCount.value <= EXPAND_ALL_UNDER) for (const path of featurePaths.value) next.add(path)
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
const expandAll = (): void => { open.value = new Set(featurePaths.value) }
const collapseAll = (): void => { open.value = new Set() }

/** 詞彙表的篩選字（D460 第 (9) 點：同時比對名稱和 `key`）。 */
const glossaryQuery = shallowRef('')
const glossary = computed(() => filterGlossary(props.tree.nouns, glossaryQuery.value))

const empty = computed(() => props.tree.goals.length + features.value.length + props.tree.chapters.length + props.tree.nouns.length + props.tree.lifecycles.length + props.tree.operations.length === 0)
</script>

<template>
  <nav
    class="space-y-5"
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
      <section
        v-if="props.tree.goals.length"
        class="space-y-1"
        data-spec-outline-group="goals"
      >
        <h4 class="px-2 text-xs font-medium text-muted">
          {{ t('spec.outline.goals') }}
        </h4>
        <ul class="space-y-0.5">
          <li
            v-for="story in props.tree.goals"
            :key="story.id"
            :data-spec-outline-story="story.id"
          >
            <SpecOutlineRow
              kind="story"
              :node-id="story.id"
              :title="story.title"
              :href="hrefOf(story.id)"
              :current="props.selected === story.id"
              :deleted="story.deleted"
              @open="openNode(story.id)"
            />
            <ul
              v-if="story.features.length"
              class="ms-4 border-s border-default ps-2"
              :aria-label="t('spec.outline.goalFeatures', { name: story.title })"
            >
              <li
                v-for="feature in story.features"
                :key="feature.id"
                :data-spec-outline-goal-feature="feature.id"
              >
                <SpecOutlineRow
                  kind="feature"
                  :node-id="feature.id"
                  :title="feature.title"
                  :href="hrefOf(feature.id)"
                  :current="false"
                  :deleted="feature.deleted"
                  @open="openNode(feature.id)"
                />
              </li>
            </ul>
          </li>
        </ul>
      </section>

      <div
        v-if="featurePaths.length"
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

      <section
        v-for="chapter in props.tree.chapters"
        :key="chapter.id"
        class="space-y-1"
        data-spec-outline-group="chapter"
        :data-spec-outline-chapter="chapter.id"
      >
        <h4 class="px-2 text-xs font-semibold text-highlighted">
          <bdi>{{ chapter.title }}</bdi>
        </h4>
        <ul class="space-y-0.5">
          <SpecOutlineFeature
            v-for="feature in chapter.features"
            :key="feature.id"
            :feature="feature"
            :path="feature.id"
            :open="open"
            :selected="props.selected"
            :href-of="hrefOf"
            @toggle="toggle"
            @open="openNode"
          />
          <li
            v-if="chapter.features.length === 0"
            class="px-2 py-1.5 text-xs text-muted"
          >
            {{ t('spec.outline.emptyChapter') }}
          </li>
        </ul>
      </section>

      <section
        v-if="props.tree.ungrouped.length"
        class="space-y-1"
        data-spec-outline-group="ungrouped"
      >
        <h4 class="px-2 text-xs font-semibold text-highlighted">
          {{ props.tree.chapters.length ? t('spec.outline.ungrouped') : t('spec.outline.features') }}
        </h4>
        <ul class="space-y-0.5">
          <SpecOutlineFeature
            v-for="feature in props.tree.ungrouped"
            :key="feature.id"
            :feature="feature"
            :path="feature.id"
            :open="open"
            :selected="props.selected"
            :href-of="hrefOf"
            @toggle="toggle"
            @open="openNode"
          />
        </ul>
      </section>

      <section
        v-if="props.tree.nouns.length"
        class="space-y-1"
        data-spec-outline-group="glossary"
      >
        <h4 class="px-2 text-xs font-medium text-muted">
          {{ t('spec.outline.glossary') }}
        </h4>
        <UInput
          v-model="glossaryQuery"
          size="xs"
          icon="i-lucide-search"
          class="w-full px-2"
          :placeholder="t('spec.outline.glossaryFilter')"
          :aria-label="t('spec.outline.glossaryFilter')"
          data-spec-outline-glossary-filter
        />
        <!-- 畫面外的列不排版，頁內搜尋和讀屏照樣找得到；外擴 4px 是為了不切掉 focus 的外框，外擴的部分不接點擊 -->
        <ul class="flex flex-col gap-0.5">
          <li
            v-for="noun in glossary"
            :key="noun.id"
            class="pointer-events-none -m-1 p-1 [contain-intrinsic-block-size:auto_3.25rem] [content-visibility:auto]"
          >
            <SpecOutlineRow
              class="pointer-events-auto"
              kind="noun"
              :node-id="noun.id"
              :title="noun.title"
              :detail="noun.key"
              :href="hrefOf(noun.id)"
              :current="props.selected === noun.id"
              :deleted="noun.deleted"
              @open="openNode(noun.id)"
            />
          </li>
          <li
            v-if="glossary.length === 0"
            class="px-2 py-1.5 text-xs text-muted"
            data-spec-outline-glossary-empty
          >
            {{ t('spec.outline.glossaryNoMatch') }}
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
              :href="hrefOf(lifecycle.id)"
              :current="props.selected === lifecycle.id"
              :deleted="lifecycle.deleted"
              @open="openNode(lifecycle.id)"
            />
          </li>
        </ul>
      </section>

      <section
        v-if="props.tree.operations.length"
        class="space-y-1"
        data-spec-outline-group="operations"
      >
        <h4 class="px-2 text-xs font-medium text-muted">
          {{ t('spec.outline.operations') }}
        </h4>
        <ul class="space-y-0.5">
          <li
            v-for="operation in props.tree.operations"
            :key="operation.id"
          >
            <SpecOutlineRow
              kind="operation"
              :node-id="operation.id"
              :title="operation.title"
              :href="hrefOf(operation.id)"
              :current="props.selected === operation.id"
              :deleted="operation.deleted"
              @open="openNode(operation.id)"
            />
          </li>
        </ul>
      </section>
    </template>
  </nav>
</template>
