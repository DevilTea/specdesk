<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { Diagnostic } from '../../../src/domain/validation'
import type { FixtureRead, FixtureView } from '../../../src/server/projects/fixtures'
import WbChoiceGroup from '../workbench/WbChoiceGroup.vue'
import WbLoadError from '../workbench/WbLoadError.vue'
import ReadingMore from './ReadingMore.vue'
import { useReadingLayer } from '../../composables/useReadingLayer'
import SpecFindings from '../spec/SpecFindings.vue'
import ReferenceNodeList from './ReferenceNodeList.vue'
import SectionHelp from './SectionHelp.vue'
import { useResource } from '../../composables/useResource'
import { useWorkbenchFormat } from '../../composables/useWorkbenchFormat'
import { jsonDisplay } from '../../utils/topic-fixture-view'

/**
 * 變更集裡的範例資料（P1-27；19 §4、D91、D142：範例資料顯示 JSON 和被誰引用）。只能讀：範例資料由 Agent 透過 MCP 撰寫（D9），沒有寫入的路由。
 *
 * - 列表照服務的 `GET …/fixtures`（不含值）：預設不含已刪除的（D58），可以切到包括已刪除的。服務一次給全部，不分頁。
 * - 展開一份時才讀它（`GET …/fixtures/:fixtureId`），一次只展開一份：縮排的 JSON（可以用鍵盤捲動的區塊；太長時只顯示開頭並寫出來，
 *   `utils/topic-fixture-view.ts`）、當型別的名詞、引用它的 Scenario（連到這個變更集的語意規格分頁）和讀取的診斷。
 * - 變更集的版本（寫入序號等）一變，列表和展開中的內容都重新讀。
 * - 名稱和值都是資料：只用插值顯示（名稱用 `<bdi>`）。
 * - 還沒有的：從這裡開以範例資料為錨點的 review 留言串，以及讀已經 merge 進長期分支的範例資料（服務只讀開啟中的變更集）。
 */
const props = defineProps<{
	/** `…/change-sets/:changeSetId/fixtures`。 */
	api: string
	/** 變更集的版本（寫入序號等）；變了就重新讀。 */
	version: string
	/** 語意規格分頁上一個節點的位置。 */
	nodeLink: (id: string) => RouteLocationRaw
}>()
const { t } = useI18n()
/** 分層（D449 (2)）：樣本資料整個是第 3 層，閱讀模式只留標題和說明。 */
const layer = useReadingLayer()
const format = useWorkbenchFormat()

type Filter = 'current' | 'all'
const filter = shallowRef<Filter>('current')
const filterItems = computed(() => (['current', 'all'] as const).map(value => ({ value, label: t(`changeSet.fixtures.filter.${value}`) })))
const query = computed(() => filter.value === 'all' ? { includeDeleted: 'true' } : {})

const listing = useResource(async () => $fetch<{ fixtures: FixtureView[]; diagnostics: Diagnostic[] }>(props.api, { query: query.value, cache: 'no-store' }), t('changeSet.fixtures.loadError'))
onMounted(() => { void listing.refresh() })
watch(() => [props.api, props.version, filter.value], () => { void listing.refresh() })
const fixtures = computed(() => listing.data.value?.fixtures)

// ---- 展開的範例資料 ----
const selected = shallowRef<string>()
const detail = useResource(async () => {
	const id = selected.value
	return id === undefined ? undefined : $fetch<FixtureRead>(`${props.api}/${encodeURIComponent(id)}`, { cache: 'no-store' })
}, t('changeSet.fixtures.detailError'))
watch(() => [selected.value, props.api, props.version], () => { if (selected.value !== undefined) void detail.refresh() })
const shown = computed(() => detail.data.value && detail.data.value.fixture.id === selected.value ? detail.data.value : undefined)
const value = computed(() => shown.value ? jsonDisplay(shown.value.fixture.value) : undefined)
watch(fixtures, (list) => { if (list && selected.value !== undefined && !list.some(fixture => fixture.id === selected.value)) selected.value = undefined })

const toggle = (id: string) => { selected.value = selected.value === id ? undefined : id }
const detailId = (id: string) => `fixture-detail-${id}`
</script>

