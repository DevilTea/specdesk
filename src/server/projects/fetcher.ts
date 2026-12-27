import { join } from 'node:path'

import { diagnostics } from '../../logging/diagnostics'
import { isPersistenceBusyError } from '../../persistence/busy'
import type { GitFailureClass, GitSessionOptions } from '../../platform/git/isolated-git'
import { gitTemporaryDirectory, isLocalConfigurationFailure, withGitSession } from '../../platform/git/isolated-git'
import { fetchOrigin, inspectClone, localPathState, remoteHeadBranch } from '../../platform/git/operations'
import type { ParsedRemote } from '../../platform/git/remote-url'
import type { ProjectService } from '../../platform/projects/service'
import { projectRefusal } from '../../platform/projects/state'
import { holdsConnectionStamp, RepositoryError, type ConnectionStamp, type ProjectRepositoryStore } from '../../platform/repositories/store'
import { createProjectGitLock, type ProjectGitLock } from './git-lock'
import { projectDataLayout } from './layout'
import { parseStoredRemote, replaceClone, UnopenableWorkspaceError, type RemoteParseContext } from './setup'

/**
 * 定期 fetch（23 §2 第 6 點：不用 webhook，服務定期 fetch 才知道目標分支有沒有前進；P0-09）。
 *
 * - **間隔**：每個專案各自的間隔，預設 5 分鐘，專案管理者可以在 G0 設定裡調整（D204，`fetch_interval_seconds`）。
 *   排程每 {@link DEFAULT_FETCH_TICK_MS} 看一次哪些專案到期；每個專案從上一次嘗試起算。
 * - 對象：已經 clone 的專案（不在設定中），狀態要開放 `project.fetch`：封存中（29 §7）和認證失效時（29 §8〔推得：
 *   D119、D181〕）都不 fetch。每次 fetch 之前重新讀資料庫的狀態；`stopFetch`／`resumeFetch` 是 `lifecycle.ts` 的
 *   擴充點，讓封存和刪除等進行中的 fetch（包括重新 clone）結束。
 * - **每次都重新檢查遠端 URL**：平台設定關掉本機路徑（`SPECDESK_ALLOW_LOCAL_REMOTES`），或本機路徑落在資料目錄
 *   底下時不 fetch，記成設定的問題（`configuration`），不算暫時性的錯誤，也不算認證失效。
 * - **認證失效**（D119、D202）：fetch 因為認證失敗（`auth`）、找不到 repo（`not_found`，GitHub 對撤銷的 token 常回
 *   404）、主機金鑰改變（`host_key`），或認證解不開（〔推得：D119、D187〕）時，專案進入「認證失效」，之後不再 fetch，
 *   直到專案管理者更新認證或重新確認主機金鑰、驗證通過（`setup.ts`，接著呼叫 `resumeFetch`）。連線中斷這類暫時性
 *   錯誤，以及本機的狀態（`local`，例如 clone 壞了）只記在 {@link ProjectFetcher.status} 和 log，下一輪照常重試。
 * - **回報只帶分類**（D205）：{@link ProjectFetcher.status} 只有失敗的分類，所有成員都看得到；已經遮掉機密的 git
 *   輸出只寫進伺服器的 log（狀態改變時才印）。
 * - fetch 開始時記下連線設定的版本（`connectionStamp`）；失敗時版本已經變了（專案管理者在這段時間換了認證或重新
 *   驗證），舊設定的失敗不會再把專案標成認證失效。
 * - fetch 成功後重新讀遠端 HEAD，遠端換了預設分支就更新（23 §2〔推得：D166〕），再呼叫 `onFetched`（P0-13 以遠端為準的復原，
 *   23 §5.5「每次 fetch 後」）和 `afterFetched`（P0-11 的同步）。
 * - **clone 不見了或壞了**（23 §6：資料目錄遺失；clone 目錄還在但沒有有效的 `.git` 也算）：重新 clone
 *   （`replaceClone`，先 clone 到暫時的目錄再換上），記進狀態和 log，再呼叫 `onRecloned`（runtime 關掉舊的 context；
 *   P0-11 從遠端備份還原變更集也掛在這裡）。clone 下來的 Workspace 開不了（符號連結、太大、不支援的
 *   schemaVersion）時記成 `workspace`，之後只用 `ls-remote` 比對預設分支的 commit：commit 沒變、連線設定也沒變時
 *   不再整個 clone，commit 改變或專案管理者改了設定、重新驗證後才重試。「正常」專案不做這個檢查：clone 照樣換上，預設分支上
 *   讀不到或格式錯誤的 Workspace 當成設定無效，改用最後一份有效設定（23 §2〔推得：D166、D181、D225〕）。
 * - 同一個專案的 fetch 一次一個；merge、同步這類呼叫端先 fetch 的用 {@link ProjectFetcher.fetchFirst}，和定期的那一次排隊。
 * - **佇列裡不等變更集的鎖**：merge 拿著變更集的鎖在等這個佇列。所以 fetch 之後的步驟分成兩段：`onFetched` 在佇列裡，呼叫端
 *   等到它做完（確定結果不明的 merge、重讀設定）；`afterFetched` 在佇列外面，可以等變更集的鎖（同步目標分支前進的變更集、
 *   影響確認串），不擋下一次 fetch。它一個專案一次一個，還在跑時又 fetch 過的，跑完之後再跑一次。
 * - **每個等待都有上限**（{@link FetchLimits}）：呼叫端等到上限時拿到失敗（`timedOut`）；一次 fetch 或它後面的步驟超過上限時寫一筆 log、
 *   放掉佇列讓下一次可以跑。放掉的工作停不下來，還在繼續，但它們改的東西都在 git 鎖、寫入閘門和變更集的鎖裡，重疊也不會弄壞；
 *   停止 fetch（封存、刪除）和關閉照樣等它們真的結束。
 *   定期 fetch 最多同時跑 {@link FETCH_CONCURRENCY} 個專案，排程不等它們跑完：一個很慢的 fetch 或重新 clone 不會
 *   拖住其他專案的間隔；還在跑的專案到期時不再排進去。
 * - fetch 在專案 git 鎖的共用區段、重新 clone 在獨占區段（P0-11，`git-lock.ts`）：和變更集的 commit、同步、worktree
 *   操作協調，重新 clone 不會在變更集操作進行到一半時換掉 clone。
 * - 標認證失效是條件寫入（`markCredentialsFailedIf` 加 `holdsConnectionStamp`）：在同一個交易裡比對 fetch 開始時的
 *   連線設定版本，不是先比對再寫入。
 */

