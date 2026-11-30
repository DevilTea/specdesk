import { accessSync, constants, lstatSync, readdirSync, statSync, type Stats } from 'node:fs'
import { join } from 'node:path'

/**
 * 資料目錄的擁有者檢查（25 §2、D215）：git 會拒絕在擁有者不是目前使用者的 repo 裡執行（`detected dubious ownership`），
 * specdesk 不設定 `safe.directory`、不放寬這個檢查。所以伺服器啟動時先確認資料目錄和專案的 git 資料都屬於目前執行的
 * 使用者、而且讀得到，不是就拒絕啟動，並說明怎麼修正；不等到執行中 git 失敗才發現。
 *
 * 檢查的範圍（25 §2〔推得：D215〕；不逐一檢查每個物件檔）：
 * - 資料目錄本身（`SPECDESK_HOME`）。它屬於其他使用者時立刻停止，不再往下走：底下的目錄可能根本讀不到；
 * - `projects/` 和每個專案目錄；
 * - 每個 clone、其中的 `.git`、git 的中繼資料檔 `.git/HEAD` 和 `.git/config`，以及 `.git/worktrees/<名稱>` 和其中的 `HEAD`；
 * - 每個 `worktrees/` 底下的變更集 worktree 和其中的 `.git` 檔：變更集的寫入在 worktree 裡執行 git，git 一樣檢查 worktree
 *   的擁有者。
 *
 * 讀不到（權限不足）的路徑也列出來，當成同一類的問題（擁有者或權限），不當成「資料目錄不能用」。不存在的路徑不檢查
 * （資料目錄還沒建立時由伺服器建立，擁有者就是自己）。沒有使用者 ID 的平台（`process.getuid` 不存在，例如 Windows）不檢查。
 */

/** 擁有者不是目前使用者，或讀不到的一個路徑。`uid` 是擁有者（`lstat` 也失敗時是 null）。 */
export type ForeignOwnedPath = Readonly<{ path: string; uid: number | null; unreadable?: true }>

export type OwnershipCheckOptions = Readonly<{
	/** 路徑的擁有者；預設是 `stats.uid`。測試可以替換（一般使用者建立不了屬於別人的檔案）。 */
	ownerOf?: (path: string, stats: Stats) => number
}>

/** 最多列出幾個路徑（全部都要修正時，訊息不要太長）。 */
const LISTED_PATHS_MAX = 10

type Inspection = Readonly<{ exists: false }> | Readonly<{ exists: true; foreign: boolean; readable: boolean }>

/**
 * 擁有者不是 `uid`、或讀不到的路徑，依檢查的順序排列；全部符合時回傳空陣列。其他的錯誤（例如 I/O 錯誤）丟出，由呼叫端
 * 當成資料目錄不能用。
 */
