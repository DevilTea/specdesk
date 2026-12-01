<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import { navigateTo, useI18n } from '#imports'
import type { ProjectView } from '../../src/platform/projects/service'
import { CREATOR_DEFAULT_TEMPLATES, type RoleTemplateId } from '../../src/platform/projects/permissions'
import WbChoiceGroup from '../components/workbench/WbChoiceGroup.vue'
import WorkbenchPage from '../components/workbench/WorkbenchPage.vue'
import { useAccess } from '../composables/useAccess'
import { useAction } from '../composables/useAction'
import { useWorkbenchFeedback } from '../composables/useWorkbenchFeedback'

/**
 * 建立專案（P0-18；29 §1、§2、§6，D131、D192、D196）。平台設定允許的人（`policy.projectCreators`）才看得到入口，建立時
 * 伺服器照樣重新檢查。
 *
 * - slug：1–40 個小寫英數字和 `-`，開頭和結尾是英數字，建立後不能改（D196）。從名稱帶出建議，可以自己改；格式由伺服器檢查。
 * - 建立者預設得到「專案管理」和「專案設定」兩個職責，可以取消，或改指派給別人（D131，填完整的帳號名稱）。
 *
 * 建立之後專案在「設定中」，下一步是 G0（29 §6）：我是成員時直接打開專案的 G0 精靈。
 */
const { t } = useI18n()
const access = useAccess()
const feedback = useWorkbenchFeedback()

const allowed = computed(() => access.session.value?.capabilities.createProjects === true)
const name = shallowRef('')
const slug = shallowRef('')
const slugEdited = shallowRef(false)
const assignee = shallowRef<'me' | 'other'>('me')
const otherUsername = shallowRef('')
const templates = shallowRef<RoleTemplateId[]>([...CREATOR_DEFAULT_TEMPLATES])
const creating = useAction()

/** 從名稱建議 slug：只留小寫英數字，其他換成 `-`，最多 40 個字元（D196）。 */
function suggestSlug(value: string): string {
	return value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 40).replace(/-+$/u, '')
}
watch(name, (value) => { if (!slugEdited.value) slug.value = suggestSlug(value) })

const slugLooksValid = computed(() => /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u.test(slug.value))
const canSubmit = computed(() => allowed.value && name.value.trim() !== '' && slugLooksValid.value && (assignee.value === 'me' || otherUsername.value.trim() !== ''))
const templateItems = computed(() => CREATOR_DEFAULT_TEMPLATES.map(id => ({ value: id, label: t(`newProject.templates.${id}`) })))
const assigneeItems = computed(() => [
	{ value: 'me' as const, label: t('newProject.assignee.me') },
	{ value: 'other' as const, label: t('newProject.assignee.other') },
])

async function create(): Promise<void> {
	if (!canSubmit.value) return
	const account = assignee.value === 'me' ? access.account.value?.username : otherUsername.value.trim()
	if (!account) return
	const done = await creating.run(
		() => $fetch<{ project: ProjectView }>('/api/projects', { method: 'POST', body: { name: name.value.trim(), slug: slug.value, assignments: [{ account, templates: templates.value }] } }),
		t('newProject.failed'),
	)
	if (!done) return
	feedback.success(t('newProject.done', { name: done.project.name }))
	const mine = assignee.value === 'me' && templates.value.length > 0
	await navigateTo(mine ? `/projects/${encodeURIComponent(done.project.slug)}/setup` : access.isAdmin.value ? '/admin/projects' : '/')
}
</script>

<template>
  <WorkbenchPage
    id="new-project"
    :title="t('newProject.title')"
  >
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto w-full max-w-2xl space-y-4 px-4 pt-6 pb-8 sm:px-6">
        <div class="space-y-1">
          <h1 class="text-headline font-semibold text-highlighted">
            {{ t('newProject.title') }}
          </h1>
          <p class="text-sm text-muted">
            {{ t('newProject.subtitle') }}
          </p>
        </div>

        <UAlert
          v-if="!allowed"
          color="neutral"
          variant="subtle"
          icon="i-lucide-lock"
          :description="t('newProject.notAllowed')"
          data-new-project-not-allowed
        />

        <form
          v-else
          class="space-y-4 rounded-lg border border-default p-4"
          data-new-project-form
          @submit.prevent="create"
        >
          <UFormField
            :label="t('newProject.name')"
            name="name"
            required
          >
            <UInput
              v-model="name"
              class="w-full"
              data-new-project-name
            />
          </UFormField>
          <UFormField
            :label="t('newProject.slug')"
            :help="t('newProject.slugHelp')"
            :error="slug && !slugLooksValid ? t('newProject.slugInvalid') : undefined"
            name="slug"
            required
          >
            <UInput
              v-model="slug"
              class="w-full font-mono"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
              data-new-project-slug
              @input="slugEdited = true"
            />
          </UFormField>
          <WbChoiceGroup
            v-model="assignee"
            :legend="t('newProject.assignee.legend')"
            :description="t('newProject.assignee.help')"
            :items="assigneeItems"
            data-new-project-assignee
          />
          <UFormField
            v-if="assignee === 'other'"
            :label="t('newProject.assignee.username')"
            name="assignee"
            required
          >
            <UInput
              v-model="otherUsername"
              class="w-full"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
              data-new-project-assignee-username
            />
          </UFormField>
          <WbChoiceGroup
            v-model="templates"
            multiple
            :legend="t('newProject.templates.legend')"
            :items="templateItems"
            data-new-project-templates
          />
          <UButton
            type="submit"
            :label="t('newProject.submit')"
            :loading="creating.pending.value"
            :disabled="!canSubmit"
            data-new-project-submit
          />
        </form>
      </div>
    </div>
  </WorkbenchPage>
</template>
