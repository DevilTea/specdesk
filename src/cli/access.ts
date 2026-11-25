import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { isCatalogKey, isHumanOnlyKey, keysOfPreset, PERMISSION_KEYS } from '../application/access/keys'
import { memberLabel, memberLabelName, type LabelPreset } from '../application/access/labels'
import { presetNameKey } from '../domain/access-presets/schema'
import { isMemberKind, type MemberKind } from '../application/access/principal'
import { AccountError } from '../platform/accounts/service'
import { DEFAULT_SQLITE_FILE_NAME, PlatformConfigError } from '../platform/config'
import { DatabaseError } from '../platform/database/connection'
import { resolveWorkspacePath, WORKSPACE_LAYOUT } from '../persistence/paths'
import type { WorkspaceSchemaPolicy } from '../persistence/schema-policy'
import { checkWorkspaceSelection, selectWorkspace } from '../persistence/workspace-selection'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../product/workspace-schema'
import { generateHint } from '../server/access/credentials'
import { readWorkspaceAccessPresets } from '../server/access/workspace-presets'
import {
	AccessError,
	addMember,
	copyRoster,
	createToken,
	findMemberByNickname,
	isTokenActive,
	normalizeKeys,
	removeMember,
	requireMember,
	revokeToken,
	setMember,
	summarizeMembers,
	type AccessFile,
	type StoredMember,
} from '../server/access/roster'
import { AccessStore, assertHomeOutsideWorkspace, assertReplacementKeepsManager, realFuturePath, resolveSpecdeskHome, rosterExists, workspaceRealRoot, writeNewRoster } from '../server/access/store'
import { writeStderrLine, writeStdoutLine } from './output'
import { withPlatformAccounts, withPlatformProjects } from './platform-database'
import { projectRefusal, ProjectStateError } from '../platform/projects/state'
import { transitionalProjectId } from '../server/projects/transitional'
import { projectDataLayout } from '../server/projects/layout'
import type { ProjectService } from '../platform/projects/service'

/**
 * `specdesk member | token | access copy` (accepted identity decision 9). Every command takes an
 * optional `--workspace <dir>` (otherwise the Workspace is discovered from the current directory)
 * and acts only on the selected Workspace's host-local roster under
 * `$SPECDESK_HOME/workspaces/<sha256(realpath)>/access.json`. They work while a server runs: the
 * server re-reads the store on its next request.
 *
 * P0-05：`specdesk invite` 和 `specdesk session` 拿掉了，人改用平台帳號登入（`specdesk account`）。
 * `member add|set --account <username>` 把人類成員連結到平台帳號（要讀平台設定、開平台資料庫）。
 */
export const ACCESS_COMMANDS = ['member', 'token', 'access'] as const

/** P0-05 拿掉的指令，執行時說明改用什麼。 */
export const RETIRED_ACCESS_COMMANDS: Readonly<Record<string, string>> = Object.freeze({
	invite: 'specdesk invite was removed: people sign in with platform accounts. Create one with specdesk account create <username> (it prints a one-time setup link), then link it to a member with specdesk member set <nick> --account <username>.',
	session: 'specdesk session was removed: people sign in with platform accounts, whose sessions end with specdesk account setup-link <username> (a password reset) or specdesk account deactivate <username>.',
})

export type AccessCommandOptions = Readonly<{
	argv: readonly string[]
	cwd?: string
	env?: Readonly<Record<string, string | undefined>>
	stdout?: (line: string) => void
	stderr?: (line: string) => void
	now?: () => Date
	/** Test seam: the Workspace schema policy of the entry checks (specdesk's own by default). */
	schemaPolicy?: WorkspaceSchemaPolicy
}>

