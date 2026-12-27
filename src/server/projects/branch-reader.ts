import { assetDigest } from '../../domain/assets'
import { isUuidV7 } from '../../domain/uuid-v7'
import { ASSET_DIRECTORY, assetContentPath, assetMetadataPath, decodeStoredAsset, type StoredAsset } from '../../persistence/assets'
import { PersistenceError } from '../../persistence/errors'
import { decodeStoredDocument, decodeStoredResource, type ResourceCollectionDefinition, type StoredDocument, type StoredResource } from '../../persistence/file-native'
import { CHAPTERS_PATH } from '../../platform/semantic/chapters'
import { buildDerivedIndex, type DerivedIndex, type WorkspaceIndexConfig } from '../../platform/derived-index/index'
import { SnapshotReadError, type SnapshotEntry, type WorkspaceSnapshot } from '../../platform/derived-index/snapshot'
import type { ProjectActor } from '../../platform/projects/service'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../../product/workspace-collections'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import type { ChangeSetReader, ChangeSetService, ChangeSetSnapshotSource } from './change-sets'
import { SemanticViewError } from './semantic-views'
import { createSpecSourceReader, type SpecAt, type SpecSourceOptions } from './spec-source'

/**
 * 讀內容的 MCP 工具在長期分支上讀（Issue #265，owner 2026-12-17 選定的 B3 a'：讀內容的工具統一收 `at: { changeSetId } | { branch }`，
 * 讀 main 就不用先開變更集；24 §1 把工具的名稱和參數留給實作決定，D165）。
 *
 * - **來源**和交接、Workbench 的語意規格畫面相同（`spec-source.ts`，D84）：`{ branch }` 是長期分支在服務最近一次 fetch 的位置，從 Git 物件讀，
 *   誰能讀、不是長期分支時怎麼拒絕都照那裡；錯誤碼和 `get_coverage` 相同（`semantic.invalid_source`、`semantic.source_not_found`、
 *   `semantic.source_unavailable`）。`{ changeSetId }` 照舊在變更集的唯讀檢視上讀（`ChangeSetService.read`），和舊的頂層 `changeSetId`
 *   完全相同，所以兩種寫法的結果一樣。
 * - **讀到的東西和變更集裡的一樣**：集合資源和 Asset 的中繼資料用儲存引擎同一個解讀（`decodeStoredResource`、`decodeStoredAsset`），revision
 *   是檔案位元組的雜湊，所以在分支上讀到的 revision 就是同步到同一個 commit 的變更集裡的 revision，可以照樣當 `expectedRevision(s)` 寫進
 *   那個變更集（D230）。讀不懂的檔案照樣丟出 `PersistenceError`，各服務照讀變更集時的方式略過並附上診斷。
 * - 和讀變更集的差別：Git 只記一般檔案、資料夾和符號連結，不是一般檔案的項目當成不存在（引擎在變更集的 worktree 裡遇到符號連結會拒絕）；
 *   大於 Git 物件上限（`snapshot.ts`）的 Asset 內容讀不到，`get_asset` 的內容照內容不符拒絕。
 * - **git 行程數不隨檔案數成長**（#347）：讀取工具大多先拿 ID、再逐個 `read`（讀不懂的檔案才能只略過那一個），例如讀一條有公式的 Rule 要讀
 *   全部的名詞、Rule、Feature、Lifecycle 和操作。每個檔案開一個 `git cat-file` 的話，2,000 個檔案就要開一千多個行程。所以逐個讀時一次預讀
 *   同一個資料夾的一批（{@link folderReader}），解析和錯誤照舊是每個檔案各自的。
 */

/** 讀內容的工具在讀取檢視上用到的部分：在變更集的 worktree 上讀，或在長期分支的 Git 物件上讀。 */
export type ContentReader = Pick<ChangeSetReader, 'origin' | 'collection' | 'assets' | 'snapshot' | 'derivedIndex' | 'headIndex'>

/**
 * 讀取的來源：字串是變更集 ID（HTTP 路徑上的變更集，和 MCP 舊的頂層 `changeSetId`），物件是 `at`。
 */
export type ContentAt = string | SpecAt

export type BranchContentReader = Readonly<{
	/** 在長期分支（服務最近一次 fetch 的位置）上讀；`run` 在 Git session 裡執行，交出去的檢視只在 `run` 裡有效。 */
	read<T>(idOrSlug: string, branch: string, actor: ProjectActor, run: (reader: ContentReader) => Promise<T>): Promise<T>
}>

