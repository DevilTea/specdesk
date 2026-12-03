import type { IncomingMessage } from 'node:http'

/**
 * 有上限的 request body（MCP 的 `/projects/<slug>/mcp`、Workbench 上傳 Asset 的原始位元組，D251）。
 *
 * - `Content-Length` 宣告的長度超過「上限 + 丟棄量」時，一個位元組都不讀，直接回傳 undefined。
 * - 宣告的長度超過上限、或沒有宣告（chunked）而實際讀到的超過上限時，不再保留內容，但繼續讀完丟掉（最多再讀 `drainBytes`、
 *   等 `drainMs`），免得 client 還在送 body 時連線就被關掉、收不到 413；超過丟棄量或時間就停止讀取，回傳 undefined。
 * - 保留的內容一定不超過上限，所以記憶體用量和上限成正比，不和 client 送了多少成正比。
 * - client 斷線（`error`）也回傳 undefined。
 */
export type CappedBodyOptions = Readonly<{
	/** 超過上限之後最多再讀多少丟掉。 */
	drainBytes: number
	/** 超過上限之後最多再等多久（毫秒）。 */
	drainMs: number
}>

/** 超過上限之後預設最多再讀多少丟掉、等多久；再多就不等了，回應之後關掉連線。 */
export const BODY_DRAIN_BYTES = 16 * 1024 * 1024
export const BODY_DRAIN_MS = 5_000

export function readCappedBody(req: IncomingMessage, max: number, options: CappedBodyOptions): Promise<Buffer | undefined> {
	const declared = Number(req.headers['content-length'])
	if (Number.isFinite(declared) && declared > max + options.drainBytes) return Promise.resolve(undefined)
	return new Promise((resolve) => {
		const chunks: Buffer[] = []
		let size = 0
		let over = false
		let timer: NodeJS.Timeout | undefined
		const finish = (value: Buffer | undefined) => {
			if (timer) clearTimeout(timer)
			req.off('data', onData)
			req.off('end', onEnd)
			req.off('error', onError)
			resolve(value)
		}
		const startDraining = () => {
			over = true
			chunks.length = 0
			timer = setTimeout(() => {
				req.pause()
				finish(undefined)
			}, options.drainMs)
		}
		const onData = (chunk: Buffer | string) => {
			size += chunk.length
			if (!over && size > max) startDraining()
			if (!over) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
			else if (size > max + options.drainBytes) {
				req.pause()
				finish(undefined)
			}
		}
		const onEnd = () => finish(over ? undefined : Buffer.concat(chunks))
		const onError = () => finish(undefined)
		if (Number.isFinite(declared) && declared > max) startDraining()
		req.on('data', onData)
		req.on('end', onEnd)
		req.on('error', onError)
	})
}
