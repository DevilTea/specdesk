import { isUuidV7 } from '../../domain/uuid-v7'
import { isJsonObject, type JsonObject } from '../../domain/validation'
import { buildDerivedIndex, type ValidationDiagnostic, type WorkspaceIndexConfig } from './index'
import type { SnapshotEntry, WorkspaceSnapshot } from './snapshot'
import { validateDerivedIndex } from './validate'

/**
 * 只看幾個資源的驗證（P1-04；24 §1：批次寫入成功時，其他檢查結果附在回應的診斷裡）。回傳和這些檔案有關的診斷：它們自己的
 * schema、它們持有的引用（照目前的狀態解析：目標存在、種類、已軟刪除，D110、D257）、決策表，以及牽涉到它們的節點 ID 的重複
 * （D255）。
 *
 * 不建整個 Workspace 的索引：只讀這些檔案、有內嵌節點的集合（`embeds`，目前是 Feature 和 Contract，內嵌節點只能從檔案內容找到）
 * 的全部檔案，以及引用的目標裡是資源檔的那些（照檔名找，不讀其他檔案）。這和寫入時的內容檢查（`collections.ts` 的種類解析）讀的
 * 範圍相同；Story、Scenario 和 Asset 不讀。不做的檢查：不符合版面的檔案、Asset 的一致性、和目標分支比對節點 ID（那些在
 * `validate` 和 merge 時做）。引用 Asset 的資源出現時（P1-09 起），要把被引用的 Asset 加進讀取的範圍。
 */
export async function validateResources(snapshot: WorkspaceSnapshot, config: WorkspaceIndexConfig, files: readonly string[]): Promise<readonly ValidationDiagnostic[]> {
	if (files.length === 0) return []
	const listings = new Map<string, readonly SnapshotEntry[]>()
	for (const contributor of config.contributors) listings.set(contributor.directory, await snapshot.list(contributor.directory))
	const resourceFile = (directory: string, id: string) => `${directory}/${id}.json`
	const included = new Set(files)
	for (const contributor of config.contributors) {
		if (!contributor.embeds) continue
		for (const entry of listings.get(contributor.directory)!) included.add(entry.path)
	}
	// 讀到的內容留著，建索引時不再讀一次。
	const cache = new Map<string, Uint8Array>()
	const read = async (paths: readonly string[]) => {
		const missing = paths.filter(path => !cache.has(path))
		for (const [path, bytes] of await snapshot.read(missing)) cache.set(path, bytes)
		return new Map(paths.flatMap(path => cache.has(path) ? [[path, cache.get(path)!] as const] : []))
	}
	// 這些檔案持有的引用的目標：是某個集合的資源檔時加進來（照檔名，不讀內容）。
	const contents = await read(files)
	for (const file of files) {
		const contributor = config.contributors.find(item => file.startsWith(`${item.directory}/`))
		const bytes = contents.get(file)
		const id = file.slice(file.lastIndexOf('/') + 1, -'.json'.length)
		if (!contributor || !bytes) continue
		let value: unknown
		try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
		catch { continue }
		if (!isJsonObject(value)) continue
		const { id: _id, deleted, ...data } = value
		void _id
		const extracted = contributor.extract({ kind: contributor.kind, id, deleted: deleted === true, data: data as JsonObject, file })
		for (const reference of extracted.references) {
			if (!isUuidV7(reference.target)) continue
			for (const [directory, entries] of listings) {
				const path = resourceFile(directory, reference.target)
				if (entries.some(entry => entry.path === path)) included.add(path)
			}
		}
	}
	const focused: WorkspaceSnapshot = Object.freeze({
		list: async (directory: string) => (listings.get(directory) ?? await snapshot.list(directory)).filter(entry => included.has(entry.path)),
		read: (paths: readonly string[]) => read(paths.filter(path => included.has(path))),
		digests: (paths: readonly string[]) => snapshot.digests(paths.filter(path => included.has(path))),
	})
	const index = await buildDerivedIndex(focused, config)
	const written = new Set(files)
	const nodes = new Set([...index.nodes.values()].flat().filter(node => written.has(node.file)).map(node => node.id))
	return (await validateDerivedIndex(index)).filter(item => (item.file !== undefined && written.has(item.file)) || (item.code === 'validation.duplicate_id' && item.node !== undefined && nodes.has(item.node)))
}
