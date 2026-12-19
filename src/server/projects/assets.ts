import type { ResourceRevision } from '../../application/dto/revisions'
import { base64DecodedLength, decodeStrictBase64, detectSignatureMediaType, normalizeAssetName, normalizeMediaType } from '../../domain/assets'
import { isUuidV7 } from '../../domain/uuid-v7'
import { ASSET_RESOURCE_KIND, type StoredAsset } from '../../persistence/assets'
import { PersistenceError } from '../../persistence/errors'
import type { FileNativePersistence } from '../../persistence/file-native'
import { ASSET_WRITE_SCOPE } from '../../platform/change-sets/categories'
import type { ProjectActor } from '../../platform/projects/service'
import { readContentAt, sourceLabel, type BranchContentReader, type ContentAt, type ContentReader } from './branch-reader'
import type { ChangeSetService, ChangeSetView, WriteContext } from './change-sets'
import { TOPIC_ASSET_REFERENCES } from './topics'

/**
 * Asset 的服務（P1-07；20 §8、24 §1；D31、D58、D115、D154、D230、D249）。
 *
 * **寫入**（上傳、替換、改名、軟刪除、復原）都在變更集裡（D21），MCP 和 Workbench 的 HTTP（D251）呼叫同一組函式，透過變更集服務的 `write`：權限照實際寫到的資源判斷，Asset 是「有任何一個
 * 內容分類的撰寫權限」（D154，`categories.ts`），專案狀態照內容寫入（`content.write`）。不是成員的人先得到 `project.not_found`，
 * 沒有撰寫權限的人得到 `auth.scope_denied`，之後才檢查輸入（輸入的檢查在寫入裡，所以順序和其他寫入一樣）。
 *
 * **大小上限**（D249）：單一檔案的上限是平台設定（`SPECDESK_ASSET_MAX_BYTES`），每次寫入讀一次。先從 base64 的長度算出位元組數，
 * 超過時不解碼就拒絕（`asset.too_large`）；嚴格的 base64 只有一種寫法，所以這就是實際的位元組數。內容一律當成不透明的位元組：不解壓縮、不轉檔，所以壓縮炸彈
 * 這類攻擊碰不到；上限是存進 Git 的大小。
 * Workbench 的 HTTP 上傳（D251）帶原始位元組：路由讀 body 時就照 {@link AssetService.maxBytes} 停下（`assets-http.ts`），這裡照
 * 長度再檢查一次。
 *
 * **宣告的類型**：`mediaType` 由呼叫端宣告；內容的簽章認得出來（常見的圖片、PDF、SVG）而和宣告不同時拒絕（`asset.media_type_mismatch`）。
 * 認不出的照宣告保存；下載時另外防護（`assets-http.ts`：只有點陣圖照宣告的類型顯示，其他一律當成附件、`nosniff`、CSP sandbox）。
 *
 * **替換**（20 §8）：同一個 ID 換掉內容（和名稱），revision 一定改變（`asset.json` 記著內容的 digest）。D230：衝突中的 Asset 要帶目標
 * 分支版本的 `expectedRevision`；每個替換、改名、軟刪除和復原本來就要帶 `expectedRevision`，worktree 裡衝突中的資源就是目標分支的
 * 版本，所以自然滿足。衝突中沒帶時回和舊 revision 一樣的衝突說明（D230），沒有衝突時沒帶是 `asset.invalid_input`。
 *
 * **替換後引用方算受影響**（D147、D154）是 Impact（P1-13）的工作：P1-13 從衍生索引找出引用某個 Asset 的資源，Asset 被改到的判斷照
 * 變更集差異裡的檔案（`assets/<id>/asset.json`、`assets/<id>/content`，兩者都對到 `{ kind: 'asset', key: <id> }`）或 revision 的
 * 改變；替換一定改到 `asset.json`（digest），只改名稱也會改到它。P1-13 照 `asset.json` 的中繼資料比對（`src/platform/impact/semantic-diff.ts`）：
 * D147 只排除 `notes`，所以替換、改名、軟刪除和復原都讓引用方受影響〔推得：D147、D154〕。
 *
 * **沒有引用的 Asset**（D115）：Workbench 列出沒有任何資源引用的 Asset，刪除走軟刪除；不自動清理。引用的來源是可以登記的
 * {@link AssetReferenceSource}：第 1 階段只有主題的參考資料（P1-09，`topics.ts` 的 `TOPIC_ASSET_REFERENCES`）引用 Asset；View 的圖片、
 * 草圖的手繪稿在之後的階段，各自在 {@link ASSET_REFERENCE_SOURCES} 加上自己的來源（或改成讀 P1-04 的衍生索引）。
 */