/** 定期 fetch 同時跑幾個專案。 */
export const FETCH_CONCURRENCY = 4

/** 定期 fetch 的排程多久看一次到期的專案。 */
export const DEFAULT_FETCH_TICK_MS = 15_000

/** 呼叫端（merge、同步…）等 fetch 最多多久（毫秒）。前面可能還有一次，各自最多幾個兩分鐘逾時的 git 操作。 */
export const FETCH_WAIT_LIMIT_MS = 5 * 60_000

/** fetch 之後在佇列裡的步驟（`onFetched`、`onRecloned`）最多多久。 */
export const FETCH_STEP_LIMIT_MS = 2 * 60_000

/** 一次 fetch（包括它在佇列裡的步驟）最多占住佇列多久，以及 `afterFetched` 最多擋住同一個專案的下一次 `afterFetched` 多久。 */
export const FETCH_TURN_LIMIT_MS = 10 * 60_000

export type FetchLimits = Readonly<{ waitMs: number; stepMs: number; turnMs: number }>

/** 已經 clone 的專案遇到這些失敗就進入認證失效（D119、D202）；push 時認證通過、只是沒有寫入權限（`push_denied`）不算（D227）。 */
export const CREDENTIAL_FAILURES: readonly GitFailureClass[] = Object.freeze(['auth', 'not_found', 'host_key'])

/** fetch 失敗的分類：git 的分類，加上認證解不開（`credential`）、Workspace 開不了（`workspace`）、設定不允許（`configuration`）。 */
export type FetchFailure = GitFailureClass | 'credential' | 'workspace' | 'configuration'

export type FetchStatus = Readonly<{
	at: string
	ok: boolean
	/** 失敗的分類（D205：不帶 git 的原始輸出）。 */
	failure?: FetchFailure
	/** 這一次重新 clone 了遺失的 clone（23 §6）。 */
	recloned?: boolean
}>

