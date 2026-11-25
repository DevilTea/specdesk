import { formatOriginHost } from './loopback-guard'

/**
 * 伺服器內部的 loopback origin：第一次啟動的登入連結、實例守衛記錄給 CLI 的 origin（`specdesk invite create`
 * 的預設值）都用它。
 */
export function resolveInternalServerOrigin(): string {
	if (process.env.SPECDESK_SERVER_ORIGIN) return process.env.SPECDESK_SERVER_ORIGIN
	const port = process.env.NITRO_PORT || process.env.PORT || '3000'
	const host = process.env.NITRO_HOST || process.env.HOST || '127.0.0.1'
	const normalizedHost = (host === '0.0.0.0' || host === '::' || host === '') ? '127.0.0.1' : host
	return `http://${formatOriginHost(normalizedHost)}:${port}`
}
