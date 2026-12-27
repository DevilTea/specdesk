<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { SpecStateLayout } from '../../utils/spec-state'

/** 名詞頁和 Lifecycle 頁的「屬於誰」「一開始」「自己怎麼變」（17 §9.4〔共識：D563〕；內容見 `spec-state.ts`）。編輯照舊用 MCP。 */
const props = defineProps<{
	state: SpecStateLayout
	linkTo: (id: string) => RouteLocationRaw
	/** 節點的標題（大綱的），沒有時寫 `key` 或 ID。 */
	titleOf: (id: string) => string | undefined
}>()
const { t } = useI18n()
</script>

<template>
  <dl
    class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm"
    data-spec-state
  >
    <template v-if="props.state.per">
      <dt class="text-muted">
        {{ t('spec.node.state.per') }}
      </dt>
      <dd data-spec-state-per>
        <span v-if="props.state.per.kind === 'system'">{{ t('spec.node.state.perSystem') }}</span>
        <i18n-t
          v-else
          keypath="spec.node.state.perEach"
          tag="span"
          scope="global"
        >
          <template #subject>
            <ULink
              :to="props.linkTo(props.state.per.id)"
              class="text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              :data-spec-node-link="props.state.per.id"
            >
              <bdi>{{ props.titleOf(props.state.per.id) || props.state.per.key || props.state.per.id }}</bdi>
            </ULink>
          </template>
        </i18n-t>
      </dd>
    </template>
    <template v-if="props.state.initial">
      <dt class="text-muted">
        {{ t('spec.node.state.initial') }}
      </dt>
      <dd :data-spec-state-initial="props.state.initial.kind">
        <bdi v-if="props.state.initial.kind === 'value'">{{ props.state.initial.text }}</bdi>
        <span v-else>{{ t(props.state.initial.kind === 'none' ? 'spec.node.state.initialNone' : 'spec.node.state.initialUnknown') }}</span>
      </dd>
    </template>
    <template v-if="props.state.outside">
      <dt class="text-muted">
        {{ t('spec.node.state.outside') }}
      </dt>
      <dd :data-spec-state-outside="props.state.outside">
        {{ t(props.state.outside === 'fixed' ? 'spec.node.state.outsideFixed' : 'spec.node.state.outsideFree') }}
      </dd>
    </template>
  </dl>
</template>
