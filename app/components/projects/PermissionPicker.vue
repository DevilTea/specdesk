<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '#imports'
import { CONTENT_ACTIONS, CONTENT_CATEGORIES, PROCESS_PERMISSION_KEYS, inPermissionOrder, type ProjectPermissionKey } from '../../../src/platform/projects/permissions'

/**
 * 權限 key 的勾選表（22 §1.1）：內容分類一列一個，欄是撰寫、核准、定案；下面是流程類和專案管理。分類 ID 和權限 key 照
 * 原文顯示（`translate="no"`），動作的名稱照介面語言。
 *
 * - `selectable`：可以勾的 key（例如 token 的權限上限）；其他的 key 停用。沒給時全部可以勾。
 * - `marked`：要特別標出的 key（個人 token 的「不能授予 Agent token 的權限」，D198 的警告），旁邊加上 `markLabel`。
 * - `disabled`：整張表唯讀（例如封存中，或我沒有專案管理）。
 */
const props = defineProps<{
	legend: string
	selectable?: readonly string[]
	marked?: readonly string[]
	markLabel?: string
	disabled?: boolean
}>()
const model = defineModel<ProjectPermissionKey[]>({ required: true })
const { t } = useI18n()

const selectableSet = computed(() => props.selectable ? new Set(props.selectable) : undefined)
const markedSet = computed(() => new Set(props.marked ?? []))
const chosen = computed(() => new Set<string>(model.value))

function enabled(key: string): boolean {
	return !props.disabled && (selectableSet.value?.has(key) ?? true)
}

function toggle(key: ProjectPermissionKey, value: boolean | 'indeterminate'): void {
	const next = new Set<string>(model.value)
	if (value === true) next.add(key)
	else next.delete(key)
	model.value = inPermissionOrder(next)
}

const rows = computed(() => CONTENT_CATEGORIES.map(category => ({
	category,
	keys: CONTENT_ACTIONS.map(action => `${category}.${action}` as ProjectPermissionKey),
})))
</script>

<template>
  <fieldset
    class="space-y-3"
    data-permission-picker
  >
    <legend class="text-sm font-medium text-highlighted">
      {{ legend }}
    </legend>
    <div class="overflow-x-auto">
      <table class="w-full text-sm">
        <thead>
          <tr class="text-left text-xs text-muted">
            <th
              scope="col"
              class="py-1 pe-3 font-medium"
            >
              {{ t('permissions.category') }}
            </th>
            <th
              v-for="action in CONTENT_ACTIONS"
              :key="action"
              scope="col"
              class="px-2 py-1 font-medium"
            >
              {{ t(`permissions.action.${action}`) }}
            </th>
          </tr>
        </thead>
        <tbody class="divide-y divide-default">
          <tr
            v-for="row in rows"
            :key="row.category"
          >
            <th
              scope="row"
              class="py-1.5 pe-3 text-left font-mono text-xs font-normal text-default"
              translate="no"
            >
              {{ row.category }}
            </th>
            <td
              v-for="key in row.keys"
              :key="key"
              class="px-2 py-1.5"
            >
              <UCheckbox
                :model-value="chosen.has(key)"
                :disabled="!enabled(key)"
                :aria-label="key"
                :data-permission="key"
                @update:model-value="value => toggle(key, value)"
              />
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <ul class="grid gap-2 sm:grid-cols-2">
      <li
        v-for="key in PROCESS_PERMISSION_KEYS"
        :key="key"
        class="flex items-center gap-2"
      >
        <UCheckbox
          :model-value="chosen.has(key)"
          :disabled="!enabled(key)"
          :data-permission="key"
          @update:model-value="value => toggle(key, value)"
        >
          <template #label>
            <span
              class="font-mono text-xs"
              translate="no"
            >{{ key }}</span>
          </template>
        </UCheckbox>
      </li>
    </ul>
    <p
      v-if="markLabel && model.some(key => markedSet.has(key))"
      class="text-xs text-warning"
    >
      {{ markLabel }}
    </p>
  </fieldset>
</template>
