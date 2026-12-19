import { getQuery, getRequestHeader, setResponseHeader, setResponseStatus, type H3Event } from 'h3'
import { z } from 'zod'

import { INLINE_ASSET_MEDIA_TYPES } from '../domain/assets'
import { BODY_DRAIN_BYTES, BODY_DRAIN_MS, readCappedBody } from './capped-body'
import { projectPayload, routeParam, runProjectRoute } from './projects-http'
import type { AssetService } from './projects/assets'
import { getServerRuntime } from './runtime'

/**
 * Asset 的 HTTP 介面（P1-07、D251；20 §8：Workbench 列出沒有引用的 Asset，人也可以在 Workbench 上傳、替換、軟刪除）。MCP 的
 * Asset 工具（24 §1）呼叫同一個服務（`src/server/projects/assets.ts`）：權限（有任何一個內容分類的撰寫權限，D154）、大小上限和
 * 類型檢查（D249）、revision 和衝突時的 `expectedRevision`（D230）都一樣。
 *
 * 和其他 `/api/projects/:slug/*` 一樣接受 Workbench 的 session cookie（改變狀態的請求要帶 `Origin`）或那個專案的 Bearer token；所有
 * 成員都能讀（D122），不是成員的人得到 404，沒有撰寫權限的成員得到 403 `auth.scope_denied`。輸入的檢查在權限之後，和 MCP 一樣。
 *
 * 讀取：
 * - `GET /api/projects/:slug/change-sets/:changeSetId/assets[?unreferenced=true][&includeDeleted=true]`：`{ assets, maxBytes }`，不含
 *   內容；`maxBytes` 是目前單一檔案的大小上限，Workbench 選檔案時先照它提示。
 * - `GET /api/projects/:slug/change-sets/:changeSetId/assets/:assetId`：`{ asset }`。
 * - `GET /api/projects/:slug/change-sets/:changeSetId/assets/:assetId/content`：內容本身。上傳的內容不可信：只有點陣圖
 *   （{@link INLINE_ASSET_MEDIA_TYPES}）照宣告的類型、`inline` 回應，其他一律 `application/octet-stream` 加 `attachment`；都帶
 *   `X-Content-Type-Options: nosniff` 和 `Content-Security-Policy: default-src 'none'; sandbox`，內容不會在 specdesk 的 origin 執行。
 *
 * 寫入（D251）：
 * - `POST /api/projects/:slug/change-sets/:changeSetId/assets?name=<名稱>&mediaType=<type/subtype>`：body 是檔案的原始位元組，
 *   `Content-Type: application/octet-stream`；回 201 `{ written, changeSet, asset }`。
 * - `PUT /api/projects/:slug/change-sets/:changeSetId/assets/:assetId/content?expectedRevision=<revision>&mediaType=<type/subtype>[&name=<名稱>]`：
 *   同一個 ID 換掉內容（和名稱），body 同上。
 * - `PATCH /api/projects/:slug/change-sets/:changeSetId/assets/:assetId`：`{ expectedRevision, name }` 只改名稱（D57）。
 * - `DELETE /api/projects/:slug/change-sets/:changeSetId/assets/:assetId`：`{ expectedRevision }` 軟刪除（D58）。
 * - `POST /api/projects/:slug/change-sets/:changeSetId/assets/:assetId/restore`：`{ expectedRevision }` 復原。
 *
 * 上傳的 body 不用 base64，也不用 `multipart/form-data`（跨站的表單送得出這個類型；`application/octet-stream` 送不出，請求閘門只對
 * 這兩條路由另外接受它，見 `binary-body-routes.ts`）。中繼資料放在 query（名稱可以是任何 Unicode，header 只能放 latin1）。
 * 大小上限在讀 body 時就生效（`capped-body.ts`）：`Content-Length` 超過上限加上丟棄量時一個位元組都不讀；超過上限、或 chunked 的
 * body 讀到超過上限時不再保留內容，讀完丟掉之後加 `Connection: close`，再照常呼叫服務、只告訴它內容超過上限：服務照 MCP 的順序
 * 檢查權限、名稱和類型，然後回 413 `asset.too_large`（D480：和 MCP 一樣記進被拒的計數）。不是成員的人照舊得到 `project.not_found`，
 * 所以不會洩漏專案是否存在。body 的格式（`Content-Type`）在讀 body 之前就檢查。
 */

