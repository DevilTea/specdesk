import { basename } from 'node:path'

import type { ResourceRevision } from '../application/dto/revisions'
import { assetDigest, validateAssetMetadata, type AssetMetadata } from '../domain/assets'
import { isUuidV7 } from '../domain/uuid-v7'
import { isJsonObject } from '../domain/validation'
import { PersistenceError } from './errors'
import type { FileNativePersistence, ResourceWriteResult, WorkspaceFileChange } from './file-native'
import { parseResourceJsonBytes, resourceJsonBytes, revisionForBytes } from './file-native'
import type { VersionedResourceIdentity } from './paths'

/**
 * Asset 的檔案配置（20 §2、§8；D115、D154、D249）：每個 Asset 一個資料夾 `assets/<id>/`，ID 是引擎配發的 UUIDv7（D57、D134）。
 *
 * - `asset.json`：中繼資料（`name`、`mediaType`、`size`、`digest`）加上引擎管理的 `id` 和軟刪除標記 `deleted`，格式和其他資源
 *   一樣是 pretty-printed、key 排序的 JSON（D59）。
 * - `content`：內容本身，原樣的位元組。二進位檔不套用 D59 的 JSON 規則：唯一的正規形式就是位元組本身，`digest` 記在 `asset.json`。
 *   檔名固定，不用上傳時的檔名，所以呼叫端給的字串不會變成路徑（不會有路徑穿越、保留名稱、大小寫或 Unicode 正規化的問題）。
 * - **revision** 是 `asset.json` 位元組的雜湊。內容改變時 `digest` 一定跟著改變，所以替換內容一定改變 revision；只改名稱、軟刪除、
 *   復原也會改變。CAS 都比對這個 revision。
 * - 兩個檔案一起寫：建立和替換透過交易日誌一次套用（20 §7），崩潰後依日誌還原，不會留下內容和中繼資料不一致的 Asset。軟刪除和
 *   復原只改 `asset.json`，內容保留（D58：保留基本資料，可以復原）。
 * - 讀內容時比對 `size` 和 `digest`，不一致時拒絕（例如在 specdesk 之外改了 repo）。
 * - 兩個檔案是同一個資源：`classifyAssetPath` 把兩者都對到 `{ kind: 'asset', key: <id> }`。變更集的同步和分支合併以資源為單位判斷
 *   衝突（D176），一個檔案衝突時另一個也算衝突（`resourceUnitOfPath`、`src/platform/git/branch-merge.ts`）。
 * - 不屬於這個配置的檔案（`assets/` 底下別的名稱、不是 UUIDv7 的資料夾）對不到任何資源，變更集改到它們時照樣 fail closed。
 */
export const ASSET_DIRECTORY = 'assets'
export const ASSET_METADATA_FILENAME = 'asset.json'
export const ASSET_CONTENT_FILENAME = 'content'
/** Asset 在儲存引擎裡的資源種類。不屬於任何內容分類（D154），寫入規則見 `src/platform/change-sets/categories.ts`。 */
export const ASSET_RESOURCE_KIND = 'asset'

/** 引擎管理、中繼資料不能使用的欄位。 */
const RESERVED_FIELDS = Object.freeze(['id', 'deleted'])

export function assetMetadataPath(id: string): string {
	return `${assetDirectoryOf(id)}/${ASSET_METADATA_FILENAME}`
}

export function assetContentPath(id: string): string {
	return `${assetDirectoryOf(id)}/${ASSET_CONTENT_FILENAME}`
}

function assetDirectoryOf(id: string): string {
	if (!isUuidV7(id))
		throw new PersistenceError('persistence.invalid_identity', `Asset ID ${String(id)} is not a lowercase UUIDv7.`)
	return `${ASSET_DIRECTORY}/${id}`
}

/** Workspace 相對路徑對應的 Asset：只有 `assets/<UUIDv7>/asset.json` 和 `assets/<UUIDv7>/content` 兩種。 */
export function classifyAssetPath(path: string): VersionedResourceIdentity | undefined {
	const segments = path.split('/')
	if (segments.length !== 3 || segments[0] !== ASSET_DIRECTORY || !isUuidV7(segments[1])) return undefined
	if (segments[2] !== ASSET_METADATA_FILENAME && segments[2] !== ASSET_CONTENT_FILENAME) return undefined
	return { kind: ASSET_RESOURCE_KIND, key: segments[1]! }
}

