import { lstat, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { removeLeftoverGitSessions } from '../../platform/git/isolated-git'
import { realFuturePath } from '../access/store'
import { PROJECTS_DIRECTORY, projectIdOfClonePath } from './layout'

/**
 * 伺服器啟動時處理資料目錄裡留下來的東西（P0-09）。實例守衛完成之後才呼叫：這時沒有任何 git 操作在進行。
 *
 * - {@link removeStartupLeftovers} 刪掉崩潰留下、一定沒有用的暫存：隔離 git 的 session 目錄（可能還有私鑰，
 *   `<SPECDESK_HOME>/tmp/specdesk-*`）和沒有完成的 clone（`projects/<id>/clone.partial-*`）。只刪名稱符合、而且在
 *   這個程序啟動之前建立的項目。
 * - {@link transitionalLeftovers} 只列出、不刪：P0-08 過渡期留下的 `projects/local-*` 和不屬於任何專案 clone 的名冊
 *   （`workspaces/<雜湊>`，以前 `specdesk dev --workspace` 服務的 checkout）。這些可能是操作者想保留的資料，
 *   由人決定要不要刪。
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

/** P0-08 過渡期留下、可以手動刪掉的路徑。 */
export async function transitionalLeftovers(dataDirectory: string): Promise<readonly string[]> {
	const found: string[] = []
	for (const project of await entries(join(dataDirectory, PROJECTS_DIRECTORY))) {
		if (project.startsWith('local-')) found.push(join(dataDirectory, PROJECTS_DIRECTORY, project))
	}
	const realHome = realFuturePath(dataDirectory)
	for (const roster of await entries(join(dataDirectory, 'workspaces'))) {
		const file = join(dataDirectory, 'workspaces', roster, 'access.json')
		let workspaceRoot: unknown
		try { workspaceRoot = (JSON.parse(await readFile(file, 'utf8')) as { workspaceRoot?: unknown }).workspaceRoot }
		catch { continue }
		if (typeof workspaceRoot === 'string' && projectIdOfClonePath(realHome, workspaceRoot) === undefined) found.push(join(dataDirectory, 'workspaces', roster))
	}
	return found
}

async function entries(directory: string): Promise<readonly string[]> {
	try { return await readdir(directory) }
	catch { return [] }
}
