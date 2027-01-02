import { getPlatformConfig } from '../../src/platform/config'
import { compressJsonResponse } from '../../src/server/response-compression'

/** 壓縮 API 的 JSON 回應；前面的 reverse proxy 會壓縮時用 `SPECDESK_COMPRESS_RESPONSES=false` 關掉（25 §2）。 */
export default defineNitroPlugin((nitroApp) => {
	if (import.meta.prerender || !getPlatformConfig().compressResponses) return
	nitroApp.hooks.hook('beforeResponse', compressJsonResponse)
})
