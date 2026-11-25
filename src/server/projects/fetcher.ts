import { existsSync } from 'node:fs'

import { diagnostics } from '../../logging/diagnostics'
import type { GitFailureClass, GitSessionOptions } from '../../platform/git/isolated-git'
import { withGitSession } from '../../platform/git/isolated-git'
import { fetchOrigin } from '../../platform/git/operations'
import type { ProjectService } from '../../platform/projects/service'
import { projectRefusal } from '../../platform/projects/state'
import { RepositoryError, type ProjectRepositoryStore } from '../../platform/repositories/store'
import { projectDataLayout } from './layout'

/**
 * 定期 fetch（23 §2 第 6 點：不用 webhook，服務定期 fetch 才知道目標分支有沒有前進；P0-09）。
 *
 * - 對象：已經 clone 的專案（不在設定中），狀態要開放 `project.fetch`：封存中（29 §7：停止定期 fetch）和認證失效時
 *   （29 §8〔推得：D119、D181〕：重試注定失敗）都不 fetch。每次 fetch 之前重新讀資料庫的狀態，資料庫是準則；
 *   `stopFetch`／`resumeFetch` 是 `lifecycle.ts` 的擴充點，另外讓封存等進行中的 fetch 結束。
 * - fetch 因為認證失敗（`auth`），或認證解不開（`SPECDESK_SECRET_KEY` 換掉、沒有舊金鑰）時，專案進入「認證失效」
 *   （`setCredentialsFailed`，記進專案的操作紀錄），之後不再 fetch，直到專案管理者更新認證、重新驗證
 *   （`setup.ts`，接著呼叫 `resumeFetch`）。「通知專案管理者」目前只有狀態本身（Workbench 和 API 看得到），
 *   第 0 階段沒有通知機制。
 * - 其他失敗（連線、主機金鑰、找不到 repo）只記在 {@link ProjectFetcher.status} 和 log（狀態改變時才印），下一輪
 *   照常重試。
 * - 同一個專案的 fetch 一次一個；P0-13 merge 前的 fetch 用 {@link ProjectFetcher.fetchNow}，和定期的那一次排隊。
 * - fetch 成功後呼叫 `onFetched`：P0-11 的同步、P0-13 以遠端為準的復原（23 §5.5「每次 fetch 後」）掛在這裡。
 *
 * 間隔：23 §2 第 4 點把「fetch 間隔」列為專案設定，但沒有給預設值，第 0 階段也沒有設定它的介面；先用固定的
 * {@link DEFAULT_FETCH_INTERVAL_MS}（見 PR 說明）。
 */

export const DEFAULT_FETCH_INTERVAL_MS = 60_000

export type FetchStatus = Readonly<{
	at: string
	ok: boolean
	/** 失敗的分類；`credential` 是認證解不開。 */
	failure?: GitFailureClass | 'credential'
	/** 已經遮掉機密的 git 輸出。 */
	detail?: string
}>

export type FetchOutcome =
	| Readonly<{ fetched: true }>
	| Readonly<{ fetched: false; reason: 'stopped' | 'not_fetchable' | 'not_configured' | 'failed' | 'credentials_failed' | 'closed' }>

export type ProjectFetcherOptions = Readonly<{
	projects: () => Promise<ProjectService>
	repositories: () => Promise<ProjectRepositoryStore>
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	intervalMs?: number
	git?: GitSessionOptions
	/** fetch 成功之後（P0-11、P0-13 的擴充點）。丟出錯誤只記 log。 */
	onFetched?: (projectId: string) => void | Promise<void>
}>

export interface ProjectFetcher {
	/** `ready` resolve 之後開始定期 fetch（伺服器給實例守衛的 `instanceGuardReady()`）。 */
	start(ready?: Promise<void>): void
	/** 停止定期 fetch，等進行中的 fetch 結束。 */
	close(): Promise<void>
	/** 這個專案停止 fetch，等它進行中的 fetch 結束（封存，`lifecycle.ts`）。 */
	stopFetch(projectId: string): Promise<void>
	/** 恢復這個專案的 fetch（解除封存、認證恢復）。 */
	resumeFetch(projectId: string): void
	/** 現在 fetch 一次（和定期的排隊）。 */
	fetchNow(projectId: string): Promise<FetchOutcome>
	/** 跑一輪（測試用；定期 fetch 也是呼叫它）。 */
	runOnce(): Promise<void>
	status(projectId: string): FetchStatus | undefined
}