/** 一種會引用 Asset 的資源：在變更集的內容裡找出它引用的 Asset ID（包括已軟刪除的引用方要不要算，由來源自己決定）。 */
export type AssetReferenceSource = Readonly<{
	/** 給 log 和測試看的名稱，例如 `topic.references`。 */
	name: string
	referencedAssetIds(reader: ContentReader): Promise<Iterable<string>>
}>

/** 產品登記的引用來源：主題的參考資料（P1-09，10 §2）。 */
export const ASSET_REFERENCE_SOURCES: readonly AssetReferenceSource[] = Object.freeze([TOPIC_ASSET_REFERENCES])

export type AssetErrorCode =
	| 'asset.invalid_input'
	| 'asset.invalid_name'
	| 'asset.invalid_media_type'
	| 'asset.invalid_base64'
	| 'asset.empty'
	| 'asset.too_large'
	| 'asset.media_type_mismatch'
	| 'asset.not_found'
	| 'asset.deleted'
	| 'asset.not_deleted'
	| 'asset.revision_conflict'
	| 'asset.unreadable'

export const ASSET_ERROR_HTTP_STATUS: Readonly<Record<AssetErrorCode, number>> = Object.freeze({
	'asset.invalid_input': 400,
	'asset.invalid_name': 400,
	'asset.invalid_media_type': 400,
	'asset.invalid_base64': 400,
	'asset.empty': 400,
	'asset.too_large': 413,
	'asset.media_type_mismatch': 400,
	'asset.not_found': 404,
	'asset.deleted': 409,
	'asset.not_deleted': 409,
	'asset.revision_conflict': 409,
	'asset.unreadable': 422,
})

export class AssetError extends Error {
	readonly code: AssetErrorCode
	constructor(code: AssetErrorCode, message: string) {
		super(message)
		this.name = 'AssetError'
		this.code = code
	}
}

/** 回應裡的一個 Asset（不含內容）。 */
export type AssetView = Readonly<{
	id: string
	name: string
	mediaType: string
	size: number
	digest: string
	revision: string
	deleted: boolean
}>

export type AssetWriteOutcome = Readonly<{ written: boolean; changeSet: ChangeSetView; asset: AssetView }>

/**
 * 內容二選一：MCP 帶 `contentBase64`（JSON-RPC 裡只能放文字），Workbench 的 HTTP 上傳帶原始位元組 `content`（D251，
 * `assets-http.ts`）。兩個都帶或都沒帶時拒絕。
 */
/**
 * 內容：MCP 帶 `contentBase64`，HTTP 帶原始位元組 `content`。HTTP 的路由讀 body 時已經超過上限、停下不讀時帶 `oversized`
 * （`declaredBytes` 是 Content-Length 宣告的大小，沒有宣告時不帶）：權限、名稱和類型照常檢查之後以 `asset.too_large` 拒絕，
 * 和 MCP 的順序、代碼相同（被拒的計數也一樣記，D480）。
 */
export type AssetContentInput = Readonly<{ mediaType?: unknown; contentBase64?: unknown; content?: Uint8Array; oversized?: Readonly<{ declaredBytes?: number }> }>
export type AssetUploadInput = AssetContentInput & Readonly<{ name?: unknown }>
export type AssetReplaceInput = AssetContentInput & Readonly<{ expectedRevision?: unknown; name?: unknown }>

export type AssetService = Readonly<{
	upload(idOrSlug: string, changeSetId: string, input: AssetUploadInput, actor: ProjectActor): Promise<AssetWriteOutcome>
	replace(idOrSlug: string, changeSetId: string, assetId: string, input: AssetReplaceInput, actor: ProjectActor): Promise<AssetWriteOutcome>
	remove(idOrSlug: string, changeSetId: string, assetId: string, input: Readonly<{ expectedRevision?: unknown }>, actor: ProjectActor): Promise<AssetWriteOutcome>
	restore(idOrSlug: string, changeSetId: string, assetId: string, input: Readonly<{ expectedRevision?: unknown }>, actor: ProjectActor): Promise<AssetWriteOutcome>
	/** 只改顯示名稱（D57），內容和 digest 不變。 */
	rename(idOrSlug: string, changeSetId: string, assetId: string, input: Readonly<{ expectedRevision?: unknown; name?: unknown }>, actor: ProjectActor): Promise<AssetWriteOutcome>
	/**
	 * 變更集裡的 Asset；`unreferenced` 只列出沒有任何資源引用的（D115），已刪除的預設不列出（D58）。讀取的來源是變更集（ID），或 MCP 的
	 * `at`（也可以是長期分支，要建立服務時給 `branches`；Issue #265）。
	 */
	list(idOrSlug: string, at: ContentAt, actor: ProjectActor, options?: Readonly<{ includeDeleted?: boolean; unreferenced?: boolean }>): Promise<readonly AssetView[]>
	get(idOrSlug: string, at: ContentAt, assetId: string, actor: ProjectActor): Promise<AssetView>
	content(idOrSlug: string, at: ContentAt, assetId: string, actor: ProjectActor): Promise<Readonly<{ asset: AssetView; content: Buffer }>>
	/** 單一檔案目前的大小上限（位元組，D249）；HTTP 上傳在讀 body 之前用它擋下太大的內容。 */
	maxBytes(): number
}>

