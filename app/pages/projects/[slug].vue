<script setup lang="ts">
import { computed, onMounted, watch } from 'vue'
import { navigateTo, useI18n, useRoute } from '#imports'
import type { NavigationMenuItem } from '@nuxt/ui'
import WorkbenchPage from '../../components/workbench/WorkbenchPage.vue'
import WbLoadError from '../../components/workbench/WbLoadError.vue'
import ProjectStateBadges from '../../components/projects/ProjectStateBadges.vue'
import { provideInboxUnread } from '../../composables/useInboxUnread'
import { provideProject } from '../../composables/useProject'
import { useAccess } from '../../composables/useAccess'
import { useAction } from '../../composables/useAction'
import { useWorkbenchFeedback } from '../../composables/useWorkbenchFeedback'
import { useWorkbenchFormat } from '../../composables/useWorkbenchFormat'
import { httpsTokenExpiryReminder } from '../../utils/credential-expiry'
import { unreadBadge } from '../../utils/inbox-view'

/**
 * 專案的外殼（P0-18）：讀一次專案和我的成員資格（`GET /api/projects/:slug`），用 provide 給底下每一頁（`useProject`），
 * 並放專案的分頁、狀態徽章和橫幅。
 *
 * - 不存在、已刪除或不是成員的人得到 404，畫面只說找不到，不分辨是哪一種。不是成員的平台管理員看得到專案存在，但看不到
 *   內容（29 §2）；這裡讓他把自己加成專案管理（記進平台 audit log）。
 * - 設定中的專案只顯示設定畫面（29 §6、§8）：G0、成員、職責，以及專案管理者的封存（D197 允許設定中封存）。其他分頁不出現，
 *   直接打開時導到 G0。
 * - 封存中的專案標示「內容是封存當時的狀態」（29 §7）；認證失效時提示專案管理者到連線設定更新認證（29 §8）。
 * - HTTPS token 到期前 14 天開始提醒專案管理者（D226）：只有專案管理者看得到，到期日在連線設定一律顯示。
 */
const { t } = useI18n()
const route = useRoute()
const access = useAccess()
const feedback = useWorkbenchFeedback()
const format = useWorkbenchFormat()
const slug = computed(() => typeof route.params.slug === 'string' ? route.params.slug : '')
const context = provideProject(slug, t('project.loadError'), t('g0.loadError'))
const { resource, project, membership, isProjectAdmin } = context

const notFound = computed(() => resource.error.value?.statusCode === 404)
const inSetup = computed(() => project.value?.phase === 'setup')
const base = computed(() => `/projects/${encodeURIComponent(slug.value)}`)
/** 這一頁在專案裡的分頁（`''` 是總覽；變更集的詳細頁算在 `change-sets` 分頁）。 */
const section = computed(() => route.path.slice(base.value.length).replace(/^\/+|\/+$/gu, '').split('/')[0] ?? '')

const SETUP_SECTIONS = new Set(['setup', 'members', 'roles', 'settings'])

/**
 * 內容寬的分頁（語意規格的大綱和節點、追溯矩陣、關係圖）在頁面設 `definePageMeta({ projectWidth: 'full' })`，用滿整個內容區的寬度；
 * 其他分頁維持置中、最寬 `max-w-6xl` 的欄。滿版的分頁自己把文字段落限制在 DESIGN.md 的行寬（`max-w-measure`）。
 */
const fullWidth = computed(() => route.meta.projectWidth === 'full')

// 收件匣（27 §5、D150）：我是成員、專案的狀態讓我讀內容時才有這個分頁，才讀未讀數；換分頁時重新讀（別人 mention 我不會主動通知頁面）。
const inboxReadable = computed(() => Boolean(membership.value) && project.value !== undefined && !context.refusal('content.read'))
const inboxUnread = provideInboxUnread(context, () => inboxReadable.value, t('inbox.loadError'))
const inboxBadge = computed(() => unreadBadge(inboxUnread.count.value))
watch([inboxReadable, section, slug], ([readable]) => { if (readable) void inboxUnread.refresh() }, { immediate: true })

