import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createApp, createRouter, defineEventHandler, toNodeListener } from 'h3'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer, request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import projectMcpRoute from '../server/routes/projects/[slug]/mcp'
import openChangeSetRoute from '../server/api/projects/[slug]/change-sets.post'
import {
	createLoopbackGuardHandler,
	evaluateLoopbackRequest,
	evaluateRequestGate,
	formatOriginHost,
	resolveLoopbackBindHost,
	SECURITY_HEADERS,
} from '../src/server/loopback-guard'
import { resolveNetworkConfig } from '../src/server/network-access'
import { closeServerRuntime, getServerRuntime, startServerRuntime } from '../src/server/runtime'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { projectDataLayout } from '../src/server/projects/layout'
import { createG0Project, type G0Project } from './support/g0'
import { createAccessGuardHandler } from '../src/server/access/http'
import { loadPlatformConfig, resolveSpecdeskHome, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { provisionToken } from './support/access'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { writeCurrentWorkspace } from './support/workspace-layout'

const PORT = 4321

function evaluate(method: string, path: string, headers: IncomingHttpHeaders, localPort: number | null = PORT) {
	return evaluateLoopbackRequest({ method, path, headers, localPort: localPort ?? undefined, remoteAddress: '127.0.0.1' })
}

const json = { 'content-type': 'application/json', 'content-length': '2' }

describe('loopback bind resolution', () => {
	it('defaults to 127.0.0.1 and accepts explicit loopback hosts', () => {
		expect(resolveLoopbackBindHost({})).toEqual({ ok: true, host: '127.0.0.1' })
		expect(resolveLoopbackBindHost({ HOST: '' })).toEqual({ ok: true, host: '127.0.0.1' })
		expect(resolveLoopbackBindHost({ HOST: 'localhost' })).toEqual({ ok: true, host: 'localhost' })
		expect(resolveLoopbackBindHost({ NITRO_HOST: '[::1]' })).toEqual({ ok: true, host: '::1' })
		expect(resolveLoopbackBindHost({ NITRO_HOST: '::1', HOST: '127.0.0.1' })).toEqual({ ok: true, host: '::1' })
		// Nitro binds NITRO_HOST || HOST, so an inherited HOST is irrelevant once NITRO_HOST is loopback.
		expect(resolveLoopbackBindHost({ NITRO_HOST: '127.0.0.1', HOST: 'my-mac.local' })).toEqual({ ok: true, host: '127.0.0.1' })
	})

	it('keeps a packaged server run directly loopback-only, a wildcard HOST included, and points to specdesk dev', () => {
		for (const env of [{ HOST: '0.0.0.0' }, { NITRO_HOST: '::' }, { HOST: '192.168.1.20' }, { NITRO_HOST: '10.0.0.2', HOST: '127.0.0.1' }]) {
			const result = resolveLoopbackBindHost(env)
			expect(result.ok).toBe(false)
			if (!result.ok) expect(result.message).toMatch(/listens on loopback only .* specdesk dev --host <address> --origin <url>/u)
		}
	})

	it('brackets IPv6 loopback in origins', () => {
		expect(formatOriginHost('::1')).toBe('[::1]')
		expect(formatOriginHost('127.0.0.1')).toBe('127.0.0.1')
	})
})

describe('loopback request policy', () => {
	it('accepts only loopback Host values on the bound port', () => {
		for (const host of [`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`, `LOCALHOST:${PORT}`])
			expect(evaluate('GET', '/', { host })).toBeUndefined()

		for (const host of [`attacker.test:${PORT}`, `127.0.0.1.attacker.test:${PORT}`, `192.168.1.20:${PORT}`, `0.0.0.0:${PORT}`, `127.0.0.1:${PORT + 1}`, '127.0.0.1', `user@127.0.0.1:${PORT}`, '']) {
			const rejection = evaluate('GET', '/', { host })
			expect(rejection?.status, host).toBe(421)
			expect(rejection?.body.code).toBe('request.host_rejected')
		}
		expect(evaluate('GET', '/', {})?.status).toBe(421)
	})

	it('ignores the Host port only when the caller opts out (Nuxt dev proxy)', () => {
		expect(evaluate('GET', '/', { host: 'localhost:3000' }, null)).toBeUndefined()
		expect(evaluate('GET', '/', { host: 'attacker.test:3000' }, null)?.status).toBe(421)
	})

	it('blocks DNS-rebinding Host values on /mcp, /api and SPA assets alike', () => {
		for (const path of ['/mcp', '/api/views', '/api/history/versions', '/_nuxt/entry.js', '/preview'])
			expect(evaluate('GET', path, { host: `rebind.attacker.test:${PORT}` })?.status).toBe(421)
		expect(evaluate('POST', '/mcp', { host: `rebind.attacker.test:${PORT}`, ...json })?.status).toBe(421)
	})

	it('allows same-origin and Origin-less (non-browser) mutations', () => {
		const host = `127.0.0.1:${PORT}`
		expect(evaluate('POST', '/api/views', { host, ...json })).toBeUndefined()
		expect(evaluate('POST', '/api/views', { host, origin: `http://${host}`, 'sec-fetch-site': 'same-origin', ...json })).toBeUndefined()
		expect(evaluate('PUT', '/api/views/x/spec', { host: `localhost:${PORT}`, origin: `http://localhost:${PORT}`, ...json })).toBeUndefined()
		expect(evaluate('POST', '/mcp', { host: `[::1]:${PORT}`, origin: `http://[::1]:${PORT}`, 'content-type': 'application/json; charset=utf-8', 'transfer-encoding': 'chunked' })).toBeUndefined()
		expect(evaluate('DELETE', '/mcp', { host })).toBeUndefined()
		expect(evaluate('POST', '/api/reviews/x/ready', { host, 'sec-fetch-site': 'none', ...json })).toBeUndefined()
	})

	it('blocks cross-origin mutations, including other loopback origins and opaque origins', () => {
		const host = `127.0.0.1:${PORT}`
		for (const origin of ['https://attacker.test', `http://localhost:${PORT}`, 'http://127.0.0.1:5173', `https://127.0.0.1:${PORT}`, 'null', 'not a url']) {
			for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
				const rejection = evaluate(method, '/api/views', { host, origin, ...json })
				expect(rejection?.status, `${method} ${origin}`).toBe(403)
				expect(rejection?.body.code).toBe('request.origin_rejected')
			}
		}
		expect(evaluate('POST', '/mcp', { host, origin: 'https://attacker.test', ...json })?.status).toBe(403)
	})

	it('blocks Sec-Fetch-Site cross-site and same-site mutations', () => {
		const host = `127.0.0.1:${PORT}`
		for (const site of ['cross-site', 'same-site']) {
			const rejection = evaluate('POST', '/api/reviews', { host, 'sec-fetch-site': site, ...json })
			expect(rejection?.status).toBe(403)
			expect(rejection?.body.code).toBe('request.cross_site_rejected')
		}
	})

	it('applies Origin and Sec-Fetch-Site to every /mcp method but not to safe /api reads', () => {
		const host = `127.0.0.1:${PORT}`
		expect(evaluate('GET', '/mcp', { host, origin: 'https://attacker.test' })?.status).toBe(403)
		expect(evaluate('GET', '/mcp', { host, 'sec-fetch-site': 'cross-site' })?.status).toBe(403)
		// P0-17：專案的 MCP 端點 `/projects/<slug>/mcp`，路徑的各種寫法都算（D186、29 §3）。
		for (const path of ['/projects/p/mcp', '//projects/p/mcp', '/projects//p/mcp', '/projects/p/mcp/', '/projects/p/mcp?x=1', '/projects/p/mcp/extra']) {
			expect(evaluate('GET', path, { host, origin: 'https://attacker.test' })?.status, path).toBe(403)
			expect(evaluate('GET', path, { host, 'sec-fetch-site': 'cross-site' })?.status, path).toBe(403)
		}
		// 名稱裡剛好有 mcp 的其他路徑不算。
		expect(evaluate('GET', '/projects/p/mcpx', { host, origin: 'https://attacker.test' })).toBeUndefined()
		expect(evaluate('GET', '/api/projects/p/mcp', { host, origin: 'https://attacker.test' })).toBeUndefined()
		expect(evaluate('GET', '/api/health', { host, origin: 'https://attacker.test', 'sec-fetch-site': 'cross-site' })).toBeUndefined()
	})

	it('requires application/json for mutation bodies (no simple-request form or text posts)', () => {
		const host = `127.0.0.1:${PORT}`
		for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/json-patch+json']) {
			const rejection = evaluate('POST', '/api/views', { host, 'content-type': contentType, 'content-length': '10' })
			expect(rejection?.status, contentType).toBe(415)
			expect(rejection?.body.code).toBe('request.content_type_rejected')
		}
		expect(evaluate('POST', '/api/views', { host, 'content-length': '10' })?.status).toBe(415)
		expect(evaluate('POST', '/api/reviews/x/ready', { host, 'content-length': '0' })).toBeUndefined()
	})

	// D251：上傳、替換 Asset 的兩條路由另外接受原始位元組。octet-stream 不是 CORS 的簡單請求類型（跨站要先 preflight，specdesk 不回
	// CORS header），所以只開這兩條，其他路由和其他簡單請求的類型照舊拒絕。
	it('also takes application/octet-stream, and only it, on the two Asset upload routes (D251)', () => {
		const host = `127.0.0.1:${PORT}`
		const binary = { host, 'content-type': 'application/octet-stream', 'content-length': '10' }
		const upload = '/api/projects/p/change-sets/01970000-0000-7000-8000-000000000001/assets'
		const replace = `${upload}/01970000-0000-7000-8000-000000000002/content`
		expect(evaluate('POST', `${upload}?name=a.png&mediaType=image%2Fpng`, binary)).toBeUndefined()
		expect(evaluate('PUT', `${replace}?expectedRevision=r`, binary)).toBeUndefined()
		expect(evaluate('POST', upload, { ...binary, 'transfer-encoding': 'chunked', 'content-length': undefined })).toBeUndefined()
		// 其他方法、其他路徑（包括多一段、`..` 段落、去掉 query 之後才比對）：照舊只接受 JSON。
		for (const [method, path] of [['PUT', upload], ['POST', replace], ['PATCH', `${upload}/x`], ['POST', '/api/projects/p/change-sets'], ['POST', `${upload}/x/restore`], ['POST', `${upload}/`], ['POST', `/api/projects/p/change-sets/../assets`], ['POST', `/api/projects/p/change-sets/%2E%2E/assets`], ['POST', `/api/x/projects/p/change-sets/c/assets`], ['POST', `/api/views?x=/api/projects/p/change-sets/c/assets`]] as const)
			expect(evaluate(method, path, binary)?.body.code, `${method} ${path}`).toBe('request.content_type_rejected')
		// 這兩條路由上，簡單請求的類型（表單、文字）一樣拒絕。
		for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x'])
			expect(evaluate('POST', upload, { ...binary, 'content-type': contentType })?.body.code, contentType).toBe('request.content_type_rejected')
		// Origin 和 Sec-Fetch-Site 照常檢查。
		expect(evaluate('POST', upload, { ...binary, origin: 'https://attacker.test' })?.body.code).toBe('request.origin_rejected')
		expect(evaluate('POST', upload, { ...binary, 'sec-fetch-site': 'cross-site' })?.body.code).toBe('request.cross_site_rejected')
	})
})

