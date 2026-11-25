<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { definePageMeta, navigateTo, useI18n, useRoute } from '#imports'
import KitButton from '~/components/kit/ui/Button.vue'
import { mayHaveSession, useAccess } from '../composables/useAccess'

/**
 * 登入（P0-05、29 §3、D118）：平台帳號的帳號名稱或 email 加密碼，交給本機密碼提供者
 * （`POST /api/auth/sign-in`）。忘記密碼時由平台管理員重新產生設定連結。
 * 設定好密碼的頁面（`/setup-password`）帶 `username` 和 `passwordSet` 回來，這裡先填好帳號名稱。
 */
definePageMeta({ layout: false })

const { t } = useI18n()
const route = useRoute()
const access = useAccess()

const identifier = ref(typeof route.query.username === 'string' ? route.query.username : '')
const password = ref('')
const submitting = ref(false)
const errorMessage = ref('')

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
/** An `http` origin that is not a loopback origin: credentials cross the network in clear text (Rule 01a12500-b2db-7083-973d-1bf90a859a5b). */
const plainHttpOnLan = computed(() => typeof window !== 'undefined' && window.location.protocol === 'http:' && !LOOPBACK.has(window.location.hostname))
/** A mid-session 401 sent the member here (the access plugin); say so once. */
const expired = computed(() => route.query.expired === '1')
/** 剛在設定連結的頁面設定好密碼。 */
const passwordSet = computed(() => route.query.passwordSet === '1')
const recoverCommand = 'specdesk account setup-link <username>'
const canSubmit = computed(() => identifier.value.trim() !== '' && password.value !== '' && !submitting.value)

function nextPath(): string {
	const next = typeof route.query.next === 'string' ? route.query.next : '/'
	// Only same-app paths: never an absolute or protocol-relative URL.
	return next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/login') && !next.startsWith('/setup-password') ? next : '/'
}

async function signIn(): Promise<void> {
	if (!canSubmit.value) return
	submitting.value = true
	errorMessage.value = ''
	try {
		await $fetch('/api/auth/sign-in', { method: 'POST', body: { identifier: identifier.value.trim(), password: password.value } })
		password.value = ''
		await access.load(true)
		await navigateTo(nextPath(), { replace: true })
	}
	catch (cause) {
		const status = (cause as { status?: number; statusCode?: number }).status ?? (cause as { statusCode?: number }).statusCode
		// 頻率限制的視窗可以調整（D192）：照伺服器的 Retry-After 說要等多久，沒有時不說時間。
		const retryAfter = Number((cause as { response?: { headers?: Headers } }).response?.headers?.get('retry-after'))
		errorMessage.value = status === 429
			? Number.isInteger(retryAfter) && retryAfter > 0 ? t('access.login.errors.rateLimitedFor', { n: retryAfter }, retryAfter) : t('access.login.errors.rateLimited')
			: status === 401 ? t('access.login.errors.invalid') : status === 503 ? t('access.login.errors.busy') : t('access.login.errors.failed')
	}
	finally {
		submitting.value = false
	}
}

onMounted(async () => {
	// Already signed in (another tab, a bookmark of /login)? Only ask when this browser held a
	// session: an anonymous probe can only answer 401, which the browser logs as a failed load.
	if (!mayHaveSession()) return
	const existing = await access.load(true).catch(() => undefined)
	if (existing) await navigateTo(nextPath(), { replace: true })
})
</script>

<template>
  <div class="flex min-h-dvh items-center justify-center bg-canvas px-4 py-10 text-default">
    <main
      id="main"
      data-landmark="main"
      class="w-full max-w-sm space-y-5 rounded-lg border border-default bg-default p-6"
      :aria-label="t('access.login.title')"
    >
      <div class="space-y-1">
        <h1 class="text-headline font-semibold text-highlighted">
          {{ t('access.login.title') }}
        </h1>
        <p class="text-sm text-muted">
          {{ t('access.login.description') }}
        </p>
      </div>

      <UAlert
        v-if="passwordSet && !errorMessage"
        color="success"
        variant="subtle"
        icon="i-lucide-circle-check"
        role="status"
        :title="t('access.login.passwordSetTitle')"
        :description="t('access.login.passwordSetDescription')"
        data-login-password-set
      />

      <UAlert
        v-if="expired && !errorMessage"
        color="info"
        variant="subtle"
        icon="i-lucide-clock"
        role="status"
        :title="t('access.login.expiredTitle')"
        :description="t('access.login.expiredDescription')"
        data-login-expired
      />

      <UAlert
        v-if="plainHttpOnLan"
        data-login-plain-http
        color="warning"
        variant="subtle"
        icon="i-lucide-triangle-alert"
        :description="t('access.login.plainHttp')"
      />

      <UAlert
        v-if="errorMessage"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-alert"
        role="alert"
        :description="errorMessage"
      />

      <form
        class="space-y-3"
        data-login-form
        @submit.prevent="signIn"
      >
        <UFormField
          :label="t('access.login.identifierLabel')"
          name="identifier"
        >
          <UInput
            v-model="identifier"
            autocomplete="username"
            autocapitalize="none"
            spellcheck="false"
            class="w-full"
            data-login-identifier
          />
        </UFormField>
        <UFormField
          :label="t('access.login.passwordLabel')"
          name="password"
        >
          <UInput
            v-model="password"
            type="password"
            autocomplete="current-password"
            class="w-full"
            data-login-password
          />
        </UFormField>
        <KitButton
          type="submit"
          variant="primary"
          full-width
          :loading="submitting"
          :disabled="!canSubmit"
        >
          {{ t('access.login.submit') }}
        </KitButton>
      </form>

      <USeparator />

      <div class="space-y-1 text-xs text-muted">
        <p class="font-medium text-toned">
          {{ t('access.login.recoverTitle') }}
        </p>
        <i18n-t
          keypath="access.login.recover"
          tag="p"
        >
          <template #command>
            <code class="font-mono text-toned">{{ recoverCommand }}</code>
          </template>
        </i18n-t>
      </div>
    </main>
  </div>
</template>