export type BranchContentReaderOptions = Omit<SpecSourceOptions, 'workspaceIndex'> & Readonly<{
	/** 衍生索引的設定；預設是產品的設定。 */
	workspaceIndex?: WorkspaceIndexConfig
	/** 登記的集合（kind → 資料夾）；預設是產品的集合。 */
	collections?: readonly ResourceCollectionDefinition[]
}>

export function createBranchContentReader(options: BranchContentReaderOptions): BranchContentReader {
	const config = options.workspaceIndex ?? PRODUCT_WORKSPACE_INDEX
	const collections = options.collections ?? PRODUCT_RESOURCE_COLLECTIONS
	const sources = createSpecSourceReader({ ...options, workspaceIndex: config }, {
		purpose: 'an MCP read',
		fail: (failure, message) => failure === 'invalid_input'
			? new SemanticViewError('semantic.invalid_source', message)
			: failure === 'source_not_found' ? new SemanticViewError('semantic.source_not_found', message) : new SemanticViewError('semantic.source_unavailable', message),
		invalidAt: 'Name the source to read with at (D84, no default): { branch } for a long-lived branch, or { changeSetId } for a change set.',
		changeSetNotOpen: changeSetId => `No open change set ${JSON.stringify(changeSetId)} in this project.`,
		notLongLived: (branch, longLived) => `${branch} is not a long-lived branch (${longLived.join(', ')}; D83, D84); read a long-lived branch with at: { branch }, or a change set with at: { changeSetId }.`,
	})
	return Object.freeze({
		async read<T>(idOrSlug: string, branch: string, actor: ProjectActor, run: (reader: ContentReader) => Promise<T>): Promise<T> {
			const projectId = await sources.begin(idOrSlug, actor)
			const source = sources.sourceOf({ branch })
			return sources.read(projectId, source, ({ snapshot, index, commit }) => run(snapshotReader(snapshot, { projectId, source, commit }, collections, async wanted => wanted === config ? index : buildDerivedIndex(snapshot, wanted))))
		},
	})
}

/** 在變更集上讀，或在長期分支上讀（{@link ContentAt}）。沒有給分支的讀取時（例如 HTTP 的路由只讀變更集），給分支是呼叫端的錯。 */
export function readContentAt<T>(changeSets: ChangeSetService, branches: (() => BranchContentReader) | undefined, idOrSlug: string, at: ContentAt, actor: ProjectActor, run: (reader: ContentReader) => Promise<T>): Promise<T> {
	if (typeof at === 'string') return changeSets.read(idOrSlug, at, actor, run)
	if ('changeSetId' in at) return changeSets.read(idOrSlug, at.changeSetId, actor, run)
	if (!branches) throw new TypeError('This service reads change sets only; reading a branch needs a branch reader.')
	return branches().read(idOrSlug, at.branch, actor, run)
}

/** 錯誤訊息裡的來源：`this change set` 或 `branch "main"`。 */
export function sourceLabel(at: ContentAt): string {
	return typeof at === 'string' || 'changeSetId' in at ? 'this change set' : `branch ${JSON.stringify(at.branch)}`
}

/** 一次預讀最多幾個位元組。每個資料夾只留最近的一批，讀完整個檢視就放掉。 */
const READ_AHEAD_BYTES = 16 * 1024 * 1024
/** 一個資料夾預讀的總量最多是它大小的幾倍。超過就是沒有照順序讀，每次預讀大多白讀，之後逐個讀。 */
const READ_AHEAD_TIMES = 2

/** 算進上限的大小。不知道大小的（物件不見時 git 不給大小）當成超過一批，單獨讀。 */
const sizeOf = ({ size }: SnapshotEntry): number => size !== undefined && Number.isFinite(size) ? size : READ_AHEAD_BYTES + 1

/**
 * 逐個讀同一個資料夾裡的檔案，實際上一批一批讀：要讀的檔案不在最近的一批裡時，從它開始照路徑往後（到底再從頭）讀到 {@link READ_AHEAD_BYTES}
 * 為止。第一次只讀那一個檔案（很多讀取只要一個），第二次、或先列過 ID（{@link FolderReader.entries}）之後才預讀。
 *
 * 結果和每個檔案各讀一次相同：快照的內容不會變；預讀的一批讀不到時（例如另一個檔案的物件壞掉）只讀要的那一個，之後這個資料夾都逐個讀，
 * 所以別的檔案壞掉不會讓這次讀取失敗。資料夾比一批大、又不照順序讀時，預讀到 {@link READ_AHEAD_TIMES} 倍就改成逐個讀。
 */
