<script setup lang="ts">
import { computed } from 'vue'
import { navigateTo, useI18n } from '#imports'
import type { DropdownMenuItem } from '@nuxt/ui'
import KitBadge from '~/components/kit/ui/Badge.vue'
import KitButton from '~/components/kit/ui/Button.vue'
import { useAccess } from '../../composables/useAccess'
import { useWorkbenchFeedback } from '../../composables/useWorkbenchFeedback'
import { memberInitials } from '../../utils/member-initials'
import { memberLabelText } from '../../utils/member-label'

/**
 * The signed-in member: nickname, kind and label with Sign out (Rule
 * 01a11485-ed98-7754-a733-343921659920), and the Members entry for holders of `members.manage`
 * (Rule 01a116f0-8caf-7e03-ba40-ef17e116aa22). It replaces the free-text reviewer name; actors
 * are stamped by the server.
 */
const { t } = useI18n()
const access = useAccess()
const feedback = useWorkbenchFeedback()
const member = access.member
const account = access.account

const labelText = computed(() => member.value ? memberLabelText(member.value.label, t('access.label.custom')) : t('access.chip.notMember'))

/**
 * 顯示的身分：名冊成員；還不是成員、只登入了平台帳號時（P0-05），顯示帳號名稱和「不是成員」，
 * 仍然可以登出。
 */
const identity = computed(() => member.value
	? { name: member.value.nickname, kind: member.value.kind, ariaLabel: t('access.chip.label', { nickname: member.value.nickname, kind: t(`access.kind.${member.value.kind}`), label: labelText.value }) }
	: account.value
		? { name: account.value.username, kind: 'human' as const, ariaLabel: t('access.chip.accountLabel', { username: account.value.username }) }
		: undefined)

async function signOut(): Promise<void> {
	await access.signOut().catch(() => undefined)
	feedback.success(t('access.chip.signedOut'))
	await navigateTo('/login')
}

const items = computed<DropdownMenuItem[][]>(() => {
	if (!identity.value) return []
	const groups: DropdownMenuItem[][] = [[{
		type: 'label',
		label: identity.value.name,
		description: `${labelText.value} · ${t(`access.kind.${identity.value.kind}`)}`,
		icon: identity.value.kind === 'agent' ? 'i-lucide-bot' : 'i-lucide-user-round',
	}]]
	if (access.can('members.manage')) groups.push([{ label: t('access.chip.members'), icon: 'i-lucide-users', to: '/members' }])
	groups.push([{ label: t('access.chip.signOut'), icon: 'i-lucide-log-out', onSelect: () => { void signOut() } }])
	return groups
})
</script>

<template>
  <UDropdownMenu
    v-if="identity"
    :items="items"
    :content="{ align: 'end', sideOffset: 6 }"
  >
    <KitButton
      variant="ghost"
      class="gap-2 px-1.5! pointer-coarse:min-w-11 [&>span]:inline-flex [&>span]:items-center [&>span]:gap-2"
      data-testid="member-chip"
      :aria-label="identity.ariaLabel"
    >
      <UAvatar
        :text="memberInitials(identity.name)"
        :icon="identity.kind === 'agent' ? 'i-lucide-bot' : undefined"
        size="2xs"
        :ui="{ fallback: 'font-semibold text-xs text-default' }"
      />
      <span class="hidden max-w-32 truncate lg:inline">{{ identity.name }}</span>
      <KitBadge
        variant="soft"
        class="max-lg:hidden!"
        data-member-label
      >
        {{ labelText }}
      </KitBadge>
    </KitButton>
  </UDropdownMenu>
</template>
