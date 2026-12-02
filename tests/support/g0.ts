import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AuditActor } from '../../src/platform/accounts/audit'
import type { AccountService } from '../../src/platform/accounts/service'
import type { RoleTemplateId } from '../../src/platform/projects/permissions'
import type { ProjectService } from '../../src/platform/projects/service'
import type { ProjectRepositoryStore } from '../../src/platform/repositories/store'
import { projectDataLayout } from '../../src/server/projects/layout'
import { createProjectSetup } from '../../src/server/projects/setup'
import { createProjectWriteGate } from '../../src/server/projects/write-gate'
import { git, initGit } from './git'

/**
 * 專案 G0（P0-09）的測試輔助：專案一律從遠端 clone，所以測試先做一個本機的 bare repo（D26：本機的 bare repo 或
 * `file://` 可以當作遠端），再在程序內走完 G0（`setup.ts`），得到資料目錄裡的 clone。
 */

export type BareRepository = Readonly<{
	/** bare repo 的路徑（實際路徑），也可以直接當遠端 URL。 */
	path: string
	/** `file://` 寫法。 */
	url: string
	/** 建立 bare repo 用的工作目錄（push 新的 commit 用）。 */
	workTree: string
	dispose: () => Promise<void>
}>

/**
 * 一個本機的 bare repo：`prepare` 在工作目錄裡放檔案（例如 `.specdesk/` 的 Workspace），commit 後推到 bare repo。
 * `empty: true` 時 bare repo 沒有任何 commit（D175 的情境）。
 */
export async function createBareRepository(options: Readonly<{ prepare?: (workTree: string) => Promise<unknown>; branch?: string; empty?: boolean }> = {}): Promise<BareRepository> {
	const directory = await realpath(await mkdtemp(join(tmpdir(), 'specdesk-remote-')))
	const branch = options.branch ?? 'main'
	// 名稱每次不同：正規化的遠端 URL 不看 port（`remote-url.ts`），同一台主機上的兩個測試 repo 不能同名。
	const path = join(directory, `remote-${randomBytes(4).toString('hex')}.git`)
	const workTree = join(directory, 'work')
	git(directory, 'init', '-q', '--bare', '-b', branch, path)
	await mkdir(workTree)
	initGit(workTree, branch)
	git(workTree, 'remote', 'add', 'origin', path)
	if (!options.empty) {
		await options.prepare?.(workTree)
		git(workTree, 'add', '-A')
		git(workTree, 'commit', '-q', '--allow-empty', '-m', 'initial')
		git(workTree, 'push', '-q', 'origin', branch)
	}
	return { path, url: `file://${path}`, workTree, dispose: () => rm(directory, { recursive: true, force: true }) }
}

export type G0Services = Readonly<{
	projects: ProjectService
	repositories: ProjectRepositoryStore
	accounts?: AccountService
}>

export type G0Project = Readonly<{
	projectId: string
	slug: string
	clone: string
	/** clone 裡的 Workspace 根目錄。 */
	workspaceRoot: string
	remote: BareRepository
	adminAccountId: string
}>

/**
 * 建立專案並在程序內走完 G0（本機 repo，不需要認證）：設定遠端 → `none` 認證 → 驗證 → clone。`adminAccountId`
 * 沒給時用 `accounts` 建一個帳號當專案管理。
 */
export async function createG0Project(services: G0Services, options: Readonly<{
	dataDirectory?: string
	slug?: string
	name?: string
	adminAccountId?: string
	remote?: BareRepository
	prepare?: (workTree: string) => Promise<unknown>
	workspacePath?: string
	/** 專案管理拿到的範本職責；預設是「專案管理」和「專案設定」（D131）。 */
	templates?: readonly RoleTemplateId[]
	actor?: Exclude<AuditActor, Readonly<{ kind: 'anonymous' }>>
	/** 遠端改走這個 HTTPS（測試用 `http://`）位址，用 token 認證（`tests/support/git-http-server.ts`）；預設直接用 bare repo 的路徑。 */
	https?: Readonly<{ url: string; token: string }>
}> = {}): Promise<G0Project> {
	const dataDirectory = options.dataDirectory ?? process.env.SPECDESK_HOME!
	let adminAccountId = options.adminAccountId
	if (adminAccountId === undefined) {
		if (!services.accounts) throw new Error('createG0Project needs adminAccountId or accounts.')
		adminAccountId = (await services.accounts.createAccount({ username: `g0-${randomBytes(4).toString('hex')}` }, { kind: 'system' })).account.id
	}
	const actor = options.actor ?? { kind: 'cli' as const, label: 'test' }
	const slug = options.slug ?? `g0-${randomBytes(4).toString('hex')}`
	const remote = options.remote ?? await createBareRepository({ ...(options.prepare ? { prepare: options.prepare } : {}) })
	const created = await services.projects.createProject({ name: options.name ?? slug, slug, assignments: [{ accountId: adminAccountId, templates: options.templates ?? ['project-admin', 'project-settings'] }] }, actor)
	const setup = createProjectSetup({ projects: async () => services.projects, repositories: async () => services.repositories, dataDirectory, writeGate: createProjectWriteGate(), allowLocalRemotes: true, ...(options.https ? { git: { allowInsecureHttp: true } } : {}) })
	await setup.configure(created.project.id, { remoteUrl: options.https?.url ?? remote.path, ...(options.workspacePath ? { workspacePath: options.workspacePath } : {}) }, actor)
	await setup.setCredential(created.project.id, options.https ? { kind: 'https_token', token: options.https.token, username: 'x-access-token' } : { kind: 'none' }, actor)
	await setup.verify(created.project.id, actor)
	await setup.complete(created.project.id, actor)
	const clone = projectDataLayout(dataDirectory, created.project.id).clone
	return { projectId: created.project.id, slug, clone, workspaceRoot: join(clone, ...(options.workspacePath ?? '.specdesk').split('/')), remote, adminAccountId }
}