/** 是 Asset 的內容檔案（不是 `asset.json`）。 */
export function isAssetContentPath(path: string): boolean {
	return classifyAssetPath(path) !== undefined && path.endsWith(`/${ASSET_CONTENT_FILENAME}`)
}

/**
 * 一個 Workspace 相對路徑屬於哪一個資源單位，給以資源為單位判斷衝突用（D176）：Asset 的兩個檔案是同一個單位，其他資源一個檔案
 * 一個單位（路徑本身）。不需要登記的集合，所以沒有儲存引擎的地方（分支合併的計畫）也能用。
 */
export function resourceUnitOfPath(path: string): string {
	const asset = classifyAssetPath(path)
	return asset ? `${asset.kind}\0${asset.key}` : `file\0${path}`
}

/** 讀到的一個 Asset：中繼資料、軟刪除標記和 revision（`asset.json` 的雜湊），不含內容。 */
export type StoredAsset = Readonly<{
	id: string
	deleted: boolean
	metadata: AssetMetadata
	revision: ResourceRevision
}>

/** 寫入的內容：顯示名稱、宣告的 media type 和位元組；`size`、`digest` 由引擎算。 */
export type AssetContentInput = Readonly<{ name: string; mediaType: string; content: Uint8Array }>

type Planned =
	| Readonly<{ ok: true; id: string; changes: readonly WorkspaceFileChange[]; metadataBytes: Buffer }>
	| Readonly<{ ok: false; conflict: Readonly<{ code: 'revision_conflict'; currentRevision: ResourceRevision }> }>

/** 一個 Workspace 的 Asset（儲存引擎的一部分，`FileNativePersistence.assets`）。 */
export class AssetStore {
	constructor(private readonly persistence: FileNativePersistence) {}

	/** 建立新的 Asset，ID 由引擎配發（D134）。 */
	async create(input: AssetContentInput): Promise<Readonly<{ id: string; revision: ResourceRevision }>> {
		return this.persistence.withLock(async () => {
			await this.persistence.assertWritableUnlocked()
			const id = this.persistence.generateId()
			if (!isUuidV7(id)) throw new TypeError('The ID generator must return a UUIDv7.')
			if (await this.persistence.readOptionalBytesUnlocked(assetMetadataPath(id)) || await this.persistence.readOptionalBytesUnlocked(assetContentPath(id)))
				throw new PersistenceError('persistence.resource_exists', `Asset ${id} already exists.`)
			const metadataBytes = this.encode(id, metadataOf(input), false)
			await this.persistence.commitFileChangesUnlocked([
				{ path: assetMetadataPath(id), bytes: metadataBytes },
				{ path: assetContentPath(id), bytes: input.content },
			], 'asset.create')
			return { id, revision: revisionForBytes(metadataBytes) }
		})
	}

	/** 讀一個 Asset 的中繼資料，包括已刪除的；不存在時是 `undefined`。 */
	async read(id: string): Promise<StoredAsset | undefined> {
		return this.persistence.withReadLock(async () => {
			await this.persistence.assertWritableUnlocked()
			return this.readUnlocked(id)
		})
	}

	/** 讀一個 Asset 的中繼資料和內容；內容和 `size`、`digest` 不一致時拒絕。不存在時是 `undefined`。 */
	async readContent(id: string): Promise<Readonly<{ asset: StoredAsset; content: Buffer }> | undefined> {
		return this.persistence.withReadLock(async () => {
			await this.persistence.assertWritableUnlocked()
			const asset = await this.readUnlocked(id)
			if (!asset) return undefined
			const path = assetContentPath(id)
			const content = await this.persistence.readOptionalBytesUnlocked(path)
			if (!content || content.length !== asset.metadata.size || assetDigest(content) !== asset.metadata.digest) {
				throw new PersistenceError('persistence.invalid_resource', `The content of Asset ${id} is missing or does not match its recorded size and digest.`, {
					diagnostics: [{ code: 'asset.content_mismatch', path: `/${path}`, message: 'The Asset content does not match the size and digest in asset.json.' }],
				})
			}
			return { asset, content }
		})
	}

