<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import SpecClaimPath from './SpecClaimPath.vue'
import SpecReached from './SpecReached.vue'
import { computed, useI18n } from '#imports'
import type { SemanticNodeSourceView } from '../../../src/server/projects/semantic-views'
import { claimText } from '../../utils/spec-claims'

/**
 * Rule 的主張（17 §2、§9.4〔共識：D563〕）：每一條用句子寫出說的是什麼，條件是由結構產生的文字（和公式、性質相同）。每一條接著寫檢查的結論、說的是誰和每一份資料屬於誰、每一項限定、沒有查完的原因，一步一步的走法，和檢查時走到的不合規定的值
 * （`utils/spec-claims.ts`）。閱讀模式不顯示檢查結果（D435 (4)）。
 */
const props = defineProps<{
	claims: NonNullable<SemanticNodeSourceView['claims']>
	linkTo: (id: string) => RouteLocationRaw
	/** 閱讀模式：檢查結果是作者用的資訊，不顯示。 */
	reading?: boolean
}>()
const { t, te } = useI18n()
const shown = computed(() => props.claims.map(claim => ({ claim, text: claimText(claim, { t: (key, named) => t(key, named ?? {}), has: te }) })))
const kindText = (kind: string): string => te(`spec.claims.kind.${kind}`) ? t(`spec.claims.kind.${kind}`) : kind
/** 「要成立的是」這一段的寫法照種類：一直成立、有機會走到、一定還走得到。 */
const conditionText = (kind: string, field: string): string => {
	const own = `spec.claims.condition.${field}__${kind}`
	return te(own) ? t(own) : t(`spec.claims.condition.${field}`)
}
</script>

<template>
  <ul
    class="divide-y divide-default rounded-lg border border-default"
    data-spec-claims
  >
    <li
      v-for="{ claim, text } in shown"
      :key="claim.id"
      class="space-y-1 px-3 py-2 text-sm"
      data-spec-claim
      :data-spec-claim-kind="claim.kind"
    >
      <p>
        <bdi>{{ t('spec.claims.sentence', { title: claim.title || claim.key, kind: kindText(claim.kind) }) }}</bdi>
        <code
          v-if="claim.title"
          class="ms-1 font-mono text-xs text-muted"
          translate="no"
        >{{ claim.key }}</code>
        <UBadge
          v-if="!props.reading"
          class="ms-2"
          variant="subtle"
          :color="text.tone"
          :label="text.conclusion"
          :data-spec-claim-unchecked="claim.checked ? undefined : ''"
          data-spec-claim-conclusion
        />
      </p>
      <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <template v-if="claim.for?.length">
          <dt class="text-muted">
            {{ t('spec.claims.for') }}
          </dt>
          <dd data-spec-claim-for>
            <template
              v-for="(noun, index) in claim.for"
              :key="noun.id"
            >
              <span v-if="index > 0">{{ t('spec.reading.example.listSeparator') }}</span>
              <ULink
                :to="props.linkTo(noun.id)"
                class="text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                :data-spec-node-link="noun.id"
              >
                <bdi>{{ noun.title || noun.key || noun.id }}</bdi>
              </ULink>
            </template>
          </dd>
        </template>
        <template
          v-for="condition in claim.conditions"
          :key="condition.field"
        >
          <dt class="text-muted">
            {{ conditionText(claim.kind, condition.field) }}
          </dt>
          <dd :data-spec-claim-condition="condition.field">
            <bdi>{{ condition.text }}</bdi>
          </dd>
        </template>
      </dl>
      <div
        v-if="!props.reading && claim.result"
        class="space-y-2 pt-1"
        data-spec-claim-result
      >
        <p
          v-for="note in text.notes"
          :key="note"
          data-spec-claim-note
        >
          <bdi>{{ note }}</bdi>
        </p>
        <p
          v-if="text.scope.length"
          class="text-muted"
          data-spec-claim-scope
        >
          <bdi
            v-for="line in text.scope"
            :key="line"
            class="block"
          >{{ line }}</bdi>
        </p>
        <div
          v-for="group in [{ name: 'limits', title: t('spec.claims.limitsTitle'), items: text.limits }, { name: 'reasons', title: t('spec.claims.reasonsTitle'), items: text.reasons }].filter(item => item.items.length)"
          :key="group.name"
          :data-spec-claim-list="group.name"
        >
          <p class="text-muted">
            {{ group.title }}
          </p>
          <ul class="list-disc ps-5">
            <li
              v-for="(item, index) in group.items"
              :key="index"
            >
              <bdi>{{ item }}</bdi>
            </li>
          </ul>
        </div>
        <SpecClaimPath
          v-if="text.path"
          :title="text.pathTitle ?? ''"
          :path="text.path"
          :open="text.tone === 'error'"
        />
        <SpecReached :items="claim.result.outOfRange" />
      </div>
    </li>
  </ul>
</template>
