<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { definePageMeta, navigateTo, useI18n } from '#imports'
import KitButton from '~/components/kit/ui/Button.vue'
import KitIcon from '~/components/kit/ui/Icon.vue'
import { useWorkbenchFormat } from '../composables/useWorkbenchFormat'

/**
 * 用一次性的設定連結設定密碼（P0-05、29 §3、D187）。連結的權杖在 URL fragment 裡，不會進伺服器 log 或
 * Referer；讀到之後立刻從網址列和瀏覽紀錄拿掉，只留在這個頁面的記憶體裡。
 *
 * 先用 `POST /api/auth/setup-link` 查連結是誰的（帳號名稱、到期時間、密碼最短長度），設定好之後回到登入頁，
 * 帶上帳號名稱。密碼太短時伺服器不會用掉連結。
 */
definePageMeta({ layout: false })

const { t } = useI18n()
const fmt = useWorkbenchFormat()

type LinkInfo = Readonly<{ username: string; displayName: string; expiresAt: string; passwordMinLength: number }>
type State = 'checking' | 'ready' | 'missing' | 'invalid' | 'expired' | 'used' | 'deactivated' | 'rateLimited' | 'busy' | 'failed'

const token = ref('')
const info = ref<LinkInfo>()
const state = ref<State>('checking')
const password = ref('')
const confirm = ref('')
const submitting = ref(false)
const formError = ref('')

/** 密碼最長的字元數，和伺服器的上限（`PASSWORD_MAX_LENGTH`）相同。 */
const PASSWORD_MAX_LENGTH = 1024
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const plainHttpOnLan = computed(() => typeof window !== 'undefined' && window.location.protocol === 'http:' && !LOOPBACK.has(window.location.hostname))
const minLength = computed(() => info.value?.passwordMinLength ?? 12)
const tooShort = computed(() => password.value !== '' && [...password.value.normalize('NFKC')].length < minLength.value)
const mismatch = computed(() => confirm.value !== '' && confirm.value !== password.value)
const canSubmit = computed(() => state.value === 'ready' && password.value !== '' && !tooShort.value && confirm.value === password.value && !submitting.value)

function codeOf(cause: unknown): string | undefined {
	return (cause as { data?: { code?: string } } | undefined)?.data?.code
}

/** 伺服器的錯誤代碼對應到頁面狀態。 */
function stateFor(cause: unknown): State {
	switch (codeOf(cause)) {
		case 'account.setup_link_invalid': return 'invalid'
		case 'account.setup_link_expired': return 'expired'
		case 'account.setup_link_used': return 'used'
		case 'account.deactivated': return 'deactivated'
		case 'auth.rate_limited': return 'rateLimited'
		case 'auth.busy': return 'busy'
		default: return 'failed'
	}
}

const stateMessage = computed(() => state.value === 'ready' || state.value === 'checking' ? '' : t(`access.setup.errors.${state.value}`))

async function inspect(): Promise<void> {
	state.value = 'checking'
	try {
		info.value = await $fetch<LinkInfo>('/api/auth/setup-link', { method: 'POST', body: { token: token.value } })
		state.value = 'ready'
	}
	catch (cause) {
		state.value = stateFor(cause)
	}
}