/**
 * fetch 的結果。`reason: 'failed'` 帶失敗的分類（`failure`，和 {@link FetchStatus} 相同，D205：不帶 git 的原始輸出），merge 的回應
 * 用它（{@link fetchFailureCategory}）。
 */
export type FetchOutcome =
	| Readonly<{ fetched: true; recloned?: boolean }>
	| Readonly<{ fetched: false; reason: 'stopped' | 'not_fetchable' | 'not_configured' | 'credentials_failed' | 'closed' }>
	/** `timedOut`：等太久就不等了，不知道 fetch 會不會成功（分類是 `other`）。 */
	| Readonly<{ fetched: false; reason: 'failed'; failure: FetchFailure; timedOut?: true }>

/** 沒有 fetch 成功時給回應用的分類（D205）：失敗時是分類過的原因（例如 `network`），其他是沒有 fetch 的原因（例如 `stopped`）。 */
export function fetchFailureCategory(outcome: Extract<FetchOutcome, { fetched: false }>): string {
	return outcome.reason === 'failed' ? outcome.failure : outcome.reason
}

/** 錯誤訊息裡說 fetch 怎麼沒有成功：等太久的分類也是 `other`，所以在訊息寫明（D544）。 */
export function fetchFailureText(outcome: Extract<FetchOutcome, { fetched: false }>): string {
	return outcome.reason === 'failed' && outcome.timedOut === true ? 'took too long' : 'failed'
}

export type ProjectFetcherOptions = Readonly<{
	projects: () => Promise<ProjectService>
	repositories: () => Promise<ProjectRepositoryStore>
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	/** 排程多久看一次到期的專案（測試用）；間隔本身是各專案的設定（D204）。 */
	tickMs?: number
	git?: GitSessionOptions
	/** `SPECDESK_ALLOW_LOCAL_REMOTES`：每次 fetch 都重新檢查本機路徑的遠端。 */
	allowLocalRemotes?: boolean
	/** fetch 成功之後、放掉 fetch 佇列之前（P0-13 的擴充點）：不能等變更集的鎖。丟出錯誤只記 log。 */
	onFetched?: (projectId: string) => void | Promise<void>
	/** fetch 成功之後、放掉 fetch 佇列之後（P0-11 的同步）：可以等變更集的鎖。丟出錯誤只記 log。 */
	afterFetched?: (projectId: string) => void | Promise<void>
	/** 測試用：各個等待的上限。 */
	limits?: Partial<FetchLimits>
	/** 重新 clone 之後（runtime 關掉舊的 context；P0-11 的備份還原）。丟出錯誤只記 log。 */
	onRecloned?: (projectId: string) => void | Promise<void>
	/** 測試用：真的要重新 clone 之前（讓刪除專案和進行中的重新 clone 交錯、數 clone 的次數）。 */
	beforeReclone?: (projectId: string) => Promise<void>
	/** 測試用：fetch 之前（讓某個專案的 fetch 停住）。 */
	beforeFetch?: (projectId: string) => Promise<void>
	/** 測試用：要標認證失效、寫入之前（讓設定在這時候改掉）。 */
	beforeMarkCredentialsFailed?: (projectId: string) => Promise<void>
	now?: () => number
	/**
	 * 專案 clone 的 git 鎖（P0-11，`git-lock.ts`）：fetch 在共用區段、重新 clone 在獨占區段，和變更集的 git 操作協調。
	 * 沒給時自己建一個（只給測試）。
	 */
	gitLock?: ProjectGitLock
}>