type FolderReader = Readonly<{
	/** 資料夾裡的檔案，依路徑排序。呼叫端接下來通常會逐個讀。 */
	entries(): Promise<readonly SnapshotEntry[]>
	/** 不在 {@link entries} 裡、或太大讀不到的是 `undefined`。 */
	read(path: string): Promise<Uint8Array | undefined>
}>

function folderReader(snapshot: WorkspaceSnapshot, directory: string, wanted: (path: string) => boolean): FolderReader {
	type Batch = ReadonlyMap<string, Uint8Array | undefined>
	let listing: Promise<Readonly<{ entries: readonly SnapshotEntry[]; bytes: number; positions: ReadonlyMap<string, number> }>> | undefined
	let latest: Promise<Batch> | undefined
	let ahead = false
	let broken = false
	let loaded = 0

	const list = () => listing ??= snapshot.list(directory).then((all) => {
		const entries = all.filter(entry => entry.regular && wanted(entry.path))
		return { entries, bytes: entries.reduce((sum, entry) => sum + sizeOf(entry), 0), positions: new Map(entries.map((entry, position) => [entry.path, position])) }
	})

	async function load(paths: readonly string[]): Promise<Batch> {
		const found = await snapshot.read(paths)
		return new Map(paths.map(path => [path, found.get(path)]))
	}

	async function loadFrom(entries: readonly SnapshotEntry[], total: number, position: number): Promise<Batch> {
		const path = entries[position]!.path
		if (!ahead || broken || loaded > READ_AHEAD_TIMES * total) return load([path])
		const paths = [path]
		let bytes = sizeOf(entries[position]!)
		for (let step = 1; step < entries.length; step++) {
			const entry = entries[(position + step) % entries.length]!
			const size = sizeOf(entry)
			if (bytes + size > READ_AHEAD_BYTES) break
			bytes += size
			paths.push(entry.path)
		}
		loaded += bytes
		try { return await load(paths) }
		catch (error) {
			if (!(error instanceof SnapshotReadError) || paths.length === 1) throw error
			broken = true
			return load([path])
		}
	}

	return Object.freeze({
		async entries() {
			ahead = true
			return (await list()).entries
		},
		async read(path: string) {
			const { entries, bytes, positions } = await list()
			const position = positions.get(path)
			if (position === undefined) return undefined
			// 同時讀好幾個時共用同一批；等的時候換了新的一批，就再看新的那一批。
			for (let batch = latest; batch;) {
				// 別人那一批的失敗由開始讀它的人回報，這裡自己讀。
				const files = await batch.catch(() => undefined)
				if (files?.has(path)) return files.get(path)
				if (batch === latest) break
				batch = latest
			}
			const loading = loadFrom(entries, bytes, position)
			ahead = true
			latest = loading
			return (await loading).get(path)
		},
	})
}

/**
 * 一份 Workspace 快照（Git 物件）上的唯讀檢視，介面和變更集的 {@link ContentReader} 相同。快照的內容不會變，所以 `snapshot` 不需要鎖。
 */
