import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { listAudit } from '../src/platform/accounts/audit'
import { AccountService } from '../src/platform/accounts/service'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectError, ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { ProjectStateError } from '../src/platform/projects/state'
import { deleteProjectRepositoryRows, ProjectRepositoryStore, RepositoryError } from '../src/platform/repositories/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { projectDataLayout } from '../src/server/projects/layout'
import { createProjectLifecycle } from '../src/server/projects/lifecycle'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectSetup, IMPORTED_KEY_WARNING, type ProjectSetupOptions } from '../src/server/projects/setup'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, type BareRepository } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { startGitHttpServer, type GitHttpServer } from './support/git-http-server'
import { startSshServer, type SshServer } from './support/ssh-server'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P0-09）：
// - 23 §2：G0 的步驟（遠端和認證、綁定檢查、ls-remote 讀取驗證、暫時 ref 的寫入驗證、偵測預設分支並允許覆寫、空 repo
//   拒絕並提示先建立第一個 commit（D175）、clone 到資料目錄、檢查 Workspace）；G0 在 clone 成功時完成，沒有 Workspace
//   時進入「未初始化」（D181）。
// - 23 §7、D27、D119、D171：SSH 金鑰由服務產生（只顯示公鑰）或匯入（明確警告）、HTTPS token；加密存在資料庫；不使用
//   主機的 Git 憑證；認證不寫進 log。
// - 29 §7、D136：同一個 repo 不能同時被兩個未刪除的專案綁定，封存中的仍然算；刪除後可以重新綁定；刪除專案時刪掉它的
//   資料目錄和認證。
// - 29 §8：fetch 或 push 因為認證失敗時進入「認證失效」，專案管理者更新認證後回到原本的狀態；封存和認證失效時不做
//   定期 fetch〔推得：D119、D181〕。
// SQLite 和 PostgreSQL 跑同一份。

const WORKSPACE = async (workTree: string) => writeCurrentWorkspace(join(workTree, '.specdesk'))

