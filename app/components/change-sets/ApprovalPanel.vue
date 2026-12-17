<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import { useI18n } from '#imports'
import type { ApprovalEvaluation } from '../../../src/platform/change-sets/approvals'
import WbChoiceGroup from '../workbench/WbChoiceGroup.vue'
import ReadingMore from './ReadingMore.vue'
import { useReadingLayer } from '../../composables/useReadingLayer'
import { approvalRoleChoices, defaultApprovalRoles } from '../../utils/approval-roles'
import { diagnosticText } from '../../utils/diagnostic-copy'
import { useWorkbenchFormat } from '../../composables/useWorkbenchFormat'

/**
 * 核准（22 §2.1、D124、D173、D177、D182、D212、D225）：改到的分類、規則的來源、每個分類的條件、每份核准算進哪些分類（不算的附原因），
 * 以及我的核准。我的核准預設勾我擁有、能核准改到的分類的職責（D177）；送出時帶頁面上看到的寫入序號和目標世代，內容在那之後變了
 * 伺服器就拒絕（D182）。撤回只能撤回自己的（D212），不需要核准權限：只要還是成員、變更集開啟、結果不是不明。
 * 規則不允許核准自己的修改時，只能核准我寫過的分類的職責不預設勾（D23、D178）。預設勾選只在可以選的職責變了時重算，重新讀核准
 * 的狀況不會蓋掉我自己的選擇。
 *
 * 分類沒達成只在該分類那一列顯示（`approval.category_unsatisfied` 不再進提示清單），其他提示照列。
 *
 * 角色名稱、分類 ID、帳號名稱是資料，不翻譯；分類 ID 和權限 key 照原文（`translate="no"`）。
 */
const props = defineProps<{
	evaluation: ApprovalEvaluation
	myAccountId: string | undefined
	heldRoleIds: readonly string[]
	roles: readonly Readonly<{ id: string; name: string; permissions: readonly string[] }>[]
	/** 我在這個變更集寫過的分類（`*`：從備份還原、不知道寫過哪些）。 */
	authoredCategories: readonly string[]
	/** 我能不能核准（有改到的分類的核准權限、變更集和專案狀態允許）；false 時附上原因。 */
	canApprove: boolean
	approveBlockedReason?: string
	canWithdraw: boolean
	pending: boolean
}>()
const emit = defineEmits<{ approve: [roleIds: string[]]; withdraw: [] }>()
const { t } = useI18n()
/** 分層（D449 (2)）：規則從哪裡來、每個核准用了哪些角色是第 3 層。 */
const layer = useReadingLayer()
const format = useWorkbenchFormat()

const choices = computed(() => approvalRoleChoices(props.heldRoleIds, props.roles, props.evaluation.changedCategories, props.evaluation.rules ? { selfApproval: props.evaluation.rules.selfApproval, authoredCategories: props.authoredCategories } : undefined))
const chosen = shallowRef<string[]>([])
/** 可以選的職責和哪些能核准：這個變了才重算預設勾選（D177），否則保留我自己的選擇。 */
const choicesKey = computed(() => JSON.stringify(choices.value.map(choice => [choice.id, choice.applicable])))
watch(choicesKey, () => { chosen.value = defaultApprovalRoles(choices.value) }, { immediate: true })
const choiceItems = computed(() => choices.value.map(choice => ({ value: choice.id, label: choice.name, ...(choice.applicable ? {} : { description: t('changeSet.approvals.notApplicable') }) })))
const mine = computed(() => props.evaluation.approvals.find(approval => approval.accountId === props.myAccountId))
const roleName = (id: string | null, fallback: string | null) => props.roles.find(role => role.id === id)?.name ?? fallback ?? id ?? ''
type ApprovalCondition = ApprovalEvaluation['categories'][number]['conditions'][number]
/** 條件寫成「還需要幾位」再附上「已核准幾位／需要幾位」，免得「0／1 位」被讀成「有權限的人有 0 位」。已達成時只寫已核准和需要的數目。 */
const conditionText = (condition: ApprovalCondition) => {
	const missing = Math.max(0, condition.count - condition.filled)
	const params = { filled: condition.filled, count: condition.count, missing, role: condition.kind === 'role' ? roleName(condition.roleId, condition.roleName) : '' }
	const key = condition.kind === 'role' ? 'conditionRole' : 'conditionPermission'
	return t(`changeSet.approvals.${key}${missing > 0 ? 'Missing' : ''}`, params)
}
/** 分類沒達成已經寫在該分類那一列（「未達成」和每個條件的進度），不在提示裡再列一次紅字。 */
const diagnostics = computed(() => props.evaluation.diagnostics.filter(diagnostic => diagnostic.code !== 'approval.category_unsatisfied'))
const viaLabel = (via: string) => via.startsWith('agent-token:') ? t('changeSet.via.agent') : via.startsWith('personal-token:') ? t('changeSet.via.personal') : ''
</script>