export function snapshotReader(snapshot: WorkspaceSnapshot, origin: ContentReader['origin'], collections: readonly ResourceCollectionDefinition[], indexOf: (config: WorkspaceIndexConfig) => Promise<DerivedIndex>): ContentReader {
	const directories = new Map(collections.map(definition => [definition.kind, definition.directory]))
	const readBytes = async (path: string) => (await snapshot.read([path])).get(path)
	// 同一次讀取裡 `collection(kind)` 會呼叫很多次，每個資料夾共用一個。
	const folders = new Map<string, FolderReader>()
	const folder = (directory: string, wanted: (path: string) => boolean) => {
		let found = folders.get(directory)
		if (!found) folders.set(directory, found = folderReader(snapshot, directory, wanted))
		return found
	}

	function collection(kind: string): ReturnType<ChangeSetSnapshotSource['collection']> {
		const directory = directories.get(kind)
		if (directory === undefined) throw new TypeError(`Unknown resource collection ${kind}.`)
		const prefix = `${directory}/`
		const { entries, read: readFile } = folder(directory, (path) => {
			const name = path.startsWith(prefix) ? path.slice(prefix.length) : ''
			return !name.includes('/') && name.endsWith('.json') && isUuidV7(name.slice(0, -'.json'.length))
		})
		const idOf = (path: string) => path.slice(prefix.length, -'.json'.length)
		const read = async (id: string): Promise<StoredResource | undefined> => {
			if (!isUuidV7(id)) throw new PersistenceError('persistence.invalid_identity', `Resource ID ${String(id)} is not a lowercase UUIDv7.`)
			const path = `${prefix}${id}.json`
			const bytes = await readFile(path)
			return bytes && decodeStoredResource(id, bytes, path)
		}
		const ids = async () => (await entries()).map(entry => idOf(entry.path))
		return Object.freeze({
			read,
			ids,
			// 一次批次讀全部的檔案（一個 `git cat-file --batch`），不是每個 ID 各讀一次。
			list: async (listOptions?: Readonly<{ includeDeleted?: boolean }>) => {
				const paths = (await entries()).map(entry => entry.path)
				const found = await snapshot.read(paths)
				const resources: StoredResource[] = []
				for (const path of paths) {
					const bytes = found.get(path)
					const resource = bytes && decodeStoredResource(idOf(path), bytes, path)
					if (resource && (listOptions?.includeDeleted === true || !resource.deleted)) resources.push(resource)
				}
				return resources
			},
			// Git 的 blob OID：同樣的內容一定是同一個戳記（名稱空間的快取照它，`names.ts`）。
			stamps: async () => new Map((await entries()).flatMap(entry => entry.stamp === undefined ? [] : [[idOf(entry.path), entry.stamp] as const])),
		})
	}

	async function assetIds(): Promise<readonly string[]> {
		const ids = new Set<string>()
		for (const entry of await snapshot.list(ASSET_DIRECTORY)) {
			const segment = entry.path.split('/')[1]
			if (segment !== undefined && entry.path.split('/').length > 2 && isUuidV7(segment)) ids.add(segment)
		}
		return [...ids].sort()
	}

	const assetMetadata = folder(ASSET_DIRECTORY, path => isUuidV7(path.split('/')[1]) && path === assetMetadataPath(path.split('/')[1]!))

	async function readAsset(id: string): Promise<StoredAsset | undefined> {
		const path = assetMetadataPath(id)
		const bytes = await assetMetadata.read(path)
		return bytes && decodeStoredAsset(id, bytes, path)
	}

	/** 章的清單（D460）：讀不懂時是 `undefined`，由 validate 報。 */
	async function chapters(): Promise<StoredDocument | undefined> {
		const bytes = await readBytes(CHAPTERS_PATH)
		if (!bytes) return undefined
		try { return decodeStoredDocument(bytes, CHAPTERS_PATH) }
		catch (error) {
			if (error instanceof PersistenceError) return undefined
			throw error
		}
	}

	const assets: ContentReader['assets'] = Object.freeze({
		read: readAsset,
		readContent: async (id: string) => {
			const asset = await readAsset(id)
			if (!asset) return undefined
			const path = assetContentPath(id)
			const content = await readBytes(path)
			if (!content || content.length !== asset.metadata.size || assetDigest(content) !== asset.metadata.digest) {
				throw new PersistenceError('persistence.invalid_resource', `The content of Asset ${id} is missing or does not match its recorded size and digest.`, {
					diagnostics: [{ code: 'asset.content_mismatch', path: `/${path}`, message: 'The Asset content does not match the size and digest in asset.json.' }],
				})
			}
			return { asset, content: Buffer.from(content) }
		},
		// 中繼資料一次批次讀，和集合的 list 相同。
		list: async (listOptions: Readonly<{ includeDeleted?: boolean }> = {}) => {
			const ids = await assetIds()
			const metadata = await snapshot.read(ids.map(assetMetadataPath))
			const found: StoredAsset[] = []
			for (const id of ids) {
				const path = assetMetadataPath(id)
				const bytes = metadata.get(path)
				const asset = bytes && decodeStoredAsset(id, bytes, path)
				if (asset && (listOptions.includeDeleted === true || !asset.deleted)) found.push(asset)
			}
			return found
		},
	})

	const source: ChangeSetSnapshotSource = Object.freeze({ collection, assets: Object.freeze({ ids: assetIds, read: readAsset }), chapters })
	return Object.freeze({
		origin,
		collection,
		assets,
		snapshot: <T>(run: (snapshotSource: ChangeSetSnapshotSource) => Promise<T>) => run(source),
		derivedIndex: indexOf,
		headIndex: indexOf,
	})
}
