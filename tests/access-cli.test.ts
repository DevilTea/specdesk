import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { HUMAN_ONLY_PERMISSION_KEYS, PERMISSION_KEYS } from '../src/application/access/keys'
import { createLeaseManager } from '../src/application/access/leases'
import { runAccessCommand } from '../src/cli/access'
import { currentBootTimeMs, resetBootIdForTests } from '../src/persistence/boot-staleness'
import { acquireDataDirectoryGuard, createInstanceHolder, INSTANCE_HOLDER_FILE } from '../src/platform/instance-guard'
import { runAccountCommand } from '../src/cli/accounts'
import { setMember, verifyCredential } from '../src/server/access/roster'
import { AccessService, agentAccessOption } from '../src/server/access/service'
import { AccessStore, accessStorePaths } from '../src/server/access/store'
import { presetKeys } from './support/access'
import { writeCurrentWorkspace } from './support/workspace-layout'

const CLI = join(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'specdesk.mjs')
const cleanup: string[] = []
afterEach(async () => {
	resetBootIdForTests()
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function setup() {
	const base = await realpath(await mkdtemp(join(tmpdir(), 'specdesk-access-cli-')))
	cleanup.push(base)
	const home = join(base, 'home')
	const workspace = join(base, 'design')
	await writeCurrentWorkspace(workspace)
	async function runWithEnv(env: Readonly<Record<string, string>>, ...argv: string[]) {
		const out: string[] = []
		const err: string[] = []
		const code = await runAccessCommand({ argv, env: { SPECDESK_HOME: home, ...env }, cwd: base, stdout: line => out.push(line), stderr: line => err.push(line) })
		return { code, out: out.join('\n'), err: err.join('\n') }
	}
	const run = (...argv: string[]) => runWithEnv({}, ...argv)
	return { base, home, workspace, run, runWithEnv }
}

async function initWorkspace(base: string, name: string): Promise<string> {
	const root = join(base, name, 'design')
	await writeCurrentWorkspace(root)
	return root
}

describe('specdesk access commands', () => {
	it('adds, lists, changes and removes members of one Workspace roster', async () => {
		const { workspace, run } = await setup()
		expect((await run('member', 'list', '--workspace', workspace)).out).toContain('No roster yet')
		expect(await run('member', 'add', 'deviltea', '--preset', 'Owner', '--workspace', workspace)).toMatchObject({ code: 0 })
		expect(await run('member', 'add', 'claude', '--kind', 'agent', '--preset', 'Editor', '--workspace', workspace)).toMatchObject({ code: 0, out: expect.stringContaining('specdesk token create') })
		const list = await run('member', 'list', '--workspace', workspace)
		expect(list.out).toMatch(/Roster [a-z2-7]{4} for /u)
		expect(list.out).toContain(workspace)
		expect(list.out).toMatch(/NICKNAME\s+KIND\s+ACCESS\s+TOKENS\s+ACCOUNT\s+KEYS/u)
		expect(list.out).toMatch(new RegExp(`claude\\s+agent\\s+Editor\\s+0\\s+-\\s+${presetKeys('editor', 'agent').length}$`, 'mu'))
		expect(await run('member', 'set', 'deviltea', '--preset', 'Editor', '--workspace', workspace)).toMatchObject({ code: 1, err: expect.stringContaining('last human holder of `members.manage`') })
		expect(await run('member', 'set', 'claude', '--nickname', 'claude-main', '--workspace', workspace)).toMatchObject({ code: 0 })
		expect(await run('member', 'set', 'claude-main', '--workspace', workspace)).toMatchObject({ code: 2 })
		expect(await run('member', 'remove', 'claude-main', '--workspace', workspace)).toMatchObject({ code: 0 })
		expect((await run('member', 'list', '--workspace', workspace)).out).not.toContain('claude')
	})

	it('creates a token once, lists it without the secret, and revokes it', async () => {
		const { workspace, home, run } = await setup()
		await run('member', 'add', 'claude', '--kind', 'agent', '--preset', 'Editor', '--workspace', workspace)
		const created = await run('token', 'create', '--member', 'claude', '--label', 'laptop', '--workspace', workspace)
		expect(created.code).toBe(0)
		const token = created.out.match(/specdesk_t_[a-z2-7]{4}_[a-z2-7]{10}_[a-z2-7]{52}/u)?.[0]
		expect(token).toBeDefined()
		expect(created.out).toContain('never commit it')
		const id = token!.split('_')[3]!
		const listed = await run('token', 'list', '--workspace', workspace)
		expect(listed.out).toContain(id)
		expect(listed.out).toContain('laptop')
		expect(listed.out).not.toContain(token!)
		const store = (await AccessStore.open({ workspaceRoot: workspace, home }))!
		expect(verifyCredential(store.data, token!, Date.now()).ok).toBe(true)
		// The LAN flag is gone (Discussion #174): every Token works on every accepted origin.
		expect(await run('token', 'create', '--member', 'claude', '--expires', 'never', '--lan', '--workspace', workspace)).toMatchObject({ code: 2, err: expect.stringContaining('Unknown option --lan.') })
		expect((await run('token', 'create', '--member', 'claude', '--expires', 'never', '--workspace', workspace)).out).not.toMatch(/LAN|loopback only/u)
		expect((await run('token', 'list', '--workspace', workspace)).out).not.toContain('LAN')
		expect(await run('token', 'create', '--member', 'claude', '--expires', 'soon', '--workspace', workspace)).toMatchObject({ code: 2 })
		expect(await run('token', 'revoke', id, '--workspace', workspace)).toMatchObject({ code: 0 })
		await store.refresh({ force: true })
		expect(verifyCredential(store.data, token!, Date.now()).ok).toBe(false)
		expect((await run('token', 'list', '--workspace', workspace)).out).not.toContain(id)
		expect((await run('token', 'list', '--all', '--workspace', workspace)).out).toMatch(new RegExp(`${id}.*revoked`, 'u'))
	})

	it('links a human member to a platform account with --account, refusing an Agent, a missing account and a second link (P0-05)', async () => {
		const { workspace, home, run, runWithEnv } = await setup()
		const platform = { SPECDESK_SECRET_KEY: process.env.SPECDESK_SECRET_KEY! }
		const account = async (...argv: string[]) => {
			const out: string[] = []
			const err: string[] = []
			const code = await runAccountCommand({ argv: ['account', ...argv], env: { SPECDESK_HOME: home, ...platform }, stdout: line => out.push(line), stderr: line => err.push(line) })
			return { code, out: out.join('\n'), err: err.join('\n') }
		}
		expect(await account('create', 'mei-account')).toMatchObject({ code: 0 })
		expect(await account('create', 'kai-account')).toMatchObject({ code: 0 })
		// 平台資料庫已經存在：增加名冊存取的指令要讀過渡期專案的狀態（P0-06），所以也要平台設定。
		await runWithEnv(platform, 'member', 'add', 'claude', '--kind', 'agent', '--preset', 'Editor', '--workspace', workspace)
		const added = await runWithEnv(platform, 'member', 'add', 'mei', '--preset', 'Reviewer', '--account', 'mei-account', '--workspace', workspace)
		expect(added).toMatchObject({ code: 0, out: expect.stringContaining('linked to the platform account mei-account') })
		expect(await runWithEnv(platform, 'member', 'set', 'claude', '--account', 'kai-account', '--workspace', workspace)).toMatchObject({ code: 1, err: expect.stringContaining('only human members are linked') })
		expect(await runWithEnv(platform, 'member', 'add', 'kai', '--preset', 'Viewer', '--account', 'mei-account', '--workspace', workspace)).toMatchObject({ code: 1, err: expect.stringContaining('already linked to mei') })
		expect(await runWithEnv(platform, 'member', 'add', 'kai', '--preset', 'Viewer', '--account', 'nobody', '--workspace', workspace)).toMatchObject({ code: 1, err: expect.stringContaining('No platform account named "nobody"') })
		// A refused link writes nothing.
		const store = (await AccessStore.open({ workspaceRoot: workspace, home }))!
		expect(store.data.members.map(member => member.nickname)).toEqual(['claude', 'mei'])
		// --account reads the platform configuration, so it needs SPECDESK_SECRET_KEY like the server.
		expect(await run('member', 'set', 'mei', '--account', 'kai-account', '--workspace', workspace)).toMatchObject({ code: 2, err: expect.stringContaining('SPECDESK_SECRET_KEY is not set') })
		const list = await runWithEnv(platform, 'member', 'list', '--workspace', workspace)
		expect(list.out).toMatch(/NICKNAME\s+KIND\s+ACCESS\s+TOKENS\s+ACCOUNT\s+KEYS/u)
		expect(list.out).toMatch(/mei\s+human\s+Reviewer\s+0\s+mei-account\s+/u)
		expect(list.out).toMatch(/claude\s+agent\s+Editor\s+0\s+-\s+/u)
		expect(await runWithEnv(platform, 'member', 'set', 'mei', '--no-account', '--workspace', workspace)).toMatchObject({ code: 0, out: expect.stringContaining('not linked to a platform account') })
		await store.refresh({ force: true })
		expect(store.data.members.find(member => member.nickname === 'mei')).not.toHaveProperty('accountId')
	})

	it('explains that specdesk invite and specdesk session were replaced by platform accounts', async () => {
		const { workspace, run } = await setup()
		expect(await run('invite', 'create', '--member', 'mei', '--workspace', workspace)).toMatchObject({ code: 2, err: expect.stringContaining('specdesk account create <username>') })
		expect(await run('session', 'list', '--workspace', workspace)).toMatchObject({ code: 2, err: expect.stringContaining('specdesk account deactivate <username>') })
	})

	/** `specdesk account` against this test's SPECDESK_HOME, with SPECDESK_SECRET_KEY and the given variables. */
	async function accountCommand(home: string, env: Readonly<Record<string, string>>, ...argv: string[]) {
		const out: string[] = []
		const err: string[] = []
		const code = await runAccountCommand({ argv: ['account', ...argv], env: { SPECDESK_HOME: home, SPECDESK_SECRET_KEY: process.env.SPECDESK_SECRET_KEY!, ...env }, stdout: line => out.push(line), stderr: line => err.push(line) })
		return { code, out: out.join('\n'), err: err.join('\n') }
	}
	const setupLinkOrigin = (output: string) => output.match(/(\S+)\/setup-password#specdesk_setup_/u)?.[1]

	it('names the loopback origin on the server\'s port when account create has no --origin', async () => {
		const { home } = await setup()
		let index = 0
		const create = async (env: Readonly<Record<string, string>> = {}, ...extra: string[]) => setupLinkOrigin((await accountCommand(home, env, 'create', `origin-${index++}`, ...extra)).out)
		expect(await create()).toBe('http://127.0.0.1:3000')
		// The port specdesk dev would use, as Nitro reads it.
		expect(await create({ PORT: '4555' })).toBe('http://127.0.0.1:4555')
		expect(await create({ PORT: '4555', NITRO_PORT: '4666' })).toBe('http://127.0.0.1:4666')
		// 執行中的伺服器把內部 origin 記在資料目錄的 instance.json（實例守衛，P0-08）；那個 port 優先。CLI 只讀那個
		// 檔案，不取得守衛（D193），所以守衛被持有時照樣執行。
		const guard = acquireDataDirectoryGuard({ dataDirectory: home, holder: createInstanceHolder({ dataDirectory: home }) })
		try {
			guard.annotate({ origin: 'http://[::1]:4777' })
			expect(await create({ PORT: '4555' })).toBe('http://[::1]:4777')
		}
		finally { guard.release() }
		// 正常釋放後沒有記錄，回到設定的 port。
		expect(await create({ PORT: '4555' })).toBe('http://127.0.0.1:4555')
		// SPECDESK_PUBLIC_URL, and an explicit --origin, win.
		expect(await create({ SPECDESK_PUBLIC_URL: 'https://specdesk-env.test' })).toBe('https://specdesk-env.test')
		expect(await create({}, '--origin', 'https://specdesk.corp.example')).toBe('https://specdesk.corp.example')
	})

	it('does not trust an instance.json from an earlier boot, even when its pid is alive again', async () => {
		const { home } = await setup()
		let index = 0
		const create = async () => setupLinkOrigin((await accountCommand(home, { PORT: '4555' }, 'create', `boot-${index++}`)).out)
		const bootId = '11111111-2222-4333-8444-555555555555'
		resetBootIdForTests({ read: async () => bootId })
		const record = (extra: Record<string, unknown>) => writeFile(join(home, INSTANCE_HOLDER_FILE), JSON.stringify({ instanceId: 'x', pid: process.pid, hostname: hostname(), startedAt: '2026-01-01T00:00:00.000Z', dataDirectory: home, origin: 'http://127.0.0.1:4888', ...extra }))
		await mkdir(home, { recursive: true })
		// 這次開機寫的、程序還在：採用。
		await record({ bootId })
		expect(await create()).toBe('http://127.0.0.1:4888')
		// 上一次開機寫的（開機識別不同），pid 剛好又是活的：不採用。
		await record({ bootId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' })
		expect(await create()).toBe('http://127.0.0.1:4555')
		// 沒有開機識別、修改時間在開機之前：不採用。
		resetBootIdForTests({ read: async () => undefined })
		await record({})
		const beforeBoot = new Date(currentBootTimeMs() - 60_000)
		await utimes(join(home, INSTANCE_HOLDER_FILE), beforeBoot, beforeBoot)
		expect(await create()).toBe('http://127.0.0.1:4555')
	})

	it('copies a roster to a new Workspace path once, keeping tokens and account links', async () => {
		const { base, workspace, home, run } = await setup()
		await run('member', 'add', 'deviltea', '--preset', 'Owner', '--workspace', workspace)
		await run('member', 'add', 'claude', '--kind', 'agent', '--preset', 'Editor', '--workspace', workspace)
		const accountId = randomUUID()
		await (await AccessStore.open({ workspaceRoot: workspace, home }))!.update(file => setMember(file, 'deviltea', { accountId }))
		const token = (await run('token', 'create', '--member', 'claude', '--workspace', workspace)).out.match(/specdesk_t_\S+/u)![0]
		const worktree = join(base, 'worktree', 'design')
		await writeCurrentWorkspace(worktree)
		// The target already has a roster (for example one specdesk dev bootstrapped): --replace is required.
		await run('member', 'add', 'someone', '--preset', 'Owner', '--workspace', worktree)
		expect(await run('access', 'copy', '--from', workspace, '--workspace', worktree)).toMatchObject({ code: 1, err: expect.stringContaining('--replace') })
		const copied = await run('access', 'copy', '--from', workspace, '--workspace', worktree, '--replace')
		expect(copied.code).toBe(0)
		expect(copied.out).toContain(`Source roster: ${workspace}`)
		const source = (await AccessStore.open({ workspaceRoot: workspace, home }))!
		const target = (await AccessStore.open({ workspaceRoot: worktree, home }))!
		expect(target.data.hint).not.toBe(source.data.hint)
		expect(target.data.workspaceRoot).toBe(worktree)
		expect(target.data.members.map(member => member.nickname)).toEqual(['deviltea', 'claude'])
		expect(target.data.members[0]).toMatchObject({ accountId })
		expect(target.data.invites).toEqual([])
		expect(target.data.sessions).toEqual([])
		expect(verifyCredential(target.data, token, Date.now())).toMatchObject({ ok: true, member: { nickname: 'claude' } })
		// One-time copy: a revoke in one roster does not reach the other.
		await run('token', 'revoke', token.split('_')[3]!, '--workspace', worktree)
		await source.refresh({ force: true })
		expect(verifyCredential(source.data, token, Date.now()).ok).toBe(true)
		// The old directory may already be gone.
		await rm(workspace, { recursive: true, force: true })
		const third = join(base, 'third')
		await writeCurrentWorkspace(third)
		expect(await run('access', 'copy', '--from', workspace, '--workspace', third)).toMatchObject({ code: 0 })
		expect(await run('access', 'copy', '--from', join(base, 'never-existed'), '--workspace', join(base, 'third'), '--replace')).toMatchObject({ code: 1, err: expect.stringContaining('No roster recorded') })
	})

	it('refuses a version 1 roster in specdesk member list and as an access copy source, leaving it unchanged (Clause 01a14917-7898, Scenario 01a14917-8c6c)', async () => {
		const { base, workspace, home, run } = await setup()
		await run('member', 'add', 'deviltea', '--preset', 'Owner', '--workspace', workspace)
		const paths = accessStorePaths(home, workspace)
		const current = JSON.parse(await readFile(paths.file, 'utf8')) as { members: { id: string; nickname: string; createdAt: string }[] }
		const owner = current.members[0]!
		const legacy = {
			...current,
			version: 1,
			members: [
				{ id: owner.id, nickname: 'deviltea', kind: 'human', role: 'owner', createdAt: owner.createdAt },
				{ id: randomUUID(), nickname: 'claude', kind: 'agent', role: 'editor', createdAt: owner.createdAt },
			],
		}
		const legacyText = `${JSON.stringify(legacy, null, 2)}\n`
		await writeFile(paths.file, legacyText)
		const refusal = `The access store ${paths.file} is invalid: it is roster version 1, and this specdesk reads only roster version 2.`
		expect(await run('member', 'list', '--workspace', workspace)).toMatchObject({ code: 1, err: expect.stringContaining(refusal) })
		const target = await initWorkspace(base, 'moved')
		expect(await run('access', 'copy', '--from', workspace, '--workspace', target)).toMatchObject({ code: 1, err: expect.stringContaining(refusal) })
		expect(await lstat(accessStorePaths(home, target).file).catch(() => undefined)).toBeUndefined()
		expect(await readFile(paths.file, 'utf8')).toBe(legacyText)
		expect(await readdir(paths.dir)).not.toContain('access.v1.json')
	})

	it('refuses an access copy --replace that would drop the target\'s last human manager, before copying anything', async () => {
		const { base, workspace, home, run } = await setup()
		await run('member', 'add', 'claude', '--kind', 'agent', '--preset', 'Editor', '--workspace', workspace)
		const target = await initWorkspace(base, 'moved')
		await run('member', 'add', 'deviltea', '--preset', 'Owner', '--workspace', target)
		const rosterBefore = await readFile(accessStorePaths(home, target).file, 'utf8')
		expect(await run('access', 'copy', '--from', workspace, '--workspace', target, '--replace')).toMatchObject({ code: 1, err: expect.stringContaining('deviltea is the last human holder of `members.manage`') })
		expect(await readFile(accessStorePaths(home, target).file, 'utf8')).toBe(rosterBefore)
	})

	it('refuses to replace a version 1 roster, or one with `lan` or `listener`, and copies nothing (Clause 01a14917-7898)', async () => {
		const { base, workspace, home, run } = await setup()
		await run('member', 'add', 'deviltea', '--preset', 'Owner', '--workspace', workspace)
		const target = await initWorkspace(base, 'moved')
		await run('member', 'add', 'mei', '--preset', 'Owner', '--workspace', target)
		const targetFile = accessStorePaths(home, target).file
		const current = JSON.parse(await readFile(targetFile, 'utf8')) as Record<string, unknown> & { members: { id: string }[] }
		const memberId = current.members[0]!.id
		const at = new Date().toISOString()
		for (const [name, refused, detail] of [
			['a version 1 roster', { ...current, version: 1 }, 'it is roster version 1, and this specdesk reads only roster version 2'],
			['a Token with lan', { ...current, tokens: [{ id: 'tok_abcdefghijkl', memberId, label: 'old', hash: `sha256:${'0'.repeat(64)}`, createdAt: at, expiresAt: null, lastUsedAt: null, revokedAt: null, lan: true }] }, 'carries `lan`'],
		] as const) {
			const text = `${JSON.stringify(refused, null, 2)}\n`
			await writeFile(targetFile, text)
			const result = await run('access', 'copy', '--from', workspace, '--workspace', target, '--replace')
			expect(result, name).toMatchObject({ code: 1, err: expect.stringContaining(`The roster ${targetFile} is refused: `) })
			expect(result.err, name).toContain(detail)
			expect(result.err, name).not.toContain('warning')
			expect(await readFile(targetFile, 'utf8'), name).toBe(text)
		}
	})

	it('refuses to replace a roster written by a newer specdesk, and replaces a damaged one with a warning (owner ruling of 2026-10-11)', async () => {
		const { base, workspace, home, run } = await setup()
		await run('member', 'add', 'deviltea', '--preset', 'Owner', '--workspace', workspace)
		const target = await initWorkspace(base, 'moved')
		await run('member', 'add', 'mei', '--preset', 'Owner', '--workspace', target)
		const targetFile = accessStorePaths(home, target).file
		const newer = JSON.stringify({ ...JSON.parse(await readFile(targetFile, 'utf8')), version: 3 })
		await writeFile(targetFile, newer)
		expect(await run('access', 'copy', '--from', workspace, '--workspace', target, '--replace')).toMatchObject({ code: 1, err: expect.stringContaining('written by a newer specdesk; this specdesk will not replace it. Run specdesk access copy with that newer specdesk.') })
		expect(await readFile(targetFile, 'utf8')).toBe(newer)

		await writeFile(targetFile, '{ damaged')
		const repaired = await run('access', 'copy', '--from', workspace, '--workspace', target, '--replace')
		expect(repaired).toMatchObject({ code: 0, err: expect.stringContaining(`specdesk: warning: the roster being replaced is damaged (${targetFile} is not valid JSON); --replace repairs it without checking that a human member keeps members.manage.`) })
		expect(JSON.parse(await readFile(targetFile, 'utf8')).members).toMatchObject([{ nickname: 'deviltea' }])
	})

	it('refuses an uninitialized Workspace, a missing --workspace and a SPECDESK_HOME inside the Workspace', async () => {
		const { base, workspace, run } = await setup()
		expect(await run('member', 'list', '--workspace', join(base, 'typo'))).toMatchObject({ code: 2, err: expect.stringContaining('not an initialized specdesk Workspace') })
		// Without --workspace nothing is discovered from a directory outside every Workspace.
		expect(await run('member', 'list')).toMatchObject({ code: 2, err: expect.stringContaining('No specdesk Workspace found') })
		expect(await run('member', 'frobnicate', '--workspace', workspace)).toMatchObject({ code: 2 })
		const out: string[] = []
		const inside = await runAccessCommand({ argv: ['member', 'add', 'x', '--preset', 'Owner', '--workspace', workspace], env: { SPECDESK_HOME: join(workspace, 'home') }, stdout: () => {}, stderr: line => out.push(line) })
		expect(inside).toBe(2)
		expect(out.join('\n')).toContain('resolves inside the Workspace')
	})

	it('dispatches the access commands from the installed CLI and lists them in --help', async () => {
		const { home, workspace } = await setup()
		const result = spawnSync(process.execPath, [CLI, 'member', 'add', 'mei', '--preset', 'Viewer', '--workspace', workspace], { encoding: 'utf8', env: { ...process.env, SPECDESK_HOME: home } })
		expect(result.status).toBe(0)
		expect(result.stdout).toContain('Added human member mei (Viewer, 2 keys)')
		const help = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' }).stdout
		for (const command of ['member add', '--preset <name>', '--all-keys', '--grant <k,...>', '--account <username>', 'member list [--keys]', 'token create', 'access copy', 'account create <username> [--admin]', 'account setup-link <username>'])
			expect(help).toContain(command)
		expect(help).toMatch(/Copy members and tokens from another Workspace path,\s+once/u)
		expect(help).not.toContain('--lan')
		// 名冊的 member 指令沒有 --role（Clause 01a1144e-5660）；專案成員的指令（P0-06）才用職責。
		const memberLines = help.split('\n').filter(item => /^\s+member (?:add|set) <nick>/u.test(item))
		expect(memberLines).toHaveLength(2)
		for (const line of memberLines) expect(line).not.toContain('--role')
	}, 30_000)
})

describe('specdesk member on permission keys and Access presets (issue #142)', () => {
	async function storedMembers(home: string, workspace: string) {
		const store = (await AccessStore.open({ workspaceRoot: workspace, home, create: false }))!
		return store.data.members
	}

	it('refuses --role as an unknown option, and needs exactly one of --preset, --keys and --all-keys (Clauses 01a1144e-5660, 01a11c09-acaf)', async () => {
		const { home, workspace, run } = await setup()
		for (const argv of [['member', 'add', 'mei', '--role', 'editor'], ['member', 'set', 'mei', '--role', 'editor'], ['member', 'add', 'mei', '--role'], ['member', 'add', 'mei', '--role=editor'], ['member', 'set', 'mei', '--role=owner']]) {
			const refused = await run(...argv, '--workspace', workspace)
			expect(refused).toMatchObject({ code: 2, err: expect.stringContaining(`Unknown option ${argv[3]}.`) })
			expect(refused.err).toContain('member add <nick>')
			expect(refused.err).not.toContain('--role was removed')
		}
		expect(await run('member', 'add', 'mei', '--workspace', workspace)).toMatchObject({ code: 2, err: expect.stringContaining('exactly one of --preset <name>, --keys <k,...> or --all-keys') })
		expect(await run('member', 'add', 'mei', '--preset', 'Viewer', '--all-keys', '--workspace', workspace)).toMatchObject({ code: 2 })
		expect(await run('member', 'add', 'mei', '--preset', 'Viewer', '--keys', 'workspace.read', '--workspace', workspace)).toMatchObject({ code: 2 })
		// Nothing was written, not even an empty roster.
		expect(await lstat(accessStorePaths(home, workspace).file).catch(() => undefined)).toBeUndefined()
	})

	it('resolves --preset by name, ignoring case, and names the available presets when none matches (Rules 01a11c09-ccc6, 01a11c09-cb79)', async () => {
		const { home, workspace, run } = await setup()
		const unknown = await run('member', 'add', 'mei', '--preset', 'Translator', '--workspace', workspace)
		expect(unknown).toMatchObject({ code: 1, err: expect.stringContaining('No Access preset named "Translator". The presets are Viewer, Reviewer, Editor, Owner.') })
		expect(await lstat(accessStorePaths(home, workspace).file).catch(() => undefined)).toBeUndefined()
		expect(await run('member', 'add', 'mei', '--preset', 'reviewer', '--workspace', workspace)).toMatchObject({ code: 0, out: expect.stringContaining('Added human member mei (Reviewer, 6 keys)') })
		// The preset's keys are copied; the member records no reference to the preset (Rule 01a11c09-b8c6).
		const [mei] = await storedMembers(home, workspace)
		expect(mei).toEqual({ id: expect.any(String), nickname: 'mei', kind: 'human', keys: presetKeys('reviewer'), createdAt: expect.any(String) })
		expect(await run('member', 'set', 'mei', '--preset', 'Nope', '--workspace', workspace)).toMatchObject({ code: 1, err: expect.stringContaining('The presets are Viewer, Reviewer, Editor, Owner.') })
	})

	it('applies a preset to an Agent without its humanOnly keys, through add and set (Rule 01a11c74-26ef)', async () => {
		const { home, workspace, run } = await setup()
		const added = await run('member', 'add', 'claude', '--kind', 'agent', '--preset', 'Owner', '--workspace', workspace)
		expect(added.code).toBe(0)
		expect(added.out).toContain(`Applied the Owner preset without ${HUMAN_ONLY_PERMISSION_KEYS.filter(key => presetKeys('owner').includes(key)).join(', ')}: an Agent cannot hold humanOnly keys.`)
		// The Owner keys an Agent can hold are the Editor keys an Agent can hold, so the label is Editor.
		expect(added.out).toContain(`Added agent member claude (Editor, ${presetKeys('editor', 'agent').length} keys)`)
		expect((await storedMembers(home, workspace))[0]!.keys).toEqual(presetKeys('owner', 'agent'))
		expect((await storedMembers(home, workspace))[0]!.keys.some(key => HUMAN_ONLY_PERMISSION_KEYS.includes(key as never))).toBe(false)
		const set = await run('member', 'set', 'claude', '--preset', 'Reviewer', '--workspace', workspace)
		expect(set).toMatchObject({ code: 0, out: expect.stringContaining('Applied the Reviewer preset without reviews.resolve') })
		expect((await storedMembers(home, workspace))[0]!.keys).toEqual(presetKeys('reviewer').filter(key => key !== 'reviews.resolve'))
		// A preset without humanOnly keys applies whole, without a note.
		expect((await run('member', 'set', 'claude', '--preset', 'Viewer', '--workspace', workspace)).out).not.toContain('Applied the')
	})

	it('takes explicit keys and --all-keys under the roster invariants (Clauses 01a11c09-a349, 01a128be-9a51)', async () => {
		const { home, workspace, run } = await setup()
		const root = await run('member', 'add', 'root', '--all-keys', '--workspace', workspace)
		expect(root).toMatchObject({ code: 0, out: expect.stringContaining(`(Owner, ${PERMISSION_KEYS.length} keys)`) })
		expect(root.out).not.toContain('without')
		// --all-keys names the humanOnly keys it leaves out for an Agent, as a preset does.
		const bot = await run('member', 'add', 'bot', '--kind', 'agent', '--all-keys', '--workspace', workspace)
		expect(bot).toMatchObject({ code: 0, out: expect.stringContaining(`Gave every catalog key without ${HUMAN_ONLY_PERMISSION_KEYS.join(', ')}: an Agent cannot hold humanOnly keys.`) })
		expect((await storedMembers(home, workspace)).map(member => member.keys)).toEqual([[...PERMISSION_KEYS], PERMISSION_KEYS.filter(key => !HUMAN_ONLY_PERMISSION_KEYS.includes(key))])
		const translator = await run('member', 'add', 'lin', '--keys', ' locales.write , workspace.read,reviews.write', '--workspace', workspace)
		expect(translator).toMatchObject({ code: 0, out: expect.stringContaining('Added human member lin (Custom, 3 keys)') })
		expect((await storedMembers(home, workspace))[2]!.keys).toEqual(['workspace.read', 'reviews.write', 'locales.write'])
		expect(await run('member', 'add', 'x1', '--keys', 'views.write', '--workspace', workspace)).toMatchObject({ code: 1, err: expect.stringContaining('`views.write` requires `workspace.read`') })
		expect(await run('member', 'add', 'x2', '--kind', 'agent', '--keys', 'workspace.read,members.manage', '--workspace', workspace)).toMatchObject({ code: 1, err: expect.stringContaining('is an Agent and cannot hold `members.manage`') })
		// A key outside this version's catalog is refused on input (owner ruling 1 of 2026-10-11).
		expect(await run('member', 'add', 'x3', '--keys', 'workspace.read,widgets.paint', '--workspace', workspace)).toMatchObject({ code: 1, err: expect.stringContaining('`widgets.paint` is not a permission key of this specdesk version') })
		expect(await run('member', 'add', 'x4', '--keys', 'Views', '--workspace', workspace)).toMatchObject({ code: 1, err: expect.stringContaining('is not a permission key name') })
		expect((await storedMembers(home, workspace)).map(member => member.nickname)).toEqual(['root', 'bot', 'lin'])
	})

	it('grants and revokes keys with member set, keeping the invariants (Rules 01a11c09-b932, 01a11485-ea91)', async () => {
		const { home, workspace, run } = await setup()
		await run('member', 'add', 'deviltea', '--preset', 'Owner', '--workspace', workspace)
		await run('member', 'add', 'mei', '--preset', 'Viewer', '--workspace', workspace)
		await run('member', 'add', 'claude', '--kind', 'agent', '--preset', 'Editor', '--workspace', workspace)
		// A host user restores a manager with --grant (Rule 01a11c09-b932).
		expect(await run('member', 'set', 'mei', '--grant', 'members.manage', '--workspace', workspace)).toMatchObject({ code: 0, out: expect.stringContaining('Updated mei: human, Custom, 3 keys.') })
		expect(await run('member', 'set', 'deviltea', '--revoke', 'members.manage', '--workspace', workspace)).toMatchObject({ code: 0 })
		expect(await run('member', 'set', 'mei', '--revoke', 'members.manage', '--workspace', workspace)).toMatchObject({ code: 1, err: expect.stringContaining('last human holder of `members.manage`') })
		expect(await run('member', 'set', 'claude', '--grant', 'reviews.resolve', '--workspace', workspace)).toMatchObject({ code: 1, err: expect.stringContaining('humanOnly') })
		expect(await run('member', 'set', 'claude', '--revoke', 'reviews.write', '--workspace', workspace)).toMatchObject({ code: 1, err: expect.stringContaining('`reviews.submit` requires `reviews.write`') })
		expect(await run('member', 'set', 'claude', '--grant', 'widgets.paint', '--workspace', workspace)).toMatchObject({ code: 1, err: expect.stringContaining('`widgets.paint` is not a permission key of this specdesk version') })
		expect(await run('member', 'set', 'claude', '--grant', 'views.write', '--revoke', 'views.write', '--workspace', workspace)).toMatchObject({ code: 2, err: expect.stringContaining('--grant and --revoke both name views.write') })
		// A preset, then an adjustment, in one write; a revoke of a key not held only warns.
		const adjusted = await run('member', 'set', 'claude', '--preset', 'Reviewer', '--grant', 'locales.write', '--revoke', 'reviews.promote,flows.write', '--nickname', 'claude-l10n', '--workspace', workspace)
		expect(adjusted).toMatchObject({ code: 0, err: 'specdesk: warning: claude-l10n did not hold flows.write; nothing to revoke there.' })
		expect((await storedMembers(home, workspace))[2]).toMatchObject({ nickname: 'claude-l10n', keys: ['workspace.read', 'product-kit.source.read', 'reviews.write', 'reviews.submit', 'locales.write'] })
	})

	it('applies a service key edit to the roster read under the lock, keeping a CLI change it has not refreshed', async () => {
		const { home, workspace, run } = await setup()
		expect(await run('member', 'add', 'deviltea', '--preset', 'Owner', '--workspace', workspace)).toMatchObject({ code: 0 })
		expect(await run('member', 'add', 'mei', '--preset', 'Editor', '--workspace', workspace)).toMatchObject({ code: 0 })
		const store = (await AccessStore.open({ workspaceRoot: workspace, home }))!
		const service = new AccessService({ store, leases: createLeaseManager() })
		const mei = store.data.members.find(member => member.nickname === 'mei')!
		expect(mei.keys).toEqual(expect.arrayContaining(['views.write', 'flows.write']))

		// The CLI revokes views.write; the service does not refresh, so its snapshot still holds it.
		expect(await run('member', 'set', 'mei', '--revoke', 'views.write', '--workspace', workspace)).toMatchObject({ code: 0 })
		expect(store.data.members.find(member => member.id === mei.id)!.keys).toContain('views.write')

		const expected = presetKeys('editor').filter(key => key !== 'views.write' && key !== 'flows.write')
		expect((await service.setMember(mei.id, { revoke: ['flows.write'] })).keys).toEqual(expected)
		expect((await storedMembers(home, workspace)).find(member => member.nickname === 'mei')).toMatchObject({ keys: expected })
	})

	it('keeps a stored key unknown to this version through grants and shows it in member list --keys (Rule 01a11c09-b7ec)', async () => {
		const { home, workspace, run } = await setup()
		await run('member', 'add', 'deviltea', '--preset', 'Owner', '--workspace', workspace)
		await run('member', 'add', 'mei', '--preset', 'Viewer', '--workspace', workspace)
		// A newer specdesk stored a key this version does not know (written by hand: this version refuses to give it).
		const rosterFile = accessStorePaths(home, workspace).file
		const roster = JSON.parse(await readFile(rosterFile, 'utf8')) as { members: { nickname: string; keys: string[] }[] }
		roster.members.find(member => member.nickname === 'mei')!.keys.push('future.capability')
		await writeFile(rosterFile, `${JSON.stringify(roster, null, 2)}\n`)
		expect(await run('member', 'set', 'mei', '--grant', 'reviews.write,future.capability', '--workspace', workspace)).toMatchObject({ code: 0, out: expect.stringContaining('Updated mei: human, Custom, 4 keys.') })
		expect((await storedMembers(home, workspace))[1]!.keys).toEqual([...presetKeys('viewer'), 'reviews.write', 'future.capability'])
		const list = await run('member', 'list', '--workspace', workspace)
		expect(list.out).toMatch(/deviltea\s+human\s+Owner\s+0\s+-\s+19$/mu)
		expect(list.out).toMatch(/mei\s+human\s+Custom\s+0\s+-\s+4$/mu)
		const full = await run('member', 'list', '--keys', '--workspace', workspace)
		expect(full.out).toMatch(/mei\s+human\s+Custom\s+0\s+-\s+workspace\.read, product-kit\.source\.read, reviews\.write, future\.capability \(unknown\)$/mu)
		expect(full.out).toMatch(new RegExp(`deviltea\\s+human\\s+Owner\\s+0\\s+-\\s+${PERMISSION_KEYS.join(', ').replaceAll('.', '\\.')}$`, 'mu'))
	})

	it('keeps a stored key unknown to this version when a preset is applied, so the label is Custom (owner ruling of 2026-10-11 on PR #189)', async () => {
		const { home, workspace, run } = await setup()
		await run('member', 'add', 'deviltea', '--preset', 'Owner', '--workspace', workspace)
		await run('member', 'add', 'mei', '--preset', 'Editor', '--workspace', workspace)
		const rosterFile = accessStorePaths(home, workspace).file
		const roster = JSON.parse(await readFile(rosterFile, 'utf8')) as { members: { nickname: string; keys: string[] }[] }
		roster.members.find(member => member.nickname === 'mei')!.keys.push('future.key')
		await writeFile(rosterFile, `${JSON.stringify(roster, null, 2)}\n`)
		// The preset replaces only the keys this version knows.
		expect(await run('member', 'set', 'mei', '--preset', 'Viewer', '--workspace', workspace)).toMatchObject({ code: 0, out: expect.stringContaining('Updated mei: human, Custom, 3 keys.') })
		expect((await storedMembers(home, workspace))[1]!.keys).toEqual([...presetKeys('viewer'), 'future.key'])
		expect((await run('member', 'list', '--workspace', workspace)).out).toMatch(/mei\s+human\s+Custom\s+0\s+-\s+3$/mu)
		// --grant and --revoke of known keys keep it too.
		expect(await run('member', 'set', 'mei', '--grant', 'reviews.write', '--revoke', 'product-kit.source.read', '--workspace', workspace)).toMatchObject({ code: 0 })
		expect((await storedMembers(home, workspace))[1]!.keys).toEqual(['workspace.read', 'reviews.write', 'future.key'])
	})

	it('applies the known keys of a presets file written before Discussion #491 P1 and grants nothing for the removed ones (known interim effect)', async () => {
		const { home, workspace, run } = await setup()
		// A Workspace that predates P1 still lists the four removed keys in its presets, as the dogfood Workspace does.
		const removed = ['history.read', 'history.restore', 'checkpoints.create', 'checkpoints.delete']
		const presets = { presets: [{ id: 'old-editor', name: 'Old editor', keys: ['workspace.read', 'history.read', 'reviews.write', 'history.restore', 'checkpoints.create', 'checkpoints.delete'] }] }
		await writeFile(join(workspace, 'access-presets.json'), `${JSON.stringify(presets, null, 2)}\n`)
		const added = await run('member', 'add', 'mei', '--preset', 'Old editor', '--workspace', workspace)
		expect(added.code).toBe(0)
		// The preset applies its known keys; the removed ones are named as not applied and grant nothing.
		expect(added.out + added.err).toContain(`The Old editor preset holds ${removed.join(', ')}, unknown to this specdesk version; they were not applied.`)
		expect((await storedMembers(home, workspace))[0]!.keys).toEqual(['workspace.read', 'reviews.write'])
		// A member made from it is labeled Custom, since no preset equals its keys.
		expect((await run('member', 'list', '--workspace', workspace)).out).toMatch(/mei\s+human\s+Custom\s+0\s+-\s+2$/mu)
	})

	it('says a humanOnly key revoked from an Agent was never granted to it, not that it was not held', async () => {
		const { workspace, run } = await setup()
		await run('member', 'add', 'claude', '--kind', 'agent', '--preset', 'Editor', '--workspace', workspace)
		const revoked = await run('member', 'set', 'claude', '--preset', 'Owner', '--revoke', 'members.manage,handoff.export', '--workspace', workspace)
		expect(revoked.code).toBe(0)
		expect(revoked.err).toBe('specdesk: warning: members.manage is a humanOnly key, not granted to an Agent such as claude; nothing to revoke there.')
		expect(revoked.out).not.toContain('did not hold')
		const notHeld = await run('member', 'set', 'claude', '--revoke', 'handoff.export,reviews.resolve', '--workspace', workspace)
		expect(notHeld.err).toBe([
			'specdesk: warning: claude did not hold handoff.export; nothing to revoke there.',
			'specdesk: warning: reviews.resolve is a humanOnly key, not granted to an Agent such as claude; nothing to revoke there.',
		].join('\n'))
	})

	it('prints a startup command for an Agent that works as printed (Rule 01a11c09-b9a6)', async () => {
		const { home, workspace, run } = await setup()
		const store = (await AccessStore.open({ workspaceRoot: workspace, home, create: true }))!
		const banner = await new AccessService({ store, leases: createLeaseManager() }).startupNotice()
		const command = banner!.find(line => line.includes('specdesk member add claude'))!.trim()
		expect(command).toBe(`specdesk member add claude --workspace ${workspace} --kind agent --preset Editor`)
		expect(await run(...command.split(' ').slice(1))).toMatchObject({ code: 0, out: expect.stringContaining('Added agent member claude (Editor,') })
		// A Workspace without presets gets --keys instead, which works too.
		const fallback = agentAccessOption([])
		expect(fallback).toBe(`--keys ${presetKeys('editor', 'agent').join(',')}`)
		expect(await run('member', 'add', 'claude-2', '--kind', 'agent', ...fallback.split(' '), '--workspace', workspace)).toMatchObject({ code: 0, out: expect.stringContaining('(Editor,') })
		expect(agentAccessOption([{ id: 'qa', name: 'QA team' }])).toBe('--preset \'QA team\'')
	})
})
