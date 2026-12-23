<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '#imports'
import { decisionBoxCells } from '../../utils/spec-structured'
import { cellText, type DecisionColumnName, type DecisionTableLayout } from '../../utils/spec-view'

/**
 * 決策表輸入空間裡的一個區域（P1-26、W-03i2；11 §8）：一列一個方塊，排在和決策表同一組輸入欄底下，合起來就是這個區域。沒寫的格是
 * 任何值。伺服器每個區域最多給 20 個方塊，`total` 是實際的個數。
 */
const props = defineProps<{
	layout: DecisionTableLayout
	names: readonly DecisionColumnName[]
	/** 每個輸入欄的標題，順序和 `layout.inputs` 相同。 */
	labels: readonly string[]
	boxes: readonly unknown[]
	total?: number
}>()
const { t } = useI18n()
const rows = computed(() => props.boxes.map(box => decisionBoxCells(props.layout, props.names, box)))
const extra = computed(() => rows.value.some(row => row.rest.length > 0))
const cell = (value: unknown): string => cellText(value, { or: t('spec.table.or'), none: t('spec.table.none'), some: t('spec.table.some') })
</script>

<template>
  <div
    class="space-y-1"
    data-spec-region
  >
    <p
      v-if="rows.length === 0"
      class="text-sm text-dimmed"
    >
      {{ t('spec.tableCheck.emptyRegion') }}
    </p>
    <div
      v-else
      class="overflow-x-auto rounded-lg border border-default"
    >
      <table class="w-full text-sm">
        <thead>
          <tr class="text-left text-xs text-muted">
            <th
              v-for="(label, index) in props.labels"
              :key="index"
              scope="col"
              class="px-3 py-1.5 font-medium"
            >
              <bdi>{{ label }}</bdi>
            </th>
            <th
              v-if="extra"
              scope="col"
              class="px-3 py-1.5 font-medium"
            >
              {{ t('spec.tableCheck.otherColumns') }}
            </th>
          </tr>
        </thead>
        <tbody class="divide-y divide-default">
          <tr
            v-for="(row, index) in rows"
            :key="index"
            data-spec-region-box
          >
            <td
              v-for="(value, column) in row.cells"
              :key="column"
              class="px-3 py-1.5"
            >
              <bdi v-if="value !== undefined">{{ cell(value) }}</bdi>
              <span
                v-else
                class="text-dimmed"
              >{{ t('spec.table.any') }}</span>
            </td>
            <td
              v-if="extra"
              class="px-3 py-1.5"
            >
              <span
                v-for="item in row.rest"
                :key="item.key"
                class="me-2"
              >
                <code
                  class="font-mono text-xs"
                  translate="no"
                >{{ item.key }}</code>
                <bdi class="ms-1">{{ cell(item.value) }}</bdi>
              </span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p
      v-if="props.total !== undefined && props.total > rows.length"
      class="text-xs text-muted"
      data-spec-region-more
    >
      {{ t('spec.tableCheck.more', { shown: rows.length, total: props.total }) }}
    </p>
  </div>
</template>
