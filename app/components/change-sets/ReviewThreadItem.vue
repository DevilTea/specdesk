<script setup lang="ts">
import { computed, onMounted, shallowRef, useId, watch } from 'vue'
import { useI18n } from '#imports'
import type { ReviewAt, ReviewMessageView, ReviewThreadDetail, ReviewThreadView } from '../../../src/server/projects/reviews'
import WbConfirmDialog from '../workbench/WbConfirmDialog.vue'
import WbLoadError from '../workbench/WbLoadError.vue'
import MentionPicker from './MentionPicker.vue'
import { useAction } from '../../composables/useAction'
import type { MentionSource } from '../../composables/useMentionCandidates'
import { useResource } from '../../composables/useResource'
import { useWorkbenchFeedback } from '../../composables/useWorkbenchFeedback'
import { useWorkbenchFormat } from '../../composables/useWorkbenchFormat'
import { mentionsField, type MentionCandidate } from '../../utils/mention-targets'
import { threadActions, threadAnchorKind, threadAnchorTarget, type ThreadViewer } from '../../utils/review-threads'

/**
 * 一個 Review 留言串（P1-27；27 §2–§4，D122、D125、D126、D288）：狀態、阻擋性、錨點、訊息（含狀態和阻擋性的改變）和 Decision，
 * 以及我能做的動作：回覆、標成可以確認（`ready`）、退回、解決（可以附 Decision）、駁回、改阻擋性。
 *
 * - 按鈕照 `utils/review-threads.ts` 顯示；伺服器每個請求重新檢查，被拒絕時 toast 顯示原因，留言串重新讀。
 * - 解決和駁回之後留言串不再改變（27 §2），所以先確認。Decision 只在解決時記錄（D76），要有定案權限（D125）。
 * - 每則訊息記下留言的人看的版本（27 §4 第 2 點）：回覆帶 `at`（開啟中的變更集，或關閉之後的目標分支）。
 * - 訊息內容、名稱都是資料：只用插值顯示，不當 HTML、不解析連結；mention 的對象照訊息送出當時的名稱。
 * - 修改、撤回訊息和 Decision（27 §4 第 6 點）還沒有畫面，撤回或標記刪除的訊息只顯示狀態。
 * - 每個會新增訊息的動作（回覆、可以確認、退回、改阻擋性、解決、駁回）都帶這裡挑的 mention（27 §5）；候選由頁面讀一次傳進來。
 */
const props = defineProps<{
	thread: ReviewThreadView
	/** `…/review-threads/:threadId`。 */
	api: string
	/** 留言時看的版本。 */
	at: ReviewAt
	viewer: ThreadViewer
	/** mention 的候選（頁面讀一次）。 */
	mentions: MentionSource
	/**
	 * 在語意規格分頁看某個節點的留言串時，那個節點和它的例子列（有 title 的帶 title）：錨定在這個節點上的留言串，對象寫成「整個節點」或
	 * 「例子列「…」」，不寫 ID（D435 (7)）。
	 */
	here?: Readonly<{ node: string; rows: readonly Readonly<{ id: string; title?: string }>[] }>
}>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const feedback = useWorkbenchFeedback()
const format = useWorkbenchFormat()
const uid = useId()

const active = computed(() => props.thread.state === 'open' || props.thread.state === 'ready')
const actions = computed(() => threadActions(props.thread, props.viewer))
const anyAction = computed(() => Object.values(actions.value).some(Boolean))

