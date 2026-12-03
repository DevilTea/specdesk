import { isUuidV7 } from '../../domain/uuid-v7'
import { isJsonObject, jsonNestingExceeds, type JsonObject } from '../../domain/validation'
import { ASSET_CONTENT_FILENAME, ASSET_DIRECTORY, ASSET_METADATA_FILENAME, ASSET_RESOURCE_KIND } from '../../persistence/assets'
import { buildDerivedIndex, DerivedIndex, MAX_RESOURCE_BYTES, MAX_SNAPSHOT_ASSET_BYTES, MAX_SNAPSHOT_JSON_BYTES, MAX_ASSET_CONTENT_BYTES, type IndexContributor, type IndexedNode, type ValidationDiagnostic, type WorkspaceIndexConfig } from './index'
import type { SnapshotEntry, WorkspaceSnapshot } from './snapshot'
import { validateDerivedIndex } from './validate'

/**
 * 只看幾個資源的驗證（P1-04；24 §1：批次寫入成功時，其他檢查結果附在回應的診斷裡）。結果等於整個 Workspace 的驗證篩選到這些
 * 檔案（測試比對）：它們自己的 schema、它們持有的引用（照目前的狀態解析：目標存在、種類、已軟刪除，D110、D257）、決策表、
 * 牽涉到它們的節點 ID 的重複（D255，包括和其他資源、Asset、內嵌節點重複），以及沒有檔案的 `validation.too_large`。
 *
 * 不建整個 Workspace 的索引：
 * - 這些檔案和它們引用的資源檔照常讀、解析；
 * - 其他資源和 Asset 只看檔名和資料夾名稱（`list`，不讀內容）；
 * - 內嵌節點（Rule、Clause）只能從檔案內容找到，每個有內嵌節點的檔案解析一次就依內容戳記（`SnapshotEntry.stamp`：Git 的 blob
 *   OID、worktree 的大小、修改時間、ctime 和 inode）快取節點，之後的寫入只重讀改過的檔案。ctime 不能用 utimes 設回去，所以同樣
 *   大小、修改時間被設回原值的改寫也不會拿到舊的節點。
 * - 寫到的資源所在的集合標了 `checksReferrers`（它的檢查要讀引用方，例如 Lifecycle 的條件事件要有 condition 錨點，P1-18）時，
 *   有內嵌節點的檔案裡引用它的也一起讀進索引；快取同時記下每個檔案引用的目標，所以不必多讀。
 *
 * 不做的檢查：不符合版面的檔案、Asset 的一致性、和目標分支比對節點 ID（那些在 `validate` 和 merge 時做）。`too_large` 照列出的
 * 大小估算（Asset 的內容只看列出的大小）。
 */

type CachedFile = Readonly<{ deleted: boolean; nodes: readonly Readonly<{ id: string; kind: string; deleted: boolean; pointer: string }>[]; targets: readonly string[] }> | null

/** 有內嵌節點的檔案：路徑和內容戳記 → 解析出來的節點和引用的目標（讀不懂的是 `null`）。只放在記憶體，數量有上限。 */
const embeddedCache = new Map<string, CachedFile>()
const EMBEDDED_CACHE_LIMIT = 50_000

/** 測試用：清掉內嵌節點的快取。 */
export function clearFocusedCache(): void {
	embeddedCache.clear()
}

function remember(key: string, value: CachedFile): void {
	embeddedCache.delete(key)
	embeddedCache.set(key, value)
	while (embeddedCache.size > EMBEDDED_CACHE_LIMIT) embeddedCache.delete(embeddedCache.keys().next().value!)
}

function decode(bytes: Uint8Array, id: string): Readonly<{ deleted: boolean; data: JsonObject }> | undefined {
	let text: string
	try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
	catch { return undefined }
	if (jsonNestingExceeds(text)) return undefined
	let value: unknown
	try { value = JSON.parse(text) }
	catch { return undefined }
	if (!isJsonObject(value) || value.id !== id || (Object.hasOwn(value, 'deleted') && value.deleted !== true)) return undefined
	const { id: _id, deleted: _deleted, ...data } = value
	void _id
	void _deleted
	return { deleted: value.deleted === true, data: data as JsonObject }
}

