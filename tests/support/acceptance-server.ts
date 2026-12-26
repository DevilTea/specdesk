import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

import { openDatabase, type PlatformDatabase } from '../../src/platform/database/connection'
import { INSTANCE_LEASE_TABLE } from '../../src/platform/instance-guard/database-lease'
import type { TestDatabaseTarget } from './database'
import { waitUntil } from './remote-hooks'
import { freePort, listeningOn } from './workbench-server'

/**
 * 端到端驗收（P0-20）用的伺服器：打包後的 Nitro 伺服器（`.output/server/index.mjs`，`pnpm build` 產生）當子程序，平台資料庫是
 * `createTestDatabase` 給的那一個，人透過 HTTP、Agent 透過 MCP、部署的人透過 CLI 操作，和正式部署一樣。
 *
 * - SQLite：資料目錄是測試資料庫所在的目錄，資料庫就是資料目錄裡的預設檔案（沒有設定 `SPECDESK_DATABASE_URL`，29 §5）。
 * - PostgreSQL：資料目錄是另一個暫時目錄，`SPECDESK_DATABASE_URL` 指向這個測試自己的 schema。SQLite 也可以把資料庫放在資料目錄
 *   外面（`databaseOutsideDataDirectory`）。
 * - 遠端是本機的 bare repo（D26），所以打開 `SPECDESK_ALLOW_LOCAL_REMOTES`；不連到任何外部主機。
 *
 * `crash()` 只對伺服器的 node 程序送 SIGKILL（D229）：它啟動的 git 子程序變成孤兒、照常跑完，像遠端主機在連線中斷之後照樣處理
 * 已經送到的 push。之後要用 `quiesceRemote`（`remote-hooks.ts`）等它們結束。崩潰留下的資料庫租約要到期才能重新啟動（D194），
 * `expireLease()` 直接把租約改成已經到期，代替等 60 秒。
 */
export type AcceptanceServer = Readonly<{
	origin: string
	dataDirectory: string
	/** 伺服器和 CLI 共用的環境變數。 */
	env: Readonly<Record<string, string>>
	/** 伺服器程序是否還在執行。 */
	running: () => boolean
	/** 伺服器到目前為止的輸出（失敗訊息附上）。 */
	output: () => string
	/** 在同一個資料目錄和資料庫執行 `specdesk <args>`，回傳 stdout（D193：伺服器執行中也能用）。 */
	cli: (...args: string[]) => Promise<string>
	/** 正常關閉（SIGTERM），等程序結束。 */
	stop: () => Promise<void>
	/** SIGKILL 伺服器的 node 程序，等它結束（不碰它的子程序）。 */
	crash: () => Promise<void>
	/** 把資料庫裡的實例租約改成已經到期（崩潰之後重新啟動前用）。 */
	expireLease: () => Promise<void>
	/**
	 * 直接打開這個平台的資料庫（例如模擬資料庫從比較舊的備份還原）。伺服器停著的時候才用，避免和伺服器的寫入互相干擾。
	 */
	withDatabase: <T>(run: (database: PlatformDatabase) => Promise<T>) => Promise<T>
	/** 在同一個 port、資料目錄和資料庫啟動新的伺服器程序，等到 `/api/health` 回應。 */
	start: () => Promise<void>
	/** 關掉伺服器（還在跑時 SIGTERM，逾時再 SIGKILL）。不刪任何目錄。 */
	close: () => Promise<void>
}>

const REPOSITORY_ROOT = join(import.meta.dirname, '..', '..')
const SERVER = join(REPOSITORY_ROOT, '.output', 'server', 'index.mjs')
const CLI = join(REPOSITORY_ROOT, 'bin', 'specdesk.mjs')
const READY_TIMEOUT_MS = 30_000
const STOP_TIMEOUT_MS = 20_000
const execFileAsync = promisify(execFile)

