<script setup lang="ts">
import { computed, h, onMounted, reactive, ref, shallowRef } from 'vue'
import { navigateTo, useI18n } from '#imports'
import type { DropdownMenuItem, TableColumn } from '@nuxt/ui'
import { keysOfPreset, missingRequirements } from '../../src/application/access/keys'
import type { LabelPreset, MemberLabel } from '../../src/application/access/labels'
import type { MemberKind } from '../../src/application/access/principal'
import { useLiveEvents } from '../composables/useLiveEvents'
import { useAccess } from '../composables/useAccess'
import { useWorkbenchFeedback } from '../composables/useWorkbenchFeedback'
import { useWorkbenchFormat } from '../composables/useWorkbenchFormat'
import { copyText } from '../utils/copy-text'
import { describeFetchError, type FetchErrorDetails } from '../utils/fetch-error'
import { memberInitials } from '../utils/member-initials'
import { keyChanges, keysNoHumanHolds } from '../utils/member-keys'
import { memberLabelText } from '../utils/member-label'
import KitBadge from '~/components/kit/ui/Badge.vue'
import KitButton from '~/components/kit/ui/Button.vue'
import MemberKeyEditor from '../components/access/MemberKeyEditor.vue'
import WbErrorDescription from '../components/workbench/WbErrorDescription.vue'
import WorkbenchPage from '../components/workbench/WorkbenchPage.vue'
import KitLinkButton from '~/components/KitLinkButton.vue'

/**
 * Members (accepted identity decision 12): the served Workspace's roster, for a holder of `members.manage` on a
 * loopback origin or an `https` configured origin (Rule 01a11485-eb86-7a69-bf1b-70d492ee3be4).
 * Each member is listed with its kind, label, key count, Tokens and linked platform account (Rule
 * 01a11c09-ba13-71f1-8194-898b221f6c8a), and its keys are edited in the key checklist (Rule
 * 01a11c09-ba80-7bef-96fe-4a4bae3ab528). Tokens are revealed once at creation.
 *
 * P0-05：人改用平台帳號登入，名冊的邀請連結和 session 清單拿掉了；人類成員可以連結一個平台帳號（帳號名稱），
 * 那個帳號登入後就以這個成員的 key 操作。帳號本身的管理（建立、設定連結、停用）是平台管理員的事（P0-18）。
 */
type MemberAccount = Readonly<{ id: string; username: string; displayName: string; active: boolean }>
type MemberRow = Readonly<{ id: string; nickname: string; kind: MemberKind; createdAt: string; activeTokens: number; keys: readonly string[]; label: MemberLabel; account: MemberAccount | null }>
type Roster = Readonly<{ workspaceRoot: string; hint: string; members: MemberRow[]; presets: LabelPreset[] }>
type TokenRow = Readonly<{ id: string; member: string; memberId: string; label: string; createdAt: string; expiresAt: string | null; lastUsedAt: string | null; active: boolean }>
type Attempts = Readonly<{ total: number; recent: readonly Readonly<{ at: string; userAgent: string }>[] }>

// Untyped request helper: Nitro's typed-route inference overflows on this many access routes.
const api = $fetch as unknown as <T = unknown>(url: string, options?: Readonly<Record<string, unknown>>) => Promise<T>

const { t } = useI18n()
const access = useAccess()
const feedback = useWorkbenchFeedback()
const fmt = useWorkbenchFormat()

const roster = ref<Roster>()
const tokens = ref<TokenRow[]>([])
const attempts = ref<Attempts>({ total: 0, recent: [] })
const loading = ref(true)
const loadError = ref('')
/** This origin does not serve roster administration (an `http` network origin, Rule 01a12500-b105-7773-822f-359d4dcbd1da). */
const adminOriginRefused = ref(false)

const kindItems = computed(() => (['human', 'agent'] as const).map(kind => ({ label: t(`access.kind.${kind}`), value: kind })))
const labelText = (label: MemberLabel) => memberLabelText(label, t('access.label.custom'))

