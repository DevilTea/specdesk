<script setup lang="ts">
import { computed } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { ReadingEventView, ReadingStateView } from '../../../src/platform/semantic/feature-reading'
import type { AnchorFragment, ReadingCell, ReadingResult, RuleReadingExample } from '../../../src/platform/semantic/rule-reading'
import { transportValueText } from '../../utils/spec-structured'
import { cellText, cjkGap } from '../../utils/spec-view'
import SpecRuleExampleCells from './SpecRuleExampleCells.vue'

/**
 * Rule 在閱讀模式第 2 層的一個例子（11 §6〔共識：D435 (4)〕〔推得：D439 (7)〕，資料是伺服器的 `rule-reading.ts`）：決策表的一條規則（作者指定的，沒有指定時第一條，D440）寫成
 * 一句話；公式或 Predicate 是一列例子和算出的值；只有錨點時是狀態圖的一小段，錨在操作上的寫操作和結果的名稱（「送出訂單：庫存不足」，D550 (9)）；都沒有時寫「還沒有例子」。值只用插值顯示（`<bdi>`），真假寫成
 * 「是／否」，Predicate 寫「成立／不成立」。
 */
const props = defineProps<{
	example: RuleReadingExample
	linkTo: (id: string) => RouteLocationRaw
}>()
const { t } = useI18n()

/** 決策表的格：區間和清單照表格的寫法，真假寫成是、否。 */
const cellValue = (value: unknown): string => typeof value === 'boolean' ? t(value ? 'spec.reading.yes' : 'spec.reading.no') : cellText(value, { or: t('spec.table.or'), none: t('spec.table.none'), some: t('spec.table.some') })
/** 例子列的值：傳輸格式，真假寫成是、否。 */
const inputValue = (value: unknown): string => typeof value === 'boolean' ? t(value ? 'spec.reading.yes' : 'spec.reading.no') : transportValueText(value, t('spec.table.none'))
const resultValue = (result: ReadingResult): string => {
	if ('failed' in result) return t('spec.reading.example.failed')
	if (typeof result.value === 'boolean') return result.kind === 'predicate' ? t(result.value ? 'spec.reading.example.holds' : 'spec.reading.example.fails') : t(result.value ? 'spec.reading.yes' : 'spec.reading.no')
	return transportValueText(result.value, t('spec.table.none'))
}
/** 一格寫進句子的樣子：哪一個句型（真假寫成「欄：是／否」，接在欄名後面寫「是否」讀起來像問句；其他寫成「欄是值」），值的前後要不要空格。 */
type Item = Readonly<{ label: string; value: string; keypath: string; lead: boolean; trail: boolean }>

/** 佔位用的字，用來在翻譯好的句型裡找值前後是什麼字。 */
const MARK = '\uE000'
/** `slot` 在句型 `keypath` 裡後面接的第一個字（其他的佔位當作空的）。 */
const charAfter = (keypath: string, slot: string): string | undefined => {
	const shown = t(keypath, { when: '', then: '', label: '', value: '', [slot]: MARK })
	return shown[shown.indexOf(MARK) + MARK.length]
}
/**
 * 一串格寫成 {@link Item}：值的前一個字是句型裡值前面的字（句型的值緊接著欄名時是欄名的最後一個字），後一個字是句型裡值後面的字；值在句型最後
 * 時是接著的「、」或 `end`（這串之後的第一個字）。中文和英數字相鄰時隔一個空格（{@link cjkGap}）。
 */
const items = (cells: readonly Readonly<{ label: string; value: string; keypath: string }>[], end: string | undefined): readonly Item[] => cells.map((cell, index) => {
	const shown = t(cell.keypath, { label: cell.label, value: MARK })
	const at = shown.indexOf(MARK)
	const next = shown[at + MARK.length] ?? (index < cells.length - 1 ? t('spec.reading.example.and')[0] : end)
	return { ...cell, lead: cjkGap(at > 0 ? shown[at - 1] : undefined, cell.value[0]), trail: cjkGap(cell.value.at(-1), next) }
})
/** 一格只說有沒有值時是 true（沒有）或 false（有），其他是 undefined（D498 (1)）：null，或決策表的 `{ absent }`。例子列的物件是一筆 `record`，欄位可能就叫 `absent`。 */
const absence = (value: unknown, cell: boolean): boolean | undefined => value === null ? true : cell && typeof value === 'object' && !Array.isArray(value) && typeof (value as Readonly<{ absent?: unknown }>).absent === 'boolean' ? (value as Readonly<{ absent: boolean }>).absent : undefined
/** 有沒有值的格寫成「折抵金額沒有值」，不寫「折抵金額是沒有值」。 */
const pairs = (cells: readonly ReadingCell[], format: (value: unknown) => string, end: string | undefined, table: boolean) => items(cells.map((cell) => {
	const none = absence(cell.value, table)
	if (none !== undefined) return { label: cell.label, value: t(none ? 'spec.reading.example.cellNone' : 'spec.reading.example.cellSome'), keypath: 'spec.reading.example.cellAbsence' }
	return { label: cell.label, value: format(cell.value), keypath: typeof cell.value === 'boolean' ? 'spec.reading.example.cellFlag' : 'spec.reading.example.cell' }
}), end)

