<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import { useI18n } from '#imports'
import type { RoleView } from '../../../../src/platform/projects/service'
import type { EffectiveTokenPolicy, TokenView } from '../../../../src/platform/projects/tokens'
import { AGENT_TOKEN_UNGRANTABLE_KEYS, inPermissionOrder, unionOfPermissions, type ProjectPermissionKey } from '../../../../src/platform/projects/permissions'
import WbChoiceGroup from '../../../components/workbench/WbChoiceGroup.vue'
import WbLoadError from '../../../components/workbench/WbLoadError.vue'
import WbConfirmDialog from '../../../components/workbench/WbConfirmDialog.vue'
import WbSecretReveal from '../../../components/workbench/WbSecretReveal.vue'
import PermissionPicker from '../../../components/projects/PermissionPicker.vue'
import { useProject } from '../../../composables/useProject'
import { useResource } from '../../../composables/useResource'
import { useAction } from '../../../composables/useAction'
import { useWorkbenchFeedback } from '../../../composables/useWorkbenchFeedback'
import { useWorkbenchFormat } from '../../../composables/useWorkbenchFormat'

/**
 * 我在這個專案的 token（P0-18；22 §1.2、D85、D179、D186、D198）。成員自己管理自己的 token，不必經過專案管理。
 *
 * - Agent token 給 MCP client，不能帶核准、定案、流程類和專案管理的權限；可以限定代表我擁有的哪些職責（D179）。
 * - 個人 token 代表我自己；只有生效的政策允許（平台和 Workspace 都允許，D85）時，才能明確選那些權限，選了要看到 D198 的警告。
 * - 到期日必填，不能超過平台的最長效期（D186、D192）。政策由 `GET /tokens` 一起回傳，表單照它限制；伺服器照樣重新檢查。
 * - token 字串只在建立的回應出現一次：只放在這一頁的區域狀態，關閉提示之後就丟掉，之後清單只有遮罩。
 */
const { t } = useI18n()
const context = useProject()
const feedback = useWorkbenchFeedback()
const format = useWorkbenchFormat()

type TokensRead = Readonly<{ tokens: TokenView[]; policy: EffectiveTokenPolicy }>
const listing = useResource(() => $fetch<TokensRead>(context.api('/tokens'), { cache: 'no-store' }), t('tokens.loadError'))
const roles = useResource(async () => (await $fetch<{ roles: RoleView[] }>(context.api('/roles'), { cache: 'no-store' })).roles, t('roles.loadError'))
onMounted(() => { void listing.refresh(); void roles.refresh() })

const policy = computed(() => listing.data.value?.policy)
const elevatedAllowed = computed(() => policy.value?.personalTokenElevatedPermissions === 'allow')
const ungrantable = new Set<string>(AGENT_TOKEN_UNGRANTABLE_KEYS)
const held = computed(() => context.membership.value?.permissions ?? [])
const myRoles = computed(() => (roles.data.value ?? []).filter(role => context.membership.value?.roleIds.includes(role.id)))
const canIssue = computed(() => !context.refusal('project.admin'))

/** 權限上限（22 §1.2）：Agent token 是（限定的職責或我全部的）權限扣掉不能授予的；個人 token 照政策。 */
function ceilingOf(type: 'agent' | 'personal', roleIds: readonly string[] | null): ProjectPermissionKey[] {
	const base = type === 'agent' && roleIds && roleIds.length
		? unionOfPermissions(myRoles.value.filter(role => roleIds.includes(role.id))).filter(key => held.value.includes(key))
		: [...held.value]
	if (type === 'agent' || !elevatedAllowed.value) return inPermissionOrder(base.filter(key => !ungrantable.has(key)))
	return inPermissionOrder(base)
}

// ---- 建立 ----
const createOpen = shallowRef(false)
const name = shallowRef('')
const type = shallowRef<'agent' | 'personal'>('agent')
const scopeRoles = shallowRef<string[]>([])
/** 有效天數；清空欄位時是 `''`。 */
const days = shallowRef<number | ''>(30)
const selected = shallowRef<ProjectPermissionKey[]>([])
const creating = useAction()
const ceiling = computed(() => ceilingOf(type.value, type.value === 'agent' ? scopeRoles.value : null))
/**
 * 權限一開始都不勾（沒勾就是唯讀，22 §1.2），由成員自己勾這個 token 需要的；上限縮小時（換類型、改職責）只拿掉超出上限的，
 * 不會替成員勾回任何權限，免得寫入或交付的權限在沒注意時被帶上。
 */