async function load(): Promise<void> {
	loadError.value = ''
	adminOriginRefused.value = false
	try {
		const [members, tokenList, attemptList] = await Promise.all([
			api<Roster>('/api/access/members'),
			api<{ tokens: TokenRow[] }>('/api/access/tokens'),
			api<Attempts>('/api/access/mcp-attempts'),
		])
		roster.value = members
		tokens.value = tokenList.tokens.filter(token => token.active)
		attempts.value = attemptList
	}
	catch (cause) {
		const details = describeFetchError(cause, t('access.members.errorTitle'))
		loadError.value = details.message
		adminOriginRefused.value = details.code === 'access.admin_origin_rejected'
	}
	finally {
		loading.value = false
	}
}

onMounted(load)
// Live refresh: the roster or its credentials changed elsewhere (another manager, the CLI).
useLiveEvents().onAccess(() => { void load() })

async function mutate(run: () => Promise<unknown>, success?: string): Promise<boolean> {
	try {
		await run()
		if (success) feedback.success(success)
		await load()
		return true
	}
	catch (cause) {
		feedback.error(cause, t('access.members.errorTitle'))
		return false
	}
}

const isSelf = (row: MemberRow) => row.id === access.member.value?.id

// ---- Add a member, or edit one's nickname and keys ("Edit access") ----
/** `account`：連結的平台帳號的帳號名稱（只有人類成員），空字串表示不連結。 */
type Editor = { member?: MemberRow; nickname: string; kind: MemberKind; keys: string[]; account: string }
const editorOpen = ref(false)
const editor = reactive<Editor>({ nickname: '', kind: 'human', keys: [], account: '' })
const saving = ref(false)
const editorError = shallowRef<FetchErrorDetails>()
const presets = computed(() => roster.value?.presets ?? [])

/** The keys of the preset with this `id` for a member of this kind, when the Workspace has it. */
function presetKeys(id: string, kind: MemberKind): string[] {
	const preset = presets.value.find(item => item.id === id)
	return preset ? keysOfPreset(kind, preset.keys) : []
}

function openAdd(kind: MemberKind = 'human'): void {
	Object.assign(editor, { member: undefined, nickname: '', kind, keys: presetKeys(kind === 'agent' ? 'editor' : 'reviewer', kind), account: '' })
	editorError.value = undefined
	editorOpen.value = true
}

function openEdit(row: MemberRow): void {
	Object.assign(editor, { member: row, nickname: row.nickname, kind: row.kind, keys: [...row.keys], account: row.account?.username ?? '' })
	editorError.value = undefined
	editorOpen.value = true
}

/** A new member's kind decides its keys: an Agent never gets a `humanOnly` key (Rule 01a11485-eac6-730b-b66b-309cc9efb169). */
function setNewKind(kind: MemberKind): void {
	editor.kind = kind
	editor.keys = keysOfPreset(kind, editor.keys)
}

async function saveEditor(): Promise<void> {
	if (saving.value) return
	const nickname = editor.nickname.trim()
	const account = editor.kind === 'human' ? editor.account.trim().toLowerCase() : ''
	const member = editor.member
	saving.value = true
	editorError.value = undefined
	try {
		if (!member) {
			await api('/api/access/members', { method: 'POST', body: { nickname, kind: editor.kind, keys: editor.keys, ...(account ? { account } : {}) } })
			feedback.success(t('access.members.added', { nickname }))
		}
		else {
			// Only the keys granted and revoked against the member as loaded are sent: the server applies
			// them to its current keys, so a concurrent change is kept (owner ruling 1 of 2026-10-11 on
			// PR #191), and a rename alone leaves a key set written by hand as it is (Rules
			// 01a11c09-b779-7f5f-ba47-170a584a09ce and 01a11c33-24ab-76c8-8811-13d938153cad).
			const { grant, revoke } = keyChanges(member.keys, editor.keys)
			const body = {
				...(grant.length > 0 ? { grant } : {}),
				...(revoke.length > 0 ? { revoke } : {}),
				...(nickname !== member.nickname ? { nickname } : {}),
				...(member.kind === 'human' && account !== (member.account?.username ?? '') ? { account: account || null } : {}),
			}
			if (Object.keys(body).length > 0) {
				await api(`/api/access/members/${member.id}`, { method: 'PATCH', body })
				feedback.success(t('access.members.updated', { nickname }))
			}
		}
		editorOpen.value = false
		if (member && isSelf(member)) {
			// The signed-in member's own keys changed: what the Workbench offers follows them.
			await access.reload()
			if (!access.can('members.manage')) {
				await navigateTo('/')
				return
			}
		}
		await load()
	}
	catch (cause) {
		editorError.value = describeFetchError(cause, t('access.members.errorTitle'))
	}
	finally {
		saving.value = false
	}
}

