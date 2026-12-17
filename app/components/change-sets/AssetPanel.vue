<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import { useI18n } from '#imports'
import type { AssetView } from '../../../src/server/projects/assets'
import { INLINE_ASSET_MEDIA_TYPES } from '../../../src/domain/asset-inline'
import WbChoiceGroup from '../workbench/WbChoiceGroup.vue'
import WbConfirmDialog from '../workbench/WbConfirmDialog.vue'
import WbLoadError from '../workbench/WbLoadError.vue'
import AssetFileDialog from './AssetFileDialog.vue'
import ReadingMore from './ReadingMore.vue'
import SectionHelp from './SectionHelp.vue'
import { useReadingLayer } from '../../composables/useReadingLayer'
import { useAction } from '../../composables/useAction'
import { useResource } from '../../composables/useResource'
import { useWorkbenchFeedback } from '../../composables/useWorkbenchFeedback'
import { useWorkbenchFormat } from '../../composables/useWorkbenchFormat'

/**
 * 變更集裡的 Asset（D251、P1-27 的 Asset 部分；20 §8）：列出 Asset（可以只看沒有引用的，D115；或包括已刪除的，D58），開啟或下載
 * 內容；有任何一個內容分類撰寫權限的人（D154）可以上傳、替換、改名、軟刪除和復原。沒有撰寫權限的人看不到寫入的按鈕；伺服器每個
 * 請求照樣重新檢查權限、大小上限和類型（D249）。
 *
 * - 寫入帶列表讀到的 `revision`；有人先改過時伺服器回 409，toast 說明，列表重新讀（D230 的衝突也一樣說明要帶哪個版本）。
 * - 每次寫入都會改變變更集的寫入序號：成功或失敗都通知父元件重新讀變更集（`changed`），`version` 一變列表也重新讀。
 * - 上傳的內容不可信：只有點陣圖在這裡顯示縮圖、在新分頁開啟（伺服器照宣告的類型 `inline` 回應）；其他類型一律下載
 *   （伺服器回 `attachment`），名稱只用插值顯示。
 */
const props = defineProps<{
	/** `…/change-sets/:changeSetId/assets`。 */
	api: string
	/** 變更集的版本（寫入序號等）；變了就重新讀。 */
	version: string
	canWrite: boolean
}>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const feedback = useWorkbenchFeedback()
const format = useWorkbenchFormat()
/** 分層（D449 (2)）：閱讀模式只在有 Asset 時留一行數量，展開才是完整的列表和動作。 */
const layer = useReadingLayer()

type Filter = 'current' | 'unreferenced' | 'all'
const filter = shallowRef<Filter>('current')
const filterItems = computed(() => (['current', 'unreferenced', 'all'] as const).map(value => ({ value, label: t(`changeSet.assets.filter.${value}`) })))
const query = computed(() => filter.value === 'unreferenced' ? { unreferenced: 'true' } : filter.value === 'all' ? { includeDeleted: 'true' } : {})

const listing = useResource(async () => $fetch<{ assets: AssetView[]; maxBytes: number }>(props.api, { query: query.value, cache: 'no-store' }), t('changeSet.assets.loadError'))
onMounted(() => { void listing.refresh() })
watch(() => [props.api, props.version, filter.value], () => { void listing.refresh() })
const assets = computed(() => listing.data.value?.assets)
const maxBytes = computed(() => listing.data.value?.maxBytes)

const itemUrl = (asset: AssetView, rest = '') => `${props.api}/${encodeURIComponent(asset.id)}${rest}`
/** 內容的網址；帶 digest，替換之後瀏覽器不會拿快取裡的舊圖（伺服器不看這個參數）。 */
const contentUrl = (asset: AssetView) => `${itemUrl(asset, '/content')}?v=${encodeURIComponent(asset.digest)}`
const inline = (asset: AssetView) => INLINE_ASSET_MEDIA_TYPES.includes(asset.mediaType)
/** 放進字串（對話框標題）的名稱用 FSI…PDI 隔離，不讓 bidi 字元影響周圍的文字。 */
const isolate = (text: string) => `⁨${text}⁩`

// ---- 寫入 ----
const acting = useAction()
async function act<T>(work: () => Promise<T>, fallback: string, success: string): Promise<T | undefined> {
	const done = await acting.run(work, fallback)
	if (done !== undefined) feedback.success(success)
	emit('changed')
	await listing.refresh()
	return done
}

/** 檔案的原始位元組；宣告的類型由對話框決定（瀏覽器給的、照副檔名推斷的或使用者選的），伺服器認得出簽章時會檢查兩者一致。 */
const binary = (file: File) => ({ body: file, headers: { 'content-type': 'application/octet-stream' } })
type Picked = Readonly<{ file: File; name: string; mediaType: string }>

const uploading = shallowRef(false)
async function upload(picked: Picked): Promise<void> {
	const done = await act(() => $fetch(props.api, { method: 'POST', query: { name: picked.name, mediaType: picked.mediaType }, ...binary(picked.file) }), t('changeSet.assets.upload.failed'), t('changeSet.assets.upload.done'))
	if (done) uploading.value = false
}