watch(ceiling, (keys) => {
	const cap = new Set<string>(keys)
	if (selected.value.some(key => !cap.has(key))) selected.value = selected.value.filter(key => cap.has(key))
})
const elevatedChosen = computed(() => type.value === 'personal' && selected.value.some(key => ungrantable.has(key)))
const maxDays = computed(() => policy.value?.maxLifetimeDays ?? 365)
const daysValid = computed(() => typeof days.value === 'number' && Number.isInteger(days.value) && days.value >= 1 && days.value <= maxDays.value)

function openCreate(): void {
	name.value = ''
	type.value = 'agent'
	scopeRoles.value = []
	days.value = Math.min(30, maxDays.value)
	selected.value = []
	createOpen.value = true
}

/** 只出現一次的 token 字串：關閉提示就丟掉（22 §1.2）。 */
const revealed = shallowRef<Readonly<{ name: string; secret: string }>>()
const revealOpen = computed({ get: () => revealed.value !== undefined, set: (open) => { if (!open) revealed.value = undefined } })

/**
 * D198：個人 token 要帶不能授予 Agent token 的權限時，比照 D27 匯入私鑰的警告，先確認一次（22 §1.2）。確認框記得是哪個動作在等。
 */
const elevatedConfirm = shallowRef<'create' | 'edit'>()
const elevatedConfirmOpen = computed({ get: () => elevatedConfirm.value !== undefined, set: (open) => { if (!open) elevatedConfirm.value = undefined } })
function confirmElevated(): void {
	const pending = elevatedConfirm.value
	elevatedConfirm.value = undefined
	if (pending === 'create') void create(true)
	if (pending === 'edit') void saveEdit(true)
}

async function create(confirmed = false): Promise<void> {
	if (!name.value.trim() || !daysValid.value) return
	if (elevatedChosen.value && !confirmed) {
		elevatedConfirm.value = 'create'
		return
	}
	const body = {
		name: name.value.trim(),
		type: type.value,
		expiresInDays: days.value,
		permissions: selected.value,
		...(type.value === 'agent' && scopeRoles.value.length ? { roleIds: scopeRoles.value } : {}),
	}
	const done = await creating.run(() => $fetch<{ token: TokenView; secret: string }>(context.api('/tokens'), { method: 'POST', body }), t('tokens.create.failed'))
	if (!done) return
	createOpen.value = false
	revealed.value = { name: done.token.name, secret: done.secret }
	await listing.refresh()
}

// ---- 調整（名稱、縮小或在上限內調整權限，D198） ----
const editing = shallowRef<TokenView>()
const editName = shallowRef('')
const editSelected = shallowRef<ProjectPermissionKey[]>([])
/** Agent token 限定的職責（D179、D198 可以調整）；都不勾是不限定（`roleIds: null`）。 */
const editRoles = shallowRef<string[]>([])
const editOpen = computed({ get: () => editing.value !== undefined, set: (open) => { if (!open) editing.value = undefined } })
/** 可以勾的：照調整後的職責算出的上限，加上這個 token 已經選定的（縮小一定可以，D198）。 */
const editCeiling = computed(() => editing.value ? inPermissionOrder(new Set([...ceilingOf(editing.value.type, editing.value.type === 'agent' ? editRoles.value : null), ...editing.value.selected])) : [])
const editElevated = computed(() => editing.value?.type === 'personal' && editSelected.value.some(key => ungrantable.has(key)))
/**
 * 選了、但超出調整後上限的權限：還可以勾著（才能取消），但不會生效（實際權限是選定和上限的交集，D198），所以另外列出來。
 */
