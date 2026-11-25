import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import mcpRoute from '../server/routes/mcp'
import eventsRoute from '../server/api/events.get'
import sessionDeleteRoute from '../server/api/session.delete'
import signInRoute from '../server/api/auth/sign-in.post'
import lockDeleteRoute from '../server/api/locks/[kind]/[key].delete'
import memberPatchRoute from '../server/api/access/members/[id].patch'
import accessPresetsGetRoute from '../server/api/access-presets/index.get'
import accessPresetsPutRoute from '../server/api/access-presets/index.put'
import { createAccessGuardHandler } from '../src/server/access/http'
import { parseCredential } from '../src/server/access/credentials'
import { removeMember, revokeToken } from '../src/server/access/roster'
import { AccessStore } from '../src/server/access/store'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { closeServerRuntime, startServerRuntime, transitionalProject } from '../src/server/runtime'
import { bearer, provisionToken } from './support/access'
import { provisionAccount, signIn } from './support/accounts'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectService } from '../src/server/platform-projects'
import { transitionalProjectId } from '../src/server/projects/transitional'
import { cliActor } from '../src/cli/platform-database'
import { writeCurrentWorkspace } from './support/workspace-layout'

/**
 * The change-event stream end to end over the real routes, the request gates and the access guard
 * (Feature "Live refresh" 01a111e4-0315-7755-b867-e3c7b50d22e6, Clause 01a114ec-e839-7b11-957c-41c88b692e12).
 * View、Review 和 Product Kit 的寫入路由隨後續階段的程式碼移出版控（D188），它們的事件測試一併移除。
 */
const VIEW_ID = '22222222-2222-4222-8222-222222222222'

let root: string
let server: Server
let origin: string
let ownerCookie: string
let agentToken: string
let database: TestDatabaseTarget
const previous = { origin: process.env.SPECDESK_SERVER_ORIGIN }

beforeAll(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'specdesk-live-events-')))
	await writeCurrentWorkspace(root, { i18n: { defaultLocale: 'en-US' }, viewports: {}, themes: {} })
	// P0-06：和實際的伺服器一樣用平台資料庫查專案，開著的串流依專案成員檢查。
	startServerRuntime({ transitionalWorkspaceRoot: root, projects: getProjectService })
	// 人在 Workbench 用平台帳號登入（P0-05）：平台設定和平台資料庫跟實際的伺服器一樣先準備好。
	database = await createTestDatabase('sqlite')
	setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
	await startPlatformDatabase(database.config)
	const app = createApp()
	app.use(createLoopbackGuardHandler())
	app.use(createAccessGuardHandler(() => transitionalProject().then(project => project.access())))
	const router = createRouter()
	router.use('/mcp', mcpRoute)
	router.get('/api/events', eventsRoute)
	router.delete('/api/session', sessionDeleteRoute)
	router.post('/api/auth/sign-in', signInRoute)
	router.delete('/api/locks/:kind/:key', lockDeleteRoute)
	router.patch('/api/access/members/:id', memberPatchRoute)
	router.get('/api/access-presets', accessPresetsGetRoute)
	router.put('/api/access-presets', accessPresetsPutRoute)
	app.use(router)
	server = createServer(toNodeListener(app))
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	process.env.SPECDESK_SERVER_ORIGIN = origin
	agentToken = await provisionToken(root, { nickname: 'claude', kind: 'agent', preset: 'editor' })
	const cookie = await signIn(origin, await provisionAccount(root, { nickname: 'lead', preset: 'owner', accounts: await getAccountService() }))
	ownerCookie = `${cookie.name}=${cookie.value}`
})

afterAll(async () => {
	await closeServerRuntime()
	server.closeAllConnections()
	await new Promise<void>(resolve => server.close(() => resolve()))
	await closePlatformDatabase()
	resetAccountService()
	setPlatformConfig(undefined)
	await database.dispose()
	for (const [name, value] of [['SPECDESK_SERVER_ORIGIN', previous.origin]] as const) {
		if (value === undefined) delete process.env[name]
		else process.env[name] = value
	}
	await rm(root, { recursive: true, force: true })
})

type Frame = Readonly<{ event?: string; data?: unknown; comment?: string; retry?: number; id?: string; raw: string }>