export function createProjectFetcher(options: ProjectFetcherOptions): ProjectFetcher {
	const intervalMs = options.intervalMs ?? DEFAULT_FETCH_INTERVAL_MS
	const stopped = new Set<string>()
	const inflight = new Map<string, Promise<FetchOutcome>>()
	const statuses = new Map<string, FetchStatus>()
	let timer: NodeJS.Timeout | undefined
	let closed = false
	let started = false
	let pass: Promise<void> | undefined

	function record(projectId: string, status: FetchStatus): void {
		const previous = statuses.get(projectId)
		statuses.set(projectId, status)
		if (!status.ok && (previous?.ok !== false || previous.failure !== status.failure))
			diagnostics.warn(`specdesk: fetching project ${projectId} failed (${status.failure}): ${status.detail ?? ''}`.trim())
		else if (status.ok && previous && !previous.ok)
			diagnostics.info(`specdesk: fetching project ${projectId} works again.`)
	}

	async function markCredentialsFailed(projectId: string): Promise<void> {
		try {
			await (await options.projects()).setCredentialsFailed(projectId, true, { kind: 'system' })
		}
		catch (error) {
			// 已經是認證失效，或專案剛好被刪除：不必再標。
			diagnostics.warn(`specdesk: could not mark the credentials of project ${projectId} as failed: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	async function fetchProject(projectId: string): Promise<FetchOutcome> {
		if (closed) return { fetched: false, reason: 'closed' }
		if (stopped.has(projectId)) return { fetched: false, reason: 'stopped' }
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted || projectRefusal(state, 'project.fetch')) return { fetched: false, reason: 'not_fetchable' }
		const repositories = await options.repositories()
		const repository = await repositories.repository(projectId)
		const clone = projectDataLayout(options.dataDirectory, projectId).clone
		if (!repository || !existsSync(clone)) return { fetched: false, reason: 'not_configured' }
		let material
		try {
			material = await repositories.credentialMaterial(projectId, repository)
		}
		catch (error) {
			if (!(error instanceof RepositoryError)) throw error
			record(projectId, { at: new Date().toISOString(), ok: false, failure: 'credential', detail: error.message })
			await markCredentialsFailed(projectId)
			return { fetched: false, reason: 'credentials_failed' }
		}
		const result = await withGitSession(material, session => fetchOrigin(session, clone), options.git ?? {})
		if (!result.ok) {
			record(projectId, { at: new Date().toISOString(), ok: false, failure: result.failure, detail: result.detail })
			if (result.failure !== 'auth') return { fetched: false, reason: 'failed' }
			await markCredentialsFailed(projectId)
			return { fetched: false, reason: 'credentials_failed' }
		}
		record(projectId, { at: new Date().toISOString(), ok: true })
		try {
			await options.onFetched?.(projectId)
		}
		catch (error) {
			diagnostics.warn(`specdesk: a step after fetching project ${projectId} failed: ${error instanceof Error ? error.message : String(error)}`)
		}
		return { fetched: true }
	}

	function fetchNow(projectId: string): Promise<FetchOutcome> {
		const previous = inflight.get(projectId) ?? Promise.resolve<FetchOutcome>({ fetched: false, reason: 'closed' })
		const current = previous.catch(() => undefined).then(() => fetchProject(projectId))
		inflight.set(projectId, current)
		void current.finally(() => { if (inflight.get(projectId) === current) inflight.delete(projectId) }).catch(() => {})
		return current
	}

	async function runOnce(): Promise<void> {
		const ids = await (await options.repositories()).fetchableProjectIds()
		for (const projectId of ids) {
			if (closed) return
			try {
				await fetchNow(projectId)
			}
			catch (error) {
				diagnostics.warn(`specdesk: fetching project ${projectId} failed: ${error instanceof Error ? error.message : String(error)}`)
			}
		}
	}

	function schedule(): void {
		if (closed) return
		timer = setTimeout(() => {
			timer = undefined
			pass = runOnce().catch((error: unknown) => diagnostics.warn(`specdesk: the periodic fetch failed: ${error instanceof Error ? error.message : String(error)}`)).finally(() => {
				pass = undefined
				schedule()
			})
		}, intervalMs)
		timer.unref()
	}

	return Object.freeze({
		start(ready?: Promise<void>) {
			if (started || closed) return
			started = true
			void (ready ?? Promise.resolve()).then(() => schedule(), () => {})
		},
		async close() {
			closed = true
			if (timer) clearTimeout(timer)
			timer = undefined
			await pass
			await Promise.allSettled([...inflight.values()])
		},
		async stopFetch(projectId: string) {
			stopped.add(projectId)
			await inflight.get(projectId)?.catch(() => undefined)
		},
		resumeFetch(projectId: string) {
			stopped.delete(projectId)
		},
		fetchNow,
		runOnce,
		status: (projectId: string) => statuses.get(projectId),
	})
}