export interface ProjectFetcher {
	/** `ready` resolve 之後開始定期 fetch（伺服器給實例守衛的 `instanceGuardReady()`）。 */
	start(ready?: Promise<void>): void
	/** 開始關閉（同步）：不再開始新的 fetch，正在等 fetch 的呼叫端馬上拿到 `closed`。 */
	beginClose(): void
	/** 停止定期 fetch，等進行中的 fetch 結束。 */
	close(): Promise<void>
	/** 這個專案停止 fetch，等它進行中的 fetch 結束（封存、刪除，`lifecycle.ts`）。 */
	stopFetch(projectId: string): Promise<void>
	/** 恢復這個專案的 fetch（解除封存、認證恢復）。 */
	resumeFetch(projectId: string): void
	/** 現在 fetch 一次（和定期的排隊），連 `afterFetched` 也等它做完。持有變更集的鎖時不能用。 */
	fetchNow(projectId: string): Promise<FetchOutcome>
	/**
	 * 現在 fetch 一次（和定期的排隊），給要先 fetch 才能做事的呼叫端（merge、同步、改目標、歸檔、分支合併）：不等 `afterFetched`，所以可以在
	 * 變更集的鎖裡呼叫；最多等 {@link FETCH_WAIT_LIMIT_MS}，超過時回傳失敗（`timedOut`）。
	 */
	fetchFirst(projectId: string): Promise<FetchOutcome>
	/** 跑一輪：fetch 所有到期的專案，等它們跑完（`force` 時不管間隔，全部 fetch；測試用）。 */
	runOnce(options?: Readonly<{ force?: boolean }>): Promise<void>
	status(projectId: string): FetchStatus | undefined
}

/** clone 的擁有者或權限不對時，log 裡附上的修正方法（25 §2〔推得：D215〕）。 */
const OWNERSHIP_GUIDANCE = 'The clone belongs to another user than the one running specdesk, or its files cannot be read, and git refuses to work in it; specdesk never relaxes that check and never moves, deletes or clones it again (D215). Give the data directory back to the user that runs specdesk (chown -R, and restore its permissions) and restart; the container image always runs as uid 10001.'

/**
 * clone 目錄裡看起來有 Git repo（只有資料夾、沒有 `.git` 的不算）；能不能真的用，在 git session 裡再確認（`inspectClone`）。
 * 讀不到（例如 clone 屬於其他使用者、權限 0700）不是遺失：重新 clone 會刪掉它（D215）。
 */
function cloneDirectoryState(clone: string): 'present' | 'missing' | 'inaccessible' {
	return localPathState(join(clone, '.git', 'HEAD'))
}