export type AssetServiceOptions = Readonly<{
	changeSets: () => ChangeSetService
	/** 單一檔案的大小上限（位元組，D249）；每次寫入讀一次。伺服器傳平台設定的 `policy.assetMaxBytes`。 */
	maxBytes: () => number
	/** 引用 Asset 的來源；預設 {@link ASSET_REFERENCE_SOURCES}。 */
	referenceSources?: readonly AssetReferenceSource[]
	/** 在長期分支上讀（MCP 的 `at: { branch }`，Issue #265）；沒有時只讀變更集。 */
	branches?: () => BranchContentReader
}>

export function createAssetService(options: AssetServiceOptions): AssetService {
	const sources = options.referenceSources ?? ASSET_REFERENCE_SOURCES

	function viewOf(asset: StoredAsset): AssetView {
		return Object.freeze({ id: asset.id, ...asset.metadata, revision: asset.revision, deleted: asset.deleted })
	}

	function requireAssetId(raw: string): string {
		if (!isUuidV7(raw)) throw new AssetError('asset.not_found', `No Asset ${JSON.stringify(raw)} in this change set.`)
		return raw
	}

	/**
	 * 寫入要帶的 revision。沒帶時：Asset 和目標分支衝突中，回和舊 revision 一樣的衝突說明（D230：沒帶或帶我方的舊 revision 都回衝突
	 * 的診斷，HTTP 和 MCP 相同）；沒有衝突時是輸入錯誤。
	 */
	function requireRevision(raw: unknown, id: string, context: WriteContext): ResourceRevision {
		if ((raw === undefined || raw === '') && inConflict(id, context)) throw conflict(id, context)
		if (typeof raw !== 'string' || raw === '' || raw.length > 200) throw new AssetError('asset.invalid_input', 'expectedRevision is the revision of the Asset read before the change.')
		return raw as ResourceRevision
	}

	/** 內容和宣告的類型：大小上限先照 base64 的長度判斷，超過時不解碼（D249）；原始位元組照長度判斷。 */
	function contentOf(input: AssetContentInput): Readonly<{ mediaType: string; content: Buffer }> {
		const mediaType = normalizeMediaType(input.mediaType)
		if (mediaType === undefined) throw new AssetError('asset.invalid_media_type', 'mediaType is a type/subtype such as image/png, without parameters.')
		const max = options.maxBytes()
		if (input.oversized !== undefined) throw new AssetError('asset.too_large', tooLargeMessage(input.oversized.declaredBytes, max))
		if (input.content !== undefined) {
			if (input.contentBase64 !== undefined || !(input.content instanceof Uint8Array)) throw new AssetError('asset.invalid_input', 'Send the content once: as raw bytes over HTTP, or as contentBase64 over MCP.')
			return { mediaType, content: checkedContent(mediaType, Buffer.from(input.content.buffer, input.content.byteOffset, input.content.byteLength), max) }
		}
		if (typeof input.contentBase64 !== 'string') throw new AssetError('asset.invalid_base64', 'contentBase64 is the content in standard base64 (RFC 4648 §4, with padding, no whitespace).')
		const declared = base64DecodedLength(input.contentBase64)
		if (declared === undefined) throw new AssetError('asset.invalid_base64', 'contentBase64 is not valid standard base64 (RFC 4648 §4, with padding, no whitespace).')
		if (declared > max) throw new AssetError('asset.too_large', tooLargeMessage(declared, max))
		if (declared === 0) throw new AssetError('asset.empty', 'The Asset content is empty.')
		const content = decodeStrictBase64(input.contentBase64)
		// 嚴格的 base64 只有一種寫法，解出來的位元組數就是上面從長度算出來的數字，不必再比一次。
		if (content === undefined) throw new AssetError('asset.invalid_base64', 'contentBase64 is not valid standard base64 (RFC 4648 §4, with padding, no whitespace).')
		return { mediaType, content: checkedContent(mediaType, content, max) }
	}

	/** 解出來的位元組：大小上限、空的內容、簽章和宣告的類型不符（兩種寫法共用）。 */
	function checkedContent(mediaType: string, content: Buffer, max: number): Buffer {
		if (content.length > max) throw new AssetError('asset.too_large', tooLargeMessage(content.length, max))
		if (content.length === 0) throw new AssetError('asset.empty', 'The Asset content is empty.')
		const detected = detectSignatureMediaType(content)
		if (detected !== undefined && detected !== mediaType) throw new AssetError('asset.media_type_mismatch', `The content is ${detected}, but mediaType says ${mediaType}.`)
		return content
	}

	function nameOf(raw: unknown): string {
		const name = normalizeAssetName(raw)
		if (name === undefined) throw new AssetError('asset.invalid_name', 'name is one line of 1–200 characters.')
		return name
	}

	/** 儲存引擎的錯誤轉成這個服務的錯誤；其他錯誤照原樣往外丟。 */
	function translated(error: unknown, assetId: string): unknown {
		if (!(error instanceof PersistenceError)) return error
		switch (error.code) {
			case 'persistence.resource_not_found': return new AssetError('asset.not_found', `No Asset ${assetId} in this change set.`)
			case 'persistence.resource_deleted': return new AssetError('asset.deleted', `Asset ${assetId} is deleted; restore it first.`)
			case 'persistence.resource_not_deleted': return new AssetError('asset.not_deleted', `Asset ${assetId} is not deleted.`)
			case 'persistence.invalid_resource':
			case 'persistence.identity_mismatch':
			case 'persistence.invalid_json': return new AssetError('asset.unreadable', `Asset ${assetId} cannot be read: ${error.message}`)
			default: return error
		}
	}

	async function writeAsset(idOrSlug: string, changeSetId: string, actor: ProjectActor, assetId: string, run: (engine: FileNativePersistence, context: WriteContext) => Promise<StoredAsset>): Promise<AssetWriteOutcome> {
		let stored: StoredAsset | undefined
		try {
			const outcome = await options.changeSets().write(idOrSlug, changeSetId, actor, {
				categories: [ASSET_WRITE_SCOPE],
				run: async (engine, context) => { stored = await run(engine, context) },
			})
			return { written: outcome.written, changeSet: outcome.changeSet, asset: viewOf(stored!) }
		}
		catch (error) {
			throw translated(error, assetId)
		}
	}

	async function upload(idOrSlug: string, changeSetId: string, input: AssetUploadInput, actor: ProjectActor): Promise<AssetWriteOutcome> {
		return writeAsset(idOrSlug, changeSetId, actor, '(new)', async (engine) => {
			const name = nameOf(input.name)
			const { mediaType, content } = contentOf(input)
			const { id } = await engine.assets.create({ name, mediaType, content })
			return (await engine.assets.read(id))!
		})
	}

	async function replace(idOrSlug: string, changeSetId: string, assetId: string, input: AssetReplaceInput, actor: ProjectActor): Promise<AssetWriteOutcome> {
		return writeAsset(idOrSlug, changeSetId, actor, assetId, async (engine, context) => {
			const id = requireAssetId(assetId)
			const expectedRevision = requireRevision(input.expectedRevision, id, context)
			const name = input.name === undefined ? undefined : nameOf(input.name)
			const { mediaType, content } = contentOf(input)
			const result = await engine.assets.replace({ id, expectedRevision, mediaType, content, ...(name !== undefined ? { name } : {}) })
			if (!result.ok) throw conflict(id, context)
			return (await engine.assets.read(id))!
		})
	}

	async function rename(idOrSlug: string, changeSetId: string, assetId: string, input: Readonly<{ expectedRevision?: unknown; name?: unknown }>, actor: ProjectActor): Promise<AssetWriteOutcome> {
		return writeAsset(idOrSlug, changeSetId, actor, assetId, async (engine, context) => {
			const id = requireAssetId(assetId)
			const expectedRevision = requireRevision(input.expectedRevision, id, context)
			const result = await engine.assets.rename({ id, expectedRevision, name: nameOf(input.name) })
			if (!result.ok) throw conflict(id, context)
			return (await engine.assets.read(id))!
		})
	}

	async function remove(idOrSlug: string, changeSetId: string, assetId: string, input: Readonly<{ expectedRevision?: unknown }>, actor: ProjectActor): Promise<AssetWriteOutcome> {
		return writeAsset(idOrSlug, changeSetId, actor, assetId, async (engine, context) => {
			const id = requireAssetId(assetId)
			const result = await engine.assets.delete({ id, expectedRevision: requireRevision(input.expectedRevision, id, context) })
			if (!result.ok) throw conflict(id, context)
			return (await engine.assets.read(id))!
		})
	}

	async function restore(idOrSlug: string, changeSetId: string, assetId: string, input: Readonly<{ expectedRevision?: unknown }>, actor: ProjectActor): Promise<AssetWriteOutcome> {
		return writeAsset(idOrSlug, changeSetId, actor, assetId, async (engine, context) => {
			const id = requireAssetId(assetId)
			const result = await engine.assets.restore({ id, expectedRevision: requireRevision(input.expectedRevision, id, context) })
			if (!result.ok) throw conflict(id, context)
			return (await engine.assets.read(id))!
		})
	}

	async function readIn<T>(idOrSlug: string, at: ContentAt, actor: ProjectActor, assetId: string, run: (reader: ContentReader) => Promise<T>): Promise<T> {
		try {
			return await readContentAt(options.changeSets(), options.branches, idOrSlug, at, actor, run)
		}
		catch (error) {
			throw translated(error, assetId)
		}
	}

	async function list(idOrSlug: string, at: ContentAt, actor: ProjectActor, listOptions: Readonly<{ includeDeleted?: boolean; unreferenced?: boolean }> = {}): Promise<readonly AssetView[]> {
		return readIn(idOrSlug, at, actor, '(list)', async (reader) => {
			const assets = await reader.assets.list({ includeDeleted: listOptions.includeDeleted === true })
			if (listOptions.unreferenced !== true) return assets.map(viewOf)
			const referenced = new Set<string>()
			for (const source of sources) for (const id of await source.referencedAssetIds(reader)) referenced.add(id)
			return assets.filter(asset => !referenced.has(asset.id)).map(viewOf)
		})
	}

	async function get(idOrSlug: string, at: ContentAt, assetId: string, actor: ProjectActor): Promise<AssetView> {
		return readIn(idOrSlug, at, actor, assetId, async (reader) => {
			const asset = isUuidV7(assetId) ? await reader.assets.read(assetId) : undefined
			if (!asset) throw new AssetError('asset.not_found', `No Asset ${JSON.stringify(assetId)} in ${sourceLabel(at)}.`)
			return viewOf(asset)
		})
	}

	async function content(idOrSlug: string, at: ContentAt, assetId: string, actor: ProjectActor): Promise<Readonly<{ asset: AssetView; content: Buffer }>> {
		return readIn(idOrSlug, at, actor, assetId, async (reader) => {
			const read = isUuidV7(assetId) ? await reader.assets.readContent(assetId) : undefined
			if (!read) throw new AssetError('asset.not_found', `No Asset ${JSON.stringify(assetId)} in ${sourceLabel(at)}.`)
			return { asset: viewOf(read.asset), content: read.content }
		})
	}

	return Object.freeze({ upload, replace, rename, remove, restore, list, get, content, maxBytes: () => options.maxBytes() })
}

