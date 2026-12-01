import { setResponseHeader, setResponseStatus, type H3Event } from 'h3'

/**
 * `/api`、`/api/` 和 `/api/*` 裡沒有對應路由的路徑或方法：回 JSON 的 404 `request.not_found`，不落到 SPA 的 HTML（P0-18）。
 * 例如拿掉的過渡期路由（`/api/events`、`/api/access/*`、`/api/resources/*`、`/api/locks`、`/api/access-presets`），以及
 * 路由存在、方法不對的請求（`PUT /api/session`、`PATCH /api/projects`、`OPTIONS /api/projects`，也包括 `HEAD`：只有公開的
 * `/api/health` 有自己的 `HEAD`）。
 *
 * 存取守衛（`access/http.ts`）在路由之前執行，而且先把路徑正規化（`.`、`..` 段落），所以沒有憑證的請求先得到 401，看不出
 * 路徑存不存在。
 */
export function apiNotFound(event: H3Event) {
	const message = 'There is no such API route or method. Project routes are under /api/projects/<slug>/…; the Workbench session is /api/session.'
	setResponseStatus(event, 404)
	setResponseHeader(event, 'Cache-Control', 'no-store')
	return { status: 'not_found', code: 'request.not_found', message, diagnostics: [{ code: 'request.not_found', path: '/', message }] }
}
