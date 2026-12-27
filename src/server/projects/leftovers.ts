import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { lstat, readdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { removeLeftoverGitSessions } from '../../platform/git/isolated-git'
import { PROJECTS_DIRECTORY } from './layout'

/**
 * 伺服器啟動時處理資料目錄裡留下來的東西（P0-09）。實例守衛完成之後才呼叫：這個程序還沒有開始任何 git 操作，也沒有
 * 別的服務在用。上一個服務被 SIGKILL、馬上又啟動時（不是容器的部署），它開的 git 可能還沒結束；它正在用的鎖檔也會被當成留下來的刪掉。
 *
 * - {@link removeStartupLeftovers} 刪掉崩潰留下、一定沒有用的暫存：隔離 git 的 session 目錄（可能還有私鑰，
 *   `<SPECDESK_HOME>/tmp/specdesk-*`）和沒有完成的 clone（`projects/<id>/clone.partial-*`），以及被強制結束的
 *   git 在 clone 裡留下的鎖檔（`index.lock`、ref 的 `*.lock`；留著的話那個 worktree 的寫入和同步、那個 ref 的更新會一直失敗）。只刪名稱
 *   符合、而且在這個程序啟動之前建立的項目。
 * - {@link transitionalLeftovers} 只列出、不刪：P0-08 過渡期留下的 `projects/local-*`，以及以前的檔案名冊
 *   （`workspaces/<雜湊>/access.json`）。名冊在 P0-18 拿掉了，伺服器不再讀寫它們；裡面可能有舊 token 的雜湊，
 *   由人決定什麼時候刪。
 */
export async function removeStartupLeftovers(dataDirectory: string, before: number): Promise<Readonly<{ sessions: number; partialClones: number; gitLocks: number }>> {
	const sessions = await removeLeftoverGitSessions(dataDirectory, before)
	let partialClones = 0
	let gitLocks = 0
	for (const project of await entries(join(dataDirectory, PROJECTS_DIRECTORY))) {
		gitLocks += await removeGitLocks(join(dataDirectory, PROJECTS_DIRECTORY, project, 'clone', '.git'), before)
		for (const entry of await entries(join(dataDirectory, PROJECTS_DIRECTORY, project))) {
			if (!entry.startsWith('clone.partial-')) continue
			// 這個程序啟動之後才開始的 clone 不動。
			try { if ((await lstat(join(dataDirectory, PROJECTS_DIRECTORY, project, entry))).mtimeMs >= before) continue }
			catch { continue }
			await rm(join(dataDirectory, PROJECTS_DIRECTORY, project, entry), { recursive: true, force: true, maxRetries: 3 })
			partialClones += 1
		}
	}
	return { sessions, partialClones, gitLocks }
}

/** clone 的 `.git` 裡會有鎖檔的地方：它自己、`refs/` 底下，和每個 worktree 的管理目錄。Git 的 ref 名稱不能以 `.lock` 結尾，不會刪到 ref。 */
async function removeGitLocks(directory: string, before: number): Promise<number> {
	let removed = 0
	const visit = async (path: string, deep: boolean): Promise<void> => {
		for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
			const child = join(path, entry.name)
			if (entry.isDirectory()) {
				if (deep) await visit(child, true)
			}
			else if (entry.isFile() && entry.name.endsWith('.lock')) {
				// 刪不掉（例如擁有者不對，D215）時留著，git 的錯誤會說出是哪一個檔案。
				try {
					if ((await lstat(child)).mtimeMs >= before) continue
					await rm(child, { force: true })
					removed += 1
				}
				catch { continue }
			}
		}
	}
	await visit(directory, false)
	await visit(join(directory, 'refs'), true)
	await visit(join(directory, 'worktrees'), true)
	return removed
}

/** 以前的版本留下、可以手動刪掉的路徑。 */
export async function transitionalLeftovers(dataDirectory: string): Promise<readonly string[]> {
	const found: string[] = []
	for (const project of await entries(join(dataDirectory, PROJECTS_DIRECTORY))) {
		if (project.startsWith('local-')) found.push(join(dataDirectory, PROJECTS_DIRECTORY, project))
	}
	for (const roster of await entries(join(dataDirectory, 'workspaces'))) {
		try { if (!(await lstat(join(dataDirectory, 'workspaces', roster, 'access.json'))).isFile()) continue }
		catch { continue }
		found.push(join(dataDirectory, 'workspaces', roster))
	}
	return found
}

async function entries(directory: string): Promise<readonly string[]> {
	try { return await readdir(directory) }
	catch { return [] }
}

/**
 * 以前的檔案名冊放在 `$SPECDESK_HOME/workspaces/<Workspace 實際路徑的 sha256>/`（P0-18 拿掉了名冊）。名冊裡有舊憑證的雜湊和
 * 成員的暱稱，所以刪除專案時一併刪掉那個專案 clone 裡 Workspace 的名冊（29 §7：刪除專案就刪掉它在平台上的資料）；其他留下的
 * 名冊由 {@link transitionalLeftovers} 在啟動時列出。clone 這時已經刪掉，用還存在的上層推回同一個實際路徑。
 */
export function legacyRosterDirectory(dataDirectory: string, workspaceRoot: string): string {
	return join(dataDirectory, 'workspaces', createHash('sha256').update(realFuturePath(workspaceRoot), 'utf8').digest('hex'))
}

/** 刪掉 {@link legacyRosterDirectory}；不存在時什麼都不做。 */
export async function removeLegacyRoster(dataDirectory: string, workspaceRoot: string): Promise<void> {
	await rm(legacyRosterDirectory(dataDirectory, workspaceRoot), { recursive: true, force: true, maxRetries: 3 })
}

/** `path` 的實際路徑；不存在時用最近一個存在的上層的實際路徑，接上其餘的部分。 */
function realFuturePath(path: string): string {
	try {
		return realpathSync.native(path)
	}
	catch {
		const parent = dirname(path)
		if (parent === path) return path
		return join(realFuturePath(parent), path.slice(parent.length).replace(/^[\\/]+/u, ''))
	}
}
