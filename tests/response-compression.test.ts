import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'

import { createApp, createRouter, defineEventHandler, setResponseHeader, setResponseStatus, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { acceptedEncoding, compressJsonResponse } from '../src/server/response-compression'

/** API 的 JSON 回應壓縮（25 §2、D597）。 */
const large = { entries: Array.from({ length: 200 }, (_, index) => ({ id: index, title: '名詞的標題' })) }
let server: Server

beforeAll(async () => {
	const router = createRouter()
	router.use('/api/projects/demo/small', defineEventHandler(() => ({ ok: true })))
	router.use('/api/projects/demo/refused', defineEventHandler((event) => { setResponseStatus(event, 409); return large }))
	router.use('/api/projects/demo/problem', defineEventHandler((event) => { setResponseHeader(event, 'Content-Type', 'application/problem+json'); return large }))
	router.use('/api/projects/demo/file', defineEventHandler(() => Buffer.alloc(5000, 'a')))
	router.use('/api/projects/demo/text', defineEventHandler(() => 'a'.repeat(5000)))
	router.use('/api/projects/demo/encoded', defineEventHandler((event) => { setResponseHeader(event, 'Content-Encoding', 'identity'); return large }))
	router.use('/**', defineEventHandler(() => large))
	const app = createApp({ onBeforeResponse: compressJsonResponse })
	app.use(router)
	server = createServer(toNodeListener(app))
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
})

afterAll(async () => {
	await new Promise(resolve => server.close(resolve))
})

function send(path: string, encoding?: string, method = 'GET'): Promise<{ status: number | undefined; headers: IncomingHttpHeaders; body: Buffer }> {
	return new Promise((resolve, reject) => {
		const outgoing = request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path, method, headers: encoding === undefined ? {} : { 'accept-encoding': encoding } }, (incoming) => {
			const chunks: Buffer[] = []
			incoming.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => resolve({ status: incoming.statusCode, headers: incoming.headers, body: Buffer.concat(chunks) }))
		})
		outgoing.once('error', reject)
		outgoing.end()
	})
}

const plain = JSON.stringify(large)

describe('compressed API responses', () => {
	it.each([['br', brotliDecompressSync], ['gzip', gunzipSync]] as const)('sends large project JSON as %s with the same content', async (encoding, decompress) => {
		const response = await send('/api/projects/demo/semantic?limit=500', encoding)
		expect(response.headers).toMatchObject({ 'content-encoding': encoding, 'content-type': 'application/json', 'vary': 'Accept-Encoding' })
		expect(decompress(response.body).toString()).toBe(plain)
		expect(response.body.byteLength).toBeLessThan(Buffer.byteLength(plain) / 4)
	})

	it('sends the JSON as it is when the client accepts no supported encoding, and names what it varies on', async () => {
		for (const encoding of [undefined, 'identity', 'br;q=0, gzip;q=0']) {
			const response = await send('/api/projects/demo/semantic', encoding)
			expect(response.headers['content-encoding']).toBeUndefined()
			expect(response.headers).toMatchObject({ 'content-type': 'application/json', 'vary': 'Accept-Encoding' })
			expect(response.body.toString()).toBe(plain)
		}
	})

	it('keeps the status and the content type of the route', async () => {
		expect(await send('/api/projects/demo/refused', 'gzip')).toMatchObject({ status: 409, headers: { 'content-encoding': 'gzip' } })
		expect((await send('/api/projects/demo/problem', 'gzip')).headers['content-type']).toBe('application/problem+json')
	})

	it('leaves small, non-JSON and already encoded responses alone', async () => {
		const small = await send('/api/projects/demo/small', 'br, gzip')
		expect(small.headers['content-encoding']).toBeUndefined()
		expect(small.body.toString()).toBe('{"ok":true}')
		for (const path of ['file', 'text']) {
			const response = await send(`/api/projects/demo/${path}`, 'br, gzip')
			expect(response.headers['content-encoding'], path).toBeUndefined()
			expect(response.body.byteLength, path).toBe(5000)
		}
		expect((await send('/api/projects/demo/encoded', 'br, gzip')).headers['content-encoding']).toBe('identity')
	})

	it('never compresses responses that can carry a secret', async () => {
		for (const [path, method] of [['/api/auth/providers', 'GET'], ['/api/session', 'GET'], ['/api/platform/accounts', 'GET'], ['/projects/demo/mcp', 'GET'], ['/api/projects/demo/tokens', 'POST']] as const) {
			const response = await send(path, 'br, gzip', method)
			expect(response.headers['content-encoding'], `${method} ${path}`).toBeUndefined()
			expect(response.body.toString(), path).toBe(plain)
		}
	})
})

describe('acceptedEncoding', () => {
	it.each([
		[undefined, undefined],
		['', undefined],
		['gzip, deflate, br, zstd', 'br'],
		['gzip, deflate', 'gzip'],
		['GZIP', 'gzip'],
		['br;q=0.5, gzip;q=0.8', 'gzip'],
		['br;q=0, gzip', 'gzip'],
		['*', 'br'],
		['*, br;q=0', 'gzip'],
		['*;q=0', undefined],
		['deflate', undefined],
	])('%j chooses %s', (header, expected) => {
		expect(acceptedEncoding(header)).toBe(expected)
	})
})
