#!/usr/bin/env node

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import { connect, createServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'

import { withBundled } from '../bin/bundle.mjs'

const host = '127.0.0.1'
// 平台設定（P0-03、D190）：SPECDESK_SECRET_KEY 每一種模式都必填；用一把只在這次 smoke 使用的金鑰，
// 下面每個子程序都從 process.env 繼承。
process.env.SPECDESK_SECRET_KEY = randomBytes(32).toString('base64')
// 專案的遠端是本機的 bare repo（D26）：本機路徑當遠端預設關閉（23 §2〔推得：D26〕），smoke 明確打開。
process.env.SPECDESK_ALLOW_LOCAL_REMOTES = 'true'
/** 專案 clone 裡的 Workspace（`$SPECDESK_HOME/projects/<id>/clone/.specdesk`，P0-09）。 */
let workspaceRoot
let specdeskHome
/** 本機的 bare repo（專案的遠端，D26）和建立它的工作目錄。 */
let remoteRoot
let remoteRepository
// The configured-origin run: a fresh roster home (first run), and the self-signed TLS material of its proxy.
let originsHome
let tlsDir
const proxies = new Set()

// Every child server is stopped, and has exited, before the temporary directories are removed: a
// server still shutting down writes into the Workspace, and removing it under that writer fails
// with ENOTEMPTY and masks the error that stopped the run.
// Each tracked child maps to whether it leads its own process group (see stopChild).
const children = new Map()
let stopping = false
let cleanupPromise
function cleanup() {
	// Set synchronously with the snapshot below, so no spawn can slip in after it (spawnTracked).
	stopping = true
	cleanupPromise ??= (async () => {
		await Promise.all([...children.keys()].map(stopChild))
		await Promise.all([...proxies].map(proxy => new Promise((resolve) => { proxy.closeAllConnections(); proxy.close(() => resolve()) })))
		const dirs = [specdeskHome, originsHome, tlsDir, remoteRoot].filter(dir => dir !== undefined)
		const removed = await Promise.allSettled(dirs.map(dir => rm(dir, { recursive: true, force: true, maxRetries: 5 })))
		const failures = removed.filter(result => result.status === 'rejected').map(result => result.reason)
		if (failures.length > 0) throw new AggregateError(failures, 'Server smoke cleanup could not remove its temporary directories.')
	})()
	return cleanupPromise
}
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
	process.once(signal, () => {
		console.error(`Server smoke interrupted by ${signal}; cleaning up.`)
		cleanup().catch(error => console.error(error)).finally(() => process.exit(code))
	})
}

/** spawn() that registers the child for cleanup, and refuses to start one once cleanup has begun. */
function spawnTracked(command, args, options) {
	if (stopping) throw new Error('Server smoke is cleaning up; not starting another process.')
	const child = spawn(command, args, options)
	children.set(child, options.detached === true)
	return child
}