const resourceId = (entry: SnapshotEntry, directory: string): string | undefined => {
	const name = entry.path.slice(directory.length + 1)
	if (!entry.regular || name.includes('/') || !name.endsWith('.json')) return undefined
	const id = name.slice(0, -'.json'.length)
	return isUuidV7(id) ? id : undefined
}

export async function validateResources(source: WorkspaceSnapshot, config: WorkspaceIndexConfig, files: readonly string[]): Promise<readonly ValidationDiagnostic[]> {
	if (files.length === 0) return []
	// 每個資料夾只列一次（建索引時會再列一次集合目錄）。
	const listed = new Map<string, Promise<readonly SnapshotEntry[]>>()
	const snapshot: WorkspaceSnapshot = Object.freeze({
		...source,
		list: (directory: string) => {
			let found = listed.get(directory)
			if (!found) listed.set(directory, found = source.list(directory))
			return found
		},
	})
	const maxResource = config.limits?.resourceBytes ?? MAX_RESOURCE_BYTES
	const listings = new Map<IndexContributor, readonly SnapshotEntry[]>()
	for (const contributor of config.contributors) listings.set(contributor, await snapshot.list(contributor.directory))
	const assets = await snapshot.list(ASSET_DIRECTORY)
	const written = new Set(files)

	// 這些檔案持有的引用的目標裡是資源檔的：照檔名找，一起讀（要知道種類和是否已軟刪除）。
	const included = new Set(files)
	const writtenContents = await snapshot.read(files)
	// 寫到的資源裡，檢查要讀引用方的（`checksReferrers`）。
	const watched = new Set<string>()
	for (const file of files) {
		const contributor = config.contributors.find(item => file.startsWith(`${item.directory}/`))
		const bytes = writtenContents.get(file)
		const id = file.slice(file.lastIndexOf('/') + 1, -'.json'.length)
		const decoded = contributor && bytes ? decode(bytes, id) : undefined
		if (!contributor || !decoded) continue
		if (contributor.checksReferrers === true) watched.add(id)
		for (const reference of contributor.extract({ kind: contributor.kind, id, deleted: decoded.deleted, data: decoded.data, file }).references) {
			for (const [other, entries] of listings) {
				const path = `${other.directory}/${reference.target}.json`
				if (entries.some(entry => entry.path === path)) included.add(path)
			}
		}
	}

	// 有內嵌節點的其他檔案：照戳記快取（沒有快取的才讀），記下內嵌節點和引用的目標。
	const embedded = new Map<string, CachedFile>()
	for (const [contributor, entries] of listings) {
		if (!contributor.embeds) continue
		const stale: { entry: SnapshotEntry; id: string; key: string }[] = []
		for (const entry of entries) {
			const id = resourceId(entry, contributor.directory)
			if (id === undefined || included.has(entry.path) || (entry.size ?? 0) > maxResource) continue
			const key = `${entry.path}\0${entry.stamp ?? ''}`
			if (entry.stamp !== undefined && embeddedCache.has(key)) embedded.set(entry.path, embeddedCache.get(key)!)
			else stale.push({ entry, id, key })
		}
		for (let start = 0; start < stale.length; start += 500) {
			const batch = stale.slice(start, start + 500)
			const contents = await snapshot.read(batch.map(item => item.entry.path))
			for (const { entry, id, key } of batch) {
				const bytes = contents.get(entry.path)
				const decoded = bytes ? decode(bytes, id) : undefined
				const extracted = decoded ? contributor.extract({ kind: contributor.kind, id, deleted: decoded.deleted, data: decoded.data, file: entry.path }) : undefined
				const parsed: CachedFile = decoded && extracted ? { deleted: decoded.deleted, nodes: extracted.nodes, targets: [...new Set(extracted.references.map(reference => reference.target))] } : null
				if (entry.stamp !== undefined) remember(key, parsed)
				embedded.set(entry.path, parsed)
			}
		}
	}
	// 引用寫到的 `checksReferrers` 資源的檔案一起讀進索引（例如錨定在寫到的 Lifecycle 上的 Rule、Clause）。
	if (watched.size > 0) {
		for (const [path, parsed] of embedded) {
			if (parsed?.targets.some(target => watched.has(target))) included.add(path)
		}
	}
	const focused: WorkspaceSnapshot = Object.freeze({
		list: async (directory: string) => (await snapshot.list(directory)).filter(entry => included.has(entry.path)),
		read: (paths: readonly string[]) => snapshot.read(paths.filter(path => included.has(path))),
		digests: (paths: readonly string[], maxBytes: number) => snapshot.digests(paths.filter(path => included.has(path)), maxBytes),
	})
	// 不符合版面的檔案不在這裡檢查（`layoutRoots` 不列，省掉整個語意資料夾的走訪）。
	const core = await buildDerivedIndex(focused, { ...config, layoutRoots: [] })

	// 其他節點：資源和 Asset 照名稱，內嵌節點用上面解析的結果。
	const extra: IndexedNode[] = []
	let jsonBytes = 0
	let assetBytes = 0
	for (const [contributor, entries] of listings) {
		for (const entry of entries) {
			const id = resourceId(entry, contributor.directory)
			if (id === undefined) continue
			if ((entry.size ?? 0) <= maxResource) jsonBytes += entry.size ?? 0
			if (included.has(entry.path)) continue
			extra.push({ id, kind: contributor.kind, deleted: false, file: entry.path, pointer: '', embedded: false })
			if (embedded.has(entry.path)) addEmbedded(extra, embedded.get(entry.path)!, entry.path, id)
		}
	}
	// 每個有 asset.json 或內容檔的 `assets/<UUIDv7>/` 是一個節點（和整個索引相同）。
	const assetIds = new Set<string>()
	for (const entry of assets) {
		const [, id, name, ...rest] = entry.path.split('/')
		if (!entry.regular || !id || !isUuidV7(id) || rest.length > 0 || (name !== ASSET_METADATA_FILENAME && name !== ASSET_CONTENT_FILENAME)) continue
		assetIds.add(id)
		if (name === ASSET_METADATA_FILENAME) {
			if ((entry.size ?? 0) <= maxResource) jsonBytes += entry.size ?? 0
		}
		else if ((entry.size ?? 0) <= MAX_ASSET_CONTENT_BYTES) assetBytes += entry.size ?? 0
	}
	for (const id of assetIds) extra.push({ id, kind: ASSET_RESOURCE_KIND, deleted: false, file: `${ASSET_DIRECTORY}/${id}/${ASSET_METADATA_FILENAME}`, pointer: '', embedded: false })

	const index = new DerivedIndex({ nodes: [...[...core.nodes.values()].flat(), ...extra], references: core.references, resources: core.resources, diagnostics: core.diagnostics, config: core.config })
	const nodes = new Set([...index.nodes.values()].flat().filter(node => written.has(node.file)).map(node => node.id))
	const found = (await validateDerivedIndex(index)).filter(item => (item.file !== undefined && written.has(item.file)) || (item.code === 'validation.duplicate_id' && item.node !== undefined && nodes.has(item.node)))
	if (jsonBytes > (config.limits?.snapshotBytes ?? MAX_SNAPSHOT_JSON_BYTES) || assetBytes > (config.limits?.assetBytes ?? MAX_SNAPSHOT_ASSET_BYTES))
		found.push({ level: 'error', code: 'validation.too_large', path: '/', message: 'The Workspace has more resource or Asset bytes than one validation reads, so some were not read or checked; the merge is blocked until it is smaller (21 §4).' })
	return found
}

function addEmbedded(into: IndexedNode[], parsed: CachedFile, file: string, owner: string): void {
	if (!parsed) return
	for (const node of parsed.nodes) into.push({ id: node.id, kind: node.kind, deleted: node.deleted || parsed.deleted, file, pointer: node.pointer, embedded: true, owner })
}