export type HttpAssetServices = Readonly<{ assets: () => AssetService }>

const defaults: HttpAssetServices = { assets: () => getServerRuntime().assets }

/** Asset 的 ID（MCP 的工具用同一份）。 */
export const assetIdSchema = z.string().min(1).max(100).describe('The Asset ID.')

const contentBase64 = z.string().describe('The content in standard base64 (RFC 4648 §4: padding, no whitespace).')
const mediaType = z.string().max(200).describe('The media type, type/subtype without parameters, such as image/png.')
// 服務檢查有沒有帶：沒帶時，衝突中的 Asset 回 D230 的衝突說明，其他是輸入錯誤（MCP 和 HTTP 相同）。
const expectedRevision = z.string().max(200).optional().describe('The revision read before the change (list_assets or get_asset); always required, and while the Asset is conflicted it must be the revision of the target version (D230).')

/** 上傳（MCP 的 `upload_asset`）。 */
export const uploadAssetSchema = z.object({ name: z.string().max(1000), mediaType, contentBase64 }).strict()
/** 替換（MCP 的 `replace_asset`）。 */
export const replaceAssetSchema = z.object({ expectedRevision, mediaType, contentBase64, name: z.string().max(1000).optional() }).strict()
/** 只改名稱（MCP 的 `rename_asset`，D57）。 */
export const renameAssetSchema = z.object({ expectedRevision, name: z.string().max(1000) }).strict()
/** 軟刪除、復原（MCP 的 `delete_asset`、`restore_asset`）。 */
export const revisionOnlySchema = z.object({ expectedRevision }).strict()
/** 列出（MCP 的 `list_assets`）。 */
export const listAssetsQuerySchema = z.object({ unreferenced: z.boolean().optional(), includeDeleted: z.boolean().optional() }).strict()

function flag(raw: unknown): boolean {
	return raw === 'true' || raw === '1'
}

export function listAssetsForHttp(event: H3Event, services: HttpAssetServices = defaults) {
	const query = getQuery(event)
	return runProjectRoute(event, async actor => ({
		assets: await services.assets().list(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor, { unreferenced: flag(query.unreferenced), includeDeleted: flag(query.includeDeleted) }),
		maxBytes: services.assets().maxBytes(),
	}))
}

export function getAssetForHttp(event: H3Event, services: HttpAssetServices = defaults) {
	return runProjectRoute(event, async actor => ({ asset: await services.assets().get(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), routeParam(event, 'assetId'), actor) }))
}

/**
 * 上傳和替換的 body：`application/octet-stream` 的原始位元組，最多 {@link AssetService.maxBytes}。超過時停下不讀，回傳 `oversized`：
 * 路由照常呼叫服務（先檢查權限、名稱和類型），由服務以 `asset.too_large` 拒絕，和 MCP 一樣記進被拒的計數（D249、D480）。
 */
async function binaryBody(event: H3Event, services: HttpAssetServices): Promise<Readonly<{ ok: true; content: Readonly<{ content: Buffer } | { oversized: Readonly<{ declaredBytes?: number }> }> }> | Readonly<{ ok: false; response: unknown }>> {
	const mediaType = getRequestHeader(event, 'content-type')?.split(';', 1)[0]?.trim().toLowerCase()
	if (mediaType !== 'application/octet-stream') {
		const message = 'Send the Asset content as the raw request body with Content-Type: application/octet-stream; the name and mediaType go in the query.'
		return { ok: false, response: reply(event, 415, { status: 'rejected', code: 'request.content_type_rejected', message, diagnostics: [{ code: 'request.content_type_rejected', path: '/headers/content-type', message }] }) }
	}
	const max = services.assets().maxBytes()
	const content = await readCappedBody(event.node.req, max, { drainBytes: BODY_DRAIN_BYTES, drainMs: BODY_DRAIN_MS })
	if (content) return { ok: true, content: { content } }
	setResponseHeader(event, 'Connection', 'close')
	const declared = Number(getRequestHeader(event, 'content-length'))
	return { ok: true, content: { oversized: Number.isFinite(declared) && declared > max ? { declaredBytes: declared } : {} } }
}

