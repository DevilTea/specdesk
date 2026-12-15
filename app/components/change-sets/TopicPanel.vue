<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { Diagnostic } from '../../../src/domain/validation'
import type { TopicRead, TopicView } from '../../../src/server/projects/topics'
import WbChoiceGroup from '../workbench/WbChoiceGroup.vue'
import WbLoadError from '../workbench/WbLoadError.vue'
import SpecFindings from '../spec/SpecFindings.vue'
import ReferenceNodeList from './ReferenceNodeList.vue'
import { useResource } from '../../composables/useResource'

/**
 * 變更集裡的主題（P1-27；10 §2–§4、D63、D64、D122）：第 1 階段結束條件 2 的第 1 步，人在核准只含主題的變更集之前要能在 Workbench 看到
 * Agent 建立的主題。只能讀：主題由 Agent 透過 MCP 撰寫（D9），沒有寫入的路由。
 *
 * - 列表照服務的 `GET …/topics`：預設不含已刪除的（D58），可以只看進行中或已封存的（D64），或包括已刪除的。服務一次給全部，不分頁。
 * - 展開一個主題時才讀它的內容（`GET …/topics/:topicId`），一次只展開一個：想法簡述、user story 草稿、連結、參考資料（Asset 的 ID）、
 *   用 `derivedFrom` 指向它的語意節點（連到這個變更集的語意規格分頁）和讀取的診斷。
 * - 變更集的版本（寫入序號等）一變，列表和展開中的內容都重新讀。
 * - 內容都是資料：只用插值顯示（名稱用 `<bdi>`）。連結也只當文字顯示，不做成可以點的超連結：Workbench 還沒有審過的外部連結元件，
 *   Agent 寫的網址不在這裡直接開啟。
 */
const props = defineProps<{
	/** `…/change-sets/:changeSetId/topics`。 */
	api: string
	/** 變更集的版本（寫入序號等）；變了就重新讀。 */
	version: string
	/** 語意規格分頁上一個節點的位置。 */
	nodeLink: (id: string) => RouteLocationRaw
}>()
const { t } = useI18n()

type Filter = 'current' | 'active' | 'archived' | 'all'
const filter = shallowRef<Filter>('current')
const filterItems = computed(() => (['current', 'active', 'archived', 'all'] as const).map(value => ({ value, label: t(`changeSet.topics.filter.${value}`) })))
const query = computed(() => filter.value === 'all' ? { includeDeleted: 'true' } : filter.value === 'current' ? {} : { status: filter.value })

const listing = useResource(async () => $fetch<{ topics: TopicView[]; diagnostics: Diagnostic[] }>(props.api, { query: query.value, cache: 'no-store' }), t('changeSet.topics.loadError'))
onMounted(() => { void listing.refresh() })
watch(() => [props.api, props.version, filter.value], () => { void listing.refresh() })
const topics = computed(() => listing.data.value?.topics)

// ---- 展開的主題 ----
const selected = shallowRef<string>()
const detail = useResource(async () => {
	const id = selected.value
	return id === undefined ? undefined : $fetch<TopicRead>(`${props.api}/${encodeURIComponent(id)}`, { cache: 'no-store' })
}, t('changeSet.topics.detailError'))
watch(() => [selected.value, props.api, props.version], () => { if (selected.value !== undefined) void detail.refresh() })
// 只顯示讀到的就是展開中的那一個（切換時舊的內容不會掛在新的那一列底下）。
const shown = computed(() => detail.data.value && detail.data.value.topic.id === selected.value ? detail.data.value : undefined)
// 重新讀列表之後不在列表裡了（例如換了篩選、被刪除）就收起來。
watch(topics, (list) => { if (list && selected.value !== undefined && !list.some(topic => topic.id === selected.value)) selected.value = undefined })

const toggle = (id: string) => { selected.value = selected.value === id ? undefined : id }
const detailId = (id: string) => `topic-detail-${id}`
</script>

