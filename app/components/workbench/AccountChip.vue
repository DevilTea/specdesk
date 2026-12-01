<script setup lang="ts">
import { computed } from 'vue'
import { navigateTo, useI18n } from '#imports'
import type { DropdownMenuItem } from '@nuxt/ui'
import KitBadge from '~/components/kit/ui/Badge.vue'
import KitButton from '~/components/kit/ui/Button.vue'
import { useAccess } from '../../composables/useAccess'
import { useWorkbenchFeedback } from '../../composables/useWorkbenchFeedback'
import { memberInitials } from '../../utils/member-initials'

/**
 * 登入的平台帳號（P0-05）：顯示名稱、帳號名稱、是不是平台管理員，以及登出。帳號在各專案的職責顯示在專案頁，不在這裡。
 */
const { t } = useI18n()
const access = useAccess()
const feedback = useWorkbenchFeedback()
const account = access.account

const roleText = computed(() => access.isAdmin.value ? t('access.chip.admin') : t('access.chip.account'))

/** 登出成功才說已登出、回到登入頁；失敗時 session 還有效，留在原處並說明（`useAccess().signOut`）。 */
async function signOut(): Promise<void> {
	try {
		await access.signOut()
	}
	catch (cause) {
		feedback.error(cause, t('access.chip.signOutFailed'))
		return
	}
	feedback.success(t('access.chip.signedOut'))
	await navigateTo('/login')
}

const items = computed<DropdownMenuItem[][]>(() => {
	if (!account.value) return []
	return [
		[{ type: 'label', label: account.value.displayName, description: `${account.value.username} · ${roleText.value}`, icon: 'i-lucide-user-round' }],
		[{ label: t('access.chip.signOut'), icon: 'i-lucide-log-out', onSelect: () => { void signOut() } }],
	]
})
</script>

<template>
  <UDropdownMenu
    v-if="account"
    :items="items"
    :content="{ align: 'end', sideOffset: 6 }"
  >
    <KitButton
      variant="ghost"
      class="gap-2 px-1.5! pointer-coarse:min-w-11 [&>span]:inline-flex [&>span]:items-center [&>span]:gap-2"
      data-testid="account-chip"
      :aria-label="t('access.chip.accountLabel', { name: account.displayName, username: account.username })"
    >
      <UAvatar
        :text="memberInitials(account.displayName)"
        size="2xs"
        :ui="{ fallback: 'font-semibold text-xs text-default' }"
      />
      <span class="hidden max-w-32 truncate lg:inline">{{ account.displayName }}</span>
      <KitBadge
        v-if="access.isAdmin.value"
        variant="soft"
        class="max-lg:hidden!"
        data-account-admin
      >
        {{ roleText }}
      </KitBadge>
    </KitButton>
  </UDropdownMenu>
</template>