/** fragment 裡的權杖：讀到就從網址列和瀏覽紀錄移除。 */
function takeFragment(): boolean {
	const fragment = window.location.hash.slice(1)
	if (!fragment) return false
	window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`)
	try {
		token.value = decodeURIComponent(fragment)
	}
	catch {
		// 截斷或打錯的連結（例如不完整的 % 編碼）：當成無效的連結，不讓頁面出錯。
		token.value = ''
		state.value = 'invalid'
		return false
	}
	return true
}

function onHashChange(): void {
	if (takeFragment()) void inspect()
}

async function submit(): Promise<void> {
	if (!canSubmit.value) return
	submitting.value = true
	formError.value = ''
	try {
		const result = await $fetch<{ username: string }>('/api/auth/set-password', { method: 'POST', body: { token: token.value, password: password.value } })
		token.value = ''
		password.value = ''
		confirm.value = ''
		await navigateTo({ path: '/login', query: { username: result.username, passwordSet: '1' } }, { replace: true })
	}
	catch (cause) {
		const code = codeOf(cause)
		if (code === 'account.password_too_short') formError.value = t('access.setup.tooShort', { count: minLength.value })
		else if (code === 'account.password_too_long') formError.value = t('access.setup.tooLong', { count: PASSWORD_MAX_LENGTH })
		else state.value = stateFor(cause)
	}
	finally {
		submitting.value = false
	}
}

onMounted(() => {
	// 已經開著的頁面貼上新的連結時，只有 fragment 會變。
	window.addEventListener('hashchange', onHashChange)
	if (takeFragment()) void inspect()
	else if (state.value === 'checking') state.value = 'missing'
})

onBeforeUnmount(() => window.removeEventListener('hashchange', onHashChange))
</script>

<template>
  <div class="flex min-h-dvh items-center justify-center bg-canvas px-4 py-10 text-default">
    <main
      id="main"
      data-landmark="main"
      class="w-full max-w-sm space-y-5 rounded-lg border border-default bg-default p-6"
      :aria-label="t('access.setup.title')"
      data-setup-password
    >
      <div class="space-y-1">
        <h1 class="text-headline font-semibold text-highlighted">
          {{ t('access.setup.title') }}
        </h1>
        <p
          v-if="info && state === 'ready'"
          class="text-sm text-muted"
        >
          <i18n-t keypath="access.setup.description">
            <template #username>
              <span
                class="font-mono text-toned"
                translate="no"
              >{{ info.username }}</span>
            </template>
          </i18n-t>
        </p>
      </div>

      <UAlert
        v-if="plainHttpOnLan"
        color="warning"
        variant="subtle"
        icon="i-lucide-triangle-alert"
        :description="t('access.login.plainHttp')"
      />

      <div
        v-if="state === 'checking'"
        class="flex items-center gap-2 text-sm text-muted"
        role="status"
      >
        <KitIcon
          name="loader-circle"
          :size="16"
          class="animate-spin"
        />
        {{ t('access.setup.checking') }}
      </div>

      <UAlert
        v-else-if="state !== 'ready'"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-alert"
        role="alert"
        :description="stateMessage"
        data-setup-error
      />

      <form
        v-if="state === 'ready' && info"
        class="space-y-3"
        @submit.prevent="submit"
      >
        <input
          type="text"
          name="username"
          autocomplete="username"
          :value="info.username"
          readonly
          hidden
        >
        <UFormField
          :label="t('access.setup.passwordLabel')"
          :help="t('access.setup.passwordHelp', { count: minLength })"
          :error="tooShort ? t('access.setup.tooShort', { count: minLength }) : undefined"
          name="password"
        >
          <UInput
            v-model="password"
            type="password"
            autocomplete="new-password"
            class="w-full"
            data-setup-new-password
          />
        </UFormField>
        <UFormField
          :label="t('access.setup.confirmLabel')"
          :error="mismatch ? t('access.setup.mismatch') : undefined"
          name="confirm"
        >
          <UInput
            v-model="confirm"
            type="password"
            autocomplete="new-password"
            class="w-full"
            data-setup-confirm-password
          />
        </UFormField>
        <p class="text-xs text-muted">
          {{ t('access.setup.expires', { time: fmt.dateTime(info.expiresAt) }) }}
        </p>
        <UAlert
          v-if="formError"
          color="error"
          variant="subtle"
          icon="i-lucide-circle-alert"
          role="alert"
          :description="formError"
        />
        <KitButton
          type="submit"
          variant="primary"
          full-width
          :loading="submitting"
          :disabled="!canSubmit"
        >
          {{ t('access.setup.submit') }}
        </KitButton>
      </form>

      <USeparator />

      <p class="text-xs text-muted">
        <ULink
          to="/login"
          class="text-toned underline"
        >
          {{ t('access.setup.signInLink') }}
        </ULink>
      </p>
    </main>
  </div>
</template>