	/** 依 ID（也就是建立順序）列出 Asset；已刪除的預設不列出（D58）。 */
	async list(options: Readonly<{ includeDeleted?: boolean }> = {}): Promise<readonly StoredAsset[]> {
		return this.persistence.withReadLock(async () => {
			await this.persistence.assertWritableUnlocked()
			const entries = await this.persistence.listDirectoryUnlocked(ASSET_DIRECTORY) ?? []
			const ids = entries.filter(entry => entry.isDirectory() && isUuidV7(entry.name)).map(entry => entry.name).sort()
			const assets: StoredAsset[] = []
			for (const id of ids) {
				const asset = await this.readUnlocked(id)
				if (asset && (options.includeDeleted === true || !asset.deleted)) assets.push(asset)
			}
			return assets
		})
	}

	/** 替換內容（同一個 ID，20 §8：沿用 uiux 的 `replaceAsset`），可以順便改名；以 revision CAS。已刪除的要先復原。 */
	async replace(input: Readonly<{ id: string; expectedRevision: ResourceRevision; mediaType: string; content: Uint8Array; name?: string }>): Promise<ResourceWriteResult> {
		return this.write(input.id, input.expectedRevision, (current) => {
			if (current.deleted) throw deleted(input.id)
			const metadata = metadataOf({ name: input.name ?? current.metadata.name, mediaType: input.mediaType, content: input.content })
			return { metadata, deleted: false, content: input.content }
		})
	}

	/** 只改顯示名稱（D57：名稱可以隨時修改）：只寫 `asset.json`，內容和 digest 不變。已刪除的要先復原。 */
	async rename(input: Readonly<{ id: string; expectedRevision: ResourceRevision; name: string }>): Promise<ResourceWriteResult> {
		return this.write(input.id, input.expectedRevision, (current) => {
			if (current.deleted) throw deleted(input.id)
			return { metadata: { ...current.metadata, name: input.name }, deleted: false }
		})
	}

	/** 軟刪除（D58）：只加上已刪除的標記，內容保留。 */
	async delete(input: Readonly<{ id: string; expectedRevision: ResourceRevision }>): Promise<ResourceWriteResult> {
		return this.write(input.id, input.expectedRevision, (current) => {
			if (current.deleted) throw deleted(input.id)
			return { metadata: current.metadata, deleted: true }
		})
	}

	/** 復原已軟刪除的 Asset（D58）。 */
	async restore(input: Readonly<{ id: string; expectedRevision: ResourceRevision }>): Promise<ResourceWriteResult> {
		return this.write(input.id, input.expectedRevision, (current) => {
			if (!current.deleted) throw new PersistenceError('persistence.resource_not_deleted', `Asset ${input.id} is not deleted.`)
			return { metadata: current.metadata, deleted: false }
		})
	}

	private async write(id: string, expectedRevision: ResourceRevision, next: (current: StoredAsset) => Readonly<{ metadata: AssetMetadata; deleted: boolean; content?: Uint8Array }>): Promise<ResourceWriteResult> {
		return this.persistence.withLock(async () => {
			await this.persistence.assertWritableUnlocked()
			const planned = await this.plan(id, expectedRevision, next)
			if (!planned.ok) return { ok: false, conflict: planned.conflict }
			await this.persistence.commitFileChangesUnlocked(planned.changes, 'asset.write')
			return { ok: true, id, revision: revisionForBytes(planned.metadataBytes) }
		})
	}

	private async plan(id: string, expectedRevision: ResourceRevision, next: (current: StoredAsset) => Readonly<{ metadata: AssetMetadata; deleted: boolean; content?: Uint8Array }>): Promise<Planned> {
		const current = await this.readUnlocked(id)
		if (!current) throw new PersistenceError('persistence.resource_not_found', `Asset ${id} does not exist.`)
		if (current.revision !== expectedRevision) return { ok: false, conflict: { code: 'revision_conflict', currentRevision: current.revision } }
		const result = next(current)
		const metadataBytes = this.encode(id, result.metadata, result.deleted)
		const changes: WorkspaceFileChange[] = [{ path: assetMetadataPath(id), bytes: metadataBytes }]
		if (result.content !== undefined) changes.push({ path: assetContentPath(id), bytes: result.content })
		return { ok: true, id, changes, metadataBytes }
	}

