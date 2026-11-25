import { existsSync } from 'node:fs'

import { diagnostics } from '../../logging/diagnostics'
import type { GitFailureClass, GitSessionOptions } from '../../platform/git/isolated-git'
import { gitTemporaryDirectory, withGitSession } from '../../platform/git/isolated-git'
import { fetchOrigin, remoteHeadBranch } from '../../platform/git/operations'
import type { ProjectService } from '../../platform/projects/service'
import { projectRefusal } from '../../platform/projects/state'
import { RepositoryError, type ProjectRepositoryStore } from '../../platform/repositories/store'
import { projectDataLayout } from './layout'
import { parseStoredRemote, replaceClone, type RemoteParseContext } from './setup'

/**
 * 定期 fetch（23 §2 第 6 點：不用 webhook，服務定期 fetch 才知道目標分支有沒有前進；P0-09）。
 *
 * - 對象：已經 clone 的專案（不在設定中），狀態要開放 `project.fetch`：封存中（29 §7）和認證失效時（29 §8〔推得：
 *   D119、D181〕）都不 fetch。每次 fetch 之前重新讀資料庫的狀態；`stopFetch`／`resumeFetch` 是 `lifecycle.ts` 的
 *   擴充點，另外讓封存等進行中的 fetch 結束。
 * - **認證失效**（D119、D202）：fetch 因為認證失敗（`auth`）、找不到 repo（`not_found`，GitHub 對撤銷的 token 常回
 *   404）、主機金鑰改變（`host_key`），或認證解不開（〔推得：D119、D187〕）時，專案進入「認證失效」，之後不再 fetch，
 *   直到專案管理者更新認證或重新確認主機金鑰、驗證通過（`setup.ts`，接著呼叫 `resumeFetch`）。連線中斷這類暫時性
 *   錯誤只記在 {@link ProjectFetcher.status} 和 log（狀態改變時才印），下一輪照常重試。
 * - fetch 開始時記下連線設定的版本（`connectionStamp`）；失敗時版本已經變了（專案管理者在這段時間換了認證並驗證
 *   通過），舊認證的失敗不會再把專案標成認證失效。
 * - fetch 成功後重新讀遠端 HEAD，遠端換了預設分支就更新（23 §2〔推得：D166〕），再呼叫 `onFetched`：P0-11 的同步、
 *   P0-13 以遠端為準的復原（23 §5.5「每次 fetch 後」）掛在這裡。
 * - **clone 不見了**（23 §6：資料目錄遺失）：已經 clone 的專案找不到 clone 時重新 clone（`replaceClone`，先 clone
 *   到暫時的目錄再換上），記進狀態和 log，再呼叫 `onRecloned`（runtime 關掉舊的 context；P0-11 從遠端備份還原
 *   變更集也掛在這裡）。
 * - 同一個專案的 fetch 一次一個；P0-13 merge 前的 fetch 用 {@link ProjectFetcher.fetchNow}，和定期的那一次排隊。
 *
 * 間隔：23 §2 第 4 點把「fetch 間隔」列為專案設定，但沒有給預設值，第 0 階段也沒有設定它的介面；先用固定的
 * {@link DEFAULT_FETCH_INTERVAL_MS}。
 */

export const DEFAULT_FETCH_INTERVAL_MS = 60_000

/** 已經 clone 的專案遇到這些失敗就進入認證失效（D119、D202）。 */
export const CREDENTIAL_FAILURES: readonly GitFailureClass[] = Object.freeze(['auth', 'not_found', 'host_key'])

export type FetchStatus = Readonly<{
	at: string
	ok: boolean
	/** 失敗的分類；`credential` 是認證解不開。 */
	failure?: GitFailureClass | 'credential'
	/** 已經遮掉機密的 git 輸出。 */
	detail?: string
	/** 這一次重新 clone 了遺失的 clone（23 §6）。 */
	recloned?: boolean
}>

export type FetchOutcome =
	| Readonly<{ fetched: true; recloned?: boolean }>
	| Readonly<{ fetched: false; reason: 'stopped' | 'not_fetchable' | 'not_configured' | 'failed' | 'credentials_failed' | 'closed' }>

