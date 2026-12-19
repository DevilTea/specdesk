#!/usr/bin/env node

import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

import { withBundled } from './bundle.mjs'
import { SECRET_VARIABLES } from './secret-variables.mjs'

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const workspaceSchemaVersion = packageJson.specdeskWorkspaceSchemaVersion

if (!Number.isInteger(workspaceSchemaVersion) || workspaceSchemaVersion < 1)
	throw new Error('package.json specdeskWorkspaceSchemaVersion must be a positive integer.')

function showHelp() {
	console.log(`Usage: specdesk <command>

Options:
  -h, --help     Show help
  -v, --version  Show version

Commands:
  dev [--host <address>] [--origin <url>]...
                           Start the specdesk platform server (Workbench and API). Projects
                           are created with project create (or in the Workbench) and connected
                           to their repository in the Workbench (G0): the server clones each
                           repository into SPECDESK_HOME itself and never uses a local checkout.
                           Each project's API is /api/projects/<slug>/... and its
                           MCP endpoint is /projects/<slug>/mcp. By default
                           it listens on loopback only (127.0.0.1; PORT selects the
                           port, default 3000) and accepts only loopback host names.
                           --host takes a loopback address (127.0.0.1, ::1, localhost)
                           or a wildcard address (0.0.0.0, ::), which needs an origin.
                           Each --origin (repeatable) is an http:// or https:// origin
                           people use to reach the server, such as a reverse proxy's
                           https://specdesk.corp.example or http://10.0.0.5:3000 on a LAN;
                           an http origin sends credentials in clear text. specdesk serves
                           plain HTTP; a TLS-terminating proxy serves https origins.
                           Every /api and MCP request needs a credential. People
                           sign in with platform accounts (see account below);
                           agents and scripts use their owner's project tokens,
                           created in the Workbench (MCP takes only a token).
                           It reads the platform configuration from SPECDESK_*
                           environment variables first and refuses to start (exit
                           status 2) listing every problem; SPECDESK_SECRET_KEY is
                           always required (generate one with openssl rand -base64 32).
                           --host and --origin override SPECDESK_LISTEN_HOST and
                           SPECDESK_PUBLIC_URL/SPECDESK_ALLOWED_ORIGINS

Platform accounts (the platform database; same SPECDESK_* configuration as the server,
SPECDESK_SECRET_KEY included; they work while the server runs):
  account create <username> [--admin] [--name <display name>] [--email <address>]
                 [--origin <url>] [--expires <hours>]
                           Create an account and print its one-time setup link. The
                           first platform administrator: account create <username> --admin
  account setup-link <username> [--origin <url>] [--expires <hours>]
                           A new setup link (password reset): the old link, the password
                           and every session of the account stop working
  account list | account set <username> [--admin | --no-admin] [--name <n>] [--email <e> | --no-email]
  account deactivate <username> | account restore <username> | account audit [--limit <n>]

Projects (the platform database, like account; archive and delete in the Workbench):
  project create <slug> --name <name> --admin <username>[,...] [--settings <username>[,...]]
  project list | project show <slug>
  project admin add <slug> <username>
                           Add an account as a project administrator (platform audit log)
  project member add <slug> <username> [--role <name>,...] | project member remove <slug> <username>
  project member set <slug> <username> (--role <name>,... | --no-roles)
  project token list <slug> [--account <username>] | project token revoke <slug> <token-id>
                           A project's tokens (masked) and revoking one; members create
                           their own Agent and personal tokens in the Workbench
  project rejections backfill <slug> <name> [--dry-run]
                           Add a recorded batch of refused writes and merges to the
                           project's rejection counts, once (D283, D456); --dry-run
                           shows what it would add`)
}

/**
 * 機密只交給打包後的指令本身（P0-03）：先留一份完整的環境給指令，再從這個程序的環境移除機密和 `_FILE`
 * 變數，之後打包時啟動的 esbuild service 和指令啟動的 git 都不會繼承到。
 */
function takeSecretEnvironment() {
	const commandEnv = { ...process.env }
	for (const name of SECRET_VARIABLES) {
		delete process.env[name]
		delete process.env[`${name}_FILE`]
	}
	return commandEnv
}

// `specdesk dev` takes its bind address only from --host. For compatibility, a loopback HOST or
// NITRO_HOST still selects the loopback address when --host is absent; any other value is refused.
// The server it spawns gets the bind address and the origins through an internal handoff, never
// through HOST/NITRO_HOST, so a packaged server run directly stays loopback-only
// (server/plugins/loopback-guard.ts).
const LOOPBACK_ENV_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function loopbackHostFromEnv(env) {
	let selected
	let selectedVariable
	for (const variable of ['NITRO_HOST', 'HOST']) {
		const raw = env[variable]
		if (raw === undefined || raw.trim() === '') continue
		if (!LOOPBACK_ENV_HOSTS.has(raw.trim().toLowerCase())) {
			return {
				ok: false,
				message: `Refusing to listen on ${variable}=${raw}. specdesk dev takes its bind address from --host only: a loopback address, or a wildcard address (0.0.0.0, ::) together with --origin <url>.`,
			}
		}
		if (selected === undefined) {
			selected = raw.trim()
			selectedVariable = variable
		}
	}
	return { ok: true, host: selected, variable: selectedVariable }
}

