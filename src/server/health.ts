import type { PlatformDatabaseReadiness } from '../platform/database/runtime'

/** 伺服器可以使用時，`GET /api/health` 的回應（HTTP 200）。 */
export const healthResponse = {
	status: 'ok',
} as const

export type HealthReport = Readonly<{
	statusCode: 200 | 503
	body: Readonly<{ status: 'ok' }> | Readonly<{ status: 'starting' | 'unavailable'; code: 'database.starting' | 'database.unavailable' }>
}>

/**
 * `GET /api/health`：平台資料庫開啟並完成 migration 之前（P0-04）回 503，回應同樣有 `status`，另外帶上
 * 代碼，讓部署的健康檢查和 Workbench 的連線偵測知道伺服器還不能用。啟動失敗時伺服器會結束，這裡只是
 * 結束前短暫的狀態。
 */
export function healthReport(database: PlatformDatabaseReadiness): HealthReport {
	if (database === 'ready') return { statusCode: 200, body: healthResponse }
	if (database === 'failed') return { statusCode: 503, body: { status: 'unavailable', code: 'database.unavailable' } }
	return { statusCode: 503, body: { status: 'starting', code: 'database.starting' } }
}
