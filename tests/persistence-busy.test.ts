import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createApp, createError, createRouter, defineEventHandler, toWebHandler } from 'h3'
import { afterEach, describe, expect, it } from 'vitest'

import { createLeaseManager } from '../src/application/access/leases'
import { createWorkspaceApplicationSession } from '../src/application/services/workspace-session'
import { createSpecdeskMcpHttpHandler, principalAuthInfo } from '../src/mcp/server'
import { PersistenceError, isPersistenceBusyError, persistenceBusyResult, type FileNativePersistence } from '../src/persistence'
import { CURRENT_WORKSPACE_SCHEMA_VERSION } from '../src/product/workspace-schema'
import { sendPersistenceBusyError } from '../src/server/persistence-busy'
import { describeFetchError, isTransientError } from '../app/utils/fetch-error'
import { isRetryableRead, shouldRetryRead, transientRetryDelay } from '../app/utils/fetch-retry'
import { AGENT_EDITOR } from './support/access'
import { openTestPersistence, writeCurrentWorkspace, writeManifest } from './support/workspace-layout'

/**
 * 儲存引擎的鎖（D120、D134：程序內的應用層讀寫鎖）和 `persistence.busy` 的傳輸對應。原本 uiux 的
 * 「persistence lock file (issue #321)」一組測試驗證跨程序鎖檔的擁有者紀錄、崩潰後清除、boot 判斷；
 * 鎖檔已經不存在，那一組整個移除，改由「writes no lock file anywhere」和 tests/persistence-core.test.ts
 * 的鎖位置測試涵蓋。
 */

const roots: string[] = []

afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function seedWorkspace(schemaVersion: number): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), 'specdesk-busy-'))
	roots.push(root)
	// 原本另外放一個 View 和一個 Asset 當讀取對象；它們隨後續階段的程式碼移出版控（D188），改讀 Workspace manifest。
	await writeCurrentWorkspace(root)
	if (schemaVersion !== CURRENT_WORKSPACE_SCHEMA_VERSION) await writeManifest(root, { schemaVersion, i18n: { defaultLocale: 'en-US' }, viewports: {}, themes: {} })
	return root
}

function open(root: string, lockWaitMilliseconds?: number): FileNativePersistence {
	return openTestPersistence(root, lockWaitMilliseconds ? { lockWaitMilliseconds } : {})
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void
	const promise = new Promise<void>(done => resolve = done)
	return { promise, resolve }
}

/** 用同一個 worktree 的另一個實例持有鎖，直到呼叫 `release`。 */
async function holdLockElsewhere(root: string): Promise<{ release: () => Promise<void> }> {
	const holder = open(root)
	const entered = deferred()
	const gate = deferred()
	const done = holder.withLock(async () => {
		entered.resolve()
		await gate.promise
	})
	await entered.promise
	return { release: async () => { gate.resolve(); await done } }
}

describe('persistence lock sharing', () => {
	it('lets concurrent reads in one process share the lock instead of queueing on it', async () => {
		const persistence = open(await seedWorkspace(CURRENT_WORKSPACE_SCHEMA_VERSION))
		const inside = deferred()
		const gate = deferred()
		const firstRead = persistence.withReadLock(async () => {
			inside.resolve()
			await gate.promise
			return 'first'
		})
		await inside.promise
		// The first read is still inside the lock; a second read completes anyway.
		expect((await persistence.workspace.read('workspace'))?.resource).toMatchObject({ schemaVersion: CURRENT_WORKSPACE_SCHEMA_VERSION })
		expect(await Promise.all(Array.from({ length: 25 }, () => persistence.inspectWorkspace())).then(all => all.every(item => item.inspection.state === 'current'))).toBe(true)
		gate.resolve()
		expect(await firstRead).toBe('first')
	})

	it('admits a waiting writer before readers that arrive after it, so writes are not starved', async () => {
		const persistence = open(await seedWorkspace(CURRENT_WORKSPACE_SCHEMA_VERSION))
		const events: string[] = []
		const inside = deferred()
		const gate = deferred()
		const firstRead = persistence.withReadLock(async () => {
			inside.resolve()
			await gate.promise
			events.push('read-1')
		})
		await inside.promise
		const write = persistence.withLock(async () => { events.push('write') })
		const lateRead = persistence.withReadLock(async () => { events.push('read-2') })
		await new Promise(resolve => setTimeout(resolve, 30))
		expect(events).toEqual([])
		gate.resolve()
		await Promise.all([firstRead, write, lateRead])
		expect(events).toEqual(['read-1', 'write', 'read-2'])
	})

	// 原本這一條驗證「另一個程序持有跨程序鎖檔時，讀取會等待並逾時」。D134 把跨程序鎖改成程序內的應用層鎖，
	// 所以改成驗證：同一個 worktree 的另一個實例共用同一把鎖，讀取照樣等待並在上限逾時。
	it('shares one lock between every instance of a worktree: reads wait for another instance and time out as persistence.lock_busy', async () => {
		const root = await seedWorkspace(CURRENT_WORKSPACE_SCHEMA_VERSION)
		const elsewhere = await holdLockElsewhere(root)
		try {
			const reader = open(root, 150)
			await expect(reader.workspace.read('workspace')).rejects.toMatchObject({ code: 'persistence.lock_busy' })
			// A reader queued in-process behind the timed-out one also gives up within its own budget.
			await expect(Promise.all([reader.inspectWorkspace(), reader.accessPresets.readRevision()])).rejects.toMatchObject({ code: 'persistence.lock_busy' })
		}
		finally {
			await elsewhere.release()
		}
		expect((await open(root, 150).workspace.read('workspace'))?.resource).toMatchObject({ schemaVersion: CURRENT_WORKSPACE_SCHEMA_VERSION })
	})

	it('writes no lock file anywhere: not in the Workspace and not in the data directory', async () => {
		const root = await seedWorkspace(CURRENT_WORKSPACE_SCHEMA_VERSION)
		const persistence = open(root)
		const before = (await readdir(root)).sort()
		await persistence.withLock(async () => {
			expect((await readdir(root)).sort()).toEqual(before)
			expect(await readdir(persistence.stateDirectory, { recursive: true })).not.toContainEqual(expect.stringMatching(/lock/u))
		})
		expect((await readdir(root)).sort()).toEqual(before)
	})

	it('times out an in-process waiter queued behind a long exclusive operation', async () => {
		const persistence = open(await seedWorkspace(CURRENT_WORKSPACE_SCHEMA_VERSION), 120)
		const inside = deferred()
		const gate = deferred()
		const write = persistence.withLock(async () => {
			inside.resolve()
			await gate.promise
		})
		await inside.promise
		await expect(persistence.workspace.read('workspace')).rejects.toMatchObject({ code: 'persistence.lock_busy' })
		gate.resolve()
		await write
		expect((await persistence.workspace.read('workspace'))?.resource).toMatchObject({ schemaVersion: CURRENT_WORKSPACE_SCHEMA_VERSION })
	})
})

