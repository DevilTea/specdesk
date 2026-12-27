import { diagnostics as defaultDiagnostics } from '../../logging/diagnostics'
import { ChangeSetError, type ChangeSetStore } from '../../platform/change-sets/store'
import type { WorkspaceIndexConfig } from '../../platform/derived-index/index'
import { releaseClaims } from '../../platform/semantic/claim-runner'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import { branchMergeOwnersOf } from './branch-merges'
import type { ChangeSetService } from './change-sets'
import { projectOwnersOf, changeSetOwner, mergeOwner, previewOwnersOf } from './claim-owners'
import { requestChangeSetClaims } from './workspace-validation'

/**
 * 開啟中的變更集的主張在背景算（D499，phase-1 的 0a-2）：不用等有人來驗證，算完的結果 validate、merge 都用得到。
 *
 * - **寫入、同步、改目標之後**（{@link ClaimTracker.changed}）：照現在的內容重新要一次，改到的先排隊；舊內容才有的、沒有人在等的停掉。同一個變更集一次只處理一個，處理時又寫入的合成下一次。
 * - **merge、放棄（{@link ClaimTracker.closed}）和刪除專案（{@link ClaimTracker.forgetProject}）之後**：不再要。
 * - **伺服器啟動時**（{@link ClaimTracker.recoverOnStartup}）：結果只在記憶體，開啟中的變更集一個一個重新要。
 *
 * 失敗只記 log：主張沒有在背景算時，validate 和 merge 會自己要，不會當成通過。
 */
export type ClaimTracker = Readonly<{
	changed(projectId: string, changeSetId: string): void
	closed(changeSetId: string): void
	/** 專案刪除：它的變更集和分支合併都不再要。 */
	forgetProject(projectId: string): void
	recoverOnStartup(): Promise<void>
	/** 目前正在處理的都處理完（不等主張算完）。 */
	settled(): Promise<void>
	/** 伺服器關閉：不再接受新的。 */
	close(): void
}>

export type ClaimTrackerOptions = Readonly<{
	changeSets: () => Promise<ChangeSetStore>
	changeSetService: () => ChangeSetService
	config?: WorkspaceIndexConfig
	diagnostics?: Pick<typeof defaultDiagnostics, 'warn'>
}>

export function createClaimTracker(options: ClaimTrackerOptions): ClaimTracker {
	const log = options.diagnostics ?? defaultDiagnostics
	const running = new Map<string, { again: boolean; closed: boolean; done: Promise<void> }>()
	/** 要過主張的變更集各屬於哪個專案。 */
	const projectOf = new Map<string, string>()
	let stopped = false

	async function request(projectId: string, id: string): Promise<void> {
		try {
			const { head, base } = await options.changeSetService().compareIndexesHeld(projectId, id, options.config ?? PRODUCT_WORKSPACE_INDEX)
			await requestChangeSetClaims(id, head.index, base.index)
		}
		catch (error) {
			// 關閉了，或 Git 資料暫時讀不到：之後的同步、validate 或 merge 會再要。
			releaseClaims(changeSetOwner(id))
			if (!stopped && !(error instanceof ChangeSetError)) log.warn(`specdesk: could not queue the checks of change set ${id}: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	function changed(projectId: string, id: string): void {
		if (stopped) return
		projectOf.set(id, projectId)
		// 上一次按 merge、上一次讀取和交接要的是舊的內容。
		releaseClaims(mergeOwner(id))
		releaseClaims(previewOwnersOf(id))
		const current = running.get(id)
		if (current) {
			current.again = true
			return
		}
		const entry = { again: true, closed: false, done: Promise.resolve() }
		running.set(id, entry)
		entry.done = (async () => {
			while (entry.again && !entry.closed && !stopped) {
				entry.again = false
				await request(projectId, id)
			}
			// 處理的途中關閉了：剛才要的收回來。
			if (entry.closed) releaseClaims(changeSetOwner(id))
			running.delete(id)
		})()
	}

	function closed(id: string): void {
		const current = running.get(id)
		if (current) current.closed = true
		projectOf.delete(id)
		releaseClaims(changeSetOwner(id))
		releaseClaims(mergeOwner(id))
		releaseClaims(previewOwnersOf(id))
	}

	return Object.freeze({
		changed,
		closed,
		forgetProject(projectId: string) {
			for (const [id, project] of [...projectOf]) if (project === projectId) closed(id)
			releaseClaims(branchMergeOwnersOf(projectId))
			releaseClaims(projectOwnersOf(projectId))
		},
		async recoverOnStartup() {
			const store = await options.changeSets()
			for (const projectId of await store.projectsWithOpenChangeSets()) {
				for (const record of await store.list(projectId, ['open'])) {
					changed(projectId, record.id)
					await running.get(record.id)?.done
				}
			}
		},
		async settled() {
			while (running.size > 0) await Promise.all([...running.values()].map(entry => entry.done))
		},
		close() { stopped = true },
	})
}
