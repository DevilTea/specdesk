import { spawn, type ChildProcess } from 'node:child_process'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { provisionToken } from './access'
import { provisionAccount, signIn, type TestAccount } from './accounts'

export type WorkbenchServer = Readonly<{
	origin: string
	workspaceRoot: string
	/**
	 * 這個伺服器自己的 `SPECDESK_HOME`（名冊、平台資料庫、實例守衛）。每個伺服器各用一個：同一個資料目錄只能有
	 * 一個實例（D191），並行的測試檔不能共用測試的 `SPECDESK_HOME`。
	 */
	home: string
	/** A human Owner's bearer token in the private Workspace copy's roster (this server's SPECDESK_HOME). */
	token: string
	/** 這位 Owner 連結的平台帳號（P0-05），可以再登入一次拿新的 session。 */
	account: TestAccount
	/** That Owner's Workbench session cookie, for browsers and Workbench-only routes such as resolve. */
	cookie: Readonly<{ name: string; value: string }>
	/** `cookie` 和 `origin` header，給 `fetch` 用（改變狀態的 cookie 請求要帶 Origin）。 */
	headers: Readonly<Record<string, string>>
	close: () => Promise<void>
	/** Stops the server process and starts a new one on the same port, Workspace and `SPECDESK_HOME`. */
	restart: () => Promise<void>
}>

const REPOSITORY_ROOT = join(import.meta.dirname, '..', '..')
/**
 * The fixture Workspace the browser tests run against: a current-schema manifest and the Access
 * presets file. 原本的 dogfood 快照（View、Review thread、證據和參考 Adapter）隨後續階段的程式碼移出版控（D188）。
 */
export const WORKBENCH_FIXTURE_WORKSPACE = join(REPOSITORY_ROOT, 'tests', 'fixtures', 'workbench-workspace')

/** 一個目前沒人用的 loopback port。 */
export async function freePort(): Promise<number> {
	const probe = createServer()
	await new Promise<void>((resolve, reject) => {
		probe.once('error', reject)
		probe.listen(0, '127.0.0.1', () => resolve())
	})
	const address = probe.address()
	await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
	if (!address || typeof address === 'string') throw new Error('Could not allocate a local port.')
	return address.port
}

/**
 * Starts the built Nitro server (`.output/server/index.mjs`, produced by `pnpm build`)
 * against a private copy of the fixture Workspace. The copy lives under the repository, a Git work
 * tree, which the server requires. `prepare`, when given, changes the private copy before the
 * server starts.
 */
export async function startWorkbenchServer(options: Readonly<{ prepare?: (workspaceRoot: string) => Promise<void> }> = {}): Promise<WorkbenchServer> {
	const workspaceRoot = await mkdtemp(join(REPOSITORY_ROOT, '.specdesk-browser-test-'))
	const home = await mkdtemp(join(tmpdir(), 'specdesk-browser-home-'))
	let token: string
	let account: TestAccount
	try {
		// The fixture is a current-schema Workspace (schemaVersion 1): its root holds workspace.json and
		// access-presets.json. The private copy is served as copied.
		await cp(WORKBENCH_FIXTURE_WORKSPACE, workspaceRoot, { recursive: true })
		await options.prepare?.(workspaceRoot)
		token = await provisionToken(workspaceRoot, { nickname: 'tester', kind: 'human', preset: 'owner' }, { home })
		// 平台帳號建在這個伺服器的 SPECDESK_HOME 裡的平台資料庫，伺服器子程序開的是同一個（P0-05）。
		account = await provisionAccount(workspaceRoot, { nickname: 'tester', preset: 'owner', home })
	}
	catch (error) {
		// A copy that never served leaves nothing behind in the repository.
		await rm(workspaceRoot, { recursive: true, force: true })
		await rm(home, { recursive: true, force: true })
		throw error
	}
	const port = await freePort()
	const origin = `http://127.0.0.1:${port}`
	let output = ''

	function spawnServer(): ChildProcess {
		output = ''
		const serverProcess = spawn(process.execPath, [join(REPOSITORY_ROOT, '.output', 'server', 'index.mjs')], {
			stdio: ['ignore', 'pipe', 'pipe'],
			env: {
				...process.env,
				HOST: '127.0.0.1',
				PORT: String(port),
				NITRO_HOST: '127.0.0.1',
				NITRO_PORT: String(port),
				SPECDESK_WORKSPACE_ROOT: workspaceRoot,
				SPECDESK_HOME: home,
			},
		})
		serverProcess.stdout?.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
		serverProcess.stderr?.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
		return serverProcess
	}
	let child = spawnServer()

	async function stop(): Promise<void> {
		if (child.exitCode === null && child.signalCode === null) {
			const exited = new Promise(resolve => child.once('exit', resolve))
			child.kill('SIGTERM')
			await exited
		}
	}

	async function close(): Promise<void> {
		await stop()
		await rm(workspaceRoot, { recursive: true, force: true })
		await rm(home, { recursive: true, force: true })
	}

	/** Waits until the current server process answers `/api/health`. */
	async function ready(): Promise<'ready' | 'exited' | 'timeout'> {
		const deadline = Date.now() + 20_000
		while (Date.now() < deadline) {
			if (child.exitCode !== null) return 'exited'
			try {
				const response = await fetch(`${origin}/api/health`)
				if (response.ok) return 'ready'
			}
			catch {
				// not listening yet
			}
			await new Promise(resolve => setTimeout(resolve, 150))
		}
		return 'timeout'
	}

	async function restart(): Promise<void> {
		await stop()
		child = spawnServer()
		const state = await ready()
		if (state !== 'ready') throw new Error(`Workbench server did not come back after a restart (${state}).\n${output}`)
	}

	const state = await ready()
	if (state === 'ready') {
		const cookie = await signIn(origin, account)
		return { origin, workspaceRoot, home, token, account, cookie, headers: { cookie: `${cookie.name}=${cookie.value}`, origin }, close, restart }
	}
	await close()
	throw new Error(state === 'exited'
		? `Workbench server exited before becoming ready.\n${output}`
		: `Workbench server did not become ready within 20 seconds.\n${output}`)
}