let port
let auth
/** 登入過的帳號的 session cookie（`name=value`），帳號名稱對應（P0-07 建立 token 用）。 */
const sessions = new Map()
let failed = false
try {
	// Access rosters and the platform database live in a private SPECDESK_HOME, never the developer's ~/.specdesk.
	specdeskHome = await mkdtemp(join(tmpdir(), 'specdesk-smoke-home-'))

	// Tokens are created through the CLI exactly as a user would (accepted identity decision D17).
	const cliBaseEnv = { ...process.env, SPECDESK_HOME: specdeskHome }
	const specdeskCli = (...args) => execFileSync(process.execPath, ['bin/specdesk.mjs', ...args], { encoding: 'utf8', env: cliBaseEnv })

	// P0-09：伺服器一律自己 clone 專案的 repo（D25），所以 smoke 先做本機的 bare repo 當遠端（D26）：工作目錄放一個已經有
	// Workspace 的 repo（初始化變更集寫的設定加上 Access presets，和測試用的同一份；`specdesk init` 移除了，D214；從初始化
	// 變更集建立 Workspace 的路徑由 smoke:package 涵蓋），commit 之後 clone 成 bare repo。另外一個沒有任何 commit 的 bare
	// repo，給 D175 的「空 repo 拒絕」。
	remoteRoot = await mkdtemp(join(tmpdir(), 'specdesk-smoke-remote-'))
	const source = join(remoteRoot, 'source')
	const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Smoke', GIT_AUTHOR_EMAIL: 'smoke@example.com', GIT_COMMITTER_NAME: 'Smoke', GIT_COMMITTER_EMAIL: 'smoke@example.com' }
	const git = (...args) => execFileSync('git', args, { encoding: 'utf8', env: gitEnv })
	git('init', '-q', '-b', 'main', source)
	await withBundled('tests/support/workspace-layout.ts', ({ writeCurrentWorkspace }) => writeCurrentWorkspace(join(source, '.specdesk')))
	// The current product schema, from the package (the server opens it as `current`).
	const { specdeskWorkspaceSchemaVersion } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
	if (JSON.parse(await readFile(join(source, '.specdesk', 'workspace.json'), 'utf8')).schemaVersion !== specdeskWorkspaceSchemaVersion)
		throw new Error('The smoke Workspace is not at the current schemaVersion.')
	git('-C', source, 'add', '-A')
	git('-C', source, 'commit', '-q', '-m', 'Workspace')
	remoteRepository = join(remoteRoot, 'spec.git')
	git('clone', '-q', '--bare', source, remoteRepository)
	const emptyRepository = join(remoteRoot, 'empty.git')
	git('init', '-q', '--bare', emptyRepository)

	const probe = createServer()
	await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, host, resolve) })
	const address = probe.address()
	if (!address || typeof address === 'string') throw new Error('Could not select a local port for the Nitro smoke check.')
	port = address.port
	await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))

	const server = spawnTracked(process.execPath, ['.output/server/index.mjs'], {
		stdio: ['ignore', 'pipe', 'pipe'],
		env: {
			...process.env,
			SPECDESK_HOME: specdeskHome,
			HOST: host,
			PORT: String(port),
			NITRO_HOST: host,
			NITRO_PORT: String(port),
			// 還沒有依專案區分的過渡期路由（P0-18 之前）服務的專案；伺服器啟動時它還不存在，G0 之後才可以用。
			SPECDESK_DEV_PROJECT: 'smoke',
			// 平台設定的對外網址（P0-03）：直接啟動的伺服器也接受這個 origin。
			SPECDESK_PUBLIC_URL: 'https://specdesk-env.test',
		},
	})
	let serverOutput = ''
	server.stdout.setEncoding('utf8').on('data', chunk => serverOutput += chunk)
	server.stderr.setEncoding('utf8').on('data', chunk => serverOutput += chunk)

	const deadline = Date.now() + 15_000
	let health
	while (Date.now() < deadline) {
		if (server.exitCode !== null) throw new Error(`Nitro server exited before becoming ready.\n${serverOutput}`)
		// 平台資料庫開啟並完成 migration 之前，/api/health 回 503（P0-04），繼續等。
		try {
			health = await fetch(`http://${host}:${port}/api/health`)
			if (health.status !== 503) break
		}
		catch { /* not listening yet */ }
		await new Promise(resolve => setTimeout(resolve, 150))
	}
	if (!health) throw new Error(`Nitro server did not become ready within 15 seconds.\n${serverOutput}`)
	if (health.status !== 200 || JSON.stringify(await health.json()) !== JSON.stringify({ status: 'ok' }))
		throw new Error('GET /api/health returned an unexpected response.')
	const viaPublicUrl = await request('GET', '/api/health', { host: 'specdesk-env.test' })
	if (viaPublicUrl.status !== 200 || !serverOutput.includes('configured origin https://specdesk-env.test'))
		throw new Error(`SPECDESK_PUBLIC_URL was not served as a configured origin (HTTP ${viaPublicUrl.status}).\n${serverOutput}`)
	if (serverOutput.includes(process.env.SPECDESK_SECRET_KEY))
		throw new Error('The server printed SPECDESK_SECRET_KEY.')

	// 專案和它的 G0，全程透過 HTTP（P0-18 的精靈呼叫的同一組路由）。
	const smoke = await bootstrapProject(specdeskCli, { username: 'smoke-admin', slug: 'smoke', remote: remoteRepository, home: specdeskHome })
	workspaceRoot = smoke.workspaceRoot
	await smokeG0Refusals(smoke, { remote: remoteRepository, empty: emptyRepository })

	const anonymous = await fetch(`http://${host}:${port}/api/resources/workspace/workspace`)
	if (anonymous.status !== 401 || (await anonymous.json()).code !== 'auth.required')
		throw new Error(`An unauthenticated /api read returned HTTP ${anonymous.status}, expected 401 auth.required.`)

	// 專案的 token（P0-07）：成員登入 Workbench 之後替自己建立，名冊不再發 token。
	const token = await issueProjectToken(specdeskCli, 'smoke-agent', 'UX,專案設定', 'agent', 'smoke')
	auth = { authorization: `Bearer ${token}` }
	// 另一個專案的 token 一律拒絕（D123）：smoke-agent 建立一個專案，替自己發那個專案的 token。
	specdeskCli('project', 'create', 'smoke-other', '--name', 'Other', '--admin', 'smoke-agent')
	const foreignToken = await createTokenFor('smoke-agent', 'smoke-other', 'agent')
	const mcpInit = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } })
	const mcpHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
	const anonymousMcp = await fetch(`http://${host}:${port}/projects/smoke/mcp`, { method: 'POST', headers: mcpHeaders, body: mcpInit })
	if (anonymousMcp.status !== 401 || anonymousMcp.headers.get('www-authenticate') !== 'Bearer realm="specdesk"')
		throw new Error(`/projects/smoke/mcp without a token returned HTTP ${anonymousMcp.status}, expected 401 with WWW-Authenticate.`)
	const foreignMcp = await fetch(`http://${host}:${port}/projects/smoke/mcp`, { method: 'POST', headers: { ...mcpHeaders, authorization: `Bearer ${foreignToken}` }, body: mcpInit })
	if (foreignMcp.status !== 401 || !(await foreignMcp.json()).message?.includes('belongs to another project'))
		throw new Error(`/projects/smoke/mcp with another project's token returned HTTP ${foreignMcp.status}, expected 401 naming another project.`)
	const tokenMcp = await fetch(`http://${host}:${port}/projects/smoke/mcp`, { method: 'POST', headers: { ...mcpHeaders, ...auth }, body: mcpInit })
	if (tokenMcp.status !== 200) throw new Error(`/projects/smoke/mcp with a project token returned HTTP ${tokenMcp.status}.`)
	// MCP 只接受 Bearer token（D186）：session cookie 不算。
	const cookieMcp = await fetch(`http://${host}:${port}/projects/smoke/mcp`, { method: 'POST', headers: { ...mcpHeaders, cookie: sessions.get('smoke-agent'), origin: `http://${host}:${port}` }, body: mcpInit })
	if (cookieMcp.status !== 401) throw new Error(`/projects/smoke/mcp with only a session cookie returned HTTP ${cookieMcp.status}, expected 401.`)
	// 過渡期的 /mcp 移除了（P0-17），回 404 指向依專案的端點。
	const removedMcp = await fetch(`http://${host}:${port}/mcp`, { method: 'POST', headers: { ...mcpHeaders, ...auth }, body: mcpInit })
	if (removedMcp.status !== 404 || (await removedMcp.json()).code !== 'request.not_found') throw new Error(`The removed /mcp returned HTTP ${removedMcp.status}, expected 404 request.not_found.`)
	if (serverOutput.includes(token)) throw new Error('The server printed a project token.')
	const wellKnown = await fetch(`http://${host}:${port}/.well-known/oauth-authorization-server`)
	if (wellKnown.status !== 404 || !wellKnown.headers.get('content-type')?.includes('application/json'))
		throw new Error(`/.well-known/* returned HTTP ${wellKnown.status}, expected a JSON 404.`)

	const workspace = await fetch(`http://${host}:${port}/api/resources/workspace/workspace`, { headers: auth })
	if (workspace.status !== 200) throw new Error(`The project's Workspace route returned HTTP ${workspace.status}.`)
	const body = await workspace.json()
	if (body.resource?.schemaVersion !== specdeskWorkspaceSchemaVersion || body.inspection?.state !== 'current')
		throw new Error(`The project's Workspace route returned an unexpected body: ${JSON.stringify(body)}`)

	console.log(`Nitro smoke passed: health, a project created and connected to a local bare repository through G0 over HTTP (verify, clone, an empty repository and a bound repository refused, an SSH key with only its public key shown), 401 without a token, for another project's token and for a session cookie on /projects/smoke/mcp, a project token created in the Workbench session on /api and the project MCP endpoint, the removed /mcp answering 404, and the project's Workspace API against schemaVersion ${specdeskWorkspaceSchemaVersion}.`)

	await smokeAccessPresets(specdeskCli)

	// `specdesk dev` below reuses the port, so this server must have exited first.
	await stopChild(server)
	await smokeLoopbackOnlyCli()
	const originsStarted = Date.now()
	await smokeConfiguredOrigins()
	console.log(`Configured-origin smoke passed in ${Date.now() - originsStarted} ms.`)
}
catch (error) {
	failed = true
	throw error
}
finally {
	// A cleanup failure must not replace the error that stopped the run.
	await cleanup().catch((error) => {
		if (!failed) throw error
		console.error('Server smoke cleanup also failed:', error)
	})
}

