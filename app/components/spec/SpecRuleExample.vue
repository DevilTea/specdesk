<script setup lang="ts">
import { computed } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { ReadingEventView, ReadingStateView } from '../../../src/platform/semantic/feature-reading'
import type { ReadingCell, ReadingResult, RuleReadingExample } from '../../../src/platform/semantic/rule-reading'
import { transportValueText } from '../../utils/spec-structured'
import { cellText } from '../../utils/spec-view'

/**
 * Rule 在閱讀模式第 2 層的一個例子（11 §6〔共識：D435 (4)〕〔推得：D439 (7)〕，資料是伺服器的 `rule-reading.ts`）：決策表的第一條規則寫成
 * 一句話；公式或 Predicate 是一列例子和算出的值；只有錨點時是狀態圖的一小段；都沒有時寫「還沒有例子」。值只用插值顯示（`<bdi>`），真假寫成
 * 「是／否」，Predicate 寫「成立／不成立」。
 */
const props = defineProps<{
	example: RuleReadingExample
	linkTo: (id: string) => RouteLocationRaw
}>()
const { t } = useI18n()

/** 決策表的格：區間和清單照表格的寫法，真假寫成是、否。 */
const cellValue = (value: unknown): string => typeof value === 'boolean' ? t(value ? 'spec.reading.yes' : 'spec.reading.no') : cellText(value, t('spec.table.or'))
/** 例子列的值：傳輸格式，真假寫成是、否。 */
const inputValue = (value: unknown): string => typeof value === 'boolean' ? t(value ? 'spec.reading.yes' : 'spec.reading.no') : transportValueText(value)
const resultValue = (result: ReadingResult): string => {
	if ('failed' in result) return t('spec.reading.example.failed')
	if (typeof result.value === 'boolean') return result.kind === 'predicate' ? t(result.value ? 'spec.reading.example.holds' : 'spec.reading.example.fails') : t(result.value ? 'spec.reading.yes' : 'spec.reading.no')
	return result.value
}
/** 真假的格寫成「欄：是／否」（接在欄名後面寫「是否」讀起來像問句）；其他寫成「欄是值」。 */
const pairs = (cells: readonly ReadingCell[], format: (value: unknown) => string) => cells.map(cell => ({ label: cell.label, value: format(cell.value), flag: typeof cell.value === 'boolean' }))
/** 值的頭尾是英數字時和中文隔一點空間（「是 0」，不是「是0」）。 */
const spaced = (value: string): string => /^[\p{L}\p{N}]/u.test(value) && /^[\x21-\x7e]/u.test(value) ? 'mx-1' : ''

const table = computed(() => props.example.kind === 'table' ? { when: pairs(props.example.when, cellValue), then: pairs(props.example.then, cellValue) } : undefined)
const values = computed(() => props.example.kind === 'values' ? props.example : undefined)
const fragments = computed(() => props.example.kind === 'anchor' ? props.example.fragments : [])

const stateName = (state: ReadingStateView) => state.title ?? state.key
const eventName = (event: ReadingEventView) => event.title ?? event.key
</script>