export function findForeignOwnedPaths(dataDirectory: string, uid: number, options: OwnershipCheckOptions = {}): readonly ForeignOwnedPath[] {
	const found: ForeignOwnedPath[] = []
	const ownerOf = options.ownerOf ?? ((_path: string, stats: Stats) => stats.uid)

	const check = (path: string, kind: 'directory' | 'file', follow = false): Inspection => {
		let stats: Stats
		try { stats = follow ? statSync(path) : lstatSync(path) }
		catch (error) {
			const code = (error as NodeJS.ErrnoException).code
			if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false }
			if (code === 'EACCES' || code === 'EPERM') {
				found.push({ path, uid: null, unreadable: true })
				return { exists: true, foreign: true, readable: false }
			}
			throw error
		}
		const owner = ownerOf(path, stats)
		let readable = true
		try { accessSync(path, kind === 'directory' ? constants.R_OK | constants.X_OK : constants.R_OK) }
		catch (error) {
			const code = (error as NodeJS.ErrnoException).code
			if (code !== 'EACCES' && code !== 'EPERM') throw error
			readable = false
		}
		const foreign = owner !== uid
		if (foreign || !readable) found.push({ path, uid: owner, ...(readable ? {} : { unreadable: true as const }) })
		return { exists: true, foreign, readable }
	}
	/** 讀得到的目錄底下的子目錄名稱。 */
	const directories = (path: string, inspection: Inspection): string[] => {
		if (!inspection.exists || !inspection.readable) return []
		return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
	}

	// 資料目錄可以是符號連結（例如指到另一顆磁碟），看它指到的目錄。它屬於其他使用者或讀不到時，不再往下走。
	const home = check(dataDirectory, 'directory', true)
	if (home.exists && (home.foreign || !home.readable)) return found
	const projects = join(dataDirectory, 'projects')
	const projectsInspection = check(projects, 'directory')
	for (const project of directories(projects, projectsInspection)) {
		const projectDirectory = join(projects, project)
		const projectInspection = check(projectDirectory, 'directory')
		if (!projectInspection.exists || !projectInspection.readable) continue
		const clone = join(projectDirectory, 'clone')
		const cloneInspection = check(clone, 'directory')
		if (cloneInspection.exists && cloneInspection.readable) {
			const gitDirectory = join(clone, '.git')
			const gitInspection = check(gitDirectory, 'directory')
			if (gitInspection.exists && gitInspection.readable) {
				check(join(gitDirectory, 'HEAD'), 'file')
				check(join(gitDirectory, 'config'), 'file')
				const linked = join(gitDirectory, 'worktrees')
				for (const name of directories(linked, check(linked, 'directory'))) {
					const metadata = join(linked, name)
					if (check(metadata, 'directory').exists) check(join(metadata, 'HEAD'), 'file')
				}
			}
		}
		const worktrees = join(projectDirectory, 'worktrees')
		for (const worktree of directories(worktrees, check(worktrees, 'directory'))) {
			const directory = join(worktrees, worktree)
			const inspection = check(directory, 'directory')
			if (inspection.exists && inspection.readable) check(join(directory, '.git'), 'file')
		}
	}
	return found
}

/** 容器映像的服務使用者（Dockerfile）。 */
export const IMAGE_SERVICE_UID = 10001

function describePath(item: ForeignOwnedPath): string {
	if (item.uid === null) return `${item.path} (cannot be read)`
	return item.unreadable ? `${item.path} (uid ${item.uid}, cannot be read)` : `${item.path} (uid ${item.uid})`
}

/**
 * 拒絕啟動時的訊息：列出路徑和擁有者，說明怎麼修正。以 root（uid 0）執行時不建議把資料目錄改成 root 的：映像的服務使用者
 * 是 uid 10001，改用擁有資料目錄的使用者執行，chown 只建議改成映像的服務使用者。D215 不禁止以 root 執行（全新的資料目錄
 * 照樣能啟動，建立的資料屬於 root），只是不能和別人的資料目錄混用。
 */
export function describeForeignOwnedPaths(dataDirectory: string, uid: number, gid: number | undefined, found: readonly ForeignOwnedPath[]): string {
	const listed = found.slice(0, LISTED_PATHS_MAX).map(describePath).join(', ')
	const more = found.length > LISTED_PATHS_MAX ? ` and ${found.length - LISTED_PATHS_MAX} more` : ''
	const problem = `The data directory ${dataDirectory} has paths that another user owns or that cannot be read: ${listed}${more}. specdesk runs as uid ${uid}, and git refuses to work in a repository that another user owns ("detected dubious ownership"); specdesk never relaxes that check with safe.directory (D215).`
	const restore = 'Keep file owners and permissions when restoring a backup.'
	if (uid === 0) {
		const owners = [...new Set(found.flatMap(item => item.uid === null ? [] : [item.uid]))].sort((a, b) => a - b)
		const ownedBy = owners.length > 0 ? `uid ${owners.join(', ')}; ` : ''
		return `${problem} Run specdesk as the user that owns the data directory instead of root (${ownedBy}the container image runs as uid ${IMAGE_SERVICE_UID}, so drop the root user override). If the data directory does not belong to the service user yet, give it to that user first, for example chown -R ${IMAGE_SERVICE_UID}:${IMAGE_SERVICE_UID} ${dataDirectory}. ${restore}`
	}
	const owner = gid === undefined ? `${uid}` : `${uid}:${gid}`
	return `${problem} Run specdesk as the user that owns the data directory, or give the data directory to the user that runs specdesk and make it readable, for example chown -R ${owner} ${dataDirectory}. The container image always runs as uid ${IMAGE_SERVICE_UID}: keep that user. ${restore}`
}