export const ACCESS_HELP = `Access commands (each takes [--workspace <dir>], otherwise the Workspace is discovered from the
current directory; the roster lives in $SPECDESK_HOME, default ~/.specdesk):
  member add <nick> (--preset <name> | --keys <k,...> | --all-keys) [--kind human|agent] [--account <username>]
  member set <nick> [--preset <name>] [--grant <k,...>] [--revoke <k,...>] [--nickname <new>]
                    [--account <username> | --no-account]
                                             (--preset copies an Access preset's keys: Viewer, Reviewer,
                                             Editor or Owner; --all-keys gives every key. An Agent never
                                             gets humanOnly keys such as members.manage. Keys are
                                             comma-separated, such as views.write,flows.write.
                                             --account links a human member to a platform account, who
                                             then signs in to the Workbench with these keys)
  member list [--keys]                       (ACCESS: the preset label or Custom; KEYS: the key count,
                                             or with --keys the keys; ACCOUNT: the linked platform account)
  member remove <nick>
  token create --member <nick> [--label <text>] [--expires <days>|never]
  token list [--member <nick>] [--all]
  token revoke <token-id>
  access copy --from <old-dir> [--replace]   (the roster from another Workspace path, once, such as
                                             after moving a Workspace; --replace discards the target's
                                             roster)
--account reads the same SPECDESK_* configuration as the server, SPECDESK_SECRET_KEY included.`

class UsageError extends Error {}

type Parsed = Readonly<{ positionals: string[]; values: Map<string, string>; flags: Set<string> }>

function parse(args: readonly string[], valueOptions: readonly string[], flagOptions: readonly string[]): Parsed {
	const positionals: string[] = []
	const values = new Map<string, string>()
	const flags = new Set<string>()
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index]!
		if (arg.startsWith('--')) {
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
			continue
		}
		positionals.push(arg)
	}
	return { positionals, values, flags }
}

function table(rows: readonly (readonly string[])[]): string[] {
	const widths = rows[0]!.map((_, column) => Math.max(...rows.map(row => row[column]!.length)))
	return rows.map(row => `  ${row.map((cell, column) => column === row.length - 1 ? cell : cell.padEnd(widths[column]!)).join('  ')}`.trimEnd())
}

const day = (value: string | null) => value ? value.slice(0, 10) : 'never'
/**
 * The Workspace's Access presets at this moment (`readWorkspaceAccessPresets`): the presets file
 * (`access-presets.json`).
 */
function workspacePresets(context: Context): Promise<readonly LabelPreset[]> {
	return readWorkspaceAccessPresets(context.workspaceRoot)
}

/** A member's label among the Workspace's presets: the preset's name, or `Custom`. */
const access = (member: StoredMember, presets: readonly LabelPreset[]) => memberLabelName(memberLabel(member, presets))
const keyCount = (keys: readonly string[]) => `${keys.length} key${keys.length === 1 ? '' : 's'}`
const accessSummary = (member: StoredMember, presets: readonly LabelPreset[]) => `${access(member, presets)}, ${keyCount(member.keys)}`

/**
 * `--preset <name>` (Rule 01a11c09-ccc6-705c-96c6-9f4ba7a2ad58): the Workspace's preset of that
 * name at this moment, compared as preset names are (`presetNameKey`: NFC, trimmed, ignoring case); otherwise the
 * command fails naming the available presets. While a presets file broken on disk holds two
 * presets with one name, the first in file order is taken.
 */
function resolvePreset(name: string, presets: readonly LabelPreset[]): LabelPreset {
	const preset = presets.find(item => presetNameKey(item.name) === presetNameKey(name))
	if (preset) return preset
	throw new AccessError('access.preset_not_found', presets.length > 0
		? `No Access preset named ${JSON.stringify(name)}. The presets are ${presets.map(item => item.name).join(', ')}.`
		: `No Access preset named ${JSON.stringify(name)}: this Workspace has no presets. Give keys with --keys <k,...> or --all-keys.`)
}

/** A comma-separated key list (`--keys`, `--grant`, `--revoke`), each a permission key name. */
function keyListOption(raw: string): string[] {
	return normalizeKeys(raw.split(',').map(key => key.trim()).filter(key => key.length > 0))
}

/**
 * The note printed when a preset (Rule 01a11c74-26ef-7894-9b2c-2714f487aeb8) or `--all-keys`
 * (Clause 01a1144e-5660-7944-8946-079fe3065a47) gives an Agent its keys without the `humanOnly`
 * ones, naming the keys left out.
 */
function droppedKeysNote(source: string, keys: readonly string[], kind: MemberKind): string | undefined {
	const applied = keysOfPreset(kind, keys)
	const dropped = keys.filter(key => isCatalogKey(key) && !applied.includes(key))
	if (dropped.length === 0) return undefined
	return `  ${source} without ${dropped.join(', ')}: an Agent cannot hold humanOnly keys.`
}