const tabs = computed<NavigationMenuItem[]>(() => {
	if (!project.value || !membership.value) return []
	const items: (NavigationMenuItem & { key: string })[] = [
		{ key: '', label: t('project.tabs.overview'), icon: 'i-lucide-layout-dashboard' },
		{ key: 'spec', label: t('project.tabs.spec'), icon: 'i-lucide-list-tree' },
		{ key: 'change-sets', label: t('project.tabs.changeSets'), icon: 'i-lucide-git-pull-request' },
		{ key: 'inbox', label: t('project.tabs.inbox'), icon: 'i-lucide-inbox', ...(inboxBadge.value ? { badge: { label: inboxBadge.value, color: 'primary' as const }, 'data-inbox-unread-count': inboxBadge.value } : {}) },
		{ key: 'branches', label: t('project.tabs.branches'), icon: 'i-lucide-git-branch' },
		{ key: 'setup', label: inSetup.value ? t('project.tabs.setup') : t('project.tabs.connection'), icon: 'i-lucide-plug' },
		{ key: 'members', label: t('project.tabs.members'), icon: 'i-lucide-users' },
		{ key: 'roles', label: t('project.tabs.roles'), icon: 'i-lucide-shield' },
		{ key: 'tokens', label: t('project.tabs.tokens'), icon: 'i-lucide-key-round' },
		...(isProjectAdmin.value ? [{ key: 'settings', label: t('project.tabs.settings'), icon: 'i-lucide-settings' }] : []),
	]
	return items
		.filter(item => !inSetup.value || SETUP_SECTIONS.has(item.key))
		.filter(item => item.key !== 'inbox' || inboxReadable.value)
		.map(({ key, ...item }) => ({ ...item, to: key ? `${base.value}/${key}` : base.value, active: section.value === key, 'data-project-tab': key || 'overview' }))
})

// 設定中的專案只有設定畫面：其他分頁導到 G0（29 §6、§8）。
watch([inSetup, section, membership], ([setup, current, member]) => {
	if (setup && member && !SETUP_SECTIONS.has(current)) void navigateTo(`${base.value}/setup`, { replace: true })
})

// D226：專案管理者才讀 Git 認證的到期日（連線設定的資料，成員都讀得到，但提醒只給專案管理者）。G0 頁更新認證之後重新讀同一份
// （`useProject().repository`），提醒跟著更新。
const repository = context.repository
const credential = computed(() => repository.data.value?.repository?.credential)
const reminder = computed(() => isProjectAdmin.value ? httpsTokenExpiryReminder(credential.value, Date.now()) : undefined)
const credentialExpiresAt = computed(() => credential.value?.expiresAt ?? null)

watch(isProjectAdmin, (admin) => { if (admin) void repository.refresh() })
onMounted(() => { void context.refresh() })
watch(slug, () => { void context.refresh() })

// 不是成員的平台管理員把自己加成專案管理（29 §2，記進平台 audit log）。
const claim = useAction()
async function becomeAdmin(): Promise<void> {
	const username = access.account.value?.username
	if (!username) return
	const done = await claim.run(() => $fetch(`/api/platform/projects/${encodeURIComponent(slug.value)}/admins`, { method: 'POST', body: { account: username } }), t('project.notMember.claimFailed'))
	if (done === undefined) return
	feedback.success(t('project.notMember.claimed'))
	await context.refresh()
}

// 封存中的專案不能加成員（D197），所以不提供「把我加成專案管理」；平台管理員可以直接解除封存（29 §7）。
const unarchiving = useAction()
async function unarchive(): Promise<void> {
	const done = await unarchiving.run(() => $fetch(context.api('/unarchive'), { method: 'POST' }), t('projectSettings.unarchive.failed'))
	if (done === undefined) return
	feedback.success(t('projectSettings.unarchive.done'))
	await context.refresh()
}
const notMemberActions = computed(() => {
	if (!access.isAdmin.value || !project.value) return []
	if (project.value.archived) return [{ label: t('projectSettings.unarchive.submit'), color: 'neutral' as const, variant: 'outline' as const, loading: unarchiving.pending.value, onClick: () => { void unarchive() } }]
	return [{ label: t('project.notMember.claim'), color: 'neutral' as const, variant: 'outline' as const, loading: claim.pending.value, onClick: () => { void becomeAdmin() } }]
})
</script>

