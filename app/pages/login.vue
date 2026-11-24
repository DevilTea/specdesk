<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { definePageMeta, navigateTo, useI18n, useRoute } from '#imports'
import KitButton from '~/components/kit/ui/Button.vue'
import KitIcon from '~/components/kit/ui/Icon.vue'
import { mayHaveSession, useAccess } from '../composables/useAccess'

/**
 * Sign-in (accepted identity decision 8 and 12). An invite arrives in the URL fragment, so it
 * never reaches server logs or Referer headers; it is posted once and removed from the address
 * bar with `history.replaceState`. A member token can be pasted instead.
 */
definePageMeta({ layout: false })

const { t } = useI18n()
const route = useRoute()
const access = useAccess()

const token = ref('')
const submitting = ref(false)
const fromLink = ref(false)
const errorMessage = ref('')

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
/** An `http` origin that is not a loopback origin: credentials cross the network in clear text (Rule 01a12500-b2db-7083-973d-1bf90a859a5b). */
const plainHttpOnLan = computed(() => typeof window !== 'undefined' && window.location.protocol === 'http:' && !LOOPBACK.has(window.location.hostname))
/** A mid-session 401 sent the member here (the access plugin); say so once. */
const expired = computed(() => route.query.expired === '1')
const recoverCommand = 'specdesk invite create --workspace <dir> --member <nick>'

function nextPath(): string {
	const next = typeof route.query.next === 'string' ? route.query.next : '/'
	// Only same-app paths: never an absolute or protocol-relative URL.
	return next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/login') ? next : '/'
}

async function signIn(credential: string): Promise<void> {
	if (!credential.trim() || submitting.value) return
	submitting.value = true
	errorMessage.value = ''
	try {
		await $fetch('/api/session/login', { method: 'POST', body: { credential: credential.trim() } })
		token.value = ''
		await access.load(true)
		await navigateTo(nextPath(), { replace: true })
	}
	catch (cause) {
		const status = (cause as { status?: number; statusCode?: number }).status ?? (cause as { statusCode?: number }).statusCode
		errorMessage.value = status === 429 ? t('access.login.errors.rateLimited') : status === 401 ? t('access.login.errors.invalid') : t('access.login.errors.failed')
	}
	finally {
		submitting.value = false
		fromLink.value = false
	}
}

/** Signs in with an invite in the fragment; true when there was one. */
async function consumeFragment(): Promise<boolean> {
	const fragment = window.location.hash.slice(1)
	if (!fragment) return false
	// Drop the single-use secret from the address bar and history before using it.
	window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`)
	fromLink.value = true
	await signIn(decodeURIComponent(fragment))
	return true
}

function onHashChange(): void {
	void consumeFragment()
}

onMounted(async () => {
	// A link pasted into an already open sign-in tab only changes the fragment.
	window.addEventListener('hashchange', onHashChange)
	if (await consumeFragment()) return
	// Already signed in (another tab, a bookmark of /login)? Only ask when this browser held a
	// session: an anonymous probe can only answer 401, which the browser logs as a failed load.
	if (!mayHaveSession()) return
	const existing = await access.load(true).catch(() => undefined)
	if (existing) await navigateTo(nextPath(), { replace: true })
})

onBeforeUnmount(() => window.removeEventListener('hashchange', onHashChange))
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

      <div
        v-if="fromLink && submitting"
        class="flex items-center gap-2 text-sm text-muted"
        role="status"
      >
        <KitIcon
          name="loader-circle"
          :size="16"
          class="animate-spin"
        />
        {{ t('access.login.signingIn') }}
      </div>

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
        @submit.prevent="signIn(token)"
      >
        <UFormField
          :label="t('access.login.tokenLabel')"
          :help="t('access.login.tokenHelp')"
          name="credential"
        >
          <UInput
            v-model="token"
            type="password"
            autocomplete="off"
            spellcheck="false"
            class="w-full font-mono"
            placeholder="specdesk_t_…"
          />
        </UFormField>
        <KitButton
          type="submit"
          variant="primary"
          full-width
          :loading="submitting"
          :disabled="!token.trim()"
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
