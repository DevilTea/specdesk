import { defineEventHandler, setResponseHeader, setResponseStatus } from 'h3'

import { platformDatabaseReadiness } from '../../src/platform/database/runtime'
import { healthReport } from '../../src/server/health'

/**
 * `HEAD /api/health`：和 `GET` 一樣的狀態碼和 Content-Type，沒有 body。存取守衛把它當成公開的路由；其他 `/api` 路由的 `HEAD` 照沒有路由的
 * 方法處理（JSON 的 404，`src/server/api-not-found.ts`）。
 */
export default defineEventHandler((event) => {
	const report = healthReport(platformDatabaseReadiness())
	setResponseStatus(event, report.statusCode)
	if (report.statusCode === 503) setResponseHeader(event, 'retry-after', 1)
	// 和 GET 一樣是 JSON。null 會變成 204；HEAD 的回應本來就沒有 body，回空字串保留和 GET 相同的狀態碼。
	setResponseHeader(event, 'content-type', 'application/json')
	return ''
})
