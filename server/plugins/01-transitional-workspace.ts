import { resolve } from 'node:path'

import { checkGitWorkTree, gitRequiredMessage } from '../../src/persistence/git'
import { checkWorkspaceSelection } from '../../src/persistence/workspace-selection'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../../src/product/workspace-schema'
import { diagnostics } from '../../src/logging/diagnostics'

/**
 * 過渡期的 Workspace 檢查（P0-08，P0-09 移除）：`SPECDESK_WORKSPACE_ROOT`（`specdesk dev` 交給伺服器的內部
 * 變數）選定的 Workspace 當作唯一的專案（`src/server/projects/transitional.ts`）。它和平台設定一樣是啟動的
 * 輸入，所以在平台設定（`01-platform-config.ts`）之後、實例守衛（`02-instance-guard.ts`）之前檢查：不合法時
 * 以狀態碼 2 結束，什麼都不碰（不建立資料目錄、不上鎖、不開資料庫、不 listen）。
 *
 * - 版面的入口檢查：只讀 manifest。
 * - 不論怎麼啟動伺服器都需要 Git（Clause 01a1ece9-97ec-736f-99a3-80b76efc800b）。
 */
export default defineNitroPlugin(() => {
	if (import.meta.prerender) return
	const configuredRoot = process.env.SPECDESK_WORKSPACE_ROOT
	if (!configuredRoot) return
	const workspaceRoot = resolve(configuredRoot)
	const selection = checkWorkspaceSelection(workspaceRoot, PRODUCT_WORKSPACE_SCHEMA_POLICY)
	if (!selection.ok) {
		diagnostics.error(`specdesk: ${selection.message}`)
		process.exit(2)
	}
	const git = checkGitWorkTree(workspaceRoot)
	if (!git.ok) {
		diagnostics.error(`specdesk: ${gitRequiredMessage(git.message)}`)
		process.exit(2)
	}
})
