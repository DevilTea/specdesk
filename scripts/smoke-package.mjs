#!/usr/bin/env node

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const host = '127.0.0.1'
const temporaryDirectory = await mkdtemp(join(tmpdir(), 'specdesk-package-smoke-'))
// Git is required (workspace.git_required): the packed CLI and server run inside a work tree of their own.
execFileSync('git', ['init', '-q', temporaryDirectory])
const packDirectory = join(temporaryDirectory, 'pack')
const installDirectory = join(temporaryDirectory, 'install')
const workspaceDirectory = join(temporaryDirectory, 'workspace')
// Every CLI and server process below uses a private access store, never the developer's ~/.specdesk.
process.env.SPECDESK_HOME = join(temporaryDirectory, 'specdesk-home')
// 平台設定（P0-03、D190）：SPECDESK_SECRET_KEY 每一種模式都必填；用一把只在這次 smoke 使用的金鑰。
process.env.SPECDESK_SECRET_KEY = randomBytes(32).toString('base64')
// 專案的遠端是本機的 bare repo（D26）：本機路徑當遠端預設關閉（23 §2〔推得：D26〕），smoke 明確打開。
process.env.SPECDESK_ALLOW_LOCAL_REMOTES = 'true'

async function selectPort() {
	const probe = createServer()
	await new Promise((resolve, reject) => {
		probe.once('error', reject)
		probe.listen(0, host, resolve)
	})
	const address = probe.address()
	if (!address || typeof address === 'string')
		throw new Error('Could not select a local port for the package smoke check.')
	const port = address.port
	await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
	return port
}

async function waitForHealth(port, server, output) {
	const deadline = Date.now() + 15_000
	while (Date.now() < deadline) {
		if (server.exitCode !== null)
			throw new Error(`Packed specdesk CLI exited before becoming ready.\n${output()}`)
		// 平台資料庫開啟並完成 migration 之前，/api/health 回 503（P0-04），繼續等。
		try {
			const response = await fetch(`http://${host}:${port}/api/health`)
			if (response.status !== 503) return response
		}
		catch { /* not listening yet */ }
		await new Promise(resolve => setTimeout(resolve, 150))
	}
	throw new Error(`Packed specdesk server did not become ready within 15 seconds.\n${output()}`)
}

// 在 repo 根目錄執行 pnpm pack，回傳目的地目錄裡唯一的 tarball。pack 不跑 lifecycle script（prepack 的建置）：打包之前
// 先用 scripts/build.mjs --if-stale 確認建置產物和原始碼一致（不一致就重建；CI 設定 SPECDESK_REQUIRE_PREBUILT=1 時直接
// 失敗），pnpm check 前面已經建置過的產物不再建置一次。
function packOne(args, label) {
	const destination = args[args.indexOf('--pack-destination') + 1]
	mkdirSync(destination, { recursive: true })
	execFileSync('pnpm', ['--config.ignore-scripts=true', ...args], { cwd: new URL('..', import.meta.url), stdio: 'pipe' })
	const tarballs = readdirSync(destination).filter(file => file.endsWith('.tgz'))
	if (tarballs.length !== 1) throw new Error(`pnpm pack produced ${tarballs.length} ${label} tarballs.`)
	return join(destination, tarballs[0])
}

async function stopServer(server) {
	if (server.exitCode !== null) return
	server.kill('SIGTERM')
	const exited = await Promise.race([
		new Promise(resolve => server.once('exit', () => resolve(true))),
		new Promise(resolve => setTimeout(() => resolve(false), 3_000)),
	])
	if (!exited) {
		server.kill('SIGKILL')
		throw new Error('Packed specdesk dev did not terminate after SIGTERM; CLI signal forwarding is broken.')
	}
}