export type AcceptanceServerOptions = Readonly<{
	/**
	 * SQLite 的資料庫放在資料目錄外面（`SPECDESK_DATABASE_URL=sqlite:///…`），資料目錄遺失時資料庫還在（23 §6 的情境）。
	 * PostgreSQL 本來就在資料目錄外面。
	 */
	databaseOutsideDataDirectory?: boolean
	/** 另外給伺服器和 CLI 的環境變數（例如部署設定的 `GIT_SSL_CAINFO`，23 §2 第 6 點）。 */
	env?: Readonly<Record<string, string>>
}>

export async function startAcceptanceServer(target: TestDatabaseTarget, options: AcceptanceServerOptions = {}): Promise<AcceptanceServer> {
	const outside = target.kind === 'postgres' || options.databaseOutsideDataDirectory === true
	const dataDirectory = target.config.kind === 'sqlite' && !outside ? dirname(target.config.path) : join(target.home, 'server-data')
	await mkdir(dataDirectory, { recursive: true })
	const port = await freePort()
	const origin = `http://127.0.0.1:${port}`
	const env: Record<string, string> = {
		...options.env,
		SPECDESK_HOME: dataDirectory,
		SPECDESK_ALLOW_LOCAL_REMOTES: 'true',
		...(outside ? { SPECDESK_DATABASE_URL: target.url } : {}),
	}
	let child: ChildProcess | undefined
	let output = ''

	const exited = (process: ChildProcess) => process.exitCode !== null || process.signalCode !== null
	const waitExit = (process: ChildProcess) => exited(process) ? Promise.resolve() : new Promise<void>(resolve => process.once('exit', () => resolve()))

	async function start(): Promise<void> {
		if (child && !exited(child)) throw new Error('The acceptance server is already running.')
		output = ''
		const spawned = spawn(process.execPath, [SERVER], {
			stdio: ['ignore', 'pipe', 'pipe'],
			env: { ...process.env, ...env, HOST: '127.0.0.1', PORT: String(port), NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port) },
		})
		child = spawned
		spawned.stdout!.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
		spawned.stderr!.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
		try {
			await waitUntil(async () => {
				if (exited(spawned)) throw new Error(`The acceptance server exited before it was ready (${spawned.exitCode ?? spawned.signalCode}).\n${output}`)
				try {
					return listeningOn(output, origin) && (await fetch(`${origin}/api/health`)).ok
				}
				catch {
					return false
				}
			}, READY_TIMEOUT_MS, `the acceptance server on ${origin}`)
		}
		catch (error) {
			// 沒有在時間內回應：不留下還在跑的伺服器程序（它會一直占著資料目錄和租約），結束它、等它退出之後再回報。
			if (!exited(spawned)) {
				const done = waitExit(spawned)
				spawned.kill('SIGKILL')
				await done
			}
			throw error instanceof Error ? new Error(`${error.message}\n${output}`, { cause: error }) : error
		}
	}

	async function signal(name: NodeJS.Signals): Promise<void> {
		if (!child || exited(child)) return
		const running = child
		const done = waitExit(running)
		running.kill(name)
		let timer: NodeJS.Timeout | undefined
		const late = new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), STOP_TIMEOUT_MS) })
		const outcome = await Promise.race([done.then(() => 'done' as const), late])
		clearTimeout(timer)
		if (outcome === 'late') {
			running.kill('SIGKILL')
			await done
			throw new Error(`The acceptance server did not exit within ${STOP_TIMEOUT_MS} ms of ${name}.\n${output}`)
		}
	}

	async function withDatabase<T>(run: (database: PlatformDatabase) => Promise<T>): Promise<T> {
		const database = await openDatabase(target.config)
		try {
			return await run(database)
		}
		finally {
			await database.close()
		}
	}

	await start()
	return {
		origin,
		dataDirectory,
		env,
		running: () => child !== undefined && !exited(child),
		output: () => output,
		cli: async (...args) => (await execFileAsync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...env } })).stdout,
		stop: () => signal('SIGTERM'),
		crash: () => signal('SIGKILL'),
		expireLease: () => withDatabase(async (database) => {
			await database.db.updateTable(INSTANCE_LEASE_TABLE).set({ expires_at: 0 }).execute()
		}),
		withDatabase,
		start,
		async close() {
			try {
				await signal('SIGTERM')
			}
			catch {
				// 已經強制結束；關閉時不再追究。
			}
		},
	}
}

