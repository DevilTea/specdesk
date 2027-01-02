import { promisify } from 'node:util'
import { brotliCompress, constants, gzip } from 'node:zlib'
import { appendResponseHeader, getRequestHeader, getResponseHeader, setResponseHeader, type H3Event } from 'h3'

/** 小於這個大小的回應不壓縮；和 Nitro 建置時壓縮靜態檔的下限相同。 */
export const COMPRESSION_MIN_BYTES = 1024

type ContentEncoding = 'br' | 'gzip'

const compress: Readonly<Record<ContentEncoding, (body: Buffer) => Promise<Buffer>>> = {
	br: body => promisify(brotliCompress)(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_SIZE_HINT]: body.byteLength } }),
	gzip: body => promisify(gzip)(body, { level: 6 }),
}

/** 依 `Accept-Encoding` 選壓縮格式（RFC 9110 §12.5.3）；權重相同時用 brotli，用戶端不收時是 undefined。 */
export function acceptedEncoding(header: string | undefined): ContentEncoding | undefined {
	const weights = new Map<string, number>()
	for (const part of (header ?? '').split(',')) {
		const [name = '', ...parameters] = part.split(';').map(item => item.trim().toLowerCase())
		const weight = parameters.find(item => item.startsWith('q='))
		if (name) weights.set(name, weight === undefined ? 1 : Number(weight.slice(2)) || 0)
	}
	const weightOf = (name: ContentEncoding) => weights.get(name) ?? weights.get('*') ?? 0
	const best: ContentEncoding = weightOf('br') >= weightOf('gzip') ? 'br' : 'gzip'
	return weightOf(best) > 0 ? best : undefined
}

function isJsonBody(body: unknown): body is object {
	if (typeof body !== 'object' || body === null) return false
	const prototype: unknown = Object.getPrototypeOf(body)
	return Array.isArray(body) || prototype === Object.prototype || prototype === null
}

/**
 * 壓縮專案內容的 JSON 回應（25 §2）。只處理 `GET /api/projects/…`：登入、設定連結和新 token 的密鑰只出現在其他路由或 POST，
 * 壓縮後的大小會洩漏內容（BREACH，https://www.breachattack.com/），所以不壓縮。檔案、串流和 MCP 的回應也照原樣送出。
 */
export async function compressJsonResponse(event: H3Event, response: { body?: unknown }): Promise<void> {
	if (event.method !== 'GET' || !event.path.startsWith('/api/projects/')) return
	if (event.handled || !isJsonBody(response.body) || getResponseHeader(event, 'Content-Encoding') !== undefined) return
	const body = Buffer.from(JSON.stringify(response.body))
	if (body.byteLength < COMPRESSION_MIN_BYTES) return
	const encoding = acceptedEncoding(getRequestHeader(event, 'accept-encoding'))
	const sent = encoding === undefined ? body : await compress[encoding](body)
	if (event.handled) return
	appendResponseHeader(event, 'Vary', 'Accept-Encoding')
	if (encoding !== undefined) setResponseHeader(event, 'Content-Encoding', encoding)
	if (getResponseHeader(event, 'Content-Type') === undefined) setResponseHeader(event, 'Content-Type', 'application/json')
	response.body = sent
}
