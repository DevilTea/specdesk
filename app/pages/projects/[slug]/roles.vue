<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import { useI18n } from '#imports'
import type { RoleView } from '../../../../src/platform/projects/service'
import type { ProjectPermissionKey, RoleTemplate } from '../../../../src/platform/projects/permissions'
import WbLoadError from '../../../components/workbench/WbLoadError.vue'
import WbConfirmDialog from '../../../components/workbench/WbConfirmDialog.vue'
import PermissionPicker from '../../../components/projects/PermissionPicker.vue'
import { useProject } from '../../../composables/useProject'
import { useResource } from '../../../composables/useResource'
import { useAction } from '../../../composables/useAction'
import { useWorkbenchFeedback } from '../../../composables/useWorkbenchFeedback'

/**
 * 專案的職責（P0-18；22 §1.1、D122）：所有成員都看得到職責、權限 key 和撰寫指引。專案管理者可以新增（從平台範本開始，
 * 或自己勾權限）、修改和刪除職責。範本只是起點：建立之後的職責和自訂的沒有差別。封存中只能拿掉權限（D197），拿掉最後
 * 一位專案管理的 `project.admin` 會被伺服器擋下。
 */
const { t } = useI18n()
const context = useProject()
const feedback = useWorkbenchFeedback()

type RolesRead = Readonly<{ roles: RoleView[]; permissionKeys: ProjectPermissionKey[]; templates: RoleTemplate[] }>
const catalog = useResource(() => $fetch<RolesRead>(context.api('/roles'), { cache: 'no-store' }), t('roles.loadError'))
const canCreate = computed(() => context.isProjectAdmin.value && !context.refusal('project.admin'))
const canEdit = computed(() => context.isProjectAdmin.value && !context.refusal('project.access_reduce'))

onMounted(() => { void catalog.refresh() })

// ---- 新增或修改（同一個表單） ----
const formOpen = shallowRef(false)
const editingId = shallowRef<string>()
const name = shallowRef('')
const guidance = shallowRef('')
const NO_TEMPLATE = 'none'
const template = shallowRef<string>(NO_TEMPLATE)
const permissions = shallowRef<ProjectPermissionKey[]>([])
const saving = useAction()

const templateItems = computed(() => [
	{ label: t('roles.form.noTemplate'), value: NO_TEMPLATE },
	...(catalog.data.value?.templates ?? []).map(item => ({ label: item.name, value: item.id })),
])
// 選範本時帶入範本的名稱和權限，之後可以再改。
watch(template, (id) => {
	const chosen = catalog.data.value?.templates.find(item => item.id === id)
	if (!chosen || editingId.value) return
	if (!name.value.trim()) name.value = chosen.name
	permissions.value = [...chosen.permissions]
})

function openCreate(): void {
	editingId.value = undefined
	name.value = ''
	guidance.value = ''
	template.value = NO_TEMPLATE
	permissions.value = []
	formOpen.value = true
}

function openEdit(role: RoleView): void {
	editingId.value = role.id
	name.value = role.name
	guidance.value = role.guidance
	template.value = NO_TEMPLATE
	permissions.value = [...role.permissions]
	formOpen.value = true
}

async function save(): Promise<void> {
	const id = editingId.value
	const body = { name: name.value.trim(), permissions: permissions.value, guidance: guidance.value }
	const done = await saving.run(
		() => id
			? $fetch(context.api(`/roles/${encodeURIComponent(id)}`), { method: 'PATCH', body })
			: $fetch(context.api('/roles'), { method: 'POST', body: { ...body, ...(template.value !== NO_TEMPLATE ? { template: template.value } : {}) } }),
		id ? t('roles.form.updateFailed') : t('roles.form.createFailed'),
	)
	if (!done) return
	formOpen.value = false
	feedback.success(id ? t('roles.form.updated', { name: body.name }) : t('roles.form.created', { name: body.name }))
	await catalog.refresh()
	// 職責的權限變了，我的權限可能跟著變。
	await context.refresh()
}

// ---- 刪除 ----
const deleting = shallowRef<RoleView>()
const deleteOpen = computed({ get: () => deleting.value !== undefined, set: (open) => { if (!open) deleting.value = undefined } })
const removal = useAction()
async function deleteRole(): Promise<void> {
	const role = deleting.value
	if (!role) return
	const done = await removal.run(() => $fetch(context.api(`/roles/${encodeURIComponent(role.id)}`), { method: 'DELETE' }), t('roles.delete.failed'))
	if (!done) return
	deleting.value = undefined
	feedback.success(t('roles.delete.done', { name: role.name }))
	await catalog.refresh()
	await context.refresh()
}
</script>

