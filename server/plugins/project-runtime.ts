import { getPlatformConfig } from '../../src/platform/config'
import { instanceGuardFailed, instanceGuardReady, recordInstanceDetails } from '../../src/platform/instance-guard'
import { currentBootId } from '../../src/persistence/boot-staleness'
import { closeEventStreamsOnShutdown } from '../../src/server/event-stream'
import { resolveInternalServerOrigin } from '../../src/server/internal-origin'
import { getProjectService } from '../../src/server/platform-projects'
import { removeStartupLeftovers, transitionalLeftovers } from '../../src/server/projects/leftovers'
import { closeServerRuntime, startServerRuntime } from '../../src/server/runtime'
import { onServerShutdown } from '../../src/server/shutdown'
import { diagnostics } from '../../src/logging/diagnostics'

/**
 * 以專案為單位的 runtime（P0-08）：在實例守衛（`02-instance-guard.ts`）、資料庫（`03-database.ts`）和網路設定
 * （`loopback-guard.ts`）之後啟動登記表（`src/server/runtime.ts`）。
 *
 * - 專案由 G0 建立（P0-09，`src/server/projects/setup.ts`），主要 worktree 是資料目錄裡的 clone；第一次用到時才
 *   開啟（含交易日誌的復原）。
 * - 實例守衛完成後開始定期 fetch（`src/server/projects/fetcher.ts`，23 §2 第 6 點），並照遠端 Git 確定崩潰前結果不明的 merge
 *   （`src/server/projects/merge.ts`，23 §5 第 5 點）。
 * - 還沒有依專案區分的過渡期路由（P0-18 之前；MCP 在 P0-17 改成 `/projects/<slug>/mcp`）服務 `specdesk dev --project <slug>` 指定的專案：CLI 用內部變數
 *   `SPECDESK_DEV_PROJECT` 交給伺服器（不是持久的設定）。指定的專案不存在或沒有人管理時印出提示，不擋啟動：
 *   專案可以在伺服器啟動之後才建立、完成 G0。
 * - 原本的 server hold（`.server-hold.json`）拿掉了：同一個資料目錄只有一個實例由實例守衛負責；CLI 需要的
 *   內部 origin 記在實例守衛的 `instance.json`。
 */
export default defineNitroPlugin(() => {
	if (import.meta.prerender) return
	const startedAt = Date.now()
	const devProject = process.env.SPECDESK_DEV_PROJECT?.trim() || undefined
	const origin = resolveInternalServerOrigin()
	recordInstanceDetails({ origin })
	// 開機識別讓 `specdesk account create` 等 CLI 不相信上一次開機留下、pid 剛好被重複使用的 `instance.json`。
	void currentBootId().then((bootId) => { if (bootId) recordInstanceDetails({ bootId }) })
	const ready = instanceGuardReady()
	const runtime = startServerRuntime({
		dataDirectory: getPlatformConfig().home,
		ready,
		projects: getProjectService,
		...(devProject ? { devProject } : {}),
	})
	// 實例守衛完成後（沒有其他實例、還沒有任何 git 操作）先清掉崩潰留下的暫存，再開始定期 fetch。
	void ready.then(async () => {
		const removed = await removeStartupLeftovers(runtime.dataDirectory, startedAt)
		if (removed.sessions + removed.partialClones > 0)
			diagnostics.info(`specdesk: removed ${removed.sessions} leftover Git session director${removed.sessions === 1 ? 'y' : 'ies'} and ${removed.partialClones} unfinished clone(s) from ${runtime.dataDirectory}.`)
		const leftovers = await transitionalLeftovers(runtime.dataDirectory)
		if (leftovers.length > 0)
			diagnostics.info([`specdesk: these paths were left by the single-Workspace server of earlier versions; no project uses them, and you can remove them once you no longer need them:`, ...leftovers.map(path => `  ${path}`)].join('\n'))
	}).catch((error: unknown) => {
		if (!instanceGuardFailed()) diagnostics.warn(`specdesk: could not tidy the data directory: ${error instanceof Error ? error.message : String(error)}`)
	}).finally(() => {
		runtime.fetcher.start(ready)
		// 崩潰前結果不明的 merge 照遠端 Git 確定（P0-13，23 §5 第 5 點：服務啟動時）。
		void ready.then(() => runtime.merges.recoverOnStartup(), () => {})
		// 崩潰前結果不明的分支合併也一樣（P0-14，23 §5.1〔推得：D183〕）。
		void ready.then(() => runtime.branchMerges.recoverOnStartup(), () => {})
	})
	onServerShutdown('the project runtime', () => closeServerRuntime())
	// 正常關閉會等開著的連線結束才執行 `close` hook，而事件串流不會自己結束：收到訊號就關掉所有專案的串流。
	// `nuxt dev` 沒有正常關閉的流程，在那裡註冊訊號會讓 Node 的預設結束失效。
	if (!import.meta.dev) closeEventStreamsOnShutdown({ close: () => { for (const project of runtime.projects.loaded()) project.eventStreams.close() } })
	if (devProject === undefined) return
	void ready
		.then(async () => {
			const projects = await getProjectService()
			const project = await projects.findProject(devProject)
			if (!project) {
				diagnostics.info([
					`specdesk: there is no project ${devProject} yet.`,
					'  1. Create a platform account (the first one as a platform administrator); it prints a one-time setup link:',
					'       specdesk account create <username> --admin',
					`  2. Create the project: specdesk project create ${devProject} --name <name> --admin <username>`,
					'  3. Connect its repository in the Workbench (G0): the server clones it into SPECDESK_HOME.',
				].join('\n'))
				return
			}
			if (project.phase === 'setup') diagnostics.info(`specdesk: the project ${project.slug} is not set up yet: connect its repository in the Workbench (G0).`)
			else {
				// 已經 clone 的專案現在就打開：先依交易日誌復原，再開名冊、必要時印出怎麼連結平台帳號（P0-05、P0-08）。
				// 打不開時只警告：平台上的其他專案不受影響（29 §6）。
				const context = await runtime.projects.open(project.id)
				const recovery = context.startupRecovery
				if (recovery.changed)
					diagnostics.info(`specdesk: recovered the storage of ${context.persistence.root}: ${recovery.rolledBack} rolled back, ${recovery.committed} committed, ${recovery.discarded} discarded, ${recovery.temporaryFilesRemoved} temporary file(s) removed.`)
				const access = await context.access()
				const notice = await access.startupNotice()
				if (notice) diagnostics.info(notice.join('\n'))
				if (access.store.paths) diagnostics.info(`specdesk: access roster ${access.hint} for ${access.workspaceRoot} (${access.store.paths.file}).`)
			}
			if (project.unmanaged) {
				diagnostics.info([
					`specdesk: the project ${project.slug} has no active project administrator, so nobody can manage its members, roles or repository.`,
					'  A platform administrator assigns one (the account signs in to the Workbench as a member of the project):',
					`       specdesk project admin add ${project.slug} <username>`,
				].join('\n'))
			}
		})
		.catch((error: unknown) => {
			// 實例守衛或資料庫啟動失敗時，`03-database.ts` 已經回報並結束。
			if (instanceGuardFailed()) return
			diagnostics.warn(`specdesk: could not read the project ${devProject}: ${error instanceof Error ? error.message : String(error)}`)
		})
})