// ---- 訊息 ----
/** 還開著的留言串預設展開；定案的預設收合。 */
const expanded = shallowRef(active.value)
const detail = useResource(async () => {
	const pages: ReviewMessageView[] = []
	let cursor: string | undefined
	// 訊息依位置分頁：一頁 100 則，全部讀完（一個留言串最多 ARCHIVE_THREAD_MAX_MESSAGES 則，D74）。
	for (;;) {
		const page = await $fetch<ReviewThreadDetail>(props.api, { query: cursor === undefined ? {} : { cursor }, cache: 'no-store' })
		pages.push(...page.messages)
		if (page.nextCursor === undefined || page.messages.length === 0) return { thread: page.thread, messages: pages }
		cursor = page.nextCursor
	}
}, t('changeSet.threads.loadMessagesError'))
const messages = computed(() => detail.data.value?.messages ?? [])
onMounted(() => { if (expanded.value) void detail.refresh() })
watch(expanded, (value) => { if (value && !detail.data.value) void detail.refresh() })
watch(() => `${props.thread.messageCount}:${props.thread.updatedAt}`, () => { if (expanded.value) void detail.refresh() })

const viaLabel = (via: string) => via.startsWith('agent-token:') ? t('changeSet.via.agent') : via.startsWith('personal-token:') ? t('changeSet.via.personal') : ''
const anchorKind = computed(() => threadAnchorKind(props.thread.anchor))
const anchorTarget = computed(() => threadAnchorTarget(props.thread.anchor))
/** 錨定在 `here` 的節點上時，對象用名稱寫；否則是 `undefined`，照舊寫種類和 ID。 */
const hereTarget = computed(() => {
	if (!props.here || anchorKind.value !== 'node' || anchorTarget.value.id !== props.here.node) return undefined
	const row = anchorTarget.value.row
	if (row === undefined) return t('spec.threads.open.whole')
	const title = props.here.rows.find(item => item.id === row)?.title
	return title ? t('spec.threads.open.rowTitled', { title: `\u2068${title}\u2069` }) : t('spec.threads.open.row', { row })
})

const STATE_ICON: Readonly<Record<ReviewThreadView['state'], string>> = { open: 'i-lucide-message-circle', ready: 'i-lucide-circle-dot', resolved: 'i-lucide-circle-check', dismissed: 'i-lucide-circle-slash' }
const STATE_COLOR = { open: 'warning', ready: 'info', resolved: 'success', dismissed: 'neutral' } as const

// ---- 動作 ----
const acting = useAction()
const body = shallowRef('')
const decision = shallowRef('')
const mentioned = shallowRef<readonly MentionCandidate[]>([])
const trimmed = computed(() => body.value.trim())
/** 我看的版本（27 §4、D73）：開著的變更集，或變更集關閉之後的目標 branch。回覆一定要帶。 */
const seen = computed(() => ({ at: props.at }))
/** 屬於已經關閉的變更集的留言串不能再改成阻擋性（阻擋性已經沒有作用，服務會拒絕）。 */
const canSetBlocking = computed(() => actions.value.setBlocking && (props.thread.blocking || 'changeSetId' in props.at))

async function act(path: string, method: 'POST' | 'PATCH', payload: Record<string, unknown>, fallback: string, success: string): Promise<boolean> {
	const done = await acting.run(() => $fetch(`${props.api}${path}`, { method, body: { ...payload, ...mentionsField(mentioned.value) } }), fallback)
	if (done !== undefined) {
		feedback.success(success)
		body.value = ''
		decision.value = ''
		mentioned.value = []
	}
	// 失敗時選擇留著；對象可能已經不是成員或職責（`review.mention_not_found`），重讀候選，不再是候選的由 MentionPicker 拿掉並說明。
	else if (mentioned.value.length) void props.mentions.refresh()
	emit('changed')
	// 成功時清單重讀之後訊息會跟著重讀（上面的 watch）；被拒絕時這裡自己重讀。
	if (done === undefined) await detail.refresh()
	return done !== undefined
}
const optionalBody = () => trimmed.value ? { body: trimmed.value } : {}

/**
 * 狀態的改變（可以確認、退回、解決、駁回）：開啟中的變更集帶我看的版本；變更集關閉之後不帶（伺服器不要求，目標 branch 讀不到時
 * 帶了反而會被拒絕）。回覆和附 Decision 的解決照樣帶。
 */
