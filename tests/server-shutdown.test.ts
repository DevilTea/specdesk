import { chmod, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { createApp, createError, defineEventHandler, toWebHandler } from 'h3'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { describeFetchError, isTransientError } from '../app/utils/fetch-error'
import { shouldRetryRead } from '../app/utils/fetch-retry'
import { toolErrorResult } from '../src/mcp/server'
import { PersistenceError } from '../src/persistence'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { CONTENT_CATEGORIES } from '../src/platform/projects/permissions'
import { breather, interruptLongWork } from '../src/platform/semantic/breather'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { resetTokenService } from '../src/server/platform-tokens'
import { closedError, ProjectRuntimeError } from '../src/server/projects/registry'
import { createSemanticService } from '../src/server/projects/semantic'
import { beginCloseServerRuntime, closeServerRuntime, startServerRuntime, type ServerRuntime, type ServerRuntimeOptions } from '../src/server/runtime'
import { runtimeClosedResult, sendRuntimeClosedError } from '../src/server/runtime-closed'
import { beginServerShutdown, onServerShutdown, onServerStopping, runServerShutdown, RUNTIME_CLOSE_LIMIT_MS, SHUTDOWN_PHASE_MS, stopOnSignals } from '../src/server/shutdown'
import { createPasswordAccount } from './support/accounts'
import { holdClaims } from './support/claims'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { useSlicedClaims } from './support/expressions'
import { createG0Project, type G0Project } from './support/g0'
import { mergesOf } from './support/merge-suite'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 伺服器關閉（#347 的關機問題）：還有工作在等或在算時，也要在部署給的 30 秒內（`deploy/compose.yaml`）收尾、釋放租約；沒做完的 merge 不會
// 變成假的失敗，push 中斷的下次啟動照遠端確定（23 §5 第 5 點）、不會 merge 兩次。真的伺服器程序在 instance-guard-server.test.ts。

describe('the two phases of a shutdown', () => {
	afterEach(async () => { await runServerShutdown() })

	it('stops the waiting work first and only once, then closes in reverse order', async () => {
		const order: string[] = []
		onServerStopping('worker', () => { order.push('stop worker') })
		onServerStopping('runtime', () => {
			order.push('stop runtime')
			throw new Error('reported, and the next step still runs')
		})
		onServerShutdown('database', () => { order.push('close database') })
		onServerShutdown('runtime', () => { order.push('close runtime') })
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		beginServerShutdown()
		expect(order).toEqual(['stop runtime', 'stop worker'])
		await runServerShutdown()
		warn.mockRestore()
		expect(order).toEqual(['stop runtime', 'stop worker', 'close runtime', 'close database'])

		// 沒有經過訊號就關閉時也先停下在等的。
		order.length = 0
		onServerShutdown('runtime', () => { order.push('close runtime') })
		onServerStopping('runtime', () => { order.push('stop runtime') })
		await runServerShutdown()
		expect(order).toEqual(['stop runtime', 'close runtime'])
	})

	it('begins at the signal and leaves both Nitro phases enough time within the 30 s of the deployment', () => {
		const listeners = new Map<string, () => void>()
		const target = { once: (signal: string, run: () => void) => { listeners.set(signal, run) } } as unknown as Pick<NodeJS.Process, 'once'>
		const environment: NodeJS.ProcessEnv = {}
		stopOnSignals(environment, target)
		expect([...listeners.keys()]).toEqual(['SIGTERM', 'SIGINT'])
		let stopped = false
		onServerStopping('work', () => { stopped = true })
		listeners.get('SIGTERM')!()
		expect(stopped).toBe(true)
		expect(environment.NITRO_SHUTDOWN_TIMEOUT).toBe(String(SHUTDOWN_PHASE_MS))
		expect(SHUTDOWN_PHASE_MS * 2).toBeLessThan(28_000)
		// 被拒的計數最多 5 秒（D480），runtime 逾時之後最多再等 1.5 秒。
		expect(RUNTIME_CLOSE_LIMIT_MS + 1500 + 5000).toBeLessThan(SHUTDOWN_PHASE_MS)

		const configured: NodeJS.ProcessEnv = { NITRO_SHUTDOWN_TIMEOUT: '5000' }
		stopOnSignals(configured, target)
		expect(configured.NITRO_SHUTDOWN_TIMEOUT).toBe('5000')
		// Nitro 不處理訊號時不能只有我們聽：程序會結束不了。
		listeners.clear()
		stopOnSignals({ NITRO_SHUTDOWN_DISABLED: '1' }, target)
		expect(listeners.size).toBe(0)
	})

	it('interrupts long work at its next step, also work that starts later', async () => {
		const breathe = breather()
		await breathe()
		interruptLongWork(() => new Error('closing'))
		try {
			await expect(breathe()).rejects.toThrow('closing')
			await expect(breather()()).rejects.toThrow('closing')
		}
		finally { interruptLongWork(undefined) }
		await breathe()
	})
})

describe('a read interrupted by the shutdown (D544)', () => {
	async function answer(method: string, error: Error): Promise<Response> {
		const app = createApp({ onError: async (thrown, event) => { await sendRuntimeClosedError(thrown, event) } })
		app.use(defineEventHandler(() => { throw error }))
		return toWebHandler(app)(new Request('http://specdesk.test/', { method }))
	}

	it('answers HTTP reads with a retryable 503 that the Workbench retries once, and keeps the code', async () => {
		for (const error of [closedError(), createError(closedError())]) {
			const response = await answer('GET', error)
			expect(response.status).toBe(503)
			expect(shouldRetryRead(response)).toBe(true)
			expect(response.headers.get('cache-control')).toBe('no-store')
			const body = await response.json()
			expect(body).toEqual(runtimeClosedResult())
			expect(body).toMatchObject({ code: 'project.runtime_closed', retryable: true })
			expect(isTransientError(describeFetchError({ statusCode: 503, data: body }, 'fallback'))).toBe(true)
		}
	})

	it('does not say that a write, or a project that is gone or unloaded, can be retried', async () => {
		// 寫入被中斷時內容可能已經存好。
		expect((await answer('POST', closedError())).status).toBe(500)
		expect((await answer('GET', new ProjectRuntimeError('project.not_found', 'gone'))).status).toBe(500)
		// 專案封存、刪除、重新 clone 時關掉的 context。
		expect((await answer('GET', new PersistenceError('persistence.closed', 'closed'))).status).toBe(500)
	})

	it('answers MCP read tools the same way, and leaves write tools as they were', () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {})
		expect(toolErrorResult(closedError(), true)).toMatchObject({ isError: true, structuredContent: runtimeClosedResult() })
		expect(toolErrorResult(closedError(), false)).toMatchObject({ isError: true, structuredContent: { code: 'request.internal_error' } })
		error.mockRestore()
	})
})

