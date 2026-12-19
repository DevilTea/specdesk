import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'

import { createApp, createRouter, eventHandler, toNodeListener } from 'h3'
import { afterEach, describe, expect, it } from 'vitest'

import { inferMediaType } from '../app/utils/asset-media-type'
import { acceptsBinaryBody } from '../src/server/binary-body-routes'
import { readCappedBody } from '../src/server/capped-body'
import { replaceAssetForHttp, uploadAssetForHttp } from '../src/server/assets-http'
import { AssetError, tooLargeMessage, type AssetService } from '../src/server/projects/assets'

// 驗收依據（D251，20 §8、24 §1）：Workbench 上傳 Asset 的 body 是原始位元組，大小上限（D249）在讀 body 時就生效，不先整個讀進
// 記憶體；超過時不再讀內容，只告訴服務內容超過上限，由服務照 MCP 的順序（權限、名稱、類型）以 `asset.too_large` 拒絕，和 MCP 一樣
// 記進被拒的計數（D251「大小上限和類型檢查也相同」、D480）。這裡測讀 body 的上限和路由的前置檢查，權限、類型和 revision 的行為在
// `platform-projects-assets-http.test.ts` 打真正的伺服器。

/** 假的 request：headers 加上可以分段寫入的 body。 */
function fakeRequest(headers: Record<string, string>): IncomingMessage & PassThrough {
	return Object.assign(new PassThrough(), { headers }) as unknown as IncomingMessage & PassThrough
}

describe('reading a capped request body', () => {
	it('keeps the whole body when it fits, chunked or declared', async () => {
		const chunked = fakeRequest({ 'transfer-encoding': 'chunked' })
		const read = readCappedBody(chunked, 8, { drainBytes: 4, drainMs: 1_000 })
		chunked.write(Buffer.from('1234'))
		chunked.end(Buffer.from('5678'))
		expect(await read).toEqual(Buffer.from('12345678'))
	})

	it('stops keeping a chunked body once it passes the limit and gives up after the drain allowance', async () => {
		const request = fakeRequest({ 'transfer-encoding': 'chunked' })
		const read = readCappedBody(request, 8, { drainBytes: 4, drainMs: 60_000 })
		request.write(Buffer.from('12345678'))
		request.write(Buffer.from('9'))
		// 超過上限之後還在讀（丟掉），超過丟棄量就不再等 body 結束。
		request.write(Buffer.from('abcd'))
		expect(await read).toBeUndefined()
	})

	it('refuses a body that ends over the limit, and one declared over the limit without waiting for it', async () => {
		const over = fakeRequest({ 'transfer-encoding': 'chunked' })
		const read = readCappedBody(over, 8, { drainBytes: 64, drainMs: 60_000 })
		over.end(Buffer.from('123456789'))
		expect(await read).toBeUndefined()
		// 宣告的長度超過上限加丟棄量：一個位元組都不讀，body 永遠不來也立刻回答。
		const declared = fakeRequest({ 'content-length': String(8 + 64 + 1) })
		expect(await readCappedBody(declared, 8, { drainBytes: 64, drainMs: 60_000 })).toBeUndefined()
		// 宣告的長度超過上限、在丟棄量之內：讀完丟掉，不保留內容。
		const drained = fakeRequest({ 'content-length': '12' })
		const drainedRead = readCappedBody(drained, 8, { drainBytes: 64, drainMs: 60_000 })
		drained.end(Buffer.from('123456789012'))
		expect(await drainedRead).toBeUndefined()
	})

	it('gives up on a body that stops arriving after the limit once the drain time is over', async () => {
		const request = fakeRequest({ 'transfer-encoding': 'chunked' })
		const read = readCappedBody(request, 8, { drainBytes: 1024, drainMs: 20 })
		request.write(Buffer.from('123456789'))
		expect(await read).toBeUndefined()
	})
})