/** 超過大小上限的說明（MCP 和 HTTP 共用）；`size` 不知道時（例如 chunked 的 body 讀到一半就超過）只說上限。 */
export function tooLargeMessage(size: number | undefined, max: number): string {
	return `${size === undefined ? 'The Asset is too large' : `The Asset is ${size} bytes`}; this platform accepts at most ${max} bytes per Asset file (SPECDESK_ASSET_MAX_BYTES, D249).`
}

function inConflict(id: string, context: WriteContext): boolean {
	return context.conflicts.some(item => item.kind === ASSET_RESOURCE_KIND && item.key === id)
}

/**
 * revision 不符（或衝突中沒帶 revision）。Asset 和目標分支衝突中時（D230，23 §4 第 1 點）說清楚要帶的是目標分支版本的 revision：worktree 裡衝突中的 Asset 就是
 * 目標分支的版本，我方的版本在變更集的衝突裡。比照 Workspace 設定，不附上目前的 revision，要寫的人自己讀。
 */
function conflict(id: string, context: WriteContext): AssetError {
	if (inConflict(id, context))
		return new AssetError('asset.revision_conflict', `Asset ${id} conflicts with the target branch. Read the target version in the change set (MCP get_asset, HTTP GET …/change-sets/:changeSetId/assets/:assetId) and pass its revision as expectedRevision; the change set's own version is in its conflicts (D230, 23 §4).`)
	return new AssetError('asset.revision_conflict', `Asset ${id} changed since it was read; read it again and pass its current revision as expectedRevision.`)
}
