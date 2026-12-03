import { execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'

/**
 * 測試用的本機 Git HTTP 伺服器（P0-09）：用 `git http-backend`（CGI）服務一個 bare repo，加上 Basic 認證，模擬
 * HTTPS token 的遠端（只聽 loopback，用 `http://`，所以 G0 要開 `allowInsecureHttp`）。`token` 可以隨時換掉，模擬
 * token 被撤銷；`requests` 記下每個請求帶的帳號和密碼，測試用來確認 git 沒有用到別的憑證。
 *
 * 給了 `tls`（{@link createTestCertificate}）時改用 `https://`：打包後的伺服器不接受 `http://` 的遠端，端到端驗收（P0-20）用這個，
 * 伺服器的 `GIT_SSL_CAINFO` 指到測試憑證（部署的 CA 設定照樣交給 git，23 §2 第 6 點）。
 */
export type GitHttpServer = Readonly<{
	/** `http://127.0.0.1:<port>/remote.git` */
	url: string
	/** 給了 `renamedFrom` 時，舊名稱的 URL（同一台伺服器，301 轉址到 {@link url}，像 GitHub 改名的 repo）。 */
	renamedUrl: string | undefined
	setToken(token: string): void
	/**
	 * 拒絕 push（P0-13）：之後帶了正確 token 的 receive-pack 請求回 HTTP 403 和這段訊息，像 GitHub 對沒有寫入權限的 token（在
	 * receive-pack 之前、通過 Basic 認證之後，D227）。`status: 401` 改回 401（只有 push 時 token 不被接受，例如剛好在 push 前被撤銷；
	 * git 回報 `Authentication failed`）。`stage: 'post'` 只拒絕送 pack 的 POST（`info/refs` 照常回應），git 回報 `RPC failed; HTTP 403`。
	 * undefined 恢復。
	 */
	setPushDenied(message: string | undefined, options?: Readonly<{ status?: 401 | 403; stage?: 'any' | 'post' }>): void
	/**
	 * 暫時連不上（D244 的測試）：之後每個請求都回 HTTP 503，git 回報 `unable to access`，分類成暫時性的網路錯誤（D202），不是認證
	 * 失敗。false 恢復。
	 */
	setUnavailable(unavailable: boolean): void
	/** 收到的、帶了正確 token 的 receive-pack 請求數（`info/refs?service=git-receive-pack` 和 POST 都算），測試用來確認有沒有重試。 */
	readonly receivePackRequests: () => number
	/** 每個 receive-pack 請求收到的時間（`Date.now()`），測試用來看重試的間隔。 */
	readonly receivePackTimes: () => readonly number[]
	/** 下一個帶了認證的請求先停住，直到呼叫回傳的函式（測試讓 fetch 停在半路）。 */
	holdNext(): () => void
	/** 收到的 Basic 認證（帳號、密碼）。 */
	readonly requests: readonly Readonly<{ username: string | undefined; password: string | undefined; path: string }>[]
	close(): Promise<void>
}>

/**
 * 一律回 302 轉址到 `target` 的 HTTP 伺服器（測試轉到其他主機時 token 不會跟著送過去）。
 * `requests` 記下收到的請求有沒有帶認證。
 */
export async function startRedirectServer(target: string): Promise<Readonly<{ url: string; requests: readonly Readonly<{ authorization: boolean }>[]; close(): Promise<void> }>> {
	const requests: { authorization: boolean }[] = []
	const server = createServer((request, response) => {
		requests.push({ authorization: request.headers.authorization !== undefined })
		const url = new URL(request.url ?? '/', 'http://127.0.0.1')
		response.writeHead(302, { Location: `${target}${url.pathname.replace(/^\/[^/]+/u, '')}${url.search}` })
		response.end()
	})
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/redirected.git`, requests, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}

/**
 * 只給 127.0.0.1 用的自簽憑證（`openssl`），放在 `directory`。回傳憑證、私鑰和憑證檔的路徑（當 `GIT_SSL_CAINFO`）。
 */
export function createTestCertificate(directory: string): Readonly<{ cert: Buffer; key: Buffer; certPath: string }> {
	const certPath = join(directory, 'git-https-cert.pem')
	const keyPath = join(directory, 'git-https-key.pem')
	execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'pipe' })
	return { cert: readFileSync(certPath), key: readFileSync(keyPath), certPath }
}

export async function startGitHttpServer(bareRepository: string, options: Readonly<{ token: string; username?: string; renamedFrom?: string; tls?: Readonly<{ cert: Buffer; key: Buffer }> }>): Promise<GitHttpServer> {
	let token = options.token
	let pushDenied: Readonly<{ message: string; status: 401 | 403; stage: 'any' | 'post' }> | undefined
	const receivePackTimes: number[] = []
	const requests: { username: string | undefined; password: string | undefined; path: string }[] = []
	const projectRoot = dirname(bareRepository)
	const repositoryName = bareRepository.slice(projectRoot.length + 1)

	let hold: Promise<void> | undefined
	let held = false
	let unavailable = false

	function handle(request: IncomingMessage, response: ServerResponse): void {
		if (hold && !held && request.headers.authorization) {
			held = true
			const waiting = hold
			hold = undefined
			// 等的時候先不讀 body，再處理。
			void waiting.then(() => serve(request, response))
			return
		}
		serve(request, response)
	}

	function serve(request: IncomingMessage, response: ServerResponse): void {
		const url = new URL(request.url ?? '/', 'http://127.0.0.1')
		if (unavailable) {
			response.writeHead(503, { 'Content-Type': 'text/plain' })
			response.end('service unavailable\n')
			return
		}
		const old = options.renamedFrom === undefined ? undefined : `/${options.renamedFrom}`
		if (old !== undefined && (url.pathname === old || url.pathname.startsWith(`${old}/`))) {
			// 改名的 repo：舊的路徑一律 301 到新的路徑（認證之前，像 GitHub）。
			requests.push({ username: undefined, password: undefined, path: url.pathname })
			response.writeHead(301, { Location: `/${repositoryName}${url.pathname.slice(old.length)}${url.search}` })
			response.end()
			return
		}
		const header = request.headers.authorization
		const decoded = header?.startsWith('Basic ') ? Buffer.from(header.slice(6), 'base64').toString('utf8') : undefined
		const separator = decoded?.indexOf(':') ?? -1
		const username = decoded !== undefined && separator >= 0 ? decoded.slice(0, separator) : undefined
		const password = decoded !== undefined && separator >= 0 ? decoded.slice(separator + 1) : undefined
		requests.push({ username, password, path: url.pathname })
		if (password !== token || (options.username !== undefined && username !== options.username)) {
			response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"', 'Content-Type': 'text/plain' })
			response.end('unauthorized')
			return
		}
		const post = url.pathname.endsWith('/git-receive-pack')
		const receivePack = post || url.searchParams.get('service') === 'git-receive-pack'
		if (receivePack) receivePackTimes.push(Date.now())
		if (pushDenied !== undefined && receivePack && (pushDenied.stage !== 'post' || post)) {
			response.writeHead(pushDenied.status, { 'Content-Type': 'text/plain', ...(pushDenied.status === 401 ? { 'WWW-Authenticate': 'Basic realm="test"' } : {}) })
			response.end(`${pushDenied.message}\n`)
			return
		}
		const env: Record<string, string> = {
			PATH: process.env.PATH ?? '/usr/bin:/bin',
			GIT_CONFIG_NOSYSTEM: '1',
			GIT_CONFIG_GLOBAL: '/dev/null',
			GIT_PROJECT_ROOT: projectRoot,
			GIT_HTTP_EXPORT_ALL: '1',
			REMOTE_USER: username ?? 'user',
			REQUEST_METHOD: request.method ?? 'GET',
			PATH_INFO: url.pathname,
			QUERY_STRING: url.search.replace(/^\?/u, ''),
			CONTENT_TYPE: request.headers['content-type'] ?? '',
			GATEWAY_INTERFACE: 'CGI/1.1',
		}
		if (request.headers['content-encoding']) env.HTTP_CONTENT_ENCODING = String(request.headers['content-encoding'])
		if (request.headers['git-protocol']) env.GIT_PROTOCOL = String(request.headers['git-protocol'])
		if (request.headers['content-length']) env.CONTENT_LENGTH = String(request.headers['content-length'])
		const child = spawn('git', ['http-backend'], { env, stdio: ['pipe', 'pipe', 'ignore'] })
		request.pipe(child.stdin)
		let buffer = Buffer.alloc(0)
		let headersDone = false
		child.stdout.on('data', (chunk: Buffer) => {
			if (headersDone) {
				response.write(chunk)
				return
			}
			buffer = Buffer.concat([buffer, chunk])
			const end = buffer.indexOf('\r\n\r\n')
			if (end < 0) return
			headersDone = true
			let status = 200
			const headers: Record<string, string> = {}
			for (const line of buffer.subarray(0, end).toString('utf8').split('\r\n')) {
				const index = line.indexOf(':')
				if (index < 0) continue
				const name = line.slice(0, index).trim()
				const value = line.slice(index + 1).trim()
				if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10)
				else headers[name] = value
			}
			response.writeHead(status, headers)
			response.write(buffer.subarray(end + 4))
		})
		child.on('close', () => {
			if (!headersDone) response.writeHead(500).end()
			else response.end()
		})
	}

	const server: Server = options.tls ? createHttpsServer({ cert: options.tls.cert, key: options.tls.key }, handle) : createServer(handle)
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	const port = (server.address() as AddressInfo).port
	const scheme = options.tls ? 'https' : 'http'
	return {
		url: `${scheme}://127.0.0.1:${port}/${repositoryName}`,
		renamedUrl: options.renamedFrom === undefined ? undefined : `${scheme}://127.0.0.1:${port}/${options.renamedFrom}`,
		setToken(next: string) { token = next },
		setPushDenied(message: string | undefined, denial: Readonly<{ status?: 401 | 403; stage?: 'any' | 'post' }> = {}) {
			pushDenied = message === undefined ? undefined : { message, status: denial.status ?? 403, stage: denial.stage ?? 'any' }
		},
		setUnavailable(next: boolean) { unavailable = next },
		receivePackRequests: () => receivePackTimes.length,
		receivePackTimes: () => [...receivePackTimes],
		holdNext() {
			let release!: () => void
			hold = new Promise<void>((resolve) => { release = resolve })
			held = false
			return () => release()
		},
		requests,
		close: () => new Promise<void>(resolve => server.close(() => resolve())),
	}
}