/**
 * The notes printed after applying a preset: the keys it applied, the `humanOnly` keys an Agent did
 * not get, and the preset's keys this specdesk version does not know, which are never applied (owner
 * ruling of 2026-10-11 on PR #189).
 */
function presetNotes(preset: LabelPreset, kind: MemberKind): string[] {
	const unknown = preset.keys.filter(key => !isCatalogKey(key))
	const applied = keysOfPreset(kind, preset.keys)
	return [
		`  Keys from the ${preset.name} preset: ${applied.length > 0 ? applied.join(', ') : '(none)'}`,
		droppedKeysNote(`Applied the ${preset.name} preset`, preset.keys, kind),
		unknown.length > 0 ? `  The ${preset.name} preset holds ${unknown.join(', ')}, unknown to this specdesk version; ${unknown.length > 1 ? 'they were' : 'it was'} not applied.` : undefined,
	].filter((note): note is string => note !== undefined)
}

const when = (value: string | null) => value ? value.replace('T', ' ').slice(0, 16) : '-'

export async function runAccessCommand(options: AccessCommandOptions): Promise<number> {
	const out = options.stdout ?? writeStdoutLine
	const err = options.stderr ?? writeStderrLine
	const cwd = options.cwd ?? process.cwd()
	const env = options.env ?? process.env
	const now = options.now ?? (() => new Date())
	const schemaPolicy = options.schemaPolicy ?? PRODUCT_WORKSPACE_SCHEMA_POLICY
	const [command, sub, ...rest] = options.argv
	if (command !== undefined && Object.hasOwn(RETIRED_ACCESS_COMMANDS, command)) {
		err(`specdesk: ${RETIRED_ACCESS_COMMANDS[command]}`)
		return 2
	}
	try {
		if (!command || !(ACCESS_COMMANDS as readonly string[]).includes(command)) throw new UsageError(`Unknown access command ${JSON.stringify(command ?? '')}.`)
		const home = resolveSpecdeskHome(env)
		const spec = commandSpec(command, sub)
		if (!spec) throw new UsageError(`Unknown command: specdesk ${[command, sub].filter(Boolean).join(' ')}.`)
		const parsed = parse(rest, ['workspace', ...spec.values], spec.flags)
		const workspaceArg = parsed.values.get('workspace')
		if (spec.positionals >= 0 && parsed.positionals.length !== spec.positionals)
			throw new UsageError(`specdesk ${command} ${sub} takes ${spec.positionals === 0 ? 'no positional arguments' : `exactly ${spec.positionals} positional argument${spec.positionals > 1 ? 's' : ''}`}.`)
		const workspaceRoot = await requireWorkspace(workspaceArg, cwd, schemaPolicy)
		const context: Context = { home, workspaceRoot, parsed, out, err, now, cwd, env, schemaPolicy }
		return await spec.run(context)
	}
	catch (error) {
		if (error instanceof UsageError) {
			err(`specdesk: ${error.message}`)
			err(ACCESS_HELP)
			return 2
		}
		if (error instanceof AccessError) {
			err(`specdesk: ${error.message}`)
			return error.code === 'access.workspace_invalid' || error.code === 'access.home_inside_workspace' ? 2 : 1
		}
		// --account 讀平台設定、開平台資料庫（P0-05）。
		if (error instanceof PlatformConfigError || error instanceof DatabaseError) {
			err(`specdesk: ${error.message}`)
			return 2
		}
		if (error instanceof ProjectCheckUnavailableError) {
			err(`specdesk: ${error.message}`)
			return 2
		}
		if (error instanceof ProjectStateError) {
			err(`specdesk: ${error.message}`)
			return 1
		}
		if (error instanceof AccountError) {
			err(`specdesk: ${error.message}`)
			return 1
		}
		throw error
	}
}

type Context = Readonly<{
	home: string
	workspaceRoot: string
	parsed: Parsed
	out: (line: string) => void
	err: (line: string) => void
	now: () => Date
	cwd: string
	env: Readonly<Record<string, string | undefined>>
	schemaPolicy: WorkspaceSchemaPolicy
}>

type CommandSpec = Readonly<{
	positionals: number
	values: readonly string[]
	flags: readonly string[]
	run: (context: Context) => Promise<number>
}>

