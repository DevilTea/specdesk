import { getQuery, setResponseHeader, type H3Event } from 'h3'
import { z } from 'zod'

import { INLINE_ASSET_MEDIA_TYPES } from '../domain/assets'
import { routeParam, runProjectRoute } from './projects-http'
import type { AssetService } from './projects/assets'
import { getServerRuntime } from './runtime'

/**
 * Asset 的 HTTP 介面（P1-07；20 §8：Workbench 列出沒有引用的 Asset）。只有讀取：Asset 的寫入工具在 MCP（24 §1「Asset 的寫入工具」），
 * 呼叫同一個服務（`src/server/projects/assets.ts`）；人在 Workbench 上傳要不要經過 HTTP，RFC 還沒有決定（見 P1-07 的 PR 說明）。
 *
 * 和其他 `/api/projects/:slug/*` 一樣接受 Workbench 的 session cookie 或那個專案的 Bearer token；所有成員都能讀（D122），不是成員的人
 * 得到 404。
 *
 * - `GET /api/projects/:slug/change-sets/:changeSetId/assets[?unreferenced=true][&includeDeleted=true]`：`{ assets }`，不含內容。
 * - `GET /api/projects/:slug/change-sets/:changeSetId/assets/:assetId`：`{ asset }`。
 * - `GET /api/projects/:slug/change-sets/:changeSetId/assets/:assetId/content`：內容本身。上傳的內容不可信：只有點陣圖
 *   （{@link INLINE_ASSET_MEDIA_TYPES}）照宣告的類型、`inline` 回應，其他一律 `application/octet-stream` 加 `attachment`；都帶
 *   `X-Content-Type-Options: nosniff` 和 `Content-Security-Policy: default-src 'none'; sandbox`，內容不會在 specdesk 的 origin 執行。
 */

export type HttpAssetServices = Readonly<{ assets: () => AssetService }>

const defaults: HttpAssetServices = { assets: () => getServerRuntime().assets }

/** Asset 的 ID（MCP 的工具用同一份）。 */
export const assetIdSchema = z.string().min(1).max(100).describe('The Asset ID.')

const contentBase64 = z.string().describe('The content in standard base64 (RFC 4648 §4: padding, no whitespace).')
const mediaType = z.string().max(200).describe('The media type, type/subtype without parameters, such as image/png.')
const expectedRevision = z.string().max(200).describe('The revision read before the change.')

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
	}))
}

export function getAssetForHttp(event: H3Event, services: HttpAssetServices = defaults) {
	return runProjectRoute(event, async actor => ({ asset: await services.assets().get(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), routeParam(event, 'assetId'), actor) }))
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
