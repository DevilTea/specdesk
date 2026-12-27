<script setup lang="ts">
import { computed, onMounted, shallowRef } from 'vue'
import { useI18n } from '#imports'
import type { MemberView, RoleView } from '../../../../src/platform/projects/service'
import WbChoiceGroup from '../../../components/workbench/WbChoiceGroup.vue'
import WbLoadError from '../../../components/workbench/WbLoadError.vue'
import WbConfirmDialog from '../../../components/workbench/WbConfirmDialog.vue'
import { useProject } from '../../../composables/useProject'
import { useMemberTokens } from '../../../composables/useMemberTokens'
import { useResource } from '../../../composables/useResource'
import { useAction } from '../../../composables/useAction'
import { useAccess } from '../../../composables/useAccess'
import { useWorkbenchFeedback } from '../../../composables/useWorkbenchFeedback'
import { useWorkbenchFormat } from '../../../composables/useWorkbenchFormat'

/**
 * 專案成員（P0-18；22 §1.1、§1.2，29 §2）。所有成員都看得到成員和他們的職責；專案管理者（`project.admin`）可以：
 *
 * - 用完整的帳號名稱加成員並給職責（不提供帳號目錄：專案管理者不一定該知道平台上有哪些帳號）；
 * - 改成員的職責；
 * - 移除成員：先列出那位成員目前有效的 token（22 §1.2），確認之後才移除；
 * - 撤銷成員的 token（D200，封存中也可以）。
 *
 * 最後一位專案管理不能被移除或拿掉職責，由伺服器擋下並說明。封存中只能縮減存取（D197）。
 */
const { t } = useI18n()
const context = useProject()
const access = useAccess()
const feedback = useWorkbenchFeedback()
const format = useWorkbenchFormat()

type RolesRead = Readonly<{ roles: RoleView[] }>
const members = useResource(async () => (await $fetch<{ members: MemberView[] }>(context.api('/members'), { cache: 'no-store' })).members, t('members.loadError'))
const roles = useResource(async () => (await $fetch<RolesRead>(context.api('/roles'), { cache: 'no-store' })).roles, t('roles.loadError'))
const roleItems = computed(() => (roles.data.value ?? []).map(role => ({ label: role.name, value: role.id })))
const roleName = computed(() => new Map((roles.data.value ?? []).map(role => [role.id, role.name])))

const canAdd = computed(() => context.isProjectAdmin.value && !context.refusal('project.admin'))
const canReduce = computed(() => context.isProjectAdmin.value && !context.refusal('project.access_reduce'))

onMounted(() => { void members.refresh(); void roles.refresh() })

/** 自己的成員資格變了（例如改了自己的職責），外殼的權限要跟著更新。 */
async function afterChange(accountId: string): Promise<void> {
	await members.refresh()
	if (accountId === access.account.value?.id) await context.refresh()
}

// ---- 加成員 ----
const addOpen = shallowRef(false)
const addUsername = shallowRef('')
const addRoles = shallowRef<string[]>([])
const adding = useAction()
function openAdd(): void {
	addUsername.value = ''
	addRoles.value = []
	addOpen.value = true
}
async function addMember(): Promise<void> {
	const username = addUsername.value.trim()
	if (!username) return
	const done = await adding.run(() => $fetch<{ member: MemberView }>(context.api('/members'), { method: 'POST', body: { account: username, roleIds: addRoles.value } }), t('members.add.failed'))
	if (!done) return
	addOpen.value = false
	feedback.success(t('members.add.done', { name: done.member.username }))
	await afterChange(done.member.accountId)
}

// ---- 改職責 ----
const editing = shallowRef<MemberView>()
const editRoles = shallowRef<string[]>([])
const editOpen = computed({ get: () => editing.value !== undefined, set: (open) => { if (!open) editing.value = undefined } })
const saving = useAction()
function openEdit(member: MemberView): void {
	editRoles.value = [...member.roleIds]
	editing.value = member
}
async function saveRoles(): Promise<void> {
	const member = editing.value
	if (!member) return
	const done = await saving.run(() => $fetch(context.api(`/members/${encodeURIComponent(member.accountId)}`), { method: 'PATCH', body: { roleIds: editRoles.value } }), t('members.edit.failed'))
	if (!done) return
	editing.value = undefined
	feedback.success(t('members.edit.done', { name: member.username }))
	await afterChange(member.accountId)
}

