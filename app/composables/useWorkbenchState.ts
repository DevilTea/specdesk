import { computed, ref } from 'vue'
import { useI18n } from '#imports'
import { describeFetchError } from '../utils/fetch-error'
import { useSpecdeskClient } from './useSpecdeskClient'
import type { PermissionKey } from '../../src/application/access/keys'
import { useAccess } from './useAccess'
import type { LiveBatch } from './useLiveEvents'
import type { WorkspaceRead } from './workbench-types'

/**
 * Workbench data state: the selected Workspace's manifest. Created once by the Workbench shell and
 * shared through `useWorkbench()`.
 *
 * View、Flow、Review、Locale、Asset 的清單、選取狀態和渲染情境隨後續階段的程式碼移出版控（D188）。
 */
export function createWorkbenchState() {
	const specdesk = useSpecdeskClient()
	const { t } = useI18n()
	// Per-key controls (Rule 01a11485-eba3-7c07-a94f-0d69e610a0b6). The server remains the authority.
	const access = useAccess()
	const workspace = ref<WorkspaceRead>()
	/**
	 * The server refuses every canonical write while the Workspace's `schemaVersion` is not the one
	 * this specdesk reads (`unsupported`), so authoring controls step back too.
	 */
	const writeBlocked = computed(() => workspace.value?.inspection?.state === 'unsupported')
	/**
	 * Whether the Workbench offers a write that needs `key`: the Workspace is live and supported, and
	 * the signed-in member holds the key (Discussion #140, decision 12: each page and action checks
	 * its own key). Device tiers narrow this further where each surface decides.
	 */
	function canWrite(key: PermissionKey): boolean {
		return !writeBlocked.value && access.can(key)
	}
	const loading = ref(true)
	const error = ref<string>()
	let liveReadSequence = 0

	/**
	 * Applies one batch of change events (Feature "Live refresh"): re-reads the Workspace manifest
	 * when it changed. Nothing shown is cleared while it is re-read (Rule 01a11485-f414-7882-b94f-cd4236c26d89).
	 */
	async function applyLiveChanges(batch: LiveBatch): Promise<void> {
		if (!batch.resync && !batch.changes.some(change => change.kind === 'workspace')) return
		// Batches can overlap: only the newest read is applied.
		const sequence = ++liveReadSequence
		const value = await specdesk.readResource<WorkspaceRead>('workspace', 'workspace').catch(() => undefined)
		if (value !== undefined && sequence === liveReadSequence) workspace.value = value
	}

	async function refresh(): Promise<void> {
		loading.value = true
		error.value = undefined
		try {
			const workspaceRead = await specdesk.readResource<WorkspaceRead>('workspace', 'workspace')
			if (!workspaceRead) throw new Error(t('workbench.errors.workspaceUnavailable'))
			workspace.value = workspaceRead
		}
		catch (cause) {
			error.value = describeFetchError(cause, t('workbench.errors.workspaceReadFailed')).message
		}
		finally {
			loading.value = false
		}
	}

	return {
		canWrite,
		writeBlocked,
		workspace,
		loading,
		error,
		applyLiveChanges,
		refresh,
	}
}

export type WorkbenchState = ReturnType<typeof createWorkbenchState>