describe('request gate with configured origins', () => {
	const network = resolveNetworkConfig({ host: '0.0.0.0', origins: ['https://specdesk.corp.example', 'http://10.0.0.5:3000', 'http://specdesk-lan.test:8080', 'http://localhost:8443'], port: PORT })
	if (!network.ok) throw new Error(network.message)
	const origins = network.value.origins
	const gate = (method: string, path: string, headers: IncomingHttpHeaders, remoteAddress = '192.168.1.20') =>
		evaluateRequestGate({ method, path, headers, localPort: PORT, remoteAddress, origins })

	it('keeps the loopback default when no origin is configured', () => {
		expect(evaluateRequestGate({ method: 'GET', path: '/', headers: { host: `127.0.0.1:${PORT}` }, localPort: PORT, remoteAddress: '127.0.0.1' })).toMatchObject({ ok: true, origin: { origin: `http://127.0.0.1:${PORT}`, kind: 'loopback' } })
		expect(evaluateRequestGate({ method: 'GET', path: '/', headers: { host: `specdesk.corp.example` }, localPort: PORT, remoteAddress: '127.0.0.1' })).toMatchObject({ ok: false, rejection: { status: 421 } })
	})

	it('matches a configured host and port, and a port-less Host to the one default-port origin', () => {
		expect(gate('GET', '/', { host: 'specdesk.corp.example' })).toMatchObject({ ok: true, origin: { origin: 'https://specdesk.corp.example', kind: 'configured', scheme: 'https', loopbackHost: false } })
		expect(gate('GET', '/', { host: 'SPECDESK.corp.example:443' })).toMatchObject({ ok: true, origin: { origin: 'https://specdesk.corp.example' } })
		expect(gate('GET', '/', { host: '10.0.0.5:3000' })).toMatchObject({ ok: true, origin: { origin: 'http://10.0.0.5:3000', scheme: 'http' } })
		expect(gate('GET', '/', { host: 'specdesk-lan.test:8080' })).toMatchObject({ ok: true, origin: { origin: 'http://specdesk-lan.test:8080' } })
		// A port-less Host means the scheme's default port; these origins use other ports.
		for (const host of ['10.0.0.5', 'specdesk-lan.test', 'specdesk.corp.example:80', 'specdesk.corp.example:3000', '10.0.0.5:8080'])
			expect(gate('GET', '/', { host }), host).toMatchObject({ ok: false, rejection: { status: 421, body: { code: 'request.host_rejected' } } })
	})

	it('still refuses a foreign Host on every path', () => {
		for (const path of ['/', '/mcp', '/api/views', '/_nuxt/entry.js'])
			for (const host of ['rebind.attacker.test', `attacker.test:${PORT}`, 'specdesk.corp.example.attacker.test', `0.0.0.0:${PORT}`, `192.168.1.20:${PORT}`, 'user@specdesk.corp.example'])
				expect(gate('GET', path, { host }), `${host} ${path}`).toMatchObject({ ok: false, rejection: { status: 421 } })
	})

	it('accepts a loopback Host only from a loopback peer', () => {
		for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '127.8.9.10'])
			expect(gate('GET', '/', { host: `localhost:${PORT}` }, peer), String(peer)).toMatchObject({ ok: true, origin: { kind: 'loopback' } })
		for (const peer of ['192.168.1.20', '10.0.0.7', '::ffff:10.0.0.7', 'fe80::1']) {
			for (const host of [`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`, 'localhost:8443'])
				expect(gate('GET', '/', { host }, peer), `${host} from ${peer}`).toMatchObject({ ok: false, rejection: { status: 421, body: { code: 'request.host_rejected' } } })
		}
		// A configured origin on a loopback host name is a loopback origin, also for the peer check.
		expect(gate('GET', '/', { host: 'localhost:8443' }, '127.0.0.1')).toMatchObject({ ok: true, origin: { kind: 'configured', loopbackHost: true } })
	})

	it('fails closed for a connection without a peer address unless the server listens on a Unix socket', () => {
		const loopbackHost = { method: 'GET', path: '/', headers: { host: `127.0.0.1:${PORT}` }, localPort: PORT, origins }
		expect(evaluateRequestGate(loopbackHost)).toMatchObject({ ok: false, rejection: { status: 421 } })
		expect(evaluateRequestGate({ ...loopbackHost, remoteAddress: '' })).toMatchObject({ ok: false, rejection: { status: 421 } })
		expect(evaluateRequestGate({ ...loopbackHost, localSocket: true })).toMatchObject({ ok: true, origin: { kind: 'loopback' } })
		// A configured origin does not depend on the peer.
		expect(evaluateRequestGate({ ...loopbackHost, headers: { host: 'specdesk.corp.example' } })).toMatchObject({ ok: true })
	})

	it('refuses a request with more than one Host header', () => {
		for (const rawHeaders of [['Host', 'specdesk.corp.example', 'Host', 'rebind.attacker.test'], ['host', `127.0.0.1:${PORT}`, 'HOST', `127.0.0.1:${PORT}`]]) {
			expect(evaluateRequestGate({ method: 'GET', path: '/', headers: { host: rawHeaders[1] }, rawHeaders, localPort: PORT, remoteAddress: '127.0.0.1', origins }))
				.toMatchObject({ ok: false, rejection: { status: 400, body: { code: 'request.host_rejected' } } })
		}
		expect(evaluateRequestGate({ method: 'GET', path: '/', headers: { host: 'specdesk.corp.example' }, rawHeaders: ['Host', 'specdesk.corp.example', 'Accept', '*/*'], localPort: PORT, remoteAddress: '192.168.1.20', origins })).toMatchObject({ ok: true })
	})

	it('requires a present Origin to equal the matched origin, scheme and port included, and allows a missing one', () => {
		expect(gate('POST', '/api/views', { host: 'specdesk.corp.example', origin: 'https://specdesk.corp.example', ...json })).toMatchObject({ ok: true })
		expect(gate('POST', '/api/views', { host: 'specdesk.corp.example', ...json })).toMatchObject({ ok: true })
		expect(gate('POST', '/mcp', { host: '10.0.0.5:3000', ...json })).toMatchObject({ ok: true })
		expect(gate('GET', '/mcp', { host: '10.0.0.5:3000', origin: 'http://10.0.0.5:3000' })).toMatchObject({ ok: true })
		for (const [host, origin] of [
			['specdesk.corp.example', 'http://specdesk.corp.example'],
			['specdesk.corp.example', 'https://specdesk.corp.example:8443'],
			['10.0.0.5:3000', 'https://10.0.0.5:3000'],
			['10.0.0.5:3000', 'http://specdesk-lan.test:8080'],
			['specdesk-lan.test:8080', 'https://specdesk.corp.example'],
			['specdesk.corp.example', `http://127.0.0.1:${PORT}`],
		]) {
			for (const path of ['/api/views', '/mcp'])
				expect(gate('POST', path, { host, origin, ...json }), `${host} ${origin} ${path}`).toMatchObject({ ok: false, rejection: { status: 403, body: { code: 'request.origin_rejected' } } })
		}
	})

	it('never takes the origin or the scheme from forwarding headers', () => {
		const forwarded = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'specdesk.corp.example', 'x-forwarded-port': '443', forwarded: 'proto=https;host=specdesk.corp.example' }
		expect(gate('GET', '/', { host: 'rebind.attacker.test', ...forwarded })).toMatchObject({ ok: false, rejection: { status: 421 } })
		expect(gate('GET', '/', { host: '10.0.0.5:3000', ...forwarded })).toMatchObject({ ok: true, origin: { origin: 'http://10.0.0.5:3000', scheme: 'http' } })
		expect(gate('POST', '/api/views', { host: '10.0.0.5:3000', origin: 'https://specdesk.corp.example', ...forwarded, ...json })).toMatchObject({ ok: false, rejection: { status: 403 } })
	})
})

