import { spawn } from 'node:child_process'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname } from 'node:path'

/**
 * 測試用的本機 Git HTTP 伺服器（P0-09）：用 `git http-backend`（CGI）服務一個 bare repo，加上 Basic 認證，模擬
 * HTTPS token 的遠端（只聽 loopback，用 `http://`，所以 G0 要開 `allowInsecureHttp`）。`token` 可以隨時換掉，模擬
 * token 被撤銷；`requests` 記下每個請求帶的帳號和密碼，測試用來確認 git 沒有用到別的憑證。
 */
export type GitHttpServer = Readonly<{
	/** `http://127.0.0.1:<port>/remote.git` */
	url: string
	setToken(token: string): void
	/** 收到的 Basic 認證（帳號、密碼）。 */
	readonly requests: readonly Readonly<{ username: string | undefined; password: string | undefined; path: string }>[]
	close(): Promise<void>
}>

export async function startGitHttpServer(bareRepository: string, options: Readonly<{ token: string; username?: string }>): Promise<GitHttpServer> {
	let token = options.token
	const requests: { username: string | undefined; password: string | undefined; path: string }[] = []
	const projectRoot = dirname(bareRepository)
	const repositoryName = bareRepository.slice(projectRoot.length + 1)

	function handle(request: IncomingMessage, response: ServerResponse): void {
		const url = new URL(request.url ?? '/', 'http://127.0.0.1')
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

	const server: Server = createServer(handle)
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	const port = (server.address() as AddressInfo).port
	return {
		url: `http://127.0.0.1:${port}/${repositoryName}`,
		setToken(next: string) { token = next },
		requests,
		close: () => new Promise<void>(resolve => server.close(() => resolve())),
	}
}