/**
 * `specdesk init` 已經移除（D214）：Workspace 只透過初始化變更集建立。指令名稱保留，印出改用的方法，結束代碼 2，不寫入任何檔案。
 */
const INIT_REMOVED_MESSAGE = 'specdesk: specdesk init was removed (D214). A Workspace is created only through the initialization change set: create a project, connect its repository in the Workbench (G0), then open a change set and initialize the Workspace in it (the Workbench, or your Agent through MCP); it takes effect once the change set is approved and merged.'

/**
 * 拿掉的名冊指令（invite 和 session 在 P0-05、token 在 P0-07、member 和 access 在 P0-18）：指令名稱保留，印出改用的方法，
 * 結束代碼 2，不寫入任何檔案。成員和職責存在平台資料庫（D122），token 由本人在 Workbench 建立（22 §1.2）。
 */
const REMOVED_COMMANDS = Object.freeze({
	member: 'specdesk member was removed: a project\'s members and roles live in the platform database (D122). Use specdesk project member add|set|remove <slug> <username>, or the project\'s members page in the Workbench.',
	access: 'specdesk access was removed together with the file roster: a project\'s members and roles live in the platform database (D122). Use specdesk project member, or the Workbench.',
	token: 'specdesk token was removed: members create their own project tokens in the Workbench (22 §1.2). specdesk project token list|revoke <slug> lists and revokes them.',
	invite: 'specdesk invite was removed: platform accounts get a one-time setup link from specdesk account create <username> (or the Workbench).',
	session: 'specdesk session was removed: people sign in to the Workbench with platform accounts; specdesk account setup-link <username> ends every session of an account.',
})

/** `dev [--host <address>] [--origin <url>]...`; undefined for invalid usage. */
function parseDevArguments(args) {
	let host
	const origins = []
	for (let index = 0; index < args.length; index += 2) {
		const name = args[index]
		const value = args[index + 1]
		if (name === '--workspace') return { refused: 'specdesk dev no longer serves a Workspace from a local checkout: the server clones each project\'s repository itself (G0). Create a project (specdesk project create <slug> --name <name> --admin <username>, or in the Workbench) and connect its repository in the Workbench.' }
		// P0-18 起每個路由都依專案區分（/api/projects/<slug>/...），伺服器不再服務一個選定的專案。
		if (name === '--project') return { refused: 'specdesk dev no longer takes --project: every route is scoped per project now (/api/projects/<slug>/... and /projects/<slug>/mcp), so the server serves all projects. Start it with specdesk dev and open the project in the Workbench.' }
		if (value === undefined || value === '' || value.startsWith('--')) return undefined
		if (name === '--host' && host === undefined) host = value
		else if (name === '--origin') origins.push(value)
		else return undefined
	}
	return { host, origins }
}

/** Runs a command from the TypeScript modules shipped in `src/`, bundled on demand (`bin/bundle.mjs`). */
async function runBundled(entry, run) {
	process.exitCode = await withBundled(entry, run)
}

async function runAccount(argv) {
	const env = takeSecretEnvironment()
	await runBundled('src/cli/accounts.ts', ({ runAccountCommand }) => runAccountCommand({ argv, env }))
}

async function runProject(argv) {
	const env = takeSecretEnvironment()
	await runBundled('src/cli/projects.ts', ({ runProjectCommand }) => runProjectCommand({ argv, env }))
}