export function createProjectFetcher(options: ProjectFetcherOptions): ProjectFetcher {
	const tickMs = options.tickMs ?? DEFAULT_FETCH_TICK_MS
	const gitLock = options.gitLock ?? createProjectGitLock()
	const now = options.now ?? Date.now
	const remoteContext: RemoteParseContext = { allowInsecureHttp: options.git?.allowInsecureHttp === true, allowLocal: options.allowLocalRemotes === true, dataDirectory: options.dataDirectory }
	const limits: FetchLimits = { waitMs: FETCH_WAIT_LIMIT_MS, stepMs: FETCH_STEP_LIMIT_MS, turnMs: FETCH_TURN_LIMIT_MS, ...options.limits }
	const stopped = new Set<string>()
	/** 每個專案 fetch 佇列的尾端。 */
	const inflight = new Map<string, Promise<FetchOutcome>>()
	/** 還沒真的結束的工作，包括超過上限、已經放掉佇列的（停止 fetch 和關閉要等它們）。 */
	const working = new Map<string, Set<Promise<unknown>>>()
	/** `afterFetched`：正在跑的，和跑完之後還要再跑的那一次。 */
	const followUps = new Map<string, { running: Promise<void>; next?: Promise<void> }>()
	/** 正在等 fetch 的呼叫端（{@link ProjectFetcher.fetchFirst}）：關閉時叫醒。 */
	const callers = new Set<() => void>()
	const statuses = new Map<string, FetchStatus>()
	/** 上一次嘗試 fetch 的時間（排程用）。 */
	const lastAttempt = new Map<string, number>()
	/** 重新 clone 時 Workspace 開不了的 commit 和當時的連線設定版本：兩者都沒變就不再 clone。 */
	const unopenable = new Map<string, string>()
	/** 定期 fetch 排隊中和進行中的專案。 */
	const scheduled = new Set<string>()
	const queue: (() => void)[] = []
	let active = 0
	const startedAt = now()
	let timer: NodeJS.Timeout | undefined
	let closed = false
	let started = false
	let pass: Promise<void> | undefined

	/** 記下這次 fetch 的狀態，回傳上一次的狀態。 */
	function record(projectId: string, status: FetchStatus, detail?: string): FetchStatus | undefined {
		const previous = statuses.get(projectId)
		statuses.set(projectId, status)
		if (status.recloned) diagnostics.warn(`specdesk: the clone of project ${projectId} was missing; it was cloned again from the remote.`)
		if (!status.ok && (previous?.ok !== false || previous.failure !== status.failure))
			diagnostics.warn(`specdesk: fetching project ${projectId} failed (${status.failure}): ${detail ?? ''}`.trim())
		else if (status.ok && previous && !previous.ok)
			diagnostics.info(`specdesk: fetching project ${projectId} works again.`)
		return previous
	}

	/**
	 * fetch 開始失敗或恢復時記進操作紀錄（22 §4〔推得：D202〕：只記轉換，不是每次重試都記）。程序裡的狀態沒有改變時不碰
	 * 資料庫；程序剛啟動、還沒有狀態時，由資料庫裡最後一筆 `fetch_failing`／`fetch_recovered` 判斷（`recordFetchHealth`），
	 * 重新啟動不會重複記同一次失敗。寫不進去只記 log。
	 */
	async function noteHealth(projectId: string, previous: FetchStatus | undefined, health: Readonly<{ ok: true }> | Readonly<{ ok: false; failure: FetchFailure }>): Promise<void> {
		if (previous !== undefined && previous.ok === health.ok) return
		try {
			await (await options.repositories()).recordFetchHealth(projectId, health)
		}
		catch (error) {
			diagnostics.warn(`specdesk: could not record the fetch state of project ${projectId} in its operation log: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	/**
	 * 認證失效；fetch 進行中連線設定已經改了（專案管理者換了認證或重新驗證）時不標。比對和寫入在同一個交易裡
	 * （條件寫入），不是先比對再寫。
	 */
	async function markCredentialsFailed(projectId: string, stampAtStart: ConnectionStamp | undefined, failure: FetchFailure): Promise<boolean> {
		if (!stampAtStart) return false
		await options.beforeMarkCredentialsFailed?.(projectId)
		let marked
		try {
			// 操作紀錄只記失敗的分類（D202、D205）。
			marked = await (await options.projects()).markCredentialsFailedIf(projectId, { kind: 'system' }, (trx, id) => holdsConnectionStamp(trx, id, stampAtStart), failure)
		}
		catch (error) {
			// 已經是認證失效，或專案剛好被刪除：不必再標。
			diagnostics.warn(`specdesk: could not mark the credentials of project ${projectId} as failed: ${error instanceof Error ? error.message : String(error)}`)
			return true
		}
		if (!marked) diagnostics.info(`specdesk: a fetch of project ${projectId} with its previous settings failed after they were replaced; the project stays as it is.`)
		return marked !== undefined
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
		const failed = async (failure: FetchFailure, detail: string | undefined): Promise<FetchOutcome> => {
			// 正在關閉，git 可能是被我們砍掉的：不是遠端或認證的問題，不記成失敗。
			if (closed) return { fetched: false, reason: 'closed' }
			const previous = record(projectId, { at: new Date(now()).toISOString(), ok: false, failure }, detail)
			if (failure !== 'credential' && !(CREDENTIAL_FAILURES as readonly string[]).includes(failure)) {
				// 暫時性的錯誤（D202）：開始失敗時記進操作紀錄，之後的重試不記。
				await noteHealth(projectId, previous, { ok: false, failure })
				return { fetched: false, reason: 'failed', failure }
			}
			// 認證失敗記成狀態的轉換（認證失效，`markCredentialsFailedIf`），不另外記 fetch 開始失敗。
			return await markCredentialsFailed(projectId, stamp, failure) ? { fetched: false, reason: 'credentials_failed' } : { fetched: false, reason: 'failed', failure }
		}
		// 遠端 URL 每次都照目前的平台設定重新檢查（本機路徑可能已經關掉，D26）。
		let remote: ParsedRemote
		try { remote = parseStoredRemote(repository, remoteContext) }
		catch (error) {
			return failed('configuration', error instanceof Error ? error.message : String(error))
		}
		let material
		try {
			material = await repositories.credentialMaterial(projectId, repository)
		}
		catch (error) {
			if (!(error instanceof RepositoryError)) throw error
			return failed('credential', error.message)
		}
		const git = { ...options.git, temporaryDirectory: options.git?.temporaryDirectory ?? await gitTemporaryDirectory(options.dataDirectory) }

		const stampKey = `${stamp?.connectionVersion ?? '-'}:${stamp?.verifiedAt ?? '-'}`

		const cloneState = cloneDirectoryState(clone)
		if (cloneState === 'inaccessible') return failed('local', `The clone ${clone} cannot be read. ${OWNERSHIP_GUIDANCE}`)
		if (cloneState === 'present') {
			await options.beforeFetch?.(projectId)
			const target = { url: remote.gitUrl, local: remote.local }
			const work = gitLock.shared(projectId, () => withGitSession(material, async (session) => {
				// `.git` 壞了（沒有 config、沒有 origin）：當成 clone 遺失，下面重新 clone。擁有者不符（D215）不是壞掉：
				// 記成本機的失敗並標出，絕不刪掉重新 clone。
				const inspected = await inspectClone(session, clone)
				if (inspected === 'unusable') return { unusable: true as const }
				if (inspected !== 'usable') return isLocalConfigurationFailure(inspected.detail) ? { ...inspected, detail: `${inspected.detail}\n${OWNERSHIP_GUIDANCE}` } : inspected
				const fetched = await fetchOrigin(session, clone, target)
				if (!fetched.ok) return fetched
				const head = await remoteHeadBranch(session, clone, target)
				return head.ok ? { ok: true as const, branch: head.branch } : { ok: true as const, branch: undefined }
			}, git))
			let result: Awaited<typeof work>
			try { result = await work }
			catch (error) {
				// 重新 clone 一直占著 git 鎖：這一次沒有 fetch 到。
				if (!isPersistenceBusyError(error)) throw error
				return failed('other', error instanceof Error ? error.message : String(error))
			}
			if (!('unusable' in result)) {
				if (!result.ok) return failed(result.failure, result.detail)
				if (result.branch !== undefined && await repositories.updateDetectedDefaultBranch(projectId, result.branch))
					diagnostics.info(`specdesk: the default branch of project ${projectId}'s remote is now ${result.branch}.`)
				await noteHealth(projectId, record(projectId, { at: new Date(now()).toISOString(), ok: true }), { ok: true })
				await notify(options.onFetched, projectId, 'a step after fetching')
				void followUp(projectId)
				return { fetched: true }
			}
		}

		{
			// 23 §6：資料目錄遺失時，連線設定和認證都在資料庫裡，重新 clone。
			const blocked = unopenable.get(projectId)
			let cloned
			try {
				// 整個 clone 換掉：等進行中的變更集 git 操作結束（git 鎖的獨占區段，`git-lock.ts`）。
				cloned = await gitLock.exclusive(projectId, async () => {
					// 等鎖的時候，前一次超過 {@link FETCH_TURN_LIMIT_MS}、已經放掉佇列的重新 clone 可能做完了：clone 好了就不再換掉它。
					if (cloneDirectoryState(clone) !== 'missing' && await withGitSession({ kind: 'none' }, session => inspectClone(session, clone), git) !== 'unusable') return undefined
					return replaceClone({
						dataDirectory: options.dataDirectory,
						projectId,
						remote,
						material,
						overrideBranch: repository.defaultBranchOverride,
						workspacePath: repository.workspacePath,
						git,
						// 上次這個 commit 的 Workspace 就開不了，連線設定也沒變：不再整個 clone。
						shouldClone: commit => blocked !== `${stampKey}:${commit}`,
						// 「正常」專案不看 Workspace 能不能開：預設分支上讀不到、格式錯誤的 Workspace 當成設定無效，改用最後一份有效設定，
						// 用變更集修正（23 §2〔推得：D166、D181、D225〕）。只有 G0 和還沒正常的專案照舊檢查。
						checkWorkspace: state.phase !== 'ready',
						...(options.beforeReclone ? { beforeClone: () => options.beforeReclone!(projectId) } : {}),
					})
				})
			}
			catch (error) {
				if (error instanceof UnopenableWorkspaceError) {
					unopenable.set(projectId, `${stampKey}:${error.commit}`)
					return failed('workspace', error.message)
				}
				if (error instanceof RepositoryError && error.failure !== undefined) return failed(error.failure as GitFailureClass, error.detail)
				return failed('other', error instanceof Error ? error.message : String(error))
			}
			// 已經有可以用的 clone（或讀得出是哪裡不對）：照一般的 fetch。
			if (cloned === undefined) return fetchProject(projectId)
			if (cloned.skipped) return { fetched: false, reason: 'failed', failure: 'workspace' }
			unopenable.delete(projectId)
			await noteHealth(projectId, record(projectId, { at: new Date(now()).toISOString(), ok: true, recloned: true }), { ok: true })
			try {
				await repositories.recordRecloned(projectId)
			}
			catch (error) {
				diagnostics.warn(`specdesk: could not record the new clone of project ${projectId} in its operation log: ${error instanceof Error ? error.message : String(error)}`)
			}
			await notify(options.onRecloned, projectId, 'reloading the project after a new clone')
			await notify(options.onFetched, projectId, 'a step after fetching')
			void followUp(projectId)
			return { fetched: true, recloned: true }
		}
	}

	/** 記下還沒真的結束的工作。 */
	function track<T>(projectId: string, work: Promise<T>): Promise<T> {
		const set = working.get(projectId) ?? new Set()
		working.set(projectId, set)
		const entry = work.then(() => undefined, () => undefined).finally(() => {
			set.delete(entry)
			if (set.size === 0 && working.get(projectId) === set) working.delete(projectId)
		})
		set.add(entry)
		return work
	}

	/** 等 `work` 最多 `ms`；超過時回傳 `expired()`，`work` 還在繼續。 */
	function within<T>(work: Promise<T>, ms: number, expired: () => T): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => resolve(expired()), ms)
			timer.unref()
			void work.then(resolve, reject).finally(() => clearTimeout(timer))
		})
	}

	const seconds = (ms: number) => `${Math.round(ms / 1000)} s`

	/** 執行一個擴充點，最多等 `ms`：錯誤和逾時都只記 log。 */
	async function notify(hook: ((projectId: string) => void | Promise<void>) | undefined, projectId: string, what: string, ms = limits.stepMs): Promise<void> {
		if (!hook) return
		try {
			await within(track(projectId, (async () => hook(projectId))()), ms, () => {
				diagnostics.warn(`specdesk: ${what} project ${projectId} has not finished after ${seconds(ms)}; later fetches no longer wait for it.`)
			})
		}
		catch (error) {
			diagnostics.warn(`specdesk: ${what} project ${projectId} failed: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	/** 在 fetch 佇列外面跑 `afterFetched`：一個專案一次一個，正在跑時只多排一次（它看到的是最近一次 fetch 的結果）。 */
	function followUp(projectId: string): Promise<void> {
		if (!options.afterFetched) return Promise.resolve()
		const begin = (): Promise<void> => {
			if (closed || stopped.has(projectId)) {
				followUps.delete(projectId)
				return Promise.resolve()
			}
			const entry: { running: Promise<void>; next?: Promise<void> } = { running: Promise.resolve() }
			followUps.set(projectId, entry)
			entry.running = notify(options.afterFetched, projectId, 'syncing after a fetch of', limits.turnMs).finally(() => {
				if (!entry.next && followUps.get(projectId) === entry) followUps.delete(projectId)
			})
			return entry.running
		}
		const current = followUps.get(projectId)
		if (!current) return begin()
		current.next ??= current.running.then(begin)
		return current.next
	}

	/** 排進這個專案的 fetch 佇列；一次最多占住佇列 `turnMs`。 */
	function enqueue(projectId: string): Promise<FetchOutcome> {
		lastAttempt.set(projectId, now())
		const previous = inflight.get(projectId) ?? Promise.resolve<FetchOutcome>({ fetched: false, reason: 'closed' })
		const current = previous.catch(() => undefined).then(() => within<FetchOutcome>(track(projectId, fetchProject(projectId)), limits.turnMs, () => {
			diagnostics.warn(`specdesk: fetching project ${projectId} has not finished after ${seconds(limits.turnMs)}; the next fetch no longer waits for it.`)
			return { fetched: false, reason: 'failed', failure: 'other', timedOut: true }
		}))
		inflight.set(projectId, current)
		void current.finally(() => { if (inflight.get(projectId) === current) inflight.delete(projectId) }).catch(() => {})
		return current
	}

	async function fetchNow(projectId: string): Promise<FetchOutcome> {
		const outcome = await enqueue(projectId)
		const after = followUps.get(projectId)
		if (outcome.fetched) await (after?.next ?? after?.running)
		return outcome
	}

	async function fetchFirst(projectId: string): Promise<FetchOutcome> {
		if (closed) return { fetched: false, reason: 'closed' }
		let wake!: () => void
		const closing = new Promise<FetchOutcome>((resolve) => { wake = () => resolve({ fetched: false, reason: 'closed' }) })
		callers.add(wake)
		try {
			return await within<FetchOutcome>(Promise.race([enqueue(projectId), closing]), limits.waitMs, () => {
				diagnostics.warn(`specdesk: an operation that fetches project ${projectId} first gave up waiting for the fetch after ${seconds(limits.waitMs)}.`)
				return { fetched: false, reason: 'failed', failure: 'other', timedOut: true }
			})
		}
		finally {
			callers.delete(wake)
		}
	}

	/** 這個專案（沒給時是全部）的 fetch 和後續步驟真的結束，包括已經放掉佇列的。 */
	async function idle(projectId?: string): Promise<void> {
		for (;;) {
			const pending = projectId === undefined
				? [...inflight.values(), ...[...working.values()].flatMap(set => [...set])]
				: [...(inflight.has(projectId) ? [inflight.get(projectId)!] : []), ...(working.get(projectId) ?? [])]
			if (pending.length === 0) return
			await Promise.allSettled(pending)
		}
	}

	/** 有空位時才開始（最多 {@link FETCH_CONCURRENCY} 個同時跑）。 */
	async function withSlot<T>(work: () => Promise<T>): Promise<T> {
		if (active >= FETCH_CONCURRENCY) await new Promise<void>(resolve => queue.push(resolve))
		active += 1
		try {
			return await work()
		}
		finally {
			active -= 1
			queue.shift()?.()
		}
	}

	/** 排進到期的專案，回傳它們跑完的 promise；還在排隊或進行中的專案不再排。 */
	async function dispatchDue(force: boolean): Promise<readonly Promise<void>[]> {
		const due = await (await options.repositories()).fetchSchedule()
		const started: Promise<void>[] = []
		for (const { projectId, intervalSeconds } of due) {
			if (closed) break
			if (scheduled.has(projectId)) continue
			if (!force && now() - (lastAttempt.get(projectId) ?? startedAt) < intervalSeconds * 1000) continue
			scheduled.add(projectId)
			lastAttempt.set(projectId, now())
			started.push(withSlot(() => fetchNow(projectId))
				.then(() => undefined, (error: unknown) => diagnostics.warn(`specdesk: fetching project ${projectId} failed: ${error instanceof Error ? error.message : String(error)}`))
				.finally(() => { scheduled.delete(projectId) }))
		}
		return started
	}

	async function runOnce(runOptions: Readonly<{ force?: boolean }> = {}): Promise<void> {
		await Promise.all(await dispatchDue(runOptions.force === true))
	}

	function schedule(): void {
		if (closed) return
		timer = setTimeout(() => {
			timer = undefined
			// 只等排程本身，不等 fetch 跑完：很慢的專案不會讓下一次排程延後。
			pass = dispatchDue(false).then(() => undefined, (error: unknown) => diagnostics.warn(`specdesk: the periodic fetch failed: ${error instanceof Error ? error.message : String(error)}`)).finally(() => {
				pass = undefined
				schedule()
			})
		}, tickMs)
		timer.unref()
	}

	function beginClose(): void {
		closed = true
		if (timer) clearTimeout(timer)
		timer = undefined
		for (const wake of callers) wake()
	}

	return Object.freeze({
		start(ready?: Promise<void>) {
			if (started || closed) return
			started = true
			void (ready ?? Promise.resolve()).then(() => schedule(), () => {})
		},
		beginClose,
		async close() {
			beginClose()
			await pass
			await idle()
		},
		async stopFetch(projectId: string) {
			stopped.add(projectId)
			await idle(projectId)
		},
		resumeFetch(projectId: string) {
			stopped.delete(projectId)
		},
		fetchNow,
		fetchFirst,
		runOnce,
		status: (projectId: string) => statuses.get(projectId),
	})
}
