import { resolve, sep } from 'node:path'

import { ACCESS_PRESETS_FILENAME, ACCESS_PRESETS_RESOURCE_KEY, ACCESS_PRESETS_RESOURCE_KIND } from '../domain/access-presets/schema'
import { PersistenceError } from './errors'

/** Workspace 資料夾的預設名稱（D89）；Workspace 路徑在 G0 指定（D70），探索 Workspace 時找的就是它。 */
export const DEFAULT_WORKSPACE_DIRECTORY = '.specdesk'

/** 一個 Workspace 資源的身分：種類和 key（集合資源的 key 是它的 UUIDv7）。 */
export type VersionedResourceIdentity = Readonly<{ kind: string; key: string }>

/**
 * Workspace 裡的固定檔案在哪裡：所有依賴 Workspace 版面的路徑都經過這裡（manifest、Access presets、
 * server hold），呼叫端不自己組路徑字串。版面只有一個，{@link WORKSPACE_LAYOUT}。
 *
 * 路徑都是相對於 Workspace 根目錄、以 `/` 分隔。交易日誌和鎖不在 Workspace 裡，放在服務資料目錄
 * （D115，見 `state-directory.ts`）。集合資源（`<目錄>/<id>.json`）的目錄由建立引擎的呼叫端登記，
 * 不屬於這個固定版面。
 */
export type WorkspaceLayout = Readonly<{
	/** 版面的名稱，記在交易日誌裡；只接受同一個版面寫下的日誌。 */
	id: 'v1'
	manifestPath: string
	accessPresetsPath: string
	/**
	 * 執行中的 server 宣告自己持有這個 Workspace 的檔案（`specdesk invite create` 靠它找到 port）。它是
	 * 單一 Workspace server 的執行期檔案，不是儲存引擎的鎖；P0-08 以專案為單位的 runtime 取代它。
	 */
	serverHoldPath: string
	/** 只有一個檔案、沒有 ID 的資源（manifest 和 Access presets 檔案）。 */
	singletonFiles: readonly string[]
	/** Workspace 根目錄下的執行期檔案（server hold 的暫存檔）。 */
	metadataFilePath(filename: string): string
	/** 單檔資源的路徑對應的資源；其他路徑是 `undefined`。 */
	classifySingletonPath(path: string): VersionedResourceIdentity | undefined
}>

/** manifest 直接放在 Workspace 根目錄。 */
export const MANIFEST_PATH = 'workspace.json'
const WORKSPACE_RESOURCE: VersionedResourceIdentity = Object.freeze({ kind: 'workspace', key: 'workspace' })
const ACCESS_PRESETS_RESOURCE: VersionedResourceIdentity = Object.freeze({ kind: ACCESS_PRESETS_RESOURCE_KIND, key: ACCESS_PRESETS_RESOURCE_KEY })

/**
 * schemaVersion 1 的 Workspace 版面（D62、D112）：manifest `workspace.json` 和 Access presets 檔案
 * `access-presets.json` 直接放在 Workspace 根目錄。檔名細節屬於實作（20 §2，D153），檔案是內部格式（D54）。
 */
export const WORKSPACE_LAYOUT: WorkspaceLayout = Object.freeze({
	id: 'v1',
	manifestPath: MANIFEST_PATH,
	accessPresetsPath: ACCESS_PRESETS_FILENAME,
	serverHoldPath: '.server-hold.json',
	singletonFiles: Object.freeze([MANIFEST_PATH, ACCESS_PRESETS_FILENAME]),
	metadataFilePath(filename: string): string {
		return filename
	},
	classifySingletonPath(path: string): VersionedResourceIdentity | undefined {
		if (path === MANIFEST_PATH) return WORKSPACE_RESOURCE
		if (path === ACCESS_PRESETS_FILENAME) return ACCESS_PRESETS_RESOURCE
		return undefined
	},
})

/** 只解析已經推導好的相對路徑；在碰檔案系統之前就拒絕跳出根目錄的路徑。 */
export function resolveWorkspacePath(root: string, relativePath: string): string {
	if (typeof relativePath !== 'string' || relativePath.length === 0 || relativePath.includes('\\') || relativePath.includes('\0'))
		throw new PersistenceError('persistence.path_rejected', 'Workspace path is not a safe relative path.')
	const segments = relativePath.split('/')
	if (segments.some(segment => segment.length === 0 || segment === '.' || segment === '..'))
		throw new PersistenceError('persistence.path_rejected', 'Workspace path contains an empty or traversal segment.')
	const absoluteRoot = resolve(root)
	const absolutePath = resolve(absoluteRoot, ...segments)
	const rootPrefix = absoluteRoot.endsWith(sep) ? absoluteRoot : `${absoluteRoot}${sep}`
	if (absolutePath !== absoluteRoot && !absolutePath.startsWith(rootPrefix))
		throw new PersistenceError('persistence.path_rejected', 'Workspace path resolves outside the selected root.')
	return absolutePath
}