const transitionSeen = computed(() => 'changeSetId' in props.at ? seen.value : {})
const reply = () => trimmed.value ? act('/messages', 'POST', { body: trimmed.value, ...seen.value }, t('changeSet.threads.reply.failed'), t('changeSet.threads.reply.done')) : undefined
const markReady = () => act('/ready', 'POST', { ...optionalBody(), ...transitionSeen.value }, t('changeSet.threads.ready.failed'), t('changeSet.threads.ready.done'))
const reopen = () => trimmed.value ? act('/reopen', 'POST', { body: trimmed.value, ...transitionSeen.value }, t('changeSet.threads.reopen.failed'), t('changeSet.threads.reopen.done')) : undefined
const setBlocking = () => act('', 'PATCH', { blocking: !props.thread.blocking, ...optionalBody() }, t('changeSet.threads.blocking.failed'), props.thread.blocking ? t('changeSet.threads.blocking.doneAdvisory') : t('changeSet.threads.blocking.doneBlocking'))

const confirming = shallowRef<'resolve' | 'dismiss'>()
const confirmOpen = computed({ get: () => confirming.value !== undefined, set: (value) => { if (!value) confirming.value = undefined } })
const decisionText = computed(() => actions.value.recordDecision ? decision.value.trim() : '')
async function finalize(): Promise<void> {
	const kind = confirming.value
	if (!kind) return
	await (kind === 'resolve'
		// Decision 記下看到的版本和錨點的 digest（D265）：錨點不是變更集時 `at` 必填。
		? await act('/resolve', 'POST', { ...optionalBody(), ...(decisionText.value ? { decision: decisionText.value, at: props.at } : transitionSeen.value) }, t('changeSet.threads.resolve.failed'), t('changeSet.threads.resolve.done'))
		: await act('/dismiss', 'POST', { ...optionalBody(), ...transitionSeen.value }, t('changeSet.threads.dismiss.failed'), t('changeSet.threads.dismiss.done')))
	// 成功或失敗都關掉：留言串已經重新讀，狀態可能已經不同。
	confirming.value = undefined
}
</script>

