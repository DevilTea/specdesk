import { lstatSync, readdirSync, statSync, type Stats } from 'node:fs'
import { join } from 'node:path'

/**
 * 資料目錄的擁有者檢查（25 §2、D215）：git 會拒絕在擁有者不是目前使用者的 repo 裡執行（`detected dubious ownership`），
 * specdesk 不設定 `safe.directory`、不放寬這個檢查。所以伺服器啟動時先確認資料目錄和每個專案的 clone 都屬於目前
 * 執行的使用者，不是就拒絕啟動，並說明怎麼修正擁有者；不等到執行中 git 失敗才發現。
 *
 * 檢查的路徑（只看目錄本身的擁有者，和 git 的檢查一樣）：
 * - 資料目錄本身（`SPECDESK_HOME`）；
 * - 每個 `projects/<id>/clone` 和其中的 `.git`；
 * - 每個 `projects/<id>/worktrees/<changeSetId>`：變更集的寫入在 worktree 裡執行 git，git 一樣檢查 worktree 的擁有者
 *   〔推得：D215〕。
 *
 * 不存在的路徑不檢查（資料目錄還沒建立時由伺服器建立，擁有者就是自己）。沒有使用者 ID 的平台（`process.getuid` 不存在，
 * 例如 Windows）不檢查。
 */

/** 擁有者不是目前使用者的一個路徑。 */
export type ForeignOwnedPath = Readonly<{ path: string; uid: number }>

/** 最多列出幾個路徑（全部都要修正時，訊息不要太長）。 */
const LISTED_PATHS_MAX = 10

function ownerOf(path: string, follow: boolean): number | undefined {
	let stats: Stats
	try { stats = follow ? statSync(path) : lstatSync(path) }
	catch (error) {
		const code = (error as NodeJS.ErrnoException).code
		if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
		throw error
	}
	return stats.uid
}

function directories(path: string): string[] {
	try { return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort() }
	catch (error) {
		const code = (error as NodeJS.ErrnoException).code
		if (code === 'ENOENT' || code === 'ENOTDIR') return []
		throw error
	}
}

/**
 * 擁有者不是 `uid` 的路徑，依檢查的順序排列；全部符合時回傳空陣列。讀不到的目錄（例如權限不足）丟出錯誤，由呼叫端
 * 當成資料目錄不能用。
 */
export function findForeignOwnedPaths(dataDirectory: string, uid: number): readonly ForeignOwnedPath[] {
	const found: ForeignOwnedPath[] = []
	const check = (path: string, follow = false) => {
		const owner = ownerOf(path, follow)
		if (owner !== undefined && owner !== uid) found.push({ path, uid: owner })
	}
	// 資料目錄可以是符號連結（例如指到另一顆磁碟），看它指到的目錄。
	check(dataDirectory, true)
	const projects = join(dataDirectory, 'projects')
	for (const project of directories(projects)) {
		const clone = join(projects, project, 'clone')
		check(clone)
		check(join(clone, '.git'))
		const worktrees = join(projects, project, 'worktrees')
		for (const worktree of directories(worktrees)) check(join(worktrees, worktree))
	}
	return found
}

/** 容器映像的服務使用者（Dockerfile）。 */
export const IMAGE_SERVICE_UID = 10001

/**
 * 拒絕啟動時的訊息：列出路徑和擁有者，說明怎麼修正。以 root（uid 0）執行時不建議把資料目錄改成 root 的：root 不是
 * 要執行 specdesk 的使用者，改用擁有資料目錄的使用者執行（映像是 uid 10001），chown 只建議改成映像的服務使用者。
 */
export function describeForeignOwnedPaths(dataDirectory: string, uid: number, gid: number | undefined, found: readonly ForeignOwnedPath[]): string {
	const listed = found.slice(0, LISTED_PATHS_MAX).map(item => `${item.path} (uid ${item.uid})`).join(', ')
	const more = found.length > LISTED_PATHS_MAX ? ` and ${found.length - LISTED_PATHS_MAX} more` : ''
	const problem = `The data directory ${dataDirectory} has paths that another user owns: ${listed}${more}. specdesk runs as uid ${uid}, and git refuses to work in a repository that another user owns ("detected dubious ownership"); specdesk never relaxes that check with safe.directory (D215).`
	const restore = 'Keep file owners when restoring a backup.'
	if (uid === 0) {
		const owners = [...new Set(found.map(item => item.uid))].sort((a, b) => a - b).join(', ')
		return `${problem} specdesk must not run as root: run it as the user that owns the data directory (uid ${owners}; the container image runs as uid ${IMAGE_SERVICE_UID}, so drop the root user override). If the data directory does not belong to the service user yet, give it to that user first, for example chown -R ${IMAGE_SERVICE_UID}:${IMAGE_SERVICE_UID} ${dataDirectory}. ${restore}`
	}
	const owner = gid === undefined ? `${uid}` : `${uid}:${gid}`
	return `${problem} Run specdesk as the user that owns the data directory, or give the data directory to the user that runs specdesk, for example chown -R ${owner} ${dataDirectory}. The container image always runs as uid ${IMAGE_SERVICE_UID}: keep that user. ${restore}`
}