describe.each(TEST_DATABASE_KINDS)('project G0 on %s', (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let keyring: SecretKeyring
	let base: string
	const cleanups: (() => Promise<void>)[] = []

	beforeAll(async () => {
		target = await createTestDatabase(kind)
		database = await target.open()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		keyring = SecretKeyring.fromKeys(randomBytes(32))
		accounts = new AccountService({ db: database.db, signer: keyring.sessions, policy: { passwordMinLength: 12, signInRateLimit: { maxAttempts: 10, windowSeconds: 60 } } })
		projects = new ProjectService({ db: database.db, policy: { projectCreators: 'admins' } })
		repositories = new ProjectRepositoryStore({ db: database.db, cipher: keyring.gitCredentials })
		base = await makeDirectoryOutsideGit('specdesk-g0-')
	})

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
	})

	afterAll(async () => {
		await target.dispose()
		await rm(base, { recursive: true, force: true })
	})

	async function account(admin = false): Promise<Extract<ProjectActor, { kind: 'account' }>> {
		const created = await accounts.createAccount({ username: `u-${randomBytes(4).toString('hex')}`, admin }, { kind: 'system' })
		return { kind: 'account', accountId: created.account.id }
	}

	async function remote(options: Parameters<typeof createBareRepository>[0] = {}): Promise<BareRepository> {
		const repository = await createBareRepository(options)
		cleanups.push(repository.dispose)
		return repository
	}

	/** 一個「設定中」的專案和它的專案管理，加上 G0 流程。 */
	async function project(options: Partial<Pick<ProjectSetupOptions, 'git' | 'onCredentialsRecovered'>> = {}) {
		const admin = await account()
		const slug = `g0-${randomBytes(4).toString('hex')}`
		const created = await projects.createProject({ name: slug, slug, assignments: [{ accountId: admin.accountId, templates: ['project-admin', 'project-settings'] }] }, { kind: 'cli', label: 'test' })
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const writeGate = createProjectWriteGate()
		const setup = createProjectSetup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: home, writeGate, ...options })
		return { id: created.project.id, slug, admin, home, setup, writeGate, layout: projectDataLayout(home, created.project.id) }
	}

	async function refusal(promise: Promise<unknown>): Promise<RepositoryError | ProjectError | ProjectStateError> {
		try {
			await promise
		}
		catch (error) {
			if (error instanceof RepositoryError || error instanceof ProjectError || error instanceof ProjectStateError) return error
			throw error
		}
		throw new Error('expected a refusal')
	}

	it('connects a local repository with a Workspace: verify detects the default branch, clone completes G0 as ready (D181)', async () => {
		const origin = await remote({ prepare: WORKSPACE, branch: 'trunk' })
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
		expect(await refusal(p.setup.verify(p.id, p.admin))).toMatchObject({ code: 'repository.no_credential' })
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		expect(await refusal(p.setup.complete(p.id, p.admin))).toMatchObject({ code: 'repository.not_verified' })
		const verified = await p.setup.verify(p.id, p.admin)
		expect(verified).toMatchObject({ defaultBranch: 'trunk', effectiveDefaultBranch: 'trunk', backupRefKind: 'ref', workspaceFound: true, warnings: [] })
		// 寫入測試的暫時 ref 已經刪掉。
		expect(git(origin.path, 'for-each-ref', '--format=%(refname)')).not.toContain('setup-check')
		const completed = await p.setup.complete(p.id, p.admin)
		expect(completed.project).toMatchObject({ phase: 'ready', states: ['ready'] })
		expect(completed.repository).toMatchObject({ remoteUrl: origin.url, workspacePath: '.specdesk', effectiveDefaultBranch: 'trunk' })
		expect(existsSync(join(p.layout.clone, '.specdesk', 'workspace.json'))).toBe(true)
		expect(git(p.layout.clone, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('trunk')
		// runtime 從資料庫找到主要 worktree（clone 和 Workspace 路徑）。
		const lookup = createDatabaseProjectLookup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home })
		expect(await lookup.find(p.id)).toEqual({ id: p.id, mainWorktree: { root: p.layout.clone, workspacePath: '.specdesk' } })
		expect(await refusal(p.setup.complete(p.id, p.admin))).toMatchObject({ code: 'repository.locked' })
		// 遠端和 Workspace 路徑 clone 之後不能改。
		expect(await refusal(p.setup.configure(p.id, { remoteUrl: (await remote({ prepare: WORKSPACE })).url }, p.admin))).toMatchObject({ code: 'repository.locked' })
		const events = (await listAudit(database.db, { scope: 'project', projectId: p.id })).map(event => event.action)
		expect(events).toEqual(expect.arrayContaining(['project.repository_configured', 'project.credential_set', 'project.repository_verified', 'project.state_changed']))
	})

	it('completes G0 as uninitialized when the default branch has no Workspace, and opens the clone in the runtime', async () => {
		const origin = await remote({ prepare: async workTree => writeFile(join(workTree, 'README.md'), '# spec\n') })
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.path, workspacePath: 'docs/spec' }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		expect((await p.setup.verify(p.id, p.admin)).workspaceFound).toBe(false)
		const completed = await p.setup.complete(p.id, p.admin)
		expect(completed.project).toMatchObject({ phase: 'uninitialized', states: ['uninitialized'] })
		const registry = createProjectRuntimeRegistry({ dataDirectory: p.home, serverInstanceId: 'server', lookup: createDatabaseProjectLookup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home }) })
		cleanups.push(() => registry.close())
		const context = await registry.open(p.id)
		expect(context.persistence.root).toBe(join(p.layout.clone, 'docs', 'spec'))
	})

	it('does not complete G0 for a Workspace this specdesk cannot open, and leaves no clone behind', async () => {
		const origin = await remote({ prepare: async (workTree) => {
			await mkdir(join(workTree, '.specdesk'))
			await writeFile(join(workTree, '.specdesk', 'workspace.json'), '{ "schemaVersion": 99 }\n')
		} })
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		await p.setup.verify(p.id, p.admin)
		const error = await refusal(p.setup.complete(p.id, p.admin))
		expect(error).toMatchObject({ code: 'repository.workspace_unsupported' })
		expect(error.message).toContain('workspace.schema_unsupported')
		expect((await projects.projectState(p.id))?.phase).toBe('setup')
		expect(existsSync(p.layout.clone)).toBe(false)
	})

	it('refuses an empty repository with guidance to create the first commit (D175)', async () => {
		const origin = await remote({ empty: true })
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		const error = await refusal(p.setup.verify(p.id, p.admin))
		expect(error).toMatchObject({ code: 'repository.empty' })
		expect(error.message).toContain('first commit')
		expect(error.message).toContain('README')
		expect((await projects.projectState(p.id))?.phase).toBe('setup')
	})

	it('uses the default branch override and refuses one that does not exist', async () => {
		const origin = await remote({ prepare: WORKSPACE })
		git(origin.workTree, 'switch', '-q', '-c', 'develop')
		await writeFile(join(origin.workTree, 'x.txt'), 'x\n')
		git(origin.workTree, 'add', '-A')
		git(origin.workTree, 'commit', '-q', '-m', 'develop')
		git(origin.workTree, 'push', '-q', 'origin', 'develop')
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.url, defaultBranchOverride: 'nope' }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		expect(await refusal(p.setup.verify(p.id, p.admin))).toMatchObject({ code: 'repository.invalid_branch' })
		await p.setup.configure(p.id, { defaultBranchOverride: 'develop' }, p.admin)
		expect(await p.setup.verify(p.id, p.admin)).toMatchObject({ defaultBranch: 'main', effectiveDefaultBranch: 'develop' })
		await p.setup.complete(p.id, p.admin)
		expect(git(p.layout.clone, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('develop')
	})

	it('refuses binding a repository another undeleted project holds, archived included, and allows it again after deletion (D136)', async () => {
		const origin = await remote({ prepare: WORKSPACE })
		const first = await project()
		await first.setup.configure(first.id, { remoteUrl: `file://${origin.path}/` }, first.admin)
		const second = await project()
		// 同一個 repo 的另一種寫法也算。
		expect(await refusal(second.setup.configure(second.id, { remoteUrl: origin.path }, second.admin))).toMatchObject({ code: 'repository.bound' })
		// 唯一限制本身也擋（例如兩個請求同時通過檢查）。
		const raced = await refusal(repositories.saveRepository(second.id, { remote: { url: origin.path, transport: 'file', local: true, normalized: (await repositories.repository(first.id))!.normalizedUrl } }, { kind: 'system' }))
		expect(raced).toMatchObject({ code: 'repository.bound' })

		const platformAdmin = await account(true)
		const lifecycle = createProjectLifecycle({ projects: async () => projects, registry: createProjectRuntimeRegistry({ dataDirectory: first.home, serverInstanceId: 's', lookup: { find: async () => undefined } }), dataDirectory: first.home, writeGate: first.writeGate, hooks: { deleteTables: [deleteProjectRepositoryRows] } })
		await lifecycle.archive(first.id, platformAdmin)
		expect(await refusal(second.setup.configure(second.id, { remoteUrl: origin.url }, second.admin))).toMatchObject({ code: 'repository.bound' })
		// 封存中的專案不能改 G0 設定（D197）。
		expect(await refusal(first.setup.configure(first.id, { workspacePath: 'x' }, first.admin))).toMatchObject({ code: 'project.archived' })
		await lifecycle.delete(first.id, { confirmName: first.slug }, platformAdmin)
		await second.setup.configure(second.id, { remoteUrl: origin.url }, second.admin)
		expect((await repositories.repository(second.id))?.remoteUrl).toBe(origin.url)
	})

	it('lets only project administrators set up G0; other members and non-members are refused', async () => {
		const p = await project()
		const outsider = await account()
		expect(await refusal(p.setup.configure(p.id, { remoteUrl: '/tmp/x.git' }, outsider))).toMatchObject({ code: 'project.not_found' })
		const member = await account()
		await projects.addMember(p.id, { accountId: member.accountId, roleIds: [] }, p.admin)
		expect(await refusal(p.setup.configure(p.id, { remoteUrl: '/tmp/x.git' }, member))).toMatchObject({ code: 'auth.scope_denied' })
		// 成員可以看設定（沒有機密）。
		expect((await p.setup.view(p.id, member)).repository).toBeNull()
	})

	it('generates an SSH key: the response and the database expose only the public key and fingerprint, the private key is sealed', async () => {
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: 'git@github.com:example/spec.git' }, p.admin)
		const { credential } = await p.setup.setCredential(p.id, { kind: 'ssh_generate' }, p.admin)
		expect(credential).toMatchObject({ kind: 'ssh_generated', publicKey: expect.stringMatching(/^ssh-ed25519 \S+ specdesk-g0-/u), fingerprint: expect.stringMatching(/^SHA256:/u) })
		const serialized = JSON.stringify([credential, await p.setup.view(p.id, p.admin)])
		expect(serialized).not.toContain('PRIVATE KEY')
		const row = await database.db.selectFrom('project_git_credentials').selectAll().where('project_id', '=', p.id).executeTakeFirstOrThrow()
		expect(row.sealed_secret).toMatch(/^v1\./u)
		expect(JSON.stringify(row)).not.toContain('PRIVATE KEY')
		const material = await repositories.credentialMaterial(p.id, (await repositories.repository(p.id))!)
		expect(material).toMatchObject({ kind: 'ssh', privateKey: expect.stringContaining('-----BEGIN OPENSSH PRIVATE KEY-----') })
		// 密文綁定專案 ID 和種類：搬到別的專案就解不開。
		const other = await project()
		await other.setup.configure(other.id, { remoteUrl: 'git@github.com:example/other.git' }, other.admin)
		await database.db.insertInto('project_git_credentials').values({ ...row, project_id: other.id }).execute()
		expect(await refusal(repositories.credentialMaterial(other.id, (await repositories.repository(other.id))!))).toMatchObject({ code: 'repository.credential_unreadable' })
		// SSH 遠端不接受 token，HTTPS 遠端不接受 SSH 金鑰。
		expect(await refusal(p.setup.setCredential(p.id, { kind: 'https_token', token: 'tok-1234567890' }, p.admin))).toMatchObject({ code: 'repository.credential_mismatch' })
	})

	it('imports a private key without a passphrase, with the D27 warning', async () => {
		const directory = join(base, `keys-${randomBytes(4).toString('hex')}`)
		await mkdir(directory)
		const { execFileSync } = await import('node:child_process')
		execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'imported', '-f', join(directory, 'id')])
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: 'ssh://git@gitlab.example.com/group/imported.git' }, p.admin)
		const result = await p.setup.setCredential(p.id, { kind: 'ssh_import', privateKey: await readFile(join(directory, 'id'), 'utf8') }, p.admin)
		expect(result.warning).toBe(IMPORTED_KEY_WARNING)
		expect(result.credential.publicKey?.split(' ').slice(0, 2)).toEqual((await readFile(join(directory, 'id.pub'), 'utf8')).trim().split(' ').slice(0, 2))
		expect(JSON.stringify(result)).not.toContain('PRIVATE KEY')
		expect(await refusal(p.setup.setCredential(p.id, { kind: 'ssh_import', privateKey: 'not a key' }, p.admin))).toMatchObject({ code: 'repository.invalid_credential' })
	})

	it('stores an HTTPS token encrypted at rest, never returns it, and keeps it out of the audit log', async () => {
		const token = `glpat-${randomBytes(16).toString('hex')}`
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: 'https://gitlab.example.com/group/token.git' }, p.admin)
		const { credential } = await p.setup.setCredential(p.id, { kind: 'https_token', token, expiresAt: '2099-01-31' }, p.admin)
		expect(credential).toMatchObject({ kind: 'https_token', username: 'oauth2', expiresAt: '2099-01-31T00:00:00.000Z', publicKey: null })
		expect(credential.fingerprint).toMatch(/^SHA256:/u)
		const row = await database.db.selectFrom('project_git_credentials').selectAll().where('project_id', '=', p.id).executeTakeFirstOrThrow()
		expect(JSON.stringify(row)).not.toContain(token)
		expect(JSON.stringify(await p.setup.view(p.id, p.admin))).not.toContain(token)
		expect(JSON.stringify(await listAudit(database.db, { scope: 'project', projectId: p.id }))).not.toContain(token)
		expect(await repositories.credentialMaterial(p.id, (await repositories.repository(p.id))!)).toEqual({ kind: 'https', username: 'oauth2', token })
		expect(await refusal(p.setup.setCredential(p.id, { kind: 'https_token', token, expiresAt: '2001-01-01' }, p.admin))).toMatchObject({ code: 'repository.invalid_credential' })
	})

	it('re-encrypts a credential sealed with a rotated-out key, and asks for a new one when the key is gone (29 §4, D187)', async () => {
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: 'https://gitlab.example.com/group/rotate.git' }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'https_token', token: 'tok-rotate-123456' }, p.admin)
		const before = (await database.db.selectFrom('project_git_credentials').select('sealed_secret').where('project_id', '=', p.id).executeTakeFirstOrThrow()).sealed_secret
		const oldMaster = randomBytes(32)
		const rotated = SecretKeyring.fromKeys(randomBytes(32), [oldMaster])
		// 用「舊」金鑰重新加密一次，模擬輪替之前存的認證。
		const plain = keyring.gitCredentials.decrypt(before!, `project-git-credential:${p.id}:https_token`).plaintext.toString('utf8')
		await database.db.updateTable('project_git_credentials').set({ sealed_secret: SecretKeyring.fromKeys(oldMaster).gitCredentials.encrypt(plain, `project-git-credential:${p.id}:https_token`) }).where('project_id', '=', p.id).execute()
		const afterRotation = new ProjectRepositoryStore({ db: database.db, cipher: rotated.gitCredentials })
		expect(await afterRotation.credentialMaterial(p.id, (await afterRotation.repository(p.id))!)).toMatchObject({ token: 'tok-rotate-123456' })
		const resealed = (await database.db.selectFrom('project_git_credentials').select('sealed_secret').where('project_id', '=', p.id).executeTakeFirstOrThrow()).sealed_secret!
		expect(resealed.split('.')[1]).toBe(rotated.currentKeyId)
		const lost = new ProjectRepositoryStore({ db: database.db, cipher: SecretKeyring.fromKeys(randomBytes(32)).gitCredentials })
		const error = await refusal(lost.credentialMaterial(p.id, (await lost.repository(p.id))!))
		expect(error).toMatchObject({ code: 'repository.credential_unreadable' })
		expect(error.message).toContain('SPECDESK_SECRET_KEY_PREVIOUS')
	})

	describe('over HTTPS with a token (local git http-backend)', () => {
		let server: GitHttpServer
		let origin: BareRepository
		const token = `ghp_${randomBytes(12).toString('hex')}`

		beforeAll(async () => {
			origin = await createBareRepository({ prepare: WORKSPACE })
			server = await startGitHttpServer(origin.path, { token })
		})

		afterAll(async () => {
			await server.close()
			await origin.dispose()
		})

		it('connects with the token only, never with the host\'s Git configuration or credential helpers (D171)', async () => {
			// 主機的 Git 設定：credential helper 會留下記號、insteadOf 會把遠端改到不存在的地方、環境變數注入設定。
			const host = join(base, `host-${randomBytes(4).toString('hex')}`)
			await mkdir(host, { recursive: true })
			const marker = join(host, 'helper-was-called')
			await writeFile(join(host, '.gitconfig'), `[credential]\n\thelper = "!f() { touch ${marker}; echo username=host; echo password=host-secret; }; f"\n[url "http://127.0.0.1:1/"]\n\tinsteadOf = http://127.0.0.1:\n[core]\n\tsshCommand = touch ${marker}\n`)
			const saved = { ...process.env }
			Object.assign(process.env, { HOME: host, GIT_CONFIG_GLOBAL: join(host, '.gitconfig'), XDG_CONFIG_HOME: host, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: 'X-Host-Injected: yes', GIT_ASKPASS: join(host, 'askpass'), SSH_AUTH_SOCK: join(host, 'agent.sock') })
			try {
				const p = await project({ git: { allowInsecureHttp: true } })
				await p.setup.configure(p.id, { remoteUrl: server.url }, p.admin)
				await p.setup.setCredential(p.id, { kind: 'https_token', token, username: 'x-access-token' }, p.admin)
				const requestsBefore = server.requests.length
				await p.setup.verify(p.id, p.admin)
				await p.setup.complete(p.id, p.admin)
				const used = server.requests.slice(requestsBefore).filter(request => request.password !== undefined)
				expect(used.length).toBeGreaterThan(0)
				expect(used.every(request => request.password === token && request.username === 'x-access-token')).toBe(true)
				expect(existsSync(marker)).toBe(false)
				// 寫進 clone 的設定沒有 token。
				expect(await readFile(join(p.layout.clone, '.git', 'config'), 'utf8')).not.toContain(token)
			}
			finally {
				for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
				Object.assign(process.env, saved)
			}
		})

		it('marks the credentials failed when a fetch fails authentication, stops fetching, and recovers after the administrator updates the credential (29 §8)', async () => {
			const recovered: string[] = []
			const p = await project({ git: { allowInsecureHttp: true }, onCredentialsRecovered: (id) => { recovered.push(id) } })
			const repoServer = await startGitHttpServer((await (async () => {
				const own = await remote({ prepare: WORKSPACE })
				return own.path
			})()), { token })
			cleanups.push(() => repoServer.close())
			await p.setup.configure(p.id, { remoteUrl: repoServer.url }, p.admin)
			await p.setup.setCredential(p.id, { kind: 'https_token', token }, p.admin)
			await p.setup.verify(p.id, p.admin)
			await p.setup.complete(p.id, p.admin)
			const fetched: string[] = []
			const fetcher = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, git: { allowInsecureHttp: true }, onFetched: (id) => { fetched.push(id) } })
			cleanups.push(() => fetcher.close())
			expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: true })

			// token 被撤銷（伺服器換了 token）。
			const logged: string[] = []
			const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')) })
			const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')) })
			const info = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')) })
			const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')) })
			try {
				const newToken = `ghp_${randomBytes(12).toString('hex')}`
				repoServer.setToken(newToken)
				expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'credentials_failed' })
				expect(await projects.projectState(p.id)).toMatchObject({ phase: 'ready', credentialsFailed: true })
				expect(fetcher.status(p.id)).toMatchObject({ ok: false, failure: 'auth' })
				// 認證失效時不做定期 fetch，也不會再送出請求。
				const requests = repoServer.requests.length
				await fetcher.runOnce()
				expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'not_fetchable' })
				expect(repoServer.requests.length).toBe(requests)
				expect(await repositories.fetchableProjectIds()).not.toContain(p.id)

				// 錯的 token 驗證不過，狀態不變；token 不出現在錯誤裡。
				await p.setup.setCredential(p.id, { kind: 'https_token', token: 'wrong-token-123456' }, p.admin)
				const failed = await refusal(p.setup.verify(p.id, p.admin))
				expect(failed).toMatchObject({ code: 'repository.read_failed', failure: 'auth' })
				expect(JSON.stringify({ message: failed.message, detail: (failed as RepositoryError).detail })).not.toMatch(/wrong-token-123456|ghp_/u)
				expect((await projects.projectState(p.id))?.credentialsFailed).toBe(true)

				// 專案管理者換上新的 token 並驗證：解除認證失效、恢復 fetch。
				await p.setup.setCredential(p.id, { kind: 'https_token', token: newToken }, p.admin)
				const outcome = await p.setup.verify(p.id, p.admin)
				expect(outcome.credentialsRecovered).toBe(true)
				expect(outcome.project).toMatchObject({ phase: 'ready', credentialsFailed: false, states: ['ready'] })
				expect(recovered).toEqual([p.id])
				expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: true })
				expect(fetched).toEqual([p.id, p.id])
				const states = (await listAudit(database.db, { scope: 'project', projectId: p.id })).filter(event => event.action === 'project.state_changed').map(event => event.details)
				expect(states).toEqual(expect.arrayContaining([{ from: ['ready'], to: ['credentials_failed'] }, { from: ['credentials_failed'], to: ['ready'] }]))
				// 沒有任何 log 帶 token。
				expect(logged.join('\n')).not.toMatch(new RegExp(`${token}|${newToken}|wrong-token-123456`, 'u'))
			}
			finally {
				warn.mockRestore()
				error.mockRestore()
				info.mockRestore()
				log.mockRestore()
			}
		})
	})

	it('does not fetch archived projects, waits for an in-flight fetch when archiving, and resumes after unarchiving', async () => {
		const origin = await remote({ prepare: WORKSPACE })
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		await p.setup.verify(p.id, p.admin)
		await p.setup.complete(p.id, p.admin)
		const fetcher = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home })
		cleanups.push(() => fetcher.close())
		const registry = createProjectRuntimeRegistry({ dataDirectory: p.home, serverInstanceId: 's', lookup: { find: async () => undefined } })
		const lifecycle = createProjectLifecycle({ projects: async () => projects, registry, dataDirectory: p.home, writeGate: p.writeGate, hooks: { stopFetch: id => fetcher.stopFetch(id), resumeFetch: id => fetcher.resumeFetch(id) } })

		// 遠端前進，fetch 之後 clone 的遠端追蹤分支跟上。
		await writeFile(join(origin.workTree, 'more.txt'), 'more\n')
		git(origin.workTree, 'add', '-A')
		git(origin.workTree, 'commit', '-q', '-m', 'more')
		git(origin.workTree, 'push', '-q', 'origin', 'main')
		await fetcher.runOnce()
		expect(git(p.layout.clone, 'rev-parse', 'origin/main').trim()).toBe(git(origin.workTree, 'rev-parse', 'HEAD').trim())

		await lifecycle.archive(p.id, p.admin)
		expect(await repositories.fetchableProjectIds()).not.toContain(p.id)
		expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'stopped' })
		await lifecycle.unarchive(p.id, p.admin)
		expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: true })
	})

	it('deleting a project removes its credentials, its repository binding and its clone (29 §7)', async () => {
		const origin = await remote({ prepare: WORKSPACE })
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		await p.setup.verify(p.id, p.admin)
		await p.setup.complete(p.id, p.admin)
		expect(existsSync(p.layout.clone)).toBe(true)
		const platformAdmin = await account(true)
		const registry = createProjectRuntimeRegistry({ dataDirectory: p.home, serverInstanceId: 's', lookup: createDatabaseProjectLookup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home }) })
		await registry.open(p.id)
		const lifecycle = createProjectLifecycle({ projects: async () => projects, registry, dataDirectory: p.home, writeGate: p.writeGate, hooks: { deleteTables: [deleteProjectRepositoryRows] } })
		await lifecycle.archive(p.id, platformAdmin)
		await lifecycle.delete(p.id, { confirmName: p.slug }, platformAdmin)
		expect(existsSync(p.layout.root)).toBe(false)
		expect(await database.db.selectFrom('project_git_credentials').selectAll().where('project_id', '=', p.id).execute()).toEqual([])
		expect(await database.db.selectFrom('project_repositories').selectAll().where('project_id', '=', p.id).execute()).toEqual([])
		await registry.close()
	})

	describe('over SSH with a generated key (local sshd)', async () => {
		const ssh: SshServer | undefined = await startSshServer()
		afterAll(async () => { await ssh?.close() })

		it.skipIf(ssh === undefined)('trusts only the configured host keys and authenticates with the generated key, never the host\'s SSH setup', async () => {
			const origin = await remote({ prepare: WORKSPACE })
			const p = await project()
			await p.setup.configure(p.id, { remoteUrl: ssh!.urlFor(origin.path) }, p.admin)
			const { credential } = await p.setup.setCredential(p.id, { kind: 'ssh_generate' }, p.admin)
			await ssh!.authorize(credential.publicKey!)
			// 沒有設定主機金鑰：不連線就拒絕（不自動信任第一次連線）。
			expect(await refusal(p.setup.verify(p.id, p.admin))).toMatchObject({ code: 'repository.read_failed', failure: 'host_key' })
			// 主機金鑰不符：ssh 拒絕。
			await p.setup.configure(p.id, { knownHosts: ssh!.wrongKnownHosts }, p.admin)
			expect(await refusal(p.setup.verify(p.id, p.admin))).toMatchObject({ code: 'repository.read_failed', failure: 'host_key' })
			// 主機的 ssh-agent 和 ~/.ssh/config 不會被用到：指到不存在的 agent、會留下記號的 ProxyCommand。
			const host = join(base, `ssh-host-${randomBytes(4).toString('hex')}`)
			await mkdir(join(host, '.ssh'), { recursive: true })
			const marker = join(host, 'proxy-was-used')
			await writeFile(join(host, '.ssh', 'config'), `Host *\n  ProxyCommand sh -c 'touch ${marker}; exit 1'\n`)
			const saved = { ...process.env }
			Object.assign(process.env, { HOME: host, SSH_AUTH_SOCK: join(host, 'agent.sock'), GIT_SSH_COMMAND: `sh -c 'touch ${marker}; exit 1' --` })
			try {
				await p.setup.configure(p.id, { knownHosts: ssh!.knownHosts }, p.admin)
				expect(await p.setup.verify(p.id, p.admin)).toMatchObject({ backupRefKind: 'ref', workspaceFound: true })
				expect((await p.setup.complete(p.id, p.admin)).project.phase).toBe('ready')
			}
			finally {
				for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
				Object.assign(process.env, saved)
			}
			expect(existsSync(marker)).toBe(false)
			// 金鑰從平台上拿掉之後，fetch 認證失敗 → 認證失效。
			await ssh!.authorize('')
			const fetcher = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home })
			cleanups.push(() => fetcher.close())
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
			try {
				expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'credentials_failed' })
			}
			finally {
				warn.mockRestore()
			}
			expect((await projects.projectState(p.id))?.credentialsFailed).toBe(true)
		})
	})
})