/**
 * The selected Workspace's real root: `--workspace <dir>` or the discovered Workspace
 * (`selectWorkspace`), after the shared entry check, before any lock, store or Workspace file is
 * touched. A directory without a manifest is refused, so a typo never creates a stray roster
 * (Clause 01a1144e-5632-75ed-baa5-03bb2d36de47).
 */
async function requireWorkspace(workspace: string | undefined, cwd: string, schemaPolicy: WorkspaceSchemaPolicy): Promise<string> {
	const selection = selectWorkspace({ ...(workspace === undefined ? {} : { workspace }), cwd }, schemaPolicy)
	if (!selection.ok) {
		if (selection.reason === 'not_found' || selection.reason === 'not_a_directory')
			throw new AccessError('access.workspace_invalid', `${resolve(cwd, workspace ?? '.')} is not an initialized specdesk Workspace (no ${WORKSPACE_LAYOUT.manifestPath}). Run specdesk init first.`)
		throw new AccessError('access.workspace_invalid', selection.message)
	}
	const manifestPath = selection.layout.manifestPath
	try {
		await stat(resolveWorkspacePath(selection.root, manifestPath))
	}
	catch {
		throw new AccessError('access.workspace_invalid', `${selection.root} is not an initialized specdesk Workspace (no ${manifestPath}). Run specdesk init first.`)
	}
	return workspaceRealRoot(selection.root)
}

async function openStore(context: Context, create: boolean): Promise<AccessStore | undefined> {
	return AccessStore.open({ workspaceRoot: context.workspaceRoot, home: context.home, create })
}

async function requireStore(context: Context): Promise<AccessStore> {
	return (await openStore(context, true))!
}

function header(context: Context, file: AccessFile): void {
	context.out(`Roster ${file.hint} for ${file.workspaceRoot}`)
}

function parseExpiryDays(raw: string | undefined): number | null | undefined {
	if (raw === undefined) return undefined
	if (raw === 'never') return null
	if (!/^\d+$/u.test(raw)) throw new UsageError('--expires takes a whole number of days or never.')
	return Number(raw)
}

/**
 * `--account <username>` 對應的平台帳號 ID（P0-05）：讀平台設定、開平台資料庫查帳號。在名冊寫入之前查，
 * 所以帳號不存在時名冊不變。
 */
/**
 * 名冊的改變在 Workspace 登記成的過渡期專案（P0-06）的狀態下開不開放（29 §8、D197）：封存中的專案不能新增名冊
 * 成員、給 key、發 token（`grow`），可以移除成員、拿掉 key、撤銷 token（`reduce`）；刪除進行中的專案只能縮減。
 * 只讀平台資料庫（D193）。縮減存取不必讀資料庫，什麼設定都不需要。
 *
 * 增加存取時一定要讀到伺服器用的那個平台資料庫（fail closed）：
 * - 伺服器已經用這個資料目錄開過這個 Workspace 的專案（`projects/<id>/` 存在）時，讀不到平台設定、平台資料庫不存在，
 *   或資料庫裡沒有這個專案，都拒絕，請操作者帶伺服器的 `SPECDESK_*` 設定（例如 PostgreSQL 的 `SPECDESK_DATABASE_URL`）。
 *   否則 shell 裡少了資料庫的設定，就會在封存中的專案發 token。
 * - 伺服器從來沒有用這個資料目錄開過這個專案時，不會有登記過的專案：有平台資料庫就照樣檢查，沒有就不擋（伺服器第一次
 *   啟動之前也能準備名冊）。
 */