/**
 * 替換和改名的對話框只記 Asset 的 ID，送出時用重新讀到的列表裡最新的那一筆（revision、名稱）：被拒絕（例如 409，有人先改過）時
 * 對話框不關、使用者輸入的保留，列表重新讀之後再按一次就帶新的 revision。那筆不在列表裡了（被刪除、換了篩選）時關掉對話框。
 */
const latest = (id: string | undefined) => id === undefined ? undefined : assets.value?.find(asset => asset.id === id)

const replacingId = shallowRef<string>()
const replacing = computed(() => latest(replacingId.value))
const replaceOpen = computed({ get: () => replacingId.value !== undefined, set: (value) => { if (!value) replacingId.value = undefined } })
async function replace(picked: Picked): Promise<void> {
	const target = replacing.value
	if (!target) {
		replacingId.value = undefined
		return
	}
	const done = await act(() => $fetch(itemUrl(target, '/content'), { method: 'PUT', query: { expectedRevision: target.revision, mediaType: picked.mediaType }, ...binary(picked.file) }), t('changeSet.assets.replace.failed'), t('changeSet.assets.replace.done'))
	if (done) replacingId.value = undefined
}

const renamingId = shallowRef<string>()
const renaming = computed(() => latest(renamingId.value))
const renameOpen = computed({ get: () => renamingId.value !== undefined, set: (value) => { if (!value) renamingId.value = undefined } })
const newName = shallowRef('')
function startRename(asset: AssetView): void {
	newName.value = asset.name
	renamingId.value = asset.id
}
async function rename(): Promise<void> {
	const target = renaming.value
	if (!target) {
		renamingId.value = undefined
		return
	}
	const name = newName.value.trim()
	if (!name || name === target.name) return
	const done = await act(() => $fetch(itemUrl(target), { method: 'PATCH', body: { expectedRevision: target.revision, name } }), t('changeSet.assets.rename.failed'), t('changeSet.assets.rename.done'))
	if (done) renamingId.value = undefined
}

const deleting = shallowRef<AssetView>()
const deleteOpen = computed({ get: () => deleting.value !== undefined, set: (value) => { if (!value) deleting.value = undefined } })
async function remove(): Promise<void> {
	const target = deleting.value
	if (!target) return
	await act(() => $fetch(itemUrl(target), { method: 'DELETE', body: { expectedRevision: target.revision } }), t('changeSet.assets.delete.failed'), t('changeSet.assets.delete.done'))
	// 成功或失敗都關掉：列表已經重新讀，框裡的 revision 可能已經不對。
	deleting.value = undefined
}

const restore = (asset: AssetView) => act(() => $fetch(itemUrl(asset, '/restore'), { method: 'POST', body: { expectedRevision: asset.revision } }), t('changeSet.assets.restore.failed'), t('changeSet.assets.restore.done'))
</script>