	/** Asset 的 ID（資料夾名稱），不讀內容。 */
	async ids(): Promise<readonly string[]> {
		return this.persistence.withReadLock(async () => {
			await this.persistence.assertWritableUnlocked()
			return this.idsUnlocked()
		})
	}

	/** {@link ids}，給已經持有讀取鎖的呼叫端（例如變更集的 `snapshot`）。 */
	async idsUnlocked(): Promise<readonly string[]> {
		const entries = await this.persistence.listDirectoryUnlocked(ASSET_DIRECTORY) ?? []
		return entries.filter(entry => entry.isDirectory() && isUuidV7(entry.name)).map(entry => entry.name).sort()
	}

	/** {@link read}，給已經持有讀取鎖的呼叫端（例如變更集的 `snapshot`）。 */
	readInLock(id: string): Promise<StoredAsset | undefined> {
		return this.readUnlocked(id)
	}

	private async readUnlocked(id: string): Promise<StoredAsset | undefined> {
		const path = assetMetadataPath(id)
		const bytes = await this.persistence.readOptionalBytesUnlocked(path)
		return bytes && this.decode(id, bytes, path)
	}

	private encode(id: string, metadata: AssetMetadata, isDeleted: boolean): Buffer {
		const path = assetMetadataPath(id)
		const validation = validateAssetMetadata(metadata)
		if (!validation.ok)
			throw new PersistenceError('persistence.invalid_resource', `The metadata for ${path} is not valid.`, { diagnostics: validation.diagnostics })
		return resourceJsonBytes({ ...metadata, id, ...(isDeleted ? { deleted: true } : {}) }, path)
	}

	private decode(id: string, bytes: Buffer, path: string): StoredAsset {
		return decodeStoredAsset(id, bytes, path)
	}
}

/**
 * `asset.json` 的位元組解讀成 {@link StoredAsset}。儲存引擎和從 Git 物件讀的唯讀檢視（`src/server/projects/branch-reader.ts`）共用，
 * 兩邊讀到的中繼資料和 revision 相同。
 */
export function decodeStoredAsset(id: string, bytes: Uint8Array, path: string): StoredAsset {
	const value = parseResourceJsonBytes(bytes, path)
	if (!isJsonObject(value))
		throw new PersistenceError('persistence.invalid_resource', `Asset ${path} is not a JSON object.`)
	if (value.id !== id) {
		throw new PersistenceError('persistence.identity_mismatch', `Asset ${path} must keep id exactly equal to its directory identity.`, {
			diagnostics: [{ code: 'identity.directory_id_mismatch', path: '/id', message: `Asset identity must exactly match ${basename(path.slice(0, -ASSET_METADATA_FILENAME.length - 1))}.` }],
		})
	}
	if (Object.hasOwn(value, 'deleted') && value.deleted !== true)
		throw new PersistenceError('persistence.invalid_resource', `Asset ${path} has a deleted marker that is not true.`)
	const metadata = Object.fromEntries(Object.entries(value).filter(([key]) => !RESERVED_FIELDS.includes(key)))
	const validation = validateAssetMetadata(metadata)
	if (!validation.ok)
		throw new PersistenceError('persistence.invalid_resource', `Asset ${path} has invalid metadata.`, { diagnostics: validation.diagnostics })
	return { id, deleted: value.deleted === true, metadata: validation.value, revision: revisionForBytes(bytes) }
}

function metadataOf(input: AssetContentInput): AssetMetadata {
	return { name: input.name, mediaType: input.mediaType, size: input.content.length, digest: assetDigest(input.content) }
}

function deleted(id: string): PersistenceError {
	return new PersistenceError('persistence.resource_deleted', `Asset ${id} is deleted; restore it first.`)
}
