import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import { checkGitWorkTree, gitRequiredMessage } from '../../persistence/git'
import type { ProjectLookup, ProjectRuntimeRecord } from './lookup'

/**
 * 過渡期的專案（P0-08 到 P0-09 之間）：服務還不會自己 clone（P0-09），所以 `specdesk dev --workspace <dir>`
 * 選定的 Workspace 當作唯一的專案，透過內部的環境變數 `SPECDESK_WORKSPACE_ROOT`（CLI 交給伺服器，不是持久的設定）
 * 傳進來。P0-06 起它也登記在平台資料庫的專案表格（`ProjectService.ensureTransitionalProject`，ID 和 slug 都是
 * 這裡推導的 ID），成員、職責、狀態機和封存刪除一樣套用；P0-09 移除時一併刪掉那一列。
 *
 * - 專案 ID 由 Workspace 的實際路徑推導（`local-` 加雜湊），同一個 Workspace 每次啟動都對到同一個
 *   `projects/<id>/` 子目錄，崩潰後重新啟動才找得到交易日誌。這不是一般專案的 ID 格式（UUIDv7），P0-09 之後不再使用。
 * - 主要 worktree 是 Workspace 所在 Git 工作目錄的最上層，Workspace 路徑是相對於它的路徑；這個推導原本在
 *   單一 Workspace 的 runtime 裡，現在只留在這裡。P0-09 起主要 worktree 一律是資料目錄裡的 clone，Workspace
 *   路徑由 G0 指定，這個檔案、`SPECDESK_WORKSPACE_ROOT` 和這裡的 Git 推導一起移除。
 */
export type TransitionalProject = Readonly<{
	projectId: string
	/** 選定的 Workspace 根目錄（實際路徑）。 */
	workspaceRoot: string
	lookup: ProjectLookup
}>

export function transitionalProjectId(workspaceRoot: string): string {
	const digest = createHash('sha256').update('specdesk-transitional-project\0').update(realOrResolved(workspaceRoot)).digest('hex')
	return `local-${digest.slice(0, 24)}`
}

/**
 * 選定的 Workspace 當作唯一的專案。Git 工作目錄在第一次查詢時才推導（伺服器的 plugin 在那之前已經檢查過
 * Git），推導失敗時查詢以錯誤 reject。
 */
export function transitionalProject(workspaceRoot: string): TransitionalProject {
	const root = realOrResolved(resolve(workspaceRoot))
	const projectId = transitionalProjectId(root)
	let record: ProjectRuntimeRecord | undefined
	return Object.freeze({
		projectId,
		workspaceRoot: root,
		lookup: Object.freeze({
			async find(id: string) {
				if (id !== projectId) return undefined
				record ??= Object.freeze({ id: projectId, mainWorktree: mainWorktreeOf(root) })
				return record
			},
		}),
	})
}

function mainWorktreeOf(workspaceRoot: string): ProjectRuntimeRecord['mainWorktree'] {
	const git = checkGitWorkTree(workspaceRoot)
	if (!git.ok) throw new Error(`specdesk: ${gitRequiredMessage(git.message)}`)
	const worktreeRoot = realOrResolved(git.toplevel)
	const workspacePath = relative(worktreeRoot, workspaceRoot).split(sep).join('/')
	if (workspacePath === '..' || workspacePath.startsWith('../') || isAbsolute(workspacePath))
		throw new Error(`specdesk: the selected Workspace ${workspaceRoot} is not inside its Git work tree ${worktreeRoot}.`)
	return Object.freeze({ root: worktreeRoot, workspacePath })
}

function realOrResolved(path: string): string {
	try { return realpathSync.native(path) }
	catch { return resolve(path) }
}
