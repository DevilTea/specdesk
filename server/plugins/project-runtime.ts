import { resolve } from 'node:path'

import { getPlatformConfig } from '../../src/platform/config'
import { instanceGuardFailed, instanceGuardReady, recordInstanceDetails } from '../../src/platform/instance-guard'
import { currentBootId } from '../../src/persistence/boot-staleness'
import { AccessError } from '../../src/server/access/roster'
import { closeEventStreamsOnShutdown } from '../../src/server/event-stream'
import { writeUnredacted } from '../../src/server/access/redaction'
import { resolveInternalServerOrigin } from '../../src/server/internal-origin'
import { getServerNetwork } from '../../src/server/network-access'
import { closeServerRuntime, startServerRuntime } from '../../src/server/runtime'
import { exitOnStartupFailure, onServerShutdown } from '../../src/server/shutdown'
import { diagnostics } from '../../src/logging/diagnostics'

/**
 * 以專案為單位的 runtime（P0-08）：在實例守衛（`02-instance-guard.ts`）、資料庫（`03-database.ts`）和網路設定
 * （`loopback-guard.ts`）之後啟動登記表（`src/server/runtime.ts`）。
 *
 * - 過渡期：`SPECDESK_WORKSPACE_ROOT`（`specdesk dev` 交給伺服器的內部變數）選定的 Workspace 當作唯一的專案
 *   （`src/server/projects/transitional.ts`，P0-09 移除）。Workspace 的版面和 Git 在實例守衛之前檢查
 *   （`01-transitional-workspace.ts`）。
 * - 過渡專案在啟動時就打開：實例守衛完成後先 `recover()`，再開名冊、印出第一次的登入連結。打不開時以狀態碼 2
 *   結束。
 * - 原本的 server hold（`.server-hold.json`）拿掉了：同一個資料目錄只有一個實例由實例守衛負責；CLI 需要的
 *   內部 origin 記在實例守衛的 `instance.json`。
 */
export default defineNitroPlugin(() => {
	if (import.meta.prerender) return
	const configuredRoot = process.env.SPECDESK_WORKSPACE_ROOT
	// Workspace 的版面和 Git 已經在 `01-transitional-workspace.ts` 檢查過。
	const workspaceRoot = configuredRoot ? resolve(configuredRoot) : undefined
	const origin = resolveInternalServerOrigin()
	recordInstanceDetails({ origin })
	// 開機識別讓 `specdesk invite create` 不相信上一次開機留下、pid 剛好被重複使用的 `instance.json`。
	void currentBootId().then((bootId) => { if (bootId) recordInstanceDetails({ bootId }) })
	const runtime = startServerRuntime({
		dataDirectory: getPlatformConfig().home,
		ready: instanceGuardReady(),
		...(workspaceRoot ? { transitionalWorkspaceRoot: workspaceRoot } : {}),
	})
	onServerShutdown('the project runtime', () => closeServerRuntime())
	// 正常關閉會等開著的連線結束才執行 `close` hook，而事件串流不會自己結束：收到訊號就關掉所有專案的串流。
	// `nuxt dev` 沒有正常關閉的流程，在那裡註冊訊號會讓 Node 的預設結束失效。
	if (!import.meta.dev) closeEventStreamsOnShutdown({ close: () => { for (const project of runtime.projects.loaded()) project.eventStreams.close() } })
	const projectId = runtime.transitionalProjectId
	if (projectId === undefined) return
	void runtime.projects.open(projectId)
		.then(async (project) => {
			const recovery = project.startupRecovery
			if (recovery.changed)
				diagnostics.info(`specdesk: recovered the storage of ${project.persistence.root}: ${recovery.rolledBack} rolled back, ${recovery.committed} committed, ${recovery.discarded} discarded, ${recovery.temporaryFilesRemoved} temporary file(s) removed.`)
			// 現在就打開（必要時建立）這個 Workspace 的名冊：不安全或不符的名冊讓伺服器停下，而不是每個請求都失敗；
			// 沒有人類 Owner 的名冊建立一位，並印出一次性的登入連結（decision 8）。
			const access = await project.access()
			const banner = await access.bootstrap([origin, ...getServerNetwork().origins.map(entry => entry.origin)])
			if (banner) writeUnredacted(banner)
			if (access.store.paths) diagnostics.info(`specdesk: access roster ${access.hint} for ${access.workspaceRoot} (${access.store.paths.file}).`)
		})
		.catch((error: unknown) => {
			// 實例守衛或資料庫啟動失敗時，`03-database.ts` 已經回報並結束。
			if (instanceGuardFailed()) return
			const message = error instanceof AccessError ? error.message : `could not open the Workspace ${workspaceRoot}: ${error instanceof Error ? error.message : String(error)}`
			exitOnStartupFailure(`specdesk: ${message}`)
		})
})