<template>
  <section
    class="space-y-3 rounded-lg border border-default p-4"
    aria-labelledby="approvals-heading"
    data-approval-panel
  >
    <div class="flex flex-wrap items-center gap-2">
      <h3
        id="approvals-heading"
        tabindex="-1"
        class="min-w-0 flex-1 text-sm font-semibold text-highlighted"
      >
        {{ t('changeSet.approvals.title') }}
      </h3>
      <UBadge
        :color="evaluation.satisfied ? 'success' : 'warning'"
        variant="subtle"
        :icon="evaluation.satisfied ? 'i-lucide-circle-check' : 'i-lucide-circle-dashed'"
        :label="evaluation.satisfied ? t('changeSet.approvals.satisfied') : t('changeSet.approvals.unsatisfied')"
        data-approvals-satisfied
      />
      <p class="w-full text-xs text-muted">
        {{ t('changeSet.approvals.subtitle') }}
      </p>
    </div>

    <p
      v-if="evaluation.rules && layer.full.value"
      class="text-xs text-muted"
      data-approval-rules
    >
      {{ evaluation.rules.source === 'workspace' ? t('changeSet.approvals.rulesWorkspace') : t('changeSet.approvals.rulesDefault') }}
      {{ evaluation.rules.selfApproval === 'allow' ? t('changeSet.approvals.selfAllowed') : t('changeSet.approvals.selfDenied') }}
      {{ evaluation.rules.distinctApprovers ? t('changeSet.approvals.distinct') : '' }}
      <template v-if="evaluation.rules.lastValid">
        {{ t('changeSet.approvals.lastValid', { date: format.dateTime(evaluation.rules.lastValid.recordedAt) }) }}
        <code
          class="font-mono"
          translate="no"
        >{{ evaluation.rules.lastValid.commit.slice(0, 12) }}</code>
      </template>
    </p>

    <ul
      v-if="diagnostics.length"
      class="space-y-1 text-xs"
      data-approval-diagnostics
    >
      <li
        v-for="(diagnostic, index) in diagnostics"
        :key="index"
        :class="diagnostic.severity === 'error' ? 'text-error' : 'text-warning'"
      >
        {{ diagnosticText({ code: diagnostic.code }) }}
        <code
          v-if="diagnostic.category || diagnostic.path"
          class="font-mono"
          translate="no"
        >{{ diagnostic.category ?? diagnostic.path }}</code>
      </li>
    </ul>

    <div
      v-if="evaluation.unclassifiedPaths.length"
      class="space-y-1 text-xs"
      data-approval-unclassified
    >
      <p class="text-error">
        {{ t('changeSet.approvals.unclassified') }}
      </p>
      <ul class="font-mono">
        <li
          v-for="path in evaluation.unclassifiedPaths"
          :key="path"
          translate="no"
        >
          <bdi>{{ path }}</bdi>
        </li>
      </ul>
    </div>

    <ul
      v-if="evaluation.categories.length"
      class="divide-y divide-default rounded-md border border-default text-sm"
      data-approval-categories
    >
      <li
        v-for="category in evaluation.categories"
        :key="category.category"
        class="space-y-1 px-3 py-2"
        :data-approval-category="category.category"
      >
        <div class="flex items-center gap-2">
          <code
            class="min-w-0 flex-1 font-mono text-xs"
            translate="no"
          >{{ category.category }}</code>
          <span
            class="text-xs"
            :class="category.satisfied ? 'text-success' : 'text-warning'"
          >{{ category.satisfied ? t('changeSet.approvals.categoryMet') : t('changeSet.approvals.categoryNotMet') }}</span>
        </div>
        <ul class="space-y-0.5 text-xs text-muted">
          <li
            v-for="(condition, index) in category.conditions"
            :key="index"
          >
            {{ conditionText(condition) }}
            <span
              v-if="condition.unresolvedRoleId"
              class="text-warning"
            >{{ t('changeSet.approvals.ruleNeedsFix') }}</span>
          </li>
        </ul>
      </li>
    </ul>

    <div class="space-y-1">
      <p class="text-xs font-medium text-highlighted">
        {{ t('changeSet.approvals.given') }}
      </p>
      <p
        v-if="evaluation.approvals.length === 0"
        class="text-xs text-muted"
      >
        {{ t('changeSet.approvals.none') }}
      </p>
      <ul
        v-else
        class="space-y-1 text-sm"
        data-approval-list
      >
        <li
          v-for="approval in evaluation.approvals"
          :key="approval.id"
          :data-approval="approval.accountId"
        >
          <bdi class="font-medium text-highlighted">{{ approval.displayName }}</bdi>
          <span
            v-if="viaLabel(approval.via)"
            class="text-xs text-muted"
          > · {{ viaLabel(approval.via) }}</span>
          <span class="text-xs text-muted"> · {{ format.dateTime(approval.approvedAt) }}</span>
          <ul
            v-if="layer.full.value"
            class="ps-4 text-xs"
          >
            <li
              v-for="role in approval.roles"
              :key="role.roleId"
            >
              <bdi>{{ role.currentRoleName ?? role.roleName }}</bdi>:
              <template v-if="role.categories.length">
                <code
                  class="font-mono"
                  translate="no"
                >{{ role.categories.join(', ') }}</code>
              </template>
              <span
                v-else
                class="text-warning"
              >{{ t(`changeSet.approvals.reason.${role.reason ?? 'not_applicable'}`) }}</span>
            </li>
          </ul>
        </li>
      </ul>
    </div>

    <form
      v-if="canApprove"
      class="space-y-2 border-t border-default pt-3"
      data-approval-form
      @submit.prevent="emit('approve', chosen)"
    >
      <WbChoiceGroup
        v-model="chosen"
        multiple
        :legend="t('changeSet.approvals.asRoles')"
        :description="t('changeSet.approvals.asRolesHelp', { sequence: evaluation.writeSequence })"
        :items="choiceItems"
        data-approval-roles
      />
      <div class="flex flex-wrap gap-2">
        <UButton
          type="submit"
          icon="i-lucide-check"
          :label="mine ? t('changeSet.approvals.replace') : t('changeSet.approvals.approve')"
          :loading="pending"
          :disabled="chosen.length === 0"
          data-approve
        />
      </div>
    </form>
    <p
      v-else-if="approveBlockedReason"
      class="border-t border-default pt-3 text-xs text-muted"
      data-approval-blocked
    >
      {{ approveBlockedReason }}
    </p>
    <UButton
      v-if="canWithdraw && mine"
      color="neutral"
      variant="outline"
      :label="t('changeSet.approvals.withdraw')"
      :disabled="pending"
      data-withdraw
      @click="emit('withdraw')"
    />
    <ReadingMore
      v-if="evaluation.rules || evaluation.approvals.length"
      v-model="layer.expanded.value"
    />
  </section>
</template>
