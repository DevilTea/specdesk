import { defineEventHandler, setResponseHeader, setResponseStatus } from 'h3'

/**
 * `/api/*` 裡沒有對應路由的路徑：回 JSON 的 404 `request.not_found`，不落到 SPA 的 HTML（P0-18）。存取守衛先執行，所以
 * 沒有憑證的請求先得到 401，看不出路徑存不存在；拿掉的過渡期路由（`/api/events`、`/api/access/*`、`/api/resources/*`、
 * `/api/locks`、`/api/access-presets`）也落在這裡。
 */
export default defineEventHandler((event) => {
	const message = 'There is no such API route. Project routes are under /api/projects/<slug>/…; the Workbench session is /api/session.'
	setResponseStatus(event, 404)
	setResponseHeader(event, 'Cache-Control', 'no-store')
	return { status: 'not_found', code: 'request.not_found', message, diagnostics: [{ code: 'request.not_found', path: '/', message }] }
})