<template>
  <li
    class="space-y-3 py-3"
    :data-review-thread="thread.id"
    :data-thread-state="thread.state"
    :data-thread-blocking="thread.blocking ? 'true' : 'false'"
  >
    <div class="flex flex-wrap items-center gap-2">
      <UBadge
        :color="STATE_COLOR[thread.state]"
        variant="subtle"
        :icon="STATE_ICON[thread.state]"
        :label="t(`changeSet.threads.state.${thread.state}`)"
        data-thread-state-badge
      />
      <UBadge
        :color="thread.blocking && active ? 'error' : 'neutral'"
        variant="outline"
        :label="thread.blocking ? t('changeSet.threads.blockingLabel') : t('changeSet.threads.advisoryLabel')"
        data-thread-blocking-badge
      />
      <span class="min-w-0 flex-1 text-xs text-muted">
        <span
          v-if="hereTarget !== undefined"
          data-thread-anchor-here
        >{{ t('changeSet.threads.anchor.here', { target: hereTarget }) }}</span>
        <template v-else>
          {{ t(`changeSet.threads.anchor.${anchorKind}`) }}
          <code
            v-if="anchorTarget.id"
            class="font-mono"
            translate="no"
            data-thread-anchor
          >{{ anchorTarget.id }}</code>
          <template v-if="anchorTarget.row">
            {{ t('changeSet.threads.anchor.row') }}
            <code
              class="font-mono"
              translate="no"
            >{{ anchorTarget.row }}</code>
          </template>
        </template>
        · {{ t('changeSet.threads.messageCount', { n: thread.messageCount }, thread.messageCount) }}
        · {{ format.dateTime(thread.updatedAt) }}
        <template v-if="thread.openedBy.agent">
          · {{ t('changeSet.threads.openedByAgent') }}
        </template>
      </span>
      <UButton
        size="sm"
        color="neutral"
        variant="ghost"
        :icon="expanded ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
        :label="expanded ? t('changeSet.threads.collapse') : t('changeSet.threads.expand')"
        :aria-expanded="expanded"
        :aria-controls="`${uid}-body`"
        data-thread-toggle
        @click="expanded = !expanded"
      />
    </div>

    <div
      v-if="thread.decision"
      class="space-y-1 rounded-md border border-default bg-elevated/50 p-3 text-sm"
      data-thread-decision
    >
      <p class="text-xs font-semibold text-highlighted">
        {{ t('changeSet.threads.decision.title') }}
      </p>
      <p
        v-if="thread.decision.deleted"
        class="text-xs text-muted"
      >
        {{ t('changeSet.threads.decision.deleted') }}
      </p>
      <p
        v-else
        class="break-words whitespace-pre-wrap text-default"
        dir="auto"
        data-thread-decision-body
      >
        {{ thread.decision.body }}
      </p>
      <p class="text-xs text-muted">
        <bdi>{{ thread.decision.author.displayName }}</bdi>
        · {{ format.dateTime(thread.decision.recordedAt) }}
        <template v-if="thread.decision.editedAt">
          · {{ t('changeSet.threads.edited') }}
        </template>
      </p>
    </div>

    <div
      v-show="expanded"
      :id="`${uid}-body`"
      class="space-y-3"
    >
      <WbLoadError
        v-if="detail.error.value"
        :title="t('changeSet.threads.loadMessagesError')"
        :error="detail.error.value"
        @retry="detail.refresh()"
      />
      <ol
        v-else-if="messages.length"
        class="space-y-2 border-s-2 border-default ps-3"
        :aria-label="t('changeSet.threads.messages')"
        data-thread-messages
      >
        <li
          v-for="message in messages"
          :key="message.position"
          class="space-y-0.5 text-sm"
          :data-thread-message="message.position"
          :data-message-kind="message.kind"
        >
          <p class="text-xs text-muted">
            <bdi class="font-medium text-default">{{ message.author.displayName }}</bdi>
            <template v-if="viaLabel(message.author.via)">
              · {{ viaLabel(message.author.via) }}
            </template>
            <template v-if="message.author.tokenName">
              · <bdi>{{ message.author.tokenName }}</bdi>
            </template>
            · {{ format.dateTime(message.createdAt) }}
            <template v-if="message.editedAt">
              · {{ t('changeSet.threads.edited') }}
            </template>
          </p>
          <p
            v-if="message.kind === 'state' && message.state"
            class="text-xs font-medium text-highlighted"
            data-message-change
          >
            {{ t(`changeSet.threads.change.${message.state}`) }}
          </p>
          <p
            v-else-if="message.kind === 'blocking'"
            class="text-xs font-medium text-highlighted"
            data-message-change
          >
            {{ message.blocking ? t('changeSet.threads.change.blocking') : t('changeSet.threads.change.advisory') }}
          </p>
          <p
            v-if="message.withdrawn"
            class="text-xs text-muted"
          >
            {{ t('changeSet.threads.withdrawn') }}
          </p>
          <p
            v-else-if="message.deleted"
            class="text-xs text-muted"
          >
            {{ t('changeSet.threads.deleted') }}
          </p>
          <p
            v-else-if="message.body"
            class="break-words whitespace-pre-wrap text-default"
            dir="auto"
            data-message-body
          >
            {{ message.body }}
          </p>
          <p
            v-if="message.mentions.length"
            class="text-xs text-muted"
            data-message-mentions
          >
            {{ t('changeSet.threads.mentions') }}
            <template
              v-for="(mention, index) in message.mentions"
              :key="index"
            >
              <template v-if="index > 0">
                {{ t('common.listSeparator') }}
              </template>
              <bdi>{{ mention.name }}</bdi>
            </template>
          </p>
        </li>
      </ol>
      <p
        v-else-if="detail.loading.value"
        class="text-xs text-muted"
        role="status"
      >
        {{ t('common.loading') }}
      </p>

      <form
        v-if="anyAction"
        class="space-y-2"
        data-thread-actions
        @submit.prevent="reply()"
      >
        <UFormField
          :label="t('changeSet.threads.body.label')"
          :help="thread.state === 'ready' ? t('changeSet.threads.body.helpReady') : t('changeSet.threads.body.help')"
          :name="`${uid}-message`"
        >
          <UTextarea
            v-model="body"
            class="w-full"
            :rows="2"
            autoresize
            :maxlength="20000"
            data-thread-body
          />
        </UFormField>
        <UFormField
          v-if="actions.recordDecision"
          :label="t('changeSet.threads.decision.label')"
          :help="t('changeSet.threads.decision.help')"
          :name="`${uid}-decision`"
        >
          <UTextarea
            v-model="decision"
            class="w-full"
            :rows="2"
            autoresize
            :maxlength="20000"
            data-thread-decision-input
          />
        </UFormField>
        <MentionPicker
          v-model="mentioned"
          :source="mentions"
          :disabled="acting.pending.value"
          data-thread-mentions
        />
        <div class="flex flex-wrap items-center gap-2">
          <UButton
            v-if="actions.reply"
            type="submit"
            size="sm"
            :label="t('changeSet.threads.reply.button')"
            :disabled="acting.pending.value || !trimmed"
            data-thread-reply
          />
          <UButton
            v-if="actions.markReady"
            size="sm"
            color="neutral"
            variant="outline"
            :label="t('changeSet.threads.ready.button')"
            :disabled="acting.pending.value"
            data-thread-ready
            @click="markReady()"
          />
          <UButton
            v-if="actions.reopen"
            size="sm"
            color="neutral"
            variant="outline"
            :label="t('changeSet.threads.reopen.button')"
            :disabled="acting.pending.value || !trimmed"
            data-thread-reopen
            @click="reopen()"
          />
          <UButton
            v-if="actions.resolve"
            size="sm"
            color="neutral"
            variant="outline"
            :label="thread.state === 'ready' ? t('changeSet.threads.resolve.buttonReady') : t('changeSet.threads.resolve.button')"
            :disabled="acting.pending.value"
            data-thread-resolve
            @click="confirming = 'resolve'"
          />
          <UButton
            v-if="actions.dismiss"
            size="sm"
            color="neutral"
            variant="outline"
            :label="t('changeSet.threads.dismiss.button')"
            :disabled="acting.pending.value"
            data-thread-dismiss
            @click="confirming = 'dismiss'"
          />
          <UButton
            v-if="canSetBlocking"
            size="sm"
            color="neutral"
            variant="ghost"
            :label="thread.blocking ? t('changeSet.threads.blocking.toAdvisory') : t('changeSet.threads.blocking.toBlocking')"
            :disabled="acting.pending.value"
            data-thread-set-blocking
            @click="setBlocking()"
          />
        </div>
      </form>
    </div>

    <WbConfirmDialog
      v-model:open="confirmOpen"
      :title="confirming === 'dismiss' ? t('changeSet.threads.dismiss.title') : t('changeSet.threads.resolve.title')"
      :description="confirming === 'dismiss' ? t('changeSet.threads.dismiss.description') : decisionText ? t('changeSet.threads.resolve.descriptionDecision') : t('changeSet.threads.resolve.description')"
      :confirm-label="confirming === 'dismiss' ? t('changeSet.threads.dismiss.confirm') : t('changeSet.threads.resolve.confirm')"
      :pending="acting.pending.value"
      @confirm="finalize"
    />
  </li>
</template>