/** Rule 01a11c33-24ab-76c8-8811-13d938153cad: a stored key set that lacks a requirement, flagged until it is next written. */
const gapsOf = (row: MemberRow) => missingRequirements(row.keys)
const gapText = (row: MemberRow) => gapsOf(row).map(gap => t('access.keys.gap', { key: gap.key, keys: gap.missing.join(', ') })).join(' ')

/** Rule 01a11c09-bbc9-721f-903c-27c615692624: the catalog keys no human member holds. */
const unheldKeys = computed(() => roster.value ? keysNoHumanHolds(roster.value.members) : [])
function openOwnChecklist(): void {
	const self = roster.value?.members.find(isSelf)
	if (self) openEdit(self)
}

const removing = ref<MemberRow>()
async function removeMember(): Promise<void> {
	const row = removing.value
	if (!row) return
	if (await mutate(() => api(`/api/access/members/${row.id}`, { method: 'DELETE' }), t('access.members.removed', { nickname: row.nickname })))
		removing.value = undefined
}

// ---- Tokens (create once, reveal once) ----
const tokenFor = ref<MemberRow>()
const tokenForm = reactive<{ label: string; expires: '90' | '30' | 'never' }>({ label: '', expires: '90' })
const revealed = ref('')
const expiryItems = computed(() => [
	{ label: t('access.tokens.expires90'), value: '90' },
	{ label: t('access.tokens.expires30'), value: '30' },
	{ label: t('access.tokens.expiresNever'), value: 'never' },
])
function openToken(row: MemberRow): void {
	tokenFor.value = row
	tokenForm.label = ''
	tokenForm.expires = '90'
	revealed.value = ''
}
async function createToken(): Promise<void> {
	const row = tokenFor.value
	if (!row) return
	try {
		const result = await api<{ credential: string }>('/api/access/tokens', {
			method: 'POST',
			body: { memberId: row.id, ...(tokenForm.label.trim() ? { label: tokenForm.label.trim() } : {}), expiresInDays: tokenForm.expires === 'never' ? null : Number(tokenForm.expires) },
		})
		revealed.value = result.credential
		await load()
	}
	catch (cause) {
		feedback.error(cause, t('access.members.errorTitle'))
	}
}
function closeToken(): void {
	tokenFor.value = undefined
	revealed.value = ''
}
async function revokeToken(row: TokenRow): Promise<void> {
	await mutate(() => api(`/api/access/tokens/${row.id}`, { method: 'DELETE' }), t('access.tokens.revoked', { id: row.id }))
}

async function copy(value: string): Promise<void> {
	if (await copyText(value)) feedback.success(t('access.tokens.copied'))
	else feedback.error(undefined, t('access.tokens.copyFailed'))
}

// ---- MCP clients without a token ----
const latestAttempt = computed(() => attempts.value.recent[0])
function createAgentToken(): void {
	const agent = roster.value?.members.find(member => member.kind === 'agent')
	if (agent) openToken(agent)
	else openAdd('agent')
}

