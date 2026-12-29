<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import { navigateTo, useI18n } from '#imports'
import type { ProjectView } from '../../../../src/platform/projects/service'
import WbChoiceGroup from '../../../components/workbench/WbChoiceGroup.vue'
import WbLoadError from '../../../components/workbench/WbLoadError.vue'
import WbConfirmDialog from '../../../components/workbench/WbConfirmDialog.vue'
import { useProject } from '../../../composables/useProject'
import { useAction } from '../../../composables/useAction'
import { useWorkbenchFeedback } from '../../../composables/useWorkbenchFeedback'
import { useWorkbenchFormat } from '../../../composables/useWorkbenchFormat'
import { copyText } from '../../../utils/copy-text'
import { httpsTokenExpiryReminder } from '../../../utils/credential-expiry'

/**
 * 專案的 G0 精靈和連線設定（P0-18；23 §2、§7，29 §6、§8）。設定中的專案依序走完：
 *
 * 1. 遠端 repo 和 Workspace 的路徑；
 * 2. SSH 遠端要確認主機金鑰（D201）：服務連線取得金鑰、顯示指紋，由專案管理者對照 Git 主機公布的指紋勾選確認；也可以貼上
 *    known_hosts。不自動信任第一次連線；
 * 3. 認證：服務產生 SSH 金鑰（建議，公鑰註冊成 deploy key）、匯入既有私鑰（D27：明確警告風險）、HTTPS token（填到期日，
 *    D226），或本機 repo 不用認證；
 * 4. 驗證讀寫，顯示偵測到的預設分支，可以覆寫（D166）；
 * 5. clone，完成 G0（D181）。
 *
 * G0 完成之後這一頁是連線設定：遠端和路徑不能再改；可以更新認證、重新驗證（認證失效時從這裡恢復，29 §8），以及調整定期
 * fetch 的間隔（D204）、變更集的遠端備份（D87）和 bot 的 commit 身分（23 §2 第 4 點）。成員都看得到，只有專案管理者能改。
 * 機密（私鑰、token）只在送出的那一次經過這一頁，送出後就清掉，伺服器的回應也不會帶回來。
 */
const { t } = useI18n()
const context = useProject()
const feedback = useWorkbenchFeedback()
const format = useWorkbenchFormat()

// 外殼的 D226 提醒讀的是同一份（`useProject().repository`）：更新認證或重新驗證之後重新讀，提醒跟著更新。
const state = context.repository
onMounted(() => { void state.refresh() })

const repository = computed(() => state.data.value?.repository ?? null)
const inSetup = computed(() => context.project.value?.phase === 'setup')
const editable = computed(() => context.isProjectAdmin.value && !context.refusal('project.setup'))
const credential = computed(() => repository.value?.credential ?? null)
const transport = computed(() => repository.value?.transport)
const expiry = computed(() => httpsTokenExpiryReminder(credential.value, Date.now()))

// ---- 1. 遠端和 Workspace 路徑 ----
const remoteUrl = shallowRef('')
const workspacePath = shallowRef('.specdesk')
const overrideBranch = shallowRef('')
/** 分鐘；空的欄位（`''`）代表用預設的 5 分鐘。 */
const fetchMinutes = shallowRef<number | ''>('')
const backups = shallowRef(true)
const botName = shallowRef('')
const botEmail = shallowRef('')
/**
 * 表單的欄位從伺服器的值帶入：第一次讀到時全部帶入，之後只在那一組儲存成功時帶入那一組。重新讀取（例如驗證之後、重新連上
 * 伺服器）不會蓋掉還沒儲存的修改。
 */
type FieldGroup = 'remote' | 'override' | 'operations'
function syncFields(groups: readonly FieldGroup[]): void {
	const value = repository.value
	if (!value) return
	if (groups.includes('remote')) {
		remoteUrl.value = value.remoteUrl
		workspacePath.value = value.workspacePath
	}
	if (groups.includes('override')) overrideBranch.value = value.defaultBranchOverride ?? ''
	if (groups.includes('operations')) {
		fetchMinutes.value = value.fetchIntervalOverride === null ? '' : Math.round(value.fetchIntervalOverride / 60)
		backups.value = value.changeSetBackups
		botName.value = value.botIdentity?.name ?? ''
		botEmail.value = value.botIdentity?.email ?? ''
	}
}
let synced = false
watch(repository, (value) => {
	if (!value || synced) return
	synced = true
	syncFields(['remote', 'override', 'operations'])
}, { immediate: true })

