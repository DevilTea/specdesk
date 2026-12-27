import { getPlatformConfig } from '../../src/platform/config'
import { instanceGuardFailed, instanceGuardReady, recordInstanceDetails } from '../../src/platform/instance-guard'
import { currentBootId } from '../../src/persistence/boot-staleness'
import { resolveInternalServerOrigin } from '../../src/server/internal-origin'
import { startFirstAdminLink } from '../../src/server/first-admin'
import { getServerNetwork } from '../../src/server/network-access'
import { getAccountService } from '../../src/server/platform-accounts'
import { getProjectService } from '../../src/server/platform-projects'
import { removeStartupLeftovers, transitionalLeftovers } from '../../src/server/projects/leftovers'
import { beginCloseServerRuntime, closeServerRuntime, startServerRuntime } from '../../src/server/runtime'
import { onServerShutdown, onServerStopping, RUNTIME_CLOSE_LIMIT_MS } from '../../src/server/shutdown'
import { diagnostics } from '../../src/logging/diagnostics'

/**
 * 以專案為單位的 runtime（P0-08）：在實例守衛（`02-instance-guard.ts`）、資料庫（`03-database.ts`）和網路設定
 * （`loopback-guard.ts`）之後啟動登記表（`src/server/runtime.ts`）。
 *
 * - 專案由 G0 建立（P0-09，`src/server/projects/setup.ts`），主要 worktree 是資料目錄裡的 clone；第一次用到時才
 *   開啟（含交易日誌的復原）。
 * - 實例守衛完成後開始定期 fetch（`src/server/projects/fetcher.ts`，23 §2 第 6 點），並照遠端 Git 確定崩潰前結果不明的 merge
 *   （`src/server/projects/merge.ts`，23 §5 第 5 點）。
 * - 原本的 server hold（`.server-hold.json`）拿掉了：同一個資料目錄只有一個實例由實例守衛負責；CLI 需要的
 *   內部 origin 記在實例守衛的 `instance.json`。
 * - 平台上還沒有任何帳號時，印出建立第一位平台管理員的一次性連結（29 §2，D433；`src/server/first-admin.ts`），
 *   也提到可以改用 CLI 建立。
 */
export default defineNitroPlugin(() => {
	if (import.meta.prerender) return
	const startedAt = Date.now()
	const origin = resolveInternalServerOrigin()
	recordInstanceDetails({ origin })
	// 開機識別讓 `specdesk account create` 等 CLI 不相信上一次開機留下、pid 剛好被重複使用的 `instance.json`。
	void currentBootId().then((bootId) => { if (bootId) recordInstanceDetails({ bootId }) })
	const ready = instanceGuardReady()
	const runtime = startServerRuntime({
		dataDirectory: getPlatformConfig().home,
		ready,
		projects: getProjectService,
	})
	// 實例守衛完成後（沒有其他實例、還沒有任何 git 操作）先清掉崩潰留下的暫存，再開始定期 fetch。
	void ready.then(async () => {
		const removed = await removeStartupLeftovers(runtime.dataDirectory, startedAt)
		if (removed.sessions + removed.partialClones > 0)
			diagnostics.info(`specdesk: removed ${removed.sessions} leftover Git session director${removed.sessions === 1 ? 'y' : 'ies'} and ${removed.partialClones} unfinished clone(s) from ${runtime.dataDirectory}.`)
		if (removed.gitLocks > 0) diagnostics.info(`specdesk: removed ${removed.gitLocks} Git lock file(s) left in ${runtime.dataDirectory} by Git processes that were killed.`)
		// 平台還沒有任何帳號時印出建立第一位平台管理員的一次性連結（29 §2，D433）。
		const firstAdmin = startFirstAdminLink({
			accounts: await getAccountService(),
			origin: getServerNetwork().origins[0]?.origin ?? origin,
			onError: (error: unknown) => diagnostics.warn(`specdesk: could not print a new link for the first platform administrator, trying again in a minute: ${error instanceof Error ? error.message : String(error)}`),
		})
		onServerShutdown('the first-administrator link', () => firstAdmin.stop())
		await firstAdmin.first.catch((error: unknown) => {
			diagnostics.warn(`specdesk: could not print the link for the first platform administrator; restart the server, or create the administrator with specdesk account create <username> --admin: ${error instanceof Error ? error.message : String(error)}`)
		})
		const leftovers = await transitionalLeftovers(runtime.dataDirectory)
		if (leftovers.length > 0)
			diagnostics.info([`specdesk: these paths were left by the single-Workspace server of earlier versions; no project uses them, and you can remove them once you no longer need them:`, ...leftovers.map(path => `  ${path}`)].join('\n'))
	}).catch((error: unknown) => {
		if (!instanceGuardFailed()) diagnostics.warn(`specdesk: could not tidy the data directory: ${error instanceof Error ? error.message : String(error)}`)
	}).finally(() => {
		runtime.fetcher.start(ready)
		// 崩潰前結果不明的 merge 照遠端 Git 確定（P0-13，23 §5 第 5 點：服務啟動時）。
		void ready.then(() => runtime.merges.recoverOnStartup(), () => {})
		// 關閉之前還在等檢查算完的 merge 接著等（D506）；結果不明的先在上面確定，兩邊用同一把鎖，順序不影響結果。
		void ready.then(() => runtime.mergeWaits.recoverOnStartup()).catch((error: unknown) => {
			if (!instanceGuardFailed()) diagnostics.warn(`specdesk: could not resume the merges that wait for their checks at startup: ${error instanceof Error ? error.message : String(error)}`)
		})
		// 崩潰前結果不明的分支合併也一樣（P0-14，23 §5.1〔推得：D183〕）。
		void ready.then(() => runtime.branchMerges.recoverOnStartup(), () => {})
		// 證明和抽樣的結果只在記憶體，開啟中的變更集重新排隊算（D499）。
		void ready.then(() => runtime.claims.recoverOnStartup()).catch((error: unknown) => {
			if (!instanceGuardFailed()) diagnostics.warn(`specdesk: could not queue the checks of the open change sets at startup: ${error instanceof Error ? error.message : String(error)}`)
		})
		// Review 的定期自動歸檔（P1-11，D99：每天一次，在離峰時段）。
		runtime.reviewArchiver.start(ready)
	})
	// 後登記的先執行：等檢查的 merge 先知道伺服器要關了（留著，重啟後接著等），之後才停掉檢查的 worker。
	onServerStopping('the project runtime', () => beginCloseServerRuntime())
	onServerShutdown('the project runtime', () => closeServerRuntime({ limitMs: RUNTIME_CLOSE_LIMIT_MS }))
})