describe('closing the runtime while work is waiting', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS * 2 }, () => {
	let database: TestDatabaseTarget
	let g0: G0Project
	let project: string
	let actor: { kind: 'account'; accountId: string }

	const start = (options: ServerRuntimeOptions = {}) => startServerRuntime({
		projects: getProjectService,
		allowLocalRemotes: true,
		changeSetBackupDelayMs: 60_000,
		approvalRules: async () => ({ categories: Object.fromEntries(CONTENT_CATEGORIES.map(category => [category, []])) }),
		...options,
	})

	async function mergeable(runtime: ServerRuntime, title: string, formula = false): Promise<string> {
		const { id } = await runtime.changeSets.open(project, { title }, actor)
		await createSemanticService({ changeSets: () => runtime.changeSets, merges: () => runtime.merges }).write(project, id, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title, summary: 'S' } },
			...(formula ? [{ op: 'create' as const, kind: 'rule' as const, data: { parent: 'tmp:f', statement: title, expression: { formulas: { [title]: { type: { type: 'integer' }, expression: { op: 'add', args: [{ literal: { type: 'integer', value: '1' } }, { literal: { type: 'integer', value: '1' } }] } } } } } }] : []),
		] }, actor)
		await runtime.changeSets.markReady(project, id, actor)
		return id
	}
	const code = (work: Promise<unknown>) => work.then(() => 'done', (error: unknown) => (error as { code?: string }).code ?? String(error))

	beforeAll(async () => {
		database = await createTestDatabase('sqlite')
		setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
		await startPlatformDatabase(database.config)
		const admin = await createPasswordAccount({ admin: true, accounts: await getAccountService() })
		actor = { kind: 'account', accountId: admin.id }
		g0 = await createG0Project({ projects: await getProjectService(), repositories: await getProjectRepositoryStore() }, { adminAccountId: admin.id, templates: ['project-admin', 'project-settings', 'pm', 'release'], prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')) })
		project = g0.projectId
	})
	beforeEach(() => {
		vi.spyOn(console, 'warn').mockImplementation(() => {})
		vi.spyOn(console, 'info').mockImplementation(() => {})
	})
	afterEach(async () => {
		useSlicedClaims()
		await closeServerRuntime()
		vi.restoreAllMocks()
	})
	afterAll(async () => {
		await closePlatformDatabase()
		setPlatformConfig(undefined)
		resetProjectService()
		resetAccountService()
		resetTokenService()
		await g0.remote.dispose()
		await database.dispose()
	})

	it('refuses a merge that waits for a fetch at once, and closes although the fetch never ends', async () => {
		let stuck = false
		const runtime = start({ onFetched: () => stuck ? new Promise<void>(() => {}) : undefined })
		const x = await mergeable(runtime, 'waiting')
		stuck = true
		const merging = code(runtime.merges.merge(project, x, actor))
		await vi.waitFor(() => expect(runtime.fetcher.status(project)?.ok).toBe(true), 10_000)
		beginCloseServerRuntime()
		expect(await merging).toBe('merge.stopped')
		const from = performance.now()
		await closeServerRuntime({ limitMs: 500 })
		expect(performance.now() - from).toBeLessThan(5000)
		expect(mergesOf(g0.remote, x)).toEqual([])

		const restarted = start()
		expect(await restarted.changeSets.get(project, x, actor)).toMatchObject({ state: 'open', mergePending: null })
		const merged = await restarted.merges.merge(project, x, actor)
		expect(mergesOf(g0.remote, x)).toEqual([merged.commit])
	})

	it('keeps a merge that waits for its checks for the next start', async () => {
		const runtime = start()
		const claims = holdClaims()
		const x = await mergeable(runtime, 'checks', true)
		const seen = await runtime.changeSets.get(project, x, actor)
		const started = await runtime.mergeWaits.start(project, x, { writeSequence: seen.writeSequence, targetGeneration: seen.targetGeneration }, actor)
		expect(started.merged).toBeUndefined()
		expect(claims.waiting().length).toBeGreaterThan(0)
		await closeServerRuntime({ limitMs: 3000 })

		useSlicedClaims()
		const restarted = start()
		// 沒有記成停下來：重啟之後接著等，算完就 merge。
		await restarted.mergeWaits.recoverOnStartup()
		await restarted.mergeWaits.settled()
		expect(mergesOf(g0.remote, x)).toHaveLength(1)
	})

	it('stops a push that hangs, and settles it at the next start without merging twice', async () => {
		const runtime = start()
		const x = await mergeable(runtime, 'pushing')
		const hook = join(g0.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, '#!/bin/sh\nsleep 60\n')
		await chmod(hook, 0o755)
		const merging = code(runtime.merges.merge(project, x, actor))
		await vi.waitFor(async () => expect((await runtime.changeSets.get(project, x, actor)).mergePending).not.toBeNull(), 15_000)
		const from = performance.now()
		await closeServerRuntime({ limitMs: 1000 })
		expect(performance.now() - from).toBeLessThan(8000)
		expect(await merging).toBe('merge.result_unknown')
		await rm(hook)
		expect(mergesOf(g0.remote, x)).toEqual([])

		const restarted = start()
		const merged = await restarted.merges.merge(project, x, actor)
		expect(mergesOf(g0.remote, x)).toEqual([merged.commit])
	})

	it('interrupts the validation of a merge, which then counts as not merged', async () => {
		let closing = false
		const runtime = start({ approvalRules: async () => {
			// merge 已經 fetch 過、正在檢查限制時收到停止訊號；驗證之後才建索引。
			if (closing) beginCloseServerRuntime()
			return { categories: Object.fromEntries(CONTENT_CATEGORIES.map(category => [category, []])) }
		} })
		const x = await mergeable(runtime, 'validating')
		closing = true
		expect(await code(runtime.merges.merge(project, x, actor))).toBe('merge.stopped')
		// 讀取的驗證也中斷，不必等它算完才關得了。
		expect(await code(createSemanticService({ changeSets: () => runtime.changeSets, merges: () => runtime.merges }).validate(project, x, actor))).toBe('project.runtime_closed')
		await closeServerRuntime({ limitMs: 3000 })
		expect(mergesOf(g0.remote, x)).toEqual([])
	})
})