/** A minimal server-sent events reader over `fetch`, keeping every frame it parsed. */
async function openStream(headers: Record<string, string>) {
	const controller = new AbortController()
	const response = await fetch(`${origin}/api/events`, { headers: { accept: 'text/event-stream', ...headers }, signal: controller.signal })
	const frames: Frame[] = []
	let ended = false
	const waiters = new Set<() => void>()
	const notify = () => { for (const waiter of [...waiters]) waiter() }
	if (response.status === 200) {
		const reader = response.body!.getReader()
		const decoder = new TextDecoder()
		let buffer = ''
		void (async () => {
			try {
				for (;;) {
					const { value, done } = await reader.read()
					if (done) break
					buffer += decoder.decode(value, { stream: true })
					let index: number
					while ((index = buffer.indexOf('\n\n')) >= 0) {
						const raw = buffer.slice(0, index)
						buffer = buffer.slice(index + 2)
						frames.push(parseFrame(raw))
					}
					notify()
				}
			}
			catch { /* aborted */ }
			ended = true
			notify()
		})()
	}
	return {
		response,
		frames,
		get ended() { return ended },
		async next(predicate: (frame: Frame) => boolean, timeoutMs = 5000): Promise<Frame> {
			const deadline = Date.now() + timeoutMs
			for (;;) {
				const found = frames.find(predicate)
				if (found) return found
				if (ended) throw new Error(`stream ended without a matching frame: ${JSON.stringify(frames)}`)
				if (Date.now() > deadline) throw new Error(`no matching frame within ${timeoutMs} ms: ${JSON.stringify(frames)}`)
				await new Promise<void>((resolve) => {
					const timer = setTimeout(done, 100)
					function done() { clearTimeout(timer); waiters.delete(done); resolve() }
					waiters.add(done)
				})
			}
		},
		async waitEnded(timeoutMs = 5000): Promise<void> {
			const deadline = Date.now() + timeoutMs
			while (!ended) {
				if (Date.now() > deadline) throw new Error('the stream did not end')
				await new Promise(resolve => setTimeout(resolve, 25))
			}
		},
		close() { controller.abort() },
	}
}

function parseFrame(raw: string): Frame {
	let event: string | undefined
	let data: unknown
	let comment: string | undefined
	let retry: number | undefined
	let id: string | undefined
	for (const line of raw.split('\n')) {
		if (line.startsWith(':')) comment = line.slice(1).trim()
		else if (line.startsWith('event: ')) event = line.slice(7)
		else if (line.startsWith('data: ')) data = JSON.parse(line.slice(6))
		else if (line.startsWith('retry: ')) retry = Number(line.slice(7))
		else if (line.startsWith('id:')) id = line.slice(3)
	}
	return { raw, ...(event ? { event } : {}), ...(data !== undefined ? { data } : {}), ...(comment !== undefined ? { comment } : {}), ...(retry !== undefined ? { retry } : {}), ...(id !== undefined ? { id } : {}) }
}

/** A state-changing request as the Workbench sends it: JSON, with the page's `Origin` (cookie requests need it, D186). */
const json = (method: string, body: unknown, headers: Record<string, string>) => ({ method, headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body) })
const isEvent = (name: string, data?: Record<string, unknown>) => (frame: Frame) => frame.event === name && (!data || Object.entries(data).every(([key, value]) => (frame.data as Record<string, unknown> | undefined)?.[key] === value))