const table = computed(() => {
	if (props.example.kind !== 'table') return undefined
	const sentence = props.example.when.length ? 'spec.reading.example.tableSentence' : 'spec.reading.example.tableAlways'
	return { sentence, when: pairs(props.example.when, cellValue, charAfter(sentence, 'when'), true), then: pairs(props.example.then, cellValue, charAfter(sentence, 'then'), true), why: props.example.why }
})
/** 決策表那一句的句型（有條件時「…時，…。」，沒有時「一律…。」）。 */
const sentence = computed(() => table.value?.sentence ?? 'spec.reading.example.tableSentence')
const values = computed(() => {
	if (props.example.kind !== 'values') return undefined
	const results = items(props.example.results.map(result => 'value' in result && result.value === null ? { label: result.label, value: t('spec.reading.example.cellNone'), keypath: 'spec.reading.example.cellAbsence' } : ({ label: result.label, value: resultValue(result), keypath: result.kind === 'predicate' && 'value' in result && typeof result.value === 'boolean' ? 'spec.reading.example.predicate' : 'spec.reading.example.cell' })), undefined)
	return { ...props.example, inputs: pairs(props.example.inputs, inputValue, undefined, false), shown: results }
})
const fragments = computed(() => props.example.kind === 'anchor' ? props.example.fragments : [])
/** 一小段開頭的名稱：名詞、操作或 Lifecycle。 */
const fragmentName = (fragment: AnchorFragment): string => fragment.at === 'fields'
	? fragment.nounTitle || fragment.nounId
	: fragment.at === 'operation' ? fragment.operationTitle || fragment.operationId : fragment.lifecycleTitle || fragment.lifecycleId

const stateName = (state: ReadingStateView) => state.title ?? state.key
const eventName = (event: ReadingEventView) => event.title ?? event.key
/** 狀態錨點進出的事件寫成一串（「「出貨」、「取消」」），句子說清楚哪些是進來的、哪些是離開的。 */
const events = (list: readonly ReadingEventView[]) => list.map(event => t('spec.reading.example.event', { event: eventName(event) })).join(t('spec.reading.example.listSeparator'))
</script>

<template>
  <div
    class="text-sm text-default"
    data-spec-rule-example
    :data-spec-rule-example-kind="props.example.kind"
  >
    <!-- 決策表：一條規則寫成一句話（D440） -->
    <template v-if="table">
      <p>
        <i18n-t
          :keypath="sentence"
          tag="span"
        >
          <template #when>
            <SpecRuleExampleCells
              :items="table.when"
              part="when"
            />
          </template>
          <template #then>
            <SpecRuleExampleCells
              :items="table.then"
              part="then"
            />
          </template>
        </i18n-t>
      </p>
      <p
        v-if="table.why"
        class="mt-1 text-xs text-muted"
        data-spec-rule-example-why
      >
        {{ t('spec.reading.example.why', { why: table.why }) }}
      </p>
    </template>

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
        <SpecRuleExampleCells :items="values.inputs" />
      </p>
      <p data-spec-rule-example-results>
        <span
          aria-hidden="true"
          class="me-1 text-muted"
        >→</span>
        <span class="sr-only">{{ t('spec.reading.example.so') }}</span>
        <SpecRuleExampleCells
          :items="values.shown"
          part="result"
        />
      </p>
    </div>

    <!-- 只有錨點：狀態圖的一小段，或操作和結果 -->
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
          <bdi>{{ fragmentName(fragment) }}</bdi><template v-if="fragment.at !== 'operation' || fragment.outcome || fragment.missing">{{ t('spec.reading.example.colon') }}</template>
        </span>
        <template v-if="fragment.at === 'fields'">
          <span v-if="fragment.fields.length">{{ t('spec.reading.example.fields', { fields: fragment.fields.join(t('spec.reading.example.listSeparator')) }) }}</span>
          <span
            v-if="fragment.missing"
            class="text-muted"
            data-spec-rule-example-missing
          >{{ t('spec.reading.example.fieldsMissing', { n: fragment.missing }, fragment.missing) }}</span>
        </template>
        <template v-else-if="fragment.at === 'operation'">
          <bdi v-if="fragment.outcome">{{ fragment.outcome }}</bdi>
          <span
            v-else-if="fragment.missing"
            class="text-muted"
            data-spec-rule-example-missing
          >{{ t(`spec.reading.example.missing.${fragment.missing}`) }}</span>
        </template>
        <template v-else-if="fragment.at === 'event'">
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
            data-spec-rule-example-incoming
          >{{ t('spec.reading.example.incoming', { events: events(fragment.incoming) }) }}</span>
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
            data-spec-rule-example-outgoing
          >{{ t('spec.reading.example.outgoing', { events: events(fragment.outgoing) }) }}</span>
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
