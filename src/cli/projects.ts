import { AccountError, type AccountService } from '../platform/accounts/service'
import { PlatformConfigError } from '../platform/config'
import { DatabaseError } from '../platform/database/connection'
import { ProjectError, type ProjectService, type RoleView } from '../platform/projects/service'
import { ProjectStateError } from '../platform/projects/state'
import { TokenError, type TokenService } from '../platform/projects/tokens'
import type { ProjectRepositoryStore } from '../platform/repositories/store'
import { findRejectionBackfill, REJECTION_BACKFILLS } from '../platform/rejections/backfills'
import { checkRejectionBackfill, RejectionBackfillError, type RejectionCountStore } from '../platform/rejections/counts'
import { writeStderrLine, writeStdoutLine } from './output'
import { cliActor, withPlatformProjects } from './platform-database'

/**
 * `specdesk project ...`：專案、成員和職責的管理指令（P0-06；29 §2、§6，22 §1.1；D117、D131、D193）。
 *
 * - 指令讀和伺服器相同的平台設定，直接寫平台資料庫，伺服器執行中也可以用（D193）。CLI 是主機上的操作者，和
 *   平台管理員一樣能建立專案、指派專案管理，也能管理成員和職責用來補救；動作都記進 audit log。
 * - 專案狀態的規則一樣適用（29 §8）：例如封存中的專案不能改成員和職責。
 * - `project rejections backfill <slug> <名稱> [--dry-run]`：把轉移紀錄的被拒次數回填進寫入和 merge 被拒的計數表（D283、D456 (3)、
 *   D462；資料在 `src/platform/rejections/backfills.ts`），記進平台 audit log。`--dry-run` 只印出會加什麼，不寫入。同一份只回填一次：
 *   再執行時什麼都不改，結束碼照樣是 0。計數表只給平台管理員看（`GET /api/platform/rejection-counts`，D480），CLI 不列出。
 * - 封存、解除封存和刪除不在 CLI：它們要等伺服器的 merge 佇列、關掉 runtime、刪資料目錄（D185、29 §7），在
 *   Workbench 或 HTTP 執行。
 */
export const PROJECT_HELP = `Projects (they read the same SPECDESK_* configuration as the server, write the platform database
directly and work while the server runs; archiving and deleting a project happen in the Workbench):
  project create <slug> --name <name> --admin <username>[,<username>...] [--settings <username>[,...]]
                                             Create a project. The --admin accounts get the 專案管理
                                             (project administration) role and, unless --settings
                                             names others, the 專案設定 (project settings) role
  project list                               Every project, its state and its project administrators
  project show <slug>                        A project's repository (G0), members and roles
  project admin add <slug> <username>        Add an account as a project administrator (recorded in
                                             the platform audit log), for example to manage a project
                                             nobody manages
  project member add <slug> <username> [--role <name>[,<name>...]]
  project member set <slug> <username> --role <name>[,<name>...] | --no-roles
  project member remove <slug> <username>    (the last active project administrator stays)
  project token list <slug> [--account <username>]
                                             The project's tokens (masked; never the token itself)
  project token revoke <slug> <token-id>     Revoke a token (also in an archived project). Members create
                                             their own tokens in the Workbench; the CLI issues none
  project rejections backfill <slug> <name> [--dry-run]
                                             Add a recorded batch of refused writes and merges to the
                                             project's rejection counts, once (D283, D456); running it
                                             again changes nothing. --dry-run shows what it would add.
                                             Batches: ${REJECTION_BACKFILLS.map(backfill => backfill.id).join(', ')}
Role names are the project's own, such as PM, UX, 前端, 後端, QA, Release 負責人, 專案設定 and 專案管理.`