const editIneffective = computed(() => {
	if (!editing.value) return []
	const cap = new Set<string>(ceilingOf(editing.value.type, editing.value.type === 'agent' ? editRoles.value : null))
	return editSelected.value.filter(key => !cap.has(key))
})
/** 這次調整新加了不能授予 Agent token 的權限（只拿掉或維持原樣時不必再確認）。 */
const editAddsElevated = computed(() => editing.value?.type === 'personal' && editSelected.value.some(key => ungrantable.has(key) && !editing.value!.selected.includes(key)))
/** 職責的選項：我擁有的職責，加上這個 token 目前限定、但我已經沒有的職責（才能把它拿掉）。 */
const editRoleItems = computed(() => {
	const items = myRoles.value.map(role => ({ label: role.name, value: role.id }))
	for (const id of editing.value?.roleIds ?? []) {
		if (!items.some(item => item.value === id)) items.push({ label: roles.data.value?.find(role => role.id === id)?.name ?? id, value: id })
	}
	return items
})
const saving = useAction()
function openEdit(token: TokenView): void {
	editName.value = token.name
	editSelected.value = [...token.selected]
	editRoles.value = [...(token.roleIds ?? [])]
	editing.value = token
}
function sameRoles(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every(id => right.includes(id))
}
async function saveEdit(confirmed = false): Promise<void> {
	const token = editing.value
	if (!token || !editName.value.trim()) return
	if (editAddsElevated.value && !confirmed) {
		elevatedConfirm.value = 'edit'
		return
	}
	// 只在職責真的改了才送 `roleIds`；都不勾是拿掉限定（null）。
	const rolesChanged = token.type === 'agent' && !sameRoles(editRoles.value, token.roleIds ?? [])
	const body = { name: editName.value.trim(), permissions: editSelected.value, ...(rolesChanged ? { roleIds: editRoles.value.length ? editRoles.value : null } : {}) }
	const done = await saving.run(() => $fetch(context.api(`/tokens/${encodeURIComponent(token.id)}`), { method: 'PATCH', body }), t('tokens.edit.failed'))
	if (!done) return
	editing.value = undefined
	feedback.success(t('tokens.edit.done'))
	await listing.refresh()
}

// ---- 撤銷 ----
const revoking = shallowRef<TokenView>()
const revokeOpen = computed({ get: () => revoking.value !== undefined, set: (open) => { if (!open) revoking.value = undefined } })
const revocation = useAction()
async function revoke(): Promise<void> {
	const token = revoking.value
	if (!token) return
	const done = await revocation.run(() => $fetch(context.api(`/tokens/${encodeURIComponent(token.id)}`), { method: 'DELETE' }), t('tokens.revoke.failed'))
	if (!done) {
		// 例如專案管理者剛撤銷、或剛到期（D545 (7)）：重讀清單，已經不能撤銷時關掉確認框；別的失敗留著，可以再試。
		await listing.refresh()
		const status = listing.data.value?.tokens.find(item => item.id === token.id)?.status
		if (status === 'revoked' || status === 'expired') revoking.value = undefined
		return
	}
	revoking.value = undefined
	feedback.success(t('tokens.revoke.done', { name: token.name }))
	await listing.refresh()
}

const STATUS_COLOR = { active: 'success', expired: 'neutral', revoked: 'neutral', inactive: 'warning', over_lifetime: 'warning' } as const
const roleItems = computed(() => myRoles.value.map(role => ({ label: role.name, value: role.id })))
const typeItems = computed(() => [
	{ label: t('tokens.type.agent'), description: t('tokens.create.agentHelp'), value: 'agent' as const },
	{ label: t('tokens.type.personal'), description: t('tokens.create.personalHelp'), value: 'personal' as const },
])
</script>