const configuring = useAction()
async function saveRemote(): Promise<void> {
	const done = await configuring.run(() => $fetch(context.api('/repository'), { method: 'PUT', body: { remoteUrl: remoteUrl.value.trim(), workspacePath: workspacePath.value.trim() || '.specdesk' } }), t('g0.remote.failed'))
	if (!done) return
	feedback.success(t('g0.remote.saved'))
	scanned.value = undefined
	await state.refresh()
	syncFields(['remote'])
}

// ---- 2. SSH 主機金鑰（D201） ----
type Scanned = Readonly<{ host: string; keys: readonly Readonly<{ keyType: string; fingerprint: string }>[] }>
const scanned = shallowRef<Scanned>()
const confirmed = shallowRef<string[]>([])
const scanning = useAction()
async function scan(): Promise<void> {
	const done = await scanning.run(() => $fetch<Scanned>(context.api('/repository/host-keys/scan'), { method: 'POST' }), t('g0.hostKeys.scanFailed'))
	if (!done) return
	confirmed.value = []
	scanned.value = done
}
const confirming = useAction()
async function confirmKeys(): Promise<void> {
	if (!confirmed.value.length) return
	const done = await confirming.run(() => $fetch(context.api('/repository/host-keys/confirm'), { method: 'POST', body: { fingerprints: confirmed.value } }), t('g0.hostKeys.confirmFailed'))
	if (!done) return
	scanned.value = undefined
	feedback.success(t('g0.hostKeys.confirmed'))
	await state.refresh()
}
const knownHosts = shallowRef('')
const pasting = useAction()
async function saveKnownHosts(): Promise<void> {
	if (!knownHosts.value.trim()) return
	const done = await pasting.run(() => $fetch(context.api('/repository'), { method: 'PUT', body: { knownHosts: knownHosts.value } }), t('g0.hostKeys.pasteFailed'))
	if (!done) return
	knownHosts.value = ''
	feedback.success(t('g0.hostKeys.confirmed'))
	await state.refresh()
}

// ---- 3. 認證 ----
type CredentialChoice = 'ssh_generate' | 'ssh_import' | 'https_token' | 'none'
const choices = computed<CredentialChoice[]>(() => {
	if (transport.value === 'ssh') return ['ssh_generate', 'ssh_import']
	if (transport.value === 'https' || transport.value === 'http') return ['https_token']
	if (transport.value === 'file') return ['none']
	return []
})
const choice = shallowRef<CredentialChoice>('ssh_generate')
watch(choices, (list) => { if (list.length && !list.includes(choice.value)) choice.value = list[0]! }, { immediate: true })
const privateKey = shallowRef('')
const httpsToken = shallowRef('')
const httpsUsername = shallowRef('')
const httpsExpires = shallowRef('')
const importConfirmOpen = shallowRef(false)
/** 已經有認證時，更換的表單收在「更換認證」後面，送出前要確認（舊的金鑰或 token 立即失效）。 */
const replacing = shallowRef(false)
const replaceConfirmOpen = shallowRef(false)
const formShown = computed(() => !credential.value || replacing.value)
const settingCredential = useAction()
const credentialReady = computed(() => {
	if (choice.value === 'ssh_import') return privateKey.value.trim() !== ''
	if (choice.value === 'https_token') return httpsToken.value.trim() !== ''
	return true
})

function submitCredential(): void {
	if (!credentialReady.value) return
	// 換掉現有的認證：舊的金鑰或 token 立即失效，要先確認（匯入私鑰時同一個確認框也帶 D27 的警告）。
	if (credential.value) replaceConfirmOpen.value = true
	// D27：匯入既有私鑰之前先明確警告風險。
	else if (choice.value === 'ssh_import') importConfirmOpen.value = true
	else void saveCredential()
}