async function assertRosterChangeAllowed(context: Context, change: 'grow' | 'reduce'): Promise<void> {
	if (change === 'reduce') return
	const projectId = transitionalProjectId(context.workspaceRoot)
	const served = existsSync(projectDataLayout(context.home, projectId).root)
	const configured = context.env.SPECDESK_DATABASE_URL !== undefined || context.env.SPECDESK_DATABASE_URL_FILE !== undefined
	if (!served && !configured && !existsSync(join(context.home, DEFAULT_SQLITE_FILE_NAME))) return
	const unavailable = (reason: string) => new ProjectCheckUnavailableError(`A specdesk server serves this Workspace as the project ${projectId} from ${context.home}, so adding roster members, keys or tokens first checks the project's state in the platform database, and ${reason}. Run the command with the server's SPECDESK_* configuration (SPECDESK_SECRET_KEY and, for PostgreSQL, SPECDESK_DATABASE_URL). Removing members and revoking keys or tokens need no database.`)
	let state: Awaited<ReturnType<ProjectService['projectState']>>
	try {
		state = await withPlatformProjects(context.env, ({ projects }) => projects.projectState(projectId), { readOnly: { empty: () => undefined } })
	}
	catch (error) {
		if (served && (error instanceof PlatformConfigError || error instanceof DatabaseError)) throw unavailable(`that database could not be read: ${error.message}`)
		throw error
	}
	if (!state) {
		if (served) throw unavailable('the platform database this command reached has no such project')
		return
	}
	const refusal = state.deleted
		? { code: 'project.not_found' as const, operation: 'project.admin' as const, message: 'The project of this Workspace is being deleted, so its roster takes no new members, keys or tokens.' }
		: projectRefusal(state, 'project.admin')
	if (refusal) throw new ProjectStateError(refusal)
}

/** 增加名冊存取時讀不到伺服器的平台資料庫（fail closed）。 */
class ProjectCheckUnavailableError extends Error {}

async function resolveAccountOption(context: Context, username: string): Promise<Readonly<{ id: string; username: string }>> {
	return withPlatformAccounts(context.env, async (accounts) => {
		try {
			const account = await accounts.findByUsername(username)
			return { id: account.id, username: account.username }
		}
		catch (error) {
			if (error instanceof AccountError && error.code === 'account.not_found') throw new AccessError('access.account_not_found', error.message)
			throw error
		}
	}, {
		// 只查帳號：不建立資料庫、不套用 migration（D193）。
		readOnly: { empty: () => { throw new AccessError('access.account_not_found', `No platform account named ${JSON.stringify(username)}: there are no platform accounts yet. Create one with specdesk account create <username>.`) } },
	})
}

/** 名冊裡連結的平台帳號 ID 對應的帳號名稱（`member list`）；讀不到平台設定或資料庫時回傳 undefined。 */
async function linkedUsernames(context: Context, file: AccessFile): Promise<ReadonlyMap<string, string> | undefined> {
	const ids = file.members.flatMap(member => member.accountId === undefined ? [] : [member.accountId])
	if (ids.length === 0) return new Map()
	try {
		return await withPlatformAccounts(context.env, async accounts => new Map([...(await accounts.accountsById(ids)).values()].map(account => [account.id, account.username])), { readOnly: { empty: () => new Map<string, string>() } })
	}
	catch (error) {
		if (error instanceof PlatformConfigError || error instanceof DatabaseError) {
			context.err('specdesk: warning: could not read the platform accounts (set the same SPECDESK_* configuration as the server), so ACCOUNT shows account ids.')
			return undefined
		}
		throw error
	}
}