async function runDev(options) {
	// 機密只交給伺服器：在啟動任何子程序（esbuild 的 service、git）之前，先留一份完整的環境給
	// 平台設定和伺服器，再從這個程序的環境移除機密和 `_FILE` 變數。
	const serverBaseEnv = takeSecretEnvironment()

	// 平台設定（P0-03）：先驗證全部的環境變數，任何問題都在選 Workspace、啟動伺服器之前一次列出。
	// 伺服器啟動時會用同樣的環境變數再驗證一次。
	const platform = await withBundled('src/platform/config.ts', (module) => {
		try {
			const config = module.loadPlatformConfig(serverBaseEnv)
			const { listenHost, publicUrl, allowedOrigins } = config.network
			return { ok: true, listenHost, origins: [...(publicUrl === undefined ? [] : [publicUrl]), ...allowedOrigins] }
		}
		catch (error) {
			if (error instanceof module.PlatformConfigError) return { ok: false, message: error.message }
			throw error
		}
	})
	if (!platform.ok) {
		console.error(`specdesk: ${platform.message}`)
		process.exitCode = 2
		return
	}

	// specdesk serves plain HTTP only; an https origin is served by a TLS-terminating front end.
	if (process.env.NITRO_SSL_CERT || process.env.NITRO_SSL_KEY) {
		console.error('specdesk: NITRO_SSL_CERT and NITRO_SSL_KEY are not supported: specdesk serves plain HTTP only. Serve an https origin through a TLS-terminating front end and list it with --origin https://<host>.')
		process.exitCode = 2
		return
	}
	// 旗標優先；沒有給旗標時用平台設定的 SPECDESK_LISTEN_HOST 和 SPECDESK_PUBLIC_URL／SPECDESK_ALLOWED_ORIGINS。
	// handoff 只帶命令列給的值（和相容用的 loopback HOST），其餘由伺服器從平台設定取得，
	// 所以伺服器知道每個值實際的來源。
	let handoffHost = options.host
	let hostSource = 'command-line'
	if (handoffHost === undefined && platform.listenHost === undefined) {
		const fromEnv = loopbackHostFromEnv(process.env)
		if (!fromEnv.ok) {
			console.error(`specdesk: ${fromEnv.message}`)
			process.exitCode = 2
			return
		}
		handoffHost = fromEnv.host
		hostSource = fromEnv.variable ?? 'command-line'
	}
	const handoffOrigins = options.origins.length > 0 ? options.origins : null
	const network = await withBundled('src/server/network-access.ts', (module) => {
		const port = module.resolveListenPort(process.env)
		const handoff = { host: handoffHost ?? null, hostSource, origins: handoffOrigins }
		const resolved = module.resolveDevHandoff(handoff, port, { listenHost: platform.listenHost, origins: platform.origins })
		return { resolved, handoff: module.encodeDevHandoff({ ...(handoffHost === undefined ? {} : { host: handoffHost }), hostSource, origins: handoffOrigins }), variable: module.DEV_HANDOFF_VARIABLE }
	})
	if (!network.resolved.ok) {
		console.error(`specdesk: ${network.resolved.message}`)
		process.exitCode = 2
		return
	}

	const packageRoot = fileURLToPath(new URL('..', import.meta.url))
	const serverEntry = resolve(packageRoot, '.output/server/index.mjs')
	const env = {
		...serverBaseEnv,
		SPECDESK_PACKAGE_ROOT: packageRoot,
		[network.variable]: network.handoff,
	}
	// The server takes its bind address from the handoff only.
	delete env.HOST
	delete env.NITRO_HOST
	delete env.NITRO_UNIX_SOCKET
	const { bindHost, origins } = network.resolved.value.network
	const reach = origins.length === 0 ? 'loopback only' : `loopback and ${origins.length} configured origin${origins.length === 1 ? '' : 's'}`
	console.log(`specdesk: serving the platform on ${bindHost} (${reach}).`)
	const child = spawn(process.execPath, [serverEntry], { stdio: 'inherit', env })
	const forwardSignal = signal => {
		if (child.exitCode === null && child.signalCode === null) child.kill(signal)
	}
	const forwardSigint = () => forwardSignal('SIGINT')
	const forwardSigterm = () => forwardSignal('SIGTERM')
	process.once('SIGINT', forwardSigint)
	process.once('SIGTERM', forwardSigterm)
	const result = await new Promise(resolveExit => {
		child.once('error', error => resolveExit({ error }))
		child.once('exit', (code, signal) => resolveExit({ code, signal }))
	})
	process.removeListener('SIGINT', forwardSigint)
	process.removeListener('SIGTERM', forwardSigterm)
	if (result.error) {
		console.error(`specdesk: failed to start server: ${result.error.message}`)
		process.exitCode = 1
	} else if (result.signal) {
		process.exitCode = result.signal === 'SIGINT' || result.signal === 'SIGTERM' ? 0 : 1
	} else {
		process.exitCode = result.code ?? 1
	}
}

const [command, ...extraArgs] = process.argv.slice(2)

if (extraArgs.length === 0 && (command === undefined || command === '--help' || command === '-h')) {
	showHelp()
} else if (extraArgs.length === 0 && (command === '--version' || command === '-v')) {
	console.log(`specdesk ${packageJson.version}`)
} else if (command === 'init') {
	console.error(INIT_REMOVED_MESSAGE)
	process.exitCode = 2
} else if (command === 'dev') {
	const options = parseDevArguments(extraArgs)
	if (!options) {
		console.error('specdesk: dev accepts --host <address> and repeated --origin <url>.')
		process.exitCode = 2
	} else if (options.refused) {
		console.error(`specdesk: ${options.refused}`)
		process.exitCode = 2
	} else {
		await runDev(options)
	}
} else if (['member', 'token', 'invite', 'session', 'access'].includes(command)) {
	console.error(`specdesk: ${REMOVED_COMMANDS[command]}`)
	process.exitCode = 2
} else if (command === 'account') {
	try {
		await runAccount([command, ...extraArgs])
	}
	catch (error) {
		console.error(`specdesk: ${command} failed: ` + (error instanceof Error ? error.message : String(error)))
		process.exitCode = 1
	}
} else if (command === 'project') {
	try {
		await runProject([command, ...extraArgs])
	}
	catch (error) {
		console.error(`specdesk: ${command} failed: ` + (error instanceof Error ? error.message : String(error)))
		process.exitCode = 1
	}
} else {
	console.error(`specdesk: unknown command or option: ${[command, ...extraArgs].filter(Boolean).join(' ')}`)
	showHelp()
	process.exitCode = 2
}