function memberActions(row: MemberRow): DropdownMenuItem[][] {
	const first: DropdownMenuItem[] = [
		{ label: t('access.members.editAccess'), icon: 'i-lucide-shield-check', onSelect: () => openEdit(row) },
		{ label: t('access.members.createToken'), icon: 'i-lucide-key-round', onSelect: () => openToken(row) },
	]
	return [first, [{ label: t('access.members.remove'), icon: 'i-lucide-user-minus', color: 'error', disabled: isSelf(row), onSelect: () => { removing.value = row } }]]
}

const memberColumns = computed<TableColumn<MemberRow>[]>(() => [
	{ accessorKey: 'nickname', header: t('access.members.columns.member') },
	{ accessorKey: 'kind', header: t('access.members.columns.kind') },
	{ id: 'label', header: t('access.members.columns.label') },
	{ id: 'keys', header: t('access.members.columns.keys') },
	{ accessorKey: 'activeTokens', header: t('access.members.columns.tokens') },
	{ id: 'account', header: t('access.members.columns.account') },
	{ id: 'actions', header: () => h('span', { class: 'sr-only' }, t('access.members.actionsColumn')) },
])
const tokenColumns = computed<TableColumn<TokenRow>[]>(() => [
	{ accessorKey: 'id', header: t('access.tokens.columns.token') },
	{ accessorKey: 'member', header: t('access.tokens.columns.member') },
	{ accessorKey: 'label', header: t('access.tokens.columns.label') },
	{ accessorKey: 'expiresAt', header: t('access.tokens.columns.expires') },
	{ accessorKey: 'lastUsedAt', header: t('access.tokens.columns.lastUsed') },
	{ id: 'actions', header: () => h('span', { class: 'sr-only' }, t('access.members.actionsColumn')) },
])
const tableUi = { th: 'text-xs font-medium text-muted whitespace-nowrap', td: 'text-sm' }
</script>