<template>
  <section
    v-if="layer.full.value || (assets?.length ?? 0) > 0"
    class="space-y-3 rounded-lg border border-default p-4"
    aria-labelledby="assets-heading"
    data-asset-panel
  >
    <div class="flex flex-wrap items-start gap-2">
      <div class="min-w-0 flex-1 space-y-1">
        <h3
          id="assets-heading"
          class="text-sm font-semibold text-highlighted"
        >
          {{ t('changeSet.assets.title') }}
        </h3>
        <p class="text-xs text-muted">
          {{ t('changeSet.assets.subtitle') }}
        </p>
        <SectionHelp
          v-if="maxBytes !== undefined && layer.full.value"
          :text="t('changeSet.assets.description', { size: format.bytes(maxBytes) })"
        />
      </div>
      <UButton
        v-if="canWrite && layer.full.value"
        size="sm"
        icon="i-lucide-upload"
        :label="t('changeSet.assets.upload.button')"
        :disabled="acting.pending.value || maxBytes === undefined"
        data-asset-upload
        @click="uploading = true"
      />
    </div>

    <p
      v-if="!layer.full.value"
      class="text-sm text-default"
      data-assets-count
    >
      {{ t('changeSet.assets.count', { n: assets?.length ?? 0 }, assets?.length ?? 0) }}
    </p>
    <ReadingMore v-model="layer.expanded.value" />
    <template v-if="layer.full.value">
      <WbChoiceGroup
        v-model="filter"
        :legend="t('changeSet.assets.filter.legend')"
        :items="filterItems"
        data-asset-filter
      />

      <WbLoadError
        v-if="listing.error.value"
        :title="t('changeSet.assets.loadError')"
        :error="listing.error.value"
        @retry="listing.refresh()"
      />
      <p
        v-else-if="assets && assets.length === 0"
        class="text-xs text-muted"
        data-assets-empty
      >
        {{ filter === 'unreferenced' ? t('changeSet.assets.emptyUnreferenced') : t('changeSet.assets.empty') }}
      </p>
      <ul
        v-else-if="assets"
        class="divide-y divide-default text-sm"
        :aria-label="t('changeSet.assets.title')"
        data-asset-list
      >
        <li
          v-for="asset in assets"
          :key="asset.id"
          class="flex flex-wrap items-center gap-3 py-2"
          :data-asset="asset.id"
          :data-asset-deleted="asset.deleted ? '' : undefined"
        >
          <img
            v-if="inline(asset) && !asset.deleted"
            :src="contentUrl(asset)"
            alt=""
            class="size-10 shrink-0 rounded-md border border-default object-cover"
            loading="lazy"
            data-asset-thumbnail
          >
          <UIcon
            v-else
            name="i-lucide-file"
            class="size-10 shrink-0 p-2 text-muted"
          />
          <div class="min-w-0 flex-1">
            <p class="truncate font-medium text-highlighted">
              <bdi data-asset-name>{{ asset.name }}</bdi>
            </p>
            <p class="text-xs text-muted">
              <span
                class="font-mono"
                translate="no"
              >{{ asset.mediaType }}</span>
              · {{ format.bytes(asset.size) }}
              <UBadge
                v-if="asset.deleted"
                color="neutral"
                variant="subtle"
                size="sm"
                class="ms-1"
                :label="t('changeSet.assets.deleted')"
              />
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <a
              v-if="!asset.deleted"
              :href="contentUrl(asset)"
              :target="inline(asset) ? '_blank' : undefined"
              :rel="inline(asset) ? 'noopener' : undefined"
              :download="inline(asset) ? undefined : asset.name"
              class="inline-flex min-h-(--wb-target) min-w-(--wb-target) items-center justify-center px-1 text-sm underline"
              data-asset-open
            >{{ inline(asset) ? t('changeSet.assets.open') : t('changeSet.assets.download') }}</a>
            <template v-if="canWrite && !asset.deleted">
              <UButton
                size="sm"
                color="neutral"
                variant="outline"
                :label="t('changeSet.assets.rename.button')"
                :disabled="acting.pending.value"
                data-asset-rename
                @click="startRename(asset)"
              />
              <UButton
                size="sm"
                color="neutral"
                variant="outline"
                :label="t('changeSet.assets.replace.button')"
                :disabled="acting.pending.value"
                data-asset-replace
                @click="replacingId = asset.id"
              />
              <UButton
                size="sm"
                color="error"
                variant="outline"
                :label="t('changeSet.assets.delete.button')"
                :disabled="acting.pending.value"
                data-asset-delete
                @click="deleting = asset"
              />
            </template>
            <UButton
              v-if="canWrite && asset.deleted"
              size="sm"
              color="neutral"
              variant="outline"
              :label="t('changeSet.assets.restore.button')"
              :disabled="acting.pending.value"
              data-asset-restore
              @click="restore(asset)"
            />
          </div>
        </li>
      </ul>
      <p
        v-else-if="listing.loading.value"
        class="text-xs text-muted"
        role="status"
      >
        {{ t('common.loading') }}
      </p>

      <template v-if="canWrite">
        <AssetFileDialog
          v-model:open="uploading"
          :title="t('changeSet.assets.upload.title')"
          :description="t('changeSet.assets.upload.description', { size: format.bytes(maxBytes ?? 0) })"
          :submit-label="t('changeSet.assets.upload.submit')"
          with-name
          :max-bytes="maxBytes"
          :pending="acting.pending.value"
          @submit="upload"
        />
        <AssetFileDialog
          v-model:open="replaceOpen"
          :title="t('changeSet.assets.replace.title', { name: isolate(replacing?.name ?? '') })"
          :description="t('changeSet.assets.replace.description', { size: format.bytes(maxBytes ?? 0) })"
          :submit-label="t('changeSet.assets.replace.submit')"
          :with-name="false"
          :max-bytes="maxBytes"
          :pending="acting.pending.value"
          @submit="replace"
        />
        <UModal
          v-model:open="renameOpen"
          :title="t('changeSet.assets.rename.title')"
        >
          <template #body>
            <form
              id="asset-rename-form"
              @submit.prevent="rename"
            >
              <UFormField
                :label="t('changeSet.assets.name')"
                name="name"
                required
              >
                <UInput
                  v-model="newName"
                  class="w-full"
                  autocomplete="off"
                  spellcheck="false"
                  data-asset-rename-input
                />
              </UFormField>
            </form>
          </template>
          <template #footer>
            <div class="flex w-full justify-end gap-2">
              <UButton
                color="neutral"
                variant="outline"
                :label="t('common.cancel')"
                @click="renamingId = undefined"
              />
              <UButton
                type="submit"
                form="asset-rename-form"
                :label="t('common.save')"
                :loading="acting.pending.value"
                :disabled="!newName.trim() || newName.trim() === renaming?.name"
                data-asset-rename-submit
              />
            </div>
          </template>
        </UModal>
        <WbConfirmDialog
          v-model:open="deleteOpen"
          :title="t('changeSet.assets.delete.confirmTitle', { name: isolate(deleting?.name ?? '') })"
          :description="t('changeSet.assets.delete.confirmDescription')"
          :confirm-label="t('changeSet.assets.delete.submit')"
          danger
          :pending="acting.pending.value"
          @confirm="remove"
        />
      </template>
    </template>
  </section>
</template>