describe('GET /api/events (Rule 01a11485-f34a-7c7e-a69c-fba14914d62d)', () => {
	it('needs a credential: no credential gets 401, like every /api/* route', async () => {
		const response = await fetch(`${origin}/api/events`, { headers: { accept: 'text/event-stream' } })
		expect(response.status).toBe(401)
		expect(await response.json()).toMatchObject({ code: 'auth.required' })
	})

	it('refuses a member without workspace.read with 403 naming the key', async () => {
		const noRead = await provisionToken(root, { nickname: 'no-read', kind: 'agent', keys: [] })
		const response = await fetch(`${origin}/api/events`, { headers: bearer(noRead) })
		expect(response.status).toBe(403)
		expect(await response.json()).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['workspace.read'] })
	})

	it('opens text/event-stream for a cookie session and a bearer Token, sends hello with the server instance ID, and no event id', async () => {
		const runtime = await transitionalProject()
		for (const headers of [{ cookie: ownerCookie }, bearer(agentToken)]) {
			const stream = await openStream(headers)
			try {
				expect(stream.response.status).toBe(200)
				expect(stream.response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
				expect(stream.response.headers.get('cache-control')).toBe('no-store')
				const hello = await stream.next(isEvent('hello'))
				expect(hello.data).toEqual({ serverInstanceId: runtime.events.serverInstanceId })
				expect(stream.frames[0]!.retry).toBeGreaterThan(0)
				expect(stream.frames.some(frame => frame.id !== undefined)).toBe(false)
			}
			finally { stream.close() }
		}
	})

	it('ignores Last-Event-ID: a reconnect gets a fresh hello and nothing replayed', async () => {
		const stream = await openStream({ cookie: ownerCookie, 'last-event-id': '42' })
		try {
			await stream.next(isEvent('hello'))
			await new Promise(resolve => setTimeout(resolve, 150))
			expect(stream.frames.map(frame => frame.event ?? (frame.retry !== undefined ? 'retry' : frame.raw))).toEqual(['retry', 'hello'])
		}
		finally { stream.close() }
	})
})

describe('change events after commits (Rules 01a11485-f365-70ce-82d9-43ea3f5ea5bb, 01a11485-f3bb-760b-9132-0e8c2f6bbf43, 01a11485-f382-7307-b0c1-a1947715cf03)', () => {
	it('sends lock.changed for an MCP lease to every open stream, without naming who holds it', async () => {
		const human = await openStream({ cookie: ownerCookie })
		const agent = await openStream(bearer(agentToken))
		const client = new Client({ name: 'specdesk-live-events-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2_000 } } })
		try {
			await human.next(isEvent('hello'))
			await agent.next(isEvent('hello'))
			await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: bearer(agentToken) } }))
			const acquired = await client.callTool({ name: 'acquire_lock', arguments: { resources: [{ kind: 'view', key: VIEW_ID }] } })
			expect(acquired.isError).not.toBe(true)
			for (const stream of [human, agent]) {
				// Rule 01a114ec-e706-7c39-84a6-2e4a536daed2.
				expect((await stream.next(isEvent('lock.changed', { kind: 'view', key: VIEW_ID }))).data).toEqual({ kind: 'view', key: VIEW_ID })
			}
			const before = human.frames.filter(isEvent('lock.changed')).length
			const released = await client.callTool({ name: 'release_lock', arguments: {} })
			expect(released.isError).not.toBe(true)
			await human.next(frame => frame.event === 'lock.changed' && human.frames.filter(isEvent('lock.changed')).length > before)
			// No frame names who acted or what was written.
			const wire = human.frames.map(frame => frame.raw).join('\n')
			expect(wire).not.toContain('claude')
		}
		finally {
			await client.close()
			human.close()
			agent.close()
		}
	})

	it('sends resource.changed for the Access presets (Clause 01a114ec-e839-7b11-957c-41c88b692e12)', async () => {
		const stream = await openStream({ cookie: ownerCookie })
		try {
			await stream.next(isEvent('hello'))
			const read = await (await fetch(`${origin}/api/access-presets`, { headers: { cookie: ownerCookie } })).json() as { revision: string; resource: { presets: unknown[] } }
			const written = await fetch(`${origin}/api/access-presets`, json('PUT', { expectedRevision: read.revision, presets: read.resource.presets.slice(0, 2) }, { cookie: ownerCookie }))
			expect(written.status).toBe(200)
			const result = await written.json() as { revision: string }
			expect((await stream.next(isEvent('resource.changed', { kind: 'access-presets' }))).data).toEqual({ kind: 'access-presets', key: 'access-presets', revision: result.revision })
		}
		finally { stream.close() }
	})

	it('sends lock.changed when the Owner force-releases a lease', async () => {
		const runtime = await transitionalProject()
		const claude = (await AccessStore.open({ workspaceRoot: root }))!.data.members.find(member => member.nickname === 'claude')!
		runtime.leases.acquire([{ kind: 'view', key: VIEW_ID }], { memberId: claude.id, nickname: 'claude', kind: 'agent' })
		const stream = await openStream({ cookie: ownerCookie })
		try {
			await stream.next(isEvent('hello'))
			expect((await fetch(`${origin}/api/locks/view/${VIEW_ID}`, { method: 'DELETE', headers: { cookie: ownerCookie, origin } })).status).toBe(200)
			await stream.next(isEvent('lock.changed', { kind: 'view', key: VIEW_ID }))
		}
		finally { stream.close() }
	})
})