<template>
  <WorkbenchPage
    id="members"
    :title="t('access.members.title')"
  >
    <div class="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col overflow-y-auto">
      <header class="flex flex-wrap items-start justify-between gap-3 border-b border-default px-4 py-4">
        <div class="min-w-0 space-y-1">
          <h1 class="text-headline font-semibold text-highlighted">
            {{ t('access.members.title') }}
          </h1>
          <p class="text-sm text-muted">
            {{ t('access.members.subtitle') }}
          </p>
          <p
            v-if="roster"
            class="flex flex-wrap items-center gap-1.5 text-xs text-muted"
          >
            <KitBadge
              tone="neutral"
              variant="soft"
              class="font-mono"
            >
              {{ t('access.members.rosterLabel', { hint: roster.hint }) }}
            </KitBadge>
            <span
              class="min-w-0 truncate font-mono"
              translate="no"
            >{{ roster.workspaceRoot }}</span>
          </p>
          <p
            v-if="roster"
            class="text-xs text-dimmed"
          >
            {{ t('access.members.rosterHelp') }}
          </p>
        </div>
        <KitButton
          v-if="!adminOriginRefused"
          variant="primary"
          icon="user-plus"
          @click="openAdd()"
        >
          {{ t('access.members.add') }}
        </KitButton>
      </header>

      <UAlert
        v-if="adminOriginRefused"
        data-testid="admin-origin-refused"
        color="warning"
        variant="subtle"
        icon="i-lucide-shield-alert"
        :title="t('access.members.adminOriginTitle')"
        :description="loadError"
        :ui="{ root: 'rounded-none border-b border-default' }"
      />

      <UAlert
        v-else-if="loadError"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-alert"
        :title="t('access.members.errorTitle')"
        :description="loadError"
        :ui="{ root: 'rounded-none border-b border-default' }"
      />

      <UAlert
        v-if="attempts.total > 0"
        data-testid="mcp-attempts"
        color="warning"
        variant="subtle"
        icon="i-lucide-plug-zap"
        :title="t('access.mcpAttempts.title')"
        :description="t('access.mcpAttempts.description', { n: attempts.total, time: fmt.dateTime(latestAttempt?.at), agent: latestAttempt?.userAgent || t('access.mcpAttempts.unknownAgent') }, attempts.total)"
        :actions="[{ label: t('access.mcpAttempts.action'), color: 'neutral', variant: 'outline', icon: 'i-lucide-key-round', onClick: createAgentToken }]"
        :ui="{ root: 'rounded-none border-b border-default' }"
      />

      <UAlert
        v-if="unheldKeys.length > 0 && access.can('members.manage')"
        data-testid="unheld-keys"
        color="info"
        variant="subtle"
        icon="i-lucide-key-square"
        :title="t('access.members.unheldTitle', { n: unheldKeys.length }, unheldKeys.length)"
        :ui="{ root: 'rounded-none border-b border-default' }"
      >
        <template #description>
          <p class="space-y-1">
            <span class="block">{{ t('access.members.unheldDescription') }}</span>
            <code
              class="block font-mono text-xs"
              translate="no"
              data-unheld-keys
            >{{ unheldKeys.join(', ') }}</code>
          </p>
        </template>
        <template #actions>
          <KitButton
            v-if="roster?.members.some(isSelf)"
            variant="outline"
            size="sm"
            icon="list-checks"
            data-unheld-open-checklist
            @click="openOwnChecklist"
          >
            {{ t('access.members.unheldAction') }}
          </KitButton>
          <KitLinkButton
            to="/workspace/access-presets"
            variant="outline"
            size="sm"
            icon="key-square"
            data-unheld-open-presets
          >
            {{ t('access.members.unheldPresetsAction') }}
          </KitLinkButton>
        </template>
      </UAlert>

      <section
        class="border-b border-default px-4 py-3"
        data-members-table
      >
        <UTable
          :data="roster?.members ?? []"
          :columns="memberColumns"
          :loading="loading"
          :ui="tableUi"
        >
          <template #nickname-cell="{ row }">
            <div class="flex items-center gap-2">
              <UAvatar
                :text="memberInitials(row.original.nickname)"
                :icon="row.original.kind === 'agent' ? 'i-lucide-bot' : undefined"
                size="2xs"
              />
              <span class="font-medium text-highlighted">{{ row.original.nickname }}</span>
              <KitBadge
                v-if="isSelf(row.original)"
                tone="neutral"
                variant="soft"
              >
                {{ t('access.members.you') }}
              </KitBadge>
            </div>
          </template>
          <template #kind-cell="{ row }">
            <span class="text-muted">{{ t(`access.kind.${row.original.kind}`) }}</span>
          </template>
          <template #account-cell="{ row }">
            <span
              v-if="row.original.account"
              class="inline-flex items-center gap-1.5"
              data-member-account
            >
              <span
                class="font-mono text-default"
                translate="no"
              >{{ row.original.account.username }}</span>
              <KitBadge
                v-if="!row.original.account.active"
                tone="warning"
                variant="subtle"
              >
                {{ t('access.members.accountDeactivated') }}
              </KitBadge>
            </span>
            <span
              v-else
              class="text-muted"
            >{{ row.original.kind === 'human' ? t('access.members.accountNone') : '—' }}</span>
          </template>
          <template #label-cell="{ row }">
            <div class="flex flex-wrap items-center gap-1.5">
              <KitBadge
                tone="neutral"
                variant="soft"
                data-member-label
              >
                {{ labelText(row.original.label) }}
              </KitBadge>
              <UTooltip
                v-if="gapsOf(row.original).length > 0"
                :text="gapText(row.original)"
              >
                <KitBadge
                  tone="warning"
                  variant="subtle"
                  icon="triangle-alert"
                  data-member-key-gap
                  :aria-description="gapText(row.original)"
                >
                  {{ t('access.keys.gapBadge') }}
                </KitBadge>
              </UTooltip>
            </div>
          </template>
          <template #keys-cell="{ row }">
            <KitButton
              variant="link-muted"
              size="sm"
              data-member-key-count
              :aria-label="t('access.members.editAccessFor', { nickname: row.original.nickname })"
              @click="openEdit(row.original)"
            >
              {{ t('access.keys.count', { n: row.original.keys.length }, row.original.keys.length) }}
            </KitButton>
          </template>
          <template #actions-cell="{ row }">
            <div class="flex justify-end">
              <UDropdownMenu
                :items="memberActions(row.original)"
                :content="{ align: 'end' }"
              >
                <KitButton
                  variant="ghost"
                  icon="ellipsis"
                  size="sm"
                  icon-only
                  :label="t('access.members.actionsLabel', { nickname: row.original.nickname })"
                />
              </UDropdownMenu>
            </div>
          </template>
        </UTable>
      </section>

      <section class="space-y-2 border-b border-default px-4 py-3">
        <h2 class="text-sm font-semibold text-highlighted">
          {{ t('access.tokens.title') }}
        </h2>
        <UTable
          :data="tokens"
          :columns="tokenColumns"
          :loading="loading"
          :empty="t('access.tokens.empty')"
          :ui="tableUi"
        >
          <template #id-cell="{ row }">
            <span
              class="font-mono text-xs"
              translate="no"
            >{{ row.original.id }}</span>
          </template>
          <template #label-cell="{ row }">
            <span class="text-muted">{{ row.original.label || '—' }}</span>
          </template>
          <template #expiresAt-cell="{ row }">
            {{ row.original.expiresAt ? fmt.date(row.original.expiresAt) : t('access.tokens.never') }}
          </template>
          <template #lastUsedAt-cell="{ row }">
            <span class="text-muted">{{ row.original.lastUsedAt ? fmt.dateTime(row.original.lastUsedAt) : t('access.tokens.unused') }}</span>
          </template>
          <template #actions-cell="{ row }">
            <div class="flex justify-end">
              <KitButton
                variant="outline"
                size="xs"
                :aria-label="t('access.tokens.revokeLabel', { id: row.original.id })"
                @click="revokeToken(row.original)"
              >
                {{ t('access.tokens.revoke') }}
              </KitButton>
            </div>
          </template>
        </UTable>
      </section>
    </div>

    <USlideover
      v-model:open="editorOpen"
      side="right"
      :title="editor.member ? t('access.members.editTitle', { nickname: editor.member.nickname }) : t('access.members.addTitle')"
      :description="editor.member ? t('access.members.editDescription') : t('access.members.addDescription')"
      :dismissible="!saving"
      :ui="{ content: 'max-w-xl', body: 'flex min-h-0 flex-col gap-4 p-4 sm:p-4' }"
    >
      <template #body>
        <UForm
          :state="editor"
          class="space-y-4"
          data-member-editor
          @submit="saveEditor"
        >
          <UFormField
            :label="t('access.members.nicknameLabel')"
            :help="t('access.members.nicknameHelp')"
            name="nickname"
            required
          >
            <UInput
              v-model="editor.nickname"
              autocomplete="off"
              spellcheck="false"
              class="w-full font-mono"
              data-member-editor-nickname
            />
          </UFormField>
          <UFormField
            :label="t('access.members.kindLabel')"
            :help="t('access.members.kindHelp')"
            name="kind"
          >
            <USelect
              v-if="!editor.member"
              :model-value="editor.kind"
              :items="kindItems"
              class="w-full"
              data-member-editor-kind
              @update:model-value="(value: MemberKind) => setNewKind(value)"
            />
            <p
              v-else
              class="text-sm text-default"
              data-member-editor-kind
            >
              {{ t(`access.kind.${editor.kind}`) }}
            </p>
          </UFormField>
          <UFormField
            v-if="editor.kind === 'human'"
            :label="t('access.members.accountLabel')"
            :help="t('access.members.accountHelp')"
            name="account"
          >
            <UInput
              v-model="editor.account"
              autocomplete="off"
              spellcheck="false"
              class="w-full font-mono"
              data-member-editor-account
            />
          </UFormField>
          <MemberKeyEditor
            v-model:keys="editor.keys"
            :kind="editor.kind"
            :presets="presets"
          />
          <UAlert
            v-if="editorError"
            color="error"
            variant="subtle"
            icon="i-lucide-circle-alert"
            :title="editorError.message"
            role="alert"
            data-member-editor-error
            :data-code="editorError.code"
          >
            <template #description>
              <WbErrorDescription
                :headline="editorError.message"
                :diagnostics="editorError.diagnostics"
                :status-code="editorError.statusCode"
              />
            </template>
          </UAlert>
          <div class="flex justify-end gap-2">
            <KitButton
              variant="outline"
              :disabled="saving"
              @click="editorOpen = false"
            >
              {{ t('common.cancel') }}
            </KitButton>
            <KitButton
              type="submit"
              variant="primary"
              :loading="saving"
              :disabled="!editor.nickname.trim()"
              data-member-editor-save
            >
              {{ editor.member ? t('access.members.save') : t('access.members.add') }}
            </KitButton>
          </div>
        </UForm>
      </template>
    </USlideover>

    <UModal
      :open="Boolean(tokenFor)"
      :title="tokenFor ? (revealed ? t('access.tokens.revealTitle') : t('access.tokens.createTitle', { nickname: tokenFor.nickname })) : ''"
      :description="revealed ? t('access.tokens.revealDescription') : t('access.tokens.createDescription')"
      @update:open="(open: boolean) => { if (!open) closeToken() }"
    >
      <template #body>
        <div
          v-if="revealed"
          class="space-y-3"
        >
          <div class="flex items-center gap-2">
            <UInput
              :model-value="revealed"
              readonly
              class="w-full font-mono"
              data-testid="revealed-token"
              @focus="($event.target as HTMLInputElement).select()"
            />
            <KitButton
              variant="outline"
              icon="copy"
              @click="copy(revealed)"
            >
              {{ t('access.tokens.copy') }}
            </KitButton>
          </div>
          <p class="text-xs text-muted">
            {{ t('access.tokens.mcpHint') }}
          </p>
          <div class="flex justify-end">
            <KitButton
              variant="outline"
              @click="closeToken"
            >
              {{ t('common.close') }}
            </KitButton>
          </div>
        </div>
        <UForm
          v-else
          :state="tokenForm"
          class="space-y-4"
          @submit="createToken"
        >
          <UFormField
            :label="t('access.tokens.labelLabel')"
            name="label"
          >
            <UInput
              v-model="tokenForm.label"
              :placeholder="t('access.tokens.labelPlaceholder')"
              class="w-full"
            />
          </UFormField>
          <UFormField
            :label="t('access.tokens.expiresLabel')"
            name="expires"
          >
            <USelect
              v-model="tokenForm.expires"
              :items="expiryItems"
              class="w-full"
            />
          </UFormField>
          <div class="flex justify-end gap-2">
            <KitButton
              variant="outline"
              @click="closeToken"
            >
              {{ t('common.cancel') }}
            </KitButton>
            <KitButton
              type="submit"
              variant="primary"
            >
              {{ t('access.members.createToken') }}
            </KitButton>
          </div>
        </UForm>
      </template>
    </UModal>

    <UModal
      :open="Boolean(removing)"
      :title="removing ? t('access.members.removeTitle', { nickname: removing.nickname }) : ''"
      :description="t('access.members.removeDescription')"
      @update:open="(open: boolean) => { if (!open) removing = undefined }"
    >
      <template #body>
        <div class="flex justify-end gap-2">
          <KitButton
            variant="outline"
            @click="removing = undefined"
          >
            {{ t('common.cancel') }}
          </KitButton>
          <KitButton
            variant="danger"
            icon="user-minus"
            @click="removeMember"
          >
            {{ t('access.members.remove') }}
          </KitButton>
        </div>
      </template>
    </UModal>
  </WorkbenchPage>
</template>
