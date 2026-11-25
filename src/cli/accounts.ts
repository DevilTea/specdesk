import { setupLinkUrl } from '../platform/accounts/secrets'
import { AccountError, type AccountService, type AccountView, type IssuedSetupLink } from '../platform/accounts/service'
import { PlatformConfigError, type PlatformConfig } from '../platform/config'
import { DatabaseError } from '../platform/database/connection'
import { writeStderrLine, writeStdoutLine } from './output'
import { cliActor, withPlatformAccounts } from './platform-database'
import { runningServerOrigin } from './server-origin'

/**
 * `specdesk account ...`：平台帳號的管理指令（P0-05、29 §2、§3，D117、D187、D193）。
 *
 * - 第一位平台管理員用 `specdesk account create <username> --admin` 建立（D117）；之後的管理員、一般帳號也可以
 *   這樣建立，或由平台管理員在 Workbench 建立。
 * - 建立帳號和 `setup-link` 都印出一次性的設定連結，使用者在那裡自己設定密碼。`setup-link` 是管理員的
 *   「重設密碼」：舊連結、目前的密碼和這個帳號既有的 session 一起作廢，記進平台 audit log（D187）。
 * - 指令讀和伺服器相同的平台設定，直接寫平台資料庫，伺服器執行中也可以用（D193，見 `platform-database.ts`）。
 * - 連結的 origin：`--origin`，否則是 `SPECDESK_PUBLIC_URL`，再否則是執行中伺服器在 `instance.json` 記的 loopback
 *   origin（P0-08），沒有時是 loopback 上設定的 port（`http://127.0.0.1:<PORT>`）。
 */
export const ACCOUNT_HELP = `Platform accounts (they read the same SPECDESK_* configuration as the server, SPECDESK_SECRET_KEY
included, write the platform database directly and work while the server runs):
  account create <username> [--admin] [--name <display name>] [--email <address>]
                 [--origin <url>] [--expires <hours>]
                                             Create an account and print its one-time setup link,
                                             where its owner sets a password. Create the first
                                             platform administrator with --admin
  account setup-link <username> [--origin <url>] [--expires <hours>]
                                             A new one-time setup link (a password reset): the old
                                             link, the current password and every session of the
                                             account stop working; recorded in the audit log
  account list
  account set <username> [--admin | --no-admin] [--name <display name>] [--email <address> | --no-email]
  account deactivate <username>              (its sessions end at once; restorable)
  account restore <username>                 (sessions do not come back)
  account audit [--limit <n>]                (the platform audit log, newest first)
Links name --origin, otherwise SPECDESK_PUBLIC_URL, otherwise the running server's loopback origin, otherwise
http://127.0.0.1:<PORT>. A link expires after 24 hours unless --expires gives 1 to 720.`

export type AccountCommandOptions = Readonly<{
	argv: readonly string[]
	env?: Readonly<Record<string, string | undefined>>
	stdout?: (line: string) => void
	stderr?: (line: string) => void
}>

class UsageError extends Error {}

type Parsed = Readonly<{ positionals: string[]; values: Map<string, string>; flags: Set<string> }>

