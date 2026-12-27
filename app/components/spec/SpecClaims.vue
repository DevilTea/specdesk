<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { SemanticNodeSourceView } from '../../../src/server/projects/semantic-views'

/**
 * Rule 的主張（17 §2、§9.4〔共識：D563〕）：每一條用句子寫出說的是什麼，條件是由結構產生的文字（和公式、性質相同）。還沒有檢查的寫「還沒檢查」；結論和反例的時間線還沒有。
 */
const props = defineProps<{
	claims: NonNullable<SemanticNodeSourceView['claims']>
	linkTo: (id: string) => RouteLocationRaw
}>()
const { t, te } = useI18n()
const kindText = (kind: string): string => te(`spec.claims.kind.${kind}`) ? t(`spec.claims.kind.${kind}`) : kind
/** 「成立的是」這一段的寫法照種類：一直成立、有機會走到、一定還走得到。 */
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
      v-for="claim in props.claims"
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
        <span
          v-if="!claim.checked"
          class="ms-2 text-xs text-muted"
          data-spec-claim-unchecked
        >{{ t('spec.claims.unchecked') }}</span>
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
    </li>
  </ul>
</template>