try {
	await mkdir(packDirectory, { recursive: true })
	await mkdir(installDirectory, { recursive: true })

	// specdesk 用 workspace 裡的 packages/bedrock（private，不發布，D310），而且只當 devDependency：執行時的程式（bin/ 的
	// CLI 打包的 src/ 模組、.output 裡 Nitro 打包好的伺服器）都不從 node_modules 載入 bedrock，Nitro 把它 inline 進
	// chunk。所以這裡只裝 specdesk 的 tarball，不另外裝 bedrock，也不碰 registry 上任何叫 bedrock 的套件；下面的 CLI 和
	// 伺服器檢查都在沒有 bedrock 的安裝裡執行。用 pnpm pack 打包（和 Dockerfile 相同），devDependencies 裡的 workspace:*
	// 會改寫成具體版本，但安裝 specdesk 時不會裝 devDependencies。
	execFileSync(process.execPath, [fileURLToPath(new URL('build.mjs', import.meta.url)), '--if-stale'], { cwd: new URL('..', import.meta.url), stdio: 'inherit' })
	const tarballPath = packOne(['pack', '--pack-destination', join(packDirectory, 'specdesk')], 'specdesk')
	const packedManifest = JSON.parse(execFileSync('tar', ['-xOf', tarballPath, 'package/package.json'], { encoding: 'utf8' }))
	for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']) {
		const value = packedManifest[field] ?? {}
		const names = Array.isArray(value) ? value : Object.keys(value)
		if (names.some(name => name === 'bedrock' || name.startsWith('@deviltea/')))
			throw new Error(`Packed specdesk must not need bedrock or the former @deviltea packages at runtime (${field}: ${names.join(', ')}).`)
	}
	await writeFile(join(installDirectory, 'package.json'), JSON.stringify({ private: true }, null, 2))
	execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', tarballPath], { cwd: installDirectory, stdio: 'pipe' })
	const lock = JSON.parse(await readFile(join(installDirectory, 'package-lock.json'), 'utf8'))
	const workspacePackages = Object.keys(lock.packages).filter(path => /node_modules\/(?:bedrock|@deviltea\/[^/]+)$/u.test(path))
	if (workspacePackages.length > 0)
		throw new Error(`Installing the specdesk tarball pulled in workspace packages: ${workspacePackages.join(', ')}`)
	// 伺服器的 chunk 不能留下對 bedrock 的 import（否則執行時會去 node_modules 找），而且要真的含有 lifecycle 的程式。
	const serverFiles = (await readdir(join(installDirectory, 'node_modules', 'specdesk', '.output', 'server'), { recursive: true })).filter(file => file.endsWith('.mjs'))
	let inlinedLifecycle = false
	for (const file of serverFiles) {
		const source = await readFile(join(installDirectory, 'node_modules', 'specdesk', '.output', 'server', file), 'utf8')
		if (/(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"](?:bedrock|@deviltea\/)/u.test(source))
			throw new Error(`Packed server chunk ${file} still imports bedrock from node_modules.`)
		// bedrock 的 definition 檢查的錯誤訊息只在 bedrock 裡（F-05 之後 specdesk 不再用 `transition` 這類快照查詢，之前的標記 `UNREACHABLE_SNAPSHOT` 會被 tree-shake 掉）。
		if (source.includes('Expected a valid definition produced by define().')) inlinedLifecycle = true
	}
	if (!inlinedLifecycle)
		throw new Error('Packed server output does not contain the inlined bedrock/lifecycle code.')

	const packageRoot = join(installDirectory, 'node_modules', 'specdesk')
	const installedPackage = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
	// Adapter 公開進入點 `specdesk/adapter` 和 `specdesk components` 隨後續階段的程式碼移出版控（D188），不再檢查。
	const cliPath = join(installDirectory, 'node_modules', '.bin', 'specdesk')
	const helpOutput = execFileSync(cliPath, ['--help'], { encoding: 'utf8' })
	if (!helpOutput.includes('dev [--host <address>]'))
		throw new Error('Packed CLI help did not expose the platform dev command.')
	const versionOutput = execFileSync(cliPath, ['--version'], { encoding: 'utf8' }).trim()
	if (versionOutput !== `specdesk ${installedPackage.version}`)
		throw new Error(`Packed CLI version mismatch: ${versionOutput}`)
	// `specdesk init` 移除了（D214）：指令名稱保留，指向初始化變更集，結束代碼 2。
	const init = spawnSync(cliPath, ['init', '--workspace', workspaceDirectory], { encoding: 'utf8' })
	if (init.status !== 2 || !init.stderr.includes('initialization change set') || /^\s+init\b/mu.test(helpOutput))
		throw new Error(`Packed CLI did not refuse the removed init command: status ${init.status}, stderr ${init.stderr}`)
	// Static publication was removed (issue #175): `specdesk publish` is an unknown command.
	if (/\bpublish\b/u.test(helpOutput))
		throw new Error('Packed CLI help still lists the removed publish command.')
	const publish = spawnSync(cliPath, ['publish', '--workspace', workspaceDirectory, '--out', join(temporaryDirectory, 'publication')], { encoding: 'utf8' })
	if (publish.status !== 2 || !publish.stderr.includes('specdesk: unknown command or option: publish') || !publish.stdout.includes('Usage: specdesk <command>'))
		throw new Error(`Packed CLI did not refuse the removed publish command as unknown: status ${publish.status}, stderr ${publish.stderr}`)
	// P0-09：專案的 repo 是本機的 bare repo（D26），一開始只有 README、沒有 Workspace；伺服器透過 G0 自己 clone 它（D25），
	// Workspace 由初始化變更集建立（D56、D214，下面透過 HTTP）。
	const sourceDirectory = join(temporaryDirectory, 'source')
	const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Package', GIT_AUTHOR_EMAIL: 'package@example.com', GIT_COMMITTER_NAME: 'Package', GIT_COMMITTER_EMAIL: 'package@example.com' }
	execFileSync('git', ['init', '-q', '-b', 'main', sourceDirectory], { env: gitEnv })
	await writeFile(join(sourceDirectory, 'README.md'), '# Spec\n')
	execFileSync('git', ['-C', sourceDirectory, 'add', '-A'], { env: gitEnv })
	execFileSync('git', ['-C', sourceDirectory, 'commit', '-q', '-m', 'Workspace'], { env: gitEnv })
	const remoteRepository = join(temporaryDirectory, 'spec.git')
	execFileSync('git', ['clone', '-q', '--bare', sourceDirectory, remoteRepository], { env: gitEnv })
	for (const command of ['project token list <slug>', 'project member add <slug> <username>', 'account create <username>', 'account setup-link <username>', 'project create <slug>']) {
		if (!helpOutput.includes(command)) throw new Error(`Packed CLI help did not expose ${command}.`)
	}
	if (helpOutput.includes('token create --member'))
		throw new Error('Packed CLI help still lists the removed specdesk token create.')
	// P0-18：名冊的指令和 dev --project 拿掉了。
	for (const removed of ['member add <nick>', 'access copy', '--project <slug>'])
		if (helpOutput.includes(removed)) throw new Error(`Packed CLI help still lists the removed ${removed}.`)
	// Workspace migration was removed (Discussion #231, Part 17): `specdesk migrate` is an unknown command.
	if (/\bmigrate\b/u.test(helpOutput))
		throw new Error('Packed CLI help still lists the removed migrate command.')
	for (const args of [['migrate', '--workspace', workspaceDirectory], ['migrate', '--workspace', workspaceDirectory, '--dry-run']]) {
		const migrate = spawnSync(cliPath, args, { encoding: 'utf8' })
		if (migrate.status !== 2 || !migrate.stderr.includes('specdesk: unknown command or option: migrate') || !migrate.stdout.includes('Usage: specdesk <command>'))
			throw new Error(`Packed CLI did not refuse the removed migrate command as unknown: status ${migrate.status}, stderr ${migrate.stderr}`)
	}
	// specdesk dev 不再服務本機的 checkout（P0-09、D25）：--workspace 在啟動前拒絕，說明改用專案和 G0。
	const localDev = spawnSync(cliPath, ['dev', '--workspace', workspaceDirectory], { encoding: 'utf8' })
	if (localDev.status !== 2 || !localDev.stderr.includes('no longer serves a Workspace from a local checkout'))
		throw new Error(`Packed CLI did not refuse dev --workspace: status ${localDev.status}, stderr ${localDev.stderr}`)
	// 沒有 SPECDESK_SECRET_KEY 時，安裝後的 specdesk dev 在啟動前拒絕，並說明怎麼產生金鑰（P0-03、D190）。
	const withoutKey = { ...process.env }
	delete withoutKey.SPECDESK_SECRET_KEY
	const keyless = spawnSync(cliPath, ['dev'], { encoding: 'utf8', env: withoutKey, timeout: 30_000 })
	if (keyless.status !== 2 || !keyless.stderr.includes('SPECDESK_SECRET_KEY is not set') || !keyless.stderr.includes('openssl rand -base64 32'))
		throw new Error(`Packed CLI did not refuse to start without SPECDESK_SECRET_KEY: status ${keyless.status}, stderr ${keyless.stderr}`)
	const port = await selectPort()
	const server = spawn(cliPath, ['dev'], {
		stdio: ['ignore', 'pipe', 'pipe'],
		env: {
			...process.env,
			HOST: host,
			PORT: String(port),
			NITRO_HOST: host,
			NITRO_PORT: String(port),
		},
	})
	let serverOutput = ''
	server.stdout.setEncoding('utf8').on('data', chunk => serverOutput += chunk)
	server.stderr.setEncoding('utf8').on('data', chunk => serverOutput += chunk)

	let client
	try {
		const health = await waitForHealth(port, server, () => serverOutput)
		if (health.status !== 200 || JSON.stringify(await health.json()) !== JSON.stringify({ status: 'ok' }))
			throw new Error('Packed CLI health endpoint did not return the expected response.')

		// 平台資料庫（P0-04、D120）：沒有設定 SPECDESK_DATABASE_URL 時，安裝後的伺服器在 SPECDESK_HOME 建立 SQLite
		// 並套用 migration，證明 node:sqlite 和 Kysely 在打包後的伺服器裡能用。
		const databaseLine = /specdesk: platform database sqlite (.+) at schema version (\d+)/u
		const databaseDeadline = Date.now() + 10_000
		while (!databaseLine.test(serverOutput) && server.exitCode === null && Date.now() < databaseDeadline)
			await new Promise(resolve => setTimeout(resolve, 100))
		const database = databaseLine.exec(serverOutput)
		if (!database || database[1] !== join(process.env.SPECDESK_HOME, 'specdesk.sqlite') || Number(database[2]) < 1)
			throw new Error(`Packed server did not open and migrate the SQLite database in SPECDESK_HOME.\n${serverOutput}`)
		await readFile(database[1])

		const workbenchResponse = await fetch(`http://${host}:${port}/`)
		if (workbenchResponse.status !== 200)
			throw new Error(`Packed Workbench returned HTTP ${workbenchResponse.status}.`)
		const workbenchHtml = await workbenchResponse.text()
		const stylesheetHrefs = [...workbenchHtml.matchAll(/href="([^"]+\.css)"/g)].map(match => match[1])
		if (!stylesheetHrefs.length)
			throw new Error('Packed Workbench HTML did not reference any stylesheet.')
		const stylesheetBodies = await Promise.all(stylesheetHrefs.map(async (href) => {
			const response = await fetch(new URL(href, `http://${host}:${port}/`))
			if (!response.ok) throw new Error(`Packed Workbench stylesheet ${href} returned HTTP ${response.status}.`)
			return await response.text()
		}))
		const combinedStyles = stylesheetBodies.join('\n')
		// Tailwind 只產生來源用到的 utility；原本檢查的 .min-h-screen 只有移出的預覽頁用到（D188），改用登入頁的 .min-h-dvh。
		if (!combinedStyles.includes('--ui-bg:') || !combinedStyles.includes('.min-h-dvh'))
			throw new Error('Packed Workbench stylesheets are missing Nuxt UI theme tokens or Tailwind utilities.')
		const loginResponse = await fetch(`http://${host}:${port}/login`)
		if (loginResponse.status !== 200 || !(await loginResponse.text()).includes('/_nuxt/'))
			throw new Error(`Packed Workbench /login returned HTTP ${loginResponse.status} without the app shell.`)

		// 平台帳號（P0-05）：安裝後的 CLI 在伺服器執行中建立第一位平台管理員（D193），用印出的設定連結設定密碼，
		// 再用密碼登入，證明打包後的 CLI 和伺服器都有 argon2id，而且寫的是同一個平台資料庫。
		const accountOutput = execFileSync(cliPath, ['account', 'create', 'package-admin', '--admin'], { encoding: 'utf8', env: { ...process.env, PORT: String(port) } })
		const setupToken = accountOutput.match(new RegExp(`http://127\\.0\\.0\\.1:${port}/setup-password#(specdesk_setup_[a-z2-7]{52})`, 'u'))?.[1]
		if (!setupToken) throw new Error(`Packed specdesk account create printed no setup link for the server's port: ${accountOutput}`)
		const origin = `http://${host}:${port}`
		const json = { 'content-type': 'application/json', origin }
		const set = await fetch(`${origin}/api/auth/set-password`, { method: 'POST', headers: json, body: JSON.stringify({ token: setupToken, password: 'package smoke passphrase' }) })
		if (set.status !== 200) throw new Error(`Packed server refused the setup link: HTTP ${set.status} ${await set.text()}`)
		const signIn = await fetch(`${origin}/api/auth/sign-in`, { method: 'POST', headers: json, body: JSON.stringify({ identifier: 'package-admin', password: 'package smoke passphrase' }) })
		const cookie = signIn.headers.get('set-cookie') ?? ''
		if (signIn.status !== 200 || !cookie.startsWith('specdesk_session=') || !cookie.includes('HttpOnly'))
			throw new Error(`Packed server did not sign the platform administrator in: HTTP ${signIn.status} ${cookie}`)
		const session = await (await fetch(`${origin}/api/session`, { headers: { cookie: cookie.split(';', 1)[0] } })).json()
		if (session.account?.username !== 'package-admin' || session.account?.admin !== true)
			throw new Error(`Packed server answered the session with ${JSON.stringify(session)}.`)

		// 專案和 G0（P0-09）：安裝後的伺服器透過 HTTP 建立專案、驗證並 clone 本機的 bare repo，專案進入「正常」。
		const sessionHeaders = { ...json, cookie: cookie.split(';', 1)[0] }
		const call = async (method, route, body) => {
			const response = await fetch(`${origin}${route}`, { method, headers: sessionHeaders, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
			const text = await response.text()
			if (!response.ok) throw new Error(`Packed server answered ${method} ${route} with HTTP ${response.status}: ${text}`)
			return JSON.parse(text)
		}
		const created = await call('POST', '/api/projects', { name: 'Package', slug: 'pkg' })
		await call('PUT', '/api/projects/pkg/repository', { remoteUrl: remoteRepository })
		await call('PUT', '/api/projects/pkg/repository/credential', { kind: 'none' })
		const verified = await call('POST', '/api/projects/pkg/repository/verify')
		const cloned = await call('POST', '/api/projects/pkg/repository/clone')
		if (verified.effectiveDefaultBranch !== 'main' || cloned.project?.phase !== 'uninitialized')
			throw new Error(`Packed server G0 ended with ${JSON.stringify({ verified, cloned })}.`)
		// 初始化變更集（D56、D131、D214）走完「寫入 → 核准 → merge → push」（第 0 階段的結束條件）：在預設分支上開變更集、初始化
		// Workspace、標成可以審查，建立者用「專案設定」職責核准（預設允許核准自己的變更，D23），再 merge（P0-13）。merge 之後專案
		// 變成正常（29 §8），clone 的主要 worktree 也跟上遠端（23 §5 第 5 點）。
		const opened = await call('POST', '/api/projects/pkg/change-sets', { title: 'Initialize the Workspace' })
		const initialized = await call('POST', `/api/projects/pkg/change-sets/${opened.changeSet.id}/workspace`, { change: { op: 'initialize' } })
		if (initialized.written !== true || initialized.settings?.schemaVersion !== installedPackage.specdeskWorkspaceSchemaVersion)
			throw new Error(`Packed server did not initialize the Workspace in the change set: ${JSON.stringify(initialized)}`)
		const ready = await call('POST', `/api/projects/pkg/change-sets/${opened.changeSet.id}/ready`)
		const settingsRole = (await call('GET', '/api/projects/pkg/roles')).roles.find(role => role.template === 'project-settings')
		await call('POST', `/api/projects/pkg/change-sets/${opened.changeSet.id}/approvals`, { writeSequence: ready.changeSet.writeSequence, targetGeneration: ready.changeSet.targetGeneration, roleIds: [settingsRole.id] })
		const merged = await call('POST', `/api/projects/pkg/change-sets/${opened.changeSet.id}/merge`, {})
		const remoteMain = execFileSync('git', ['-C', remoteRepository, 'rev-parse', 'refs/heads/main'], { env: gitEnv, encoding: 'utf8' }).trim()
		if (merged.changeSet?.state !== 'merged' || merged.commit !== remoteMain)
			throw new Error(`Packed server did not merge the initialization change set into main: ${JSON.stringify(merged)}`)
		const settings = await call('GET', '/api/projects/pkg/workspace')
		if (settings.phase !== 'ready' || settings.read?.state !== 'valid')
			throw new Error(`The project did not become ready once the initialization change set was merged: ${JSON.stringify(settings)}`)
		const clone = join(process.env.SPECDESK_HOME, 'projects', created.project.id, 'clone')
		if (execFileSync('git', ['-C', clone, 'rev-parse', 'HEAD'], { env: gitEnv, encoding: 'utf8' }).trim() !== remoteMain)
			throw new Error('The checkout of the project did not follow the merged default branch.')
		if ((await fetch(`http://${host}:${port}/api/projects/pkg/workspace`)).status !== 401)
			throw new Error('Packed project API answered without a credential.')
		// 專案的 token（P0-07）：平台管理員是專案的建立者（專案管理、專案設定），登入後替自己建立 Agent token。
		const createdToken = await fetch(`${origin}/api/projects/pkg/tokens`, { method: 'POST', headers: sessionHeaders, body: JSON.stringify({ name: 'package smoke', type: 'agent', expiresInDays: 7 }) })
		const token = createdToken.status === 201 ? (await createdToken.json()).secret : undefined
		if (typeof token !== 'string' || !token.startsWith('specdesk_tk_')) throw new Error(`Packed server did not create a project token: HTTP ${createdToken.status}`)
		const auth = { authorization: `Bearer ${token}` }
		const workspaceResponse = await fetch(`http://${host}:${port}/api/projects/pkg/workspace`, { headers: auth })
		if (workspaceResponse.status !== 200)
			throw new Error(`Packed project Workspace API returned HTTP ${workspaceResponse.status} for a project token.`)
		const workspaceRead = await workspaceResponse.json()
		if (workspaceRead.read?.state !== 'valid' || workspaceRead.read?.settings?.schemaVersion !== installedPackage.specdeskWorkspaceSchemaVersion)
			throw new Error(`Packed project Workspace API returned an unexpected body: ${JSON.stringify(workspaceRead)}`)

		client = new Client({ name: 'specdesk-package-smoke', version: '1.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2_000 } } })
		const unauthenticatedMcp = await fetch(`http://${host}:${port}/projects/pkg/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' })
		if (unauthenticatedMcp.status !== 401 || unauthenticatedMcp.headers.get('www-authenticate') !== 'Bearer realm="specdesk"')
			throw new Error(`Packed /projects/pkg/mcp without a token returned HTTP ${unauthenticatedMcp.status}, expected 401.`)
		// 專案的 MCP 端點（P0-17）：Agent token 讀得到和 HTTP 一樣的 Workspace 設定。
		const transport = new StreamableHTTPClientTransport(new URL(`http://${host}:${port}/projects/pkg/mcp`), { requestInit: { headers: auth } })
		await client.connect(transport)
		const mcpSettings = (await client.callTool({ name: 'get_workspace_settings', arguments: {} })).structuredContent
		if (mcpSettings?.phase !== 'ready' || mcpSettings?.read?.commit !== settings.read?.commit || mcpSettings?.read?.settings?.schemaVersion !== installedPackage.specdeskWorkspaceSchemaVersion)
			throw new Error(`Live MCP did not read the same merged Workspace settings as HTTP: ${JSON.stringify(mcpSettings)}`)
		const tools = (await client.listTools()).tools.map(tool => tool.name)
		for (const name of ['get_identity', 'open_change_set', 'update_workspace_settings', 'mark_change_set_ready'])
			if (!tools.includes(name)) throw new Error(`Live MCP did not list ${name}: ${JSON.stringify(tools)}`)
		// 取消「算完後 merge」是唯一的例外（D547）：只會讓 merge 不發生。
		if (tools.some(name => /approv|merge/u.test(name) && name !== 'cancel_merge_wait')) throw new Error(`Live MCP listed an approval or merge tool: ${JSON.stringify(tools)}`)

	}
	finally {
		if (client) await client.close().catch(() => undefined)
		await stopServer(server)
	}

	console.log(`Package smoke passed: packed specdesk@${installedPackage.version} serves styled Workbench assets and the sign-in page, refuses the removed init, signs in a platform administrator the installed CLI created while the server ran, connects a project to a local bare repository through G0, creates its Workspace through the initialization change set (approved and merged into main), and authenticates /api and the project MCP endpoint /projects/pkg/mcp with the project token he created.`)
}
finally {
	await rm(temporaryDirectory, { recursive: true, force: true })
}
