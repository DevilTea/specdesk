import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { PersistenceError } from './errors'

/**
 * 儲存引擎在服務資料目錄裡的狀態目錄（D115）：交易日誌放這裡，不放在 Workspace 裡，也不放在 `.git`
 * 底下。鎖是程序內的應用層鎖（D134），沒有鎖檔。
 *
 * 內部配置（不是對外契約；資料目錄只對外承諾「一個要持久化的目錄」，見 25 §1）：
 *
 * ```text
 * <資料目錄>/storage/<key>/
 * ├── worktree.json          # 這個狀態目錄屬於哪個 worktree 和 Workspace 路徑
 * └── transactions/<uuid>/   # 進行中的跨資源交易：journal.json、staged/、backup/、COMMITTED
 * ```
 *
 * `<key>` 由 worktree 根目錄的實際路徑和 Workspace 路徑推導，同一個 worktree 每次開啟都對到同一個目錄，
 * 崩潰後重新開啟才找得到日誌；不同的 worktree（例如同一個專案的不同變更集）各自一個目錄，互不影響。
 * 資料目錄由呼叫端決定：目前單一 Workspace 的 server 傳 `SPECDESK_HOME`，P0-08 改成傳專案的子目錄。
 */
export const STORAGE_STATE_ROOT = 'storage'
export const STATE_OWNER_FILENAME = 'worktree.json'
export const TRANSACTIONS_DIRECTORY = 'transactions'

/** 一個 worktree 的狀態目錄身分。 */
export type StorageStatePlacement = Readonly<{
	/** worktree 根目錄的實際路徑。 */
	worktreeRoot: string
	/** Workspace 相對於 worktree 根目錄的路徑，以 `/` 分隔；`''` 表示 worktree 根目錄本身。 */
	workspacePath: string
	/** Workspace 根目錄的絕對路徑。 */
	workspaceRoot: string
	/** 這個 worktree 的狀態目錄。 */
	stateDirectory: string
}>

/** 狀態目錄名稱：worktree 實際路徑和 Workspace 路徑的 sha256，取前 32 個十六進位字元。 */
export function storageStateKey(realWorktreeRoot: string, workspacePath: string): string {
	return createHash('sha256').update('specdesk-storage-state\0').update(realWorktreeRoot).update('\0').update(workspacePath).digest('hex').slice(0, 32)
}

/**
 * 算出一個 worktree 的狀態目錄並檢查位置。worktree 根目錄必須存在；資料目錄可以還不存在。
 *
 * 拒絕（`persistence.state_directory_rejected`），照 D115 的字面：
 * - Workspace 路徑不是安全的相對路徑；
 * - 狀態目錄在 Workspace 裡（日誌會被 commit）；
 * - 狀態目錄的任何一層是 `.git`。
 *
 * 資料目錄可以包含 worktree（25 §1：clone 和變更集的 worktree 都在資料目錄裡）。D115 沒有禁止狀態目錄
 * 在 worktree 裡、Workspace 外（目前單一 Workspace 的本機模式，`SPECDESK_HOME` 可能在 repo 裡），變更集
 * 也只包含 Workspace 裡的變更（23 §3），所以這裡不多加限制。
 */
export function resolveStorageStatePlacement(input: Readonly<{ worktreeRoot: string; workspacePath: string; dataDirectory: string }>): StorageStatePlacement {
	const workspacePath = normalizeWorkspacePath(input.workspacePath)
	let worktreeRoot: string
	try { worktreeRoot = realpathSync.native(resolve(input.worktreeRoot)) }
	catch (cause) {
		throw new PersistenceError('persistence.state_directory_rejected', `Worktree root does not exist: ${resolve(input.worktreeRoot)}`, { cause })
	}
	const dataDirectory = realFuturePath(resolve(input.dataDirectory))
	const stateDirectory = join(dataDirectory, STORAGE_STATE_ROOT, storageStateKey(worktreeRoot, workspacePath))
	const workspaceRoot = workspacePath === '' ? worktreeRoot : join(worktreeRoot, ...workspacePath.split('/'))
	if (isSameOrInside(workspaceRoot, stateDirectory))
		throw new PersistenceError('persistence.state_directory_rejected', `The storage state directory ${stateDirectory} is inside the Workspace ${workspaceRoot}; journals must stay out of the Workspace so they are never committed (D115).`)
	if (stateDirectory.split(sep).includes('.git'))
		throw new PersistenceError('persistence.state_directory_rejected', `The storage state directory ${stateDirectory} is under a .git directory (D115).`)
	return Object.freeze({ worktreeRoot, workspacePath, workspaceRoot, stateDirectory })
}

function normalizeWorkspacePath(path: string): string {
	if (typeof path !== 'string' || path.includes('\\') || path.includes('\0') || isAbsolute(path))
		throw new PersistenceError('persistence.state_directory_rejected', 'Workspace path must be a relative path inside the worktree.')
	if (path === '' || path === '.') return ''
	const segments = path.split('/').filter((segment, index, all) => !(segment === '' && index === all.length - 1))
	if (segments.some(segment => segment === '' || segment === '.' || segment === '..' || segment === '.git'))
		throw new PersistenceError('persistence.state_directory_rejected', `Workspace path ${path} is not a safe relative path inside the worktree.`)
	return segments.join('/')
}

/** `path` 等於 `directory` 或在它裡面；兩者都是正規化的絕對路徑。 */
export function isSameOrInside(directory: string, path: string): boolean {
	const rel = relative(directory, path)
	return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** 路徑的實際位置：存在的最近祖先用 realpath 解析，再接上還不存在的部分。 */
function realFuturePath(path: string): string {
	const missing: string[] = []
	let current = path
	for (;;) {
		try {
			return join(realpathSync.native(current), ...missing.reverse())
		}
		catch {
			const parent = dirname(current)
			if (parent === current) return path
			missing.push(basename(current))
			current = parent
		}
	}
}