export type ProjectFetcherOptions = Readonly<{
	projects: () => Promise<ProjectService>
	repositories: () => Promise<ProjectRepositoryStore>
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	intervalMs?: number
	git?: GitSessionOptions
	/** `SPECDESK_ALLOW_LOCAL_REMOTES`（重新 clone 時解析遠端 URL 用）。 */
	allowLocalRemotes?: boolean
	/** fetch 成功之後（P0-11、P0-13 的擴充點）。丟出錯誤只記 log。 */
	onFetched?: (projectId: string) => void | Promise<void>
	/** 重新 clone 之後（runtime 關掉舊的 context；P0-11 的備份還原）。丟出錯誤只記 log。 */
	onRecloned?: (projectId: string) => void | Promise<void>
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
	const remoteContext: RemoteParseContext = { allowInsecureHttp: options.git?.allowInsecureHttp === true, allowLocal: options.allowLocalRemotes === true, dataDirectory: options.dataDirectory }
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
		if (status.recloned) diagnostics.warn(`specdesk: the clone of project ${projectId} was missing; it was cloned again from the remote.`)
		if (!status.ok && (previous?.ok !== false || previous.failure !== status.failure))
			diagnostics.warn(`specdesk: fetching project ${projectId} failed (${status.failure}): ${status.detail ?? ''}`.trim())
		else if (status.ok && previous && !previous.ok)
			diagnostics.info(`specdesk: fetching project ${projectId} works again.`)
	}

	/** 認證失效；fetch 進行中連線設定已經改了（專案管理者換了認證並驗證）時不標。 */
	async function markCredentialsFailed(projectId: string, stampAtStart: string): Promise<boolean> {
		const repositories = await options.repositories()
		if (await repositories.connectionStamp(projectId) !== stampAtStart) {
			diagnostics.info(`specdesk: a fetch of project ${projectId} with its previous credentials failed after they were replaced; the project stays as it is.`)
			return false
		}
		try {
			await (await options.projects()).setCredentialsFailed(projectId, true, { kind: 'system' })
		}
		catch (error) {
			// 已經是認證失效，或專案剛好被刪除：不必再標。
			diagnostics.warn(`specdesk: could not mark the credentials of project ${projectId} as failed: ${error instanceof Error ? error.message : String(error)}`)
		}
		return true
	}

	async function fetchProject(projectId: string): Promise<FetchOutcome> {
		if (closed) return { fetched: false, reason: 'closed' }
		if (stopped.has(projectId)) return { fetched: false, reason: 'stopped' }
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted || projectRefusal(state, 'project.fetch')) return { fetched: false, reason: 'not_fetchable' }
		const repositories = await options.repositories()
		const stamp = await repositories.connectionStamp(projectId)
		const repository = await repositories.repository(projectId)
		if (!repository) return { fetched: false, reason: 'not_configured' }
		const clone = projectDataLayout(options.dataDirectory, projectId).clone
		let material
		try {
			material = await repositories.credentialMaterial(projectId, repository)
		}
		catch (error) {
			if (!(error instanceof RepositoryError)) throw error
			record(projectId, { at: new Date().toISOString(), ok: false, failure: 'credential', detail: error.message })
			return await markCredentialsFailed(projectId, stamp) ? { fetched: false, reason: 'credentials_failed' } : { fetched: false, reason: 'failed' }
		}
		const git = { ...options.git, temporaryDirectory: options.git?.temporaryDirectory ?? await gitTemporaryDirectory(options.dataDirectory) }
		const failed = async (failure: GitFailureClass, detail: string | undefined): Promise<FetchOutcome> => {
			record(projectId, { at: new Date().toISOString(), ok: false, failure, ...(detail === undefined ? {} : { detail }) })
			if (!CREDENTIAL_FAILURES.includes(failure)) return { fetched: false, reason: 'failed' }
			return await markCredentialsFailed(projectId, stamp) ? { fetched: false, reason: 'credentials_failed' } : { fetched: false, reason: 'failed' }
		}

		if (!existsSync(clone)) {
			// 23 §6：資料目錄遺失時，連線設定和認證都在資料庫裡，重新 clone。
			let remote
			try { remote = parseStoredRemote(repository, remoteContext) }
			catch (error) {
				return failed('other', error instanceof Error ? error.message : String(error))
			}
			try {
				await replaceClone({ dataDirectory: options.dataDirectory, projectId, remote, material, overrideBranch: repository.defaultBranchOverride, workspacePath: repository.workspacePath, git })
			}
			catch (error) {
				if (error instanceof RepositoryError && error.failure !== undefined) return failed(error.failure as GitFailureClass, error.detail)
				return failed('other', error instanceof Error ? error.message : String(error))
			}
			record(projectId, { at: new Date().toISOString(), ok: true, recloned: true })
			await notify(options.onRecloned, projectId, 'reloading the project after a new clone')
			await notify(options.onFetched, projectId, 'a step after fetching')
			return { fetched: true, recloned: true }
		}

		const result = await withGitSession(material, async (session) => {
			const fetched = await fetchOrigin(session, clone)
			if (!fetched.ok) return fetched
			const head = await remoteHeadBranch(session, clone)
			return head.ok ? { ok: true as const, branch: head.branch } : { ok: true as const, branch: undefined }
		}, git)
		if (!result.ok) return failed(result.failure, result.detail)
		if (result.branch !== undefined && await repositories.updateDetectedDefaultBranch(projectId, result.branch))
			diagnostics.info(`specdesk: the default branch of project ${projectId}'s remote is now ${result.branch}.`)
		record(projectId, { at: new Date().toISOString(), ok: true })
		await notify(options.onFetched, projectId, 'a step after fetching')
		return { fetched: true }
	}

	async function notify(hook: ((projectId: string) => void | Promise<void>) | undefined, projectId: string, what: string): Promise<void> {
		try {
			await hook?.(projectId)
		}
		catch (error) {
			diagnostics.warn(`specdesk: ${what} project ${projectId} failed: ${error instanceof Error ? error.message : String(error)}`)
		}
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