describe('the routes that take raw bytes (D251)', () => {
	it('matches only the upload and replace routes', () => {
		expect(acceptsBinaryBody('POST', '/api/projects/p/change-sets/c/assets')).toBe(true)
		expect(acceptsBinaryBody('post', '/api/projects/p/change-sets/c/assets?name=x')).toBe(true)
		expect(acceptsBinaryBody('PUT', '/api/projects/p/change-sets/c/assets/a/content')).toBe(true)
		expect(acceptsBinaryBody('GET', '/api/projects/p/change-sets/c/assets')).toBe(false)
		expect(acceptsBinaryBody('PUT', '/api/projects/p/change-sets/c/assets/a')).toBe(false)
		expect(acceptsBinaryBody('POST', '/api/projects/p/change-sets/c/assets/a/content')).toBe(false)
		expect(acceptsBinaryBody('POST', '/api/projects//change-sets/c/assets')).toBe(false)
		expect(acceptsBinaryBody('POST', '/api/projects/./change-sets/c/assets')).toBe(false)
		expect(acceptsBinaryBody('POST', 'api/projects/p/change-sets/c/assets')).toBe(false)
	})

	/** 只有 `maxBytes` 和記下呼叫的假服務；路由在 body 不對時不能呼叫它。內容超過上限（`oversized`）時照真的服務以 `asset.too_large` 拒絕。 */
	function fakeService(max: number) {
		const calls: unknown[] = []
		const answer = (args: unknown[]) => {
			calls.push(args)
			const oversized = (args.find(arg => typeof arg === 'object' && arg !== null && 'oversized' in arg) as { oversized?: { declaredBytes?: number } } | undefined)?.oversized
			if (oversized) throw new AssetError('asset.too_large', tooLargeMessage(oversized.declaredBytes, max))
			return { written: true }
		}
		const service = {
			maxBytes: () => max,
			upload: async (...args: unknown[]) => answer(args),
			replace: async (...args: unknown[]) => answer(args),
		} as unknown as AssetService
		return { service, calls }
	}

	const servers: Server[] = []
	afterEach(async () => {
		for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()))
	})

	/** 真正的 Node 伺服器（讀 body 的是 Node 的 request 串流，和 Nitro 的 node-server 一樣）。 */
	async function app(service: AssetService): Promise<(request: Request) => Promise<Response>> {
		const h3 = createApp()
		h3.use(eventHandler((event) => { event.context.specdeskPrincipal = { type: 'account', account: { id: 'a', username: 'a', displayName: 'A', admin: false }, credential: 'session', credentialId: 's' } }))
		const router = createRouter()
		router.post('/p/:slug/:changeSetId', eventHandler(event => uploadAssetForHttp(event, { assets: () => service })))
		router.put('/p/:slug/:changeSetId/:assetId', eventHandler(event => replaceAssetForHttp(event, { assets: () => service })))
		h3.use(router)
		const server = createServer(toNodeListener(h3))
		servers.push(server)
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		return request => fetch(new Request(request.url.replace('http://localhost', origin), request))
	}

	it('stops reading a body over the limit and lets the service refuse it with 413 asset.too_large, chunked bodies included', async () => {
		const { service, calls } = fakeService(8)
		const handle = await app(service)
		// 沒有 Content-Length 的串流（chunked）。
		const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(5)); controller.enqueue(new Uint8Array(5)); controller.close() } })
		const chunked = await handle(new Request('http://localhost/p/s/c?name=a&mediaType=image%2Fpng', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: stream, duplex: 'half' } as RequestInit))
		expect(chunked.status).toBe(413)
		expect(chunked.headers.get('connection')).toBe('close')
		expect(await chunked.json()).toMatchObject({ code: 'asset.too_large', diagnostics: [{ code: 'asset.too_large' }] })
		const declared = await handle(new Request('http://localhost/p/s/c/a?expectedRevision=r&mediaType=image%2Fpng', { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(9) }))
		expect(declared.status).toBe(413)
		expect(declared.headers.get('connection')).toBe('close')
		expect((await declared.json() as { message: string }).message).toContain('at most 8 bytes')
		// 服務拿到的是「超過上限」（有 Content-Length 時帶宣告的大小），不是內容。
		expect(calls).toEqual([
			['s', 'c', { name: 'a', mediaType: 'image/png', oversized: {} }, { kind: 'account', accountId: 'a' }],
			['s', 'c', 'a', { expectedRevision: 'r', mediaType: 'image/png', oversized: expect.any(Object) }, { kind: 'account', accountId: 'a' }],
		])
		calls.length = 0
		// 剛好在上限內的才交給服務，內容是原始位元組，名稱和類型照 query。
		const fits = await handle(new Request('http://localhost/p/s/c?name=%E5%9C%96.png&mediaType=image%2Fpng', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) }))
		expect(fits.status).toBe(201)
		expect(calls).toEqual([['s', 'c', { name: '圖.png', mediaType: 'image/png', content: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]) }, { kind: 'account', accountId: 'a' }]])
	})

	it('takes only application/octet-stream bodies, never JSON or form bodies', async () => {
		const { service, calls } = fakeService(1024)
		const handle = await app(service)
		for (const contentType of ['application/json', 'multipart/form-data; boundary=x', 'text/plain']) {
			const response = await handle(new Request('http://localhost/p/s/c?name=a&mediaType=image%2Fpng', { method: 'POST', headers: { 'content-type': contentType }, body: '{}' }))
			expect(response.status, contentType).toBe(415)
			expect(await response.json()).toMatchObject({ code: 'request.content_type_rejected' })
		}
		expect(calls).toEqual([])
	})
})

describe('the type the Workbench declares for an upload (D249)', () => {
	it('takes the browser\'s type, else the extension\'s, else none so the person chooses', () => {
		expect(inferMediaType({ name: 'a.bin', type: 'image/png' })).toBe('image/png')
		expect(inferMediaType({ name: 'photo.PNG', type: '' })).toBe('image/png')
		expect(inferMediaType({ name: 'scan.jpeg', type: 'application/octet-stream' })).toBe('image/jpeg')
		expect(inferMediaType({ name: 'logo', type: '' })).toBeUndefined()
		expect(inferMediaType({ name: 'data.xyz', type: '' })).toBeUndefined()
		expect(inferMediaType({ name: 'x.constructor', type: '' })).toBeUndefined()
	})
})
