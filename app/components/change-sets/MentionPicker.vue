<script setup lang="ts">
import { computed, nextTick, shallowRef, useId, useTemplateRef, watch } from 'vue'
import { useI18n } from '#imports'
import WbLoadError from '../workbench/WbLoadError.vue'
import type { MentionSource } from '../../composables/useMentionCandidates'
import { filterMentionCandidates, MENTION_TARGET_MAX, mentionCandidateKey, mentionSelectionFull, pruneMentionSelection, toggleMention, type MentionCandidate } from '../../utils/mention-targets'

/**
 * 寫留言時挑要 mention 的成員和職責（P1-27；27 §5，D150、D293）。選到的對象由表單放進訊息旁的 `mentions` 欄位，不解析內文。
 *
 * - 候選由頁面讀一次（`useMentionCandidates`），這裡只顯示：成員和職責分兩組，成員寫顯示名稱和帳號名稱，職責寫名稱。名稱都是資料，
 *   只用插值顯示（`<bdi>`）。
 * - 選到的對象列在上面，每個都可以拿掉；挑選的清單收合在按鈕後面（一頁可能有很多留言串），展開之後可以篩選。每個對象是一個切換
 *   按鈕（`aria-pressed`），和 `WbChoiceGroup` 一樣整列都是點擊目標。
 * - 最多 {@link MENTION_TARGET_MAX} 個不同的對象：挑滿之後還沒挑的停用，並說明原因。
 * - 候選重讀之後（例如伺服器因為對象已經不是成員或職責而拒絕，表單重讀候選），不再是候選的對象從選擇裡拿掉，並列出拿掉了哪些。
 * - 候選讀不到時顯示錯誤和重試；表單照樣可以送出，只是不帶 mention。
 */
const props = defineProps<{
	source: MentionSource
	disabled?: boolean
	/** 額外的說明，例如影響確認串會自動 mention 定案的職責。 */
	note?: string
}>()
const model = defineModel<readonly MentionCandidate[]>({ required: true })
const { t } = useI18n()
const uid = useId()

const expanded = shallowRef(false)
const query = shallowRef('')
const chosen = computed(() => new Set(model.value.map(mentionCandidateKey)))
const full = computed(() => mentionSelectionFull(model.value))
const shown = computed(() => filterMentionCandidates(props.source.candidates.value ?? [], query.value))
const shownMembers = computed(() => shown.value.filter(candidate => candidate.kind === 'account'))
const shownRoles = computed(() => shown.value.filter(candidate => candidate.kind === 'role'))

function toggle(candidate: MentionCandidate): void {
	model.value = toggleMention(model.value, candidate)
	dropped.value = []
}

const root = useTemplateRef<HTMLElement>('root')
/** 從上面那一列拿掉對象：那顆按鈕跟著消失，焦點移到展開清單的按鈕，不掉回頁面開頭。 */
function remove(candidate: MentionCandidate): void {
	toggle(candidate)
	void nextTick(() => root.value?.querySelector<HTMLElement>('[data-mention-toggle]')?.focus())
}

/** 最近一次重讀候選時拿掉的對象：告訴使用者，不悄悄送出或悄悄拿掉。 */
const dropped = shallowRef<readonly MentionCandidate[]>([])
/** 選擇是這裡重讀候選之後換掉的（不是表單送出成功之後清空的）。 */
let pruning = false
watch(() => props.source.candidates.value, (candidates) => {
	// 沒挑任何對象的挑選器（一頁上大多數都是）不用比。
	if (!candidates || model.value.length === 0) return
	const pruned = pruneMentionSelection(model.value, candidates)
	if (pruned.dropped.length) dropped.value = pruned.dropped
	// 名稱沒變、也沒有拿掉任何對象時不換掉選擇（重讀到的候選是新的物件，不能比是不是同一個）。
	const renamed = pruned.kept.some((item, index) => {
		const before = model.value[index]!
		return item.name !== before.name || (item.kind === 'account' && before.kind === 'account' && item.username !== before.username)
	})
	if (pruned.dropped.length || renamed) {
		pruning = true
		model.value = pruned.kept
	}
})
// 表單送出成功、清空選擇時，拿掉的說明也不用再留著。
watch(model, (selection) => {
	if (pruning) pruning = false
	else if (selection.length === 0) dropped.value = []
})

function open(): void {
	expanded.value = !expanded.value
	// 打開時重讀一次讀不到的候選。
	if (expanded.value && !props.source.candidates.value && !props.source.loading.value) void props.source.refresh()
}
</script>