describe('guard handler on a Unix domain socket (the Nuxt development worker)', () => {
	let directory: string
	const servers: Server[] = []

	beforeAll(async () => {
		directory = await mkdtemp(join(tmpdir(), 'specdesk-guard-socket-'))
	})

	afterAll(async () => {
		await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))))
		await rm(directory, { recursive: true, force: true })
	})

	/** Serves `/` behind the guard on a Unix socket, whose connections have no peer address. */
	async function socketServer(name: string, options: Parameters<typeof createLoopbackGuardHandler>[0]) {
		const app = createApp()
		app.use(createLoopbackGuardHandler(options))
		app.use(defineEventHandler(() => 'ok'))
		const server = createServer(toNodeListener(app))
		servers.push(server)
		const socketPath = join(directory, `${name}.sock`)
		await new Promise<void>(resolve => server.listen(socketPath, resolve))
		return (host: string) => new Promise<number>((resolve, reject) => {
			const req = httpRequest({ socketPath, path: '/', headers: { host } }, (res) => { res.resume(); res.once('end', () => resolve(res.statusCode ?? 0)) })
			req.once('error', reject)
			req.end()
		})
	}

	it('accepts an address-less loopback peer when localSocket is set, as in dev mode', async () => {
		const dev = await socketServer('dev', { anyPort: true, localSocket: true })
		expect(await dev('localhost:3000')).toBe(200)
		expect(await dev('127.0.0.1:4000')).toBe(200)
		expect(await dev('rebind.attacker.test:3000')).toBe(421)
	})

	it('refuses an address-less peer without localSocket', async () => {
		const strict = await socketServer('strict', { anyPort: true })
		expect(await strict('localhost:3000')).toBe(421)
	})
})