<template>
  <div
    class="text-sm text-default"
    data-spec-rule-example
    :data-spec-rule-example-kind="props.example.kind"
  >
    <!-- 決策表：第一條規則寫成一句話 -->
    <p v-if="table">
      <i18n-t
        :keypath="table.when.length ? 'spec.reading.example.tableSentence' : 'spec.reading.example.tableAlways'"
        tag="span"
      >
        <template #when>
          <template
            v-for="(item, index) in table.when"
            :key="index"
          >
            <span v-if="index > 0">{{ t('spec.reading.example.and') }}</span>
            <i18n-t
              :keypath="item.flag ? 'spec.reading.example.cellFlag' : 'spec.reading.example.cell'"
              tag="span"
              data-spec-rule-example-when
            >
              <template #label>
                <bdi>{{ item.label }}</bdi>
              </template>
              <template #value>
                <bdi
                  class="font-medium"
                  :class="spaced(item.value)"
                >{{ item.value }}</bdi>
              </template>
            </i18n-t>
          </template>
        </template>
        <template #then>
          <template
            v-for="(item, index) in table.then"
            :key="index"
          >
            <span v-if="index > 0">{{ t('spec.reading.example.and') }}</span>
            <i18n-t
              :keypath="item.flag ? 'spec.reading.example.cellFlag' : 'spec.reading.example.cell'"
              tag="span"
              data-spec-rule-example-then
            >
              <template #label>
                <bdi>{{ item.label }}</bdi>
              </template>
              <template #value>
                <bdi
                  class="font-medium"
                  :class="spaced(item.value)"
                >{{ item.value }}</bdi>
              </template>
            </i18n-t>
          </template>
        </template>
      </i18n-t>
    </p>
    <p
      v-if="table && props.example.kind === 'table' && props.example.why"
      class="mt-1 text-xs text-muted"
      data-spec-rule-example-why
    >
      {{ t('spec.reading.example.why', { why: props.example.why }) }}
    </p>

    <!-- 公式或 Predicate：一列例子和算出的值 -->
    <div
      v-else-if="values"
      class="space-y-1"
    >
      <p class="text-xs text-muted">
        <i18n-t
          keypath="spec.reading.example.from"
          tag="span"
        >
          <template #scenario>
            <ULink
              :to="props.linkTo(values.scenario.id)"
              class="text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              :data-spec-node-link="values.scenario.id"
            >
              <bdi>{{ values.scenario.title || values.scenario.id }}</bdi>
            </ULink>
          </template>
          <template #row>
            <bdi>{{ values.row.title ?? values.row.id }}</bdi>
          </template>
        </i18n-t>
      </p>
      <p data-spec-rule-example-inputs>
        <template
          v-for="(item, index) in values.inputs"
          :key="index"
        >
          <span v-if="index > 0">{{ t('spec.reading.example.and') }}</span>
          <i18n-t
            keypath="spec.reading.example.cell"
            tag="span"
          >
            <template #label>
              <bdi>{{ item.label }}</bdi>
            </template>
            <template #value>
              <bdi
                class="font-medium"
                :class="spaced(inputValue(item.value))"
              >{{ inputValue(item.value) }}</bdi>
            </template>
          </i18n-t>
        </template>
      </p>
      <p data-spec-rule-example-results>
        <span
          aria-hidden="true"
          class="text-muted"
        >→ </span>
        <span class="sr-only">{{ t('spec.reading.example.so') }}</span>
        <template
          v-for="(result, index) in values.results"
          :key="result.id"
        >
          <span v-if="index > 0">{{ t('spec.reading.example.and') }}</span>
          <i18n-t
            :keypath="result.kind === 'predicate' && 'value' in result && typeof result.value === 'boolean' ? 'spec.reading.example.predicate' : 'spec.reading.example.cell'"
            tag="span"
            data-spec-rule-example-result
          >
            <template #label>
              <bdi>{{ result.label }}</bdi>
            </template>
            <template #value>
              <bdi
                class="font-medium"
                :class="spaced(resultValue(result))"
              >{{ resultValue(result) }}</bdi>
            </template>
          </i18n-t>
        </template>
      </p>
    </div>

    <!-- 只有錨點：狀態圖的一小段 -->
    <ul
      v-else-if="fragments.length"
      class="space-y-1"
    >
      <li
        v-for="(fragment, index) in fragments"
        :key="index"
        class="flex flex-wrap items-center gap-1"
        data-spec-rule-example-fragment
        :data-spec-rule-example-at="fragment.at"
      >
        <span class="text-xs text-muted">
          <bdi>{{ fragment.lifecycleTitle || fragment.lifecycleId }}</bdi>{{ t('spec.reading.example.colon') }}
        </span>
        <template v-if="fragment.at === 'event'">
          <span
            v-if="!fragment.transitions.length"
            class="text-muted"
          >{{ t('spec.reading.example.noTransition', { event: eventName(fragment.event) }) }}</span>
          <span
            v-for="(transition, position) in fragment.transitions"
            :key="position"
            class="inline-flex flex-wrap items-center gap-1"
          >
            <UBadge
              color="neutral"
              variant="outline"
              size="sm"
            ><bdi>{{ stateName(transition.from) }}</bdi></UBadge>
            <span class="text-xs text-primary">—<bdi>{{ eventName(fragment.event) }}</bdi>→</span>
            <UBadge
              color="neutral"
              variant="outline"
              size="sm"
            ><bdi>{{ stateName(transition.to) }}</bdi></UBadge>
          </span>
        </template>
        <template v-else-if="fragment.at === 'state'">
          <span
            v-if="fragment.incoming.length"
            class="text-xs text-muted"
          ><bdi>{{ fragment.incoming.map(eventName).join(t('spec.reading.example.listSeparator')) }}</bdi> →</span>
          <UBadge
            color="primary"
            variant="subtle"
            size="sm"
          >
            <bdi>{{ stateName(fragment.state) }}</bdi>
          </UBadge>
          <span
            v-if="fragment.outgoing.length"
            class="text-xs text-muted"
          >→ <bdi>{{ fragment.outgoing.map(eventName).join(t('spec.reading.example.listSeparator')) }}</bdi></span>
        </template>
        <span
          v-else
          class="text-muted"
        >{{ t('spec.reading.pathStatus.unresolved') }}</span>
      </li>
    </ul>

    <p
      v-else
      class="text-muted"
    >
      {{ t('spec.reading.example.none') }}
    </p>
  </div>
</template>