export type ProjectCommandOptions = Readonly<{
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

const list = (raw: string | undefined) => (raw ?? '').split(',').map(item => item.trim()).filter(item => item !== '')

function table(rows: readonly (readonly string[])[]): string[] {
	const widths = rows[0]!.map((_, column) => Math.max(...rows.map(row => row[column]!.length)))
	return rows.map(row => `  ${row.map((cell, column) => column === row.length - 1 ? cell : cell.padEnd(widths[column]!)).join('  ')}`.trimEnd())
}

type Services = Readonly<{ accounts: AccountService; projects: ProjectService; tokens: TokenService; repositories: ProjectRepositoryStore; rejections: RejectionCountStore }>

type Command = Readonly<{
	positionals: number
	values: readonly string[]
	flags: readonly string[]
	run: (services: Services, parsed: Parsed, out: (line: string) => void) => Promise<number>
	empty?: string
}>

async function roleIdsByName(projects: ProjectService, slug: string, names: readonly string[]): Promise<string[]> {
	const roles = await projects.listRoles(slug, cliActor())
	return names.map((name) => {
		const role = roles.find(item => item.name === name)
		if (!role) throw new UsageError(`The project ${slug} has no role named ${JSON.stringify(name)}. Its roles: ${roles.map(item => item.name).join(', ')}.`)
		return role.id
	})
}

const roleNames = (roles: readonly RoleView[], ids: readonly string[]) => ids.map(id => roles.find(role => role.id === id)?.name ?? id).join(', ') || '-'

const COMMANDS: Readonly<Record<string, Command>> = {
	create: {
		positionals: 1, values: ['name', 'admin', 'settings'], flags: [],
		async run({ accounts, projects }, parsed, out) {
			const name = parsed.values.get('name')
			if (name === undefined) throw new UsageError('specdesk project create needs --name <name>.')
			const admins = list(parsed.values.get('admin'))
			if (admins.length === 0) throw new UsageError('specdesk project create needs --admin <username>: a project needs a project administrator.')
			const settings = parsed.values.has('settings') ? list(parsed.values.get('settings')) : admins
			const templates = new Map<string, Set<string>>()
			for (const username of admins) templates.set(username, new Set(['project-admin']))
			for (const username of settings) templates.set(username, new Set([...(templates.get(username) ?? []), 'project-settings']))
			const assignments = await Promise.all([...templates].map(async ([username, held]) => ({ accountId: (await accounts.findByUsername(username)).id, templates: [...held] })))
			const created = await projects.createProject({ name, slug: parsed.positionals[0]!, assignments }, cliActor())
			out(`Created project ${created.project.slug} (${created.project.name}), being set up: connect its repository (G0) next.`)
			out(`Project administrators: ${admins.join(', ')}. Roles: ${created.roles.map(role => role.name).join(', ')}.`)
			return 0
		},
	},
	list: {
		positionals: 0, values: [], flags: [],
		empty: 'No projects yet. Create one with specdesk project create <slug> --name <name> --admin <username>.',
		async run({ projects }, _parsed, out) {
			const all = await projects.listAllProjects(cliActor())
			if (all.length === 0) {
				out('No projects yet. Create one with specdesk project create <slug> --name <name> --admin <username>.')
				return 0
			}
			out(table([
				['SLUG', 'NAME', 'STATE', 'MEMBERS', 'PROJECT ADMINISTRATORS'],
				...all.map(project => [
					project.slug,
					project.name,
					project.states.join('+'),
					String(project.memberCount),
					project.unmanaged ? `none active (unmanaged)${project.admins.length > 0 ? `: ${project.admins.map(admin => `${admin.username} (deactivated)`).join(', ')}` : ''}` : project.admins.filter(admin => admin.active).map(admin => admin.username).join(', '),
				]),
			]).join('\n'))
			return 0
		},
	},
	show: {
		positionals: 1, values: [], flags: [],
		async run({ projects, repositories }, parsed, out) {
			const slug = parsed.positionals[0]!
			const { project } = await projects.getProject(slug, cliActor())
			const roles = await projects.listRoles(slug, cliActor())
			const members = await projects.listMembers(slug, cliActor())
			out(`${project.slug} (${project.name}): ${project.states.join(' + ')}${project.unmanaged ? ', no active project administrator (unmanaged)' : ''}.`)
			// G0（P0-09）：只讀檢視，沒有機密（公鑰和指紋可以顯示）。設定 G0 要 clone，在 Workbench 或 HTTP 做（D193）。
			const repository = await repositories.view(project.id)
			if (!repository) out('Repository: not connected yet (G0 in the Workbench).')
			else {
				out(`Repository: ${repository.remoteUrl} (Workspace ${repository.workspacePath}${repository.effectiveDefaultBranch ? `, default branch ${repository.effectiveDefaultBranch}` : ''}${repository.verifiedAt ? `, verified ${repository.verifiedAt}` : ', not verified'}, fetched every ${repository.fetchIntervalSeconds} s${repository.fetchIntervalOverride === null ? ' (default)' : ''}).`)
				const credential = repository.credential
				out(credential === null
					? 'Credential: none set.'
					: `Credential: ${credential.kind}${credential.fingerprint ? ` ${credential.fingerprint}` : ''}${credential.expiresAt ? `, expires ${credential.expiresAt}` : ''}.`)
				if (credential?.publicKey) out(`Public key (register it, for example as a deploy key with write access): ${credential.publicKey}`)
			}
			out('Members:')
			out(members.length === 0
				? '  (none)'
				: table([['USERNAME', 'STATE', 'ROLES'], ...members.map(member => [member.username, member.active ? 'active' : 'deactivated', roleNames(roles, member.roleIds)])]).join('\n'))
			out('Roles:')
			out(table([['NAME', 'PERMISSIONS'], ...roles.map(role => [role.name, role.permissions.join(',') || '-'])]).join('\n'))
			return 0
		},
	},
	'admin add': {
		positionals: 2, values: [], flags: [],
		async run({ accounts, projects }, parsed, out) {
			const [slug, username] = parsed.positionals as [string, string]
			const account = await accounts.findByUsername(username)
			await projects.assignProjectAdmin(slug, { accountId: account.id }, cliActor())
			out(`${account.username} is a project administrator of ${slug}. Recorded in the platform audit log.`)
			return 0
		},
	},
	'member add': {
		positionals: 2, values: ['role'], flags: [],
		async run({ accounts, projects }, parsed, out) {
			const [slug, username] = parsed.positionals as [string, string]
			const account = await accounts.findByUsername(username)
			const roleIds = await roleIdsByName(projects, slug, list(parsed.values.get('role')))
			await projects.addMember(slug, { accountId: account.id, roleIds }, cliActor())
			out(`Added ${account.username} to ${slug}${roleIds.length > 0 ? ` with ${list(parsed.values.get('role')).join(', ')}` : ' (read and comment only)'}.`)
			return 0
		},
	},
	'member set': {
		positionals: 2, values: ['role'], flags: ['no-roles'],
		async run({ accounts, projects }, parsed, out) {
			const [slug, username] = parsed.positionals as [string, string]
			if (parsed.values.has('role') === parsed.flags.has('no-roles')) throw new UsageError('specdesk project member set needs --role <names> or --no-roles.')
			const account = await accounts.findByUsername(username)
			const roleIds = parsed.flags.has('no-roles') ? [] : await roleIdsByName(projects, slug, list(parsed.values.get('role')))
			await projects.setMemberRoles(slug, account.id, roleIds, cliActor())
			out(`${account.username} in ${slug}: ${parsed.flags.has('no-roles') ? 'no roles (read and comment only)' : list(parsed.values.get('role')).join(', ')}.`)
			return 0
		},
	},
	'token list': {
		positionals: 1, values: ['account'], flags: [],
		async run({ accounts, tokens }, parsed, out) {
			const slug = parsed.positionals[0]!
			const username = parsed.values.get('account')
			const account = username === undefined ? undefined : await accounts.findByUsername(username)
			const listed = await tokens.list(slug, cliActor(), account ? { accountId: account.id } : {})
			if (listed.length === 0) {
				out('  (no tokens)')
				return 0
			}
			const usernames = await accounts.accountsById([...new Set(listed.map(token => token.accountId))])
			out(table([
				['ID', 'OWNER', 'TYPE', 'NAME', 'TOKEN', 'EXPIRES', 'LAST USED', 'STATE'],
				...listed.map(token => [token.id, usernames.get(token.accountId)?.username ?? token.accountId, token.type, token.name, token.display, token.expiresAt.slice(0, 10), token.lastUsedAt?.replace('T', ' ').slice(0, 16) ?? '-', token.status]),
			]).join('\n'))
			return 0
		},
	},
	'token revoke': {
		positionals: 2, values: [], flags: [],
		async run({ tokens }, parsed, out) {
			const [slug, tokenId] = parsed.positionals as [string, string]
			const token = await tokens.revoke(slug, tokenId, cliActor())
			out(`Revoked token ${token.id} (${token.type}, ${token.name}) in ${slug}. A running server refuses it on its next request. Recorded in the project audit log.`)
			return 0
		},
	},
	'rejections backfill': {
		positionals: 2, values: [], flags: ['dry-run'],
		async run({ projects, rejections }, parsed, out) {
			const [slug, name] = parsed.positionals as [string, string]
			const backfill = findRejectionBackfill(name)
			if (!backfill) throw new UsageError(`There is no rejection backfill named ${JSON.stringify(name)}. Backfills: ${REJECTION_BACKFILLS.map(item => item.id).join(', ')}.`)
			checkRejectionBackfill(backfill)
			const { project } = await projects.getProject(slug, cliActor())
			const rows = table([
				['DATE', 'CODE', 'COUNT', 'DIAGNOSTIC CODES'],
				...backfill.rows.map(row => [row.date, row.code, String(row.count), Object.entries(row.details ?? {}).map(([code, count]) => `${code} ${count}`).join(', ') || '-']),
			]).join('\n')
			const already = (state: Readonly<{ projectId: string; appliedAt: number }>) =>
				`The backfill ${backfill.id} was already added to ${state.projectId === project.id ? slug : `the project ${state.projectId}`} on ${new Date(state.appliedAt).toISOString()}; nothing changed.`
			if (parsed.flags.has('dry-run')) {
				const state = await rejections.backfillState(backfill.id)
				if (state.status === 'already_applied') out(already(state))
				else out(`Dry run: would add the backfill ${backfill.id} to the rejection counts of ${slug} (${project.name}); nothing was written:\n${rows}`)
				return 0
			}
			const result = await rejections.applyBackfill(backfill, project.id, cliActor())
			if (result.status === 'already_applied') {
				out(already(result))
				return 0
			}
			out(`Added the backfill ${backfill.id} to the rejection counts of ${slug}:\n${rows}`)
			return 0
		},
	},
	'member remove': {
		positionals: 2, values: [], flags: [],
		async run({ accounts, projects }, parsed, out) {
			const [slug, username] = parsed.positionals as [string, string]
			const account = await accounts.findByUsername(username)
			await projects.removeMember(slug, account.id, cliActor())
			out(`Removed ${account.username} from ${slug}.`)
			return 0
		},
	},
}

export async function runProjectCommand(options: ProjectCommandOptions): Promise<number> {
	const out = options.stdout ?? writeStdoutLine
	const err = options.stderr ?? writeStderrLine
	const env = options.env ?? process.env
	const [group, first, ...rest] = options.argv
	try {
		if (group !== 'project') throw new UsageError(`Unknown command ${JSON.stringify(group ?? '')}.`)
		const nested = first === 'admin' || first === 'member' || first === 'token' || first === 'rejections'
		const name = nested ? `${first} ${rest[0] ?? ''}` : first
		const args = nested ? rest.slice(1) : rest
		const command = name === undefined ? undefined : COMMANDS[name]
		if (!command) throw new UsageError(`Unknown command: specdesk project${name ? ` ${name}` : ''}.`.replace(/\s+\./u, '.'))
		const parsed = parse(args, command.values, command.flags)
		if (parsed.positionals.length !== command.positionals)
			throw new UsageError(`specdesk project ${name} takes ${command.positionals === 0 ? 'no positional arguments' : `exactly ${command.positionals} positional argument${command.positionals > 1 ? 's' : ''}`}.`)
		const empty = command.empty
		return await withPlatformProjects(env, services => command.run(services, parsed, out), empty === undefined ? {} : { readOnly: { empty: () => { out(empty); return 0 } } })
	}
	catch (error) {
		if (error instanceof UsageError) {
			err(`specdesk: ${error.message}`)
			err(PROJECT_HELP)
			return 2
		}
		if (error instanceof PlatformConfigError || error instanceof DatabaseError) {
			err(`specdesk: ${error.message}`)
			return 2
		}
		if (error instanceof ProjectError || error instanceof ProjectStateError || error instanceof AccountError || error instanceof TokenError || error instanceof RejectionBackfillError) {
			err(`specdesk: ${error.message}`)
			return 1
		}
		throw error
	}
}
