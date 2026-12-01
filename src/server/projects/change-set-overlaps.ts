import type { ChangeSetRecord } from '../../platform/change-sets/store'

/**
 * 提早提示（23 §4 第 3 點〔共識：D135〕）：同一個資源也在另一個開著的變更集裡被修改時，在 merge 之前就提示。
 *
 * - **只是提示**：不擋任何寫入、同步或 merge，算不出來（例如另一個變更集的 Git 資料暫時不見）時那個變更集略過。
 * - **資源**：衝突的單位是資源（一個檔案，D176），所以比對的是 Workspace 裡的檔案路徑。
 * - **範圍**：同一個專案、同一個目標分支、開啟中的其他變更集；每個變更集改到的檔案是它自己 base 到 head 的差異
 *   （和詳細資料的 `changedPaths` 一樣）。
 * - **成本**：一個變更集的差異只看它的 base、head 兩個 commit 和 Workspace 資料夾的路徑，commit 不會變，所以用
 *   `(專案, Workspace 路徑, base, head)` 當 key 記住結果；
 *   沒有寫入、沒有同步的變更集不會重算。結果依變更集 ID 和路徑排序，同樣的狀態一定得到同樣的提示。
 */
export type ChangeSetOverlap = Readonly<{
	changeSetId: string
	title: string
	/** 兩邊都改到的 Workspace 檔案（Workspace 裡的相對路徑）。 */
	paths: readonly string[]
}>

export type OverlapFinderOptions = Readonly<{
	/** 專案裡開啟中的變更集。 */
	openChangeSets: (projectId: string) => Promise<readonly ChangeSetRecord[]>
	/** 變更集 base 到 head 改到的 Workspace 檔案（Workspace 裡的相對路徑）。 */
	changedPaths: (projectId: string, record: ChangeSetRecord) => Promise<readonly string[]>
	/** 差異還依賴什麼（例如 Workspace 資料夾的路徑），放進快取的 key。 */
	scopeOf?: (projectId: string) => Promise<string>
	/** 記住幾組 `(base, head)` 的結果；超過時整個清掉重算。 */
	cacheLimit?: number
}>

export type OverlapFinder = Readonly<{
	/** `record` 和同一個目標分支上其他開啟中的變更集都改到的檔案；`record` 不是開啟中時沒有提示。 */
	overlapsOf(projectId: string, record: ChangeSetRecord): Promise<readonly ChangeSetOverlap[]>
}>

const DEFAULT_CACHE_LIMIT = 2_000

export function createOverlapFinder(options: OverlapFinderOptions): OverlapFinder {
	const cache = new Map<string, readonly string[]>()
	const limit = options.cacheLimit ?? DEFAULT_CACHE_LIMIT

	async function pathsOf(projectId: string, record: ChangeSetRecord): Promise<readonly string[] | undefined> {
		if (record.baseCommit === record.headCommit) return []
		let key: string
		let paths: readonly string[]
		try {
			key = `${projectId}\0${await options.scopeOf?.(projectId) ?? ''}\0${record.baseCommit}\0${record.headCommit}`
			const known = cache.get(key)
			if (known) return known
			paths = [...await options.changedPaths(projectId, record)].sort()
		}
		catch { return undefined }
		if (cache.size >= limit) cache.clear()
		cache.set(key, paths)
		return paths
	}

	async function overlapsOf(projectId: string, record: ChangeSetRecord): Promise<readonly ChangeSetOverlap[]> {
		if (record.state !== 'open') return []
		const mine = await pathsOf(projectId, record)
		if (!mine || mine.length === 0) return []
		const own = new Set(mine)
		const others = (await options.openChangeSets(projectId))
			.filter(other => other.id !== record.id && other.state === 'open' && other.targetBranch === record.targetBranch)
			.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
		const found: ChangeSetOverlap[] = []
		for (const other of others) {
			const paths = (await pathsOf(projectId, other))?.filter(path => own.has(path)) ?? []
			if (paths.length > 0) found.push(Object.freeze({ changeSetId: other.id, title: other.title, paths: Object.freeze(paths) }))
		}
		return Object.freeze(found)
	}

	return Object.freeze({ overlapsOf })
}