<template>
  <WorkbenchPage
    id="project"
    :title="project?.name ?? slug"
  >
    <template
      v-if="tabs.length"
      #toolbar
    >
      <div class="flex min-w-0 flex-1 items-center overflow-x-auto px-2">
        <UNavigationMenu
          :items="tabs"
          :aria-label="t('project.tabs.label')"
          orientation="horizontal"
          color="neutral"
          highlight
          data-project-tabs
        />
      </div>
    </template>
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div
        class="mx-auto w-full space-y-4 px-4 pt-6 pb-8 sm:px-6"
        :class="fullWidth ? 'max-w-none' : 'max-w-6xl'"
        :data-project-width="fullWidth ? 'full' : 'centered'"
      >
        <UAlert
          v-if="notFound"
          color="neutral"
          variant="subtle"
          icon="i-lucide-search-x"
          role="status"
          :title="t('project.notFound.title')"
          :description="t('project.notFound.description')"
          data-project-not-found
        />
        <WbLoadError
          v-else-if="resource.error.value"
          :title="t('project.loadError')"
          :error="resource.error.value"
          @retry="context.refresh()"
        />

        <template v-if="project && !resource.error.value">
          <div class="space-y-2">
            <h1 class="text-headline font-semibold text-highlighted">
              <bdi>{{ project.name }}</bdi>
            </h1>
            <ProjectStateBadges :project="project" />
          </div>

          <UAlert
            v-if="!membership"
            color="info"
            variant="subtle"
            icon="i-lucide-user-round-x"
            :title="t('project.notMember.title')"
            :description="access.isAdmin.value && project.archived ? t('project.notMember.archivedDescription') : t('project.notMember.description')"
            :actions="notMemberActions"
            data-project-not-member
          />

          <UAlert
            v-if="project.archived"
            color="warning"
            variant="subtle"
            icon="i-lucide-archive"
            :title="t('project.banner.archivedTitle')"
            :description="t('project.banner.archived')"
            data-project-archived
          />
          <UAlert
            v-if="project.credentialsFailed && membership"
            color="error"
            variant="subtle"
            icon="i-lucide-key-round"
            :title="t('project.banner.credentialsFailedTitle')"
            :description="project.archived ? (isProjectAdmin || access.isAdmin.value ? t('project.banner.credentialsFailedArchived') : t('project.banner.credentialsFailedArchivedMember')) : isProjectAdmin ? t('project.banner.credentialsFailedAdmin') : t('project.banner.credentialsFailed')"
            :actions="isProjectAdmin && !project.archived ? [{ label: t('project.banner.openConnection'), color: 'neutral', variant: 'outline', to: `${base}/setup` }] : []"
            data-project-credentials-failed
          />
          <UAlert
            v-if="reminder && credentialExpiresAt"
            :color="reminder.state === 'expired' ? 'error' : 'warning'"
            variant="subtle"
            icon="i-lucide-calendar-clock"
            :title="reminder.state === 'expired' ? t('project.banner.tokenExpiredTitle') : t('project.banner.tokenExpiringTitle', { n: reminder.daysLeft }, reminder.daysLeft)"
            :description="t('project.banner.tokenExpiry', { date: format.dateTime(credentialExpiresAt, { dateStyle: 'medium', timeZone: 'UTC' }) })"
            :actions="project.archived ? [] : [{ label: t('project.banner.openConnection'), color: 'neutral', variant: 'outline', to: `${base}/setup` }]"
            :data-credential-expiry="reminder.state"
          />

          <NuxtPage v-if="membership" />
        </template>
      </div>
    </div>
  </WorkbenchPage>
</template>
