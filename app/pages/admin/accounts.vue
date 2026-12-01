<script setup lang="ts">
import { computed, onMounted, shallowRef } from 'vue'
import { useI18n } from '#imports'
import type { AccountView } from '../../../src/platform/accounts/service'
import WorkbenchPage from '../../components/workbench/WorkbenchPage.vue'
import WbLoadError from '../../components/workbench/WbLoadError.vue'
import WbConfirmDialog from '../../components/workbench/WbConfirmDialog.vue'
import WbSecretReveal from '../../components/workbench/WbSecretReveal.vue'
import WbChoiceGroup from '../../components/workbench/WbChoiceGroup.vue'
import { describeFetchError, type FetchErrorDetails } from '../../utils/fetch-error'
import { useAccess } from '../../composables/useAccess'
import { useResource } from '../../composables/useResource'
import { useAction } from '../../composables/useAction'
import { useWorkbenchFeedback } from '../../composables/useWorkbenchFeedback'
import { useWorkbenchFormat } from '../../composables/useWorkbenchFormat'

/**
 * 平台帳號（P0-18；29 §2、§3，D187、D195）。只給平台管理員，而且只在 loopback 或 https 的 origin 上（回應帶一次性的設定
 * 連結）；其他情況伺服器拒絕，這裡顯示原因。
 *
 * - 建立帳號：回應帶一次性的設定連結，只在這一頁顯示一次，交給本人設定密碼。
 * - 修改顯示名稱、email 和平台管理員身分。
 * - 停用（只是旗標，可以恢復；session 立即失效）和恢復，都要先確認。停用之前列出他在各專案受影響的 token（22 §1.2
 *   〔推得：D85、D123〕：停用時一併撤銷，恢復後也不會回來），以及會變成「沒有人管理」的專案（D187）；清單讀好之前不能確認。
 * - 重新產生設定連結就是重設密碼：清掉目前的密碼、讓所有 session 失效，記進平台 audit log（D195、D187），要先確認。
 */
const { t } = useI18n()
const access = useAccess()
const feedback = useWorkbenchFeedback()
const format = useWorkbenchFormat()

const accounts = useResource(async () => (await $fetch<{ accounts: AccountView[] }>('/api/platform/accounts', { cache: 'no-store' })).accounts, t('adminAccounts.loadError'))
onMounted(() => { void accounts.refresh() })

/** 只出現一次的設定連結（29 §3）：關閉提示就丟掉。 */
type IssuedLink = Readonly<{ username: string; url: string; expiresAt: string }>
const issued = shallowRef<IssuedLink>()
const issuedOpen = computed({ get: () => issued.value !== undefined, set: (open) => { if (!open) issued.value = undefined } })

// ---- 建立 ----
const createOpen = shallowRef(false)
const username = shallowRef('')
const displayName = shallowRef('')
const email = shallowRef('')
/** 平台管理員身分，用一個可以切換的選項（`WbChoiceGroup` 的多選）：勾了是 `['admin']`。 */
const makeAdmin = shallowRef<'admin'[]>([])
const adminItems = computed(() => [{ value: 'admin' as const, label: t('adminAccounts.fields.admin'), description: t('adminAccounts.fields.adminHelp') }])
const creating = useAction()
function openCreate(): void {
	username.value = ''
	displayName.value = ''
	email.value = ''
	makeAdmin.value = []
	createOpen.value = true
}
async function create(): Promise<void> {
	if (!username.value.trim()) return
	const body = { username: username.value.trim(), ...(displayName.value.trim() ? { displayName: displayName.value.trim() } : {}), ...(email.value.trim() ? { email: email.value.trim() } : {}), admin: makeAdmin.value.includes('admin') }
	const done = await creating.run(() => $fetch<{ account: AccountView; setupLink: { url: string; expiresAt: string } }>('/api/platform/accounts', { method: 'POST', body }), t('adminAccounts.create.failed'))
	if (!done) return
	createOpen.value = false
	issued.value = { username: done.account.username, ...done.setupLink }
	await accounts.refresh()
}