// ---- 成員的 token（列出、撤銷，D200）和移除成員 ----
// 兩個對話框各有自己的清單（`useMemberTokens`）：清單只屬於對話框的那位成員，換人或關閉時舊的回應丟掉，不會填進別人的清單。
const tokenDialog = useMemberTokens(context.api, t('members.tokens.loadFailed'))
const removalList = useMemberTokens(context.api, t('members.tokens.loadFailed'))
const tokensOpen = computed({ get: () => tokenDialog.target.value !== undefined, set: (open) => { if (!open) tokenDialog.clear() } })
function openTokens(member: MemberView): void {
	void tokenDialog.load(member)
}
const revoking = useAction()
async function revoke(token: Readonly<{ id: string; name: string }>): Promise<void> {
	const done = await revoking.run(() => $fetch(context.api(`/tokens/${encodeURIComponent(token.id)}`), { method: 'DELETE' }), t('members.tokens.revokeFailed'))
	if (!done) {
		// 例如別人剛撤銷、或剛到期（D545 (7)）：重讀清單，已經不能用的不再列出。
		await tokenDialog.reload()
		return
	}
	feedback.success(t('members.tokens.revoked', { name: token.name }))
	await tokenDialog.reload()
}

const removeOpen = computed({ get: () => removalList.target.value !== undefined, set: (open) => { if (!open) removalList.clear() } })
/** 受影響的 token 讀好之前不能確認移除（22 §1.2：移除之前要列出來）。 */
const removalListed = computed(() => removalList.tokens.value !== undefined && !removalList.loading.value)
const removal = useAction()
function openRemove(member: MemberView): void {
	void removalList.load(member)
}
async function removeMember(): Promise<void> {
	const member = removalList.target.value
	if (!member || !removalListed.value) return
	const done = await removal.run(() => $fetch(context.api(`/members/${encodeURIComponent(member.accountId)}`), { method: 'DELETE' }), t('members.remove.failed'))
	if (!done) return
	removalList.clear()
	feedback.success(t('members.remove.done', { name: member.username }))
	await afterChange(member.accountId)
}
</script>