function cancelReplace(): void {
	replacing.value = false
	privateKey.value = ''
	httpsToken.value = ''
}

async function saveCredential(): Promise<void> {
	const body = choice.value === 'ssh_import'
		? { kind: 'ssh_import', privateKey: privateKey.value }
		: choice.value === 'https_token'
			? { kind: 'https_token', token: httpsToken.value.trim(), ...(httpsUsername.value.trim() ? { username: httpsUsername.value.trim() } : {}), expiresAt: httpsExpires.value ? httpsExpires.value : null }
			: { kind: choice.value }
	const done = await settingCredential.run(() => $fetch(context.api('/repository/credential'), { method: 'PUT', body }), t('g0.credential.failed'))
	// 機密不留在這一頁：不論成功或失敗都清掉。
	privateKey.value = ''
	httpsToken.value = ''
	importConfirmOpen.value = false
	replaceConfirmOpen.value = false
	if (!done) return
	replacing.value = false
	feedback.success(t('g0.credential.saved'))
	await state.refresh()
}

const copied = shallowRef(false)
async function copyPublicKey(value: string): Promise<void> {
	copied.value = await copyText(value)
}

// ---- 4. 驗證和預設分支 ----
type VerifyOutcome = Readonly<{ project: ProjectView; defaultBranch: string | null; effectiveDefaultBranch: string; backupRefKind: string; workspaceFound: boolean; warnings: readonly string[]; credentialsRecovered: boolean }>
const verified = shallowRef<VerifyOutcome>()
const verifying = useAction()
async function verify(): Promise<void> {
	const done = await verifying.run(() => $fetch<VerifyOutcome>(context.api('/repository/verify'), { method: 'POST' }), t('g0.verify.failed'))
	if (!done) return
	verified.value = done
	feedback.success(done.credentialsRecovered ? t('g0.verify.recovered') : t('g0.verify.done'))
	await state.refresh()
	if (done.credentialsRecovered) await context.refresh()
}
const overriding = useAction()
async function saveOverride(): Promise<void> {
	const value = overrideBranch.value.trim()
	const done = await overriding.run(() => $fetch(context.api('/repository'), { method: 'PUT', body: { defaultBranchOverride: value || null } }), t('g0.verify.overrideFailed'))
	if (!done) return
	feedback.success(t('g0.verify.overrideSaved'))
	await state.refresh()
	syncFields(['override'])
}

// ---- 5. clone ----
const cloning = useAction()
async function clone(): Promise<void> {
	const done = await cloning.run(() => $fetch(context.api('/repository/clone'), { method: 'POST', timeout: 660_000 }), t('g0.clone.failed'))
	if (!done) return
	feedback.success(t('g0.clone.done'))
	await context.refresh()
	await navigateTo(`/projects/${encodeURIComponent(context.slug.value)}`)
}

// ---- 營運設定（G0 之後） ----
const backupsChoice = computed<'on' | 'off'>({ get: () => backups.value ? 'on' : 'off', set: (value) => { backups.value = value === 'on' } })
const operating = useAction()
async function saveOperations(): Promise<void> {
	const identity = botName.value.trim() || botEmail.value.trim() ? { name: botName.value.trim(), email: botEmail.value.trim() } : null
	const body = { fetchIntervalSeconds: typeof fetchMinutes.value === 'number' ? fetchMinutes.value * 60 : null, changeSetBackups: backups.value, botIdentity: identity }
	const done = await operating.run(() => $fetch(context.api('/repository'), { method: 'PUT', body }), t('g0.operations.failed'))
	if (!done) return
	feedback.success(t('g0.operations.saved'))
	await state.refresh()
	syncFields(['operations'])
}
</script>