function parse(args: readonly string[], valueOptions: readonly string[], flagOptions: readonly string[]): Parsed {
	const positionals: string[] = []
	const values = new Map<string, string>()
	const flags = new Set<string>()
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index]!
		if (!arg.startsWith('--')) {
			positionals.push(arg)
			continue
		}
		const name = arg.slice(2)
		if (flagOptions.includes(name)) {
			if (flags.has(name)) throw new UsageError(`--${name} was given twice.`)
			flags.add(name)
			continue
		}
		if (!valueOptions.includes(name)) throw new UsageError(`Unknown option ${arg}.`)
		const value = args[index + 1]
		if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} requires a value.`)
		if (values.has(name)) throw new UsageError(`${arg} was given twice.`)
		values.set(name, value)
		index += 1
	}
	return { positionals, values, flags }
}

const when = (value: string | null) => value ? `${value.replace('T', ' ').slice(0, 16)} UTC` : '-'

function table(rows: readonly (readonly string[])[]): string[] {
	const widths = rows[0]!.map((_, column) => Math.max(...rows.map(row => row[column]!.length)))
	return rows.map(row => `  ${row.map((cell, column) => column === row.length - 1 ? cell : cell.padEnd(widths[column]!)).join('  ')}`.trimEnd())
}

async function linkOrigin(parsed: Parsed, config: PlatformConfig): Promise<string> {
	const raw = parsed.values.get('origin')
	if (raw === undefined) return config.network.publicUrl ?? await runningServerOrigin(config.home, { PORT: String(config.network.port) })
	let url: URL
	try { url = new URL(raw) }
	catch { throw new UsageError('--origin must be an origin such as https://specdesk.corp.example or http://127.0.0.1:3000.') }
	if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UsageError('--origin must use http:// or https://.')
	return url.origin
}

function hours(parsed: Parsed): number | undefined {
	const raw = parsed.values.get('expires')
	if (raw === undefined) return undefined
	if (!/^\d+$/u.test(raw)) throw new UsageError('--expires takes a whole number of hours from 1 to 720.')
	return Number(raw)
}

function printLink(out: (line: string) => void, account: AccountView, origin: string, link: IssuedSetupLink): void {
	out(`One-time setup link for ${account.username} (expires ${when(link.expiresAt)}); its owner opens it and sets a password:`)
	out(`  ${setupLinkUrl(origin, link.token)}`)
	out('Send it privately. Anyone holding it can set the password, and it is shown only once.')
}

type Command = Readonly<{
	positionals: number
	values: readonly string[]
	flags: readonly string[]
	run: (accounts: AccountService, parsed: Parsed, config: PlatformConfig, out: (line: string) => void, err: (line: string) => void) => Promise<number>
	/** 唯讀的指令：不建立資料庫、不套用 migration；還沒有資料庫時印出這一行（見 `platform-database.ts`）。 */
	empty?: string
}>

const COMMANDS: Readonly<Record<string, Command>> = {
	create: {
		positionals: 1, values: ['name', 'email', 'origin', 'expires'], flags: ['admin'],
		async run(accounts, parsed, config, out) {
			const origin = await linkOrigin(parsed, config)
			const setupLinkHours = hours(parsed)
			const created = await accounts.createAccount({
				username: parsed.positionals[0]!,
				...(parsed.values.has('name') ? { displayName: parsed.values.get('name') } : {}),
				...(parsed.values.has('email') ? { email: parsed.values.get('email') } : {}),
				admin: parsed.flags.has('admin'),
				...(setupLinkHours !== undefined ? { setupLinkHours } : {}),
			}, cliActor())
			out(`Created platform account ${created.account.username}${created.account.admin ? ' (platform administrator)' : ''}.`)
			printLink(out, created.account, origin, created.setupLink)
			return 0
		},
	},
	'setup-link': {
		positionals: 1, values: ['origin', 'expires'], flags: [],
		async run(accounts, parsed, config, out) {
			const origin = await linkOrigin(parsed, config)
			const setupLinkHours = hours(parsed)
			const account = await accounts.findByUsername(parsed.positionals[0]!)
			const issued = await accounts.regenerateSetupLink(account.id, cliActor(), setupLinkHours !== undefined ? { setupLinkHours } : {})
			out(`New setup link for ${account.username}: the previous link and password no longer work, and ${issued.revokedSessions} session${issued.revokedSessions === 1 ? '' : 's'} ended. Recorded in the platform audit log.`)
			printLink(out, issued.account, origin, issued.setupLink)
			return 0
		},
	},
	list: {
		positionals: 0, values: [], flags: [],
		empty: 'No platform accounts yet. Create the first platform administrator with specdesk account create <username> --admin.',
		async run(accounts, _parsed, _config, out) {
			const list = await accounts.listAccounts()
			if (list.length === 0) {
				out('No platform accounts yet. Create the first platform administrator with specdesk account create <username> --admin.')
				return 0
			}
			out(table([
				['USERNAME', 'NAME', 'EMAIL', 'ADMIN', 'STATE', 'PASSWORD', 'CREATED'],
				...list.map(account => [
					account.username,
					account.displayName,
					account.email ?? '-',
					account.admin ? 'yes' : 'no',
					account.active ? 'active' : 'deactivated',
					account.passwordSet ? 'set' : account.setupLinkExpiresAt ? `link until ${when(account.setupLinkExpiresAt)}` : 'not set',
					account.createdAt.slice(0, 10),
				]),
			]).join('\n'))
			return 0
		},
	},
	set: {
		positionals: 1, values: ['name', 'email'], flags: ['admin', 'no-admin', 'no-email'],
		async run(accounts, parsed, _config, out) {
			const { values, flags } = parsed
			if (flags.has('admin') && flags.has('no-admin')) throw new UsageError('Give --admin or --no-admin, not both.')
			if (values.has('email') && flags.has('no-email')) throw new UsageError('Give --email or --no-email, not both.')
			if (!values.has('name') && !values.has('email') && !flags.has('admin') && !flags.has('no-admin') && !flags.has('no-email'))
				throw new UsageError('specdesk account set needs --admin, --no-admin, --name, --email or --no-email.')
			let account = await accounts.findByUsername(parsed.positionals[0]!)
			const actor = cliActor()
			if (values.has('name') || values.has('email') || flags.has('no-email'))
				account = (await accounts.updateProfile(account.id, { ...(values.has('name') ? { displayName: values.get('name') } : {}), ...(values.has('email') ? { email: values.get('email') } : flags.has('no-email') ? { email: null } : {}) }, actor)).account
			if (flags.has('admin') || flags.has('no-admin')) account = (await accounts.setAdmin(account.id, flags.has('admin'), actor)).account
			out(`Updated ${account.username}: ${account.displayName}${account.email ? ` <${account.email}>` : ''}, ${account.admin ? 'platform administrator' : 'not a platform administrator'}.`)
			return 0
		},
	},
	deactivate: {
		positionals: 1, values: [], flags: [],
		async run(accounts, parsed, _config, out) {
			const account = await accounts.findByUsername(parsed.positionals[0]!)
			const outcome = await accounts.deactivate(account.id, cliActor())
			out(outcome.changed
				? `Deactivated ${account.username}: ${outcome.revokedSessions} session${outcome.revokedSessions === 1 ? '' : 's'} ended. Restore it with specdesk account restore ${account.username}.`
				: `${account.username} is already deactivated.`)
			return 0
		},
	},
	restore: {
		positionals: 1, values: [], flags: [],
		async run(accounts, parsed, _config, out) {
			const account = await accounts.findByUsername(parsed.positionals[0]!)
			const outcome = await accounts.restore(account.id, cliActor())
			out(outcome.changed
				? `Restored ${account.username}. Its earlier sessions stay ended; it signs in again${outcome.account.passwordSet ? '' : ' after setting a password (specdesk account setup-link)'}.`
				: `${account.username} is not deactivated.`)
			return 0
		},
	},
	audit: {
		positionals: 0, values: ['limit'], flags: [],
		empty: 'The platform audit log is empty.',
		async run(accounts, parsed, _config, out) {
			const raw = parsed.values.get('limit')
			if (raw !== undefined && !/^\d{1,4}$/u.test(raw)) throw new UsageError('--limit takes a number from 1 to 1000.')
			const events = await accounts.audit({ limit: raw === undefined ? 50 : Number(raw) })
			if (events.length === 0) {
				out('The platform audit log is empty.')
				return 0
			}
			// 透過 token 的操作照 D129 的寫法加上 `via agent-token:<id>` 或 `via personal-token:<id>`（P0-16）。
			const via = (event: typeof events[number]) => event.actor.token ? ` via ${event.actor.token.type === 'agent' || event.actor.token.type === 'personal' ? event.actor.token.type : 'unknown'}-token:${event.actor.token.id}` : ''
			const actor = (event: typeof events[number]) => event.actor.kind === 'cli' ? `cli:${event.actor.label ?? '?'}` : event.actor.kind === 'account' ? `account:${event.actor.accountId}${via(event)}` : event.actor.kind
			out(table([
				['WHEN', 'ACTION', 'ACTOR', 'TARGET', 'DETAILS'],
				...events.map(event => [when(event.occurredAt), event.action, actor(event), event.target ? `${event.target.kind}:${event.target.id}` : '-', event.details ? JSON.stringify(event.details) : '-']),
			]).join('\n'))
			return 0
		},
	},
}

export async function runAccountCommand(options: AccountCommandOptions): Promise<number> {
	const out = options.stdout ?? writeStdoutLine
	const err = options.stderr ?? writeStderrLine
	const env = options.env ?? process.env
	const [group, sub, ...rest] = options.argv
	try {
		if (group !== 'account') throw new UsageError(`Unknown command ${JSON.stringify(group ?? '')}.`)
		const command = sub === undefined ? undefined : COMMANDS[sub]
		if (!command) throw new UsageError(`Unknown command: specdesk account${sub ? ` ${sub}` : ''}.`)
		const parsed = parse(rest, command.values, command.flags)
		if (parsed.positionals.length !== command.positionals)
			throw new UsageError(`specdesk account ${sub} takes ${command.positionals === 0 ? 'no positional arguments' : `exactly ${command.positionals} positional argument`}.`)
		const empty = command.empty
		return await withPlatformAccounts(env, (accounts, config) => command.run(accounts, parsed, config, out, err), empty === undefined ? {} : { readOnly: { empty: () => { out(empty); return 0 } } })
	}
	catch (error) {
		if (error instanceof UsageError) {
			err(`specdesk: ${error.message}`)
			err(ACCOUNT_HELP)
			return 2
		}
		if (error instanceof PlatformConfigError || error instanceof DatabaseError) {
			err(`specdesk: ${error.message}`)
			return 2
		}
		if (error instanceof AccountError) {
			err(`specdesk: ${error.message}`)
			return 1
		}
		throw error
	}
}