// ---- 修改 ----
const editing = shallowRef<AccountView>()
const editDisplayName = shallowRef('')
const editEmail = shallowRef('')
const editAdmin = shallowRef<'admin'[]>([])
const editOpen = computed({ get: () => editing.value !== undefined, set: (open) => { if (!open) editing.value = undefined } })
const saving = useAction()
function openEdit(account: AccountView): void {
	editDisplayName.value = account.displayName
	editEmail.value = account.email ?? ''
	editAdmin.value = account.admin ? ['admin'] : []
	editing.value = account
}
async function saveEdit(): Promise<void> {
	const account = editing.value
	if (!account) return
	const body = { displayName: editDisplayName.value.trim(), email: editEmail.value.trim() || null, admin: editAdmin.value.includes('admin') }
	const done = await saving.run(() => $fetch(`/api/platform/accounts/${encodeURIComponent(account.id)}`, { method: 'PATCH', body }), t('adminAccounts.edit.failed'))
	if (!done) return
	editing.value = undefined
	feedback.success(t('adminAccounts.edit.done', { name: account.username }))
	await accounts.refresh()
	if (account.id === access.account.value?.id) await access.reload()
}

// ---- 停用、恢復、重新產生設定連結（都要先確認） ----
type Pending = Readonly<{ kind: 'deactivate' | 'restore' | 'reset'; account: AccountView }>
const confirming = shallowRef<Pending>()
const confirmOpen = computed({ get: () => confirming.value !== undefined, set: (open) => { if (!open) confirming.value = undefined } })
const acting = useAction()

type Impact = Readonly<{
	tokens: readonly Readonly<{ id: string; name: string; type: 'agent' | 'personal'; expiresAt: string; project: Readonly<{ slug: string; name: string }> }>[]
	unmanagedProjects: readonly Readonly<{ id: string; slug: string; name: string }>[]
}>
/** 停用前要列出的影響；讀好之前（或讀取失敗時）不能確認停用。只屬於 `impactFor` 那個帳號，換人時舊的回應丟掉。 */
const impact = shallowRef<Impact>()
const impactError = shallowRef<FetchErrorDetails>()
const impactLoading = shallowRef(false)
let impactFor = ''
async function loadImpact(account: AccountView): Promise<void> {
	impactFor = account.id
	impact.value = undefined
	impactError.value = undefined
	impactLoading.value = true
	try {
		const read = await $fetch<Impact>(`/api/platform/accounts/${encodeURIComponent(account.id)}/deactivation-impact`, { cache: 'no-store' })
		if (impactFor === account.id) impact.value = read
	}
	catch (cause) {
		if (impactFor === account.id) impactError.value = describeFetchError(cause, t('adminAccounts.deactivate.impactFailed'))
	}
	finally {
		if (impactFor === account.id) impactLoading.value = false
	}
}
function openConfirm(kind: Pending['kind'], account: AccountView): void {
	confirming.value = { kind, account }
	impactFor = ''
	impact.value = undefined
	if (kind === 'deactivate') void loadImpact(account)
}
const confirmBlocked = computed(() => confirming.value?.kind === 'deactivate' && (impactLoading.value || !impact.value))

async function confirmAction(): Promise<void> {
	const target = confirming.value
	if (!target || confirmBlocked.value) return
	const path = `/api/platform/accounts/${encodeURIComponent(target.account.id)}`
	if (target.kind === 'reset') {
		const done = await acting.run(() => $fetch<{ setupLink: { url: string; expiresAt: string } }>(`${path}/setup-link`, { method: 'POST', body: {} }), t('adminAccounts.reset.failed'))
		if (!done) return
		confirming.value = undefined
		issued.value = { username: target.account.username, ...done.setupLink }
	}
	else {
		const done = await acting.run(() => $fetch(path, { method: 'PATCH', body: { active: target.kind === 'restore' } }), t(`adminAccounts.${target.kind}.failed`))
		if (!done) return
		confirming.value = undefined
		feedback.success(t(`adminAccounts.${target.kind}.done`, { name: target.account.username }))
	}
	await accounts.refresh()
}
</script>