<template>
  <section
    class="space-y-3 rounded-lg border border-default p-4"
    aria-labelledby="topics-heading"
    data-topic-panel
  >
    <div class="space-y-1">
      <h3
        id="topics-heading"
        class="text-sm font-semibold text-highlighted"
      >
        {{ t('changeSet.topics.title') }}
      </h3>
      <p class="text-xs text-muted">
        {{ t('changeSet.topics.description') }}
      </p>
    </div>

    <WbChoiceGroup
      v-model="filter"
      :legend="t('changeSet.topics.filter.legend')"
      :items="filterItems"
      data-topic-filter
    />

    <WbLoadError
      v-if="listing.error.value"
      :title="t('changeSet.topics.loadError')"
      :error="listing.error.value"
      @retry="listing.refresh()"
    />
    <template v-else-if="topics">
      <SpecFindings
        v-if="listing.data.value?.diagnostics.length"
        :findings="listing.data.value.diagnostics"
        data-topic-list-diagnostics
      >
        <template #default="{ finding }">
          <p
            class="font-mono text-xs break-all text-muted"
            translate="no"
          >
            {{ finding.path }}
          </p>
        </template>
      </SpecFindings>
      <p
        v-if="topics.length === 0"
        class="text-xs text-muted"
        data-topics-empty
      >
        {{ filter === 'current' || filter === 'all' ? t('changeSet.topics.empty') : t('changeSet.topics.emptyFiltered') }}
      </p>
      <ul
        v-else
        class="divide-y divide-default text-sm"
        :aria-label="t('changeSet.topics.title')"
        data-topic-list
      >
        <li
          v-for="topic in topics"
          :key="topic.id"
          class="py-2"
          :data-topic="topic.id"
          :data-topic-status="topic.status"
          :data-topic-deleted="topic.deleted ? '' : undefined"
        >
          <div class="flex flex-wrap items-center gap-2">
            <button
              type="button"
              class="inline-flex min-h-(--wb-target) min-w-0 flex-1 items-center gap-2 rounded-sm text-start font-medium text-highlighted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              :aria-expanded="selected === topic.id ? 'true' : 'false'"
              :aria-controls="selected === topic.id ? detailId(topic.id) : undefined"
              data-topic-toggle
              @click="toggle(topic.id)"
            >
              <UIcon
                :name="selected === topic.id ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
                class="size-4 shrink-0 text-muted"
              />
              <bdi
                class="min-w-0 break-words"
                data-topic-title
              >{{ topic.title }}</bdi>
            </button>
            <UBadge
              v-if="topic.status === 'active' || topic.status === 'archived'"
              color="neutral"
              variant="subtle"
              size="sm"
              :label="t(`changeSet.topics.status.${topic.status}`)"
              data-topic-status-label
            />
            <UBadge
              v-if="topic.deleted"
              color="neutral"
              variant="subtle"
              size="sm"
              :label="t('changeSet.topics.deleted')"
              data-topic-deleted-label
            />
          </div>

          <div
            v-if="selected === topic.id"
            :id="detailId(topic.id)"
            class="mt-2 space-y-3 ps-6"
            data-topic-detail
          >
            <WbLoadError
              v-if="detail.error.value && !detail.loading.value"
              :title="t('changeSet.topics.detailError')"
              :error="detail.error.value"
              @retry="detail.refresh()"
            />
            <template v-else-if="shown">
              <p class="text-xs text-muted">
                {{ t('changeSet.topics.id') }}
                <code
                  class="font-mono break-all"
                  translate="no"
                >{{ shown.topic.id }}</code>
              </p>
              <div class="space-y-1">
                <h4 class="text-xs font-semibold text-highlighted">
                  {{ t('changeSet.topics.summary') }}
                </h4>
                <p
                  v-if="shown.topic.summary"
                  class="break-words whitespace-pre-wrap"
                  dir="auto"
                  data-topic-summary
                >
                  {{ shown.topic.summary }}
                </p>
                <p
                  v-else
                  class="text-xs text-muted"
                >
                  {{ t('changeSet.topics.none') }}
                </p>
              </div>
              <div class="space-y-1">
                <h4 class="text-xs font-semibold text-highlighted">
                  {{ t('changeSet.topics.userStories') }}
                </h4>
                <ul
                  v-if="shown.topic.userStories?.length"
                  class="list-disc space-y-1 ps-5"
                  data-topic-stories
                >
                  <li
                    v-for="(story, index) in shown.topic.userStories"
                    :key="index"
                    class="break-words whitespace-pre-wrap"
                    dir="auto"
                  >
                    {{ story }}
                  </li>
                </ul>
                <p
                  v-else
                  class="text-xs text-muted"
                >
                  {{ t('changeSet.topics.none') }}
                </p>
              </div>
              <div class="space-y-1">
                <h4 class="text-xs font-semibold text-highlighted">
                  {{ t('changeSet.topics.links') }}
                </h4>
                <template v-if="shown.topic.links?.length">
                  <p class="text-xs text-muted">
                    {{ t('changeSet.topics.linksAsText') }}
                  </p>
                  <ul
                    class="space-y-1"
                    data-topic-links
                  >
                    <li
                      v-for="link in shown.topic.links"
                      :key="link"
                      class="font-mono text-xs break-all"
                      translate="no"
                    >
                      <bdi>{{ link }}</bdi>
                    </li>
                  </ul>
                </template>
                <p
                  v-else
                  class="text-xs text-muted"
                >
                  {{ t('changeSet.topics.none') }}
                </p>
              </div>
              <div class="space-y-1">
                <h4 class="text-xs font-semibold text-highlighted">
                  {{ t('changeSet.topics.references') }}
                </h4>
                <ul
                  v-if="shown.topic.references?.length"
                  class="space-y-1"
                  data-topic-references
                >
                  <li
                    v-for="reference in shown.topic.references"
                    :key="reference"
                    class="text-xs"
                    :data-topic-reference="reference"
                  >
                    <span class="text-muted">{{ t('changeSet.topics.assetId') }}</span>
                    <code
                      class="ms-1 font-mono break-all"
                      translate="no"
                    >{{ reference }}</code>
                  </li>
                </ul>
                <p
                  v-else
                  class="text-xs text-muted"
                >
                  {{ t('changeSet.topics.none') }}
                </p>
              </div>
              <div class="space-y-1">
                <h4 class="text-xs font-semibold text-highlighted">
                  {{ t('changeSet.topics.derivedBy') }}
                </h4>
                <ReferenceNodeList
                  v-if="shown.derivedBy.length"
                  :references="shown.derivedBy"
                  :node-link="nodeLink"
                  data-topic-derived-by
                />
                <p
                  v-else
                  class="text-xs text-muted"
                  data-topic-derived-by-empty
                >
                  {{ t('changeSet.topics.derivedByEmpty') }}
                </p>
              </div>
              <SpecFindings
                v-if="shown.diagnostics.length"
                :findings="shown.diagnostics"
                data-topic-diagnostics
              >
                <template #default="{ finding }">
                  <p
                    class="font-mono text-xs break-all text-muted"
                    translate="no"
                  >
                    {{ finding.path }}
                  </p>
                </template>
              </SpecFindings>
            </template>
            <p
              v-else
              class="text-xs text-muted"
              role="status"
            >
              {{ t('common.loading') }}
            </p>
          </div>
        </li>
      </ul>
    </template>
    <p
      v-else-if="listing.loading.value"
      class="text-xs text-muted"
      role="status"
    >
      {{ t('common.loading') }}
    </p>
  </section>
</template>