describe('loopback guard on a live h3 server with the real project MCP and /api routes', () => {
	let root: string
	let g0: G0Project
	let server: Server
	let port: number
	let token: string
	let database: TestDatabaseTarget
	const previousOrigin = process.env.SPECDESK_SERVER_ORIGIN

	beforeAll(async () => {
		// 專案的路由讀平台資料庫裡的專案（P0-06），和實際的伺服器一樣要有平台資料庫。
		database = await createTestDatabase('sqlite')
		setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
		await startPlatformDatabase(database.config)
		// P0-09：專案由 G0 建立（本機的 bare repo），Workspace 在資料目錄裡的 clone。
		g0 = await createG0Project({ projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }, {
			prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')),
		})
		root = await realpath(g0.workspaceRoot)
		startServerRuntime({ projects: getProjectService })
		process.env.SPECDESK_SERVER_ORIGIN = 'http://127.0.0.1:1'
		token = await provisionToken(root, { nickname: 'claude', kind: 'agent' })

		const app = createApp()
		app.use(createLoopbackGuardHandler())
		app.use(createAccessGuardHandler())
		const router = createRouter()
		router.use('/projects/:slug/mcp', projectMcpRoute)
		// 原本用 POST /api/views；View 路由隨後續階段的程式碼移出版控（D188），改用專案的寫入路由（開變更集）。
		router.post('/api/projects/:slug/change-sets', openChangeSetRoute)
		router.get('/', defineEventHandler(event => {
			event.node.res.setHeader('content-type', 'text/html')
			return '<!doctype html><title>Workbench</title>'
		}))
		app.use(router)
		server = createServer(toNodeListener(app))
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		port = (server.address() as AddressInfo).port
	})

	afterAll(async () => {
		await new Promise<void>(resolve => server.close(() => resolve()))
		await closeServerRuntime()
		await closePlatformDatabase()
		resetAccountService()
		resetProjectService()
		setPlatformConfig(undefined)
		await database.dispose()
		if (previousOrigin === undefined) delete process.env.SPECDESK_SERVER_ORIGIN
		else process.env.SPECDESK_SERVER_ORIGIN = previousOrigin
		await rm(projectDataLayout(resolveSpecdeskHome(), g0.projectId).root, { recursive: true, force: true })
		await g0.remote.dispose()
	})

	function send(method: string, path: string, headers: OutgoingHttpHeaders, body?: string) {
		return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
			const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
				let text = ''
				res.setEncoding('utf8').on('data', chunk => text += chunk).on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }))
			})
			req.once('error', reject)
			req.end(body)
		})
	}

	const initialize = JSON.stringify({
		jsonrpc: '2.0',
		id: 1,
		method: 'initialize',
		params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rebind', version: '1' } },
	})
	const mcpHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
	const changeSetBody = JSON.stringify({ title: 'Should never open' })
	const changeSetsPath = () => `/api/projects/${g0.slug}/change-sets`
	const openTitles = async () => (await getServerRuntime().changeSets.list(g0.projectId, { kind: 'account', accountId: g0.adminAccountId }, { states: ['open', 'merged', 'abandoned'] })).map(changeSet => changeSet.title)

	it('blocks a DNS-rebinding Host on the project MCP endpoint before the MCP handler runs', async () => {
		const response = await send('POST', `/projects/${g0.slug}/mcp`, { ...mcpHeaders, host: `rebind.attacker.test:${port}` }, initialize)
		expect(response.status).toBe(421)
		expect(response.headers['content-type']).toMatch(/application\/json/u)
		expect(JSON.parse(response.body)).toMatchObject({ status: 'rejected', code: 'request.host_rejected' })
		expect(response.headers['access-control-allow-origin']).toBeUndefined()
	})

	it('blocks a cross-origin browser POST to the project MCP endpoint', async () => {
		const response = await send('POST', `/projects/${g0.slug}/mcp`, { ...mcpHeaders, origin: 'https://attacker.test', 'sec-fetch-site': 'cross-site' }, initialize)
		expect(response.status).toBe(403)
		expect(response.headers['access-control-allow-origin']).toBeUndefined()
	})

	it('keeps Origin-less MCP clients working', async () => {
		const client = new Client({ name: 'specdesk-loopback-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2_000 } } })
		try {
			await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/projects/${g0.slug}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
			const tools = await client.listTools()
			expect(tools.tools.some(tool => tool.name === 'get_identity')).toBe(true)
		}
		finally { await client.close() }
	})

	it('blocks cross-origin, cross-site and non-JSON /api mutations without touching the project', async () => {
		const crossOrigin = await send('POST', changeSetsPath(), { 'content-type': 'application/json', authorization: `Bearer ${token}`, origin: 'https://attacker.test' }, changeSetBody)
		expect(crossOrigin.status).toBe(403)
		expect(JSON.parse(crossOrigin.body)).toMatchObject({ code: 'request.origin_rejected' })
		const crossSite = await send('POST', changeSetsPath(), { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'sec-fetch-site': 'cross-site' }, changeSetBody)
		expect(crossSite.status).toBe(403)
		const formPost = await send('POST', changeSetsPath(), { 'content-type': 'text/plain', authorization: `Bearer ${token}` }, changeSetBody)
		expect(formPost.status).toBe(415)
		const rebind = await send('POST', changeSetsPath(), { 'content-type': 'application/json', authorization: `Bearer ${token}`, host: `attacker.test:${port}` }, changeSetBody)
		expect(rebind.status).toBe(421)
		expect(await openTitles()).not.toContain('Should never open')
	})

	it('lets Origin-less and same-origin JSON /api mutations through the gate to the route', async () => {
		// The body is not valid, so the route itself answers 400: the gate let both requests through.
		const sameOrigin = await send('POST', changeSetsPath(), { 'content-type': 'application/json', authorization: `Bearer ${token}`, origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' }, '{}')
		expect(sameOrigin.status).toBe(400)
		const noOrigin = await send('POST', changeSetsPath(), { 'content-type': 'application/json', authorization: `Bearer ${token}` }, '{}')
		expect(noOrigin.status).toBe(400)
	})

	it('answers 400 to a request with two Host headers, which Node would otherwise reduce to the first', async () => {
		const response = await new Promise<string>((resolve, reject) => {
			const socket = connect(port, '127.0.0.1')
			let text = ''
			socket.setEncoding('utf8').on('data', chunk => text += chunk).once('end', () => resolve(text)).once('error', reject)
			socket.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: rebind.attacker.test\r\nConnection: close\r\n\r\n`)
		})
		expect(response).toMatch(/^HTTP\/1\.1 400 /u)
		expect(response).toContain('"code":"request.host_rejected"')
	})

	it('sends framing protection and no CORS headers on HTML responses', async () => {
		const response = await send('GET', '/', {})
		expect(response.status).toBe(200)
		for (const [name, value] of Object.entries(SECURITY_HEADERS))
			expect(response.headers[name.toLowerCase()]).toBe(value)
		expect(Object.keys(response.headers).filter(name => name.startsWith('access-control-'))).toEqual([])
	})
})
