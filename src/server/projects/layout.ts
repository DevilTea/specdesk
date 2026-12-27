import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/**
 * 資料目錄裡每個專案的子目錄（29 §1：「一份 clone 和各變更集的 worktree → 資料目錄底下，每個專案一個子目錄」；
 * 25 §2；D115）。內部配置，不是對外契約（25 §2 只承諾「一個要持久化的資料目錄」）：
 *
 * ```text
 * $SPECDESK_HOME/
 * ├── instance.lock, instance.json    # 實例守衛（src/platform/instance-guard/）
 * ├── specdesk.sqlite                 # 平台資料庫（SQLite 時）
 * └── projects/<projectId>/
 *     ├── clone/                      # 專案的 clone（P0-09 的 G0 建立）
 *     ├── worktrees/<changeSetId>/    # 變更集的 worktree（P0-11）
 *     ├── salvage/                    # 搬開保留的舊 worktree（23 §6）
 *     ├── rebuilding/                 # 進行中的重建的紀錄（`rebuild-journal.ts`），做完就刪掉
 *     └── storage/<key>/              # 儲存引擎的狀態目錄（交易日誌），每個 worktree 一個
 * ```
 *
 * 儲存引擎的 `dataDirectory` 就是專案目錄本身，引擎在底下建立 `storage/<key>/`（`state-directory.ts`）。
 * 專案刪除時（29 §7，P0-06）整個 `projects/<projectId>/` 刪掉，Git 認證另外從資料庫刪除。
 */
export const PROJECTS_DIRECTORY = 'projects'

export type ProjectDataLayout = Readonly<{
	projectId: string
	/** `projects/<projectId>/`，也是儲存引擎的 `dataDirectory`。 */
	root: string
	/** 專案的 clone（P0-09）。 */
	clone: string
	/** 變更集 worktree 的上層目錄（P0-11）。 */
	worktrees: string
}>

/**
 * 專案 ID 必須能直接當作一層目錄名稱：小寫英數字和 `-`，開頭是英數字，最多 64 個字元。P0-06 的專案 ID
 * （應用程式配發的 UUIDv7，`connection.ts` 的主鍵慣例）符合這個格式。
 */
const PROJECT_ID = /^[0-9a-z][0-9a-z-]{0,63}$/u

export function isValidProjectId(projectId: string): boolean {
	return PROJECT_ID.test(projectId)
}

/**
 * 路徑在哪個專案的 clone 裡（`projects/<id>/clone/...`）；不在任何專案的 clone 裡時回傳 undefined。測試用它找出
 * clone 裡的 Workspace 屬於哪個專案。兩個路徑都要是實際路徑。
 */
export function projectIdOfClonePath(realDataDirectory: string, realPath: string): string | undefined {
	const parts = relative(join(realDataDirectory, PROJECTS_DIRECTORY), realPath).split(sep)
	if (parts.length < 2 || parts[0] === '..' || isAbsolute(parts[0]!) || parts[1] !== 'clone' || !isValidProjectId(parts[0]!)) return undefined
	return parts[0]
}

export function projectDataLayout(dataDirectory: string, projectId: string): ProjectDataLayout {
	if (!isValidProjectId(projectId)) throw new Error(`A project ID used in the data directory must be lowercase letters, digits and dashes (got ${JSON.stringify(projectId)}).`)
	const root = join(resolve(dataDirectory), PROJECTS_DIRECTORY, projectId)
	return Object.freeze({ projectId, root, clone: join(root, 'clone'), worktrees: join(root, 'worktrees') })
}