// 回應的 JSON 只在測試裡讀，不另外寫型別。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = Record<string, any>
export type Reply = Readonly<{ status: number; body: Json }>

/** 對伺服器發 JSON 請求的函式：人用 session cookie（改變狀態的請求帶 Origin，D186），token 用 Bearer。 */
export type HttpClient = (method: string, path: string, body?: unknown) => Promise<Reply>

export function httpClient(origin: string, credential: Readonly<{ cookie: string } | { bearer: string }>): HttpClient {
	const headers: Record<string, string> = 'cookie' in credential
		? { cookie: credential.cookie, origin }
		: { authorization: `Bearer ${credential.bearer}` }
	return async (method, path, body) => {
		const response = await fetch(`${origin}${path}`, {
			method,
			headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		})
		const text = await response.text()
		return { status: response.status, body: text === '' ? {} : JSON.parse(text) as Json }
	}
}

/** 登入的帳號；`displayName` 是 trailer 裡寫的顯示名稱（22 §4.1）。 */
export type SignedInAccount = Readonly<{ id: string; username: string; displayName: string; http: HttpClient }>

/**
 * 照部署的人和使用者的做法建立帳號：CLI `specdesk account create`（第一位平台管理員也是這樣建立，D193）印出一次性的設定連結，
 * 用它設定密碼（29 §3），再登入拿 session cookie。
 */
export async function createAccountWithCli(server: AcceptanceServer, username: string, options: Readonly<{ admin?: boolean }> = {}): Promise<SignedInAccount> {
	const printed = await server.cli('account', 'create', username, ...(options.admin ? ['--admin'] : []))
	const setupToken = /specdesk_setup_[a-z2-7]{52}/u.exec(printed)?.[0]
	if (!setupToken) throw new Error(`specdesk account create printed no setup link:\n${printed}`)
	const password = `${username} acceptance passphrase`
	const anonymous = httpClient(server.origin, { cookie: '' })
	const set = await anonymous('POST', '/api/auth/set-password', { token: setupToken, password })
	if (set.status !== 200) throw new Error(`Setting the password of ${username} answered ${set.status}: ${JSON.stringify(set.body)}`)
	const response = await fetch(`${server.origin}/api/auth/sign-in`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'origin': server.origin },
		body: JSON.stringify({ identifier: username, password }),
	})
	if (!response.ok) throw new Error(`Signing ${username} in answered ${response.status}: ${await response.text()}`)
	const cookie = (response.headers.get('set-cookie') ?? '').split(';', 1)[0]!
	const http = httpClient(server.origin, { cookie })
	const session = await http('GET', '/api/session')
	if (session.status !== 200 || typeof session.body.account?.id !== 'string') throw new Error(`The session of ${username} answered ${session.status}: ${JSON.stringify(session.body)}`)
	return { id: session.body.account.id as string, username, displayName: session.body.account.displayName as string, http }
}

/** Agent 的 MCP client（專案的端點，只接受 Bearer token，29 §3）。 */
export async function connectMcp(origin: string, slug: string, token: string): Promise<Readonly<{ call: (name: string, args?: Json) => Promise<Readonly<{ isError: boolean; body: Json }>>; close: () => Promise<void> }>> {
	const client = new Client({ name: 'specdesk-acceptance', version: '1.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2_000 } } })
	await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/projects/${slug}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
	return {
		async call(name, args = {}) {
			const result = await client.callTool({ name, arguments: args })
			return { isError: result.isError === true, body: result.structuredContent as Json }
		},
		close: () => client.close(),
	}
}