/** Asset 的寫入路由被拒時記進計數表（D283、D462）。 */
const COUNTED = { countRejections: 'write' } as const

function reply(event: H3Event, status: number, body: unknown) {
	setResponseStatus(event, status)
	setResponseHeader(event, 'Cache-Control', 'no-store')
	return body
}

export async function uploadAssetForHttp(event: H3Event, services: HttpAssetServices = defaults) {
	const body = await binaryBody(event, services)
	if (!body.ok) return body.response
	const query = getQuery(event)
	return runProjectRoute(event, async actor => services.assets().upload(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), { name: query.name, mediaType: query.mediaType, ...body.content }, actor), 201, COUNTED)
}

export async function replaceAssetForHttp(event: H3Event, services: HttpAssetServices = defaults) {
	const body = await binaryBody(event, services)
	if (!body.ok) return body.response
	const query = getQuery(event)
	return runProjectRoute(event, async actor => services.assets().replace(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), routeParam(event, 'assetId'), { expectedRevision: query.expectedRevision, mediaType: query.mediaType, ...body.content, ...(query.name !== undefined ? { name: query.name } : {}) }, actor), 200, COUNTED)
}

export async function renameAssetForHttp(event: H3Event, services: HttpAssetServices = defaults) {
	const body = await projectPayload(event, renameAssetSchema)
	if (!body.ok) return body.response
	return runProjectRoute(event, async actor => services.assets().rename(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), routeParam(event, 'assetId'), body.data, actor), 200, COUNTED)
}

export async function deleteAssetForHttp(event: H3Event, services: HttpAssetServices = defaults) {
	const body = await projectPayload(event, revisionOnlySchema)
	if (!body.ok) return body.response
	return runProjectRoute(event, async actor => services.assets().remove(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), routeParam(event, 'assetId'), body.data, actor), 200, COUNTED)
}

export async function restoreAssetForHttp(event: H3Event, services: HttpAssetServices = defaults) {
	const body = await projectPayload(event, revisionOnlySchema)
	if (!body.ok) return body.response
	return runProjectRoute(event, async actor => services.assets().restore(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), routeParam(event, 'assetId'), body.data, actor), 200, COUNTED)
}

export function getAssetContentForHttp(event: H3Event, services: HttpAssetServices = defaults) {
	return runProjectRoute(event, async (actor) => {
		const { asset, content } = await services.assets().content(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), routeParam(event, 'assetId'), actor)
		const inline = INLINE_ASSET_MEDIA_TYPES.includes(asset.mediaType)
		setResponseHeader(event, 'Content-Type', inline ? asset.mediaType : 'application/octet-stream')
		setResponseHeader(event, 'Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeRfc5987(asset.name)}`)
		setResponseHeader(event, 'Content-Length', content.length)
		setResponseHeader(event, 'X-Content-Type-Options', 'nosniff')
		setResponseHeader(event, 'Content-Security-Policy', 'default-src \'none\'; sandbox')
		setResponseHeader(event, 'ETag', `"${asset.digest}"`)
		return content
	})
}

/** RFC 8187 的 `filename*` 值：UTF-8 百分比編碼，連 `'`、`(`、`)`、`*` 也編碼。 */
function encodeRfc5987(name: string): string {
	return encodeURIComponent(name).replace(/['()*]/gu, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
}