describe('persistence.busy transport mapping', () => {
	const busy = () => new PersistenceError('persistence.lock_busy', 'Timed out waiting for another specdesk persistence operation to finish.')

	it('recognizes the lock timeout directly and through h3 error wrapping, and nothing else', () => {
		expect(isPersistenceBusyError(busy())).toBe(true)
		expect(isPersistenceBusyError(createError(busy()))).toBe(true)
		expect(isPersistenceBusyError(new PersistenceError('workspace.schema_unsupported', 'unsupported'))).toBe(false)
		expect(isPersistenceBusyError(new Error('Timed out'))).toBe(false)
	})

	it('answers HTTP with a retryable 503, Retry-After and a coded diagnostic; other errors fall through', async () => {
		const app = createApp({
			onError: async (error, event) => {
				await sendPersistenceBusyError(error, event)
			},
		})
		const router = createRouter()
			.get('/busy', defineEventHandler(() => { throw busy() }))
			.get('/other', defineEventHandler(() => { throw new Error('boom') }))
		app.use(router)
		const handler = toWebHandler(app)
		const response = await handler(new Request('http://specdesk.test/busy'))
		expect(response.status).toBe(503)
		expect(response.headers.get('retry-after')).toBe('1')
		expect(response.headers.get('cache-control')).toBe('no-store')
		const body = await response.json()
		expect(body).toEqual(persistenceBusyResult())
		expect(body).toMatchObject({ status: 'unavailable', code: 'persistence.busy', retryable: true, diagnostics: [{ code: 'persistence.busy', path: '/' }] })
		const other = await handler(new Request('http://specdesk.test/other'))
		expect(other.status).toBe(500)
	})

	it('answers MCP resource reads with a coded JSON-RPC error', async () => {
		const root = await seedWorkspace(CURRENT_WORKSPACE_SCHEMA_VERSION)
		const app = createWorkspaceApplicationSession(open(root, 150))
		const handler = createSpecdeskMcpHttpHandler(app, { leases: createLeaseManager() })
		const client = new Client({ name: 'specdesk-busy-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2_000 } } })
		const transport = new StreamableHTTPClientTransport(new URL('http://specdesk.test/mcp'), {
			fetch: async (input, init) => handler.fetch(new Request(input, init), { authInfo: principalAuthInfo(AGENT_EDITOR) }),
		})
		await client.connect(transport)
		const elsewhere = await holdLockElsewhere(root)
		try {
			// 會讀寫儲存的 Tool 隨後續階段的程式碼移出版控（D188），只剩 Resource 讀取會碰到 persistence.busy。
			await expect(client.readResource({ uri: 'specdesk://workspace' })).rejects.toMatchObject({ code: -32603, data: { code: 'persistence.busy' } })
		}
		finally {
			await elsewhere.release()
			await client.close()
			await handler.close()
		}
	})

	it('lets the Workbench classify a 503 persistence.busy as transient', () => {
		const details = describeFetchError({ statusCode: 503, data: persistenceBusyResult() }, 'fallback')
		expect(isTransientError(details)).toBe(true)
		expect(details.diagnostics[0]?.code).toBe('persistence.busy')
		expect(isTransientError(describeFetchError({ statusCode: 422, data: { status: 'blocked', code: 'workspace.schema_unsupported' } }, 'fallback'))).toBe(false)
	})

	it('retries only reads, once, after the capped Retry-After', () => {
		expect(isRetryableRead('/api/resources/workspace/workspace', '/api/resources/workspace/workspace')).toBe(true)
		expect(isRetryableRead('/api/access-presets', '/api/access-presets')).toBe(true)
		// A write is never retried: no POST is listed as read-only now, and PUT never is.
		expect(isRetryableRead('/api/session/login', '/api/session/login', { method: 'POST', body: '{}' })).toBe(false)
		expect(isRetryableRead('/api/access-presets', '/api/access-presets', { method: 'PUT', body: '{}' })).toBe(false)
		const busy = new Response('{}', { status: 503, headers: { 'retry-after': '1' } })
		expect(shouldRetryRead(busy)).toBe(true)
		expect(shouldRetryRead(new Response('{}', { status: 503 }))).toBe(false)
		expect(shouldRetryRead(new Response('{}', { status: 500, headers: { 'retry-after': '1' } }))).toBe(false)
		expect(transientRetryDelay(busy, () => 0)).toBe(1000)
		expect(transientRetryDelay(new Response('{}', { status: 503, headers: { 'retry-after': '60' } }), () => 0.999)).toBe(3249)
	})
})
