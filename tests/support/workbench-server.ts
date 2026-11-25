import { spawn, type ChildProcess } from 'node:child_process'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { withPlatformProjects } from '../../src/cli/platform-database'
import { provisionToken } from './access'
import { createPasswordAccount, provisionAccount, signIn, type TestAccount } from './accounts'
import { createG0Project, type G0Project } from './g0'

export type WorkbenchServer = Readonly<{
	origin: string
	/** 專案 clone 裡的 Workspace（P0-09：伺服器自己從遠端 clone，`$home/projects/<id>/clone/.specdesk`）。 */
	workspaceRoot: string
	/** 伺服器的專案（G0 已經完成），還沒有依專案區分的路由服務它（`SPECDESK_DEV_PROJECT`）。 */
	project: G0Project
	/**
	 * 這個伺服器自己的 `SPECDESK_HOME`（名冊、平台資料庫、實例守衛）。每個伺服器各用一個：同一個資料目錄只能有
	 * 一個實例（D191），並行的測試檔不能共用測試的 `SPECDESK_HOME`。
	 */
	home: string
	/** 這位 Owner 自己的個人 token（P0-07，平台資料庫裡的專案 token）。 */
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
 * Starts the built Nitro server (`.output/server/index.mjs`, produced by `pnpm build`) for a project
 * whose repository holds the fixture Workspace. P0-09：伺服器一律自己 clone（D25），所以先做一個本機的 bare repo
 * （D26），在這個伺服器的資料目錄和平台資料庫裡建立專案、走完 G0，再啟動伺服器，用 `SPECDESK_DEV_PROJECT` 指定
 * 還沒有依專案區分的路由服務的專案。`prepare`, when given, changes the clone's Workspace before the server starts.
 */
export async function startWorkbenchServer(options: Readonly<{ prepare?: (workspaceRoot: string) => Promise<void> }> = {}): Promise<WorkbenchServer> {
	const home = await mkdtemp(join(tmpdir(), 'specdesk-browser-home-'))
	let token: string
	let account: TestAccount
	let project: G0Project | undefined
	try {
		// 平台帳號建在這個伺服器的 SPECDESK_HOME 裡的平台資料庫，伺服器子程序開的是同一個（P0-05）。這位 Owner 是
		// 專案唯一的專案管理（G0 的建立者）。
		const owner = await createPasswordAccount({ home })
		// The fixture is a current-schema Workspace (schemaVersion 1): its root holds workspace.json and
		// access-presets.json. 放在遠端 repo 的 `.specdesk/`，G0 之後在 clone 裡。
		project = await withPlatformProjects({ ...process.env, SPECDESK_HOME: home }, services => createG0Project(services, {
			dataDirectory: home,
			adminAccountId: owner.id,
			templates: ['project-admin'],
			prepare: workTree => cp(WORKBENCH_FIXTURE_WORKSPACE, join(workTree, '.specdesk'), { recursive: true }),
		}))
		await options.prepare?.(project.workspaceRoot)
		account = await provisionAccount(project.workspaceRoot, { nickname: 'tester', preset: 'owner', home, existing: owner, project: false })
		// 同一個人的個人 token（P0-07）：照他在專案裡的職責。
		token = await provisionToken(project.workspaceRoot, { nickname: 'tester', kind: 'human', accountId: account.id }, { home })
	}
	catch (error) {
		await project?.remote.dispose()
		await rm(home, { recursive: true, force: true })
		throw error
	}
	const workspaceRoot = project.workspaceRoot
	const g0 = project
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
				SPECDESK_DEV_PROJECT: g0.slug,
				// 測試的遠端是本機的 bare repo（D26）；這個設定預設關閉。
				SPECDESK_ALLOW_LOCAL_REMOTES: 'true',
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
		await g0.remote.dispose()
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
		return { origin, workspaceRoot, project: g0, home, token, account, cookie, headers: { cookie: `${cookie.name}=${cookie.value}`, origin }, close, restart }
	}
	await close()
	throw new Error(state === 'exited'
		? `Workbench server exited before becoming ready.\n${output}`
		: `Workbench server did not become ready within 20 seconds.\n${output}`)
}
