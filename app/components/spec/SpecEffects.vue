<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { SemanticNodeSourceView } from '../../../src/server/projects/semantic-views'

/**
 * `effect` 把每個名詞改成什麼（D463；設計 research/logic-extension.md §4.2）：由結構產生的文字。清單分成移除、改、新增三段，照求值的順序；整份換掉時寫新的內容。
 * Rule 頁和操作頁共用；操作頁另外連到寫這個 `effect` 的 Rule。
 */
type Effect = NonNullable<SemanticNodeSourceView['effects']>[number]
const props = defineProps<{
	effects: readonly Effect[]
	linkTo: (id: string) => RouteLocationRaw
	/** 顯示結果的名稱（Rule 頁：一條 Rule 可以有好幾個結果的 `effect`）。 */
	outcomes?: SemanticNodeSourceView['outcomes']
	/** 連到寫這個 `effect` 的 Rule（操作頁）。 */
	showRule?: boolean
}>()
const { t } = useI18n()
</script>

<template>
  <ul class="space-y-3">
    <li
      v-for="(effect, index) in props.effects"
      :key="index"
      class="space-y-1"
      data-spec-effect
    >
      <p
        v-if="props.outcomes?.[effect.outcome]"
        class="text-xs text-muted"
      >
        {{ t('spec.effects.after', { outcome: props.outcomes[effect.outcome]!.title || props.outcomes[effect.outcome]!.key }) }}
      </p>
      <dl class="space-y-2">
        <div
          v-for="set in effect.sets"
          :key="set.noun.id"
          :data-spec-effect-kind="set.kind"
        >
          <dt>
            <ULink
              :to="props.linkTo(set.noun.id)"
              class="text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              :data-spec-node-link="set.noun.id"
            >
              <bdi>{{ set.noun.title ?? set.noun.key }}</bdi>
            </ULink>
          </dt>
          <dd
            v-if="set.kind !== 'items'"
            class="ms-4"
          >
            <span class="text-muted">{{ t(set.kind === 'whole' ? 'spec.effects.whole' : 'spec.effects.value') }}</span>
            <bdi class="ms-2">{{ set.text }}</bdi>
          </dd>
          <template v-else>
            <dd
              v-if="set.remove !== undefined"
              class="ms-4"
              data-spec-effect-remove
            >
              <span class="text-muted">{{ t('spec.effects.remove') }}</span>
              <bdi class="ms-2">{{ set.remove }}</bdi>
            </dd>
            <dd
              v-if="set.change"
              class="ms-4"
              data-spec-effect-change
            >
              <span class="text-muted">{{ t(set.change.where === undefined ? 'spec.effects.changeAll' : 'spec.effects.change') }}</span>
              <bdi
                v-if="set.change.where !== undefined"
                class="ms-2"
              >{{ set.change.where }}</bdi>
              <ul class="ms-4">
                <li
                  v-for="(field, at) in set.change.set"
                  :key="at"
                >
                  <bdi class="text-muted">{{ t('spec.effects.field', { field: field.field }) }}</bdi>
                  <bdi class="ms-2">{{ field.text }}</bdi>
                </li>
              </ul>
            </dd>
            <dd
              v-for="(item, position) in set.add ?? []"
              :key="position"
              class="ms-4"
              data-spec-effect-add
            >
              <span class="text-muted">{{ t('spec.effects.add') }}</span>
              <ul class="ms-4">
                <li
                  v-for="(field, at) in item"
                  :key="at"
                >
                  <bdi class="text-muted">{{ t('spec.effects.newField', { field: field.field }) }}</bdi>
                  <bdi class="ms-2">{{ field.text }}</bdi>
                </li>
              </ul>
            </dd>
          </template>
        </div>
      </dl>
      <ULink
        v-if="props.showRule"
        :to="props.linkTo(effect.rule)"
        class="text-xs text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
        :data-spec-node-link="effect.rule"
      >
        {{ t('spec.effects.rule') }}
      </ULink>
    </li>
  </ul>
</template>