describe('access changes and stream lifetime (Rules 01a114ec-e706-7c39-84a6-2e4a536daed2, 01a11485-f3f6-72df-b43a-91905eb4970c)', () => {
	it('sends access.changed {} when a member\'s keys change, and closes the stream of a member who lost workspace.read', async () => {
		const reader = await provisionToken(root, { nickname: 'reader', kind: 'agent', keys: ['workspace.read'] })
		const owner = await openStream({ cookie: ownerCookie })
		const readerStream = await openStream(bearer(reader))
		try {
			await owner.next(isEvent('hello'))
			await readerStream.next(isEvent('hello'))
			const member = (await AccessStore.open({ workspaceRoot: root }))!.data.members.find(item => item.nickname === 'reader')!
			const patched = await fetch(`${origin}/api/access/members/${member.id}`, json('PATCH', { revoke: ['workspace.read'] }, { cookie: ownerCookie }))
			expect(patched.status).toBe(200)
			const event = await owner.next(isEvent('access.changed'))
			expect(event.data).toEqual({})
			await readerStream.waitEnded()
			expect(owner.ended).toBe(false)
		}
		finally {
			owner.close()
			readerStream.close()
		}
	})

	it('closes a session\'s stream when the session ends, and a Token\'s when it is revoked or its member removed', async () => {
		const token = await provisionToken(root, { nickname: 'leaving', kind: 'human', preset: 'reviewer' })
		const cookie = await signIn(origin, await provisionAccount(root, { nickname: 'leaving', accounts: await getAccountService() }))
		const sessionStream = await openStream({ cookie: `${cookie.name}=${cookie.value}` })
		const tokenStream = await openStream(bearer(token))
		const second = await provisionToken(root, { nickname: 'leaving' })
		const secondStream = await openStream(bearer(second))
		try {
			await sessionStream.next(isEvent('hello'))
			await tokenStream.next(isEvent('hello'))
			await secondStream.next(isEvent('hello'))
			expect((await fetch(`${origin}/api/session`, { method: 'DELETE', headers: { cookie: `${cookie.name}=${cookie.value}`, origin } })).status).toBe(200)
			await sessionStream.waitEnded()
			expect(tokenStream.ended).toBe(false)

			// A revoke made outside this server (the CLI writes the roster on disk) is found on the next heartbeat or access check.
			const store = (await AccessStore.open({ workspaceRoot: root }))!
			await store.update(file => revokeToken(file, parseCredential(token)!.id))
			const access = await transitionalProject().then(project => project.access())
			await access.refresh(true)
			await tokenStream.waitEnded()
			expect(secondStream.ended).toBe(false)

			await store.update(file => removeMember(file, 'leaving'))
			await access.refresh(true)
			await secondStream.waitEnded()
		}
		finally {
			sessionStream.close()
			tokenStream.close()
			secondStream.close()
		}
	})

	it('closes the stream of a deactivated account at once, and of one deactivated by another process on the next heartbeat (P0-05, D193)', async () => {
		const accounts = await getAccountService()
		const here = await provisionAccount(root, { nickname: 'here', preset: 'viewer', accounts })
		const there = await provisionAccount(root, { nickname: 'there', preset: 'viewer', accounts })
		const hereCookie = await signIn(origin, here)
		const thereCookie = await signIn(origin, there)
		const hereStream = await openStream({ cookie: `${hereCookie.name}=${hereCookie.value}` })
		const thereStream = await openStream({ cookie: `${thereCookie.name}=${thereCookie.value}` })
		try {
			await hereStream.next(isEvent('hello'))
			await thereStream.next(isEvent('hello'))
			// This server deactivates the account (the Workbench's platform administration): the stream ends now.
			await accounts.deactivate(here.id, { kind: 'system' })
			await hereStream.waitEnded()
			expect(thereStream.ended).toBe(false)
			// The CLI deactivates the other one in its own process; the heartbeat re-reads the sessions.
			const { withPlatformAccounts } = await import('../src/cli/platform-database')
			await withPlatformAccounts({ ...process.env, SPECDESK_DATABASE_URL: `sqlite://${(database.config as { path: string }).path}` }, cli => cli.deactivate(there.id, { kind: 'cli', label: 'test' }).then(() => undefined))
			expect(thereStream.ended).toBe(false)
			await accounts.refreshSessions()
			const project = await transitionalProject()
			project.eventStreams.revalidate()
			await thereStream.waitEnded()
		}
		finally {
			hereStream.close()
			thereStream.close()
		}
	})

	it('closes the token stream of a member whose account is deactivated, here at once and from another process on the next heartbeat (29 §2)', async () => {
		const accounts = await getAccountService()
		const here = await provisionAccount(root, { nickname: 'token-here', preset: 'viewer', accounts })
		const there = await provisionAccount(root, { nickname: 'token-there', preset: 'viewer', accounts })
		const hereStream = await openStream(bearer(await provisionToken(root, { nickname: 'token-here' })))
		const thereStream = await openStream(bearer(await provisionToken(root, { nickname: 'token-there' })))
		try {
			await hereStream.next(isEvent('hello'))
			await thereStream.next(isEvent('hello'))
			await accounts.deactivate(here.id, { kind: 'system' })
			await hereStream.waitEnded()
			expect(thereStream.ended).toBe(false)
			const { withPlatformAccounts } = await import('../src/cli/platform-database')
			await withPlatformAccounts({ ...process.env, SPECDESK_DATABASE_URL: `sqlite://${(database.config as { path: string }).path}` }, async (cli) => {
				await cli.deactivate(there.id, { kind: 'cli', label: 'test' })
				// Restoring at once does not keep the token alive.
				await cli.restore(there.id, { kind: 'cli', label: 'test' })
			})
			expect(thereStream.ended).toBe(false)
			// What the heartbeat does: re-read the accounts behind linked tokens and revoke the ones that ended.
			await (await transitionalProject().then(project => project.access())).reconcileAccountTokens()
			await thereStream.waitEnded()
		}
		finally {
			hereStream.close()
			thereStream.close()
		}
	})

	it('closes a project member\'s session and roster-token streams when they are removed from the project (P0-06, 22 §1.2)', async () => {
		const accounts = await getAccountService()
		const removed = await provisionAccount(root, { nickname: 'removed', preset: 'viewer', accounts })
		const cookie = await signIn(origin, removed)
		const token = await provisionToken(root, { nickname: 'removed' })
		const sessionStream = await openStream({ cookie: `${cookie.name}=${cookie.value}` })
		const tokenStream = await openStream(bearer(token))
		try {
			await sessionStream.next(isEvent('hello'))
			await tokenStream.next(isEvent('hello'))
			await (await getProjectService()).removeMember(transitionalProjectId(root), removed.id, cliActor())
			await sessionStream.waitEnded()
			await tokenStream.waitEnded()
			// 不是成員了：session 沒有任何權限，連結的名冊 token 也不能用。
			expect((await fetch(`${origin}/api/events`, { headers: { cookie: `${cookie.name}=${cookie.value}` } })).status).toBe(403)
			expect((await fetch(`${origin}/api/events`, { headers: bearer(token) })).status).toBe(401)
		}
		finally {
			sessionStream.close()
			tokenStream.close()
		}
	})

	it('caps the open streams per credential with 429, and frees a place when a stream closes', async () => {
		const token = await provisionToken(root, { nickname: 'many-tabs', kind: 'agent', preset: 'viewer' })
		const open = []
		try {
			for (let index = 0; index < 4; index++) {
				const stream = await openStream(bearer(token))
				expect(stream.response.status).toBe(200)
				await stream.next(isEvent('hello'))
				open.push(stream)
			}
			const refused = await fetch(`${origin}/api/events`, { headers: bearer(token) })
			expect(refused.status).toBe(429)
			expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0)
			expect(await refused.json()).toMatchObject({ code: 'events.stream_limit' })
			// Another credential is not affected.
			const other = await openStream({ cookie: ownerCookie })
			expect(other.response.status).toBe(200)
			other.close()
			open.shift()!.close()
			// The server notices the closed connection shortly after.
			let again = await openStream(bearer(token))
			for (let attempt = 0; again.response.status !== 200 && attempt < 40; attempt++) {
				await new Promise(resolve => setTimeout(resolve, 50))
				again = await openStream(bearer(token))
			}
			expect(again.response.status).toBe(200)
			open.push(again)
		}
		finally {
			for (const stream of open) stream.close()
		}
	})
})