function commandSpec(command: string, sub: string | undefined): CommandSpec | undefined {
	switch (`${command} ${sub ?? ''}`) {
		case 'member add': return {
			positionals: 1, values: ['preset', 'keys', 'kind', 'account'], flags: ['all-keys'],
			async run(context) {
				const { values, flags } = context.parsed
				const presetName = values.get('preset')
				const keyList = values.get('keys')
				if ([presetName !== undefined, keyList !== undefined, flags.has('all-keys')].filter(Boolean).length !== 1)
					throw new UsageError('specdesk member add needs exactly one of --preset <name>, --keys <k,...> or --all-keys.')
				await assertRosterChangeAllowed(context, 'grow')
				const kind = values.get('kind') ?? 'human'
				// An invalid kind is refused by addMember; meanwhile it is treated as human, which drops no key.
				const memberKind = isMemberKind(kind) ? kind : 'human'
				// Resolved before the store is opened, so a refused preset or key list writes nothing.
				const presets = await workspacePresets(context)
				const preset = presetName !== undefined ? resolvePreset(presetName, presets) : undefined
				const keys = preset
					? keysOfPreset(memberKind, preset.keys)
					: flags.has('all-keys')
						// Clause 01a1144e-5660-7944-8946-079fe3065a47: every catalog key, without the humanOnly keys for an Agent.
						? keysOfPreset(memberKind, PERMISSION_KEYS)
						: keyListOption(keyList!)
				const accountName = values.get('account')
				const account = accountName === undefined ? undefined : await resolveAccountOption(context, accountName)
				const store = await requireStore(context)
				const member = await store.update(file => addMember(file, { nickname: context.parsed.positionals[0]!, keys, kind, ...(account ? { accountId: account.id } : {}) }, context.now()))
				context.out(`Added ${member.kind} member ${member.nickname} (${accessSummary(member, presets)}) to roster ${store.data.hint} for ${store.data.workspaceRoot}${account ? `, linked to the platform account ${account.username}` : ''}.`)
				const notes = preset
					? presetNotes(preset, member.kind)
					: [flags.has('all-keys') ? droppedKeysNote('Gave every catalog key', PERMISSION_KEYS, member.kind) : undefined].filter(note => note !== undefined)
				for (const note of notes) context.out(note)
				if (member.kind === 'agent') context.out(`  Next: specdesk token create --workspace ${store.data.workspaceRoot} --member ${member.nickname}`)
				else if (!account) context.out(`  Next: link a platform account so they can sign in: specdesk member set ${member.nickname} --account <username> --workspace ${store.data.workspaceRoot}`)
				return 0
			},
		}
		case 'member list': return {
			positionals: 0, values: [], flags: ['keys'],
			async run(context) {
				const store = await openStore(context, false)
				if (!store) {
					context.out(`No roster yet for ${context.workspaceRoot}. specdesk dev creates one on first start, or add a member with specdesk member add.`)
					return 0
				}
				const file = store.data
				header(context, file)
				if (file.members.length === 0) {
					context.out('  (no members)')
					return 0
				}
				// Clause 01a11c09-acaf-7fd0-a180-116c667961b4: the label in ACCESS, the key count in KEYS, or
				// with --keys the key set, last so a long set does not widen the other columns. A key unknown
				// to this specdesk version is kept but grants nothing (Rule 01a11c09-b7ec-786f-9723-eda32404d421).
				const keysCell = (keys: readonly string[]) => context.parsed.flags.has('keys')
					? keys.map(key => isCatalogKey(key) ? key : `${key} (unknown)`).join(', ') || '(none)'
					: String(keys.length)
				const presets = await workspacePresets(context)
				const members = summarizeMembers(file, context.now().getTime())
				const usernames = await linkedUsernames(context, file)
				const accountCell = (accountId: string | null) => accountId === null ? '-' : usernames?.get(accountId) ?? (usernames ? `(missing ${accountId})` : accountId)
				context.out(table([
					['NICKNAME', 'KIND', 'ACCESS', 'TOKENS', 'ACCOUNT', 'KEYS'],
					...members.map((member, index) => [member.nickname, member.kind, access(file.members[index]!, presets), String(member.activeTokens), accountCell(member.accountId), keysCell(file.members[index]!.keys)]),
				]).join('\n'))
				return 0
			},
		}
		case 'member set': return {
			positionals: 1, values: ['preset', 'grant', 'revoke', 'nickname', 'account'], flags: ['no-account'],
			async run(context) {
				const { values, flags } = context.parsed
				const presetName = values.get('preset')
				const grantList = values.get('grant')
				const revokeList = values.get('revoke')
				const nickname = values.get('nickname')
				const accountName = values.get('account')
				if (accountName !== undefined && flags.has('no-account')) throw new UsageError('Give --account <username> or --no-account, not both.')
				if (presetName === undefined && grantList === undefined && revokeList === undefined && nickname === undefined && accountName === undefined && !flags.has('no-account'))
					throw new UsageError('specdesk member set needs --preset <name>, --grant <k,...>, --revoke <k,...>, --nickname <new>, --account <username> and/or --no-account. The kind is immutable.')
				// 只拿掉 key 或解除帳號連結是縮減存取（D197）。
				await assertRosterChangeAllowed(context, presetName === undefined && grantList === undefined && nickname === undefined && accountName === undefined ? 'reduce' : 'grow')
				const account = accountName === undefined ? undefined : await resolveAccountOption(context, accountName)
				const link = account ? { accountId: account.id } : flags.has('no-account') ? { accountId: null } : {}
				const grant = grantList !== undefined ? keyListOption(grantList) : []
				const revoke = revokeList !== undefined ? keyListOption(revokeList) : []
				const both = grant.filter(key => revoke.includes(key))
				if (both.length > 0) throw new UsageError(`--grant and --revoke both name ${both.join(', ')}.`)
				const presets = await workspacePresets(context)
				const preset = presetName !== undefined ? resolvePreset(presetName, presets) : undefined
				const changesKeys = preset !== undefined || grantList !== undefined || revokeList !== undefined
				let notHeld: string[] = []
				let notGranted: string[] = []
				const store = await requireStore(context)
				// The keys are computed from the roster read under the store's lock, so a concurrent writer's change is not lost.
				const member = await store.update((file) => {
					const current = requireMember(file, context.parsed.positionals[0]!)
					if (!changesKeys) return setMember(file, current.nickname, { ...(nickname !== undefined ? { nickname } : {}), ...link })
					// A preset replaces the member's known keys with its own (Rule 01a11c09-b8c6-741e-b3b7-97f4840985c5)
					// and keeps the keys this version does not know (Rule 01a11c09-b7ec-786f-9723-eda32404d421; owner
					// ruling of 2026-10-11 on PR #189); --grant and --revoke then adjust it.
					const base = preset
						? [...keysOfPreset(current.kind, preset.keys), ...current.keys.filter(key => !isCatalogKey(key))]
						: current.keys
					const absent = revoke.filter(key => !base.includes(key))
					// A humanOnly key is never granted to an Agent, so revoking one changes nothing.
					notGranted = current.kind === 'agent' ? absent.filter(isHumanOnlyKey) : []
					notHeld = absent.filter(key => !notGranted.includes(key))
					const keys = [...base.filter(key => !revoke.includes(key)), ...grant]
					return setMember(file, current.nickname, { keys, ...(nickname !== undefined ? { nickname } : {}), ...link })
				})
				if (notHeld.length > 0) context.err(`specdesk: warning: ${member.nickname} did not hold ${notHeld.join(', ')}; nothing to revoke there.`)
				if (notGranted.length > 0)
					context.err(`specdesk: warning: ${notGranted.join(', ')} ${notGranted.length > 1 ? 'are humanOnly keys' : 'is a humanOnly key'}, not granted to an Agent such as ${member.nickname}; nothing to revoke there.`)
				const linked = account ? `, linked to the platform account ${account.username}` : flags.has('no-account') ? ', not linked to a platform account' : ''
				context.out(`Updated ${member.nickname}: ${member.kind}, ${accessSummary(member, presets)}${linked}.`)
				for (const note of preset ? presetNotes(preset, member.kind) : []) context.out(note)
				return 0
			},
		}
		case 'member remove': return {
			positionals: 1, values: [], flags: [],
			async run(context) {
				const store = await requireStore(context)
				const member = await store.update(file => removeMember(file, context.parsed.positionals[0]!))
				context.out(`Removed ${member.nickname} and its tokens. A running server drops its edit leases on its next request.`)
				return 0
			},
		}
		case 'token create': return {
			positionals: 0, values: ['member', 'label', 'expires'], flags: [],
			async run(context) {
				const nickname = context.parsed.values.get('member')
				if (!nickname) throw new UsageError('specdesk token create requires --member <nick>.')
				const expiresInDays = parseExpiryDays(context.parsed.values.get('expires'))
				await assertRosterChangeAllowed(context, 'grow')
				const store = await requireStore(context)
				const issued = await store.update(file => createToken(file, {
					nickname,
					...(context.parsed.values.has('label') ? { label: context.parsed.values.get('label') } : {}),
					...(expiresInDays !== undefined ? { expiresInDays } : {}),
				}, context.now()))
				const member = store.data.members.find(item => item.id === issued.entry.memberId)!
				context.out(`Created token ${issued.entry.id} for ${member.nickname} (${member.kind}, ${access(member, await workspacePresets(context))}; expires ${day(issued.entry.expiresAt)}).`)
				context.out(issued.credential)
				context.out('Store it in an environment variable such as SPECDESK_MCP_TOKEN, never commit it. It is shown only once.')
				return 0
			},
		}
		case 'token list': return {
			positionals: 0, values: ['member'], flags: ['all'],
			async run(context) {
				const store = await openStore(context, false)
				if (!store) {
					context.out(`No roster yet for ${context.workspaceRoot}.`)
					return 0
				}
				const file = store.data
				const filter = context.parsed.values.get('member')
				const member = filter ? findMemberByNickname(file, filter) : undefined
				if (filter && !member) throw new AccessError('access.member_not_found', `No member named ${JSON.stringify(filter)} in this Workspace's roster.`)
				const nowMs = context.now().getTime()
				const tokens = file.tokens.filter(token => (!member || token.memberId === member.id) && (context.parsed.flags.has('all') || isTokenActive(token, nowMs)))
				header(context, file)
				if (tokens.length === 0) {
					context.out('  (no tokens)')
					return 0
				}
				const nick = (id: string) => file.members.find(item => item.id === id)?.nickname ?? '(removed)'
				const state = (token: typeof tokens[number]) => token.revokedAt ? 'revoked' : isTokenActive(token, nowMs) ? 'active' : 'expired'
				context.out(table([
					['ID', 'MEMBER', 'LABEL', 'CREATED', 'EXPIRES', 'LAST USED', 'STATE'],
					...tokens.map(token => [token.id, nick(token.memberId), token.label || '-', day(token.createdAt), day(token.expiresAt), when(token.lastUsedAt), state(token)]),
				]).join('\n'))
				return 0
			},
		}
		case 'token revoke': return {
			positionals: 1, values: [], flags: [],
			async run(context) {
				const store = await requireStore(context)
				const token = await store.update(file => revokeToken(file, context.parsed.positionals[0]!, context.now()))
				context.out(`Revoked token ${token.id}. A running server refuses it on its next request.`)
				return 0
			},
		}
		case 'access copy': return {
			positionals: 0, values: ['from'], flags: ['replace'],
			async run(context) {
				const from = context.parsed.values.get('from')
				if (!from) throw new UsageError('specdesk access copy requires --from <old-dir>.')
				await assertRosterChangeAllowed(context, 'grow')
				const fromPath = resolve(context.cwd, from)
				// The old directory may already be gone; fall back to its nearest existing ancestor's real path.
				const sourceRoot = realFuturePath(fromPath)
				// The source gets the same entry check as the target.
				const sourceSelection = checkWorkspaceSelection(sourceRoot, context.schemaPolicy)
				if (!sourceSelection.ok) throw new AccessError('access.workspace_invalid', `The source ${sourceSelection.message}`)
				if (sourceRoot === context.workspaceRoot) throw new AccessError('access.roster_exists', 'The source and target are the same Workspace.')
				const source = await AccessStore.readRoster(context.home, sourceRoot)
				if (!source) throw new AccessError('access.roster_missing', `No roster recorded for ${sourceRoot} under ${context.home}.`)
				const replace = context.parsed.flags.has('replace')
				// Clause 01a1144e-56bd-7988-8d2a-87b23954ca49: every refusal is checked before the roster is written.
				assertHomeOutsideWorkspace(context.home, context.workspaceRoot)
				if (!replace && await rosterExists(context.home, context.workspaceRoot))
					throw new AccessError('access.roster_exists', `Workspace ${context.workspaceRoot} already has a roster. Pass --replace to discard it.`)
				// A replacement keeps the target's last human manager (owner ruling 2 of 2026-10-11).
				if (replace) await assertReplacementKeepsManager(context.home, context.workspaceRoot, source)
				const written = await writeNewRoster({
					workspaceRoot: context.workspaceRoot,
					home: context.home,
					replace,
					file: realRoot => copyRoster(source, { workspaceRoot: realRoot, hint: generateHint() }),
					onManagerCheckSkipped: reason => context.err(`specdesk: warning: the roster being replaced is damaged (${reason}); --replace repairs it without checking that a human member keeps members.manage.`),
				})
				context.out(`Copied ${source.members.length} member(s) and ${source.tokens.length} token(s) from roster ${source.hint} (${sourceRoot}) to roster ${written.file.hint} (${written.file.workspaceRoot}).`)
				context.out('Existing tokens keep working here, and members keep their platform account links.')
				context.out('This is a one-time copy: revoking a token in one roster does not revoke it in the other.')
				context.out(`Source roster: ${source.workspaceRoot} — delete it by hand when it is stale.`)
				return 0
			},
		}
		default: return undefined
	}
}