<template>
  <section
    class="space-y-4"
    aria-labelledby="tokens-heading"
  >
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div class="space-y-1">
        <h2
          id="tokens-heading"
          class="text-title font-semibold text-highlighted"
        >
          {{ t('tokens.title') }}
        </h2>
        <p class="text-sm text-muted">
          {{ t('tokens.subtitle') }}
        </p>
      </div>
      <UButton
        icon="i-lucide-plus"
        :label="t('tokens.create.open')"
        :disabled="!canIssue || !policy"
        data-token-create
        @click="openCreate"
      />
    </div>

    <p
      v-if="policy"
      class="text-xs text-muted"
      data-token-policy
    >
      {{ t('tokens.policy.maxLifetime', { n: policy.maxLifetimeDays }, policy.maxLifetimeDays) }}
      {{ elevatedAllowed ? t('tokens.policy.elevatedAllowed') : t(`tokens.policy.deniedBy.${policy.deniedBy ?? 'workspace'}`) }}
    </p>

    <WbLoadError
      v-if="listing.error.value"
      :title="t('tokens.loadError')"
      :error="listing.error.value"
      @retry="listing.refresh()"
    />

    <div
      v-if="listing.data.value && listing.data.value.tokens.length === 0"
      class="rounded-lg border border-default p-6 text-sm text-muted"
      data-tokens-empty
    >
      {{ t('tokens.empty') }}
    </div>
    <ul
      v-else-if="listing.data.value"
      class="divide-y divide-default rounded-lg border border-default"
      :aria-label="t('tokens.title')"
      data-tokens-list
    >
      <li
        v-for="token in listing.data.value.tokens"
        :key="token.id"
        class="space-y-2 px-4 py-3"
        :data-token="token.name"
      >
        <div class="flex flex-wrap items-center gap-2">
          <span class="min-w-0 flex-1">
            <bdi class="text-sm font-medium text-highlighted">{{ token.name }}</bdi>
            <code
              class="ms-2 font-mono text-xs text-muted"
              translate="no"
              data-token-display
            >{{ token.display }}</code>
          </span>
          <UBadge
            color="neutral"
            variant="outline"
            :label="t(`tokens.type.${token.type}`)"
          />
          <UBadge
            :color="STATUS_COLOR[token.status]"
            variant="subtle"
            :label="t(`tokens.status.${token.status}`)"
            :data-token-status="token.status"
          />
          <template v-if="token.status === 'active'">
            <UButton
              size="sm"
              color="neutral"
              variant="ghost"
              icon="i-lucide-pencil"
              :label="t('tokens.edit.open')"
              data-token-edit
              @click="openEdit(token)"
            />
            <UButton
              size="sm"
              color="error"
              variant="ghost"
              icon="i-lucide-ban"
              :label="t('tokens.revoke.open')"
              data-token-revoke
              @click="revoking = token"
            />
          </template>
        </div>
        <p class="text-xs text-muted">
          {{ t('tokens.expires', { date: format.date(token.expiresAt) }) }}
          · {{ token.lastUsedAt ? t('tokens.lastUsed', { date: format.dateTime(token.lastUsedAt) }) : t('tokens.neverUsed') }}
        </p>
        <ul
          v-if="token.permissions.length"
          class="flex flex-wrap gap-1.5"
        >
          <li
            v-for="key in token.permissions"
            :key="key"
            class="rounded-sm bg-elevated px-1.5 py-0.5 font-mono text-xs text-default"
            translate="no"
          >
            {{ key }}
          </li>
        </ul>
      </li>
    </ul>

    <UModal
      v-model:open="createOpen"
      :title="t('tokens.create.title')"
      :description="t('tokens.create.description')"
      :ui="{ content: 'max-w-3xl' }"
    >
      <template #body>
        <form
          id="token-create-form"
          class="space-y-4"
          data-token-form
          @submit.prevent="create()"
        >
          <UFormField
            :label="t('tokens.create.name')"
            :help="t('tokens.create.nameHelp')"
            name="name"
            required
          >
            <UInput
              v-model="name"
              class="w-full"
              data-token-name
            />
          </UFormField>
          <WbChoiceGroup
            v-model="type"
            :legend="t('tokens.create.type')"
            :items="typeItems"
            data-token-type
          />
          <WbChoiceGroup
            v-if="type === 'agent' && roleItems.length"
            v-model="scopeRoles"
            multiple
            :legend="t('tokens.create.roles')"
            :description="t('tokens.create.rolesHelp')"
            :items="roleItems"
            data-token-roles
          />
          <UFormField
            :label="t('tokens.create.days')"
            :help="t('tokens.create.daysHelp', { n: maxDays }, maxDays)"
            :error="daysValid ? undefined : t('tokens.create.daysInvalid', { n: maxDays }, maxDays)"
            name="days"
            required
          >
            <UInput
              v-model.number="days"
              type="number"
              inputmode="numeric"
              :min="1"
              :max="maxDays"
              step="1"
              data-token-days
            />
          </UFormField>
          <PermissionPicker
            v-model="selected"
            :legend="t('tokens.create.permissions')"
            :selectable="ceiling"
          />
          <UAlert
            v-if="elevatedChosen"
            color="warning"
            variant="subtle"
            icon="i-lucide-triangle-alert"
            :title="t('tokens.elevated.title')"
            :description="t('tokens.elevated.description')"
            data-token-elevated-warning
          />
        </form>
      </template>
      <template #footer>
        <!-- 權限說明放在建立按鈕旁邊：表單很長，放在權限表下面要捲到底才看得到，按鈕卻一直看得到。 -->
        <div class="flex w-full flex-wrap items-center justify-end gap-2">
          <p
            class="me-auto text-sm text-muted"
            data-token-permissions-help
          >
            {{ selected.length ? t('tokens.create.permissionsHelp') : t('tokens.create.readOnly') }}
          </p>
          <div class="flex gap-2">
            <UButton
              color="neutral"
              variant="outline"
              :label="t('common.cancel')"
              @click="createOpen = false"
            />
            <UButton
              type="submit"
              form="token-create-form"
              :label="t('tokens.create.submit')"
              :loading="creating.pending.value"
              :disabled="!name.trim() || !daysValid"
              data-token-submit
            />
          </div>
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="revealOpen"
      :title="t('tokens.reveal.title', { name: revealed?.name ?? '' })"
      :dismissible="false"
    >
      <template #body>
        <WbSecretReveal
          v-if="revealed"
          :value="revealed.secret"
          :label="t('tokens.reveal.label')"
          :notice="t('tokens.reveal.notice')"
        />
      </template>
      <template #footer>
        <div class="flex w-full justify-end">
          <UButton
            :label="t('tokens.reveal.done')"
            data-token-reveal-done
            @click="revealOpen = false"
          />
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="editOpen"
      :title="t('tokens.edit.title')"
      :description="t('tokens.edit.description')"
      :ui="{ content: 'max-w-3xl' }"
    >
      <template #body>
        <form
          id="token-edit-form"
          class="space-y-4"
          @submit.prevent="saveEdit()"
        >
          <UFormField
            :label="t('tokens.create.name')"
            name="name"
            required
          >
            <UInput
              v-model="editName"
              class="w-full"
            />
          </UFormField>
          <WbChoiceGroup
            v-if="editing?.type === 'agent' && editRoleItems.length"
            v-model="editRoles"
            multiple
            :legend="t('tokens.create.roles')"
            :description="t('tokens.create.rolesHelp')"
            :items="editRoleItems"
            data-token-edit-roles
          />
          <PermissionPicker
            v-model="editSelected"
            :legend="t('tokens.create.permissions')"
            :selectable="editCeiling"
          />
          <UAlert
            v-if="editIneffective.length"
            color="neutral"
            variant="subtle"
            icon="i-lucide-circle-slash"
            :title="t('tokens.edit.ineffective')"
            data-token-ineffective
          >
            <template #description>
              <ul class="flex flex-wrap gap-1.5">
                <li
                  v-for="key in editIneffective"
                  :key="key"
                  class="rounded-sm bg-elevated px-1.5 py-0.5 font-mono text-xs"
                  translate="no"
                >
                  {{ key }}
                </li>
              </ul>
            </template>
          </UAlert>
          <UAlert
            v-if="editElevated"
            color="warning"
            variant="subtle"
            icon="i-lucide-triangle-alert"
            :title="t('tokens.elevated.title')"
            :description="t('tokens.elevated.description')"
          />
        </form>
      </template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton
            color="neutral"
            variant="outline"
            :label="t('common.cancel')"
            @click="editOpen = false"
          />
          <UButton
            type="submit"
            form="token-edit-form"
            :label="t('common.save')"
            :loading="saving.pending.value"
            :disabled="!editName.trim()"
          />
        </div>
      </template>
    </UModal>

    <WbConfirmDialog
      v-model:open="elevatedConfirmOpen"
      :title="t('tokens.elevated.title')"
      :description="t('tokens.elevated.description')"
      :confirm-label="t('tokens.elevated.confirm')"
      danger
      @confirm="confirmElevated"
    />
    <WbConfirmDialog
      v-model:open="revokeOpen"
      :title="t('tokens.revoke.title', { name: revoking?.name ?? '' })"
      :description="t('tokens.revoke.description')"
      :confirm-label="t('tokens.revoke.submit')"
      danger
      :pending="revocation.pending.value"
      @confirm="revoke"
    />
  </section>
</template>