/**
 * Sends SIGTERM and resolves once the child has exited, with SIGKILL after a 10 s grace period.
 * A detached child leads its own process group: `specdesk dev` forwards SIGTERM to the Nitro server it
 * spawns and exits after it, but SIGKILL cannot be forwarded, so the fallback kills the whole group,
 * and once the leader has exited the group is swept for a server it may have left behind.
 */
async function stopChild(child) {
	if (child.pid === undefined) return // never started
	const group = children.get(child) === true
	const kill = (signal) => {
		try {
			if (group) process.kill(-child.pid, signal)
			else child.kill(signal)
		}
		catch (error) {
			if (error.code !== 'ESRCH') throw error
		}
	}
	if (child.exitCode === null && child.signalCode === null) {
		const exited = new Promise(resolve => child.once('exit', resolve))
		child.kill('SIGTERM')
		const forceKill = setTimeout(() => kill('SIGKILL'), 10_000)
		await exited
		clearTimeout(forceKill)
	}
	if (group) kill('SIGKILL')
}

// Without --host and --origin, `specdesk dev` must bind and accept loopback only (Rule
// 01a12500-a7f3-7da3-b330-f5451f74a2f8), and must refuse a non-loopback HOST and a wildcard bind
// without an origin.
async function smokeLoopbackOnlyCli() {
	const cliEnv = { ...process.env, SPECDESK_HOME: specdeskHome }
	for (const name of ['HOST', 'NITRO_HOST', 'NITRO_PORT', 'NITRO_UNIX_SOCKET']) delete cliEnv[name]

	const refused = spawnSync(process.execPath, ['bin/specdesk.mjs', 'dev', '--project', 'smoke'], {
		encoding: 'utf8',
		env: { ...cliEnv, HOST: '0.0.0.0', PORT: String(port) },
		timeout: 15_000,
	})
	if (refused.status !== 2 || !refused.stderr.includes('takes its bind address from --host only'))
		throw new Error(`specdesk dev did not refuse HOST=0.0.0.0 (exit ${refused.status}).\n${refused.stdout}${refused.stderr}`)
	// A wildcard bind needs at least one configured origin (Rule 01a12500-a9c5-74e6-868a-2a6f4a5f3315).
	const wildcard = spawnSync(process.execPath, ['bin/specdesk.mjs', 'dev', '--project', 'smoke', '--host', '0.0.0.0'], {
		encoding: 'utf8',
		env: { ...cliEnv, PORT: String(port) },
		timeout: 15_000,
	})
	if (wildcard.status !== 2 || !wildcard.stderr.includes('needs at least one --origin'))
		throw new Error(`specdesk dev did not refuse --host 0.0.0.0 without an origin (exit ${wildcard.status}).\n${wildcard.stdout}${wildcard.stderr}`)
	// The packaged server run directly stays loopback-only (Rule 01a11485-ee85-7844-b82f-fd6a7cebb763),
	// and specdesk serves plain HTTP only (Rule 01a12500-bbed-7aaa-a9bf-869e5e09bd45).
	for (const [label, env, expected] of [
		['HOST=0.0.0.0', { HOST: '0.0.0.0' }, 'listens on loopback only'],
		['NITRO_SSL_CERT/NITRO_SSL_KEY', { NITRO_SSL_CERT: 'cert', NITRO_SSL_KEY: 'key' }, 'specdesk serves plain HTTP only'],
	]) {
		const direct = spawnSync(process.execPath, ['.output/server/index.mjs'], { encoding: 'utf8', env: { ...cliEnv, PORT: String(port), ...env }, timeout: 15_000 })
		if (direct.status !== 2 || !direct.stderr.includes(expected))
			throw new Error(`The packaged server run directly did not refuse ${label} (exit ${direct.status}).\n${direct.stdout}${direct.stderr}`)
	}
	// 平台設定（P0-03、D190）：沒有金鑰時拒絕並說明怎麼產生；多個問題一次列出，訊息裡不含金鑰本身。
	const keylessEnv = { ...cliEnv, PORT: String(port) }
	delete keylessEnv.SPECDESK_SECRET_KEY
	const keyless = spawnSync(process.execPath, ['.output/server/index.mjs'], { encoding: 'utf8', env: keylessEnv, timeout: 15_000 })
	if (keyless.status !== 2 || !keyless.stderr.includes('SPECDESK_SECRET_KEY is not set') || !keyless.stderr.includes('openssl rand -base64 32'))
		throw new Error(`The packaged server did not refuse to start without SPECDESK_SECRET_KEY (exit ${keyless.status}).\n${keyless.stdout}${keyless.stderr}`)
	const shortKey = Buffer.from('a twenty byte secret').toString('base64')
	const invalid = spawnSync(process.execPath, ['.output/server/index.mjs'], {
		encoding: 'utf8',
		env: { ...cliEnv, PORT: String(port), SPECDESK_SECRET_KEY: shortKey, SPECDESK_LISTEN_HOST: '0.0.0.0', SPECDESK_LOG_LEVEL: 'verbose' },
		timeout: 15_000,
	})
	const invalidOutput = `${invalid.stdout}${invalid.stderr}`
	if (invalid.status !== 2 || !invalidOutput.includes('(3 problems)') || !invalidOutput.includes('decodes to 20 bytes') || !invalidOutput.includes('SPECDESK_LISTEN_HOST 0.0.0.0 listens on every network interface') || !invalidOutput.includes('SPECDESK_LOG_LEVEL "verbose"'))
		throw new Error(`The packaged server did not list every platform configuration problem (exit ${invalid.status}).\n${invalidOutput}`)
	if (invalidOutput.includes(shortKey)) throw new Error('The platform configuration error printed SPECDESK_SECRET_KEY.')

	// Detached, so stopChild can kill the CLI and its Nitro server together as one process group.
	// It then no longer receives a terminal's SIGINT; the signal handlers above stop it instead.
	const cli = spawnTracked(process.execPath, ['bin/specdesk.mjs', 'dev', '--project', 'smoke'], {
		stdio: ['ignore', 'pipe', 'pipe'],
		env: { ...cliEnv, PORT: String(port) },
		detached: true,
	})
	let cliOutput = ''
	cli.stdout.setEncoding('utf8').on('data', chunk => cliOutput += chunk)
	cli.stderr.setEncoding('utf8').on('data', chunk => cliOutput += chunk)
	try {
		const deadline = Date.now() + 15_000
		// /api/health 在平台資料庫完成 migration 之後才回 200（P0-04），所以也等資料庫那一行。
		while (!cliOutput.includes('Listening on ') || !cliOutput.includes('specdesk: platform database ')) {
			if (cli.exitCode !== null) throw new Error(`specdesk dev exited before listening.\n${cliOutput}`)
			if (Date.now() > deadline) throw new Error(`specdesk dev did not start within 15 seconds.\n${cliOutput}`)
			await new Promise(resolve => setTimeout(resolve, 100))
		}
		if (!cliOutput.includes(`Listening on http://127.0.0.1:${port}`))
			throw new Error(`specdesk dev did not report a loopback listener.\n${cliOutput}`)

		const exposed = []
		const addresses = Object.values(networkInterfaces()).flat().filter(item => item && !item.internal)
		for (const item of addresses) {
			if (item.family === 'IPv6' && item.scopeid) continue // link-local needs a zone id
			if (await canConnect(item.address, port)) exposed.push(item.address)
		}
		if (exposed.length > 0)
			throw new Error(`specdesk dev accepted connections on non-loopback addresses: ${exposed.join(', ')}`)

		const allowed = await request('GET', '/', {})
		if (allowed.status !== 200 || allowed.headers['x-frame-options'] !== 'SAMEORIGIN' || allowed.headers['content-security-policy'] !== 'frame-ancestors \'self\'')
			throw new Error(`Workbench HTML is missing frame-ancestors protection: ${JSON.stringify(allowed.headers)}`)
		const asset = allowed.body.match(/\/_nuxt\/[^"]+\.js/u)?.[0]
		const checks = [
			['GET', '/api/health', { host: `localhost:${port}` }, 200],
			['GET', '/api/health', { host: `rebind.attacker.test:${port}` }, 421],
			['GET', asset ?? '/_nuxt/missing.js', { host: `rebind.attacker.test:${port}` }, 421],
			['POST', '/projects/smoke/mcp', { 'host': `rebind.attacker.test:${port}`, 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' }, 421],
			// 原本用 POST /api/resources/list，它隨後續階段的程式碼移出版控（D188）；改用留下的寫入路由
			// PUT /api/access-presets。Agent token 通過 gate 後由路由以 auth.scope_denied 拒絕（presets.manage 對應專案管理，Agent token 拿不到）。
			['PUT', '/api/access-presets', { 'content-type': 'application/json', 'origin': 'https://attacker.test' }, 403],
			['PUT', '/api/access-presets', { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }, 403],
			['PUT', '/api/access-presets', { 'content-type': 'text/plain' }, 415],
			['PUT', '/api/access-presets', { 'content-type': 'application/json' }, 401],
			['PUT', '/api/access-presets', { 'content-type': 'application/json', ...auth }, 403, 'auth.scope_denied'],
			['PUT', '/api/access-presets', { 'content-type': 'application/json', ...auth, 'origin': `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' }, 403, 'auth.scope_denied'],
		]
		for (const [method, path, headers, expected, expectedCode] of checks) {
			const response = await request(method, path, headers, method === 'PUT' ? JSON.stringify({ expectedRevision: null, presets: [] }) : undefined)
			if (response.status !== expected || (expectedCode !== undefined) !== response.body.includes('"auth.scope_denied"'))
				throw new Error(`${method} ${path} ${JSON.stringify(headers)} returned HTTP ${response.status}, expected ${expected}${expectedCode ? ` ${expectedCode}` : ''}: ${response.body}`)
			if (Object.keys(response.headers).some(name => name.startsWith('access-control-')))
				throw new Error(`${method} ${path} sent CORS headers: ${JSON.stringify(response.headers)}`)
		}
		console.log(`Loopback smoke passed: specdesk dev listens on 127.0.0.1 only (${addresses.length} non-loopback address(es) refused), refuses HOST=0.0.0.0, gates Host, Origin, Sec-Fetch-Site and Content-Type, and requires a credential.`)
	}
	finally {
		await stopChild(cli)
	}
}

// Network access (Feature 01a12500-a0a0-74c0-b83b-3dbb628689e4): `specdesk dev --host 0.0.0.0` with two
// configured origins, each reached through a minimal local reverse proxy that forwards the client's
// `Host` and streams responses unbuffered, as the README asks of nginx. One proxy is plain HTTP (a
// LAN origin); the other terminates TLS with a self-signed certificate (an https origin), which
// needs openssl. Every wait polls with a deadline; nothing sleeps for a fixed time.
async function smokeConfiguredOrigins() {
	originsHome = await mkdtemp(join(tmpdir(), 'specdesk-smoke-origins-home-'))
	const cliEnv = { ...process.env, SPECDESK_HOME: originsHome, PORT: String(port) }
	for (const name of ['HOST', 'NITRO_HOST', 'NITRO_PORT', 'NITRO_UNIX_SOCKET', 'NITRO_SSL_CERT', 'NITRO_SSL_KEY']) delete cliEnv[name]
	const specdeskCli = (...args) => execFileSync(process.execPath, ['bin/specdesk.mjs', ...args], { encoding: 'utf8', env: cliEnv })

	// The TLS proxy's certificate; without openssl the https origin is reached over plain HTTP,
	// which the server cannot tell apart: it never looks at the transport or forwarding headers.
	let tls
	try {
		tlsDir = await mkdtemp(join(tmpdir(), 'specdesk-smoke-tls-'))
		execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=specdesk-secure.test', '-keyout', join(tlsDir, 'key.pem'), '-out', join(tlsDir, 'cert.pem')], { stdio: 'ignore' })
		tls = { key: await readFile(join(tlsDir, 'key.pem')), cert: await readFile(join(tlsDir, 'cert.pem')) }
	}
	catch {
		console.log('Configured-origin smoke: openssl is unavailable, so the https origin\'s proxy forwards plain HTTP.')
	}

	const forward = scheme => (req, res) => {
		// Like nginx's `proxy_set_header Host $http_host`: the client's Host goes through unchanged.
		// The X-Forwarded-* headers a proxy usually adds must not change anything (Rule 01a12500-ba1c-7a07-8341-2a8b0691e8c5).
		const upstream = httpRequest({ host, port, method: req.method, path: req.url, headers: { ...req.headers, 'x-forwarded-proto': scheme, 'x-forwarded-for': req.socket.remoteAddress } }, (upstreamResponse) => {
			res.writeHead(upstreamResponse.statusCode, upstreamResponse.headers)
			upstreamResponse.pipe(res)
		})
		upstream.once('error', () => { res.destroy() })
		req.pipe(upstream)
	}
	const listen = async (server) => {
		proxies.add(server)
		await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve) })
		return server.address().port
	}
	const lanPort = await listen(createHttpServer(forward('http')))
	const securePort = await listen(tls ? createHttpsServer(tls, forward('https')) : createHttpServer(forward('https')))
	const lanOrigin = `http://specdesk-lan.test:${lanPort}`
	const secureOrigin = `https://specdesk-secure.test:${securePort}`

	// Through a proxy: connect to it on 127.0.0.1 and name the configured origin in `Host`.
	const viaProxy = (target, method, path, headers = {}, body) => new Promise((resolve, reject) => {
		const secure = target === secureOrigin && tls
		const options = { host, port: target === lanOrigin ? lanPort : securePort, method, path, headers: { host: new URL(target).host, ...headers }, ...(secure ? { rejectUnauthorized: false, servername: 'specdesk-secure.test' } : {}) }
		const req = (secure ? httpsRequest : httpRequest)(options, (res) => {
			let text = ''
			res.setEncoding('utf8').on('data', chunk => text += chunk).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }))
		})
		req.once('error', reject)
		req.end(body)
	})

	const cli = spawnTracked(process.execPath, ['bin/specdesk.mjs', 'dev', '--project', 'smoke', '--host', '0.0.0.0', '--origin', lanOrigin, '--origin', secureOrigin], {
		stdio: ['ignore', 'pipe', 'pipe'],
		env: cliEnv,
		detached: true,
	})
	let output = ''
	cli.stdout.setEncoding('utf8').on('data', chunk => output += chunk)
	cli.stderr.setEncoding('utf8').on('data', chunk => output += chunk)
	try {
		const deadline = Date.now() + 15_000
		// The first-run notice (no project yet: how to create the first platform administrator and the project) is
		// printed once the database is open, which may follow "Listening on".
		// /api/health 在平台資料庫完成 migration 之後才回 200（P0-04），所以也等資料庫那一行。
		while (!output.includes('Listening on ') || !output.includes('there is no project smoke yet') || !output.includes('specdesk: platform database ')) {
			if (cli.exitCode !== null) throw new Error(`specdesk dev with configured origins exited before listening.\n${output}`)
			if (Date.now() > deadline) throw new Error(`specdesk dev with configured origins did not start within 15 seconds.\n${output}`)
			await new Promise(resolve => setTimeout(resolve, 100))
		}

		// Startup output (Rules 01a12500-b4af-7446-a66e-40de3db3dac2, 01a12500-b2db-7083-973d-1bf90a859a5b, 01a12515-9c61-7916-a0d0-4bcf2537dfc9).
		for (const line of [`specdesk: loopback URL http://127.0.0.1:${port}`, `specdesk: configured origin ${lanOrigin}`, `specdesk: configured origin ${secureOrigin}`, `specdesk: warning: ${lanOrigin} is plain HTTP.`]) {
			if (!output.includes(line)) throw new Error(`specdesk dev did not print ${JSON.stringify(line)}.\n${output}`)
		}
		if (output.includes(`warning: ${secureOrigin}`)) throw new Error(`specdesk dev warned about the https origin.\n${output}`)
		// An http origin is listed, so the wildcard bind does not get the https-only warning.
		if (output.includes('only https origins')) throw new Error(`specdesk dev printed the https-only warning with an http origin listed.\n${output}`)
		// People sign in with platform accounts (P0-05): the first run prints how to create and link one, and no sign-in link.
		if (!output.includes('specdesk account create <username> --admin') || output.includes('/login#'))
			throw new Error(`The first-run output does not say how to create the first platform administrator, or still prints a sign-in link.\n${output}`)

		// The loopback default still holds.
		if ((await request('GET', '/api/health', {})).status !== 200) throw new Error('The loopback URL stopped answering with configured origins.')
		// 這個資料目錄的專案：同一個 bare repo，在這個平台上走一次 G0（綁定只在同一個平台裡檢查）。
		const originsWorkspace = (await bootstrapProject(specdeskCli, { username: 'origins-admin', slug: 'smoke', remote: remoteRepository, home: originsHome })).workspaceRoot

		// Host and Origin acceptance through the LAN proxy. 專案的 token（P0-07）在 loopback URL 上登入後建立。
		await request('GET', '/api/resources/workspace/workspace', {})
		const token = await issueProjectToken(specdeskCli, 'origin-agent', 'UX,專案設定', 'agent', 'smoke')
		const bearer = { authorization: `Bearer ${token}` }
		// 寫入路由改用 PUT /api/access-presets（見 smokeLoopbackOnlyCli）：通過 gate 的請求由路由以 auth.scope_denied 拒絕。
		const presetsBody = JSON.stringify({ expectedRevision: null, presets: [] })
		const checks = [
			[lanOrigin, 'GET', '/api/health', {}, 200],
			[lanOrigin, 'GET', '/', { host: `rebind.attacker.test:${lanPort}` }, 421],
			[lanOrigin, 'PUT', '/api/access-presets', { 'content-type': 'application/json', ...bearer }, 403, 'auth.scope_denied'],
			[lanOrigin, 'PUT', '/api/access-presets', { 'content-type': 'application/json', ...bearer, origin: lanOrigin, 'sec-fetch-site': 'same-origin' }, 403, 'auth.scope_denied'],
			[lanOrigin, 'PUT', '/api/access-presets', { 'content-type': 'application/json', ...bearer, origin: secureOrigin }, 403],
			[lanOrigin, 'PUT', '/api/access-presets', { 'content-type': 'application/json', ...bearer, origin: 'https://attacker.test' }, 403],
			[secureOrigin, 'PUT', '/api/access-presets', { 'content-type': 'application/json', ...bearer, origin: secureOrigin }, 403, 'auth.scope_denied'],
			[secureOrigin, 'PUT', '/api/access-presets', { 'content-type': 'application/json', ...bearer, origin: `http://specdesk-secure.test:${securePort}` }, 403],
		]
		for (const [target, method, path, headers, expected, expectedCode] of checks) {
			const response = await viaProxy(target, method, path, headers, method === 'PUT' ? presetsBody : undefined)
			if (response.status !== expected || (expectedCode !== undefined) !== response.body.includes('"auth.scope_denied"'))
				throw new Error(`${method} ${path} through ${target} ${JSON.stringify(headers)} returned HTTP ${response.status}, expected ${expected}${expectedCode ? ` ${expectedCode}` : ''}: ${response.body}`)
		}

		// The project MCP endpoint streams its event-stream answer through the proxy. (`GET /api/events` is not built
		// yet, issue #69; the MCP stream is the server-sent event stream that exists today.)
		const mcpInit = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke-origins', version: '1' } } })
		const mcpHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...bearer }
		for (const target of [lanOrigin, secureOrigin]) {
			const mcp = await viaProxy(target, 'POST', '/projects/smoke/mcp', { ...mcpHeaders, origin: target }, mcpInit)
			const payload = mcp.headers['content-type']?.includes('text/event-stream')
				? mcp.body.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).at(-1)
				: undefined
			if (mcp.status !== 200 || !payload || !JSON.parse(payload).result?.serverInfo)
				throw new Error(`/projects/smoke/mcp through ${target} did not stream an initialize answer (HTTP ${mcp.status}, ${mcp.headers['content-type']}): ${mcp.body}`)
		}

		// The LAN origin: the first platform administrator, created by the CLI while the server runs (D193), sets a
		// password through its link and signs in without Secure; roster administration is refused there.
		const ownerLink = specdeskCli('account', 'create', 'smoke-owner', '--admin', '--origin', lanOrigin).match(/(\S+)\/setup-password#(specdesk_setup_[a-z2-7]{52})/u)
		if (ownerLink?.[1] !== lanOrigin) throw new Error(`specdesk account create --origin did not name ${lanOrigin}.`)
		const password = 'smoke test passphrase'
		const set = await viaProxy(lanOrigin, 'POST', '/api/auth/set-password', { 'content-type': 'application/json', origin: lanOrigin }, JSON.stringify({ token: ownerLink[2], password }))
		if (set.status !== 200) throw new Error(`Setting the password on ${lanOrigin} returned HTTP ${set.status}: ${set.body}`)
		specdeskCli('member', 'add', 'smoke-owner', '--all-keys', '--account', 'smoke-owner', '--workspace', originsWorkspace)
		// P0-06：誰是成員由平台資料庫決定；平台管理員用 CLI 把帳號加成專案管理。
		specdeskCli('project', 'admin', 'add', 'smoke', 'smoke-owner')
		const signIn = target => viaProxy(target, 'POST', '/api/auth/sign-in', { 'content-type': 'application/json', origin: target }, JSON.stringify({ identifier: 'smoke-owner', password }))
		const lanLogin = await signIn(lanOrigin)
		const lanCookie = String(lanLogin.headers['set-cookie'] ?? '')
		if (lanLogin.status !== 200 || lanCookie.includes('Secure') || !lanCookie.includes('SameSite=Lax')) throw new Error(`Sign-in on ${lanOrigin} returned HTTP ${lanLogin.status} with ${lanCookie}.`)
		const lanSession = { cookie: lanCookie.split(';', 1)[0] }
		const refused = await viaProxy(lanOrigin, 'GET', '/api/access/members', lanSession)
		if (refused.status !== 403 || JSON.parse(refused.body).code !== 'access.admin_origin_rejected')
			throw new Error(`Roster administration on ${lanOrigin} returned HTTP ${refused.status}: ${refused.body}`)
		if ((await viaProxy(lanOrigin, 'GET', '/api/session', lanSession)).status !== 200) throw new Error(`The session on ${lanOrigin} does not work there.`)

		// The https origin: sign-in sets Secure, and roster and platform administration work there.
		const secureLogin = await signIn(secureOrigin)
		const secureCookie = String(secureLogin.headers['set-cookie'] ?? '')
		if (secureLogin.status !== 200 || !/; Secure$/u.test(secureCookie)) throw new Error(`Sign-in on ${secureOrigin} returned HTTP ${secureLogin.status} with ${secureCookie}.`)
		const secureSession = { cookie: secureCookie.split(';', 1)[0] }
		const members = await viaProxy(secureOrigin, 'GET', '/api/access/members', secureSession)
		if (members.status !== 200) throw new Error(`Roster administration on ${secureOrigin} returned HTTP ${members.status}: ${members.body}`)
		const created = await viaProxy(secureOrigin, 'POST', '/api/platform/accounts', { 'content-type': 'application/json', origin: secureOrigin, ...secureSession }, JSON.stringify({ username: 'smoke-colleague' }))
		if (created.status !== 201 || !JSON.parse(created.body).setupLink.url.startsWith(`${secureOrigin}/setup-password#specdesk_setup_`))
			throw new Error(`A setup link created on ${secureOrigin} does not name it: ${created.body}`)
		// A session belongs to its origin: the LAN cookie authenticates nothing on the https origin.
		if ((await viaProxy(secureOrigin, 'GET', '/api/access/members', lanSession)).status !== 401) throw new Error('A LAN session cookie was accepted on the https origin.')

		// `specdesk account setup-link` without --origin names the loopback origin on the server's port, and ends
		// the account's sessions on the running server at once.
		const defaultLink = specdeskCli('account', 'setup-link', 'smoke-colleague').match(/(\S+)\/setup-password#/u)?.[1]
		if (defaultLink !== `http://127.0.0.1:${port}`) throw new Error(`specdesk account setup-link named ${defaultLink}, expected http://127.0.0.1:${port}.`)
		specdeskCli('account', 'deactivate', 'smoke-owner')
		if ((await viaProxy(secureOrigin, 'GET', '/api/session', secureSession)).status !== 401) throw new Error('A session of an account the CLI deactivated still works on the running server.')
		if (!specdeskCli('account', 'audit').includes('account.deactivated')) throw new Error('specdesk account audit does not list the deactivation.')

		// Bound to a wildcard address, the server is reachable from other machines, but a loopback
		// Host from a non-loopback peer is refused (Rule 01a12500-ad67-7e14-b375-78a59f822687).
		const lanAddress = Object.values(networkInterfaces()).flat().find(item => item && !item.internal && item.family === 'IPv4')?.address
		if (lanAddress) {
			const direct = (headers) => new Promise((resolve, reject) => {
				const req = httpRequest({ host: lanAddress, port, method: 'GET', path: '/api/health', headers }, res => { res.resume(); res.once('end', () => resolve(res.statusCode)) })
				req.once('error', reject)
				req.end()
			})
			if (await direct({ host: `127.0.0.1:${port}` }) !== 421) throw new Error(`A loopback Host from ${lanAddress} was accepted.`)
			if (await direct({ host: `localhost:${port}` }) !== 421) throw new Error(`A loopback Host from ${lanAddress} was accepted.`)
			if (await direct({ host: new URL(lanOrigin).host }) !== 200) throw new Error(`The configured Host was refused from ${lanAddress}.`)
		}
		else {
			console.log('Configured-origin smoke: no non-loopback IPv4 interface, so the loopback-Host-from-a-network-peer check was skipped.')
		}
		console.log(`Configured-origin smoke: specdesk dev --host 0.0.0.0 printed the loopback URL, both origins, the plaintext warning and how to create the first platform administrator; Host and Origin gating, the project MCP endpoint's event streams and password sign-in work through a Host-forwarding proxy${tls ? ' (TLS-terminating for the https origin)' : ''}; the http origin refuses roster administration, the https origin sets Secure and serves it and platform administration; sessions stay on their origin; the account CLI works while the server runs.`)
	}
	finally {
		await stopChild(cli)
	}
}

/**
 * 建立第一位平台管理員（CLI，伺服器執行中也可以，D193）、用設定連結設定密碼、登入，再透過 HTTP 建立專案並走完
 * G0（P0-09）：設定遠端 → 本機 repo 不需要認證 → 驗證（讀寫、預設分支、Workspace）→ clone，專案進入「正常」。
 * 回傳 clone 裡的 Workspace 根目錄和這位管理員的 JSON 請求函式。
 */
async function bootstrapProject(specdeskCli, { username, slug, remote, home }) {
	const origin = `http://${host}:${port}`
	const link = specdeskCli('account', 'create', username, '--admin').match(/specdesk_setup_[a-z2-7]{52}/u)?.[0]
	if (!link) throw new Error('specdesk account create printed no setup link.')
	const password = `${username} smoke passphrase`
	const set = await request('POST', '/api/auth/set-password', { 'content-type': 'application/json', origin }, JSON.stringify({ token: link, password }))
	if (set.status !== 200) throw new Error(`Setting the password of ${username} returned HTTP ${set.status}: ${set.body}`)
	const login = await request('POST', '/api/auth/sign-in', { 'content-type': 'application/json', origin }, JSON.stringify({ identifier: username, password }))
	const cookie = String(login.headers['set-cookie'] ?? '').split(';', 1)[0]
	if (login.status !== 200 || !cookie) throw new Error(`Signing ${username} in returned HTTP ${login.status}: ${login.body}`)
	const json = async (method, path, payload) => {
		const response = await request(method, path, { cookie, origin, 'content-type': 'application/json' }, payload === undefined ? undefined : JSON.stringify(payload))
		return { status: response.status, body: response.body === '' ? {} : JSON.parse(response.body), text: response.body }
	}
	const expect = (response, status, what) => {
		if (response.status !== status) throw new Error(`${what} returned HTTP ${response.status}, expected ${status}: ${response.text}`)
		return response.body
	}
	const created = expect(await json('POST', '/api/projects', { name: `Smoke ${slug}`, slug }), 201, 'Creating the project')
	if (created.project.phase !== 'setup') throw new Error(`A new project is ${created.project.phase}, expected setup.`)
	// G0 完成前，還沒有依專案區分的路由回應「尚未設定」（29 §8）。
	if (slug === 'smoke') {
		const early = await request('GET', '/api/resources/workspace/workspace', { cookie })
		if (early.status !== 409 || JSON.parse(early.body).code !== 'project.not_configured')
			throw new Error(`A project being set up answered HTTP ${early.status}, expected 409 project.not_configured: ${early.body}`)
	}
	expect(await json('PUT', `/api/projects/${slug}/repository`, { remoteUrl: remote }), 200, 'Setting the remote')
	const noCredential = await json('POST', `/api/projects/${slug}/repository/verify`)
	if (noCredential.status !== 409 || noCredential.body.code !== 'repository.no_credential') throw new Error(`Verifying without a credential returned HTTP ${noCredential.status}: ${noCredential.text}`)
	expect(await json('PUT', `/api/projects/${slug}/repository/credential`, { kind: 'none' }), 200, 'Setting the credential of a local repository')
	const verified = expect(await json('POST', `/api/projects/${slug}/repository/verify`), 200, 'Verifying the connection')
	if (verified.effectiveDefaultBranch !== 'main' || verified.workspaceFound !== true || verified.backupRefKind !== 'ref')
		throw new Error(`The verification reported ${JSON.stringify(verified)}.`)
	const cloned = expect(await json('POST', `/api/projects/${slug}/repository/clone`), 200, 'Cloning the repository')
	if (cloned.project.phase !== 'ready') throw new Error(`G0 left the project ${cloned.project.phase}, expected ready (the repository has a Workspace).`)
	return { json, expect, projectId: created.project.id, workspaceRoot: join(home, 'projects', created.project.id, 'clone', '.specdesk') }
}

/** G0 拒絕的情境：已經被綁定的 repo（D136）、空的 repo（D175），以及服務產生的 SSH 金鑰只回傳公鑰（23 §7）。 */
async function smokeG0Refusals(smoke, { remote, empty }) {
	smoke.expect(await smoke.json('POST', '/api/projects', { name: 'Smoke empty', slug: 'smoke-empty' }), 201, 'Creating a second project')
	const bound = await smoke.json('PUT', '/api/projects/smoke-empty/repository', { remoteUrl: `file://${remote}/` })
	if (bound.status !== 409 || bound.body.code !== 'repository.bound') throw new Error(`Binding a repository another project holds returned HTTP ${bound.status}: ${bound.text}`)
	smoke.expect(await smoke.json('PUT', '/api/projects/smoke-empty/repository', { remoteUrl: empty }), 200, 'Setting an empty remote')
	smoke.expect(await smoke.json('PUT', '/api/projects/smoke-empty/repository/credential', { kind: 'none' }), 200, 'Setting the credential')
	const emptyVerify = await smoke.json('POST', '/api/projects/smoke-empty/repository/verify')
	if (emptyVerify.status !== 422 || emptyVerify.body.code !== 'repository.empty' || !emptyVerify.body.message.includes('first commit'))
		throw new Error(`Verifying an empty repository returned HTTP ${emptyVerify.status}: ${emptyVerify.text}`)
	smoke.expect(await smoke.json('POST', '/api/projects', { name: 'Smoke SSH', slug: 'smoke-ssh' }), 201, 'Creating a third project')
	smoke.expect(await smoke.json('PUT', '/api/projects/smoke-ssh/repository', { remoteUrl: 'git@git.example.invalid:smoke/spec.git' }), 200, 'Setting an SSH remote')
	const generated = await smoke.json('PUT', '/api/projects/smoke-ssh/repository/credential', { kind: 'ssh_generate' })
	if (generated.status !== 200 || !generated.body.credential?.publicKey?.startsWith('ssh-ed25519 ') || generated.text.includes('PRIVATE KEY'))
		throw new Error(`Generating an SSH key returned HTTP ${generated.status}: ${generated.text}`)
	const shown = await smoke.json('GET', '/api/projects/smoke-ssh/repository')
	if (shown.status !== 200 || shown.text.includes('PRIVATE KEY') || shown.body.repository?.credential?.fingerprint !== generated.body.credential.fingerprint)
		throw new Error(`The repository view returned HTTP ${shown.status}: ${shown.text}`)
	// 沒有主機金鑰時不連線就拒絕（不自動信任第一次連線）。
	const noHostKey = await smoke.json('POST', '/api/projects/smoke-ssh/repository/verify')
	if (noHostKey.status !== 422 || noHostKey.body.failure !== 'host_key') throw new Error(`Verifying an SSH remote without known hosts returned HTTP ${noHostKey.status}: ${noHostKey.text}`)
}

// The Access presets on HTTP (Clause 01a11c09-a50e-7531-b16e-74ba685c6bad) and the permission keys: a human Owner's
// Workbench session edits the Workspace's presets file; an Agent's token is refused that edit
// (`presets.manage` is humanOnly); and the CLI applies the new preset from the Workspace file.
/**
 * 專案的 token（P0-07，22 §1.2）照使用者的做法建立：CLI 建立帳號、用設定連結設定密碼、CLI 把帳號加進專案 `slug` 並給
 * 職責（D193），登入 Workbench，再用 session cookie 建立 token。回傳 token 字串。
 */
async function issueProjectToken(specdeskCli, username, roles, type, slug) {
	const origin = `http://${host}:${port}`
	const link = specdeskCli('account', 'create', username).match(/specdesk_setup_[a-z2-7]{52}/u)?.[0]
	if (!link) throw new Error('specdesk account create printed no setup link.')
	const password = `${username} smoke passphrase`
	const set = await request('POST', '/api/auth/set-password', { 'content-type': 'application/json', origin }, JSON.stringify({ token: link, password }))
	if (set.status !== 200) throw new Error(`Setting the password of ${username} returned HTTP ${set.status}: ${set.body}`)
	specdeskCli('project', 'member', 'add', slug, username, '--role', roles)
	const login = await request('POST', '/api/auth/sign-in', { 'content-type': 'application/json', origin }, JSON.stringify({ identifier: username, password }))
	const cookie = String(login.headers['set-cookie'] ?? '').split(';', 1)[0]
	if (login.status !== 200 || !cookie) throw new Error(`Signing ${username} in returned HTTP ${login.status}: ${login.body}`)
	sessions.set(username, cookie)
	return createTokenFor(username, slug, type)
}

/** 已經登入的帳號替自己在 `slug` 建立 token（`POST /api/projects/:slug/tokens`，只有這個回應帶 token 字串）。 */
async function createTokenFor(username, slug, type) {
	const origin = `http://${host}:${port}`
	const created = await request('POST', `/api/projects/${slug}/tokens`, { 'content-type': 'application/json', cookie: sessions.get(username), origin }, JSON.stringify({ name: `smoke ${username}`, type, expiresInDays: 30 }))
	const secret = created.status === 201 ? JSON.parse(created.body).secret : undefined
	if (typeof secret !== 'string' || !/^specdesk_tk_/u.test(secret)) throw new Error(`Creating a token for ${username} in ${slug} returned HTTP ${created.status}: ${created.body}`)
	// 不帶 Origin 的 cookie 請求不能建立 token（D186）。
	const withoutOrigin = await request('POST', `/api/projects/${slug}/tokens`, { 'content-type': 'application/json', cookie: sessions.get(username) }, JSON.stringify({ name: 'no origin', type, expiresInDays: 30 }))
	if (withoutOrigin.status !== 403 || JSON.parse(withoutOrigin.body).code !== 'request.origin_required')
		throw new Error(`A cookie request without Origin returned HTTP ${withoutOrigin.status}, expected 403 request.origin_required: ${withoutOrigin.body}`)
	return secret
}


async function smokeAccessPresets(specdeskCli) {
	const origin = `http://${host}:${port}`
	// The Owner is a platform account (P0-05): the CLI creates it, its owner sets a password through the link, and
	// a member manager links it to the roster member.
	const link = specdeskCli('account', 'create', 'presets-owner').match(/specdesk_setup_[a-z2-7]{52}/u)?.[0]
	if (!link) throw new Error('specdesk account create printed no setup link.')
	const password = 'presets smoke passphrase'
	const set = await request('POST', '/api/auth/set-password', { 'content-type': 'application/json', origin }, JSON.stringify({ token: link, password }))
	if (set.status !== 200) throw new Error(`Setting the Owner's password returned HTTP ${set.status}: ${set.body}`)
	specdeskCli('member', 'add', 'smoke-owner', '--kind', 'human', '--preset', 'Owner', '--account', 'presets-owner', '--workspace', workspaceRoot)
	specdeskCli('project', 'admin', 'add', 'smoke', 'presets-owner')
	const login = await request('POST', '/api/auth/sign-in', { 'content-type': 'application/json', origin }, JSON.stringify({ identifier: 'presets-owner', password }))
	const cookie = String(login.headers['set-cookie'] ?? '').split(';', 1)[0]
	if (login.status !== 200 || !cookie) throw new Error(`Signing the Owner in returned HTTP ${login.status}: ${login.body}`)
	const session = { cookie, origin, 'sec-fetch-site': 'same-origin' }

	const read = await request('GET', '/api/access-presets', session)
	const current = JSON.parse(read.body)
	if (read.status !== 200 || !current.revision || !current.resource?.presets?.some(preset => preset.id === 'editor'))
		throw new Error(`GET /api/access-presets returned HTTP ${read.status}: ${read.body}`)
	const edit = JSON.stringify({ expectedRevision: current.revision, presets: [...current.resource.presets, { id: 'smoke-reader', name: 'Smoke reader', keys: ['workspace.read'] }] })

	const refused = await request('PUT', '/api/access-presets', { 'content-type': 'application/json', ...auth }, edit)
	const refusal = JSON.parse(refused.body)
	if (refused.status !== 403 || refusal.code !== 'auth.scope_denied' || JSON.stringify(refusal.requiredKeys) !== JSON.stringify(['presets.manage']))
		throw new Error(`An Agent token's PUT /api/access-presets returned HTTP ${refused.status}, expected 403 auth.scope_denied naming presets.manage: ${refused.body}`)
	const updated = await request('PUT', '/api/access-presets', { 'content-type': 'application/json', ...session }, edit)
	if (updated.status !== 200 || JSON.parse(updated.body).status !== 'updated')
		throw new Error(`The Owner's PUT /api/access-presets returned HTTP ${updated.status}: ${updated.body}`)
	const onDisk = JSON.parse(await readFile(join(workspaceRoot, 'access-presets.json'), 'utf8'))
	if (!onDisk.presets?.some(preset => preset.id === 'smoke-reader'))
		throw new Error(`access-presets.json does not hold the edited preset: ${JSON.stringify(onDisk)}`)

	specdeskCli('member', 'add', 'smoke-reader', '--kind', 'agent', '--preset', 'Smoke reader', '--workspace', workspaceRoot)
	const listed = specdeskCli('member', 'list', '--workspace', workspaceRoot).split('\n').find(line => line.includes('smoke-reader'))
	if (!listed?.includes('Smoke reader')) throw new Error(`specdesk member list does not label smoke-reader with the edited preset: ${listed}`)
	console.log('Access presets smoke passed: an Owner session edited access-presets.json over HTTP, an Agent token was refused that edit naming presets.manage, and specdesk member add applied the new preset from the Workspace file.')
}

function canConnect(address, targetPort) {
	return new Promise((resolve) => {
		const socket = connect({ host: address, port: targetPort, timeout: 1_000 })
		socket.once('connect', () => { socket.destroy(); resolve(true) })
		socket.once('timeout', () => { socket.destroy(); resolve(false) })
		socket.once('error', () => resolve(false))
	})
}

function request(method, path, headers, body) {
	return new Promise((resolve, reject) => {
		const req = httpRequest({ host, port, method, path, headers: { host: `${host}:${port}`, ...headers } }, (res) => {
			let text = ''
			res.setEncoding('utf8').on('data', chunk => text += chunk).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }))
		})
		req.once('error', reject)
		req.end(body)
	})
}