<template>
  <WorkbenchPage
    id="admin-accounts"
    :title="t('adminAccounts.title')"
  >
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto w-full max-w-6xl space-y-4 px-4 pt-6 pb-8 sm:px-6">
        <div class="flex flex-wrap items-end justify-between gap-3">
          <div class="space-y-1">
            <h1 class="text-headline font-semibold text-highlighted">
              {{ t('adminAccounts.title') }}
            </h1>
            <p class="text-sm text-muted">
              {{ t('adminAccounts.subtitle') }}
            </p>
          </div>
          <UButton
            icon="i-lucide-user-plus"
            :label="t('adminAccounts.create.open')"
            :disabled="!accounts.data.value"
            data-account-create
            @click="openCreate"
          />
        </div>

        <WbLoadError
          v-if="accounts.error.value"
          :title="t('adminAccounts.loadError')"
          :error="accounts.error.value"
          @retry="accounts.refresh()"
        />

        <ul
          v-if="accounts.data.value"
          class="divide-y divide-default rounded-lg border border-default"
          :aria-label="t('adminAccounts.title')"
          data-accounts-list
        >
          <li
            v-for="account in accounts.data.value"
            :key="account.id"
            class="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3"
            :data-account="account.username"
          >
            <span class="min-w-0 flex-1">
              <span class="block truncate text-sm font-medium text-highlighted">
                <bdi>{{ account.displayName }}</bdi>
              </span>
              <span
                class="block truncate font-mono text-xs text-muted"
                translate="no"
              >{{ account.username }}<template v-if="account.email"> · {{ account.email }}</template></span>
            </span>
            <span class="flex flex-wrap gap-1.5">
              <UBadge
                v-if="account.admin"
                color="primary"
                variant="subtle"
                icon="i-lucide-shield-check"
                :label="t('adminAccounts.badge.admin')"
              />
              <UBadge
                v-if="!account.active"
                color="neutral"
                variant="subtle"
                icon="i-lucide-user-x"
                :label="t('adminAccounts.badge.inactive')"
                data-account-inactive
              />
              <UBadge
                v-else-if="!account.passwordSet"
                color="warning"
                variant="subtle"
                icon="i-lucide-key-round"
                :label="account.setupLinkExpiresAt ? t('adminAccounts.badge.linkPending', { date: format.dateTime(account.setupLinkExpiresAt) }) : t('adminAccounts.badge.noPassword')"
              />
            </span>
            <span class="flex gap-1">
              <UButton
                size="sm"
                color="neutral"
                variant="ghost"
                icon="i-lucide-pencil"
                :label="t('adminAccounts.edit.open')"
                data-account-edit
                @click="openEdit(account)"
              />
              <UButton
                size="sm"
                color="neutral"
                variant="ghost"
                icon="i-lucide-link"
                :label="t('adminAccounts.reset.open')"
                :disabled="!account.active"
                data-account-reset
                @click="openConfirm('reset', account)"
              />
              <UButton
                v-if="account.active"
                size="sm"
                color="error"
                variant="ghost"
                icon="i-lucide-user-x"
                :label="t('adminAccounts.deactivate.open')"
                data-account-deactivate
                @click="openConfirm('deactivate', account)"
              />
              <UButton
                v-else
                size="sm"
                color="neutral"
                variant="ghost"
                icon="i-lucide-user-check"
                :label="t('adminAccounts.restore.open')"
                data-account-restore
                @click="openConfirm('restore', account)"
              />
            </span>
          </li>
        </ul>
      </div>
    </div>

    <UModal
      v-model:open="createOpen"
      :title="t('adminAccounts.create.title')"
      :description="t('adminAccounts.create.description')"
    >
      <template #body>
        <form
          id="account-create-form"
          class="space-y-4"
          data-account-create-form
          @submit.prevent="create"
        >
          <UFormField
            :label="t('adminAccounts.fields.username')"
            :help="t('adminAccounts.fields.usernameHelp')"
            name="username"
            required
          >
            <UInput
              v-model="username"
              class="w-full"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
              data-account-username
            />
          </UFormField>
          <UFormField
            :label="t('adminAccounts.fields.displayName')"
            name="display-name"
          >
            <UInput
              v-model="displayName"
              class="w-full"
              data-account-display-name
            />
          </UFormField>
          <UFormField
            :label="t('adminAccounts.fields.email')"
            name="email"
          >
            <UInput
              v-model="email"
              type="email"
              class="w-full"
            />
          </UFormField>
          <WbChoiceGroup
            v-model="makeAdmin"
            multiple
            :legend="t('adminAccounts.fields.role')"
            :items="adminItems"
            data-account-admin
          />
        </form>
      </template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton
            color="neutral"
            variant="outline"
            :label="t('common.cancel')"
            @click="createOpen = false"
          />
          <UButton
            type="submit"
            form="account-create-form"
            :label="t('adminAccounts.create.submit')"
            :loading="creating.pending.value"
            :disabled="!username.trim()"
            data-account-create-submit
          />
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="issuedOpen"
      :title="t('adminAccounts.link.title', { name: issued?.username ?? '' })"
      :dismissible="false"
    >
      <template #body>
        <div
          v-if="issued"
          class="space-y-2"
        >
          <WbSecretReveal
            :value="issued.url"
            :label="t('adminAccounts.link.label')"
            :notice="t('adminAccounts.link.notice')"
          />
          <p class="text-xs text-muted">
            {{ t('adminAccounts.link.expires', { date: format.dateTime(issued.expiresAt) }) }}
          </p>
        </div>
      </template>
      <template #footer>
        <div class="flex w-full justify-end">
          <UButton
            :label="t('adminAccounts.link.done')"
            data-account-link-done
            @click="issuedOpen = false"
          />
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="editOpen"
      :title="t('adminAccounts.edit.title', { name: editing?.username ?? '' })"
    >
      <template #body>
        <form
          id="account-edit-form"
          class="space-y-4"
          @submit.prevent="saveEdit"
        >
          <UFormField
            :label="t('adminAccounts.fields.displayName')"
            name="display-name"
          >
            <UInput
              v-model="editDisplayName"
              class="w-full"
            />
          </UFormField>
          <UFormField
            :label="t('adminAccounts.fields.email')"
            name="email"
          >
            <UInput
              v-model="editEmail"
              type="email"
              class="w-full"
            />
          </UFormField>
          <WbChoiceGroup
            v-model="editAdmin"
            multiple
            :legend="t('adminAccounts.fields.role')"
            :items="adminItems"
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
            form="account-edit-form"
            :label="t('common.save')"
            :loading="saving.pending.value"
          />
        </div>
      </template>
    </UModal>

    <WbConfirmDialog
      v-model:open="confirmOpen"
      :title="confirming ? t(`adminAccounts.${confirming.kind}.title`, { name: confirming.account.username }) : ''"
      :description="confirming ? t(`adminAccounts.${confirming.kind}.description`) : ''"
      :confirm-label="confirming ? t(`adminAccounts.${confirming.kind}.submit`) : ''"
      :danger="confirming?.kind !== 'restore'"
      :pending="acting.pending.value"
      :confirm-disabled="confirmBlocked"
      @confirm="confirmAction"
    >
      <div
        v-if="confirming?.kind === 'deactivate'"
        class="space-y-3 text-sm"
        data-account-impact
      >
        <p
          v-if="impactLoading"
          class="text-muted"
          role="status"
        >
          {{ t('common.loading') }}
        </p>
        <WbLoadError
          v-else-if="impactError"
          :title="t('adminAccounts.deactivate.impactFailed')"
          :error="impactError"
          @retry="loadImpact(confirming.account)"
        />
        <template v-else-if="impact">
          <div class="space-y-1">
            <p class="font-medium text-highlighted">
              {{ t('adminAccounts.deactivate.tokens') }}
            </p>
            <p
              v-if="impact.tokens.length === 0"
              class="text-muted"
            >
              {{ t('members.tokens.none') }}
            </p>
            <ul
              v-else
              class="list-disc space-y-1 ps-5"
              data-account-impact-tokens
            >
              <li
                v-for="token in impact.tokens"
                :key="token.id"
              >
                <bdi>{{ token.name }}</bdi>
                <span class="text-muted">（{{ t(`tokens.type.${token.type}`) }} · <bdi>{{ token.project.name }}</bdi>）</span>
              </li>
            </ul>
          </div>
          <div
            v-if="impact.unmanagedProjects.length"
            class="space-y-1"
            data-account-impact-unmanaged
          >
            <p class="font-medium text-highlighted">
              {{ t('adminAccounts.deactivate.unmanaged') }}
            </p>
            <ul class="list-disc space-y-1 ps-5">
              <li
                v-for="project in impact.unmanagedProjects"
                :key="project.id"
              >
                <bdi>{{ project.name }}</bdi>
              </li>
            </ul>
          </div>
        </template>
      </div>
    </WbConfirmDialog>
  </WorkbenchPage>
</template>
