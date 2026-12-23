import { spawn, type ChildProcess } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { withPlatformProjects } from '../../src/cli/platform-database'
import { provisionToken } from './access'
import { createPasswordAccount, signIn, type TestAccount } from './accounts'
import { createG0Project, type G0Project } from './g0'

export type WorkbenchServer = Readonly<{
	origin: string
	/** 專案 clone 裡的 Workspace（P0-09：伺服器自己從遠端 clone，`$home/projects/<id>/clone/.specdesk`）。 */
	workspaceRoot: string
	/** 伺服器的專案（G0 已經完成），`account` 是它唯一的專案管理。 */
	project: G0Project
	/**
	 * 這個伺服器自己的 `SPECDESK_HOME`（平台資料庫、實例守衛、專案的 clone）。每個伺服器各用一個：同一個資料目錄只能有
	 * 一個實例（D191），並行的測試檔不能共用測試的 `SPECDESK_HOME`。
	 */
	home: string
	/** 這位 Owner 自己的個人 token（P0-07，平台資料庫裡的專案 token）。 */
	token: string
	/** 這位 Owner 的平台帳號（P0-05），可以再登入一次拿新的 session。 */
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

/** {@link freePort} 挑 port 的範圍：在 Linux（32768 起）和 macOS（49152 起）自動分配的範圍之外，也避開 1024 以下。 */
const PORTS = { from: 20_000, count: 12_000 } as const

async function isFree(port: number): Promise<boolean> {
	const probe = createServer()
	const free = await new Promise<boolean>((resolve) => {
		probe.once('error', () => resolve(false))
		probe.listen(port, '127.0.0.1', () => resolve(true))
	})
	if (free) await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
	return free
}

/**
 * 一個目前沒人用的 loopback port。放掉之後到伺服器聽到之前有一段空檔，所以不用系統自動分配的 port（`listen(0)`）：並行的測試一直在要，剛放掉的那一個很容易馬上被拿走。改在自動分配的
 * 範圍外隨機挑。
 */
export async function freePort(): Promise<number> {
	for (let attempt = 0; attempt < 100; attempt++) {
		const port = PORTS.from + randomInt(PORTS.count)
		if (await isFree(port)) return port
	}
	throw new Error('Could not allocate a local port.')
}

/**
 * 這個伺服器程序自己真的在 `origin` 上聽了（Nitro 聽到之後才印這一行）。只問 `/api/health` 不夠：port 被別的伺服器占著時，回答的是那一個，自己的伺服器還要一下子才因為
 * `EADDRINUSE` 結束，接著的登入就被別人的伺服器拒絕，看不出原因。
 */
export const listeningOn = (output: string, origin: string): boolean => output.includes(`Listening on ${origin}`)

/**
 * Starts the built Nitro server (`.output/server/index.mjs`, produced by `pnpm build`) for a project
 * whose repository holds the fixture Workspace. P0-09：伺服器一律自己 clone（D25），所以先做一個本機的 bare repo
 * （D26），在這個伺服器的資料目錄和平台資料庫裡建立專案、走完 G0，再啟動伺服器。`prepare`, when given, changes the
 * clone's Workspace before the server starts. `ownerAdmin` 讓這位 Owner 同時是平台管理員（走平台管理頁的測試用，P0-18）。`port` 不寫時挑一個沒人用的。
 */
export async function startWorkbenchServer(options: Readonly<{ prepare?: (workspaceRoot: string) => Promise<void>; ownerAdmin?: boolean; port?: number }> = {}): Promise<WorkbenchServer> {
	const home = await mkdtemp(join(tmpdir(), 'specdesk-browser-home-'))
	let token: string
	let account: TestAccount
	let project: G0Project | undefined
	try {
		// 平台帳號建在這個伺服器的 SPECDESK_HOME 裡的平台資料庫，伺服器子程序開的是同一個（P0-05）。這位 Owner 是
		// 專案唯一的專案管理（G0 的建立者）。
		const owner = await createPasswordAccount({ home, admin: options.ownerAdmin === true })
		// fixture 是目前版本的 Workspace（schemaVersion 1）：根目錄只有 workspace.json，內容是合法的 Workspace 設定
		// （和 `currentManifest()` 相同，見 tests/workspace-layout.test.ts）。放在遠端 repo 的 `.specdesk/`，G0 之後在 clone 裡。
		project = await withPlatformProjects({ ...process.env, SPECDESK_HOME: home }, services => createG0Project(services, {
			dataDirectory: home,
			adminAccountId: owner.id,
			templates: ['project-admin'],
			prepare: workTree => cp(WORKBENCH_FIXTURE_WORKSPACE, join(workTree, '.specdesk'), { recursive: true }),
		}))
		await options.prepare?.(project.workspaceRoot)
		account = { ...owner, nickname: 'tester' }
		// 同一個人的個人 token（P0-07）：照他在專案裡的職責。
		token = await provisionToken(project.workspaceRoot, { nickname: 'tester', accountId: account.id }, { home })
	}
	catch (error) {
		await project?.remote.dispose()
		await rm(home, { recursive: true, force: true })
		throw error
	}
	const workspaceRoot = project.workspaceRoot
	const g0 = project
	const port = options.port ?? await freePort()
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
				if (listeningOn(output, origin) && (await fetch(`${origin}/api/health`)).ok) return 'ready'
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