<template>
  <div
    ref="root"
    class="space-y-2"
    data-mention-picker
  >
    <div class="space-y-0.5">
      <p
        :id="`${uid}-label`"
        class="text-sm font-medium text-highlighted"
      >
        {{ t('changeSet.mentions.label') }}
      </p>
      <p
        :id="`${uid}-help`"
        class="text-xs text-muted"
      >
        {{ t('changeSet.mentions.help') }}
        <template v-if="note">
          {{ note }}
        </template>
      </p>
    </div>

    <ul
      v-if="model.length"
      class="flex flex-wrap gap-1.5"
      :aria-labelledby="`${uid}-label`"
      data-mention-selected
    >
      <li
        v-for="item in model"
        :key="mentionCandidateKey(item)"
        class="inline-flex items-center gap-1 rounded-md border border-default bg-elevated/50 py-0.5 ps-2 text-xs"
        :data-mention-selected-item="mentionCandidateKey(item)"
      >
        <UIcon
          :name="item.kind === 'role' ? 'i-lucide-users' : 'i-lucide-user'"
          class="size-3.5 shrink-0 text-dimmed"
          aria-hidden="true"
        />
        <span class="sr-only">{{ item.kind === 'role' ? t('changeSet.mentions.roleLabel') : t('changeSet.mentions.memberLabel') }}</span>
        <bdi class="font-medium text-default">{{ item.name }}</bdi>
        <span
          v-if="item.kind === 'account'"
          class="font-mono text-muted"
          translate="no"
        >{{ item.username }}</span>
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-x"
          :aria-label="t('changeSet.mentions.remove', { name: item.name })"
          :disabled="disabled"
          data-mention-remove
          @click="remove(item)"
        />
      </li>
    </ul>

    <p
      v-if="dropped.length"
      class="text-xs text-warning"
      role="status"
      data-mention-dropped
    >
      {{ t('changeSet.mentions.dropped') }}
      <template
        v-for="(item, index) in dropped"
        :key="mentionCandidateKey(item)"
      >
        <template v-if="index > 0">
          {{ t('common.listSeparator') }}
        </template>
        <bdi>{{ item.name }}</bdi>
      </template>
    </p>

    <UButton
      size="sm"
      color="neutral"
      variant="outline"
      :icon="expanded ? 'i-lucide-chevron-up' : 'i-lucide-at-sign'"
      :label="expanded ? t('changeSet.mentions.close') : t('changeSet.mentions.open')"
      :aria-expanded="expanded"
      :aria-controls="`${uid}-panel`"
      :aria-describedby="`${uid}-help`"
      data-mention-toggle
      @click="open()"
    />

    <div
      v-show="expanded"
      :id="`${uid}-panel`"
      class="space-y-2 rounded-md border border-default p-3"
      data-mention-panel
    >
      <!-- 收合時不畫候選：一頁可能有很多留言串，每串各有一個挑選器。 -->
      <template v-if="expanded">
        <WbLoadError
          v-if="source.error.value"
          :title="t('changeSet.mentions.loadError')"
          :error="source.error.value"
          @retry="source.refresh()"
        />
        <p
          v-if="!source.candidates.value && source.loading.value"
          class="text-xs text-muted"
          role="status"
        >
          {{ t('common.loading') }}
        </p>
        <template v-if="source.candidates.value">
          <UFormField
            :label="t('changeSet.mentions.filter')"
            :name="`${uid}-filter`"
          >
            <UInput
              v-model="query"
              class="w-full"
              type="search"
              icon="i-lucide-search"
              autocomplete="off"
              data-mention-filter
              @keydown.enter.prevent
            />
          </UFormField>
          <p
            class="text-xs"
            :class="full ? 'text-warning' : 'text-muted'"
            role="status"
            data-mention-count
            :data-mention-full="full ? 'true' : 'false'"
          >
            {{ full ? t('changeSet.mentions.full', { max: MENTION_TARGET_MAX }) : t('changeSet.mentions.count', { n: model.length, max: MENTION_TARGET_MAX }, model.length) }}
          </p>
          <p
            v-if="shown.length === 0"
            class="text-xs text-muted"
            data-mention-empty
          >
            {{ t('changeSet.mentions.empty') }}
          </p>
          <fieldset
            v-for="group in [{ kind: 'account', items: shownMembers }, { kind: 'role', items: shownRoles }].filter(entry => entry.items.length)"
            :key="group.kind"
            class="space-y-1"
            :data-mention-group="group.kind"
          >
            <legend class="text-xs font-semibold text-highlighted">
              {{ group.kind === 'role' ? t('changeSet.mentions.roles') : t('changeSet.mentions.members') }}
            </legend>
            <ul class="grid max-h-60 gap-1 overflow-y-auto sm:grid-cols-2">
              <li
                v-for="candidate in group.items"
                :key="mentionCandidateKey(candidate)"
              >
                <button
                  type="button"
                  class="flex min-h-(--wb-target) w-full items-center gap-2 rounded-md border px-2 py-1 text-start text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-60"
                  :class="chosen.has(mentionCandidateKey(candidate)) ? 'border-primary bg-primary/10 text-highlighted' : 'border-default hover:bg-elevated/50'"
                  :aria-pressed="chosen.has(mentionCandidateKey(candidate))"
                  :disabled="disabled || (full && !chosen.has(mentionCandidateKey(candidate)))"
                  :data-mention-candidate="mentionCandidateKey(candidate)"
                  @click="toggle(candidate)"
                >
                  <UIcon
                    :name="chosen.has(mentionCandidateKey(candidate)) ? 'i-lucide-square-check' : 'i-lucide-square'"
                    class="size-4 shrink-0"
                    :class="chosen.has(mentionCandidateKey(candidate)) ? 'text-primary' : 'text-dimmed'"
                    aria-hidden="true"
                  />
                  <span class="min-w-0">
                    <bdi class="block truncate font-medium">{{ candidate.name }}</bdi>
                    <span
                      v-if="candidate.kind === 'account'"
                      class="block truncate font-mono text-xs text-muted"
                      translate="no"
                    >{{ candidate.username }}</span>
                  </span>
                </button>
              </li>
            </ul>
          </fieldset>
        </template>
      </template>
    </div>
  </div>
</template>
