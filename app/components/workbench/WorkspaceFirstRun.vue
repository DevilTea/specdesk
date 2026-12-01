<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '#imports'
import KitButton from '~/components/kit/ui/Button.vue'
import { useAccess } from '../../composables/useAccess'
import { useWorkbenchFeedback } from '../../composables/useWorkbenchFeedback'
import { copyText } from '../../utils/copy-text'

/**
 * First run (brief h; onboard): connect the agent through MCP. One action (copy the endpoint the
 * agent needs). 請 Agent 建立 View 和留言審查的步驟隨後續階段的程式碼移出版控（D188）。
 */
const { t } = useI18n()
const access = useAccess()
const feedback = useWorkbenchFeedback()

// 每個專案有自己的 MCP 端點（P0-17，29 §1）。
const endpointPath = computed(() => `/projects/${access.session.value?.project?.slug ?? '<slug>'}/mcp`)
const endpoint = computed(() => typeof window === 'undefined' ? endpointPath.value : `${window.location.origin}${endpointPath.value}`)
const workspaceDir = computed(() => access.session.value?.workspaceRoot ?? '<dir>')
const memberCommand = computed(() => `specdesk member add <agent> --workspace ${workspaceDir.value} --kind agent --preset Editor`)
const tokenCommand = computed(() => `specdesk token create --workspace ${workspaceDir.value} --member <agent>`)

async function copy(text: string): Promise<void> {
	if (await copyText(text)) feedback.success(t('firstRun.copied'))
	else feedback.error(undefined, t('firstRun.copyFailed'))
}
</script>

<template>
  <section
    class="mx-auto w-full max-w-6xl px-4 pt-4 pb-16 sm:px-6"
    :aria-label="t('firstRun.connect.title')"
    data-first-run
  >
    <ol class="mt-5 max-w-3xl divide-y divide-default border-y border-default">
      <li class="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 py-4">
        <span
          class="grid size-6 place-items-center rounded-full bg-elevated font-mono text-xs text-highlighted"
          aria-hidden="true"
        >1</span>
        <div class="min-w-0 space-y-2">
          <h3 class="text-sm font-semibold text-highlighted">
            {{ t('firstRun.connect.title') }}
          </h3>
          <p class="text-sm text-muted">
            {{ t('firstRun.connect.body') }}
          </p>
          <div class="flex min-w-0 flex-wrap items-center gap-2">
            <code
              class="min-w-0 truncate rounded-md border border-default bg-muted px-2 py-1 font-mono text-xs text-highlighted"
              data-first-run-endpoint
            >{{ endpoint }}</code>
            <KitButton
              variant="primary"
              size="sm"
              icon="copy"
              :label="t('firstRun.copyEndpoint')"
              data-first-run-copy
              @click="copy(endpoint)"
            />
          </div>
          <p class="text-xs text-muted">
            {{ t('firstRun.connect.token') }}
          </p>
          <div
            v-for="command in [memberCommand, tokenCommand]"
            :key="command"
            class="flex min-w-0 items-start gap-1"
          >
            <code class="min-w-0 flex-1 rounded-md bg-muted px-2 py-1 font-mono text-xs break-all text-toned">{{ command }}</code>
            <UTooltip :text="t('firstRun.copyCommand')">
              <KitButton
                variant="ghost"
                size="xs"
                icon="copy"
                icon-only
                :label="t('firstRun.copyCommand')"
                @click="copy(command)"
              />
            </UTooltip>
          </div>
        </div>
      </li>
    </ol>
  </section>
</template>
