import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { lstat, readdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { removeLeftoverGitSessions } from '../../platform/git/isolated-git'
import { PROJECTS_DIRECTORY } from './layout'

/**
 * 伺服器啟動時處理資料目錄裡留下來的東西（P0-09）。實例守衛完成之後才呼叫：這時沒有任何 git 操作在進行。
 *
 * - {@link removeStartupLeftovers} 刪掉崩潰留下、一定沒有用的暫存：隔離 git 的 session 目錄（可能還有私鑰，
 *   `<SPECDESK_HOME>/tmp/specdesk-*`）和沒有完成的 clone（`projects/<id>/clone.partial-*`）。只刪名稱符合、而且在
 *   這個程序啟動之前建立的項目。
 * - {@link transitionalLeftovers} 只列出、不刪：P0-08 過渡期留下的 `projects/local-*`，以及以前的檔案名冊
 *   （`workspaces/<雜湊>/access.json`）。名冊在 P0-18 拿掉了，伺服器不再讀寫它們；裡面可能有舊 token 的雜湊，
 *   由人決定什麼時候刪。
 */
export async function removeStartupLeftovers(dataDirectory: string, before: number): Promise<Readonly<{ sessions: number; partialClones: number }>> {
	const sessions = await removeLeftoverGitSessions(dataDirectory, before)
	let partialClones = 0
	for (const project of await entries(join(dataDirectory, PROJECTS_DIRECTORY))) {
		for (const entry of await entries(join(dataDirectory, PROJECTS_DIRECTORY, project))) {
			if (!entry.startsWith('clone.partial-')) continue
			// 這個程序啟動之後才開始的 clone 不動。
			try { if ((await lstat(join(dataDirectory, PROJECTS_DIRECTORY, project, entry))).mtimeMs >= before) continue }
			catch { continue }
			await rm(join(dataDirectory, PROJECTS_DIRECTORY, project, entry), { recursive: true, force: true, maxRetries: 3 })
			partialClones += 1
		}
	}
	return { sessions, partialClones }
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