<template>
  <section
    class="space-y-3 rounded-lg border border-default p-4"
    aria-labelledby="fixtures-heading"
    data-fixture-panel
  >
    <div class="space-y-1">
      <h3
        id="fixtures-heading"
        class="text-sm font-semibold text-highlighted"
      >
        {{ t('changeSet.fixtures.title') }}
      </h3>
      <p class="text-xs text-muted">
        {{ t('changeSet.fixtures.subtitle') }}
      </p>
      <SectionHelp :text="t('changeSet.fixtures.description')" />
    </div>

    <ReadingMore v-model="layer.expanded.value" />
    <template v-if="layer.full.value">
      <WbChoiceGroup
        v-model="filter"
        :legend="t('changeSet.fixtures.filter.legend')"
        :items="filterItems"
        data-fixture-filter
      />

      <WbLoadError
        v-if="listing.error.value"
        :title="t('changeSet.fixtures.loadError')"
        :error="listing.error.value"
        @retry="listing.refresh()"
      />
      <template v-else-if="fixtures">
        <SpecFindings
          v-if="listing.data.value?.diagnostics.length"
          :findings="listing.data.value.diagnostics"
          data-fixture-list-diagnostics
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
          v-if="fixtures.length === 0"
          class="text-xs text-muted"
          data-fixtures-empty
        >
          {{ t('changeSet.fixtures.empty') }}
        </p>
        <ul
          v-else
          class="divide-y divide-default text-sm"
          :aria-label="t('changeSet.fixtures.title')"
          data-fixture-list
        >
          <li
            v-for="fixture in fixtures"
            :key="fixture.id"
            class="py-2"
            :data-fixture="fixture.id"
            :data-fixture-deleted="fixture.deleted ? '' : undefined"
          >
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class="inline-flex min-h-(--wb-target) min-w-0 flex-1 items-center gap-2 rounded-sm text-start font-medium text-highlighted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                :aria-expanded="selected === fixture.id ? 'true' : 'false'"
                :aria-controls="selected === fixture.id ? detailId(fixture.id) : undefined"
                data-fixture-toggle
                @click="toggle(fixture.id)"
              >
                <UIcon
                  :name="selected === fixture.id ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
                  class="size-4 shrink-0 text-muted"
                />
                <bdi
                  class="min-w-0 break-words"
                  data-fixture-name
                >{{ fixture.name }}</bdi>
              </button>
              <UBadge
                v-if="fixture.deleted"
                color="neutral"
                variant="subtle"
                size="sm"
                :label="t('changeSet.fixtures.deleted')"
                data-fixture-deleted-label
              />
            </div>

            <div
              v-if="selected === fixture.id"
              :id="detailId(fixture.id)"
              class="mt-2 space-y-3 ps-6"
              data-fixture-detail
            >
              <WbLoadError
                v-if="detail.error.value && !detail.loading.value"
                :title="t('changeSet.fixtures.detailError')"
                :error="detail.error.value"
                @retry="detail.refresh()"
              />
              <template v-else-if="shown && value">
                <p class="text-xs text-muted">
                  {{ t('changeSet.fixtures.id') }}
                  <code
                    class="font-mono break-all"
                    translate="no"
                  >{{ shown.fixture.id }}</code>
                </p>
                <div class="space-y-1">
                  <h4 class="text-xs font-semibold text-highlighted">
                    {{ t('changeSet.fixtures.noun') }}
                  </h4>
                  <p
                    v-if="shown.fixture.noun"
                    class="text-sm"
                    data-fixture-noun
                  >
                    <NuxtLink
                      :to="nodeLink(shown.fixture.noun.id)"
                      class="inline-flex min-h-(--wb-target) items-center font-mono text-xs break-all text-primary underline underline-offset-2"
                      translate="no"
                    >
                      {{ shown.fixture.noun.key ?? shown.fixture.noun.id }}
                    </NuxtLink>
                  </p>
                  <p
                    v-else
                    class="text-xs text-muted"
                  >
                    {{ t('changeSet.fixtures.noNoun') }}
                  </p>
                </div>
                <div class="space-y-1">
                  <h4
                    :id="`${detailId(fixture.id)}-value`"
                    class="text-xs font-semibold text-highlighted"
                  >
                    {{ t('changeSet.fixtures.value') }}
                  </h4>
                  <pre
                    class="max-h-96 overflow-auto rounded-md border border-default bg-elevated p-3 font-mono text-xs whitespace-pre focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    tabindex="0"
                    role="region"
                    :aria-labelledby="`${detailId(fixture.id)}-value`"
                    dir="ltr"
                    translate="no"
                    data-fixture-value
                  >{{ value.text }}</pre>
                  <p
                    v-if="value.truncated"
                    class="text-xs text-muted"
                    role="note"
                    data-fixture-value-truncated
                  >
                    {{ t('changeSet.fixtures.truncated', { shown: format.number(value.text.length), total: format.number(value.total) }) }}
                  </p>
                </div>
                <div class="space-y-1">
                  <h4 class="text-xs font-semibold text-highlighted">
                    {{ t('changeSet.fixtures.referencedBy') }}
                  </h4>
                  <ReferenceNodeList
                    v-if="shown.referencedBy.length"
                    :references="shown.referencedBy"
                    :node-link="nodeLink"
                    data-fixture-referenced-by
                  />
                  <p
                    v-else
                    class="text-xs text-muted"
                    data-fixture-referenced-by-empty
                  >
                    {{ t('changeSet.fixtures.referencedByEmpty') }}
                  </p>
                </div>
                <SpecFindings
                  v-if="shown.diagnostics.length"
                  :findings="shown.diagnostics"
                  data-fixture-diagnostics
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
    </template>
  </section>
</template>