<template>
  <section
    class="space-y-4"
    :aria-labelledby="'members-heading'"
  >
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div class="space-y-1">
        <h2
          id="members-heading"
          class="text-title font-semibold text-highlighted"
        >
          {{ t('members.title') }}
        </h2>
        <p class="text-sm text-muted">
          {{ t('members.subtitle') }}
        </p>
      </div>
      <UButton
        v-if="context.isProjectAdmin.value"
        icon="i-lucide-user-plus"
        :label="t('members.add.open')"
        :disabled="!canAdd"
        data-member-add
        @click="openAdd"
      />
    </div>

    <WbLoadError
      v-if="members.error.value"
      :title="t('members.loadError')"
      :error="members.error.value"
      @retry="members.refresh()"
    />

    <ul
      v-if="members.data.value"
      class="divide-y divide-default rounded-lg border border-default"
      :aria-label="t('members.title')"
      data-members-list
    >
      <li
        v-for="member in members.data.value"
        :key="member.accountId"
        class="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3"
        :data-member="member.username"
      >
        <span class="min-w-0 flex-1">
          <span class="block truncate text-sm font-medium text-highlighted">
            <bdi>{{ member.displayName }}</bdi>
          </span>
          <span
            class="block truncate font-mono text-xs text-muted"
            translate="no"
          >{{ member.username }}</span>
        </span>
        <span class="flex flex-wrap gap-1.5">
          <UBadge
            v-if="!member.active"
            color="neutral"
            variant="subtle"
            icon="i-lucide-user-x"
            :label="t('members.inactive')"
          />
          <UBadge
            v-for="roleId in member.roleIds"
            :key="roleId"
            color="neutral"
            variant="outline"
          >
            <bdi>{{ roleName.get(roleId) ?? roleId }}</bdi>
          </UBadge>
          <span
            v-if="member.roleIds.length === 0"
            class="text-xs text-muted"
          >{{ t('members.noRoles') }}</span>
        </span>
        <span
          v-if="context.isProjectAdmin.value"
          class="flex gap-1"
        >
          <UButton
            size="sm"
            color="neutral"
            variant="ghost"
            icon="i-lucide-shield"
            :label="t('members.edit.open')"
            :disabled="!canReduce"
            data-member-edit
            @click="openEdit(member)"
          />
          <UButton
            size="sm"
            color="neutral"
            variant="ghost"
            icon="i-lucide-key-round"
            :label="t('members.tokens.open')"
            data-member-tokens
            @click="openTokens(member)"
          />
          <UButton
            size="sm"
            color="error"
            variant="ghost"
            icon="i-lucide-user-minus"
            :label="t('members.remove.open')"
            :disabled="!canReduce"
            data-member-remove
            @click="openRemove(member)"
          />
        </span>
      </li>
    </ul>

    <UModal
      v-model:open="addOpen"
      :title="t('members.add.title')"
      :description="t('members.add.description')"
    >
      <template #body>
        <form
          id="member-add-form"
          class="space-y-4"
          data-member-add-form
          @submit.prevent="addMember"
        >
          <UFormField
            :label="t('members.add.username')"
            :help="t('members.add.usernameHelp')"
            name="username"
            required
          >
            <UInput
              v-model="addUsername"
              class="w-full"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
              data-member-add-username
            />
          </UFormField>
          <WbChoiceGroup
            v-model="addRoles"
            multiple
            :legend="t('members.rolesLegend')"
            :items="roleItems"
            data-member-add-roles
          />
        </form>
      </template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton
            color="neutral"
            variant="outline"
            :label="t('common.cancel')"
            @click="addOpen = false"
          />
          <UButton
            type="submit"
            form="member-add-form"
            :label="t('members.add.submit')"
            :loading="adding.pending.value"
            :disabled="!addUsername.trim()"
            data-member-add-submit
          />
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="editOpen"
      :title="t('members.edit.title', { name: editing?.username ?? '' })"
      :description="t('members.edit.description')"
    >
      <template #body>
        <form
          id="member-edit-form"
          @submit.prevent="saveRoles"
        >
          <WbChoiceGroup
            v-model="editRoles"
            multiple
            :legend="t('members.rolesLegend')"
            :items="roleItems"
            data-member-edit-roles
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
            form="member-edit-form"
            :label="t('common.save')"
            :loading="saving.pending.value"
            data-member-edit-submit
          />
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="tokensOpen"
      :title="t('members.tokens.title', { name: tokenDialog.target.value?.username ?? '' })"
      :description="t('members.tokens.description')"
    >
      <template #body>
        <p
          v-if="tokenDialog.loading.value"
          class="text-sm text-muted"
          role="status"
        >
          {{ t('common.loading') }}
        </p>
        <WbLoadError
          v-else-if="tokenDialog.error.value"
          :title="t('members.tokens.loadFailed')"
          :error="tokenDialog.error.value"
          @retry="tokenDialog.reload()"
        />
        <p
          v-else-if="tokenDialog.tokens.value && tokenDialog.tokens.value.length === 0"
          class="text-sm text-muted"
        >
          {{ t('members.tokens.none') }}
        </p>
        <ul
          v-else-if="tokenDialog.tokens.value"
          class="divide-y divide-default text-sm"
          data-member-token-list
        >
          <li
            v-for="token in tokenDialog.tokens.value"
            :key="token.id"
            class="flex flex-wrap items-center gap-3 py-2"
          >
            <span class="min-w-0 flex-1">
              <bdi class="font-medium text-highlighted">{{ token.name }}</bdi>
              <span class="block text-xs text-muted">{{ t(`tokens.type.${token.type}`) }} · {{ t('tokens.expires', { date: format.date(token.expiresAt) }) }}</span>
            </span>
            <UButton
              size="sm"
              color="error"
              variant="outline"
              :label="t('tokens.revoke.open')"
              :loading="revoking.pending.value"
              :data-member-token-revoke="token.name"
              @click="revoke(token)"
            />
          </li>
        </ul>
      </template>
    </UModal>

    <WbConfirmDialog
      v-model:open="removeOpen"
      :title="t('members.remove.title', { name: removalList.target.value?.username ?? '' })"
      :description="t('members.remove.description')"
      :confirm-label="t('members.remove.submit')"
      danger
      :pending="removal.pending.value"
      :confirm-disabled="!removalListed"
      @confirm="removeMember"
    >
      <div
        class="space-y-2 text-sm"
        data-member-remove-tokens
      >
        <p class="font-medium text-highlighted">
          {{ t('members.remove.affected') }}
        </p>
        <p
          v-if="removalList.loading.value"
          class="text-muted"
          role="status"
        >
          {{ t('common.loading') }}
        </p>
        <WbLoadError
          v-else-if="removalList.error.value"
          :title="t('members.remove.listFailed')"
          :error="removalList.error.value"
          @retry="removalList.reload()"
        />
        <p
          v-else-if="removalList.tokens.value && removalList.tokens.value.length === 0"
          class="text-muted"
        >
          {{ t('members.tokens.none') }}
        </p>
        <ul
          v-else-if="removalList.tokens.value"
          class="list-disc space-y-1 ps-5"
        >
          <li
            v-for="token in removalList.tokens.value"
            :key="token.id"
          >
            <bdi>{{ token.name }}</bdi> <span class="text-muted">({{ t(`tokens.type.${token.type}`) }})</span>
          </li>
        </ul>
      </div>
    </WbConfirmDialog>
  </section>
</template>