<template>
  <section
    class="space-y-4"
    aria-labelledby="roles-heading"
  >
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div class="space-y-1">
        <h2
          id="roles-heading"
          class="text-title font-semibold text-highlighted"
        >
          {{ t('roles.title') }}
        </h2>
        <p class="text-sm text-muted">
          {{ t('roles.subtitle') }}
        </p>
      </div>
      <UButton
        v-if="context.isProjectAdmin.value"
        icon="i-lucide-plus"
        :label="t('roles.form.openCreate')"
        :disabled="!canCreate"
        data-role-create
        @click="openCreate"
      />
    </div>

    <WbLoadError
      v-if="catalog.error.value"
      :title="t('roles.loadError')"
      :error="catalog.error.value"
      @retry="catalog.refresh()"
    />

    <ul
      v-if="catalog.data.value"
      class="space-y-3"
      :aria-label="t('roles.title')"
      data-roles-list
    >
      <li
        v-for="role in catalog.data.value.roles"
        :key="role.id"
        class="space-y-2 rounded-lg border border-default p-4"
        :data-role="role.name"
      >
        <div class="flex flex-wrap items-center gap-2">
          <h3 class="min-w-0 flex-1 text-sm font-semibold text-highlighted">
            <bdi>{{ role.name }}</bdi>
          </h3>
          <template v-if="context.isProjectAdmin.value">
            <UButton
              size="sm"
              color="neutral"
              variant="ghost"
              icon="i-lucide-pencil"
              :label="t('roles.form.openEdit')"
              :disabled="!canEdit"
              data-role-edit
              @click="openEdit(role)"
            />
            <UButton
              size="sm"
              color="error"
              variant="ghost"
              icon="i-lucide-trash-2"
              :label="t('roles.delete.open')"
              :disabled="!canEdit"
              data-role-delete
              @click="deleting = role"
            />
          </template>
        </div>
        <ul
          v-if="role.permissions.length"
          class="flex flex-wrap gap-1.5"
        >
          <li
            v-for="key in role.permissions"
            :key="key"
            class="rounded-sm bg-elevated px-1.5 py-0.5 font-mono text-xs text-default"
            translate="no"
          >
            {{ key }}
          </li>
        </ul>
        <p
          v-else
          class="text-xs text-muted"
        >
          {{ t('roles.noPermissions') }}
        </p>
        <p
          v-if="role.guidance"
          class="text-sm whitespace-pre-wrap text-toned"
        >
          {{ role.guidance }}
        </p>
      </li>
    </ul>

    <UModal
      v-model:open="formOpen"
      :title="editingId ? t('roles.form.editTitle') : t('roles.form.createTitle')"
      :description="t('roles.form.description')"
      :ui="{ content: 'max-w-3xl' }"
    >
      <template #body>
        <form
          id="role-form"
          class="space-y-4"
          data-role-form
          @submit.prevent="save"
        >
          <UFormField
            v-if="!editingId"
            :label="t('roles.form.template')"
            :help="t('roles.form.templateHelp')"
            name="template"
          >
            <USelect
              v-model="template"
              :items="templateItems"
              class="w-full"
              data-role-template
            />
          </UFormField>
          <UFormField
            :label="t('roles.form.name')"
            name="name"
            required
          >
            <UInput
              v-model="name"
              class="w-full"
              data-role-name
            />
          </UFormField>
          <PermissionPicker
            v-model="permissions"
            :legend="t('roles.form.permissions')"
          />
          <UFormField
            :label="t('roles.form.guidance')"
            :help="t('roles.form.guidanceHelp')"
            name="guidance"
          >
            <UTextarea
              v-model="guidance"
              class="w-full"
              :rows="4"
              autoresize
              data-role-guidance
            />
          </UFormField>
        </form>
      </template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton
            color="neutral"
            variant="outline"
            :label="t('common.cancel')"
            @click="formOpen = false"
          />
          <UButton
            type="submit"
            form="role-form"
            :label="t('common.save')"
            :loading="saving.pending.value"
            :disabled="!name.trim()"
            data-role-submit
          />
        </div>
      </template>
    </UModal>

    <WbConfirmDialog
      v-model:open="deleteOpen"
      :title="t('roles.delete.title', { name: deleting?.name ?? '' })"
      :description="t('roles.delete.description')"
      :confirm-label="t('roles.delete.submit')"
      danger
      :pending="removal.pending.value"
      @confirm="deleteRole"
    />
  </section>
</template>