<template>
  <section
    class="space-y-4"
    aria-labelledby="g0-heading"
  >
    <div class="space-y-1">
      <h2
        id="g0-heading"
        class="text-title font-semibold text-highlighted"
      >
        {{ inSetup ? t('g0.title') : t('g0.connectionTitle') }}
      </h2>
      <p class="text-sm text-muted">
        {{ inSetup ? t('g0.subtitle') : t('g0.connectionSubtitle') }}
      </p>
    </div>

    <UAlert
      v-if="!context.isProjectAdmin.value"
      color="neutral"
      variant="subtle"
      icon="i-lucide-lock"
      :description="t('g0.readOnly')"
    />

    <WbLoadError
      v-if="state.error.value"
      :title="t('g0.loadError')"
      :error="state.error.value"
      @retry="state.refresh()"
    />

    <template v-if="state.data.value">
      <!-- 1. 遠端 -->
      <form
        class="space-y-3 rounded-lg border border-default p-4"
        data-g0-remote
        @submit.prevent="saveRemote"
      >
        <h3 class="text-sm font-semibold text-highlighted">
          {{ t('g0.remote.title') }}
        </h3>
        <UFormField
          :label="t('g0.remote.url')"
          :help="t('g0.remote.urlHelp')"
          name="remote-url"
          required
        >
          <UInput
            v-model="remoteUrl"
            class="w-full font-mono"
            autocomplete="off"
            spellcheck="false"
            :disabled="!editable || !inSetup"
            data-g0-remote-url
          />
        </UFormField>
        <UFormField
          :label="t('g0.remote.workspacePath')"
          :help="t('g0.remote.workspacePathHelp')"
          name="workspace-path"
        >
          <UInput
            v-model="workspacePath"
            class="w-full font-mono"
            autocomplete="off"
            spellcheck="false"
            :disabled="!editable || !inSetup"
            data-g0-workspace-path
          />
        </UFormField>
        <p
          v-if="!inSetup"
          class="text-xs text-muted"
        >
          {{ t('g0.remote.locked') }}
        </p>
        <UButton
          v-else-if="editable"
          type="submit"
          :label="t('g0.remote.submit')"
          :loading="configuring.pending.value"
          :disabled="!remoteUrl.trim()"
          data-g0-remote-submit
        />
      </form>

      <!-- 2. SSH 主機金鑰 -->
      <div
        v-if="transport === 'ssh'"
        class="space-y-3 rounded-lg border border-default p-4"
        data-g0-host-keys
      >
        <h3 class="text-sm font-semibold text-highlighted">
          {{ t('g0.hostKeys.title') }}
        </h3>
        <p class="text-sm text-muted">
          {{ repository?.knownHosts ? t('g0.hostKeys.stored') : t('g0.hostKeys.missing') }}
        </p>
        <template v-if="editable">
          <UButton
            color="neutral"
            variant="outline"
            icon="i-lucide-scan-search"
            :label="t('g0.hostKeys.scan')"
            :loading="scanning.pending.value"
            data-g0-host-keys-scan
            @click="scan"
          />
          <form
            v-if="scanned"
            class="space-y-2"
            @submit.prevent="confirmKeys"
          >
            <p class="text-sm text-default">
              {{ t('g0.hostKeys.compare') }}
              <code
                class="font-mono text-xs"
                translate="no"
              >{{ scanned.host }}</code>
            </p>
            <WbChoiceGroup
              v-model="confirmed"
              multiple
              :legend="t('g0.hostKeys.fingerprints')"
              :items="scanned.keys.map(key => ({ label: `${key.keyType} ${key.fingerprint}`, value: key.fingerprint }))"
              translate="no"
              data-g0-host-key-choices
            />
            <UButton
              type="submit"
              :label="t('g0.hostKeys.confirm')"
              :loading="confirming.pending.value"
              :disabled="!confirmed.length"
            />
          </form>
          <form
            class="space-y-2"
            @submit.prevent="saveKnownHosts"
          >
            <UFormField
              :label="t('g0.hostKeys.paste')"
              :help="t('g0.hostKeys.pasteHelp')"
              name="known-hosts"
            >
              <UTextarea
                v-model="knownHosts"
                class="w-full font-mono"
                :rows="3"
                spellcheck="false"
              />
            </UFormField>
            <UButton
              type="submit"
              color="neutral"
              variant="outline"
              :label="t('g0.hostKeys.pasteSubmit')"
              :loading="pasting.pending.value"
              :disabled="!knownHosts.trim()"
            />
          </form>
        </template>
      </div>

      <!-- 3. 認證 -->
      <div
        v-if="repository"
        class="space-y-3 rounded-lg border border-default p-4"
        data-g0-credential
      >
        <h3 class="text-sm font-semibold text-highlighted">
          {{ t('g0.credential.title') }}
        </h3>
        <dl
          v-if="credential"
          class="grid gap-2 text-sm sm:grid-cols-[10rem_1fr]"
          data-g0-credential-current
        >
          <dt class="text-muted">
            {{ t('g0.credential.kind') }}
          </dt>
          <dd>{{ t(`g0.credential.kinds.${credential.kind}`) }}</dd>
          <template v-if="credential.publicKey">
            <dt class="text-muted">
              {{ t('g0.credential.publicKey') }}
            </dt>
            <dd class="space-y-1">
              <code
                class="block rounded-md bg-elevated px-2 py-1 font-mono text-xs break-all"
                translate="no"
                data-g0-public-key
              >{{ credential.publicKey }}</code>
              <UButton
                size="xs"
                color="neutral"
                variant="outline"
                icon="i-lucide-copy"
                :label="copied ? t('common.copied') : t('common.copy')"
                @click="copyPublicKey(credential.publicKey)"
              />
              <p class="text-xs text-muted">
                {{ t('g0.credential.deployKeyHelp') }}
              </p>
            </dd>
          </template>
          <template v-if="credential.fingerprint">
            <dt class="text-muted">
              {{ t('g0.credential.fingerprint') }}
            </dt>
            <dd
              class="font-mono text-xs"
              translate="no"
            >
              {{ credential.fingerprint }}
            </dd>
          </template>
          <template v-if="credential.username">
            <dt class="text-muted">
              {{ t('g0.credential.username') }}
            </dt>
            <dd
              class="font-mono text-xs"
              translate="no"
            >
              {{ credential.username }}
            </dd>
          </template>
          <template v-if="credential.kind === 'https_token'">
            <dt class="text-muted">
              {{ t('g0.credential.expiresAt') }}
            </dt>
            <dd data-g0-credential-expires>
              {{ credential.expiresAt ? t('g0.credential.expiresAtUtc', { date: format.dateTime(credential.expiresAt, { dateStyle: 'medium', timeZone: 'UTC' }) }) : t('g0.credential.noExpiry') }}
              <UBadge
                v-if="expiry"
                :color="expiry.state === 'expired' ? 'error' : 'warning'"
                variant="subtle"
                class="ms-2"
                :label="expiry.state === 'expired' ? t('g0.credential.expired') : t('g0.credential.expiresIn', { n: expiry.daysLeft }, expiry.daysLeft)"
              />
            </dd>
          </template>
          <dt class="text-muted">
            {{ t('g0.credential.updatedAt') }}
          </dt>
          <dd>{{ format.dateTime(credential.updatedAt) }}</dd>
        </dl>
        <p
          v-else
          class="text-sm text-muted"
        >
          {{ t(repository.credential === undefined ? 'g0.credential.adminOnly' : 'g0.credential.none') }}
        </p>

        <UButton
          v-if="editable && choices.length && !formShown"
          color="neutral"
          variant="outline"
          icon="i-lucide-replace"
          :label="t('g0.credential.replaceOpen')"
          data-g0-credential-replace
          @click="replacing = true"
        />
        <form
          v-if="editable && choices.length && formShown"
          class="space-y-3"
          data-g0-credential-form
          @submit.prevent="submitCredential"
        >
          <WbChoiceGroup
            v-model="choice"
            :legend="credential ? t('g0.credential.replace') : t('g0.credential.choose')"
            :items="choices.map(value => ({ value, label: t(`g0.credential.choices.${value}`), description: t(`g0.credential.choiceHelp.${value}`) }))"
            data-g0-credential-choice
          />
          <template v-if="choice === 'ssh_import'">
            <UAlert
              color="warning"
              variant="subtle"
              icon="i-lucide-triangle-alert"
              :title="t('g0.credential.importWarningTitle')"
              :description="t('g0.credential.importWarning')"
              data-g0-import-warning
            />
            <UFormField
              :label="t('g0.credential.privateKey')"
              name="private-key"
              required
            >
              <UTextarea
                v-model="privateKey"
                class="w-full font-mono"
                :rows="5"
                spellcheck="false"
                autocomplete="off"
              />
            </UFormField>
          </template>
          <template v-if="choice === 'https_token'">
            <UFormField
              :label="t('g0.credential.token')"
              name="https-token"
              required
            >
              <UInput
                v-model="httpsToken"
                type="password"
                class="w-full"
                autocomplete="off"
              />
            </UFormField>
            <UFormField
              :label="t('g0.credential.username')"
              :help="t('g0.credential.usernameHelp')"
              name="https-username"
            >
              <UInput
                v-model="httpsUsername"
                class="w-full"
                autocomplete="off"
                spellcheck="false"
              />
            </UFormField>
            <UFormField
              :label="t('g0.credential.expiresAt')"
              :help="t('g0.credential.expiresAtHelp')"
              name="https-expires"
            >
              <UInput
                v-model="httpsExpires"
                type="date"
                data-g0-token-expires
              />
            </UFormField>
          </template>
          <div class="flex flex-wrap gap-2">
            <UButton
              type="submit"
              :label="t('g0.credential.submit')"
              :loading="settingCredential.pending.value"
              :disabled="!credentialReady"
              data-g0-credential-submit
            />
            <UButton
              v-if="credential"
              color="neutral"
              variant="outline"
              :label="t('common.cancel')"
              @click="cancelReplace"
            />
          </div>
        </form>
      </div>

      <!-- 4. 驗證 -->
      <div
        v-if="repository"
        class="space-y-3 rounded-lg border border-default p-4"
        data-g0-verify
      >
        <h3 class="text-sm font-semibold text-highlighted">
          {{ t('g0.verify.title') }}
        </h3>
        <p class="text-sm text-muted">
          {{ repository.verifiedAt ? t('g0.verify.verifiedAt', { date: format.dateTime(repository.verifiedAt) }) : t('g0.verify.notYet') }}
        </p>
        <UButton
          v-if="editable"
          color="neutral"
          variant="outline"
          icon="i-lucide-shield-check"
          :label="t('g0.verify.submit')"
          :loading="verifying.pending.value"
          :disabled="!credential"
          data-g0-verify-submit
          @click="verify"
        />
        <dl
          v-if="repository.effectiveDefaultBranch"
          class="grid gap-2 text-sm sm:grid-cols-[10rem_1fr]"
          data-g0-default-branch
        >
          <dt class="text-muted">
            {{ t('g0.verify.detected') }}
          </dt>
          <dd>
            <bdi class="font-mono text-xs">{{ repository.defaultBranch ?? t('g0.verify.noneDetected') }}</bdi>
          </dd>
          <dt class="text-muted">
            {{ t('g0.verify.effective') }}
          </dt>
          <dd>
            <bdi class="font-mono text-xs">{{ repository.effectiveDefaultBranch }}</bdi>
          </dd>
        </dl>
        <UAlert
          v-if="verified && verified.workspaceFound"
          color="info"
          variant="subtle"
          icon="i-lucide-folder-check"
          :description="t('g0.verify.workspaceFound')"
        />
        <UAlert
          v-if="verified && verified.warnings.length"
          color="warning"
          variant="subtle"
          icon="i-lucide-triangle-alert"
          :title="t('g0.verify.warnings')"
        >
          <template #description>
            <ul class="space-y-1">
              <li
                v-for="warning in verified.warnings"
                :key="warning"
              >
                <code
                  class="font-mono text-xs"
                  translate="no"
                >{{ warning }}</code>
              </li>
            </ul>
          </template>
        </UAlert>
        <form
          v-if="editable"
          class="flex flex-wrap items-end gap-2"
          @submit.prevent="saveOverride"
        >
          <UFormField
            :label="t('g0.verify.override')"
            :help="t('g0.verify.overrideHelp')"
            name="default-branch-override"
            class="min-w-64 flex-1"
          >
            <UInput
              v-model="overrideBranch"
              class="w-full font-mono"
              spellcheck="false"
              autocomplete="off"
            />
          </UFormField>
          <UButton
            type="submit"
            color="neutral"
            variant="outline"
            :label="t('common.save')"
            :loading="overriding.pending.value"
          />
        </form>
      </div>

      <!-- 5. clone -->
      <div
        v-if="inSetup && repository"
        class="space-y-3 rounded-lg border border-default p-4"
        data-g0-clone
      >
        <h3 class="text-sm font-semibold text-highlighted">
          {{ t('g0.clone.title') }}
        </h3>
        <p class="text-sm text-muted">
          {{ t('g0.clone.description') }}
        </p>
        <UButton
          v-if="editable"
          icon="i-lucide-download"
          :label="t('g0.clone.submit')"
          :loading="cloning.pending.value"
          :disabled="!repository.verifiedAt"
          data-g0-clone-submit
          @click="clone"
        />
      </div>

      <!-- 營運設定 -->
      <form
        v-if="!inSetup && repository"
        class="space-y-3 rounded-lg border border-default p-4"
        data-g0-operations
        @submit.prevent="saveOperations"
      >
        <h3 class="text-sm font-semibold text-highlighted">
          {{ t('g0.operations.title') }}
        </h3>
        <p
          v-if="state.data.value.fetch"
          class="text-sm text-muted"
        >
          {{ state.data.value.fetch.ok ? t('g0.operations.lastFetchOk', { date: format.dateTime(state.data.value.fetch.at) }) : t('g0.operations.lastFetchFailed', { date: format.dateTime(state.data.value.fetch.at) }) }}
        </p>
        <UFormField
          :label="t('g0.operations.fetchInterval')"
          :help="t('g0.operations.fetchIntervalHelp', { n: Math.round(repository.fetchIntervalSeconds / 60) }, Math.round(repository.fetchIntervalSeconds / 60))"
          name="fetch-interval"
        >
          <UInput
            v-model.number="fetchMinutes"
            type="number"
            inputmode="numeric"
            :min="1"
            :max="1440"
            step="1"
            :disabled="!editable"
          />
        </UFormField>
        <WbChoiceGroup
          v-model="backupsChoice"
          :legend="t('g0.operations.backups')"
          :description="t('g0.operations.backupsHelp')"
          :items="[{ value: 'on', label: t('g0.operations.backupsOn') }, { value: 'off', label: t('g0.operations.backupsOff') }]"
          :disabled="!editable"
          data-g0-backups
        />
        <div class="grid gap-3 sm:grid-cols-2">
          <UFormField
            :label="t('g0.operations.botName')"
            name="bot-name"
          >
            <UInput
              v-model="botName"
              class="w-full"
              :disabled="!editable"
            />
          </UFormField>
          <UFormField
            :label="t('g0.operations.botEmail')"
            name="bot-email"
          >
            <UInput
              v-model="botEmail"
              type="email"
              class="w-full"
              :disabled="!editable"
            />
          </UFormField>
        </div>
        <p class="text-xs text-muted">
          {{ t('g0.operations.botHelp') }}
        </p>
        <UButton
          v-if="editable"
          type="submit"
          :label="t('common.save')"
          :loading="operating.pending.value"
        />
      </form>
    </template>

    <WbConfirmDialog
      v-model:open="replaceConfirmOpen"
      :title="t('g0.credential.replaceTitle')"
      :description="transport === 'ssh' ? t('g0.credential.replaceSsh') : transport === 'file' ? t('g0.credential.replaceLocal') : t('g0.credential.replaceToken')"
      :confirm-label="t('g0.credential.replaceConfirm')"
      danger
      :pending="settingCredential.pending.value"
      data-g0-replace-confirm
      @confirm="saveCredential"
    >
      <UAlert
        v-if="choice === 'ssh_import'"
        color="warning"
        variant="subtle"
        icon="i-lucide-triangle-alert"
        :title="t('g0.credential.importWarningTitle')"
        :description="t('g0.credential.importWarning')"
      />
    </WbConfirmDialog>
    <WbConfirmDialog
      v-model:open="importConfirmOpen"
      :title="t('g0.credential.importWarningTitle')"
      :description="t('g0.credential.importWarning')"
      :confirm-label="t('g0.credential.importConfirm')"
      danger
      :pending="settingCredential.pending.value"
      @confirm="saveCredential"
    />
  </section>
</template>
